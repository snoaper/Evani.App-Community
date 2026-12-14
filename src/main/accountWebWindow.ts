// The account windows: each AI account's own provider website (claude.ai, chatgpt.com) in an Evani.App
// window with a browser storage of its own, so every account stays signed in at once. Opened by the ↗
// button on an account in the AI Capacity panel or dashboard. Rules and why: accountWebWindowCore.ts.
//
// Like the usage-reset window (usageResetWindow.ts), whose locked-down sessions it shares: a thin strip
// across the top (which account; the vault's "Fill as …" and "Save this login?" links; "Open in my
// browser") and the site below it, sandboxed, no Node, no Evani.App bridge, every permission refused but
// copying text and the microphone on the provider's own site (dictation: accountWebWindowCore.ts accountMicRequest,
// an entry in Settings › Safety › "Things you've allowed"), downloads saved straight into Downloads (accountDownloadsCore.ts), and only the provider's own pages; any other
// site opens in a child window in the same account storage. Nothing here ever opens the normal browser.
//
// Evani.App's own sign-in of the account (Claude Code's, Codex's) runs here too (accountSignInCore.ts): its sign-in
// page loads in this window, so the sign-in uses this account's storage and no other; Claude's code comes straight
// back from the window; closing the window or "Cancel sign-in" ends the sign-in program. Its preload is the Browser tab's (browserGuest.ts), of which only the notice of a login the user
// submits is used, for the vault's save offer. If the site can't load, its pane is hidden and the window's
// own page (the strip's, which spans the window beneath it) shows the reason and Try again below the banner.
// No AI tool can see or drive these windows (they are not Browser tab pages), and nothing here reads the
// page, its cookies or its storage.

import { app, BrowserWindow, nativeTheme, session as sessions, WebContentsView, type WebContents, type WindowOpenHandlerResponse } from 'electron'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { frameNavigationAllowed, GUEST_EVENT } from '../shared/browser'
import { headless, untrustedSenders } from './health'
import { appIcon } from './shortcut'
import { getState } from './store'
import { accountEmail, accountLabel, accountSignIn, startLogin } from './accounts'
import { listProviderAccounts, signInChatGPT } from './providerAccounts'
import { claudeCodeFrom, isClaudeCodePage, oauthState, signInPageAllowed, signInStrip } from './accountSignInCore'
import { NO_ACCOUNT_WINDOW, setSignInPageOpener, type SignInPage, type SignInPageHandle } from './accountSignInRoute'
import { hardenedWebSession, setDownloadSaver, setPagePermissionException, stripWebSession, type PageAsk } from './usageResetWindow'
import { downloadKey, downloadSavePath } from './accountDownloadsCore'
import { keepSignIn, keepSignInPaused, signInHold } from './accountSignInKeep'
import { siteAllowed } from './permissionRegister'
import { parseRegValue } from './mailSavedKeyCore'
import { answerVaultOffer, onBrowserLogin, removeVaultLogin, vaultLogins, vaultOfferFor, vaultPasswordForFill } from './passwordVault'
import { usageResetTestOrigin } from './usageResetWindowCore'
import {
  ACCOUNT_CHILD_PREFERENCES,
  ACCOUNT_SITES,
  ACCOUNT_STRIP_HEIGHT,
  accountChildSite,
  accountChildTitle,
  accountMicRequest,
  accountPopupAction,
  accountStrip,
  accountStripUrl,
  accountWebLinkAction,
  accountWebLooksSignedOut,
  accountWebMayFill,
  accountWebPartition,
  accountWindowTitle,
  emptyAccountWebRecord,
  fillChoices,
  fillScript,
  forgetAccountWeb as forgetCore,
  KEEP_SIGN_IN_EVERY_MS,
  MAX_ACCOUNT_POPUPS,
  noteSaved,
  stripAction,
  WINDOWS_MIC_KEYS,
  windowsBlocksMic,
  type AccountWebRecord,
  type LoadFailure,
  type WebProvider
} from './accountWebWindowCore'

// A test copy may point the windows at a local stand-in (headless only, plain http to this computer).
const TEST_PAGE = process.env.VIBEDECK_ACCOUNT_WEB_URL ?? ''
const TEST_ORIGIN = usageResetTestOrigin(headless, TEST_PAGE)

interface Open {
  accountId: string
  provider: WebProvider
  who: string
  win: BrowserWindow
  strip: WebContents
  page: WebContents
  view: WebContentsView
  signedOut: boolean
  /** The page couldn't load: its pane is hidden and the window's own page says why, with Try again. */
  failure: (LoadFailure & { url: string }) | null
  fills: { id: string; origin: string; username: string }[]
  loadedStrip: string
  /** The page was given the microphone, but Windows' own privacy setting stops desktop apps from using it. */
  micBlocked: boolean
  /** Its sign-in pop-ups open now (child windows in the same account storage, opener kept). */
  popups: Set<BrowserWindow>
  /** Evani.App's own sign-in of this account, running in this window. */
  signIn: SignInRun | null
  /** Why the last sign-in from this window didn't finish (shown in the strip until the next one). */
  signInProblem: string
}

interface SignInRun {
  page: SignInPage
  /** The state its sign-in page carries (Claude's code page must bring it back). */
  state: string | null
  handedOver: boolean
}

const open = new Map<string, Open>()
const vaultKey = (accountId: string) => `account-web:${accountId}`

// ---- Which logins were saved from which account's window (userData/account-web.json; sites and usernames only) ----

const recordFile = () => path.join(app.getPath('userData'), 'account-web.json')
function readRecord(): AccountWebRecord {
  try {
    const r = JSON.parse(fs.readFileSync(recordFile(), 'utf8')) as AccountWebRecord
    return r && typeof r.saved === 'object' ? r : emptyAccountWebRecord()
  } catch {
    return emptyAccountWebRecord()
  }
}
function writeRecord(r: AccountWebRecord): void {
  try {
    fs.writeFileSync(recordFile(), JSON.stringify(r, null, 2))
  } catch {
    // Not remembered: only the "also delete from the vault" choice needs it.
  }
}

// ---- Which account ----

function who(provider: WebProvider, accountId: string): string {
  if (provider === 'claude') return accountEmail(accountId) || accountLabel(accountId)
  return listProviderAccounts().find((a) => a.id === accountId)?.label ?? 'this account'
}

function providerOf(accountId: string): WebProvider | null {
  if (listProviderAccounts().some((a) => a.id === accountId && a.method === 'subscription')) return 'openai'
  if (listProviderAccounts().some((a) => a.id === accountId)) return null // an API key has no website sign-in
  return 'claude'
}

// ---- The strip ----

const themeOf = (): 'dark' | 'light' | 'sticker' => {
  const t = getState().settings?.theme
  return t === 'light' || t === 'sticker' || t === 'dark' ? t : nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

function showStrip(o: Open): void {
  if (o.win.isDestroyed() || o.strip.isDestroyed()) return
  const offer = vaultOfferFor(vaultKey(o.accountId))
  const url = accountStripUrl(
    accountStrip({ provider: o.provider, who: o.who, signedOut: o.signedOut, failure: o.failure, micBlocked: o.micBlocked, fills: o.fills.map((f) => f.username), signIn: signInLine(o), ...(offer ? { offer: { username: offer.username, update: offer.update } } : {}) }),
    themeOf()
  )
  if (o.loadedStrip === url) return
  o.loadedStrip = url
  void o.strip.loadURL(url).catch(() => {})
}

// Evani.App's own sign-in of this account: running here, ended with a problem, or needed (its card's warning).
function signInNeeded(o: Open): boolean {
  try {
    if (o.provider === 'claude') return accountSignIn(o.accountId) !== null
    return listProviderAccounts().find((a) => a.id === o.accountId)?.status === 'signed-out'
  } catch {
    return false
  }
}
function signInLine(o: Open): { text: string; links: { href: string; words: string; strong?: boolean }[]; running: boolean } | null {
  if (o.signIn) {
    const s = signInStrip({ provider: o.provider, who: o.who, needed: false, running: { note: o.signIn.page.note } })
    return s && { ...s, running: true }
  }
  if (o.signInProblem) return { text: o.signInProblem, links: [{ href: 'evani-acct:signin', words: 'Try again', strong: true }], running: false }
  const s = signInStrip({ provider: o.provider, who: o.who, needed: signInNeeded(o) })
  return s && { ...s, running: false }
}

function lookAt(o: Open, url: string): void {
  o.signedOut = accountWebLooksSignedOut(o.provider, url, TEST_ORIGIN)
  if (o.failure) {
    o.failure = null
    o.view.setVisible(true)
  }
  // Logins saved for this exact page's site, offered only on a sign-in page.
  const mine = readRecord().saved[o.accountId] ?? []
  o.fills = o.signedOut ? fillChoices(vaultLogins(), url, mine) : []
  showStrip(o)
}

function act(o: Open, url: string): void {
  const a = stripAction(url)
  if (!a) return
  if (a.kind === 'retry') return retry(o)
  if (a.kind === 'signin') return startSignInHere(o)
  if (a.kind === 'cancel-signin') {
    const run = o.signIn
    if (run) run.page.onClosed()
    return
  }
  if (a.kind === 'fill') {
    const login = o.fills[a.index]
    const here = o.page.getURL()
    // The user's click is the approval for this one fill, on the login's exact site only.
    if (!login || !accountWebMayFill(login.origin, here)) return
    const password = vaultPasswordForFill(login.id)
    if (password === null) return
    void o.page.executeJavaScript(fillScript(login.username, password), true).catch(() => {})
    return
  }
  const saved = answerVaultOffer(vaultKey(o.accountId), a.kind === 'not-now' ? 'notNow' : a.kind)
  if (saved) writeRecord(noteSaved(readRecord(), o.accountId, saved.origin, saved.username))
  showStrip(o)
}

// ---- The microphone ----

// The account windows' one permission beyond copying text: the microphone for the provider's own site (dictation),
// while its entry is in the permission register (Settings › Safety › "Things you've allowed"; revoked there, it is
// refused again). Pages that aren't an account window's (the usage-reset window shares the Claude session) get
// nothing more. WebView2 is told never to keep an answer (rust-shell wv2.rs), so every request is decided here.
function micFor(wc: WebContents, ask: PageAsk): boolean {
  const o = [...open.values()].find((x) => x.page === wc)
  if (!o || o.page.isDestroyed()) return false
  if (!accountMicRequest(o.provider, { permission: ask.permission, mediaTypes: ask.mediaTypes, pageUrl: o.page.getURL(), requestingUrl: ask.requestingUrl, isMainFrame: ask.isMainFrame }, TEST_ORIGIN)) return false
  if (!siteAllowed('site:microphone', o.provider, !ask.check)) return false
  if (!ask.check) checkWindowsMic(o)
  return true
}
setPagePermissionException(micFor)

// ---- Downloads (accountDownloadsCore.ts) ----

// A file the site sends (an invoice PDF from Billing, an export) from the account's page or a pop-up it opened, in
// the account's own storage (so its own sign-in fetched it), is saved straight into Downloads: no Save box, no note,
// both kept on a clash. Every other page in these storages (the usage-reset window, the strip) still saves nothing.
// A test copy (headless only) may name another folder, so a check never writes into the real Downloads.
const TEST_DOWNLOADS = headless ? (process.env.VIBEDECK_ACCOUNT_DOWNLOADS_DIR ?? '') : ''
const downloadsFolder = (): string => (TEST_DOWNLOADS && path.isAbsolute(TEST_DOWNLOADS) ? TEST_DOWNLOADS : app.getPath('downloads'))
/** Files still on their way (two clicks on the same invoice get two names before either is written). */
const onTheWay = new Set<string>()
/** Pop-ups and child windows that have shown a page (one that only brought a download is closed once it is saved). */
const showedPage = new WeakSet<WebContents>()

function accountWindowOf(wc: WebContents): { o: Open; popup: BrowserWindow | null } | null {
  for (const o of open.values()) {
    if (o.win.isDestroyed()) continue
    if (o.page === wc) return { o, popup: null }
    for (const w of o.popups) if (!w.isDestroyed() && w.webContents === wc) return { o, popup: w }
  }
  return null
}

function saveDownload(wc: WebContents, item: Electron.DownloadItem): string | null {
  const at = accountWindowOf(wc)
  if (!at) return null
  const folder = downloadsFolder()
  const to = downloadSavePath(folder, item.getFilename(), (file) => onTheWay.has(downloadKey(file)) || fs.existsSync(file))
  if (!to) return null
  try {
    fs.mkdirSync(folder, { recursive: true })
  } catch {
    return null
  }
  const key = downloadKey(to)
  onTheWay.add(key)
  const { popup } = at
  item.once('done', () => {
    onTheWay.delete(key)
    // A pop-up opened only to bring the file (a "Download PDF" link that opens a new window) has nothing to show.
    if (popup && !popup.isDestroyed() && !showedPage.has(popup.webContents)) popup.close()
  })
  return to
}
setDownloadSaver(saveDownload)

// Windows' own switch (Settings › Privacy & security › Microphone) can still stop every desktop app: then the strip
// says so in one plain line instead of dictation failing with no reason. Read only, never changed.
let micSwitches: { at: number; blocked: Promise<boolean> } | null = null
function readRegValue(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', 'Value'], { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? null : parseRegValue(String(out), 'Value')))
  })
}
function windowsMicBlocked(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  if (micSwitches && Date.now() - micSwitches.at < 30_000) return micSwitches.blocked
  const blocked = Promise.all([readRegValue(WINDOWS_MIC_KEYS.device), readRegValue(WINDOWS_MIC_KEYS.user), readRegValue(WINDOWS_MIC_KEYS.desktopApps)])
    .then(([device, user, desktopApps]) => windowsBlocksMic({ device, user, desktopApps }))
    .catch(() => false)
  micSwitches = { at: Date.now(), blocked }
  return blocked
}
function checkWindowsMic(o: Open): void {
  void windowsMicBlocked().then((blocked) => {
    if (o.micBlocked === blocked) return
    o.micBlocked = blocked
    showStrip(o)
  })
}

// ---- The window ----

function layout(o: Open): void {
  if (o.win.isDestroyed()) return
  const { width, height } = o.win.getContentBounds()
  o.view.setBounds({ x: 0, y: ACCOUNT_STRIP_HEIGHT, width, height: Math.max(0, height - ACCOUNT_STRIP_HEIGHT) })
}

// "Try again": the page that failed (if it is still one of the site's own), else the site's start.
function retry(o: Open): void {
  if (o.page.isDestroyed()) return
  const failed = o.failure?.url ?? ''
  const start = TEST_ORIGIN && TEST_PAGE ? TEST_PAGE : ACCOUNT_SITES[o.provider].start
  const url = failed && accountWebLinkAction(o.provider, failed, TEST_ORIGIN) === 'stay' ? failed : start
  o.failure = null
  o.view.setVisible(true)
  showStrip(o)
  void o.page.loadURL(url).catch(() => {})
}

function wirePage(o: Open): void {
  const wc = o.page
  untrustedSenders.add(wc)
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
  })
  // Another site never opens outside: in a child window in this account's storage (openChild).
  const decide = (url: string): boolean => {
    const action = accountWebLinkAction(o.provider, url, TEST_ORIGIN)
    if (action === 'child') openChild(o, url, siteOf(wc))
    return action === 'stay'
  }
  wc.setWindowOpenHandler((details) => popupFor(o, details.url, siteOf(wc)))
  wc.on('did-create-window', (child) => adoptPopup(o, child, siteOf(wc)))
  wc.on('will-navigate', (event) => {
    if (catchCode(o, event.url, null)) return event.preventDefault()
    if (!decide(event.url)) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (!event.isMainFrame) return
    if (catchCode(o, event.url, null)) return event.preventDefault()
    if (accountWebLinkAction(o.provider, event.url, TEST_ORIGIN) !== 'stay') {
      event.preventDefault()
      decide(event.url)
    }
  })
  // Only this page's own messages (its preload's), never another sender's; only its login notices.
  wc.ipc.on(GUEST_EVENT, (_event, message) => onLogin(o, message))
  wc.on('did-navigate', (_e, url) => {
    // The code page was reached all the same (a move that couldn't be stopped): its code is handed over, and the
    // page leaves it at once.
    if (catchCode(o, url, null)) void wc.loadURL(siteStart(o)).catch(() => {})
    else lookAt(o, url)
  })
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => isMainFrame && lookAt(o, url))
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    // -3: a load replaced by another (not a failure).
    if (isMainFrame && code !== -3) {
      o.failure = { code: Number(code) || 0, description: String(desc ?? ''), url: String(url ?? '') }
      // The site's pane goes, so the window's own page beneath it shows the reason and Try again.
      o.view.setVisible(false)
      showStrip(o)
    }
  })
}

// ---- Sign-in pop-ups (accountWebWindowCore.ts accountPopupAction) ----

// window.open from the page or one of its pop-ups (a pop-up's pop-up too): a real child window in the account's
// storage, window.opener kept, so its answer reaches the page and its sign-in is the account's. That holds for
// any https site (a 2FA or single sign-on page of another company's); nothing goes to the normal browser.
// Anything else (another scheme, a login in the address) is dropped.

/** A pop-up's or child window's options: sandboxed, isolated, no Node, no preload (so no Evani.App bridge or IPC). */
function accountChildOptions(o: Open, url: string, openerSite: string | null): Electron.BrowserWindowConstructorOptions {
  const area = o.win.getBounds()
  const size = { width: 520, height: 720 }
  return {
    ...size,
    x: Math.round(area.x + (area.width - size.width) / 2),
    y: Math.round(area.y + Math.max(0, (area.height - size.height) / 2)),
    minWidth: 380,
    minHeight: 460,
    parent: o.win,
    modal: false,
    show: !headless,
    focusable: !headless,
    skipTaskbar: headless,
    autoHideMenuBar: true,
    minimizable: false,
    fullscreenable: false,
    // Where it is, from its address (accountChildTitle): "Sign in ·" only on the provider's own site; a blank one
    // names the site of the page that opened it.
    title: accountChildTitle(o.provider, o.who, url, TEST_ORIGIN, openerSite),
    backgroundColor: '#ffffff',
    ...(fs.existsSync(appIcon()) ? { icon: appIcon() } : {}),
    // A pop-up's session is its opener's (Electron and the shell both keep it there): the account's own storage.
    webPreferences: { ...ACCOUNT_CHILD_PREFERENCES }
  }
}

function roomForPopup(o: Open): boolean {
  for (const w of o.popups) if (w.isDestroyed()) o.popups.delete(w)
  return !o.win.isDestroyed() && o.popups.size < MAX_ACCOUNT_POPUPS
}

function popupFor(o: Open, url: string, openerSite: string | null): WindowOpenHandlerResponse {
  if (accountPopupAction(o.provider, url, TEST_ORIGIN) !== 'popup' || !roomForPopup(o)) return { action: 'deny' }
  return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: accountChildOptions(o, url, openerSite) }
}

// The site each pop-up or child window was last on (accountChildSite): a blank page keeps the one that can write
// into it (its opener's, or its own last page's), for its title and for the blank windows it opens in turn.
const childSites = new WeakMap<Electron.WebContents, string>()

/** The site a page (the account's page, a pop-up, a child window) shows now, as its blank windows' titles name it. */
function siteOf(wc: Electron.WebContents): string | null {
  let url = ''
  try {
    url = wc.getURL()
  } catch {
    // Gone already: its last known site.
  }
  return accountChildSite(childSites.get(wc), url)
}

// A link from the page to another site: a child window of the account window, in the account's own storage
// (named outright, not left to a default), like a pop-up but with no opener.
function openChild(o: Open, url: string, openerSite: string | null): void {
  if (accountWebLinkAction(o.provider, url, TEST_ORIGIN) === 'drop' || !roomForPopup(o)) return
  const base = accountChildOptions(o, url, openerSite)
  const child = new BrowserWindow({ ...base, webPreferences: { ...base.webPreferences, session: hardenedWebSession(accountWebPartition(o.provider, o.accountId)) } })
  adoptPopup(o, child, openerSite)
  void child.webContents.loadURL(url).catch(() => {})
}

// A pop-up joins its account window: any https page may load in it (it is the account's own storage, and nothing
// is ever sent to the normal browser), other schemes are stopped, no frames of Evani.App's, its own pop-ups the
// same way, its title ours (the page's own refused). Claude's code page, reached here, hands its code to the sign-in
// and the pop-up closes.
function adoptPopup(o: Open, child: BrowserWindow, openerSite: string | null): void {
  o.popups.add(child)
  child.on('closed', () => o.popups.delete(child))
  child.setMenuBarVisibility(false)
  child.on('page-title-updated', (event) => event.preventDefault())
  const wc = child.webContents
  if (openerSite) childSites.set(wc, openerSite)
  // Its title follows the address it shows (accountChildTitle): another site's address is always in it, and a blank
  // page keeps the site that can write into it (accountChildSite: the opener's, then its own last page's).
  const retitle = (url: string) => {
    const site = accountChildSite(childSites.get(wc), url)
    if (site) childSites.set(wc, site)
    if (!child.isDestroyed()) child.setTitle(accountChildTitle(o.provider, o.who, url, TEST_ORIGIN, site))
  }
  untrustedSenders.add(wc)
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
  })
  wc.setWindowOpenHandler((details) => popupFor(o, details.url, siteOf(wc)))
  wc.on('did-create-window', (grandchild) => adoptPopup(o, grandchild, siteOf(wc)))
  wc.on('will-navigate', (event) => {
    if (event.url === 'about:blank') return
    if (catchCode(o, event.url, child)) return event.preventDefault()
    if (accountWebLinkAction(o.provider, event.url, TEST_ORIGIN) === 'drop') event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (!event.isMainFrame) return
    if (catchCode(o, event.url, child)) return event.preventDefault()
    if (accountWebLinkAction(o.provider, event.url, TEST_ORIGIN) === 'drop') event.preventDefault()
  })
  wc.on('did-navigate', (_e, url) => {
    retitle(url)
    void catchCode(o, url, child)
    if (url && url !== 'about:blank') showedPage.add(wc)
  })
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => isMainFrame && retitle(url))
  // Its sign-in is the account's: kept as it closes (the account window's hold keeps the storage open).
  child.on('closed', () => void keepSignIn(accountWebPartition(o.provider, o.accountId)))
}

function wireStrip(o: Open): void {
  const wc = o.strip
  untrustedSenders.add(wc)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event) => {
    event.preventDefault()
    act(o, event.url)
  })
  wc.on('page-title-updated', (event) => event.preventDefault())
}

const siteStart = (o: { provider: WebProvider }) => (TEST_ORIGIN && TEST_PAGE ? TEST_PAGE : ACCOUNT_SITES[o.provider].start)

/** Opens (or brings forward) the account's own provider website, signed in as that account once it has been. */
export function openAccountWeb(accountId: string): void {
  windowFor(String(accountId ?? ''))
}

// The account's window, opened (at `first`, else the site's start) or brought forward; null in a headless run
// with no local stand-in.
function windowFor(id: string, first?: string): Open | null {
  const provider = providerOf(id)
  if (!id || !provider) throw new Error('That account has no website to sign in to (an API key, or it was removed).')
  if (headless && !TEST_ORIGIN) return null // a test copy only ever shows a local stand-in
  const start = first ?? siteStart({ provider })
  const have = open.get(id)
  if (have && !have.win.isDestroyed()) {
    have.who = who(provider, id)
    have.win.setTitle(accountWindowTitle(provider, have.who))
    if (!headless) {
      if (have.win.isMinimized()) have.win.restore()
      have.win.focus()
    }
    showStrip(have)
    return have
  }
  const name = who(provider, id)
  const win = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 560,
    minHeight: 420,
    show: false,
    title: accountWindowTitle(provider, name),
    autoHideMenuBar: true,
    backgroundColor: themeOf() === 'dark' ? '#0a0a0a' : '#ffffff',
    ...(fs.existsSync(appIcon()) ? { icon: appIcon() } : {}),
    webPreferences: { session: stripWebSession(), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, spellcheck: false, backgroundThrottling: !headless }
  })
  win.setMenuBarVisibility(false)
  const view = new WebContentsView({
    webPreferences: {
      session: hardenedWebSession(accountWebPartition(provider, id)),
      // The Browser tab's page preload (browserGuest.ts): exposes nothing to the page; only its login notice
      // (a login the user submits, for the vault's save offer) is listened to here. Never fills, never keeps.
      preload: path.join(__dirname, '../preload/browserGuest.js'),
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
  const o: Open = { accountId: id, provider, who: name, win, strip: win.webContents, page: view.webContents, view, signedOut: true, failure: null, fills: [], loadedStrip: '', micBlocked: false, popups: new Set(), signIn: null, signInProblem: '' }
  open.set(id, o)
  wireStrip(o)
  wirePage(o)
  win.on('resize', () => layout(o))
  // Its sign-in is kept while it is open (so a crash or an update loses at most a few minutes of it), when it
  // closes (before its last page goes, which stops its storage) and when Evani.App quits: accountKeptCookies.
  // A sign-in ends in a page change, so it is also kept a few seconds after each one.
  const partition = accountWebPartition(provider, id)
  const hold = signInHold(partition, hardenedWebSession(partition))
  const keeper = setInterval(() => void keepSignIn(partition), KEEP_SIGN_IN_EVERY_MS)
  keeper.unref?.()
  let soon: ReturnType<typeof setTimeout> | null = null
  const keepSoon = () => {
    if (soon) clearTimeout(soon)
    soon = setTimeout(() => {
      soon = null
      void keepSignIn(partition)
    }, 3000)
  }
  view.webContents.on('did-navigate', keepSoon)
  view.webContents.on('did-navigate-in-page', keepSoon)
  win.on('closed', () => {
    clearInterval(keeper)
    if (soon) clearTimeout(soon)
    if (open.get(id) === o) open.delete(id)
    for (const p of o.popups) if (!p.isDestroyed()) p.close()
    // Closing the window ends a sign-in still running in it (its program too: no sign-in left waiting).
    const run = o.signIn
    o.signIn = null
    if (run) run.page.onClosed()
    hold.release()
    if (!view.webContents.isDestroyed()) view.webContents.close()
  })
  layout(o)
  lookAt(o, start)
  void view.webContents.loadURL(start).catch(() => {})
  if (!headless) win.show()
  return o
}

// ---- Evani.App's own sign-in of the account, in this window (accountSignInCore.ts) ----

// Claude's code page, reached in the window or one of its pop-ups: never shown. For the sign-in running here, its
// code (checked against the sign-in's own state) goes straight to Claude Code; a pop-up that reached it closes.
// Nothing is logged or kept.
function catchCode(o: Open, url: string, popup: BrowserWindow | null): boolean {
  if (!isClaudeCodePage(url, TEST_ORIGIN)) return false
  const run = o.signIn
  if (run && !run.handedOver && run.page.onCode) {
    const code = claudeCodeFrom(url, run.state, TEST_ORIGIN)
    if (code) {
      run.handedOver = true
      try {
        run.page.onCode(code)
      } catch {
        // The sign-in ended meanwhile: its own end() says so.
      }
    }
  }
  if (popup && !popup.isDestroyed()) setImmediate(() => !popup.isDestroyed() && popup.close())
  return true
}

// The sign-in page of Claude Code or Codex, for this account only, in its own window.
function beginSignIn(page: SignInPage): SignInPageHandle {
  const id = String(page.accountId ?? '')
  if (providerOf(id) !== page.provider) throw new Error(NO_ACCOUNT_WINDOW)
  // Only the provider's own sign-in page loads (nothing a program prints is trusted beyond that).
  if (!signInPageAllowed(page.provider, page.url, TEST_ORIGIN)) throw new Error(NO_ACCOUNT_WINDOW)
  const have = open.get(id)
  const fresh = !have || have.win.isDestroyed()
  const o = windowFor(id, page.url)
  if (!o || o.win.isDestroyed()) throw new Error(NO_ACCOUNT_WINDOW)
  const run: SignInRun = { page, state: oauthState(page.url), handedOver: false }
  // A sign-in that was running here before is replaced (its program was ended by the one that started this).
  o.signIn = run
  o.signInProblem = ''
  if (!fresh) {
    o.failure = null
    o.view.setVisible(true)
    void o.page.loadURL(page.url).catch(() => {})
  }
  showStrip(o)
  return {
    end: (signedIn: boolean, problem?: string) => {
      if (o.signIn !== run) return
      o.signIn = null
      o.signInProblem = signedIn ? '' : String(problem ?? '')
      if (o.win.isDestroyed()) return
      // Signed in: back to the site, as this account.
      if (signedIn && !o.page.isDestroyed()) void o.page.loadURL(siteStart(o)).catch(() => {})
      showStrip(o)
    }
  }
}
setSignInPageOpener(beginSignIn)

// "Sign in again" in the window's strip: the same sign-in as the account card's, which comes back here.
function startSignInHere(o: Open): void {
  o.signInProblem = ''
  try {
    if (o.provider === 'claude') startLogin(o.accountId)
    else signInChatGPT(undefined, o.accountId)
  } catch (e) {
    o.signInProblem = e instanceof Error ? e.message : String(e)
  }
  showStrip(o)
}

/** "Sign out and forget": that account's window storage only; its vault logins too only when asked. */
export async function forgetAccountWeb(accountId: string, alsoVault: boolean): Promise<void> {
  const id = String(accountId ?? '')
  const provider = providerOf(id)
  if (!id || !provider) return
  const next = await forgetCore(
    {
      clearPartition: async (partition) => {
        // Nothing is kept while it is cleared (the window closing would otherwise keep its sign-in again).
        await keepSignInPaused(partition, async () => {
          try {
            await sessions.fromPartition(partition).clearStorageData()
          } catch {
            // Nothing to clear.
          }
        })
      },
      closeWindow: (accountId) => {
        const o = open.get(accountId)
        if (o && !o.win.isDestroyed()) o.win.close()
      },
      vaultEntries: vaultLogins,
      removeVaultEntry: removeVaultLogin
    },
    readRecord(),
    provider,
    id,
    alsoVault === true
  )
  writeRecord(next)
}

// A login submitted on an account window's page: the vault may offer to save it, in that window's strip.
function onLogin(o: Open, message: unknown): void {
  const sender = o.page
  const m = message as { type?: unknown; username?: unknown; password?: unknown } | null
  if (sender.isDestroyed() || !m || m.type !== 'login' || typeof m.username !== 'string' || typeof m.password !== 'string') return
  const url = sender.getURL()
  if (accountWebLinkAction(o.provider, url, TEST_ORIGIN) !== 'stay') return
  onBrowserLogin(vaultKey(o.accountId), new URL(url).origin, m.username.slice(0, 500), m.password.slice(0, 1000))
  showStrip(o)
}

// Quitting (Restart & update among them): every open account window's sign-in is kept as the app goes (never
// holding the quit up; the window's own keeping every few minutes is the backstop).
app.on('before-quit', () => {
  for (const o of open.values()) void keepSignIn(accountWebPartition(o.provider, o.accountId))
})

export function registerAccountWeb(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('accounts:openWeb', (id: string) => openAccountWeb(String(id)))
  handle('accounts:forgetWeb', (id: string, alsoVault?: boolean) => forgetAccountWeb(String(id), alsoVault === true))
}
