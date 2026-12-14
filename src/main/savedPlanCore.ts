// "Add to next steps" on the prompt engineer card, and starting such an entry later (see
// src/shared/savedPlan.ts). Plain logic with everything it touches passed in, so it runs in Node
// tests without Electron (tests/savedPlan.test.mjs); savedPlan.ts wires it to the real store.
//
//   save      the card's brief goes into Next steps as an entry; the card closes. Nothing is
//             sent, no worker or task is created. From a reopened card it updates its own entry.
//   reopen    starting the entry (the Send arrow, a Start trigger) reopens the brief card with the
//             saved brief and answers. It never dispatches: Confirm & start on the card does.
//   confirmed the reopened card was confirmed: its entry leaves the open list as sent.

import type { ImageAttachment, NextStep } from '../shared/types'
import type { StoredCard } from '../shared/promptEngineer'
import { planStepOf, reopenedCard, type PlanStepInput } from '../shared/savedPlan'

export interface SavedPlanDeps {
  now(): number
  newId(): string
  maxRounds: number
  card(projectId: string, cardId: string): StoredCard // throws if the card has gone
  closeCard(card: StoredCard): void
  adoptCard(card: StoredCard): void
  cardForStep(projectId: string, stepId: string): StoredCard | undefined // already reopened
  step(projectId: string, stepId: string): NextStep | undefined
  addStep(projectId: string, input: PlanStepInput, images: ImageAttachment[]): void
  resaveStep(projectId: string, stepId: string, input: PlanStepInput, images: ImageAttachment[]): void
  pictures(projectId: string, step: NextStep): ImageAttachment[]
  markSent(projectId: string, stepId: string, queued: boolean): void
}

export function createSavedPlans(d: SavedPlanDeps) {
  // `images`: pictures added on the card (pasted, dropped, picked). The card's own pictures go too.
  function save(projectId: string, cardId: string, answers: import('../shared/promptEngineer').EngineerAnswers, images: ImageAttachment[] = []): { title: string; stepId?: string } {
    const card = d.card(projectId, cardId)
    if (card.editOf) throw new Error('This card edits work that is already running; confirm it to save the edit.')
    if (card.state !== 'ready' || !card.result) throw new Error('There is no brief to save yet.')
    const input = planStepOf(card, answers, d.now())
    const pictures = [...card.imageData, ...images]
    const own = card.fromStep ? d.step(projectId, card.fromStep) : undefined
    if (own && own.status === 'open') {
      d.resaveStep(projectId, own.id, input, pictures)
    } else {
      d.addStep(projectId, input, pictures)
    }
    d.closeCard(card)
    return { title: input.title, stepId: own?.id }
  }

  // Start a saved plan: open its card (once). Returns false when the entry isn't a saved plan, so the
  // caller sends it as it always did.
  function reopen(projectId: string, stepId: string): boolean {
    const step = d.step(projectId, stepId)
    if (!step?.plan) return false
    if (d.cardForStep(projectId, stepId)) return true
    d.adoptCard(reopenedCard(step, { id: d.newId(), projectId, now: d.now(), maxRounds: d.maxRounds, images: d.pictures(projectId, step) }))
    return true
  }

  // Confirm & start on a reopened card went through: its entry is handed over like a sent step.
  function confirmed(projectId: string, card: Pick<StoredCard, 'fromStep'>, queued: boolean): void {
    if (card.fromStep) d.markSent(projectId, card.fromStep, queued)
  }

  return { save, reopen, confirmed }
}

export type SavedPlans = ReturnType<typeof createSavedPlans>
