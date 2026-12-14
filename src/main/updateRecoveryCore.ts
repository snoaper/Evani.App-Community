// After a restart: did the last Restart & update really finish? Plain logic
// (no Electron), used by update.ts and pauseControl.ts; tests/updateRecovery.test.mjs.
//
// The updater (scripts/updater.mjs) writes update/progress.json at every step
// and marks it done at the end, with last-result.json saying how it went. If
// the updater is stopped part-way (on 2026-10-08 it was taken down together
// with an Evani.App that wouldn't close), neither happens: the progress file
// stays "not done" and no result is written. Evani.App then notices on its next
// start, says so in plain words, and never tells an orchestrator "Resumed after
// the update" as if the new version were running.

import type { BuildInfo, ResumePlan, UpdateResult } from '../shared/types'

// update/progress.json, as the updater writes it.
export interface UpdateProgress {
  id?: string
  text?: string
  time?: string
  updaterPid?: number
  done?: boolean
  result?: 'success' | 'failed'
  step?: string
  from?: string // fingerprint of the build that was running (newer updaters)
  to?: string // fingerprint of the build being installed (newer updaters)
}

export interface UpdateLock {
  pid?: number
  started?: string
  id?: string
}

// The update stopped part-way: { id, step } of the run, or null.
export function interruptedUpdate(i: {
  progress: UpdateProgress | null
  lock: UpdateLock | null
  lastResult: UpdateResult | null
  isAlive: (pid: number) => boolean
}): { id: string; step: string; updaterPid?: number; from?: string; to?: string } | null {
  const p = i.progress
  if (!p?.id || p.done) return null
  // Still at work (e.g. Evani.App was opened by hand while it builds).
  if (p.updaterPid && i.isAlive(p.updaterPid)) return null
  if (i.lock?.pid && i.lock.id !== p.id && i.isAlive(i.lock.pid)) return null
  // Already recorded.
  if (i.lastResult?.id === p.id) return null
  return { id: p.id, step: p.step || 'Getting ready', updaterPid: p.updaterPid, from: p.from, to: p.to }
}

const label = (b: BuildInfo | null): string =>
  !b ? 'the previous version' : b.dirty ? `${b.short} + ${b.changedFiles} uncommitted change${b.changedFiles === 1 ? '' : 's'}` : b.short

// Steps before the updater touches out/: stopped there, nothing was changed.
const BEFORE_BUILD = new Set([
  'Getting ready',
  'Wait for Evani.App to close',
  'Wait for VibeDeck to close', // the same step in an updater from before the rebrand
  'Check nothing else runs from the folder',
  'Move the data folder',
  'Resume plan',
  'Back up the current build',
  'Dependencies',
  'Typecheck',
  'Check the updater script'
])

// What Evani.App shows (the update banner) and keeps (last-result.json).
export function interruptedResult(
  run: { id: string; step: string; to?: string },
  running: BuildInfo | null,
  now: Date,
  report?: string
): UpdateResult {
  const newRunning = !!run.to && !!running?.fingerprint && running.fingerprint === run.to
  return {
    id: run.id,
    result: 'failed',
    interrupted: true,
    time: now.toISOString(),
    step: run.step,
    reason: newRunning
      ? 'The updater stopped before its last checks, but the new version is the one running.'
      : `The update didn't finish, so you're still on the previous version${running ? ` (${label(running)})` : ''}. Try Restart & update again.`,
    previous: label(running),
    ...(BEFORE_BUILD.has(run.step) ? { changed: false } : {}),
    ...(report ? { report } : {}),
    seen: false
  }
}

// The error report for an update that stopped part-way (markdown).
export function interruptedReport(run: { id: string; step: string; updaterPid?: number }, result: UpdateResult, logLines: string[]): string {
  return [
    "# Evani.App update didn't finish",
    '',
    `- **Update:** ${run.id}`,
    `- **Stopped during:** ${run.step}`,
    `- **What happened:** the updater${run.updaterPid ? ` (pid ${run.updaterPid})` : ''} stopped without writing a result, so it never finished, rolled back or reopened Evani.App.`,
    `- **Now running:** ${result.previous}`,
    '',
    result.reason ?? '',
    '',
    'Your source files were not changed. Use Restart & update again to install them.',
    '',
    '## The update log for this run',
    '',
    '```',
    ...(logLines.length ? logLines : ['(no lines for this run in update.log)']),
    '```',
    ''
  ].join('\n')
}

// The resume plan after a restart: keep "success" only when the new build is
// really the one running; otherwise the update failed (the orchestrators are
// told so, and that none of the new changes are live).
//   expected: the build the updater reported installing (last-result.json,
//   written after the pause began); else the plan's `from` (the build that ran
//   when the pause began) must differ from the running one; else the updater's
//   own outcome counts.
export function verifyPlanOutcome(plan: ResumePlan, running: BuildInfo | null, lastResult: UpdateResult | null, report?: string): ResumePlan {
  if (plan.source && plan.source !== 'update') return plan
  const result = plan.outcome?.result
  if (result === 'cancelled' || result === 'failed') return plan
  const runningFp = running?.fingerprint
  const resultTime = lastResult ? Date.parse(lastResult.time) : NaN
  const fresh = !!lastResult && lastResult.result === 'success' && !lastResult.live && Number.isFinite(resultTime) && resultTime >= plan.createdAt
  const expected = fresh ? lastResult!.build?.fingerprint : undefined
  let installed: boolean
  if (expected && runningFp) installed = runningFp === expected
  else if (plan.from?.fingerprint && runningFp) installed = runningFp !== plan.from.fingerprint && result === 'success'
  else installed = result === 'success'
  if (installed) return plan
  return {
    ...plan,
    outcome: {
      result: 'failed',
      reason: `the update didn't finish, so Evani.App is still running the previous version${running ? ` (${label(running)})` : ''} and none of the changes since then are live. Tell the user, and suggest Restart & update again.`,
      ...(report ? { report } : {})
    }
  }
}
