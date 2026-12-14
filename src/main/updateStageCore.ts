// Restart & update builds first (A/B): the plain parts of updateStage.ts.
//
// In the Rust app built from this repo, the new version is built and test-started
// while Evani.App keeps running and the owner keeps working (shell-updater.mjs
// --stage). Only once that has passed does the pause begin; the updater it hands
// over to then just closes Evani.App, swaps the checked build in and starts it
// until healthy (--prepared-stage ... --stage-checked ...), or puts the previous
// version back. A build or test start that fails never closes anything: the
// owner gets the report and Evani.App's own orchestrator is told what to fix.
// Tests: tests/updateStage.test.mjs.

import path from 'node:path'

// update/staged.json, as shellInstall.mjs stageOutcome writes it.
export interface StagedOutcome {
  id: string
  pid: number
  ok: boolean
  time: string
  kind: 'fast' | 'full' | null
  why: string
  stage: string | null
  installer: string | null
  fingerprint: string | null
  build: string | null
  version: string | null
  product: string | null
  smokeMs?: number
  step?: string | null
  reason?: string | null
  report?: string | null
}

// A checked build, waiting to be installed once the pause is done.
export interface PreparedStage {
  id: string
  stage: string
  installer: string | null
  fingerprint: string
  kind: 'fast' | 'full'
  build: string | null
}

// The outcome of the run that just ended (`pid`), or null when the file is
// missing, malformed or another run's (a stale one never counts).
export function readStagedOutcome(raw: unknown, pid: number | undefined): StagedOutcome | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Partial<StagedOutcome>
  if (typeof o.id !== 'string' || typeof o.ok !== 'boolean' || typeof o.pid !== 'number') return null
  if (pid !== undefined && o.pid !== pid) return null
  return o as StagedOutcome
}

// A good outcome as the build to install, or null if it isn't one.
export function preparedFrom(o: StagedOutcome | null): PreparedStage | null {
  if (!o?.ok || !o.stage || !o.fingerprint || (o.kind !== 'fast' && o.kind !== 'full')) return null
  if (o.kind === 'full' && !o.installer) return null
  return { id: o.id, stage: o.stage, installer: o.kind === 'full' ? o.installer : null, fingerprint: o.fingerprint, kind: o.kind, build: o.build ?? null }
}

// What the updater that installs it is given (after its usual arguments).
export function preparedArgs(p: PreparedStage): string[] {
  return ['--prepared-stage', p.stage, '--stage-checked', p.fingerprint, ...(p.installer ? ['--prepared-installer', p.installer] : [])]
}

// Where a prepared stage keeps its build stamp and its claim (owner.json: the
// app waiting to install it; shellInstall.mjs tidyStaged keeps it while that runs).
export const stageStampFile = (stage: string): string => path.join(stage, 'resources', 'app', 'out', 'main', 'vibedeck-build.json')
export const stageClaimFile = (stage: string): string => path.join(path.dirname(stage), 'owner.json')

// Is the checked build still there, unchanged? (Just before closing.)
export function preparedStillGood(p: PreparedStage, stamp: { fingerprint?: unknown } | null): { ok: true } | { ok: false; error: string } {
  if (!stamp) return { ok: false, error: `The new version that was built and checked is no longer there (${p.stage}), so nothing was closed or installed. Use Restart & update again to build it afresh.` }
  if (stamp.fingerprint !== p.fingerprint) return { ok: false, error: 'The new version that was built and checked was changed before it could be installed, so nothing was closed or installed. Use Restart & update again to build it afresh.' }
  return { ok: true }
}

// The updater's step lines ("<time> [<run id>] -- <step>") in plain words, for the window.
const STEP_WORDS: Record<string, string> = {
  'Build the new version': 'Building the new version while you keep working…',
  'Build the installer': 'Building the new Evani.App program while you keep working (several minutes)…',
  'Set the new version aside': 'Setting the new version aside…',
  'Test-start the new version beside Evani.App': 'Test-starting the new version on a throwaway profile…'
}
export const STAGE_FIRST_STEP = 'Getting ready to build the new version…'

// package.mjs step 3b (rust-shell/scripts/linkBuild.mjs), passed through by the updater ("   | ..."): building the
// Evani.Link built into Evani.App, the first time on a PC about 20 minutes (cargo keeps it for later updates).
const LINK_BUILDING = /\|\s+Evani\.Link \S+ \([0-9a-f]+\): building( for the first time on this PC)?/
const LINK_DONE = /\|\s+(Evani\.Link \S+: (already built|evani-link-agent)|✗ Evani\.Link wasn’t built)/
export const LINK_FIRST_BUILD_WORDS = 'Building Evani.Link for the first time on this PC, about 20 minutes, while you keep working…'
export const LINK_BUILD_WORDS = 'Building Evani.Link’s new version while you keep working…'

export function stageStepFromLine(line: string): string | null {
  const link = LINK_BUILDING.exec(line)
  if (link) return link[1] ? LINK_FIRST_BUILD_WORDS : LINK_BUILD_WORDS
  if (LINK_DONE.test(line)) return STEP_WORDS['Build the new version']
  const m = /\]\s+--\s+(.+?)\s*$/.exec(line)
  return m ? (STEP_WORDS[m[1]] ?? null) : null
}

// The updater ended: exit 3 is another update running; else its outcome says.
export type StageEnd =
  | { kind: 'ready'; prepared: PreparedStage }
  | { kind: 'failed'; step: string; reason: string; report: string | null }
  | { kind: 'busy' }
  | { kind: 'cancelled' }

export function stageEnd(o: { code: number | null; outcome: StagedOutcome | null; cancelled: boolean; output: string }): StageEnd {
  if (o.cancelled) return { kind: 'cancelled' }
  if (o.code === 3) return { kind: 'busy' }
  const prepared = o.code === 0 ? preparedFrom(o.outcome) : null
  if (prepared) return { kind: 'ready', prepared }
  if (o.outcome && !o.outcome.ok) return { kind: 'failed', step: o.outcome.step || 'Build the new version', reason: o.outcome.reason || 'it stopped without saying why', report: o.outcome.report ?? null }
  // No outcome at all (it crashed, or a bad command line): its last words.
  const lines = o.output.trim().split(/\r?\n/).filter(Boolean)
  const last = lines.slice(-3).join(' ').slice(0, 600)
  // Ended without an outcome and without a word of why (no "✗" refusal, no crash, no error line): it was most likely stopped from outside
  // (a forced stop exits with code 1 and leaves its lock behind), not refused by the step its last line names. Saying so keeps
  // a step that was only running when it stopped (11 Dec: E.Mesh's check, 0b) from being taken for the cause.
  if (lines.length && !lines.some((l) => /✗|CRASHED|\berror\b|\bfailed\b|refus/i.test(l))) {
    return { kind: 'failed', step: 'Build the new version', reason: `the updater stopped suddenly with code ${o.code ?? '?'} and no reason was recorded: it left no refusal, crash or error line, so it may have been ended from outside while it worked (try Restart & update again). Its last words, the step it was on, not the cause: ${last}`, report: null }
  }
  return { kind: 'failed', step: 'Build the new version', reason: `the updater ended with code ${o.code ?? '?'}${last ? `: ${last}` : ''}`, report: null }
}

// One plain line for the owner (the window and the chat notice).
export function stageFailedLine(e: Extract<StageEnd, { kind: 'failed' }>): string {
  const what = e.step === 'Test-start the new version beside Evani.App' ? 'The new version failed its test start' : e.step === 'Build the installer' ? "The new Evani.App program didn't build" : "The new version didn't build"
  return `${what}, so Evani.App kept running and nothing was changed. You can keep working.${e.report ? ` Error report: ${e.report}` : ''}`
}

export const STAGE_FAILED_LABEL = "[Update didn't go through]"

// What Evani.App's own orchestrator is told, so it can fix it and try again.
export function stageFailedMessage(e: Extract<StageEnd, { kind: 'failed' }>): string {
  return [
    `${STAGE_FAILED_LABEL} Restart & update builds and test-starts the new version while everything keeps running. That failed at "${e.step}", so Evani.App was never closed and nothing was installed; all work carried on.`,
    `What failed:\n${e.reason.trim().slice(0, 4000)}`,
    e.report ? `Error report: ${e.report}` : '',
    'Fix it in this folder, check with `npm run test:quick` (the type-check, the nearest tests and the core smoke set), then call restart_and_update again.'
  ]
    .filter(Boolean)
    .join('\n\n')
}
