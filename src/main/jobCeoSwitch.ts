// CEO mode for one job that is already running (OWN-13; the owner, 2026-11-21: "the safety condition is specific to the
// job"): switched by his own pick in that job's thread box (ThreadComposer.tsx, index.ts job:setCeo), never by an
// agent, Tess or the orchestrator. Only that job changes: its runs (the thread, its carry-ons and the helpers it started,
// src/shared/jobPermission.ts jobFamily) and its request's own mark, so a fresh helper for it starts the same way. The
// project's switch and every other job keep their mode.
//
// Every check CEO mode adds reads the job's mark at each step (the money lock, the key rule and his holds:
// moneyGuard.ts ceoOnForJob; the card gate: askUserCore.ts ceoOn), so the switch takes effect from the job's next step.
// An ask-first job (SAFE-29) and a job whose mark can't be read are refused: they stay as they are.

import { getActivity, updateExternalRun } from './activity'
import { askFirstRun } from './askFirstRuns'
import { jobCeo, jobPermissionMark } from './jobPermissionRuns'
import { syncJobHere } from './syncJobLookup'
import { jobCeoSwitchRefusal, jobFamily, jobPermissionOf, permissionMarkOf, switchedJobMark, type JobModeView } from '../shared/jobPermission'

export interface JobCeoSwitchDeps {
  chatMode(projectId: string): string | undefined
  setRequestCeo(projectId: string, submissionId: string, on: boolean): boolean
  syncSetJobMode(submissionId: string, ceo: boolean): Promise<boolean>
  picked(projectId: string): void
  now?(): number
}

let deps: JobCeoSwitchDeps | null = null
export function setJobCeoSwitchDeps(d: JobCeoSwitchDeps): void {
  deps = d
}

// A job typed on the owner's other PC and run here (Sync with…): its mode comes from that PC (syncJobLookup.ts
// syncCeoFor), so it isn't switched here (the per-job review's S2).
const fromOtherPc = (runs: readonly { id: string; submittedRequest?: { submissionId: string } | null }[], family: readonly string[]): boolean =>
  family.some((id) => !!syncJobHere(runs.find((r) => r.id === id)?.submittedRequest?.submissionId))

export function jobCeoNow(projectId: string, runId: string): JobModeView {
  const runs = getActivity(projectId).runs
  const run = runs.find((r) => r.id === runId)
  const mark = jobPermissionMark(projectId, runId)
  const family = run ? jobFamily(runs, runId) : []
  const refusal = !run
    ? 'This job is no longer in the list.'
    : jobCeoSwitchRefusal({ mark: family.some((id) => permissionMarkOf(runs.find((r) => r.id === id)?.permission) === null) ? null : mark, askFirst: family.some((id) => askFirstRun(projectId, id)), ended: !!run.endedAt, otherPc: fromOtherPc(runs, family) })
  return { ceo: jobCeo(projectId, runId), mode: mark ? mark.mode : null, refusal }
}

/** Switch one running job's CEO mode. Throws with a plain reason when it can't change. Returns the job's state after. */
export async function setJobCeo(projectId: string, runId: string, on: boolean): Promise<JobModeView> {
  if (!deps) throw new Error('Evani.App is still starting: try again in a moment.')
  const runs = getActivity(projectId).runs
  const run = runs.find((r) => r.id === runId)
  if (!run) throw new Error('This job is no longer in the list.')
  const family = jobFamily(runs, runId)
  const marks = family.map((id) => permissionMarkOf(runs.find((r) => r.id === id)?.permission))
  const refusal = jobCeoSwitchRefusal({
    mark: marks.includes(null) ? null : jobPermissionOf(runs, runId),
    askFirst: family.some((id) => askFirstRun(projectId, id)),
    ended: !!run.endedAt,
    otherPc: fromOtherPc(runs, family)
  })
  if (refusal) throw new Error(refusal)
  const now = deps.now?.() ?? Date.now()
  const live = deps.chatMode(projectId)
  family.forEach((id, i) => updateExternalRun(projectId, id, { permission: switchedJobMark(marks[i] ?? undefined, on, now, live) }))
  // Its request's own mark, and (a job typed here that runs on the owner's other PC) that PC.
  const submissionId = run.submittedRequest?.submissionId
  if (submissionId) {
    deps.setRequestCeo(projectId, submissionId, on)
    await deps.syncSetJobMode(submissionId, on).catch(() => false)
  }
  console.log(`[ceo] job ${runId.slice(0, 8)} of project ${projectId.slice(0, 8)} switched ${on ? 'to CEO mode' : 'out of CEO mode'} by the owner on its thread (${family.length} run${family.length === 1 ? '' : 's'})`)
  if (on) deps.picked(projectId)
  return jobCeoNow(projectId, runId)
}
