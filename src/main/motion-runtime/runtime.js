// Evani.App Motion tab: the stage runtime. A classic script, the first one in the stage page
// (stage.html for a scene.js entry, or injected at the top of <head> for an .html entry). It reads
// window.__MOTION__ = { manifest, version, token, base }, makes the page hold still (time, random
// numbers, animation frames, CSS and Web Animations, videos all follow seek(t)), loads the scene,
// and answers the Motion tab over postMessage: seek, capture (a picture of the moment t), sound (a
// code sound) and decode (an audio file from the folder). Plain browser JavaScript, no build step:
// main imports it with Vite `?raw` and serves it from 127.0.0.1. Protocol and scene contract:
// the Motion design notes; check: scripts/motion-stage-check.mjs.
(function () {
  'use strict'
  if (window.Motion && window.Motion.__runtime) return

  // ---------- config ----------
  const CFG = window.__MOTION__ || {}
  const MAN = CFG.manifest || {}
  const num = (x, d) => (typeof x === 'number' && Number.isFinite(x) ? x : d)
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x))
  const W = Math.round(clamp(num(MAN.width, 1920), 16, 8192))
  const H = Math.round(clamp(num(MAN.height, 1080), 16, 8192))
  const FPS = clamp(num(MAN.fps, 30), 1, 60)
  const DUR = clamp(num(MAN.duration, 5), 0, 300)
  const VERSION = CFG.version == null ? null : CFG.version
  const TOKEN = String(CFG.token || '')
  const BASE = new URL(String(CFG.base || './'), location.href).href // the motion folder, ends with '/'
  const ENTRY = String(MAN.entry || 'scene.js')
  const HTML_ENTRY = /\.html?$/i.test(ENTRY)
  // only plain colour words reach the page's CSS
  const BG = /^[#a-zA-Z0-9(),.%\s-]{1,64}$/.test(String(MAN.background || '')) ? String(MAN.background) : '#ffffff'
  // Date.now() at t = 0: a fixed moment, so clocks and dates on screen never change between runs
  const EPOCH = Date.UTC(2026, 0, 1)
  const SEEK_TIMEOUT_MS = 10000
  const LOG_CAP = 2000

  // the real clock and timers, for the runtime's own use only
  const real = {
    now: performance.now.bind(performance),
    Date: window.Date,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    console: {},
    fetch: window.fetch.bind(window)
  }

  const hasParent = window.parent && window.parent !== window
  function post(msg, transfer) {
    msg.motion = 1
    if (!hasParent) return
    try { window.parent.postMessage(msg, '*', transfer || []) } catch (e) {
      // a value the browser can't send: say so in plain words instead
      if (msg.id != null && msg.type !== 'failed') post({ type: 'failed', id: msg.id, message: `The answer could not be sent back to Evani.App (${e && e.message ? e.message : e}).` })
    }
  }

  // ---------- the page frame: exactly W x H CSS pixels, no scrollbars ----------
  function installFrameStyle() {
    const st = document.createElement('style')
    st.setAttribute('data-motion-runtime', '')
    st.textContent = `html,body{margin:0!important;padding:0!important;width:${W}px!important;height:${H}px!important;overflow:hidden!important}html{background:${BG}}`
    ;(document.head || document.documentElement).appendChild(st)
    // the scene kit is imported as '/kit/engine.js' (or '../kit/engine.js'): map it to this
    // token's kit, before any module loads
    if (TOKEN) {
      const map = document.createElement('script')
      map.type = 'importmap'
      map.textContent = JSON.stringify({ imports: { '/kit/': `/m/${TOKEN}/kit/` } })
      ;(document.head || document.documentElement).appendChild(map)
    }
  }
  installFrameStyle()

  // ---------- time ----------
  let clockT = 0 // seconds, the moment on screen
  const fakeNow = () => EPOCH + clockT * 1000
  try { performance.now = function now() { return clockT * 1000 } } catch (e) { /* frozen: leave it */ }
  const RealDate = real.Date
  function MotionDate(...a) {
    if (!new.target) return new RealDate(fakeNow()).toString()
    return a.length ? new RealDate(...a) : new RealDate(fakeNow())
  }
  MotionDate.prototype = RealDate.prototype
  MotionDate.now = fakeNow
  MotionDate.parse = RealDate.parse
  MotionDate.UTC = RealDate.UTC
  window.Date = MotionDate

  // ---------- random numbers: a seeded generator, reset at every seek (seed = frame index) ----------
  function hashSeed(seed) {
    if (typeof seed === 'number' && Number.isFinite(seed)) return seed | 0
    const s = String(seed == null ? '' : seed)
    let h = 2166136261
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
    return h | 0
  }
  // mulberry32
  function makeGen(seed) {
    let a = hashSeed(seed)
    const gen = function random() {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    gen.state = () => a
    gen.setState = (s) => { a = s | 0 }
    return gen
  }
  const pageRandom = makeGen(0)
  Math.random = function random() { return pageRandom() }

  // ---------- animation frames: callbacks run once right after a seek, time = t * 1000 ----------
  let rafQueue = new Map()
  let rafId = 0
  let pump = 'load' // 'load': flush on a slow timer while the scene loads; 'seek': flush fast; null: wait for the next seek
  let flushPending = false
  let seekFlushes = 0
  const chan = new MessageChannel()
  chan.port1.onmessage = onFlush
  function scheduleFlush() {
    if (flushPending || !pump) return
    if (pump === 'seek') {
      // an async seek(t) may await a frame itself (engine.js does): give it one, a few times at most
      if (seekFlushes >= 8) return
      flushPending = true
      chan.port2.postMessage(0)
    } else {
      flushPending = true
      real.setTimeout(onFlush, 16)
    }
  }
  function onFlush() {
    flushPending = false
    if (!pump) return
    if (pump === 'seek') seekFlushes++
    flushRaf()
    if (pump === 'load' && rafQueue.size) scheduleFlush()
  }
  function flushRaf() {
    const q = rafQueue
    rafQueue = new Map()
    const ms = clockT * 1000
    for (const cb of q.values()) {
      try { cb(ms) } catch (e) { reportError(pump === 'load' ? 'load' : 'seek', e) }
    }
  }
  window.requestAnimationFrame = function requestAnimationFrame(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestAnimationFrame needs a function')
    const id = ++rafId
    rafQueue.set(id, cb)
    scheduleFlush()
    return id
  }
  window.cancelAnimationFrame = function cancelAnimationFrame(id) { rafQueue.delete(id) }

  // ---------- CSS animations and Web Animations: paused, currentTime = t * 1000 ----------
  const anims = new Set()
  const realAnimate = Element.prototype.animate
  if (realAnimate) {
    Element.prototype.animate = function animate(...a) {
      const an = realAnimate.apply(this, a)
      try { an.pause(); an.currentTime = clockT * 1000; anims.add(an) } catch (e) { /* keep the animation as it is */ }
      return an
    }
  }
  const isTransition = (a) => typeof CSSTransition !== 'undefined' && a instanceof CSSTransition
  function syncAnimations() {
    let list = []
    try { list = document.getAnimations() } catch (e) { /* old engine: nothing to hold */ }
    const live = new Set(list)
    for (const a of list) anims.add(a)
    const ms = clockT * 1000
    for (const a of anims) {
      if (a.playState === 'idle' && !live.has(a)) { anims.delete(a); continue } // cancelled: never bring it back
      try {
        if (isTransition(a)) { a.finish(); anims.delete(a) } // a transition has no place on a timeline: show where it ends
        else { if (a.playState !== 'paused') a.pause(); a.currentTime = ms }
      } catch (e) { /* infinite or odd timing: leave it paused */ }
    }
  }
  function syncSvg() {
    for (const svg of document.querySelectorAll('svg')) {
      if (typeof svg.pauseAnimations !== 'function' || svg.ownerSVGElement) continue
      try { svg.pauseAnimations(); svg.setCurrentTime(clockT) } catch (e) { /* no SMIL here */ }
    }
  }

  // ---------- videos inside #stage follow t ----------
  function once(el, ev, ms) {
    return new Promise((ok) => {
      const done = () => { el.removeEventListener(ev, done); real.clearTimeout(timer); ok() }
      const timer = real.setTimeout(done, ms)
      el.addEventListener(ev, done)
    })
  }
  async function seekVideo(v) {
    try { v.pause() } catch (e) { /* not ready */ }
    if (!(v.readyState >= 1) || !Number.isFinite(v.duration)) await once(v, 'loadedmetadata', 5000)
    const d = v.duration
    if (!Number.isFinite(d) || d <= 0) return
    const target = v.loop ? clockT % d : Math.min(clockT, Math.max(0, d - 0.001))
    if (Math.abs(v.currentTime - target) < 0.0005 && v.readyState >= 2) return
    const seeked = once(v, 'seeked', 5000)
    v.currentTime = target
    await seeked
  }
  function syncVideos() {
    const stage = document.getElementById('stage')
    if (!stage || stage.localName === 'canvas') return null
    const vids = stage.querySelectorAll('video')
    return vids.length ? Promise.all([...vids].map(seekVideo)) : null
  }

  // ---------- no locks, no full screen on the stage ----------
  try { Element.prototype.requestPointerLock = function () { return Promise.resolve() } } catch (e) { /* ignore */ }
  try { Element.prototype.requestFullscreen = function () { return Promise.resolve() } } catch (e) { /* ignore */ }
  try { if (navigator.keyboard) navigator.keyboard.lock = function () { return Promise.resolve() } } catch (e) { /* ignore */ }
  // keep every WebGL picture readable for capture
  const realGetContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function getContext(type, attrs) {
    if (/^(webgl2?|experimental-webgl)$/.test(String(type))) attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true })
    return realGetContext.call(this, type, attrs)
  }

  // ---------- errors and logs ----------
  const shortUrl = (s) => String(s || '')
    .split(BASE).join('')
    .split(`${location.origin}/m/${TOKEN}/`).join('')
    .replace(/\?v=[^:\s)]*/g, '')
  function errText(e) {
    if (e && typeof e === 'object' && 'message' in e) return `${e.name || 'Error'}: ${e.message}`
    return String(e)
  }
  let errorsPosted = 0
  let lastError = ''
  function reportError(where, e, location) {
    const message = shortUrl(errText(e) + (location ? ` (${location})` : '')).slice(0, LOG_CAP)
    const stack = e && e.stack ? shortUrl(String(e.stack)).slice(0, LOG_CAP) : undefined
    if (message === lastError && where !== 'load') return
    lastError = message
    if (++errorsPosted > 200) return
    post({ type: 'error', version: VERSION, where, message, stack })
  }
  const errWhere = () => (!loadDone ? 'load' : soundBusy ? 'sound' : 'seek')
  let diagnosing = false
  window.addEventListener('error', (ev) => {
    if (diagnosing) return
    if (ev instanceof ErrorEvent) {
      const loc = ev.filename ? `${shortUrl(ev.filename)} line ${ev.lineno}, column ${ev.colno}` : ''
      if (loadWaiter && !loadDone) loadWaiter.lastError = { error: ev.error || ev.message, loc }
      reportError(errWhere(), ev.error || ev.message, loc)
    } else if (ev.target && ev.target !== window) {
      // a picture, video or font that did not load
      const t = ev.target
      const src = t.currentSrc || t.src || t.href || ''
      forwardLog('warn', [`A file could not load: ${shortUrl(src) || '<' + t.localName + '>'}`])
    }
  }, true)
  window.addEventListener('unhandledrejection', (ev) => reportError(errWhere(), ev.reason))

  let logTokens = 50
  let logLast = real.now()
  let logTotal = 0
  let logDropped = false
  function fmt(v) {
    if (typeof v === 'string') return v
    if (v instanceof Error) return v.stack || errText(v)
    if (v && v.nodeType === 1) return `<${v.localName}${v.id ? ' id="' + v.id + '"' : ''}>`
    if (typeof v === 'object' && v) { try { return JSON.stringify(v).slice(0, LOG_CAP) } catch (e) { return String(v) } }
    return String(v)
  }
  function forwardLog(level, args) {
    const t = real.now()
    logTokens = Math.min(50, logTokens + ((t - logLast) / 1000) * 20) // 20 lines a second, bursts of 50
    logLast = t
    if (logTokens < 1 || logTotal >= 1000) {
      if (!logDropped) { logDropped = true; post({ type: 'log', level: 'warn', text: 'Some console lines were left out (too many).' }) }
      return
    }
    logTokens--
    logTotal++
    logDropped = false
    let text = ''
    try { text = args.map(fmt).join(' ') } catch (e) { text = '(a console line that could not be shown)' }
    post({ type: 'log', level, text: shortUrl(text).slice(0, LOG_CAP) })
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level]
    if (typeof orig !== 'function') continue
    real.console[level] = orig.bind(console)
    console[level] = function (...a) {
      orig.apply(console, a)
      forwardLog(level === 'warn' || level === 'error' ? level : 'log', a)
    }
  }

  // ---------- the Motion object the scene can use ----------
  const sounds = new Map()
  let soundBusy = false
  window.Motion = Object.freeze({
    __runtime: 1,
    width: W,
    height: H,
    fps: FPS,
    duration: DUR,
    random: (seed) => makeGen(seed == null ? 0 : seed),
    sound(name, fn) {
      if (typeof name !== 'string' || !name.trim()) throw new TypeError('Motion.sound needs a name')
      if (typeof fn !== 'function') throw new TypeError('Motion.sound needs a function that returns the samples')
      sounds.set(name.trim(), fn)
    }
  })

  // ---------- seek ----------
  function withTimeout(p, ms, message) {
    let timer
    return Promise.race([p, new Promise((_, no) => { timer = real.setTimeout(() => no(new Error(message)), ms) })]).finally(() => real.clearTimeout(timer))
  }
  async function doSeek(t) {
    clockT = t
    pageRandom.setState(Math.round(t * FPS))
    pump = 'seek'
    seekFlushes = 0
    try {
      const r = window.seek(t)
      if (r && typeof r.then === 'function') await withTimeout(r, SEEK_TIMEOUT_MS, 'seek(t) took longer than 10 seconds.')
      flushRaf()
      syncAnimations()
      syncSvg()
      const v = syncVideos()
      if (v) await v
    } finally {
      pump = null
    }
  }

  // ---------- load ----------
  let loadDone = false
  let loadWaiter = null
  let meta = null
  const domReady = () => new Promise((ok) => (document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', () => ok(), { once: true }) : ok()))
  const pageLoaded = () => new Promise((ok) => (document.readyState === 'complete' ? ok() : window.addEventListener('load', () => ok(), { once: true })))
  const pause = (ms) => new Promise((ok) => real.setTimeout(ok, ms))
  async function waitFor(test, ms) {
    const end = real.now() + ms
    while (!test() && real.now() < end) {
      if (loadWaiter && loadWaiter.lastError) return test()
      await pause(25)
    }
    return test()
  }
  // A module that fails to parse rejects import() without saying where. Load it once more as a
  // module <script>: the browser then reports the file, line and column.
  function syntaxLocation(url) {
    return new Promise((ok) => {
      const s = document.createElement('script')
      s.type = 'module'
      let found = ''
      let ended = false
      const onErr = (ev) => { if (ev instanceof ErrorEvent && ev.filename) found = `${shortUrl(ev.filename)} line ${ev.lineno}, column ${ev.colno}` }
      window.addEventListener('error', onErr, true)
      diagnosing = true
      const end = () => {
        if (ended) return
        ended = true
        diagnosing = false
        window.removeEventListener('error', onErr, true)
        s.remove()
        ok(found)
      }
      s.textContent = `import ${JSON.stringify(url)}`
      s.onload = end
      s.onerror = end
      real.setTimeout(end, 3000)
      document.head.appendChild(s)
    })
  }
  async function load() {
    loadWaiter = { lastError: null }
    await domReady()
    if (!HTML_ENTRY) {
      const url = new URL(ENTRY, BASE).href + '?v=' + encodeURIComponent(VERSION == null ? '' : String(VERSION))
      try {
        await import(url)
      } catch (e) {
        let loc = ''
        if (e && e.name === 'SyntaxError') loc = await syntaxLocation(url + '&where=1')
        const err = new Error(`${ENTRY} could not load: ${errText(e)}${loc ? ` (${loc})` : ''}`)
        err.stack = e && e.stack ? e.stack : undefined
        err.reported = true
        throw err
      }
    } else {
      await pageLoaded()
    }
    if (window.ready) {
      const r = typeof window.ready === 'function' ? window.ready() : window.ready
      if (r && typeof r.then === 'function') await r
    }
    if (!(await waitFor(() => typeof window.seek === 'function', HTML_ENTRY ? 10000 : 3000))) {
      throw new Error(loadWaiter.lastError ? `The scene stopped with an error before it set up seek(t): ${errText(loadWaiter.lastError.error)}` : 'The scene has no seek(t) function (window.seek).')
    }
    const stage = document.getElementById('stage')
    if (!stage) throw new Error('The scene has no #stage element (a <div id="stage"> or a <canvas id="stage">).')
    try { await withTimeout(document.fonts.ready, 5000, 'fonts') } catch (e) { /* draw with what is there */ }
    await Promise.all([...stage.querySelectorAll('img')].map((im) => (im.complete ? null : withTimeout(im.decode(), 5000, 'img').catch(() => null))))
    await doSeek(0)
    meta = { width: W, height: H, fps: FPS, duration: DUR, mode: stage.localName === 'canvas' ? 'canvas' : 'dom', sounds: [...sounds.keys()] }
    // The length the scene's own code gives (the kit's makeStage sets it), so a mismatch with motion.json is reported.
    if (typeof window.motionSceneDuration === 'number' && Number.isFinite(window.motionSceneDuration)) meta.sceneDuration = window.motionSceneDuration
    loadDone = true
  }
  const loaded = load().then(
    () => { post({ type: 'ready', version: VERSION, meta }) },
    (e) => {
      loadDone = true
      pump = null
      const m = errText(e)
      const message = shortUrl(m.startsWith('Error: ') ? m.slice(7) : m)
      post({ type: 'error', version: VERSION, where: 'load', message: message.slice(0, LOG_CAP), stack: e && e.stack ? shortUrl(String(e.stack)).slice(0, LOG_CAP) : undefined })
      throw e
    }
  )
  loaded.catch(() => { /* reported above */ })

  // ---------- capture: a picture of the moment t ----------
  const dataCache = new Map() // absolute URL -> Promise<data: URL | null>
  function blobToDataUrl(b) {
    return new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(b) })
  }
  function dataUrl(url, baseUrl) {
    let abs
    try { abs = new URL(url, baseUrl || document.baseURI).href } catch (e) { return Promise.resolve(null) }
    if (abs.startsWith('data:')) return Promise.resolve(abs)
    let p = dataCache.get(abs)
    if (!p) {
      p = real.fetch(abs).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? blobToDataUrl(b) : null)).catch(() => null)
      dataCache.set(abs, p)
    }
    return p
  }
  const URL_RE = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)'"\s]*))\s*\)/g
  async function inlineUrls(text, baseUrl) {
    if (!text.includes('url(')) return text
    const found = new Map()
    for (const m of text.matchAll(URL_RE)) {
      const u = m[1] ?? m[2] ?? m[3] ?? ''
      if (!u || u.startsWith('data:') || u.startsWith('#') || found.has(u)) continue
      found.set(u, dataUrl(u, baseUrl))
    }
    if (!found.size) return text
    const done = new Map()
    await Promise.all([...found].map(async ([u, p]) => done.set(u, await p)))
    return text.replace(URL_RE, (all, a, b, c) => {
      const u = a ?? b ?? c ?? ''
      const d = done.get(u)
      return d ? `url("${d}")` : all
    })
  }
  function sheetRules(sheet, out) {
    let rules
    try { rules = sheet.cssRules } catch (e) { return } // another origin's sheet: can't read it
    if (!rules) return
    const base = sheet.href || document.baseURI
    let text = ''
    for (const r of rules) {
      if (typeof CSSImportRule !== 'undefined' && r instanceof CSSImportRule) { if (r.styleSheet) sheetRules(r.styleSheet, out) } else text += r.cssText + '\n'
    }
    out.push([text, base])
  }
  let cssCache = { key: '', value: Promise.resolve('') }
  function pageCss() {
    const parts = []
    for (const s of document.styleSheets) { if (!s.disabled) sheetRules(s, parts) }
    for (const s of document.adoptedStyleSheets || []) sheetRules(s, parts)
    const key = parts.map((p) => p[1] + '\u0000' + p[0]).join('\u0001')
    if (key !== cssCache.key) cssCache = { key, value: Promise.all(parts.map(([text, base]) => inlineUrls(text, base))).then((a) => a.join('\n')) }
    return cssCache.value
  }

  const kebab = (p) => (p.startsWith('--') ? p : p === 'cssFloat' ? 'float' : p.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()))
  const KF_SKIP = new Set(['offset', 'computedOffset', 'easing', 'composite'])
  // what every running animation does to its element right now, written down so the still picture
  // (where animations would start again from zero) shows the same moment
  function collectBakes(stage) {
    const bakes = new Map() // element -> Map(pseudo -> Set(prop))
    for (const a of anims) {
      const eff = a.effect
      if (!eff || typeof eff.getKeyframes !== 'function' || !eff.target) continue
      const el = eff.target
      if (!(el === stage || stage.contains(el) || el.contains(stage))) continue
      let per = bakes.get(el)
      if (!per) bakes.set(el, (per = new Map()))
      const pseudo = eff.pseudoElement || ''
      let props = per.get(pseudo)
      if (!props) per.set(pseudo, (props = new Set()))
      try { for (const kf of eff.getKeyframes()) for (const k of Object.keys(kf)) if (!KF_SKIP.has(k)) props.add(kebab(k)) } catch (e) { /* no keyframes */ }
    }
    return bakes
  }

  // layout properties copied onto the picture that stands in for a <canvas> or <video>
  const REPLACED = ['display', 'position', 'left', 'top', 'right', 'bottom', 'width', 'height', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'transform', 'transform-origin', 'opacity', 'visibility', 'z-index', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius', 'box-shadow', 'filter', 'mix-blend-mode', 'object-fit', 'object-position', 'vertical-align', 'float', 'box-sizing', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'clip-path', 'image-rendering']
  const SKIP = new Set(['script', 'noscript', 'template', 'style', 'link', 'iframe', 'object', 'embed', 'audio', 'source', 'track', 'slot'])
  const XML_NAME = /^[A-Za-z_][\w.\-]*(:[A-Za-z_][\w.\-]*)?$/
  const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g
  const XLINK = 'http://www.w3.org/1999/xlink'

  function snapshotToImg(el, src) {
    const img = document.createElement('img')
    for (const a of el.attributes) if (a.name === 'id' || a.name === 'class' || a.name === 'style') img.setAttribute(a.name, a.value)
    const cs = getComputedStyle(el)
    for (const p of REPLACED) img.style.setProperty(p, cs.getPropertyValue(p))
    img.style.setProperty('width', el.offsetWidth + 'px')
    img.style.setProperty('height', el.offsetHeight + 'px')
    img.style.setProperty('box-sizing', 'border-box')
    if (src) img.setAttribute('src', src)
    return img
  }
  function shown(el) {
    try { return typeof el.checkVisibility !== 'function' || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) } catch (e) { return true }
  }
  // Does any of el's box fall inside the picture (the page's W x H)? Its own box only: a picture's
  // content never paints outside it (replaced content is clipped to its box).
  function onPicture(el) {
    try {
      const r = el.getBoundingClientRect()
      return r.right > 0 && r.bottom > 0 && r.left < W && r.top < H
    } catch (e) { return true }
  }
  // Is this <img>, <canvas> or <video> drawn in this frame at all? Not when it (or something around
  // it) is display:none, invisible or fully see-through, or when its box is off the picture.
  const drawn = (el) => shown(el) && onPicture(el)
  // A see-nothing stand-in for a picture that is not drawn this frame (2026-12-08: a scene kept all 16
  // of its large concept pictures in the page and showed one; every frame copied all 16 into the
  // frame's SVG, ~50 MB a frame, and six stages filled the PC's memory). Same box, nothing in it: the
  // frame comes out the same, pixel for pixel.
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  function blankImg(el, c) {
    c.removeAttribute('alt')
    c.setAttribute('src', BLANK)
    let cs = null
    try { cs = getComputedStyle(el) } catch (e) { /* keep its size from the page's rules */ }
    // display:none has no box to keep; anything else keeps exactly the size it has now.
    if (!cs || cs.display === 'none') return
    c.style.setProperty('width', cs.width, 'important')
    c.style.setProperty('height', cs.height, 'important')
  }
  function frameOf(el) {
    try {
      if (el.localName === 'canvas') return el.width && el.height ? el.toDataURL('image/png') : ''
      const c = document.createElement('canvas')
      c.width = el.videoWidth
      c.height = el.videoHeight
      if (!c.width || !c.height) return ''
      c.getContext('2d').drawImage(el, 0, 0)
      const url = c.toDataURL('image/png')
      // Its pixels now, not when the garbage collector gets to it.
      c.width = c.height = 0
      return url
    } catch (e) { return '' }
  }

  function buildClone(stage) {
    const fills = []
    const bakes = collectBakes(stage)
    let bakeCss = ''
    let bakeN = 0
    const fixAttrs = (c) => {
      for (const a of [...c.attributes]) if (!XML_NAME.test(a.name)) c.removeAttribute(a.name)
      const style = c.getAttribute && c.getAttribute('style')
      if (style && style.includes('url(')) fills.push(inlineUrls(style, document.baseURI).then((s) => c.setAttribute('style', s)))
    }
    const applyBakes = (el, c) => {
      const per = bakes.get(el)
      if (!per) return
      for (const [pseudo, props] of per) {
        const cs = getComputedStyle(el, pseudo || null)
        if (!pseudo) { for (const p of props) { const v = cs.getPropertyValue(p); if (v) c.style.setProperty(p, v, 'important') } continue }
        const n = ++bakeN
        c.setAttribute('data-motion-bake', String(n))
        let body = ''
        for (const p of props) { const v = cs.getPropertyValue(p); if (v) body += `${p}:${v}!important;` }
        bakeCss += `[data-motion-bake="${n}"]${pseudo}{${body}}\n`
      }
    }
    const shallow = (el) => {
      const c = el.cloneNode(false)
      fixAttrs(c)
      applyBakes(el, c)
      return c
    }
    const deep = (el) => {
      const tag = el.localName
      if (SKIP.has(tag) && el.namespaceURI === 'http://www.w3.org/1999/xhtml') return null
      if (tag === 'canvas' || tag === 'video') {
        // A canvas or video nobody can see (hidden, or inside something hidden or see-through)
        // draws nothing, so it isn't turned into a picture: a full-size PNG of every hidden canvas
        // on every frame filled the stage's memory on long exports until its process died.
        // Nor is one whose box is off the picture.
        const img = snapshotToImg(el, drawn(el) ? frameOf(el) : '')
        fixAttrs(img)
        applyBakes(el, img)
        return img
      }
      const c = shallow(el)
      if (tag === 'img') {
        c.removeAttribute('srcset'); c.removeAttribute('sizes'); c.removeAttribute('loading')
        const src = el.currentSrc || el.getAttribute('src')
        // Only a picture drawn in this frame is copied in; the others keep their box with nothing in it.
        if (src && !drawn(el)) blankImg(el, c)
        else if (src) fills.push(dataUrl(src).then((d) => (d ? c.setAttribute('src', d) : c.removeAttribute('src'))))
      } else if (tag === 'image' && el.namespaceURI === 'http://www.w3.org/2000/svg') {
        const href = el.getAttribute('href') || el.getAttributeNS(XLINK, 'href')
        if (href) fills.push(dataUrl(href).then((d) => { c.removeAttributeNS(XLINK, 'href'); if (d) c.setAttribute('href', d); else c.removeAttribute('href') }))
      } else if (tag === 'input') {
        if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) c.setAttribute('checked', ''); else c.removeAttribute('checked') } else c.setAttribute('value', el.value)
      } else if (tag === 'textarea') {
        c.textContent = el.value
        return c
      } else if (tag === 'select') {
        // the chosen option is copied below
      }
      for (const k of el.childNodes) {
        if (k.nodeType === 1) { const kc = deep(k); if (kc) c.appendChild(kc) } else if (k.nodeType === 3) c.appendChild(document.createTextNode(k.data.replace(BAD_XML, '')))
      }
      if (tag === 'option' && el.selected) c.setAttribute('selected', '')
      return c
    }
    let node = deep(stage)
    // the stage's ancestors, without their other children, so the page's selectors still match
    for (let p = stage.parentElement; p; p = p.parentElement) {
      const c = shallow(p)
      c.appendChild(node)
      node = c
    }
    return { root: node, fills, bakeCss: () => bakeCss }
  }

  let outCanvas = null
  function canvasFor(w, h) {
    if (!outCanvas || outCanvas.width !== w || outCanvas.height !== h) outCanvas = new OffscreenCanvas(w, h)
    const ctx = outCanvas.getContext('2d', { alpha: false })
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.fillStyle = BG
    ctx.fillRect(0, 0, w, h)
    return ctx
  }
  function loadImage(url) {
    return new Promise((ok, no) => {
      const im = new Image()
      im.decoding = 'sync'
      im.onload = () => ok(im)
      im.onerror = () => no(new Error('The stage picture could not be drawn.'))
      im.src = url
    })
  }
  async function rasterDom(stage, w, h) {
    const cssP = pageCss()
    const clone = buildClone(stage)
    const [css] = await Promise.all([cssP, ...clone.fills])
    const root = clone.root // the <html> copy
    const style = document.createElement('style')
    style.textContent = css + '\n*,*::before,*::after{animation:none!important;transition:none!important}\n' + clone.bakeCss()
    root.insertBefore(style, root.firstChild)
    let xhtml = new XMLSerializer().serializeToString(root)
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><foreignObject x="0" y="0" width="${W}" height="${H}">${xhtml}</foreignObject></svg>`
    xhtml = null // each big string is let go as soon as the next is made
    // a data: address, not a blob: one: Chromium marks a foreignObject picture from a blob: address
    // as not origin-clean, and such a picture can't be sent to Evani.App
    let url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    svg = null
    const loading = loadImage(url)
    url = null
    const im = await loading
    try {
      try { await im.decode() } catch (e) { /* drawn below anyway */ }
      const ctx = canvasFor(w, h)
      ctx.drawImage(im, 0, 0, w, h)
      return outCanvas.transferToImageBitmap()
    } finally {
      // Let go of this frame's picture (a whole SVG page with every inlined image) now, not
      // whenever the garbage collector gets to it: thousands of frames add up.
      im.onload = im.onerror = null
      im.removeAttribute('src')
    }
  }
  function rasterCanvas(stage, w, h) {
    const ctx = canvasFor(w, h)
    if (stage.width && stage.height) ctx.drawImage(stage, 0, 0, w, h)
    return outCanvas.transferToImageBitmap()
  }

  // ---------- sounds ----------
  function toChannels(out, n) {
    const list = out instanceof Float32Array || (Array.isArray(out) && typeof out[0] === 'number') ? [out] : Array.isArray(out) ? out.slice(0, 2) : null
    if (!list || !list.length) throw new Error('The sound function must return a Float32Array or [left, right].')
    return list.map((ch) => {
      if (!ch || typeof ch.length !== 'number') throw new Error('The sound function must return a Float32Array or [left, right].')
      const a = new Float32Array(n == null ? ch.length : n)
      const m = Math.min(a.length, ch.length)
      for (let i = 0; i < m; i++) { const v = +ch[i]; a[i] = Number.isFinite(v) ? v : 0 }
      return a
    })
  }
  function renderSound(name, sampleRate, duration) {
    const fn = sounds.get(String(name))
    if (!fn) throw new Error(`The scene has no sound called "${name}" (Motion.sound).`)
    const saved = pageRandom.state()
    pageRandom.setState(hashSeed('sound:' + name))
    soundBusy = true
    try {
      const out = fn({ sampleRate, duration, random: makeGen('sound:' + name) })
      if (out && typeof out.then === 'function') throw new Error('The sound function must return its samples straight away, not a promise.')
      return toChannels(out, Math.round(duration * sampleRate))
    } finally {
      soundBusy = false
      pageRandom.setState(saved)
    }
  }
  async function decodeFile(src, sampleRate) {
    const s = String(src || '')
    if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') || s.includes('\\') || s.split('/').includes('..')) throw new Error(`The sound file "${s}" is not inside the motion folder.`)
    const url = new URL(s.split('/').map(encodeURIComponent).join('/'), BASE).href
    let r
    try { r = await real.fetch(url) } catch (e) { throw new Error(`The sound file "${s}" could not be read.`) }
    if (!r.ok) throw new Error(r.status === 404 ? `The sound file "${s}" was not found in the motion folder.` : `The sound file "${s}" could not be read.`)
    const buf = await r.arrayBuffer()
    const ctx = new OfflineAudioContext(2, 1, sampleRate)
    let ab
    try { ab = await ctx.decodeAudioData(buf) } catch (e) { throw new Error(`The sound file "${s}" could not be opened (it may be damaged or in a format that can't be played).`) }
    const n = Math.min(2, ab.numberOfChannels)
    const channels = []
    for (let c = 0; c < n; c++) channels.push(ab.getChannelData(c).slice())
    return channels
  }

  // An Evani.motion Audio song module in the folder (it builds a Song with /kit/song.js and exports
  // it): its JSON, which Evani.App checks and plays with its own engine.
  async function songJson(src) {
    const s = String(src || '')
    if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') || s.includes('\\') || s.split('/').includes('..') || !/\.m?js$/i.test(s)) throw new Error(`The song "${s}" is not a .js module inside the motion folder.`)
    const url = new URL(s.split('/').map(encodeURIComponent).join('/'), BASE).href + '?v=' + encodeURIComponent(VERSION == null ? '' : String(VERSION))
    let mod
    try { mod = await import(url) } catch (e) { reportError('song', e); throw new Error(`The song module "${s}" stopped with an error: ${errText(e)}`) }
    let song = mod.default !== undefined ? mod.default : mod.song
    if (typeof song === 'function' && typeof song.toJSON !== 'function') song = song()
    if (!song || typeof song !== 'object') throw new Error(`The song module "${s}" exports no song: end it with "export default song".`)
    let json
    try { json = JSON.stringify(typeof song.toJSON === 'function' ? song.toJSON() : song) } catch (e) { throw new Error(`The song in "${s}" can't be written down: ${errText(e)}`) }
    if (json.length > 1024 * 1024) throw new Error(`The song in "${s}" is too big (over 1 MB written down).`)
    return JSON.parse(json)
  }

  // A file's bytes: a sound in the motion folder ({ src }) or a recording from the bundled sample
  // pack ({ pack: "piano/n60.wav" }), for Evani.motion Audio's sampler (decoded by Evani.App itself).
  async function fileBytes(d) {
    let url
    if (typeof d.pack === 'string') {
      if (!/^[a-z0-9-]{1,40}\/[a-z0-9-]{1,40}\.wav$/i.test(d.pack)) throw new Error(`"${d.pack}" isn't a recording in the sample pack.`)
      url = new URL('/kit/samples/' + d.pack, location.href).href
    } else {
      const s = String(d.src || '')
      if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') || s.includes('\\') || s.split('/').includes('..')) throw new Error(`The sound file "${s}" is not inside the motion folder.`)
      url = new URL(s.split('/').map(encodeURIComponent).join('/'), BASE).href
    }
    let r
    try { r = await real.fetch(url) } catch (e) { throw new Error('A recording could not be read.') }
    if (!r.ok) throw new Error(r.status === 404 ? 'A recording was not found.' : 'A recording could not be read.')
    return r.arrayBuffer()
  }

  // ---------- requests from Evani.App ----------
  const size = (x, d) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.round(clamp(x, 16, 8192)) : d)
  const timeOf = (t) => {
    if (typeof t !== 'number' || !Number.isFinite(t)) throw new Error('The time to show is not a number.')
    return clamp(t, 0, DUR)
  }
  const VERB = { seek: 'show that moment', capture: 'take a picture', sound: 'make that sound', decode: 'open that sound file', song: 'build the song', bytes: 'read that file' }
  async function handle(d) {
    const id = d.id
    try {
      try { await loaded } catch (e) { throw new Error(`The scene did not load, so it can't ${VERB[d.type]}.`) }
      if (d.type === 'seek') {
        const t = timeOf(d.t)
        try { await doSeek(t) } catch (e) { reportError('seek', e); throw new Error(`The scene's seek(${t}) stopped with an error: ${errText(e)}`) }
        post({ type: 'seeked', id, t })
      } else if (d.type === 'capture') {
        const t = timeOf(d.t)
        const w = size(d.width, W)
        const h = size(d.height, H)
        try { await doSeek(t) } catch (e) { reportError('seek', e); throw new Error(`The scene's seek(${t}) stopped with an error: ${errText(e)}`) }
        const stage = document.getElementById('stage')
        if (!stage) throw new Error('The scene has no #stage element any more.')
        let bitmap
        try { bitmap = stage.localName === 'canvas' ? rasterCanvas(stage, w, h) : await rasterDom(stage, w, h) } catch (e) {
          reportError('capture', e)
          throw new Error(`The picture of ${t}s could not be made: ${e && e.message ? e.message : e}`)
        }
        post({ type: 'frame', id, t, bitmap, width: w, height: h }, [bitmap])
      } else if (d.type === 'sound') {
        const sr = Math.round(clamp(num(d.sampleRate, 48000), 3000, 384000))
        const dur = clamp(num(d.duration, 1), 0.001, 600)
        let channels
        try { channels = renderSound(d.name, sr, dur) } catch (e) { reportError('sound', e); throw e }
        post({ type: 'pcm', id, sampleRate: sr, channels }, channels.map((c) => c.buffer))
      } else if (d.type === 'decode') {
        const sr = Math.round(clamp(num(d.sampleRate, 48000), 3000, 384000))
        const channels = await decodeFile(d.src, sr)
        post({ type: 'pcm', id, sampleRate: sr, channels }, channels.map((c) => c.buffer))
      } else if (d.type === 'song') {
        post({ type: 'song', id, json: await songJson(d.src) })
      } else if (d.type === 'bytes') {
        const buf = await fileBytes(d)
        post({ type: 'bytes', id, buf }, [buf])
      }
    } catch (e) {
      post({ type: 'failed', id, message: shortUrl(e && e.message ? e.message : String(e)).slice(0, LOG_CAP) })
    }
  }
  let chain = Promise.resolve()
  window.addEventListener('message', (e) => {
    if (!hasParent || e.source !== window.parent) return
    const d = e.data
    if (!d || typeof d !== 'object' || d.motion !== 1 || !(d.type in VERB)) return
    chain = chain.then(() => handle(d))
  })
})()
