// "Save to GitHub, then restart & update" (the owner, 2026-11-17; REPO-26, docs/two-pcs.md "Save, restart & update"):
// the window's words and the shapes of the one staged pipeline that sends the finished work on Evani.app to the
// shared private GitHub copy, checks it arrived, then hands over to Restart & update. Pure words and shapes, shared
// by the pipeline (src/main/shipPipelineCore.ts), its wiring (src/main/pcSync.ts), the npm script
// (scripts/update-ship.mjs) and the Restart & update window (RestartDialog.tsx).
//
// The owner's words and card answers are in the Evani Bible (REPO-26 (4)). The stage names below stay technical for
// the log and the script; the window shows STAGE_LABELS.

// The window's title and main button when this PC sends to GitHub first (the two-PC sync is on). One place each.
export const SHIP_TITLE = 'Save to GitHub, then restart & update'
export const SHIP_BUTTON = 'Save, restart & update'
// With the sync off on this PC (no GitHub): today's plain words, and nothing is ever sent.
export const PLAIN_TITLE = 'Restart & update Evani.App'
export const PLAIN_BUTTON = 'Restart & update'
// The phone (Evani Remote, RestartPanel.tsx): its button that starts the PC's update and that step's heading (the
// owner, 2026-11-17, REPO-26 (4)); with no GitHub, today's words.
export const PHONE_SHIP_LABEL = 'Update GitHub and PC'
export const PHONE_PLAIN_LABEL = 'Restart & update computer'
export const phoneUpdateLabel = (shipFirst: boolean | undefined): string => (shipFirst ? PHONE_SHIP_LABEL : PHONE_PLAIN_LABEL)
// The phone's confirm step on such a PC (remoteRestart.ts confirmWords): its heading and Yes say the same thing, and the
// line before the PC's own words says GitHub comes first.
export const PHONE_SHIP_CONFIRM = { title: `${PHONE_SHIP_LABEL}?`, lead: 'It saves this version to GitHub first and checks it arrived; if that fails, nothing closes.', yes: PHONE_SHIP_LABEL }

export const SHIP_STAGES = ['preflight', 'commit', 'push', 'verify', 'restart'] as const
export type ShipStage = (typeof SHIP_STAGES)[number]
export type StageStatus = 'done' | 'skipped' | 'failed'

// One stage's result: the structured line the script prints and the log keeps.
export interface StageResult {
  stage: ShipStage
  status: StageStatus
  reason: string
  durationMs: number
}

// What the owner reads for each step (no "commit", no git words).
export const STAGE_LABELS: Record<ShipStage, string> = {
  preflight: 'Safety checks',
  commit: 'Gather the finished work',
  push: 'Save it to GitHub',
  verify: 'Check GitHub has it',
  restart: 'Restart & update'
}

// Why a stage failed: each has one plain reason for the window. Detail (files, git's words) goes to the log only.
export type ShipFailCode =
  | 'url-has-sign-in'
  | 'wrong-branch'
  | 'mid-merge'
  | 'mid-rebase'
  | 'offline'
  | 'pull-refused'
  | 'merge-conflict'
  | 'merge-checks'
  | 'uncommitted'
  | 'no-version'
  | 'diverged'
  | 'public-repo'
  | 'audit'
  | 'push-refused'
  | 'verify-mismatch'
  | 'error'

export function failReason(code: ShipFailCode, detail = ''): string {
  const d = detail ? ` (${detail})` : ''
  switch (code) {
    case 'url-has-sign-in':
      return 'The address of your GitHub copy on this PC has a sign-in written into it, so nothing was sent.'
    case 'wrong-branch':
      return 'Evani.App’s folder isn’t on its main line of work, so nothing was sent.'
    case 'mid-merge':
      return 'Evani.App’s folder is in the middle of putting two sets of changes together, so nothing was sent.'
    case 'mid-rebase':
      return 'Evani.App’s folder is in the middle of reordering changes, so nothing was sent.'
    case 'offline':
      return `Couldn’t reach GitHub${d}, so nothing was sent.`
    case 'pull-refused':
      return `Your other PC’s newer work couldn’t be brought in${d}, so nothing was sent.`
    case 'merge-conflict':
      return `This PC and your other PC changed the same parts of Evani.App${d}, so they can’t be put together by themselves. Nothing was sent.`
    case 'merge-checks':
      return `Your other PC’s work was brought in, but the checks failed after that${d}. Nothing was sent.`
    case 'uncommitted':
      return detail
        ? `Your other PC has newer work, and a change here that isn’t saved yet stops it being brought in: ${detail}. Nothing was sent.`
        : 'Your other PC has newer work, and changes here that aren’t saved yet stop it being brought in. Nothing was sent.'
    case 'no-version':
      return 'Evani.App’s folder has no saved version to send.'
    case 'diverged':
      return 'This PC and your other PC each have work the other doesn’t, and they couldn’t be compared. Nothing was sent.'
    case 'public-repo':
      return 'Your GitHub copy isn’t private, so nothing was sent to it.'
    case 'audit':
      return 'The safety check found files that must not go to GitHub (such as an installer or a scratch file). Nothing was sent.'
    case 'push-refused':
      return `GitHub didn’t take the new work${d}.`
    case 'verify-mismatch':
      return 'GitHub doesn’t show the work that was just sent, so Evani.App didn’t restart.'
    case 'error':
      return `Something went wrong while sending${d}. Nothing was changed on this PC.`
  }
}

// One step in the window's list.
export type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'waiting'
export interface ShipStepView {
  stage: ShipStage
  label: string
  state: StepState
  line?: string // a short plain line under it (what it found, or why it failed)
}

// What the Restart & update window shows while the pipeline runs and after it stops (PauseState.pipeline).
export interface ShipPipelineView {
  runId: string
  steps: ShipStepView[]
  // Loose changes in the folder nobody has saved yet: left out and listed (the owner's card answer).
  loose: string[]
  outcome: 'running' | 'ready' | 'nothing-to-send' | 'waiting' | 'failed'
  failed?: { stage: ShipStage; label: string; reason: string }
  waitUntil?: number // waiting: when it tries again (ms)
}

// Before the click: does this PC send to GitHub first, and what loose changes would be left out?
export interface ShipPlan {
  shipFirst: boolean
  loose: string[]
}

export const pendingSteps = (): ShipStepView[] => SHIP_STAGES.map((stage) => ({ stage, label: STAGE_LABELS[stage], state: 'pending' }))

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`

// The line under "Gather the finished work".
export function gatherLine(toSend: number, loose: number): string {
  const send = toSend ? `${n(toSend, 'saved change')} to send` : 'nothing new to send'
  return loose ? `${send}; ${n(loose, 'unsaved change')} left out (listed below)` : send
}

// The loose changes, in plain words (the names go under a closed Details).
export function looseLine(count: number): string {
  if (!count) return 'Nothing unsaved in Evani.App’s folder.'
  return `${n(count, 'change')} in Evani.App’s folder ${count === 1 ? 'isn’t' : 'aren’t'} saved yet, so ${count === 1 ? 'it is' : 'they are'} left out and not sent. They stay on this PC, untouched.`
}

// The waiting line while GitHub's own limit on checks resets (or the connection comes back).
export function waitLine(why: string, untilMs: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((untilMs - now) / 1000))
  const when = s < 60 ? `in ${s} seconds` : `in ${Math.round(s / 60)} minute${Math.round(s / 60) === 1 ? '' : 's'}`
  return `Waiting: ${why}. Trying again ${when}; nothing has closed.`
}

// The window's line once a stage fails: which step, and why, in plain words.
export function failedLine(stage: ShipStage, reason: string): string {
  return `Stopped at “${STAGE_LABELS[stage]}”: ${reason} Evani.App didn’t restart and keeps running. Evani AI has been asked to fix it; press Try again once it says it’s done.`
}

// The window's paragraph when this PC saves to GitHub first.
export const SHIP_INTRO =
  'First it saves the finished work to your private GitHub copy, so your other PC can update to the same version, and checks GitHub has it. Changes nobody has saved yet are left out and listed. If a step fails, nothing closes: you see which step and why, Evani AI is asked to fix it, and you can try again.'
// While it saves and builds (nothing is paused or closed yet).
export const SHIP_BUILDING_NOTE =
  'You can keep working: nothing is paused or closed yet. Once the new version has passed its test start, Evani.App restarts (about half a minute); helpers keep working through it. If a step fails, nothing closes.'
export const TRY_AGAIN = 'Try again'
