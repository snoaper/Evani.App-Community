// Save power in the window (src/shared/savePower.ts says what it does and when it is on). Started once (main.tsx).
//
// While on: every looping animation is held still where it is (an animation that repeats for ever; one-off ones still
// play, so nothing is left half drawn), including ones that start later, and a reply being typed is redrawn a few
// times a second (chatStore.ts). Off again: they all carry on. `:root.save-power` is there for style sheets too.

import { useSyncExternalStore } from 'react'
import { api } from './util'

let on = false
const listeners = new Set<() => void>()
const held = new Set<Animation>()

const loops = (a: Animation): boolean => {
  try {
    return a.effect?.getComputedTiming().iterations === Infinity
  } catch {
    return false
  }
}

function hold(a: Animation): void {
  if (!loops(a)) return
  // Ones whose element has left the page are let go, so a long stretch on keeps no dead ones.
  if (held.size > 400) for (const h of held) if (!((h.effect as KeyframeEffect | null)?.target?.isConnected)) held.delete(h)
  held.add(a)
  try {
    a.pause()
  } catch {
    /* gone */
  }
  // Some lay their start on a shared beat once they are ready (mascot/mascotStore.ts, pet/petSeen.ts), which would
  // set them going again: held once more after that.
  a.ready
    .then(() => setTimeout(() => { if (on && held.has(a)) try { a.pause() } catch { /* gone */ } }, 0))
    .catch(() => {})
}

function apply(next: boolean): void {
  next = !!next
  if (next === on) return
  on = next
  document.documentElement.classList.toggle('save-power', on)
  if (on) {
    for (const a of document.getAnimations()) hold(a)
  } else {
    for (const a of held) {
      try {
        if (a.playState === 'paused') a.play()
      } catch {
        /* gone */
      }
    }
    held.clear()
  }
  listeners.forEach((l) => l())
}

export function savePowerOn(): boolean {
  return on
}

export function useSavePower(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => on
  )
}

let started = false
export function startSavePower(): void {
  if (started) return
  started = true
  // A looping animation that starts while it is on (a pet turning up, a spinner in a new card) is held too.
  document.addEventListener(
    'animationstart',
    (e) => {
      if (!on) return
      const el = e.target as Element | null
      for (const a of el?.getAnimations?.() ?? []) if ((a as CSSAnimation).animationName === e.animationName) hold(a)
    },
    true
  )
  api.onSavePower?.((v) => apply(v))
  void api.getSavePower?.().then(apply).catch(() => {})
}
