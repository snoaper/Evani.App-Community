// Web views (owner: the web views worker, DECISIONS.md S8; the shell's side is
// guests.rs and wv2.rs, ops "view.*"): Electron's WebContentsView, BaseWindow,
// second BrowserWindows (sign-in windows, the usage page...), their
// webContents, sessions and the webContents module.
//
// Each page is a WebView2 guest the shell makes in the window it is added to
// (view.create); its events come back as notes (view.event {id, name, args},
// view.ipc, view.cdp-event, view.window-event) and its decisions as asks the
// shell waits on (view.navigate, view.permission, view.new-window,
// view.download): no answer refuses. A guest's preload (browserGuest,
// evaniSiteGuest) runs in an isolated world; what it says arrives here as
// view.ipc and only ever reaches that contents' own `ipc` (never ipcMain).

'use strict'
const { EventEmitter } = require('node:events')
const path = require('node:path')
const image = require('./views-image.cjs')
const { helperGoneOf, isSharedHelper } = require('./processGone.cjs')

// WebView2's COREWEBVIEW2_WEB_ERROR_STATUS -> Chromium's net error, name.
const NET_ERRORS = {
  1: [-200, 'ERR_CERT_COMMON_NAME_INVALID'],
  2: [-201, 'ERR_CERT_DATE_INVALID'],
  3: [-203, 'ERR_CERT_CONTAINS_ERRORS'],
  4: [-206, 'ERR_CERT_REVOKED'],
  5: [-207, 'ERR_CERT_INVALID'],
  6: [-109, 'ERR_ADDRESS_UNREACHABLE'],
  7: [-7, 'ERR_TIMED_OUT'],
  8: [-320, 'ERR_INVALID_RESPONSE'],
  9: [-103, 'ERR_CONNECTION_ABORTED'],
  10: [-101, 'ERR_CONNECTION_RESET'],
  11: [-106, 'ERR_INTERNET_DISCONNECTED'],
  12: [-102, 'ERR_CONNECTION_REFUSED'],
  13: [-105, 'ERR_NAME_NOT_RESOLVED'],
  14: [-3, 'ERR_ABORTED'],
  15: [-310, 'ERR_TOO_MANY_REDIRECTS']
}
const netError = (status) => NET_ERRORS[status] ?? [-2, 'ERR_FAILED']
// A failed load just after a download began on that page: the navigation became the
// download (WebView2 fails it, often as CONNECTION_ABORTED; Electron says ERR_ABORTED).
const DOWNLOAD_ABORT_MS = 5000
const failedLoad = (status, downloadAt, now) => (downloadAt && now - downloadAt < DOWNLOAD_ABORT_MS ? [-3, 'ERR_ABORTED'] : netError(status))

// Which CDP events a debugger command turns on (they're forwarded only once asked for).
const EVENTS_OF = {
  'Log.enable': ['Log.entryAdded'],
  'Runtime.enable': ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown'],
  'Page.enable': ['Page.loadEventFired', 'Page.domContentEventFired', 'Page.javascriptDialogOpening'],
  'Network.enable': ['Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed'],
  'Performance.enable': ['Performance.metrics'],
  'Tracing.start': ['Tracing.dataCollected', 'Tracing.tracingComplete', 'Tracing.bufferUsage']
}

// Windows virtual keys -> Electron's input.key / input.code (before-input-event).
function keyOf(vk, shift) {
  const named = {
    8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Control', 18: 'Alt', 19: 'Pause', 20: 'CapsLock', 27: 'Escape', 32: ' ',
    33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    45: 'Insert', 46: 'Delete', 91: 'Meta', 92: 'Meta', 93: 'ContextMenu', 144: 'NumLock', 145: 'ScrollLock'
  }
  const oem = { 186: [';', ':', 'Semicolon'], 187: ['=', '+', 'Equal'], 188: [',', '<', 'Comma'], 189: ['-', '_', 'Minus'], 190: ['.', '>', 'Period'], 191: ['/', '?', 'Slash'], 192: ['`', '~', 'Backquote'], 219: ['[', '{', 'BracketLeft'], 220: ['\\', '|', 'Backslash'], 221: [']', '}', 'BracketRight'], 222: ["'", '"', 'Quote'] }
  if (vk >= 65 && vk <= 90) {
    const c = String.fromCharCode(vk)
    return { key: shift ? c : c.toLowerCase(), code: `Key${c}` }
  }
  if (vk >= 48 && vk <= 57) return { key: String(vk - 48), code: `Digit${vk - 48}` }
  if (vk >= 96 && vk <= 105) return { key: String(vk - 96), code: `Numpad${vk - 96}` }
  if (vk >= 112 && vk <= 135) return { key: `F${vk - 111}`, code: `F${vk - 111}` }
  if (oem[vk]) return { key: oem[vk][shift ? 1 : 0], code: oem[vk][2] }
  if (named[vk]) return { key: named[vk], code: named[vk] === ' ' ? 'Space' : named[vk] }
  return { key: 'Unidentified', code: '' }
}

const preventable = (extra = {}) => {
  const e = {
    defaultPrevented: false,
    preventDefault() {
      e.defaultPrevented = true
    },
    ...extra
  }
  return e
}

const originOf = (url) => {
  try {
    const o = new URL(url).origin
    return o === 'null' ? '' : o
  } catch {
    return ''
  }
}

// webPreferences.preload is a file path (out/preload/browserGuest.js); the
// shell takes only a plain name and reads it from its own build.
function preloadName(p) {
  if (!p) return null
  const n = path.basename(String(p)).replace(/\.(c|m)?js$/i, '')
  return /^[A-Za-z0-9]{1,64}$/.test(n) ? n : null
}

function install(ctx) {
  const { partial, recorder } = ctx
  const call = (op, args) => ctx.call(`view.${op}`, args)
  const warned = new Set()
  const warnOnce = (what) => {
    if (warned.has(what)) return
    warned.add(what)
    console.warn(`[views] ${what}`)
  }

  // ---- The browser's version (user agents) ----

  let version = ''
  call('info')
    .then((v) => {
      if (v && typeof v.version === 'string') version = v.version
    })
    .catch(() => {})
  const defaultUserAgent = () => {
    const major = (version.match(/^(\d+)/) ?? [])[1] ?? '141'
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`
  }

  // ---- Contents, by our id and the shell's guest id ----

  const byGuest = new Map() // gid -> ViewContents (the proxy)
  const early = new Map() // gid -> notes that came before its id was known
  let lastContentsId = 0
  const nextContentsId = () => {
    lastContentsId = Math.max(lastContentsId, ...ctx.allContents.map((w) => w.id)) + 1
    return lastContentsId
  }
  function forGuest(gid, fn) {
    const wc = byGuest.get(gid)
    if (wc) return fn(wc)
    // A note can overtake create's reply: kept a moment.
    const list = early.get(gid) ?? []
    if (!list.length) setTimeout(() => early.delete(gid), 3000).unref?.()
    list.push(fn)
    early.set(gid, list)
  }

  // ---- Sessions ----

  const sessions = new Map() // partition -> Session (proxy)
  class Session extends EventEmitter {
    constructor(partition) {
      super()
      this.setMaxListeners(100)
      this.partition = partition
      this.storagePath = null
      this._ua = null
      this._acceptLanguages = ''
      this._permissionRequest = null
      this._permissionCheck = null
      this._devicePermission = null
      this._bluetooth = null
      this._spellcheck = true
      this._refusedSchemes = new Set()
      this._completed = []
      const self = this
      this.protocol = partial('session.protocol', {
        // Guests never reach file: or the app's schemes (wv2.rs answers them 403).
        handle: (scheme) => void self._refusedSchemes.add(String(scheme)),
        unhandle: (scheme) => void self._refusedSchemes.delete(String(scheme)),
        isProtocolHandled: (scheme) => self._refusedSchemes.has(String(scheme))
      })
      // Recorded, not yet called: the shell doesn't forward network events (PARITY.md).
      this.webRequest = partial('session.webRequest', {
        onCompleted: (filter, fn) => {
          warnOnce('session.webRequest.onCompleted is recorded but not called in the shell yet')
          self._completed.push({ filter: typeof filter === 'function' ? null : filter, fn: typeof filter === 'function' ? filter : fn })
        },
        onBeforeRequest: () => {},
        onBeforeSendHeaders: () => {},
        onHeadersReceived: () => {},
        onErrorOccurred: () => {},
        onResponseStarted: () => {},
        onSendHeaders: () => {},
        onBeforeRedirect: () => {}
      })
      const cookies = (action, extra) => call('cookies', { partition: self.partition, action, ...extra })
      this.cookies = partial(
        'session.cookies',
        Object.assign(new EventEmitter(), {
          get: (filter = {}) => cookies('get', { filter }),
          set: (details) => cookies('set', { details }),
          remove: (url, name) => cookies('remove', { url, name }),
          flushStore: () => Promise.resolve()
        })
      )
      this._self = partial('session', this)
      return this._self
    }
    getUserAgent() {
      return this._ua ?? defaultUserAgent()
    }
    setUserAgent(ua, acceptLanguages) {
      this._ua = String(ua)
      if (acceptLanguages) this._acceptLanguages = String(acceptLanguages)
      for (const wc of byGuest.values()) if (wc.session === this._self && !wc._uaOwn) void wc._op('user-agent', { value: this._ua }).catch(() => {})
    }
    setPermissionRequestHandler(fn) {
      this._permissionRequest = typeof fn === 'function' ? fn : null
    }
    setPermissionCheckHandler(fn) {
      this._permissionCheck = typeof fn === 'function' ? fn : null
    }
    setDevicePermissionHandler(fn) {
      this._devicePermission = typeof fn === 'function' ? fn : null
    }
    setBluetoothPairingHandler(fn) {
      this._bluetooth = typeof fn === 'function' ? fn : null
    }
    setDisplayMediaRequestHandler() {}
    setUSBProtectedClassesHandler() {}
    setSpellCheckerEnabled(on) {
      this._spellcheck = !!on
    }
    isSpellCheckerEnabled() {
      return this._spellcheck
    }
    setSpellCheckerLanguages() {}
    getSpellCheckerLanguages() {
      return []
    }
    get availableSpellCheckerLanguages() {
      return []
    }
    isPersistent() {
      return this.partition.startsWith('persist:') || this.partition === ''
    }
    getStoragePath() {
      return this.storagePath
    }
    clearStorageData() {
      return call('clear-data', { partition: this.partition }).then(() => undefined)
    }
    // WebView2 clears a profile's cache with the rest (clearStorageData); these are kept separate in Electron.
    clearCache() {
      return Promise.resolve()
    }
    clearAuthCache() {
      return Promise.resolve()
    }
    clearHostResolverCache() {
      return Promise.resolve()
    }
    flushStorageData() {}
    getCacheSize() {
      return Promise.resolve(0)
    }
    setProxy() {
      return Promise.resolve()
    }
    resolveProxy() {
      return Promise.resolve('DIRECT')
    }
    closeAllConnections() {
      return Promise.resolve()
    }
    setDownloadPath() {}
    setPreloads() {}
    getPreloads() {
      return []
    }
    getAllExtensions() {
      return []
    }
    fetch(...a) {
      return fetch(...a)
    }
  }
  function fromPartition(partition = '') {
    partition = String(partition ?? '')
    let s = sessions.get(partition)
    if (!s) {
      s = new Session(partition)
      sessions.set(partition, s)
    }
    return s
  }
  // The host process's own folder (browserHost.ts; off in the shell): a partition named for it.
  const fromPath = (p) => {
    const s = fromPartition(`persist:path-${Buffer.from(String(p)).toString('base64url').slice(-40)}`)
    s.storagePath = String(p)
    return s
  }
  const sessionOf = (wp = {}) => (wp.session && wp.session.partition !== undefined ? wp.session : fromPartition(wp.partition ?? ''))
  ctx.defaultSession = () => fromPartition('')

  // ---- Downloads ----

  const downloads = new Map() // the shell's download id -> DownloadItem
  class DownloadItem extends EventEmitter {
    constructor(a, wc) {
      super()
      this._a = a
      this._wc = wc
      this._path = ''
      this._state = 'progressing'
      this._received = 0
      this._start = Date.now() / 1000
    }
    getURL() {
      return this._a.url ?? ''
    }
    getURLChain() {
      return [this.getURL()]
    }
    getMimeType() {
      return this._a.mimeType ?? ''
    }
    getFilename() {
      if (this._a.suggestedPath) return path.win32.basename(this._a.suggestedPath)
      try {
        return decodeURIComponent(new URL(this.getURL()).pathname.split('/').pop() || 'download')
      } catch {
        return 'download'
      }
    }
    getContentDisposition() {
      return this._a.contentDisposition ?? ''
    }
    getTotalBytes() {
      return Math.max(0, Number(this._a.totalBytes) || 0)
    }
    getReceivedBytes() {
      return this._received
    }
    getCurrentBytesPerSecond() {
      return 0
    }
    getPercentComplete() {
      const t = this.getTotalBytes()
      return t ? Math.round((100 * this._received) / t) : 0
    }
    getStartTime() {
      return this._start
    }
    getEndTime() {
      return 0
    }
    getLastModifiedTime() {
      return ''
    }
    getETag() {
      return ''
    }
    hasUserGesture() {
      return false
    }
    setSavePath(p) {
      this._path = String(p)
    }
    getSavePath() {
      return this._path
    }
    setSaveDialogOptions() {}
    getSaveDialogOptions() {
      return {}
    }
    getState() {
      return this._state
    }
    isPaused() {
      return false
    }
    pause() {}
    resume() {}
    canResume() {
      return false
    }
    // Stopping a download already under way isn't in the shell yet (it finishes or fails on its own).
    cancel() {
      warnOnce('DownloadItem.cancel during a download is not available in the shell yet')
    }
  }

  // ---- WebContents of a view or a second window ----

  class ViewContents extends EventEmitter {
    constructor({ session, preload = null, view = null, window = null, type = 'browserView' }) {
      super()
      this.setMaxListeners(200)
      this.id = nextContentsId()
      this.session = session
      this._preload = preload
      this._view = view
      this._window = window
      this._type = type
      this._gid = 0
      this._destroyed = false
      this._created = false
      this._url = ''
      this._title = ''
      this._loading = false
      this._navs = 0
      this._blocked = []
      this._downloadAt = 0 // when a download last began here (its navigation's failure isn't a page error)
      this._back = false
      this._forward = false
      this._zoom = 1
      this._ua = null
      this._uaOwn = false
      this._openHandler = null
      this._loads = []
      this._console = false
      this._crashed = false
      this._rtcPolicy = 'default'
      this._audioMuted = false
      this._keepAlive = false // backgroundThrottling: false (setBackgroundThrottling)
      let resolveReady
      let rejectReady
      this._ready = new Promise((res, rej) => {
        resolveReady = res
        rejectReady = rej
      })
      this._ready.catch(() => {})
      this._resolveReady = resolveReady
      this._rejectReady = rejectReady
      this.hostWebContents = null
      this.devToolsWebContents = null
      this.opener = null
      this.ipc = makeIpc()
      const self = partial('webContents', this)
      this._self = self
      this.mainFrame = makeFrame(self, null)
      this.navigationHistory = partial('webContents.navigationHistory', {
        canGoBack: () => self._back,
        canGoForward: () => self._forward,
        goBack: () => self._history('back'),
        goForward: () => self._history('forward'),
        goToOffset: (n) => (n < 0 ? self._history('back') : n > 0 ? self._history('forward') : undefined),
        canGoToOffset: (n) => (n === -1 ? self._back : n === 1 ? self._forward : n === 0),
        getActiveIndex: () => 0,
        length: () => 1,
        clear: () => {},
        getEntryAtIndex: () => ({ url: self._url, title: self._title })
      })
      this.debugger = new Debugger(self)
      // console-message: the page's uncaught errors (all its console output would flood the link).
      this.on('newListener', (name) => {
        if (name !== 'console-message' || this._console) return
        this._console = true
        void this._op('cdp-events', { names: ['Runtime.exceptionThrown'] })
          .then(() => this._op('cdp', { method: 'Runtime.enable', params: {} }))
          .catch(() => {})
      })
      ctx.allContents.push(self)
      // Every contents, as Electron's app event (the artifact viewer's frame
      // guard listens). Synchronous, as in Electron: the app's default rules
      // (index.ts: no new windows) come first, and the code that made this
      // contents sets its own after them, which replace them.
      try {
        ctx.appEvents?.emit('web-contents-created', preventable(), self)
      } catch (e) {
        console.error(`[views] a web-contents-created listener failed: ${e?.stack ?? e}`)
      }
      return self
    }

    // Makes the page in window `wid` (once): the view's bounds, or its window's whole client area (fill).
    _attach(wid, { bounds, visible = true, background = null, fill = false }) {
      if (this._destroyed) return this._ready
      if (this._created) return this._ready
      this._created = true
      this._wid = wid
      this._home = wid // the window it was made in: where it goes back to if moved and that window closes
      call('create', {
        partition: this.session.partition ?? '',
        parent: wid,
        bounds: bounds ?? { x: 0, y: 0, width: 0, height: 0 },
        visible,
        keepAlive: this._keepAlive,
        background,
        userAgent: this._ua ?? this.session._ua ?? null,
        preload: this._preload,
        fill
      }).then(
        (r) => {
          const gid = r?.id
          if (!gid) return this._rejectReady(new Error('the page wasn’t made'))
          this._gid = gid
          byGuest.set(gid, this._self)
          if (this._destroyed) {
            void call('close', { id: gid }).catch(() => {})
            return this._rejectReady(new Error('The object has been destroyed'))
          }
          this._resolveReady(gid)
          for (const fn of early.get(gid) ?? []) fn(this._self)
          early.delete(gid)
          if (this._zoom !== 1) void this._op('zoom', { factor: this._zoom }).catch(() => {})
          if (this._audioMuted) void this._op('muted', { muted: true }).catch(() => {})
        },
        (e) => {
          console.error(`[views] a page couldn’t be made: ${e?.message ?? e}`)
          this._rejectReady(e)
        }
      )
      return this._ready
    }

    // A call about this page, once it exists (in the order they were made).
    _op(name, args = {}) {
      return this._ready.then((id) => call(name, { id, ...args }))
    }

    _history(action) {
      if (this._destroyed) return
      void this._op('history', { action }).catch(() => {})
    }

    // ---- What the page did (view.event) ----

    _note(name, a) {
      if (this._destroyed) return
      if (typeof a.canGoBack === 'boolean') this._back = a.canGoBack
      if (typeof a.canGoForward === 'boolean') this._forward = a.canGoForward
      const self = this._self
      const frameArgs = [true, 1, this.id]
      switch (name) {
        case 'did-start-navigation': {
          const url = String(a.url ?? '')
          // A redirect is the same navigation going on: one finish (or failure) still ends it.
          if (!a.isRedirect) this._navs++
          if (!this._loading) {
            this._loading = true
            this.emit('did-start-loading', preventable())
          }
          const ev = preventable({ url, isMainFrame: true, isSameDocument: false, frame: this.mainFrame, initiator: undefined })
          if (a.isRedirect) this.emit('did-redirect-navigation', ev, url, false, ...frameArgs)
          else this.emit('did-start-navigation', ev, url, false, ...frameArgs)
          return
        }
        case 'blocked-navigation':
          // A main-frame navigation that was refused before it started: no failure follows in Electron.
          if (a.isMainFrame && !a.isRedirect) this._blocked.push(Date.now())
          return
        case 'did-navigate':
          this._url = String(a.url ?? this._url)
          if (typeof a.title === 'string') this._title = a.title
          this._crashed = false
          this.emit('did-navigate', preventable({ url: this._url }), this._url, 200, 'OK')
          this.emit('did-frame-navigate', preventable(), this._url, 200, 'OK', ...frameArgs)
          return
        case 'did-navigate-in-page':
          this._url = String(a.url ?? this._url)
          this.emit('did-navigate-in-page', preventable({ url: this._url }), this._url, ...frameArgs)
          return
        case 'dom-ready':
          this.emit('dom-ready', preventable())
          return
        case 'page-title-updated': {
          this._title = String(a.title ?? '')
          const ev = preventable()
          this.emit('page-title-updated', ev, this._title, true)
          this._window?._titleFromPage(ev, this._title)
          return
        }
        case 'history':
          return
        case 'did-finish-load':
          return this._finished(a)
        case 'did-fail-load': {
          // An HTTP error page is a finished load in Electron.
          if (!a.errorStatus && a.httpStatus) return this._finished(a)
          if (a.errorStatus === 14) {
            const now = Date.now()
            this._blocked = this._blocked.filter((t) => now - t < 3000)
            if (this._blocked.length) {
              this._blocked.shift()
              return
            }
          }
          const [code, desc] = failedLoad(a.errorStatus, this._downloadAt, Date.now())
          this._downloadAt = 0
          const url = String(a.url || this._url)
          this._navs = Math.max(0, this._navs - 1)
          this.emit('did-fail-load', preventable(), code, desc, url, ...frameArgs)
          this.emit('did-frame-finish-load', preventable(), ...frameArgs)
          const err = Object.assign(new Error(`${desc} (${code}) loading '${url}'`), { errno: code, code: desc, url })
          // Another navigation still under way (this one was replaced): only the oldest load fails.
          if (this._navs > 0) {
            const l = this._loads.shift()
            l?.reject(err)
            return
          }
          this._settleLoads(err)
          this._stopLoading()
          return
        }
        case 'render-process-gone':
          if (a.kind === 2) return void this.emit('unresponsive', preventable())
          // The GPU process or a utility every page shares: one report per stop, with WebView2's reason (processGone.cjs).
          if (isSharedHelper(a.kind)) return void helperGoneOf(ctx, preventable).seen(a)
          if (a.kind !== 0 && a.kind !== 1) return
          this._crashed = true
          this._navs = 0
          this._settleLoads(Object.assign(new Error('ERR_FAILED (-2): the page stopped'), { errno: -2, code: 'ERR_FAILED' }))
          this._stopLoading()
          this.emit('render-process-gone', preventable(), { reason: 'crashed', exitCode: 0 })
          return
        case 'fullscreen':
          this.emit(a.on ? 'enter-html-full-screen' : 'leave-html-full-screen', preventable())
          return
        case 'close-requested':
          // window.close() in the page: a popup window closes; a view's page stays (as in Electron).
          if (this._window && this._type === 'window') this._window.close()
          return
        case 'context-menu':
          this.emit('context-menu', preventable(), {
            x: a.x ?? 0,
            y: a.y ?? 0,
            linkURL: a.linkURL ?? '',
            linkText: a.linkText ?? '',
            pageURL: a.pageURL ?? this._url,
            frameURL: a.frameURL ?? '',
            srcURL: a.srcURL ?? '',
            selectionText: a.selectionText ?? '',
            isEditable: !!a.isEditable,
            mediaType: a.kind === 1 ? 'image' : a.kind === 3 ? 'video' : a.kind === 4 ? 'audio' : 'none',
            editFlags: {},
            frame: this.mainFrame
          })
          return
        case 'accelerator': {
          const { key, code } = keyOf(Number(a.key) || 0, !!a.shift)
          const type = a.kind === 1 || a.kind === 3 ? 'keyUp' : 'keyDown'
          const input = { type, key, code, isAutoRepeat: false, isComposing: false, shift: !!a.shift, control: !!a.ctrl, alt: !!a.alt, meta: false, location: 0, modifiers: [] }
          // Too late to stop the key (the shell has passed it on): the browser's own keys are off anyway.
          this.emit('before-input-event', preventable(), input)
          return
        }
        case 'download-updated':
        case 'download-done': {
          const item = downloads.get(a.download)
          if (!item) return
          item._received = Number(a.receivedBytes) || item._received
          if (a.path) item._path = String(a.path)
          if (name === 'download-updated') return void item.emit('updated', preventable(), 'progressing')
          item._state = a.state === 'completed' ? 'completed' : a.state === 'cancelled' ? 'cancelled' : 'interrupted'
          downloads.delete(a.download)
          item.emit('done', preventable(), item._state)
          return
        }
        case 'external-scheme-refused':
        case 'blocked-request':
          return
        default:
          return void self
      }
    }

    _finished(a) {
      if (a.url) this._url = String(a.url)
      if (typeof a.title === 'string' && a.title) this._title = a.title
      this._navs = Math.max(0, this._navs - 1)
      this.emit('did-frame-finish-load', preventable(), true, 1, this.id)
      this.emit('did-finish-load', preventable())
      if (this._navs > 0) return
      for (const l of this._loads.splice(0)) l.resolve()
      this._stopLoading()
    }

    _stopLoading() {
      if (!this._loading) return
      this._loading = false
      this.emit('did-stop-loading', preventable())
    }

    _settleLoads(err) {
      for (const l of this._loads.splice(0)) l.reject(err)
    }

    // ---- The shell's questions about this page ----

    _decideNavigation(a) {
      const url = String(a.url ?? '')
      const main = !!a.isMainFrame
      const frame = main ? this.mainFrame : makeFrame(this._self, this.mainFrame)
      const ev = preventable({ url, isMainFrame: main, isSameDocument: false, frame, initiator: undefined })
      const args = [url, false, main, 1, main ? this.id : -1]
      const emit = (name) => {
        try {
          this.emit(name, ev, ...args)
        } catch (e) {
          console.error(`[views] a ${name} listener failed: ${e?.stack ?? e}`)
        }
      }
      if (a.isRedirect) emit('will-redirect')
      else {
        emit('will-frame-navigate')
        if (main && !ev.defaultPrevented) emit('will-navigate')
      }
      return !ev.defaultPrevented
    }

    _permission(a) {
      const handler = this.session._permissionRequest
      // No handler: refused (Electron would allow; every session the app makes has one).
      if (!handler) return Promise.resolve(false)
      // A frame's ask (wv2.rs guest_frame_permissions): its own address, as Electron gives it ('' if not known yet).
      const frame = a.isMainFrame === false
      const requestingUrl = frame ? String(a.frameUrl ?? '') : String(a.url ?? this._url)
      const details = { requestingUrl, isMainFrame: !frame, securityOrigin: originOf(requestingUrl), mediaTypes: a.mediaTypes ?? [] }
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 9000)
        try {
          handler(this._self, String(a.permission ?? 'unknown'), (ok) => {
            clearTimeout(timer)
            resolve(ok === true)
          }, details)
        } catch (e) {
          clearTimeout(timer)
          console.error(`[views] the permission handler failed: ${e?.message ?? e}`)
          resolve(false)
        }
      })
    }

    async _newWindow(a) {
      const details = {
        url: String(a.url ?? ''),
        frameName: String(a.frameName ?? ''),
        features: a.width ? `width=${a.width},height=${a.height}` : '',
        disposition: a.width ? 'new-window' : 'foreground-tab',
        referrer: { url: String(a.referrer ?? ''), policy: 'strict-origin-when-cross-origin' },
        postBody: undefined
      }
      let r = { action: 'deny' }
      // No handler: refused (Electron would open a window; every page the app makes has one).
      if (this._openHandler) {
        try {
          r = this._openHandler(details) ?? { action: 'deny' }
        } catch (e) {
          console.error(`[views] the window-open handler failed: ${e?.message ?? e}`)
        }
      }
      if (r.action !== 'allow') return { action: 'deny' }
      const o = { ...(r.overrideBrowserWindowOptions ?? {}) }
      if (a.width && o.width === undefined) o.width = a.width
      if (a.height && o.height === undefined) o.height = a.height
      // A popup stays in its opener's session (Electron requires it).
      o.webPreferences = { ...(o.webPreferences ?? {}), session: this.session }
      const win = new SecondaryWindow(o, { own: true, popup: true })
      win.webContents.opener = this.mainFrame
      let gid
      try {
        gid = await win.webContents._ready
      } catch {
        win.destroy()
        return { action: 'deny' }
      }
      if (r.outlivesOpener !== true) this.once('destroyed', () => !win.isDestroyed() && win.close())
      setImmediate(() => {
        if (this._destroyed || win.isDestroyed()) return
        this.emit('did-create-window', win, { url: details.url, frameName: details.frameName, options: o, disposition: details.disposition, referrer: details.referrer, postBody: undefined })
      })
      return { action: 'allow', guest: gid }
    }

    _download(a) {
      this._downloadAt = Date.now()
      const item = new DownloadItem(a, this._self)
      const ev = preventable()
      try {
        this.session.emit('will-download', ev, item, this._self)
      } catch (e) {
        console.error(`[views] a will-download listener failed: ${e?.message ?? e}`)
        ev.preventDefault()
      }
      // Electron would show a save dialog when no path was set: the shell never does.
      if (ev.defaultPrevented || !item._path) return { action: 'cancel' }
      downloads.set(a.download, item)
      return { action: 'save', path: item._path }
    }

    // ---- What the preload said (view.ipc): this contents' own ipc only ----

    _message(m) {
      const frame = makeFrame(this._self, null, String(m.url ?? this._url))
      const args = Array.isArray(m.args) ? m.args : []
      const event = { sender: this._self, senderFrame: frame, frameId: this.id, processId: 1, ports: [], returnValue: undefined, type: 'frame', reply: (ch, ...r) => this._self.send(ch, ...r) }
      if (m.kind === 'send') {
        try {
          this.ipc.emit(String(m.channel), event, ...args)
        } catch (e) {
          console.error(`[views] ${m.channel}: ${e?.message ?? e}`)
        }
        return
      }
      const reply = (ok, v) => void this._op('ipc-reply', ok ? { rid: m.rid, ok: true, value: v === undefined ? null : v } : { rid: m.rid, ok: false, error: String(v) }).catch(() => {})
      const handler = this.ipc._handlers.get(String(m.channel))
      if (!handler) return reply(false, `Error invoking remote method '${m.channel}': Error: No handler registered for '${m.channel}'`)
      Promise.resolve()
        .then(() => handler(event, ...args))
        .then(
          (v) => reply(true, v),
          (e) => reply(false, `Error invoking remote method '${m.channel}': ${e instanceof Error ? `${e.name}: ${e.message}` : e}`)
        )
    }

    // ---- Electron's webContents ----

    loadURL(url, options = {}) {
      if (this._destroyed) return Promise.reject(new Error('The object has been destroyed'))
      url = String(url)
      const p = new Promise((resolve, reject) => this._loads.push({ resolve, reject, url }))
      p.catch(() => {})
      this._url = url
      const args = { url }
      let headers = options.extraHeaders ? String(options.extraHeaders) : ''
      if (options.httpReferrer) headers += `${headers && !headers.endsWith('\n') ? '\n' : ''}Referer: ${typeof options.httpReferrer === 'string' ? options.httpReferrer : options.httpReferrer.url}`
      if (headers) args.headers = headers
      if (Array.isArray(options.postData)) {
        args.body = Buffer.concat(options.postData.filter((d) => d && d.type === 'rawData').map((d) => Buffer.from(d.bytes)))
        args.method = 'POST'
      }
      if (options.userAgent) this.setUserAgent(options.userAgent)
      this._op('load', args).catch((e) => {
        const i = this._loads.findIndex((l) => l.url === url)
        if (i >= 0) this._loads.splice(i, 1)[0].reject(e)
      })
      return p
    }
    loadFile(file, options = {}) {
      const { pathToFileURL } = require('node:url')
      const u = pathToFileURL(String(file))
      if (options.query) u.search = new URLSearchParams(options.query).toString()
      if (options.hash) u.hash = String(options.hash)
      return this.loadURL(u.toString())
    }
    getURL() {
      return this._url
    }
    getTitle() {
      return this._title || this._url
    }
    isLoading() {
      return this._loading
    }
    isLoadingMainFrame() {
      return this._loading
    }
    isWaitingForResponse() {
      return false
    }
    isDestroyed() {
      return this._destroyed
    }
    isCrashed() {
      return this._crashed
    }
    isFocused() {
      return false
    }
    isCurrentlyAudible() {
      return false
    }
    isOffscreen() {
      return false
    }
    isBeingCaptured() {
      return false
    }
    getType() {
      return this._type
    }
    // Synchronous in Electron, so a cache: the first call (and one every few
    // seconds, the renderer changes on a cross-site page) asks the shell which
    // WebView2 process renders the page's main frame ('process' in guests.rs).
    // 0 until it answers, or when this WebView2 runtime can't say.
    getOSProcessId() {
      const now = Date.now()
      if (this._created && !this._destroyed && !this._pidAsking && now - (this._pidAt ?? 0) > 3000) {
        this._pidAsking = true
        this._pidAt = now
        this._op('process')
          .then((r) => {
            this._osPid = Number(r?.pid) > 0 ? Number(r.pid) : 0
          })
          .catch(() => {
            this._osPid = 0
          })
          .finally(() => {
            this._pidAsking = false
          })
      }
      return this._osPid ?? 0
    }
    getProcessId() {
      return 0
    }
    getUserAgent() {
      return this._ua ?? this.session.getUserAgent()
    }
    setUserAgent(ua) {
      this._ua = String(ua)
      this._uaOwn = true
      if (this._created) void this._op('user-agent', { value: this._ua }).catch(() => {})
    }
    getZoomFactor() {
      return this._zoom
    }
    setZoomFactor(f) {
      this._zoom = Math.min(5, Math.max(0.25, Number(f) || 1))
      if (this._created) void this._op('zoom', { factor: this._zoom }).catch(() => {})
    }
    getZoomLevel() {
      return Math.log(this._zoom) / Math.log(1.2)
    }
    setZoomLevel(level) {
      this.setZoomFactor(Math.pow(1.2, Number(level) || 0))
    }
    setVisualZoomLevelLimits() {
      return Promise.resolve()
    }
    setWindowOpenHandler(fn) {
      this._openHandler = typeof fn === 'function' ? fn : null
    }
    setWebRTCIPHandlingPolicy(p) {
      this._rtcPolicy = String(p)
    }
    getWebRTCIPHandlingPolicy() {
      return this._rtcPolicy
    }
    // WebView2's IsMuted (guests.rs "muted"): the page's audio still runs, only
    // its output is silenced (shared/hiddenAudio.ts). Set again once the page exists.
    setAudioMuted(m) {
      this._audioMuted = !!m
      if (this._created) void this._op('muted', { muted: this._audioMuted }).catch(() => {})
    }
    isAudioMuted() {
      return this._audioMuted
    }
    // Off (false): hidden, the page keeps running (wv2.rs parked_at; Electron's
    // backgroundThrottling). Only a WebContentsView's page uses it; on by default.
    // The Evani.dev tab's game turns it off (src/main/evaniDev.ts).
    setBackgroundThrottling(allowed) {
      const keep = allowed === false
      if (keep === this._keepAlive) return
      this._keepAlive = keep
      const v = this._view
      if (v && this._created && v._host && !v._visible) void this._op('visible', { visible: false, keepAlive: keep }).catch(() => {})
    }
    getBackgroundThrottling() {
      return !this._keepAlive
    }
    setIgnoreMenuShortcuts() {}
    setFrameRate() {}
    getFrameRate() {
      return 60
    }
    invalidate() {}
    // DevTools never open on the shell's pages.
    openDevTools() {}
    closeDevTools() {}
    isDevToolsOpened() {
      return false
    }
    toggleDevTools() {}
    send(channel, ...args) {
      if (this._destroyed || !this._preload) return
      void this._op('send', { channel: String(channel), args }).catch(() => {})
    }
    focus() {
      if (this._destroyed) return
      void this._op('focus').catch(() => {})
    }
    reload() {
      this._history('reload')
    }
    reloadIgnoringCache() {
      this._history('reload')
    }
    stop() {
      this._history('stop')
    }
    canGoBack() {
      return this._back
    }
    canGoForward() {
      return this._forward
    }
    goBack() {
      this._history('back')
    }
    goForward() {
      this._history('forward')
    }
    executeJavaScript(code, _userGesture) {
      if (this._destroyed) return Promise.reject(new Error('The object has been destroyed'))
      return this._op('exec', { code: String(code) })
    }
    async executeJavaScriptInIsolatedWorld(_worldId, scripts = [], _userGesture) {
      if (this._destroyed) throw new Error('The object has been destroyed')
      let last
      for (const s of Array.isArray(scripts) ? scripts : []) last = await this._op('exec-isolated', { code: String(s?.code ?? '') })
      return last
    }
    insertCSS(css) {
      const key = `evani-css-${Math.random().toString(36).slice(2)}`
      const code = `(() => { const s = document.createElement('style'); s.dataset.key = ${JSON.stringify(key)}; s.textContent = ${JSON.stringify(String(css))}; (document.head || document.documentElement).appendChild(s) })()`
      return this.executeJavaScript(code).then(() => key)
    }
    removeInsertedCSS(key) {
      return this.executeJavaScript(`document.querySelectorAll('style[data-key=${JSON.stringify(String(key))}]').forEach((s) => s.remove())`).then(() => undefined)
    }
    async capturePage(rect) {
      if (this._destroyed) return image.empty()
      try {
        const png = await this._op('capture')
        const img = image.fromPng(png)
        return rect && rect.width && rect.height ? img.crop(rect) : img
      } catch {
        return image.empty()
      }
    }
    forcefullyCrashRenderer() {
      if (this._destroyed) return
      void this._op('crash').catch(() => {})
    }
    close() {
      this._destroy(true)
    }
    destroy() {
      this._destroy(true)
    }
    // Gone: the shell's page too (closeGuest), unless the window took it with it.
    _destroy(closeGuest) {
      if (this._destroyed) return
      this._destroyed = true
      if (closeGuest && this._gid) void call('close', { id: this._gid }).catch(() => {})
      if (this._gid) byGuest.delete(this._gid)
      this._rejectReady(new Error('The object has been destroyed'))
      this._settleLoads(Object.assign(new Error('ERR_ABORTED (-3): the page was closed'), { errno: -3, code: 'ERR_ABORTED' }))
      const i = ctx.allContents.indexOf(this._self)
      if (i >= 0) ctx.allContents.splice(i, 1)
      if (this.debugger.isAttached()) this.debugger._lost()
      this.emit('destroyed', preventable())
    }
  }

  // A frame (WebFrameMain) as the app reads it: its address and who it is.
  function makeFrame(wc, parent, fixedUrl) {
    const frame = {
      get url() {
        return fixedUrl ?? wc.getURL()
      },
      get origin() {
        return originOf(this.url)
      },
      processId: 1,
      routingId: parent ? -1 : wc.id,
      frameTreeNodeId: parent ? -1 : wc.id,
      osProcessId: 0,
      name: '',
      visibilityState: 'visible',
      get top() {
        return parent ? parent : frame
      },
      parent: parent ?? null,
      get frames() {
        return []
      },
      get framesInSubtree() {
        return [frame]
      },
      detached: false,
      isDestroyed: () => wc.isDestroyed(),
      executeJavaScript: (code, g) => wc.executeJavaScript(code, g),
      send: (ch, ...a) => wc.send(ch, ...a),
      postMessage: () => {},
      reload: () => wc.reload(),
      on() {
        return frame
      },
      once() {
        return frame
      }
    }
    // A preload message's frame is the main frame (same ids) when it came from it.
    return frame
  }

  // wc.ipc: handle/on for the page's preload only.
  function makeIpc() {
    const ipc = new EventEmitter()
    ipc.setMaxListeners(200)
    ipc._handlers = new Map()
    ipc.handle = (channel, fn) => {
      channel = String(channel)
      if (ipc._handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
      ipc._handlers.set(channel, fn)
    }
    ipc.handleOnce = (channel, fn) =>
      ipc.handle(channel, (...a) => {
        ipc._handlers.delete(String(channel))
        return fn(...a)
      })
    ipc.removeHandler = (channel) => void ipc._handlers.delete(String(channel))
    return ipc
  }

  // ---- The debugger (wc.debugger): CDP through the shell ----

  class Debugger extends EventEmitter {
    constructor(wc) {
      super()
      this.setMaxListeners(50)
      this._wc = wc
      this._attached = false
      this._emulated = false
      this._scripts = []
    }
    attach() {
      if (this._wc.isDestroyed()) throw new Error('Failed to attach to the target: it is gone')
      if (this._attached) throw new Error('Debugger is already attached to the target')
      this._attached = true
    }
    isAttached() {
      return this._attached
    }
    // Electron drops everything a session set when it detaches: the overrides and scripts go here too.
    detach() {
      if (!this._attached) return
      this._attached = false
      this._undo()
      this.emit('detach', preventable(), 'target closed')
    }
    _lost() {
      this._attached = false
      this.emit('detach', preventable(), 'target closed')
    }
    _undo() {
      const wc = this._wc
      if (wc.isDestroyed()) return
      const send = (method, params = {}) => void wc._op('cdp', { method, params }).catch(() => {})
      if (this._emulated) {
        this._emulated = false
        send('Emulation.clearDeviceMetricsOverride')
        send('Emulation.setTouchEmulationEnabled', { enabled: false })
        send('Emulation.setEmitTouchEventsForMouse', { enabled: false })
        send('Emulation.setUserAgentOverride', { userAgent: wc.getUserAgent() })
      }
      for (const identifier of this._scripts.splice(0)) send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    }
    async sendCommand(method, params = {}) {
      if (!this._attached) throw new Error('No target available')
      method = String(method)
      const wc = this._wc
      const names = EVENTS_OF[method]
      if (names) await wc._op('cdp-events', { names })
      if (method.startsWith('Emulation.')) this._emulated = true
      const r = await wc._op('cdp', { method, params: params ?? {} })
      if (method === 'Page.addScriptToEvaluateOnNewDocument' && r?.identifier) this._scripts.push(r.identifier)
      return r ?? {}
    }
  }

  // ---- Views ----

  class WebContentsView extends EventEmitter {
    constructor(options = {}) {
      super()
      const wp = options.webPreferences ?? {}
      this._bounds = { x: 0, y: 0, width: 0, height: 0 }
      this._visible = true
      this._background = null
      this._host = null // the ContentView it is in
      this.children = []
      const self = partial('WebContentsView#instance', this)
      this._self = self
      this.webContents = options.webContents ?? new ViewContents({ session: sessionOf(wp), preload: preloadName(wp.preload), view: self })
      if (wp.zoomFactor) this.webContents.setZoomFactor(wp.zoomFactor)
      // webPreferences.backgroundThrottling is left alone on purpose: honouring it would keep
      // every such page running at full power while hidden (the X tab's has it). A page that
      // must run on while hidden asks with webContents.setBackgroundThrottling(false).
      return self
    }
    // Shown, or hidden (parked if its page keeps running while hidden).
    _sendVisible() {
      const wc = this.webContents
      void wc._op('visible', { visible: this._visible, keepAlive: !this._visible && wc._keepAlive }).catch(() => {})
    }
    setBounds(b) {
      const r = { x: Math.round(b?.x ?? 0), y: Math.round(b?.y ?? 0), width: Math.max(0, Math.round(b?.width ?? 0)), height: Math.max(0, Math.round(b?.height ?? 0)) }
      this._bounds = r
      if (this.webContents._created) void this.webContents._op('bounds', { bounds: r }).catch(() => {})
    }
    getBounds() {
      return { ...this._bounds }
    }
    setVisible(v) {
      this._visible = !!v
      if (this.webContents._created && this._host) this._sendVisible()
    }
    getVisible() {
      return this._visible
    }
    setBackgroundColor(c) {
      this._background = String(c)
      if (this.webContents._created) void this.webContents._op('background', { color: this._background }).catch(() => {})
    }
    setBorderRadius() {}
    addChildView() {
      warnOnce('views inside views are not available in the shell')
    }
    removeChildView() {}
    // In window `wid` (ContentView.addChildView): made there the first time, shown and on top after.
    _addedTo(host) {
      const wc = this.webContents
      if (wc.isDestroyed()) return
      if (this._host && this._host !== host) this._host._forget(this._self)
      this._host = host
      if (!wc._created) {
        void wc._attach(host._wid, { bounds: this._bounds, visible: this._visible, background: this._background }).catch(() => {})
        return
      }
      // Into another window (the Browser tab shown in a pop-out, and back: src/main/browserPages.ts place):
      // the same page, live (guests.rs move: wv2::reparent), placed again for its new window. A page moved
      // into a window goes back to the window it was made in when that window closes (guests.rs rescue_views).
      if (wc._wid !== host._wid) {
        wc._wid = host._wid
        void wc._op('move', { parent: host._wid }).catch((e) => console.error(`[views] a page couldn’t move to another window: ${e?.message ?? e}`))
        void wc._op('bounds', { bounds: this._bounds }).catch(() => {})
      }
      this._sendVisible()
      void wc._op('raise').catch(() => {})
    }
    _removed() {
      this._host = null
      const wc = this.webContents
      if (wc._created && !wc.isDestroyed()) void wc._op('visible', { visible: false }).catch(() => {})
    }
  }

  // A window's contentView: the views added to it, in order (last on top).
  class ContentView {
    constructor(win, wid) {
      this._win = win
      this._wid = wid
      this.children = []
    }
    addChildView(view) {
      if (!view || !view.webContents) return
      const i = this.children.indexOf(view)
      if (i >= 0) this.children.splice(i, 1)
      this.children.push(view)
      view._addedTo(this)
    }
    removeChildView(view) {
      const i = this.children.indexOf(view)
      if (i < 0) return
      this.children.splice(i, 1)
      view._removed()
    }
    _forget(view) {
      const i = this.children.indexOf(view)
      if (i >= 0) this.children.splice(i, 1)
    }
    getBounds() {
      const b = this._win.getContentBounds?.() ?? { x: 0, y: 0, width: 0, height: 0 }
      return { x: 0, y: 0, width: b.width, height: b.height }
    }
    setBounds() {}
    setBackgroundColor(c) {
      this._win.setBackgroundColor?.(c)
    }
    getVisible() {
      return true
    }
    setVisible() {}
  }
  const contentViews = new Map() // wid -> ContentView
  ctx.contentViewOf = (win, wid = 1) => {
    let cv = contentViews.get(wid)
    if (!cv) {
      cv = new ContentView(win, wid)
      contentViews.set(wid, cv)
    }
    return cv
  }
  // Evani.App's own extra windows (window.cjs AppWindow, "app-<n>": pop-outs) as a view's window: the shell's
  // guests.rs APP_WID_BASE + n.
  const APP_WID_BASE = 1_000_000_000_000
  ctx.appWindowWid = (n) => APP_WID_BASE + n
  // A window closed: the views still in it close with it (the shell closed them), except a page that was moved
  // in from another window, which the shell sent back home (view.moved, before this): it only leaves this list.
  // Returns the views that closed.
  const dropContentView = (wid) => {
    const cv = contentViews.get(wid)
    contentViews.delete(wid)
    const closed = []
    for (const v of cv ? cv.children.splice(0) : []) {
      const wc = v.webContents
      // Moved in from another window (made elsewhere): the shell sends it home (rescue_views), whichever of its
      // view.moved and this window's closed comes first, so it never closes with this window.
      if (wc && wc._created && (wc._wid !== wid || (wc._home !== undefined && wc._home !== wid))) {
        if (wc._wid === wid) wc._wid = wc._home
        const home = wc._wid <= 1 ? contentViews.get(1) : contentViews.get(wc._wid)
        if (home && !home.children.includes(v)) home.children.push(v)
        if (home) v._host = home
        else if (v._host === cv) v._host = null
        v._visible = false
        continue
      }
      closed.push(v)
    }
    return closed
  }
  ctx.dropContentView = (wid) => {
    for (const v of dropContentView(wid)) v.webContents?._destroy(false)
  }

  // ---- Windows after the main one (BrowserWindow #2..., BaseWindow) ----

  const secondary = new Map() // wid -> window (proxy)
  let nextWid = 2
  class SecondaryWindow extends EventEmitter {
    constructor(options = {}, { own = true, popup = false } = {}) {
      super()
      this.setMaxListeners(100)
      this.id = nextWid++
      this._wid = this.id
      this.options = options
      this._destroyed = false
      this._visible = false
      this._focused = false
      this._minimized = false
      this._maximized = false
      this._fullscreen = false
      this._popup = popup
      this._title = options.title ?? 'Evani.App'
      this._background = options.backgroundColor ?? null
      const w = Math.round(options.width ?? 800)
      const h = Math.round(options.height ?? 600)
      this._bounds = { x: Math.round(options.x ?? 0), y: Math.round(options.y ?? 0), width: w, height: h }
      this._content = { width: w, height: h }
      this._parent = options.parent && !options.parent.isDestroyed?.() ? options.parent : null
      this._menuBar = !options.autoHideMenuBar
      const self = partial(own ? 'BrowserWindow#instance' : 'BaseWindow#instance', this)
      this._self = self
      this.contentView = ctx.contentViewOf(self, this._wid)
      const parentWid = this._parent ? (this._parent === ctx.mainWindow?.() ? 1 : this._parent._wid) : null
      this._made = call('window-create', {
        wid: this._wid,
        title: this._title,
        width: w,
        height: h,
        x: options.x,
        y: options.y,
        minWidth: options.minWidth,
        minHeight: options.minHeight,
        resizable: options.resizable,
        background: this._background,
        show: options.show !== false,
        parent: parentWid
      }).then(
        (r) => {
          if (r?.bounds) this._take(r.bounds)
          this._visible = options.show !== false
          return this._wid
        },
        (e) => {
          console.error(`[views] a window couldn’t be made: ${e?.message ?? e}`)
          setImmediate(() => this._closed())
          throw e
        }
      )
      this._made.catch(() => {})
      // A BaseWindow has no page of its own (only the views added to it).
      this.webContents = null
      if (own) {
        const wp = options.webPreferences ?? {}
        this.webContents = new ViewContents({ session: sessionOf(wp), preload: preloadName(wp.preload), window: self, type: 'window' })
        if (wp.zoomFactor) this.webContents.setZoomFactor(wp.zoomFactor)
        this._made.then(
          () => void this.webContents._attach(this._wid, { visible: true, background: this._background, fill: true }).then(() => this._viewsOnTop(), () => {}),
          () => this.webContents._destroy(false)
        )
      }
      secondary.set(this._wid, self)
      return self
    }
    _op(op, value) {
      if (this._destroyed) return
      void this._made
        .then(() => call('window-op', { wid: this._wid, op, value }))
        .then((r) => r?.bounds && this._take(r.bounds))
        .catch(() => {})
    }
    // As in Electron, the window's own page stays beneath the views added to it. The shell puts each new
    // pane on top as it is made (wv2.rs make_container), and this page is made only once the window
    // exists, after any view added straight away (accountWebWindow.ts, usageResetWindow.ts): without this
    // it covered them all (a banner page over the whole window). Raised in their order, last on top.
    _viewsOnTop() {
      if (this._destroyed) return
      for (const v of this.contentView.children) {
        const wc = v.webContents
        if (wc && wc._created && !wc.isDestroyed() && wc._wid === this._wid) void wc._op('raise').catch(() => {})
      }
    }
    _take(b) {
      this._bounds = { x: b.x, y: b.y, width: b.width, height: b.height }
      this._content = { width: b.contentWidth ?? b.width, height: b.contentHeight ?? b.height }
    }
    // What the shell says about the window (view.window-event).
    _event(name, bounds) {
      if (bounds) this._take(bounds)
      switch (name) {
        case 'focus':
          this._focused = true
          return void this.emit('focus', preventable())
        case 'blur':
          this._focused = false
          return void this.emit('blur', preventable())
        case 'resize':
          this.emit('resize', preventable())
          return void this.emit('resized', preventable())
        case 'move':
          this.emit('move', preventable())
          return void this.emit('moved', preventable())
        case 'close':
          return void this.emit('close', preventable())
        case 'closed':
          return this._closed()
      }
    }
    _closed() {
      if (this._destroyed) return
      this._destroyed = true
      this._visible = false
      secondary.delete(this._wid)
      // The shell closed this window's pages with it (a page moved in from elsewhere went back: view.moved).
      for (const v of dropContentView(this._wid)) v.webContents._destroy(false)
      this.webContents?._destroy(false)
      this.emit('closed', preventable())
      for (const child of [...secondary.values()]) if (child._parent === this._self) child.close()
    }
    _titleFromPage(ev, title) {
      this.emit('page-title-updated', ev, title, true)
      if (!ev.defaultPrevented) this.setTitle(title)
    }
    // ---- Electron's BrowserWindow ----
    loadURL(url, opts) {
      return this.webContents ? this.webContents.loadURL(url, opts) : Promise.reject(new Error('This window has no page of its own'))
    }
    loadFile(file, opts) {
      return this.webContents ? this.webContents.loadFile(file, opts) : Promise.reject(new Error('This window has no page of its own'))
    }
    isDestroyed() {
      return this._destroyed
    }
    isVisible() {
      return this._visible
    }
    isFocused() {
      return this._focused
    }
    isMinimized() {
      return this._minimized
    }
    isMaximized() {
      return this._maximized
    }
    isFullScreen() {
      return this._fullscreen
    }
    isNormal() {
      return !this._minimized && !this._maximized && !this._fullscreen
    }
    isModal() {
      return !!this.options.modal
    }
    isResizable() {
      return this.options.resizable !== false
    }
    isMenuBarVisible() {
      return this._menuBar
    }
    isAlwaysOnTop() {
      return false
    }
    show() {
      this._visible = true
      this._op('show')
    }
    showInactive() {
      this._visible = true
      this._op('show-inactive')
    }
    hide() {
      this._visible = false
      this._op('hide')
    }
    focus() {
      this._op('focus')
    }
    blur() {}
    close() {
      if (this._destroyed) return
      this._op('close')
    }
    destroy() {
      if (this._destroyed) return
      this._op('destroy')
    }
    minimize() {
      this._minimized = true
      this._op('minimize')
    }
    maximize() {
      this._maximized = true
      this._op('maximize')
    }
    unmaximize() {
      this._maximized = false
      this._op('restore')
    }
    restore() {
      this._minimized = false
      this._maximized = false
      this._op('restore')
    }
    setFullScreen(on) {
      this._fullscreen = !!on
    }
    setTitle(t) {
      this._title = String(t)
      this._op('title', this._title)
    }
    getTitle() {
      return this._title
    }
    setBackgroundColor(c) {
      this._background = String(c)
      this._op('background', this._background)
    }
    getBackgroundColor() {
      return this._background ?? '#FFFFFF'
    }
    getBounds() {
      return { ...this._bounds }
    }
    setBounds(b) {
      this._bounds = { ...this._bounds, ...b }
      this._op('bounds', this._bounds)
    }
    getContentBounds() {
      return { x: this._bounds.x, y: this._bounds.y, width: this._content.width, height: this._content.height }
    }
    setContentBounds(b) {
      this.setContentSize(b.width, b.height)
    }
    getSize() {
      return [this._bounds.width, this._bounds.height]
    }
    setSize(width, height) {
      this.setBounds({ width, height })
    }
    getContentSize() {
      return [this._content.width, this._content.height]
    }
    setContentSize(width, height) {
      this._op('content-size', { width, height })
    }
    getPosition() {
      return [this._bounds.x, this._bounds.y]
    }
    setPosition(x, y) {
      this.setBounds({ x, y })
    }
    center() {}
    setMinimumSize() {}
    setMaximumSize() {}
    setResizable() {}
    setMovable() {}
    setMinimizable() {}
    setMaximizable() {}
    setClosable() {}
    setFullScreenable() {}
    setFocusable() {}
    // Never on top of the user's other windows (CLAUDE.md: test windows never are either).
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    setIcon() {}
    setMenu() {}
    removeMenu() {}
    setMenuBarVisibility(v) {
      this._menuBar = !!v
    }
    setAutoHideMenuBar() {}
    setAppDetails() {}
    setOverlayIcon() {}
    setProgressBar() {}
    setThumbarButtons() {
      return true
    }
    flashFrame() {}
    setOpacity() {}
    getParentWindow() {
      return this._parent
    }
    getChildWindows() {
      return [...secondary.values()].filter((w) => w._parent === this._self)
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8)
    }
  }
  ctx.secondaryWindow = (options) => new SecondaryWindow(options ?? {}, { own: true })
  ctx.secondaryWindows = () => [...secondary.values()].filter((w) => !w.isDestroyed())
  // BrowserWindow.fromWebContents: a window's own page, or a view in it.
  ctx.windowOfContents = (wc) => {
    for (const w of secondary.values()) {
      if (w.webContents === wc) return w
      if (w.contentView.children.some((v) => v.webContents === wc)) return w
    }
    const main = ctx.mainWindow?.()
    if (main && contentViews.get(1)?.children.some((v) => v.webContents === wc)) return main
    return null
  }

  function BaseWindow(options = {}) {
    return new SecondaryWindow(options, { own: false })
  }
  BaseWindow.getAllWindows = () => ctx.secondaryWindows()
  BaseWindow.getFocusedWindow = () => ctx.secondaryWindows().find((w) => w.isFocused()) ?? null
  BaseWindow.fromId = (id) => secondary.get(id) ?? null

  // ---- The shell's notes and asks ----

  ctx.on('view.event', (m) => {
    if (!m || typeof m.id !== 'number') return
    forGuest(m.id, (wc) => wc._note(String(m.name), m.args ?? {}))
  })
  ctx.on('view.ipc', (m) => {
    if (!m || typeof m.id !== 'number') return
    const wc = byGuest.get(m.id)
    if (!wc || wc.isDestroyed()) {
      if (m.kind === 'invoke') void call('ipc-reply', { id: m.id, rid: m.rid, ok: false, error: 'the page is gone' }).catch(() => {})
      return
    }
    wc._message(m)
  })
  ctx.on('view.cdp-event', (m) => {
    const wc = byGuest.get(m?.id)
    if (!wc || wc.isDestroyed()) return
    if (m.method === 'Runtime.exceptionThrown' && wc._console) {
      const d = m.params?.exceptionDetails ?? {}
      const text = [d.text, d.exception?.description?.split('\n')[0]].filter(Boolean).join(' ')
      wc.emit('console-message', preventable({ level: 'error', message: text, lineNumber: d.lineNumber ?? 0, sourceId: d.url ?? '', frame: wc.mainFrame }), 3, text, d.lineNumber ?? 0, d.url ?? '')
    }
    if (wc.debugger.isAttached()) wc.debugger.emit('message', preventable(), m.method, m.params ?? {}, '')
  })
  ctx.on('view.window-event', (m) => {
    const w = secondary.get(m?.wid)
    if (w) w._event(String(m.name), m.bounds)
  })
  // A window closed with a page in it that was moved there (a popped-out Browser tab's): the shell sent the page
  // back, hidden, to window `wid` (guests.rs rescue_views). It's in that window's list now; the main code places
  // it again when it hears the window closed (src/main/browser.ts).
  ctx.on('view.moved', (m) => {
    const wc = byGuest.get(m?.id)
    const wid = Number(m?.wid)
    if (!wc || wc.isDestroyed() || !Number.isFinite(wid)) return
    wc._wid = wid
    const view = wc._view
    const to = contentViews.get(wid) ?? (wid <= 1 && ctx.mainWindow?.() ? ctx.contentViewOf(ctx.mainWindow(), 1) : null)
    if (!view || !to) return
    if (view._host && view._host !== to) view._host._forget(view)
    if (!to.children.includes(view)) to.children.push(view)
    view._host = to
    view._visible = false
  })

  const contentsOf = (id) => {
    const wc = byGuest.get(id)
    return wc && !wc.isDestroyed() ? wc : null
  }
  // Synchronous on the shell's side (its UI thread waits): answered at once.
  ctx.onAsk('view.navigate', (a) => {
    // The main page's frames (guests.rs main_frame_hooks): the main window's contents.
    if (a?.main === true) {
      const mw = ctx.mainWindow?.()
      const wc = mw && !mw.isDestroyed() ? mw.webContents : null
      return { allow: wc && typeof wc._decideNavigation === 'function' ? wc._decideNavigation(a) : false }
    }
    const wc = contentsOf(a?.id)
    return { allow: wc ? wc._decideNavigation(a) : false }
  })
  ctx.onAsk('view.permission', async (a) => {
    const wc = contentsOf(a?.id)
    return { allow: wc ? await wc._permission(a) : false }
  })
  ctx.onAsk('view.new-window', async (a) => {
    const wc = contentsOf(a?.id)
    return wc ? wc._newWindow(a) : { action: 'deny' }
  })
  ctx.onAsk('view.download', (a) => {
    const wc = contentsOf(a?.id)
    return wc ? wc._download(a) : { action: 'cancel' }
  })

  // ---- The webContents module ----

  const webContents = {
    getAllWebContents: () => ctx.allContents.filter((w) => !w.isDestroyed()),
    fromId: (id) => ctx.allContents.find((w) => w.id === id) ?? null,
    getFocusedWebContents: () => null,
    fromFrame: () => null,
    fromDevToolsTargetId: () => null
  }

  return {
    electron: {
      BaseWindow,
      WebContentsView,
      session: partial('session', { get defaultSession() { return fromPartition('') }, fromPartition, fromPath }),
      webContents: partial('webContents', webContents)
    },
    shell: {}
  }
}

module.exports = { install, failedLoad }
