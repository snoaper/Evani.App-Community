// The Evani Library on this PC: its states, their plain words, the download limits and where each Evani server's
// library lives (design: .evani/tmp/evani-library/design.md 2.6; the format: platform/protocol/library.ts; the sync:
// src/main/evaniLibraryCore.ts). Renderer-safe: no Node imports, so part 4's strip and button tooltip read the words
// from here.
//
// The owner, 10 Nov 2026: "The library pulls from the website. Every time something is updated, it grabs it straight
// away. It doesn't have to wait for an update of the actual application." and "remember this is a library shared across
// all projects". One copy per PC user, in Evani.App's own data folder, used by every project.

// Where it lives: <userData>/evani-library (%APPDATA%\Evani.App\evani-library, ~/Library/Application Support/Evani.App/…).
export const LIBRARY_HOME = 'evani-library'

// When it checks the website (one small request; an unchanged library answers "304 not modified", nothing downloads):
// a minute after Evani.App starts, every 30 minutes while it runs, each time the library is opened and on Refresh.
// No model is ever asked: these are plain web requests.
export const LIBRARY_FIRST_CHECK_MS = 60_000
export const LIBRARY_CHECK_EVERY_MS = 30 * 60_000

// A hidden test instance only (the round trip, platform/scripts/library-round-trip.ts) may check sooner, so it sees
// "its next check" without waiting half an hour: EVANI_LIBRARY_FIRST_CHECK_MS and EVANI_LIBRARY_CHECK_MS, each 2 s to
// 30 min. A normal Evani.App always uses the times above.
export function libraryCheckTimes(env: Record<string, string | undefined>, headless: boolean): { first: number; every: number } {
  const pick = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw)
    return headless && raw && Number.isInteger(n) && n >= 2_000 && n <= LIBRARY_CHECK_EVERY_MS ? n : fallback
  }
  return { first: pick(env.EVANI_LIBRARY_FIRST_CHECK_MS, LIBRARY_FIRST_CHECK_MS), every: pick(env.EVANI_LIBRARY_CHECK_MS, LIBRARY_CHECK_EVERY_MS) }
}

// The staged background download (modest on the network and the PC; the owner minds load and bandwidth):
// stage 1 (what is needed to open it), then 2 (models), then 3 (pictures); at most 2 files at a time, a batch of at most
// 8 files or 4 MB, then a 15-second pause; while the computer queue says the PC is busy it waits (looking again every
// minute). When someone presses Open (or Refresh) before the library is ready: 4 at a time, no pauses.
export const LIBRARY_LIMITS_APP = {
  backgroundAtOnce: 2,
  foregroundAtOnce: 4,
  batchFiles: 8,
  batchBytes: 4 * 1024 * 1024,
  batchPauseMs: 15_000,
  busyRecheckMs: 60_000,
  timeoutMs: 20_000, // a manifest request
  fileTimeoutMs: 5 * 60_000, // one file (the largest is ~5 MB)
  resumeOverBytes: 1024 * 1024, // a file over 1 MB that was cut off goes on from where it got to (HTTP Range)
  partMaxAgeMs: 7 * 24 * 3600_000, // a cut-off part older than this is cleaned up
  diskSpareBytes: 50 * 1024 * 1024 // free space needed: the missing bytes ×2 plus this
} as const

// Expected disk use: about 11 MB per library build; at most about 25 MB with the previous build kept for fallback.
export const LIBRARY_EXPECTED_DISK = 'about 11 MB, at most about 25 MB while the previous version is kept'

// ---- Where each Evani server's library is ----

export interface LibrarySource {
  stage: 'live' | 'test'
  play: string // the file host, no trailing slash: <play>/library/<stage>/manifest.json, <play>/library/blobs/…
  api: string // the server: <api>/v1/public/library is the fallback for the manifest
  local: boolean // the server on this computer (npm run dev in platform/): only then may test keys be used
}

const LIVE_API = 'https://ytuxp3jeac.execute-api.eu-west-2.amazonaws.com'
const TEST_API = 'https://api.test.invalid'

const isLoopback = (host: string): boolean => host === '127.0.0.1' || host === 'localhost' || host === '[::1]'

// The library of the Evani server at `apiOrigin`: the live and test stacks have their own file hosts; the local server
// on this computer serves its file host at /__play (platform/server/src/local.ts). Any other server has no library.
export function librarySourceOf(apiOrigin: string | null | undefined): LibrarySource | null {
  if (!apiOrigin) return null
  let u: URL
  try {
    u = new URL(apiOrigin)
  } catch {
    return null
  }
  const api = u.origin
  if (api === LIVE_API) return { stage: 'live', play: 'https://play.evani.app', api, local: false }
  if (api === TEST_API) return { stage: 'test', play: 'https://play-test.evani.app', api, local: false }
  if (u.protocol === 'http:' && isLoopback(u.hostname)) return { stage: 'test', play: `${api}/__play`, api, local: true }
  return null
}

// ---- States and their words ----

// ready: the saved library is complete and the last check was fine (up to date).
// updating: a newer version downloads in the background; the saved one can be opened meanwhile.
// preparing: no complete library yet; it is downloading.
// offline: the website couldn't be reached; the saved library is used.
// offline-empty: nothing saved yet and the website can't be reached.
// server-error: the website answered with an error or something unreadable.
// mismatch: a downloaded file failed its check and wasn't used.
// unsigned: the update isn't signed by Evani's library key, so nothing of it was used.
// disk-full: not enough free space to download the update.
// too-new: the update needs a newer Evani.App.
// none: there is no library on this server yet (nothing published), or this server has none.
export const LIBRARY_STATES = ['ready', 'updating', 'preparing', 'offline', 'offline-empty', 'server-error', 'mismatch', 'unsigned', 'disk-full', 'too-new', 'none'] as const
export type LibraryState = (typeof LIBRARY_STATES)[number]

export interface LibraryProgress {
  files: number // files done
  totalFiles: number
  bytes: number // bytes done (as downloaded: compressed where a file is stored compressed)
  totalBytes: number
  foreground: boolean // someone is waiting for it (Open or Refresh)
}

// What the UI layer (part 4: the button's tooltip and the Evani.dev tab's strip) gets.
export interface LibraryView {
  state: LibraryState
  words: string // one plain line for the state
  arriving: string | null // "1 approved update joins the library with its next build." (or null)
  arrivingCount: number // how many approved updates the next build will carry (the strip's "on its way")
  ready: boolean // a complete saved library can be opened now
  rev: number | null // the manifest revision in use
  assets: number // assets listed in the library in use
  savedAt: string | null // when the library in use was published (ISO)
  checkedAt: number | null // the last check that reached the website (ms)
  progress: LibraryProgress | null // while downloading
  busy: boolean // a check or download is running
}

const mb = (n: number): string => {
  const v = n / (1024 * 1024)
  return v >= 10 ? v.toFixed(0) : v >= 0.1 ? v.toFixed(1) : v > 0 ? '0.1' : '0'
}

const ago = (ms: number): string => {
  const m = Math.round(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`
  return `${Math.round(h / 24)} days ago`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayOf = (iso: string | null): string => {
  const d = iso ? new Date(iso) : null
  return d && !Number.isNaN(d.getTime()) ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : 'earlier'
}

const progressWords = (p: LibraryProgress): string => `${p.files} of ${p.totalFiles} files, ${mb(p.bytes)} of ${mb(p.totalBytes)} MB`

export interface WordsInput {
  state: LibraryState
  assets: number
  checkedAt: number | null
  now: number
  progress: LibraryProgress | null
  savedAt: string | null
  httpStatus?: number | null
  twice?: boolean // mismatch: the same file failed twice
  needBytes?: number // disk-full
}

// The one plain line for a state (design 2.6's table; never jargon, never a path).
export function libraryWords(i: WordsInput): string {
  const saved = `the library saved on this computer (from ${dayOf(i.savedAt)})`
  switch (i.state) {
    case 'ready':
      return `Evani Library · ${i.assets} asset${i.assets === 1 ? '' : 's'} · up to date${i.checkedAt !== null ? ` (checked ${ago(i.now - i.checkedAt)})` : ''}`
    case 'updating':
      return `Evani Library · updating in the background${i.progress ? ` (${progressWords(i.progress)})` : ''}. You can open it now.`
    case 'preparing':
      return `Getting the Evani Library ready${i.progress ? `: downloading ${progressWords(i.progress)}` : ''}…`
    case 'offline':
      return `Can't reach evani.app. Showing ${saved}.`
    case 'offline-empty':
      return "The library hasn't downloaded yet and evani.app can't be reached. Connect to the internet and press Refresh."
    case 'server-error':
      return `evani.app didn't answer properly${i.httpStatus ? ` (error ${i.httpStatus})` : ''}. ${i.savedAt ? `Showing ${saved}. ` : ''}Refresh tries again.`
    case 'mismatch':
      return i.twice
        ? `A library file didn't match its check twice, so it wasn't used and the library stays on ${i.savedAt ? 'the saved version' : 'hold'} until evani.app is fixed.`
        : "A library file didn't match its check and wasn't used. It will be fetched again."
    case 'unsigned':
      return `This library update isn't signed by Evani, so it wasn't used.${i.savedAt ? ` Showing ${saved}.` : ''}`
    case 'disk-full':
      return `Not enough free space to update the library${i.needBytes ? ` (needs ${mb(i.needBytes)} MB)` : ''}.${i.savedAt ? ` Showing ${saved}.` : ''}`
    case 'too-new':
      return `This library update needs a newer Evani.App.${i.savedAt ? ` Showing ${saved}.` : ' Update Evani.App to get it.'}`
    case 'none':
      return 'evani.app has no library to download yet.'
  }
}

export function arrivingWords(n: number): string | null {
  if (n <= 0) return null
  return `${n} approved update${n === 1 ? ' joins' : 's join'} the library with its next build.`
}

// The IPC channels (src/main/evaniLibrary.ts; src/preload/index.ts).
export const LIBRARY_CHANNELS = { get: 'evaniLibrary:get', refresh: 'evaniLibrary:refresh', update: 'evaniLibrary:update' } as const
