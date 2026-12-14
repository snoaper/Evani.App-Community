// Each project's queued messages and thread messages (see src/main/queue.ts),
// kept outside React like the chats, so the composer and Threads share them.

import { useSyncExternalStore } from 'react'
import type { MessageQueue } from '../../shared/types'
import { api } from './util'

const queues = new Map<string, MessageQueue>()
const listeners = new Set<() => void>()
const loading = new Set<string>()

function emit(): void {
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setQueue(projectId: string, queue: MessageQueue): void {
  queues.set(projectId, queue)
  emit()
}

api.onQueue(setQueue)

// The phone (Evani Remote) may have missed updates while it was away: on each reconnection it asks again for the
// queues it shows, so the message box's "Paused…" goes once the PC has resumed. (The PC's window has no such event.)
;(api as { onRemoteReady?: (cb: () => void) => () => void }).onRemoteReady?.(() => {
  for (const projectId of queues.keys())
    api
      .getQueue(projectId)
      .then((q) => setQueue(projectId, q))
      .catch(() => {})
})

// In `npm run dev`, editing this file reloads the window, so the listener
// above is never registered twice.
import.meta.hot?.accept(() => location.reload())

export function useQueue(projectId: string | undefined): MessageQueue | undefined {
  const queue = useSyncExternalStore(subscribe, () => (projectId ? queues.get(projectId) : undefined))
  // Loaded once per project; updates arrive by themselves after that.
  if (projectId && !queue && !loading.has(projectId)) {
    loading.add(projectId)
    api
      .getQueue(projectId)
      .then((q) => !queues.has(projectId) && setQueue(projectId, q))
      .catch(() => {})
  }
  return queue
}
