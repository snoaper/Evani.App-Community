// Disk clean-up for all projects together: EVANI AI's Disk clean-up tab (DiskAllProjectsPanel.tsx).
// What the check found for every Evani.App project's folder, biggest first, with git worktrees and
// side folders (e.g. `Gauntlet\work\*`, `Evani.Dev-*`) folded under the project they belong to.
// The check itself is src/main/diskAllCore.ts; deleting still happens one project at a time,
// through that project's own preview and confirm (diskCleanCore.ts). Pure: no Node or React.

import { RETENTION_CLASSES, bytesText, externalSummaryText, type ClassTotal, type DiskSettings, type ExternalTotals, type OutsideEntry, type RemovedByItself, type RetentionClass } from './diskRetention'
import { VERDICTS, groupOf, type DiskGroups, type GroupTotal } from './diskCategories'
import { driveOf, drivesText } from './diskVersions'

// A folder shown under a project: a worktree, a separate git copy inside it, a side folder next to
// it, one of its biggest folders, or a place its jobs write to on any drive (diskPlacesCore.ts).
export type DiskPartKind = 'worktree' | 'repo' | 'side' | 'folder' | 'place'

export interface DiskPart {
  label: string // its name, or its path from the project folder
  path: string
  kind: DiskPartKind
  bytes: number
  files: number
  inside: boolean // inside the project folder (already in its size)
  drive?: string // the drive it is on ("E:"), shown next to its size
  how?: string // a place: how it was found, in plain words ("its jobs build there")
  // Its size is only what the check listed at that path, never a walk of the whole folder (a place on the project's
  // record): it holds no other part, so a folder inside it is still counted on its own line (footprintOf).
  listed?: boolean
}

// One project's whole space, from one check (the same figures in its own tab and in EVANI AI's
// overview): the clean-up kinds, the project's other files, and the folders next to it. The three
// add up to `bytes`. Made by footprintOf; carried on the project's DiskScan and on its overview row.
export interface DiskFootprint {
  bytes: number // the project folder and the folders next to it
  files: number
  folderBytes: number // the project folder alone
  folderFiles: number
  projectFiles: number // the project folder's space not in any clean-up kind (code, assets, git data…)
  nextTo: { bytes: number; files: number; count: number; sorted?: number } // side folders and worktrees outside the folder
  // Places its jobs write to, on this or other drives (diskPlacesCore.ts). `sorted`: bytes in them
  // a clean-up kind lists (older versions), so they aren't counted twice.
  elsewhere?: { bytes: number; files: number; count: number; sorted: number; drives: string }
  partial?: boolean // part of it couldn't be read
}

export interface DiskProjectRow {
  projectId: string
  name: string
  path: string
  // The project's Keep and Remove lists from this check (shared/diskDecide.ts decisionReport), saved with the check so
  // "Check only"'s review shows at once, also after a restart. Absent: a check from before the two verdicts.
  decided?: import('./diskDecide').DecideReport
  deadlines?: DiskDeadlines
  bytes: number // the project folder, its side folders and its worktrees outside it
  files: number
  folderBytes: number // the project folder alone
  footprint?: DiskFootprint // the same breakdown its own tab shows
  classes: Record<RetentionClass, ClassTotal>
  reclaimBytes: number
  reclaimCount: number
  inUse: number // items a running program uses: listed in the project, never offered
  scanId?: string // its preview from this check (what a delete must name)
  parts: DiskPart[]
  workspaceBuilds?: { path: string; bytes: number; partial?: boolean }[] // measured build and developer output for workspace admission
  workspaceCopies?: WorkspaceCopyDecision[] // individual working-copy decisions for the runner's read-only cleanup preview
  missing?: boolean // the folder isn't there
  partial?: boolean // part of it couldn't be read
  groups?: DiskGroups // its items sorted: can go, still needed, unknown origin
  keepGood?: GroupTotal // the part of 'still needed' nothing ends (Keep for good); the rest is Keep for now (shared/diskProjects.ts)
  external?: ExternalTotals // External Project Files: what was made for it outside its folder, in the same three groups, and what is only listed
  sameAs?: string // the very same folder as this other project (reached under another name): checked and counted there, once
}

export interface WorkspaceCopyDecision {
  path: string
  bytes: number
  verdict: import('./diskDecide').DecideVerdict
  reason: string
  until?: number
  manualOnly?: boolean
}

// One drive that holds a registered folder, counted once however many names it has (src/main/diskVolumesCore.ts).
export interface DiskVolume {
  id: string // the drive's identity (its volume, not its letter)
  names: string[] // every name it was seen under: ["C:", "R:"], or its mount point elsewhere
  label: string // "C: (also R:)"
  folders: number // the registered folders on it, each once
  total?: number
  free?: number
  reserve?: number
}

// Keep dated items distinct from the much larger "Keep for now" group.
// A dependency, a paused job or a manual Keep is not a countdown. Derive
// this before grouping reasons, which can combine multiple dates.
export interface DiskDeadlines { bytes: number; count: number; next?: number }
export function diskDeadlines(items: readonly import('./diskRetention').DiskItem[], now: number): DiskDeadlines {
  const out: DiskDeadlines = { bytes: 0, count: 0 }
  for (const i of items) {
    const d = i.decision
    if (i.listOnly || i.keptByYou || !d || d.verdict !== 'keep' || d.rule === 'not-ours' || !d.until || d.until <= now || !Number.isFinite(d.until)) continue
    out.bytes += i.bytes
    out.count++
    out.next = Math.min(out.next ?? d.until, d.until)
  }
  return out
}

export function deadlineTotal(rows: readonly DiskProjectRow[]): DiskDeadlines | null {
  const out: DiskDeadlines = { bytes: 0, count: 0 }
  for (const row of rows) {
    if (row.missing || row.sameAs) continue
    if (!row.deadlines) return null // saved before dates were counted
    out.bytes += row.deadlines.bytes
    out.count += row.deadlines.count
    if (row.deadlines.next) out.next = Math.min(out.next ?? row.deadlines.next, row.deadlines.next)
  }
  return out
}

// A drive's space to three figures, as File Explorer shows it: "67.9 GB", "308 GB", "1.81 TB", "4.85 GB".
export function driveSpaceText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 GB'
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let v = n / 1024
  let u = 0
  while (v >= 1000 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`
}

// "C: (also R:), 67.9 GB free of 1.81 TB, 12 projects"
export function volumeText(v: DiskVolume, what = 'project'): string {
  const space = v.total ? `, ${driveSpaceText(v.free ?? 0)} free of ${driveSpaceText(v.total)}` : ''
  return `${v.label}${space}, ${countOf(v.folders, what)}`
}

// The three groups of every project together.
export function allGroups(rows: readonly Pick<DiskProjectRow, 'groups'>[]): DiskGroups {
  const out: DiskGroups = { disposable: { bytes: 0, count: 0 }, review: { bytes: 0, count: 0 }, needed: { bytes: 0, count: 0 }, unknown: { bytes: 0, count: 0 } }
  for (const r of rows)
    for (const v of VERDICTS) {
      out[v.id].bytes += r.groups?.[v.id]?.bytes ?? 0
      out[v.id].count += r.groups?.[v.id]?.count ?? 0
    }
  return out
}

// External Project Files of every project together (null: none anywhere).
export function allExternal(rows: readonly Pick<DiskProjectRow, 'external'>[]): ExternalTotals | null {
  const mine = rows.filter((r) => r.external)
  if (!mine.length) return null
  const out: ExternalTotals = { groups: allGroups(mine.map((r) => ({ groups: r.external!.groups }))), listed: { bytes: 0, count: 0 } }
  for (const r of mine) {
    out.listed.bytes += r.external!.listed.bytes
    out.listed.count += r.external!.listed.count
  }
  return out
}

// How many External Project Files a row or a preview has, and their size (what is only listed included).
export function externalSize(x: ExternalTotals): { bytes: number; count: number } {
  let bytes = x.listed.bytes
  let count = x.listed.count
  for (const v of VERDICTS) {
    bytes += groupOf(x.groups, v.id).bytes
    count += groupOf(x.groups, v.id).count
  }
  return { bytes, count }
}

// "Can go 12 GB in 40 · Still needed 80 GB in 310 · Unknown origin 3 GB in 25"
export function groupsText(g: DiskGroups): string {
  return VERDICTS.map((v) => `${v.label} ${bytesText(g[v.id].bytes)} in ${countText(g[v.id].count)}`).join(' · ')
}

// A project a check (or the removal after the owner's check) left out, and why, in plain words: "it is no longer in
// Evani.App", "it couldn't be checked (…)". Named in the tab, never a reason to stop the rest (7 Dec 2026).
export interface DiskAllSkipped {
  projectId: string
  name: string
  why: string
}
export const GONE_WHY = 'it is no longer in Evani.App'

export interface DiskAllScan {
  id: string
  at: number
  ms: number
  engine: 'fast' | 'node'
  bytes: number // everything scanned: projects, side folders and other folders next to them
  files: number
  links: number // shortcuts and junctions, never followed
  cloud: number // online-only files, counted as 0
  hardlinks: number // extra names of a file already counted
  projects: DiskProjectRow[] // biggest first
  other: { bytes: number; files: number; parts: DiskPart[] } | null // folders next to projects that belong to none
  volumes?: DiskVolume[] // every drive that holds a registered folder, each once
  // The system temp folder's own-named leftovers as one line, when no work folder's own list carries them (there
  // they are rows that can be ticked: src/main/diskExternalCore.ts tempRows).
  temp?: OutsideEntry
  skipped?: DiskAllSkipped[] // projects this check left out, each with why
  // When the last run that removed ended: the owner's purple button or the weekly automatic run (SAFE-52). Kept in
  // disk-all.json; the weekly run comes when it is 7 days old or more.
  lastCleanAt?: number
}

export interface DiskAllProgress {
  phase: 'finding' | 'scanning' | 'checking'
  ms: number
  // When this check started (the main process's clock): the window counts the time up from it by its own clock, so the
  // status line never sits on a figure while a long step sends nothing (progressText).
  startedAt?: number
  // Projects done so far of how many: looked at ('finding') or sorted ('checking').
  done?: number
  of?: number
  files: number
  bytes: number
  // Each project's size so far: what the walk has seen, then (once that project is sorted) its whole footprint.
  rows: { projectId: string; name: string; bytes: number }[]
  // From 'checking' on: THIS check's figures of the projects sorted so far, added up (a few dozen numbers, never the
  // items). Every card of the all-projects view counts up from them while the check runs (allFigures).
  sorted?: DiskAllSorted
}

// The kinds, what can go and the three groups of the projects a running check has sorted so far.
export interface DiskAllSorted {
  projects: number // projects sorted so far
  classes: Record<RetentionClass, ClassTotal>
  reclaimBytes: number
  reclaimProjects: number // sorted projects with something that can go
  groups: DiskGroups
}

const zeroClassTotals = (): Record<RetentionClass, ClassTotal> => Object.fromEntries(RETENTION_CLASSES.map((c) => [c.id, { bytes: 0, count: 0, reclaimBytes: 0, reclaimCount: 0 }])) as Record<RetentionClass, ClassTotal>
const zeroGroups = (): DiskGroups => ({ disposable: { bytes: 0, count: 0 }, review: { bytes: 0, count: 0 }, needed: { bytes: 0, count: 0 }, unknown: { bytes: 0, count: 0 } })

export const emptySorted = (): DiskAllSorted => ({ projects: 0, classes: zeroClassTotals(), reclaimBytes: 0, reclaimProjects: 0, groups: zeroGroups() })

// One more project sorted: its figures added to the running subtotals (a new object; the old one is not changed).
export function addSorted(s: DiskAllSorted, row: Pick<DiskProjectRow, 'classes' | 'reclaimBytes' | 'groups'>): DiskAllSorted {
  const classes = allClassTotals([{ classes: s.classes }, { classes: row.classes }])
  const groups = allGroups([{ groups: s.groups }, { groups: row.groups }])
  return { projects: s.projects + 1, classes, reclaimBytes: s.reclaimBytes + row.reclaimBytes, reclaimProjects: s.reclaimProjects + (row.reclaimBytes > 0 ? 1 : 0), groups }
}

// Opening the tab on a remembered check older than this checks again quietly in the background ("Check only").
export const REFRESH_ON_OPEN_MS = 15 * 60_000

// The rows the window shows: the last finished check's, with each project a running check has sorted since swapped for
// its new row in place (same order rules as a finished check), and a project new to this check added. Without a running
// check (or with nothing sorted yet), the last check's rows as they are. (The owner, 8 Dec 2026: "this should be instant
// like treesize software": the tab opens on the remembered result and a check refreshes it in place.)
export function liveRows(s: Pick<DiskAllStatus, 'scan' | 'running' | 'fresh'> | null): DiskProjectRow[] {
  const rows = s?.scan?.projects ?? []
  const fresh = s?.running ? (s.fresh ?? []) : []
  if (!fresh.length) return rows
  const byId = new Map(fresh.map((r) => [r.projectId, r]))
  const out = rows.map((r) => byId.get(r.projectId) ?? r)
  const known = new Set(rows.map((r) => r.projectId))
  for (const r of fresh) if (!known.has(r.projectId)) out.push(r)
  return out
}

// What the all-projects cards show. With a last finished check: its figures, and while a check runs each project it has
// sorted already counts with its new figures (liveRows), so the tab opens at once on the remembered check and changes in
// place (the owner, 8 Dec 2026). From zero, counting up from THIS check only (the walk's total for All projects, the
// subtotals of the projects sorted so far for the rest): the very first check (nothing remembered), and the check the
// owner pressed in this window (`fromZero`; the owner, 13 Nov 2026: "all of them should reset to zero, and then all of
// them should count up"). `groups` null: no check has sorted its items into groups yet.
export interface FigureView {
  fromZero?: boolean
}
export interface AllFigures {
  bytes: number
  files: number
  reclaimBytes: number
  reclaimProjects: number
  classes: Record<RetentionClass, ClassTotal>
  groups: DiskGroups | null
}

// The scanner counts physical space once. Category totals are a different
// view of the same entries and may also include read-only external listings.
// Never turn the difference into reclaimable bytes.
export function cleanupCoverage(fig: AllFigures) {
  const g = fig.groups
  const remove = g?.disposable.bytes ?? 0
  const keep = (g?.needed.bytes ?? 0) + (g?.review.bytes ?? 0)
  const unknown = g?.unknown.bytes ?? 0
  const classified = remove + keep + unknown
  const categories = Object.values(fig.classes).reduce((n, c) => n + c.bytes, 0)
  const listed = Math.max(0, categories - classified)
  const outside = Math.max(0, fig.bytes - classified - listed)
  const overlap = Math.max(0, classified + listed - fig.bytes)
  return { remove, keep, unknown, classified, listed, outside, overlap }
}
export function allFigures(s: Pick<DiskAllStatus, 'scan' | 'running' | 'progress' | 'fresh'> | null, o: FigureView = {}): AllFigures {
  if (s?.running && (!s.scan || o.fromZero)) {
    const p = s.progress
    const sorted = p?.sorted ?? emptySorted()
    return { bytes: p?.bytes ?? 0, files: p?.files ?? 0, reclaimBytes: sorted.reclaimBytes, reclaimProjects: sorted.reclaimProjects, classes: sorted.classes, groups: sorted.groups }
  }
  const rows = liveRows(s)
  // A project sorted again counts its new size in All projects in place of its old one.
  const old = new Map((s?.scan?.projects ?? []).map((r) => [r.projectId, r]))
  let dBytes = 0
  let dFiles = 0
  if (s?.running)
    for (const r of s.fresh ?? []) {
      const was = old.get(r.projectId)
      dBytes += (r.bytes || 0) - (was?.bytes || 0)
      dFiles += (r.files || 0) - (was?.files || 0)
    }
  return {
    bytes: Math.max(0, (s?.scan?.bytes ?? 0) + dBytes),
    files: Math.max(0, (s?.scan?.files ?? 0) + dFiles),
    reclaimBytes: rows.reduce((n, r) => n + r.reclaimBytes, 0),
    reclaimProjects: rows.filter((r) => r.reclaimBytes > 0).length,
    classes: allClassTotals(rows),
    groups: rows.some((r) => r.groups) ? allGroups(rows) : null
  }
}

// Each project's size for the bar on its row in the list, as a share of the biggest (0..1): the rows shown (liveRows).
// A check counted from zero (allFigures) uses its sizes so far, against the biggest so far, so every bar grows.
export function projectShares(s: Pick<DiskAllStatus, 'scan' | 'running' | 'progress' | 'fresh'> | null, o: FigureView = {}): Map<string, number> {
  const sizes: { projectId: string; bytes: number }[] = s?.running && (!s.scan || o.fromZero) ? (s.progress?.rows ?? []) : liveRows(s).filter((r) => !r.missing && !r.sameAs)
  const max = sizes.reduce((m, r) => Math.max(m, r.bytes), 0)
  return new Map(sizes.map((r) => [r.projectId, max > 0 ? Math.min(1, Math.max(0, r.bytes / max)) : 0]))
}

export interface DiskAllStatus {
  now: number
  settings: DiskSettings
  scan: DiskAllScan | null // the last full check (kept between launches)
  running: boolean
  progress: DiskAllProgress | null
  stopped?: boolean // the last check was cancelled: the list is the one before it
  error?: string
  removing?: boolean // the owner's check has finished and what can go is being removed ("Remove what can go by itself")
  removedByItself?: RemovedByItself // what the owner's last check of every project removed by itself (until the next check)
  // A check that was still running when Evani.App closed (until the next check starts): `removing`, it was the owner's
  // press of "Check all and remove what can go". Its removal never carries on by itself after the restart (interruptedText).
  interrupted?: DiskAllInterrupted
  // A progress update while a check runs: `scan` is left out because it is the one the window already has (the last
  // full check can be over a megabyte, and progress goes four times a second). See mergeAllStatus.
  scanKept?: true
  // While a check runs: the rows of the projects it has sorted so far (liveRows swaps them in). Asked for (status()), all
  // of them; in an update, only the rows sorted since the last update (`freshAdd`, each sent once: a row can be large).
  fresh?: DiskProjectRow[]
  freshAdd?: DiskProjectRow[]
}

// The window's copy of the status after an update: one that kept its scan back carries the one it already had; the
// rows a running check sorted are added to the ones the window has for that same check (a new check starts empty).
export function mergeAllStatus(prev: DiskAllStatus | null, next: DiskAllStatus): DiskAllStatus {
  const { scanKept, freshAdd, ...rest } = next
  const out: DiskAllStatus = scanKept ? { ...rest, scan: prev?.scan ?? null } : { ...rest }
  if (!next.running) {
    delete out.fresh
    return out
  }
  if (next.fresh) return out
  const sameRun = !!prev?.running && (prev.progress?.startedAt ?? 0) === (next.progress?.startedAt ?? 0)
  const had = sameRun ? (prev?.fresh ?? []) : []
  if (!freshAdd?.length) return had.length ? { ...out, fresh: had } : out
  const add = new Map(freshAdd.map((r) => [r.projectId, r]))
  return { ...out, fresh: [...had.filter((r) => !add.has(r.projectId)), ...freshAdd] }
}

// The running check's status line, counted by the window's own clock (`nowMs`) from the check's start, so it moves every
// second even while one long step sends nothing: what it is doing, how many projects of how many, and the time so far.
export function progressText(p: DiskAllProgress | null, nowMs: number, removing = false): string {
  if (!p) return 'Starting the check…'
  const ms = p.startedAt ? Math.max(p.ms, nowMs - p.startedAt) : p.ms
  const of = p.of ?? 0
  const count = of > 0 ? ` (${Math.min(p.done ?? 0, of)} of ${of} projects)` : ''
  const what =
    p.phase === 'finding'
      ? `Looking at each project${count}`
      : p.phase === 'checking'
        ? removing
          ? `Working out what can go, and removing what is Safe to delete as each project is done${count}`
          : `Working out what can go${count}`
        : p.files
          ? `Measuring folders: ${bytesText(p.bytes ?? 0)} in ${countOf(p.files, 'file')} so far`
          : 'Measuring folders'
  return `${what} · ${secondsText(ms)}`
}

// "Checked today 14:02", "Checked yesterday 09:15", "Checked 3 Dec 18:40": when the result shown was made.
export function checkedAtText(at: number, now: number): string {
  const d = new Date(at)
  const n = new Date(now)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = (x: Date) => Math.floor(new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() / 86_400_000)
  const ago = day(n) - day(d)
  if (ago === 0) return `Checked today ${hm}`
  if (ago === 1) return `Checked yesterday ${hm}`
  return `Checked ${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${hm}`
}

export const countText = (n: number): string => Math.round(n).toLocaleString('en-GB')
// "1 file", "2,345 files"
export const countOf = (n: number, one: string, many = `${one}s`): string => `${countText(n)} ${Math.round(n) === 1 ? one : many}`

// Where a folded part sits: next to the project, inside it, or inside another listed part
// (a separate git copy in work/ is already in work's size, so the two aren't added up).
// The parts in list order, each one inside another listed part moved to just under it (nested:
// shown indented, so its size reads as part of that folder's, not on top of it).
export function nestParts<T extends Pick<DiskPart, 'label' | 'inside'>>(parts: T[]): { part: T; nested: boolean }[] {
  const parentOf = (p: T): T | undefined => {
    if (!p.inside) return undefined
    const segs = p.label.split('/')
    for (let i = segs.length - 1; i > 0; i--) {
      const up = segs.slice(0, i).join('/')
      const hit = parts.find((q) => q !== p && q.inside && q.label === up)
      if (hit) return hit
    }
    return undefined
  }
  const out: { part: T; nested: boolean }[] = []
  const add = (p: T, nested: boolean): void => {
    out.push({ part: p, nested })
    for (const c of parts) if (parentOf(c) === p) add(c, true)
  }
  for (const p of parts) if (!parentOf(p)) add(p, false)
  return out
}

// The drive a part is on, for showing next to its size ("E:"); '' where there are no drive letters.
export const partDrive = (p: Pick<DiskPart, 'path' | 'drive'>): string => p.drive ?? driveOf(p.path)

export function partWhere(part: Pick<DiskPart, 'label' | 'inside'> & Partial<Pick<DiskPart, 'kind' | 'how'>>, parts: Pick<DiskPart, 'label'>[]): string {
  if (!part.inside) return part.kind === 'place' ? `${part.how ?? 'its jobs write there'}, counted with the project` : 'next to it, counted with the project'
  const segs = part.label.split('/')
  for (let i = segs.length - 1; i > 0; i--) {
    const up = segs.slice(0, i).join('/')
    if (parts.some((p) => p.label === up)) return `inside ${up}, already in its size`
  }
  return 'inside the project folder'
}

export function secondsText(ms: number): string {
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)} s`
  if (s < 120) return `${Math.round(s)} s`
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
}

// "Scanned 412 GB in 38 s · 1,234,567 files"
export function scannedText(scan: Pick<DiskAllScan, 'bytes' | 'ms' | 'files'>): string {
  return `Scanned ${bytesText(scan.bytes)} in ${secondsText(scan.ms)} · ${countOf(scan.files, 'file')}`
}

// What could go in one row, by class: "Screenshots 1.2 GB · Old builds 3 GB".
export function reclaimParts(row: Pick<DiskProjectRow, 'classes'>): { id: RetentionClass; label: string; bytes: number; count: number }[] {
  return RETENTION_CLASSES.filter((c) => c.id !== 'keep' && row.classes[c.id]?.reclaimBytes > 0).map((c) => ({ id: c.id, label: c.label, bytes: row.classes[c.id].reclaimBytes, count: row.classes[c.id].reclaimCount }))
}

// ---- One project's figures: the same function for its own tab and for EVANI AI's overview ----

export const PROJECT_FILES_LABEL = 'Project files'
export const NEXT_TO_LABEL = 'Folders next to it (copies and worktrees)'
export const ELSEWHERE_LABEL = 'Other places it uses'

const pathKey = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
const isUnder = (child: string, parent: string): boolean => child.startsWith(`${parent}/`)
// A drive's top ("C:\", "/", "\\server\share"), the way pathKey spells it: never walked as a whole, so never a folder of
// the project's whose size holds the others.
const isDriveTop = (k: string): boolean => k === '' || /^[a-z]:$/.test(k) || /^\/\/[^/]+(\/[^/]+)?$/.test(k)

// The breakdown from one check: the project folder's size, the folders listed next to it and the
// places its jobs write to (each counted once, even if one sits inside another), and the clean-up
// kinds found in them. `outsideItems`: clean-up items outside the project folder (Archived
// Versions in a copy next to it or on another drive), so their bytes come off the right line.
// Clean-up kinds + project files + folders next to it + other places = bytes.
// Only a folder the check walked as a whole holds the parts inside it (its size already counts them). A part whose size
// is only what was listed at its path (`listed`), or a drive's top, holds nothing: what is inside it keeps its own line.
// (16 Nov 2026: one note on a project's record named "C:\"; that one 0-byte place swallowed every copy next to the
// project, and the total fell from 150 GB to 65 GB between the walk and the result.)
export function footprintOf(
  folder: { alloc: number; files: number; partial?: boolean } | null | undefined,
  parts: readonly (Pick<DiskPart, 'path' | 'bytes' | 'files' | 'inside'> & { kind?: DiskPartKind; listed?: boolean })[],
  classes: Record<RetentionClass, ClassTotal>,
  outsideItems: readonly { path: string; bytes: number }[] = []
): DiskFootprint {
  const outside = parts.filter((p) => !p.inside).map((p) => ({ p, k: pathKey(p.path) }))
  const holds = (y: (typeof outside)[number]): boolean => !y.p.listed && !isDriveTop(y.k)
  const top = outside.filter((x, i) => !isDriveTop(x.k) && !outside.some((y, j) => j !== i && ((isUnder(x.k, y.k) && holds(y)) || (y.k === x.k && j < i))))
  const near = top.filter((x) => x.p.kind !== 'place')
  const far = top.filter((x) => x.p.kind === 'place')
  // Each item outside comes off one line only: the innermost counted folder it is in.
  const home = new Map<string, (typeof top)[number]>()
  for (const i of outsideItems) {
    const k = pathKey(i.path)
    let best: (typeof top)[number] | null = null
    for (const x of top) if ((k === x.k || isUnder(k, x.k)) && (!best || x.k.length > best.k.length)) best = x
    if (best) home.set(k, best)
  }
  const within = (list: typeof top): number => outsideItems.filter((i) => list.includes(home.get(pathKey(i.path))!)).reduce((n, i) => n + i.bytes, 0)
  const nextTo = { bytes: near.reduce((n, x) => n + x.p.bytes, 0), files: near.reduce((n, x) => n + x.p.files, 0), count: near.length, sorted: within(near) }
  const elsewhere = { bytes: far.reduce((n, x) => n + x.p.bytes, 0), files: far.reduce((n, x) => n + x.p.files, 0), count: far.length, sorted: within(far), drives: drivesText(far.map((x) => x.p.path)) }
  const folderBytes = folder?.alloc ?? 0
  const folderFiles = folder?.files ?? 0
  const outsideBytes = outsideItems.reduce((n, i) => n + i.bytes, 0)
  const sorted = RETENTION_CLASSES.reduce((n, c) => n + (classes[c.id]?.bytes ?? 0), 0) - outsideBytes
  return {
    bytes: folderBytes + nextTo.bytes + elsewhere.bytes,
    files: folderFiles + nextTo.files + elsewhere.files,
    folderBytes,
    folderFiles,
    projectFiles: Math.max(0, folderBytes - sorted),
    nextTo,
    ...(elsewhere.count ? { elsewhere } : {}),
    ...(folder?.partial ? { partial: true } : {})
  }
}

export interface SizeLine {
  id: RetentionClass | 'project' | 'nextTo' | 'elsewhere'
  label: string
  hint: string
  bytes: number
  count: number // items (a clean-up kind) or folders (next to it, other places)
  reclaimBytes: number
  reclaimCount: number
  drives?: string // other places: the drives they are on ("E:")
  allBytes?: number // other places: their whole size, older versions in them included
}

export interface ProjectFigures {
  total: number | null // null: the check didn't size the whole folder (no breakdown)
  reclaimBytes: number
  reclaimCount: number
  lines: SizeLine[] // the clean-up kinds, then Project files and Folders next to it when known
}

export type FigureSource = { classes: Record<RetentionClass, ClassTotal>; reclaimBytes: number; reclaimCount: number; footprint?: DiskFootprint | null }

// What a project's own tab and its overview row both show, from the same check (its DiskScan, or
// the overview row made from that DiskScan): the same total, kinds and "can go".
export function projectFigures(src: FigureSource): ProjectFigures {
  const lines: SizeLine[] = RETENTION_CLASSES.map((c) => {
    const t = src.classes[c.id] ?? { bytes: 0, count: 0, reclaimBytes: 0, reclaimCount: 0 }
    return { id: c.id, label: c.label, hint: c.hint, bytes: t.bytes, count: t.count, reclaimBytes: t.reclaimBytes, reclaimCount: t.reclaimCount }
  })
  const f = src.footprint
  if (f) {
    lines.push({ id: 'project', label: PROJECT_FILES_LABEL, hint: 'Everything else in the project folder: code, assets, git history and the like. Never offered for deleting.', bytes: f.projectFiles, count: 0, reclaimBytes: 0, reclaimCount: 0 })
    lines.push({ id: 'nextTo', label: NEXT_TO_LABEL, hint: 'Copies and side folders beside the project folder, counted with the project. Its working copies are listed under Working copies and older builds in them under Archived Versions; a side folder that is not a working copy is only listed.', bytes: Math.max(0, f.nextTo.bytes - (f.nextTo.sorted ?? 0)), count: f.nextTo.count, reclaimBytes: 0, reclaimCount: 0 })
    if (f.elsewhere?.count)
      lines.push({ id: 'elsewhere', label: ELSEWHERE_LABEL, hint: 'Folders on this or other drives that the project’s jobs build or write in, found from its links, build settings and job history, counted with the project. Older versions in them are listed under Archived Versions; nothing else there is offered for deleting.', bytes: Math.max(0, f.elsewhere.bytes - f.elsewhere.sorted), count: f.elsewhere.count, reclaimBytes: 0, reclaimCount: 0, drives: f.elsewhere.drives, allBytes: f.elsewhere.bytes })
  }
  return { total: f ? f.bytes : null, reclaimBytes: src.reclaimBytes, reclaimCount: src.reclaimCount, lines }
}

// "232 MB can go of 533 MB", or "533 MB" when nothing is due.
export function canGoText(line: Pick<SizeLine, 'bytes' | 'reclaimBytes'>): string {
  return line.reclaimBytes > 0 ? `${bytesText(line.reclaimBytes)} can go of ${bytesText(line.bytes)}` : bytesText(line.bytes)
}

// A project's group in the all-projects list (DiskAllProjectsPanel.tsx), under its name: its whole footprint the way its
// own tab's cards give it. "412 GB in all · Project files 80 GB · Folders next to it (copies and worktrees): 21 GB, 3
// folders · Other places it uses: 9 GB, 4 folders on E:"; "Folder not found" when it is gone.
export function projectGroupHint(row: DiskProjectRow): string {
  if (row.missing) return 'Folder not found'
  const fig = projectFigures(row)
  const parts = [`${bytesText(row.bytes)} in all`]
  for (const l of fig.lines) {
    if (l.id === 'project' && l.bytes > 0) parts.push(`${l.label} ${bytesText(l.bytes)}`)
    if ((l.id === 'nextTo' || l.id === 'elsewhere') && l.count > 0) parts.push(`${l.label}: ${bytesText(l.allBytes ?? l.bytes)}, ${countOf(l.count, 'folder')}${l.drives ? ` on ${l.drives}` : ''}`)
  }
  if (row.inUse > 0) parts.push(`${row.inUse} in use`)
  return parts.join(' · ')
}

// The small line under a size: "232 MB can go", "Nothing due", "2 kept", "123 folders".
export function lineNote(line: SizeLine): string {
  if (line.id === 'nextTo') return countOf(line.count, 'folder')
  if (line.id === 'elsewhere') return `${countOf(line.count, 'folder')}${line.drives ? ` on ${line.drives}` : ''}${line.allBytes && line.allBytes > line.bytes ? ` · ${bytesText(line.allBytes)} in all` : ''}`
  if (line.id === 'project') return 'Never offered'
  if (line.id === 'keep') return `${line.count} kept`
  return line.reclaimCount ? `${bytesText(line.reclaimBytes)} can go` : 'Nothing due'
}

// Every class's freeable space across the projects.
export function allClassTotals(rows: readonly Pick<DiskProjectRow, 'classes'>[]): Record<RetentionClass, ClassTotal> {
  const out = Object.fromEntries(RETENTION_CLASSES.map((c) => [c.id, { bytes: 0, count: 0, reclaimBytes: 0, reclaimCount: 0 }])) as Record<RetentionClass, ClassTotal>
  for (const r of rows)
    for (const c of RETENTION_CLASSES) {
      const t = r.classes[c.id]
      if (!t) continue
      out[c.id].bytes += t.bytes
      out[c.id].count += t.count
      out[c.id].reclaimBytes += t.reclaimBytes
      out[c.id].reclaimCount += t.reclaimCount
    }
  return out
}

// The disk_scan tool's answer in EVANI AI's chat: every project, in plain words. Deletes nothing.
// `chat`: the all-projects view is shown in her chat (DiskAllChatCard.tsx): say where the owner ticks and confirms.
export function allSummaryText(scan: DiskAllScan, top = 8, o: { chat?: boolean } = {}): string {
  const rows = scan.projects.filter((r) => !r.missing)
  const reclaim = rows.reduce((n, r) => n + r.reclaimBytes, 0)
  const classes = allClassTotals(rows)
  const kinds = RETENTION_CLASSES.filter((c) => c.id !== 'keep' && classes[c.id].bytes > 0).map((c) => `${c.label} ${canGoText(classes[c.id])}`)
  const lines = rows.slice(0, top).map((r) => {
    const can = reclaimParts(r)
      .map((c) => `${c.label.toLowerCase()} ${bytesText(c.bytes)}`)
      .join(', ')
    return `- ${r.name}: ${bytesText(r.bytes)}${r.reclaimBytes ? `, can free ${bytesText(r.reclaimBytes)} (${can})` : ''}`
  })
  const external = allExternal(rows)
  return [
    `All projects: ${scannedText(scan)}.`,
    scan.volumes?.length ? `Drives (each counted once): ${scan.volumes.map((v) => volumeText(v)).join('; ')}.` : '',
    kinds.length ? `By kind: ${kinds.join('; ')}.` : '',
    'Biggest projects:',
    ...lines,
    rows.length > top ? `- and ${rows.length - top} more` : '',
    rows.some((r) => r.groups) ? `Each item has a firm verdict: ${groupsText(allGroups(rows))}. What is kept says why and until when; what nothing proves Evani.App made is listed and left alone, never removed here.` : '',
    external ? externalSummaryText(external) : '',
    scan.temp ? `In the system temp folder under Evani.App’s own names: ${countOf(scan.temp.count ?? 0, 'entry', 'entries')}${scan.temp.bytes ? ` (${scan.temp.partial ? 'over ' : ''}${bytesText(scan.temp.bytes)})` : ''}, listed only.` : '',
    o.chat
      ? `In total ${bytesText(reclaim)} could be freed. This check deleted nothing, and you cannot delete anything. The Disk clean-up view is shown in this chat with each project's Keep and Remove lists: the user's “Clean up now” removes everything marked Remove, with no questions (it also runs by itself once a week). Say what could go; never say it was deleted.`
      : `In total ${bytesText(reclaim)} could be freed. This check deleted nothing: to free space, press “Clean up now” in EVANI AI's Disk clean-up tab (every project in one list); it removes everything marked Remove, with no questions.`
  ]
    .filter(Boolean)
    .join('\n')
}

// Which project a folder next to the projects belongs to, by name: `Evani.Dev-test` and
// `Evani.Dev_old` belong to `Evani.Dev`; the longest matching name wins. Null: none.
export function sideOwner(name: string, projectFolders: readonly { id: string; folder: string }[]): string | null {
  const n = name.toLowerCase()
  let best: { id: string; len: number } | null = null
  for (const p of projectFolders) {
    const f = p.folder.toLowerCase()
    if (!f || n === f || !n.startsWith(f)) continue
    if (!/[-_. ]/.test(n.charAt(f.length))) continue
    if (!best || f.length > best.len) best = { id: p.id, len: f.length }
  }
  return best?.id ?? null
}

// ---- What the list covers, beside the cards (the owner, 7 Dec 2026: "Why does the disk clean-up say that I can
// remove safely 250 odd gigabytes, but my allowable delete is only just over 80") ----
// The cards are the kept check of every project (saved on disk). The list is each project's own list, which lives only
// while Evani.App runs: after a restart a project has none until a check makes one, and a delete uses its list up. So
// the two can cover different projects, and the screen says so plainly instead of showing two "safe" figures that
// disagree. Counting only: nothing here changes what may be ticked or deleted.

// One project's list as the tab has it: `scanId` null when it has none now; `readFor` the check's preview it was read
// for (so a list that is newer than the check still counts as read).
export interface ListState {
  scanId: string | null
  readFor?: string
}

export interface ListCoverage {
  projects: number // projects the check has a list for
  read: number // of those, the ones whose list the tab has read (whatever it held)
  same: number // whose list is the check's own
  newer: number // whose list is from a later look (its own check, a look after a delete)
  none: { projectId: string; name: string; reclaimBytes: number; reclaimCount: number }[] // no list now, biggest first
  checkBytes: number // Can be freed at the check
  checkCount: number
  noneBytes: number // of that, in projects with no list now
}

// The rows of the check that have a list to read (the folder was there and isn't another project's).
export const listedRows = <R extends Pick<DiskProjectRow, 'missing' | 'sameAs' | 'scanId'>>(rows: readonly R[]): R[] => rows.filter((r) => !r.missing && !r.sameAs && !!r.scanId)

// Is this project's list still to be read? Not when it is the check's own, or was read for this check already (a newer
// list, or none: Evani.App restarted since). Before 7 Dec 2026 only the first counted, so a list made after the check
// left "Reading each project's list… 0 of 35" on screen for good.
export const stillToRead = (row: Pick<DiskProjectRow, 'scanId'>, l: ListState | undefined): boolean => !l || (l.scanId !== row.scanId && l.readFor !== row.scanId)

export function listCoverage(rows: readonly Pick<DiskProjectRow, 'projectId' | 'name' | 'scanId' | 'missing' | 'sameAs' | 'reclaimBytes' | 'reclaimCount'>[], lists: Readonly<Record<string, ListState | undefined>>): ListCoverage {
  const out: ListCoverage = { projects: 0, read: 0, same: 0, newer: 0, none: [], checkBytes: 0, checkCount: 0, noneBytes: 0 }
  for (const r of listedRows(rows)) {
    out.projects++
    out.checkBytes += r.reclaimBytes || 0
    out.checkCount += r.reclaimCount || 0
    const l = lists[r.projectId]
    if (stillToRead(r, l)) continue
    out.read++
    if (l!.scanId === r.scanId) out.same++
    else if (l!.scanId) out.newer++
    else {
      out.none.push({ projectId: r.projectId, name: r.name, reclaimBytes: r.reclaimBytes || 0, reclaimCount: r.reclaimCount || 0 })
      out.noneBytes += r.reclaimBytes || 0
    }
  }
  out.none.sort((a, b) => b.reclaimBytes - a.reclaimBytes || a.name.localeCompare(b.name))
  return out
}

// "today", "yesterday", "3 days ago": when the kept check was made.
export interface DiskAllInterrupted {
  at: number // when it started
  removing: boolean
}

// What the screen says after a check was cut short by Evani.App closing (9 Dec 2026, the safe way chosen for the owner:
// the remove step never runs by itself afterwards; the one main button checks again and removes in one press).
export function interruptedText(i: DiskAllInterrupted, now: number, removeLabel = 'Check all and remove what can go'): string {
  const d = new Date(i.at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const when = `${checkWhen(i.at, now)} at ${time}`
  return i.removing
    ? `The “${removeLabel}” you started ${when} didn’t finish: Evani.App closed during it. Nothing more was removed after that, and nothing is removed by itself now. Press “${removeLabel}” to check again and remove what is marked Remove then.`
    : `The check started ${when} didn’t finish: Evani.App closed during it, so the cards are from the check before it. Check again to bring them up to date.`
}

export function checkWhen(at: number, now: number): string {
  const days = Math.floor((now - at) / 86_400_000)
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`
}

// What the note beside the cards says, or null when the list and the cards cover the same projects (or the lists are
// still being read). `listedSafe`: what is Safe to delete in the list now (the Selection card's Safe to free).
// `removeLabel`: the check button also removes (it is then the main one, shared/diskView.ts nextAction): the note names it.
export function coverageText(c: ListCoverage, listedSafe: number, checkAt: number, now: number, removeLabel?: string): string | null {
  if (!c.projects || c.read < c.projects) return null
  const when = checkWhen(checkAt, now)
  if (c.none.length) {
    // Only projects that had something to free are named; the rest are counted.
    const named = c.none.filter((x) => x.reclaimBytes > 0)
    const shown = named.slice(0, 3).map((x) => x.name)
    const more = c.none.length - shown.length
    const who = !shown.length ? countOf(c.none.length, 'project') : more > 0 ? `${shown.join(', ')} and ${countOf(more, 'other project')}` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0]
    const verb = c.none.length === 1 ? 'has' : 'have'
    return (
      `The cards are from the check ${when}: ${bytesText(c.checkBytes)} could be freed then. ` +
      `${who} ${verb} no list now (${bytesText(c.noneBytes)} of that), because Evani.App has restarted since or a delete used the list up, ` +
      `so the list below holds only ${bytesText(listedSafe)} you can tick. ` +
      (removeLabel && c.noneBytes > 0
        ? `“${removeLabel}” checks again and removes what is Safe to delete then, in one go; Check only makes every project’s list again and removes nothing.`
        : 'Check only makes every project’s list again and removes nothing.')
    )
  }
  if (c.newer && bytesText(listedSafe) !== bytesText(c.checkBytes)) {
    return `The cards are from the check ${when}: ${bytesText(c.checkBytes)} could be freed then. ${countOf(c.newer, 'project')} ${c.newer === 1 ? 'was' : 'were'} looked at again since, so the list below is newer: ${bytesText(listedSafe)} you can tick now.`
  }
  return null
}
