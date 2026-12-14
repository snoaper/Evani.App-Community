// A worker whose plan still shows the step it began long ago gets one short reminder to tick it off (WORK-04).
// The bar only moves when the worker calls plan_update; a worker that never does leaves its card at its first step
// however far it really is (19 Nov 2026: "Verify resizable fullscreen preview" read "research" after 124 tool
// calls and 35 minutes, while it was running its tests). Evani.App counts the calls since the step began (the
// step's own recorded startSteps, src/shared/milestones.ts stampMilestones; else the phase mark) and adds the
// reminder to a tool call's context at PLAN_TICK_STEPS calls, then again every PLAN_TICK_AGAIN, at most
// PLAN_TICK_MAX times per step. Zero model calls; a few lines of context only when it is due.
// Tests: tests/planTick.test.mjs. Used by src/main/orchestrator.ts (a worker's PreToolUse context).

import type { MilestonePlan } from './milestones'

export const PLAN_TICK_STEPS = 40
export const PLAN_TICK_AGAIN = 60
export const PLAN_TICK_MAX = 3

export interface PlanTickInput {
  plan: MilestonePlan | undefined
  steps: number // the run's tool calls so far
  markSteps?: number // its phase mark's count when the current step began (handoverMark.ts PhaseMark), if the step has no startSteps
  offset?: number // milestones kept in front of its own plan (planCarry.ts planStepOffset): its own step numbers start after them
  sent: number // reminders already given for this step
}

// The reminder due now, or null. `key` names the step it is for, so a caller counts reminders per step.
export function planTickNote(i: PlanTickInput): { key: string; text: string } | null {
  const ms = i.plan?.milestones
  if (!ms?.length || i.sent >= PLAN_TICK_MAX) return null
  const at = ms.findIndex((m) => m.state === 'active')
  if (at < 0) return null
  const m = ms[at]
  const began = typeof m.startSteps === 'number' ? m.startSteps : typeof i.markSteps === 'number' ? i.markSteps : 0
  const since = Math.max(0, i.steps - began)
  const due = PLAN_TICK_STEPS + i.sent * PLAN_TICK_AGAIN
  if (since < due) return null
  const own = at + 1 - Math.max(0, i.offset ?? 0)
  const step = own >= 1 ? own : at + 1
  return {
    key: `${at}:${m.label}`,
    text:
      `Evani.App: your plan still shows step ${step} "${m.label}" in progress after ${since} tool calls. ` +
      `The owner's progress bar only moves when you tick steps off: if you have finished it, call plan_update with step ${step} and state done now (finishing a later step also closes the earlier ones). ` +
      'If you are still on it, carry on.'
  }
}
