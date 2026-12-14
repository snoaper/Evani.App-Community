// The X tab's main-process side: each project's own X account, through the X
// website in a page of its own (a WebContentsView drawn over the tab, like
// the Browser tab's, browser.ts), and what Claude may do with it.
//
// Isolation. Each project's page has its own persistent session
// (persist:vibedeck-x-<project id>): its own cookies and X login, shared with
// nothing (not Evani.App's window, not the Browser tab, not another project).
// Like the Browser tab: contextIsolation, sandbox, no Node, no preload at all,
// every permission refused but clipboard writes, no file:// or Evani.App asset
// requests, no downloads, Evani.App's IPC channels refuse it. The page may show
// X (x.com, twitter.com) and the Google / Apple sign-in pages; any other link
// opens in your normal browser. X and sign-in pages never do (shared/xweb.ts
// outsideLink): every sign-in stays in the project's own session, so several
// projects can be signed in to different accounts at once.
//
// Sign-in windows. "Sign in with Google / Apple" on X opens a popup that hands
// its answer back to X through window.opener. Such popups (an allowlist:
// shared/xweb.ts authPopupOf) open as a real child window of Evani.App's, in
// the same project session, with the opener kept, the same locked-down
// settings and permissions as the page, no preload, titled "Sign in to X —
// <project>"; they close themselves when the sign-in is done (and with the
// page). The X API's "Connect X account" (xShare.ts) runs in the same kind of
// window: authorizeInProjectWindow opens X's authorisation page there and
// catches the redirect back to the loopback address, which is never opened.
// Google may still refuse to sign in inside an app ("This browser or app may
// not be secure"); Evani.App then says so and points you to X's own login, and
// never tries to get round it.
//
// Signing in. You sign in by hand in the tab, or save the account's username
// and password for the project (encrypted with safeStorage, xWebCore.ts). Then
// "Sign in" (yours, or Claude's x_sign_in, which takes no credentials) fills
// X's login form here in the main process (xWebFlows.ts signIn). The login
// never goes to the window, Claude, a log or a tool result. A code, a puzzle
// or an unusual-login check becomes a "needs you" card instead.
//
// What Claude can do (xWebTool.ts): read the feed, mentions and the account's
// own posts from the page (scripts in an isolated world), and draft posts and
// replies. A draft is a card ("Post this to @handle?", Approve / Edit /
// Reject) or, in "Drafts only" mode, waits in the X tab. Only your Approve
// (the card or the tab) or your own "Post now" on a draft publishes, by typing
// it in X's composer with trusted input (the page's DevTools protocol
// connection), checking the text, and pressing Post: one action at a time per
// project, at a human pace, never two posts within 20 s, at most 25 a day.
// Everything is in the project's activity log.
//
// Show draft (yours, on any waiting draft): the same composer filling puts
// the draft in X's post box in the project's page and stops before Post; you
// press Post in X yourself, and Evani.App, watching the page, marks it posted.

import {
  app,
  BrowserWindow,
  Notification,
  safeStorage,
  session as sessions,
  shell,
  WebContentsView,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type Session,
  type WebContents,
  type WebPreferences,
  type WindowOpenHandlerResponse
} from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import { sourceOf } from '../shared/askUser'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { browserUserAgent, frameNavigationAllowed, type PageBox } from '../shared/browser'
import { mediaKindFor, X_LIMITS } from '../shared/xshare'
import {
  CHALLENGE_TEXT,
  DRAFT_STATES,
  GOOGLE_REFUSED,
  SHOWABLE_STATES,
  SHOW_DRAFT_TEXT,
  pageBusyNote,
  X_WEB_BASE,
  X_WEB_LIMITS,
  authPopupOf,
  classifyPage,
  draftPreview,
  formatFeed,
  isCreatePostRequest,
  isGoogleRefusal,
  isXPage,
  mayOpenOutside,
  openedByPage,
  outsideLink,
  parseStatusUrl,
  quoteFromX,
  seenOnCard,
  signInProvider,
  xPageMayOpen,
  xDraftNoticeId,
  POST_STATE_LABEL,
  type XAuthOrigins,
  type XAuthProvider,
  type XLoginState,
  type XRunMode,
  type XPageProbe,
  type XShowDraftResult,
  type XWebPost,
  type XWebStatus,
  type XWebView
} from '../shared/xweb'
import { ASSET_SCHEME } from '../shared/viewer'
import { setDraftMediaSource } from './assetProtocol'
import { audible, syncAudio } from '../shared/hiddenAudio'
import { nextShown, parseBounds, parseProjectId, toViewBounds } from './browserCore'
import { headless, registeredChannels, untrustedSenders } from './health'
import { findProject, getState } from './store'
import {
  MEDIA_CHANGED,
  createActionQueue,
  createPageHold,
  actInPage,
  withinTime,
  createXWebController,
  createXWebStore,
  stageMedia,
  ShareDraftRefused,
  type ApprovalSeen,
  type DraftOutcome,
  type ShareDraftImport,
  type ShareDraftIn
} from './xWebCore'
import * as chat from './chat'
import { getActivity, onHookEvent } from './activity'
import {
  FAST_PACE,
  HUMAN_PACE,
  PROBE,
  WATCH_LOOK,
  WATCH_TIMING,
  XFlowError,
  judgeWatch,
  newPostWatch,
  publish as publishFlow,
  readPosts,
  showDraft as showDraftFlow,
  signIn as signInFlow,
  type FlowOptions,
  type PostWatch,
  type ReadTarget,
  type ReadWhich,
  type WatchLook,
  type WatchTiming,
  type XDriver
} from './xWebFlows'
import { setXWebToolHandler, type ToolResult, type XToolName } from './xWebTool'
import { askRequests, onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { pickedIndex } from './attentionCore'
import { X_AUTHORIZE_URL, parseOAuthCallback } from './xApi'
import { redactSecrets } from './secretRedact'
import { appIcon, applyTaskbarIdentity } from './shortcut'
import { attachSafely, pageUsable } from './pageGuardCore'

// The X website. Test instances (headless) may point it at a local fake X.
const TEST_BASE = process.env.VIBEDECK_X_BASE_URL ?? ''
const BASE = headless && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/?$/.test(TEST_BASE) ? TEST_BASE.replace(/\/$/, '') : X_WEB_BASE
const PACE = headless && process.env.VIBEDECK_X_FAST === '1' ? FAST_PACE : HUMAN_PACE
// …and a second local origin standing in for Google's sign-in (the fake's).
const TEST_AUTH = process.env.VIBEDECK_X_AUTH_URL ?? ''
const AUTH_ORIGINS: XAuthOrigins =
  BASE !== X_WEB_BASE && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/?$/.test(TEST_AUTH) ? { [new URL(TEST_AUTH).origin]: 'google' } : {}
// Where the X API's "Connect X account" asks you to approve Evani.App (xShare.ts).
export const X_OAUTH_AUTHORIZE_URL = BASE === X_WEB_BASE ? X_AUTHORIZE_URL : `${BASE}/i/oauth2/authorize`
const WORLD = 1077 // the isolated world Evani.App's page scripts run in
const EVAL_TIMEOUT_MS = 15_000
const STEP_TIMEOUT_MS = 20_000 // one click, key or file hand-over in the page
const LOAD_TIMEOUT_MS = 45_000 // one page load
const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1200, height: 860 } // a page never shown still lays out at a normal size
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write'])

const flowOptions = (): FlowOptions => ({ base: BASE, pace: PACE })
const partitionOf = (projectId: string) => `persist:vibedeck-x-${projectId}`

// ---- Each project's page ----

interface XTab {
  projectId: string
  view: WebContentsView
  attached: boolean // the DevTools protocol connection is set up
  probeTimer?: NodeJS.Timeout
}

interface Live {
  login: XLoginState
  handle?: string
  note?: string
  busy?: string
  flow: boolean // Evani.App is signing in: the page's own state is in between
}

let win: BrowserWindow | null = null
const tabs = new Map<string, XTab>()
const lives = new Map<string, Live>()
let shown: string | null = null
let wanted: PageBox | null = null
const hardened = new Set<string>()
const readsAt = new Map<string, number[]>() // when each project's page was last read (rate limit)
const lastRead = new Map<string, Map<string, string>>() // post address -> its text, for reply cards

const liveOf = (projectId: string): Live => {
  let l = lives.get(projectId)
  if (!l) lives.set(projectId, (l = { login: 'unknown', flow: false }))
  return l
}
const alive = (tab: XTab | undefined): tab is XTab => !!tab && !tab.view.webContents.isDestroyed()
const tabOf = (projectId: string): XTab | undefined => {
  const tab = tabs.get(projectId)
  return alive(tab) ? tab : undefined
}

export function setXWebUi(window: BrowserWindow): void {
  win = window
  window.on('resize', () => win === window && applyBounds())
  window.on('closed', () => {
    if (win === window) win = null
    for (const aw of authWindows) if (!aw.window.isDestroyed()) aw.window.close()
    for (const tab of tabs.values()) if (alive(tab)) tab.view.webContents.close()
    tabs.clear()
    shown = null
  })
}

// ---- The store, the queue and the controller ----

const store = createXWebStore({
  root: path.join(app.getPath('userData'), 'x-web'),
  canEncrypt: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
  now: Date.now,
  newId: randomUUID
})

const queue = createActionQueue()

// While a draft is in X's post box for you (Show draft), nothing of Evani.App's
// takes the page elsewhere (xWebCore.ts createPageHold).
const hold = createPageHold()
const DRAFT_BUSY = "The X tab is busy with a draft the user is writing in X's post box; try again shortly."
const SHORT_HOLD_MS = PACE === FAST_PACE ? 1500 : 20_000 // Claude's reads and sign-in wait this long, then are told it's busy

async function whenFree(projectId: string, maxMs: number): Promise<boolean> {
  if (!hold.active(projectId)) return true
  const free = hold.wait(projectId, maxMs)
  emit(projectId)
  try {
    return await free
  } finally {
    emit(projectId)
  }
}

const isInside = (folder: string, file: string) => {
  const rel = path.relative(folder, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Media for a post: real files inside the project folder, within X's limits.
function checkMedia(projectId: string, paths: string[]): { media: string[] } | { error: string } {
  const project = findProject(projectId)
  let root: string
  try {
    root = fs.realpathSync(project.path)
  } catch {
    return { error: 'The project folder is missing.' }
  }
  const media: string[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    let full: string
    try {
      full = fs.realpathSync(path.resolve(project.path, raw))
    } catch {
      return { error: `${raw}: not found.` }
    }
    if (!isInside(root, full)) return { error: `${raw}: only files from the project folder can be posted.` }
    const stat = fs.statSync(full)
    if (!stat.isFile()) return { error: `${raw}: not a file.` }
    const kind = mediaKindFor(full)
    if (!kind) return { error: `${raw}: not an image, GIF or video.` }
    const max = kind === 'image' ? X_LIMITS.imageBytes : kind === 'gif' ? X_LIMITS.gifBytes : X_LIMITS.videoClassicBytes
    if (stat.size > max) return { error: `${raw}: too big for X (${Math.round(stat.size / 1024 / 1024)} MB).` }
    media.push(full)
  }
  return { media }
}

function notify(projectId: string, title: string, body: string): void {
  if (headless || !Notification.isSupported()) return
  const name = getState().projects.find((p) => p.id === projectId)?.name
  new Notification({ title: redactSecrets(name ? `${name} · ${title}` : title), body: redactSecrets(body) }).show() // key-vault secrets masked
}

// The key your approvals are sealed with (xWebCore.ts sealData): random, and
// held in memory only, never written down. A key saved with safeStorage could
// be decrypted by any program running as your Windows user, which could then
// forge approvals.json and posts.json; so approvals don't outlive a restart,
// and a scheduled post asks again after one (xWebCore.ts recover). An
// approval.key file left by older versions is no longer read; it stays as it is.
let approvalKey: Buffer | null = null
function sealKey(): Buffer {
  approvalKey ??= randomBytes(32)
  return approvalKey
}

// A file's contents, as a fingerprint (read in pieces: videos can be large).
function fileHash(file: string): string | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(4 * 1024 * 1024)
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0; ) hash.update(buffer.subarray(0, n))
    return hash.digest('hex')
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

// The account the project's page is signed in to (or was last seen signed in to).
function currentHandle(projectId: string): string | undefined {
  const l = liveOf(projectId)
  return l.login === 'signed-in' ? l.handle ?? store.state(projectId).handle : store.state(projectId).handle
}

const controller = createXWebController({
  seal: (data) => createHmac('sha256', sealKey()).update(data).digest('base64url'),
  fileHash,
  store,
  queue,
  base: BASE,
  now: Date.now,
  newId: randomUUID,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  checkMedia,
  handle: (projectId) => currentHandle(projectId),
  raiseCard: (post, handle, why) => raisePostCard(post, handle, why),
  settleCard: (postId, why) => void settleAttention((r) => sourceOf(r) === 'xpost' && r.xpost?.postId === postId, why),
  publish: (post, stillApproved) => publishInPage(post, stillApproved),
  changed: (projectId) => emit(projectId),
  notify
})

// ---- The window ----

const emitTimers = new Map<string, NodeJS.Timeout>()

function emit(projectId: string): void {
  if (emitTimers.has(projectId)) return
  emitTimers.set(
    projectId,
    setTimeout(() => {
      emitTimers.delete(projectId)
      if (!win || win.isDestroyed()) return
      try {
        win.webContents.send('xweb:update', { projectId, view: view(projectId) })
      } catch {
        // The project was removed meanwhile.
      }
    }, 80)
  )
}

export function status(projectId: string): XWebStatus {
  const l = liveOf(projectId)
  const s = store.state(projectId)
  const mode = controller.runMode(projectId)
  const tab = tabOf(projectId)
  const wc = tab?.view.webContents
  return {
    projectId,
    login: l.login,
    ...(l.login === 'signed-in' ? { handle: l.handle ?? s.handle } : s.handle ? { handle: s.handle } : {}),
    ...(l.note ? { loginNote: l.note } : {}),
    savedLogin: store.loginInfo(projectId).saved,
    runMode: mode.mode,
    runModeChosen: mode.chosen,
    ...(l.busy ? { busy: l.busy } : {}),
    ...(watches.get(projectId) ? { showing: { postId: watches.get(projectId)!.postId, since: watches.get(projectId)!.watch.since } } : {}),
    ...(hold.waiting(projectId) ? { held: hold.waiting(projectId) } : {}),
    encryption: safeStorage.isEncryptionAvailable(),
    opened: !!wc && !!wc.getURL(),
    ...(wc
      ? { pageUrl: wc.getURL(), pageTitle: wc.getTitle(), loading: wc.isLoading(), canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() }
      : {})
  }
}

export function view(projectId: string): XWebView {
  return { status: status(projectId), posts: store.posts(projectId), activity: store.activity(projectId).slice(0, 150) }
}

// ---- The session ----

function sessionOf(projectId: string): Session {
  const ses = sessions.fromPartition(partitionOf(projectId))
  if (hardened.has(projectId)) return ses
  hardened.add(projectId)
  ses.setUserAgent(browserUserAgent(ses.getUserAgent()))
  ses.setSpellCheckerEnabled(false)
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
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
  const refuse = () => new Response('Not available in Evani.App’s X tab', { status: 403, headers: { 'content-type': 'text/plain' } })
  ses.protocol.handle('file', refuse)
  ses.protocol.handle(ASSET_SCHEME, refuse)
  ses.on('will-download', (event) => event.preventDefault())
  // After Show draft: the page's own request that sends a post, finished, in
  // this project's session only (looked at, never changed or held up).
  ses.webRequest.onCompleted({ urls: POST_REQUEST_URLS }, (details) => {
    if (details.method === 'POST' && details.statusCode >= 200 && details.statusCode < 300 && isCreatePostRequest(details.url, BASE)) noteSent(projectId)
  })
  return ses
}

// Where X's web app sends posts from (and the fake X's, in test instances).
const POST_REQUEST_URLS = [
  'https://x.com/i/api/*',
  'https://*.x.com/i/api/*',
  'https://*.x.com/graphql/*',
  'https://twitter.com/i/api/*',
  'https://*.twitter.com/i/api/*',
  'https://*.twitter.com/graphql/*',
  ...(BASE !== X_WEB_BASE ? [`${BASE}/api/*`] : [])
]

// ---- The views ----

// The project's page and its sign-in windows: the project's own session,
// isolated, sandboxed, no Node and no preload (nothing of Evani.App's).
function pagePreferences(projectId: string): WebPreferences {
  return {
    session: sessionOf(projectId),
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
    autoplayPolicy: 'document-user-activation-required',
    // Posting and reading happen while the tab is hidden too.
    backgroundThrottling: false
  }
}

function ensureTab(projectId: string): XTab {
  const existing = tabOf(projectId)
  if (existing) return existing
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  findProject(projectId)
  const view = new WebContentsView({ webPreferences: pagePreferences(projectId) })
  view.setBackgroundColor('#000000')
  view.setVisible(false)
  view.setBounds(DEFAULT_BOUNDS)
  win.contentView.addChildView(view)
  const tab: XTab = { projectId, view, attached: false }
  tabs.set(projectId, tab)
  wire(tab)
  applyBounds()
  return tab
}

function closeTab(projectId: string): void {
  stopWatch(projectId)
  const tab = tabs.get(projectId)
  tabs.delete(projectId)
  if (shown === projectId) shown = null
  closeAuthWindows(projectId)
  if (!tab) return
  clearTimeout(tab.probeTimer)
  if (win && !win.isDestroyed()) win.contentView.removeChildView(tab.view)
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
}

// A link to another site opens in your normal browser: https only, never X or
// a sign-in page (shared/xweb.ts outsideLink: those stay in the project's
// session), only from a page you're looking at while Evani.App isn't working
// in it (mayOpenOutside), and at most one every few seconds, so a page can't
// flood you with tabs. The only way from the X tab to the system browser.
// Redirects never get here: they're just stopped.
type OutsideFrom = { projectId: string } | { window: BrowserWindow }
let lastOutside = 0
function openOutside(url: string, from: OutsideFrom): void {
  const target = outsideLink(url, BASE, AUTH_ORIGINS)
  if (!target || !mayOpenOutside(outsideState(from)) || Date.now() - lastOutside < 3000) return
  lastOutside = Date.now()
  void shell.openExternal(target)
}

// The page: its X tab shown, in Evani.App's window in front (test instances'
// windows are never in front, so that part is skipped there). A sign-in
// window: on screen and in front.
function outsideState(from: OutsideFrom): { onScreen: boolean; busy: boolean } {
  if ('window' in from) {
    const w = from.window
    return { onScreen: !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused(), busy: false }
  }
  const tab = tabOf(from.projectId)
  const front = headless || (!!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused())
  return {
    onScreen: shown === from.projectId && !!tab && tab.view.getVisible() && front,
    busy: queue.busy(from.projectId) || liveOf(from.projectId).flow
  }
}

// What every page of a project's X session gets (the page and its sign-in
// windows): Evani.App's channels refuse it (it has no preload to reach them
// anyway), no <webview>, no device pickers, frames only to web addresses.
function lockDown(wc: WebContents): void {
  untrustedSenders.add(wc)
  for (const channel of registeredChannels) {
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

function wire(tab: XTab): void {
  const wc = tab.view.webContents
  lockDown(wc)
  wc.setWindowOpenHandler((details) => {
    // Sign in with Google / Apple: a real child window, opener kept.
    const popup = signInPopup(tab.projectId, win, details)
    if (popup) return popup
    // Anything else opened from a frame inside the page (an ad, an embed): ignored.
    if (!openedByPage(details.referrer?.url ?? '', wc.getURL())) return { action: 'deny' }
    if (isXPage(details.url, BASE)) void wc.loadURL(details.url).catch(() => {})
    else openOutside(details.url, { projectId: tab.projectId })
    return { action: 'deny' }
  })
  wc.on('did-create-window', (child, details) => adoptAuthWindow(tab.projectId, child, 'popup', details.url))
  wc.on('will-navigate', (event) => {
    if (xPageMayOpen(event.url, BASE, AUTH_ORIGINS)) return
    event.preventDefault()
    openOutside(event.url, { projectId: tab.projectId })
  })
  // A redirect somewhere it may not go is just stopped (never your browser).
  wc.on('will-redirect', (event) => {
    const ok = event.isMainFrame ? xPageMayOpen(event.url, BASE, AUTH_ORIGINS) : frameNavigationAllowed(event.url)
    if (!ok) event.preventDefault()
  })
  wc.debugger.on('detach', () => (tab.attached = false))
  const changed = () => {
    emit(tab.projectId)
    scheduleProbe(tab)
    // Signing in with Google in the page itself (a redirect, not a popup) can end on Google's refusal too.
    void watchGoogleRefusal(tab.projectId, wc, () => void wc.loadURL(`${BASE}/i/flow/login`).catch(() => {}))
  }
  wc.on('did-start-loading', () => emit(tab.projectId))
  wc.on('did-stop-loading', changed)
  wc.on('did-navigate', changed)
  wc.on('did-navigate-in-page', changed)
  wc.on('page-title-updated', () => emit(tab.projectId))
  wc.on('render-process-gone', () => emit(tab.projectId))
}

// ---- Sign-in windows (Sign in with Google / Apple, the X API's Connect) ----

interface AuthWindow {
  projectId: string
  window: BrowserWindow
  kind: 'popup' | 'connect' // a sign-in popup from the page, or the X API's Connect X account
  provider: XAuthProvider | null // whose sign-in it opened on
}

const authWindows = new Set<AuthWindow>()
const MAX_AUTH_WINDOWS = 4 // per project, at once
const AUTH_SIZE = { width: 520, height: 720 }

const projectName = (projectId: string): string => getState().projects.find((p) => p.id === projectId)?.name ?? 'this project'
const authWindowsOf = (projectId: string) => [...authWindows].filter((a) => a.projectId === projectId && !a.window.isDestroyed())
export const signInTitle = (projectId: string) => `Sign in to X — ${projectName(projectId)}`

// A visible window for you, over Evani.App and centred on it, in the project's
// session, as locked down as the page. Not modal: Evani.App stays usable.
// (Test instances: never on screen, never focused.)
function authWindowOptions(projectId: string, parent: BrowserWindow | null, title: string): BrowserWindowConstructorOptions {
  const area = parent && !parent.isDestroyed() ? parent.getBounds() : null
  const place = area
    ? { x: Math.round(area.x + (area.width - AUTH_SIZE.width) / 2), y: Math.round(area.y + Math.max(0, (area.height - AUTH_SIZE.height) / 2)) }
    : { center: true }
  return {
    ...AUTH_SIZE,
    ...place,
    minWidth: 380,
    minHeight: 460,
    title,
    ...(parent && !parent.isDestroyed() ? { parent } : {}),
    modal: false,
    show: !headless,
    focusable: !headless,
    skipTaskbar: headless,
    autoHideMenuBar: true,
    icon: appIcon(), // Evani.App's icon in the sign-in window's title bar
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#ffffff',
    webPreferences: pagePreferences(projectId)
  }
}

// window.open from the page or a sign-in window: a sign-in popup becomes a
// real child window (Electron keeps window.opener); anything else: null.
function signInPopup(projectId: string, parent: BrowserWindow | null, details: HandlerDetails): WindowOpenHandlerResponse | null {
  const provider = authPopupOf(details.url, details.referrer?.url ?? '', BASE, AUTH_ORIGINS)
  if (!provider || !parent || parent.isDestroyed()) return null
  if (authWindowsOf(projectId).length >= MAX_AUTH_WINDOWS) return { action: 'deny' } as WindowOpenHandlerResponse
  return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: authWindowOptions(projectId, parent, signInTitle(projectId)) }
}

// A sign-in window joins the project: locked down like the page, X and
// sign-in pages only (other links go to your browser), its title kept, and
// Google's refusal noticed. `intercept`: the Connect window's catch of the
// redirect back (true: handled, the navigation is stopped).
function adoptAuthWindow(projectId: string, window: BrowserWindow, kind: AuthWindow['kind'], firstUrl = '', intercept?: (url: string) => boolean): AuthWindow {
  const wc = window.webContents
  const aw: AuthWindow = { projectId, window, kind, provider: signInProvider(firstUrl || wc.getURL(), BASE, AUTH_ORIGINS) }
  authWindows.add(aw)
  window.on('closed', () => authWindows.delete(aw))
  if (window.getTitle() !== signInTitle(projectId) && kind === 'popup') window.setTitle(signInTitle(projectId))
  window.setMenu(null)
  window.on('page-title-updated', (event) => event.preventDefault())
  lockDown(wc)
  wc.setWindowOpenHandler((details) => {
    const popup = signInPopup(projectId, window, details)
    if (popup) return popup
    // Anything else opened from a frame inside the page: ignored.
    if (!openedByPage(details.referrer?.url ?? '', wc.getURL())) return { action: 'deny' }
    // An X page: here, in this window. Anything else: your browser (never X or sign-in pages).
    if (details.url && details.url !== 'about:blank' && xPageMayOpen(details.url, BASE, AUTH_ORIGINS)) void wc.loadURL(details.url).catch(() => {})
    else openOutside(details.url, { window })
    return { action: 'deny' }
  })
  wc.on('did-create-window', (child, details) => adoptAuthWindow(projectId, child, 'popup', details.url))
  // `redirect`: just stopped if it may not go there (never your browser).
  const guard = (event: { preventDefault: () => void }, url: string, redirect: boolean) => {
    if (intercept?.(url)) return event.preventDefault()
    if (xPageMayOpen(url, BASE, AUTH_ORIGINS)) return
    event.preventDefault()
    if (!redirect) openOutside(url, { window })
  }
  wc.on('will-navigate', (event) => guard(event, event.url, false))
  wc.on('will-redirect', (event) => {
    if (event.isMainFrame) guard(event, event.url, true)
    else if (!frameNavigationAllowed(event.url)) event.preventDefault()
  })
  if (intercept) {
    // Belt and braces: a load of the callback that got through anyway fails
    // (nothing listens there), and is caught then.
    wc.on('did-fail-load', (_event, _code, _text, url, isMainFrame) => {
      if (isMainFrame) intercept(url)
    })
  }
  const look = () => {
    if (aw.provider === null) aw.provider = signInProvider(wc.getURL(), BASE, AUTH_ORIGINS)
    void watchGoogleRefusal(projectId, wc, () => !window.isDestroyed() && window.close())
  }
  wc.on('did-navigate', look)
  wc.on('did-stop-loading', look)
  return aw
}

function closeAuthWindows(projectId: string, kind?: AuthWindow['kind']): void {
  for (const aw of authWindowsOf(projectId)) if (!kind || aw.kind === kind) aw.window.close()
}

// Google's "This browser or app may not be secure": a card that says so in
// plain words and points you to X's own login. Google's page is only looked
// at (its URL, then its text), never touched.
const refusedAt = new Map<string, number>()
async function watchGoogleRefusal(projectId: string, wc: WebContents, leave: () => void): Promise<void> {
  if (wc.isDestroyed()) return
  const url = wc.getURL()
  if (signInProvider(url, BASE, AUTH_ORIGINS) !== 'google') return
  let refused = isGoogleRefusal(url, '', BASE, AUTH_ORIGINS)
  if (!refused) {
    const text = await wc
      .executeJavaScriptInIsolatedWorld(WORLD, [{ code: "document.body ? document.body.innerText.slice(0, 4000) : ''" }])
      .catch(() => '')
    refused = !wc.isDestroyed() && wc.getURL() === url && isGoogleRefusal(url, String(text ?? ''), BASE, AUTH_ORIGINS)
  }
  if (!refused) return
  leave()
  if (Date.now() - (refusedAt.get(projectId) ?? 0) < 10_000) return
  refusedAt.set(projectId, Date.now())
  const l = liveOf(projectId)
  if (l.login !== 'signed-in') {
    l.login = 'signed-out'
    l.note = `${GOOGLE_REFUSED.question}. ${GOOGLE_REFUSED.reason}`
  }
  store.log(projectId, 'needs-you', 'Google refused to sign in inside Evani.App. Sign in with your X username/email and password instead.')
  raiseLoginCard(projectId, GOOGLE_REFUSED.reason, GOOGLE_REFUSED.question)
  emit(projectId)
}

// The X API's "Connect X account" (xShare.ts): X's authorisation page in a
// sign-in window in the project's own session (so it's the project's X
// account that approves Evani.App), and the redirect back to the loopback
// address caught there, with its state checked: the code never goes through
// your browser or a local server. Resolves with the code.
export function authorizeInProjectWindow(
  rawProjectId: string,
  p: { url: string; redirectUri: string; state: string; timeoutMs?: number }
): { code: Promise<string>; cancel: () => void } {
  const projectId = findProject(rawProjectId).id
  if (signInProvider(p.url, BASE, AUTH_ORIGINS) !== 'x') throw new Error('Only X’s own authorisation page opens here.')
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  closeAuthWindows(projectId, 'connect')
  const window = new BrowserWindow(authWindowOptions(projectId, win, `Connect X to Evani.App — ${projectName(projectId)}`))
  applyTaskbarIdentity(window)
  let finish: (error: Error | null, code?: string) => void = () => {}
  const code = new Promise<string>((resolve, reject) => {
    let settled = false
    finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!window.isDestroyed()) window.close()
      if (error) reject(error)
      else resolve(value!)
    }
  })
  code.catch(() => {}) // the caller handles it
  const timer = setTimeout(() => finish(new Error('Timed out waiting for you to approve Evani.App on X.')), p.timeoutMs ?? 10 * 60_000)
  const intercept = (url: string): boolean => {
    const r = parseOAuthCallback(url, p.redirectUri, p.state)
    if (!r) return false
    if ('code' in r) finish(null, r.code)
    else if ('error' in r) finish(new Error(r.error))
    // A wrong state: stopped, and the window keeps waiting for the right one.
    return true
  }
  adoptAuthWindow(projectId, window, 'connect', p.url, intercept)
  window.on('closed', () => finish(new Error('Sign-in cancelled.')))
  void window.loadURL(p.url).catch(() => {
    // A stopped load (the redirect caught) or a failed one: the window shows what happened.
  })
  return { code, cancel: () => finish(new Error('Sign-in cancelled.')) }
}

function applyBounds(): void {
  if (!win || win.isDestroyed()) return
  const zoom = win.webContents.getZoomFactor()
  for (const tab of tabs.values()) {
    if (!alive(tab)) continue
    const bounds = tab.projectId === shown && wanted && tab.view.webContents.getURL() ? toViewBounds(wanted, zoom) : null
    // Hidden pages keep their last size, so they still lay out for reading and posting.
    if (bounds) tab.view.setBounds(bounds)
    tab.view.setVisible(!!bounds)
    // Reading or posting out of sight makes no sound (shared/hiddenAudio.ts); as before while it shows.
    syncAudio(tab.view.webContents, audible({ shown: !!bounds, headless }))
  }
}

// The window is about to reload (a window update, liveUpdate.ts): hide the X
// page until the reloaded window places it again. The page itself stays.
export function hideForReload(): void {
  shown = null
  wanted = null
  applyBounds()
}

export function setBounds(rawProjectId: unknown, raw: unknown): void {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return
  const next = nextShown({ shown, wanted }, projectId, parseBounds(raw))
  if (next.shown === shown && next.wanted === wanted) return
  ;({ shown, wanted } = next)
  applyBounds()
}

// ---- Looking at the page ----

function evalIn<T>(tab: XTab, code: string): Promise<T> {
  const wc = tab.view.webContents
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new XFlowError('timeout', 'The X page stopped answering.')), EVAL_TIMEOUT_MS)
    wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }])
      .then((v) => resolve(v as T), reject)
      .finally(() => clearTimeout(timer))
  })
}

function scheduleProbe(tab: XTab, ms = 700): void {
  clearTimeout(tab.probeTimer)
  tab.probeTimer = setTimeout(() => void refreshLogin(tab.projectId), ms)
}

async function refreshLogin(projectId: string): Promise<void> {
  const tab = tabOf(projectId)
  if (!tab || !tab.view.webContents.getURL()) return
  const page = await evalIn<XPageProbe>(tab, PROBE).catch(() => null)
  applyProbe(projectId, page)
}

function applyProbe(projectId: string, page: XPageProbe | null): void {
  const l = liveOf(projectId)
  const kind = classifyPage(page)
  const before = JSON.stringify(l)
  if (kind === 'signed-in') {
    // You signed in by hand on the page.
    if (!l.flow && (l.login === 'signed-out' || l.login === 'needs-you')) store.log(projectId, 'signed-in', `Signed in${page?.handle ? ` as @${page.handle}` : ''} on the page.`, { by: 'user' })
    markSignedIn(projectId, page?.handle)
  }
  else if (!l.flow) {
    if (kind === 'challenge' && page?.challenge) {
      l.login = 'needs-you'
      l.note = CHALLENGE_TEXT[page.challenge]
    } else if ((kind === 'signed-out' || kind === 'login-username' || kind === 'login-password') && l.login !== 'needs-you') {
      l.login = 'signed-out'
    }
  }
  if (JSON.stringify(l) !== before) emit(projectId)
}

function markSignedIn(projectId: string, handle: string | undefined): void {
  const l = liveOf(projectId)
  const was = l.login
  l.login = 'signed-in'
  l.note = undefined
  if (handle) l.handle = handle
  controller.noteSignedIn(projectId, handle)
  settleAttention((r) => sourceOf(r) === 'xlogin' && r.projectId === projectId, 'Signed in to X.')
  if (was !== 'signed-in') {
    emit(projectId)
    // A sign-in popup still open once X is signed in has nothing left to do.
    setTimeout(() => liveOf(projectId).login === 'signed-in' && closeAuthWindows(projectId, 'popup'), 2000)
  }
}

// ---- Driving the page (trusted input through its DevTools protocol connection) ----

async function attach(tab: XTab): Promise<void> {
  const wc = tab.view.webContents
  // Never on a page that's gone: a late attach can end the main process (pageGuardCore.ts).
  if (!pageUsable(wc)) throw new Error('The X page was closed.')
  if (!wc.debugger.isAttached()) {
    attachSafely(wc)
    tab.attached = false
  }
  if (!tab.attached) {
    // Behave as focused while hidden, so typing works without taking your keyboard.
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    tab.attached = true
  }
}

function driverFor(tab: XTab): XDriver {
  const wc = tab.view.webContents
  const send = async (method: string, params?: Record<string, unknown>): Promise<any> => {
    if (wc.isDestroyed()) throw new XFlowError('cancelled', 'The X page was closed.')
    await attach(tab)
    // A page that stops answering ends the action instead of holding the page for good.
    return withinTime(wc.debugger.sendCommand(method, params), STEP_TIMEOUT_MS, () => new XFlowError('timeout', 'The X page stopped answering.'))
  }
  const keyCodes = { Enter: 13, Escape: 27 } as const
  return {
    url: () => (wc.isDestroyed() ? '' : wc.getURL()),
    goto: async (url) => {
      if (!isXPage(url, BASE)) throw new XFlowError('not-x', 'Only X pages are opened here.')
      // A failed, replaced or never-finishing load: the flow sees what the page shows (and waits for what it needs, with a time limit).
      await withinTime(wc.loadURL(url), LOAD_TIMEOUT_MS, () => new XFlowError('timeout', 'X took too long to load.')).catch(() => {})
    },
    eval: (code) => evalIn(tab, code),
    click: async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    },
    insertText: async (text) => {
      await send('Input.insertText', { text })
    },
    key: async (key) => {
      const code = keyCodes[key]
      const extra = key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...extra })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
    },
    setFiles: async (selectors, files) => {
      const { root } = await send('DOM.getDocument', { depth: 0 })
      for (const selector of selectors) {
        const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector })
        if (nodeId) {
          await send('DOM.setFileInputFiles', { nodeId, files })
          return
        }
      }
      throw new XFlowError('not-found', "Couldn't find X's button for adding media. Nothing was posted.")
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms))
  }
}

// The project's page, opened on X's home page if it hasn't been yet.
async function ensureOpen(projectId: string): Promise<XTab> {
  const tab = ensureTab(projectId)
  if (!tab.view.webContents.getURL()) await tab.view.webContents.loadURL(`${BASE}/home`).catch(() => {})
  return tab
}

// Evani.App acting in the page: the page is kept running even while hidden
// (X tab › Drafts in front, another tab or project), and `busy` always ends
// with the action, done, failed or timed out (xWebCore.ts actInPage).
async function withBusy<T>(projectId: string, label: string, fn: () => Promise<T>): Promise<T> {
  // A hidden page works at a normal desktop size (X lays out differently when narrow).
  const working = tabOf(projectId)
  if (working && !working.view.getVisible()) working.view.setBounds(DEFAULT_BOUNDS)
  try {
    return await actInPage({ live: liveOf(projectId), label, page: working?.view.webContents, emit: () => emit(projectId) }, fn)
  } finally {
    const tab = tabOf(projectId)
    if (tab) {
      // The DevTools protocol connection is only there while Evani.App acts in the page.
      try {
        if (tab.view.webContents.debugger.isAttached()) tab.view.webContents.debugger.detach()
      } catch {
        // Already gone.
      }
      tab.attached = false
      scheduleProbe(tab, 300)
    }
  }
}

// ---- Signing in ----

function raiseLoginCard(projectId: string, why: string, question = 'X needs you to finish signing in'): void {
  const open = askRequests().filter((r) => r.state === 'pending' && sourceOf(r) === 'xlogin' && r.projectId === projectId)
  if (open.some((r) => r.original.reason === why && r.original.question === question)) return
  // A newer reason (e.g. now a code, not a missing login): one card, with the latest.
  if (open.length) settleAttention((r) => open.includes(r), 'X asked for something else since.')
  raiseAttention({
    source: 'xlogin',
    key: `xlogin:${projectId}:${Date.now()}`,
    projectId,
    agentId: 'orchestrator',
    thread: 'X',
    original: { question, reason: why, impact: "The agent can't use this project's X account until you do." }
  })
}

// Signing in with the saved login by itself (Claude's x_sign_in, or before an
// approved post): never again for an hour after it failed, and at most 4 tries
// an hour, so a wrong saved password can't get the account locked. Yours
// (the button in the X tab) always go.
const SIGN_IN_PAUSE_MS = 3600_000
const AUTO_SIGN_INS_PER_HOUR = 4
const signInTrouble = new Map<string, { failedAt?: number; tries: number[] }>()

function autoSignInRefused(projectId: string): string | null {
  const t = signInTrouble.get(projectId)
  if (!t) return null
  const now = Date.now()
  if (t.failedAt && now - t.failedAt < SIGN_IN_PAUSE_MS)
    return `The last sign-in with the saved login failed, so Evani.App won't try again by itself until ${new Date(t.failedAt + SIGN_IN_PAUSE_MS).toLocaleTimeString()}. Ask the user to check the saved login in the project's X tab, or to sign in there.`
  if (t.tries.filter((x) => now - x < SIGN_IN_PAUSE_MS).length >= AUTO_SIGN_INS_PER_HOUR)
    return 'Evani.App has signed in by itself several times this hour; it waits before trying again. Ask the user to sign in in the X tab.'
  return null
}

// Sign the page in (inside the project's queue): with the saved login if there is one.
async function signInNow(projectId: string, tab: XTab, by: 'agent' | 'user' | 'auto'): Promise<string> {
  const l = liveOf(projectId)
  if (by !== 'user') {
    const refused = autoSignInRefused(projectId)
    if (refused) throw new Error(refused)
    const t = signInTrouble.get(projectId) ?? { tries: [] }
    t.tries = [...t.tries.filter((x) => Date.now() - x < SIGN_IN_PAUSE_MS), Date.now()]
    signInTrouble.set(projectId, t)
  }
  l.flow = true
  l.login = 'signing-in'
  l.note = undefined
  emit(projectId)
  try {
    // The login is read here, only when it's about to be typed, and goes nowhere else.
    const result = await signInFlow(driverFor(tab), flowOptions(), () => store.login(projectId))
    switch (result.state) {
      case 'signed-in': {
        markSignedIn(projectId, result.handle)
        signInTrouble.delete(projectId)
        store.log(projectId, 'signed-in', `Signed in${result.handle ? ` as @${result.handle}` : ''}.`, { by: by === 'agent' ? 'agent' : by === 'auto' ? 'vibedeck' : 'user' })
        return `Signed in to X${result.handle ? ` as @${result.handle}` : ''}.`
      }
      case 'no-login':
        l.login = 'signed-out'
        if (by === 'agent') raiseLoginCard(projectId, 'The agent wants to use the X account, and no login is saved for this project. Sign in in the X tab (or save a login there).')
        return by === 'agent'
          ? "No login is saved for this project, so the user was asked (with a card) to sign in in the project's X tab. Don't ask for their password; wait for them."
          : 'No login is saved for this project. Sign in on the page, or save a login first.'
      case 'needs-you':
        l.login = 'needs-you'
        l.note = result.note
        store.log(projectId, 'needs-you', `Signing in needs you: ${result.note}`)
        raiseLoginCard(projectId, `${result.note} Finish signing in in the project's X tab.`)
        return `X needs the user to finish signing in (${result.note}). They got a card to do it in the X tab; nothing else can be done with the account until then.`
      case 'failed': {
        l.login = 'signed-out'
        l.note = result.note
        const t = signInTrouble.get(projectId) ?? { tries: [] }
        t.failedAt = Date.now()
        signInTrouble.set(projectId, t)
        store.log(projectId, 'sign-in-failed', `Couldn't sign in: ${result.note}`)
        throw new Error(`Couldn't sign in to X (${result.note.startsWith('X said:') ? quoteFromX(result.note.slice(8)) : result.note})`)
      }
    }
  } finally {
    l.flow = false
    emit(projectId)
  }
}

export async function signIn(projectId: string, by: 'agent' | 'user'): Promise<string> {
  findProject(projectId)
  // Claude's: not while you're writing a shown draft in the page (yours, from the X tab, always go).
  if (by === 'agent' && !(await whenFree(projectId, SHORT_HOLD_MS))) throw new Error(DRAFT_BUSY)
  return queue.run(projectId, async () => {
    if (by === 'agent' && hold.active(projectId)) throw new Error(DRAFT_BUSY)
    const tab = await ensureOpen(projectId)
    return withBusy(projectId, 'Signing in…', () => signInNow(projectId, tab, by))
  })
}

// Signed out on this computer: the page's cookies go (the saved login stays).
export function signOut(projectId: string): Promise<XWebView> {
  findProject(projectId)
  return queue.run(projectId, async () => {
    await sessionOf(projectId).clearStorageData()
    const l = liveOf(projectId)
    Object.assign(l, { login: 'signed-out', handle: undefined, note: undefined })
    store.log(projectId, 'signed-out', 'Signed out of X in this project.', { by: 'user' })
    const tab = tabOf(projectId)
    if (tab) await tab.view.webContents.loadURL(`${BASE}/home`).catch(() => {})
    return view(projectId)
  })
}

// A different account: the page, its cookies and cache, the saved login and the
// open drafts all go. (The window asks you first.)
export function switchAccount(projectId: string): Promise<XWebView> {
  findProject(projectId)
  return queue.run(projectId, async () => {
    await forgetEverything(projectId, 'The X account was switched.')
    store.log(projectId, 'switched', 'Switched account: the page was signed out and cleared, and the saved login removed.', { by: 'user' })
    emit(projectId)
    return view(projectId)
  })
}

async function forgetEverything(projectId: string, why: string): Promise<void> {
  closeTab(projectId)
  const ses = sessionOf(projectId)
  await Promise.allSettled([ses.clearStorageData(), ses.clearCache(), ses.clearAuthCache()])
  store.forgetLogin(projectId)
  controller.dropOpen(projectId, why)
  store.setState(projectId, (s) => {
    delete s.handle
    delete s.signedInAt
    delete s.lastPublishAt
  })
  lives.set(projectId, { login: 'unknown', flow: false })
  settleAttention((r) => (sourceOf(r) === 'xlogin' || sourceOf(r) === 'xpost') && r.projectId === projectId, why)
}

// The project was removed from Evani.App: its page, cookies, saved login and records go.
export async function removeXWeb(projectId: string): Promise<void> {
  if (!parseProjectId(projectId)) return
  // Closing the page ends anything running in it; then let the queue finish (briefly).
  closeTab(projectId)
  await Promise.race([queue.idle(projectId), new Promise((r) => setTimeout(r, 10_000))])
  signInTrouble.delete(projectId)
  try {
    await forgetEverything(projectId, 'The project was removed.')
  } catch {
    // Best effort.
  }
  store.wipe(projectId)
  lives.delete(projectId)
}

// ---- Reading ----

const READ_TITLE: Record<ReadWhich, string> = {
  feed: 'Home feed',
  mentions: 'Mentions',
  mine: 'Your recent posts',
  profile: 'Recent posts of another account',
  search: 'Search results'
}
const READ_BUSY: Record<ReadWhich, string> = {
  feed: 'The agent is reading the feed…',
  mentions: 'The agent is reading mentions…',
  mine: 'The agent is reading your posts…',
  profile: 'The agent is reading an account’s posts…',
  search: 'The agent is searching X…'
}

// "@threejs: recent posts", "Search: threejs fire (latest)".
function readTitle(which: ReadWhich, target: ReadTarget): string {
  if (which === 'profile' && target.handle) return `@${String(target.handle).replace(/^@/, '').slice(0, 40)}: recent posts`
  if (which === 'search' && target.query) return `Search: ${String(target.query).slice(0, 80)} (${target.top ? 'top' : 'latest'})`
  return READ_TITLE[which]
}

async function read(projectId: string, which: ReadWhich, rawCount: unknown, target: ReadTarget = {}): Promise<string> {
  const count = Math.min(Math.max(Math.floor(Number(rawCount) || X_WEB_LIMITS.readDefault), 1), X_WEB_LIMITS.readMax)
  // Reading takes the page elsewhere: not while you're writing a shown draft there (a moment, then "busy").
  if (!(await whenFree(projectId, SHORT_HOLD_MS))) throw new Error(DRAFT_BUSY)
  const now = Date.now()
  const recent = (readsAt.get(projectId) ?? []).filter((t) => now - t < 3600_000)
  if (recent.length >= X_WEB_LIMITS.readsPerHour) throw new Error(`The X page was read ${recent.length} times in the last hour; that's the limit. Try again later.`)
  const last = recent[recent.length - 1] ?? 0
  readsAt.set(projectId, [...recent, now])
  return queue.run(projectId, async () => {
    const wait = last + X_WEB_LIMITS.readGapMs - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    if (hold.active(projectId)) throw new Error(DRAFT_BUSY) // a draft was shown meanwhile
    const tab = await ensureOpen(projectId)
    return withBusy(projectId, READ_BUSY[which], async () => {
      const driver = driverFor(tab)
      const { items, handle, returnTo } = await readPosts(driver, flowOptions(), which, count, target)
      const seen = lastRead.get(projectId) ?? new Map<string, string>()
      for (const p of items) seen.set(p.url, p.text)
      while (seen.size > 300) seen.delete(seen.keys().next().value!)
      lastRead.set(projectId, seen)
      store.log(projectId, 'read', `The agent read ${items.length} post${items.length === 1 ? '' : 's'} (${readTitle(which, target).toLowerCase()}).`, { by: 'agent' })
      if (handle) markSignedIn(projectId, handle)
      // Back to where you were.
      if (returnTo && returnTo !== driver.url()) await driver.goto(returnTo).catch(() => {})
      return formatFeed(readTitle(which, target), items, handle)
    })
  })
}

// ---- Publishing (only from controller.decide: your Approve, or your "Post now") ----

async function publishInPage(post: XWebPost, stillApproved: () => boolean): Promise<{ url?: string }> {
  const projectId = post.projectId
  // Another draft is in X's post box for you: this one (and the automatic
  // sign-in before it) waits until you've posted that, closed the box, or the
  // watch ended. Approving the shown draft itself goes now.
  if (watches.get(projectId) && watches.get(projectId)!.postId !== post.id) await whenFree(projectId, WATCH.maxMs + 60_000)
  if (!stillApproved()) throw new XFlowError('cancelled', 'It was cancelled before it was sent. Nothing was posted.')
  // Whatever is still shown stops being watched: this post (and its "sent"
  // toast) is Evani.App's, never counted as yours too.
  const shownDraft = watches.get(projectId)?.postId
  stopWatch(projectId, shownDraft && shownDraft !== post.id ? 'Evani.App is posting another post you approved in the X tab.' : undefined)
  const tab = await ensureOpen(projectId)
  return withBusy(projectId, post.kind === 'reply' ? 'Posting your approved reply…' : 'Posting your approved post…', async () => {
    const driver = driverFor(tab)
    let page = await evalIn<XPageProbe>(tab, PROBE).catch(() => null)
    if (classifyPage(page) !== 'signed-in' && store.loginInfo(projectId).saved) {
      await signInNow(projectId, tab, 'auto')
      page = await evalIn<XPageProbe>(tab, PROBE).catch(() => null)
    }
    if (classifyPage(page) !== 'signed-in') throw new XFlowError('signed-out', 'The X tab is not signed in, so nothing was posted. Sign in there, then approve it again.')
    // Only as the account you approved it for, and only when the page says which account it is.
    if (!page?.handle) throw new XFlowError('not-found', "Couldn't tell which account the X tab is signed in as, so nothing was posted.")
    if (!post.account || post.account.toLowerCase() !== page.handle.toLowerCase())
      throw new XFlowError('not-x', `The X tab is signed in as @${page.handle}, not ${post.account ? `@${post.account}` : 'the account you approved'}, so nothing was posted.`)
    // The media X gets: fresh copies checked against what you approved, and
    // checked once more right as they're handed to the page (xWebCore.ts stageMedia).
    const sending = path.join(app.getPath('userData'), 'x-web', projectId, `sending-${randomUUID()}`)
    try {
      const media = stageMedia(post.media, post.mediaHashes, sending, fileHash)
      const checked: XDriver = {
        ...driver,
        setFiles: async (selectors, files) => {
          if (files.some((f, i) => fileHash(f) !== post.mediaHashes?.[i])) throw new XFlowError('not-found', MEDIA_CHANGED)
          return driver.setFiles(selectors, files)
        }
      }
      return await publishFlow(checked, flowOptions(), { kind: post.kind, text: post.text, media, replyTo: post.replyTo?.url }, stillApproved)
    } finally {
      fs.rmSync(sending, { recursive: true, force: true })
    }
  })
}

// ---- Show draft: the draft in X's post box, for you to post yourself ----
//
// Any waiting draft (a card, or a draft in the X tab), no Approve needed: in
// the project's own page (its own session), Evani.App opens X's post box (or
// the reply box under the post), types the draft exactly with the same
// composer filling as an approved post (checked word for word), attaches its
// media, and stops: Post is never pressed here (xWebFlows.ts showDraft). The
// keyboard goes to the page. Then Evani.App watches the page, only looking: X's
// "sent" toast, the page's request that sends a post (in this project's
// session), or the new post on the page mark the draft posted, with your edits
// noted. The box closed without posting, or 15 minutes without a post: the
// draft stays waiting.

interface Watching {
  projectId: string
  postId: string
  watch: PostWatch
  timer: NodeJS.Timeout
  looking: boolean
}

const watches = new Map<string, Watching>() // one per project: the draft last shown
const WATCH_POLL_MS = PACE === FAST_PACE ? 200 : 1000
const WATCH: WatchTiming = PACE === FAST_PACE ? { closedGraceMs: 1500, linkWaitMs: 1500, maxMs: WATCH_TIMING.maxMs } : WATCH_TIMING

function stopWatch(projectId: string, why?: string): void {
  const w = watches.get(projectId)
  if (!w) return
  clearInterval(w.timer)
  watches.delete(projectId)
  if (why) store.log(projectId, 'shown', `Stopped watching for your post: ${why} The draft is still waiting.`, { postId: w.postId })
  // The page is free again: what was held back (approved posts, Claude's reads) goes now, in order.
  hold.end(projectId)
  emit(projectId)
}

// The page's post request finished (this project's session): yours, unless Evani.App is acting in the page.
function noteSent(projectId: string): void {
  const w = watches.get(projectId)
  if (!w || liveOf(projectId).busy) return
  w.watch.networkAt ??= Date.now()
  void lookAgain(w)
}

async function lookAgain(w: Watching): Promise<void> {
  if (w.looking || watches.get(w.projectId) !== w) return
  const { projectId, postId } = w
  // Evani.App is acting in the page (reading, signing in): not your doing; look again after.
  if (liveOf(projectId).busy) return
  const post = store.posts(projectId).find((p) => p.id === postId)
  const tab = tabOf(projectId)
  if (!tab || !post || !SHOWABLE_STATES.includes(post.state)) return stopWatch(projectId)
  w.looking = true
  let look: WatchLook | null = null
  try {
    look = await evalIn<WatchLook>(tab, WATCH_LOOK).catch(() => null)
  } finally {
    w.looking = false
  }
  if (watches.get(projectId) !== w || liveOf(projectId).busy) return
  const verdict = judgeWatch(w.watch, look, Date.now(), WATCH, BASE)
  if (!verdict) return
  // Recorded first, then the page is let go (held-back actions run after).
  if (verdict.done === 'posted') controller.markPostedByYou(projectId, postId, { url: verdict.url, text: verdict.text, edited: verdict.edited })
  else if (verdict.done === 'closed') store.log(projectId, 'shown', 'X’s post box was closed without posting. The draft is still waiting.', { postId, by: 'user' })
  else store.log(projectId, 'shown', 'No post seen within 15 minutes, so Evani.App stopped watching. The draft is still waiting.', { postId })
  stopWatch(projectId)
}

function startWatch(projectId: string, post: XWebPost, handle: string | undefined, look: WatchLook | null): void {
  stopWatch(projectId)
  const w: Watching = { projectId, postId: post.id, watch: newPostWatch(post.text, handle, Date.now(), look, BASE), looking: false, timer: setInterval(() => void lookAgain(w), WATCH_POLL_MS) }
  w.timer.unref?.()
  watches.set(projectId, w)
  hold.start(projectId)
  emit(projectId)
}

// The keyboard to the page, so you can change the text and press Post. (Test instances never take focus.)
let focusRequests = 0
function focusPage(tab: XTab): void {
  focusRequests++
  if (headless || tab.view.webContents.isDestroyed()) return
  tab.view.webContents.focus()
}

const postBoxFailed = (post: XWebPost, why?: string): XShowDraftResult => ({
  ok: false,
  reason: 'no-composer',
  message: why ? `${SHOW_DRAFT_TEXT.noComposer} (${why})` : SHOW_DRAFT_TEXT.noComposer,
  text: post.text
})

export async function showDraft(rawProjectId: unknown, rawPostId: unknown): Promise<XShowDraftResult> {
  const projectId = projectIdOf(rawProjectId)
  const postId = String(rawPostId ?? '')
  // Only this project's own drafts, in this project's own page.
  const find = () => store.posts(projectId).find((p) => p.id === postId && SHOWABLE_STATES.includes(p.state))
  if (!find()) return { ok: false, reason: 'gone', message: SHOW_DRAFT_TEXT.gone }
  stopWatch(projectId)
  return queue.run(projectId, async (): Promise<XShowDraftResult> => {
    const post = find()
    if (!post) return { ok: false, reason: 'gone', message: SHOW_DRAFT_TEXT.gone }
    const tab = await ensureOpen(projectId)
    let shown: { mediaMissing: string[]; handle?: string; look: WatchLook | null }
    try {
      shown = await withBusy(projectId, post.kind === 'reply' ? 'Opening your reply in X…' : 'Opening your draft in X…', async () => {
        const r = await showDraftFlow(driverFor(tab), flowOptions(), { kind: post.kind, text: post.text, media: post.media, replyTo: post.replyTo?.url })
        const page = await evalIn<XPageProbe>(tab, PROBE).catch(() => null)
        if (page?.handle) markSignedIn(projectId, page.handle)
        return { ...r, handle: page?.handle, look: await evalIn<WatchLook>(tab, WATCH_LOOK).catch(() => null) }
      })
    } catch (e) {
      const code = (e as XFlowError)?.code
      if (code === 'signed-out') {
        const l = liveOf(projectId)
        if (l.login !== 'needs-you') l.login = 'signed-out'
        emit(projectId)
        return { ok: false, reason: 'signed-out', message: SHOW_DRAFT_TEXT.signedOut }
      }
      if (code === 'needs-you') {
        const note = (e as Error).message
        const l = liveOf(projectId)
        l.login = 'needs-you'
        l.note = note
        raiseLoginCard(projectId, `${note} Finish signing in in the project's X tab.`)
        emit(projectId)
        return { ok: false, reason: 'needs-you', message: SHOW_DRAFT_TEXT.needsYou }
      }
      // The box didn't open, didn't take the text exactly, or X changed its page: the text to copy instead.
      return postBoxFailed(post, code === 'covered' ? "something on X's page is in the way, probably its cookie notice" : undefined)
    }
    store.log(projectId, 'shown', `${post.kind === 'reply' ? `Your reply to @${post.replyTo?.handle}` : 'Your draft'} is in X’s post box in the X tab, for you to post: ${post.text.slice(0, 140)}`, {
      postId,
      by: 'user'
    })
    const { handle, look } = shown
    startWatch(projectId, post, handle, look)
    focusPage(tab)
    const mediaMissing = shown.mediaMissing.map((m) => path.basename(m))
    const account = post.account
    return {
      ok: true,
      ...(mediaMissing.length ? { mediaMissing } : {}),
      ...(account && handle && account.toLowerCase() !== handle.toLowerCase()
        ? { note: `The X tab is signed in as @${handle}, not @${account}. Check it's the account you want before you press Post.` }
        : {})
    }
  })
}

// A draft's media file, shown in its folder (to add it yourself).
export function showMedia(rawProjectId: unknown, rawPostId: unknown, rawIndex: unknown): void {
  const projectId = projectIdOf(rawProjectId)
  const post = store.posts(projectId).find((p) => p.id === String(rawPostId ?? ''))
  const file = post?.media[Number(rawIndex)]
  if (file && fs.existsSync(file)) shell.showItemInFolder(file)
}

// ---- The cards ----

function raisePostCard(post: XWebPost, handle: string | undefined, why?: string): void {
  const where = handle ? `@${handle}` : 'X'
  const replyTo = post.replyTo ? { url: post.replyTo.url, handle: post.replyTo.handle, ...(post.replyTo.text ? { text: post.replyTo.text } : {}) } : undefined
  raiseAttention({
    source: 'xpost',
    key: `xpost:${post.id}:${post.updatedAt}:${handle ?? ''}`,
    projectId: post.projectId,
    agentId: 'orchestrator',
    thread: 'X',
    original: {
      question: post.kind === 'reply' ? `Post this reply to @${post.replyTo?.handle} as ${where}?` : `Post this to ${where}?`,
      reason: why ?? (post.note ? `Claude's note: ${post.note}` : `Claude drafted it for this project's X account.`),
      impact: 'Nothing is posted unless you approve it.',
      options: ['Approve', 'Reject']
    },
    choicesOnly: true,
    xpost: {
      postId: post.id,
      kind: post.kind,
      text: post.text,
      ...(handle ? { handle } : {}),
      ...(replyTo ? { replyTo } : {}),
      media: post.media.map((m) => path.basename(m)),
      ...(post.media.length ? { paths: post.media } : {}),
      ...(post.at ? { at: post.at } : {}),
      ...(post.note ? { note: post.note } : {}),
      ...(why ? { why } : {})
    }
  })
}

// Answered on the card (or by voice): Approve or Reject.
// Approve covers what the card showed (its text, media, reply, time and
// account); only your own answer approves (never one decided while you were away), or CEO mode's decision (OWN-13).
onAttentionAnswer('xpost', (r) => {
  const card = r.xpost
  if (!card?.postId) throw new Error('That post is gone.')
  if (pickedIndex(r) !== 0) {
    controller.decide(r.projectId, card.postId, 'reject')
    return 'app'
  }
  // Your own answer, or CEO mode's (OWN-13: you chose to let the orchestrator post for you); never another automatic one.
  if (r.auto && !r.auto.followUp && !byOwnerOrCeo(r)) throw new Error('Only your own answer can approve a post.')
  const post = store.posts(r.projectId).find((p) => p.id === card.postId)
  // The card didn't say which account: ask again, naming it, rather than fill one in.
  if (post && !post.account && !card.handle) {
    const now = currentHandle(r.projectId)
    if (!now) throw new Error('Sign in to X in the X tab first, so Evani.App knows which account it goes out as.')
    raisePostCard(post, now, `Signed in as @${now} now. Post it as @${now}?`)
    return 'app'
  }
  controller.decide(r.projectId, card.postId, 'approve', undefined, seenOnCard(card))
  return 'app'
})

// What the window says it showed you, checked for shape.
function seenOf(raw: unknown): ApprovalSeen | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const s = raw as Record<string, unknown>
  return {
    ...(typeof s.text === 'string' ? { text: s.text } : {}),
    ...(typeof s.account === 'string' && s.account ? { account: s.account.replace(/^@/, '') } : {}),
    ...(Array.isArray(s.media) ? { media: s.media.filter((m): m is string => typeof m === 'string') } : {}),
    ...('replyTo' in s ? { replyTo: typeof s.replyTo === 'string' ? s.replyTo : null } : {}),
    ...('at' in s ? { at: typeof s.at === 'number' && Number.isFinite(s.at) ? s.at : null } : {})
  }
}
onAttentionAnswer('xlogin', () => 'app')

// ---- Who drafted it, and the quiet "Draft saved" card ----
//
// Either drafting tool (the X tab's x_draft_post / x_draft_reply here, or the
// x-share server's x_draft_post, whose drafts are moved into this list by
// importShareDraft) is seen in the PreToolUse hook first: its tool_use id, the
// thread (agent) that called it, and its text. That names the thread on the
// draft and places the chat card after the tool call.

const DRAFT_TOOLS = ['mcp__vibedeck__x_draft_post', 'mcp__vibedeck__x_draft_reply', 'mcp__x-share__x_draft_post']
interface DraftCaller {
  projectId: string
  toolUseId: string
  thread: string
  text: string
  at: number
}
const draftCallers: DraftCaller[] = []

const threadNameOf = (projectId: string, agentId: string): string =>
  agentId === 'orchestrator' ? 'Orchestrator' : (getActivity(projectId).runs.find((r) => r.id === agentId)?.task || 'A worker').replace(/\s+/g, ' ').slice(0, 120)

onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || !DRAFT_TOOLS.includes(input?.tool_name) || !input.tool_use_id) return
  draftCallers.push({
    projectId: project.id,
    toolUseId: String(input.tool_use_id),
    thread: threadNameOf(project.id, input.agent_id || 'orchestrator'),
    text: typeof input.tool_input?.text === 'string' ? input.tool_input.text : '',
    at: Date.now()
  })
  while (draftCallers.length > 100) draftCallers.shift()
})

// The call that made a draft: by its tool_use id, else the latest in the project with the same text (x-share's files carry no id).
function draftCaller(projectId: string, toolUseId: string | undefined, text: string): DraftCaller | undefined {
  const i = toolUseId
    ? draftCallers.findIndex((c) => c.projectId === projectId && c.toolUseId === toolUseId)
    : draftCallers.findLastIndex((c) => c.projectId === projectId && c.text === text && Date.now() - c.at < 10 * 60_000)
  return i >= 0 ? draftCallers.splice(i, 1)[0] : undefined
}

// "Draft saved — see X tab › Drafts" in the project's chat (after the tool call
// when known). Not for a card waiting for Approve: that card is the chat's already.
function postDraftNotice(projectId: string, outcome: DraftOutcome, toolUseId?: string): void {
  const p = outcome.post
  if (p.state !== 'draft') return
  chat.postItem(
    projectId,
    {
      kind: 'x-draft',
      id: xDraftNoticeId(p.id),
      card: {
        projectId,
        postId: p.id,
        preview: draftPreview(p.text, 160),
        media: p.media.length,
        ...(p.thread ? { thread: p.thread } : {}),
        ...(outcome.duplicate ? { duplicate: true } : {}),
        ...(outcome.replaced ? { replaced: true } : {})
      }
    },
    toolUseId
  )
}

// A Share to X draft file (xShare.ts hands each new one here): into the
// project's Drafts list ('imported': the file can be put away), refused (its
// media isn't from the project folder or breaks X's limits, or too many drafts
// wait: the file is set aside), or kept (its project unknown).
//
// Not required: a matching x_draft_post call seen in this run's PreToolUse
// hook (draftCallers). Those are in memory only, so drafts written just before
// Evani.App restarted would never import. The media check (xWebCore.ts) already
// keeps a forged file to its own project's folder, and agents' file tools can't
// write into Evani.App's data folder (dataGuardCore.ts).
export function importShareDraft(raw: unknown): ShareDraftImport {
  const d = raw as Partial<ShareDraftIn> & { projectId?: unknown; project?: unknown }
  if (!d || typeof d !== 'object' || typeof d.id !== 'string') return 'kept'
  const projects = getState().projects
  // Its project: the id it carries, else (drafts from before that) its folder.
  const norm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  const project =
    projects.find((p) => p.id === d.projectId) ?? (typeof d.project === 'string' ? projects.find((p) => norm(p.path) === norm(d.project as string)) : undefined)
  if (!project) return 'kept'
  const caller = draftCaller(project.id, undefined, typeof d.text === 'string' ? d.text : '')
  let outcome: ReturnType<typeof controller.importShareDraft>
  try {
    outcome = controller.importShareDraft(project.id, {
      id: d.id,
      text: typeof d.text === 'string' ? d.text : '',
      media: Array.isArray(d.media) ? d.media : [],
      replies: Array.isArray(d.replies) ? d.replies : [],
      ...(typeof d.note === 'string' ? { note: d.note } : {}),
      ...(typeof d.createdAt === 'number' ? { createdAt: d.createdAt } : {}),
      ...(typeof d.replaces === 'string' ? { replaces: d.replaces } : {}),
      ...(caller ? { thread: caller.thread } : {})
    })
  } catch (e) {
    if (e instanceof ShareDraftRefused) return 'refused'
    throw e
  }
  if (!outcome) return 'kept'
  // A fresh one gets the quiet card; the move of old drafts (at start) doesn't.
  if (!outcome.already && caller) postDraftNotice(project.id, outcome, caller.toolUseId)
  return 'imported'
}

// ---- Claude's tools ----

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

function statusText(projectId: string): string {
  const s = status(projectId)
  const lines = [
    `X account for this project: ${s.login === 'signed-in' ? `signed in${s.handle ? ` as @${s.handle}` : ''}` : s.login === 'needs-you' ? `waiting for the user to finish signing in (${s.loginNote ?? 'X asked for a check'})` : s.login === 'signing-in' ? 'signing in now' : s.opened ? 'signed out' : "not opened yet (it's checked when x_sign_in or a read runs)"}.`,
    `Saved login for Evani.App to sign in with: ${s.savedLogin ? 'yes' : 'no'}.`,
    "Your drafts go into the X tab's Drafts list (no approval card); the user reviews them there and posts them. You can never post directly."
  ]
  const waiting = store.posts(projectId).filter((p) => DRAFT_STATES.includes(p.state)).length
  lines.push(`Drafts waiting in the X tab's Drafts list: ${waiting}. The user posts from there; to change one of yours, draft again with replaces: "<post id>".`)
  const posts = store.posts(projectId).slice(0, 8)
  if (posts.length) {
    lines.push('Recent drafts:')
    for (const p of posts) {
      const extra = p.state === 'posted' && p.url ? ` ${p.url}` : p.state === 'failed' && p.error ? ` (${p.error})` : p.state === 'scheduled' && p.at ? ` (at ${new Date(p.at).toISOString()})` : ''
      const manual = p.manual ? ` (the user posted it themselves from the X tab${p.editedInX ? ', edited' : ''})` : ''
      lines.push(`- ${p.id} ${p.kind}: ${POST_STATE_LABEL[p.state]}${extra}${p.edited ? ' (edited by the user)' : ''}${manual}. "${p.text.replace(/\s+/g, ' ').slice(0, 100)}"`)
    }
  }
  return lines.join('\n')
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

function parseAt(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const t = Date.parse(String(v))
  if (!Number.isFinite(t)) throw new Error('postAt must be an ISO date-time, like 2026-10-07T09:00:00+02:00.')
  return t
}

export async function callTool(project: Project, name: XToolName, args: Record<string, unknown>, extra?: unknown): Promise<ToolResult> {
  const projectId = project.id
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const toolUseId = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  const caller = name === 'x_draft_post' || name === 'x_draft_reply' ? draftCaller(projectId, toolUseId, str(args.text) ?? '') : undefined
  const thread = caller?.thread
  try {
    switch (name) {
      case 'x_status':
        return ok(statusText(projectId))
      case 'x_sign_in':
        return ok(await signIn(projectId, 'agent'))
      case 'x_read_feed':
        return ok(await read(projectId, 'feed', args.count))
      case 'x_read_mentions':
        return ok(await read(projectId, 'mentions', args.count))
      case 'x_read_my_posts':
        return ok(await read(projectId, 'mine', args.count))
      case 'x_read_profile':
        return ok(await read(projectId, 'profile', args.count, { handle: str(args.handle) }))
      case 'x_search':
        return ok(await read(projectId, 'search', args.count, { query: str(args.query), top: args.top === true }))
      case 'x_draft_post': {
        const outcome = controller.draft(
          projectId,
          { kind: 'post', text: str(args.text) ?? '', media: strings(args.mediaPaths), note: str(args.note), at: parseAt(args.postAt), replaces: str(args.replaces), thread, source: 'x-tab' },
          'agent'
        )
        postDraftNotice(projectId, outcome, toolUseId ?? caller?.toolUseId)
        return ok(outcome.message)
      }
      case 'x_draft_reply': {
        const target = parseStatusUrl(str(args.replyTo) ?? '', BASE)
        const replyText = target ? lastRead.get(projectId)?.get(target.url) : undefined
        const outcome = controller.draft(
          projectId,
          { kind: 'reply', text: str(args.text) ?? '', replyTo: str(args.replyTo), replyText, note: str(args.note), replaces: str(args.replaces), thread, source: 'x-tab' },
          'agent'
        )
        postDraftNotice(projectId, outcome, toolUseId ?? caller?.toolUseId)
        return ok(outcome.message)
      }
    }
  } catch (e) {
    return fail((e as Error)?.message || 'Something went wrong.')
  }
  return fail(`Unknown X tool ${name}.`)
}

setXWebToolHandler(callTool)

// ---- The window's requests ----

const projectIdOf = (raw: unknown): string => findProject(String(raw ?? '')).id

export async function openPage(rawProjectId: unknown): Promise<XWebView> {
  const projectId = projectIdOf(rawProjectId)
  await ensureOpen(projectId)
  applyBounds()
  return view(projectId)
}

// Your clicks on the X tab's buttons (Home, Notifications, Profile, Back…) and a
// post's link: while Evani.App is acting in the page they don't take it away
// mid-way (a half-typed draft); you get a plain note back to show, never an
// error. Otherwise null.
export function go(rawProjectId: unknown, action: unknown): string | null {
  const tab = tabOf(projectIdOf(rawProjectId))
  if (!tab) return null
  const busy = liveOf(tab.projectId).busy
  if (busy) return pageBusyNote(busy)
  const wc = tab.view.webContents
  if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  else if (action === 'reload') wc.reload()
  else if (action === 'stop') wc.stop()
  else if (action === 'home') void wc.loadURL(`${BASE}/home`).catch(() => {})
  else if (action === 'notifications') void wc.loadURL(`${BASE}/notifications`).catch(() => {})
  else if (action === 'profile') {
    const handle = status(tab.projectId).handle
    void wc.loadURL(handle ? `${BASE}/${handle}` : `${BASE}/home`).catch(() => {})
  }
  return null
}

// A post's link: shown in the project's X page (or the same plain note as go()).
export async function openPost(rawProjectId: unknown, url: unknown): Promise<string | null> {
  const projectId = projectIdOf(rawProjectId)
  const target = parseStatusUrl(String(url ?? ''), BASE)
  if (!target) return null
  const busy = liveOf(projectId).busy
  if (busy) return pageBusyNote(busy)
  const tab = await ensureOpen(projectId)
  await tab.view.webContents.loadURL(target.url).catch(() => {})
  return null
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerXWeb(handle: Handle): void {
  // The Drafts player may load a draft's own attached files, and nothing else (assetServe.ts /xd/).
  setDraftMediaSource((projectId, postId, index) => {
    if (!getState().projects.some((p) => p.id === projectId)) return null
    return store.posts(projectId).find((p) => p.id === postId)?.media[index] ?? null
  })
  handle('xweb:view', (projectId: unknown) => view(projectIdOf(projectId)))
  handle('xweb:bounds', (projectId: unknown, bounds: unknown) => setBounds(projectId, bounds))
  handle('xweb:open', (projectId: unknown) => openPage(projectId))
  handle('xweb:go', (projectId: unknown, action: unknown) => go(projectId, action))
  handle('xweb:openPost', (projectId: unknown, url: unknown) => openPost(projectId, url))
  handle('xweb:setMode', (projectId: unknown, mode: unknown) => {
    const id = projectIdOf(projectId)
    controller.setRunMode(id, String(mode) as XRunMode) // checked there
    return view(id)
  })
  // The password comes in once, from your typing, and is never sent back.
  handle('xweb:saveLogin', (projectId: unknown, username: unknown, password: unknown) => {
    const id = projectIdOf(projectId)
    store.saveLogin(id, String(username ?? ''), String(password ?? ''))
    signInTrouble.delete(id) // a new login: Evani.App may try it
    store.log(id, 'login-saved', 'A login was saved for Evani.App to sign in with (encrypted on this computer).', { by: 'user' })
    emit(id)
    return view(id)
  })
  handle('xweb:forgetLogin', (projectId: unknown) => {
    const id = projectIdOf(projectId)
    store.forgetLogin(id)
    store.log(id, 'login-removed', 'The saved login was removed.', { by: 'user' })
    emit(id)
    return view(id)
  })
  handle('xweb:signIn', async (projectId: unknown) => {
    const id = projectIdOf(projectId)
    await signIn(id, 'user')
    return view(id)
  })
  handle('xweb:signOut', (projectId: unknown) => signOut(projectIdOf(projectId)))
  handle('xweb:switchAccount', (projectId: unknown) => switchAccount(projectIdOf(projectId)))
  // Your decision: the only way anything is posted.
  // `seen`: what the window showed you (Approve covers exactly that).
  handle('xweb:decide', (projectId: unknown, postId: unknown, decision: unknown, text: unknown, seen: unknown) => {
    const id = projectIdOf(projectId)
    controller.decide(id, String(postId ?? ''), decision === 'approve' ? 'approve' : 'reject', typeof text === 'string' ? text : undefined, seenOf(seen))
    return view(id)
  })
  // The Drafts list: your edit (nothing is posted), and Undo for Discard.
  handle('xweb:editDraft', (projectId: unknown, postId: unknown, text: unknown) => {
    const id = projectIdOf(projectId)
    controller.editDraft(id, String(postId ?? ''), typeof text === 'string' ? text : '')
    return view(id)
  })
  handle('xweb:restoreDraft', (projectId: unknown, postId: unknown) => {
    const id = projectIdOf(projectId)
    controller.restore(id, String(postId ?? ''))
    return view(id)
  })
  handle('xweb:cancel', (projectId: unknown, postId: unknown) => {
    const id = projectIdOf(projectId)
    controller.cancel(id, String(postId ?? ''))
    return view(id)
  })
  // Show draft: the draft typed into X's post box in the project's page; you press Post.
  handle('xweb:showDraft', (projectId: unknown, postId: unknown) => showDraft(projectId, postId))
  handle('xweb:showMedia', (projectId: unknown, postId: unknown, index: unknown) => showMedia(projectId, postId, index))
}

// ---- Start ----

let ticker: NodeJS.Timeout | null = null
let tidier: NodeJS.Timeout | null = null

export function startXWeb(): void {
  const projects = () => store.projects().filter((id) => getState().projects.some((p) => p.id === id))
  controller.recover(projects())
  // Scheduled posts (approved, with a time) go out when due.
  ticker = setInterval(() => controller.tick(projects()), 30_000)
  ticker.unref?.()
  // Keep the Drafts lists tidy: drafts untouched for 30 days go to Discarded (restorable).
  const tidy = () => {
    try {
      controller.archiveStale(projects())
    } catch {
      // Next time.
    }
  }
  tidy()
  tidier = setInterval(tidy, 3600_000)
  tidier.unref?.()
}

export function stopXWeb(): void {
  if (ticker) clearInterval(ticker)
  if (tidier) clearInterval(tidier)
  ticker = null
  tidier = null
}

// ---- Test instances only (headless, VIBEDECK_X_TEST=1): a handle for the live check ----

if (headless && process.env.VIBEDECK_X_TEST === '1') {
  ;(globalThis as any).__vibedeckXTest = {
    base: BASE,
    tool: (projectId: string, name: XToolName, args: Record<string, unknown> = {}) => callTool(findProject(projectId), name, args),
    view,
    open: (projectId: string) => openPage(projectId),
    saveLogin: (projectId: string, username: string, password: string) => store.saveLogin(projectId, username, password),
    signIn: (projectId: string) => signIn(projectId, 'user'),
    signOut,
    switchAccount,
    decide: (projectId: string, postId: string, decision: 'approve' | 'reject', text?: string, seen?: ApprovalSeen) => controller.decide(projectId, postId, decision, text, seen),
    showDraft: (projectId: string, postId: string) => showDraft(projectId, postId),
    watching: (projectId: string) => watches.get(projectId)?.postId ?? null,
    held: (projectId: string) => hold.waiting(projectId),
    focusRequests: () => focusRequests,
    setMode: (projectId: string, mode: 'drafts' | 'approve') => controller.setRunMode(projectId, mode),
    settled: (projectId: string) => controller.settled(projectId),
    tick: () => controller.tick(store.projects()),
    setBounds,
    shown: () => shown,
    visible: (projectId: string) => tabOf(projectId)?.view.getVisible() ?? null,
    ownSession: (projectId: string) => {
      const tab = tabOf(projectId)
      return tab ? tab.view.webContents.session === sessions.fromPartition(partitionOf(projectId)) : null
    },
    cookies: async (projectId: string) => (await sessionOf(projectId).cookies.get({})).map((c) => c.name),
    asks: () => askRequests().filter((r) => ['xpost', 'xlogin'].includes(sourceOf(r))),
    pageUrl: (projectId: string) => tabOf(projectId)?.view.webContents.getURL() ?? null,
    load: (projectId: string, url: string) => ensureTab(projectId).view.webContents.loadURL(url),
    // Read-only looks at a test page's structure (test instances only).
    inspect: (projectId: string, code: string) => {
      const tab = tabOf(projectId)
      return tab ? evalIn(tab, code) : null
    },
    probe: (projectId: string) => {
      const tab = tabOf(projectId)
      return tab ? evalIn(tab, PROBE) : null
    },
    capture: async (projectId: string) => {
      const tab = tabOf(projectId)
      return tab ? (await tab.view.webContents.capturePage()).toPNG().toString('base64') : null
    },
    // Run a script in the page as if you clicked (test pages only: the fake X).
    act: (projectId: string, code: string) => {
      const tab = tabOf(projectId)
      return tab ? tab.view.webContents.executeJavaScript(code, true) : null
    },
    authWindows: (projectId: string) =>
      authWindowsOf(projectId).map((aw) => {
        const wc = aw.window.webContents
        const pid = wc.getOSProcessId()
        return {
          kind: aw.kind,
          provider: aw.provider,
          url: wc.getURL(),
          title: aw.window.getTitle(),
          sameSession: wc.session === sessions.fromPartition(partitionOf(projectId)),
          parentIsVibeDeck: aw.window.getParentWindow() === win || authWindowsOf(projectId).some((o) => o.window === aw.window.getParentWindow()),
          modal: aw.window.isModal(),
          bounds: aw.window.getBounds(),
          mainBounds: win && !win.isDestroyed() ? win.getBounds() : null,
          sandboxed: app.getAppMetrics().find((m) => m.pid === pid)?.sandboxed ?? null,
          untrusted: untrustedSenders.has(wc),
          sameProcessAsVibeDeck: !!win && !win.isDestroyed() && win.webContents.getOSProcessId() === pid
        }
      }),
    authAct: (projectId: string, index: number, code: string) => {
      const aw = authWindowsOf(projectId)[index]
      return aw ? aw.window.webContents.executeJavaScript(code, true) : null
    },
    authorize: (projectId: string, url: string, redirectUri: string, state: string) => authorizeInProjectWindow(projectId, { url, redirectUri, state, timeoutMs: 60_000 }).code,
    loginNote: (projectId: string) => liveOf(projectId).note ?? null,
    // The real x.com check: which popup X's own sign-in buttons ask for, recorded and refused
    // (nothing of Google's or Apple's is loaded), and a click like yours on the page.
    recordPopups: (projectId: string) => {
      const seen: { url: string; referrer: string; frameName: string; disposition: string; provider: XAuthProvider | null }[] = []
      tabOf(projectId)?.view.webContents.setWindowOpenHandler((d) => {
        seen.push({ url: d.url, referrer: d.referrer?.url ?? '', frameName: d.frameName, disposition: d.disposition, provider: authPopupOf(d.url, d.referrer?.url ?? '') })
        return { action: 'deny' }
      })
      return { seen: () => seen }
    },
    click: async (projectId: string, x: number, y: number) => {
      const tab = tabOf(projectId)
      if (!tab) return false
      await driverFor(tab).click(x, y)
      try {
        tab.view.webContents.debugger.detach()
      } catch {
        // Not attached.
      }
      tab.attached = false
      return true
    },
    loginFileHasPassword: (projectId: string, password: string) => {
      try {
        return fs.readFileSync(path.join(app.getPath('userData'), 'x-web', projectId, 'login.bin')).includes(Buffer.from(password))
      } catch {
        return null
      }
    }
  }
}

// ---- Stop, then Remove (stopWork.ts) ----

// Drafts Claude made in a project since `since` that are still waiting (not posted).
export function draftsSince(projectId: string, since: number): XWebPost[] {
  return store.posts(projectId).filter((p) => p.by === 'agent' && p.createdAt >= since && DRAFT_STATES.includes(p.state))
}

// Take drafts out of the X tab entirely. Returns them, for Undo.
export function removeDrafts(projectId: string, ids: string[]): XWebPost[] {
  const list = store.posts(projectId)
  const gone = list.filter((p) => ids.includes(p.id) && DRAFT_STATES.includes(p.state))
  if (!gone.length) return []
  store.savePosts(
    projectId,
    list.filter((p) => !gone.includes(p))
  )
  emit(projectId)
  return gone
}

// Undo: put them back as they were.
export function restoreDrafts(projectId: string, posts: XWebPost[]): number {
  const list = store.posts(projectId)
  const fresh = posts.filter((p) => p?.id && p.projectId === projectId && !list.some((x) => x.id === p.id))
  if (!fresh.length) return 0
  store.savePosts(projectId, [...list, ...fresh])
  emit(projectId)
  return fresh.length
}
