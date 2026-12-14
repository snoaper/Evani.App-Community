// One microphone, two users: "Hey Evani" (wake listening and commands) and
// dictation (the microphone button in the message boxes). There is only ever
// one capture and one speech worker; this decides who has it:
//
//   - Dictation can't start while EVANI AI is in the middle of a command
//     (listening to it, working out where it goes, or waiting for you to
//     confirm). The button is disabled meanwhile, with a tooltip.
//   - While dictating, EVANI AI's wake listening and push-to-talk are suspended.
//     EVANI AI may still ask for the microphone to be opened or closed; that's
//     remembered and applied when dictation ends.
//   - The microphone stays open while either needs it, and closes when
//     neither does.
//
// Pure (no runtime imports): used by src/renderer/src/voice/controller.ts and
// tested in tests/dictation.test.mjs.

export interface MicState {
  tessBusy: boolean // EVANI AI is mid-command
  tessWantsMic: boolean // EVANI AI wants the microphone open (listening for "Hey Evani", or a command)
  dictating: boolean
}

export type DictationBlock = 'tess-busy' | 'dictating'

export const BLOCK_REASON: Record<DictationBlock, string> = {
  'tess-busy': 'EVANI AI is listening to a command. Dictation is available again when it’s done.',
  dictating: 'Already dictating into another message box.'
}

export function createMicArbiter() {
  let state: MicState = { tessBusy: false, tessWantsMic: false, dictating: false }
  const listeners = new Set<() => void>()
  const set = (changes: Partial<MicState>) => {
    const next = { ...state, ...changes }
    if (next.tessBusy === state.tessBusy && next.tessWantsMic === state.tessWantsMic && next.dictating === state.dictating) return
    state = next
    listeners.forEach((l) => l())
  }

  return {
    get: (): MicState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setTess(changes: Partial<Pick<MicState, 'tessBusy' | 'tessWantsMic'>>): void {
      set(changes)
    },
    // Why dictation can't start right now (null: it can).
    blocked(): DictationBlock | null {
      if (state.dictating) return 'dictating'
      if (state.tessBusy) return 'tess-busy'
      return null
    },
    // Take the microphone for dictation; false if it can't be had.
    beginDictation(): boolean {
      if (state.dictating || state.tessBusy) return false
      set({ dictating: true })
      return true
    },
    endDictation(): void {
      set({ dictating: false })
    },
    // EVANI AI's wake listening and push-to-talk are on hold.
    tessSuspended: (): boolean => state.dictating,
    // Should the microphone be open?
    micNeeded: (): boolean => state.dictating || state.tessWantsMic
  }
}

export type MicArbiter = ReturnType<typeof createMicArbiter>
