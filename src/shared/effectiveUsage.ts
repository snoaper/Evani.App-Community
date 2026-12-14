// The limit state an account is really in, worked out from the raw windows.
// When the account-wide weekly window is used up (100%), the 5-hour session is
// used up too, whatever it reads, and the only reset that matters is the
// weekly one. The raw readings are never changed: this is computed for display
// (usage panel, folded header) and for account picking, and goes back to the
// raw values by itself once the weekly window is below 100% (or has reset).
// Pure: no DOM, no Electron.

import type { UsageLimit } from './types'

export type EffectiveLimit = UsageLimit & {
  /** The Session row shows 100% because the weekly limit is used up (resetsAt is then the weekly reset). */
  weeklyLimited?: boolean
}

export const WEEKLY_LIMIT_NOTE = 'Weekly limit reached'

const isAccountWide = (l: UsageLimit) => !l.model && !/^Week\s*[·:(]/.test(l.label)

/** The account-wide weekly window that is used up and has not reset yet, or undefined. */
export function usedUpWeek(limits: readonly UsageLimit[] | null | undefined, now = Date.now()): UsageLimit | undefined {
  return (limits ?? []).find((l) => {
    if (l.label !== 'Week' || !isAccountWide(l)) return false
    if (!Number.isFinite(l.percent) || l.percent < 100) return false
    const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
    return !(Number.isFinite(reset) && reset <= now) // already reset: the reading is out of date
  })
}

/** The same limits with the effective Session: 100% used until the weekly reset when the week is used up. Other rows untouched. */
export function effectiveLimits<T extends UsageLimit>(limits: readonly T[], now = Date.now()): Array<T | (T & EffectiveLimit)> {
  const week = usedUpWeek(limits, now)
  if (!week) return [...limits]
  return limits.map((l) =>
    l.label === 'Session' && !l.model
      ? { ...l, percent: 100, resetsAt: week.resetsAt || l.resetsAt, estimated: week.estimated, weeklyLimited: true }
      : l
  )
}

/** The effective Session percent used (0-100), or null when there is no Session reading and no used-up week. */
export function effectiveSessionPercent(limits: readonly UsageLimit[] | null | undefined, now = Date.now()): number | null {
  if (usedUpWeek(limits, now)) return 100
  const s = (limits ?? []).find((l) => l.label === 'Session' && !l.model)
  // No 5-hour window reported (main/usage.ts marks the Session uncapped): the week is the limit that counts.
  const w = s?.uncapped ? (limits ?? []).find((l) => l.label === 'Week' && isAccountWide(l)) : undefined
  if (w) return Number.isFinite(w.percent) ? w.percent : null
  return s && Number.isFinite(s.percent) ? s.percent : null
}

/** Room left now: min(session remaining, weekly remaining), 0-100. A missing window is not counted; null when neither is known. */
export function effectiveAvailable(limits: readonly UsageLimit[] | null | undefined, now = Date.now()): number | null {
  const pick = (label: string) => (limits ?? []).find((l) => l.label === label && isAccountWide(l) && Number.isFinite(l.percent))
  const left = (l: UsageLimit | undefined) => (l ? Math.max(0, 100 - l.percent) : undefined)
  const week = usedUpWeek(limits, now) ? 0 : left(pick('Week'))
  const session = left(pick('Session'))
  const all = [session, week].filter((x): x is number => x !== undefined)
  return all.length ? Math.min(...all) : null
}
