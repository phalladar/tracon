// Phase 3: a port of tracon/advice.py. The note the "Nudge lead" button sends:
// what tracon sees about one agent and what the lead can do about it. Pure.

import type { AgentFeed, Flag } from '../types'

export const STATE_ADVICE: Record<string, string> = {
  BLOCKED:
    "It is waiting on a permission prompt you can't answer. Tell the user which prompt it is, " +
    'or TaskStop it and re-dispatch with that tool allowed or avoided.',
  IDLE:
    'It has gone quiet with nothing running. SendMessage it to ask where it is and what it needs, ' +
    'or TaskStop it and re-dispatch the rest.',
  STALLED:
    'Its process has run a long time with no file change: likely a hung test or a watcher. ' +
    'Tell it to kill that process and run with a timeout, or TaskStop it.',
  ORPHANED: 'A detached process it started is still running with nobody watching it. Kill that process.',
  WAITING: 'It is waiting on background work it launched. Usually fine; if that work is stuck, treat it as STALLED.',
}

export const FLAG_ADVICE: Record<string, string> = {
  LOOP: 'It is repeating itself. SendMessage it the piece it is missing, or TaskStop it.',
  ERRORS: 'Its recent tool calls failed. Check whether it is recovering before you step in.',
  DENIED:
    'Tool calls were denied or refused. If it needs a denied permission, ask the user to allow it, then tell the agent ' +
    "to retry; if a guard refused it, tell it to do what the refusal says, or to report what it can't do.",
  OUTSIDE: 'It edited the main checkout instead of its worktree. Check `git status` there and undo or move those edits.',
  BRANCH: "Its worktree is on a different branch from the one it was given. Check it hasn't committed to the wrong branch before merging.",
  'STALE-BASE': 'It started editing on a base that has since moved. Tell it to merge the base branch before going further.',
  COLLIDE: 'Another agent edited the same file concurrently. Decide which agent owns it, or plan the merge order.',
  'OFF-BRIEF': "It edited files the brief doesn't name. Worth a question only if they look unrelated.",
  BG: 'It launched background runs. If its brief says foreground, remind it.',
  UNCOMMITTED: 'Its edits have been uncommitted a long time. Tell it to commit.',
  CTX:
    'Its context is large; it will slow down and forget instructions. Tell it to wrap up and hand back, ' +
    'or re-dispatch the rest fresh.',
  ORPHAN: 'A detached process is still running from its worktree. Kill it once nothing needs it.',
  DRIFT:
    "It may be off the brief (the judge's concern above). If so, SendMessage it to get back to the brief; " +
    'if the extra work is fine, SendMessage it that it is approved, so the judge counts it as part of the brief.',
  STUCK: "It may be stuck (the judge's concern above). Give it the missing piece, or TaskStop it and re-dispatch.",
}

/** Flags where the refusal's own words let the lead check the claim in one glance. */
const QUOTE_REFUSAL_FOR = new Set(['DENIED', 'DRIFT', 'STUCK'])

export type NudgeInput = {
  id: string
  description: string
  state: string
  detail: string
  flags: readonly Flag[]
  judge?: { verdict: string; concern: string; dismissed: boolean }
}

export function compose(st: NudgeInput, feed?: AgentFeed): string {
  const lines = [`[tracon] Agent "${st.description}" (agentId ${st.id}) is ${st.state}: ${st.detail}`.replace(/:\s*$/, '')]
  const loud = st.flags.filter(f => f.severity !== 'info')
  const flags = loud.length ? loud : st.flags
  if (flags.length) lines.push('', 'Flags:', ...flags.map(f => `- ${f.code}: ${f.detail}`))
  const j = st.judge
  if (j?.concern && !j.dismissed && !flags.some(f => f.detail === j.concern)) lines.push('', `Judge (${j.verdict}): ${j.concern}`)
  if (feed && flags.some(f => QUOTE_REFUSAL_FOR.has(f.code))) {
    const blocked = feed.events.filter(e => e.kind === 'tool_result' && (e.rejected || e.refused))
    const e = blocked[blocked.length - 1]
    if (e) {
      const d = new Date(e.t)
      const when = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` + (blocked.length > 1 ? `, ${blocked.length} in all` : '')
      const text = (e.text ?? e.summary).replaceAll(feed.worktree ?? '\u0000', '<worktree>')
      lines.push('', `Its last refusal (${when}): ${text.length <= 500 ? text : text.slice(0, 499) + '…'}`)
    }
  }
  const tips = STATE_ADVICE[st.state] ? [STATE_ADVICE[st.state]!] : []
  for (const code of new Set(flags.filter(f => f.severity !== 'info').map(f => f.code))) {
    const tip = FLAG_ADVICE[code]
    if (tip) tips.push(tip)
  }
  if (tips.length) lines.push('', 'Suggested:', ...tips.map(t => `- ${t}`))
  lines.push('', "Sent by the user from tracon, which monitors this session's subagents. Verify before acting.")
  return lines.join('\n')
}
