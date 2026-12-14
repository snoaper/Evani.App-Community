// The chat's inline viewers (ChatEmbedView.tsx; src/shared/chatEmbeds.ts): the owner's setting, which viewers are live
// now (at most MAX_LIVE_EMBEDS: opening one more closes the one opened longest ago), which closed and so stay closed
// until a click (remembered across restarts, newest MAX_REMEMBERED_CLOSED), and where each embed stands among the chat's
// newest (only the newest few open by themselves).

import { useSyncExternalStore } from 'react'
import { MAX_LIVE_EMBEDS, MAX_REMEMBERED_CLOSED, liveAfterOpen } from '../../shared/chatEmbeds'

const CLOSED_KEY = 'evani.chatEmbeds.closed'

let setting = true
let order: string[] = [] // the chat's embed ids, oldest first
let live: string[] = [] // open now, oldest-opened first
const closers = new Map<string, () => void>()
const listeners = new Set<() => void>()
let closed: string[] = (() => {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(CLOSED_KEY) : null
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(-MAX_REMEMBERED_CLOSED) : []
  } catch {
    return []
  }
})()
let version = 0

const notify = () => {
  version++
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function setChatOpenInline(on: boolean): void {
  if (setting === on) return
  setting = on
  notify()
}
export const chatOpenInlineNow = (): boolean => setting

// The chat says which embeds it holds, in order (ChatMessages.tsx).
export function setChatEmbedOrder(ids: readonly string[]): void {
  if (ids.length === order.length && ids.every((id, i) => order[i] === id)) return
  order = [...ids]
  notify()
}

// 0: the newest embed in the chat; -1: not in it.
export function newestRank(id: string): number {
  const at = order.lastIndexOf(id)
  return at < 0 ? -1 : order.length - 1 - at
}

export const wasClosed = (id: string): boolean => closed.includes(id)

export function rememberClosed(id: string): void {
  if (closed[closed.length - 1] === id) return
  closed = [...closed.filter((x) => x !== id), id].slice(-MAX_REMEMBERED_CLOSED)
  try {
    localStorage.setItem(CLOSED_KEY, JSON.stringify(closed))
  } catch {
    /* storage full or off: remembered for this session */
  }
  notify()
}

// A viewer opened: it joins the live set, and the ones over the cap close (each shows its button).
export function noteOpened(id: string, close: () => void): void {
  closers.set(id, close)
  const next = liveAfterOpen(live, id, MAX_LIVE_EMBEDS)
  live = next.live
  for (const gone of next.closed) {
    const c = closers.get(gone)
    closers.delete(gone)
    rememberClosed(gone)
    c?.()
  }
  notify()
}

export function noteClosed(id: string): void {
  closers.delete(id)
  if (!live.includes(id)) return
  live = live.filter((x) => x !== id)
  notify()
}

export const liveNow = (): readonly string[] => live

// For components: re-render when any of this changes.
export function useChatEmbeds(): { setting: boolean; version: number } {
  const v = useSyncExternalStore(subscribe, () => version)
  return { setting, version: v }
}

// Tests and the check page start clean.
export function resetChatEmbedStore(): void {
  setting = true
  order = []
  live = []
  closers.clear()
  closed = []
  try {
    localStorage.removeItem(CLOSED_KEY)
  } catch {
    /* none */
  }
  notify()
}
