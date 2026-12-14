import { allowedModelEffort, modelAllowed, type ModelToggles } from './modelToggles'
import type { AccountReading } from './accountPolicy'
import { CODEX_CREDITS_WORDS, codexCapacity, codexOwnerOnCredits, codexOwnerPauseHolds, codexUsageNeedsRefresh } from './codexUsage'
import { claudeCapacity, claudeLimitApplies } from './claudeUsage'
import { placementSignIn } from './signInAlert'

// May a review (code or visual) run on this Claude account now, as far as its sign-in goes? Signed in, as always; and,
// as the Claude bundle sees it (signInAlert.ts placementSignIn), a sign-in check that hasn't answered yet ('unknown',
// 'checking': Claude Code slow under load, or timed out and not asked again) while a usage reading under 30 minutes old
// proves the login, with no sign-in problem on record. Anything else is not ready, exactly as before.
export function qqClaudeRouteReady(o: Parameters<typeof placementSignIn>[0]): boolean {
  if (o.status === 'signed-in') return true
  return (o.status === 'unknown' || o.status === 'checking') && placementSignIn(o).status === 'signed-in'
}

// An orchestrator preference is data, never a Manual permission grant.
export interface QQRecommendation { engine: 'claude' | 'codex'; model: string; account?: string; effort?: string }
export interface QQQuotaWindow { percent: number; resetsAt?: number; model?: string }
export interface QQReviewAccount {
  id: string
  label: string
  engine: 'claude' | 'codex'
  ready: boolean
  paused?: boolean
  limited?: boolean
  limitedUntil?: number
  at?: number
  windows: QQQuotaWindow[]
  models: { id: string; name: string; efforts?: readonly string[] }[]
  codex?: AccountReading['codex']
  claudeUsage?: AccountReading['claudeUsage']
}
// `credits`: this OpenAI account's plan allowance is used up and the review runs on the credits it holds (QQ-07); its
// label says so ("… on #3 OpenAI, using its credits").
export interface QQRoute extends QQRecommendation { account: string; label: string; credits?: true }
// What the owner has allowed outside the Claude bundle (SAFE-14, QQ-04). Nothing here comes from the
// orchestrator's `reviewer` preference: only the owner's own settings (an OpenAI account their project
// already runs on) or their Yes on this review's card.
export interface QQOutside {
  accounts?: ReadonlySet<string> // OpenAI accounts the owner already put this work on (no card needed)
  yes?: boolean // the owner's Yes for this one review: any connected OpenAI account
  credits?: boolean // that Yes named the credits (the card said so); credits the account holds no longer need it (QQ-07)
}
// An OpenAI reviewer that would have been picked but for the missing Yes: the card asks about it.
// `asked`: an agent asked for this OpenAI reviewer (the orchestrator's `reviewer` preference) while Claude has room: not a
// Yes, so the owner gets one card for it (No: the review runs on Claude), never a silent switch to Claude.
export interface QQOffer { route: QQRoute; accountLabel: string; credits: boolean; asked?: boolean }
// No allowed reviewer has room right now. Not a failure and never a skip: the review waits (for Claude
// room, or for the owner's Yes when `offer` is set) and says so on its row (qqLoopCore.ts select()).
// `full`: a reviewer the owner picked, with every Claude account of the bundle full for its model (QQ-07): the
// review waits, and the owner gets one card saying so and when the first account resets.
export interface QQAllFull { model: string; accounts: { label: string; why: string; resetsAt?: number }[]; resetsAt?: number; first?: string }
export class QQNoReviewer extends Error {
  readonly offer?: QQOffer
  readonly full?: QQAllFull
  constructor(why: string, offer?: QQOffer, full?: QQAllFull) { super(why); this.name = 'QQNoReviewer'; if (offer) this.offer = offer; if (full) this.full = full }
}
export const isQQNoReviewer = (e: unknown): e is QQNoReviewer => e instanceof QQNoReviewer || (e as { name?: string } | null)?.name === 'QQNoReviewer'
// The credits this OpenAI account holds (not the plan's own allowance) are what it would spend. They count as room
// (the owner, 2026-11-14, QQ-07; 2026-11-20, TOOL-24: reviews keep running on credits under Evani.App's own floor and
// optional daily limit, shared/codexCreditGuard.ts); the plan's own allowance is still used first, and the route's label names them.
export const qqUsesCredits = (a: QQReviewAccount, now: number): boolean => a.engine === 'codex' && !!a.codex && codexOwnerOnCredits(a.codex.usage, now)
// "Sol on #3 OpenAI" -> "Sol on #3 OpenAI, using its credits" when it runs on credits.
export const qqCreditsLabel = (label: string, credits: boolean): string => credits ? `${label}, ${CODEX_CREDITS_WORDS}` : label
export const QQ_USAGE_FRESH_MS = 5 * 60_000

const modelKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const sameModel = (a: string, b: string) => !!modelKey(a) && modelKey(b).includes(modelKey(a))
const relevant = (w: QQQuotaWindow, model: string) => !w.model || sameModel(w.model, model)

export function qqUsageNeedsRefresh(a: QQReviewAccount, now: number): boolean {
  // A credits figure counts only from a reading under CODEX_USAGE_FRESH_MS old, so an older one is read again
  // (the read's own spacing applies); a fresh one is used as it is, never re-read on every call.
  if (a.engine === 'codex' && a.codex) return codexUsageNeedsRefresh(a.codex.usage, now)
  return !a.at || now - a.at >= QQ_USAGE_FRESH_MS || !a.windows.length || a.windows.some((w) => w.resetsAt !== undefined && w.resetsAt <= now)
}

export function qqQuotaProblem(a: QQReviewAccount, model: string, now: number): string | undefined {
  if (!a.ready) return 'is unavailable or signed out'
  // An OpenAI account paused at its plan's 98% line still reviews on the credits it holds (TOOL-24).
  if (a.engine === 'codex' && a.codex ? codexOwnerPauseHolds(!!a.paused, a.codex.usage, now) : a.paused) return 'is paused'
  if (a.limited && (!a.limitedUntil || a.limitedUntil > now)) return 'has reached its usage limit'
  if (a.engine === 'codex' && a.codex) {
    const capacity = codexCapacity(a.codex.usage, now, 'owner')
    return capacity.state === 'plan' || capacity.state === 'credits' ? undefined : capacity.reason ?? 'has usage that could not be confirmed'
  }
  if (a.claudeUsage) {
    const c = claudeCapacity(a.claudeUsage, model, now)
    return c.state === 'available' ? undefined : c.reason
  }
  const windows = a.windows.filter((w) => relevant(w, model))
  // A past reset is a reason to refresh, never an invented positive balance.
  if (windows.some((w) => Number.isFinite(w.percent) && w.percent >= 100 && (!w.resetsAt || w.resetsAt > now))) return 'has no usage remaining'
  if (!a.at || now - a.at >= QQ_USAGE_FRESH_MS || !windows.length || windows.some((w) => !Number.isFinite(w.percent) || w.percent < 0 || (w.resetsAt !== undefined && w.resetsAt <= now))) return 'has usage that could not be confirmed'
  return undefined
}

// A reviewer that would stand in for the chosen one (OWN-10) needs real room, not the last percent: none of the limits
// that apply to `model` on this account at or past `at` (the bundle's move line, BUNDLE_MOVE_AT). A Fable weekly limit at
// 99% means Fable there is not available, so the next best stands in. Unknown readings are qqQuotaProblem's business.
export function qqNearLimit(a: QQReviewAccount, model: string, now: number, at: number): boolean {
  // An OpenAI account past its plan's windows but with credits it already holds is available (the owner, 14 Nov 2026):
  // whether it may run is the router's account check, not this line.
  if (a.engine === 'codex' && a.codex && codexOwnerOnCredits(a.codex.usage, now)) return false
  const claude = (a.claudeUsage?.limits ?? []).some((l) => claudeLimitApplies(l, model) && Number.isFinite(l.percent) && l.percent >= at && !(l.resetsAt && Date.parse(l.resetsAt) <= now))
  return claude || a.windows.some((w) => relevant(w, model) && Number.isFinite(w.percent) && w.percent >= at && !(w.resetsAt !== undefined && w.resetsAt <= now))
}

// When an account that can't take `model` now frees up again: the latest reset of its used-up limits. Unknown: undefined.
export function qqFreeAt(a: QQReviewAccount, model: string, now: number): number | undefined {
  const at: number[] = []
  if (a.limited && a.limitedUntil && a.limitedUntil > now) at.push(a.limitedUntil)
  for (const l of a.claudeUsage?.limits ?? []) {
    if (!claudeLimitApplies(l, model) || !Number.isFinite(l.percent) || l.percent < 100 || !l.resetsAt) continue
    const t = Date.parse(l.resetsAt)
    if (Number.isFinite(t) && t > now) at.push(t)
  }
  for (const w of a.windows) if (relevant(w, model) && Number.isFinite(w.percent) && w.percent >= 100 && w.resetsAt && w.resetsAt > now) at.push(w.resetsAt)
  return at.length ? Math.max(...at) : undefined
}

// "Account #2 Claude is paused", "Account #2 Claude's weekly limit is used up": an account and why it can't review now.
export const qqAccountWhy = (label: string, why: string): string => /^(is|has|have|reached|was|can|no longer)\b/i.test(why) ? `${label} ${why}` : `${label}'s ${why}`

export const qqRouteKey = (r: QQRecommendation) => JSON.stringify([r.engine, r.account, r.model, r.effort])
export const qqQuotaFailure = (why: string) => /(?:hit|reached|exceeded).{0,35}(?:limit|quota)|(?:usage|weekly|session|rate)[ -]?limit|quota.{0,25}(?:exhaust|exceed)|insufficient.{0,15}quota/i.test(why)

// Account/model order comes from the existing registry and helper quality policy.
// Exact recommended identities take precedence over that automatic order.
// Claude is the default and moves freely inside the bundle. An OpenAI reviewer is picked only with the
// owner's say (`outside`); without it, one that would have worked comes back as `offer` so the owner is
// asked, and the review waits (never skipped, never passed) until Claude has room or they say Yes.
// `askForRecommended`: a recommended OpenAI reviewer that isn't allowed comes back as its `offer` (one card) even when Claude
// has room; unset (or once the owner said No), Claude reviews as before.
export function chooseQQReviewer(o: { accounts: QQReviewAccount[]; recommendation?: QQRecommendation; effort?: string; toggles: ModelToggles; now: number; excluded?: ReadonlySet<string>; outside?: QQOutside; askForRecommended?: boolean }): QQRoute | { why: string; offer?: QQOffer } {
  const candidates: QQRoute[] = []
  const offers: QQOffer[] = []
  const reasons = new Set<string>()
  for (const a of o.accounts) for (const m of a.models) {
    if (!modelAllowed(m.id, false, o.toggles)) continue
    if (m.efforts?.length && !m.efforts.some((e) => allowedModelEffort({ id: m.id, efforts: [e] }, e, o.toggles))) continue
    const why = qqQuotaProblem(a, m.id, o.now)
    if (why) { reasons.add(why); continue }
    const rec = o.recommendation
    const preferred = rec?.engine === a.engine && rec.model === m.id && (!rec.account || rec.account === a.id)
    const effort = allowedModelEffort(m, preferred && rec?.effort ? rec.effort : o.effort || 'high', o.toggles)
    const credits = qqUsesCredits(a, o.now)
    const route: QQRoute = { engine: a.engine, account: a.id, model: m.id, ...(effort ? { effort } : {}), label: `${qqCreditsLabel(`${m.name} on ${a.label}`, credits)}${effort ? ` · ${effort}` : ''}`, ...(credits ? { credits: true as const } : {}) }
    if (o.excluded?.has(qqRouteKey(route))) { reasons.add('have reached a usage limit during review'); continue }
    // OpenAI needs the owner's say (SAFE-14): his project's own OpenAI account, or his Yes for this review. Credits the
    // account already holds count as room under that same say (the owner, 2026-11-14, QQ-07): no separate Yes for them.
    if (a.engine === 'codex' && !(o.outside?.yes || o.outside?.accounts?.has(a.id))) { offers.push({ route, accountLabel: a.label, credits }); continue }
    candidates.push(route)
  }
  const rec = o.recommendation
  const picked = rec && candidates.find((r) => r.engine === rec.engine && r.model === rec.model && (!rec.account || rec.account === r.account))
  const held = !picked && o.askForRecommended && rec?.engine === 'codex' ? offers.find((x) => x.route.model === rec.model && (!rec.account || rec.account === x.route.account)) : undefined
  if (held) return { why: `An OpenAI reviewer (${held.route.label}) was asked for this review, and that needs your Yes${held.credits ? ' and may use paid credits' : ''}. Waiting for your answer; the work has not passed review.`, offer: { ...held, asked: true } }
  // The plan's own allowance before credits.
  const first = candidates.find((r) => !r.credits) ?? candidates[0]
  if (picked || first) return (picked || first)!
  // The plan's own allowance before paid credits.
  const offer = offers.find((x) => !x.credits) ?? offers[0]
  if (offer) return { why: `No Claude account has room for this review right now. ${offer.accountLabel} (OpenAI) could do it, but that needs your Yes${offer.credits ? ' and may use paid credits' : ''}. Waiting for room on Claude; the work has not passed review.`, offer }
  return { why: `No reviewer is available${reasons.size ? `: the available accounts ${[...reasons].join(', or ')}` : ' with an eligible model and confirmed usage'}. Waiting for room on Claude; the work has not passed review.` }
}
