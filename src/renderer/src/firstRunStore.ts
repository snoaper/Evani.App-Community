// First-time setup as the window knows it (src/shared/firstRun.ts; the main process
// keeps it, src/main/firstRun.ts). Kept outside React: the setup screen
// (components/FirstRun.tsx), the account gate and App.tsx all read it.

import { useSyncExternalStore } from 'react'
import { coversApp, type FirstRunView } from '../../shared/firstRun'
import { api } from './util'

// null until the main process has answered (the setup screen covers the app meanwhile only if it was up before).
let view: FirstRunView | null = null
const listeners = new Set<() => void>()

function set(next: FirstRunView): void {
  view = next
  listeners.forEach((l) => l())
}

let asking: Promise<void> | null = null
export function refreshFirstRun(fresh = false): Promise<void> {
  if (asking && !fresh) return asking
  asking = api
    .firstRunView(fresh)
    // No answer: setup counts as off, so nothing waits on it for good.
    .then(set, () => {
      if (!view) set({ state: null, facts: { evaniSignedIn: false, linked: { claude: false, openai: false }, linkedAs: {}, version: '', projectsRoot: '' } })
    })
    .finally(() => {
      asking = null
    })
  return asking
}

// Applied by the screens after their own calls (each answers with the new view).
export const setFirstRun = (next: FirstRunView): void => set(next)

void refreshFirstRun()
api.onFirstRun((v) => set(v))
api.onEvaniChanged(() => void refreshFirstRun())

import.meta.hot?.accept(() => location.reload())

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useFirstRun(): FirstRunView | null {
  return useSyncExternalStore(subscribe, () => view)
}

// True while the setup screen covers the main window.
export function useFirstRunCovers(): boolean {
  return useSyncExternalStore(subscribe, () => coversApp(view?.state ?? null))
}
