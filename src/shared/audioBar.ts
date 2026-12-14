// The compact sound player used wherever a video plays in chat (src/renderer/src/components/AudioBar.tsx): the orchestrator
// chat's inline viewer, the step-row Open viewer and a helper's thread view. Owner, 2026-12-01: "Make it so audio files
// can be played directly from chat. The same way. Video files can be played from chat."
//
// Plain helpers only (no DOM, no Electron), so tests/audioBar.test.mjs runs them. The rules the bar keeps:
//   - Sound never starts by itself: it plays only on the owner's own click on Play (nothing here asks for autoplay).
//   - Unmounted, it lets go of its file at once (the viewer closes a scrolled-away item: src/shared/chatEmbeds.ts).
//   - A file that won't play shows a plain sentence, never a broken player.
//   - A sound whose clock stands still while "playing" (no working sound output) pauses with a plain note (watchClock).

// "0:07", "12:03", "1:02:03". A length that can't be told (a stream, NaN, a negative) shows "–:––".
export function clockText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '–:––'
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`
}

// A place on the seek bar (0 to 1) as a time in a file `duration` seconds long; 0 when the length isn't known.
export function seekTime(fraction: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(fraction)) return 0
  return Math.min(1, Math.max(0, fraction)) * duration
}

// The seek bar's value (0 to 1000) for a playing time.
export function seekValue(time: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(time)) return 0
  return Math.round(Math.min(1, Math.max(0, time / duration)) * 1000)
}

export const clampVolume = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1)

// A sound that says it is playing but whose clock stands still. It happens when the PC's sound output takes no sound (a
// monitor's speakers asleep but still listed as working: the 8 Dec 2026 chat sound red, src/shared/silentTestAudio.ts):
// the browser keeps "playing" at 0:00 for ever. The bar then gives up softly: it pauses and says so in plain words, and
// Play tries again. Only counted while the sound could move (its data is there, nobody is seeking, it isn't paused), so a
// slow load or a drag on the seek bar never counts.
export const STUCK_CLOCK_MS = 4000

export interface ClockWatch {
  time: number
  since: number
}

/** One look at a playing sound's clock: the watch to keep, and whether it has stood still for STUCK_CLOCK_MS. */
export function watchClock(prev: ClockWatch | null, s: { time: number; now: number; canMove: boolean }): { watch: ClockWatch; stuck: boolean } {
  if (!prev || !s.canMove || !Number.isFinite(s.time) || s.time !== prev.time) return { watch: { time: s.time, since: s.now }, stuck: false }
  return { watch: prev, stuck: s.now - prev.since >= STUCK_CLOCK_MS }
}

export const AUDIO_WORDS = {
  play: 'Play',
  pause: 'Pause',
  seek: 'Seek',
  volume: 'Volume',
  mute: 'Mute',
  unmute: 'Unmute',
  loading: 'Loading…',
  cantPlay: "Evani.App can't play this sound here.",
  noSound: "No sound is coming out. Check this PC's sound, then press Play."
} as const
