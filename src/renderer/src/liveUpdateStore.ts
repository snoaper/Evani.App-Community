// "Update (no pause needed)" (src/main/liveUpdate.ts): whether a window
// update is running, its current step, and how the last one went. Kept
// outside React: the sidebar, the Restart & update dialog and Settings read it.

import { useSyncExternalStore } from 'react'
import type { LiveUpdateState } from '../../shared/updateKind'
import { api } from './util'

let state: LiveUpdateState = { phase: 'idle' }
const listeners = new Set<() => void>()

function set(next: LiveUpdateState): void {
  state = next
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.getLiveUpdate().then(set).catch(() => {})
api.onLiveUpdate(set)

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

export function useLiveUpdate(): LiveUpdateState {
  return useSyncExternalStore(subscribe, () => state)
}

// Start it; the window follows its progress (and reloads near the end).
export async function startLiveUpdate(): Promise<void> {
  set(await api.startLiveUpdate())
}
