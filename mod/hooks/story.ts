// One agent's feed as a person reads it: its brief, what it said, what the
// lead told it, and runs of tool calls folded into one line each. The pane's
// version of tracon/app.py's `fold`. Pure.

import type { AgentFeed, Ev } from '../types'
import { HANDBACK_TOOLS, activityKind, oneLine } from './feed'

export type Block =
  | { kind: 'brief' | 'said' | 'lead'; t: number; text: string }
  | {
      kind: 'calls'
      t: number
      total: number
      /** tool, how many, its activity colour; in the order first used */
      tools: [string, number, ReturnType<typeof activityKind>][]
      failed: number
      denied: number
      refused: number
      last: string
    }

/** MCP tools carry their server's name; the feed shows the tool's own. */
const shortTool = (tool: string): string => tool.replace(/^mcp__.*?__/, '')

function calls(run: readonly Ev[]): Block {
  const uses = run.filter(e => e.kind === 'tool_use')
  const bad = run.filter(e => e.kind === 'tool_result')
  const tools = new Map<string, [string, number, ReturnType<typeof activityKind>]>()
  for (const e of uses) {
    const name = shortTool(e.tool ?? '?')
    const at = tools.get(name)
    if (at) at[1] += 1
    else tools.set(name, [name, 1, activityKind(e.tool)])
  }
  const last = uses[uses.length - 1]
  return {
    kind: 'calls',
    t: run[0]!.t,
    total: uses.length,
    tools: [...tools.values()],
    failed: bad.filter(e => !e.rejected && !e.refused).length,
    denied: bad.filter(e => e.rejected).length,
    refused: bad.filter(e => e.refused).length,
    last: last ? (last.label ?? last.summary) : '',
  }
}

/** The brief, then the last `max` blocks; `earlier` says how many were left out. */
export function story(a: AgentFeed, max = 8): { blocks: Block[]; earlier: number } {
  const out: Block[] = []
  let run: Ev[] = []
  const close = (): void => {
    if (run.length) out.push(calls(run))
    run = []
  }
  for (const e of a.events) {
    if (e.kind === 'tool_result' && !e.isError) continue // a result that went fine adds nothing to its call
    if (e.kind === 'tool_result' || (e.kind === 'tool_use' && !HANDBACK_TOOLS.has(e.tool ?? ''))) {
      run.push(e)
      continue
    }
    close()
    out.push({ kind: e.kind === 'lead' ? 'lead' : 'said', t: e.t, text: e.summary })
  }
  close()
  const shown = out.slice(-max)
  const brief: Block[] = a.brief ? [{ kind: 'brief', t: a.startedAt, text: oneLine(a.brief, 300) }] : []
  return { blocks: [...brief, ...shown], earlier: out.length - shown.length }
}
