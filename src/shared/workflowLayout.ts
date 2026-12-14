// Where each box, arrow and handover marker of a workflow's chart goes (the Workflows tab's canvas, WorkflowsPanel.tsx),
// worked out from the recipe each time, in-house and small: no layout library. Pure: no React, no DOM.
//
// The chart reads top to bottom, as in the owner's picture of Evani.Workflows (2026-11-14):
//   1. The main line (the spine): from the start, at each box the first way on that isn't already on the line (a
//      decision's first answer is its usual one), down to an end. It sits in the first column, one row per box, under a
//      Start pill; its end is the Finish pill.
//   2. Side branches: a box off the main line sits in a column to the right, on the row of the box that leads to it
//      (so that arrow runs straight across), and its own next box under it. A branch that would land on a taken spot
//      moves one column further right.
//   3. Arrows run only through free space: straight down to the next row, straight across to a free box on the same
//      row, else down into the gap under the row, along it to a gap between columns (or a lane left of the main line),
//      down that gap and into the box from above. A retry (an arrow back to an earlier box, src/shared/workflow.ts
//      backEdges) is drawn dashed: out to a lane right of every box, up, and into the box's free side; it carries its
//      answer's name, or, from a box only one answer leads to, that answer's name ("If changes needed").
//   4. Handover markers (a box's or an arrow's `handover`: the owner's go-ahead is needed there) sit on the middle of
//      their arrow (a box's: on the arrow into it); the first gets a callout where it fits.
// The checks at the end (overlaps, arrowsThroughBoxes) are what tests/workflow.test.mjs holds every recipe to.

import { backEdges, edgeKey, exitsOf, type HandoverKind, type Recipe } from './workflow'

export const START_ID = '__start'

export interface BoxPlace { id: string; kind: 'start' | 'step' | 'end'; x: number; y: number; w: number; h: number; col: number; row: number }
export interface ArrowPlace {
  key: string
  from: string
  to: string
  outcome?: string
  label?: string
  back: boolean // a retry: drawn dashed
  points: [number, number][]
  labelAt?: { x: number; y: number; anchor: 'start' | 'middle' }
  handover?: HandoverKind
}
export interface MarkPlace { key: string; x: number; y: number; kind: HandoverKind; on: 'arrow' | 'box'; ref: string }
export interface CalloutPlace { x: number; y: number; w: number; h: number; mark: string }
export interface FlowLayout { boxes: BoxPlace[]; arrows: ArrowPlace[]; marks: MarkPlace[]; callout?: CalloutPlace; spine: string[]; width: number; height: number }

export interface LayoutOptions { nodeW?: number; nodeH?: number; endW?: number; endH?: number; startW?: number; colGap?: number; rowGap?: number; margin?: number; callout?: boolean }

type Graph = Pick<Recipe, 'start' | 'nodes' | 'edges'>

const LANE = 14
const LABEL_W = 116 // room right of the retry lanes for a retry's answer name
export const CALLOUT_W = 188
export const CALLOUT_H = 46

export function layoutRecipe(r: Graph, o: LayoutOptions = {}): FlowLayout {
  const nodeW = o.nodeW ?? 280
  const nodeH = o.nodeH ?? 64
  const endW = o.endW ?? 128
  const endH = o.endH ?? 36
  const startW = o.startW ?? 120
  const colGap = o.colGap ?? 76
  const rowGap = o.rowGap ?? 40
  const margin = o.margin ?? 20
  const known = new Set(r.nodes.map((n) => n.id))
  const kindOf = new Map(r.nodes.map((n) => [n.id, n.kind]))
  const back = backEdges(r)
  const edges = r.edges.filter((e) => known.has(e.from) && known.has(e.to))
  // A box's ways on in their own order: a decision's in the order of its answers.
  const ordered = (id: string) => {
    const n = r.nodes.find((x) => x.id === id)
    const ex = exitsOf({ edges }, id)
    const outs = n?.outcomes ?? []
    return outs.length ? [...ex].sort((a, b) => outs.findIndex((x) => x.key === a.outcome) - outs.findIndex((x) => x.key === b.outcome)) : ex
  }
  const forwardOf = (id: string) => ordered(id).filter((e) => !back.has(edgeKey(e)))

  // 1. The main line.
  const spine: string[] = []
  if (known.has(r.start)) {
    spine.push(r.start)
    for (let cur = r.start; kindOf.get(cur) !== 'end'; ) {
      const next = forwardOf(cur).find((e) => !spine.includes(e.to))
      if (!next) break
      spine.push(next.to)
      cur = next.to
    }
  }
  const cell = new Map<string, string>() // "col,row" -> box id
  const at = new Map<string, { col: number; row: number }>()
  const put = (id: string, col: number, row: number) => { cell.set(`${col},${row}`, id); at.set(id, { col, row }) }
  spine.forEach((id, i) => put(id, 0, i))

  // 2. Side branches.
  const freeCol = (from: number, row: number) => { let c = Math.max(1, from); while (cell.has(`${c},${row}`)) c++; return c }
  const chain = (id: string, row: number, minCol: number): void => {
    if (at.has(id)) return
    const col = freeCol(minCol, row)
    put(id, col, row)
    let first = true
    for (const e of forwardOf(id)) {
      if (at.has(e.to)) continue
      if (first) chain(e.to, row + 1, col)
      else chain(e.to, row, col + 1)
      first = false
    }
  }
  for (const id of spine) for (const e of forwardOf(id)) chain(e.to, at.get(id)!.row, 1)
  for (const n of r.nodes) if (!at.has(n.id)) chain(n.id, 0, 1) // only a broken recipe has boxes the start doesn't reach

  // 3. Geometry. Rows of only end pills are short.
  const maxCol = Math.max(0, ...[...at.values()].map((p) => p.col))
  const maxRow = Math.max(0, ...[...at.values()].map((p) => p.row))
  const rowH: number[] = []
  for (let row = 0; row <= maxRow; row++) {
    const ids = [...at.entries()].filter(([, p]) => p.row === row).map(([id]) => id)
    rowH[row] = ids.length && ids.every((id) => kindOf.get(id) === 'end') ? endH : nodeH
  }
  const startH = endH
  const rowY: number[] = []
  rowY[0] = margin + startH + rowGap
  for (let row = 1; row <= maxRow + 1; row++) rowY[row] = rowY[row - 1] + (rowH[row - 1] ?? nodeH) + rowGap
  // Lanes left of the main line, for arrows that skip rows on it.
  const pos = (id: string) => at.get(id)!
  const leftSkips = edges.filter((e) => !back.has(edgeKey(e)) && pos(e.from).col === 0 && pos(e.to).col === 0 && pos(e.to).row > pos(e.from).row + 1)
  const leftSpace = leftSkips.length ? 10 + leftSkips.length * LANE : 0
  const colX = (c: number) => margin + leftSpace + c * (nodeW + colGap)
  const boxOf = (id: string): BoxPlace => {
    const p = pos(id)
    const end = kindOf.get(id) === 'end'
    const w = end ? endW : nodeW
    const h = end ? endH : nodeH
    return { id, kind: end ? 'end' : 'step', x: colX(p.col) + (nodeW - w) / 2, y: rowY[p.row] + ((rowH[p.row] ?? nodeH) - h) / 2, w, h, col: p.col, row: p.row }
  }
  const boxes: BoxPlace[] = [...at.keys()].map(boxOf)
  const byId = new Map(boxes.map((b) => [b.id, b]))
  const start: BoxPlace = { id: START_ID, kind: 'start', x: colX(0) + (nodeW - startW) / 2, y: margin, w: startW, h: startH, col: 0, row: -1 }
  const rightOfBoxes = colX(maxCol) + nodeW
  const backList = edges.filter((e) => back.has(edgeKey(e)))
  // Upward forward arrows (a side branch joining the main line above it) also go round by a right lane.
  const upList = edges.filter((e) => !back.has(edgeKey(e)) && pos(e.to).row < pos(e.from).row)
  const loops = [...backList, ...upList]
  const laneX = new Map(loops.map((e, i) => [edgeKey(e), rightOfBoxes + 18 + i * LANE]))
  const gapBelow = (row: number) => rowY[row] + (rowH[row] ?? nodeH) + rowGap / 2
  const gapAbove = (row: number) => (row <= 0 ? margin + startH + rowGap / 2 : gapBelow(row - 1))
  const freeRight = (col: number, row: number) => { for (let c = col + 1; c <= maxCol; c++) if (cell.has(`${c},${row}`)) return false; return true }
  const freeBetween = (c1: number, c2: number, row: number) => { for (let c = c1 + 1; c < c2; c++) if (cell.has(`${c},${row}`)) return false; return true }

  // Labels: a retry from a box that only one answer leads to carries that answer's name, and that answer's own arrow
  // goes without it (the picture's "If changes needed" on the loop).
  const labelOf = (e: Recipe['edges'][number]) => {
    const n = r.nodes.find((x) => x.id === e.from)
    return e.outcome ? (n?.outcomes ?? []).find((x) => x.key === e.outcome)?.label ?? e.outcome : undefined
  }
  const movedLabel = new Map<string, string>() // retry key -> label
  const labelGone = new Set<string>() // the answer arrow whose label moved
  for (const e of backList) {
    if (labelOf(e)) continue
    const ins = edges.filter((x) => x.to === e.from && !back.has(edgeKey(x)))
    if (ins.length === 1 && ins[0].outcome) { movedLabel.set(edgeKey(e), labelOf(ins[0])!); labelGone.add(edgeKey(ins[0])) }
  }

  // 4. Arrows. First how each leaves its box, so the ones leaving from the bottom share it out.
  type How = 'down' | 'across' | 'channel' | 'channel-up' | 'loop'
  const how = new Map<string, How>()
  for (const e of edges) {
    const s = pos(e.from), t = pos(e.to)
    const k = edgeKey(e)
    if (laneX.has(k)) how.set(k, 'loop')
    else if (t.col === s.col && t.row === s.row + 1) how.set(k, 'down')
    else if (t.row === s.row && t.col > s.col && freeBetween(s.col, t.col, s.row)) how.set(k, 'across')
    else if (t.row > s.row) how.set(k, 'channel')
    else how.set(k, 'channel-up')
  }
  const loopOutRight = (e: Recipe['edges'][number]) => freeRight(pos(e.from).col, pos(e.from).row)
  const bottomExits = new Map<string, string[]>() // box -> arrow keys leaving from its bottom, in order
  const rightExits = new Map<string, string[]>()
  for (const id of at.keys()) for (const e of ordered(id)) {
    const k = edgeKey(e)
    const h = how.get(k)!
    const side = h === 'across' || (h === 'loop' && loopOutRight(e)) ? rightExits : bottomExits
    side.set(id, [...(side.get(id) ?? []), k])
  }
  const portX = (id: string, k: string) => {
    const b = byId.get(id)!
    const list = bottomExits.get(id) ?? [k]
    const i = Math.max(0, list.indexOf(k))
    const spread = Math.min(56, (b.w - 40) / Math.max(1, list.length))
    return b.x + b.w / 2 + (i - (list.length - 1) / 2) * spread
  }
  const portY = (id: string, k: string) => {
    const b = byId.get(id)!
    const list = rightExits.get(id) ?? [k]
    const i = Math.max(0, list.indexOf(k))
    return b.y + b.h / 2 + (i - (list.length - 1) / 2) * 12
  }
  const entries = new Map<string, number>() // arrows into a box's top so far
  const topIn = (id: string) => {
    const b = byId.get(id)!
    const n = entries.get(id) ?? 0
    entries.set(id, n + 1)
    return b.x + b.w / 2 + (n === 0 ? 0 : (n % 2 ? 1 : -1) * Math.ceil(n / 2) * Math.min(40, b.w / 4))
  }
  let leftLane = 0
  const channelUse = new Map<number, number>()
  const channel = (x: number) => { const n = channelUse.get(x) ?? 0; channelUse.set(x, n + 1); return x + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 6 }
  const sideIn = new Map<string, number>()

  const arrows: ArrowPlace[] = []
  // From the Start pill into the first box.
  if (byId.has(r.start)) {
    const t = byId.get(r.start)!
    arrows.push({ key: `${START_ID}>>${r.start}`, from: START_ID, to: r.start, back: false, points: [[start.x + start.w / 2, start.y + start.h], [t.x + t.w / 2, t.y]] })
    entries.set(r.start, 1)
  }
  // Main-line arrows first, so they take the middle of each box's top.
  const order = [...edges].sort((a, b) => Number(pos(b.to).col === 0 && pos(b.from).col === 0) - Number(pos(a.to).col === 0 && pos(a.from).col === 0) || pos(a.from).row - pos(b.from).row)
  for (const e of order) {
    const k = edgeKey(e)
    const h = how.get(k)!
    const s = byId.get(e.from)!, t = byId.get(e.to)!
    const sp = pos(e.from), tp = pos(e.to)
    const isBack = back.has(k)
    let pts: [number, number][]
    let label = labelGone.has(k) ? undefined : labelOf(e)
    let labelAt: ArrowPlace['labelAt']
    if (h === 'down') {
      const sx = portX(e.from, k)
      const tx = topIn(e.to)
      pts = Math.abs(sx - tx) < 0.5 ? [[sx, s.y + s.h], [tx, t.y]] : [[sx, s.y + s.h], [sx, gapBelow(sp.row)], [tx, gapBelow(sp.row)], [tx, t.y]]
      if (label) labelAt = { x: sx + 17, y: s.y + s.h + 13, anchor: 'start' } // clear of a handover marker on the line
    } else if (h === 'across') {
      const y = portY(e.from, k)
      const n = sideIn.get(e.to) ?? 0
      sideIn.set(e.to, n + 1)
      const ty = t.y + t.h / 2 + n * 10
      pts = Math.abs(y - ty) < 0.5 ? [[s.x + s.w, y], [t.x, ty]] : [[s.x + s.w, y], [(s.x + s.w + t.x) / 2, y], [(s.x + s.w + t.x) / 2, ty], [t.x, ty]]
      // Its answer's name just above the box it leads to, in the gap between rows (the middle of the line is kept for a
      // handover marker).
      if (label) labelAt = { x: t.x + 6, y: t.y - 7, anchor: 'start' }
    } else if (h === 'channel') {
      const sx = portX(e.from, k)
      const y1 = gapBelow(sp.row)
      const tx = topIn(e.to)
      if (tp.row === sp.row + 1) pts = [[sx, s.y + s.h], [sx, y1], [tx, y1], [tx, t.y]]
      else {
        const cx = tp.col === 0 && sp.col === 0
          ? colX(0) - 10 - (leftLane++) * LANE
          : channel(tp.col > sp.col ? colX(tp.col) - colGap / 2 : tp.col < sp.col ? colX(tp.col) + nodeW + colGap / 2 : colX(tp.col) - colGap / 2)
        const y2 = gapAbove(tp.row)
        pts = [[sx, s.y + s.h], [sx, y1], [cx, y1], [cx, y2], [tx, y2], [tx, t.y]]
      }
      if (label) labelAt = { x: sx + 17, y: s.y + s.h + 13, anchor: 'start' } // clear of a handover marker on the line
    } else if (h === 'channel-up') {
      // Same row, but something is in the way (or it lies to the left): under the row, then up a gap into its side.
      const sx = portX(e.from, k)
      const y1 = gapBelow(sp.row)
      const leftSide = tp.col > sp.col
      const cx = channel(leftSide ? colX(tp.col) - colGap / 2 : colX(tp.col) + nodeW + colGap / 2)
      const ty = t.y + t.h / 2
      pts = [[sx, s.y + s.h], [sx, y1], [cx, y1], [cx, ty], [leftSide ? t.x : t.x + t.w, ty]]
      if (label) labelAt = { x: sx + 17, y: s.y + s.h + 13, anchor: 'start' } // clear of a handover marker on the line
    } else {
      // A retry (or a branch joining the line above it): out to its own lane right of every box, up, and in.
      const lx = laneX.get(k)!
      const start0: [number, number][] = loopOutRight(e) ? [[s.x + s.w, portY(e.from, k)]] : [[portX(e.from, k), s.y + s.h], [portX(e.from, k), gapBelow(sp.row)]]
      const y0 = start0[start0.length - 1][1]
      let tail: [number, number][]
      if (freeRight(tp.col, tp.row)) {
        const n = sideIn.get(`${e.to}:r`) ?? 0
        sideIn.set(`${e.to}:r`, n + 1)
        const ty = t.y + t.h / 2 - 8 + n * 10
        tail = [[lx, ty], [t.x + t.w, ty]]
      } else {
        const y2 = gapAbove(tp.row)
        const tx = topIn(e.to)
        tail = [[lx, y2], [tx, y2], [tx, t.y]]
      }
      pts = [...start0, [lx, y0], ...tail]
      label = label ?? movedLabel.get(k)
      if (label) labelAt = { x: lx + 7, y: (y0 + tail[0][1]) / 2 + 4, anchor: 'start' }
    }
    arrows.push({ key: k, from: e.from, to: e.to, ...(e.outcome ? { outcome: e.outcome } : {}), ...(label ? { label } : {}), back: isBack, points: pts, ...(labelAt ? { labelAt } : {}), ...(e.handover ? { handover: e.handover } : {}) })
  }

  // 5. Handover markers: on the middle of the longest stretch of their arrow; a box's on the arrow into it.
  const longestMid = (pts: [number, number][]): [number, number] => {
    let best = 0, at0: [number, number] = pts[0]
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[i + 1]
      const len = Math.hypot(x2 - x1, y2 - y1)
      if (len > best) { best = len; at0 = [(x1 + x2) / 2, (y1 + y2) / 2] }
    }
    return at0
  }
  const marks: MarkPlace[] = []
  for (const a of arrows) if (a.handover) { const [x, y] = longestMid(a.points); marks.push({ key: `a:${a.key}`, x, y, kind: a.handover, on: 'arrow', ref: a.key }) }
  for (const n of r.nodes) {
    if (!n.handover || !byId.has(n.id)) continue
    const into = arrows.find((a) => a.to === n.id && !a.back)
    if (!into || into.handover) continue // its arrow already carries one
    const last = into.points[into.points.length - 1], prev = into.points[into.points.length - 2]
    marks.push({ key: `b:${n.id}`, x: (last[0] + prev[0]) / 2, y: (last[1] + prev[1]) / 2, kind: n.handover, on: 'box', ref: n.id })
  }

  // Size: every box, lane and label inside.
  const lanesRight = loops.length ? rightOfBoxes + 18 + loops.length * LANE + (loops.some((e) => arrows.find((a) => a.key === edgeKey(e))?.label) ? LABEL_W : 0) : rightOfBoxes
  const width = Math.max(lanesRight, ...arrows.flatMap((a) => (a.labelAt && a.labelAt.anchor === 'start' ? [a.labelAt.x + 7 * (a.label?.length ?? 0)] : []))) + margin
  const height = rowY[maxRow] + (rowH[maxRow] ?? nodeH) + margin
  const all = [start, ...boxes]

  // The first marker's callout, where it fits without covering a box, an arrow's label or the edge.
  let callout: CalloutPlace | undefined
  if (o.callout !== false) {
    // A side branch's marker first (it has room beside it, as in the picture), else the first that fits.
    const tryOrder = [...marks].sort((a, b) => Number(b.x > colX(0) + nodeW) - Number(a.x > colX(0) + nodeW))
    for (const m of tryOrder) {
      const lift = nodeH / 2 + 10 // above the box beside the marker
      const tries: [number, number][] = [[m.x + 18, m.y - CALLOUT_H - lift], [m.x + 18, m.y - CALLOUT_H - lift - 24], [m.x + 18, m.y - CALLOUT_H - 14], [m.x + 18, m.y + 14], [m.x - CALLOUT_W - 18, m.y - CALLOUT_H - 14], [m.x - CALLOUT_W - 18, m.y + 14], [m.x + 22, m.y - CALLOUT_H / 2]]
      const clear = (x: number, y: number) =>
        x >= 4 && y >= 4 && y + CALLOUT_H <= height - 4 && x + CALLOUT_W <= width - 4 &&
        !all.some((b) => x < b.x + b.w + 6 && b.x - 6 < x + CALLOUT_W && y < b.y + b.h + 6 && b.y - 6 < y + CALLOUT_H) &&
        !arrows.some((a) => a.labelAt && a.labelAt.x > x - 4 && a.labelAt.x < x + CALLOUT_W + 4 && a.labelAt.y > y - 4 && a.labelAt.y < y + CALLOUT_H + 12) &&
        !marks.some((k) => k !== m && k.x > x - 14 && k.x < x + CALLOUT_W + 14 && k.y > y - 14 && k.y < y + CALLOUT_H + 14)
      const fit = tries.find(([x, y]) => clear(x, y))
      if (fit) { callout = { x: fit[0], y: fit[1], w: CALLOUT_W, h: CALLOUT_H, mark: m.key }; break }
    }
  }
  return { boxes: all, arrows, marks, ...(callout ? { callout } : {}), spine, width, height }
}

// ---- Checks the tests and the view use ----

const inside = (b: BoxPlace, x: number, y: number, pad = 0.5) => x > b.x + pad && x < b.x + b.w - pad && y > b.y + pad && y < b.y + b.h - pad

// Boxes that overlap each other (pairs of ids).
export function overlaps(l: Pick<FlowLayout, 'boxes'>): [string, string][] {
  const out: [string, string][] = []
  for (let i = 0; i < l.boxes.length; i++) for (let j = i + 1; j < l.boxes.length; j++) {
    const a = l.boxes[i], b = l.boxes[j]
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push([a.id, b.id])
  }
  return out
}

// Arrows that run through a box that is neither their start nor their end (sampled along each segment).
export function arrowsThroughBoxes(l: Pick<FlowLayout, 'boxes' | 'arrows'>): { arrow: string; box: string }[] {
  const out: { arrow: string; box: string }[] = []
  for (const a of l.arrows) {
    for (let s = 0; s + 1 < a.points.length; s++) {
      const [x1, y1] = a.points[s], [x2, y2] = a.points[s + 1]
      const n = Math.max(2, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 4))
      for (let k = 1; k < n; k++) {
        const x = x1 + ((x2 - x1) * k) / n, y = y1 + ((y2 - y1) * k) / n
        const hit = l.boxes.find((b) => b.id !== a.from && b.id !== a.to && inside(b, x, y))
        if (hit && !out.some((o) => o.arrow === a.key && o.box === hit.id)) out.push({ arrow: a.key, box: hit.id })
      }
    }
  }
  return out
}
