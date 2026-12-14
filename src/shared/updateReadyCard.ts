// The "Update ready" pop-up of an installed copy (Windows or Mac Setup): once a
// new version has downloaded (src/main/appUpdate.ts), a clear card at the top
// of the window says so, with Restart now and Later. Restart now opens the
// usual dialog, which pauses work at a safe point before the installer runs
// (the same pause as the sidebar's Restart & update row, and the source
// copy's Restart & update). Later hides the card for a few hours (SNOOZE_MS),
// then it comes back; the sidebar row stays the whole time. A newer version
// than the one snoozed shows at once.
//
// A Mac copy that can't install updates itself (it isn't signed) gets the
// same card as "New version available" with Download and Later: the download
// opens in the browser.
//
// The source copy (run from its folder) never shows it: its updates are
// changes in the folder, offered by the sidebar button alone. The same for
// the Rust app built from this folder (shellSelfBuild.ts): its pending state
// has no `packaged` flag, so the card stays out of the owner's own flow.

import type { UpdatePendingState } from './updatePending'

// Later: how long the card stays away. Long enough not to nag, short enough
// that a customer is reminded the same day.
export const SNOOZE_MS = 4 * 60 * 60_000

export interface ReadyCardFacts {
  pending: UpdatePendingState | null
  pausePhase: string // PauseState.phase: 'none' when nothing is pausing or updating
  dialogOpen: boolean // the Restart & update dialog is already open
  noticeShown: boolean // the after-restart notice is in the same spot
  snoozed?: Snooze | null // Later was clicked for this version
  now?: number // ms; default Date.now()
}

export interface Snooze {
  version: string
  until: number // ms
}

export interface ReadyCard {
  version: string
  // ready: the update is downloaded; download: a Mac copy that must fetch it by hand.
  kind: 'ready' | 'download'
  title: string
  text: string
  action: string // the main button
  actionTip: string
  tip: string // the card's tooltip (the version is in here, not on the face)
  laterTip: string
}

export const READY_CARD_TIP =
  'Work pauses at a safe point first, then the update installs and Evani.App reopens. Nothing restarts until you say so.'
export const DOWNLOAD_CARD_TIP = 'The new version opens in your browser. Open it and drag Evani.App into Applications to update.'
export const LATER_TIP = 'Hide this for a few hours. The Restart & update button stays in the sidebar.'
export const LATER_DOWNLOAD_TIP = 'Hide this for a few hours. The download link stays in the sidebar.'

export function updateReadyCard(f: ReadyCardFacts): ReadyCard | null {
  const p = f.pending
  if (!p || !p.packaged || p.unavailable) return null
  if (f.pausePhase !== 'none' || f.dialogOpen || f.noticeShown) return null
  const now = f.now ?? Date.now()
  const asleep = (version: string) => !!f.snoozed && f.snoozed.version === version && f.snoozed.until > now
  const ready = p.ready?.version
  if (p.pending && ready) {
    if (asleep(ready)) return null
    // No version number on the card's face (cardContract.ts): it is in the tip, shown on hover.
    return {
      version: ready,
      kind: 'ready',
      title: 'Update ready',
      text: 'A new version of Evani.App has downloaded. Restart now to start using it. Work pauses at a safe point first.',
      action: 'Restart now',
      actionTip: readyCardTip(ready),
      tip: readyCardTip(ready),
      laterTip: LATER_TIP
    }
  }
  const dl = p.download
  if (!p.pending && dl?.version) {
    if (asleep(dl.version)) return null
    return {
      version: dl.version,
      kind: 'download',
      title: 'New version available',
      text: 'A new version of Evani.App is out. Download it, open it and drag Evani.App into Applications to update.',
      action: 'Download',
      actionTip: `${DOWNLOAD_CARD_TIP} (Evani.App ${dl.version})`,
      tip: `${DOWNLOAD_CARD_TIP} (Evani.App ${dl.version})`,
      laterTip: LATER_DOWNLOAD_TIP
    }
  }
  return null
}

export const readyCardTip = (version: string): string => `${READY_CARD_TIP} (Evani.App ${version})`

// Where Later is remembered (the window's local storage): JSON of a Snooze.
export const READY_SNOOZE_KEY = 'updateReady:snoozed'

export function parseSnooze(raw: string | null): Snooze | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<Snooze>
    return typeof v?.version === 'string' && typeof v.until === 'number' && Number.isFinite(v.until) ? { version: v.version, until: v.until } : null
  } catch {
    return null
  }
}

export const snoozeFor = (version: string, now = Date.now()): Snooze => ({ version, until: now + SNOOZE_MS })
