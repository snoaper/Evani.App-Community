// Which face the EVANI AI mascot shows everywhere at once. The voice layer
// (voice/VoiceLayer.tsx, loaded only when voice is on) publishes its state
// here; every mascot in the window (the sidebar entry, EVANI AI's view, the
// start screen) reads it. Nothing here runs on a timer: it changes only when
// the voice state changes.
//
// Also: the mascots hold still while the window is hidden, line their poses up
// on the same 100 ms beat as the project pets (pet/petSeen.ts), and a hook for
// the hidden-window checks to show a state on purpose.

import { useSyncExternalStore } from 'react'
import { isMascotState, withBusy, type MascotState } from '../../../shared/mascot'

let voiceFace: MascotState = 'idle'
let forced: MascotState | null = null
let version = 0
const listeners = new Set<() => void>()
const notify = () => {
  version++
  listeners.forEach((l) => l())
}

export function setVoiceFace(state: MascotState): void {
  if (state === voiceFace) return
  voiceFace = state
  notify()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

// The face for a mascot whose own surface may be busy (a typed conversation working).
export function useMascotState(busy = false): MascotState {
  useSyncExternalStore(subscribe, () => version)
  return forced ?? withBusy(voiceFace, busy)
}

// For a surface that knows its own state (the voice card): a forced state still wins.
export function useForcedMascot(): MascotState | null {
  useSyncExternalStore(subscribe, () => version)
  return forced
}

// ---- One shared beat (as the pets) ----

const BEAT_MS = 100
document.addEventListener(
  'animationstart',
  (e) => {
    const el = e.target as Element
    if (!el.closest?.('.evm')) return
    for (const a of el.getAnimations()) {
      if ((a as CSSAnimation).animationName !== e.animationName) continue
      a.ready
        .then(() => {
          const t = a.startTime
          if (typeof t !== 'number') return
          const r = Math.round(t / BEAT_MS) * BEAT_MS
          if (r !== t) a.startTime = r
        })
        .catch(() => {})
    }
  },
  true
)

// ---- Hidden window: every mascot holds still (mascot.css) ----

const syncHidden = () => document.documentElement.classList.toggle('evm-paused', document.hidden)
document.addEventListener('visibilitychange', syncHidden)
syncHidden()

// ---- For the hidden-window checks ----

declare global {
  interface Window {
    __evaniMascot?: { force: (state: MascotState | null) => void; voice: () => MascotState }
  }
}
window.__evaniMascot = {
  force(state) {
    forced = isMascotState(state) ? state : null
    notify()
  },
  voice: () => voiceFace
}
