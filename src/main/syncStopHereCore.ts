// The owner's Stop for a job typed on another PC that runs here (docs/sync-with.md; fresh review MF-1): what his own
// Stop does for that job on this PC. Each helper the job started that is still running ends as stopped by him (one
// that fails to stop never keeps the others running), and the chat's turn ends too when it is still that job's.
// Electron-free: projectSync.ts gives it the activity list, stopWork.ts's stopJob and chat.interrupt
// (tests/syncStop.test.mjs, re-review 4 SF-4).

export interface StopHereRun {
  id: string
  endedAt?: number
  submittedRequest?: { submissionId?: string } | null
}

export interface StopHereDeps {
  runs(projectId: string): StopHereRun[]
  stopJob(projectId: string, runId: string): Promise<unknown>
  interrupt(projectId: string): Promise<unknown>
  submissionOf(job: string): string
  log(line: string): void
}

export function createStopJobHere(d: StopHereDeps): (projectId: string, job: string, o: { turn: boolean }) => Promise<void> {
  return async (projectId, job, o) => {
    const submissionId = d.submissionOf(job)
    for (const r of d.runs(projectId)) {
      if (r.endedAt || r.submittedRequest?.submissionId !== submissionId) continue
      await d.stopJob(projectId, r.id).catch((e) => d.log(`stopping a helper of a synced job failed: ${(e as Error)?.message ?? e}`))
    }
    if (o.turn) await d.interrupt(projectId)
  }
}
