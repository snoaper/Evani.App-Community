// A helper in a session of its own that waits between turns on its background work (workerWaitCore.ts) takes no
// step until that work ends, so what Evani.App saved "for its next step" would wait with it: the orchestrator's
// answer to its request (askOrchestrator.ts), a message sent straight to it (queue.ts takeThreadInput), another
// agent's message (agentHub.ts) and a stop notice (runStopNotices.ts). This hands driveOwnSession (DriveDeps.inbox)
// the same mail the "messages in" hook gives at a step (orchestrator.ts directInput), to push into its session,
// which starts its next turn. 2026-11-08: helpers that asked the orchestrator and then waited on a long test run
// sat 20-40+ minutes with the answer they were waiting for held back.

import { takeRunStopNotes } from './runStopNotices'
import { directThreadInput } from './threadDirectCore'
import { orchestratorReplyInput } from './askOrchestratorTool'
import { agentHubInput } from './agentHubTool'
import { waitingInboxText } from './waitingInboxCore'

// The mail for a waiting helper, or null. Each take marks what it took as delivered, so push it at once.
export function takeWaitingMail(projectId: string, runId: string): string | null {
  const parts = [takeRunStopNotes(projectId, runId), directThreadInput(projectId, runId), orchestratorReplyInput(projectId, runId), agentHubInput(projectId, runId, 'step')]
  return waitingInboxText(parts)
}

// DriveDeps.inbox for one helper: `push` puts a message into its session (false once it is closed); `live` says
// whether it may still take one (not stopped). Nothing is taken when it can't be pushed.
export function waitingInbox(projectId: string, runId: string, push: (text: string) => boolean, live: () => boolean): () => boolean {
  return () => {
    if (!live()) return false
    const text = takeWaitingMail(projectId, runId)
    return text ? push(text) : false
  }
}
