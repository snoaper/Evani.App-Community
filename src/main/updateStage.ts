// Restart & update builds first (A/B), in the Rust app built from this repo
// (updateStageCore.ts has the plain parts and the why). pauseControl.ts starts
// it once the owner has confirmed; while it runs, nothing pauses and every
// project keeps working. When the new version is built and its test start
// passed, `onReady` begins the usual safe pause, whose hand-over to the updater
// then only closes, swaps and starts (preparedArgs). When it fails, `onFailed`:
// nothing was closed or installed.
//
// One at a time: a second request while it builds joins this one; the updater's
// update.lock keeps any other update (npm run update, an older app) out, and its
// build set aside under <work>/staged/ can't be changed by a later build.

import fs from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import { killTreeSync } from './killTree'
import { appendUpdateLog, spawnShellStage, stagedOutcomeFile } from './update'
import {
  STAGE_FIRST_STEP,
  preparedStillGood,
  readStagedOutcome,
  stageClaimFile,
  stageEnd,
  stageStampFile,
  stageStepFromLine,
  type PreparedStage,
  type StageEnd
} from './updateStageCore'

interface Running {
  child: ChildProcess
  startedAt: number
  step: string
  output: string
  cancelled: boolean
}

let running: Running | null = null
let prepared: PreparedStage | null = null

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Building now: when it began and what it is doing, in plain words.
export function stagingNow(): { startedAt: number; step: string } | null {
  return running ? { startedAt: running.startedAt, step: running.step } : null
}

// The checked build the pause hands to the updater (null: build after closing, as before).
export const preparedNow = (): PreparedStage | null => prepared

// Just before closing: is the checked build still there, unchanged?
export function checkPrepared(): { ok: true } | { ok: false; error: string } {
  if (!prepared) return { ok: true }
  return preparedStillGood(prepared, readJson(stageStampFile(prepared.stage)) as { fingerprint?: unknown } | null)
}

// No longer waited for (cancelled, or a new build replaces it): the updater's next
// build then reuses it as its stage, or removes it (shellInstall.mjs tidyStaged).
export function releasePrepared(): void {
  if (!prepared) return
  try {
    fs.rmSync(stageClaimFile(prepared.stage), { force: true })
  } catch {
    // Its claim lapses after 6 hours anyway.
  }
  prepared = null
}

export function startStage(o: { onChange(): void; onReady(p: PreparedStage): void; onFailed(e: Extract<StageEnd, { kind: 'failed' }>): void; onBusy(): void }): void {
  if (running) return
  releasePrepared()
  const child = spawnShellStage()
  const run: Running = { child, startedAt: Date.now(), step: STAGE_FIRST_STEP, output: '', cancelled: false }
  running = run
  const take = (d: Buffer | string) => {
    const text = String(d)
    run.output = (run.output + text).slice(-20_000)
    for (const line of text.split(/\r?\n/)) {
      const step = stageStepFromLine(line)
      if (step && step !== run.step) {
        run.step = step
        o.onChange()
      }
    }
  }
  child.stdout?.on('data', take)
  child.stderr?.on('data', take)
  let settled = false
  const done = (code: number | null) => {
    if (settled) return
    settled = true
    if (running === run) running = null
    const end = stageEnd({ code, outcome: readStagedOutcome(readJson(stagedOutcomeFile()), child.pid), cancelled: run.cancelled, output: run.output })
    appendUpdateLog(`[update] Building first ended after ${((Date.now() - run.startedAt) / 1000).toFixed(1)} s: ${end.kind}${end.kind === 'failed' ? ` at "${end.step}": ${end.reason.split(/\r?\n/)[0]}` : end.kind === 'ready' ? ` (${end.prepared.kind} path, ${end.prepared.build ?? end.prepared.fingerprint})` : ''}`)
    if (end.kind === 'ready') {
      prepared = end.prepared
      o.onReady(end.prepared)
    } else if (end.kind === 'failed') o.onFailed(end)
    else if (end.kind === 'busy') o.onBusy()
    o.onChange()
  }
  child.once('error', (e) => {
    run.output += `\n${e.message}`
    done(null)
  })
  child.once('close', (code) => done(code))
  o.onChange()
}

// Cancel (the owner's Cancel, or Evani.App closing): stops the build this started, by its pid.
export function cancelStage(): boolean {
  const run = running
  if (!run) return false
  run.cancelled = true
  if (run.child.pid) {
    killTreeSync(run.child.pid, { timeoutMs: 15_000 }) // killTree.ts: time-limited, the whole tree or group
  }
  appendUpdateLog('[update] Building first was cancelled; nothing was closed or installed.')
  return true
}
