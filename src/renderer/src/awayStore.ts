// "I'm away" (src/shared/away.ts), kept outside React: the sidebar switch,
// Settings, the Burn mode dialog and the "While you were away" list all read
// the same setting. Changes save straight away (askUserControl.ts setAway).
// The decisions themselves are on the "needs you" requests (askStore.ts, r.auto).

import { useSyncExternalStore } from 'react'
import { awayOf, type AwaySettings } from '../../shared/away'
import type { AskRequest } from '../../shared/askUser'
import { api } from './util'

let away: AwaySettings = awayOf(null)
let summaryOpen = false
const listeners = new Set<() => void>()

const emit = () => listeners.forEach((l) => l())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

api
  .awayGet()
  .then((a) => {
    away = a
    emit()
  })
  .catch(() => {})
api.onAwayUpdate((a) => {
  away = a
  emit()
})

import.meta.hot?.accept(() => location.reload())

export const useAway = (): AwaySettings => useSyncExternalStore(subscribe, () => away)
export const useAwaySummaryOpen = (): boolean => useSyncExternalStore(subscribe, () => summaryOpen)

export function openAwaySummary(open = true): void {
  summaryOpen = open
  emit()
}

// Saves straight away. Switching it off with decisions you haven't seen opens "While you were away".
export async function setAway(change: Partial<AwaySettings>, unseen = 0): Promise<void> {
  const wasOn = away.on
  away = await api.awaySet(change)
  if (wasOn && !away.on && unseen > 0) summaryOpen = true
  emit()
}

// Decided while you were away and not looked at yet, newest first.
export const unseenDecisions = (list: AskRequest[]): AskRequest[] =>
  list.filter((r) => r.auto && !r.auto.seen).sort((a, b) => (b.auto!.at ?? 0) - (a.auto!.at ?? 0))
