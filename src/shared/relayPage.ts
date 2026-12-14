// Is the phone page on Evani's relay older than this PC's? (docs/remote.md, "Phone screens on the relay").
// Phones on the relay load the relay's own packed copy of the phone page (relay/pack-page.mjs), which is
// only refreshed when someone deploys the relay (relay/scripts/deploy.mjs). Restart & update doesn't
// touch it. So the PC compares the build it would serve (remoteServer.ts pageBuildOf) with the one the
// relay serves (its public /version.json), and warns in plain words when they differ. These rules never deploy; a PC
// that can deploy refreshes an older copy by itself (main/phonePagesCore.ts shouldAutoRefresh).
// Pure rules: no DOM, no Node, no Electron.

// 'stale': the relay's copy is older than this PC's. 'newer': the relay's copy is newer than this PC's (a later
// build was put there; this PC catches up with its next Evani.App update). The build ids are hashes of file
// names, so they only say "same or different"; which is newer comes from when each copy was built (below).
export type RelayPageState = 'same' | 'stale' | 'newer' | 'unknown'

// The build ids both sides write: remoteServer.ts / relay/pack-page.mjs hash(), base 36.
const BUILD = /^[0-9a-z]{1,32}$/

export const isBuildId = (v: unknown): v is string => typeof v === 'string' && BUILD.test(v) && v !== '0'

// The relay's /version.json body: { build, https, app }. Anything else (an error page, an old relay
// with no page, garbage) is "unknown", never a warning.
export function relayBuildFrom(body: unknown): string | null {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  return isBuildId(o.build) ? o.build : null
}

// Same, stale, newer, or unknown (either build missing): "stale" and "newer" show something.
// `pcAt` / `relayAt`: when each copy was built (ms since 1970; the PC's from its renderer build's manifest, the
// relay's `built` in /version.json, else the date of its /remote.html). Different builds and the relay's time
// later than the PC's: 'newer'. Either time unknown, or the PC's later (or equal): 'stale' (as before).
export function relayPageState(pcBuild: string | null | undefined, relayBuild: string | null | undefined, pcAt?: number | null, relayAt?: number | null): RelayPageState {
  if (!isBuildId(pcBuild) || !isBuildId(relayBuild)) return 'unknown'
  if (pcBuild === relayBuild) return 'same'
  return isTime(pcAt) && isTime(relayAt) && relayAt > pcAt ? 'newer' : 'stale'
}

export const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 1_500_000_000_000 && v < 4_000_000_000_000

// The relay's /version.json `built` (written by relay/pack-page.mjs), or null on a copy packed before it existed.
export function relayBuiltFrom(body: unknown): number | null {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  return isTime(o.built) ? o.built : null
}

// When to ask the relay again. Always at start and after an update (the app restarts, so that is a start);
// when a relay phone connects or Settings opens, at most every few minutes; otherwise every few hours.
// Never more often than MIN_GAP_MS, whatever asks, so the relay is never kept busy.
export const MIN_GAP_MS = 5 * 60_000
export const EVERY_MS = 6 * 60 * 60_000
export type CheckReason = 'start' | 'phone' | 'settings' | 'timer'

export function shouldCheck(lastAt: number | null, now: number, reason: CheckReason, inFlight: boolean): boolean {
  if (inFlight) return false
  if (lastAt === null) return true
  const gap = now - lastAt
  if (gap < 0) return true // the clock went back
  if (gap < MIN_GAP_MS) return false
  return reason === 'timer' ? gap >= EVERY_MS - MIN_GAP_MS : true
}

// The one-time notice: once for each stale relay build (OK remembers it), so later updates while the
// relay is still that old copy don't keep raising it; Settings › Evani Remote always shows the warning.
export function showNotice(state: RelayPageState, relayBuild: string | null | undefined, noticed: string | null | undefined): boolean {
  return (state === 'stale' || state === 'newer') && isBuildId(relayBuild) && relayBuild !== noticed
}

// The phone: is the page it shows older than the PC's, in a way a reload won't fix? `host` is what the page's
// own server says it serves (/version.json: the PC itself, or the relay); `pc` what the PC says over the remote
// API (page.build). When the page's server already has the PC's build, "New version - tap to reload" covers it.
export function phonePageStale(page: string | null | undefined, host: string | null | undefined, pc: string | null | undefined): boolean {
  if (!isBuildId(page) || !isBuildId(pc) || !isBuildId(host) || page === pc) return false
  return host === page // the server still has this old copy: only a relay deploy helps (unknown: nothing)
}

// Hide on the phone's banner is remembered for the exact pair it was hidden for: this phone page's build and the
// PC's. Hide once and it stays hidden across reloads and visits (localStorage); it comes back only when one of the
// two builds really changes (the PC updates, or the phone loads a different copy). null: nothing to remember.
export const STALE_HIDDEN_STORE = 'evani.remote.staleHiddenFor'
export function staleHideKey(page: string | null | undefined, pc: string | null | undefined): string | null {
  return isBuildId(page) && isBuildId(pc) && page !== pc ? `${page}>${pc}` : null
}
export function staleHidden(stored: string | null | undefined, key: string | null): boolean {
  return key !== null && stored === key
}

export const RELAY_PAGE_WORDS = {
  settings: 'Your phone screens on the relay are older than Evani.App on this PC, so some new things won’t show on your phone yet.',
  noticeTitle: 'Your phone screens are out of date',
  notice: 'Your phone screens on the relay are older than Evani.App on this PC, so some new things won’t show on your phone yet.',
  ask: 'Ask EVANI AI to update them',
  asked: 'Asked EVANI AI to update the phone screens.',
  askLine: 'Ask EVANI AI: update the phone screens.',
  ok: 'OK',
  newerSettings: 'Your phone screens on the relay are newer than Evani.App on this PC. This PC catches up with the next Evani.App update; nothing needs doing on your phone.',
  newerTitle: 'Your phone screens are newer than this PC',
  newerNotice: 'Your phone screens on the relay are newer than Evani.App on this PC. This PC catches up with the next Evani.App update; nothing needs doing on your phone.',
  phone: 'This phone screen is older than Evani.App on your PC.',
  phoneNewer: 'This phone screen is newer than Evani.App on your PC. Your PC catches up with its next Evani.App update; nothing needs doing on your phone.',
  phoneDismiss: 'Hide'
} as const

// What "Ask EVANI AI to update them" sends to Evani.App's own project chat (queued if it is busy).
// The deploy itself stays the orchestrator's job, with Chris's OK as for any deploy.
export function askUpdateMessage(pcBuild: string, relayBuild: string): string {
  return [
    'Please update the phone screens on the relay: they are older than Evani.App on this PC.',
    `(Relay serves phone page build ${relayBuild}; this PC has ${pcBuild}. Steps: relay/README.md, "The live server"; ask me before deploying.)`
  ].join('\n')
}
