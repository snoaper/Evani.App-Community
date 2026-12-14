// A worker that ends its turn while its own background work still runs hasn't ended.
//
// Claude Code ends such a worker's turn (SubagentStop, and a task notification that says it "is
// waiting on its own background work") and wakes it again when that work ends, without a new
// SubagentStart: the woken worker just takes its next step. Each of those stops used to be taken as
// its end: its plan was unfinished, so it was failed "incomplete", its recovery ran (and could be
// held as "blocked" or given up as Needs help), and the steps it took once woken were ignored, so
// the label never cleared. This tracks the background work each worker started itself and says, at
// each stop, whether it only paused for it.
//
//   started(agent, task, at)    a background command the worker started (its step's result)
//   ended(task, now)            Claude Code says that task finished: the workers paused on it
//   stop(agent, hook, now)      its turn ended: its own work still in flight (it paused), or null
//   paused(agent)               it paused and hasn't woken since
//   due(agent, now)             the pause ran out: the longest a command may run (WAIT_CAP_MS), or
//                               everything it waited on ended and nothing woke it (WAKE_GRACE_MS)
//   nextCheck(agent, now)       when to look at due() again
//   woke(agent)                 it took a step again: working; its next stop decides afresh
//
// The stop hook's background_tasks list is the whole session's in-flight work (other workers'
// too, with no owner), so only the worker's own tasks count: those it started, still in that list.
// Pure (no Electron): tests/handoverStaysWorking.test.mjs drives it.

import { WAIT_CAP_MS, WAKE_GRACE_MS } from './workerWaitCore'
import { looksLikeFinalReport } from './workerEndCore'
import { unfinishedPlan } from '../shared/workerEnd'
import type { AgentRun } from '../shared/types'

const IN_FLIGHT = new Set(['running', 'pending', ''])
const MAX_TASKS_PER_AGENT = 40
const MAX_ENDED = 2000

// What a paused worker's row says while it waits (it stays under Working).
export const WAITING_OWN_WORK = 'Waiting for its own background work'

export interface HookTask {
  id?: unknown
  status?: unknown
}

interface Pause {
  since: number
  ids: string[]
  emptySince?: number
  running?: boolean // it woke after this stop
}

// May this stop be a pause at all? Only a worker still on its plan (an unfinished plan, no final
// report) that nothing else ends: not handed over, not paused or stopped by you or Evani.App.
export function mayPause(run: Pick<AgentRun, 'plan' | 'handedOver' | 'paused' | 'end' | 'archived' | 'tabHelper'>, lastMessage: string | undefined, held: boolean): boolean {
  // A tab's helper ends each turn by design (tabHelper.ts): never a pause on a plan.
  if (run.tabHelper) return false
  if (held || run.handedOver || run.paused || run.archived || run.end?.kind === 'stopped') return false
  if (!unfinishedPlan(run.plan).length) return false
  return !looksLikeFinalReport(lastMessage)
}

export function createPauseTracker() {
  const own = new Map<string, Map<string, number>>() // agent -> its background tasks (id -> started at)
  const ended = new Set<string>()
  const pauses = new Map<string, Pause>()

  const stillOpen = (pause: Pause): string[] => pause.ids.filter((id) => !ended.has(id))

  return {
    // The worker's step returned and its command went on in the background.
    started(agentId: string, taskId: string, at: number): void {
      if (!agentId || !taskId) return
      const tasks = own.get(agentId) ?? new Map<string, number>()
      tasks.set(taskId, at)
      while (tasks.size > MAX_TASKS_PER_AGENT) tasks.delete(tasks.keys().next().value!)
      own.set(agentId, tasks)
      ended.delete(taskId)
    },

    // Claude Code says a task is over. Returns the workers paused on it.
    ended(taskId: string, now: number): string[] {
      if (!taskId) return []
      ended.add(taskId)
      while (ended.size > MAX_ENDED) ended.delete(ended.values().next().value!)
      const affected: string[] = []
      for (const [agentId, pause] of pauses) {
        if (!pause.ids.includes(taskId)) continue
        affected.push(agentId)
        if (!stillOpen(pause).length) pause.emptySince ??= now
      }
      return affected
    },

    // Its turn ended. `hook`: the stop hook's background_tasks, when Claude Code sent them.
    // Returns its own tasks still in flight (it paused for them), or null (an end like any other).
    stop(agentId: string, hook: readonly HookTask[] | undefined, now: number): string[] | null {
      const tasks = own.get(agentId)
      const inFlight = hook ? new Set(hook.filter((t) => t && t.id != null && IN_FLIGHT.has(String(t.status ?? ''))).map((t) => String(t.id))) : null
      const ids = tasks ? [...tasks.keys()].filter((id) => !ended.has(id) && (!inFlight || inFlight.has(id))) : []
      if (!ids.length) {
        pauses.delete(agentId)
        return null
      }
      // The cap runs from when it first paused on these, not from each new stop.
      const before = pauses.get(agentId)
      const since = before && ids.some((id) => before.ids.includes(id)) ? before.since : now
      pauses.set(agentId, { since, ids })
      return ids
    },

    paused(agentId: string): boolean {
      const pause = pauses.get(agentId)
      return !!pause && !pause.running
    },

    due(agentId: string, now: number): boolean {
      const pause = pauses.get(agentId)
      if (!pause || pause.running) return false
      if (now - pause.since >= WAIT_CAP_MS) return true
      if (stillOpen(pause).length) return false
      pause.emptySince ??= now
      return now - pause.emptySince >= WAKE_GRACE_MS
    },

    nextCheck(agentId: string, now: number): number | null {
      const pause = pauses.get(agentId)
      if (!pause || pause.running) return null
      const cap = pause.since + WAIT_CAP_MS
      if (stillOpen(pause).length) return cap
      return Math.min(cap, (pause.emptySince ?? now) + WAKE_GRACE_MS)
    },

    // It took a step again. The pause stays (marked running) so the cap still counts from its first stop.
    woke(agentId: string): void {
      const pause = pauses.get(agentId)
      if (pause) pause.running = true
    },

    forget(agentId: string): void {
      own.delete(agentId)
      pauses.delete(agentId)
    },

    // Its pause is over (ran out, or it ended another way): the next stop decides afresh.
    release(agentId: string): void {
      pauses.delete(agentId)
    }
  }
}

export type PauseTracker = ReturnType<typeof createPauseTracker>
