// Disk clean-up for all projects together (EVANI AI's Disk clean-up tab), without Electron.
// One check covers every Evani.App project's folder, the side folders next to it (`Evani.Dev-*`),
// its git worktrees wherever they are, and the other folders in a folder that holds projects:
//   1. finding: each project's candidates, exactly as its own tab finds them (prepareProject);
//   2. scanning: one fast walk of all those folders (diskFastScanCore.ts: the Rust scanner, or the
//      Node walk as a fallback), with progress as it goes, cancellable;
//   3. checking: each project's preview is made from those sizes (finishProject) and handed to the
//      project's own record (adopt), so opening a project shows the same list, and a delete goes
//      through the same preview, confirm and delete-time checks as in the project's own tab.
// Nothing here deletes. The last full result is kept on disk and shown at once next time. (When the owner starts a
// check himself with "Remove what can go by itself" on, the removal is diskCleanCore.ts removeFound's, through the same
// delete-time checks, project by project right after each is sorted (`each`); `settle` then brings that project's row in
// step with what is left, so the saved check, its cards and "Last checked" are this run's, as of its end.)
// Tests: tests/diskAll.test.mjs (temp folders only).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DiskLiveProgress } from '../shared/diskLive'
import { addSorted, emptySorted, footprintOf, sideOwner, type DiskAllProgress, type DiskAllInterrupted, type DiskAllScan, type DiskAllSkipped, type DiskAllStatus, type DiskFootprint, type DiskPart, type DiskProjectRow, GONE_WHY } from '../shared/diskAll'
import { RETENTION_CLASSES, externalTotals, reclaimable, totals, type DiskItem, type DiskScan, type DiskSettings, type RetentionClass } from '../shared/diskRetention'
import { keepGoodOf } from '../shared/diskProjects'
import { driveOf, placeRootOf } from '../shared/diskVersions'
import { ENGINE_PLACE_ID, IN_USE_WHY, WORK_PLACE_ID, candidateDirs, finishProject, groupsOf, jobsRefusal, listRunning, prepareProject, readGitFacts, sortItems, sortItemsYielding, workOwnersOf, type JobAround, type JobSeen, type PreparedScan, type ScanOptions } from './diskScanCore'
import { firmOne, firmUp, pressGate } from './diskFirmCore'
import { DECIDE_TTL_DAYS, agedGate, decideAll, decisionReport, keptAtDelete } from '../shared/diskDecide'
import { LINKED_REASON, projectReferences } from './diskReferencesCore'
import { cargoInventory } from './diskCacheProof'
import { diskDeadlines } from '../shared/diskAll'
import { holdReserve } from './diskHoldCore'
import { readLedger, type Ledger } from './diskLedgerCore'
import { allowedRoots } from './diskContainCore'
import { decideExternal, externalRefusal, findExternal, projectHomes, sortOwnedVersions, tempRows, type ExternalCandidate, type ExternalDeps, type ExternalHomes } from './diskExternalCore'
import { volumesOf, type VolumeDeps } from './diskVolumesCore'
import { STATUS_BUDGET_BACKGROUND_MS, decideCopies, listCopies, recoverAsides, swallowedBy, type CopyLooks, type GitRun } from './diskCopiesCore'
import { tempLeftovers } from './diskOutsideCore'
import { readMade, type MadeEntry } from '../../scripts/fileRecord.mjs'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { outermost, runSizes, sizeKey, sizeMap, type DirSize, type OnProgress, type SizeJob, type SizeRun } from './diskFastScanCore'
import { applyRetentionPolicy, refsMark, type PolicyDeps } from './diskPolicyCore'
import { workspaceBuilds, workspaceCopyDecisions } from './workspaceRouterCore'
import { cargoCacheRule, createPlaces, projectBuildRule, decideVersions, fairDeadline, findVersions, namedPlaces, type PlaceRootOf, type VersionCandidate } from './diskPlacesCore'

// One project's older versions from a light look (versionsLook): what Archived Versions would list,
// for the retention after a job ends and every few hours (diskCleanCore.ts tidyVersions).
export interface VersionsLook {
  projectId: string
  root: string // the project's real folder
  at: number
  items: DiskItem[] // every version found (the kept ones too), cls 'archive'
  lineages: Record<string, string[]> // each lineage's versions that stay
}

// The owner's press of "Check all and remove what can go": a project's removal, run right after the check sorts it
// (its preview `scanId` just handed over). It deletes only through that project's own delete-time checks.
export type EachProject = (projectId: string, scanId: string) => Promise<unknown>

export interface DiskAllDeps {
  file: string // where the last full check is kept (userData/disk-all.json)
  now: () => number
  settings: () => DiskSettings
  projects: () => { id: string; name: string; path: string }[] // the user's projects (not EVANI AI's own)
  adopt: (projectId: string, scan: DiskScan) => Promise<void> | void // the project's preview from this check
  scanDeps?: ScanOptions
  runSizes?: (job: SizeJob, onProgress: OnProgress) => SizeRun
  worktrees?: (root: string) => Promise<string[]>
  changed?: (status: DiskAllStatus) => void // the tab should show this (throttled while scanning)
  // A project's own check as it goes (shared/diskLive.ts): its walk's totals counting up, then its sorted kinds; throttled.
  // `null`: that check is over, however it ended. The result of the check (scanProject) is what counts, never these.
  progress?: (projectId: string, p: DiskLiveProgress | null) => void
  progressEveryMs?: number // how often at most (default 250 ms; tests)
  log?: (line: string) => void
  // The places its jobs write to (diskPlacesCore.ts): where they are remembered (default: next to
  // `file`), where Claude Code keeps a folder's session transcripts, and how long a check may spend
  // reading new transcript lines (the rest is read next time).
  placesFile?: string
  transcriptDirs?: (folder: string) => string[]
  placesBudgetMs?: number
  placeRoot?: PlaceRootOf // tests: places in a temp folder (default: the folder at the top of a drive)
  // Containment (diskContainCore.ts): besides every project's folder and the working copies git lists for it,
  // Disk clean-up may clean Evani.App's own work folder and the app's data folder, and nothing else.
  workBase?: string | null
  dataDir?: string | null
  // Is the job that made something settled, unfinished, on hold, or not placeable? (the record's job; default: not looked up)
  jobState?: (projectId: string, job: string, topic?: boolean) => JobSeen
  // Was a job that is unfinished or on hold working at that moment? (diskJobsCore.ts jobAroundIn)
  jobAround?: (projectId: string, at: number, abs: string, until?: number) => JobAround
  // Does a job that is unfinished or on hold work in this folder? (a working copy such a job uses always stays)
  jobUses?: (projectId: string, abs: string) => boolean
  // Does the project have a job that is unfinished or on hold (null: its jobs couldn't be read)? Its own Cargo build
  // folders wait for none (diskPlacesCore.ts projectBuildRule; not given: they stay).
  projectOpen?: (projectId: string) => boolean | null
  env?: Record<string, string | undefined> // where a checkout's work folder is (tests: EVANI_DEV_WORK)
  volumeDeps?: VolumeDeps // tests: a made-up file system for the drives
  copiesGit?: GitRun // tests
  copiesBudgetMs?: number // how long one project's working copies may be asked about (the rest: "check again")
  copyLooks?: CopyLooks // where what each look found in a working copy is kept between checks (not given: in memory)
  // The system temp folder, where Evani.App's own-named leftovers are counted: two rows of the work folder's own
  // list (one that can be ticked), or one line of the overview where there is no work folder (null: not looked at;
  // the app passes os.tmpdir()).
  tempDir?: string | null
  // External Project Files (diskExternalCore.ts): the user's own folder, whose own folders are never cleaned
  // (default: os.homedir(); tests: a fixture folder), and for tests a fixture folder standing for the whole PC.
  home?: string | null
  extDeps?: ExternalDeps
  // The jobs whose own lists of files name a path (diskLinkCore.ts): for what no note names.
  jobsOf?: (projectId: string, abs: string) => readonly string[]
  // The deliverable-only retention policy (diskPolicyCore.ts), applied to every project's list after the firm verdicts.
  // Absent: the list is as the older rules left it (the older rules' own tests); the app gives it (diskClean.ts), and an
  // object replaces some of its inputs (tests).
  policy?: Partial<Omit<PolicyDeps, 'root' | 'now'>>
  // The ids the owner marked Keep in a project's list (diskCleanCore.ts keptIds): each is decided Keep.
  kept?: (projectId: string) => readonly string[]
}

// The places that stand beside the projects in the check, with rules of their own (never a project's side folders,
// worktrees or job history): the engines installed with Evani.App, and its own work folder.
const isPlaceId = (id: string): boolean => id === ENGINE_PLACE_ID || id === WORK_PLACE_ID

const PLACES_BUDGET_MS = 25_000
// The first check reads every project's job history from scratch (11.5 GB took 47 s on the owner's PC,
// at low priority), so its places show at once; later checks read only what's new.
const PLACES_FIRST_BUDGET_MS = 60_000
const LOOK_LEARN_MS = 5_000 // a light look reads what its jobs wrote since for this long at most

const PROGRESS_EVERY_MS = 250
const PREPARE_AT_ONCE = 4 // projects looked at together while finding what each has
const TOP_FOLDERS = 6
// How long one check may spend sizing what the walk did not cover outside Evani.App's folders (something only the
// record names; the rest is said to be too big to measure in one go, and is not offered).
const OUTSIDE_SIZE_MS = 4_000

const isWin = process.platform === 'win32'
const HOME = os.homedir()
const under = (parentKey: string, childKey: string): boolean => childKey.startsWith(parentKey.endsWith('\\') || parentKey.endsWith('/') ? parentKey : parentKey + (isWin ? '\\' : '/'))

// The project's git worktrees (git worktree list), its own folder left out.
export function gitWorktrees(root: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('git', ['worktree', 'list', '--porcelain'], { cwd: root, timeout: 20_000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
      if (err) return resolve([])
      const rootKey = sizeKey(root)
      const list = String(out)
        .split(/\r?\n/)
        .filter((l) => l.startsWith('worktree '))
        .map((l) => path.resolve(l.slice('worktree '.length).trim()))
        .filter((p) => sizeKey(p) !== rootKey)
      resolve([...new Set(list)])
    })
  })
}

interface Prepared {
  id: string
  name: string
  path: string
  prep: PreparedScan | null // null: the folder isn't there
  worktrees: string[]
  sides: string[]
  places: { path: string; how: string }[] // where its jobs write, outside its folder (any drive)
  versions: VersionCandidate[] // Archived Versions candidates (every version, the newest included)
  homes?: ExternalHomes // what it may clean outside the folders with a check of their own (diskExternalCore.ts)
  ext?: ExternalCandidate[] // External Project Files candidates
  sameAs?: string // the very same folder as this other project: checked and counted there
}

export function createDiskAll(d: DiskAllDeps) {
  let saved: DiskAllScan | null = null
  // A check still running is written down beside the kept one (`running`), and taken off when it ends. Found there at a
  // start, it was cut short by Evani.App closing: the screen says so (shared/diskAll.ts interruptedText), and nothing
  // carries its removal on (9 Dec 2026: the press's remove step never runs by itself after a restart).
  let marker: DiskAllInterrupted | null = null
  let interrupted: DiskAllInterrupted | null = null
  // When the last run that removed started its end (the owner's press or the weekly run, finished, stopped or failed),
  // kept on its own beside the check (a first start with no check yet can stamp it: diskWeeklyCore.ts seed).
  let cleanAt: number | undefined
  try {
    const raw = JSON.parse(fs.readFileSync(d.file, 'utf8'))
    if (raw?.scan && Array.isArray(raw.scan.projects)) saved = raw.scan
    if (raw?.running && typeof raw.running.at === 'number') interrupted = { at: raw.running.at, removing: raw.running.removing === true }
    const at = Number(raw?.lastCleanAt ?? raw?.scan?.lastCleanAt)
    if (Number.isFinite(at) && at > 0) cleanAt = at
  } catch {
    // Never checked, or unreadable: start empty.
  }
  const rootOf = d.placeRoot ?? placeRootOf
  const places = createPlaces({ file: d.placesFile ?? d.file.replace(/\.json$/i, '') + '-places.json', now: d.now, transcriptDirs: d.transcriptDirs, log: d.log, rootOf })
  // Light looks (versionsLook): sizes of older versions from the last look, reused while unchanged.
  const lookSizes = new Map<string, { shallow: number; dir: DirSize }>()
  let job: { promise: Promise<DiskAllScan | null>; token: { cancelled: boolean; run: SizeRun | null } } | null = null
  const ones = new Map<string, Promise<DiskScan | null>>() // a project's own checks (scanProject)
  let progress: DiskAllProgress | null = null
  let stopped = false
  let error = ''
  let lastSent = 0
  // The rows the running check is making while one project's removal runs (`each`), for settle.
  let building: DiskProjectRow[] | null = null
  // The rows the running overview check has sorted so far (the window swaps them in for the remembered ones), and how
  // many of them updates have carried already (each row is sent once: shared/diskAll.ts mergeAllStatus).
  let fresh: DiskProjectRow[] = []
  let freshSent = 0

  const homeDir = d.home === undefined ? HOME : d.home
  // One project's homes outside the folders with a check of their own: its own-named places among the ones its jobs
  // wrote in, what its record proves a step made, and the temp folder.
  const homesOf = (realRoot: string, made: ReadonlyMap<string, MadeEntry> | null | undefined, placePaths: readonly string[], roots: readonly string[], projectRoots: readonly string[]): ExternalHomes =>
    projectHomes({ realRoot, made, places: placePaths, roots, projects: projectRoots, temp: d.tempDir ?? null, home: homeDir, env: d.env }, d.extDeps ?? {})
  // Is this path shown under External Project Files: outside the project folder and Evani.App's own work and data folders?
  const realOrSelf = (p: string | null | undefined): string | null => {
    if (!p) return null
    try {
      return fs.realpathSync.native(p)
    } catch {
      return p
    }
  }
  const isExternal = (realRoot: string, abs: string): boolean => {
    const k = sizeKey(abs)
    return ![realRoot, realOrSelf(d.workBase), realOrSelf(d.dataDir)].some((r) => !!r && (sizeKey(r) === k || under(sizeKey(r), k)))
  }
  // Sort a project's older versions: the ones in a folder with a check of its own as before; the ones in one of its
  // own places outside (the outside guard passes them) by the same code, then held to that guard's proof rule.
  // (Handing the main process back as it goes: a background pass sorted them in one go, its holds' looks included, and
  // held the app for up to 113 s: the owner's health log, 28 Nov 2026.)
  type SortWith = Parameters<typeof sortItems>[1]
  const sortVersions = async (items: DiskItem[], sortWith: SortWith, homes: ExternalHomes | undefined, made: ReadonlyMap<string, MadeEntry> | null | undefined): Promise<void> => {
    const ours = homes ? items.filter((i) => i.outside && externalRefusal(i.path, homes, d.extDeps ?? {}) === null) : []
    const rest = items.filter((i) => !ours.includes(i))
    await sortItemsYielding(rest, sortWith)
    if (ours.length) await sortOwnedVersions(ours, { realRoot: sortWith.realRoot, made, now: sortWith.now, jobState: sortWith.jobState, jobUses: sortWith.jobUses, jobAround: sortWith.jobAround, jobsOf: sortWith.jobsOf, env: d.env, born: d.scanDeps?.born })
    for (const i of rest) if (i.outside && isExternal(sortWith.realRoot, i.path)) i.external = true
  }

  // Is this project (or place) still in Evani.App? A check takes minutes; a project can be taken out meanwhile.
  const stillHere = (id: string): boolean => d.projects().some((p) => p.id === id)
  // The kept check without the projects taken out of Evani.App since: their rows (and their part of the totals) go, so
  // the cards never count, or offer to read, a project that isn't there (its list can't be read: "That project isn't in
  // Evani.App"). Kept so on disk. Nothing is done while the project list is empty (not read yet).
  const dropGone = (): void => {
    if (!saved) return
    const here = new Set(d.projects().map((p) => p.id))
    if (!here.size) return
    const gone = saved.projects.filter((r) => !here.has(r.projectId))
    if (!gone.length) return
    const bytes = gone.reduce((n, r) => n + (r.bytes || 0), 0)
    const files = gone.reduce((n, r) => n + (r.files || 0), 0)
    saved = { ...saved, bytes: Math.max(0, saved.bytes - bytes), files: Math.max(0, saved.files - files), projects: saved.projects.filter((r) => here.has(r.projectId)) }
    d.log?.(`disk clean-up: all projects: ${gone.map((r) => r.projectId).join(', ')} no longer in Evani.App, so left out of the kept check`)
    save()
  }
  const status = (): DiskAllStatus => {
    dropGone()
    return { now: d.now(), settings: d.settings(), scan: saved, running: !!job, progress: job ? progress : null, ...(job && fresh.length ? { fresh } : {}), ...(stopped ? { stopped } : {}), ...(error ? { error } : {}), ...(interrupted ? { interrupted } : {}) }
  }
  // The window is sent the saved check only when it is not the one it was last sent (a progress update leaves it out:
  // it can be over a megabyte, masked for secrets and copied on every send, four times a second; shared/diskAll.ts
  // mergeAllStatus). Anyone asking with status() always gets it whole.
  let sentScan: DiskAllScan | null | undefined
  // A held-back update is sent at the end of its quarter second (while the check runs), so the last project sorted
  // before a long pause still shows; at most one message per quarter second either way.
  let trailing: ReturnType<typeof setTimeout> | null = null
  const tell = (force = false) => {
    const t = Date.now()
    if (!force && t - lastSent < PROGRESS_EVERY_MS) {
      if (!trailing) {
        trailing = setTimeout(
          () => {
            trailing = null
            if (job) tell(true)
          },
          PROGRESS_EVERY_MS - (t - lastSent)
        )
        trailing.unref?.()
      }
      return
    }
    if (trailing) {
      clearTimeout(trailing)
      trailing = null
    }
    lastSent = t
    // Only the rows sorted since the last update go along (the window adds them to the ones it has).
    const { fresh: _all, ...s } = status()
    const add = job ? fresh.slice(freshSent) : []
    freshSent = fresh.length
    const extra = add.length ? { freshAdd: add } : {}
    if (sentScan !== undefined && s.scan === sentScan) {
      const { scan: _same, ...rest } = s
      d.changed?.({ ...rest, scan: null, scanKept: true, ...extra })
      return
    }
    sentScan = s.scan
    d.changed?.({ ...s, ...extra })
  }
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(d.file), { recursive: true })
      const tmp = `${d.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ scan: saved, ...(cleanAt ? { lastCleanAt: cleanAt } : {}), ...(marker ? { running: marker } : {}) }))
      fs.renameSync(tmp, d.file)
    } catch (e) {
      d.log?.(`disk clean-up: couldn't keep the all-projects check (${(e as Error).message})`)
    }
  }

  // The walk and the per-project figures, for every project (the overview's check) or just one
  // (`only`: a project's own Check now). Either way each project's preview gets its footprint and
  // is handed to its own record, so its tab and the overview show the same figures.
  // `each`: the owner's press of "Check all and remove what can go" (diskClean.ts checkAllWith): each project's removal
  // runs right after that project is sorted and handed over, while its list is minutes old at most. Before 7 Dec 2026 it
  // ran only once every project was sorted, one project after another, so on the owner's PC (a 22-minute check, then
  // removals of up to 44 minutes a project) every later project's list was past the 30-minute freshness rule
  // (diskCleanCore.ts PREVIEW_FRESH_MS) and only listed. Its row is the project as it stands after the removal (settle).
  async function measureProjects(token: { cancelled: boolean; run: SizeRun | null; over?: boolean }, only?: string, each?: EachProject) {
    const started = Date.now()
    let removeMs = 0 // time spent removing (`each`): not part of how long the check took
    const show = !only // only the overview's own check shows progress in the overview
    // A project's own check tells its own tab how it goes (throttled; nothing once the check is over).
    let streamedAt = 0
    let streamed: Omit<DiskLiveProgress, 'projectId' | 'ms'> = { phase: 'finding', files: 0, bytes: 0, project: 0, nextTo: 0, nextToCount: 0, elsewhere: 0, elsewhereCount: 0 }
    const stream = (p: Partial<Omit<DiskLiveProgress, 'projectId' | 'ms'>>, force = false) => {
      if (!only || !d.progress || token.over) return
      streamed = { ...streamed, ...p }
      const t = Date.now()
      if (!force && t - streamedAt < (d.progressEveryMs ?? PROGRESS_EVERY_MS)) return
      streamedAt = t
      d.progress(only, { projectId: only, ms: t - started, ...streamed })
    }
    // How long each step took, added up over the projects (written to the log at the end: where a check's time goes).
    const took = new Map<string, number>()
    const lap = async <T>(step: string, f: () => Promise<T> | T): Promise<T> => {
      const t0 = Date.now()
      try {
        return await f()
      } finally {
        took.set(step, (took.get(step) ?? 0) + Date.now() - t0)
      }
    }
    const settings = d.settings()
    const listed = await lap('running programs', () => (d.scanDeps?.running ?? listRunning)().catch(() => null))
    // (workBase: so the work folder is checked as the place it is, not as a project folder.)
    const deps: ScanOptions = { ...d.scanDeps, now: d.scanDeps?.now ?? d.now, running: async () => listed, ...(d.workBase ? { workBase: d.workBase } : {}), ...(d.env ? { env: d.env } : {}) }
    const projects = d.projects()
    if (only && !projects.some((p) => p.id === only)) return null
    stream({ phase: 'finding' }, true)
    if (show) {
      fresh = []
      freshSent = 0
      progress = { phase: 'finding', ms: 0, startedAt: started, done: 0, of: projects.length, files: 0, bytes: 0, rows: [] }
      tell(true)
    }
    // The drives the registered folders are on, each once, and folders registered twice (another spelling, an
    // aliased drive letter, a link): the second is the same folder, checked and counted with the first.
    const drives = volumesOf([...projects.map((p) => p.path), ...(d.workBase ? [d.workBase] : []), ...(d.dataDir ? [d.dataDir] : [])], d.volumeDeps)
    const sameAs = new Map<string, string>() // project id -> the name of the project that is the very same folder
    projects.forEach((p, i) => {
      const first = drives.folders[i]?.sameAs
      const other = first !== undefined ? projects.find((q) => q.path === first) : undefined
      if (other && other.id !== p.id && !isPlaceId(p.id)) sameAs.set(p.id, other.name)
    })
    const otherTrees: string[] = [] // the working copies of projects this check doesn't look at (`only`)

    // 1. Each project's candidates, worktrees and side folders (with `only`, just that project's;
    // the others' folders are still looked up, so a side folder goes to the project it belongs to).
    // A few projects are looked at together (each asks git a handful of questions, one after another): 50 s one by one on
    // the owner's PC (8 Dec 2026). The results keep the projects' own order.
    const slots: (Prepared | null)[] = projects.map(() => null)
    const reals: string[] = projects.map(() => '')
    const theirTrees: string[][] = projects.map(() => [])
    const lookAt = async (i: number): Promise<void> => {
      const p = projects[i]
      if (sameAs.has(p.id)) {
        if (!only || p.id === only) slots[i] = { id: p.id, name: p.name, path: p.path, prep: null, worktrees: [], sides: [], places: [], versions: [], sameAs: sameAs.get(p.id) }
        if (show && progress) progress = { ...progress, done: (progress.done ?? 0) + 1 }
        return
      }
      if (only && p.id !== only) {
        const real = await fs.promises.realpath(p.path).catch(() => '')
        reals[i] = real
        // (Its working copies are folders that may be cleaned too, and their records say what is in the work folder.)
        if (real && !isPlaceId(p.id) && only === WORK_PLACE_ID) theirTrees[i] = await (d.worktrees ?? gitWorktrees)(real).catch(() => [])
        return
      }
      let prep: PreparedScan | null = null
      try {
        const r = await lap('find candidates', () => prepareProject(p.id, p.path, { ...deps, jobState: d.jobState ? (job, topic) => d.jobState!(p.id, job, topic) : undefined, jobUses: d.jobUses ? (abs) => d.jobUses!(p.id, abs) : undefined, jobAround: d.jobAround ? (at, abs, until) => d.jobAround!(p.id, at, abs, until) : undefined, jobsOf: d.jobsOf ? (abs) => d.jobsOf!(p.id, abs) : undefined }))
        if ('found' in r) prep = r
      } catch (e) {
        d.log?.(`disk clean-up: ${p.id}: ${(e as Error).message}`)
      }
      if (prep) reals[i] = prep.realRoot
      // A working copy an interrupted clean-up left aside is put back, or made visible again, before git's list is
      // read (diskCopiesCore.ts recoverAsides; it deletes nothing).
      if (prep && !isPlaceId(p.id)) await lap('copies left aside', () => recoverAsides(prep!.realRoot, d.copiesGit, d.log, d.env ?? process.env).catch(() => []))
      const worktrees = prep && !isPlaceId(p.id) ? await lap('worktree lists', () => (d.worktrees ?? gitWorktrees)(prep!.realRoot).catch(() => [])) : []
      slots[i] = { id: p.id, name: p.name, path: p.path, prep, worktrees, sides: [], places: [], versions: [] }
      if (show && progress) {
        progress = { ...progress, ms: Date.now() - started, done: (progress.done ?? 0) + 1 }
        tell()
      }
    }
    let nextProject = 0
    await Promise.all(
      Array.from({ length: Math.min(PREPARE_AT_ONCE, projects.length) }, async () => {
        for (;;) {
          const i = nextProject++
          if (i >= projects.length || token.cancelled) return
          await lookAt(i)
        }
      })
    )
    if (token.cancelled) return null
    const prepared: Prepared[] = slots.filter((x): x is Prepared => !!x)
    const realRoots = new Map<string, string>() // project id -> its real folder (every project)
    projects.forEach((p, i) => {
      if (reals[i]) realRoots.set(p.id, reals[i])
    })
    for (const t of theirTrees) otherTrees.push(...t)
    const live = prepared.filter((p) => p.prep)
    // The folders that may be cleaned, and whose records say what is in the work folder: every project's folder and
    // the working copies git lists for it, Evani.App's work folder and the data folder.
    const trees = [...live.flatMap((p) => p.worktrees), ...otherTrees]
    const projectRoots = [...realRoots].filter(([id]) => !isPlaceId(id)).map(([, real]) => real)
    const allowed = allowedRoots({ projects: [...realRoots.values()], worktrees: trees, workBase: d.workBase, dataDir: d.dataDir })
    for (const p of live) {
      p.prep!.allowed = allowed
      if (p.prep!.place === 'work') p.prep!.owners = workOwnersOf([...projectRoots, ...trees], d.env)
    }
    // The file registers of every project and working copy (.evani/registry/files.json): each artifact's job and expiry,
    // read once for this check (diskLedgerCore.ts; read only). The two verdicts read them (shared/diskDecide.ts).
    const ledger: Ledger | null = await lap('file registers', () => readLedger([...projectRoots, ...trees], { env: d.env, log: d.log })).catch((e) => {
      d.log?.(`disk clean-up: the file registers couldn't be read (${(e as Error).message}): decided without them`)
      return null
    })
    const projectKeys = new Map([...realRoots].map(([id, real]) => [sizeKey(real), id]))
    // Folders next to the projects: a project's side folder by its name, else "other" (only in a
    // folder that holds two or more projects, a projects folder; never a whole Documents folder).
    const byParent = new Map<string, { id: string; real: string }[]>()
    for (const [id, real] of realRoots) {
      if (isPlaceId(id)) continue // a place of Evani.App's own has no side folders
      const parent = path.dirname(real)
      byParent.set(parent, [...(byParent.get(parent) ?? []), { id, real }])
    }
    const other: string[] = []
    for (const [parent, here] of byParent) {
      if (!live.some((p) => path.dirname(p.prep!.realRoot) === parent)) continue
      let entries: fs.Dirent[] = []
      try {
        entries = await fs.promises.readdir(parent, { withFileTypes: true })
      } catch {
        continue
      }
      const folders = here.map((p) => ({ id: p.id, folder: path.basename(p.real) }))
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue
        const abs = path.join(parent, e.name)
        const k = sizeKey(abs)
        if (projectKeys.has(k) || [...projectKeys.keys()].some((pk) => under(k, pk))) continue // a project, or holds one
        const owner = sideOwner(e.name, folders)
        if (owner) live.find((p) => p.id === owner)?.sides.push(abs)
        else if (!only && here.length >= 2) other.push(abs)
      }
    }

    // 1b. The places each project's jobs write to on any drive (its links, build settings and job
    // history: diskPlacesCore.ts), and its older versions there, in its copies and in its folder.
    // Never a folder that holds a project or sits inside a project or one of its copies.
    const rootKeys = [...realRoots.values()].map(sizeKey)
    const copyKeys = live.flatMap((p) => [...p.sides, ...p.worktrees]).map(sizeKey)
    const blocked = (key: string): boolean => rootKeys.some((k) => k === key || under(key, k) || under(k, key)) || copyKeys.some((k) => k === key || under(k, key))
    const end = Date.now() + (d.placesBudgetMs ?? (places.isNew() ? PLACES_FIRST_BUDGET_MS : PLACES_BUDGET_MS))
    // The engines installed with Evani.App have their own rules.
    const learning = live.filter((p) => !isPlaceId(p.id)).map((p) => ({ p, folders: [p.prep!.realRoot, ...p.sides, ...p.worktrees] }))
    for (const { p, folders } of learning) {
      if (token.cancelled) return null
      for (const n of await lap('places', () => namedPlaces(folders, blocked, rootOf))) places.claim(p.id, n.root, n.how)
    }
    // Job histories, newest first: each project an equal share of the time (so the first ones in the
    // list can't use it all), then what's left to those not read to the end. Later checks go on
    // where this one stopped.
    const unfinished: typeof learning = []
    for (let i = 0; i < learning.length; i++) {
      if (token.cancelled) return null
      const { p, folders } = learning[i]
      if (!(await lap('job histories', () => places.learn(p.id, folders, blocked, fairDeadline(end, Date.now(), learning.length - i))))) unfinished.push(learning[i])
    }
    for (let i = 0; i < unfinished.length && Date.now() < end; i++) {
      if (token.cancelled) return null
      const { p, folders } = unfinished[i]
      await places.learn(p.id, folders, blocked, fairDeadline(end, Date.now(), unfinished.length - i))
    }
    places.save()
    for (const p of live) {
      if (token.cancelled) return null
      if (isPlaceId(p.id)) continue
      for (const pl of places.placesOf(p.id, blocked)) {
        try {
          const st = await fs.promises.lstat(pl.path)
          if (st.isDirectory() && !st.isSymbolicLink()) p.places.push(pl)
        } catch {
          // Gone: kept in the record, not shown.
        }
      }
      const rootKey = sizeKey(p.prep!.realRoot)
      const copies = [...p.sides, ...p.worktrees.filter((w) => !under(rootKey, sizeKey(w)))]
      const found = await lap('find versions', () => findVersions({ projectId: p.id, realRoot: p.prep!.realRoot, copies, places: p.places.map((x) => x.path), git: p.prep!.git }))
      const seen = new Set<string>()
      p.versions = found.filter((v) => !seen.has(sizeKey(v.abs)) && !!seen.add(sizeKey(v.abs)))
      // 1c. What was made for it outside its folder ("External Project Files"): what its record names there, the top
      // of each own-named place its jobs wrote in, and (only listed) its side folders and its other places.
      try {
        p.homes = homesOf(p.prep!.realRoot, p.prep!.made, p.places.map((x) => x.path), allowed, projectRoots)
        p.ext = await lap('find outside', () => findExternal({ realRoot: p.prep!.realRoot, made: p.prep!.made, places: p.places, sides: p.sides, homes: p.homes!, taken: p.versions.map((v) => v.abs), env: d.env, born: d.scanDeps?.born }, d.extDeps ?? {}))
      } catch (e) {
        d.log?.(`disk clean-up: ${p.id}: what it made outside its folder couldn't be listed (${(e as Error).message})`)
      }
    }

    // 2. One walk: every project folder, side folder, outside worktree and other folder.
    const owners = new Map<string, string>() // folder key -> project id ('' for other)
    // What each folder is to its project, for the live figures of a project's own check (shared/diskLive.ts): the
    // project's folder, a copy next to it, or one of the other places its jobs use.
    const kinds = new Map<string, 'project' | 'nextTo' | 'elsewhere'>()
    const kindOf = (key: string, kind: 'project' | 'nextTo' | 'elsewhere') => {
      if (!kinds.has(key)) kinds.set(key, kind)
    }
    const want: string[] = []
    for (const p of live) {
      // The work folder is not walked whole (most of it is the projects' working copies, walked with their
      // projects): only what it lists itself.
      if (p.prep!.place === 'work') {
        for (const c of candidateDirs(p.prep!)) {
          want.push(c)
          owners.set(sizeKey(c), p.id)
          kindOf(sizeKey(c), 'project')
        }
        continue
      }
      want.push(p.prep!.realRoot)
      owners.set(sizeKey(p.prep!.realRoot), p.id)
      kindOf(sizeKey(p.prep!.realRoot), 'project')
      for (const s of p.sides) {
        want.push(s)
        owners.set(sizeKey(s), p.id)
        kindOf(sizeKey(s), 'nextTo')
      }
      for (const w of p.worktrees) {
        want.push(w)
        if (!owners.has(sizeKey(w))) owners.set(sizeKey(w), p.id)
        kindOf(sizeKey(w), 'nextTo')
      }
      for (const pl of p.places) {
        want.push(pl.path)
        if (!owners.has(sizeKey(pl.path))) owners.set(sizeKey(pl.path), p.id)
        kindOf(sizeKey(pl.path), 'elsewhere')
      }
      // What its record names elsewhere and Evani.App may sort: walked too (never anything that is only listed).
      for (const c of p.ext ?? []) {
        if (c.refusal || c.kind !== 'dir') continue
        want.push(c.abs)
        if (!owners.has(sizeKey(c.abs))) owners.set(sizeKey(c.abs), p.id)
        kindOf(sizeKey(c.abs), 'elsewhere')
      }
    }
    for (const o of other) {
      want.push(o)
      owners.set(sizeKey(o), '')
    }
    const roots = outermost(want)
    const rootOwner = roots.map((r) => owners.get(sizeKey(r)) ?? '')
    const rootKind = roots.map((r) => kinds.get(sizeKey(r)) ?? 'project')
    const marks = [...want, ...live.flatMap((p) => [...candidateDirs(p.prep!), ...p.versions.filter((v) => v.isDir).map((v) => v.abs), ...(p.ext ?? []).filter((c) => !c.refusal && c.kind === 'dir').map((c) => c.abs)])]
    if (show) {
      progress = { phase: 'scanning', ms: Date.now() - started, startedAt: started, files: 0, bytes: 0, rows: [] }
      tell(true)
    }
    if (token.cancelled) return null
    const names = new Map(projects.map((p) => [p.id, p.name]))
    stream({ phase: 'scanning' }, true)
    const onProgress: OnProgress = (sp) => {
      if (only) {
        // The walk so far: each folder's size so far, added up by what it is to the project (the kinds come after the walk).
        const sum = { project: 0, nextTo: 0, nextToCount: 0, elsewhere: 0, elsewhereCount: 0 }
        sp.roots.forEach((r, i) => {
          const kind = rootKind[i] ?? 'project'
          sum[kind] += r[1]
          if (kind === 'nextTo') sum.nextToCount++
          else if (kind === 'elsewhere') sum.elsewhereCount++
        })
        stream({ phase: 'scanning', files: sp.files, bytes: sp.alloc, ...sum })
      }
      if (!show) return
      const rows = new Map<string, number>()
      sp.roots.forEach((r, i) => {
        const id = rootOwner[i]
        if (id) rows.set(id, (rows.get(id) ?? 0) + r[1])
      })
      progress = { phase: 'scanning', ms: Date.now() - started, startedAt: started, files: sp.files, bytes: sp.alloc, rows: [...rows].map(([projectId, bytes]) => ({ projectId, name: names.get(projectId) ?? projectId, bytes })).sort((a, b) => b.bytes - a.bytes) }
      tell()
    }
    const run = (d.runSizes ?? ((j, cb) => runSizes(j, cb, { log: d.log })))({ roots, marks, depth: 1, repoDepth: 3, priority: 'low' }, onProgress)
    token.run = run
    const r = await lap('walk', () => run.result)
    if (token.cancelled || r.cancelled) return null
    const sizes = sizeMap(r)

    // 3. Each project's preview from those sizes, with its footprint; the rows.
    stream({ phase: 'checking' }, true)
    if (show) {
      // From here every card counts up from this check's own sorted figures, project by project (they start at zero).
      progress = { ...(progress ?? { files: 0, bytes: 0, rows: [] }), phase: 'checking', ms: Date.now() - started, startedAt: started, done: 0, of: prepared.length, sorted: emptySorted() }
      tell(true)
    }
    // One more project sorted: its figures join the subtotals and its row's size becomes its whole footprint.
    const sortedOne = (row: DiskProjectRow) => {
      if (!show || !progress) return
      const rest = progress.rows.filter((x) => x.projectId !== row.projectId)
      const rowsNow = row.missing || row.sameAs ? rest : [...rest, { projectId: row.projectId, name: row.name, bytes: row.bytes }].sort((a, b) => b.bytes - a.bytes)
      progress = { ...progress, ms: Date.now() - started, done: (progress.done ?? 0) + 1, rows: rowsNow, sorted: addSorted(progress.sorted ?? emptySorted(), row) }
      // Its new row replaces the remembered one in the window at once (shared/diskAll.ts liveRows).
      fresh = [...fresh.filter((x) => x.projectId !== row.projectId), row]
      tell()
    }
    const rows: DiskProjectRow[] = []
    const scans = new Map<string, DiskScan>()
    const reported = [...sizes.values()]
    const nowAt = deps.now ? deps.now() : d.now()
    const outsideDeadline = Date.now() + OUTSIDE_SIZE_MS
    let tempListed = false
    // The projects this check left out, each with why (shown in the tab and in what the owner's check removed).
    const skipped: DiskAllSkipped[] = []
    for (const p of prepared) {
      // A project taken out of Evani.App while the check ran (it takes minutes, sometimes over twenty): it is left out
      // of this check, and the others still finish. Before 7 Dec 2026 its handing-over (adopt) threw "That project
      // isn't in Evani.App." and the whole check stopped part-way, leaving the cards on the check before it.
      if (!stillHere(p.id)) {
        d.log?.(`disk clean-up: ${p.id}: no longer in Evani.App, so this check leaves it out`)
        skipped.push({ projectId: p.id, name: p.name, why: GONE_WHY })
        continue
      }
      if (!p.prep) {
        rows.push({ projectId: p.id, name: p.name, path: p.path, bytes: 0, files: 0, folderBytes: 0, ...totals([]), inUse: 0, parts: [], ...(p.sameAs ? { sameAs: p.sameAs } : { missing: true }) })
        sortedOne(rows[rows.length - 1])
        continue
      }
      // One project failing to sort (a folder that can't be read, a git that hangs) no longer stops the whole check: it
      // is left out of this check, named with why (scan.skipped), and keeps its row from the check before, if any.
      try {
        const scan = await lap('sort found items', () => finishProject(p.prep!, settings, sizes))
        // A project's own check: each kind's card fills in as soon as that kind is sorted (the rest still say "Counting…"),
        // never all at the end (the owner's brief of 27 Nov 2026). Its result still replaces these.
        // A kind is "ready" only when nothing later in this check can change its figures, so a card never shows a number
        // and then a different one: an item inside one of its working copies may still go with that copy (swallowedBy,
        // below), so its kind waits for the copies; the outside and temp-folder rows are their own kind ('external'), which
        // only the result fills in. Its "can be freed" figures use this check's own clock (the firm verdicts are given again
        // with `nowAt` at the end), on copies of the items, so nothing the check decides is touched. One message per kind
        // that became ready (none when nothing new is): the list of kinds is small, but a project can have thousands of
        // items, and the tab redraws on each message.
        const copyKeys = !isPlaceId(p.id) ? p.worktrees.map(sizeKey) : []
        const mayGoWithCopy = (i: DiskItem): boolean => copyKeys.length > 0 && copyKeys.some((k) => under(k, sizeKey(i.path)))
        const readySoFar = new Set<RetentionClass>()
        const sortedSoFar = (kinds: RetentionClass[], copiesDone: boolean) => {
          const held = copiesDone ? new Set<RetentionClass>() : new Set(scan.items.filter(mayGoWithCopy).map((i) => i.cls))
          const fresh = kinds.filter((k) => !readySoFar.has(k) && !held.has(k))
          if (!fresh.length) return
          for (const k of fresh) readySoFar.add(k)
          const firmed = scan.items.filter((i) => readySoFar.has(i.cls)).map((i) => {
            const c = { ...i }
            firmOne(c, { now: nowAt, settings })
            return c
          })
          const t = totals(firmed)
          stream({ phase: 'checking', classes: t.classes, ready: RETENTION_CLASSES.map((c) => c.id).filter((k) => readySoFar.has(k)) }, true)
        }
        sortedSoFar(['shot', 'tmp', 'cache', 'build', 'keep'], false)
        const jobState = d.jobState ? (job: string, topic?: boolean) => d.jobState!(p.id, job, topic) : undefined
        const jobUses = d.jobUses ? (abs: string) => d.jobUses!(p.id, abs) : undefined
        const jobAround = d.jobAround ? (at: number, abs: string, until?: number) => d.jobAround!(p.id, at, abs, until) : undefined
        const jobsOf = d.jobsOf ? (abs: string) => d.jobsOf!(p.id, abs) : undefined
        const sortWith = { realRoot: p.prep.realRoot, made: p.prep.made, now: nowAt, allowed, jobState, jobUses, jobAround, jobsOf, env: d.env }
        // Its older versions (Archived Versions), with the rest of its clean-up items.
        if (p.versions.length) {
          const vers = decideVersions(p.versions, { now: nowAt, running: listed, sizes })
          // Never counted twice: when a version is, holds or sits in another clean-up item, its whole
          // lineage stays with that kind's own rules (an installer series is an old build already).
          const taken = scan.items.map((i) => sizeKey(i.path))
          const overlaps = new Set(
            vers.items
              .filter((i) => {
                const k = sizeKey(i.path)
                return taken.some((t) => t === k || under(t, k) || under(k, t))
              })
              .map((i) => i.lineage)
          )
          const extra = vers.items.filter((i) => !overlaps.has(i.lineage))
          for (const l of overlaps) if (l) delete vers.lineages[l]
          // What each one is and whether it may be cleaned: a version in one of Evani.App's own places outside its
          // folders waits for a tick unless the record proves a step made it; one in a plain side copy, or in a place
          // that is not Evani.App's own, is only listed.
          await lap('sort versions', () => sortVersions(extra, sortWith, p.homes, p.prep!.made))
          // (Evani.commons' Cargo build folders in its `.evani/worktrees`: SAFE-44's Cargo rule for their job holds.)
          cargoCacheRule(extra, { realRoot: p.prep!.realRoot, now: nowAt, running: listed, jobUses })
          projectBuildRule(extra, { now: nowAt, running: listed, open: d.projectOpen ? d.projectOpen(p.id) : null })
          scan.items = [...scan.items, ...extra]
          scan.lineages = vers.lineages
        }
        sortedSoFar(['archive'], false)
        // Its working copies (git's own list), each an item of its own kind: one that can go takes the build caches
        // listed inside it along; one that stays leaves them their own lines.
        if (!isPlaceId(p.id) && p.worktrees.length) {
          const found = await lap('working copies', () => listCopies(p.prep!.realRoot, d.copiesGit).catch(() => ({ main: null, copies: [] })))
          const listed2 = new Set(p.worktrees.map(sizeKey))
          found.copies = found.copies.filter((c) => listed2.has(sizeKey(c.path)))
          let ownCopies: string | null = null
          try {
            ownCopies = path.join(devWorkRoot(p.prep.realRoot, d.env ?? process.env), 'copies')
          } catch {
            // No work folder for it.
          }
          const copies = await lap('working copies', () => decideCopies(p.id, p.prep!.realRoot, found, { git: d.copiesGit, now: nowAt, running: listed, sizes, made: p.prep!.made, env: d.env, allowed, jobState, jobUses, jobAround, ownCopies, budgetMs: d.copiesBudgetMs ?? STATUS_BUDGET_BACKGROUND_MS, ...(d.copyLooks ? { looks: d.copyLooks } : {}) }, scan.items))
          const gone = swallowedBy(copies, scan.items)
          // (A working copy outside the project folder and Evani.App's own folders shows under External Project Files;
          // its rule is its own, wherever it is.)
          for (const c of copies) if (isExternal(p.prep.realRoot, c.path)) c.external = true
          scan.items = [...scan.items.filter((i) => !gone.has(i)), ...copies]
        }
        sortedSoFar(['shot', 'tmp', 'cache', 'build', 'keep', 'archive', 'copy'], true)
        // What was made for it outside its folder, sorted by the same rules (diskExternalCore.ts).
        let extItems: DiskItem[] = []
        if (!isPlaceId(p.id) && p.homes && p.ext?.length) {
          try {
            extItems = await lap('sort outside', () => decideExternal({ realRoot: p.prep!.realRoot, cands: p.ext!, made: p.prep!.made, homes: p.homes!, settings, now: nowAt, running: listed, sizes, sizeDeadline: outsideDeadline, jobState, jobUses, jobAround, jobsOf, env: d.env }, d.extDeps ?? {}))
            // A place or side folder that is only listed: what has a row of its own inside it (an older version, a
            // working copy) is not counted in its size a second time.
            for (const w of extItems) {
              if (!w.listOnly || w.kind !== 'dir') continue
              const wk = sizeKey(w.path)
              for (const i of scan.items) {
                if (!under(wk, sizeKey(i.path))) continue
                w.bytes = Math.max(0, w.bytes - i.bytes)
                w.files = Math.max(0, w.files - i.files)
              }
            }
            scan.items = [...scan.items, ...extItems]
          } catch (e) {
            d.log?.(`disk clean-up: ${p.id}: what it made outside its folder couldn't be sorted (${(e as Error).message})`)
          }
        }
        // The system temp folder's own-named leftovers: two rows of the work folder's own list.
        let tempItems: DiskItem[] = []
        if (p.id === WORK_PLACE_ID && d.tempDir) {
          try {
            const homes = homesOf(p.prep.realRoot, null, [], allowed, projectRoots)
            const skip = prepared.flatMap((q) => (q.ext ?? []).map((c) => c.abs))
            tempItems = await tempRows(d.tempDir, { now: nowAt, running: listed, homes, skip, born: d.scanDeps?.born }, d.extDeps ?? {})
            scan.items = [...scan.items, ...tempItems]
            tempListed = true
          } catch (e) {
            d.log?.(`disk clean-up: the temp folder's leftovers couldn't be listed (${(e as Error).message})`)
          }
        }
        // Each one's firm verdict, now that every kind is in the list (older versions, working copies, what was made
        // outside, the temp folder's rows): Safe to delete, Keep with its end, or Not Evani's, left alone.
        firmUp(scan.items, { now: nowAt, settings })
        // The deliverable-only retention policy reads the list as the older rules left it (docs/disk-clean-up-retention.md):
        // an older version, anything rebuildable and a saved working copy become the owner's tick boxes; the newest versions
        // and what can't be made again are kept, with why and until when. It never makes anything go by itself.
        if (d.policy) {
          try {
            // (What the working copies' look remembers is used again; which branches hold a copy's commit is remembered
            // while the project's refs stay as they are.)
            const gitDir = path.join(p.prep.realRoot, '.git')
            const memo = d.copyLooks && scan.items.some((i) => i.cls === 'copy') ? { looks: d.copyLooks, refsMark: fs.statSync(gitDir, { throwIfNoEntry: false })?.isDirectory() ? refsMark(gitDir) : '' } : {}
            await lap('retention policy', () => applyRetentionPolicy(scan.items, { root: p.prep!.realRoot, now: nowAt, ...memo, ...(d.copiesGit ? { git: d.copiesGit } : {}), ...(d.policy ?? {}) }))
          } catch (e) {
            d.log?.(`disk clean-up: ${p.id}: the retention policy couldn't be applied (${(e as Error).message})`)
          }
        }
        // One rulebook for the check and the press (8 Dec 2026): after every rule and the policy, what the press's own
        // look right before it deletes would keep is not Safe to delete: Keep when a known job needs it, Needs your OK when
        // nothing says whose it is (diskFirmCore.ts pressGate). "Safe to delete" and "Can be freed" are what one press removes.
        pressGate(scan.items, { jobState, jobUses, jobAround, now: nowAt }, { now: nowAt, settings })
        // The two verdicts (SAFE-52): every item ends Keep or Remove with a reason, by the rules, the file registers and
        // the owner's own Keep; nothing is left waiting for his OK (shared/diskDecide.ts). What is decided Remove is Safe to
        // delete, so the press removes exactly that; one decided by its age or its job's record where nothing proved which
        // job made it (`aged`) is asked again below (agedGate, 'waited') and once more right before removal
        // (diskCleanCore.ts heldNow, 'waited'): a job unfinished or on hold that was working when it was made keeps it.
        decideAll(scan.items, {
          now: nowAt,
          ttlDays: DECIDE_TTL_DAYS,
          ...(ledger ? { ledger: (abs: string) => ledger.facts(abs) } : {}),
          kept: new Set(d.kept?.(p.id) ?? []),
          ...(jobState
            ? {
                jobOpen: (job: string) => {
                  const s = jobState(job)
                  return s === 'open' || s === 'held'
                }
              }
            : {})
        })
        // (One rulebook, SAFE-51: an `aged` Remove is asked now what the press asks right before it goes, 'waited': a job
        // that is unfinished or on hold and was working when it was made keeps it, SAFE-26. So the Remove list is what one
        // press removes. Review of 10 Dec 2026, finding 1.)
        agedGate(scan.items, { jobState, jobUses, jobAround, now: nowAt }, (i) => jobsRefusal(i, { jobState, jobUses, jobAround, now: nowAt }, 'waited'))
        const proposed = scan.items.filter(i => i.decision?.verdict === 'delete')
        const referenced = await projectReferences(p.id, scan.root, proposed)
        for (const i of proposed) {
          if (token.cancelled) return null
          if (referenced.has(i.id)) { keptAtDelete(i, LINKED_REASON); continue }
          if (i.rebuild === 'cargo' || (i.category === 'build-cache' && !i.tickOnly)) {
            const proof = await cargoInventory(i.path, () => token.cancelled, scan.root)
            if (!proof || proof.newest > i.newest + 2_000) keptAtDelete(i, 'Some contents could not be verified as replaceable build output')
          }
        }
        scan.items.sort((a, b) => Number(reclaimable(b)) - Number(reclaimable(a)) || b.bytes - a.bytes)
        Object.assign(scan, totals(scan.items))
        scan.groups = groupsOf(scan.items)
        const rootKey = sizeKey(p.prep.realRoot)
        // (The work folder is not walked whole: its size here is what it lists in it.)
        const inWork = scan.items.filter((i) => !i.outside)
        const folder = p.prep.place === 'work' ? { alloc: inWork.reduce((n, i) => n + i.bytes, 0), files: inWork.reduce((n, i) => n + i.files, 0) } : sizes.get(rootKey)
        const parts: DiskPart[] = []
        const shown = new Set<string>()
        const part = (abs: string, kind: DiskPart['kind'], dir: DirSize | undefined, how?: string, listed?: boolean) => {
          const k = sizeKey(abs)
          if (shown.has(k) || !dir) return
          shown.add(k)
          const inside = under(rootKey, k)
          const drive = driveOf(abs)
          // Outside the folder: its name; the drive shows beside its size and the whole path in the tooltip.
          const label = inside ? path.relative(p.prep!.realRoot, abs).replace(/\\/g, '/') : path.basename(abs)
          parts.push({ label, path: abs, kind, bytes: dir.alloc, files: dir.files, inside, ...(drive ? { drive } : {}), ...(how ? { how } : {}), ...(listed ? { listed: true } : {}) })
        }
        for (const w of p.worktrees) part(w, 'worktree', sizes.get(sizeKey(w)))
        for (const s of p.sides) part(s, 'side', sizes.get(sizeKey(s)))
        for (const pl of p.places) part(pl.path, 'place', sizes.get(sizeKey(pl.path)), pl.how)
        // What its record names somewhere that is none of those, and the temp folder's leftovers: places it uses too,
        // so the boxes still add up to the total. Such a place's size is only what is listed at it (`listed`): it never
        // stands for the folders under it, and one inside it (a working copy, another place) keeps its own line. A drive's
        // top is never one (it is never sized: a note naming "C:\" once hid every copy next to the project).
        const partKeys = (): string[] => parts.filter((x) => !x.inside && !x.listed).map((x) => sizeKey(x.path))
        for (const i of [...extItems, ...tempItems]) {
          const k = sizeKey(i.path)
          if (path.parse(i.path).root === i.path || path.dirname(i.path) === i.path) continue
          if (partKeys().some((pk) => pk === k || under(pk, k))) continue
          const mine = [...extItems, ...tempItems].filter((x) => sizeKey(x.path) === k)
          part(i.path, 'place', { alloc: mine.reduce((n, x) => n + x.bytes, 0), files: mine.reduce((n, x) => n + x.files, 0) } as DirSize, i.source === 'external' && i.id !== i.path ? 'Evani.App’s own leftovers in the system temp folder' : 'on its record', true)
        }
        // Separate git copies inside it (e.g. Gauntlet\work\*), except other projects' folders.
        for (const dir of reported) {
          const k = sizeKey(dir.path)
          if (dir.repo && k !== rootKey && under(rootKey, k) && !projectKeys.has(k)) part(dir.path, 'repo', dir)
        }
        // Its biggest folders, as in TreeSize.
        const top = reported.filter((x) => x.depth === 1 && path.dirname(sizeKey(x.path)) === rootKey).sort((a, b) => b.alloc - a.alloc)
        for (const x of top.slice(0, TOP_FOLDERS)) part(x.path, 'folder', x)
        parts.sort((a, b) => Number(a.kind === 'folder') - Number(b.kind === 'folder') || b.bytes - a.bytes)
        // One breakdown (diskAll.ts footprintOf) for the project's own tab and for this row.
        const footprint = footprintOf(
          folder,
          parts,
          scan.classes,
          scan.items.filter((i) => i.outside).map((i) => ({ path: i.path, bytes: i.bytes }))
        )
        scan.footprint = footprint
        // A project's own check: its kinds are sorted, so its cards can show them (the result below still replaces this).
        stream({ phase: 'checking', classes: scan.classes, reclaimBytes: scan.reclaimBytes, reclaimCount: scan.reclaimCount, footprint, ready: undefined }, true)
        // External Project Files: the same three groups for what was made outside its folder, and what is only listed.
        const external = externalTotals(scan.items)
        if (external) scan.external = external
        try {
          await lap('hand over', () => d.adopt(p.id, scan))
        } catch (e) {
          // (Taken out while it was being sorted: left out, as above. Any other failure still stops the check.)
          if (stillHere(p.id)) throw e
          d.log?.(`disk clean-up: ${p.id}: no longer in Evani.App, so this check leaves it out`)
          skipped.push({ projectId: p.id, name: p.name, why: GONE_WHY })
          continue
        }
        scans.set(p.id, scan)
        rows.push({
          projectId: p.id,
          name: p.name,
          path: p.prep.realRoot,
          folderBytes: footprint.folderBytes,
          bytes: footprint.bytes,
          files: footprint.files,
          footprint,
          classes: scan.classes,
          reclaimBytes: scan.reclaimBytes,
          reclaimCount: scan.reclaimCount,
          inUse: scan.items.filter((i) => i.why === IN_USE_WHY).length,
          scanId: scan.id,
          parts,
          workspaceBuilds: workspaceBuilds(scan.items),
          workspaceCopies: workspaceCopyDecisions(scan.items),
          groups: scan.groups,
          keepGood: keepGoodOf(scan.items),
          deadlines: diskDeadlines(scan.items, nowAt),
          decided: decisionReport(scan.items, nowAt),
          ...(external ? { external } : {}),
          ...(footprint.partial ? { partial: true } : {})
        })
        if (each) {
          // Removed now, while its list is fresh; what went comes off this row (settle finds it in `building`).
          const at = Date.now()
          building = rows
          try {
            await each(p.id, scan.id)
          } catch (e) {
            d.log?.(`disk clean-up: ${p.id}: removing what can go failed (${(e as Error)?.message ?? e})`)
          } finally {
            building = null
            removeMs += Date.now() - at
          }
        }
        sortedOne(rows[rows.length - 1])
      } catch (e) {
        if (token.cancelled) throw e
        const why = (e as Error)?.message || String(e)
        d.log?.(`disk clean-up: ${p.id}: couldn't be sorted (${why}), so this check leaves it out`)
        skipped.push({ projectId: p.id, name: p.name, why: `it couldn’t be checked (${why})` })
        const before = saved?.projects.find((x) => x.projectId === p.id)
        if (before) rows.push(before)
      }
    }
    const steps = [...took].sort((a, b) => b[1] - a[1]).map(([k, ms]) => `${k} ${Math.round(ms / 100) / 10} s`)
    d.log?.(`disk clean-up: ${only ? only : 'all projects'}: checked in ${Math.round((Date.now() - started) / 100) / 10} s (${steps.join(', ')})`)
    // Reading millions of files and removing items can take minutes. Read
    // capacity at the end so a completed check does not show the old free space.
    const volumes = volumesOf(drives.folders.map(f => f.path), d.volumeDeps).volumes.map(v =>
      v.total ? { ...v, reserve: holdReserve(v.total) } : v)
    return { started, r, rows, other, sizes, scans, volumes, tempListed, skipped, removeMs, took }
  }

  async function check(token: { cancelled: boolean; run: SizeRun | null }, each?: EachProject): Promise<DiskAllScan | null> {
    const m = await measureProjects(token, undefined, each)
    if (!m) return null
    const { started, r, rows, other, sizes } = m
    rows.sort((a, b) => Number(!!a.missing) - Number(!!b.missing) || b.bytes - a.bytes)
    // Evani.App's own-named leftovers in the system temp folder: rows of the work folder's own list where there is
    // one; else counted and sized for a moment here, as one line that is only listed.
    const temp = d.tempDir && !m.tempListed ? await tempLeftovers(d.tempDir).catch(() => null) : null
    const otherParts: DiskPart[] = other
      .map((o) => ({ o, dir: sizes.get(sizeKey(o)) }))
      .filter((x) => x.dir)
      .map(({ o, dir }) => ({ label: path.basename(o), path: o, kind: 'folder' as const, bytes: dir!.alloc, files: dir!.files, inside: false }))
      .sort((a, b) => b.bytes - a.bytes)
    return {
      id: randomUUID(),
      at: d.now(),
      ms: Math.max(0, Date.now() - started - m.removeMs),
      engine: r.engine,
      bytes: r.totals.alloc,
      files: r.totals.files,
      links: r.totals.links,
      cloud: r.totals.cloud,
      hardlinks: r.totals.hardlinks,
      projects: rows,
      other: otherParts.length ? { bytes: otherParts.reduce((n, x) => n + x.bytes, 0), files: otherParts.reduce((n, x) => n + x.files, 0), parts: otherParts } : null,
      volumes: m.volumes,
      ...(temp ? { temp } : {}),
      ...(m.skipped.length ? { skipped: m.skipped } : {})
    }
  }

  return {
    status,
    // The small capacity read is independent of the last file inventory.
    // Refresh it after an expiry, including after a low-space purge.
    refreshVolumes(): void {
      if (!saved || job) return
      const { volumes } = volumesOf([...d.projects().map(p => p.path).filter(Boolean),
        ...(d.workBase ? [d.workBase] : []), ...(d.dataDir ? [d.dataDir] : [])], d.volumeDeps)
      saved = { ...saved, volumes: volumes.map(v => v.total ? { ...v, reserve: holdReserve(v.total) } : v) }
      save()
      tell(true)
    },

    // Check every project (deletes nothing by itself). One check at a time: a second call joins the first. `each`: the
    // owner's press of "Check all and remove what can go": called for each project right after it is sorted (see
    // measureProjects); a call that joins a running check gets no removal of its own.
    scan(o: { each?: EachProject } = {}): Promise<DiskAllScan | null> {
      if (job) return job.promise
      const token = { cancelled: false, run: null as SizeRun | null }
      stopped = false
      error = ''
      const started = d.now()
      marker = { at: started, removing: !!o.each }
      save()
      const promise = check(token, o.each)
        .then((scan) => {
          if (scan) {
            // (The last run that removed, the owner's press or the weekly one: kept with the check, for the weekly timer
            // and the tab. A plain check keeps the time it had.)
            if (o.each) cleanAt = d.now()
            const lastCleanAt = o.each ? cleanAt : (saved?.lastCleanAt ?? cleanAt)
            saved = { ...scan, ...(lastCleanAt ? { lastCleanAt } : {}) }
            interrupted = null // (a finished check: the cut-short one is past; until then the screen keeps saying so)
          } else stopped = true
          return scan
        })
        .catch((e) => {
          error = `The check didn’t finish: ${(e as Error).message}`
          d.log?.(`disk clean-up: all projects: ${(e as Error).message}`)
          return null
        })
        .finally(() => {
          // (A run that removed and was stopped or failed counts as a run all the same: the weekly one then waits a week
          // again, not the next 6-hourly tick. Review of 10 Dec 2026.)
          if (o.each && !(cleanAt && cleanAt >= started)) cleanAt = d.now()
          // (However it ended here, it ended: only a check Evani.App closed during keeps its mark.)
          marker = null
          save()
          job = null
          progress = null
          tell(true)
        })
      job = { promise, token }
      tell(true)
      return promise
    },

    // A project's own Check now: the same walk and figures as the overview's check, for that project
    // alone (deletes nothing). Its preview goes to its record (adopt), and its row in the kept
    // overview is replaced, so both views show the same figures. While the overview's own check runs,
    // this waits for it and returns null: that check covers the project. Null also when the project
    // isn't in the list or its folder isn't there.
    async scanProject(projectId: string): Promise<DiskScan | null> {
      if (job) {
        await job.promise
        return null
      }
      const running = ones.get(projectId)
      if (running) return running
      const token = { cancelled: false, run: null as SizeRun | null, over: false }
      const one = measureProjects(token, projectId)
        .then((m) => {
          const row = m?.rows[0]
          const scan = m?.scans.get(projectId) ?? null
          if (!m || !row || !scan) return null
          if (saved) {
            const old = saved.projects.find((x) => x.projectId === projectId)
            const projects = [...saved.projects.filter((x) => x.projectId !== projectId), row].sort((a, b) => Number(!!a.missing) - Number(!!b.missing) || b.bytes - a.bytes)
            saved = { ...saved, bytes: Math.max(0, saved.bytes - (old?.bytes ?? 0) + row.bytes), files: Math.max(0, saved.files - (old?.files ?? 0) + row.files), projects }
            save()
            tell(true)
          }
          return scan
        })
        .finally(() => {
          ones.delete(projectId)
          // However it ended (finished, stopped, failed): the tab's live figures stop, and its result is the one that counts.
          token.over = true
          d.progress?.(projectId, null)
        })
      ones.set(projectId, one)
      return one
    },

    // A light look at one project's older versions (Archived Versions), deleting nothing: its copies
    // next to it, its worktrees, the places its jobs write to (from the record, plus what its jobs
    // wrote since, read for a few seconds) and what git ignores in its folder, with only the versions
    // that may go sized (`reuseSizes`: a size from the last look is kept while the folder's top hasn't
    // changed; for counting only, never for a delete). Null: no such project or folder.
    async versionsLook(projectId: string, o: { reuseSizes?: boolean } = {}): Promise<VersionsLook | null> {
      if (projectId === ENGINE_PLACE_ID) return null
      const projects = d.projects()
      const me = projects.find((p) => p.id === projectId)
      if (!me) return null
      const realRoots = new Map<string, string>()
      for (const p of projects) {
        const real = await fs.promises.realpath(p.path).catch(() => '')
        if (real) realRoots.set(p.id, real)
      }
      const realRoot = realRoots.get(projectId)
      if (!realRoot || !(await fs.promises.stat(realRoot).then((s) => s.isDirectory()).catch(() => false))) return null
      const now = (d.scanDeps?.now ?? d.now)()
      const running = await (d.scanDeps?.running ?? listRunning)().catch(() => null)
      const git = await (d.scanDeps?.git ?? readGitFacts)(realRoot).catch(() => null)
      const worktrees = await (d.worktrees ?? gitWorktrees)(realRoot).catch(() => [])
      // Its copies next to it, by name (as the full check finds them).
      const parent = path.dirname(realRoot)
      const here = [...realRoots].filter(([, real]) => path.dirname(real) === parent).map(([id, real]) => ({ id, folder: path.basename(real) }))
      const projectKeys = [...realRoots.values()].map(sizeKey)
      const sides: string[] = []
      for (const e of await fs.promises.readdir(parent, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue
        const k = sizeKey(path.join(parent, e.name))
        if (projectKeys.some((pk) => pk === k || under(k, pk))) continue
        if (sideOwner(e.name, here) === projectId) sides.push(path.join(parent, e.name))
      }
      const copyKeys = [...sides, ...worktrees].map(sizeKey)
      const blocked = (key: string): boolean => projectKeys.some((k) => k === key || under(key, k) || under(k, key)) || copyKeys.some((k) => k === key || under(k, key))
      const folders = [realRoot, ...sides, ...worktrees]
      for (const n of await namedPlaces(folders, blocked, rootOf)) places.claim(projectId, n.root, n.how)
      await places.learn(projectId, folders, blocked, Date.now() + LOOK_LEARN_MS)
      places.save()
      const mine: string[] = []
      for (const pl of places.placesOf(projectId, blocked)) {
        const st = await fs.promises.lstat(pl.path).catch(() => null)
        if (st?.isDirectory() && !st.isSymbolicLink()) mine.push(pl.path)
      }
      const rootKey = sizeKey(realRoot)
      const copies = [...sides, ...worktrees.filter((w) => !under(rootKey, sizeKey(w)))]
      const seen = new Set<string>()
      const cands = (await findVersions({ projectId, realRoot, copies, places: mine, git })).filter((v) => !seen.has(sizeKey(v.abs)) && !!seen.add(sizeKey(v.abs)))
      if (!cands.length) return { projectId, root: realRoot, at: now, items: [], lineages: {} }
      // Only what is inside the folders Evani.App may clean is ever offered; the rest is listed.
      const allowed = allowedRoots({ projects: [...realRoots.values()], worktrees, workBase: d.workBase, dataDir: d.dataDir })
      const made = readMade(realRoot)
      const sortWith = { realRoot, made, now, allowed, jobState: d.jobState ? (job: string, topic?: boolean) => d.jobState!(projectId, job, topic) : undefined, jobUses: d.jobUses ? (abs: string) => d.jobUses!(projectId, abs) : undefined, jobAround: d.jobAround ? (at: number, abs: string, until?: number) => d.jobAround!(projectId, at, abs, until) : undefined, jobsOf: d.jobsOf ? (abs: string) => d.jobsOf!(projectId, abs) : undefined, env: d.env }
      // (Versions in one of its own places outside go through the outside guard: diskExternalCore.ts.)
      const homes = homesOf(realRoot, made, mine, allowed, [...realRoots.values()])
      // Which may go (by their tops' last change), then the sizes of only those.
      const first = decideVersions(cands, { now, running, sizes: null })
      await sortVersions(first.items, sortWith, homes, made)
      const toSize = first.items.filter((i) => i.expired && i.kind === 'dir' && !i.listOnly).map((i) => i.path)
      const sizes = new Map<string, DirSize>()
      const fresh: string[] = []
      for (const abs of toSize) {
        const c = cands.find((x) => x.abs === abs)!
        const kept = o.reuseSizes ? lookSizes.get(sizeKey(abs)) : undefined
        if (kept && kept.shallow === c.newest) sizes.set(sizeKey(abs), kept.dir)
        else fresh.push(abs)
      }
      if (fresh.length) {
        const run = (d.runSizes ?? ((j, cb) => runSizes(j, cb, { log: d.log })))({ roots: outermost(fresh), marks: fresh, depth: 0, repoDepth: 0 }, () => {})
        const r = await run.result
        if (!r.cancelled) {
          for (const [k, dir] of sizeMap(r)) {
            sizes.set(k, dir)
            const c = cands.find((x) => sizeKey(x.abs) === k)
            if (c && !dir.partial) lookSizes.set(k, { shallow: c.newest, dir })
          }
        }
      }
      const vers = decideVersions(cands, { now, running, sizes })
      await sortVersions(vers.items, sortWith, homes, made)
      cargoCacheRule(vers.items, { realRoot, now, running, jobUses: sortWith.jobUses })
      projectBuildRule(vers.items, { now, running, open: d.projectOpen ? d.projectOpen(projectId) : null })
      // (Each gets its firm verdict here too, so what waits and what Automatic may take are counted as the tab shows
      // them: an older version known by its name only is not Evani.App's, and is neither.)
      firmUp(vers.items, { now, settings: d.settings() })
      return { projectId, root: realRoot, at: now, items: vers.items, lineages: vers.lineages }
    },

    // What a project may clean outside the folders with a check of their own, as it stands now: its own-named places
    // among the ones its jobs wrote in (as last learnt; nothing is read again), what its record proves a step made,
    // and the temp folder. `roots`: those folders (diskContainCore.ts allowedRoots). For a delete's own look
    // (diskCleanCore.ts): the outside guard is asked again about every path with these. Null: no such project.
    async homesFor(projectId: string, roots: readonly string[]): Promise<ExternalHomes | null> {
      if (projectId === ENGINE_PLACE_ID) return null
      const projects = d.projects()
      const me = projects.find((p) => p.id === projectId)
      if (!me) return null
      const projectRoots: string[] = []
      let realRoot = ''
      for (const p of projects) {
        const real = await fs.promises.realpath(p.path).catch(() => '')
        if (!real) continue
        if (p.id === projectId) realRoot = real
        if (!isPlaceId(p.id)) projectRoots.push(real)
      }
      if (!realRoot) return null
      // (The work folder: only the temp folder's own-named leftovers.)
      if (projectId === WORK_PLACE_ID) return homesOf(realRoot, null, [], roots, projectRoots)
      const projectKeys = projectRoots.map(sizeKey)
      const rootKeys = roots.map(sizeKey)
      // Never a place that is, holds or sits in a project, or is or sits in another folder with a check of its own.
      const blocked = (key: string): boolean => projectKeys.some((k) => k === key || under(key, k) || under(k, key)) || rootKeys.some((k) => k === key || under(k, key))
      const mine: string[] = []
      for (const pl of places.placesOf(projectId, blocked)) {
        const st = await fs.promises.lstat(pl.path).catch(() => null)
        if (st?.isDirectory() && !st.isSymbolicLink()) mine.push(pl.path)
      }
      return homesOf(realRoot, readMade(realRoot), mine, roots, projectRoots)
    },

    // A check the owner started removed things by itself (diskCleanCore.ts removeFound). The kept overview's row for
    // that project is brought in step with what is left: what went comes off its sizes, and "can go", the kinds and the
    // three groups are the updated preview's. Returns the project's new breakdown (null: no row to update).
    // While the owner's check of every project removes project by project (`each`), the row is the one this check has
    // just made (`building`), and the kept check is left as it is until the check ends and replaces it.
    settle(projectId: string, scan: DiskScan, gone: readonly DiskItem[]): DiskFootprint | null {
      const fresh = building?.findIndex((x) => x.projectId === projectId) ?? -1
      if (building && fresh >= 0) {
        const row = settledRow(building[fresh], projectId, scan, gone)
        if (!row) return null
        building[fresh] = row
        // (The kept check takes this project's new row too: if Evani.App closes before the press ends, the cards it
        // opens on never count what this press already removed.)
        if (saved && gone.length) {
          const old = saved.projects.find((x) => x.projectId === projectId)
          if (old) {
            saved = { ...saved, bytes: Math.max(0, saved.bytes - old.bytes + row.bytes), files: Math.max(0, saved.files - old.files + row.files), projects: saved.projects.map((x) => (x.projectId === projectId ? row : x)) }
            save()
          }
        }
        return row.footprint ?? null
      }
      const old = saved?.projects.find((x) => x.projectId === projectId)
      if (!saved || !old) return null
      const row = settledRow(old, projectId, scan, gone)
      if (!row) return null
      const projects = [...saved.projects.filter((x) => x.projectId !== projectId), row].sort((a, b) => Number(!!a.missing) - Number(!!b.missing) || b.bytes - a.bytes)
      saved = { ...saved, bytes: Math.max(0, saved.bytes - Math.max(0, old.bytes - row.bytes)), files: Math.max(0, saved.files - Math.max(0, old.files - row.files)), projects }
      save()
      tell(true)
      return row.footprint ?? null
    },

    // When the last run that removed ended (the owner's press or the weekly run; undefined: none yet).
    lastCleanAt(): number | undefined {
      return cleanAt ?? saved?.lastCleanAt
    },

    // A press that joined a plain check removed from its lists afterwards (diskClean.ts checkAllWith): that run counts
    // as the last that removed.
    // A first start with no run that removed on record (an update from before the weekly run): the weekly run counts
    // from now, so the first one comes a week later (diskWeeklyCore.ts seed). The screen's "last cleaned up" is not
    // touched: nothing was cleaned. False: there was one already.
    seedCleanAt(at: number = d.now()): boolean {
      if ((cleanAt ?? saved?.lastCleanAt) !== undefined) return false
      cleanAt = at
      save()
      return true
    },

    noteCleaned(at: number = d.now()): void {
      cleanAt = at
      if (saved) saved = { ...saved, lastCleanAt: at }
      save()
      tell(true)
    },

    // Stop the check now: the list stays as the last full check.
    cancel(): boolean {
      if (!job) return false
      job.token.cancelled = true
      job.token.run?.cancel()
      return true
    }
  }

  // A project's row brought in step with what is left after a removal: what went comes off its sizes, and "can go", the
  // kinds and the three groups are the updated preview's. Null: a row with nothing to update (missing, the same folder).
  function settledRow(old: DiskProjectRow, projectId: string, scan: DiskScan, gone: readonly DiskItem[]): DiskProjectRow | null {
    {
      if (old.missing || old.sameAs) return null
      const goneKeys = gone.map((i) => ({ k: sizeKey(i.path), i }))
      const sum = (list: readonly DiskItem[], f: (i: DiskItem) => number): number => list.reduce((n, i) => n + f(i), 0)
      // A folder that went is no longer listed; one that holds something that went is that much smaller.
      const parts = old.parts
        .filter((p) => !goneKeys.some((g) => g.k === sizeKey(p.path) || under(g.k, sizeKey(p.path))))
        .map((p) => {
          const inside = goneKeys.filter((g) => under(sizeKey(p.path), g.k)).map((g) => g.i)
          return inside.length ? { ...p, bytes: Math.max(0, p.bytes - sum(inside, (i) => i.bytes)), files: Math.max(0, p.files - sum(inside, (i) => i.files)) } : p
        })
      const inFolder = gone.filter((i) => !i.outside)
      const f = old.footprint
      // (The work folder's own size is what it lists in it; the temp folder's leftovers are a place beside it, as in
      // the check itself.)
      const inWork = scan.items.filter((i) => !i.outside)
      const folder =
        projectId === WORK_PLACE_ID
          ? { alloc: sum(inWork, (i) => i.bytes), files: sum(inWork, (i) => i.files) }
          : { alloc: Math.max(0, (f?.folderBytes ?? old.folderBytes) - sum(inFolder, (i) => i.bytes)), files: Math.max(0, (f?.folderFiles ?? 0) - sum(inFolder, (i) => i.files)), ...(f?.partial ? { partial: true } : {}) }
      const footprint = footprintOf(folder, parts, scan.classes, scan.items.filter((i) => i.outside).map((i) => ({ path: i.path, bytes: i.bytes })))
      const row: DiskProjectRow = {
        ...old,
        parts,
        workspaceBuilds: workspaceBuilds(scan.items),
        workspaceCopies: workspaceCopyDecisions(scan.items),
        footprint,
        folderBytes: footprint.folderBytes,
        bytes: footprint.bytes,
        files: footprint.files,
        classes: scan.classes,
        reclaimBytes: scan.reclaimBytes,
        reclaimCount: scan.reclaimCount,
        inUse: scan.items.filter((i) => i.why === IN_USE_WHY).length,
        scanId: scan.id,
        groups: scan.groups,
        keepGood: keepGoodOf(scan.items),
        deadlines: diskDeadlines(scan.items, d.now()),
        // (What is left after the removal, each as the check decided it; what a delete-time check kept is Keep now.)
        decided: decisionReport(scan.items, d.now())
      }
      const external = externalTotals(scan.items)
      if (external) row.external = external
      else delete row.external
      return row
    }
  }
}

export type DiskAll = ReturnType<typeof createDiskAll>
