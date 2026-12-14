// The E.Mesh tab's service bridge, the main process's side (the Evani Bible's TOOL-47; the plain rules: src/shared/emeshService.ts).
// One hard-coded service for the built-in "emesh" tab Evani.App ships: E.Mesh's state (no click; at most one launcher call a
// second for every copy of the tab together) and, on the owner's own click in the visible tab, Start, Stop and Install. The
// tab-side checks (built-in tab, its shipped copy, a real click, never an agent's copy) are made in customTabsCore.ts before a
// call reaches here; this file checks the folder, the hardware and what runs, and runs it:
//
//   %SystemRoot%\System32\cmd.exe /d /s /c ""<E.Mesh folder>\emesh.cmd" ctl <verb>"
//
// hidden, in E.Mesh's folder, with a small environment (serviceEnv), for at most 30 s. Status and Stop run as ordinary
// children and are read through a pipe. Start and Install hand their work to programs that must outlive the call (and
// Evani.App: Restart & update never stops E.Mesh), so they are started outside Evani.App's job (a detached start, which the
// Rust shell starts with CREATE_BREAKAWAY_FROM_JOB) and their one line of JSON goes to a file of Evani.App's own.
//
// The folder (the one the owner chose himself in Settings, else Evani.App's own place: chooseEmeshDir; never a folder found by its
// name by itself) is checked every call: a full local path, a real folder
// reached through no link or junction (SAFE-48), with emesh.cmd a plain file in it. Install is refused on a PC that falls short of
// E.Mesh's hardware spec (emesh.ts hardwareGate, with its free-space check). Where the owner chose no folder and Evani.App's own
// place has no E.Mesh (the owner, 2026-12-08: "one install for the whole of the application"; "it should be able to download
// it"): an E.Mesh already on this PC that proves to be his own checkout (emeshAdoptCore.ts) is named in the state's words and
// made E.Mesh's folder on his Install or Start click (deps.adopt: the same function as Settings' "Use this folder"), unless he
// chose a fresh copy there instead (deps.preferFresh: Settings' "Use a fresh copy instead"; the owner, 2026-12-09: "I want the same
// setup as out cusotmers"); otherwise, or then, Install first gets the pinned E.Mesh version into Evani.App's own place
// (deps.fetch: emeshFetchCore.ts, only while fetchReady; docs/emesh-download.md) on his second Install click after words naming
// what is downloaded, from where, into which folder and how big it is, showing its progress as step 0, and Stop ends that. An
// install in Evani.App's own place takes up no model weights from another E.Mesh on this PC (ownWeightsEnv). Evani.App carries
// none of E.Mesh's source itself. Nothing is ever downloaded or started when Evani.App installs or starts. The answer's process ids are kept (emesh-service.json) only to be
// shown (Settings, the Processes list), never to end anything; a real Quit stops an E.Mesh that Evani.App started through
// E.Mesh's own stop. Evani.App ends nothing by a process id (Windows reuses them; the second review's N1): an install still
// getting ready is ended only through the Rust shell's own job for it (endTree).
//
// Electron-free: tests/emeshService.test.mjs runs it with a fake emesh.cmd in a temp folder.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  CALL_TIMEOUT_MS,
  CLICK_WINDOW_MS,
  END_TREE_WAIT_MS,
  INSTALL_CALL_TIMEOUT_MS,
  INSTALL_HARD_CAP_MS,
  LEFT_RUNNING_FOR_MS,
  LEFT_RUNNING_WORDS,
  MESSAGE_MAX,
  STOP_EVERY_MS,
  TREE_ENDS,
  projectRootsOf,
  CLICK_VERBS,
  EMESH_CMD,
  OUTPUT_KEEP_MAX,
  SERVICE_RPC,
  STATUS_EVERY_MS,
  cleanServiceAnswer,
  cmdPathProblem,
  evaniOwnedProblem,
  installSizeWords,
  ownWeightsEnv,
  reuseSizeWords,
  serviceCommand,
  serviceEnv,
  serviceNote,
  type EmeshDirChoice,
  type EmeshDirSource,
  type EmeshHow,
  type EmeshInfo,
  type ServiceStatus,
  type ServiceVerb,
  type TreeEnd
} from '../shared/emeshService'
import { DOWNLOAD_OFF, FETCH_STEPS, FETCH_TEXT, FRESH_HINT, adoptWords, amdTestWords, downloadWords, fetchWords, folderLabel, freshOfferWords, type FetchReason } from '../shared/emeshSource'
import { missingOrEmpty } from './emeshFetchCore'
import type { ReuseAnswer } from './emeshWeightsCore'
import { gbOf } from '../shared/emeshWeights'

export interface EmeshHardware {
  ok: boolean
  problems: string[] // plain words, for the owner
  disk?: { weightsGb?: number; environmentGb?: number; roomGb?: number }
  // A PC that makes models on E.Mesh's AMD path (hardware_spec.json gpu.amd, an early test): its card, the AMD install's own
  // size words (amdInstallSizeWords) and the driver it needs. Absent on NVIDIA, where everything is as before.
  amd?: { card: string; size: string; driverWords?: string }
}

/** Where a click came from: the E.Mesh tab or Settings › Tabs › E.Mesh (an adopt offer is bound to the one that showed it). */
export type EmeshSurface = 'tab' | 'settings'

export interface EmeshServiceDeps {
  platform: NodeJS.Platform
  env: Record<string, string | undefined> // Evani.App's own environment (SystemRoot; serviceEnv keeps only what E.Mesh needs)
  dir(): EmeshDirChoice | null // chooseEmeshDir: the owner's own choice in Settings, else Evani.App's own place
  // suggestEmeshFolder: a project folder that holds E.Mesh, only named in the words (Settings' "Use this folder"); never run.
  suggestion?(): string | null
  // An E.Mesh already on this PC that proves to be the owner's own checkout (emeshAdoptCore.ts adoptableFolder): used on his
  // Install or Start click when he chose no folder and Evani.App's own place has none, never before.
  adoptable?(): { dir: string; name: string } | null
  // Makes that folder E.Mesh's folder, through the same main-process function as Settings' "Use this folder" (null: done).
  adopt?(dir: string): string | null
  // Gets the pinned E.Mesh into Evani.App's own place on the Install click (emeshFetchCore.ts fetchEmesh). Absent, or
  // fetchReady() false (always in this version: src/shared/emeshSource.ts downloadOn): Install can't download and says so.
  fetch?(dest: string, o: { signal: AbortSignal; onProgress(pct: number): void }): Promise<{ ok: true } | { ok: false; reason: FetchReason; detail?: string }>
  fetchReady?(): boolean
  fetchBytes?(): number // the pinned files' size, for the words before the click
  // The owner chose a fresh copy over the E.Mesh in his project folder (Settings › Tabs › E.Mesh "Use a fresh copy instead", his
  // own click; settings.emeshFresh): Install then downloads into Evani.App's own place instead of using that folder.
  preferFresh?(): boolean
  // The folder an install in Evani.App's own place may take E.Mesh's model files from (emeshWeightsCore.ts reuseDonor: only the
  // owner's own proven E.Mesh copy's models folder, every listed file there and the small ones hashed; `install`: the install's
  // folder once its files are there, whose list must be the pinned one). Absent, or no donor: E.Mesh downloads its own.
  reuse?(install: string | null): ReuseAnswer
  hardware(o: { newInstall: boolean; dir: string }): EmeshHardware
  dataDir: string // Evani.App's data folder: its output files and the record of what it started
  now(): number
  log?(entry: Record<string, unknown>): void
  spawn?: (file: string, args: string[], o: SpawnOptions) => ChildProcess
  changed?(): void // the record changed (the Processes list and Settings read it again)
  timeoutMs?: number // tests only: the launcher's time limit (CALL_TIMEOUT_MS), every verb
  // Tests only: the install call's own limit (INSTALL_CALL_TIMEOUT_MS), before it is held as installing; status, Start and
  // Stop keep theirs (timeoutMs, else CALL_TIMEOUT_MS), so a test about the install's hold never cuts a real launcher short.
  installTimeoutMs?: number
  // Evani.App's own project folders: their parents become E.Mesh's EMESH_PROJECT_ROOTS (projectRootsOf), never a page's words.
  projectPaths?(): readonly string[]
  // Tests only: Windows' own folder (else systemWindowsDir, from its \SystemRoot link) and the install cap.
  windowsDir?(): string | null
  installCapMs?: number
}

// The Rust shell's detached start (rust-shell/bridge/shim/native.cjs wrapSpawn): with the spawn option evaniOwnJob it starts the
// program in a job of its own, and this ends that job through the shell's handle to it.
type ShellChild = ChildProcess & { evaniEndTree?: () => Promise<unknown> }

/**
 * Windows' own folder (C:\Windows) from the kernel's \SystemRoot link, which Windows sets at boot: not from the SystemRoot
 * environment variable, which anything that starts Evani.App could change. '' when it can't be read.
 */
export function systemWindowsDir(): string {
  const B = '\\'
  const real = fs.realpathSync.native(`${B}${B}?${B}GLOBALROOT${B}SystemRoot`)
  return /^[A-Za-z]:\\[^\\]/.test(real) && fs.statSync(path.join(real, 'System32', 'cmd.exe')).isFile() ? real.replace(/\\+$/, '') : ''
}

const safeList = (f?: () => readonly string[]): readonly string[] => {
  try {
    return f?.() ?? []
  } catch {
    return []
  }
}

export type ServiceAnswer = { result: ServiceStatus } | { error: { code: number; message: string; data?: Record<string, unknown> } }

export interface EmeshRecord {
  pids: { pid: number; verb: ServiceVerb; state: string; at: number }[]
  startedByApp: number | null // when Evani.App last started (or installed) it; null after a stop
  dir?: string
}

const RECORD_FILE = 'emesh-service.json'
// The E.Mesh already on this PC is used on the owner's second Install or Start click: the first is answered with words naming
// its folder (a refusal's words, which every version of the tab shows in its card; the state's own words aren't shown by tabs up
// to 0.5.8), and the second, of the same verb, must come at least OFFER_MIN_MS later and within OFFER_FOR_MS. OFFER_MIN_MS is
// longer than a click's user activation lasts in Chromium and WebView2 (5 seconds), from which the window and the tab bridge
// read "a click": so one real click can never count as both, even from a page that repeats its call (the review's M1).
export const OFFER_FOR_MS = 10 * 60_000
export const OFFER_MIN_MS = 6000
const OUT_DIR = 'emesh-service'
const OUT_KEEP_MS = 3600_000
const PIDS_KEPT = 12

const err = (code: number, message: string, data?: Record<string, unknown>): ServiceAnswer => ({ error: { code, message, ...(data ? { data } : {}) } })
const sameName = (a: string, b: string, win: boolean) => (win ? a.toLowerCase() === b.toLowerCase() : a === b)
// A folder's own name for the words (either kind of slash; the page never gets a full path from here).
const folderName = (dir: string): string => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir

/**
 * Why this folder can't run E.Mesh's command (null: it can). `cmdMissing`: the folder is fine but has no emesh.cmd (E.Mesh
 * isn't on this PC yet). Every part of the path is looked at: a link or junction anywhere on it is refused (SAFE-48), and
 * the real path must be the path itself.
 */
export function emeshFolderProblem(dir: string, platform: NodeJS.Platform = process.platform): { problem: string | null; cmdMissing: boolean } {
  const bad = cmdPathProblem(dir)
  if (bad) return { problem: bad, cmdMissing: false }
  const win = platform === 'win32'
  const abs = path.resolve(dir)
  if (!sameName(abs.replace(/\\+$/, ''), dir.replace(/\\+$/, ''), win)) return { problem: 'The E.Mesh folder must be written as a full path.', cmdMissing: false }
  // Each part from the drive down: there, a real folder, never a link or junction.
  const parts = abs.split(path.sep).filter(Boolean)
  let at = parts[0] + path.sep
  for (let i = 1; i < parts.length; i++) {
    at = path.join(at, parts[i])
    let st: fs.Stats
    try {
      st = fs.lstatSync(at)
    } catch {
      return { problem: 'The E.Mesh folder isn’t there.', cmdMissing: true }
    }
    if (st.isSymbolicLink()) return { problem: 'The E.Mesh folder is reached through a link or junction, which Evani.App doesn’t follow.', cmdMissing: false }
    if (!st.isDirectory()) return { problem: 'The E.Mesh folder isn’t a folder.', cmdMissing: false }
  }
  let real: string
  try {
    real = fs.realpathSync.native(abs)
  } catch {
    return { problem: 'The E.Mesh folder can’t be read.', cmdMissing: false }
  }
  if (!sameName(real.replace(/\\+$/, ''), abs.replace(/\\+$/, ''), win)) return { problem: 'The E.Mesh folder’s path isn’t its real path (a link, a junction or a short name on the way), which Evani.App doesn’t follow.', cmdMissing: false }
  const cmd = path.join(abs, EMESH_CMD)
  let st: fs.Stats
  try {
    st = fs.lstatSync(cmd)
  } catch {
    return { problem: 'E.Mesh’s files aren’t in its folder yet.', cmdMissing: true }
  }
  if (st.isSymbolicLink() || !st.isFile()) return { problem: 'E.Mesh’s start file (emesh.cmd) isn’t a plain file.', cmdMissing: false }
  try {
    if (!sameName(fs.realpathSync.native(cmd), path.join(real, EMESH_CMD), win)) return { problem: 'E.Mesh’s start file (emesh.cmd) is reached through a link.', cmdMissing: false }
  } catch {
    return { problem: 'E.Mesh’s start file (emesh.cmd) can’t be read.', cmdMissing: false }
  }
  return { problem: null, cmdMissing: false }
}

/** Whether a folder holds E.Mesh (its emesh.cmd, a plain file, no links on the way): for chooseEmeshDir. */
export const isEmeshFolder = (dir: string, platform: NodeJS.Platform = process.platform): boolean => emeshFolderProblem(dir, platform).problem === null

/**
 * Which folder E.Mesh's Install and Start use now, and how: the one decision behind Settings › Tabs › E.Mesh (emeshInfo,
 * planInfo, emeshFolderLines), the state's words and the verbs, so what Settings shows, what the words name and where the verb
 * runs can never differ (the review's S2).
 *   folder: E.Mesh's files are in the folder (the owner's choice, else Evani.App's own place): they run there.
 *   adopt:  he chose no folder, Evani.App's place has none, and one of his projects proves to be his E.Mesh checkout: that
 *           folder (named first; used on his next Install or Start click; it then becomes his E.Mesh folder).
 *   fetch:  as adopt, but none proves (or the owner chose a fresh copy over the one that does: preferFresh) and this
 *           build's download is on: Install first gets the pinned E.Mesh into Evani.App's own place (missing or empty), then
 *           installs there.
 *   none:   nothing can run or install here; `problem` (and for Install `installWords`, `reason`) say why. `dir` is the folder
 *           that has the problem (the owner's choice that has gone missing, say), never another one.
 * `suggested`: a project folder that only looks like E.Mesh's, offered in Settings as "Use this folder" and named in the hint;
 * never the folder Install or Start use by themselves (null under adopt: the folder shown is the one used).
 * `freshOpen` (adopt): a fresh download into Evani.App's own place is the other choice (the download is on and that place is
 * missing or empty). `overOwn` (fetch): the owner chose it over an E.Mesh in his project folder, which he can go back to.
 */
export interface EmeshPlan {
  how: EmeshHow
  dir: string | null
  source: EmeshDirSource | 'found' | null
  cmdMissing: boolean // E.Mesh's files aren't in E.Mesh's own folder (under adopt: in the folder he chose or the default)
  suggested: string | null
  hint: string // the words naming `suggested` (empty when none)
  problem: string | null
  code: number
  reason: 'no-source' | 'folder-not-empty' | null
  installWords: string | null
  freshOpen: boolean
  overOwn: boolean
}

export function planEmeshFolder(o: {
  platform: NodeJS.Platform
  choice: EmeshDirChoice | null
  ownedProblem(dir: string): string | null
  folderProblem(dir: string): { problem: string | null; cmdMissing: boolean }
  suggestion(): string | null
  adoptable(): { dir: string } | null
  canFetch(): boolean
  empty(dir: string): boolean
  preferFresh?(): boolean
}): EmeshPlan {
  const none = (dir: string | null, source: EmeshDirSource | null, problem: string, more: Partial<EmeshPlan> = {}): EmeshPlan => ({
    how: 'none',
    dir,
    source,
    cmdMissing: false,
    suggested: null,
    hint: '',
    problem,
    code: SERVICE_RPC.notReady,
    reason: null,
    installWords: null,
    freshOpen: false,
    overOwn: false,
    ...more
  })
  if (o.platform !== 'win32') return none(null, null, 'E.Mesh runs on Windows PCs only.', { code: SERVICE_RPC.cantRun })
  const choice = o.choice
  if (!choice) return none(null, null, 'Evani.App can’t tell where E.Mesh’s folder is (Settings › Tabs › E.Mesh).')
  // Never run from a folder Evani.App's updates replace (a setting made before this was refused when chosen).
  const owned = o.ownedProblem(choice.dir)
  if (owned) return none(choice.dir, choice.source, owned)
  const f = o.folderProblem(choice.dir)
  const base = { cmdMissing: false, suggested: null, hint: '', problem: null, code: 0, reason: null, installWords: null, freshOpen: false, overOwn: false } as const
  if (!f.problem) return { ...base, how: 'folder', dir: choice.dir, source: choice.source }
  // A project folder that only looks like E.Mesh's is only named: Evani.App uses it once the owner chooses it in Settings.
  const found = f.cmdMissing ? o.suggestion() : null
  const hint = found ? ` E.Mesh is in your project folder ${folderLabel(found)}: click Use this folder in Settings › Tabs › E.Mesh to use it.` : ''
  if (f.cmdMissing && choice.source === 'default') {
    const own = o.adoptable()
    const canFetch = o.canFetch()
    const empty = canFetch && o.empty(choice.dir)
    // His own E.Mesh is used unless he chose a fresh copy, and only while one can be downloaded into an empty place here.
    if (own && !(empty && !!o.preferFresh?.())) return { ...base, how: 'adopt', dir: own.dir, source: 'found', cmdMissing: true, freshOpen: empty }
    // A fresh copy chosen over his own: that copy is his way back (Settings' own button), not offered again as a look-alike.
    const back = !!own && !!found && path.win32.resolve(found).toLowerCase() === path.win32.resolve(own.dir).toLowerCase()
    if (empty) return { ...base, how: 'fetch', dir: choice.dir, source: 'default', cmdMissing: true, suggested: back ? null : found, hint: back ? '' : hint, overOwn: !!own }
    if (canFetch) return none(choice.dir, 'default', f.problem, { cmdMissing: true, suggested: found, hint, reason: 'folder-not-empty', installWords: fetchWords('folder-not-empty') })
    return none(choice.dir, 'default', f.problem, { cmdMissing: true, suggested: found, hint, reason: 'no-source', installWords: hint ? `${DOWNLOAD_OFF}${hint}` : fetchWords('no-source') })
  }
  if (f.cmdMissing)
    return none(choice.dir, choice.source, f.problem, {
      cmdMissing: true,
      suggested: found,
      hint,
      reason: 'no-source',
      installWords: 'E.Mesh’s own files aren’t in the folder you chose, so Install can’t start there. Choose the folder that holds E.Mesh in Settings › Tabs › E.Mesh, or click Use the default there.'
    })
  return none(choice.dir, choice.source, f.problem)
}

/** The folder part of what Settings › Tabs › E.Mesh shows (EmeshInfo), from the plan alone (`bytes`: the pinned download's size). */
export function planInfo(p: EmeshPlan, bytes: number): Pick<EmeshInfo, 'how' | 'dir' | 'source' | 'folderProblem' | 'filesMissing' | 'suggested' | 'adoptable' | 'download' | 'freshOpen' | 'overOwn'> {
  return {
    how: p.how,
    dir: p.dir,
    source: p.source,
    folderProblem: p.how === 'none' ? p.problem : null,
    filesMissing: p.how === 'adopt' || p.how === 'fetch' || (p.how === 'none' && p.cmdMissing),
    suggested: p.how === 'adopt' ? null : p.suggested,
    adoptable: p.how === 'adopt' ? p.dir : null,
    download: p.how === 'fetch' ? { mb: Math.max(1, Math.round((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) / (1024 * 1024))) } : null,
    freshOpen: p.how === 'adopt' && p.freshOpen,
    overOwn: p.how === 'fetch' && p.overOwn
  }
}

export function createEmeshService(deps: EmeshServiceDeps) {
  const spawn = deps.spawn ?? nodeSpawn
  const log = (e: Record<string, unknown>) => {
    try {
      deps.log?.({ at: deps.now(), ...e })
    } catch {
      // never stops a call
    }
  }
  let statusRun: Promise<ServiceAnswer> | null = null
  let statusSeen: { at: number; answer: ServiceAnswer } | null = null
  let changing: ServiceVerb | null = null // a start or install under way
  // An install command still getting its installer ready after its call answered: its process, kept so Stop, the hard cap
  // (INSTALL_HARD_CAP_MS) and Quit can end its whole tree and free Start and Install again. `ending`: that end, under way.
  let installing: { child: ChildProcess; cap: ReturnType<typeof setTimeout> | null; ending: Promise<TreeEnd> | null } | null = null
  // Words for the owner after an install's programs were left running (LEFT_RUNNING_WORDS): shown with every answer for a while.
  let leftRunning: { at: number } | null = null
  let stopRun: Promise<ServiceAnswer> | null = null // one Stop at a time
  let stopSeen: { at: number; answer: ServiceAnswer } | null = null
  let lastChange = -Infinity // when a click last started a Start or Install (CLICK_WINDOW_MS)
  let leaveRunning = false
  // Install getting E.Mesh's files (fetch): Stop and Quit end it; the state shows its progress.
  let fetching: { ac: AbortController; pct: number } | null = null
  // What a click's answer last offered the owner (the words he saw before his next click): the E.Mesh already on this PC
  // ('adopt'), or a download into Evani.App's own place ('fetch').
  // `reuse`: the folder the words said the model files are copied from (null: none), so a click after other words never counts.
  let offered: { kind: 'adopt' | 'fetch'; dir: string; verb: ServiceVerb; surface: EmeshSurface; at: number; reuse: string | null } | null = null
  const safely = <T,>(f: () => T, otherwise: T): T => {
    try {
      return f()
    } catch {
      return otherwise
    }
  }

  // Windows' own folder from its boot-time \SystemRoot link, not from an environment variable (deps.windowsDir in tests).
  const windowsDir = (): string => {
    try {
      return deps.windowsDir ? (deps.windowsDir() ?? '') : systemWindowsDir()
    } catch {
      return ''
    }
  }
  // The install's size for an E.Mesh already on this PC, in the words the tab puts after "It is " (installSizeWords).
  // On E.Mesh's AMD path, its own install's size (sizeOf).
  const sizeOf = (hw: EmeshHardware): string => hw.amd?.size || installSizeWords(hw.disk)
  const adoptSize = (dir: string): string => safely(() => sizeOf(deps.hardware({ newInstall: false, dir })), '')
  // The same for a download into Evani.App's own place (a new install there), and on the AMD path its words (amdTestWords).
  const fetchHw = (dir: string): EmeshHardware | null => safely(() => deps.hardware({ newInstall: true, dir }), null)
  const env = (): Record<string, string> => serviceEnv(deps.env, { projectRoots: projectRootsOf(safeList(deps.projectPaths), path.win32.dirname) })
  // E.Mesh in Evani.App's own place (a customer install) always gets its own model weights folder, for every command, so
  // Install and Start use the same one; Install also the one folder its model files may be copied from when Evani.App
  // checked one (ownWeightsEnv; reuseFor).
  const envFor = (verb: ServiceVerb, dir: string, ownPlace: boolean, donor: string | null = null): Record<string, string> =>
    ownPlace ? ownWeightsEnv(env(), dir, verb === 'install' ? donor : null) : env()
  // The donor checked now (deps.reuse), or null with nothing named.
  const reuseFor = (install: string | null): { donor: string; bytes: number } | null => {
    const r = safely(() => deps.reuse?.(install) ?? null, null)
    return r && typeof r.donor === 'string' && r.donor ? { donor: r.donor, bytes: r.bytes } : null
  }
  const ownedProblem = (dir: string): string | null => evaniOwnedProblem(dir, [deps.env.LOCALAPPDATA, deps.env.APPDATA])
  /**
   * Ends an install command's whole process tree, only what Evani.App can prove it started, never by a process id (Windows gives
   * a gone process's id to the next program; the second review's N1). The Rust shell started it in a job of its own and ends
   * that job through its own handle (rust-shell/bridge/shim/native.cjs evaniEndTree, native.rs child-kill). The shell's call is
   * made before this returns (a quit waits for it). Node's own spawn (tests: there is no shell) keeps the child's process
   * handle until it has seen its exit, so while exitCode and signalCode are null its kill() ends that process itself; what it
   * started can't be told apart by id there and is left ('root'). At most END_TREE_WAIT_MS, then 'failed'.
   */
  function endTree(child: ChildProcess): Promise<TreeEnd> {
    let asked: Promise<unknown>
    try {
      const viaShell = (child as ShellChild).evaniEndTree
      if (typeof viaShell === 'function') asked = viaShell.call(child)
      else if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve('gone')
      else return Promise.resolve(child.kill() ? 'root' : 'gone')
    } catch {
      return Promise.resolve('failed')
    }
    return new Promise<TreeEnd>((resolve) => {
      const limit = setTimeout(() => resolve('failed'), END_TREE_WAIT_MS)
      ;(limit as { unref?: () => void }).unref?.()
      Promise.resolve(asked).then(
        (r) => {
          clearTimeout(limit)
          resolve((TREE_ENDS as readonly unknown[]).includes(r) ? (r as TreeEnd) : 'failed')
        },
        () => {
          clearTimeout(limit)
          resolve('failed')
        }
      )
    })
  }
  /**
   * The install hold ends through Stop, the hard cap or Quit: its tree ended as endTree can prove it Evani.App's own. Start and
   * Install stay refused until that is done. Anything it couldn't prove is left running, logged, and the owner is told (with
   * every answer for a while) that E.Mesh may still be running and that Stop in its tab stops it. Null: nothing was held.
   */
  function endInstall(why: 'stop' | 'cap' | 'quit'): Promise<TreeEnd | null> {
    const i = installing
    if (!i) return Promise.resolve(null)
    if (i.cap) {
      clearTimeout(i.cap)
      i.cap = null
    }
    i.ending ??= endTree(i.child).then((r) => {
      if (installing === i) installing = null
      const proven = r === 'ended' || r === 'gone'
      log({ verb: 'install', ended: why, tree: r, pid: i.child.pid ?? null, ...(proven ? {} : { left: 'running: not proven to be what Evani.App started' }) })
      if (!proven) leftRunning = { at: deps.now() }
      return r
    })
    return i.ending
  }
  // The install command finished by itself (its exit seen): the hold is over, nothing to end.
  function installDone(child: ChildProcess): void {
    const i = installing
    if (!i || i.child !== child) return
    if (i.cap) clearTimeout(i.cap)
    installing = null
  }
  // The owner's words about programs left running, added to an answer while they last.
  function withLeftRunning(a: ServiceAnswer): ServiceAnswer {
    if (!leftRunning) return a
    if (deps.now() - leftRunning.at > LEFT_RUNNING_FOR_MS) {
      leftRunning = null
      return a
    }
    if (!('result' in a)) return a
    return { result: { ...a.result, message: [a.result.message, LEFT_RUNNING_WORDS].filter(Boolean).join(' ').slice(0, MESSAGE_MAX) } }
  }

  const recordFile = () => path.join(deps.dataDir, RECORD_FILE)
  function readRecord(): EmeshRecord {
    try {
      const r = JSON.parse(fs.readFileSync(recordFile(), 'utf8')) as EmeshRecord
      return { pids: Array.isArray(r.pids) ? r.pids.filter((p) => Number.isInteger(p?.pid) && p.pid > 0).slice(-PIDS_KEPT) : [], startedByApp: typeof r.startedByApp === 'number' ? r.startedByApp : null, ...(typeof r.dir === 'string' ? { dir: r.dir } : {}) }
    } catch {
      return { pids: [], startedByApp: null }
    }
  }
  function writeRecord(r: EmeshRecord): void {
    try {
      fs.mkdirSync(deps.dataDir, { recursive: true })
      const tmp = `${recordFile()}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(r))
      fs.renameSync(tmp, recordFile())
      deps.changed?.()
    } catch {
      // a read-only data folder: the record is only for the Processes list and Quit
    }
  }
  // What the answer says runs now: its process id, kept with the verb that saw it.
  function remember(verb: ServiceVerb, s: ServiceStatus, dir: string): void {
    const r = readRecord()
    let next = r
    if (s.pid && (s.state === 'running' || s.state === 'starting' || s.state === 'installing')) {
      const last = r.pids[r.pids.length - 1]
      if (!last || last.pid !== s.pid || last.state !== s.state) next = { ...r, pids: [...r.pids, { pid: s.pid, verb, state: s.state, at: deps.now() }].slice(-PIDS_KEPT), dir }
    }
    if ((verb === 'start' || verb === 'install') && s.ok && !s.already) next = { ...next, startedByApp: deps.now(), dir }
    if (verb === 'stop' && s.ok) next = { ...next, startedByApp: null, pids: [] }
    if (next !== r) writeRecord(next)
  }

  // Evani.App's own files for a detached start's answer: in its data folder, swept after an hour.
  function outFile(verb: ServiceVerb): string {
    const dir = path.join(deps.dataDir, OUT_DIR)
    fs.mkdirSync(dir, { recursive: true })
    try {
      for (const f of fs.readdirSync(dir)) {
        const full = path.join(dir, f)
        try {
          if (deps.now() - fs.statSync(full).mtimeMs > OUT_KEEP_MS) fs.unlinkSync(full)
        } catch {
          // in use: next time
        }
      }
    } catch {
      // nothing to sweep
    }
    const file = path.join(dir, `${verb}-${deps.now()}-${crypto.randomBytes(8).toString('hex')}.out`)
    // Reserved before cmd.exe writes to it: made new here (never an existing file or a link someone put there first).
    fs.writeFileSync(file, '', { flag: 'wx' })
    return file
  }

  // One launcher call: the command, its answer (cleaned), or plain words why not.
  function launch(verb: ServiceVerb, dir: string, ownPlace = false, donor: string | null = null): Promise<ServiceAnswer> {
    const systemRoot = windowsDir()
    const detached = verb === 'start' || verb === 'install'
    let out: string | undefined
    let command: { file: string; args: string[] }
    try {
      out = detached ? outFile(verb) : undefined
      command = serviceCommand(systemRoot, dir, verb, out)
    } catch (e) {
      if (out) {
        try {
          fs.unlinkSync(out)
        } catch {
          // swept later
        }
      }
      return Promise.resolve(err(SERVICE_RPC.notReady, String((e as Error)?.message ?? e)))
    }
    const started = deps.now()
    return new Promise<ServiceAnswer>((resolve) => {
      let child: ChildProcess
      let text = ''
      let done = false
      const finish = (a: ServiceAnswer) => {
        if (done) return
        done = true
        clearTimeout(limit)
        log({ verb, ms: deps.now() - started, ...('result' in a ? { state: a.result.state, ok: a.result.ok } : { error: a.error.code }) })
        resolve(a)
      }
      const read = (): ServiceAnswer => {
        let body = text
        if (out) {
          try {
            const fd = fs.openSync(out, 'r')
            try {
              const size = fs.fstatSync(fd).size
              const n = Math.min(size, OUTPUT_KEEP_MAX)
              const buf = Buffer.alloc(n)
              fs.readSync(fd, buf, 0, n, size - n)
              body = buf.toString('utf8')
            } finally {
              fs.closeSync(fd)
            }
          } catch {
            body = ''
          }
          try {
            fs.unlinkSync(out)
          } catch {
            // still open in a program it started: swept later
          }
        }
        const s = cleanServiceAnswer(body)
        return s ? { result: s } : err(SERVICE_RPC.failed, 'E.Mesh’s launcher gave no answer Evani.App could read.')
      }
      const limitMs = verb === 'install' ? (deps.installTimeoutMs ?? deps.timeoutMs ?? INSTALL_CALL_TIMEOUT_MS) : (deps.timeoutMs ?? CALL_TIMEOUT_MS)
      const limit = setTimeout(() => {
        // Install may still be fetching Python before it hands off (E.Mesh's launcher, on a PC without it): it is left to
        // finish (Stop ends it), and Start and Install stay refused until it does; its progress shows in the state.
        if (verb === 'install' && child) {
          // Held until it ends by itself, Stop ends it, or the hard cap from its start does (its whole tree, then freed).
          const capMs = Math.max(0, (deps.installCapMs ?? INSTALL_HARD_CAP_MS) - (deps.now() - started))
          const cap = setTimeout(() => void endInstall('cap'), capMs)
          ;(cap as { unref?: () => void }).unref?.()
          installing = { child, cap, ending: null }
          finish({ result: serviceNote('installing', 'E.Mesh is still getting its installer ready. This can take a few minutes; its progress shows here.', true) })
          return
        }
        // Otherwise only the command itself is ended, through its own handle (the Rust shell's, or Node's), never by its process
        // id: a server it already handed off keeps going (Stop ends that).
        try {
          child?.kill()
        } catch {
          // gone
        }
        finish(err(SERVICE_RPC.failed, `E.Mesh’s launcher didn’t answer within ${Math.round(limitMs / 1000)} seconds.`))
      }, limitMs)
      try {
        child = spawn(command.file, command.args, {
          cwd: dir,
          env: envFor(verb, dir, ownPlace, donor),
          windowsHide: true,
          windowsVerbatimArguments: true,
          shell: false,
          detached,
          // The Rust shell's detached start: no console window for cmd.exe or any console program it runs (python, uv,
          // powershell), still outside Evani.App's job (native.cjs, procown outward_flags; review defect 3). Install also
          // starts in a job of its own, so Stop, the hard cap and Quit end exactly its tree (procown spawn_outward_in_job; N1).
          // Start has none: the server it hands off to is never ended by Evani.App, only by E.Mesh's own stop.
          ...(detached ? { evaniNoConsoleWindow: true } : {}),
          ...(verb === 'install' ? { evaniOwnJob: true } : {}),
          stdio: detached ? 'ignore' : ['ignore', 'pipe', 'ignore']
        } as SpawnOptions)
      } catch (e) {
        finish(err(SERVICE_RPC.failed, `E.Mesh’s launcher couldn’t start: ${String((e as Error)?.message ?? e).slice(0, 200)}`))
        return
      }
      child.stdout?.on('data', (d: Buffer) => {
        text += d.toString('utf8')
        if (text.length > OUTPUT_KEEP_MAX) text = text.slice(-OUTPUT_KEEP_MAX)
      })
      child.once('error', (e) => finish(err(SERVICE_RPC.failed, `E.Mesh’s launcher couldn’t start: ${String(e?.message ?? e).slice(0, 200)}`)))
      // The Rust shell's start never loses this, even when it ends while the main thread is busy (native.cjs wrapSpawn; N1).
      child.once(detached ? 'exit' : 'close', () => {
        installDone(child)
        finish(read())
      })
      if (detached) {
        try {
          child.unref()
        } catch {
          // a look-alike without unref
        }
      }
    })
  }

  /**
   * Which folder E.Mesh's Install and Start use now, and how (planEmeshFolder). The one decision: Settings › Tabs › E.Mesh
   * shows it (emeshInfo through planInfo, emeshFolderLines), the state's words name it and the verbs run there (the review's S2).
   */
  function plan(): EmeshPlan {
    return planEmeshFolder({
      platform: deps.platform,
      choice: deps.dir(),
      ownedProblem,
      folderProblem: (dir) => emeshFolderProblem(dir, deps.platform),
      suggestion: () => safely(() => deps.suggestion?.() ?? null, null),
      adoptable: () => safely(() => deps.adoptable?.() ?? null, null),
      canFetch: () => !!deps.fetch && safely(() => deps.fetchReady?.() ?? false, false),
      empty: missingOrEmpty,
      preferFresh: () => safely(() => deps.preferFresh?.() ?? false, false)
    })
  }

  // The folder for this call, from the plan. A folder without E.Mesh's files: the state's words, or Install's and Start's way on
  // (adopt: an E.Mesh already on this PC that proves to be the owner's own; fetch: the pinned E.Mesh into Evani.App's own place).
  type Folder = { dir: string; ownPlace: boolean } | { answer: ServiceAnswer } | { adopt: { dir: string; label: string; fresh: boolean } } | { fetch: string }
  function folderFor(verb: ServiceVerb): Folder {
    const p = plan()
    if (p.how === 'folder') return { dir: p.dir as string, ownPlace: p.source === 'default' }
    if (p.how === 'adopt') {
      // Named now, used on his Install or Start click (the owner, 2026-12-08: "one install for the whole of the application").
      // The install's size with the words (the tab's card shows `download` before Install), from E.Mesh's own hardware spec.
      if (verb === 'status') return { answer: { result: { ...serviceNote('not-installed', adoptWords(folderLabel(p.dir as string), p.freshOpen), true), download: adoptSize(p.dir as string) } } }
      if (verb === 'install' || verb === 'start') return { adopt: { dir: p.dir as string, label: folderLabel(p.dir as string), fresh: p.freshOpen } }
      return { answer: err(SERVICE_RPC.notReady, 'E.Mesh’s files aren’t in its folder yet.') }
    }
    if (p.how === 'fetch') {
      // The install's size with the words too, before any click (the tab's card shows `download`; the review's m3).
      if (verb === 'status') {
        const hw = fetchHw(p.dir as string)
        const amd = hw?.ok && hw.amd ? ` ${amdTestWords(hw.amd.card, hw.amd.driverWords)}` : ''
        return { answer: { result: { ...serviceNote('not-installed', `${downloadWords(safely(() => deps.fetchBytes?.() ?? 0, 0))}${amd}${p.hint}`, true), download: hw ? safely(() => sizeOf(hw), '') : '' } } }
      }
      if (verb === 'install') return { fetch: p.dir as string }
      return { answer: err(SERVICE_RPC.notReady, 'E.Mesh’s files aren’t in its folder yet.') }
    }
    if (p.cmdMissing && verb === 'status') return { answer: { result: serviceNote('not-installed', `E.Mesh is not installed on this PC yet.${p.hint}`, true) } }
    if (verb === 'install' && p.reason) return { answer: err(SERVICE_RPC.notReady, p.installWords ?? p.problem ?? '', { reason: p.reason }) }
    return { answer: err(p.code, p.problem ?? 'E.Mesh can’t run here.') }
  }

  // Status and Stop run only in a folder that holds E.Mesh (using a found E.Mesh and getting its files are Install's and Start's).
  function runFolder(verb: 'status' | 'stop'): { dir: string; ownPlace: boolean } | { answer: ServiceAnswer } {
    const f = folderFor(verb)
    return 'answer' in f || 'dir' in f ? f : { answer: err(SERVICE_RPC.notReady, 'E.Mesh’s files aren’t in its folder yet.') }
  }

  // The state while Install gets E.Mesh's files: installing, step 0 of E.Mesh's seven, with its progress.
  const fetchingNote = (pct: number): ServiceAnswer => ({
    result: { ...serviceNote('installing', `${FETCH_TEXT}…`, true), install: { step: 0, steps: FETCH_STEPS, pct, text: FETCH_TEXT, log_tail: '' } }
  })

  async function status(): Promise<ServiceAnswer> {
    if (fetching) return fetchingNote(fetching.pct)
    const now = deps.now()
    if (statusSeen && now - statusSeen.at < STATUS_EVERY_MS) return statusSeen.answer
    if (statusRun) return statusRun
    const f = runFolder('status')
    if ('answer' in f) {
      statusSeen = { at: now, answer: f.answer }
      return f.answer
    }
    statusRun = launch('status', f.dir, f.ownPlace).then((a) => {
      statusSeen = { at: deps.now(), answer: a }
      if ('result' in a) remember('status', a.result, f.dir)
      return a
    })
    try {
      return await statusRun
    } finally {
      statusRun = null
    }
  }

  /**
   * One call from the tab. `click`: customTabsCore.ts saw a real click on the visible, shipped tab just now (never an agent's
   * or background copy). Status needs none; Start, Stop and Install need it every time.
   */
  async function call(verb: ServiceVerb, ctx: { click: boolean; surface?: EmeshSurface }): Promise<ServiceAnswer> {
    if (verb === 'status') return status()
    if (!CLICK_VERBS.includes(verb)) return err(SERVICE_RPC.notAllowed, 'Not an E.Mesh action.')
    if (!ctx.click) return err(SERVICE_RPC.needsClick, `E.Mesh’s ${verb === 'install' ? 'Install' : verb === 'start' ? 'Start' : 'Stop'} needs your click in the E.Mesh tab.`)
    // Stop always goes through, at once (people may need to stop it quickly): even while a start is under way.
    if (verb === 'stop') return stop()
    // Any answer to an Install or Start click other than an offer itself ends the offer, so the next click is offered the words
    // again rather than taking up an offer a refusal came between (the third review's m2).
    const refuse = (a: ServiceAnswer): ServiceAnswer => {
      offered = null
      return a
    }
    if (changing || installing) return refuse(err(SERVICE_RPC.busy, changing === 'start' ? 'E.Mesh is already starting.' : 'E.Mesh is already being installed.'))
    // One click starts one change: a second Start or Install inside the same click's few seconds needs a new click.
    if (deps.now() - lastChange < CLICK_WINDOW_MS) return refuse(err(SERVICE_RPC.needsClick, `E.Mesh’s ${verb === 'install' ? 'Install' : 'Start'} needs a new click in the E.Mesh tab.`))
    const f = folderFor(verb)
    if ('answer' in f) return refuse(f.answer)
    const target = 'dir' in f ? f.dir : 'adopt' in f ? f.adopt.dir : f.fetch
    const hw = deps.hardware({ newInstall: verb === 'install', dir: target })
    {
      if (!hw.ok)
        return refuse(
          err(SERVICE_RPC.cantRun, `This PC can’t run E.Mesh: ${hw.problems.join('; ') || 'its hardware falls short'}.${verb === 'install' ? ' Nothing was installed or downloaded.' : ''}`, {
            problems: hw.problems.slice(0, 8),
            ...(verb === 'install' ? { size: sizeOf(hw) } : {})
          })
        )
    }
    if ('adopt' in f || 'fetch' in f) {
      // The owner's consent: his click after the words naming what this click will do (the answer to his last click), and only
      // to it: using the E.Mesh in this folder ('adopt'), or downloading E.Mesh into Evani.App's own place ('fetch', named with
      // what, from where, into which folder and how big). Bound to the folder, the kind and the verb (an offer for Start never
      // lets an Install through; the review's M1), and the click must come OFFER_MIN_MS later: longer than a click's user
      // activation lasts, so one click can never be both. Also bound to the place that showed the words (the E.Mesh tab or
      // Settings, ctx.surface): a click in the other one is offered the words there first.
      const seen = offered
      const surface = ctx.surface ?? 'tab'
      const size = verb === 'install' ? sizeOf(hw) : ''
      const kind = 'adopt' in f ? ('adopt' as const) : ('fetch' as const)
      const dir = 'adopt' in f ? f.adopt.dir : f.fetch
      // A download: whether its model files can be copied from the owner's own E.Mesh copy (checked now, named in the words).
      // Never on the AMD path: its model files aren't the NVIDIA copy's (BiRefNet in place of RMBG-2.0), and the owner's own copy is NVIDIA's.
      const reuse = kind === 'fetch' && !hw.amd ? reuseFor(null) : null
      const again =
        'adopt' in f
          ? `E.Mesh is already on this PC, in your project folder ${f.adopt.label}. Click ${verb === 'start' ? 'Start' : 'Install'} again to use that folder.${size ? ` If E.Mesh isn’t installed there yet, its own install there is ${size}.` : ''}${f.adopt.fresh && verb === 'install' ? ` ${FRESH_HINT}` : ''}`
          : freshOfferWords(safely(() => deps.fetchBytes?.() ?? 0, 0), size, reuse ? { label: folderLabel(path.win32.dirname(reuse.donor)), gb: gbOf(reuse.bytes), left: reuseSizeWords(hw.disk) } : null, hw.amd ?? null)
      const same = !!seen && seen.kind === kind && seen.dir === dir && seen.verb === verb && seen.surface === surface && seen.reuse === (reuse?.donor ?? null)
      // The size the card shows beside the words: what is left to download when the model files are copied.
      const shown = reuse && size ? reuseSizeWords(hw.disk) : size
      if (same && deps.now() - (seen as { at: number }).at < OFFER_MIN_MS) return err(SERVICE_RPC.needsClick, again, shown ? { size: shown } : undefined)
      if (!same || deps.now() - (seen as { at: number }).at > OFFER_FOR_MS) {
        offered = { kind, dir, verb, surface, at: deps.now(), reuse: reuse?.donor ?? null }
        return err(SERVICE_RPC.needsClick, again, shown ? { size: shown } : undefined)
      }
      offered = null // used: this click is the consent
    }
    changing = verb
    lastChange = deps.now()
    if (verb === 'install') leftRunning = null // a new install: the words about the last one's programs go
    try {
      let dir = target
      if ('adopt' in f) {
        // Made E.Mesh's folder as Settings' "Use this folder" makes it (main checks it again), then the verb runs there.
        const problem = safely(() => (deps.adopt ? deps.adopt(f.adopt.dir) : 'Evani.App can’t use that folder.'), 'Evani.App can’t use that folder.')
        if (problem) return err(SERVICE_RPC.notReady, problem)
        log({ verb, adopted: folderName(f.adopt.dir) })
      } else if ('fetch' in f) {
        const ac = new AbortController()
        const mine = { ac, pct: 0 }
        fetching = mine
        statusSeen = null
        let r: { ok: true } | { ok: false; reason: FetchReason; detail?: string }
        try {
          r = await deps.fetch!(f.fetch, { signal: ac.signal, onProgress: (pct) => (mine.pct = pct) })
        } catch {
          r = { ok: false, reason: 'fetch-failed', detail: 'error' }
        } finally {
          if (fetching === mine) fetching = null
          statusSeen = null
        }
        log({ verb, fetch: r.ok ? 'done' : r.reason, ...(r.ok || !r.detail ? {} : { detail: String(r.detail).slice(0, 80) }) })
        if (!r.ok) return err(SERVICE_RPC.notReady, fetchWords(r.reason, r.detail), { reason: r.reason })
        // E.Mesh's files are in its own place now: checked like any E.Mesh folder, then its own install runs there.
        const again = emeshFolderProblem(f.fetch, deps.platform)
        if (again.problem) return err(SERVICE_RPC.notReady, again.problem, { reason: 'fetch-failed' })
        dir = f.fetch
      }
      // Evani.App's own place (E.Mesh's default folder, a download or not): its install gets its own weights (ownWeightsEnv), copied
      // from the owner's own E.Mesh copy only when that is checked again now, with the install's own list (reuseFor).
      const ownPlace = 'fetch' in f || ('dir' in f && f.ownPlace)
      const donor = verb === 'install' && ownPlace && !hw.amd ? reuseFor(dir) : null
      if (verb === 'install' && ownPlace) log({ verb, reuse: donor ? folderName(path.win32.dirname(donor.donor)) : 'none' })
      const a = await launch(verb, dir, ownPlace, donor?.donor ?? null)
      if ('result' in a) remember(verb, a.result, dir)
      statusSeen = null // the next status looks again
      return a
    } finally {
      changing = null
    }
  }

  /**
   * Stop: one launcher call at a time (a second Stop while one runs gets its answer; one within STOP_EVERY_MS after it, the
   * same answer). An install command still getting its installer ready is ended first, its whole tree as far as Evani.App can
   * prove it its own (endInstall), and Start and Install are free again once that is done. Never held back by a start or
   * install under way.
   */
  function stop(): Promise<ServiceAnswer> {
    // Install getting E.Mesh's files: it ends now, nothing is put in place (its own clean-up removes what it wrote).
    if (fetching) {
      fetching.ac.abort()
      fetching = null
      statusSeen = null
      log({ verb: 'stop', fetch: 'stopped' })
      return Promise.resolve({ result: serviceNote('not-installed', fetchWords('stopped'), true) })
    }
    if (stopRun) return stopRun
    if (stopSeen && deps.now() - stopSeen.at < STOP_EVERY_MS) return Promise.resolve(stopSeen.answer)
    stopRun = (async () => {
      try {
        const ended = await endInstall('stop')
        const f = runFolder('stop')
        if ('answer' in f) {
          // No usable folder: the held install, if any, is ended all the same (withLeftRunning adds what was left).
          if (ended === null) return f.answer
          if (ended === 'ended') return { result: serviceNote('stopped', 'The install that was getting ready was stopped.', true) }
          if (ended === 'gone') return { result: serviceNote('stopped', 'The install had already finished getting ready.', true) }
          return { result: serviceNote('error', '') }
        }
        const a = await launch('stop', f.dir, f.ownPlace)
        if ('result' in a) remember('stop', a.result, f.dir)
        statusSeen = null
        stopSeen = { at: deps.now(), answer: a }
        return a
      } finally {
        stopRun = null
      }
    })()
    return stopRun
  }

  // ---- Quit ----

  /** Restart & update: E.Mesh keeps running through it (as Evani.Link does). */
  function leaveRunningForRestart(): void {
    leaveRunning = true
  }

  /**
   * A real Quit (or Pause all and quit): an E.Mesh that Evani.App started is stopped (its launcher's stop, outside Evani.App's
   * job so it finishes after Evani.App has gone); one the owner started himself keeps running. Restart & update leaves it.
   * An install Evani.App started that is still getting ready is ended first, only its own tree (endInstall). Both reach the
   * Rust shell before this returns, and the quit waits for the shell's answers, briefly (rust-shell/bridge/shim/app.cjs
   * ctx.track), before it tells the shell to quit.
   */
  function onQuit(): boolean {
    if (fetching) {
      fetching.ac.abort() // a download under way ends with Evani.App (nothing is put in place)
      fetching = null
    }
    if (leaveRunning || deps.platform !== 'win32') return false
    const held = !!installing
    if (held) void endInstall('quit')
    const r = readRecord()
    if (!r.startedByApp) return held
    const choice = deps.dir()
    if (!choice || ownedProblem(choice.dir) || emeshFolderProblem(choice.dir, deps.platform).problem) return held
    try {
      const c = serviceCommand(windowsDir(), choice.dir, 'stop')
      spawn(c.file, c.args, { cwd: choice.dir, env: env(), windowsHide: true, windowsVerbatimArguments: true, shell: false, detached: true, evaniNoConsoleWindow: true, stdio: 'ignore' } as SpawnOptions).unref()
      writeRecord({ ...r, startedByApp: null })
      log({ verb: 'stop', why: 'quit' })
      return true
    } catch {
      return held
    }
  }

  return {
    // Every answer carries the owner's words about an install's programs left running, while they last (endInstall).
    call: async (verb: ServiceVerb, ctx: { click: boolean; surface?: EmeshSurface }): Promise<ServiceAnswer> => withLeftRunning(await call(verb, ctx)),
    status: async (): Promise<ServiceAnswer> => withLeftRunning(await status()),
    record: readRecord,
    leaveRunningForRestart,
    onQuit,
    folderProblem: (dir: string) => emeshFolderProblem(dir, deps.platform),
    // The one folder decision (planEmeshFolder): Settings shows it, the words name it, the verbs run there.
    plan
  }
}

export type EmeshService = ReturnType<typeof createEmeshService>
