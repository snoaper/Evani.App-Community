// The failure popup's queue (ReportPopup.tsx), kept outside React so a failed
// update (UpdateNotice.tsx) and crash or error reports (src/main/supportReport.ts)
// share one popup: several failures at once show as "1 of 3", never as a stack.
// The rules are in shared/supportReport.ts; nothing is sent from here except by
// sendItem (the popup's Send and Try again).

import { useSyncExternalStore } from 'react'
import { addItems, dismissItem, emptyPopup, finishSend, keepOnly, sendOf, startSend, SUPPORT_WORDS, updateItem, type PopupModel, type SupportItem } from '../../shared/supportReport'
import type { UpdateResult } from '../../shared/types'
import { api } from './util'

let model: PopupModel = emptyPopup()
const listeners = new Set<() => void>()
const onUpdateClosed = new Map<string, () => void>() // UpdateNotice's dismiss, per update

function set(next: PopupModel): void {
  if (next === model) return
  model = next
  listeners.forEach((l) => l())
}

function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const useSupportPopup = (): PopupModel => useSyncExternalStore(subscribe, () => model)

// A failed update (UpdateNotice.tsx). `closed` runs when the popup closes it.
export function offerUpdateFailure(result: UpdateResult, closed: () => void): void {
  const item = updateItem(result)
  onUpdateClosed.set(item.key, closed)
  set(addItems(model, [item]))
}

// Crash and error reports waiting for an answer (asked again when one is recorded).
let refreshing: Promise<void> | null = null
export function refreshCrashes(): Promise<void> {
  refreshing ??= api
    .supportPending()
    .then((items: SupportItem[]) => set(keepOnly(addItems(model, items), 'crash', new Set(items.map((i) => i.key)))))
    .catch(() => {})
    .finally(() => (refreshing = null))
  return refreshing
}

// Send (or Try again). Runs in the background; the popup shows Sending…, then Sent or the failure.
export async function sendItem(key: string): Promise<void> {
  const item = model.items.find((x) => x.key === key)
  if (!item) return
  const started = startSend(model, key)
  if (started === model) return // already sending or sent
  set(started)
  let r: Awaited<ReturnType<typeof api.supportSend>>
  try {
    r = await api.supportSend(item.source)
  } catch {
    r = { ok: false, error: SUPPORT_WORDS.failed, retry: true }
  }
  set(finishSend(model, key, r))
}

// Not now, or Close once sent. Never waits: a send still under way finishes on its own.
export function closeItem(key: string): void {
  const item = model.items.find((x) => x.key === key)
  if (!item) return
  const sent = sendOf(model, key).state === 'sent'
  if (item.source.kind === 'crash') api.supportDone(item.source, sent ? 'sent' : 'dismissed').catch(() => {})
  else {
    onUpdateClosed.get(key)?.()
    onUpdateClosed.delete(key)
  }
  set(dismissItem(model, key))
}
