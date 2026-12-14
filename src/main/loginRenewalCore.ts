// Is a Claude login that is past its expiry really gone, or just not renewed yet?
//
// Claude Code keeps an account's login on disk with a short-lived token and renews it itself the next
// time it runs on that account (tested 2026-10-23 with a made-up login: a session started on an
// out-of-date login contacts Anthropic's sign-in server at once; an in-date one doesn't). An account
// nothing has run on for a while therefore looks "expired" on disk while its sign-in is fine, and
// `claude auth status` says "signed in" either way: it neither checks nor renews the login.
//
// So before an out-of-date login counts as an expired sign-in, Claude Code gets one chance to renew it:
// usage.ts starts a short session on the account that sends no prompt (loginRenewal.ts). Then:
//  - the login on disk changed and is usable: renewed, nothing to tell the owner;
//  - it is still the same out-of-date login and Anthropic's sign-in server can be reached: the renewal
//    was refused, so the sign-in is really gone ("failed"): the owner is asked to sign back in;
//  - the server can't be reached (a network blip), or something else changed meanwhile: no verdict
//    ("inconclusive"), tried again later.
// One renewal at a time for the whole app, at most every RENEW_RETRY_MS for the same login (every
// RENEW_FAILED_RETRY_MS once it has failed), and only when the existing usage poll asks: no timer here.
//
// Pure: no Electron, no network, no files. usage.ts supplies the renewal, the reachability check and
// the login as it is on disk now (its state and fingerprint; never the token).

import type { LoginInfo } from './usageFetchCore'

const MINUTE = 60_000
export const RENEW_RETRY_MS = 30 * MINUTE
export const RENEW_FAILED_RETRY_MS = 2 * 60 * MINUTE

export type RenewOutcome = 'renewed' | 'failed' | 'inconclusive'

export interface RenewalDeps {
  now(): number
  /** The account's login as it is on disk now (state and fingerprint only). */
  login(account: string): LoginInfo | Promise<LoginInfo>
  /** A short Claude Code session on the account, so it renews its own login. May throw; bounded by the caller. */
  renew(account: string): Promise<void>
  /** Can Anthropic's sign-in server be reached at all (no credentials sent)? */
  reachable(): Promise<boolean>
  /** The verdict for an account may have changed (tell the window). */
  changed?(account: string, outcome: RenewOutcome): void
  log?(account: string, line: string): void
}

interface Attempt {
  stamp: string
  at: number
  outcome: RenewOutcome
}

export class LoginRenewal {
  private last = new Map<string, Attempt>()
  private running: { account: string; done: Promise<void> } | null = null
  private d: RenewalDeps

  constructor(d: RenewalDeps) {
    this.d = d
  }

  /**
   * The account's saved login is past its expiry: have Claude Code renew it, unless that was tried
   * for this same login recently or another renewal is running. Returns the run when one started.
   * Never throws.
   */
  maybeRenew(account: string, login: LoginInfo): Promise<void> | null {
    if (login.state !== 'expired' || !login.stamp || this.running) return null
    const prev = this.last.get(account)
    const now = this.d.now()
    if (prev && prev.stamp === login.stamp && now - prev.at < (prev.outcome === 'failed' ? RENEW_FAILED_RETRY_MS : RENEW_RETRY_MS)) return null
    const done = this.run(account, login.stamp).finally(() => {
      if (this.running?.done === done) this.running = null
    })
    this.running = { account, done }
    return done
  }

  private async run(account: string, stamp: string): Promise<void> {
    try {
      await this.d.renew(account)
    } catch {
      // Judged below by what is on disk: a session that couldn't start renews nothing.
    }
    let outcome: RenewOutcome
    const after = await this.safeLogin(account)
    if (after.state === 'ok' && after.stamp && after.stamp !== stamp) outcome = 'renewed'
    else if (after.state !== 'expired' || after.stamp !== stamp) outcome = 'inconclusive' // signed out or replaced meanwhile
    else outcome = (await this.d.reachable().catch(() => false)) ? 'failed' : 'inconclusive'
    this.last.set(account, { stamp, at: this.d.now(), outcome })
    try {
      this.d.log?.(
        account,
        outcome === 'renewed'
          ? 'login renewed by Claude Code'
          : outcome === 'failed'
            ? 'login renewal refused (Anthropic reachable): sign in again'
            : 'login renewal gave no answer (offline?); trying again later'
      )
    } catch {
      // Logging must never be the thing that fails.
    }
    try {
      this.d.changed?.(account, outcome)
    } catch {
      // A listener's problem isn't the renewal's.
    }
  }

  private async safeLogin(account: string): Promise<LoginInfo> {
    try {
      return await this.d.login(account)
    } catch {
      return { state: 'none', stamp: null }
    }
  }

  /** The latest renewal of exactly this saved login was refused while Anthropic could be reached. */
  failed(account: string, login: LoginInfo): boolean {
    const prev = this.last.get(account)
    return !!prev && prev.outcome === 'failed' && login.state === 'expired' && !!login.stamp && prev.stamp === login.stamp
  }

  /** A failed renewal is on record for the account (cheap: no login read). */
  hasFailure(account: string): boolean {
    return this.last.get(account)?.outcome === 'failed'
  }

  /** A renewal for the account is running now. */
  renewing(account: string): boolean {
    return this.running?.account === account
  }

  /** The account was signed in again: forget what was tried. */
  forget(account: string): void {
    this.last.delete(account)
  }
}
