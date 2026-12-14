// Subscription capacity only. No API billing, purchases, reloads or reset redemption.
import type { CodexUsage, CodexUsageWindow } from './providers'
import type { UsageLimit } from './types'

export const CODEX_USAGE_FRESH_MS = 5 * 60_000
export const codexCapacityFailure = (why: string): boolean => /(?:hit|reached|exceeded).{0,35}(?:limit|quota)|(?:usage|weekly|session|rate)[ -]?limit|quota.{0,25}(?:exhaust|exceed)|insufficient.{0,15}(?:quota|credits)|credits?.{0,25}(?:depleted|exhausted)|(?:unauthori[sz]ed|not signed in|token expired)/i.test(why)

export type CodexCapacity = { state: 'plan' | 'credits' | 'unknown' | 'unavailable'; reason?: string }

const recent = (at: number | undefined, now: number) => at !== undefined && Number.isFinite(at) && at > 0 && at <= now && now - at < CODEX_USAGE_FRESH_MS
export const codexWindowExpired = (w: CodexUsageWindow, now: number): boolean => !!w.resetsAt && Date.parse(w.resetsAt) <= now
export const codexWindowKind = (w: CodexUsageWindow): 'session' | 'week' | 'other' =>
  w.windowMins === 300 ? 'session' : w.windowMins === 10080 ? 'week' : 'other'
export const codexWindowDisplayLabel = (w: CodexUsageWindow): string =>
  codexWindowKind(w) === 'session' ? 'Session' : codexWindowKind(w) === 'week' ? 'Week' : w.label

export function codexUsageNeedsRefresh(u: CodexUsage | undefined, now: number): boolean {
  return !u || !!u.stale || !recent(u.checkedAt ?? u.at, now) || u.windows.some((w) => codexWindowExpired(w, now))
}

// Credits the account already holds, that Codex itself says it can spend, from a reading under
// CODEX_USAGE_FRESH_MS old: they count as available once the plan's own allowance is used up (the owner,
// 2026-11-14, QQ-07). A "last known" figure never counts: the caller takes a fresh reading first
// (readCodexUsage honours this same age and its own retry spacing), and with none the account is unknown.
// Never a paid API key, a top-up or an unused reset.
//
// `use`: 'any' (every OpenAI job, as before) needs Codex to say outright that the spend control is not reached;
// 'owner' is the work the owner allowed on credits, QQloop reviews and generate_image pictures (TOOL-24, 2026-11-20).
// Codex sends spendControlReached as null ("not available") on a personal Plus/Pro plan, so 'owner' takes anything
// but true, with Evani.App's own guard (floor, and a daily limit only if the owner switched one on, shared/codexCreditGuard.ts) in its place. Either
// way the guard's stop (CodexUsage.creditGuard) means no credits.
export type CodexCreditUse = 'any' | 'owner'
export function codexCreditsSpendable(u: CodexUsage | undefined, now: number, use: CodexCreditUse = 'any'): boolean {
  if (!u || u.stale || !recent(u.checkedAt ?? u.at, now)) return false
  if (u.blocked && u.blockKind !== 'plan') return false
  if (u.creditGuard?.stop) return false
  const credits = u.credits
  const control = use === 'owner' ? u.spendControlReached !== true : u.spendControlReached === false
  return control && credits?.hasCredits === true && recent(credits.at, now) &&
    (credits.unlimited === true || (typeof credits.balance === 'number' && Number.isFinite(credits.balance) && credits.balance > 0))
}

// The one answer to "can this OpenAI account take work now": 'plan' (its allowance has room), 'credits' (the
// allowance is used up and spendable credits are confirmed by a fresh reading), 'unknown' (it needs a fresh
// reading) or 'unavailable'. Provider eligibility plus the existing account/work authorization are both required.
// allowCredits=false only where spending credits isn't wanted at all; it never changes plan bars. 'owner': a QQloop
// review or a picture, which the owner allowed on credits (codexCreditsSpendable).
export function codexCapacity(u: CodexUsage | undefined, now: number, allowCredits: boolean | 'owner' = true): CodexCapacity {
  if (u?.blocked && u.blockKind !== 'plan') return { state: 'unavailable', reason: u.blocked }
  if (u?.spendControlReached === true) return { state: 'unavailable', reason: 'Codex says this account has reached its spend control.' }
  if (!u || u.stale || !recent(u.checkedAt ?? u.at, now)) return { state: 'unknown', reason: u?.reason ?? 'Codex usage needs to be checked again.' }
  const creditCapacity = allowCredits !== false && codexCreditsSpendable(u, now, allowCredits === 'owner' ? 'owner' : 'any')
  const blocking = u.windows.find((w) => w.percent >= 100)
  const exhausted = u.blockKind === 'plan' || u.ordinaryUsageAllowed === false || !!blocking
  const used = `Codex ${blocking ? codexWindowDisplayLabel(blocking).toLowerCase() : 'plan'} allowance is used up`
  if (exhausted) return creditCapacity ? { state: 'credits' } : { state: 'unavailable', reason: u.creditGuard?.stop && u.credits?.hasCredits ? `${used}. ${u.creditGuard.stop}` : `${used} and spendable credits could not be confirmed.` }
  if (u.reason && u.ordinaryUsageAllowed !== true) return creditCapacity ? { state: 'credits' } : { state: 'unknown', reason: u.reason }
  if (u.ordinaryUsageAllowed === null) return creditCapacity ? { state: 'credits' } : { state: 'unknown', reason: 'Codex did not confirm permission for included usage.' }
  if (u.windows.some((w) => codexWindowExpired(w, now))) return creditCapacity ? { state: 'credits' } : { state: 'unknown', reason: 'Codex usage needs to be refreshed after its reset.' }
  if (u.ordinaryUsageAllowed === true || (u.windows.length > 0 && u.windows.every((w) => Number.isFinite(w.percent) && w.percent >= 0 && w.percent < 100))) return { state: 'plan' }
  return creditCapacity ? { state: 'credits' } : { state: 'unknown', reason: u.reason ?? 'Codex did not confirm available usage.' }
}

// When an OpenAI account that can't take work now (codexCapacity 'unavailable') is expected to have room again, in ms, or
// null when nothing says (3 Dec 2026, Evani.Dev columns 216-230: an Evani.commons start refused "Codex session allowance is
// used up. Today's credit limit is reached" waits until then, never asking again before it). Room comes back when every
// used-up window of its plan has reset; credits stopped only by Evani.App's own daily limit come back at the next local
// midnight, whichever is first. Read only: it spends nothing and never decides that the account may spend.
export function codexRoomAgainAt(u: CodexUsage | undefined, now: number): number | null {
  if (!u) return null
  const resets = u.windows.filter((w) => w.percent >= 100 && !!w.resetsAt).map((w) => Date.parse(w.resetsAt as string)).filter((t) => Number.isFinite(t) && t > now)
  const plan = resets.length ? Math.max(...resets) : null
  const daily = typeof u.creditGuard?.stop === 'string' && /^Today's credit limit/i.test(u.creditGuard.stop) ? nextLocalMidnight(now) : null
  const all = [plan, daily].filter((t): t is number => t !== null)
  return all.length ? Math.min(...all) : null
}
function nextLocalMidnight(now: number): number {
  const d = new Date(now)
  d.setHours(24, 0, 0, 0)
  return d.getTime()
}

// Keep the exact measured percent internally. One display rule in every Codex view.
export function codexPercentText(percent: number): string {
  if (!Number.isFinite(percent)) return 'Unknown'
  const used = Math.round(Math.max(0, Math.min(100, percent)))
  return `${100 - used}% left`
}

export function codexCreditsText(u: CodexUsage | undefined, now = Date.now()): string {
  const c = u?.credits
  const known = c?.unlimited === true ? 'Unlimited' : c?.balance !== undefined ? (c.balance === 0 ? '0' : c.balance > 0 && c.balance < 0.01 ? '<0.01' : c.balance.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })) : c?.hasCredits === false ? '0' : undefined
  if (!c || !known) return 'Credits unavailable'
  if (u?.stale || !recent(u?.checkedAt ?? u?.at, now) || !recent(c.at, now)) return `Credits: ${known} (last known; check again)`
  return `Credits: ${known}${u?.spendControlReached === true || c.hasCredits === false && ((c.balance ?? 0) > 0 || c.unlimited) ? ' (unavailable for use)' : c.hasCredits !== true && ((c.balance ?? 0) > 0 || c.unlimited) ? ' (availability unconfirmed)' : ''}`
}

// Notifications omit nullable metadata. Preserve it without renewing its timestamps.
// A full read replaces unknown fields too: a failed/missing balance cannot authorize forever.
export function mergeCodexUsage(previous: CodexUsage | undefined, next: CodexUsage): CodexUsage {
  if (previous && next.at < previous.at) return previous
  if (!next.partial || !previous) return next
  const windows = [...previous.windows]
  for (const w of next.windows) {
    const i = windows.findIndex((old) => old.windowMins === w.windowMins && old.label === w.label)
    if (i >= 0) windows[i] = w
    else windows.push(w)
  }
  windows.sort((a, b) => (a.windowMins ?? Infinity) - (b.windowMins ?? Infinity))
  return { ...previous, at: next.at, checkedAt: previous.checkedAt ?? previous.at, windows,
    ...(next.credits ? { credits: next.credits } : {}),
    ...(next.plan ? { plan: next.plan } : {}),
    // An observed refusal sticks until a full read, never cleared by sparse nulls.
    ...(next.blocked ? { blocked: next.blocked, blockKind: next.blockKind } : {}),
    ...(next.spendControlReached === true ? { spendControlReached: true } : {}) }
}

// Usable now: the plan's own allowance, or credits the account holds (codexCapacity).
export function codexUsable(u: CodexUsage | undefined, now: number): boolean {
  const s = codexCapacity(u, now).state
  return s === 'plan' || s === 'credits'
}

// A QQloop review or a picture (the owner's allowance, TOOL-24) runs on this account's credits now: its plan is used up.
export const codexOwnerOnCredits = (u: CodexUsage | undefined, now: number): boolean => codexCapacity(u, now, 'owner').state === 'credits'
// A usage pause (98% of a window) holds a review or picture on this account only while credits can't carry it.
export const codexOwnerPauseHolds = (paused: boolean, u: CodexUsage | undefined, now: number): boolean => paused && !codexCreditsSpendable(u, now, 'owner')

// The plain words added where the account is already named, so credits are never spent silently.
export const CODEX_CREDITS_WORDS = 'using its credits'

// The limits the usage pause (main/usagePauseControl.ts) reads for an OpenAI account; null: unknown, read again.
// An account whose plan allowance is used up but which holds spendable credits has nothing to pause for: to the
// pause its windows read 0% (the owner, 2026-11-14, QQ-07: the credits make it available). The plan bars shown
// to the owner are never changed by this.
export function codexPauseLimitsAt(usage: CodexUsage | undefined, now: number): UsageLimit[] | null {
  if (!usage) return null
  const state = codexCapacity(usage, now).state
  if (state === 'unknown') return null
  if (usage.blocked && usage.blockKind === 'hard') return [{ label: 'Session', percent: 100, resetsAt: '', checkedAt: usage.at }]
  const credits = state === 'credits'
  return usage.windows.flatMap((w) => {
    const label = w.windowMins === 300 ? 'Session' : w.windowMins === 10080 ? 'Week' : undefined
    return label ? [{ label, percent: credits ? 0 : w.percent, resetsAt: w.resetsAt || '', checkedAt: usage.at }] : []
  })
}
