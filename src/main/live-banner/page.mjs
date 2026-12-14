// The Live Stream banner's page (src/main/liveBannerCore.ts serves it on 127.0.0.1; plain browser
// JavaScript). Two ways to run, picked by ?mode=:
//
//   stream (the hidden, muted window): asks Evani.App for the next frame to draw (a long poll, so
//     it waits only on the network and never on timers a hidden page may slow down), draws it with
//     liveBannerDraw.mjs, and sends the RGBA pixels back. Nothing to draw: it asks again and waits.
//   view (the Live Stream tab's preview, in an iframe): follows the same templates and words and
//     draws them at its own size on every animation frame, so the preview is what the stream shows.
//
// It never runs template code: an interactive banner's own code runs elsewhere, sealed off (its
// "brain": src/main/liveBannerBrainCore.ts), and only its option values reach this page, as any
// option does. Pictures come only from this server (the page's rules allow nothing
// else), and a page error is reported, never fatal: the stream keeps the last frame it was sent.

import { drawBanner, drawNotice, measureOverflows, noticeStrip } from './draw.mjs'

const params = new URLSearchParams(location.search)
const MODE = params.get('mode') === 'view' ? 'view' : 'stream'
const BASE = location.pathname.replace(/[^/]*$/, '')

const models = new Map() // key + hash -> { template, options, images }
let state = null
let rev = -1

const report = (kind, detail) =>
  fetch(BASE + 'report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, detail: String(detail).slice(0, 2000) }) }).catch(() => {})
window.addEventListener('error', (e) => report('error', e.message))
window.addEventListener('unhandledrejection', (e) => report('error', (e.reason && e.reason.message) || e.reason))

function loadImage(url) {
  return new Promise((ok) => {
    const im = new Image()
    im.decoding = 'sync'
    im.onload = () => (im.decode ? im.decode().then(() => ok(im), () => ok(im)) : ok(im))
    im.onerror = () => {
      report('error', 'A picture of the banner could not be loaded.')
      ok(null)
    }
    im.src = url
  })
}

async function modelOf(ref) {
  const id = ref.key + '#' + ref.hash
  let m = models.get(id)
  if (m) {
    // the same template with new option values (the owner's, or an interactive banner's own)
    if (ref.options) m.options = ref.options
    return m
  }
  const images = {}
  await Promise.all(
    Object.entries(ref.template.assets || {}).map(async ([name, a]) => {
      const im = await loadImage(BASE + 'asset/' + encodeURIComponent(ref.key) + '/' + encodeURIComponent(a.file) + '?h=' + ref.hash)
      if (im) images[name] = im
    })
  )
  m = { template: ref.template, options: ref.options, images }
  if (models.size > 8) models.clear()
  models.set(id, m)
  return m
}

async function loadState(since) {
  const r = await fetch(BASE + 'state' + (since !== undefined ? '?since=' + since : ''), { cache: 'no-store' })
  const s = await r.json()
  if (s.wait) return false
  state = s
  state.receivedAt = performance.now()
  rev = s.rev
  await Promise.all((s.templates || []).map(modelOf))
  return true
}

const canvas = document.createElement('canvas')
const ctx = canvas.getContext('2d', { willReadFrequently: MODE === 'stream' })

function size(w, h) {
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
}

// One frame: the leaving template (its "out" moves) under the arriving one.
async function paint(f) {
  const refOf = (key) => (state && state.templates ? state.templates.find((t) => t.key === key) : null)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  // while words show, the banner makes room for their own strip instead of being covered
  const reserve = noticeStrip(canvas.height, !!f.notice)
  const common = { texts: f.texts || {}, width: canvas.width, height: canvas.height, dock: f.dock, clear: false, reserve }
  if (f.prev) {
    const ref = refOf(f.prev.key)
    if (ref) drawBanner(ctx, await modelOf(ref), { ...common, t: f.prev.t, outT: f.prev.outT, alpha: f.prev.alpha })
  }
  if (f.cur) {
    const ref = refOf(f.cur.key)
    if (ref) {
      const p = drawBanner(ctx, await modelOf(ref), { ...common, t: f.cur.t, alpha: f.cur.alpha })
      // words an interactive banner couldn't post in chat, drawn by Evani (never by the banner's code)
      if (f.notice) drawNotice(ctx, f.notice, p, reserve)
    }
  }
}

async function streamLoop() {
  let seq = 0
  let next = null // the job that came back with the last frame
  for (;;) {
    let job = next
    next = null
    if (!job)
      try {
        const r = await fetch(BASE + 'job?after=' + seq, { cache: 'no-store' })
        job = await r.json()
      } catch (e) {
        await new Promise((ok) => setTimeout(ok, 500))
        continue
      }
    if (!job || job.idle) continue
    try {
      if (job.rev !== rev) await loadState()
      size(job.width, job.height)
      await paint(job)
      let body
      if (job.kind === 'png') body = await new Promise((ok) => canvas.toBlob(ok, 'image/png'))
      else body = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      const extra = job.kind === 'png' && job.measure ? '&overflows=' + encodeURIComponent(JSON.stringify(measureFor(job))) : ''
      const r = await fetch(BASE + 'frame?seq=' + job.seq + extra, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body })
      next = await r.json().catch(() => null)
    } catch (e) {
      report('error', e && e.message ? e.message : e)
      next = await fetch(BASE + 'frame?seq=' + job.seq + '&failed=1', { method: 'POST', body: '' })
        .then((r) => r.json())
        .catch(() => null)
    }
    seq = job.seq
  }
}

function measureFor(job) {
  const ref = state && state.templates ? state.templates.find((t) => t.key === job.cur.key) : null
  const m = ref && models.get(ref.key + '#' + ref.hash)
  return m ? measureOverflows(ctx, m, { t: 99, texts: job.texts || {}, width: canvas.width, height: canvas.height }) : []
}

async function viewLoop() {
  document.body.appendChild(canvas)
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%'
  const tick = async () => {
    if (state) {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      size(Math.max(2, Math.round(innerWidth * dpr)), Math.max(2, Math.round(innerHeight * dpr)))
      const since = (performance.now() - state.receivedAt) / 1000
      const f = { texts: state.texts, dock: state.dock }
      if (state.notice && since < state.notice.left) f.notice = state.notice.text
      if (state.cur) f.cur = { key: state.cur, t: state.curAge + since, alpha: 1 }
      const out = state.prev ? state.prevAge + since : Infinity
      if (out < state.fadeS) f.prev = { key: state.prev, t: 99, outT: out, alpha: 1 - out / state.fadeS }
      await paint(f)
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  for (;;) {
    try {
      await loadState(rev)
    } catch (e) {
      await new Promise((ok) => setTimeout(ok, 1000))
    }
  }
}

document.fonts.ready.then(() => (MODE === 'view' ? viewLoop() : streamLoop()))
report('ready', MODE)
