// Bundled next to index.js for both the Rust sidecar and the Electron harness.
import { parentPort } from 'node:worker_threads'
import { buildEntries, folderHash } from './pluginsCore'
import type { PluginScanInput } from './pluginsScanCore'

parentPort!.on('message', ({ id, input }: { id: number; input: PluginScanInput }) => {
  try {
    const entries = buildEntries({ ...input, hashOf: (dir) => folderHash(dir)?.hash ?? null })
    parentPort!.postMessage({ id, entries })
  } catch (error) {
    parentPort!.postMessage({ id, error: String((error as Error)?.message ?? error) })
  }
})
