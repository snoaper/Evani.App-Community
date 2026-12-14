// Shred project's worker thread (shredJobCore.ts runShredJob; the Evani Bible's SAFE-50): a confirmed shred's file work
// (its look, sizes, removal and the sweep after it) runs here, never on the main thread. Bundled as its own file
// (electron.vite.config.ts); without it the job runs in the main process as before.
import { parentPort, workerData } from 'node:worker_threads'
import { listRunning } from './diskScanCore'
import { workerMain, type ShredWorkerData } from './shredJobCore'

if (parentPort) void workerMain(parentPort, workerData as ShredWorkerData, { running: listRunning })
