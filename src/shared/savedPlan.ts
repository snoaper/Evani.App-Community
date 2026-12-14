// "Add to next steps" on the prompt engineer card: a finished brief kept for later as a Next steps
// entry instead of being sent to a worker. Plain logic shared by the main process, the window and the
// tests (tests/savedPlan.test.mjs). No runtime imports beyond other shared files.
//
// The entry keeps the whole card in `NextStep.plan` (the brief, the assumptions, the questions and
// choices, what you answered and edited), and its `detail` is the same content as readable text, so
// every place that shows a step (Put in chat box, the orchestrator's list, the phone) still has all of it.
// Starting such an entry from Next steps never dispatches: it reopens the card for review
// (reopenedCard), and Confirm & start on that card is what finally sends it.

import type { ImageAttachment, NextStep, StepSize } from './types'
import type { Effort } from './types'
import type { WorkerModel } from './workers'
import { workerByName } from './workers'
import {
  answerText,
  assumptionsWithEdits,
  briefToText,
  choicesText,
  extraText,
  WORKER_AUTO,
  type EngineerAnswers,
  type EngineerCard,
  type SavedPlan,
  type StoredCard
} from './promptEngineer'

export const PLAN_TAG = 'Saved plan'
export const PLAN_TAG_TITLE = 'A finished brief from the prompt engineer. Starting it reopens the brief card so you can check it first.'
export const SAVED_NOTE = 'Saved to next steps'

// What a Next steps entry needs (nextStepsCore.NewStep) plus the plan itself.
export interface PlanStepInput {
  title: string
  detail: string
  size: StepSize
  effort: Effort
  model?: WorkerModel
  plan: SavedPlan
}

// The answers as kept with the entry: pictures live beside the step (stepPictures.ts), not in the list file.
export function plainAnswers(answers: EngineerAnswers): EngineerAnswers {
  const { images: _images, ...rest } = answers
  return structuredClone(rest)
}

// The whole card as text: brief (as you edited it), your answers, the assumptions with your ticks and
// crosses, the choices, extra info and the suggested worker.
export function savedPlanDetail(plan: SavedPlan): string {
  const { result, answers } = plan
  const brief = answers.brief?.trim() || briefToText(result.brief)
  const assumptions = assumptionsWithEdits(result.assumptions, answers)
  const answered = result.questions.map((q) => ({ q, a: answerText(answers.answers[q.id]) })).filter((x) => x.a)
  const unanswered = result.questions.filter((q) => !answerText(answers.answers[q.id]))
  const confirmed = assumptions.filter((_, i) => answers.assumptions[i] === true)
  const rejected = assumptions.filter((_, i) => answers.assumptions[i] === false)
  const unchecked = assumptions.filter((_, i) => answers.assumptions[i] === undefined)
  const worker = answers.worker && answers.worker !== WORKER_AUTO ? workerByName(answers.worker) : undefined
  const parts = [`Saved plan: ${result.brief.title}`, '', brief]
  if (answered.length) parts.push('', 'Answers to clarifying questions:', ...answered.map(({ q, a }) => `- ${q.text}\n  Answer: ${a}`))
  if (unanswered.length) parts.push('', 'Left unanswered:', ...unanswered.map((q) => `- ${q.text}`))
  if (confirmed.length) parts.push('', 'Assumptions confirmed:', ...confirmed.map((x) => `- ${x}`))
  if (rejected.length) parts.push('', 'Assumptions rejected (do not assume these):', ...rejected.map((x) => `- ${x}`))
  if (unchecked.length) parts.push('', 'Assumptions not commented on:', ...unchecked.map((x) => `- ${x}`))
  const extra = extraText(answers)
  if (extra) parts.push('', 'Additional info:', extra)
  const choices = choicesText(result.choices, answers.choices)
  if (choices) parts.push('', choices)
  const model = worker?.model ?? result.suggestedModel ?? 'opus'
  const effort = worker?.effort ?? result.effort
  parts.push('', `Suggested worker: ${worker ? `${worker.name} (chosen on the card)` : `${model}, ${effort} effort`}; size ${result.size}.`)
  parts.push('', `Your own words: ${plan.original.trim()}`)
  return parts.join('\n')
}

// The entry for a card and the answers on it. Throws if there is no brief yet.
export function planStepOf(card: Pick<EngineerCard, 'original' | 'result' | 'round'>, answers: EngineerAnswers, now: number): PlanStepInput {
  const result = card.result
  if (!result) throw new Error('There is no brief to save yet.')
  const plan: SavedPlan = { original: card.original, result: structuredClone(result), answers: plainAnswers(answers), round: card.round, savedAt: now }
  const worker = answers.worker && answers.worker !== WORKER_AUTO ? workerByName(answers.worker) : undefined
  return {
    title: result.brief.title.trim() || card.original.trim().slice(0, 60) || 'Saved plan',
    detail: savedPlanDetail(plan),
    size: result.size,
    // A step's effort is one of the four (a Max worker's own pick stays in its answers): Max counts as xhigh there.
    effort: worker ? (worker.effort === 'max' ? 'xhigh' : worker.effort) : result.effort,
    model: worker?.model ?? result.suggestedModel,
    plan
  }
}

// The card an entry reopens as: ready, with the saved brief and your saved answers filled in.
// It is not an edit of a sent task (no editOf): Confirm & start sends it as a new task, Cancel keeps the entry.
export function reopenedCard(step: Pick<NextStep, 'id' | 'plan'>, d: { id: string; projectId: string; now: number; maxRounds: number; images?: ImageAttachment[] }): StoredCard {
  const plan = step.plan
  if (!plan) throw new Error('That next step is not a saved plan.')
  const images = d.images ?? []
  return {
    id: d.id,
    projectId: d.projectId,
    original: plan.original,
    images: images.length,
    imageData: images,
    source: 'composer',
    mode: 'steer',
    state: 'ready',
    round: Math.min(plan.round, d.maxRounds),
    maxRounds: d.maxRounds,
    result: structuredClone(plan.result),
    editAnswers: structuredClone(plan.answers), // seeds the card's fields (PromptEngineerCard.tsx)
    fromStep: step.id,
    costs: [],
    createdAt: d.now
  }
}

// An entry that was saved again from its reopened card: the same entry, with the new wording and answers.
export function resavePlan(step: NextStep, input: PlanStepInput): void {
  step.title = input.title
  step.detail = input.detail
  step.size = input.size
  step.effort = input.effort
  if (input.model) step.model = input.model
  step.plan = input.plan
  step.edited = true // reviews keep the wording
}
