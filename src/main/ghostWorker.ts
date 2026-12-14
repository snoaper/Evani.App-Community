// Helper entries that never started, wired to the app (the rules and the 5 Whys: ghostWorkerCore.ts). Looks at a project's
// open entries and ends the ones with no process anywhere and no saved conversation. Called by the thread tidy (at start-up
// and on its close-off events), by the stall check (before it asks again about a run that never ran) and by the thread
// tools (before they decide a thread is "still working"), so every view agrees. No model calls, no process is touched.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { AgentRun } from '../shared/types'
import { endNeverStarted, getActivity } from './activity'
import * as chat from './chat'
import { findProject, getState } from './store'
import { toolGate } from './toolGate'
import { isVibeDeckPaused } from './pausedWorkers'
import { jobPauses } from './jobPause'
import { pendingAsks } from './askUserControl'
import { runTranscriptFile } from './transcript'
import { hasOwnSession, helperPreparing, keptOnHost, ownSessionWorkers } from './ownSessionWorkers'
import { helperHostWanted, hostDir } from './helperHostKept'
import { keptRunsOf, readSavedSessions } from './helperHostClientCore'
import { ghostCheckAt, sweepGhosts, type GhostFacts } from './ghostWorkerCore'

const log = (line: string) => console.log(`[ghost worker] ${line}`)

// What the sweep did, in the app's logs (logs/ghost-worker.jsonl: ids and reasons, no words of the work), so a ghost
// that stays says which check kept it (2026-11-03: the first fix's miss could not be read anywhere). An old entry kept
// open is written once per reason per app start.
const keptSaid = new Map<string, string>()
function note(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    void fs.promises.mkdir(dir, { recursive: true }).then(() => fs.promises.appendFile(path.join(dir, 'ghost-worker.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...line }) + '\n')).catch(() => {})
  } catch {
    // No log: the sweep still works.
  }
}

// Runs whose engine runs on a helper host right now (any host: this build's or an older one still holding its helpers),
// read from the hosts' saved session records.
function hostedRuns(): Set<string> {
  try {
    if (!helperHostWanted()) return new Set()
    return new Set(keptRunsOf(readSavedSessions(hostDir())).map((k) => k.runId))
  } catch {
    // Unreadable: the caller treats it as "maybe running".
    throw Error('the helper host records could not be read')
  }
}

export function ghostFacts(projectId: string, run: AgentRun, now: number, hosted: () => Set<string> = hostedRuns): GhostFacts {
  const project = findProject(projectId)
  const own = ownSessionWorkers(projectId)
  const held = toolGate.isClosedFor(projectId) || toolGate.jobPaused(run.id) || isVibeDeckPaused(run.id) || jobPauses().some((v) => v.projectId === projectId && v.agentId === run.id)
  return {
    now,
    engineAlive: own.includes(run.id) || hasOwnSession(run.id) || keptOnHost(run.id) || hosted().has(run.id),
    liveTask: chat.liveAgentTasks(projectId).includes(run.id),
    starting: helperPreparing(projectId, run.id),
    held,
    asking: pendingAsks(projectId).some((q) => q.agentId === run.id && !q.fyi),
    conversationFound: !!run.codexThreadId || !!runTranscriptFile(project, run)
  }
}

/**
 * Ends this project's helper entries that never started (all of them, or only `only`). Returns the ids ended.
 * `hosted` is the test seam for the helper hosts' records.
 */
export function endNeverStartedRuns(projectId: string, only?: readonly string[], hosted?: () => Set<string>): string[] {
  if (!getState().projects.some((p) => p.id === projectId)) return []
  const now = Date.now()
  const ended = sweepGhosts(getActivity(projectId).runs, {
    now,
    ...(only ? { only } : {}),
    factsOf: (run) => ghostFacts(projectId, run, now, hosted),
    end: (id, why) => endNeverStarted(projectId, id, why),
    kept: (id, why) => {
      const k = `${projectId}:${id}`
      if (keptSaid.get(k) === why) return
      keptSaid.set(k, why)
      note({ projectId, runId: id, event: 'kept-open', why })
    }
  })
  for (const e of ended) {
    log(`${projectId}/${e.id}: never started; ended (${e.why})`)
    note({ projectId, runId: e.id, event: 'ended', why: e.why })
  }
  return ended.map((e) => e.id)
}

/** When to look again for entries too young to judge now (epoch ms), or undefined. */
export const nextGhostCheckAt = (projectId: string): number | undefined => ghostCheckAt(getActivity(projectId).runs, Date.now())
