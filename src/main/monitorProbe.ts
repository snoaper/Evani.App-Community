// Monitor's in-page probe: a small script put into the Browser tab's page (its
// main world) only while Monitor is on (monitor.ts adds it with the page's
// DevTools connection: Page.addScriptToEvaluateOnNewDocument for new documents,
// Runtime.evaluate for the one open now). It measures what only the page can
// see and keeps it until Monitor collects it (take(), once a second); it never
// sends anything by itself and never allocates per frame.
//
//   frames      a requestAnimationFrame loop writes each frame's time into a
//               preallocated Float32Array ring; when a second ends its frames
//               are sorted in a preallocated scratch array for that second's
//               FPS, median, 95th/99th percentile, worst and counts over 33 and
//               50 ms. A histogram of every frame (Uint32Array) gives the
//               whole session's percentiles. A frame over 200 ms keeps the
//               last 120 frame times around it (a "spike").
//   long frames long-animation-frame entries with their scripts (longtask
//               where that isn't supported); the worst 20 per collection
//   input       Event Timing entries over 16 ms: input delay, handling, drawing
//   graphics    WebGL context lost/restored (capture phase, and on each canvas
//               that gets a context), WebGPU device lost and uncaptured errors
//   three.js    renderer.info once a second, if a three.js renderer announces
//               itself (three's own __THREE_DEVTOOLS__ hook)
//   errors      uncaught errors, unhandled rejections, console.error and
//               console.warn (their text only, counted by message); console.log
//               is never touched
//   network     finished requests from Resource Timing (address without its
//               query, type, status, size, time) and WebSocket message and byte
//               counts (never their contents)
//   itself      how long all of the above took (performance.now around each part)
//
// This function is turned into text (probeSource) and run in the page, so it
// must not use anything from outside itself. stop() puts back everything it changed.

export interface ProbeConfig {
  key: string // the hidden window property it lives on (random per session)
}

export function monitorProbe(cfg: ProbeConfig): void {
  const w = window as any
  if (w.top !== w) return // only the page itself, not its frames
  if (w[cfg.key]) return
  const perf = performance
  const now = () => perf.now()
  const origin = perf.timeOrigin
  let self = 0 // ms spent in the probe since the last take()

  // ---- Frames ----
  const RING = 2048
  const ring = new Float32Array(RING) // the latest frame times (ms), oldest overwritten
  let ringHead = 0
  let ringCount = 0
  const scratch = new Float32Array(1024) // one second's frames, sorted for its percentiles
  const BINS = 491
  const hist = new Uint32Array(BINS) // every frame since the last take()
  const SECS = 16
  const secs = new Float64Array(SECS * 8) // finished seconds: [second, frames, p50, p95, p99, max, over33, over50]
  let secsCount = 0
  let secStart = -1 // the second (epoch s) being counted
  let secFrames = 0
  let lastTs = 0
  let hiddenMs = 0
  let hiddenAt = document.visibilityState === 'hidden' ? now() : 0
  let raf = 0
  let running = true
  const spikes: any[] = []
  let lastSpikeAt = -1e9

  const binOf = (d: number) => (d < 100 ? Math.floor(d * 4) : d < 1000 ? 400 + Math.floor((d - 100) / 10) : 490)

  function closeSecond(): void {
    if (secStart < 0) return
    const n = Math.min(secFrames, scratch.length)
    if (secFrames > 0) {
      // This second's frames are the newest ones in the ring.
      for (let i = 0; i < n; i++) scratch[i] = ring[(ringHead - n + i + RING) % RING]
      const s = scratch.subarray(0, n)
      s.sort()
      const q = (p: number) => s[Math.min(n - 1, Math.floor(p * n))]
      let over33 = 0
      let over50 = 0
      for (let i = 0; i < n; i++) {
        if (s[i] > 33.4) over33++
        if (s[i] > 50) over50++
      }
      if (secsCount >= SECS) {
        secs.copyWithin(0, 8)
        secsCount = SECS - 1
      }
      const o = secsCount * 8
      secs[o] = secStart
      secs[o + 1] = secFrames
      secs[o + 2] = q(0.5)
      secs[o + 3] = q(0.95)
      secs[o + 4] = q(0.99)
      secs[o + 5] = s[n - 1]
      secs[o + 6] = over33
      secs[o + 7] = over50
      secsCount++
    }
    secFrames = 0
  }

  function frame(ts: number): void {
    if (!running) return
    const a = now()
    raf = requestAnimationFrame(frame)
    const sec = Math.floor((origin + ts) / 1000)
    if (sec !== secStart) {
      closeSecond()
      secStart = sec
    }
    if (lastTs > 0) {
      const d = ts - lastTs
      ring[ringHead] = d
      ringHead = (ringHead + 1) % RING
      if (ringCount < RING) ringCount++
      secFrames++
      hist[binOf(d)]++
      if (d > 200 && ts - lastSpikeAt > 5000 && spikes.length < 4) {
        lastSpikeAt = ts
        const k = Math.min(120, ringCount)
        const around: number[] = []
        for (let i = k; i >= 1; i--) around.push(Math.round(ring[(ringHead - i + RING) % RING] * 10) / 10)
        spikes.push([origin + ts, Math.round(d), around])
      }
    }
    lastTs = ts
    self += now() - a
  }
  raf = requestAnimationFrame(frame)

  const onVisibility = () => {
    const a = now()
    if (document.visibilityState === 'hidden') hiddenAt = a
    else {
      if (hiddenAt) hiddenMs += a - hiddenAt
      hiddenAt = 0
      lastTs = 0 // the gap while hidden isn't a slow frame
    }
    self += now() - a
  }
  document.addEventListener('visibilitychange', onVisibility)

  // ---- Observers ----
  const observers: PerformanceObserver[] = []
  const supported: string[] = (PerformanceObserver as any).supportedEntryTypes ?? []
  const observe = (type: string, fn: (list: PerformanceObserverEntryList) => void, extra: Record<string, unknown> = {}) => {
    if (!supported.includes(type)) return false
    try {
      const o = new PerformanceObserver((list) => {
        const a = now()
        try {
          fn(list)
        } catch {
          // Never break the page.
        }
        self += now() - a
      })
      o.observe({ type, buffered: false, ...extra } as PerformanceObserverInit)
      observers.push(o)
      return true
    } catch {
      return false
    }
  }

  // Long frames: the worst 20 since the last take().
  const loafs: any[] = []
  const keepWorst = (list: any[], item: any, dur: number, max: number) => {
    if (list.length < max) return list.push(item)
    let min = 0
    for (let i = 1; i < list.length; i++) if (list[i][1] < list[min][1]) min = i
    if (dur > list[min][1]) list[min] = item
  }
  let loafCount = 0
  const hasLoaf = observe('long-animation-frame', (list) => {
    for (const e of list.getEntries() as any[]) {
      loafCount++
      const scripts = ((e.scripts ?? []) as any[])
        .slice()
        .sort((x, y) => y.duration - x.duration)
        .slice(0, 3)
        .map((s) => [String(s.sourceURL ?? '').split(/[?#]/)[0].slice(0, 300), String(s.sourceFunctionName ?? '').slice(0, 120), String(s.invoker ?? '').slice(0, 160), Math.round(s.duration)])
      keepWorst(loafs, [origin + e.startTime, Math.round(e.duration), Math.round(e.blockingDuration ?? 0), Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0), scripts], e.duration, 20)
    }
  })
  if (!hasLoaf)
    observe('longtask', (list) => {
      for (const e of list.getEntries()) {
        loafCount++
        keepWorst(loafs, [origin + e.startTime, Math.round(e.duration), Math.max(0, Math.round(e.duration - 50)), 0, []], e.duration, 20)
      }
    })

  // Input: slow events (over 16 ms), the worst 5 since the last take().
  const inputs: any[] = []
  let inputCount = 0
  const hasEvents = observe(
    'event',
    (list) => {
      for (const e of list.getEntries() as any[]) {
        inputCount++
        const delay = e.processingStart - e.startTime
        const handling = e.processingEnd - e.processingStart
        keepWorst(inputs, [origin + e.startTime, Math.round(e.duration), String(e.name).slice(0, 40), Math.round(delay), Math.round(handling), Math.max(0, Math.round(e.duration - delay - handling))], e.duration, 5)
      }
    },
    { durationThreshold: 16 }
  )

  // Requests: finished ones, without their queries.
  const reqs: any[] = []
  let reqCount = 0
  let reqBytes = 0
  const hasResources = observe('resource', (list) => {
    for (const e of list.getEntries() as any[]) {
      reqCount++
      const size = e.transferSize || e.encodedBodySize || 0
      reqBytes += size
      const status = e.responseStatus ?? 0
      if (reqs.length < 100 || status >= 400 || e.duration > 2000)
        if (reqs.length < 150) reqs.push([String(e.name).split(/[?#]/)[0].slice(0, 300), String(e.initiatorType).slice(0, 20), status, size, Math.round(e.duration)])
    }
  })

  // ---- Errors ----
  const errs = new Map<string, any[]>() // "kind text" -> [kind, text, where, count]
  let errDropped = 0
  const text = (x: any): string => {
    if (typeof x === 'string') return x
    if (x && typeof x === 'object') {
      if (typeof x.message === 'string') return `${x.name ?? 'Error'}: ${x.message}`
      return Object.prototype.toString.call(x)
    }
    return String(x)
  }
  const addErr = (kind: string, msg: string, where: string) => {
    const a = now()
    const t = msg.slice(0, 300)
    const k = `${kind} ${t}`
    const had = errs.get(k)
    if (had) had[3]++
    else if (errs.size < 50) errs.set(k, [kind, t, where.split(/[?#]/)[0].slice(0, 300), 1])
    else errDropped++
    self += now() - a
  }
  const onError = (e: any) => {
    if (e && e.target && e.target !== w && e.target.tagName) {
      // A file that didn't load (an image, a script).
      const el = e.target
      addErr('resource', `couldn't load ${String(el.tagName).toLowerCase()}`, String(el.currentSrc || el.src || el.href || ''))
    } else addErr('error', e?.error ? text(e.error) : String(e?.message ?? 'error'), e?.filename ? `${e.filename}:${e.lineno}:${e.colno}` : '')
  }
  const onRejection = (e: any) => addErr('rejection', `Unhandled rejection: ${text(e?.reason)}`, '')
  w.addEventListener('error', onError, true)
  w.addEventListener('unhandledrejection', onRejection)
  const con = console as any
  const origError = con.error
  const origWarn = con.warn
  const wrap = (kind: string, orig: any) =>
    function (this: unknown, ...args: any[]) {
      try {
        addErr(kind, args.slice(0, 4).map(text).join(' '), '')
      } catch {
        // Never in the page's way.
      }
      return orig.apply(this, args)
    }
  con.error = wrap('console.error', origError)
  con.warn = wrap('console.warn', origWarn)

  // ---- Graphics ----
  const gfx: any[] = []
  const seenEvents = new WeakSet<Event>()
  const onGl = (e: Event) => {
    if (seenEvents.has(e)) return
    seenEvents.add(e)
    const a = now()
    if (gfx.length < 50) gfx.push([e.type === 'webglcontextlost' ? 'gl-lost' : 'gl-restored', Date.now(), String((e as any).statusMessage ?? '').slice(0, 200)])
    self += now() - a
  }
  w.addEventListener('webglcontextlost', onGl, true)
  w.addEventListener('webglcontextrestored', onGl, true)
  let contexts = 0
  let gpuContexts = 0
  const watched = new WeakSet<object>() // canvases already counted (nothing is added to the page's own objects)
  const patched: [any, string, any][] = []
  const patch = (obj: any, name: string, make: (orig: any) => any) => {
    if (!obj || typeof obj[name] !== 'function') return
    const orig = obj[name]
    obj[name] = make(orig)
    patched.push([obj, name, orig])
  }
  const getContext = (orig: any) =>
    function (this: any, type: string, ...rest: any[]) {
      const ctx = orig.call(this, type, ...rest)
      try {
        if (ctx && /^(webgl|webgl2|experimental-webgl)$/.test(type) && !watched.has(this)) {
          watched.add(this)
          contexts++
          this.addEventListener('webglcontextlost', onGl)
          this.addEventListener('webglcontextrestored', onGl)
        } else if (ctx && type === 'webgpu' && !watched.has(this)) {
          watched.add(this)
          gpuContexts++
        }
      } catch {
        // Read-only canvas: still counted by the window's listener.
      }
      return ctx
    }
  patch(w.HTMLCanvasElement?.prototype, 'getContext', getContext)
  patch(w.OffscreenCanvas?.prototype, 'getContext', getContext)
  const gpuErrors: any[] = [0, '']
  patch(w.GPUAdapter?.prototype, 'requestDevice', (orig: any) =>
    function (this: any, ...args: any[]) {
      return orig.apply(this, args).then((device: any) => {
        try {
          device.lost?.then((info: any) => {
            if (running && gfx.length < 50) gfx.push(['gpu-lost', Date.now(), `${info?.reason ?? ''} ${String(info?.message ?? '')}`.trim().slice(0, 200)])
          })
          device.addEventListener?.('uncapturederror', (e: any) => {
            gpuErrors[0]++
            if (!gpuErrors[1]) gpuErrors[1] = String(e?.error?.message ?? '').slice(0, 300)
          })
        } catch {
          // Not a device we can watch.
        }
        return device
      })
    }
  )

  // three.js: its renderers announce themselves to __THREE_DEVTOOLS__.
  const renderers: any[] = []
  let ownDevtools = false
  let devtools = w.__THREE_DEVTOOLS__
  if (!devtools) {
    try {
      devtools = new EventTarget()
      w.__THREE_DEVTOOLS__ = devtools
      ownDevtools = true
    } catch {
      devtools = null
    }
  }
  const onObserve = (e: any) => {
    const r = e?.detail
    if (r && (r.isWebGLRenderer || r.isWebGPURenderer) && renderers.length < 4) renderers.push(typeof WeakRef === 'function' ? new WeakRef(r) : { deref: () => r })
  }
  devtools?.addEventListener?.('observe', onObserve)
  function threeInfo(): any {
    for (const ref of renderers) {
      const r = ref.deref()
      const info = r?.info
      if (!info) continue
      return [info.render?.calls ?? 0, info.render?.triangles ?? 0, info.render?.points ?? 0, info.render?.lines ?? 0, info.memory?.geometries ?? 0, info.memory?.textures ?? 0, info.programs?.length ?? 0]
    }
    return null
  }

  // ---- WebSockets: counts and bytes only ----
  // Sockets the page opened before Monitor started are found at their first
  // send (send is patched on the prototype) and watched from then on, so their
  // messages in are counted too, not only their messages out.
  const ws = [0, 0, 0, 0, 0, 0, 0, 0] // opened, closed, in msgs, in bytes, out msgs, out bytes, errors, found already open
  const sizeOf = (d: any) => (typeof d === 'string' ? d.length : (d?.byteLength ?? d?.size ?? 0))
  const onWsMessage = (e: MessageEvent) => {
    ws[2]++
    ws[3] += sizeOf(e.data)
  }
  const sockets = new Set<any>()
  const onWsClose = (e: Event) => {
    ws[1]++
    unwatch(e.target)
  }
  const onWsError = () => ws[6]++
  const watch = (sock: any): boolean => {
    if (sockets.has(sock)) return false
    try {
      sock.addEventListener('message', onWsMessage)
      sock.addEventListener('close', onWsClose)
      sock.addEventListener('error', onWsError)
      sockets.add(sock)
    } catch {
      // Still a working socket.
    }
    return sockets.has(sock)
  }
  function unwatch(sock: any): void {
    if (!sockets.delete(sock)) return
    try {
      sock.removeEventListener('message', onWsMessage)
      sock.removeEventListener('close', onWsClose)
      sock.removeEventListener('error', onWsError)
    } catch {
      // Gone already.
    }
  }
  const OrigWS = w.WebSocket
  if (typeof OrigWS === 'function' && typeof Proxy === 'function') {
    w.WebSocket = new Proxy(OrigWS, {
      construct(target, args, newTarget) {
        const sock: any = Reflect.construct(target, args, newTarget === w.WebSocket ? target : newTarget)
        ws[0]++
        watch(sock)
        return sock
      }
    })
    patch(OrigWS.prototype, 'send', (orig: any) =>
      function (this: any, data: any) {
        if (running && this && !sockets.has(this) && this.readyState === 1 && watch(this)) ws[7]++
        ws[4]++
        ws[5] += sizeOf(data)
        return orig.call(this, data)
      }
    )
  }

  const round1 = (x: number) => Math.round(x * 10) / 10
  let first = true

  const api = {
    // Everything since the last call, as JSON text (small: a second's worth).
    take(): string {
      const a = now()
      if (secStart >= 0 && Math.floor((origin + a) / 1000) > secStart) {
        closeSecond()
        secStart = -1
      }
      const out: any = { v: 1, at: origin + a, self: round1(self) }
      if (secsCount) {
        out.secs = []
        for (let i = 0; i < secsCount; i++) {
          const o = i * 8
          out.secs.push([secs[o], secs[o + 1], round1(secs[o + 2]), round1(secs[o + 3]), round1(secs[o + 4]), round1(secs[o + 5]), secs[o + 6], secs[o + 7]])
        }
        secsCount = 0
      }
      const h: number[] = []
      for (let i = 0; i < BINS; i++)
        if (hist[i]) {
          h.push(i, hist[i])
          hist[i] = 0
        }
      if (h.length) out.hist = h
      if (spikes.length) out.spikes = spikes.splice(0)
      if (loafs.length) out.loaf = loafs.splice(0)
      if (loafCount) out.loafCount = loafCount
      loafCount = 0
      if (inputs.length) out.input = inputs.splice(0)
      if (inputCount) out.inputCount = inputCount
      inputCount = 0
      if (errs.size) out.err = [...errs.values()]
      errs.clear()
      if (errDropped) out.errDropped = errDropped
      errDropped = 0
      if (gfx.length) out.gfx = gfx.splice(0)
      if (gpuErrors[0]) out.gpuErr = [gpuErrors[0], gpuErrors[1]]
      gpuErrors[0] = 0
      gpuErrors[1] = ''
      if (reqs.length) out.req = reqs.splice(0)
      if (reqCount) out.reqCount = [reqCount, reqBytes]
      reqCount = 0
      reqBytes = 0
      if (ws[0] || ws[1] || ws[2] || ws[4] || ws[6] || ws[7]) {
        out.ws = ws.slice()
        ws.fill(0)
      }
      const t = threeInfo()
      if (t) out.three = t
      const hidden = hiddenMs + (hiddenAt ? a - hiddenAt : 0)
      if (hidden) out.hidden = Math.round(hidden)
      hiddenMs = 0
      if (hiddenAt) hiddenAt = a
      if (first) {
        first = false
        out.env = {
          vw: w.innerWidth,
          vh: w.innerHeight,
          dpr: w.devicePixelRatio,
          three: String(w.__THREE__ ?? ''),
          gl: contexts,
          gpu: gpuContexts,
          webgpu: !!(navigator as any).gpu,
          observes: { loaf: hasLoaf, events: hasEvents, resources: hasResources }
        }
      } else if (contexts || gpuContexts) out.ctx = [contexts, gpuContexts]
      self = 0
      out.self = round1(out.self + (now() - a))
      return JSON.stringify(out)
    },
    // Monitor stopped: put everything back.
    stop(): void {
      running = false
      cancelAnimationFrame(raf)
      for (const o of observers) o.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      w.removeEventListener('error', onError, true)
      w.removeEventListener('unhandledrejection', onRejection)
      w.removeEventListener('webglcontextlost', onGl, true)
      w.removeEventListener('webglcontextrestored', onGl, true)
      if (con.error !== origError) con.error = origError
      if (con.warn !== origWarn) con.warn = origWarn
      for (const [obj, name, orig] of patched) obj[name] = orig
      if (OrigWS && w.WebSocket !== OrigWS) w.WebSocket = OrigWS
      for (const sock of [...sockets]) unwatch(sock)
      devtools?.removeEventListener?.('observe', onObserve)
      if (ownDevtools && w.__THREE_DEVTOOLS__ === devtools) delete w.__THREE_DEVTOOLS__
      delete w[cfg.key]
    }
  }
  Object.defineProperty(w, cfg.key, { value: api, configurable: true, enumerable: false, writable: false })
}

// The probe as text to run in the page.
export const probeSource = (cfg: ProbeConfig): string => `;(${monitorProbe.toString()})(${JSON.stringify(cfg)});`
