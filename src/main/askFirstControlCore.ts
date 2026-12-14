// What happens when the automatic check refuses a helper's step (src/shared/askFirst.ts; the Evani Bible's SAFE-29):
// one card for the owner, and on his own Yes the job starts again fresh in ask-first mode with a carry-on brief.
//
//   refusal ──► not a helper's job, already ask-first, or its card is open/answered ──► nothing
//           └─► the first one for the job ──► the helper is told not to retry or go round it
//                                            the owner's card: "Continue <task> in ask-first mode?"
//                 his Yes  ──► the helper is stopped, a fresh one carries the job on in ask-first mode
//                 his No   ──► the helper is told to skip the step and report it
//                 no answer of his own (the card went away) ──► nothing changes; a later refusal offers again
//
// The check itself is never touched, and nothing here retries the refused step. Plain logic with its doors injected
// (askFirstControl.ts wires them), so tests/askFirst.test.mjs runs the whole flow with no app and no model.

import {
  ASK_FIRST_WHY,
  askFirstBrief,
  askFirstCard,
  blockedNote,
  classifierDenialOf,
  declinedNote,
  denialStep,
  notStartedNotice,
  startedNotice,
  type AskFirstCardWords,
  type AskFirstMark,
  type ClassifierDenial,
  type OfferState
} from '../shared/askFirst'

export interface AskFirstRun {
  id: string
  task: string
  continues?: string
  askFirst?: AskFirstMark
  askFirstOffer?: OfferState
}
export interface AskFirstProject {
  id: string
  name: string
  path: string
}

export interface AskFirstDeps {
  runs(projectId: string): readonly AskFirstRun[]
  update(projectId: string, runId: string, patch: { askFirstOffer?: OfferState | undefined; handedOver?: boolean; handedOverWhy?: string }): void
  /** The refused step in plain words (no tool names): "In Chrome on example.com: click Download". */
  describe(project: AskFirstProject, denial: ClassifierDenial): string
  /** The owner's card. Null: it could not be shown. `by`: 'user' only for his own click. */
  ask(project: AskFirstProject, run: AskFirstRun, words: AskFirstCardWords): Promise<{ yes: boolean; by: 'user' | 'app' } | null>
  /** A notice into the helper's own thread (it reads it at its next step). */
  tell(projectId: string, runId: string, text: string): void | Promise<void>
  /** Stops the helper and resolves once it has really ended (throws when it would not stop). */
  stop(projectId: string, runId: string): Promise<void>
  /** What the fresh helper is given about the work so far. */
  briefParts(project: AskFirstProject, run: AskFirstRun): { brief: string | null; last: string | null; transcript: string | null }
  /** A fresh helper of the same kind, in ask-first mode, carrying the job on. Null: no fresh start for its kind. */
  startFresh(projectId: string, oldId: string, prompt: string, why: string, mark: AskFirstMark): Promise<string | null>
  notice(projectId: string, text: string, tone?: 'info' | 'error'): void
  now(): number
  log(text: string): void
}

export type AskFirstOutcome = 'switched' | 'declined' | 'unanswered' | 'not-shown' | 'failed'

export function createAskFirstControl(d: AskFirstDeps) {
  const quietly = async (what: string, fn: () => void | Promise<void>): Promise<void> => {
    try {
      await fn()
    } catch (e) {
      d.log(`${what}: ${(e as Error)?.message ?? e}`)
    }
  }

  async function offer(project: AskFirstProject, run: AskFirstRun, denial: ClassifierDenial): Promise<AskFirstOutcome> {
    const what = d.describe(project, denial)
    // No silent retries while the card waits, and no way round the check.
    await quietly(`${run.id}: the blocked-step notice could not be sent`, () => d.tell(project.id, run.id, blockedNote(what)))
    const words = askFirstCard({ task: run.task, what, tool: denial.tool, reason: denial.reason })
    let answer: Awaited<ReturnType<AskFirstDeps['ask']>> = null
    try {
      answer = await d.ask(project, run, words)
    } catch (e) {
      d.log(`${run.id}: the ask-first card could not be shown: ${(e as Error)?.message ?? e}`)
    }
    if (!answer || answer.by !== 'user') {
      // Nobody's own answer: the offer is open again, so the next refusal shows the card.
      d.update(project.id, run.id, { askFirstOffer: undefined })
      return answer ? 'unanswered' : 'not-shown'
    }
    if (!answer.yes) {
      d.update(project.id, run.id, { askFirstOffer: 'declined' })
      await quietly(`${run.id}: the owner's No could not be sent`, () => d.tell(project.id, run.id, declinedNote(what)))
      return 'declined'
    }
    d.update(project.id, run.id, { askFirstOffer: 'accepted' })
    const mark: AskFirstMark = { at: d.now(), blocked: what, from: run.id }
    try {
      // Its end is a hand-over (the job carries on), never a finished or failed job of its own.
      d.update(project.id, run.id, { handedOver: true, handedOverWhy: ASK_FIRST_WHY })
      await d.stop(project.id, run.id)
      const parts = d.briefParts(project, run)
      const prompt = askFirstBrief({ previousId: run.id, task: run.task, what, brief: parts.brief, last: parts.last, transcript: parts.transcript })
      const freshId = await d.startFresh(project.id, run.id, prompt, ASK_FIRST_WHY, mark)
      if (!freshId) throw new Error('there is no fresh start for this kind of helper.')
      d.log(`${run.id}: continued in ask-first mode by ${freshId} (the owner's choice on its card)`)
      d.notice(project.id, startedNotice(run.task))
      return 'switched'
    } catch (e) {
      const why = String((e as Error)?.message ?? e)
      d.log(`${run.id}: could not continue in ask-first mode: ${why}`)
      // The job is not carried on: its card may be offered again, and its row no longer says "handed over".
      d.update(project.id, run.id, { askFirstOffer: undefined, handedOver: false, handedOverWhy: undefined })
      d.notice(project.id, notStartedNotice(run.task, /[.!?]$/.test(why) ? why : `${why}.`), 'error')
      return 'failed'
    }
  }

  return {
    /**
     * A hook input or stream message. Null: not the automatic check's refusal of a helper's step, or its job needs no
     * card (already ask-first, its card open or answered). Else the card's outcome. The offer is marked open before
     * anything is awaited, so two refusals in the same moment still make one card.
     */
    denied(project: AskFirstProject, input: unknown): Promise<AskFirstOutcome> | null {
      const denial = classifierDenialOf(input)
      if (!denial) return null
      const runs = d.runs(project.id)
      if (denialStep(runs, denial) !== 'offer') return null
      const run = runs.find((r) => r.id === denial.agentId)!
      d.update(project.id, run.id, { askFirstOffer: 'open' })
      return offer(project, run, denial)
    }
  }
}
