// Evani.Map's "AI reading" sparks (docs/evani-map.md, "AI reading"): the live picture's model and its one frame loop.
// The model is adapted from force-graph's particles (vasturiano, MIT, https://github.com/vasturiano/force-graph): a short
// list of live sparks, each with the line it travels, its progress 0..1 and its colour, made once per read and dropped
// when it arrives, placed with the same curve the line is drawn with. Written here; no code copied. How it reads is from
// Kiali, Vizceral and the GitHub globe (ideas only): one meaning only ("a helper is reading here"); on arrival a ring
// that grows and fades, then a glow fading over about 1.8 s; bursts merged (a group read 300 times lights once,
// brighter, never 300 sparks); ease-out motion; at most 120 sparks at once and 3 on one line.
//
// The loop (createSparkOverlay) runs only while the switch is on, the tab is in view, the window is shown and
// something is still live; otherwise no frame is asked for at all and the overlay is cleared.
// Electron-free and DOM-free (the frame source is passed in); tests/evaniMapSparks.test.mjs.

export interface SparkRead {
  /** The dot it lights (an index into the picture's dots). */
  dot: number
  path: string
  helper: { id: string; name: string }
  count: number
}
export interface Spark {
  /** Where it starts: the dot the same helper read before, or null (it flies in from just outside the dot). */
  from: number | null
  to: number
  start: number
  dur: number
  colour: number // an index into SPARK_COLOURS
  /** For a spark with no dot to start from: the side it comes in from, 0..2π. */
  angle: number
}
export interface Glow {
  /** When it was last lit and how bright (0..1). */
  at: number
  level: number
  /** When its ring burst starts (when the spark arrives). */
  ringAt: number
  path: string
  helper: string
  count: number
  colour: number
}

export const SPARK_MAX = 120
export const SPARK_PER_LINE = 3
export const GLOW_MS = 1800
export const RING_MS = 700
/** Dark, saturated colours that hold on a light background (purple first, then amber, teal, rose), one per helper. */
export const SPARK_COLOURS: readonly [number, number, number][] = [
  [109, 40, 217],
  [180, 83, 9],
  [15, 118, 110],
  [190, 18, 60]
]

/** Ease-out: fast away, settling in (each frame covers less of what is left). */
export const easeOut = (t: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3)

const hash = (s: string): number => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

export interface SparkField {
  sparks: Spark[]
  glows: Map<number, Glow>
  /** New reads (one slot's): a spark each from the helper's last dot, and a glow on the dot. */
  add(reads: readonly SparkRead[], now: number, o?: { travel?: boolean }): void
  /** Drop what has arrived or faded. */
  prune(now: number): void
  /** Anything still moving or glowing. */
  live(now: number): boolean
  /** How bright a dot glows now (0..1), with its ring's progress (0..1, or -1 when no ring shows). */
  glowOf(dot: number, now: number): { level: number; ring: number } | null
  clear(): void
}

export function createSparkField(o: { max?: number; perLine?: number } = {}): SparkField {
  const max = o.max ?? SPARK_MAX
  const perLine = o.perLine ?? SPARK_PER_LINE
  let sparks: Spark[] = []
  const glows = new Map<number, Glow>()
  const lastDot = new Map<string, number>() // helper id -> the dot it read last
  const colours = new Map<string, number>()
  const colourOf = (helper: string): number => {
    let c = colours.get(helper)
    if (c === undefined) {
      c = colours.size % SPARK_COLOURS.length
      colours.set(helper, c)
    }
    return c
  }
  const field: SparkField = {
    get sparks() {
      return sparks
    },
    glows,
    add(reads, now, a = {}) {
      const travel = a.travel !== false
      for (const r of reads) {
        if (!Number.isInteger(r.dot) || r.dot < 0) continue
        const colour = colourOf(r.helper.id)
        const from = lastDot.get(r.helper.id)
        lastDot.set(r.helper.id, r.dot)
        const count = Math.max(1, Math.floor(r.count) || 1)
        const dur = travel ? (from !== undefined && from !== r.dot ? 760 : 520) : 0
        // A burst is one brighter glow: brighter with more reads, never more than full.
        const had = glows.get(r.dot)
        const gain = 0.45 + 0.12 * Math.log2(count)
        glows.set(r.dot, {
          at: now,
          level: Math.min(1, (had ? Math.max(0, had.level * (1 - (now - had.at) / GLOW_MS)) : 0) + gain),
          ringAt: now + dur,
          path: r.path,
          helper: r.helper.name,
          count: (had && now - had.at < GLOW_MS ? had.count : 0) + count,
          colour
        })
        if (!travel) continue
        const fromDot = from !== undefined && from !== r.dot ? from : null
        // Caps: three on one line, 120 in all (the oldest go first).
        const onLine = sparks.filter((s) => s.to === r.dot && s.from === fromDot)
        if (onLine.length >= perLine) continue
        sparks.push({ from: fromDot, to: r.dot, start: now, dur, colour, angle: (hash(`${r.helper.id}|${r.dot}`) % 628) / 100 })
        if (sparks.length > max) sparks = sparks.slice(sparks.length - max)
      }
    },
    prune(now) {
      sparks = sparks.filter((s) => now < s.start + s.dur)
      for (const [dot, g] of glows) if (now > Math.max(g.at, g.ringAt) + GLOW_MS) glows.delete(dot)
    },
    live(now) {
      field.prune(now)
      return sparks.length > 0 || glows.size > 0
    },
    glowOf(dot, now) {
      const g = glows.get(dot)
      if (!g) return null
      const since = now - Math.max(g.at, g.ringAt)
      const fade = since <= 0 ? 1 : Math.max(0, 1 - since / GLOW_MS)
      const ringT = (now - g.ringAt) / RING_MS
      return { level: g.level * fade, ring: ringT >= 0 && ringT <= 1 ? ringT : -1 }
    },
    clear() {
      sparks = []
      glows.clear()
      lastDot.clear()
    }
  }
  return field
}

export interface SparkOverlay {
  field: SparkField
  setOn(on: boolean): void
  /** The tab is in view and the window is shown. */
  setVisible(visible: boolean): void
  setReducedMotion(reduced: boolean): void
  reads(reads: readonly SparkRead[]): void
  /** A frame is asked for (the loop is running). */
  running(): boolean
  stop(): void
}

/**
 * The one frame loop. `draw(now)` paints the overlay from the field; `clear()` empties it. Frames are asked for only
 * while on, visible and live; reads that come while off or hidden are dropped (they are live, not a replay). Under
 * reduced motion nothing travels: the glow is drawn once, held, and cleared after it fades, with no loop.
 */
export function createSparkOverlay(o: {
  raf: (fn: (now: number) => void) => number
  caf: (id: number) => void
  now: () => number
  draw: (now: number) => void
  clear: () => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
}): SparkOverlay {
  const field = createSparkField()
  let on = false
  let visible = false
  let reduced = false
  let frame: number | null = null
  let still: unknown = null
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = o.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const halt = (): void => {
    if (frame !== null) o.caf(frame)
    frame = null
    if (still !== null) clearTimer(still)
    still = null
  }
  const tick = (now: number): void => {
    frame = null
    if (!on || !visible) return
    const t = o.now()
    if (!field.live(t)) {
      o.clear()
      return
    }
    o.draw(t)
    frame = o.raf(tick)
  }
  const wake = (): void => {
    if (!on || !visible) return
    if (reduced) {
      // A still picture: drawn now, cleared when the glow has gone. No loop.
      const t = o.now()
      o.draw(t)
      if (still !== null) clearTimer(still)
      still = setTimer(() => {
        still = null
        field.prune(o.now())
        if (field.live(o.now())) wake()
        else o.clear()
      }, GLOW_MS + 50)
      return
    }
    if (frame === null) frame = o.raf(tick)
  }
  const off = (): void => {
    halt()
    field.clear()
    o.clear()
  }
  return {
    field,
    setOn(v) {
      on = v
      if (!on) off()
    },
    setVisible(v) {
      visible = v
      if (!visible) off()
    },
    setReducedMotion(v) {
      reduced = v
    },
    reads(reads) {
      if (!on || !visible || !reads.length) return
      field.add(reads, o.now(), { travel: !reduced })
      wake()
    },
    running: () => frame !== null,
    stop: off
  }
}
