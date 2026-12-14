// The phone's AI usage panel (Evani Remote's Projects pane, under "AI capacity"; src/renderer/src/remote/PhoneUsage.tsx).
// The owner, 2026-11-21: "I am unable to see usage on the the phone, we probably need something just for the phone".
// His choices: under AI capacity in the side panel; the main usage bars with their reset times, the full details one
// tap away.
//
// It draws the PC's own capacity view (shared/capacityView.ts capacityView, from the same readings the PC's AI Usage &
// Capacity window reads, sent over Evani Remote's sealed link): nothing is counted or fetched here. This file only
// picks which bars the small panel shows, words how fresh the figures are, and keeps the last answers on the phone so
// an offline PC (or a page opened again before it is back) shows the last known figures with their time, never blanks.

import { OLD_READING_MS, agoText, isModelScoped, statusTone, type CapacityAccount, type CapacityLimit, type CapacityView } from './capacityView'

// ---- Which bars the small panel shows ----

/** The bars that stop or slow an account: its own 5-hour session and weekly ones, and a model's own limit once it is
 *  past the warning line (Fable weekly at 98%). The rest is one tap away, in the details. */
export function mainLimits(a: Pick<CapacityAccount, 'limits'>): CapacityLimit[] {
  const own = a.limits.filter((l) => !isModelScoped(l))
  const model = a.limits.filter((l) => isModelScoped(l) && (l.level === 'warning' || l.level === 'critical' || l.level === 'exhausted'))
  const shown = [...own, ...model]
  // An account that only reports other kinds of limit: its first two, so a reported figure is never hidden entirely.
  return shown.length ? shown : a.limits.slice(0, 2)
}

export interface PhoneUsageAccount {
  id: string
  short: string
  label: string
  plan: string
  statusText: string
  tone: ReturnType<typeof statusTone>
  inUse?: string
  bars: CapacityLimit[]
  /** Limits left out of the small panel (shown in the details). */
  more: number
  /** A line in place of bars: "Pay per use (API key): no plan limits", "Usage not available: not signed in". */
  note?: string
  stale: boolean
}

export function phoneUsageAccounts(view: Pick<CapacityView, 'accounts'>): PhoneUsageAccount[] {
  return view.accounts.map((a) => {
    const bars = mainLimits(a)
    return {
      id: a.id,
      short: a.short,
      label: a.label,
      plan: a.plan,
      statusText: a.statusText,
      tone: statusTone(a),
      ...(a.inUse ? { inUse: a.inUse } : {}),
      bars,
      more: a.limits.length - bars.length,
      ...(!bars.length && a.note ? { note: a.note } : {}),
      stale: a.stale
    }
  })
}

// ---- The compact "AI usage" row (owner, 2026-11-21: "first have it just saying AI usage, and the colours, and then have it
// pop out to the card") ----

export interface PhoneUsageChip {
  id: string
  short: string
  /** The pop-out's own state colour for the account (statusTone, the same call its cards make). */
  tone: ReturnType<typeof statusTone>
  title: string
  inUse: boolean
}

/** One small chip per account, coloured by the same statusTone the pop-out uses, so the two never disagree. */
export function phoneUsageChips(view: Pick<CapacityView, 'accounts'>, max = 8): { chips: PhoneUsageChip[]; extra: number } {
  const chips = view.accounts.slice(0, max).map((a) => ({
    id: a.id,
    short: a.short,
    tone: statusTone(a),
    title: `${a.label}: ${a.statusText}${a.inUse ? ` · ${a.inUse}` : ''}`,
    inUse: !!a.inUse
  }))
  return { chips, extra: Math.max(0, view.accounts.length - max) }
}

// ---- How fresh the figures are ----

export type PhoneUsageState = 'live' | 'stale' | 'offline' | 'reading' | 'none'

export interface PhoneUsageFreshness {
  state: PhoneUsageState
  /** "Updated 2 minutes ago", "Your PC is offline · last known, updated 3 hours ago", "Not available yet". */
  line: string
}

/**
 * updatedAt: the newest reading's time (CapacityView.updatedAt, from the readings themselves, never when the phone
 * asked); online: the link to the PC is up; loaded: a read of the readings has finished at least once; hasAccounts:
 * the PC said which accounts there are (the last known list counts).
 */
export function phoneUsageFreshness(o: { updatedAt?: number; now: number; online: boolean; loaded: boolean; hasAccounts: boolean }): PhoneUsageFreshness {
  const { updatedAt, now, online } = o
  const known = typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
  if (!known) {
    if (!online) return { state: 'none', line: 'Not available yet: your PC is offline' }
    if (!o.loaded) return { state: 'reading', line: 'Reading usage from your PC…' }
    if (!o.hasAccounts) return { state: 'none', line: 'No AI accounts on your PC yet: add one there in Settings › Accounts' }
    return { state: 'none', line: 'Not available yet: no usage reading yet' }
  }
  const ago = agoText(Math.min(updatedAt, now), now)
  if (!online) return { state: 'offline', line: `Your PC is offline · last known, updated ${ago}` }
  if (now - updatedAt > OLD_READING_MS) return { state: 'stale', line: `Last known · updated ${ago}` }
  return { state: 'live', line: `Updated ${ago}` }
}

// ---- The last answers, kept on the phone ----

/** The PC's answers the panel is drawn from, kept per PC (the phone's own storage space, remote/pcSpace.ts). */
export const PHONE_USAGE_METHODS = ['accounts.list', 'providers.list', 'providers.usage', 'usage.accounts', 'usage.pauses'] as const
export type PhoneUsageMethod = (typeof PHONE_USAGE_METHODS)[number]
export const phoneUsageKey = (method: PhoneUsageMethod): string => `evani.remote.lastUsage.${method}`
/** Older than this, a kept answer is dropped rather than shown (its own times would say "12 days ago" anyway). */
export const PHONE_USAGE_KEEP_MS = 14 * 24 * 3600_000
const MAX_KEPT_CHARS = 200_000

export interface KeptStore {
  get(key: string): string | null
  set(key: string, value: string | null): void
}

export const isPhoneUsageMethod = (m: string): m is PhoneUsageMethod => (PHONE_USAGE_METHODS as readonly string[]).includes(m)

/** Keep the PC's latest answer (only lists: anything else is not a reading and is not kept). */
export function keepReading(store: KeptStore, method: PhoneUsageMethod, value: unknown, now: number): void {
  if (!Array.isArray(value)) return
  try {
    const text = JSON.stringify({ v: 1, at: now, value })
    if (text.length <= MAX_KEPT_CHARS) store.set(phoneUsageKey(method), text)
  } catch {
    // Nothing kept: the panel just has no last known figures for this one.
  }
}

/** The last kept answer, or undefined (none, unreadable, or too old). */
export function keptReading(store: KeptStore, method: PhoneUsageMethod, now: number): unknown[] | undefined {
  const text = store.get(phoneUsageKey(method))
  if (!text) return undefined
  try {
    const kept = JSON.parse(text) as { v?: unknown; at?: unknown; value?: unknown }
    if (kept?.v !== 1 || typeof kept.at !== 'number' || !Array.isArray(kept.value)) return undefined
    if (now - kept.at > PHONE_USAGE_KEEP_MS) return undefined
    return kept.value
  } catch {
    return undefined
  }
}
