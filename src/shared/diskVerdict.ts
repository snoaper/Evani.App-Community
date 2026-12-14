// Disk clean-up's firm verdicts, in words (pure: no fs, no Electron).
//
// The owner's brief "Job artefact lifecycle and clean-up verdicts" (13 Nov 2026; his words are in SAFE-30): every
// listed item reads one of the three verdicts below, with no "review" in between:
//
//   Safe to delete            Evani.App made it, its kind's rule has run out and nothing holds it.
//   Keep                      Evani.App made it and something holds it. The hold says what, and when it ends: on a
//                             date ("until 12 Dec") or when something happens ("until its job is finished").
//   Not Evani's, left alone   nothing proves Evani.App made it. Listed with its size, never removable here.
//
// The verdict itself is given by every check (src/main/diskFirmCore.ts firmUp), from the rule of the item's kind
// (shared/diskCategories.ts CATEGORY_LIFE; docs/artefact-lifecycle.md). This file holds the words, how a keep is
// shown, and what the sweep may remove by itself once the owner has switched it on (SAFE-30).

import { provenOrigin, reclaimable, firmOf, type DiskItem } from './diskRetention'
import { CATEGORY_LIFE, type Firm, type Hold } from './diskCategories'

export { firmOf }

const DAY_MS = 86_400_000

// How long something is held when the job that made it can no longer be found (its thread left the list of threads
// before it was settled, the record names a job nothing knows, or it is from before Evani.App's memory of the
// project's jobs): this long after its own last change. One place: set it to Infinity to hold such things for good.
export const HOLD_DAYS = 30
// Shorter holds for what can be made again (Fable's aggressive plan, the owner's yes of 20 Nov 2026: "be more
// aggressive"; SAFE-26). Something rebuildable whose job can't be placed: 7 days (temp files, test copies, build
// output, a tool's cache). A Cargo build folder (its standard tag, nothing but Cargo's own entries): 2 days. A working
// copy whose work is all in the main version and nothing in it unsaved (its branch stays, its notes are kept in the
// main folder first): a day. Job notes, pictures, results and anything outside Evani.App's own folders keep HOLD_DAYS.
export const REBUILD_HOLD_DAYS = 7
export const CARGO_HOLD_DAYS = 2
export const COPY_HOLD_DAYS = 1
const REBUILDABLE: ReadonlySet<string> = new Set(['scratch', 'test-scratch', 'dev-work', 'build-cache', 'build', 'cache'])
export function untracedHoldDays(i: Pick<DiskItem, 'cls' | 'category' | 'rebuild' | 'external' | 'byGuard' | 'listOnly'>): number {
  if (i.external || i.byGuard || i.listOnly) return HOLD_DAYS
  if (i.rebuild === 'cargo') return CARGO_HOLD_DAYS
  if (i.cls === 'copy') return COPY_HOLD_DAYS
  if (i.cls === 'external' || !i.category) return HOLD_DAYS
  return REBUILDABLE.has(i.category) ? REBUILD_HOLD_DAYS : HOLD_DAYS
}
// A finished job's throwaway files go once nothing has touched them for this long (something the job started may
// still be writing: a build, a render, a test run).
export const JOB_END_QUIET_MS = 3_600_000

export const FIRM_LABEL: Record<Firm, string> = { safe: 'Safe to delete', review: 'Needs your OK', keep: 'Keep', 'not-ours': 'Not Evani’s, left alone' }
export const FIRM_HINT: Record<Firm, string> = {
  safe: 'Evani.App made it, its rule has run out and nothing needs it any more.',
  review: 'Evani.App made it, but it can’t prove which job made it or that the job is finished: it goes only when you tick it.',
  keep: 'Evani.App made it and something still needs it: each one says what, and when that ends.',
  'not-ours': 'Nothing proves Evani.App made it, so it is left alone: listed with its size, never removed here.'
}

// Why something is not Evani.App's to remove, in the words every row uses.
export const NOT_OURS_WHY = 'nothing on record shows Evani.App made it, and it is not in one of its own folders'
export const NOT_OURS_NAME_WHY = 'only its name or its place suggests Evani.App made it, and that is not proof'
// Why something that is Safe to delete can go, when its own check gave no better words.
export const SAFE_WHY = 'Evani.App made it and nothing needs it any more'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number): string => String(n).padStart(2, '0')

// A date in a few words: "today 14:05", "tomorrow", "12 Dec", "3 Jan 2027" (the year only when it is not this one).
export function dayText(at: number, now: number): string {
  const d = new Date(at)
  const n = new Date(now)
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / DAY_MS)
  if (days === 0) return `today ${two(d.getHours())}:${two(d.getMinutes())}`
  if (days === 1) return 'tomorrow'
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === n.getFullYear() ? '' : ` ${d.getFullYear()}`}`
}

// When a hold ends, in words that read after "until" ('': it has no end).
export function holdEndText(hold: Hold | undefined, now: number): string {
  if (!hold) return ''
  if (hold.until) return dayText(hold.until, now)
  return hold.when ?? ''
}

// ---- How a keep is shown: one function, so the owner's choice of 13 Nov 2026 is a one-line change ----
//   date-first    "Keep until 12 Dec: a job’s notes, logs or results"
//   reason-first  "Keep: a job’s notes, logs or results (until 12 Dec)"
//   short         "Keep" on the row, with the reason and the end in its tooltip
export type KeepStyle = 'date-first' | 'reason-first' | 'short'
export const KEEP_STYLE: KeepStyle = 'date-first'

const lower = (s: string): string => (s && /^[A-Z][a-z’' ]/.test(s) && !/^(Evani|Git|Claude|Monitor)\b/.test(s) ? s[0].toLowerCase() + s.slice(1) : s)
const noDot = (s: string): string => s.replace(/[.\s]+$/, '')

export function keepText(hold: Hold | undefined, now: number, style: KeepStyle = KEEP_STYLE): string {
  const why = noDot(lower(hold?.why ?? 'something still needs it'))
  const end = holdEndText(hold, now)
  if (style === 'short') return 'Keep'
  if (style === 'reason-first') return end ? `Keep: ${why} (until ${end})` : `Keep: ${why}`
  return end ? `Keep until ${end}: ${why}` : `Keep for good: ${why}`
}

// One line for a row: its verdict with the reason, and for a keep when it ends.
export function verdictText(i: DiskItem, now: number, style: KeepStyle = KEEP_STYLE): string {
  const firm = firmOf(i)
  if (firm === 'keep') return keepText(i.hold ?? { why: i.why }, now, style)
  if (firm === 'review') {
    // (After its wait it stays Needs your OK, never Safe to delete: SAFE-25. Only the sweep the owner switched on, or his
    // own tick, may take it then; until 8 Dec 2026 this line promised "it becomes Safe to delete on …".)
    const end = i.hold?.until ? ` (it goes when you tick it, or from ${dayText(i.hold.until, now)} with the clean-up by itself if it is on)` : ''
    return `${FIRM_LABEL.review}: ${noDot(lower(i.hold?.why ?? i.why ?? 'nothing says which job made it'))}${end}`
  }
  if (firm === 'not-ours') return `${FIRM_LABEL['not-ours']}: ${i.listOnly && i.why ? noDot(lower(i.why)) : i.external || i.source === 'external' ? NOT_OURS_NAME_WHY : NOT_OURS_WHY}`
  return `${FIRM_LABEL.safe}: ${noDot(lower(i.firmWhy || i.why || SAFE_WHY))}`
}

// The whole verdict for a tooltip (always with the reason and the end, whatever the style on the row).
export const verdictTitle = (i: DiskItem, now: number): string => verdictText(i, now, 'date-first')

// ---- What the sweep may remove by itself (only once the owner has said yes: DISK_NEW_REMOVAL_READY) ----
//
// Everything a check gave the firm verdict Safe to delete, that Evani.App can prove it made, in a kind whose rule
// lets it go by itself. That is more than the timer's older rule (autoRemovable: only what is on record): it also
// takes what a hold has run out on (a job's notes after their 30 days, something whose job can no longer be found
// after HOLD_DAYS) and Evani.App's own leftovers from before the record existed (the owner's decision of 13 Nov 2026
// for what is already on his PC: "Remove them automatically"). Never: what is kept, what is not Evani.App's, what
// you marked Keep, a screenshot (its own clear-out and setting), an engine, or a kind that is never removed.
export function sweepRemovable(i: DiskItem): boolean {
  if (!reclaimable(i) || i.listOnly || i.keptByYou || i.policy || !provenOrigin(i.origin)) return false // (the retention policy's ticks are the owner's alone)
  // (Needs your OK whose wait is over, `waited`: the job that made it can no longer be found, SAFE-30. Never the press.)
  if (firmOf(i) !== 'safe' && !(firmOf(i) === 'review' && i.waited)) return false
  if (i.cls === 'shot' || i.cls === 'keep' || !i.category) return false
  const life = CATEGORY_LIFE[i.category].life
  if (life === 'never' || life === 'own' || life === 'not-ours') return false
  if (i.category === 'engine') return false // an engine goes on the owner's press only
  return true
}

// ---- Counting a list by its firm verdicts (a group's line, the rules page's figures) ----

export interface FirmCount {
  count: number
  bytes: number
}
export function firmCounts(items: readonly DiskItem[]): Record<Firm, FirmCount> {
  const out: Record<Firm, FirmCount> = { safe: { count: 0, bytes: 0 }, review: { count: 0, bytes: 0 }, keep: { count: 0, bytes: 0 }, 'not-ours': { count: 0, bytes: 0 } }
  for (const i of items) {
    const f = i.keptByYou ? 'keep' : firmOf(i)
    out[f].count++
    out[f].bytes += i.bytes
  }
  return out
}
