import { parentPort, workerData } from 'node:worker_threads'
import { decodeLedgerLog } from './commons/ledger.ts'
import type { ReplayAsk } from './commons/ledgerReplay.ts'

// The ledger's replay worker (commons/ledgerReplay.ts). Only what was asked crosses back to the main thread: for an
// events read the kept lines and the report (never the state, with every record), for a state read the state alone.
if (parentPort) {
  const port = parentPort
  const ask = workerData as ReplayAsk
  void decodeLedgerLog(ask.dir, ask.keepEvents, ask.checkpoint, { records: ask.records, maxKept: ask.maxKept }).then(
    (result) => port.postMessage({ result: ask.keepEvents ? { events: result.events, report: result.report, kept: result.kept } : result }),
    (error: unknown) => port.postMessage({ refused: { code: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'error', words: String((error as Error)?.message ?? error).slice(0, 380) } })
  )
}
