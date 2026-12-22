// The pane where the surface draws app UI (the desktop app): cards with a real
// layout, not columns of characters. Same facts as tracon's own table: state,
// task, judge, what it is doing now, context, edits, commits, flags, and the
// feed of the row you open. Pure drawing.
//
// Words use the surface's own status colours (`success`, `warning`, `error`),
// which stay readable in light and dark; fills and activity kinds use the
// fixed palette in view.tsx. Every status still carries an icon or a word.

import type { ElementTable } from 'claude-code'
import type { AgentFeed, Flag, Lane, Row, StateSeverity } from '../types'
import { ctxLevel, dur } from './signals'
import { story, type Block } from './story'
import { ACTIVITY, CRITICAL, GOOD, WARNING, problem, type Handlers } from './view'

const WORD: Record<StateSeverity, string> = { ok: 'success', warn: 'warning', bad: 'error', done: 'inactive' }
const FLAG_WORD: Record<Flag['severity'], string> = { bad: 'error', warn: 'warning', info: 'inactive' }
const VERDICT: Record<string, [string, string]> = {
  on_track: ['✓ on track', 'success'],
  drifting: ['↯ drifting', 'warning'],
  stuck: ['⟳ stuck', 'error'],
}
const FILL = { ok: GOOD, warn: WARNING, bad: CRITICAL } as const
/** What the bar's full width stands for when the model's window is unknown, as in tracon's table. */
const CTX_SCALE = 500_000

export type Desk = {
  lane: Lane
  expanded: string | null
  isDoneOpen: boolean
  /** the open row's feed */
  feed: AgentFeed | undefined
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

function clock(t: number): string {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function counts(lane: Lane): { need: number; working: number; waiting: number; done: number } {
  const live = lane.rows.filter(r => !r.needsYou && r.severity !== 'done')
  return {
    need: lane.rows.filter(r => r.needsYou).length,
    working: live.filter(r => r.severity === 'ok').length,
    waiting: live.filter(r => r.severity !== 'ok').length,
    done: lane.rows.filter(r => !r.needsYou && r.severity === 'done').length,
  }
}

function tally(el: ElementTable, lane: Lane) {
  const { Box, Text } = el
  const n = counts(lane)
  return (
    <Box gap="md" alignItems="center" flexWrap="wrap">
      {n.need > 0 && (
        <Box backgroundColor={CRITICAL} paddingX="sm">
          <Text color="#ffffff" weight="semibold">
            {n.need} {n.need === 1 ? 'needs' : 'need'} you
          </Text>
        </Box>
      )}
      {n.working > 0 && <Text color="success">● {n.working} working</Text>}
      {n.waiting > 0 && <Text color="warning">⏳ {n.waiting} waiting</Text>}
      {n.done > 0 && <Text dimColor>✓ {n.done} done</Text>}
    </Box>
  )
}

function context(el: ElementTable, r: Row) {
  const { Box, Text } = el
  if (!r.ctx) return null
  const level = ctxLevel(r.ctx, r.ctxMax)
  const share = Math.max(2, Math.min(100, Math.round((r.ctx / (r.ctxMax ?? CTX_SCALE)) * 100)))
  return (
    <Box gap="xs" alignItems="center">
      <Box width={8} height={0.3} backgroundColor="promptBorder">
        <Box width={`${share}%`} height={0.3} backgroundColor={FILL[level]} />
      </Box>
      <Text size="footnote" tabular dimColor={level === 'ok'} {...(level === 'ok' ? {} : { color: WORD[level] })}>
        {Math.floor(r.ctx / 1000)}k context
      </Text>
    </Box>
  )
}

/** Context, judge, edits, commits: the table's columns, on one line that wraps. */
function facts(el: ElementTable, r: Row) {
  const { Box, Text } = el
  const verdict = r.judge && VERDICT[r.judge.verdict]
  const work = [r.edits ? plural(r.edits, 'edit') : '', r.commits ? plural(r.commits, 'commit') : ''].filter(Boolean).join(' · ')
  if (!r.ctx && !verdict && !work && r.quietS < 60) return null
  return (
    <Box gap="md" alignItems="center" flexWrap="wrap">
      {context(el, r)}
      {verdict && (
        <Text size="footnote" color={verdict[1]} dimColor={r.judge!.dismissed}>
          {verdict[0]}
          {r.judge!.dismissed ? ' (dismissed)' : ''}
        </Text>
      )}
      {work !== '' && (
        <Text size="footnote" dimColor>
          {work}
        </Text>
      )}
      {r.quietS >= 60 && (
        <Text size="footnote" dimColor tabular>
          quiet {dur(r.quietS)}
        </Text>
      )}
    </Box>
  )
}

function flagLine(el: ElementTable, f: Flag, lines: number) {
  const { Text } = el
  return (
    <Text size="footnote" maxLines={lines}>
      <Text color={FLAG_WORD[f.severity]} weight="semibold">
        ⚑ {f.code}
      </Text>{' '}
      {f.detail.replace(/ {2}\$ .*$/s, '')}
    </Text>
  )
}

/** The flags that get a line of their own: the context bar already says CTX. */
const loudFlags = (r: Row): Flag[] => r.flags.filter(f => f.severity !== 'info' && !(f.code === 'CTX' && r.ctx > 0))

function block(el: ElementTable, b: Block) {
  const { Box, Text } = el
  const bad = b.kind === 'calls' ? [b.failed ? `${b.failed} failed` : '', b.denied ? `${b.denied} denied` : '', b.refused ? `${b.refused} refused` : ''].filter(Boolean) : []
  return (
    <Box gap="sm">
      <Box flexShrink={0}>
        <Text size="footnote" dimColor tabular>
          {clock(b.t)}
        </Text>
      </Box>
      {b.kind === 'calls' ? (
        <Box flexDirection="column" flexShrink={1} minWidth={0}>
          <Text size="footnote">
            <Text weight="semibold">{plural(b.total, 'tool call')}</Text>
            {b.tools.map(([tool, n, kind]) => (
              <Text color={ACTIVITY[kind]}>
                {'  '}
                {tool} {n}
              </Text>
            ))}
            {bad.length > 0 && <Text color="error">{`  ✗ ${bad.join(', ')}`}</Text>}
          </Text>
          {b.last !== '' && (
            <Text size="footnote" dimColor wrap="truncate-end">
              last: {b.last}
            </Text>
          )}
        </Box>
      ) : (
        <Box flexShrink={1} minWidth={0}>
          <Text size="footnote" maxLines={4}>
            {b.kind === 'brief' && <Text weight="semibold">Brief: </Text>}
            {b.kind === 'lead' && <Text weight="semibold">◆ Lead: </Text>}
            {b.text}
          </Text>
        </Box>
      )}
    </Box>
  )
}

function details(el: ElementTable, r: Row, feed: AgentFeed | undefined) {
  const { Box, Text } = el
  const quiet = r.flags.filter(f => f.severity === 'info')
  // A concern that raised a flag is on the card already.
  const isFlagged = r.flags.some(f => f.detail === r.judge?.concern)
  const judged = r.judge ? [r.judge.doing, isFlagged ? '' : r.judge.concern].filter(Boolean).join('. ') : ''
  const told = feed ? story(feed) : undefined
  return (
    <Box flexDirection="column" gap="xs">
      {quiet.map(f => flagLine(el, f, 3))}
      {judged !== '' && (
        <Text size="footnote" dimColor={r.judge!.dismissed}>
          <Text weight="semibold">Judge: </Text>
          {judged}
        </Text>
      )}
      {told && told.earlier > 0 && (
        <Text size="footnote" dimColor>
          {plural(told.earlier, 'earlier step')} in the transcript
        </Text>
      )}
      {told?.blocks.map(b => block(el, b))}
      <Text size="footnote" dimColor>
        {[r.model, `running ${dur(r.runS)}`, r.id].filter(Boolean).join(' · ')}
      </Text>
    </Box>
  )
}

function actions(el: ElementTable, r: Row, on: Handlers) {
  const { Box, Button } = el
  const concern = r.judge && (r.judge.verdict === 'drifting' || r.judge.verdict === 'stuck')
  return (
    <Box gap="sm">
      <Button key={`view:${r.id}`} label="View" onPress={() => on.view(r.id)} />
      <Button key={`nudge:${r.id}`} label="Nudge lead" {...(r.needsYou ? { variant: 'primary' as const } : {})} onPress={() => on.nudge(r.id)} />
      {concern && <Button key={`dismiss:${r.id}`} label={r.judge!.dismissed ? 'Restore concern' : 'Dismiss concern'} onPress={() => on.dismiss(r.id)} />}
    </Box>
  )
}

function card(el: ElementTable, r: Row, d: Desk, on: Handlers) {
  const { Box, Text, Button } = el
  const isOpen = d.expanded === r.id
  return (
    <Box flexDirection="column" gap="xs" paddingX="sm" paddingY="xs" borderStyle="round" borderColor={r.needsYou ? 'error' : 'promptBorder'}>
      <Button key={`row:${r.id}`} plain label={`${r.state} ${r.description}`} onPress={() => on.toggle(r.id)}>
        <Box flexDirection="column" gap="xs" width="100%">
          <Box justifyContent="space-between" gap="sm">
            <Box flexShrink={1} minWidth={0}>
              <Text weight="semibold" wrap="truncate-end">
                {r.description}
              </Text>
            </Box>
            <Box flexShrink={0}>
              <Text size="footnote" weight="semibold" color={r.needsYou ? 'error' : WORD[r.severity]}>
                {r.needsYou ? problem(r) : `${r.icon} ${r.state}`} {isOpen ? '▾' : '▸'}
              </Text>
            </Box>
          </Box>
          {r.now !== '' && (
            <Text maxLines={2} {...(r.severity === 'bad' ? {} : { dimColor: true })}>
              {r.now}
            </Text>
          )}
          {loudFlags(r).map(f => flagLine(el, f, isOpen ? 4 : 2))}
          {facts(el, r)}
        </Box>
      </Button>
      {isOpen && details(el, r, d.feed)}
      {(isOpen || r.needsYou) && actions(el, r, on)}
    </Box>
  )
}

function doneRow(el: ElementTable, r: Row, d: Desk, on: Handlers) {
  const { Box, Text, Button } = el
  if (d.expanded === r.id) return card(el, r, d, on)
  return (
    <Button key={`row:${r.id}`} plain label={`${r.state} ${r.description}`} onPress={() => on.toggle(r.id)}>
      <Box justifyContent="space-between" gap="sm" width="100%" paddingX="sm">
        <Box flexShrink={1} minWidth={0}>
          <Text dimColor wrap="truncate-end">
            {r.icon} {r.description}
            {r.flags.some(f => f.severity !== 'info') && <Text color="error"> ⚑ {r.flags.filter(f => f.severity !== 'info').map(f => f.code).join(' ')}</Text>}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text size="footnote" dimColor tabular>
            {dur(r.quietS)} ago
          </Text>
        </Box>
      </Box>
    </Button>
  )
}

/** The small form of a minimized pane: a glance, nothing to press. */
export function glance(el: ElementTable, lane: Lane | null) {
  const { Box, Text } = el
  if (!lane?.rows.length) return <Text dimColor>No subagents yet</Text>
  return (
    <Box flexDirection="column" gap="xs">
      {tally(el, lane)}
      {lane.rows
        .filter(r => r.needsYou)
        .slice(0, 3)
        .map(r => (
          <Text size="footnote" wrap="truncate-end">
            <Text color="error" weight="semibold">
              {problem(r)}
            </Text>{' '}
            {r.description}
          </Text>
        ))}
    </Box>
  )
}

export function desk(el: ElementTable, d: Desk, on: Handlers) {
  const { Box, Text, Button } = el
  const { lane } = d
  const live = lane.rows.filter(r => r.needsYou || r.severity !== 'done')
  const done = lane.rows.filter(r => !r.needsYou && r.severity === 'done')
  const foot = [
    lane.judge ? `Judge $${lane.judge.spent.toFixed(2)} of $${lane.judge.budget.toFixed(2)}` : '',
    lane.note ?? '',
  ].filter(Boolean)
  return (
    <Box flexDirection="column" gap="sm">
      <Box justifyContent="space-between" gap="sm" alignItems="center">
        {tally(el, lane)}
        {lane.lane !== '' && (
          <Text size="footnote" dimColor>
            {lane.lane}
          </Text>
        )}
      </Box>
      {live.map(r => card(el, r, d, on))}
      {done.length > 0 && (
        <Button key="done" plain label={`Done (${done.length})`} onPress={on.toggleDone}>
          <Box>
            <Text dimColor weight="semibold">
              Done ({done.length}) {d.isDoneOpen ? '▾' : '▸'}
            </Text>
          </Box>
        </Button>
      )}
      {d.isDoneOpen && done.map(r => doneRow(el, r, d, on))}
      {foot.length > 0 && (
        <Text size="caption" dimColor>
          {foot.join(' · ')}
        </Text>
      )}
    </Box>
  )
}
