// The computer's memory, read the right way for each system (the rules and why: systemMemoryCore.ts).
// No Electron. memoryNow() answers at once from the last reading; on macOS it asks sysctl again in
// the background when that reading is older than READ_EVERY_MS (one small call, never two at once).
//
// Also the "one heavy job at a time" switch the computer queue asks (computerQueue.ts tight):
//   - memory is tight now (tightWhy), or
//   - a careful start: Evani.App closed unexpectedly twice in a row on a small computer
//     (freezeWatch.ts), so for CAREFUL_MS after the start heavy jobs go one at a time.

import { execFile } from 'node:child_process'
import os from 'node:os'
import { MAC_SYSCTL_NAMES, parseMacSysctl, readingOf, tightWhy, type MacMemory, type MemoryReading } from './systemMemoryCore'

const READ_EVERY_MS = 15_000
const SYSCTL = '/usr/sbin/sysctl'

let mac: MacMemory | null = null
let macAt = 0
let reading = false

function refreshMac(): void {
  if (process.platform !== 'darwin' || reading || Date.now() - macAt < READ_EVERY_MS) return
  reading = true
  try {
    execFile(SYSCTL, MAC_SYSCTL_NAMES, { timeout: 3000, windowsHide: true, maxBuffer: 64 * 1024 }, (_err, stdout) => {
      // A name this macOS doesn't know makes sysctl fail, but it still prints the others.
      const got = parseMacSysctl(String(stdout ?? ''))
      if (typeof got.level === 'number' || got.pressure) mac = got
      macAt = Date.now()
      reading = false
    })
  } catch {
    macAt = Date.now()
    reading = false
  }
}

export function memoryNow(): MemoryReading {
  refreshMac()
  return readingOf({ platform: process.platform, totalBytes: os.totalmem(), freeBytes: os.freemem(), mac })
}

// ---- One heavy job at a time ----

export const CAREFUL_MS = 30 * 60_000
let careful: { until: number; why: string } | null = null

export function startCarefully(why: string, ms = CAREFUL_MS): void {
  careful = { until: Date.now() + ms, why }
}

// The careful start's reason while it lasts, or null.
export const carefulWhy = (): string | null => (careful && Date.now() < careful.until ? careful.why : null)

// Why heavy jobs should go one at a time right now, in plain words, or null.
export function oneAtATimeWhy(): string | null {
  return carefulWhy() ?? tightWhy(memoryNow())
}
