// Share to X, the Electron side: each project's X account connection (OAuth
// 2.0 with PKCE, approved in an Evani.App window in the project's own X session,
// never your browser: xWeb.ts authorizeInProjectWindow), tokens kept per
// project, encrypted with Electron safeStorage, never sent to the window or Claude,
// media checks and fixes, posting, the history of posts, and drafts that
// Claude writes with the x-share MCP server (src/mcp/x-share/server.mjs).
//
// Everything lives in Evani.App's data folder (%APPDATA%\Evani.App\x-share):
//   config.json    Client ID, port, each project's connected account (nothing secret)
//   secrets.bin    client secret and each project's tokens, encrypted with safeStorage
//   history.json   posts made from Evani.App (the MCP server reads this)
//   drafts/        drafts from Claude, just written by the x-share server; each
//                  is moved into its project's X tab › Drafts list (xWeb.ts
//                  importShareDraft) and its file put in drafts/imported/
//                  (one it refuses, e.g. media from outside the project, in
//                  drafts/rejected/)
//   media/         files made by "Fix for X"
//
// Posting: only `x:post`, which the Share panel calls after you click Post and
// confirm the account. Claude's tools can only write drafts.

import { app, dialog, nativeImage, safeStorage, type BrowserWindow, type OpenDialogOptions, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { redactSecrets } from './secretRedact'
import { writeFileAtomicSync } from './atomicWriteCore'
import {
  checkMedia,
  checkMediaSet,
  countPostChars,
  maxPostChars,
  type XAccount,
  type XDraft,
  type XEngine,
  type XFixOptions,
  type XFoundCredentials,
  type XMediaInfo,
  type XPostInput,
  type XPostRecord,
  type XPostResult,
  type XProgress,
  type XStatus
} from '../shared/xshare'
import {
  X_SCOPES,
  authorizeUrl,
  createXClient,
  exchangeCode,
  makePkce,
  postUrl,
  publishThread,
  redirectUriFor,
  refreshTokens,
  revokeToken,
  type XCredentials,
  type XTokens
} from './xApi'
import { detectEngines, findTools, frameThumb, probeMedia, runFix, type Tools } from './xMedia'
import type { ShareDraftImport } from './xWebCore'
import { findOnPath } from './claude'
import { getState } from './store'
import { missingPictureMessage } from '../shared/clearedPicture'
import { setXDraftingSwitch } from './xWebTool'
import { headless } from './health'

// The project's X session (xWeb.ts), handed in by index.ts (no import: it would tie the modules' start order together).
export interface XSessionWindows {
  authorizeUrl: string // X's OAuth authorisation page
  authorize: (projectId: string, p: { url: string; redirectUri: string; state: string }) => { code: Promise<string>; cancel: () => void }
  openPost: (projectId: string, url: unknown) => Promise<string | null> // a plain note while the page is busy
}
let xSession: XSessionWindows | null = null
export function setXSessionWindows(w: XSessionWindows): void {
  xSession = w
}
const session = (): XSessionWindows => {
  if (!xSession) throw new Error('Evani.App’s X tab isn’t ready yet.')
  return xSession
}

const DEFAULT_PORT = 18923
// Test instances only: the fake X's API (scripts/xweb-fake-x.mjs).
const TEST_API = process.env.VIBEDECK_X_API_BASE ?? ''
const API_BASE = headless && process.env.VIBEDECK_X_TEST === '1' && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(TEST_API) ? TEST_API : undefined

interface Config {
  clientId: string
  clientIdSource?: string
  port: number
  mcpEnabled: boolean
  accounts: Record<string, XAccount> // project id -> its connected account
}

interface Secrets {
  clientSecret?: string
  projects?: Record<string, XTokens> // project id -> its tokens
}

const dir = () => path.join(app.getPath('userData'), 'x-share')
const configFile = () => path.join(dir(), 'config.json')
const secretsFile = () => path.join(dir(), 'secrets.bin')
const historyFile = () => path.join(dir(), 'history.json')
const draftsDir = () => path.join(dir(), 'drafts')
const mediaDir = () => path.join(dir(), 'media')

let ui: WebContents | null = null
let win: (() => BrowserWindow | null) | null = null
let config: Config | null = null
let secrets: Secrets | null = null
let tools: Tools | null = null
const connecting = new Map<string, () => void>() // project id -> cancel its Connect window
const lastErrors = new Map<string, string>() // project id -> what went wrong last
let posting = false

export function setXUi(webContents: WebContents, window: () => BrowserWindow | null): void {
  ui = webContents
  win = window
}

function emit(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

// Through a temporary file whose rename retries while Windows' scanner holds the file (code audit 2026-10-22).
function writeJson(file: string, value: unknown): void {
  writeFileAtomicSync(file, JSON.stringify(value, null, 2))
}

function getConfig(): Config {
  if (config) return config
  const saved = readJson<Partial<Config> & { account?: unknown }>(configFile(), {})
  // Before projects had their own: one account for everything. It belonged to no project, so it goes.
  delete saved.account
  config = { clientId: '', port: DEFAULT_PORT, mcpEnabled: true, ...saved, accounts: saved.accounts && typeof saved.accounts === 'object' ? saved.accounts : {} }
  return config
}

// "Let Claude draft posts" is one switch for both sets of drafting tools: this server's and the X tab's
// x_draft_post / x_draft_reply (xWebTool.ts asks it when a chat starts and on every draft call).
setXDraftingSwitch(() => getConfig().mcpEnabled)

function saveConfig(): void {
  writeJson(configFile(), getConfig())
}

// ---- Secrets (client secret and tokens), encrypted with safeStorage ----

function getSecrets(): Secrets {
  if (secrets) return secrets
  secrets = {}
  try {
    if (fs.existsSync(secretsFile()) && safeStorage.isEncryptionAvailable()) {
      secrets = JSON.parse(safeStorage.decryptString(fs.readFileSync(secretsFile())))
      delete (secrets as { tokens?: unknown }).tokens // the old one-account-for-everything login
    }
  } catch {
    // Unreadable (e.g. copied from another machine): start over.
    secrets = {}
  }
  return secrets!
}

function saveSecrets(change: (s: Secrets) => void): void {
  const s = getSecrets()
  change(s)
  if (s.projects && !Object.keys(s.projects).length) delete s.projects
  if (!s.clientSecret && !s.projects) {
    fs.rmSync(secretsFile(), { force: true })
    return
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error("This computer can't encrypt secrets for Evani.App (safeStorage is unavailable), so nothing was saved.")
  writeFileAtomicSync(secretsFile(), safeStorage.encryptString(JSON.stringify(s))) // a cut-short file would lose every X sign-in (code audit 2026-10-22)
}

function credentials(): XCredentials {
  const clientId = getConfig().clientId.trim()
  if (!clientId) throw new Error('Add your X app\'s Client ID in Settings → X first.')
  const clientSecret = getSecrets().clientSecret
  return clientSecret ? { clientId, clientSecret } : { clientId }
}

function getTools(): Tools {
  return (tools ??= findTools(findOnPath))
}

// ---- Status ----

// A project Evani.App knows (its id), or undefined.
function projectOf(raw: unknown): string | undefined {
  return typeof raw === 'string' && getState().projects.some((p) => p.id === raw) ? raw : undefined
}

function needProject(raw: unknown): string {
  const id = projectOf(raw)
  if (!id) throw new Error('Pick a project first: each project connects its own X account.')
  return id
}

// The X app's settings, and the given project's connection (none without a project).
export function xStatus(rawProjectId?: unknown): XStatus {
  const c = getConfig()
  const t = getTools()
  const projectId = projectOf(rawProjectId)
  const account = projectId && getSecrets().projects?.[projectId] ? c.accounts[projectId] : undefined
  const lastError = projectId ? lastErrors.get(projectId) : undefined
  return {
    ...(projectId ? { projectId } : {}),
    clientId: c.clientId,
    clientIdSource: c.clientIdSource,
    hasSecret: !!getSecrets().clientSecret,
    redirectUri: redirectUriFor(c.port),
    port: c.port,
    scopes: X_SCOPES,
    encryption: safeStorage.isEncryptionAvailable(),
    connecting: !!projectId && connecting.has(projectId),
    ...(account ? { account } : {}),
    mcpEnabled: c.mcpEnabled,
    ffmpeg: !!t.ffmpeg && !!t.ffprobe,
    ...(lastError ? { lastError } : {})
  }
}

// The window asks again for the project it shows.
function statusChanged(projectId?: string): XStatus {
  const s = xStatus(projectId)
  emit('x:status', s)
  return s
}

// `clientSecret`: a string sets it, null removes it, undefined keeps it.
export function setXConfig(changes: { clientId?: string; clientSecret?: string | null; port?: number; mcpEnabled?: boolean }, projectId?: unknown): XStatus {
  const c = getConfig()
  if (changes.clientId !== undefined && changes.clientId.trim() !== c.clientId) {
    c.clientId = changes.clientId.trim()
    c.clientIdSource = 'Settings'
    // A login belongs to the app it was made with.
    clearLogins()
  }
  if (changes.port !== undefined) {
    const port = Math.floor(changes.port)
    if (!(port >= 1024 && port <= 65535)) throw new Error('Use a port between 1024 and 65535.')
    c.port = port
  }
  if (changes.mcpEnabled !== undefined) c.mcpEnabled = changes.mcpEnabled
  if (changes.clientSecret !== undefined) {
    const secret = changes.clientSecret?.trim() || undefined
    saveSecrets((s) => (s.clientSecret = secret))
  }
  saveConfig()
  return statusChanged(projectOf(projectId))
}

// ---- Credentials already on this machine ----
// Environment variables, and .env files in the projects folder and its
// projects (read only). Values stay here; the UI gets a hint of the Client ID.

const ID_KEY = /^(?:X|TWITTER)_(?:API_)?(?:OAUTH2?_)?CLIENT_ID$/
const SECRET_KEY = /^(?:X|TWITTER)_(?:API_)?(?:OAUTH2?_)?CLIENT_SECRET$/
const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local', '.env.production']

const found = new Map<string, { info: XFoundCredentials; clientId: string; secret?: string }>()

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let value = m[2]
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    else value = value.replace(/\s+#.*$/, '')
    out[m[1]] = value.trim()
  }
  return out
}

const hint = (v: string) => (v.length > 10 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '…')

function collect(source: string, vars: Record<string, string>): void {
  for (const [key, value] of Object.entries(vars)) {
    if (!ID_KEY.test(key) || !value) continue
    const secretKey = key.replace(/CLIENT_ID$/, 'CLIENT_SECRET')
    const secret = SECRET_KEY.test(secretKey) ? vars[secretKey] : undefined
    const id = `${source}#${key}`
    found.set(id, {
      info: { id, source, clientIdKey: key, clientIdHint: hint(value), ...(secret ? { secretKey } : {}) },
      clientId: value,
      ...(secret ? { secret } : {})
    })
  }
}

export function findXCredentials(): XFoundCredentials[] {
  found.clear()
  collect('Environment', Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>)
  const state = getState()
  const folders = new Set<string>()
  const root = state.settings.projectsRoot
  folders.add(root)
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.')) folders.add(path.join(root, d.name))
  } catch {
    // No projects folder.
  }
  for (const p of state.projects) folders.add(p.path)
  for (const folder of folders) {
    for (const name of ENV_FILES) {
      const file = path.join(folder, name)
      try {
        if (fs.statSync(file).size > 256 * 1024) continue
        collect(file, parseEnv(fs.readFileSync(file, 'utf8')))
      } catch {
        // Not there.
      }
    }
  }
  return [...found.values()].map((f) => f.info)
}

export function useXCredentials(id: string, projectId?: unknown): XStatus {
  const f = found.get(id)
  if (!f) throw new Error('Those credentials are no longer available. Search again.')
  const c = getConfig()
  if (c.clientId !== f.clientId) clearLogins()
  c.clientId = f.clientId
  c.clientIdSource = f.info.source
  saveSecrets((s) => (s.clientSecret = f.secret))
  saveConfig()
  return statusChanged(projectOf(projectId))
}

// ---- Connecting (each project its own account) ----

function clearLogin(projectId: string): void {
  if (getSecrets().projects?.[projectId]) saveSecrets((s) => delete s.projects![projectId])
  delete getConfig().accounts[projectId]
}

// Every project's (the X app changed: their logins belong to the old one).
function clearLogins(): void {
  if (getSecrets().projects) saveSecrets((s) => delete s.projects)
  getConfig().accounts = {}
}

const refreshing = new Map<string, Promise<XTokens>>()

// The project's access token, refreshed when it's about to expire or after a 401.
async function token(projectId: string, force = false): Promise<string> {
  const tokens = getSecrets().projects?.[projectId]
  if (!tokens) throw Object.assign(new Error('Connect this project’s X account in Settings → X first.'), { kind: 'auth' })
  if (!force && tokens.expiresAt - 60_000 > Date.now()) return tokens.accessToken
  if (!tokens.refreshToken) throw new Error('This project’s X login has expired. Reconnect in Settings → X.')
  let running = refreshing.get(projectId)
  if (!running) {
    running = refreshTokens({ apiBase: API_BASE, creds: credentials(), refreshToken: tokens.refreshToken })
      .then((next) => {
        saveSecrets((s) => ((s.projects ??= {})[projectId] = next))
        return next
      })
      .catch((e) => {
        // A rejected refresh token can't be used again: sign out so the panel says reconnect.
        if (e?.kind === 'auth') {
          clearLogin(projectId)
          saveConfig()
          lastErrors.set(projectId, e.message)
          statusChanged(projectId)
        }
        throw e
      })
      .finally(() => refreshing.delete(projectId))
    refreshing.set(projectId, running)
  }
  return (await running).accessToken
}

const client = (projectId: string) => createXClient({ token: (force) => token(projectId, force), apiBase: API_BASE })

// Connect a project's X account: X's authorisation page opens in an Evani.App
// window in the project's own X session (signed in as the project's account,
// or you sign in there), never in your browser. The window catches X's
// redirect back to the registered callback address (nothing listens on it),
// checks the state, and the code is exchanged with the PKCE verifier here.
export async function connectX(rawProjectId: unknown): Promise<XStatus> {
  const projectId = needProject(rawProjectId)
  const creds = credentials()
  if (!safeStorage.isEncryptionAvailable()) throw new Error("This computer can't encrypt the login for Evani.App (safeStorage is unavailable).")
  connecting.get(projectId)?.()
  const c = getConfig()
  const pkce = makePkce()
  const redirectUri = redirectUriFor(c.port)
  const url = authorizeUrl({ clientId: creds.clientId, redirectUri, state: pkce.state, challenge: pkce.challenge, base: session().authorizeUrl })
  const flow = session().authorize(projectId, { url, redirectUri, state: pkce.state })
  connecting.set(projectId, flow.cancel)
  lastErrors.delete(projectId)
  statusChanged(projectId)
  try {
    const code = await flow.code
    const tokens = await exchangeCode({ apiBase: API_BASE, creds, code, verifier: pkce.verifier, redirectUri })
    saveSecrets((s) => ((s.projects ??= {})[projectId] = tokens))
    const me = await client(projectId).me()
    c.accounts[projectId] = { ...me, connectedAt: Date.now(), checkedAt: Date.now() }
    saveConfig()
  } catch (e) {
    lastErrors.set(projectId, (e as Error).message)
    throw e
  } finally {
    if (connecting.get(projectId) === flow.cancel) connecting.delete(projectId)
    flow.cancel()
    statusChanged(projectId)
  }
  return xStatus(projectId)
}

export function cancelConnectX(rawProjectId: unknown): XStatus {
  const projectId = projectOf(rawProjectId)
  if (projectId) {
    connecting.get(projectId)?.()
    connecting.delete(projectId)
  }
  return statusChanged(projectId)
}

export async function disconnectX(rawProjectId: unknown): Promise<XStatus> {
  const projectId = needProject(rawProjectId)
  await forgetXApiLogin(projectId)
  return statusChanged(projectId)
}

// The project's tokens: X is asked to forget them too (best effort), then they go.
async function forgetXApiLogin(projectId: string): Promise<void> {
  connecting.get(projectId)?.()
  connecting.delete(projectId)
  const tokens = getSecrets().projects?.[projectId]
  if (tokens) {
    const creds = (() => {
      try {
        return credentials()
      } catch {
        return null
      }
    })()
    if (creds) {
      await Promise.allSettled([
        revokeToken({ apiBase: API_BASE, creds, token: tokens.accessToken, hint: 'access_token' }),
        ...(tokens.refreshToken ? [revokeToken({ apiBase: API_BASE, creds, token: tokens.refreshToken, hint: 'refresh_token' })] : [])
      ])
    }
  }
  clearLogin(projectId)
  saveConfig()
  lastErrors.delete(projectId)
}

// The project was removed from Evani.App: its X API login goes.
export async function removeXShareProject(projectId: string): Promise<void> {
  if (!getSecrets().projects?.[projectId] && !getConfig().accounts[projectId]) return
  await forgetXApiLogin(projectId).catch(() => {})
}

// Read the account again (handle, Premium); a read-only call.
export async function refreshXAccount(rawProjectId: unknown): Promise<XStatus> {
  const projectId = needProject(rawProjectId)
  const me = await client(projectId).me()
  const c = getConfig()
  c.accounts[projectId] = { ...me, connectedAt: c.accounts[projectId]?.connectedAt ?? Date.now(), checkedAt: Date.now() }
  saveConfig()
  lastErrors.delete(projectId)
  return statusChanged(projectId)
}

// ---- Media ----

export async function pickXMedia(): Promise<string[]> {
  const w = win?.()
  const options: OpenDialogOptions = {
    title: 'Add media to share on X',
    defaultPath: getState().settings.projectsRoot,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Images, GIFs and videos', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'] },
      { name: 'All files', extensions: ['*'] }
    ]
  }
  const result = w ? await dialog.showOpenDialog(w, options) : await dialog.showOpenDialog(options)
  return result.canceled ? [] : result.filePaths
}

async function thumbFor(info: XMediaInfo): Promise<string | undefined> {
  if (info.kind === 'video') return frameThumb(info.path, getTools(), info.duration && info.duration > 2 ? 1 : 0)
  if (info.kind === 'gif' && info.size <= 16 * 1024 * 1024) return `data:image/gif;base64,${fs.readFileSync(info.path).toString('base64')}`
  const image = nativeImage.createFromPath(info.path)
  if (!image.isEmpty()) {
    const { width, height } = image.getSize()
    info.width = width
    info.height = height
    return image.resize(width > height ? { width: Math.min(width, 640) } : { height: Math.min(height, 640) }).toDataURL()
  }
  if (info.size <= 6 * 1024 * 1024) return `data:${info.mime};base64,${fs.readFileSync(info.path).toString('base64')}`
  return frameThumb(info.path, getTools())
}

// Details and a preview for each file (failures come back as an error per file).
export async function inspectXMedia(paths: string[]): Promise<(XMediaInfo | { path: string; error: string })[]> {
  return Promise.all(
    paths.slice(0, 8).map(async (p) => {
      const full = path.resolve(p)
      try {
        const info = await probeMedia(full, getTools())
        info.thumb = await thumbFor(info)
        info.converted = isInside(mediaDir(), full)
        return info
      } catch (e) {
        // A picture the Disk clean-up removed says so in the words the window shows as its note.
        return { path: full, error: missingPictureMessage(full, (e as Error).message) }
      }
    })
  )
}

function isInside(folder: string, file: string): boolean {
  const rel = path.relative(folder, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Make a copy that suits X with ffmpeg; the original is never changed.
export async function fixXMedia(file: string, options: XFixOptions): Promise<XMediaInfo> {
  const full = path.resolve(file)
  const info = await probeMedia(full, getTools())
  const progress = (fraction: number) =>
    emit('x:progress', { job: full, phase: 'convert', label: 'Converting with ffmpeg', fraction } satisfies XProgress)
  progress(0)
  try {
    const out = await runFix(info, options, mediaDir(), getTools(), progress)
    const result = await probeMedia(out, getTools())
    result.thumb = await thumbFor(result)
    result.converted = true
    emit('x:progress', { job: full, phase: 'done', label: 'Converted' } satisfies XProgress)
    return result
  } catch (e) {
    emit('x:progress', { job: full, phase: 'error', label: (e as Error).message } satisfies XProgress)
    throw e
  }
}

export function xEngines(projectId?: string): XEngine[] {
  const project = getState().projects.find((p) => p.id === projectId)
  return project ? detectEngines(project.path) : []
}

// ---- History ----

export function xHistory(): XPostRecord[] {
  const list = readJson<XPostRecord[]>(historyFile(), [])
  return Array.isArray(list) ? list : []
}

function addHistory(record: XPostRecord): void {
  writeJson(historyFile(), [record, ...xHistory()].slice(0, 500))
}

// ---- Posting (only from the Share panel, after you confirm) ----

// `confirmedHandle`: the @handle the confirmation showed. If the connected
// account changed since, nothing is posted. As the project's own account only.
export async function postToX(input: XPostInput, confirmedHandle: string): Promise<XPostResult> {
  const c = getConfig()
  const projectId = needProject(input?.projectId)
  const account = getSecrets().projects?.[projectId] ? c.accounts[projectId] : undefined
  if (!account) throw new Error('Connect this project’s X account in Settings → X first.')
  if (confirmedHandle.replace(/^@/, '').toLowerCase() !== account.username.toLowerCase())
    throw new Error(`You confirmed posting as @${confirmedHandle.replace(/^@/, '')}, but Evani.App is connected as @${account.username}. Nothing was posted.`)
  if (posting) throw new Error('A post is already being sent.')

  const text = input.text ?? ''
  const replies = (input.replies ?? []).map((r) => r.text).filter((t) => t.trim())
  const limit = maxPostChars(account)
  if (!text.trim() && !input.media.length) throw new Error('Write something or add media first.')
  if (countPostChars(text) > limit) throw new Error(`The post is over ${limit} characters.`)
  replies.forEach((r, i) => {
    if (countPostChars(r) > limit) throw new Error(`Reply ${i + 1} is over ${limit} characters.`)
  })

  posting = true
  const progress = (label: string, phase: XProgress['phase'], fraction?: number) => emit('x:progress', { job: 'post', phase, label, fraction } satisfies XProgress)
  try {
    // Check the files again as they are now.
    progress('Checking media', 'upload', 0)
    const media: XMediaInfo[] = []
    for (const p of input.media) media.push(await probeMedia(path.resolve(p), getTools()))
    const errors = [...checkMediaSet(media), ...media.flatMap((m) => checkMedia(m, account.longVideo).map((i) => ({ ...i, message: `${m.name}: ${i.message}` })))].filter(
      (i) => i.level === 'error'
    )
    if (errors.length) throw new Error(`Fix the media first:\n${errors.map((e) => `- ${e.message}`).join('\n')}`)

    const result = await publishThread(
      client(projectId),
      { text, media: media.map((m) => ({ path: m.path, size: m.size, mime: m.mime, kind: m.kind })), replies },
      (label, phase, fraction) => progress(label, phase, fraction)
    )
    const url = postUrl(account.username, result.id)
    addHistory({
      id: result.id,
      url,
      text,
      handle: account.username,
      postedAt: Date.now(),
      media: media.map((m) => ({ name: m.name, kind: m.kind })),
      replies: result.replyIds.map((id, i) => ({ id, url: postUrl(account.username, id), text: replies[i] })),
      ...(input.draftId ? { fromDraft: true } : {}),
      projectId
    })
    if (input.draftId) discardXDraft(input.draftId)
    progress(result.partialError ? 'Posted, but a reply failed' : 'Posted', 'done', 1)
    return {
      id: result.id,
      url,
      replyIds: result.replyIds,
      ...(result.partialError ? { partialError: result.partialError } : {})
    }
  } catch (e) {
    progress((e as Error).message, 'error')
    if ((e as any)?.kind === 'auth') {
      lastErrors.set(projectId, (e as Error).message)
      statusChanged(projectId)
    }
    throw e
  } finally {
    posting = false
  }
}

// ---- Drafts from Claude (written by the x-share MCP server) ----
//
// Each one goes into its project's X tab › Drafts list (one list for both
// drafting tools), quietly: no dialog pops up; the chat gets a small "Draft
// saved" card. Its file is then kept in drafts/imported/ (never deleted, nor
// its media). One whose project Evani.App can't tell stays here, listed in the
// Share to X dialog as before.

const drafts = new Map<string, XDraft>()
const importedDir = () => path.join(draftsDir(), 'imported')
// Refused drafts (media from outside the project, over X's limits, too many
// waiting): set aside here, never deleted, and not tried again this run.
const rejectedDir = () => path.join(draftsDir(), 'rejected')
const refusedIds = new Set<string>()
let importer: ((raw: unknown) => ShareDraftImport) | null = null
export function setXDraftImporter(fn: (raw: unknown) => ShareDraftImport): void {
  importer = fn
}

// Into the X tab's list (or refused); true: the file was put away.
function importDraftFile(name: string, raw: unknown): boolean {
  if (!importer) return false
  let result: ShareDraftImport
  try {
    result = importer(raw)
  } catch {
    return false
  }
  if (result === 'kept') return false
  if (result === 'refused') refusedIds.add(name.slice(0, -5))
  try {
    const dir = result === 'refused' ? rejectedDir() : importedDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.renameSync(path.join(draftsDir(), name), path.join(dir, name))
  } catch {
    // Still there: the next scan finds it already imported (the same id), or skips a refused one.
  }
  return true
}
let watcher: fs.FSWatcher | null = null
let scanTimer: NodeJS.Timeout | null = null

function cleanDraft(raw: any, id: string): XDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const strings = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : [])
  // Claude's words never carry a key-vault secret into a post (secretRedact.ts).
  return {
    id,
    text: typeof raw.text === 'string' ? redactSecrets(raw.text.slice(0, 25000)) : '',
    media: strings(raw.media, 4),
    replies: strings(raw.replies, 25).map(redactSecrets),
    ...(typeof raw.note === 'string' ? { note: redactSecrets(raw.note.slice(0, 2000)) } : {}),
    ...(typeof raw.project === 'string' ? { project: raw.project } : {}),
    ...(typeof raw.projectId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(raw.projectId) ? { projectId: raw.projectId } : {}),
    createdAt: Number(raw.createdAt) || Date.now()
  }
}

function scanDrafts(): void {
  let names: string[] = []
  try {
    names = fs.readdirSync(draftsDir()).filter((n) => n.endsWith('.json'))
  } catch {
    // No drafts yet.
  }
  const ids = new Set(names.map((n) => n.slice(0, -5)))
  let changed = false
  for (const id of [...drafts.keys()]) {
    if (!ids.has(id)) {
      drafts.delete(id)
      changed = true
    }
  }
  for (const name of names) {
    const id = name.slice(0, -5)
    if (drafts.has(id) || refusedIds.has(id) || !/^[\w-]{8,64}$/.test(id)) continue
    const raw = readJson<unknown>(path.join(draftsDir(), name), null)
    const draft = cleanDraft(raw, id)
    if (!draft) continue
    if (importDraftFile(name, raw)) continue
    drafts.set(id, draft)
    changed = true
  }
  if (changed) emit('x:drafts', xDrafts())
}

export function xDrafts(): XDraft[] {
  return [...drafts.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export function discardXDraft(id: string): XDraft[] {
  if (/^[\w-]{8,64}$/.test(id)) fs.rmSync(path.join(draftsDir(), `${id}.json`), { force: true })
  drafts.delete(id)
  emit('x:drafts', xDrafts())
  return xDrafts()
}

export function startXDrafts(): void {
  fs.mkdirSync(draftsDir(), { recursive: true })
  scanDrafts()
  try {
    const w = fs.watch(draftsDir(), () => {
      if (scanTimer) clearTimeout(scanTimer)
      scanTimer = setTimeout(() => scanDrafts(), 150)
    })
    // The folder deleted or locked (EPERM on Windows): stop watching rather
    // than crash, the same as when it can't be watched at all (below).
    w.on('error', () => {
      w.close()
      if (watcher === w) watcher = null
    })
    watcher = w
  } catch {
    // Can't watch: drafts show when the panel opens.
  }
}

export function stopXDrafts(): void {
  watcher?.close()
  watcher = null
  for (const cancel of connecting.values()) cancel()
  connecting.clear()
}

// ---- The x-share MCP server for orchestrator chats ----

export function xShareMcpServers(project: Project): Record<string, McpServerConfig> {
  if (!getConfig().mcpEnabled) return {}
  const script = path.join(app.getAppPath(), 'src', 'mcp', 'x-share', 'server.mjs')
  if (!fs.existsSync(script)) return {}
  const node = findOnPath('node')
  return {
    'x-share': {
      type: 'stdio',
      command: node ?? process.execPath,
      args: [script],
      // Scoped to the project: its drafts carry its id, and it lists only its own drafts and posts.
      // VIBEDECK_X_WEB_DIR: the X tabs' records, so x_list_drafts lists the project's Drafts list.
      env: {
        VIBEDECK_X_DIR: dir(),
        VIBEDECK_X_WEB_DIR: path.join(app.getPath('userData'), 'x-web'),
        VIBEDECK_PROJECT: project.path,
        VIBEDECK_PROJECT_ID: project.id,
        ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' })
      }
    }
  }
}

// ---- Test instances only (headless, VIBEDECK_X_TEST=1): a handle for the live check ----

if (headless && process.env.VIBEDECK_X_TEST === '1') {
  ;(globalThis as any).__vibedeckXShareTest = {
    setClientId: (clientId: string) => setXConfig({ clientId }),
    connect: (projectId: string) => connectX(projectId),
    cancel: (projectId: string) => cancelConnectX(projectId),
    status: (projectId?: string) => xStatus(projectId),
    disconnect: (projectId: string) => disconnectX(projectId)
  }
}

// ---- IPC ----

export function registerXShare(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  // Each project has its own connection: these take the project the window shows.
  handle('x:status', (projectId?: unknown) => xStatus(projectId))
  handle('x:setConfig', (changes: Parameters<typeof setXConfig>[0], projectId?: unknown) => setXConfig(changes, projectId))
  handle('x:findCredentials', () => findXCredentials())
  handle('x:useCredentials', (id: string, projectId?: unknown) => useXCredentials(id, projectId))
  handle('x:connect', (projectId: unknown) => connectX(projectId))
  handle('x:cancelConnect', (projectId: unknown) => cancelConnectX(projectId))
  handle('x:disconnect', (projectId: unknown) => disconnectX(projectId))
  handle('x:refreshAccount', (projectId: unknown) => refreshXAccount(projectId))
  handle('x:pickMedia', () => pickXMedia())
  handle('x:inspect', (paths: string[]) => inspectXMedia(paths))
  handle('x:fix', (file: string, options: XFixOptions) => fixXMedia(file, options))
  handle('x:engines', (projectId?: string) => xEngines(projectId))
  handle('x:history', () => xHistory())
  handle('x:drafts', () => xDrafts())
  handle('x:discardDraft', (id: string) => discardXDraft(id))
  // A post's link: in the project's own X tab (its session), never your browser.
  handle('x:openPost', (url: unknown, projectId: unknown) => session().openPost(needProject(projectId), url))
  // The only way to post. The Share panel calls it after you click Post and confirm.
  handle('x:post', (input: XPostInput, confirmedHandle: string) => postToX(input, confirmedHandle))
}
