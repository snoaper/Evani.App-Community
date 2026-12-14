// Helpers still running on the helper host when Evani.App starts (docs/helpers-survive-restarts.md, "Before the take-back").
// A light module (no SDK, no project state) so the activity log can ask it the first time it loads a project, before
// anything reads that project's runs: a helper the host kept is working, not "interrupted" by the restart.
//
// Why (2026-11-03, the update at 00:31 UTC): 15 helpers were handed over and kept running on the host, but the restarted
// app read every saved run that was "running" as cut off by the close, and its resume checks then marked them failed
// ("no confirmed execution end") while their engines ran on. Taking them back took 6 minutes (one at a time, each
// replaying its whole history); restarting them by hand in that time gave each a second engine on the same conversation.
// Now each counts as working (ownSessionWorkers.ts keepOnHost) until helperHost.ts reattachHostedHelpers reaches it.

import { app } from 'electron'
import path from 'node:path'
import { keptRunsOf, readSavedSessions } from './helperHostClientCore'
import { keepOnHost, releaseKept } from './ownSessionWorkers'

const log = (line: string) => console.log(`[helper host] ${line}`)

export function helperHostWanted(): boolean {
  if (process.env.EVANI_HELPER_HOST === '0') return false
  if (process.env.EVANI_HELPER_HOST === '1') return true
  if (process.env.VIBEDECK_HEADLESS === '1' || process.argv.includes('--smoke-test')) return false
  // Only the real app (the Rust shell's sidecar, or Electron): never a test that loads this code under plain Node.
  return process.env.EVANI_SHELL === '1' || !!process.versions.electron
}

export const hostDir = (): string => process.env.EVANI_HELPER_HOST_DIR || path.join(app.getPath('userData'), 'helper-host')

// Read once per start: each run whose engine still runs on a live host counts as working. Returns their run ids.
let noted: string[] | null = null
export function noteKeptHelpers(): string[] {
  if (noted) return noted
  noted = []
  if (!helperHostWanted()) return noted
  try {
    noted = keptRunsOf(readSavedSessions(hostDir())).map((k) => (keepOnHost(k.runId, k.projectId), k.runId))
  } catch (e) {
    log(`couldn't read the helpers kept on the host: ${(e as Error).message}`)
  }
  if (noted.length) log(`${noted.length} helper${noted.length === 1 ? '' : 's'} still running on the helper host; they count as working until taken back`)
  return noted
}

// Once the take-back is over: whatever it didn't reach (its record went, it couldn't be attached) takes the usual paths.
export function releaseAllKept(): void {
  for (const id of noted ?? []) releaseKept(id)
}

// Tests: read the host's records again.
export function resetKeptForTests(): void {
  releaseAllKept()
  noted = null
}
