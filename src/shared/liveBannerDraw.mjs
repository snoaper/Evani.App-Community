// Evani.Live Stream's banner drawing: one checked banner template (src/shared/liveBanner.ts) drawn
// on a transparent 2D canvas for the moment t. Plain browser JavaScript, no imports and no build
// step, because the same file runs in three places:
//
//   - the hidden, muted banner page (src/main/liveBanner.ts serves it): every frame of the stream's
//     banner, read back as RGBA and laid over the stream by ffmpeg;
//   - the Live Stream tab's preview (the same page, in an iframe), so the preview is the stream;
//   - the tests (tests/liveBanner.test.mjs), with a recording stand-in for the canvas.
//
// It works like an Evani.Motion stage: nothing animates by itself, drawBanner(ctx, model, { t })
// draws the moment t (seconds since the banner appeared) from the template alone, so any frame can
// be drawn again and always looks the same. The curves (ease, spring) and the pop, reveal, typed
// and drift moves are Evani.Motion's own (marketing/videos/src/engine.js; the test checks the
// numbers match), as are its colours, fonts and the "Evani" wordmark.
//
// It never runs template code: a template is data (shapes, text, pictures, the logo, groups and
// their moves), and every value was checked before it got here. Text is drawn as text, never as
// markup.

// ---------- Evani.Motion's kit: colours, fonts, curves ----------

export const C = {
  pink: '#ff4fa3', blue: '#2f6bff', lime: '#b6f23a', orange: '#ff7a1a', violet: '#8a4dff', yellow: '#ffd43b', sky: '#9fc0ff',
  cream: '#fff4d6', paper: '#ffffff', ink: '#111111', night: '#17112a', night2: '#2a2145', nightInk: '#fbf3e0', shade: '#05030c'
}
export const FONTS = {
  display: '"Arial Black", "Segoe UI Black", "Helvetica Neue", Impact, sans-serif',
  body: '"Segoe UI", system-ui, sans-serif',
  mono: '"Cascadia Code", Consolas, "Courier New", monospace'
}

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))
export const lerp = (a, b, k) => a + (b - a) * k
export const ease = {
  linear: (x) => x,
  out3: (x) => 1 - Math.pow(1 - x, 3),
  out5: (x) => 1 - Math.pow(1 - x, 5),
  in3: (x) => x * x * x,
  inOut3: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  inOut5: (x) => (x < 0.5 ? 16 * Math.pow(x, 5) : 1 - Math.pow(-2 * x + 2, 5) / 2)
}
// Damped spring, 0 -> 1 with overshoot (the kit's spring(t, stiffness, damping)).
export function spring(t, k = 300, c = 14) {
  if (t <= 0) return 0
  const w = Math.sqrt(k), z = c / (2 * w)
  if (z >= 1) return 1 - Math.exp(-w * t) * (1 + w * t)
  const wd = w * Math.sqrt(1 - z * z)
  return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t))
}
const curve = (name, x) => (name === 'spring' ? spring(x * 0.9, 300, 14) : (ease[name] || ease.out3)(clamp(x)))

// ---------- moves ----------

export const IN_PRESETS = ['fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'pop', 'reveal', 'typed']
export const LOOP_PRESETS = ['pulse', 'blink', 'drift', 'sway']
export const OUT_PRESETS = ['fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'shrink']
export const EASES = ['linear', 'out3', 'out5', 'in3', 'inOut3', 'inOut5', 'spring']
export const SLIDE_PX = 60 // how far a slide travels, in the template's own pixels
export const IN_DEFAULT_S = 0.6
export const OUT_DEFAULT_S = 0.35
export const LOOP_DEFAULT_S = 2

const still = () => ({ dx: 0, dy: 0, scale: 1, rotate: 0, opacity: 1, reveal: null, typed: null })

// The keyframed values at t: each property between the two keyframes around t (held before the
// first and after the last); `repeat` (seconds) starts them over.
function keyframesAt(kfs, t, repeat) {
  const out = {}
  if (!Array.isArray(kfs) || !kfs.length) return out
  const tt = repeat > 0 ? ((t % repeat) + repeat) % repeat : t
  for (const prop of ['x', 'y', 'scale', 'rotate', 'opacity']) {
    const ks = kfs.filter((k) => typeof k[prop] === 'number')
    if (!ks.length) continue
    if (tt <= ks[0].t) out[prop] = ks[0][prop]
    else if (tt >= ks[ks.length - 1].t) out[prop] = ks[ks.length - 1][prop]
    else
      for (let i = 1; i < ks.length; i++)
        if (tt <= ks[i].t) {
          const a = ks[i - 1], b = ks[i]
          const span = b.t - a.t
          out[prop] = lerp(a[prop], b[prop], span > 0 ? curve(b.ease || 'inOut3', (tt - a.t) / span) : 1)
          break
        }
  }
  return out
}

// One layer's move at t (seconds since the banner appeared). `outT`: seconds since it began to
// leave (another template took its place), or null.
export function motionAt(anim, t, outT = null) {
  const m = still()
  if (!anim) return m
  const a = anim.in
  if (a) {
    const delay = a.delay || 0
    const dur = a.duration > 0 ? a.duration : IN_DEFAULT_S
    const lt = t - delay
    const k = curve(a.ease || (a.preset === 'pop' ? 'spring' : 'out3'), lt / dur)
    const p = a.preset
    if (lt < 0) {
      if (p === 'reveal') m.reveal = 0
      else if (p === 'typed') m.typed = 0
      else m.opacity = 0
    } else if (p === 'fade') m.opacity = clamp(lt / dur)
    else if (p === 'slideUp') { m.dy = (1 - k) * SLIDE_PX; m.opacity = clamp(lt / (dur * 0.5)) }
    else if (p === 'slideDown') { m.dy = -(1 - k) * SLIDE_PX; m.opacity = clamp(lt / (dur * 0.5)) }
    else if (p === 'slideLeft') { m.dx = (1 - k) * SLIDE_PX; m.opacity = clamp(lt / (dur * 0.5)) }
    else if (p === 'slideRight') { m.dx = -(1 - k) * SLIDE_PX; m.opacity = clamp(lt / (dur * 0.5)) }
    else if (p === 'pop') {
      // the kit's pop(): a spring from 30% size, rising 40 px, visible within 0.12 s
      const s = spring(lt, 380, 15)
      m.scale = 0.3 + 0.7 * s
      m.dy = (1 - s) * 40
      m.opacity = clamp(lt / 0.12)
    } else if (p === 'reveal') m.reveal = ease.out3(clamp(lt / dur))
    else if (p === 'typed') m.typed = clamp(lt / dur)
  }
  const l = anim.loop
  if (l) {
    const start = (l.delay || 0) + (a ? (a.delay || 0) + (a.duration > 0 ? a.duration : IN_DEFAULT_S) : 0)
    const lt = t - start
    if (lt > 0) {
      const period = l.period > 0 ? l.period : LOOP_DEFAULT_S
      const ph = (lt / period) * Math.PI * 2
      const amt = typeof l.amount === 'number' ? l.amount : null
      if (l.preset === 'pulse') m.scale *= 1 + (amt ?? 0.04) * (0.5 - 0.5 * Math.cos(ph))
      else if (l.preset === 'blink') m.opacity *= 1 - (amt ?? 0.6) * (0.5 - 0.5 * Math.cos(ph))
      else if (l.preset === 'drift') { m.dx += Math.sin(ph) * (amt ?? 6); m.dy += Math.cos(ph * 0.78) * (amt ?? 6) }
      else if (l.preset === 'sway') m.rotate += Math.sin(ph) * (amt ?? 2)
    }
  }
  const kf = keyframesAt(anim.keyframes, t, anim.repeat || 0)
  if (kf.x !== undefined) m.dx += kf.x
  if (kf.y !== undefined) m.dy += kf.y
  if (kf.scale !== undefined) m.scale *= kf.scale
  if (kf.rotate !== undefined) m.rotate += kf.rotate
  if (kf.opacity !== undefined) m.opacity *= clamp(kf.opacity)
  const o = anim.out
  if (o && outT !== null) {
    const dur = o.duration > 0 ? o.duration : OUT_DEFAULT_S
    const k = ease.in3(clamp(outT / dur))
    const p = o.preset
    if (p === 'fade') m.opacity *= 1 - k
    else if (p === 'slideUp') { m.dy -= k * SLIDE_PX; m.opacity *= 1 - k }
    else if (p === 'slideDown') { m.dy += k * SLIDE_PX; m.opacity *= 1 - k }
    else if (p === 'slideLeft') { m.dx -= k * SLIDE_PX; m.opacity *= 1 - k }
    else if (p === 'slideRight') { m.dx += k * SLIDE_PX; m.opacity *= 1 - k }
    else if (p === 'shrink') { m.scale *= 1 - 0.7 * k; m.opacity *= 1 - k }
  }
  return m
}

// When the template stops moving: the end of its last "in" move or keyframe (Infinity when a
// keyframed move repeats), whether a loop keeps it moving for good, and how long its "out" takes.
export function timing(template) {
  let settle = 0
  let loops = false
  let out = 0
  const walk = (layers) => {
    for (const l of layers || []) {
      const a = l.animate
      if (a) {
        if (a.in) settle = Math.max(settle, (a.in.delay || 0) + (a.in.duration > 0 ? a.in.duration : IN_DEFAULT_S) + (a.in.preset === 'pop' || a.in.ease === 'spring' ? 0.5 : 0))
        if (a.loop) loops = true
        if (Array.isArray(a.keyframes) && a.keyframes.length) settle = a.repeat > 0 ? Infinity : Math.max(settle, a.keyframes[a.keyframes.length - 1].t)
        if (a.out) out = Math.max(out, a.out.duration > 0 ? a.out.duration : OUT_DEFAULT_S)
      }
      if (l.type === 'group') walk(l.layers)
    }
  }
  walk(template && template.layers)
  return { settle, loops, out: Math.max(out, OUT_DEFAULT_S) }
}

// ---------- text ----------

const SLOT = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g

// "{{subs}} subscribers" with the slots filled: a binding's text, else a text or number option.
export function fillText(text, texts, options) {
  return String(text || '').replace(SLOT, (all, name) => {
    if (texts && Object.prototype.hasOwnProperty.call(texts, name)) return String(texts[name])
    if (options && Object.prototype.hasOwnProperty.call(options, name)) return String(options[name])
    return ''
  })
}

// A colour: a value written in, or "{{option}}".
export function colourOf(v, options, fallback = '#ffffff') {
  if (typeof v !== 'string') return fallback
  const m = /^\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}$/.exec(v)
  if (!m) return v
  const o = options && options[m[1]]
  return typeof o === 'string' ? o : fallback
}

const fontOf = (l, size) => `${l.weight || (l.font === 'display' ? 900 : 600)} ${Math.max(1, size)}px ${FONTS[l.font] || FONTS.body}`

function lines(ctx, text, width, max) {
  if (max <= 1) return [text]
  const words = text.split(/\s+/).filter(Boolean)
  const out = []
  let cur = ''
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w
    if (cur && ctx.measureText(next).width > width && out.length < max - 1) {
      out.push(cur)
      cur = w
    } else cur = next
  }
  out.push(cur)
  return out
}

// How a text layer is laid out: the font size after shrinking to fit, and its lines.
export function layoutText(ctx, l, text) {
  let size = l.size || 32
  const maxLines = l.maxLines || 1
  const fit = l.fit || 'shrink'
  const spacing = (l.letterSpacing || 0) * size
  const width = (s) => {
    ctx.font = fontOf(l, s)
    const ls = lines(ctx, text, l.w, maxLines)
    return { ls, wide: Math.max(0, ...ls.map((x) => ctx.measureText(x).width + spacing * Math.max(0, [...x].length - 1))) }
  }
  let r = width(size)
  if (fit === 'shrink' && l.w > 0) {
    for (let i = 0; i < 24 && (r.wide > l.w || r.ls.length * size * 1.15 > (l.h || Infinity)) && size > 6; i++) {
      size = Math.max(6, size * Math.min(0.95, r.wide > l.w ? l.w / r.wide : 0.95))
      r = width(size)
    }
  }
  return { size, lines: r.ls, width: r.wide, overflow: l.w > 0 && r.wide > l.w + 0.5 }
}

// ---------- drawing ----------

function fillStyle(ctx, fill, options, x, y, w, h) {
  if (!fill || typeof fill === 'string') return colourOf(fill, options, '#00000000')
  const stops = Array.isArray(fill.stops) ? fill.stops : []
  let g
  if (fill.type === 'radial') g = ctx.createRadialGradient(x + w / 2, y + h / 2, 0, x + w / 2, y + h / 2, Math.max(w, h) / 2)
  else {
    const ang = ((typeof fill.angle === 'number' ? fill.angle : 0) * Math.PI) / 180
    const cx = x + w / 2, cy = y + h / 2
    const half = (Math.abs(Math.cos(ang)) * w + Math.abs(Math.sin(ang)) * h) / 2
    g = ctx.createLinearGradient(cx - Math.cos(ang) * half, cy - Math.sin(ang) * half, cx + Math.cos(ang) * half, cy + Math.sin(ang) * half)
  }
  for (const [at, col] of stops) g.addColorStop(clamp(at), colourOf(col, options, '#00000000'))
  return g
}

function withShadow(ctx, sh, options, scale) {
  if (!sh) return
  ctx.shadowColor = colourOf(sh.color, options, 'rgba(0,0,0,0.5)')
  ctx.shadowBlur = (sh.blur || 0) * scale
  ctx.shadowOffsetX = (sh.x || 0) * scale
  ctx.shadowOffsetY = (sh.y || 0) * scale
}
function noShadow(ctx) {
  ctx.shadowColor = 'rgba(0,0,0,0)'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.arcTo(x + w, y, x + w, y + rr, rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr)
  ctx.lineTo(x + rr, y + h)
  ctx.arcTo(x, y + h, x, y + h - rr, rr)
  ctx.lineTo(x, y + rr)
  ctx.arcTo(x, y, x + rr, y, rr)
  ctx.closePath()
}

function drawShape(ctx, l, options, scale) {
  const { x = 0, y = 0, w = 0, h = 0 } = l
  ctx.beginPath()
  if (l.shape === 'ellipse') ctx.ellipse(x + w / 2, y + h / 2, Math.max(0, w / 2), Math.max(0, h / 2), 0, 0, Math.PI * 2)
  else if (l.shape === 'roundRect') roundRectPath(ctx, x, y, w, h, l.radius ?? Math.min(w, h) / 4)
  else if (l.shape === 'pill') roundRectPath(ctx, x, y, w, h, h / 2)
  else if (l.shape === 'line') {
    ctx.moveTo(x, y)
    ctx.lineTo(x + w, y + h)
  } else if (l.shape === 'polygon' && Array.isArray(l.points) && l.points.length >= 3) {
    ctx.moveTo(x + l.points[0][0], y + l.points[0][1])
    for (const [px, py] of l.points.slice(1)) ctx.lineTo(x + px, y + py)
    ctx.closePath()
  } else ctx.rect(x, y, w, h)
  if (l.shape !== 'line' && l.fill) {
    withShadow(ctx, l.shadow, options, scale)
    ctx.fillStyle = fillStyle(ctx, l.fill, options, x, y, w, h)
    ctx.fill()
    noShadow(ctx)
  }
  if (l.stroke && l.stroke.width > 0) {
    if (l.shape === 'line' || !l.fill) withShadow(ctx, l.shadow, options, scale)
    ctx.lineWidth = l.stroke.width
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.strokeStyle = colourOf(l.stroke.color, options, C.ink)
    ctx.stroke()
    noShadow(ctx)
  }
}

function drawText(ctx, l, f, options, scale, typed) {
  let text = fillText(l.text, f.texts, options)
  if (l.uppercase) text = text.toUpperCase()
  if (typed !== null) text = [...text].slice(0, Math.floor([...text].length * typed)).join('')
  if (!text) return
  const lay = layoutText(ctx, l, text)
  const size = lay.size
  ctx.font = fontOf(l, size)
  ctx.textBaseline = 'middle'
  const lineH = size * 1.15
  const total = lay.lines.length * lineH
  const h = l.h || total
  const top = l.valign === 'top' ? l.y : l.valign === 'bottom' ? l.y + h - total : l.y + (h - total) / 2
  const align = l.align || 'left'
  ctx.textAlign = align
  const ax = align === 'center' ? l.x + l.w / 2 : align === 'right' ? l.x + l.w : l.x
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${(l.letterSpacing || 0) * size}px`
  ctx.save()
  if (l.fit === 'clip' && l.w > 0) {
    ctx.beginPath()
    ctx.rect(l.x, l.y, l.w, h)
    ctx.clip()
  }
  lay.lines.forEach((line, i) => {
    const yy = top + lineH * i + lineH / 2
    if (l.stroke && l.stroke.width > 0) {
      withShadow(ctx, l.shadow, options, scale)
      ctx.lineJoin = 'round'
      ctx.lineWidth = l.stroke.width * 2
      ctx.strokeStyle = colourOf(l.stroke.color, options, C.ink)
      ctx.strokeText(line, ax, yy)
      noShadow(ctx)
      ctx.fillStyle = colourOf(l.color, options, '#ffffff')
      ctx.fillText(line, ax, yy)
    } else {
      withShadow(ctx, l.shadow, options, scale)
      ctx.fillStyle = colourOf(l.color, options, '#ffffff')
      ctx.fillText(line, ax, yy)
      noShadow(ctx)
    }
  })
  ctx.restore()
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px'
}

function drawImage(ctx, l, images) {
  const im = images && images[l.asset]
  if (!im) return
  const iw = im.naturalWidth || im.width
  const ih = im.naturalHeight || im.height
  if (!iw || !ih) return
  const { x = 0, y = 0, w = iw, h = ih } = l
  const fit = l.fit || 'contain'
  if (fit === 'fill') return ctx.drawImage(im, x, y, w, h)
  const s = fit === 'cover' ? Math.max(w / iw, h / ih) : Math.min(w / iw, h / ih)
  const dw = iw * s
  const dh = ih * s
  ctx.save()
  if (fit === 'cover') {
    ctx.beginPath()
    ctx.rect(x, y, w, h)
    ctx.clip()
  }
  ctx.drawImage(im, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh)
  ctx.restore()
}

// The "Evani" wordmark (the kit's wordmark(): E pink, v blue, a lime, n orange, i violet, chunky
// ink outline and a hard shadow), its height h, from x, y.
export const LOGO_LETTERS = [['E', C.pink], ['v', C.blue], ['a', C.lime], ['n', C.orange], ['i', C.violet]]
function drawLogo(ctx, l, options) {
  const size = (l.h || 80) / 0.86
  const variant = l.variant || 'color'
  const ink = variant === 'white' ? C.ink : C.ink
  ctx.font = `900 ${size}px ${FONTS.display}`
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  let x = l.x || 0
  const base = (l.y || 0) + (l.h || 80) * 0.93
  const gap = -0.06 * size
  for (const [ch, col] of LOGO_LETTERS) {
    const fill = variant === 'white' ? '#ffffff' : variant === 'ink' ? C.ink : variant === 'accent' ? colourOf(l.color, options, C.blue) : col
    const sh = Math.round(size / 32)
    ctx.fillStyle = variant === 'ink' ? 'rgba(0,0,0,0)' : C.ink
    if (variant !== 'ink') ctx.fillText(ch, x + sh, base + sh)
    ctx.lineJoin = 'round'
    ctx.lineWidth = Math.max(1, Math.round(size / 60)) * 2
    ctx.strokeStyle = variant === 'ink' ? '#ffffff' : ink
    ctx.strokeText(ch, x, base)
    ctx.fillStyle = fill
    ctx.fillText(ch, x, base)
    x += ctx.measureText(ch).width + gap
  }
}

// A meter's share, 0 to 1: "{{name}}" of a number option, between its min (default 0) and max
// (default 1). Anything that isn't a number shows an empty meter.
export function meterShare(ref, model) {
  const m = /^\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}$/.exec(String(ref || ''))
  if (!m) return 0
  const v = Number(model.options ? model.options[m[1]] : NaN)
  if (!Number.isFinite(v)) return 0
  const def = model.template && model.template.options ? model.template.options[m[1]] : null
  const min = def && typeof def.min === 'number' ? def.min : 0
  const max = def && typeof def.max === 'number' && def.max > min ? def.max : min + 1
  return clamp((v - min) / (max - min))
}

// Words a banner couldn't post in chat (its say() was off or held back) are drawn by Evani, never by
// the banner's own code, in a strip of their own: a banner's layers fill its whole picture, so while
// the words show the banner is drawn a little smaller (drawBanner's f.reserve) and the strip is the
// room that leaves, above a bottom-docked banner and below a top-docked one. Nothing is covered.
// noticeStrip: that strip's height in frame pixels (0 when there are no words).
export function noticeStrip(height, on = true) {
  return on ? Math.round(clamp(height * 0.2, 18, 64)) : 0
}

// The pill, in the strip beside the banner's placement p (drawBanner's answer), right-aligned to the
// banner, in frame pixels. strip: noticeStrip's answer; if it is 0 or doesn't fit, nothing is drawn.
export function drawNotice(ctx, text, p, strip) {
  const words = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!words || !p || !(strip >= 12)) return
  const h = Math.round(strip * 0.84)
  const gap = Math.round((strip - h) / 2)
  const above = p.y >= strip - 0.5
  const y = (above ? p.y - strip : p.y + p.h) + gap
  const size = Math.round(h * 0.56)
  ctx.save()
  ctx.font = `600 ${size}px ${FONTS.body}`
  const room = p.w * 0.6
  let shown = words
  while (shown.length > 4 && ctx.measureText(shown).width > room - h) shown = `${shown.slice(0, -2).trimEnd()}…`
  const w = Math.min(room, ctx.measureText(shown).width + h)
  const x = p.x + p.w - w - gap
  ctx.globalAlpha = 0.92
  ctx.beginPath()
  roundRectPath(ctx, x, y, w, h, h / 2)
  ctx.fillStyle = '#111111'
  ctx.fill()
  ctx.globalAlpha = 1
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'middle'
  ctx.fillText(shown, x + h / 2, y + h / 2 + 1)
  ctx.restore()
}

// The size a layer takes up (for its move's middle: scale and turn go round it).
function centreOf(l) {
  if (l.type === 'logo') return [(l.x || 0) + (l.h || 80) * 1.6, (l.y || 0) + (l.h || 80) / 2]
  return [(l.x || 0) + (l.w || 0) / 2, (l.y || 0) + (l.h || 0) / 2]
}

function drawLayer(ctx, l, f, model, scale, alpha) {
  if (l.visible === false) return
  const m = motionAt(l.animate, f.t, f.outT ?? null)
  const a = alpha * clamp(typeof l.opacity === 'number' ? l.opacity : 1) * clamp(m.opacity)
  if (a <= 0.001) return
  ctx.save()
  ctx.globalAlpha = a
  const [cx, cy] = centreOf(l)
  ctx.translate(m.dx, m.dy)
  const rot = (l.rotate || 0) + m.rotate
  if (rot || m.scale !== 1) {
    ctx.translate(cx, cy)
    if (rot) ctx.rotate((rot * Math.PI) / 180)
    if (m.scale !== 1) ctx.scale(m.scale, m.scale)
    ctx.translate(-cx, -cy)
  }
  if (m.reveal !== null) {
    ctx.beginPath()
    if (l.type === 'group') ctx.rect(l.x || 0, (l.y || 0) - 4000, (l.w || model.template.canvas.width) * m.reveal, 8000)
    else ctx.rect((l.x || 0) - 2, (l.y || 0) - 2000, ((l.w || 0) + 4) * m.reveal, 4000 + (l.h || 0))
    ctx.clip()
  }
  // A meter (a vote bar, a timer, a goal): only its share of the shape's width is drawn.
  if (l.type === 'shape' && l.meter) {
    const share = meterShare(l.meter, model)
    if (share <= 0) {
      ctx.restore()
      return
    }
    if (share < 1) {
      ctx.beginPath()
      ctx.rect((l.x || 0) - 64, (l.y || 0) - 64, 64 + (l.w || 0) * share, (l.h || 0) + 128)
      ctx.clip()
    }
  }
  if (l.type === 'shape') drawShape(ctx, l, model.options, scale)
  else if (l.type === 'text') drawText(ctx, l, f, model.options, scale, m.typed)
  else if (l.type === 'image') drawImage(ctx, l, model.images)
  else if (l.type === 'logo') drawLogo(ctx, l, model.options)
  else if (l.type === 'group') {
    ctx.translate(l.x || 0, l.y || 0)
    if (l.clip && l.w > 0 && l.h > 0) {
      ctx.beginPath()
      ctx.rect(0, 0, l.w, l.h)
      ctx.clip()
    }
    for (const k of l.layers || []) drawLayer(ctx, k, f, model, scale, 1)
  }
  ctx.restore()
}

// Where the template's canvas goes in a width x height frame: as big as fits, against the docked
// edge (the middle when free).
export function placement(canvas, width, height, dock, reserve = 0) {
  const full = height
  height = Math.max(1, height - reserve) // a strip kept free (a notice's), above unless docked at the top
  const s = Math.min(width / canvas.width, height / canvas.height)
  const w = canvas.width * s
  const h = canvas.height * s
  let x = (width - w) / 2
  let y = (height - h) / 2
  if (dock === 'bottom') y = height - h
  else if (dock === 'top') y = 0
  else if (dock === 'left') x = 0
  else if (dock === 'right') x = width - w
  if (reserve && dock !== 'top') y += full - height
  return { x, y, scale: s, w, h }
}

// One frame. model: { template, options (resolved option values), images (asset name -> a
// loaded picture) }. f: { t, texts (binding name -> its words), width, height, dock, outT,
// alpha, clear, reserve (a strip of this many pixels kept free, see noticeStrip) }. The canvas is cleared to transparent first unless f.clear is false.
export function drawBanner(ctx, model, f) {
  const tpl = model.template
  if (f.clear !== false) ctx.clearRect(0, 0, f.width, f.height)
  const p = placement(tpl.canvas, f.width, f.height, f.dock || tpl.canvas.dock || 'free', f.reserve || 0)
  ctx.save()
  ctx.translate(p.x, p.y)
  ctx.scale(p.scale, p.scale)
  ctx.beginPath()
  ctx.rect(0, 0, tpl.canvas.width, tpl.canvas.height)
  ctx.clip()
  for (const l of tpl.layers || []) drawLayer(ctx, l, f, model, p.scale, clamp(typeof f.alpha === 'number' ? f.alpha : 1))
  ctx.restore()
  return p
}

// Text layers that don't fit their width at this moment (for the template check's report).
export function measureOverflows(ctx, model, f) {
  const out = []
  const walk = (layers, path) =>
    (layers || []).forEach((l, i) => {
      const p = `${path}[${i}]`
      if (l.type === 'text') {
        let text = fillText(l.text, f.texts, model.options)
        if (l.uppercase) text = text.toUpperCase()
        const lay = layoutText(ctx, l, text)
        if (lay.overflow || (l.fit === 'shrink' && lay.size < (l.size || 32) * 0.6)) out.push({ path: p, id: l.id || null, text, width: Math.round(lay.width), room: l.w, size: Math.round(lay.size), wanted: l.size || 32 })
      } else if (l.type === 'group') walk(l.layers, `${p}.layers`)
    })
  walk(model.template.layers, 'layers')
  return out
}
