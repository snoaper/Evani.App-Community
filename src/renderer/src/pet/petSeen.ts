// "Have you seen it?" for a pet that needs you: it leans in now and then, with
// an amber dot, until you've looked at that project (opened it for a moment
// with the window in front, or rested the mouse on its row). After that it
// stays attentive but calmer.
//
// Also: pausing every pet while the window is hidden, and a hook for the
// hidden-window checks (scripts/robots-check.mjs) to show a state on purpose.

import { useSyncExternalStore } from 'react'
import type { PetState } from '../../../shared/petCore'

const attentionSince = new Map<string, number>()
const seenAt = new Map<string, number>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const selectedNow = new Map<string, boolean>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

const SEEN_OPEN_MS = 1600 // the project open (window in front) this long
const SEEN_HOVER_MS = 700 // or the mouse resting on its row

function markSeen(id: string): void {
  if (!attentionSince.has(id) || seenAt.has(id)) return
  seenAt.set(id, performance.now())
  emit()
}

function startTimer(id: string, ms: number): void {
  clearTimeout(timers.get(id))
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id)
      markSeen(id)
    }, ms)
  )
}

function forget(id: string): void {
  clearTimeout(timers.get(id))
  timers.delete(id)
  const had = attentionSince.delete(id)
  seenAt.delete(id)
  if (had) emit()
}

// What a row's pet is showing now (null: the row has gone).
export function notePetState(id: string, state: PetState | null, selected: boolean): void {
  if (state === null) selectedNow.delete(id)
  else selectedNow.set(id, selected)
  if (state !== 'attention') return forget(id)
  if (!attentionSince.has(id)) {
    attentionSince.set(id, performance.now())
    emit()
  }
  if (selected && !seenAt.has(id) && !timers.has(id) && !document.hidden && document.hasFocus()) startTimer(id, SEEN_OPEN_MS)
}

export function hoverPet(id: string, on: boolean): void {
  if (!attentionSince.has(id) || seenAt.has(id)) return
  if (on) startTimer(id, SEEN_HOVER_MS)
  else {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }
}

// Coming back to the window with that project open counts as seeing it.
window.addEventListener('focus', () => {
  for (const [id, selected] of selectedNow) if (selected && attentionSince.has(id) && !seenAt.has(id) && !timers.has(id)) startTimer(id, SEEN_OPEN_MS)
})

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

// Some project's job is waiting for you right now (the Evani helper stays away meanwhile: helper/HelperLayer.tsx).
export const anyNeedsYou = (): boolean => attentionSince.size > 0

// True once you've seen this project's "needs you" (or it isn't asking).
export function usePetSeen(id: string): boolean {
  return useSyncExternalStore(subscribe, () => !attentionSince.has(id) || seenAt.has(id))
}

// ---- One shared beat ----
// Pets move in held poses on a 100 ms beat (pet.css). Each animation's start
// is rounded to that beat, so every pet changes pose on the same frames and
// the screen is left alone in between (a few redraws a second, not 60).

const BEAT_MS = 100

function onBeat(a: Animation): void {
  a.ready
    .then(() => {
      const t = a.startTime
      if (typeof t !== 'number') return
      const r = Math.round(t / BEAT_MS) * BEAT_MS
      if (r !== t) a.startTime = r
    })
    .catch(() => {})
}

function alignPets(root: ParentNode = document): void {
  root.querySelectorAll('.pet-move, .pet-body, .pet-eyes, .robot-rig, .robot-wig, .robot-beacon').forEach((el) => el.getAnimations().forEach(onBeat))
}

document.addEventListener(
  'animationstart',
  (e) => {
    const el = e.target as Element
    if (!el.closest?.('.pet')) return
    for (const a of el.getAnimations()) if ((a as CSSAnimation).animationName === e.animationName) onBeat(a)
  },
  true
)

// ---- Hidden window: every pet holds still ----

const paused = new Set<Animation>()
const syncHidden = () => {
  const hidden = document.hidden
  document.documentElement.classList.toggle('pets-paused', hidden)
  if (hidden) {
    // The class covers pets that start while hidden; these are the ones running now.
    document.querySelectorAll('.pet-move, .pet-body, .pet-eyes, .robot-rig, .robot-wig, .robot-beacon').forEach((el) =>
      el.getAnimations().forEach((a) => {
        if (a.playState === 'running') {
          a.pause()
          paused.add(a)
        }
      })
    )
  } else {
    for (const a of paused) if (a.playState === 'paused') a.play()
    paused.clear()
    alignPets()
  }
}
document.addEventListener('visibilitychange', syncHidden)
syncHidden()

// ---- For the hidden-window checks ----

const forced = new Map<string, PetState>()
let forcedVersion = 0
const forcedListeners = new Set<() => void>()

export const forcedState = (id: string): PetState | null => forced.get(id) ?? null
export function usePetsForced(): number {
  return useSyncExternalStore(
    (l) => {
      forcedListeners.add(l)
      return () => {
        forcedListeners.delete(l)
      }
    },
    () => forcedVersion
  )
}

declare global {
  interface Window {
    __vibedeckPets?: { force: (id: string, state: PetState | null) => void; seen: (id: string) => boolean }
  }
}
window.__vibedeckPets = {
  force(id, state) {
    if (state) forced.set(id, state)
    else forced.delete(id)
    forcedVersion++
    forcedListeners.forEach((l) => l())
  },
  seen: (id) => !attentionSince.has(id) || seenAt.has(id)
}
