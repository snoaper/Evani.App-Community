// The count-up behind Disk clean-up's numbers (no Electron, no React): a figure that changes eases from what it
// showed to its new value instead of jumping. The renderer's hook (renderer/src/countUp.ts) calls countUpValue on
// every animation frame; with "reduce motion" on, the duration is 0 and the value is the new one at once.

export const COUNT_UP_MS = 520

export const easeOutCubic = (t: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3)

// How long a change takes to show: nothing at all when the person asked for less motion.
export const countUpDuration = (reducedMotion: boolean, ms: number = COUNT_UP_MS): number => (reducedMotion ? 0 : ms)

// The value `elapsedMs` after the change began: `from` at the start, `to` at the end and from then on, in between an
// ease-out (quick at first, settling), never past either end.
export function countUpValue(from: number, to: number, elapsedMs: number, durationMs: number = COUNT_UP_MS): number {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return Number.isFinite(to) ? to : 0
  if (from === to || !(durationMs > 0) || elapsedMs >= durationMs) return to
  if (elapsedMs <= 0) return from
  return from + (to - from) * easeOutCubic(elapsedMs / durationMs)
}
