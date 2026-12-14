// The run-low helper (scripts/run-low.mjs) put where every project's workers can reach it:
// <data folder>/tools/run-low.mjs. Evani.App writes it from the copy in
// src/shared/runLowSource.ts (rewritten only when it differs), and the computer-safety rule
// (src/shared/resourceBudget.ts) tells workers to run commands through it. No Electron here,
// so tests/runLow.test.mjs runs it in Node.

import fs from 'node:fs'
import path from 'node:path'
import { RUN_LOW_SOURCE } from '../shared/runLowSource'
import { PROGRESS_SHOT_SOURCE } from '../shared/progressShotSource'
import { PROGRESS_HELPER_NAME } from '../shared/progressShots'

// Makes sure <dir>/tools/run-low.mjs holds the current helper; returns its path with forward
// slashes (the same text works in Bash and PowerShell), or '' when it can't be written.
export function ensureRunLow(dir: string): string {
  try {
    const file = path.join(dir, 'tools', 'run-low.mjs')
    let current = ''
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // Not there yet.
    }
    if (current !== RUN_LOW_SOURCE) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, RUN_LOW_SOURCE)
    }
    return file.replace(/\\/g, '/')
  } catch {
    return ''
  }
}

// The same for the progress-shot helper (src/shared/progressShotSource.ts) next to it:
// <dir>/tools/progress-shot.mjs, rewritten only when it differs; '' when it can't be written.
export function ensureProgressShot(dir: string): string {
  try {
    const file = path.join(dir, 'tools', PROGRESS_HELPER_NAME)
    let current = ''
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // Not there yet.
    }
    if (current !== PROGRESS_SHOT_SOURCE) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, PROGRESS_SHOT_SOURCE)
    }
    return file.replace(/\\/g, '/')
  } catch {
    return ''
  }
}
