// Threads tab sections that hold still. The tab (ThreadsPanel.tsx, on the computer and in the phone's
// Threads pane, which draws the same panel) works out where each row belongs from what it knows right
// now; a moment's state (a worker between two steps, a handover before its fresh worker starts, a review
// not checked yet) must not throw a row out of Working and back a few seconds later. So a row moves only
// once its new section has held for SECTION_SETTLE_MS; if it flips back before then, it never moves.
//
// Moves that show at once:
//   - into "Waiting on you" with an open card (a real question in your list): you need to see it;
//   - out of "Waiting on you" once its card is gone (you answered it): it no longer waits on you;
//   - moves among the finished sections (Ready for review, Verified, Committed, Resolved) and to or
//     from Archived: they follow your own marks, commits and Archive or Restore clicks, never a flicker.
//
// Pure: tests/sectionSettle.test.mjs.

import type { PromptSection } from './promptGroups'

export const SECTION_SETTLE_MS = 45_000

// Sections whose rows follow live work, where a moment's state can flicker.
const LIVE: ReadonlySet<PromptSection> = new Set<PromptSection>(['waiting', 'working', 'awaiting', 'failed'])

export interface SettleInput {
  section: PromptSection // where the row belongs now
  card?: string // the open card it waits on (with section 'waiting'), if any
}

export interface SettleState {
  shown: PromptSection // where the row is shown
  card?: string
  next?: PromptSection // a different section it has belonged in since `since`, not settled yet
  since?: number
}

export function settleSection(prev: SettleState | undefined, now: SettleInput, at: number, settleMs = SECTION_SETTLE_MS): SettleState {
  const card = now.section === 'waiting' ? now.card : undefined
  const move = (): SettleState => ({ shown: now.section, ...(card ? { card } : {}) })
  if (!prev || now.section === prev.shown) return move()
  if (now.section === 'waiting' && card) return move()
  if (prev.shown === 'waiting' && !card) return move()
  if (now.section === 'archived' || prev.shown === 'archived' || (!LIVE.has(now.section) && !LIVE.has(prev.shown))) return move()
  if (prev.next !== now.section || prev.since === undefined) return { shown: prev.shown, ...(prev.card ? { card: prev.card } : {}), next: now.section, since: at }
  return at - prev.since >= settleMs ? move() : prev
}

// Every row of the tab at once, keeping what was shown in `memory` (by row id; rows that are gone are
// forgotten). Returns where each row is shown now.
export function settleSections(memory: Map<string, SettleState>, rows: ReadonlyMap<string, SettleInput>, at: number, settleMs = SECTION_SETTLE_MS): Map<string, PromptSection> {
  for (const id of [...memory.keys()]) if (!rows.has(id)) memory.delete(id)
  const shown = new Map<string, PromptSection>()
  for (const [id, row] of rows) {
    const next = settleSection(memory.get(id), row, at, settleMs)
    memory.set(id, next)
    shown.set(id, next.shown)
  }
  return shown
}
