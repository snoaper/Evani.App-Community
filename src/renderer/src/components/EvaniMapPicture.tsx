// Evani.Map's picture (docs/evani-map.md, "The picture"), drawn on two stacked plain 2D canvases: no graphics-card
// library, so it shows wherever the window does.
//   base     the dots, their lines and names. Redrawn on hover or keyboard focus, on resize and for its short entrance
//            (biggest first, about 0.7 s, ease-out); never on a loop.
//   overlay  the "AI reading" sparks (src/shared/evaniMapSparks.ts): its one frame loop runs only while the switch is
//            on, the tab is in view, the window is shown and something is live; off, nothing is drawn and no loop runs.
// Places come from the calm layout (src/shared/evaniMapLayout.ts, worked out by the map; here only for an older map
// without sizes). Dot size is the group's share of what the project leans on (the card's share), on a narrow sqrt scale.
// At rest each dot shows only its strongest 2-3 lines and only the biggest 14 dots are named; hovering or focusing a
// dot shows its lines, names its neighbours and dims the rest. A lit dot's tooltip names the file and the helper.
// Colours come from the theme's own variables (read once per draw); the pastel fills are worked out from them.

import { useEffect, useMemo, useRef, useState } from 'react'
import { areaOf, calmLayout, strongestLinks } from '../../../shared/evaniMapLayout'
import { createSparkOverlay, easeOut, SPARK_COLOURS, type SparkOverlay, type SparkRead } from '../../../shared/evaniMapSparks'
import { heldFocus, labelOrder, placeLabels, type HeldFocus } from '../../../shared/evaniMapLabels'
import type { MapReadItem } from '../../../shared/evaniMap'

export interface PicDot {
  id: string
  /** The big line of its name ("types" for "src · types"). */
  name: string
  /** The small line: its project area, plus its file count when another dot has the same name. */
  sub: string
  area: string
  x: number
  y: number
  r?: number
  alone?: boolean
  /** What sets its size (the card's share). */
  share: number
  files: number
  /** Its tooltip's first lines. */
  title: string
}
/** A labelled box drawn under the dots (the all-projects map: one per project), in the dots' own units. */
export interface PicRegion {
  id: string
  label: string
  /** A quiet line under the label when the box has no dots ("Not read yet", "Folder not found"). */
  note?: string
  x0: number
  y0: number
  x1: number
  y1: number
}
export interface PicLine {
  a: string
  b: string
  weight: number // 0..1
}

const ALWAYS_NAMED = 14
// Hues for the project areas, biggest area first; the rest share a quiet "other" colour.
const AREA_HUES = [262, 199, 152, 28, 332, 176, 46, 222, 8]
export const OTHER_AREA = 'other'

/** The areas to colour, biggest first by their dots' shares (at most nine; the rest are "other"). */
export function areaColours(dots: readonly { area: string; share: number }[]): Map<string, number> {
  const total = new Map<string, number>()
  for (const d of dots) total.set(d.area, (total.get(d.area) ?? 0) + d.share)
  const out = new Map<string, number>()
  ;[...total]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, AREA_HUES.length)
    .forEach(([area], i) => out.set(area, AREA_HUES[i]))
  return out
}

// ---- Colours from the theme ----
interface Look {
  dark: boolean
  text: [number, number, number]
  muted: [number, number, number]
  bg: [number, number, number]
  accent: [number, number, number]
  font: string
}
function rgbOf(c: string, fallback: [number, number, number]): [number, number, number] {
  const s = c.trim()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((x) => x + x).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(s)
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : fallback
}
function lookOf(el: HTMLElement): Look {
  const css = getComputedStyle(el)
  const v = (name: string, fb: [number, number, number]) => rgbOf(css.getPropertyValue(name), fb)
  const bg = v('--bg-panel', [251, 251, 251])
  const lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255
  return { dark: lum < 0.45, text: v('--text', [13, 13, 13]), muted: v('--muted', [93, 93, 102]), bg, accent: v('--send-blue', [47, 107, 255]), font: css.fontFamily || 'sans-serif' }
}
const rgba = (c: readonly number[], a: number): string => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`
const fillOf = (hue: number | undefined, look: Look, light = 0): string =>
  hue === undefined ? (look.dark ? `hsl(35 8% ${30 + light}%)` : `hsl(35 14% ${86 + light}%)`) : look.dark ? `hsl(${hue} 42% ${34 + light}%)` : `hsl(${hue} 70% ${85 + light}%)`
const ringOf = (hue: number | undefined, look: Look): string => (hue === undefined ? (look.dark ? 'hsl(35 8% 58%)' : 'hsl(35 10% 52%)') : look.dark ? `hsl(${hue} 55% 66%)` : `hsl(${hue} 48% 44%)`)
const sparkRgb = (i: number, look: Look): [number, number, number] => {
  const c = SPARK_COLOURS[i % SPARK_COLOURS.length]
  // On a dark stage the same colours lightened, so they still stand out.
  return look.dark ? [Math.round(c[0] + (255 - c[0]) * 0.5), Math.round(c[1] + (255 - c[1]) * 0.5), Math.round(c[2] + (255 - c[2]) * 0.5)] : [c[0], c[1], c[2]]
}

// ---- Geometry ----
interface Placed {
  x: number
  y: number
  r: number
}
/** The control point of the gentle curve between two dots: the same for a line and for a spark travelling it. */
function controlOf(a: Placed, b: Placed, ia: number, ib: number, bend = 0.16): { cx: number; cy: number } {
  const mx = (a.x + b.x) / 2
  const my = (a.y + b.y) / 2
  const dx = b.x - a.x
  const dy = b.y - a.y
  // Always bent to the same side for the pair, whichever way it is walked.
  const s = ia < ib ? 1 : -1
  return { cx: mx - dy * bend * s, cy: my + dx * bend * s }
}
function onCurve(a: Placed, c: { cx: number; cy: number }, b: Placed, t: number): { x: number; y: number } {
  const u = 1 - t
  return { x: u * u * a.x + 2 * u * t * c.cx + t * t * b.x, y: u * u * a.y + 2 * u * t * c.cy + t * t * b.y }
}

// ---- The component ----

export default function EvaniMapPicture({
  dots,
  lines,
  label,
  onPick,
  onMenu,
  aiOn,
  visible,
  subscribeReads,
  dotOfRead,
  colours,
  regions
}: {
  dots: readonly PicDot[]
  lines: readonly PicLine[]
  label: string
  onPick: (id: string) => void
  /** A right-click (or the menu key, Shift+F10) on a dot: its id and the dot's box in window coordinates. */
  onMenu?: (id: string, box: { left: number; top: number; right: number; bottom: number }) => void
  aiOn: boolean
  visible: boolean
  subscribeReads: (cb: (items: MapReadItem[]) => void) => () => void
  dotOfRead: (item: MapReadItem) => string | null
  colours: Map<string, number>
  regions?: readonly PicRegion[]
}) {
  const box = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLCanvasElement>(null)
  const overRef = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  // The hovered or keyboard-focused dot and its tooltip, each held with the picture it was picked in: a new picture
  // (a group opened, another project, the map read again) lets both go, so nothing points at a dot that is gone.
  const [heldDot, setHeldDot] = useState<HeldFocus | null>(null)
  const [heldTip, setHeldTip] = useState<{ i: number; x: number; y: number; of: readonly PicDot[] } | null>(null)
  const focus = heldFocus(heldDot, dots)
  const tip = heldTip && heldFocus(heldTip, dots) !== null ? heldTip : null
  const setFocus = (i: number | null) => setHeldDot(i === null ? null : { i, of: dots })
  const setTip = (t: { i: number; x: number; y: number } | null) => setHeldTip(t === null ? null : { ...t, of: dots })
  const [tipTick, setTipTick] = useState(0)
  const entrance = useRef<{ start: number; frame: number | null }>({ start: 0, frame: null })
  const overlay = useRef<SparkOverlay | null>(null)
  const reduced = useRef(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

  // Places: the map's own, or worked out here for an older map that gave no sizes.
  const places = useMemo(() => {
    if (dots.every((d) => typeof d.r === 'number')) return dots.map((d) => ({ x: d.x, y: d.y, r: d.r as number, alone: !!d.alone }))
    const at = new Map(dots.map((d, i) => [d.id, i]))
    return calmLayout(
      dots.map((d) => ({ share: d.share, files: d.files, name: Math.ceil(Math.max(d.name.length, d.sub.length * 0.88)) })),
      lines.filter((l) => at.has(l.a) && at.has(l.b)).map((l) => ({ a: at.get(l.a) as number, b: at.get(l.b) as number, w: l.weight }))
    )
  }, [dots, lines])
  const index = useMemo(() => new Map(dots.map((d, i) => [d.id, i])), [dots])
  const links = useMemo(() => lines.map((l) => ({ a: index.get(l.a) ?? -1, b: index.get(l.b) ?? -1, w: l.weight })).filter((l) => l.a >= 0 && l.b >= 0 && l.a !== l.b), [lines, index])
  const strong = useMemo(() => new Set(strongestLinks(dots, links, 3)), [dots, links])
  const neighbours = useMemo(() => {
    const m = new Map<number, Set<number>>()
    for (const l of links) {
      if (!m.has(l.a)) m.set(l.a, new Set())
      if (!m.has(l.b)) m.set(l.b, new Set())
      m.get(l.a)!.add(l.b)
      m.get(l.b)!.add(l.a)
    }
    return m
  }, [links])
  const bySize = useMemo(() => dots.map((_, i) => i).sort((a, b) => dots[b].share - dots[a].share || a - b), [dots])

  // Pixel places for the stage: the whole picture fitted with the same scale both ways (no dot ever overlaps another).
  // (Regions, when given, are fitted too: every box shows, with or without dots in it.)
  const frame = useMemo((): { s: number; ox: number; oy: number } | null => {
    const { w: W, h: H } = size
    if (!W || !H || (!places.length && !regions?.length)) return null
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const p of places) {
      minX = Math.min(minX, p.x - p.r)
      maxX = Math.max(maxX, p.x + p.r)
      minY = Math.min(minY, p.y - p.r)
      maxY = Math.max(maxY, p.y + p.r)
    }
    for (const g of regions ?? []) {
      minX = Math.min(minX, g.x0)
      maxX = Math.max(maxX, g.x1)
      minY = Math.min(minY, g.y0)
      maxY = Math.max(maxY, g.y1)
    }
    const padX = regions?.length ? 8 : Math.min(70, W * 0.07)
    const padY = regions?.length ? 8 : 18
    const s = Math.min((W - 2 * padX) / Math.max(maxX - minX, 1e-6), (H - 2 * padY) / Math.max(maxY - minY, 1e-6))
    return { s, ox: W / 2 - ((minX + maxX) / 2) * s, oy: H / 2 - ((minY + maxY) / 2) * s }
  }, [places, regions, size])
  const placed = useMemo((): Placed[] => {
    if (!frame) return places.map(() => ({ x: 0, y: 0, r: 0 }))
    const { s, ox, oy } = frame
    return places.map((p) => ({ x: ox + p.x * s, y: oy + p.y * s, r: Math.max(3, p.r * s) }))
  }, [places, frame])
  const boxes = useMemo(() => (frame && regions ? regions.map((g) => ({ g, x: frame.ox + g.x0 * frame.s, y: frame.oy + g.y0 * frame.s, w: (g.x1 - g.x0) * frame.s, h: (g.y1 - g.y0) * frame.s })) : []), [frame, regions])
  const placedRef = useRef(placed)
  placedRef.current = placed
  // For headless checks (scripts/evani-map-shots.mjs): where each dot is drawn, read-only.
  useEffect(() => {
    const el = box.current as (HTMLDivElement & { __emapDots?: unknown }) | null
    if (el) el.__emapDots = placed.map((p, i) => ({ id: dots[i]?.id, x: p.x, y: p.y, r: p.r }))
  }, [placed, dots])
  // Where the row of dots on their own starts (its caption sits just above it).
  const aloneTop = useMemo(() => {
    let top = Infinity
    places.forEach((p, i) => {
      if (p.alone) top = Math.min(top, placed[i].y - placed[i].r)
    })
    return Number.isFinite(top) ? top : null
  }, [places, placed])

  // The stage's size, by its own box.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setSize((had) => (had.w === el.clientWidth && had.h === el.clientHeight ? had : { w: el.clientWidth, h: el.clientHeight }))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // ---- The base ----
  const drawBase = (now: number) => {
    const canvas = baseRef.current
    const el = box.current
    if (!canvas || !el || !size.w || !size.h) return
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    if (canvas.width !== Math.round(size.w * dpr) || canvas.height !== Math.round(size.h * dpr)) {
      canvas.width = Math.round(size.w * dpr)
      canvas.height = Math.round(size.h * dpr)
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const look = lookOf(el)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)
    const t0 = entrance.current.start
    const grow = (rank: number): number => (reduced.current || !t0 ? 1 : easeOut((now - t0 - Math.min(rank, 60) * 8) / 520))
    const rankOf = new Map(bySize.map((i, k) => [i, k]))
    const lit = focus === null ? null : new Set([focus, ...(neighbours.get(focus) ?? [])])

    // Regions (one per project on the all-projects map): a faint box, its name at the top left, a note when empty.
    for (const b of boxes) {
      ctx.fillStyle = rgba(look.text, look.dark ? 0.035 : 0.025)
      ctx.strokeStyle = rgba(look.muted, 0.3)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.roundRect(b.x, b.y, b.w, b.h, 8)
      ctx.fill()
      ctx.stroke()
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.font = `600 11.5px ${look.font}`
      ctx.fillStyle = rgba(look.text, 0.92)
      ctx.fillText(fit(ctx, b.g.label, Math.max(10, b.w - 12)), b.x + 6, b.y + 5)
      if (b.g.note) {
        ctx.font = `500 10.5px ${look.font}`
        ctx.fillStyle = rgba(look.muted, 1)
        ctx.fillText(fit(ctx, b.g.note, Math.max(10, b.w - 12)), b.x + 6, b.y + 21)
      }
    }

    // "On their own": a quiet caption over their row, with a dashed rule either side.
    if (aloneTop !== null) {
      const row = placed.filter((_, i) => places[i]?.alone)
      const left = Math.min(...row.map((p) => p.x - p.r))
      const right = Math.max(...row.map((p) => p.x + p.r))
      const mid = (left + right) / 2
      const y = aloneTop - 9
      const words = 'On their own: no links to other groups'
      ctx.font = `500 10.5px ${look.font}`
      const tw = ctx.measureText(words).width
      ctx.fillStyle = rgba(look.muted, 0.95)
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(words, mid, y)
      ctx.strokeStyle = rgba(look.muted, 0.28)
      ctx.setLineDash([3, 4])
      ctx.beginPath()
      if (mid - tw / 2 - 10 > left - 30) {
        ctx.moveTo(left - 30, y)
        ctx.lineTo(mid - tw / 2 - 10, y)
        ctx.moveTo(mid + tw / 2 + 10, y)
        ctx.lineTo(right + 30, y)
      }
      ctx.stroke()
      ctx.setLineDash([])
    }

    // Lines: the strongest few at rest; with a dot in focus, all of its own (stronger) and the rest faint.
    ctx.lineCap = 'round'
    links.forEach((l, k) => {
      const mine = focus !== null && (l.a === focus || l.b === focus)
      if (!mine && !strong.has(k)) return
      const a = placed[l.a]
      const b = placed[l.b]
      if (!a || !b) return
      const e = Math.min(grow(rankOf.get(l.a) ?? 0), grow(rankOf.get(l.b) ?? 0))
      if (e <= 0) return
      const c = controlOf(a, b, l.a, l.b)
      const base = 0.1 + 0.18 * Math.sqrt(l.w)
      ctx.strokeStyle = mine ? rgba(look.accent, 0.35 + 0.4 * Math.sqrt(l.w)) : rgba(look.text, (lit ? base * 0.35 : base) * e)
      ctx.lineWidth = mine ? 1.4 + 1.6 * Math.sqrt(l.w) : 0.8 + 1.4 * Math.sqrt(l.w)
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.quadraticCurveTo(c.cx, c.cy, b.x, b.y)
      ctx.stroke()
    })

    // Dots: a soft shadow, a pastel fill lit from the top left, a darker ring of the same hue.
    for (let k = bySize.length - 1; k >= 0; k--) {
      const i = bySize[k]
      const p = placed[i]
      if (!p || !dots[i]) continue
      const e = grow(k)
      if (e <= 0) continue
      const r = p.r * (0.6 + 0.4 * e)
      const hue = colours.get(dots[i].area)
      const dim = lit && !lit.has(i)
      ctx.globalAlpha = (dim ? 0.18 : 1) * Math.min(1, e * 1.4)
      ctx.save()
      ctx.shadowColor = look.dark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(70, 50, 20, 0.16)'
      ctx.shadowBlur = Math.min(14, 4 + r * 0.5)
      ctx.shadowOffsetY = Math.min(4, 1 + r * 0.12)
      const g = ctx.createRadialGradient(p.x - r * 0.35, p.y - r * 0.4, r * 0.1, p.x, p.y, r)
      g.addColorStop(0, fillOf(hue, look, look.dark ? 10 : 9))
      g.addColorStop(1, fillOf(hue, look))
      ctx.fillStyle = g
      ctx.beginPath()
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      ctx.strokeStyle = i === focus ? rgba(look.accent, 1) : ringOf(hue, look)
      ctx.lineWidth = i === focus ? 2.4 : 1.25
      ctx.stroke()
    }
    ctx.globalAlpha = 1

    // Names: the biggest always; the one in focus and its neighbours too. Dark ink with a halo of the stage's colour.
    if (!t0 || reduced.current || now - t0 > 380) {
      const named = bySize.slice(0, ALWAYS_NAMED).filter((i) => !lit || lit.has(i))
      const forced = new Set<number>(focus !== null ? [focus] : [])
      const which = labelOrder(dots, named, focus, neighbours)
      const boxes = placeLabels(ctx, dots, placed, which, forced, new Set(which), size.w, size.h, look.font)
      ctx.textBaseline = 'top'
      ctx.lineJoin = 'round'
      for (const b of boxes) {
        const d = dots[b.i]
        if (!d) continue
        if (b.over) {
          ctx.fillStyle = rgba(look.bg, 0.84)
          ctx.beginPath()
          ctx.roundRect(b.x - 4, b.y - 2, b.w + 6, b.h + 2, 6)
          ctx.fill()
        }
        ctx.textAlign = b.align
        ctx.font = `600 12px ${look.font}`
        ctx.strokeStyle = rgba(look.bg, 0.92)
        ctx.lineWidth = 4
        const name = fit(ctx, d.name, b.w)
        ctx.strokeText(name, b.x, b.y)
        ctx.fillStyle = rgba(look.text, 1)
        ctx.fillText(name, b.x, b.y)
        if (d.sub) {
          ctx.font = `500 10.5px ${look.font}`
          const sub = fit(ctx, d.sub, b.w)
          ctx.strokeText(sub, b.x, b.y + 15)
          ctx.fillStyle = rgba(look.muted, 1)
          ctx.fillText(sub, b.x, b.y + 15)
        }
      }
    }
  }
  const drawBaseRef = useRef(drawBase)
  drawBaseRef.current = drawBase

  // The entrance: once per new picture (not on every hover), biggest first, then still.
  useEffect(() => {
    if (!size.w || !dots.length) return
    const e = entrance.current
    if (e.frame !== null) cancelAnimationFrame(e.frame)
    e.frame = null
    // (The all-projects map, drawn in regions, grows as each project arrives: no entrance replayed for every one.)
    if (reduced.current || regions?.length) {
      e.start = 0
      drawBaseRef.current(performance.now())
      return
    }
    e.start = performance.now()
    const step = (now: number) => {
      drawBaseRef.current(now)
      e.frame = now - e.start < 1100 ? requestAnimationFrame(step) : null
      if (e.frame === null) e.start = 0
    }
    e.frame = requestAnimationFrame(step)
    return () => {
      if (e.frame !== null) cancelAnimationFrame(e.frame)
      e.frame = null
      e.start = 0
    }
    // (A resize redraws below without replaying the entrance.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dots, lines, size.w > 0])
  useEffect(() => {
    if (entrance.current.frame === null) drawBaseRef.current(performance.now())
  })

  // ---- The overlay: the sparks ----
  useEffect(() => {
    const ov = createSparkOverlay({
      raf: (fn) => requestAnimationFrame(fn),
      caf: (id) => cancelAnimationFrame(id),
      now: () => performance.now(),
      draw: (now) => drawSparks(now),
      clear: () => {
        const c = overRef.current
        c?.getContext('2d')?.clearRect(0, 0, c.width, c.height)
        if (c) c.dataset.live = '0'
      }
    })
    ov.setReducedMotion(reduced.current)
    overlay.current = ov
    return () => {
      ov.stop()
      overlay.current = null
    }
  }, [])
  const drawSparks = (now: number) => {
    const canvas = overRef.current
    const el = box.current
    const ov = overlay.current
    if (!canvas || !el || !ov) return
    const W = el.clientWidth
    const H = el.clientHeight
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr)
      canvas.height = Math.round(H * dpr)
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const look = lookOf(el)
    const at = placedRef.current
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)
    canvas.dataset.live = '1'
    canvas.dataset.sparks = String(ov.field.sparks.length)
    canvas.dataset.glows = String(ov.field.glows.size)
    // Glows: a halo fading over about two seconds, and a ring that grows and fades when the spark lands.
    for (const [i, g] of ov.field.glows) {
      const p = at[i]
      const o = ov.field.glowOf(i, now)
      if (!p || !o) continue
      const c = sparkRgb(g.colour, look)
      if (o.level > 0.01) {
        const halo = ctx.createRadialGradient(p.x, p.y, p.r * 0.6, p.x, p.y, p.r + 16)
        halo.addColorStop(0, rgba(c, 0.42 * o.level))
        halo.addColorStop(1, rgba(c, 0))
        ctx.fillStyle = halo
        ctx.beginPath()
        ctx.arc(p.x, p.y, p.r + 16, 0, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = rgba(c, 0.85 * o.level)
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.arc(p.x, p.y, p.r + 1.5, 0, Math.PI * 2)
        ctx.stroke()
      }
      if (o.ring >= 0) {
        ctx.strokeStyle = rgba(c, 0.75 * (1 - o.ring))
        ctx.lineWidth = 2.2 * (1 - o.ring) + 0.6
        ctx.beginPath()
        ctx.arc(p.x, p.y, p.r + 3 + 20 * easeOut(o.ring), 0, Math.PI * 2)
        ctx.stroke()
      }
    }
    // Sparks: a dark core, a soft halo and a short fading trail, along the same curve as the line.
    for (const s of ov.field.sparks) {
      const b = at[s.to]
      if (!b) continue
      const a: Placed = s.from !== null && at[s.from] ? at[s.from] : { x: b.x + Math.cos(s.angle) * (b.r + 70), y: b.y + Math.sin(s.angle) * (b.r + 70), r: 0 }
      const ia = s.from ?? -1
      const ctrl = s.from !== null ? controlOf(a, b, ia, s.to) : controlOf(a, b, 0, 1, 0.3)
      const t = easeOut((now - s.start) / s.dur)
      const c = sparkRgb(s.colour, look)
      for (let k = 9; k >= 1; k--) {
        const tk = t - k * 0.03
        if (tk <= 0) continue
        const q = onCurve(a, ctrl, b, tk)
        ctx.fillStyle = rgba(c, 0.5 * (1 - k / 10))
        ctx.beginPath()
        ctx.arc(q.x, q.y, 2.6 * (1 - k / 12), 0, Math.PI * 2)
        ctx.fill()
      }
      const q = onCurve(a, ctrl, b, t)
      const halo = ctx.createRadialGradient(q.x, q.y, 0, q.x, q.y, 10)
      halo.addColorStop(0, rgba(c, 0.35))
      halo.addColorStop(1, rgba(c, 0))
      ctx.fillStyle = halo
      ctx.beginPath()
      ctx.arc(q.x, q.y, 10, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = rgba(c, 1)
      ctx.beginPath()
      ctx.arc(q.x, q.y, 3, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // On, in view and shown: the overlay listens; otherwise it is cleared and no frame is asked for.
  const [shown, setShown] = useState(() => typeof document === 'undefined' || !document.hidden)
  useEffect(() => {
    const on = () => setShown(!document.hidden)
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  useEffect(() => {
    const ov = overlay.current
    if (!ov) return
    ov.setOn(aiOn)
    ov.setVisible(visible && shown)
    if (overRef.current) overRef.current.dataset.ai = aiOn && visible && shown ? 'on' : 'off'
  }, [aiOn, visible, shown])
  const dotOf = useRef(dotOfRead)
  dotOf.current = dotOfRead
  useEffect(() => {
    if (!aiOn) return
    return subscribeReads((items) => {
      const reads: SparkRead[] = []
      for (const it of items) {
        const id = dotOf.current(it)
        const dot = id === null ? undefined : index.get(id)
        if (dot !== undefined) reads.push({ dot, path: it.path, helper: it.helper, count: it.count })
      }
      overlay.current?.reads(reads)
      if (reads.length) setTipTick((n) => n + 1)
    })
  }, [aiOn, subscribeReads, index])

  // ---- Pointer and keyboard ----
  const hitAt = (x: number, y: number): number | null => {
    let best: number | null = null
    let bestD = Infinity
    placed.forEach((p, i) => {
      const d = Math.hypot(p.x - x, p.y - y)
      if (d <= p.r + 5 && d < bestD) {
        best = i
        bestD = d
      }
    })
    return best
  }
  const local = (e: { clientX: number; clientY: number }) => {
    const rect = baseRef.current!.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }
  // A dot's box in window coordinates (the pop-up opens beside it).
  const dotBox = (i: number) => {
    const rect = baseRef.current!.getBoundingClientRect()
    const p = placed[i]
    return { left: rect.left + p.x - p.r, top: rect.top + p.y - p.r, right: rect.left + p.x + p.r, bottom: rect.top + p.y + p.r }
  }
  const glow = tip ? overlay.current?.field.glows.get(tip.i) : undefined
  void tipTick

  return (
    <div className="emap-picture" ref={box} data-testid="emap-picture" data-drawn={size.w ? '1' : undefined}>
      <canvas
        ref={baseRef}
        className="emap-canvas"
        role="img"
        aria-label={`${label}. Use the arrow keys to move between groups and Enter to open one${onMenu ? '; the menu key or Shift+F10 asks what it is' : ''}.`}
        tabIndex={0}
        style={{ cursor: focus !== null ? 'pointer' : 'default' }}
        onMouseMove={(e) => {
          const { x, y } = local(e)
          const i = hitAt(x, y)
          setFocus(i)
          setTip(i === null ? null : { i, x, y })
        }}
        onMouseLeave={() => {
          setFocus(null)
          setTip(null)
        }}
        onClick={(e) => {
          const { x, y } = local(e)
          const i = hitAt(x, y)
          if (i !== null) onPick(dots[i].id)
        }}
        onContextMenu={(e) => {
          if (!onMenu) return
          const { x, y } = local(e)
          const i = hitAt(x, y)
          if (i === null) return
          e.preventDefault()
          onMenu(dots[i].id, dotBox(i))
        }}
        onKeyDown={(e) => {
          if (!dots.length) return
          if (onMenu && focus !== null && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            e.preventDefault()
            onMenu(dots[focus].id, dotBox(focus))
            return
          }
          const k = focus === null ? -1 : bySize.indexOf(focus)
          let next: number | null = null
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = bySize[(k + 1) % bySize.length]
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = bySize[(k - 1 + bySize.length) % bySize.length]
          else if ((e.key === 'Enter' || e.key === ' ') && focus !== null) {
            e.preventDefault()
            onPick(dots[focus].id)
            return
          } else if (e.key === 'Escape') {
            setFocus(null)
            setTip(null)
            return
          } else return
          e.preventDefault()
          setFocus(next)
          if (next !== null) setTip({ i: next, x: placed[next].x + placed[next].r, y: placed[next].y })
        }}
        onBlur={() => {
          setFocus(null)
          setTip(null)
        }}
      />
      <canvas ref={overRef} className="emap-canvas emap-overlay" aria-hidden="true" data-testid="emap-sparks" data-ai="off" data-live="0" />
      {tip && dots[tip.i] && (
        <div className={`emap-tip${tip.x > size.w * 0.6 ? ' left' : ''}`} style={{ left: tip.x, top: tip.y }} role="status" data-testid="emap-tip">
          <b>{dots[tip.i].title}</b>
          <span>
            {dots[tip.i].files > 1 ? `${dots[tip.i].files.toLocaleString('en-US')} files · ` : ''}
            {shareText(dots[tip.i].share)} of what the project leans on
          </span>
          {glow && performance.now() - glow.at < 4000 && (
            <span className="emap-tip-live">
              <i aria-hidden="true" /> Being read now: <code>{glow.path}</code> by {glow.helper}
              {glow.count > 1 ? ` (${glow.count} reads)` : ''}
            </span>
          )}
          <span className="muted">Click to open</span>
        </div>
      )}
    </div>
  )
}

export const shareText = (rank: number): string => `${rank >= 0.1 ? Math.round(rank * 100) : (rank * 100).toFixed(1)}%`

function fit(ctx: CanvasRenderingContext2D, text: string, w: number): string {
  if (ctx.measureText(text).width <= w) return text
  let s = text
  while (s.length > 2 && ctx.measureText(`${s}…`).width > w) s = s.slice(0, -1)
  return `${s}…`
}

/** The dots of the groups picture: names split into their big and small lines, twins told apart by their file count. */
export function groupDots(clusters: readonly { id: number; label: string; size: number; rank: number; x: number; y: number; r?: number; alone?: boolean }[]): PicDot[] {
  const nameOf = (label: string) => {
    const k = label.indexOf(' · ')
    return k >= 0 ? label.slice(k + 3) : label
  }
  const seen = new Map<string, number>()
  for (const c of clusters) seen.set(c.label, (seen.get(c.label) ?? 0) + 1)
  return clusters.map((c) => {
    const area = areaOf(c.label)
    const twin = (seen.get(c.label) ?? 0) > 1
    return {
      id: String(c.id),
      name: nameOf(c.label),
      sub: twin ? `${area} · ${c.size.toLocaleString('en-US')} files` : area,
      area,
      x: c.x,
      y: c.y,
      ...(typeof c.r === 'number' ? { r: c.r } : {}),
      ...(c.alone ? { alone: true } : {}),
      share: c.rank,
      files: c.size,
      title: twin ? `${c.label} (${c.size.toLocaleString('en-US')} files)` : c.label
    }
  })
}
