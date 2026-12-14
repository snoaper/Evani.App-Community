// The whole PC's latest CPU reading, kept by the resource guard's free 12-second look (resourceGuard.ts) and read by
// the computer queue to admit heavy jobs by real headroom (computerQueueCore.ts). No I/O of its own.
//
// Since the 18 Nov 2026 freezes the reading the queue gets is the admission load (cpuLoadCore.ts): it counts the main
// cores when helpers' work is kept to them, full small cores when it isn't, and the processor queue, from each core's
// load (kept here with the average) and the process owner's last `cores` answer (setCoreInfo).

import os from 'node:os'
import { admissionLoad, type CoreInfo } from './cpuLoadCore'

let last: { percent: number; at: number; perCore: number[] | null } | null = null
let info: CoreInfo | null = null

export function setCpuReading(percent: number | null, at = Date.now(), perCore: readonly number[] | null = null): void {
  if (percent === null || !Number.isFinite(percent)) return
  last = { percent: Math.max(0, Math.min(100, percent)), at, perCore: perCore ? [...perCore] : null }
}

/** The process owner's answer on the small cores and the processor queue (resourceGuard.ts asks each look). */
export function setCoreInfo(next: CoreInfo | null): void {
  info = next
}

/**
 * The latest reading, or null when none is fresh (older than maxAgeMs: the guard stopped looking). `percent` is the load
 * the queue admits by, of `cores` cores (the ones a new job may use); `basis` says what it counts besides the average.
 */
export function cpuReading(maxAgeMs = 60_000, now = Date.now(), total = last?.perCore?.length || os.cpus().length || 1): { percent: number; at: number; cores?: number; basis?: string } | null {
  if (!last || now - last.at > maxAgeMs) return null
  if (!last.perCore && !info) return { percent: last.percent, at: last.at }
  const load = admissionLoad({ percent: last.percent, perCore: last.perCore, info, total, now })
  return { percent: load.percent, at: last.at, cores: load.cores, ...(load.basis ? { basis: load.basis } : {}) }
}
