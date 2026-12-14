// What's New: whether the panel (components/WhatsNewDialog.tsx) is open, and whether the newest
// notes have been seen. Kept outside React so the sidebar button can open the panel that App mounts
// once. The list is src/shared/changelog.json (the website reads the same file). The last version
// you have seen is kept in localStorage, like the sidebar's saved sizes; opening the panel marks the
// newest version as seen, which clears the dot on the button.

import { useSyncExternalStore } from 'react'
import raw from '../../shared/changelog.json'
import { compareVersions, hasUnseen, latestVersion, parseChangelog, type ChangelogEntry } from '../../shared/changelog'

const SEEN_KEY = 'evani.whatsNew.lastSeen'

// Upcoming (not yet shipped) entries are for the Restart & update card, not for this panel or its dot.
const shipped = (list: ChangelogEntry[]): ChangelogEntry[] => list.filter((e) => !e.upcoming)

let entries: ChangelogEntry[] = shipped(parseChangelog(raw))
let open = false
/** What had been seen when the panel was opened: newer entries get a "New" tag in it. */
let seenBefore = ''
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

function readSeen(): string {
  try {
    return localStorage.getItem(SEEN_KEY) ?? ''
  } catch {
    return ''
  }
}
function writeSeen(version: string): void {
  try {
    localStorage.setItem(SEEN_KEY, version)
  } catch {
    /* storage blocked: the dot just comes back next time */
  }
}

// useSyncExternalStore needs a value that is stable between changes.
let unseenSnapshot = hasUnseen(entries, readSeen())
const refresh = () => {
  unseenSnapshot = hasUnseen(entries, readSeen())
}

export function openWhatsNew(): void {
  seenBefore = readSeen()
  open = true
  const newest = latestVersion(entries)
  if (newest && (!seenBefore || compareVersions(newest, seenBefore) > 0)) writeSeen(newest)
  refresh()
  emit()
}
export function closeWhatsNew(): void {
  open = false
  emit()
}

export const useWhatsNewOpen = (): boolean => useSyncExternalStore(subscribe, () => open)
/** True while the newest notes have not been seen (the dot on the button). */
export const useWhatsNewUnseen = (): boolean => useSyncExternalStore(subscribe, () => unseenSnapshot)
export const useWhatsNewEntries = (): ChangelogEntry[] => useSyncExternalStore(subscribe, () => entries)
export const whatsNewSeenBefore = (): string => seenBefore
/** The shipped entries now, outside React (the what's-new video pop-up, components/WhatsNewVideo.tsx). */
export const currentWhatsNewEntries = (): ChangelogEntry[] => entries

// Headless checks (scripts/whatsnew-ui-check.mjs) put made-up entries and a made-up "seen" mark in
// here; nothing in the app calls it.
;(window as unknown as { __evaniWhatsNew?: unknown }).__evaniWhatsNew = {
  setEntries(next: unknown, seen?: string | null) {
    entries = shipped(parseChangelog({ entries: next }))
    if (seen === null) localStorage.removeItem(SEEN_KEY)
    else if (typeof seen === 'string') writeSeen(seen)
    refresh()
    emit()
  },
  lastSeen: readSeen
}
