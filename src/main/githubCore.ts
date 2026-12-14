// The GitHub tab's work, without Electron: GitHub's API (device-code sign-in,
// the account, organisations, creating and reading repositories), the git
// steps (look at the project, start tracking it, scan what would be uploaded,
// link it, upload it) and the publish run that ties them together.
// src/main/github.ts wires it to the vault, the window and the projects;
// tests/github.test.mjs runs it against a stand-in GitHub and real git.
//
// The token never touches the disk here, the remote URL or a command line:
// an upload gets it as an extra HTTP header through GIT_CONFIG_* environment
// variables of that one git process (pushEnv), with credential helpers and
// prompts switched off and git's tracing removed, and anything git or GitHub
// says is masked (maskToken) before it goes anywhere.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runBounded, type BoundedResult } from './boundedRunCore'
import {
  applyPublishEvent,
  classifyGitError,
  classifyHttpError,
  githubRemoteUrl,
  githubWebUrl,
  gitignoreLineFor,
  isGitHubRemote,
  isValidRepoName,
  newProgress,
  parseGitHubRemote,
  plainError,
  remoteHasCredentials,
  sanitizeRepoName,
  scanForSecrets,
  secretContentReason,
  secretNameReason,
  suggestOtherName,
  nextPollStep,
  type DevicePollReply,
  type GitHubAccount,
  type GitHubError,
  type GitHubLinked,
  type GitHubOwner,
  type GitHubProjectView,
  type GitHubRepoRef,
  type PublishEvent,
  type PublishForm,
  type PublishProgress,
  type PushResult,
  type SecretFinding,
  type TrackPreview
} from '../shared/github'

// ---- Where GitHub is ----

export interface GitHubEndpoints {
  api: string // REST API
  login: string // device-code sign-in
  gitRewrite?: string // test only: uploads to https://github.com/... go here instead
  test: boolean
}

export const REAL_ENDPOINTS: GitHubEndpoints = { api: 'https://api.github.com', login: 'https://github.com/login', test: false }
const NOWHERE = 'http://127.0.0.1:9' // nothing listens: a broken test setup reaches nothing

const isLocal = (u: string | undefined): boolean => {
  if (!u) return false
  try {
    const url = new URL(u)
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  } catch {
    return false
  }
}

// A headless test Evani.App can be pointed at a stand-in GitHub on this
// computer (VIBEDECK_TEST_GITHUB_API / _LOGIN / _GIT). Only local addresses
// are taken; anything else sends it nowhere. Your own Evani.App ignores them.
export function endpointsFor(env: NodeJS.ProcessEnv, headless: boolean): GitHubEndpoints {
  const api = env.VIBEDECK_TEST_GITHUB_API
  const login = env.VIBEDECK_TEST_GITHUB_LOGIN
  const git = env.VIBEDECK_TEST_GITHUB_GIT
  if (!headless || (!api && !login && !git)) return REAL_ENDPOINTS
  const pick = (u: string | undefined) => (isLocal(u) ? u!.replace(/\/+$/, '') : NOWHERE)
  return { api: pick(api), login: pick(login), gitRewrite: isLocal(git) ? git!.replace(/\/*$/, '/') : `${NOWHERE}/`, test: true }
}

// ---- Masking ----

const basicOf = (token: string) => Buffer.from(`x-access-token:${token}`).toString('base64')

// Anything git or GitHub says, with the token (and its header form) masked.
export function maskToken(text: string, token: string | null | undefined): string {
  let out = String(text ?? '')
  if (!token || token.length < 4) return out
  for (const secret of [token, basicOf(token), encodeURIComponent(token)]) out = out.split(secret).join('••••')
  return out
}

// ---- The API ----

type Fetch = typeof fetch

export interface ApiContext {
  ep: GitHubEndpoints
  fetch: Fetch
  token: string | null
}

export class GitHubApiError extends Error {
  error: GitHubError
  status: number
  constructor(error: GitHubError, status = 0) {
    super(error.message)
    this.name = 'GitHubApiError'
    this.error = error
    this.status = status
  }
}

const TIMEOUT_MS = 30_000

async function request(ctx: ApiContext, base: 'api' | 'login', method: string, p: string, body?: unknown, form = false): Promise<{ status: number; body: any }> {
  const url = `${base === 'api' ? ctx.ep.api : ctx.ep.login}${p}`
  const headers: Record<string, string> = { Accept: base === 'api' ? 'application/vnd.github+json' : 'application/json', 'User-Agent': 'Evani.App' }
  if (base === 'api') headers['X-GitHub-Api-Version'] = '2022-11-28'
  if (ctx.token && base === 'api') headers.Authorization = `Bearer ${ctx.token}`
  let payload: string | undefined
  if (body !== undefined) {
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      payload = new URLSearchParams(body as Record<string, string>).toString()
    } else {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
  }
  let res: Response
  try {
    res = await ctx.fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (e) {
    throw new GitHubApiError(plainError('network', maskToken((e as Error).message, ctx.token)), 0)
  }
  const text = await res.text().catch(() => '')
  let parsed: any = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // Not JSON: keep the text.
  }
  return { status: res.status, body: parsed }
}

function failure(status: number, body: any, token: string | null): GitHubApiError {
  const kind = classifyHttpError(status, body)
  const said = [body?.message, ...(Array.isArray(body?.errors) ? body.errors.map((e: any) => e?.message ?? e?.code) : [])].filter((s) => typeof s === 'string' && s).join(' ')
  return new GitHubApiError(plainError(kind, maskToken(`GitHub answered ${status}${said ? `: ${said}` : ''}`, token)), status)
}

async function api<T>(ctx: ApiContext, method: string, p: string, body?: unknown): Promise<T> {
  if (!ctx.token) throw new GitHubApiError(plainError('not-signed-in'), 401)
  const r = await request(ctx, 'api', method, p, body)
  if (r.status < 200 || r.status >= 300) throw failure(r.status, r.body, ctx.token)
  return r.body as T
}

export async function getAccount(ctx: ApiContext): Promise<GitHubAccount> {
  const u = await api<any>(ctx, 'GET', '/user')
  if (!u || typeof u.login !== 'string') throw new GitHubApiError(plainError('unknown', 'GitHub sent no account.'))
  return { id: Number(u.id) || 0, login: u.login, ...(typeof u.name === 'string' && u.name ? { name: u.name } : {}) }
}

// You, then the organisations you belong to (a list GitHub won't give is just left out).
export async function listOwners(ctx: ApiContext, account: GitHubAccount): Promise<GitHubOwner[]> {
  const owners: GitHubOwner[] = [{ login: account.login, kind: 'user' }]
  try {
    const orgs = await api<any[]>(ctx, 'GET', '/user/orgs?per_page=100')
    for (const o of Array.isArray(orgs) ? orgs : []) if (typeof o?.login === 'string') owners.push({ login: o.login, kind: 'org' })
  } catch (e) {
    if (e instanceof GitHubApiError && (e.error.kind === 'auth' || e.error.kind === 'network')) throw e
  }
  return owners
}

export interface CreatedRepo {
  ref: GitHubRepoRef
  webUrl: string
  private: boolean
}

export async function createRepo(ctx: ApiContext, f: Pick<PublishForm, 'owner' | 'ownerKind' | 'name' | 'description' | 'private'>): Promise<CreatedRepo> {
  const body = { name: f.name, description: f.description?.trim() || undefined, private: !!f.private, auto_init: false }
  const p = f.ownerKind === 'org' ? `/orgs/${encodeURIComponent(f.owner)}/repos` : '/user/repos'
  const r = await api<any>(ctx, 'POST', p, body)
  const owner = r?.owner?.login ?? f.owner
  const repo = r?.name ?? f.name
  return { ref: { owner, repo }, webUrl: typeof r?.html_url === 'string' ? r.html_url : githubWebUrl({ owner, repo }), private: r?.private ?? !!f.private }
}

export async function getRepoInfo(ctx: ApiContext, ref: GitHubRepoRef): Promise<{ visibility: 'private' | 'public' | 'internal'; description?: string; webUrl: string }> {
  const r = await api<any>(ctx, 'GET', `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`)
  const visibility = r?.visibility === 'internal' ? 'internal' : r?.private ? 'private' : 'public'
  return { visibility, ...(r?.description ? { description: String(r.description) } : {}), webUrl: typeof r?.html_url === 'string' ? r.html_url : githubWebUrl(ref) }
}

// ---- Device-code sign-in ----

export interface DeviceStart {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresIn: number // s
  interval: number // s
}

export async function startDeviceFlow(ctx: ApiContext, clientId: string, scopes: readonly string[]): Promise<DeviceStart> {
  if (!clientId.trim()) throw new GitHubApiError(plainError('no-client-id'))
  const r = await request(ctx, 'login', 'POST', '/device/code', { client_id: clientId.trim(), scope: scopes.join(' ') }, true)
  const b = r.body ?? {}
  if (r.status === 404 || b.error === 'Not Found' || b.error === 'incorrect_client_credentials' || b.error === 'unauthorized_client')
    throw new GitHubApiError(plainError('no-client-id', undefined, "GitHub doesn't recognise the app ID in Settings → GitHub. Check it, or use a token instead."), r.status)
  if (b.error === 'device_flow_disabled')
    throw new GitHubApiError(plainError('unknown', undefined, 'This GitHub app has device sign-in turned off. Turn on "Enable Device Flow" in its settings on GitHub.'), r.status)
  if (r.status < 200 || r.status >= 300 || typeof b.device_code !== 'string') throw failure(r.status, b, null)
  return {
    deviceCode: b.device_code,
    userCode: String(b.user_code ?? ''),
    verificationUri: String(b.verification_uri ?? 'https://github.com/login/device'),
    expiresIn: Number(b.expires_in) || 900,
    interval: Number(b.interval) || 5
  }
}

export async function pollDeviceToken(ctx: ApiContext, clientId: string, deviceCode: string): Promise<DevicePollReply> {
  const r = await request(ctx, 'login', 'POST', '/oauth/access_token', { client_id: clientId.trim(), device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, true)
  return r.body && typeof r.body === 'object' ? r.body : { error: 'unknown', error_description: `GitHub answered ${r.status}` }
}

export interface DeviceWait {
  ctx: ApiContext
  clientId: string
  start: DeviceStart
  sleep: (ms: number) => Promise<void>
  now: () => number
  cancelled: () => boolean
  startedAt?: number
}

// Poll until you approve (the token), say no, or the code runs out.
export async function waitForDeviceToken(w: DeviceWait): Promise<({ token: string } & TokenRenewal) | { error: string; reason: 'expired' | 'denied' | 'error' | 'cancelled' }> {
  const expiresAt = (w.startedAt ?? w.now()) + w.start.expiresIn * 1000
  let interval = w.start.interval
  for (;;) {
    await w.sleep(interval * 1000)
    if (w.cancelled()) return { error: 'Sign-in cancelled.', reason: 'cancelled' }
    let reply: DevicePollReply
    try {
      reply = await pollDeviceToken(w.ctx, w.clientId, w.start.deviceCode)
    } catch (e) {
      // A dropped connection: keep trying until the code runs out.
      if (w.now() >= expiresAt) return { error: 'The sign-in code ran out of time. Start again to get a new one.', reason: 'expired' }
      if (e instanceof GitHubApiError && e.error.kind === 'network') continue
      throw e
    }
    if (w.cancelled()) return { error: 'Sign-in cancelled.', reason: 'cancelled' }
    const next = nextPollStep(reply, interval, w.now(), expiresAt)
    if (next.kind === 'done') return { token: next.token, ...renewalOf(reply, w.now()) }
    if (next.kind === 'failed') return { error: next.message, reason: next.reason }
    interval = next.intervalSec
  }
}

// ---- Keeping the sign-in fresh ----
//
// GitHub App user tokens last 8 hours and come with a refresh token (about 6
// months). The keeper renews shortly before the token runs out, and once on a
// 401 (then retries the request once). A renewal GitHub refuses ends in the
// "Sign-in expired" state; a dropped connection keeps the old token. Renewals
// are spaced at least RENEW_GAP_MS apart, so nothing can loop.

export interface TokenRenewal {
  refreshToken?: string
  expiresAt?: number // ms; when the token stops working
  refreshExpiresAt?: number // ms; when the refresh token does
}

export interface KeptSignIn extends TokenRenewal {
  token: string
}

export const RENEW_EARLY_MS = 10 * 60_000
export const RENEW_GAP_MS = 60_000

// The renewal parts of GitHub's token reply (nothing for tokens that don't expire).
export function renewalOf(b: DevicePollReply | null | undefined, now: number): TokenRenewal {
  const out: TokenRenewal = {}
  if (typeof b?.refresh_token === 'string' && b.refresh_token) out.refreshToken = b.refresh_token
  const life = Number(b?.expires_in)
  if (Number.isFinite(life) && life > 0) out.expiresAt = now + life * 1000
  const rlife = Number(b?.refresh_token_expires_in)
  if (Number.isFinite(rlife) && rlife > 0) out.refreshExpiresAt = now + rlife * 1000
  return out
}

export function needsRenewal(s: TokenRenewal | null | undefined, now: number): boolean {
  return !!s?.refreshToken && typeof s.expiresAt === 'number' && now >= s.expiresAt - RENEW_EARLY_MS
}

// Swap the refresh token for a new token. Throws GitHubApiError: 'auth' when
// GitHub refuses the refresh token, 'network' when it can't be reached.
export async function refreshUserToken(ctx: ApiContext, clientId: string, refreshToken: string, now: number): Promise<KeptSignIn> {
  if (!clientId.trim()) throw new GitHubApiError(plainError('no-client-id'))
  const r = await request(ctx, 'login', 'POST', '/oauth/access_token', { client_id: clientId.trim(), grant_type: 'refresh_token', refresh_token: refreshToken }, true)
  const b = (r.body && typeof r.body === 'object' ? r.body : {}) as DevicePollReply
  if (r.status >= 200 && r.status < 300 && typeof b.access_token === 'string' && b.access_token) return { token: b.access_token, ...renewalOf(b, now) }
  if (r.status === 0) throw new GitHubApiError(plainError('network'), 0)
  if (r.status >= 500) throw new GitHubApiError(plainError('network', `GitHub answered ${r.status}`), r.status)
  // bad_refresh_token, incorrect_client_credentials, unauthorized...: sign in again.
  throw new GitHubApiError(plainError('auth', `GitHub refused to renew the sign-in${b.error ? `: ${b.error}` : ''}`), 401)
}

export interface KeeperDeps<S extends KeptSignIn> {
  get: () => S | null
  put: (s: S) => void // save the renewed sign-in (encrypted)
  clientId: () => string
  ctx: (token: string | null) => ApiContext
  now: () => number
  onAuth: (ok: boolean) => void // GitHub took the sign-in, or turned it down for good
}

const authRefused = (e: unknown): boolean => e instanceof GitHubApiError && e.status === 401 && e.error.kind === 'auth'

export function signInKeeper<S extends KeptSignIn>(d: KeeperDeps<S>) {
  let running: Promise<S | null> | null = null
  let lastTry = -Infinity
  let renewals = 0

  // One renewal at a time, and at most one per RENEW_GAP_MS.
  function renew(): Promise<S | null> {
    if (running) return running
    const s = d.get()
    if (!s?.refreshToken || d.now() - lastTry < RENEW_GAP_MS) return Promise.resolve(null)
    lastTry = d.now()
    running = (async () => {
      try {
        const next = await refreshUserToken(d.ctx(null), d.clientId(), s.refreshToken!, d.now())
        const kept = { ...s, ...next } as S
        if (!next.refreshToken) delete kept.refreshToken
        d.put(kept)
        renewals++
        return kept
      } catch (e) {
        if (authRefused(e)) d.onAuth(false)
        return null
      } finally {
        running = null
      }
    })()
    return running
  }

  // The sign-in to use now: renewed first when it is about to run out.
  async function fresh(): Promise<S | null> {
    const s = d.get()
    if (s && needsRenewal(s, d.now())) return (await renew()) ?? d.get()
    return s
  }

  // Run fn with the token; on a 401 (thrown, or a result judge calls 'auth'),
  // renew once and run it once more. judge says whether a result proves the
  // sign-in works ('ok'), was refused ('auth') or says nothing about it.
  async function withSignIn<T>(fn: (token: string) => Promise<T>, judge: (r: T) => 'ok' | 'auth' | 'other' = () => 'ok'): Promise<T> {
    const s = await fresh()
    const attempt = async (token: string): Promise<{ ok: true; r: T; auth: boolean; proved: boolean } | { ok: false; e: unknown; auth: boolean; proved: false }> => {
      try {
        const r = await fn(token)
        const j = judge(r)
        return { ok: true, r, auth: j === 'auth', proved: j === 'ok' }
      } catch (e) {
        return { ok: false, e, auth: authRefused(e), proved: false }
      }
    }
    let a = await attempt(s?.token ?? '')
    if (a.auth && s?.refreshToken) {
      const next = await renew()
      if (next) a = await attempt(next.token)
    }
    if (s) {
      if (a.auth) d.onAuth(false)
      else if (a.proved) d.onAuth(true)
    }
    if (!a.ok) throw a.e
    return a.r
  }

  return { renew, fresh, withSignIn, renewals: () => renewals }
}

// ---- Running git ----

export interface GitRunOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxBytes?: number
  input?: string
  pre?: string[] // git's own options before the command
}
export type GitRunner = (cwd: string, args: string[], o?: GitRunOptions) => Promise<BoundedResult>

export const READ_MS = 2 * 60_000
export const WRITE_MS = 10 * 60_000

// Never waits on a prompt: no terminal, no askpass program, no credential pop-up.
export function quietEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' }
  // git's tracing could print request headers: never on for these runs.
  for (const k of Object.keys(env)) if (/^GIT_(TRACE|CURL_VERBOSE|REDACT)/i.test(k) || /^GIT_TRACE/i.test(k)) delete env[k]
  return env
}

export const defaultGit: GitRunner = (cwd, args, o = {}) =>
  runBounded('git', [...(o.pre ?? []), '-c', 'core.quotePath=false', ...args], {
    cwd,
    env: o.env ?? { ...quietEnv(), GIT_OPTIONAL_LOCKS: '0' },
    timeoutMs: o.timeoutMs ?? READ_MS,
    maxBytes: o.maxBytes,
    input: o.input
  })

// The one environment an upload (or fetch) gets: the token as an HTTP header
// for that host only, via GIT_CONFIG_COUNT/KEY/VALUE (not on the command
// line, not in any config file), and every credential helper switched off so
// nothing stores it or pops up a login.
export function pushEnv(base: NodeJS.ProcessEnv, token: string, scopeUrl: string): NodeJS.ProcessEnv {
  const env = quietEnv(base)
  let n = Number(env.GIT_CONFIG_COUNT)
  if (!Number.isInteger(n) || n < 0) n = 0
  const pairs: [string, string][] = [
    [`http.${scopeUrl}.extraHeader`, `Authorization: Basic ${basicOf(token)}`],
    ['credential.helper', ''],
    ['credential.interactive', 'false']
  ]
  for (const [k, v] of pairs) {
    env[`GIT_CONFIG_KEY_${n}`] = k
    env[`GIT_CONFIG_VALUE_${n}`] = v
    n++
  }
  env.GIT_CONFIG_COUNT = String(n)
  return env
}

// git's own options for talking to GitHub (only the test's rewrite to a stand-in; never the token).
export function remotePre(ep: GitHubEndpoints): string[] {
  return ep.gitRewrite ? ['-c', `url.${ep.gitRewrite}.insteadOf=https://github.com/`] : []
}

// The address the header is limited to.
export const headerScope = (ep: GitHubEndpoints): string => ep.gitRewrite ?? 'https://github.com/'

async function out(run: GitRunner, cwd: string, args: string[], o?: GitRunOptions): Promise<string | null> {
  const r = await run(cwd, args, o)
  return r.code === 0 ? r.stdout : null
}

export async function gitInstalled(run: GitRunner, cwd: string): Promise<boolean> {
  const r = await run(fs.existsSync(cwd) ? cwd : os.tmpdir(), ['--version'])
  return r.code === 0 && /git version/.test(r.stdout)
}

export async function listRemotes(run: GitRunner, root: string): Promise<Map<string, string>> {
  const text = (await out(run, root, ['config', '--get-regexp', '^remote\\..*\\.url$'])) ?? ''
  const remotes = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^remote\.(.+)\.url\s+(.*)$/.exec(line.trim())
    if (m) remotes.set(m[1], m[2].trim())
  }
  return remotes
}

// The GitHub remote this project uses: origin when it's on GitHub, otherwise the first one that is.
function githubRemote(remotes: Map<string, string>): { name: string; url: string } | null {
  const origin = remotes.get('origin')
  if (origin && isGitHubRemote(origin)) return { name: 'origin', url: origin }
  for (const [name, url] of remotes) if (isGitHubRemote(url)) return { name, url }
  return null
}

async function aheadBehind(run: GitRunner, root: string, upstream: string): Promise<{ ahead: number; behind: number }> {
  const text = await out(run, root, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`])
  const m = /(\d+)\s+(\d+)/.exec(text ?? '')
  return m ? { ahead: Number(m[1]), behind: Number(m[2]) } : { ahead: 0, behind: 0 }
}

// Everything the tab needs to know about the project's git side.
export async function projectView(run: GitRunner, folder: string): Promise<GitHubProjectView> {
  const suggestedName = sanitizeRepoName(path.basename(folder))
  const base: GitHubProjectView = { git: false, repo: false, commits: false, uncommitted: 0, linked: null, suggestedName }
  if (!(await gitInstalled(run, folder))) return base
  base.git = true
  const top = await out(run, folder, ['rev-parse', '--show-toplevel'])
  if (top === null) return base
  const root = path.resolve(top.trim())
  base.repo = true
  base.root = root
  base.subfolder = path.relative(root, path.resolve(folder)) !== ''
  base.commits = (await out(run, root, ['rev-parse', '--verify', '-q', 'HEAD'])) !== null
  const branch = (await out(run, root, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim()
  if (branch) base.branch = branch
  const status = await run(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { maxBytes: 4 * 1024 * 1024 })
  base.uncommitted = status.stdout ? status.stdout.split('\0').filter((e) => /^.. /.test(e)).length : 0
  const remotes = await listRemotes(run, root)
  const origin = remotes.get('origin')
  if (origin) base.origin = { name: 'origin', url: origin, github: isGitHubRemote(origin), hasCredentials: remoteHasCredentials(origin) }
  const gh = githubRemote(remotes)
  if (gh) {
    const ref = parseGitHubRemote(gh.url)!
    const b = base.branch ?? 'HEAD'
    let tracking = (await out(run, root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']))?.trim()
    if (tracking && !tracking.startsWith(`${gh.name}/`)) tracking = undefined
    if (!tracking && base.branch && (await out(run, root, ['rev-parse', '--verify', '-q', `refs/remotes/${gh.name}/${base.branch}`])) !== null) tracking = `${gh.name}/${base.branch}`
    const counts = tracking && base.commits ? await aheadBehind(run, root, tracking) : { ahead: 0, behind: 0 }
    const linked: GitHubLinked = { ref, webUrl: githubWebUrl(ref), remote: gh.name, branch: b, ...(tracking ? { tracking } : {}), ...counts }
    base.linked = linked
  }
  return base
}

// ---- What would be uploaded ----

// A quick pre-filter git can run (plain ERE, case-insensitive); the lines it
// finds are judged properly by secretContentReason.
const GREP_HINTS = ['PRIVATE KEY-----', 'gh[pousr]_', 'github_pat_', 'AKIA', 'xox[abposr]-', 'AIza', 'sk-', '[sr]k_live_', 'api[_-]?key', 'secret', 'passw', 'access[_-]?token', 'auth[_-]?token']

export interface ScanOptions {
  range?: string // commits being uploaded (default: all of HEAD's history)
  onlyChanged?: boolean // judge only files changed in the range (an upload of new work)
}

// The secret scan over what an upload sends: file names in HEAD and in the
// commits being uploaded, big files, and lines that look like keys.
export async function scanUpload(run: GitRunner, root: string, o: ScanOptions = {}): Promise<{ findings: SecretFinding[]; fileCount: number }> {
  const range = o.range ?? 'HEAD'
  const tree = await run(root, ['ls-tree', '-r', '-l', '-z', 'HEAD'], { maxBytes: 64 * 1024 * 1024 })
  const files: string[] = []
  const sizes: { path: string; size: number }[] = []
  for (const entry of tree.stdout.split('\0')) {
    const m = /^\d+ blob [0-9a-f]+\s+(\d+|-)\t(.*)$/s.exec(entry)
    if (!m) continue
    files.push(m[2])
    if (m[1] !== '-') sizes.push({ path: m[2], size: Number(m[1]) })
  }
  const history = (await run(root, ['log', '--format=', '--name-only', '-z', range], { maxBytes: 32 * 1024 * 1024 })).stdout.split('\0').map((s) => s.trim()).filter(Boolean)
  const grepArgs = ['grep', '-I', '-n', '-z', '-i', '-E', ...GREP_HINTS.flatMap((h) => ['-e', h]), 'HEAD']
  const grep = await run(root, grepArgs, { maxBytes: 8 * 1024 * 1024 })
  const lines: { path: string; line: number; text: string }[] = []
  for (const rec of grep.stdout.split('\n')) {
    const parts = rec.split('\0')
    if (parts.length < 3) continue
    const file = parts[0].replace(/^HEAD:/, '')
    lines.push({ path: file, line: Number(parts[1]) || 0, text: parts.slice(2).join('\0') })
  }
  let scopeFiles = files
  let scopeLines = lines
  let scopeSizes = sizes
  if (o.onlyChanged) {
    const changed = new Set(history)
    scopeFiles = files.filter((f) => changed.has(f))
    scopeLines = lines.filter((l) => changed.has(l.path))
    scopeSizes = sizes.filter((s) => changed.has(s.path))
  }
  const findings = scanForSecrets({ files: scopeFiles, historyFiles: history, lines: scopeLines, sizes: scopeSizes })
  return { findings, fileCount: files.length }
}

// ---- Start tracking with Git ----

const MAX_PREVIEW = 500
const MAX_READ = 512 * 1024

function parseDryRun(text: string): string[] {
  const files: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^add '(.*)'$/.exec(line.trim())
    if (m) files.push(m[1])
  }
  return files
}

// What a first saved version would hold, without changing the folder: a
// throwaway git folder looks at it (your .gitignore still applies).
export async function trackPreview(run: GitRunner, folder: string): Promise<TrackPreview> {
  const top = await out(run, folder, ['rev-parse', '--show-toplevel'])
  let files: string[]
  let needsInit = false
  if (top === null) {
    needsInit = true
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibedeck-gh-preview-'))
    try {
      const init = await run(tmp, ['init', '-q', '--bare', tmp])
      if (init.code !== 0) throw new Error(init.stderr.trim() || 'git init failed')
      const r = await run(folder, ['--git-dir', tmp, '--work-tree', folder, '-c', 'core.bare=false', 'add', '-A', '--dry-run'], { maxBytes: 32 * 1024 * 1024, timeoutMs: WRITE_MS })
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'git add --dry-run failed')
      files = parseDryRun(r.stdout)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } else {
    const r = await run(folder, ['add', '-A', '--dry-run', '--', '.'], { maxBytes: 32 * 1024 * 1024, timeoutMs: WRITE_MS })
    if (r.code !== 0) throw new Error(r.stderr.trim() || 'git add --dry-run failed')
    files = parseDryRun(r.stdout)
  }
  const findings: SecretFinding[] = []
  let read = 0
  for (const file of files) {
    if (findings.length >= 50) break
    const nameReason = secretNameReason(file)
    if (nameReason) {
      findings.push({ path: file, kind: 'name', reason: nameReason })
      continue
    }
    if (read >= 5000) continue
    const full = path.join(folder, file)
    try {
      const st = fs.statSync(full)
      if (!st.isFile() || st.size > MAX_READ) continue
      read++
      const text = fs.readFileSync(full, 'utf8')
      if (text.includes('\0')) continue
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const reason = secretContentReason(lines[i])
        if (reason) {
          findings.push({ path: file, kind: 'content', reason: `holds ${reason}`, line: i + 1 })
          break
        }
      }
    } catch {
      // Gone or unreadable: skip it.
    }
  }
  return { files: files.slice(0, MAX_PREVIEW), total: files.length, findings, needsInit }
}

// Add lines to the folder's .gitignore (once each).
export function addToGitignore(folder: string, files: readonly string[]): string[] {
  if (!files.length) return []
  const file = path.join(folder, '.gitignore')
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const have = new Set(current.split(/\r?\n/).map((l) => l.trim()))
  const lines = [...new Set(files.map(gitignoreLineFor))].filter((l) => !have.has(l))
  if (!lines.length) return []
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const sep = current && !current.endsWith('\n') ? eol : ''
  fs.appendFileSync(file, `${sep}# Kept out of Git by Evani.App (may hold secrets)${eol}${lines.join(eol)}${eol}`)
  return lines
}

export interface Identity {
  name: string
  email: string
}

// Who a commit is by, when git doesn't know yet (only for Evani.App's own commits).
async function identityPre(run: GitRunner, cwd: string, fallback: Identity): Promise<string[]> {
  const email = (await out(run, cwd, ['config', 'user.email']))?.trim()
  const name = (await out(run, cwd, ['config', 'user.name']))?.trim()
  const pre: string[] = []
  if (!name) pre.push('-c', `user.name=${fallback.name}`)
  if (!email) pre.push('-c', `user.email=${fallback.email}`)
  return pre
}

export function identityFor(account: GitHubAccount | null): Identity {
  return account ? { name: account.name || account.login, email: `${account.id ? `${account.id}+` : ''}${account.login}@users.noreply.github.com` } : { name: 'Evani.App user', email: 'evani@localhost' }
}

async function must(run: GitRunner, cwd: string, args: string[], o?: GitRunOptions): Promise<string> {
  const r = await run(cwd, args, o)
  if (r.error) throw new Error(`git couldn't start (${r.error}).`)
  if (r.timedOut) throw new Error(`git ${args[0]} took too long, so it was stopped.`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `git ${args[0]} failed`)
  return r.stdout
}

// git init (when needed), keep the left-out files out with .gitignore, and save a first version.
export async function startTracking(run: GitRunner, folder: string, leaveOut: readonly string[], who: Identity): Promise<string> {
  const top = await out(run, folder, ['rev-parse', '--show-toplevel'])
  if (top === null) await must(run, folder, ['init', '-q', '-b', 'main'])
  addToGitignore(folder, leaveOut)
  await must(run, folder, ['add', '-A', '--', '.'], { timeoutMs: WRITE_MS })
  const pre = await identityPre(run, folder, who)
  const staged = await run(folder, ['diff', '--cached', '--quiet'])
  if (staged.code === 0) throw new Error('There are no files to save yet.')
  await must(run, folder, ['commit', '-q', '-m', 'First version'], { pre, timeoutMs: WRITE_MS })
  return 'Saved a first version.'
}

// Stop tracking files (they stay on disk): one commit holding only that and
// the .gitignore lines, made on a separate index so anything you'd staged
// stays staged and out of it.
export async function stopTracking(run: GitRunner, root: string, files: readonly string[], who: Identity): Promise<string> {
  if (!files.length) return 'Nothing to stop tracking.'
  addToGitignore(root, files)
  const tmp = path.join(os.tmpdir(), `vibedeck-gh-index-${process.pid}-${Date.now()}`)
  const env = { ...quietEnv(), GIT_INDEX_FILE: tmp }
  try {
    await must(run, root, ['read-tree', 'HEAD'], { env })
    await must(run, root, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...files], { env })
    await must(run, root, ['add', '--', '.gitignore'], { env })
    const pre = await identityPre(run, root, who)
    await must(run, root, ['commit', '-q', '-m', 'Stop tracking files that may hold secrets'], { env, pre, timeoutMs: WRITE_MS })
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  // The real index, to match.
  await run(root, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...files])
  await run(root, ['add', '--', '.gitignore'])
  return `Stopped tracking ${files.length === 1 ? files[0] : `${files.length} files`}; they stay on this computer.`
}

// ---- Uploading ----

export interface RemoteDeps {
  run: GitRunner
  ep: GitHubEndpoints
  token: string
  baseEnv?: NodeJS.ProcessEnv
}

// The arguments and environment of one authenticated git run (exported for the tests).
export function authedRun(d: RemoteDeps, args: string[]): { args: string[]; pre: string[]; env: NodeJS.ProcessEnv } {
  return { args, pre: remotePre(d.ep), env: pushEnv(d.baseEnv ?? process.env, d.token, headerScope(d.ep)) }
}

export async function pushBranch(d: RemoteDeps, root: string, remote: string, branch: string): Promise<PushResult> {
  const a = authedRun(d, ['push', '--porcelain', '-u', remote, `refs/heads/${branch}:refs/heads/${branch}`])
  const r = await d.run(root, a.args, { pre: a.pre, env: a.env, timeoutMs: WRITE_MS })
  const said = maskToken(`${r.stderr}\n${r.stdout}`.trim(), d.token)
  if (r.error) return { ok: false, error: plainError('no-git', said) }
  if (r.timedOut) return { ok: false, error: plainError('network', said, "The upload got no answer for 10 minutes, so it was stopped. Check the connection and try again.") }
  if (r.code !== 0) {
    const kind = classifyGitError(said)
    return { ok: false, error: plainError(kind === 'unknown' ? 'push-rejected' : kind, said) }
  }
  return { ok: true, message: `Uploaded ${branch} to GitHub.` }
}

// Bring GitHub's side of the branch up to date locally (for ahead/behind), on your click.
export async function fetchBranch(d: RemoteDeps, root: string, remote: string, branch: string): Promise<PushResult> {
  const a = authedRun(d, ['fetch', '--quiet', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`])
  const r = await d.run(root, a.args, { pre: a.pre, env: a.env, timeoutMs: READ_MS })
  if (r.code === 0) return { ok: true }
  const said = maskToken(r.stderr.trim(), d.token)
  if (/couldn't find remote ref/i.test(said)) return { ok: true }
  return { ok: false, error: plainError(classifyGitError(said), said) }
}

// ---- Publishing ----

export interface PublishDeps extends RemoteDeps {
  ctx: ApiContext
  folder: string
  onProgress: (p: PublishProgress) => void
}

function freeRemoteName(remotes: Map<string, string>): string {
  if (!remotes.has('github')) return 'github'
  for (let i = 2; ; i++) if (!remotes.has(`github-${i}`)) return `github-${i}`
}

// Check, create, link, upload: each step reported as it goes.
export async function publishProject(form: PublishForm, d: PublishDeps): Promise<PublishProgress> {
  let p = newProgress()
  const emit = (e: PublishEvent) => {
    p = applyPublishEvent(p, e)
    d.onProgress(p)
  }
  const fail = (step: 'check' | 'create' | 'remote' | 'push', error: GitHubError) => {
    emit({ type: 'fail', step, error })
    return p
  }

  emit({ type: 'start', step: 'check' })
  if (!d.token) return fail('check', plainError('not-signed-in'))
  const name = String(form.name ?? '').trim()
  if (!isValidRepoName(name)) return fail('check', plainError('bad-name', undefined, undefined))
  const view = await projectView(d.run, d.folder)
  if (!view.git) return fail('check', plainError('no-git'))
  if (!view.repo || !view.root) return fail('check', plainError('not-a-repo'))
  if (!view.commits) return fail('check', plainError('no-commits'))
  if (!view.branch) return fail('check', plainError('unknown', undefined, 'This project isn’t on a branch right now. Switch to a branch in the Git tab first.'))
  if (view.linked) return fail('check', plainError('remote-exists', undefined, `This project is already linked to ${view.linked.ref.owner}/${view.linked.ref.repo} on GitHub.`))
  const remotes = await listRemotes(d.run, view.root)
  if (remotes.has('origin') && form.remoteChoice !== 'replace' && form.remoteChoice !== 'add') return fail('check', plainError('remote-exists'))
  const scan = await scanUpload(d.run, view.root)
  if (scan.findings.length && !form.secretsConfirmed) return fail('check', plainError('secrets'))
  emit({ type: 'done', step: 'check', note: `${scan.fileCount} ${scan.fileCount === 1 ? 'file' : 'files'} on ${view.branch}` })

  emit({ type: 'start', step: 'create' })
  let created: CreatedRepo
  try {
    created = await createRepo(d.ctx, { ...form, name })
  } catch (e) {
    const err = e instanceof GitHubApiError ? e.error : plainError('unknown', maskToken((e as Error).message, d.token))
    if (err.kind === 'name-taken') {
      const suggestion = suggestOtherName(name)
      return fail('create', { ...err, message: `${form.owner} already has a repository called "${name}". Try another name, like "${suggestion}".`, suggestion })
    }
    return fail('create', err)
  }
  emit({ type: 'repo', repo: { ...created.ref, url: created.webUrl, private: created.private } })
  emit({ type: 'done', step: 'create', note: `${created.ref.owner}/${created.ref.repo} (${created.private ? 'private' : 'public'})` })

  emit({ type: 'start', step: 'remote' })
  const url = githubRemoteUrl(created.ref)
  let remote = 'origin'
  try {
    if (!remotes.has('origin')) await must(d.run, view.root, ['remote', 'add', 'origin', url])
    else if (form.remoteChoice === 'replace') await must(d.run, view.root, ['remote', 'set-url', 'origin', url])
    else {
      remote = freeRemoteName(remotes)
      await must(d.run, view.root, ['remote', 'add', remote, url])
    }
  } catch (e) {
    return fail('remote', plainError('unknown', (e as Error).message, `The repository was created on GitHub, but linking this project to it failed.`))
  }
  emit({ type: 'done', step: 'remote', note: remote === 'origin' ? 'Linked as origin' : `Linked as "${remote}" (your other origin is kept)` })

  emit({ type: 'start', step: 'push' })
  const pushed = await pushBranch(d, view.root, remote, view.branch)
  if (!pushed.ok) {
    const err = pushed.error ?? plainError('push-rejected')
    return fail('push', { ...err, message: `${err.message} The repository was created and linked; use "Upload my latest changes" to try again.` })
  }
  emit({ type: 'done', step: 'push', note: `Uploaded ${view.branch}` })
  return p
}

// "Upload my latest changes": scan what's new, then push the branch.
export async function pushLatest(d: RemoteDeps & { folder: string }, secretsConfirmed: boolean): Promise<PushResult> {
  const view = await projectView(d.run, d.folder)
  if (!view.git) return { ok: false, error: plainError('no-git') }
  if (!view.repo || !view.root) return { ok: false, error: plainError('not-a-repo') }
  if (!view.commits) return { ok: false, error: plainError('no-commits') }
  if (!view.linked) return { ok: false, error: plainError('not-found', undefined, "This project isn't linked to GitHub yet.") }
  if (!view.branch) return { ok: false, error: plainError('unknown', undefined, 'This project isn’t on a branch right now. Switch to a branch in the Git tab first.') }
  if (!d.token) return { ok: false, error: plainError('not-signed-in') }
  const range = view.linked.tracking ? `${view.linked.tracking}..HEAD` : 'HEAD'
  const scan = await scanUpload(d.run, view.root, { range, onlyChanged: !!view.linked.tracking })
  if (scan.findings.length && !secretsConfirmed) return { ok: false, error: plainError('secrets'), findings: scan.findings }
  return pushBranch(d, view.root, view.linked.remote, view.branch)
}
