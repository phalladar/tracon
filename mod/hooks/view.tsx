// The terminal's pane, and the band above the prompt. Pure drawing:
// register.tsx hands in the surface's elements, the lane and the handlers. The
// desktop app's pane is desk.tsx.
//
// Colours follow tracon's rule: status uses the good/warning/serious/critical
// set and always carries an icon or label; activity kinds use the categorical
// slots (edit blue, shell orange, read aqua). Neither reuses the other's.

import type { ElementTable } from 'claude-code'
import type { Flag, Lane, Row, StateSeverity } from '../types'
import { summary } from './lane'
import { dur } from './signals'

export const GOOD = '#0ca30c'
export const WARNING = '#fab219'
export const SERIOUS = '#ec835a'
export const CRITICAL = '#d03b3b'
export const MUTED = '#898781'
export const ACTIVITY = { edit: '#3987e5', shell: '#d95926', read: '#199e70', other: MUTED } as const

const STATE_COLOR: Record<StateSeverity, string> = { ok: GOOD, warn: WARNING, bad: CRITICAL, done: MUTED }
const FLAG_COLOR: Record<Flag['severity'], string> = { bad: CRITICAL, warn: SERIOUS, info: MUTED }

export type Handlers = {
  toggle: (id: string) => void
  view: (id: string) => void
  nudge: (id: string) => void
  dismiss: (id: string) => void
  toggleDone: () => void
}

const clip = (s: string, n: number): string => (n <= 1 ? '' : s.length <= n ? s : s.slice(0, n - 1) + '…')

function row(el: ElementTable, r: Row, isOpen: boolean, cols: number, on: Handlers) {
  const { Box, Text, Button } = el
  const color = STATE_COLOR[r.severity]
  const loud = r.flags.filter(f => f.severity !== 'info')
  const width = Math.max(20, cols)
  const desc = clip(r.description, Math.max(10, width - 26))
  return (
    <Box flexDirection="column" marginBottom={isOpen ? 1 : 0}>
      <Button key={`row:${r.id}`} plain onPress={() => on.toggle(r.id)}>
        <Text color={color}>
          {r.icon} {r.state.padEnd(8)}
        </Text>{' '}
        {desc} <Text dimColor>{dur(r.quietS)}</Text>
        {loud.length > 0 && <Text color={FLAG_COLOR[loud.some(f => f.severity === 'bad') ? 'bad' : 'warn']}> ⚑{loud.length}</Text>}
      </Button>
      {r.detail !== '' && <Text dimColor>{'   ' + clip(r.detail, width - 3)}</Text>}
      {r.activity && r.severity !== 'done' && !r.detail.includes(r.activity.text) && (
        <Text color={ACTIVITY[r.activity.kind]}>{'   ' + clip(r.activity.text, width - 3)}</Text>
      )}
      {isOpen && (
        <Box flexDirection="column">
          {r.flags.map(f => (
            <Text color={FLAG_COLOR[f.severity]}>{'   ' + clip(`[${f.severity}] ${f.code}: ${f.detail}`, width - 3)}</Text>
          ))}
          {r.judge && (
            <Text dimColor={r.judge.dismissed}>
              {'   ' +
                clip(
                  `judge: ${r.judge.verdict}${r.judge.dismissed ? ' (dismissed)' : ''} — ${r.judge.doing}${r.judge.concern ? ` | ${r.judge.concern}` : ''}`,
                  width - 3,
                )}
            </Text>
          )}
          <Text dimColor>{`   ${r.source === 'tracon' ? 'assessed by tracon' : 'assessed by the mod'} · ${r.id}`}</Text>
          <Box flexDirection="row" gap={1}>
            <Text> </Text>
            <Button key={`view:${r.id}`} label="View transcript" onPress={() => on.view(r.id)} />
            <Button key={`nudge:${r.id}`} label="Nudge lead" variant="primary" onPress={() => on.nudge(r.id)} />
            {r.judge && (r.judge.verdict === 'drifting' || r.judge.verdict === 'stuck') && (
              <Button key={`dismiss:${r.id}`} label={r.judge.dismissed ? 'Restore concern' : 'Dismiss concern'} onPress={() => on.dismiss(r.id)} />
            )}
          </Box>
        </Box>
      )}
    </Box>
  )
}

export function pane(el: ElementTable, lane: Lane | null, expanded: string | null, cols: number, on: Handlers) {
  const { Box, Text } = el
  if (!lane || lane.rows.length === 0) {
    return (
      <Box flexDirection="column">
        <Text dimColor>No subagents in this session yet.</Text>
        {lane?.note && <Text dimColor>{clip(lane.note, cols)}</Text>}
      </Box>
    )
  }
  const head = [lane.lane ? `lane ${lane.lane}` : '', summary(lane)].filter(Boolean).join(' · ')
  return (
    <Box flexDirection="column">
      <Text weight="semibold">{clip(head, cols)}</Text>
      <Text dimColor>
        {clip(lane.engine === 'tracon' ? 'assessed by tracon (Python core)' : `assessed by the mod${lane.note ? ` — ${lane.note}` : ''}`, cols)}
      </Text>
      <Text> </Text>
      {lane.rows.map(r => row(el, r, expanded === r.id, cols, on))}
    </Box>
  )
}

/** What is wrong with a row that needs the person, in two words: "⛔ BLOCKED", "⚑ LOOP". */
export function problem(r: Row): string {
  if (r.severity === 'bad') return `${r.icon} ${r.state}`
  return `⚑ ${r.flags.find(f => f.severity === 'bad')?.code ?? r.state}`
}

/** The band outside the terminal: drawn only while an agent needs the person, so it says which and why. */
export function alert(el: ElementTable, lane: Lane, open: () => void, hide: () => void) {
  const { Box, Text, Button } = el
  const need = lane.rows.filter(r => r.needsYou)
  const r = need[0]!
  return (
    <Box flexDirection="row" gap="sm" alignItems="center" justifyContent="space-between">
      <Box flexShrink={1} minWidth={0}>
        <Text wrap="truncate-end">
          <Text color="error" weight="semibold">
            {problem(r)}
          </Text>{' '}
          {r.description}
          {need.length > 1 ? ` and ${need.length - 1} more` : ''}
        </Text>
      </Box>
      <Box gap="xs" flexShrink={0}>
        <Button key="open" label="Open" onPress={open} />
        <Button key="hide" label="Hide" onPress={hide} />
      </Box>
    </Box>
  )
}

export function band(el: ElementTable, lane: Lane, cols: number, open: () => void, hide: () => void) {
  const { Box, Text, Button } = el
  const worst = lane.rows.find(r => r.severity === 'bad')
  const lead = worst ? ` · ${worst.icon} ${worst.description.split(/\s+/)[0] ?? ''} ${worst.state}` : ''
  return (
    <Box flexDirection="row" gap={1}>
      <Text color={worst ? CRITICAL : MUTED}>{clip(`tracon · ${summary(lane)}${lead}`, Math.max(10, cols - 20))}</Text>
      <Button key="open" label="Open" onPress={open} />
      <Button key="hide" label="Hide" onPress={hide} />
    </Box>
  )
}
