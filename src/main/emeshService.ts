// E.Mesh's service in the running app (the Evani Bible's TOOL-47; the rules: src/shared/emeshService.ts and
// src/main/emeshServiceCore.ts). Wires the core to Evani.App: the E.Mesh folder from Evani.App's own setting (Settings › Tabs ›
// E.Mesh: settings.emeshDir), the hardware gate from E.Mesh's own hardware_spec.json (its folder's, else the copy shipped in the
// built-in tab), this PC's graphics cards from the GPU guard, the built-in tab's shipped files (its page must be exactly them for
// Start, Stop and Install), Settings' Install button, and a real Quit (an E.Mesh Evani.App started is stopped; Restart & update
// leaves it running). Nothing here starts, installs or downloads anything by itself: only the owner's click does. On his
// Install or Start click an E.Mesh already on this PC that proves to be his own checkout (emeshAdoptCore.ts) becomes E.Mesh's
// folder through the same function as Settings' "Use this folder" (setEmeshFolder), unless he chose a fresh copy instead
// (Settings' "Use a fresh copy instead": settings.emeshFresh). On a PC without one, or after that choice, Install downloads
// the version pinned and proven when this Evani.App was built (src/shared/emeshSourcePin.ts, emeshFetchCore.ts) into E.Mesh's own
// folder, on his second Install click after words saying what, from where, into which folder and how big.

import { app, BrowserWindow, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createEmeshService, emeshFolderProblem, isEmeshFolder, planInfo, type EmeshHardware, type EmeshService } from './emeshServiceCore'
import { adoptableFolder, createRealPaths } from './emeshAdoptCore'
import { fetchEmesh } from './emeshFetchCore'
import { EMESH_SOURCE_PIN, EMESH_SOURCE_REPO, EMESH_WEIGHTS_PIN } from '../shared/emeshSourcePin'
import { reuseDonor } from './emeshWeightsCore'
import { downloadOn } from '../shared/emeshSource'
import { EMESH_TAB_PINS } from '../shared/emeshTabPins'
import { builtinTabRoots } from './commons'
import { gpuStatus } from './gpuGuard'
import { freeDiskMb, thisPc } from './emeshProbeCore'
import { emeshGpusOf, hardwareGate, listPurposeOf, parseHardwareSpec, plainProblems } from '../shared/emesh'
import { EMESH_TAB_ID, amdInstallSizeWords, chooseEmeshDir, evaniOwnedProblem, installSizeWords, sameSuggestion, suggestEmeshFolder, type EmeshDirChoice, type EmeshInfo, type ServiceStatus } from '../shared/emeshService'
import { getState, updateState } from './store'
import { setEmeshLeaveRunning } from './emeshLeave'
import { setEmeshGpus } from './promptEngineer'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const SPEC_IN_FOLDER = ['backend', 'emesh', 'hardware_spec.json']
const SPEC_IN_TAB = 'hardware_spec.json'
const LOG_MAX = 1024 * 1024
const OFFERED_FOR_MS = 60_000

const dataDir = (): string => app.getPath('userData')

// The built-in tab's shipped folder (the first root that has it).
function shippedTabDir(): string | null {
  for (const root of builtinTabRoots()) {
    const dir = path.join(root, EMESH_TAB_ID)
    try {
      if (fs.statSync(path.join(dir, 'tab.json')).isFile()) return dir
    } catch {
      // not in this root
    }
  }
  return null
}

/** The E.Mesh folder: the one the owner chose in Settings › Tabs › E.Mesh, else Evani.App's own place under %LOCALAPPDATA%. */
export function emeshDir(): EmeshDirChoice | null {
  return chooseEmeshDir({ setting: getState().settings.emeshDir, localAppData: process.env.LOCALAPPDATA, join: path.join })
}

// Project folders' real paths, looked up off the main thread with a time limit each and cached (emeshAdoptCore.ts): a project
// on a network drive that is away never holds up the app while it looks for an E.Mesh folder. Its answers changing tells the
// windows to look again.
const realPaths = createRealPaths({ changed: () => onChange() })
// A folder whose real path is known and on a drive of this PC: only then is it read on the spot (isEmeshFolder).
const localNow = (dir: string): boolean => {
  const r = realPaths.lookup(dir)
  return r?.state === 'real' && /^[A-Za-z]:[\\/]/.test(r.real)
}

/** A project folder that holds E.Mesh, offered in Settings as "Use this folder" (never used until the owner clicks it). */
export function emeshSuggestion(): string | null {
  const s = getState()
  const choice = emeshDir()
  return suggestEmeshFolder({
    setting: s.settings.emeshDir,
    projects: s.projects.map((p) => p.path),
    defaultHasEmesh: !!choice && choice.source === 'default' && isEmeshFolder(choice.dir),
    basename: path.basename,
    isEmeshFolder: (d) => localNow(d) && isEmeshFolder(d)
  })
}

// A Collaborate shared project (src/main/collab/service.ts keeps its state under the data folder's collab/share/<id>): others
// can change its files, so an E.Mesh in it is never used without the owner choosing it in Settings.
const collabShared = (projectId: string): boolean => {
  try {
    return fs.existsSync(path.join(dataDir(), 'collab', 'share', String(projectId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'project'))
  } catch {
    return true
  }
}

/**
 * An E.Mesh already on this PC that Install or Start uses on the owner's click (TOOL-47): only while he chose no folder and
 * E.Mesh's own place has none, and only a registered project that proves to be his own E.Mesh checkout (emeshAdoptCore.ts).
 */
export function emeshAdoptable(): { dir: string; name: string } | null {
  const s = getState()
  if (typeof s.settings.emeshDir === 'string' && s.settings.emeshDir.trim()) return null
  const choice = emeshDir()
  if (!choice || choice.source !== 'default' || isEmeshFolder(choice.dir)) return null
  return adoptableFolder({
    projects: s.projects.filter((p) => !p.quickChat).map((p) => ({ id: p.id, path: p.path })),
    env: process.env,
    repo: EMESH_SOURCE_REPO,
    shared: collabShared,
    real: realPaths.lookup
  })
}

/**
 * The owner's own E.Mesh copy that Evani.App knows on this PC, as the place an install in Evani.App's own place may copy E.Mesh's
 * model files from (emeshWeightsCore.ts reuseDonor): the same proof and refusals as using it (adoptableFolder), whether or not
 * E.Mesh's own place already holds E.Mesh; none while the owner chose a folder of his own (Install then runs there).
 */
export function emeshKnownCopy(): { dir: string; name: string } | null {
  const s = getState()
  if (typeof s.settings.emeshDir === 'string' && s.settings.emeshDir.trim()) return null
  return adoptableFolder({
    projects: s.projects.filter((p) => !p.quickChat).map((p) => ({ id: p.id, path: p.path })),
    env: process.env,
    repo: EMESH_SOURCE_REPO,
    shared: collabShared,
    real: realPaths.lookup
  })
}

/**
 * Makes `picked` E.Mesh's folder (settings.emeshDir): the one way a found folder becomes it, for Settings' "Use this folder"
 * and for Install or Start using an E.Mesh already on this PC. Checked again here. Null when done, else why not.
 */
export function setEmeshFolder(picked: string): string | null {
  const owned = ownedProblem(picked)
  if (owned) return owned
  const f = emeshFolderProblem(picked)
  if (f.problem) return f.problem
  updateState((s) => {
    s.settings = { ...s.settings, emeshDir: picked }
  })
  offeredSeen = null
  return null
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  } catch {
    return null
  }
}

// E.Mesh's own hardware spec: its folder's (when the folder is a usable E.Mesh folder), else the copy shipped with the tab.
function specRaw(dir: string | null): unknown {
  if (dir && !emeshFolderProblem(dir).problem) {
    const own = readJson(path.join(dir, ...SPEC_IN_FOLDER))
    if (own) return own
  }
  const tab = shippedTabDir()
  return tab ? readJson(path.join(tab, SPEC_IN_TAB)) : null
}

// The nearest folder that exists on the way to `dir` (free space for a folder not made yet).
function nearestExisting(dir: string): string {
  let at = path.resolve(dir)
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(at)) return at
    const up = path.dirname(at)
    if (up === at) break
    at = up
  }
  return at
}

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {})

/** The hardware gate for this PC (newInstall: with the install's free space). No readable spec: it fails, quietly. */
export function emeshHardware(o: { newInstall: boolean; dir: string | null; purpose?: 'make' | 'list' }): EmeshHardware {
  if (process.platform !== 'win32') return { ok: false, problems: ['E.Mesh runs on Windows PCs only'] }
  const raw = specRaw(o.dir)
  const spec = parseHardwareSpec(raw)
  if (!spec) return { ok: false, problems: ['Evani.App can’t read what E.Mesh needs'] }
  const gpus = emeshGpusOf(gpuStatus().cards)
  const disk = o.newInstall && o.dir ? freeDiskMb(nearestExisting(o.dir)) : undefined
  const gate = hardwareGate(spec, { ...thisPc(gpus), ...(disk !== undefined ? { freeDiskMb: disk } : {}) }, { newInstall: o.newInstall, purpose: o.purpose ?? 'make' })
  const d = obj(obj(raw).disk)
  const num = (k: string) => (typeof d[k] === 'number' && Number.isFinite(d[k] as number) ? (d[k] as number) : undefined)
  // E.Mesh's AMD path (gpu.amd, an early test): its own size and words; on NVIDIA nothing is added.
  const amd = gate.backend === 'rocm' && spec.amd ? { card: gate.card ?? '', size: amdInstallSizeWords(spec.amd), ...(spec.amd.driverWords ? { driverWords: spec.amd.driverWords } : {}) } : null
  return { ok: gate.ok, problems: plainProblems(gate.problems, raw), disk: { weightsGb: num('weights_gb'), environmentGb: num('environment_gb'), roomGb: num('room_gb') }, ...(amd ? { amd } : {}) }
}

// Whether the built-in E.Mesh tab is offered on this PC (the owner, 4 Dec 2026: "offered only to people that have the capable
// hardware"): looked at again at most once a minute.
let offeredSeen: { at: number; ok: boolean } | null = null
export function emeshOffered(): boolean {
  if (offeredSeen && Date.now() - offeredSeen.at < OFFERED_FOR_MS) return offeredSeen.ok
  let ok = false
  try {
    // Listed on any maker's card with enough memory once the tab this Evani.App ships handles one (its own spec says
    // gpu.any_vendor, TOOL-47); Start and Install still check the make gate (emeshServiceCore.ts call).
    const tab = shippedTabDir()
    const purpose = listPurposeOf(tab ? readJson(path.join(tab, SPEC_IN_TAB)) : null)
    ok = emeshHardware({ newInstall: false, dir: emeshDir()?.dir ?? null, purpose }).ok
  } catch {
    ok = false
  }
  offeredSeen = { at: Date.now(), ok }
  return ok
}

// The built-in tab's files as this Evani.App was built with them (src/shared/emeshTabPins.ts, a build-time constant written only by
// scripts/emesh-tab-vendor.mjs --take): every E.Mesh service call needs the shipped folder on disk to be exactly these and the
// page to have been served nothing else (customTabsCore.ts folderMatchesPins, pinnedNow). Never read from the folder itself, so
// a file changed in place after the build can't make itself the pin.
export function emeshPins(): Readonly<Record<string, string>> {
  return EMESH_TAB_PINS
}

function log(entry: Record<string, unknown>): void {
  try {
    const file = path.join(dataDir(), 'logs', 'emesh-service.log')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > LOG_MAX) fs.renameSync(file, `${file}.1`)
    } catch {
      // no log yet
    }
    fs.appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`)
  } catch {
    // logging never stops a call
  }
}

let service: EmeshService | null = null
let onChange: () => void = () => {}
export function emeshService(): EmeshService {
  if (!service)
    service = createEmeshService({
      platform: process.platform,
      env: process.env,
      dir: emeshDir,
      suggestion: emeshSuggestion,
      adoptable: emeshAdoptable,
      // Only the folder the service was handed by emeshAdoptable a moment ago, checked again; the same function as "Use this folder".
      adopt: (dir) => (emeshAdoptable()?.dir === dir ? setEmeshFolder(dir) : 'E.Mesh’s folder has changed: look at the E.Mesh tab again, then click Install.'),
      // Only the build-time pin, only into E.Mesh's own default folder (the plan's), only on the owner's consenting click.
      fetch: (dest, o) => fetchEmesh(dest, { repo: EMESH_SOURCE_REPO, pin: EMESH_SOURCE_PIN, signal: o.signal, onProgress: o.onProgress }),
      // On for a whole, re-proven pin (src/shared/emeshSource.ts downloadOn); fetchEmesh asks it again first.
      fetchReady: () => downloadOn(EMESH_SOURCE_PIN),
      fetchBytes: () => EMESH_SOURCE_PIN.bytes,
      // The owner's own choice in Settings of a fresh copy over the E.Mesh in his project folder.
      preferFresh: () => getState().settings.emeshFresh === true,
      // Model files copied from his own proven E.Mesh copy only, against E.Mesh's own list as pinned at build time.
      reuse: (install) => reuseDonor({ known: emeshKnownCopy(), pin: { weights: EMESH_SOURCE_PIN.weights, files: EMESH_WEIGHTS_PIN }, install }),
      // Evani.App's own projects: their parent folders tell E.Mesh where to find them (EMESH_PROJECT_ROOTS).
      projectPaths: () => getState().projects.map((p) => p.path),
      hardware: (o) => emeshHardware({ newInstall: o.newInstall, dir: o.dir }),
      dataDir: dataDir(),
      now: () => Date.now(),
      log,
      changed: () => onChange()
    })
  return service
}

// Restart & update: E.Mesh keeps running through it (pauseControl.ts calls this through emeshLeave.ts, beside Evani.Link's).
setEmeshLeaveRunning(() => service?.leaveRunningForRestart())

/** A real Quit (or Pause all and quit): an E.Mesh that Evani.App started is stopped; one the owner started keeps running. */
export function emeshServiceOnQuit(): void {
  try {
    emeshService().onQuit()
  } catch {
    // quitting goes on
  }
}

// A folder Evani.App's updates replace or its uninstall deletes can't be E.Mesh's (the second review's m3).
const ownedProblem = (dir: string): string | null => evaniOwnedProblem(dir, [process.env.LOCALAPPDATA, process.env.APPDATA])

export function emeshInfo(): EmeshInfo {
  // The folder part is the service's own plan (planEmeshFolder through planInfo): the folder Settings shows is the one the
  // state's words name and Install and Start use (the review's S2).
  const p = emeshService().plan()
  const hw = emeshHardware({ newInstall: true, dir: p.dir })
  return {
    offered: emeshOffered(),
    ...planInfo(p, EMESH_SOURCE_PIN.bytes),
    hardware: { ok: hw.ok, problems: hw.problems },
    size: hw.amd?.size || installSizeWords(hw.disk),
    pids: emeshService().record().pids.map((p) => p.pid)
  }
}

export function registerEmeshService(handle: Handle, o: { changed?: () => void } = {}): void {
  onChange = () => o.changed?.()
  // The prompt engine's E.Mesh gate (TOOL-46) gets the same card facts as Install (emeshGpusOf: with each card's name and AMD
  // driver, for gpu.amd's match rule). index.ts sets it first; this replaces it here so index.ts stays as it was.
  setEmeshGpus(() => emeshGpusOf(gpuStatus().cards))
  handle('emesh:info', () => emeshInfo())
  handle('emesh:status', async (): Promise<{ status?: ServiceStatus; error?: string }> => {
    if (!emeshOffered()) return { error: 'This PC can’t run E.Mesh.' }
    const r = await emeshService().status()
    return 'result' in r ? { status: r.result } : { error: r.error.message }
  })
  // Settings' Install button: Evani.App's own page, and the window says whether a real click made the call.
  handle('emesh:install', async (gesture: unknown): Promise<{ status?: ServiceStatus; error?: string }> => {
    if (!emeshOffered()) return { error: 'This PC can’t run E.Mesh, so nothing was installed.' }
    const r = await emeshService().call('install', { click: gesture === true, surface: 'settings' })
    return 'result' in r ? { status: r.result } : { error: r.error.message }
  })
  // Choose E.Mesh's folder: only a folder that holds E.Mesh (its emesh.cmd, no links on the way) is kept.
  handle('emesh:chooseDir', async (): Promise<{ info: EmeshInfo; error?: string }> => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const opts = { title: 'Choose E.Mesh’s folder', properties: ['openDirectory' as const] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const picked = r.canceled ? '' : (r.filePaths[0] ?? '')
    if (!picked) return { info: emeshInfo() }
    const owned = ownedProblem(picked)
    if (owned) return { info: emeshInfo(), error: owned }
    const f = emeshFolderProblem(picked)
    if (f.problem) return { info: emeshInfo(), error: f.cmdMissing ? 'That folder doesn’t hold E.Mesh (no emesh.cmd in it).' : f.problem }
    updateState((s) => {
      s.settings = { ...s.settings, emeshDir: picked }
    })
    offeredSeen = null
    return { info: emeshInfo() }
  })
  // "Use this folder" on the suggestion (a project folder that holds E.Mesh): the owner's own click in Settings, and the folder is
  // the one main suggests now, checked again. The window sends the folder it showed only to be compared: when main's suggestion
  // is another one by now, nothing is chosen (the second review's m1); its path is never used.
  handle('emesh:useSuggested', (gesture: unknown, shown: unknown): { info: EmeshInfo; error?: string } => {
    if (gesture !== true) return { info: emeshInfo(), error: 'Choosing E.Mesh’s folder needs your click.' }
    // The suggestion Settings shows: the plan's own (emeshInfo), never one worked out another way.
    const picked = emeshService().plan().suggested
    if (!picked) return { info: emeshInfo(), error: 'There’s no E.Mesh folder to use now.' }
    if (!sameSuggestion(shown, picked)) return { info: emeshInfo(), error: 'The suggested folder has changed: look at it again, then click Use this folder.' }
    const problem = setEmeshFolder(picked)
    if (problem) return { info: emeshInfo(), error: problem }
    return { info: emeshInfo() }
  })
  // "Use a fresh copy instead" (on) and "Use the copy in my project folder instead" (off): the owner's own click in
  // Settings, never a page's. It only changes which way Install goes; nothing is downloaded until his Install clicks.
  handle('emesh:fresh', (gesture: unknown, on: unknown): { info: EmeshInfo; error?: string } => {
    if (gesture !== true) return { info: emeshInfo(), error: 'This choice needs your click.' }
    updateState((s) => {
      if (on === true) s.settings = { ...s.settings, emeshFresh: true }
      else {
        const { emeshFresh: _gone, ...rest } = s.settings
        s.settings = rest
      }
    })
    return { info: emeshInfo() }
  })
  handle('emesh:useDefaultDir', () => {
    updateState((s) => {
      const { emeshDir: _gone, ...rest } = s.settings
      s.settings = rest
    })
    offeredSeen = null
    return emeshInfo()
  })
}
