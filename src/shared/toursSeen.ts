// Which tours have been seen (settings.toursSeen), as pure functions so the tests can
// check them (tests/toursSeen.test.mjs). Saved in settings.json with the other
// settings; a missing key means nothing has been seen, so a copy of Evani.App that
// had no such setting before (every existing user) sees each tour once.
//
// An entry is { at, version }: when it was seen, and the tour's version then. A tour
// counts as seen while its entry's version is at least the tour's own, so bumping
// the tour's version shows it once more. Entries for tours this copy doesn't know
// (a newer or older Evani.App wrote them) are kept as they are.

import { TAB_CARDS, type Tour } from './tours'

export interface TourSeen {
  at: number
  version: number
}
export type ToursSeen = Record<string, TourSeen>

const validEntry = (v: unknown): v is TourSeen => {
  if (!v || typeof v !== 'object') return false
  const e = v as Record<string, unknown>
  return typeof e.at === 'number' && Number.isFinite(e.at) && typeof e.version === 'number' && Number.isFinite(e.version)
}

// Whatever settings.json held, as a clean map: anything malformed is dropped.
export function cleanSeen(raw: unknown): ToursSeen {
  const out: ToursSeen = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (validEntry(entry)) out[id] = { at: entry.at, version: entry.version }
  }
  return out
}

export function tourSeen(raw: unknown, tour: Pick<Tour, 'id' | 'version'>): boolean {
  const entry = cleanSeen(raw)[tour.id]
  return !!entry && entry.version >= tour.version
}

// The tours that start by themselves and are not seen yet (at their current version), for one
// place or all. A tour with `auto: false` is only ever started from Show tutorials.
export function dueTours(raw: unknown, tours: readonly Tour[], host?: Tour['host']): Tour[] {
  return tours.filter((t) => t.auto !== false && (!host || t.host === host) && !tourSeen(raw, t))
}

// Finished or skipped, now or in a replay. Other tours' entries are untouched. Already seen at
// this version: the map comes back with the same entries (callers skip the write), so a replay
// never moves the time it was first seen.
export function markSeen(raw: unknown, tour: Pick<Tour, 'id' | 'version'>, now: number): ToursSeen {
  const seen = cleanSeen(raw)
  if (seen[tour.id] && seen[tour.id].version >= tour.version) return seen
  return { ...seen, [tour.id]: { at: now, version: tour.version } }
}

// A tour that started by itself for someone who finished an older version of it: just the steps added
// since then (step.since), under the title "New in the tour". Anyone else (never seen it, a replay, or
// no step is newer) gets the tour as it is.
export const NEW_IN_TOUR_TITLE = 'New in the tour'
export function newStepsOnly(raw: unknown, tour: Tour, replay: boolean): Tour {
  const entry = cleanSeen(raw)[tour.id]
  if (replay || !entry || entry.version >= tour.version) return tour
  const steps = tour.steps.filter((s) => (s.since ?? 0) > entry.version)
  return steps.length ? { ...tour, title: NEW_IN_TOUR_TITLE, steps } : tour
}

// ---- First-open tab cards (components/TabCards.tsx; the words are TAB_CARDS in tours.ts) ----
// Each tab's card is remembered in the same map, under "tabcard:<tab id>" (a custom tab: "tabcard:custom:<id>"), so
// it shows once, and "Got it" keeps it away. Someone who has already played the "Your project's tabs" tour has met every
// built-in tab at its first version, so those cards count as seen; a custom tab, and any tab added later, still gets
// its own card.
// Each card has its own version: a built-in card's is `version` in TAB_CARDS (left out: 1), a custom tab's is the
// major number of its manifest version (1.4.0 -> 1; no version, or 0.x -> 1). A card counts as seen while the stored
// version is at least the card's own, so raising ONE card's version shows that card once more and no other. Small
// edits to a custom tab (1.1 -> 1.2) never bring its card back; only a new major (1.x -> 2.0) does.
export const tabCardKey = (tabId: string): string => 'tabcard:' + tabId
export const isCustomTabId = (tabId: string): boolean => tabId.startsWith('custom:')

// The version of a tab's card now. `manifestVersion` is a custom tab's own version text (e.g. "2.0.1").
export function tabCardVersion(tabId: string, manifestVersion?: unknown): number {
  if (isCustomTabId(tabId)) {
    const major = typeof manifestVersion === 'string' ? Number.parseInt(manifestVersion.trim().replace(/^v/i, ''), 10) : NaN
    return Number.isFinite(major) && major >= 1 ? major : 1
  }
  const v = TAB_CARDS[tabId]?.version
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1
}

export function tabCardSeen(raw: unknown, tabId: string, manifestVersion?: unknown): boolean {
  const seen = cleanSeen(raw)
  const version = tabCardVersion(tabId, manifestVersion)
  const own = seen[tabCardKey(tabId)]
  if (own && own.version >= version) return true
  return !isCustomTabId(tabId) && version <= 1 && !!seen.tabs
}

// Closed (Got it, Esc, a click elsewhere, Show all tabs). Already seen: the same entries come back.
export function markTabCardSeen(raw: unknown, tabId: string, now: number, manifestVersion?: unknown): ToursSeen {
  const seen = cleanSeen(raw)
  if (tabCardSeen(seen, tabId, manifestVersion)) return seen
  return { ...seen, [tabCardKey(tabId)]: { at: now, version: tabCardVersion(tabId, manifestVersion) } }
}

// ---- Settings tabs: each tab's own walkthrough, played the first time that tab is clicked ----
// Remembered as "settingstab:<section>". The old whole-Settings mark ("settings") is ignored here, so
// everyone sees each tab's walkthrough once more. A mark counts while its version is at least SETTINGS_TAB_VERSION.
export const SETTINGS_TAB_VERSION = 1
export const settingsTabKey = (section: string): string => 'settingstab:' + section

// The Settings tour cut down to one tab's steps (same words), or undefined when that tab has none.
export function settingsTabTour(tour: Tour, section: unknown): Tour | undefined {
  if (typeof section !== 'string' || !section) return undefined
  const steps = tour.steps.filter((s) => s.section === section)
  return steps.length ? { ...tour, steps } : undefined
}

export function settingsTabSeen(raw: unknown, section: string): boolean {
  const entry = cleanSeen(raw)[settingsTabKey(section)]
  return !!entry && entry.version >= SETTINGS_TAB_VERSION
}

// Clicking this tab should start its walkthrough: it has steps and hasn't been seen.
export const settingsTabDue = (raw: unknown, tour: Tour, section: unknown): boolean =>
  !!settingsTabTour(tour, section) && !settingsTabSeen(raw, section as string)

export function markSettingsTabSeen(raw: unknown, section: string, now: number): ToursSeen {
  const seen = cleanSeen(raw)
  if (settingsTabSeen(seen, section)) return seen
  return { ...seen, [settingsTabKey(section)]: { at: now, version: SETTINGS_TAB_VERSION } }
}

// Every tab that has a walkthrough has been seen (for the Show tutorials row).
export const settingsTabsAllSeen = (raw: unknown, tour: Tour): boolean =>
  [...new Set(tour.steps.map((s) => s.section).filter((x): x is NonNullable<typeof x> => !!x))].every((s) => settingsTabSeen(raw, s))

// "Show all again": forget every tour, on purpose.
export const resetAll = (): ToursSeen => ({})
