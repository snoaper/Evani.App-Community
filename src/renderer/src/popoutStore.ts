// Pop-out windows, as this window sees them (src/shared/popoutWindows.ts, src/main/popoutWindows.ts): the list
// of windows open now (the main window draws its dotted placeholders from it), and whether this page is itself
// a pop-out (its address says so: ?popout=p1&project=…&tab=…).

import { useSyncExternalStore } from 'react'
import { api } from './util'
import { parsePopoutQuery, placeholderFor, type PopoutInfo } from '../../shared/popoutWindows'

/** This page's own pop-out address, or null in the main window. Read once: the address never changes. */
export const thisPopout = typeof location === 'undefined' ? null : parsePopoutQuery(location.search)

let list: PopoutInfo[] = []
let started = false
const listeners = new Set<() => void>()

function set(next: PopoutInfo[]): void {
  list = Array.isArray(next) ? next : []
  for (const l of listeners) l()
}

function start(): void {
  if (started) return
  started = true
  api.onPopoutsChanged?.(set)
  void api.popoutList?.().then(set, () => {})
}

function subscribe(l: () => void): () => void {
  start()
  listeners.add(l)
  return () => listeners.delete(l)
}

export function usePopouts(): PopoutInfo[] {
  return useSyncExternalStore(subscribe, () => list)
}

/** The window holding this project's tab (so the main window shows its placeholder), if any. */
export function usePoppedOut(projectId: string | null | undefined, tab: string): PopoutInfo | null {
  return placeholderFor(usePopouts(), projectId, tab)
}

/** Open the tab (or the chat) in its own window; an error goes to `onError` (the menu shows it). */
export async function popOut(projectId: string, tab: string): Promise<PopoutInfo> {
  const info = await api.popoutOpen(projectId, tab)
  // Shown at once, before the list comes back from main.
  if (!list.some((p) => p.id === info.id)) set([...list, info])
  return info
}

export function bringToFront(id: string): void {
  void api.popoutFocus(id).catch(() => {})
}
