// Gives a tab's frame the helper events meant for it, and tells the main process which ones arrived (TOOL-26,
// src/main/tabAbilitiesCore.ts outbox). A frame is ready once it has said hello (evani/initialize) and had a moment to
// register evani.on("agent"): until then an event is not given and not confirmed, so the main process keeps it and sends
// it again when the frame is ready (customTabEventsReady). Used by the tab's page and by its background copy.

import { api } from './util'

export const FRAME_READY_DELAY_MS = 800
const HELLO = 'evani/initialize'

export interface EventGate {
  // The frame made a bridge request (the first hello starts the wait).
  seen(method: string): void
  // An event for this tab: given to the frame when it is ready (and confirmed to the main process), else left for the replay.
  deliver(event: Record<string, unknown>, post: () => void): void
  // The frame was reloaded or closed.
  reset(): void
}

export function createEventGate(projectId: string, tabId: string): EventGate {
  let ready = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const reset = () => {
    ready = false
    if (timer) clearTimeout(timer)
    timer = null
  }
  return {
    seen: (method) => {
      if (method !== HELLO || ready || timer) return
      timer = setTimeout(() => {
        timer = null
        ready = true
        void api.customTabEventsReady?.(projectId, tabId)?.catch?.(() => {})
      }, FRAME_READY_DELAY_MS)
    },
    deliver: (event, post) => {
      if (!ready) return
      post()
      if (typeof event.eventId === 'string') void api.customTabEventDelivered?.(event.eventId)?.catch?.(() => {})
    },
    reset
  }
}
