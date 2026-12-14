// Evani.Motion's play clock (MotionPanel's Play). The picture runs on wall-clock time from where
// the playhead stands, the moment Play is pressed, whether or not there is sound and whatever the
// audio engine is doing. Sound joins when it is ready, and from then on the clock follows the
// sound's own clock so picture and sound stay in step. A sound clock that stops moving (a suspended
// or sleeping audio output) is let go: the picture carries on from where it was and the caller is
// told, so it can stop the sound and say why.
//
// Before this, the playhead took its time only from the AudioContext, after the sound was made,
// and making the sound first waited for a place in the computer queue: on a busy PC the button
// said Pause for minutes while the playhead sat at 0 (2026-11-28).

// A followed sound clock that hasn't moved for this long is let go.
export const AUDIO_STALL_MS = 750
// Play that hasn't moved the playhead for this long (on a visible page) stops, and says why.
export const STUCK_MS = 1000

export interface PlayClock {
  // The playhead's time (seconds) at this wall-clock moment (ms, performance.now()). Never goes back.
  time(wallMs: number): number
  // From now on, follow this sound clock (seconds; null when it isn't running). onStall is called
  // once if it stops moving (or stops answering); the clock then carries on on wall-clock time.
  follow(source: () => number | null, wallMs: number, onStall: () => void): void
  following(): boolean
}

export function createPlayClock(from: number, wallMs: number): PlayClock {
  let base = Number.isFinite(from) ? Math.max(0, from) : 0
  let baseWall = wallMs
  let last = base
  let src: (() => number | null) | null = null
  let stall: (() => void) | null = null
  let lastA = Number.NaN
  let lastAWall = wallMs

  const letGo = (w: number) => {
    const f = stall
    src = null
    stall = null
    // Carry on from the moment already shown.
    base = last
    baseWall = w
    f?.()
  }

  return {
    time(w) {
      let t = base + Math.max(0, (w - baseWall) / 1000)
      if (src) {
        let a: number | null
        try {
          a = src()
        } catch {
          a = null
        }
        if (a === null || !Number.isFinite(a)) {
          letGo(w)
          t = last
        } else {
          if (a !== lastA) {
            lastA = a
            lastAWall = w
          }
          if (w - lastAWall > AUDIO_STALL_MS) {
            letGo(w)
            t = last
          } else {
            base = a
            baseWall = w
            t = a
          }
        }
      }
      if (t < last) t = last
      last = t
      return t
    },
    follow(source, w, onStall) {
      src = source
      stall = onStall
      lastA = Number.NaN
      lastAWall = w
    },
    following: () => src !== null
  }
}

// The Play button's honesty check: playing (on a page that is on screen) while the playhead hasn't
// moved for STUCK_MS means it is stuck; the panel then shows Play again and says why.
export const playStuck = (lastMoveWall: number, wallMs: number, onScreen: boolean): boolean => onScreen && wallMs - lastMoveWall > STUCK_MS

// The stage pill while playing: frames are "on time" unless the page has been showing one moment
// (a seek still going) for longer than this.
export const FRAMES_LATE_MS = 1000
export const framesOnTime = (seeking: boolean, seekStartWall: number, wallMs: number): boolean => !seeking || wallMs - seekStartWall <= FRAMES_LATE_MS
