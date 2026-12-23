// The hooks end to end: the engine's events go in beneath the mod, the clock
// is mocked, and the pane and band are drawn on the terminal and the desktop.

import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = 1_800_000_000_000
const WT = 'C:/repo/.claude/worktrees/agent-a1'

const PANE = {
  plugin: 'tracon',
  component: 'Pane',
  requestId: 'tracon',
  props: {
    title: 'tracon',
    isFocused: true,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'tracon',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const AGENT = {
  id: 'a1',
  description: '#7 Fix the parser',
  type: 'general-purpose',
  status: 'running',
  kind: 'local_agent',
  taskStatus: 'running',
  label: '#7 Fix the parser',
  startTime: T0,
  cwd: WT,
  model: 'haiku',
  contextWindowSize: 200_000,
  tokenCount: 40_000,
  tokenSamples: [40_000],
  cost: { usd: 0 },
  hasRow: true,
} as const

const agent = (status: 'running' | 'completed' = 'running') => ({ ...AGENT, status, taskStatus: status, tokenSamples: [...AGENT.tokenSamples] })

const ROW = { plugin: 'tracon', component: 'AgentRow' as const, requestId: 'a1', props: { ...agent(), rowIds: ['a1'], isHidden: false } }

type World = {
  sent: string[]
  appended: string[]
  toasts: string[]
  /** how often the pane was opened, and whether it is up */
  opens: number
  isOpen: boolean
  surfaces: ('terminal' | 'desktop')[]
  /** how often the `tracon` command was run */
  runs: number
  /** the engine's list: one agent, or none */
  agents: 'running' | 'completed' | 'none'
  release: () => void
  /** the permission check holds every call until `release`, as a prompt nobody answers does */
  isHeld: boolean
  /** the check answers "ask" and something other than a person lets it through, as auto mode's classifier does */
  isAsked: boolean
  /** the CLI's one agent; absent, the command isn't there */
  py?: Record<string, unknown>
}

const world = (surface: 'terminal' | 'desktop', over: Partial<World> = {}): World => ({
  sent: [],
  appended: [],
  toasts: [],
  opens: 0,
  isOpen: false,
  surfaces: [surface],
  runs: 0,
  agents: 'running',
  release: () => {},
  isHeld: false,
  isAsked: false,
  ...over,
})

const ran = (exitCode: number, stdout: string, stderr = '') => ({ value: { exitCode, stdout, stderr, signal: null, isStdoutTruncated: false, isStderrTruncated: false } })

/** The engine beneath the mod: one running agent; tracon's CLI absent unless `py` is set. */
function engine(on: On, w: World) {
  mock.store(on)
  mock.env(on, {})
  on('ui.toast', (_, e) => {
    w.toasts.push(String(e.text))
    return { value: undefined }
  })
  on('session.id', () => ({ value: 's1' }))
  on('session.surfaces', () => ({ value: w.surfaces }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('command.register', () => ({ value: { command: 'tracon' } }))
  on('ui.open', () => {
    w.opens += 1
    w.isOpen = true
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: w.isOpen ? [{ id: 'tracon', title: 'tracon', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.component === 'AgentRow' ? e.props.label : 'engine'}</Text>
  })
  on('agent.list', () => ({ value: w.agents === 'none' ? [] : [agent(w.agents)] }))
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'tracon') return ran(1, '')
    w.runs += 1
    return w.py
      ? ran(0, JSON.stringify({ session: 's1', lane: 'parser-lane', as_of: '', agents: [{ id: 'a1', description: '#7 Fix the parser', icon: '●', detail: '', flags: [], quiet_s: 0, judge: null, ...w.py }] }))
      : ran(127, '', 'tracon: command not found')
  })
  on('tool.check', () => (w.isHeld ? new Promise(resolve => (w.release = () => resolve({ decision: 'deny', reason: 'answered no' }))) : { decision: w.isAsked ? 'ask' : 'allow' }))
  on('classic.PermissionRequest', () => ({ decision: { behavior: 'allow' } }))
  on('tool.call', () => new Promise(resolve => (w.release = () => resolve({ result: { type: 'text', file: { filePath: '', content: '', numLines: 0, startLine: 1, totalLines: 0 } } }))))
  on('prompt.submit', (_, e) => {
    w.sent.push(e.text)
    return { text: e.text }
  })
  on('session.append', (_, e) => {
    w.appended.push(JSON.stringify(e.message.content))
    return { message: e.message, uuid: 'u1' }
  })
  on('model.complete', () => ({ value: { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }))
}

const start = { cwd: 'C:/repo', isInteractive: true } as const
const stuckRead = { tool: 'Read', file_path: `${WT}/src/parser.ts`, agentId: 'a1', tool_use_id: 'u1' } as const

test('terminal: the pane opens at the first agent; a stuck Read shows BLOCKED, toasts once, and Nudge reaches the lead', async ($, on) => {
  const w = world('terminal', { isHeld: true })
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'terminal' })
  await clock.advance(4000)
  expect(w.opens).toBe(1)

  const call = $.tool.call(stuckRead)
  await clock.advance(50_000)
  expect(w.toasts).toEqual([expect.stringMatching(/^#7 Fix the parser is BLOCKED: Waiting \d+s for approval: Reading src\/parser\.ts$/)])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /BLOCKED/ }))?.text).toMatch(/⛔ BLOCKED/)
  expect(await ui.find({ type: 'Text', text: /assessed by the mod/ })).toBeDefined()
  // The line below names the call already; it isn't said twice.
  expect(await ui.findAll({ type: 'Text', text: /Read: src\/parser\.ts/ })).toHaveLength(1)
  await ui.press({ key: 'row:a1' })
  await ui.press({ key: 'nudge:a1' })
  await ui.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /tracon/ }))?.text).toMatch(/1 agent · ⛔ 1 · ⛔ #7 BLOCKED/)
  await band.unmount()

  const row = await $.ui.mount({ ...ROW, surface: 'terminal' })
  expect((await row.find({ type: 'Text' }))?.text).toBe('#7 Fix the parser')
  await row.unmount()

  // The lead was idle (no turn running), so the nudge is a turn of its own.
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toMatch(/^\[tracon\] Agent "#7 Fix the parser" \(agentId a1\) is BLOCKED/)
  expect(w.appended).toHaveLength(0)

  w.release()
  await call
})

test('desktop: a long command that was asked about and let through is no alarm: no pane, no toast, no band, a plain row', async ($, on) => {
  const w = world('desktop', { isAsked: true })
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })

  const bash = { tool: 'Bash', command: 'sleep 25; wc -l python.ts', description: 'Sleep, then count lines', agentId: 'a1', tool_use_id: 'u1' } as const
  const call = $.tool.call(bash)
  await clock.advance(90_000)

  expect(w.opens).toBe(0)
  expect(w.toasts).toEqual([])
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text' }))?.text).toBe('engine')
  await band.unmount()
  const row = await $.ui.mount({ ...ROW, surface: 'desktop' })
  expect((await row.find({ type: 'Text' }))?.text).toBe('#7 Fix the parser')
  await row.unmount()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /● 1 working/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▶ RUNNING/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Sleep, then count lines$/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'nudge:a1' })).toBeUndefined() // nothing to do until it is opened
  await ui.unmount()

  w.release()
  await call
})

test('desktop: trouble opens the pane once, marks the row, and the band stands in once the pane is closed', async ($, on) => {
  const w = world('desktop', { isHeld: true })
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })
  const call = $.tool.call(stuckRead)
  await clock.advance(30_000)
  expect(w.opens).toBe(0)
  await clock.advance(30_000)
  expect(w.opens).toBe(1)
  expect(w.toasts).toEqual([])

  const row = await $.ui.mount({ ...ROW, surface: 'desktop' })
  expect((await row.find({ type: 'Text' }))?.text).toBe('⛔ BLOCKED · #7 Fix the parser')
  await row.unmount()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /1 needs you/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Waiting \w+ for approval: Reading src\/parser\.ts$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /40k context/ })).toBeDefined()
  await ui.press({ key: 'nudge:a1' }) // reachable without opening the row
  expect(w.sent).toHaveLength(1)
  await ui.press({ key: 'row:a1' })
  expect(await ui.find({ type: 'Text', text: /1 tool call/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /last: Reading src\/parser\.ts/ })).toBeDefined()
  await ui.press({ key: 'row:a1' })
  await ui.unmount()

  const glance = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget', anchoredEdges: [] }, surface: 'desktop' })
  expect(await glance.find({ type: 'Text', text: /⛔ BLOCKED/ })).toBeDefined()
  expect(await glance.find({ type: 'Button' })).toBeUndefined()
  await glance.unmount()

  // Up, the pane says it all; closed by the person, the band does, and the pane stays closed.
  const up = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await up.find({ type: 'Text' }))?.text).toBe('engine')
  await up.unmount()
  w.isOpen = false
  await clock.advance(4000)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /⛔ BLOCKED #7 Fix the parser/ })).toBeDefined()
  await band.unmount()

  w.release()
  await call
  const again = $.tool.call({ ...stuckRead, tool_use_id: 'u2' })
  await clock.advance(60_000)
  expect(w.opens).toBe(1)
  w.release()
  await again
})

test('desktop: after a reload, a call whose result went to the old module raises nothing', async ($, on) => {
  const w = world('desktop', { isHeld: true })
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })
  const call = $.tool.call(stuckRead)
  await clock.advance(20_000)
  // What a reload does: the module starts again from the stored feed.
  await $.session.start({ ...start, surface: 'desktop' })
  await clock.advance(120_000)
  expect(w.opens).toBe(0)
  const row = await $.ui.mount({ ...ROW, surface: 'desktop' })
  expect((await row.find({ type: 'Text' }))?.text).toBe('#7 Fix the parser')
  await row.unmount()
  w.release()
  await call
})

test('desktop: finished agents fold into one line', async ($, on) => {
  const w = world('desktop')
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })
  const call = $.tool.call(stuckRead)
  await clock.advance(2000)
  w.release()
  await call
  w.agents = 'completed'
  await clock.advance(4000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Done \(1\)/ })).toBeDefined()
  expect(await ui.find({ key: 'row:a1' })).toBeUndefined()
  await ui.press({ key: 'done' })
  expect(await ui.find({ key: 'row:a1' })).toBeDefined()
  await ui.unmount()
})

test("the Python core's lane and process probe are drawn when tracon answers", async ($, on) => {
  const w = world('desktop', { py: { state: 'ORPHANED', severity: 'bad', icon: '👻', detail: 'detached pid 42 still running', nudge: '[tracon] from the Python core' } })
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })
  const call = $.tool.call(stuckRead)
  await clock.advance(12_000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /parser-lane/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /👻 ORPHANED/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Detached pid 42 still running/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /checked by the mod/ })).toBeUndefined()
  await ui.unmount()

  w.release()
  await call
})

test('a missing tracon command is asked ever less often, noted in a few words, and explained by /tracon', async ($, on) => {
  const w = world('desktop')
  const clock = mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'desktop' })
  await clock.advance(10 * 60_000)
  expect(w.runs).toBeGreaterThan(2)
  expect(w.runs).toBeLessThan(9) // 120 at every 5 s

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const foot = await ui.find({ type: 'Text', text: /checked by the mod \(the tracon command isn't answering\)/ })
  expect(foot?.text).not.toMatch(/exited|not found/) // the raw error stays out of the pane
  await ui.unmount()
  expect((await $.command.run({ command: 'tracon', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text).toMatch(/exited 127: tracon: command not found/)
})

test('no agents: the pane says so and the band stays out of the way', async ($, on) => {
  const w = world('terminal', { agents: 'none' })
  mock.clock(on, { now: T0 })
  engine(on, w)
  await $.session.start({ ...start, surface: 'terminal' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /No subagents/ })).toBeDefined()
    await ui.unmount()
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text' }))?.text).toBe('engine')
    await band.unmount()
  }
})
