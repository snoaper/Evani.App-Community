// The Browser tab in more than one window: the main window and pop-outs (src/shared/popoutWindows.ts, a tab's
// right-click "Open in new window"). Each window says which project's Browser tab it shows and where its page
// goes (browser.ts setBounds, keyed by the window that asked); a page is drawn in the window that shows it and
// moved there live (browserPages.ts place), so its sign-ins, history and anything a helper's browser_* tools or
// Monitor hold on it carry on. A page no window shows waits, hidden, in the main window: that is also where a
// popped-out Browser's pages go back to when its window closes. Electron-free, so it can be tested on its own.

import type { PageBox } from '../shared/browser'
import { nextShown } from './browserCore'

/** The main window's id here; a pop-out's is its own ('p1', 'p2'...). */
export const MAIN_WINDOW = 'main'

export interface BrowserSlot {
  shown: string | null // the project whose Browser tab this window shows
  wanted: PageBox | null // where its page goes in this window (CSS pixels); null: hidden
  seq: number // when this window began showing its page (the latest wins when two show the same project)
}

export type BrowserSlots = ReadonlyMap<string, BrowserSlot>

const EMPTY: BrowserSlot = { shown: null, wanted: null, seq: 0 }

/**
 * One window's request: show this project's page at `bounds`, or hide it (null). A late "hide" from a project
 * that window no longer shows changes nothing (browserCore.ts nextShown). Null: nothing changed.
 */
export function setSlot(slots: BrowserSlots, windowId: string, projectId: string, bounds: PageBox | null, seq: number): Map<string, BrowserSlot> | null {
  const cur = slots.get(windowId) ?? EMPTY
  const next = nextShown(cur, projectId, bounds)
  if (next.shown === cur.shown && next.wanted === cur.wanted) return null
  const out = new Map(slots)
  // Its turn starts when it begins showing the page (not each time the page's place moves a little).
  const began = !!bounds && (cur.shown !== projectId || !cur.wanted)
  out.set(windowId, { shown: next.shown, wanted: next.wanted, seq: began ? seq : cur.seq })
  return out
}

/** Where a project's page is drawn: of the windows showing it now, the one that asked last. Null: none shows it. */
export function placeFor(slots: BrowserSlots, projectId: string): { windowId: string; wanted: PageBox } | null {
  let best: { windowId: string; wanted: PageBox; seq: number } | null = null
  for (const [windowId, s] of slots) {
    if (s.shown !== projectId || !s.wanted) continue
    if (!best || s.seq > best.seq) best = { windowId, wanted: s.wanted, seq: s.seq }
  }
  return best && { windowId: best.windowId, wanted: best.wanted }
}

/** Is this project's Browser tab the one some window shows (its tab's page loads when shown)? */
export function shownAnywhere(slots: BrowserSlots, projectId: string): boolean {
  for (const s of slots.values()) if (s.shown === projectId) return true
  return false
}

/** Some window has a Browser page on screen. */
export function anyOnScreen(slots: BrowserSlots): boolean {
  for (const s of slots.values()) if (s.shown && s.wanted) return true
  return false
}

/** A window closed (or reloads): it shows nothing any more; its pages go back to waiting in the main window. */
export function withoutWindow(slots: BrowserSlots, windowId: string): Map<string, BrowserSlot> {
  const out = new Map(slots)
  out.delete(windowId)
  return out
}

/** A project went away: no window shows its page any more. */
export function withoutProject(slots: BrowserSlots, projectId: string): Map<string, BrowserSlot> {
  const out = new Map<string, BrowserSlot>()
  for (const [windowId, s] of slots) out.set(windowId, s.shown === projectId ? { ...s, shown: null, wanted: null } : s)
  return out
}

/**
 * The browser host (one borderless window kept over Evani.App's, browser.ts hostBackend) draws one page at a
 * time: of the windows with a page on screen, the one that began showing it last; else (none on screen) the
 * last one to show a Browser tab, with its page hidden. Null: no window shows one.
 */
export function primarySlot(slots: BrowserSlots): { windowId: string; projectId: string; wanted: PageBox | null } | null {
  let best: { windowId: string; projectId: string; wanted: PageBox | null; seq: number } | null = null
  const rank = (s: { wanted: PageBox | null; seq: number }) => (s.wanted ? 1 : 0)
  for (const [windowId, s] of slots) {
    if (!s.shown) continue
    if (!best || rank(s) > rank(best) || (rank(s) === rank(best) && s.seq > best.seq)) best = { windowId, projectId: s.shown, wanted: s.wanted, seq: s.seq }
  }
  return best && { windowId: best.windowId, projectId: best.projectId, wanted: best.wanted }
}
