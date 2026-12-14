// Where the Evani helper goes (src/renderer/src/helper/HelperLayer.tsx moves it). Pure geometry, no DOM
// (tests/helper.test.mjs): from a zipper on the window's floor, walk to the spot beside the target; a
// target higher up is reached by climbing the nearest vertical edge (the window's sides, or the bars
// between the panels) and hopping across. A 'climb' tip (a feature with no button) stays on the edge
// and points from there. Every position is the helper's top-left corner, in window pixels.

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

export type LegKind = 'walk' | 'climb' | 'hop'

export interface Leg {
  kind: LegKind
  to: Point
}

export interface Route {
  start: Point // where it climbs out of the zipper (standing on the floor)
  legs: Leg[]
  perch: Point // where it stands (or hangs) while pointing
  facing: 'left' | 'right' // which way it looks (and points) at the end
  angle: number // the pointing arm, degrees: 0 straight out, negative up (-90 straight up), positive down
  onEdge: boolean // hanging on an edge while pointing
  bubble: 'above' | 'below' | 'left' | 'right' // where "Click me" goes
}

export interface RouteInput {
  view: { w: number; h: number }
  target: Rect
  edges: readonly number[] // x of vertical edges inside the window (panel bars); the window sides are added
  size: { w: number; h: number } // the helper's box
  how: 'walk' | 'climb'
}

export const SHOULDER_Y = 92 / 164 // the pointing shoulder's height in the helper's box (helperArt.tsx)
const GAP = 6 // between the helper and the target
const FLOOR_PAD = 4
const NEAR_FLOOR = 28 // a perch this close to the floor is walked to, not climbed
const START_AWAY = 130 // how far from the climb or perch the zipper opens
const BUBBLE_ROOM = 44
const CLIMB_MIN = 72 // a climb tip hangs at least this far above the floor

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi))

export function planRoute({ view, target, edges, size, how }: RouteInput): Route {
  const floorY = view.h - size.h - FLOOR_PAD
  const maxX = view.w - size.w - 2
  const cx = target.x + target.w / 2
  const cy = target.y + target.h / 2
  const allEdges = [0, view.w, ...edges.filter((e) => e > 0 && e < view.w)]

  // Which side of the target to stand on: towards the middle of the window when there is room.
  const roomRight = target.x + target.w + GAP + size.w <= view.w - 2
  const roomLeft = target.x - GAP - size.w >= 2
  const side: 'right' | 'left' | 'below' = cx < view.w / 2 ? (roomRight ? 'right' : roomLeft ? 'left' : 'below') : roomLeft ? 'left' : roomRight ? 'right' : 'below'

  // The edge to climb: the one nearest the spot beside the target.
  const near = (x: number): number => allEdges.reduce((best, e) => (Math.abs(e - x) < Math.abs(best - x) ? e : best), allEdges[0])
  // Hanging on edge e, on the side towards x.
  const hangX = (e: number, x: number): number => (e <= 0 ? 2 : e >= view.w ? maxX : x >= e ? clamp(e + 2, 2, maxX) : clamp(e - size.w - 2, 2, maxX))

  let perch: Point
  let onEdge = false
  if (how === 'climb') {
    const e = near(side === 'left' ? target.x : side === 'right' ? target.x + target.w : cx)
    // Always up the edge, even for a spot near the floor: then it hangs a little above and points down.
    perch = { x: hangX(e, cx), y: clamp(Math.min(cy - size.h * SHOULDER_Y, floorY - CLIMB_MIN), 2, floorY) }
    onEdge = perch.y < floorY - NEAR_FLOOR
  } else if (side === 'below') {
    perch = { x: clamp(cx - size.w / 2, 2, maxX), y: clamp(target.y + target.h + GAP, 2, floorY) }
  } else {
    const x = side === 'right' ? target.x + target.w + GAP : target.x - GAP - size.w
    perch = { x: clamp(x, 2, maxX), y: clamp(cy - size.h * SHOULDER_Y, 2, floorY) }
  }

  const legs: Leg[] = []
  let start: Point
  const away = (x: number): number => {
    // Open the zipper towards the middle of the window, inside it.
    const dir = x + size.w / 2 < view.w / 2 ? 1 : -1
    const s = x + dir * START_AWAY
    return clamp(s >= 2 && s <= maxX ? s : x - dir * START_AWAY, 2, maxX)
  }
  if (perch.y >= floorY - NEAR_FLOOR) {
    perch = { ...perch, y: floorY }
    start = { x: away(perch.x), y: floorY }
    legs.push({ kind: 'walk', to: perch })
  } else {
    const e = how === 'climb' && onEdge ? null : near(perch.x + size.w / 2)
    const climbX = e === null ? perch.x : hangX(e, perch.x)
    start = { x: away(climbX), y: floorY }
    legs.push({ kind: 'walk', to: { x: climbX, y: floorY } })
    legs.push({ kind: 'climb', to: { x: climbX, y: perch.y } })
    if (Math.abs(climbX - perch.x) > 4) legs.push({ kind: 'hop', to: perch })
    else onEdge = true
  }

  // Point from the shoulder at the target's middle. Facing: towards it.
  const shoulder = { x: perch.x + size.w / 2, y: perch.y + size.h * SHOULDER_Y }
  const facing: 'left' | 'right' = cx < shoulder.x ? 'left' : 'right'
  const dx = Math.max(8, Math.abs(cx - shoulder.x))
  const angle = clamp(Math.round((Math.atan2(cy - shoulder.y, dx) * 180) / Math.PI), -100, 45)
  const bubble: Route['bubble'] = perch.y >= BUBBLE_ROOM ? 'above' : facing === 'left' ? (perch.x + size.w + 110 < view.w ? 'right' : 'below') : perch.x > 110 ? 'left' : 'below'
  return { start, legs, perch, facing, angle, onEdge, bubble }
}

// How long each leg takes (walking is quicker than climbing; a hop is a short arc).
export function legMs(from: Point, leg: Leg): number {
  const d = Math.hypot(leg.to.x - from.x, leg.to.y - from.y)
  if (leg.kind === 'hop') return clamp(260 + d * 1.1, 320, 900)
  const speed = leg.kind === 'walk' ? 0.24 : 0.17 // px per ms
  return clamp(d / speed, 0, 2600)
}
