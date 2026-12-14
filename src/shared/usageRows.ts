// Which usage rows an account shows, in what order and under what name (renderer UsageMeter.tsx,
// AccountsPanel.tsx; shared/usagePanel.ts). Pure: no DOM, no Electron.
//
// A limit can belong to one model rather than the whole account: Claude reports Fable's own 5-hour
// window and its own week beside the account's (the owner, 2026-11-10: "we've just hit the fable usage
// limit, but we've still got other limits left, such as Opus. So we need to be able to see that in our
// usage window"). The reader (shared/claudeUsage.ts parseClaudeUsage) stores such a 5-hour window as
// { label: 'Session · <name>', model } (an older shape, { label: 'Session', model }, is read the same way)
// and a model's week as { label: 'Week · <name>', model }. Rows are picked
// by window AND model here, never by name alone, so a model's 5-hour row is never mistaken for the
// account's own session and is never dropped. No new stored field: older saved readings load as before.
//
// Order: the account's session, then the model rows (each model's 5-hour, then each model's week, in
// Claude's order), then the account's week. A plan with no model limit simply has no model row; a
// model row without a usable figure is left out rather than drawn empty.

import type { UsageLimit } from './types'
import { claudeLimitModel } from './claudeUsage'

/** The note a used-up model row shows ("Fable" used up while the account still has room). */
export const MODEL_LIMIT_NOTE = 'Limit reached'

/** The account's own 5-hour session row (not a model's). */
export const isAccountSession = (l: Pick<UsageLimit, 'label' | 'model'>): boolean => l.label === 'Session' && !l.model
/** A model's own 5-hour window (e.g. Fable's), kept apart from the account's session. */
export const isModelSession = (l: Pick<UsageLimit, 'label' | 'model'>): boolean => (l.label === 'Session' && !!l.model) || /^Session\s*[·:]\s*\S/.test(l.label)
/** A limit that belongs to one model: its 5-hour window or its week. */
export const isModelLimit = (l: UsageLimit): boolean => isModelSession(l) || (!l.label.startsWith('Session') && !!claudeLimitModel(l))
/** The account-wide week ("Week", or "Week (all models)"). */
export const isAccountWeek = (l: UsageLimit): boolean => l.label.startsWith('Week') && !isModelLimit(l)

// "claude-opus-5-5" -> "Opus 5.5"; "opus" -> "Opus"; "Fable" stays "Fable".
function prettyModel(raw: string): string {
  const s = raw.trim()
  const id = /^claude[-_]([a-z]+)((?:[-_]\d+)*)/i.exec(s)
  if (id) {
    const version = id[2].split(/[-_]/).filter(Boolean).join('.')
    return `${id[1][0].toUpperCase()}${id[1].slice(1).toLowerCase()}${version ? ` ${version}` : ''}`
  }
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

/** The model a row is for, as people read it ("Fable", "Opus"), or undefined for an account-wide row. */
export function limitModelName(l: UsageLimit): string | undefined {
  if (!isModelLimit(l)) return undefined
  const named = /^(?:Week|Session)\s*[·:]\s*(.+)$/.exec(l.label)?.[1]
  const raw = named ?? l.model ?? claudeLimitModel(l)
  return raw ? prettyModel(raw) : undefined
}

/** The row's name: "Session", "Session · Fable" (Fable's 5-hour window), "Week · Opus", "Week". */
export function usageRowLabel(l: UsageLimit): string {
  const name = limitModelName(l)
  if (!name) return l.label
  return isModelSession(l) ? `Session · ${name}` : `Week · ${name}`
}

/** The name in the narrow list of accounts (a ~50 px column): "Fable 5h", "Opus week"; account rows unchanged.
 *  The full name ("Session · Fable") is in the row's tooltip. */
export function usageRowShortLabel(l: UsageLimit): string {
  const name = limitModelName(l)?.split(' ')[0]
  if (!name) return l.label
  return isModelSession(l) ? `${name} 5h` : `${name} week`
}

/** A tooltip phrase saying what the row measures. */
export function usageRowMeaning(l: UsageLimit): string {
  const name = limitModelName(l)
  if (!name) return l.label === 'Session' ? 'the 5-hour session limit' : isAccountWeek(l) ? 'the weekly limit for all models' : l.label
  return isModelSession(l) ? `${name}'s own 5-hour limit` : `${name}'s own weekly limit`
}

const rank = (l: UsageLimit): number => (isAccountSession(l) ? 0 : isModelSession(l) ? 1 : isModelLimit(l) ? 2 : isAccountWeek(l) ? 3 : 4)

/**
 * An account's Claude limits as its rows: the account session, the model rows (5-hour, then week),
 * then the account week. Model rows without a usable percent are left out (no empty or broken row).
 * Only Session and Week rows (account-wide or a model's) are kept, as before.
 */
export function usageRows<T extends UsageLimit>(limits: readonly T[] | null | undefined): T[] {
  return (limits ?? [])
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => (l.label === 'Session' || isModelSession(l) || l.label.startsWith('Week')) && !(isModelLimit(l) && !Number.isFinite(Number(l.percent))))
    .sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i)
    .map(({ l }) => l)
}

/** A stable key for a row (in the older shape an account session and Fable's 5-hour window share the label "Session"). */
export const usageRowKey = (l: UsageLimit): string => `${l.label}|${l.model ?? ''}`

/** "Limit reached" for a model row that is used up and has not reset yet; undefined otherwise. */
export function modelLimitNote(l: UsageLimit, now = Date.now()): string | undefined {
  if (!isModelLimit(l) || !(Number(l.percent) >= 100)) return undefined
  const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  return Number.isFinite(reset) && reset <= now ? undefined : MODEL_LIMIT_NOTE
}
