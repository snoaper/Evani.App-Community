// The live helper hosts, as roots for "which programs are Evani.App's" (procFamilyCore.ts). A host outlives the app,
// so after a restart it is not under the app's program any more; its file in <data>/helper-host/hosts is how it is found.
// Read at most every 10 seconds (the usage sampler asks every 2).

import { enginePidsByRun, readHostFiles, readSavedSessions } from './helperHostClientCore'
import { hostDir } from './helperHostKept'
import type { HostRecord } from './procFamilyCore'

const EVERY_MS = 10_000
let at = 0
let cache: HostRecord[] = []

export function liveHostRecords(now = Date.now()): HostRecord[] {
  if (now - at < EVERY_MS) return cache
  at = now
  try {
    cache = readHostFiles(hostDir()).map((h) => ({ pid: h.pid, startedAt: h.startedAt }))
  } catch {
    cache = []
  }
  return cache
}

// A helper's engine program on a helper host (its session record: <data>/helper-host/sessions/<id>/session.json), by its
// run id, for the computer queue's look by ancestry (bgTreeCore.ts shellTreeUnder): every PowerShell or cmd shell that
// engine starts is that helper's. undefined: it isn't on a host (or not running). Read at most every 10 seconds.
let sessionsAt = 0
let engines = new Map<string, number>()
export function hostedEnginePid(runId: string, now = Date.now()): number | undefined {
  if (now - sessionsAt >= EVERY_MS) {
    sessionsAt = now
    try {
      engines = enginePidsByRun(readSavedSessions(hostDir()))
    } catch {
      engines = new Map()
    }
  }
  return engines.get(runId)
}

