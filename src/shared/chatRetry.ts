// The chat's engine (Claude Code, or Codex for an OpenAI chat) didn't answer in time: Evani.App tries again by
// itself until it answers or the owner presses Stop (see REPO-46).
//
//   retryDelay       how long to wait before the next try: quick at first, then spaced out to a 2-minute ceiling
//   usageWait        a used-up account waits for its reset instead of trying over and over
//   codexRetryCause  which of an OpenAI chat's start-up holds a fresh start can fix
//   retryLine        the live line in the chat: cause, try number, countdown (the Stop button sits next to it)
//
// The controller that runs the tries is main/chatRetryCore.ts; chat.ts wires it to the real engines.
// Pure (tests/chatRetry.test.mjs).

import type { UsageLimit } from './types'
import { claudeLimitApplies, claudeLimitsAt, claudeLimitWords } from './claudeUsage'

// Why the engine didn't answer, as far as Evani.App can tell.
//   no-answer  it started but never answered (the one-minute watchdog)
//   crashed    it stopped by itself before answering
//   offline    this PC has no internet: no engine is started until it is back
//   usage      the account's limit is used up: the next try waits for its reset
export type ChatRetryCause = 'no-answer' | 'crashed' | 'offline' | 'usage'

// What the chat shows while it retries (ClaudeReadiness.retry).
export interface ChatRetryView {
  count: number // tries made so far (0 before the first)
  phase: 'waiting' | 'trying' // waiting for the next try (nextAt), or a try runs now
  nextAt?: number
  cause: ChatRetryCause
  engine: string // 'Claude Code' or 'Codex'
  resetsAt?: number // usage: when the limit resets
  limit?: string // usage: which limit, in plain words ("weekly", "Fable weekly")
}

// Quick first tries, then spaced out: 5 s, 10 s, 20 s, 40 s, 60 s, then every 2 minutes, with no limit on the
// number of tries. Each try also waits up to a minute for the engine to answer (STARTUP_TIMEOUT_MS).
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000]
export const RETRY_CEILING_MS = 120_000
export function retryDelay(triesMade: number): number {
  return triesMade < RETRY_DELAYS_MS.length ? RETRY_DELAYS_MS[Math.max(0, triesMade)] : RETRY_CEILING_MS
}

// No internet: checked again every 15 s; no engine starts until it is back.
export const OFFLINE_RECHECK_MS = 15_000

// A used-up limit: the next try is just after its reset (30 s later), never sooner than a minute and never more
// than 30 minutes away (a fresh usage reading, or a move to another account by the bundle's own rules, may free it
// sooner). Never a tight loop against the limit.
export const USAGE_AFTER_RESET_MS = 30_000
export const USAGE_WAIT_MIN_MS = 60_000
export const USAGE_WAIT_MAX_MS = 30 * 60_000
export function usageWait(resetsAt: number | undefined, now: number): number {
  if (resetsAt === undefined || !Number.isFinite(resetsAt)) return USAGE_WAIT_MAX_MS
  return Math.min(USAGE_WAIT_MAX_MS, Math.max(USAGE_WAIT_MIN_MS, resetsAt - now + USAGE_AFTER_RESET_MS))
}

// An OpenAI chat's start-up hold (codexChatRuntimeCore.ts): retried only when a fresh start can help and nothing
// was handed to Codex yet (no 'ready' seen in this start). Never a sign-in, a usage limit, a protocol fault, a
// missing program, a model it no longer lists, or a message whose delivery is uncertain.
export function codexRetryCause(reason: string, o: { signedOut?: boolean; cause?: string; readySeen: boolean }): Exclude<ChatRetryCause, 'offline' | 'usage'> | null {
  if (o.readySeen || o.signedOut || o.cause === 'usage' || o.cause === 'protocol') return null
  if (/after accepting|uncertain|may have|ENOENT|EACCES|EPERM|EINVAL|did not list|incomplete list|verified Codex version|rejected/i.test(reason)) return null
  if (/did not answer .* in time|did not finish starting|did not reopen the saved chat|could not start or resume/i.test(reason)) return 'no-answer'
  if (/^Codex stopped|lost its connection to Codex|could not stop the stalled Codex/i.test(reason)) return 'crashed'
  return null
}

// A Claude Code start that ended before it answered: retried, unless retrying can't help (it isn't installed, or its
// sign-in was refused: that one shows the sign-in card instead).
export function claudeCrashRetries(failureText: string, signedOut: boolean): boolean {
  if (signedOut) return false
  return !/ENOENT|not found|cannot find|is not recognized/i.test(failureText)
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000))
function waitWords(ms: number): string {
  const s = seconds(ms)
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} h`
}

export interface RetryLine {
  text: string // the whole line, for its tooltip and screen readers
  head: string // what is wrong, in plain words
  tries: string // "try 3", "check 4"
  next?: string // "next try in 20 s"
}

// The live line: "Claude Code isn't answering. Trying again (try 3)… next try in 20 s". `when` writes a reset time.
export function retryLine(v: ChatRetryView, now: number, when: (at: number) => string = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })): RetryLine {
  const n = v.phase === 'trying' ? Math.max(1, v.count) : v.count + 1
  const left = v.phase === 'waiting' && v.nextAt !== undefined ? v.nextAt - now : undefined
  let head: string, doing: string, tries: string, next: string | undefined
  switch (v.cause) {
    case 'offline':
      head = 'No internet connection'
      doing = 'Waiting for it to come back'
      tries = `check ${n}`
      next = left !== undefined ? `next check in ${waitWords(left)}` : undefined
      break
    case 'usage': {
      const limit = v.limit ? `${v.limit} limit` : 'usage limit'
      head = `This account’s ${limit} is used up${v.resetsAt ? `; it resets at ${when(v.resetsAt)}` : ''}`
      doing = 'Trying again then'
      tries = `try ${n}`
      next = left !== undefined ? `next try in ${waitWords(left)}` : undefined
      break
    }
    case 'crashed':
      head = `${v.engine} stopped unexpectedly`
      doing = 'Restarting it'
      tries = `try ${n}`
      next = left !== undefined ? `next try in ${waitWords(left)}` : undefined
      break
    default:
      head = `${v.engine} isn’t answering`
      doing = 'Trying again'
      tries = `try ${n}`
      next = left !== undefined ? `next try in ${waitWords(left)}` : undefined
  }
  const text = `${head}. ${doing} (${tries})…${next ? ` ${next}` : ''}`
  return { text, head: `${head}. ${doing}`, tries, ...(next ? { next } : {}) }
}

// After the owner's Stop: the chat says so, and nothing starts again by itself; Try again, or a new message of his
// own, starts it (his own sends are never held back).
export function stoppedReason(engine: string): string {
  return `You stopped the retries: ${engine} didn’t answer, so your message wasn’t answered. Press Try again, or send a message, to start it again.`
}
export const STOPPED_NOTE = 'Not answered: you stopped the retries'

// The account's limit that keeps this chat from starting, if one is used up now (a model's own weekly share counts
// only for that model), with its reset time; null when it has room or nothing is known. From the usage meter's last
// reading (main/usage.ts usageForEligibility): no extra usage read is made for a retry.
export function usedUpLimit(limits: readonly UsageLimit[] | null | undefined, model: string | undefined, now: number): { resetsAt?: number; limit: string } | null {
  const applicable = claudeLimitsAt((limits ?? []).filter((l) => claudeLimitApplies(l, model)), now)
  const used = applicable.filter((l) => Number.isFinite(l.percent) && l.percent >= 100)
    .map((l) => ({ l, at: Date.parse(l.resetsAt) }))
    .filter(({ at }) => !Number.isFinite(at) || at > now)
  if (!used.length) return null
  // The one that resets last is the one that holds it.
  const last = used.reduce((a, b) => (Number.isFinite(b.at) && (!Number.isFinite(a.at) || b.at > a.at) ? b : a))
  return { ...(Number.isFinite(last.at) ? { resetsAt: last.at } : {}), limit: claudeLimitWords(last.l) }
}

// The messages a retry carries to the next start: what was carried before, then what the stalled engine was handed,
// then what it never read, each once (by its id), in order. Never twice: a message's id is how the engine, the send
// queue and the transcript know it.
export function mergeCarry<M extends { uuid?: unknown }>(...lists: (readonly M[] | null | undefined)[]): M[] {
  const seen = new Set<string>()
  const out: M[] = []
  for (const list of lists) for (const m of list ?? []) {
    const id = m.uuid === undefined || m.uuid === null ? '' : String(m.uuid)
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    out.push(m)
  }
  return out
}

// Those the engine's transcript shows it had already received stay out of the next start.
export function withoutReceived<M extends { uuid?: unknown }>(carry: readonly M[] | null | undefined, received: ReadonlySet<string>): M[] {
  return (carry ?? []).filter((m) => !received.has(String(m.uuid ?? '')))
}
