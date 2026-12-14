import fs from 'node:fs'
import path from 'node:path'
import { Worker, isMainThread } from 'node:worker_threads'

// What the replay worker is asked (commonsLedgerReplay.ts): the ledger's folder, whether to keep the lines (an events
// read: only the lines and the report come back, never the state) or the state (keepEvents false), and for an events
// read whether the records a line carried come with it and how much may be kept (ledger.ts MAX_KEPT_BYTES).
export interface ReplayAsk {
  dir: string
  keepEvents: boolean
  checkpoint: boolean
  records?: boolean
  maxKept?: number
}
export type ReplayOut<T> = { ok: T } | { refused: { code: string; words: string } }

// Its own heap ceiling (ledger.ts REPLAY_WORKER_HEAP_MB, repeated here so this file stays free of ledger.ts's values).
const WORKER_HEAP_MB = 2048

/** Use the bundled worker in the app. Source-only tooling uses the yielding decoder directly (null). */
export function replayOnWorker<T>(ask: ReplayAsk): Promise<ReplayOut<T> | null> {
  const file = typeof __dirname === 'string' ? path.join(__dirname, 'commonsLedgerReplay.js') : ''
  if (!isMainThread || !file || !fs.existsSync(file)) return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const done = (out: ReplayOut<T> | null): void => {
      if (settled) return
      settled = true
      resolve(out)
    }
    try {
      const worker = new Worker(file, { workerData: ask, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } })
      worker.once('message', (message) => {
        if (message && typeof message === 'object' && 'refused' in message && message.refused) {
          done({ refused: { code: String(message.refused.code ?? 'error'), words: String(message.refused.words ?? 'The log could not be read') } })
          return
        }
        const result = message?.result as (T & { tornBytes?: unknown }) | undefined
        if (result && result.tornBytes) result.tornBytes = Buffer.from(result.tornBytes as Uint8Array)
        done(result ? { ok: result } : { refused: { code: 'error', words: 'The log could not be read on its own thread' } })
      })
      worker.once('error', (error) => done({ refused: { code: 'error', words: `The log could not be read on its own thread (${String((error as Error)?.message ?? error).slice(0, 160)})` } }))
      worker.once('exit', () => done({ refused: { code: 'error', words: 'The log’s reader stopped before it answered' } }))
    } catch {
      done(null)
    }
  })
}
