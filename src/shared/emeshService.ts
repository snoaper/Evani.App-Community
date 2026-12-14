// The E.Mesh tab's service bridge (the Evani Bible's TOOL-47; the owner, 2026-12-07, in the EVANI.Mesh chat): the built-in
// "emesh" tab may ask Evani.App for E.Mesh's state, and on the owner's own click start, stop or install it. This file is the
// plain, pure part, shared by the main process (src/main/emeshServiceCore.ts runs the command) and tests/emeshService.test.mjs:
//
//   - the four verbs, an enum: nothing the page sends ever reaches the command line, the environment or a path;
//   - the one command line Evani.App ever runs for them (cmd.exe /d /s /c ""<E.Mesh folder>\emesh.cmd" ctl <verb>"), from the
//     folder Evani.App's own setting names (never the page), refused when that folder's path could change what cmd.exe reads;
//   - the small environment the command gets (Windows' own variables and E.Mesh's; no keys, tokens or Evani.App internals);
//   - the launcher's answer read as untrusted data: its last line, size-capped, parsed as JSON, and only the known fields with
//     checked types passed on (a port must be a TCP port on this PC; nothing in it is ever run or used as a path).
//
// It is not a "run a command" ability: one hard-coded service for one built-in tab Evani.App ships. Pure: no Node, no Electron.

export const EMESH_TAB_ID = 'emesh'
export const EMESH_TAB_NAME = 'E.Mesh'
/** The tab ability (tab.json: "abilities": { "service": { "reason": "…" } }): the built-in E.Mesh tab only. */
export const SERVICE_ABILITY = 'service'

export const SERVICE_VERBS = ['status', 'start', 'stop', 'install'] as const
export type ServiceVerb = (typeof SERVICE_VERBS)[number]
export const SERVICE_METHODS: Readonly<Record<ServiceVerb, string>> = {
  status: 'evani/service/status',
  start: 'evani/service/start',
  stop: 'evani/service/stop',
  install: 'evani/service/install'
}
const METHOD_VERB = new Map<string, ServiceVerb>(SERVICE_VERBS.map((v) => [SERVICE_METHODS[v], v]))
export const isServiceMethod = (m: string): boolean => METHOD_VERB.has(m)
/** The verb a bridge method names (null: not one of the four). The verb comes from this table, never from the page. */
export const verbOfMethod = (m: unknown): ServiceVerb | null => (typeof m === 'string' ? (METHOD_VERB.get(m) ?? null) : null)
/** The verbs that change something: a real click on the visible tab every time. */
export const CLICK_VERBS: readonly ServiceVerb[] = ['start', 'stop', 'install']

// JSON-RPC error codes (the same range as the other abilities).
export const SERVICE_RPC = {
  notAllowed: -32001, // not the built-in E.Mesh tab, not its shipped copy, or an agent's copy of it
  needsClick: -32007, // start, stop and install need a real click in the visible tab
  busy: -32009, // a start or install is already under way
  cantRun: -32014, // this PC falls short of E.Mesh's hardware (or isn't Windows)
  notReady: -32015, // E.Mesh's folder isn't usable (missing, a link, no emesh.cmd): the words say what
  failed: -32016 // the launcher didn't answer in time, or its answer couldn't be read
} as const

// ---- The answer ----

export const SERVICE_STATES = ['not-installed', 'installing', 'install-failed', 'cant-run', 'stopped', 'starting', 'running', 'error'] as const
export type ServiceState = (typeof SERVICE_STATES)[number]

export interface ServiceInstall {
  step: number
  steps: number
  pct: number
  text: string
  log_tail: string
}

/** What the page gets: only these fields, each checked. */
export interface ServiceStatus {
  ok: boolean
  state: ServiceState
  port: number | null
  pid: number | null
  message: string
  last: string | null
  install: ServiceInstall | null
  already: boolean
  killed: number[]
  busy: boolean // a job is running in E.Mesh now
  download: string // the install's download size, in E.Mesh's own words (shown before Install)
  log_tail: string // the end of the server's log after a crash
  port_free: boolean | null // after Stop: whether its port is free again
  seconds: number | null // how long the launcher's step took
}

export const OUTPUT_LINE_MAX = 16 * 1024 // the launcher's last line, at most
export const OUTPUT_KEEP_MAX = 64 * 1024 // what is kept of its output while it runs (the end)
export const MESSAGE_MAX = 500
export const LAST_MAX = 300
export const INSTALL_TEXT_MAX = 300
export const LOG_TAIL_MAX = 4000
export const DOWNLOAD_MAX = 300
/** Install may first fetch Python on a PC without it (minutes) before it hands off: its call may take this long. */
export const INSTALL_CALL_TIMEOUT_MS = 10 * 60_000
/**
 * An install command still busy past its call limit is left to finish getting its installer ready, but never longer than
 * this from its start: then its whole process tree is ended and Start and Install are free again (review defect 4).
 */
export const INSTALL_HARD_CAP_MS = 45 * 60_000
/**
 * How an install command's tree was ended (Stop, the hard cap, Quit; the second review's N1). Only through the Rust shell's own
 * handle to the job it started the install in, never by a process id: 'ended' (that job: exactly what it started), 'gone' (it
 * had already finished: nothing was done), 'root' (only the command itself, through its own handle: Node's own spawn, tests),
 * 'no-tree' or 'failed' (nothing was done: what it started couldn't be proven Evani.App's own).
 */
export const TREE_ENDS = ['ended', 'gone', 'root', 'no-tree', 'failed'] as const
export type TreeEnd = (typeof TREE_ENDS)[number]
/** How long Evani.App waits for the shell to end that tree (as killTree.ts's KILL_TIMEOUT_MS); then it counts as 'failed'. */
export const END_TREE_WAIT_MS = 8000
/** The owner's words when an install's programs were left running because they couldn't be proven Evani.App's own. */
export const LEFT_RUNNING_WORDS = 'E.Mesh’s installer may still be running: Evani.App left alone every program it couldn’t be sure it had started. To stop it, click Stop in the E.Mesh tab.'
/** How long those words stay in E.Mesh's state (or until the next Install). */
export const LEFT_RUNNING_FOR_MS = 10 * 60_000
export const KILLED_MAX = 64
export const CALL_TIMEOUT_MS = 30_000
export const STATUS_EVERY_MS = 1000 // at most one status call a second, for every copy of the tab together
/** Stop: one launcher call at a time, and a second Stop within this time gets the last one's answer. */
export const STOP_EVERY_MS = 1000
/**
 * One click starts one change: after a Start or Install, another Start or Install needs a new click (a page's click counts for
 * about 5 s as Chromium's user activation does). Stop is never held back (people may need to stop it quickly).
 */
export const CLICK_WINDOW_MS = 5000

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
// Characters that change how text is shown without being seen: right-to-left and other direction overrides, zero-width marks.
const HIDDEN_MARKS = /[؜​-‏‪-‮⁠-⁤⁦-⁯﻿￹-￻]/g
// Plain text only: control characters (other than line breaks and tabs in the log) and hidden direction marks go; long text is cut.
const textOf = (v: unknown, max: number, lines = false): string =>
  typeof v !== 'string'
    ? ''
    : (lines ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '') : v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '))
        .replace(HIDDEN_MARKS, '')
        .trim()
        .slice(0, max)
const wholeIn = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : null)
/** A TCP port on this PC (the launcher only ever serves 127.0.0.1). */
export const portOf = (v: unknown): number | null => wholeIn(v, 1, 65535)
/** A Windows process id (a positive whole number below 2^32). */
export const pidOf = (v: unknown): number | null => wholeIn(v, 1, 0xffffffff)

/** The launcher's last non-empty line (null: none, or longer than the cap). */
export function lastLineOf(out: string): string | null {
  const lines = String(out ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim()
    if (!l) continue
    return l.length > OUTPUT_LINE_MAX ? null : l
  }
  return null
}

/**
 * The launcher's answer, cleaned (null: there was no readable JSON object). Only the known fields reach the page, each
 * with its type checked; an unknown state is "error". Nothing in it is ever run or used as a path.
 */
export function cleanServiceAnswer(out: string): ServiceStatus | null {
  const line = lastLineOf(out)
  if (!line || !line.startsWith('{')) return null
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObj(raw)) return null
  const state = (SERVICE_STATES as readonly string[]).includes(raw.state as string) ? (raw.state as ServiceState) : 'error'
  const inst = isObj(raw.install) ? raw.install : null
  const steps = inst ? (wholeIn(inst.steps, 0, 1000) ?? 0) : 0
  const pct = inst && typeof inst.pct === 'number' && Number.isFinite(inst.pct) ? Math.min(100, Math.max(0, Math.round(inst.pct * 10) / 10)) : 0
  const killed = Array.isArray(raw.killed) ? raw.killed.map(pidOf).filter((p): p is number => p !== null).slice(0, KILLED_MAX) : []
  return {
    ok: raw.ok === true,
    state,
    port: portOf(raw.port),
    pid: pidOf(raw.pid),
    message: textOf(raw.message, MESSAGE_MAX),
    last: typeof raw.last === 'string' ? textOf(raw.last, LAST_MAX) || null : null,
    install: inst ? { step: Math.min(wholeIn(inst.step, 0, 1000) ?? 0, steps || 1000), steps, pct, text: textOf(inst.text, INSTALL_TEXT_MAX), log_tail: textOf(inst.log_tail, LOG_TAIL_MAX, true) } : null,
    already: raw.already === true,
    killed,
    busy: raw.busy === true,
    download: textOf(raw.download, DOWNLOAD_MAX),
    log_tail: textOf(raw.log_tail, LOG_TAIL_MAX, true),
    port_free: typeof raw.port_free === 'boolean' ? raw.port_free : null,
    seconds: typeof raw.seconds === 'number' && Number.isFinite(raw.seconds) && raw.seconds >= 0 ? Math.min(Math.round(raw.seconds * 10) / 10, 86_400) : null
  }
}

/** Evani.App's own answer when the launcher couldn't give one (plain words for the page and Settings). */
export const serviceNote = (state: ServiceState, message: string, ok = false): ServiceStatus => ({
  ok,
  state,
  port: null,
  pid: null,
  message: message.slice(0, MESSAGE_MAX),
  last: null,
  install: null,
  already: false,
  killed: [],
  busy: false,
  download: '',
  log_tail: '',
  port_free: null,
  seconds: null
})

// ---- The folder and the command ----

export const EMESH_CMD = 'emesh.cmd'
/**
 * E.Mesh's own place by default: %LOCALAPPDATA%\E.Mesh, a folder of its own. Never inside a folder Evani.App's updater or
 * uninstaller owns (its install folder %LOCALAPPDATA%\Evani.App, whose programs Restart & update stops and which a full update
 * moves aside as Evani.App.previous-<run> and later deletes; the Beta's; the data folder): E.Mesh's tools and models (about
 * 30 GB) and the owner's own models must outlive every update and uninstall (the security review of 7 Dec 2026, defect 2).
 */
export const EMESH_DEFAULT_SUBDIR = ['E.Mesh'] as const
/** The folder names under %LOCALAPPDATA% and %APPDATA% that Evani.App's updater, uninstaller and dev tools own (each also with a suffix). */
export const EVANI_OWNED_PREFIX = /^evani\.app(?:$|[ .\-_])/i
/** Whether a path is inside (or is) a folder Evani.App owns under `base` (%LOCALAPPDATA% or %APPDATA%): Evani.App, Evani.App Beta, Evani.App-dev, Evani.App.previous-…. */
export function insideEvaniOwned(dir: string, base: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
  const d = norm(dir)
  const b = norm(base)
  if (!d.startsWith(`${b}\\`)) return false
  const first = d.slice(b.length + 1).split('\\')[0]
  return EVANI_OWNED_PREFIX.test(first)
}

/**
 * Why a folder can't be E.Mesh's because Evani.App owns it (null: it can): inside one of the folders under %LOCALAPPDATA% or
 * %APPDATA% that Evani.App's updates replace or its uninstall deletes (insideEvaniOwned; the second review's m3). Refused when
 * the owner chooses it, and refused to run from if a setting points there anyway.
 */
export function evaniOwnedProblem(dir: string, bases: readonly (string | undefined)[]): string | null {
  return bases.some((b) => typeof b === 'string' && !!b.trim() && insideEvaniOwned(dir, b)) ? 'That folder belongs to Evani.App (its updates replace it): choose a folder of E.Mesh’s own.' : null
}

/**
 * "Use this folder" (Settings › Tabs › E.Mesh): the folder the owner saw on the button is still the one the main process suggests
 * now; otherwise nothing is chosen (the second review's m1). The window's path is only compared, never used.
 */
export const sameSuggestion = (shown: unknown, now: string | null): boolean => typeof shown === 'string' && !!now && shown === now

/**
 * Why this folder path can't be put on a cmd.exe line (null: it can). Inside the quotes cmd.exe still reads " (ends the
 * quote), % and ! (variables) and ^; control characters and a line break end the line. Only an absolute local path on a
 * drive (C:\…) is taken: no network path, no device path, no relative path.
 */
export function cmdPathProblem(dir: unknown): string | null {
  if (typeof dir !== 'string' || !dir) return 'No folder is set.'
  if (dir.length > 240) return 'The folder’s path is too long.'
  if (!/^[A-Za-z]:\\/.test(dir)) return 'The folder must be a full path on a drive of this PC, like C:\\…'
  if (/[\u0000-\u001f"%!^<>|&*?]/.test(dir)) return 'The folder’s path has a character E.Mesh’s start command can’t take (" % ! ^ < > | & * ?).'
  if (/[\\/]\.\.?([\\/]|$)/.test(dir)) return 'The folder’s path must not have . or .. in it.'
  return null
}

/** The one command line: %SystemRoot%\System32\cmd.exe /d /s /c ""<dir>\emesh.cmd" ctl <verb>" (verbatim arguments). */
export function serviceCommand(systemRoot: string, dir: string, verb: ServiceVerb, outFile?: string): { file: string; args: string[] } {
  if (!(SERVICE_VERBS as readonly string[]).includes(verb)) throw new Error('not an E.Mesh verb')
  const bad = cmdPathProblem(dir)
  if (bad) throw new Error(bad)
  if (outFile !== undefined) {
    const badOut = cmdPathProblem(outFile)
    if (badOut) throw new Error(badOut)
  }
  if (cmdPathProblem(systemRoot)) throw new Error('Windows’ own folder (SystemRoot) can’t be read.')
  const cmd = `${dir.replace(/\\+$/, '')}\\${EMESH_CMD}`
  // A start or install runs outside Evani.App's job (it must outlive the call), where it can't be given pipes: its one line of
  // JSON goes to Evani.App's own file instead.
  const tail = outFile === undefined ? '' : ` 1>"${outFile}" 2>nul`
  return { file: `${systemRoot.replace(/\\+$/, '')}\\System32\\cmd.exe`, args: ['/d', '/s', '/c', `""${cmd}" ctl ${verb}${tail}"`] }
}

// Windows' own variables a program needs to run (and E.Mesh's own EMESH_*, CUDA's CUDA_PATH*): nothing else of Evani.App's
// environment is passed, so no key, token or Evani.App setting reaches E.Mesh.
const ENV_KEEP = [
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'PUBLIC', 'ALLUSERSPROFILE', 'COMPUTERNAME', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION'
]
const ENV_KEEP_LOWER = new Set(ENV_KEEP.map((k) => k.toLowerCase()))
/**
 * The environment E.Mesh's command gets: Evani.App's own variables on the list above only (no proxy settings, no HF_TOKEN or any
 * other key: an install behind a proxy, or a download that needs a sign-in, may fail), plus `projectRoots` from Evani.App's own
 * project list (projectRootsOf; never from a page) as EMESH_PROJECT_ROOTS, ahead of any the owner set himself.
 */
export function serviceEnv(env: Record<string, string | undefined>, o: { projectRoots?: readonly string[] } = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !v || v.length > 32_767) continue
    // Where E.Mesh may take model files from is Evani.App's own word only (ownWeightsEnv), never a variable it was started with.
    if (REUSE_KEYS.has(k.toUpperCase())) continue
    if (ENV_KEEP_LOWER.has(k.toLowerCase()) || /^EMESH_[A-Z0-9_]+$/i.test(k) || /^CUDA_PATH(_V\d+_\d+)?$/i.test(k)) out[k] = v
  }
  const roots = projectRootsOf(o.projectRoots ?? [], (p) => p)
  if (roots.length) {
    const own = Object.keys(out).find((k) => k.toUpperCase() === EMESH_PROJECT_ROOTS)
    const theirs = own ? out[own] : ''
    if (own) delete out[own]
    out[EMESH_PROJECT_ROOTS] = [...roots, ...(theirs ? [theirs] : [])].join(';').slice(0, 32_000)
  }
  return out
}

/** E.Mesh's own setting (backend/emesh/config.py): where its model weights live. */
export const EMESH_MODELS_DIR = 'EMESH_MODELS_DIR'
/** E.Mesh's own settings (backend/emesh/weights.py): the folder its setup may take model files from, and whether it may hard-link them. */
export const EMESH_REUSE_MODELS_FROM = 'EMESH_REUSE_MODELS_FROM'
export const EMESH_REUSE_LINK = 'EMESH_REUSE_LINK'
const REUSE_KEYS = new Set([EMESH_REUSE_MODELS_FROM, EMESH_REUSE_LINK])
/**
 * The environment for E.Mesh in Evani.App's own place (its default folder: a customer install, the owner's "same setup as out
 * cusotmers"): always its own models folder (EMESH_MODELS_DIR=<folder>\models, whatever the environment says in any case: a
 * value set there could name his project's models folder, which this install would then use and write; the review's m5), so
 * E.Mesh looks at no other E.Mesh's model files on this PC by itself. `donor` (Install only): the one folder Evani.App checked and
 * names for E.Mesh's setup to take its model files from (src/main/emeshWeightsCore.ts reuseDonor: the owner's own proven copy's
 * models folder only); E.Mesh hashes every file of it against its own pinned list and copies only matching files, hashed
 * again as they are copied (EMESH_REUSE_LINK=0: no hard link to his files, so his folder is never changed through this copy
 * and a file changed after its check is never kept). No donor: none is named, and E.Mesh downloads its own.
 */
export function ownWeightsEnv(env: Record<string, string>, dir: string, donor: string | null = null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (!REUSE_KEYS.has(k.toUpperCase()) && k.toUpperCase() !== EMESH_MODELS_DIR) out[k] = v
  out[EMESH_MODELS_DIR] = `${dir.replace(/[\\/]+$/, '')}\\models`
  if (donor) {
    out[EMESH_REUSE_MODELS_FROM] = donor
    out[EMESH_REUSE_LINK] = '0'
  }
  return out
}

/** E.Mesh's own setting (backend/emesh/config.py): the folders whose subfolders are Evani projects, ';'-separated. */
export const EMESH_PROJECT_ROOTS = 'EMESH_PROJECT_ROOTS'
const PROJECT_ROOTS_MAX = 32
/**
 * The folders E.Mesh looks for Evani.App's projects in (EMESH_PROJECT_ROOTS): each project's parent folder, once. E.Mesh's own
 * default is its folder's parent, which for %LOCALAPPDATA%\E.Mesh holds no project (review defect 2). Only full local paths
 * that the list can carry (no ';', no control characters).
 */
export function projectRootsOf(projectPaths: readonly unknown[], parentOf: (p: string) => string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of projectPaths) {
    if (typeof p !== 'string' || !p.trim()) continue
    const parent = parentOf(p.trim()).replace(/[\\/]+$/, '')
    if (!/^[A-Za-z]:\\./.test(parent) || /[;\u0000-\u001f]/.test(parent) || parent.length > 240) continue
    const key = parent.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(parent)
    if (out.length >= PROJECT_ROOTS_MAX) break
  }
  return out
}

// ---- Where the E.Mesh folder comes from ----

export type EmeshDirSource = 'setting' | 'default'
export interface EmeshDirChoice {
  dir: string
  source: EmeshDirSource
}

/**
 * The one folder whose emesh.cmd Evani.App runs: the folder the owner chose himself in Settings › Tabs › E.Mesh (settings.emeshDir,
 * written only by its own channel: his folder pick, or his click on a suggestion; keepEmeshDir), else Evani.App's own place for
 * E.Mesh under %LOCALAPPDATA%. Never a folder found by its name (a project that happens to be called EVANI.Mesh, a clone, a
 * shared or synced folder: those are only suggested, suggestEmeshFolder), and never anything a page sends.
 */
export function chooseEmeshDir(o: { setting?: unknown; localAppData?: string; join: (...p: string[]) => string }): EmeshDirChoice | null {
  const set = typeof o.setting === 'string' ? o.setting.trim() : ''
  if (set) return { dir: set, source: 'setting' }
  return o.localAppData ? { dir: o.join(o.localAppData, ...EMESH_DEFAULT_SUBDIR), source: 'default' } : null
}

/** A project folder's name that looks like E.Mesh's own (EVANI.Mesh, Evani Mesh, evani-mesh, …). */
export const looksLikeEmeshProject = (name: string): boolean => /^evani[ ._-]?mesh$/i.test(name)

/**
 * A project folder that looks like E.Mesh's own and holds it (emesh.cmd, `isEmeshFolder` checks it), offered in Settings ›
 * Tabs › E.Mesh as "Use this folder" when the owner hasn't chosen one and Evani.App's own place has none. Only a suggestion:
 * nothing in it runs until his own click there makes it his choice (src/main/emeshService.ts emesh:useSuggested).
 */
export function suggestEmeshFolder(o: {
  setting?: unknown
  projects: readonly unknown[]
  defaultHasEmesh: boolean
  basename: (p: string) => string
  isEmeshFolder: (dir: string) => boolean
}): string | null {
  if ((typeof o.setting === 'string' && o.setting.trim()) || o.defaultHasEmesh) return null
  const own = o.projects.find((p): p is string => typeof p === 'string' && looksLikeEmeshProject(o.basename(p)) && o.isEmeshFolder(p))
  return own ?? null
}

/**
 * Settings' general save (settings:set, any window's whole settings object) never sets, moves or clears E.Mesh's folder: it
 * stays exactly as it was. Only its own channel changes it (the owner's folder pick, his click on a suggestion, Use the default).
 */
export function keepEmeshDir(before: { emeshDir?: unknown }, after: { emeshDir?: unknown }): void {
  if (typeof before.emeshDir === 'string' && before.emeshDir) after.emeshDir = before.emeshDir
  else delete after.emeshDir
}

/**
 * The same for the owner's choice of a fresh copy over the E.Mesh in his project folder (settings.emeshFresh): only its own
 * channel (emesh:fresh, his click in Settings › Tabs › E.Mesh) sets or clears it; a general save keeps it as it was.
 */
export function keepEmeshFresh(before: { emeshFresh?: unknown }, after: { emeshFresh?: unknown }): void {
  if (before.emeshFresh === true) after.emeshFresh = true
  else delete after.emeshFresh
}

/** How E.Mesh's Install and Start go now (src/main/emeshServiceCore.ts planEmeshFolder). */
export type EmeshHow = 'folder' | 'adopt' | 'fetch' | 'none'

/** What Settings › Tabs › E.Mesh shows (src/main/emeshService.ts emeshInfo; its folder part from planInfo). */
export interface EmeshInfo {
  offered: boolean // this PC can run E.Mesh (the tab is listed)
  how: EmeshHow
  dir: string | null // the folder Install and Start use (under adopt: the E.Mesh found in his project), the one folder shown
  source: EmeshDirSource | 'found' | null
  folderProblem: string | null
  filesMissing: boolean // E.Mesh's files aren't in E.Mesh's own folder yet
  suggested: string | null // a project folder that holds E.Mesh, offered as "Use this folder" (suggestEmeshFolder); never used by itself
  adoptable: string | null // under adopt: `dir` (proven his own: emeshAdoptCore.ts), used on the owner's click
  download: { mb: number } | null // Install would first get the pinned E.Mesh version (src/shared/emeshSource.ts downloadOn)
  freshOpen: boolean // under adopt: a fresh copy can be downloaded into E.Mesh's own folder instead ("Use a fresh copy instead")
  overOwn: boolean // under fetch: the owner chose that over the E.Mesh in his project folder (he can go back to it)
  hardware: { ok: boolean; problems: string[] } // with the install's free space
  size: string // installSizeWords
  pids: number[] // what Evani.App last saw running
}

/** What Settings › Tabs › E.Mesh draws about folders (EmeshSettings.tsx), from EmeshInfo alone. */
export interface EmeshFolderLines {
  folder: string | null // the one full path in the folder row: the folder Install and Start use
  folderWords: string // that row's description
  installNote: string | null // the Install row's note while E.Mesh's files aren't in place
  installOpen: boolean // Install can do something here (the hardware and busy aside)
  suggestion: { dir: string; words: string } | null // a look-alike, only offered; never said to be the folder Install uses
  fresh: { words: string; button: string; choose: boolean } | null // the other choice: a fresh copy, or back to his own
}

/**
 * The folder lines of Settings › Tabs › E.Mesh: the folder row shows exactly `info.dir`, the folder the verbs use (the review's
 * S2: Settings can't name one folder while Install uses another); "Install uses it" is said only of that folder; a look-alike
 * is shown only as a choice.
 */
export function emeshFolderLines(info: Pick<EmeshInfo, 'how' | 'dir' | 'source' | 'filesMissing' | 'suggested' | 'download'> & Partial<Pick<EmeshInfo, 'freshOpen' | 'overOwn'>>): EmeshFolderLines {
  const folderWords =
    info.how === 'adopt'
      ? 'E.Mesh is already in this project folder of yours. Install uses it, and from then on it is E.Mesh’s folder.'
      : info.source === 'setting'
        ? 'You chose this folder. Evani.App runs E.Mesh’s start file from it, so use one only you change, not a synced or shared folder.'
        : 'E.Mesh’s own folder on this PC (updates never touch it).'
  let installNote: string | null = null
  if (info.filesMissing)
    installNote =
      info.how === 'adopt'
        ? 'E.Mesh is already in your project folder below: Install uses it.'
        : info.how === 'fetch'
          ? `Install downloads E.Mesh the way customers get it: its files${info.download ? ` (about ${info.download.mb} MB)` : ''} from E.Mesh’s GitHub page into the folder below; then its own install there downloads its tools and model files from their makers’ own sites. It asks once more before anything is downloaded.`
          : info.source === 'setting'
            ? 'E.Mesh’s own files aren’t in the folder you chose. Choose the folder that holds E.Mesh below, or Use the default.'
            : 'E.Mesh’s download isn’t switched on in this version yet. If E.Mesh is already on this PC, choose the folder that holds it below.'
  const suggestion =
    info.how !== 'adopt' && info.suggested && info.suggested !== info.dir ? { dir: info.suggested, words: 'E.Mesh is in one of your project folders. Evani.App uses it only if you choose it.' } : null
  // The other choice (the owner, 2026-12-09: "I want the same setup as out cusotmers"): beside the E.Mesh in his project folder,
  // a fresh copy into E.Mesh's own folder; once chosen, the way back to his own.
  const fresh =
    info.how === 'adopt' && info.freshOpen
      ? { words: 'Or use a fresh copy instead, the way customers get E.Mesh: its files from E.Mesh’s GitHub page into E.Mesh’s own folder on this PC (AppData › Local › E.Mesh); then its own install there downloads its tools and model files from their makers’ own sites. Your project folder is left as it is, and nothing is downloaded until you click Install.', button: 'Use a fresh copy instead', choose: true }
      : info.how === 'fetch' && info.overOwn
        ? { words: 'You chose a fresh copy over the E.Mesh in your project folder.', button: 'Use the copy in my project folder instead', choose: false }
        : null
  return { folder: info.dir, folderWords, installNote, installOpen: !info.filesMissing || info.how === 'adopt' || info.how === 'fetch', suggestion, fresh }
}

// ---- The install's plain words ----

/** The install's size, in the owner's words before it starts (from E.Mesh's hardware_spec.json disk numbers when read). */
export function installSizeWords(disk?: { weightsGb?: number; environmentGb?: number; roomGb?: number }): string {
  const w = disk?.weightsGb ?? 18
  const e = disk?.environmentGb ?? 12
  const r = disk?.roomGb ?? 5
  return `about ${Math.round(w + e)} GB to download (${Math.round(w)} GB of model files and ${Math.round(e)} GB of tools), and ${Math.round(w + e + r)} GB free space needed`
}

/**
 * E.Mesh's AMD path's own install size (hardware_spec.json gpu.amd install_gb, and the free space it needs: EmeshAmdSpec.freeGb),
 * in the words the tab puts after "It is ", with what it is.
 */
export function amdInstallSizeWords(amd: { installGb?: number; freeGb?: number }): string {
  const dl = amd.installGb ? `about ${Math.round(amd.installGb)} GB to download` : 'a download of several GB'
  return `${dl}${amd.freeGb ? `, and ${Math.round(amd.freeGb)} GB free space needed` : ''}, for E.Mesh’s AMD path (an early test version)`
}

/**
 * What is left to download when the model files are copied from the E.Mesh copy already on this PC: E.Mesh's tools only. The
 * free space stays the whole install's (the copies take the same room as a download).
 */
export function reuseSizeWords(disk?: { weightsGb?: number; environmentGb?: number; roomGb?: number }): string {
  const w = disk?.weightsGb ?? 18
  const e = disk?.environmentGb ?? 12
  const r = disk?.roomGb ?? 5
  return `about ${Math.round(e)} GB of tools to download, and ${Math.round(w + e + r)} GB free space needed`
}
