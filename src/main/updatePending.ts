// Whether Restart & update has anything to install (rules: src/shared/updatePending.ts),
// and what it would change (rules: src/shared/updateKind.ts).
//
// The running build: the stamp the updater writes into out/main
// (vibedeck-build.json), read once at startup, with its `fingerprint`. Builds
// made by an updater from before fingerprints have none: then the fingerprint
// is taken from the working tree at startup, but only if no build file changed
// since the build (kept in <userData>/update/running-fingerprint.json, keyed
// by the build time); otherwise it's unknown and the update is offered.
//
// What changed: the running build's manifest (each build file's hash) next to
// its stamp (vibedeck-build-files.json; the updater writes it), else the one
// kept in <userData>/update/running-manifest.json, which is taken from the
// working tree the first time its fingerprint matches the running build's
// (e.g. straight after an update). With the bundles' file lists
// (out/<bundle>/vibedeck-modules.json) that says whether only the window
// changed, so the update can be applied without pausing (liveUpdate.ts).
// A window update replaces the running build's notes here (adoptRunningBuild).
//
// The Rust app built from this repo (shellSelfBuild.ts): the stamp's
// `fingerprint` is the Rust build's (rust-shell/scripts/shellFingerprint.mjs),
// compared with the same fingerprint of the repo; rust-shell/ is watched too.
// In the Rust app an update is never a window-only one (SHELL_NOT_LIVE).
//
// Checked again: on changes in Evani.App's folder (its own watcher, debounced),
// every minute, when the window gets focus (the window asks), and when someone
// asks (Settings › Check for updates, EVANI AI, the orchestrator's tool). The window
// and the tray get the result when it changes ('update:pending').

import { app, type WebContents } from 'electron'
import chokidar from 'chokidar'
import { ignoredUpdatePath, watchBuildSources, type SourceWatch } from './updateSourceWatch'
import fs from 'node:fs'
import path from 'node:path'
import {
  MANIFEST_FILE,
  MODULES_FILE,
  computeFingerprintAsync,
  fingerprintFilesAsync,
  fingerprintOfHashes,
  listBuildInputsAsync,
  newestInputTime,
  type Fingerprint,
  type FingerprintCache
} from '../../scripts/buildFingerprint.mjs'
import { computeShellFingerprintAsync } from '../../rust-shell/scripts/shellFingerprint.mjs'
import { SHELL_NOT_LIVE, inShell, selfBuilt, updateSourceDir } from './shellSelfBuild'
import type { BuildInfo } from '../shared/types'
import { canAdoptFingerprint, decideUpdatePending, outRebuiltSince, type UpdatePendingState } from '../shared/updatePending'
import { UNKNOWN_MANIFEST, changedFiles, classifyChanges, unknownKind, type BundleFiles, type UpdateKind } from '../shared/updateKind'
import { manifestJson, readBundleFiles, readManifest, type LiveCheck, type Manifest } from './liveUpdateCore'
import { DISRUPTIVE_FILE, disruptiveFor, parseDisruptive } from '../shared/disruptiveUpdate'
import { afterHealthReport } from './health'
import shippedDisruptive from '../shared/disruptiveUpdate.json' with { type: 'json' }

const startedAt = Date.now()
const stampFile = () => path.join(__dirname, 'vibedeck-build.json')
const outMain = () => path.join(__dirname, 'index.js')
const outDir = () => path.join(__dirname, '..')
const sidecarFile = () => path.join(app.getPath('userData'), 'update', 'running-fingerprint.json')
const manifestSidecar = () => path.join(app.getPath('userData'), 'update', 'running-manifest.json')
const appDir = () => updateSourceDir()

// The folder's fingerprint now, the same kind as the running build's.
const treeFingerprint = (): Promise<Fingerprint | null> => (selfBuilt() ? computeShellFingerprintAsync(appDir(), cache) : computeFingerprintAsync(appDir(), cache))

function readStamp(): BuildInfo | null {
  try {
    return JSON.parse(fs.readFileSync(stampFile(), 'utf8')) as BuildInfo
  } catch {
    return null
  }
}

// The build as it was when Evani.App started (out/ may be rebuilt under it
// later), or as a window update left it (adoptRunningBuild).
let startStamp = readStamp()
// Which source files each of its bundles was made from (null: not known).
let bundles: BundleFiles | null = readBundleFiles(outDir(), MODULES_FILE)
let manifest: Manifest | null = null

let unavailable: () => string | undefined = () => undefined
let ui: WebContents | null = null
const listeners: ((state: UpdatePendingState) => void)[] = []
const cache: FingerprintCache = new Map()
let running: Promise<string | null> | null = null
let state: UpdatePendingState = { pending: false, reason: 'Not checked yet.', checkedAt: 0 }
let inFlight: Promise<UpdatePendingState> | null = null
let again = false
let watcher: SourceWatch | null = null
let interval: NodeJS.Timeout | null = null
let debounce: NodeJS.Timeout | null = null
// The working tree as of the last check (what a window update would build).
let lastTree: Fingerprint | null = null
// Trees a window update found to change more than the window (by fingerprint).
const notLive = new Map<string, string>()

const DEBOUNCE_MS = 1500
const EVERY_MS = 60_000

async function runningFingerprint(): Promise<string | null> {
  const stamp = startStamp
  if (!stamp) return null
  if (stamp.fingerprint) return stamp.fingerprint
  // The Rust build's fingerprint can't be taken from the folder later.
  if (selfBuilt()) return null
  try {
    const kept = JSON.parse(fs.readFileSync(sidecarFile(), 'utf8')) as { builtAt?: string; fingerprint?: string }
    if (kept.fingerprint && kept.builtAt === stamp.builtAt) return kept.fingerprint
  } catch {
    // None kept yet.
  }
  const files = await listBuildInputsAsync(appDir())
  if (!files || !canAdoptFingerprint({ builtAt: stamp.builtAt, newestInputMtime: newestInputTime(appDir(), files) })) return null
  const { fingerprint } = await fingerprintFilesAsync(appDir(), files, cache)
  try {
    fs.mkdirSync(path.dirname(sidecarFile()), { recursive: true })
    fs.writeFileSync(sidecarFile(), JSON.stringify({ builtAt: stamp.builtAt, fingerprint, adoptedAt: new Date().toISOString() }, null, 2))
  } catch {
    // Taken again next start.
  }
  return fingerprint
}

function outMainMtime(): number | null {
  try {
    return fs.statSync(outMain()).mtimeMs
  } catch {
    return null
  }
}

// The running build's manifest: next to its stamp, else the one kept from an
// earlier check, else the working tree's when it matches the build exactly.
function runningManifest(runningFp: string, tree: Fingerprint | null): Manifest | null {
  if (manifest?.fingerprint === runningFp) return manifest
  manifest =
    readManifest(path.join(__dirname, MANIFEST_FILE), runningFp, fingerprintOfHashes) ?? readManifest(manifestSidecar(), runningFp, fingerprintOfHashes)
  if (!manifest && tree?.fingerprint === runningFp) {
    manifest = { fingerprint: runningFp, files: tree.hashes }
    try {
      fs.mkdirSync(path.dirname(manifestSidecar()), { recursive: true })
      fs.writeFileSync(manifestSidecar(), manifestJson(manifest, { builtAt: startStamp?.builtAt ?? null, adoptedAt: new Date().toISOString() }))
    } catch {
      // Taken again on a later check.
    }
  }
  return manifest
}

function kindOf(runningFp: string | null, tree: Fingerprint | null, outRebuilt: boolean): UpdateKind {
  if (inShell()) return unknownKind(SHELL_NOT_LIVE)
  if (outRebuilt) return unknownKind('A newer build of Evani.App is waiting to start, so this update uses Restart & update.')
  if (!runningFp || !tree) return unknownKind(UNKNOWN_MANIFEST)
  const m = runningManifest(runningFp, tree)
  if (!m) return unknownKind(UNKNOWN_MANIFEST)
  const kind = classifyChanges(changedFiles(m.files, tree.hashes), bundles)
  const found = notLive.get(tree.fingerprint)
  return kind.live && found ? { ...kind, live: false, reason: found } : kind
}

// An installed copy (app.isPackaged): what to install comes from its download
// updater (appUpdate.ts), not from a folder of code.
let packagedSource: (() => UpdatePendingState) | null = null
export function usePackagedUpdates(source: () => UpdatePendingState): void {
  packagedSource = source
}

// A disruptive update (src/shared/disruptiveUpdate.ts): the folder's switch names an id this build didn't ship with.
// The switch is read from the folder only (a downloaded release doesn't carry it yet).
function folderDisruptive(): ReturnType<typeof disruptiveFor> {
  try {
    const incoming = parseDisruptive(fs.readFileSync(path.join(appDir(), DISRUPTIVE_FILE), 'utf8'))
    return disruptiveFor(incoming, parseDisruptive(shippedDisruptive)?.id ?? null)
  } catch {
    return null
  }
}

async function compute(): Promise<UpdatePendingState> {
  if (packagedSource) return packagedSource()
  const why = unavailable()
  if (why) return decideUpdatePending({ unavailable: why, running: null, current: null, outRebuilt: false })
  running ??= runningFingerprint().catch(() => null)
  const [runningFp, current] = await Promise.all([running, treeFingerprint().catch(() => null)])
  lastTree = current
  const outRebuilt = outRebuiltSince({ startedAt, outMainMtime: outMainMtime(), startBuiltAt: startStamp?.builtAt ?? null, nowBuiltAt: readStamp()?.builtAt ?? null })
  const decided = decideUpdatePending({ running: runningFp, current: current?.fingerprint ?? null, outRebuilt })
  // Learnt as soon as the folder matches the running build (nothing pending).
  if (runningFp && current?.fingerprint === runningFp && !inShell()) runningManifest(runningFp, current)
  if (decided.pending) decided.kind = kindOf(runningFp, current, outRebuilt)
  const disruptive = decided.pending ? folderDisruptive() : null
  if (disruptive) decided.disruptive = disruptive
  const builtAt = Date.parse(startStamp?.builtAt ?? '')
  if (Number.isFinite(builtAt)) decided.runningBuiltAt = builtAt
  decided.startedAt = startedAt
  return decided
}

function publish(next: UpdatePendingState): void {
  const changed =
    next.pending !== state.pending ||
    next.reason !== state.reason ||
    next.kind?.live !== state.kind?.live ||
    next.kind?.reason !== state.kind?.reason ||
    next.runningBuiltAt !== state.runningBuiltAt ||
    next.download?.url !== state.download?.url ||
    next.disruptive?.id !== state.disruptive?.id ||
    state.checkedAt === 0
  state = next
  if (!changed) return
  if (ui && !ui.isDestroyed()) ui.send('update:pending', state)
  for (const l of listeners) l(state)
}

// Check now (one at a time; a request during a check runs one more after it).
export function checkUpdatePending(): Promise<UpdatePendingState> {
  if (inFlight) {
    again = true
    return inFlight
  }
  inFlight = (async () => {
    try {
      do {
        again = false
        publish(await compute())
      } while (again)
    } catch (e) {
      console.error(`[update] couldn't check for changes: ${(e as Error).message}`)
      // Can't tell: offer the update, so there's always a way to install.
      publish(decideUpdatePending({ running: null, current: null, outRebuilt: false }))
    } finally {
      inFlight = null
    }
    return state
  })()
  return inFlight
}

// The launch-time question for the "Update now" notice (startupGateCore.ts): is a
// new version surely ready? Settled within `timeoutMs`, whatever the check does: slow,
// failing or unsure ("can't tell, offered to be safe") all say no. The check itself
// goes on and publishes as usual. Uses the same check as the Restart & update button.
export async function updateReadyAtLaunch(options: { unavailable: () => string | undefined; timeoutMs: number }): Promise<boolean> {
  unavailable = options.unavailable
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), options.timeoutMs)
  })
  try {
    const s = await Promise.race([checkUpdatePending().catch(() => null), timeout])
    return !!s && s.pending && !s.unavailable && (s.certain === true || !!s.ready)
  } finally {
    clearTimeout(timer)
  }
}

// The last result, or a fresh one if it's older than `maxAgeMs`.
export function getUpdatePending(maxAgeMs = 5_000): Promise<UpdatePendingState> {
  return state.checkedAt && Date.now() - state.checkedAt <= maxAgeMs ? Promise.resolve(state) : checkUpdatePending()
}

export const updatePendingNow = () => state

// The build that's running (its commit, for "What's in this update").
export const runningBuild = (): BuildInfo | null => startStamp

// The running build's fingerprint and the working tree's now (null: unknown),
// for "What's in this update" (src/main/updateSummary.ts).
export async function updateFingerprints(): Promise<{ running: string | null; current: string | null }> {
  if (unavailable()) return { running: null, current: null }
  running ??= runningFingerprint().catch(() => null)
  const [runningFp, current] = await Promise.all([running, treeFingerprint().catch(() => null)])
  return { running: runningFp, current: current?.fingerprint ?? null }
}

// ---- Window updates (liveUpdate.ts) ----

// A fresh check, for a window update about to start: can it, and what would it build?
export async function liveCheck(): Promise<LiveCheck> {
  const s = await checkUpdatePending()
  const tree = lastTree
  return {
    pending: s.pending,
    live: !!s.kind?.live,
    reason: s.kind?.reason ?? s.reason,
    current: tree ? { fingerprint: tree.fingerprint, files: tree.hashes } : null
  }
}

let previous: { stamp: BuildInfo | null; running: Promise<string | null> | null; manifest: Manifest | null; bundles: BundleFiles | null } | null = null

// A window update has replaced the running build's notes (its stamp, manifest
// and file lists in out/): this is the running build from now on.
export function adoptRunningBuild(stamp: BuildInfo, m: Manifest, lists: BundleFiles | null): void {
  previous = { stamp: startStamp, running, manifest, bundles }
  startStamp = stamp
  running = Promise.resolve(stamp.fingerprint ?? null)
  manifest = m
  bundles = lists
}

// The window update was rolled back: back to the build before it.
export function restoreRunningBuild(): void {
  if (!previous) return
  ;({ stamp: startStamp, running, manifest, bundles } = previous)
  previous = null
}

// Building this tree showed it changes more than the window: offer Restart & update for it.
export function markNotLive(fingerprint: string, reason: string): void {
  notLive.set(fingerprint, reason)
}

export function onUpdatePendingChange(cb: (state: UpdatePendingState) => void): void {
  listeners.push(cb)
}

export function setUpdatePendingUi(webContents: WebContents): void {
  ui = webContents
}

function soon(): void {
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => {
    debounce = null
    void checkUpdatePending()
  }, DEBOUNCE_MS)
}

// Start watching (not in headless runs: tests, the updater's smoke test). The first check reads every build file and the
// watcher looks through the folders, so both wait for this start's healthy report (now, unless Restart & update is
// checking this start): 17 Nov 2026, the first check's hashing held a new version's main thread 20-30 s on a loaded PC
// and it never reported healthy in time (tests/startHealthStalls.test.mjs). The "Update now" notice's own check
// (updateReadyAtLaunch) never runs in a start the updater checks (health.ts startupNoticeEligible).
export function startUpdatePending(options: { unavailable: () => string | undefined }): void {
  unavailable = options.unavailable
  afterHealthReport(0, () => watchFolder())
}

function watchFolder(): void {
  void checkUpdatePending()
  if (packagedSource || unavailable() || watcher) return
  const root = appDir()
  // The Rust build's own inputs too (shellFingerprint.mjs), when it's built from here.
  const shell = selfBuilt() ? ['rust-shell/shell', 'rust-shell/procown', 'rust-shell/bridge', 'rust-shell/Cargo.toml', 'rust-shell/Cargo.lock', 'rust-shell/node-pin.json', 'rust-shell/scripts'] : []
  const targets = ['src', 'scripts', 'resources', 'package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.json', 'index.html', ...shell]
    .map((p) => path.join(root, p))
    .filter((p) => fs.existsSync(p))
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      watcher = watchBuildSources(targets, soon)
    } else {
      const fallback = chokidar.watch(targets, { ignoreInitial: true, ignored: ignoredUpdatePath })
      fallback.on('all', soon)
      fallback.on('error', () => { /* The minute check still runs. */ })
      watcher = fallback
    }
  } catch (e) {
    console.error(`[update] couldn't watch the app folder: ${(e as Error).message}`)
  }
  interval = setInterval(() => void checkUpdatePending(), EVERY_MS)
}

export function stopUpdatePending(): void {
  if (interval) clearInterval(interval)
  if (debounce) clearTimeout(debounce)
  interval = debounce = null
  const old = watcher
  watcher = null
  try {
    void Promise.resolve(old?.close()).catch(() => {})
  } catch {
    // Ignore: going away anyway.
  }
}
