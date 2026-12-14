// How fast the speak-to-type microphone starts, and when it may stand by (pure: no runtime
// imports, so the voice controller, Settings › Voice and the Node tests share it:
// tests/micStart.test.mjs).
//
// The owner's goal (2026-11-17): "the Mic needs to activate and be ready in 0.2 seconds", for the
// speak-to-type mic in the desktop app, standing by "only while the Evani window is in front".
//
//   Standby: while the window is in front (focused and visible) and dictation can work (the speech
//   model is there), the microphone is kept open with its sound gated off: the capture worklet keeps
//   only the last second in memory (a ring it overwrites) and sends nothing anywhere. A press opens
//   the gate: capture is live at once, and the sound from the press onwards (never before it) goes
//   to the speech engine, so the first word isn't clipped. The window going behind another, being
//   minimised or hidden lets the microphone go after STANDBY_GRACE_MS (Windows' "microphone in use"
//   sign goes away); quitting lets it go at once.
//
//   Timings: every start records trigger → stream → first captured sound frame → "listening"
//   shown, kept as a small log in the page's storage (the last MIC_START_LOG_MAX), read out in
//   Settings › Voice under the microphone ("Last start: 42 ms").

export const MIC_START_BUDGET_MS = 200 // the owner's 0.2 seconds
export const STANDBY_GRACE_MS = 3000 // after the window goes behind another / is minimised
export const STANDBY_RETRY_MS = 30_000 // a standby open that failed (no mic, blocked, busy) isn't retried sooner
export const PRE_ROLL_MAX_MS = 1000 // the most the worklet keeps in standby (memory only)
export const FIRST_FRAME_TIMEOUT_MS = 5000 // the capture ran this long and no sound came: retry once, quietly
export const RETRY_FRAME_TIMEOUT_MS = 3000 // the quiet retry's own wait, then the "no sound" error
export const COLD_WAKE_MAX_MS = 10_000 // how much longer a device (its audio context) may take to start running
export const MIC_START_LOG_MAX = 50
export const MIC_START_LOG_KEY = 'evani.micStarts'

// ---- Standby ----

export interface StandbyInput {
  focused: boolean // the Evani window is in front (document.hasFocus())
  visible: boolean // not minimised or hidden (document.visibilityState)
  speechReady: boolean // dictation can work: the speech model is there (its warm-up started or finished)
  lastFailAt: number | null // when a standby open last failed (performance.now), null: never
  now: number
}

export type StandbyPlan = { hold: true } | { hold: false; why: 'behind' | 'hidden' | 'no-speech' | 'failed-recently' }

// Whether the microphone may stand by now.
export function standbyPlan(o: StandbyInput): StandbyPlan {
  if (!o.visible) return { hold: false, why: 'hidden' }
  if (!o.focused) return { hold: false, why: 'behind' }
  if (!o.speechReady) return { hold: false, why: 'no-speech' }
  if (o.lastFailAt !== null && o.now - o.lastFailAt < STANDBY_RETRY_MS) return { hold: false, why: 'failed-recently' }
  return { hold: true }
}

// How much of the standby ring goes to the speech engine when the gate opens: the sound from the
// press onwards (sinceMs: from the press to the gate message's sending, plus its trip to the audio
// thread), never more than the ring keeps, never anything from before the press.
export function preRollSamples(sinceMs: number, rate = 16000, tripMs = 20): number {
  const ms = Math.max(0, Math.min(PRE_ROLL_MAX_MS, sinceMs + tripMs))
  return Math.round((ms / 1000) * rate)
}

// ---- No sound after a press ----
// The owner, 2026-11-18: "sometimes when I click on the microphone ... I get this error message ... I then click
// the microphone again and there's no issue." Silence is judged only on time the capture really ran (the audio
// context running with the capture worklet in place): a device or audio context still waking up is waited for
// (up to COLD_WAKE_MAX_MS more), and a first wait that ends with no sound gets one quiet retry on a freshly opened
// microphone before the error shows.

export interface SilenceInput {
  now: number
  gateAt: number // when the gate opened for this wait (performance.now)
  runningSince: number | null // since when the capture has run without a break (null: not running now)
  retried: boolean // this is the quiet retry's wait
}

export type SilenceVerdict = 'wait' | 'retry' | 'silent'

export function silenceVerdict(o: SilenceInput): SilenceVerdict {
  const limit = o.retried ? RETRY_FRAME_TIMEOUT_MS : FIRST_FRAME_TIMEOUT_MS
  const ranLong = o.runningSince !== null && o.now - Math.max(o.gateAt, o.runningSince) >= limit
  const neverWoke = o.now - o.gateAt >= limit + COLD_WAKE_MAX_MS
  if (!ranLong && !neverWoke) return 'wait'
  return o.retried ? 'silent' : 'retry'
}

// ---- Timings ----

export type MicStartHow = 'standby' | 'cold' // the mic was standing by / it was opened by the press

export interface MicStart {
  at: number // Date.now() of the press
  how: MicStartHow
  first: boolean // the first start since the app opened
  frameMs: number // press → first captured sound frame (the budget)
  shownMs: number | null // press → "listening" drawn (null: not drawn, e.g. cancelled)
  stages: Partial<Record<MicStage, number>> // ms from the press, as each was reached
  label?: string // the microphone's name
}

export type MicStage = 'context' | 'model' | 'stream' | 'graph' | 'frame' | 'shown'

// One start's marks, from the press (trigger) on.
export function createMicStartTimer(trigger: number, how: MicStartHow, first: boolean) {
  const stages: Partial<Record<MicStage, number>> = {}
  let mode = how
  return {
    mark(stage: MicStage, at: number): void {
      if (stages[stage] === undefined) stages[stage] = Math.max(0, Math.round(at - trigger))
    },
    setHow(h: MicStartHow): void {
      mode = h
    },
    how: () => mode,
    result(nowDate: number, label?: string): MicStart | null {
      if (stages.frame === undefined) return null
      return { at: nowDate, how: mode, first, frameMs: stages.frame, shownMs: stages.shown ?? null, stages: { ...stages }, ...(label ? { label } : {}) }
    }
  }
}

export interface MicStartStore {
  get(): string | null
  set(text: string): void
}

export function readMicStarts(store: MicStartStore): MicStart[] {
  try {
    const list = JSON.parse(store.get() || '[]')
    return Array.isArray(list) ? list.filter((s) => s && typeof s.frameMs === 'number') : []
  } catch {
    return []
  }
}

export function addMicStart(store: MicStartStore, start: MicStart): MicStart[] {
  const list = [...readMicStarts(store), start].slice(-MIC_START_LOG_MAX)
  try {
    store.set(JSON.stringify(list))
  } catch {
    /* storage full or off: the readout just has fewer */
  }
  return list
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

export interface MicStartSummary {
  last: MicStart | null
  count: number // starts after the first since an app open
  p50: number
  p95: number
  firstMs: number | null // the latest first-after-opening start
}

export function summariseMicStarts(list: MicStart[]): MicStartSummary {
  const later = list.filter((s) => !s.first).map((s) => s.frameMs)
  const firsts = list.filter((s) => s.first)
  return {
    last: list.at(-1) ?? null,
    count: later.length,
    p50: percentile(later, 50),
    p95: percentile(later, 95),
    firstMs: firsts.at(-1)?.frameMs ?? null
  }
}

// The plain readout in Settings › Voice ('' before the first start).
export function micStartReadout(list: MicStart[]): string {
  const s = summariseMicStarts(list)
  if (!s.last) return ''
  const last = `Last start: ${s.last.frameMs} ms${s.last.how === 'standby' ? '' : ' (microphone opened by the press)'}`
  const usual = s.count >= 3 ? ` · 95% of the last ${s.count} within ${s.p95} ms` : ''
  const first = s.firstMs !== null ? ` · first after opening: ${s.firstMs} ms` : ''
  return last + usual + first
}

// One line for the console, for checks and the next complaint.
export function micStartLine(s: MicStart): string {
  const stages = (Object.entries(s.stages) as [MicStage, number][]).map(([k, v]) => `${k} ${v}`).join(', ')
  return `[voice] mic start ${s.frameMs} ms (${s.how}${s.first ? ', first since opening' : ''}): ${stages}`
}
