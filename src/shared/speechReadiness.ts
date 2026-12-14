// Is local speech ready for a mic press, and what does a press do if it isn't
// (components/DictationButton.tsx)? Four states, from the main process's model status
// (main/voice.ts modelStatus):
//
// - ready: installed and checked: the press starts dictation.
// - warming-up: already installed, and Evani.App is re-checking its files as it starts (well under a
//   second since 2026-12-08: the check runs off the main thread, main/voiceProvisionCore.ts). A calm
//   "still loading" note with a progress bar, in the mic's own bubble; when it's done the note goes and
//   the owner clicks again (his answer, 2026-11-20: "Just show the note, and I click again").
// - setting-up: files missing or damaged are being fetched again (or a first setup): the same calm note,
//   saying it is repairing, with its progress (the owner's choice, 2026-12-08: repair automatically and
//   show progress in the same tooltip).
// - failed: it couldn't finish, or made no progress for a minute: the bubble says so, in red, with a
//   Try again button (never an endless "still loading").
//
// Before 2026-11-20 the re-check at every start was reported as "downloading", so a quick click
// after a restart showed "Local speech setup is still running" and jumped to Settings. On 2026-12-08 the
// re-check took two minutes on a busy start (health.log) with no way to see it had stalled.

import type { VoiceModelStatus } from './voice'

export type SpeechReadiness = 'ready' | 'warming-up' | 'setting-up' | 'failed'

export const VOICE_LOADING_NOTE = 'Voice is still loading, one moment…'
export const VOICE_REPAIRING_NOTE = 'Repairing the voice files, one moment…'
export const VOICE_SETTING_UP_NOTE = 'Getting voice ready, one moment…'
export const VOICE_LOAD_FAILED = "Voice couldn't finish loading."
export const VOICE_LOAD_STALLED = 'Voice stopped loading: nothing moved for a minute.'
export const VOICE_RETRY = 'Try again'
// How long the note waits without any progress before it shows the failure (the owner's choice, 2026-12-08).
export const VOICE_NOTE_STALL_MS = 60_000
// Kept for Settings › Voice.
export const VOICE_SETUP_RUNNING = 'Local speech setup is still running. See its progress in Settings › Voice.'
export const VOICE_SETUP_FAILED = 'Local speech setup needs attention. Open Settings › Voice to retry.'
export const VOICE_SETTINGS_NOTICE =
  'Speech recognition is prepared automatically. This page shows setup progress and offers retry if it could not finish. Audio stays on this computer.'

type Status = Pick<VoiceModelStatus, 'ready' | 'downloading'> & Partial<Pick<VoiceModelStatus, 'checking' | 'error' | 'repairing' | 'bytes' | 'total'>>

export function speechReadiness(status: Status | null | undefined): SpeechReadiness {
  if (!status) return 'failed'
  if (status.ready) return 'ready'
  if (status.downloading) return 'setting-up'
  if (status.checking) return 'warming-up'
  return 'failed'
}

export type MicPressOutcome =
  | { kind: 'start' }
  | { kind: 'loading-note'; text: string } // calm, in the bubble, with its progress bar
  | { kind: 'failed-note'; text: string } // red, in the bubble, with Try again

function loadingText(readiness: SpeechReadiness, status?: Status | null): string {
  if (readiness === 'setting-up') return status?.repairing ? VOICE_REPAIRING_NOTE : VOICE_SETTING_UP_NOTE
  return VOICE_LOADING_NOTE
}

export function micPressOutcome(readiness: SpeechReadiness, status?: Status | null): MicPressOutcome {
  switch (readiness) {
    case 'ready':
      return { kind: 'start' }
    case 'warming-up':
    case 'setting-up':
      return { kind: 'loading-note', text: loadingText(readiness, status) }
    case 'failed':
      return { kind: 'failed-note', text: VOICE_LOAD_FAILED }
  }
}

// The mic's note while it follows a load (DictationButton): its words, tone and bar from the latest status
// and how long nothing has moved. null: ready, the note goes. Loading with no progress for
// VOICE_NOTE_STALL_MS turns into the failure, so the note can never say "still loading" forever.
export interface LoadNote {
  kind: 'loading' | 'failed'
  text: string
  share: number | null // the bar, 0–1; null: not said yet
}
export function followLoad(status: Status | null | undefined, quietMs: number): LoadNote | null {
  const readiness = speechReadiness(status)
  if (readiness === 'ready') return null
  if (readiness === 'failed') return { kind: 'failed', text: VOICE_LOAD_FAILED, share: null }
  if (quietMs >= VOICE_NOTE_STALL_MS) return { kind: 'failed', text: VOICE_LOAD_STALLED, share: null }
  return { kind: 'loading', text: loadingText(readiness, status), share: loadingFraction(status) }
}
// What counts as progress for the note's clock: any change of state or bytes.
export function loadProgressKey(status: Status | null | undefined): string {
  return `${speechReadiness(status)}|${status?.repairing ? 1 : 0}|${status?.bytes ?? ''}|${status?.total ?? ''}`
}

// The main process's side (main/voice.ts): a setup run on files that were already installed when
// it began is only a re-check (warming up), until it has to fetch a file again (then it's a real
// setup). No run: neither.
export interface ProvisionRun {
  installed: boolean // the model and the voice detector were both installed when the run began
  fetching: boolean // the run has had to download a file
}
export function provisionFlags(run: ProvisionRun | null | undefined): { downloading: boolean; checking: boolean } {
  if (!run) return { downloading: false, checking: false }
  const checking = run.installed && !run.fetching
  return { downloading: !checking, checking }
}

// How far the loading has got (0–1), from the status's real byte counts; null when it hasn't
// said yet (the bar then just moves, without a fill).
export function loadingFraction(status: Pick<VoiceModelStatus, 'bytes' | 'total'> | null | undefined): number | null {
  if (!status?.total || status.total <= 0 || typeof status.bytes !== 'number') return null
  return Math.max(0, Math.min(1, status.bytes / status.total))
}
