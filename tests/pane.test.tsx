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
  props: { hasSurvey: false, isWorking: true, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

type World = { sent: string[]; appended: string[]; release: () => void; tracon: boolean }

/** The engine beneath the mod: one running agent; tracon's CLI absent unless `tracon` is set. */
function engine(on: On, world: World) {
  mock.store(on)
  mock.env(on, {})
  on('ui.toast', () => ({ value: undefined }))
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'tracon' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({
    value: [{ id: 'a1', description: '#7 Fix the parser', type: 'general-purpose', status: 'running' }],
  }))
  on('process.run', () =>
    world.tracon
      ? {
          value: {
            exitCode: 0,
            stderr: '',
            isStdoutTruncated: false,
            isStderrTruncated: false,
            stdout: JSON.stringify({
              session: 's1',
              lane: 'parser-lane',
              as_of: '',
              agents: [
                { id: 'a1', description: '#7 Fix the parser', state: 'IDLE', severity: 'bad', icon: '⏸', detail: 'silent 6m with nothing running', flags: [], quiet_s: 360, judge: null, nudge: '[tracon] from the Python core' },
              ],
            }),
          },
        }
      : { value: { exitCode: 127, stdout: '', stderr: 'tracon: command not found', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('tool.call', () => new Promise(resolve => (world.release = () => resolve({ result: { type: 'text', file: { filePath: '', content: '', numLines: 0, startLine: 1, totalLines: 0 } } }))))
  on('prompt.submit', (_, e) => {
    world.sent.push(e.text)
    return { text: e.text }
  })
  on('session.append', (_, e) => {
    world.appended.push(JSON.stringify(e.message.content))
    return { message: e.message, uuid: 'u1' }
  })
  on('model.complete', () => ({ value: { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }))
}

test('a stuck Read shows BLOCKED live, and Nudge sends the lead a note, on terminal and desktop', async ($, on) => {
  const world: World = { sent: [], appended: [], release: () => {}, tracon: false }
  const clock = mock.clock(on, { now: T0 })
  engine(on, world)
  await $.session.start({ cwd: 'C:/repo', surface: 'desktop', isInteractive: true })

  const call = $.tool.call({ tool: 'Read', file_path: `${WT}/src/parser.ts`, agentId: 'a1' })
  await clock.advance(50_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /BLOCKED/ }))?.text).toMatch(/⛔ BLOCKED/)
    expect(await ui.find({ type: 'Text', text: /assessed by the mod/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Read: src\/parser\.ts/ })).toBeDefined()

    await ui.press({ key: 'row:a1' })
    await ui.press({ key: 'nudge:a1' })
    await ui.press({ key: 'row:a1' }) // fold it again for the next surface
    await ui.unmount()

    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text', text: /tracon/ }))?.text).toMatch(/1 agent · ⛔ 1 · ⛔ #7 BLOCKED/)
    await band.unmount()
  }

  // The lead was idle (no turn running), so each nudge is a turn of its own.
  expect(world.sent).toHaveLength(2)
  expect(world.sent[0]).toMatch(/^\[tracon\] Agent "#7 Fix the parser" \(agentId a1\) is BLOCKED/)
  expect(world.appended).toHaveLength(0)

  world.release()
  await call
})

test("the Python core's snapshot is drawn when tracon answers", async ($, on) => {
  const world: World = { sent: [], appended: [], release: () => {}, tracon: true }
  const clock = mock.clock(on, { now: T0 })
  engine(on, world)
  await $.session.start({ cwd: 'C:/repo', surface: 'desktop', isInteractive: true })
  const call = $.tool.call({ tool: 'Read', file_path: `${WT}/src/parser.ts`, agentId: 'a1' })
  await clock.advance(12_000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /lane parser-lane/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /assessed by tracon/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /IDLE/ }))?.text).toMatch(/⏸ IDLE/)
  await ui.press({ key: 'row:a1' })
  await ui.press({ key: 'nudge:a1' })
  expect(world.sent).toEqual(['[tracon] from the Python core'])
  await ui.unmount()

  world.release()
  await call
})

test('no agents: the pane says so and the band stays out of the way', async ($, on) => {
  const world: World = { sent: [], appended: [], release: () => {}, tracon: false }
  mock.clock(on, { now: T0 })
  mock.store(on)
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'tracon' } }))
  on('agent.list', () => ({ value: [] }))
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: 'engine' }))
  void world
  await $.session.start({ cwd: 'C:/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /No subagents/ })).toBeDefined()
  await ui.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text' }))?.text).toBe('engine')
  await band.unmount()
})
