// The run-low helper's path for the computer-safety rule (runLowCore.ts has the work), and the
// progress-shot helper written next to it (the worker rule names it by that folder).
import { app } from 'electron'
import { ensureProgressShot, ensureRunLow } from './runLowCore'

let cached = ''
export function runLowPath(): string {
  if (!cached) {
    cached = ensureRunLow(app.getPath('userData'))
    ensureProgressShot(app.getPath('userData'))
  }
  return cached
}
