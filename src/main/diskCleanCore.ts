// Disk clean-up, the app side without Electron (diskClean.ts wires it in): the per-project record
// (first seen, last check, what was removed by itself), checks (a scan counts as a check), deletes that
// must name the preview they were picked from and be confirmed, the screenshot clear-out, "Remove what can go by
// itself" (on the timer: only what is on record, autoRemove; on a check the owner starts himself: also what
// Evani.App can tell it made before the record existed, removeFound). Every project is shown and checked from EVANI
// AI's Disk clean-up only (2 Dec 2026); the "time to check" card a project's chat used to get is gone, and an old one
// still saved in a chat draws nothing (ChatMessages.tsx). Tests: tests/diskClean.test.mjs (fake clocks, temp folders).

import fs from 'node:fs'
import path from 'node:path'
import {
  DISK_EXTERNAL_REMOVAL_READY,
  DISK_EXTERNAL_COMPILER_READY,
  DISK_NEW_REMOVAL_READY,
  autoRemovable,
  effectiveDiskSettings,
  externalTotals,
  ownerCheckRemovable,
  archiveAutoRemovable,
  confirmedIds,
  leftReasons,
  removableNow,
  scanSummaryText,
  totals,
  type DeleteAnswer,
  type DeleteResult,
  type DiskItem,
  type DiskRecord,
  type DiskStatus,
  type DiskScan,
  type DiskSettings
} from '../shared/diskRetention'
import { ARCHIVE_LOOK_MS, type ArchiveMode } from '../shared/diskVersions'
import { moveLegacyFolders } from './evaniMoveCore'
import { type RemoveHooks } from './diskRemoveHooks'
import { ENGINE_PLACE_ID, WORK_PLACE_ID, deleteItems, expireShots, groupsOf, jobsRefusal, listRunning, otherRootAt, scanProject, type JobAround, type JobSeen, type ScanOptions, type ShotSweep } from './diskScanCore'
import type { DiskFootprint } from '../shared/diskAll'
import type { DiskLiveMark, DiskLiveProgress, DiskRun, DiskRunFailure } from '../shared/diskLive'
import { deleteVersions, findVersions } from './diskPlacesCore'
import { decideExternal, deleteExternal, externalRefusal, findExternal, type ExternalDeps, type ExternalHomes } from './diskExternalCore'
import { EXT_WHY } from '../shared/diskExternal'
import { COPY_IDLE_SETTLED_MS, decideCopies, listCopies, recoverAsides, removeCopies, type CopyLooks, type GitRun } from './diskCopiesCore'
import type { VersionsLook } from './diskAllCore'
import { sizeKey } from './diskFastScanCore'
import { heldBytesSince, recoveryIdentity } from './diskHoldCore'
import { noteSpace, removalNotes, type RemovalNotes, type RemovedPlace } from './diskRemovedCore'
import { realSpace, volumeNameOf } from './diskVolumesCore'
import { firmUp } from './diskFirmCore'
import { decideItem, keptAtDelete, weeklySkip } from '../shared/diskDecide'
import { readLedger } from './diskLedgerCore'
import { LINKED_REASON, projectReferences } from './diskReferencesCore'
import { planLeftBehind, planTeardown, writeTeardown, type TeardownAsk, type TeardownWritten } from './jobTeardownCore'
import { sweepRemovable } from '../shared/diskVerdict'
import type { RemovedHow } from '../shared/diskRemoved'
import { madeFor, pruneMade, readMade } from '../../scripts/fileRecord.mjs'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { anyOrigin, assignedBeforeRegister, plainMergedCopy, compilerProtected, independentProject, inAssignedCopy, outputJobHolds, settledCopy, storageGit, touchesKeep, type StorageDiscovery } from './storageInventoryCore'
import { retireBuild } from './storageRetireCore'
import { REBUILDABLE_IDLE_MS } from './storageWorkerCore'

// What "Remove what can go by itself" did for one project (autoRemove).
export interface AutoRemoved {
  removed: number
  freed: number
  skipped: { id: string; why: string; freed?: number }[] // (`freed`: what went of a thing kept in part)
  // The owner's check (removeFound): each item that went, its full path and the size the delete counted (the phone's
  // Clean Up report, src/shared/phoneCleanup.ts). Absent elsewhere.
  gone?: { path: string; bytes: number }[]
  // Why nothing was removed from this project at all, when that wasn't simply "nothing was ready" (its list is too old,
  // it changed since, the removal failed). The owner's check of every project names it (7 Dec 2026).
  notDone?: string
  // The owner's check: the size of what it meant to remove but a delete-time check kept (`skipped`), for the line.
  leftBytes?: number
}

// What the end of one job did for what that job made (jobEnded): what the record was told, and what went.
export interface JobEndTidy extends TeardownWritten {
  removed: number
  freed: number
  skipped: { id: string; why: string }[]
}

// What one retention pass did for a project (tidyVersions).
export interface VersionsTidy {
  mode: 'manual' | 'auto'
  waiting: number // older versions left for review (Manual review), or not removed (Automatic)
  waitingBytes: number
  removed: number
  freed: number
  skipped?: string // why nothing was looked at or removed this time
}

export interface DiskProject {
  id: string
  path: string
}

export interface DiskCleanDeps {
  file: string // where the records are kept (userData/disk-clean.json)
  now: () => number
  settings: () => DiskSettings
  removalReady?: boolean // test hook: the new removal's switch (default DISK_NEW_REMOVAL_READY in diskRetention.ts: off)
  // Test hook: the second switch, for removing by itself outside Evani.App's own folders (default
  // DISK_EXTERNAL_REMOVAL_READY: off). Such a removal needs both switches.
  externalReady?: boolean
  externalCompilerReady?: boolean
  projects: () => DiskProject[] // the user's projects (EVANI AI's own is left out)
  changed?: (projectId: string) => void // EVANI AI's tab should read this project's list again
  busy?: (projectId: string) => Promise<boolean> // the project still has a job going: its screenshots are not cleared (an error counts as busy)
  scanDeps?: ScanOptions // sizes: the fast scanner (diskFastScanCore.ts), when there is one
  // The overview's check for this one project (diskAllCore.ts scanProject): the whole folder and the
  // folders next to it, with the same figures as the overview. It hands its preview over with adopt.
  // Null: it couldn't (the overview's own check covered it, or no folder); the last preview is used.
  fullScan?: (projectId: string) => Promise<DiskScan | null>
  // A light look at a project's older versions (diskAllCore.ts versionsLook), for the retention.
  versionsLook?: (projectId: string, o: { reuseSizes?: boolean }) => Promise<VersionsLook | null>
  log?: (line: string) => void
  // The folders Disk clean-up may clean, as real paths (diskContainCore.ts allowedRoots: every project's folder, the
  // working copies git lists for them, Evani.App's work folder and the data folder). None given: each project's own
  // folder alone. Nothing outside them is ever deleted.
  allowed?: () => readonly string[]
  // Is the job that made something unfinished, on hold or settled? (the record's job; `topic`: the least settled job
  // on its topic or request). Read by diskJobsCore.ts from the Threads tab's facts.
  jobState?: (projectId: string, job: string, topic?: boolean) => JobSeen
  // Does a job that is unfinished or on hold work in this folder or file? (what such a job uses always stays)
  jobUses?: (projectId: string, abs: string) => boolean
  projectOpen?: (projectId: string) => boolean | null
  // Was a job that is unfinished or on hold working at that moment? ('unknown': the jobs couldn't be read.)
  // Without all three of these nothing is ever removed by itself: no timer, no clear-out, no press removes anything.
  // (`until`: at any moment from `at` to `until`.)
  jobAround?: (projectId: string, at: number, abs: string, until?: number) => JobAround
  // Read every project's jobs again, so the three questions above answer from how the jobs stand now (the app:
  // diskClean.ts readJobs, when its reading is over a minute old). Asked before each project's look that may remove
  // by itself and again right before anything goes (the final look, F5). When it fails, nothing goes that time.
  rereadJobs?: () => Promise<void>
  rereadNow?: () => Promise<void>
  // A check the owner started removed these by itself: the all-projects overview brings its row in step
  // (diskAllCore.ts settle) and hands back the project's new breakdown.
  settled?: (projectId: string, scan: DiskScan, gone: readonly DiskItem[]) => DiskFootprint | null
  // What a project may clean outside the folders above (diskExternalCore.ts ExternalHomes: its own-named places, what
  // its record proves a step made, the temp folder), as it stands now. Null, or not given: nothing outside ever goes.
  owned?: (projectId: string) => Promise<ExternalHomes | null> | ExternalHomes | null
  extDeps?: ExternalDeps // tests: a fixture folder standing for the whole PC
  // The jobs whose own lists of files name a path (diskLinkCore.ts): for what no note names.
  jobsOf?: (projectId: string, abs: string) => readonly string[]
  workBase?: string | null // Evani.App's own work folder (a place of its own in the check)
  recordRoots?: () => readonly string[] // the checkouts whose records say what is in the work folder
  env?: Record<string, string | undefined>
  copiesGit?: GitRun // tests
  // Where what each look found in a working copy is kept between checks (diskCopiesCore.ts copyLooksStore: a file in
  // the data folder, so a restart doesn't forget it). Not given: kept while this process runs.
  copyLooks?: CopyLooks
  // The file where what goes from Evani.App's own places (its work folder, its engines) is written down
  // (userData/disk-removed.jsonl). What goes from a project is written in that project's own `.evani` folder
  // (diskRemovedCore.ts). Not given: nothing of those places goes by itself.
  placesRemoved?: string
  // A drive's free space (diskVolumesCore.ts realSpace), measured before and after each delete so the result and the
  // list of what was removed show what it really freed beside the estimate. Null: it couldn't be read. Not given: the
  // real one.
  space?: (p: string) => { total: number; free: number } | null
}

// How old a list may be for a press to remove from it without ticking: the time one check of every project may take.
export const PREVIEW_FRESH_MS = 30 * 60_000

const emptyResult = (): DeleteResult => ({ deleted: [], skipped: [], freed: 0 })
const archiveOf = (items: readonly DiskItem[]): { count: number; bytes: number } => {
  const t = totals(items.filter((i) => i.cls === 'archive')).classes.archive
  return { count: t.reclaimCount, bytes: t.reclaimBytes }
}

export type { DeleteAnswer, DiskStatus }

export function createDiskClean(given: DiskCleanDeps) {
  // Every path reads settings through the gate: while the new removal is not ready, autoRemove and the screenshot
  // clear-out's own setting both read as off, so nothing is removed without the owner's own tick.
  const d: DiskCleanDeps = { ...given, settings: () => effectiveDiskSettings(given.settings(), given.removalReady) }
  const removalReady = given.removalReady ?? DISK_NEW_REMOVAL_READY
  // Removing by itself outside Evani.App's own folders needs the second switch as well (diskRetention.ts).
  // (Not the owner's press of "Check and remove what can go": that is his word, as his tick is: removeFound.)
  const externalReady = removalReady && (given.externalReady ?? DISK_EXTERNAL_REMOVAL_READY)
  const externalCompilerReady = removalReady && given.externalReady !== false &&
    (given.externalCompilerReady ?? DISK_EXTERNAL_COMPILER_READY)
  let saidShotsOff = false
  let records: Record<string, DiskRecord> = {}
  try {
    const raw = JSON.parse(fs.readFileSync(d.file, 'utf8'))
    if (raw && typeof raw.projects === 'object') records = raw.projects
  } catch {
    // First run, or unreadable: start fresh (it only holds times).
  }
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(d.file), { recursive: true })
      const tmp = `${d.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ projects: records }, null, 2))
      fs.renameSync(tmp, d.file)
    } catch (e) {
      d.log?.(`disk clean-up: couldn't save its records (${(e as Error).message})`)
    }
  }
  const record = (projectId: string): DiskRecord => {
    let r = records[projectId]
    if (!r) {
      r = records[projectId] = { firstSeen: d.now() }
      save()
    }
    return r
  }
  const scans = new Map<string, DiskScan>()
  // When each project's list was handed in (by its own check, or by the check of every project). A list stays in
  // memory for as long as Evani.App runs, and a press whose own check could not run is answered with it: nothing is
  // ever removed by itself from one older than PREVIEW_FRESH_MS (second safety check, S7).
  const storedAt = new Map<string, { id: string; at: number }>()
  const keep = (projectId: string, scan: DiskScan): void => {
    scans.set(projectId, scan)
    storedAt.set(projectId, { id: scan.id, at: d.now() })
  }
  const looked = new Map<string, number>() // the last look at a project's older versions (tidyVersions)
  // One job at a time per project (a check, a delete or the clear-out).
  const locks = new Map<string, Promise<unknown>>()
  const busy = new Set<string>()
  // The check going for each project (api.scan), and the last that failed (until the next starts). They live here, in
  // Evani.App, never in the tab: the tab that started a check may be closed, asleep or another project's by the time it
  // ends, and whichever tab opens reads the check from status() (shared/diskLive.ts DiskRun). Before 27 Nov 2026 only the
  // pressing tab knew a check was going, so leaving the project showed empty counts as if it had stopped.
  const runs = new Map<string, DiskRun & { promise: Promise<DiskScan> }>()
  const failures = new Map<string, DiskRunFailure>()
  // Each project's count of changes to its check (shared/diskLive.ts DiskLiveMark): a check starting, each progress
  // message, the check ending or failing. Every status and progress message carries it, so the tab keeps the newer.
  // (One count for every project, starting from the clock when Evani.App starts, so it keeps rising across a restart.)
  const marks = new Map<string, number>()
  const firstMark = d.now()
  let lastMark = firstMark
  const bump = (projectId: string): number => {
    marks.set(projectId, ++lastMark)
    return lastMark
  }
  let runCount = 0
  const exclusive =<T>(projectId: string, job: () => Promise<T>): Promise<T> => {
    const before = locks.get(projectId) ?? Promise.resolve()
    const run = before.catch(() => {}).then(async () => {
      busy.add(projectId)
      d.changed?.(projectId)
      try {
        return await job()
      } finally {
        busy.delete(projectId)
        d.changed?.(projectId)
      }
    })
    locks.set(projectId, run)
    return run
  }
  const project = (projectId: string): DiskProject => {
    const p = d.projects().find((x) => x.id === projectId)
    if (!p) throw new Error('That project isn’t in Evani.App.')
    return p
  }
  const deps = (projectId?: string): ScanOptions => ({
    ...d.scanDeps,
    now: d.scanDeps?.now ?? d.now,
    ...(d.allowed ? { allowed: d.allowed() } : {}),
    ...(d.jobState && projectId ? { jobState: (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) } : {}),
    ...(d.jobUses && projectId ? { jobUses: (abs: string) => d.jobUses!(projectId, abs) } : {}),
    ...(d.jobAround && projectId ? { jobAround: (at: number, abs: string, until?: number) => d.jobAround!(projectId, at, abs, until) } : {}),
    ...(d.jobsOf && projectId ? { jobsOf: (abs: string) => d.jobsOf!(projectId, abs) } : {}),
    ...(d.workBase ? { workBase: d.workBase, recordRoots: d.recordRoots?.() ?? [] } : {}),
    ...(d.env ? { env: d.env } : {})
  })
  // Can Evani.App ask who still needs something? Only then may anything go without the owner's own tick.
  const canAsk = !!(d.jobState && d.jobUses && d.jobAround)
  let saidCantAsk = false
  const cantAsk = (what: string): void => {
    if (saidCantAsk) return
    saidCantAsk = true
    d.log?.(`disk clean-up: ${what} removed nothing by itself: who still needs what can’t be asked here`)
  }
  // The jobs as they stand now, before anything goes by itself (the final look, 12 Nov 2026, F5). The readings a
  // look sorted by can be minutes old by the time something goes: the owner's check of every project takes minutes,
  // and the timer read the jobs once before it looked at its first project. False: they couldn't be read again, so
  // nothing goes by itself this time.
  const JOBS_NOT_REREAD_WHY = 'The jobs couldn’t be read again, so nothing was removed by itself: check again'
  const jobsAgain = async (fresh = false): Promise<boolean> => {
    try {
      await (fresh && d.rereadNow ? d.rereadNow() : d.rereadJobs?.())
      return true
    } catch (e) {
      d.log?.(`disk clean-up: the jobs couldn't be read again (${(e as Error).message}), so nothing goes by itself this time`)
      return false
    }
  }
  // Shared by automatic archive cleanup and the owner's action. Recheck
  // actual ownership, explicit Keep and every enclosing expiry even when
  // the original preview has been sitting open. Errors keep the item.
  const cacheCurrent = async (p: DiskProject, item: DiskItem): Promise<boolean> => {
    try {
      if (!canAsk || !(await jobsAgain(true)) || records[p.id]?.kept?.includes(item.id)) return false
      if (project(p.id).path !== p.path || d.jobUses!(p.id, item.path)) return false
      if (d.jobAround!(p.id, item.newest, item.path) === 'unknown' || item.jobsMore) return false
      if ([...(item.jobs ?? []), ...(item.job ? [item.job] : [])].some(j => d.jobState!(p.id, j) === 'open')) return false
      if (d.allowed && otherRootAt(item.path, p.path, d.allowed())) return false
      const ledger = await readLedger(p.id === WORK_PLACE_ID ? d.recordRoots?.() ?? [] : [p.path], { env: d.env, strict: true })
      if (ledger.facts(item.path) && decideItem(item, {
        now: d.now(), ledger: ledger.facts, jobOpen: id => d.jobState!(p.id, id) !== 'ended'
      }).verdict !== 'delete') return false
      const held = await projectReferences(p.id, p.path, [item])
      return !held.has(item.id) && !records[p.id]?.kept?.includes(item.id)
    } catch { return false }
  }
  // Which of these a job needs NOW (id -> why it stays): each is asked the same questions as at the look, from the
  // jobs as they were just read (diskScanCore.ts jobsRefusal). Working copies and things outside ask theirs as they
  // go (diskCopiesCore.ts removeCopies, diskExternalCore.ts deleteExternal). `ticked`: the owner ticked them himself.
  // (`ticked` as a function: asked item by item; the sweep answers 'waited' for what a keep has run out on.)
  const heldNow = (projectId: string, items: readonly DiskItem[], ticked: boolean | ((it: DiskItem) => boolean | 'waited') = false): Map<string, string> => {
    const ask = {
      jobState: d.jobState ? (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) : undefined,
      jobUses: d.jobUses ? (abs: string) => d.jobUses!(projectId, abs) : undefined,
      jobAround: d.jobAround ? (at: number, abs: string, until?: number) => d.jobAround!(projectId, at, abs, until) : undefined,
      now: (d.scanDeps?.now ?? d.now)()
    }
    const out = new Map<string, string>()
    for (const it of items) {
      // (Decided Remove by its age or its job's record where nothing proved which job made it, SAFE-52: asked as the
      // sweep asks what its wait ran out on ('waited'): its job open or on hold now, a job working in it now, and a job
      // that is paused, on hold or not finished NOW and was working when it was made keep it; jobs that can't be read keep
      // it; a job that left the list or can't be placed does not (the untraceable backlog the owner let Evani.App decide).
      // The job's state can change between the check and the delete, so this is asked right before it goes. Review of 10
      // Dec 2026, finding 1. Only the owner's own tick (`true`) answers more.)
      const asked = typeof ticked === 'function' ? ticked(it) : ticked
      const why = jobsRefusal(it, ask, it.aged === true && asked !== true ? 'waited' : asked)
      if (why) out.set(it.id, why)
    }
    return out
  }
  const copyDeps = (projectId: string, root: string) => {
    let ownCopies: string | null = null
    try {
      ownCopies = path.join(devWorkRoot(root, d.env ?? process.env), 'copies')
    } catch {
      // No work folder for it.
    }
    return {
      git: d.copiesGit,
      ...(d.copyLooks ? { looks: d.copyLooks } : {}),
      allowed: d.allowed ? d.allowed() : null,
      jobState: d.jobState ? (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) : undefined,
      jobUses: d.jobUses ? (abs: string) => d.jobUses!(projectId, abs) : undefined,
      jobAround: d.jobAround ? (at: number, abs: string, until?: number) => d.jobAround!(projectId, at, abs, until) : undefined,
      ownCopies,
      env: d.env,
      log: d.log
    }
  }

  // What the project may clean outside the folders with a check of their own, as it stands now (null: nothing).
  const homesOf = async (projectId: string): Promise<ExternalHomes | null> => {
    try {
      return (await d.owned?.(projectId)) ?? null
    } catch (e) {
      d.log?.(`disk clean-up: ${projectId}: its places outside couldn't be read (${(e as Error).message}), so nothing there goes`)
      return null
    }
  }
  // The outside guard for one project's older versions (diskPlacesCore.ts deleteVersions).
  const ownedBy =
    (homes: ExternalHomes | null) =>
    (abs: string): string | null =>
      homes ? externalRefusal(abs, homes, d.extDeps ?? {}) : EXT_WHY.notOwned

  // The list of what was removed (diskRemovedCore.ts), for one run of removals: every thing is written down right
  // before it goes, in its project's own `.evani` folder (Evani.App's own places: the data folder's file). Without
  // the owner's own tick (`how` is anything but 'tick') nothing goes that could not be written down.
  const notesFor = (p: DiskProject, how: RemovedHow, items: readonly DiskItem[]): RemovalNotes => {
    const place: RemovedPlace | null = p.id === WORK_PLACE_ID || p.id === ENGINE_PLACE_ID ? (d.placesRemoved ? { file: d.placesRemoved } : null) : { root: p.path }
    return removalNotes(place, how, items, d.now, how !== 'tick')
  }

  // Delete these items of a preview, each through its own kind's delete-time checks: older versions
  // (diskPlacesCore.ts), working copies (diskCopiesCore.ts: git is asked again about each), what was made outside the
  // project folder (diskExternalCore.ts: the outside guard is asked again about each), everything else
  // (diskScanCore.ts deleteItems). Used by a confirmed delete and by a check the owner started.
  // `byItself`: the owner's press of "Check and remove what can go" (7 Dec 2026: everything Safe to delete goes, as if he
  // had ticked each). It is his word for each item, so nothing stays only because it waits for a tick (a retention
  // policy pick, an old screenshot in `.evani/shots`: the check made those Safe to delete), but every delete-time check
  // of a removal by itself still runs: the jobs read again first, each item asked about its jobs as they stand now (a
  // job stopped, on hold, gone from the list unfinished or not placed keeps it), the stricter looks at working copies
  // and at things outside the project, and each written down before it goes.
  // `weekly`: the weekly automatic run (SAFE-52): the same checks as the press, written down as the weekly run's, and
  // never a project's .evani/shots (deleteItems `auto`: the second lock; removeFound leaves the rest of weeklySkip out).
  const removePicked = async (p: DiskProject, scan: DiskScan, picked: readonly string[], byItself = false, hooks?: RemoveHooks, weekly = false): Promise<DeleteResult> => {
    const projectId = p.id
    // Re-read the graph at the point of action. The prior check can be
    // minutes old, and a dependency may have appeared since then.
    const requested = new Set(picked)
    const candidates = scan.items.filter(i => requested.has(i.id))
    const linked = await projectReferences(p.id, p.path, candidates)
    const refused = new Map([...linked].map(id => [id, LINKED_REASON]))
    if (byItself) {
      try {
        const ledger = await readLedger(projectId === WORK_PLACE_ID ? d.recordRoots?.() ?? [] : [p.path], { env: d.env, strict: true })
        const kept = new Set(records[projectId]?.kept ?? [])
        for (const i of candidates) {
          if (!kept.has(i.id) && !ledger.facts(i.path)) continue
          const current = decideItem(i, {
            now: d.now(), ledger: ledger.facts, kept,
            jobOpen: id => ['held', 'open'].includes(d.jobState!(projectId, id))
          })
          if (current.verdict === 'keep') refused.set(i.id, current.reason)
        }
      } catch {
        return { deleted: [], skipped: picked.map(id => ({ id, why: 'The current file register could not be verified' })), freed: 0 }
      }
    }
    picked = picked.filter(id => !refused.has(id))
    const archive = new Set(scan.items.filter((i) => i.cls === 'archive').map((i) => i.id))
    const copies = new Set(scan.items.filter((i) => i.cls === 'copy').map((i) => i.id))
    const external = new Set(scan.items.filter((i) => i.cls === 'external').map((i) => i.id))
    let rest = picked.filter((id) => !archive.has(id) && !copies.has(id) && !external.has(id))
    const older = picked.filter((id) => archive.has(id))
    // By itself (the owner's press): the jobs are read again first, and each plain thing is asked about its jobs
    // again as they stand now; one a job needs again stays, saying why (F5). Ticked by the owner: what its own job
    // needs again (unfinished, on hold, or working in it) stays too, as for a working copy or a thing outside; the
    // rest is his word.
    if (byItself && !(await jobsAgain())) return { deleted: [], skipped: picked.map((id) => ({ id, why: JOBS_NOT_REREAD_WHY })), freed: 0 }
    const plain = new Set(rest)
    // (The press asks every question about jobs a removal by itself asks: work the owner stopped or put on hold, a job
    // that left the list of threads unfinished, one Evani.App can't place, keep what they made, and the result names it.)
    // (The press asks what the check asked: an item Safe to delete because its hold ran out is asked as the sweep asks
    // it, 'waited'; diskFirmCore.ts pressRefusal. One rulebook, so the press keeps only what really changed.)
    const heldByJobs = heldNow(projectId, scan.items.filter((i) => plain.has(i.id)), byItself ? (i) => (i.waited ? 'waited' : false) : true)
    rest = rest.filter((id) => !heldByJobs.has(id))
    // (Each with its newest change when this list was made: one that changed since stays.)
    const asOf = new Map(scan.items.map((i) => [i.id, i.newest]))
    const notes = notesFor(p, weekly ? 'weekly' : byItself ? 'press' : 'tick', scan.items)
    // The project's drive's free space, before and after (the result and the list of what was removed show it).
    const freeNow = (): number | null => {
      try {
        return (d.space ?? realSpace)(p.path)?.free ?? null
      } catch {
        return null
      }
    }
    const freeBefore = freeNow()
    // (Each remover reports its own items to `hooks` as they end; the one list below is a plain copy, so none counts twice.)
    // (`auto` is for what Evani.App removes on its own: the owner's press is his word, like his tick, so an old
    // screenshot in `.evani/shots` marked Safe to delete goes with it.)
    const first = rest.length ? await deleteItems(p.path, rest, {
      ...deps(projectId), log: d.log, asOf, notes, auto: weekly, hooks,
      expectedCaches: new Set(scan.items.filter(i => i.rebuild).map(i => i.id)),
      checkedClones: new Set(scan.items.filter(i => i.hadGit).map(i => i.id)),
      currentCache: async (id, abs) => {
        const item = scan.items.find(i => i.id === id && i.path === abs && i.rebuild === 'cargo')
        return !!item && await cacheCurrent(p, item)
      }
    }) : emptyResult()
    const result: DeleteResult = { deleted: [...first.deleted], skipped: [...first.skipped], freed: first.freed }
    for (const [id, why] of refused) result.skipped.push({ id, why })
    for (const [id, why] of heldByJobs) result.skipped.push({ id, why })
    const add = (r: DeleteResult) => {
      result.deleted.push(...r.deleted)
      result.skipped.push(...r.skipped)
      result.freed += r.freed
    }
    const ext = picked.filter((id) => external.has(id))
    const outside = ext.length > 0 || older.some((id) => scan.items.find((i) => i.id === id)?.byGuard)
    const homes = outside ? await homesOf(projectId) : null
    if (older.length) add(await deleteVersions(scan, older, {
      hooks, running: d.scanDeps?.running ?? listRunning, git: d.scanDeps?.git, log: d.log,
      allowed: d.allowed ? d.allowed() : null, env: d.env, owned: ownedBy(homes), notes, current: it => cacheCurrent(p, it),
      ...(d.projectOpen ? { open: async () => d.projectOpen!(projectId) !== false } : {}),
      ...(d.jobUses ? { uses: (abs: string) => d.jobUses!(projectId, abs) } : {})
    }))
    if (ext.length) {
      // (The owner's press, outside: his word, as his tick is, through the stricter outside look of a removal by itself.)
      add(
          await deleteExternal(scan, ext, {
            homes,
            running: d.scanDeps?.running ?? listRunning,
            now: (d.scanDeps?.now ?? d.now)(),
            byItself,
            ...(byItself ? { press: true } : {}),
            jobState: d.jobState ? (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) : undefined,
            jobUses: d.jobUses ? (abs: string) => d.jobUses!(projectId, abs) : undefined,
            jobAround: d.jobAround ? (at: number, abs: string, until?: number) => d.jobAround!(projectId, at, abs, until) : undefined,
            extDeps: d.extDeps,
            env: d.env,
            log: d.log,
            born: d.scanDeps?.born,
            notes,
            hooks
          })
        )
    }
    let wc = picked.filter((id) => copies.has(id))
    // (The press: each copy is asked about its jobs as they stand now, as a plain thing is: one a job that is unfinished,
    // on hold or can't be ruled out may need stays, saying why; until 7 Dec only its tick box kept such a copy.)
    if (byItself && wc.length) {
      const set = new Set(wc)
      const heldCopies = heldNow(projectId, scan.items.filter((i) => set.has(i.id)), (i) => (i.waited ? 'waited' : false))
      for (const [id, why] of heldCopies) result.skipped.push({ id, why })
      wc = wc.filter((id) => !heldCopies.has(id))
    }
    // (The press: a copy the check made Safe to delete does not wait for a tick, and one the retention policy found saved
    // on a branch gets the same fresh look as on his tick; every other look of a removal by itself still runs.)
    if (wc.length) add(await removeCopies(scan, wc, { hooks, ...copyDeps(projectId, p.path), now: d.scanDeps?.now ?? d.now, running: d.scanDeps?.running ?? listRunning, byItself, ...(byItself ? { press: true } : {}), notes }))
    const freeAfter = freeBefore === null ? null : freeNow()
    if (freeBefore !== null && freeAfter !== null) {
      let volume = ''
      try {
        volume = volumeNameOf(p.path)
      } catch {
        volume = path.parse(p.path).root
      }
      result.space = { volume, before: freeBefore, after: freeAfter }
      if (notes.place && result.deleted.length) noteSpace(notes.place, notes.written?.() ?? [], result.space)
    }
    notes.done?.() // (the list's file is closed and cut back once the run is over)
    return result
  }

  // One run of removal by itself: the moment (for "Recently removed"), which of what a look lists may go, and whether
  // it is the sweep. The sweep looks at every working copy git lists (not only those on record) and lets what a keep
  // has run out on go without a tick (shared/diskVerdict.ts sweepRemovable; diskScanCore.ts jobsRefusal 'waited').
  interface ByItself {
    how: RemovedHow
    pick: (i: DiskItem) => boolean
    sweep?: boolean
    jobScratch?: ReadonlySet<string>
    stop?: () => boolean
    currentScratch?: (item:DiskItem)=>Promise<boolean>
    scratchRemoved?: (id:string, bytes:number)=>void
  }
  // What the end-of-job look is told: the jobs as they stand now, for one project.
  const teardownAsk = (projectId: string): TeardownAsk => ({ now: d.now(), ...(d.jobState ? { jobState: (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) } : {}), settings: d.settings(), ...(d.env ? { env: d.env } : {}) })
  const isPlace = (id: string): boolean => id === WORK_PLACE_ID || id === ENGINE_PLACE_ID

  // "Remove what can go by itself" on Evani.App's own timer (Settings; the owner's choice of 11 Nov 2026: on): after
  // a job ends and every few hours, what a look sorts as "can go" is removed without a click, but ONLY what has a
  // written record of who made it (the record this code keeps) and whose category allows it
  // (shared/diskRetention.ts autoRemovable). So nothing from before the record existed ever goes this way: the
  // working copies already merged, old builds in the work folder and anything else Evani.App can only tell by its
  // place are listed with their sizes, and go by themselves only once the owner starts a check himself
  // (removeFound). Never unknown origin, never something only listed, never anything whose own job is unfinished or
  // on hold, or can't be placed (looked up item by item, so one busy helper doesn't hold a whole project's
  // clean-up; and nothing at all where the three questions about jobs can't be asked: canAsk). Each item goes through
  // the same delete-time checks as a confirmed delete. Old screenshots keep their own clear-out and setting
  // (sweepShots). A place with nothing on record is not even looked at. `only`: just that project.
  const goByItself = async (only: string | undefined, m: ByItself): Promise<Record<string, AutoRemoved>> => {
    const out: Record<string, AutoRemoved> = {}
    const s = d.settings()
    if (!s.autoRemove) return out
    if (!canAsk) {
      cantAsk('the timer')
      return out
    }
    const listed = await (d.scanDeps?.running ?? listRunning)().catch(() => null)
    if (!listed) return out // which programs are running couldn't be read: nothing goes
    for (const p of d.projects()) {
      if ((only && p.id !== only) || !p.path || !fs.existsSync(p.path)) continue
      if (p.id === ENGINE_PLACE_ID) continue // an engine never goes by itself
      // Only what is on record can go: with no record there is nothing to look for.
      const recordRoots = p.id === WORK_PLACE_ID ? (d.recordRoots?.() ?? []) : [p.path]
      if (!m.sweep && !recordRoots.some((r) => readMade(r).size > 0)) continue
      try {
        out[p.id] = await exclusive(p.id, async (): Promise<AutoRemoved> => {
          const o = { ...deps(p.id), running: async () => listed, log: d.log }
          // (The jobs as they stand now: by this project the timer's first reading can be minutes old. F5.)
          if (!(await jobsAgain())) return { removed: 0, freed: 0, skipped: [] }
          const scan = await scanProject(p.id, p.path, s, { ...o, jobScratch: m.jobScratch })
          const place = p.id === WORK_PLACE_ID
          // Its working copies that are on record, from git's own list (a light look: their sizes are measured
          // only if they go). One git lists but no record names is not asked about here at all.
          let copies: DiskItem[] = []
          if (!place && scan.git && !m.jobScratch) {
            const made = readMade(scan.root)
            await recoverAsides(scan.root, d.copiesGit, d.log, d.env ?? process.env).catch(() => []) // (an interrupted clean-up's copy: put back first)
            const found = await listCopies(scan.root, d.copiesGit)
            if (!m.sweep) found.copies = found.copies.filter((c) => !!madeFor(made, scan.root, c.path, d.env ?? process.env))
            if (found.copies.length) copies = await decideCopies(p.id, scan.root, found, { ...copyDeps(p.id, p.path), now: (d.scanDeps?.now ?? d.now)(), running: listed, sizes: null, made })
          }
          // (Never here what is outside the folders with a check of their own: that has its own guard and switch, below.)
          const proposed = [...scan.items, ...copies].filter((i) => !i.byGuard && !i.external && m.pick(i))
          // A fast timer must respect the same Keep, ownership and expiry
          // evidence as the all-projects check. A damaged registry blocks it.
          const ledger = proposed.length ? await readLedger(recordRoots, { env: d.env, strict: true }) : null
          const kept = new Set(records[p.id]?.kept ?? [])
          for (const id of await projectReferences(p.id, p.path, proposed)) kept.add(id)
          const due = proposed.filter(i => !kept.has(i.id) && (!ledger?.facts(i.path) ||
            decideItem(i, { now: d.now(), ledger: ledger.facts, kept, jobOpen: id => d.jobState!(p.id, id) !== 'ended' }).verdict === 'delete'))
          const result = emptyResult()
          // And again right before anything goes (the look itself takes a while): each plain thing is asked about
          // its jobs as they stand now, and one a job needs again stays (F5). Copies and things outside ask theirs.
          if (due.length && !(await jobsAgain(!!m.jobScratch))) return { removed: 0, freed: 0, skipped: due.map((i) => ({ id: i.id, why: JOBS_NOT_REREAD_WHY })) }
          // (`only`: asked for one project, which is what happens right after its jobs end.)
          const notes = notesFor(p, m.how, due)
          const heldByJobs = heldNow(p.id, due.filter((i) => i.cls !== 'copy'), m.sweep ? (i) => (i.tickOnly ? 'waited' : false) : false)
          for (const [id, why] of heldByJobs) result.skipped.push({ id, why })
          const plain = due.filter((i) => i.cls !== 'copy' && !heldByJobs.has(i.id))
          if (plain.length) {
            const r = await deleteItems(p.path, plain.map((i) => i.id), {
              ...o, auto: true, asOf: new Map(plain.map((i) => [i.id, i.newest])), notes,
              running: d.scanDeps?.running ?? listRunning,
              expectedCaches: new Set(plain.filter(i => i.rebuild).map(i => i.id)),
              checkedClones: new Set(plain.filter(i => i.hadGit).map(i => i.id)),
              currentCache: async (id, abs) => {
                const item = plain.find(i => i.id === id && i.path === abs && i.rebuild === 'cargo')
                return !!item && d.settings().autoRemove && await cacheCurrent(p, item)
              },
              ...(m.jobScratch ? { beforeScratch: async (id: string) => {
                const item = plain.find(i => i.id === id)
                return !!item && !m.stop?.() && d.settings().autoRemove && await cacheCurrent(p, item) &&
                  !heldNow(p.id, [item]).has(id) && (!m.currentScratch || await m.currentScratch(item)) &&
                  d.settings().autoRemove && !m.stop?.()
              } } : {})
            })
            result.deleted.push(...r.deleted)
            for (const entry of r.deleted) m.scratchRemoved?.(entry.id,entry.bytes)
            result.skipped.push(...r.skipped)
            result.freed += r.freed
          }
          const wc = due.filter((i) => i.cls === 'copy')
          if (wc.length) {
            const sized = await d.scanDeps?.sizes?.(scan.root, wc.map((i) => i.path)).catch(() => null)
            for (const i of wc) i.bytes = sized?.get(sizeKey(i.path))?.alloc ?? i.bytes
            const r = await removeCopies({ ...scan, items: copies }, wc.map((i) => i.id), { ...copyDeps(p.id, p.path), now: d.scanDeps?.now ?? d.now, running: async () => listed, byItself: true, ...(m.sweep ? { waited: true } : {}), notes })
            result.deleted.push(...r.deleted)
            result.skipped.push(...r.skipped)
            result.freed += r.freed
          }
          // What it made outside its folder: only what the record PROVES a step made (the noted path itself; no
          // place is walked), sorted and asked about its jobs like everything else, then through the outside guard
          // again as it goes. Only with the second switch on.
          if (!place && externalReady && !m.jobScratch) {
            const homes = await homesOf(p.id)
            const made = readMade(scan.root)
            if (homes && [...made.values()].some((e) => e.created)) {
              const env = d.env ?? process.env
              const at = (d.scanDeps?.now ?? d.now)()
              const taken = (await findVersions({ projectId: p.id, realRoot: scan.root, copies: [], places: homes.places, git: null })).map((v) => v.abs)
              const cands = (await findExternal({ realRoot: scan.root, made, places: [], sides: [], homes, taken, recordOnly: true, env, born: o.born }, d.extDeps ?? {})).filter((c) => !c.refusal)
              const items = await decideExternal({ realRoot: scan.root, cands, made, homes, settings: s, now: at, running: listed, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, env }, d.extDeps ?? {})
              const dueOut = items.filter(m.pick)
              if (dueOut.length) {
                const r = await deleteExternal({ ...scan, items }, dueOut.map((i) => i.id), { homes, running: async () => listed, now: at, byItself: true, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, extDeps: d.extDeps, env, log: d.log, born: o.born, notes: notesFor(p, m.how, items) })
                result.deleted.push(...r.deleted)
                result.skipped.push(...r.skipped)
                result.freed += r.freed
              }
            }
          }
          if (!place) pruneMade(scan.root, d.env ? { env: d.env } : {}) // the record drops what is gone
          if (result.deleted.length) {
            const r = record(p.id)
            r.autoRemovedAt = d.now()
            r.autoRemovedFreed = result.freed
            r.autoRemovedCount = result.deleted.length
            save()
            scans.delete(p.id)
            d.log?.(`disk clean-up: ${p.id}: removed ${result.deleted.length} item(s) by itself (${m.how}: their rule let them go), freed ${result.freed} bytes, left ${result.skipped.length}`)
          }
          return { removed: result.deleted.length, freed: result.freed, skipped: result.skipped }
        })
      } catch (e) {
        d.log?.(`disk clean-up: removing by itself in ${p.id} failed (${(e as Error).message})`)
      }
    }
    return out
  }

  const api = {
    // The classification worker already visited this project's known paths.
    // Use only discoveries made in this process, under the same per-project
    // exclusion as a manual pass. Never execute a saved list of paths.
    async storageMaintenance(p: DiskProject, found: StorageDiscovery, stop: () => boolean): Promise<void> {
      const cancelled = () => stop() || !removalReady || !d.settings().autoRemove ||
        d.projects().find(x => x.id === p.id)?.path !== p.path
      if (!canAsk || cancelled() || isPlace(p.id) || !d.allowed) return
      const projectBusy=async()=>d.busy ? await d.busy(p.id) : false
      // An expired timer just requests a check. Save the outcome of that
      // check, including a reason when the final evidence keeps an item.
      const dueNow=found.rows.filter(r=>r.state==='check' && (r.due??Infinity)<=d.now())
      const initialReasons=new Map(dueNow.map(r=>[r,r.reason]))
      const explain=(kind:'compiler'|'worktree'|'scratch', reason:string)=>{
        for (const row of dueNow) if (row.kind===kind && row.state==='check' && row.reason===initialReasons.get(row)) row.reason=reason
      }
      const separateCopy=(checkout:string|undefined)=>!!checkout && !!d.rereadNow &&
        !d.jobUses!(p.id,checkout) && settledCopy(p.path,checkout,d.now(),job=>d.jobState!(p.id,job)==='ended',d.env)
      const scratch = new Set(found.rows.filter(r=>r.kind==='scratch' && r.state==='check' &&
        (r.due??Infinity)<=d.now() && /^\.evani\/tmp\/[^/\\]+$/.test(r.key)).map(r=>r.key))
      const scratchRows=new Map(dueNow.filter(r=>r.kind==='scratch').map(r=>[r.key,r]))
      if (scratch.size && !cancelled() && !await projectBusy() && await jobsAgain(true)) {
        const currentContainer=async(key:string):Promise<boolean>=>{
          const folder=path.join(p.path,key)
          if (cancelled() || !scratch.has(key) || await independentProject(p,folder,d.projects().filter(x=>!isPlace(x.id))))return false
          const entry=madeFor(readMade(p.path,true),p.path,folder,d.env??process.env)
          return !!entry && entry.path===key && !!entry.job && entry.end?.how==='finished' &&
            ['scratch','test-scratch'].includes(entry.category) && Math.max(entry.end.at,entry.at)+REBUILDABLE_IDLE_MS<=d.now() &&
            d.jobState!(p.id,entry.job)==='ended' && !touchesKeep(p.path,folder,records[p.id]?.kept??[],d.env) &&
            !d.jobUses!(p.id,folder) && !outputJobHolds(p.path,folder,d.now(),job=>d.jobState!(p.id,job)==='ended',d.env) && !cancelled()
        }
        for (const key of scratch) if(!await currentContainer(key)) {
          scratch.delete(key)
          const row=scratchRows.get(key)
          if (row) row.reason='A job, Keep or current file record still protects this temporary folder'
        }
        // Reuse the job-end remover, including fresh references, Git and
        // process checks. Never pass it the whole project or a checkout.
        if (scratch.size && !cancelled()) await goByItself(p.id, {
          how:'timer', jobScratch:scratch, stop:cancelled,
          scratchRemoved:(id,bytes)=>{
            const row=scratchRows.get(id.split('/').slice(0,3).join('/'))
            if (!row) return
            row.state='removed'
            row.bytes=(row.bytes??0)+bytes
            row.reason='Removed eligible temporary files. Protected siblings remain.'
          },
          currentScratch: async i => {
            const key=i.id.split('/').slice(0,3).join('/')
            return !cancelled() && !await projectBusy() && await currentContainer(key)
          },
          pick: i => !cancelled() && autoRemovable(i) && i.cls==='tmp' &&
            (i.category==='scratch' || i.category==='test-scratch') &&
            [...scratch].some(key=>i.id===key || i.id.startsWith(key+'/'))
        })
        explain('scratch','No temporary child passed the job, age, file and usage checks')
      } else explain('scratch','Waiting for a quiet project and a fresh reading of its jobs')
      if (!found.rows.some(r=>(r.kind==='compiler'||r.kind==='worktree') && r.state==='check' && (r.due??Infinity)<=d.now())) return
      await exclusive(p.id, async () => {
        if (cancelled() || !await jobsAgain(true)) {
          explain('compiler','The current jobs could not be verified')
          explain('worktree','The current jobs could not be verified')
          return
        }
        const busy=await projectBusy()
        const safeToWork = () => !cancelled() && d.settings().archiveMode === 'auto'
        const now = d.now()
        let removed = 0, bytes = 0
        for (const row of found.rows) {
          if (cancelled()) break
          // Check eligibility before touching a compiler tree. The final
          // decision below always refreshes job and process information.
          const site = found.builds.get(row.key)
          if (!site || row.state !== 'check' || (row.due ?? Infinity) > now) continue
          if (!safeToWork() || (site.site==='external' && !externalCompilerReady)) {
            row.reason='Automatic build cleanup is off for this location'
            continue
          }
          if (busy && !separateCopy(site.checkout?.path)) {
            row.reason='Another job is open and the build has no separately verified finished workspace'
            continue
          }
          if (d.jobUses!(p.id,site.folder) || (site.checkout && d.jobUses!(p.id,site.checkout.path)) ||
              (!site.checkout && d.projectOpen?.(p.id)!==false)) {
            row.reason='A job still needs the build or the project has unsettled work'
            continue
          }
          try {
            const size = await retireBuild(site,row,{
              now: d.now, stop: () => !safeToWork(), allowed: d.allowed!, git: d.copiesGit ?? storageGit,
              env: d.env, running: d.scanDeps?.running ?? listRunning,
              notes: item => notesFor(p,'sweep',[item]),
              outside: async folder => {
                if (!externalCompilerReady || !safeToWork() || !await jobsAgain(true)) return false
                for (const other of d.projects()) {
                  if (!other.path || isPlace(other.id) || other.id===p.id) continue
                  if (touchesKeep(other.path,folder,records[other.id]?.kept??[],d.env) || anyOrigin(other.path,folder,d.env) ||
                      d.jobUses!(other.id,folder) || (await projectReferences(other.id,other.path,[{id:folder,path:folder} as DiskItem])).size) return false
                  await new Promise<void>(resolve => setImmediate(resolve))
                }
                const homes=await homesOf(p.id)
                if (!homes || externalRefusal(folder,homes,d.extDeps??{})) return false
                return d.jobAround!(p.id,now,folder)==='none' && !d.jobUses!(p.id,folder)
              },
              current: async (item,container,checkout) => {
                if (!safeToWork() || !await jobsAgain(true)) return false
                const names = [item.path,container,...(checkout ? [checkout] : [])]
                const protects = () => {
                  const keep=records[p.id]?.kept ?? []
                  const ended=(id:string)=>d.jobState!(p.id,id)==='ended'
                  return touchesKeep(p.path,container,keep,d.env) || names.some(dir=>d.jobUses!(p.id,dir)) ||
                    outputJobHolds(p.path,container,d.now(),ended,d.env) ||
                    (!!checkout && outputJobHolds(checkout,container,d.now(),ended,d.env)) ||
                    (!checkout && d.projectOpen?.(p.id)!==false)
                }
                const projects=d.projects().filter(x=>!isPlace(x.id))
                const around=d.jobAround!(p.id,item.newest,item.path)
                if (protects() || around === 'unknown' || (site.site==='external' && around!=='none') ||
                    await independentProject(p,checkout??container,projects)) return false
                const roots=site.site==='external' ? [p.path,...projects.map(x=>x.path).filter(Boolean)] : checkout ? [p.path,checkout] : [p.path]
                const led = await readLedger(roots,{strict:true,env:d.env})
                if (compilerProtected(led,item.path,d.now())) return false
                const facts = led.facts(item.path)
                if (facts && [facts.own,...facts.inside].some(e=>e?.jobs.some(id=>d.jobState!(p.id,id)!=='ended'))) return false
                const asset = { ...item, path:container, id:site.id }
                const map = await projectReferences(p.id,p.path,[item,asset])
                if(map.size || protects() || !safeToWork()) return false
                if (await projectBusy()) return around==='none' && separateCopy(checkout) && !protects() && safeToWork()
                return !protects() && safeToWork()
              }
            })
            if (size>0) { removed++; bytes+=size }
            else row.reason=(row.due??0)>d.now()?'A newer compiler output extended the timer':'No idle compiler profile passed all file, job and usage checks'
          } catch (e) {
            row.state='blocked'
            row.reason='Kept because the build could not be verified'
            d.log?.('Build cleanup deferred in '+p.id+' ('+(e as Error).message+')')
          }
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        // Once the assigned checkout is both integrated and idle, the
        // existing Git remover independently rechecks it, rescues anything
        // unique and journals the operation. Never rely on "submitted".
        const scheduled = new Map(found.rows.filter(r=>r.kind==='worktree' && r.state==='check' && (r.due??Infinity)<=now).map(r=>[r.key,r]))
        const git = d.copiesGit ?? storageGit
        if (scheduled.size && !cancelled() && !await projectBusy()) {
          const running = d.scanDeps?.running ?? listRunning
          const programs = await running().catch(()=>null)
          const checkout = await listCopies(p.path,git)
          const identity = new Map(found.copies.map(c=>[sizeKey(c.path),c]))
          const keyOf = (folder:string) => {
            const key=path.relative(p.path,folder).replace(/\\/g,'/')
            return !key.startsWith('../') && !path.isAbsolute(key) ? key : folder
          }
          checkout.copies=checkout.copies.filter(c=>{
            const before=identity.get(sizeKey(c.path))
            return before && before.head===c.head && before.branch===c.branch && !c.locked && !c.prunable &&
              scheduled.has(keyOf(c.path)) && inAssignedCopy(p.path,c.path,d.env??process.env)
          })
          if (programs && checkout.main?.head && sizeKey(checkout.main.path)===sizeKey(p.path) && checkout.copies.length && !cancelled()) {
            const cfg=copyDeps(p.id,p.path)
            const copies=await decideCopies(p.id,p.path,checkout,{...cfg,git,now,running:programs,sizes:null,made:readMade(p.path,true),budgetMs:15_000})
            for (const i of copies) {
              if (cancelled()) break
              const row=scheduled.get(i.id)
              if (!row || !checkout.copies.some(c=>sizeKey(c.path)===sizeKey(i.path))) continue
              // A missing job stamp on a historical copy never bypasses a
              // live job, a real hold, an ambiguous Git result or a Keep.
              const jobs=[...new Set([...(i.jobs??[]),...(i.job?[i.job]:[])])]
              const registered=identity.get(sizeKey(i.path))
              const initial=registered ? recoveryIdentity(i.path) : null
              const confirmedCopy=async()=>{
                if(jobs.length)return settledCopy(p.path,i.path,d.now(),job=>jobs.includes(job) && d.jobState!(p.id,job)==='ended',d.env,COPY_IDLE_SETTLED_MS)
                return !!d.rereadNow && !!initial && !!registered && plainMergedCopy(i,d.now()) &&
                  d.projectOpen?.(p.id)===false && d.jobAround!(p.id,i.newest,i.path,d.now())==='none' &&
                  recoveryIdentity(i.path)===initial && await assignedBeforeRegister(p,registered,d.env)
              }
              if (!removableNow(i) || i.tickOnly || i.policy || i.jobsMore ||
                  !await jobsAgain(true) || !await confirmedCopy() || jobs.some(j=>d.jobState!(p.id,j)!=='ended') ||
                  d.jobUses!(p.id,i.path) || records[p.id]?.kept?.includes(i.id)) {
                row.reason=i.hold?.why || (!jobs.length?'The old copy needs a verified merge, clean files, a quiet project and 48 hours idle':i.why || 'The submitting job has not settled')
                continue
              }
              const active=await readLedger([p.path,i.path],{strict:true,env:d.env})
              const recordsHere=active.facts(i.path)
              if (recordsHere && (!jobs.length || [recordsHere.own,...recordsHere.inside].some(e=>e?.status==='not-a-job') ||
                  decideItem(i,{now:d.now(),ledger:active.facts,jobOpen:id=>d.jobState!(p.id,id)!=='ended'}).verdict!=='delete')) continue
              const sizes=await d.scanDeps?.sizes?.(p.path,[i.path]).catch(()=>null)
              const size=sizes?.get(sizeKey(i.path))
              if (!size || size.partial || size.link || size.missing || size.newest>i.newest+2000) continue
              i.bytes=size.alloc
              i.files=size.files
              if(cancelled() || !await jobsAgain(true) || touchesKeep(p.path,i.path,records[p.id]?.kept??[],d.env) ||
                  d.jobUses!(p.id,i.path) || otherRootAt(i.path,i.path,d.allowed!()) ||
                  await independentProject(p,i.path,d.projects().filter(x=>!isPlace(x.id))) ||
                  outputJobHolds(p.path,i.path,d.now(),j=>d.jobState!(p.id,j)==='ended',d.env))continue
              if (cancelled() || await projectBusy() || (await projectReferences(p.id,p.path,[i])).size) continue
              const currentCopy=async()=>{
                if (cancelled() || !await jobsAgain(true) || await projectBusy() || !await confirmedCopy() ||
                    await independentProject(p,i.path,d.projects().filter(x=>!isPlace(x.id))))return false
                const ledger=await readLedger([p.path,i.path],{strict:true,env:d.env})
                const facts=ledger.facts(i.path)
                if (facts && (!jobs.length || [facts.own,...facts.inside].some(e=>e?.status==='not-a-job') ||
                  decideItem(i,{now:d.now(),ledger:ledger.facts,jobOpen:id=>d.jobState!(p.id,id)!=='ended'}).verdict!=='delete')) return false
                return !cancelled() && !d.jobUses!(p.id,i.path) && jobs.every(j=>d.jobState!(p.id,j)==='ended') &&
                  !touchesKeep(p.path,i.path,records[p.id]?.kept??[],d.env) && !otherRootAt(i.path,i.path,d.allowed!()) &&
                  !outputJobHolds(p.path,i.path,d.now(),j=>d.jobState!(p.id,j)==='ended',d.env)
              }
              const scan:DiskScan={id:'storage-'+now,projectId:p.id,root:p.path,at:now,ms:0,git:true,truncated:false,items:[i],...totals([i])}
              const notes=notesFor(p,'sweep',[i])
              const result=await removeCopies(scan,[i.id],{...cfg,git,now:d.now,running,byItself:true,notes,currentCopy})
                .finally(()=>notes.done?.())
              if(result.deleted.length){
                row.state='removed'
                row.bytes=result.freed
                row.reason='Clean checkout retired after its work reached the source'
                removed++
                bytes+=result.freed
              }else row.reason=result.skipped[0]?.why??'Kept for another check'
            }
          }
          explain('worktree','Git, the job record or the project boundary could not confirm safe removal')
        } else explain('worktree','Waiting for the project to finish its current work')
        if (removed) {
          const r=record(p.id)
          r.autoRemovedAt=d.now()
          r.autoRemovedFreed=Math.max(0,bytes-heldBytesSince(now))
          r.autoRemovedCount=removed
          scans.delete(p.id)
          save()
          d.changed?.(p.id)
        }
      })
    },

    status(projectId: string): DiskStatus {
      const r = runs.get(projectId)
      return {
        projectId,
        now: d.now(),
        settings: d.settings(),
        record: { ...record(projectId) },
        scan: scans.get(projectId) ?? null,
        busy: busy.has(projectId) || !!r,
        run: r ? { id: r.id, startedAt: r.startedAt, removing: r.removing, live: r.live } : null,
        failed: failures.get(projectId) ?? null,
        seq: marks.get(projectId) ?? firstMark
      }
    },

    // The newest progress of a project's check (diskAllCore.ts scanProject's messages), kept with its run so a tab that
    // opens mid-check shows how far it got at once. Null: the walk is over. Its mark goes with the message to the tab.
    noteProgress(projectId: string, p: DiskLiveProgress | null): DiskLiveMark {
      const r = runs.get(projectId)
      if (r) r.live = p
      return { run: r?.id ?? null, seq: bump(projectId) }
    },

    // A check. By itself it scans and deletes nothing (the disk_scan tool, a look after a delete, anything Evani.App
    // starts): it counts as the project's disk check. `byOwner`: the owner pressed Check himself; with "Remove what
    // can go by itself" on, what the check finds that can go is then removed without ticking each item
    // (removeFound), and the preview handed back shows what is left and what went. `beforeRemove`: run just before
    // that removal (the app reads the jobs again: the look can take minutes).
    //
    // One check per project at a time, owned here (runs): a second call while one goes joins it and gets its result.
    // A joining press of "Check and remove" on a plain check removes once that check ends (removeFound takes only that
    // fresh list, under the project's lock); joining a check that removes already removes nothing more. So each item
    // goes at most once, written down first as always (removePicked).
    async scan(projectId: string, o: { byOwner?: boolean; beforeRemove?: () => Promise<unknown> } = {}): Promise<DiskScan> {
      const p = project(projectId)
      // (The owner's press always removes what the check decides Remove, whatever "Remove what can go by itself" says:
      // SAFE-52. That setting is the weekly automatic run's.)
      const removing = o.byOwner === true && removalReady
      const going = runs.get(projectId)
      if (going) {
        const got = await going.promise
        if (!removing || going.removing) return scans.get(projectId) ?? got
        await o.beforeRemove?.()
        await api.removeFound(projectId, got.id)
        return scans.get(projectId) ?? got
      }
      const look = async (): Promise<DiskScan> => {
        if (d.fullScan) {
          // The same check as the overview's, so the tab and the overview never disagree.
          const full = await d.fullScan(projectId).catch((e) => {
            d.log?.(`disk clean-up: ${projectId}: the full check failed (${(e as Error).message}); checking the clean-up places only`)
            return null
          })
          const got = full ?? scans.get(projectId)
          if (got) return got
        }
        return exclusive(projectId, async () => {
          const scan = await scanProject(projectId, p.path, d.settings(), deps(projectId))
          keep(projectId, scan)
          const r = record(projectId)
          r.checkedAt = d.now()
          save()
          return scan
        })
      }
      const run: DiskRun & { promise: Promise<DiskScan> } = { id: `${projectId}#${++runCount}`, startedAt: d.now(), removing, live: null, promise: Promise.resolve(null as unknown as DiskScan) }
      run.promise = (async (): Promise<DiskScan> => {
        const scan = await look()
        if (!removing) return scan
        await o.beforeRemove?.()
        await api.removeFound(projectId, scan.id)
        return scans.get(projectId) ?? scan
      })()
      failures.delete(projectId)
      runs.set(projectId, run)
      bump(projectId)
      d.changed?.(projectId)
      try {
        return await run.promise
      } catch (e) {
        // Shown in the tab with Retry until the next check starts (never a silent return to empty counts).
        failures.set(projectId, { at: d.now(), message: (e as Error)?.message || String(e), removing })
        d.log?.(`disk clean-up: ${projectId}: the check failed (${(e as Error)?.message})`)
        throw e
      } finally {
        if (runs.get(projectId) === run) runs.delete(projectId)
        bump(projectId) // (after the result or the failure is kept: a status from here on includes it)
        d.changed?.(projectId)
      }
    },

    // The owner pressed "Check and remove what can go" himself (or the weekly automatic run did): everything that check
    // decided Remove (Safe to delete) is removed now, without ticking each item, whatever "Remove what can go by itself"
    // says (SAFE-52: the press always removes; the setting is the weekly run's) (shared/diskRetention.ts
    // ownerCheckRemovable; the owner's word of 7 Dec 2026: see SAFE-25 and SAFE-47). The very items the list's Safe to delete tab and the cards count, in every kind; never Keep, never
    // Not Evani's, never what he marked Keep. Every item still goes through its kind's delete-time checks
    // (removePicked): a working copy only when all its work is in the main version, nothing in it is unsaved and no
    // job that is unfinished or on hold uses it; anything in use or changed since the check stays. What stays is
    // kept in the list with why, and counted in the result. The preview stays, showing what is left; `scanId`: only
    // that preview (the check that was just made). Null: nothing to do.
    // `weekly`: the weekly automatic run, nobody watching: narrower than the owner's press. It leaves what the standing
    // rules keep for his own press (shared/diskDecide.ts weeklySkip; the list is SAFE-52's); "Check only" marks those
    // Remove groups so (review of 10 Dec 2026, finding 2).
    removeFound(projectId: string, scanId?: string, o: { weekly?: boolean } = {}): Promise<AutoRemoved | null> {
      const p = project(projectId)
      // (Only the code's own switch for removing without a tick holds it back: diskRetention.ts DISK_NEW_REMOVAL_READY,
      // on since 21 Nov 2026. The owner's "Remove what can go by itself" setting never does: his press always removes.)
      if (!removalReady) return Promise.resolve(null)
      return exclusive(projectId, async (): Promise<AutoRemoved | null> => {
        const scan = scans.get(projectId)
        if (!scan || (scanId && scan.id !== scanId)) return null
        // Only a list that was just made: an earlier one says nothing about now.
        const stored = storedAt.get(projectId)
        if (stored?.id !== scan.id || d.now() - stored.at > PREVIEW_FRESH_MS) {
          d.log?.(`disk clean-up: ${projectId}: the owner's check removed nothing by itself: its list is from an earlier look, so it only lists (check again)`)
          return { removed: 0, freed: 0, skipped: [], notDone: `its list is more than ${Math.round(PREVIEW_FRESH_MS / 60_000)} minutes old by now, so it only lists: check again to remove from it` }
        }
        if (!canAsk) cantAsk('the owner’s check')
        const kept = new Set(records[projectId]?.kept ?? [])
        const due = canAsk ? scan.items.filter(ownerCheckRemovable).filter((i) => !kept.has(i.id) && !(o.weekly && weeklySkip(i))) : []
        if (!due.length) return { removed: 0, freed: 0, skipped: [] }
        const result = await removePicked(p, scan, due.map((i) => i.id), true, undefined, o.weekly === true)
        // (Only what this press set out to remove, each once: a remover may also name a part it kept back, and the
        // result's counts must add up to what was tried: 8 Dec 2026, "8,814 stayed" against 8,810 Safe to delete.)
        const dueIds = new Set(due.map((i) => i.id))
        const once = new Set<string>()
        result.skipped = result.skipped.filter((x) => dueIds.has(x.id) && !once.has(x.id) && !!once.add(x.id))
        const gone = new Set(result.deleted.map((x) => x.id))
        const why = new Map(result.skipped.map((x) => [x.id, x.why]))
        const sizeOf = new Map(scan.items.map((i) => [i.id, i.bytes]))
        const stayed = result.skipped.filter((x) => x.why !== 'Already gone')
        const leftBytes = stayed.reduce((n, x) => n + Math.max(0, (sizeOf.get(x.id) ?? 0) - (x.freed ?? 0)), 0) // (what went of a thing left in part is not left)
        const goneItems = scan.items.filter((i) => gone.has(i.id))
        // What a delete-time check kept is still listed, saying why it stays; what was already gone is dropped.
        const items = scan.items
          .filter((i) => !gone.has(i.id) && why.get(i.id) !== 'Already gone')
          .map((i): DiskItem => (why.has(i.id) ? { ...i, deletable: false, why: why.get(i.id)!, verdict: i.origin === 'none' ? 'unknown' : 'needed' } : i))
        // (What a delete-time check kept is kept: its firm verdict says why, and until when; its decision is Keep with
        // that reason, never "Needs your OK": SAFE-52.)
        const keptNow = items.filter((i) => why.has(i.id))
        firmUp(keptNow, { now: d.now(), settings: d.settings() })
        for (const i of keptNow) keptAtDelete(i, why.get(i.id)!)
        const leftWhy = leftReasons(stayed, (id) => sizeOf.get(id) ?? 0)
        const next: DiskScan = { ...scan, items, ...totals(items), groups: groupsOf(items), removedByItself: { at: d.now(), count: result.deleted.length, freed: result.freed, left: stayed.length, ...(leftBytes ? { leftBytes } : {}), ...(leftWhy.length ? { leftWhy } : {}) } }
        // (External Project Files' own figures follow what is left.)
        const external = externalTotals(items)
        if (external) next.external = external
        else delete next.external
        // (The overview's row follows what is left after every press, even one that removed nothing: its figures and
        // the list's are then the same, 8 Dec 2026.)
        const footprint = goneItems.length || stayed.length ? (d.settled?.(projectId, next, goneItems) ?? null) : null
        if (footprint) next.footprint = footprint
        scans.set(projectId, next) // (the same list, as old as it was: storedAt keeps its time)
        if (result.deleted.length) {
          const r = record(projectId)
          r.autoRemovedAt = d.now()
          r.autoRemovedFreed = result.freed
          r.autoRemovedCount = result.deleted.length
          if (r.archive) r.archive = { ...archiveOf(items), at: d.now() }
          save()
          d.log?.(`disk clean-up: ${projectId}: ${o.weekly ? 'the weekly run' : "the owner's check"} removed ${result.deleted.length} item(s) by itself (their rule let them go), freed ${result.freed} bytes, left ${result.skipped.length}`)
        }
        const pathOf = new Map(goneItems.map((i) => [i.id, i.path]))
        return { removed: result.deleted.length, freed: result.freed, skipped: result.skipped, gone: result.deleted.map((x) => ({ path: pathOf.get(x.id) ?? x.id, bytes: x.bytes })), ...(leftBytes ? { leftBytes } : {}) }
      })
    },

    // The same, after the owner's check of every project (EVANI AI's tab): each project whose preview that check
    // made, one after another. `scanIds`: project id -> the preview that check made for it.
    async removeFoundAll(scanIds: Readonly<Record<string, string | undefined>>, o: { weekly?: boolean } = {}): Promise<Record<string, AutoRemoved>> {
      const out: Record<string, AutoRemoved> = {}
      if (!removalReady) return out
      // One project failing never stops the rest: it is named with why (notDone). A project taken out of Evani.App
      // since the check is named too. Each still goes only by its own preview from this check.
      const here = new Set<string>()
      for (const p of d.projects()) {
        here.add(p.id)
        const id = scanIds[p.id]
        if (!id) continue
        out[p.id] = await api.removeFoundOne(p.id, id, o)
      }
      for (const id of Object.keys(scanIds)) if (scanIds[id] && !here.has(id)) out[id] = { removed: 0, freed: 0, skipped: [], notDone: 'it is no longer in Evani.App' }
      return out
    },

    // One project of the owner's check of every project, right after the check sorted it (diskAllCore.ts `each`): never
    // throws; a project that fails, is gone or whose list changed is named with why (notDone).
    async removeFoundOne(projectId: string, scanId: string, o: { weekly?: boolean } = {}): Promise<AutoRemoved> {
      if (!removalReady) return { removed: 0, freed: 0, skipped: [] }
      if (!d.projects().some((p) => p.id === projectId)) return { removed: 0, freed: 0, skipped: [], notDone: 'it is no longer in Evani.App' }
      try {
        const r = await api.removeFound(projectId, scanId, o)
        return r ?? { removed: 0, freed: 0, skipped: [], notDone: 'its list changed since the check, so it only lists: check again to remove from it' }
      } catch (e) {
        d.log?.(`disk clean-up: removing by itself in ${projectId} failed (${(e as Error).message})`)
        return { removed: 0, freed: 0, skipped: [], notDone: `removing failed (${(e as Error).message})` }
      }
    },

    // A preview made by the all-projects check (diskAllCore.ts): it is this project's check now, so
    // opening the project shows the same list and a delete must name it, as with its own check.
    adopt(projectId: string, scan: DiskScan): Promise<void> {
      project(projectId)
      return exclusive(projectId, async () => {
        keep(projectId, scan)
        const r = record(projectId)
        r.checkedAt = d.now()
        // What Archived Versions has waiting (Manual review).
        r.archive = { ...archiveOf(scan.items), at: d.now() }
        save()
      })
    },

    // Delete what the user ticked in the preview `scanId`, after their confirm. Anything not in that
    // preview, or not reclaimable in it, is left; every path is checked again as it goes.
    remove(projectId: string, scanId: string, ids: readonly string[], confirmed: unknown, hooks?: RemoveHooks): Promise<DeleteAnswer> {
      const p = project(projectId)
      if (confirmed !== true) return Promise.resolve({ ok: false, reason: 'Nothing was deleted: it needs your confirmation first.' })
      return exclusive(projectId, async (): Promise<DeleteAnswer> => {
        const scan = scans.get(projectId)
        const kept = new Set(records[projectId]?.kept ?? [])
        const picked = confirmedIds(scan, scanId, Array.isArray(ids) ? ids : [])?.filter((id) => !kept.has(id)) // (what you marked Keep never goes)
        if (!picked || !scan) return { ok: false, reason: 'Nothing was deleted: the list has changed since. Check again, then choose.' }
        if (!picked.length) return { ok: false, reason: 'Nothing was deleted: none of those can be deleted.' }
        const result = await removePicked(p, scan, picked, false, hooks)
        scans.delete(projectId) // the preview is used up: check again to see what's left
        d.log?.(`disk clean-up: ${projectId}: deleted ${result.deleted.length}, freed ${result.freed} bytes, skipped ${result.skipped.length}`)
        return { ok: true, result }
      })
    },

    // Keep (the list's button on an item): remembered in the project's record, beside Later. A kept item is never
    // offered for ticking and a delete leaves it (remove, removeFound above); `on` false is Undo. Only an item of the
    // preview on show can be kept; Undo always works. Nothing is moved, renamed or deleted.
    keepItem(projectId: string, id: string, on: boolean): DiskRecord {
      project(projectId)
      const key = String(id)
      const r = record(projectId)
      const kept = new Set(r.kept ?? [])
      if (on) {
        if (!scans.get(projectId)?.items.some((i) => i.id === key)) throw new Error('That item isn’t in the list any more: check again.')
        kept.add(key)
      } else kept.delete(key)
      if (kept.size) r.kept = [...kept]
      else delete r.kept
      save()
      d.changed?.(projectId)
      return { ...r }
    },

    // The ids the owner marked Keep in a project's list (read only: no record is made for a project that has none). The
    // check of every project decides each of them Keep (diskAllCore.ts, shared/diskDecide.ts rule 2).
    keptIds(projectId: string): string[] {
      return [...(records[projectId]?.kept ?? [])]
    },

    // Show in folder: the full path of an item of the preview on show, or null. Only a path the check itself found
    // is ever shown (the window names the item by its id, never by a path).
    revealPath(projectId: string, id: string): string | null {
      project(projectId)
      return scans.get(projectId)?.items.find((i) => i.id === String(id))?.path ?? null
    },

    // The screenshot clear-out, for every project, one after another (one list of running programs).
    // Never while the project still has a job going (d.busy): its pictures are evidence for that job, so
    // they are cleared once it has ended (the app calls this again for the project then), never before.
    // And never while the new removal's switch is off: then it only moves old loose folders into `.evani/`.
    // `only`: just that project (a job of it just ended).
    async sweepShots(only?: string): Promise<Record<string, ShotSweep>> {
      const s = d.settings()
      const out: Record<string, ShotSweep> = {}
      const listed = await (d.scanDeps?.running ?? listRunning)().catch(() => null)
      for (const p of d.projects()) {
        if ((only && p.id !== only) || !p.path || !fs.existsSync(p.path)) continue
        if (d.busy && (await d.busy(p.id).catch(() => true))) continue
        // Old loose `.evani-tmp-*` / `.evani-shot-*` folders move into `.evani/` first (evaniMoveCore.ts):
        // whatever the auto-delete setting says, and never while a job of the project is going.
        try {
          await exclusive(p.id, () => moveLegacyFolders(p.path, { git: d.scanDeps?.git, now: d.scanDeps?.now ?? d.now, running: async () => listed, log: d.log }))
        } catch (e) {
          d.log?.(`evani folder: moving ${p.id}'s old folders failed (${(e as Error).message})`)
        }
        // While the new removal's switch is off (diskRetention.ts DISK_NEW_REMOVAL_READY) the clear-out stands still
        // too: it could still take a paused job's pictures from a folder a later, finished job noted. Old pictures
        // are then only listed, for the owner's tick. (The setting reads as off as well: effectiveDiskSettings.)
        if (!removalReady) {
          if (!saidShotsOff && given.settings().shotAutoDelete) d.log?.('disk clean-up: the screenshot clear-out removed nothing by itself: removing by itself is switched off for now')
          saidShotsOff = true
          continue
        }
        if (!s.shotAutoDelete) continue
        if (!canAsk) {
          cantAsk('the screenshot clear-out')
          continue
        }
        try {
          // (From the jobs as they stand now: by this project the clear-out's first reading can be minutes old. F5.)
          if (!(await jobsAgain())) continue
          // Picture by picture: one a job still needs (its review is open, it is not committed, it is on hold) stays.
          out[p.id] = await exclusive(p.id, () => expireShots(p.id, p.path, s, { ...deps(p.id), running: async () => listed, log: d.log, notesFor: (items) => notesFor(p, 'screenshots', items) }))
          if (out[p.id].removed) {
            const r = record(p.id)
            r.lastAutoAt = d.now()
            r.lastAutoFreed = out[p.id].freed
            save()
            scans.delete(p.id)
          }
        } catch (e) {
          d.log?.(`disk clean-up: screenshot clear-out of ${p.id} failed (${(e as Error).message})`)
        }
      }
      return out
    },

    // The retention for older versions (Archived Versions, shared/diskVersions.ts), after a job of a
    // project ends and every few hours, at most hourly per project unless `force`:
    //   - Manual review (the default): a light look records what waits, for the weekly card. Nothing
    //     is deleted; the user picks in the tab and confirms, as for everything else.
    //   - Automatic: what the look offers goes, through every delete-time check (diskPlacesCore.ts
    //     deleteVersions), and never while the project has a job going (d.busy).
    // Either way the newest two of each lineage, anything changed in the last day and anything a
    // running program names always stay. `only`: just that project.
    // Automatic removes only while the new removal's switch is on (diskRetention.ts DISK_NEW_REMOVAL_READY; the safety
    // review of 21 Nov 2026, M2: with Automatic the default, it was the one path that removed by itself with the
    // switch off). While it is off, Automatic works as Manual review: it looks and lists, and nothing goes.
    async tidyVersions(only?: string, o: { force?: boolean } = {}): Promise<Record<string, VersionsTidy>> {
      const out: Record<string, VersionsTidy> = {}
      if (!d.versionsLook) return out
      const mode: ArchiveMode = d.settings().archiveMode === 'auto' && d.settings().autoRemove && removalReady ? 'auto' : 'manual'
      for (const p of d.projects()) {
        if ((only && p.id !== only) || !p.path || !fs.existsSync(p.path)) continue
        const now = d.now()
        const none = { mode, waiting: 0, waitingBytes: 0, removed: 0, freed: 0 }
        if (!o.force && now - (looked.get(p.id) ?? 0) < ARCHIVE_LOOK_MS) {
          out[p.id] = { ...none, skipped: 'Looked at in the last hour' }
          continue
        }
        if (mode === 'auto' && d.busy && (await d.busy(p.id).catch(() => true))) {
          out[p.id] = { ...none, skipped: 'A job of the project is going' }
          continue
        }
        try {
          out[p.id] = await exclusive(p.id, async (): Promise<VersionsTidy> => {
            // (Automatic sorts and removes from the jobs as they stand now, project by project. F5.)
            if (mode === 'auto' && !(await jobsAgain())) return { ...none, skipped: 'The jobs couldn’t be read again' }
            const look = await d.versionsLook!(p.id, { reuseSizes: mode === 'manual' })
            looked.set(p.id, d.now())
            if (!look) return { ...none, skipped: 'No project folder' }
            const r = record(p.id)
            const offered = look.items.filter(removableNow)
            // Automatic removes rebuildable build output only (shared/diskRetention.ts archiveAutoRemovable): an older
            // version of a model, an export or a save always waits for a tick. And only when it can ask who needs what.
            if (mode === 'auto' && !canAsk) cantAsk('Archived Versions’ Automatic')
            // (An older build outside Evani.App's own folders: only with both switches on.)
            const candidates = mode === 'auto' && canAsk ? offered.filter(archiveAutoRemovable).filter((i) => !i.byGuard || externalReady) : []
            const heldByReference = await projectReferences(p.id, p.path, candidates)
            const ledger = candidates.length ? await readLedger([p.path], { env: d.env, strict: true }) : null
            const auto = candidates.filter(i => !heldByReference.has(i.id) && !records[p.id]?.kept?.includes(i.id) &&
              (!ledger?.facts(i.path) || decideItem(i, {
                now: d.now(), ledger: ledger.facts, jobOpen: id => d.jobState!(p.id, id) !== 'ended'
              }).verdict === 'delete'))
            if (!auto.length) {
              r.archive = { ...archiveOf(look.items), at: look.at }
              save()
              return { ...none, waiting: offered.length, waitingBytes: offered.reduce((n, i) => n + i.bytes, 0) }
            }
            const scanLike: DiskScan = { id: `tidy-${look.at}`, projectId: p.id, root: look.root, at: look.at, ms: 0, git: true, truncated: false, items: look.items, ...totals(look.items), lineages: look.lineages }
            const homes = auto.some((i) => i.byGuard) ? await homesOf(p.id) : null
            const res = await deleteVersions(scanLike, auto.map((i) => i.id), {
              running: d.scanDeps?.running ?? listRunning, git: d.scanDeps?.git, log: d.log,
              allowed: d.allowed ? d.allowed() : null, env: d.env, owned: ownedBy(homes), notes: notesFor(p, 'automatic', look.items),
              current: it => d.settings().autoRemove && d.settings().archiveMode === 'auto' ? cacheCurrent(p, it) : Promise.resolve(false),
              ...(d.projectOpen ? { open: async () => d.projectOpen!(p.id) !== false } : {}),
              ...(d.jobUses ? { uses: (abs: string) => d.jobUses!(p.id, abs) } : {})
            })
            const gone = new Set(res.deleted.map((x) => x.id))
            const left = offered.filter((i) => !gone.has(i.id))
            r.archive = { count: left.length, bytes: left.reduce((n, i) => n + i.bytes, 0), at: look.at }
            if (res.deleted.length) {
              r.archiveAutoAt = d.now()
              r.archiveAutoFreed = res.freed
              scans.delete(p.id) // the tab's list is out of date: check again
              d.log?.(`disk clean-up: ${p.id}: Automatic removed ${res.deleted.length} older version(s), freed ${res.freed} bytes, left ${res.skipped.length}`)
            }
            save()
            return { mode, waiting: left.length, waitingBytes: r.archive.bytes, removed: res.deleted.length, freed: res.freed }
          })
        } catch (e) {
          d.log?.(`disk clean-up: older versions of ${p.id}: ${(e as Error).message}`)
        }
      }
      return out
    },

    // "Remove what can go by itself" on Evani.App’s own timer and after a project’s jobs end: only what is on record
    // (goByItself above has the whole rule).
    autoRemove(only?: string): Promise<Record<string, AutoRemoved>> {
      return goByItself(only, { how: only ? 'after-job' : 'timer', pick: autoRemovable })
    },

    // The end of ONE job (the owner's brief of 13 Nov 2026; his words are in SAFE-30). Since 2 Dec 2026 the app no
    // longer calls this when a job ends (no clean-up runs inside a project by itself: the owner's word that Disk clean-up
    // lives in EVANI AI only). The timer's sweep also writes the ends and removes what has become
    // due. It stays as the one place a single job's end is planned and its safety rules tested (tests/jobTeardown.test.mjs). The job's list of what it made is
    // the record (jobTeardownCore.ts). Each thing on it is told its end and what keeps it from now on, with a date or
    // a condition; that is written whether removal by itself is switched on or not, and removes nothing. Then, only
    // with the switch on: the job's own throwaway files that nothing needs any more go, through the same look and
    // the same delete-time checks as the timer (so each is asked again at that moment, written down first, never
    // forced, never through a link), and only things this job's record names. `roots`: the project's working
    // copies, whose own records are told too (what is in a copy goes with the copy, by the copy's own rule).
    async jobEnded(projectId: string, job: string, o: { roots?: readonly string[]; scoped?: boolean } = {}): Promise<JobEndTidy | null> {
      const p = d.projects().find((x) => x.id === projectId)
      if (!job || !p?.path || isPlace(p.id) || !fs.existsSync(p.path)) return null
      if (!d.jobState) {
        cantAsk('the end of a job')
        return null
      }
      if (!(await jobsAgain(!!o.scoped))) return null
      const ask = teardownAsk(p.id)
      const jobScratch = new Set<string>()
      const out: JobEndTidy = { stamped: 0, held: 0, due: 0, removed: 0, freed: 0, skipped: [] }
      for (const root of new Set([p.path, ...(o.roots ?? [])])) {
        try {
          const lines = await planTeardown(root, job, ask)
          if (root === p.path) for (const line of lines) {
            if (line.do === 'remove' && line.end?.how === 'finished' && /^\.evani\/tmp\/[^/\\]+$/.test(line.key)) jobScratch.add(line.key)
          }
          const wrote = writeTeardown(root, lines, d.env ? { env: d.env } : {})
          out.stamped += wrote.stamped
          out.held += wrote.held
          out.due += wrote.due
        } catch (e) {
          d.log?.(`disk clean-up: ${p.id}: the end of job ${job} couldn't be written in the record of ${root} (${(e as Error).message})`)
        }
      }
      if (out.stamped) d.log?.(`disk clean-up: ${p.id}: job ${job} ended: the record says what keeps ${out.held} thing(s) it made; ${out.due} are throwaway files nothing needs any more`)
      if (!out.due || !removalReady || (o.scoped && !jobScratch.size)) return out
      const names = (i: DiskItem): boolean => i.job === job || (i.jobs ?? []).includes(job)
      const went = (await goByItself(p.id, {
        how: 'job-end', ...(o.scoped ? { jobScratch } : {}),
        pick: (i) => autoRemovable(i) && names(i) && (!o.scoped ||
          (i.cls === 'tmp' && (i.category === 'scratch' || i.category === 'test-scratch') &&
           [...jobScratch].some(key => i.id === key || i.id.startsWith(key + '/'))))
      }))[p.id]
      return went ? { ...out, removed: went.removed, freed: went.freed, skipped: went.skipped } : out
    },

    // The sweep (the same timer, every few hours, and after a project's jobs end; SAFE-30). Two things:
    //   - the record: what crashed, stopped or abandoned jobs left behind, and what jobs made before ends were
    //     written, is told its end and what keeps it (jobTeardownCore.ts planLeftBehind). Written whether removal by
    //     itself is switched on or not; it removes nothing.
    //   - only with the switch on: everything a look gives the firm verdict Safe to delete that Evani.App can prove
    //     it made goes (shared/diskVerdict.ts sweepRemovable): what a keep has run out on, working copies whose work
    //     is all in the main version with nothing unsaved, and what was already on the PC from before the record
    //     existed (the owner's decision for those: "Remove them automatically"). Never what is kept, what is not
    //     Evani.App's, a screenshot (its own clear-out), an engine, or anything outside without the second switch.
    //     Each goes through the same delete-time checks as a confirmed delete, written down first.
    async sweep(only?: string): Promise<Record<string, AutoRemoved>> {
      if (d.jobState && (await jobsAgain())) {
        for (const p of d.projects()) {
          if ((only && p.id !== only) || !p.path || isPlace(p.id) || !fs.existsSync(p.path)) continue
          try {
            const wrote = writeTeardown(p.path, await planLeftBehind(p.path, teardownAsk(p.id)), d.env ? { env: d.env } : {})
            if (wrote.stamped) d.log?.(`disk clean-up: ${p.id}: the record now says what keeps ${wrote.held} thing(s) whose jobs have ended; ${wrote.due} are throwaway files nothing needs any more`)
          } catch (e) {
            d.log?.(`disk clean-up: ${p.id}: what its ended jobs left couldn't be written in the record (${(e as Error).message})`)
          }
        }
      }
      if (!removalReady) return {}
      return goByItself(only, { how: 'sweep', pick: sweepRemovable, sweep: true })
    },

    // disk_scan: the same check, in plain words for an agent.
    async scanText(projectId: string): Promise<string> {
      return scanSummaryText(await api.scan(projectId))
    }
  }
  return api
}

export type DiskClean = ReturnType<typeof createDiskClean>
