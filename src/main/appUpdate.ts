// Updates for installed copies of Evani.App (rules: appUpdateCore.ts).
//
// Only in packaged builds (app.isPackaged): it looks at the download site's
// update feed a couple of minutes after start and every few hours, downloads a
// new version in the background, and then offers it through the usual
// Restart & update button (updatePending.ts publishes the state). Clicking it
// pauses work first (pauseControl.ts), then installDownloadedUpdate() hands
// over to the installer, which reopens Evani.App. A Mac copy that isn't signed
// can't install updates itself, so it links the new download instead.
//
// What it does goes to <userData>/logs/app-update.log (no secrets: the feed is
// public, and every line passes through the secret redactor).

import { app, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AppUpdater, UpdateInfo, ProgressInfo } from 'electron-updater'
import type { UpdatePendingState } from '../shared/updatePending'
import { redactSecrets } from './secretRedact'
import { appExe } from './appExe'
import { macSigned } from './macSigned'
import { markQuitting } from './tray'
import {
  appUpdateMode,
  FIRST_CHECK_DELAY_MS,
  isNewer,
  macDownloadUrl,
  nextCheckDelay,
  packagedUnavailable,
  pickAutoUpdater,
  pendingFromAppUpdate,
  progressStep,
  quietUpdateError,
  readyUpdateFailed,
  shortError,
  windowsInstalled,
  type AppUpdateMode,
  type AppUpdateState
} from './appUpdateCore'

let mode: AppUpdateMode = { on: false, reason: 'Not started.' }
let state: AppUpdateState = { phase: 'off', current: app.getVersion(), checkedAt: 0, offReason: 'Not started.' }
let updater: AppUpdater | null = null
let timer: NodeJS.Timeout | null = null
let onChange: () => void = () => {}

const logFile = () => path.join(app.getPath('userData'), 'logs', 'app-update.log')

function log(line: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${redactSecrets(line).slice(0, 2000)}\n`)
  } catch {
    // Logging never stops an update.
  }
}

function set(next: Partial<AppUpdateState>): void {
  state = { ...state, ...next }
  onChange()
  tellWatchers()
}

// First-time setup's update step (firstRun.ts) watches the state, and a download's exact progress.
const watchers = new Set<() => void>()
let finePercent = 0
function tellWatchers(): void {
  for (const fn of watchers) {
    try {
      fn()
    } catch {
      // A watcher never stops an update.
    }
  }
}
export function watchAppUpdate(fn: () => void): () => void {
  watchers.add(fn)
  return () => watchers.delete(fn)
}
// The state as it stands; while downloading, its percent to the whole number.
export const appUpdateState = (): AppUpdateState => (state.phase === 'downloading' ? { ...state, percent: Math.max(state.percent ?? 0, finePercent) } : state)

// Windows: was this copy installed by the Setup, not run from a build's win-unpacked folder?
function installedBySetup(): boolean {
  try {
    return windowsInstalled(fs.readdirSync(path.dirname(appExe())))
  } catch {
    return false
  }
}

const phaseNow = (): AppUpdateState['phase'] => state.phase

function schedule(ms: number | null): void {
  if (timer) clearTimeout(timer)
  timer = ms === null ? null : setTimeout(() => void checkNow(), ms)
  timer?.unref?.()
}

async function load(): Promise<AppUpdater | null> {
  if (updater || !mode.on) return updater
  const on = mode
  const autoUpdater = pickAutoUpdater<AppUpdater>(await import('electron-updater'))
  autoUpdater.logger = {
    info: (m: unknown) => log(`[updater] ${String(m)}`),
    warn: (m: unknown) => log(`[updater] warning: ${String(m)}`),
    error: (m: unknown) => log(`[updater] error: ${String(m)}`),
    debug: () => {}
  }
  autoUpdater.setFeedURL({ provider: 'generic', url: on.feedUrl })
  autoUpdater.autoDownload = on.install === 'auto'
  // A downloaded update also installs when you quit Evani.App yourself.
  autoUpdater.autoInstallOnAppQuit = on.install === 'auto'
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.on('update-available', (info: UpdateInfo) => {
    if (!isNewer(info.version, state.current)) return
    if (on.install === 'manual') {
      log(`[check] ${info.version} is out; this Mac copy isn't signed, so it links the download`)
      set({ phase: 'available', version: info.version, downloadUrl: macDownloadUrl(on.feedUrl, info.version, process.arch) })
    } else {
      log(`[check] ${info.version} is out; downloading`)
      finePercent = 0
      set({ phase: 'downloading', version: info.version, percent: 0 })
    }
  })
  autoUpdater.on('update-not-available', () => {
    if (state.phase === 'checking') set({ phase: 'idle', quiet: undefined, checkedAt: Date.now() })
  })
  autoUpdater.on('download-progress', (p: ProgressInfo) => {
    const whole = Math.max(0, Math.min(100, Math.floor(p.percent || 0)))
    if (whole !== finePercent) {
      finePercent = whole
      tellWatchers()
    }
    const step = progressStep(p.percent)
    if (state.phase === 'downloading' && step !== state.percent) set({ percent: step })
  })
  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    log(`[download] ${info.version} is ready to install`)
    set({ phase: 'ready', version: info.version, percent: 100, checkedAt: Date.now() })
    schedule(null)
  })
  autoUpdater.on('error', (e: Error) => {
    // A failed download goes back to checking later; a ready update stays ready,
    // except on a Mac, where an error now comes from macOS's installer
    // (Squirrel.Mac) refusing the download: Restart & update would then wait
    // for nothing, so the new version's download is offered instead.
    if (state.phase === 'ready') {
      const fallback = readyUpdateFailed(state, process.platform, on.feedUrl, process.arch)
      if (!fallback) return
      log(`[install] macOS couldn't prepare ${state.version} (${shortError((e as Error)?.message ?? String(e))}); offering its download instead`)
      set(fallback)
      return
    }
    failed(e)
    schedule(nextCheckDelay(state))
  })
  updater = autoUpdater
  return updater
}

// A check or download that didn't work. No connection, or no update file on
// the site yet (nothing published), is quiet: idle with a plain note, looked at
// again later. Anything else is shown as an error and retried sooner.
function failed(e: unknown): void {
  const raw = (e as Error)?.message ?? String(e)
  const quiet = quietUpdateError(raw)
  if (quiet) {
    log(`[check] ${quiet === 'offline' ? "couldn't reach the download site (offline?)" : 'no update file on the download site yet'}: ${shortError(raw)}`)
    set({ phase: 'idle', quiet, error: undefined, checkedAt: Date.now() })
    return
  }
  const error = shortError(raw)
  log(`[error] ${error}`)
  set({ phase: 'error', error, quiet: undefined, checkedAt: Date.now() })
}

// Look at the feed now (the timer, or Settings › Check for updates).
export async function checkNow(): Promise<void> {
  if (!mode.on || state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'ready') return
  set({ phase: 'checking' })
  try {
    const u = await load()
    if (!u) return
    const result = await u.checkForUpdates()
    // The background download's failure arrives as the updater's 'error'
    // event; without this its promise would also be an unhandled rejection.
    result?.downloadPromise?.catch(() => {})
    // Still "checking" means the feed answered with nothing newer. (The
    // updater's events change the state meanwhile, hence phaseNow().)
    if (phaseNow() === 'checking') set({ phase: 'idle', quiet: undefined, checkedAt: Date.now() })
    else if (phaseNow() === 'available') set({ checkedAt: Date.now() })
  } catch (e) {
    // Unless the updater's 'error' event has dealt with it already.
    if (phaseNow() === 'checking') failed(e)
  }
  schedule(nextCheckDelay(state))
}

export async function startAppUpdate(options: { headless: boolean; onChange: () => void }): Promise<void> {
  onChange = options.onChange
  mode = appUpdateMode({
    isPackaged: app.isPackaged,
    installed: process.platform === 'win32' ? installedBySetup() : undefined,
    platform: process.platform,
    headless: options.headless,
    setting: process.env.EVANI_UPDATES,
    macSigned: process.platform === 'darwin' && app.isPackaged && !options.headless && await macSigned(app.getAppPath(), app.getPath('exe'), undefined, undefined, (why) => log(`[start] this Mac copy can't update itself: ${why}`)),
    feedUrl: process.env.EVANI_UPDATE_URL
  })
  state = mode.on ? { phase: 'idle', current: app.getVersion(), checkedAt: 0 } : { phase: 'off', current: app.getVersion(), checkedAt: 0, offReason: mode.reason }
  log(mode.on ? `[start] ${state.current}: feed ${mode.feedUrl} (${mode.install === 'auto' ? 'downloads and offers Restart & update' : 'links new downloads'})` : `[start] ${state.current}: off (${mode.reason})`)
  onChange()
  if (mode.on) schedule(FIRST_CHECK_DELAY_MS)
}

export const appUpdatePending = (): UpdatePendingState => pendingFromAppUpdate(state)
export const appUpdateUnavailable = (): string | undefined => packagedUnavailable(state)

// After the pause (pauseControl.ts → update.ts restartAndUpdate): run the
// installer quietly; it reopens Evani.App when it's done.
export function installDownloadedUpdate(): void {
  if (state.phase !== 'ready' || !updater) throw new Error('There is no downloaded update to install.')
  log(`[install] installing ${state.version} and reopening`)
  // Really quitting: the window must close, not hide to the menu bar or tray.
  // On a Mac, macOS's installer (Squirrel.Mac) closes the windows itself before
  // Evani.App's quit starts, so a hide there would cancel the install.
  markQuitting()
  const u = updater
  setImmediate(() => u.quitAndInstall(true, true))
}

// Settings › Updates / the sidebar's link on a Mac copy that can't update itself.
export async function openUpdateDownload(): Promise<void> {
  if (state.phase !== 'available' || !state.downloadUrl) throw new Error('There is no new version to download.')
  log(`[download] opened the download for ${state.version}`)
  await shell.openExternal(state.downloadUrl)
}
