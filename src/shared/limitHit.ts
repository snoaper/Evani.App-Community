// A worker whose account hit a usage limit (a 429: "You've hit your session limit · resets
// 12:10pm (Europe/Copenhagen)"). It never ends as failed for that alone:
//   another account in the Claude bundle has room for its model  -> move there, no card
//                                                                   (a pin, a chosen account or Manual
//                                                                   is only where it started)
//   no account in the bundle has room                            -> wait for the reset
// Leaving the bundle (OpenAI) is never planned here: that needs the owner's Yes on a card.
// The reset time comes from the limit message itself (limitResetAt), so a worker never
// retries before it, even when Evani.App has no fresh usage reading for that account.
//
// Pure: no Electron, no files. tests/limitHitWorker.test.mjs loads it; workerEndCore.ts uses
// limitResetAt for usage ends.

import { claudeCapacity, type ClaudeUsageSnapshot } from './claudeUsage'

// The words Claude Code uses when a request is refused for a plan limit.
const LIMIT_TEXT = /usage limit|hit your (?:usage |session |weekly |5-hour |opus |sonnet )?limit|reached your (?:[\w.-]+ ){0,2}limit\b|limit (?:reached|will reset|resets)|out of (?:extra )?usage|rate[_ ]?limit(?:ed)?\b|\b429\b/i
export const isLimitHit = (text: string | null | undefined): boolean => !!text && LIMIT_TEXT.test(text)

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

// The zone's offset from UTC at `at` (ms; local = utc + offset). Unknown zone: undefined.
function zoneOffset(zone: string | undefined, at: number): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at))
    const n = (t: string) => Number(parts.find((p) => p.type === t)?.value)
    const local = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second'))
    return Number.isFinite(local) ? local - Math.floor(at / 1000) * 1000 : undefined
  } catch {
    return undefined
  }
}

// The wall-clock time (y, m, d, h, min) in `zone` as a UTC instant.
function wallToUtc(zone: string | undefined, y: number, m: number, d: number, h: number, min: number): number | undefined {
  const guess = Date.UTC(y, m, d, h, min)
  const first = zoneOffset(zone, guess)
  if (first === undefined) return undefined
  const second = zoneOffset(zone, guess - first) ?? first // across a clock change
  return guess - second
}

// When the limit in `text` resets, in ms, or undefined when it doesn't say. Understands
// "resets 12:10pm (Europe/Copenhagen)", "resets 5pm", "resets Oct 26, 11pm (Europe/Copenhagen)"
// and "resets Oct 26 at 11:30pm". A time with no date is its next occurrence after `now`.
export function limitResetAt(text: string | null | undefined, now: number): number | undefined {
  const m = /resets?\s+(?:(?:on|at)\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i.exec(String(text ?? ''))
  if (!m) return undefined
  let hour = Number(m[3]) % 12
  if (m[5].toLowerCase() === 'p') hour += 12
  const minute = m[4] ? Number(m[4]) : 0
  if (hour > 23 || minute > 59) return undefined
  const zone = m[6]?.trim() || undefined
  const offset = zoneOffset(zone, now)
  if (offset === undefined) return undefined
  const local = new Date(now + offset) // the zone's wall clock, read with UTC getters
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1
  if (m[1] && month < 0) return undefined
  if (month >= 0) {
    let year = local.getUTCFullYear()
    let at = wallToUtc(zone, year, month, Number(m[2]), hour, minute)
    // "Jan 2" read in late December is next year.
    if (at !== undefined && at < now - 7 * 86400_000) at = wallToUtc(zone, ++year, month, Number(m[2]), hour, minute)
    return at
  }
  for (let day = 0; day < 2; day++) {
    const at = wallToUtc(zone, local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, hour, minute)
    if (at !== undefined && at > now) return at
  }
  return undefined
}

// A short limit refusal that says when it resets, kept as a helper's end words as it is. One that names no reset ("You've
// reached your Fable limit. Switch to another model …") is replaced by Evani.App's own wait words with the bundle's first
// reset (claudeBundle.ts usageWaitText), so its wait still knows until when.
export const limitTextWithReset = (text: string | null | undefined, now: number): boolean =>
  !!text && isLimitHit(text) && text.trim().length <= 600 && limitResetAt(text, now) !== undefined

// ---- What to do with a worker that hit a limit ----

export interface LimitAccount {
  id: string
  label?: string
  provider?: string // 'claude' (default) | 'openai'
  status?: string
  paused?: boolean
  limited?: boolean
  claudeUsage?: ClaudeUsageSnapshot
}

export interface LimitHitInput {
  account: string // the account it ran on (the one that hit the limit)
  model?: string // its exact model: limits can be per model
  pinned?: boolean // where it started was chosen for it: no longer blocks a move inside the bundle
  automatic?: boolean // Settings › Accounts mode: moves at a limit happen in both modes
  accounts: readonly LimitAccount[]
  now: number
  resetAt?: number // from the limit message (limitResetAt), when it said
}

export type LimitHitPlan =
  | { action: 'move'; to: string; toLabel: string; reason: string }
  | { action: 'wait'; until?: number; reason: string }

export const MIN_ROOM = 10 // % left for the worker's model before an account counts as having room

// The Claude account with the most room for `model`, other than `from` (fresh, full readings only).
export function roomFor(from: string, model: string | undefined, accounts: readonly LimitAccount[], now: number): { to: string; toLabel: string; left: number } | undefined {
  let best: { to: string; toLabel: string; left: number } | undefined
  for (const a of accounts) {
    if (a.id === from || (a.provider && a.provider !== 'claude') || a.status !== 'signed-in' || a.paused || a.limited) continue
    const c = claudeCapacity(a.claudeUsage, model, now)
    if (c.state !== 'available' || (c.left ?? 0) < MIN_ROOM) continue
    if (!best || c.left! > best.left) best = { to: a.id, toLabel: a.label || a.id, left: c.left! }
  }
  return best
}

export function limitHitPlan(i: LimitHitInput): LimitHitPlan {
  const room = roomFor(i.account, i.model, i.accounts, i.now)
  const until = i.resetAt && i.resetAt > i.now ? i.resetAt : undefined
  if (room) return { action: 'move', to: room.to, toLabel: room.toLabel, reason: `its account reached its limit; it moves inside your Claude bundle to ${room.toLabel}, which has ${Math.floor(room.left)}% left` }
  return { action: 'wait', ...(until ? { until } : {}), reason: 'no account in your Claude bundle has room for its model, so it waits for the reset and carries on by itself' }
}

// ---- The old move card for a pinned worker ----
// Not raised any more: moves inside the Claude bundle need no card (only leaving it does).

export interface LimitMoveCard {
  question: string
  reason: string
  impact: string
  options: [string, string]
  optionDescriptions: [string, string]
  recommended: 1 | 2
  recommendedWhy: string
}

const clock = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

// A pinned worker is paused: move it to an account with room, or wait for its own account's reset.
// Recommends the move when the reset is more than half an hour away (or unknown), else waiting.
export function limitMoveCard(o: { task: string; fromLabel: string; toLabel: string; until?: number; now: number }): LimitMoveCard {
  const task = o.task.replace(/\s+/g, ' ').trim().slice(0, 80) || 'this worker'
  const when = o.until ? ` at ${clock(o.until)}` : ''
  const soon = !!o.until && o.until - o.now <= 30 * 60_000
  return {
    question: `"${task}" is paused because ${o.fromLabel} reached its usage limit. Move it to ${o.toLabel}, or wait for ${o.fromLabel} to reset${when}?`,
    reason: `You chose ${o.fromLabel} for this work, so Evani.App won't move it without asking.`,
    impact: `It stays paused and carries on by itself on ${o.fromLabel} after the reset${when}.`,
    options: [`Move it to ${o.toLabel}`, 'Wait for the reset'],
    optionDescriptions: [
      `It carries on now on ${o.toLabel}, from where it stopped.`,
      `It stays on ${o.fromLabel} and carries on by itself after the reset${when}.`
    ],
    recommended: soon ? 2 : 1,
    recommendedWhy: soon ? 'The reset is less than half an hour away, so waiting costs little.' : `${o.toLabel} has room now, so the work doesn't sit idle until the reset.`
  }
}
