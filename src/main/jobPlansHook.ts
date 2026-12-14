// Stage 5 S6: the calls the plan tool (planControl.ts) makes into the living-plans wiring (jobPlans.ts), bound when it
// is set up, so the plan tool imports nothing heavy (and works unchanged where it isn't running: tests, a copy
// without it). Unbound: nothing is recorded, and a blocked step is read only by today's wait rules.

import type { AgentRun } from '../shared/types'
import type { MilestonePlan } from '../shared/milestones'

type ReplanFn = (projectId: string, agentId: string, before: MilestonePlan, after: MilestonePlan, mode: 'shadow' | 'on', why?: string, text?: string) => void
type StepWaitFn = (projectId: string, run: AgentRun, why: string) => boolean

let replanFn: ReplanFn | null = null
let stepWaitFn: StepWaitFn | null = null

export function bindPlanHooks(replan: ReplanFn | null, stepWait: StepWaitFn | null): void {
  replanFn = replan
  stepWaitFn = stepWait
}
// A helper's re-plan: on, recorded on its job's timeline with its reason; shadow, only counted (what on would keep).
export function noteReplan(...a: Parameters<ReplanFn>): void {
  try { replanFn?.(...a) } catch { /* the job record's next pass still sees the new plan */ }
}
// Whether a step's own words name a wait (your decision, usage, the update, a review …), whatever jobs.waits says.
export function stepNamesWait(projectId: string, run: AgentRun, why: string): boolean {
  try { return !!stepWaitFn?.(projectId, run, why) } catch { return false }
}
