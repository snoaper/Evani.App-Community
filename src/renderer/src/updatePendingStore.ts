// Is there anything for Restart & update to install? (src/main/updatePending.ts
// decides; it pushes changes as files change, and checks every minute.) Kept
// outside React: the sidebar button and Settings › General read the same value.
// The window getting focus asks for a fresh check.

import { useSyncExternalStore } from 'react'
import type { UpdatePendingState } from '../../shared/updatePending'
import { api } from './util'

let state: UpdatePendingState | null = null
const listeners = new Set<() => void>()

function set(next: UpdatePendingState): void {
  state = next
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api.getUpdatePending().then(set).catch(() => {})
api.onUpdatePending(set)
window.addEventListener('focus', () => void api.checkUpdatePending().then(set).catch(() => {}))

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

// null until the first check has answered.
export function useUpdatePending(): UpdatePendingState | null {
  return useSyncExternalStore(subscribe, () => state)
}

export async function checkForUpdates(): Promise<UpdatePendingState> {
  // An installed copy also asks the download site (src/main/appUpdate.ts).
  const next = await api.checkUpdateNow()
  set(next)
  return next
}

// Open the Restart & update dialog even when nothing is pending (App.tsx listens).
export function openRestartAnyway(): void {
  window.dispatchEvent(new CustomEvent('vibedeck:open-restart'))
}
