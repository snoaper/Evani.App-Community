// A guard on the main thread's blocking file calls (freeze fix, 2026-12-09). The owner saw Evani.App freeze for 14 s
// and 17 s on 9 Dec 2026: folder walks made of blocking calls (existsSync, readdirSync, statSync, readFileSync) ran on
// the main thread while Defender and the search indexer held the disk. A walk is many small calls, none of them slow
// alone, so the stall's stack sample only caught one frame of it. This adds up the time the main thread spends in
// blocking file calls within one turn of the event loop and, once a turn's total passes `thresholdMs` (about 200 ms),
// writes one line to health.log (freezeWatch.ts installs it): how long, how many calls of which kind, and where the
// turn was when it crossed the line, so the next such walk is found by name and moved off the main thread.
// Measuring costs two clock reads a call; the stack is taken once per slow turn. No Electron:
// tests/mainThreadSyncWalks.test.mjs.

export const SYNC_FS_THRESHOLD_MS = 200
export const SYNC_FS_CALLS = ['existsSync', 'readdirSync', 'statSync', 'lstatSync', 'accessSync', 'readFileSync', 'realpathSync', 'opendirSync'] as const

export interface SyncFsReport {
  ms: number // blocking file time in the turn
  calls: number
  kinds: Record<string, { calls: number; ms: number }>
  frames: string[] // where the turn was when its total passed the threshold
}

export interface SyncFsGuardOptions {
  report(r: SyncFsReport): void
  thresholdMs?: number
  now?: () => number
  // Runs `fn` once the current turn is over (setImmediate).
  later?: (fn: () => void) => void
  // At most this many lines in `windowMs` (a slow disk must not fill the log).
  maxReports?: number
  windowMs?: number
  names?: readonly string[]
}

type Fn = (...args: unknown[]) => unknown

// Where the call came from, as "fn file:line:col" lines (the stall-stack's own shape), the guard's own `skip` frames
// (the counter and the wrapper) left out.
export function callerFrames(stack: string | undefined, max = 12, skip = 0): string[] {
  return String(stack ?? '')
    .split('\n')
    .slice(1 + skip)
    .map((l) => l.trim().replace(/^at\s+/, ''))
    .filter((l) => l && !/syncFsGuard/i.test(l))
    .map((l) => {
      const m = /^(.*?)\s+\((.*)\)$/.exec(l)
      const where = (m ? m[2] : l).replace(/^file:\/\/\/?/, '').replace(/\\/g, '/').replace(/^.*\/(out|src)\//, '$1/')
      return m ? `${m[1]} ${where}` : where
    })
    .slice(0, max)
}

// Wraps the blocking calls of `target` (the node:fs module object) in place. Returns the undo.
export function installSyncFsGuard(target: Record<string, unknown>, o: SyncFsGuardOptions): () => void {
  const threshold = o.thresholdMs ?? SYNC_FS_THRESHOLD_MS
  const now = o.now ?? (() => performance.now())
  const later = o.later ?? ((fn: () => void) => void setImmediate(fn))
  const maxReports = o.maxReports ?? 30
  const windowMs = o.windowMs ?? 3600_000
  const originals = new Map<string, Fn>()

  let depth = 0 // a blocking call made inside another (counted once)
  let reporting = false // the report's own file calls (health.log) are not counted
  let scheduled = false
  let turnMs = 0
  let turnCalls = 0
  let kinds: Record<string, { calls: number; ms: number }> = {}
  let frames: string[] | null = null
  let reported: number[] = []

  const endTurn = (): void => {
    scheduled = false
    const r: SyncFsReport | null = turnMs >= threshold ? { ms: Math.round(turnMs), calls: turnCalls, kinds, frames: frames ?? [] } : null
    turnMs = 0
    turnCalls = 0
    kinds = {}
    frames = null
    if (!r) return
    const at = now()
    reported = reported.filter((t) => at - t < windowMs)
    if (reported.length >= maxReports) return
    reported.push(at)
    reporting = true
    try {
      o.report(r)
    } catch {
      // The guard never breaks anything.
    } finally {
      reporting = false
    }
  }

  const count = (name: string, ms: number): void => {
    if (!scheduled) {
      scheduled = true
      later(endTurn)
    }
    turnMs += ms
    turnCalls++
    const k = (kinds[name] ??= { calls: 0, ms: 0 })
    k.calls++
    k.ms = Math.round((k.ms + ms) * 10) / 10
    if (!frames && turnMs >= threshold) frames = callerFrames(new Error().stack, 12, 2) // (count, wrapped)
  }

  for (const name of o.names ?? SYNC_FS_CALLS) {
    const original = target[name]
    if (typeof original !== 'function') continue
    originals.set(name, original as Fn)
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      if (reporting || depth > 0) return (original as Fn).apply(this, args)
      depth++
      const t0 = now()
      try {
        return (original as Fn).apply(this, args)
      } finally {
        depth--
        count(name, now() - t0)
      }
    }
    // Keep what callers may read off the function (fs.realpathSync.native, its name).
    for (const key of Object.keys(original as object)) (wrapped as unknown as Record<string, unknown>)[key] = (original as unknown as Record<string, unknown>)[key]
    Object.defineProperty(wrapped, 'name', { value: (original as Fn).name })
    target[name] = wrapped
  }

  return () => {
    for (const [name, original] of originals) target[name] = original
  }
}

// The health.log line for a slow turn, in plain words with the numbers.
export function syncFsLine(r: SyncFsReport): Record<string, unknown> {
  return {
    ms: r.ms,
    calls: r.calls,
    kinds: r.kinds,
    frames: r.frames,
    note: `Evani.App's main thread waited ${r.ms} ms on the disk in one go (${r.calls} blocking file calls); this should move off the main thread.`
  }
}
