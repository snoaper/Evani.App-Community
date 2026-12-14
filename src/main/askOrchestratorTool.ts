// The ask_orchestrator and answer_worker tools' definitions (docs/ask-orchestrator.md), for each
// project's in-process `vibedeck` MCP server (orchestrator.ts). ask_orchestrator is in the tools every
// session shares (workers inherit it; Codex workers get it through codexSharedTools.ts); answer_worker
// only in the orchestrator's own list. What they do lives in askOrchestrator.ts, which registers
// itself here; this file stays light (no import cycles), like planTool.ts and askUserTool.ts.

import { z } from 'zod'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { ANSWER_WORKER_DESCRIPTION, ANSWER_WORKER_TOOL, ASK_ORCHESTRATOR_DESCRIPTION, ASK_ORCHESTRATOR_TOOL, ORCH_LIMITS } from '../shared/askOrchestrator'
import { ACTION_DESCRIPTION, HUB_TOOL_SENTENCE, REPLY_TO_DESCRIPTION, TO_DESCRIPTION } from '../shared/agentHub'
import { ASK_WAIT_LIMITS } from '../shared/bible/names'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

interface OrchestratorDeskHandlers {
  ask(project: Project, args: unknown, extra: unknown): Promise<ToolResult>
  answer(project: Project, args: unknown, extra: unknown): ToolResult | Promise<ToolResult>
  replyInput(projectId: string, agentId: string): string | null
  // Stage 5 S6 (jobs.plans on): a helper's request sent for it by Evani.App (an older prompt's "blocked" step: its why
  // goes to the orchestrator as the helper's own request, design 6), returning at once.
  askAs?(projectId: string, runId: string, message: string): Promise<ToolResult>
}

let handlers: OrchestratorDeskHandlers | null = null

export function setOrchestratorDesk(h: OrchestratorDeskHandlers): void {
  handlers = h
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'The orchestrator desk is not available right now; carry on, or say what you need in your report.' }], isError: true }

const askShape = {
  message: z.string().max(ORCH_LIMITS.messageMax).optional().describe('What you need, short and specific (up to 4000 characters). Not needed when you give request_id.'),
  urgency: z.enum(['low', 'normal', 'high']).optional().describe('How urgent (default normal). high goes first in the queue.'),
  wait: z.boolean().optional().describe(`true: wait for the answer (${ASK_WAIT_LIMITS}). Default false: returns at once; the answer arrives later as a message.`),
  request_id: z.string().max(100).optional().describe('An earlier request of yours: wait again for its answer (with wait=true) instead of asking again.'),
  // The message hub between agents (src/shared/agentHub.ts; docs/agent-hub.md).
  to: z.string().max(200).optional().describe(TO_DESCRIPTION),
  reply_to: z.string().max(100).optional().describe(REPLY_TO_DESCRIPTION),
  action: z.enum(['send', 'list', 'inbox']).optional().describe(ACTION_DESCRIPTION)
}

// Its description: the support desk, then the message hub.
const ASK_DESCRIPTION = `${ASK_ORCHESTRATOR_DESCRIPTION} ${HUB_TOOL_SENTENCE}`

const answerShape = {
  request_id: z.string().min(1).max(100).describe('The request_id from the worker request.'),
  answer: z.string().min(1).max(ORCH_LIMITS.messageMax).describe('Your answer, short and concrete.')
}

// Every session in the project (workers call it; the orchestrator is refused).
export function askOrchestratorTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(ASK_ORCHESTRATOR_TOOL, ASK_DESCRIPTION, askShape, async (args, extra) => (handlers ? handlers.ask(project, args, extra) : unavailable), { alwaysLoad: true })
}

// The orchestrator's own list only.
export function answerWorkerTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(ANSWER_WORKER_TOOL, ANSWER_WORKER_DESCRIPTION, answerShape, async (args, extra) => (handlers ? handlers.answer(project, args, extra) : unavailable), { alwaysLoad: true })
}

// A helper's request, sent for it (planControl.ts: a step it still marked blocked). null: the desk isn't there.
export function askOrchestratorAs(projectId: string, runId: string, message: string): Promise<ToolResult> | null {
  return handlers?.askAs ? handlers.askAs(projectId, runId, message) : null
}

// Answers a worker hasn't read yet, for its next step (orchestrator.ts directInput hook).
export function orchestratorReplyInput(projectId: string, agentId: string): string | null {
  try {
    return handlers?.replyInput(projectId, agentId) ?? null
  } catch {
    return null
  }
}
