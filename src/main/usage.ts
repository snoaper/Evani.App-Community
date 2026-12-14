// Your Claude plan usage: the same numbers as /usage in Claude Code.
//
// Where the numbers come from, best first:
//  1. While an orchestrator is running, the Claude Agent SDK: its rate limit
//     events carry the session and weekly limits from the headers of every API
//     response (free and live), and its usage call returns every limit plus
//     Claude Code's share of the week, through Claude Code itself.
//  2. Otherwise the plan usage endpoint, with the login Claude Code already
//     keeps on this computer. That token is only ever sent to api.anthropic.com
//     and never logged.
// Both full reads (the SDK's usage call and the endpoint) hit the same rate
// limited endpoint, and Claude Code itself reads it with the same login, so
// every request for an account goes through one gate shared by the whole app
// (usageFetchCore.ts): readings at most every 5 minutes while Claude Code is
// busy with that account (10 while its response headers keep the session and
// week current), every 15 while idle, never more than 12 requests an hour, and
// after a "too many requests" as long as it asks, and longer each time.
// Between readings the meter adds an estimate of this computer's own use since
// (setUsageEstimator, from agentUsage.ts; shared/usageEstimate.ts), and the
// last reading is kept on disk so it survives a restart (startUsageStore).
// A login past its expiry isn't sent at all: Claude Code renews it next time it
// runs on that account, and the next reading follows as soon as it has.
//
// Each Claude account (see accountDirs.ts) has its own limits, so everything
// here is kept per account: its readings, its back-off, its login and the
// orchestrators running on it. `account` defaults to Account 1 everywhere.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { UsageLimit } from '../shared/types'
import type { UsageSource } from '../shared/usageHistory'
import { DEFAULT_ACCOUNT, configDirFor, isClaudeKeyAccount } from './accountDirs'
import { parseResetStatus, resetShape, resetUsedBetween, type ResetStatus } from '../shared/usageReset'
import { UsageGate, USAGE_RATE, type LoginInfo, type UsageFailure, type UsageOutcome } from './usageFetchCore'
import { usageDisplay, type ExtraSince, type UsageDisplay } from '../shared/usageEstimate'
import { CLAUDE_PLACEMENT_REREAD_MS, claudeEligibilitySnapshot, claudeLimitModel, claudeModelRefusal, claudeModelWindow, claudeNeedsReread, mergeClaudeLimits, parseClaudeUsage, type ClaudeUsageSnapshot } from '../shared/claudeUsage'
import { LoginRenewal, type RenewOutcome } from './loginRenewalCore'
import type { SignInProblem } from '../shared/signInAlert'

// The login Claude Code keeps for an account: the token (only ever sent to
// api.anthropic.com), whether it can be used, and a fingerprint that changes
// when Claude Code renews it (kept in memory to notice the renewal; never the token).
interface Login {
  token: string | null
  info: LoginInfo
}

const EXPIRY_MARGIN = 60 * 1000 // a token this close to its expiry counts as expired

const runKeychain = promisify(execFile)
function keychainArgs(account: string, dir: string): string[] {
  const own = account !== DEFAULT_ACCOUNT || !!process.env.CLAUDE_CONFIG_DIR
  const suffix = own ? `-${crypto.createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)}` : ''
  return ['find-generic-password', '-s', `Claude Code-credentials${suffix}`, '-w']
}

function parseLogin(raw: string): Login {
  try {
    const oauth = JSON.parse(raw).claudeAiOauth
    const token: unknown = oauth?.accessToken
    if (typeof token !== 'string' || !token) return { token: null, info: { state: 'none', stamp: null } }
    const stamp = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16)
    const expiresAt = Number(oauth?.expiresAt)
    const expired = Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt - EXPIRY_MARGIN <= Date.now()
    return { token, info: { state: expired ? 'expired' : 'ok', stamp } }
  } catch {
    return { token: null, info: { state: 'none', stamp: null } }
  }
}

// Share only concurrent reads. A later refresh must see the latest login,
// and an account reconnected during a read must never use its old result.
const readingLogin = new Map<string, { dir: string; promise: Promise<Login> }>()
async function loginSoon(account: string): Promise<Login> {
  const dir = configDirFor(account)
  const active = readingLogin.get(account)
  if (active?.dir === dir) return active.promise
  const read = async () => {
    try {
      const raw = process.platform === 'darwin'
        ? (await runKeychain('security', keychainArgs(account, dir), { encoding: 'utf8', timeout: 5000, windowsHide: true })).stdout
        : await fs.promises.readFile(path.join(dir, '.credentials.json'), 'utf8')
      return parseLogin(raw)
    } catch { return parseLogin('') }
  }
  const pending = read().then((result): Login | Promise<Login> => {
    if (readingLogin.get(account)?.promise !== pending || dir !== configDirFor(account)) return loginSoon(account)
    return result
  }).finally(() => {
    if (readingLogin.get(account)?.promise === pending) readingLogin.delete(account)
  })
  readingLogin.set(account, { dir, promise: pending })
  return pending
}

const MINUTE = 60 * 1000
const ACTIVE_FOR = 10 * MINUTE // "busy": Claude Code used on this computer this recently
const STALE_MS = 30 * MINUTE // how old a last answer can be for lastUsage() and getUsage()
const SDK_TIMEOUT = 20 * 1000
const ENDPOINT_TIMEOUT = 20 * 1000

// One account's meter. last.at: the latest update of any kind; last.fullAt:
// the latest complete answer (the SDK's usage call or the endpoint).
interface Meter {
  account: string
  last: { at: number; fullAt: number; limits: UsageLimit[] } | null
  headersAt: number
  activeAt: number
  lastShare: number | undefined
  lastError: string | null
  // One-off usage reset (see "3." below): the last good answer, when it came,
  // and the last attempt to ask.
  reset: ResetStatus | null
  resetAt: number
  resetAttemptAt: number
  resetBackoffUntil: number // after "too many requests": no read, forced or not, before this
  resetPending: Promise<ResetStatus | null> | null
}

const meters = new Map<string, Meter>()

function meterFor(account: string = DEFAULT_ACCOUNT): Meter {
  let m = meters.get(account)
  if (!m) {
    m = { account, last: null, headersAt: 0, activeAt: 0, lastShare: undefined, lastError: null, reset: null, resetAt: 0, resetAttemptAt: 0, resetBackoffUntil: 0, resetPending: null }
    const saved = stored?.[account]
    if (saved) {
      m.last = { at: saved.at, fullAt: saved.fullAt, limits: saved.limits }
      m.lastShare = saved.share
    }
    meters.set(account, m)
  }
  return m
}

// ---- The gate, the log and the kept readings ----

// Every request for an account's usage, of any kind, goes through this one gate (usageFetchCore.ts).
const RATE = USAGE_RATE
const gate = new UsageGate({ now: () => Date.now(), random: () => Math.random(), log: (account, line) => logUsage(account, line) }, RATE)

let usageLog: ((line: string) => void) | null = null
let labelOf: (account: string) => string = (account) => account
// One line per failed read: the account's name, the status, when it's tried again. Never a token.
function logUsage(account: string, line: string): void {
  try {
    usageLog?.(`${labelOf(account)} (${account}): ${line}`)
  } catch {
    // Logging must never be the thing that fails.
  }
}
export function setUsageLog(log: ((line: string) => void) | null, label?: (account: string) => string): void {
  usageLog = log
  if (label) labelOf = label
}

// The last reading of every account, kept in userData/usage-last.json so the
// meter has numbers straight after a restart (shown as not fresh until a new reading).
interface Kept {
  at: number
  fullAt: number
  limits: UsageLimit[]
  share?: number
}
let storeFile: string | null = null
let stored: Record<string, Kept> | null = null
let saveTimer: NodeJS.Timeout | null = null
const SAVE_DELAY = 30 * 1000

const LOG_MAX_BYTES = 256 * 1024

// dir: where to keep the last readings (userData), or null for memory only.
// With a dir, failed reads are logged to dir/logs/usage.log under the account's
// name from `label` (status, retry time; never a token).
export function startUsageStore(dir: string | null, label?: (account: string) => string): void {
  storeFile = dir ? path.join(dir, 'usage-last.json') : null
  stored = {}
  if (dir) {
    const file = path.join(dir, 'logs', 'usage.log')
    setUsageLog((line) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`)
        fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
      } catch {
        // Logging must never be the thing that fails.
      }
    }, label)
  }
  if (!storeFile) return
  try {
    const data = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    const ok = (k: any): k is Kept => !!k && typeof k.at === 'number' && typeof k.fullAt === 'number' && Array.isArray(k.limits)
    for (const [account, k] of Object.entries(data?.accounts ?? {})) if (ok(k)) stored[account] = k
  } catch {
    // Nothing kept yet.
  }
  for (const [account, k] of Object.entries(stored)) {
    const m = meters.get(account)
    if (m && (!m.last || m.last.at < k.at)) {
      m.last = { at: k.at, fullAt: k.fullAt, limits: k.limits }
      m.lastShare ??= k.share
    }
  }
}

function keep(m: Meter, now: boolean): void {
  if (!storeFile || !m.last) return
  stored ??= {}
  stored[m.account] = { at: m.last.at, fullAt: m.last.fullAt, limits: m.last.limits, ...(m.lastShare != null ? { share: m.lastShare } : {}) }
  const write = () => {
    saveTimer = null
    if (!storeFile || !stored) return
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true })
      fs.writeFileSync(`${storeFile}.tmp`, JSON.stringify({ version: 1, accounts: stored }))
      fs.renameSync(`${storeFile}.tmp`, storeFile)
    } catch {
      // Kept in memory; written next time.
    }
  }
  if (now) {
    if (saveTimer) clearTimeout(saveTimer)
    write()
  } else if (!saveTimer) {
    saveTimer = setTimeout(write, SAVE_DELAY)
    saveTimer.unref?.()
  }
}

// What this computer sent on an account between two times, as percent of its
// session and week limits (agentUsage.ts registers it; null: not known).
type Estimator = (account: string, from: number, to: number) => { session: number; week: number } | null
let estimator: Estimator | null = null
export function setUsageEstimator(fn: Estimator | null): void {
  estimator = fn
}

// claudeCodeShare: the part of this week's use that was Claude Code (0-1), when
// known (the rest is chats, Cowork and so on). account: whose limits these are.
type UsageListener = (limits: UsageLimit[], at: number, claudeCodeShare: number | undefined, source: UsageSource, account: string) => void
const listeners: { listener: UsageListener; allAccounts: boolean }[] = []

// Called with every fresh reading, from any source: Account 1's only, unless
// allAccounts (then check `account`).
export function onUsage(listener: UsageListener, options: { allAccounts?: boolean } = {}): void {
  listeners.push({ listener, allAccounts: !!options.allAccounts })
}

// An account's request was refused because one of its limits is used up. A refusal for one model's own
// limit (Fable's weekly share: shared/claudeUsage.ts claudeModelRefusal) stops only that model there, so
// it reaches only listeners that ask for it ({ models: true }); it is kept in the reading as that model's
// limit at 100%, which is what placement reads. (2026-11-10: a Fable refusal marked #3 "limit reached"
// for every model, and the usage pause filed it as the 5-hour session.)
type LimitListener = (account: string, info: unknown) => void
const limitListeners: { listener: LimitListener; models: boolean }[] = []
export function onRateLimited(listener: LimitListener, options: { models?: boolean } = {}): void {
  limitListeners.push({ listener, models: !!options.models })
}
// After a refusal the account is read again soon, and once more just after the refused window ends, so a
// reset, a usage top-up or the window rolling over is seen without waiting for the next start or poll
// (the owner, 2026-11-10: "I reset my fable 5 usage but it is not getting picked up"). Through the gate as
// always (its floor, hourly budget and any wait apply); one pending read of each kind per account.
export const REFUSAL_REREAD_MS = 2 * 60_000
const rereads = new Map<string, { soon?: ReturnType<typeof setTimeout>; atReset?: ReturnType<typeof setTimeout>; resetAt?: number }>()
function rereadAfterRefusal(account: string, resetAt: number | undefined): void {
  if (isClaudeKeyAccount(account)) return
  const r = rereads.get(account) ?? {}
  rereads.set(account, r)
  const read = () => void freshUsage(account, Date.now() - 1000).catch(() => {})
  if (!r.soon) {
    r.soon = setTimeout(() => { r.soon = undefined; read() }, REFUSAL_REREAD_MS)
    r.soon.unref?.()
  }
  const wait = resetAt !== undefined ? resetAt + 30_000 - Date.now() : NaN
  if (Number.isFinite(wait) && wait > 0 && wait < 24 * 3600_000 && r.resetAt !== resetAt) {
    if (r.atReset) clearTimeout(r.atReset)
    r.resetAt = resetAt
    r.atReset = setTimeout(() => { r.atReset = undefined; r.resetAt = undefined; read() }, wait)
    r.atReset.unref?.()
  }
}
export const pendingRefusalRereads = (account: string): { soon: boolean; atReset?: number } => {
  const r = rereads.get(account)
  return { soon: !!r?.soon, ...(r?.atReset && r.resetAt ? { atReset: r.resetAt } : {}) }
}

// The last model-only refusal per account: which model, and until when (placementRefused reads it).
const modelRefusals = new Map<string, { at: number; model: string; until?: number }>()
export function lastModelRefusal(account: string, now = Date.now(), within = 10 * 60_000): { model: string; until?: number } | undefined {
  const r = modelRefusals.get(account)
  return r && now - r.at <= within ? { model: r.model, ...(r.until ? { until: r.until } : {}) } : undefined
}

// The running orchestrators' SDK queries and their accounts (chat.ts registers this).
type LiveQuery = { query: Query; busy: boolean; account?: string }
let liveQueries: () => LiveQuery[] = () => []
export function setLiveUsageSource(source: () => LiveQuery[]): void {
  liveQueries = source
}

function liveFor(account: string): LiveQuery[] {
  try {
    return liveQueries().filter((q) => (q.account ?? DEFAULT_ACCOUNT) === account)
  } catch {
    return []
  }
}

// Claude Code is being used on this computer with this account (transcripts grew, a response came back).
export function markUsageActive(account: string = DEFAULT_ACCOUNT): void {
  meterFor(account).activeAt = Date.now()
}

// Why the last attempt to read an account's plan usage failed, if it did.
export function lastUsageError(account: string = DEFAULT_ACCOUNT): string | null {
  return meterFor(account).lastError
}

// An account's one-off usage reset, as the last answer showed it (null: not
// known, or that answer is too old). Read only; see shared/usageReset.ts.
export function lastResetStatus(account: string = DEFAULT_ACCOUNT): ResetStatus | null {
  const m = meterFor(account)
  return m.reset && Date.now() - m.resetAt < RESET_STALE ? m.reset : null
}

// An account's latest reading, without asking for a new one (null if none or too old).
export function lastUsage(account: string = DEFAULT_ACCOUNT): { limits: UsageLimit[]; at: number } | null {
  const m = meterFor(account)
  return m.last && Date.now() - m.last.at < STALE_MS ? { limits: m.last.limits, at: m.last.at } : null
}

// Why the usage check for this account last failed ('expired', 'auth', 'signed-out', ...), if it did.
export function usageFailureKind(account: string = DEFAULT_ACCOUNT): string | undefined {
  return failureNow(account)?.kind
}

// The login's state and fingerprint for the sign-in verdicts below. Placement and the bundle ask on
// every step; on macOS each read runs `security` (the Keychain), so there it is read at most every
// few seconds per account. Elsewhere it is a small file, read as it is now.
const PEEK_MS = 5_000
const peeked = new Map<string, { at: number; info: LoginInfo }>()
function peekLogin(account: string): LoginInfo {
  const now = Date.now()
  const p = peeked.get(account)
  if (p && now >= p.at && now - p.at < PEEK_MS) return p.info
  // Only for the synchronous verdict on a previously refused account, where
  // a manual sign-in must be visible immediately. Routine polls use loginSoon.
  try {
    const dir = configDirFor(account)
    if (process.platform !== 'darwin') return parseLogin(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).info
    const info = parseLogin(execFileSync('security', keychainArgs(account, dir), { encoding: 'utf8', timeout: 5000, windowsHide: true })).info
    peeked.set(account, { at: now, info })
    return info
  } catch { return { state: 'none', stamp: null } }
}

// The account's latest failure, with a login problem dropped as soon as the login on disk has changed
// (signed in again, or renewed by Claude Code): without this a reconnected account kept its "sign-in
// expired" note, and so was skipped by the Claude bundle, until some later read happened to clear it.
function failureNow(account: string) {
  const f = gate.failure(account)
  if (f && (f.kind === 'auth' || f.kind === 'expired' || f.kind === 'signed-out') && gate.loginRenewed(account, peekLogin(account))) {
    gate.clearLoginFailure(account)
    meterFor(account).lastError = null
    return null
  }
  return f
}

// An account was just signed in again (accounts.ts): forget any login problem noted before, at once,
// so the bundle, placement and the usage meter use it again and the next ask reads straight away.
export function noteLoginReconnected(account: string = DEFAULT_ACCOUNT): void {
  gate.clearLoginFailure(account)
  renewal.forget(account)
  peeked.delete(account)
  readingLogin.delete(account)
  const m = meterFor(account)
  m.lastError = null
}

// ---- Is an out-of-date login really gone? (loginRenewalCore.ts) ----
// The usage poll finds the saved login past its expiry: Claude Code gets one short session to renew it
// (loginRenewal.ts, set by accounts.ts outside headless runs); only a refused renewal, with Anthropic
// reachable, counts as an expired sign-in. Nothing is started without a renewer (tests, headless).
type Renewer = { renew(account: string): Promise<void>; reachable(): Promise<boolean> }
let renewer: Renewer | null = null
const loginListeners: ((account: string) => void)[] = []
const renewal = new LoginRenewal({
  now: () => Date.now(),
  login: async (account) => (await loginSoon(account)).info,
  renew: (account) => (renewer ? renewer.renew(account) : Promise.resolve()),
  reachable: () => (renewer ? renewer.reachable() : Promise.resolve(false)),
  log: (account, line) => logUsage(account, line),
  changed: (account, outcome) => renewalDone(account, outcome)
})

export function setLoginRenewer(r: Renewer | null): void {
  renewer = r
}

// A login problem's verdict may have changed for an account (accounts.ts pushes it to the window).
export function onLoginProblemChange(listener: (account: string) => void): void {
  loginListeners.push(listener)
}

function renewalDone(account: string, outcome: RenewOutcome): void {
  // Brings the gate in line at once (placement and the bundle line read it): a refused renewal is
  // noted as expired without a request; a renewed login is read again straight away.
  if (outcome !== 'inconclusive') void readThroughGate(meterFor(account), true).catch(() => null)
  for (const listener of loginListeners) {
    try {
      listener(account)
    } catch {
      // A listener's problem isn't the meter's.
    }
  }
}

/**
 * The account's sign-in problem as the usage meter knows it (never from a network blip or a busy
 * endpoint): a login refused by the usage endpoint (confirmed once refused twice), or an out-of-date
 * login (confirmed once Claude Code's renewal of exactly that login was refused). Null: no problem.
 */
export function loginProblem(account: string = DEFAULT_ACCOUNT): SignInProblem | null {
  const f = failureNow(account)
  if (f?.kind === 'auth') return { kind: 'refused', confirmed: f.confirmed, since: f.at }
  if (f?.kind === 'expired' || renewal.hasFailure(account)) {
    if (renewal.failed(account, peekLogin(account))) return { kind: 'expired', confirmed: true, ...(f ? { since: f.at } : {}) }
    if (renewal.hasFailure(account)) renewal.forget(account) // that login was renewed or replaced since
    if (f?.kind === 'expired') return { kind: 'expired', confirmed: false, since: f.at }
  }
  return null
}

// The same reading usageView shows (claudeEligibilitySnapshot): a "too many requests" answer no longer
// hides fresh numbers from running work; how old the reading is is judged by claudeCapacity.
// A login problem counts only once it is confirmed (loginProblem): a login merely past its expiry on
// disk (Claude Code renews it when it next runs there) or refused once (maybe racing that renewal) keeps
// the last numbers, judged by their age like any other reading.
export function usageForEligibility(account: string = DEFAULT_ACCOUNT): ClaudeUsageSnapshot {
  const kind = failureNow(account)?.kind
  const lost = kind === 'signed-out' || ((kind === 'auth' || kind === 'expired') && !!loginProblem(account)?.confirmed)
  return claudeEligibilitySnapshot(meterFor(account).last, lost ? kind : undefined)
}

// The start check's usage read (claudePlacement.ts refreshClaudePlacement): only when the reading the
// Usage panel shows is getting too old to start work on (claudeNeedsReread), not on every job start.
// Through the gate as always: its floor, hourly budget and any "too many requests" wait still apply.
export async function placementUsage(account: string = DEFAULT_ACCOUNT): Promise<UsageLimit[] | null> {
  if (isClaudeKeyAccount(account)) return null
  const now = Date.now()
  if (!claudeNeedsReread(usageForEligibility(account), now)) return meterFor(account).last?.limits ?? null
  return freshUsage(account, now - CLAUDE_PLACEMENT_REREAD_MS)
}

// What the usage meter shows for an account: the last reading plus an estimate
// of this computer's use since, whether it's fresh, and a plain note (shared/usageEstimate.ts).
export function usageView(account: string = DEFAULT_ACCOUNT, label: string = labelOf(account)): UsageDisplay {
  const m = meterFor(account)
  const f = failureNow(account)
  const est = estimator
  const extraSince: ExtraSince | null = est
    ? (from, to) => {
        try {
          return est(account, from, to)
        } catch {
          return null
        }
      }
    : null
  return usageDisplay({
    reading: m.last ? { limits: m.last.limits, at: m.last.at } : null,
    now: Date.now(),
    failure: f ? { kind: f.kind, confirmed: f.confirmed, retryAt: f.retryAt } : null,
    extraSince,
    label
  })
}

// Requests sent for an account's usage in the last hour (diagnostics and tests).
export function usageRequestsLastHour(account: string = DEFAULT_ACCOUNT): number {
  return gate.sentLastHour(account)
}

function isBusy(m: Meter): boolean {
  if (Date.now() - m.activeAt < ACTIVE_FOR) return true
  return liveFor(m.account).some((q) => q.busy)
}

function interval(m: Meter): number {
  if (!isBusy(m)) return RATE.idleEveryMs
  if (Date.now() - m.headersAt < RATE.busyEveryMs) return RATE.busyWithHeadersEveryMs
  return RATE.busyEveryMs
}

function failureText(f: UsageFailure): string {
  switch (f.kind) {
    case 'rate-limited':
      return 'The plan usage endpoint asked for fewer requests; the last reading is shown meanwhile.'
    case 'transient':
      return `Usage unavailable (${f.status ?? 'no connection'})`
    case 'auth':
      return 'Login refused. Sign in to this account again.'
    case 'expired':
      return 'Login expired. It is renewed next time Claude Code runs on this account.'
    case 'signed-out':
      return 'Not signed in to Claude Code'
  }
}

// One read through the gate (joined with any read already on its way).
// Returns the failure if this read was tried and failed.
async function readThroughGate(m: Meter, force: boolean, followUp = false): Promise<UsageFailure | null> {
  // A Claude API-key account has no plan usage to read (pay per use, no sign-in): never asked, never "signed out".
  if (isClaudeKeyAccount(m.account)) return null
  const login = await loginSoon(m.account)
  if (isClaudeKeyAccount(m.account)) return null
  const live = liveFor(m.account).length > 0
  // Past its expiry with nothing running on it: let Claude Code renew it (at most one at a time, not
  // again soon for the same login; loginRenewalCore.ts). Its outcome comes back through renewalDone.
  if (!live && renewer && login.info.state === 'expired') void renewal.maybeRenew(m.account, login.info)
  // A running orchestrator reads through Claude Code, which renews its own login.
  const info: LoginInfo = live && login.info.state !== 'ok' ? { state: 'ok', stamp: login.info.stamp } : login.info
  const attempt = await gate.attempt(m.account, { lane: 'reading', everyMs: interval(m), lastOkAt: m.last?.fullAt ?? 0, force, ...(followUp ? { followUp } : {}), login: info }, () => refresh(m, login))
  if (attempt.sent) {
    if (attempt.outcome.ok) return null
    m.lastError = failureText(attempt.outcome.failure)
    return attempt.outcome.failure
  }
  if (attempt.why === 'expired' || attempt.why === 'signed-out') {
    const f: UsageFailure = attempt.why === 'expired' ? { kind: 'expired' } : { kind: 'signed-out' }
    m.lastError = failureText(f)
    return f
  }
  return null
}

// now: the owner asked for it (the AI Capacity window's Refresh, Settings opening): a new reading is taken even
// when the last one is still "fresh enough" for the regular interval, so a reset used on claude.ai shows at once
// (2026-11-20: several Refreshes kept showing a 98% week read before the reset). The gate's minute between two
// requests, its hourly budget and any "too many requests" wait still apply.
export async function getUsage(account: string = DEFAULT_ACCOUNT, now = false): Promise<UsageLimit[]> {
  if (isClaudeKeyAccount(account)) return [] // pay per use: no plan limits
  const m = meterFor(account)
  const failed = await readThroughGate(m, now)
  // A login problem found just now is said, as before; anything else shows the last reading meanwhile.
  if (failed && (failed.kind === 'signed-out' || failed.kind === 'auth')) throw new Error(m.lastError ?? 'Usage unavailable')
  if (m.last && Date.now() - m.last.at < STALE_MS) return m.last.limits
  throw new Error(m.lastError ?? 'Usage busy, trying again shortly')
}

// A reading taken after `after` (ms since epoch): the latest if it's that
// recent, else a new one now (the gate's floor, hourly budget and waits still
// apply). Null if none can be had right now. For the usage pause
// (usagePause.ts), which must see that a limit has really reset before carrying on.
export async function freshUsage(account: string = DEFAULT_ACCOUNT, after: number): Promise<UsageLimit[] | null> {
  const m = meterFor(account)
  const recent = () => (m.last && m.last.fullAt > after ? m.last.limits : null)
  if (recent()) return recent()
  try {
    await readThroughGate(m, true)
  } catch {
    // No reading this time.
  }
  return recent()
}

async function refresh(m: Meter, login: Login): Promise<UsageOutcome<UsageLimit[]>> {
  const viaSdk = await fromSdk(m)
  if (viaSdk) return { ok: true, value: viaSdk }
  return fromEndpoint(m, login)
}

function publish(m: Meter, limits: UsageLimit[], share: number | undefined, source: UsageSource, full: boolean): void {
  const at = Date.now()
  limits = limits.map((l) => ({ ...l, checkedAt: at }))
  const previous = (m.last?.limits ?? []).map((l) => ({ ...l, checkedAt: l.checkedAt ?? m.last!.at }))
  if (full) {
    // A full reading is the account's whole set of limits. Anthropic dropped the 5-hour cap
    // (seen 2026-10-31: endpoint reads for acct-25c900f7 came back with weeks but no session), so a
    // full reading without an account-wide session means there is no session limit right now. It
    // counts as an unused session (0%, no window): keeping the last session row instead left a reset
    // time in the past, which made the account "usage unknown" and re-read on every job start.
    if (limits.length && !limits.some((l) => l.label === 'Session' && !l.model)) limits = [...limits, { label: 'Session', percent: 0, resetsAt: '', checkedAt: at, uncapped: true }]
    // A model's own rows (Fable's weekly share, and the 100% a refusal left) come only from this full reading:
    // one it no longer lists is gone (2026-11-10: a Fable reset stayed "used up" from an old refusal row).
    const kept = limits.length ? previous.filter((l) => !claudeLimitModel(l)) : previous
    m.last = { at, fullAt: at, limits: mergeClaudeLimits(kept, limits, at) }
    m.lastError = null
    if (share != null) m.lastShare = share
  } else {
    // Headers only cover the session and the week: keep the other limits.
    m.last = { at, fullAt: m.last?.fullAt ?? 0, limits: mergeClaudeLimits(previous, limits, at) }
  }
  keep(m, full)
  for (const { listener, allAccounts } of listeners) {
    if (!allAccounts && m.account !== DEFAULT_ACCOUNT) continue
    try {
      listener(m.last!.limits, at, share ?? m.lastShare, source, m.account)
    } catch {
      // A listener's problem isn't the meter's.
    }
  }
}

// ---- 1. The Claude Agent SDK ----

// Experimental in the SDK (its name will change when it's stable), so it's
// looked up rather than called directly, and its absence is fine.
const SDK_USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

async function fromSdk(m: Meter): Promise<UsageLimit[] | null> {
  const live = liveFor(m.account).sort((a, b) => Number(b.busy) - Number(a.busy))
  for (const { query } of live.slice(0, 2)) {
    const call = (query as any)[SDK_USAGE]
    if (typeof call !== 'function') return null
    try {
      let timer: NodeJS.Timeout | undefined
      const answer: any = await Promise.race([
        call.call(query, { skipBehaviors: true }),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), SDK_TIMEOUT)))
      ]).finally(() => clearTimeout(timer))
      // rate_limits is null until that conversation has made an API call, or
      // when Claude Code couldn't read the endpoint either.
      const data = answer?.rate_limits
      if (!data) continue
      const limits = parseUsage(data)
      if (!limits.length) continue
      noteReset(m, parseResetStatus(data) ?? parseResetStatus(answer), true)
      publish(m, limits, shareOf(data), 'sdk', true)
      await startResetFollowUp(m)
      return limits
    } catch {
      // That orchestrator is starting or stopping: try the next, then the endpoint.
    }
  }
  return null
}

// A rate limit event from a running orchestrator (chat.ts), on `account`.
// Current Claude Code versions include both windows (unifiedWindows,
// utilization 0-1, reset in epoch seconds); older ones only the window that's
// closest to its limit.
export function noteRateLimitEvent(info: unknown, account: string = DEFAULT_ACCOUNT): void {
  const i = info as any
  const m = meterFor(account)
  const rejected = i?.status === 'rejected'
  const forModel = claudeModelRefusal(i)
  if (rejected) {
    rereadAfterRefusal(account, typeof i?.resetsAt === 'number' ? i.resetsAt * 1000 : undefined)
    if (forModel) modelRefusals.set(account, { at: Date.now(), model: claudeModelWindow(i.rateLimitType)!, ...(typeof i.resetsAt === 'number' ? { until: i.resetsAt * 1000 } : {}) })
    else modelRefusals.delete(account) // the account's own limit: the whole account is refused now
    for (const { listener, models } of limitListeners) {
      if (forModel && !models) continue
      try {
        listener(account, info)
      } catch {
        // Not the meter's problem.
      }
    }
  }
  const limits: UsageLimit[] = []
  const add = (label: string, w: any, model?: string) => {
    if (w && typeof w.utilization === 'number' && typeof w.resetsAt === 'number') {
      limits.push({ label, percent: Math.round(w.utilization * 1000) / 10, resetsAt: new Date(w.resetsAt * 1000).toISOString(), ...(model ? { model } : {}) })
    } else if (w && w.utilization === 0) {
      // An unused window has no reset time yet: still a reading (0% used), like the endpoint's null resets_at.
      limits.push({ label, percent: 0, resetsAt: '', ...(model ? { model } : {}) })
    }
  }
  add('Session', i?.unifiedWindows?.five_hour)
  add('Week', i?.unifiedWindows?.seven_day)
  for (const family of ['opus', 'sonnet', 'haiku']) add(`Week · ${family}`, i?.unifiedWindows?.[`seven_day_${family}`])
  // The model's own weekly share (Fable's), which Claude Code reads from the same headers.
  add('Week · Fable', i?.unifiedWindows?.seven_day_overage_included, 'Fable')
  const refusedModel = claudeModelWindow(i?.rateLimitType)
  // The window the event itself names (older Claude Code versions send only that one).
  const named = i?.rateLimitType === 'five_hour' ? 'Session' : i?.rateLimitType === 'seven_day' ? 'Week' : refusedModel ? `Week · ${refusedModel}` : null
  if (named && !limits.some((l) => l.label === named)) {
    const model = refusedModel === 'Fable' ? 'Fable' : undefined
    // A refusal is the limit itself: 100% when it carries no figure (and with no reset time, until the next full reading).
    if (rejected && typeof i?.utilization !== 'number') limits.push({ label: named, percent: 100, resetsAt: typeof i?.resetsAt === 'number' ? new Date(i.resetsAt * 1000).toISOString() : '', ...(model ? { model } : {}) })
    else add(named, i, model)
  }
  if (!limits.length) return
  // A Claude API-key account has no plan windows: an API rate limit is not a plan meter.
  if (isClaudeKeyAccount(account)) return
  m.headersAt = Date.now()
  markUsageActive(account)
  gate.noteReading(account)
  publish(m, limits, undefined, 'headers', false)
}

// ---- 2. The plan usage endpoint ----

// Retry-After in seconds or as an HTTP date, in ms (undefined if absent or odd).
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}

async function fromEndpoint(m: Meter, login: Login): Promise<UsageOutcome<UsageLimit[]>> {
  // Only an orchestrator could have read with a login that isn't usable here.
  if (login.info.state === 'expired') return { ok: false, failure: { kind: 'expired' } }
  if (!login.token) return { ok: false, failure: { kind: 'signed-out' } }
  let response: Response
  try {
    response = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${login.token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(ENDPOINT_TIMEOUT)
    })
  } catch (e) {
    const timedOut = (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError'
    return { ok: false, failure: { kind: 'transient', reason: timedOut ? 'timed out' : 'no connection' } }
  }
  if (response.status === 429) return { ok: false, failure: { kind: 'rate-limited', status: 429, retryAfterMs: retryAfterMs(response.headers.get('retry-after')) } }
  if (response.status === 401 || response.status === 403) return { ok: false, failure: { kind: 'auth', status: response.status } }
  if (!response.ok) return { ok: false, failure: { kind: 'transient', status: response.status, reason: 'server error' } }
  let data: any
  try {
    data = await response.json()
  } catch {
    return { ok: false, failure: { kind: 'transient', status: response.status, reason: 'unreadable answer' } }
  }
  const limits = parseUsage(data)
  noteReset(m, parseResetStatus(data), true)
  publish(m, limits, shareOf(data), 'endpoint', true)
  await startResetFollowUp(m)
  return { ok: true, value: limits }
}

// ---- 3. A free usage reset ----
//
// Asked for the way Claude Code asks (its /limit-reset status read): the same
// plan usage endpoint, a GET with `cedar_ember=1&skip_spend=1`, which adds a
// `cedar_ember` block to the answer. The server only looks at the account's
// resets when the request comes from Claude Code in a terminal: for anyone
// else it answers "eligible: false, ineligible_reason: surface" with no grants
// at all (seen live on 2026-10-11). So this one read says who it is the way
// Claude Code does, with the version of Claude Code bundled with Evani.App,
// plus "client-app/vibedeck" so the server can tell which app is asking.
// Only after a usage reading came in (or when an account runs out), at most
// every 30 minutes per account, with its own back-off, through the same gate
// as the meter's reads (it is the same rate limited endpoint), so the usage
// meter's own reads are never changed. Read only: Evani.App never uses
// (claims) a reset; the button and the out-of-usage card open claude.ai
// (shared/usageReset.ts). Any failure or odd answer leaves the status unknown
// ("check on claude.ai").

export const RESET_STATUS_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1'
// Re-checked on the same interval as the Session and Week reading (interval(m):
// 5, 10 or 15 minutes), never faster; Settings opening and the usage page
// window being left ask for one sooner (see `force` below).
const RESET_BACKOFF = 60 * MINUTE // after "too many requests"
const RESET_STALE = 2 * USAGE_RATE.idleEveryMs + MINUTE // one failed read keeps the last answer; two don't

// The bundled Claude Code's version (usageResetOffer.ts reads it from the
// Agent SDK at start), for the reset read's User-Agent.
let claudeCodeVersion: string | null = null
export function setClaudeCodeVersion(version: string | null | undefined): void {
  claudeCodeVersion = version && /^\d+\.\d+\.\d+$/.test(version) ? version : null
}
export function resetUserAgent(): string | null {
  return claudeCodeVersion ? `claude-cli/${claudeCodeVersion} (external, cli, client-app/vibedeck)` : null
}

// A sanitised line per account whenever the reset answer's shape changes
// (resetShape: field names, yes/no, reasons, counts, kinds, dates; never a
// token, id or email), so the real answer can be checked after an update.
let resetLog: ((line: string) => void) | null = null
const lastLogged = new Map<string, string>()
export function setResetLog(log: ((line: string) => void) | null): void {
  resetLog = log
}
function logReset(account: string, line: string): void {
  if (!resetLog || lastLogged.get(account) === line) return
  lastLogged.set(account, line)
  try {
    resetLog(`${account}: ${line}`)
  } catch {
    // Logging must never be the thing that fails.
  }
}
const statusWord = (s: ResetStatus | null) =>
  !s ? 'unknown' : s.state === 'none' ? 'none' : `available (${(s.offers ?? []).map((o) => o.kind).join(', ') || s.kind || 'full'})`

// withReading: the status came with a usage reading (that reading is already the fresh one).
function noteReset(m: Meter, status: ResetStatus | null, withReading = false): void {
  if (!status) return
  const used = resetUsedBetween(m.reset, status)
  m.reset = status
  m.resetAt = Date.now()
  if (used) resetJustUsed(m, !withReading)
}

// A reset was used (on claude.ai, by the owner): the limits it clears change on the server now, so the
// account is read again at once instead of at the next regular reading (up to 15 minutes later), and
// once more shortly after in case the server is still applying it. Each read goes through the gate
// (its hourly budget and any "too many requests" wait still apply); the first is a follow-up of the
// reset read that saw it, so the gate's minute between requests doesn't hold it back.
export const RESET_REREAD_MS = 2 * MINUTE
const resetRereads = new Map<string, ReturnType<typeof setTimeout>>()
function resetJustUsed(m: Meter, readNow: boolean): void {
  logUsage(m.account, `a usage reset was just used: ${readNow ? 'reading the usage again now' : 'reading the usage again shortly'}`)
  // After the request that saw it has finished (the gate shares a lane's request while one is on its way).
  if (readNow) setTimeout(() => void readThroughGate(m, true, true).catch(() => null), 0)
  const old = resetRereads.get(m.account)
  if (old) clearTimeout(old)
  const t = setTimeout(() => {
    resetRereads.delete(m.account)
    void readThroughGate(m, true).catch(() => null)
  }, RESET_REREAD_MS)
  t.unref?.()
  resetRereads.set(m.account, t)
}

// Ask for an account's reset status now, unless it was asked for recently.
// Never throws; null when the answer is unknown. followUp: straight after a
// usage reading (not held by the gate's minute between requests). force: asked
// for by Settings opening or after the usage page window was used, so it skips
// the interval, but never the minute between two reads or a "too many requests" wait.
export function readResetStatus(account: string = DEFAULT_ACCOUNT, followUp = false, force = false): Promise<ResetStatus | null> {
  if (isClaudeKeyAccount(account)) return Promise.resolve(null) // no plan, no usage reset
  return readReset(meterFor(account), followUp, force)
}

function resetDue(m: Meter, force: boolean): boolean {
  const now = Date.now()
  return now >= m.resetBackoffUntil && now >= m.resetAttemptAt + (force ? RATE.floorMs : interval(m))
}

// The reset read shares the account's rate gate. Begin it in this reading's
// time slot, before a later placement request can start. Do not wait for the
// network response. Re-read locally in case the SDK renewed the login.
async function startResetFollowUp(m: Meter): Promise<void> {
  if (m.resetPending || !resetDue(m, false) || isClaudeKeyAccount(m.account)) return
  const login = await loginSoon(m.account)
  void readReset(m, true, false, login)
}

function readReset(m: Meter, followUp: boolean, force: boolean, ready?: Login): Promise<ResetStatus | null> {
  if (m.resetPending) return m.resetPending
  if (!resetDue(m, force)) return Promise.resolve(lastResetStatus(m.account))
  const start = async (login: Login) => {
    if (isClaudeKeyAccount(m.account)) return null
    if (login.info.state !== 'ok' || !login.token) {
      logReset(m.account, login.info.state === 'expired' ? 'reset read skipped: login expired' : 'reset read skipped: not signed in')
      return lastResetStatus(m.account)
    }
    const result = await gate.attempt(m.account, { lane: 'reset', everyMs: 0, lastOkAt: 0, followUp, login: login.info }, async () => {
      m.resetAttemptAt = Date.now()
      return askReset(m, login.token!)
    })
    return result.sent && result.outcome.ok ? result.outcome.value : lastResetStatus(m.account)
  }
  m.resetPending = (ready ? start(ready) : loginSoon(m.account).then(start))
    .catch(() => {
      logReset(m.account, 'reset read failed (no connection or an unreadable answer)')
      return null
    })
    .finally(() => (m.resetPending = null))
  return m.resetPending
}

// One reset read. Only "too many requests" counts as a failure for the gate
// (it's the same limit as the meter's); anything else just leaves the status unknown.
async function askReset(m: Meter, token: string): Promise<UsageOutcome<ResetStatus | null>> {
  const agent = resetUserAgent()
  let response: Response
  try {
    response = await fetch(RESET_STATUS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', ...(agent ? { 'User-Agent': agent } : {}) },
      signal: AbortSignal.timeout(ENDPOINT_TIMEOUT)
    })
  } catch {
    logReset(m.account, 'reset read failed (no connection or an unreadable answer)')
    return { ok: true, value: null }
  }
  if (response.status === 429) {
    m.resetBackoffUntil = Date.now() + RESET_BACKOFF
    logReset(m.account, 'reset read -> 429 (asking again in an hour)')
    return { ok: false, failure: { kind: 'rate-limited', status: 429, retryAfterMs: retryAfterMs(response.headers.get('retry-after')) } }
  }
  if (!response.ok) {
    logReset(m.account, `reset read -> ${response.status}`)
    return { ok: true, value: lastResetStatus(m.account) }
  }
  let body: any
  try {
    body = await response.json()
  } catch {
    logReset(m.account, 'reset read failed (no connection or an unreadable answer)')
    return { ok: true, value: null }
  }
  const status = parseResetStatus(body)
  logReset(m.account, `reset read -> ${response.status}${agent ? '' : ' (sent without the Claude Code version)'} ${resetShape(body)} => ${statusWord(status)}`)
  if (!status) {
    // The answer had no reset block (or an odd one): unknown, not "none".
    m.reset = null
    return { ok: true, value: null }
  }
  noteReset(m, status)
  return { ok: true, value: status }
}

function shareOf(data: any): number | undefined {
  const rows = data?.seven_day_breakdown?.rows
  const share = Array.isArray(rows) ? rows.find((r: any) => r?.key === 'claude_code')?.percent : undefined
  return typeof share === 'number' ? share / 100 : undefined
}

function parseUsage(data: any): UsageLimit[] {
  return parseClaudeUsage(data)
}
