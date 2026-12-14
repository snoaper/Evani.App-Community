// Evani.Map's picture names (src/renderer/src/components/EvaniMapPicture.tsx): which dots are named and where each name
// goes. Kept apart from the canvas so it can be tested without a window.

export interface LabelDot {
  name: string
  sub: string
  share: number
}
export interface LabelPlace {
  x: number
  y: number
  r: number
}
/** The little of a canvas context the names need: setting the font and measuring text. */
export interface TextMeasure {
  font: string
  measureText(text: string): { width: number }
}
export interface LabelBox {
  i: number
  x: number
  y: number
  w: number
  h: number
  align: 'left'
  /** Drawn over part of a smaller dot: it gets a soft backdrop so it still reads. */
  over?: boolean
}

/** The dot in focus (hovered or keyboard-focused), held with the picture it was picked in. */
export interface HeldFocus {
  i: number
  of: readonly unknown[]
}
/**
 * The dot in focus for this picture: only while it is still the picture the dot was picked in. Opening a group,
 * switching project or reading the map again brings a new list of dots, where the same place is another dot or none
 * (the crash of 1 Dec 2026), so the focus is let go until the pointer or keyboard picks again.
 */
export function heldFocus(held: HeldFocus | null, dots: readonly unknown[]): number | null {
  return held && held.of === dots && isDot(held.i, dots.length) ? held.i : null
}
const isDot = (i: number, n: number): boolean => Number.isInteger(i) && i >= 0 && i < n

/**
 * The dots to name, in order: with a dot in focus, it first, then its biggest neighbours (at most ten), then the
 * always-named biggest ones that are lit. Places with no dot in this picture are left out.
 */
export function labelOrder(dots: readonly LabelDot[], named: readonly number[], focus: number | null, neighbours: ReadonlyMap<number, ReadonlySet<number>>): number[] {
  const ok = (i: number) => isDot(i, dots.length) && !!dots[i]
  const near = focus !== null && ok(focus) ? [focus, ...[...(neighbours.get(focus) ?? [])].filter(ok).sort((a, b) => dots[b].share - dots[a].share).slice(0, 10)] : []
  return [...new Set([...near, ...named.filter(ok)])]
}

/**
 * Names placed biggest first: right, left, above, below, clear of every dot and earlier name. One of the always-named
 * that finds no clear place goes where it covers only part of smaller dots (never another name or a bigger dot's
 * middle), on a soft backdrop; only then is it left for hovering.
 */
export function placeLabels(ctx: TextMeasure, dots: readonly LabelDot[], at: readonly LabelPlace[], which: readonly number[], forced: ReadonlySet<number>, loose: ReadonlySet<number>, W: number, H: number, font: string): LabelBox[] {
  const boxes: LabelBox[] = []
  const hits = (x: number, y: number, w: number, h: number, self: number, loose = false): boolean => {
    if (x < 2 || y < 2 || x + w > W - 2 || y + h > H - 2) return true
    for (const b of boxes) if (x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y) return true
    for (let j = 0; j < at.length; j++) {
      if (j === self) continue
      const p = at[j]
      if (!p) continue
      // Loose: a smaller dot may sit partly under it; a bigger one's middle may not.
      if (loose && (p.r < at[self].r ? true : !(p.x > x && p.x < x + w && p.y > y && p.y < y + h))) continue
      const nx = Math.max(x, Math.min(p.x, x + w))
      const ny = Math.max(y, Math.min(p.y, y + h))
      if ((nx - p.x) ** 2 + (ny - p.y) ** 2 < (p.r + 1) ** 2) return true
    }
    return false
  }
  for (const i of which) {
    const d = dots[i]
    const p = at[i]
    // A place with no dot or no spot in this picture (a stale index): nothing to name.
    if (!d || !p) continue
    ctx.font = `600 12px ${font}`
    const w1 = ctx.measureText(d.name).width
    ctx.font = `500 10.5px ${font}`
    const w2 = d.sub ? ctx.measureText(d.sub).width : 0
    const w = Math.min(Math.max(w1, w2) + 4, 260)
    const h = d.sub ? 28 : 16
    const tries: [number, number][] = [
      [p.x + p.r + 6, p.y - h / 2],
      [p.x - p.r - 6 - w, p.y - h / 2],
      [p.x - w / 2, p.y - p.r - 4 - h],
      [p.x - w / 2, p.y + p.r + 4]
    ]
    let placed = false
    for (const [x, y] of tries) {
      if (hits(x, y, w, h, i)) continue
      boxes.push({ i, x, y, w, h, align: 'left' })
      placed = true
      break
    }
    if (!placed && loose.has(i)) {
      for (const [x, y] of tries) {
        if (hits(x, y, w, h, i, true)) continue
        boxes.push({ i, x, y, w, h, align: 'left', over: true })
        placed = true
        break
      }
    }
    if (!placed && forced.has(i)) {
      const x = Math.min(Math.max(2, p.x + p.r + 6), W - w - 2)
      boxes.push({ i, x, y: Math.min(Math.max(2, p.y - h / 2), H - h - 2), w, h, align: 'left', over: true })
    }
  }
  return boxes
}
