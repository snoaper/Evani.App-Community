// One answer to "may this Claude account take this work now?", used by account placement
// (claudePlacement.ts ClaudePlacementBook.pick) and by automatic worker routing (workerRoute.ts).
// Before 2026-11-01 routing had its own looser check (the 100% line, no reserved work, a window
// resetting within 20 minutes waved through, unread usage always unfit) and the two disagreed;
// placement's rules are the ones kept. Routing keeps only its ordering preferences.
//
// An account fits when it is signed in, not usage-paused or refused for a limit, the model is
// offered there, and on its fresh readings every applicable limit (the week, the model's week; never the old 5-hour session)
// is under the safe pause with room for this job's need (estimate × CLAUDE_ESTIMATE_SAFETY) plus
// what other work there already holds (reserved or running; claimHolds). A limit at the safe pause
// never fits, whenever it resets.
//
// Usage that can't be re-read just now ('unknown') is not "no room": an account whose last reading
// (under 12 hours old, claudeLastKnown) showed a week under CLAUDE_LAST_KNOWN_LOW_WEEK, with room on
// those figures, fits on that last reading (basis 'last-known'). Placement uses it only when no account
// fits on a fresh reading; routing ranks it after them.
//
// Pure: no Electron, no files. tests/claudeAccountFit.test.mjs.

import { claudeCapacity, claudeLastKnown, claudeLimitApplies, claudeLimitsAt, claudeLimitWords, claudeReadSince, CLAUDE_LAST_KNOWN_LOW_WEEK, type ClaudeLastKnown, type ClaudeUsageSnapshot } from './claudeUsage'
import type { UsageLimit } from './types'

// The safe pause new work is admitted under when the owner set none (main/claudePlacement.ts passes theirs).
export const CLAUDE_DISPATCH_AT = 98
// Estimates are medians: a job is admitted only with room for twice its estimate.
export const CLAUDE_ESTIMATE_SAFETY = 2

export type ClaudeModelAvailability = boolean | 'checking'
export type LimitFigure = { label: string; percent: number; model?: string; checkedAt?: number }

// The job's need on a limit, before scaling: its estimate (session points) with the safety factor.
export const claudeNeed = (estimate: number) => Math.max(1, Number.isFinite(estimate) && estimate >= 0 ? estimate : 2) * CLAUDE_ESTIMATE_SAFETY
// Estimates are session points; a week holds about eight sessions.
// (A model's own 5-hour window, "Session · Fable", is a session too.)
export const claudeLimitScale = (label: string) => label.startsWith('Session') ? 1 : 8
// "week", "session"; a model's own limit says the model and window: "Fable weekly", "Fable 5-hour".
export const claudeLimitName = (label: string) => label === 'Session' ? 'session' : label === 'Week' ? 'week' : claudeLimitWords({ label })
// Percent figures in a reason: whole numbers, or one decimal for small parts ("0.3%").
const pct = (n: number) => `${Math.round(n * 10) / 10}%`

export interface FitAccount {
  id: string
  label?: string
  status: string
  paused?: boolean
  limited?: boolean
  signIn?: string
  claudeUsage?: ClaudeUsageSnapshot
}

export interface FitJob {
  model: string // the model id (or family) the job runs on
  estimate: number // session percentage points, before the safety factor
  pauseAt?: number // the owner's safe pause (default CLAUDE_DISPATCH_AT)
}

export interface FitContext {
  now: number
  // What other work holds on one limit of the account, in that limit's own percent (0 when unknown).
  held?: (account: FitAccount, limit: LimitFigure, readAt?: number) => number
  refused?: Record<string, { at: number; until?: number }>
  allowed?: (account: string, model: string) => ClaudeModelAvailability
}

export type ClaudeAccountFit =
  | { ok: true; basis: 'reading'; room: number }
  | { ok: true; basis: 'last-known'; known: ClaudeLastKnown; room: number }
  | { ok: false; why: string }

export const claudeSafePause = (job: Pick<FitJob, 'pauseAt'>) => Math.min(100, Math.max(1, job.pauseAt ?? CLAUDE_DISPATCH_AT))

// The first applicable limit this job doesn't fit under, in plain words with the figures; undefined: it fits.
export function claudeShortOn(job: FitJob, a: FitAccount, limits: LimitFigure[], ctx: FitContext, readAt?: number): string | undefined {
  const limit = claudeSafePause(job)
  for (const l of limits) {
    const held = ctx.held?.(a, l, readAt) ?? 0, mine = claudeNeed(job.estimate) / claudeLimitScale(l.label)
    if (!(l.percent < limit)) return `${claudeLimitName(l.label)} usage ${pct(l.percent)} has reached the ${limit}% safe pause`
    if (l.percent + held + mine > limit) return `not enough room left for this and its reserved work: ${pct(Math.max(0, limit - l.percent))} of the ${claudeLimitName(l.label)} left before the ${limit}% safe pause, other work there holds ${pct(held)}, this job needs ${pct(mine)}`
  }
  return undefined
}

// Refused for a usage limit and not over yet: the refusal's own time hasn't passed, or no applicable
// limit has been read since it (a fresh reading is what lifts it).
// Before the refusal's own time, a reading of every applicable limit taken after it lifts it only when it
// shows clear room (all under CLAUDE_LAST_KNOWN_LOW_WEEK): the window has reset, or the refusal was never
// about these limits. Near the line the refusal stands until its time. 2026-11-10: #3 had had its reset and
// showed week 18%, yet every Fable restart was still "refused for its limit recently".
export function claudeRefusedNow(a: FitAccount, model: string, ctx: FitContext): boolean {
  const refusal = ctx.refused?.[a.id]
  if (!refusal) return false
  const limits = claudeLimitsAt((a.claudeUsage?.limits ?? []).filter(l => claudeLimitApplies(l, model)), ctx.now)
  if (limits.length && limits.every(l => claudeReadSince(l, a.claudeUsage, refusal.at, ctx.now) && Number.isFinite(l.percent) && l.percent < CLAUDE_LAST_KNOWN_LOW_WEEK)) return false
  if (!(refusal.until !== undefined && refusal.until <= ctx.now)) return true
  // Past its time: lifted once every applicable limit has been read since it.
  return !limits.every(l => claudeReadSince(l, a.claudeUsage, refusal.at, ctx.now))
}

const refusalOpen = (a: FitAccount, ctx: FitContext) => {
  const refusal = ctx.refused?.[a.id]
  return !!refusal && !(refusal.until !== undefined && refusal.until <= ctx.now)
}

// The one decision. Placement and routing both call it.
export function claudeAccountFit(a: FitAccount, job: FitJob, ctx: FitContext): ClaudeAccountFit {
  const name = a.label || a.id
  if (a.status !== 'signed-in') return { ok: false, why: `${name}: ${a.signIn || (a.status === 'signing-in' ? 'still signing in' : 'not signed in')}` }
  if (a.paused) return { ok: false, why: `${name} is paused until its usage limit resets` }
  if (a.limited) return { ok: false, why: `${name} has hit its usage limit` }
  const allowed = ctx.allowed?.(a.id, job.model) ?? true
  if (allowed === 'checking') return { ok: false, why: `${name}: model availability is still being checked` }
  if (allowed !== true) return { ok: false, why: `${name}: this model is not available there` }
  const cap = claudeCapacity(a.claudeUsage, job.model, ctx.now)
  if (cap.state === 'unavailable') return { ok: false, why: `${name}'s ${cap.reason || 'limit is used up'}` }
  // What other work holds on the account's week (the 5-hour session no longer counts: claudeUsage.ts).
  const heldWeek = (limits: LimitFigure[], readAt?: number) => {
    const w = limits.find(l => l.label === 'Week')
    return w ? ctx.held?.(a, w, readAt) ?? 0 : 0
  }
  if (cap.state === 'unknown') {
    if (refusalOpen(a, ctx)) return { ok: false, why: `${name} was refused for its limit recently` }
    const known = claudeLastKnown(a.claudeUsage, job.model, ctx.now)
    if (!known) return { ok: false, why: `${name}'s usage is unknown` }
    if (known.week >= CLAUDE_LAST_KNOWN_LOW_WEEK) return { ok: false, why: `${name}'s usage was not re-checked lately (last reading: ${Math.floor(known.week)}% of the week)` }
    const short = claudeShortOn(job, a, known.limits, ctx, known.at)
    if (short) return { ok: false, why: `${name}: ${short}` }
    return { ok: true, basis: 'last-known', known, room: 100 - Math.max(...known.limits.map(l => l.percent)) - heldWeek(known.limits, known.at) }
  }
  if (claudeRefusedNow(a, job.model, ctx)) return { ok: false, why: `${name} was refused for its limit recently` }
  const limits: UsageLimit[] = claudeLimitsAt(a.claudeUsage!.limits.filter(l => claudeLimitApplies(l, job.model)), ctx.now)
  const short = claudeShortOn(job, a, limits, ctx)
  if (short) return { ok: false, why: `${name}: ${short}` }
  return { ok: true, basis: 'reading', room: cap.left! - heldWeek(limits) }
}
