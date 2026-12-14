// One approval, two places. A thread's "ready to check" card (Looks good / Needs
// changes) and App Studio's review of the same app (Approve / Request changes /
// Reject) are two ways to say the same thing about the same changes, so an answer
// in one marks the other answered too. No double approval, no double sending.
// No Electron here (askUserControl.ts and appStudioReview.ts wire it up).
//
//   App Studio decides  ->  the app's waiting ready cards are answered the same way,
//                           as "handled in App Studio" (nothing is sent to the thread:
//                           App Studio already sent the request for changes).
//   Ready card answered ->  the app's open App Studio review gets the same decision,
//                           recorded only (the card already sent the thread its words).
//
// "Looks good" is still just recorded by Evani.App: it marks the thread verified and
// wakes nobody (attentionCore.actOnCheck).

import type { AskRequest } from '../shared/askUser'
import { sourceOf } from '../shared/askUser'
import type { ReviewStatus } from '../shared/appStudioApps'

// What a ready card is told when App Studio decided (askUserCore.checkReady takes it).
export interface CardCheckFromStudio {
  verdict: 'good' | 'changes'
  feedback?: string
  via: 'studio'
}

// What App Studio records when a ready card was answered.
export interface StudioDecisionFromCard {
  status: 'approved' | 'changes'
  comment?: string
}

export const REJECTED_IN_STUDIO = 'Rejected in App Studio.'

// App Studio's decision, as the answer for the app's ready cards. Approve is Looks good;
// Request changes and Reject are both Needs changes (with the reviewer's words, or a plain line).
export function cardCheckFromStudio(status: Exclude<ReviewStatus, 'pending'>, comment?: string): CardCheckFromStudio {
  const words = (comment ?? '').trim()
  if (status === 'approved') return { verdict: 'good', via: 'studio' }
  if (status === 'rejected') return { verdict: 'changes', feedback: words ? `${REJECTED_IN_STUDIO} ${words}` : REJECTED_IN_STUDIO, via: 'studio' }
  return { verdict: 'changes', feedback: words || 'Changes requested in App Studio.', via: 'studio' }
}

// The ready cards still waiting on an app: the ones for this project that name it.
export function readyCardsForApp(requests: readonly AskRequest[], projectId: string, appId: string): AskRequest[] {
  return requests.filter((r) => r.state === 'pending' && sourceOf(r) === 'ready' && r.projectId === projectId && r.studioApp?.id === appId)
}

// A ready card was answered (the card's answer, not one handed over from App Studio): the
// decision App Studio should record, or null when it shouldn't (nothing to record, it came
// from App Studio, or other threads' cards for the app still wait: approving the whole app's
// changes on one thread's word could ship another's unchecked work).
export function studioDecisionFromCard(card: AskRequest, requests: readonly AskRequest[]): StudioDecisionFromCard | null {
  const check = card.check
  if (!check || card.state !== 'answered' || !card.studioApp) return null
  if (check.via === 'studio') return null
  const others = readyCardsForApp(requests, card.projectId, card.studioApp.id).filter((r) => r.id !== card.id)
  if (others.length) return null
  if (check.verdict === 'good') return { status: 'approved' }
  const comment = (check.feedback ?? '').trim()
  return comment ? { status: 'changes', comment } : null
}
