// The page of Evani.Link's full-screen view (linkViewCore.ts serves it on 127.0.0.1; evani-strip link-view shows it).
// Our own page: it reads the records of /pictures (linkViewCore.ts jsonRecord / pictureRecord), decodes H.264 with the
// browser's own decoder (WebCodecs, on the graphics card where it can) or shows JPEG pictures, and draws each one
// scaled to fit the monitor, its shape kept. It takes no input (the agent has the mouse and keyboard while a view is
// open): no handlers, nothing can be pointed at, no pointer shown. A hint at the top says how to come back.
// window.__view is what the headless check reads (scripts/link-view-check.mjs).
// Every 5 s it tells its own server how it is doing (GET stats?…: pictures drawn a second, decode time, the longest wait
// between two pictures, the decoder's backlog, whether a graphics-card decoder is offered, which card draws): numbers for
// the diagnostic log only, nothing shown (linkViewCore.ts pageStatsOf).

// look: the "Look at it" view inside Evani.App's own window (linkViewCore.ts createLinkLook): the same page, with the
// pointer shown over it (it still takes no input).
export const linkViewHtml = (o: { look: boolean }): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Evani.Link</title>
<style>
html, body { margin: 0; height: 100%; background: #000; overflow: hidden; user-select: none; }
${o.look ? '* { pointer-events: none !important; }' : 'html, body { cursor: none; }\n* { cursor: none !important; pointer-events: none !important; }'}
canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; }
#hint { position: fixed; left: 50%; top: clamp(14px, 2.2vh, 48px); transform: translateX(-50%); max-width: min(90vw, 56em);
  box-sizing: border-box; padding: 0.65em 1.1em; border-radius: 0.7em; background: rgba(18, 22, 30, 0.88); color: #f3f5f9;
  font: clamp(14px, 1vw, 26px)/1.4 "Segoe UI", system-ui, sans-serif; text-align: center; opacity: 0; transition: opacity 0.6s; }
#hint.on { opacity: 1; }
#msg { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); max-width: min(86vw, 40em); color: #e8ebf1;
  font: clamp(16px, 1.15vw, 30px)/1.5 "Segoe UI", system-ui, sans-serif; text-align: center; }
</style>
</head>
<body>
<canvas id="c" aria-label="The other PC's screen"></canvas>
<div id="hint" role="status"></div>
<div id="msg" role="status"></div>
<script>
'use strict'
const c = document.getElementById('c')
const g = c.getContext('2d', { alpha: false })
const hint = document.getElementById('hint')
const msg = document.getElementById('msg')
const st = { name: '', codec: '', width: 0, height: 0, dec: null, waitKey: true, ts: 0, frames: 0, gen: 0, hintTimer: 0, link: '', target: false }
window.__view = st
const ps = { drawn: 0, decSum: 0, decN: 0, decMax: 0, lastDraw: 0, gapMax: 0, qMax: 0, hw: '?', gpu: '' }
const decStart = new Map()
try {
  const gl = document.createElement('canvas').getContext('webgl')
  const ext = gl && gl.getExtension('WEBGL_debug_renderer_info')
  ps.gpu = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : ''
} catch (_) {}
setInterval(() => {
  if (!st.codec) return
  const q = new URLSearchParams({ codec: st.codec, fps: String(ps.drawn / 5), dec: ps.decN ? (ps.decSum / ps.decN).toFixed(1) : '0', decmax: ps.decMax.toFixed(1), gap: ps.gapMax.toFixed(0), q: String(ps.qMax), hw: ps.hw, gpu: ps.gpu.slice(0, 120), size: st.width + 'x' + st.height })
  ps.drawn = 0; ps.decSum = 0; ps.decN = 0; ps.decMax = 0; ps.gapMax = 0; ps.qMax = 0
  fetch('stats?' + q.toString(), { cache: 'no-store' }).catch(() => {})
}, 5000)

function fit() {
  const r = window.devicePixelRatio || 1
  c.width = Math.max(1, Math.round(innerWidth * r))
  c.height = Math.max(1, Math.round(innerHeight * r))
  g.fillStyle = '#000'
  g.fillRect(0, 0, c.width, c.height)
}
addEventListener('resize', fit)
fit()

function say(t) { msg.textContent = t || '' }
function showHint(t) {
  hint.textContent = t
  hint.classList.add('on')
  clearTimeout(st.hintTimer)
  st.hintTimer = setTimeout(() => hint.classList.remove('on'), 5000)
}

function draw(img, w, h) {
  if (!w || !h) return
  const cw = c.width, ch = c.height, s = Math.min(cw / w, ch / h)
  const dw = Math.round(w * s), dh = Math.round(h * s)
  g.fillStyle = '#000'
  g.fillRect(0, 0, cw, ch)
  g.drawImage(img, (cw - dw) >> 1, (ch - dh) >> 1, dw, dh)
  st.frames++
  const t = performance.now()
  if (ps.lastDraw) ps.gapMax = Math.max(ps.gapMax, t - ps.lastDraw)
  ps.lastDraw = t
  ps.drawn++
  if (msg.textContent) say('')
}

function askKey() { fetch('key', { cache: 'no-store' }).catch(() => {}) }
function closeDecoder() {
  if (st.dec) { try { st.dec.close() } catch (_) {} }
  st.dec = null
}
function startDecoder() {
  closeDecoder()
  st.waitKey = true
  if (st.codec !== 'h264') return
  if (typeof VideoDecoder === 'undefined') return say('This PC can\\u2019t show the other PC\\u2019s picture.')
  const dec = new VideoDecoder({
    output: (f) => {
      const t0 = decStart.get(f.timestamp)
      if (t0 !== undefined) { decStart.delete(f.timestamp); const ms = performance.now() - t0; ps.decSum += ms; ps.decN++; ps.decMax = Math.max(ps.decMax, ms) }
      try { draw(f, f.displayWidth, f.displayHeight) } finally { f.close() }
    },
    error: () => {
      if (st.dec !== dec) return
      st.dec = null
      setTimeout(() => { if (!st.dec && st.codec === 'h264') { startDecoder(); askKey() } }, 200)
    }
  })
  for (const codec of ['avc1.640034', 'avc1.4D0034', 'avc1.42E01F']) {
    try {
      dec.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
      st.dec = dec
      if (VideoDecoder.isConfigSupported) VideoDecoder.isConfigSupported({ codec, hardwareAcceleration: 'prefer-hardware' }).then((r) => { ps.hw = r && r.supported ? 'yes' : 'no' }, () => {})
      return
    } catch (_) {}
  }
  say('This PC can\\u2019t show the other PC\\u2019s picture.')
}

function onPicture(key, data) {
  if (st.codec === 'jpeg') {
    createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then((b) => { draw(b, b.width, b.height); b.close() }, () => {})
    return
  }
  const dec = st.dec
  if (!dec || dec.state !== 'configured') return
  if (st.waitKey && !key) return
  if (dec.decodeQueueSize > 8) { st.waitKey = true; askKey(); return }
  st.waitKey = false
  st.ts += 16667
  ps.qMax = Math.max(ps.qMax, dec.decodeQueueSize)
  decStart.set(st.ts, performance.now())
  if (decStart.size > 120) decStart.clear()
  try { dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: st.ts, data })) } catch (_) { st.waitKey = true; askKey() }
}

function onJson(m) {
  if (m.type === 'target') {
    st.target = true
    st.name = String(m.name || '')
    showHint(String(m.hint || ''))
    if (!st.frames) say('Connecting to ' + st.name + '\\u2026')
  } else if (m.type === 'started') {
    st.codec = m.codec === 'jpeg' ? 'jpeg' : 'h264'
    st.width = Number(m.width) || 0
    st.height = Number(m.height) || 0
    startDecoder()
  } else if (m.type === 'link') {
    st.link = String(m.state || '')
    if (st.link === 'lost') {
      // The last picture goes with it: a stopped screen is never left showing (security review S8).
      st.frames = 0
      fit()
      say(st.name + '\\u2019s picture stopped. Evani.Link is trying again\\u2026')
    }
  } else if (m.type === 'none') {
    // Framed by Evani.App's own window ("Look at it"): a look ended by Evani.App (the PC was unlinked) closes there too.
    if (st.target && window.parent !== window) { try { window.parent.postMessage({ evaniLinkLook: 'closed' }, '*') } catch (_) {} }
    st.target = false
    st.name = ''
    st.codec = ''
    st.frames = 0
    closeDecoder()
    say('')
    hint.classList.remove('on')
    fit()
  }
}

async function run() {
  const gen = ++st.gen
  let buf = new Uint8Array(0)
  try {
    const r = await fetch('pictures', { cache: 'no-store' })
    if (!r.ok || !r.body) throw new Error('no pictures')
    const rd = r.body.getReader()
    for (;;) {
      const { value, done } = await rd.read()
      if (done || gen !== st.gen) break
      let b = value
      if (buf.length) { b = new Uint8Array(buf.length + value.length); b.set(buf); b.set(value, buf.length) }
      let off = 0
      while (b.length - off >= 4) {
        const len = new DataView(b.buffer, b.byteOffset + off, 4).getUint32(0)
        if (len < 1 || len > 67108864) throw new Error('bad record')
        if (b.length - off - 4 < len) break
        const body = b.subarray(off + 4, off + 4 + len)
        off += 4 + len
        if (body[0] === 1) { try { onJson(JSON.parse(new TextDecoder().decode(body.subarray(1)))) } catch (_) {} }
        else if (body[0] === 2 && body.length > 2) onPicture(body[1] === 1, body.subarray(2))
      }
      buf = b.slice(off)
    }
  } catch (_) {}
  if (gen === st.gen) setTimeout(run, 1000)
}
run()
</script>
</body>
</html>
`

export const LINK_VIEW_HTML = linkViewHtml({ look: false })
export const LINK_LOOK_HTML = linkViewHtml({ look: true })
