// The last stretch of a Claude account's week. The owner's words (2026-11-08): "evani needs to be better at
// using the last 5% not leaving so much unused usage before reset". The 95% move line (BUNDLE_MOVE_AT, the
// Bible's SWITCH_AT) is Evani.App's own reserve, not a limit Claude sets (Claude refuses only at 100%).
// So within LAST_STRETCH_MS of an account's weekly reset, every worker and helper, big ones included (the
// owner's card answer, 2026-11-10, "Yes, let big jobs use it"; his chat words, "ok but make sure we use it
// all"; the rule is SAFE-08 and SAFE-14), may still start on it, and stay on it, past that line, right up to
// the owner's safe pause (98% by default), instead of the allowance going unused. The orchestrator's own chat
// keeps the earlier rule (only a small chat, a Haiku or Sonnet model or low or medium effort): its running
// conversation is moved at the line by accountPolicy.ts chooseAccount, which has no last stretch, so a big chat
// started there would only be moved straight off again. An account further from its reset keeps the reserve as
// before. A job that meets the safe pause or Claude's own refusal there moves inside the bundle with its
// conversation (claudeMustLeave, limitTransferCore.ts, limitFailoverCore.ts), or waits, as any job does. See SAFE-08.
// An account the owner picked himself is untouched (OWN-08: it stays until Claude refuses, whatever its usage).
//
// Used by claudePlacement.ts (pick: new work; claudeMustLeave: running work). Pure: no Electron, no files.
// tests/claudeLastStretch.test.mjs.

import { claudeLimitApplies, claudeLimitsAt, type ClaudeUsageSnapshot } from './claudeUsage'

// Owner's card answer, 2026-11-08: within 36 hours of its weekly reset an account may be used up to its limit.
export const LAST_STRETCH_MS = 36 * 3_600_000

// A small job: a lower-cost model (Haiku or Sonnet) or low to medium effort (owner's card answer, 2026-11-08).
// Since 2026-11-10 it decides the last stretch only for the orchestrator's own chat (lastStretch below).
export function smallClaudeJob(job: { model: string; effort?: string }): boolean {
  if (/haiku|sonnet/i.test(job.model ?? '')) return true
  return job.effort === 'minimal' || job.effort === 'low' || job.effort === 'medium'
}

export interface LastStretch {
  resetsAt: number // ms: when the last of its limits past the line resets
  used: number // its highest applicable weekly figure, percent
  unused: number // what will go unused at that reset if nothing more runs there, percent of the week
}

// Is this account's week in its last stretch for this job? Every applicable weekly limit at or past `line`
// resets within LAST_STRETCH_MS (with a known reset time still ahead), and the job is a worker or helper (any
// size) or small. Undefined: no (a big orchestrator chat, a limit past the line with its reset further off or
// unknown, or nothing past the line at all).
export function lastStretch(a: { claudeUsage?: ClaudeUsageSnapshot }, job: { model: string; effort?: string; worker?: boolean }, now: number, line: number): LastStretch | undefined {
  if (!job.worker && !smallClaudeJob(job)) return undefined
  const limits = claudeLimitsAt((a.claudeUsage?.limits ?? []).filter(l => claudeLimitApplies(l, job.model)), now).filter(l => Number.isFinite(l.percent))
  const past = limits.filter(l => l.percent >= line)
  if (!past.length) return undefined
  const resets = past.map(l => l.resetsAt ? Date.parse(l.resetsAt) : NaN)
  if (!resets.every(r => Number.isFinite(r) && r > now && r - now <= LAST_STRETCH_MS)) return undefined
  const used = Math.max(...limits.map(l => l.percent))
  return { resetsAt: Math.max(...resets), used, unused: Math.max(0, 100 - used) }
}

const hoursText = (ms: number) => {
  const h = ms / 3_600_000
  return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(h)} h`
}
const pct = (n: number) => `${Math.round(n * 10) / 10}%`

// The plain words for an account-choice reason: "its week resets in 17 h with 5% still unused".
export const lastStretchText = (s: LastStretch, now: number): string =>
  `its week resets in ${hoursText(s.resetsAt - now)} with ${pct(s.unused)} still unused`
