// After Evani.App closed unexpectedly (crashed, was ended, or the PC went down), the next launch
// is about getting the interrupted work going again, not about updating. So while this "reopened
// after an unexpected close" note is there, the start-up "Update now" notice (startupGateCore.ts)
// isn't offered; the Restart & update button in the sidebar still is.
//
// On 2026-10-15 the app was closed by a worker's blanket kill of node.exe; it was reopened, quit
// again within 2 seconds, reopened, and the "Update now" notice was clicked 4 seconds after it
// appeared: an update Chris had put off twice ran before any work resumed. The note lives in a
// file so a launch that ends before work gets going (that 2-second one) keeps it for the next;
// it goes once a launch has had its work running for RECOVERY_CLEAR_MS.
//
//   <userData>/update/reopened-after-crash.json   {"since": "<ISO>", "why": "<first line of the report>"}
//
// Electron-free, with the folder passed in (tests/crashRestart.test.mjs).

import fs from 'node:fs'
import path from 'node:path'

export const RECOVERY_FILE = 'reopened-after-crash.json'
// How long a launch runs with its work started before the note goes.
export const RECOVERY_CLEAR_MS = 60_000

export interface RecoveryNote {
  since: string
  why: string
}

export const recoveryFile = (updateDir: string): string => path.join(updateDir, RECOVERY_FILE)

// The last run ended badly (freezeWatchCore.previousRunReport gave a report): note it. An
// earlier note is kept (its `since` is when the trouble began).
export function noteUnexpectedClose(file: string, report: string | null, now = Date.now()): void {
  if (!report) return
  if (readRecovery(file)) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const why = report.split(/(?<=\.)\s/)[0].slice(0, 300)
    fs.writeFileSync(file, JSON.stringify({ since: new Date(now).toISOString(), why } satisfies RecoveryNote))
  } catch {
    // Without the note the launch behaves as before.
  }
}

export function readRecovery(file: string): RecoveryNote | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RecoveryNote>
    return typeof v?.since === 'string' ? { since: v.since, why: typeof v.why === 'string' ? v.why : '' } : null
  } catch {
    return null
  }
}

export function clearRecovery(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // Tried again on the next launch.
  }
}

// ---- Closing unexpectedly again and again ----
//
// 2026-11-06, @jdholst's Mac (8 GB): Evani.App closed unexpectedly at 04:44 and again 2 minutes
// after it reopened. Each unexpected close is noted (its run's last sign of life) in
// <userData>/logs/unexpected-closes.json, the last CLOSES_KEEP; two within BACK_TO_BACK_MS are
// "back to back", and freezeWatch.ts then starts carefully (systemMemory.ts startCarefully).

export const CLOSES_FILE = 'unexpected-closes.json'
export const CLOSES_KEEP = 6
export const BACK_TO_BACK_MS = 30 * 60_000

export function noteClose(list: unknown, at: number): number[] {
  const old = Array.isArray(list) ? list.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : []
  return [...old.filter((x) => x !== at), at].sort((a, b) => a - b).slice(-CLOSES_KEEP)
}

// The last two unexpected closes came within BACK_TO_BACK_MS of each other, and the last one recently.
export function backToBack(closes: readonly number[], now: number, windowMs = BACK_TO_BACK_MS): boolean {
  if (closes.length < 2) return false
  const last = closes[closes.length - 1]
  const before = closes[closes.length - 2]
  return last - before <= windowMs && now - last <= windowMs
}

export function recordClose(logsDir: string, at: number): number[] {
  const file = path.join(logsDir, CLOSES_FILE)
  let list: unknown = []
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    // first one
  }
  const next = noteClose(list, at)
  try {
    fs.mkdirSync(logsDir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(next))
  } catch {
    // only the careful start depends on it
  }
  return next
}

// The start-up check's line for the update log when it holds the offer back.
export function recoveryHoldLine(note: RecoveryNote): string {
  return `[startup] Evani.App reopened after closing unexpectedly (${note.why || 'no details'}; since ${note.since}): no "Update now" at this launch, so the interrupted work carries on first. Restart & update stays in the sidebar.`
}
