// The "brain" page of an interactive banner: Evani's own code, in a hidden window of its own (src/main/
// liveBannerBrain.ts; served by src/main/liveBannerBrainCore.ts on 127.0.0.1). Plain browser JavaScript.
//
// It holds the sandboxed frame the banner's code runs in (its address in #cfg; sandbox="allow-scripts",
// no allow-same-origin, no referrer) and is the only thing that talks to Evani.App: chat events in by a
// long poll, the code's messages out in batches. It forwards only the kinds the frame may send, from
// that frame alone; Evani.App checks everything again. It never draws: the stream and the Layout panel
// draw the banner from the values Evani.App passes on.

const BASE = location.pathname.replace(/[^/]*$/, '')
const cfg = JSON.parse(document.getElementById('cfg').textContent)
const OUT_KINDS = new Set(['set', 'say', 'store', 'round', 'ready', 'report'])

const frame = document.createElement('iframe')
frame.setAttribute('sandbox', 'allow-scripts')
frame.setAttribute('referrerpolicy', 'no-referrer')
frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; usb 'none'; serial 'none'; hid 'none'; bluetooth 'none'; payment 'none'")
frame.setAttribute('title', 'The banner’s code')
frame.style.cssText = 'width:0;height:0;border:0;position:absolute'
frame.src = cfg.frame

const toFrame = (m) => frame.contentWindow && frame.contentWindow.postMessage(m, '*') // the frame's origin is opaque: it has no name

let out = []
let sending = false
async function flush() {
  if (sending || !out.length) return
  sending = true
  const batch = out.splice(0, 100)
  try {
    const r = await fetch(BASE + 'out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) })
    const a = await r.json()
    for (const s of a.said || []) toFrame({ t: 'said', id: s.id, answer: s.answer })
  } catch {
    // Evani.App went away or restarted this page: nothing to do here
  }
  sending = false
  if (out.length) flush()
}

let started = false
async function events() {
  let seq = 0
  for (;;) {
    try {
      const r = await fetch(BASE + 'events?after=' + seq, { cache: 'no-store' })
      const a = await r.json()
      if (a.gone) return
      if (a.init) toFrame({ t: 'init', fields: a.init.fields, store: a.init.store, drives: a.init.drives })
      if (a.fields) toFrame({ t: 'fields', fields: a.fields })
      if (Array.isArray(a.list) && a.list.length) toFrame({ t: 'events', list: a.list })
      seq = a.seq
    } catch {
      await new Promise((ok) => setTimeout(ok, 500))
    }
  }
}

addEventListener('message', (e) => {
  if (e.source !== frame.contentWindow || e.origin !== 'null') return
  const m = e.data
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return
  if (m.t === 'frame') {
    if (!started) {
      started = true
      events()
    }
    return
  }
  if (!OUT_KINDS.has(m.t) || out.length > 500) return
  out.push(m)
  flush()
})

document.body.appendChild(frame)
