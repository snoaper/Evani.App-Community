// The two device frames of an App Studio review (before and after): each is a
// web page in a view of its own (a WebContentsView) drawn over its frame in
// the window, like the Browser tab's page. A view, not an iframe, because a
// live site usually refuses to be framed (X-Frame-Options), and so both sides
// behave the same: the same zoom, the same synced navigation, the same
// screenshots.
//
// Isolation (the pages are the app being reviewed, or a live site):
//   - Their own persistent sessions, one per project and side
//     (persist:vibedeck-studio-<project>-before / -after, studioPartition()):
//     nothing shared with Evani.App's window, the Browser tab or another
//     project's previews. Persistent, so signing in to the live app once is
//     remembered. Only the demo setup's own cookies and storage are ever put
//     in; none of the user's real cookies or tokens are copied.
//   - contextIsolation, sandbox, no Node, no preload (nothing of Evani.App's
//     reaches the page), webSecurity on, no <webview>.
//   - Every permission is refused except writing to the clipboard; device
//     pickers pick nothing; downloads are cancelled; file:// and Evani.App's
//     asset scheme get a 403; only http(s) pages; new windows open in place.
//   - Evani.App's own IPC channels refuse these pages (health.ts untrustedSenders).
//
// The window says where each frame is (CSS pixels), the device's size and the
// scale; the page is drawn at that size with the page zoomed to the scale, so
// the app sees the device's real width. Hidden (null) whenever the frame is
// covered, another tab is showing, or a dialog is open.
//
// For an app with a preview settings file (src/shared/previewManifest.ts) the
// window also sends how to get the frame ready: the demo setup (cookies into
// this side's session, storage by a DevTools-protocol script that runs before
// the page's own) and the screen to check for. The frame stays hidden while
// that runs (the window shows the steps) and if it doesn't get there (the
// window shows why, with Retry and "Show the page anyway").

import { session as sessions, type BrowserWindow, type Session, type WebContents, WebContentsView } from 'electron'
import { allowPermission, blockedReason, frameNavigationAllowed, loadErrorText, type PageBox } from '../shared/browser'
import { ASSET_SCHEME } from '../shared/viewer'
import { cleanUrl, type PaneSide, type PaneState } from '../shared/appStudioApps'
import { cleanPanePrep, studioPartition, type PanePrep } from '../shared/previewManifest'
import { runPanePrep } from './appStudioPrepCore'
import { parseBounds, toViewBounds } from './browserCore'
import { headless, registeredChannels, untrustedSenders } from './health'
import { audible, syncAudio } from '../shared/hiddenAudio'
import { attachSafely } from './pageGuardCore'

export type { PaneSide, PaneState }

interface PaneInput {
  url: string | null
  reload?: number
  rect: unknown
  scale: number
  device: { width: number; height: number; kind: 'phone' | 'tablet' }
  prep?: unknown // PanePrep: get it ready first (signed in, on the chosen screen)
}

interface Pane {
  projectId: string
  side: PaneSide
  view: WebContentsView
  base: string | null // the address it was asked to show
  reload: number
  kind: 'phone' | 'tablet'
  zoom: number
  state: PaneState
  rect: PageBox | null // where the window last wanted it
  prep: PanePrep | null
  prepKey: string
  gen: number // bumped per preparation: an older one stops
  initScript?: string // the setup script's id (DevTools protocol)
}

const MAX_CAPTURE_SIDE = 1600
const SHOT_WIDTH = 360
const panes = new Map<string, Pane>()
const syncing = new Set<string>() // projects with "same page in both" on
const sessionsMade = new Map<string, Session>() // per project and side
let win: BrowserWindow | null = null

const keyOf = (projectId: string, side: PaneSide) => `${projectId}:${side}`
const other = (side: PaneSide): PaneSide => (side === 'before' ? 'after' : 'before')

// The pages App Studio's phone and tablet frames show (processJob.ts keeps their dev servers).
export function paneUrls(): string[] {
  return [...panes.values()].map((p) => p.state.url || p.base).filter((u): u is string => !!u)
}

export function setPanesUi(window: BrowserWindow): void {
  win = window
  // Minimised or hidden: the frames go quiet; back up: heard again while they show.
  const resync = () => {
    if (win === window) for (const p of panes.values()) if (!p.view.webContents.isDestroyed()) syncPaneAudio(p)
  }
  window.on('minimize', resync)
  window.on('restore', resync)
  window.on('show', resync)
  window.on('hide', resync)
  window.on('closed', () => {
    if (win === window) win = null
    for (const p of panes.values()) if (!p.view.webContents.isDestroyed()) p.view.webContents.close()
    panes.clear()
  })
}

function emit(p: Pane): void {
  if (win && !win.isDestroyed()) win.webContents.send('studio:pane', p.projectId, p.side, { ...p.state })
}

function update(p: Pane, change: Partial<PaneState>): void {
  const wc = p.view.webContents as WebContents | undefined // gone once its view is closed
  p.state = { ...p.state, ...change }
  if (wc && !wc.isDestroyed()) {
    p.state.canGoBack = wc.navigationHistory.canGoBack()
    p.state.canGoForward = wc.navigationHistory.canGoForward()
  }
  emit(p)
}

// ---- Sessions ----

function sessionFor(projectId: string, side: PaneSide): Session {
  const partition = studioPartition(projectId, side)
  const made = sessionsMade.get(partition)
  if (made) return made
  const ses = sessions.fromPartition(partition)
  ses.setSpellCheckerEnabled(false)
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowPermission(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => allowPermission(permission))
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
  ses.on('will-download', (event) => event.preventDefault())
  const refuse = () => new Response('Not available in App Studio previews', { status: 403, headers: { 'content-type': 'text/plain' } })
  ses.protocol.handle('file', refuse)
  ses.protocol.handle(ASSET_SCHEME, refuse)
  sessionsMade.set(partition, ses)
  return ses
}

// A phone or tablet browser (some apps change layout by user agent, not just width).
export function previewUserAgent(kind: 'phone' | 'tablet', chrome = process.versions.chrome ?? '140.0.0.0'): string {
  const major = chrome.split('.')[0]
  return kind === 'tablet'
    ? `Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
    : `Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`
}

// ---- The views ----

function ensure(projectId: string, side: PaneSide): Pane {
  const key = keyOf(projectId, side)
  const known = panes.get(key)
  if (known && !known.view.webContents.isDestroyed()) return known
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  const view = new WebContentsView({
    webPreferences: {
      session: sessionFor(projectId, side),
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
  view.setBackgroundColor('#ffffff')
  view.setVisible(false)
  syncAudio(view.webContents, false) // silent until its frame shows (place)
  win.contentView.addChildView(view)
  const pane: Pane = {
    projectId,
    side,
    view,
    base: null,
    reload: 0,
    kind: 'phone',
    zoom: 1,
    state: { url: '', title: '', loading: false, canGoBack: false, canGoForward: false },
    rect: null,
    prep: null,
    prepKey: '',
    gen: 0
  }
  panes.set(key, pane)
  wire(pane)
  return pane
}

function wire(p: Pane): void {
  const wc = p.view.webContents
  untrustedSenders.add(wc)
  for (const channel of registeredChannels) {
    wc.ipc.handle(channel, () => {
      throw new Error('Not available to web pages')
    })
  }
  wc.setWindowOpenHandler(({ url }) => {
    if (!blockedReason(url)) void wc.loadURL(url).catch(() => {})
    return { action: 'deny' }
  })
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.on('will-navigate', (event) => {
    const reason = blockedReason(event.url)
    if (reason) {
      event.preventDefault()
      update(p, { error: reason })
    }
  })
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    const allowed = event.isMainFrame ? !blockedReason(event.url) : frameNavigationAllowed(event.url)
    if (!allowed) event.preventDefault()
  })
  wc.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
  const applyZoom = () => {
    if (!wc.isDestroyed() && Math.abs(wc.getZoomFactor() - p.zoom) > 0.001) wc.setZoomFactor(p.zoom)
  }
  wc.on('did-start-loading', () => update(p, { loading: true }))
  wc.on('did-stop-loading', () => update(p, { loading: false }))
  wc.on('dom-ready', applyZoom)
  wc.on('did-finish-load', applyZoom)
  wc.on('did-navigate', (_event, url) => {
    applyZoom()
    update(p, { url, title: wc.getTitle(), error: undefined })
    follow(p, url, false)
  })
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame) return
    update(p, { url, title: wc.getTitle() })
    follow(p, url, true)
  })
  wc.on('page-title-updated', (_event, title) => update(p, { title }))
  wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return
    const error = loadErrorText(code, description)
    if (error) update(p, { url: url || p.state.url, error, loading: false })
  })
  wc.on('render-process-gone', () => update(p, { loading: false, error: 'The page stopped working. Reload to try again.' }))
}

// "Same page in both": the other side goes to the same path (best effort).
function follow(p: Pane, url: string, inPage: boolean): void {
  if (!syncing.has(p.projectId) || !p.base) return
  const q = panes.get(keyOf(p.projectId, other(p.side)))
  if (!q || !q.base || q.view.webContents.isDestroyed()) return
  if (p.state.prep?.phase === 'running' || q.state.prep?.phase === 'running') return // getting ready: each opens its own screen
  let from: URL
  let mine: URL
  let theirs: URL
  try {
    from = new URL(url)
    mine = new URL(p.base)
    theirs = new URL(q.state.url || q.base)
  } catch {
    return
  }
  if (from.origin !== mine.origin) return // e.g. a sign-in page on another site
  const route = `${from.pathname}${from.search}${from.hash}`
  if (`${theirs.pathname}${theirs.search}${theirs.hash}` === route) return
  const target = `${new URL(q.base).origin}${route}`
  if (inPage && theirs.origin === new URL(q.base).origin) {
    const js = `(() => { const r = ${JSON.stringify(route)}; if (location.pathname + location.search + location.hash !== r) { history.pushState(history.state, '', r); dispatchEvent(new PopStateEvent('popstate', { state: history.state })) } })()`
    q.view.webContents.executeJavaScript(js, true).catch(() => void q.view.webContents.loadURL(target).catch(() => {}))
  } else void q.view.webContents.loadURL(target).catch(() => {})
}

function place(p: Pane, rect: PageBox | null): void {
  if (!win || win.isDestroyed()) return
  p.rect = rect
  const bounds = rect && toViewBounds(rect, win.webContents.getZoomFactor())
  // While it's getting ready (or it didn't get there), the window shows the steps or the reason instead.
  const waiting = !!p.prep && !!p.state.prep && p.state.prep.phase !== 'ready' && !p.state.prep.shown
  // Sized even while it waits (hidden), so a picture of where it ended up can be taken.
  if (bounds && p.base) p.view.setBounds(bounds)
  p.view.setVisible(!!bounds && !!p.base && !waiting)
  syncPaneAudio(p)
}

// A frame is heard only while it's showing and the window is up: never while it
// gets ready out of sight, sits behind another tab, or in a test instance (shared/hiddenAudio.ts).
function syncPaneAudio(p: Pane): void {
  syncAudio(p.view.webContents, audible({ shown: p.view.getVisible(), window: win, headless }))
}

// ---- Requests from the window ----

export function setPane(projectId: string, side: PaneSide, input: PaneInput): PaneState | null {
  if (side !== 'before' && side !== 'after') throw new Error('Unknown side.')
  const url = input?.url ? cleanUrl(String(input.url)) : null
  const existing = panes.get(keyOf(projectId, side))
  if (!url) {
    if (existing) {
      existing.view.setVisible(false)
      syncPaneAudio(existing)
      existing.base = null
    }
    return null
  }
  const p = ensure(projectId, side)
  const wc = p.view.webContents
  const kind = input.device?.kind === 'tablet' ? 'tablet' : 'phone'
  const scale = Number.isFinite(input.scale) ? Math.min(2, Math.max(0.25, input.scale)) : 1
  const winZoom = win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1
  p.zoom = Math.min(5, Math.max(0.25, scale * winZoom))
  const reload = Number(input.reload) || 0
  const prep = cleanPanePrep(input.prep)
  const prepKey = prep ? JSON.stringify(prep) : ''
  if (p.base !== url || p.reload !== reload || p.kind !== kind || p.prepKey !== prepKey) {
    const fresh = p.base !== url || p.kind !== kind || p.prepKey !== prepKey
    p.base = url
    p.reload = reload
    p.kind = kind
    p.prep = prep
    p.prepKey = prepKey
    wc.setUserAgent(previewUserAgent(kind))
    if (prep) void prepare(p)
    else {
      p.gen++
      void dropInitScript(p)
      update(p, { url, error: undefined, loading: true, prep: undefined })
      if (fresh || !p.state.url) void wc.loadURL(url).catch(() => {})
      else wc.reload()
    }
  }
  if (Math.abs(wc.getZoomFactor() - p.zoom) > 0.001) wc.setZoomFactor(p.zoom)
  place(p, parseBounds(input.rect))
  return { ...p.state }
}

export function paneGo(projectId: string, side: PaneSide, action: string): void {
  const p = panes.get(keyOf(projectId, side))
  const wc = p?.view.webContents
  if (!p || !wc || wc.isDestroyed()) return
  if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  else if (action === 'reload') wc.reload()
  else if (action === 'home' && p.base) void wc.loadURL(p.base).catch(() => {})
  else if (action === 'retry' && p.prep && p.base) void prepare(p)
  else if (action === 'reveal' && p.state.prep) {
    update(p, { prep: { ...p.state.prep, shown: true } })
    place(p, p.rect)
  }
}

// ---- Getting it ready (appStudioPrepCore.ts): the demo setup, the screen, the check ----

async function dropInitScript(p: Pane): Promise<void> {
  const wc = p.view.webContents
  const id = p.initScript
  p.initScript = undefined
  if (!id || wc.isDestroyed() || !wc.debugger.isAttached()) return
  await cdp(wc, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: id }).catch(() => {})
}

// A DevTools-protocol call that gives up (rejects) instead of waiting forever: a frame with no page yet never answers.
function cdp(wc: WebContents, method: string, params?: object): Promise<unknown> {
  return Promise.race([wc.debugger.sendCommand(method, params), new Promise<never>((_, no) => setTimeout(() => no(new Error(`${method} timed out`)), 5000))])
}

async function addInitScript(p: Pane, source: string): Promise<boolean> {
  const wc = p.view.webContents
  try {
    // Never on a page that's gone: a late attach can end the main process (pageGuardCore.ts).
    if (!wc || !attachSafely(wc)) return false
    // A view that has never shown a page has nothing for the protocol to talk to: give it an empty one first.
    if (!wc.getURL()) await wc.loadURL('about:blank').catch(() => {})
    await dropInitScript(p)
    await cdp(wc, 'Page.enable')
    const r = (await cdp(wc, 'Page.addScriptToEvaluateOnNewDocument', { source })) as { identifier?: string }
    p.initScript = r?.identifier
    return !!r?.identifier
  } catch {
    return false
  }
}

function loadFor(wc: WebContents, url: string): Promise<{ error?: string }> {
  return wc.loadURL(url).then(
    () => ({}),
    (e: { errno?: number; code?: string; message?: string }) => {
      const text = typeof e?.errno === 'number' ? loadErrorText(e.errno, e.code ?? '') : (e?.message ?? 'it didn’t load')
      return text ? { error: text } : {} // null: it moved on to another page itself
    }
  )
}

// A small picture of where a frame ended up (JPEG, base64), so the window can show it; '' when there's none.
async function failureShot(p: Pane): Promise<string> {
  const wc = p.view.webContents
  const bounds = p.view.getBounds()
  if (wc.isDestroyed() || bounds.width < 2 || bounds.height < 2) return ''
  // A hidden view has no picture to give, so for a moment it's shown far outside the window (never drawn on screen).
  p.view.setBounds({ ...bounds, x: -20000 - bounds.width, y: 0 })
  p.view.setVisible(true)
  try {
    for (let i = 0; i < 5; i++) {
      try {
        let image = await wc.capturePage()
        if (!image.isEmpty()) {
          const size = image.getSize()
          if (size.width > SHOT_WIDTH) image = image.resize({ width: SHOT_WIDTH, height: Math.round((size.height * SHOT_WIDTH) / size.width), quality: 'good' })
          return image.toJPEG(70).toString('base64')
        }
      } catch {
        // not drawn yet: look again in a moment
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return ''
  } finally {
    if (!wc.isDestroyed()) {
      p.view.setVisible(false)
      p.view.setBounds(bounds)
    }
  }
}

async function prepare(p: Pane): Promise<void> {
  const prep = p.prep
  const url = p.base
  const wc = p.view.webContents
  if (!prep || !url || wc.isDestroyed()) return
  const gen = ++p.gen
  const mine = () => p.gen === gen && !wc.isDestroyed()
  const step = (label: string) => {
    if (!mine()) return
    update(p, { prep: { phase: 'running', step: label, screen: prep.screen } })
    place(p, p.rect)
  }
  step(prep.setupLabel && prep.local ? prep.setupLabel : `Opening ${prep.screen}`)
  update(p, { url, error: undefined })
  if (!Object.keys(prep.storage).length && !Object.keys(prep.sessionStorage).length) await dropInitScript(p)
  const result = await runPanePrep(prep, url, `${Date.now()}-${gen}`, {
    step,
    setCookies: async (origin, cookies) => {
      for (const c of cookies) await wc.session.cookies.set({ url: origin, name: c.name, value: c.value, path: c.path ?? '/' }).catch(() => {})
    },
    addInitScript: (source) => addInitScript(p, source),
    runInPage: (source) => wc.executeJavaScript(source, true),
    load: (target) => loadFor(wc, target),
    probe: (source) => (mine() ? wc.executeJavaScript(source, true) : Promise.resolve(null)),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    cancelled: () => !mine()
  }).catch((e) => ({ ok: false as const, error: (e as Error).message || 'Something went wrong while getting it ready.', kind: 'load' as const }))
  if (!mine() || (!result.ok && result.kind === 'cancelled')) return
  const shot = result.ok ? '' : await failureShot(p)
  if (!mine()) return
  update(p, { prep: result.ok ? { phase: 'ready', step: '', screen: prep.screen } : { phase: 'failed', step: '', screen: prep.screen, error: result.error, ...(shot ? { shot } : {}) } })
  place(p, p.rect)
}

// A picture of what the frame shows now (PNG, base64), or '' when there's none.
export async function paneCapture(projectId: string, side: PaneSide): Promise<string> {
  const p = panes.get(keyOf(projectId, side))
  const wc = p?.view.webContents
  if (!p || !wc || wc.isDestroyed() || !p.base) return ''
  let image = await wc.capturePage()
  if (image.isEmpty()) return ''
  const size = image.getSize()
  if (Math.max(size.width, size.height) > MAX_CAPTURE_SIDE) {
    const k = MAX_CAPTURE_SIDE / Math.max(size.width, size.height)
    image = image.resize({ width: Math.round(size.width * k), height: Math.round(size.height * k), quality: 'best' })
  }
  return image.toPNG().toString('base64')
}

export function setPaneSync(projectId: string, on: boolean): void {
  if (on) syncing.add(projectId)
  else syncing.delete(projectId)
}

// The window is about to reload (a window update, liveUpdate.ts): hide the
// frames until the reloaded window places them again.
export function hideForReload(): void {
  for (const p of panes.values()) {
    if (p.view.webContents.isDestroyed()) continue
    p.view.setVisible(false)
    syncPaneAudio(p)
  }
}

export function closePanes(projectId: string): void {
  for (const side of ['before', 'after'] as PaneSide[]) {
    const key = keyOf(projectId, side)
    const p = panes.get(key)
    if (!p) continue
    panes.delete(key)
    try {
      win?.contentView.removeChildView(p.view)
    } catch {
      // the window is gone
    }
    if (!p.view.webContents.isDestroyed()) p.view.webContents.close()
  }
  syncing.delete(projectId)
}

export function paneState(projectId: string, side: PaneSide): PaneState | null {
  const p = panes.get(keyOf(projectId, side))
  return p ? { ...p.state } : null
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerPanes(handle: Handle): void {
  handle('studio:paneSet', (projectId: string, side: PaneSide, input: PaneInput) => setPane(String(projectId), side, input))
  handle('studio:paneGo', (projectId: string, side: PaneSide, action: string) => paneGo(String(projectId), side, String(action)))
  handle('studio:paneCapture', (projectId: string, side: PaneSide) => paneCapture(String(projectId), side))
  handle('studio:paneSync', (projectId: string, on: boolean) => setPaneSync(String(projectId), !!on))
  handle('studio:paneClose', (projectId: string) => closePanes(String(projectId)))
}
