// The split between the chat side (the orchestrator) and the project side (Threads and the other
// tabs): the ratio you drag to, the expand-one-side state, the starting split on a narrow window,
// and the limits. Kept here (no Electron, no DOM) so tests can check it.
//
// The ratio is the project side's share of the WINDOW's width (not pixels), so the same split
// carries to a bigger or smaller window. One app-wide setting, in the window's saved UI state.

import { CHAT_MIN, PROJECT_MIN_DRAG, PROJECT_MIN_SHOWN, SPLITTER_WIDTH, shownProjectWidth as legacyShownWidth } from './panelWidth.ts'

/** Which side is made big: the chat side, the project side, or neither. */
export type SplitExpanded = 'chat' | 'project' | null

export interface SplitLayout {
  /** The project side's share of the window's width, 0..1; null until you drag. */
  ratio: number | null
  expanded: SplitExpanded
}

export const SPLIT_KEY = 'splitLayout'
/** A window this wide or narrower (a 13-inch laptop) starts with a 55 / 45 split, chat / project. */
export const NARROW_WINDOW = 1440
export const NARROW_PROJECT_SHARE = 0.45
/** The project side's usual width on a bigger window, until you drag. */
export const WIDE_PROJECT_DEFAULT = 600
/** The chat side at a comfortable reading width: its 760 px text column (look.css --column) with its
 *  margins. On a big screen (27-inch, 34-inch ultrawide) the project side takes the room past this,
 *  up to half of the room, instead of the chat growing empty bands either side of its text. */
export const CHAT_COMFORT = 1080
export const WIDE_PROJECT_SHARE = 0.5
/** Arrow keys on the bar move it this far (Shift: the large step). */
export const KEY_STEP = 24
export const KEY_STEP_LARGE = 96

export const NO_SPLIT: SplitLayout = { ratio: null, expanded: null }

/** What is saved, read back: anything unexpected becomes "nothing saved". */
export function parseSplit(raw: string | null | undefined): SplitLayout {
  if (!raw) return NO_SPLIT
  try {
    const v = JSON.parse(raw) as { ratio?: unknown; expanded?: unknown }
    const ratio = typeof v.ratio === 'number' && Number.isFinite(v.ratio) && v.ratio > 0 && v.ratio < 1 ? v.ratio : null
    const expanded = v.expanded === 'chat' || v.expanded === 'project' ? v.expanded : null
    return { ratio, expanded }
  } catch {
    return NO_SPLIT
  }
}

export function serializeSplit(split: SplitLayout): string {
  return JSON.stringify({ ratio: split.ratio === null ? null : Math.round(split.ratio * 10000) / 10000, expanded: split.expanded })
}

/** The width both sides share: the window minus the left sidebar and the two bars. */
export function splitRoom(sidebarWidth: number, windowWidth: number): number {
  return windowWidth - sidebarWidth - SPLITTER_WIDTH * 2
}

/** The narrowest and widest the project side can be (the chat side keeps its 420 px). In a very small
 *  window the two meet and the project side keeps what the chat leaves. */
export function projectLimits(sidebarWidth: number, windowWidth: number): { min: number; max: number } {
  const max = Math.max(PROJECT_MIN_SHOWN, splitRoom(sidebarWidth, windowWidth) - CHAT_MIN)
  return { min: Math.min(PROJECT_MIN_DRAG, max), max }
}

const within = (n: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(n, hi)))

/** The project side's width as drawn. `legacyPx` is a width saved before the ratio existed (it counts
 *  as yours); with neither, a narrow window starts 55 / 45, a 24-inch one keeps its usual 600 and a
 *  bigger one gives the project side the room the chat doesn't need (CHAT_COMFORT). */
export function shownProjectWidth(split: SplitLayout, sidebarWidth: number, windowWidth: number, legacyPx: number | null = null): number {
  const { min, max } = projectLimits(sidebarWidth, windowWidth)
  if (split.expanded === 'project') return max
  if (split.expanded === 'chat') return min
  if (split.ratio !== null) return within(split.ratio * windowWidth, min, max)
  if (legacyPx !== null && legacyPx > 0) return legacyShownWidth(legacyPx, sidebarWidth, windowWidth)
  if (windowWidth <= NARROW_WINDOW) return within(splitRoom(sidebarWidth, windowWidth) * NARROW_PROJECT_SHARE, min, max)
  const room = splitRoom(sidebarWidth, windowWidth)
  const wide = Math.max(WIDE_PROJECT_DEFAULT, Math.min(room - CHAT_COMFORT, room * WIDE_PROJECT_SHARE))
  return legacyShownWidth(Math.round(wide), sidebarWidth, windowWidth)
}

/** The project side's width while dragging the bar (or pressing an arrow key). */
export function dragWidth(width: number, sidebarWidth: number, windowWidth: number): number {
  const { min, max } = projectLimits(sidebarWidth, windowWidth)
  return within(width, min, max)
}

/** A width you chose, as the split to save. */
export function splitFromWidth(width: number, sidebarWidth: number, windowWidth: number): SplitLayout {
  return { ratio: windowWidth > 0 ? dragWidth(width, sidebarWidth, windowWidth) / windowWidth : null, expanded: null }
}

/** The expand button of one side: makes it big, or (already big) gives the old split back. The ratio
 *  is kept while a side is big, so closing it returns to where the bar was. */
export function toggleExpanded(split: SplitLayout, side: 'chat' | 'project'): SplitLayout {
  return { ...split, expanded: split.expanded === side ? null : side }
}

/** Where the bar sits after an arrow key: ArrowLeft makes the project side wider. */
export function nudgedWidth(shown: number, key: string, large: boolean, sidebarWidth: number, windowWidth: number): number | null {
  const step = large ? KEY_STEP_LARGE : KEY_STEP
  const { min, max } = projectLimits(sidebarWidth, windowWidth)
  if (key === 'ArrowLeft') return dragWidth(shown + step, sidebarWidth, windowWidth)
  if (key === 'ArrowRight') return dragWidth(shown - step, sidebarWidth, windowWidth)
  if (key === 'Home') return max
  if (key === 'End') return min
  return null
}
