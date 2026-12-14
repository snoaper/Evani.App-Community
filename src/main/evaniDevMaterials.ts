// The Evani.dev tab's material library (src/shared/evaniDevMaterials.ts): Evani.Dev's material viewer
// in its own page, drawn in the game's place while it is open. Only the toolbar's "Open material
// library" opens it (never by itself); "Close material library" unloads it completely:
//
//   - what it shows: the Evani Library from the one copy every project shares (src/main/evaniLibrary.ts,
//     downloaded from the website). Open checks for a newer one; with nothing saved yet it downloads at
//     full speed first (Close stops the wait, not the download). Only when no library is saved does it
//     fall back to a developer build of the viewer on this PC (findMaterials); with neither, a calm note
//     says why (offline, or the library arrives in a future update), never an error;
//   - the page: removed from the window and its WebContents closed, so its renderer process, its
//     graphics (WebGPU) context, its timers and its memory go with it;
//   - the files: served by Evani.App itself (evaniDevMaterialsCore.ts serveMaterials, 127.0.0.1, a
//     free port), no child process, so nothing is left behind and no worker's session can end it.
//     Close stops the server and every open connection.
//
// Evani.commons' Load in Evani.dev (commonsLoadCore.ts) uses the same page for its preview: open({ folder, label }) serves
// that built folder instead of the library (source 'commons'), and setParams sets the item's live params on the page once
// the engine there is up (window.__engine.paramSet, as the server check's shoot sets them). Close unloads it the same way.
//
// It also closes by itself when the Evani.dev tab leaves the screen, when Evani.App's window closes
// and when Evani.App quits (stopEvaniDev), so it never runs unseen.
//
// The page is locked down like the game's: sandbox, no Node, no preload, no other pages or windows,
// no downloads or file:// (the Evani.dev session's refusals), no mouse lock, silent unless shown.

import type { BrowserWindow, Session, WebContents, WebContentsView, WebPreferences } from 'electron'
import { audible, syncAudio } from '../shared/hiddenAudio'
import { MATERIALS_CLOSED, libraryOpenNote, materialsOn, type MaterialsView } from '../shared/evaniDevMaterials'
import { LOADING_PATH, loadingScreenHtml, stageWithin, type LoadStage } from '../shared/loadingScreen'
import { findMaterials, serveLibrary, serveLoading, serveMaterials, type LibraryFiles, type MaterialsServer } from './evaniDevMaterialsCore'
import type { EvaniLibrary } from './evaniLibraryCore'

// The shared library as the button uses it (evaniLibrary(); tests pass a stand-in).
export type MaterialsLibrary = LibraryFiles & Pick<EvaniLibrary, 'check'>

export interface MaterialsDeps {
  win(): BrowserWindow | null
  session(): Session
  // Where the page goes now (window pixels), or null: its tab is off screen.
  box(): { x: number; y: number; width: number; height: number } | null
  roots(): string[] // the engine folders to look in, best first
  changed(): void // tell the window, and place the game's page again (it hides while the library shows)
  lockDown(wc: WebContents): void // Evani.App's own channels refuse the page
  makeView(webPreferences: WebPreferences): WebContentsView // new WebContentsView (tests pass a stand-in)
  library?(): MaterialsLibrary | null // the shared Evani Library (none: only a developer build can open)
  headless: boolean
}

export type CloseWhy = 'button' | 'tab' | 'window' | 'quit' | 'error' | 'preview'

// What Load in Evani.dev shows instead of the library: a built folder (index.html inside) and its words for the tooltip.
export interface PreviewSource {
  folder: string
  label: string
}

export const PARAMS_WAIT_MS = 120_000 // the first start of a big build compiles its shaders
const PARAMS_POLL_MS = 500
const START_POLL_MS = 250
// The two words the library page gives its host (Evani.Dev's contract note for-evani-app-2.md section 9).
const START_SIGNALS_SCRIPT = '({opened:window.__evaniStartOpened,missing:window.__evaniStartMissing})'

// The page script that sets one param (only checked names and values reach it: commonsLoadCore.ts readPlan).
export const paramSetScript = (k: string, v: number | string): string => `(function(){var e=window.__engine;if(!e||typeof e.paramSet!=='function')return false;try{var r=e.paramSet(${JSON.stringify(k)},${JSON.stringify(v)});return r!==false}catch(_){return false}})()`
export const PARAMS_READY_SCRIPT = `!!(window.__engine&&typeof window.__engine.paramSet==='function')`

export function createMaterials(d: MaterialsDeps) {
  let state: MaterialsView = MATERIALS_CLOSED
  let page: WebContentsView | null = null
  let server: MaterialsServer | null = null
  let epoch = 0 // an open that began before a close drops its result
  const alive = (v: WebContentsView | null): v is WebContentsView => !!v && !v.webContents.isDestroyed()

  const set = (next: MaterialsView) => {
    state = next
    d.changed()
  }

  // Everything it holds goes now: the page (its process and graphics) and the server (its port and connections).
  function release(): Promise<void> {
    const v = page
    page = null
    if (v) {
      try {
        const w = d.win()
        if (w && !w.isDestroyed()) w.contentView.removeChildView(v)
      } catch {
        // The window is going: its pages go with it.
      }
      try {
        if (!v.webContents.isDestroyed()) {
          syncAudio(v.webContents, false)
          v.webContents.close()
        }
      } catch {
        // Already gone.
      }
    }
    const s = server
    server = null
    return s ? s.stop() : Promise.resolve()
  }

  function fail(message: string): void {
    epoch++
    void release()
    set({ state: 'error', error: message })
  }

  function wire(wc: WebContents, origin: string): void {
    d.lockDown(wc)
    const ours = (url: string) => {
      try {
        return new URL(url).origin === origin
      } catch {
        return false
      }
    }
    wc.on('will-attach-webview', (event) => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (event) => {
      if (!ours(event.url)) event.preventDefault()
    })
    wc.on('will-redirect', (event) => {
      if (!ours(event.url)) event.preventDefault()
    })
    wc.on('will-frame-navigate', (event) => {
      if (!event.isMainFrame && !ours(event.url) && !event.url.startsWith('about:')) event.preventDefault()
    })
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })
    // Shown as soon as its page starts (the viewer says "Preparing materials…" itself while it loads).
    wc.on('dom-ready', () => {
      if (page?.webContents === wc && state.state === 'opening') set({ ...state, state: 'open' })
    })
    wc.on('did-fail-load', (_event, code, desc, _url, isMainFrame) => {
      if (isMainFrame && code !== -3 && page?.webContents === wc) fail(`The material library didn’t load (${desc || `error ${code}`}). Press Open material library to try again.`)
    })
    wc.on('render-process-gone', () => {
      if (page?.webContents === wc) fail('The material library stopped working (its page closed). Press Open material library to start it again.')
    })
  }

  async function open(preview?: PreviewSource): Promise<MaterialsView> {
    if (preview && (materialsOn(state) || page || server)) await close('preview')
    if (materialsOn(state)) return state
    const mine = ++epoch
    const lib = preview ? null : (d.library?.() ?? null)
    if (preview) {
      set({ state: 'opening' })
    } else if (lib && !lib.view().ready) {
      // Nothing complete saved yet: download it now, at full speed (the slot shows the progress line).
      set({ state: 'opening', preparing: true })
      try {
        await lib.check({ foreground: true, reason: 'Open' })
      } catch {
        // Its view says why.
      }
      if (mine !== epoch) return state // closed while it downloaded
    } else {
      set({ state: 'opening' })
      // Looks for a newer library; the saved one opens meanwhile.
      if (lib) void lib.check({ reason: 'Open' }).catch(() => {})
    }
    const saved = lib && lib.view().ready ? lib.manifest() : null
    const folder = preview ? preview.folder : saved ? null : findMaterials(d.roots())
    if (!saved && !folder) {
      set({ state: 'unavailable', note: libraryOpenNote(lib?.view()) })
      return state
    }
    const what: Pick<MaterialsView, 'folder' | 'source'> = preview
      ? { source: 'commons', folder: preview.label }
      : saved
      ? { source: 'library', folder: `the Evani Library saved on this computer (version ${saved.rev}), shared by every project` }
      : { source: 'developer', folder: `a developer build of the viewer: ${folder}` }
    let s: MaterialsServer
    try {
      s = saved && lib ? await serveLibrary(lib) : await serveMaterials(folder!)
    } catch (e) {
      if (mine === epoch) set({ state: 'error', error: `Evani.App couldn’t serve the ${preview ? 'preview' : 'material library'} (${(e as Error)?.message ?? e}).` })
      return state
    }
    if (mine !== epoch) {
      await s.stop() // closed while it started
      return state
    }
    const w = d.win()
    if (!w || w.isDestroyed()) {
      await s.stop()
      set({ state: 'error', error: 'Evani.App’s window isn’t open.' })
      return state
    }
    mount(w, s, what, s.url)
    return state
  }

  // The page in its own view over the game's place, loading `url` from the server `s` (open and openLoading).
  function mount(w: BrowserWindow, s: MaterialsServer, what: Pick<MaterialsView, 'folder' | 'source'>, url: string, background = '#000000'): void {
    server = s
    const v = d.makeView({
      session: d.session(),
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
    })
    v.setBackgroundColor(background)
    v.setVisible(false)
    syncAudio(v.webContents, false) // silent until it's shown (place)
    w.contentView.addChildView(v)
    page = v
    state = { state: 'opening', ...what }
    wire(v.webContents, new URL(s.url).origin)
    d.changed()
    v.webContents.loadURL(url).catch(() => {
      // did-fail-load says why (a load stopped by Close is not a failure).
    })
  }

  // ---- Load in Evani.dev's loading screen (commonsLoadCore.ts, src/shared/loadingScreen.ts) ----
  // At the click: the Evani loading screen in the game's place, served by this process alone (no library, file or network
  // needed), so it is on screen within milliseconds. What was open (the library, an earlier preview) gives the slot back.
  // The library's own page then takes its place on the same address (goTo), and Close unloads it as usual.
  let loadingTitle = ''
  async function openLoading(title: string): Promise<MaterialsView> {
    if (materialsOn(state) || page || server) await close('preview')
    const mine = ++epoch
    loadingTitle = title
    set({ state: 'opening' })
    const w = d.win()
    if (!w || w.isDestroyed()) {
      set({ state: 'error', error: 'Evani.App’s window isn’t open.' })
      return state
    }
    let s: MaterialsServer
    try {
      s = await serveLoading(d.library?.() ?? null, () => loadingScreenHtml(loadingTitle))
    } catch (e) {
      if (mine === epoch) set({ state: 'error', error: `Evani.App couldn’t show the loading screen (${(e as Error)?.message ?? e}).` })
      return state
    }
    if (mine !== epoch) {
      await s.stop() // closed while it started
      return state
    }
    mount(w, s, { source: 'commons', folder: `a preview of “${loadingTitle}” from Evani.commons` }, new URL(LOADING_PATH.slice(1), s.url).href, '#fff4d6')
    return state
  }

  // The loading screen's stage and its one plain error line (a no-op once another page has taken its place).
  const tell = (js: string): void => {
    if (alive(page)) void page.webContents.executeJavaScript(js).catch(() => {})
  }
  const loadingStage = (stage: LoadStage, within?: number, line?: string): void =>
    tell(`window.__evaniLoad&&window.__evaniLoad.stage(${JSON.stringify(stage)},${JSON.stringify(stageWithin(within))},${JSON.stringify(line ?? null)})`)
  const loadingError = (line: string): void => tell(`window.__evaniLoad&&window.__evaniLoad.error(${JSON.stringify(line)})`)

  // The library's page in the loading screen's place, at its start address (query: "open=<id>" or "asset=<key>"); true when
  // it was asked to load. The same server and origin, so nothing else about the page changes.
  function goTo(query: string): boolean {
    if (!alive(page) || !server || state.state === 'error') return false
    page.webContents.loadURL(query ? `${server.url}?${query}` : server.url).catch(() => {
      // did-fail-load says why.
    })
    page.setBackgroundColor('#000000')
    return true
  }

  // Has the library page opened what it was asked to? The viewer sets window.__evaniStartOpened to the id once that row is
  // open (Evani.Dev's contract note, section 9); a page that ignored the address never does, and is never reported as loaded.
  async function startOpened(ids: string[], waitMs: number): Promise<boolean> {
    const mine = epoch
    const end = Date.now() + waitMs
    for (;;) {
      if (mine !== epoch || !alive(page) || state.state === 'error') return false
      const got = (await page.webContents.executeJavaScript(START_SIGNALS_SCRIPT).catch(() => null)) as { opened?: unknown; missing?: unknown } | null
      if (got && typeof got.opened === 'string' && ids.includes(got.opened)) return true
      // The viewer (Evani.Dev's load-open fix, 2026-11-18) says at once when this library doesn't carry the item or can't open
      // it yet: no waiting out the clock for it.
      if (got && typeof got.missing === 'string' && ids.includes(got.missing)) return false
      if (Date.now() >= end) return false
      await new Promise((r) => setTimeout(r, START_POLL_MS))
    }
  }

  async function close(why: CloseWhy = 'button'): Promise<MaterialsView> {
    if (state.state === 'closed' && !page && !server) return state
    epoch++
    const ended = release()
    if (why !== 'quit' && why !== 'window') console.log(`[evani-dev] material library closed (${why})`)
    state = MATERIALS_CLOSED
    if (why !== 'quit') d.changed()
    await ended
    return state
  }

  // The item's live params on the open page, once its engine is up (Load in Evani.dev). Waits for the page to expose
  // window.__engine.paramSet (up to PARAMS_WAIT_MS); a close meanwhile ends the wait.
  async function setParams(params: Record<string, number | string>, waitMs = PARAMS_WAIT_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
    const mine = epoch
    const keys = Object.keys(params)
    const end = Date.now() + waitMs
    for (;;) {
      if (mine !== epoch || !alive(page)) return { ok: false, reason: 'it was closed before it was ready' }
      if (state.state === 'error') return { ok: false, reason: state.error ?? 'its page didn’t load' }
      const ready = await page.webContents.executeJavaScript(PARAMS_READY_SCRIPT).catch(() => false)
      if (ready === true) break
      if (Date.now() >= end) return keys.length ? { ok: false, reason: 'its engine didn’t start in time, so its view couldn’t be set' } : { ok: true }
      await new Promise((r) => setTimeout(r, PARAMS_POLL_MS))
    }
    const missed: string[] = []
    for (const k of keys) {
      if (mine !== epoch || !alive(page)) return { ok: false, reason: 'it was closed before its view was set' }
      const ok = await page.webContents.executeJavaScript(paramSetScript(k, params[k])).catch(() => false)
      if (ok !== true) missed.push(k)
    }
    return missed.length ? { ok: false, reason: `its view couldn’t be set (${missed.slice(0, 4).join(', ')})` } : { ok: true }
  }

  // Called whenever the tab's page is placed (evaniDev.ts applyBounds). The library shows only while
  // its tab is on screen; it is heard only then.
  function place(): void {
    if (!alive(page)) return
    const w = d.win()
    if (!w || w.isDestroyed()) return
    const box = d.box()
    if (box) page.setBounds(box)
    page.setVisible(!!box)
    syncAudio(page.webContents, audible({ shown: !!box, window: w, headless: d.headless }))
  }

  return {
    view: (): MaterialsView => state,
    on: (): boolean => materialsOn(state),
    open,
    openLoading,
    loadingStage,
    loadingError,
    goTo,
    startOpened,
    close,
    place,
    setParams,
    // The window closed: its pages are gone with it; only the server is left to stop.
    windowClosed: () => void close('window'),
    // Test instances only (scripts/evanidev-matlib-check.mjs).
    test: {
      page: () => (alive(page) ? page : null),
      server: () => server,
      webContentsId: () => (alive(page) ? page.webContents.id : null),
      osPid: () => (alive(page) ? page.webContents.getOSProcessId() : null)
    }
  }
}

export type Materials = ReturnType<typeof createMaterials>
