// Stage 5 S1: the two calls the plan tool (planControl.ts) makes into the wait desk (jobWaits.ts), bound when the desk
// is set up, so the plan tool imports nothing heavy (and works unchanged where the desk isn't running: tests, a copy
// without it). Unbound: a blocked step goes to the repair desk as today.

import type { AgentRun } from '../shared/types'

// Should this newly blocked step stay away from the repair desk (it names a wait, and jobs.waits is on)?
let stepIsWaitFn: ((projectId: string, run: AgentRun, why: string) => boolean) | null = null
// A project's runs changed in a way that may begin or end a wait: look soon.
let soonFn: ((projectId: string) => void) | null = null

export function bindStepWait(isWait: typeof stepIsWaitFn, soon: typeof soonFn): void {
  stepIsWaitFn = isWait
  soonFn = soon
}
export function stepIsWait(projectId: string, run: AgentRun, why: string): boolean {
  try { return !!stepIsWaitFn?.(projectId, run, why) } catch { return false }
}
// Look now (the resume runner, before it decides an end): a wait begun a moment ago is recorded first.
let nowFn: ((projectId: string) => void) | null = null
export function bindWaitsNow(fn: typeof nowFn): void { nowFn = fn }
export function waitsNow(projectId: string): void {
  try { nowFn?.(projectId) } catch { /* the desk looks again on the next change */ }
}
export function waitsChangedSoon(projectId: string): void {
  try { soonFn?.(projectId) } catch { /* the desk looks again on the next change */ }
}

// The resume runner (workerResume.ts) and the job record (jobShadow.ts) plug in here too, so the desk imports neither.
export type ResumeHow = 'own-card' | 'other-card' | 'arrived' | 'native'
type WaitRecord = { for: import('../shared/jobCore').WaitFor }
let resumeFn: ((projectId: string, runId: string, how: ResumeHow, words: string) => void) | null = null
let recordFn: ((projectId: string, agentId: string, kind: 'wait.began' | 'wait.ended', w: WaitRecord, text: string, at: number) => void) | null = null
export function bindWaitResume(fn: typeof resumeFn): void { resumeFn = fn }
export function bindWaitRecord(fn: typeof recordFn): void { recordFn = fn }
export const waitResume = (projectId: string, runId: string, how: ResumeHow, words: string): void => resumeFn?.(projectId, runId, how, words)
export const waitRecord = (projectId: string, agentId: string, kind: 'wait.began' | 'wait.ended', w: WaitRecord, text: string, at: number): void => recordFn?.(projectId, agentId, kind, w, text, at)
