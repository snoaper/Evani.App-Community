import { Worker } from 'node:worker_threads'

// Windows delivers recursive directory changes asynchronously. The list is synchronous, so a
// watcher on its own event loop can see even a write followed immediately by another scan.
// Only the list uses this hint. Opening, granting access and running actions still walk the files.
const WATCH = `
  const { parentPort } = require('node:worker_threads')
  const fs = require('node:fs')
  const roots = new Map()
  let version = 0
  parentPort.on('message', ({ root, reply }) => {
    let entry = roots.get(root)
    // A watch follows a renamed folder. Never use it to answer for its replacement.
    let identity
    try {
      const st = fs.lstatSync(root, { bigint: true })
      if (st.isDirectory() && st.ino) identity = String(st.dev) + '/' + st.ino
    } catch {}
    if (entry && entry.identity !== identity) {
      entry.close()
      entry = undefined
    }
    if (!entry) {
      try {
        if (!identity) throw new Error('No directory identity')
        const watcher = fs.watch(root, { recursive: true }, () => {
          if (roots.get(root) !== entry) return
          entry.version = ++version
          // A change can arrive while the caller is still walking earlier tabs.
          if (entry.reply) Atomics.store(entry.reply, 0, entry.version)
        })
        entry = { identity, version: ++version }
        roots.set(root, entry)
        const close = () => {
          if (roots.get(root) !== entry) return
          roots.delete(root)
          if (entry.reply) Atomics.store(entry.reply, 0, -1)
          clearTimeout(entry.timer)
          watcher.close()
        }
        entry.close = close
        watcher.on('error', close).on('close', close)
        if (roots.size > 16) roots.values().next().value.close()
      } catch {
        Atomics.store(reply, 0, -1)
        Atomics.notify(reply, 0)
        return
      }
    }
    clearTimeout(entry.timer)
    entry.timer = setTimeout(entry.close, 60_000)
    // Let queued directory notifications run before reporting the generation.
    setImmediate(() => setImmediate(() => {
      entry.reply = reply
      Atomics.store(reply, 0, roots.get(root) === entry ? entry.version : -1)
      Atomics.notify(reply, 0)
    }))
  })
`

let worker: Worker | undefined
let generation = 0

/** Start before scanning the built-ins. Only folders walked after the watch is ready
 * can reuse stats next time. A replacement worker never reuses a token. */
export function requestTabFolderVersion(root: string): (() => string | null) | null {
  if (process.platform !== 'win32') return null
  try {
    const starting = !worker
    if (!worker) {
      const w = new Worker(WATCH, { eval: true, execArgv: [] })
      generation++
      const ended = () => { if (worker === w) worker = undefined }
      w.on('error', ended).on('exit', ended)
      w.unref()
      worker = w
    }
    const reply = new Int32Array(new SharedArrayBuffer(4))
    worker.postMessage({ root, reply })
    const prefix = generation + '/'
    let waited = false
    return () => {
      // Wait at most once per scan. A busy PC may finish starting the watcher
      // during the first folders' full reads. Pick it up for the rest as it does.
      if (!waited && Atomics.load(reply, 0) === 0) Atomics.wait(reply, 0, 0, starting ? 150 : 30)
      waited = true
      const version = Atomics.load(reply, 0)
      return version > 0 ? prefix + version : null
    }
  } catch {
    return null
  }
}
