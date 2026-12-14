// A stopped job (a request row and every task it started), whoever stopped it: you (Stop on its row,
// Stop for the whole project) or its orchestrator (TaskStop). One rule for every reader, Electron-free.
//
// Why (owner's report 2026-11-04, Evani.Dev "Procedural library realism pass"): a stop was only ever
// recorded on single helpers, never on the job. The job's shared QQ review (Visual review included)
// started by itself once every helper had ended (a stopped one counts as ended), listened only to the
// finished helper it borrowed as its owner, so the stop never reached it, and the row sat in Working
// ("Running · QQ check", "QQ: reviewing 2 of 3 rounds") for hours; the orchestrator's archive was refused.
//
// The rule:
//   - The job is stopped when nothing of it runs (no task live or paused) and either a stop was saved
//     for it (stageStop: you or the orchestrator stopped it after its helpers had finished, while its
//     shared review ran) or the task that ended last ended by a stop (an end of its own; saved before
//     this rule existed too, so rows already stuck settle when they are next read).
//   - A task started after the stop lifts it: that is new work, and its review runs as usual.
//   - A stopped job starts no new review or fix round. A review already running gets STOP_SAVE_MS to
//     save what it found (its findings, the pictures it looked at), then ends; its thread says so.
//   - Its row leaves Working at once: Ready for review, or Needs help when tasks of it didn't deliver.
//     The row says "Stopped by you" or "Stopped by the orchestrator".
// A job that is still running keeps every rule it had: a running review is never cut short.

export type JobStopBy = 'owner' | 'orchestrator'
export interface JobStop {
  at: number // when it was stopped (ms since epoch)
  by: JobStopBy
}

// A review running when its job was stopped saves its work within this, then ends (owner's words:
// "cancel it safely but within 2 minutes save the work and move on").
export const STOP_SAVE_MS = 2 * 60_000

// The parts of a task's record the rule reads (AgentRun).
export interface StopRun {
  startedAt: number
  endedAt?: number
  paused?: boolean
  endedHow?: string
  end?: { kind: string; by?: string; at?: number; restored?: boolean }
}

const stoppedEnd = (r: StopRun): boolean => (r.end ? r.end.kind === 'stopped' && !r.end.restored : r.endedHow === 'stopped')

// The job's stop, or undefined: it isn't stopped (something of it runs, or it ended another way).
// `runs`: every task of the job; `saved`: its saved stop (stageStop), if any.
export function jobStopOf(runs: readonly StopRun[], saved?: JobStop | null): JobStop | undefined {
  if (runs.some((r) => !r.endedAt || r.paused)) return undefined
  // Work started after the stop: not stopped any more.
  if (saved && runs.every((r) => r.startedAt <= saved.at)) return { at: saved.at, by: saved.by === 'orchestrator' ? 'orchestrator' : 'owner' }
  if (!runs.length) return undefined
  const last = runs.reduce((a, b) => ((b.endedAt ?? 0) > (a.endedAt ?? 0) ? b : a))
  if (!stoppedEnd(last)) return undefined
  // Evani.App's own end (a tab's takeover) is no stop of yours.
  return { at: last.end?.at ?? last.endedAt!, by: last.end?.by === 'orchestrator' || last.end?.by === 'app' ? 'orchestrator' : 'owner' }
}

// Its review's save window is over: the review ends now.
export const stopSaveOver = (stop: JobStop, now: number): boolean => now - stop.at >= STOP_SAVE_MS

// The row's words.
export const jobStopWords = (by: JobStopBy): string => (by === 'orchestrator' ? 'Stopped by the orchestrator' : 'Stopped by you')
export const jobStopTip = (by: JobStopBy): string =>
  `${by === 'orchestrator' ? 'The orchestrator stopped this job' : 'You stopped this job'}. Nothing more runs for it: no new review or fix round starts, and a review that was running saved what it found and ended.`
// What the thread and the review's result say when a stop ended a running review.
export const STOPPED_REVIEW_TEXT = 'The job was stopped, so this review ended after saving what it found so far. No new review or fix round starts.'
