// The chat / project split, shared by the bar in App.tsx and the two expand buttons in the chat
// toolbar and the tab bar. A local window preference like sidebarWidth: kept in this window's saved
// UI state (localStorage), so it comes back after a restart. The maths is in shared/splitLayout.ts.
import { useEffect, useState } from 'react'
import { NO_SPLIT, SPLIT_KEY, parseSplit, serializeSplit, toggleExpanded, type SplitLayout } from '../../shared/splitLayout'

const read = (): SplitLayout => {
  try { return parseSplit(localStorage.getItem(SPLIT_KEY)) } catch { return NO_SPLIT }
}

let current: SplitLayout = read()
const listeners = new Set<() => void>()

export function getSplit(): SplitLayout {
  return current
}

export function setSplit(next: SplitLayout): void {
  if (next.ratio === current.ratio && next.expanded === current.expanded) return
  current = next
  try { localStorage.setItem(SPLIT_KEY, serializeSplit(next)) } catch { /* Still usable without storage. */ }
  listeners.forEach((l) => l())
}

/** Back to the starting split. A width saved before the ratio existed is forgotten too
 *  (App.tsx drops its copy of it). */
export function resetSplit(): void {
  try { localStorage.removeItem('projectWidth') } catch { /* nothing to forget */ }
  setSplit(NO_SPLIT)
}

export function toggleSide(side: 'chat' | 'project'): void {
  setSplit(toggleExpanded(current, side))
}

/** The split now, re-drawing the caller whenever it changes (anywhere in this window). */
export function useSplit(): SplitLayout {
  const [split, setLocal] = useState(current)
  useEffect(() => {
    const update = () => setLocal(current)
    listeners.add(update)
    update() // it may have changed between the first draw and now
    return () => {
      listeners.delete(update)
    }
  }, [])
  return split
}
