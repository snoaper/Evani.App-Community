// Which tab's card is asked for right now (components/TabCards.tsx draws it), kept outside React so the tab
// bar can ask from anywhere: a tab being opened (auto: shows only if it is new to this person), or the "?"
// button in the tab bar (manual: always shows). The words are TAB_CARDS in shared/tours.ts.

import { useSyncExternalStore } from 'react'

export interface TabCardRequest {
  tab: string // a tab id: "mail", "every", "custom:notes"
  manual: boolean
  n: number // a new request for the same tab is a new n
}

let current: TabCardRequest | null = null
let counter = 0
// Cards that were closed in this window, whether or not the "seen" mark has reached the saved settings yet.
const closed = new Set<string>()
const listeners = new Set<() => void>()

function set(next: TabCardRequest | null): void {
  current = next
  listeners.forEach((l) => l())
}

export function requestTabCard(tab: string, manual = false): void {
  set({ tab, manual, n: ++counter })
}

export function closeTabCard(): void {
  if (current) set(null)
}

export const currentTabCard = (): TabCardRequest | null => current
export const closedThisSession = (tab: string): boolean => closed.has(tab)
export const rememberClosed = (tab: string): void => void closed.add(tab)
// "Show all again" forgets them.
export const forgetClosedCards = (): void => closed.clear()

export function useTabCardRequest(): TabCardRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => current
  )
}
