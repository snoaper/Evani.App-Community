// The main window's page keeps full speed while minimised or covered, only while a long job holds
// it (a Motion export, motion.ts): the counting is keepRunningCore.ts, this is the window side.

import type { BrowserWindow } from 'electron'
import { createKeepRunning } from './keepRunningCore'

let win: BrowserWindow | null = null
// Whether the window throttles a hidden page to begin with (a headless test window never does).
let throttles: boolean | null = null

export function setKeepRunningWindow(w: BrowserWindow): void {
  win = w
  throttles = null
}

const keep = createKeepRunning(
  (on) => {
    if (!win || win.isDestroyed()) throw new Error('the window is closed')
    const wc = win.webContents
    if (throttles === null) throttles = typeof wc.getBackgroundThrottling === 'function' ? wc.getBackgroundThrottling() : true
    if (!throttles) return
    wc.setBackgroundThrottling(!on)
  },
  (line) => console.log(`[window] ${line}`)
)

// Opens a hold; call what it returns when the job ends (done, failed or stopped).
export const holdKeepRunning = (reason: string): (() => void) => keep.hold(reason)
