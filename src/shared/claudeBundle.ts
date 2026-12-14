// The Claude bundle: every connected Claude account of this install. Work moves
// freely inside it (no card) once an account is nearly used; leaving it for
// OpenAI or another provider always needs the owner's Yes on a card.
import { SWITCH_AT, providerOf, type AccountReading } from './accountPolicy'
import { claudeDecisionLimits, claudeLimitApplies, claudeLimitModel, claudeLimitsAt, claudeLimitWords } from './claudeUsage'
import { SIGN_IN_CHECKING } from './signInAlert'

// Move point: Automatic's existing switch point. The usage pause (default 98%)
// stays the backstop.
export const BUNDLE_MOVE_AT = SWITCH_AT

export type SignInFailure = 'auth' | 'expired' | 'signed-out' | string

// A plain reason for an account that can't be read, so it is skipped, not waited on.
export function signInReason(kind: SignInFailure | undefined): string {
  if (kind === 'expired') return 'sign-in expired'
  if (kind === 'auth') return 'sign-in no longer accepted'
  return 'not signed in'
}

const pct = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? undefined : Math.max(0, Math.min(100, Math.round(n))))

function used(a: AccountReading): { session?: number; week?: number } {
  const limits = a.claudeUsage?.limits ?? []
  const session = limits.find((l) => l.label === 'Session' && !l.model)?.percent ?? a.sessionPercent
  const weeks = limits.filter((l) => l.label.startsWith('Week') && !l.model && (l.label === 'Week' || /all models/i.test(l.label)))
  const week = weeks.length ? Math.max(...weeks.map((l) => l.percent)) : a.weeklyPercent
  return { session: pct(session), week: pct(week) }
}

function state(a: AccountReading, now: number, bucket: number): string {
  // A paid API-key account has no plan limits and is never moved onto by itself (accountPolicy.ts autoPickable).
  if (a.paidKey) return a.status === 'signed-in' ? 'API key, pay per use, only when the owner picks it' : `API key ${a.signIn || 'not accepted'}, skipped`
  if (a.status !== 'signed-in') return `${a.signIn || signInReason(a.status === 'signed-out' ? 'signed-out' : undefined)}, skipped until ${a.signIn === SIGN_IN_CHECKING ? 'that check finishes' : 'it is signed in again'}`
  if (a.limited && !(a.limitedUntil !== undefined && a.limitedUntil <= now)) return 'limit reached, waits for its reset'
  if (a.paused) return 'paused for usage, waits for its reset'
  const u = used(a)
  if (u.session === undefined && u.week === undefined) return 'usage unknown'
  const r = (n: number | undefined) => (n === undefined ? 'unknown' : `${bucket > 1 ? Math.floor(n / bucket) * bucket : n}%`)
  // No 5-hour window reported (it is uncapped): leave the session out rather than show an old figure. main/usage.ts
  // keeps an uncapped Session as a 0% placeholder (no reset time), so that one counts as no window too (31 Oct: the
  // line still said "session 0% used" for accounts Claude reports no session limit for).
  const hasSession = (a.claudeUsage?.limits ?? []).some((l) => l.label === 'Session' && !l.model && !l.uncapped)
  return `${hasSession ? `session ${r(u.session)} used, ` : ''}week ${r(u.week)}${modelLimits(a, now, bucket)}`
}

// A model's own limit at the move line or over ("Fable weekly 100%, resets Nov 16, 11:59pm (…)"): the line names
// it, so the chat sees which limit is hit, when it resets, and that other models on the account still have room.
// (2026-11-10: the line said "#1 Claude: week 54%" while Fable's own weekly share there was used up.)
function modelLimits(a: AccountReading, now: number, bucket: number): string {
  const hit = claudeLimitsAt(a.claudeUsage?.limits ?? [], now).filter((l) => !!claudeLimitModel(l) && Number.isFinite(l.percent) && l.percent >= BUNDLE_MOVE_AT)
  if (!hit.length) return ''
  const one = (l: (typeof hit)[number]) => {
    const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
    const p = Math.round(l.percent)
    return `${claudeLimitWords(l)} ${bucket > 1 ? Math.floor(p / bucket) * bucket : p}%${Number.isFinite(at) && at > now ? `, ${resetPhrase(at)}` : ''}`
  }
  return ` (${hit.map(one).join('; ')}: only that model waits, others still start)`
}

const claude = (readings: AccountReading[]) => readings.filter((a) => providerOf(a) === 'claude')
const nameOf = (a: AccountReading) => a.label || a.id

// "Account #1 Claude: session 42% used, week 30% · Account #2 Claude: sign-in
// expired, skipped until it is signed in again · #3 Claude: usage unknown"
export function bundleLine(readings: AccountReading[], now: number): string {
  const list = claude(readings)
  if (!list.length) return 'Claude bundle: no Claude account connected.'
  return `Claude bundle usage now: ${list.map((a) => `${nameOf(a)}: ${state(a, now, 1)}`).join(' · ')}. Evani.App moves work inside the bundle at ${BUNDLE_MOVE_AT}%.`
}

// The same picture in 10% steps, so a live line is only re-sent when it really changed.
export function bundleKey(readings: AccountReading[], now: number): string {
  return claude(readings).map((a) => `${a.id}=${state(a, now, 10)}`).join('|')
}

// A paid API-key account isn't part of the bundle work moves around in (accountPolicy.ts autoPickable).
export const bundleNames = (readings: AccountReading[]): string[] => claude(readings).filter((a) => !a.paidKey).map(nameOf)

// The live usage line for a chat's next turn (orchestrator.ts hooks): only when the picture changed
// since that chat last saw it (bundleKey, in 10% steps), once again for a new session, and never
// when no Claude account is connected. `seen` holds one entry per project: "<session>\n<key>".
export function freshBundleLine(seen: Map<string, string>, project: string, session: string, readings: AccountReading[], now: number): string | undefined {
  if (!claude(readings).length) return undefined
  const mark = `${session}\n${bundleKey(readings, now)}`
  if (seen.get(project) === mark) return undefined
  seen.set(project, mark)
  return bundleLine(readings, now)
}

// When the first bundle account frees up for `model`: per account, the latest reset of its
// applicable limits past the move point (all of them must reset before it has room); then the earliest
// of those accounts. Only limits that decide count: the model's own (its weekly share, or its own 5-hour
// window until that resets) and the account's week, never the account's old 5-hour session or another
// model's limit. Undefined: no reset known.
export function firstBundleReset(readings: AccountReading[], model: string | undefined, now: number): number | undefined {
  return firstBundleFree(readings, model, now)?.at
}
// The same, with the account that frees up first ("#2 Claude").
export function firstBundleFree(readings: AccountReading[], model: string | undefined, now: number): { at: number; label: string } | undefined {
  let first: { at: number; label: string } | undefined
  for (const a of claude(readings)) {
    if (a.status !== 'signed-in') continue
    let free = a.limited && a.limitedUntil && a.limitedUntil > now ? a.limitedUntil : undefined
    for (const l of claudeLimitsAt(claudeDecisionLimits(a.claudeUsage?.limits), now)) {
      if (!claudeLimitApplies(l, model) || !(l.percent >= BUNDLE_MOVE_AT)) continue
      const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
      if (Number.isFinite(at) && at > now) free = Math.max(free ?? 0, at)
    }
    if (free !== undefined && (first === undefined || free < first.at)) first = { at: free, label: nameOf(a) }
  }
  return first
}

// A usage wait's plain words (workerEndCore.ts plan, its row): which limit stops `model` on the account it ran on ("the
// Fable weekly limit": the model's own share first, else "the weekly limit"), and the bundle account with room for it again
// first, when that is another one ("Account 3"), with when. So a wait of days names its limit and the account it carries
// on on, never a bare clock time (2026-11-20, Holy Hell's Fable helpers).
export function bundleWaitWords(readings: AccountReading[], model: string | undefined, account: string | undefined, now: number): { waitFor?: string; resetsOn?: string; at?: number } {
  const own = claude(readings).find((a) => a.id === account)
  const hits = claudeLimitsAt(claudeDecisionLimits(own?.claudeUsage?.limits), now)
    .filter((l) => claudeLimitApplies(l, model) && Number.isFinite(l.percent) && l.percent >= BUNDLE_MOVE_AT && !(l.resetsAt && Date.parse(l.resetsAt) <= now))
  const hit = hits.find((l) => !!claudeLimitModel(l)) ?? hits[0]
  const first = firstBundleFree(readings, model, now)
  return {
    ...(hit ? { waitFor: `the ${claudeLimitWords(hit)} limit` } : {}),
    ...(first ? { at: first.at, ...(own && first.label !== nameOf(own) ? { resetsOn: first.label } : {}) } : {})
  }
}

// "resets Oct 26, 11:30pm (Europe/London)": the wording Claude uses, so a usage end built
// from it is read back with its reset (limitHit.ts limitResetAt, workerEndCore.ts usageEnd).
export function resetPhrase(at: number, zone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const up = Math.ceil(at / 60_000) * 60_000 // never a minute early
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(up))
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `resets ${v('month')} ${v('day')}, ${v('hour')}:${v('minute')}${v('dayPeriod').toLowerCase()} (${zone})`
}

// A worker or helper leaving a nearly used account at a safe checkpoint: a usage end with no reset,
// so it is resumed at once on the bundle account with room (workerResume bundleReady).
export function bundleMoveText(fromLabel: string, toLabel: string): string {
  return `Claude usage limit near on ${fromLabel}: it moves inside your Claude bundle to ${toLabel} at this safe checkpoint and carries on by itself.`
}

// A worker or helper that can't go on anywhere in the bundle: a usage wait (never "failed"),
// carrying on by itself after the reset.
export function usageWaitText(label: string, resetAt?: number, zone?: string): string {
  return `Claude usage limit reached on ${label}; no account in your Claude bundle has room now. It carries on by itself after the reset${resetAt ? ` (${resetPhrase(resetAt, zone)})` : ''}. Moving it to OpenAI needs your OK.`
}

import { bundleList, bundleOrchestratorNote, bundleWorkerNote } from './bible/safety' // words: the Evani Bible
export { bundleOrchestratorNote, bundleWorkerNote }

// The orchestrator's line (orchestrator.ts orchestratorPrompt; the OpenAI chat shares it, so it speaks of
// Claude work rather than "this chat").

// Every Claude worker and helper (orchestrator.ts workerAgents: in the orchestrator's session or one of its own).
