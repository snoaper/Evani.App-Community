// The file record's database checkpoints, run on a thread of their own (21 Nov 2026, scripts/load-stall-check.mjs:
// the once-a-second PASSIVE checkpoint ran on the main thread and, with the drive busy, held it like any other disk
// write). A second connection to the same database, on a worker thread, copies the write-ahead log into the database
// file there; the main connection keeps writing meanwhile (WAL: a PASSIVE checkpoint never blocks writers or readers,
// and never waits for them). One checkpoint at a time; asks while one runs make one more after it. No Electron here:
// tests/walCheckpoint.test.mjs.

import { Worker } from 'node:worker_threads'

export interface WalCheckpointer {
  /** A checkpoint soon (one more after the one running, if any). */
  request(): void
  /** Checkpoints done (for tests and support). */
  done(): number
  /** Resolves once no checkpoint is running or waiting. */
  idle(): Promise<void>
  /** Ends the thread (its connection closes first, so the main connection is the last one open). */
  close(): Promise<void>
}

// The thread's code (CommonJS or module: no file to find in a bundle, as saveThreadCore.ts).
const THREAD_CODE = `
const load = typeof require === 'function' ? require : process.getBuiltinModule
const { parentPort, workerData } = load('node:worker_threads')
const { DatabaseSync } = load('node:sqlite')
let db = null
parentPort.on('message', (m) => {
  if (m === 'close') { try { db && db.close() } catch {} db = null; parentPort.postMessage({ closed: true }); return }
  let ok = true, error
  try {
    if (!db) {
      db = new DatabaseSync(workerData.file)
      db.exec('PRAGMA busy_timeout=0; PRAGMA wal_autocheckpoint=0;')
    }
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  } catch (e) {
    ok = false
    error = String((e && e.message) || e).slice(0, 200)
    try { db && db.close() } catch {}
    db = null // opened again next time
  }
  parentPort.postMessage({ ok, error })
})
`

export function createWalCheckpointer(file: string, opts: { onError?: (why: string) => void } = {}): WalCheckpointer {
  let worker: Worker | null = null
  let running = false
  let again = false
  let count = 0
  let closed = false
  let idleWaiters: (() => void)[] = []
  const settle = () => {
    if (running || again) return
    const w = idleWaiters
    idleWaiters = []
    for (const fn of w) fn()
  }
  const start = (): Worker => {
    const w = new Worker(THREAD_CODE, { eval: true, workerData: { file }, resourceLimits: { maxOldGenerationSizeMb: 64 } })
    w.on('message', (m: { ok?: boolean; error?: string; closed?: boolean }) => {
      if (m.closed) return
      running = false
      count++
      if (!m.ok && m.error) { try { opts.onError?.(m.error) } catch { /* telling must never stop it */ } }
      if (again && !closed) { again = false; run() } else { w.unref(); settle() }
    })
    const gone = () => {
      if (worker !== w) return
      worker = null
      running = false
      settle()
    }
    w.on('error', (e) => { try { opts.onError?.(String((e as Error)?.message ?? e)) } catch { /* as above */ } ; gone() })
    w.on('exit', gone)
    w.unref()
    return w
  }
  const run = (): void => {
    if (closed) return
    running = true
    try {
      worker ??= start()
      worker.ref()
      worker.postMessage('run')
    } catch (e) {
      running = false
      try { opts.onError?.(String((e as Error)?.message ?? e)) } catch { /* as above */ }
      settle()
    }
  }
  return {
    request() {
      if (closed) return
      if (running) { again = true; return }
      run()
    },
    done: () => count,
    idle: () => (running || again ? new Promise<void>((resolve) => idleWaiters.push(resolve)) : Promise.resolve()),
    async close() {
      closed = true
      again = false
      const w = worker
      worker = null
      if (!w) return settle()
      // Its connection closed before the thread ends; a checkpoint still running finishes first (one message at a time).
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2_000)
        t.unref?.()
        w.on('message', (m: { closed?: boolean }) => { if (m.closed) { clearTimeout(t); resolve() } })
        w.on('exit', () => { clearTimeout(t); resolve() })
        try { w.ref(); w.postMessage('close') } catch { clearTimeout(t); resolve() }
      })
      await w.terminate().catch(() => 0)
      running = false
      settle()
    }
  }
}
