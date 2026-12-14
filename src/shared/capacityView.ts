// The "AI Capacity" panel and the "AI Usage & Capacity" dashboard's one model (renderer
// components/capacity/*: the sidebar panel and the dashboard draw the same accounts from this).
// Pure: no DOM, no Electron. Presentation only: it never picks an account, never decides whether work
// may start and never changes what is fetched.
//
// The owner's rules for it (2026-11-12, his write-up and two mock-ups):
//   - Build each account from the limits it really reports, never from its plan's name: a plan gets
//     no hard-coded rows, and two accounts of one provider may have different limits.
//   - A five-hour row only where a five-hour window is reported; "No five-hour session limit" only
//     when its absence is confirmed (main/usage.ts marks such a Session `uncapped`).
//   - Missing is not unlimited, unsupported is not zero, a missing reset is not "never resets", an
//     unknown plan is not Pro. No green Available when eligibility is unknown or stale.
//   - The status comes from the existing eligibility rules (Claude: claudeCapacity, the function
//     placement uses; OpenAI: codexCapacity), never worked out afresh here. An account-wide limit that
//     is used up but doesn't block the account (the old 5-hour session) makes it "limited", never
//     "at limit".
//   - No percentage added up across accounts: counts per provider instead ("3 accounts · 2 available").
//   - Subscription usage, provider credits, Evani Cloud credits and AI reading costs stay apart.
//
// And since 2026-11-13 (his words: "the Fable weekly limit is reached ... but that doesn't mean there's
// nothing available, it can be used for Opus and it can be used for Sonnet too, so there should still be
// four available"):
//   - Only an account-wide limit (weekly, 5-hour session) changes an account's status. A model's own
//     limit that is used up (Fable weekly) leaves it "Available": the limit's row still says
//     "Fable weekly limit reached", and work for that model still skips the account (claudeAccountFit.ts).
//   - Every count on every surface (the sidebar strip, each provider's heading, the dashboard's tiles and
//     its "Account availability" card) comes from availabilityCounts below, and from nowhere else.
//   - And since 2026-11-15 (his report: "A bit confused as why our AI capacity is two slash four available"):
//     "Nearly used up" (past the bundle's 95% move line, pastMoveLine) is a warning on an available account,
//     never a status of its own: it counts as available and keeps its orange colour (statusTone). The status
//     has no threshold of its own; it is claudeCapacity / codexCapacity, the rules that hand out work.
//   - Unused limit resets (a one-off allowance that clears a used-up limit early) are shown per account
//     from what the provider reported (Claude: shared/usageReset.ts; OpenAI: the Codex usage answer's
//     reset credits), with "not known" when it didn't say. Display only: nothing here uses a reset.

import type { AccountInfo, AccountUsage, UsageLimit } from './types'
import type { AccountProvider, CodexUsage, ProviderAccountInfo } from './providers'
import type { UsagePauseView } from './usagePause'
import { aiAccounts } from './aiAccounts'
import { claudeCapacity } from './claudeUsage'
import { codexCapacity, codexCreditsText, codexUsageNeedsRefresh, codexWindowKind } from './codexUsage'
import { creditGuardLine } from './codexCreditGuard'
import { effectiveLimits, type EffectiveLimit } from './effectiveUsage'
import { isAccountSession, isAccountWeek, isModelLimit, isModelSession, limitModelName } from './usageRows'
import { accountShortLabel } from './workerAccount'
import { isClaudeKeyAccount } from './claudeKeys'
import { signInAlerts, signInWords, type SignInAlert } from './signInAlert'
import { pastMoveLine, SWITCH_AT } from './accountPolicy'
import { offersOf, resetDay, type ResetStatus } from './usageReset'

// ---- Limits ----

export type LimitKind = 'session' | 'weekly' | 'model-session' | 'model-weekly' | 'other'
/** How a limit's figure stands: read now; no figure; an old figure; or a reset already passed (the figure is out of date). */
export type LimitDataStatus = 'available' | 'unknown' | 'stale' | 'reset-passed'
export type BarLevel = 'normal' | 'warning' | 'critical' | 'exhausted' | 'unknown'

export interface CapacityLimit {
  key: string
  /** "5-hour session", "Weekly", "Fable weekly", "Fable 5-hour", or the provider's own name for anything else. */
  label: string
  kind: LimitKind
  model?: string
  /** Used, 0–100, when reported. Undefined: no figure (never read as 0 or unlimited). */
  percent?: number
  estimated?: boolean
  level: BarLevel
  /** "64% used", "~64% used", "No figure reported". */
  usedText: string
  /** Words at the high end, never colour alone: "Nearly exhausted", "Session limit reached". */
  alert?: string
  /** When it resets (ms), if the provider said. */
  resetsAt?: number
  /** "Resets in 2h 03m", "Reset time unknown", "Reset due, waiting for a new reading". */
  resetText: string
  /** The date and time for the tooltip: "Thu 13 Nov, 18:24". */
  resetTitle?: string
  status: LimitDataStatus
}

export const LEVEL_WARNING = 70
export const LEVEL_CRITICAL = 90

export function barLevel(percent: number | undefined): BarLevel {
  if (percent === undefined || !Number.isFinite(percent)) return 'unknown'
  if (percent >= 100) return 'exhausted'
  if (percent >= LEVEL_CRITICAL) return 'critical'
  if (percent >= LEVEL_WARNING) return 'warning'
  return 'normal'
}

/** "45m", "2h 03m", "4d 23h"; under a minute "under a minute". */
export function durationText(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60000))
  if (mins < 1) return 'under a minute'
  if (mins < 60) return `${mins}m`
  if (mins < 48 * 60) return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`
  return `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`
}

/** "Thu 13 Nov, 18:24" in local time. */
export function absoluteText(ms: number): string {
  const d = new Date(ms)
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  return `${day}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "just now", "3 minutes ago", "2 hours ago", "yesterday". */
export function agoText(at: number, now: number): string {
  const mins = Math.floor(Math.max(0, now - at) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

function kindOf(l: UsageLimit, provider: AccountProvider): LimitKind {
  if (provider === 'claude') {
    if (isAccountSession(l)) return 'session'
    if (isModelSession(l)) return 'model-session'
    if (isModelLimit(l)) return 'model-weekly'
    if (isAccountWeek(l)) return 'weekly'
    return 'other'
  }
  return l.label === 'Session' ? 'session' : l.label === 'Week' ? 'weekly' : 'other'
}

function labelOf(l: UsageLimit, kind: LimitKind): string {
  const model = kind === 'model-session' || kind === 'model-weekly' ? limitModelName(l) ?? l.model ?? 'Model' : ''
  if (kind === 'session') return '5-hour session'
  if (kind === 'weekly') return 'Weekly'
  if (kind === 'model-session') return `${model} 5-hour`
  if (kind === 'model-weekly') return `${model} weekly`
  return l.label.trim() || 'Usage limit'
}

function alertOf(level: BarLevel, kind: LimitKind, label: string, weeklyLimited?: boolean): string | undefined {
  if (level === 'critical') return 'Nearly exhausted'
  if (level !== 'exhausted') return undefined
  if (weeklyLimited) return 'Weekly limit reached'
  if (kind === 'session') return 'Session limit reached'
  if (kind === 'weekly') return 'Weekly limit reached'
  return `${label} limit reached`
}

const ORDER: Record<LimitKind, number> = { session: 0, weekly: 1, 'model-session': 2, 'model-weekly': 3, other: 4 }

export function capacityLimit(l: UsageLimit & Partial<EffectiveLimit>, provider: AccountProvider, now: number, staleAccount: boolean): CapacityLimit {
  const kind = kindOf(l, provider)
  const label = labelOf(l, kind)
  const known = typeof l.percent === 'number' && Number.isFinite(l.percent)
  const percent = known ? Math.max(0, Math.min(100, l.percent)) : undefined
  const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  const resetKnown = Number.isFinite(reset)
  const passed = resetKnown && reset <= now
  const status: LimitDataStatus = !known ? 'unknown' : passed ? 'reset-passed' : staleAccount ? 'stale' : 'available'
  // A reset already passed: the figure is from before it, so no level, no alarm words.
  const level = passed ? 'unknown' : barLevel(percent)
  const usedText = !known ? 'No figure reported' : `${l.estimated ? '~' : ''}${Math.round(percent!)}% used`
  const resetText = !resetKnown ? 'Reset time unknown' : passed ? 'Reset due, waiting for a new reading' : `Resets in ${durationText(reset - now)}`
  return {
    key: `${provider}:${l.label}|${l.model ?? ''}`,
    label,
    kind,
    ...(l.model ? { model: l.model } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(l.estimated ? { estimated: true } : {}),
    level,
    usedText,
    ...(alertOf(level, kind, label, l.weeklyLimited) ? { alert: alertOf(level, kind, label, l.weeklyLimited) } : {}),
    ...(resetKnown ? { resetsAt: reset, resetTitle: absoluteText(reset) } : {}),
    resetText,
    status
  }
}

// ---- Accounts ----

/** From the existing eligibility rules (see the top). 'pay-per-use': an API key, never a plan allowance. */
export type AccountStatus = 'available' | 'limited' | 'at-limit' | 'unknown' | 'offline' | 'pay-per-use'

export interface CapacityAccount {
  id: string
  provider: AccountProvider
  label: string
  /** "C1"-style number badge: the account's short label. */
  short: string
  email?: string
  /** As the provider reports it ("Max", "Pro", "Plus", "Ultra"); "Plan unknown" when it doesn't. */
  plan: string
  /** The plan came from the provider's own reading (not unknown, not a generic sign-in name). */
  planReported: boolean
  limits: CapacityLimit[]
  /** Confirmed: the last full reading had no five-hour window. */
  noSessionLimit: boolean
  status: AccountStatus
  /** The badge's words: "Available", "At limit", "Session limit reached", "Needs a fresh reading", "Signed out"… */
  statusText: string
  /** Why, in plain words, for the tooltip. */
  statusReason?: string
  /** Available, but past the bundle's move line (SWITCH_AT): "Nearly used up", an orange warning only. It still
   *  counts as available and still takes work; new work just goes first to accounts with more room. */
  nearlyUsedUp?: boolean
  /** Set when work is running on it now: "Handling your active work", "2 jobs running". */
  inUse?: string
  /** Provider credits (never a percentage), e.g. "Credits: 11,139.76". */
  credits?: string
  /** OpenAI: what the credits are doing, in plain words ("The plan is used up: reviews and pictures carry on…"), or why
   *  Evani.App's own guard stopped them (creditStopped). Shown on the card, not only in a tooltip (TOOL-24). */
  creditNote?: string
  creditStopped?: boolean
  /** OpenAI: Evani.App's own credit guard, one line, only while a floor or daily limit is on: "Credit guard: stops at 500 left · Daily limit 1,000 · 120 used today". */
  creditGuard?: string
  /** No bars and why ("Usage not available: not signed in"). */
  note?: string
  /** Its unused one-off limit resets, as the provider reported them. Absent on a pay-per-use key (no plan limits to reset). */
  resets?: UnusedResets
  signIn?: SignInAlert
  /** When the figures were read (ms), when known. */
  checkedAt?: number
  /** The figures are old: "Updated 25 minutes ago" is shown. */
  stale: boolean
}

export const STATUS_ORDER: Record<AccountStatus, number> = { available: 0, limited: 1, 'at-limit': 2, unknown: 3, 'pay-per-use': 4, offline: 5 }
/** Shown "Updated N minutes ago" when older than this, even if not marked stale. */
export const OLD_READING_MS = 10 * 60_000

const CLAUDE_PLANS: Record<string, string> = { pro: 'Pro', max: 'Max', ultra: 'Ultra', team: 'Team', enterprise: 'Enterprise', free: 'Free' }
const first = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const capital = (s: string) => s.replace(/(^|[\s_-])([a-z])/g, (_m, sep, c) => `${sep === '_' || sep === '-' ? ' ' : sep}${c.toUpperCase()}`)

// The plan as Claude Code reports it: subscriptionType ("max") with its planTier ("max_20x" -> "Max 20x", Claude Code's own
// name for it). 2026-11-20: the owner's three accounts all report subscriptionType "max" and planTier "max_20x"; the card
// said only "Max". A plan or tier this list doesn't know is shown as reported ("ultra_pro" -> "Ultra Pro"), never as Max.
export function claudePlanName(plan: string | undefined, tier?: string): { plan: string; reported: boolean } {
  const p = (plan ?? '').trim()
  const t = (tier ?? '').trim().toLowerCase()
  if (!p && !t) return { plan: 'Plan unknown', reported: false }
  const x = /^(?:default_claude_)?([a-z]+)_(\d+)x$/.exec(t) // "max_20x", "default_claude_max_5x"
  if (x && (!p || x[1] === p.toLowerCase())) return { plan: `${CLAUDE_PLANS[x[1]] ?? capital(x[1])} ${x[2]}x`, reported: true }
  if (!p) return { plan: CLAUDE_PLANS[t] ?? capital(t), reported: true }
  return { plan: CLAUDE_PLANS[p.toLowerCase()] ?? capital(p), reported: true }
}

/** Codex: the plan from the usage reading ("ChatGPT Plus" -> "Plus"); the sign-in's generic "ChatGPT" is not a plan. */
export function openaiPlanName(a: Pick<ProviderAccountInfo, 'plan' | 'usage' | 'method'>): { plan: string; reported: boolean } {
  if (a.method !== 'subscription') return { plan: 'API key', reported: true }
  const read = a.usage?.plan?.trim()
  if (read) return { plan: read.replace(/^ChatGPT\s+/i, '') || read, reported: true }
  return { plan: 'Plan unknown', reported: false }
}

/** A limit that belongs to one model (its own week or 5-hour window), not to the whole account. */
export const isModelScoped = (l: Pick<CapacityLimit, 'kind'>): boolean => l.kind === 'model-session' || l.kind === 'model-weekly'

/** The account-wide limit that is used up, if any: the only kind that changes an account's status. */
function limitedBy(limits: CapacityLimit[]): CapacityLimit | undefined {
  return limits.find((l) => l.level === 'exhausted' && !isModelScoped(l))
}

/** A model's own limit that is used up: said on its row and in the badge's tooltip, never in the status. */
function modelLimitedBy(limits: CapacityLimit[]): CapacityLimit | undefined {
  return limits.find((l) => l.level === 'exhausted' && isModelScoped(l))
}
const modelWaits = (l: CapacityLimit): string => `Only ${l.label.replace(/ (weekly|5-hour)$/, '')} waits for its limit to reset; other models still have room.`

// ---- Unused limit resets ----

/** An account's unused one-off limit resets, as its provider reported them. Never estimated or inferred. */
export interface UnusedResets {
  /** How many are left to use. Undefined: the provider didn't say ("not known"), which is not zero. */
  count?: number
  /** The card's one line: "Unused resets: 2 · use by 22 Nov", "Unused resets: none", "Unused resets: not known". */
  text: string
  /** The tooltip: what they are, where the figure came from, and that Evani.App never uses one. */
  title: string
}

export const RESETS_LABEL = 'Unused resets'
export const RESETS_NOT_KNOWN = `${RESETS_LABEL}: not known`
const RESETS_SHOWN_ONLY = 'Evani.App only shows this: it never uses a reset.'
const resetsUnknown = (why: string): UnusedResets => ({ text: RESETS_NOT_KNOWN, title: `${why} ${RESETS_SHOWN_ONLY}` })

/** Claude: the reset offers in the plan usage answer (shared/usageReset.ts), each with how many are left. */
export function claudeResets(status: ResetStatus | null | undefined, now: number): UnusedResets {
  if (!status) return resetsUnknown('Claude didn’t report this account’s resets on its last reading.')
  // An offer whose use-by time has passed since the reading is no longer one.
  const offers = offersOf(status).filter((o) => !o.useBy || !(Date.parse(o.useBy) <= now))
  const count = offers.reduce((n, o) => n + o.resetsLeft, 0)
  if (!count) return { count: 0, text: `${RESETS_LABEL}: none`, title: `Claude reports no unused reset on this account. ${RESETS_SHOWN_ONLY}` }
  const ends = offers.map((o) => (o.useBy ? Date.parse(o.useBy) : NaN)).filter(Number.isFinite).sort((a, b) => a - b)
  const kinds = (['full', 'session'] as const)
    .map((kind) => ({ kind, n: offers.filter((o) => o.kind === kind).reduce((n, o) => n + o.resetsLeft, 0) }))
    .filter((k) => k.n > 0)
    .map((k) => `${k.n} ${k.kind === 'full' ? 'full' : 'five-hour'} reset${k.n === 1 ? '' : 's'}`)
  return {
    count,
    text: `${RESETS_LABEL}: ${count}${ends.length ? ` · use by ${resetDay(new Date(ends[0]).toISOString(), now)}` : ''}`,
    title: `As Claude reports it: ${kinds.join(' and ')}${ends.length ? `, the first to use by ${absoluteText(ends[0])}` : ''}. A full reset clears the weekly limit, a five-hour reset only the session. ${RESETS_SHOWN_ONLY}`
  }
}

/** OpenAI: the reset credits the Codex usage answer counts (main/codexAppServerCore.ts parseCodexRateLimits). */
export function codexResets(u: Pick<CodexUsage, 'resetCredits'> | undefined, stale: boolean): UnusedResets {
  const n = u?.resetCredits?.available
  if (n === undefined) return resetsUnknown('Codex didn’t report this account’s resets on its last reading.')
  return {
    count: n,
    text: `${RESETS_LABEL}: ${n || 'none'}${stale ? ' (last known)' : ''}`,
    title: `As Codex reports it: ${n === 0 ? 'no unused reset' : `${n} unused reset${n === 1 ? '' : 's'}`} for this account’s usage limits${stale ? ', on its last reading' : ''}. ${RESETS_SHOWN_ONLY}`
  }
}

function claudeAccount(account: AccountInfo, usage: AccountUsage | undefined, pause: UsagePauseView | undefined, now: number): CapacityAccount {
  const base = { id: account.id, provider: 'claude' as const, label: account.label, short: accountShortLabel(account.label), ...(account.email ? { email: account.email } : {}) }
  const lost = signInAlerts([account])[0]
  if (isClaudeKeyAccount(account) || usage?.paidKey) {
    return { ...base, plan: 'API key', planReported: true, limits: [], noSessionLimit: false, status: account.status === 'signed-out' ? 'offline' : 'pay-per-use',
      statusText: account.status === 'signed-out' ? 'Key not accepted' : 'Pay per use', statusReason: 'An API key is paid per use: it has no plan limits and is used only when you pick it.', note: 'Pay per use (API key): no plan limits', stale: false }
  }
  const { plan, reported } = claudePlanName(account.plan, account.planTier)
  const staleAccount = !!lost || !!usage?.stale
  const raw = usage?.limits ?? []
  const noSessionLimit = raw.some((l) => isAccountSession(l) && l.uncapped)
  const limits = effectiveLimits(raw.filter((l) => !(isAccountSession(l) && l.uncapped)), now)
    .map((l, i) => ({ l: capacityLimit(l, 'claude', now, staleAccount), i }))
    .sort((a, b) => ORDER[a.l.kind] - ORDER[b.l.kind] || a.i - b.i)
    .map(({ l }) => l)
  const checkedAt = usage?.checkedAt ?? usage?.claudeUsage?.at
  let status: AccountStatus
  let statusText: string
  let statusReason: string | undefined
  let nearlyUsedUp = false
  if (lost) {
    status = 'offline'
    statusText = first(signInWords(lost.kind))
    statusReason = 'Its figures are the last ones read before the sign-in went.'
  } else if (account.status === 'signed-out') {
    status = 'offline'
    statusText = 'Signed out'
  } else {
    const cap = claudeCapacity(usage?.claudeUsage, undefined, now)
    const hit = limitedBy(limits)
    if (cap.state === 'unavailable') {
      status = 'at-limit'
      statusText = hit?.alert ?? 'At limit'
      statusReason = cap.reason ? `The ${cap.reason}.` : undefined
    } else if (cap.state === 'unknown') {
      status = 'unknown'
      statusText = usage ? 'Needs a fresh reading' : 'Reading usage…'
      statusReason = 'Its usage hasn’t been read recently enough to say it has room.'
    } else if (usage?.stale) {
      // The account checks may still count an older reading, but no fresh one came lately: no green badge.
      status = 'unknown'
      statusText = 'Needs a fresh reading'
      statusReason = 'Its last reading showed room, but no fresh reading came lately.'
    } else if (pause && pause.phase !== 'resuming') {
      status = 'limited'
      statusText = 'Paused until reset'
      statusReason = 'Work on this account is paused near its limit until it resets.'
    } else if (hit) {
      // An account-wide limit used up that doesn't stop the account (the old 5-hour session).
      status = 'limited'
      statusText = hit.alert ?? 'Limit reached'
      statusReason = 'This limit is used up; the account’s others still have room.'
    } else {
      // Available: claudeCapacity, the same rule placement, routing and account moves use, says it can take
      // work. A model's own limit used up (Fable weekly) is not the account's: it stays Available for every
      // other model. Its row keeps "Fable weekly limit reached"; the badge's tooltip says who waits.
      // Past the move line (95%) is a warning only (2026-11-15, owner's report "two slash four available"):
      // the account still counts and still takes work; the move rule only sends new work elsewhere first.
      status = 'available'
      nearlyUsedUp = pastMoveLine(cap.left === undefined ? undefined : 100 - cap.left)
      statusText = nearlyUsedUp ? 'Nearly used up' : 'Available'
      const model = modelLimitedBy(limits)
      const reasons = [
        nearlyUsedUp ? `Over ${SWITCH_AT}% used: it still takes work, but new work goes first to accounts with more room.` : '',
        model ? modelWaits(model) : ''
      ].filter(Boolean)
      if (reasons.length) statusReason = reasons.join(' ')
    }
  }
  const resets = lost || account.status === 'signed-out'
    ? resetsUnknown('This account isn’t signed in, so its resets can’t be read.')
    : claudeResets(usage?.reset, now)
  let note: string | undefined
  if (!limits.length && !noSessionLimit) {
    if (account.status === 'signed-out') note = 'Usage not available: not signed in'
    else if (usage?.error) note = `Usage not available: ${usage.error.replace(/[.\s]+$/, '')}`
    else note = usage ? 'Usage not available: no reading yet' : 'Reading usage…'
  }
  return {
    ...base,
    plan,
    planReported: reported,
    limits,
    noSessionLimit,
    status,
    statusText,
    ...(statusReason ? { statusReason } : {}),
    ...(nearlyUsedUp ? { nearlyUsedUp } : {}),
    ...(note ? { note } : {}),
    resets,
    ...(lost ? { signIn: lost } : {}),
    ...(checkedAt ? { checkedAt } : {}),
    stale: staleAccount || (checkedAt !== undefined && now - checkedAt > OLD_READING_MS)
  }
}

function openaiAccount(a: ProviderAccountInfo, now: number): CapacityAccount {
  const base = { id: a.id, provider: a.provider, label: a.label, short: accountShortLabel(a.label) }
  const { plan, reported } = openaiPlanName(a)
  const lost = signInAlerts([], [a])[0]
  if (a.method !== 'subscription') {
    const ok = a.status === 'connected'
    return { ...base, plan, planReported: reported, limits: [], noSessionLimit: false, status: ok ? 'pay-per-use' : 'offline', statusText: ok ? 'Pay per use' : 'Key not accepted', note: 'Pay per use (API key): no plan limits', stale: false }
  }
  const staleAccount = !!lost || codexUsageNeedsRefresh(a.usage, now)
  // Evani.App's own credit guard stopped credits here while the plan is used up (it matters only then).
  const guardStopped = !!a.usage?.creditGuard?.stop && !!a.usage.credits?.hasCredits && codexCapacity(a.usage, now).state === 'unavailable' && codexCapacity(a.usage, now, 'owner').state !== 'credits'
  const windows = a.usage?.windows ?? []
  const limits = windows
    .map((w) => capacityLimit({ label: codexWindowKind(w) === 'session' ? 'Session' : codexWindowKind(w) === 'week' ? 'Week' : w.label, percent: w.percent, resetsAt: w.resetsAt ?? '' }, a.provider, now, staleAccount))
    .sort((x, y) => ORDER[x.kind] - ORDER[y.kind])
  let status: AccountStatus
  let statusText: string
  let statusReason: string | undefined
  if (lost) {
    status = 'offline'
    statusText = first(signInWords(lost.kind))
  } else if (a.status === 'signed-out' || a.status === 'bad-key') {
    status = 'offline'
    statusText = 'Signed out'
  } else {
    const cap = codexCapacity(a.usage, now)
    // Reviews and pictures may carry on on the credits (the owner, 2026-11-20, TOOL-24), under Evani.App's own guard.
    const owner = codexCapacity(a.usage, now, 'owner')
    const hit = limitedBy(limits)
    if (cap.state === 'unavailable' && owner.state === 'credits') {
      status = 'limited'
      statusText = a.usage?.creditGuard?.active ? 'On credits' : 'Plan used up'
      statusReason = 'The plan’s allowance is used up. Reviews and pictures carry on on credits; other work waits for the reset.'
    } else if (cap.state === 'unavailable') {
      status = 'at-limit'
      statusText = guardStopped ? 'Credits stopped' : hit?.alert ?? 'At limit'
      statusReason = cap.reason
    } else if (cap.state === 'unknown') {
      status = 'unknown'
      statusText = a.usage ? 'Needs a fresh reading' : 'Reading usage…'
      statusReason = cap.reason
    } else if (cap.state === 'credits') {
      status = 'limited'
      statusText = a.usage?.creditGuard?.active ? 'On credits' : 'Using credits'
      statusReason = 'The plan’s allowance is used up; Codex says credits can carry on.'
    } else if (hit) {
      status = 'limited'
      statusText = hit.alert ?? 'Limit reached'
    } else {
      status = 'available'
      statusText = 'Available'
    }
  }
  const checkedAt = a.usage?.checkedAt ?? a.usage?.at
  const credits = a.usage?.credits ? codexCreditsText(a.usage, now) : undefined
  const creditNote = lost || a.status === 'signed-out' || a.status === 'bad-key' ? undefined
    : guardStopped ? a.usage!.creditGuard!.stop
    : status === 'limited' && codexCapacity(a.usage, now, 'owner').state === 'credits' ? (a.usage?.creditGuard?.active ? 'On credits now: a review or picture is running on credits.' : 'The plan is used up: reviews and pictures carry on on credits; other work waits for the reset.')
    : undefined
  const creditGuard = a.usage?.credits ? creditGuardLine(a.usage.creditGuard) : undefined
  const note = limits.length ? undefined : a.status === 'signed-out' ? 'Usage not available: not signed in' : `Usage not available: ${(a.usage?.reason ?? 'no reading yet').replace(/[.\s]+$/, '')}`
  const resets = status === 'offline'
    ? resetsUnknown('This account isn’t signed in, so its resets can’t be read.')
    : codexResets(a.usage, staleAccount)
  return {
    ...base,
    plan,
    planReported: reported,
    limits,
    noSessionLimit: false,
    status,
    statusText,
    ...(statusReason ? { statusReason } : {}),
    ...(credits ? { credits } : {}),
    ...(creditNote ? { creditNote } : {}),
    ...(guardStopped && creditNote ? { creditStopped: true } : {}),
    ...(creditGuard ? { creditGuard } : {}),
    ...(note ? { note } : {}),
    resets,
    ...(lost ? { signIn: lost } : {}),
    ...(checkedAt ? { checkedAt } : {}),
    stale: staleAccount
  }
}

// ---- What is running where (the "in use" mark) ----

export interface InUseInput {
  /** Projects with their accounts: the Claude account they run on, and an OpenAI account their workers run on. */
  projects: readonly { id: string; accountId?: string; workerAccount?: string }[]
  /** Projects whose work is running now. */
  running: ReadonlySet<string> | readonly string[]
  /** Accounts with agents running now, from the usage forecast (account id -> how many). */
  agents?: Readonly<Record<string, number>>
}

/** account id -> the words for its in-use line. Only accounts with something running; none invented. */
export function inUseMap(input: InUseInput | undefined, claudeIds: readonly string[]): Record<string, string> {
  if (!input) return {}
  const running = new Set(input.running)
  const projects: Record<string, number> = {}
  for (const p of input.projects) {
    if (!running.has(p.id)) continue
    // A project's chat runs on its Claude account (unset: Account 1); its workers may run on an OpenAI account.
    const claude = p.accountId && claudeIds.includes(p.accountId) ? p.accountId : claudeIds.includes('default') && !p.accountId ? 'default' : undefined
    if (claude) projects[claude] = (projects[claude] ?? 0) + 1
    if (p.workerAccount) projects[p.workerAccount] = (projects[p.workerAccount] ?? 0) + 1
  }
  const out: Record<string, string> = {}
  for (const [id, n] of Object.entries(projects)) out[id] = n === 1 ? 'Handling your active work' : `Handling work for ${n} projects`
  for (const [id, n] of Object.entries(input.agents ?? {})) if (n > 0 && !out[id]) out[id] = `${n} agent${n === 1 ? '' : 's'} running on it`
  return out
}

// ---- The whole picture ----

export interface CapacityInputs {
  claude: readonly AccountInfo[]
  usage: readonly AccountUsage[] | null | undefined
  openai: readonly ProviderAccountInfo[]
  pauses?: readonly UsagePauseView[]
  inUse?: InUseInput
  now: number
}

// ---- The counts: one function for every surface ----

/** How many accounts stand where. Made only by availabilityCounts, for all the accounts or one provider's. */
export interface AvailabilityCounts {
  /** Every account counted, pay-per-use keys included. */
  accounts: number
  /** Plan accounts (all but pay-per-use keys): the "4" in "3/4 available". */
  total: number
  /** Available: no account-wide limit used up, nothing paused. A model's own used-up limit doesn't count, nor does
   *  "Nearly used up" (past the 95% move line: an orange warning, still available). */
  available: number
  /** Usable but limited: an account-wide limit used up that doesn't stop it (the 5-hour session), paused, or running on credits. */
  limited: number
  atLimit: number
  unknown: number
  offline: number
  payPerUse: number
}

/**
 * The one place accounts are counted by status: the sidebar strip, each provider's heading, the
 * dashboard's "Accounts available" and "Accounts at limit" tiles and its "Account availability" card
 * all show these numbers (tests/capacityView.test.mjs holds them to it).
 */
export function availabilityCounts(accounts: readonly Pick<CapacityAccount, 'status'>[]): AvailabilityCounts {
  const n = (s: AccountStatus) => accounts.filter((a) => a.status === s).length
  const payPerUse = n('pay-per-use')
  return { accounts: accounts.length, total: accounts.length - payPerUse, available: n('available'), limited: n('limited'), atLimit: n('at-limit'), unknown: n('unknown'), offline: n('offline'), payPerUse }
}

/** "3/4 available"; "No accounts" when there is no plan account. */
export const availableText = (c: Pick<AvailabilityCounts, 'available' | 'total'>): string => (c.total ? `${c.available}/${c.total} available` : 'No accounts')

/** "3/4 available · 1 limited · 1 at limit · 1 unknown": the count with everything that isn't available named. */
export function availabilityLine(c: AvailabilityCounts): string {
  const parts = [availableText(c)]
  if (c.limited) parts.push(`${c.limited} limited`)
  if (c.atLimit) parts.push(`${c.atLimit} at limit`)
  if (c.unknown) parts.push(`${c.unknown} unknown`)
  if (c.offline) parts.push(`${c.offline} signed out`)
  return parts.join(' · ')
}

export interface ProviderSummary {
  provider: AccountProvider
  name: string
  accounts: CapacityAccount[]
  /** This provider's accounts, counted by availabilityCounts. The numbers below are these. */
  counts: AvailabilityCounts
  /** Every account of the provider, pay-per-use keys included. */
  total: number
  available: number
  limited: number
  atLimit: number
  unknown: number
  offline: number
  /** "3 accounts · 2 available · 1 at limit" — counts, never a percentage across accounts. */
  line: string
}

export interface UpcomingReset {
  at: number
  accountId: string
  accountLabel: string
  provider: AccountProvider
  /** "5-hour session", "weekly & Fable weekly". */
  what: string
  inText: string
  title: string
  /** It brings back capacity that is used up or nearly so now. */
  matters: boolean
}

export interface CapacityView {
  providers: ProviderSummary[]
  accounts: CapacityAccount[]
  /** All the accounts, counted by availabilityCounts. total, available, limited and atLimit below are these. */
  counts: AvailabilityCounts
  total: number
  /** Accounts that are available: no account-wide limit they report used up (nearly used up still counts). */
  available: number
  /** Usable but limited: an account-wide limit used up that doesn't stop it, or paused, or running on credits. */
  limited: number
  atLimit: number
  /** "3 of 4 accounts available" */
  headline: string
  nextReset?: UpcomingReset
  resets: UpcomingReset[]
  inUse: CapacityAccount[]
  /** The newest reading's time (ms), for "Updated just now". */
  updatedAt?: number
}

export const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', openai: 'OpenAI' }
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function summaryLine(s: Omit<ProviderSummary, 'line'>): string {
  const parts = [plural(s.total, 'account')]
  if (s.available) parts.push(`${s.available} available`)
  if (s.limited) parts.push(`${s.limited} limited`)
  if (s.atLimit) parts.push(`${s.atLimit} at limit`)
  if (s.unknown) parts.push(`${s.unknown} unknown`)
  if (s.offline) parts.push(`${s.offline} signed out`)
  return parts.join(' · ')
}

/** Is it usable now: available or limited (a limited account still has room for some work). */
export const hasRoom = (a: Pick<CapacityAccount, 'status'>): boolean => a.status === 'available' || a.status === 'limited'

export function capacityView(input: CapacityInputs): CapacityView {
  const { now } = input
  const entries = aiAccounts(input.claude, input.openai)
  const inUse = inUseMap(input.inUse, input.claude.map((a) => a.id))
  const pauseOf = (id: string) => input.pauses?.find((p) => p.account === id)
  const built = entries.map((e, i) => {
    const a = e.provider === 'claude'
      ? claudeAccount(e.account, input.usage?.find((u) => u.accountId === e.id), pauseOf(e.id), now)
      : openaiAccount(e.account, now)
    if (inUse[a.id] && a.status !== 'offline') a.inUse = inUse[a.id]
    return { a, i }
  })
  // In use first, then available, limited, at limit, unknown, pay per use, signed out; otherwise as listed in Settings.
  const accounts = built
    .sort((x, y) => Number(!!y.a.inUse) - Number(!!x.a.inUse) || STATUS_ORDER[x.a.status] - STATUS_ORDER[y.a.status] || x.i - y.i)
    .map(({ a }) => a)

  const providers: ProviderSummary[] = [...new Set(entries.map((e) => e.provider))].map((provider) => {
    const mine = accounts.filter((a) => a.provider === provider)
    const counts = availabilityCounts(mine)
    const s = { provider, name: PROVIDER_NAMES[provider] ?? provider, accounts: mine, counts, total: counts.accounts, available: counts.available, limited: counts.limited, atLimit: counts.atLimit, unknown: counts.unknown, offline: counts.offline }
    return { ...s, line: summaryLine(s) }
  })

  // Every future reset, soonest first; one line per account and time ("weekly & Fable weekly").
  const byKey = new Map<string, UpcomingReset>()
  for (const a of accounts) {
    for (const l of a.limits) {
      if (l.resetsAt === undefined || l.resetsAt <= now) continue
      const key = `${a.id}|${Math.round(l.resetsAt / 60000)}`
      // It brings capacity back: the limit is used up or nearly so.
      const matters = l.level === 'exhausted' || l.level === 'critical'
      const have = byKey.get(key)
      const what = l.kind === 'weekly' ? 'weekly' : l.label
      if (have) {
        have.what = `${have.what} & ${what}`
        have.matters = have.matters || matters
      } else {
        byKey.set(key, { at: l.resetsAt, accountId: a.id, accountLabel: a.label, provider: a.provider, what, inText: durationText(l.resetsAt - now), title: absoluteText(l.resetsAt), matters })
      }
    }
  }
  const resets = [...byKey.values()].sort((x, y) => x.at - y.at)
  const nextReset = resets.find((r) => r.matters) ?? resets[0]
  const counts = availabilityCounts(accounts)
  const times = accounts.map((a) => a.checkedAt).filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
  return {
    providers,
    accounts,
    counts,
    total: counts.total,
    available: counts.available,
    limited: counts.limited,
    atLimit: counts.atLimit,
    headline: counts.total ? `${counts.available} of ${plural(counts.total, 'account')} available` : 'No AI accounts connected',
    ...(nextReset ? { nextReset } : {}),
    resets,
    inUse: accounts.filter((a) => !!a.inUse),
    ...(times.length ? { updatedAt: Math.max(...times) } : {})
  }
}

/** The status badge's tone, for one style everywhere (never colour alone: the words are always there). */
export function statusTone(a: Pick<CapacityAccount, 'status' | 'inUse' | 'nearlyUsedUp'>): 'good' | 'warn' | 'bad' | 'muted' {
  // Nearly used up: counted as available, but its chip and badge keep the orange warning colour.
  if (a.status === 'available') return a.nearlyUsedUp ? 'warn' : 'good'
  if (a.status === 'limited') return 'warn'
  if (a.status === 'at-limit') return 'bad'
  return 'muted'
}
