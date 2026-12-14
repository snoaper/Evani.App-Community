// Evani.Live's zoom on the mouse, without Electron (liveStream.ts runs it while live; tests/liveZoom.test.mjs
// and scripts/live-mixer-check.mjs check it). Design: docs/live-audio-mixer-zoom.md.
//
//   - the shortcut: the stream helper (liveHelperCore.ts) reports Ctrl going down and up, and an
//     anonymous "another key or mouse button went down"; createZoomKeys turns those into toggles:
//     a tap of Ctrl on its own (default), a double tap, or a tap of the right Ctrl only;
//   - where: the cursor's place on the shared screen or window (0-1 across and down) is put on the
//     stream picture (the screen's place in the layout, letterboxing included), and the zoomed part
//     is centred on it, kept inside the screen's picture;
//   - how: `crop@zoom` + `scale@zoom` on the screen's picture in the stream's ffmpeg (viewers only;
//     the owner's own screen never changes). Zoom in is x, y, then w (the height follows the width,
//     so it never stretches); following the mouse is x or y gliding from the old place to the new one
//     in stream time; zoom out is w = the whole width.

import type { ZoomKey } from '../shared/liveMixer'

export const ZOOM_CROP = 'crop@zoom'
export const ZOOM_SCALE = 'scale@zoom'

// The chain on the screen's picture: idle, the whole picture and nothing to scale.
export const zoomChain = (width: number, height: number): string => `${ZOOM_CROP}=w=iw:h=ow*ih/iw:x=0:y=0,${ZOOM_SCALE}=w=${even(width)}:h=${even(height)}:eval=frame`

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)

// ---- The shortcut ----

// From the helper: L/l the left Ctrl down/up, R/r the right one, o another key or mouse button down.
export type ZoomKeyKind = 'L' | 'l' | 'R' | 'r' | 'o'
export interface ZoomKeyEvent {
  t: number // ms (the helper's clock)
  k: ZoomKeyKind
}

export const TAP_MAX_MS = 500 // a tap: Ctrl down and up within this, nothing else pressed
export const DOUBLE_GAP_MS = 400 // a double tap: the second press this soon after the first release

export interface ZoomKeys {
  feed(e: ZoomKeyEvent): boolean // true: toggle the zoom
  reset(): void
}

export function createZoomKeys(mode: ZoomKey): ZoomKeys {
  const down = { L: false, R: false }
  let since: number | null = null // when the current press began (no Ctrl was down before it)
  let spoiled = false // another key, the other Ctrl or a long hold: not a tap
  let lastTapUp: number | null = null // the first tap of a double tap, released at
  const reset = () => {
    down.L = down.R = false
    since = null
    spoiled = false
    lastTapUp = null
  }
  // the right-Ctrl-only shortcut treats the left Ctrl as any other key
  const kindOf = (k: ZoomKeyKind): ZoomKeyKind => (mode === 'right' && (k === 'L' || k === 'l') ? (k === 'L' ? 'o' : 'l') : k)
  return {
    reset,
    feed(e: ZoomKeyEvent): boolean {
      if (mode === 'off') return false
      const k = kindOf(e.k)
      if (mode === 'right' && k === 'l') return false // the left Ctrl going up: nothing
      if (k === 'o') {
        if (since !== null) spoiled = true
        lastTapUp = null // a key between two taps breaks a double tap
        return false
      }
      const side = k === 'L' || k === 'l' ? 'L' : 'R'
      if (k === 'L' || k === 'R') {
        if (down[side]) return false // a repeat
        if (down.L || down.R) spoiled = true // both Ctrls
        else {
          since = e.t
          spoiled = false
        }
        down[side] = true
        return false
      }
      // a Ctrl going up
      if (!down[side]) return false
      down[side] = false
      if (down.L || down.R || since === null) return false
      const start = since
      since = null
      const tap = !spoiled && e.t - start <= TAP_MAX_MS
      spoiled = false
      if (!tap) {
        lastTapUp = null
        return false
      }
      if (mode !== 'double') return true
      if (lastTapUp !== null && start - lastTapUp <= DOUBLE_GAP_MS) {
        lastTapUp = null
        return true
      }
      lastTapUp = e.t
      return false
    }
  }
}

// Helper events as the helper writes them: "L:123,l:250,o:300".
export function parseZoomEvents(raw: unknown): ZoomKeyEvent[] {
  const out: ZoomKeyEvent[] = []
  for (const part of String(raw ?? '').split(',')) {
    const m = /^([LlRro]):(\d{1,12})$/.exec(part.trim())
    if (m) out.push({ k: m[1] as ZoomKeyKind, t: Number(m[2]) })
  }
  return out.slice(0, 256)
}

// ---- Where ----

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface ZoomPlace {
  width: number // the stream picture
  height: number
  rect: Rect // where the shared screen's picture sits on it (the whole picture without a layout)
  aspect: number // the shared screen's or window's shape (w / h), fitted inside rect and centred
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

// The shared picture inside its rect (letterboxed, centred).
export function contentRect(p: ZoomPlace): Rect {
  const a = p.aspect > 0 && Number.isFinite(p.aspect) ? p.aspect : p.rect.w / p.rect.h
  const w = Math.min(p.rect.w, p.rect.h * a)
  const h = w / a
  return { x: p.rect.x + (p.rect.w - w) / 2, y: p.rect.y + (p.rect.h - h) / 2, w, h }
}

// The cursor (u, v: 0-1 across and down the shared screen or window) on the stream picture.
export function canvasPoint(p: ZoomPlace, u: number, v: number): { x: number; y: number } {
  const c = contentRect(p)
  return { x: c.x + clamp(u, 0, 1) * c.w, y: c.y + clamp(v, 0, 1) * c.h }
}

// The zoomed part's size at `level` exactly as ffmpeg's crop makes it (even numbers; h from w).
export function zoomSize(width: number, height: number, level: number): { w: number; h: number } {
  const w = even(Math.floor(even(width) / Math.max(1, level)))
  const h = even(Math.floor((w * even(height)) / even(width)))
  return { w, h }
}

// The zoomed part's top-left for the cursor at `pt`: centred on it, inside the shared picture when it
// fits there (else inside the stream picture), on even pixels as crop uses them.
export function zoomTopLeft(p: ZoomPlace, level: number, pt: { x: number; y: number }): { x: number; y: number } {
  const { w, h } = zoomSize(p.width, p.height, level)
  const c = contentRect(p)
  const inside = w <= c.w && h <= c.h
  const b = inside ? c : { x: 0, y: 0, w: p.width, h: p.height }
  const x = clamp(pt.x - w / 2, b.x, b.x + b.w - w)
  const y = clamp(pt.y - h / 2, b.y, b.y + b.h - h)
  const down2 = (n: number) => Math.floor(n / 2) * 2
  return { x: down2(clamp(x, 0, p.width - w)), y: down2(clamp(y, 0, p.height - h)) }
}

// ---- Following the mouse: a glide in stream time ----
//
// ffmpeg takes one command line every 0.1 s, and every crop command re-reads all its expressions, so a
// place is sent as a glide that depends only on the stream's time `t`: from `from` at t0 to `to` at
// t0 + d. Whatever else is sent meanwhile, the picture moves smoothly.

export interface Glide {
  from: number
  to: number
  t0: number // stream seconds
  d: number // seconds
}

export const still = (at: number): Glide => ({ from: at, to: at, t0: 0, d: 0 })

export function glideAt(g: Glide, t: number): number {
  if (g.d <= 0 || t >= g.t0 + g.d) return g.to
  if (t <= g.t0) return g.from
  return g.from + ((g.to - g.from) * (t - g.t0)) / g.d
}

const n3 = (n: number) => String(Math.round(n * 1000) / 1000)

export function glideExpr(g: Glide): string {
  if (g.d <= 0 || g.from === g.to) return String(Math.round(g.to))
  const a = Math.round(g.from)
  const b = Math.round(g.to)
  const t1 = g.t0 + g.d
  return `if(isnan(t),${a},if(lt(t,${n3(g.t0)}),${a},if(gt(t,${n3(t1)}),${b},${a}+${b - a}*(t-${n3(g.t0)})/${n3(g.d)})))`
}

export const GLIDE_LEAD_S = 0.15 // a command is read within 0.1 s: start the glide just after
export const GLIDE_S = 0.3
export const FOLLOW_MIN_PX = 4 // smaller moves are left out

const line = (option: string, value: string) => `c${ZOOM_CROP} -1 ${option} ${value}\n`

export interface ZoomState {
  on: boolean
  level: number
  x: Glide
  y: Glide
}

export const zoomIdle = (level: number): ZoomState => ({ on: false, level, x: still(0), y: still(0) })

// Zoom in at the cursor: x and y first (with the whole width they change nothing), then the width.
export function zoomInCommands(p: ZoomPlace, level: number, pt: { x: number; y: number }): { state: ZoomState; commands: string } {
  const tl = zoomTopLeft(p, level, pt)
  const { w } = zoomSize(p.width, p.height, level)
  return { state: { on: true, level, x: still(tl.x), y: still(tl.y) }, commands: line('x', String(tl.x)) + line('y', String(tl.y)) + line('w', String(w)) }
}

export const zoomOutCommands = (level: number): { state: ZoomState; commands: string } => ({ state: zoomIdle(level), commands: line('w', 'iw') })

// While zoomed: one axis per call (the one furthest from where the mouse is now), as a glide from where
// the picture is at `now` (stream seconds). Null: nothing worth sending.
export function zoomFollow(s: ZoomState, p: ZoomPlace, pt: { x: number; y: number }, now: number): { state: ZoomState; commands: string } | null {
  if (!s.on) return null
  const tl = zoomTopLeft(p, s.level, pt)
  const dx = Math.abs(tl.x - s.x.to)
  const dy = Math.abs(tl.y - s.y.to)
  if (Math.max(dx, dy) < FOLLOW_MIN_PX) return null
  const axis = dx >= dy ? 'x' : 'y'
  const t0 = now + GLIDE_LEAD_S
  const g: Glide = { from: Math.round(glideAt(s[axis], t0)), to: axis === 'x' ? tl.x : tl.y, t0, d: GLIDE_S }
  return { state: { ...s, [axis]: g }, commands: line(axis, glideExpr(g)) }
}
