import { expect, test } from 'claude-code/testing'

import { resume } from '../hooks/feed'
import { assess, briefWantsForeground } from '../hooks/signals'
import type { Feed } from '../types'
import { Agent, WT, at, lane } from './build'

const codes = (st: ReturnType<typeof assess>) => st.flags.map(f => f.code)

test('a fresh agent with no events is STARTING', async () => {
  const a = new Agent()
  expect(assess(a.feed, lane(a), at(5)).state).toBe('STARTING')
})

test('a call held while a permission prompt is up is BLOCKED', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm publish' }).asked()
  const feed = { ...lane(a), promptUp: true }
  expect(assess(a.feed, feed, at(15)).state).toBe('RUNNING')
  const st = assess(a.feed, feed, at(25))
  expect(st.state).toBe('BLOCKED')
  expect(st.detail).toMatch(/awaiting approval/)
})

test('an ask with no prompt reported is the classifier at first, a person only after a while', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm publish' }).asked()
  expect(assess(a.feed, lane(a), at(40)).state).toBe('RUNNING')
  expect(assess(a.feed, lane(a), at(60)).state).toBe('BLOCKED')
})

test('a call that was asked about and let through is RUNNING, however long it takes', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'sleep 25; wc -l python.ts' }).asked().ran()
  expect(assess(a.feed, { ...lane(a), promptUp: true }, at(35)).state).toBe('RUNNING')
  expect(assess(a.feed, lane(a), at(300)).state).toBe('RUNNING')
})

test('a second call held beside one that runs is still BLOCKED', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm test' }).ran().open(11, 'Bash', { command: 'npm publish' }).asked()
  expect(assess(a.feed, { ...lane(a), promptUp: true }, at(30))).toMatchObject({ state: 'BLOCKED', detail: expect.stringMatching(/npm publish/) })
})

test('an instant tool that never started is BLOCKED past the threshold; a slow one that did is not', async () => {
  const a = new Agent().open(10, 'Read', { file_path: `${WT}/src/parser.ts` })
  expect(assess(a.feed, lane(a), at(30)).state).toBe('RUNNING')
  expect(assess(a.feed, lane(a), at(60)).state).toBe('BLOCKED')
  a.ran()
  expect(assess(a.feed, lane(a), at(120)).state).toBe('RUNNING')
})

test('a call left open from before the latest step was lost, not held', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm publish' }).asked().set({ lastStepAt: at(30) }).bash(31, 'ls')
  expect(assess(a.feed, lane(a), at(90)).state).toBe('WORKING')
})

test('a feed an earlier version stored holds nothing after a reload', async () => {
  // Written before the mod knew which calls had started: asked, no `ran`, and the results never came.
  const lost = new Agent('a1').open(10, 'Bash', { command: 'sleep 25' }).asked().bash(100, 'ls')
  const running = new Agent('a2').bash(10, 'ls').open(100, 'Bash', { command: 'npm test' }).asked()
  const stored: Feed = JSON.parse(JSON.stringify(lane(lost, running)))
  expect(assess(stored.agents.a2!, stored, at(200)).state).toBe('BLOCKED') // what the user would see
  const feed = resume(Object.freeze(stored))
  expect(assess(feed.agents.a1!, feed, at(200)).state).toBe('WORKING')
  expect(assess(feed.agents.a2!, feed, at(200)).state).toBe('RUNNING')
  // Its result went to the old module; the next step shows it is over.
  feed.agents.a2!.lastStepAt = at(210)
  expect(assess(feed.agents.a2!, feed, at(220)).state).toBe('WORKING')
})

test('a long shell call with no result is STALLED', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm test' })
  expect(assess(a.feed, lane(a), at(600)).state).toBe('RUNNING')
  expect(assess(a.feed, lane(a), at(10 + 21 * 60)).state).toBe('STALLED')
})

test('quiet with nothing running is IDLE; recent work is WORKING', async () => {
  const a = new Agent().bash(10, 'ls')
  expect(assess(a.feed, lane(a), at(30)).state).toBe('WORKING')
  expect(assess(a.feed, lane(a), at(10 + 6 * 60)).state).toBe('IDLE')
})

test('a long think is WORKING, not IDLE, until the model has gone silent for good', async () => {
  const a = new Agent().bash(10, 'ls').set({ stepAt: at(12) })
  expect(assess(a.feed, lane(a), at(12 + 9 * 60))).toMatchObject({ state: 'WORKING', detail: 'thinking for 9m' })
  expect(assess(a.feed, lane(a), at(12 + 21 * 60))).toMatchObject({ state: 'IDLE', detail: expect.stringMatching(/no reply from the model/) })
})

test("the engine's status decides finished: completed, waiting, killed", async () => {
  const a = new Agent().bash(10, 'ls').says(12, 'All done.', true)
  expect(assess(a.feed, lane(a), at(20)).state).toBe('WORKING')
  a.set({ status: 'completed' })
  expect(assess(a.feed, lane(a), at(20))).toMatchObject({ state: 'DONE', detail: 'All done.' })
  a.set({ status: 'waiting' })
  expect(assess(a.feed, lane(a), at(20)).state).toBe('WAITING')
  a.set({ status: 'killed' })
  expect(assess(a.feed, lane(a), at(20)).state).toBe('STOPPED')
})

test("the lead's TaskStop is STOPPED", async () => {
  const a = new Agent().bash(10, 'ls').set({ stoppedAt: at(12) })
  expect(assess(a.feed, lane(a), at(20)).state).toBe('STOPPED')
})

test('the same call three times with no edit between is LOOP; an edit resets it', async () => {
  const a = new Agent().bash(10, 'npm test').bash(20, 'npm test').bash(30, 'npm test')
  expect(codes(assess(a.feed, lane(a), at(40)))).toContain('LOOP')
  const b = new Agent().bash(10, 'npm test').bash(20, 'npm test').edit(25, `${WT}/src/parser.ts`).bash(30, 'npm test')
  expect(codes(assess(b.feed, lane(b), at(40)))).not.toContain('LOOP')
})

test('waiting, watching and repeats that change something are not LOOP', async () => {
  const wait = new Agent()
  for (const s of [10, 20, 30, 40]) wait.bash(s, 'sleep 170; tasklist | grep cargo')
  expect(codes(assess(wait.feed, lane(wait), at(50)))).not.toContain('LOOP')

  const watch = new Agent()
  for (const s of [10, 20, 30, 40]) watch.ok(s, 'Monitor', { command: 'until grep -q done log; do :; done' })
  expect(codes(assess(watch.feed, lane(watch), at(50)))).not.toContain('LOOP')

  const progress = new Agent()
  for (const s of [10, 20, 30, 40]) progress.call(s, 'Bash', { command: 'cat run.log' }, { s: s + 1, text: `${s}% done` })
  expect(codes(assess(progress.feed, lane(progress), at(50)))).not.toContain('LOOP')

  // A picture's Read answers in its record, not in text.
  const render = new Agent()
  for (const s of [10, 20, 30, 40]) render.call(s, 'Read', { file_path: `${WT}/shot.png` }, { s: s + 1, text: '', result: { file: { base64: `v${s}` } } })
  expect(codes(assess(render.feed, lane(render), at(50)))).not.toContain('LOOP')
})

test('a wrapped command and a failure that differs only in its numbers still LOOP', async () => {
  const a = new Agent()
  for (const s of [10, 20, 30]) a.call(s, 'Bash', { command: 'timeout 60 npm test' }, { s: s + 5, isError: true, text: `1 failed, 12 passed in ${s}.31s` })
  expect(codes(assess(a.feed, lane(a), at(50)))).toContain('LOOP')
})

test('three failures in a row is ERRORS', async () => {
  const a = new Agent()
    .call(10, 'Bash', { command: 'a' }, { s: 11, isError: true, text: 'exit 1' })
    .call(12, 'Bash', { command: 'b' }, { s: 13, isError: true, text: 'exit 1' })
    .call(14, 'Bash', { command: 'c' }, { s: 15, isError: true, text: 'exit 1' })
  expect(codes(assess(a.feed, lane(a), at(20)))).toContain('ERRORS')
})

test('a denied call is DENIED, loud while recent, with the reason', async () => {
  const a = new Agent().call(10, 'Bash', { command: 'rm -rf x' }, { s: 11, deny: 'Permission for this action was denied. Reason: [destructive]' })
  const f = assess(a.feed, lane(a), at(20)).flags.find(x => x.code === 'DENIED')
  expect(f).toMatchObject({ severity: 'warn' })
  expect(f?.detail).toMatch(/destructive/)
  expect(assess(a.feed, lane(a), at(11 + 31 * 60)).flags.find(x => x.code === 'DENIED')?.severity).toBe('info')
})

test('an edit to the main checkout from a worktree agent is OUTSIDE, and stays loud once done', async () => {
  const a = new Agent().edit(5, `${WT}/src/parser.ts`).edit(10, 'C:/repo/src/main.ts').set({ status: 'completed' })
  const f = assess(a.feed, lane(a), at(20)).flags.find(x => x.code === 'OUTSIDE')
  expect(f).toMatchObject({ severity: 'bad' })
})

test('git-ignored scratch, another worktree, and a worktree it only read are not OUTSIDE', async () => {
  const scratch = new Agent().edit(5, `${WT}/src/parser.ts`).edit(10, 'C:/repo/.scratch/notes.py')
  expect(codes(assess(scratch.feed, lane(scratch), at(20), undefined, { ignored: ['C:/repo/.scratch/notes.py'] }))).not.toContain('OUTSIDE')
  expect(codes(assess(scratch.feed, lane(scratch), at(20)))).toContain('OUTSIDE')
  const other = new Agent().edit(5, `${WT}/src/parser.ts`).edit(10, 'C:/repo/.claude/worktrees/agent-b2/src/x.ts')
  expect(codes(assess(other.feed, lane(other), at(20)))).not.toContain('OUTSIDE')
  const refused = new Agent().edit(5, `${WT}/src/parser.ts`).call(10, 'Write', { file_path: 'C:/repo/src/main.ts' }, { s: 11, isError: true, text: 'isolated in its worktree' })
  expect(codes(assess(refused.feed, lane(refused), at(20)))).not.toContain('OUTSIDE')
  const reader = new Agent().ok(5, 'Read', { file_path: `${WT}/src/parser.ts` }).edit(10, 'C:/repo/src/main.ts')
  expect(codes(assess(reader.feed, lane(reader), at(20)))).not.toContain('OUTSIDE')
})

test('files the brief never names are OFF-BRIEF (info)', async () => {
  const a = new Agent().edit(5, `${WT}/src/parser.ts`).edit(10, `${WT}/src/other.ts`)
  const st = assess(a.feed, lane(a), at(20))
  expect(st.offBrief).toEqual(['src/other.ts'])
  expect(st.flags.find(x => x.code === 'OFF-BRIEF')?.severity).toBe('info')
})

test('a big context is CTX; background runs against the brief are BG warn', async () => {
  const a = new Agent().bash(10, 'npm test', { run_in_background: true }).set({ ctx: 320_000 })
  const st = assess(a.feed, lane(a), at(20))
  expect(st.flags.find(x => x.code === 'CTX')?.severity).toBe('warn')
  expect(st.flags.find(x => x.code === 'BG')?.severity).toBe('warn')
})

test("CTX goes by the model's own window when the engine gives one", async () => {
  const big = new Agent().bash(10, 'ls').set({ ctx: 480_000, ctxMax: 1_000_000 })
  expect(codes(assess(big.feed, lane(big), at(20)))).not.toContain('CTX')
  const small = new Agent().bash(10, 'ls').set({ ctx: 175_000, ctxMax: 200_000 })
  expect(assess(small.feed, lane(small), at(20)).flags.find(x => x.code === 'CTX')).toMatchObject({ severity: 'bad', detail: 'context at 175k of 200k tokens' })
})

test('editing before merging a base the lead moved is STALE-BASE; a probe at 0 behind clears it', async () => {
  const a = new Agent().edit(20, `${WT}/src/parser.ts`)
  const feed = lane(a)
  feed.leadMerges.push(at(10))
  expect(codes(assess(a.feed, feed, at(30)))).toContain('STALE-BASE')
  expect(codes(assess(a.feed, feed, at(30), undefined, { behind: 0 }))).not.toContain('STALE-BASE')
})

test('flags on a finished agent drop to info', async () => {
  const a = new Agent().bash(10, 'npm test').bash(20, 'npm test').bash(30, 'npm test').set({ status: 'completed', ctx: 500_000 })
  const st = assess(a.feed, lane(a), at(40))
  expect(st.flags.every(f => f.severity === 'info')).toBe(true)
})

test('briefWantsForeground reads a permission as a permission', async () => {
  expect(briefWantsForeground('Run tests in the foreground.')).toBe(true)
  expect(briefWantsForeground('It exceeds the foreground limit, so you may run it with nohup in the background.')).toBe(false)
})
