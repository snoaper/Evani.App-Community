// The tab timing log (src/shared/tabOpenTiming.ts): one JSON line per tab open, click to first content, in
// logs/tab-open.log of the data folder. Written without blocking Evani.App's one thread (async, best effort), and
// kept small (the older half moves to tab-open.log.old past TAB_TIMING_LOG_MAX_BYTES).

import fs from 'node:fs'
import path from 'node:path'
import { TAB_FIRST_CONTENT_GOAL_MS, TAB_TIMING_CHANNEL, TAB_TIMING_LOG, TAB_TIMING_LOG_MAX_BYTES, readTabOpenRecord } from '../shared/tabOpenTiming'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function createTabOpenLog(dataDir: string, now: () => number = Date.now) {
  const file = path.join(dataDir, 'logs', TAB_TIMING_LOG)
  let chain: Promise<void> = Promise.resolve()
  const write = async (line: string): Promise<void> => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    try {
      if ((await fs.promises.stat(file)).size > TAB_TIMING_LOG_MAX_BYTES) await fs.promises.rename(file, `${file}.old`)
    } catch {
      // no log yet
    }
    await fs.promises.appendFile(file, line)
  }
  return {
    file,
    // One record from the window; false when it isn't a record. Lines are written in order, one at a time.
    record(raw: unknown): boolean {
      const r = readTabOpenRecord(raw)
      if (!r) return false
      const line = JSON.stringify({ at: new Date(now()).toISOString(), ...r, ...(r.ms > TAB_FIRST_CONTENT_GOAL_MS ? { slow: true } : {}) }) + '\n'
      chain = chain.then(() => write(line)).catch(() => {
        // the log is best effort
      })
      return true
    },
    flushed: () => chain
  }
}

export function registerTabOpenTiming(handle: Handle, dataDir: string): void {
  const log = createTabOpenLog(dataDir)
  handle(TAB_TIMING_CHANNEL, (raw: unknown) => {
    log.record(raw)
  })
}
