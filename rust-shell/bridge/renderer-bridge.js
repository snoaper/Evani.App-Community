// Evani.App's preload in the Rust shell (stage 1; rust-shell/DECISIONS.md).
//
// The shell runs this as the main page's init script, top frame only, before
// any page script. It is the same preload file Electron runs
// (out/preload/index.js, inserted at the marker below), given a
// require('electron') whose ipcRenderer talks over Tauri IPC to the shell,
// which relays to the main-process code in the Node sidecar. So window.api
// has exactly the same shape, and the renderer code is unchanged.
//
//   ipcRenderer.invoke  -> bridge_invoke {id, channel, args}; the answer comes
//                          back as a "result" through __evaniBridgeEmit
//   ipcRenderer.send    -> bridge_send {channel, args}
//   webContents.send    <- an "event" through __evaniBridgeEmit
//
// Calls keep their order (as Electron's IPC does): the first call settles
// Tauri's route (its fetch route is refused by the page's own CSP, so it
// uses postMessage, which is ordered), and every call waits for that.
// Bytes and dates travel as {__evani:'bytes',b64} / {__evani:'date',v}.
//
// There is no isolated world here (Electron's contextIsolation): the trust
// line is the webview. Only this page has the bridge; the shell answers the
// webview "main" on its own origin only, and web pages (Browser tab) are
// separate webviews Tauri gives no IPC.

;(function () {
  'use strict'
  if (window.top !== window.self || window.__evaniBridgeEmit) return

  const tauri = () => window.__TAURI_INTERNALS__
  const page = Math.random().toString(36).slice(2, 10)
  let next = 0
  const pending = new Map() // id -> { channel, resolve, reject }
  const listeners = new Map() // channel -> Set<fn>

  // ---- Encoding ----

  function toB64(u8) {
    let s = ''
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000))
    return btoa(s)
  }
  function fromB64(b64) {
    const s = atob(b64)
    const u8 = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i)
    return u8
  }
  function replacer(key, value) {
    const orig = this[key]
    if (orig instanceof Date) return { __evani: 'date', v: orig.getTime() }
    if (ArrayBuffer.isView(orig)) return { __evani: 'bytes', b64: toB64(new Uint8Array(orig.buffer, orig.byteOffset, orig.byteLength)) }
    if (orig instanceof ArrayBuffer) return { __evani: 'bytes', b64: toB64(new Uint8Array(orig)) }
    if (orig instanceof Map) return Object.fromEntries(orig)
    if (orig instanceof Set) return [...orig]
    return value
  }
  const encode = (args) => JSON.parse(JSON.stringify(args, replacer) ?? 'null')
  function revive(v) {
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = revive(v[i])
      return v
    }
    if (typeof v.__evani === 'string') {
      if (v.__evani === 'bytes') return fromB64(v.b64)
      if (v.__evani === 'date') return new Date(v.v)
    }
    for (const k in v) v[k] = revive(v[k])
    return v
  }

  // ---- To the shell, in order ----

  let route = null
  const ready = () => (route ??= Promise.resolve().then(() => tauri().invoke('bridge_hello')).catch((e) => console.error('[bridge] the shell did not answer', e)))

  function invoke(channel, ...args) {
    return new Promise((resolve, reject) => {
      const id = `${page}:${++next}`
      pending.set(id, { channel, resolve, reject })
      let payload
      try {
        payload = { id, channel, args: encode(args) }
      } catch (e) {
        pending.delete(id)
        return reject(new Error(`Error invoking remote method '${channel}': Error: An object could not be cloned.`))
      }
      ready().then(() =>
        tauri()
          .invoke('bridge_invoke', payload)
          .catch((e) => {
            pending.delete(id)
            reject(new Error(`Error invoking remote method '${channel}': ${e}`))
          })
      )
    })
  }

  function send(channel, ...args) {
    let payload
    try {
      payload = { channel, args: encode(args) }
    } catch {
      throw new Error('An object could not be cloned.')
    }
    ready().then(() => tauri().invoke('bridge_send', payload).catch((e) => console.error(`[bridge] ${channel}: ${e}`)))
  }

  // ---- MessagePorts from the sidecar (webContents.postMessage with ports) ----
  // The page gets a real MessagePort; its twin here relays both ways: the
  // sidecar's messages come as the reserved event PORT_CHANNEL, the page's go
  // back through bridge_port (utility.cjs is the other side).

  const PORT_CHANNEL = '__evani:port'
  const portEnds = new Map() // id -> our end of the page's port
  function portBack(id, payload) {
    ready().then(() => tauri().invoke('bridge_port', { id, ...payload }).catch((e) => console.error(`[bridge] port: ${e}`)))
  }
  function pagePort(id) {
    const ch = new MessageChannel()
    portEnds.set(id, ch.port1)
    ch.port1.onmessage = (e) => {
      let data
      try {
        data = encode(e.data)
      } catch {
        return console.error('[bridge] port: An object could not be cloned.')
      }
      portBack(id, { data })
    }
    // The page closed its end (Chromium's MessagePort 'close' event).
    ch.port1.addEventListener('close', () => {
      if (portEnds.delete(id)) portBack(id, { close: true })
    })
    return ch.port2
  }
  function portMessage(m) {
    const end = m && portEnds.get(m.id)
    if (!end) return
    if (m.close) {
      portEnds.delete(m.id)
      end.close()
    } else end.postMessage(m.data)
  }

  // ---- From the shell ----

  Object.defineProperty(window, '__evaniBridgeEmit', {
    value(msg) {
      if (!msg || typeof msg !== 'object') return
      if (msg.t === 'result') {
        const p = pending.get(msg.id)
        if (!p) return // an answer for the page before a reload
        pending.delete(msg.id)
        if (msg.ok) p.resolve(revive(msg.value))
        else p.reject(new Error(`Error invoking remote method '${p.channel}': ${msg.error}`))
        return
      }
      if (msg.t === 'event') {
        if (msg.channel === PORT_CHANNEL) return portMessage(revive(Array.isArray(msg.args) ? msg.args : [])[0])
        const set = listeners.get(msg.channel)
        if (!set || set.size === 0) return
        const args = revive(Array.isArray(msg.args) ? msg.args : [])
        const event = { sender: ipcRenderer, senderId: 0, ports: Array.isArray(msg.ports) ? msg.ports.map(pagePort) : [] }
        for (const fn of [...set]) {
          try {
            fn(event, ...args)
          } catch (e) {
            console.error(e)
          }
        }
      }
    },
    enumerable: false,
    configurable: false,
    writable: false
  })

  // ---- require('electron') for the preload ----

  const ipcRenderer = {
    invoke,
    send,
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel).add(fn)
      return ipcRenderer
    },
    once(channel, fn) {
      const once = (...a) => {
        ipcRenderer.removeListener(channel, once)
        fn(...a)
      }
      return ipcRenderer.on(channel, once)
    },
    removeListener(channel, fn) {
      listeners.get(channel)?.delete(fn)
      return ipcRenderer
    },
    off(channel, fn) {
      return ipcRenderer.removeListener(channel, fn)
    },
    removeAllListeners(channel) {
      if (channel) listeners.delete(channel)
      else listeners.clear()
      return ipcRenderer
    },
    sendSync() {
      throw new Error('sendSync is not available in the Rust shell')
    }
  }
  const contextBridge = {
    exposeInMainWorld(key, api) {
      Object.defineProperty(window, key, { value: Object.freeze(api), enumerable: true, configurable: false, writable: false })
    }
  }
  // A dropped file's path (native/page.rs). A drop of files from outside is
  // held back here (capture phase, before the page's own handlers); the files
  // go to the shell with postMessageWithAdditionalObjects (as a JSON string:
  // this WebView2 never delivers object messages to the host), WebView2 gives the
  // shell their paths, and __evaniDropPaths gets them back. Then the same
  // drop is dispatched again for the page, which can now ask for the paths.
  const dropPaths = new WeakMap() // File -> path
  const dropByKey = new Map() // "name|size|lastModified" -> path (a DataTransfer may hand out new File objects)
  const fileKey = (f) => `${f.name}|${f.size}|${f.lastModified}`
  const heldDrops = new Map() // id -> { files, target, init, timer }
  const ownDrops = new WeakSet() // the drops redispatch() sends, which go straight to the page
  let dropSeq = 0
  function redispatch(id) {
    const d = heldDrops.get(id)
    if (!d) return
    heldDrops.delete(id)
    clearTimeout(d.timer)
    const dt = new DataTransfer()
    for (const f of d.files) dt.items.add(f)
    const target = d.target && d.target.isConnected ? d.target : document.elementFromPoint(d.init.clientX, d.init.clientY) || document.body
    const ev = new DragEvent('drop', { ...d.init, dataTransfer: dt, bubbles: true, cancelable: true, composed: true })
    ownDrops.add(ev)
    target.dispatchEvent(ev)
  }
  window.__evaniDropPaths = (id, paths) => {
    const d = heldDrops.get(id)
    if (!d) return
    const left = (Array.isArray(paths) ? paths : []).map(String)
    d.files.forEach((f) => {
      // Matched by name: the shell gets no path for a dropped folder, so positions can shift.
      const at = left.findIndex((p) => p.split(/[\\/]/).pop() === f.name)
      if (at < 0) return
      const p = left.splice(at, 1)[0]
      dropPaths.set(f, p)
      dropByKey.set(fileKey(f), p)
      if (dropByKey.size > 500) dropByKey.delete(dropByKey.keys().next().value)
    })
    redispatch(id)
  }
  window.addEventListener(
    'drop',
    (e) => {
      const files = e.dataTransfer && e.dataTransfer.files
      const post = window.chrome && window.chrome.webview && window.chrome.webview.postMessageWithAdditionalObjects
      // Any drop of File objects, as Electron gives any File its path (a page-made
      // drop is also how native-check reaches this: CDP's own drop never lands).
      if (ownDrops.has(e) || !files || !files.length || !post) return
      e.preventDefault()
      e.stopImmediatePropagation()
      const id = ++dropSeq
      const init = { clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey }
      // Without an answer soon, the page still gets its drop (paths unknown).
      heldDrops.set(id, { files: [...files], target: e.target, init, timer: setTimeout(() => redispatch(id), 2000) })
      try {
        window.chrome.webview.postMessageWithAdditionalObjects(JSON.stringify({ evaniDrop: id }), files)
      } catch (err) {
        console.error('[bridge] dropped files: the shell did not get them', err)
        redispatch(id)
      }
    },
    true
  )
  // The page's drag areas (app-region: drag, Electron's frameless top bar): a
  // press there moves the window, a double press maximizes or restores it
  // (native/page.rs). The nearest element that says drag or no-drag decides.
  const regionOf = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const s = getComputedStyle(e)
      const r = s.getPropertyValue('app-region') || s.getPropertyValue('-webkit-app-region')
      if (r === 'drag' || r === 'no-drag') return r
    }
    return ''
  }
  window.addEventListener(
    'mousedown',
    (e) => {
      const wv = window.chrome && window.chrome.webview
      if (!e.isTrusted || e.button !== 0 || !wv || regionOf(e.target) !== 'drag') return
      e.preventDefault()
      wv.postMessage(JSON.stringify({ evaniDrag: e.detail >= 2 ? 'double' : 'down' }))
    },
    true
  )
  const webUtils = { getPathForFile: (f) => (f && (dropPaths.get(f) || dropByKey.get(fileKey(f)))) || '' }
  const electron = { ipcRenderer, contextBridge, webUtils }
  const ua = navigator.userAgent
  const process = { platform: /Windows/.test(ua) ? 'win32' : /Mac OS X|Macintosh/.test(ua) ? 'darwin' : 'linux', env: {}, versions: {} }
  const module = { exports: {} }
  const require = (name) => {
    if (name === 'electron') return electron
    throw new Error(`Cannot find module '${name}' (Rust shell preload)`)
  }

  ;(function (require, module, exports, process) {
/*@@PRELOAD@@*/
  })(require, module, module.exports, process)
})()
