// One store file's background saves, coalesced: at most one write under way and, behind it, only a note to
// "save again". The JSON is made when its write starts, so what is written is always the newest, and only one copy
// of it is held while it is written.
//
// Lost records, 16 Nov 2026: each save of a project's thread list (activity.ts, ~2.2 MB for Evani.App's own) queued
// its own copy of the JSON behind the write before it, and the writes ran one after another. With the main process
// frozen 10–20 s at a time, each write took minutes while a new copy was queued every turn, so the queue grew
// without end: the file on disk fell hours behind (at 21:47 it held nothing newer than 21:20) and the queued copies
// filled the memory. When the engine crashed at 20:52 (exit code 134, near its memory limit) the disk held the thread
// list as it was at 18:16: two hours of helpers and finished work were gone from the records.
//
// Saves must also never stop or fall behind silently: once the oldest change not yet on disk is older than `lateMs`
// the queue says so (onLate, once per episode), and again when it has caught up (onCaughtUp). A failed write is
// reported (onError) and tried again after `retryMs` with the newest JSON.
// No Electron here: tests/saveQueue.test.mjs.

export const SAVE_LATE_MS = 60_000
export const SAVE_RETRY_MS = 5_000

// A dependent store can release its copy only after the snapshot containing
// the change is durable. A retry or final synchronous flush may finish first.
export function createSaveReceipts() {
  let version = 0
  let saved = 0
  const waiting = new Map<() => void, number>()
  return {
    changed() { version++ },
    afterSave(done: () => void) {
      if (saved === version) done()
      else waiting.set(done, version)
    },
    snapshot() {
      const writing = version
      return () => {
        if (writing <= saved) return
        saved = writing
        for (const [done, at] of waiting) {
          if (at > saved) continue
          waiting.delete(done)
          try { done() } catch { /* a dependent store cannot undo a successful save */ }
        }
      }
    }
  }
}

export interface SaveLate {
  /** When the oldest change not yet on disk was made. */
  since: number
  /** How long ago that was. */
  ms: number
  /** Writes that failed in a row. */
  failures: number
  /** The last failure's message, if any. */
  error?: string
  /** A write is under way now (slow, rather than failing). */
  writing: boolean
}

export interface SaveQueueDeps<K extends string = string> {
  /** The JSON to write now (made when the write starts). */
  snapshot(key: K): string
  /** Write it. Resolves true when written, false when there was nothing to write or it was dropped on purpose. */
  write(key: K, text: string): Promise<boolean>
  onError?(key: K, error: unknown, failures: number): void
  onLate?(key: K, late: SaveLate): void
  onCaughtUp?(key: K, info: { lateMs: number }): void
  now?(): number
  lateMs?: number
  retryMs?: number
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(timer: unknown): void
}

interface Slot {
  /** The oldest change not yet in a write under way or on disk (null: none). */
  dirtySince: number | null
  /** The oldest change the write under way covers (null: no write under way). */
  writingSince: number | null
  again: boolean
  coveredByFlush?: boolean
  failures: number
  error?: string
  late: boolean
  retry: unknown
}

export interface SaveQueue<K extends string = string> {
  /** Something changed: save it (now, or once the write under way has finished). */
  request(key: K): void
  /** Keys with a change not yet on disk or a write under way. */
  busy(): K[]
  /** A write is under way for `key` (its rename may still land). */
  writing(key: K): boolean
  /** The file was written by other means (quitting): forget what was waiting; a write under way finishes on its own. */
  settled(key: K): void
  /** Says onLate for every key whose oldest unsaved change is older than lateMs (also checked on each request). */
  check(): void
  /** How far behind `key` is (null: nothing waiting). */
  behind(key: K): SaveLate | null
}

export function createSaveQueue<K extends string = string>(deps: SaveQueueDeps<K>): SaveQueue<K> {
  const now = deps.now ?? Date.now
  const lateMs = deps.lateMs ?? SAVE_LATE_MS
  const retryMs = deps.retryMs ?? SAVE_RETRY_MS
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms)
    ;(t as { unref?: () => void }).unref?.()
    return t
  })
  const clearTimer = deps.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout))
  const slots = new Map<K, Slot>()
  const slot = (key: K): Slot => {
    let s = slots.get(key)
    if (!s) slots.set(key, (s = { dirtySince: null, writingSince: null, again: false, failures: 0, late: false, retry: null }))
    return s
  }
  const oldest = (s: Slot): number | null => {
    const a = [s.dirtySince, s.writingSince].filter((v): v is number => v !== null)
    return a.length ? Math.min(...a) : null
  }
  const behind = (key: K): SaveLate | null => {
    const s = slots.get(key)
    const since = s ? oldest(s) : null
    if (!s || since === null) return null
    return { since, ms: Math.max(0, now() - since), failures: s.failures, ...(s.error ? { error: s.error } : {}), writing: s.writingSince !== null }
  }
  const checkOne = (key: K): void => {
    const s = slots.get(key)
    const b = behind(key)
    if (!s || !b || s.late || b.ms < lateMs) return
    s.late = true
    try { deps.onLate?.(key, b) } catch { /* telling must never stop a save */ }
  }
  const caughtUp = (key: K, s: Slot, since: number | null): void => {
    if (!s.late || oldest(s) !== null) return
    s.late = false
    try { deps.onCaughtUp?.(key, { lateMs: since === null ? 0 : Math.max(0, now() - since) }) } catch { /* as above */ }
  }

  const start = (key: K): void => {
    const s = slot(key)
    if (s.writingSince !== null) return
    if (s.retry !== null) { clearTimer(s.retry); s.retry = null }
    const covers = s.dirtySince ?? now()
    s.dirtySince = null
    s.again = false
    s.coveredByFlush = false
    s.writingSince = covers
    let text: string
    let written: Promise<boolean>
    try {
      text = deps.snapshot(key)
      written = deps.write(key, text)
    } catch (e) {
      written = Promise.reject(e)
    }
    const complete = () => {
      s.writingSince = null
      s.failures = 0
      delete s.error
      if (s.again || s.dirtySince !== null) start(key)
      else {
        slots.delete(key)
        caughtUp(key, s, covers)
      }
    }
    written.then(
      complete,
      (e) => {
        // A synchronous flush already saved this revision. Only a change
        // made after that flush can still need a write.
        if (s.coveredByFlush) return complete()
        s.writingSince = null
        s.failures++
        s.error = String((e as Error)?.message ?? e).slice(0, 200)
        // Not on disk: the oldest unsaved change is still the one this write covered.
        s.dirtySince = s.dirtySince === null ? covers : Math.min(s.dirtySince, covers)
        try { deps.onError?.(key, e, s.failures) } catch { /* as above */ }
        if (slots.get(key) === s && s.retry === null) s.retry = setTimer(() => { s.retry = null; start(key) }, retryMs)
        checkOne(key)
      }
    )
  }

  return {
    request(key) {
      const s = slot(key)
      if (s.dirtySince === null) s.dirtySince = now()
      if (s.writingSince !== null || s.retry !== null) s.again = true
      else start(key)
      checkOne(key)
    },
    busy() {
      return [...slots.entries()].filter(([, s]) => oldest(s) !== null || s.again || s.retry).map(([k]) => k)
    },
    writing(key) {
      return (slots.get(key)?.writingSince ?? null) !== null
    },
    settled(key) {
      const s = slots.get(key)
      if (!s) return
      if (s.retry !== null) { clearTimer(s.retry); s.retry = null }
      s.dirtySince = null
      s.again = false
      if (s.writingSince !== null) s.coveredByFlush = true
      else slots.delete(key)
    },
    check() {
      for (const key of slots.keys()) checkOne(key)
    },
    behind
  }
}
