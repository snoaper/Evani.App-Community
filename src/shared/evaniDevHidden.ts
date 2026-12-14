// The Evani.dev tab's game while its tab isn't on screen.
//
// The game page keeps running when you switch to another tab, so agents' live
// commands still get answers: its view is created with backgroundThrottling off,
// which the Rust app keeps alive (rust-shell bridge/shim/views.cjs, wv2.rs
// "parked": drawn under Evani.App's own page, never shown as hidden to the
// engine). It's silent then (shared/hiddenAudio.ts: heard only while shown).
//
// Windows can still pause the page (Evani.App's window minimised, hidden or
// covered by another app): the page's own visibility says so (browserGuest.ts
// sends 'pageVisibility'). Then commands from Evani.App get "paused (...)" at
// once instead of waiting for a timeout, and the tab status tool says so too.
//
// The page is told whether its tab is showing (hostScript): window.__evaniHost
// and an 'evani-host' event, so the engine can lower its frame rate while hidden
// and its live server can answer "paused" itself.

import { audible, type AudioWindow } from './hiddenAudio'

// ---- One page, every project's tab ----
//
// There is one game page, and every project has its own Evani.dev tab (each project's panel
// mounts its own; switching projects swaps them). The main process keeps who placed it last
// (shown, with its box `wanted`, null once that tab hid), the tab open now (tabOpen, also when
// opened in the background) and the last one opened. Each panel only takes updates tagged with
// its own project, so an update must reach the project whose tab is actually there: tagging
// them all with `shown` (a tab that has since gone to Threads) left another project's tab
// stuck on "Checking…" and never placing the page, a blank sandbox (fixed 2026-10-15).

export interface TabProjects {
  shown: string | null // the project whose tab placed the page last
  wanted: boolean // ... and it still wants it placed (its tab is on screen)
  tabOpen: string | null // the project whose tab is open now (on screen or in the background)
  opened: string | null // the project whose tab opened last
}

// The project the tab's state is about now: the one showing the page, else the open tab, else the last opened.
export function devProject(o: TabProjects): string | null {
  return (o.wanted ? o.shown : null) ?? o.tabOpen ?? o.opened ?? o.shown ?? null
}

// Every project whose panel may be on screen or about to be: each gets the update tagged with its own id.
export function viewTargets(o: TabProjects): string[] {
  const out: string[] = []
  for (const id of [devProject(o), o.tabOpen, o.opened, o.shown]) if (id && !out.includes(id)) out.push(id)
  return out
}

// Where the page is now, and what follows from it: placed in its tab's box (heard, told shown),
// else parked (keepAlive: running off the window, silent, told hidden) or plainly hidden.
export interface PagePlace {
  placed: boolean
  parked: boolean
  heard: boolean
}

export function placePage(o: { shown: string | null; wanted: boolean; up: boolean; hasPage: boolean; keepAlive: boolean; window?: AudioWindow | null; headless?: boolean }): PagePlace {
  const placed = !!o.shown && o.wanted && o.up && o.hasPage
  return { placed, parked: !placed && o.keepAlive, heard: audible({ shown: placed, window: o.window, headless: o.headless }) }
}

export type PauseWhy ='tab hidden' | 'window minimised' | 'window hidden' | 'window covered'

// The window the game is drawn in, as far as pausing cares (Electron's BrowserWindow or the shell's).
export interface PauseWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
}

// Is the game page paused now, and why (null: it runs and answers)?
//   shown:      its tab is on screen and the page is placed
//   keepAlive:  the page keeps running while its tab is hidden (backgroundThrottling off)
//   pageHidden: what the page itself last said (null: not heard yet)
export function gamePause(o: { shown: boolean; keepAlive: boolean; pageHidden: boolean | null; window?: PauseWindow | null; headless?: boolean }): PauseWhy | null {
  const hiddenTab = !o.shown && !o.keepAlive
  if (!o.pageHidden && !hiddenTab) return null
  // Only the page's own word says Windows paused it; the window's state says why.
  if (o.pageHidden && !o.headless) {
    const w = o.window
    try {
      if (!w || w.isDestroyed() || !w.isVisible()) return 'window hidden'
      if (w.isMinimized()) return 'window minimised'
    } catch {
      return 'window hidden'
    }
  }
  return hiddenTab ? 'tab hidden' : 'window covered'
}

export const pausedText = (why: PauseWhy): string => `paused (${why})`

const WAKE: Record<PauseWhy, string> = {
  'tab hidden': 'It carries on when the Evani.dev tab is opened.',
  'window minimised': 'It carries on when Evani.App’s window is restored.',
  'window hidden': 'It carries on when Evani.App’s window is shown again.',
  'window covered': 'It carries on when Evani.App’s window is uncovered.'
}

// What a live command gets while the game is paused (instead of waiting for a timeout).
export function pausedMessage(why: PauseWhy): string {
  return `The game is ${pausedText(why)}, so it can’t answer live commands right now. ${WAKE[why]}`
}

// What the page is told (window.__evaniHost, the 'evani-host' event's detail).
export interface HostState {
  v: 1
  shown: boolean // its tab is on screen
  paused: string | null // "paused (...)" or null
}

export function hostState(shown: boolean, why: PauseWhy | null): HostState {
  return { v: 1, shown, paused: why ? pausedText(why) : null }
}

// The script that tells the page (run in its main world; it only sets a value and fires an event).
export function hostScript(s: HostState): string {
  const detail = JSON.stringify({ v: 1, shown: !!s.shown, paused: typeof s.paused === 'string' ? s.paused.slice(0, 60) : null })
  return `(()=>{try{const d=${detail};window.__evaniHost=d;window.dispatchEvent(new CustomEvent('evani-host',{detail:d}))}catch{}})()`
}
