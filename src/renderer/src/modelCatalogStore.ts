// The chat's model list (src/main/modelCatalog.ts), kept outside React so the composer's picker and
// Settings > Refresh models share one copy: a refresh in Settings updates every picker at once.

import { useMemo, useSyncExternalStore } from 'react'
import { builtinCatalog, type CatalogList } from '../../shared/modelCatalog'
import { ALL_ON, cleanToggles, enabledCatalog, installModelToggles, togglesOf, type ModelToggles } from '../../shared/modelToggles'
import { api } from './util'

let list: CatalogList = builtinCatalog()
let loaded = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

// An older answer never replaces a newer one (the first read can arrive after a push).
function set(next: CatalogList): void {
  if (list.source === 'claude' && (next.source === 'builtin' || (next.at ?? 0) < (list.at ?? 0))) return
  list = next
  emit()
}

// Pushed by the main process whenever a refresh gives a new list.
api.onModelCatalog?.((next) => set(next))

function load(): void {
  if (loaded) return
  loaded = true
  // Not on the phone (Evani Remote): the built-in list stands.
  api.getModelCatalog?.().then(set, () => {})
}

export function useModelCatalog(): CatalogList {
  load()
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => list
  )
}

// ---- Settings > Models' on/off switches (src/shared/modelToggles.ts) ----
// Kept here too, from the app state (App.tsx and the phone's RemoteApp call syncModelToggles), so
// every picker and rosterFor (Evani.dev, the prompt engineer card, Threads) leave out what's off.

let toggles: ModelToggles = { ...ALL_ON }
let togglesKey = ''
installModelToggles({ list: () => list, toggles: () => cleanToggles(list, toggles) })

export function syncModelToggles(settings: { disabledModels?: unknown; disabledEfforts?: unknown; disabledModelEfforts?: unknown; modelSettingsVersion?: unknown; modelModes?: unknown } | null | undefined): void {
  const next = togglesOf(settings)
  const key = JSON.stringify(next)
  if (key === togglesKey) return
  togglesKey = key
  toggles = next
  emit()
}

export function useModelToggles(): ModelToggles {
  useModelCatalog()
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => toggles
  )
}

// What the pickers offer: the models and efforts that are on.
export function useEnabledCatalog(): CatalogList {
  const all = useModelCatalog()
  const t = useModelToggles()
  return useMemo(() => enabledCatalog(all, cleanToggles(all, t)), [all, t])
}

export function refreshModels(): ReturnType<typeof api.refreshModelCatalog> {
  return api.refreshModelCatalog().then((r) => {
    set(r.list)
    return r
  })
}

// One switch flipped in Settings > Models (saved at once; main keeps the last one on).
export async function setModelToggle(kind: 'model' | 'effort' | 'modelEffort', key: string, on: boolean) {
  const state = await api.setModelToggle(kind, key, on)
  syncModelToggles(state.settings)
  return state
}
