// The main window (Electron's first BrowserWindow, its webContents), ipcMain
// and nativeTheme: stage 1's bridge, kept working by the foundation. A second
// BrowserWindow is views.cjs's (ctx.secondaryWindow), and so are the main
// window's contentView (ctx.contentViewOf) and session (ctx.defaultSession). The shell's side is
// window.rs and bridge.rs; the page's is renderer-bridge.js.
//
// For sidecar-boot.cjs (electron.__shell): invoke, send, windowEvent, osTheme.

'use strict'
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { helperGoneOf } = require('./processGone.cjs')

const preventable = () => ({ defaultPrevented: false, preventDefault() {} })

function install(ctx) {
  const { bridge, note, partial, recorder } = ctx

  // ---- ipcMain ----

  const handlers = new Map()
  const ipcEvents = new EventEmitter()
  ipcEvents.setMaxListeners(500)
  const ipcMain = Object.assign(ipcEvents, {
    handle: (channel, fn) => {
      if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
      handlers.set(channel, fn)
    },
    handleOnce: (channel, fn) => handlers.set(channel, (...a) => (handlers.delete(channel), fn(...a))),
    removeHandler: (channel) => handlers.delete(channel)
  })

  // ---- Theme ----

  const theme = new EventEmitter()
  let dark = process.env.EVANI_SHELL_DARK === '1'
  let themeSource = 'system'
  // defineProperties, not Object.assign: assign would copy the getters' values
  // once and drop the setter, so setting themeSource would change nothing.
  const nativeTheme = Object.defineProperties(theme, Object.getOwnPropertyDescriptors({
    get shouldUseDarkColors() {
      return themeSource === 'dark' || (themeSource === 'system' && dark)
    },
    get themeSource() {
      return themeSource
    },
    set themeSource(v) {
      if (themeSource === v) return
      themeSource = v
      // The page's prefers-color-scheme follows it, as in Electron (the shell sets the window's theme).
      bridge.send({ t: 'theme-source', value: String(v) })
      theme.emit('updated')
    },
    shouldUseHighContrastColors: false,
    shouldUseInvertedColorScheme: false
  }))
  function osTheme(isDark) {
    if (dark === isDark) return
    dark = isDark
    theme.emit('updated')
  }

  // ---- The window ----

  let theWindow = null
  const allContents = []
  class WebContents extends EventEmitter {
    constructor(win) {
      super()
      this.setMaxListeners(200)
      this.id = allContents.length + 1
      this.win = win
      this.url = ''
      this.ipc = new EventEmitter()
      this._keepRunning = false // backgroundThrottling: false (setBackgroundThrottling)
    }
    // The default session (views.cjs): the main page's permission handlers are kept there.
    get session() {
      return ctx.defaultSession ? ctx.defaultSession() : recorder('session.defaultSession')
    }
    getZoomFactor() {
      return 1
    }
    // One of Evani.App's extra windows (AppWindow below): its page's label, or null for the main page.
    get _appLabel() {
      return this.win?.label ?? null
    }
    send(channel, ...args) {
      const label = this._appLabel
      if (label) {
        if (!this.win.destroyed) bridge.send({ t: 'app-event', win: label, channel, args: bridge.encode(args) })
        return
      }
      bridge.send({ t: 'event', channel, args: bridge.encode(args) })
    }
    // MessageChannelMain ends go to the page as ids (utility.cjs); it gets event.ports.
    postMessage(channel, message, transfer = []) {
      const ports = transfer?.length ? ctx.portsToPage(transfer) : []
      const label = this._appLabel
      if (label) return void bridge.send({ t: 'app-event', win: label, channel, args: bridge.encode([message]), ports })
      bridge.send({ t: 'event', channel, args: bridge.encode([message]), ports })
    }
    isDestroyed() {
      return !!this.win?.destroyed
    }
    // The page's WebView2 ended and no page has loaded since (windowEvent).
    isCrashed() {
      return !!this._crashed
    }
    getURL() {
      return this.url
    }
    setWindowOpenHandler() {}
    // Off (false) while a long job runs (src/main/keepRunning.ts, a Motion export): the shell
    // keeps the page at full speed while the window is minimised or covered (keep_running.rs);
    // on again (true) puts it back. On by default, as the app makes the window.
    setBackgroundThrottling(allowed) {
      const keep = allowed === false
      if (keep === this._keepRunning) return
      this._keepRunning = keep
      bridge.send({ t: 'window', op: 'keep-running', value: keep })
    }
    getBackgroundThrottling() {
      return !this._keepRunning
    }
    getOSProcessId() {
      return 0
    }
    getProcessId() {
      return 0
    }
    isLoading() {
      return false
    }
    isFocused() {
      return !!this.win?.focused
    }
    focus() {
      if (this._appLabel) return void bridge.send({ t: 'app-window', win: this._appLabel, op: 'focus' })
      bridge.send({ t: 'window', op: 'focus' })
    }
    reload() {
      if (this._appLabel) return void bridge.send({ t: 'app-window', win: this._appLabel, op: 'reload' })
      bridge.send({ t: 'window', op: 'reload' })
    }
    executeJavaScript(code) {
      note('webContents.executeJavaScript', true)
      return Promise.resolve(undefined)
    }
    // A frame's navigation in the page (the shell asks: guests.rs
    // main_frame_hooks), as Electron's will-frame-navigate (or will-redirect):
    // event.frame and event.initiator are frames built from their chains
    // (each its address, then its parents' up to the top).
    _decideNavigation(a) {
      const url = String(a?.url ?? '')
      const frame = frameOf(a?.frameChain, this)
      const initiator = Array.isArray(a?.initiator) && a.initiator.length ? frameOf(a.initiator, this) : undefined
      let prevented = false
      const ev = { url, isMainFrame: false, isSameDocument: false, frame, initiator, defaultPrevented: false, preventDefault() { prevented = true; ev.defaultPrevented = true } }
      try {
        this.emit(a?.isRedirect ? 'will-redirect' : 'will-frame-navigate', ev, url, false, false, 1, -1)
      } catch (e) {
        console.error(`[window] a will-frame-navigate listener failed: ${e?.stack ?? e}`)
        return false
      }
      return !prevented
    }
  }
  // A frame object (the parts of Electron's WebFrameMain rules read) from a
  // chain of addresses: the frame's own first, the top last. No chain: a frame of the top's.
  function frameOf(chain, wc) {
    const urls = Array.isArray(chain) && chain.length ? chain.map((u) => String(u ?? '')) : ['', wc.getURL()]
    let f = null
    for (let i = urls.length - 1; i >= 0; i--) f = makeFrame(urls[i], f, wc)
    return f
  }
  function makeFrame(url, parent, wc) {
    let origin = ''
    try {
      const o = new URL(url).origin
      origin = o === 'null' ? url.split(/[?#]/)[0] : o
    } catch {}
    const frame = {
      url,
      origin,
      parent,
      get top() {
        let t = frame
        while (t.parent) t = t.parent
        return t
      },
      name: '',
      processId: 1,
      routingId: -1,
      frameTreeNodeId: -1,
      osProcessId: 0,
      visibilityState: 'visible',
      detached: false,
      frames: [],
      framesInSubtree: [],
      isDestroyed: () => wc.isDestroyed(),
      executeJavaScript: () => Promise.resolve(undefined),
      send: () => {},
      postMessage: () => {},
      on: () => frame,
      once: () => frame,
      off: () => frame
    }
    return frame
  }
  const contentsProxy = (wc) => partial('webContents', wc)

  class BrowserWindow extends EventEmitter {
    constructor(options = {}) {
      // Another window with Evani.App's own page and preload (a pop-out: src/main/popoutWindows.ts): AppWindow.
      if (theWindow && isAppPage(options)) return new AppWindow(options)
      // Other Electron windows (sign-in windows, the usage page...): views.cjs.
      if (theWindow) return ctx.secondaryWindow(options)
      super()
      this.setMaxListeners(200)
      this.options = options
      this.destroyed = false
      this.visible = options.show !== false
      this.focused = false
      this.minimized = false // the shell says (window.rs: "minimize" and "restore" events)
      this.maximized = false // ... "maximize" and "unmaximize"
      this.fullScreen = false // ... "enter-full-screen" and "leave-full-screen" (set at once by setFullScreen)
      this.bounds = { x: 0, y: 0, width: options.width ?? 800, height: options.height ?? 600 }
      this.webContents = contentsProxy(new WebContents(this))
      // The proxy, as the app holds it (webContents.getAllWebContents, fromId).
      allContents.push(this.webContents)
      // As in Electron, while the window is made: the app's rules for every
      // contents (index.ts) and the artifact viewer's frame guard attach here.
      try {
        ctx.appEvents?.emit('web-contents-created', { preventDefault() {}, defaultPrevented: false }, this.webContents)
      } catch (e) {
        console.error(`[window] a web-contents-created listener failed: ${e?.stack ?? e}`)
      }
      const self = partial('BrowserWindow#instance', this)
      theWindow = self
      // Its views (WebContentsView: views.cjs), as Electron's win.contentView.
      this.contentView = ctx.contentViewOf ? ctx.contentViewOf(self, 1) : recorder('BrowserWindow#instance.contentView')
      bridge.send({
        t: 'create-window',
        options: { width: options.width, height: options.height, minWidth: options.minWidth, minHeight: options.minHeight, title: options.title, backgroundColor: options.backgroundColor, show: options.show !== false, themeSource }
      })
      // Caption buttons, hookWindowMessage, the taskbar icon (native.cjs).
      ctx.onMainWindow?.(self, options)
      return self
    }
    // The main window first (the app takes getAllWindows()[0] as it), then the app's extra windows, then views.cjs's.
    static getAllWindows() {
      const others = [...liveAppWindows(), ...(ctx.secondaryWindows ? ctx.secondaryWindows() : [])]
      return theWindow && !theWindow.destroyed ? [theWindow, ...others] : others
    }
    static getFocusedWindow() {
      if (theWindow?.focused) return theWindow
      return liveAppWindows().find((w) => w.focused) ?? (ctx.secondaryWindows ? ctx.secondaryWindows() : []).find((w) => w.isFocused()) ?? null
    }
    static fromWebContents(wc) {
      if (theWindow && theWindow.webContents === wc) return theWindow
      const own = liveAppWindows().find((w) => w.webContents === wc)
      if (own) return own
      return ctx.windowOfContents ? ctx.windowOfContents(wc) : null
    }
    static fromId(id) {
      if (id === 1) return theWindow
      return liveAppWindows().find((w) => w.id === id) ?? (ctx.secondaryWindows ? ctx.secondaryWindows() : []).find((w) => w.id === id) ?? null
    }
    get id() {
      return 1
    }
    loadFile(file, opts) {
      const query = opts?.query ? new URLSearchParams(opts.query).toString() : ''
      this.webContents.url = `file://${file}${query ? `?${query}` : ''}`
      bridge.send({ t: 'load', file: path.basename(file), query })
      return Promise.resolve()
    }
    loadURL(url) {
      this.webContents.url = url
      bridge.send({ t: 'load', url })
      return Promise.resolve()
    }
    isDestroyed() {
      return this.destroyed
    }
    isVisible() {
      return this.visible
    }
    isFocused() {
      return this.focused
    }
    isMinimized() {
      return this.minimized
    }
    isMaximized() {
      return this.maximized
    }
    isFullScreen() {
      return this.fullScreen
    }
    // The Evani.dev tab's full screen (shared/evaniDevFullscreen.ts), the Browser tab's page full screen.
    // Windows puts the window back as it was (maximised or not, same place) when it leaves (tao).
    setFullScreen(on) {
      this.fullScreen = !!on
      bridge.send({ t: 'window', op: 'fullscreen', value: !!on })
    }
    unmaximize() {
      bridge.send({ t: 'window', op: 'unmaximize' })
    }
    show() {
      this.visible = true
      bridge.send({ t: 'window', op: 'show' })
    }
    showInactive() {
      this.visible = true
      bridge.send({ t: 'window', op: 'show-inactive' })
    }
    hide() {
      this.visible = false
      bridge.send({ t: 'window', op: 'hide' })
    }
    focus() {
      bridge.send({ t: 'window', op: 'focus' })
    }
    close() {
      bridge.send({ t: 'window', op: 'close' })
    }
    destroy() {
      bridge.send({ t: 'window', op: 'destroy' })
    }
    minimize() {
      bridge.send({ t: 'window', op: 'minimize' })
    }
    maximize() {
      bridge.send({ t: 'window', op: 'maximize' })
    }
    restore() {
      bridge.send({ t: 'window', op: 'restore' })
    }
    setTitle(title) {
      bridge.send({ t: 'window', op: 'title', value: String(title) })
    }
    getTitle() {
      return this.options.title ?? ''
    }
    getBounds() {
      return { ...this.bounds }
    }
    getContentBounds() {
      return { ...this.bounds }
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8)
    }
    setBackgroundColor(c) {
      bridge.send({ t: 'window', op: 'background', value: String(c) })
    }
    // native.cjs (onMainWindow) gives the main window the real one.
    setTitleBarOverlay() {
      note('BrowserWindow#instance.setTitleBarOverlay', true)
    }
  }

  // ---- Evani.App's extra windows (pop-outs: src/main/popoutWindows.ts, a tab's "Open in new window") ----
  //
  // A BrowserWindow with the app's own preload while the main window exists: the same page in a window of its
  // own (the shell's window.rs create_app_window, labelled "app-<n>"), its requests answered like the main
  // page's (invoke / send name the window), its events sent to it alone (app-event). Its contentView takes a
  // view moved in from the main window (the Browser tab shown in a pop-out: views.cjs, guests.rs move).

  const appWindows = new Map() // label -> the window (its partial)
  let nextApp = 2
  const liveAppWindows = () => [...appWindows.values()].filter((w) => !w.destroyed)
  function isAppPage(options) {
    const p = options?.webPreferences?.preload
    return !!p && path.basename(String(p)).replace(/\.(c|m)?js$/i, '') === 'index'
  }
  class AppWindow extends EventEmitter {
    constructor(options) {
      super()
      this.setMaxListeners(200)
      const n = nextApp++
      this.label = `app-${n}`
      this._id = 1000 + n
      this.options = options
      this.destroyed = false
      this.visible = false
      this.focused = false
      this.minimized = false
      // Set here, not first in appWindowEvent: through partial() an unset property reads as a recorder (truthy), so
      // "ready-to-show" never fired and a new pop-out was never shown or focused (owner, 19 Nov 2026: "it is also not
      // coming to the front when it pops out first time").
      this._shownOnce = false
      this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 1100, height: options.height ?? 760 }
      this._title = options.title ?? 'Evani.App'
      this.webContents = contentsProxy(new WebContents(this))
      allContents.push(this.webContents)
      try {
        ctx.appEvents?.emit('web-contents-created', { preventDefault() {}, defaultPrevented: false }, this.webContents)
      } catch (e) {
        console.error(`[window] a web-contents-created listener failed: ${e?.stack ?? e}`)
      }
      this._content = { width: this.bounds.width, height: this.bounds.height }
      const self = partial('BrowserWindow#instance', this)
      this._self = self
      // Views in this window: a page moved in from the main window (views.cjs; the shell's view id for it).
      this._wid = ctx.appWindowWid ? ctx.appWindowWid(n) : null
      this.contentView =
        this._wid !== null && ctx.contentViewOf
          ? ctx.contentViewOf(self, this._wid)
          : { children: [], addChildView: () => note('AppWindow.contentView.addChildView', true), removeChildView() {} }
      appWindows.set(this.label, self)
      bridge.send({
        t: 'app-create',
        win: this.label,
        // x, y: the offset from the main window (the shell places it there, on that window's screen).
        options: { width: this.bounds.width, height: this.bounds.height, x: this.bounds.x, y: this.bounds.y, minWidth: options.minWidth, minHeight: options.minHeight, title: this._title, backgroundColor: options.backgroundColor, show: options.show !== false }
      })
      return self
    }
    get id() {
      return this._id
    }
    _op(op, value) {
      if (!this.destroyed) bridge.send({ t: 'app-window', win: this.label, op, ...(value === undefined ? {} : { value }) })
    }
    loadFile(file, opts) {
      const query = opts?.query ? new URLSearchParams(opts.query).toString() : ''
      this.webContents.url = `file://${file}${query ? `?${query}` : ''}`
      bridge.send({ t: 'app-load', win: this.label, file: path.basename(file), query })
      return Promise.resolve()
    }
    loadURL(url) {
      // Only the shell's own page loads in these windows (a dev server address has no place here).
      note('AppWindow.loadURL', true)
      this.webContents.url = String(url)
      return Promise.resolve()
    }
    isDestroyed() {
      return this.destroyed
    }
    isVisible() {
      return this.visible
    }
    isFocused() {
      return this.focused
    }
    isMinimized() {
      return this.minimized
    }
    isMaximized() {
      return false
    }
    isFullScreen() {
      return false
    }
    show() {
      this.visible = true
      this._op('show')
    }
    showInactive() {
      this.visible = true
      this._op('show-inactive')
    }
    hide() {
      this.visible = false
      this._op('hide')
    }
    focus() {
      this._op('focus')
    }
    restore() {
      this.minimized = false
      this._op('restore')
    }
    minimize() {
      this.minimized = true
      this._op('minimize')
    }
    maximize() {
      this._op('maximize')
    }
    close() {
      this._op('close')
    }
    destroy() {
      this._op('destroy')
    }
    setTitle(title) {
      this._title = String(title)
      this._op('title', this._title)
    }
    getTitle() {
      return this._title
    }
    getBounds() {
      return { ...this.bounds }
    }
    getContentBounds() {
      return { x: this.bounds.x, y: this.bounds.y, width: this._content.width, height: this._content.height }
    }
    setBackgroundColor(c) {
      this._op('background', String(c))
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8)
    }
  }
  function appWindowEvent(label, name, extra) {
    const w = appWindows.get(label)
    if (!w || w.destroyed) return
    if (name === 'focus') w.focused = true
    if (name === 'blur') w.focused = false
    // Where it is and how big (window.rs app_bounds_of): a popped-out Browser tab's page is placed by it.
    const b = extra?.bounds
    if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite)) {
      w.bounds = { x: b.x, y: b.y, width: b.width, height: b.height }
      w._content = { width: Number.isFinite(b.contentWidth) ? b.contentWidth : b.width, height: Number.isFinite(b.contentHeight) ? b.contentHeight : b.height }
    }
    if (typeof extra?.minimized === 'boolean' && extra.minimized !== w.minimized && (name === 'resize' || name === 'move')) {
      w.minimized = extra.minimized
      w.emit(extra.minimized ? 'minimize' : 'restore', preventable())
    }
    if (name === 'did-finish-load' || name === 'dom-ready') {
      w.webContents.emit(name)
      if (name === 'did-finish-load' && !w._shownOnce) {
        w._shownOnce = true
        w.emit('ready-to-show', preventable())
      }
      return
    }
    if (name === 'close') {
      const e = { ...extra, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
      w.emit('close', e)
      if (!e.defaultPrevented) bridge.send({ t: 'app-window', win: label, op: 'destroy' })
      return
    }
    if (name === 'closed') {
      w.destroyed = true
      appWindows.delete(label)
      // Its views: a page moved in went back to the main window already (view.moved); nothing else lives here.
      if (w._wid !== null && ctx.dropContentView) ctx.dropContentView(w._wid)
      const i = allContents.indexOf(w.webContents)
      if (i >= 0) allContents.splice(i, 1)
      w.webContents.emit('destroyed', preventable())
      w.emit('closed', preventable())
      return
    }
    w.emit(name, preventable())
  }

  // What the shell tells us about the window.
  function windowEvent(name, extra) {
    // One of the app's extra windows (window.rs create_app_window): the event names it.
    if (typeof extra?.win === 'string') return void appWindowEvent(extra.win, name, extra)
    // The GPU process or a utility under the main page stopped (visible.rs page_failed): WebView2 restarts it and the
    // page carries on; reported once per stop with the guests that heard it too (processGone.cjs).
    if (name === 'helper-process-gone') return void helperGoneOf(ctx, preventable).seen(extra)
    const w = theWindow
    if (!w) return
    if (name === 'focus') w.focused = true
    if (name === 'blur') w.focused = false
    if (name === 'show') w.visible = true
    if (name === 'hide') w.visible = false
    if (name === 'minimize') w.minimized = true
    if (name === 'restore') w.minimized = false
    if (name === 'maximize') w.maximized = true
    if (name === 'unmaximize') w.maximized = false
    if (name === 'enter-full-screen') w.fullScreen = true
    if (name === 'leave-full-screen') w.fullScreen = false
    if (name === 'render-process-gone') {
      // The page's WebView2 ended (visible.rs): the shell reloads or rebuilds it in this window
      // (recovering), or offers a restart; did-finish-load says it is back.
      w.webContents._crashed = true
      w.webContents.emit('render-process-gone', { preventDefault() {} }, { reason: 'crashed', exitCode: 0, recovering: extra?.recovering !== false })
      return
    }
    if (name === 'did-finish-load' || name === 'dom-ready') {
      if (name === 'did-finish-load') w.webContents._crashed = false
      w.webContents.emit(name)
      return
    }
    if (name === 'closed') {
      w.destroyed = true
      w.emit('closed')
      ctx.appEvents.emit('window-all-closed')
      return
    }
    if (name === 'close') {
      // The shell held the close back: the main code may keep the window
      // (tray.ts hides it); if nothing prevents it, it really closes.
      const e = {
        ...extra,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      w.emit('close', e)
      if (!e.defaultPrevented) bridge.send({ t: 'window', op: 'destroy' })
      return
    }
    w.emit(name, { preventDefault() {}, ...extra })
  }

  // ---- IPC from the page (sidecar-boot.cjs) ----

  // The asking page: the main page, or one of the app's extra windows (`win`, its label: bridge.rs tags its calls).
  function senderEvent(win, extra = {}) {
    let sender = theWindow ? theWindow.webContents : null
    if (win !== undefined) {
      const w = appWindows.get(win)
      if (!w || w.destroyed) throw new Error('That window is closed.')
      sender = w.webContents
    }
    return { sender, senderFrame: { url: sender?.url ?? '', top: null }, frameId: 1, processId: 0, returnValue: undefined, reply: (ch, ...a) => sender?.send(ch, ...a), ...extra }
  }

  async function invoke(channel, args, win) {
    const fn = handlers.get(channel)
    if (!fn) throw new Error(`No handler registered for '${channel}'`)
    return fn(senderEvent(win), ...args)
  }

  function send(channel, args, win) {
    let event
    try {
      event = senderEvent(win)
    } catch {
      return // a closed window's last message: nobody to answer
    }
    ipcEvents.emit(channel, event, ...args)
  }

  // For views.cjs (webContents.getAllWebContents, fromId).
  ctx.allContents = allContents
  ctx.mainWindow = () => theWindow
  return {
    electron: { BrowserWindow, ipcMain: partial('ipcMain', ipcMain), nativeTheme: partial('nativeTheme', nativeTheme) },
    shell: { invoke, send, windowEvent, osTheme, handlers }
  }
}

module.exports = { install }
