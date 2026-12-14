// Updates for installed copies of Evani.App (the Windows and Mac installers):
// the pure rules. src/main/appUpdate.ts does the work with electron-updater.
//
// A copy that runs from its source folder (this repo) never uses this: it has
// Restart & update (update.ts, scripts/updater.mjs).
//
// Where updates come from: the owner's public, read-only download site on
// Cloudflare (docs/release.md). Installed copies only ever read from it;
// publishing needs the owner's own credentials (scripts/release-publish.mjs).
//
// Installing goes through the same Restart & update dialog as the source copy:
// work pauses first, then the installer runs and Evani.App reopens. It never
// restarts by itself.

import type { UpdatePendingState } from '../shared/updatePending'
import type { ResumePlan } from '../shared/types'

export const UPDATE_FEED_URL = 'https://downloads.evani.app/releases'
export const FIRST_CHECK_DELAY_MS = 2 * 60_000 // after start, once the app has settled
export const CHECK_EVERY_MS = 4 * 60 * 60_000
export const RETRY_AFTER_ERROR_MS = 30 * 60_000

export type AppUpdateMode =
  | { on: false; reason: string }
  // auto: download in the background, then offer Restart & update.
  // manual: say a new version is out and link its download (a Mac copy that
  // isn't signed can't update itself: macOS only installs signed updates).
  | { on: true; install: 'auto' | 'manual'; feedUrl: string }

export interface ModeFacts {
  isPackaged: boolean
  // Windows: was this copy put there by the Setup (its uninstaller sits next to
  // evani.exe)? A build's win-unpacked folder is packaged too, but installing an
  // update from it would add a second, real install (windowsInstalled below).
  installed?: boolean
  platform: string
  headless: boolean
  setting?: string // EVANI_UPDATES: "off" turns the checks off
  macSigned: boolean // release marker AND verified Developer ID signature of the running bundle
  feedUrl?: string // EVANI_UPDATE_URL: try a copy against another feed (https, or http on this PC)
}

export function appUpdateMode(f: ModeFacts): AppUpdateMode {
  if (!f.isPackaged) return { on: false, reason: 'This copy runs from its source folder; it updates with Restart & update.' }
  if (f.headless) return { on: false, reason: 'Update checks are off in test runs.' }
  if (/^(off|0|false|no)$/i.test((f.setting ?? '').trim())) return { on: false, reason: 'Update checks are turned off on this computer.' }
  if (f.platform !== 'win32' && f.platform !== 'darwin') return { on: false, reason: 'Automatic updates come with the Windows and Mac installers.' }
  if (f.platform === 'win32' && f.installed === false) return { on: false, reason: "This copy wasn't installed with the Evani.App Setup (a build folder), so it doesn't update itself." }
  const feedUrl = safeFeedUrl(f.feedUrl) ?? UPDATE_FEED_URL
  return { on: true, install: f.platform === 'darwin' && !f.macSigned ? 'manual' : 'auto', feedUrl }
}

// codesign --display writes metadata to stderr. Verification must succeed too;
// metadata alone could describe a damaged or subsequently modified app.
export function macSignatureAllowsUpdates(verified: boolean, details: string): boolean {
  return verified && /^Authority=Developer ID Application: .+$/m.test(details) &&
    /^TeamIdentifier=[A-Z0-9]{10}$/m.test(details) && !/^Signature=adhoc$/m.test(details)
}

// Windows: the Setup (NSIS, one click, per user) puts "Uninstall Evani.App.exe"
// next to evani.exe. `names`: the files in evani.exe's folder.
export function windowsInstalled(names: readonly string[]): boolean {
  return names.some((n) => /^Uninstall .+\.exe$/i.test(n))
}

// Only https, or http to this computer (a local test feed). No credentials in it.
export function safeFeedUrl(url?: string): string | null {
  const raw = (url ?? '').trim()
  if (!raw) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.username || u.password || u.search || u.hash) return null
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null
  return u.toString().replace(/\/+$/, '')
}

export type AppUpdatePhase = 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'available' | 'error'

export interface AppUpdateState {
  phase: AppUpdatePhase
  current: string // the running version
  checkedAt: number // ms; 0 = not checked yet
  version?: string // the new version (downloading, ready, available)
  percent?: number // downloading
  error?: string // short, plain (error)
  downloadUrl?: string // available: where to download it by hand
  offReason?: string // off
  quiet?: QuietUpdateError // idle: the last check didn't get through, for a reason that isn't a fault
}

// What import('electron-updater') gives. The real package (Mac and Linux
// copies) is CommonJS with its autoUpdater behind a lazy getter, which Node's
// import() can't see: the updater is only at default.autoUpdater. The Rust
// shell's look-alike (rust-shell/bridge/shim/updater-entry.mjs) names it
// directly. Reading only the named one failed every check on a Mac copy with
// "Cannot set properties of undefined (setting 'logger')".
export function pickAutoUpdater<T>(ns: unknown): T {
  const m = ns as { autoUpdater?: T; default?: { autoUpdater?: T } } | null | undefined
  const found = m?.autoUpdater ?? m?.default?.autoUpdater
  if (!found) throw new Error('the update component did not load (no autoUpdater in electron-updater)')
  return found
}

// Update check failures that aren't a fault of the app: no connection, or the
// download site has no update file yet (nothing published). They leave the
// state idle with a plain note and are retried later: no error, nothing to fix.
export type QuietUpdateError = 'offline' | 'not-published'

export function quietUpdateError(message: string): QuietUpdateError | null {
  const m = message || ''
  if (/net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|CONNECTION_\w+|ADDRESS_UNREACHABLE|TIMED_OUT|PROXY_\w+|TUNNEL_CONNECTION_FAILED)|\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b|socket hang up/i.test(m)) return 'offline'
  // electron-updater: Cannot find channel "latest.yml" update info: HttpError: 404
  if (/HttpError:\s*404\b|Cannot find channel\b.*\b404\b|\b404\b.*\blatest(-mac)?\.yml/i.test(m)) return 'not-published'
  return null
}

// The Mac download for a version, as the release build names it
// (package.json build.artifactName: evani-<version>-<arch>.<ext>).
export function macDownloadUrl(feedUrl: string, version: string, arch: string): string {
  return `${feedUrl.replace(/\/+$/, '')}/evani-${version}-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`
}

// A Mac copy's downloaded update that macOS's installer (Squirrel.Mac) then
// refused or failed to prepare: Restart & update would wait for nothing, so the
// copy offers the new version's download instead (the state to switch to).
// null: keep the ready update (any other platform, or nothing ready).
export function readyUpdateFailed(s: AppUpdateState, platform: string, feedUrl: string, arch: string): Partial<AppUpdateState> | null {
  if (s.phase !== 'ready' || platform !== 'darwin' || !s.version) return null
  return { phase: 'available', downloadUrl: macDownloadUrl(feedUrl, s.version, arch), percent: undefined, checkedAt: Date.now() }
}

// Is `candidate` newer than `current`? Plain x.y.z (a pre-release counts as older than its release).
export function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => {
    const [main, pre] = v.trim().replace(/^v/, '').split('-', 2)
    return { nums: main.split('.').map((n) => parseInt(n, 10) || 0), pre: pre ?? '' }
  }
  const a = parse(candidate)
  const b = parse(current)
  for (let i = 0; i < 3; i++) {
    const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0)
    if (d) return d > 0
  }
  if (a.pre === b.pre) return false
  if (!a.pre) return true
  if (!b.pre) return false
  return a.pre > b.pre
}

// One plain line from an updater error: the first line, no addresses' query strings, not too long.
export function shortError(message: string): string {
  const first = (message || 'unknown error').split(/\r?\n/)[0].replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1')
  return first.length > 160 ? `${first.slice(0, 157)}…` : first
}

// Download progress is shown in steps of 10%, so the window isn't told every few kilobytes.
export function progressStep(percent: number): number {
  return Math.max(0, Math.min(100, Math.floor((percent || 0) / 10) * 10))
}

// When to look again (ms from now), or null: not while downloading, nor once
// an update is ready or checks are off.
export function nextCheckDelay(s: AppUpdateState): number | null {
  if (s.phase === 'off' || s.phase === 'ready' || s.phase === 'downloading') return null
  if (s.phase === 'error' || s.quiet === 'offline') return RETRY_AFTER_ERROR_MS
  return CHECK_EVERY_MS
}

// Why Restart & update can't install anything right now (undefined: it can).
export function packagedUnavailable(s: AppUpdateState): string | undefined {
  if (s.phase === 'ready') return undefined
  if (s.phase === 'off') return s.offReason || 'Updates are off for this copy.'
  if (s.phase === 'available') return `Evani.App ${s.version} is out: download it from the link to update.`
  if (s.phase === 'downloading') return `Evani.App ${s.version} is still downloading.`
  return 'There is no new version of Evani.App to install yet.'
}

// What the sidebar button, Settings and the tray see (src/shared/updatePending.ts).
export function pendingFromAppUpdate(s: AppUpdateState, now = Date.now()): UpdatePendingState {
  const base = { checkedAt: s.checkedAt || now, packaged: true as const }
  switch (s.phase) {
    case 'ready':
      return {
        ...base,
        pending: true,
        reason: `Evani.App ${s.version} is downloaded. Restart & update installs it: work pauses first, then Evani.App reopens.`,
        ...(s.version ? { ready: { version: s.version } } : {})
      }
    case 'available':
      return {
        ...base,
        pending: false,
        reason: `Evani.App ${s.version} is out. Download it, open it and drag Evani.App into Applications to update.`,
        ...(s.downloadUrl && s.version ? { download: { version: s.version, url: s.downloadUrl } } : {})
      }
    case 'downloading':
      return { ...base, pending: false, reason: `Downloading Evani.App ${s.version}${s.percent ? ` (${s.percent}%)` : ''}…` }
    case 'checking':
      return { ...base, pending: false, reason: 'Checking for a new version of Evani.App…' }
    case 'error':
      return { ...base, pending: false, reason: `Couldn't check for a new version (${s.error || 'no connection'}). Evani.App tries again later.` }
    case 'off':
      return { ...base, pending: false, reason: s.offReason || 'Updates are off for this copy.', unavailable: s.offReason || 'Updates are off for this copy.' }
    default:
      if (s.quiet === 'offline') return { ...base, pending: false, reason: `Evani.App ${s.current}. Couldn't reach the download site (no connection?); it looks again later.` }
      if (s.quiet === 'not-published') return { ...base, pending: false, reason: `Evani.App ${s.current}. No newer version has been published yet.` }
      return { ...base, pending: false, reason: s.checkedAt ? `Evani.App ${s.current} is up to date.` : `Evani.App ${s.current}. It looks for new versions every few hours.` }
  }
}

// After an installed copy restarted to update: did the new version start?
// (The source copy's updater writes this outcome itself; an installer can't.)
export function packagedPlanOutcome(plan: ResumePlan, runningVersion: string): ResumePlan {
  if (plan.outcome || (plan.source && plan.source !== 'update')) return plan
  const from = plan.from?.version
  if (!from) return plan
  if (runningVersion !== from) return { ...plan, outcome: { result: 'success' } }
  return {
    ...plan,
    outcome: {
      result: 'failed',
      reason: `the new version didn't install, so Evani.App is still on ${from}. Tell the user; it offers the update again once it has downloaded it.`
    }
  }
}
