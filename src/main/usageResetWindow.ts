// The usage-reset window: claude.ai's usage page in an Evani.App window of its
// own, signed in as the account that has the reset (rules: usageResetWindowCore.ts).
//
// Why: the reset page used to open in your normal browser, which is signed in
// to whichever Claude account you used first. Each Claude account now has its
// own browser session here (persist:claude-web-<account>): it signs in to
// claude.ai once, the sign-in is remembered, and accounts never share one.
//
// The window is two parts: a thin strip across the top (which account this is,
// and "Open in my browser instead") and the page below it, locked down like the
// other web views in Evani.App: sandboxed, no Node, no preload, every permission
// refused except copying text, no downloads, and only claude.ai, Anthropic's
// own sites and the Google / Apple sign-in pages may be opened in it. Any other
// link goes to your normal browser.
//
// Never uses a reset: it only shows the page. You click on it yourself. Nothing
// here sends a request of its own; it loads the page the way a browser would.

import { BrowserWindow, nativeTheme, session as sessions, shell, WebContentsView, type DownloadItem, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import { RESET_PAGE_URL } from '../shared/usageReset'
import { browserUserAgent, frameNavigationAllowed } from '../shared/browser'
import { headless, untrustedSenders } from './health'
import { appIcon } from './shortcut'
import { keepSignInPaused, signInHold } from './accountSignInKeep'
import { getState } from './store'
import {
  BROWSER_LINK,
  resetLinkAction,
  resetPartition,
  resetStartUrl,
  resetWindowTitle,
  looksSignedOut,
  stripFor,
  stripUrl,
  STRIP_HEIGHT,
  usageResetTestOrigin,
  type ResetWho,
  type StripState,
  type StripTheme
} from './usageResetWindowCore'

// A test copy may point the window at a local stand-in for claude.ai
// (scripts/usage-reset-ui-check.mjs). Never in a normal run.
const TEST_PAGE = process.env.VIBEDECK_RESET_PAGE_URL ?? ''
const TEST_ORIGIN = usageResetTestOrigin(headless, TEST_PAGE)
const PAGE_URL = resetStartUrl(TEST_PAGE, TEST_ORIGIN)
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write'])

export interface Open {
  accountId: string
  partition: string
  who: ResetWho
  win: BrowserWindow
  strip: WebContents
  page: WebContents
  state: StripState | ''
  loadedStrip: string
}

const open = new Map<string, Open>()
const hardened = new Set<string>()
// What a test copy would have sent to your normal browser (it never opens one).
const outside: string[] = []
let refusedDownloads = 0

// Told when the window is left (another window is clicked) or closed, so the
// account's reset status can be read again right after a reset was used there
// (accounts.ts). Only a signal: nothing here reads or uses a reset.
let onLeft: ((accountId: string) => void) | null = null
export function setResetWindowLeftHandler(fn: ((accountId: string) => void) | null): void {
  onLeft = fn
}
function left(accountId: string): void {
  try {
    onLeft?.(accountId)
  } catch {
    // A listener's problem isn't the window's.
  }
}

// ---- Sessions ----

/** What a page in these sessions asked for (the request's or the check's details, as Electron gives them). */
export interface PageAsk {
  permission: string
  mediaTypes: string[]
  requestingUrl: string
  /** False: a frame of the page asked (requestingUrl is then the frame's address). */
  isMainFrame: boolean
  /** A check (permissions.query, device names), not a request: answered the same, but not counted as a use. */
  check?: boolean
}
// The one exception to "every permission refused but copying text": the AI account windows' microphone on the
// provider's own site (accountWebWindow.ts sets it; the rule is accountWebWindowCore.ts accountMicRequest). Asked
// on every request, so a revoke in Settings holds at once. Null: nothing more is allowed.
let pageMayUse: ((wc: WebContents, ask: PageAsk) => boolean) | null = null
export function setPagePermissionException(fn: ((wc: WebContents, ask: PageAsk) => boolean) | null): void {
  pageMayUse = fn
}
function exceptionAllows(wc: WebContents | null | undefined, ask: PageAsk): boolean {
  if (!wc || !pageMayUse) return false
  try {
    return pageMayUse(wc, ask) === true
  } catch {
    return false
  }
}

// The one exception to "no downloads": the AI account windows' (accountWebWindow.ts sets it; where a file goes is
// accountDownloadsCore.ts downloadSavePath). It names the file to save to, or null to refuse. Null: all refused.
let downloadSaver: ((wc: WebContents, item: DownloadItem) => string | null) | null = null
export function setDownloadSaver(fn: ((wc: WebContents, item: DownloadItem) => string | null) | null): void {
  downloadSaver = fn
}
function saverAllows(wc: WebContents | null | undefined, item: DownloadItem): string | null {
  if (!wc || !downloadSaver) return null
  try {
    const to = downloadSaver(wc, item)
    return typeof to === 'string' && to ? to : null
  } catch {
    return null
  }
}

function hardenSession(ses: Session, name: string): void {
  if (hardened.has(name)) return
  hardened.add(name)
  ses.setSpellCheckerEnabled(false)
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const d = (details ?? {}) as { requestingUrl?: string; mediaTypes?: string[]; isMainFrame?: boolean }
    callback(ALLOWED_PERMISSIONS.has(permission) || exceptionAllows(wc, { permission, mediaTypes: d.mediaTypes ?? [], requestingUrl: String(d.requestingUrl ?? ''), isMainFrame: d.isMainFrame !== false }))
  })
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const d = (details ?? {}) as { requestingUrl?: string; mediaType?: string; isMainFrame?: boolean }
    const mediaTypes = d.mediaType === 'audio' || d.mediaType === 'video' ? [d.mediaType] : []
    return ALLOWED_PERMISSIONS.has(permission) || exceptionAllows(wc, { permission, mediaTypes, requestingUrl: String(d.requestingUrl || requestingOrigin || ''), isMainFrame: d.isMainFrame !== false, check: true })
  })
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
  ses.protocol.handle('file', () => new Response('Not available in the usage-reset window', { status: 403, headers: { 'content-type': 'text/plain' } }))
  // Nothing is saved to your computer from this window, and nothing from the strip. The one exception: a download
  // from an AI account window (its page or a pop-up it opened) is saved into Downloads (setDownloadSaver).
  ses.on('will-download', (event, item, wc) => {
    const to = saverAllows(wc, item)
    if (to) return item.setSavePath(to)
    refusedDownloads++
    event.preventDefault()
  })
}

// The account's own session: kept on disk, so its sign-in is remembered.
function accountSession(accountId: string): Session {
  return hardenedWebSession(resetPartition(accountId))
}

// A persistent account partition, locked down once (no permissions but copying text, no downloads, no
// file pages, a plain Chrome user agent). Shared with the account windows (accountWebWindow.ts): a Claude
// account's window and its usage-reset window use the same partition, so one sign-in serves both.
export function hardenedWebSession(name: string): Session {
  const ses = sessions.fromPartition(name)
  if (!hardened.has(name)) ses.setUserAgent(browserUserAgent(ses.getUserAgent())) // plainly Chrome: sign-in pages refuse "Electron"
  hardenSession(ses, name)
  return ses
}

/** The strip's session (nothing kept, nothing allowed), shared with the account windows. */
export function stripWebSession(): Session {
  return stripSession()
}

// The strip's session: nothing kept, nothing allowed.
function stripSession(): Session {
  const ses = sessions.fromPartition('claude-web-strip')
  hardenSession(ses, 'claude-web-strip')
  return ses
}

// Forget an account's sign-in in this window (the account was removed).
export async function forgetResetSession(accountId: string): Promise<void> {
  const partition = resetPartition(accountId)
  await keepSignInPaused(partition, async () => {
    const o = open.get(accountId)
    if (o && !o.win.isDestroyed()) o.win.close()
    try {
      await sessions.fromPartition(resetPartition(accountId)).clearStorageData()
    } catch {
      // Nothing to forget, or it can't be cleared now.
    }
  })
}

// ---- Opening your normal browser (the fallback, and links to anywhere else) ----

function openOutside(url: string): void {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return
  }
  if (u.protocol !== 'https:' || u.username || u.password) return
  if (headless) {
    outside.push(u.toString())
    return
  }
  void shell.openExternal(u.toString())
}

// ---- The window ----

const themeOf = (): StripTheme => {
  const t = getState().settings?.theme
  return t === 'light' || t === 'sticker' || t === 'dark' ? t : nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

function showStrip(o: Open, state: StripState): void {
  if (o.win.isDestroyed() || o.strip.isDestroyed()) return
  const theme = themeOf()
  const url = stripUrl(stripFor(o.who, state), theme)
  if (o.loadedStrip === url) return
  o.state = state
  o.loadedStrip = url
  void o.strip.loadURL(url).catch(() => {})
}

function layout(o: Open): void {
  if (o.win.isDestroyed()) return
  const { width, height } = o.win.getContentBounds()
  const view = o.win.contentView.children[0] as WebContentsView | undefined
  view?.setBounds({ x: 0, y: STRIP_HEIGHT, width, height: Math.max(0, height - STRIP_HEIGHT) })
}

function wirePage(o: Open): void {
  const wc = o.page
  untrustedSenders.add(wc)
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
  })
  wc.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
  const decide = (url: string): boolean => {
    const action = resetLinkAction(url, TEST_ORIGIN)
    if (action === 'browser') openOutside(url)
    return action === 'stay'
  }
  wc.setWindowOpenHandler(({ url }) => {
    if (decide(url)) void wc.loadURL(url).catch(() => {})
    return { action: 'deny' }
  })
  wc.on('will-navigate', (event) => {
    if (!decide(event.url)) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (event.isMainFrame && resetLinkAction(event.url, TEST_ORIGIN) !== 'stay') event.preventDefault()
  })
  // Signed out (claude.ai's login page, or a sign-in provider) or signed in: from the address only.
  const look = (url: string) => showStrip(o, looksSignedOut(url, TEST_ORIGIN) ? 'signed-out' : 'signed-in')
  wc.on('did-navigate', (_e, url) => look(url))
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => isMainFrame && look(url))
  wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
    // -3: a load stopped by another (not a failure).
    if (isMainFrame && code !== -3) showStrip(o, 'failed')
  })
}

function wireStrip(o: Open): void {
  const wc = o.strip
  untrustedSenders.add(wc)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event) => {
    event.preventDefault()
    if (event.url === BROWSER_LINK) openOutside(RESET_PAGE_URL)
  })
  // The window's title stays "Usage reset for <account>".
  wc.on('page-title-updated', (event) => event.preventDefault())
}

// Open the usage page for an account (its own window, brought forward when it
// is already open). `who` is the account's name and email.
export function openResetWindow(accountId: string, who: ResetWho): void {
  // A test copy only ever shows the local stand-in page, never claude.ai itself.
  if (headless && !TEST_ORIGIN) return
  const have = open.get(accountId)
  if (have && !have.win.isDestroyed()) {
    have.who = who
    have.win.setTitle(resetWindowTitle(who))
    if (!headless) {
      if (have.win.isMinimized()) have.win.restore()
      have.win.focus()
    }
    const here = have.page.getURL()
    if (!here || resetLinkAction(here, TEST_ORIGIN) !== 'stay') void have.page.loadURL(PAGE_URL).catch(() => {})
    return
  }

  const partition = resetPartition(accountId)
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 560,
    minHeight: 420,
    show: false, // a test copy never shows it
    title: resetWindowTitle(who),
    autoHideMenuBar: true,
    backgroundColor: themeOf() === 'dark' ? '#0a0a0a' : '#ffffff',
    ...(fs.existsSync(appIcon()) ? { icon: appIcon() } : {}),
    webPreferences: {
      session: stripSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: !headless
    }
  })
  win.setMenuBarVisibility(false)

  const view = new WebContentsView({
    webPreferences: {
      session: accountSession(accountId),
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
      backgroundThrottling: !headless
    }
  })
  win.contentView.addChildView(view)

  const o: Open = { accountId, partition, who, win, strip: win.webContents, page: view.webContents, state: '', loadedStrip: '' }
  open.set(accountId, o)
  wireStrip(o)
  wirePage(o)
  win.on('resize', () => layout(o))
  win.on('blur', () => left(accountId))
  // Its sign-in is kept when it closes (signInHold: the storage would otherwise stop with its last page).
  const hold = signInHold(partition, accountSession(accountId))
  win.on('closed', () => {
    if (open.get(accountId) === o) open.delete(accountId)
    left(accountId)
    hold.release()
    if (!view.webContents.isDestroyed()) view.webContents.close()
  })
  layout(o)
  // Until the page says otherwise, a window that hasn't been signed in to is the common case: say so first.
  showStrip(o, looksSignedOut(PAGE_URL, TEST_ORIGIN) ? 'signed-out' : 'signed-in')
  void view.webContents.loadURL(PAGE_URL).catch(() => {})
  if (!headless) win.show()
}

// ---- For the test copy's hook (usageResetWindowTest.ts) ----

export const testing = {
  windows: () => [...open.values()],
  outside: () => [...outside],
  refusedDownloads: () => refusedDownloads,
  showStrip,
  openOutside
}
