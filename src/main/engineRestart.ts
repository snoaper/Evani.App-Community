// The app's side of the engine's self-heal (rules: engineRestartCore.ts; the shell's side:
// rust-shell/shell/src/engine_restart.rs). pauseControl.ts calls both, as it loads:
//   takeEngineRestartAtLaunch  before it reads the resume plan
//   watchEngineBusy            keeps <userData>/update/engine-busy.json up to date

import { app, Notification } from 'electron'
import path from 'node:path'
import * as chat from './chat'
import { headless } from './health'
import { getState } from './store'
import { appendUpdateLog, resumePlanFile } from './update'
import { noteUnexpectedClose, recoveryFile } from './crashRestartCore'
import { ENGINE_RESTART_NOTICE, takeEngineRestart, writeBusy } from './engineRestartCore'

const updateDir = () => path.join(app.getPath('userData'), 'update')

let taken = false
export function takeEngineRestartAtLaunch(): void {
  if (taken) return
  taken = true
  let r: ReturnType<typeof takeEngineRestart> = null
  try {
    r = takeEngineRestart(updateDir(), { planFile: resumePlanFile() })
  } catch (e) {
    console.log(`[engine] couldn't read the engine restart note: ${(e as Error).message}`)
  }
  if (!r) return
  appendUpdateLog(r.log)
  console.log(r.log)
  // Work first: no "Update now" at this launch (crashRestartCore.ts; startupGateCore.ts reads it).
  noteUnexpectedClose(recoveryFile(updateDir()), `Evani.App's engine was closed by another program (exit code ${r.marker.code}) and restarted.`)
  if (!r.fresh || headless) return
  void app.whenReady().then(() => {
    try {
      if (Notification.isSupported()) new Notification({ title: 'Evani.App', body: ENGINE_RESTART_NOTICE }).show()
    } catch {
      // The update log has it.
    }
  })
}

let last: string | null = null
function writeNow(): void {
  const projects = chat
    .chatSummaries()
    .filter((c) => c.busy)
    .map((c) => {
      const sessionId = getState().projects.find((p) => p.id === c.projectId)?.sessionId
      return { projectId: c.projectId, ...(sessionId ? { sessionId } : {}) }
    })
  last = writeBusy(updateDir(), { pid: process.pid, projects }, last)
}

let watching = false
export function watchEngineBusy(): void {
  if (watching) return
  watching = true
  chat.onBusyChange(() => writeNow())
  chat.onChatEnded(() => writeNow())
}
