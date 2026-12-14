// Frame-exact motion-graphics engine for the Evani.app videos.
// Nothing animates by itself: window.seek(t) sets every element for time t (seconds),
// so the renderer can capture any frame in any order and always get the same picture.
// Look: the evani.app "Sticker Shop" style (platform/site/style.css): cream dotted paper,
// chunky ink outlines, hard shadows, Arial Black, pink / blue / lime / orange / violet / yellow.

export const W = 1920, H = 1080
export const C = {
  pink: '#ff4fa3', blue: '#2f6bff', lime: '#b6f23a', orange: '#ff7a1a', violet: '#8a4dff', yellow: '#ffd43b', sky: '#9fc0ff',
  cream: '#fff4d6', paper: '#ffffff', ink: '#111111', night: '#17112a', night2: '#2a2145', nightInk: '#fbf3e0', shade: '#05030c'
}
export const DISPLAY = '"Arial Black", "Segoe UI Black", "Helvetica Neue", Impact, sans-serif'
export const BODY = '"Segoe UI", system-ui, sans-serif'

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))
export const lerp = (a, b, k) => a + (b - a) * k
export const prog = (t, a, b) => clamp((t - a) / (b - a))
export const ease = {
  out3: (x) => 1 - Math.pow(1 - x, 3),
  out5: (x) => 1 - Math.pow(1 - x, 5),
  in3: (x) => x * x * x,
  inOut3: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  inOut5: (x) => (x < 0.5 ? 16 * Math.pow(x, 5) : 1 - Math.pow(-2 * x + 2, 5) / 2)
}
// Damped spring like the site's Motion springs (stiffness, damping, mass 1). 0 -> 1 with overshoot.
export function spring(t, k = 300, c = 14) {
  if (t <= 0) return 0
  const w = Math.sqrt(k), z = c / (2 * w)
  if (z >= 1) return 1 - Math.exp(-w * t) * (1 + w * t)
  const wd = w * Math.sqrt(1 - z * z)
  return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t))
}

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'style') Object.assign(el.style, v)
    else if (k === 'class') el.className = v
    else if (k === 'html') el.innerHTML = v
    else if (k === 'text') el.textContent = v
    else el.setAttribute(k, v)
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)))
  return el
}
export const at = (el, x, y, extra = {}) => { Object.assign(el.style, { position: 'absolute', left: x + 'px', top: y + 'px', ...extra }); return el }
// transform helper: x/y offset, scale, rotation (deg), opacity
export function tf(el, { x = 0, y = 0, s = 1, sx, sy, r = 0, o = 1 } = {}) {
  const scale = sx != null || sy != null ? `scale(${sx ?? s}, ${sy ?? s})` : `scale(${s})`
  el.style.transform = `translate(${x}px, ${y}px) rotate(${r}deg) ${scale}`
  el.style.opacity = String(clamp(o))
  el.style.visibility = o <= 0.001 ? 'hidden' : 'visible'
}
// Pop in with a spring at time a (scene-local), optional exit at b.
export function pop(el, lt, a, { from = 0.3, rot = 0, y = 40, k = 380, c = 15, out = null, base = {} } = {}) {
  const s = spring(lt - a, k, c)
  let o = clamp((lt - a) / 0.12)
  let exitY = 0
  if (out != null) { const e = ease.in3(prog(lt, out, out + 0.35)); o *= 1 - e; exitY = -60 * e }
  tf(el, { x: base.x || 0, y: (1 - s) * y + exitY + (base.y || 0), s: (from + (1 - from) * s) * (base.s || 1), r: rot * (1 - s) + (base.r || 0), o })
  return s
}

// ---------- assets ----------
export const IMG = {}
export function loadImages(map) {
  return Promise.all(Object.entries(map).map(([key, src]) => new Promise((ok, fail) => {
    const im = new Image()
    im.onload = () => { IMG[key] = { src, w: im.naturalWidth, h: im.naturalHeight, im }; im.decode().then(ok, ok) }
    im.onerror = () => fail(new Error('Missing picture ' + src))
    im.src = src
  })))
}

// A screen shown as a sticker card: white tile, ink outline, hard shadow, showing `crop` [x,y,w,h] of the picture at width w.
export function card(parent, key, crop, w, { dark = false, radius = 22, border = 5, shadow = 12, bg = '#fff' } = {}) {
  const info = IMG[key]
  const [cx, cy, cw, ch] = crop || [0, 0, info.w, info.h]
  const sc = w / cw, hgt = Math.round(ch * sc)
  const ink = dark ? C.nightInk : C.ink
  const el = h('div', { class: 'card', style: {
    width: w + 'px', height: hgt + 'px', borderRadius: radius + 'px', border: `${border}px solid ${ink}`, background: bg,
    boxShadow: `${shadow}px ${shadow}px 0 ${dark ? C.shade : C.ink}`, overflow: 'hidden', position: 'absolute', boxSizing: 'content-box'
  } })
  const im = h('img', { src: info.src, style: { position: 'absolute', width: info.w * sc + 'px', height: info.h * sc + 'px', left: -cx * sc + 'px', top: -cy * sc + 'px', transformOrigin: '50% 50%' } })
  el.append(im)
  el.img = im
  el.hgt = hgt
  parent.append(el)
  return el
}
// slow push-in on a card's picture
export function kenBurns(el, lt, dur, { from = 1, to = 1.08, dx = 0, dy = 0 } = {}) {
  const k = clamp(lt / dur)
  el.img.style.transform = `translate(${dx * k}px, ${dy * k}px) scale(${lerp(from, to, k)})`
}

// Pill / chip, like the site's chunky buttons and the app's model chips
export function pill(parent, text, { bg = C.yellow, color = C.ink, size = 30, border = 4, pad = '10px 24px', radius = 999, shadow = 5, dark = false, font = DISPLAY } = {}) {
  const el = h('div', { style: {
    position: 'absolute', display: 'inline-flex', alignItems: 'center', gap: '12px', whiteSpace: 'nowrap', padding: pad, borderRadius: radius + 'px',
    background: bg, color, font: `${size}px/1.1 ${font}`, letterSpacing: '-0.01em',
    border: `${border}px solid ${dark ? C.nightInk : C.ink}`, boxShadow: shadow ? `${shadow}px ${shadow}px 0 ${dark ? C.shade : C.ink}` : 'none'
  } })
  el.innerHTML = text
  parent.append(el)
  return el
}

// Kinetic headline: words spring up one by one. Parts: 'plain words' or {t:'words', mark:'#ffd43b'} or {t, color}
export function headline(parent, lines, { x = 110, y = 90, size = 92, color = C.ink, dark = false, align = 'left', width = null, gap = 0.065 } = {}) {
  const box = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px', font: `${size}px/1.02 ${DISPLAY}`, letterSpacing: '-0.035em', color: dark ? C.nightInk : color, textAlign: align, width: width ? width + 'px' : 'auto' } })
  const words = []
  for (const line of lines) {
    const row = h('div', { style: { whiteSpace: 'nowrap', margin: '0 0 0.08em' } })
    for (const part of [].concat(line)) {
      const p = typeof part === 'string' ? { t: part } : part
      const ws = p.t.split(' ').filter(Boolean)
      if (p.mark) {
        const m = h('span', { style: { display: 'inline-block', background: p.mark, color: p.markText || C.ink, border: `5px solid ${C.ink}`, borderRadius: '18px', padding: '0 0.16em 0.04em', margin: '0 0.12em 0 0', boxShadow: `6px 6px 0 ${dark ? C.shade : C.ink}` } }, ws.join(' '))
        row.append(m); words.push(m)
      } else for (const w of ws) {
        const sp = h('span', { style: { display: 'inline-block', marginRight: '0.24em', color: p.color || 'inherit', ...(p.stroke ? { WebkitTextStroke: `4px ${C.ink}`, paintOrder: 'stroke fill', textShadow: `6px 6px 0 ${C.ink}` } : {}) } }, w)
        row.append(sp); words.push(sp)
      }
    }
    box.append(row)
  }
  parent.append(box)
  box.words = words
  box.update = (lt, a = 0.15, out = null) => {
    words.forEach((w, i) => {
      const s = spring(lt - a - i * gap, 260, 15)
      let o = clamp((lt - a - i * gap) / 0.1)
      let dy = 0
      if (out != null) { const e = ease.in3(prog(lt, out + i * 0.03, out + 0.3 + i * 0.03)); o *= 1 - e; dy = -50 * e }
      tf(w, { y: (1 - s) * 90 + dy, r: (1 - s) * 7, o })
    })
  }
  return box
}

// Typed text with a caret
export function typed(el, text, lt, a, cps = 28, caret = true) {
  const n = clamp(Math.floor((lt - a) * cps), 0, text.length)
  const showCaret = caret && lt >= a - 0.4 && (n < text.length || Math.floor(lt * 2.2) % 2 === 0)
  el.innerHTML = escapeHtml(text.slice(0, n)) + (showCaret ? `<span style="display:inline-block;width:3px;height:1em;background:${C.pink};vertical-align:-0.12em;margin-left:2px"></span>` : '')
  return n >= text.length
}
const escapeHtml = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])

// The "Evani" wordmark: E pink, v blue, a lime, n orange, i violet (the home page letters)
export function wordmark(parent, { size = 300, x = 0, y = 0, dark = false } = {}) {
  const box = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px', font: `${size}px/0.86 ${DISPLAY}`, letterSpacing: '-0.06em', display: 'flex' } })
  const letters = [['E', C.pink], ['v', C.blue], ['a', C.lime], ['n', C.orange], ['i', C.violet]].map(([ch, col]) => {
    const l = h('span', { style: { display: 'inline-block', color: col, WebkitTextStroke: `${Math.round(size / 60)}px ${dark ? C.nightInk : C.ink}`, paintOrder: 'stroke fill', textShadow: `${Math.round(size / 32)}px ${Math.round(size / 32)}px 0 ${dark ? C.shade : C.ink}` } }, ch)
    box.append(l)
    return l
  })
  parent.append(box)
  box.letters = letters
  box.update = (lt, a = 0) => letters.forEach((l, i) => {
    const s = spring(lt - a - i * 0.07, 300, 13)
    const rot = [-6, 4, -3, 5, -4][i]
    tf(l, { y: (1 - s) * -700, r: rot * s + (1 - s) * (i % 2 ? 30 : -30), o: clamp((lt - a - i * 0.07) / 0.08) })
  })
  return box
}

// Paper backgrounds
export function paper(root, dark = false, color = null) {
  root.style.background = `${color || (dark ? C.night : C.cream)} radial-gradient(${dark ? 'rgba(251,243,224,0.10)' : 'rgba(17,17,17,0.12)'} 2px, transparent 2.4px) 0 0 / 30px 30px`
}
export function blob(parent, size, color, x, y, dark = false) {
  const b = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px', width: size + 'px', height: size + 'px', borderRadius: '50%', background: color, border: `5px solid ${dark ? C.nightInk : C.ink}` } })
  parent.append(b)
  return b
}
// gentle float for decorative blobs
export function drift(el, lt, a, i = 0, amp = 14) {
  const s = spring(lt - a, 300, 11)
  tf(el, { x: Math.sin(lt * 0.9 + i) * amp, y: Math.cos(lt * 0.7 + i * 2) * amp, s: s, o: clamp((lt - a) / 0.1) })
}

// Round sticker like the site's "FREE TO BROWSE!" badge
export function badge(parent, html, { size = 200, bg = C.lime, color = C.ink, font = 30, dark = false } = {}) {
  const el = h('div', { style: { position: 'absolute', width: size + 'px', height: size + 'px', borderRadius: '50%', background: bg, color, display: 'grid', placeItems: 'center', textAlign: 'center', font: `${font}px/1 ${DISPLAY}`, border: `5px solid ${dark ? C.nightInk : C.ink}`, boxShadow: `8px 8px 0 ${dark ? C.shade : C.ink}` } })
  el.innerHTML = html
  parent.append(el)
  return el
}

// Phone frame around a picture
export function phone(parent, key, crop, w, { dark = false } = {}) {
  const frame = h('div', { style: { position: 'absolute', padding: '14px', background: C.ink, borderRadius: '54px', border: `5px solid ${dark ? C.nightInk : C.ink}`, boxShadow: `14px 14px 0 ${dark ? C.shade : 'rgba(17,17,17,0.9)'}` } })
  parent.append(frame)
  const c = card(frame, key, crop, w, { radius: 40, border: 0, shadow: 0 })
  c.style.position = 'relative'
  const notch = h('div', { style: { position: 'absolute', left: '50%', top: '26px', width: '110px', height: '30px', marginLeft: '-55px', background: C.ink, borderRadius: '20px' } })
  frame.append(notch)
  frame.screen = c
  return frame
}

// ---------- storytelling pieces (app windows, code being typed, a cursor, captions) ----------
// All of them follow lt (scene-local seconds) like everything else: call their update from the
// scene's update, never from a timer.

// Wipe an element in from one side at time a (clip-path), optional wipe out at `out`.
export function reveal(el, lt, a, { dur = 0.6, dir = 'left', out = null } = {}) {
  let k = ease.out3(prog(lt, a, a + dur))
  if (out != null) k *= 1 - ease.in3(prog(lt, out, out + dur * 0.7))
  const hide = (1 - k) * 100
  const inset = { left: `0 ${hide}% 0 0`, right: `0 0 0 ${hide}%`, up: `${hide}% 0 0 0`, down: `0 0 ${hide}% 0` }[dir] || `0 ${hide}% 0 0`
  el.style.clipPath = `inset(${inset})`
  el.style.visibility = k <= 0.001 ? 'hidden' : 'visible'
  return k
}

// An app or browser window mock-up: title bar with three dots and a title (or an address), and a
// .body to fill with the screen you rebuild (DOM, pictures through card()). Returns the frame.
export function appWindow(parent, { x = 260, y = 140, width = 1400, height = 800, title = '', url = null, dark = false, bg = null, radius = 22 } = {}) {
  const ink = dark ? C.nightInk : C.ink
  const frame = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px', borderRadius: radius + 'px', border: `5px solid ${ink}`, background: bg || (dark ? C.night2 : C.paper), boxShadow: `12px 12px 0 ${dark ? C.shade : C.ink}`, overflow: 'hidden', boxSizing: 'border-box' } })
  const bar = h('div', { style: { height: '58px', display: 'flex', alignItems: 'center', gap: '12px', padding: '0 20px', borderBottom: `4px solid ${ink}`, background: dark ? C.night : C.cream, boxSizing: 'border-box' } })
  for (const col of [C.pink, C.yellow, C.lime]) bar.append(h('span', { style: { width: '18px', height: '18px', borderRadius: '50%', background: col, border: `3px solid ${ink}`, flex: 'none' } }))
  const label = url != null
    ? h('div', { style: { flex: '1', margin: '0 12px', padding: '6px 16px', borderRadius: '999px', border: `3px solid ${ink}`, background: dark ? C.night2 : C.paper, color: ink, font: `22px/1.2 ${BODY}`, whiteSpace: 'nowrap', overflow: 'hidden' } }, url)
    : h('div', { style: { flex: '1', textAlign: 'center', color: ink, font: `24px/1.2 ${DISPLAY}`, letterSpacing: '-0.01em', whiteSpace: 'nowrap', overflow: 'hidden', marginRight: '78px' } }, title)
  bar.append(label)
  const body = h('div', { style: { position: 'absolute', left: '0', right: '0', top: '58px', bottom: '0', overflow: 'hidden' } })
  frame.append(bar, body)
  parent.append(frame)
  frame.bar = bar
  frame.label = label
  frame.body = body
  return frame
}

const CODE_WORDS = /^(import|export|from|const|let|var|function|return|if|else|for|while|await|async|new|class|extends|true|false|null|undefined|def|fn|pub|use|struct|impl|match)$/
// Split one line of code into coloured pieces: comments, strings, numbers, keywords, the rest.
function codeTokens(line) {
  const out = []
  const re = /(\/\/.*$|#.*$)|('(?:[^'\\]|\\.)*'?|"(?:[^"\\]|\\.)*"?|`(?:[^`\\]|\\.)*`?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|(\s+)|(.)/g
  let m
  while ((m = re.exec(line))) {
    const color = m[1] ? '#8f86a8' : m[2] ? C.lime : m[3] ? C.orange : m[4] && CODE_WORDS.test(m[4]) ? C.pink : m[4] && line[re.lastIndex] === '(' ? C.sky : C.nightInk
    out.push({ text: m[0], color })
  }
  return out
}

// An editor window whose lines type in, one after another, from time a at cps characters a second.
// box.code is the list of lines (change it to show an edit); box.update(lt, a, cps) draws them, with
// a caret where the typing is; box.mark(i) highlights line i (or -1 for none). Returns the frame.
export function codeWindow(parent, lines, { x = 260, y = 140, width = 1400, height = 800, title = 'scene.js', size = 30 } = {}) {
  const frame = appWindow(parent, { x, y, width, height, title, dark: true })
  const pre = h('div', { style: { position: 'absolute', inset: '0', padding: '26px 30px', font: `${size}px/1.5 "Cascadia Code", Consolas, "Courier New", monospace`, color: C.nightInk, whiteSpace: 'pre' } })
  frame.body.append(pre)
  frame.code = [...lines]
  let marked = -1
  frame.mark = (i) => { marked = i }
  frame.update = (lt, a = 0, cps = 40) => {
    let left = Math.max(0, Math.floor((lt - a) * cps))
    const caretOn = Math.floor(lt * 2.2) % 2 === 0
    const counts = frame.code.map((line) => { const n = Math.min(left, line.length); left -= n; return n })
    // the caret sits on the first line still typing, or at the end of the last one when all are in
    let caretLine = counts.findIndex((n, i) => n < frame.code[i].length)
    if (caretLine < 0) caretLine = frame.code.length - 1
    let html = ''
    frame.code.forEach((line, i) => {
      const n = counts[i]
      const typing = i === caretLine && lt >= a
      let row = '<span style="display:inline-block;width:2.2em;color:#6b6285">' + (i + 1) + '</span>'
      let shown = 0
      for (const tk of codeTokens(line)) {
        if (shown >= n) break
        const part = tk.text.slice(0, n - shown)
        shown += part.length
        row += `<span style="color:${tk.color}">${escapeHtml(part)}</span>`
      }
      if (typing) {
        if (caretOn || n < line.length) row += `<span style="display:inline-block;width:3px;height:1.1em;background:${C.pink};vertical-align:-0.2em"></span>`
      }
      const bg = i === marked ? 'background:rgba(255,212,59,0.18);box-shadow:inset 6px 0 0 ' + C.yellow + ';' : ''
      html += `<div style="${bg}min-height:1.5em">${n > 0 || typing ? row : ''}</div>`
    })
    pre.innerHTML = html
  }
  return frame
}

// A mouse pointer that follows a path of keyframes [{ t, x, y, click }] (scene-local seconds, stage
// pixels), easing between them; a click shows a press and a ring. Returns the pointer element.
export function cursor(parent, { size = 54, color = C.paper } = {}) {
  const el = h('div', { style: { position: 'absolute', left: '0', top: '0', width: size + 'px', height: size + 'px', zIndex: 40, pointerEvents: 'none' } })
  el.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="overflow:visible"><path d="M3 2 L3 19 L8 14.5 L11.5 22 L14.5 20.6 L11 13.4 L18 13.4 Z" fill="${color}" stroke="${C.ink}" stroke-width="1.8" stroke-linejoin="round"/></svg>`
  const ring = h('div', { style: { position: 'absolute', left: '-26px', top: '-26px', width: '52px', height: '52px', borderRadius: '50%', border: `5px solid ${C.pink}`, opacity: '0' } })
  el.prepend(ring)
  parent.append(el)
  el.update = (lt, path) => {
    if (!path || !path.length) return
    let x = path[0].x, y = path[0].y
    for (let i = 0; i < path.length; i++) {
      const p = path[i], q = path[i + 1]
      if (lt >= p.t) { x = p.x; y = p.y }
      if (q && lt > p.t && lt < q.t) { const k = ease.inOut3(prog(lt, p.t, q.t)); x = lerp(p.x, q.x, k); y = lerp(p.y, q.y, k) }
    }
    const last = path.filter((p) => p.click && lt >= p.t).pop()
    const since = last ? lt - last.t : 9
    const press = since < 0.18 ? 0.86 : 1
    el.style.transform = `translate(${x}px, ${y}px) scale(${press})`
    el.style.opacity = String(clamp((lt - path[0].t + 0.2) / 0.2))
    ring.style.opacity = since < 0.45 ? String(1 - since / 0.45) : '0'
    ring.style.transform = `scale(${0.4 + since * 2.4})`
  }
  return el
}

// A caption bar (a name and a line under it) that springs in at a and slides out at `out`.
export function lowerThird(parent, title, sub = '', { x = 110, y = 860, color = C.yellow, dark = false } = {}) {
  const ink = dark ? C.nightInk : C.ink
  const box = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px' } })
  const top = h('div', { style: { display: 'inline-block', padding: '10px 26px', background: color, color: C.ink, font: `46px/1.1 ${DISPLAY}`, letterSpacing: '-0.02em', border: `5px solid ${ink}`, borderRadius: '16px', boxShadow: `7px 7px 0 ${dark ? C.shade : C.ink}` } }, title)
  box.append(top)
  let bottom = null
  if (sub) {
    bottom = h('div', { style: { display: 'table', marginTop: '10px', marginLeft: '26px', padding: '6px 20px', background: dark ? C.night2 : C.paper, color: ink, font: `28px/1.2 ${BODY}`, border: `4px solid ${ink}`, borderRadius: '12px' } }, sub)
    box.append(bottom)
  }
  parent.append(box)
  box.update = (lt, a = 0, out = null) => {
    const parts = [top, bottom].filter(Boolean)
    parts.forEach((p, i) => {
      const s = spring(lt - a - i * 0.12, 320, 18)
      let o = clamp((lt - a - i * 0.12) / 0.1)
      let dx = (1 - s) * -520
      if (out != null) { const e = ease.in3(prog(lt, out + i * 0.05, out + 0.35 + i * 0.05)); o *= 1 - e; dx -= 600 * e }
      tf(p, { x: dx, o })
    })
  }
  return box
}

// ---------- the stage ----------
export function makeStage({ scenes, duration, build }) {
  const stage = h('div', { id: 'stage', style: { position: 'relative', width: W + 'px', height: H + 'px', overflow: 'hidden', background: C.cream } })
  document.body.append(stage)
  const roots = scenes.map((s) => {
    const root = h('div', { class: 'scene', 'data-id': s.id, style: { position: 'absolute', inset: '0', overflow: 'hidden', display: 'none' } })
    stage.append(root)
    return root
  })
  // the sticker wipe that hides every cut
  const wipe = h('div', { style: { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: 50 } })
  stage.append(wipe)
  const palettes = [[C.pink, C.yellow, C.blue], [C.blue, C.lime, C.pink], [C.yellow, C.violet, C.orange], [C.lime, C.pink, C.blue], [C.violet, C.yellow, C.lime], [C.orange, C.blue, C.yellow]]
  const bars = [0, 1, 2].map((i) => {
    const b = h('div', { style: { position: 'absolute', top: '-200px', height: H + 400 + 'px', border: `6px solid ${C.ink}`, transform: 'skewX(-14deg)' } })
    wipe.append(b)
    return b
  })
  const cuts = scenes.map((s) => s.start).filter((t) => t > 0)
  // Evani.Motion's stage reads this to warn when it isn't motion.json's duration.
  if (typeof duration === 'number' && Number.isFinite(duration)) window.motionSceneDuration = duration
  const updates = build(roots, scenes)
  const WIPE = 0.36
  window.seek = async (t) => {
    scenes.forEach((s, i) => {
      const on = t >= s.start && (t < s.end || (i === scenes.length - 1 && t <= duration + 1))
      roots[i].style.display = on ? 'block' : 'none'
      if (on && updates[i]) updates[i](t - s.start, s.end - s.start, t)
    })
    // wipe
    const c = cuts.find((c) => Math.abs(t - c) <= WIPE)
    if (c == null) { wipe.style.display = 'none' } else {
      wipe.style.display = 'block'
      const pal = palettes[cuts.indexOf(c) % palettes.length]
      const k = ease.inOut3(prog(t, c - WIPE, c + WIPE))
      // main panel covers the screen exactly at the cut
      const panelW = 2700
      const x = lerp(-panelW - 520, W + 520, k)
      bars.forEach((b, i) => {
        const widths = [panelW, 150, 110]
        const offs = [0, panelW + 40, panelW + 230]
        b.style.width = widths[i] + 'px'
        b.style.left = x + offs[i] - (i ? 0 : 0) + 'px'
        b.style.background = pal[i]
      })
    }
    await new Promise((r) => requestAnimationFrame(() => r()))
  }
  window.__duration = duration
  return stage
}
