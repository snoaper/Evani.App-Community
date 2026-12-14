// A tiny entry so the stall watch (workerResume.ts) can ask the job record whether a helper's job only waits, without
// importing the readers' wiring (jobReaders.ts binds it at start; until then, and with jobs.readers off, it says null).
// Stage 5 S2 (docs/refactor/stage5-job-core.md).

type RecordWaits = (projectId: string, runId: string) => 'you' | 'others' | null
let fn: RecordWaits | null = null
export const bindRecordWaits = (f: RecordWaits | null): void => { fn = f }
export const recordWaitsFor: RecordWaits = (projectId, runId) => {
  try { return fn ? fn(projectId, runId) : null } catch { return null }
}

// Whether the job record draws the views now (jobs.readers on and the record running): the orchestrator's rules then use
// the record's words (src/shared/keepGoalMoving.ts, CHAT-023). False until bound.
let on: (() => boolean) | null = null
export const bindRecordOn = (f: (() => boolean) | null): void => { on = f }
export const recordDrawsViews = (): boolean => {
  try { return !!on?.() } catch { return false }
}
