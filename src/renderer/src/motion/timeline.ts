// The Motion tab's timeline, the pure part (components/MotionPanel.tsx draws it): where a moment
// sits on the bar and back, the ruler's ticks, the sound clips as blocks in rows, the prompts'
// times, and the seek queue that keeps at most one seek going to the stage page.
// Pure: no DOM, no React. tests/motionTimeline.test.mjs.

import type { AudioClip, AudioKind } from '../../../shared/motionAudio'
import { PRESETS } from '../../../shared/motionAudio'
import { promptTime, type MotionHistoryEntry } from '../../../shared/motion'
import { frameAt, frameCount, snapToFrame } from '../../../shared/motionTime'

const clamp = (x: number, a: number, b: number): number => (Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : a)

// ---- Moments and positions ----

// A moment as a fraction of the bar (0 at the start, 1 at the end).
export const timeToFrac = (t: number, duration: number): number => (duration > 0 ? clamp(t / duration, 0, 1) : 0)

// A spot on the bar (x pixels from its left edge, the bar `width` wide) as a moment, in seconds.
export const xToTime = (x: number, width: number, duration: number): number => (width > 0 ? clamp(x / width, 0, 1) * duration : 0)

// The same, snapped to the start of the frame it lands in (the scrubber only ever shows whole frames).
export function xToFrameTime(x: number, width: number, duration: number, fps: number): number {
  return snapToFrame(xToTime(x, width, duration), fps, frameCount(duration, fps))
}

// The last frame's start: the furthest the playhead goes (End, and where playing stops).
export const lastFrameTime = (duration: number, fps: number): number => (frameCount(duration, fps) - 1) / fps

// One frame back or forward (Left / Right), staying inside the video.
export function stepFrame(t: number, delta: number, duration: number, fps: number): number {
  const frames = frameCount(duration, fps)
  const i = clamp(frameAt(t, fps, frames) + delta, 0, frames - 1)
  return i / fps
}

// "1.20s / 8.00s · frame 36", under the preview.
export function timeReadout(t: number, duration: number, fps: number): string {
  const frames = frameCount(duration, fps)
  return `${t.toFixed(2)}s / ${duration.toFixed(2)}s · frame ${frameAt(t, fps, frames)}`
}

// The scrubber's spoken value: "1.20 seconds".
export const spokenTime = (t: number): string => `${t.toFixed(2)} seconds`

// ---- The ruler ----

export interface RulerTick {
  t: number
  major: boolean // a labelled tick
  label?: string
}

const STEPS = [1, 2, 5, 10, 15, 30, 60]

// A tick per second; on a short bar (or a long video) the labelled ticks space out to 2, 5, 10...
// seconds so labels never run into each other, and half-seconds show between them when there's room.
export function rulerTicks(duration: number, width: number, minLabelPx = 48): RulerTick[] {
  if (!(duration > 0) || !(width > 0)) return []
  const pxPerSec = width / duration
  const step = STEPS.find((s) => s * pxPerSec >= minLabelPx) ?? STEPS[STEPS.length - 1]
  const ticks: RulerTick[] = []
  // Unlabelled ticks every second (when the step is bigger and seconds aren't too dense), else halves.
  const minor = step === 1 ? (pxPerSec >= 24 ? 0.5 : 0) : pxPerSec >= 6 ? 1 : 0
  const n = Math.floor(duration / step + 1e-9)
  for (let i = 0; i <= n; i++) {
    const t = i * step
    ticks.push({ t, major: true, label: secondsLabel(t) })
  }
  if (minor > 0) {
    const m = Math.floor(duration / minor + 1e-9)
    for (let i = 1; i <= m; i++) {
      const t = Math.round(i * minor * 1000) / 1000
      if (Math.abs(t / step - Math.round(t / step)) < 1e-9) continue // already a labelled one
      ticks.push({ t, major: false })
    }
  }
  return ticks.sort((a, b) => a.t - b.t)
}

const secondsLabel = (t: number): string => (t < 60 ? `${t}s` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`)

// ---- Sound clips as blocks ----

export interface ClipBlock {
  id: string
  kind: AudioKind
  label: string // "Pop", "track.wav", "zap"
  title: string // the tooltip: what it is and when
  start: number
  end: number
  left: number // fractions of the bar
  width: number
  row: number // lane row, so overlapping clips sit one under another
}

// How long a clip lasts when nothing says: a short hit for a sound effect, two seconds for a voice line.
export const SFX_GUESS = 0.5
export const VOICE_GUESS = 2

const PRESET_LABEL = new Map(PRESETS.map((p) => [p.name, p.label]))

export function clipLabel(c: AudioClip): string {
  if (c.preset) return PRESET_LABEL.get(c.preset) ?? c.preset
  if (c.src) return c.src.split('/').pop() || c.src
  if (c.sound) return c.sound
  if (c.songSrc) return `Song: ${c.songSrc.split('/').pop() || c.songSrc}`
  if (c.song) return c.song.title ? `Song: ${c.song.title}` : 'Song'
  return c.id
}

// Where a clip ends: `until` when given; a looping clip runs to the end; a trimmed clip lasts its
// trim; then the source's own length (`lengths`, seconds, by clip id) when known; else the end of the
// video for music and a short guess for the rest.
export function clipEnd(c: AudioClip, duration: number, lengths?: ReadonlyMap<string, number>): number {
  const start = clamp(c.at, 0, duration)
  if (typeof c.until === 'number' && Number.isFinite(c.until)) return clamp(c.until, start, duration)
  if (c.loop) return duration
  const known = lengths?.get(c.id)
  if (typeof c.trimEnd === 'number' && Number.isFinite(c.trimEnd) && c.trimEnd > c.trimStart) return clamp(start + (c.trimEnd - c.trimStart), start, duration)
  if (typeof known === 'number' && Number.isFinite(known) && known > 0) return clamp(start + Math.max(0, known - c.trimStart), start, duration)
  if (c.kind === 'music') return duration
  return clamp(start + (c.kind === 'voice' ? VOICE_GUESS : SFX_GUESS), start, duration)
}

// Clips past the end of the video are left out (they're cut from the sound too).
export function clipBlocks(clips: readonly AudioClip[], duration: number, lengths?: ReadonlyMap<string, number>): ClipBlock[] {
  if (!(duration > 0)) return []
  const sorted = clips.filter((c) => Number.isFinite(c.at) && c.at < duration).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const rowEnds: number[] = [] // where each row is free again
  return sorted.map((c) => {
    const start = clamp(c.at, 0, duration)
    const end = Math.max(clipEnd(c, duration, lengths), Math.min(duration, start + 0.05))
    let row = rowEnds.findIndex((e) => e <= start + 1e-9)
    if (row < 0) {
      row = rowEnds.length
      rowEnds.push(end)
    } else rowEnds[row] = end
    const label = clipLabel(c)
    const kindWord = c.kind === 'music' ? 'Music' : c.kind === 'voice' ? 'Voice' : 'Sound effect'
    return {
      id: c.id,
      kind: c.kind,
      label,
      title: `${kindWord}: ${label} (${c.id}), ${start.toFixed(2)}s to ${end.toFixed(2)}s`,
      start,
      end,
      left: start / duration,
      width: (end - start) / duration,
      row
    }
  })
}

// ---- Prompts on the timeline ----

export interface PromptTick {
  id: number
  t: number
  text: string
}

// History entries whose prompt was sent from a moment ("at 3.2s: ...") show as small ticks there.
export function promptTicks(entries: readonly Pick<MotionHistoryEntry, 'id' | 'why'>[], duration: number): PromptTick[] {
  const out: PromptTick[] = []
  for (const e of entries) {
    const t = promptTime(e.why)
    if (t === null || !(t >= 0) || t > duration) continue
    out.push({ id: e.id, t, text: e.why })
  }
  return out
}

// ---- The seek queue ----

// At most one seek goes to the stage page at a time. Asking while one is going only remembers the
// newest moment wanted; when the one going finishes, that newest moment goes next (the moments in
// between are skipped). A failed seek doesn't stop the queue.
export interface SeekQueue {
  want(t: number): void
  busy(): boolean
  clear(): void // forget the waiting moment (a new page: its own first seek comes from the panel)
}

export function createSeekQueue(seek: (t: number) => Promise<void> | void, onDone?: (t: number) => void): SeekQueue {
  let going = false
  let next: number | null = null
  const run = (t: number) => {
    going = true
    let p: Promise<void>
    try {
      p = Promise.resolve(seek(t))
    } catch (e) {
      p = Promise.reject(e)
    }
    p.then(
      () => onDone?.(t),
      () => undefined
    ).finally(() => {
      going = false
      if (next !== null) {
        const n = next
        next = null
        run(n)
      }
    })
  }
  return {
    want(t) {
      if (going) next = t
      else run(t)
    },
    busy: () => going,
    clear() {
      next = null
    }
  }
}
