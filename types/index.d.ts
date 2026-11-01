// The mod's shared types and its $.state contract.

export type Severity = 'bad' | 'warn' | 'info'
export type StateSeverity = 'bad' | 'warn' | 'ok' | 'done'

/** One thing an agent did, as the engine reported it (the mod's own transcript). */
export type Ev = {
  /** epoch ms */
  t: number
  kind: 'tool_use' | 'tool_result' | 'text' | 'lead'
  tool?: string
  /** tool_use_id, joining a tool_use to its tool_result */
  id?: string
  summary: string
  /** what makes two calls "the same call" for LOOP; empty for edits */
  key?: string
  /** file path, forward slashes */
  path?: string
  background?: boolean
  detached?: boolean
  isError?: boolean
  rejected?: boolean
  refused?: boolean
  /** an error result's text, kept for the judge and the nudge */
  text?: string
  /** the permission check answered "ask" for this tool_use */
  asked?: boolean
  /** a final text: the step ended its turn */
  final?: boolean
}

export type AgentFeed = {
  id: string
  description: string
  type: string
  brief: string
  model: string
  name?: string
  /** first event, epoch ms */
  startedAt: number
  events: Ev[]
  /** context size of its last request, tokens */
  ctx: number
  /** tool calls seen in all (events are capped) */
  calls: number
  /** the root of its worktree, when its paths show one */
  worktree?: string
  /** the lead's TaskStop, epoch ms */
  stoppedAt?: number
  /** the engine's status from $.agent.list() */
  status?: string
  /** epoch ms of the last turn end */
  endedAt?: number
}

export type Feed = {
  agents: Record<string, AgentFeed>
  /** epoch ms of each base-branch merge the lead ran */
  leadMerges: number[]
}

export type Flag = { code: string; severity: Severity; detail: string }

export type Judgment = {
  verdict: 'on_track' | 'drifting' | 'stuck' | 'unclear'
  doing: string
  concern: string
  /** tool calls seen when it was made */
  calls: number
  /** epoch ms */
  made: number
  cost: number
  error?: string
  promptV: string
}

export type JudgeBook = {
  history: Record<string, Judgment[]>
  /** agent id -> `made` of each dismissed judgment */
  dismissed: Record<string, number[]>
  spent: number
}

/** One agent as `tracon --once --json` reports it. */
export type PyAgent = {
  id: string
  description: string
  state: string
  severity: StateSeverity
  icon?: string
  detail?: string
  flags: Flag[]
  quiet_s: number
  judge: { verdict: string; dismissed: boolean } | null
  nudge?: string
}

export type PySnapshot = {
  session: string
  lane: string | null
  as_of: string
  agents: PyAgent[]
}

/** One row of the pane. */
export type Row = {
  id: string
  description: string
  state: string
  severity: StateSeverity
  icon: string
  detail: string
  flags: Flag[]
  quietS: number
  /** the last thing it did, live from the engine */
  activity?: { kind: 'edit' | 'shell' | 'read' | 'other'; text: string }
  judge?: { verdict: string; doing: string; concern: string; made: number; dismissed: boolean }
  /** who assessed it: the Python core or the mod's own port */
  source: 'tracon' | 'native'
  nudge: string
}

export type Lane = {
  lane: string
  /** epoch ms */
  asOf: number
  rows: Row[]
  /** "tracon" while the Python core answers, else "native" */
  engine: 'tracon' | 'native'
  /** why the Python core isn't used, when it isn't */
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    tracon: {
      lane: Shaped<Lane | null>
      feed: Shaped<Feed | null>
      expanded: string | null
      bandHidden: boolean
    }
  }
}
