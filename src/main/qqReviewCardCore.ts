// The owner's cards from QQ review (qqLoopControl.ts raiseReviewCard): which card is which, saved with the card itself,
// so a card the owner dismissed stays dismissed after a restart or a refresh and comes back only when the job's review
// really changes (a new round, a different reason, another reviewer); and the owner's own comment that the job needs
// no Visual review, which turns it off for that job only. Electron-free: tests/qqReviewCardDismiss.test.mjs.

import { createHash } from 'node:crypto'
import type { QQState, QQTask } from '../shared/qqLoop'
import type { QQReviewKind, QQReviewerPick } from '../shared/qqReviewKinds'

export const QQ_REVIEW_CARD_PREFIX = 'qqreview:'

export type QQReviewCardType = 'worse' | 'rounds' | 'no-pictures' | 'reviewer-down'
export interface QQReviewCardKey {
  projectId: string
  builderId: string
  type: QQReviewCardType
  kind?: QQReviewKind
  sub: number // the review round (submission) it is about
  pick?: QQReviewerPick
  alt?: QQReviewerPick // the second reviewer it offers (not part of which card it is: it can change with room)
  ident?: string // which card this is: the job, the round, the reviewer and the reason (absent on cards saved before)
  run?: number // cards saved before `ident`: their place in the old in-memory count
}

export const qqReviewCardKey = (k: QQReviewCardKey): string => `${QQ_REVIEW_CARD_PREFIX}${Buffer.from(JSON.stringify(k)).toString('base64url')}`
export function qqReviewCardKeyOf(raw: string | undefined): QQReviewCardKey | undefined {
  if (!raw?.startsWith(QQ_REVIEW_CARD_PREFIX)) return undefined
  try { return JSON.parse(Buffer.from(raw.slice(QQ_REVIEW_CARD_PREFIX.length), 'base64url').toString()) } catch { return undefined }
}

// The reason, as one: the views it missed (in any order), or its words without numbers (a timing, a count) or spacing.
export function qqReviewReasonPrint(why: string, missed?: readonly string[]): string {
  const words = missed?.length ? `missed:${[...missed].map((m) => m.trim().toLowerCase()).sort().join('\n')}` : why.toLowerCase().replace(/\d+(?:[.,]\d+)?/g, '#').replace(/\s+/g, ' ').trim()
  return createHash('sha1').update(words).digest('hex').slice(0, 16)
}

export const qqReviewCardIdent = (o: { projectId: string; builderId: string; type: QQReviewCardType; kind?: QQReviewKind; sub: number; pick?: QQReviewerPick; why: string; missed?: readonly string[] }): string =>
  createHash('sha1')
    .update(JSON.stringify([o.projectId, o.builderId, o.type, o.kind ?? '', o.sub, o.pick ? [o.pick.engine, o.pick.account, o.pick.model] : '', qqReviewReasonPrint(o.why, o.missed)]))
    .digest('hex')
    .slice(0, 24)

// What to do with a card about to be raised, from the cards saved now (askUserCore's list, which survives restarts):
// 'skip' when this very card was dismissed or answered already (a dismissal holds until the review changes; "I'm away"
// only ever picks for a card still open, so it never brings one back); else raise under `key` (an open one keeps its
// own), and settle the job's older open cards of the same kind (`replaces`): one card, not a stack.
export interface SavedCard { id: string; key?: string; state: string; source?: string }
export function qqReviewCardPlan(saved: readonly SavedCard[], wanted: QQReviewCardKey & { ident: string }): { skip: true } | { skip: false; key: string; replaces: string[] } {
  const ours = saved.filter((r) => r.key?.startsWith(QQ_REVIEW_CARD_PREFIX)).map((r) => ({ r, k: qqReviewCardKeyOf(r.key) })).filter((x): x is { r: SavedCard; k: QQReviewCardKey } => !!x.k)
  const same = ours.filter((x) => x.k.ident === wanted.ident)
  if (same.some((x) => x.r.state !== 'pending')) return { skip: true }
  const open = same.find((x) => x.r.state === 'pending')
  const replaces = ours.filter((x) => x.r.state === 'pending' && x.k.ident !== wanted.ident && x.k.projectId === wanted.projectId && x.k.builderId === wanted.builderId && x.k.type === wanted.type).map((x) => x.r.id)
  return { skip: false, key: open?.r.key ?? qqReviewCardKey(wanted), replaces }
}

// ---- A "looked worse" stop and its card ----

// The same review: the very key, or a request's whose saved owner was rewritten since (an account move keeps its
// project and submission: promptKey's first and last parts).
export function qqSameReviewKey(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const x = JSON.parse(a), y = JSON.parse(b)
    return Array.isArray(x) && Array.isArray(y) && x.length === 3 && y.length === 3 && x[0] === y[0] && x[2] === y[2]
  } catch { return false }
}

// Where the looked-worse card of a review's round `sub` stands, from the cards saved now (they survive restarts):
// 'keep' when the owner answered "Keep this version" (its answer is the option's own words, attentionCore.ts
// pickedIndex), 'pending' while one is open, 'undo' for an answered "Go back", else 'gone' (closed without a choice, or
// none on record). `keepCard`: the id of the card that said keep. The latest answer wins.
export type QQWorseCardStand = { stand: 'keep'; keepCard: string } | { stand: 'pending' | 'undo' | 'gone' }
export function qqWorseCardStand(saved: readonly (SavedCard & { answer?: string; answeredAt?: number; original?: { options?: string[] } })[], o: { projectId: string; builderId: string; sub: number }): QQWorseCardStand {
  const ours = saved.filter((r) => {
    const k = qqReviewCardKeyOf(r.key)
    return !!k && k.type === 'worse' && k.projectId === o.projectId && k.sub === o.sub && qqSameReviewKey(k.builderId, o.builderId)
  })
  if (ours.some((r) => r.state === 'pending')) return { stand: 'pending' }
  const answered = ours.filter((r) => r.state === 'answered').sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
  const last = answered[0]
  if (!last) return { stand: 'gone' }
  // The card's options: ['Go back to the earlier version', 'Keep this version'] (qqVisual.ts qqOwnerCard 'worse').
  const picked = (last.original?.options ?? []).indexOf(last.answer ?? '')
  if (picked === 1) return { stand: 'keep', keepCard: last.id }
  return picked === 0 ? { stand: 'undo' } : { stand: 'gone' }
}

// ---- Reviews still held by the retired "same AI on the same account" refusal (QQ-10, 5 Nov 2026) ----

// The open "couldn't do the review" cards whose reason was that refusal: a fresh conversation of the same AI is a
// second opinion now, so each runs again by itself (qqLoopControl.ts, once after start) and its card closes. One per job.
export function qqHeldBySameRefusal(saved: readonly (SavedCard & { original?: { question?: string } })[], retired: string): { cards: string[]; jobs: { projectId: string; builderId: string }[] } {
  const cards: string[] = []
  const jobs = new Map<string, { projectId: string; builderId: string }>()
  const plain = (s: string) => s.toLowerCase().replace(/[’']/g, "'")
  const needle = plain(retired).slice(0, 60)
  for (const r of saved) {
    if (r.state !== 'pending') continue
    const k = qqReviewCardKeyOf(r.key)
    if (!k || k.type !== 'reviewer-down' || !plain(r.original?.question ?? '').includes(needle)) continue
    cards.push(r.id)
    jobs.set(JSON.stringify([k.projectId, k.builderId]), { projectId: k.projectId, builderId: k.builderId })
  }
  return { cards, jobs: [...jobs.values()] }
}

// ---- Open "the chosen reviewer can't do it" cards, settled by OWN-10 ----

// Which open reviewer-down cards switch now (qqLoopControl.ts switchOpenReviewerCards): each with the reviewer that
// stands in and the reason its card gave. Not a card whose review runs now (its own run decides), not one whose review is
// over, not one about views a reviewer skipped (that reviewer could run), and not one with nobody to stand in.
export interface QQCardSwitch<C> { cardId: string; projectId: string; builderId: string; kind: QQReviewKind; pick: QQReviewerPick; why: string; next: C }
export function qqReviewerCardsToSwitch<C>(saved: readonly (SavedCard & { original?: { question?: string } })[], look: {
  busy(projectId: string, builderId: string): boolean
  state(projectId: string, builderId: string): QQState | undefined
  final(s: QQState): boolean
  standIn(projectId: string, builderId: string, kind: QQReviewKind, pick: QQReviewerPick): C | undefined
}): QQCardSwitch<C>[] {
  const out: QQCardSwitch<C>[] = []
  for (const r of saved) {
    if (r.source !== 'qqreview' || r.state !== 'pending') continue
    const k = qqReviewCardKeyOf(r.key)
    if (!k || k.type !== 'reviewer-down' || !k.pick) continue
    if (out.some((x) => x.projectId === k.projectId && x.builderId === k.builderId)) continue
    if (look.busy(k.projectId, k.builderId)) continue
    const s = look.state(k.projectId, k.builderId)
    if (!s || look.final(s)) continue
    const last = s.subs[s.subs.length - 1]
    if (/didn't look at every view/i.test(last?.why ?? '')) continue
    const kind = k.kind ?? 'visual'
    const next = look.standIn(k.projectId, k.builderId, kind, k.pick)
    if (next === undefined) continue
    const why = last?.why || (r.original?.question ?? '').replace(/^[^:]*:\s*/, '').replace(/\s*(?:It resets [^.]*\.\s*)?What should happen\?$/, '')
    out.push({ cardId: r.id, projectId: k.projectId, builderId: k.builderId, kind, pick: k.pick, why, next })
  }
  return out
}

// ---- The owner's comment: "I don't need a visual review" ----

// Clear words only, about the Visual review: "don't need a visual review", "no visual review", "skip / turn off the
// visual review", "visual review isn't needed", "carry on without the visual review", "stop asking … review". Anything
// less clear ("I don't know about the visual review", "don't skip the visual review") stays a comment for the
// orchestrator, and the card stays as it is.
const VR = String.raw`visual\s*(?:review|check)s?`
const SAYS_OFF = [
  new RegExp(String.raw`\b(?:no|don't|do not|doesn't|does not|won't)\s+(?:\w+\s+){0,2}?(?:need|want|require)s?\b[^.!?]{0,30}\b${VR}`, 'i'),
  new RegExp(String.raw`\bno\s+(?:need\s+(?:for|of)\s+(?:a\s+|the\s+|any\s+)?|more\s+)?${VR}\b`, 'i'),
  new RegExp(String.raw`\b(?:skip|stop|turn off|switch off|drop|cancel|disable|remove)\s+(?:the\s+|this\s+|a\s+|its\s+)?${VR}`, 'i'),
  new RegExp(String.raw`\b${VR}\b[^.!?]{0,30}\b(?:not needed|isn't needed|is not needed|unnecessary|not required|isn't required)`, 'i'),
  new RegExp(String.raw`\bwithout\s+(?:a\s+|the\s+|any\s+)?${VR}`, 'i'),
  new RegExp(String.raw`\bstop\s+asking\b[^.!?]{0,60}\b(?:visual|review)|\b(?:visual|review)\b[^.!?]{0,60}\bstop\s+asking\b`, 'i')
]
const KEEP = /\b(?:don't|do not|never)\s+(?:skip|stop|turn off|switch off|drop|cancel|disable|remove)\b/i
export function ownerSaysNoVisualReview(words: string): boolean {
  const t = words.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()
  if (!t || t.length > 600 || KEEP.test(t)) return false
  return SAYS_OFF.some((re) => re.test(t))
}

// The job's task with Visual review off: Code review as it was; with no Code review either, no review at all.
export function qqTaskWithoutVisual(task: QQTask): QQTask {
  const { visual: _off, ...rest } = task
  // Checks agreed with the helper, or code and visual by the owner: code review alone from now on, the owner's word (QQ-13).
  const mode = rest.negotiate || rest.mode === 'both' ? { mode: 'code' as const } : {}
  return { ...rest, ...mode, enabled: rest.code === false ? false : rest.enabled }
}

export const QQ_VISUAL_OFF_WHY = 'The owner turned QQloop visual review off for this job on its card. It carries on without one: not reviewed, not passed.'

// The job's saved review once the owner turned Visual review off: a Visual review it was waiting on ends (never
// "passed": a Code review that ran first keeps its own result, passed or capped); Code review still to come carries on.
export function qqStateVisualOff(s: QQState, o: { now: number; words: string }): QQState {
  const off = { at: o.now, words: o.words.replace(/\s+/g, ' ').trim().slice(0, 300) }
  if (s.kind !== 'visual') return { ...s, visualOff: off }
  const last = s.subs.at(-1)
  const subs = last && !last.doneAt ? [...s.subs.slice(0, -1), { ...last, doneAt: o.now, verdict: 'skipped' as const, why: QQ_VISUAL_OFF_WHY }] : s.subs
  return { ...s, stage: s.codeDone?.stage ?? 'ended', why: QQ_VISUAL_OFF_WHY, subs, visualOff: off }
}

export const qqVisualOffText = (words: string): string =>
  `The owner turned QQloop visual review off for this job, on its card ("${words.replace(/\s+/g, ' ').trim().slice(0, 200)}"). Don't ask for a QQloop visual review again on this job: carry on and finish without it. Say in your report that it had no QQloop visual review (it hasn't passed one).`
