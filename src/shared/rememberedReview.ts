// A finished thread's last checked place, kept across restarts.
//
// Whether a finished thread's changes are committed is worked out from git and its transcript each session
// (src/main/threadReview.ts computeReviews); only Verified and Resolved marks were saved. Until the first check
// of a session finished (often 1-2 minutes for a project with hundreds of threads), the Threads tab and
// list_threads filed every finished thread under Ready for review (ThreadsPanel.tsx and threadOverview.ts stateOf:
// "Until it's been checked, a finished thread shows as Ready for review"). So after every start, Restart & update
// included, Committed, Verified and Resolved jobs came back to Ready for review for a minute or two, and the job
// record logged it (owner's report 2026-11-07: "Every now and again, I see archived and committed Jobs, come back";
// jobs/p-app j-12f0d347 flipped to "Ready for you to check" within 40 s of each of the eight app starts on 6 Nov).
//
// Now each check also saves its settled answer on the run (AgentRun.lastReview), for that very end of it, and the
// readers fall back to it until the session's own check comes in. A newer end (it worked again) no longer matches,
// so it is never shown by an old answer. Display only: cards, the delivery gate and the kept-picture rule
// (src/shared/jobEnd.ts) still wait for this session's own check; the kept-picture "committed" signal
// (artifactsControl.ts keptJobState) reads it so an archived committed job still counts as committed.
//
// Pure: no Electron (tests/rememberedReview.test.mjs).

import type { AgentRun, ThreadState } from './types'

export type RememberedState = 'verified' | 'committed' | 'done' | 'resolved'
export const REMEMBERED_STATES: readonly RememberedState[] = ['verified', 'committed', 'done', 'resolved']
export interface RememberedReview { state: RememberedState; endedAt: number; at: number }

const settled = (s: unknown): s is RememberedState => (REMEMBERED_STATES as readonly unknown[]).includes(s)

// The place its last check gave it, while that check was of its current end; else undefined.
export function rememberedReviewState(run: Pick<AgentRun, 'endedAt' | 'lastReview'>): RememberedState | undefined {
  const m = run.lastReview
  return m && run.endedAt !== undefined && m.endedAt === run.endedAt && settled(m.state) ? m.state : undefined
}

// What a fresh check means for the saved answer: the new one to save, null to clear it (the check put it back to
// Ready for review or Waiting on you), or undefined (nothing to change).
export function nextRememberedReview(run: Pick<AgentRun, 'endedAt' | 'lastReview'>, state: ThreadState | undefined, now: number): RememberedReview | null | undefined {
  if (run.endedAt === undefined || state === undefined) return undefined
  if (!settled(state)) return run.lastReview ? null : undefined
  const m = run.lastReview
  if (m && m.state === state && m.endedAt === run.endedAt) return undefined
  return { state, endedAt: run.endedAt, at: now }
}
