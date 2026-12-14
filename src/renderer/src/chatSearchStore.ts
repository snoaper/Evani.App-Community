// The chat search box's state, by project (components/ChatSearch.tsx sets it,
// components/ChatMessages.tsx highlights the matches and brings the active one
// on screen). Kept while the window is open; never saved.
//
// Also which long messages of yours "Show all" opened: the search looks through
// what's shown, so opening or folding one is counted again.

import { useSyncExternalStore } from 'react'
import type { SearchSpot } from '../../shared/chatSearch'

export interface ChatSearchState {
  query: string
  spot: SearchSpot | null
  // Goes up each time the active match should be brought on screen.
  reveal: number
}

const EMPTY: ChatSearchState = { query: '', spot: null, reveal: 0 }
const states = new Map<string, ChatSearchState>()
const listeners = new Set<() => void>()
const notify = () => { for (const l of listeners) l() }
const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}

export const chatSearchOf = (projectId: string | undefined): ChatSearchState => (projectId && states.get(projectId)) || EMPTY

export function setChatSearch(projectId: string, next: Partial<ChatSearchState>): void {
  const now = chatSearchOf(projectId)
  const merged = { ...now, ...next }
  if (merged.query === now.query && merged.spot === now.spot && merged.reveal === now.reveal) return
  if (!merged.query) states.delete(projectId)
  else states.set(projectId, merged)
  notify()
}

export function useChatSearch(projectId: string | undefined): ChatSearchState {
  return useSyncExternalStore(subscribe, () => chatSearchOf(projectId))
}

// ---- Long messages opened in full ----

const shownInFull = new Set<string>()
let fullVersion = 0
export const isShownInFull = (id: string): boolean => shownInFull.has(id)
export function setShownInFull(id: string, on: boolean): void {
  if (on === shownInFull.has(id)) return
  if (on) shownInFull.add(id)
  else shownInFull.delete(id)
  fullVersion++
  notify()
}
export function useShownInFullVersion(): number {
  return useSyncExternalStore(subscribe, () => fullVersion)
}
