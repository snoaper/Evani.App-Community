// The thread view (src/shared/threadView.ts): which thread is open full size in place of the
// orchestrator chat, and the element it is drawn into (ThreadsPanel draws it there through a portal,
// so the view reuses everything the Threads list already works out).
//
//   openThreadView(projectId, agentId)   open that thread in place of the project's chat
//   closeThreadView()                    back to the orchestrator chat, as it was
//   closeThreadView({ comesBack | listGone }), reopenThreadView(projectId), noteShownChat(shown)
//                                        a switch to another project and back leaves the thread open
//   useThreadView()                      what's open, live
//   setThreadViewHost(el), useThreadViewHost()   where it is drawn (the chat side)

import { useSyncExternalStore } from 'react'
import { closeOnSwitch, openView, type ShownChat, type ThreadView } from '../../shared/threadView'

let view: ThreadView | null = null
let host: HTMLElement | null = null
const listeners = new Set<() => void>()
const emit = () => {
  for (const l of listeners) l()
}
const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}

export const threadViewNow = (): ThreadView | null => view

export function openThreadView(projectId: string, agentId: string): void {
  if (view?.projectId === projectId && view.agentId === agentId) return
  view = openView(projectId, agentId)
  emit()
}

// The thread that was open in a project when another project came on screen: it comes back with its project
// (reopenThreadView), so a switch away and back leaves you where you were. Closing it yourself forgets it.
const left = new Map<string, string>()

//
// `listGone`: the Threads list that draws the view has gone (ThreadsPanel.tsx). With another project, a web chat or
// EVANI AI on screen it went with its project, so the thread comes back with it; when only the list went (its tab
// hidden, an error card) the view closes for good, so the chat is never left behind an empty cover.
export function closeThreadView(o: { comesBack?: boolean; listGone?: boolean } = {}): void {
  if (!view) return
  if (o.comesBack ?? (!!o.listGone && closeOnSwitch(view, shown))) left.set(view.projectId, view.agentId)
  else left.delete(view.projectId)
  view = null
  emit()
}

// What the chat side shows, as App.tsx last drew it.
let shown: ShownChat = { projectId: null }
export function noteShownChat(now: ShownChat): void {
  shown = now
}

export function reopenThreadView(projectId: string): void {
  const agentId = left.get(projectId)
  if (!agentId || view) return
  left.delete(projectId)
  openThreadView(projectId, agentId)
}

// Whether a thread comes back with this project (so its Threads list is drawn with the chat, not a moment later).
export const threadViewReturns = (projectId: string | null | undefined): boolean => !!projectId && left.has(projectId)

export const useThreadView = (): ThreadView | null => useSyncExternalStore(subscribe, () => view)

export function setThreadViewHost(el: HTMLElement | null): void {
  if (host === el) return
  host = el
  emit()
}

export const useThreadViewHost = (): HTMLElement | null => useSyncExternalStore(subscribe, () => host)
