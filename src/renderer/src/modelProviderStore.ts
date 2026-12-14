// Models of your own (a local or custom model provider, src/main/modelProviders.ts), kept outside
// React like the OpenAI accounts (providerStore.ts). Only names, addresses, models and capability
// marks ever reach the window: never a key.

import { useSyncExternalStore } from 'react'
import type { ModelProviderView } from '../../shared/modelProviders'
import { api } from './util'

let providers: ModelProviderView[] = []
const listeners = new Set<() => void>()
let loaded = false

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setModelProviders(list: ModelProviderView[]): void {
  providers = list
  listeners.forEach((l) => l())
}

api.onModelProviders(setModelProviders)

import.meta.hot?.accept(() => location.reload())

export function useModelProviders(): ModelProviderView[] {
  if (!loaded) {
    loaded = true
    api
      .listModelProviders()
      .then(setModelProviders)
      .catch(() => (loaded = false))
  }
  return useSyncExternalStore(subscribe, () => providers)
}
