// Phase 2: the mod's own record of what each subagent does, built from the
// engine's events as they happen (no transcript tailing). Pure: the hooks in
// register.tsx hand it times and inputs.
//
// This is the only module that knows how a tool call is summarised; it
// mirrors tracon/transcript.py's `_tool_use_event`.

import type { AgentFeed, Ev, Feed } from '../types'

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
/** Tools that return in well under a second; a pending one is waiting on a person. */
export const INSTANT_TOOLS = new Set([...EDIT_TOOLS, 'Read', 'Grep', 'Glob', 'LS', 'TodoWrite', 'ToolSearch'])
export const HANDBACK_TOOLS = new Set(['SubagentHandback'])

const REJECTED_MARKERS = [
  "doesn't want to proceed",
  'tool use was rejected',
  'Request interrupted by user',
  'Permission for this action was denied',
]
const REFUSED_MARKERS = ['Refusing to run', '<tool_use_error>Blocked:']

export const COMMIT_RE = /\bgit\s+commit\b/
export const MERGE_BASE_RE = /\bgit\s+(merge|rebase|pull|reset)\b[^\n;&|]*\b(master|main)\b/
/** nohup, setsid, disown, or a lone trailing `&` (not `&&`): work that outlives the tool call. */
const DETACH_RE = /\bnohup\b|\bsetsid\b|\bdisown\b|(?<![&>|])&\s*(?:$|;|\n|\))/
const WORKTREE_RE = /^(.*?\/\.claude\/worktrees\/[^/]+)\//

/** Events kept per agent; `calls` keeps the full count. */
export const MAX_EVENTS = 300
const ERROR_TEXT_MAX = 1500

export const emptyFeed = (): Feed => ({ agents: {}, leadMerges: [] })

export const slash = (p: string): string => p.replace(/\\/g, '/')

export function oneLine(s: string, n = 140): string {
  const t = s.split(/\s+/).filter(Boolean).join(' ')
  return t.length <= n ? t : t.slice(0, n - 1) + '…'
}

export function rel(path: string, root: string | undefined): string {
  if (!root) return path
  const r = root.replace(/\/+$/, '') + '/'
  return path.startsWith(r) ? path.slice(r.length) : path
}

export function worktreeOf(path: string): string | undefined {
  return WORKTREE_RE.exec(path)?.[1]
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const sorted = (v: unknown): string => JSON.stringify(v, Object.keys((v ?? {}) as object).sort())

/** A tool call as an event: what the feed shows, what LOOP compares, the path it touches. */
export function toolUse(t: number, tool: string, id: string, input: Record<string, unknown>, root?: string): Ev {
  let path = ''
  let summary: string
  let key: string
  // The first path an agent touches may be what tells us its worktree.
  const p = slash(str(input.file_path) || str(input.notebook_path))
  root ??= worktreeOf(p)
  if (EDIT_TOOLS.has(tool)) {
    path = slash(str(input.file_path) || str(input.notebook_path))
    summary = rel(path, root)
    key = ''
  } else if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = str(input.command)
    const desc = str(input.description)
    summary = desc ? `${desc}  $ ${oneLine(cmd, 80)}` : oneLine(cmd)
    key = `${tool}:${cmd.trim()}`
  } else if (tool === 'Read') {
    path = slash(str(input.file_path))
    const range = input.offset ? `:${String(input.offset)}` : ''
    summary = rel(path, root) + range
    key = `Read:${rel(path, root)}${range}:${String(input.limit ?? '')}`
  } else if (tool === 'Grep' || tool === 'Glob') {
    summary = `${str(input.pattern)}  ${rel(slash(str(input.path)), root)}`.trim()
    key = `${tool}:${sorted(input)}`
  } else if (HANDBACK_TOOLS.has(tool)) {
    summary = oneLine(str(input.message), 200)
    key = ''
  } else if (tool === 'SendMessage') {
    summary = `→ ${str(input.to) || '?'}: ${oneLine(String(input.message ?? ''), 140)}`
    key = `${tool}:${sorted(input)}`
  } else {
    summary = oneLine(JSON.stringify(input), 120)
    key = `${tool}:${sorted(input)}`
  }
  const isShell = tool === 'Bash' || tool === 'PowerShell'
  const detached = isShell && !input.run_in_background && DETACH_RE.test(str(input.command))
  const ev: Ev = { t, kind: 'tool_use', tool, id, summary, key }
  if (path) ev.path = path
  if (input.run_in_background || detached) ev.background = true
  if (detached) ev.detached = true
  return ev
}

/** What a tool call answered, as an event. */
export function toolResult(t: number, id: string, res: { isError?: boolean; deny?: string; text?: string }): Ev {
  const text = res.deny ?? res.text ?? ''
  const isError = res.isError === true || res.deny !== undefined
  const ev: Ev = { t, kind: 'tool_result', id, summary: oneLine(text, 200) }
  if (isError) {
    ev.isError = true
    ev.text = text.slice(0, ERROR_TEXT_MAX)
    if (res.deny !== undefined || REJECTED_MARKERS.some(m => text.includes(m))) ev.rejected = true
    else if (REFUSED_MARKERS.some(m => text.includes(m))) ev.refused = true
  }
  return ev
}

export function newAgent(id: string, t: number, init: Partial<AgentFeed> = {}): AgentFeed {
  return {
    id,
    description: init.description ?? id.slice(0, 8),
    type: init.type ?? '',
    brief: init.brief ?? '',
    model: init.model ?? '',
    startedAt: t,
    events: [],
    ctx: 0,
    calls: 0,
    ...init,
  }
}

/** Adds an event (mutates), keeping the cap and learning the worktree from paths. */
export function push(a: AgentFeed, ev: Ev): void {
  a.events.push(ev)
  if (a.events.length > MAX_EVENTS) a.events.splice(0, a.events.length - MAX_EVENTS)
  if (ev.kind === 'tool_use') {
    a.calls += 1
    if (!a.worktree && ev.path) a.worktree = worktreeOf(ev.path)
  }
}

export function markAsked(a: AgentFeed, toolUseId: string): void {
  const ev = a.events.findLast(e => e.kind === 'tool_use' && e.id === toolUseId)
  if (ev) ev.asked = true
}

export const isCommit = (e: Ev): boolean => e.kind === 'tool_use' && !!e.key && COMMIT_RE.test(e.key)
export const isBaseMerge = (e: Ev): boolean => e.kind === 'tool_use' && !!e.key && MERGE_BASE_RE.test(e.key)

/** The calls still open: no result yet. */
export function pending(events: readonly Ev[]): Ev | undefined {
  const done = new Set(events.filter(e => e.kind === 'tool_result').map(e => e.id))
  return events.find(e => e.kind === 'tool_use' && e.id && !done.has(e.id))
}

/** The agent a lead's SendMessage or TaskStop names: by id, id prefix or name. */
export function agentNamed(feed: Feed, to: string): AgentFeed | undefined {
  if (!to) return undefined
  const all = Object.values(feed.agents)
  return all.find(a => a.id === to) ?? all.find(a => a.name === to) ?? all.find(a => a.id.startsWith(to))
}

export function activityKind(tool: string | undefined): 'edit' | 'shell' | 'read' | 'other' {
  if (!tool) return 'other'
  if (EDIT_TOOLS.has(tool)) return 'edit'
  if (tool === 'Bash' || tool === 'PowerShell') return 'shell'
  if (tool === 'Read' || tool === 'Grep' || tool === 'Glob' || tool === 'LS') return 'read'
  return 'other'
}
