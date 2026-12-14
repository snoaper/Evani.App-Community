// The system's whole-tree watch of one project folder, on a thread of its own (src/main/files.ts watchProject;
// bundled next to index.js as filesWatchWorker.js, electron.vite.config.ts). Every change the system reports is sorted
// here (filesWatchCore.ts watchFilter), so a burst of thousands (a helper's build, an install, a checkout) never
// stalls the main thread; the main thread gets each path once, in batches.
//
//   workerData { root, everyMs, max }
//   -> { paths: string[], overflow: boolean }   a batch of changes worth showing
//   -> { error: string }                         the watch couldn't start or stopped (the main thread takes over)

import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { createBatcher, watchFilter } from './filesWatchCore'

const { root, everyMs, max } = workerData as { root: string; everyMs: number; max: number }
const port = parentPort!
const keep = watchFilter(root)
const batch = createBatcher({ everyMs, max, send: (b) => port.postMessage(b) })

try {
  const fsw = fs.watch(root, { recursive: true, persistent: true })
  fsw.on('change', (_event, filename) => {
    const rel = keep(filename as string | null)
    if (rel) batch.add(rel)
  })
  fsw.on('error', (e) => {
    batch.flush()
    port.postMessage({ error: String((e as Error)?.message ?? e) })
    fsw.close()
  })
  port.on('message', (m: unknown) => {
    if (m === 'close') {
      batch.close()
      fsw.close()
      port.close()
    }
  })
} catch (e) {
  port.postMessage({ error: String((e as Error)?.message ?? e) })
}
