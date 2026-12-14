// Tab usage, main-process side, Electron-free (wired in evaniPlatform.ts; the counting and the
// plain-words text in src/shared/tabUsage.ts; the server in platform/server/src/tabUsage.ts).
//
// The window hands over small whole-number deltas; this adds them up (one row per tab, so the
// "queue" can never hold more than the number of tabs). Every 15 minutes, and when Evani.App
// quits, the totals are sent in one batch. A failed send puts the numbers back and tries again
// after 1, 5, then 15 minutes (the 15-minute round also retries). Nothing here waits on the UI:
// add() only does arithmetic, sending runs off a timer, one at a time, with its own time limit
// (the client's), and its errors are swallowed. The totals are also written to a small file at
// quit and read back at the next start, so a batch the quit could not send is not lost.
// Only { installId, tabs: [{ tab, activations, seconds }] } ever leaves (platform/protocol/tabUsage.ts).

import { readTabUsageBatch, type TabUsageBatch } from '../../platform/protocol/tabUsage'
import { cleanUsageRows, mergeUsageRows, TAB_USAGE_RETRY_MS, TAB_USAGE_SEND_EVERY_MS, type TabUsageRow } from '../shared/tabUsage'

export interface TabUsageFiles {
  read(): string | null
  write(text: string): void
  remove(): void
}

export interface TabUsageDeps {
  send(batch: TabUsageBatch): Promise<void> // rejects when the batch did not arrive
  id(): string
  files?: TabUsageFiles
  every?: number
  setRepeat?: (fn: () => void, ms: number) => { unref?(): void }
  setTimer?: (fn: () => void, ms: number) => { unref?(): void }
}

export interface TabUsage {
  add(rows: unknown): void
  flush(): Promise<boolean> // true: sent (or nothing to send)
  quit(): Promise<void> // keep to disk, then one last try; never throws
  pending(): TabUsageRow[]
}

export function startTabUsage(d: TabUsageDeps): TabUsage {
  let totals: TabUsageRow[] = []
  let busy = false
  let failures = 0
  let retryArmed = false
  const later = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const repeat = d.setRepeat ?? ((fn, ms) => setInterval(fn, ms))

  const keep = (): void => {
    try {
      if (!d.files) return
      if (totals.length) d.files.write(JSON.stringify({ tabs: totals }))
      else d.files.remove()
    } catch {}
  }
  // A batch left by a quit that could not send it.
  try {
    const saved = JSON.parse(d.files?.read() ?? 'null')
    if (saved && Array.isArray(saved.tabs)) totals = cleanUsageRows(saved.tabs)
  } catch {}

  const flush = async (): Promise<boolean> => {
    if (busy) return false
    if (!totals.length) return true
    const taken = totals
    totals = []
    const batch = readTabUsageBatch({ installId: d.id(), tabs: taken })
    if (!batch) return true // nothing valid to send; dropped rather than retried forever
    busy = true
    try {
      await d.send(batch)
      failures = 0
      keep()
      return true
    } catch {
      // Put the numbers back (added to anything counted meanwhile) and try again later.
      totals = mergeUsageRows(taken, totals)
      armRetry()
      return false
    } finally {
      busy = false
    }
  }

  function armRetry(): void {
    if (retryArmed) return
    retryArmed = true
    const wait = TAB_USAGE_RETRY_MS[Math.min(failures, TAB_USAGE_RETRY_MS.length - 1)]
    failures++
    later(() => {
      retryArmed = false
      void flush()
    }, wait).unref?.()
  }

  repeat(() => void flush(), d.every ?? TAB_USAGE_SEND_EVERY_MS).unref?.()

  return {
    add(rows) {
      totals = mergeUsageRows(totals, cleanUsageRows(rows))
    },
    flush,
    async quit() {
      try {
        keep()
        await flush()
      } catch {}
    },
    pending: () => totals.map((r) => ({ ...r }))
  }
}
