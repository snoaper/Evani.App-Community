// One read-only scanner for full plugin views. Every request keeps its own inputs
// and answer; a busy scanner never makes the interface's Node thread do its work.
import { Worker } from 'node:worker_threads'
import type { PluginEntry } from '../shared/plugins'
import type { PluginEntriesInput } from './pluginsCore'

export type PluginScanInput = Omit<PluginEntriesInput, 'hashOf'>

// All projects share one plugins file. A later uninstall must not overtake
// an earlier install while that install awaits its validation scan.
export function pluginChangeQueue() {
  let tail = Promise.resolve()
  return <T>(change: () => Promise<T>): Promise<T> => {
    const result = tail.then(change)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
}

export function createPluginScanner(file: string | URL, options: { execArgv?: string[] } = {}) {
  let worker: Worker | null = null
  let next = 0
  const waiting = new Map<number, { resolve: (value: PluginEntry[]) => void; reject: (error: Error) => void }>()
  const fail = (w: Worker, error: Error) => {
    if (worker !== w) return
    worker = null
    for (const request of waiting.values()) request.reject(error)
    waiting.clear()
    return w.terminate()
  }
  return {
    scan(input: PluginScanInput): Promise<PluginEntry[]> {
      return new Promise((resolve, reject) => {
        try {
          if (!worker) {
            const w = new Worker(file, { execArgv: options.execArgv ?? [] })
            worker = w
            w.on('message', (message: { id: number; entries?: PluginEntry[]; error?: string }) => {
              if (worker !== w) return
              const request = waiting.get(message.id)
              if (!request) return
              waiting.delete(message.id)
              if (!waiting.size) w.unref()
              if (message.error !== undefined) request.reject(new Error(message.error))
              else if (Array.isArray(message.entries)) request.resolve(message.entries)
              else request.reject(new Error('The add-on scan returned no list.'))
            })
            w.on('error', (error) => { void fail(w, error) })
            w.on('exit', (code) => { void fail(w, new Error(`The add-on scanner stopped (${code}).`)) })
            w.unref()
          }
          const w = worker
          const id = ++next
          waiting.set(id, { resolve, reject })
          w.ref()
          try {
            w.postMessage({ id, input })
          } catch (error) {
            waiting.delete(id)
            if (!waiting.size) w.unref()
            reject(error)
          }
        } catch (error) {
          reject(error)
        }
      })
    },
    async close(): Promise<void> {
      const w = worker
      if (!w) return
      await fail(w, new Error('The add-on scanner was closed.'))
    }
  }
}
