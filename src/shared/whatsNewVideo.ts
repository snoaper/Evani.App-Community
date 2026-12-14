// The what's-new video pop-up (components/WhatsNewVideo.tsx): after an update, the first time the app
// opens, the new version's motion video plays in a small card with Skip and close. It shows once per
// version; What's New keeps it to watch again. Every website release ships one (docs/release.md,
// "Tutorials and the what's-new video"). Pure: no DOM.

import { compareVersions, type ChangelogEntry } from './changelog'
import { TOURS } from './tours'
import { dueTours } from './toursSeen'

export const VIDEO_SHOWN_KEY = 'evani.whatsNewVideo.shown'
// How long after the window is ready the card waits, so start-up cards and the sign-in settle first.
export const POPUP_DELAY_MS = 1500

const VERSION = /^\d+\.\d+\.\d+$/

/**
 * The entry whose video to pop up, or null: the newest shipped entry, when it has a video and its
 * version is newer than the one whose video was last shown (never an older one, never twice).
 */
export function popupEntry(entries: readonly ChangelogEntry[], lastShown: string | null | undefined): ChangelogEntry | null {
  const newest = entries.find((e) => !e.upcoming)
  if (!newest || newest.media?.kind !== 'video' || !newest.media.file) return null
  if (typeof lastShown === 'string' && VERSION.test(lastShown) && compareVersions(newest.version, lastShown) <= 0) return null
  return newest
}

/**
 * Whether a tour that starts by itself in the main window is still to come this session (not seen at
 * its version, not yet tried): the pop-up waits for it, so a first open's setup tour always goes first.
 */
export function appTourDue(toursSeen: unknown, tried: (id: string) => boolean): boolean {
  return dueTours(toursSeen, TOURS, 'app').some((t) => !tried(t.id))
}

export const POPUP_WORDS = {
  heading: (version: string) => `What’s new in version ${version}`,
  skip: 'Skip',
  close: 'Close',
  again: 'You can watch it again any time in What’s New.'
}
