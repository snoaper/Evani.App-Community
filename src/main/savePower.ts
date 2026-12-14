// Whether Save power is on now (src/shared/savePower.ts), and every window told when that changes: the setting itself
// (index.ts settings:set calls syncSavePower) or Evani.Live's option while a stream is on air (liveStream.ts calls its
// deck listeners on every change of the stream, onLiveDeckChange).

import { BrowserWindow } from 'electron'
import { getState } from './store'
import { liveStreamOnAir, onLiveDeckChange } from './liveStream'
import { savePowerActive } from '../shared/savePower'

let last: boolean | null = null

export function savePowerNow(): boolean {
  return savePowerActive(getState().settings, liveStreamOnAir())
}

export function syncSavePower(): void {
  const on = savePowerNow()
  if (on === last) return
  last = on
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('power:save', on)
    } catch {
      // A window closing: the next one asks for it when it opens (power:get).
    }
  }
}

export function registerSavePower(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('power:get', () => savePowerNow())
  // Windows ask when they open (power:get); a repeat of the same state is never sent.
  onLiveDeckChange(syncSavePower)
}
