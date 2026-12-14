// Frame timing for the Motion tab, one source for the preview, the timeline, every export and the
// audio mix (src/shared/motion*.ts, src/renderer/src/motion/). Frame i is the moment i / fps; a
// project has round(duration * fps) frames, so frame and sample positions never drift apart.
// Pure: no DOM, no Electron. tests/motion.test.mjs.

export const MOTION_SAMPLE_RATE = 48_000
export const MOTION_MAX_FPS = 60
export const MOTION_MAX_SECONDS = 300

export const frameCount = (duration: number, fps: number): number => Math.max(1, Math.round(clampNum(duration, 0, MOTION_MAX_SECONDS) * clampNum(fps, 1, MOTION_MAX_FPS)))
export const frameTime = (i: number, fps: number): number => i / fps
// Microseconds, as WebCodecs and both containers count them; rounding per frame (not adding up a
// rounded step) keeps frame n exactly at round(n * 1e6 / fps).
export const frameTimestampUs = (i: number, fps: number): number => Math.round((i * 1_000_000) / fps)
export const frameDurationUs = (i: number, fps: number): number => frameTimestampUs(i + 1, fps) - frameTimestampUs(i, fps)
// The frame on screen at time t (seconds): the last one that started at or before it.
export const frameAt = (t: number, fps: number, frames: number): number => Math.min(Math.max(0, frames - 1), Math.max(0, Math.floor(t * fps + 1e-6)))
// A time snapped to its frame's start.
export const snapToFrame = (t: number, fps: number, frames: number): number => frameTime(frameAt(t, fps, frames), fps)
export const sampleAt = (t: number, sampleRate = MOTION_SAMPLE_RATE): number => Math.round(t * sampleRate)

// "3.2s", "12.0s", "1:05.4": how a moment is written in prompts and on the timeline.
export function timeLabel(t: number): string {
  const s = Math.max(0, Math.round(t * 10) / 10)
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}

function clampNum(x: number, a: number, b: number): number {
  return Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : a
}
