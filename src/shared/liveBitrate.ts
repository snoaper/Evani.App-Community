// Evani Live's bitrate ruler (Computer Setup, owner 2026-12-07: "a draggable slider in kilobits per
// second"; Edit details keeps an optional per-stream override with the same control). Pure: no
// Electron, no React (tests/liveBitrate.test.mjs).
//
//   - The ruler runs from BITRATE_FLOOR up to exactly 3× YouTube's recommended bitrate for the stream's
//     size and frame rate (src/shared/liveQuality.ts LIVE_PRESETS: YouTube's own table).
//   - "Recommended" is a marked tick that moves with the size and frame rate; Reset puts it back.
//   - Above about 1.5× recommended a gentle amber note says a slow connection may stutter. It never
//     blocks.
//   - What goes out: this stream's override, else the computer's choice, else recommended, always kept
//     inside the ruler for the size in use (effectiveKbps). That number is LiveSettings.kbps, which is
//     what the encoder is given (src/main/liveStreamCore.ts encoderArgs: -b:v, -maxrate, -bufsize).

import { kbpsFor } from './liveQuality'

export const BITRATE_FLOOR = 500 // kbps: the lowest the ruler goes (YouTube's floor for 360p is about 400)
export const BITRATE_STEP = 100 // kbps: one notch of the ruler
export const RULER_FACTOR = 3 // the ruler's top: exactly 3× recommended
export const AMBER_FACTOR = 1.5 // above this the amber note shows
export const BITRATE_CEIL = RULER_FACTOR * 30000 // the most any size allows (1440p60: 3 × 30,000)

export interface BitrateRuler {
  min: number
  max: number // exactly RULER_FACTOR × recommended
  recommended: number
  step: number
}

export const recommendedKbps = (height: number, fps: number): number => kbpsFor(height, fps)

export function rulerOf(height: number, fps: number): BitrateRuler {
  const recommended = recommendedKbps(height, fps)
  return { min: BITRATE_FLOOR, max: recommended * RULER_FACTOR, recommended, step: BITRATE_STEP }
}

// A value kept on the ruler, on a whole kbps.
export function onRuler(kbps: number, r: BitrateRuler): number {
  if (!Number.isFinite(kbps)) return r.recommended
  return Math.round(Math.min(r.max, Math.max(r.min, kbps)))
}

// A saved choice from anywhere (a file, the window, the AI): a whole number of kbps the ruler can ever
// show, or null (recommended).
export function cleanKbpsChoice(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  const n = Math.round(raw)
  return n >= BITRATE_FLOOR && n <= BITRATE_CEIL ? n : null
}

export interface BitrateChoice {
  height: number
  fps: number
  bitrateKbps?: number | null // the computer's choice (Computer Setup); null or absent: recommended
  kbpsOverride?: number | null // this stream's override (Edit details); null or absent: none
}

// The bitrate the encoder is given.
export function effectiveKbps(c: BitrateChoice): number {
  const r = rulerOf(c.height, c.fps)
  const want = c.kbpsOverride ?? c.bitrateKbps ?? r.recommended
  return onRuler(want, r)
}

// Where the number came from, in plain words.
export function bitrateSource(c: BitrateChoice): 'override' | 'computer' | 'recommended' {
  if (c.kbpsOverride != null) return 'override'
  if (c.bitrateKbps != null) return 'computer'
  return 'recommended'
}

// The amber note (null: none). Gentle: it never blocks anything. Above YouTube's own top for the size
// (maxKbps, liveQuality.ts) it says plainly what that costs: YouTube flags it, and the upload has to
// carry all of it, all the time, next to everything else this PC sends (2026-12-08: 14,800 kbps on a
// line that carried about 11,000 left the stream at three quarters of real time and YouTube said bad).
export function bitrateNote(kbps: number, recommended: number, maxKbps?: number): string | null {
  if (maxKbps && kbps > maxKbps)
    return `Above YouTube’s top for this size (${kbpsWords(maxKbps)}). YouTube flags it, and your upload must carry all of it with room to spare, or the stream falls behind and YouTube marks it poor.`
  if (kbps <= recommended * AMBER_FACTOR) return null
  return 'Well above what YouTube recommends for this size: a slow connection may stutter.'
}

// ---- Falling behind: more than the connection carries ----
//
// ffmpeg's own bitrate is measured against the stream's time, not the clock, so it keeps reading the
// target even when only part of each second gets out; a stream held back by its connection drops no
// pictures either: the whole chain just runs slower than real time. So the health check also counts
// pictures sent against the clock: realtimeOf is that share (1 = real time).

// Short dips (a busy second, a slow helper) read 0.94 for a moment while the stream keeps up on
// average (2026-12-08, at 5,000 kbps: ffmpeg 1.00x over 30 s): only a real shortfall counts.
export const BEHIND_AT = 0.9 // under this share of real time over ~10 s: falling behind ("Good" at most)
export const POOR_AT = 0.85 // under this: viewers see it ("Poor")
export const REALTIME_MIN_MS = 8000 // at least this much of the window (the first seconds after a restart say nothing)
export const FIT_SHARE = 0.75 // a bitrate that fits: three quarters of what got out, room for the rest of the PC

// Pictures sent per second against the ones asked for, over a window of ms (null: too short to say).
export function realtimeOf(frames: number, ms: number, fps: number): number | null {
  if (!Number.isFinite(frames) || !Number.isFinite(ms) || !Number.isFinite(fps) || ms < REALTIME_MIN_MS || fps <= 0 || frames < 0) return null
  return Math.min(1.5, frames / (ms / 1000) / fps)
}

export interface FallingBehind {
  realtime: number // share of real time, e.g. 0.74
  sentKbps: number // what really gets out
  suggestKbps: number // a bitrate that fits: recommended if it does, else three quarters of what got out
  recommended: boolean // suggestKbps is the recommended bitrate (Reset puts it back)
}

// null: keeping up (or not enough to say).
export function fallingBehind(targetKbps: number, realtime: number | null, recommendedKbps?: number): FallingBehind | null {
  if (realtime === null || !Number.isFinite(targetKbps) || targetKbps <= 0 || realtime >= BEHIND_AT) return null
  const sentKbps = Math.round(targetKbps * realtime)
  const fit = Math.max(BITRATE_FLOOR, Math.floor((sentKbps * FIT_SHARE) / BITRATE_STEP) * BITRATE_STEP)
  const rec = !!recommendedKbps && recommendedKbps <= fit && recommendedKbps < targetKbps
  return { realtime, sentKbps, suggestKbps: rec ? (recommendedKbps as number) : fit, recommended: rec }
}

// The health line's sentence for it, in plain words.
export function behindWords(b: FallingBehind): string {
  const pct = Math.round(b.realtime * 100)
  const fix = b.recommended ? `Press Reset to recommended (${kbpsWords(b.suggestKbps)}) under Computer Setup › Bitrate` : `Lower the bitrate to about ${kbpsWords(b.suggestKbps)} under Computer Setup › Bitrate, or pick a smaller size`
  return `The stream is set to send more than your connection carries: only ${pct}% gets out in time (about ${kbpsWords(b.sentKbps)}), so viewers see stutters. ${fix}.`
}

// The recommended tick's place on the ruler, 0..1 from the left.
export const tickAt = (r: BitrateRuler): number => (r.recommended - r.min) / (r.max - r.min)

const KBPS = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 })
export const kbpsWords = (n: number): string => `${KBPS.format(Math.round(n))} kbps`
