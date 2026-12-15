// The Browser tab's main-process side. Each project has its own pages, one per
// tab of its Browser tab (each with its own address, history and marks), like
// the other tabs are per project; the active tab's page is drawn over the
// project's tab, kept where the window's placeholder is (the window sends the
// project and the bounds as they change, and null to hide it: another tab, a
// dialog on top). Only the shown project's active page is ever visible; the
// others wait, hidden and muted (and so throttled: a game in another tab pauses).
//
// Windows: the Browser tab can be in a window of its own (a pop-out: right-click the tab, "Open in new
// window"). Each window says what it shows (setBounds, keyed by the window that asked:
// browserWindowsCore.ts); a page is drawn in the window that shows it, moved there live, and waits hidden in
// the main window when no window shows it, which is where a closed pop-out's pages go back to. Helpers'
// browser_* tools and Monitor name pages by project and tab, never by window, so they find them anywhere.
//
// Tabs (src/shared/browserTabs.ts): a page is named by its page key,
// "<projectId>~<tabId>". The pages (browserPages.ts, the host) only ever see
// keys. Every request that names just a project (the window's older calls, the
// browser_* tools, App Studio, reviews) means that project's active tab. All
// tabs share the Browser tab's one session, so sign-ins carry across. The tab
// list (addresses and which is shown, never what the pages hold) is kept in
// browser-tabs.json and reopened after a restart: each tab loads only when it's
// first shown or a tool needs it.
//
// Where the pages run. The pages themselves (views, their locked-down session,
// mark-up, screen sizes, screenshots, downloads) are browserPages.ts. They run:
//   - in the browser host (default on Windows): a second Electron process with
//     a GPU process of its own (browserHost.ts, browserHostCore.ts says why).
//     A page that keeps its GPU busy, like a game compiling shaders, can then
//     only stall its own drawing: Evani.App's chat stays responsive. Its
//     borderless window is kept exactly over the tab: here we follow Evani.App's
//     window (moved, resized, minimised, hidden, brought forward) and tell the
//     host where to go (hostPlacement);
//   - or inside Evani.App, drawn in its window (Settings > Computer & browser, "Run
//     Browser-tab pages in their own process" off; or if the host keeps
//     stopping). Picked once per run, the first time a page opens.
// Either way the window sees the same thing: the page's state, its events, and
// these IPC handlers. Evani.App's own IPC channels refuse the pages (inside
// Evani.App: each is answered with an error on their webContents; the host has
// none), and a screenshot or sending your notes works the same.
//
// Marks: the window says which mode is on and which marks a project's page
// has; the page script reports new marks. A screenshot hides the overlay,
// reports each mark's position and captures the page; the window draws the
// numbered markers on it and sends the message (sendMarkup: through the queue,
// never the prompt engineer).

import { app, screen, session as sessions, shell, type BaseWindow, type BrowserWindow, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EMPTY_PAGE,
  blockedReason,
  normalizeAddress,
  type BrowserCapture,
  type BrowserPageState,
  type BrowserStateMessage,
  type BrowserUiMessage,
  type MarkupMode,
  type MonitorStatus,
  type PageBox
} from '../shared/browser'
import { FIT_VIEWPORT, parseViewport, type BrowserViewport } from '../shared/browserViewport'
import { MAX_MESSAGE, parseBounds, parseIds, parseImage, parseMode, parseProjectId, placeView } from './browserCore'
import { MAIN_WINDOW, anyOnScreen, placeFor, primarySlot, setSlot, shownAnywhere, withoutProject, withoutWindow, type BrowserSlot } from './browserWindowsCore'
import { popoutOfSender, popoutWindow } from './popoutWindows'
import { KILL_ANSWER_MS, afterHostExit, cpuScale, hostPlacement, inFolder, killPlan, ownProcessWanted, pageLoadFrom, samePlacement, type HostEvent, type Rect } from './browserHostCore'
import { killedPage, type PageLoad } from '../shared/browserLoad'
import { startBrowserHost, type BrowserHostClient } from './browserHostClient'
import { createPages, type Pages } from './browserPages'
import { packetTime } from './monitorCore'
import type { LockReleaseWhy } from '../shared/realInput'
import { headless, logAppError, registeredChannels, untrustedSenders } from './health'
import { findProject, getState } from './store'
import * as chat from './chat'
import { queue } from './queueControl'
import { checkImages } from '../shared/imageAttach'
import { onBrowserLogin } from './passwordVault'
import {
  addTab,
  cycleTab,
  newStrip,
  pageKey,
  parseSavedTabs,
  removeTab,
  selectTab,
  splitPageKey,
  stripFromSaved,
  tabByRef,
  tabsToSave,
  type BrowserTabsMessage,
  type SavedTabs,
  type TabStrip
} from '../shared/browserTabs'
import { writeFileAtomicSync } from './atomicWriteCore'
import { noteActivity } from './freezeWatch'
import { trailLine, type TrailAction } from './browserTrailCore'
import { emulatedScreen } from '../shared/browserViewport'

const PARTITION = 'persist:vibedeck-browser'

let win: BrowserWindow | null = null
// What each window shows (the main window, pop-outs): its project's Browser tab and where its page goes
// (CSS pixels), null: hidden (browserWindowsCore.ts).
let slots: ReadonlyMap<string, BrowserSlot> = new Map()
let slotSeq = 0
const watched = new WeakSet<BrowserWindow>() // pop-outs whose moves, sizes and closing re-place the pages
const pages = new Map<string, BrowserPageState>() // each page (by page key) as it is now
const fullscreen = new Set<string>() // pages that are full screen (they fill the window)
const viewports = new Map<string, BrowserViewport>() // each project's screen size (the window remembers it), for all its tabs
const downloaded = new Set<string>() // files saved this session (only these can be shown in Explorer)
const monitoring = new Map<string, MonitorStatus>() // pages Monitor is watching (their last status)
const locked = new Set<string>() // pages that hold the mouse (pointer lock)
const lockLog: { projectId: string; on: boolean; why: string; at: number }[] = [] // test instances: what locked and let go

// ---- Each project's tabs ----

const strips = new Map<string, TabStrip>() // each project's tabs, once something asked for them this run
const lazy = new Map<string, string>() // page key -> the address it opens when first shown (reopened after a restart)

function stripOf(projectId: string): TabStrip {
  let strip = strips.get(projectId)
  if (strip) return strip
  // First time this run: the tabs it had last time, each waiting to load.
  const kept = savedTabs()[projectId]
  if (kept) {
    strip = stripFromSaved(kept)
    strip.ids.forEach((id, i) => {
      const url = kept.urls[i]
      if (!url) return
      const key = pageKey(projectId, id)
      lazy.set(key, url)
      pages.set(key, { ...EMPTY_PAGE, url })
    })
  } else strip = newStrip()
  strips.set(projectId, strip)
  return strip
}

const activeKey = (projectId: string): string => pageKey(projectId, stripOf(projectId).active)
const keysOf = (projectId: string): string[] => (strips.get(projectId)?.ids ?? []).map((id) => pageKey(projectId, id))
const projectOf = (key: string): string => splitPageKey(key)?.projectId ?? key
const tabOfKey = (key: string): string | undefined => splitPageKey(key)?.tabId ?? undefined

// A page named by the window or a tool: "<projectId>" (its active tab) or
// "<projectId>~<tabId>" (that tab, while it's open); null otherwise.
function resolve(raw: unknown): { projectId: string; tabId: string; key: string } | null {
  const parts = splitPageKey(raw)
  if (!parts) return null
  const strip = stripOf(parts.projectId)
  const tabId = parts.tabId ?? strip.active
  if (!strip.ids.includes(tabId)) return null
  return { projectId: parts.projectId, tabId, key: pageKey(parts.projectId, tabId) }
}

// The project's tabs, for the window's strip.
export function tabsMessage(projectId: string): BrowserTabsMessage {
  const strip = stripOf(projectId)
  return { projectId, active: strip.active, tabs: strip.ids.map((id) => ({ id, page: pages.get(pageKey(projectId, id)) ?? { ...EMPTY_PAGE } })) }
}

function tabsChanged(projectId: string): void {
  if (win && !win.isDestroyed()) win.webContents.send('browser:tabs', tabsMessage(projectId))
  scheduleSave()
  backend?.layout()
}

// The Browser tab's steps in the "last things it was doing" trail, on disk at once, so a crash that
// follows one can be traced from the next report (browserTrailCore.ts; crashReport.ts adds the trail).
function trail(a: TrailAction): void {
  try {
    noteActivity(trailLine(a), { flush: true })
  } catch {
    // The trail must never be the thing that fails.
  }
}

// A tab reopened after a restart loads when it's first needed (shown, or a tool uses it).
function wake(key: string): void {
  const url = lazy.get(key)
  if (url === undefined) return
  lazy.delete(key)
  try {
    trail({ type: 'navigate', key, url, restored: true })
    pickBackend().navigate(key, url)
    pages.set(key, { ...(pages.get(key) ?? EMPTY_PAGE), url, error: undefined, loading: true, crashed: false, killed: false })
  } catch (e) {
    lazy.set(key, url)
    onUi({ type: 'blocked', text: (e as Error).message, projectId: key })
  }
}

// ---- Kept across restarts: each project's tab addresses and which was shown ----

const TABS_FILE = () => path.join(app.getPath('userData'), 'browser-tabs.json')
let saved: Record<string, SavedTabs> | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

function savedTabs(): Record<string, SavedTabs> {
  if (saved) return saved
  saved = {}
  try {
    const raw = JSON.parse(fs.readFileSync(TABS_FILE(), 'utf8')) as Record<string, unknown>
    for (const [projectId, entry] of Object.entries(raw ?? {})) {
      const tabs = splitPageKey(projectId)?.tabId === null ? parseSavedTabs(entry) : null
      if (tabs) saved[projectId] = tabs
    }
  } catch {
    // None yet, or unreadable: every project starts with one blank tab.
  }
  return saved
}

function scheduleSave(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveTabsNow()
  }, 1000)
}

export function saveTabsNow(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const all = savedTabs()
  for (const [projectId, strip] of strips) {
    const entry = tabsToSave(strip, (id) => {
      const key = pageKey(projectId, id)
      return lazy.get(key) ?? pages.get(key)?.url ?? ''
    })
    if (entry) all[projectId] = entry
    else delete all[projectId]
  }
  try {
    writeFileAtomicSync(TABS_FILE(), JSON.stringify(all))
  } catch (e) {
    logAppError('browser', `couldn't keep the Browser tabs for next time: ${(e as Error).message}`)
  }
}

// ---- Where the pages run ----

interface Backend {
  kind: 'host' | 'inside'
  navigate(projectId: string, url: string): void
  go(projectId: string, action: 'back' | 'forward' | 'reload' | 'stop'): void
  setMode(projectId: string, mode: MarkupMode): void
  setMarks(projectId: string, ids: string[]): void
  reveal(projectId: string, id: string): void
  capture(projectId: string): Promise<BrowserCapture | null>
  setViewport(projectId: string, viewport: BrowserViewport): void
  close(projectId: string): void
  layout(): void // the shown page, its place or Evani.App's window changed
  raise(): void // Evani.App's window came forward
  kill(projectId: string): void // the axe: end the page's process now (never waits on the page)
  load(projectId: string): Promise<PageLoad | null> // how heavy the page is
  stop(): void
  metrics(): Promise<{ pid: number; type: string; cpu: number; mb: number }[] | null> // the host's processes (tests, diagnostics)
  monitor(projectId: string, on: boolean, deep: boolean, root: string): void // Monitor (monitor.ts); its status comes back as 'monitor' events
  freeMouse(why: LockReleaseWhy): void // every page lets go of its mouse lock (src/preload/browserLockGuard.ts)
  agent(projectId: string, op: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> // a browser_* tool request (browserAgent.ts)
}

let backend: Backend | null = null
let insideOnly = false // the host kept stopping (or never started): pages run inside Evani.App from now on
let hostCrashes: number[] = [] // when the host crashed (the axe doesn't count)

// Is a page drawn? (Not after the axe: the tab shows its placeholder. Nor a
// reopened tab that hasn't loaded yet.)
const showsPage = (key: string): boolean => {
  const page = pages.get(key)
  return !!page?.url && !page.killed && !lazy.has(key)
}

// This process's processes, for how heavy a page is.
const appMetrics = () =>
  app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10, mb: Math.round(m.memory.workingSetSize / 1024) }))

function pickBackend(): Backend {
  if (backend) return backend
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  backend = !insideOnly && ownProcessWanted(getState().settings.browserOwnProcess, process.platform) ? hostBackend(win) : insideBackend()
  return backend
}

// What the pages say, wherever they run (projectId: the page key). A tab that
// was closed says nothing more.
function onState({ projectId: key, page }: BrowserStateMessage): void {
  const parts = splitPageKey(key)
  if (!parts?.tabId || !strips.get(parts.projectId)?.ids.includes(parts.tabId)) return
  const before = pages.get(key)
  pages.set(key, page)
  if (page.crashed && !before?.crashed) trail({ type: 'crashed', key })
  if (win && !win.isDestroyed()) win.webContents.send('browser:state', { projectId: parts.projectId, tabId: parts.tabId, page } satisfies BrowserStateMessage)
  if (before?.url !== page.url) scheduleSave()
  backend?.layout()
}

function onUi(message: BrowserUiMessage): void {
  const key = message.projectId
  const projectId = projectOf(key)
  // A submitted login stays in main: the vault decides whether to offer to save
  // it, and the window only ever gets the offer (site and username).
  if (message.type === 'login') return onBrowserLogin(projectId, message.origin, message.username, message.password)
  // The page opened a window: a new tab of the same project, just after it.
  if (message.type === 'newTab') {
    try {
      openTab(projectId, message.url || null, { after: tabOfKey(key) })
    } catch (e) {
      onUi({ type: 'blocked', text: (e as Error).message, projectId: key })
    }
    return
  }
  if (message.type === 'lock') {
    if (message.on) locked.add(key)
    else locked.delete(key)
    if (headless) lockLog.push({ projectId: key, on: message.on, why: message.why, at: Date.now() })
  }
  if (message.type === 'monitor') {
    if (message.status.state === 'on' || message.status.state === 'starting' || message.status.state === 'saving') monitoring.set(key, message.status)
    else monitoring.delete(key)
  }
  const tabId = tabOfKey(key)
  if (win && !win.isDestroyed()) win.webContents.send('browser:event', { ...message, projectId, ...(tabId ? { tabId } : {}) } as BrowserUiMessage)
}

function onFullscreen(projectId: string, on: boolean): void {
  if (on) fullscreen.add(projectId)
  else fullscreen.delete(projectId)
  backend?.layout()
}

// ---- Inside Evani.App: views in its window ----

function insideBackend(): Backend {
  const surface = {
    window: () => (win && !win.isDestroyed() ? win : null),
    session: () => sessions.fromPartition(PARTITION),
    preload: path.join(__dirname, '../preload/browserGuest.js'),
    headless,
    state: onState,
    ui: onUi,
    // The window the page is drawn in (a pop-out showing the Browser tab, else the main window).
    focusWindow: (host?: BaseWindow | null) => {
      const w = liveWindow(host) ?? win
      if (w && !w.isDestroyed()) w.webContents?.focus?.()
    },
    fullscreen: onFullscreen,
    downloaded: (file: string) => downloaded.add(file),
    // Its pages are heard only while their window is up (layout() runs again on minimise and restore).
    audioWindow: (host?: BaseWindow | null) => liveWindow(host) ?? (win && !win.isDestroyed() ? win : null),
    // Untrusted: Evani.App's channels refuse it (see health.ts).
    guard: (wc: WebContents) => {
      untrustedSenders.add(wc)
      for (const channel of registeredChannels) {
        wc.ipc.handle(channel, () => {
          throw new Error('Not available to web pages')
        })
      }
    }
  }
  const p: Pages = createPages(surface)
  // Only a shown project's active page is visible: over its placeholder in the window showing it, or that
  // whole window while it's full screen. Every other tab is hidden and muted, in the main window.
  const layout = () => {
    if (!win || win.isDestroyed()) return
    for (const key of p.projects()) {
      const projectId = projectOf(key)
      const at = activeKey(projectId) === key ? placeFor(slots, projectId) : null
      const host = (at && windowById(at.windowId)) || win
      const bounds = at
        ? placeView({ projectId: key, shown: key, wanted: at.wanted, hasPage: showsPage(key), fullscreen: fullscreen.has(key), zoom: host.webContents.getZoomFactor(), window: host.getContentBounds() })
        : null
      p.place(key, bounds, host)
    }
  }
  // Sizes picked before the first page opened (each project's, for all its tabs).
  for (const [projectId, viewport] of viewports) for (const key of keysOf(projectId)) p.setViewport(key, viewport)
  return {
    kind: 'inside',
    navigate: (projectId, url) => {
      p.navigate(projectId, url)
    },
    go: (projectId, action) => p.go(projectId, action),
    setMode: (projectId, mode) => p.setMode(projectId, mode),
    setMarks: (projectId, ids) => p.setMarks(projectId, ids),
    reveal: (projectId, id) => p.reveal(projectId, id),
    capture: (projectId) => p.capture(projectId),
    setViewport: (projectId, viewport) => p.setViewport(projectId, viewport),
    close: (projectId) => p.close(projectId),
    kill: (projectId) => {
      p.kill(projectId)
    },
    // The page's own process; the GPU process is Evani.App's own here, so it isn't counted.
    load: async (projectId) => {
      const load = pageLoadFrom(appMetrics(), p.rendererPid(projectId), cpuScale(process.platform, os.cpus().length))
      return load && { ...load, gpuCpu: null, gpuMb: null }
    },
    layout,
    raise: () => {},
    stop: () => p.closeAll(),
    metrics: async () => null,
    monitor: (projectId, on, deep, root) => void p.monitor(projectId, { on, deep, root }),
    freeMouse: (why) => void p.freeMouse(why),
    agent: (projectId, op) => p.agent(projectId, op)
  }
}

// The pages' process stopped while Monitor watched them: what it wrote (every
// 5 s) is the report.
function monitorsEnded(projectIds: string[]): void {
  for (const projectId of projectIds) {
    const last = monitoring.get(projectId)
    if (last) onUi({ type: 'monitor', status: { state: 'saved', name: last.name, folder: last.folder, text: 'The page stopped, so Monitor stopped too. The report has everything up to then.' }, projectId })
  }
}

// ---- In the browser host: its own process and window ----

function hostBackend(window: BrowserWindow): Backend {
  let host: BrowserHostClient | null = null
  const known = new Set<string>() // projects with a page in this host (gone when it stops)
  let placed: { projectId: string | null; at: { window: Rect; view: Rect } | null } = { projectId: null, at: null }
  let fullscreenFor: string | null = null // the page Evani.App's window went full screen for
  let retriedStart = false // a host that stopped while starting was started once more
  let lastLoad: PageLoad | null = null // the host's last answer to "how heavy" (for the axe)

  // A page going full screen takes Evani.App's window full screen, as when it
  // ran inside it (the host's window then fills it: layout). Never in test
  // instances: their window must stay off every screen.
  const windowFullscreen = (projectId: string, on: boolean) => {
    if (headless || !win || win.isDestroyed()) return
    if (on && !win.isFullScreen()) {
      fullscreenFor = projectId
      win.setFullScreen(true)
    } else if (!on && fullscreenFor === projectId) {
      fullscreenFor = null
      if (win.isFullScreen()) win.setFullScreen(false)
    }
  }
  const leaveFullscreen = () => {
    if (fullscreenFor) windowFullscreen(fullscreenFor, false)
  }

  const handlers = {
    event(event: HostEvent) {
      switch (event.type) {
        case 'ready':
          retriedStart = false
          return
        case 'state':
          return onState({ projectId: event.projectId, page: event.page })
        case 'ui':
          return onUi({ ...event.event, projectId: event.projectId } as BrowserUiMessage)
        case 'fullscreen':
          onFullscreen(event.projectId, event.on)
          return windowFullscreen(event.projectId, event.on)
        case 'focusWindow':
          // The host has stepped back, so this window is taking the keyboard;
          // if Windows didn't let it, ask for it.
          setTimeout(() => {
            if (!win || win.isDestroyed()) return
            if (!win.isFocused()) win.focus()
            win.webContents.focus()
          }, 30)
          return
        case 'closeWindow':
          if (win && !win.isDestroyed()) win.close()
          return
        case 'downloaded':
          if (inFolder(event.file, app.getPath('downloads'), path.sep)) downloaded.add(event.file)
          return
      }
    },
    exit(reason: string, ready: boolean, deliberate: boolean) {
      // Ended with the axe: already tidied up (killHost), and not a crash.
      if (deliberate) return
      const had = [...known]
      host = null
      lastLoad = null
      known.clear()
      placed = { projectId: null, at: null }
      monitorsEnded(had)
      const after = afterHostExit({ crashes: hostCrashes, now: Date.now(), deliberate })
      hostCrashes = after.crashes
      fullscreen.clear()
      leaveFullscreen()
      const again = after.retry
      if (!again) {
        logAppError('browser', `the browser host stopped ${hostCrashes.length} times; pages run inside Evani.App until it restarts (${reason})`)
        insideOnly = true
        backend = null
      }
      // It stopped while starting (it never said it was ready; seen once just
      // after the one before was killed): start it once more, a moment later,
      // before telling you.
      if (again && !ready && !retriedStart && had.length) {
        retriedStart = true
        setTimeout(() => {
          if (backend !== self || host) return
          for (const projectId of had) {
            const url = pages.get(projectId)?.url
            try {
              if (url && !known.has(projectId)) self.navigate(projectId, url)
            } catch {
              // Not allowed any more: it stays as it is.
            }
          }
        }, 1000)
        return
      }
      retriedStart = false
      // Its pages are gone: say so (Reload opens them again, in a new host,
      // or inside Evani.App if the host keeps stopping).
      for (const [projectId, page] of pages) {
        if (page.url && !page.killed) onState({ projectId, page: { ...page, loading: false, crashed: true, error: 'The page stopped working. Reload to try again.' } })
      }
    },
    log: (text: string) => logAppError('browser host', text)
  }

  const ensure = (): BrowserHostClient => {
    if (!host) {
      host = startBrowserHost(window, headless, handlers)
      placed = { projectId: null, at: null }
      // Each project's screen size (for all its tabs), then where the page goes.
      for (const [projectId, viewport] of viewports) for (const key of keysOf(projectId)) host.send({ type: 'viewport', projectId: key, viewport })
      layout()
    }
    return host
  }

  // One page at a time, over the window that asked last (a pop-out showing the Browser tab, or this one).
  function layout(): void {
    if (!host || !win || win.isDestroyed()) return
    const first = primarySlot(slots)
    const on = first ? activeKey(first.projectId) : null
    const w = (first && windowById(first.windowId)) || win
    const at = on
      ? hostPlacement({
          visible: w.isVisible() && !w.isMinimized(),
          content: w.getContentBounds(),
          wanted: first?.wanted ?? null,
          zoom: w.webContents.getZoomFactor(),
          fullscreen: fullscreen.has(on),
          hasPage: showsPage(on)
        })
      : null
    if (placed.projectId === on && samePlacement(placed.at, at)) return
    placed = { projectId: on, at }
    host.send({ type: 'place', projectId: on, window: at?.window ?? null, view: at?.view ?? null })
  }

  // The axe, for the whole host: its process (and with it its GPU process)
  // ends now. Not a crash (the client reports it as deliberate). Other
  // projects' pages in it stop too; the next page opened starts a new host.
  function killHost(): void {
    const h = host
    if (!h) return
    const had = [...known]
    host = null
    lastLoad = null
    known.clear()
    placed = { projectId: null, at: null }
    fullscreen.clear()
    leaveFullscreen()
    h.terminate()
    monitorsEnded(had)
    for (const projectId of had) {
      const page = pages.get(projectId)
      if (page?.url && !page.killed) onState({ projectId, page: { ...page, loading: false, crashed: true, error: 'This page stopped along with a page you killed. Reload to open it again.' } })
    }
  }

  const self: Backend = {
    kind: 'host',
    navigate(projectId, url) {
      const reason = blockedReason(url)
      if (reason) throw new Error(reason)
      ensure().send({ type: 'navigate', projectId, url })
      known.add(projectId)
    },
    go(projectId, action) {
      // A page from a host that stopped: Reload opens it again.
      if (!known.has(projectId)) {
        const url = pages.get(projectId)?.url
        if (action === 'reload' && url) self.navigate(projectId, url)
        return
      }
      host?.send({ type: 'go', projectId, action })
    },
    setMode: (projectId, mode) => known.has(projectId) && host?.send({ type: 'mode', projectId, mode }),
    setMarks: (projectId, ids) => known.has(projectId) && host?.send({ type: 'marks', projectId, ids }),
    reveal: (projectId, id) => known.has(projectId) && host?.send({ type: 'reveal', projectId, id }),
    capture: (projectId) => (host && known.has(projectId) ? host.capture(projectId) : Promise.resolve(null)),
    setViewport: (projectId, viewport) => host?.send({ type: 'viewport', projectId, viewport }),
    close(projectId) {
      known.delete(projectId)
      if (fullscreenFor === projectId) windowFullscreen(projectId, false)
      host?.send({ type: 'close', projectId })
    },
    kill(projectId) {
      const h = host
      if (!h || !known.has(projectId)) return
      known.delete(projectId)
      fullscreen.delete(projectId)
      if (fullscreenFor === projectId) windowFullscreen(projectId, false)
      if (killPlan({ otherPages: known.size, gpuCpu: lastLoad?.gpuCpu ?? null, stuck: lastLoad?.stuck }) === 'host') return killHost()
      // Just the page's process; if the host doesn't confirm quickly, it's stuck: the whole host goes.
      void h.kill(projectId, KILL_ANSWER_MS).then((ok) => {
        if (!ok && host === h) killHost()
      })
    },
    async load(projectId) {
      const h = host
      if (!h || !known.has(projectId)) return null
      const load = await h.load(projectId)
      if (host === h) lastLoad = load
      return load
    },
    layout,
    raise: () => host?.send({ type: 'raise' }),
    stop() {
      leaveFullscreen()
      host?.stop()
      host = null
      lastLoad = null
      known.clear()
    },
    metrics: async () => (host ? host.metrics() : null),
    monitor(projectId, on, deep, root) {
      if (host && known.has(projectId)) host.send({ type: 'monitor', projectId, on, deep, root })
      else onUi({ type: 'monitor', status: { state: 'failed', text: 'Open a page first, then turn on Monitor.' }, projectId })
    },
    freeMouse: (why) => host?.send({ type: 'freeMouse', why }),
    agent: (projectId, op) =>
      host && known.has(projectId) ? host.agent(projectId, op) : Promise.resolve({ text: 'No page is open in this project’s Browser tab. Open one first (browser_act with action "go").', isError: true })
  }
  return self
}

// Test instances and diagnostics: the host's processes (CPU, memory), or null
// when pages run inside Evani.App.
export const hostMetrics = () => backend?.metrics() ?? Promise.resolve(null)

// Test instances only: where the pages run and the host's processes (scripts/browser-perf-live.mjs).
// Also what each window shows and a helper's browser_* request (scripts/browser-popout-check.mjs: the Browser tab in a window of its own).
if (headless)
  (globalThis as Record<string, unknown>).__vibedeckBrowserTest = {
    kind: () => backend?.kind ?? null,
    hostMetrics,
    locks: () => [...lockLog],
    locked: () => [...locked],
    windows: () => browserWindowsNow(),
    agent: (projectId: string, op: Record<string, unknown>) => (backend ? backend.agent(activeKey(projectId), op) : Promise.resolve(null))
  }

// "Free my mouse" (freeMouse.ts): every Browser-tab page lets go of the mouse. Returns how many held it.
export function freeBrowserMouse(why: LockReleaseWhy = 'freeMouse'): number {
  const n = locked.size
  backend?.freeMouse(why)
  return n
}

// ---- Evani.App's window ----

export function setBrowserUi(window: BrowserWindow): void {
  win = window
  const layout = () => {
    if (win === window) backend?.layout()
  }
  // Full screen follows the window's size; the host's window follows it everywhere.
  window.on('resize', layout)
  window.on('move', layout)
  window.on('minimize', () => {
    // Minimised: a page can't keep the mouse.
    if (win === window) backend?.freeMouse('minimise')
    layout()
  })
  window.on('restore', layout)
  window.on('maximize', layout)
  window.on('unmaximize', layout)
  window.on('show', layout)
  window.on('hide', layout)
  window.on('enter-full-screen', layout)
  window.on('leave-full-screen', layout)
  // Brought forward (clicked, from the taskbar or tray): the host's window goes back on top of it.
  window.on('focus', () => {
    if (win === window) backend?.raise()
  })
  app.whenReady().then(() => {
    screen.on('display-metrics-changed', layout)
    screen.on('display-added', layout)
    screen.on('display-removed', layout)
  })
  window.on('closed', () => {
    if (win === window) win = null
    if (backend) trail({ type: 'window', what: 'Evani.App’s window closed: its pages close' })
    backend?.stop()
    backend = null
    fullscreen.clear()
    slots = new Map()
  })
}

// A window that can show the Browser tab: the main one, or a pop-out while it's open.
function windowById(id: string): BrowserWindow | null {
  const w = id === MAIN_WINDOW ? win : popoutWindow(id)
  return w && !w.isDestroyed() ? w : null
}

// The window a page is in, if it's one of ours and still open.
function liveWindow(host: BaseWindow | null | undefined): BrowserWindow | null {
  if (!host || host.isDestroyed()) return null
  if (host === win) return win
  const id = popoutOfSender((host as BrowserWindow).webContents)
  return id ? popoutWindow(id) : null
}

// A pop-out that shows the Browser tab: its moves and sizes re-place the page; minimised, the page lets go
// of the mouse; closing, it shows nothing any more and its pages go back to wait in the main window (the
// main window's Browser tab, no longer a placeholder, then shows its page there again).
function watchWindow(windowId: string, w: BrowserWindow): void {
  if (watched.has(w)) return
  watched.add(w)
  const layout = () => backend?.layout()
  for (const name of ['resize', 'move', 'restore', 'maximize', 'unmaximize', 'show', 'hide', 'enter-full-screen', 'leave-full-screen'] as const) w.on(name as 'resize', layout)
  w.on('minimize', () => {
    backend?.freeMouse('minimise')
    layout()
  })
  w.on('focus', () => backend?.raise())
  const gone = () => {
    if (!watched.has(w)) return
    watched.delete(w)
    if (slots.has(windowId)) trail({ type: 'window', what: 'the Browser tab’s own window closed: its pages go back to the main window' })
    slots = withoutWindow(slots, windowId)
    layout()
  }
  // Before it goes (Electron moves its pages out in time; the shell also rescues them itself: guests.rs).
  w.on('close', gone)
  w.on('closed', gone)
}

// Evani.App is quitting: the host goes too (it would anyway when the channel closes).
export function stopBrowser(): void {
  saveTabsNow()
  backend?.stop()
}

// The window is about to reload (a window update, liveUpdate.ts): hide the
// page until the reloaded window places it again. The page itself stays.
export function hideForReload(): void {
  if (!slots.has(MAIN_WINDOW)) return
  slots = withoutWindow(slots, MAIN_WINDOW)
  backend?.layout()
}

// Forget one tab's page here (its view was closed, or is being).
function dropKey(key: string): void {
  pages.delete(key)
  fullscreen.delete(key)
  locked.delete(key)
  lazy.delete(key)
  monitoring.delete(key)
}

// A project went away: its pages (every tab) go too, and so does what was kept of its tabs.
export function closeBrowser(projectId: string): void {
  for (const key of keysOf(projectId)) {
    if (backend && showsPage(key)) trail({ type: 'close', key })
    backend?.close(key)
    dropKey(key)
  }
  strips.delete(projectId)
  viewports.delete(projectId)
  delete savedTabs()[projectId]
  saveTabsNow()
  if (shownAnywhere(slots, projectId)) {
    slots = withoutProject(slots, projectId)
    backend?.layout()
  }
}

// ---- Tabs: open, close, switch ----

// Seed a new page's screen size (the project's, for all its tabs).
function seedViewport(projectId: string, key: string): void {
  const viewport = viewports.get(projectId)
  if (viewport && backend) backend.setViewport(key, viewport)
}

// A new tab (blank, or opening `url`), right after `after` (else at the end),
// shown unless activate is false. Throws TABS_FULL_TEXT at the cap, or why the
// address can't open. The caller decides whether it may open at all (the user's
// own clicks always may; an agent's go through browserSites.ts first).
export function openTab(projectId: string, url: string | null, o: { after?: string; activate?: boolean } = {}): { tabId: string; key: string } {
  findProject(projectId) // only projects you've added get pages
  let target: string | null = null
  if (url) {
    const result = normalizeAddress(url)
    if ('error' in result) throw new Error(result.error)
    target = result.url
  }
  const added = addTab(stripOf(projectId), o)
  if ('error' in added) throw new Error(added.error)
  const key = pageKey(projectId, added.id)
  strips.set(projectId, added.strip)
  pages.set(key, { ...EMPTY_PAGE })
  seedViewport(projectId, key)
  trail({ type: 'open', key, url: target })
  if (target) {
    try {
      pickBackend().navigate(key, target)
      pages.set(key, { ...EMPTY_PAGE, url: target, loading: true })
    } catch (e) {
      onUi({ type: 'blocked', text: (e as Error).message, projectId: key })
    }
  }
  tabsChanged(projectId)
  return { tabId: added.id, key }
}

// Close a tab: its page (and its view in Evani.App's window or the host) is
// destroyed. Closing the last tab leaves one fresh, blank tab.
export function closeTab(projectId: string, tabId: string): boolean {
  const strip = strips.get(projectId)
  if (!strip?.ids.includes(tabId)) return false
  const key = pageKey(projectId, tabId)
  trail({ type: 'close', key })
  backend?.close(key)
  dropKey(key)
  const { strip: next, fresh } = removeTab(strip, tabId)
  strips.set(projectId, next)
  if (fresh) {
    const freshKey = pageKey(projectId, fresh)
    pages.set(freshKey, { ...EMPTY_PAGE })
    seedViewport(projectId, freshKey)
  }
  if (shownAnywhere(slots, projectId)) wake(pageKey(projectId, next.active))
  tabsChanged(projectId)
  return true
}

// Show another tab. Its page isn't reloaded: it was only hidden.
export function switchTab(projectId: string, tabId: string): boolean {
  const strip = stripOf(projectId)
  if (!strip.ids.includes(tabId)) return false
  if (strip.active !== tabId) {
    strips.set(projectId, selectTab(strip, tabId))
    if (shownAnywhere(slots, projectId)) wake(pageKey(projectId, tabId))
  }
  tabsChanged(projectId)
  return true
}

// Ctrl+Tab (1) and Ctrl+Shift+Tab (-1).
export function cycle(projectId: string, dir: 1 | -1): void {
  const strip = stripOf(projectId)
  const next = cycleTab(strip, dir)
  if (next.active !== strip.active) switchTab(projectId, next.active)
}

// An address from elsewhere in Evani.App (Open in Browser in the chat, App
// Studio): into the active tab when it's blank, else a new tab after it.
export async function openFromElsewhere(rawProjectId: unknown, url: unknown): Promise<BrowserPageState> {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) throw new Error('No project.')
  const strip = stripOf(projectId)
  const key = activeKey(projectId)
  if (!pages.get(key)?.url && !lazy.has(key)) return navigate(projectId, url)
  const { key: opened } = openTab(projectId, String(url ?? ''), { after: strip.active })
  return pages.get(opened) ?? { ...EMPTY_PAGE }
}

// ---- The window's tab requests ----

function tabArgs(rawProjectId: unknown, rawTab?: unknown): { projectId: string; tabId: string | null } | null {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return null
  return { projectId, tabId: typeof rawTab === 'string' ? tabByRef(stripOf(projectId), rawTab) : null }
}

// ---- The browser_* tools' tab actions (browserSites.ts runs the checks first) ----

// The project's tab ids, left to right (browserSites.ts: which tabs an agent's step opened).
export const tabIds = (projectId: string): string[] => [...stripOf(projectId).ids]

export function listTabsText(projectId: string): string {
  const { active, tabs } = tabsMessage(projectId)
  const lines = tabs.map((t, i) => {
    const page = t.page
    const where = page.url || '(blank)'
    const title = page.title?.trim() ? ` "${page.title.trim().slice(0, 120)}"` : ''
    return `${t.id === active ? '*' : ' '} ${i + 1}. [${t.id}]${title} ${where}${lazy.has(pageKey(projectId, t.id)) ? ' (not loaded yet)' : ''}`
  })
  return `${tabs.length} tab${tabs.length === 1 ? '' : 's'} in this project's Browser tab (* = the active tab, which the other browser_* calls use):\n${lines.join('\n')}`
}

export function agentNewTab(projectId: string, url: string | null): { text: string; isError?: boolean } {
  try {
    const { tabId } = openTab(projectId, url, { after: stripOf(projectId).active })
    const n = stripOf(projectId).ids.indexOf(tabId) + 1
    return { text: `Opened tab ${n} [${tabId}]${url ? ` on ${url}` : ' (blank)'}. It is now the active tab.` }
  } catch (e) {
    return { text: (e as Error).message, isError: true }
  }
}

export function agentSwitchTab(projectId: string, ref: unknown): { text: string; isError?: boolean } {
  const tabId = tabByRef(stripOf(projectId), ref)
  if (!tabId) return { text: `There's no tab ${String(ref)}. ${listTabsText(projectId)}`, isError: true }
  switchTab(projectId, tabId)
  return { text: `Tab ${stripOf(projectId).ids.indexOf(tabId) + 1} [${tabId}] is now the active tab.` }
}

export function agentCloseTab(projectId: string, ref: unknown): { text: string; isError?: boolean } {
  const tabId = ref === undefined || ref === null || ref === '' ? stripOf(projectId).active : tabByRef(stripOf(projectId), ref)
  if (!tabId) return { text: `There's no tab ${String(ref)}. ${listTabsText(projectId)}`, isError: true }
  closeTab(projectId, tabId)
  return { text: `Closed tab [${tabId}]. ${listTabsText(projectId)}` }
}

// ---- Requests from the window ----

// The project whose tab a window shows and where its page goes; null bounds: hidden (a late "hide" from a
// project that window no longer shows changes nothing). `windowId`: the window that asked (MAIN_WINDOW, or a
// pop-out's id: the Browser tab in a window of its own).
export function setBounds(rawProjectId: unknown, raw: unknown, windowId: string = MAIN_WINDOW): void {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return
  const w = windowById(windowId)
  if (!w) return // a window that's gone (its last message)
  const before = slots.get(windowId)
  const next = setSlot(slots, windowId, projectId, parseBounds(raw), ++slotSeq)
  if (!next) return
  slots = next
  if (windowId !== MAIN_WINDOW) watchWindow(windowId, w)
  // Shown or hidden (not every move of its place): a step for the trail.
  const now = slots.get(windowId)
  const wasOn = !!(before?.shown && before.wanted)
  const isOn = !!(now?.shown && now.wanted)
  if (wasOn !== isOn || (isOn && now?.shown !== before?.shown)) trail({ type: 'shown', key: isOn ? activeKey(projectId) : null })
  // Shown: its active tab loads now if it was reopened after a restart.
  if (isOn) wake(activeKey(projectId))
  backend?.layout()
}

// Test instances and diagnostics: what each window shows.
export function browserWindowsNow(): { windowId: string; shown: string | null; onScreen: boolean }[] {
  return [...slots].map(([windowId, s]) => ({ windowId, shown: s.shown, onScreen: !!(s.shown && s.wanted) }))
}
export const browserOnScreen = (): boolean => anyOnScreen(slots)

// The screen size is the project's: every one of its tabs uses it.
export function setViewport(rawProjectId: unknown, raw: unknown): void {
  const projectId = splitPageKey(rawProjectId)?.projectId
  if (!projectId) return
  const next = parseViewport(raw)
  if (JSON.stringify(viewports.get(projectId) ?? FIT_VIEWPORT) === JSON.stringify(next)) return
  viewports.set(projectId, next)
  const device = emulatedScreen(next)
  trail({ type: 'viewport', projectId, size: device ? `${device.name} ${device.width}×${device.height}` : 'fit to panel' })
  for (const key of keysOf(projectId)) backend?.setViewport(key, next)
}

export async function navigate(rawProjectId: unknown, input: unknown): Promise<BrowserPageState> {
  const at = resolve(rawProjectId)
  if (!at) throw new Error('No project.')
  findProject(at.projectId) // only projects you've added get a page
  const result = normalizeAddress(String(input ?? ''))
  if ('error' in result) throw new Error(result.error)
  lazy.delete(at.key)
  trail({ type: 'navigate', key: at.key, url: result.url })
  pickBackend().navigate(at.key, result.url)
  const page = { ...(pages.get(at.key) ?? EMPTY_PAGE), url: result.url, error: undefined, loading: true, crashed: false, killed: false }
  pages.set(at.key, page)
  scheduleSave()
  backend?.layout()
  return page
}

const ACTIONS = ['back', 'forward', 'reload', 'stop'] as const
export function go(rawProjectId: unknown, action: unknown): void {
  const at = resolve(rawProjectId)
  if (!at || !ACTIONS.includes(action as (typeof ACTIONS)[number])) return
  const { key } = at
  // A tab reopened after a restart that hasn't loaded yet: Reload loads it.
  if (lazy.has(key)) {
    if (action === 'reload') wake(key)
    return
  }
  const page = pages.get(key)
  if (!page?.url) return
  // After the axe there's no page: Reload opens it again, in a fresh process.
  if (page.killed) {
    if (action === 'reload') void navigate(key, page.url).catch((e) => onUi({ type: 'blocked', text: (e as Error).message, projectId: key }))
    return
  }
  trail({ type: 'go', key, action: String(action) })
  pickBackend().go(key, action as (typeof ACTIONS)[number])
}

// The axe (Kill page): the page stops now and its memory and graphics are
// freed, even if it's stuck. The tab says so at once; nothing here waits on the page.
export function kill(rawProjectId: unknown): void {
  const at = resolve(rawProjectId)
  const page = at ? pages.get(at.key) : undefined
  if (!at || !page?.url || page.killed || lazy.has(at.key)) return
  trail({ type: 'kill', key: at.key })
  onState({ projectId: at.key, page: killedPage(page) })
  backend?.kill(at.key)
}

// How heavy the project's (active) page is now (null: no page, or not known).
export async function pageLoad(rawProjectId: unknown): Promise<PageLoad | null> {
  const at = resolve(rawProjectId)
  if (!at || !showsPage(at.key) || !backend) return null
  return backend.load(at.key).catch(() => null)
}

// Every page open in the Browser tab, every tab (their addresses), for keeping
// their dev servers when the session that started them ends (processJob.ts).
export function openPageUrls(): string[] {
  return [...pages.values()].map((p) => p.url).filter((u): u is string => !!u)
}

export function pageState(rawProjectId: unknown): BrowserPageState {
  const at = resolve(rawProjectId)
  return (at && pages.get(at.key)) || { ...EMPTY_PAGE }
}

export function setMode(rawProjectId: unknown, raw: unknown): void {
  const at = resolve(rawProjectId)
  if (at) backend?.setMode(at.key, parseMode(raw))
}

export function setMarks(rawProjectId: unknown, raw: unknown): void {
  const at = resolve(rawProjectId)
  if (at) backend?.setMarks(at.key, parseIds(raw))
}

export function reveal(rawProjectId: unknown, id: unknown): void {
  const at = resolve(rawProjectId)
  if (at && typeof id === 'string' && id.length <= 40) backend?.reveal(at.key, id)
}

// The visible page, without the overlay, plus where each mark is.
export async function capture(rawProjectId: unknown): Promise<BrowserCapture | null> {
  const at = resolve(rawProjectId)
  if (!at || !pages.get(at.key)?.url || lazy.has(at.key) || !backend) return null
  const key = at.key
  trail({ type: 'capture', key, phase: 'start' })
  try {
    const shot = await backend.capture(key)
    trail(shot ? { type: 'capture', key, phase: 'done', size: { width: shot.width, height: shot.height } } : { type: 'capture', key, phase: 'none' })
    return shot
  } catch (e) {
    trail({ type: 'capture', key, phase: 'failed' })
    throw e
  }
}

// ---- The browser_* tools (browserTool.ts; the site was already allowed: browserSites.ts) ----

// One helper request on the project's active page (browserAgent.ts runs it where the page is).
export async function agentOp(rawProjectId: unknown, op: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const at = resolve(rawProjectId)
  if (at) wake(at.key)
  if (!at || !showsPage(at.key) || !backend) return { text: 'No page is open in this project’s Browser tab. Open one first (browser_act with action "go").', isError: true }
  trail({ type: 'helper', key: at.key, op: String(op.op ?? op.action ?? 'request') })
  return backend.agent(at.key, op)
}

// A helper picked the screen size (browser_emulate): the pages change and the tab's picker follows.
export function emulate(rawProjectId: unknown, raw: unknown): BrowserViewport | null {
  const projectId = splitPageKey(rawProjectId)?.projectId
  if (!projectId) return null
  const next = parseViewport(raw)
  setViewport(projectId, next)
  onUi({ type: 'viewport', viewport: next, projectId })
  return next
}

// Monitor: start or stop watching the project's active page; the packet goes into
// <project>/.vibedeck/monitor/ (monitor.ts). deep: a Deep record too (or now).
export function monitor(rawProjectId: unknown, on: unknown, deep: unknown): void {
  const at = resolve(rawProjectId)
  if (!at) return
  const { key } = at
  const project = findProject(at.projectId)
  const root = path.join(project.path, '.vibedeck', 'monitor')
  if (on === true && !showsPage(key)) return onUi({ type: 'monitor', status: { state: 'failed', text: 'Open a page first, then turn on Monitor.' }, projectId: key })
  if (on !== true && !monitoring.has(key)) return
  if (on === true && !monitoring.has(key)) onUi({ type: 'monitor', status: { state: 'starting' }, projectId: key })
  trail({ type: 'monitor', key, on: on === true })
  pickBackend().monitor(key, on === true, deep === true, root)
}

// Monitor's last status for a project's active page while it runs (browser_monitor), or null.
export const monitorStatus = (projectId: string): MonitorStatus | null => {
  const at = resolve(projectId)
  return (at && monitoring.get(at.key)) ?? null
}

// Show a monitor packet's folder (only a packet's own name, in that project's monitor folder).
export async function monitorOpen(rawProjectId: unknown, name: unknown): Promise<boolean> {
  const projectId = splitPageKey(rawProjectId)?.projectId
  if (!projectId || typeof name !== 'string' || packetTime(name) === null) return false
  const dir = path.join(findProject(projectId).path, '.vibedeck', 'monitor', name)
  if (!fs.existsSync(dir)) return false
  return (await shell.openPath(dir)) === ''
}

// The message to the project's orchestrator: through the queue (sent now if
// it's free, else when its turn ends), never through the prompt engineer.
// `rawExtra`: pictures you attached in the Send bar, after the marks' screenshot.
export async function sendMarkup(projectId: unknown, text: unknown, rawImage: unknown, rawExtra?: unknown): Promise<{ queued: boolean }> {
  const project = findProject(splitPageKey(projectId)?.projectId ?? String(projectId))
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE) throw new Error('Nothing to send.')
  const image = parseImage(rawImage)
  const extra = checkImages(rawExtra)
  if (!chat.chatStatus(project.id).open) await chat.openChat(project)
  const result = await queue.submit(project.id, text, [...(image ? [image] : []), ...extra], 'queue')
  return { queued: result.chat.some((m) => m.text === text) }
}

export function openExternal(url: unknown): void {
  const u = String(url ?? '')
  if (/^https?:\/\//i.test(u) && !blockedReason(u)) void shell.openExternal(u)
}

export function showDownload(file: unknown): void {
  if (typeof file === 'string' && downloaded.has(file)) shell.showItemInFolder(file)
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void
type HandleFrom = (channel: string, fn: (sender: WebContents, ...args: any[]) => unknown) => void

export function registerBrowser(handle: Handle, handleFrom: HandleFrom): void {
  // Keyed by the window that asked: the main window, or a pop-out showing the Browser tab.
  handleFrom('browser:bounds', (sender: WebContents, projectId: unknown, bounds: unknown) => setBounds(projectId, bounds, popoutOfSender(sender) ?? MAIN_WINDOW))
  handle('browser:navigate', (projectId: unknown, url: unknown) => navigate(projectId, url))
  handle('browser:go', (projectId: unknown, action: unknown) => go(projectId, action))
  handle('browser:kill', (projectId: unknown) => kill(projectId))
  handle('browser:load', (projectId: unknown) => pageLoad(projectId))
  handle('browser:state', (projectId: unknown) => pageState(projectId))
  handle('browser:mode', (projectId: unknown, next: unknown) => setMode(projectId, next))
  handle('browser:marks', (projectId: unknown, ids: unknown) => setMarks(projectId, ids))
  handle('browser:reveal', (projectId: unknown, id: unknown) => reveal(projectId, id))
  handle('browser:capture', (projectId: unknown) => capture(projectId))
  handle('browser:send', (projectId: unknown, text: unknown, image: unknown, extra: unknown) => sendMarkup(projectId, text, image, extra))
  handle('browser:openExternal', (url: unknown) => openExternal(url))
  handle('browser:showDownload', (file: unknown) => showDownload(file))
  handle('browser:viewport', (projectId: unknown, viewport: unknown) => setViewport(projectId, viewport))
  handle('browser:monitor', (projectId: unknown, on: unknown, deep: unknown) => monitor(projectId, on, deep))
  handle('browser:monitorOpen', (projectId: unknown, name: unknown) => monitorOpen(projectId, name))
  // Tabs (the window's strip, its "+" and ×, Ctrl+T/W/Tab inside the Browser tab):
  // the user's own, so never gated. An agent's go through browserSites.ts.
  handle('browser:tabs', (projectId: unknown) => {
    const projectId2 = parseProjectId(projectId)
    return projectId2 ? tabsMessage(projectId2) : null
  })
  handle('browser:tabNew', (projectId: unknown, url: unknown) => {
    const a = tabArgs(projectId)
    if (!a) return null
    return openTab(a.projectId, typeof url === 'string' && url.trim() ? url : null, { after: stripOf(a.projectId).active }).tabId
  })
  handle('browser:tabClose', (projectId: unknown, tabId: unknown) => {
    const a = tabArgs(projectId, tabId)
    return a?.tabId ? closeTab(a.projectId, a.tabId) : false
  })
  handle('browser:tabSelect', (projectId: unknown, tabId: unknown) => {
    const a = tabArgs(projectId, tabId)
    return a?.tabId ? switchTab(a.projectId, a.tabId) : false
  })
  handle('browser:tabCycle', (projectId: unknown, dir: unknown) => {
    const a = tabArgs(projectId)
    if (a) cycle(a.projectId, dir === -1 ? -1 : 1)
  })
  handle('browser:openFromElsewhere', (projectId: unknown, url: unknown) => openFromElsewhere(projectId, url))
}
