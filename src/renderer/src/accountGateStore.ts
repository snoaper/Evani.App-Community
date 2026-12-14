// The account gate's state (components/AccountGate.tsx, shared/accountGate.ts): is
// this computer signed in to an Evani account? Asked from the main process
// (src/main/evaniPlatform.ts), which answers from the saved sign-in only, so it is
// instant and works offline. Asked again whenever the sign-in changes (signed in,
// signed out, or the server ended it), when the window comes back into focus, and
// now and then as a safety net. Kept outside React: App.tsx and the gate read it.

import { useSyncExternalStore } from 'react'
import { gateFrom, gateShows, type GateKnown } from '../../shared/accountGate'
import { api } from './util'
import { useFirstRunCovers } from './firstRunStore'

let known: GateKnown = { kind: 'loading' }
const listeners = new Set<() => void>()

function set(next: GateKnown): void {
  // The same answer again (the minute check, every window focus) changes nothing: a new
  // object here would re-render the whole app (App.tsx reads this store).
  if (JSON.stringify(next) === JSON.stringify(known)) return
  known = next
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let asking: Promise<void> | null = null
export function refreshGate(): Promise<void> {
  if (asking) return asking
  asking = api
    .evaniGate()
    .then((r) => set(gateFrom(r)))
    .catch((e) => {
      // Already known and now unanswered (a window reload, a busy main process):
      // keep what we had rather than flash the gate.
      if (known.kind !== 'known') set(gateFrom(null, e))
    })
    .finally(() => {
      asking = null
    })
  return asking
}

void refreshGate()
api.onEvaniChanged(() => void refreshGate())
window.addEventListener('focus', () => void refreshGate())
setInterval(() => void refreshGate(), 60_000)

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

export function useAccountGate(): GateKnown {
  return useSyncExternalStore(subscribe, () => known)
}

// True while the gate, or first-time setup (FirstRun.tsx), covers the app (App.tsx makes
// the app inert behind it).
export function useGated(): boolean {
  const shows = gateShows(useAccountGate())
  const setup = useFirstRunCovers()
  return shows || setup
}
