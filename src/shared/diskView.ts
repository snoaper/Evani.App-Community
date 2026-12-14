// How the Disk clean-up list is shown (no Electron): the filter tabs, the search, "Group by" and the grouped list. It
// only sorts and counts what a check already found. It decides nothing about what may go: every check ends each item
// Keep or Remove (shared/diskDecide.ts, 9 Dec 2026), and "Clean up now" removes what is marked Remove with no questions.
// The list is for looking only: no tick boxes, no Delete buttons, no confirm. (tickable, selectionOf, sizeSummary and
// safeToDelete still count what is Remove, for the press and its tests.)

import { bytesText, classInfo, firmOf, needsOk, removableNow, type DiskItem, type RetentionClass } from './diskRetention'
import { VERDICTS, groupOfItem, type DiskVerdict, type Firm } from './diskCategories'
import { FIRM_HINT, firmCounts, verdictText } from './diskVerdict'
import { driveOf } from './diskVersions'

export type DiskView = 'projects' | 'suggested' | 'type' | 'location' | 'large' | 'oldest'
export type DiskGroupBy = 'type' | 'location' | 'advice' | 'project'
// The firm verdict, as the list shows it (the owner, 13 Nov 2026: "It either breaks or it doesn't break"; there is no
// "review"). safe: Evani.App made it and nothing needs it any more; keep: it stays, with what keeps it and when that
// ends; not-ours: nothing proves Evani.App made it, so it is left alone.
export type Advice = Firm

// The list opens on Projects (the owner, 7 Dec 2026: first the projects, then "by type", then "by size"). `large` keeps
// its id and its list (items of 50 MB or more, biggest first); only its name changed.
export const VIEWS: readonly { id: DiskView; label: string; hint: string }[] = [
  { id: 'projects', label: 'Projects', hint: 'One row for each project: how much of it is marked Remove, how much stays and why, and how much Evani.App did not make.' },
  { id: 'suggested', label: 'Remove', hint: 'Everything marked Remove: Clean up now removes it, with no questions.' },
  { id: 'type', label: 'By type', hint: 'Everything the check found, grouped by what it is.' },
  { id: 'location', label: 'By location', hint: 'Everything the check found, grouped by where it is.' },
  { id: 'large', label: 'By size', hint: 'The biggest items first, across every project (items of 50 MB or more).' },
  { id: 'oldest', label: 'Oldest first', hint: 'Everything the check found, the oldest first.' }
]

export const GROUP_BYS: readonly { id: DiskGroupBy; label: string }[] = [
  { id: 'type', label: 'Type' },
  { id: 'location', label: 'Location' },
  { id: 'advice', label: 'Recommendation' }
]

export const LARGE_BYTES = 50 * 1024 ** 2

// The two verdicts' words on the screen (the owner, 9 Dec 2026). 'review' only comes from a check saved before them:
// it stays until the next check decides it, so it reads as Keep for now, never as something that waits for the owner.
export const ADVICE_LABEL: Record<Advice, string> = { safe: 'Remove', review: 'Keep for now', keep: 'Keep', 'not-ours': 'Not made by Evani.App (kept)' }

// Whether an item may be ticked: only what is Safe to delete (never what is kept, what is not Evani.App's or what is
// only listed), and never one you marked Keep.
// "Needs your OK" can be ticked too: only by the owner himself, never for him (preTicked, "Delete all safe" and the
// press leave it out).
export const tickable = (i: DiskItem): boolean => (removableNow(i) || needsOk(i)) && !i.keptByYou

// ---- The three group cards (can go, still needed, unknown origin) open their items in the list ----

// Whether an item is counted in a group card: the same rule as the card's own figures (diskScanCore.ts groupsOf:
// what is only listed is in no group; no verdict reads as unknown origin), so the list and the card always agree.
export const inGroup = (i: DiskItem, v: DiskVerdict): boolean => !i.listOnly && groupOfItem(i) === v

// The items with what you kept marked (DiskRecord.kept): a kept item keeps its place, without a tick box.
export function withKept(items: readonly DiskItem[], kept: readonly string[] | undefined): DiskItem[] {
  if (!kept?.length) return items as DiskItem[]
  const ids = new Set(kept)
  return items.map((i) => (ids.has(i.id) ? { ...i, keptByYou: true } : i))
}

// Why an item is in its group, in plain words, shown on its row while a group card is open: its group's own line, and
// for something made outside the project the rule there.
export function groupReason(i: DiskItem): string {
  const v = groupOfItem(i)
  const outside = v === 'unknown' && i.external ? ' Evani.App removes something here only when it is in one of its own folders or its record proves it made it.' : ''
  return `${VERDICTS.find((x) => x.id === v)!.hint}${outside}`
}

export function adviceOf(i: DiskItem): Advice {
  if (i.keptByYou) return 'keep' // (everything you marked Keep)
  const firm = firmOf(i)
  // (Safe to delete only while it can really go: a list from before firm verdicts, or one a delete has used up.)
  return firm === 'safe' && !removableNow(i) ? 'keep' : firm
}

// One line for a row: its verdict with the reason, and for a keep when it ends ("Keep until 12 Dec: a job’s notes").
export const adviceText = (i: DiskItem, now: number): string => (i.keptByYou ? 'Keep: you marked it to keep' : verdictText(i, now))

const dayText = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
// The same line in the two verdicts' words, as the screen shows it: the check's own decision when it has one ("Remove:
// old screenshots and recordings", "Keep until 12 Dec: its job keeps it until a set date"), else the older verdict
// reworded ("Safe to delete" reads Remove, "Not Evani’s" reads Not made by Evani.App, "Needs your OK" reads Keep for now).
export function verdictWords(i: DiskItem, now: number): string {
  if (i.keptByYou) return 'Keep: you marked it Keep'
  const d = i.decision
  if (d) return `${d.verdict === 'delete' ? 'Remove' : `Keep${d.until && d.until > now ? ` until ${dayText(d.until)}` : ''}`}: ${d.reason.charAt(0).toLowerCase()}${d.reason.slice(1).replace(/[.\s]+$/, '')}`
  if (firmOf(i) === 'review') return 'Keep for now: the next check decides it'
  return adviceText(i, now)
    .replace(/^Safe to delete/, 'Remove')
    .replace(/^Not Evani’s, left alone/, 'Not made by Evani.App (kept)')
}

// A group reads Safe to delete when anything in it can go (its line says how much of it), Keep when Evani.App made
// what is in it and all of it stays, and Not Evani's when nothing in it is Evani.App's.
export function groupAdvice(items: readonly DiskItem[]): Advice {
  if (items.some((i) => tickable(i) && adviceOf(i) === 'safe')) return 'safe'
  if (items.some((i) => adviceOf(i) === 'review')) return 'review'
  return items.some((i) => adviceOf(i) === 'keep') ? 'keep' : 'not-ours'
}

// A group's verdicts in one line, for its badge's tooltip: "12 safe to delete (1.2 GB) · 30 kept · 4 not Evani’s".
export function groupAdviceText(items: readonly DiskItem[]): string {
  const c = firmCounts(items.map((i) => (adviceOf(i) === firmOf(i) ? i : { ...i, firm: adviceOf(i) })))
  const parts: string[] = []
  if (c.safe.count) parts.push(`${c.safe.count.toLocaleString('en-GB')} to remove (${bytesText(c.safe.bytes)})`)
  if (c.review.count + c.keep.count) parts.push(`${(c.review.count + c.keep.count).toLocaleString('en-GB')} kept`)
  if (c['not-ours'].count) parts.push(`${c['not-ours'].count.toLocaleString('en-GB')} not made by Evani.App, kept`)
  return parts.join(' · ')
}

export interface ViewGroup {
  id: string
  label: string
  hint: string
  items: DiskItem[]
  bytes: number
  count: number
  oldest: number // the oldest `newest` among its items (ms), 0 when none is dated
  advice: Advice
  adviceNote: string // its verdicts in one line: "12 safe to delete (1.2 GB) · 30 kept · 4 not Evani’s, left alone"
  kind: RetentionClass | 'where' | 'advice' | 'project'
}

// EVANI AI's all-projects view lists every project's items in the same list (DiskAllProjectsPanel.tsx): each item's
// project, for "Group by: Project". A list with no projectOf never offers that choice.
export type ProjectOf = (i: DiskItem) => { id: string; label: string; hint: string }
export const PROJECT_GROUP_BY: { id: DiskGroupBy; label: string } = { id: 'project', label: 'Project' }

const LOCATIONS = {
  project: { label: 'In the project folder', hint: 'Made inside this project’s own folder.' },
  copies: { label: 'Working copies next to it', hint: 'A task’s own copy of the project, listed by git.' },
  work: { label: 'Evani.App’s work folder', hint: 'Test copies and builds in Evani.App’s own work folder.' },
  outside: { label: 'Outside the project', hint: 'Made for this project on another drive or next to it.' }
} as const

export function locationOf(i: DiskItem): { id: string; label: string; hint: string } {
  if (i.external || i.cls === 'external') {
    const drive = driveOf(i.path)
    return { id: `outside:${drive}`, label: drive ? `Outside the project (drive ${drive})` : LOCATIONS.outside.label, hint: LOCATIONS.outside.hint }
  }
  if (i.source === 'copy') return { id: 'copies', ...LOCATIONS.copies }
  if (i.source === 'work') return { id: 'work', ...LOCATIONS.work }
  if (i.outside) {
    const drive = driveOf(i.path)
    return { id: `outside:${drive}`, label: drive ? `Outside the project (drive ${drive})` : LOCATIONS.outside.label, hint: LOCATIONS.outside.hint }
  }
  return { id: 'project', ...LOCATIONS.project }
}

const ADVICE_HINT: Record<Advice, string> = FIRM_HINT

export function searchMatches(i: DiskItem, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = [i.id, i.path, i.why, classInfo(i.cls).label, i.purpose ?? '', i.creator ?? ''].join(' ').toLowerCase()
  return q.split(/\s+/).every((w) => hay.includes(w))
}

const byBytes = (a: DiskItem, b: DiskItem): number => b.bytes - a.bytes || a.id.localeCompare(b.id)
// Oldest first; an item with no date is last.
const byAge = (a: DiskItem, b: DiskItem): number => (a.newest || Infinity) - (b.newest || Infinity) || a.id.localeCompare(b.id)

function summarize(id: string, label: string, hint: string, kind: ViewGroup['kind'], items: DiskItem[]): ViewGroup {
  const dated = items.filter((i) => i.newest > 0).map((i) => i.newest)
  return { id, label, hint, kind, items, bytes: items.reduce((n, i) => n + i.bytes, 0), count: items.length, oldest: dated.length ? Math.min(...dated) : 0, advice: groupAdvice(items), adviceNote: groupAdviceText(items) }
}

// The groups of the list, biggest first (the flat views, Large files and Oldest first, are one group of their own).
// `verdict`: a group card is open: only its items, whatever the tab (the card's count is everything in it, not only
// what can be ticked). `projectOf`: EVANI AI's all-projects list, whose items are told apart by project.
export function buildGroups(all: readonly DiskItem[], opts: { view: DiskView; groupBy: DiskGroupBy; query: string; verdict?: DiskVerdict | null; projectOf?: ProjectOf }): ViewGroup[] {
  const { view, query, verdict } = opts
  let items = all.filter((i) => searchMatches(i, query))
  if (verdict) items = items.filter((i) => inGroup(i, verdict))
  else if (view === 'suggested') items = items.filter((i) => tickable(i) && adviceOf(i) === 'safe') // (not "Needs your OK": its own group)
  if (view === 'large') items = items.filter((i) => i.bytes >= LARGE_BYTES)
  if (!items.length) return []
  if (view === 'large' || view === 'oldest') {
    const sorted = [...items].sort(view === 'large' ? byBytes : byAge)
    return [summarize(view, view === 'large' ? 'By size' : 'Everything, oldest first', view === 'large' ? 'Items of 50 MB or more, the biggest first.' : 'In the order they were last changed.', 'where', sorted)]
  }
  const by: DiskGroupBy = view === 'type' ? 'type' : view === 'location' ? 'location' : view === 'projects' ? (opts.projectOf ? 'project' : 'type') : opts.groupBy === 'project' && !opts.projectOf ? 'type' : opts.groupBy
  const map = new Map<string, ViewGroup>()
  const parts = new Map<string, { label: string; hint: string; kind: ViewGroup['kind']; items: DiskItem[] }>()
  for (const i of items) {
    let key: string, label: string, hint: string, kind: ViewGroup['kind']
    if (by === 'type') {
      const c = classInfo(i.cls)
      key = `type:${i.cls}`
      label = c.label
      hint = c.hint
      kind = i.cls
    } else if (by === 'project') {
      const pr = opts.projectOf!(i)
      key = `project:${pr.id}`
      label = pr.label
      hint = pr.hint
      kind = 'project'
    } else if (by === 'location') {
      const l = locationOf(i)
      key = `where:${l.id}`
      label = l.label
      hint = l.hint
      kind = 'where'
    } else {
      const a = adviceOf(i)
      key = `advice:${a}`
      label = ADVICE_LABEL[a]
      hint = ADVICE_HINT[a]
      kind = 'advice'
    }
    const p = parts.get(key) ?? { label, hint, kind, items: [] }
    p.items.push(i)
    parts.set(key, p)
  }
  for (const [key, p] of parts) map.set(key, summarize(key, p.label, p.hint, p.kind, p.items.sort(byBytes)))
  return [...map.values()].sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label))
}

export interface Selection {
  groups: number // groups with at least one ticked item
  items: number
  bytes: number
  of: number // the bytes of everything that can be ticked
  ofItems: number
}

export function selectionOf(groups: readonly ViewGroup[], ticked: ReadonlySet<string>, everything: readonly DiskItem[]): Selection {
  const can = everything.filter(tickable)
  const picked = can.filter((i) => ticked.has(i.id))
  const shownPicked = groups.filter((g) => g.items.some((i) => tickable(i) && ticked.has(i.id))).length
  return { groups: shownPicked, items: picked.length, bytes: picked.reduce((n, i) => n + i.bytes, 0), of: can.reduce((n, i) => n + i.bytes, 0), ofItems: can.length }
}

// The Selection card's three sizes and the gap between the last two (the owner, 3 Dec 2026: "126 GB safe vs 92 GB
// selected" read as a mistake). `safe` is everything the check found Safe to delete now: the same rule as the "Can be
// freed" card (diskRetention.ts totals), "Delete all safe" and "Check and remove what can go" (one meaning of Safe to
// delete on the whole tab: the owner, 7 Dec 2026). The part of it that is not ticked is split by why: what you marked
// Keep (it never goes) and the rest, simply not ticked. Counting only.
export interface SizeSummary {
  found: number // bytes of everything in the list
  safe: number
  safeItems: number
  ticked: number
  tickedItems: number
  gap: { bytes: number; items: number; kept: { bytes: number; items: number }; other: { bytes: number; items: number } }
}

export function sizeSummary(everything: readonly DiskItem[], ticked: ReadonlySet<string>): SizeSummary {
  const z = () => ({ bytes: 0, items: 0 })
  const out: SizeSummary = { found: 0, safe: 0, safeItems: 0, ticked: 0, tickedItems: 0, gap: { bytes: 0, items: 0, kept: z(), other: z() } }
  for (const i of everything) {
    out.found += i.bytes
    if (!removableNow(i)) continue
    out.safe += i.bytes
    out.safeItems++
    const on = tickable(i) && ticked.has(i.id)
    if (on) {
      out.ticked += i.bytes
      out.tickedItems++
      continue
    }
    const part = i.keptByYou ? out.gap.kept : out.gap.other
    part.bytes += i.bytes
    part.items++
    out.gap.bytes += i.bytes
    out.gap.items++
  }
  return out
}

// What "Delete all" means: every item that is Safe to delete, the retention policy's picks included (the owner, 7 Dec
// 2026: one meaning of Safe to delete on the whole tab; until then those were left for a tick one by one). What is
// kept, what is not Evani.App's and what you marked Keep are never added by that press.
export const safeToDelete = (everything: readonly DiskItem[]): DiskItem[] => everything.filter((i) => adviceOf(i) === 'safe' && tickable(i))

// Why "Delete all safe" is smaller than Safe to free, said beside it whenever it is: only what you marked Keep. Null
// when the two are the same. Counting only: it never adds anything to what that press ticks.
export function deleteAllText(everything: readonly DiskItem[]): string | null {
  const s = sizeSummary(everything, new Set())
  const all = safeToDelete(everything)
  const bytes = all.reduce((n, i) => n + i.bytes, 0)
  if (all.length >= s.safeItems) return null
  return `Delete all safe ticks ${bytesText(bytes)} of the ${bytesText(s.safe)} safe to free${s.gap.kept.items ? ': what you marked Keep stays' : ''}.`
}

export type TickState = 'none' | 'some' | 'all'
export function tickState(items: readonly DiskItem[], ticked: ReadonlySet<string>): TickState | 'na' {
  const can = items.filter(tickable)
  if (!can.length) return 'na'
  const n = can.filter((i) => ticked.has(i.id)).length
  return n === 0 ? 'none' : n === can.length ? 'all' : 'some'
}

// ---- The ranked list (owner-confirmed default, 14 Nov 2026: "a ranked list by space weighed against risk") ----
// The risk group first: Safe to delete, then what to look at, then Keep, then what isn't Evani.App's; within each group
// the biggest first. The same order for the check's groups and for the tool clean-ups beside them (DiskList.tsx).
export const ADVICE_RANK: Readonly<Record<string, number>> = { safe: 0, review: 1, keep: 2, 'not-ours': 3 }
const rankOf = (advice: string): number => ADVICE_RANK[advice] ?? 2

// The keys of a list of groups in ranked order. `ranked` false (the flat views, Large files and Oldest first): as given.
export function rankedOrder(entries: readonly { key: string; advice: string; bytes: number }[], ranked = true): string[] {
  if (!ranked) return entries.map((e) => e.key)
  return entries
    .map((e, n) => ({ ...e, n }))
    .sort((a, b) => rankOf(a.advice) - rankOf(b.advice) || b.bytes - a.bytes || a.n - b.n)
    .map((e) => e.key)
}

// ---- The main button ----
//
// Since the two verdicts (9 Dec 2026) the header has exactly two buttons, "Clean up now" (the main one: check, decide
// and remove, no questions) and "Check only" (removes nothing); nothing on the screen asks the owner to remove or
// review. nextAction is kept for callers that name the button: it is always the check.
export type NextAction = { kind: 'check'; label: string; title: string }
// `unlisted`: what the last check marked Remove in projects that have no list now (Evani.App restarted since).
export function nextAction(_items: readonly DiskItem[], o: { checked: boolean; checkLabel: string; unlisted?: number; removes?: boolean }): NextAction {
  if (o.checked && o.removes && (o.unlisted ?? 0) > 0)
    return { kind: 'check', label: o.checkLabel, title: `${bytesText(o.unlisted!)} was marked Remove at the last check in projects with no list now. This checks every project again and removes what is marked Remove then, in one go.` }
  return { kind: 'check', label: o.checkLabel, title: 'Looks at every project again.' }
}
