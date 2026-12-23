// tracon as a mod: a live pane of this session's subagents, beside the chat.
//
// Phase 1: every 5 s, `tracon --once --json --no-judge` assesses the session
//   (the Python core: signals, probes, collisions) and the pane draws it.
// Phase 2: the mod records what each subagent does from the engine's own
//   events (tool calls, permission asks, steps, turn ends), so the activity
//   line is live, and the judge runs through the session's client.
// Phase 3: the mod's port of signals/lane/advice assesses that feed itself,
//   with or without the Python core.
//
// A terminal gets the pane at the first subagent, the band while any is active
// and a toast per problem. Elsewhere (the desktop app) the mod stays out of the
// way until an agent needs the person: then the pane opens, once, and the
// app's own Background tasks rows carry each agent's state and flags.
//
// Read-only, as tracon is: the one thing it ever sends is a nudge to the lead,
// and only when the person presses "Nudge lead".

import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { Feed, JudgeBook, Lane, PySnapshot, Ui } from '../types'
import { desk, glance } from './desk'
import { agentNamed, emptyFeed, isBaseMerge, markAsked, markRan, newAgent, oneLine, push, resume, slash, toolResult, toolUse, worktreeOf } from './feed'
import { JUDGE_DEFAULTS, PROMPT_VERSION, SYSTEM, buildPrompt, costOf, due, emptyBook, latest, parseReply, record, toggleDismiss, type JudgeConfig } from './judge'
import { badge, buildLane } from './lane'
import { failure, parseSnapshot, traconArgv } from './python'
import { THRESHOLDS, assess, editsOutside, projectRoot, type Probe } from './signals'
import { alert, band, pane, type Handlers } from './view'

const PANE = 'tracon'
const laneRef = atom({ plugin: 'tracon', key: 'lane' } as const, null, { shape: 'lane-2' })
const feedRef = atom({ plugin: 'tracon', key: 'feed' } as const, null, { shape: 'feed-1' })
const expandedRef = atom({ plugin: 'tracon', key: 'expanded' } as const, null)
const bandHiddenRef = atom({ plugin: 'tracon', key: 'bandHidden' } as const, false)
const doneOpenRef = atom({ plugin: 'tracon', key: 'doneOpen' } as const, false)
const uiRef = atom({ plugin: 'tracon', key: 'ui' } as const, { isPaneOpen: false, isQuiet: false })
const badgesRef = atom({ plugin: 'tracon', key: 'badges' } as const, {})
const BOOK_KEY = 'judge-book-1'

/** The CLI is asked every 5 s while it answers, and ever less often (to 5 min) while it doesn't. */
const PY_EVERY_MS = 5000
const PY_MAX_WAIT_MS = 5 * 60_000

/** What `waitingFor` says while a permission prompt is up, a subagent's included. */
const PROMPTS = new Set(['permission prompt', 'worker request', 'sandbox request'])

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
  /** why the last run failed, in full; the pane shows a short note instead */
  pyWhy: undefined as string | undefined,
  pyBusy: false,
  pyFails: 0,
  pyNextAt: 0,
  probes: {} as Record<string, Probe>,
  probing: false,
  /** git's answer per set of files edited outside a worktree: the ignored ones */
  ignored: new Map<string, string[]>(),
  ignoredTries: new Map<string, number>(),
  sessionId: '',
  /** TRACON_MOD_DUMP: a file the lane and feed are written to each tick (debugging only) */
  dump: '',
  leadBusy: false,
  opened: false,
  /** the person closed the pane: it doesn't open by itself again this session */
  closed: false,
  hadPane: false,
  loudBefore: new Map<string, string>(),
  ui: { isPaneOpen: false, isQuiet: false } as Ui,
  badges: '{}',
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
    delete a.stepAt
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
    delete a.stepAt
    const last = a.events[a.events.length - 1]
    if (e.answer && !(last?.kind === 'text' && last.final)) push(a, { t, kind: 'text', summary: oneLine(e.answer, 300), final: true })
    S.dirty = true
    return next(e)
  })

  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    // While the request is out the agent is thinking, however long it is quiet.
    if (e.agentId) {
      const t = await $.clock.now()
      const a = ensure(e.agentId, t)
      a.stepAt = t
      a.lastStepAt = t
    }
    let r
    try {
      r = yield* next(e)
    } finally {
      if (e.agentId) delete S.feed.agents[e.agentId]?.stepAt
    }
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

  // Runs only once a call has been allowed, by a rule, a classifier or a person.
  on('tool.run', { tool: NOT_SPAWN, agentId: /./ }, ($, e, next) => {
    const a = e.agentId ? S.feed.agents[e.agentId] : undefined
    if (a) markRan(a, e.tool_use_id)
    return next(e)
  })

  on('session.state', ($, e, next) => {
    S.feed.promptUp = e.status === 'waiting' && PROMPTS.has(e.waitingFor ?? '')
    return next(e)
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
    push(a, toolResult(await $.clock.now(), tool_use_id, res, String(tool)))
    return res
  })

  // -- the loop ---------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    S.sessionId = await $.session.id()
    S.dump = (await $.env.get('TRACON_MOD_DUMP').catch(() => undefined)) ?? '' // debugging only; never blocks the start
    const saved = await read($, feedRef)
    if (saved) S.feed = resume(saved)
    const stored = (await $.store.get(BOOK_KEY)) as JudgeBook | undefined
    if (stored && typeof stored === 'object' && stored.history) S.book = { ...stored, spent: 0 }

    await $.command.register({ name: 'tracon', description: "Show this session's subagents in the tracon pane" })

    $.clock.every(2000, () => void tick($))
    if (S.cfg.engine !== 'native') $.clock.every(PY_EVERY_MS, () => void runPython($))
    $.clock.every(5000, () => void runProbes($))
    if (S.cfg.judge) $.clock.every(10_000, () => void runJudge($))
    return next(e)
  })

  on('command.run', { command: 'tracon' }, async $ => {
    const r = await $.ui.open({ id: PANE, title: 'tracon', focus: true })
    S.closed = false
    const said = r.isPlaced ? 'tracon pane opened.' : `tracon pane is waiting for room: ${r.reason}`
    return { text: S.pyWhy ? `${said} The tracon command isn't answering, so the mod checks by itself: ${S.pyWhy}` : said }
  })


  // -- drawing ----------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const lane = await read($, laneRef)
    const expanded = await read($, expandedRef)
    const press: Handlers = {
      toggle: id => void update($, expandedRef, cur => (cur === id ? null : id)),
      view: id => void viewAgent($, id),
      nudge: id => void nudge($, lane, id),
      dismiss: id => void dismiss($, id),
      toggleDone: () => void update($, doneOpenRef, cur => !cur),
    }
    const el = $.ui.resolve(e)
    if (e.surface !== 'desktop') return pane(el, lane, expanded, e.props.bodyColumns, press)
    if (e.props.placement === 'widget') return glance(el, lane)
    if (!lane?.rows.length) return pane(el, lane, expanded, e.props.bodyColumns, press)
    const feed = expanded ? ((await read($, feedRef))?.agents[expanded] ?? undefined) : undefined
    return desk(el, { lane, expanded, isDoneOpen: await read($, doneOpenRef), feed }, press)
  })

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    if (e.surface === 'terminal') return next(e) // the band and toasts say it there
    const words = (await read($, badgesRef))[e.props.id]
    return next(words ? { ...e, props: { ...e.props, label: `${words} · ${e.props.label}` } } : e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const lane = await read($, laneRef)
    if (!lane || e.props.hasSurvey || (await read($, bandHiddenRef))) return next(e)
    const open = () => void $.ui.open({ id: PANE, title: 'tracon', focus: true })
    const hide = () => void update($, bandHiddenRef, () => true)
    if (e.surface !== 'terminal') {
      const { isPaneOpen } = await read($, uiRef)
      return !isPaneOpen && lane.rows.some(r => r.needsYou) ? alert($.ui.resolve(e), lane, open, hide) : next(e)
    }
    if (!lane.rows.some(r => r.severity !== 'done')) return next(e)
    return band($.ui.resolve(e), lane, e.props.bodyColumns, open, hide)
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
    if (info.model) a.model = info.model
    if (info.contextWindowSize) a.ctxMax = info.contextWindowSize
    if (!a.ctx && info.tokenCount) a.ctx = info.tokenCount
    // Its own directory settles the worktree before any path does.
    a.worktree ??= info.cwd ? worktreeOf(`${slash(info.cwd)}/`) : undefined
    const doing = info.label && info.label !== info.description ? oneLine(info.label, 200) : undefined
    if (doing) a.doing = doing
    else delete a.doing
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
  const note = S.cfg.engine === 'native' ? 'checked by the mod alone' : fresh || !S.pyWhy ? undefined : "checked by the mod (the tracon command isn't answering)"
  const lane = buildLane({
    feed: S.feed,
    py: fresh,
    isPyFinal: S.cfg.engine === 'python',
    book: S.book,
    now,
    th: THRESHOLDS,
    probes: probesNow(),
    ...(note ? { note } : {}),
    ...(S.cfg.judge ? { budget: S.cfg.judgeCfg.budgetUsd } : {}),
  })
  await update($, laneRef, () => lane)
  await publishBadges($, lane)
  if (S.dump) await $.fs.write(S.dump, JSON.stringify({ lane, feed: S.feed, pyWhy: S.pyWhy }, null, 2))

  const isQuiet = !(await $.session.surfaces()).includes('terminal')
  const own = (await $.ui.panes()).find(p => p.id === PANE)
  const isPaneOpen = own?.isPlaced === true
  // The mod never closes its pane, so one that was there and is gone was closed by the person.
  if (S.hadPane && !own) S.closed = true
  S.hadPane = own !== undefined
  if (isQuiet !== S.ui.isQuiet || isPaneOpen !== S.ui.isPaneOpen) {
    S.ui = { isQuiet, isPaneOpen }
    await update($, uiRef, () => S.ui)
  }

  const news = newTrouble(lane)
  if (isQuiet) {
    // One look when something goes wrong, then the band; never again once the person closed it.
    if (news.length) await update($, bandHiddenRef, () => false)
    if (news.length && S.cfg.autoOpen && !S.closed && !isPaneOpen) void $.ui.open({ id: PANE, title: 'tracon' })
    return
  }
  if (lane.rows.length && S.cfg.autoOpen && !S.opened) {
    S.opened = true
    void $.ui.open({ id: PANE, title: 'tracon' })
  }
  if (S.cfg.toasts) for (const t of news) $.ui.toast(t)
}

/** The Background tasks rows' words, written only when they change: each write redraws every row. */
async function publishBadges($: EngineInterface, lane: Lane) {
  const badges = Object.fromEntries(lane.rows.map(r => [r.id, badge(r)] as const).filter(([, words]) => words))
  const text = JSON.stringify(badges)
  if (text === S.badges) return
  S.badges = text
  await update($, badgesRef, () => badges)
}

/** What went wrong since the last look, a line per agent; each state or flag is news once. */
function newTrouble(lane: Lane): string[] {
  const loud = new Map<string, string>()
  const news: string[] = []
  for (const r of lane.rows) {
    if (!r.needsYou) continue
    const bad = r.severity === 'bad' ? r.state : r.flags.find(f => f.severity === 'bad')!.code
    loud.set(r.id, bad)
    if (S.loudBefore.get(r.id) !== bad) news.push(`${r.description} is ${bad}${r.now ? `: ${oneLine(r.now, 80)}` : ''}`)
  }
  S.loudBefore = loud
  return news
}

/** Phase 1: the Python core's snapshot of this session. */
async function runPython($: EngineInterface) {
  if (S.pyBusy || !S.sessionId) return
  if (Object.keys(S.feed.agents).length === 0) return // nothing to watch yet
  if ((await $.clock.now()) < S.pyNextAt) return
  S.pyBusy = true
  try {
    const out = await $.process.run(traconArgv(S.cfg.traconCommand, S.sessionId), { timeoutMs: 20_000 })
    if (out.exitCode !== 0) {
      await pythonFailed($, failure(out.exitCode, out.stderr))
      return
    }
    const snap = parseSnapshot(out.stdout, S.sessionId)
    if ('error' in snap) {
      await pythonFailed($, snap.error)
      return
    }
    S.py = snap
    S.pyAt = await $.clock.now()
    S.pyWhy = undefined
    S.pyFails = 0
  } catch (err) {
    await pythonFailed($, `can't run ${S.cfg.traconCommand}: ${String(err).slice(0, 120)}`)
  } finally {
    S.pyBusy = false
  }
}

/** A CLI that isn't there won't be in 5 s either: each failure doubles the wait. */
async function pythonFailed($: EngineInterface, why: string) {
  S.pyWhy = why
  S.pyFails += 1
  S.pyNextAt = (await $.clock.now()) + Math.min(PY_MAX_WAIT_MS, PY_EVERY_MS * 2 ** S.pyFails)
}

/**
 * What git says about each worktree agent: which of the files it edited outside
 * are ignored ones, and, while the mod assesses alone (tracon probes its own),
 * its branch and how far behind the base that is.
 */
async function runProbes($: EngineInterface) {
  if (S.probing) return
  S.probing = true
  try {
    await probeAll($)
  } finally {
    S.probing = false
  }
}

async function probeAll($: EngineInterface) {
  const isAlone = !S.py || S.cfg.engine === 'native'
  const probes: Record<string, Probe> = {}
  for (const a of Object.values(S.feed.agents)) {
    const wt = a.worktree
    if (!wt) continue
    await askIgnored($, projectRoot(wt), editsOutside(a))
    if (!isAlone || a.status === 'completed' || a.status === 'failed' || a.status === 'killed') continue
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

const outsideKey = (root: string, paths: readonly string[]): string => [root, ...paths].join('\n')

/** Asks git, once per set of files, which of them it ignores. Three refusals count as none. */
async function askIgnored($: EngineInterface, root: string, paths: string[]) {
  const key = outsideKey(root, paths)
  if (!paths.length || S.ignored.has(key)) return
  try {
    const out = await $.process.run(['git', '-C', root, '-c', 'core.quotePath=false', 'check-ignore', '--', ...paths.slice(0, 100)], { timeoutMs: 5000 })
    // 0: some are ignored, 1: none is. Anything else is no answer.
    if (out.exitCode === 0 || out.exitCode === 1) {
      S.ignored.set(key, out.stdout.split('\n').map(l => slash(l.trim())).filter(Boolean))
      return
    }
  } catch {
    // no git, or it took too long
  }
  const tries = (S.ignoredTries.get(key) ?? 0) + 1
  S.ignoredTries.set(key, tries)
  if (tries >= 3) S.ignored.set(key, [])
}

/** The probes with git's word on files edited outside; until it has answered, none of them raises a flag. */
function probesNow(): Record<string, Probe> {
  const out = { ...S.probes }
  for (const a of Object.values(S.feed.agents)) {
    const paths = editsOutside(a)
    if (a.worktree && paths.length) out[a.id] = { ...out[a.id], ignored: S.ignored.get(outsideKey(projectRoot(a.worktree), paths)) ?? paths }
  }
  return out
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
  if (r.deny) $.ui.toast(`Can't show that transcript: ${r.deny}`)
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
  $.ui.toast(`Nudge about ${row.description} sent to the lead`)
}

async function dismiss($: EngineInterface, id: string) {
  const j = latest(S.book, id)
  if (!j) return
  const now = toggleDismiss(S.book, id, j)
  await $.store.set(BOOK_KEY, prune(S.book))
  $.ui.toast(now ? 'Concern dismissed' : 'Concern restored')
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
