// Where a tour's callout goes next to the spotlighted control (components/Tours.tsx):
// pure geometry, so the tests can check it (tests/tourPlace.test.mjs). Everything is in
// the overlay's own pixels.

export interface Box {
  x: number
  y: number
  w: number
  h: number
}
export type Side = 'right' | 'left' | 'bottom' | 'top' | 'inside'

export interface Placement {
  x: number
  y: number
  side: Side
  // Where the little pointer sits along the callout's edge facing the target (px from its start).
  arrow: number
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

// `target` is the spotlight (already padded). The callout goes on the side with the most
// room that fits it whole, never off the window; if none fits (a control as big as the
// window) it sits inside the window, near the bottom, with no pointer.
export function placeCallout(target: Box, size: { w: number; h: number }, view: { w: number; h: number }, gap = 14, margin = 12): Placement {
  const room: Record<Exclude<Side, 'inside'>, number> = {
    right: view.w - (target.x + target.w) - margin,
    left: target.x - margin,
    bottom: view.h - (target.y + target.h) - margin,
    top: target.y - margin
  }
  const need = (side: keyof typeof room): number => (side === 'left' || side === 'right' ? size.w + gap : size.h + gap)
  const order = (['right', 'bottom', 'left', 'top'] as const).filter((s) => room[s] >= need(s)).sort((a, b) => room[b] - room[a])
  const maxX = Math.max(margin, view.w - size.w - margin)
  const maxY = Math.max(margin, view.h - size.h - margin)
  const side = order[0]
  if (!side) {
    return { x: clamp(target.x + target.w / 2 - size.w / 2, margin, maxX), y: maxY, side: 'inside', arrow: 0 }
  }
  const cx = target.x + target.w / 2
  const cy = target.y + target.h / 2
  let x: number
  let y: number
  if (side === 'right') {
    x = target.x + target.w + gap
    y = clamp(cy - size.h / 2, margin, maxY)
  } else if (side === 'left') {
    x = target.x - gap - size.w
    y = clamp(cy - size.h / 2, margin, maxY)
  } else if (side === 'bottom') {
    x = clamp(cx - size.w / 2, margin, maxX)
    y = target.y + target.h + gap
  } else {
    x = clamp(cx - size.w / 2, margin, maxX)
    y = target.y - gap - size.h
  }
  const arrow = side === 'left' || side === 'right' ? clamp(cy - y, 20, size.h - 20) : clamp(cx - x, 20, size.w - 20)
  return { x, y, side, arrow }
}

// Whether two boxes differ by more than half a pixel (so a still target causes no update).
export const boxMoved = (a: Box | null, b: Box | null): boolean =>
  !a || !b || Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.w - b.w) > 0.5 || Math.abs(a.h - b.h) > 0.5

// A small card hanging under a control (the first-open tab cards, components/TabCards.tsx): just below it,
// lined up with its middle but kept inside the window. With no room below, the usual placement.
export function placeBelow(target: Box, size: { w: number; h: number }, view: { w: number; h: number }, gap = 10, margin = 12): Placement {
  const maxX = Math.max(margin, view.w - size.w - margin)
  const y = target.y + target.h + gap
  if (y + size.h > view.h - margin) return placeCallout(target, size, view, gap, margin)
  const x = clamp(target.x + target.w / 2 - size.w / 2, margin, maxX)
  return { x, y, side: 'bottom', arrow: clamp(target.x + target.w / 2 - x, 20, size.w - 20) }
}
