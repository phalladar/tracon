// Everything about the lane at one moment: one row per agent. The mod's own
// port assesses an agent whose events it has seen, because the engine tells it
// what a transcript can't (a call was let through, a reply is on its way). The
// Python core's snapshot adds what only a process probe finds, and stands
// alone for an agent the mod never heard. Pure.

import type { AgentFeed, Feed, Flag, JudgeBook, Lane, PySnapshot, Row, StateSeverity } from '../types'
import { compose } from './advice'
import { EDIT_TOOLS, activityKind, oneLine, pending, rel } from './feed'
import { isDismissed, latest } from './judge'
import { STATES, assess, compareRows, dur, projectRoot, type Probe, type Status, type Thresholds, THRESHOLDS } from './signals'

export const JUDGE_FLAGS: Record<string, [string, 'warn' | 'bad']> = { drifting: ['DRIFT', 'warn'], stuck: ['STUCK', 'bad'] }

export function cardLabel(description: string, id: string): string {
  const d = description.trim()
  const head = d ? d.split(/\s+/)[0]! : id.slice(0, 6)
  return head.startsWith('#') ? head : head.slice(0, 8)
}

function relToAgent(path: string, a: AgentFeed): string | undefined {
  for (const root of [a.worktree, a.worktree ? projectRoot(a.worktree) : undefined]) {
    if (root && path.startsWith(root.replace(/\/+$/, '') + '/')) return rel(path, root)
  }
  return a.worktree ? undefined : path
}

/**
 * Agents that edited the same file while both were alive: their branches may
 * conflict on merge. A live agent's life runs to `now`; a finished one's ends
 * at its last event.
 */
export function collisions(feed: Feed, finished: ReadonlyMap<string, boolean>, now: number): Map<string, Flag> {
  const agents = Object.values(feed.agents)
  const editors = new Map<string, string[]>()
  const life = new Map<string, [number, number]>()
  for (const a of agents) {
    if (!a.events.length) continue
    life.set(a.id, [a.events[0]!.t, finished.get(a.id) === false ? now : a.events[a.events.length - 1]!.t])
    for (const e of a.events) {
      if (e.kind !== 'tool_use' || !e.tool || !EDIT_TOOLS.has(e.tool) || !e.path) continue
      const r = relToAgent(e.path, a)
      if (!r) continue
      const list = editors.get(r) ?? []
      if (!list.includes(a.id)) list.push(a.id)
      editors.set(r, list)
    }
  }
  const overlap = (x?: [number, number], y?: [number, number]): boolean => !!x && !!y && x[0] <= y[1] && y[0] <= x[1]
  const hits = new Map<string, [string, string[]][]>()
  for (const [file, eds] of editors) {
    for (const id of eds) {
      const others = eds.filter(o => o !== id && overlap(life.get(id), life.get(o)))
      if (others.length) hits.set(id, [...(hits.get(id) ?? []), [file, others]])
    }
  }
  const out = new Map<string, Flag>()
  for (const [id, hs] of hits) {
    const liveOther = hs.some(([, others]) => others.some(o => finished.get(o) === false))
    const sev = finished.get(id) ? 'info' : liveOther ? 'warn' : 'info'
    const label = (o: string): string => cardLabel(feed.agents[o]?.description ?? '', o)
    const desc = hs
      .slice(0, 3)
      .map(([f, others]) => `${f} (also ${others.map(label).join(', ')})`)
      .join('; ')
    out.set(id, { code: 'COLLIDE', severity: sev, detail: `${hs.length} file(s) edited concurrently by another agent: ${desc}` })
  }
  return out
}

/** Flags the mod calls better than a transcript reader can: it sees results, context windows and where an agent really works. */
const NATIVE_FLAGS = new Set(['LOOP', 'CTX', 'OUTSIDE'])
/** Flags that stay worth acting on once the agent has finished. */
const LEFTOVERS = new Set(['OUTSIDE', 'ORPHAN'])

/** Which engine's state stands. The Python core's only where its process probe decides. */
function pythonDecides(py: string, native: string): boolean {
  if (py === 'ORPHANED') return true
  const byProbe = (s: string): boolean => s === 'RUNNING' || s === 'STALLED'
  return byProbe(py) && byProbe(native)
}

function mergeFlags(py: readonly Flag[], native: readonly Flag[], done: boolean): Flag[] {
  const out = [...native.filter(f => NATIVE_FLAGS.has(f.code)), ...py.filter(f => !NATIVE_FLAGS.has(f.code))].map(f => ({ ...f }))
  if (done) for (const f of out) if (!LEFTOVERS.has(f.code)) f.severity = 'info'
  return out
}

const sentence = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

/** What it is doing, or what is wrong, in words a person reads at a glance: no tool names, no command lines. */
export function headline(state: string, detail: string, a: AgentFeed | undefined, now: number): string {
  const open = a ? pending(a) : []
  const call = open.find(e => !e.ran && e.asked) ?? open[0]
  const what = call?.label ?? call?.summary ?? ''
  const age = call ? dur((now - call.t) / 1000) : ''
  if (state === 'BLOCKED' && call) return `Waiting ${age} for approval: ${what}`
  if (state === 'STALLED' && call) return `Running ${age} with no result: ${what}`
  if (state === 'WAITING') return 'Waiting on background work it launched'
  if (state === 'STARTING') return 'Starting up'
  if (state === 'RUNNING' || state === 'WORKING') {
    const last = a?.events.findLast(e => e.kind === 'tool_use')
    const doing = a?.doing || what || last?.label || last?.summary
    if (doing) return oneLine(doing, 200)
  }
  return sentence(detail)
}

/** The words put before the agent's row in the app's own list; empty when there is nothing to say. */
export function badge(r: Row): string {
  if (r.severity === 'done') return ''
  const loud = r.flags.filter(f => f.severity !== 'info').map(f => f.code)
  return [r.severity === 'bad' ? `${r.icon} ${r.state}` : '', loud.length ? `⚑ ${loud.join(' ')}` : ''].filter(Boolean).join(' ')
}

export type LaneInput = {
  feed: Feed
  py: PySnapshot | null
  /** `engine: python`: the core's row stands wherever it has one */
  isPyFinal?: boolean
  book: JudgeBook
  now: number
  th?: Thresholds
  probes?: Record<string, Probe>
  note?: string
  /** the judge's budget; absent with the judge off */
  budget?: number
}

export function buildLane({ feed, py, isPyFinal = false, book, now, th = THRESHOLDS, probes = {}, note, budget }: LaneInput): Lane {
  const native = new Map(Object.values(feed.agents).map(a => [a.id, assess(a, feed, now, th, probes[a.id])]))
  const finished = new Map([...native].map(([id, s]) => [id, s.finished]))
  const collide = collisions(feed, finished, now)
  const pyRows = new Map((py?.agents ?? []).map(a => [a.id, a]))
  const ids = [...new Set([...pyRows.keys(), ...native.keys()])]

  const rows: Row[] = ids.map(id => {
    const a = feed.agents[id]
    const p = pyRows.get(id)
    const n = native.get(id)
    const first = a?.events[0]
    const facts = {
      runS: first ? ((n?.finished ? a!.events[a!.events.length - 1]!.t : now) - first.t) / 1000 : 0,
      model: a?.model ?? '',
      ctx: a?.ctx ?? 0,
      ...(a?.ctxMax ? { ctxMax: a.ctxMax } : {}),
      edits: n?.edits.length ?? 0,
      commits: n?.commits ?? 0,
      now: '',
      needsYou: false,
    }
    const own = a !== undefined && a.events.length > 0
    let row: Row
    if (p && (!own || isPyFinal || pythonDecides(p.state, n!.state))) {
      const [sev, icon] = STATES[p.state] ?? [p.severity, '?']
      const severity = (p.severity ?? sev) as StateSeverity
      row = {
        ...facts,
        id,
        description: p.description,
        state: p.state,
        severity,
        icon: p.icon ?? icon,
        detail: p.detail ?? '',
        flags: own && !isPyFinal ? mergeFlags(p.flags, n!.flags, severity === 'done') : p.flags.map(f => ({ ...f })),
        quietS: p.quiet_s,
        source: 'tracon',
        nudge: '',
      }
    } else {
      const st: Status = n!
      row = {
        ...facts,
        id,
        description: a!.description,
        state: st.state,
        severity: st.severity,
        icon: st.icon,
        detail: st.detail,
        flags: p ? mergeFlags(p.flags, st.flags, st.finished) : [...st.flags, ...(collide.has(id) ? [collide.get(id)!] : [])],
        quietS: st.quietS,
        source: p ? 'tracon' : 'native',
        nudge: '',
      }
    }
    // The core's own nudge text, as long as it still says what the row says.
    const codes = (fs: readonly Flag[]): string => fs.map(f => f.code).sort().join()
    if (p?.nudge && p.state === row.state && codes(p.flags) === codes(row.flags)) row.nudge = p.nudge

    const lastUse = a?.events.findLast(e => e.kind === 'tool_use')
    if (lastUse) row.activity = { kind: activityKind(lastUse.tool), text: `${lastUse.tool}: ${lastUse.summary}` }

    const j = latest(book, id)
    let judged = false
    if (j) {
      const dismissed = isDismissed(book, id, j)
      row.judge = { verdict: j.verdict, doing: j.doing, concern: j.concern, made: j.made, dismissed }
      const jf = JUDGE_FLAGS[j.verdict]
      if (jf && row.severity !== 'done' && !dismissed && !row.flags.some(f => f.code === jf[0])) {
        row.flags.push({ code: jf[0], severity: jf[1], detail: j.concern || j.doing })
        judged = true
      }
    }
    row.now = headline(row.state, row.detail, a, now)
    row.needsYou = row.severity === 'bad' || (row.severity !== 'done' && row.flags.some(f => f.severity === 'bad'))
    if (!row.nudge || judged) {
      row.nudge = compose(
        { ...row, judge: row.judge && { verdict: row.judge.verdict, concern: row.judge.concern, dismissed: row.judge.dismissed } },
        a,
      )
    }
    return row
  })
  rows.sort((x, y) => Number(y.needsYou) - Number(x.needsYou) || compareRows(x, y))

  return {
    lane: py?.lane ?? '',
    asOf: now,
    rows,
    engine: py ? 'tracon' : 'native',
    ...(note ? { note } : {}),
    ...(budget !== undefined ? { judge: { spent: book.spent, budget } } : {}),
  }
}

/** "5 agents · ⛔ 1 · ⏸ 1 · ● 3": the band's and the status line's summary. */
export function summary(lane: Lane): string {
  const counts = new Map<string, number>()
  for (const r of lane.rows) counts.set(r.icon, (counts.get(r.icon) ?? 0) + 1)
  const parts = [...counts].map(([icon, n]) => `${icon} ${n}`)
  const n = lane.rows.length
  return [`${n} agent${n === 1 ? '' : 's'}`, ...parts].join(' · ')
}
