// What the usage meter shows between readings, and when a reading can't be had.
//
// Readings of an account's plan usage come at most every few minutes (the
// endpoint is rate limited: main/usageFetchCore.ts). In between, the meter
// starts from the last real reading and adds an estimate of what this computer
// has sent on that account since (main/agentUsage.ts prices it from the
// transcripts and turns it into percent with the account's own calibration,
// on the high side). So the number shown:
//  - is never lower than the last real reading in the same window,
//  - only goes up until the next reading (or the window's reset),
//  - is rounded up to a whole percent and marked "~" while it is an estimate,
//  - starts again from the estimate since the reset once a window has reset.
// A failed read (too many requests, no connection, a login being renewed)
// keeps showing this, marked as not fresh; only a login refused twice shows
// "Sign in again for <account>".
//
// Pure: no DOM, no Electron.

import type { UsageLimit } from './types'

export const SESSION_WINDOW_MS = 5 * 3600 * 1000
export const WEEK_WINDOW_MS = 7 * 24 * 3600 * 1000
// Older than this, a reading is shown as "not fresh" even if nothing failed.
export const FRESH_FOR_MS = 20 * 60 * 1000
// A reading this old is no use even as a starting point (every window has reset since).
export const KEEP_READING_MS = 8 * 24 * 3600 * 1000

// Percent of each limit used between two times, by our own sends on that account
// (null: nothing known to estimate with).
export type ExtraSince = (from: number, to: number) => { session: number; week: number } | null

export interface Reading {
  limits: UsageLimit[]
  at: number // when it was read
}

// Round up to a whole percent (a hair over a whole number stays that number).
export function roundUp(percent: number): number {
  return Math.ceil(percent - 1e-9)
}

function windowOf(label: string): 'session' | 'week' | null {
  if (label === 'Session') return 'session'
  if (label === 'Week' || label.startsWith('Week ')) return 'week' // per-model week limits can't grow faster than the whole week
  return null
}

// The next reset after `now` for a window that reset at `resetsAt` (a guess: the
// real one comes with the next reading).
function nextReset(resetsAt: number, length: number, now: number): number {
  if (!(length > 0)) return resetsAt
  const passed = Math.floor((now - resetsAt) / length) + 1
  return resetsAt + passed * length
}

/**
 * The last reading, moved on to `now`: each limit plus what was sent since,
 * rounded up. `estimated` when any limit was moved on.
 */
export function estimateLimits(reading: Reading, now: number, extraSince: ExtraSince | null): { limits: UsageLimit[]; estimated: boolean } {
  let estimated = false
  const limits = reading.limits.map((l): UsageLimit => {
    const kind = windowOf(l.label)
    const resetsAt = Date.parse(l.resetsAt)
    if (!kind || !Number.isFinite(resetsAt)) return l
    const length = kind === 'session' ? SESSION_WINDOW_MS : WEEK_WINDOW_MS
    if (now >= resetsAt) {
      // The window has reset since the reading: what was sent since the reset.
      const extra = extraSince?.(resetsAt, now)?.[kind] ?? 0
      estimated = true
      return { ...l, percent: Math.min(100, roundUp(Math.max(0, extra))), resetsAt: new Date(nextReset(resetsAt, length, now)).toISOString(), estimated: true }
    }
    const extra = now > reading.at ? (extraSince?.(reading.at, now)?.[kind] ?? 0) : 0
    if (!(extra > 0)) return l
    estimated = true
    return { ...l, percent: Math.max(l.percent, Math.min(100, roundUp(l.percent + extra))), estimated: true }
  })
  return { limits, estimated }
}

// How the meter shows one account (AccountUsage's display fields).
export interface UsageDisplay {
  limits: UsageLimit[] | null
  checkedAt?: number // when the last real reading came
  estimated?: boolean // the numbers include an estimate since then ("~")
  stale?: boolean // no fresh reading lately (a failed or held-back read)
  problem?: 'signin' | null // a login refused twice: "Sign in again for <account>"
  note?: string // the plain tooltip line
}

export interface FailureForDisplay {
  kind: 'rate-limited' | 'transient' | 'auth' | 'expired' | 'signed-out'
  confirmed?: boolean
  retryAt?: number
}

// "just now", "3 min ago", "2 h ago", "3 days ago"
export function agoText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60000))
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

function inText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60000))
  return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`
}

/** The meter's view of one account. `label`: the account's name ("Account #2"). */
export function usageDisplay(o: {
  reading: Reading | null
  now: number
  failure: FailureForDisplay | null
  extraSince: ExtraSince | null
  label: string
}): UsageDisplay {
  const { reading, now, failure, label } = o
  const problem = failure?.kind === 'auth' && failure.confirmed ? 'signin' : null
  const usable = reading && now - reading.at < KEEP_READING_MS && reading.limits.length ? reading : null
  if (!usable) {
    const note =
      problem === 'signin'
        ? `Claude didn't accept ${label}'s login. Sign in again in Settings, Accounts.`
        : failure?.kind === 'signed-out'
          ? `${label} isn't signed in on this computer.`
          : failure
            ? `No usage reading yet for ${label}. ${whyText(failure, now)}`
            : `No usage reading yet for ${label}.`
    return { limits: null, problem, note }
  }
  const { limits, estimated } = estimateLimits(usable, now, o.extraSince)
  const stale = !!failure || now - usable.at >= FRESH_FOR_MS
  const ago = agoText(now - usable.at)
  const parts = [estimated ? `Estimated: last checked ${ago}, plus this computer's use since (rounded up).` : `Last checked ${ago}.`]
  if (problem === 'signin') parts.push(`Claude didn't accept ${label}'s login. Sign in again in Settings, Accounts.`)
  else if (failure) parts.push(whyText(failure, now))
  return { limits, checkedAt: usable.at, estimated, stale, problem, note: parts.join(' ') }
}

function whyText(f: FailureForDisplay, now: number): string {
  const when = f.retryAt && f.retryAt > now ? ` Checking again in ${inText(f.retryAt - now)}.` : ''
  switch (f.kind) {
    case 'rate-limited':
      return `Claude asked for fewer usage checks.${when}`
    case 'transient':
      return `The last check didn't get through.${when}`
    case 'expired':
      return 'Its sign-in is being renewed; if that is refused, you are asked to sign back in.'
    case 'auth':
      return `Claude didn't accept the login.${when}`
    case 'signed-out':
      return 'Not signed in on this computer.'
  }
}

/** "~32%" for an estimate, "32%" for a real reading. */
export function percentText(percent: number, estimated: boolean | undefined): string {
  return `${estimated ? '~' : ''}${Math.round(percent)}%`
}

/** The account line's message when no numbers can be shown. */
export function unavailableText(u: { problem?: 'signin' | null }, label: string, signedOut: boolean): string {
  if (u.problem === 'signin') return `Sign in again for ${label}`
  if (signedOut) return 'Not signed in'
  return 'Usage unavailable'
}
