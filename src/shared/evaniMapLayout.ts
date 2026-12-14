// Evani.Map's picture: where each dot goes (docs/evani-map.md, "The picture"). A calm layout written here, with no
// layout package: the recipe is d3-force's documented one (collide, link and x/y forces from a sunflower start, a fixed
// number of steps; ISC, ideas only, no code copied).
//
//   - every dot has its real radius, and no two dots are closer than r1 + r2 + a gap;
//   - the springs pull only along each group's strongest 2-3 links, scored by weight against the two groups' sizes,
//     so one busy hub doesn't pull everything into a ball;
//   - a weak pull to the middle per dot, shaped by the stage's width to height, so a wide stage is used;
//   - a fixed number of steps from the same sunflower start, then collide-only passes until nothing overlaps;
//   - a few far-off dots are brought in to the rest (a percentile fit), never the whole picture shrunk for them;
//   - groups with no links at all are parked in a tidy row under the rest ("on their own");
//   - the biggest dots, which are always named, keep room to their right for their name: other dots and names move away.
// The same data always gives the same picture: no randomness, a fixed order, a fixed number of steps.
// Places come back in a frame `aspect` wide and 1 high, centred on 0, with each dot's radius in the same units.
// Electron-free; tests/evaniMapLayout.test.mjs (the real 90 groups of this project: tests/fixtures/evaniMapRealGroups.json).

export interface LayoutNode {
  /** What sets its size: its share of what the project leans on (the card's share). */
  share: number
  /** Its file count: a link is scored against the two groups' sizes. */
  files: number
  /** How long its name is, in letters: the biggest dots keep room beside them for it. */
  name?: number
}
export interface LayoutLink {
  a: number
  b: number
  w: number
}
export interface LayoutPlace {
  x: number
  y: number
  r: number
  /** No links at all: parked in the row under the rest. */
  alone: boolean
}

/** The stage the layout is made for: twice as wide as high (the tab's picture is about that shape). */
export const LAYOUT_ASPECT = 2
/** Smallest and biggest dot radius, in stage heights: the biggest a few times the smallest (sqrt of the share). */
export const DOT_R_MIN = 0.02
export const DOT_R_MAX = 0.056
const GAP = 0.012 // the least room between two dots, in stage heights
/** How many of the biggest dots are always named (the tab names the same ones). */
export const NAMED_DOTS = 14
// A name's room in the fitted stage (1 high), at the tab's usual picture height (about 440 px): a letter of the 12 px
// name, the two lines' height, and the gap between the dot and its name.
const NAME_LETTER = 0.0165
const NAME_H = 0.072
const NAME_GAP = 0.014

/** A dot's radius for its share: area grows with the share, between DOT_R_MIN and DOT_R_MAX. */
export function dotRadius(share: number, biggest: number, rMin = DOT_R_MIN, rMax = DOT_R_MAX): number {
  const t = biggest > 0 && share > 0 ? Math.sqrt(Math.min(1, share / biggest)) : 0
  return rMin + (rMax - rMin) * t
}

/**
 * Each dot's strongest links, at most `k` per dot, scored by weight against the two groups' sizes (a link between two
 * small groups that use each other a lot counts more than a thin one to a huge hub). Indexes into `links`, strongest first.
 */
export function strongestLinks(nodes: readonly Pick<LayoutNode, 'files'>[], links: readonly LayoutLink[], k = 3): number[] {
  const score = links.map((l) => (l.a === l.b || !nodes[l.a] || !nodes[l.b] ? -1 : l.w / Math.sqrt(Math.max(1, nodes[l.a].files) * Math.max(1, nodes[l.b].files))))
  const per = new Map<number, number[]>()
  links.forEach((l, i) => {
    if (score[i] < 0) return
    for (const end of [l.a, l.b]) {
      const list = per.get(end) ?? []
      list.push(i)
      per.set(end, list)
    }
  })
  const keep = new Set<number>()
  for (const list of per.values()) {
    list.sort((x, y) => score[y] - score[x] || x - y)
    for (const i of list.slice(0, k)) keep.add(i)
  }
  return [...keep].sort((x, y) => score[y] - score[x] || x - y)
}

const round5 = (v: number): number => Math.round(v * 100_000) / 100_000

export function calmLayout(nodes: readonly LayoutNode[], links: readonly LayoutLink[], o: { aspect?: number; steps?: number } = {}): LayoutPlace[] {
  const n = nodes.length
  if (!n) return []
  const aspect = o.aspect ?? LAYOUT_ASPECT
  const steps = o.steps ?? 300
  const biggest = nodes.reduce((m, d) => Math.max(m, d.share), 0)
  const r = nodes.map((d) => dotRadius(d.share, biggest))
  const linked = new Array<boolean>(n).fill(false)
  for (const l of links) {
    if (l.a === l.b || l.a < 0 || l.b < 0 || l.a >= n || l.b >= n) continue
    linked[l.a] = linked[l.b] = true
  }
  if (n === 1) return [{ x: 0, y: 0, r: r[0], alone: !linked[0] }]

  // The springs: each dot's strongest 2-3 links only, their pull by score (the strongest pulls hardest).
  const strong = strongestLinks(nodes, links, 3).map((i) => links[i])
  const maxScore = strong.reduce((m, l) => Math.max(m, l.w / Math.sqrt(Math.max(1, nodes[l.a].files) * Math.max(1, nodes[l.b].files))), 0) || 1
  const springs = strong.map((l) => ({ a: l.a, b: l.b, k: 0.25 + 0.75 * Math.sqrt(l.w / Math.sqrt(Math.max(1, nodes[l.a].files) * Math.max(1, nodes[l.b].files)) / maxScore) }))
  const springCount = new Array<number>(n).fill(0)
  for (const s of springs) {
    springCount[s.a]++
    springCount[s.b]++
  }

  // The linked dots, biggest first, start on a sunflower stretched to the stage (the biggest in the middle).
  const order = nodes.map((_, i) => i).filter((i) => linked[i]).sort((a, b) => nodes[b].share - nodes[a].share || a - b)
  const m = order.length
  const x = new Float64Array(n)
  const y = new Float64Array(n)
  const vx = new Float64Array(n)
  const vy = new Float64Array(n)
  order.forEach((i, k) => {
    const rr = Math.sqrt((k + 0.5) / m)
    const t = k * 2.399963229728653
    x[i] = rr * Math.cos(t) * 0.42 * aspect
    y[i] = rr * Math.sin(t) * 0.42
  })

  // How far apart the dots want to be: the room each has if the linked ones share the stage's middle.
  const room = Math.sqrt((0.7 * aspect * 0.8) / Math.max(1, m))
  const dotsOnly = (strength: number): number => {
    let worst = 0
    for (let p = 0; p < m; p++) {
      const i = order[p]
      for (let q = p + 1; q < m; q++) {
        const j = order[q]
        let ex = x[j] - x[i]
        let ey = y[j] - y[i]
        const want = r[i] + r[j] + GAP
        let d2 = ex * ex + ey * ey
        if (d2 >= want * want) continue
        if (d2 < 1e-12) {
          ex = 1e-4 * (((p * 7 + q) % 5) - 2 || 1)
          ey = 1e-4 * (((p + q * 3) % 7) - 3 || 1)
          d2 = ex * ex + ey * ey
        }
        const d = Math.sqrt(d2)
        worst = Math.max(worst, want - d)
        const push = ((want - d) / d) * strength
        // The smaller dot moves more, as d3's collide does.
        const wi = (r[j] * r[j]) / (r[i] * r[i] + r[j] * r[j])
        x[i] -= ex * push * wi
        y[i] -= ey * push * wi
        x[j] += ex * push * (1 - wi)
        y[j] += ey * push * (1 - wi)
      }
    }
    return worst
  }
  const collide = dotsOnly

  for (let step = 0; step < steps; step++) {
    const alpha = Math.max(0.002, Math.pow(0.001, step / steps)) // 1 down to about 0.001, as d3's cooling does
    // Everything pushes everything apart a little (fades with distance), so the middle doesn't pack.
    for (let p = 0; p < m; p++) {
      const i = order[p]
      for (let q = p + 1; q < m; q++) {
        const j = order[q]
        const ex = x[j] - x[i]
        const ey = y[j] - y[i]
        const d2 = Math.max(ex * ex + ey * ey, 1e-6)
        if (d2 > 0.36) continue // farther than 0.6 of the height: no push
        const f = (alpha * 0.1 * room * room) / d2
        vx[i] -= ex * f
        vy[i] -= ey * f
        vx[j] += ex * f
        vy[j] += ey * f
      }
    }
    // The springs pull to their rest length: the two radii, a gap and some room.
    for (const s of springs) {
      const ex = x[s.b] - x[s.a]
      const ey = y[s.b] - y[s.a]
      const d = Math.sqrt(ex * ex + ey * ey) || 1e-6
      const rest = r[s.a] + r[s.b] + GAP + room * 0.25
      const f = ((d - rest) / d) * alpha * 0.32 * s.k
      const ba = springCount[s.b] / (springCount[s.a] + springCount[s.b])
      vx[s.a] += ex * f * ba
      vy[s.a] += ey * f * ba
      vx[s.b] -= ex * f * (1 - ba)
      vy[s.b] -= ey * f * (1 - ba)
    }
    // A weak pull to the middle, weaker sideways: the picture fills a wide stage.
    for (const i of order) {
      vx[i] -= x[i] * alpha * 0.08 * (1 / aspect)
      vy[i] -= y[i] * alpha * 0.08
    }
    for (const i of order) {
      vx[i] *= 0.6
      vy[i] *= 0.6
      x[i] += vx[i]
      y[i] += vy[i]
    }
    collide(0.7)
  }

  // A few far-off dots come in to the rest: beyond 1.2x the 90th-percentile reach (in stage shape), they are pulled in.
  if (m > 8) {
    const reach = order.map((i) => Math.hypot(x[i] / aspect, y[i]))
    const sorted = [...reach].sort((a, b) => a - b)
    const limit = sorted[Math.floor(0.9 * (sorted.length - 1))] * 1.2
    order.forEach((i, k) => {
      if (reach[k] > limit && reach[k] > 0) {
        x[i] *= limit / reach[k]
        y[i] *= limit / reach[k]
      }
    })
  }
  // Then nothing overlaps: collide-only passes until the worst overlap is gone.
  for (let pass = 0; pass < 600; pass++) if (collide(1) < 1e-7) break

  // Fit the linked dots to the stage: stretch to its shape (only ever spreading dots apart), then scale it all to fit.
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const i of order) {
    minX = Math.min(minX, x[i] - r[i])
    maxX = Math.max(maxX, x[i] + r[i])
    minY = Math.min(minY, y[i] - r[i])
    maxY = Math.max(maxY, y[i] + r[i])
  }
  if (!m) minX = maxX = minY = maxY = 0
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const w = Math.max(maxX - minX, 1e-6)
  const h = Math.max(maxY - minY, 1e-6)
  // The row of dots on their own, under the rest, as many rows as they need.
  const alone = nodes.map((_, i) => i).filter((i) => !linked[i]).sort((a, b) => nodes[b].share - nodes[a].share || a - b)
  const rows: number[][] = []
  {
    let row: number[] = []
    let used = 0
    const width = aspect * 0.92
    for (const i of alone) {
      const need = 2 * r[i] + GAP * 2.4
      if (row.length && used + need > width) {
        rows.push(row)
        row = []
        used = 0
      }
      row.push(i)
      used += need
    }
    if (row.length) rows.push(row)
  }
  const rowH = rows.map((row) => 2 * Math.max(...row.map((i) => r[i])) + GAP * 3.5)
  const stripH = rows.length ? rowH.reduce((s, v) => s + v, 0) + GAP * 4 : 0
  const stageH = 1 - stripH
  // Stretch the linked part toward the stage's shape (never squeezing: overlap stays impossible).
  const sx = Math.max(1, (aspect / stageH) * (h / w))
  const sy = Math.max(1, (stageH / aspect) * (w / h))
  const stretchedW = w * sx
  const stretchedH = h * sy
  const scale = m ? Math.min(aspect / stretchedW, stageH / stretchedH) : 1
  const out: LayoutPlace[] = nodes.map((_, i) => ({ x: 0, y: 0, r: r[i], alone: !linked[i] }))
  const top = -0.5
  // (A stretch moves centres, not radii: radii scale with the fit, the gaps can only grow.)
  const X = new Float64Array(n)
  const Y = new Float64Array(n)
  const R = new Float64Array(n)
  for (const i of order) {
    X[i] = (x[i] - cx) * sx * scale
    Y[i] = top + stageH / 2 + (y[i] - cy) * sy * scale
    R[i] = r[i] * scale
  }
  roomForNames(order, nodes, X, Y, R, { aspect, top, bottom: top + stageH, gap: GAP * scale })
  for (const i of order) out[i] = { x: round5(X[i]), y: round5(Y[i]), r: round5(R[i]), alone: false }
  // The scale is the same for the row on its own, so every dot keeps one meaning for its size.
  let rowTop = top + stageH + GAP * 4 * scale
  rows.forEach((row, k) => {
    const rh = rowH[k] * scale
    const widths = row.map((i) => 2 * r[i] * scale + GAP * 2.4 * scale)
    const total = widths.reduce((s, v) => s + v, 0)
    let at = -total / 2
    row.forEach((i, j) => {
      out[i] = { x: round5(at + widths[j] / 2), y: round5(rowTop + rh / 2), r: round5(r[i] * scale), alone: true }
      at += widths[j]
    })
    rowTop += rh
  })
  return out
}

/**
 * The biggest dots are always named, to their right (or their left at the right edge): after the fit, other dots are
 * moved out of each name's box and two names never share a line, a few gentle passes; then dots never overlap and all
 * stay on the stage. Works in the fitted stage (`aspect` wide, 1 high).
 */
function roomForNames(order: readonly number[], nodes: readonly LayoutNode[], X: Float64Array, Y: Float64Array, R: Float64Array, o: { aspect: number; top: number; bottom: number; gap: number }): void {
  const named = order.slice(0, NAMED_DOTS).filter((i) => (nodes[i].name ?? 0) > 0)
  const half = o.aspect / 2
  const clamp = (i: number): void => {
    X[i] = Math.min(half - R[i], Math.max(-half + R[i], X[i]))
    Y[i] = Math.min(o.bottom - R[i], Math.max(o.top + R[i], Y[i]))
  }
  const boxOf = (i: number): { x: number; y: number; w: number; h: number } => {
    const w = Math.min(28, nodes[i].name as number) * NAME_LETTER + 0.01
    const right = X[i] + R[i] + NAME_GAP
    const x = right + w <= half ? right : X[i] - R[i] - NAME_GAP - w
    return { x, y: Y[i] - NAME_H / 2, w, h: NAME_H }
  }
  const dots = (strength: number): number => {
    let worst = 0
    for (let p = 0; p < order.length; p++)
      for (let q = p + 1; q < order.length; q++) {
        const i = order[p]
        const j = order[q]
        const ex = X[j] - X[i] || 1e-6 * (((p + q) % 3) - 1 || 1)
        const ey = Y[j] - Y[i]
        const want = R[i] + R[j] + o.gap
        const d2 = ex * ex + ey * ey
        if (d2 >= want * want) continue
        const d = Math.sqrt(d2) || 1e-6
        worst = Math.max(worst, want - d)
        const push = ((want - d) / d) * strength
        const wi = (R[j] * R[j]) / (R[i] * R[i] + R[j] * R[j])
        X[i] -= ex * push * wi
        Y[i] -= ey * push * wi
        X[j] += ex * push * (1 - wi)
        Y[j] += ey * push * (1 - wi)
      }
    return worst
  }
  for (let pass = 0; pass < 240; pass++) {
    let worst = 0
    const boxes = named.map(boxOf)
    named.forEach((i, k) => {
      const b = boxes[k]
      for (const j of order) {
        if (j === i) continue
        const nx = Math.max(b.x, Math.min(X[j], b.x + b.w))
        const ny = Math.max(b.y, Math.min(Y[j], b.y + b.h))
        let ex = X[j] - nx
        let ey = Y[j] - ny
        let d = Math.hypot(ex, ey)
        const want = R[j] + 0.004
        if (d >= want) continue
        if (d < 1e-9) {
          // Its middle is inside the name: out by the nearer of the top and the bottom.
          const up = Y[j] - b.y
          const down = b.y + b.h - Y[j]
          ex = 0
          ey = up < down ? -1 : 1
          d = 0
          const by = (up < down ? up : down) + want
          worst = Math.max(worst, by)
          Y[j] += ey * by * 0.7
          Y[i] -= ey * by * 0.15
          continue
        }
        const by = want - d
        worst = Math.max(worst, by)
        X[j] += (ex / d) * by * 0.7
        Y[j] += (ey / d) * by * 0.7
        X[i] -= (ex / d) * by * 0.15
        Y[i] -= (ey / d) * by * 0.15
      }
      // Two names: apart up and down.
      for (let m = 0; m < k; m++) {
        const a = boxes[m]
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        if (ox <= 0 || oy <= -0.004) continue
        const by = (oy + 0.004) / 2
        worst = Math.max(worst, by)
        const s = Y[i] >= Y[named[m]] ? 1 : -1
        Y[i] += s * by
        Y[named[m]] -= s * by
      }
    })
    worst = Math.max(worst, dots(0.8))
    for (const i of order) clamp(i)
    if (worst < 1e-5) break
  }
  // Whatever the names needed, dots never overlap and stay on the stage.
  for (let pass = 0; pass < 400; pass++) {
    const worst = dots(1)
    for (const i of order) clamp(i)
    if (worst < 1e-7) break
  }
}

/** The project area a group belongs to, from its name ("src/shared · milestones" is in "src/shared"): the dot's colour. */
export function areaOf(label: string): string {
  const where = String(label ?? '').split(' · ')[0].trim()
  if (!where || where === 'project folder') return 'project folder'
  const parts = where.split('/').filter(Boolean)
  if (parts[0] === 'src' && parts[1] && parts[1] !== 'renderer') return `src/${parts[1]}`
  if (parts[0] === 'src' && parts[1] === 'renderer') return 'src/renderer'
  return parts[0]
}

/** How long a group's name reads in the picture, in letters: its big line (after " · ") or its smaller area line. */
export function nameLetters(label: string): number {
  const s = String(label ?? '')
  const k = s.indexOf(' · ')
  const name = k >= 0 ? s.slice(k + 3) : s
  return Math.ceil(Math.max(name.length, areaOf(s).length * 0.88))
}
