// The Browser tab's own tabs: each project's Browser tab holds several pages,
// one per tab, each with its own address and history. All of them share the
// Browser tab's one session, so a site you signed in to on one tab is signed in
// on the others. Pure helpers (no Electron, no DOM): src/main/browser.ts keeps
// each project's strip, the window (browserStore.ts) draws it, tests load this.
//
// A page is named by its page key, "<projectId>~<tabId>". Every older call that
// names only a project still works: it means that project's active tab.

import { EMPTY_PAGE, type BrowserPageState } from './browser'

export const TAB_SEP = '~'
export const MAX_BROWSER_TABS = 12 // more pages than this would weigh the computer down
export const TAB_ID = /^t[0-9]{1,6}$/
const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/

export const TABS_FULL_TEXT = `You have ${MAX_BROWSER_TABS} tabs open, the most the Browser keeps at once. Close one to open another.`

export const pageKey = (projectId: string, tabId: string): string => `${projectId}${TAB_SEP}${tabId}`

// "<projectId>" (its active tab: tabId null) or "<projectId>~<tabId>", checked; null if neither.
export function splitPageKey(raw: unknown): { projectId: string; tabId: string | null } | null {
  if (typeof raw !== 'string') return null
  const at = raw.indexOf(TAB_SEP)
  if (at < 0) return PROJECT_ID.test(raw) ? { projectId: raw, tabId: null } : null
  const projectId = raw.slice(0, at)
  const tabId = raw.slice(at + 1)
  return PROJECT_ID.test(projectId) && TAB_ID.test(tabId) ? { projectId, tabId } : null
}

// One project's tabs, left to right, and which one is shown.
export interface TabStrip {
  ids: string[]
  active: string
  next: number // the number the next new tab gets (ids are never reused in a run)
}

export const newStrip = (): TabStrip => ({ ids: ['t1'], active: 't1', next: 2 })

// A new tab, right after `after` (or at the end); shown at once unless activate is false.
export function addTab(strip: TabStrip, o: { after?: string; activate?: boolean } = {}): { strip: TabStrip; id: string } | { error: string } {
  if (strip.ids.length >= MAX_BROWSER_TABS) return { error: TABS_FULL_TEXT }
  const id = `t${strip.next}`
  const at = o.after ? strip.ids.indexOf(o.after) : -1
  const ids = at >= 0 ? [...strip.ids.slice(0, at + 1), id, ...strip.ids.slice(at + 1)] : [...strip.ids, id]
  return { strip: { ids, active: o.activate === false ? strip.active : id, next: strip.next + 1 }, id }
}

// Close a tab. The one to its right is shown next (else the one to its left).
// Closing the last tab leaves one fresh, blank tab (`fresh`: its id).
export function removeTab(strip: TabStrip, id: string): { strip: TabStrip; fresh: string | null } {
  const at = strip.ids.indexOf(id)
  if (at < 0) return { strip, fresh: null }
  const ids = strip.ids.filter((x) => x !== id)
  if (!ids.length) {
    const fresh = `t${strip.next}`
    return { strip: { ids: [fresh], active: fresh, next: strip.next + 1 }, fresh }
  }
  const active = strip.active === id ? ids[Math.min(at, ids.length - 1)] : strip.active
  return { strip: { ...strip, ids, active }, fresh: null }
}

export function selectTab(strip: TabStrip, id: string): TabStrip {
  return strip.ids.includes(id) ? { ...strip, active: id } : strip
}

// Ctrl+Tab (1) and Ctrl+Shift+Tab (-1): the next or previous tab, round the end.
export function cycleTab(strip: TabStrip, dir: 1 | -1): TabStrip {
  const at = strip.ids.indexOf(strip.active)
  if (at < 0 || strip.ids.length < 2) return strip
  return { ...strip, active: strip.ids[(at + dir + strip.ids.length) % strip.ids.length] }
}

// A tab named by a helper: its position (1 = leftmost) or its id ("t3"); null if there's no such tab.
export function tabByRef(strip: TabStrip, ref: unknown): string | null {
  if (typeof ref === 'number' && Number.isInteger(ref)) return strip.ids[ref - 1] ?? null
  if (typeof ref === 'string') {
    const s = ref.trim()
    if (/^\d{1,3}$/.test(s)) return strip.ids[Number(s) - 1] ?? null
    return strip.ids.includes(s) ? s : null
  }
  return null
}

// ---- Main -> the window ----

export interface BrowserTabInfo {
  id: string
  page: BrowserPageState
}
export interface BrowserTabsMessage {
  projectId: string
  active: string
  tabs: BrowserTabInfo[]
}

export const emptyTabs = (projectId: string): BrowserTabsMessage => ({ projectId, active: 't1', tabs: [{ id: 't1', page: { ...EMPTY_PAGE } }] })

// What a tab is called in the strip: the page's title, else its site, else "New tab".
export function tabLabel(page: Pick<BrowserPageState, 'url' | 'title'>): string {
  const title = page.title?.trim()
  if (title) return title
  if (!page.url) return 'New tab'
  try {
    const u = new URL(page.url)
    return u.host || page.url
  } catch {
    return page.url
  }
}

// ---- Kept across restarts: each project's tab addresses and which was shown (never what the pages hold) ----

export interface SavedTabs {
  urls: string[] // '' for a blank tab
  active: number // its position
}

const MAX_SAVED_URL = 4000

// What's kept for one project's tabs, or null (nothing worth reopening).
export function tabsToSave(strip: TabStrip, urlOf: (id: string) => string): SavedTabs | null {
  const urls = strip.ids.map((id) => {
    const url = urlOf(id)
    return /^https?:\/\//i.test(url) && url.length <= MAX_SAVED_URL ? url : ''
  })
  if (!urls.some(Boolean)) return null
  return { urls, active: Math.max(0, strip.ids.indexOf(strip.active)) }
}

// A saved entry, checked (it's read from disk): at most MAX_BROWSER_TABS web addresses.
export function parseSavedTabs(raw: unknown): SavedTabs | null {
  if (!raw || typeof raw !== 'object') return null
  const { urls, active } = raw as Record<string, unknown>
  if (!Array.isArray(urls)) return null
  const list = urls
    .slice(0, MAX_BROWSER_TABS)
    .map((u) => (typeof u === 'string' && /^https?:\/\//i.test(u) && u.length <= MAX_SAVED_URL ? u : ''))
  if (!list.some(Boolean)) return null
  const at = typeof active === 'number' && Number.isInteger(active) && active >= 0 && active < list.length ? active : 0
  return { urls: list, active: at }
}

// A strip rebuilt from what was saved: tab ids t1..tN, the saved one shown.
export function stripFromSaved(saved: SavedTabs): TabStrip {
  const ids = saved.urls.map((_, i) => `t${i + 1}`)
  return { ids, active: ids[saved.active] ?? ids[0], next: ids.length + 1 }
}
