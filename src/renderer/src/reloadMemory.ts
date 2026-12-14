// What's on screen survives the window reloading for a window update
// ("Update (no pause needed)", src/main/liveUpdate.ts). Just before the
// reload the main process asks the window to save it; the reloaded window
// reads it back. Most of the window already comes back by itself: chats,
// threads, the queue and cards are asked for again, and drafts, the open tab
// and Settings' section are in localStorage. This keeps the rest: where each
// chat was scrolled to, pictures being attached, whether Settings was open.
//
// Parts register a saver (remember) and read their value once after a reload
// (recall). Kept in sessionStorage, which lasts as long as the window, not
// across restarts; a save is only used for a couple of minutes (a reload that
// put the previous window back reads the same save).

import { api } from './util'

const KEY = 'vibedeck:reload-memory'
const MAX_AGE_MS = 2 * 60_000
const MAX_ENTRY_CHARS = 2_000_000 // a part bigger than this (e.g. large pictures) isn't kept

const savers = new Map<string, () => unknown>()
const used = new Set<string>()

function load(): Record<string, unknown> {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return {}
    const memory = JSON.parse(raw) as { savedAt?: number; values?: Record<string, unknown> }
    if (!memory?.savedAt || Date.now() - memory.savedAt > MAX_AGE_MS) return {}
    return memory.values ?? {}
  } catch {
    return {}
  }
}

// What was saved before this load.
const saved = load()

// Keep `save()`'s value across a reload, under `key`. Returns: stop.
export function remember(key: string, save: () => unknown): () => void {
  savers.set(key, save)
  return () => {
    if (savers.get(key) === save) savers.delete(key)
  }
}

// The value saved under `key` before this reload, once (later calls get nothing).
export function recall<T>(key: string): T | undefined {
  if (used.has(key) || !(key in saved)) return undefined
  used.add(key)
  return saved[key] as T
}

export function saveNow(): void {
  const values: Record<string, unknown> = {}
  for (const [key, save] of savers) {
    try {
      const value = save()
      if (value === undefined) continue
      if (JSON.stringify(value).length > MAX_ENTRY_CHARS) continue
      values[key] = value
    } catch {
      // One part's problem mustn't lose the rest.
    }
  }
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ savedAt: Date.now(), values }))
  } catch {
    // Too big for the window's storage: keep what's small.
    try {
      const small = Object.fromEntries(Object.entries(values).filter(([, v]) => JSON.stringify(v).length < 50_000))
      sessionStorage.setItem(KEY, JSON.stringify({ savedAt: Date.now(), values: small }))
    } catch {
      // Nothing kept; the window still comes back, just scrolled to the end.
    }
  }
}

api.onLiveReloadSave(() => {
  saveNow()
  api.liveReloadSaved()
})

// In `npm run dev`, editing this file reloads the window, so the listener
// above is never registered twice.
import.meta.hot?.accept(() => location.reload())
