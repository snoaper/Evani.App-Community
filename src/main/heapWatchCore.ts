// The main process's own JavaScript memory, for the crash marker (freezeWatch.ts last-activity.json) and the health log.
//
// Why (crash reports 638f7d59, 16 Nov 2026, and 1d4a6c50 / 1853a107, 21 Nov 2026): the background program that runs
// Evani.App's main process stopped because its JavaScript memory reached its limit (about 4.2 GB; 4,081 MB in use on
// 16 Nov), and on 21 Nov its crash file couldn't be read, so nothing said how full it was or what it was doing. Now the
// marker keeps the last reading, and each time it climbs past 70, 80 or 90 percent of the limit a line joins the crash
// trail ("Evani.App's JavaScript memory is at 3,050 of 4,288 MB (71%)"), so the next report says so even without a
// readable crash file (nativeCrashCore.ts). Electron-free (tests/nodeReport.test.mjs).

export interface HeapReading {
  usedMB: number // JavaScript memory in use
  limitMB: number // the most it may use before Node stops the program
  at?: number // when it was read
}

export const HEAP_BANDS = [0.7, 0.8, 0.9] as const
export const HEAP_NEAR = 0.8 // at or past this share of the limit, a crash is most likely the memory running out

const mb = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v / 1048576) : 0)

/** A reading from v8.getHeapStatistics(); null when it says nothing usable. */
export function heapReading(s: { used_heap_size?: number; heap_size_limit?: number } | null | undefined, at?: number): HeapReading | null {
  const usedMB = mb(s?.used_heap_size)
  const limitMB = mb(s?.heap_size_limit)
  if (!limitMB || !usedMB) return null
  return { usedMB, limitMB, ...(typeof at === 'number' ? { at } : {}) }
}

/** The highest band the reading has reached (an index into HEAP_BANDS), or -1 below the first. */
export function heapBand(r: HeapReading | null | undefined): number {
  if (!r || !r.limitMB) return -1
  const share = r.usedMB / r.limitMB
  let band = -1
  HEAP_BANDS.forEach((b, i) => {
    if (share >= b) band = i
  })
  return band
}

/** Whether a new line is due: the band rose past the last one noted (a fall only lowers the mark, silently). */
export function heapStep(r: HeapReading | null | undefined, lastBand: number): { band: number; note: boolean } {
  const band = heapBand(r)
  return { band, note: band > lastBand }
}

const n = (v: number): string => v.toLocaleString('en-GB')
export const heapPercent = (r: HeapReading): number => Math.round((r.usedMB / r.limitMB) * 100)
export const heapLine = (r: HeapReading): string => `Evani.App's JavaScript memory is at ${n(r.usedMB)} of ${n(r.limitMB)} MB (${heapPercent(r)}%)`

/** A reading from a marker or a report (anything), checked; null when it isn't one. */
export function heapOf(v: unknown): HeapReading | null {
  const o = v as { usedMB?: unknown; limitMB?: unknown; at?: unknown } | null
  if (!o || typeof o !== 'object') return null
  const usedMB = Number(o.usedMB)
  const limitMB = Number(o.limitMB)
  if (!Number.isFinite(usedMB) || !Number.isFinite(limitMB) || usedMB <= 0 || limitMB <= 0) return null
  return { usedMB: Math.round(usedMB), limitMB: Math.round(limitMB), ...(typeof o.at === 'number' ? { at: o.at } : {}) }
}

export const heapNear = (r: HeapReading | null | undefined): boolean => !!r && r.limitMB > 0 && r.usedMB / r.limitMB >= HEAP_NEAR
