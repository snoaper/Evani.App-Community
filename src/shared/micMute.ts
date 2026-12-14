// The microphone mute (the crossed-out mic in the sidebar): saved in the voice settings
// (`micPaused`, global, optional) so a restart keeps it. Pure logic, no microphone here.

import type { VoiceSettings } from './voice'

// Saved value; a fresh install (nothing saved) is not muted.
export function savedMicPaused(settings: { voice?: Partial<VoiceSettings> } | null | undefined): boolean {
  return settings?.voice?.micPaused === true
}

// The voice settings to save when the mute changes (other fields untouched).
export function withMicPaused(voice: VoiceSettings, paused: boolean): VoiceSettings {
  return { ...voice, micPaused: paused }
}

// Whether the wake-word listener may open the microphone. A muted mic is never opened,
// and nothing opens before the voice model is ready (the saved mute is read at the first render).
export function mayOpenWakeMic(o: { status: string; wakeWord: boolean; paused: boolean }): boolean {
  return o.status === 'ready' && o.wakeWord && !o.paused
}

// Muting the mic never unloads the speech model: it stays loaded for the whole app session so
// dictation is always ready (src/shared/speechModelLife.ts).
