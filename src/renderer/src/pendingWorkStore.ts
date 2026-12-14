// Finished work that isn't in the installed Evani.App yet (src/main/pendingWork.ts): the list
// behind the chat's "N changes are still waiting for Restart & update" line. Kept outside React.
// The same list feeds "What's in this update" (UpdateSummaryPanel), so the two never differ.
// It is read again when a worker's record changes (a task finished), when Restart & update's
// state changes (a build came in), when the window gets focus, and now and then.

import { useSyncExternalStore } from 'react'
import type { PendingWorkItem } from '../../shared/pendingWork'
import { api } from './util'

let items: PendingWorkItem[] = []
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const same = (a: PendingWorkItem[], b: PendingWorkItem[]) => a.length === b.length && a.every((x, i) => x.key === b[i].key && x.cardIds.join() === b[i].cardIds.join())

export async function refreshPendingWork(): Promise<void> {
  try {
    const next = await api.getPendingWork()
    if (same(items, next)) return
    items = next
    listeners.forEach((l) => l())
  } catch {
    // Kept as it was.
  }
}

let timer: ReturnType<typeof setTimeout> | null = null
function soon(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void refreshPendingWork()
  }, 2500)
}

void refreshPendingWork()
api.onActivity(soon)
api.onUpdatePending(soon)
api.onAskUpdate(soon)
window.addEventListener('focus', soon)
setInterval(soon, 30_000)

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

// Newest first. Empty until the first read has answered.
export function usePendingWork(): PendingWorkItem[] {
  return useSyncExternalStore(subscribe, () => items)
}

// Dismiss: out of both lists (and the ready cards waiting on it close).
export async function dismissPendingWork(item: PendingWorkItem, dismissCard: (id: string) => Promise<void>): Promise<void> {
  await api.dismissPendingWork(item.key)
  for (const id of item.cardIds) await dismissCard(id).catch(() => {})
  items = items.filter((i) => i.key !== item.key)
  listeners.forEach((l) => l())
  void refreshPendingWork()
}
