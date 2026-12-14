// The Evani Library in the running app: one instance for the whole PC, shared by every project (the Electron-free part:
// evaniLibraryCore.ts; states and words: shared/evaniLibrary.ts; design: .evani/tmp/evani-library/design.md 2.6).
// Its cache is Evani.App's own data folder (<userData>/evani-library). It checks a minute after start, every 30 minutes
// while the app runs, and whenever the library is opened or Refresh is pressed; plain web requests, never a model.
// Part 4 (the button and the strip) reads evaniLibrary().view(), calls check({ foreground: true }) on Open and Refresh,
// and serves files through fileFor().

import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import { createLibrary, type EvaniLibrary } from './evaniLibraryCore'
import { evaniServerOrigin } from './evaniPlatform'
import { computerQueueView } from './computerQueue'
import { headless } from './health'
import { LIBRARY_CHANNELS, LIBRARY_HOME, libraryCheckTimes, librarySourceOf, type LibraryView } from '../shared/evaniLibrary'
import { libraryKeysFor } from '../shared/evaniLibraryKeys'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

let lib: EvaniLibrary | null = null
let timers: NodeJS.Timeout[] = []

function send(view: LibraryView): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(LIBRARY_CHANNELS.update, view)
  }
}

// The PC is busy when the computer queue has work waiting or says the CPU or memory is over its budget.
function pcBusy(): boolean {
  try {
    const v = computerQueueView()
    return v.waiting.length > 0 || !!v.busyCpu || !!v.busyMemory
  } catch {
    return false
  }
}

export function evaniLibrary(): EvaniLibrary {
  if (lib) return lib
  lib = createLibrary({
    dir: path.join(app.getPath('userData'), LIBRARY_HOME),
    source: () => librarySourceOf(evaniServerOrigin()),
    keys: (src) => libraryKeysFor(src.local, process.env),
    appVersion: app.getVersion(),
    fetch: (u, i) => globalThis.fetch(u, i),
    now: () => Date.now(),
    busy: pcBusy,
    onChange: send,
    log: (line) => console.log(line)
  })
  return lib
}

// Hidden test instances don't reach the website unless EVANI_LIBRARY_SYNC=1 (the round-trip check points one at the
// local server).
const syncs = (): boolean => !headless || process.env.EVANI_LIBRARY_SYNC === '1'

// The library for "Open material library" (evaniDev.ts): the shared one, or null in a hidden test instance that
// mustn't reach the website (it then opens a developer build only, as before part 4).
export function librarySynced(): EvaniLibrary | null {
  return syncs() ? evaniLibrary() : null
}

// The background checks.
export function startEvaniLibrary(): void {
  if (timers.length || !syncs()) return
  const l = evaniLibrary()
  // A minute after start and every 30 minutes (a hidden test instance may check sooner: libraryCheckTimes).
  const at = libraryCheckTimes(process.env, headless)
  const t1 = setTimeout(() => void l.check({ reason: 'start' }), at.first)
  const t2 = setInterval(() => void l.check({ reason: 'every 30 minutes' }), at.every)
  t1.unref()
  t2.unref()
  timers = [t1, t2]
  void l.verify()
}

export function stopEvaniLibrary(): void {
  for (const t of timers) clearTimeout(t)
  timers = []
}

export function registerEvaniLibrary(handle: Handle): void {
  handle(LIBRARY_CHANNELS.get, () => evaniLibrary().view())
  // Refresh: check at once and download in the foreground; answers when it is done (the strip shows progress meanwhile).
  handle(LIBRARY_CHANNELS.refresh, () => evaniLibrary().check({ foreground: true, reason: 'Refresh' }))
}
