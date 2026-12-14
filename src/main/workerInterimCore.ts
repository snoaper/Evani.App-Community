// A worker that stops while its own checks still run in the background isn't finished.
//
// Claude Code ends such a worker's turn (SubagentStop, and a task notification that says "the
// result below may be interim") and wakes it again when the background command ends. Each of
// those stops used to look like a finish: Threads got an end time, the end time made a new
// "ready to check" card key, and the card the user was reading was swapped for a thinner one
// that said the checks were refused. This tracks the checks a worker started in the background
// and says, at each stop, whether it is still waiting on them.
//
//   noted(agent, task, command)   a background check/build/test the worker started
//   ended(task)                   Claude Code says that task finished
//   stop(agent, hookTasks, now)   the worker stopped: is it waiting on its own background work?
//   holding(agent, now)           still waiting (no card yet): until its work ended and it had
//                                 a moment (WAKE_MS) to start again, or the cap
//   resumed(agent)                it started again: the next stop decides afresh
//
// Only checks hold: a dev server it left running is not something it waits for. Pure (no
// Electron): tests/workerInterim.test.mjs and tests/cardStability.test.mjs drive it.

import { isCheckCommand } from './doneGateCore'
import { taskIdOf } from './procAttrCore'

// A check that outlives this is no longer "interim": the card comes anyway.
export const INTERIM_CAP_MS = 60 * 60_000
// All its work ended: it is woken by the notification within this, or that was its end.
export const INTERIM_WAKE_MS = 90_000

const SCRIPT_CHECK = /\b(?:test|tests|check|checks|verify|e2e|build|lint|typecheck|smoke)\b/i
const IN_FLIGHT = new Set(['running', 'pending', ''])
const MAX_TASKS_PER_AGENT = 40
const MAX_ENDED = 2000

// A command a worker may wait for: tests, type-checks, builds, a "...-check.mjs" script.
export const isWaitedFor = (command: string): boolean => !!command && (isCheckCommand(command) || SCRIPT_CHECK.test(command))

export interface BackgroundTask {
  id?: unknown
  status?: unknown
  type?: unknown
  description?: unknown
  command?: unknown
}

export interface InterimVerdict {
  holding: boolean
  on: string[] // what it waits on, a few plain words each
}

interface Hold {
  since: number
  ids: string[]
  on: string[]
  emptySince?: number
  running?: boolean // it started again after this stop
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

export function createInterimTracker() {
  const own = new Map<string, Map<string, { command: string; at: number }>>() // agent -> its background checks
  const ended = new Set<string>()
  const holds = new Map<string, Hold>()

  const live = (agentId: string, hook: readonly BackgroundTask[] | undefined): string[] => {
    const tasks = own.get(agentId)
    if (!tasks) return []
    // The hook lists the session's in-flight background work; without it, what no notification ended.
    const inFlight = hook ? new Set(hook.filter((t) => t && t.id != null && IN_FLIGHT.has(String(t.status ?? ''))).map((t) => String(t.id))) : null
    return [...tasks.keys()].filter((id) => !ended.has(id) && (!inFlight || inFlight.has(id)))
  }

  // Only what its last stop chose to wait on, minus what has ended.
  const stillHeld = (hold: Hold): string[] => hold.ids.filter((id) => !ended.has(id))

  return {
    // The worker's step returned and its command went to the background (task id from the result).
    noted(agentId: string, taskId: string, command: string, at: number): void {
      if (!agentId || !taskId || !isWaitedFor(command)) return
      const tasks = own.get(agentId) ?? new Map()
      tasks.set(taskId, { command, at })
      while (tasks.size > MAX_TASKS_PER_AGENT) tasks.delete(tasks.keys().next().value!)
      own.set(agentId, tasks)
      ended.delete(taskId)
    },

    // Claude Code says a task is over. Returns the workers that were waiting on it.
    ended(taskId: string, now: number): string[] {
      if (!taskId) return []
      ended.add(taskId)
      while (ended.size > MAX_ENDED) ended.delete(ended.values().next().value!)
      const affected: string[] = []
      for (const [agentId, hold] of holds) {
        if (!hold.ids.includes(taskId)) continue
        affected.push(agentId)
        if (!stillHeld(hold).length) hold.emptySince ??= now
      }
      return affected
    },

    // The worker's turn ended. `hook`: the stop hook's background_tasks, when Claude Code sent them.
    stop(agentId: string, hook: readonly BackgroundTask[] | undefined, now: number): InterimVerdict {
      const ids = live(agentId, hook)
      if (!ids.length) {
        holds.delete(agentId)
        return { holding: false, on: [] }
      }
      const tasks = own.get(agentId)!
      const on = ids.map((id) => clip(tasks.get(id)!.command.replace(/\s+/g, ' ').trim(), 80))
      // The cap runs from when it first started waiting on these, not from each new stop.
      const before = holds.get(agentId)
      const since = before && ids.some((id) => before.ids.includes(id)) ? before.since : now
      holds.set(agentId, { since, ids, on })
      return { holding: true, on }
    },

    // Is it still waiting on its checks (so a stop now is not a finish)?
    holding(agentId: string, now: number): boolean {
      const hold = holds.get(agentId)
      if (!hold || hold.running) return false
      if (now - hold.since >= INTERIM_CAP_MS) return false
      if (stillHeld(hold).length) return true
      hold.emptySince ??= now
      return now - hold.emptySince < INTERIM_WAKE_MS
    },

    what(agentId: string): string[] {
      return holds.get(agentId)?.on ?? []
    },

    // It started again (woken, or sent a message): it is working, and its next stop decides afresh.
    // The hold stays (marked running) so the cap still counts from when it first began waiting.
    resumed(agentId: string): void {
      const hold = holds.get(agentId)
      if (hold) hold.running = true
    },

    forget(agentId: string): void {
      own.delete(agentId)
      holds.delete(agentId)
    }
  }
}

export type InterimTracker = ReturnType<typeof createInterimTracker>

// The background task a finished step started (Claude Code puts its id in the result).
export function backgroundTaskOf(input: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown }): { taskId: string; command: string } | null {
  if (input?.tool_name !== 'Bash' && input?.tool_name !== 'PowerShell') return null
  const args = (input.tool_input ?? {}) as { command?: unknown; run_in_background?: unknown }
  const response = input.tool_response
  const listed = response && typeof response === 'object' ? (response as { backgroundTaskId?: unknown }).backgroundTaskId : undefined
  const taskId = typeof listed === 'string' && /^[\w-]{3,64}$/.test(listed) ? listed : args.run_in_background === true ? taskIdOf(response) : null
  return taskId && typeof args.command === 'string' && args.command.trim() ? { taskId, command: args.command } : null
}
