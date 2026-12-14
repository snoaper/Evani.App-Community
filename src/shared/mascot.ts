// The EVANI AI mascot: a friendly round comic robot that is the assistant's
// face (src/renderer/src/mascot/EvaniMascot.tsx draws it, mascot.css moves it).
//
//   MascotState        what its face shows: idle, listening, thinking, speaking
//   mascotStateFor()   the voice assistant's own state -> the face (pure, tested)
//   withBusy()         a typed conversation that is working shows "thinking"
//   MASCOT_SCHEME      the robots' colour set it wears (robotCore.ts)
//
// Pure, no imports: tested in tests/mascot.test.mjs.

export type MascotState = 'idle' | 'listening' | 'thinking' | 'speaking'

export const MASCOT_STATES: readonly MascotState[] = ['idle', 'listening', 'thinking', 'speaking']

export const MASCOT_WORDS: Record<MascotState, string> = {
  idle: 'Ready',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking'
}

export const isMascotState = (v: unknown): v is MascotState => typeof v === 'string' && (MASCOT_STATES as readonly string[]).includes(v)

// What the voice assistant knows at a moment (voice/VoiceLayer.tsx and voice/tts.ts).
export interface MascotSignals {
  phase?: string // the voice card's phase: idle, listening, thinking, review, choose, confirm, ask, done
  answerOpen?: boolean // it asked something out loud and is listening for the answer
  ttsSpeaking?: boolean // its voice is playing
}

// Speaking beats everything (you hear it), then listening, then thinking.
// Cards waiting on a click (review, choose, confirm, ask) and a finished
// command (done) show the calm face: it is waiting for you, not working.
export function mascotStateFor(s: MascotSignals): MascotState {
  if (s.ttsSpeaking) return 'speaking'
  if (s.phase === 'listening' || s.answerOpen) return 'listening'
  if (s.phase === 'thinking') return 'thinking'
  return 'idle'
}

// A typed conversation (EVANI AI's own view) that is working thinks, unless the
// voice side shows something livelier.
export const withBusy = (voice: MascotState, busy: boolean): MascotState => (voice === 'idle' && busy ? 'thinking' : voice)

// ---- Colours ----

// It wears the project robots' Purple colour set (src/shared/robotCore.ts):
// violet body, mint accent (antenna ball, orbit dot, mic ring), yellow-green
// glow (eyes, mouth). One set for every theme, as the robots: the ink outline
// keeps it clear on light ones.
export const MASCOT_SCHEME = 'purple' as const
