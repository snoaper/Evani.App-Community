// A chosen QQloop reviewer that can't do a review is switched and the owner told: see OWN-10 (the Bible has the rule and
// the owner's words).
//
// Here: who stands in (the same pick the card recommends: qqAlternativeOf), what a review keeps of it (QQState.standIn), the
// notice's words and the line the helper gets. qqLoopCore.ts switches and re-runs the same review; qqLoopControl.ts finds the
// candidates (accounts with room) and posts the notice. Pure: no files, no Electron.

import { qqAlternativeOf, reviewerPickKey, samePick, type QQReviewKind, type QQReviewerPick } from './qqReviewKinds'
import type { QQOutcomeKind } from './qqLoop'

// At most this many switches in one review (the stand-in can fail too: the next best is taken, then the card).
export const QQ_STANDIN_MAX = 3

// What a review keeps of its stand-in. `active`: the reviews of this call use it; set false once its review ended
// (answered or not), so the next review goes back to the owner's own choice. His saved choice is never changed.
export interface QQStandIn {
  kind: QQReviewKind
  pick: QQReviewerPick
  label: string // "Fable 5.2 on Account #1 Claude"
  from: QQReviewerPick // the owner's own choice for this review
  fromLabel: string // "#3 OpenAI"
  why: string // why his choice couldn't run, plain
  at: number
  tried: string[] // reviewerPickKey of every reviewer this review already tried (his, then each stand-in)
  active: boolean
  finished?: { at: number; outcome: QQOutcomeKind }
}

// One candidate a stand-in may be: a pick with its plain label, and whether it has room now (allowance left on its plan,
// its model's own limits under the bundle's move line; the router's own account check says what counts).
export interface QQStandInCandidate extends QQReviewerPick { label: string }

// Which reviewer stands in for `pick`: the very one the owner's card would tag Recommended (qqAlternativeOf over the same
// entries: those with room, never one this review already tried). OpenAI only where `outside` says the owner's Yes exists
// (SAFE-14, OWN-10). Undefined: none, and the card is raised as before.
export function qqStandInPick<T extends QQStandInCandidate>(entries: readonly T[], o: { pick: QQReviewerPick; from?: QQReviewerPick; tried: readonly string[]; outside: (e: T) => boolean }): T | undefined {
  const tried = new Set([...o.tried, reviewerPickKey(o.pick), ...(o.from ? [reviewerPickKey(o.from)] : [])])
  const open = entries.filter((e) => !tried.has(reviewerPickKey(e)) && !samePick(e, o.pick) && (e.engine === 'claude' || o.outside(e)))
  return qqAlternativeOf(open, o.from ?? o.pick)
}

// The maker's name the owner knows, for "OpenAI couldn't do …".
export const qqMakerOf = (p: Pick<QQReviewerPick, 'engine'>): string => (p.engine === 'codex' ? 'OpenAI' : 'Claude')

// The reason, plain and short: no "The reviewer couldn't be chosen:" prefix, no "paid credits are never used" tail, no
// trailing full stop (the sentence goes on).
export function qqStandInWhy(why: string): string {
  return why
    .replace(/^(?:No reviewer is available|The reviewer couldn[’']t be chosen|the reviewer couldn't start|the reviewer failed):\s*/i, '')
    .replace(/,\s*and paid credits are never used for a review/i, '')
    .replace(/\s*\(its last words:[^)]*\)/i, '')
    .replace(/\s+/g, ' ')
    .replace(/[.\s]+$/, '')
    .trim()
    .slice(0, 220)
}

const KIND_WORDS: Record<QQReviewKind, string> = { code: 'QQloop code review', visual: 'QQloop visual review' }

// How the stand-in's review ended, in plain words (undefined: the sentence ends at "finished the review").
function outcomeWords(kind: QQOutcomeKind): string | undefined {
  switch (kind) {
    case 'pass': return 'It passed.'
    case 'fix': return 'It found things to fix, and the helper is fixing them.'
    case 'capped': return 'That was its last round; what was left went to Next steps.'
    case 'partial': return 'It was an early look at part of the work.'
    default: return undefined
  }
}

// The owner's one notice, once the stand-in's review has finished: who couldn't, why, who did it instead, and that it
// finished (with its outcome). Plain words only (ASK-03); no buttons, nothing to answer.
export function qqStandInNotice(s: QQStandIn, outcome: QQOutcomeKind): string {
  const said = outcomeWords(outcome)
  return `${qqMakerOf(s.from)} couldn’t do the ${KIND_WORDS[s.kind]}: ${s.why}, so we switched to ${s.label} and finished the review.${said ? ` ${said}` : ''}`
}

// The line the helper's result ends with (and its thread's review record): the switch, and that its next review goes back.
export const qqStandInResultLine = (s: QQStandIn): string =>
  `The chosen reviewer (${s.fromLabel}) couldn't run (${s.why}), so Evani.App switched to ${s.label} for this review; the next review goes back to the chosen reviewer.`

// What the helper gets when Evani.App switches a card that was already open (an update landed with it waiting).
export const qqStandInCallAgainText = (s: QQStandIn, tool: string): string =>
  `${KIND_WORDS[s.kind]}: the chosen reviewer (${s.fromLabel}) couldn't run (${s.why}), so Evani.App switched to ${s.label} for this review. Call ${tool} again now (the same arguments are fine); there is nothing for you to fix for it.`

// A new stand-in for this review, or the next one when a stand-in couldn't run either.
export function qqNewStandIn(o: { kind: QQReviewKind; failed: QQReviewerPick; failedLabel: string; prev?: QQStandIn; next: QQStandInCandidate; why: string; now: number }): QQStandIn {
  const from = o.prev?.active ? o.prev.from : o.failed
  const fromLabel = o.prev?.active ? o.prev.fromLabel : o.failedLabel
  const tried = [...new Set([...(o.prev?.active ? o.prev.tried : []), reviewerPickKey(from), reviewerPickKey(o.failed)])]
  return { kind: o.kind, pick: { engine: o.next.engine, account: o.next.account, model: o.next.model }, label: o.next.label, from, fromLabel, why: o.prev?.active ? o.prev.why : qqStandInWhy(o.why), at: o.now, tried, active: true }
}

// A thread's name on the notice, shortened at a whole word with "…" (the notice's tooltip has it whole).
export function qqShortLabel(text: string, max = 60): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:(\s]+$/, '')}…`
}

// The stand-in this review runs on, if any: active and for this kind of review.
export const qqActiveStandIn = (s: QQStandIn | undefined, kind: QQReviewKind): QQStandIn | undefined => (s?.active && s.kind === kind ? s : undefined)
