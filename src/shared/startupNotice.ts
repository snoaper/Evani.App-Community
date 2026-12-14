// The "Update now" notice at launch: shown before any AI session starts, when an
// update is ready. Plain words and the few numbers both sides share; the order of
// events is src/main/startupGateCore.ts.

// How long the check for an update may take at launch. Slow, offline or failing
// means "no update": it never holds the start-up up longer than this.
export const STARTUP_CHECK_TIMEOUT_MS = 1500

// How long the notice stays up. Not clicked in this time: it goes away and
// everything starts as usual (once per launch).
export const STARTUP_NOTICE_MS = 5000

export const STARTUP_NOTICE_LINE = 'A new version of Evani.App is ready.'
export const STARTUP_NOTICE_BUTTON = 'Update now'
export const STARTUP_NOTICE_UPDATING = 'Starting the update…'

// What the window is told: how long is left, so its countdown matches the main process's clock.
export interface StartupNotice {
  remainingMs: number
  totalMs: number
}

// How the notice ended: clicked (the update starts, no AI session does), timed out (start-up
// goes on), or failed (the update didn't start, so start-up goes on).
export type StartupNoticeEnd = 'clicked' | 'timeout' | 'failed'
