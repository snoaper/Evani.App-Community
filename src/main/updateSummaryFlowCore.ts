// "What's in this update": the two answers the panel asks for, each with a time limit, so the
// panel never waits on a slow step (owner, 2026-11-18: "The what's in this update needs to work
// better if sometimes doesn't load"). Plain Node (no Electron): tests/updateSummaryFast.test.mjs
// runs it with stubbed facts and a stubbed summary call that hangs or fails.
//
//   quick()  the plain list straight away: no model call. The cached plain-words bullets when
//            there are some, else the commit titles (fallbackBullets), marked `pending` while the
//            nicer summary is still being written. Facts read cheaply (no diff excerpt; the
//            fingerprints only if they come quickly), within QUICK_FACTS_MS.
//   full()   the plain-words summary (one cheap call, as before), within FACTS_MS for the facts
//            and ASK_MS for the call. A call that fails or runs out of time gives the commit
//            titles (summarize never throws) and is remembered for FAILED_FOR_MS, so reopening
//            the window doesn't start the same slow call again; Retry starts it again.
// Every step settles: a time limit rejects with a plain reason, which the panel shows with Retry, and
// stops that step's git reads, so nothing is left running and Retry always starts a fresh read.

import { fallbackBullets, hasChanges, summarize, type UpdateChanges, type UpdateSummary } from '../shared/updateSummary'

export interface SummaryFacts {
  running: string | null
  current: string | null
  changes: UpdateChanges
  key: string
  finished: string[]
}

export interface SummaryLimits {
  quickFactsMs: number // the cheap facts for the plain list
  factsMs: number // the full facts (with the diff excerpt for the call)
  askMs: number // the summary call, from start to answer (choosing its account included)
  failedForMs: number // a failed call isn't started again for this long (Retry still does)
}

export const SUMMARY_LIMITS: SummaryLimits = { quickFactsMs: 8_000, factsMs: 30_000, askMs: 75_000, failedForMs: 3 * 60_000 }

export interface SummaryFlowDeps {
  // `signal` is aborted when its time limit passes: stop the git reads still running (and what they started).
  facts: (quick: boolean, signal: AbortSignal) => Promise<SummaryFacts>
  ask: (prompt: string, signal: AbortSignal) => Promise<string>
  cached: (key: string) => UpdateSummary | undefined
  remember: (facts: SummaryFacts, summary: UpdateSummary) => void
  now?: () => number
  limits?: Partial<SummaryLimits>
}

export interface FlowResult {
  summary: UpdateSummary
  finished: string[]
  pending: boolean // the plain-words summary is still being written (full() will bring it)
}

// `promise`, or a plain error once `ms` have passed (the step itself may go on; its answer is dropped).
export function withLimit<T>(promise: Promise<T>, ms: number, reason: string, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(reason))
    }, ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// One read shared by everyone who asks while it runs (the plain list and the summary ask at the same moment, so
// git is read once, not twice). Each caller passes its own signal: when it aborts, only that caller stops waiting
// (rejecting with its reason); the read itself is stopped once every caller has stopped waiting. A read that has
// settled, or been stopped, is never handed out again: the next ask (Retry) starts a new one.
export function shareInFlight<T>(read: (signal: AbortSignal) => Promise<T>): (signal?: AbortSignal) => Promise<T> {
  let current: { promise: Promise<T>; controller: AbortController; waiting: number } | null = null
  return (signal) => {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (!current || current.controller.signal.aborted) {
      const controller = new AbortController()
      const entry = { promise: read(controller.signal), controller, waiting: 0 }
      current = entry
      const clear = () => {
        if (current === entry) current = null
      }
      entry.promise.then(clear, clear)
    }
    const c = current
    c.waiting++
    return new Promise<T>((resolve, reject) => {
      let left = false
      const leave = () => {
        if (left) return
        left = true
        c.waiting--
        if (c.waiting <= 0 && !c.controller.signal.aborted) {
          c.controller.abort(signal?.reason)
          if (current === c) current = null
        }
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', leave, { once: true })
      c.promise.then(
        (v) => {
          signal?.removeEventListener('abort', leave)
          if (left) return
          left = true
          c.waiting--
          resolve(v)
        },
        (e) => {
          signal?.removeEventListener('abort', leave)
          if (left) return
          left = true
          c.waiting--
          reject(e)
        }
      )
    })
  }
}

export const QUICK_TOO_SLOW ='Reading the changes from git took too long.'
export const FACTS_TOO_SLOW = 'Reading the changes took too long.'
export const ASK_TOO_SLOW = 'The plain-words summary took too long.'

// The same commits and changed files (the cache key without the fingerprints).
export const changesKey = (c: UpdateChanges): string => [c.runningCommit ?? '', c.head ?? '', ...c.uncommitted].join('|')

// The commit titles for these changes, with nothing asked of a model.
export function plainSummary(c: UpdateChanges, key: string, now: number): UpdateSummary {
  const base = { key, commitCount: c.commits.length + c.moreCommits, uncommittedCount: c.uncommitted.length, at: now }
  if (!hasChanges(c)) return { ...base, committed: [], uncommitted: [], source: 'none' }
  return { ...base, ...fallbackBullets(c), source: 'fallback' }
}

export function createSummaryFlow(deps: SummaryFlowDeps) {
  const limits = { ...SUMMARY_LIMITS, ...deps.limits }
  const now = deps.now ?? Date.now
  const failed = new Map<string, { summary: UpdateSummary; at: number }>()
  const inFlight = new Map<string, Promise<UpdateSummary>>()
  // The last good summary for the same commits and changed files: the plain list finds it even
  // when the fingerprints (its cache key) didn't come in time, so reopening the window is instant.
  const byChanges = new Map<string, UpdateSummary>()
  const keep = (c: UpdateChanges, summary: UpdateSummary) => {
    byChanges.delete(changesKey(c))
    byChanges.set(changesKey(c), summary)
    while (byChanges.size > 20) byChanges.delete(byChanges.keys().next().value as string)
  }
  const recentFailure = (key: string): UpdateSummary | undefined => {
    const f = failed.get(key)
    if (f && now() - f.at < limits.failedForMs) return f.summary
    failed.delete(key)
    return undefined
  }

  // The facts within `ms`; past it their git reads are stopped too.
  const factsWithin = (quick: boolean, ms: number, reason: string): Promise<SummaryFacts> => {
    const controller = new AbortController()
    return withLimit(deps.facts(quick, controller.signal), ms, reason, () => controller.abort(new Error(reason)))
  }

  async function quick(): Promise<FlowResult> {
    const f = await factsWithin(true, limits.quickFactsMs, QUICK_TOO_SLOW)
    const hit = deps.cached(f.key) ?? byChanges.get(changesKey(f.changes)) ?? recentFailure(f.key)
    if (hit) return { summary: { ...hit, finished: f.finished }, finished: f.finished, pending: false }
    const summary = plainSummary(f.changes, f.key, now())
    // The full answer is on its way unless there's nothing to describe.
    return { summary: { ...summary, finished: f.finished }, finished: f.finished, pending: summary.source !== 'none' }
  }

  async function full(opts: { retry?: boolean } = {}): Promise<FlowResult> {
    const f = await factsWithin(false, limits.factsMs, FACTS_TOO_SLOW)
    const done = (summary: UpdateSummary): FlowResult => ({ summary: { ...summary, finished: f.finished }, finished: f.finished, pending: false })
    const hit = deps.cached(f.key)
    if (hit) {
      keep(f.changes, hit)
      return done(hit)
    }
    if (opts.retry) failed.delete(f.key)
    const lately = recentFailure(f.key)
    if (lately) return done(lately)
    let run = inFlight.get(f.key)
    if (!run) {
      const ask = (prompt: string) => {
        const controller = new AbortController()
        return withLimit(deps.ask(prompt, controller.signal), limits.askMs, ASK_TOO_SLOW, () => controller.abort(new Error(ASK_TOO_SLOW)))
      }
      run = summarize(f.changes, f.key, ask, now()).then((summary) => {
        // Good results are kept for good; a failed call is kept a short while, then tried again.
        if (summary.source === 'fallback') failed.set(f.key, { summary, at: now() })
        else {
          deps.remember(f, summary)
          keep(f.changes, summary)
        }
        return summary
      })
      inFlight.set(f.key, run)
      const key = f.key
      run.finally(() => inFlight.delete(key)).catch(() => {})
    }
    return done(await run)
  }

  return { quick, full }
}
