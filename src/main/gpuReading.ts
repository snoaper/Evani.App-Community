// The graphics card's latest readings (how busy it is, 0-100), kept by the resource guard's look (resourceGuard.ts: every
// 45 seconds while the processes panel lists something) and read by the computer queue for its graphics-card bound
// (computerQueueOutsideCore.ts gpuHolders, SAFE-17). No I/O of its own; an unknown reading is never kept.

// The card counts as busy when a look within this window read at least GPU_CARD_BUSY_PERCENT. Evani.App's own window and
// the desktop alone read about 0-25% on the owner's RTX 4060 Ti (8 Nov 2026); a render or a test browser that renders reads
// more. One look is a short sample, so the busiest one in the window decides.
export const GPU_CARD_BUSY_PERCENT = 30
export const GPU_BUSY_WINDOW_MS = 90_000

let readings: { percent: number; at: number }[] = []

export function setGpuReading(percent: number | null, at = Date.now()): void {
  if (percent === null || !Number.isFinite(percent)) return
  readings.push({ percent: Math.max(0, Math.min(100, percent)), at })
  readings = readings.filter((r) => at - r.at <= GPU_BUSY_WINDOW_MS)
}

/** Busy (a recent look read GPU_CARD_BUSY_PERCENT or more), idle, or null: no recent reading (in doubt, treated as idle). */
export function gpuCardBusy(now = Date.now()): boolean | null {
  const recent = readings.filter((r) => now - r.at <= GPU_BUSY_WINDOW_MS)
  if (!recent.length) return null
  return recent.some((r) => r.percent >= GPU_CARD_BUSY_PERCENT)
}
