// Two PCs, one Evani.App version (the owner, 2026-11-15; the Evani Bible's REPO-23, docs/two-pcs.md): what the
// window and the cards say about it. Pure words and shapes, shared by the main process (src/main/pcSync.ts) and
// Settings › Updates (VersionSyncSettings.tsx).

import type { BuildInfo } from './types'

// Why a PC stopped instead of following or leading. Each one changes nothing and says so.
export type SyncStopReason =
  | 'wrong-branch'
  | 'uncommitted'
  | 'unpushed'
  | 'diverged'
  | 'audit'
  | 'public-repo'
  | 'url-has-sign-in'
  | 'push-refused'
  | 'pull-refused'
  | 'update-failed'
  | 'merge-conflict' // Restart & update's ship step: the two PCs' changes clash
  | 'merge-checks' // ...they merged, but the type-check or the nearest tests failed
  | 'no-version' // ...the built version has no commit to send

// 'held': the other PC is newer and this PC will follow, but not now (the owner said Later, is streaming live, or has a
// restart question open): nothing is changed and no card is raised; it follows by itself once that's over.
export type SyncPhase = 'off' | 'checking' | 'in-step' | 'leading' | 'following' | 'stopped' | 'unreachable' | 'waiting' | 'held'

// What Settings › Updates shows.
export interface PcSyncView {
  available: boolean // a self-built Evani.App whose folder has a shared GitHub copy to follow
  on: boolean // the sync is switched on for this PC (git config evani.twopcsync)
  phase: SyncPhase
  line: string // one plain line: where this PC stands
  build: { short: string; subject: string; builtAt: string; dirty: boolean } | null // the version stamp
  remoteShort?: string // the shared copy's version, when known
  checkedAt?: number
  stop?: { reason: SyncStopReason; text: string }
}

// The version stamp in plain words: "0248ff4e, built 15 Nov 2026 19:44".
export function versionLine(build: Pick<BuildInfo, 'short' | 'builtAt'> | null | undefined, locale = 'en-GB'): string {
  if (!build?.short) return 'This copy has no version stamp (it wasn’t built by Restart & update).'
  const when = new Date(build.builtAt)
  const at = Number.isNaN(when.getTime())
    ? ''
    : `, built ${when.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })} ${when.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}`
  return `Version ${build.short}${at}`
}

const short = (c?: string | null) => (c ? c.slice(0, 8) : '')

// The one line under the stamp.
export function phaseLine(phase: SyncPhase, o: { remote?: string | null; why?: string } = {}): string {
  switch (phase) {
    case 'off':
      return o.why ?? 'Keeping your two PCs on the same version is off on this PC.'
    case 'checking':
      return 'Checking your other PC’s version…'
    case 'in-step':
      return 'Both PCs are on the same version.'
    case 'leading':
      return `This PC has the newest version${o.remote ? ` (${short(o.remote)})` : ''}; sending it to your other PC.`
    case 'following':
      return `Your other PC has a newer version${o.remote ? ` (${short(o.remote)})` : ''}; this PC is updating to it now.`
    case 'stopped':
      return 'This PC isn’t on the same version as your other PC, and needs you: see the note below.'
    case 'unreachable':
      return `Couldn’t reach the shared GitHub copy just now${o.why ? ` (${o.why})` : ''}. It tries again within the hour.`
    case 'waiting':
      return 'An update is already running; the version check waits for it.'
    case 'held':
      return `Your other PC has a newer version${o.remote ? ` (${short(o.remote)})` : ''}. This PC updates to it by itself ${o.why ? `once ${o.why}` : 'a little later'}.`
  }
}

// ---- Following by itself, without getting in the owner's way (the owner, 2026-11-19: "Also make updates keep both
// PCs in step"). pcSyncCore.ts followHoldWhy / restartHoldWhy decide; these are their words. ----

// Why an automatic follow doesn't start now: finished in "…updates to it by itself once <why>".
export type FollowHold = 'later' | 'on-air' | 'asked'
export function followHoldWords(h: FollowHold): string {
  switch (h) {
    case 'later':
      return 'the Later you chose has passed (or press Check now)'
    case 'on-air':
      return 'your live stream has ended'
    case 'asked':
      return 'you have answered the restart question in the chat'
  }
}

// Why the built version waits before it restarts (an automatic follow only): one line in the building window.
export type RestartHold = 'on-air' | 'in-use'
export function restartHoldLine(h: RestartHold): string {
  return h === 'on-air'
    ? 'The new version is ready to match your other PC. Evani.App restarts once your live stream has ended; nothing is interrupted meanwhile.'
    : 'The new version is ready to match your other PC. Evani.App restarts once you have left this PC alone for a couple of minutes, so it doesn’t interrupt you.'
}

// The notice on the PC that follows. `other`: the other PC's name when Evani.Link told it ('' = "Your other PC");
// `build`: the build number it updates to; `merge`: this PC has work of its own, which is put together with it first.
export function followNotice(o: { other: string; build: number | null; short: string; merge: boolean }): string {
  const who = o.other || 'Your other PC'
  const which = o.build ? `build ${o.build}` : o.short
  return o.merge
    ? `${who} updated Evani.App (${which}). This PC is updating to match it now: its own new work and the other PC’s are put together and checked first, then sent to GitHub, so both end up the same. Your work keeps going.`
    : `${who} updated Evani.App (${which}). This PC is updating to match it now; your work keeps going.`
}

// The notice on the PC that followed by itself, once it has restarted on the version it followed (its "done"; the other
// PC shows peerNotice('done')). `other`: the other PC's name when Evani.Link told it ('' = "your other PC").
export function caughtUpNotice(o: { other: string; build: number | null; short: string }): string {
  const which = o.build ? `build ${o.build}` : o.short
  return `This PC has finished updating: it is now on the same version as ${o.other || 'your other PC'} (${which}).`
}

// What the other PC said over Evani.Link (pcSyncLinkCore.ts), as the notice on this PC.
export type PeerUpdateKind = 'following' | 'done' | 'later' | 'gave-up'
export function peerNotice(kind: PeerUpdateKind, name: string, o: { build?: number | null; why?: string } = {}): string {
  const who = name || 'Your other PC'
  switch (kind) {
    case 'following':
      return `${who} is updating to match this PC${o.build ? ` (build ${o.build})` : ''}.`
    case 'done':
      return `${who} is now on the same version as this PC${o.build ? ` (build ${o.build})` : ''}.`
    case 'later':
      return `${who} will update to match this PC later: Later was chosen there.`
    case 'gave-up':
      return `${who} couldn’t update to match this PC${o.why ? `: ${o.why}` : ''}. Nothing was changed there, and that PC says what to do.`
  }
}

// Why the other PC gave up, in a few plain words (the reason is one of a fixed list; anything else reads as "the update stopped").
export function gaveUpWords(reason: string): string {
  switch (reason) {
    case 'merge-conflict':
      return 'both PCs changed the same parts of Evani.App, so they can’t be put together by themselves'
    case 'merge-checks':
      return 'the checks failed after both PCs’ work was put together'
    case 'uncommitted':
      return 'it has changes that aren’t saved yet'
    case 'audit':
      return 'its safety check found files that must not go to GitHub'
    default:
      return 'its update stopped'
  }
}

// The card when a PC stops. Each says what happened, that nothing changed, and the one thing that fixes it.
// `held`: said in the Restart & update window, which has just held the restart and asked Evani AI to fix it.
export function stopText(reason: SyncStopReason, detail = '', o: { held?: boolean } = {}): string {
  const d = detail ? ` (${detail})` : ''
  switch (reason) {
    case 'wrong-branch':
      return `Your other PC has a newer Evani.App, but Evani.App’s folder on this PC isn’t on its main branch (Evani.app), so this PC didn’t update. Nothing was changed.`
    case 'uncommitted':
      return `Your other PC has a newer Evani.App, but this PC has changes in Evani.App’s folder that aren’t committed yet${d}, so it didn’t update. Nothing was changed. Ask Evani AI to finish or commit that work; this PC then catches up by itself.`
    case 'unpushed':
      return 'Your other PC has a newer Evani.App, and this PC also has new work of its own that the other PC doesn’t have yet. Nothing was changed. Ask Evani AI to bring the other PC’s changes in (a normal merge), then Restart & update: both PCs end up on the same version.'
    case 'diverged':
      return 'This PC and your other PC each have changes the other doesn’t, so neither can simply follow the other. Nothing was changed. Ask Evani AI to merge the two (a normal merge), then Restart & update here: the other PC follows by itself.'
    case 'audit':
      // Which files is for Evani AI and the update log, not the owner (the detail goes there: pcSync.ts, pauseControl.ts).
      return o.held
        ? 'Evani.App didn’t restart and keeps running the version it has. Before it restarts, this version has to be on your private GitHub copy for your other PC, and the safety check found files in it that must not go there (such as an installer or a scratch file). Nothing was sent. Evani AI has been asked to fix it: press Restart & update again once it says it’s done.'
        : 'This PC’s new version wasn’t sent to your other PC: the safety check found files in it that must not go to GitHub (such as an installer or a scratch file). Nothing was sent. Ask Evani AI to fix it, then use Restart & update again.'
    case 'public-repo':
      return 'The shared GitHub copy isn’t private, so nothing was sent to it and nothing was fetched. Make it private on GitHub; the sync carries on by itself.'
    case 'url-has-sign-in':
      return 'The shared GitHub copy’s address on this PC has a sign-in written into it, so nothing was sent. Ask Evani AI to take it out of the address (Git Credential Manager keeps the sign-in instead).'
    case 'push-refused':
      return `This PC’s new version couldn’t be sent to the shared GitHub copy${d}. Nothing was changed. It tries again within the hour.`
    case 'pull-refused':
      return `Your other PC’s newer version couldn’t be brought into Evani.App’s folder on this PC${d}. Nothing was changed.`
    case 'update-failed':
      return 'This PC tried to update to your other PC’s version, but the update didn’t work, so it kept the version it had. It won’t try that version again by itself: press Check now in Settings › Updates, or use Restart & update.'
    case 'merge-conflict':
      return `Restart & update is on hold: this PC and your other PC changed the same parts of Evani.App${d}, so they can’t be put together by themselves. Nothing was changed or sent. Ask Evani AI to merge the two, then Restart & update again.`
    case 'merge-checks':
      return `Restart & update is on hold: your other PC’s changes were brought in, but the checks failed after that${d}. Nothing was sent to your other PC. Ask Evani AI to fix it, then Restart & update again.`
    case 'no-version':
      return 'Restart & update is on hold: the new version has no saved version number to send to your other PC. Nothing was sent. Ask Evani AI to look at it, then Restart & update again.'
  }
}

// Restart & update with the sync on: one plain line in "What's in this update" and the building window while the
// version goes to the shared GitHub copy before the restart (src/main/pcSync.ts shipView).
export type ShipPhase = 'preparing' | 'merging' | 'checking' | 'sending' | 'waiting' | 'sent' | 'stopped'
export interface ShipView {
  phase: ShipPhase
  line: string
  tone: 'info' | 'wait' | 'error'
  retryAt?: number // waiting: when it tries again (ms)
}

export function shipLine(phase: ShipPhase, o: { why?: string; retryInMs?: number; stop?: string } = {}): string {
  switch (phase) {
    case 'preparing':
      return 'Checking your other PC’s version before building…'
    case 'merging':
      return 'Bringing in your other PC’s newer changes before building…'
    case 'checking':
      return 'Checking that both PCs’ changes work together…'
    case 'sending':
      return 'Sending this version to GitHub so your other PC can update too…'
    case 'waiting': {
      const mins = o.retryInMs ? Math.max(1, Math.round(o.retryInMs / 60_000)) : 0
      const when = !o.retryInMs ? 'soon' : o.retryInMs < 60_000 ? `in ${Math.round(o.retryInMs / 1000)} seconds` : `in ${mins} minute${mins === 1 ? '' : 's'}`
      return `The restart waits until this version is on GitHub for your other PC${o.why ? ` (${o.why})` : ''}. Trying again ${when}.`
    }
    case 'sent':
      return 'This version is on GitHub: your other PC updates to it by itself.'
    case 'stopped':
      return o.stop ?? 'The restart is on hold: this version couldn’t be sent to your other PC.'
  }
}

// The Windows notification when a PC starts following (the other PC's push is the notice that started it).
export const FOLLOW_TOAST = 'Your other PC updated Evani.App. This PC is updating to the same version now; your work keeps going.'
