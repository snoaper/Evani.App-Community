// After another program closed Evani.App's engine (its Node main process) and the Rust shell
// started Evani.App again by itself (rust-shell/shell/src/engine_restart.rs), this launch picks
// the work back up the way it does after "Pause all and quit", with no "Update now" offer and
// one plain notice. On 2026-10-15 a helper's blanket "taskkill /IM node.exe" did exactly that.
//
//   <userData>/update/engine-busy.json      {"pid", "projects": [{projectId, sessionId}]}: the
//                                           orchestrators mid-turn now (written by the live engine)
//   <userData>/update/engine-restart.json   {"at", "pid", "code"}: written by the shell just before
//                                           it restarted the app (pid: the engine that was closed)
//
// The marker is taken once, early in the launch (before the resume plan is read): a resume plan
// for the orchestrators that were mid-turn (source 'shutdown', so the next normal start carries
// it out and no update outcome is judged), unless a plan is already waiting. Workers that were
// running are picked up by workerResume.ts's start-up pass, with their context.
//
// Electron-free, with the folder passed in (tests/engineRestart.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import type { ResumePlan } from '../shared/types'

export const ENGINE_MARKER = 'engine-restart.json'
export const ENGINE_BUSY = 'engine-busy.json'
// A marker older than this (the relaunch didn't happen; the user opened the app later) still
// resumes the work, but the notice doesn't say "restarted".
export const FRESH_MS = 5 * 60_000

export const ENGINE_RESTART_NOTICE = "Evani.App's engine was closed by another program and restarted; your work carried on."

// What each orchestrator that was mid-turn is told (the resume plan's `message`).
export const ENGINE_RESUME_MESSAGE =
  "[Resumed after the engine restart] Another program on this PC closed Evani.App's engine part-way through your turn, and Evani.App restarted by itself. " +
  'Your previous turn was cut off: check whether your last step took effect, then continue where you left off. ' +
  "Workers that were running are picked back up by Evani.App with their context; don't start them again yourself. " +
  'Stop only processes you started, by PID; never by program name.'

export interface EngineMarker {
  at: number
  pid: number
  code: number
}

export interface BusyFile {
  pid: number
  projects: { projectId: string; sessionId?: string }[]
}

export const markerFile = (updateDir: string): string => path.join(updateDir, ENGINE_MARKER)
export const busyFile = (updateDir: string): string => path.join(updateDir, ENGINE_BUSY)

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value))
  fs.renameSync(temp, file)
}

export function readMarker(updateDir: string): EngineMarker | null {
  const v = readJson(markerFile(updateDir)) as Partial<EngineMarker> | null
  return v && typeof v.at === 'number' && typeof v.pid === 'number' ? { at: v.at, pid: v.pid, code: typeof v.code === 'number' ? v.code : 1 } : null
}

export function readBusy(updateDir: string): BusyFile | null {
  const v = readJson(busyFile(updateDir)) as Partial<BusyFile> | null
  if (!v || typeof v.pid !== 'number' || !Array.isArray(v.projects)) return null
  const projects = v.projects.filter((p) => p && typeof p.projectId === 'string').map((p) => ({ projectId: p.projectId, ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}) }))
  return { pid: v.pid, projects }
}

// The live engine: which orchestrators are mid-turn now. Written only when it changes (the caller
// passes the last text written).
export function writeBusy(updateDir: string, busy: BusyFile, last: string | null): string {
  const text = JSON.stringify(busy)
  if (text === last) return text
  try {
    writeJson(busyFile(updateDir), busy)
  } catch {
    // Only the resume after a forced close depends on it.
    return last ?? ''
  }
  return text
}

// The resume plan for the orchestrators that were mid-turn when the engine was closed (null:
// none were, or the busy list is from another run).
export function planForRestart(marker: EngineMarker, busy: BusyFile | null): ResumePlan | null {
  if (!busy || busy.pid !== marker.pid || !busy.projects.length) return null
  return {
    version: 2,
    createdAt: marker.at,
    mode: 'now',
    resumeWork: true,
    source: 'shutdown',
    projects: busy.projects.map((p) => ({
      projectId: p.projectId,
      ...(p.sessionId ? { sessionId: p.sessionId } : {}),
      orchestratorWasBusy: true,
      interrupted: [],
      stopped: 'forced' as const,
      message: ENGINE_RESUME_MESSAGE
    }))
  }
}

export interface TakenRestart {
  marker: EngineMarker
  plan: ResumePlan | null // written to the plan file
  fresh: boolean // the restart just happened: say so
  log: string // a line for the update log
}

// Once per launch, before the resume plan is read: the marker's work, then the marker goes.
export function takeEngineRestart(updateDir: string, o: { planFile: string; now?: number }): TakenRestart | null {
  const marker = readMarker(updateDir)
  if (!marker) return null
  const now = o.now ?? Date.now()
  const busy = readBusy(updateDir)
  const waiting = fs.existsSync(o.planFile)
  let plan = waiting ? null : planForRestart(marker, busy)
  if (plan) {
    try {
      writeJson(o.planFile, plan)
    } catch {
      plan = null
    }
  }
  for (const f of [markerFile(updateDir), busyFile(updateDir)]) {
    try {
      fs.rmSync(f, { force: true })
    } catch {
      // A leftover marker is taken again next launch; its busy list then no longer matches.
    }
  }
  const fresh = now - marker.at >= 0 && now - marker.at < FRESH_MS
  const resumed = plan ? `${plan.projects.length} orchestrator(s) mid-turn resume` : waiting ? 'a resume plan was already waiting' : 'no orchestrator was mid-turn'
  return {
    marker,
    plan,
    fresh,
    log: `[engine] Evani.App's engine (pid ${marker.pid}) was closed by another program (exit code ${marker.code}) and the shell restarted the app: ${resumed}; no "Update now" at this launch.`
  }
}
