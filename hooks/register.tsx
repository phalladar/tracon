// tracon as a mod: a live pane of this session's subagents, beside the chat.
//
// Phase 1: every 5 s, `tracon --once --json --no-judge` assesses the session
//   (the Python core: signals, probes, collisions) and the pane draws it.
// Phase 2: the mod records what each subagent does from the engine's own
//   events (tool calls, permission asks, steps, turn ends), so the activity
//   line is live, and the judge runs through the session's client.
// Phase 3: where the Python core isn't installed or doesn't answer, the mod's
//   port of signals/lane/advice assesses the same feed itself.
//
// Read-only, as tracon is: the one thing it ever sends is a nudge to the lead,
// and only when the person presses "Nudge lead".

import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { Feed, JudgeBook, Lane, PySnapshot } from '../types'
import { agentNamed, emptyFeed, isBaseMerge, markAsked, newAgent, oneLine, push, toolResult, toolUse } from './feed'
import { JUDGE_DEFAULTS, PROMPT_VERSION, SYSTEM, buildPrompt, costOf, due, emptyBook, latest, parseReply, record, toggleDismiss, type JudgeConfig } from './judge'
import { buildLane } from './lane'
import { failure, parseSnapshot, traconArgv } from './python'
import { THRESHOLDS, assess, type Probe } from './signals'
import { band, pane } from './view'

const PANE = 'tracon'
const laneRef = atom({ plugin: 'tracon', key: 'lane' } as const, null, { shape: 'lane-1' })
const feedRef = atom({ plugin: 'tracon', key: 'feed' } as const, null, { shape: 'feed-1' })
const expandedRef = atom({ plugin: 'tracon', key: 'expanded' } as const, null)
const bandHiddenRef = atom({ plugin: 'tracon', key: 'bandHidden' } as const, false)
const BOOK_KEY = 'judge-book-1'

/** Any tool but the ones that start an agent: a hook wrapping a spawn would sit around the agent's whole run. */
const NOT_SPAWN = /^(?!(Agent|Task)$)/

type Config = {
  engine: 'auto' | 'python' | 'native'
  traconCommand: string
  judge: boolean
  judgeCfg: JudgeConfig
  toasts: boolean
  autoOpen: boolean
}

export function config(options: PluginOptions): Config {
  const s = (k: string, d: string) => (typeof options[k] === 'string' && options[k] ? (options[k] as string) : d)
  const engine = s('engine', 'auto')
  return {
    engine: engine === 'python' || engine === 'native' ? engine : 'auto',
    traconCommand: s('traconCommand', 'tracon'),
    judge: options.judge !== false,
    judgeCfg: {
      ...JUDGE_DEFAULTS,
      model: s('judgeModel', JUDGE_DEFAULTS.model),
      budgetUsd: typeof options.judgeBudgetUsd === 'number' ? options.judgeBudgetUsd : JUDGE_DEFAULTS.budgetUsd,
    },
    toasts: options.toasts !== false,
    autoOpen: options.autoOpen !== false,
  }
}

/**
 * The module's own state. A reload starts it over; the feed is checkpointed to
 * $.state (the session's) and the judge's book to $.store, so both come back.
 */
const S = {
  cfg: config({}),
  feed: emptyFeed() as Feed,
  dirty: false,
  book: emptyBook() as JudgeBook,
  py: null as PySnapshot | null,
  pyAt: 0,
  pyNote: undefined as string | undefined,
  pyBusy: false,
  probes: {} as Record<string, Probe>,
  sessionId: '',
  /** TRACON_MOD_DUMP: a file the lane and feed are written to each tick (debugging only) */
  dump: '',
  leadBusy: false,
  opened: false,
  loudBefore: new Map<string, string>(),
  inFlight: new Set<string>(),
  spawns: [] as { description: string; type: string; prompt: string; model?: string }[],
}

const ensure = (id: string, t: number) => (S.feed.agents[id] ??= newAgent(id, t))

export const register: Register = (on, options) => {
  S.cfg = config(options)

  // -- the feed (Phase 2) -----------------------------------------------------

  on('agent.spawn', ($, e, next) => {
    // Not awaited: the agent's own events must not run under this hook.
    S.spawns.push({ description: e.description, type: e.subagentType, prompt: e.prompt, ...(e.model ? { model: e.model } : {}) })
    if (S.spawns.length > 50) S.spawns.shift()
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      S.leadBusy = true
      return next(e)
    }
    const a = ensure(e.agentId, await $.clock.now())
    if (!a.brief && e.text) a.brief = e.text
    delete a.endedAt
    S.dirty = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      S.leadBusy = false
      return next(e)
    }
    const t = await $.clock.now()
    const a = ensure(e.agentId, t)
    a.endedAt = t
    const last = a.events[a.events.length - 1]
    if (e.answer && !(last?.kind === 'text' && last.final)) push(a, { t, kind: 'text', summary: oneLine(e.answer, 300), final: true })
    S.dirty = true
    return next(e)
  })

  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    const r = yield* next(e)
    if (e.agentId) {
      const t = await $.clock.now()
      const a = ensure(e.agentId, t)
      if (r.usage) a.ctx = r.usage.input_tokens + (r.usage.cache_read_input_tokens ?? 0) + (r.usage.cache_creation_input_tokens ?? 0)
      if (r.usage?.model && !a.model) a.model = r.usage.model
      if (r.answer) push(a, { t, kind: 'text', summary: oneLine(r.answer, 300), final: r.stopReason === 'end_turn' })
      S.dirty = true
    }
    return r
  })

  on('tool.check', { agentId: /./ }, async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision === 'ask' && e.agentId && e.tool_use_id) {
      const a = S.feed.agents[e.agentId]
      if (a) markAsked(a, e.tool_use_id)
    }
    return verdict
  })

  on('tool.call', { tool: NOT_SPAWN }, async ($, e, next) => {
    const { tool, tool_use_id, agentId, requestMeta: _meta, ...input } = e as typeof e & Record<string, unknown>
    const t = await $.clock.now()
    if (!agentId) {
      leadFact(String(tool), input, t)
      return next(e)
    }
    const a = ensure(agentId, t)
    push(a, toolUse(t, String(tool), tool_use_id, input, a.worktree))
    S.dirty = true
    const res = await next(e)
    push(a, toolResult(await $.clock.now(), tool_use_id, res))
    return res
  })

  // -- the loop ---------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    S.sessionId = await $.session.id()
    S.dump = (await $.env.get('TRACON_MOD_DUMP').catch(() => undefined)) ?? '' // debugging only; never blocks the start
    const saved = await read($, feedRef)
    if (saved) S.feed = saved
    const stored = (await $.store.get(BOOK_KEY)) as JudgeBook | undefined
    if (stored && typeof stored === 'object' && stored.history) S.book = { ...stored, spent: 0 }

    await $.command.register({ name: 'tracon', description: "Show this session's subagents in the tracon pane" })

    $.clock.every(2000, () => void tick($))
    if (S.cfg.engine !== 'native') $.clock.every(5000, () => void runPython($))
    $.clock.every(5000, () => void runProbes($))
    if (S.cfg.judge) $.clock.every(10_000, () => void runJudge($))
    return next(e)
  })

  on('command.run', { command: 'tracon' }, async $ => {
    const r = await $.ui.open({ id: PANE, title: 'tracon', focus: true })
    return { text: r.isPlaced ? 'tracon pane opened.' : `tracon pane is waiting for room: ${r.reason}` }
  })

  // -- drawing ----------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const lane = await read($, laneRef)
    const expanded = await read($, expandedRef)
    return pane($.ui.resolve(e), lane, expanded, e.props.bodyColumns, {
      toggle: id => void update($, expandedRef, cur => (cur === id ? null : id)),
      view: id => void viewAgent($, id),
      nudge: id => void nudge($, lane, id),
      dismiss: id => void dismiss($, id),
    })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const lane = await read($, laneRef)
    if (!lane || e.props.hasSurvey || (await read($, bandHiddenRef))) return next(e)
    if (!lane.rows.some(r => r.severity !== 'done')) return next(e)
    return band(
      $.ui.resolve(e),
      lane,
      e.props.bodyColumns,
      () => void $.ui.open({ id: PANE, title: 'tracon', focus: true }),
      () => void update($, bandHiddenRef, () => true),
    )
  })
}

/** What the lead does about its agents: messages, stops, merges of the base branch. */
function leadFact(tool: string, input: Record<string, unknown>, t: number) {
  if (tool === 'SendMessage') {
    const a = agentNamed(S.feed, String(input.to ?? ''))
    if (a) push(a, { t, kind: 'lead', summary: oneLine(String(input.message ?? ''), 600) })
  } else if (tool === 'TaskStop') {
    const a = agentNamed(S.feed, String(input.task_id ?? ''))
    if (a) a.stoppedAt = t
  } else if ((tool === 'Bash' || tool === 'PowerShell') && isBaseMerge({ t, kind: 'tool_use', summary: '', key: String(input.command ?? '') })) {
    S.feed.leadMerges.push(t)
  } else return
  S.dirty = true
}

/** Every 2 s: the engine's agent list into the feed, the lane rebuilt, the pane redrawn. */
async function tick($: EngineInterface) {
  const now = await $.clock.now()
  for (const info of await $.agent.list()) {
    const a = ensure(info.id, now)
    if (a.status !== info.status) S.dirty = true
    a.status = info.status
    if (info.description) a.description = info.description
    if (info.type) a.type = info.type
    if (info.name) a.name = info.name
    if (!a.brief) {
      const i = S.spawns.findIndex(s => s.description === info.description && s.type === info.type)
      if (i >= 0) {
        const s = S.spawns.splice(i, 1)[0]!
        a.brief = s.prompt
        if (s.model && !a.model) a.model = s.model
      }
    }
  }
  if (S.dirty) {
    S.dirty = false
    await update($, feedRef, () => S.feed)
  }

  const fresh = S.py && now - S.pyAt < 15_000 ? S.py : null
  const note = S.cfg.engine === 'native' ? 'Python core off (engine: native)' : fresh ? undefined : S.pyNote
  const lane = buildLane({ feed: S.feed, py: fresh, book: S.book, now, th: THRESHOLDS, probes: S.probes, ...(note ? { note } : {}) })
  await update($, laneRef, () => lane)
  if (S.dump) await $.fs.write(S.dump, JSON.stringify({ lane, feed: S.feed, pyNote: S.pyNote }, null, 2))

  if (lane.rows.length && S.cfg.autoOpen && !S.opened) {
    S.opened = true
    void $.ui.open({ id: PANE, title: 'tracon' })
  }
  if (S.cfg.toasts) toastNewTrouble($, lane)
}

/** A toast when an agent turns bad, once per state. */
function toastNewTrouble($: EngineInterface, lane: Lane) {
  const loud = new Map<string, string>()
  for (const r of lane.rows) {
    const bad = r.severity === 'bad' ? r.state : r.flags.find(f => f.severity === 'bad')?.code
    if (!bad) continue
    loud.set(r.id, bad)
    if (S.loudBefore.get(r.id) !== bad) $.ui.toast(`tracon: ${r.description} is ${bad}${r.detail ? ` — ${oneLine(r.detail, 80)}` : ''}`)
  }
  S.loudBefore = loud
}

/** Phase 1: the Python core's snapshot of this session. */
async function runPython($: EngineInterface) {
  if (S.pyBusy || !S.sessionId) return
  if (Object.keys(S.feed.agents).length === 0) return // nothing to watch yet
  S.pyBusy = true
  try {
    const out = await $.process.run(traconArgv(S.cfg.traconCommand, S.sessionId), { timeoutMs: 20_000 })
    if (out.exitCode !== 0) {
      S.pyNote = failure(out.exitCode, out.stderr)
      return
    }
    const snap = parseSnapshot(out.stdout, S.sessionId)
    if ('error' in snap) {
      S.pyNote = snap.error
      return
    }
    S.py = snap
    S.pyAt = await $.clock.now()
    S.pyNote = undefined
  } catch (err) {
    S.pyNote = `tracon not runnable (${S.cfg.traconCommand}): ${String(err).slice(0, 120)}`
  } finally {
    S.pyBusy = false
  }
}

/** Branch and how far behind the base branch each live worktree is; only while the mod assesses (tracon probes its own). */
async function runProbes($: EngineInterface) {
  if (S.py && S.cfg.engine !== 'native') return
  const probes: Record<string, Probe> = {}
  for (const a of Object.values(S.feed.agents)) {
    const wt = a.worktree
    if (!wt || a.status === 'completed' || a.status === 'failed' || a.status === 'killed') continue
    try {
      const branch = (await $.process.run(['git', '-C', wt, 'branch', '--show-current'], { timeoutMs: 5000 })).stdout.trim()
      let behind: number | undefined
      for (const base of ['main', 'master']) {
        const ok = await $.process.run(['git', '-C', wt, 'rev-parse', '--verify', '-q', base], { timeoutMs: 5000 })
        if (ok.exitCode !== 0) continue
        const n = (await $.process.run(['git', '-C', wt, 'rev-list', '--count', `HEAD..${base}`], { timeoutMs: 5000 })).stdout.trim()
        behind = /^\d+$/.test(n) ? Number(n) : undefined
        break
      }
      probes[a.id] = { ...(branch ? { branch } : {}), ...(behind !== undefined ? { behind } : {}) }
    } catch {
      // no git, or the worktree is gone: no probe
    }
  }
  S.probes = probes
}

/** Phase 2: the judge, on the session's own client, inside the same guardrails as tracon's. */
async function runJudge($: EngineInterface) {
  const now = await $.clock.now()
  for (const a of Object.values(S.feed.agents)) {
    const st = assess(a, S.feed, now, THRESHOLDS, S.probes[a.id])
    if (!due(S.book, a, st.finished, now, S.cfg.judgeCfg, S.inFlight)) continue
    S.inFlight.add(a.id)
    const calls = a.calls
    try {
      const r = await $.model.complete({
        model: S.cfg.judgeCfg.model,
        system: SYSTEM,
        prompt: buildPrompt(a, S.book, `${st.state}: ${st.detail}`),
        maxTokens: 400,
        effort: 'low',
        timeoutMs: 60_000,
      })
      const made = await $.clock.now()
      const cost = costOf(r.usage)
      const base = { calls, made, cost, promptV: PROMPT_VERSION }
      if (r.isAnswered) {
        const v = parseReply(r.text)
        record(S.book, a.id, 'error' in v ? { verdict: 'unclear', doing: '', concern: '', error: v.error, ...base } : { ...v, ...base })
      } else {
        record(S.book, a.id, { verdict: 'unclear', doing: '', concern: '', error: r.reason, ...base })
      }
      await $.store.set(BOOK_KEY, prune(S.book))
    } finally {
      S.inFlight.delete(a.id)
    }
  }
}

async function viewAgent($: EngineInterface, id: string) {
  const r = await $.ui.view({ agentId: id })
  if (r.deny) $.ui.toast(`tracon: can't show that transcript: ${r.deny}`)
}

/**
 * The nudge reaches the lead as tracon/inbox.py's does: into a running turn at
 * its next step, or as a turn of its own when the lead is idle. Only ever from
 * the person's press.
 */
async function nudge($: EngineInterface, lane: Lane | null, id: string) {
  const row = lane?.rows.find(x => x.id === id)
  if (!row) return
  if (S.leadBusy) await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: row.nudge }] } })
  else await $.prompt.submit({ text: row.nudge })
  $.ui.toast(`tracon: nudge about ${row.description} sent to the lead`)
}

async function dismiss($: EngineInterface, id: string) {
  const j = latest(S.book, id)
  if (!j) return
  const now = toggleDismiss(S.book, id, j)
  await $.store.set(BOOK_KEY, prune(S.book))
  $.ui.toast(now ? 'tracon: concern dismissed' : 'tracon: concern restored')
  await tick($)
}

/** Keeps the stored book small: the 200 agents judged most recently. */
function prune(book: JudgeBook): JudgeBook {
  const ids = Object.keys(book.history)
    .sort((a, b) => (book.history[b]?.at(-1)?.made ?? 0) - (book.history[a]?.at(-1)?.made ?? 0))
    .slice(0, 200)
  return {
    history: Object.fromEntries(ids.map(id => [id, book.history[id]!])),
    dismissed: Object.fromEntries(ids.filter(id => book.dismissed[id]).map(id => [id, book.dismissed[id]!])),
    spent: book.spent,
  }
}
