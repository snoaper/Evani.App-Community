// The pure parts of the picture comparison viewer (src/renderer/src/components/PictureCompare.tsx): how a picture is fitted
// to its box, the zoom and pan maths both pictures share, which modes two pictures allow, the difference calculation and
// where an outlined area lands. Nothing here touches the DOM or Electron, so tests/pictureCompare.test.mjs runs it directly.
//
// One shared "view" keeps both pictures lined up: zoom (1 = the whole picture fitted to its box, never smaller) and the
// point of the picture, as a fraction of its width and height (0..1), that sits at the centre of the box. A fraction means
// two pictures of different sizes, or two boxes of different sizes, still show the same spot.

export type Size = { width: number; height: number }
export type Point = { x: number; y: number }
/** A rectangle in pixels (of a picture, or of a box on the screen). */
export type Rect = { x: number; y: number; width: number; height: number }
/** The shared zoom and pan: `zoom` 1 = fitted; (`u`, `v`) = the picture point (0..1) at the centre of the box. */
export type View = { zoom: number; u: number; v: number }

export const MIN_ZOOM = 1
export const MAX_ZOOM = 16
export const ZOOM_STEP = 1.25
export const FIT_VIEW: View = { zoom: 1, u: 0.5, v: 0.5 }
/** Per-channel difference (0-255) below which two pixels count as the same, so compression noise doesn't light up. */
export const DEFAULT_TOLERANCE = 24

export type CompareMode = 'side' | 'overlay' | 'difference'
export const MODE_LABELS: Record<CompareMode, string> = { side: 'Side by side', overlay: 'Overlay', difference: 'Difference' }

const valid = (s: Size | null | undefined): s is Size => !!s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0 && s.height > 0
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_ZOOM
  return clamp(zoom, MIN_ZOOM, MAX_ZOOM)
}

/** The scale that fits the whole picture inside the box without distortion (never enlarges past what the box allows). */
export function fitScale(natural: Size, box: Size): number {
  if (!valid(natural) || !valid(box)) return 0
  return Math.min(box.width / natural.width, box.height / natural.height)
}

/** Keep the view inside the picture: at fit, centred; zoomed in, the picture always covers the box on each side it overflows. */
export function clampView(view: View, natural: Size, box: Size): View {
  const zoom = clampZoom(view.zoom)
  const s = fitScale(natural, box)
  if (s <= 0) return { zoom, u: 0.5, v: 0.5 }
  const axis = (centre: number, drawn: number, room: number): number => {
    if (drawn <= room) return 0.5
    const half = room / (2 * drawn)
    return clamp(Number.isFinite(centre) ? centre : 0.5, half, 1 - half)
  }
  return { zoom, u: axis(view.u, natural.width * s * zoom, box.width), v: axis(view.v, natural.height * s * zoom, box.height) }
}

/** Where the picture is drawn inside its box, in box pixels, for the given view. */
export function layoutPicture(natural: Size, box: Size, view: View): Rect {
  const s = fitScale(natural, box)
  if (s <= 0) return { x: 0, y: 0, width: 0, height: 0 }
  const v = clampView(view, natural, box)
  const width = natural.width * s * v.zoom
  const height = natural.height * s * v.zoom
  return { x: box.width / 2 - v.u * width, y: box.height / 2 - v.v * height, width, height }
}

/** Zoom to `zoom`, keeping the picture point under `anchor` (box pixels) where it is, as a wheel zoom should. */
export function zoomAt(view: View, natural: Size, box: Size, zoom: number, anchor?: Point): View {
  const next = clampZoom(zoom)
  const here = layoutPicture(natural, box, view)
  if (here.width <= 0 || here.height <= 0) return { ...view, zoom: next }
  const a = anchor ?? { x: box.width / 2, y: box.height / 2 }
  const pu = (a.x - here.x) / here.width
  const pv = (a.y - here.y) / here.height
  const s = fitScale(natural, box)
  const w = natural.width * s * next
  const h = natural.height * s * next
  return clampView({ zoom: next, u: (box.width / 2 - a.x) / w + pu, v: (box.height / 2 - a.y) / h + pv }, natural, box)
}

/** One button step in or out (`direction` 1 or -1), around the box centre. */
export function zoomStep(view: View, natural: Size, box: Size, direction: 1 | -1): View {
  return zoomAt(view, natural, box, direction > 0 ? view.zoom * ZOOM_STEP : view.zoom / ZOOM_STEP)
}

/** Move the picture by a drag of (dx, dy) screen pixels: the picture follows the pointer. */
export function panBy(view: View, natural: Size, box: Size, dx: number, dy: number): View {
  const start = clampView(view, natural, box)
  const at = layoutPicture(natural, box, start)
  if (at.width <= 0 || at.height <= 0) return view
  return clampView({ zoom: start.zoom, u: start.u - dx / at.width, v: start.v - dy / at.height }, natural, box)
}

/** A wheel turn as a zoom factor: smooth for a touchpad's small deltas, one step for a notched wheel. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 100 : deltaY
  return Math.exp(-clamp(px, -240, 240) * 0.0035)
}

export type KeyAction = { kind: 'zoom'; direction: 1 | -1 } | { kind: 'fit' } | { kind: 'pan'; dx: number; dy: number }
/** What a key does on a focused picture (undefined: leave it alone). Arrows move the picture by a tenth of the box (a half with Shift). */
export function keyAction(key: string, box: Size, shift = false): KeyAction | undefined {
  const step = shift ? 0.5 : 0.1
  switch (key) {
    case '+':
    case '=':
      return { kind: 'zoom', direction: 1 }
    case '-':
    case '_':
      return { kind: 'zoom', direction: -1 }
    case '0':
    case 'Home':
      return { kind: 'fit' }
    case 'ArrowLeft':
      return { kind: 'pan', dx: box.width * step, dy: 0 }
    case 'ArrowRight':
      return { kind: 'pan', dx: -box.width * step, dy: 0 }
    case 'ArrowUp':
      return { kind: 'pan', dx: 0, dy: box.height * step }
    case 'ArrowDown':
      return { kind: 'pan', dx: 0, dy: -box.height * step }
    default:
      return undefined
  }
}

/** "250%": the zoom as a share of the fitted picture. */
export const zoomPercent = (zoom: number): string => `${Math.round(clampZoom(zoom) * 100)}%`

export const sameSize = (a: Size | null | undefined, b: Size | null | undefined): boolean => valid(a) && valid(b) && a.width === b.width && a.height === b.height

/** The modes two pictures allow: Overlay and Difference only when both are loaded and the same pixel size. */
export function availableModes(expected: Size | null | undefined, current: Size | null | undefined): CompareMode[] {
  return sameSize(expected, current) ? ['side', 'overlay', 'difference'] : ['side']
}

/** The shape (width / height) of the boxes, from the first picture that has a size; kept from tall slivers and flat strips. */
export function boxAspect(sizes: Array<Size | null | undefined>): number {
  const first = sizes.find(valid)
  return first ? clamp(first.width / first.height, 0.6, 2.4) : 4 / 3
}

/** Where an outlined area (picture pixels) sits on its picture, as percentages of the picture, kept inside it; undefined if nothing of it is on the picture. */
export function outlineBox(area: Rect, natural: Size): { left: number; top: number; width: number; height: number } | undefined {
  if (!valid(natural) || ![area.x, area.y, area.width, area.height].every(Number.isFinite)) return undefined
  const x0 = clamp(Math.min(area.x, area.x + area.width), 0, natural.width)
  const y0 = clamp(Math.min(area.y, area.y + area.height), 0, natural.height)
  const x1 = clamp(Math.max(area.x, area.x + area.width), 0, natural.width)
  const y1 = clamp(Math.max(area.y, area.y + area.height), 0, natural.height)
  if (x1 - x0 <= 0 || y1 - y0 <= 0) return undefined
  return { left: (x0 / natural.width) * 100, top: (y0 / natural.height) * 100, width: ((x1 - x0) / natural.width) * 100, height: ((y1 - y0) / natural.height) * 100 }
}

export type DiffResult = {
  /** RGBA pixels, `width * height * 4`: a changed pixel in the highlight colour, an unchanged one a faint grey of the current picture. */
  pixels: Uint8ClampedArray<ArrayBuffer>
  changed: number
  total: number
  /** Share of pixels that differ, 0..1. */
  share: number
}

/** The highlight colour of a changed pixel (a strong magenta that no screenshot is likely to be full of). */
export const DIFF_COLOUR: readonly [number, number, number] = [255, 0, 170]

/**
 * Compare two same-size RGBA pixel arrays. A pixel differs when any colour channel (or its transparency) differs by more than
 * `tolerance` (0-255), so small compression noise stays quiet. Changed pixels are painted in DIFF_COLOUR; the rest show the current
 * picture in grey at low strength, so the changes stand out and still sit in their place.
 */
export function diffPixels(expected: ArrayLike<number>, current: ArrayLike<number>, width: number, height: number, tolerance = DEFAULT_TOLERANCE): DiffResult {
  const total = Math.max(0, Math.floor(width) * Math.floor(height))
  const pixels = new Uint8ClampedArray(total * 4)
  const tol = Number.isFinite(tolerance) ? Math.max(0, tolerance) : DEFAULT_TOLERANCE
  let changed = 0
  for (let i = 0; i < total; i++) {
    const o = i * 4
    const dr = Math.abs(expected[o] - current[o])
    const dg = Math.abs(expected[o + 1] - current[o + 1])
    const db = Math.abs(expected[o + 2] - current[o + 2])
    const da = Math.abs(expected[o + 3] - current[o + 3])
    if (dr > tol || dg > tol || db > tol || da > tol) {
      changed++
      pixels[o] = DIFF_COLOUR[0]
      pixels[o + 1] = DIFF_COLOUR[1]
      pixels[o + 2] = DIFF_COLOUR[2]
      pixels[o + 3] = 255
    } else {
      const grey = Math.round(current[o] * 0.299 + current[o + 1] * 0.587 + current[o + 2] * 0.114)
      pixels[o] = grey
      pixels[o + 1] = grey
      pixels[o + 2] = grey
      pixels[o + 3] = 90
    }
  }
  return { pixels, changed, total, share: total ? changed / total : 0 }
}

/** One plain line about a difference result. */
export function diffSummary(d: Pick<DiffResult, 'changed' | 'total' | 'share'>): string {
  if (d.total === 0) return 'Nothing to compare.'
  if (d.changed === 0) return 'No differences found.'
  const pct = d.share * 100
  const shown = pct >= 10 ? pct.toFixed(0) : pct >= 1 ? pct.toFixed(1) : pct < 0.1 ? '<0.1' : pct.toFixed(1)
  return `${shown}% of the picture is different (shown in pink).`
}
