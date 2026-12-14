// Startup: which profile, one instance per profile, test isolation, and
// health. Imported first by index.ts, so all of this is settled (and its error
// handlers are in place) before the rest of the app loads. Uncaught errors in
// the main process and the window go to userData/logs/app-errors.log.
//
//   --smoke-test          The updater's first check (scripts/updater.mjs). Open
//                         the window hidden with a throwaway profile, wait for
//                         the UI to say it's ready, check every IPC channel the
//                         preload calls has a handler, then exit 0. An uncaught
//                         error, or no "ready" within 45s, exits non-zero.
//   VIBEDECK_HEALTH_FILE  The updater's second check: set when it starts the new
//                         version for real. A few seconds after the UI is ready,
//                         write {ok: true} to that file; on a fatal error, write
//                         {ok: false} at once.
//   EVANI_GUARD_BEACON   The launcher's check (rust-shell/guard: evani-guard.exe, the Stage 2
//                         safety net), on every start through it: {ok: true} to that file
//                         a few seconds after the UI is ready, {ok: false} at once on a fatal
//                         error before then. It changes nothing else about the start (unlike
//                         VIBEDECK_HEALTH_FILE, the updater's check).
//   VIBEDECK_HEADLESS=1   For tests (the smoke test implies it). The window is
//                         never shown and has no taskbar entry, no dialogs open,
//                         the real profile is never used, and Claude is cut off:
//                         chats don't start, and anything that runs Claude Code
//                         gets an empty config folder, so it can't see or resume
//                         your sessions.
//   Each VIBEDECK_* setting can also be given by its new name, EVANI_* (e.g.
//   EVANI_HEADLESS=1): scripts/envAliases.mjs, applied first thing below.

import { app, dialog, ipcMain, type BrowserWindow, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { errorBoxAllowed, headlessMaxMs, headlessParentPid, PARENT_CHECK_MS, processAlive } from './headlessGuardCore'
import { redactSecrets } from './secretRedact'
import { isExpectedState } from '../shared/expectedState'
import { isSideBySide } from './sideBySide'
import { startupGate } from './startupGateCore'
import { DATA_FOLDER_NAME, isStandardDataFolder, LEGACY_DATA_FOLDER_NAME, moveDataFolder, type DataFolderMove } from '../../scripts/dataFolder.mjs'
import { applyEnvAliases } from '../../scripts/envAliases.mjs'
import { applyPendingRestore } from '../../scripts/pendingRestore.mjs'
import { MUTE_AUDIO_SWITCH } from '../shared/hiddenAudio'
import { ECO_QOS_FEATURE, FULL_SPEED_SWITCHES } from '../shared/gpuBrowserFlags'
import { meterWrite } from './writeMeterCore'

// EVANI_* settings under the names the code reads (VIBEDECK_*), before anything reads them.
applyEnvAliases(process.env)

export const smokeTest = process.argv.includes('--smoke-test')
export const headless = smokeTest || process.env.VIBEDECK_HEADLESS === '1'

const healthFile = process.env.VIBEDECK_HEALTH_FILE || ''
// Don't hand it down to Claude Code or a later update.
delete process.env.VIBEDECK_HEALTH_FILE

// This start was launched by the updater, which is checking it.
export const launchedForHealthCheck = !!healthFile

// The launcher's "it started" file (evani-guard.exe); not handed down to anything this starts.
const guardBeacon = process.env.EVANI_GUARD_BEACON || ''
delete process.env.EVANI_GUARD_BEACON
let beaconWritten = false
function writeBeacon(ok: boolean, error?: string): void {
  if (!guardBeacon || beaconWritten) return
  beaconWritten = true
  try {
    fs.writeFileSync(guardBeacon, JSON.stringify({ ok, pid: process.pid, time: new Date().toISOString(), errors: error ? [error] : [] }))
  } catch {
    // The launcher counts it as a start that never said it was ready.
  }
}

const SMOKE_TIMEOUT_MS = 45_000
// The safety net's checks (safetyGate.ts, set by index.ts) run after the start check; the whole
// smoke test may then take this long (the check list's own budget is 120 s: the owner's card, 29 Nov 2026, "Give it
// more time", after a busy PC's Claude Code start ran past helper-claude's 40 s and the list's 60 s; tests/smokeTimeLimits).
const SMOKE_GATE_TIMEOUT_MS = 170_000

type SmokeGate = (startDetail: string) => Promise<{ results: { id: string; level: string; status: string; detail: string }[] }>
let smokeGate: SmokeGate | null = null
let smokeReadyTimer: ReturnType<typeof setTimeout> | undefined
// index.ts, in the smoke test only: the safety net's checks (kept out of this file, which loads first).
export function setSmokeGate(fn: SmokeGate): void {
  smokeGate = fn
}
const SMOKE_SETTLE_MS = 1500
const HEALTH_SETTLE_MS = 3000

// Every channel registered with ipcMain.handle (index.ts adds them here).
export const registeredChannels = new Set<string>()

// Web pages in the Browser tab (browser.ts): they never get to report errors or
// readiness here (Evani.App's handle() channels refuse them on their webContents).
export const untrustedSenders = new WeakSet<WebContents>()

// Whether a request comes from Evani.App's own window (index.ts says which that
// is). Requests registered outside index.ts's handle() check it too; until the
// window exists, nothing qualifies.
let ownWindow: ((sender: WebContents) => boolean) | null = null
export function setOwnWindowCheck(check: (sender: WebContents) => boolean): void {
  ownWindow = check
}
export function fromOwnWindow(sender: WebContents): boolean {
  return !untrustedSenders.has(sender) && !!ownWindow?.(sender)
}
export const NOT_OWN_WINDOW = "Not allowed: only Evani.App's own window can ask for this."

const fatal: string[] = []
const warnings: string[] = []
const healthyCallbacks: (() => void)[] = []
// afterHealthReport's timers, armed when the report is written.
const healthReportCallbacks: (() => void)[] = []
let rendererReady = false
let healthWritten = false
let smokeFinished = false

// ---- Profile ----
// VIBEDECK_PROFILE (or the smoke test's --user-data-dir) picks a separate
// profile. A headless start never uses your real one: without its own
// profile it gets a fresh temporary folder.

const sameDir = (a: string, b: string) =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b)

// The data folder's one-time rename (VibeDeck -> Evani.App), when this start
// did it or tried to (scripts/dataFolder.mjs); logged once the profile is settled.
let dataFolderMove: DataFolderMove | null = null

// True when this start uses a separate profile (a test copy's folder), not the
// standard data folder. The Rust app always names its folder in
// VIBEDECK_PROFILE, so ask this rather than that variable.
export let separateProfile = false

try {
  // The default profile location (not app.getPath('userData'): Electron has
  // already applied any --user-data-dir to that). The data folder was called
  // "VibeDeck" before the rename; both names are the real profile.
  const appData = app.getPath('appData')
  const realProfiles = [path.join(appData, LEGACY_DATA_FOLDER_NAME), path.join(appData, DATA_FOLDER_NAME), path.join(appData, app.getName())]
  let profile = (smokeTest && process.argv.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length)) || process.env.VIBEDECK_PROFILE || ''
  if (headless && (!profile || realProfiles.some((real) => sameDir(profile, real)))) profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vibedeck-headless-'))
  // The standard folder named as a profile (under either name) is the standard
  // folder: picked below, so there's one single-instance lock for it, not two.
  if (!headless && profile && isStandardDataFolder(profile, appData)) profile = ''
  separateProfile = !!profile
  if (profile) app.setPath('userData', profile)
  else if (!headless && !process.argv.some((a) => a.startsWith('--user-data-dir'))) {
    // Nothing has opened a file in the data folder yet: rename it now if an
    // update hasn't already. If it can't be done, the old folder stays in use.
    dataFolderMove = moveDataFolder({ appData, tries: 3, waitMs: 200 })
    if (!sameDir(dataFolderMove.dir, app.getPath('userData'))) app.setPath('userData', dataFolderMove.dir)
  }

  if (headless) {
    // Claude Code reads its login, settings and sessions from here: an empty folder.
    process.env.CLAUDE_CONFIG_DIR = path.join(app.getPath('userData'), 'claude-config-isolated')
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true })
  }
} catch (e) {
  // A headless start must never fall back to the real profile or show anything.
  if (headless) {
    console.error(`[headless] couldn't set up an isolated profile: ${e}`)
    process.exit(1)
  }
  throw e
}

// ---- One Evani.App per profile ----
// A second start with the same profile just brings the first one's window
// forward (index.ts handles 'second-instance') and exits.

export const isFirstInstance = app.requestSingleInstanceLock()
if (!isFirstInstance) {
  if (healthFile) {
    try {
      fs.writeFileSync(healthFile, JSON.stringify({ ok: false, pid: process.pid, errors: ['Another Evani.App is already running with this profile.'], warnings: [] }))
    } catch {
      // The updater times out instead.
    }
  }
  process.exit(0)
}

// ---- A pending restore (scripts/pendingRestore.mjs) ----
// Saved state staged to come back on the next start is put in place now: this is the only
// Evani.App for the profile and nothing has read settings.json or a thread history yet
// (index.ts imports this file first). However the app was started. A failure leaves the
// state as it was, and the restore waits for the next start.
try {
  const restored = applyPendingRestore(app.getPath('userData'), { log: (kind, data) => appendLog('logs/settings-recovery.log', JSON.stringify({ kind, ...data })) })
  if (restored.status === 'failed') logAppError('pending restore', `not applied, tried again next start: ${restored.why ?? 'unknown'}`)
} catch (e) {
  logAppError('pending restore', `not applied: ${String((e as Error)?.message ?? e)}`)
}

// The start-up gate (startupGateCore.ts): no AI session starts until the "Update now"
// notice has had its say. Only a real launch arms it: never a test instance, a
// side-by-side copy (the Beta), a copy on a separate profile, or a start the
// updater is checking. (A headless test can ask for it, with a fake update:
// VIBEDECK_STARTUP_NOTICE_TEST=1, see index.ts.)
export const startupNoticeTest = headless && process.env.VIBEDECK_STARTUP_NOTICE_TEST === '1'
export const startupNoticeEligible = startupNoticeTest || (!headless && !launchedForHealthCheck && !separateProfile && !isSideBySide())
if (startupNoticeEligible) startupGate.arm()

// What became of the data folder's rename: a plain warning when it couldn't be
// done (the old folder is in use), a note when it was.
if (dataFolderMove?.warning) logAppError('data folder', dataFolderMove.warning)
else if (dataFolderMove?.outcome === 'moved') appendLog('logs/data-folder.log', dataFolderMove.message)

// Still deciding whether this start is healthy.
const checking = () => smokeTest || (!!healthFile && !healthWritten)

// Run `fn` once this start counts as healthy: now, or (when the updater is
// checking it) once it has reported healthy. Never, if the check fails, so a
// version that's about to be rolled back doesn't act (e.g. resume paused work).
// ...and once the start-up gate is open too (startupGateCore.ts): nothing that
// starts an AI session runs while the "Update now" notice is up.
export function whenHealthy(fn: () => void): void {
  const go = () => startupGate.whenOpen(fn)
  if (!healthFile || (healthWritten && !fatal.length)) go()
  else if (!healthWritten) healthyCallbacks.push(go)
}

// Start-up work on a timer (a look at every project, an import, a repair pass): its delay counts from
// this start's healthy report (now, unless the updater is checking it), so on a busy PC it never holds
// the main thread while the updater waits for that report. Never, if the check fails. Unlike
// whenHealthy, it doesn't wait for the start-up gate: it starts no AI session. Returns a cancel.
// 3 Nov 2026: the rollback start's passes at 20-30 s (thread repair, job import, review look) held the
// main thread 20-31 s each at 97% CPU, and it never reported healthy (tests/updateHealthClock.test.mjs).
export function afterHealthReport(delayMs: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  const arm = () => {
    if (cancelled) return
    timer = setTimeout(fn, delayMs)
    timer.unref?.()
  }
  if (!healthFile || (healthWritten && !fatal.length)) arm()
  else if (!healthWritten) healthReportCallbacks.push(arm)
  return () => {
    cancelled = true
    if (timer) clearTimeout(timer)
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.stack || error.message : String(error))

function appendLog(file: string, line: string): void {
  try {
    const full = path.join(app.getPath('userData'), file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (file.endsWith('app-errors.log') && fs.existsSync(full) && fs.statSync(full).size > 2 * 1024 * 1024) {
      fs.renameSync(full, `${full}.old`)
    }
    const text = `${new Date().toISOString()} ${redactSecrets(line)}\n`
    meterWrite(full, text)
    fs.appendFileSync(full, text) // key-vault secrets masked
  } catch {
    // Logging must never be the thing that fails.
  }
}

function smokeLog(line: string): void {
  console.log(line)
  appendLog('smoke.log', line)
}

function finishSmoke(code: number, reason?: string): void {
  if (smokeFinished) return
  smokeFinished = true
  if (code === 0) smokeLog('[smoke] PASS')
  else {
    smokeLog(`[smoke] FAIL: ${String(reason).split('\n')[0]}`)
    for (const f of fatal) smokeLog(`[smoke] error: ${f}`)
  }
  // Give stdout a moment to drain into the updater's pipe.
  setTimeout(() => {
    try {
      app.exit(code)
    } catch {
      process.exit(code)
    }
  }, 150)
}

// The updater is still deciding about this start (it may stop it and roll back): nothing that changes other work acts.
export const healthCheckPending = (): boolean => checking()

// This start's verdict, healthy or not, once there is one (at once when the updater isn't checking it). A start that
// failed its check is still the app when the updater keeps it (a rolled-back previous version that reported the same
// window error, 2026-11-19): what must still happen after a restart (taking back helpers left on the helper host)
// hangs off this, never off whenHealthy, which drops its callbacks on a failed check.
const verdictCallbacks: ((ok: boolean) => void)[] = []
export function afterHealthVerdict(fn: (ok: boolean) => void): void {
  if (!healthFile) return fn(true)
  if (healthWritten) return fn(fatal.length === 0)
  verdictCallbacks.push(fn)
}

function writeHealth(): void {
  if (!healthFile || healthWritten) return
  healthWritten = true
  const body = { ok: fatal.length === 0, pid: process.pid, time: new Date().toISOString(), errors: fatal, warnings }
  try {
    fs.writeFileSync(healthFile, JSON.stringify(body, null, 2))
  } catch (e) {
    appendLog('logs/app-errors.log', `[health] couldn't write ${healthFile}: ${errorText(e)}`)
  }
  for (const fn of verdictCallbacks.splice(0)) {
    try {
      fn(body.ok)
    } catch (e) {
      appendLog('logs/app-errors.log', `[health] an after-verdict step failed: ${errorText(e)}`)
    }
  }
  if (body.ok) for (const fn of [...healthReportCallbacks.splice(0), ...healthyCallbacks.splice(0)]) fn()
  else {
    healthyCallbacks.length = 0
    healthReportCallbacks.length = 0
  }
}

// Something that means this version is broken.
export function reportFatal(source: string, error: unknown): void {
  const text = `[${source}] ${errorText(error)}`
  appendLog('logs/app-errors.log', text)
  // Broken before the launcher heard it was ready: it counts a failed start.
  writeBeacon(false, text)
  if (!checking()) return
  fatal.push(text)
  if (smokeTest) finishSmoke(1, text)
  else writeHealth()
}

// Something to look into later (userData/logs/app-errors.log), not a failure of the app.
export function logAppError(source: string, message: string): void {
  appendLog('logs/app-errors.log', `[${source}] ${message}`)
}

// Worth noting in the report, but not a reason to roll back.
function reportWarning(source: string, message: string): void {
  const text = `[${source}] ${message}`
  if (checking()) {
    warnings.push(text)
    appendLog('logs/app-errors.log', text)
  }
}

// ---- The main process ----

// When the last error box was shown: at most one a minute (each one stops the
// main process until it's clicked); the rest are in app-errors.log.
let errorBoxAt: number | null = null

process.on('uncaughtException', (error) => {
  reportFatal('main', error)
  // Outside the checks, behave like Electron's default: tell the user
  // (never in headless mode: nothing may appear on screen).
  if (!checking() && !headless && errorBoxAllowed(errorBoxAt, Date.now())) {
    errorBoxAt = Date.now()
    try {
      dialog.showErrorBox('A JavaScript error occurred in the main process', errorText(error))
    } catch {
      // No UI yet.
    }
  }
})

// Unhandled promise rejections: during the updater's checks they count as
// above; otherwise each different one goes to app-errors.log once per run
// (at most 50), so a repeating one can't flood the log. Crash reports
// (crashReport.ts) record them too.
const rejectionsLogged = new Set<string>()
function logRejection(source: string, text: string): void {
  if (checking()) return reportWarning(source, text)
  const key = `${source}: ${text.split('\n')[0].slice(0, 300)}`
  if (rejectionsLogged.has(key) || rejectionsLogged.size >= 50) return
  rejectionsLogged.add(key)
  logAppError(source, text)
}
process.on('unhandledRejection', (reason) => {
  if (isExpectedState(reason)) return // a normal, fixable state the app shows elsewhere (crashReport.ts skips it too)
  if (smokeTest) reportFatal('main, unhandled rejection', reason)
  else logRejection('main, unhandled rejection', errorText(reason))
})

if (smokeTest) {
  // The Rust app runs this in its Node sidecar, where there is no Electron version (it read "Electron undefined").
  const runtime = process.versions.electron ? `Electron ${process.versions.electron}` : `Node ${process.versions.node}`
  smokeLog(`[smoke] starting (${runtime}, profile ${app.getPath('userData')})`)
  smokeReadyTimer = setTimeout(() => finishSmoke(2, `timed out after ${SMOKE_TIMEOUT_MS / 1000}s: the window never reported ready`), SMOKE_TIMEOUT_MS)
}

// A test instance ends by itself when whatever started it has gone, and after
// a time limit (headlessGuardCore.ts): a check script killed before its own
// clean-up can't leave a hidden Evani.App running.
if (headless) {
  const parent = headlessParentPid(process.env, process.ppid)
  const maxMs = headlessMaxMs(process.env)
  const end = (why: string) => {
    console.error(`[headless] exiting: ${why}`)
    app.exit(3)
  }
  if (parent && parent !== process.pid) {
    const watch = setInterval(() => {
      if (!processAlive(parent)) end(`the process that started it (${parent}) has gone`)
    }, PARENT_CHECK_MS)
    watch.unref()
  }
  if (maxMs > 0) setTimeout(() => end(`it ran for its limit of ${Math.round(maxMs / 60_000)} min`), maxMs).unref()
}

// ---- The window ----

// A test instance's windows can never take your mouse or keyboard, whatever a
// check script does with them (shows them, moves them): clicks go through to
// what's underneath, they can't be focused, aren't in the taskbar and are
// never on top. On 6 October 2026 a "hidden" test window ended up over the
// screen and swallowed every click until it was closed; each check script
// guarding its own window wasn't enough.
if (headless) {
  app.on('browser-window-created', (_e, w) => {
    const inert = () => {
      try {
        if (w.isDestroyed()) return
        w.setIgnoreMouseEvents(true)
        w.setFocusable(false)
        w.setSkipTaskbar(true)
        w.setAlwaysOnTop(false)
      } catch {
        // The window is going.
      }
    }
    inert()
    w.on('show', inert)
  })
}

// A test instance makes no sound on your speakers (shared/hiddenAudio.ts): the
// whole process's audio output is muted (pages still run their audio, so a
// check can measure it), and every page it makes starts muted too (the Rust
// app's pages, whose setAudioMuted reaches WebView2). Pages that follow their
// tab's visibility keep the mute here: audible() is never true when headless.
if (headless) {
  try {
    app.commandLine.appendSwitch(MUTE_AUDIO_SWITCH)
    // Its hidden pages' processes stay at normal priority with EcoQoS off (shared/gpuBrowserFlags.ts: the 18 Nov 2026
    // freezes, where a backgrounded page process held the graphics driver's lock for seconds).
    for (const s of FULL_SPEED_SWITCHES) app.commandLine.appendSwitch(s.replace(/^--/, ''))
    const features = [app.commandLine.getSwitchValue('disable-features'), ECO_QOS_FEATURE].filter(Boolean).join(',')
    app.commandLine.appendSwitch('disable-features', features)
  } catch {
    // The Rust app's stand-in has no command line: its test copies mute in their WebView2 arguments.
  }
  app.on('web-contents-created', (_e, wc) => {
    try {
      wc.setAudioMuted(true)
    } catch {
      // Already gone.
    }
  })
}

ipcMain.on('app:rendererError', (event, kind: string, message: string) => {
  if (untrustedSenders.has(event.sender)) return
  if (kind === 'rejection' && !smokeTest) logRejection('window, unhandled rejection', String(message))
  else reportFatal(kind === 'rejection' ? 'window, unhandled rejection' : 'window', message)
})

ipcMain.on('app:rendererReady', (event) => {
  if (rendererReady || untrustedSenders.has(event.sender)) return
  rendererReady = true
  if (smokeTest) {
    smokeLog('[smoke] window reported ready')
    setTimeout(checkSmoke, SMOKE_SETTLE_MS)
  } else if (healthFile) setTimeout(writeHealth, HEALTH_SETTLE_MS)
  if (guardBeacon) setTimeout(() => writeBeacon(true), HEALTH_SETTLE_MS)
})

export function watchWindow(win: BrowserWindow): void {
  const wc = win.webContents
  wc.on('render-process-gone', (_e, details) => reportFatal('window', `the window's process stopped: ${details.reason} (exit code ${details.exitCode})`))
  wc.on('preload-error', (_e, preloadPath, error) => reportFatal('preload', `${preloadPath}: ${errorText(error)}`))
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (isMainFrame) reportFatal('window', `couldn't load ${url}: ${description} (${code})`)
  })
  wc.on('console-message', (details) => {
    const { level, message, sourceId, lineNumber } = details
    if (level !== 'error') return
    const text = `${message} (${sourceId}:${lineNumber})`
    // Errors nothing caught (e.g. when the bridge itself is broken) show up here.
    if (/^Uncaught\b/.test(message)) reportFatal('window', text)
    else reportWarning('window console', text)
  })
  if (smokeTest) {
    smokeLog('[smoke] window created')
    wc.once('did-finish-load', () => smokeLog('[smoke] window loaded'))
  }
}

// The preload and main process must agree: every channel the preload calls
// needs a handler, or that part of the UI would fail.
function checkSmoke(): void {
  if (fatal.length) return finishSmoke(1, fatal[0])
  let used: string[] = []
  try {
    const preload = fs.readFileSync(path.join(__dirname, '../preload/index.js'), 'utf8')
    used = [...new Set([...preload.matchAll(/invoke\(\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]))]
  } catch (e) {
    return finishSmoke(1, `couldn't read the preload bundle: ${errorText(e)}`)
  }
  const missing = used.filter((channel) => !registeredChannels.has(channel))
  smokeLog(`[smoke] IPC: ${registeredChannels.size} handlers registered, the preload calls ${used.length}, missing: ${missing.join(', ') || 'none'}`)
  if (!used.length) return finishSmoke(1, 'found no IPC calls in the preload bundle')
  if (missing.length) return finishSmoke(1, `no IPC handler for: ${missing.join(', ')}`)
  if (!smokeGate) return finishSmoke(0)
  // The safety net's checks (rust-shell/safety/checks.json): a required one that doesn't pass fails the test.
  // The window was ready, so its own limit no longer applies; the checks have theirs.
  clearTimeout(smokeReadyTimer)
  const startDetail = `the window said it was ready; ${registeredChannels.size} IPC handlers, every one the preload calls is there`
  const gateTimer = setTimeout(() => finishSmoke(2, `timed out after ${SMOKE_GATE_TIMEOUT_MS / 1000}s: the safety checks didn't finish`), SMOKE_GATE_TIMEOUT_MS - SMOKE_TIMEOUT_MS + 5_000)
  smokeGate(startDetail).then(
    (g) => {
      clearTimeout(gateTimer)
      for (const r of g.results) smokeLog(`[smoke] check ${r.id} (${r.level}): ${r.status}${r.detail ? ` — ${r.detail}` : ''}`)
      const failed = g.results.filter((r) => r.level === 'required' && r.status !== 'passed' && r.status !== 'skipped')
      if (fatal.length) return finishSmoke(1, fatal[0])
      if (failed.length) return finishSmoke(1, `required check${failed.length === 1 ? '' : 's'} failed: ${failed.map((r) => `${r.id} (${r.detail})`).join('; ')}`)
      finishSmoke(0)
    },
    (e) => {
      clearTimeout(gateTimer)
      finishSmoke(1, `the safety checks couldn't run: ${errorText(e)}`)
    }
  )
}
