// The lag watch's rules (lagWatch.ts runs them in main; the window has its own
// copy in src/renderer/src/lagWatch.ts). It notices when Evani.App's own work
// holds up the main process (so the window waits for answers), and says in the
// health log what was running then. Quiet: it only writes to the log, never
// shows anything.
//
// What was running: the main process's request handlers, hook events, Claude
// Code messages and sends to the window are labelled (track below). The clock
// that spots a stall only runs after the stall is over, so the slow tasks of
// the last few seconds are kept, and the ones that overlap the stall are named.
//
// No Electron here: tests run it in Node (tests/lagWatch.test.mjs).

import { performance } from 'node:perf_hooks'
import { WARNING_LAG_MS } from '../shared/lagSeverity'

export const TICK_MS = 100 // the drift clock
export const STALL_MS = WARNING_LAG_MS // shorter delays are sampled and rate-limited with the same gate
export const SLOW_TASK_MS = 50 // a labelled task this long is remembered
export const KEEP_TASKS = 40
export const KEEP_TASK_MS = 30_000
export const LOG_GAP_MS = 2000 // at most one stall line this often (the rest are counted)
export const SUMMARY_EVERY_MS = 5 * 60_000

export interface SlowTask {
  label: string
  start: number // performance.now()
  ms: number
}

// ---- Labelling what runs ----

let current: string | null = null
let slow: SlowTask[] = []
const inFlight = new Map<string, { first: number; count: number }>()

// Run `fn` labelled; a long one is remembered. Only the synchronous part is
// timed: that is what holds up everything else.
export function track<T>(label: string, fn: () => T): T {
  const before = current
  current = label
  const start = performance.now()
  try {
    return fn()
  } finally {
    const ms = performance.now() - start
    current = before
    if (ms >= SLOW_TASK_MS) noteSlowTask(label, start, ms)
  }
}

export function noteSlowTask(label: string, start: number, ms: number, now = performance.now()): void {
  slow.push({ label, start, ms })
  while (slow.length > KEEP_TASKS || (slow.length && now - slow[0].start > KEEP_TASK_MS)) slow.shift()
}

export function currentTask(): string | null {
  return current
}

// Channel names only. A stalled request never keeps its arguments or a copy of the response here.
export function trackRequest<T>(channel: string, fn: () => T): T {
  const result = track(channel, fn)
  if (!(result instanceof Promise)) return result
  const pending = inFlight.get(channel) ?? { first: performance.now(), count: 0 }
  pending.count++
  inFlight.set(channel, pending)
  const finished = () => { if (--pending.count === 0) inFlight.delete(channel) }
  void result.then(finished, finished)
  return result
}

export function oldestRequests(now: number): { channel: string; pending: number; oldestMs: number }[] {
  return [...inFlight.entries()].sort((a, b) => a[1].first - b[1].first).slice(0, 8).map(([channel, entry]) => ({
    channel, pending: entry.count, oldestMs: Math.max(0, Math.round(now - entry.first))
  }))
}

export function recentSlowTasks(): readonly SlowTask[] {
  return slow
}

export function resetTasks(): void {
  current = null
  slow = []
}

// The slow tasks that ran during [from, to] (performance.now() times), longest first, at most `max`.
export function tasksDuring(tasks: readonly SlowTask[], from: number, to: number, max = 5): { label: string; ms: number }[] {
  return tasks
    .filter((t) => t.start <= to && t.start + t.ms >= from)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, max)
    .map((t) => ({ label: t.label, ms: Math.round(t.ms) }))
}

// ---- Garbage collection ----
// Most main stalls carry no label (code audit 2026-10-22, F7): the heap is
// large, so the stall may be the garbage collector rather than any task. The
// collector's pauses (PerformanceObserver 'gc' entries, lagWatch.ts) are kept
// like the slow tasks, and a stall line says how much of it they took. Totals
// since the last summary go into the 5-minute summary. Log only.

export const KEEP_GCS = 200

export interface GcPause {
  start: number // performance.now()
  ms: number
  kind: number // perf_hooks constants.NODE_PERFORMANCE_GC_*
}

// perf_hooks constants.NODE_PERFORMANCE_GC_* (the V8 GC types).
const GC_KINDS: Record<number, string> = { 1: 'minor', 2: 'minorMarkSweep', 4: 'major', 8: 'incremental', 16: 'weakcb' }
export const gcKindName = (kind: number): string => GC_KINDS[kind] ?? `kind${kind}`
const GC_MAJOR = 4

let gcs: GcPause[] = []
let gcTotals = { gcMs: 0, gcCount: 0, gcMajorMs: 0 }

// A 'gc' performance entry's kind (entry.detail.kind; older Node: entry.kind).
export function gcKindOf(entry: unknown): number {
  const e = entry as { detail?: { kind?: unknown }; kind?: unknown } | null
  const k = e?.detail?.kind ?? e?.kind
  return typeof k === 'number' && Number.isFinite(k) ? k : 0
}

export function noteGc(start: number, ms: number, kind: number, now = performance.now()): void {
  if (!Number.isFinite(start) || !Number.isFinite(ms) || ms < 0) return
  gcs.push({ start, ms, kind })
  gcTotals.gcMs += ms
  gcTotals.gcCount++
  if (kind === GC_MAJOR) gcTotals.gcMajorMs += ms
  while (gcs.length > KEEP_GCS || (gcs.length && now - gcs[0].start > KEEP_TASK_MS)) gcs.shift()
}

export function recentGcs(): readonly GcPause[] {
  return gcs
}

export function resetGcs(): void {
  gcs = []
  gcTotals = { gcMs: 0, gcCount: 0, gcMajorMs: 0 }
}

// The collector's time inside [from, to] (each pause clipped to the window),
// how many pauses and which kinds. Null when none overlapped.
export function gcDuring(list: readonly GcPause[], from: number, to: number): { gcMs: number; gcCount: number; gcKinds: string[] } | null {
  let ms = 0
  let count = 0
  const kinds = new Set<string>()
  for (const g of list) {
    const overlap = Math.min(to, g.start + g.ms) - Math.max(from, g.start)
    if (overlap < 0) continue
    ms += overlap
    count++
    kinds.add(gcKindName(g.kind))
  }
  return count ? { gcMs: Math.round(ms), gcCount: count, gcKinds: [...kinds] } : null
}

// The collector's totals since the last call (for the 5-minute summary), then starts again.
export function takeGcTotals(): { gcMs: number; gcCount: number; gcMajorMs: number } {
  const out = { gcMs: Math.round(gcTotals.gcMs), gcCount: gcTotals.gcCount, gcMajorMs: Math.round(gcTotals.gcMajorMs) }
  gcTotals = { gcMs: 0, gcCount: 0, gcMajorMs: 0 }
  return out
}

// A stall line waits this long before it is written, so the collector's
// entries for the stall (delivered on a later turn of the event loop) are in.
export const GC_SETTLE_MS = 50

// ---- Deciding what to log ----

export interface StallGate {
  lastLogAt: number
  held: number // stalls not logged since the last line
  heldWorstMs: number
}

export const newGate = (): StallGate => ({ lastLogAt: -Infinity, held: 0, heldWorstMs: 0 })

// A stall this long is always logged, whatever LOG_GAP_MS says, with what held it (its stall stacks: freezeWatch.ts).
export const ALWAYS_LOG_MS = 500

// A tick `lateMs` late at `now`: log it (with how many were held back since
// the last line), or count it. Null: nothing to log.
export function gateStall(gate: StallGate, lateMs: number, now: number): { held: number; heldWorstMs: number } | null {
  if (lateMs < STALL_MS) return null
  if (now - gate.lastLogAt < LOG_GAP_MS && lateMs < ALWAYS_LOG_MS) {
    gate.held++
    gate.heldWorstMs = Math.max(gate.heldWorstMs, lateMs)
    return null
  }
  const out = { held: gate.held, heldWorstMs: Math.round(gate.heldWorstMs) }
  gate.lastLogAt = now
  gate.held = 0
  gate.heldWorstMs = 0
  return out
}

// The event-loop delay histogram's figures (nanoseconds) in whole milliseconds.
export function delaySummary(h: { percentile(p: number): number; max: number; mean: number; count?: number }): { p50: number; p95: number; p99: number; max: number; mean: number } {
  const ms = (ns: number) => (Number.isFinite(ns) ? Math.round(ns / 1e5) / 10 : 0)
  return { p50: ms(h.percentile(50)), p95: ms(h.percentile(95)), p99: ms(h.percentile(99)), max: ms(h.max), mean: ms(h.mean) }
}

// Worth a summary line: something in the period was slow enough to notice.
export const summaryWorthLogging = (s: { p99: number; max: number }): boolean => s.max >= 250 || s.p99 >= 100

// ---- The window's reports (lag:report) ----

export interface WindowLagReport {
  ms: number // the longest frame or task
  count: number // how many slow frames since the last report
  blockingMs?: number
  scripts?: { source: string; ms: number }[]
  shellMs?: number // the shell's UI thread's slowest answer (the debug freeze probe, src/renderer/src/lagWatch.ts)
  visible?: boolean
}

// What the window sent, checked and trimmed (it comes over IPC).
export function cleanWindowReport(x: unknown): WindowLagReport | null {
  if (!x || typeof x !== 'object') return null
  const r = x as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(Math.min(v, 3_600_000)) : null)
  const ms = num(r.ms)
  if (ms === null) return null
  const scripts = Array.isArray(r.scripts)
    ? r.scripts
        .slice(0, 5)
        .map((s) => ({ source: String((s as Record<string, unknown>)?.source ?? '').slice(0, 200), ms: num((s as Record<string, unknown>)?.ms) ?? 0 }))
        .filter((s) => s.source)
    : undefined
  return {
    ms,
    count: Math.min(num(r.count) ?? 1, 10_000),
    ...(num(r.blockingMs) !== null ? { blockingMs: num(r.blockingMs)! } : {}),
    ...(scripts?.length ? { scripts } : {}),
    ...(num(r.shellMs) ? { shellMs: num(r.shellMs)! } : {}),
    ...(typeof r.visible === 'boolean' ? { visible: r.visible } : {})
  }
}
