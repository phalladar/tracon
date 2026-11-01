// Phase 3: a port of tracon/signals.py over the mod's own feed. Pure: no `$`,
// no clock; `now` is epoch ms. Where the engine knows better than a
// transcript does (its own agent status, the permission check's "ask"), this
// uses that; where tracon needs a process probe (orphans, a hung test's
// file activity) it leaves the call to the Python core.

import type { AgentFeed, Ev, Feed, Flag, StateSeverity } from '../types'
import { EDIT_TOOLS, HANDBACK_TOOLS, INSTANT_TOOLS, isBaseMerge, isCommit, pending, rel } from './feed'

export type Thresholds = {
  /** an ask still open after this is waiting on a person */
  askedS: number
  /** an instant tool still pending after this is waiting on approval */
  blockedS: number
  /** no activity and nothing running */
  idleS: number
  /** a shell call running this long with no result */
  stallS: number
  loopN: number
  loopWindow: number
  errorStreak: number
  uncommittedS: number
  ctxWarn: number
  ctxBad: number
}

export const THRESHOLDS: Thresholds = {
  askedS: 10,
  blockedS: 45,
  idleS: 5 * 60,
  stallS: 20 * 60,
  loopN: 3,
  loopWindow: 25,
  errorStreak: 3,
  uncommittedS: 45 * 60,
  ctxWarn: 300_000,
  ctxBad: 450_000,
}

/** Ordered most to least urgent; rows sort by this. */
export const STATES: Record<string, [StateSeverity, string]> = {
  BLOCKED: ['bad', '⛔'],
  IDLE: ['bad', '⏸'],
  STALLED: ['bad', '🐌'],
  ORPHANED: ['bad', '👻'],
  PENDING: ['warn', '…'],
  WAITING: ['warn', '⏳'],
  RUNNING: ['ok', '▶'],
  WORKING: ['ok', '●'],
  STARTING: ['ok', '○'],
  DONE: ['done', '✓'],
  STOPPED: ['done', '■'],
}
export const STATE_ORDER = Object.keys(STATES)

/** What a git probe of the agent's worktree found (live only). */
export type Probe = { branch?: string; ownBranch?: string; behind?: number }

export type Status = {
  state: string
  severity: StateSeverity
  icon: string
  detail: string
  quietS: number
  edits: string[]
  offBrief: string[]
  commits: number
  flags: Flag[]
  finished: boolean
}

export function dur(s: number): string {
  const n = Math.max(0, Math.floor(s))
  if (n < 60) return `${n}s`
  if (n < 3600) return `${Math.floor(n / 60)}m`
  return `${Math.floor(n / 3600)}h${String(Math.floor((n % 3600) / 60)).padStart(2, '0')}m`
}

const SENTENCE_RE = /(?<=[.!?\n])\s+/
const BG_RE = /\bnohup\b|\bbackground\b|run_in_background/i
const NEG_RE = /\b(never|not|no|don't|avoid|without)\b/i
const DENIAL_REASON_RE = /Reason: \[([^\]]+)\]/g

/** The brief asks for foreground runs and nowhere allows a background one. */
export function briefWantsForeground(brief: string): boolean {
  if (!brief.toLowerCase().includes('foreground')) return false
  return !brief.split(SENTENCE_RE).some(s => BG_RE.test(s) && !NEG_RE.test(s))
}

const PATH_TOKEN_RE = /[\w.*-]+(?:\/[\w.*-]+)+\/?|[\w*-]+\.[A-Za-z]{1,6}\b/g

/** File and directory names the brief mentions, normalised for matching. */
export function briefPaths(brief: string): Set<string> {
  const out = new Set<string>()
  for (const m of brief.matchAll(PATH_TOKEN_RE)) {
    let tok = m[0].replace(/^res:\/\//, '').replace(/^\.\//, '').replace(/[.,:;)]+$/, '')
    tok = tok.replace(/:\d+.*$/, '')
    if (tok && !tok.startsWith('http') && !tok.startsWith('www.')) out.add(tok)
  }
  return out
}

function globMatch(s: string, glob: string): boolean {
  const re = new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
  return re.test(s)
}

export function onBrief(relPath: string, mentioned: Set<string>): boolean {
  const base = relPath.split('/').pop() ?? relPath
  for (const m of mentioned) {
    if (relPath === m || relPath.endsWith('/' + m) || base === m) return true
    if (relPath.startsWith(m.replace(/\/+$/, '') + '/')) return true
    if (m.includes('*') && (globMatch(relPath, m) || globMatch(base, m))) return true
  }
  return false
}

export function projectRoot(worktree: string): string {
  const marker = '/.claude/worktrees/'
  const i = worktree.indexOf(marker)
  return i >= 0 ? worktree.slice(0, i) : worktree.split('/').slice(0, -1).join('/')
}

const finalText = (events: readonly Ev[]): string => {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind === 'tool_use') return ''
    if (e.kind === 'text' && e.final) return e.summary
  }
  return ''
}

const lastHandback = (events: readonly Ev[]): Ev | undefined =>
  events.findLast(e => e.kind === 'tool_use' && !!e.tool && HANDBACK_TOOLS.has(e.tool))

function state(a: AgentFeed, events: readonly Ev[], now: number, th: Thresholds): [string, string] {
  const last = events[events.length - 1]!
  const age = (now - last.t) / 1000

  if (a.stoppedAt && last.t <= a.stoppedAt + 5000) return ['STOPPED', 'stopped by the lead']

  // The engine's own word on the loop is authoritative.
  if (a.status === 'killed') return ['STOPPED', `stopped: ${finalText(events)}`.replace(/: $/, '')]
  if (a.status === 'failed') return ['STOPPED', `failed: ${finalText(events)}`.replace(/: $/, '')]
  if (a.status === 'completed') return ['DONE', finalText(events) || 'completed']
  if (a.status === 'waiting') return ['WAITING', 'held: waiting on background work it launched, or on an approval']

  const handback = lastHandback(events)
  if (handback && !events.some(e => e.kind === 'tool_use' && e.t > handback.t && !HANDBACK_TOOLS.has(e.tool ?? ''))) {
    return ['DONE', handback.summary]
  }

  const open = pending(events)
  if (open) {
    const pAge = (now - open.t) / 1000
    const what = `${open.tool}: ${open.summary}`
    if (open.asked && pAge > th.askedS) return ['BLOCKED', `awaiting approval ${dur(pAge)} — ${what}`]
    if (open.tool && INSTANT_TOOLS.has(open.tool) && pAge > th.blockedS) {
      return ['BLOCKED', `awaiting approval? open ${dur(pAge)} — ${what}`]
    }
    if ((open.tool === 'Bash' || open.tool === 'PowerShell') && pAge > th.stallS) {
      return ['STALLED', `running ${dur(pAge)} with no result — ${what}`]
    }
    return ['RUNNING', `${dur(pAge)} — ${what}`]
  }

  if (a.status === 'idle' || (a.endedAt !== undefined && a.endedAt >= last.t)) {
    return ['DONE', finalText(events) || last.summary]
  }

  if (age > th.idleS) return ['IDLE', `silent ${dur(age)} with nothing running`]
  const call = events.findLast(e => e.kind === 'tool_use')
  return ['WORKING', call ? `${call.tool}: ${call.summary}` : last.summary]
}

function loop(uses: readonly Ev[], n: number): [string, number] | undefined {
  const counts = new Map<string, number>()
  let worst: [string, number] | undefined
  for (const e of uses) {
    if (e.tool && EDIT_TOOLS.has(e.tool)) {
      counts.clear()
      worst = undefined
      continue
    }
    if (!e.key) continue
    const c = (counts.get(e.key) ?? 0) + 1
    counts.set(e.key, c)
    if (c >= n && (!worst || c > worst[1])) worst = [e.summary, c]
  }
  return worst
}

function flags(st: Status, a: AgentFeed, feed: Feed, events: readonly Ev[], now: number, th: Thresholds, probe?: Probe): Flag[] {
  const out: Flag[] = []
  const uses = events.filter(e => e.kind === 'tool_use')
  const results = events.filter(e => e.kind === 'tool_result')

  const l = loop(uses.slice(-th.loopWindow), th.loopN)
  if (l && !st.finished) out.push({ code: 'LOOP', severity: 'bad', detail: `${l[1]}× with no edit between: ${l[0].slice(0, 120)}` })

  let streak = 0
  for (let i = results.length - 1; i >= 0 && results[i]!.isError; i--) streak++
  if (streak >= th.errorStreak && !st.finished) out.push({ code: 'ERRORS', severity: 'warn', detail: `last ${streak} tool calls failed` })

  if (a.worktree) {
    const root = a.worktree.replace(/\/+$/, '')
    const proj = projectRoot(root)
    const outside = [
      ...new Set(
        uses
          .filter(e => e.tool && EDIT_TOOLS.has(e.tool) && e.path?.startsWith(proj + '/') && !e.path.startsWith(root + '/'))
          .map(e => e.path!),
      ),
    ].sort()
    if (outside.length) {
      out.push({ code: 'OUTSIDE', severity: 'bad', detail: `edited the main checkout, not its worktree: ${outside.slice(0, 3).join(', ')}` })
    }
  }

  if (st.offBrief.length) {
    out.push({
      code: 'OFF-BRIEF',
      severity: 'info',
      detail: `${st.offBrief.length} file(s) the brief never names: ${st.offBrief.slice(0, 4).join(', ')}`,
    })
  }

  if (probe?.ownBranch && probe.branch && probe.branch !== probe.ownBranch && !st.finished) {
    out.push({ code: 'BRANCH', severity: 'warn', detail: `on ${probe.branch}, expected ${probe.ownBranch}` })
  }

  if (a.worktree) {
    const firstEdit = uses.find(e => e.tool && EDIT_TOOLS.has(e.tool))
    if (firstEdit && probe?.behind !== 0) {
      const leadMerge = feed.leadMerges.some(t => t < firstEdit.t)
      const merged = uses.find(isBaseMerge)
      if (leadMerge && (!merged || merged.t > firstEdit.t)) {
        let detail = 'edited before merging the base branch, which had moved since its worktree was made'
        if (probe?.behind) detail += ` (${probe.behind} commit${probe.behind !== 1 ? 's' : ''} behind)`
        out.push({ code: 'STALE-BASE', severity: 'warn', detail })
      }
    }
  }

  const lastCommit = uses.filter(isCommit).at(-1)?.t
  const firstUnc = uses.find(e => e.tool && EDIT_TOOLS.has(e.tool) && (lastCommit === undefined || e.t > lastCommit))
  if (firstUnc && !st.finished) {
    const unc = (now - firstUnc.t) / 1000
    if (unc > th.uncommittedS) out.push({ code: 'UNCOMMITTED', severity: 'warn', detail: `edits uncommitted for ${dur(unc)}` })
  }

  if (a.ctx >= th.ctxBad) out.push({ code: 'CTX', severity: 'bad', detail: `context at ${Math.floor(a.ctx / 1000)}k tokens` })
  else if (a.ctx >= th.ctxWarn) out.push({ code: 'CTX', severity: 'warn', detail: `context at ${Math.floor(a.ctx / 1000)}k tokens` })

  const bg = uses.filter(e => e.background)
  if (bg.length) {
    const against = briefWantsForeground(a.brief)
    out.push({
      code: 'BG',
      severity: against ? 'warn' : 'info',
      detail: `${bg.length} background/detached launch(es)` + (against ? ' — its brief says run in the foreground' : ''),
    })
  }

  const denied = results.filter(e => e.rejected)
  const refused = results.filter(e => e.refused)
  if (denied.length || refused.length) {
    const parts: string[] = []
    let loud = false
    if (denied.length) {
      const reasons = [...new Set(denied.flatMap(e => [...(e.text ?? '').matchAll(DENIAL_REASON_RE)].map(m => m[1]!)))].sort()
      parts.push(`${denied.length} tool call(s) denied${reasons.length ? ` (${reasons.join(', ')})` : ''}`)
      loud = now - denied[denied.length - 1]!.t < 30 * 60_000
    }
    if (refused.length) {
      parts.push(`${refused.length} refused by a guard`)
      const i = results.findLastIndex(e => e.refused)
      const pushing = i > 0 && results[i - 1]!.refused === true
      loud = loud || (pushing && now - refused[refused.length - 1]!.t < 30 * 60_000)
    }
    out.push({ code: 'DENIED', severity: loud ? 'warn' : 'info', detail: parts.join('; ') })
  }

  if (st.finished) {
    // History, not something to act on, except leftovers in the worktree.
    for (const f of out) if (f.code !== 'OUTSIDE' && f.code !== 'ORPHAN') f.severity = 'info'
  }
  return out
}

/** One agent's state and flags at `now` (epoch ms). */
export function assess(a: AgentFeed, feed: Feed, now: number, th: Thresholds = THRESHOLDS, probe?: Probe): Status {
  const events = a.events
  const last = events[events.length - 1]
  const [severity, icon] = STATES.STARTING!
  const st: Status = {
    state: 'STARTING',
    severity,
    icon,
    detail: '',
    quietS: last ? (now - last.t) / 1000 : 0,
    edits: [],
    offBrief: [],
    commits: 0,
    flags: [],
    finished: false,
  }
  if (!last) return st

  const root = a.worktree?.replace(/\/+$/, '')
  const mentioned = briefPaths(a.brief)
  const seen: string[] = []
  for (const e of events) {
    if (e.kind === 'tool_use' && e.tool && EDIT_TOOLS.has(e.tool) && e.path && !seen.includes(e.path)) seen.push(e.path)
    if (isCommit(e)) st.commits++
  }
  st.edits = seen.map(p => rel(p, root))
  st.offBrief = root && mentioned.size ? seen.filter(p => p.startsWith(root + '/')).map(p => rel(p, root)).filter(r => !onBrief(r, mentioned)) : []

  const [s, detail] = state(a, events, now, th)
  st.state = s
  st.detail = detail
  ;[st.severity, st.icon] = STATES[s]!
  st.finished = st.severity === 'done'
  st.flags = flags(st, a, feed, events, now, th, probe)
  return st
}

export function sortKey(r: { state: string; flags: readonly Flag[]; quietS: number; severity: StateSeverity }): [number, number, number] {
  const flagRank = r.flags.some(f => f.severity === 'bad') ? 0 : r.flags.length ? 1 : 2
  const i = STATE_ORDER.indexOf(r.state)
  return [i < 0 ? STATE_ORDER.length : i, flagRank, r.severity === 'done' ? r.quietS : -r.quietS]
}

export function compareRows(a: Parameters<typeof sortKey>[0], b: Parameters<typeof sortKey>[0]): number {
  const ka = sortKey(a)
  const kb = sortKey(b)
  for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!
  return 0
}
