// Evani.Live Stream's "stream protection", without Electron. While a broadcast is live (from the
// owner's go-live OK until it stops or crashes), Evani.App's own heavy work yields so the stream
// stays smooth:
//
//   - new on-PC generation (LTX video clips: localGenerators.ts `hold`) and new low-priority
//     builds and tests (run-low.mjs reads the flag file below) wait until the stream ends;
//   - resource_check says a stream is live (resourceCheckCore.ts formatCheck);
//   - running work is slowed or paused with the existing mechanisms, never killed (liveStream.ts);
//   - cloud jobs are not touched; processes Evani.App didn't start are never touched.
//
// liveStream.ts turns it on and off; everything else only reads it.

export const LIVE_HOLD_WORDS = 'A live stream is running; this will start when it ends.'
export const LIVE_FLAG_NAME = 'live-stream.json' // in Evani.App's data folder (run-low.mjs looks there)
export const LIVE_FLAG_BEAT_MS = 10_000
export const LIVE_FLAG_STALE_MS = 30_000 // the same as run-low.mjs's LIVE_STALE_MS

export interface LiveFlag {
  since: number
  beat: number
  pid: number
}

export const flagText = (f: LiveFlag): string => JSON.stringify({ since: f.since, beat: f.beat, pid: f.pid })

// The same reading as run-low.mjs's streamIsLive: fresh (a beat within 30 s) and its process runs.
export function flagIsLive(text: string, now: number, alive: (pid: number) => boolean = () => true): boolean {
  let f: any
  try {
    f = JSON.parse(String(text ?? ''))
  } catch {
    return false
  }
  const beat = Number(f?.beat)
  if (!Number.isFinite(beat) || Math.abs(now - beat) > LIVE_FLAG_STALE_MS) return false
  const pid = Number(f?.pid)
  return !(Number.isInteger(pid) && pid > 0 && !alive(pid))
}

// ---- The one state (liveStream.ts sets it) ----

export interface ProtectState {
  on: boolean
  since: number | null
  held: string[] // what is held back now, in plain words
}

const OFF: ProtectState = { on: false, since: null, held: [] }
let state: ProtectState = OFF
const listeners = new Set<(s: ProtectState) => void>()

export const liveProtection = (): ProtectState => state

export function setLiveProtection(next: ProtectState | null): void {
  state = next?.on ? { on: true, since: next.since ?? Date.now(), held: [...next.held] } : OFF
  for (const fn of listeners) {
    try {
      fn(state)
    } catch {
      // A listener's own problem.
    }
  }
}

export function onLiveProtection(fn: (s: ProtectState) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

// Why a new heavy job waits now, or null.
export const liveHold = (): string | null => (state.on ? LIVE_HOLD_WORDS : null)

// The lines resource_check adds while protection is on.
export function protectCheckLines(s: ProtectState, timeOf: (ms: number) => string = (ms) => new Date(ms).toTimeString().slice(0, 5)): { line: string; verdict: string } | null {
  if (!s.on) return null
  const held = s.held.length ? ` Held back: ${s.held.join('; ')}.` : ''
  return {
    line: `Live stream protection: on since ${s.since ? timeOf(s.since) : 'now'} (Evani.App is streaming live).${held}`,
    verdict:
      'Verdict: a live stream is running. Do not start heavy work now (builds, test suites, local models, video encoding); it waits until the stream ends, and commands run through run-low wait by themselves. Light work and cloud jobs are fine.'
  }
}
