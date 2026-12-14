// Turn ends and finished workers, wired once (turnWaitersCore.ts) for
// auto-tidy and New conversation with handoff (autoTidy.ts) and compacting
// before a usage pause (shrinkControl.ts).

import * as chat from './chat'
import { onHookEvent } from './activity'
import { createStopTracker, createTurnWaiters, type TurnOutcome } from './turnWaitersCore'

const turns = createTurnWaiters()
chat.onTurnEnd((projectId, outcome) => turns.ended(projectId, outcome))

// The outcome of a project's next turn end ('timeout' after timeoutMs, if given).
export const nextTurnEnd = (projectId: string, timeoutMs?: number): Promise<TurnOutcome> => turns.next(projectId, timeoutMs)

type StopListener = (projectId: string, agentId: string, lastMessage: string | null | undefined) => void
const stopListeners = new Set<StopListener>()
const stops = createStopTracker()

onHookEvent((project, event, _activity, input) => {
  if (event !== 'SubagentStop' || !input?.agent_id) return
  const agentId = String(input.agent_id)
  stops.stopped(project.id, agentId)
  for (const listener of stopListeners) {
    try {
      listener(project.id, agentId, input.last_assistant_message)
    } catch {
      // one listener's mistake doesn't stop the others
    }
  }
})

// A worker ended its turn, with its final reply. Returns a function that stops listening.
export function onWorkerStop(listener: StopListener): () => void {
  stopListeners.add(listener)
  return () => void stopListeners.delete(listener)
}

// Finished workers Claude Code still lists as running: their report hasn't reached the orchestrator.
export const reportsPending = (projectId: string): number => stops.pending(projectId, chat.liveTasks(projectId))
