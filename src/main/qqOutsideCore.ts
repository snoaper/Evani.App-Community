// QQloop: the owner's Yes before a review leaves the Claude bundle (SAFE-14).
// Electron-free. A review waits (never skipped, never passed: QQ-04) until Claude has room or this Yes.
// A Yes covers ONE review (one submission of one builder) on an OpenAI account; the card says truthfully when
// that account would run on the credits it holds, which count as room (QQ-07). The orchestrator's `reviewer` preference is never
// a Yes (qqReviewerRoute.ts chooseQQReviewer `outside`).
import type { QQOffer } from '../shared/qqReviewerRoute'

export const QQ_OUTSIDE_PREFIX = 'qqloop:outside:v1:'
export const QQ_OUTSIDE_OPTIONS = ['Yes, use OpenAI for this one review', 'No, wait for room on Claude'] as const
export const QQ_OUTSIDE_OPTIONS_CREDITS = ['Yes, use OpenAI and its paid credits for this one review', 'No, wait for room on Claude'] as const
// An agent asked for OpenAI while Claude has room (QQOffer.asked): No means Claude checks it now.
export const QQ_ASKED_OPTIONS = ['Yes, use OpenAI for this one review', 'No, let Claude check it'] as const
export const QQ_ASKED_OPTIONS_CREDITS = ['Yes, use OpenAI and its paid credits for this one review', 'No, let Claude check it'] as const

// The card in plain words: what goes where, and what No means.
export function qqOutsideCard(offer: Pick<QQOffer, 'accountLabel' | 'credits' | 'asked'>): { question: string; reason: string; impact: string; options: string[]; recommended: number; why: string } {
  if (offer.asked)
    return {
      question: offer.credits ? 'Should OpenAI check this work, as was asked, using paid credits?' : 'Should OpenAI check this work, as was asked?',
      reason: `An OpenAI reviewer was asked for this check, but it wasn't your own pick, so Evani.App needs your OK. ${offer.accountLabel} (OpenAI) is connected. ${offer.credits ? 'That account has used up its plan, so this would spend paid credits.' : "It would use that account's plan, not paid credits."}`,
      impact: `Yes: the pictures and notes for this one check are sent to OpenAI${offer.credits ? ' and credits are spent' : ''}. No: Claude checks it instead, and nothing goes to OpenAI.`,
      options: [...(offer.credits ? QQ_ASKED_OPTIONS_CREDITS : QQ_ASKED_OPTIONS)],
      recommended: offer.credits ? 1 : 0, // an index into options, as below
      why: offer.credits ? 'Nothing is spent; Claude checks it straight away.' : 'An OpenAI check was asked for, and it uses your plan, not credits.'
    }
  return {
    question: offer.credits
      ? 'Claude has no room to check this work. May OpenAI check it this once, using paid credits?'
      : 'Claude has no room to check this work. May OpenAI check it this once?',
    reason: `All your Claude accounts are full, so the check can't start. ${offer.accountLabel} (OpenAI) is connected and could do it. ${offer.credits ? 'That account has used up its plan, so this would spend paid credits.' : "It would use that account's plan, not paid credits."}`,
    impact: `Yes: the changed files for this one check are sent to OpenAI${offer.credits ? ' and credits are spent' : ''}. No: nothing leaves Claude and nothing is spent; the check waits for room on Claude, and the work is not accepted until it has been checked.`,
    options: [...(offer.credits ? QQ_OUTSIDE_OPTIONS_CREDITS : QQ_OUTSIDE_OPTIONS)],
    recommended: 1,
    why: 'Nothing leaves Claude and nothing is spent; the check just waits for room.'
  }
}

export type QQOutsideGrant = { answer: 'open' | 'yes' | 'no'; credits: boolean; card: string }

export function createQQOutsideGrants(boot: string, max = 200) {
  const grants = new Map<string, QQOutsideGrant>()
  const keyOf = (projectId: string, builderId: string, sub: number) => JSON.stringify([projectId, builderId, sub])
  // The card's id carries this run's id, so a restart that lost an unanswered card's state asks again.
  const cardKey = (projectId: string, builderId: string, sub: number) => `${QQ_OUTSIDE_PREFIX}${Buffer.from(JSON.stringify([projectId, builderId, sub, boot])).toString('base64url')}`
  return {
    keyOf,
    cardKey,
    get: (projectId: string, builderId: string, sub: number) => grants.get(keyOf(projectId, builderId, sub)),
    // First ask for this review: true once (the caller raises the card); then only the standing answer.
    open(projectId: string, builderId: string, sub: number, credits: boolean): boolean {
      const k = keyOf(projectId, builderId, sub)
      if (grants.has(k)) return false
      if (grants.size >= max) grants.delete(grants.keys().next().value as string)
      grants.set(k, { answer: 'open', credits, card: cardKey(projectId, builderId, sub) })
      return true
    },
    // The owner's own answer only: an automatic "recommended" answer (away) or a dismissal is a No.
    answer(cardId: string, picked: number, state: string, auto: boolean): boolean {
      let parts: unknown
      try { parts = JSON.parse(Buffer.from(cardId.slice(QQ_OUTSIDE_PREFIX.length), 'base64url').toString()) } catch { return false }
      if (!Array.isArray(parts) || parts.length !== 4 || parts[3] !== boot) return false
      const k = keyOf(String(parts[0]), String(parts[1]), Number(parts[2]))
      const g = grants.get(k)
      if (!g) return false
      grants.set(k, { ...g, answer: state === 'answered' && picked === 0 && !auto ? 'yes' : 'no' })
      return true
    },
    // Claude has room again: the open question is no longer needed.
    forget(projectId: string, builderId: string, sub: number): QQOutsideGrant | undefined {
      const k = keyOf(projectId, builderId, sub)
      const g = grants.get(k)
      if (g?.answer === 'open') { grants.delete(k); return g }
      return undefined
    }
  }
}
