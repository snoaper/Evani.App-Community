// Which first-use tour is showing right now (components/Tours.tsx draws it). Kept outside
// React so Settings › Show tutorials can start one from anywhere. Only one tour at a time.

import { useSyncExternalStore } from 'react'
import { tourById, type Tour, type TourId } from '../../shared/tours'

export interface ActiveTour {
  id: TourId
  replay: boolean // started from Show tutorials, not by itself
  tab?: string // the Settings tour, cut down to this one tab
  card?: Tour // a one-card tour made elsewhere (the Evani helper's tip: shared/helperTips.ts); never marked seen
}

let active: ActiveTour | null = null
// Tours started in this window since it opened: a tour starts by itself once at most, whether or not
// its 'seen' mark has reached the saved settings yet. Show all again forgets them.
const tried = new Set<string>()
const listeners = new Set<() => void>()

function set(next: ActiveTour | null): void {
  active = next
  listeners.forEach((l) => l())
}

export function startTour(id: TourId, replay = false, tab?: string): boolean {
  if (active || !tourById(id)) return false
  tried.add(tab ? `${id}:${tab}` : id)
  set({ id, replay, ...(tab ? { tab } : {}) })
  return true
}

// The Evani helper's tip card (helper/HelperLayer.tsx): drawn like any tour step, seen-state is the helper's own.
export function startCard(card: Tour): boolean {
  if (active || !card.steps.length) return false
  set({ id: card.id, replay: true, card })
  return true
}

export function endTour(): void {
  if (active) set(null)
}

export const triedThisSession = (id: string): boolean => tried.has(id)
export const forgetTried = (): void => tried.clear()

export const activeTour = (): ActiveTour | null => active

export function useActiveTour(): ActiveTour | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => active
  )
}

// Automatic tours are off in a headless test copy, so the checks' windows stay clear
// (src/main/index.ts); replays from Settings always work.
export const toursAutomatic = (): boolean => new URLSearchParams(location.search).get('tours') !== 'off'
