// Finished Evani.commons models for each project's orchestrator chat (src/shared/finishedModels.ts): the cards the main
// process keeps (src/main/finishedModels.ts), loaded when a chat opens and again whenever it says that project changed.
//
//   useFinishedModels(projectId)   the cards, live ([] until they load)

import { useEffect, useSyncExternalStore } from 'react'
import type { FinishedModelCard, FinishedModelsView } from '../../shared/finishedModels'
import { api } from './util'

const EMPTY: FinishedModelCard[] = []
const views = new Map<string, FinishedModelCard[]>()
const loading = new Set<string>()
const again = new Set<string>()
const listeners = new Set<() => void>()
const notify = (): void => {
  for (const l of listeners) l()
}
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

type ModelsApi = {
  finishedModelsView?: (id: string) => Promise<FinishedModelsView>
  finishedModelLoadInDev?: (id: string, cardId: string) => Promise<{ ok: true } | { ok: false; reason: string }>
  onFinishedModelsChanged?: (cb: (projectId: string) => void) => () => void
}
// An older PC behind the phone (or a test window) may not have these calls: then there are simply no cards.
const fm = (): ModelsApi => (api ?? {}) as unknown as ModelsApi

function load(projectId: string): void {
  if (loading.has(projectId)) {
    again.add(projectId)
    return
  }
  const view = fm().finishedModelsView
  if (!view) return
  loading.add(projectId)
  view(projectId)
    .then((v) => {
      if (v && Array.isArray(v.cards)) views.set(projectId, v.cards)
    })
    .catch(() => {})
    .finally(() => {
      loading.delete(projectId)
      notify()
      if (again.delete(projectId)) load(projectId)
    })
}

let listening = false
function listen(): void {
  if (listening) return
  listening = true
  fm().onFinishedModelsChanged?.((projectId) => {
    if (typeof projectId === 'string' && views.has(projectId)) load(projectId)
  })
}

export function useFinishedModels(projectId: string | undefined): FinishedModelCard[] {
  const get = (): FinishedModelCard[] => (projectId ? (views.get(projectId) ?? EMPTY) : EMPTY)
  const cards = useSyncExternalStore(subscribe, get, get)
  useEffect(() => {
    if (!projectId) return
    listen()
    if (!views.has(projectId)) {
      views.set(projectId, EMPTY)
      load(projectId)
    }
  }, [projectId])
  return cards
}

export async function loadModelInDev(projectId: string, cardId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const call = fm().finishedModelLoadInDev
  if (!call) return { ok: false, reason: 'This Evani.App can’t do that yet.' }
  try {
    return await call(projectId, cardId)
  } catch {
    return { ok: false, reason: 'That didn’t work. Try again in a moment.' }
  }
}
