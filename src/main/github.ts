// The GitHub tab, Electron side (the work itself is in githubCore.ts):
//
//   - One GitHub account for all of Evani.App. Its token is kept only in
//     userData/github-account/token.bin, encrypted with Electron safeStorage
//     (Windows DPAPI); agents can't reach that folder (dataGuardCore.ts
//     PRIVATE_ITEMS), the token is masked wherever Evani.App shows text
//     (secretRedact.ts), and the window never receives it.
//   - Sign-in with GitHub's device flow (a code you enter on GitHub; the OAuth
//     app's client ID, which isn't a secret, is set in Settings → GitHub), or a
//     pasted personal access token.
//   - Publishing, uploading and starting to track a project happen only when
//     you click; each request is answered for Evani.App's own window only.
//   - A headless test copy can be pointed at a stand-in GitHub on this computer
//     (githubCore.ts endpointsFor); it never opens web pages.

import { safeStorage, shell, ipcMain, app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import {
  defaultGit,
  endpointsFor,
  fetchBranch,
  getAccount,
  getRepoInfo,
  GitHubApiError,
  identityFor,
  listOwners,
  maskToken,
  projectView,
  publishProject,
  pushLatest,
  scanUpload,
  signInKeeper,
  startDeviceFlow,
  startTracking,
  stopTracking,
  trackPreview,
  waitForDeviceToken,
  type ApiContext,
  type DeviceStart,
  type KeptSignIn
} from './githubCore'
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { findProject } from './store'
import { headless, registeredChannels, untrustedSenders } from './health'
import {
  GITHUB_SCOPES,
  plainError,
  type GitHubAccount,
  type GitHubProjectView,
  type GitHubSignInVia,
  type GitHubStatus,
  type PublishCheck,
  type PublishForm,
  type PublishProgress,
  type PushResult,
  type TrackPreview
} from '../shared/github'


const ep = endpointsFor(process.env, headless)
const dir = () => path.join(app.getPath('userData'), 'github-account')
const CONFIG = () => path.join(dir(), 'config.json')
const TOKEN = () => path.join(dir(), 'token.bin')

// The token, and for GitHub App sign-ins its refresh token and expiry
// (KeptSignIn), all inside the one encrypted file.
interface Saved extends KeptSignIn {
  via: GitHubSignInVia
  account: GitHubAccount
}

let ui: WebContents | null = null
let saved: Saved | null | undefined // undefined: not read yet
let clientId: string | null = null
let device: { start: DeviceStart; startedAt: number; cancelled: boolean } | null = null
let lastError: string | undefined
// GitHub said 401 to the saved sign-in (expired or revoked). Kept in memory:
// the next live check after a restart finds it again.
let expired = false
let lastLiveCheck = 0
const LIVE_CHECK_MS = 60_000
const busy = new Set<string>() // projects with a publish or upload running

export function setGitHubUi(webContents: WebContents): void {
  ui = webContents
}

// ---- Settings and the sign-in on disk ----

function readClientId(): string {
  if (clientId !== null) return clientId
  let value = ''
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG(), 'utf8'))
    if (typeof c?.clientId === 'string') value = c.clientId.trim()
  } catch {
    // Not set yet.
  }
  clientId = value
  return value
}

function writeClientId(value: string): void {
  const v = String(value ?? '').trim()
  if (v && !/^[A-Za-z0-9._-]{4,100}$/.test(v)) throw new Error('That doesn’t look like a GitHub app Client ID (letters and numbers, like Iv1.0123abcd or Ov23li...).')
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(CONFIG(), JSON.stringify({ clientId: v }, null, 2))
  clientId = v
}

function load(): Saved | null {
  if (saved !== undefined) return saved
  let found: Saved | null = null
  try {
    if (fs.existsSync(TOKEN()) && safeStorage.isEncryptionAvailable()) {
      const s = JSON.parse(safeStorage.decryptString(fs.readFileSync(TOKEN())))
      if (typeof s?.token === 'string' && s.token && s.account?.login) found = s
    }
  } catch (e) {
    console.error(`[github] couldn't read the saved sign-in: ${(e as Error).message}`)
  }
  saved = found
  setRedactionSecrets(secretsOf(found), 'github')
  return found
}

function save(next: Saved | null): void {
  if (next) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error(plainError('no-encryption').message)
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(TOKEN(), safeStorage.encryptString(JSON.stringify(next)))
  } else fs.rmSync(TOKEN(), { force: true })
  saved = next
  expired = false
  lastLiveCheck = next ? Date.now() : 0
  setRedactionSecrets(secretsOf(next), 'github')
}

// Both tokens are masked wherever Evani.App shows text.
const secretsOf = (s: Saved | null) => (s ? [...patternsFor(s.token), ...(s.refreshToken ? patternsFor(s.refreshToken) : [])] : [])

// Remembers what GitHub said about the saved sign-in; tells the tab when it changes.
function noteSignIn(ok: boolean): void {
  if (!load()) return
  lastLiveCheck = Date.now()
  if (expired === !ok) return
  expired = !ok
  changed()
}

// Renews the token before it runs out and once on a 401 (githubCore.ts).
const keeper = signInKeeper<Saved>({
  get: () => load(),
  put: (next) => save(next),
  clientId: () => readClientId(),
  ctx: (token) => ctx(token),
  now: () => Date.now(),
  onAuth: (ok) => noteSignIn(ok)
})
// What an upload or fetch result says about the sign-in.
const judgePush = (r: PushResult): 'ok' | 'auth' | 'other' => (r.ok ? 'ok' : r.error?.kind === 'auth' ? 'auth' : 'other')

// The header's "Signed in as" comes from a live answer, not only from disk:
// ask GitHub who the token belongs to (at most once a minute).
async function liveStatus(): Promise<GitHubStatus> {
  const s = load()
  if (s && Date.now() - lastLiveCheck > LIVE_CHECK_MS) {
    lastLiveCheck = Date.now()
    try {
      const account = await keeper.withSignIn((t) => getAccount(ctx(t)))
      const now = load()
      if (now && account.login !== now.account.login) save({ ...now, account })
    } catch {
      // Refused: the keeper marked it expired. Offline or GitHub busy: keep what we knew.
    }
  }
  return githubStatus()
}

const ctx = (token = load()?.token ?? null): ApiContext => ({ ep, fetch: globalThis.fetch, token })

export function githubStatus(): GitHubStatus {
  const s = load()
  return {
    clientId: readClientId(),
    encryption: safeStorage.isEncryptionAvailable(),
    account: s?.account ?? null,
    ...(s ? { via: s.via } : {}),
    device: device && !device.cancelled ? { userCode: device.start.userCode, verificationUri: device.start.verificationUri, expiresAt: device.startedAt + device.start.expiresIn * 1000 } : null,
    ...(lastError ? { error: lastError } : {}),
    ...(s && expired ? { expired: true } : {}),
    ...(ep.test ? { testMode: true } : {})
  }
}

function changed(): GitHubStatus {
  const status = githubStatus()
  if (ui && !ui.isDestroyed()) ui.send('github:changed', status)
  return status
}

// ---- Signing in ----

async function signIn(): Promise<GitHubStatus> {
  const id = readClientId()
  if (!id) throw new Error(plainError('no-client-id').message)
  if (!safeStorage.isEncryptionAvailable()) throw new Error(plainError('no-encryption').message)
  if (device) device.cancelled = true
  lastError = undefined
  let start: DeviceStart
  try {
    start = await startDeviceFlow(ctx(null), id, GITHUB_SCOPES)
  } catch (e) {
    throw new Error(e instanceof GitHubApiError ? e.error.message : (e as Error).message)
  }
  const mine = { start, startedAt: Date.now(), cancelled: false }
  device = mine
  void (async () => {
    try {
      const r = await waitForDeviceToken({
        ctx: ctx(null),
        clientId: id,
        start,
        startedAt: mine.startedAt,
        sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
        now: () => Date.now(),
        cancelled: () => mine.cancelled
      })
      if (mine.cancelled) return
      if ('token' in r) {
        const account = await getAccount(ctx(r.token))
        save({ ...r, via: 'device', account })
        lastError = undefined
      } else lastError = r.error
    } catch (e) {
      if (!mine.cancelled) lastError = e instanceof GitHubApiError ? e.error.message : maskToken((e as Error).message, saved?.token)
    } finally {
      if (device === mine) device = null
      changed()
    }
  })()
  return changed()
}

function cancelSignIn(): GitHubStatus {
  if (device) device.cancelled = true
  device = null
  return changed()
}

async function useToken(token: string): Promise<GitHubStatus> {
  const t = String(token ?? '').trim()
  if (!/^[A-Za-z0-9_]{20,255}$/.test(t)) throw new Error('That doesn’t look like a GitHub token. Fine-grained tokens start with github_pat_, classic ones with ghp_.')
  if (!safeStorage.isEncryptionAvailable()) throw new Error(plainError('no-encryption').message)
  let account: GitHubAccount
  try {
    account = await getAccount(ctx(t))
  } catch (e) {
    const err = e instanceof GitHubApiError ? e.error : plainError('unknown')
    throw new Error(err.kind === 'auth' ? 'GitHub didn’t accept that token. Check it was copied whole and hasn’t expired.' : err.message)
  }
  if (device) device.cancelled = true
  device = null
  save({ token: t, via: 'token', account })
  lastError = undefined
  return changed()
}

function signOut(): GitHubStatus {
  if (device) device.cancelled = true
  device = null
  save(null)
  lastError = undefined
  return changed()
}

// ---- The project ----

const folderOf = (projectId: string) => findProject(String(projectId)).path

// A relative path inside the project, or an error.
function safeRelative(p: unknown): string {
  const s = String(p ?? '').replace(/\\/g, '/')
  if (!s || s.startsWith('/') || /^[a-z]:/i.test(s) || s.split('/').includes('..') || /[\r\n\0]/.test(s)) throw new Error(`Not a file in this project: ${s}`)
  return s
}

async function projectInfo(projectId: string): Promise<GitHubProjectView> {
  const view = await projectView(defaultGit, folderOf(projectId))
  if (view.linked) {
    const linked = view.linked
    if (!load()) view.linked.lookupError = 'Sign in to see its details and upload changes.'
    else {
      try {
        const info = await keeper.withSignIn((t) => getRepoInfo(ctx(t), linked.ref))
        view.linked.visibility = info.visibility
        view.linked.webUrl = info.webUrl
        if (info.description) view.linked.description = info.description
        view.linked.lastChecked = Date.now()
      } catch (e) {
        view.linked.lookupError = e instanceof GitHubApiError ? e.error.message : 'GitHub couldn’t be asked about this repository.'
        if (e instanceof GitHubApiError) view.linked.lookupKind = e.error.kind
      }
    }
  }
  return view
}

async function prepare(projectId: string): Promise<PublishCheck> {
  const s = load()
  if (!s) return { ok: false, error: plainError('not-signed-in'), owners: [], findings: [], fileCount: 0 }
  const view = await projectView(defaultGit, folderOf(projectId))
  if (!view.git) return { ok: false, error: plainError('no-git'), owners: [], findings: [], fileCount: 0 }
  if (!view.repo || !view.root) return { ok: false, error: plainError('not-a-repo'), owners: [], findings: [], fileCount: 0 }
  if (!view.commits) return { ok: false, error: plainError('no-commits'), owners: [], findings: [], fileCount: 0 }
  let owners
  try {
    owners = await keeper.withSignIn((t) => listOwners(ctx(t), s.account))
  } catch (e) {
    return { ok: false, error: e instanceof GitHubApiError ? e.error : plainError('unknown'), owners: [], findings: [], fileCount: 0 }
  }
  const scan = await scanUpload(defaultGit, view.root)
  return { ok: true, owners, findings: scan.findings, fileCount: scan.fileCount, ...(view.branch ? { branch: view.branch } : {}) }
}

async function publish(projectId: string, form: PublishForm): Promise<PublishProgress> {
  const id = String(projectId)
  if (busy.has(id)) throw new Error('This project is already being uploaded.')
  busy.add(id)
  const send = (progress: PublishProgress) => {
    if (ui && !ui.isDestroyed()) ui.send('github:progress', { projectId: id, progress })
  }
  try {
    const f: PublishForm = {
      owner: String(form?.owner ?? ''),
      ownerKind: form?.ownerKind === 'org' ? 'org' : 'user',
      name: String(form?.name ?? ''),
      description: String(form?.description ?? '').slice(0, 350),
      private: form?.private !== false,
      ...(form?.remoteChoice === 'replace' || form?.remoteChoice === 'add' ? { remoteChoice: form.remoteChoice } : {}),
      secretsConfirmed: form?.secretsConfirmed === true
    }
    // Renewed first if it is about to run out; no retry (a half-done publish
    // can't simply run again), and "Upload my latest changes" retries the push.
    const token = (await keeper.fresh())?.token ?? ''
    return await publishProject(f, { run: defaultGit, ep, token, ctx: ctx(token || null), folder: folderOf(id), onProgress: send })
  } finally {
    busy.delete(id)
  }
}

async function upload(projectId: string, confirmed: boolean): Promise<PushResult> {
  const id = String(projectId)
  if (busy.has(id)) throw new Error('This project is already being uploaded.')
  busy.add(id)
  try {
    if (!load()) return await pushLatest({ run: defaultGit, ep, token: '', folder: folderOf(id) }, confirmed === true)
    return await keeper.withSignIn((token) => pushLatest({ run: defaultGit, ep, token, folder: folderOf(id) }, confirmed === true), judgePush)
  } finally {
    busy.delete(id)
  }
}

async function refresh(projectId: string): Promise<PushResult> {
  if (!load()) return { ok: false, error: plainError('not-signed-in') }
  const view = await projectView(defaultGit, folderOf(projectId))
  const linked = view.linked
  if (!linked || !view.root || !view.branch) return { ok: true }
  const root = view.root
  const branch = view.branch
  // An 'auth' failure (401, or git asking for a username because the token
  // didn't do) renews once and tries again; still refused means expired.
  return keeper.withSignIn((token) => fetchBranch({ run: defaultGit, ep, token }, root, linked.remote, branch), judgePush)
}

// Only GitHub's own pages (a test copy opens nothing).
function open(url: unknown): boolean {
  const u = String(url ?? '')
  if (ep.test) return false
  if (!/^https:\/\/github\.com\//i.test(u)) return false
  void shell.openExternal(u)
  return true
}

// ---- Requests from the window ----

function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!ui || ui.isDestroyed() || event.sender.id !== ui.id || untrustedSenders.has(event.sender)) throw new Error('Not allowed.')
    return fn(...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

export function registerGitHub(): void {
  handle('github:status', () => liveStatus())
  handle('github:setClientId', (value: string) => {
    writeClientId(value)
    return changed()
  })
  handle('github:signIn', () => signIn())
  handle('github:cancelSignIn', () => cancelSignIn())
  handle('github:useToken', (token: string) => useToken(token))
  handle('github:signOut', () => signOut())
  handle('github:project', (projectId: string) => projectInfo(projectId))
  handle('github:prepare', (projectId: string) => prepare(projectId))
  handle('github:trackPreview', (projectId: string): Promise<TrackPreview> => trackPreview(defaultGit, folderOf(projectId)))
  handle('github:track', (projectId: string, leaveOut: string[]) =>
    startTracking(defaultGit, folderOf(projectId), (Array.isArray(leaveOut) ? leaveOut : []).map(safeRelative), identityFor(load()?.account ?? null))
  )
  handle('github:stopTracking', async (projectId: string, files: string[]) => {
    const view = await projectView(defaultGit, folderOf(projectId))
    if (!view.root || !view.commits) throw new Error(plainError('no-commits').message)
    return stopTracking(defaultGit, view.root, (Array.isArray(files) ? files : []).map(safeRelative), identityFor(load()?.account ?? null))
  })
  handle('github:publish', (projectId: string, form: PublishForm) => publish(projectId, form))
  handle('github:push', (projectId: string, confirmed: boolean) => upload(projectId, confirmed))
  handle('github:refresh', (projectId: string) => refresh(projectId))
  handle('github:open', (url: string) => open(url))
}

// At start: the saved token is masked from the first moment (secretRedact.ts).
export function initGitHub(): void {
  load()
}
