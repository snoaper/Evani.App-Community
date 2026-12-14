// Stage 5 S6's switch, jobs.plans (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on.
// Its own small file so the plan tools, the orchestrator's tool list and prompt, the job record's bridge and the
// timeline's IPC read it without importing each other.

import { switchMode } from './featureFlags'
import type { PlansMode } from '../shared/jobPlans'

let forced: PlansMode | null = null
let tripped = false
// Tests only: the switch's mode without its files.
export function setPlansModeForTests(mode: PlansMode | null): void { forced = mode; tripped = false }
// Its own watch fired (src/main/jobPlans.ts): off for the rest of this run (the switch file says so too).
export function plansTripped(): void { tripped = true }
export function plansMode(): PlansMode {
  if (tripped) return 'off'
  if (forced) return forced
  try { return switchMode('jobs.plans') } catch { return 'off' }
}
export const plansOn = (): boolean => plansMode() === 'on'
