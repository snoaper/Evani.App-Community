// One background thread that writes Evani.App's big, frequent store files, so a save the drive holds never holds
// the app. Writes run one after another in the order they were asked for (a later-started save can never be
// overwritten by an earlier one finishing late), each through a temporary file and a rename (never a half-written
// file), flushed to the disk first only when the data must survive a power cut (`durable`).
//
// Why (17 Nov 2026 disk watch, .evani/tmp/pc-freeze-disk/FINDINGS.md): Windows on this PC sometimes holds file
// operations for 30 s to 3 min. Evani.App's engine was caught in them: 35 s on the sent-messages file's rename (done
// on the main thread), 99 s waiting on a whole-drive lock. A save on the main thread froze the window, the helpers
// and the queue for that long; saves on Node's shared thread pool (4 threads) could fill it, and then every other
// file read in the app waited too. This thread uses its own blocking calls, so neither happens.
//
// Quitting: `waitSync` blocks the caller until a write is on disk or a time limit passes (the quit path is
// synchronous); once one wait has run out on a write the drive won't take, later waits on that same stuck write give
// up after a second, so a held drive can't hold the quit for long. No Electron here: tests/saveThread.test.mjs.

import { Worker } from 'node:worker_threads'
import { meterWrite, writeMeterOn } from './writeMeterCore'

export const SLOW_SAVE_MS = 10_000 // a write this slow is reported (onSlow)
export const STUCK_WAIT_MS = 1_000 // a wait on a write an earlier wait already gave up on

export interface SaveResult {
  ok: boolean
  /** How long the write took on the thread (from its start, not counting its wait in line). */
  ms: number
  error?: string
  code?: string
}

export interface SaveThreadOptions {
  /** A write slower than this is reported (default SLOW_SAVE_MS). */
  slowMs?: number
  onSlow?(file: string, ms: number): void
  /** Tests only: while Int32Array(gate)[0] is 1 the "drive" holds every write before it starts. */
  testGate?: SharedArrayBuffer
  /** Tests only: the thread ends right after writing a temporary file, before its rename (a crash). */
  testExitAfterTemp?: boolean
  /** Tests only: hold each write for this long on the writer thread (bounded to 5 seconds). */
  testDelayMs?: number
}

// 'written': on disk. 'failed': the write was tried and failed (the old file is whole). 'timeout': not done yet.
export type WaitResult = 'written' | 'failed' | 'timeout'

export interface SaveWrite {
  id: number
  done: Promise<SaveResult>
}

export type SavePart = { file: string } & (
  { text: string } | { json: unknown } | { chunks: Uint8Array<ArrayBuffer>[] } | { copyFrom: string; bytes: number }
)
export interface BatchWrite extends SaveWrite {
  // A result for this batch alone, even if several writes have failed since.
  wait(ms: number): WaitResult
}

export interface SaveThread {
  /** Write `text` to `file` on the thread. `durable`: flushed to the disk before the rename. */
  write(file: string, text: string, opts?: { durable?: boolean }): SaveWrite
  /** Flush in order and stop at the first error. Put the commit record last.
   * Only after it lands, retire any unreferenced files, best effort. */
  writeBatch(parts: SavePart[], retire?: string[]): BatchWrite
  /** Block the calling thread until write `id` (and every write before it) is done, or `ms` passed. Quitting only. */
  waitSync(id: number, ms: number): WaitResult
  /** Writes asked for and not finished yet. */
  pending(): number
  /** End the thread (writes still waiting are dropped; the files they would replace stay whole). */
  close(): Promise<void>
}

// The thread's code (CommonJS, run with eval: no file to find in a bundle). The temporary file's name is the one
// atomicWriteCore.ts uses (`<file>.<pid>.<n>.tmp`, n from a range of its own), so its stale-temp sweep also tidies
// the ones a crash left behind.
// It loads Node's own modules either way it is run: as CommonJS, or as a module when the program was started with
// --input-type=module (which a worker's eval code inherits, and where require doesn't exist).
const THREAD_CODE = `
const load = typeof require === 'function' ? require : process.getBuiltinModule
const { parentPort, workerData, threadId } = load('node:worker_threads')
const fs = load('node:fs')
const path = load('node:path')
const done = new Int32Array(workerData.done) // [0] the last write finished, [1] the last one that failed
const gate = workerData.gate ? new Int32Array(workerData.gate) : null
const pause = new Int32Array(new SharedArrayBuffer(4))
const sleep = (ms) => Atomics.wait(pause, 0, 0, ms)
let n = 0
function writeOne(m) {
  if (workerData.delayMs) sleep(workerData.delayMs)
  if (gate) while (Atomics.load(gate, 0) === 1) Atomics.wait(gate, 0, 1, 1000)
  const temp = m.file + '.' + process.pid + '.' + (1000000000 + ++n) + threadId + '.tmp'
  let created = false
  try {
    fs.mkdirSync(path.dirname(m.file), { recursive: true, mode: 0o700 })
    if ('copyFrom' in m) {
      fs.copyFileSync(m.copyFrom, temp, fs.constants.COPYFILE_EXCL)
      created = true
    }
    const fd = created ? fs.openSync(temp, 'r+') : fs.openSync(temp, 'wx', 0o600)
    created = true
    try {
      if (m.chunks) {
        for (const chunk of m.chunks) fs.writeFileSync(fd, chunk)
      } else if (!('copyFrom' in m)) fs.writeFileSync(fd, 'json' in m ? JSON.stringify(m.json) : m.text)
      if (m.durable) fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (workerData.exitAfterTemp) process.exit(1)
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temp, m.file); break } catch (e) {
        if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e && e.code)) throw e
        sleep(50 * (attempt + 1))
      }
    }
    if (m.durable && process.platform !== 'win32') {
      try { const d = fs.openSync(path.dirname(m.file), 'r'); try { fs.fsyncSync(d) } finally { fs.closeSync(d) } } catch {}
    }
    return { ok: true }
  } catch (e) {
    if (created) try { fs.rmSync(temp, { force: true }) } catch {}
    return { ok: false, error: String((e && e.message) || e).slice(0, 300), code: e && e.code }
  }
}
function writeBatch(m) {
  for (const part of m.parts) {
    const result = writeOne({ ...part, durable: true })
    if (!result.ok) return result
  }
  for (const file of m.retire) {
    try { fs.unlinkSync(file) } catch { /* never invalidate a successful commit */ }
  }
  return { ok: true }
}
parentPort.on('message', (m) => {
  const started = Date.now()
  const r = m.parts ? writeBatch(m) : writeOne(m)
  r.id = m.id
  r.ms = Date.now() - started
  if (!r.ok) Atomics.store(done, 1, m.id)
  if (m.status) {
    Atomics.store(m.status, 0, r.ok ? 1 : -1)
    Atomics.notify(m.status, 0)
  }
  Atomics.store(done, 0, m.id)
  Atomics.notify(done, 0)
  parentPort.postMessage(r)
})
`

export function createSaveThread(opts: SaveThreadOptions = {}): SaveThread {
  const slowMs = opts.slowMs ?? SLOW_SAVE_MS
  // [0] the last write the thread finished, [1] the last one that failed (both written by the thread). A write lost
  // because the thread itself died (never seen outside tests) is reported to its promise as failed, not here.
  const done = new Int32Array(new SharedArrayBuffer(8))
  const waiting = new Map<number, { file: string; resolve: (r: SaveResult) => void; status?: Int32Array }>()
  let worker: Worker | null = null
  let nextId = 0
  let stuckAt = 0 // a write a wait gave up on (0: none)

  const settleAll = (error: string): void => {
    for (const [id, w] of waiting) {
      if (w.status) Atomics.compareExchange(w.status, 0, 0, -1)
      if (w.status && Atomics.load(w.status, 0) > 0) w.resolve({ ok: true, ms: 0 })
      else w.resolve({ ok: false, ms: 0, error })
      waiting.delete(id)
    }
  }
  const start = (): Worker => {
    const w = new Worker(THREAD_CODE, {
      eval: true,
      workerData: { done: done.buffer, gate: opts.testGate ?? null, exitAfterTemp: !!opts.testExitAfterTemp, delayMs: Math.max(0, Math.min(5000, Number(opts.testDelayMs) || 0)) },
      // A few copies of the biggest file at most (one write at a time, its text and its encoding).
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    })
    w.on('message', (r: SaveResult & { id: number }) => {
      const entry = waiting.get(r.id)
      waiting.delete(r.id)
      if (!waiting.size) w.unref()
      if (!entry) return
      if (r.ms >= slowMs) {
        try { opts.onSlow?.(entry.file, r.ms) } catch { /* telling must never stop a save */ }
      }
      entry.resolve({ ok: r.ok, ms: r.ms, ...(r.error ? { error: r.error } : {}), ...(r.code ? { code: r.code } : {}) })
    })
    const gone = (why: string): void => {
      if (worker !== w) return
      worker = null
      // Every write it hadn't finished is reported as failed (each store tries again with its newest copy).
      settleAll(why)
    }
    w.on('error', (e) => gone(`the save thread stopped: ${(e as Error)?.message ?? e}`))
    w.on('exit', (code) => gone(`the save thread ended (code ${code})`))
    // Idle, it never keeps Evani.App (or a test) running; a save on its way does, until it is written (write() refs
    // it, the last answer lets go). After the listeners: adding the 'message' one refs it again.
    w.unref()
    return w
  }

  function submit(file: string, payload: object, status?: Int32Array, transfers: ArrayBuffer[] = []): SaveWrite {
    const id = ++nextId
    const promise = new Promise<SaveResult>(resolve => waiting.set(id, { file, resolve, status }))
    try {
      worker ??= start()
      worker.ref()
      worker.postMessage({ id, ...payload, status }, transfers)
    } catch (e) {
      if (status) Atomics.store(status, 0, -1)
      waiting.get(id)?.resolve({ ok: false, ms: 0, error: String((e as Error)?.message ?? e) })
      waiting.delete(id)
      if (!waiting.size) worker?.unref()
    }
    return { id, done: promise }
  }

  return {
    write(file, text, o = {}) {
      meterWrite(file, text)
      return submit(file, { file, text, durable: !!o.durable })
    },
    writeBatch(parts, retire = []) {
      if (!parts.length) throw Error('A save batch needs a commit record.')
      const transfers: ArrayBuffer[] = []
      for (const part of parts) {
        if ('chunks' in part) {
          let bytes = 0
          for (const chunk of part.chunks) {
            transfers.push(chunk.buffer)
            bytes += chunk.byteLength
          }
          meterWrite(part.file, bytes)
        } else if (writeMeterOn()) {
          meterWrite(part.file, 'text' in part ? part.text : 'bytes' in part ? part.bytes : JSON.stringify(part.json))
        }
      }
      const status = new Int32Array(new SharedArrayBuffer(4))
      const job = submit(parts[parts.length - 1].file, { parts, retire }, status, transfers)
      return { ...job, wait(ms) {
        if (!Atomics.load(status, 0)) Atomics.wait(status, 0, 0, Math.max(0, ms))
        const code = Atomics.load(status, 0)
        return code > 0 ? 'written' : code < 0 ? 'failed' : 'timeout'
      } }
    },
    waitSync(id, ms) {
      const result = (): WaitResult => (Atomics.load(done, 1) === id ? 'failed' : 'written')
      if (Atomics.load(done, 0) >= id) return result()
      // The thread is still on a write an earlier wait gave up on: the drive still holds it, so don't wait long again.
      const limit = stuckAt && Atomics.load(done, 0) < stuckAt ? Math.min(ms, STUCK_WAIT_MS) : ms
      const end = Date.now() + Math.max(0, limit)
      for (;;) {
        const now = Atomics.load(done, 0)
        if (now >= id) return result()
        const left = end - Date.now()
        if (left <= 0) break
        Atomics.wait(done, 0, now, left)
      }
      stuckAt = Math.max(stuckAt, Atomics.load(done, 0) + 1)
      return 'timeout'
    },
    pending() {
      return waiting.size
    },
    async close() {
      const w = worker
      worker = null
      settleAll('the save thread was closed')
      if (w) await w.terminate()
    }
  }
}

// The app's one save thread (made on first use).
let shared: SaveThread | null = null
let sharedSlow: ((file: string, ms: number) => void) | null = null
export function saveThread(): SaveThread {
  return (shared ??= createSaveThread({ onSlow: (file, ms) => sharedSlow?.(file, ms) }))
}
/** Who hears about a write the drive held for SLOW_SAVE_MS or more (index.ts: the health log). */
export function onSlowSave(fn: ((file: string, ms: number) => void) | null): void {
  sharedSlow = fn
}

// How long quitting waits for each store's last save before it lets go (the drive held it): the quit path is
// synchronous, and the updater and the shell wait for Evani.App to end.
export const QUIT_SAVE_MS = 8_000
