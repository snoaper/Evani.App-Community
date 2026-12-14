// The Restart & update dialog's rules (src/renderer/src/components/RestartDialog.tsx,
// and the phone's src/renderer/src/remote/RestartPanel.tsx), kept pure for the tests.
//
// Why the button can't start: the window reads the main process's answer
// (UpdateStatus.unavailable) when it opens, but an installed copy downloads its
// update minutes later (appUpdate.ts: the first check is two minutes after the
// start). In 0.2.5 that first answer ("There is no new version of Evani.App to
// install yet.") stayed, so a downloaded update showed as ready beside a
// greyed-out button. The live pending state (pushed on every change) wins: a
// downloaded update is always installable from here, and the main process
// checks again when the button is pressed (update.ts restartAndUpdate).
//
// What the dialog says: an installed copy installs a downloaded version; only
// the source copy builds from its folder, so only it mentions folders, builds
// or source changes.

import type { UpdatePendingState } from './updatePending'
import { CUT_MS } from './pauseSteps'
import { DISRUPTIVE_LINE } from './disruptiveUpdate'

// The fast pause's backstop (src/main/pause.ts GRACE_MS is built from it): each project closes
// at its next safe point, usually within seconds, or is cut off cleanly after CUT_MS
// (src/shared/pauseSteps.ts); only a publish or upload in flight is waited for this long.
export const PAUSE_GRACE_MINUTES = 10
const CUT_SECONDS = Math.round(CUT_MS / 1000)

export function restartUnavailable(fetched: string | undefined, pending: UpdatePendingState | null | undefined): string | undefined {
  if (pending?.packaged) {
    // Downloaded and checked: Restart & update installs it.
    if (pending.pending && pending.ready) return undefined
    // Updates are off for this copy (live, from the same state as the main process).
    if (pending.unavailable) return pending.unavailable
  }
  return fetched || undefined
}

// The plain truth about Restart & update, one source for the card, the confirm window, the phone and the tool's text
// (tests/helpersKeepRunningWording.test.mjs). Restart & update restarts straight away: helpers on the helper host
// (docs/helpers-survive-restarts.md) are not paused or waited for (REPO-16); the real waits are these three.
// "Pause all and quit", the usage pause and a disruptive update (disruptiveUpdate.ts) stay real pauses and say so.
export const HELPERS_KEEP_RUNNING = 'Helpers keep working through the update.'
export const NOTHING_WAITS = 'Nothing pauses or waits for running work.'
export const UPDATE_BRIEF_WAITS =
  "Only brief waits remain: saves and merges into this project's folder wait while the update builds; " +
  'every step waits the few seconds Evani.App is closed; the main chat (and helpers inside it) picks up afterwards.'
// An installed copy builds nothing from a folder, so only the other two waits apply.
export const UPDATE_BRIEF_WAITS_INSTALLED =
  'Only brief waits remain: every step waits the few seconds Evani.App is closed; the main chat (and helpers inside it) picks up afterwards.'
/**
 * The confirm window's one line when the merge line is checking a branch (8 Dec 2026: three of six restarts landed in a
 * merge check, which died and started again from zero). It only informs: the restart still goes at once (REPO-16), and the
 * check carries on through it (docs/merge-line.md "Through a restart").
 */
export function mergeCheckLine(check: { startedAt: number } | null | undefined, now: number): string | null {
  if (!check || !(check.startedAt > 0)) return null
  const minutes = Math.floor(Math.max(0, now - check.startedAt) / 60_000)
  const howFar = minutes < 1 ? 'has just started' : `is ${minutes} minute${minutes === 1 ? '' : 's'} in`
  return `A merge check ${howFar}; it will carry on through the update.`
}

export const UPDATE_HELPERS_NOTE = `${HELPERS_KEEP_RUNNING} ${UPDATE_BRIEF_WAITS}`

// The paragraph under the title, before the list of running work. `disruptive`: the one-off update that needs work to
// pause (its own reason, or the plain line), instead of "helpers keep working".
export function restartIntro(o: { packaged: boolean; canLive: boolean; disruptive?: string | boolean }): string {
  const why = typeof o.disruptive === 'string' && o.disruptive.trim() ? o.disruptive.trim() : DISRUPTIVE_LINE
  const note = o.disruptive
    ? why
    : `${NOTHING_WAITS} ${o.packaged ? `${HELPERS_KEEP_RUNNING} ${UPDATE_BRIEF_WAITS_INSTALLED}` : UPDATE_HELPERS_NOTE}`
  const lead = `${o.canLive ? 'Or restart: ' : ''}${note}`
  if (o.packaged) return `${lead} Evani.App closes, installs the new version it has downloaded and opens again. Your projects, chats and settings stay as they are.`
  return `${lead} Evani.App closes, installs the new version from its folder, checks it starts cleanly and opens again. If the new version has a problem, the previous one comes back with a report. Your source changes are never touched.`
}

// While Evani.App closes for the update.
export function restartClosingNote(o: { packaged: boolean }): string {
  if (o.packaged) return 'Evani.App closes now, installs the new version and opens again by itself. A small window shows how the update is going. Paused work carries on afterwards.'
  return 'Evani.App closes now and opens again by itself in a minute or two, once the new version has been built and checked. A small window shows how the update is going. Paused work carries on afterwards.'
}

// While the pause saves each project (the "Pausing work…" card), in what really happens:
// safe points first, then a clean cut after CUT_SECONDS; only short critical steps are waited for (src/main/pause.ts).
export function restartPausingNote(o: { quit: boolean }): string {
  if (!o.quit) {
    return (
      `${HELPERS_KEEP_RUNNING} The main chat, and any helpers it runs inside that chat, stop at their next safe point (usually within seconds) and pick up after the restart. ` +
      `One still busy after ${CUT_SECONDS} seconds has its step cut off cleanly and run again after the restart; test runs and builds are stopped at once. ` +
      'A git step or a file being saved finishes first, and a publish or upload is never cut off half-way. Messages you send now are kept and sent then too.'
    )
  }
  const after = o.quit ? 'next time Evani.App starts' : 'after the restart'
  return (
    'Nothing new starts. Each project stops at its next safe point and is saved, usually within seconds. ' +
    `One still busy after ${CUT_SECONDS} seconds has its step cut off cleanly and run again ${after}; test runs and builds are stopped at once. ` +
    'A git step or a file being saved finishes first, and a publish or upload is never cut off half-way. ' +
    `Everything carries on where it left off ${after}. Messages you send now are kept and sent then too.`
  )
}
