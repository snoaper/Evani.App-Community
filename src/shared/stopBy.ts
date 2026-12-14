// Who stopped a helper, noted just before the stop, so its end reads right (workerEnd.ts StoppedBy).
//
// Only your own Stop (stopWork.ts: a thread's Stop, or Stop for the project) notes 'user'. Evani.App's own stops note
// 'app': a custom tab taking its helper over (customTabs.ts), its model switched off (chat.ts). An end with no note keeps
// what it was before (a task Claude Code reports stopped, unnoted: yours).
//
// The orchestrator's turn: Evani.App's own interrupts (thread tidy's time-out, a schedule, compacting) are noted too, so
// a hand-over waiting on that turn isn't "stopped by you" (2026-11-08, thread aad9972c12b9513da: a hand-over and two tab
// takeovers read "You stopped it", and thread_restart then refused them).
//
// Pure: no Electron (tests/stopBy.test.mjs).

import type { StoppedBy } from './workerEnd'

// A note outlives its stop only this long: the stop's end comes within seconds (a session closing, a task notification).
export const STOP_NOTE_MS = 2 * 60_000

const runNotes = new Map<string, { by: StoppedBy; at: number; why?: string }>() // run id -> who stopped it, and its own words if it has them
const turnNotes = new Map<string, number>() // project id -> when Evani.App interrupted its orchestrator's turn

// `why`: the plain reason for a stop that isn't one of the three standard ones (an archive that closed a working helper),
// so its end doesn't read "a tab took it over, or its model was switched off".
export function noteStopBy(runId: string, by: StoppedBy, now = Date.now(), why?: string): void {
  // Your Stop wins over Evani.App's note a moment before (its session closing as you pressed Stop).
  const had = runNotes.get(runId)
  if (had && had.by === 'user' && by !== 'user' && now - had.at <= STOP_NOTE_MS) return
  runNotes.set(runId, { by, at: now, ...(why ? { why } : {}) })
}

export function stopByOf(runId: string, now = Date.now()): StoppedBy | undefined {
  const n = runNotes.get(runId)
  if (!n) return undefined
  if (now - n.at > STOP_NOTE_MS) {
    runNotes.delete(runId)
    return undefined
  }
  return n.by
}

// The noted stop's own reason, when it has one and is still current.
export const stopWhyOf = (runId: string, by: StoppedBy, now = Date.now()): string | undefined => (stopByOf(runId, now) === by ? runNotes.get(runId)?.why : undefined)

// The 'stopped' end to record: your Stop, the note's, or (no note) `fallback`.
export const stoppedByFor = (runId: string, fallback: StoppedBy, now = Date.now()): StoppedBy => stopByOf(runId, now) ?? fallback

export function noteAppInterrupt(projectId: string, now = Date.now()): void {
  turnNotes.set(projectId, now)
}
// Your own Stop of the turn clears Evani.App's note: that stop is yours.
export function noteUserInterrupt(projectId: string): void {
  turnNotes.delete(projectId)
}
// Did Evani.App (not you) interrupt this project's orchestrator turn just now? Read once: the turn's end takes it.
export function takeAppInterrupt(projectId: string, now = Date.now()): boolean {
  const at = turnNotes.get(projectId)
  if (at === undefined) return false
  turnNotes.delete(projectId)
  return now - at <= STOP_NOTE_MS
}

// Tests only.
export function resetStopNotes(): void {
  runNotes.clear()
  turnNotes.clear()
}
