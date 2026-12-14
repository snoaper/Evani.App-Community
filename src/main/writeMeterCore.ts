// How much Evani.App's own write helpers write, per file: bytes and calls, so the biggest writers can be ranked per
// minute (disk-writes job, 7 Dec 2026: the owner saw Evani.App near the top of Resource Monitor's disk writers). Off
// unless switched on; when off, each call is one flag check. On in two places only:
//   - tests (startWriteMeter / writeMeterReport), e.g. tests/idleWriteBudget.test.mjs;
//   - a headless test instance started with VIBEDECK_HEADLESS=1 and EVANI_WRITE_METER=<report file>: the report is
//     written there once a minute (straight through fs, never metered itself). Never the owner's running app.
// The helpers that report here: atomicWriteCore.ts (both writers), saveThreadCore.ts (the store files), the cost
// ledgers (projectCostsCore.ts) and the app's logs (health.ts appendLog). No Electron here.

import fs from 'node:fs'

export interface WriteRow {
  file: string
  calls: number
  bytes: number
}

export interface WriteMeterReport {
  seconds: number
  bytes: number
  bytesPerMinute: number
  rows: (WriteRow & { bytesPerMinute: number; callsPerMinute: number })[]
}

let on = false
let since = Date.now()
const rows = new Map<string, WriteRow>()

// A temporary file (`<file>.<pid>.<n>.tmp`) counts as the file it becomes.
const target = (file: string): string => file.replace(/\.\d+\.\d+\.tmp$/, '')

export function meterWrite(file: string, data: string | Uint8Array | number): void {
  if (!on) return
  const bytes = typeof data === 'number' ? data : typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
  const key = target(file)
  const row = rows.get(key)
  if (row) {
    row.calls++
    row.bytes += bytes
  } else rows.set(key, { file: key, calls: 1, bytes })
}

export function startWriteMeter(now = Date.now()): void {
  on = true
  since = now
  rows.clear()
}

export function stopWriteMeter(): void {
  on = false
}

export function writeMeterOn(): boolean {
  return on
}

export function writeMeterReport(now = Date.now()): WriteMeterReport {
  const seconds = Math.max(0.001, (now - since) / 1000)
  const perMin = (n: number) => Math.round((n * 60) / seconds)
  const list = [...rows.values()].sort((a, b) => b.bytes - a.bytes).map((r) => ({ ...r, bytesPerMinute: perMin(r.bytes), callsPerMinute: perMin(r.calls) }))
  const bytes = list.reduce((n, r) => n + r.bytes, 0)
  return { seconds, bytes, bytesPerMinute: perMin(bytes), rows: list }
}

// The headless test instance's switch (see the top).
const reportFile = process.env.VIBEDECK_HEADLESS === '1' ? process.env.EVANI_WRITE_METER : undefined
if (reportFile) {
  startWriteMeter()
  const timer = setInterval(() => {
    try {
      fs.writeFileSync(reportFile, JSON.stringify(writeMeterReport(), null, 1))
    } catch {
      // The meter must never be the thing that fails.
    }
  }, 60_000)
  timer.unref?.()
}
