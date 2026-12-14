// The sandboxed frame's runtime: Evani's code, the only script the frame may run (its policy allows
// exactly this text, by its hash; src/main/liveBannerBrainCore.ts serves it inline). Plain browser
// JavaScript.
//
// The frame has an opaque origin (sandbox="allow-scripts", no allow-same-origin) and a policy with no
// network at all. It starts the banner's code in a Worker from the source in its #cfg block and
// passes messages between that Worker and the brain page: only the kinds below, checked and capped
// both ways. It never runs or reads as code anything the Worker sends. A Worker that stops answering
// (an endless loop) is ended.
;(function () {
  'use strict'
  const cfg = JSON.parse(document.getElementById('cfg').textContent)
  const up = (m) => parent.postMessage(m, cfg.parentOrigin)
  const now = () => Date.now()
  let worker = null
  let lastPong = now()

  // At most this many messages of a kind a second go up; the rest are dropped and counted.
  const CAPS = { set: 60, say: 5, store: 10, round: 10, ready: 2, report: 20 }
  const used = {}
  let usedAt = now()
  let dropped = 0
  const allow = (t) => {
    if (now() - usedAt > 1000) {
      for (const k of Object.keys(used)) used[k] = 0
      usedAt = now()
    }
    used[t] = (used[t] || 0) + 1
    if (used[t] > CAPS[t]) {
      dropped++
      return false
    }
    return true
  }
  const small = (v, max) => {
    try {
      return JSON.stringify(v).length <= max
    } catch {
      return false
    }
  }
  const words = (v, max) => String(v == null ? '' : v).slice(0, max)

  function fromWorker(m) {
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return
    if (m.t === 'pong') {
      lastPong = now()
      return
    }
    if (!Object.prototype.hasOwnProperty.call(CAPS, m.t) || !allow(m.t)) return
    if (m.t === 'set') {
      if (!m.values || typeof m.values !== 'object' || !small(m.values, 16 * 1024)) return
      const values = {}
      for (const [k, v] of Object.entries(m.values).slice(0, 16)) if (/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(k) && (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) values[k] = typeof v === 'string' ? v.slice(0, 400) : v
      up({ t: 'set', values })
    } else if (m.t === 'say') up({ t: 'say', id: Number(m.id) | 0, text: words(m.text, 500) })
    else if (m.t === 'store') {
      if (m.data && typeof m.data === 'object' && small(m.data, 16 * 1024)) up({ t: 'store', data: JSON.parse(JSON.stringify(m.data)) })
    } else if (m.t === 'round') up({ t: 'round' })
    else if (m.t === 'ready') up({ t: 'ready', listeners: { onWidgetLoad: Number(m.listeners && m.listeners.onWidgetLoad) | 0, onEventReceived: Number(m.listeners && m.listeners.onEventReceived) | 0 } })
    else if (m.t === 'report') up({ t: 'report', kind: m.kind === 'error' ? 'error' : 'log', detail: words(m.detail, 500) })
  }

  function start() {
    const url = URL.createObjectURL(new Blob([cfg.source], { type: 'text/javascript' }))
    worker = new Worker(url)
    URL.revokeObjectURL(url)
    lastPong = now()
    worker.onmessage = (e) => fromWorker(e.data)
    worker.onerror = (e) => {
      up({ t: 'report', kind: 'error', detail: words(e.message || 'The banner’s code failed to start.', 500) })
      e.preventDefault()
    }
  }

  // From the brain page: only these kinds go on to the Worker.
  addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== cfg.parentOrigin) return
    const m = e.data
    if (!worker || !m || typeof m !== 'object') return
    if (m.t === 'init' || m.t === 'events' || m.t === 'said' || m.t === 'fields') worker.postMessage(m)
  })

  // A Worker that stops answering is ended (it can't be fixed from here; the app decides what next).
  setInterval(() => {
    if (!worker) return
    if (now() - lastPong > cfg.hungMs) {
      worker.terminate()
      worker = null
      up({ t: 'report', kind: 'hung', detail: `The banner’s code stopped answering for ${Math.round(cfg.hungMs / 1000)} seconds (an endless loop?), so it was stopped.` })
      return
    }
    worker.postMessage({ t: 'ping' })
    if (dropped) {
      up({ t: 'report', kind: 'log', detail: `${dropped} messages from the banner’s code were dropped (too many at once).` })
      dropped = 0
    }
  }, 1000)

  start()
  up({ t: 'frame' })
})()
