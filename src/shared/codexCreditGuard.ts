// Evani.App's own spending guard on OpenAI credits (TOOL-24, the owner, 2026-11-20; optional since 3 Dec, TOOL-44).
//
// On a ChatGPT Plus/Pro sign-in, credits are one pool for Codex and pictures, spent by OpenAI itself once the plan's
// included 5-hour or weekly allowance is used up; there is no per-request switch, and auto top-up is the owner's own
// setting that Evani.App never touches. The owner allowed QQloop reviews and generate_image pictures to carry on on
// those credits. Two optional guards, each a switch and a typed figure, both off unless he switches them on: a balance
// floor (at or below it no credit is spent) and a daily limit (shared/dailyCreditLimits.ts; credits spent today,
// measured as the balance's real fall between readings). Off, neither stops anything and the card shows no guard line
// (see TOOL-44). A refusal by OpenAI itself while credits remain holds credits on that account for CREDIT_HOLD_MS (no retry
// loop). Pure: main/codexCreditGuard.ts keeps the figures and applies it.

import { creditNumber, dailyLimitLine, dailyLimitStop, type DailyCreditLimit } from './dailyCreditLimits'
export { creditNumber, creditsSpentToday, localDay, noteCreditBalance, type CreditSpendDay } from './dailyCreditLimits'

export interface CreditGuardSettings {
  on: boolean // the floor's switch: off (the default, also for settings saved before it existed) never stops anything
  floor: number // credits: while on, at or below this balance no credits are spent; kept while off for when it goes on
}

// 500 is the figure the switch starts with (his reserve on 20 Nov 2026); off by default since 3 Dec 2026.
export const CREDIT_GUARD_DEFAULTS: Readonly<CreditGuardSettings> = Object.freeze({ on: false, floor: 500 })
export const CREDIT_GUARD_MAX = 1_000_000
export const CREDIT_HOLD_MS = 60 * 60_000

const whole = (raw: unknown, fallback: number): number => {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.replace(/[\s,]/g, '')) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.min(CREDIT_GUARD_MAX, Math.round(n)) : fallback
}

// The saved floor, cleaned: on only when saved as true (a saved { floor } from before the switch is off, his figure
// kept); the figure a whole number from 0 up, anything else its default. An old dailyCeiling is ignored (it became
// the optional OpenAI daily limit, shared/dailyCreditLimits.ts migrateDailyCreditLimits).
export function creditGuardOf(raw: unknown): CreditGuardSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof CreditGuardSettings, unknown>>
  return { on: r.on === true, floor: whole(r.floor, CREDIT_GUARD_DEFAULTS.floor) }
}

const clock = (t: number): string => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

export interface CreditHold { until: number }

// Why Evani.App's guard stops credit use on this account now, in plain words for the card; undefined: it doesn't.
// daily: the owner's optional OpenAI daily limit; the floor only while settings.on. Off or absent, neither stops anything.
export function creditGuardStop(o: { settings: CreditGuardSettings; daily?: DailyCreditLimit; balance?: number; unlimited?: boolean; spentToday: number; outsideToday?: number; hold?: CreditHold; now: number }): string | undefined {
  if (o.hold && o.hold.until > o.now) return `OpenAI refused work on credits although credits are left, so Evani.App stopped using them until ${clock(o.hold.until)}.`
  const daily = o.daily ? dailyLimitStop('openai', o.daily, o.spentToday, o.outsideToday) : undefined
  if (daily) return daily
  if (o.settings.on && !o.unlimited && o.balance !== undefined && Number.isFinite(o.balance) && o.balance <= o.settings.floor) return `Credits are at ${creditNumber(o.balance)}, at or below your floor of ${creditNumber(o.settings.floor)}. Reviews and pictures wait for the plan to reset.`
  return undefined
}

// The guard as it stands for one account, attached to its usage reading (CodexUsage.creditGuard) by the main process.
export interface CodexCreditGuardView {
  floor?: number // set only while the owner's floor is switched on
  dailyCeiling?: number // set only while the owner's OpenAI daily limit is switched on
  spentToday: number
  outsideToday?: number // of spentToday, what was used outside Evani.App
  stop?: string // set: no credits are spent on this account now (shared/codexUsage.ts codexCreditsSpendable)
  active?: number // reviews or pictures running on credits now
}

// The card's one line about the guard: only the guards switched on, and today's use only with a daily limit on.
// Nothing on: no line (the owner, 3 Dec 2026).
export function creditGuardLine(g: CodexCreditGuardView | undefined): string | undefined {
  if (!g) return undefined
  const parts = [
    ...(g.floor !== undefined ? [`stops at ${creditNumber(g.floor)} left`] : []),
    ...(g.dailyCeiling !== undefined ? [dailyLimitLine({ on: true, limit: g.dailyCeiling }, g.spentToday)] : [])
  ]
  return parts.length ? `Credit guard: ${parts.join(' · ')}` : undefined
}

// What an activity record says when a review or picture ran on credits.
export const ON_CREDITS_NOTE = 'Ran on OpenAI credits (the plan’s allowance was used up).'
