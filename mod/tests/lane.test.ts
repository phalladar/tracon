import { expect, test } from 'claude-code/testing'

import type { PyAgent, PySnapshot } from '../types'
import { compose } from '../hooks/advice'
import { PROMPT_VERSION, buildPrompt, due, emptyBook, JUDGE_DEFAULTS, parseReply, record, toggleDismiss } from '../hooks/judge'
import { push } from '../hooks/feed'
import { badge, buildLane, summary } from '../hooks/lane'
import { parseSnapshot } from '../hooks/python'
import { story } from '../hooks/story'
import { Agent, WT, at, lane } from './build'

const judgment = (verdict: 'drifting' | 'stuck' | 'on_track', made: number, calls = 5) => ({
  verdict,
  doing: 'editing the parser',
  concern: verdict === 'on_track' ? '' : 'rewrote the lexer, which the brief never asks for',
  calls,
  made,
  cost: 0.001,
  promptV: PROMPT_VERSION,
})

const snapshot = (over: Partial<PyAgent>): PySnapshot => ({
  session: 's1',
  lane: 'checkout-v2',
  as_of: '',
  agents: [{ id: 'a1', description: '#7 Fix the parser', state: 'WORKING', severity: 'ok', icon: '●', detail: '', flags: [], quiet_s: 9, judge: null, nudge: '[tracon] from python', ...over }],
})

test('the Python core stands alone for an agent the mod never heard', async () => {
  const py = snapshot({ state: 'BLOCKED', severity: 'bad', icon: '⛔', detail: 'awaiting approval 1m' })
  const l = buildLane({ feed: lane(), py, book: emptyBook(), now: at(20) })
  expect(l).toMatchObject({ engine: 'tracon', lane: 'checkout-v2' })
  expect(l.rows[0]).toMatchObject({ state: 'BLOCKED', source: 'tracon', needsYou: true, nudge: '[tracon] from python' })
})

test("the mod's own state wins where it heard the agent; the core adds what a probe finds", async () => {
  const a = new Agent('a1').bash(10, 'sleep 5').bash(12, 'sleep 5').bash(14, 'sleep 5')
  // A transcript reader takes the waits for a loop and the quiet for idle; the process probe's orphan is real.
  const py = snapshot({
    state: 'IDLE',
    severity: 'bad',
    flags: [
      { code: 'LOOP', severity: 'bad', detail: '3× with no edit between: sleep 5' },
      { code: 'BRANCH', severity: 'warn', detail: 'on main' },
    ],
  })
  const row = buildLane({ feed: lane(a), py, book: emptyBook(), now: at(20) }).rows[0]!
  expect(row).toMatchObject({ state: 'WORKING', source: 'tracon', needsYou: false })
  expect(row.flags.map(f => f.code)).toEqual(['BRANCH'])
  expect(row.nudge).toMatch(/is WORKING/) // the core's text said IDLE and LOOP

  const orphan = buildLane({ feed: lane(a), py: snapshot({ state: 'ORPHANED', severity: 'bad' }), book: emptyBook(), now: at(20) })
  expect(orphan.rows[0]?.state).toBe('ORPHANED')

  // `engine: python` asks for the core's word, whatever the mod heard.
  const final = buildLane({ feed: lane(a), py, isPyFinal: true, book: emptyBook(), now: at(20) }).rows[0]!
  expect(final).toMatchObject({ state: 'IDLE', needsYou: true, nudge: '[tracon] from python' })
  expect(final.flags.map(f => f.code)).toEqual(['LOOP', 'BRANCH'])
})

test('a row says what it does in plain words, and what is wrong when something is', async () => {
  const say = (a: Agent, promptUp = false, s = 60) => buildLane({ feed: { ...lane(a), promptUp }, py: null, book: emptyBook(), now: at(s) }).rows[0]!.now
  expect(say(new Agent().open(30, 'Bash', { command: 'uv run pytest -q', description: 'Run the parser tests' }).ran())).toBe('Run the parser tests')
  expect(say(new Agent().edit(50, `${WT}/src/parser.ts`))).toBe('Editing src/parser.ts')
  expect(say(new Agent().edit(50, `${WT}/src/parser.ts`).set({ doing: 'Rewriting the tokenizer' }))).toBe('Rewriting the tokenizer')
  expect(say(new Agent().open(30, 'Bash', { command: 'npm publish', description: 'Publish the package' }).asked(), true)).toBe('Waiting 30s for approval: Publish the package')
  expect(say(new Agent().bash(0, 'ls'), false, 600)).toBe('Silent 9m with nothing running')
})

test("a badge carries the state and flags worth a look, and nothing for a healthy or finished agent", async () => {
  const badgeOf = (a: Agent, s: number) => badge(buildLane({ feed: lane(a), py: null, book: emptyBook(), now: at(s) }).rows[0]!)
  const loop = new Agent().bash(10, 'npm test').bash(20, 'npm test').bash(30, 'npm test')
  expect(badgeOf(loop, 40)).toBe('⚑ LOOP')
  expect(badgeOf(loop, 800)).toBe('⏸ IDLE ⚑ LOOP')
  expect(badgeOf(new Agent().bash(10, 'ls'), 20)).toBe('')
  expect(badgeOf(loop.set({ status: 'completed' }), 40)).toBe('')
})

test('the story folds tool calls between what was said, and keeps the brief first', async () => {
  const a = new Agent().bash(10, 'ls').bash(12, 'npm test', { description: 'Run tests' }).call(14, 'Read', { file_path: 'x' }, { s: 15, isError: true, text: 'no such file' }).says(20, 'Found it.')
  push(a.feed, { t: at(25), kind: 'lead', summary: 'Mock the client.' })
  a.edit(30, `${WT}/src/parser.ts`)
  const { blocks, earlier } = story(a.feed)
  expect(earlier).toBe(0)
  expect(blocks.map(b => b.kind)).toEqual(['brief', 'calls', 'said', 'lead', 'calls'])
  expect(blocks[1]).toMatchObject({ total: 3, tools: [['Bash', 2, 'shell'], ['Read', 1, 'read']], failed: 1, last: 'Reading x' })
  expect(story(a.feed, 1)).toMatchObject({ earlier: 3, blocks: [{ kind: 'brief' }, { kind: 'calls', total: 1 }] })
})

test('without the Python core the mod assesses, and rows sort most urgent first', async () => {
  const idle = new Agent('a1', { description: '#1 idle' }).bash(0, 'ls')
  const busy = new Agent('a2', { description: '#2 busy' }).bash(400, 'ls')
  const l = buildLane({ feed: lane(busy, idle), py: null, book: emptyBook(), now: at(410) })
  expect(l.engine).toBe('native')
  expect(l.rows.map(r => r.state)).toEqual(['IDLE', 'WORKING'])
  expect(summary(l)).toBe('2 agents · ⏸ 1 · ● 1')
})

test('two live agents editing one file both get COLLIDE; a finished one only info', async () => {
  const a = new Agent('a1', { description: '#1 one' }).edit(10, `${WT}/src/x.ts`)
  const b = new Agent('a2', { description: '#2 two' }).bash(5, 'ls').edit(12, 'C:/repo/.claude/worktrees/agent-a2/src/x.ts')
  const l = buildLane({ feed: lane(a, b), py: null, book: emptyBook(), now: at(20) })
  for (const r of l.rows) expect(r.flags.find(f => f.code === 'COLLIDE')?.severity).toBe('warn')
  a.set({ status: 'completed' })
  const done = buildLane({ feed: lane(a, b), py: null, book: emptyBook(), now: at(20) })
  expect(done.rows.find(r => r.id === 'a1')?.flags.find(f => f.code === 'COLLIDE')?.severity).toBe('info')
})

test('agents whose lives never overlapped do not collide', async () => {
  const a = new Agent('a1').edit(10, `${WT}/src/x.ts`).set({ status: 'completed' })
  const b = new Agent('a2').edit(100, 'C:/repo/.claude/worktrees/agent-a2/src/x.ts')
  const l = buildLane({ feed: lane(a, b), py: null, book: emptyBook(), now: at(120) })
  for (const r of l.rows) expect(r.flags.find(f => f.code === 'COLLIDE')).toBeUndefined()
})

test("the judge's drifting verdict is a DRIFT flag until the person dismisses it", async () => {
  const a = new Agent('a1').bash(10, 'ls')
  const book = emptyBook()
  record(book, 'a1', judgment('drifting', at(15)))
  let l = buildLane({ feed: lane(a), py: null, book, now: at(20) })
  expect(l.rows[0]?.flags.map(f => f.code)).toContain('DRIFT')
  expect(l.rows[0]?.nudge).toMatch(/DRIFT: rewrote the lexer/)
  toggleDismiss(book, 'a1', book.history.a1![0]!)
  l = buildLane({ feed: lane(a), py: null, book, now: at(20) })
  expect(l.rows[0]?.flags.map(f => f.code)).not.toContain('DRIFT')
  expect(l.rows[0]?.judge?.dismissed).toBe(true)
})

test('the judge keeps its guardrails: new calls, interval, budget, active only', async () => {
  const a = new Agent('a1')
  for (let i = 0; i < 4; i++) a.bash(i * 10, `cmd ${i}`)
  const book = emptyBook()
  const none = new Set<string>()
  expect(due(book, a.feed, false, at(60), JUDGE_DEFAULTS, none)).toBe(false) // 4 calls < 5
  a.bash(50, 'cmd 5')
  expect(due(book, a.feed, false, at(60), JUDGE_DEFAULTS, none)).toBe(true)
  expect(due(book, a.feed, true, at(60), JUDGE_DEFAULTS, none)).toBe(false) // finished
  expect(due(book, a.feed, false, at(60), JUDGE_DEFAULTS, new Set(['a1']))).toBe(false) // in flight
  record(book, 'a1', judgment('on_track', at(60), 5))
  for (let i = 0; i < 5; i++) a.bash(70 + i, `more ${i}`)
  expect(due(book, a.feed, false, at(100), JUDGE_DEFAULTS, none)).toBe(false) // within the interval
  expect(due(book, a.feed, false, at(60 + 181), JUDGE_DEFAULTS, none)).toBe(true)
  book.spent = 1
  expect(due(book, a.feed, false, at(60 + 181), JUDGE_DEFAULTS, none)).toBe(false) // over budget
})

test("the judge's prompt carries the brief, lead messages and cleared concerns", async () => {
  const a = new Agent('a1').bash(10, 'npm test')
  a.feed.events.push({ t: at(20), kind: 'lead', summary: 'the lexer change is approved' })
  const book = emptyBook()
  record(book, 'a1', judgment('drifting', at(15)))
  toggleDismiss(book, 'a1', book.history.a1![0]!)
  const p = buildPrompt(a.feed, book, 'WORKING: Bash')
  expect(p).toMatch(/Brief:\nFix src\/parser\.ts/)
  expect(p).toMatch(/\(lead says\) the lexer change is approved/)
  expect(p).toMatch(/cleared:\n- \d\d:\d\d drifting: rewrote the lexer/)
})

test('parseReply takes the JSON out of a reply and refuses a bad verdict', async () => {
  expect(parseReply('Sure: {"verdict":"stuck","doing":"x","concern":"y"}')).toEqual({ verdict: 'stuck', doing: 'x', concern: 'y' })
  expect(parseReply('{"verdict":"great"}')).toMatchObject({ error: expect.stringMatching(/bad verdict/) })
  expect(parseReply('no idea')).toMatchObject({ error: expect.any(String) })
})

test('the nudge mirrors tracon/advice.py: state, flags, suggestions, the last refusal', async () => {
  const a = new Agent('a1', { worktree: WT }).call(10, 'Bash', { command: 'rm x' }, { s: 11, deny: `Permission for this action was denied in ${WT}` })
  const text = compose(
    { id: 'a1', description: '#7 Fix the parser', state: 'BLOCKED', detail: 'awaiting approval 1m', flags: [{ code: 'DENIED', severity: 'warn', detail: '1 tool call(s) denied' }] },
    a.feed,
  )
  expect(text).toMatch(/^\[tracon\] Agent "#7 Fix the parser" \(agentId a1\) is BLOCKED: awaiting approval 1m/)
  expect(text).toMatch(/Its last refusal \(\d\d:\d\d\): Permission for this action was denied in <worktree>/)
  expect(text).toMatch(/- It is waiting on a permission prompt/)
  expect(text).toMatch(/Verify before acting\.$/)
})

test("parseSnapshot reads tracon's JSON and refuses another session's", async () => {
  const out = JSON.stringify({ session: 'abc12345-0000', lane: null, as_of: '', agents: [] })
  expect(parseSnapshot(out, 'abc12345-0000')).toMatchObject({ agents: [] })
  expect(parseSnapshot(out, 'zzz')).toMatchObject({ error: expect.stringMatching(/not this one/) })
  expect(parseSnapshot('Traceback', 's')).toMatchObject({ error: expect.any(String) })
})
