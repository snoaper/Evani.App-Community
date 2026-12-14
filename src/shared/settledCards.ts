// The one-line look of a card that is settled (nothing waits on you any more): a needs-you
// question answered, dismissed, no longer needed or done; a research card you picked from; an
// App Studio review that was approved, rejected or finished. The card collapses to
// "✓ <who> · <what> · <how it ended>" with Show to read it, and no buttons. Pure words and
// rules here; the look is src/renderer/src/components/SettledCard.tsx.

import { sourceOf, type AskRequest } from './askUser'
import { RESOURCE_PAUSING_LINE } from './jobFreeze'
import { choiceIndexes, cutOnWord, numbersPhrase, type PriorArtCard } from './research'
import { HANDLED_WORDS, type AppReview, type ReviewState, type StudioReviewCard } from './appStudioApps'
import { qqAskChange } from './qqLoop'

export interface SettledLine {
  who: string
  what: string
  outcome: string
}

const SOURCE_WORDS: Record<string, string> = {
  permission: 'Permission',
  blocked: 'Blocked',
  report: 'Report',
  question: 'Question',
  schedule: 'Schedule',
  ready: 'Ready to check',
  xpost: 'X post',
  xlogin: 'X sign-in',
  publish: 'Publish',
  evani: 'Evani library',
  device: 'Test device',
  build: 'App Studio build',
  failed: 'Failed',
  reset: 'Reset',
  mail: 'Evani.Mail',
  studio: 'App Studio review'
}

const oneLine = (s: string) => (s ?? '').replace(/\s+/g, ' ').trim()

// A needs-you card that is not waiting: null while it is still pending.
// `side`: where it is drawn. A restart card says which device chose (Evani Remote's phone or the PC).
export function askSettledLine(r: AskRequest, side: 'pc' | 'phone' = 'pc'): SettledLine | null {
  if (r.state === 'pending') return null
  const src = sourceOf(r)
  const who = oneLine(r.thread) || SOURCE_WORDS[src] || 'Needs you'
  // A review's suggested change: the change itself first, since every such question opens with the same words
  // (two different suggestions from one review looked like one card shown twice; qqLoop.ts qqAskChange).
  const change = src === 'qqloop' ? qqAskChange(r.original?.question) ?? qqAskChange(r.question) : null
  const what = cutOnWord(change ? `Change: ${change}` : oneLine(r.question) || oneLine(r.original?.question), 70)
  let outcome: string
  if (r.state === 'dismissed') outcome = 'Dismissed'
  else if (r.state === 'resolved' && src === 'qqloop' && r.kitReview) outcome = 'passed QQ, ready for your review'
  else if (r.state === 'resolved' && src === 'qqloop' && r.qqReview) outcome = r.qqReview.score !== undefined ? `score ${r.qqReview.score} out of 10` : 'Done'
  else if (r.state === 'resolved') outcome = r.fyi || src === 'xpost' || src === 'ready' || src === 'build' ? 'Done' : r.resolvedWhy ? `No longer needed: ${cutOnWord(oneLine(r.resolvedWhy), 50)}` : 'No longer needed'
  else if (src === 'ready' && r.check) {
    outcome = r.check.verdict === 'good' ? (r.check.via === 'studio' ? 'Looks good' : 'OK') : r.check.cleared ? 'Changes made' : 'Changes requested'
  } else if (src === 'resource' && r.delivery === 'orchestrator') outcome = RESOURCE_PAUSING_LINE.replace(/\.$/, '')
  // A look approval: the engine's answer (lookGuard.ts), not just the button pressed.
  else if (src === 'lookguard' && r.lookGuard?.outcome) outcome = r.lookGuard.outcome.ok ? 'Approved' : r.answer === 'Approve' ? 'Not approved: see why' : 'Not approved'
  else if (src === 'restart' && r.answer && (r.answeredOn === 'phone' || side === 'phone')) outcome = `Chosen on your ${r.answeredOn === 'phone' ? 'phone' : 'PC'}: ${cutOnWord(oneLine(r.answer), 40)}`
  else if (r.auto && !r.auto.followUp) outcome = `${r.auto.tess ? 'Decided by EVANI AI' : 'Decided for you'}${r.answer ? `: ${cutOnWord(oneLine(r.answer), 40)}` : ''}`
  else outcome = r.answer ? `Answered: ${cutOnWord(oneLine(r.answer), 50)}` : 'Answered'
  return { who, what, outcome }
}

// A research card you picked from: "Picked: <option>" (or "Build fresh").
export function pickedOutcome(card: Pick<PriorArtCard, 'choice'>, optionTexts: string[]): string {
  const c = card.choice
  if (!c) return ''
  if (c.kind === 'fresh') return 'Picked: build fresh'
  const places = choiceIndexes(c)
  if (places.length > 1) return `Picked ${places.length}: options ${numbersPhrase(places)}`
  const t = (optionTexts[c.index] ?? `option ${c.index + 1}`).replace(/[.]+$/, '')
  return `Picked: ${cutOnWord(t, 60)}`
}

// ---- App Studio review cards ----
// The card itself stores no outcome. It is settled once its review has been decided on (approved,
// changes requested, rejected), is no longer the app's open review (closed, or a newer review took
// over), or its app is gone. The app list comes from studio:apps.
// It is settled too once you acted on it (see ASK-24): you opened it in the Browser or in App Studio. Only a later studio_review call (new changes) brings a pending card again.

export interface ReviewAppView {
  id: string
  state: Pick<ReviewState, 'status'> & { decision?: { reviewId?: string } }
  review?: Pick<AppReview, 'id' | 'open' | 'handled' | 'toolUseId' | 'updatedAt'>
}

export function reviewCardOutcome(card: Pick<StudioReviewCard, 'reviewId' | 'appId' | 'call'>, apps: readonly ReviewAppView[] | null): string | null {
  if (!apps) return null // not known yet: stays as it is
  const app = apps.find((a) => a.id === card.appId)
  if (!app) return 'Finished'
  const mine = app.review?.id === card.reviewId && app.review.open
  if (mine) {
    if (app.state.decision?.reviewId === card.reviewId) {
      if (app.state.status === 'approved') return 'Approved'
      if (app.state.status === 'rejected') return 'Rejected'
      if (app.state.status === 'changes') return 'Changes requested'
    }
    const handled = app.review?.handled
    if (handled) {
      // The card you opened, and any older card of the same review; a newer call's card (new changes) still waits.
      const current = app.review?.toolUseId ?? (app.review?.updatedAt !== undefined ? String(app.review.updatedAt) : undefined)
      if (handled.call === current || !card.call || card.call !== current) return HANDLED_WORDS[handled.how]
    }
    return null
  }
  return 'Finished'
}
