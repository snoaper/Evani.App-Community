// Disk clean-up, the file side (no Electron): find what Evani.App's retention
// tags and the known leftovers hold in a project folder, measure it, decide what
// may go (src/shared/diskRetention.ts has the rules), and delete only what a
// preview listed, after checking each path again at that moment.
//
// Safety, in this order, for every path it would ever delete:
//   - inside the project folder: never a link or junction (lstat), and its real
//     path (realpath) must be the path itself, so no folder on the way is a link
//     out of the project;
//   - never git's, Claude's or Evani.App's own folders, docs/, src/, project and
//     settings files (protectedReason);
//   - nothing git tracks, in the index or in HEAD (git ls-files, git ls-tree);
//   - nothing a running program uses (its program path or command line names it), nor the
//     picture Windows shows as the desktop background (listRunning);
//   - a tagged folder itself stays (only what's inside goes), `.evani-keep-*` never goes; the same for
//     `.evani/tmp/<name>` and `.evani/shots/<name>` (src/shared/evaniDir.ts), found next to the older
//     `.evani-tmp-*` / `.evani-shot-*` folders that evaniMoveCore.ts has yet to move in;
//   - untagged leftovers only when git ignores them and they match a known pattern.
// The removal itself never follows a link: a link inside a folder is unlinked, its
// target is never entered.
//
// The walk is async and yields often, with a time and entry cap, so a big folder
// never blocks Evani.App. Tests: tests/diskClean.test.mjs (temp folders only).

import { chatHoldSteps } from './chatEmbedsCore'
import { keptHoldSteps, keptHoldsRead } from './keptHoldCore'
import { runNow, runPaced, type Paced } from './pacedCore'
import fs from 'node:fs'
import path from 'node:path'
import { offThreadExec } from './offThreadExecCore'
import { randomUUID } from 'node:crypto'
import { bareShape, sizeKey, type DirSize } from './diskFastScanCore'
import { evaniFolder } from './evaniDirCore'
import { failureOf, removeTree } from './fastRemoveCore'
import { copyPlanSafe, fenceMatches, holdSource, makeHoldDir, noteHeldBytes, pieceHolds, recordHeld, takeHoldPlan, undoCopyHold, type CopyFence } from './diskHoldCore'
import { stillSpare } from './diskRefSpareCore'
import { fileStep, started, stopped, watched, type RemoveHooks } from './diskRemoveHooks'
import { EVANI_DIR, EVANI_SUBDIR, evaniPathOf, isProjectShotsPath } from '../shared/evaniDir'
import { isProgressPath, progressLifetimeDays } from '../shared/progressShots'
import {
  BIG_TMP_BYTES,
  TMP_DAYS,
  LIVE_MARKER,
  PROTECTED_DIRS,
  TAG_GITIGNORE,
  buildFamily,
  buildKeepers,
  legacyClassOf,
  lifetimeMs,
  protectedReason,
  isReferencePath,
  holdsReferencePlace,
  REFERENCE_WHY,
  tagOf,
  taggedName,
  totals,
  reclaimable,
  appAreaClassOf,
  autoExpires,
  neverByName,
  MONITOR_PACKET,
  NOTE_KEEP_DAYS,
  TEST_RUN_MARKER,
  looksLikeNotes,
  type DeleteResult,
  type DiskItem,
  type DiskSource,
  type DiskScan,
  type DiskSettings,
  type RetentionClass,
  type TaggedClass
} from '../shared/diskRetention'
import { ENGINES_DIR, ENGINE_DATA_DIR, PACK_LIVE_MARKER, packFolderOf } from '../shared/enginePack'
import { holdPlanFor, linkFree, parkBuildCache } from './diskHoldCore'
import { inspectCargoTree, type CargoProof } from './diskCacheProof'
import { groupTotals, isCategoryId, categoryInfo, placeCategory, verdictOf, lifeOf } from '../shared/diskCategories'
import { JOB_END_QUIET_MS } from '../shared/diskVerdict'
import { OUTSIDE_WHY } from '../shared/diskRetention'
import { NOT_NOTED_WHY } from '../shared/diskRemoved'
import type { RemovalNotes } from './diskRemovedCore'
import { containRefusal } from './diskContainCore'
import { gitWorkIn } from './cloneKeepCore'
import { CARGO_IDLE_MS, CARGO_WHY, cargoBuildKind, cargoBusy, cargoHeldGoes } from './diskBuildCore'
import { RECORD_SAME_MS, forgetMade, madeFor, readMade, recordMade, resolveKey, type MadeEntry } from '../../scripts/fileRecord.mjs'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { MANAGED_HOME_FOLDER } from './commons/managedHome'

export interface GitFacts {
  tracked: Set<string> // files in the index or in HEAD, relative to the project, with /
  trackedDirs: Set<string> // every folder that holds one of them
  ignored: { rel: string; dir: boolean }[] // what git ignores (folders collapsed)
}

export interface ScanDeps {
  // A fresh job, ownership, preservation and process check. Required
  // before and after the atomic move of a managed build folder.
  currentCache?: (id: string, abs: string) => Promise<boolean>
  expectedCaches?: ReadonlySet<string>
  checkedClones?: ReadonlySet<string>
  beforeScratch?: (id: string) => Promise<boolean>
  // null: not a git repository. Throws: it is one, but git couldn't be read (nothing may go).
  git?: (root: string) => Promise<GitFacts | null>
  // What running programs name (program paths and command lines), or null when it couldn't be read.
  running?: () => Promise<string[] | null>
  now?: () => number
  timeBudgetMs?: number
  maxEntries?: number
  // The folders Disk clean-up may clean (diskContainCore.ts allowedRoots: real paths). Default: the folder being
  // checked alone. Nothing outside them is ever offered or deleted.
  allowed?: readonly string[] | null
  // Is the job that made something unfinished ('open'), on hold ('held') or settled ('ended')? ('unknown': Evani.App
  // can't place it.) `topic`: the least settled job on its topic or request instead. Default: no job is looked up.
  jobState?: (job: string, topic?: boolean) => JobSeen
  // Does a job that is unfinished or on hold work in this folder or file (its own copy, or something it wrote)?
  jobUses?: (abs: string) => boolean
  // Was a job that is unfinished or on hold working at that moment? ('unknown': the jobs couldn't be read.)
  // `until`: at any moment from `at` to `until` instead (the whole time something has been in its folder).
  jobAround?: (at: number, abs: string, until?: number) => JobAround
  // The jobs whose own lists of the files they wrote name this path, or something in it (diskLinkCore.ts). Asked only
  // about something no note names; it only ever adds jobs that must be settled before the thing may go.
  jobsOf?: (abs: string) => readonly string[]
  // When a file or folder was made here, from what the system keeps of it (default: its creation time, bornOf).
  // Tests give it: a fixture's dates are set by hand, but when it was really made can't be.
  born?: (st: fs.Stats, abs: string) => Born
  // A delete only: the newest change each item had when the list it was picked from was made (its id -> that time).
  // One that changed since is left ("Changed since the check"), as an older version always was (second check, S7).
  asOf?: ReadonlyMap<string, number>
  // Evani.App's own work folder (scripts/devWork.mjs devWorkBase): checked as a place of its own (isWorkPlace).
  workBase?: string | null
  // The checkouts whose records say what is in the work folder (the projects and their working copies).
  recordRoots?: readonly string[]
  env?: Record<string, string | undefined> // for the work folder's place (tests: EVANI_DEV_WORK)
}

// 'left': its thread left the project's list of threads before it was settled. 'unknown': Evani.App can't place it.
export type JobSeen = 'open' | 'held' | 'ended' | 'left' | 'unknown'
// Was a job that is unfinished or on hold working at a moment? (diskJobsCore.ts jobAroundIn says what each means.)
export type JobAround = 'none' | 'some' | 'left' | 'early' | 'unknown'

const DEFAULT_BUDGET_MS = 45_000
const DEFAULT_MAX_ENTRIES = 400_000

// ---- The engines installed with Evani.App (docs/evani-engine-in-app.md, section 7) ----
//
// <data>/evani-dev/engines holds one folder per engine pack, named by its class
// (.evani-build-evani-dev-engine-<v>, .evani-keep-evani-dev-engine-<v>), the live one with
// .evani-live inside. There each pack is ONE item (never the files inside it): keep-class packs are
// never offered, the live pack and the newest few build-class packs stay, older ones are offered.
// Only Evani.Dev's `engines` command renames between the classes.
export const ENGINE_PLACE_ID = 'evani-engines'
export const isEnginePlace = (root: string): boolean => path.basename(root).toLowerCase() === ENGINES_DIR && path.basename(path.dirname(root)).toLowerCase() === ENGINE_DATA_DIR
const TAG_DEPTH = 3 // tagged folders are looked for this deep (Evani.App makes them at the top)
// `sourcemaps/<version>-<build>`: what the release build keeps to read a released version's crash reports.
const RELEASE_DIRS = /^(dist|release|releases|installers|sourcemaps)$/i

// ---- Evani.App's own work folder (scripts/devWork.mjs; REPO-04) ----
//
// <work base>/<checkout>-<hash>/<name> holds a checkout's big build and test output, and <work base>/test-tmp/<run>
// a test run's temp files. Each `<checkout>/<name>` (and each `test-tmp/<run>`) is ONE item of the "test copies"
// kind with that kind's own lifetime. Never listed: a folder holding its own `.git` (a working copy: git's list
// and diskCopiesCore.ts decide about those), `copies` (Evani.App's own task copies: fileDeskCopiesCore.ts) and a
// name that may hold keys or signing files (diskRetention.ts neverByName).
export const WORK_PLACE_ID = 'evani-work'
export const TEST_TMP_DIR = 'test-tmp'
const WORK_SKIP = new Set(['copies'])
// Whole first-level folders of the work folder that are never listed or removed, with the reason a removal is refused.
// `commons-home`: Evani.commons' own copy of the blocks' code, where every project without that code works its Workshop's
// columns (src/main/commons/managedHome.ts, REPO-43); its worktrees hold the columns' unsent work.
// `evani-hold`: the 2-day hold of what Disk clean-up removed from the work folder (diskHoldCore.ts); emptied by itself.
export const WORK_KEEP: ReadonlyMap<string, string> = new Map([
  [MANAGED_HOME_FOLDER, 'Evani.commons’ own copy of the blocks; in use'],
  ['evani-hold', 'What Disk clean-up removed, kept 2 days and then deleted by itself']
])
const workKept = (id: string): string | null => WORK_KEEP.get(id.split('/')[0].toLowerCase()) ?? null
function isWorkPlace(realRoot: string, o: Pick<ScanDeps, 'workBase'>): boolean {
  if (!o.workBase) return false
  try {
    return sameDisk(fs.realpathSync.native(o.workBase), realRoot)
  } catch {
    return false
  }
}
export const workOwnersOf = (recordRoots: readonly string[], env?: Record<string, string | undefined>): Map<string, string> => workOwners({ recordRoots, env })
// The checkout whose record covers a work-folder item: the one whose own work folder it is in.
function workOwners(o: Pick<ScanDeps, 'recordRoots' | 'env'>): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of o.recordRoots ?? []) {
    try {
      out.set(path.basename(devWorkRoot(r, o.env ?? process.env)).toLowerCase(), r)
    } catch {
      // No work folder for it.
    }
  }
  return out
}

// ---- Small helpers ----

const slash = (p: string): string => p.replace(/\\/g, '/')
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))
const sameDisk = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
const inside = (root: string, p: string): boolean => {
  const r = process.platform === 'win32' ? root.toLowerCase() : root
  const x = process.platform === 'win32' ? p.toLowerCase() : p
  return x.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}

// Started from the command thread (offThreadExecCore.ts): on Windows a program's start holds the thread that starts
// it, 0.5 s and more on a busy PC (21 Nov 2026, scripts/load-stall-check.mjs: the screenshot sweep's process list).
function run(cmd: string, args: string[], cwd: string, timeout = 30_000): Promise<string | null> {
  return offThreadExec(cmd, args, { cwd, timeoutMs: timeout, maxBuffer: 256 * 1024 * 1024 }).then((r) => (r.code === 0 ? r.stdout : null), () => null)
}

const zlist = (out: string | null): string[] => (out ?? '').split('\0').filter(Boolean)

// What git knows about the project folder.
export async function readGitFacts(root: string): Promise<GitFacts | null> {
  const isRepo = (await run('git', ['rev-parse', '--is-inside-work-tree'], root))?.trim() === 'true'
  if (!isRepo) return null
  const index = await run('git', ['-c', 'core.quotepath=off', 'ls-files', '-z'], root)
  if (index === null) throw new Error('git could not list the tracked files')
  const hasHead = (await run('git', ['rev-parse', '--verify', '-q', 'HEAD'], root)) !== null
  const head = hasHead ? await run('git', ['-c', 'core.quotepath=off', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], root) : ''
  if (head === null) throw new Error('git could not list the files in the last commit')
  const ignoredOut = await run('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], root)
  return gitFactsFrom([...zlist(index), ...zlist(head)], zlist(ignoredOut))
}

export function gitFactsFrom(trackedPaths: string[], ignoredPaths: string[]): GitFacts {
  const tracked = new Set<string>()
  const trackedDirs = new Set<string>()
  for (const raw of trackedPaths) {
    const p = slash(raw).replace(/\/+$/, '')
    if (!p) continue
    tracked.add(p)
    const parts = p.split('/')
    for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join('/'))
  }
  const ignored = ignoredPaths.map((raw) => ({ rel: slash(raw).replace(/\/+$/, ''), dir: /[\\/]$/.test(raw) })).filter((e) => e.rel)
  return { tracked, trackedDirs, ignored }
}

// The desktop background counts as in use too. Why (2026-11-03): the owner set a preview picture in
// Evani.Social's `.evani/shots/` as the Windows wallpaper; the one-day screenshot clear-out deleted it
// and, at the next redraw, Windows showed a black desktop. Windows names its pictures in the user's
// WallPaper setting and, one per screen, in its wallpaper cache notes (TranscodedWallpaperCache\*.meta:
// a small header, then the source path in UTF-16). They are listed as `desktop wallpaper<TAB><path>`.
// If the setting can't be read, the marker line makes the whole list unknown, so nothing is deleted.
export const WALLPAPER_LINE = 'desktop wallpaper\t'
const WALLPAPER_UNKNOWN = `${WALLPAPER_LINE}?`
export const RUNNING_PS = [
  'Get-CimInstance Win32_Process -Property ExecutablePath,CommandLine | ForEach-Object { [string]$_.ExecutablePath + [char]9 + [string]$_.CommandLine }',
  "$t = 'desktop wallpaper' + [char]9",
  "try { $w = [string](Get-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop' -ErrorAction Stop).WallPaper; if ($w) { $t + [Environment]::ExpandEnvironmentVariables($w) } } catch { $t + '?' }",
  "Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Microsoft\\Windows\\Themes\\TranscodedWallpaperCache') -Filter *.meta -ErrorAction SilentlyContinue | ForEach-Object { try { $m = [regex]::Match([Text.Encoding]::Unicode.GetString([IO.File]::ReadAllBytes($_.FullName)), '[A-Za-z]:\\\\[^\\x00]+'); if ($m.Success) { $t + $m.Value } } catch {} }"
].join('; ')

// The listing's output, lower case with /, or null when it can't be trusted.
export function parseRunning(out: string | null): string[] | null {
  if (out === null) return null
  const lines = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.includes(WALLPAPER_UNKNOWN)) return null
  return lines.map((l) => slash(l).toLowerCase())
}

// Program paths and command lines of everything running (and, on Windows, the desktop background).
export async function listRunning(): Promise<string[] | null> {
  const out =
    process.platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RUNNING_PS], process.cwd(), 30_000)
      : await run('ps', ['-axo', 'args='], process.cwd(), 15_000)
  return parseRunning(out)
}

export const isWallpaperLine = (line: string): boolean => line.startsWith(WALLPAPER_LINE)

export function inUse(abs: string, running: readonly string[]): boolean {
  const p = slash(abs).toLowerCase().replace(/\/+$/, '')
  return running.some((line) => line.includes(p))
}

// A running program was given a folder this path is INSIDE (a browser profile, a build's output folder, a server's
// working folder): everything in that folder is in use, not only what the program's own line names. Found with the
// end-of-job rule (13 Nov 2026): a job's folder is listed thing by thing, so a file in a profile a program still had
// open read as unused once the job was finished. The folder's name must end there on the line (a program given
// something deeper in it holds only that), and it is never the scanned folder itself or anything above it (Evani.App's
// own sessions name the project folder). Anything that is not plainly a longer name counts: the safe way round.
const aboveSeen = new WeakMap<readonly string[], Map<string, boolean>>()
export function inUseAbove(abs: string, realRoot: string, running: readonly string[]): boolean {
  const root = slash(realRoot).toLowerCase().replace(/\/+$/, '')
  let seen = aboveSeen.get(running)
  if (!seen) aboveSeen.set(running, (seen = new Map()))
  let p = slash(abs).toLowerCase().replace(/\/+$/, '')
  for (;;) {
    const cut = p.lastIndexOf('/')
    if (cut <= 0) return false
    p = p.slice(0, cut)
    if (!p.startsWith(`${root}/`)) return false
    let named = seen.get(p)
    if (named === undefined) {
      named = running.some((line) => {
        for (let i = line.indexOf(p); i >= 0; i = line.indexOf(p, i + 1)) {
          let at = i + p.length
          if (/[a-z0-9_.-]/.test(line.charAt(at))) continue // a longer name that starts the same
          while (line.charAt(at) === '/') at++
          if (at === i + p.length || !/[a-z0-9_.-]/.test(line.charAt(at))) return true // it ends here: the folder itself
        }
        return false
      })
      seen.set(p, named)
    }
    if (named) return true
  }
}

// ---- Measuring ----

export interface Budget {
  deadline: number
  left: number
  hit: boolean
}

export interface Measure {
  nestedCargo?: boolean
  nestedGit?: boolean
  bytes: number
  files: number
  newest: number
  partial: boolean
  hasGit: boolean
  link: boolean
  links?: number // links found inside (never entered); a walk of a whole folder counts them
}

// How many entries of one folder are looked at at once (the look of a big folder is mostly waiting on the disk).
const MEASURE_AT_ONCE = 24

export async function measure(abs: string, budget: Budget): Promise<Measure> {
  const m: Measure = { bytes: 0, files: 0, newest: 0, partial: false, hasGit: false, link: false }
  let st: fs.Stats
  try {
    st = await fs.promises.lstat(abs)
  } catch {
    m.partial = true
    return m
  }
  m.newest = st.mtimeMs
  if (st.isSymbolicLink()) {
    m.link = true
    return m
  }
  if (!st.isDirectory()) {
    m.bytes = st.size
    m.files = 1
    return m
  }
  const stack = [abs]
  let n = 0
  while (stack.length) {
    if (budget.hit || Date.now() > budget.deadline || budget.left <= 0) {
      budget.hit = true
      m.partial = true
      return m
    }
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      m.partial = true
      continue
    }
    if (bareShape(entries.map((e) => e.name))) {
      m.hasGit = true
      // The top clone's own .git also contains HEAD, refs and objects.
      // A repository below that or elsewhere in the tree is independent.
      if (dir !== abs && dir !== path.join(abs, '.git')) m.nestedGit = true
    }
    for (let at = 0; at < entries.length; at += MEASURE_AT_ONCE) {
      const batch = entries.slice(at, at + MEASURE_AT_ONCE)
      budget.left -= batch.length
      n += batch.length
      if (n >= 300) {
        n = 0
        await yieldNow()
      }
      const looks = await Promise.all(
        batch.map(async (e) => {
          const p = path.join(dir, e.name)
          try {
            return { e, p, s: await fs.promises.lstat(p) }
          } catch {
            return null
          }
        })
      )
      for (const l of looks) {
        if (!l) { m.partial = true; continue }
        if (l.e.name.toLowerCase() === '.git') {
          m.hasGit = true
          if (dir !== abs || !l.s.isDirectory() || l.s.isSymbolicLink()) m.nestedGit = true
        }
        if (dir !== abs && /^(?:\.rustc_info\.json|\.cargo(?:-build|-artifact)?-lock)$/i.test(l.e.name)) m.nestedCargo = true
        if (l.s.mtimeMs > m.newest) m.newest = l.s.mtimeMs
        if (l.s.isSymbolicLink()) {
          m.links = (m.links ?? 0) + 1 // never entered, never counted
          continue
        }
        if (l.s.isDirectory()) stack.push(l.p)
        else {
          m.bytes += l.s.size
          m.files++
        }
      }
    }
  }
  return m
}

// Does a folder hold a reference picture anywhere inside (shared/diskRetention.ts isReferencePath; links never entered)?
// Names only (one readdir per folder, no file reads). A folder too big to look through in time counts as holding none: it
// may still be listed, and the remover keeps any reference picture inside it all the same (removeNoFollow).
const REFERENCE_LOOK_ENTRIES = 200_000
const REFERENCE_LOOK_MS = 15_000
export async function holdsReferenceInside(abs: string, limits: { entries?: number; ms?: number } = {}): Promise<boolean> {
  const deadline = Date.now() + (limits.ms ?? REFERENCE_LOOK_MS)
  let left = limits.entries ?? REFERENCE_LOOK_ENTRIES
  const stack = [abs]
  let n = 0
  while (stack.length) {
    if (left <= 0 || Date.now() > deadline) return false
    const dir = stack.pop()!
    if (isReferencePath(dir, true)) return true
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    left -= entries.length
    n += entries.length
    if (n >= 2000) {
      n = 0
      await yieldNow()
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (isReferencePath(p)) return true
    }
  }
  return false
}

// ---- Finding ----

export interface Found {
  rel: string
  cls: RetentionClass
  source: DiskSource
  family?: string
  newestMonitor?: boolean // the Monitor report named in monitor/latest // builds: kept by count within it
  live?: boolean
}

interface Container {
  rel: string
  cls: RetentionClass
  loose?: boolean // a file straight under `.evani/tmp` or `.evani/shots`: it is its own item
}

// The folders under `.evani/` (src/shared/evaniDir.ts): each `.evani/tmp/<name>` and
// `.evani/shots/<name>` is a container; a file straight under tmp/ or shots/ is an item by itself.
// Never into links.
async function findEvani(root: string, budget: Budget): Promise<Container[]> {
  const out: Container[] = []
  const isRealDir = async (abs: string): Promise<boolean> => {
    try {
      const st = await fs.promises.lstat(abs)
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  }
  const top = path.join(root, EVANI_DIR)
  if (!(await isRealDir(top))) return out
  for (const kind of ['tmp', 'shot'] as const) {
    const sub = path.join(top, EVANI_SUBDIR[kind])
    if (!(await isRealDir(sub))) continue
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(sub, { withFileTypes: true })
    } catch {
      continue
    }
    budget.left -= entries.length
    for (const e of entries) {
      if (e.isSymbolicLink() || e.name === '.gitignore') continue
      const rel = `${EVANI_DIR}/${EVANI_SUBDIR[kind]}/${e.name}`
      if (e.isDirectory()) out.push({ rel, cls: kind })
      else if (e.isFile()) out.push({ rel, cls: kind, loose: true })
    }
    await yieldNow()
  }
  return out
}

// Tagged folders: a shallow walk from the top (never into links or protected folders), plus any git lists,
// plus the `.evani/` folder's own tmp/ and shots/.
async function findTagged(root: string, git: GitFacts | null, budget: Budget): Promise<Container[]> {
  const out = new Map<string, Container>()
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: '', depth: 0 }]
  while (queue.length) {
    const { abs, rel, depth } = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue
      if (PROTECTED_DIRS.has(e.name.toLowerCase())) continue
      if (depth === 0 && e.name.toLowerCase() === EVANI_DIR) continue // read below, not walked
      const r = rel ? `${rel}/${e.name}` : e.name
      const cls = tagOf(e.name)
      if (cls) out.set(r, { rel: r, cls })
      else if (depth + 1 < TAG_DEPTH) queue.push({ abs: path.join(abs, e.name), rel: r, depth: depth + 1 })
    }
    budget.left -= entries.length
    await yieldNow()
  }
  for (const c of await findEvani(root, budget)) out.set(c.rel, c)
  for (const { rel } of git?.ignored ?? []) {
    const parts = rel.split('/')
    const i = parts.findIndex((p) => tagOf(p))
    if (i >= 0 && !parts.slice(0, i).some((p) => PROTECTED_DIRS.has(p.toLowerCase()))) {
      const r = parts.slice(0, i + 1).join('/')
      if (!out.has(r)) out.set(r, { rel: r, cls: tagOf(parts[i])! })
    }
  }
  return [...out.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

// Evani.App's own pictures and reports inside .vibedeck: only the allowlisted places
// (appAreaClassOf), walked without entering links.
async function findAppAreas(root: string, budget: Budget): Promise<Found[]> {
  const out: Found[] = []
  const vd = path.join(root, '.vibedeck')
  const isRealDir = async (abs: string): Promise<boolean> => {
    try {
      const st = await fs.promises.lstat(abs)
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  }
  if (!(await isRealDir(vd))) return out
  // Pictures: walk screenshots/ and qqloop/ a few levels deep, files only.
  for (const area of ['screenshots', 'qqloop']) {
    const queue: { abs: string; rel: string; depth: number }[] = [{ abs: path.join(vd, area), rel: `.vibedeck/${area}`, depth: 0 }]
    if (!(await isRealDir(queue[0].abs))) continue
    while (queue.length && budget.left > 0) {
      const { abs, rel, depth } = queue.shift()!
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(abs, { withFileTypes: true })
      } catch {
        continue
      }
      budget.left -= entries.length
      for (const e of entries) {
        if (e.isSymbolicLink()) continue
        const r = `${rel}/${e.name}`
        if (e.isDirectory()) {
          if (depth < 3 && !PROTECTED_DIRS.has(e.name.toLowerCase())) queue.push({ abs: path.join(abs, e.name), rel: r, depth: depth + 1 })
        } else if (e.isFile() && appAreaClassOf(r)) out.push({ rel: r, cls: appAreaClassOf(r)!, source: 'app' })
      }
      await yieldNow()
    }
  }
  // Monitor reports: one item per packet; the newest (named in monitor/latest) always stays.
  const mon = path.join(vd, 'monitor')
  if (await isRealDir(mon)) {
    const newest = await newestMonitorPacket(root)
    const packets = (await childrenOf(mon)).filter((e) => e.isDirectory() && !e.isSymbolicLink() && MONITOR_PACKET.test(e.name)).map((e) => e.name)
    for (const p of packets) out.push({ rel: `.vibedeck/monitor/${p}`, cls: 'tmp', source: 'app', ...(p === newest ? { newestMonitor: true } : {}) })
  }
  return out
}

async function childrenOf(abs: string): Promise<fs.Dirent[]> {
  try {
    return (await fs.promises.readdir(abs, { withFileTypes: true })).filter((e) => e.name !== '.gitignore' && e.name !== TEST_RUN_MARKER)
  } catch {
    return []
  }
}

// A job container is not a license to split a repository or a compiler
// target into its individual children. Check the siblings again on use.
async function scratchContainer(dir: string): Promise<boolean> {
  try {
    if (!linkFree(dir) || !(await fs.promises.lstat(dir)).isDirectory()) return false
    const names = (await fs.promises.readdir(dir)).map(n => n.toLowerCase())
    return !names.some(n => /^(?:\.git|\.rustc_info\.json|\.cargo(?:-build|-artifact)?-lock|cachedir\.tag)$/.test(n)) &&
      !(names.includes('head') && names.includes('refs') && names.includes('objects')) && linkFree(dir)
  } catch { return false }
}

// ---- The scan (deletes nothing) ----

export interface ScanOptions extends ScanDeps {
  // A completion pass may inspect only the exact temporary containers
  // recorded for that job. It never walks unrelated folders or copies.
  jobScratch?: ReadonlySet<string>
  onlyShots?: boolean // the screenshot clear-out: tagged screenshot folders only
  // Folder sizes from the fast scanner (diskFastScanCore.ts): the project folder and the candidate
  // folders in one walk. A folder it has no clean answer for is measured here as before.
  sizes?: (realRoot: string, marks: string[]) => Promise<Map<string, DirSize> | null>
}

// A scan in two steps, so the all-projects check (diskAllCore.ts) can size every project's
// candidates in one fast walk: find what could go (prepareProject), then measure and decide
// (finishProject). scanProject does both.
export interface PreparedScan {
  projectId: string
  root: string
  realRoot: string
  started: number
  now: number
  budget: Budget
  git: GitFacts | null
  gitBroken: boolean
  running: string[] | null
  found: Found[]
  // For sorting what is found (sortItems): the record of what was made here, the folders that may be cleaned,
  // how to ask about a job, and which kind of place this is.
  made?: Map<string, MadeEntry>
  allowed?: readonly string[] | null
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean
  jobAround?: (at: number, abs: string, until?: number) => JobAround
  jobsOf?: (abs: string) => readonly string[]
  born?: (st: fs.Stats, abs: string) => Born
  place?: 'engines' | 'work'
  owners?: Map<string, string> // the work folder: `<checkout>-<hash>` -> the checkout whose record covers it
  env?: Record<string, string | undefined>
}

// The folders the fast scanner should total for this project (candidates that are folders).
export function candidateDirs(p: PreparedScan): string[] {
  return p.found.map((f) => path.join(p.realRoot, ...f.rel.split('/')))
}

export async function scanProject(projectId: string, root: string, settings: DiskSettings, o: ScanOptions = {}): Promise<DiskScan> {
  const prep = await prepareProject(projectId, root, o)
  if (!('found' in prep)) return prep
  let sizes: Map<string, DirSize> | null = null
  if (o.sizes && prep.found.length) sizes = await o.sizes(prep.realRoot, candidateDirs(prep)).catch(() => null)
  return finishProject(prep, settings, sizes)
}

export async function prepareProject(projectId: string, root: string, o: ScanOptions = {}): Promise<PreparedScan | DiskScan> {
  const started = Date.now()
  const now = (o.now ?? Date.now)()
  const budget: Budget = { deadline: started + (o.timeBudgetMs ?? DEFAULT_BUDGET_MS), left: o.maxEntries ?? DEFAULT_MAX_ENTRIES, hit: false }
  const empty = (git: boolean): DiskScan => ({ id: randomUUID(), projectId, root, at: now, ms: Date.now() - started, git, truncated: false, items: [], ...totals([]) })
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(root)
    if (!(await fs.promises.stat(realRoot)).isDirectory()) return empty(false)
  } catch {
    return empty(false)
  }
  const running = await (o.running ?? listRunning)().catch(() => null)
  // The engines folder: each pack folder is one item, its class from its name (never git, never leftovers).
  if (isEnginePlace(realRoot)) {
    const found: Found[] = []
    if (!o.onlyShots)
      for (const c of await childrenOf(realRoot)) {
        const tag = c.isDirectory() && !c.isSymbolicLink() ? packFolderOf(c.name) : null
        if (tag) found.push({ rel: c.name, cls: tag.cls, source: 'tagged', ...(tag.cls === 'build' ? { family: '', live: fs.existsSync(path.join(realRoot, c.name, PACK_LIVE_MARKER)) } : {}) })
      }
    return { projectId, root, realRoot, started, now, budget, git: null, gitBroken: false, running, found, place: 'engines', allowed: o.allowed ?? null, born: o.born }
  }
  // Evani.App's own work folder: each checkout's build and test folders, and each test run's temp folder.
  if (isWorkPlace(realRoot, o)) {
    const found: Found[] = []
    const realDir = (e: fs.Dirent): boolean => e.isDirectory() && !e.isSymbolicLink()
    if (!o.onlyShots)
      for (const d of await childrenOf(realRoot)) {
        if (!realDir(d) || workKept(d.name) !== null) continue
        const perRun = d.name.toLowerCase() === TEST_TMP_DIR
        for (const c of await childrenOf(path.join(realRoot, d.name))) {
          if (c.isSymbolicLink() || (!perRun && (WORK_SKIP.has(c.name.toLowerCase()) || neverByName(c.name)))) continue
          if (c.isDirectory() && fs.existsSync(path.join(realRoot, d.name, c.name, '.git'))) continue // a working copy or a clone
          found.push({ rel: `${d.name}/${c.name}`, cls: 'tmp', source: 'work' })
        }
        budget.left -= 1
        await yieldNow()
      }
    return { projectId, root, realRoot, started, now, budget, git: null, gitBroken: false, running, found, place: 'work', allowed: o.allowed ?? null, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, born: o.born, owners: workOwners(o), env: o.env }
  }
  let git: GitFacts | null = null
  let gitBroken = false
  try {
    git = await (o.git ?? readGitFacts)(realRoot)
  } catch {
    gitBroken = true
  }

  // What to measure.
  const found: Found[] = []
  const containers = o.jobScratch
    ? (await findEvani(realRoot, budget)).filter(c => c.cls === 'tmp' && o.jobScratch!.has(c.rel))
    : await findTagged(realRoot, git, budget)
  for (const c of containers) {
    const { rel: t, cls } = c
    if (o.onlyShots && cls !== 'shot') continue
    if (c.loose) {
      found.push({ rel: t, cls, source: 'tagged' })
      continue
    }
    const tAbs = path.join(realRoot, t)
    let tStat: fs.Stats
    try {
      tStat = await fs.promises.lstat(tAbs)
    } catch {
      continue
    }
    if (tStat.isSymbolicLink()) {
      found.push({ rel: t, cls, source: 'tagged' })
      continue
    }
    if (cls === 'keep') {
      found.push({ rel: t, cls, source: 'tagged' })
      continue
    }
    if (cls === 'tmp' && /^\.evani\/tmp\/[^/]+$/i.test(t) && !await scratchContainer(tAbs)) continue
    for (const c of await childrenOf(tAbs)) {
      const rel = `${t}/${c.name}`
      const live = cls === 'build' && c.isDirectory() && fs.existsSync(path.join(tAbs, c.name, LIVE_MARKER))
      found.push({ rel, cls, source: 'tagged', ...(cls === 'build' ? { family: t, live } : {}) })
    }
  }
  if (!o.jobScratch) for (const f of await findAppAreas(realRoot, budget)) if (!o.onlyShots || f.cls === 'shot') found.push(f)
  if (git && !o.onlyShots && !o.jobScratch) {
    const seen = new Set(found.map((f) => f.rel))
    const legacy = (rel: string, dir: boolean) => {
      const parts = rel.split('/')
      if (parts.some((p) => tagOf(p)) || parts[0].toLowerCase() === EVANI_DIR || seen.has(rel)) return
      const cls = legacyClassOf(rel, dir)
      if (!cls) return
      seen.add(rel)
      found.push({ rel, cls, source: 'legacy', ...(cls === 'build' ? { family: buildFamily(rel) } : {}) })
    }
    for (const e of git.ignored) {
      if (e.rel.split('/').some((p) => PROTECTED_DIRS.has(p.toLowerCase()))) continue
      const before = found.length
      legacy(e.rel, e.dir)
      // An ignored release folder: the installers and version folders in it.
      if (found.length === before && e.dir && RELEASE_DIRS.test(e.rel.split('/').pop()!)) {
        for (const c of await childrenOf(path.join(realRoot, e.rel))) {
          if (c.isSymbolicLink()) continue
          legacy(`${e.rel}/${c.name}`, c.isDirectory())
        }
      }
    }
  }

  return { projectId, root, realRoot, started, now, budget, git, gitBroken, running, found, made: readMade(realRoot), allowed: o.allowed ?? null, jobState: o.jobState, jobUses: o.jobUses, jobAround: o.jobAround, jobsOf: o.jobsOf, born: o.born, env: o.env }
}

// ---- Sorting: what each item is, and whether it is still needed (shared/diskCategories.ts) ----

export const JOB_WHY = 'The job that made it is not finished'
export const JOB_HELD_WHY = 'The job that made it is paused, on hold or was stopped: it stays until you archive or resolve its thread'
export const JOB_TOPIC_WHY = 'Another job on the same topic or request is not finished, or is on hold: later work may read it'
export const JOB_USES_WHY = 'A job that is not finished, or is on hold, works in it'
export const JOB_UNKNOWN_WHY = 'Evani.App can’t tell whether the job that made it has ended, so it never goes by itself: tick it yourself to remove it'
export const JOB_LEFT_WHY = 'The job that made it was not finished, or was on hold, when its thread left the list of threads, so it never goes by itself: tick it yourself to remove it'
export const JOB_AROUND_WHY = 'A job that is not finished, or is on hold, was working when it was made or last changed, and nothing says whose it is: tick it yourself to remove it'
export const JOB_AROUND_NOTED_WHY = 'A job that is not finished, or is on hold, was working while it was made or changed, and the note of who wrote in its folder can’t rule that job out: tick it yourself to remove it'
export const JOB_AROUND_LEFT_WHY ='A job whose thread left the list of threads before it was finished was working when it was made or last changed, and nothing says whose it is: tick it yourself to remove it'
export const JOBS_EARLY_WHY = 'It is from before Evani.App’s note of this project’s jobs begins, and its list of threads no longer goes back that far, so a job on hold can’t be ruled out: tick it yourself to remove it'
export const JOBS_UNREAD_WHY = 'Evani.App couldn’t read this project’s jobs, so nothing goes by itself: tick it yourself to remove it'
export const NOTES_TICK_WHY = 'A job’s notes never go by themselves: tick them yourself to remove them'
// A finished job's throwaway files (the owner's brief of 13 Nov 2026; see SAFE-30): what its record vouches for
// goes when the job is finished, not a week
// later; and not within the hour after its last change, while something the job started may still be writing.
export const JOB_DONE_WHY = 'The job that made it is finished'
export const JOB_END_SOON_WHY = 'The job that made it has only just finished'
export const NOTES_KEPT_WHY = `A job’s notes, logs or results: kept ${NOTE_KEEP_DAYS} days after their last change, then only your tick removes them`

export interface SortContext {
  realRoot: string // the folder whose record applies
  made?: Map<string, MadeEntry> | null
  now: number
  engines?: boolean
  allowed?: readonly string[] | null // the folders that may be cleaned; null: not looked at here
  jobState?: (job: string, topic?: boolean) => JobSeen
  jobUses?: (abs: string) => boolean
  jobAround?: (at: number, abs: string, until?: number) => JobAround
  jobsOf?: (abs: string) => readonly string[] // the jobs whose own lists of files name it (only asked where no note does)
  env?: Record<string, string | undefined>
  lookup?: (abs: string) => MadeEntry | null // another record than realRoot's (the work folder's items)
}

// Give every item its category, how Evani.App knows it (the record, one of its own places, git, nothing), and its
// group: can go, still needed, unknown origin. An item outside the folders that may be cleaned is only listed.
//
// Whether something is still needed is asked for every item its own rule would let go (docs/disk-cleanup.md, "What
// is still needed"), in this order:
//   - a job on its record (every job that wrote there, not only the last) is unfinished, or paused, on hold or
//     stopped: still needed, whatever its age (for a job's notes: also while any other job on the same topic or
//     request is);
//   - a job that is unfinished or on hold works in it (its own copy, a file it wrote): still needed;
//   - a job on its record can't be placed, or its thread left the list of threads before it was settled (a project
//     keeps only its newest threads): it NEEDS A TICK (tickOnly: listed, never ticked for the owner, never removed
//     by itself), whatever its age;
//   - nothing says which job made it: when an unfinished or held job was working at the time it was made or last
//     changed, when one whose thread has left the list was, when that time is from before what Evani.App knows of
//     the project's jobs, or when the jobs couldn't be read, it needs a tick too (a job's notes simply stay while a
//     job still in the list could be theirs);
//   - the same is asked of something on record whose jobs are all settled, over its whole time in its folder (from
//     when it was made to its newest change): a note says who wrote in a folder, not who else did, so a job on hold
//     that was working then may have made it, or part of it (noteCovers; a working copy is kept by what it holds);
//   - a job's notes never go by themselves: once nothing above holds them they are listed for a tick.
// Only what all its jobs have positively let go of, and what no job on hold could have made, follows its own rule.

// The least settled of the jobs an item's record names (null: it names none).
export function jobsState(jobs: readonly string[], ask: ((job: string, topic?: boolean) => JobSeen) | undefined, more = false, topic = false): JobSeen | null {
  if (!ask || (!jobs.length && !more)) return null
  const rank: Record<JobSeen, number> = { open: 5, held: 4, unknown: 3, left: 2, ended: 1 }
  let worst: JobSeen = more ? 'unknown' : 'ended'
  for (const j of jobs) {
    const s = ask(j, topic)
    if (rank[s] > rank[worst]) worst = s
  }
  return worst
}

// The same for one item, with what the record wrote down when its jobs ended (`jobsEnded`: every job it names had
// finished then, and none has written there since). A job Evani.App can no longer find, or whose thread has left the
// list of threads, then still reads as finished: that is what the stamp is for, so such a thing is decided without
// the list of threads. A job that is unfinished or on hold NOW always wins over the stamp (it was picked back up).
export function jobsStateOf(it: Pick<DiskItem, 'job' | 'jobs' | 'jobsMore' | 'jobsEnded'>, ask: ((job: string, topic?: boolean) => JobSeen) | undefined, topic = false): JobSeen | null {
  const s = jobsState(it.jobs ?? (it.job ? [it.job] : []), ask, it.jobsMore, topic)
  return it.jobsEnded && !it.jobsMore && (s === 'left' || s === 'unknown') ? 'ended' : s
}

// Why something a list offered may not go by itself NOW, by its jobs as they stand at this moment (null: its jobs
// let it go). The same questions sortItems below asks at the look, asked again right before it goes. Found by the
// final look (12 Nov 2026, F5): the owner's press read every project's jobs again before it removed (its check can
// take minutes), but only working copies and things outside were then asked again, so a temp item whose job had been
// picked back up, or put on hold, since the look went with the rest. `it`: as the list has it (the jobs the look
// named for it). Without all three questions nothing goes. (A job's notes never go by themselves at all.)
// `ticked`: the owner ticked it himself. Then only what its own job needs again keeps it (that job is unfinished or
// on hold now, or such a job works in it: what a fresh check would list as "still needed"); whether a job on hold
// could have made it is the very question his tick answers.
export const JOBS_CANT_ASK_WHY = 'Who still needs it can’t be asked here'
// `ticked` 'waited': the sweep, for something whose hold has run out (its job can no longer be found, and it has not
// changed for HOLD_DAYS; the look gave it the firm verdict Safe to delete). The wait answers what a tick answers for
// a job that can't be found; a job that can still be finished and was working then, and jobs that can't be read,
// keep it as they do without a tick.
export function jobsRefusal(it: DiskItem, c: Pick<SortContext, 'jobState' | 'jobUses' | 'jobAround'> & { now?: number }, ticked: boolean | 'waited' = false): string | null {
  if (ticked !== true && (!c.jobState || !c.jobUses || !c.jobAround)) return JOBS_CANT_ASK_WHY
  const state = jobsStateOf(it, c.jobState)
  if (state === 'open') return JOB_WHY
  // (A paused or stopped job's Cargo build folder, idle three days: only rebuild time is lost. diskBuildCore.ts.)
  if (state === 'held' && !(it.rebuild === 'cargo' && c.now !== undefined && cargoHeldGoes(it.newest, c.now))) return JOB_HELD_WHY
  if (state === 'held') return c.jobUses?.(it.path) ? JOB_USES_WHY : null
  if (c.jobUses?.(it.path)) return JOB_USES_WHY
  if (ticked === true || !c.jobAround) return null
  // (What a note can only vouch for by its time: everything but a working copy and an older version, as in sortItems.)
  const timed = it.cls !== 'copy' && it.source !== 'version'
  if (state === 'ended' && !timed) return null
  const around = [c.jobAround(it.newest, it.path)]
  if (timed) around.push(c.jobAround(it.made ?? 0, it.path, it.newest))
  if (around.includes('unknown')) return JOBS_UNREAD_WHY
  if (ticked === 'waited') return around.includes('some') ? JOB_AROUND_WHY : null
  if (state === 'left') return JOB_LEFT_WHY
  if (state === 'unknown') return JOB_UNKNOWN_WHY
  if (around.includes('some')) return JOB_AROUND_WHY
  if (around.includes('left')) return JOB_AROUND_LEFT_WHY
  if (around.includes('early')) return JOBS_EARLY_WHY
  return null
}

// A folder that is, or holds, another folder with a check of its own (a working copy git lists for a project, another
// project's folder), or that sits inside one nested in this folder, is never removed as a temp file, a build or a
// leftover: a working copy goes only by its own rule (all its work merged, nothing unsaved: diskCopiesCore.ts), and
// another project's files are judged by that project's jobs. Found by the second safety check (11 Nov 2026): a
// working copy made inside `.evani/tmp/<name>/`, or one level down in a work-folder item, went by age with the
// changes in it that were not committed. `allowed`: the folders that may be cleaned (real paths).
export const OTHER_ROOT_WHY = 'Holds, or is inside, a working copy or another project’s folder, which has its own check: it never goes as a temp file'
export function otherRootAt(abs: string, realRoot: string, allowed: readonly string[] | null | undefined): boolean {
  if (!allowed?.length) return false
  const key = sizeKey(abs)
  const own = sizeKey(realRoot)
  const under = (parent: string, child: string): boolean => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
  for (const r of allowed) {
    const k = sizeKey(r)
    if (k === own) continue
    if (k === key || under(key, k)) return true // it is, or holds, that folder
    if (under(own, k) && under(k, key)) return true // it is inside that folder, which is inside this one
  }
  return false
}
// A folder whose `.git` is a file: a working copy linked to a git project somewhere (whether or not Evani.App knows
// that project). It may hold changes that are not committed, so it is never removed as a temp file either.
export const LINKED_COPY_WHY = 'A working copy of a git project (it may hold work that is not committed): it never goes as a temp file'
export function isLinkedCopy(abs: string): boolean {
  try {
    return fs.lstatSync(path.join(abs, '.git')).isFile()
  } catch {
    return false
  }
}

// When a file or folder was made here: the creation time its file system keeps (0: it keeps none, so not known).
// Nothing can be put in a folder before the folder is there, so this is the earliest moment anything in it arrived.
// `moved`: when it was last moved or renamed, from the change time the file system keeps (NTFS and POSIX both move it
// on a rename): something moved in on the same drive keeps both its creation time and its date, so it read as old as
// its source the day it arrived (second safety check, S9). It only ever makes a thing newer, never older: `made`
// stays the creation time. A plain number is `made` alone (the disk tests' fixtures: tests/diskFixtureDates.mjs).
export type Born = number | { made: number; moved?: number }
export const bornOf = (st: fs.Stats, _abs?: string): Born => ({ made: st.birthtimeMs, moved: st.ctimeMs })

// What a note in the record vouches for (the rule: SAFE-26; docs/disk-cleanup.md, "The second check", S3). A note
// carries two times: `since` (the place's first note) and `at` (its last). A thing is covered when `made` is no
// earlier than `since` and `newest` no later than `at` plus RECORD_SAME_MS (one maker's writing is noted at most
// once a day), each with an hour's margin. Why: one note of a shared folder by a job that had since finished let a
// paused job's files in it go on the timer (second safety check, 11 Nov 2026).
export const NOTE_MARGIN_MS = 3_600_000
export function noteCovers(note: Pick<MadeEntry, 'at' | 'since'>, made: number, newest: number): boolean {
  if (!(made > 0) || !(newest > 0)) return false // when it was made isn't known
  return made >= (note.since ?? note.at) - NOTE_MARGIN_MS && newest <= note.at + RECORD_SAME_MS + NOTE_MARGIN_MS
}

export function sortItems(items: DiskItem[], c: SortContext): void {
  for (const it of items) runNow(sortSteps(it, c))
}

// The same, handing the main process back every few milliseconds. Each item costs a real-path look and a `.git` look
// on disk (containRefusal, isLinkedCopy): with thousands of items in one go that held Evani.App's main process for
// tens of seconds (43.5 s in the owner's health log, 12 Nov 2026), so every window call, the Disk clean-up tab's
// included, waited. The decisions are exactly sortItems's.
export const SORT_SLICE_MS = 12
// The holds it asks (the chat embeds' and the kept pictures': reading their stores, looking through an item for an
// older note's file) are asked a step at a time too (pacedCore.ts), so one ask never holds it either (the owner's health
// log, 28 Nov 2026: one ask read the whole kept-pictures store for 113 s, another looked through 100,000 entries).
export async function sortItemsYielding(items: DiskItem[], c: SortContext, sliceMs = SORT_SLICE_MS): Promise<void> {
  await keptHoldsRead() // (the kept pictures' hold reads its store here, so the asks below needn't hold the program up)
  await runPaced(sortAllSteps(items, c), sliceMs)
}

function* sortAllSteps(items: DiskItem[], c: SortContext): Paced<void> {
  for (const it of items) {
    yield
    yield* sortSteps(it, c)
  }
}

// One item's sorting, a step at a time (pacedCore.ts): its decisions are the same however it is run.
function* sortSteps(it: DiskItem, c: SortContext): Paced<void> {
  const env = c.env ?? process.env
  {
    const hit = c.lookup ? c.lookup(it.path) : c.made?.size ? madeFor(c.made, c.realRoot, it.path, env) : null
    const byPlace = placeCategory({ id: it.id, cls: it.cls, source: it.source, lineage: it.lineage }, { engines: c.engines })
    // What the scan saw for itself (a job's notes, a test run's own folder) wins over the note of the folder it is in.
    const seen = it.category === 'job-notes' || it.category === 'test-scratch' ? it.category : null
    // What a note can only vouch for by its time: everything but a working copy (kept by what it holds: its own
    // rule, diskCopiesCore.ts) and an older version (never removed by a rule of this kind).
    const timed = it.cls !== 'copy' && it.source !== 'version'
    const vouched = !!hit && (!timed || noteCovers(hit, it.made ?? 0, it.newest))
    if (hit) {
      if (vouched) {
        // The record names who made it; its category counts when it is one of this kind's (else its place decides).
        it.origin = 'record'
        it.category = isCategoryId(hit.category) && categoryInfo(hit.category).cls === it.cls ? hit.category : byPlace.category
        if (hit.by) it.creator = hit.by
        if (hit.purpose) it.purpose = hit.purpose
      } else {
        // In a noted place, but from before its first note or changed after its last: told by its place alone, so it
        // never goes on the timer. The jobs the note names still count below: while one is unsettled, it stays.
        it.origin = byPlace.origin
        it.category = byPlace.category
      }
      if (hit.job) it.job = hit.job
      const jobs = hit.jobs?.length ? hit.jobs : hit.job ? [hit.job] : []
      if (jobs.length > 1 || hit.more) it.jobs = jobs
      if (hit.more) it.jobsMore = true
      // (What the record wrote down when its jobs ended: read only for what the note vouches for.)
      if (vouched && hit.end?.how === 'finished' && !hit.more) it.jobsEnded = true
      else delete it.jobsEnded
    } else {
      it.origin = byPlace.origin
      it.category = byPlace.category
      delete it.jobsEnded
      // No note of it (it is from before the record, or nobody noted it): the jobs whose own lists of the files they
      // wrote name it, or something in it, count as its jobs. That only ever holds more: while one of them is
      // unsettled it stays, as below. It never lets anything go by itself: 'jobs' is not an origin the timer or the
      // owner's press accept (shared/diskRetention.ts autoRemovable, ownerCheckRemovable).
      const linked = c.jobsOf?.(it.path) ?? []
      if (linked.length) {
        it.job = linked[linked.length - 1]
        if (linked.length > 1) it.jobs = [...linked]
        if (it.origin === 'none') it.origin = 'jobs'
      }
    }
    if (seen) it.category = seen
    // (A working copy is itself one of the allowed folders; everything else must be inside one.)
    if (c.allowed && containRefusal(it.path, c.allowed, {}, { self: it.cls === 'copy' })) {
      it.listOnly = true
      it.deletable = false
      it.why = OUTSIDE_WHY
      delete it.verdict
      delete it.tickOnly
      return
    }
    // Never as a temp file, a build or a leftover: a working copy, a folder holding one, another project's folder.
    if (it.cls !== 'copy' && it.deletable) {
      const why = otherRootAt(it.path, c.realRoot, c.allowed) ? OTHER_ROOT_WHY : it.kind === 'dir' && isLinkedCopy(it.path) ? LINKED_COPY_WHY : null
      if (why) {
        it.deletable = false
        it.why = why
      }
    }
    // A finished job's throwaway files go when the job is finished (JOB_DONE_WHY above): only what the record vouches
    // for, when every job it names is positively settled, in a kind that is thrown away at job end (never a job's
    // notes, a test run's own folder, or anything outside Evani.App's folders). Everything below is still asked of
    // it: does a job work in it, and was a job on hold working while it was there.
    if (it.deletable && !it.expired && !it.partial && vouched && it.origin === 'record' && it.cls !== 'external' && it.category !== 'test-scratch' && lifeOf(it.category) === 'job-end') {
      const named = it.jobs ?? (it.job ? [it.job] : [])
      if (named.length && jobsStateOf(it, c.jobState) === 'ended') {
        if (c.now - it.newest >= JOB_END_QUIET_MS) {
          it.expired = true
          it.why = JOB_DONE_WHY
        } else it.why = JOB_END_SOON_WHY
      }
    }
    if (it.deletable && it.expired) {
      const notes = it.category === 'job-notes'
      const stay = (why: string) => {
        it.deletable = false
        it.why = why
      }
      const ask = (why: string) => {
        it.tickOnly = true
        it.why = it.why ? `${it.why}. ${why}` : why
      }
      const jobs = it.jobs ?? (it.job ? [it.job] : [])
      let shown: string | null = null
      // (A job's notes keep their own days whatever the record's end stamp says: later work on their topic reads them.)
      const state = notes ? jobsState(jobs, c.jobState, it.jobsMore) : jobsStateOf(it, c.jobState)
      if (state === 'open') stay(JOB_WHY)
      else if (state === 'held') stay(JOB_HELD_WHY)
      else if (notes && state === 'ended' && jobsState(jobs, c.jobState, false, true) !== 'ended') stay(JOB_TOPIC_WHY)
      else if (c.jobUses?.(it.path)) stay(JOB_USES_WHY)
      // Shown in the orchestrator's chat (chatEmbedsCore.ts, the chat embeds' hold): kept for as long as the chat is kept.
      // Shown by a helper's thread with no copy kept (keptHoldCore.ts, the kept pictures' hold): it stays too.
      else if ((shown = yield* shownHoldSteps(it.path))) stay(shown)
      else if (state !== 'ended' || timed) {
        // Could a job on hold have made it, or part of it? Asked when no job on its record is positively settled
        // and, for everything a note can't vouch for piece by piece, even when they all are: the note names who
        // wrote in its folder, never who else did. Asked about its newest change (and the moment it was noted, when
        // no settled job is named), and about its whole time there, from when it was made to that change.
        const settled = state === 'ended'
        const times = [it.newest, settled ? 0 : (hit?.at ?? 0)].filter((t) => t > 0)
        const around = c.jobAround ? times.map((t) => c.jobAround!(t, it.path)) : []
        if (c.jobAround && timed) around.push(c.jobAround(it.made ?? 0, it.path, it.newest))
        // (A job's notes are not even offered while a job that can still be settled may need them: they are small,
        // and later work reads them.)
        const hold = (why: string): void => (notes ? stay(why.replace(': tick it yourself to remove it', '')) : ask(why))
        if (around.includes('unknown')) hold(JOBS_UNREAD_WHY)
        else if (state === 'left') ask(JOB_LEFT_WHY)
        else if (state === 'unknown') ask(JOB_UNKNOWN_WHY)
        else if (around.includes('some')) hold(vouched && settled ? JOB_AROUND_NOTED_WHY : JOB_AROUND_WHY)
        else if (around.includes('left')) ask(JOB_AROUND_LEFT_WHY)
        else if (around.includes('early')) ask(JOBS_EARLY_WHY)
      }
      if (notes && it.deletable && !it.tickOnly) ask(NOTES_TICK_WHY)
    }
    if (!reclaimable(it)) delete it.tickOnly
    it.verdict = it.tickOnly ? 'unknown' : verdictOf(it.origin, reclaimable(it))
  }
}

export const groupsOf = (items: readonly DiskItem[]) => groupTotals(items.filter((i) => !i.listOnly))

export async function finishProject(prep: PreparedScan, settings: DiskSettings, sizes: Map<string, DirSize> | null = null): Promise<DiskScan> {
  // The final verdict uses this module's job checks. Load it before the
  // scan starts, so both checks still run together on the same results.
  const { firmUp, pressGate } = await import('./diskFirmCore')
  const { projectId, realRoot, started, now, budget, git, gitBroken, running, found } = prep
  // Measure each, then decide.
  const items: DiskItem[] = []
  const live = new Map<string, boolean>()
  const testRuns = new Map<string, boolean>() // a job's folder -> a test run left its marker in it
  const gitIn = new Set<DiskItem>() // the ones holding a `.git` somewhere inside
  for (const f of found) {
    const abs = path.join(realRoot, ...f.rel.split('/'))
    const pre = sizes?.get(sizeKey(abs))
    const m: Measure =
      pre && !pre.partial && !pre.link && !pre.missing
        ? { bytes: pre.alloc, files: pre.files, newest: pre.newest, partial: false, hasGit: pre.git, link: false }
        : await measure(abs, budget)
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(abs)
    } catch {
      continue // gone meanwhile
    }
    const kind: 'dir' | 'file' = st.isDirectory() ? 'dir' : 'file'
    // A reference picture, a folder of them or a folder holding one is never listed at all, not even as Keep (SAFE-49).
    if (isReferencePath(f.rel, kind === 'dir') || holdsReferencePlace(f.rel) || (kind === 'dir' && !st.isSymbolicLink() && (await holdsReferenceInside(abs)))) continue
    // When it arrived here counts as a change too: something copied in keeps its source's dates, so its dates alone
    // can say "months old" the minute it lands (found by the second safety check, 11 Nov 2026).
    const arrived = (prep.born ?? bornOf)(st, abs)
    const born = typeof arrived === 'number' ? arrived : arrived.made
    const moved = typeof arrived === 'number' ? 0 : (arrived.moved ?? 0)
    const known = Number.isFinite(born) && born > 0
    const newest = Math.max(m.newest, known ? born : 0, Number.isFinite(moved) && moved > 0 ? moved : 0)
    if (f.live) live.set(f.rel, true)
    items.push({ id: f.rel, path: abs, cls: f.cls, source: f.source, kind, bytes: m.bytes, files: m.files, newest, made: known ? born : 0, expired: false, deletable: true, why: '', ...(m.partial ? { partial: true } : {}) })
    const blocked = await blockReason(realRoot, f.rel, abs, m, git, gitBroken, running)
    const it = items[items.length - 1]
    // In Evani.App's own work folder: a Cargo build folder, told by proof (diskBuildCore.ts cargoBuildKind).
    if (prep.place === 'work' && f.source === 'work' && kind === 'dir' && !m.link) {
      const ck = cargoBuildKind(abs)
      if (ck) it.rebuild = ck
    }
    if (m.hasGit) { gitIn.add(it); it.hadGit = true }
    if (f.cls === 'keep') {
      it.deletable = false
      it.why = 'Marked to keep'
    } else if (f.newestMonitor) {
      it.deletable = false
      it.why = 'The newest Monitor report'
    } else if (blocked) {
      it.deletable = false
      it.why = blocked
    } else if (f.source === 'legacy' && m.hasGit) {
      it.deletable = false
      it.why = 'Holds a separate git project'
    }
    // In a job's own folder (`.evani/tmp/<name>/`, an older `.evani-tmp-<name>/`): a test run's folder is told by the
    // file the run left in it, a job's notes by what they are (small, and not plainly bulk). Never by a name.
    if (f.source === 'tagged' && f.cls === 'tmp' && !prep.place) {
      const parts = f.rel.split('/')
      const tagAt = parts.findIndex((p) => tagOf(p))
      const holder = evaniPathOf(parts) ? (parts.length > 3 ? parts.slice(0, 3) : null) : tagAt >= 0 && tagAt < parts.length - 1 ? parts.slice(0, tagAt + 1) : null
      const key = holder?.join('/') ?? ''
      if (holder && !testRuns.has(key)) testRuns.set(key, fs.existsSync(path.join(realRoot, ...holder, TEST_RUN_MARKER)))
      if (holder && testRuns.get(key)) it.category = 'test-scratch'
      else if (looksLikeNotes({ kind, name: parts[parts.length - 1], bytes: m.bytes, files: m.files, hasGit: m.hasGit, partial: m.partial })) it.category = 'job-notes'
    }
  }

  // Age, or for builds the newest few of each family.
  const families = new Map<string, DiskItem[]>()
  for (const f of found) if (f.cls === 'build') {
    const it = items.find((i) => i.id === f.rel)
    if (!it) continue
    const k = `${f.source}:${f.family ?? ''}`
    families.set(k, [...(families.get(k) ?? []), it])
  }
  for (const it of items) {
    if (it.cls === 'keep') continue
    if (it.cls === 'build') continue
    const age = now - it.newest
    // A test run's own temp folder goes with its run; one left by a killed run, once nobody touched it for a day.
    const perRun = prep.place === 'work' && it.id.toLowerCase().startsWith(`${TEST_TMP_DIR}/`)
    const notes = it.category === 'job-notes'
    // (A Cargo build folder in the work folder: six hours idle; diskBuildCore.ts.)
    const cargo = it.rebuild === 'cargo'
    it.expired = !it.partial && age >= (perRun ? 86_400_000 : notes ? NOTE_KEEP_DAYS * 86_400_000 : cargo ? CARGO_IDLE_MS : lifetimeMs(it.cls, settings, it.bytes, it.id))
    if (cargo && !it.why) it.why = it.expired ? CARGO_WHY.idle : CARGO_WHY.recent
    if (perRun && !it.why) it.why = it.expired ? 'A test run’s temp folder, left behind and not touched for over a day' : 'A test run’s temp folder, still in use or new'
    if (notes && !it.why) it.why = it.expired ? `A job’s notes, logs or results, not changed for over ${NOTE_KEEP_DAYS} days` : NOTES_KEPT_WHY
    if (!it.why) it.why = it.expired ? (it.id.startsWith('.vibedeck/monitor/') ? 'An old Monitor report, over a week old' : isProgressPath(it.id) ? `Progress screenshots, none added for ${progressLifetimeDays(settings.shotDays)} days` : expiredWhy(it.cls, settings, it.bytes)) : isProgressPath(it.id) ? 'Progress screenshots, shown in the Viewer' : 'Still in use or new'
  }
  // Engine packs are newer by version, not by when their folder last changed.
  const enginePlace = isEnginePlace(realRoot)
  const orderOf = (i: DiskItem): number => {
    if (!enginePlace) return i.newest
    const v = packFolderOf(i.id)?.version.split('.').map(Number) ?? [0, 0, 0]
    return v[0] * 1e12 + v[1] * 1e6 + v[2]
  }
  for (const list of families.values()) {
    const keep = buildKeepers(list.map((i) => ({ id: i.id, newest: orderOf(i), live: live.get(i.id) })), settings.keepBuilds)
    const liveId = [...keep][0]
    // Which build is live is only known when one carries the marker; without it the newest is a guess, so an older
    // build then waits for a tick (an engine pack's own marker and rules are unchanged).
    const marked = enginePlace || list.some((i) => live.get(i.id))
    for (const it of list) {
      it.expired = !it.partial && !keep.has(it.id)
      if (!it.why) it.why = it.expired ? `Older than the live build and the newest ${settings.keepBuilds}` : it.id === liveId ? 'The live build' : `One of the newest ${settings.keepBuilds} builds`
      if (it.expired && it.deletable && !marked) {
        it.tickOnly = true
        it.why = `Older than the newest ${1 + settings.keepBuilds} builds, but nothing marks which build is live: tick it yourself to remove it`
      }
    }
  }
  for (const it of items) if (it.partial && it.deletable) {
    it.deletable = false
    it.why = 'Too big to measure in one go; check again'
  }
  // The engines folder's words: engines, not builds; a kept one is a game's.
  if (enginePlace)
    for (const it of items) {
      it.why = it.why
        .replace('Marked to keep', 'A game still uses this engine')
        .replace('The live build', 'The engine in use now')
        .replace(/builds?\b/g, (w) => (w === 'build' ? 'engine' : 'engines'))
    }

  // What each one is, who made it and whether it is still needed.
  const owners = prep.owners
  const records = new Map<string, Map<string, MadeEntry>>()
  const workLookup = (abs: string): MadeEntry | null => {
    const owner = owners?.get(path.relative(realRoot, abs).split(path.sep)[0]?.toLowerCase() ?? '')
    if (!owner) return null
    if (!records.has(owner)) records.set(owner, readMade(owner))
    return madeFor(records.get(owner)!, owner, abs, prep.env ?? process.env)
  }
  await sortItemsYielding(items, { realRoot, made: prep.made, now, engines: enginePlace, allowed: prep.allowed, jobState: prep.jobState, jobUses: prep.jobUses, jobAround: prep.jobAround, jobsOf: prep.jobsOf, env: prep.env, ...(prep.place === 'work' ? { lookup: workLookup } : {}) })

  // A git project inside something that would go (the final look, 12 Nov 2026: cloneKeepCore.ts). A working copy of
  // a git project anywhere in it: it never goes as a temp file (only its own top was looked at before). A clone
  // holding work that is in no other place (something not committed, a commit no other repository has): it waits for
  // a tick. Asked only of what would otherwise go; never of a test run's own folder (its fixtures are the run's).
  for (const it of items) {
    if (!gitIn.has(it) || it.kind !== 'dir' || it.cls === 'copy' || it.category === 'test-scratch' || !reclaimable(it)) continue
    const owner = prep.place === 'work' ? owners?.get(path.relative(realRoot, it.path).split(path.sep)[0]?.toLowerCase() ?? '') : realRoot
    const held = await gitWorkIn(it.path, { others: owner ? [owner] : [], ask: !it.tickOnly })
    if (!held) continue
    if (held.linked) {
      it.deletable = false
      it.why = held.why
      delete it.tickOnly
      it.verdict = verdictOf(it.origin ?? 'none', false)
    } else {
      it.tickOnly = true
      it.why = it.why ? `${it.why}. ${held.why}` : held.why
      it.verdict = 'unknown'
    }
  }

  // Cargo build folders in the work folder (Fable's aggressive plan, the owner's yes of 20 Nov 2026): a paused or
  // stopped job's one goes after three days idle (only rebuild time is lost); one a build is using now (Cargo's lock is
  // held) stays; one that holds anything besides Cargo's own entries waits for a tick.
  for (const it of items) cargoRule(it, now, running, prep.jobUses)

  // Each one's firm verdict: Safe to delete, Keep (with what keeps it and when that ends) or Not Evani's, left alone.
  firmUp(items, { now, settings })
  // (One rulebook: Safe to delete only what the press's own look before it deletes would let go: diskFirmCore.ts pressGate.)
  pressGate(items, { jobState: prep.jobState, jobUses: prep.jobUses, jobAround: prep.jobAround, now }, { now, settings })
  items.sort((a, b) => Number(reclaimable(b)) - Number(reclaimable(a)) || b.bytes - a.bytes)
  return { id: randomUUID(), projectId, root: realRoot, at: now, ms: Date.now() - started, git: !!git, truncated: budget.hit, items, ...totals(items), groups: groupsOf(items) }
}

// The Cargo rules above, for one item (also asked again right before it goes: deleteItems). `running` null: the
// programs couldn't be listed, so nothing goes.
export function cargoRule(it: DiskItem, now: number, running: readonly string[] | null, jobUses?: (abs: string) => boolean): void {
  if (!it.rebuild || it.listOnly) return
  if (it.rebuild === 'cargo' && !it.deletable && it.why === JOB_HELD_WHY && it.expired && !it.partial && cargoHeldGoes(it.newest, now) && !jobUses?.(it.path)) {
    it.deletable = true
    it.why = CARGO_WHY.held
  }
  if (reclaimable(it) && running && cargoBusy(it.path)) {
    it.deletable = false
    it.why = CARGO_WHY.busy
  }
  if (it.rebuild === 'mixed' && reclaimable(it) && !it.tickOnly) {
    it.tickOnly = true
    it.why = CARGO_WHY.mixed
  }
  if (!reclaimable(it)) delete it.tickOnly
  it.verdict = it.tickOnly ? 'unknown' : verdictOf(it.origin ?? 'none', reclaimable(it))
}

function expiredWhy(cls: RetentionClass, s: DiskSettings, bytes = 0): string {
  if (cls === 'shot') return `Older than ${s.shotDays} day${s.shotDays === 1 ? '' : 's'}`
  if (cls === 'tmp' && bytes >= BIG_TMP_BYTES) return 'A big test copy, not touched for over a day'
  if (cls === 'cache') return 'Not used for over a week; tools rebuild it when needed'
  if (cls === 'tmp') return `Not used for over ${TMP_DAYS} days`
  return 'Not used for over a week'
}

// Listed, never offered: a running program uses it (the all-projects view counts these).
export const IN_USE_WHY = 'In use by a running program'
export const WALLPAPER_WHY = 'Your desktop background'

// Why one path may not be deleted now, or null.
async function blockReason(realRoot: string, rel: string, abs: string, m: { link: boolean }, git: GitFacts | null, gitBroken: boolean, running: string[] | null): Promise<string | null> {
  const prot = protectedReason(rel)
  if (prot) return prot
  if (m.link) return 'A shortcut to another place (never followed)'
  try {
    const real = await fs.promises.realpath(abs)
    if (!sameDisk(real, abs) || !inside(realRoot, real)) return 'Reached through a shortcut to another place'
  } catch {
    return 'Can’t be read'
  }
  if (gitBroken) return 'Git couldn’t be read, so nothing is offered'
  if (git && (git.tracked.has(rel) || git.trackedDirs.has(rel))) return 'Saved in git'
  if (running && inUse(abs, running)) return inUse(abs, running.filter(isWallpaperLine)) ? WALLPAPER_WHY : IN_USE_WHY
  if (running && inUseAbove(abs, realRoot, running)) return IN_USE_WHY
  return null
}

// ---- Deleting (only what a confirmed preview listed) ----

export type { DeleteResult }

// May this path be deleted at all, by its name alone? Inside a tagged folder (not the folder
// itself, never a keep one), or an untagged leftover of a known kind that git ignores.
function deletableByName(rel: string, isDir: boolean, git: GitFacts | null): boolean {
  const cls = appAreaClassOf(rel)
  if (cls) return cls === 'shot' ? !isDir : isDir // a picture file, or a Monitor report folder
  const parts = rel.split('/')
  const ev = evaniPathOf(parts)
  if (ev) return ev.containerLength === 2 ? !isDir : parts.length > 3 // inside .evani/tmp/<name>, or a loose file
  if (parts[0].toLowerCase() === EVANI_DIR) return false // the rest of .evani (the root, tmp/, shots/, the engine’s own files) is never cleaned
  const i = parts.findIndex((p) => tagOf(p))
  if (i >= 0) return i < parts.length - 1 && tagOf(parts[i]) !== 'keep'
  if (!git) return false
  const ignored = git.ignored.some((e) => e.rel === rel || rel.startsWith(`${e.rel}/`))
  return ignored && legacyClassOf(rel, isDir) !== null
}

export const CHANGED_SINCE_WHY = 'Changed since the check: check again'
const CHANGED_SLACK_MS = 2_000 // (the two walks read a date to different precision)

// `notes`: the list of what was removed (diskRemovedCore.ts). Each thing is written down right before it goes; one
// that can't be written down stays, unless the owner ticked it himself.
// `auto`: the removal is Evani.App's own (the timer, a job's end, the sweep, the screenshot clear-out), not the owner's
// own tick or his press of "Check and remove what can go" (his word since 7 Dec 2026, diskCleanCore.ts removePicked):
// anything in the project's `.evani/shots` then stays, whoever picked it (AUTO_SHOTS_WHY; the owner's rule of 22 Nov 2026).
export const AUTO_SHOTS_WHY = 'Screenshots in .evani/shots are never removed by themselves: tick them yourself to remove them'
// How many top-level items are worked on at once (each through all its checks; the disk is bounded by the shared gate).
const ITEMS_AT_ONCE = 4
// `hooks`: progress and a stop between items (diskRemoveHooks.ts). `parallel`: items at once (default 4; 1 is the old order).
export async function deleteItems(root: string, ids: readonly string[], o: ScanDeps & { log?: (line: string) => void; notes?: RemovalNotes; auto?: boolean; hooks?: RemoveHooks; parallel?: number } = {}): Promise<DeleteResult> {
  const result: DeleteResult = watched({ deleted: [], skipped: [], freed: 0 }, o.hooks)
  const skipAll = (why: string) => {
    for (const id of ids) result.skipped.push({ id, why })
    return result
  }
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(root)
  } catch {
    return skipAll('The project folder can’t be found')
  }
  let git: GitFacts | null
  try {
    git = await (o.git ?? readGitFacts)(realRoot)
  } catch {
    return skipAll('Git couldn’t be read, so nothing was deleted')
  }
  const running = await (o.running ?? listRunning)().catch(() => null)
  if (!running) return skipAll('Couldn’t check which programs are running, so nothing was deleted')
  const budget: Budget = { deadline: Date.now() + 10 * 60_000, left: Number.MAX_SAFE_INTEGER, hit: false }
  await keptHoldsRead() // (the kept pictures' hold reads its store first; each removal below asks it)
  // The folders that may be cleaned: this one, unless the caller names them all (diskContainCore.ts).
  const allowed = o.allowed ?? [realRoot]
  const workPlace = isWorkPlace(realRoot, o)
  const owners = workPlace ? workOwners(o) : null
  const cleaned = new Map<string, string[]>() // the record it is on -> what was deleted

  // One top-level item: every check it ever had, then its removal. (Run several at a time below: each item still passes
  // all of them before it is touched; the bound on the disk is the shared gate in fastRemoveCore.ts.)
  const one = async (raw: string): Promise<void> => {
    const id = slash(String(raw)).replace(/^\/+|\/+$/g, '')
    started(o.hooks, id)
    const abs = path.resolve(realRoot, ...id.split('/'))
    if (!id || !inside(realRoot, abs) || id.split('/').some((p) => p === '..' || p === '.')) {
      result.skipped.push({ id, why: 'Outside the project folder' })
      return
    }
    // A reference picture, its place or a folder its place is in: refused and logged, whoever asked (SAFE-49).
    if (isReferencePath(id) || holdsReferencePlace(id)) {
      result.skipped.push({ id, why: REFERENCE_WHY })
      referenceLog(`[disk clean-up] refused to remove a reference picture: ${abs}`)
      o.log?.(`disk clean-up: refused ${id}: ${REFERENCE_WHY}`)
      return
    }
    if (o.auto && isProjectShotsPath(id)) {
      result.skipped.push({ id, why: AUTO_SHOTS_WHY })
      return
    }
    // Its real location must be inside a folder Evani.App may clean: `..`, a link or a junction out is refused.
    const out = containRefusal(abs, allowed)
    if (out) {
      result.skipped.push({ id, why: out })
      return
    }
    // A working copy, a folder that holds one, or another project's folder: never removed here (asked again now, so
    // a copy added since the check counts too).
    const other = otherRootAt(abs, realRoot, allowed) ? OTHER_ROOT_WHY : isLinkedCopy(abs) ? LINKED_COPY_WHY : null
    if (other) {
      result.skipped.push({ id, why: other })
      return
    }
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(abs)
    } catch {
      result.skipped.push({ id, why: 'Already gone' })
      return
    }
    // The chat embeds' hold (chatEmbedsCore.ts): something shown in the orchestrator's chat stays while the chat is kept.
    // The kept pictures' hold (keptHoldCore.ts): a file a helper's thread shows that Evani.App has no copy of stays.
    const shown = await runPaced(shownHoldSteps(abs))
    if (shown) {
      result.skipped.push({ id, why: shown })
      return
    }
    // The engines folder: a whole build-class pack, never a kept one, never the live one, nothing inside one.
    const enginePack = isEnginePlace(realRoot)
    // The work folder: one `<checkout>/<name>` or `test-tmp/<run>`, never a working copy, a clone or Evani.App's own task copies.
    const kept = workPlace ? workKept(id) : null
    if (kept !== null) {
      result.skipped.push({ id, why: kept })
      return
    }
    const perRun = id.split('/')[0].toLowerCase() === TEST_TMP_DIR
    const workItem = workPlace && id.split('/').length === 2 && (perRun || (!WORK_SKIP.has(id.split('/')[1].toLowerCase()) && !neverByName(id.split('/')[1]))) && !(st.isDirectory() && fs.existsSync(path.join(abs, '.git')))
    if (workPlace ? !workItem : enginePack ? !(st.isDirectory() && !id.includes('/') && packFolderOf(id)?.cls === 'build' && !fs.existsSync(path.join(abs, PACK_LIVE_MARKER))) : !deletableByName(id, st.isDirectory(), git)) {
      result.skipped.push({ id, why: workPlace ? 'Not a work folder Evani.App may remove' : enginePack ? 'Not an old engine Evani.App may remove' : 'Not something Evani.App cleans' })
      return
    }
    if (appAreaClassOf(id) === 'tmp' && (await newestMonitorPacket(realRoot)) === id.split('/').pop()) {
      result.skipped.push({ id, why: 'The newest Monitor report' })
      return
    }
    const why = st.isSymbolicLink() ? 'A shortcut to another place (never followed)' : await blockReason(realRoot, id, abs, { link: false }, git, false, running)
    if (why) {
      result.skipped.push({ id, why })
      return
    }
    const m = await measure(abs, budget)
    if (/^\.evani\/tmp\/[^/]+\//i.test(id) && !await scratchContainer(path.join(realRoot, ...id.split('/').slice(0, 3)))) {
      result.skipped.push({ id, why: 'The containing folder is a repository, build or unverifiable scratch folder' })
      return
    }
    // Written, added to or made again since the list it was picked from was made: it stays (that list no longer
    // describes it; the next check does).
    const seenAt = o.asOf?.get(id)
    if (seenAt !== undefined && m.newest > seenAt + CHANGED_SLACK_MS) {
      result.skipped.push({ id, why: CHANGED_SINCE_WHY })
      return
    }
    // A Cargo build folder a build is using now (its lock is held): it stays (diskBuildCore.ts).
    const cache = st.isDirectory() && !!cargoBuildKind(abs)
    if (o.expectedCaches?.has(id) && !cache) {
      result.skipped.push({ id, why: 'The build cache no longer has the layout that was checked' })
      return
    }
    // Legacy full scans already verify disposable clones (including work
    // areas containing a mirror of the project). Require that prior check
    // and repeat it against the original project. Completion never takes
    // Git content. A newly discovered repo or working copy always stays.
    const owner = workPlace ? owners?.get(id.split('/')[0].toLowerCase()) : realRoot
    const unsafeRepo = m.hasGit && (o.beforeScratch || (m.nestedGit && !workPlace) || !owner || !o.checkedClones?.has(id) ||
      !!await gitWorkIn(abs, { others: [owner] }).catch(() => true))
    if ((workPlace || o.beforeScratch || /^\.evani\/tmp\//i.test(id)) &&
        (m.partial || unsafeRepo || (!cache && m.nestedCargo) || (o.beforeScratch && m.links))) {
      result.skipped.push({ id, why: 'Contains a working copy, a nested build or content that could not be fully verified' })
      return
    }
    if (cache && cargoBusy(abs)) {
      result.skipped.push({ id, why: CARGO_WHY.busy })
      return
    }
    const proof = cache ? await removalCacheProof(abs, realRoot, allowed, m.newest, () => stopped(o.hooks)) : null
    if (cache && (!proof || !workPlace || m.partial || m.hasGit || !o.currentCache || !o.notes)) {
      result.skipped.push({ id, why: 'The current build contents, ownership or recovery record could not be verified' })
      return
    }
    if (o.beforeScratch && !await o.beforeScratch(id)) {
      result.skipped.push({ id, why: 'A project or job still needs this file' })
      return
    }
    // Written down first (removal is permanent): what can't be written down is not removed by itself.
    if (o.notes && !(await (o.notes.beforeAsync ? o.notes.beforeAsync(id, abs, m.bytes) : o.notes.before(id, abs, m.bytes)))) {
      result.skipped.push({ id, why: NOT_NOTED_WHY })
      return
    }
    try {
      if (proof) {
        await removeIdleCargo(abs, m.bytes, proof, async () => {
          if (!await o.currentCache!(id, abs)) return false
          const latest = await (o.running ?? listRunning)().catch(() => null)
          return !!latest && !inUse(abs, latest) && !inUseAbove(abs, realRoot, latest) && !!o.jobUses && !o.jobUses(abs) && !otherRootAt(abs, realRoot, allowed)
        }, () => stopped(o.hooks))
      } else await removeNoFollow(abs, fileStep(o.hooks))
      result.deleted.push({ id, bytes: m.bytes })
      result.freed += m.bytes
      const recordRoot = workPlace ? owners?.get(id.split('/')[0].toLowerCase()) : realRoot
      if (recordRoot) cleaned.set(recordRoot, [...(cleaned.get(recordRoot) ?? []), abs])
      o.log?.(`disk clean-up: deleted ${id} (${m.bytes} bytes)`)
    } catch (e) {
      // (A file that could not be deleted is still whole; a folder may have lost some of what was in it. Reference
      // pictures kept inside: the rest went, and is counted as freed.)
      const left = removalLeft(e, m.bytes, running)
      o.notes?.failed(id, st.isDirectory(), left.why)
      result.freed += left.freed
      result.skipped.push({ id, why: left.why, ...(left.freed ? { freed: left.freed } : {}) })
    }
  }
  // An item inside another ticked item waits until the one around it is done (then it is simply "Already gone").
  const keyOf = (raw: string) => slash(String(raw)).replace(/^\/+|\/+$/g, '').toLowerCase()
  const keys = ids.map(keyOf)
  const keySet = new Set(keys)
  const nested = (k: string) => {
    for (let at = k.lastIndexOf('/'); at > 0; at = k.lastIndexOf('/', at - 1)) if (keySet.has(k.slice(0, at))) return true
    return false
  }
  const first = ids.filter((_, i) => !nested(keys[i]))
  const later = ids.filter((_, i) => nested(keys[i]))
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < first.length && !stopped(o.hooks)) await one(first[next++])
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel ?? ITEMS_AT_ONCE, first.length)) }, lane))
  for (const raw of later) {
    if (stopped(o.hooks)) break
    await one(raw)
  }
  // (Reported in the order they were asked for, whichever finished first.)
  const place = new Map(keys.map((k, i) => [k, i]))
  const at = (id: string) => place.get(id.toLowerCase()) ?? Number.MAX_SAFE_INTEGER
  result.deleted.sort((x, y) => at(x.id) - at(y.id))
  result.skipped.sort((x, y) => at(x.id) - at(y.id))
  // What was cleaned up comes off the record of what was made (the project's, or its checkout's in the work folder):
  // each thing deleted, and the note of a folder Evani.App handed out once the clean-up has emptied it (the folder
  // itself stays for its maker to reuse; using it again notes it again).
  const env = o.env ?? process.env
  for (const [recordRoot, gone] of cleaned) {
    const made = readMade(recordRoot)
    const emptied = new Set<string>()
    for (const abs of gone) {
      const e = madeFor(made, recordRoot, path.dirname(abs), env)
      const dir = e ? resolveKey(recordRoot, e.path, env) : null
      if (dir && holdsNothing(dir)) emptied.add(dir)
    }
    forgetMade(recordRoot, [...gone, ...emptied], { env })
  }
  return result
}

// The holds other parts of Evani.App put on a file or folder: shown in the orchestrator's chat, or shown by a helper's
// thread with no copy kept. Null: nothing holds it. Asked by the check and again by every removal.
export const shownHoldNow = (abs: string) => runPaced(shownHoldSteps(abs))
function* shownHoldSteps(abs: string): Paced<string | null> {
  return (yield* chatHoldSteps(abs)) ?? (yield* keptHoldSteps(abs))
}

// Nothing is left in a folder but its own `.gitignore` (or the folder is gone).
function holdsNothing(dir: string): boolean {
  try {
    return fs.readdirSync(dir).every((n) => n === '.gitignore')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

// The newest Monitor report's folder name: the one monitor/latest names, else the newest by name.
async function newestMonitorPacket(realRoot: string): Promise<string> {
  const mon = path.join(realRoot, '.vibedeck', 'monitor')
  try {
    const latest = (await fs.promises.readFile(path.join(mon, 'latest'), 'utf8')).split(/\r?\n/)[0]?.trim() ?? ''
    if (latest && fs.existsSync(path.join(mon, latest))) return latest
  } catch {
    // No latest file.
  }
  return (await childrenOf(mon)).filter((e) => e.isDirectory() && MONITOR_PACKET.test(e.name)).map((e) => e.name).sort().pop() ?? ''
}

// Delete a file or folder without ever following a link: links are removed, never entered (fastRemoveCore.ts: many
// files at once through one shared bound; a thing that can't go is reported after everything else went).
// `onFile`: told each time one more file or folder inside it is gone (the delete job's progress); it decides nothing.
// Every removal of Disk clean-up comes here (its items, working copies, older versions, outside places, the work folder),
// so this is where reference pictures are kept whatever asked for them (SAFE-49, shared/diskRetention.ts isReferencePath):
// one named itself is refused, one inside a folder stays with the folders around it, and each is written to the log. The
// rest of the folder still goes; the item then ends as REFERENCE_KEPT ("not everything went"), never as removed.
export const REFERENCE_KEPT = 'EREFERENCE'
export const REFERENCE_INSIDE_WHY = 'The rest went; the reference pictures inside stay (Evani.App never removes reference pictures)'
let referenceLog: (line: string) => void = (line) => console.log(line)
export function setReferenceLog(fn: (line: string) => void): void {
  referenceLog = fn
}
const keepReference = (p: string, isDir: boolean): boolean => isReferencePath(p, isDir)
// (The error says what stayed: `failedPaths` the things that could not go, `keptBytes` the reference pictures kept and
// `keptPaths` where each is.)
export type RemovalError = NodeJS.ErrnoException & { failedPaths?: string[]; keptBytes?: number; keptPaths?: string[] }
// `spare`: reference pictures proven to be spare copies (diskRefSpareCore.ts: tracked and unchanged in a working copy
// being removed, with an identical copy kept in the project's main version; the owner's card answer of 7 Dec 2026,
// "Let duplicates go"). Each goes with its folder only if its bytes are still the ones proven, read right then.
// A cache never uses the working-copy remover. Its whole directory goes
// directly into a registered hold, with no permanent-delete fallback.
export async function removalCacheProof(abs: string, root: string, allowed: readonly string[] | null | undefined, newest: number, stop = () => false): Promise<CargoProof | null> {
  if (otherRootAt(abs, root, allowed) || isLinkedCopy(abs) || await runPaced(shownHoldSteps(abs))) return null
  const proof = await inspectCargoTree(abs, stop, root)
  if (!proof || proof.newest > newest + CHANGED_SLACK_MS || Date.now() - Math.max(proof.newest, newest) < CARGO_IDLE_MS) return null
  const plan = holdPlanFor(abs, undefined, true)
  return !plan || plan.blocked ? null : proof
}

export async function removeIdleCargo(abs: string, bytes: number, proof: CargoProof, recheck: () => Promise<boolean>, stop = () => false): Promise<void> {
  await parkBuildCache(abs, bytes, proof, async folder => {
    const current = await inspectCargoTree(folder, stop, proof.project, proof.profile)
    if (!current || current.identity !== proof.identity || current.signature !== proof.signature || stop()) return false
    return (await recheck()) && !stop()
  })
}

// The 2-day hold (diskHoldCore.ts): when the app configured it and the plan says the drive has room, the thing is moved
// into its own hold folder (h-<ms>-<rand>/<its name>, with held.json written first) instead of deleted; else deleted for
// good. Outside every configured place it is held on its own drive, and a piece of it on another drive gets a hold on
// that drive (pieceHolds). The plan is the same one the "Recently removed" note asked for (diskRemovedCore.ts
// heldUntil, heldIn): taken here, so the note and the move agree. A planned hold whose folder can't be made safely
// (makeHoldDir: a link on the way, a file in the way): nothing is removed (fail closed; the note is then taken back by
// the caller as for any removal that failed), never deleted for good against what the note says.
export const HOLD_UNMADE = 'EHOLD'
export const HOLD_PARTIAL = 'EHOLDPARTIAL'
export async function removeNoFollow(abs: string, onFile?: () => void, spare?: ReadonlyMap<string, string>, renamedCopy?: string, fence?: CopyFence): Promise<void> {
  const keep = spare?.size ? (p: string, isDir: boolean): boolean => keepReference(p, isDir) && (isDir || !stillSpare(spare, p)) : keepReference
  const source = holdSource(abs)
  // Only the working-copy remover moves a folder aside first. The note, plan and restore target
  // still belong to its original name. Never plan a fresh deletion under the temporary name.
  const physical = renamedCopy === undefined ? source : holdSource(renamedCopy)
  const matches = physical && source && (renamedCopy === undefined ||
    (physical.startsWith(source) && /^\.evani-removing-\d+-\d+$/.test(physical.slice(source.length))))
  const plan = source ? takeHoldPlan(source) : null
  const protectedCopy = !renamedCopy || (copyPlanSafe(abs, plan) && (!fence ||
    (fence.hold === (plan?.dir ?? '') && fenceMatches(fence))))
  const held = matches && protectedCopy && source && plan ? await makeHoldDir(plan, source, renamedCopy, fence) : null
  if (!matches || !source || !physical || !protectedCopy || (plan && !held)) {
    const e = new Error('Its place in the 2-day hold couldn’t be made, so it stays') as RemovalError
    e.code = HOLD_UNMADE
    throw e
  }
  const moveTo = held ? path.join(held, path.basename(source)) : null
  // Keep the entire renamed copy on one drive. EXDEV must leave the piece in
  // place, never start a second hold under the temporary name or delete it.
  const pieces = held && !renamedCopy ? pieceHolds(source) : null
  const rollback = async (): Promise<never> => {
    const restored = held && await undoCopyHold(held, source, physical)
    const error = new Error(restored ? 'The copy was put back' : `Some files may still be held in ${held}`) as RemovalError
    error.code = restored ? HOLD_UNMADE : HOLD_PARTIAL
    throw error
  }
  let r: Awaited<ReturnType<typeof removeTree>>
  try {
    r = await removeTree(physical, { keep, ...(moveTo ? { moveTo, elsewhere: pieces?.place, retainSourceRoot: !!renamedCopy } : {}), ...(onFile ? { onStep: () => onFile() } : {}) })
  } catch (e) {
    if (held && renamedCopy) return rollback()
    // A thrown traversal may already have moved files. Preserve its recovery note.
    throw e
  }
  if (held && plan) {
    if (renamedCopy && r.failed.length) return rollback()
    const elsewhere = pieces ? await pieces.finish() : 0
    const here = Math.max(0, (r.moved?.bytes ?? 0) - elsewhere)
    let empty = true
    try {
      empty = !fs.readdirSync(held).some((n) => n !== 'held.json')
    } catch {
      empty = false // (can't be read: kept, the purge takes it after its 2 days)
    }
    if (empty && renamedCopy) return rollback()
    if (empty) {
      // Never recursively delete a hold based on an earlier empty listing.
      await fs.promises.unlink(path.join(held, 'held.json')).catch(() => undefined)
      await fs.promises.rmdir(held).catch(() => undefined)
    }
    else {
      const at = Number(/^h-(\d+)-/.exec(path.basename(held))?.[1]) || Date.now()
      const completed = await noteHeldBytes(held, here, { source, copy: renamedCopy, fence })
      if (renamedCopy) {
        // Until the note commits, the exact directory the pending hold belongs to
        // survives. Both callers return it and retain the Git lock on any failure.
        try {
          if (!completed) throw new Error('Pending recovery')
          if (!r.kept?.length) await fs.promises.rmdir(physical)
        } catch {
          throw Object.assign(new Error(`The copy is still protected in ${held}`), { code: HOLD_PARTIAL })
        }
      }
      recordHeld(at, here)
    }
  }
  for (const k of r.kept ?? []) referenceLog(`[disk clean-up] kept a reference picture, never removed: ${k}`)
  const failure = failureOf(r) as RemovalError | null
  if (failure) {
    failure.failedPaths = r.failed.map((f) => f.path)
    throw failure
  }
  if (r.kept?.length) {
    const e = new Error(`${REFERENCE_WHY} (${r.kept.length} kept)`) as RemovalError
    e.code = REFERENCE_KEPT
    e.keptBytes = r.kept.reduce((n, k) => n + sizeOnDisk(k), 0)
    e.keptPaths = [...r.kept]
    throw e
  }
}

// A kept thing's size (a reference picture, or a reference place's folder), never entering a link; for counting only.
function sizeOnDisk(abs: string, cap = 20_000): number {
  let n = 0
  let left = cap
  const stack = [abs]
  while (stack.length && left-- > 0) {
    const p = stack.pop()!
    try {
      const st = fs.lstatSync(p)
      if (st.isSymbolicLink()) continue
      if (!st.isDirectory()) n += st.size
      else for (const e of fs.readdirSync(p)) stack.push(path.join(p, e))
    } catch {
      // Gone, or can't be read: not counted.
    }
  }
  return n
}

// What a removal that didn't take everything says, and what it freed all the same (every remover of Disk clean-up uses
// it, so the result, the delete job's box and "Recently removed" read alike). Reference pictures kept inside a folder
// (SAFE-49): the rest went, so its size less theirs is freed, and it is left saying so, never as a failure. Anything
// else: "Couldn’t delete it all", with what holds it when a running program's own line names it (no admin needed: the
// list of running programs every delete reads), or that Windows refused access; nothing is counted as freed.
export function removalLeft(e: unknown, bytes: number, running?: readonly string[] | null): { why: string; freed: number; failed: boolean } {
  const err = e as RemovalError
  const code = err?.code ?? 'error'
  if (code === REFERENCE_KEPT) return { why: REFERENCE_INSIDE_WHY, freed: Math.max(0, bytes - (err.keptBytes ?? 0)), failed: false }
  return { why: `Couldn’t delete it all (${code})${holderText(code, err?.failedPaths ?? [], running)}`, freed: 0, failed: true }
}

const PATH_TOO_LONG = new Set(['ENAMETOOLONG'])
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])
function holderText(code: string, failed: readonly string[], running?: readonly string[] | null): string {
  if (PATH_TOO_LONG.has(code)) return ': a path too long even for its long form'
  if (!LOCKED.has(code)) return ''
  for (const f of failed) {
    const p = slash(f).toLowerCase().replace(/\/+$/, '')
    const line = running?.find((l) => !isWallpaperLine(l) && l.includes(p))
    if (line) {
      const exe = line.split('\t')[0] ?? ''
      const name = exe.split('/').pop() || 'a running program'
      return `: ${name} has it open`
    }
  }
  return code === 'EBUSY' ? ': a program has it open' : ': Windows refused access to it (in use, or its permissions)'
}

// ---- The screenshot clear-out ----

export interface ShotSweep {
  removed: number
  freed: number
  flagged: number // expired but kept, because the setting is off
  skipped: { id: string; why: string }[]
}

// `notesFor`: the list of what was removed, for the pictures this look found (diskRemovedCore.ts).
export async function expireShots(projectId: string, root: string, settings: DiskSettings, o: ScanDeps & { log?: (line: string) => void; notesFor?: (items: readonly DiskItem[]) => RemovalNotes } = {}): Promise<ShotSweep> {
  const scan = await scanProject(projectId, root, settings, { ...o, onlyShots: true })
  const due = scan.items.filter(autoExpires).filter((i) => !isProjectShotsPath(i.id)) // (autoExpires says it too; this is the second lock)
  if (!settings.shotAutoDelete || !due.length) return { removed: 0, freed: 0, flagged: settings.shotAutoDelete ? 0 : due.length, skipped: [] }
  const r = await deleteItems(root, due.map((i) => i.id), { ...o, auto: true, asOf: new Map(due.map((i) => [i.id, i.newest])), ...(o.notesFor ? { notes: o.notesFor(due) } : {}) })
  return { removed: r.deleted.length, freed: r.freed, flagged: 0, skipped: r.skipped }
}

// ---- Making a tagged folder (Evani.App's own producers; scripts use scripts/retentionTag.mjs) ----

export function makeTaggedDir(root: string, cls: TaggedClass, label: string, by: { by?: string; job?: string } = {}): string {
  // Temp and screenshot folders live in `.evani/` (evaniDirCore.ts); builds and keeps keep their tag.
  if (cls === 'tmp' || cls === 'shot') return evaniFolder(root, cls, label, by)
  const dir = path.join(root, taggedName(cls, label))
  fs.mkdirSync(dir, { recursive: true })
  const ignore = path.join(dir, '.gitignore')
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, TAG_GITIGNORE)
  // Noted in the project's record of what was made (scripts/fileRecord.mjs).
  recordMade(root, { path: dir, category: cls === 'build' ? 'build' : 'kept', by: by.by ?? 'Evani.App', purpose: label, ...(by.job ? { job: by.job } : {}) })
  return dir
}
