// Everything about the lane at one moment: one row per agent. Rows come from
// the Python core's snapshot when it answers (Phase 1) and from the mod's own
// port otherwise (Phase 3); the live activity line and the judge (Phase 2) are
// the mod's either way. Pure.

import type { AgentFeed, Feed, Flag, JudgeBook, Lane, PySnapshot, Row, StateSeverity } from '../types'
import { compose } from './advice'
import { EDIT_TOOLS, activityKind, rel } from './feed'
import { isDismissed, latest } from './judge'
import { STATES, assess, compareRows, projectRoot, type Probe, type Thresholds, THRESHOLDS } from './signals'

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

export type LaneInput = {
  feed: Feed
  py: PySnapshot | null
  book: JudgeBook
  now: number
  th?: Thresholds
  probes?: Record<string, Probe>
  note?: string
}

export function buildLane({ feed, py, book, now, th = THRESHOLDS, probes = {}, note }: LaneInput): Lane {
  const native = new Map(Object.values(feed.agents).map(a => [a.id, assess(a, feed, now, th, probes[a.id])]))
  const finished = new Map([...native].map(([id, s]) => [id, s.finished]))
  const collide = collisions(feed, finished, now)
  const pyRows = new Map((py?.agents ?? []).map(a => [a.id, a]))
  const ids = [...new Set([...pyRows.keys(), ...native.keys()])]

  const rows: Row[] = ids.map(id => {
    const a = feed.agents[id]
    const p = pyRows.get(id)
    const n = native.get(id)
    let row: Row
    if (p) {
      const [sev, icon] = STATES[p.state] ?? [p.severity, '?']
      row = {
        id,
        description: p.description,
        state: p.state,
        severity: (p.severity ?? sev) as StateSeverity,
        icon: p.icon ?? icon,
        detail: p.detail ?? '',
        flags: [...p.flags],
        quietS: p.quiet_s,
        source: 'tracon',
        nudge: p.nudge ?? '',
      }
    } else {
      row = {
        id,
        description: a!.description,
        state: n!.state,
        severity: n!.severity,
        icon: n!.icon,
        detail: n!.detail,
        flags: [...n!.flags, ...(collide.has(id) ? [collide.get(id)!] : [])],
        quietS: n!.quietS,
        source: 'native',
        nudge: '',
      }
    }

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
    if (!row.nudge || judged) {
      row.nudge = compose(
        { ...row, judge: row.judge && { verdict: row.judge.verdict, concern: row.judge.concern, dismissed: row.judge.dismissed } },
        a,
      )
    }
    return row
  })
  rows.sort(compareRows)

  return {
    lane: py?.lane ?? '',
    asOf: now,
    rows,
    engine: py ? 'tracon' : 'native',
    ...(note ? { note } : {}),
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
