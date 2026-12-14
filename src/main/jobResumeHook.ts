// Stage 5 S4: the calls the resume runner (workerResume.ts), the pause (pausedWorkers.ts), the thread tools and the
// message queue make into the resume engine (jobResume.ts), bound when the engine is set up, so none of them imports it
// (and each works unchanged where it isn't running: tests, a copy without it). Unbound: today's path.

import type { AgentRun } from '../shared/types'
import type { ResumeWhy } from '../shared/jobResume'
import type { ResumeOptions, ResumeOutcome } from './jobResumeCore'

type Resume = (projectId: string, runId: string, why: ResumeWhy, o?: ResumeOptions) => Promise<ResumeOutcome>
type Knows = (projectId: string, run: Pick<AgentRun, 'id' | 'start'>) => boolean
type Shadow = (projectId: string, runId: string, why: ResumeWhy, today: import('../shared/jobResume').TodayAction) => void

let resumeFn: Resume | null = null
let knowsFn: Knows | null = null
let shadowFn: Shadow | null = null
export function bindResumeEngine(resume: Resume, knows: Knows, shadow: Shadow): void {
  resumeFn = resume
  knowsFn = knows
  shadowFn = shadow
}
// The engine's answer, or null when it isn't running here.
export async function resumeViaEngine(projectId: string, runId: string, why: ResumeWhy, o?: ResumeOptions): Promise<ResumeOutcome | null> {
  return resumeFn ? resumeFn(projectId, runId, why, o) : null
}
// Is this helper's task in the job record (by its id, or its start's ids)? Then it is bound by id.
export function engineKnows(projectId: string, run: Pick<AgentRun, 'id' | 'start'>): boolean {
  try { return !!knowsFn?.(projectId, run) } catch { return false }
}
// A new helper for the same task carries this run on (the engine's path 3): the resume runner settles the old run's end
// at once (workerResume.ts binds it), so it never reads "being picked back up" beside the helper that took it.
let carriedFn: ((projectId: string, runId: string) => void) | null = null
export function bindCarried(fn: typeof carriedFn): void { carriedFn = fn }
export function noteCarried(projectId: string, runId: string): void {
  try { carriedFn?.(projectId, runId) } catch { /* the runner's own look settles it */ }
}

// After a restart or a pause (pausedWorkers.ts): pick this worker back up once Evani.App's own pause has let go. If the
// engine can't (no route for its kind), `fallback` is today's message to its orchestrator, for that one worker.
export interface QueuedResume { answer?: string; fallback?: { worker: string; task: string; continuation: string | null } }
let queueFn: ((projectId: string, runId: string, why: ResumeWhy, o: QueuedResume) => void) | null = null
export function bindQueueResume(fn: typeof queueFn): void { queueFn = fn }
// false: no engine runs here (today's path then carries it on).
export function queueEngineResume(projectId: string, runId: string, why: ResumeWhy, o: QueuedResume = {}): boolean {
  if (!queueFn) return false
  try { queueFn(projectId, runId, why, o); return true } catch { return false }
}

// Shadow: note what today's path did at a pick-up point, so the engine's decision is put beside it.
export function noteTodayResume(projectId: string, runId: string, why: ResumeWhy, today: import('../shared/jobResume').TodayAction): void {
  try { shadowFn?.(projectId, runId, why, today) } catch { /* the comparison is best effort */ }
}
