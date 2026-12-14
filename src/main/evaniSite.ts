// The Website tab (every project, right after Mail; it can't be closed or
// hidden): the Evani website in ONE page shared by every project. It is a
// WebContentsView drawn over the tab (like the Browser and X tabs), so the
// page, its scroll and its history move with you from project to project.
//
//   - Its own session (persist:evani-site), shared with nothing else in
//     Evani.App: contextIsolation, sandbox, no Node, no downloads, no
//     permissions, no file:// or Evani.App asset requests. Evani.App's own
//     channels refuse it (lockDown).
//   - Its only preload is src/preload/evaniSiteGuest.ts: window.evaniHarness
//     (download, fork, save, upload, status). Requests are answered here only
//     for the site's own top page (its origin is checked on every call), then
//     checked again by evaniSiteCore.ts and confirmed by you in Evani.App's own
//     window before anything happens, into the project the tab is showing in.
//     The page never gets a token, key or signed link: plain words only.
//   - The page may show the site and the Evani server's own account pages;
//     other links open in your normal browser (https, at most one every 3 s).
//   - One sign-in: while Evani.App is signed in, so is the page (signInTab below;
//     the server's half is platform/server/src/webHandoff.ts). On first open, after
//     each sign-in, and when the account page finds no web session, the main process
//     asks the server for a one-time code (signed with the session and device key),
//     puts a secret bind cookie in this tab's browser only, and loads the code as a
//     POST (never in an address, history or log). Signing out of Evani.App clears this
//     tab's cookies and storage; signing out on the account page in the tab signs
//     Evani.App out too (the gate comes back; running work carries on).
//   - Where the site is: shared/evaniSite.ts (the local test site for now).
//     When it isn't running the tab says so and can start the local test site
//     (platform/server/src/local.ts) in the background, with Evani.App's own
//     Electron as Node and a data folder under the user-data folder; it stops
//     when Evani.App quits.

import { app, BrowserWindow, session as sessions, shell, WebContentsView, type Session, type WebContents } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { frameNavigationAllowed, type PageBox } from '../shared/browser'
import { ASSET_SCHEME } from '../shared/viewer'
import { audible, syncAudio } from '../shared/hiddenAudio'
import { parseEvaniLink } from '../shared/evaniLink'
import { SITE_BRIDGE, SITE_THEME, SITE_UPDATE, type EvaniSiteView, type SiteAddresses, type SiteState } from '../shared/evaniSite'
import { nextShown, parseBounds, parseProjectId, toViewBounds } from './browserCore'
import { headless, registeredChannels, untrustedSenders } from './health'
import { findProject, getState } from './store'
import { getClient, onEvaniSignedInChange, siteAddresses } from './evaniPlatform'
import {
  accountPostKind,
  createSiteDesk,
  handoffBody,
  handoffGuard,
  handoffNext,
  localServerLaunch,
  needsHandoff,
  sitePageMayOpen,
  tabKey,
  waitUntil,
  type SiteProject
} from './evaniSiteCore'

const PARTITION = 'persist:evani-site'
const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1200, height: 860 }
const PROBE_MS = 2500
const START_WAIT_MS = 40_000

let win: BrowserWindow | null = null
let view: WebContentsView | null = null
let shown: string | null = null // the project whose Website tab is on screen
let wanted: PageBox | null = null
let state: SiteState = 'idle'
let startError: string | undefined
let uploadAsked = 0
let theme: 'dark' | 'light' = 'dark'
let server: ChildProcess | null = null
let hardened = false
let addr: SiteAddresses | null = null

const addresses = (): SiteAddresses => (addr ??= siteAddresses())
const alive = (v: WebContentsView | null): v is WebContentsView => !!v && !v.webContents.isDestroyed()

function projectOf(id: string | null): SiteProject | null {
  if (!id) return null
  const p = getState().projects.find((x) => x.id === id)
  return p ? { id: p.id, name: p.name, path: p.path } : null
}

const desk = createSiteDesk({
  client: getClient,
  project: () => projectOf(shown),
  visible: () => alive(view) && !!shown && !!wanted && view.getVisible(),
  newId: () => randomUUID(),
  changed: () => emit(),
  log: (line) => console.log(line)
})

export function setEvaniSiteUi(window: BrowserWindow): void {
  win = window
  window.on('resize', () => win === window && applyBounds())
  window.on('closed', () => {
    if (win !== window) return
    win = null
    view = null
    shown = null
    wanted = null
    desk.cancel()
  })
}

// ---- What the window sees ----

export function siteView(): EvaniSiteView {
  const a = addresses()
  const wc = alive(view) ? view.webContents : null
  const d = desk.view()
  return {
    target: a.target,
    label: a.label,
    site: a.site,
    url: wc ? wc.getURL() : '',
    title: wc ? wc.getTitle().slice(0, 200) : '',
    state,
    canStartLocal: a.local && !!launchFor(a),
    ...(startError ? { startError } : {}),
    canGoBack: !!wc && wc.navigationHistory.canGoBack(),
    canGoForward: !!wc && wc.navigationHistory.canGoForward(),
    loading: !!wc && wc.isLoading(),
    projectId: shown,
    confirm: d.confirm,
    note: d.note,
    uploadAsked
  }
}

let emitTimer: NodeJS.Timeout | null = null
function emit(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    if (win && !win.isDestroyed()) win.webContents.send(SITE_UPDATE, siteView())
  }, 30)
}

function setState(next: SiteState, error?: string): void {
  state = next
  startError = error
  applyBounds()
  emit()
}

// ---- The session and the page ----

function sessionOf(): Session {
  const ses = sessions.fromPartition(PARTITION)
  if (hardened) return ses
  hardened = true
  ses.setSpellCheckerEnabled(false)
  const allowed = new Set(['clipboard-sanitized-write'])
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))
  ses.setDevicePermissionHandler(() => false)
  ses.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }))
  ses.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  ses.on('select-serial-port', (event, _ports, _wc, callback) => {
    event.preventDefault()
    callback('')
  })
  ses.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  const refuse = () => new Response('Not available in Evani.App’s Website tab', { status: 403, headers: { 'content-type': 'text/plain' } })
  ses.protocol.handle('file', refuse)
  ses.protocol.handle(ASSET_SCHEME, refuse)
  // Downloads go through the harness (Download in the page), never the browser's own.
  ses.on('will-download', (event) => event.preventDefault())
  // The account page's Sign out (the server signs this Evani.App out too) and Disconnect.
  ses.webRequest.onCompleted({ urls: ['*://*/v1/account/*'] }, (details) => {
    const kind = accountPostKind(details.url, details.method, details.statusCode, addresses().api)
    if (kind) void accountChanged(kind)
  })
  return ses
}

function ensureView(): WebContentsView {
  if (alive(view)) return view
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  const v = new WebContentsView({
    webPreferences: {
      session: sessionOf(),
      preload: path.join(__dirname, '../preload/evaniSiteGuest.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      safeDialogs: true,
      autoplayPolicy: 'document-user-activation-required'
    }
  })
  v.setBackgroundColor('#00000000')
  v.setVisible(false)
  v.setBounds(DEFAULT_BOUNDS)
  syncAudio(v.webContents, false) // silent until it's shown (applyBounds)
  win.contentView.addChildView(v)
  view = v
  wire(v.webContents)
  return v
}

// Evani.App's own channels refuse the page; no <webview>, no device pickers,
// frames only to web addresses.
function lockDown(wc: WebContents): void {
  untrustedSenders.add(wc)
  for (const channel of registeredChannels) {
    if (channel === SITE_BRIDGE) continue
    wc.ipc.handle(channel, () => {
      throw new Error('Not available to web pages')
    })
  }
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
  })
  wc.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
}

const mayOpen = (url: string) => {
  const a = addresses()
  return sitePageMayOpen(url, a.site, a.api)
}

// ---- One sign-in: the page is signed in as Evani.App's account ----

let signedInAs: string | null = null // the @handle the page was signed in as, this run
let signingIn: Promise<boolean> | null = null
const autoSignIn = handoffGuard(20_000)
let navStart = '' // where the page's current navigation started

async function appHandle(): Promise<string | null> {
  try {
    const s = await getClient().localStatus()
    return s.signedIn && s.handle ? s.handle : null
  } catch {
    return null
  }
}

// Signs the page in as the app's account, landing on `next`. False when it can't
// (signed out, offline, refused): the caller then shows the page as it is.
function signInTab(next: string): Promise<boolean> {
  if (signingIn) return signingIn
  signingIn = (async () => {
    const handle = await appHandle()
    if (!handle || !alive(view)) return false
    const bind = randomBytes(32).toString('base64url')
    let h: Awaited<ReturnType<ReturnType<typeof getClient>['webHandoff']>>
    try {
      h = await getClient().webHandoff(createHash('sha256').update(bind).digest('base64url'), next)
    } catch (e) {
      console.log(`[evani-site] the page wasn't signed in: ${(e as { code?: string })?.code ?? 'error'}`)
      return false
    }
    if (!mayOpen(h.url) || !alive(view)) return false
    const wc = view.webContents
    const at = new URL(h.url)
    const cookieUrl = `${at.origin}${h.cookiePath}`
    const ses = sessionOf()
    try {
      // The bind secret: in this tab's browser only, for the hand-off address only.
      await ses.cookies.set({ url: cookieUrl, name: h.cookie, value: bind, path: h.cookiePath, httpOnly: true, secure: at.protocol === 'https:', sameSite: 'strict', expirationDate: Math.floor(Date.now() / 1000) + 90 })
      // A POST: the code is in the body, never in an address, history or log.
      await wc.loadURL(h.url, { postData: [{ type: 'rawData', bytes: Buffer.from(handoffBody(h.code)) }], extraHeaders: 'Content-Type: application/x-www-form-urlencoded' })
    } catch {
      // stopped or failed: whatever the page shows now stays
    } finally {
      await ses.cookies.remove(cookieUrl, h.cookie).catch(() => {})
    }
    const landed = alive(view) ? view.webContents.getURL() : ''
    const ok = !!landed && new URL(landed).pathname !== at.pathname
    if (ok) {
      signedInAs = handle
      console.log(`[evani-site] the page is signed in as @${handle}`)
    }
    return ok
  })().finally(() => (signingIn = null))
  return signingIn
}

// The page should be signed in as the app's account and isn't yet (this run).
async function tabNeedsSignIn(): Promise<boolean> {
  const handle = await appHandle()
  return !!handle && signedInAs !== handle
}

// Evani.App signed out (Settings, the gate, the server, or the tab's own Sign out):
// clear this tab's cookies and storage (its partition only), then show the site.
async function signTabOut(): Promise<void> {
  signedInAs = null
  await sessionOf()
    .clearStorageData()
    .catch(() => {})
  if (!alive(view) || !view.webContents.getURL()) return
  const wc = view.webContents
  const url = wc.getURL()
  const signedOutPage = (() => {
    try {
      return new URL(url).pathname === '/v1/account/signout'
    } catch {
      return false
    }
  })()
  if (signedOutPage) return // "Signed out of Evani" stays on screen
  if (!url.startsWith(addresses().site)) void wc.loadURL(addresses().site).catch(() => {})
  else wc.reload()
}

async function accountChanged(kind: 'signout' | 'disconnect'): Promise<void> {
  const client = getClient()
  if (!(await client.localStatus()).signedIn) return
  if (kind === 'signout') {
    console.log('[evani-site] signed out on the account page in the tab: signing Evani.App out too')
    await client.signOut().catch(() => {})
  } else await client.checkSession().catch(() => 'unknown')
}

onEvaniSignedInChange((signedIn) => {
  if (!signedIn) return void signTabOut()
  autoSignIn.reset()
  signedInAs = null
  if (alive(view) && view.webContents.getURL() && state === 'up') {
    const a = addresses()
    void signInTab(handoffNext(view.webContents.getURL(), a.site, a.api))
  }
})

// A link to anywhere else: your normal browser, https only, at most one every 3 s,
// and only while the tab is on screen.
let lastOutside = 0
function openOutside(url: string): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return
  }
  if (u.protocol !== 'https:' || u.username || u.password) return
  if (headless || !shown || !alive(view) || !view.getVisible() || Date.now() - lastOutside < 3000) return
  lastOutside = Date.now()
  void shell.openExternal(u.toString())
}

// The page's one channel: answered only for the site's own top page.
function fromSite(wc: WebContents, frame: Electron.WebFrameMain | null): boolean {
  const top = wc.mainFrame
  if (!frame || frame.processId !== top.processId || frame.routingId !== top.routingId) return false
  try {
    return new URL(frame.url).origin === addresses().site
  } catch {
    return false
  }
}

function wire(wc: WebContents): void {
  lockDown(wc)
  // Alt+Home: the site's home from any page (the account page too); Alt+← / Alt+→.
  wc.on('before-input-event', (event, input) => {
    const k = tabKey(input)
    if (!k) return
    event.preventDefault()
    go(k)
  })
  wc.ipc.handle(SITE_BRIDGE, async (event, raw: unknown) => {
    if (!fromSite(wc, event.senderFrame)) return { ok: false, text: 'Not available here.' }
    const action = raw && typeof raw === 'object' ? (raw as { action?: unknown }).action : undefined
    if (action === 'status') return desk.status()
    if (action === 'upload') {
      if (!desk.view().confirm && shown && view?.getVisible()) {
        uploadAsked++
        emit()
        return { ok: true, text: 'Evani.App shows how to upload: fill in the template and send it to your project’s orchestrator.' }
      }
      return { ok: false, text: 'Open the Website tab in Evani.App to do that.' }
    }
    return desk.request(raw)
  })
  wc.setWindowOpenHandler((details) => {
    if (mayOpen(details.url)) void wc.loadURL(details.url).catch(() => {})
    else openOutside(details.url)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (event) => {
    if (mayOpen(event.url)) return
    event.preventDefault()
    openOutside(event.url)
  })
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) navStart = event.url
  })
  wc.on('will-redirect', (event) => {
    const ok = event.isMainFrame ? mayOpen(event.url) : frameNavigationAllowed(event.url)
    if (!ok) return event.preventDefault()
    // The account page found no web session and sends the page to sign in: Evani.App
    // is signed in, so it signs the page in instead (at most once in 20 s).
    if (event.isMainFrame && needsHandoff(navStart, event.url, addresses().api) && autoSignIn.allow()) {
      event.preventDefault()
      void (async () => {
        if (!(await appHandle()) || !(await signInTab(`${addresses().api}/v1/account`))) {
          if (alive(view)) void view.webContents.loadURL(event.url).catch(() => {}) // the sign-in page, as before
        }
      })()
    }
  })
  wc.on('did-fail-load', (_event, code, _desc, _url, isMainFrame) => {
    // -3: a load stopped by another (not a failure).
    if (isMainFrame && code !== -3) setState('down')
  })
  wc.on('dom-ready', () => wc.send(SITE_THEME, theme))
  wc.on('did-start-loading', emit)
  wc.on('did-stop-loading', emit)
  wc.on('did-navigate', emit)
  wc.on('did-navigate-in-page', emit)
  wc.on('page-title-updated', emit)
  wc.on('render-process-gone', () => {
    desk.cancel()
    emit()
  })
}

function applyBounds(): void {
  if (!win || win.isDestroyed() || !alive(view)) return
  const bounds = shown && wanted && state === 'up' && view.webContents.getURL() ? toViewBounds(wanted, win.webContents.getZoomFactor()) : null
  if (bounds) view.setBounds(bounds)
  view.setVisible(!!bounds)
  // Silent while hidden (shared/hiddenAudio.ts); as before while it shows.
  syncAudio(view.webContents, audible({ shown: !!bounds, headless }))
}

export function hideForReload(): void {
  shown = null
  wanted = null
  desk.cancel()
  applyBounds()
}

export function setBounds(rawProjectId: unknown, raw: unknown): void {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return
  const next = nextShown({ shown, wanted }, projectId, parseBounds(raw))
  if (next.shown === shown && next.wanted === wanted) return
  // The tab moved to another project: a waiting confirm is a no.
  if (next.shown !== shown) desk.cancel()
  const hiding = !next.wanted && !!wanted
  ;({ shown, wanted } = next)
  if (hiding) desk.cancel()
  applyBounds()
  emit()
}

// ---- Is the site up? ----

async function probe(): Promise<boolean> {
  try {
    const r = await fetch(addresses().site, { signal: AbortSignal.timeout(PROBE_MS), redirect: 'manual' })
    return r.status > 0 && r.status < 500
  } catch {
    return false
  }
}

let checking: Promise<void> | null = null
function check(): Promise<void> {
  if (checking) return checking
  checking = (async () => {
    if (state !== 'starting') setState('checking')
    const up = await probe()
    if (state === 'starting') return
    if (!up) return setState('down')
    setState('up')
    const v = ensureView()
    const a = addresses()
    const current = v.webContents.getURL()
    // First open (and after each sign-in): the page is signed in as Evani.App's account.
    if (!current || !mayOpen(current)) {
      const signedIn = (await tabNeedsSignIn()) && (await signInTab(`${a.site}/`))
      if (!signedIn) await v.webContents.loadURL(a.site).catch(() => {})
    } else if (await tabNeedsSignIn()) await signInTab(handoffNext(current, a.site, a.api))
    applyBounds()
    emit()
  })().finally(() => (checking = null))
  return checking
}

const lastFailed = () => alive(view) && view.webContents.getURL().startsWith('chrome-error:')

// ---- The local test site ----

const serverScript = () => path.join(app.getAppPath(), 'platform', 'server', 'src', 'local.ts')
// Its real path: local.ts only starts when it is the script Node was given
// (it compares real paths), so a folder reached through a link must be resolved.
const launchFor = (a: SiteAddresses) =>
  fs.existsSync(serverScript()) ? localServerLaunch({ site: a.site, api: a.api, script: fs.realpathSync(serverScript()), execPath: process.execPath, dataDir: path.join(app.getPath('userData'), 'evani-site-server') }) : null

async function startLocal(): Promise<EvaniSiteView> {
  const a = addresses()
  if (state === 'up' || state === 'starting') return siteView()
  if (await probe()) {
    await check()
    return siteView()
  }
  const launch = a.local ? launchFor(a) : null
  if (!launch) {
    setState('down', 'Evani.App can only start the local test site, and it isn’t part of this copy.')
    return siteView()
  }
  fs.mkdirSync(launch.cwd, { recursive: true })
  const log = fs.openSync(path.join(launch.cwd, 'server.log'), 'a')
  setState('starting')
  let exited = false
  try {
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
      stdio: ['ignore', log, log],
      windowsHide: true
    })
    server = child
    child.on('exit', () => {
      exited = true
      if (server === child) server = null
    })
    child.on('error', () => (exited = true))
  } catch (e) {
    setState('down', `The local test site didn’t start: ${e instanceof Error ? e.message : 'unknown error'}`)
    return siteView()
  } finally {
    fs.closeSync(log)
  }
  const up = await waitUntil(async () => (exited ? Promise.reject(new Error('exited')) : probe()), START_WAIT_MS, 500)
  if (!up) {
    stopEvaniSite()
    setState('down', exited ? 'The local test site stopped as it started. Its log is in Evani.App’s data folder (evani-site-server).' : 'The local test site didn’t answer in time.')
    return siteView()
  }
  state = 'checking'
  await check()
  return siteView()
}

export function stopEvaniSite(): void {
  const child = server
  server = null
  if (child && child.exitCode === null && !child.killed) {
    try {
      child.kill()
    } catch {
      // already gone
    }
  }
}

// ---- The window's requests ----

async function open(rawProjectId: unknown): Promise<EvaniSiteView> {
  findProject(String(rawProjectId ?? '')) // a known project
  ensureView()
  if (state === 'idle' || state === 'down' || !alive(view) || !view.webContents.getURL()) await check()
  applyBounds()
  return siteView()
}

// An evani://item/<id> link: the page shows that item (the id is checked again here; nothing else is ever loaded).
async function openItem(rawProjectId: unknown, rawItemId: unknown): Promise<boolean> {
  const id = parseEvaniLink(`evani://item/${typeof rawItemId === 'string' ? rawItemId : ''}`)
  if (!id) return false
  await open(rawProjectId)
  if (state !== 'up' || !alive(view)) return false
  await view.webContents.loadURL(`${addresses().site}/items/${id}`).catch(() => {})
  return true
}

function go(action: unknown): void {
  if (!alive(view)) return
  const wc = view.webContents
  if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  else if (action === 'reload') wc.reload()
  else if (action === 'home') void wc.loadURL(`${addresses().site}/`).catch(() => {}) // the library's front page; never signs out
}

function setTheme(raw: unknown): void {
  if (raw !== 'dark' && raw !== 'light') return
  theme = raw
  if (alive(view) && view.webContents.getURL()) view.webContents.send(SITE_THEME, theme)
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerEvaniSite(handle: Handle): void {
  handle('evaniSite:view', () => siteView())
  handle('evaniSite:open', (projectId: unknown) => open(projectId))
  handle('evaniSite:bounds', (projectId: unknown, bounds: unknown) => setBounds(projectId, bounds))
  handle('evaniSite:go', (action: unknown) => go(action))
  handle('evaniSite:openItem', (projectId: unknown, itemId: unknown) => openItem(projectId, itemId))
  handle('evaniSite:retry', async () => {
    addr = null // the config may have changed
    await check()
    return siteView()
  })
  handle('evaniSite:startLocal', () => startLocal())
  // Your answer to the confirm (only the one that's showing).
  handle('evaniSite:answer', (id: unknown, yes: unknown) => desk.answer(id, yes))
  handle('evaniSite:theme', (t: unknown) => setTheme(t))
}

// ---- Test instances only (headless, VIBEDECK_SITE_TEST=1) ----

if (headless && process.env.VIBEDECK_SITE_TEST === '1') {
  ;(globalThis as any).__vibedeckSiteTest = {
    view: siteView,
    webContentsId: () => (alive(view) ? view.webContents.id : null),
    visible: () => alive(view) && view.getVisible(),
    answer: (yes: boolean) => {
      const c = desk.view().confirm
      return c ? desk.answer(c.id, yes) : false
    },
    capture: async () => (alive(view) ? (await view.webContents.capturePage()).toPNG().toString('base64') : null),
    bounds: () => (alive(view) ? view.getBounds() : null),
    cookies: async () => (await sessionOf().cookies.get({})).map((c) => `${c.name}=${c.value}`),
    stopLocal: () => stopEvaniSite(),
    hasLocal: () => !!server
  }
}
