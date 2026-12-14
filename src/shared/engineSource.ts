// The Evani.Dev engine fetched from its public source on GitHub (docs/evani-engine-from-github.md), for an
// install that has no engine of its own: no engine checkout, no C:\VibeArea\Evani.Dev, no pack placed by
// the installer. The owner's words (2026-11-16): "we've made this public on GitHub, so we should grab it from
// GitHub, and as we install, it should download and install it automatically". No question, no manual step.
// The disk and network work is in src/main/engineSourceCore.ts; the wiring in src/main/enginePack.ts.

// The one place the source is named. `tag` is the release Evani.App falls back to when GitHub names no
// release (null: only GitHub's latest release, never a branch head). Change it on purpose, like a pin.
export const ENGINE_SOURCE: { repo: string; tag: string | null; api: string; codeload: string } = {
  repo: 'snoaper/Evani-Dev',
  tag: null,
  api: 'https://api.github.com',
  codeload: 'https://codeload.github.com'
}

// Under the engine data folder (enginePack.ts engineDataDir): the copies, the record, the work in progress.
export const SOURCE_DIR = 'source'
export const SOURCE_RECORD = 'engine-source.json'
export const SOURCE_INCOMING = 'incoming-source'

// A downloaded copy looks for a newer release at most once a day (at start, and once a day while open).
export const SOURCE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000

// Why a try didn't work, as the tab says it. `retryInMs`: when Evani.App tries again by itself.
export type SourceFailKind = 'offline' | 'rate-limit' | 'no-release' | 'unusable' | 'damaged' | 'no-space'

const MIN = 60_000
// Network trouble: soon, then less often (5, 15, 30, then every 60 minutes). The rest: in 6 hours,
// since it changes only when the engine's maker publishes something (or the disk is freed).
export function sourceRetryDelay(kind: SourceFailKind, failures: number, resetAtMs?: number | null, now = Date.now()): number {
  if (kind === 'rate-limit' && resetAtMs && resetAtMs > now) return Math.min(60 * MIN, Math.max(MIN, resetAtMs - now + 5_000))
  if (kind === 'offline' || kind === 'rate-limit' || kind === 'damaged') return [5, 15, 30, 60][Math.min(3, Math.max(0, failures - 1))] * MIN
  return 6 * 60 * MIN
}

const inWords = (ms: number): string => {
  const m = Math.max(1, Math.round(ms / MIN))
  return m < 90 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(m / 60)} hours`
}

// The plain words for each failure: what happened, and the fix (Evani.App tries again itself; Try again too).
export function sourceFailWords(kind: SourceFailKind, retryInMs: number, detail?: string): { message: string; fix: string } {
  const again = `Evani.App tries again by itself in about ${inWords(retryInMs)}, or press Try again.`
  switch (kind) {
    case 'offline':
      return { message: 'Evani.App couldn’t reach GitHub to download Evani’s game engine. Is this PC online?', fix: again }
    case 'rate-limit':
      return { message: 'GitHub is limiting downloads from this PC just now, so Evani’s game engine couldn’t be downloaded yet.', fix: again }
    case 'no-release':
      return { message: 'Evani’s game engine has no release on GitHub yet, so there is nothing to download.', fix: again }
    case 'unusable':
      return { message: `The game engine on GitHub can’t be used by this Evani.App${detail ? ` (${detail})` : ''}.`, fix: again }
    case 'damaged':
      return { message: `The downloaded game engine didn’t match what GitHub lists${detail ? ` (${detail})` : ''}, so it wasn’t used.`, fix: again }
    case 'no-space':
      return { message: `There isn’t enough free space for Evani’s game engine${detail ? ` (${detail})` : ''}.`, fix: 'Free some space, then press Try again.' }
  }
}
