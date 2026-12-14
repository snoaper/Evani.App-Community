// How the chat's header bar fits its width (ChatPanel.tsx measures, ChatSearch.tsx and
// look.css draw it). The header holds the title (project name and "Orchestrator"), the
// search box, then the pills and icon buttons. As it narrows, things give way in this order:
//
//   1. the title shortens with "…" (down to TITLE_MIN, or its own width if that's less)
//   2. 'icon':  the search box becomes a search icon button (it opens a full-width box)
//   3. 'tight': the Models and Transcript words shorten with "…"
//   4. 'wrap':  the title takes its own row and the buttons go on the row below
//
// The status pill and the icon buttons never shrink. Decided from the header's own measured
// space (not the window's), with hysteresis so a width on the edge doesn't flicker.
//
// No feedback: every number the decision uses must be the same whichever fit is showing.
// The shortened words' floor is SHRINK_MIN here, handed to the CSS as --shrink-min (never read
// back from the page, where the fit itself sets it: that made 'tight' and 'wrap' each pick the
// other, every frame, between about 590 and 650 px).
// Electron-free: tests/chatHeaderFit.test.mjs.

export type HeaderFit = 'full' | 'icon' | 'tight' | 'wrap'

// The search box is never narrower than this; below it, it's an icon.
export const SEARCH_MIN = 160
// The search icon button's width (look.css .chat-search-toggle).
export const SEARCH_ICON = 28
// The title keeps at least this much (a few letters of the name and "…").
export const TITLE_MIN = 96
// The Models and Transcript words never shorten below this (look.css .fit-tight, via --shrink-min).
export const SHRINK_MIN = 36
// Extra room needed before going back up a step, so an edge width doesn't flicker: the bar
// goes back to a roomier fit only once it has this much more than where it gave way.
export const HYSTERESIS = 24

export interface HeaderMeasure {
  // The header's inner width (without its padding), in CSS px.
  width: number
  // The space between items (the flex gap), in CSS px.
  gap: number
  // How many items share the row, the title and search included.
  count: number
  // The title's own full width (its name and "Orchestrator" unshortened).
  title: number
  // Every other item's full width, added up (pills, labels, status, icon buttons).
  others: number
  // How much the Models and Transcript words can give by shortening (shrinkRoom of each).
  shrinkable: number
  // What it was last time (for hysteresis); none at first.
  prev?: HeaderFit
}

const ORDER: HeaderFit[] = ['full', 'icon', 'tight', 'wrap']

export function chatHeaderFit(m: HeaderMeasure): HeaderFit {
  const room = m.width - m.others - Math.max(0, m.count - 1) * m.gap
  const titleMin = Math.min(TITLE_MIN, Math.max(0, m.title))
  const prevAt = m.prev ? ORDER.indexOf(m.prev) : -1
  // Going back up to a roomier step needs a little more than just enough.
  const needs = (step: HeaderFit, px: number) => px + (prevAt > ORDER.indexOf(step) ? HYSTERESIS : 0)
  if (room >= needs('full', titleMin + SEARCH_MIN)) return 'full'
  if (room >= needs('icon', titleMin + SEARCH_ICON)) return 'icon'
  if (room + Math.max(0, m.shrinkable) >= needs('tight', titleMin + SEARCH_ICON)) return 'tight'
  return 'wrap'
}

// The title's smallest width for this header (never wider than the title itself).
export function titleMinWidth(title: number): number {
  return Math.min(TITLE_MIN, Math.max(0, Math.ceil(title)))
}

// How much one shortening item (natural width `natural`) can give: down to SHRINK_MIN, a fixed
// number, so the answer doesn't depend on which fit is showing.
export function shrinkRoom(natural: number): number {
  return Math.max(0, natural - SHRINK_MIN)
}
