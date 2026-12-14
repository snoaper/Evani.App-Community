// Has a job (a task and everything it needs: its helpers, handoffs, checks and the shared QQ review)
// reached its end? Evani.App keeps the picture copies it made for a job (src/main/messagePictures.ts)
// until then, and holds the screenshot clear-out (Disk clean-up) while a project still has work going.
// Pure: no Electron, no files. It reads the same facts the Threads tab does (threadOverview.ts), so
// "ended" means the tab has the whole task under Ready for review, Verified, Committed, Resolved or
// Archived, or the work was stopped on purpose, or Evani.App gave up on it.
//
// Anything it can't place, or can't be sure of, is OPEN: nothing is ever deleted on a guess.
//   - Waiting on you, Working, Waiting, and Needs help for a reason you still have to act on
//     (a blocked step, delivery unconfirmed, a review that didn't pass: "Pending action") stay open.
//   - Ready for review and the rest only count once the app has read each thread's review state this
//     session (a finished report that asks you something shows as Waiting on you only then).
//   - After a restart a job is open again until the app has read the same facts again.
// Tests: tests/jobEnd.test.mjs.

import { threadStatuses, type OverviewFacts, type ThreadStatus } from './threadOverview'
import { groupThreads } from './threadChain'
import { hasGivenUp } from './workerEnd'
import type { AgentRun } from './types'

export type JobState = 'open' | 'ended'

export interface JobStates {
  byJob: ReadonlyMap<string, JobState> // by workerModelJob: ended only when every thread of it ended
  byAgent: ReadonlyMap<string, JobState> // by any worker id of a thread (a handover or carry-on shares its thread's state)
  openAgents: readonly { id: string; lastAt: number }[] // heads of threads still open, with their last activity
}

const FINISHED: readonly ThreadStatus[] = ['review', 'verified', 'committed', 'resolved']

// One thread (its head), as the tab files it: has its whole task ended?
export function threadEnded(head: AgentRun, status: ThreadStatus, reviewsKnown: boolean): boolean {
  if (head.archived || status === 'archived') return true // discarded
  // Stopped on purpose (cancelled), or the app gave up on it (failed): nothing will pick it up by itself.
  // A blocked end is a Pending action: it waits for you, so it is not an end.
  if (status === 'needs-help') return head.end?.kind === 'stopped' || (hasGivenUp(head) && head.end?.failure !== 'blocked')
  if (FINISHED.includes(status)) return reviewsKnown
  return false
}

export function jobStates(f: OverviewFacts): JobStates {
  const statuses = threadStatuses(f)
  const reviewsKnown = !!f.reviews
  const byJob = new Map<string, JobState>()
  const byAgent = new Map<string, JobState>()
  const openAgents: { id: string; lastAt: number }[] = []
  for (const g of groupThreads([...f.runs])) {
    const s = statuses.get(g.head.id)
    const ended = !!s && threadEnded(g.head, s.status, reviewsKnown)
    const state: JobState = ended ? 'ended' : 'open'
    if (!ended) openAgents.push({ id: g.head.id, lastAt: Math.max(...g.segments.map((r) => Math.max(r.lastAt ?? 0, r.endedAt ?? 0, r.startedAt ?? 0))) })
    for (const seg of g.segments) {
      byAgent.set(seg.id, state)
      const job = seg.workerModelJob
      if (job && byJob.get(job) !== 'open') byJob.set(job, state)
    }
  }
  return { byJob, byAgent, openAgents }
}

// A project's work still going: some thread of it hasn't ended. A thread untouched for STALE_DAYS is
// left out (abandoned: it would otherwise hold the screenshot clear-out for good; the longest Disk
// clean-up setting is 30 days).
export const STALE_DAYS = 30
export const projectBusy = (states: JobStates, now: number): boolean => states.openAgents.some((a) => now - a.lastAt < STALE_DAYS * 86_400_000)

// The job, or workers, a picture copy belongs to (saved with it, so it survives a restart).
export interface PictureOwner {
  projectId: string
  job?: string
  agentId?: string
}

// 'ended': every owner named is positively known to have ended. 'open': one is open. 'unknown': none
// of the owners is on record (the job's threads were dropped from the saved list, or it hasn't started).
export function ownerState(owner: { job?: string; agentId?: string }, states: JobStates): JobState | 'unknown' {
  const found: JobState[] = []
  if (owner.job && states.byJob.has(owner.job)) found.push(states.byJob.get(owner.job)!)
  if (owner.agentId && states.byAgent.has(owner.agentId)) found.push(states.byAgent.get(owner.agentId)!)
  if (!found.length) return 'unknown'
  return found.includes('open') ? 'open' : 'ended'
}
