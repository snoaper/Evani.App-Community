// How an export's frames get made without losing work: a StageRunner takes every picture from a
// hidden stage and, when a picture fails or the stage stops answering (its page process died or
// hung), loads a fresh stage and takes the same frame again; it also swaps in a fresh stage every
// RECYCLE_FRAMES pictures so a long export never runs one page for hours. runSegments runs the
// segment workers of a parallel export (src/shared/motionSegments.ts) at the same time: a worker
// that still fails is redone alone on a fresh stage while the finished ones are kept, and one that
// fails for good stops all the others before the error comes back. No DOM and no encoders here
// (the exporter brings those), so tests/motionSegmentPool.test.mjs runs it with fake stages.

import type { StageClient } from './stageClient'
import type { SegmentRange } from '../../../shared/motionSegments'

export interface StageHandle {
  client: StageClient
  close(): void
}
// Opens a hidden stage for worker `slot`: 0 is the usual address, 1.. the segment addresses.
export type OpenStage = (slot: number) => StageHandle

export const CAPTURE_TRIES = 4 // per frame: the first try, then up to 3 on freshly loaded stages
export const RECYCLE_FRAMES = 1500
export const MAX_RELOADS = 12 // per worker, recycling not counted
export const SEGMENT_TRIES = 2 // a segment that still fails is redone alone once
// A stage that stops answering (its page process died: on 2026-12-08 they died of memory ten times and were
// reloaded each time, growing again) is reloaded once; the second time the export ends (SectionCrashed).
export const CRASH_LIMIT = 2

export const stopped = (): DOMException => new DOMException('Export stopped.', 'AbortError')
export const isAbort = (e: unknown): boolean => e instanceof DOMException && e.name === 'AbortError'

// A section's stage stopped answering twice: the export ends (the caller says why in plain words).
export class SectionCrashed extends Error {
  constructor(detail: string) {
    super(`A part of the export stopped answering twice: ${detail}`)
    this.name = 'SectionCrashed'
  }
}
// The export was ended because the computer ran short of memory (SegmentControl.stop).
export class MemoryStop extends Error {
  constructor() {
    super('The computer ran short of memory.')
    this.name = 'MemoryStop'
  }
}
// This worker was asked to stop so fewer sections run (SegmentControl.shed): its piece goes back to the others.
class Shed extends Error {
  constructor() {
    super('Fewer sections now.')
    this.name = 'Shed'
  }
}
// The page didn't answer (it died or hung), as opposed to the scene's own error, which a reload can't mend.
export const isNoAnswer = (e: unknown): boolean => e instanceof Error && (e.name === 'StageNoAnswer' || /^The scene didn’t (load again|finish loading in time)/.test(e.message))

// The promise, or "Export stopped." as soon as the signal says so.
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(stopped())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(stopped())
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

const errText = (e: unknown): string => (e instanceof Error || e instanceof DOMException ? e.message : String(e))

export interface RunnerStats {
  captures: number
  reloads: number // after a failure
  recycles: number // planned swaps (every recycleEvery frames, or at the memory ceiling)
  crashes?: number // the page stopped answering
  memoryRecycles?: number // of the recycles: at the memory ceiling
}

export class StageRunner {
  private handle: StageHandle | null = null
  private client: StageClient | null
  private sinceLoad = 0
  private recycleAsked = false
  // Set by runSegments: this worker is to stop now (fewer sections), checked before every frame.
  shedNow: () => boolean = () => false
  readonly stats: RunnerStats = { captures: 0, reloads: 0, recycles: 0, crashes: 0, memoryRecycles: 0 }
  private readonly open: OpenStage | undefined
  private readonly slot: number
  private readonly signal: AbortSignal
  private readonly recycleEvery: number

  // `first`: a ready stage the caller owns and closes (only the first stage is borrowed).
  constructor(open: OpenStage | undefined, slot: number, signal: AbortSignal, first?: StageClient, recycleEvery = RECYCLE_FRAMES) {
    this.open = open
    this.slot = slot
    this.signal = signal
    this.client = first ?? null
    this.recycleEvery = recycleEvery
  }

  private async load(): Promise<void> {
    if (!this.open) throw new Error('The scene can’t be loaded again here.')
    this.drop()
    const h = this.open(this.slot)
    this.handle = h
    this.client = h.client
    this.sinceLoad = 0
    try {
      await abortable(h.client.ready, this.signal)
    } catch (e) {
      if (isAbort(e)) throw e
      throw new Error(`The scene didn’t load again: ${errText(e)}`)
    }
  }

  private drop(): void {
    const h = this.handle
    this.handle = null
    this.client = null
    try {
      h?.close()
    } catch {
      // already gone
    }
  }

  // Frames drawn on the stage now in use since it was loaded (the memory ceiling picks the fullest).
  get framesSinceLoad(): number {
    return this.client ? this.sinceLoad : 0
  }

  // Swap in a fresh stage before the next frame (its page passed the memory ceiling). The frame that
  // comes next is taken once, on the fresh stage: none is lost or taken twice at the seam.
  requestRecycle(): void {
    if (this.open && this.client) this.recycleAsked = true
  }

  // A picture of moment t; on failure a fresh stage takes it again (CAPTURE_TRIES in all). A page that
  // stops answering a second time ends the export (CRASH_LIMIT: SectionCrashed).
  async capture(t: number, width?: number, height?: number, label?: string): Promise<ImageBitmap> {
    let last: unknown = null
    for (let attempt = 0; attempt < CAPTURE_TRIES; attempt++) {
      if (this.signal.aborted) throw stopped()
      if (this.shedNow()) throw new Shed()
      try {
        if (!this.client) await this.load()
        else if (this.open && (this.recycleAsked || this.sinceLoad >= this.recycleEvery)) {
          this.stats.recycles++
          if (this.recycleAsked) this.stats.memoryRecycles = (this.stats.memoryRecycles ?? 0) + 1
          this.recycleAsked = false
          await this.load()
        }
        const bitmap = await abortable(this.client!.capture(t, width, height), this.signal)
        this.sinceLoad++
        this.stats.captures++
        return bitmap
      } catch (e) {
        if (isAbort(e) || this.signal.aborted) throw stopped()
        last = e
        const what = `${label ?? `The picture at ${Math.round(t * 1000) / 1000}s`} couldn’t be made: ${errText(e)}`
        if (isNoAnswer(e)) {
          this.stats.crashes = (this.stats.crashes ?? 0) + 1
          if (this.stats.crashes >= CRASH_LIMIT) {
            this.drop()
            throw new SectionCrashed(what)
          }
        }
        if (!this.open || this.stats.reloads >= MAX_RELOADS) break
        // The page may have died or hung: the next try starts on a freshly loaded one.
        this.stats.reloads++
        this.drop()
      }
    }
    throw new Error(`${label ?? `The picture at ${Math.round(t * 1000) / 1000}s`} couldn’t be made: ${errText(last)}`)
  }

  close(): void {
    this.drop()
  }
}

export interface SegmentWork<T> {
  range: SegmentRange
  index: number
  runner: StageRunner
  signal: AbortSignal
  tick: () => void // one more frame made
}

export interface SegmentReport {
  range: SegmentRange
  tries: number
  stats: RunnerStats[]
}

// What the memory watch can ask of a running export (src/shared/motionMemory.ts decides; the host passes
// it on): swap the fullest stages for fresh ones, run one section fewer, or end the export. Made before the
// export starts and handed to runSegments, which answers it while it runs (calls before or after do nothing).
export interface SegmentControl {
  // The n stages that drew the most frames since they were loaded are swapped at their next frame.
  recycle(n: number): number
  // One section fewer from now (never fewer than one): the last one stops at its next frame and its
  // piece goes back to the others, from its start. false: already one section.
  shed(): boolean
  // End the export: runSegments throws MemoryStop once every worker has stopped.
  stop(): void
  // Sections working now.
  readonly sections: number
}

interface ControlInside {
  runners: () => StageRunner[]
  shed: () => boolean
  stop: () => void
  sections: () => number
}

export function createSegmentControl(): SegmentControl & { attach(i: ControlInside | null): void } {
  let inside: ControlInside | null = null
  let stopAsked = false // asked before the frames began (the sound was still being made): ends it as they begin
  return {
    attach(i) {
      inside = i
      if (i && stopAsked) i.stop()
    },
    recycle(n) {
      if (!inside || !(n > 0)) return 0
      const fullest = inside
        .runners()
        .filter((r) => r.framesSinceLoad > 0)
        .sort((a, b) => b.framesSinceLoad - a.framesSinceLoad)
        .slice(0, Math.floor(n))
      for (const r of fullest) r.requestRecycle()
      return fullest.length
    },
    shed: () => (inside ? inside.shed() : false),
    stop() {
      stopAsked = true
      inside?.stop()
    },
    get sections() {
      return inside ? inside.sections() : 0
    }
  }
}

// The pieces (`plan`, in order) made by `workers` workers at the same time (all the pieces when not
// given): each worker keeps its own stage (slot `slotOf(worker)`) and takes the next piece as soon as
// it is free, so a piece that is slow to draw never holds the others up. Results in piece order.
// `onDone(k, made)` reports each piece's frame count as it goes (back to 0 when a piece is redone).
// A piece that still fails is redone alone on a fresh stage; throws "Export stopped." or the first
// lasting failure, but only once every worker has ended. A stage that stops answering twice
// (SectionCrashed) and a memory stop (MemoryStop, from `control`) are never redone: the export ends.
export async function runSegments<T>(o: {
  plan: SegmentRange[]
  workers?: number
  open: OpenStage | undefined
  slotOf: (worker: number) => number
  signal: AbortSignal
  first?: StageClient // a ready stage for worker 0's first stage (borrowed)
  recycleEvery?: number
  control?: SegmentControl & { attach(i: ControlInside | null): void }
  onDone: (k: number, made: number) => void
  work: (w: SegmentWork<T>) => Promise<T>
}): Promise<{ results: T[]; reports: SegmentReport[] }> {
  const inner = new AbortController()
  const onOuter = () => inner.abort()
  if (o.signal.aborted) inner.abort()
  else o.signal.addEventListener('abort', onOuter, { once: true })
  const results: T[] = new Array(o.plan.length)
  const reports: SegmentReport[] = o.plan.map((range) => ({ range, tries: 0, stats: [] }))
  const workers = Math.max(1, Math.min(o.plan.length, Math.floor(o.workers ?? o.plan.length) || 1))
  let next = 0
  const back: number[] = [] // pieces a shed worker gave back, taken first
  let firstError: unknown = null
  let memoryStop = false
  // Sections allowed to work (shed lowers it); worker w stops once w >= allowed.
  let allowed = workers
  const live = new Map<number, StageRunner>()
  const statsOf = (runner: StageRunner, before: RunnerStats): RunnerStats => ({
    captures: runner.stats.captures - before.captures,
    reloads: runner.stats.reloads - before.reloads,
    recycles: runner.stats.recycles - before.recycles,
    ...(runner.stats.crashes! - (before.crashes ?? 0) ? { crashes: runner.stats.crashes! - (before.crashes ?? 0) } : {}),
    ...(runner.stats.memoryRecycles! - (before.memoryRecycles ?? 0) ? { memoryRecycles: runner.stats.memoryRecycles! - (before.memoryRecycles ?? 0) } : {})
  })
  o.control?.attach({
    runners: () => [...live.values()],
    shed: () => {
      const working = [...live.keys()].filter((w) => w < allowed)
      if (working.length <= 1) return false
      allowed = Math.max(...working) // the highest-numbered working section stops
      return true
    },
    stop: () => {
      memoryStop = true
      inner.abort()
    },
    sections: () => [...live.keys()].filter((w) => w < allowed).length
  })
  const worker = async (w: number): Promise<void> => {
    let runner = new StageRunner(o.open, o.slotOf(w), inner.signal, w === 0 ? o.first : undefined, o.recycleEvery)
    const watch = (r: StageRunner) => {
      r.shedNow = () => w >= allowed
      live.set(w, r)
    }
    watch(runner)
    try {
      for (;;) {
        if (inner.signal.aborted) throw stopped()
        if (w >= allowed) return
        const k = back.length ? back.shift()! : next++
        if (k >= o.plan.length) return
        const range = o.plan[k]
        for (let attempt = 0; ; attempt++) {
          if (inner.signal.aborted) throw stopped()
          reports[k].tries++
          const before = { ...runner.stats }
          let made = 0
          o.onDone(k, 0)
          try {
            results[k] = await o.work({ range, index: k, runner, signal: inner.signal, tick: () => o.onDone(k, ++made) })
            reports[k].stats.push(statsOf(runner, before))
            break
          } catch (e) {
            reports[k].stats.push(statsOf(runner, before))
            if (e instanceof Error && e.name === 'Shed') {
              // Fewer sections: this piece goes back, whole, to a section still working; this one ends.
              reports[k].tries--
              o.onDone(k, 0)
              back.push(k)
              back.sort((a, b) => a - b)
              return
            }
            if (isAbort(e) || inner.signal.aborted || !o.open || attempt >= SEGMENT_TRIES - 1 || e instanceof SectionCrashed) throw e
            // Redo just this piece, from its start, on a fresh stage; the others carry on.
            runner.close()
            runner = new StageRunner(o.open, o.slotOf(w), inner.signal, undefined, o.recycleEvery)
            watch(runner)
          }
        }
      }
    } finally {
      live.delete(w)
      runner.close()
    }
  }
  try {
    const settled = await Promise.allSettled(
      Array.from({ length: workers }, (_, w) =>
        worker(w).catch((e) => {
          // The first lasting failure stops every other worker.
          if (!firstError && !isAbort(e)) firstError = e
          inner.abort()
          throw e
        })
      )
    )
    if (o.signal.aborted) throw stopped()
    if (memoryStop) throw new MemoryStop()
    if (firstError) throw firstError
    const bad = settled.find((x) => x.status === 'rejected') as PromiseRejectedResult | undefined
    if (bad) throw bad.reason
    // A piece given back after every other section had already finished: made now, by one section.
    if (back.length) {
      await worker(0)
      if (o.signal.aborted) throw stopped()
      if (memoryStop) throw new MemoryStop()
    }
    return { results, reports }
  } finally {
    o.control?.attach(null)
    o.signal.removeEventListener('abort', onOuter)
  }
}

// "Making frames: X of Y" at most every `everyMs`, from the sum of every worker's frames; it
// stays below Y until the caller says the joined file exists (done()).
export function framesProgress(total: number, emit: (done: number) => void, now: () => number, everyMs = 100) {
  const per: number[] = []
  let last = -Infinity
  let shown = -1
  return {
    set(k: number, made: number) {
      per[k] = made
      const sum = per.reduce((s, d) => s + (d > 0 ? d : 0), 0)
      const capped = Math.min(sum, Math.max(0, total - 1))
      const t = now()
      if (capped !== shown && (t - last >= everyMs || capped === total - 1)) {
        last = t
        shown = capped
        emit(capped)
      }
    },
    get sum(): number {
      return per.reduce((s, d) => s + (d > 0 ? d : 0), 0)
    }
  }
}
