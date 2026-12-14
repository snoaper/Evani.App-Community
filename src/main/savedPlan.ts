// Wires "Add to next steps" (savedPlanCore.ts) to the prompt engineer cards, the Next steps list and the chat.
// Registered once from index.ts (registerSavedPlanIpc). Nothing here sends a message or starts a worker.

import { randomUUID } from 'node:crypto'
import type { ImageAttachment } from '../shared/types'
import type { EngineerAnswers } from '../shared/promptEngineer'
import { checkImages, MAX_SENT_IMAGES } from '../shared/imageAttach'
import { adoptCard, cardForStep, findCard, MAX_ROUNDS, onPlanCardConfirmed, removeCard } from './promptEngineer'
import * as nextSteps from './nextsteps'
import { getNextSteps } from './store'
import { stepPicturesFor } from './stepPictures'
import { createSavedPlans } from './savedPlanCore'

export const savedPlans = createSavedPlans({
  now: Date.now,
  newId: randomUUID,
  maxRounds: MAX_ROUNDS,
  card: findCard,
  closeCard: removeCard,
  adoptCard,
  cardForStep,
  step: (projectId, stepId) => getNextSteps(projectId).steps.find((s) => s.id === stepId),
  addStep: (projectId, input, images) => void nextSteps.addStep(projectId, input, images),
  resaveStep: (projectId, stepId, input, images) => void nextSteps.resavePlanStep(projectId, stepId, input, images),
  pictures: stepPicturesFor,
  markSent: (projectId, stepId, queued) => void nextSteps.markSent(projectId, stepId, queued)
})

// Start a saved plan: reopen its brief card (never sends). False: not a saved plan, so send it as usual.
export const reopenSavedPlan = (projectId: string, stepId: string): boolean => savedPlans.reopen(projectId, stepId)

onPlanCardConfirmed((projectId, card, queued) => savedPlans.confirmed(projectId, card, queued))

export function registerSavedPlanIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('pe:saveForLater', (projectId: string, cardId: string, answers: EngineerAnswers) => {
    const images: ImageAttachment[] = checkImages(answers?.images, MAX_SENT_IMAGES)
    const { images: _images, ...rest } = answers
    return savedPlans.save(String(projectId), String(cardId), rest as EngineerAnswers, images)
  })
}
