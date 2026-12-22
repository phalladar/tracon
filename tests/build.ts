// A synthetic agent for the tests, like tracon's `Builder`: times are seconds
// from T0, and each call returns the builder so a test reads as a story.

import type { AgentFeed, Feed } from '../types'
import { emptyFeed, markAsked, markRan, newAgent, push, toolResult, toolUse } from '../hooks/feed'

export const T0 = 1_800_000_000_000
export const at = (s: number) => T0 + s * 1000
export const WT = 'C:/repo/.claude/worktrees/agent-a1'

export class Agent {
  feed: AgentFeed
  private n = 0
  constructor(id = 'a1', init: Partial<AgentFeed> = {}) {
    this.feed = newAgent(id, T0, { description: '#7 Fix the parser', brief: 'Fix src/parser.ts. Run tests in the foreground.', ...init })
  }
  call(s: number, tool: string, input: Record<string, unknown>, result?: { s: number; isError?: boolean; text?: string; deny?: string; result?: unknown }) {
    const id = `t${++this.n}`
    push(this.feed, toolUse(at(s), tool, id, input, this.feed.worktree))
    if (result) push(this.feed, toolResult(at(result.s), id, result, tool))
    return this
  }
  /** The permission check asked about the last call. */
  asked() {
    markAsked(this.feed, `t${this.n}`)
    return this
  }
  /** The last call was let through and started. */
  ran() {
    markRan(this.feed, `t${this.n}`)
    return this
  }
  ok(s: number, tool: string, input: Record<string, unknown>) {
    return this.call(s, tool, input, { s: s + 1, text: 'ok' })
  }
  edit(s: number, path: string) {
    return this.ok(s, 'Edit', { file_path: path, old_string: 'a', new_string: 'b' })
  }
  bash(s: number, command: string, extra: Record<string, unknown> = {}) {
    return this.ok(s, 'Bash', { command, ...extra })
  }
  open(s: number, tool: string, input: Record<string, unknown>) {
    return this.call(s, tool, input)
  }
  says(s: number, text: string, final = false) {
    push(this.feed, { t: at(s), kind: 'text', summary: text, final })
    return this
  }
  set(patch: Partial<AgentFeed>) {
    Object.assign(this.feed, patch)
    return this
  }
}

export function lane(...agents: Agent[]): Feed {
  const feed = emptyFeed()
  for (const a of agents) feed.agents[a.feed.id] = a.feed
  return feed
}
