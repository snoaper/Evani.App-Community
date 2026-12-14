// The plan usage endpoint's gate: one per Claude account, shared by everything
// in the app that wants a reading (the sidebar in every window, the forecast,
// the cost books, Tess, the scheduler, the usage pause, the reset read). It
// decides whether a request may go out now, joins callers onto one request
// already on its way, and after a refusal waits as long as it was asked to
// (and longer each time), so Evani.App stays well inside the endpoint's rate
// limit. Between readings the meter shows an estimate (shared/usageEstimate.ts).
//
// Why these numbers: the endpoint is rate limited per login, and the same login
// is also used by Claude Code itself (its /usage, the Agent SDK's usage call),
// so Evani.App keeps to a small share of it. Before this gate an account with
// workers but no orchestrator was read every 2 minutes plus a reset read (about
// 34 an hour); readings now come at most every 5 minutes while busy and every
// 15 while idle, never more than 12 requests an hour per account in all, with
// at least a minute between any two (the reset read straight after a reading
// excepted). A "too many requests" waits for Retry-After or 5 minutes, doubling
// up to an hour, with a random 0-20% added so accounts don't line up again.
//
// Pure: no Electron, no network, no files. usage.ts supplies the requests.

export const MINUTE = 60_000

export const USAGE_RATE = {
  busyEveryMs: 5 * MINUTE, // Claude Code is working on this account
  busyWithHeadersEveryMs: 10 * MINUTE, // ...and its responses already keep the session and week current
  idleEveryMs: 15 * MINUTE,
  floorMs: MINUTE, // never two requests closer than this, even when asked to hurry
  maxPerHour: 12, // every request for one account, of any kind, in any hour
  rateLimitedFirstMs: 5 * MINUTE,
  rateLimitedMaxMs: 60 * MINUTE,
  transientFirstMs: MINUTE,
  transientMaxMs: 15 * MINUTE,
  authSuspectMs: 5 * MINUTE, // one refused login: try once more after this
  authRetryMs: 30 * MINUTE, // a login refused twice, or expired: tried again this often, or as soon as it changes
  jitter: 0.2
}
export type UsageRate = typeof USAGE_RATE

// Why a request didn't give a reading.
export type UsageFailure =
  | { kind: 'rate-limited'; status: 429; retryAfterMs?: number }
  | { kind: 'transient'; status?: number; reason: string } // no connection, a timeout, a server error
  | { kind: 'auth'; status: number } // 401/403 for a login that hasn't expired
  | { kind: 'expired' } // the login is past its expiry: Claude Code renews it next time it runs on this account
  | { kind: 'signed-out' } // no login for this account on this computer

export type UsageOutcome<T> = { ok: true; value: T } | { ok: false; failure: UsageFailure }

// The latest failure as the meter shows it. `confirmed` only for a login refused
// twice in a row (once can be a renewal racing the read).
export interface FailureNote {
  kind: UsageFailure['kind']
  status?: number
  at: number
  retryAt: number
  count: number
  confirmed: boolean
}

// The login as usage.ts found it just now: whether it can be used, and a
// fingerprint that changes when Claude Code renews it (never the token itself).
export interface LoginInfo {
  state: 'ok' | 'expired' | 'none'
  stamp: string | null
}

export interface AttemptOptions {
  lane: 'reading' | 'reset'
  everyMs: number // how fresh a reading is fresh enough (the reading lane)
  lastOkAt: number // the latest reading (any source)
  force?: boolean // the usage pause: a reading newer than lastOkAt is needed now (still within the floor, budget and waits)
  followUp?: boolean // the reset read straight after a reading: not held by the floor
  login: LoginInfo
}

export type Attempt<T> = { sent: true; outcome: UsageOutcome<T> } | { sent: false; why: string; until: number }

interface State {
  sent: number[] // request times within the last hour
  lastSentAt: number
  lastTriedAt: number // the latest attempt that got past the waits (sent, or found no usable login)
  retryAt: number
  rateBackoff: number
  transientBackoff: number
  authCount: number
  authStamp: string | null // the login's fingerprint when it was last refused or found expired
  failure: FailureNote | null
  inflight: Map<string, Promise<Attempt<unknown>>>
}

const HOUR = 60 * MINUTE

export class UsageGate {
  private states = new Map<string, State>()

  private d: { now(): number; random(): number; log?(account: string, line: string): void }
  private rate: UsageRate

  constructor(d: { now(): number; random(): number; log?(account: string, line: string): void }, rate: UsageRate = USAGE_RATE) {
    this.d = d
    this.rate = rate
  }

  private st(account: string): State {
    let s = this.states.get(account)
    if (!s) {
      s = { sent: [], lastSentAt: 0, lastTriedAt: 0, retryAt: 0, rateBackoff: 0, transientBackoff: 0, authCount: 0, authStamp: null, failure: null, inflight: new Map() }
      this.states.set(account, s)
    }
    return s
  }

  /** The latest failure for an account (null after a reading). */
  failure(account: string): FailureNote | null {
    return this.st(account).failure
  }

  /**
   * True when the account's noted login problem (refused, expired or signed out) is over: the login
   * on disk is usable and is not the one that failed (Claude Code renewed it, or it was signed in again).
   */
  loginRenewed(account: string, login: LoginInfo): boolean {
    const f = this.st(account).failure
    if (!f || login.state !== 'ok') return false
    if (f.kind === 'signed-out') return true
    return (f.kind === 'auth' || f.kind === 'expired') && !!login.stamp && login.stamp !== this.st(account).authStamp
  }

  /** Forget a noted login problem now (the account was signed in again), so the next read isn't held back by it. */
  clearLoginFailure(account: string): void {
    const s = this.st(account)
    if (s.failure && (s.failure.kind === 'auth' || s.failure.kind === 'expired' || s.failure.kind === 'signed-out')) {
      s.failure = null
      s.retryAt = 0
      s.lastTriedAt = 0 // the next ask reads at once, not after the usual interval
      s.authCount = 0
      s.authStamp = null
    }
  }

  /** Requests sent for an account in the last hour. */
  sentLastHour(account: string): number {
    const s = this.st(account)
    const now = this.d.now()
    s.sent = s.sent.filter((t) => now - t < HOUR)
    return s.sent.length
  }

  /** A request already on its way for this account and lane, if any. */
  inflight(account: string, lane: AttemptOptions['lane']): Promise<Attempt<unknown>> | null {
    return this.st(account).inflight.get(lane) ?? null
  }

  /** Why a request can't go out now (null: it can). */
  private blocked(s: State, o: AttemptOptions, now: number): { why: string; until: number } | null {
    // A login that was refused or had expired, and has been renewed since: read again now.
    const renewed =
      !!s.failure && (s.failure.kind === 'auth' || s.failure.kind === 'expired') && o.login.state === 'ok' && !!o.login.stamp && o.login.stamp !== s.authStamp
    if (renewed) s.retryAt = Math.min(s.retryAt, now)
    // A login refused once is tried once more after a short wait, whatever the interval.
    const confirming = s.failure?.kind === 'auth' && !s.failure.confirmed
    if (o.lane === 'reading' && !o.force && !renewed && !confirming) {
      const since = Math.max(o.lastOkAt, s.lastTriedAt)
      if (now - since < o.everyMs) return { why: 'fresh enough', until: since + o.everyMs }
    }
    if (o.login.state !== 'ok') return null // nothing is sent; the attempt notes why
    if (now < s.retryAt) return { why: s.failure ? `waiting after ${s.failure.kind}` : 'waiting', until: s.retryAt }
    if (!o.followUp && now - s.lastSentAt < this.rate.floorMs) return { why: 'too soon after the last request', until: s.lastSentAt + this.rate.floorMs }
    s.sent = s.sent.filter((t) => now - t < HOUR)
    if (s.sent.length >= this.rate.maxPerHour) return { why: 'hourly budget used', until: s.sent[0] + HOUR }
    return null
  }

  /**
   * Ask for a reading through the gate. Callers asking while a request for the
   * same account and lane is on its way share it. `send` makes one request.
   */
  attempt<T>(account: string, o: AttemptOptions, send: () => Promise<UsageOutcome<T>>): Promise<Attempt<T>> {
    const s = this.st(account)
    const running = s.inflight.get(o.lane)
    if (running) return running as Promise<Attempt<T>>
    const now = this.d.now()
    const stop = this.blocked(s, o, now)
    if (stop) return Promise.resolve({ sent: false, ...stop })
    if (o.lane === 'reading') s.lastTriedAt = now
    if (o.login.state !== 'ok') {
      // Nothing can be sent without a usable login: note why (no request, so no budget used).
      const failure: UsageFailure = o.login.state === 'expired' ? { kind: 'expired' } : { kind: 'signed-out' }
      this.note(account, s, failure, o.login, now)
      return Promise.resolve({ sent: false, why: failure.kind, until: s.retryAt })
    }
    s.lastSentAt = now
    s.sent.push(now)
    const p: Promise<Attempt<T>> = send()
      .catch((e): UsageOutcome<T> => ({ ok: false, failure: { kind: 'transient', reason: (e as Error)?.message || 'failed' } }))
      .then((outcome) => {
        if (outcome.ok) this.succeeded(s)
        else this.note(account, s, outcome.failure, o.login, this.d.now())
        return { sent: true as const, outcome }
      })
      .finally(() => s.inflight.delete(o.lane))
    s.inflight.set(o.lane, p as Promise<Attempt<unknown>>)
    return p
  }

  /** A reading arrived some other way (an orchestrator's or worker's response headers): nothing to wait for. */
  noteReading(account: string): void {
    const s = this.st(account)
    // Headers don't prove the endpoint has forgiven a "too many requests", so only a login problem clears.
    if (s.failure && (s.failure.kind === 'expired' || s.failure.kind === 'signed-out')) s.failure = null
  }

  private succeeded(s: State): void {
    s.failure = null
    s.retryAt = 0
    s.rateBackoff = 0
    s.transientBackoff = 0
    s.authCount = 0
    s.authStamp = null
  }

  private jittered(ms: number): number {
    return Math.round(ms * (1 + this.rate.jitter * Math.min(1, Math.max(0, this.d.random()))))
  }

  private note(account: string, s: State, f: UsageFailure, login: LoginInfo, now: number): void {
    const r = this.rate
    let wait = 0
    let confirmed = false
    if (f.kind === 'rate-limited') {
      s.rateBackoff = s.rateBackoff ? Math.min(r.rateLimitedMaxMs, s.rateBackoff * 2) : r.rateLimitedFirstMs
      wait = this.jittered(Math.max(s.rateBackoff, f.retryAfterMs ?? 0))
    } else if (f.kind === 'transient') {
      s.transientBackoff = s.transientBackoff ? Math.min(r.transientMaxMs, s.transientBackoff * 2) : r.transientFirstMs
      wait = this.jittered(s.transientBackoff)
    } else if (f.kind === 'auth') {
      s.authCount = s.authStamp === login.stamp ? s.authCount + 1 : 1
      s.authStamp = login.stamp
      confirmed = s.authCount >= 2
      wait = confirmed ? r.authRetryMs : r.authSuspectMs
    } else if (f.kind === 'expired') {
      s.authStamp = login.stamp
      wait = r.authRetryMs
    } else {
      wait = 0 // signed out: looked at again on every attempt (reading a file, nothing sent)
    }
    s.retryAt = now + wait
    const prev = s.failure
    const same = prev && prev.kind === f.kind
    s.failure = { kind: f.kind, status: 'status' in f ? f.status : undefined, at: now, retryAt: s.retryAt, count: same ? prev.count + 1 : 1, confirmed }
    // One line per failure, only when something changed for the expired and signed-out notes (they repeat quietly).
    if ((f.kind === 'expired' || f.kind === 'signed-out') && same) return
    const what =
      f.kind === 'rate-limited'
        ? `429 too many requests${f.retryAfterMs ? ` (Retry-After ${Math.round(f.retryAfterMs / 1000)}s)` : ''}`
        : f.kind === 'transient'
          ? `${f.status ? `HTTP ${f.status}` : 'no answer'}: ${f.reason}`
          : f.kind === 'auth'
            ? `HTTP ${f.status}: login refused${confirmed ? ' twice (sign in again)' : ' (trying once more)'}`
            : f.kind === 'expired'
              ? 'login expired; not asking until Claude Code renews it'
              : 'not signed in'
    try {
      this.d.log?.(account, `usage read failed: ${what}; next try in ${Math.round(wait / 1000)}s`)
    } catch {
      // Logging must never be the thing that fails.
    }
  }
}
