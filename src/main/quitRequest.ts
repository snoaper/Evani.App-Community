// The quit-request file: how an updater closes Evani.App when its window only
// hides to the tray.
//
//   <userData>/update/quit-request   (%APPDATA%\Evani.App\update\quit-request)
//
// scripts/updater.mjs (when Evani.App is still open 20s after it started) and
// scripts/bootstrap-update.mjs write {"by": "...", "pid": <Evani.App pid>,
// "time": "<ISO>"} there. Evani.App checks for it every second; when it's
// addressed to this process (or to nobody) it deletes it and quits properly
// (requestQuitForUpdate: before-quit runs, chats stop, state is saved). One for
// another, still-running pid is left alone; one left over from an earlier
// start is deleted. The rules are in launcherCore.ts (quitRequestAction).
// taskkill /PID <pid> without /F (WM_CLOSE) also quits: see tray.ts.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { quitRequestAction, type QuitRequestAction } from './launcherCore'
import { shellPid } from './shellSelfBuild'

const CHECK_EVERY_MS = 1000
// If something holds the quit up, don't leave the updater waiting.
const EXIT_AFTER_MS = 15_000

const startedAt = Date.now()
let watching: NodeJS.Timeout | null = null
let quitting = false
let beforeQuit: (() => void) | null = null

export const quitRequestFile = () => path.join(app.getPath('userData'), 'update', 'quit-request')

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// Quit Evani.App for an update: really quit (not hide to the tray), then exit if
// something holds the quit up. For anything in the main process too.
export function requestQuitForUpdate(by = 'update'): void {
  if (quitting) return
  quitting = true
  console.log(`[quit-request] quitting (asked by ${by})`)
  beforeQuit?.()
  app.quit()
  setTimeout(() => app.exit(0), EXIT_AFTER_MS).unref()
}

// In the Rust app an updater knows Evani.App by the shell's pid (its --pid),
// and this code runs in the shell's Node sidecar: either pid means this one.
const ownPids = (): number[] => [...new Set([process.pid, shellPid()])]

// Look at the quit-request file once: delete it if it's for this process (then
// call onQuit) or left over. Exported for tests (tests/launcher.test.mjs).
export function checkQuitRequest(file: string, onQuit: (by: string) => void, ownPid: number | readonly number[] = ownPids(), since = startedAt): QuitRequestAction {
  let text: string | null = null
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(file).mtimeMs
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { action: 'none' } // not there
  }
  const decision = quitRequestAction({ text, mtimeMs, ownPid, startedAt: since, isAlive })
  if (decision.action === 'none' || decision.action === 'ignore') return decision
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // Checked again next time.
  }
  if (decision.action === 'quit') onQuit(decision.by)
  return decision
}

// The same look with its file calls off the main thread (21 Nov 2026, scripts/load-stall-check.mjs: the once-a-second
// stat held the main thread 2.2 s while the drive was busy). The rules are the same (quitRequestAction).
export async function checkQuitRequestAsync(file: string, onQuit: (by: string) => void, ownPid: number | readonly number[] = ownPids(), since = startedAt): Promise<QuitRequestAction> {
  let text: string
  let mtimeMs: number
  try {
    mtimeMs = (await fs.promises.stat(file)).mtimeMs
    text = await fs.promises.readFile(file, 'utf8')
  } catch {
    return { action: 'none' } // not there
  }
  const decision = quitRequestAction({ text, mtimeMs, ownPid, startedAt: since, isAlive })
  if (decision.action === 'none' || decision.action === 'ignore') return decision
  await fs.promises.rm(file, { force: true }).catch(() => { /* checked again next time */ })
  if (decision.action === 'quit') onQuit(decision.by)
  return decision
}

// One look at a time: a look the drive holds is never stacked behind with more.
let looking = false
const check = (): void => {
  if (looking) return
  looking = true
  void checkQuitRequestAsync(quitRequestFile(), requestQuitForUpdate).catch(() => ({ action: 'none' })).finally(() => { looking = false })
}

// Start watching. `onQuit` runs first (tray.ts marks Evani.App as quitting, so
// the window closes instead of hiding).
export function watchQuitRequests(onQuit: () => void): void {
  beforeQuit = onQuit
  if (watching) return
  check()
  watching = setInterval(check, CHECK_EVERY_MS)
  watching.unref()
}

export function stopWatchingQuitRequests(): void {
  if (watching) clearInterval(watching)
  watching = null
}
