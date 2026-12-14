// Evani.commons: the safe point before Evani.App closes, wired into the app (the rules: commons/engine.ts savePoint;
// Bible REPO-16, its one brief wait for a save into a project's repository).
//
// The 28 Nov 2026 fault: the owner chose Restart now while the Evani.commons tab was folding a round into Evani.Dev. The
// engine's `cargo xtask commons fold` (and the git it runs) was a plain child of Evani.App's own process, so inside the
// app's job object (rust-shell procown, KILL_ON_JOB_CLOSE); when Evani.App closed for the swap the job ended it in the
// middle of `git worktree add`, leaving a locked, missing worktree that blocked every later fold.
//
// - Restart & update and Pause all and quit: the pause (pause.ts) holds new saves while it closes things and, just before
//   the updater starts or Evani.App quits, waits for the save in flight (`finishCommonsSaves`), at most SAVE_SETTLE_MS,
//   its window saying "Finishing a save in Evani.commons…".
// - Any other quit (the tray's Quit, the window's close when it really quits, Windows signing out, the updater's quit
//   request, a stop signal): `app.quit` itself waits for the save in flight first, the same bound, before any quit
//   handler runs.
// - The record of saves in flight (`<userData>/commons-ledger/saves-in-flight.json`): one left at the next start was cut
//   off, and its project's Evani.commons flow says so plainly (commons/index.ts).
// Helpers, rounds, reviews and builds are never waited for: only a save already writing into a repository.

import { app } from 'electron'
import path from 'node:path'
import { SAVE_SETTLE_MS, savePoint, type SaveRecord } from './commons/engine'

const names = (rs: readonly SaveRecord[]): string => rs.map((r) => `${r.what}${r.block ? ` of ${r.block}` : ''} in ${path.basename(r.cwd) || 'a project'}`).join(', ')
let pauseHolds = false
let quitHolds = false
// The bound already ran out once on this close: the quit that follows doesn't wait for the same save again.
let waitedOut = false
const apply = (): void => savePoint.hold(pauseHolds || quitHolds)

// The pause's hold (pause.ts PauseDeps.saves.hold).
export function holdCommonsSaves(on: boolean): void {
  pauseHolds = on
  apply()
}

// The pause's wait, just before Evani.App closes (pause.ts PauseDeps.saves.finish).
export async function finishCommonsSaves(say: (words: string) => void, log: (line: string) => void): Promise<void> {
  const busy = savePoint.inFlight()
  if (busy.length === 0) return savePoint.hold(true)
  log(`[commons] Waiting up to ${SAVE_SETTLE_MS / 60_000} min for a save into a project to finish before closing: ${names(busy)}`)
  const r = await savePoint.settle({ say })
  waitedOut = r.cutOff.length > 0
  log(r.cutOff.length === 0 ? `[commons] The save finished in ${(r.waitedMs / 1000).toFixed(1)} s; closing now` : `[commons] Still running after ${(r.waitedMs / 1000).toFixed(0)} s, so it ends with Evani.App and is reported at the next start: ${names(r.cutOff)}`)
}

let started = false
// At start: the record of saves in flight (what it holds from the last run is told as cut off), and every quit waits,
// bounded, for a save in flight before its handlers run.
export function startCommonsSavePoint(log: (line: string) => void): void {
  if (started) return
  started = true
  savePoint.journal(path.join(app.getPath('userData'), 'commons-ledger', 'saves-in-flight.json'))
  const quit = app.quit.bind(app)
  let waiting = false
  app.quit = (): void => {
    if (waiting) return
    // A quit that was called off (something kept the app open) lets saves start again a little later.
    const release = (): void => {
      setTimeout(() => {
        quitHolds = false
        apply()
      }, 30_000).unref()
    }
    quitHolds = true
    apply()
    const busy = savePoint.inFlight()
    if (busy.length === 0 || waitedOut) {
      quit()
      return release()
    }
    waiting = true
    log(`[commons] Evani.App is closing: waiting up to ${SAVE_SETTLE_MS / 60_000} min for a save into a project to finish first: ${names(busy)}`)
    void savePoint
      .settle()
      .then((r) => log(r.cutOff.length === 0 ? `[commons] The save finished in ${(r.waitedMs / 1000).toFixed(1)} s; closing now` : `[commons] Still running after ${(r.waitedMs / 1000).toFixed(0)} s, so it ends with Evani.App and is reported at the next start: ${names(r.cutOff)}`))
      .catch(() => {})
      .finally(() => {
        waiting = false
        quit()
        release()
      })
  }
}
