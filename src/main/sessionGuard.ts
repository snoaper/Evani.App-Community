// Before a chat starts: is the other Evani.App (the Beta next to the main app,
// or the main app next to the Beta) running it? The rules are in
// sessionGuardCore.ts; this gathers the facts.
//
// The Beta always checks, and doesn't start the chat when it can't tell. The
// main app checks only when a Beta is installed next to it, and starts as usual
// when it can't tell (it's the app you work in).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { isSideBySide } from './sideBySide'
import { ownerDataDir } from './procOwner'
import { CHECK_FAILED, OPEN_IN_BETA, OPEN_IN_MAIN, otherAppFolders, parseLive, scanProcesses, sessionInUse } from './sessionGuardCore'

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const liveFile = (dataDir: string) => path.join(dataDir, 'process-owner', 'recent-sessions.json')

// Whether there is another Evani.App on this account to check against.
export function anotherAppNextToThis(): boolean {
  return isSideBySide() || otherAppFolders(app.getPath('userData'), false).length > 0
}

// What to tell you when the chat can't start here, or null to go ahead.
export async function chatOpenElsewhere(projectId: string, sessionId: string | undefined): Promise<string | null> {
  const side = isSideBySide()
  const userData = app.getPath('userData')
  const others = otherAppFolders(userData, side)
  if (!side && !others.length) return null
  const otherLive = others.flatMap((dir) => parseLive(readText(liveFile(dir))))
  const ownFile = ownerDataDir() ? path.join(ownerDataDir(), 'recent-sessions.json') : liveFile(userData)
  const ownPids = new Set(parseLive(readText(ownFile)).map((e) => e.pid))
  try {
    const procs = await scanProcesses(sessionId, otherLive.map((e) => e.pid))
    // Everything under this app's own process is its own (a chat just stopped, e.g. to switch accounts, may still be closing).
    const hit = sessionInUse({ projectId, sessionId, otherLive, procs, ownPids, selfPid: process.pid })
    if (hit) console.log(`[session guard] ${projectId}: open in the other Evani.App (${hit}), not starting it here`)
    return hit ? (side ? OPEN_IN_MAIN : OPEN_IN_BETA) : null
  } catch (e) {
    console.error(`[session guard] couldn't check the running processes: ${(e as Error).message}`)
    return side ? CHECK_FAILED : null
  }
}
