// The message hub's light entry points (docs/agent-hub.md), for the files that must not import its
// wiring (orchestrator.ts's hooks, askOrchestrator.ts, the Codex tool bridges): agentHub.ts
// registers the hub here; until then (or if it fails) every call answers safely. No import cycles:
// only a type comes from the core, like askOrchestratorTool.ts and planTool.ts.

import type { AgentHub, HubResult } from './agentHubCore'
import { HUB_UNAVAILABLE } from '../shared/agentHub'

let hub: AgentHub | null = null

export function setAgentHub(h: AgentHub | null): void {
  hub = h
}

export function notifyVerificationFinished(projectId: string, runId: string, passed: boolean): void {
  hub?.verificationFinished(projectId, runId, passed)
}

const unavailable = (): HubResult => ({ content: [{ type: 'text', text: HUB_UNAVAILABLE }], isError: true })

// ask_orchestrator with to / reply_to / action / a message_id. callerId comes from the hook
// (null: unknown, so nothing is sent); 'orchestrator' for a project's own chat.
export async function agentHubCall(projectId: string, callerId: string | null, args: unknown, signal?: AbortSignal): Promise<HubResult> {
  if (!hub) return unavailable()
  try {
    return await hub.call(projectId, callerId, args, { signal })
  } catch {
    return unavailable()
  }
}

// answer_worker with a message_id: the orchestrator's reply to that message.
export async function agentHubAnswer(projectId: string, callerId: string | null, args: unknown): Promise<HubResult> {
  if (!hub) return unavailable()
  try {
    return await hub.answer(projectId, callerId, args)
  } catch {
    return unavailable()
  }
}

// The caller's unread messages for its next step (the PreToolUse hook: 'step'), or with the result
// of a Codex run's next Evani.App tool call ('result'). Null: none.
export function agentHubInput(projectId: string, agentId: string, how: 'step' | 'result' = 'step'): string | null {
  try {
    return hub?.takeInput(projectId, agentId, how) ?? null
  } catch {
    return null
  }
}

// SendMessage to an agent Claude Code's own SendMessage can't reach (a worker in a session of its
// own, an orchestrator, another project): the hub's answer, which the guard returns instead.
// Null: leave it to SendMessage.
export async function agentHubSendMessage(projectId: string, callerId: string, to: unknown, message: unknown): Promise<string | null> {
  if (!hub) return null
  try {
    return await hub.sendMessage(projectId, callerId, to, message)
  } catch {
    return null
  }
}
