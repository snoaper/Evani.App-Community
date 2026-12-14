// Disk clean-up's project list (no Electron): one row per scanned project, each with its space split into the four
// groups the owner asked for (3 Dec 2026: "what part is deleteable, what part we keep, what part is like a must keep"):
//
//   Remove           the check decided it goes: Clean up now removes it   (the check's group "disposable")
//   Keep for now     Evani.App made it and something holds it until a date or an event  (part of "needed")
//   Keep for good    Evani.App made it and nothing ever ends the hold                    (the rest of "needed")
//   Not made by Evani.App (kept)   nothing shows Evani.App made it, so it is never removed  ("unknown")
//
// Since the two verdicts (9 Dec 2026) nothing waits for the owner's OK: a check saved before them may still carry a
// "review" total, which is counted with Keep for now (it stays until the next check decides it) and never shown alone.
//
// It only adds up what the check already found (a project's row carries the three group totals: DiskProjectRow.groups).
// Keep for now + Keep for good is exactly the check's Keep, so the project rows always add up to the cards at the top
// (allGroups). It decides nothing about what may go, and it changes no rule.

import { groupOfItem, groupTotals, type GroupTotal } from './diskCategories'
import type { DiskProjectRow } from './diskAll'
import type { DiskItem } from './diskRetention'

export type ProjectGroupId = 'safe' | 'review' | 'keep-now' | 'keep-good' | 'not-ours'

// `token`: the app's own colour token each group is drawn in (disk.css; the design system's, no new colours). A group is
// always written out as well as coloured (the legend, the figures on each row, each segment's tooltip).
// ('review' is not in this list: it is always empty, see build.)
export const PROJECT_GROUPS: readonly { id: ProjectGroupId; label: string; hint: string; token: string }[] = [
  { id: 'safe', label: 'Remove', hint: 'Evani.App made these and the check decided they go: Clean up now removes them, with no questions.', token: '--green' },
  { id: 'keep-now', label: 'Keep for now', hint: 'Evani.App made these and something still needs them until a date or until something happens.', token: '--amber' },
  { id: 'keep-good', label: 'Keep for good', hint: 'Evani.App made these and nothing ends the keep: they stay.', token: '--send-blue' },
  { id: 'not-ours', label: 'Not made by Evani.App (kept)', hint: 'Nothing shows Evani.App made these, so they are never removed: listed with their size only.', token: '--muted' }
]

const zero = (): GroupTotal => ({ bytes: 0, count: 0 })
export const emptyParts = (): Record<ProjectGroupId, GroupTotal> => ({ safe: zero(), review: zero(), 'keep-now': zero(), 'keep-good': zero(), 'not-ours': zero() })

// The part of Keep nothing ends: items the check keeps with no date and no event ("Keep for good", diskVerdict.ts
// keepText). What is only listed is in no group (the same rule as the cards: diskScanCore.ts groupsOf).
export function keepGoodOf(items: readonly Pick<DiskItem, 'bytes' | 'listOnly' | 'hold' | 'firm' | 'verdict'>[]): GroupTotal {
  const out = zero()
  for (const i of items) {
    if (i.listOnly || groupOfItem(i) !== 'needed' || i.hold?.until || i.hold?.when) continue
    out.bytes += i.bytes
    out.count++
  }
  return out
}

export interface ProjectBreakdown {
  projectId: string
  name: string
  hint?: string // under its name's tooltip: its whole footprint (diskAll.ts projectGroupHint); added by the panel
  bytes: number // the project's whole space (its folder, its side folders and its worktrees)
  listed: number // the part of it the four groups hold (the items the check lists)
  parts: Record<ProjectGroupId, GroupTotal>
  // Whether Keep is told apart as for now and for good. A check from before this was kept says only Keep: the whole of
  // it is then shown as Keep for now, but written as plain "Keep" (split false), until the next check or the list says.
  split: boolean
  sorted: boolean // the check sorted this project's items into groups (a project it could not read has none)
  // Its figures are the last check's and it has no list now (Evani.App restarted since, or a delete used it up): its row
  // says "at the last check", never a plain green Safe to delete nothing in the list can act on. Added by the panel.
  noList?: boolean
}

function build(projectId: string, name: string, bytes: number, groups: Partial<Record<'disposable' | 'review' | 'needed' | 'unknown', GroupTotal>> | undefined, good: GroupTotal | undefined): ProjectBreakdown {
  const parts = emptyParts()
  if (groups) {
    const needed = groups.needed ?? zero()
    const g = good ? { bytes: Math.min(good.bytes, needed.bytes), count: Math.min(good.count, needed.count) } : zero()
    parts.safe = { ...(groups.disposable ?? zero()) }
    // (An older check's "review": kept until the next check decides it, so counted with Keep for now.)
    const review = groups.review ?? zero()
    parts['keep-good'] = g
    parts['keep-now'] = { bytes: needed.bytes - g.bytes + review.bytes, count: needed.count - g.count + review.count }
    parts['not-ours'] = { ...(groups.unknown ?? zero()) }
  }
  const listed = Object.values(parts).reduce((n, p) => n + p.bytes, 0)
  return { projectId, name, bytes, listed, parts, split: !!groups && !!good, sorted: !!groups }
}

// One row of the last check: its group totals, and its Keep split from the row itself (`keepGood`, set by every check
// since this list) or else from the project's own list when it is held and is the one this row came from.
export function breakdownOfRow(row: Pick<DiskProjectRow, 'projectId' | 'name' | 'bytes' | 'groups' | 'keepGood'>, items?: readonly DiskItem[]): ProjectBreakdown {
  return build(row.projectId, row.name, row.bytes, row.groups, row.keepGood ?? (items ? keepGoodOf(items) : undefined))
}

// A project known only by its items (a check still running: its list arrives as soon as that project is sorted).
export function breakdownOfItems(projectId: string, name: string, items: readonly DiskItem[]): ProjectBreakdown {
  return build(projectId, name, items.reduce((n, i) => n + i.bytes, 0), groupTotals(items.filter((i) => !i.listOnly)), keepGoodOf(items))
}

// Most space that can be freed first, then the biggest, then by name (the owner's default order).
export const byFreeable = (a: ProjectBreakdown, b: ProjectBreakdown): number => b.parts.safe.bytes - a.parts.safe.bytes || b.bytes - a.bytes || a.name.localeCompare(b.name)

// The projects of a finished check, one each: not the ones whose folder is gone, nor a second name for a folder counted
// under another (the cards do not count those either). `itemsFor`: a project's own list when it is held for this check.
export function projectBreakdowns(rows: readonly DiskProjectRow[], itemsFor?: (row: DiskProjectRow) => readonly DiskItem[] | undefined): ProjectBreakdown[] {
  return rows
    .filter((r) => !r.missing && !r.sameAs)
    .map((r) => breakdownOfRow(r, itemsFor?.(r)))
    .sort(byFreeable)
}

export interface BreakdownTotals {
  parts: Record<ProjectGroupId, GroupTotal>
  keep: GroupTotal // Keep for now + Keep for good: the cards' Keep
  bytes: number
}

// Every project's groups added up: what the legend shows, and what must equal the cards' figures.
export function breakdownTotals(list: readonly ProjectBreakdown[]): BreakdownTotals {
  const parts = emptyParts()
  let bytes = 0
  for (const b of list) {
    bytes += b.bytes
    for (const g of PROJECT_GROUPS) {
      parts[g.id].bytes += b.parts[g.id].bytes
      parts[g.id].count += b.parts[g.id].count
    }
  }
  return { parts, keep: { bytes: parts['keep-now'].bytes + parts['keep-good'].bytes, count: parts['keep-now'].count + parts['keep-good'].count }, bytes }
}

// The segments of a project's bar: each group's share of what the groups hold (0..1, summing to 1; none when nothing is
// listed), and how long the bar is against the biggest project's (0..1), so a small project reads small.
export function barSegments(b: ProjectBreakdown, biggest: number): { width: number; segments: { id: ProjectGroupId; share: number }[] } {
  if (b.listed <= 0) return { width: 0, segments: [] }
  const segments = PROJECT_GROUPS.filter((g) => b.parts[g.id].bytes > 0).map((g) => ({ id: g.id, share: b.parts[g.id].bytes / b.listed }))
  return { width: biggest > 0 ? Math.min(1, b.listed / biggest) : 1, segments }
}

// The Keep for now figure's label: plain "Keep" while Keep is not told apart (an older check).
export const keepNowLabel = (b: Pick<ProjectBreakdown, 'split'>): string => (b.split ? 'Keep for now' : 'Keep')
