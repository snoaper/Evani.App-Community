// The OS's own pieces (owner: the native worker, DECISIONS.md S8, "Stage 2
// native"; the shell's side is native.rs and titlebar.rs, ops "native.*"):
// screen, powerMonitor, Notification, dialog, clipboard, shell,
// globalShortcut, Menu/MenuItem, Tray, desktopCapturer, nativeImage, the
// app's locale and AppUserModelID, the main window's caption buttons,
// hookWindowMessage and taskbar overlay icon, and child_process.spawn's
// detached children (they leave the app's job through the shell).
//
// The shell decides whether an outward action (a notification, the tray, a
// link opened...) is done or, in a test run, only recorded. Synchronous
// getters start from <profile>/rust-shell/native-init.json, which the shell
// writes before the sidecar starts, and the shell's notes keep them current.

'use strict'
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const images = require('./native-image.cjs')

function readInit() {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.env.VIBEDECK_PROFILE || '', 'rust-shell', 'native-init.json'), 'utf8'))
  } catch {
    return {}
  }
}

const FALLBACK_DISPLAY = { id: 1, label: '', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, size: { width: 1920, height: 1080 }, workAreaSize: { width: 1920, height: 1040 }, scaleFactor: 1, rotation: 0, internal: false, monochrome: false, touchSupport: 'unknown', accelerometerSupport: 'unknown', colorDepth: 24, colorSpace: '', depthPerComponent: 8, displayFrequency: 60, detected: true, nativeOrigin: { x: 0, y: 0 } }

function install(ctx) {
  const { partial, note } = ctx
  const init = readInit()
  const sys = init.system ?? {}
  const warn = (what) => (e) => console.error(`[native] ${what}: ${e?.message ?? e}`)

  // ---- screen ----

  let displays = Array.isArray(sys.displays) && sys.displays.length ? sys.displays : [FALLBACK_DISPLAY]
  let primary = sys.primary ?? displays[0]
  let cursor = sys.cursor ?? { x: 0, y: 0 }
  const screenEvents = new EventEmitter()
  const contains = (b, p) => p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height
  const distance = (b, p) => Math.hypot(Math.max(b.x - p.x, 0, p.x - (b.x + b.width - 1)), Math.max(b.y - p.y, 0, p.y - (b.y + b.height - 1)))
  function nearestPoint(p) {
    const pt = { x: Number(p?.x) || 0, y: Number(p?.y) || 0 }
    return displays.find((d) => contains(d.bounds, pt)) ?? displays.reduce((a, d) => (distance(d.bounds, pt) < distance(a.bounds, pt) ? d : a), displays[0])
  }
  function matching(r) {
    const overlap = (b) => Math.max(0, Math.min(b.x + b.width, r.x + r.width) - Math.max(b.x, r.x)) * Math.max(0, Math.min(b.y + b.height, r.y + r.height) - Math.max(b.y, r.y))
    let best = null
    let most = 0
    for (const d of displays) {
      const o = overlap(d.bounds)
      if (o > most) [best, most] = [d, o]
    }
    return best ?? nearestPoint({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
  }
  // DIP <-> physical pixels through a display's own origin and scale (Electron's rule).
  function toScreen(d, r) {
    const s = d.scaleFactor || 1
    const o = d.nativeOrigin ?? d.bounds
    return { x: Math.round(o.x + (r.x - d.bounds.x) * s), y: Math.round(o.y + (r.y - d.bounds.y) * s), width: Math.round(r.width * s), height: Math.round(r.height * s) }
  }
  function toDip(d, r) {
    const s = d.scaleFactor || 1
    const o = d.nativeOrigin ?? d.bounds
    return { x: Math.round(d.bounds.x + (r.x - o.x) / s), y: Math.round(d.bounds.y + (r.y - o.y) / s), width: Math.round(r.width / s), height: Math.round(r.height / s) }
  }
  const physicalDisplay = (r) => displays.find((d) => contains({ ...(d.nativeOrigin ?? d.bounds), width: d.bounds.width * (d.scaleFactor || 1), height: d.bounds.height * (d.scaleFactor || 1) }, r)) ?? primary
  const screen = Object.assign(screenEvents, {
    getAllDisplays: () => displays.map((d) => ({ ...d })),
    getPrimaryDisplay: () => ({ ...primary }),
    getDisplayNearestPoint: (p) => ({ ...nearestPoint(p) }),
    getDisplayMatching: (r) => ({ ...matching(r) }),
    getCursorScreenPoint: () => ({ ...cursor }),
    dipToScreenRect: (_win, r) => toScreen(matching(r), r),
    screenToDipRect: (_win, r) => toDip(physicalDisplay(r), r),
    dipToScreenPoint: (p) => {
      const r = toScreen(nearestPoint(p), { ...p, width: 0, height: 0 })
      return { x: r.x, y: r.y }
    },
    screenToDipPoint: (p) => {
      const r = toDip(physicalDisplay(p), { ...p, width: 0, height: 0 })
      return { x: r.x, y: r.y }
    }
  })
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  ctx.on('native.screen', (a) => {
    if (!Array.isArray(a?.displays) || !a.displays.length) return
    const before = new Map(displays.map((d) => [d.id, d]))
    const after = new Map(a.displays.map((d) => [d.id, d]))
    displays = a.displays
    primary = a.primary ?? displays[0]
    const ev = () => ({ preventDefault() {}, defaultPrevented: false })
    for (const [id, d] of after) if (!before.has(id)) screen.emit('display-added', ev(), { ...d })
    for (const [id, d] of before) if (!after.has(id)) screen.emit('display-removed', ev(), { ...d })
    for (const [id, d] of after) {
      const old = before.get(id)
      if (!old) continue
      const changed = ['bounds', 'workArea', 'scaleFactor', 'rotation'].filter((k) => !same(old[k], d[k]))
      if (changed.length) screen.emit('display-metrics-changed', ev(), { ...d }, changed)
    }
  })

  // ---- powerMonitor ----

  let idle = Number(sys.idle) || 0
  let onBattery = !!sys.onBattery
  let locked = false
  ctx.on('native.tick', (a) => {
    if (a?.cursor) cursor = a.cursor
    if (typeof a?.idle === 'number') idle = a.idle
  })
  const powerMonitor = new EventEmitter()
  Object.defineProperties(
    powerMonitor,
    Object.getOwnPropertyDescriptors({
      getSystemIdleTime: () => idle,
      getSystemIdleState: (threshold) => (locked ? 'locked' : idle >= Number(threshold) ? 'idle' : 'active'),
      isOnBatteryPower: () => onBattery,
      get onBatteryPower() {
        return onBattery
      },
      getCurrentThermalState: () => 'unknown'
    })
  )
  ctx.on('native.power', (a) => {
    const name = String(a?.event ?? '')
    if (name === 'lock-screen') locked = true
    if (name === 'unlock-screen') locked = false
    if (name === 'on-battery' || name === 'on-ac') {
      if (onBattery === (name === 'on-battery')) return
      onBattery = name === 'on-battery'
    }
    if (name) powerMonitor.emit(name, { preventDefault() {} })
  })

  // ---- Notification ----

  let seq = 0
  const toasts = new Map() // id -> Notification, until it closes or fails
  class Notification extends EventEmitter {
    static isSupported() {
      return process.platform === 'win32'
    }
    constructor(opts = {}) {
      super()
      this._id = `n${++seq}`
      Object.assign(this, { title: '', subtitle: '', body: '', silent: false }, opts)
    }
    show() {
      toasts.set(this._id, this)
      // Old ones the OS never reported closed: let them go after a while.
      if (toasts.size > 200) toasts.delete(toasts.keys().next().value)
      ctx.call('native.notify.show', { id: this._id, title: String(this.title ?? ''), body: String(this.body ?? ''), silent: !!this.silent }).then(
        () => this.emit('show', { preventDefault() {} }),
        (e) => {
          toasts.delete(this._id)
          this.emit('failed', { preventDefault() {} }, e?.message ?? String(e))
        }
      )
    }
    close() {
      toasts.delete(this._id)
      ctx.call('native.notify.close', { id: this._id }).catch(warn('closing a notification'))
    }
  }
  ctx.on('native.notify', (a) => {
    const n = toasts.get(a?.id)
    if (!n) return
    if (a.event === 'close' || a.event === 'failed') toasts.delete(a.id)
    if (a.event === 'failed') n.emit('failed', { preventDefault() {} }, 'Windows could not show the notification')
    else n.emit(a.event, { preventDefault() {} })
  })

  // ---- dialog (async forms; the Sync forms the main code never uses stay stubs) ----

  // Electron's dialog calls take an optional window first.
  const opts = (a) => (a.length > 1 || (a[0] && typeof a[0] === 'object' && 'webContents' in a[0]) ? a[1] : a[0]) ?? {}
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]))
  const FILE_KEYS = ['title', 'defaultPath', 'buttonLabel', 'filters', 'properties', 'message', 'nameFieldLabel']
  const dialog = {
    showOpenDialog: (...a) => ctx.call('native.dialog.open', pick(opts(a), FILE_KEYS)),
    showSaveDialog: (...a) => ctx.call('native.dialog.save', pick(opts(a), FILE_KEYS)),
    showMessageBox: (...a) => ctx.call('native.dialog.message', pick(opts(a), ['type', 'buttons', 'defaultId', 'cancelId', 'title', 'message', 'detail', 'checkboxLabel', 'checkboxChecked', 'noLink'])),
    showErrorBox: (title, content) => {
      console.error(`[dialog] ${title}: ${content}`)
      ctx.call('native.dialog.error', { title: String(title ?? ''), content: String(content ?? '') }).catch(warn('the error box'))
    },
    // Electron blocks here; the sidecar can't, so these answer "cancelled".
    showOpenDialogSync: () => (note('dialog.showOpenDialogSync', true), undefined),
    showSaveDialogSync: () => (note('dialog.showSaveDialogSync', true), undefined),
    showMessageBoxSync: (...a) => (note('dialog.showMessageBoxSync', true), opts(a).cancelId ?? 0)
  }

  // ---- clipboard (the main code awaits these: keyVault) ----

  const clipboard = {
    readText: () => ctx.call('native.clipboard.readText', {}),
    writeText: (text) => ctx.call('native.clipboard.writeText', { text: String(text ?? '') }),
    // A picture (a custom tab's Copy: customTabs.ts tabCopySave), sent as PNG; the shell decodes it.
    writeImage: (img) => {
      const png = images.isNativeImage(img) ? img.toPNG() : null
      if (!png || !png.length) return Promise.reject(new Error('there is no picture to copy'))
      return ctx.call('native.clipboard.writeImage', { png: png.toString('base64') })
    },
    clear: () => ctx.call('native.clipboard.clear', {})
  }

  // ---- shell: links, files and folders open outside the app's job ----

  const webOrMail = (url) => {
    try {
      return ['http:', 'https:', 'mailto:'].includes(new URL(url).protocol)
    } catch {
      return false
    }
  }
  const shell = {
    openExternal: (url) => {
      url = String(url)
      if (!webOrMail(url)) return Promise.reject(new Error(`Only http, https and mailto links open here, not ${JSON.stringify(url)}`))
      return ctx.call('native.shell.openExternal', { url }).then(() => undefined)
    },
    openPath: (p) => ctx.call('native.shell.openPath', { path: String(p) }).then((r) => String(r ?? ''), (e) => e?.message ?? String(e)),
    showItemInFolder: (p) => void ctx.call('native.shell.showItemInFolder', { path: String(p) }).catch(warn('showing a file in its folder')),
    beep: () => {}
  }

  // ---- globalShortcut: Electron's register is synchronous, so the syntax is
  // checked here and an OS refusal (another app has the keys) is only logged ----

  const MODIFIERS = new Map(Object.entries({ command: 'Super', cmd: 'Super', super: 'Super', meta: 'Super', control: 'Control', ctrl: 'Control', commandorcontrol: 'Control', cmdorctrl: 'Control', alt: 'Alt', option: 'Alt', altgr: 'Control+Alt', shift: 'Shift' }))
  const KEY_NAMES = new Map(Object.entries({ return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', space: 'Space', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', up: 'Up', down: 'Down', left: 'Left', right: 'Right', capslock: 'CapsLock', numlock: 'NumLock', scrolllock: 'ScrollLock', printscreen: 'PrintScreen', plus: 'Shift+Equal', volumeup: 'VolumeUp', volumedown: 'VolumeDown', volumemute: 'VolumeMute', medianexttrack: 'MediaTrackNext', mediaprevioustrack: 'MediaTrackPrevious', mediastop: 'MediaStop', mediaplaypause: 'MediaPlayPause', numdec: 'NumDecimal', numadd: 'NumAdd', numsub: 'NumSubtract', nummult: 'NumMultiply', numdiv: 'NumDivide' }))
  // Electron's accelerator -> the shell's ("Control+Alt+Escape"); throws on bad syntax, as Electron does.
  function toShellAccel(accel) {
    const s = String(accel ?? '')
    const parts = s.split('+')
    const bad = () => new TypeError(`Error processing argument at index 0, conversion failure from ${s}`)
    if (!s || parts.some((p) => !p.trim())) throw bad()
    const mods = []
    let key = null
    for (const raw of parts) {
      const t = raw.trim().toLowerCase()
      if (MODIFIERS.has(t) && key === null) {
        mods.push(MODIFIERS.get(t))
        continue
      }
      if (key !== null) throw bad()
      if (KEY_NAMES.has(t)) key = KEY_NAMES.get(t)
      else if (/^[a-z0-9]$/.test(t)) key = t.toUpperCase()
      else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(t)) key = t.toUpperCase()
      else if (/^num[0-9]$/.test(t)) key = `Num${t.slice(3)}`
      else if (/^[`\\[\],=\-.';/]$/.test(t)) key = t
      else throw bad()
    }
    if (key === null) throw bad()
    return [...new Set([...mods.join('+').split('+').filter(Boolean), ...key.split('+')])].join('+')
  }
  const shortcuts = new Map() // Electron accelerator -> { shell, fn }
  ctx.on('native.shortcut', (a) => {
    for (const s of shortcuts.values()) if (s.shell === a?.accel) s.fn()
  })
  const globalShortcut = {
    register: (accel, fn) => {
      const shellAccel = toShellAccel(accel)
      if (shortcuts.has(accel)) return false
      shortcuts.set(accel, { shell: shellAccel, fn })
      ctx.call('native.shortcut.register', { accel: shellAccel }).catch((e) => {
        shortcuts.delete(accel)
        console.error(`[native] couldn't register the shortcut ${accel}: ${e?.message ?? e}`)
      })
      return true
    },
    registerAll: (list, fn) => list.forEach((a) => globalShortcut.register(a, fn)),
    isRegistered: (accel) => shortcuts.has(accel),
    unregister: (accel) => {
      const s = shortcuts.get(accel)
      if (!s) return
      shortcuts.delete(accel)
      ctx.call('native.shortcut.unregister', { accel: s.shell }).catch(warn('unregistering a shortcut'))
    },
    unregisterAll: () => [...shortcuts.keys()].forEach((a) => globalShortcut.unregister(a))
  }

  // ---- Menu and MenuItem: sent as plain items with ids; a click comes back by id ----

  let menuSeq = 0
  const live = new Map() // owner ("tray:<id>", "popup") -> Map(id -> item)
  const ROLE_LABELS = { undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All', quit: 'Quit', minimize: 'Minimize', close: 'Close', reload: 'Reload' }
  class MenuItem {
    constructor(o = {}) {
      const submenu = o.submenu instanceof Menu ? o.submenu : Array.isArray(o.submenu) ? Menu.buildFromTemplate(o.submenu) : undefined
      Object.assign(this, {
        id: o.id,
        role: o.role,
        type: o.type ?? (submenu ? 'submenu' : 'normal'),
        label: o.label ?? (o.role ? ROLE_LABELS[o.role] ?? o.role : ''),
        sublabel: o.sublabel ?? '',
        toolTip: o.toolTip ?? '',
        accelerator: o.accelerator,
        enabled: o.enabled !== false,
        visible: o.visible !== false,
        checked: !!o.checked,
        submenu,
        click: typeof o.click === 'function' ? o.click : undefined,
        menu: null
      })
      this._wire = `m${++menuSeq}`
    }
  }
  class Menu extends EventEmitter {
    constructor() {
      super()
      this.items = []
    }
    static buildFromTemplate(template) {
      const m = new Menu()
      for (const t of template ?? []) m.append(t instanceof MenuItem ? t : new MenuItem(t))
      return m
    }
    static setApplicationMenu() {}
    static getApplicationMenu() {
      return null
    }
    append(item) {
      item.menu = this
      this.items.push(item)
    }
    insert(pos, item) {
      item.menu = this
      this.items.splice(pos, 0, item)
    }
    getMenuItemById(id) {
      for (const it of this.items) {
        if (it.id === id) return it
        const sub = it.submenu?.getMenuItemById(id)
        if (sub) return sub
      }
      return null
    }
    popup(o = {}) {
      const items = wire(this, 'popup')
      this.emit('menu-will-show', { preventDefault() {} })
      const x = typeof o.x === 'number' ? o.x : undefined
      const y = typeof o.y === 'number' ? o.y : undefined
      ctx.call('native.menu.popup', { items, x, y }).then(
        () => {
          this.emit('menu-will-close', { preventDefault() {} })
          o.callback?.()
        },
        warn('the pop-up menu')
      )
    }
    closePopup() {}
  }
  // The menu as the shell builds it; `owner` remembers which ids are live.
  function wire(menu, owner) {
    const ids = new Map()
    const walk = (m) =>
      m.items.map((it) => {
        ids.set(it._wire, it)
        const w = { id: it._wire, type: it.type, label: String(it.label ?? ''), enabled: it.enabled, visible: it.visible, checked: it.checked }
        if (it.accelerator) {
          try {
            w.accelerator = toShellAccel(it.accelerator)
          } catch {}
        }
        if (it.submenu) w.submenu = walk(it.submenu)
        return w
      })
    const items = walk(menu)
    live.set(owner, ids)
    return items
  }
  ctx.on('native.menu-click', (a) => {
    for (const ids of live.values()) {
      const it = ids.get(a?.id)
      if (!it) continue
      if (it.type === 'checkbox') it.checked = !it.checked
      if (it.type === 'radio') {
        for (const sib of it.menu?.items ?? []) if (sib.type === 'radio') sib.checked = false
        it.checked = true
      }
      try {
        it.click?.(it, ctx.mainWindow?.() ?? null, { triggeredByAccelerator: false })
      } catch (e) {
        console.error(`[native] a menu item's click failed: ${e?.stack ?? e}`)
      }
      return
    }
  })

  // ---- Tray ----

  const primaryScale = () => primary?.scaleFactor || 1
  // A tray icon at about 16 DIP: the nearest entry of an .ico, else the image scaled.
  function trayIcon(image) {
    let img = null
    const want = Math.round(16 * primaryScale())
    if (typeof image === 'string') {
      if (/\.ico$/i.test(image)) {
        try {
          const list = images.icoEntries(fs.readFileSync(image))
          const score = (e) => (e.width >= want ? e.width - want : 1000 + want - e.width)
          const best = list.reduce((a, e) => (!a || score(e) < score(a) ? e : a), null)
          if (best) img = best.image
        } catch {}
      }
      img ??= images.createFromPath(image)
    } else if (images.isNativeImage(image)) img = image
    if (!img || img.isEmpty()) return null
    if (img.getSize().width !== want) img = img.resize({ width: want, height: want, quality: 'best' })
    const { width, height, data } = img.rgba()
    return { width, height, rgba: Buffer.from(data.buffer, data.byteOffset, data.byteLength) }
  }
  let traySeq = 0
  const trays = new Map()
  ctx.on('native.tray', (a) => {
    const t = trays.get(a?.id)
    if (!t || t._destroyed) return
    t.emit(a.event, { preventDefault() {}, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }, { x: 0, y: 0, width: 0, height: 0 })
  })
  class Tray extends EventEmitter {
    constructor(image) {
      super()
      const icon = trayIcon(image)
      if (!icon) throw new Error('Failed to load image from path')
      this._id = `tray${++traySeq}`
      this._destroyed = false
      this._menu = null
      trays.set(this._id, this)
      this._set({ icon })
    }
    _set(extra) {
      if (this._destroyed) return
      ctx.call('native.tray.set', { id: this._id, ...extra }).catch(warn('the tray icon'))
    }
    setImage(image) {
      const icon = trayIcon(image)
      if (icon) this._set({ icon })
    }
    setPressedImage() {}
    setToolTip(text) {
      this._set({ tooltip: String(text ?? '') })
    }
    setTitle() {}
    getTitle() {
      return ''
    }
    setContextMenu(menu) {
      this._menu = menu ?? null
      this._set({ menu: menu ? wire(menu, `tray:${this._id}`) : [] })
    }
    popUpContextMenu(menu) {
      ;(menu ?? this._menu)?.popup({})
    }
    closeContextMenu() {}
    displayBalloon(o = {}) {
      if (this._destroyed) return
      ctx.call('native.tray.balloon', { id: this._id, title: String(o.title ?? ''), content: String(o.content ?? '') }).catch(warn('the tray balloon'))
    }
    removeBalloon() {}
    focus() {}
    getBounds() {
      return { x: 0, y: 0, width: 0, height: 0 }
    }
    isDestroyed() {
      return this._destroyed
    }
    destroy() {
      if (this._destroyed) return
      this._destroyed = true
      trays.delete(this._id)
      live.delete(`tray:${this._id}`)
      ctx.call('native.tray.destroy', { id: this._id }).catch(warn('removing the tray icon'))
    }
  }

  // ---- desktopCapturer: the list only (WatchPanel's capture stream is Electron's own; PARITY.md) ----

  const desktopCapturer = {
    getSources: (o = {}) =>
      ctx.call('native.desktop.sources', { types: o.types ?? ['window', 'screen'] }).then((list) =>
        (list ?? []).map((s) => ({ id: s.id, name: s.name, display_id: s.display_id ?? '', thumbnail: images.createEmpty(), appIcon: null }))
      )
  }

  // ---- The app's locale and AppUserModelID (app.cjs is another module's) ----

  const app = ctx.appEvents
  if (app) {
    const loc = init.locale ?? {}
    const preferred = Array.isArray(loc.preferred) && loc.preferred.length ? loc.preferred : [loc.app || 'en-US']
    app.getLocale = () => loc.app || preferred[0]
    app.getPreferredSystemLanguages = () => [...preferred]
    app.getSystemLocale = () => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().locale
      } catch {
        return preferred[0]
      }
    }
    const setAumid = app.setAppUserModelId
    app.setAppUserModelId = (id) => {
      setAumid?.call(app, id)
      ctx.call('native.aumid', { id: String(id) }).catch(warn('the app id'))
    }
  }

  // ---- The main window: caption buttons, hookWindowMessage, taskbar overlay (window.cjs calls this) ----

  const hooks = new Map() // msg -> fn(wParam, lParam)
  ctx.on('native.wndmsg', (a) => {
    const fn = hooks.get(a?.msg)
    if (!fn) return
    const buf = (v) => (v instanceof Uint8Array ? Buffer.from(v) : Buffer.alloc(8))
    fn(buf(a.wParam), buf(a.lParam))
  })
  ctx.onMainWindow = (win, options = {}) => {
    win.hookWindowMessage = (msg, fn) => {
      msg = Number(msg)
      hooks.set(msg, fn)
      ctx.call('native.hook', { msg, on: true }).catch(warn('watching a window message'))
    }
    win.unhookWindowMessage = (msg) => {
      msg = Number(msg)
      if (!hooks.delete(msg)) return
      ctx.call('native.hook', { msg, on: false }).catch(warn('watching a window message'))
    }
    win.isWindowMessageHooked = (msg) => hooks.has(Number(msg))
    win.unhookAllWindowMessages = () => [...hooks.keys()].forEach((m) => win.unhookWindowMessage(m))
    win.setTitleBarOverlay = (o = {}) => {
      ctx.call('native.titlebar', pick(o, ['color', 'symbolColor', 'height'])).catch(warn('the caption buttons'))
    }
    win.setOverlayIcon = (image, description) => {
      const img = images.isNativeImage(image) && !image.isEmpty() ? image.rgba() : null
      const icon = img ? { width: img.width, height: img.height, rgba: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength) } : {}
      ctx.call('native.overlay-icon', { ...icon, description: String(description ?? '') }).catch(warn('the taskbar icon'))
    }
    if (options.titleBarStyle === 'hidden' && options.titleBarOverlay) win.setTitleBarOverlay(options.titleBarOverlay === true ? {} : options.titleBarOverlay)
  }

  // ---- Detached children leave the app's job (update.ts, design.ts) ----

  if (process.env.EVANI_SHELL === '1' && process.platform === 'win32') wrapSpawn(ctx)

  return {
    electron: {
      screen: partial('screen', screen),
      powerMonitor: partial('powerMonitor', powerMonitor),
      shell: partial('shell', shell),
      nativeImage: partial('nativeImage', images),
      Notification,
      dialog: partial('dialog', dialog),
      globalShortcut: partial('globalShortcut', globalShortcut),
      clipboard: partial('clipboard', clipboard),
      Menu,
      MenuItem,
      Tray,
      desktopCapturer: partial('desktopCapturer', desktopCapturer)
    },
    shell: {}
  }
}

// child_process.spawn(file, args, {detached: true}) inside the app's job would
// die with the app (DECISIONS.md P2), so the shell starts it outside the job
// (native.spawn-detached) and this returns a ChildProcess look-alike: pid,
// unref/ref/kill, and 'spawn', 'error', 'exit' and 'close'. Only children
// that need no pipes (stdio 'ignore'); anything else is Node's own spawn.
//
// Its 'exit' is never lost (the E.Mesh review's N1, TOOL-47): the child is
// known by its id before the shell is asked to start it, so the shell's
// native.child-exit finds it even when it comes in the same read as the
// start's reply (the app's main thread was busy while the child ran and
// ended), or before it; an exit seen before the reply waits for 'spawn', as
// Node orders them. kill() never goes by the process id, which Windows gives
// to the next program once a process has gone: the shell ends the process
// through its own handle (native.child-kill, by this id), or does nothing once
// it has ended. evaniEndTree() (with the spawn option evaniOwnJob, which has
// the shell start it in a job of its own) ends that job: exactly the tree it
// started. Each start and kill is one of the calls a quit waits for, briefly
// (ctx.track, app.cjs), so a stop begun in a quit handler reaches the shell
// before the app ends.
function wrapSpawn(ctx) {
  const cp = require('node:child_process')
  const realSpawn = cp.spawn
  const children = new Map() // id -> what its exit does
  // This run's own tag: a restarted sidecar's ids never name the last one's children (the shell keeps them by id).
  const run = require('node:crypto').randomBytes(6).toString('hex')
  let seq = 0
  const track = (p) => {
    try {
      if (typeof ctx.track === 'function') ctx.track(p)
    } catch {}
    return p
  }
  ctx.on('native.child-exit', (a) => {
    const exited = children.get(a?.id)
    if (!exited) return
    children.delete(a.id)
    exited(typeof a.code === 'number' ? a.code : null)
  })
  const ignored = (stdio) => stdio === 'ignore' || (Array.isArray(stdio) && stdio.length >= 3 && stdio.slice(0, 3).every((s) => s === 'ignore'))
  cp.spawn = function spawn(file, args, options) {
    let list = args
    let o = options
    if (!Array.isArray(list)) {
      o = list
      list = []
    }
    if (!o || !o.detached || o.shell || !ignored(o.stdio)) return realSpawn.apply(this, arguments)
    const id = `c${run}.${++seq}`
    const env = Object.fromEntries(Object.entries(o.env ?? process.env).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    const child = new EventEmitter()
    let replied = false
    let ended = false // its exit is known (given or still waiting for 'spawn'), or it never started
    let early = null // an exit the shell reported before its start's reply was read
    let unkept = false // the shell's reply said it keeps no handle to it ("kept": false): it can't prove what is this child's
    const exit = (code) => {
      child.exitCode = code
      child.emit('exit', code, null)
      child.emit('close', code, null)
    }
    // Known before the shell is asked: its exit can't come too early to be matched.
    children.set(id, (code) => {
      ended = true
      if (replied) exit(code)
      else early = { code }
    })
    // Ends it through the shell's own handle (the whole job with tree): 'ended', 'gone' (it had ended: nothing was done),
    // 'no-tree' (no job of its own: nothing was done) or 'failed'. A child the shell said it doesn't keep ('kept': false) can't
    // be proven this one: nothing is asked or ended and the answer is 'failed', never the shell's 'gone' for an id it doesn't
    // know (the third review's note c), also when that reply comes while the kill is on its way.
    const end = (tree) =>
      ended
        ? Promise.resolve('gone')
        : unkept
          ? Promise.resolve('failed')
          : track(ctx.call('native.child-kill', { id, tree })).then(
              (r) => (unkept ? 'failed' : typeof r === 'string' ? r : 'failed'),
              () => 'failed'
            )
    Object.assign(child, {
      pid: undefined,
      stdin: null,
      stdout: null,
      stderr: null,
      stdio: [null, null, null],
      exitCode: null,
      signalCode: null,
      killed: false,
      connected: false,
      spawnfile: String(file),
      spawnargs: [String(file), ...list.map(String)],
      unref() {},
      ref() {},
      disconnect() {},
      // Any signal ends it (Windows has no others); by the shell's handle, sent in order after its start, never by its id.
      // Signal 0 only says whether it still runs, as Node's does (the third review's note d): nothing is sent or ended.
      kill(sig) {
        if (sig === 0) return !ended
        if (ended || unkept) return false
        void end(false)
        child.killed = true
        return true
      },
      // Evani.App's own: the whole tree the shell started for it (spawn option evaniOwnJob), never one found by process ids.
      evaniEndTree: () => end(true)
    })
    // hidden: only on the explicit option evaniNoConsoleWindow (E.Mesh's starts, TOOL-47): no console program it runs shows a
    // window (procown outward_flags). job: only on evaniOwnJob (E.Mesh's Install): it starts in a job of its own. Every other
    // detached start keeps its old flags.
    track(ctx.call('native.spawn-detached', { id, file: String(file), args: list.map(String), cwd: o.cwd ? String(o.cwd) : '', env, verbatim: !!o.windowsVerbatimArguments, hidden: o.evaniNoConsoleWindow === true, job: o.evaniOwnJob === true })).then(
      (r) => {
        child.pid = r?.pid
        unkept = r?.kept === false
        replied = true
        child.emit('spawn')
        if (early) exit(early.code)
      },
      (e) => {
        children.delete(id)
        ended = true
        const err = Object.assign(new Error(e?.message ?? `spawn ${file} ENOENT`), { errno: -4058, code: 'ENOENT', syscall: `spawn ${file}`, path: String(file), spawnargs: list.map(String) })
        child.emit('error', err)
        child.emit('close', -4058, null)
      }
    )
    return child
  }
}

// wrapSpawn: also for tests/emeshExitRace.test.mjs, which runs it over a real socket against a fake shell.
module.exports = { install, wrapSpawn }
