// The prelude of an interactive banner's Worker: Evani's code, run before the banner's own, inside
// the sandboxed frame's Worker (src/main/liveBannerBrainCore.ts builds the Worker's source: this
// function, called with the profanity filter and the banner's config, then the banner's code).
// Plain browser JavaScript; this file is ONE function expression, nothing else.
//
// It gives the banner's code its contract (StreamElements-style: "onWidgetLoad" and
// "onEventReceived" listeners, ideas only) and the evani object, and takes away what the frame's
// policy already blocks (the network, workers, storage), as one more wall. Everything the code
// sends goes out through `send`, bound here before the code runs; the frame checks it again.
(function evaniPrelude(FILTER, CONFIG) {
  'use strict'
  const G = self
  const send = G.postMessage.bind(G)
  const realAdd = G.addEventListener.bind(G)
  const DRIVES = new Set(CONFIG.drives || [])
  const STORE_MAX = 16 * 1024

  const text = (e) => String((e && (e.stack || e.message)) || e).slice(0, 500)
  const report = (kind, detail) => send({ t: 'report', kind, detail: String(detail).slice(0, 500) })

  // ---- Out of reach: the network, other code, storage, raw messages ----
  const GONE = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'SharedWorker', 'WebAssembly', 'postMessage', 'Request', 'Response', 'Headers', 'FileReaderSync', 'createImageBitmap']
  for (const k of GONE) {
    for (let p = Object.getPrototypeOf(G); p; p = Object.getPrototypeOf(p)) {
      try {
        if (Object.getOwnPropertyDescriptor(p, k)) delete p[k]
      } catch {
        // not ours to delete: shadowed below
      }
    }
    try {
      Object.defineProperty(G, k, { value: undefined, writable: false, configurable: false })
    } catch {
      // already gone
    }
  }
  try {
    Object.defineProperty(G, 'onmessage', { value: null, writable: false, configurable: false })
  } catch {
    // fine
  }

  // ---- The listener contract ----
  const listeners = { onWidgetLoad: [], onEventReceived: [] }
  const counts = { onWidgetLoad: 0, onEventReceived: 0 }
  function addEventListener(type, fn, opts) {
    if (type === 'onWidgetLoad' || type === 'onEventReceived') {
      if (typeof fn === 'function' && !listeners[type].includes(fn)) {
        listeners[type].push(fn)
        counts[type]++
      }
      return
    }
    if (type === 'message' || type === 'messageerror') return // Evani's own channel
    return realAdd(type, fn, opts)
  }
  function removeEventListener(type, fn) {
    if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn)
  }
  Object.defineProperty(G, 'addEventListener', { value: addEventListener, writable: false, configurable: false })
  Object.defineProperty(G, 'removeEventListener', { value: removeEventListener, writable: false, configurable: false })
  // StreamElements-style code says window.addEventListener: here window is the Worker itself.
  Object.defineProperty(G, 'window', { value: G, writable: false, configurable: false })

  const call = (type, detail) => {
    for (const fn of listeners[type].slice()) {
      try {
        const r = fn({ type, detail })
        if (r && typeof r.then === 'function') r.then(undefined, (e) => report('error', text(e)))
      } catch (e) {
        report('error', text(e))
      }
    }
  }

  // ---- The evani object ----
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
  let fields = Object.freeze({ ...(CONFIG.fields || {}) })
  let stored = {}
  let pending = null
  const flushSet = () => {
    const v = pending
    pending = null
    if (v) send({ t: 'set', values: v })
  }
  let storeDirty = false
  const flushStore = () => {
    storeDirty = false
    send({ t: 'store', data: stored })
  }
  let sayN = 0
  const saying = new Map()

  const evani = Object.freeze({
    set(name, value) {
      const values = typeof name === 'string' ? { [name]: value } : name
      if (!values || typeof values !== 'object') return report('error', 'evani.set needs a name and a value, or { name: value }.')
      for (const [k, v] of Object.entries(values)) {
        if (!DRIVES.has(k)) {
          report('error', `evani.set: “${k}” isn’t one of interactive.drives (${[...DRIVES].join(', ')}).`)
          continue
        }
        if (typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'string' && typeof v !== 'boolean') {
          report('error', `evani.set: “${k}” needs words or a number.`)
          continue
        }
        pending = pending || {}
        pending[k] = typeof v === 'boolean' ? String(v) : v
      }
      if (pending) queueMicrotask(flushSet)
    },
    newRound() {
      send({ t: 'round' })
    },
    say(words) {
      const id = ++sayN
      send({ t: 'say', id, text: String(words == null ? '' : words).slice(0, 500) })
      return new Promise((done) => saying.set(id, done))
    },
    sanitize(words) {
      return FILTER.sanitizeChat(words)
    },
    store: Object.freeze({
      get(key) {
        return clone(stored[String(key)])
      },
      set(key, value) {
        let next
        try {
          next = { ...stored, [String(key)]: clone(value) }
          if (value === undefined) delete next[String(key)]
        } catch (e) {
          return report('error', 'evani.store.set needs a plain value (words, numbers, lists, objects).')
        }
        if (JSON.stringify(next).length > STORE_MAX) return report('error', `evani.store is full (at most ${STORE_MAX / 1024} KB).`)
        stored = next
        if (!storeDirty) {
          storeDirty = true
          setTimeout(flushStore, 250)
        }
      }
    }),
    get fields() {
      return fields
    }
  })
  Object.defineProperty(G, 'evani', { value: evani, writable: false, configurable: false })

  // ---- Evani's channel in ----
  realAdd('message', (e) => {
    const m = e.data
    if (!m || typeof m !== 'object') return
    if (m.t === 'ping') return send({ t: 'pong' })
    if (m.t === 'init') {
      fields = Object.freeze({ ...(m.fields || {}) })
      stored = m.store && typeof m.store === 'object' ? clone(m.store) : {}
      call('onWidgetLoad', { fields, store: clone(stored), drives: clone(m.drives || {}) })
      send({ t: 'ready', listeners: { ...counts } })
      return
    }
    if (m.t === 'fields') fields = Object.freeze({ ...(m.fields || {}) })
    else if (m.t === 'events' && Array.isArray(m.list)) for (const ev of m.list) call('onEventReceived', { listener: ev.type, event: Object.freeze({ ...ev }) })
    else if (m.t === 'said') {
      const done = saying.get(m.id)
      saying.delete(m.id)
      if (done) done(Object.freeze({ posted: !!(m.answer && m.answer.posted), shown: !!(m.answer && m.answer.shown), why: String((m.answer && m.answer.why) || '') }))
    }
  })
  realAdd('error', (e) => {
    report('error', (e && e.message) || 'error')
    e.preventDefault() // reported once, here (the frame hears only what never reached this)
  })
  realAdd('unhandledrejection', (e) => report('error', text(e && e.reason)))
})
