// Which Claude account each project runs on: one policy for every place
// Evani.App picks or changes an account by itself.
//
//   Manual (the default)  projects stay where you put them. Failover (Settings
//                         › Accounts, off unless you turn it on) and scheduled
//                         runs work as they always have, using the rules here
//                         (failoverTarget, pickRunAccount).
//   Automatic             Claude and OpenAI each form a subscription bundle.
//                         New/failover account choices prefer the earliest weekly
//                         reset among accounts with enough capacity. Healthy
//                         conversations stay put; nearing a limit rotates them
//                         inside that bundle at a safe point. The configured
//                         pause threshold preserves room for a checkpoint.
//                         Cross-bundle and paid-cloud choices are separate,
//                         explicit human approvals (bundleFallback.ts).
//
// The Claude bundle (the owner's rule, claudeBundle.ts): a pinned project ("Keep this project
// on Account 2") starts and stays there while it has room, but a pin is never a lock inside the
// selected bundle: in Automatic, near or at its limit it moves like any other. At the
// usage pause's threshold Automatic fails over instead of pausing
// (failoverAccount, usagePause.ts). With every account of the bundle at or near
// its limit, nothing moves: the usage pause waits for the first account to come
// free, then moves the work there (or carries on where it was).
//
// Pure (no Electron): tests/accountPolicy.test.mjs loads it.

import type { CodexUsage } from './providers'
import { codexCapacity, codexOwnerPauseHolds } from './codexUsage'
import { claudeCapacity, claudeLimitApplies, type ClaudeUsageSnapshot } from './claudeUsage'

export type AccountMode = 'manual' | 'automatic'

// Settings › Accounts › "Assign accounts to projects". Anything else (or none) is Manual.
export function accountModeOf(settings?: { accountMode?: unknown } | null): AccountMode {
  return settings?.accountMode === 'automatic' ? 'automatic' : 'manual'
}

// Automatic moves a project once its account is this much used (the nearer of
// its session and week)...
import { SWITCH_AT } from './bible/names' // words: the Evani Bible
export { SWITCH_AT }
// ...unless what's left covers the work at hand: its estimate (% of the limit)
// times this. With no estimate, one turn is taken as TURN_FALLBACK points (on
// the high side: a measured orchestrator turn is usually well under 1).
export const NEED_SAFETY = 1.5
export const TURN_FALLBACK = 2

export type AccountProviderKind = 'claude' | 'openai'

export interface AccountReading {
  id: string
  provider?: AccountProviderKind // unset: a Claude account (an OpenAI reading has `codex`)
  label?: string // "Account 1", "Account 2"...
  isDefault?: boolean
  status: string // 'signed-in' | 'signed-out' | 'signing-in' | 'checking' | 'unknown'
  signIn?: string // plain reason it can't be used, e.g. "sign-in expired" (claudeBundle.ts)
  sessionPercent?: number // OpenAI's 5-hour window, 0-100 used (undefined: no reading); never set for Claude (claudeUsage.ts)
  weeklyPercent?: number // the highest weekly figure, 0-100 used
  sessionResetsAt?: number // ms; once it has passed, the session reading is stale
  weeklyResetsAt?: number
  limited?: boolean // refused for a usage limit and not reset yet
  limitedUntil?: number // ms; when given, `limited` ends then
  paused?: boolean // usage-paused (usagePause.ts)
  codex?: { usage?: CodexUsage; now: number } // subscription facts; plan percentages stay unchanged
  claudeUsage?: ClaudeUsageSnapshot
  now?: number
  // A Claude API-key account (pay per use, no plan limits: shared/claudeKeys.ts). Never
  // chosen by any automatic pick (autoPickable): only the owner's own choice puts work there (ORCH-12, OWN-08).
  paidKey?: boolean
}

// May an automatic choice (a bundle move, the 95% move, failover, routing, a helper's or a new project's account)
// pick this account? Never a paid API-key account: it spends money, so only the owner's own pick uses it.
export const autoPickable = (a: Pick<AccountReading, 'paidKey'>): boolean => !a.paidKey

// ---- Readings ----

type LimitLike = { label: string; percent: number | string; resetsAt?: string | null }

// Account-wide summaries only. Exhaustion survives reset timestamps; model-only
// weeks remain in the measured snapshot for model-scoped eligibility.
export function readingFromLimits(limits: LimitLike[] | null | undefined, now: number): Pick<AccountReading, 'sessionPercent' | 'weeklyPercent' | 'sessionResetsAt' | 'weeklyResetsAt'> {
  const resetAt = (l: LimitLike) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN)
  const fresh = (limits ?? []).filter((l) => claudeLimitApplies(l as import('./types').UsageLimit) && (!(resetAt(l) <= now) || Number(l.percent) >= 100))
  const session = fresh.find((l) => l.label === 'Session')
  const weekly = fresh.filter((l) => l.label !== 'Session')
  const top = weekly.length ? weekly.reduce((a, b) => ((Number(b.percent) || 0) > (Number(a.percent) || 0) ? b : a)) : undefined
  const out: ReturnType<typeof readingFromLimits> = {}
  if (session) {
    if (Number.isFinite(Number(session.percent))) out.sessionPercent = Number(session.percent)
    if (Number.isFinite(resetAt(session))) out.sessionResetsAt = resetAt(session)
  }
  if (top) {
    if (Number.isFinite(Number(top.percent))) out.weeklyPercent = Number(top.percent)
    if (Number.isFinite(resetAt(top))) out.weeklyResetsAt = resetAt(top)
  }
  return out
}

// Update the clock without inventing recovery. Old non-exhausted summaries are unknown.
export function freshReading(a: AccountReading, now: number): AccountReading {
  const out = { ...a }
  out.now = now
  if (out.codex) out.codex = { ...out.codex, now }
  if (out.sessionResetsAt !== undefined && out.sessionResetsAt <= now) {
    if ((out.sessionPercent ?? 0) < 100) delete out.sessionPercent
    delete out.sessionResetsAt
  }
  if (out.weeklyResetsAt !== undefined && out.weeklyResetsAt <= now) {
    if ((out.weeklyPercent ?? 0) < 100) delete out.weeklyPercent
    delete out.weeklyResetsAt
  }
  if (out.limitedUntil !== undefined && out.limitedUntil <= now) out.limited = false
  return out
}

// ---- Can it take work, and how much room has it ----

// Can work start on it now? Signed in (or not known to be signed out), not
// refused for a limit, not usage-paused, and neither limit used up.
// credits 'owner' (an OpenAI account, a QQloop review only; TOOL-24): its credits carry it past a used-up or paused plan
// (shared/codexUsage.ts codexCapacity), so the reading's own limited mark, made without that allowance, is read afresh.
export function usable(c: AccountReading, model?: string, credits: boolean | 'owner' = true): boolean {
  if (c.codex) {
    const owner = credits === 'owner'
    const capacity = codexCapacity(c.codex.usage, c.codex.now, credits)
    const paused = owner ? codexOwnerPauseHolds(!!c.paused, c.codex.usage, c.codex.now) : c.paused
    return c.status === 'signed-in' && (owner || !c.limited) && !paused && (capacity.state === 'plan' || capacity.state === 'credits')
  }
  // A fresh usage reading proves the login works (signInAlert.ts placementSignIn): a sign-in check that hasn't
  // answered yet (just after start-up, or Claude Code slow under load) never makes such an account unusable.
  if (c.claudeUsage) return (c.status === 'signed-in' || claudeSignInPending(c)) && !c.limited && !c.paused && claudeCapacity(c.claudeUsage, model, c.now ?? Date.now()).state === 'available'
  return c.status !== 'signed-out' && c.status !== 'signing-in' && !c.limited && !c.paused && !((c.sessionPercent ?? 0) >= 100) && !((c.weeklyPercent ?? 0) >= 100)
}

// Its sign-in check hasn't answered yet ('unknown' or 'checking', with no sign-in problem on record): not "signed out".
// QQloop's reviewer list reads it too (qqReviewKinds.ts qqReviewerChoices), so a reviewer is offered on the accounts work starts on.
export const claudeSignInPending = (c: { status?: string; signIn?: unknown }): boolean => (c.status === 'unknown' || c.status === 'checking') && !c.signIn

// Why Claude itself would refuse work on this Claude account now, the start of a plain sentence; undefined: it
// won't, so a start goes ahead there. Only real refusals count: signed out, still signing in, usage-paused,
// refused for its limit, or a limit at 100%. A sign-in check that hasn't answered, or usage that can't be
// re-read just now, is never a refusal: Claude answers for it when the work runs, and a real limit refusal
// moves the work inside the bundle (limitFailoverCore.ts). The last check before any Claude start
// (workerAccount.ts claudeWorkerProblem), so it never overrules the account placement chose.
export function claudeStartRefusal(c: AccountReading, model?: string): string | undefined {
  const name = labelOf(c)
  if (c.status === 'signed-out') return c.signIn ? `${name}: ${c.signIn}` : `${name} is signed out`
  if (c.status === 'signing-in') return `${name} is still signing in`
  if (c.paused) return `${name} is paused until its usage limit resets`
  if (c.limited) return `${name} has hit its usage limit`
  if (c.claudeUsage) {
    const cap = claudeCapacity(c.claudeUsage, model, c.now ?? Date.now())
    return cap.state === 'unavailable' ? `${name}'s ${cap.reason ?? 'usage limit is used up'}` : undefined
  }
  // No measured reading (a paid API-key account, say): only a used-up week counts (the 5-hour session no longer does).
  return (c.weeklyPercent ?? 0) >= 100 ? `${name}'s weekly limit is used up` : undefined
}

// Points of usage left before the nearer of its two limits (0-100), 0 when it
// can't take work, undefined with no reading at all.
export function headroom(c: AccountReading, model?: string): number | undefined {
  if (!usable(c, model)) return 0
  if (c.claudeUsage) return claudeCapacity(c.claudeUsage, model, c.now ?? Date.now()).left
  // Credits have no supported conversion to plan percentage or task cost.
  if (c.codex && codexCapacity(c.codex.usage, c.codex.now).state === 'credits') return undefined
  if (c.sessionPercent === undefined && c.weeklyPercent === undefined) return undefined
  return Math.max(0, Math.round(100 - Math.max(c.sessionPercent ?? 0, c.weeklyPercent ?? 0)))
}

export const labelOf = (c: AccountReading): string => c.label || (c.isDefault ? 'Account 1' : c.id)

// Why an account can't take work now, as the start of a plain sentence.
export function whyNotUsable(c: AccountReading, model?: string, credits: boolean | 'owner' = true): string {
  const name = labelOf(c)
  if (c.status === 'signed-out') return `${name} is signed out`
  if (c.status === 'signing-in') return `${name} is still signing in`
  if (c.claudeUsage && !c.paused && !c.limited) {
    const reason = claudeCapacity(c.claudeUsage, model, c.now ?? Date.now()).reason
    if (reason) return `${name}'s ${reason}`
    // Its usage is fine: what's left is the sign-in (never the old, misleading "usage is unavailable").
    if (c.status !== 'signed-in') return c.signIn ? `${name}: ${c.signIn}` : `${name}'s sign-in is still being checked`
    return `${name} can't be used right now`
  }
  if (c.codex) {
    if (c.paused) return `${name} is paused until its usage limit resets`
    const reason = codexCapacity(c.codex.usage, c.codex.now, credits).reason
    return reason ? `${name}: ${reason}` : c.limited ? `${name} has hit its usage limit` : `${name} can't be used right now`
  }
  if ((c.sessionPercent ?? 0) >= 100) return `${name}'s session limit is used up`
  if ((c.weeklyPercent ?? 0) >= 100) return `${name}'s weekly limit is used up`
  if (c.paused) return `${name} is paused until its usage limit resets`
  if (c.limited) return `${name} has hit its usage limit`
  return `${name} can't be used right now`
}

// The soonest either of its limits resets (ms; Infinity: no reset time known).
const soonestReset = (a: AccountReading): number => Math.min(a.sessionResetsAt ?? Infinity, a.weeklyResetsAt ?? Infinity)
// Compare two reset times; two unknowns are a tie (Infinity - Infinity is NaN).
const byReset = (x: AccountReading, y: AccountReading): number => {
  const a = soonestReset(x)
  const b = soonestReset(y)
  return a === b ? 0 : a < b ? -1 : 1
}

// Spend included weekly allowance before it resets. Session resets never outrank the week;
// missing/past weekly reset times come last, with headroom used only to break ties.
export function byWeeklyReset(a: AccountReading, b: AccountReading, now = Date.now()): number {
  const reset = (c: AccountReading) => {
    const raw = c.weeklyResetsAt ?? (c.claudeUsage?.limits.find(l => l.label === 'Week')?.resetsAt
      ? Date.parse(c.claudeUsage.limits.find(l => l.label === 'Week')!.resetsAt!) : undefined)
    return raw !== undefined && Number.isFinite(raw) && raw > now ? raw : Infinity
  }
  const x = reset(a), y = reset(b)
  return x === y ? 0 : x < y ? -1 : 1
}

// The usable accounts. weeklyFirst (the owner's rule): the one whose WEEKLY allowance resets soonest first,
// then most room (no reading counts as half full). Without it: most room first. Ties: the
// nearer reset, then Account 1, then list order.
export function rankAccounts(list: AccountReading[], weeklyFirst = false, now = Date.now()): AccountReading[] {
  return list
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => usable(a) && autoPickable(a))
    .sort((x, y) => (weeklyFirst ? byWeeklyReset(x.a, y.a, now) : 0) || (headroom(y.a) ?? 50) - (headroom(x.a) ?? 50) || byReset(x.a, y.a) || Number(!!y.a.isDefault) - Number(!!x.a.isDefault) || x.i - y.i)
    .map(({ a }) => a)
}

// ---- One project: stay, or move (and why) ----

export interface MoveChoice {
  to: string
  toLabel: string
  reason: string // plain, no full stop: "Account 1's session limit is used up"
  exhausted: boolean // its account can't take work (failover), not just fuller
}

export interface ChooseOptions {
  now: number
  threshold?: number // configured safe-pause percentage, not a hard-coded 98%
  // The work at hand on the current account, in % of its limit (the next turn,
  // plus queued messages and cards waiting). Unset: one turn of TURN_FALLBACK.
  need?: number
}

// Which bundle an account belongs to.
export const providerOf = (a: Pick<AccountReading, 'provider' | 'codex'>): AccountProviderKind => a.provider ?? (a.codex ? 'openai' : 'claude')

// It can't confirm room only because its reading isn't fresh (not signed out,
// refused, paused or used up): that alone is no reason to move a project.
function onlyUnconfirmed(c: AccountReading): boolean {
  if (c.status === 'signed-out' || c.status === 'signing-in' || c.paused) return false
  // OpenAI: its own answer decides. Its `limited` and plan percentages come from that answer, and a used-up week
  // with credits the account holds is room once a fresh reading confirms them (the owner, 2026-11-14, QQ-07), so a
  // stale "week 100%" is only unconfirmed: it is read again, never taken as used up.
  if (c.codex) return codexCapacity(c.codex.usage, c.codex.now).state === 'unknown'
  if (c.limited) return false
  if ((c.sessionPercent ?? 0) >= 100 || (c.weeklyPercent ?? 0) >= 100) return false
  if (c.claudeUsage) return claudeCapacity(c.claudeUsage, undefined, c.now ?? Date.now()).state === 'unknown'
  return false
}

// How much of its nearer limit (session or week) is used, 0-100, from the best
// figures there are (a fresh measured reading first); undefined: none at all.
export function usedPercent(c: AccountReading): number | undefined {
  if (c.claudeUsage) {
    const cap = claudeCapacity(c.claudeUsage, undefined, c.now ?? Date.now())
    if (cap.state === 'available' && cap.left !== undefined) return Math.max(0, 100 - cap.left)
  }
  const known = [c.sessionPercent, c.weeklyPercent].filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
  return known.length ? Math.min(100, Math.max(...known)) : undefined
}

// At or past the bundle's move line (SWITCH_AT, 95%): new work goes first to an account with more room. A
// preference and a warning ("Nearly used up"), never "unavailable": only a limit used up (claudeCapacity /
// codexCapacity, via usable() above) stops an account taking work. The AI Capacity strip and dashboard use it too.
export const pastMoveLine = (used: number | undefined): boolean => used !== undefined && used >= SWITCH_AT

// Where an existing project should continue (Automatic): stay while healthy;
// nearing the switch/pause point, take an eligible account of the same provider
// in weekly-reset order. Its remaining capacity must cover the estimated work.
// No gap between moves and no cap on how many. Null: stay.
export function chooseAccount(current: string, accounts: AccountReading[], o: ChooseOptions): MoveChoice | null {
  const list = accounts.map((a) => freshReading(a, o.now))
  const cur = list.find((a) => a.id === current)
  if (!cur) return null
  const kind = providerOf(cur)
  const threshold = Math.min(100, Math.max(1, o.threshold ?? 98))
  const moveAt = Math.min(SWITCH_AT, threshold)
  const required = (o.need ?? TURN_FALLBACK) * NEED_SAFETY
  const best = rankAccounts(list.filter((a) => a.id !== current && providerOf(a) === kind
    && (usedPercent(a) ?? 100) < moveAt && (usedPercent(a) ?? 100) + required <= threshold && (headroom(a) ?? 0) >= required), true, o.now)[0]
  if (!best) return null
  if (!usable(cur) && !onlyUnconfirmed(cur)) return { to: best.id, toLabel: labelOf(best), reason: whyNotUsable(cur), exhausted: true }
  const used = usedPercent(cur)
  if (used === undefined) return null
  // A conversation already on a healthy account keeps its context. Weekly priority decides
  // the next account when one is needed, not a rebalance of a healthy resumed conversation.
  if (used < moveAt) return null
  const left = Math.max(0, 100 - used)
  const room = headroom(best) ?? 50
  if (room <= 100 - moveAt || room <= left) return null
  return {
    to: best.id,
    toLabel: labelOf(best),
    reason: `${labelOf(cur)} is ${Math.floor(used)}% used, so work moves before its usage limit`,
    exhausted: false
  }
}

// The line in the project's chat after an automatic move.
export const moveNote = (toLabel: string, reason: string): string => `Moved this project to ${toLabel}: ${reason}.`

// ---- Failover at the usage pause's threshold (Automatic) ----
// When an account's work reaches the near-limit point that pauses it
// (usagePause.ts), Automatic moves that work to another account of the same
// provider instead, and pauses only when every account of the bundle is at or
// near its limit too. Deterministic: no model call decides.

export type FailoverChoice =
  | { to: string; toLabel: string; left: number } // move there (`left`: its points of room)
  // Every other account of the bundle is near its limit (or can't take work):
  // the first one to come free (`firstFree`: when, ms), if any reading says so.
  | { to?: undefined; exhausted: true; accounts: number; firstFree?: { id: string; label: string; at: number } }

// The soonest time a reading's limit at `threshold`% or more resets (undefined: none over, or no reset time).
function resetOf(a: AccountReading, threshold: number, now: number): number | undefined {
  const times: number[] = []
  if ((a.sessionPercent ?? 0) >= threshold && a.sessionResetsAt !== undefined) times.push(a.sessionResetsAt)
  if ((a.weeklyPercent ?? 0) >= threshold && a.weeklyResetsAt !== undefined) times.push(a.weeklyResetsAt)
  if (a.limited && a.limitedUntil !== undefined) times.push(a.limitedUntil)
  // Usable again only once every limit over the line has reset.
  const at = times.length ? Math.max(...times) : undefined
  return at !== undefined && at > now ? at : undefined
}

// When an account can take work again (ms): now if it has room below `threshold`,
// its latest over-the-line reset otherwise; undefined when no reading says.
export function freeAt(a: AccountReading, threshold: number, now: number): number | undefined {
  const c = freshReading(a, now)
  if (c.status === 'signed-out' || c.status === 'signing-in') return undefined
  const used = usedPercent(c)
  if (usable(c) && used !== undefined && used < threshold) return now
  return resetOf(c, threshold, now)
}

// The account to fail over to from `current` (same provider only): usable now,
// below `threshold`% of its nearer limit, the soonest weekly reset first, then the
// most room left; a tie goes to the nearer reset, then Account 1, then list order. Null:
// `current` isn't in the list, or it is the bundle's only account.
export function failoverAccount(current: string, accounts: AccountReading[], o: { now: number; threshold: number }): FailoverChoice | null {
  const list = accounts.map((a) => freshReading(a, o.now))
  const cur = list.find((a) => a.id === current)
  if (!cur) return null
  const bundle = list.filter((a) => providerOf(a) === providerOf(cur))
  if (bundle.length < 2) return null
  const soonest = (a: AccountReading) => Math.min(a.sessionResetsAt ?? Infinity, a.weeklyResetsAt ?? Infinity)
  const ok = bundle
    .map((a, i) => ({ a, i, used: usedPercent(a) }))
    .filter(({ a, used }) => a.id !== current && usable(a) && autoPickable(a) && used !== undefined && used < o.threshold)
    // Room in whole points (readings differ by fractions): equal room is a tie.
    .sort((x, y) => byWeeklyReset(x.a, y.a, o.now) || Math.round(x.used as number) - Math.round(y.used as number) || soonest(x.a) - soonest(y.a) || Number(!!y.a.isDefault) - Number(!!x.a.isDefault) || x.i - y.i)
  const best = ok[0]
  if (best) return { to: best.a.id, toLabel: labelOf(best.a), left: Math.max(0, 100 - (best.used as number)) }
  // The whole bundle (this one included) is at or near its limit: when does the first come free?
  const free = bundle
    // This one tripped: its own over-the-line reset (its reading may lag behind the trip).
    .map((a) => ({ a, at: a.id === current ? resetOf(cur, o.threshold, o.now) : freeAt(a, o.threshold, o.now) }))
    .filter((x): x is { a: AccountReading; at: number } => x.at !== undefined)
    .sort((x, y) => x.at - y.at)[0]
  return { exhausted: true, accounts: bundle.length, ...(free ? { firstFree: { id: free.a.id, label: labelOf(free.a), at: free.at } } : {}) }
}

// The other accounts of `current`'s bundle whose room can't be confirmed (no
// reading at all, or one too old to trust), worth a fresh reading before
// deciding: only when `current` itself can't take work or is SWITCH_AT% used or
// more. An account that has sat idle has no recent reading, and must not be
// passed over for that alone. Empty: nothing to refresh.
export function staleBundleAccounts(current: string, accounts: AccountReading[], now: number): string[] {
  const list = accounts.map((a) => freshReading(a, now))
  const cur = list.find((a) => a.id === current)
  if (!cur) return []
  const used = usedPercent(cur)
  if (usable(cur) && (used === undefined || used < SWITCH_AT)) return []
  const signedOut = (a: AccountReading) => a.status === 'signed-out' || a.status === 'signing-in'
  const noReading = (a: AccountReading) => !a.codex && !a.claudeUsage && a.sessionPercent === undefined && a.weeklyPercent === undefined
  return list.filter((a) => a.id !== current && providerOf(a) === providerOf(cur) && autoPickable(a) && !signedOut(a) && (noReading(a) || onlyUnconfirmed(a))).map((a) => a.id)
}

// A request on `current` was just refused for a usage limit (a real 429): where
// its session goes now. `current` counts as used up whatever its reading says;
// every other account of the bundle is judged as failoverAccount does, up to
// the full limit.
export function exhaustedTarget(current: string, accounts: AccountReading[], now: number): FailoverChoice | null {
  return failoverAccount(
    current,
    accounts.map((a) => (a.id === current ? { ...a, limited: true } : a)),
    { now, threshold: 100 }
  )
}

// ---- Every project (Automatic) ----

export interface PolicyProject {
  id: string
  accountId: string // where it runs now
  pin?: string // start preference; Automatic still rotates inside the selected bundle when needed
  busy?: boolean // a turn, a worker, a job or a pause in progress
  provider?: AccountProviderKind // the bundle its chat runs in (unset: Claude); it only ever moves inside it
  need?: number // the work at hand, % of its account's limit (ChooseOptions.need)
  ownModel?: boolean // runs on a model of the user's own or Evani Cloud (Project.chatProvider): never moved
}

export interface PlannedMove {
  projectId: string
  from: string
  to: string
  toLabel: string
  reason: string
  note: string // for its chat
  exhausted: boolean
}

export interface PolicyPlan {
  moves: PlannedMove[] // idle projects to move now
  waiting: PlannedMove[] // would move, but busy: checked again when the turn ends
  pinned: string[] // retained for clients; Automatic treats pins as start preferences
}

export interface PolicyInput {
  mode: AccountMode
  accounts: AccountReading[]
  projects: PolicyProject[]
  now: number
  threshold?: number
}

export function planMoves(input: PolicyInput): PolicyPlan {
  const plan: PolicyPlan = { moves: [], waiting: [], pinned: [] }
  // Manual: Evani.App moves nothing by itself here (failover has its own switch).
  if (input.mode !== 'automatic') return plan
  for (const p of input.projects) {
    if (p.ownModel) continue
    // Its own provider's bundle only: a Claude project never lands on OpenAI, or the other way round.
    const bundle = input.accounts.filter((a) => providerOf(a) === (p.provider ?? 'claude'))
    if (bundle.length < 2 || !bundle.some((a) => a.id === p.accountId)) continue
    const choice = chooseAccount(p.accountId, bundle, { now: input.now, need: p.need, threshold: input.threshold })
    if (!choice) continue
    // A start preference is not a lock on an exhausted account in either automatic bundle.
    const move: PlannedMove = { projectId: p.id, from: p.accountId, ...choice, note: moveNote(choice.toLabel, choice.reason) }
    ;(p.busy ? plan.waiting : plan.moves).push(move)
  }
  return plan
}

// ---- Failover (Manual, Settings › Accounts › When an account runs low) ----

// The account to fail over to from `from`: another signed-in account below
// `threshold`% of its nearer limit (no reading allowed), lowest use first. A Claude
// reading has no 5-hour session any more (claudeUsage.ts), so that is its week.
export function failoverTarget(accounts: AccountReading[], from: string, threshold: number): string | null {
  const pick = accounts
    .filter((a) => a.id !== from && a.status === 'signed-in' && usable(a) && autoPickable(a))
    .filter((a) => (usedPercent(a) ?? 0) < threshold)
    .sort((a, b) => (usedPercent(a) ?? 50) - (usedPercent(b) ?? 50))[0]
  return pick?.id ?? null
}

// ---- EVANI AI and scheduled runs ----

// "Hey Evani": the least used wins (its nearer limit: for Claude the week, as the 5-hour
// session no longer counts); then lowest weekly use; then the default account. Accounts
// without a reading count as unknown (never preferred over a known one with room, but
// still usable). With nothing usable, the default account.
export function pickTessAccount(candidates: AccountReading[], fallback = 'default'): string {
  const ok = candidates.filter((c) => usable(c) && autoPickable(c))
  if (!ok.length) return candidates.find((c) => c.isDefault)?.id ?? fallback
  const known = ok.filter((c) => usedPercent(c) !== undefined)
  // No usage data at all: the default account.
  if (!known.length) return ok.find((c) => c.isDefault)?.id ?? ok[0].id
  const sorted = [...known].sort(
    (a, b) => (usedPercent(a) as number) - (usedPercent(b) as number) || (a.weeklyPercent ?? 0) - (b.weeklyPercent ?? 0) || Number(!!b.isDefault) - Number(!!a.isDefault)
  )
  return sorted[0].id
}

export type RunAccountChoice = { id: string; label: string; reason: string } | { wait: string }

export interface RunAccountOptions {
  mode?: AccountMode
  current?: string // the account the project is on now
  pin?: string // the project is kept on this account
  now?: number
}

const waitAll = (first: AccountReading, all: AccountReading[]) => {
  const names = all.map(labelOf)
  return `Waiting: ${whyNotUsable(first)}, and ${names.length > 2 ? 'the other accounts have' : `${names.find((n) => n !== labelOf(first))} has`} no usage left either. It starts once a limit resets.`
}

// A scheduled run's account.
//   pinned     its own account while it can take work; a Claude one that can't: the bundle
//              account whose weekly allowance resets soonest and has room (a pin is no lock there); another provider's waits for its reset
//   Manual     Account 1 (the default) whenever it can take work; otherwise the
//              usable other account whose weekly allowance resets soonest (then most room). With only
//              one account it is always that one. With none usable, it waits.
//   Automatic  the same choice as between turns (chooseAccount): it stays
//              unless its account is out or near its limit (one run's need: TURN_FALLBACK).
export function pickRunAccount(candidates: AccountReading[], o: RunAccountOptions = {}): RunAccountChoice {
  const list = o.now !== undefined ? candidates.map((c) => freshReading(c, o.now as number)) : candidates
  const first = list.find((c) => c.isDefault) ?? list.find(autoPickable) ?? list[0]
  if (!first) return { id: 'default', label: 'Account 1', reason: 'Ran on Account 1, the only account.' }
  const pinned = o.pin && o.mode !== 'automatic' ? list.find((c) => c.id === o.pin) : undefined
  if (pinned) {
    if (usable(pinned) || list.length === 1) return { id: pinned.id, label: labelOf(pinned), reason: `Ran on ${labelOf(pinned)}, which this project is kept on.` }
    // Inside the Claude bundle a pin is where the run starts, never a lock: the usable bundle account whose weekly allowance resets soonest.
    if (providerOf(pinned) === 'claude') {
      const bundle = list.filter((c) => providerOf(c) === 'claude')
      const room = rankAccounts(bundle.filter((c) => c.id !== pinned.id && usable(c)), true, o.now)[0]
      if (room) return { id: room.id, label: labelOf(room), reason: `Ran on ${labelOf(room)} in your Claude bundle because ${whyNotUsable(pinned)}.` }
      if (bundle.length > 1) return { wait: waitAll(pinned, bundle) }
    }
    return { wait: `Waiting: ${whyNotUsable(pinned)}, and this project is kept on it. It starts once that limit resets.` }
  }
  if (list.length === 1) return { id: first.id, label: labelOf(first), reason: `Ran on ${labelOf(first)}, the only account.` }
  if (o.mode === 'automatic') {
    const cur = list.find((c) => c.id === o.current && autoPickable(c)) ?? first
    const choice = chooseAccount(cur.id, list, { now: o.now ?? Date.now() })
    if (choice) return { id: choice.to, label: choice.toLabel, reason: `Ran on ${choice.toLabel} because ${choice.reason}.` }
    if (usable(cur)) return { id: cur.id, label: labelOf(cur), reason: `Ran on ${labelOf(cur)}, which had usage left.` }
    // Its own account can't confirm room (a stale reading): another of the same provider that can.
    const other = rankAccounts(list.filter((c) => c.id !== cur.id && providerOf(c) === providerOf(cur) && usedPercent(c) !== undefined), true, o.now)[0]
    if (other) return { id: other.id, label: labelOf(other), reason: `Ran on ${labelOf(other)} because ${whyNotUsable(cur)}.` }
    return { wait: waitAll(cur, list) }
  }
  if (usable(first)) return { id: first.id, label: labelOf(first), reason: `Ran on ${labelOf(first)}, which had usage left.` }
  const others = list.filter((c) => c !== first && usable(c) && autoPickable(c))
  if (!others.length) return { wait: waitAll(first, list) }
  const pick = rankAccounts(others, true, o.now)[0]
  return { id: pick.id, label: labelOf(pick), reason: `Ran on ${labelOf(pick)} because ${whyNotUsable(first)}.` }
}

// ---- A new project (Automatic) ----
// A project is created with no account (Account 1). In Automatic it joins the Claude bundle
// on the account the bundle would run it on now (pickRunAccount from Account 1): Account 1
// while it has room, else the one with the most room. Undefined: leave it unset as before
// (Manual, one Claude account, Account 1 is the pick, or every account is out).
export function newProjectAccount(accounts: AccountReading[], o: { mode: AccountMode; now: number }): string | undefined {
  if (o.mode !== 'automatic') return undefined
  const claude = accounts.filter((a) => providerOf(a) === 'claude')
  if (claude.length < 2) return undefined
  const first = claude.find((a) => a.isDefault) ?? claude[0]
  const pick = rankAccounts(claude.map(a => freshReading(a, o.now)).filter(a => (usedPercent(a) ?? 100) < SWITCH_AT), true, o.now)[0]
  return pick && pick.id !== first.id ? pick.id : undefined
}

// ---- One-shot helper calls (prompt engineer, reviews, summaries) ----
// In Automatic, a helper call for a project that isn't kept on one account runs on another
// account of the same bundle when the project's own can't take it (used up, refused, paused,
// signed out): the most room first (rankAccounts), only ones that can run `model` and that
// `allowed` accepts. The project itself isn't moved (accountAuto.ts does that between turns).
// Manual or pinned: the same inside the Claude bundle (a pin is only where it starts); another
// provider's keeps its own account, as before. Every account of the bundle out: a plain error.
// The account's last weekly figure, read at any time (undefined: none): ranks accounts whose room can't be confirmed.
function lastWeek(a: AccountReading, model?: string): number | undefined {
  const weeks = (a.claudeUsage?.limits ?? []).filter((l) => l.label !== 'Session' && claudeLimitApplies(l, model) && Number.isFinite(Number(l.percent)))
  return weeks.length ? Math.max(...weeks.map((l) => Number(l.percent))) : a.weeklyPercent
}

export type HelperAccountChoice = { id: string; from?: string; reason?: string } | { error: string }

export function helperAccount(
  current: string,
  accounts: AccountReading[],
  o: { mode: AccountMode; pin?: string; model?: string; now: number; allowed?: (id: string) => boolean }
): HelperAccountChoice {
  const list = accounts.map((a) => freshReading(a, o.now))
  const cur = list.find((a) => a.id === current)
  if (cur && o.mode === 'automatic') {
    const best = rankAccounts(list.filter(a => providerOf(a) === providerOf(cur) && usable(a, o.model)
      && (usedPercent(a) ?? 100) < SWITCH_AT && (o.allowed?.(a.id) ?? true)), true, o.now)[0]
    if (best && best.id !== current && (!usable(cur, o.model) || (usedPercent(cur) ?? 100) >= SWITCH_AT || byWeeklyReset(best, cur, o.now) < 0))
      return { id: best.id, from: current, reason: `${labelOf(best)} has room and is next in weekly-reset order in this bundle.` }
  }
  if (!cur || usable(cur, o.model)) return { id: current }
  // Inside the Claude bundle Manual and a pin are only where the call starts: at the limit it moves (the
  // owner's bundle rule). Another provider's bundle: Manual or a pin keeps its own account, as before.
  if (providerOf(cur) !== 'claude' && o.mode !== 'automatic') return { id: current }
  const bundle = list.filter((a) => a.id !== current && providerOf(a) === providerOf(cur))
  // The bundle's only account: its own checks say why, as before.
  if (!bundle.length) return { id: current }
  const best = rankAccounts(bundle.filter((a) => usable(a, o.model) && (o.allowed?.(a.id) ?? true)), true, o.now)[0]
  if (best) return { id: best.id, from: current, reason: whyNotUsable(cur, o.model) }
  // Claude, with no account's room confirmed right now (sign-in checks not answered, usage not re-read): the
  // call still runs, on the best-known account Claude itself won't refuse (its own first, then the lowest
  // last weekly figure). An error only when every account of the bundle is really out.
  if (providerOf(cur) === 'claude') {
    if (!claudeStartRefusal(cur, o.model)) return { id: current }
    const known = bundle.filter((a) => autoPickable(a) && !claudeStartRefusal(a, o.model) && (o.allowed?.(a.id) ?? true))
      .sort((a, b) => Number(!!a.signIn) - Number(!!b.signIn) || (lastWeek(a, o.model) ?? 101) - (lastWeek(b, o.model) ?? 101))[0]
    if (known) return { id: known.id, from: current, reason: `${claudeStartRefusal(cur, o.model)}, and ${labelOf(known)}'s room couldn't be confirmed just now, so it runs there` }
  }
  const kind = providerOf(cur) === 'openai' ? 'OpenAI' : 'Claude'
  const n = bundle.length
  return { error: `No ${kind} account has usage left right now: ${whyNotUsable(cur, o.model)}, and the other ${n === 1 ? 'account has' : `${n} accounts have`} none left either. Try again once a limit resets.` }
}

// ---- The request card's usage check for one model (PromptEngineerCard.tsx, main/promptEngineer.ts confirm) ----
// Which account's reading a model is judged on. An account the owner picked himself on the card is judged as
// it is. Otherwise (left as recommended) work runs in the Claude bundle, which moves a model to another account
// with room for it (helperAccount, claudePlacement.ts): so the reading is the project's own account while it
// can run the model, else the bundle account with the most room for that model (rankAccounts), else its own
// (its reason then says why: "Fable weekly limit is used up", or that the limit is unknown, never "no limit").
// 2026-11-11: #1's Fable week at 100% greyed out every Fable worker while #3 had Fable 33% used.
// The readings are the card's own (the same usage the Accounts & plan panel shows): nothing new is fetched.
export function modelReadingIn(picked: AccountReading, accounts: readonly AccountReading[], model: string | undefined, o: { chosen?: boolean; now: number }): AccountReading {
  if (o.chosen || !model || picked.paidKey || providerOf(picked) !== 'claude' || usable(picked, model)) return picked
  const room = accounts.filter((a) => a.id !== picked.id && providerOf(a) === 'claude' && autoPickable(a) && usable(a, model))
  return rankAccounts(room, true, o.now)[0] ?? picked
}
