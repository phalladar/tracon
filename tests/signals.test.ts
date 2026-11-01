import { expect, test } from 'claude-code/testing'

import { markAsked } from '../hooks/feed'
import { assess, briefWantsForeground } from '../hooks/signals'
import { Agent, WT, at, lane } from './build'

const codes = (st: ReturnType<typeof assess>) => st.flags.map(f => f.code)

test('a fresh agent with no events is STARTING', async () => {
  const a = new Agent()
  expect(assess(a.feed, lane(a), at(5)).state).toBe('STARTING')
})

test('an open call the permission check asked about is BLOCKED', async () => {
  const a = new Agent().open(10, 'Bash', { command: 'npm publish' })
  markAsked(a.feed, 't1')
  expect(assess(a.feed, lane(a), at(15)).state).toBe('RUNNING')
  const st = assess(a.feed, lane(a), at(40))
  expect(st.state).toBe('BLOCKED')
  expect(st.detail).toMatch(/awaiting approval/)
})

test('an instant tool open past the threshold is BLOCKED even without an ask', async () => {
  const a = new Agent().open(10, 'Read', { file_path: `${WT}/src/parser.ts` })
  expect(assess(a.feed, lane(a), at(30)).state).toBe('RUNNING')
  expect(assess(a.feed, lane(a), at(60)).state).toBe('BLOCKED')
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
