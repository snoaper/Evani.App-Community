// Disk clean-up, wired into Evani.App (the logic is in diskCleanCore.ts and diskScanCore.ts, the
// rules in src/shared/diskRetention.ts, decisions in docs/disk-cleanup.md). It lives in EVANI AI only (see SAFE-46):
// no project has its own tab, tool or full sweep. Successful jobs can queue their own scratch.
//   - EVANI AI's tab: every project together (diskAllCore.ts): disk:all-status, disk:all-scan,
//     disk:all-cancel; disk:all-update carries the status (with progress while it checks); each project's list in it
//     through disk:status, disk:scan (a look after a delete), disk:delete (only a confirmed pick from that
//     project's last preview), disk:keep, disk:reveal; disk:update tells the window to read a list again;
//   - the screenshot clear-out for every project, shortly after launch and every 6 hours
//     (Settings > Computer & browser > Disk clean-up; on by default);
//   - the read-only disk_scan tool, in EVANI AI's chat only (diskTool.ts);
//   - older versions (Archived Versions, shared/diskVersions.ts): the places each project's jobs
//     write to on any drive are learnt from its Claude Code transcripts (every account), and the
//     retention (diskCleanCore.ts tidyVersions) runs every 6 hours: Manual review only records what waits;
//     Automatic deletes;
//   - the folders Disk clean-up may clean (diskContainCore.ts): every project's folder, the working copies git
//     lists for it, Evani.App's own work folder (a place of its own in the check) and the data folder;
//   - the record of what gets made (diskRecordCore.ts): every finished step of a helper or the orchestrator that
//     wrote a file or made a folder is noted in the project's own record, with who and for which job;
//   - the two verdicts (SAFE-52; shared/diskDecide.ts): every check decides each item Keep or Remove, with a reason.
//     The owner's purple button (disk:all-scan with byOwner) removes every Remove, with no question, whatever the
//     setting says; "Check only" removes nothing. "Remove what can go by itself" (Settings; on): once a week, on the
//     6-hourly timer, the weekly run (diskWeeklyCore.ts): the purple button's run, narrower (never a project's
//     screenshots, release builds, older versions or results, older engines: shared/diskDecide.ts weeklySkip), the
//     first a week after the update; otherwise only what is on that record (diskCleanCore.ts autoRemove). What goes is
//     held 2 days where the drive has room (diskHoldCore.ts; Settings' "Held for 2 days": disk:held, disk:held-show,
//     disk:held-put-back). The disk_scan tool never removes.
// Every automatic pass is the app's own, on its timer, for every project at once: none starts when one project's job
// ends (until 2 Dec 2026 a job's end set off its project's clear-out, Archived Versions, removal and sweep, each
// holding that project's lock, which greyed its tab out for as long as it ran). The record of what a job made still
// gets each thing's end: the sweep writes it for every job that has ended (jobTeardownCore.ts planLeftBehind).
// Folder sizes come from the fast Rust scanner when the shell has it (diskFastScanCore.ts).

import { app, shell, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ENGINES_DIR, ENGINE_DATA_DIR } from '../shared/enginePack'
import { ENGINE_PLACE_ID, WORK_PLACE_ID } from './diskScanCore'
import { allowedRoots, ownPlaces } from './diskContainCore'
import { afterHealthReport, headless } from './health'
import { BUILD_STORAGE_SCHEMA, bindStorageReviews, createStorageWorker, maintenanceQueue, type StorageReview } from './storageWorkerCore'
import { classifyStorage, storageGit, type StorageDiscovery } from './storageInventoryCore'
import { createWorkLookup, indexJobUse, jobAroundPlace, jobAroundProject, jobStateIn, jobUsesIn, projectJobsOpen, jobsMemoryStore, jobsSeen, lostListAt, rememberJobs, withMemory, type JobAround, type JobsSeen } from './diskJobsCore'
import { stepNoter } from './diskRecordCore'
import { onToolResult } from './addinHooks'
import { jobLinks, jobsOfIn, type JobLinks } from './diskLinkCore'
import type { ExternalDeps } from './diskExternalCore'
import { PLACES_REMOVED_FILE, notePutBack, recentlyRemoved } from './diskRemovedCore'
import { RECORD_DIR, RECORD_FILE } from '../../scripts/fileRecord.mjs'
import { devWorkBase, devWorkRoot } from '../../scripts/devWork.mjs'
import { worktreesOf } from './workFolders'
import { copyLooksStore, runGit } from './diskCopiesCore'
import { rescuedWork } from './copyStrandedCore'
import type { RescuedList } from '../shared/diskRescued'
import { diskSettingsOf, effectiveDiskSettings, leftReasons, type RemovedByItself } from '../shared/diskRetention'
import { isAssistant, userProjects } from '../shared/assistant'
import { allSummaryText, type DiskAllStatus } from '../shared/diskAll'
import { createDiskClean, type DiskClean } from './diskCleanCore'
import { createDiskAll, type DiskAll } from './diskAllCore'
import { configureHold, holdReserve, heldBytesSince, heldPath, listHeld, purgeHold, putBack, YOUNG_MS } from './diskHoldCore'
import { createWeekly, weeklyTimer } from './diskWeeklyCore'
import { sizeKey, sizesOf } from './diskFastScanCore'
import { setDiskDesk } from './diskTool'
import { getState } from './store'
import * as chat from './chat'
import { jobStates, projectBusy } from '../shared/jobEnd'
import { getActivity, onHookEvent } from './activity'
import { factsFor } from './threadOverview'
import { cachedThreadReviews, reviewForStorage, storageReviewSuperseded } from './threadReview'
import { AsyncLocalStorage } from 'node:async_hooks'
import { knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import { createDiskTools, type DiskTools } from './diskToolsCore'
import { realSpace, volumeNameOf } from './diskVolumesCore'
import { deleteItems } from './diskScanCore'
import { createDeleteJob } from './diskDeleteJobCore'
import { setRemoveGate } from './fastRemoveCore'
import type { DeleteJobPick } from '../shared/diskDeleteJob'
import { liveProtection, onLiveProtection } from './liveProtectCore'
import { createLiveHold } from './diskLiveHoldCore'
import { registerDiskReviewAi } from './diskReviewAi'
import { installJobCleanup } from './jobCleanupCore'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const SWEEP_FIRST_MS = 3 * 60_000
const SWEEP_EVERY_MS = 6 * 3_600_000
const TIDY_FIRST_MS = 10 * 60_000
const AUTO_FIRST_MS = 15 * 60_000
const HOLDS_FIRST_MS = 25 * 60_000 // the sweep's first look: after the timer's own (AUTO_FIRST_MS), never while Evani.App is starting
const PURGE_FIRST_MS = 5 * 60_000 // the 2-day hold's first purge: a few minutes after start-up
const KEEP_MS = 30_000 // how long a project's list of working copies, and the folders that may be cleaned, are reused

// Where Claude Code keeps the transcripts of sessions started in `folder`, in every account.
const transcriptDirs = (folder: string): string[] => knownAccounts().map((a) => path.join(projectsDirFor(a), projectSlug(folder))).filter((dir) => fs.existsSync(dir))

// Hidden test instances only (scripts/disk-ui-check.mjs): the folders in EVANI_DISK_PLACES_UNDER
// stand for the tops of another drive, so the check never writes at a real drive's top.
const placesUnder = process.env.VIBEDECK_HEADLESS === '1' ? process.env.EVANI_DISK_PLACES_UNDER : undefined
const testPlaceRoot = placesUnder
  ? (p: string, blocked: (key: string) => boolean): string | null => {
      const top = sizeKey(placesUnder)
      if (!sizeKey(p).startsWith(`${top}${path.sep}`)) return null
      const name = path.relative(placesUnder, p).split(/[\\/]/)[0]
      const root = path.join(placesUnder, name)
      return name && !blocked(sizeKey(root)) ? root : null
    }
  : undefined

// (And there the same folder stands for the whole PC to the outside guard, so its rules about your own and the
// system's folders are tried on fixtures: diskExternalCore.ts ExternalDeps. The real app passes nothing.)
const testExtDeps: ExternalDeps | undefined = placesUnder ? { fixtureTop: placesUnder } : undefined

// Hidden test instances only: EVANI_DISK_FIXTURE_DATES=1 reads a fixture's modified date as the day it was made, as the
// disk tests do (tests/diskFixtureDates.mjs). A script can set a file's modified date but never its creation time, and the
// scan counts a thing as made when its creation time says, so without this every fixture of the check reads as made just
// now and nothing in it is ever old enough to go. The real app never sets it (it needs VIBEDECK_HEADLESS=1 too).
const fixtureBorn: ((st: import('node:fs').Stats) => number) | undefined = process.env.VIBEDECK_HEADLESS === '1' && process.env.EVANI_DISK_FIXTURE_DATES === '1' ? (st) => st.mtimeMs : undefined

let ui: WebContents | null = null
export function setDiskUi(webContents: WebContents): void {
  ui = webContents
}

let disk: DiskClean | null = null
let all: DiskAll | null = null
// A project's list as it is on show, to read only (Evani.Map's notes beside it: evaniMap.ts; nothing of a note is ever
// written into the list, docs/evani-map.md "Disk Clean Up: advice only"). Null: no check yet, or not started.
export function diskScanOf(projectId: string): import('../shared/diskRetention').DiskScan | null {
  try {
    return disk?.status(projectId).scan ?? null
  } catch {
    return null
  }
}

export function diskKeptPaths(projectId: string): readonly string[] | null {
  return disk?.keptIds(projectId) ?? null
}
const send = (channel: string, ...args: unknown[]) => {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

// The engines installed with Evani.App (<data>/evani-dev/engines, docs/evani-engine-in-app.md): a
// place of its own in the check, next to the projects, once there is one (diskScanCore.ts isEnginePlace).
const enginePlace = (): { id: string; name: string; path: string }[] => {
  const dir = path.join(app.getPath('userData'), ENGINE_DATA_DIR, ENGINES_DIR)
  return fs.existsSync(dir) ? [{ id: ENGINE_PLACE_ID, name: 'Evani.dev engines', path: dir }] : []
}

// Evani.App's own work folder outside the projects (scripts/devWork.mjs; REPO-04): a place of its own in the check,
// once it is there; and the system temp folder, whose own-named leftovers are listed. A hidden test instance never
// looks at this PC's real ones: only the ones its check names (EVANI_DEV_WORK, EVANI_DISK_TEMP), else none
// (diskContainCore.ts ownPlaces).
const own = () => ownPlaces({ headless, env: process.env, workBase: () => devWorkBase(), tmpdir: () => os.tmpdir() })
const workBase = (): string | null => own().workBase
const workPlace = (): { id: string; name: string; path: string }[] => {
  const base = workBase()
  return base && fs.existsSync(base) ? [{ id: WORK_PLACE_ID, name: 'Evani.App work folder', path: base }] : []
}

// A project's working copies, as git lists them in its folder. Asked on every finished step of a helper, so the
// list is reused for a short while (a new copy counts within that time).
const trees = new Map<string, { at: number; list: string[] }>()
function treesOf(folder: string): string[] {
  const key = folder.toLowerCase()
  const hit = trees.get(key)
  const now = Date.now()
  if (hit && now - hit.at < KEEP_MS) return hit.list
  const list = worktreesOf(folder)
  Object.freeze(list)
  trees.set(key, { at: now, list })
  return list
}

// The folders Disk clean-up may clean, as real paths: every project's folder, the working copies git lists for it,
// Evani.App's work folder and the data folder (diskContainCore.ts). Nothing outside them is ever deleted.
let allowedKept: { at: number; key: string; roots: string[] } | null = null
function allowed(): string[] {
  const folders = userProjects(getState().projects).map((p) => p.path).filter(Boolean)
  const key = folders.join('|')
  const now = Date.now()
  if (allowedKept && allowedKept.key === key && now - allowedKept.at < KEEP_MS) return allowedKept.roots
  const roots = allowedRoots({ projects: folders, worktrees: folders.flatMap(treesOf), workBase: workBase(), dataDir: app.getPath('userData') })
  allowedKept = { at: now, key, roots }
  return roots
}
// The checkouts whose records say what is in the work folder: the projects and their working copies.
const recordRoots = (): string[] => userProjects(getState().projects).flatMap((p) => (p.path ? [p.path, ...treesOf(p.path)] : []))
const hasRecord = (folder: string): boolean => fs.existsSync(path.join(folder, RECORD_DIR, RECORD_FILE))

// Who still needs what, read before every check, delete, clear-out and remove-by-itself run (diskJobsCore.ts): which
// jobs are unfinished or on hold, where they work and when they were working. Every project's, every time: a job of
// another project may have written in the folder being looked at, and a project that was not read is not a project
// with no jobs (the second safety check's last look, S11: the run after a project's jobs ended read that project
// alone). A project whose facts couldn't be read has none here, and neither has one read more than JOBS_FRESH_MS
// ago: its jobs then read as "unknown", and nothing goes by itself where one of them may have worked.
const JOBS_FRESH_MS = 30 * 60_000
const jobsRead = new Map<string, { at: number; seen: JobsSeen }>()
// Each project's jobs' own lists of the files they wrote, read with the facts above (diskLinkCore.ts): what links
// something no note names to its jobs. As fresh as jobsRead; a project with none here links nothing.
const linksRead = new Map<string, { at: number; links: JobLinks }>()
const jobsOf = (projectId: string, abs: string): readonly string[] => {
  const l = linksRead.get(projectId)
  return l && Date.now() - l.at < JOBS_FRESH_MS ? jobsOfIn(l.links, abs) : []
}
// What Disk clean-up remembers of each project's jobs once their threads leave the list (a project keeps only its
// newest threads): which were settled, and which left before they were (diskJobsCore.ts JobsMemory).
let jobsMemory: ReturnType<typeof jobsMemoryStore> | null = null
const unreadSaid = new Set<string>() // projects whose jobs couldn't be read, already said in the log
// A private review lives only for the current project's maintenance turn.
// The next check reads a fresh job list and never acts on saved UI labels.
interface CleanupScope {
  review: StorageReview
  closed: boolean
  jobs?: { seen: JobsSeen; baseline: JobsSeen }
}
const cleanupScope = new AsyncLocalStorage<CleanupScope>()
const cleanupFacts = async (id:string) => {
  const facts = await factsFor(id)
  const scope=cleanupScope.getStore()
  if (!scope || scope.closed || scope.review.id!==id) return facts
  const result=scope.review.apply(facts)
  if (result===facts) scope.jobs=undefined
  return result
}

async function readJobs(): Promise<void> {
  const byId = new Map(userProjects(getState().projects).map((p) => [p.id, p.path]))
  jobsMemory ??= jobsMemoryStore(path.join(app.getPath('userData'), 'disk-jobs.json'), (line) => console.log(line))
  let read = 0
  // A turn of the event loop between projects and between the two looks at one (21 Nov 2026,
  // scripts/load-stall-check.mjs): factsFor answers at once, so every project's looks ran back to back in one turn,
  // a 1.1 s stall of the main thread with the two big projects.
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
  for (const id of byId.keys()) {
    try {
      await nextTurn()
      const folder = byId.get(id)
      const now = Date.now()
      const facts = await factsFor(id)
      const options = { copies: folder ? treesOf(folder) : [], fold: sizeKey, sep: path.sep }
      const seen = jobsSeen(facts, now, options)
      await nextTurn()
      linksRead.set(id, { at: now, links: jobLinks(facts.runs, { fold: sizeKey, sep: path.sep }) })
      // (A list that couldn't be read was kept aside and carried on empty: nothing before that is certain.)
      const memory = rememberJobs(jobsMemory.get(id), seen, now, lostListAt(path.join(app.getPath('userData'), 'activity'), id))
      jobsMemory.set(id, memory)
      const baseline = indexJobUse(withMemory(seen, memory), sizeKey, path.sep)
      jobsRead.set(id, { at: now, seen: baseline })
      // Never promote a cleanup-only review into shared job memory. Tie
      // the private lookup to this exact reading, including if it fails.
      const scope=cleanupScope.getStore()
      if (scope && !scope.closed && scope.review.id===id) {
        scope.jobs = undefined
        const local=scope.review.apply(facts)
        if (local!==facts) {
          await nextTurn()
          const read=indexJobUse(withMemory(jobsSeen(local,now,options),memory),sizeKey,path.sep)
          if (!scope.closed && scope.review.available()) scope.jobs={seen:read,baseline}
        }
      }
      unreadSaid.delete(id)
      read++
    } catch (e) {
      jobsRead.delete(id)
      linksRead.delete(id)
      // (Said once per project until it reads again: while it can't be read, nothing goes by itself anywhere one of
      // its jobs may have worked, which is every project's folder.)
      if (!unreadSaid.has(id)) console.log(`disk clean-up: the jobs of project ${id} couldn't be read (${(e as Error)?.message ?? e}): nothing is removed by itself until they can be`)
      unreadSaid.add(id)
    }
  }
  if (read) jobsMemory.save()
  jobsReadAt = Date.now()
}
// The same, when the last reading is older than `ms` (one reading at a time). Disk clean-up asks for it before each
// project's look that may remove by itself, and again right before anything goes (diskCleanCore.ts rereadJobs; the
// final look, F5): a look of every project takes minutes, and a job can be picked back up or put on hold meanwhile.
const JOBS_REREAD_MS = 60_000
let jobsReadAt = 0
let jobsReading: Promise<void> | null = null
function readJobsIfOlder(ms: number): Promise<void> {
  if (Date.now() - jobsReadAt < ms) return Promise.resolve()
  jobsReading ??= readJobs().finally(() => {
    jobsReading = null
  })
  return jobsReading
}
// What was read recently enough to answer with.
function jobsNow(): Map<string, JobsSeen> {
  const out = new Map<string, JobsSeen>()
  const now = Date.now()
  const scope=cleanupScope.getStore()
  for (const [id, j] of jobsRead) if (now - j.at < JOBS_FRESH_MS) {
    const local=scope?.jobs
    out.set(id,local && local.baseline===j.seen && scope && !scope.closed && scope.review.available() ? local.seen : j.seen)
  }
  return out
}
const allIds = (): string[] => userProjects(getState().projects).map((p) => p.id)
const isPlace = (id: string): boolean => id === ENGINE_PLACE_ID || id === WORK_PLACE_ID
// Was a job that is unfinished or on hold working at that moment (or, with `until`, at any moment from then to
// `until`)? A project: its own jobs, and any other project's job that wrote in its folder. A place of Evani.App's own
// (its work folder): the project whose checkout's work folder the thing is in, else every project's.
const workLookup=createWorkLookup(devWorkRoot,sizeKey,path.sep)
function jobAround(projectId: string, at: number, abs: string, until?: number): JobAround {
  if (!isPlace(projectId)) {
    // From what was read for this look alone (readJobs reads every project's): a project with no reading that is
    // recent enough can't be ruled out, so the answer is then "unknown" (diskJobsCore.ts jobAroundProject).
    const folder = userProjects(getState().projects).find((p) => p.id === projectId)?.path
    return jobAroundProject(jobsNow(), projectId, allIds(), at, until, folder ? { root: folder, fold: sizeKey, sep: path.sep } : undefined)
  }
  // (Every checkout's own work folder: a job of another project that wrote there, or in the checkout, counts too, and
  // a project with no reading can't be ruled out. The final look, F2: diskJobsCore.ts jobAroundPlace.)
  const projects=userProjects(getState().projects)
  const roots=projects.filter(p=>!!p.path).map(p=>({id:p.id,path:p.path,trees:treesOf(p.path)}))
  const env = [process.env.EVANI_DEV_WORK,process.env.LOCALAPPDATA,process.env.APPDATA,process.env.XDG_CACHE_HOME].join('\0')
  const works=workLookup(roots,env,abs)
  return jobAroundPlace(jobsNow(), allIds(), works, abs, at, until, { fold: sizeKey, sep: path.sep })
}
// Does a job that is unfinished or on hold work in this folder or file? (A project whose jobs couldn't be read is
// answered by jobAround's 'unknown': everything of it then needs a tick.)
const jobUses = (_projectId: string, abs: string): boolean => jobUsesIn(jobsNow(), abs, sizeKey, path.sep)
// Does the project have a job that is unfinished or on hold (null: not read lately)? (Evani.App's own places: always.)
const projectOpen = (projectId: string): boolean | null => (isPlace(projectId) ? true : projectJobsOpen(jobsNow(), projectId))

// A finished step that writes or makes something is noted in the project's record (diskRecordCore.ts stepNoter,
// noteStep): what it made, who (the helper's task) and for which job. Steps that only read are not looked at.

// EVANI AI's all-projects card on the owner's paired phone (src/shared/phoneDisk.ts; remote.ts disk.read and disk.act):
// the very same handlers as the PC's own tab below, set when Disk clean-up starts. Null until then.
export interface PhoneDiskPort {
  allStatus(): unknown
  status(projectId: string): unknown
  remove(projectId: string, scanId: string, ids: string[]): Promise<unknown>
  keep(projectId: string, itemId: string, on: boolean): unknown
  look(projectId: string): Promise<unknown>
  checkAll(byOwner: boolean): Promise<unknown>
  cancel(): unknown
  toolsStatus(): unknown
  toolsLook(): unknown
  toolsPreview(taskId: string): unknown
  toolsRun(previewId: string): unknown
}
export let phoneDiskPort: PhoneDiskPort | null = null

// The phone's Clean Up tab (src/shared/phoneCleanup.ts, main/phoneCleanupCore.ts; remote.ts cleanup.start): one run is
// exactly the PC tab's Check of every project as the owner presses it (checkAll with byOwner), so it removes only what
// the check decides Remove (SAFE-52), as his purple button does. It takes no
// paths, rules or options. `busy`: a check or clean-up of every project is going already. Null until Disk clean-up starts.
export let phoneCleanup: import('./phoneCleanupCore').CleanupEngine | null = null

// How busy the PC is since the last time it was asked (0..1), from the cores' own counters; null the first time.
let cpuLast: { idle: number; total: number } | null = null
function cpuBusy(): number | null {
  let idle = 0
  let total = 0
  for (const c of os.cpus()) {
    idle += c.times.idle
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq
  }
  const before = cpuLast
  cpuLast = { idle, total }
  if (!before || total <= before.total) return null
  return 1 - (idle - before.idle) / (total - before.total)
}

export function registerDiskClean(handle: Handle, installedCommit?: string): void {
  const dataDir = app.getPath('userData')
  const tmpDir = own().tempDir
  // What each look found in a working copy, kept in the data folder: a project with well over a hundred copies can't
  // be asked about every one inside one check's time, and what was learnt used to be lost at each restart.
  const copyLooks = copyLooksStore(path.join(dataDir, 'disk-copy-looks.json'), (line) => console.log(line))
  disk = createDiskClean({
    copyLooks,
    file: path.join(dataDir, 'disk-clean.json'),
    now: Date.now,
    settings: () => effectiveDiskSettings(diskSettingsOf(getState().settings)),
    projects: () => [
      ...userProjects(getState().projects).map((p) => ({ id: p.id, path: p.path })),
      ...[...enginePlace(), ...workPlace()].map((e) => ({ id: e.id, path: e.path }))
    ],
    allowed,
    jobState: (projectId, job, topic) => jobStateIn(jobsNow(), projectId, job, topic),
    jobUses,
    projectOpen,
    jobAround,
    rereadJobs: () => readJobsIfOlder(JOBS_REREAD_MS),
    rereadNow: async () => {
      await readJobsIfOlder(0)
      const read = jobsNow()
      if (!allIds().every(id => read.has(id))) throw new Error('Some projects could not confirm their current jobs')
    },
    workBase: workBase(),
    recordRoots,
    // What a project may clean outside those folders, asked again at every delete (diskAllCore.ts homesFor).
    owned: (projectId) => (all ? all.homesFor(projectId, allowed()) : null),
    jobsOf,
    ...(testExtDeps ? { extDeps: testExtDeps } : {}),
    // What goes from Evani.App's own places (its work folder, its engines) is written down here; what goes from a
    // project, in that project's own `.evani` folder (diskRemovedCore.ts).
    placesRemoved: path.join(dataDir, PLACES_REMOVED_FILE),
    settled: (projectId, scan, gone) => (all ? all.settle(projectId, scan, gone) : null),
    changed: (projectId) => send('disk:update', projectId),
    // Screenshots are cleared only when a project has no job going (src/shared/jobEnd.ts); one that has waits for the
    // next pass of the timer.
    busy: async (projectId) => {
      const f = await cleanupFacts(projectId)
      return !!f.runs.length && projectBusy(jobStates(f), Date.now())
    },
    scanDeps: { sizes: (_root, dirs) => sizesOf(dirs, { log: (line) => console.log(line) }), ...(fixtureBorn ? { born: fixtureBorn } : {}) },
    // A project's Check now is the overview's check for that project: one set of figures for both.
    fullScan: (projectId) => (all ? all.scanProject(projectId) : Promise.resolve(null)),
    versionsLook: (projectId, o) => (all ? all.versionsLook(projectId, o) : Promise.resolve(null)),
    log: (line) => console.log(line)
  })
  const d = disk
  // The owner's check of every project is removing what can go (after its scan): the tab says so.
  let removingAll = false
  // What that check removed, shown in the tab until the next check of every project.
  let removedAll: RemovedByItself | null = null
  const allStatus = (status: DiskAllStatus): DiskAllStatus => ({ ...status, ...(removingAll ? { removing: true } : {}), ...(removedAll ? { removedByItself: removedAll } : {}) })
  all = createDiskAll({
    copyLooks,
    file: path.join(dataDir, 'disk-all.json'),
    now: Date.now,
    settings: () => effectiveDiskSettings(diskSettingsOf(getState().settings)),
    projects: () => [...userProjects(getState().projects).map((p) => ({ id: p.id, name: p.name, path: p.path })), ...enginePlace(), ...workPlace()],
    adopt: (projectId, scan) => d.adopt(projectId, scan),
    changed: (status) => send('disk:all-update', allStatus(status)),
    // A project's own check as it goes, kept with its run in the project's status; null when it is over.
    progress: (projectId, p) => void d.noteProgress(projectId, p),
    transcriptDirs,
    workBase: workBase(),
    dataDir,
    tempDir: tmpDir,
    jobState: (projectId, job, topic) => jobStateIn(jobsNow(), projectId, job, topic),
    jobUses,
    projectOpen,
    jobAround,
    jobsOf,
    ...(testPlaceRoot ? { placeRoot: testPlaceRoot } : {}),
    ...(testExtDeps ? { extDeps: testExtDeps } : {}),
    ...(fixtureBorn ? { scanDeps: { born: fixtureBorn } } : {}),
    policy: {}, // the deliverable-only retention policy (SAFE-47): tick boxes for the owner, nothing automatic
    // What the owner marked Keep in a project's list: decided Keep (shared/diskDecide.ts).
    kept: (projectId) => d.keptIds(projectId),
    log: (line) => console.log(line)
  })
  const a = all
  // The 2-day hold (SAFE-52; diskHoldCore.ts): what Disk clean-up removes is moved into a hold folder on its own drive
  // when that drive has the room (a project's, the work folder's or the data folder's hold; from anywhere else, the work
  // or data folder's hold on that drive, else the drive's own evani-hold), and deleted for good 2 days later; else
  // deleted for good at once. Hidden test instances get no hold.
  let lowSpace: (() => void) | undefined
  if (!headless)
    configureHold({
      lowSpace: () => lowSpace?.(),
      roots: () => [
        ...userProjects(getState().projects)
          .filter((p) => !!p.path)
          .map((p) => ({ root: p.path, kind: 'project' as const })),
        ...(workBase() ? [{ root: workBase()!, kind: 'work' as const }] : []),
        { root: dataDir, kind: 'data' as const }
      ],
      space: realSpace,
      // (What it holds in a drive's own evani-hold, written down where only this user can: see diskHoldCore.ts.)
      register: path.join(dataDir, 'disk-hold', 'drive-holds.json'),
      log: (line) => console.log(line)
    })
  // The tool is EVANI AI's alone (diskTool.ts): it looks at every project together (never "isn't in Evani.App") and
  // shows the tab's all-projects view in her chat at once, so the check counts up there while it runs
  // (DiskAllChatCard.tsx). It only ever reports: nothing is removed by a check an agent starts, whatever the setting
  // says; deleting is the owner's ticks and his confirm in that view. A project's agents have no disk tool.
  setDiskDesk({
    scanText: async (projectId, o) => {
      if (!isAssistant(projectId)) throw new Error('Disk clean-up is in EVANI AI only: ask the owner to open it there')
      await readJobs()
      const at = Date.now()
      chat.postItem(projectId, { kind: 'disk-all', id: `disk-all-${at}`, at })
      const last = a.status().scan
      const scan = o?.lookAgain === false && last ? last : await a.scan()
      return scan ? allSummaryText(scan, 8, { chat: true }) : 'The all-projects check was stopped before it finished; nothing was deleted.'
    }
  })

  handle('disk:status', (projectId: string) => d.status(String(projectId)))
  // `byOwner`: the owner pressed Check himself (the tab's button). Only then, and with "Remove what can go by itself"
  // on, is what the check finds removed without ticking each item (diskCleanCore.ts removeFound).
  // The check is Evani.App's own (diskCleanCore.ts scan: runs): it goes on whether or not the tab stays open, a second
  // press joins it, and any tab opened meanwhile shows it from disk:status.
  handle('disk:scan', async (projectId: string, byOwner?: boolean) => {
    const id = String(projectId)
    await readJobs()
    // (The jobs are read again before removing: the check can take minutes.)
    return d.scan(id, { byOwner: byOwner === true, beforeRemove: () => readJobs() })
  })
  const removePicked = async (projectId: string, scanId: string, ids: string[], confirmed: boolean) => {
    const id = String(projectId)
    await readJobs()
    return d.remove(id, String(scanId), ids, confirmed)
  }
  handle('disk:delete', removePicked)
  // The delete as a background job of this (main) process (diskDeleteJobCore.ts): the tab starts it with one confirm,
  // watches it and can stop it; leaving the tab, switching project or reloading the window does not touch it, and
  // pressing again joins the running one. Each project's ticked ids go to the very same remove as `disk:delete`.
  const deleteJob = createDeleteJob({
    remove: async (projectId, scanId, ids, hooks) => {
      await readJobs()
      return d.remove(String(projectId), String(scanId), ids, true, hooks)
    },
    sizes: (projectId, scanId, ids) => {
      const scan = d.status(String(projectId)).scan
      const out = new Map<string, number>()
      if (!scan || scan.id !== scanId) return out
      const want = new Set(ids)
      for (const i of scan.items) if (want.has(i.id)) out.set(i.id, i.bytes)
      return out
    },
    prepare: () => readJobs(),
    after: (projectIds) => {
      // Each preview is used up by its delete: look at those projects again, one after another (a look deletes nothing).
      void (async () => {
        for (const id of projectIds) await d.scan(id).catch(() => {})
      })()
    },
    file: path.join(dataDir, 'disk-delete-job.json'),
    emit: (view) => send('disk:delete-update', view),
    cpu: cpuBusy,
    setGate: setRemoveGate,
    log: (line) => console.log(line)
  })
  handle('disk:delete-start', (picks: DeleteJobPick[], confirmed: boolean) => deleteJob.start(picks, confirmed === true))
  handle('disk:delete-status', () => deleteJob.status())
  handle('disk:delete-cancel', () => deleteJob.cancel())
  handle('disk:delete-dismiss', () => deleteJob.dismiss())
  // The list's Keep / Undo on an item (remembered in the project's record) and Show in folder (only a path the check
  // found: diskCleanCore.ts revealPath). Neither moves or deletes anything.
  handle('disk:keep', (projectId: string, id: string, on: boolean) => d.keepItem(String(projectId), String(id), on === true))
  handle('disk:reveal', (projectId: string, id: string) => {
    const full = d.revealPath(String(projectId), String(id))
    if (!full) throw new Error('That item isn’t in the list any more: check again.')
    if (!fs.existsSync(full)) throw new Error('It isn’t there any more: check again.')
    shell.showItemInFolder(full)
  })
  // Settings' "Recently removed": the newest of what was written down, from every project's own list and the data
  // folder's (Evani.App's own places). Read only.
  handle('disk:removed', (max?: number) =>
    recentlyRemoved(
      [
        ...userProjects(getState().projects).filter((p) => !!p.path).map((p) => ({ name: p.name, place: { root: p.path } })),
        { name: 'Evani.App’s own folders and tools', place: { file: path.join(dataDir, PLACES_REMOVED_FILE) } }
      ],
      Math.min(200, Math.max(1, Math.round(Number(max)) || 50))
    )
  )
  // Settings' "Held for 2 days" (diskHoldCore.ts): what the hold keeps now, each with Show (its folder) and Put back
  // (where it was, never over anything there now; its "Recently removed" entry is taken back). Nothing is deleted here.
  handle('disk:held', () => listHeld())
  handle('disk:held-show', async (id: string) => {
    const p = await heldPath(String(id))
    if (!p) throw new Error('It isn’t in the 2-day hold any more.')
    shell.showItemInFolder(p)
  })
  handle('disk:held-put-back', async (id: string) => {
    const held = (await listHeld()).find((h) => h.id === String(id))
    const r = await putBack(String(id))
    if (r.ok && !r.left && held) {
      const place = held.kind === 'project' ? { root: held.root } : { file: path.join(dataDir, PLACES_REMOVED_FILE) }
      notePutBack(place, held.id)
    }
    return r
  })
  // "Rescued work" in EVANI AI's Disk clean-up, project by project: commits a removed working copy alone held, kept on hidden refs in the project
  // (copyStrandedCore.ts rescuedWork). Read only.
  handle('disk:rescued', async (projectId: string): Promise<RescuedList> => {
    const p = userProjects(getState().projects).find((x) => x.id === String(projectId))
    if (!p?.path) return { items: [], rebased: 0 }
    const root = await fs.promises.realpath(p.path).catch(() => '')
    if (!root) return { items: [], rebased: 0 }
    return (await rescuedWork(root, runGit)) ?? { items: [], rebased: 0 }
  })
  handle('disk:all-status', () => allStatus(a.status()))
  // "Review with AI" for Keep, Not Evani’s and Needs your OK (diskReviewAi.ts): one read-only question about the lists
  // held now. It deletes, ticks and keeps nothing.
  registerDiskReviewAi(handle, () =>
    (a.status().scan?.projects ?? []).flatMap((r) => {
      const scan = r.missing || r.sameAs ? null : d.status(r.projectId).scan
      return scan ? [{ projectId: r.projectId, name: r.name, scan }] : []
    })
  )
  // (`went`: what each project's removal handed back, for the phone's Clean Up report; null when nothing was removing.)
  // `weekly`: the weekly automatic run (diskWeeklyCore.ts): the same check and removal, narrower (diskCleanCore.ts
  // removeFound `weekly`).
  const checkAllWith = async (byOwner?: boolean, o: { weekly?: boolean } = {}): Promise<{ scan: Awaited<ReturnType<DiskAll['scan']>>; went: import('./diskCleanCore').AutoRemoved[] | null }> => {
    removedAll = null
    await readJobs()
    // (The owner's press, the purple button, always removes what the check decides Remove, with no question, whatever
    // "Remove what can go by itself" says; "Check only" removes nothing: SAFE-52.)
    const removing = byOwner === true
    if (!removing) return { scan: await a.scan(), went: null }
    const runStart = Date.now()
    // A finished ticked delete's result box (diskDeleteJobCore.ts) is the run before this one: it makes way for this
    // run's own result, so the screen never shows an older run's figures as this press's.
    deleteJob.dismiss() // (never a running one)
    removingAll = true
    send('disk:all-update', allStatus(a.status()))
    let went: import('./diskCleanCore').AutoRemoved[] = []
    try {
      // Each project's removal runs right after the check sorts it (diskAllCore.ts `each`), with the jobs read again
      // first: never once every project is sorted, when the first lists are long past their freshness (7 Dec 2026).
      let byProject: Record<string, import('./diskCleanCore').AutoRemoved> = {}
      // (Pressed while a plain check runs: it joins that check, then removes from the lists it made.)
      const joined = a.status().running
      const scan = await a.scan(
        joined
          ? {}
          : {
              each: async (projectId, scanId) => {
                await readJobs()
                byProject[projectId] = await d.removeFoundOne(projectId, scanId, o)
              }
            }
      )
      if (joined && scan) {
        await readJobs()
        byProject = await d.removeFoundAll(Object.fromEntries(scan.projects.map((r) => [r.projectId, r.scanId])), o)
        a.noteCleaned() // (this run removed: the weekly run counts from it)
      }
      went = Object.values(byProject)
      // What was left out, by name and why (7 Dec 2026: one project gone, or failing, is never a reason to remove
      // nothing), and what a delete-time check kept of what was Safe to delete, with its commonest reasons.
      const name = new Map(((scan ?? a.status().scan)?.projects ?? []).map((r) => [r.projectId, r.name]))
      const skippedProjects = [
        ...(scan?.skipped ?? []).map((x) => ({ name: x.name, why: x.why })),
        ...Object.entries(byProject).filter(([, r]) => r.notDone).map(([id, r]) => ({ name: name.get(id) ?? id, why: r.notDone! }))
      ]
      const stayed = Object.entries(byProject).flatMap(([id, r]) => r.skipped.filter((x) => x.why !== 'Already gone').map((x) => ({ id: `${id}\u0000${x.id}`, why: x.why, ...(x.freed ? { freed: x.freed } : {}) })))
      const sizeOf = new Map<string, number>(Object.keys(byProject).flatMap((id) => (d.status(id).scan?.items ?? []).map((i): [string, number] => [`${id}\u0000${i.id}`, i.bytes])))
      const leftBytes = went.reduce((n, r) => n + (r.leftBytes ?? 0), 0)
      const leftWhy = leftReasons(stayed, (id) => sizeOf.get(id) ?? 0)
      const projects = went.filter((r) => r.removed > 0).length
      // (How much of it the 2-day hold keeps for now, on a drive with room: diskHoldCore.ts.)
      const heldBytes = heldBytesSince(runStart)
      removedAll = {
        at: Date.now(),
        count: went.reduce((n, r) => n + r.removed, 0),
        freed: went.reduce((n, r) => n + r.freed, 0),
        left: stayed.length,
        ...(leftBytes ? { leftBytes } : {}),
        ...(leftWhy.length ? { leftWhy } : {}),
        ...(projects ? { projects } : {}),
        ...(skippedProjects.length ? { skippedProjects } : {}),
        heldBytes
      }
    } finally {
      removingAll = false
      send('disk:all-update', allStatus(a.status()))
    }
    return { scan: a.status().scan, went }
  }
  const checkAll = async (byOwner?: boolean) => (await checkAllWith(byOwner === true)).scan
  handle('disk:all-scan', checkAll)
  handle('disk:all-cancel', () => a.cancel())

  // Tool and system clean-ups (diskToolsCore.ts; EVANI AI's all-projects view): the look only asks the tools; a
  // preview shows what a tool's own command would remove; only a run that names that preview, after the owner's
  // confirm, runs the command (each written down, with the drive's free space before and after). A hidden test
  // instance never asks this PC's real tools: its look is empty.
  const tools: DiskTools = createDiskTools({
    platform: process.platform,
    home: os.homedir(),
    env: process.env,
    size: async (p) => {
      const got = (await sizesOf([p], { log: (line) => console.log(line) })).get(sizeKey(p))
      return got ? { bytes: got.bytes, files: got.files } : null
    },
    space: realSpace,
    volumeName: (p) => volumeNameOf(p),
    allowed,
    deletePath: (root, id, o) => deleteItems(root, [id], { allowed: o.allowed, notes: o.notes, log: (line) => console.log(line) }),
    removedFile: path.join(dataDir, PLACES_REMOVED_FILE),
    log: (line) => console.log(line),
    ...(headless ? { exists: () => false } : {})
  })
  handle('disk:tools-status', () => tools.last())
  handle('disk:tools-look', () => tools.look())
  handle('disk:tools-preview', (taskId: string) => tools.preview(String(taskId)))
  handle('disk:tools-run', (previewId: string, confirmed: boolean) => tools.run(String(previewId), confirmed === true))

  // The paired phone's calls (src/shared/phoneDisk.ts): each is one of the handlers above, unchanged. A delete and a
  // tool's clean-up from the phone come only with its confirm (the phone's own confirm, the same as this tab's).
  phoneDiskPort = {
    allStatus: () => allStatus(a.status()),
    status: (projectId) => d.status(String(projectId)),
    remove: (projectId, scanId, ids) => removePicked(projectId, scanId, ids, true),
    keep: (projectId, itemId, on) => d.keepItem(String(projectId), String(itemId), on === true),
    // A look after a delete, as the tab's: deletes nothing (never `byOwner`).
    look: async (projectId) => {
      await readJobs()
      return d.scan(String(projectId))
    },
    checkAll: (byOwner) => checkAll(byOwner === true),
    cancel: () => a.cancel(),
    toolsStatus: () => tools.last(),
    toolsLook: () => tools.look(),
    toolsPreview: (taskId) => tools.preview(String(taskId)),
    toolsRun: (previewId) => tools.run(String(previewId), true)
  }
  // The phone's Clean Up tab: the owner's own Check of every project, nothing else (see phoneCleanup above). Its report
  // is what that check's removal handed back, so it says what this tab's "Removed by itself" line says.
  phoneCleanup = {
    busy: () => a.status().running || removingAll,
    run: async () => {
      const { scan, went } = await checkAllWith(true)
      return {
        finished: !!scan,
        removing: went !== null,
        gone: (went ?? []).flatMap((r) => r.gone ?? []),
        // (The same sums as removedAll, the tab's line, from this run's own results.)
        freed: (went ?? []).reduce((n, r) => n + r.freed, 0),
        left: (went ?? []).reduce((n, r) => n + r.skipped.length, 0)
      }
    }
  }

  // The record of what gets made: each finished step that wrote a file or made a folder, in its project's own record.
  // Before the step runs (a hook's listeners are called before its tool starts) the places it names are looked at:
  // one that was not there then and is there afterwards was made by that step, and its note says so. That proof is
  // what lets Disk clean-up remove something outside Evani.App's own folders (diskExternalCore.ts).
  //
  // The two halves arrive on two different lines (diskRecordCore.ts stepNoter): "about to run" reaches activity.ts's
  // listeners (onHookEvent); "finished" never does: it reaches addinHooks.ts's (onToolResult). Until 13 Nov 2026
  // both halves listened on the first line, so no helper's step was ever noted.
  const noter = stepNoter({
    ctx: (project) => ({ root: project.path, worktrees: treesOf(project.path), workBase: workBase(), dataDir, tmpDir, home: os.homedir() }),
    by: (project, input) => (!input.agent_id ? 'Orchestrator' : getActivity(project.id).runs.find((r) => r.id === input.agent_id)?.task || 'A helper'),
    skip: (project) => isAssistant(project.id),
    // After the hook has answered: a step never waits for its note.
    later: (fn) => void setImmediate(fn)
  })
  onHookEvent((project, event, _activity, input) => {
    if (event === 'PreToolUse') noter.before(project, input)
  })
  onToolResult((project, input) => noter.after(project, input))

  // The background passes below never start while Evani.Live is streaming: one that comes due then runs a minute after
  // the stream ends (diskLiveHoldCore.ts; the owner's brief of 29 Nov 2026). The owner's own checks never wait.
  const liveHold = createLiveHold({ live: () => liveProtection().on, onChange: (fn) => void onLiveProtection(() => fn()), log: (line) => console.log(line) })
  const unlessLive = (key: string, fn: () => Promise<unknown>) => () => void liveHold.run(key, () => background.run(key,fn))
  // A single, low-priority maintenance lane starts only after the healthy
  // launch window. All installations, including upgrades with existing
  // projects, use it. It does not open a tab or run an AI session.
  let discovered: StorageDiscovery | undefined
  let checkingJobs = false
  let throttleUntil = 0
  let nextPressureCheck = 0
  const overloaded = () => {
    const now = Date.now()
    if (now >= nextPressureCheck) {
      nextPressureCheck = now + 5000
      const usage = cpuBusy()
      if ((usage != null && usage >= 0.88) || os.freemem() < 1.5 * 1024 ** 3) throttleUntil = now + 15_000
    }
    return now < throttleUntil
  }
  const background = maintenanceQueue({
    busy: (): boolean => maintenance.busy() || checkingJobs || removingAll || a.status().running || liveProtection().on || overloaded(),
    later: (ms, task) => { setTimeout(task, ms).unref?.() },
    failed: e => console.log('Disk maintenance deferred', (e as Error).message)
  })
  const installed = 'storage-' + BUILD_STORAGE_SCHEMA + '-' + app.getVersion() + '-' + (installedCommit ?? '')
  const maintenance = createStorageWorker({
    dir: path.join(dataDir,'storage-inventory'),
    projects: () => userProjects(getState().projects).filter(p => !!p.path),
    enabled: () => effectiveDiskSettings(diskSettingsOf(getState().settings)).autoRemove,
    busy: (): boolean => background.busy() || checkingJobs || removingAll || a.status().running || liveProtection().on || overloaded(),
    now: Date.now,
    token: () => installed,
    inventory: async (p,stop) => {
      discovered = undefined
      const result = await classifyStorage(p,{now:Date.now(),stop,git:storageGit,kept:new Set(d.keptIds(p.id)),workBase:workBase()})
      discovered = result
      return result.rows
    },
    service: async (p, rows, stop) => {
      const current = discovered
      if (current?.rows !== rows || stop()) return
      let scope: CleanupScope | undefined
      try {
        const project=getState().projects.find(x=>x.id===p.id && x.path===p.path)
        if (!project) return
        if (!cachedThreadReviews(p.id) && rows.some(r=>r.state==='check' && (r.due??Infinity)<=Date.now())) {
          const facts=await factsFor(p.id)
          // Saved commit labels are a reason to refresh only. They are
          // never taken as permission to remove anything.
          if (!stop() && !facts.reviews && facts.runs.some(r=>r.endedAt && !r.archived && !r.resolved && r.lastReview?.state==='committed')) {
            const bind=bindStorageReviews(facts)
            const reviewed=await reviewForStorage(project,stop)
            if (reviewed && !stop()) scope={review:bind.withReview(reviewed,()=>stop() || storageReviewSuperseded(p.id)),closed:false}
          }
        }
        if (stop()) return
        if (scope) await cleanupScope.run(scope,()=>d.storageMaintenance(p,current,stop))
        else await d.storageMaintenance(p,current,stop)
        if (!stop() && rows.some(r=>r.state==='removed')) a.refreshVolumes()
      } finally {
        if (scope) { scope.closed=true; scope.jobs=undefined }
        discovered = undefined
      }
    },
    log: line => console.log(line)
  })
  if (!headless) {
    const cancelStart = afterHealthReport(130_000, () => maintenance.start())
    app.once('before-quit', () => { cancelStart(); maintenance.stop(); background.stop() })
  }
  // The register's completion event feeds only the finished job's own
  // scratch. Never start a full scan, version purge or project sweep here.
  if (!headless) installJobCleanup({
    busy: () => removingAll || a.status().running || liveProtection().on || maintenance.busy() || background.busy() || overloaded(),
    later: (ms, task) => { setTimeout(task, ms).unref?.() },
    run: async (projectId, job) => {
      const p = getState().projects.find(p => p.id === projectId)
      if (!p?.path || isAssistant(projectId) || !hasRecord(p.path)) return
      checkingJobs = true
      try { return await d.jobEnded(projectId, job, { scoped: true }) }
      finally { checkingJobs = false; maintenance.wake(projectId) }
    },
    log: line => console.log(line)
  })

  // The automatic passes, the app's own and for every project at once, on its timer (never set off by one project's job;
  // see the top of this file): the screenshot clear-out, older versions, removal by itself and the sweep. Each first
  // comes a few minutes after Evani.App starts, never while it is starting, then every 6 hours.
  const sweep = unlessLive('the screenshot clear-out', () => readJobs().then(() => d.sweepShots()).catch((e) => console.log(`disk clean-up: ${(e as Error).message}`)))
  setTimeout(sweep, SWEEP_FIRST_MS).unref?.()
  setInterval(sweep, SWEEP_EVERY_MS).unref?.()
  // Older versions (Archived Versions; tidyVersions itself at most hourly per project).
  const tidy = unlessLive('older versions', () => readJobs().then(() => d.tidyVersions()).catch((e) => console.log(`disk clean-up: older versions: ${(e as Error).message}`)))
  setTimeout(tidy, TIDY_FIRST_MS).unref?.()
  setInterval(tidy, SWEEP_EVERY_MS).unref?.()
  // "Remove what can go by itself": once a week, the weekly run (diskWeeklyCore.ts; SAFE-52: check every project,
  // decide, remove what is decided Remove with no questions, but never what only the owner's own press takes), when the
  // last run that removed is 7 days old or more; the first a week after the update (seeded at the first start); never in
  // a hidden test instance, never while a check or a removal runs, never while Evani.Live streams. Otherwise only what is
  // on the record (diskCleanCore.ts autoRemove). A project with no record is not looked at; with none anywhere, no jobs
  // are read.
  const weekly = createWeekly({
    now: Date.now,
    headless,
    enabled: () => effectiveDiskSettings(diskSettingsOf(getState().settings)).autoRemove,
    busy: () => removingAll || a.status().running || maintenance.busy() || checkingJobs || overloaded(),
    lastCleanAt: () => a.lastCleanAt(),
    noteCleaned: (at) => a.noteCleaned(at),
    seedCleanAt: (at) => a.seedCleanAt(at),
    run: async () => {
      const { scan, went } = await checkAllWith(true, { weekly: true })
      return scan ? { removed: (went ?? []).reduce((x, r) => x + r.removed, 0), freed: (went ?? []).reduce((x, r) => x + r.freed, 0) } : null
    },
    log: (line) => console.log(line)
  })
  weekly.seed()
  const auto = weeklyTimer(
    liveHold,
    weekly,
    async () => {
      if (!effectiveDiskSettings(diskSettingsOf(getState().settings)).autoRemove) return
      if (!userProjects(getState().projects).some((p) => !!p.path && [p.path, ...treesOf(p.path)].some(hasRecord))) return
      await readJobs()
      await d.autoRemove()
    },
    (line) => console.log(line),
    background.run
  )
  setTimeout(auto, AUTO_FIRST_MS).unref?.()
  setInterval(auto, SWEEP_EVERY_MS).unref?.()
  // The sweep (diskCleanCore.ts sweep): the record is told what ended, crashed, stopped or abandoned jobs left behind
  // (SAFE-30); and, only once removal by itself is switched on, what a keep has run out on goes.
  const sweepHolds = unlessLive('the sweep', () => readJobs().then(() => d.sweep()).catch((e) => console.log(`disk clean-up: the sweep: ${(e as Error).message}`)))
  setTimeout(sweepHolds, HOLDS_FIRST_MS).unref?.()
  setInterval(sweepHolds, SWEEP_EVERY_MS).unref?.()
  // The 2-day hold's purge (diskHoldCore.ts): what has been held 2 days, or sits on a drive now short of room, is
  // deleted for good. A few minutes after start-up, then on the same 6-hourly timer. Never in a hidden test instance.
  if (!headless) {
    let urgent: NodeJS.Timeout | null = null
    // Re-check the actual drive reserve when a newly parked build is
    // old enough. No repeated inventory, and never race the user's check.
    lowSpace = () => {
      if (urgent) return
      urgent = setTimeout(() => {
        urgent = null
        if (removingAll || a.status().running) { lowSpace?.(); return }
        purge()
      }, YOUNG_MS + 15_000)
      urgent.unref?.()
    }
    const purge = unlessLive('the 2-day hold', () =>
      purgeHold()
        .then((r) => {
          if (r.purged) a.refreshVolumes()
          if (r.purged) console.log(`disk clean-up: the 2-day hold deleted ${r.purged} held removal(s) for good (${r.freed} bytes)`)
        })
        .catch((e) => console.log(`disk clean-up: the 2-day hold: ${(e as Error).message}`))
    )
    // Long-running builds can consume the reserve after the initial
    // purge. Sample the local application drive cheaply between sweeps.
    // The existing purge still enforces the real per-volume limit.
    setInterval(() => {
      if (urgent || checkingJobs || removingAll || a.status().running || liveProtection().on || overloaded()) return
      void fs.promises.statfs(dataDir).then(s => {
        if (s.bavail*s.bsize < holdReserve(s.blocks*s.bsize)) purge()
      }).catch(() => undefined)
    }, 10 * 60_000).unref?.()
    setTimeout(purge, PURGE_FIRST_MS).unref?.()
    setInterval(purge, SWEEP_EVERY_MS).unref?.()
  }
}
