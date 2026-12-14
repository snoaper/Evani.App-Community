// Custom tabs (src/main/customTabs.ts), kept outside React like modelProviderStore.ts: the
// list of the user's tabs with their state (ready, needs update, needs checking, can't load),
// and the entries the tab bar and Customize tabs add to the registry (valid tabs only).

import { useSyncExternalStore } from 'react'
import { customTabEntries, type CustomTabView } from '../../shared/customTabs'
import type { TabEntry } from '../../shared/projectTabs'
import { api } from './util'

let views: CustomTabView[] = []
let entries: TabEntry[] = []
const listeners = new Set<() => void>()
let loaded = false
// The list has arrived at least once (the lane waits for it before placing new tabs in workspaces,
// so a tab you already had is never taken for a new one: src/shared/tabWorkspaces.ts).
let arrived = false

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setCustomTabs(list: CustomTabView[]): void {
  views = Array.isArray(list) ? list : []
  arrived = true
  const next = customTabEntries(views)
  // The same entries keep the same array, so the tab bar doesn't redraw for nothing.
  if (JSON.stringify(next) !== JSON.stringify(entries)) entries = next
  listeners.forEach((l) => l())
}

api.onCustomTabs(setCustomTabs)

import.meta.hot?.accept(() => location.reload())

function load(): void {
  if (loaded) return
  loaded = true
  api
    .listCustomTabs()
    .then(setCustomTabs)
    .catch(() => (loaded = false))
}

export function useCustomTabs(): CustomTabView[] {
  load()
  return useSyncExternalStore(subscribe, () => views)
}

export function useCustomTabEntries(): TabEntry[] {
  load()
  return useSyncExternalStore(subscribe, () => entries)
}

export function useCustomTabsArrived(): boolean {
  load()
  return useSyncExternalStore(subscribe, () => arrived)
}
