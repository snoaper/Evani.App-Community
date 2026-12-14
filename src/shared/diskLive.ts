// A project's check as it goes (no Electron): what src/main/diskAllCore.ts tells the tab while it walks the folders,
// and how the tab turns that into the same cards it shows when the check is over. The numbers here are only ever a
// look along the way: when the check finishes, its own result (the DiskScan) replaces them and is the one that counts.
//
//   - 'finding': the folders to walk are being worked out (nothing counted yet).
//   - 'scanning': the walk. The scanner reports each folder's size so far, so the project folder, the copies next to it
//     and the other places its jobs use count up. The kinds (screenshots, test copies...) are only known after it.
//   - 'checking': the walk is over and the kinds are sorted: they are in `classes` and `footprint` at last.
// `null` (a separate message): the check is over, however it ended (finished, stopped, failed).

import { RETENTION_CLASSES, type ClassTotal, type RetentionClass } from './diskRetention'
import type { DiskFootprint, FigureSource } from './diskAll'

export type DiskLivePhase = 'finding' | 'scanning' | 'checking'

export interface DiskLiveProgress {
  projectId: string
  phase: DiskLivePhase
  ms: number
  files: number // files counted so far, everywhere it looks
  bytes: number // space taken so far, everywhere it looks
  project: number // …in the project folder
  nextTo: number // …in the folders next to it (copies, worktrees)
  nextToCount: number
  elsewhere: number // …in the other places its jobs use
  elsewhereCount: number
  // Only from 'checking' on: the sort of the kinds so far (the same as the DiskScan's own once `ready` is left out).
  classes?: Record<RetentionClass, ClassTotal>
  // While the sort goes: the kinds whose figures in `classes` are final already, exactly the result's own (each card
  // fills in as soon as its kind is sorted; the others are zero here and still say "Counting…", as does "Can be freed":
  // `reclaimBytes` comes only with the whole sort). Sent once per kind that became ready (src/main/diskAllCore.ts
  // sortedSoFar). Left out with `classes`: every kind is sorted.
  ready?: DiskReadyKinds
  reclaimBytes?: number
  reclaimCount?: number
  footprint?: DiskFootprint
}

// A project's check as Evani.App runs it (src/main/diskCleanCore.ts scan). It belongs to Evani.App, not to the tab: the
// tab that started it may be closed, put to sleep or swapped for another project's, and the check goes on; whichever tab
// opens next reads it from the project's status and shows it as it goes (the owner, 27 Nov 2026: "Keep going in the
// background and show the result when I come back"). A second press while it runs joins it.
export interface DiskRun {
  id?: string // which check this is (a new one each time a check starts)
  startedAt: number // when it started (the tab's clock counts on from here, so the time keeps going between messages)
  removing: boolean // the owner's "Check and remove what can go": what can go is removed when the look ends
  live: DiskLiveProgress | null // the newest progress message, if any yet
}

// Where a project's check stands, by the main process's own count (src/main/diskCleanCore.ts): it rises by one with
// every change to the project's check (a check starts, a progress message, the walk ends, the check ends or fails) and
// never goes down while Evani.App runs; every status carries the mark of the newest change it includes. (Until 2 Dec 2026
// a project's own Disk clean-up tab folded statuses and progress messages by it; that tab is gone: Disk clean-up lives in
// EVANI AI only, whose view reads each project's list from its status.)
export interface DiskLiveMark {
  run: string | null // the check the change belongs to (null: none is going)
  seq: number
}

// A check that failed: kept in the project's status until the next check starts.
export interface DiskRunFailure {
  at: number
  message: string
  removing: boolean
}

// Which kinds' figures are final while a check is still sorting (`ready`): each card shows its figure as soon as its kind
// is sorted, the rest still say "Counting…". Left out: all of them (the whole sort is done) or none (no `classes` yet).
export type DiskReadyKinds = readonly RetentionClass[]

export const zeroClasses =(): Record<RetentionClass, ClassTotal> =>
  Object.fromEntries(RETENTION_CLASSES.map((c) => [c.id, { bytes: 0, count: 0, reclaimBytes: 0, reclaimCount: 0 }])) as Record<RetentionClass, ClassTotal>

// The figures the cards show while a check is going: the live walk for the totals, the kinds from this check once it has
// sorted them and else from the last one (`classesKnown: false`: neither, so those cards say they are still being counted).
// While the walk goes, the kinds' cards show the last check's figures, so what the last check sorted into a kind comes off
// the project's files, the folders next to it and the other places (as it does in the result): the cards never count the
// same space twice, and they don't jump down when the result arrives. (Before 16 Nov 2026 the project's files card showed
// the whole folder and Folders next to it the whole copies while Working copies still showed them too.)
export function liveSource(prev: FigureSource | null, p: DiskLiveProgress): { source: FigureSource; classesKnown: boolean; kindKnown: (id: string) => boolean } {
  const known = !!p.classes || !!prev
  // A kind's card is known when this check sorted it, or (no sort yet) when the last check has it.
  const partial = p.classes && p.ready ? new Set<string>(p.ready) : null
  const kindKnown = (id: string): boolean => (partial ? partial.has(id) : known)
  const last = p.classes ? null : (prev?.footprint ?? null)
  const sortedInside = last ? Math.max(0, last.folderBytes - last.projectFiles) : 0
  const footprint: DiskFootprint =
    p.footprint ??
    ({
      bytes: p.bytes,
      files: p.files,
      folderBytes: p.project,
      folderFiles: 0,
      projectFiles: Math.max(0, p.project - sortedInside),
      nextTo: { bytes: p.nextTo, files: 0, count: p.nextToCount, sorted: Math.min(p.nextTo, last?.nextTo.sorted ?? 0) },
      ...(p.elsewhereCount > 0 || p.elsewhere > 0 ? { elsewhere: { bytes: p.elsewhere, files: 0, count: Math.max(1, p.elsewhereCount), sorted: Math.min(p.elsewhere, last?.elsewhere?.sorted ?? 0), drives: '' } } : {})
    } as DiskFootprint)
  return {
    source: {
      classes: p.classes ?? prev?.classes ?? zeroClasses(),
      reclaimBytes: p.reclaimBytes ?? prev?.reclaimBytes ?? 0,
      reclaimCount: p.reclaimCount ?? prev?.reclaimCount ?? 0,
      footprint
    },
    classesKnown: known && !partial,
    kindKnown
  }
}

// The words for a phase with nothing to count yet (null: the walk, whose line counts what it has seen so far).
export const livePhaseText = (p: Pick<DiskLiveProgress, 'phase' | 'files'>): string | null =>
  p.phase === 'finding' ? 'Looking at the folders…' : p.phase === 'checking' ? 'Working out what can go…' : p.files ? null : 'Starting the check…'

// Is a check going? Any of: the tab's own press is waiting for its answer, the main process says the project is busy, or
// progress is arriving. All three end when the check does, on finishing, stopping and failing alike.
// `run`: the check Evani.App is running for the project (DiskStatus.run), which goes on whether or not the tab is open.
export const isChecking = (s: { working?: string; busy?: boolean; live?: unknown; run?: unknown }): boolean =>
  s.working === 'scan' || s.working === 'remove' || !!s.live || !!s.run || (!!s.busy && s.working !== 'delete')

// How long a check has been going, by the tab's own clock from when it started (so the time keeps counting between
// progress messages, and after the tab is opened again), never less than the newest message says.
export const runMs = (run: Pick<DiskRun, 'startedAt'> | null | undefined, live: Pick<DiskLiveProgress, 'ms'> | null | undefined, now: number): number =>
  Math.max(live?.ms ?? 0, run ? Math.max(0, now - run.startedAt) : 0)
