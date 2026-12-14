// Wires Next steps' send line (stepSendQueueCore.ts) to the real chats, the
// message queue and the Next steps list. Send on a step goes through here:
//   enqueueStep    Send clicked: the step waits its turn (memory only, one line per chat)
//   unqueueStep    taken out before it went: it simply stays an open step
// The head goes when the chat is idle (queueControl.canSendNow), and the next
// check is made on the chat's own "ready for more" event, not on a timer.

import { nextStepMessage } from '../shared/nextStepNote'
import * as chat from './chat'
import { canSendNow, onQueueReady } from './queueControl'
import { sendNextStep } from './promptEngineer'
import * as nextSteps from './nextsteps'
import { findProject, getNextSteps } from './store'
import { createStepSendQueue } from './stepSendQueueCore'
import { stepPicturesFor } from './stepPictures'
import { reopenSavedPlan } from './savedPlan'

const openStep = (projectId: string, stepId: string) => getNextSteps(projectId).steps.find((s) => s.id === stepId && s.status === 'open')

export const stepSendQueue = createStepSendQueue({
  idle: canSendNow,
  isOpen: (projectId, stepId) => !!openStep(projectId, stepId),
  async dispatch(projectId, stepId) {
    const step = openStep(projectId, stepId)
    if (!step) return
    if (step.plan) return void reopenSavedPlan(projectId, stepId) // a saved plan: reopen its brief card, never send
    stepPicturesFor(projectId, step) // can't read its pictures: fail here, before it's marked sent
    if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
    // Marked sent only now, so a failure (or a restart) leaves it an open, unsent step.
    // If the message queue holds it (a hold started meanwhile), it waits there for its turn.
    const direct = canSendNow(projectId)
    nextSteps.markSent(projectId, stepId, !direct)
    try {
      // Its pictures go with it, in order (an unreadable one stops the send rather than going without it).
      // Saved as the user's request, so the orchestrator's helper starts in its turn link to it.
      await sendNextStep(projectId, nextStepMessage(step), stepPicturesFor(projectId, step), 'queue')
    } catch (e) {
      nextSteps.unmarkSent(projectId, stepId)
      throw e
    }
  },
  changed: (projectId) => nextSteps.sendQueueChanged(projectId),
  failed: (projectId, stepId, error) => nextSteps.sendQueueFailed(projectId, error instanceof Error ? error.message : String(error))
})

nextSteps.setSendQueueSource((projectId) => stepSendQueue.ids(projectId))
// The chat is ready for more (a turn ended, it started, a hold lifted): the next step may go.
onQueueReady((projectId) => void stepSendQueue.pump(projectId))

export const enqueueStep = (projectId: string, stepId: string) => {
  nextSteps.clearSendError(projectId)
  // A saved plan (the card's "Add to next steps") reopens its brief card for review at once; it doesn't wait for an idle chat.
  if (!reopenSavedPlan(projectId, stepId)) stepSendQueue.enqueue(projectId, stepId)
  return nextSteps.getNextStepsView(projectId)
}
export const unqueueStep = (projectId: string, stepId: string) => {
  stepSendQueue.remove(projectId, stepId)
  return nextSteps.getNextStepsView(projectId)
}
