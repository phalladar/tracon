// Phase 1: the Python core. Runs `tracon --once --json --no-judge` for this
// session and reads its snapshot; the mod draws it. Pure parsing here; the
// call itself goes through `$.process.run` in register.tsx.

import type { PySnapshot } from '../types'

export function traconArgv(command: string, sessionId: string): string[] {
  return [command, '--once', '--json', '--no-judge', '--session', sessionId]
}

/** The snapshot in tracon's output, or why there is none. */
export function parseSnapshot(stdout: string, sessionId: string): PySnapshot | { error: string } {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return { error: 'tracon printed no JSON' }
  }
  if (!data || typeof data !== 'object' || !Array.isArray((data as PySnapshot).agents)) {
    return { error: 'tracon JSON has no agents' }
  }
  const snap = data as PySnapshot
  if (snap.session && !sessionId.startsWith(snap.session) && !snap.session.startsWith(sessionId)) {
    return { error: `tracon read session ${snap.session.slice(0, 8)}, not this one` }
  }
  return snap
}

/** tracon's exit when it can't find the session: its first error line, short. */
export function failure(exitCode: number, stderr: string): string {
  const line = stderr.split('\n').map(l => l.trim()).filter(Boolean).pop() ?? ''
  return `tracon exited ${exitCode}${line ? `: ${line.slice(0, 160)}` : ''}`
}
