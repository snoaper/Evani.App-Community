// The line added to every Next steps item sent to the orchestrator (the ↑
// button, "Put in chat box", EVANI AI). A step's detail often names a decision
// ("decide: deploy now or roll back?"); sending the step is not the user's
// answer to it, so the orchestrator must ask (ask_user) rather than assume.
// Shared by NextStepsPanel.tsx and voice/tessActions.ts; the message keeps
// "Next step: <title>" first (nextStepsCore.ts spots sent steps by it).

import type { NextStep } from './types'
import { workerFor } from './workers'

export const NEXT_STEP_DECISION_NOTE =
  '(The user sent this next step; any decision named in it still needs an explicit answer from the user. ' +
  'Ask with ask_user before acting on it; sending the step is not a yes.)'

export const withDecisionNote = (message: string): string => `${message}\n\n${NEXT_STEP_DECISION_NOTE}`

// ---- The whole message a step becomes ----

// The worker a step suggests: its model (Opus when unset, as before steps had one) at its effort.
export const nextStepWorker = (step: Pick<NextStep, 'model' | 'effort'>) => workerFor(step.model ?? 'opus', step.effort)

export function nextStepMessage(step: Pick<NextStep, 'title' | 'detail' | 'size' | 'effort' | 'model' | 'estimate'>): string {
  return withDecisionNote(
    `Next step: ${step.title}\n${step.detail}\n\n` +
      `Suggested worker: ${nextStepWorker(step).name} (orchestrator may adjust), size ${step.size}` +
      (step.estimate !== undefined ? `, estimated ~${step.estimate.toFixed(2)}% of the session limit.` : '.')
  )
}
