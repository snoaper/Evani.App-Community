// The Browser tab's pages: each project's own page (a WebContentsView, with its
// own address, history and marks), its locked-down session, mark-up, screen
// sizes, screenshots and downloads. The same code runs in one of two places
// (browser.ts picks): in the browser host, a separate Electron process with
// its own GPU process (browserHost.ts; the default, so a heavy page can't
// freeze Evani.App), or inside Evani.App itself, drawn in its window.
//
// Nothing here knows which: where the views are drawn and where events go is
// the PageSurface it's given. No imports of Evani.App's own state (store, chat,
// queue, health), so the host can load it.
//
// Isolation. Web pages here are untrusted, so:
//   - Their own persistent session (the Browser tab's, shared by the projects'
//     pages like a browser's tabs): no cookies, storage or cache shared with
//     Evani.App's window.
//   - contextIsolation, sandbox, no Node, webSecurity on, no <webview>, no
//     insecure content. Its preload (browserGuest.ts) is not Evani.App's
//     window.api and exposes nothing to the page.
//   - Every permission is refused (camera, microphone, location,
//     notifications, devices, screen capture...) except writing to the
//     clipboard, locking the mouse pointer and full screen (shared/browser.ts
//     allowPermission); device pickers always pick nothing.
//   - Full screen (a game, a video) fills Evani.App's window until Esc or the
//     page leaves it.
//   - Only http(s) and about:blank pages. file://, javascript:, data:, the
//     engine's own pages and Evani.App's vibedeck-asset:// are refused for the
//     page and its redirects; file:// and vibedeck-asset:// requests of any
//     kind get a 403 from this session.
//   - New windows (window.open, target=_blank) open as a new tab of the same
//     project (browser.ts), a page like any other here: same session, same rules.
//   - Downloads go to your Downloads folder, with a notice in the tab.
//   - The page script's only channel is the mark-up messages, from the main
//     frame, checked with zod (browserCore.ts). Inside Evani.App, Evani.App's
//     own IPC channels also refuse these pages (surface.guard); in the host
//     there are none to refuse.
//
// Marks: the window says which mode is on and which marks a project's page
// has; the page script reports new marks. While a page has marks, it is
// stopped from going somewhere else and the window asks first. A screenshot
// hides the overlay, reports each mark's position and captures the page.

import { app, nativeImage, screen, WebContentsView, type BaseWindow, type NativeImage, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  EMPTY_PAGE,
  GUEST_COMMAND,
  GUEST_EVENT,
  allowPermission,
  blockedReason,
  browserUserAgent,
  frameNavigationAllowed,
  isFavicon,
  loadErrorText,
  permissionNotice,
  securityOf,
  type BrowserCapture,
  type BrowserKeyAction,
  type BrowserPageState,
  type BrowserStateMessage,
  type BrowserUiEvent,
  type BrowserUiMessage,
  type CaptureGeometry,
  type GuestCommand,
  type MarkupMode,
  type MonitorStatus
} from '../shared/browser'
import { FIT_VIEWPORT, deviceUserAgent, emulatedScreen, parseViewport, type BrowserViewport } from '../shared/browserViewport'
import { ASSET_SCHEME } from '../shared/viewer'
import { LOCK_REFUSED_NOTICE, lockRequestAllowed, type LockReleaseWhy } from '../shared/realInput'
import { audible, syncAudio, type AudioWindow } from '../shared/hiddenAudio'
import { downloadName, parseGuestEvent, parseIds, parseMode } from './browserCore'
import { originOf } from '../shared/passwords'
import { startMonitor, type Monitor } from './monitor'
import { AGENT_INPUT_MS, createAgentPage, type AgentPage, type AgentResult } from './browserAgent'
import { parseAgentOp } from './browserAgentCore'
import { HELPER_HOLD_MS, keepRunningWanted } from './browserKeepRunningCore'
import { attachSafely, hasPageProcess, pageUsable } from './pageGuardCore'

const MAX_CAPTURE_SIDE = 1600 // the screenshot is shrunk to this before the window draws on it
const EMULATION_TRIES = 10 // looks for a loaded page's process id before a screen size waits for its next page (applyEmulation)
const EMULATION_RETRY_MS = 300

// Where the pages are drawn and where what they do is reported.
export interface PageSurface {
  window(): BaseWindow | null // the window a new page is added to (and where a page no window shows waits)
  session(): Session // the Browser tab's session (created once)
  preload: string // the page script's preload (browserGuest.js), next to the entry's own folder
  headless: boolean // test instances: hidden pages still draw (so they can be captured)
  state(message: BrowserStateMessage): void
  ui(message: BrowserUiMessage): void
  // Move the keyboard to Evani.App's window (your note, the address bar): the window the page is drawn in
  // (the main window, or a pop-out showing the Browser tab: browserWindowsCore.ts).
  focusWindow(host?: BaseWindow | null): void
  fullscreen(projectId: string, on: boolean): void // the page entered or left full screen
  downloaded(file: string): void // a finished download (only these can be shown in Explorer)
  guard?(wc: WebContents): void // inside Evani.App: refuse its own IPC channels to the page
  // The browser host: a page going full screen never resizes this window
  // (Evani.App's window goes full screen instead and this one follows it).
  fixedWindow?: boolean
  // Inside Evani.App: its window. A page is only heard while it's shown and this
  // window is up, not minimised or hidden (shared/hiddenAudio.ts). The host
  // needs none: Evani.App hides its pages whenever its own window is down.
  audioWindow?(host?: BaseWindow | null): AudioWindow | null
}

// One page: a tab of a project's Browser tab. projectId here is the page key
// ("<projectId>~<tabId>", src/shared/browserTabs.ts); nothing in this file looks inside it.
interface Tab {
  projectId: string
  view: WebContentsView
  // The view's page, kept from the start: view.webContents reads undefined once the page is destroyed.
  wc: WebContents
  // The window its view is in now: where it was made, or the window showing it (place moves it there).
  host: BaseWindow | null
  // Being closed or ended (retire): from then on nothing here calls into it again (see retire).
  going: boolean
  page: BrowserPageState
  mode: MarkupMode
  markIds: string[]
  noticed: Set<string> // permission notices already shown for this page
  fullscreen: boolean // the page is full screen: it fills the window
  emulation: { scale: number; agent: 'desktop' | 'phone' | 'tablet' } | null // a device or custom size (see applyEmulation)
  // The screen size waits for the page's process (none yet, or it crashed): applied once a page arrives.
  emulationWaiting: boolean
  monitor: Monitor | null // Monitor is watching this page (monitor.ts)
  locked: boolean // the page holds the mouse (pointer lock): browserLockGuard.ts reports it
  agent?: AgentPage // the browser_* tools' hands on this page (browserAgent.ts), once a helper used them
  agentInputAt?: number // when a helper's synthetic click or key last reached the page
  // A helper uses this page: while it's hidden it keeps running (parked, never shown) until then
  // (browserKeepRunningCore.ts). 0: no hold.
  heldUntil: number
  heldTimer?: ReturnType<typeof setTimeout>
  keptRunning: boolean // background throttling is off now because of the hold or Monitor
  ownThrottling: boolean // the page's own setting, put back when nothing holds it
}

export type Pages = ReturnType<typeof createPages>

export function createPages(surface: PageSurface) {
  const tabs = new Map<string, Tab>()
  // Screenshots waiting for the page's mark positions (capture), with the page they're for: a page
  // that goes answers its waiting screenshot with nothing at once (retire).
  const captures = new Map<string, { tab: Tab; done: (geometry: CaptureGeometry | null) => void }>()
  const viewports = new Map<string, BrowserViewport>() // each project's screen size (the window remembers it)
  const reserved = new Set<string>() // download names being written
  let sessionReady = false

  // The page is there and not on its way out. Never throws (pageGuardCore.ts).
  const alive = (tab: Tab | undefined): tab is Tab => !!tab && pageUsable(tab.wc, tab.going)
  // ...and it is still the page open in its tab (not one closed, killed or replaced since).
  const current = (tab: Tab | undefined): tab is Tab => alive(tab) && tabs.get(tab.projectId) === tab
  const tabOf = (projectId: unknown): Tab | undefined => {
    const tab = tabs.get(String(projectId))
    return alive(tab) ? tab : undefined
  }
  const tabOfContents = (wc: WebContents | null | undefined): Tab | undefined => {
    if (!wc) return undefined
    for (const tab of tabs.values()) if (tab.wc === wc && !tab.going) return tab
    return undefined
  }

  // What a page does reaches the window only while it is the tab's page (a closed one says nothing more).
  const emitUi = (tab: Tab, event: BrowserUiEvent): void => {
    if (current(tab)) surface.ui({ ...event, projectId: tab.projectId })
  }
  // News that outlives the page, as before: a download finishing, Monitor saving its report.
  const emitAfter = (tab: Tab, event: BrowserUiEvent): void => surface.ui({ ...event, projectId: tab.projectId })

  function emitState(tab: Tab, changes: Partial<BrowserPageState> = {}): void {
    // A page that was closed or killed says nothing more (its process going
    // away after the axe is not "the page stopped working").
    if (!current(tab)) return
    const wc = tab.wc
    tab.page = { ...tab.page, ...changes }
    tab.page.canGoBack = wc.navigationHistory.canGoBack()
    tab.page.canGoForward = wc.navigationHistory.canGoForward()
    tab.page.security = securityOf(tab.page.url)
    surface.state({ projectId: tab.projectId, page: tab.page })
  }

  function sendGuest(tab: Tab | undefined, command: GuestCommand): void {
    if (alive(tab)) tab.wc.send(GUEST_COMMAND, command)
  }

  // May this page lock the mouse now? Chromium already needs a click in the page;
  // it must also be yours: Evani.App's window and the page have focus and your real
  // pointer is over the page (an agent's scripted click with the window in the
  // background, or the pointer elsewhere, is refused). Never in a test instance.
  function lockAllowedNow(tab: Tab | undefined, wc: WebContents): boolean {
    const win = tab?.host ?? surface.window()
    if (!tab || !win || win.isDestroyed()) return false
    let cursorInside = false
    try {
      const content = win.getContentBounds()
      const view = tab.view.getBounds()
      const p = screen.getCursorScreenPoint() // only reads where it is
      const x = p.x - content.x - view.x
      const y = p.y - content.y - view.y
      cursorInside = tab.view.getVisible() && x >= 0 && y >= 0 && x < view.width && y < view.height
    } catch {
      cursorInside = false
    }
    return lockRequestAllowed({ permission: 'pointerLock', headless: surface.headless, windowFocused: win.isFocused(), pageFocused: wc.isFocused(), cursorInside })
  }

  // Let go of the mouse lock (the page script does it: browserLockGuard.ts).
  function unlock(tab: Tab | undefined, why: LockReleaseWhy): void {
    if (!alive(tab)) return
    sendGuest(tab, { type: 'unlock', why })
  }

  // ---- The session ----

  function getSession(): Session {
    const ses = surface.session()
    if (sessionReady) return ses
    sessionReady = true
    ses.setUserAgent(browserUserAgent(ses.getUserAgent()))
    ses.setSpellCheckerEnabled(false)
    ses.setPermissionRequestHandler((wc, permission, callback) => {
      const tab = tabOfContents(wc)
      const listed = allowPermission(permission)
      // The mouse lock only after your own click: see lockAllowedNow.
      // A helper's click (browser_act) never lets the page take the mouse, the keyboard or full screen.
      const byHelper = !!tab?.agentInputAt && Date.now() - tab.agentInputAt < AGENT_INPUT_MS && (permission === 'pointerLock' || permission === 'fullscreen' || permission === 'keyboardLock')
      const ok = listed && !byHelper && (permission !== 'pointerLock' || lockAllowedNow(tab, wc))
      if (!ok && tab && !tab.noticed.has(permission)) {
        tab.noticed.add(permission)
        emitUi(tab, { type: 'blocked', text: listed ? LOCK_REFUSED_NOTICE : permissionNotice(permission) })
      }
      callback(ok)
    })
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
    // Nothing from this session reaches files on disk or Evani.App's asset protocol.
    const refuse = () => new Response('Not available in Evani.App’s browser', { status: 403, headers: { 'content-type': 'text/plain' } })
    ses.protocol.handle('file', refuse)
    ses.protocol.handle(ASSET_SCHEME, refuse)
    ses.on('will-download', (_event, item, wc) => {
      const tab = tabOfContents(wc)
      const dir = app.getPath('downloads')
      const name = downloadName(item.getFilename(), (n) => reserved.has(n.toLowerCase()) || fs.existsSync(path.join(dir, n)))
      const file = path.join(dir, name)
      reserved.add(name.toLowerCase())
      item.setSavePath(file)
      if (tab) emitUi(tab, { type: 'download', name, done: false, ok: true })
      item.once('done', (_e, state) => {
        reserved.delete(name.toLowerCase())
        const ok = state === 'completed'
        if (ok) surface.downloaded(file)
        if (tab) emitAfter(tab, { type: 'download', name, file: ok ? file : undefined, done: true, ok })
      })
    })
    return ses
  }

  // ---- The views ----

  function ensureTab(projectId: string): Tab {
    const existing = tabOf(projectId)
    if (existing) return existing
    const win = surface.window()
    if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
    const view = new WebContentsView({
      webPreferences: {
        session: getSession(),
        preload: surface.preload,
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
        // Headless test windows are never shown: without this the page never
        // paints there, so it can't be captured (the window does the same, index.ts).
        backgroundThrottling: !surface.headless,
        ...(surface.fixedWindow ? { disableHtmlFullscreenWindowResize: true } : {})
      }
    })
    const wc = view.webContents
    view.setBackgroundColor('#ffffff')
    view.setVisible(false)
    // Silent until it's shown (place).
    syncAudio(wc, false)
    win.contentView.addChildView(view)
    const tab: Tab = { projectId, view, wc, host: win, going: false, page: { ...EMPTY_PAGE }, mode: 'off', markIds: [], noticed: new Set(), fullscreen: false, emulation: null, emulationWaiting: false, monitor: null, locked: false, heldUntil: 0, keptRunning: false, ownThrottling: wc.getBackgroundThrottling?.() ?? true }
    tabs.set(projectId, tab)
    wire(tab)
    void applyEmulation(tab)
    return tab
  }

  // A page on its way out (closed or ended), in this order, so nothing that runs later can call into
  // it (pageGuardCore.ts says why: on a Mac a late call can close Evani.App):
  //   1. out of the list and marked going: every check here (alive, current) now says no;
  //   2. the helpers' tools and Monitor let go of its debugger now: no re-attaching to a page that's
  //      going (Monitor still writes its report, without asking the page again);
  //   3. a screenshot waiting for its marks gets nothing at once;
  //   4. it leaves full screen and the window.
  // Returns its page if that still has to be closed (the caller does, last). Never throws.
  function retire(tab: Tab, why: string): WebContents | null {
    if (tabs.get(tab.projectId) === tab) tabs.delete(tab.projectId)
    tab.going = true
    if (tab.heldTimer) clearTimeout(tab.heldTimer)
    tab.heldTimer = undefined
    stopMonitor(tab, why)
    const agentPage = tab.agent
    tab.agent = undefined
    agentPage?.dispose()
    for (const [id, waiting] of captures) {
      if (waiting.tab !== tab) continue
      captures.delete(id)
      waiting.done(null)
    }
    if (tab.fullscreen) {
      tab.fullscreen = false
      surface.fullscreen(tab.projectId, false)
    }
    const win = tab.host ?? surface.window()
    tab.host = null
    try {
      if (win && !win.isDestroyed()) win.contentView.removeChildView(tab.view)
    } catch {
      // Already out of it.
    }
    return pageUsable(tab.wc) ? tab.wc : null
  }

  // A project went away (or its pages are being shut): its page goes too.
  function close(projectId: string): void {
    const tab = tabs.get(projectId)
    if (!tab) return
    viewports.delete(projectId)
    const wc = retire(tab, 'the page was closed')
    try {
      wc?.close()
    } catch {
      // Already gone.
    }
  }

  // The axe: end the page's process right now (even if it's stuck: this
  // happens here, not in the page), and drop the page. Its memory and the
  // graphics it held go with its process; the next navigation starts a fresh one.
  function kill(projectId: string): boolean {
    const tab = tabs.get(projectId)
    if (!tab) return false
    // First: what its process does as it goes no longer counts.
    const wc = retire(tab, 'the page was ended')
    try {
      wc?.forcefullyCrashRenderer()
    } catch {
      // Its process is already gone.
    }
    try {
      if (wc && pageUsable(wc)) wc.close()
    } catch {
      // Already gone.
    }
    return true
  }

  // The page's own process (for how heavy it is), or null.
  function rendererPid(projectId: string): number | null {
    const tab = tabOf(projectId)
    if (!tab) return null
    const pid = tab.wc.getOSProcessId()
    return pid > 0 ? pid : null
  }

  function closeAll(): void {
    for (const projectId of [...tabs.keys()]) close(projectId)
  }

  // Ask the window before a page you've marked goes away.
  function guardLeave(tab: Tab, event: { preventDefault(): void }, url: string): boolean {
    if (!tab.markIds.length) return false
    event.preventDefault()
    emitUi(tab, { type: 'leave', url })
    return true
  }

  // window.open or a target=_blank link: a new tab (browser.ts opens it). A blank one for about:blank.
  function openInNewTab(tab: Tab, url: string): void {
    const blank = !url || url === 'about:blank'
    const reason = blank ? null : blockedReason(url)
    if (reason) return emitUi(tab, { type: 'blocked', text: reason })
    emitUi(tab, { type: 'newTab', url: blank ? '' : url })
  }

  function setTabMode(tab: Tab, next: MarkupMode): void {
    const touchBefore = touchFromMouse(tab)
    tab.mode = next
    sendGuest(tab, { type: 'mode', mode: next })
    if (touchFromMouse(tab) !== touchBefore) void applyEmulation(tab)
  }

  function setFullscreen(tab: Tab, on: boolean): void {
    if (tab.fullscreen === on) return
    tab.fullscreen = on
    surface.fullscreen(tab.projectId, on)
  }

  // ---- Screen sizes: phones, tablets, a custom size ----
  // Emulated through the page's own DevTools protocol connection (like Chrome's
  // device mode): the device's viewport, pixel ratio and screen, touch, and a
  // mobile user agent (a change of user agent reloads the page, so sites that
  // look at it serve their mobile version). The view is the device's screen,
  // scaled down to fit the tab (the window works out where: shared/browserViewport.ts
  // fitDevice); the page is drawn at that scale. "Fit to panel" drops all of it.

  // Phones and tablets: the mouse acts as a finger, except while marking up
  // (selecting words and drawing boxes need a mouse).
  const touchFromMouse = (tab: Tab): boolean => !!emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT)?.mobile && tab.mode === 'off'

  async function applyEmulation(tab: Tab): Promise<void> {
    if (!current(tab)) return
    const wc = tab.wc
    // No page process (a new page before its first load, or one whose process crashed): a screen-size
    // command now would end Evani.App's main process on a Mac (pageGuardCore.ts hasPageProcess says
    // why). The size is kept and applied as soon as a page arrives (resumeEmulation).
    const screen = emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT)
    if (!hasPageProcess(wc)) {
      // "Fit to panel" on a page that never had a size: nothing to do, nothing to wait for.
      tab.emulationWaiting = !!screen || !!tab.emulation
      // A page that is already there: in the Rust app its process id is looked up in the background and reads 0 until
      // the answer comes (rust-shell/bridge/shim/views.cjs getOSProcessId), so a size picked on a loaded page waited for
      // a navigation that never came (Ivy & Soot, 5 Dec 2026: a phone preset left desktop size and 0 touch points).
      // Look again shortly, a few times; a page with truly no process still waits for its next page.
      if (tab.emulationWaiting && tab.page.url && !tab.page.crashed) retryEmulation(tab)
      return
    }
    emulationTries.delete(tab)
    tab.emulationWaiting = false
    const dbg = wc.debugger
    // Each step waits on the page: if it was closed meanwhile, or its process went, stop (nothing more
    // is sent to it, and the connection is never opened again on a page that's going: pageGuardCore.ts).
    class Gone extends Error {}
    const send = async (method: string, params?: Record<string, unknown>): Promise<void> => {
      if (!current(tab)) throw new Gone()
      if (!hasPageProcess(wc)) {
        tab.emulationWaiting = true
        throw new Gone()
      }
      await dbg.sendCommand(method, params)
    }
    const agent = screen?.mobile ? (screen.kind as 'phone' | 'tablet') : 'desktop'
    const agentChanged = (tab.emulation?.agent ?? 'desktop') !== agent
    try {
      if (!screen) {
        // Detaching the protocol connection drops every override; while Monitor
        // uses the connection, the overrides are cleared one by one instead.
        if ((tab.monitor?.active || tab.agent?.watching) && dbg.isAttached()) {
          if (tab.emulation) {
            await send('Emulation.clearDeviceMetricsOverride')
            await send('Emulation.setTouchEmulationEnabled', { enabled: false })
            await send('Emulation.setEmitTouchEventsForMouse', { enabled: false })
            await send('Emulation.setUserAgentOverride', { userAgent: getSession().getUserAgent() })
          }
        } else if (dbg.isAttached()) dbg.detach()
        tab.emulation = null
      } else {
        if (!attachSafely(wc, { going: !current(tab), dbg })) return
        const b = tab.view.getBounds()
        const scale = !tab.fullscreen && b.width > 1 && b.height > 1 ? Math.min(1, b.width / screen.width, b.height / screen.height) : 1
        const landscape = screen.orientation === 'landscape'
        tab.emulation = { scale, agent }
        await send('Emulation.setDeviceMetricsOverride', {
          width: screen.width,
          height: screen.height,
          deviceScaleFactor: screen.dpr,
          mobile: screen.mobile,
          scale,
          screenWidth: screen.width,
          screenHeight: screen.height,
          screenOrientation: { type: landscape ? 'landscapePrimary' : 'portraitPrimary', angle: landscape ? 90 : 0 }
        })
        await send('Emulation.setTouchEmulationEnabled', { enabled: screen.mobile, ...(screen.mobile ? { maxTouchPoints: 5 } : {}) })
        await send('Emulation.setEmitTouchEventsForMouse', { enabled: touchFromMouse(tab), configuration: 'mobile' })
        const desktop = getSession().getUserAgent()
        await send('Emulation.setUserAgentOverride', {
          userAgent: agent === 'desktop' ? desktop : deviceUserAgent(desktop, agent),
          ...(agent === 'desktop' ? {} : { platform: 'Linux armv8l', userAgentMetadata: { platform: 'Android', platformVersion: '14.0.0', architecture: '', model: agent === 'phone' ? 'Pixel 8' : 'Pixel Tablet', mobile: agent === 'phone' } })
        })
      }
    } catch (e) {
      if (e instanceof Gone) return
      // Something else holds its connection: it shows as it is.
    }
    if (agentChanged && tab.page.url && current(tab)) wc.reload()
  }

  // Up to EMULATION_TRIES looks, EMULATION_RETRY_MS apart, for a loaded page's process id (above).
  const emulationTries = new WeakMap<Tab, number>()
  function retryEmulation(tab: Tab): void {
    const n = emulationTries.get(tab) ?? 0
    if (n >= EMULATION_TRIES) return
    emulationTries.set(tab, n + 1)
    const t = setTimeout(() => resumeEmulation(tab), EMULATION_RETRY_MS)
    t.unref?.()
  }

  // A page arrived (its process is there now): a screen size that was waiting is applied.
  function resumeEmulation(tab: Tab): void {
    if (tab.emulationWaiting && current(tab) && hasPageProcess(tab.wc)) void applyEmulation(tab)
  }

  function setViewport(projectId: string, raw: unknown): void {
    const next = parseViewport(raw)
    const before = JSON.stringify(viewports.get(projectId) ?? FIT_VIEWPORT)
    viewports.set(projectId, next)
    const tab = tabOf(projectId)
    if (tab && before !== JSON.stringify(next)) void applyEmulation(tab)
  }

  // The page's events. Each one that calls back into the page or tells the window something first
  // checks that this is still the tab's page (current): events keep arriving while a page closes.
  function wire(tab: Tab): void {
    const wc = tab.wc
    surface.guard?.(wc)
    wc.ipc.on(GUEST_EVENT, (event, raw) => {
      if (!current(tab)) return
      const frame = event.senderFrame
      if (!frame || frame.processId !== wc.mainFrame.processId || frame.routingId !== wc.mainFrame.routingId) return
      const message = parseGuestEvent(raw)
      if (!message) return
      if (message.type === 'geometry') {
        const waiting = captures.get(message.requestId)
        captures.delete(message.requestId)
        if (waiting?.tab === tab) waiting.done(message.geometry)
      } else if (message.type === 'escape') {
        tab.mode = 'off'
        emitUi(tab, { type: 'escape' })
      } else if (message.type === 'lock') {
        tab.locked = message.on
        emitUi(tab, { type: 'lock', on: message.on, why: message.why })
      } else if (message.type === 'devHotkey' || message.type === 'devKey' || message.type === 'pageVisibility') {
        // Only the Evani.dev tab's page turns its chat key and full screen keys on, and reads its visibility (evaniDev.ts); never here.
      } else if (message.type === 'login') {
        // The site is the frame the login was typed in (never what the page says it is).
        const origin = originOf(frame.url)
        if (origin) emitUi(tab, { type: 'login', origin, username: message.username, password: message.password })
      } else {
        emitUi(tab, { type: 'mark', mark: message.mark })
        // Your note goes in the window: move the keyboard there.
        surface.focusWindow(tab.host)
      }
    })

    wc.setWindowOpenHandler(({ url }) => {
      if (current(tab)) openInNewTab(tab, url)
      return { action: 'deny' }
    })
    wc.on('will-attach-webview', (event) => event.preventDefault())
    wc.debugger.on('detach', () => {
      tab.emulation = null
    })
    wc.on('will-navigate', (event) => {
      const reason = blockedReason(event.url)
      if (reason) {
        event.preventDefault()
        emitUi(tab, { type: 'blocked', text: reason })
        return
      }
      guardLeave(tab, event, event.url)
    })
    wc.on('will-frame-navigate', (event) => {
      if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault()
    })
    wc.on('will-redirect', (event) => {
      const allowed = event.isMainFrame ? !blockedReason(event.url) : frameNavigationAllowed(event.url)
      if (!allowed) {
        event.preventDefault()
        if (event.isMainFrame) emitUi(tab, { type: 'blocked', text: blockedReason(event.url)! })
      }
    })
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })

    wc.on('did-start-loading', () => emitState(tab, { loading: true }))
    wc.on('did-stop-loading', () => emitState(tab, { loading: false }))
    wc.on('did-navigate', (_event, url) => {
      if (!current(tab)) return
      tab.noticed.clear()
      // Another site: its icon isn't this one's (the new one comes with page-favicon-updated).
      if (tab.page.favicon && originOf(url) !== originOf(tab.page.url)) tab.page = { ...tab.page, favicon: undefined }
      // A new document: its marks are gone (normally you were asked first).
      if (tab.markIds.length) {
        tab.markIds = []
        emitUi(tab, { type: 'cleared' })
      }
      emitState(tab, { url, title: wc.getTitle(), error: undefined, crashed: false })
    })
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame && current(tab)) emitState(tab, { url, title: wc.getTitle() })
    })
    wc.on('page-title-updated', (_event, title) => emitState(tab, { title }))
    // The site's icon for its tab (the shell hands over a small PNG as a data URL; anything else is dropped).
    wc.on('page-favicon-updated', (_event, favicons: string[]) => {
      const icon = Array.isArray(favicons) ? favicons.find((f) => isFavicon(f)) : undefined
      if (icon && icon !== tab.page.favicon) emitState(tab, { favicon: icon })
    })
    wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame) return
      const error = loadErrorText(code, description)
      if (error) emitState(tab, { url: url || tab.page.url, error, loading: false })
    })
    // Full screen: the page fills the window (mark-up stops: its bar is hidden).
    wc.on('enter-html-full-screen', () => {
      if (!current(tab)) return
      if (tab.mode !== 'off') {
        setTabMode(tab, 'off')
        emitUi(tab, { type: 'escape' })
      }
      setFullscreen(tab, true)
    })
    wc.on('leave-html-full-screen', () => setFullscreen(tab, false))
    wc.on('render-process-gone', () => {
      // A page that was closed or ended: its process going is expected, and nothing is left to tidy.
      if (!current(tab)) return
      // Its screen size is applied again once it reloads (no command reaches a page without a process).
      if (emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT) || tab.emulation) tab.emulationWaiting = true
      // A crashed page can't let go itself: moving focus away makes Chromium drop its lock.
      if (tab.locked) {
        tab.locked = false
        surface.focusWindow(tab.host)
        emitUi(tab, { type: 'lock', on: false, why: 'crash' })
      }
      setFullscreen(tab, false)
      emitState(tab, { loading: false, crashed: true, error: 'The page stopped working. Reload to try again.' })
    })
    // An error in the page's own script (the page script's world can't see those) frees
    // the mouse: a game that broke while holding it may never let go itself.
    wc.on('console-message', (details) => {
      if (tab.locked && details.level === 'error' && /^Uncaught\b/.test(details.message)) unlock(tab, 'error')
    })
    // A screen size waiting for the page's process: it has one once a page arrives (a new page's
    // process id reads 0 until then, measured in Electron 44.5.1; after a crash, until it reloads).
    wc.on('did-navigate', () => resumeEmulation(tab))
    // The page script starts fresh with each document: tell it the mode.
    wc.on('dom-ready', () => {
      resumeEmulation(tab)
      if (tab.mode !== 'off') sendGuest(tab, { type: 'mode', mode: tab.mode })
    })
    // Keys while the page has focus: Esc leaves full screen or mark-up mode; the
    // usual browser keys go to the window (it asks first if you have marks).
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !current(tab)) return
      let action: BrowserKeyAction | null = null
      // Esc always frees the mouse (the page can't keep it), and leaves full screen too.
      if (input.key === 'Escape' && tab.locked) {
        event.preventDefault()
        unlock(tab, 'escape')
        if (tab.fullscreen) void wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen().catch(() => {})', true).catch(() => {})
        return
      }
      // Esc always leaves full screen (the page can't keep you there).
      if (input.key === 'Escape' && tab.fullscreen) {
        event.preventDefault()
        void wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen().catch(() => {})', true).catch(() => {})
        return
      }
      if (input.key === 'Escape' && tab.mode !== 'off') {
        event.preventDefault()
        setTabMode(tab, 'off')
        emitUi(tab, { type: 'escape' })
        return
      }
      const ctrl = input.control || input.meta
      if (input.key === 'F5' || (ctrl && input.key.toLowerCase() === 'r')) action = 'reload'
      else if (input.alt && input.key === 'ArrowLeft') action = 'back'
      else if (input.alt && input.key === 'ArrowRight') action = 'forward'
      else if (ctrl && input.key.toLowerCase() === 'l') action = 'focusAddress'
      else if (ctrl && input.shift && !input.alt && input.key.toLowerCase() === 'k') action = 'kill'
      // Tabs (src/shared/browserTabs.ts): the window does what they mean.
      else if (ctrl && !input.alt && !input.shift && input.key.toLowerCase() === 't') action = 'newTab'
      else if (ctrl && !input.alt && !input.shift && input.key.toLowerCase() === 'w') action = 'closeTab'
      else if (ctrl && !input.alt && input.key === 'Tab') action = input.shift ? 'prevTab' : 'nextTab'
      else if (ctrl && !input.alt && !input.shift && input.key === 'PageDown') action = 'nextTab'
      else if (ctrl && !input.alt && !input.shift && input.key === 'PageUp') action = 'prevTab'
      if (action) {
        event.preventDefault()
        // The address bar is in the window: the keyboard has to go there too.
        if (action === 'focusAddress') surface.focusWindow(tab.host)
        emitUi(tab, { type: 'key', action })
      }
    })
  }

  // ---- Monitor (monitor.ts): watching the page and writing a packet into the project ----

  function stopMonitor(tab: Tab, why: string): void {
    const m = tab.monitor
    tab.monitor = null
    if (!tab.going) keepRunning(tab)
    if (m?.active) void m.stop(why).catch(() => {})
  }

  // ---- Helpers while the tab is hidden (browserKeepRunningCore.ts says why) ----

  // Background throttling off while a helper holds the page or Monitor watches it: hidden, the page
  // is then parked (never shown, never focused, still muted) instead of paused. Back to the page's
  // own setting when neither does.
  function keepRunning(tab: Tab): void {
    if (tab.going || !pageUsable(tab.wc)) return
    const want = keepRunningWanted({ monitor: !!tab.monitor?.active, heldUntil: tab.heldUntil, now: Date.now() })
    if (want === tab.keptRunning) return
    tab.keptRunning = want
    try {
      tab.wc.setBackgroundThrottling(want ? false : tab.ownThrottling)
    } catch {
      // The page went meanwhile.
    }
  }

  // A helper's call on this page: it keeps running for HELPER_HOLD_MS after this one.
  function hold(tab: Tab): void {
    if (tab.going) return
    tab.heldUntil = Date.now() + HELPER_HOLD_MS
    if (tab.heldTimer) clearTimeout(tab.heldTimer)
    tab.heldTimer = setTimeout(() => {
      tab.heldTimer = undefined
      keepRunning(tab)
    }, HELPER_HOLD_MS + 50)
    tab.heldTimer.unref?.()
    keepRunning(tab)
  }

  function letGo(tab: Tab): void {
    tab.heldUntil = 0
    if (tab.heldTimer) clearTimeout(tab.heldTimer)
    tab.heldTimer = undefined
    keepRunning(tab)
  }

  // on: start or stop; deep: also (or now) make a Deep record. root is the
  // project's .vibedeck/monitor folder (browser.ts works it out). The window
  // hears how it went as 'monitor' events (a refusal too).
  async function monitor(projectId: string, opts: { on: boolean; deep: boolean; root: string }): Promise<MonitorStatus> {
    const status = await monitorStep(projectId, opts)
    if (status.state === 'failed') surface.ui({ type: 'monitor', status, projectId })
    return status
  }

  async function monitorStep(projectId: string, opts: { on: boolean; deep: boolean; root: string }): Promise<MonitorStatus> {
    const tab = tabOf(projectId)
    if (!opts.on) {
      const m = tab?.monitor
      if (!tab || !m?.active) return { state: 'failed', text: 'Monitor wasn’t on.' }
      tab.monitor = null
      keepRunning(tab)
      await m.stop('you stopped it')
      return { state: 'saved' }
    }
    if (!tab || !tab.page.url) return { state: 'failed', text: 'Open a page first, then turn on Monitor.' }
    if (tab.monitor?.active) {
      if (opts.deep) tab.monitor.deep()
      return { state: 'on' }
    }
    try {
      tab.monitor = startMonitor({
        wc: tab.wc,
        gone: () => !current(tab),
        root: opts.root,
        deep: opts.deep,
        where: surface.fixedWindow ? 'browser host' : 'inside Evani.App',
        // Its last word ("saved") still reaches the window after the page was closed, as before.
        emit: (status) => emitAfter(tab, { type: 'monitor', status }),
        device: () => {
          const screen = emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT)
          return screen ? `${screen.name} (${screen.width}×${screen.height})` : null
        },
        keepAttached: () => !!tab.emulation || !!tab.agent?.watching,
        url: () => tab.page.url,
        title: () => tab.page.title
      })
      keepRunning(tab)
      return { state: 'on' }
    } catch (e) {
      tab.monitor = null
      return { state: 'failed', text: (e as Error).message }
    }
  }

  // Where one project's page is drawn in its window (window pixels), or null to
  // hide it. Scaled to fit (a device size): the page is drawn at the view's new size.
  // `host`: the window it belongs in now (the one showing it, else the main window); a page in
  // another window moves there live, the same page (its sign-ins, history, a helper's or Monitor's
  // hold on it carry on), never made again.
  function place(projectId: string, bounds: { x: number; y: number; width: number; height: number } | null, host?: BaseWindow | null): void {
    const tab = tabOf(projectId)
    if (!tab) return
    const moved = !!host && moveTo(tab, host)
    if (bounds) {
      const now = tab.view.getBounds()
      if (moved || now.x !== bounds.x || now.y !== bounds.y || now.width !== bounds.width || now.height !== bounds.height) tab.view.setBounds(bounds)
      if (tab.emulation && !tab.fullscreen) {
        const screen = emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT)
        const scale = screen ? Math.min(1, bounds.width / screen.width, bounds.height / screen.height) : 1
        if (Math.abs(scale - tab.emulation.scale) > 0.002) void applyEmulation(tab)
      }
    }
    // Hidden (another tab, another project): it lets go of the mouse.
    if (!bounds && tab.locked) unlock(tab, 'tabSwitch')
    if (tab.view.getVisible() !== !!bounds) tab.view.setVisible(!!bounds)
    // Heard only while it's shown and the window is up (shared/hiddenAudio.ts).
    syncAudio(tab.wc, audible({ shown: !!bounds, window: surface.audioWindow?.(tab.host) ?? null, headless: surface.headless }))
  }

  // Into another window: out of the one it was in (if that's still open), into this one. True: it moved.
  function moveTo(tab: Tab, host: BaseWindow): boolean {
    if (tab.host === host || host.isDestroyed()) return false
    const from = tab.host
    // Leaving a window: it lets go of the mouse (the lock belongs to where you clicked).
    if (tab.locked) unlock(tab, 'tabSwitch')
    try {
      if (from && !from.isDestroyed()) from.contentView.removeChildView(tab.view)
    } catch {
      // Already out of it (its window is closing).
    }
    host.contentView.addChildView(tab.view)
    tab.host = host
    return true
  }

  // "Free my mouse" (freeMouse.ts) or the window being minimised: every page lets go.
  // Returns how many pages held it.
  function freeMouse(why: LockReleaseWhy = 'freeMouse'): number {
    let n = 0
    for (const tab of tabs.values()) {
      if (!alive(tab)) continue
      if (tab.locked) n++
      unlock(tab, why)
      tab.wc.executeJavaScript('document.pointerLockElement && document.exitPointerLock()', true).catch(() => {})
    }
    return n
  }

  async function load(tab: Tab, url: string): Promise<void> {
    if (!current(tab)) return
    tab.noticed.clear()
    emitState(tab, { url, error: undefined, loading: true, crashed: false })
    await tab.wc.loadURL(url).catch(() => {
      // Failures arrive as did-fail-load, in plain words (a page closed while loading: nothing more).
    })
  }

  // `url` is already a normalised address (shared/browser.ts normalizeAddress); checked again here.
  function navigate(projectId: string, url: string): BrowserPageState {
    const reason = blockedReason(url)
    if (reason) throw new Error(reason)
    const tab = ensureTab(projectId)
    void load(tab, url)
    return tab.page
  }

  function go(projectId: unknown, action: unknown): void {
    const tab = tabOf(projectId)
    if (!tab) return
    const wc = tab.wc
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
    else if (action === 'reload') wc.reload()
    else if (action === 'stop') wc.stop()
  }

  // The browser_* tools (browserAgent.ts): one helper request on a project's page. The
  // site was already allowed (browserSiteCore.ts); the request is checked again here.
  async function agent(projectId: unknown, raw: unknown): Promise<AgentResult> {
    const op = parseAgentOp(raw)
    if ('error' in op) return { text: op.error, isError: true }
    const tab = tabOf(projectId)
    if (!tab || !tab.page.url) return { text: 'No page is open in this project’s Browser tab. Open one first (browser_act with action "go").', isError: true }
    // Before anything is asked of it: a hidden page is woken (parked) so it can answer.
    const stopping = op.op === 'watch' && !op.on
    if (!stopping) hold(tab)
    if (!tab.agent) {
      tab.agent = createAgentPage({
        wc: tab.wc,
        gone: () => !current(tab),
        page: () => tab.page,
        shown: () => tab.view.getVisible(),
        keptRunning: () => tab.keptRunning,
        keepAttached: () => !!tab.emulation || !!tab.monitor?.active,
        emulation: () => {
          const screen = emulatedScreen(viewports.get(tab.projectId) ?? FIT_VIEWPORT)
          return screen ? `${screen.name} (${screen.width}×${screen.height})` : null
        },
        inputMark: () => {
          tab.agentInputAt = Date.now()
        }
      })
    }
    const result = await tab.agent.run(op)
    if (stopping && current(tab)) letGo(tab)
    return result
  }

  // The visible page, without the overlay, plus where each mark is. null: there's no page (or it was
  // closed while it was being captured: it answers nothing, and nothing more is asked of it).
  async function capture(projectId: unknown): Promise<BrowserCapture | null> {
    const tab = tabOf(projectId)
    if (!tab || !tab.page.url) return null
    // A helper's screenshot of a hidden tab: the page is kept drawing (parked) so there's a picture.
    hold(tab)
    const wc = tab.wc
    const requestId = randomUUID()
    const geometry = await new Promise<CaptureGeometry | null>((resolve) => {
      const timer = setTimeout(() => {
        captures.delete(requestId)
        resolve(null)
      }, 2000)
      captures.set(requestId, {
        tab,
        done: (g) => {
          clearTimeout(timer)
          resolve(g)
        }
      })
      sendGuest(tab, { type: 'capture', phase: 'begin', requestId })
    })
    if (!current(tab)) return null
    try {
      // Emulating a device: the page at the device's own resolution, not the scaled-down view.
      const shot = (): Promise<NativeImage> => (current(tab) ? wc.capturePage() : Promise.resolve(nativeImage.createEmpty()))
      // A hidden tab's page is parked off the window (keepRunning): the window's own picture of it never
      // comes in the Rust shell, so the page draws it itself (DevTools), within a time limit.
      const hiddenShot = (): Promise<NativeImage> =>
        Promise.race([
          wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' }).then((r: { data: string }) => nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'))),
          new Promise<NativeImage>((_, reject) => setTimeout(() => reject(new Error('The Browser tab’s page didn’t draw a picture in time while hidden.')), 15_000).unref?.())
        ])
      let image = !tab.view.getVisible() && wc.debugger.isAttached()
        ? await hiddenShot()
        : tab.emulation
        ? await wc.debugger
            .sendCommand('Page.captureScreenshot', { format: 'png' })
            .then((r: { data: string }) => nativeImage.createFromBuffer(Buffer.from(r.data, 'base64')))
            .catch(shot)
        : await shot()
      if (!current(tab)) return null
      if (image.isEmpty()) return { png: '', width: 0, height: 0, geometry }
      const size = image.getSize()
      if (Math.max(size.width, size.height) > MAX_CAPTURE_SIDE) {
        const k = MAX_CAPTURE_SIDE / Math.max(size.width, size.height)
        image = image.resize({ width: Math.round(size.width * k), height: Math.round(size.height * k), quality: 'best' })
      }
      const out = image.getSize()
      return { png: image.toPNG().toString('base64'), width: out.width, height: out.height, geometry }
    } catch (e) {
      // Closed while it was being captured: no picture, and no error for a page that's gone.
      if (!current(tab)) return null
      throw e
    } finally {
      sendGuest(tab, { type: 'capture', phase: 'end' })
    }
  }

  return {
    navigate,
    go,
    capture,
    close,
    closeAll,
    kill,
    rendererPid,
    place,
    freeMouse,
    locked: (projectId: unknown): boolean => !!tabOf(projectId)?.locked,
    setViewport,
    monitor,
    agent,
    // Shutting down: every Monitor writes its packet first (a moment at most).
    stopMonitors: (): Promise<void> =>
      Promise.all(
        [...tabs.values()].map((tab) => {
          const m = tab.monitor
          tab.monitor = null
          return m?.active ? m.stop('Evani.App closed').catch(() => {}) : undefined
        })
      ).then(() => {}),
    page: (projectId: unknown): BrowserPageState => tabOf(projectId)?.page ?? { ...EMPTY_PAGE },
    has: (projectId: unknown): boolean => !!tabOf(projectId),
    projects: (): string[] => [...tabs.keys()].filter((id) => alive(tabs.get(id))),
    isFullscreen: (projectId: unknown): boolean => !!tabOf(projectId)?.fullscreen,
    setMode(projectId: unknown, raw: unknown): void {
      const tab = tabOf(projectId)
      if (tab) setTabMode(tab, parseMode(raw))
    },
    setMarks(projectId: unknown, raw: unknown): void {
      const tab = tabOf(projectId)
      if (!tab) return
      tab.markIds = parseIds(raw)
      sendGuest(tab, { type: 'marks', ids: tab.markIds })
    },
    reveal(projectId: unknown, id: unknown): void {
      if (typeof id === 'string') sendGuest(tabOf(projectId), { type: 'reveal', id })
    }
  }
}
