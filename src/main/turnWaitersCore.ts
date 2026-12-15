// Waiting for an orchestrator's turn to end, and keeping track of workers that
// have finished but whose report hasn't reached the orchestrator yet. One copy
// for everything that needs it (auto-tidy, New conversation with handoff,
// compacting before a usage pause); turnEvents.ts wires it to the real chats.
// Pure: tests/handoffNote.test.mjs.

import type { ChatTurnOutcome } from './chatRuntime'

// A waiter can time out even though the engine's turn is still running.
export type TurnOutcome = ChatTurnOutcome | 'timeout'

export function createTurnWaiters() {
  const waiters = new Map<string, ((outcome: TurnOutcome) => void)[]>()
  const drop = (id: string, fn: (outcome: TurnOutcome) => void) => {
    const list = (waiters.get(id) ?? []).filter((f) => f !== fn)
    if (list.length) waiters.set(id, list)
    else waiters.delete(id)
  }
  return {
    // The outcome of `id`'s next turn end ('timeout' if none within timeoutMs; no limit if left out).
    next(id: string, timeoutMs?: number): Promise<TurnOutcome> {
      return new Promise((resolve) => {
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (outcome: TurnOutcome) => {
          if (done) return
          done = true
          if (timer) clearTimeout(timer)
          resolve(outcome)
        }
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            drop(id, finish)
            finish('timeout')
          }, timeoutMs)
        }
        waiters.set(id, [...(waiters.get(id) ?? []), finish])
      })
    },
    // A turn ended: everyone waiting on it hears how.
    ended(id: string, outcome: TurnOutcome): void {
      const list = waiters.get(id)
      waiters.delete(id)
      for (const finish of list ?? []) finish(outcome)
    },
    waiting: (id: string): number => waiters.get(id)?.length ?? 0
  }
}

// Workers that ended their turn (SubagentStop), per project, until Claude Code
// stops listing them as running: by then their report has reached the orchestrator.
export function createStopTracker() {
  const finished = new Map<string, Set<string>>() // project id -> agent ids
  return {
    stopped(projectId: string, agentId: string): void {
      const set = finished.get(projectId) ?? new Set<string>()
      set.add(agentId)
      finished.set(projectId, set)
    },
    // How many finished workers are still listed as running (`live`: their task ids).
    pending(projectId: string, live: Iterable<string>): number {
      const set = finished.get(projectId)
      if (!set?.size) return 0
      const running = new Set(live)
      for (const id of set) if (!running.has(id)) set.delete(id)
      return set.size
    }
  }
}
