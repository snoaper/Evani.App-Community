// A pause is a state of the thread (the fault F-61; the rules and the deciders are in threadRepairCore.ts, "A pause is
// a state of the thread"). This file is their wiring: every start path asks here first, and the thread sweep holds a
// worker that was started on a paused thread anyway.
//
//   threadStartHold   asked by the worker desk's one start (workerAccount.ts carryRefusal: the orchestrator's, a tab's
//                     and a handed-over step's start all pass it) before anything else
//   threadWakeHold    asked by a tab's wake of its helper (customTabs.ts wakeAgent)
//   holdLateStarters  the sweep (threadRepair.ts): a worker found running on a thread that was paused before it
//                     started is paused with the thread's own pause, so the tool gate refuses it from its next step
//
// It reads only the Threads runs and the one-job pauses (no model, no file but theirs), so a start can ask cheaply.

import { PAUSED_RETRY_AFTER_MS } from '../shared/tabAbilities'
import { getActivity } from './activity'
import { jobPauses, pauseJob, pauseJobByOrchestrator } from './jobPause'
import { decideStartOnThread, decideWakeOnThread, lateStarters, type PauseFacts, type PausedBy, type StartOnThread } from './threadRepairCore'

// How long a tab waits before it asks again for a start or a wake on a paused thread (its busy answer's retryAfterMs).
export const PAUSED_THREAD_RETRY_MS = PAUSED_RETRY_AFTER_MS

type Held = Extract<StartOnThread, { ok: false }>
const log = (line: string) => console.log(`[thread-pause] ${line}`)

function pauseFacts(projectId: string): PauseFacts {
  const pausedBy = new Map<string, PausedBy>()
  for (const v of jobPauses()) {
    if (v.projectId !== projectId) continue
    // As the thread tools read it (threadRepair.ts repairFacts): a move to the other PC is the owner's own click.
    pausedBy.set(v.agentId, { by: v.by === 'orchestrator' ? 'orchestrator' : 'owner', at: v.pausedAt, phase: v.phase, ...(v.reason ? { reason: v.reason } : {}) })
  }
  return { runs: pausedBy.size ? getActivity(projectId).runs : [], pausedBy }
}

/** A start that carries a thread on: the pause that holds it, or null. `o`: what the start names (carriedOn.ts carryTargets). */
export function threadStartHold(projectId: string, o: { prompt?: string | null; task?: string | null; continues?: string | null; previousId?: string | null }): Held | null {
  const d = decideStartOnThread(pauseFacts(projectId), o)
  return d.ok ? null : d
}

/** A wake of a helper: the pause of its thread that holds it, or null. */
export function threadWakeHold(projectId: string, agentId: string): Held | null {
  const d = decideWakeOnThread(pauseFacts(projectId), agentId)
  return d.ok ? null : d
}

// One pause under way per worker: a sweep that comes again before the pause is on record starts no second one.
const holding = new Set<string>()

/** Pauses every worker found running on a thread that was paused before it started, with that thread's own pause: the
 *  orchestrator's as the orchestrator's (with its reason), the owner's as the owner's. Never throws. */
export function holdLateStarters(projectId: string): void {
  let late: ReturnType<typeof lateStarters>
  try {
    late = lateStarters(pauseFacts(projectId))
  } catch (e) {
    log(`the paused threads couldn't be read (${e instanceof Error ? e.message : String(e)})`)
    return
  }
  for (const s of late) {
    if (holding.has(s.id)) continue
    holding.add(s.id)
    const why = `Its thread is paused${s.reason ? `: ${s.reason}` : ''}`.slice(0, 200)
    log(`${s.id}: started on the paused thread of ${s.thread}; held with that thread's pause (${s.by})`)
    const pausing = s.by === 'orchestrator' ? pauseJobByOrchestrator(projectId, s.id, why) : pauseJob(projectId, s.id)
    void pausing
      .catch((e) => log(`${s.id}: couldn't be held (${e instanceof Error ? e.message : String(e)})`))
      .finally(() => holding.delete(s.id))
  }
}
