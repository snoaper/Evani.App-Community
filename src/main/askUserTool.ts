// The ask_user tool's definition, for each orchestrator's in-process `vibedeck`
// MCP server (orchestrator.ts). Its workers inherit it (they have no tools list).
// What the tool does lives in askUserControl.ts, which registers itself here;
// this file stays light so orchestrator.ts and pauseControl.ts can import it
// without pulling in the chat, queue and Threads modules (import cycles).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { ASK_TOOL_DESCRIPTION, ASK_TOOL_NAME, askInputShape } from './askUserCore'
import { fillAskTemplate, type AskCardArgs } from '../shared/cardContract'
import { keyCardGuard, keyListFirstGuard } from '../shared/keyListFirst'
import { openAiKeyCardGuard } from '../shared/openAiPictures'
import { isToolPermissionQuestion, TOOL_PERMISSION_REFUSAL } from '../shared/permissionAsk'

// Image blocks: pictures you sent with your answer (askUserControl.ts).
type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

interface AskHandlers {
  call(project: Project, args: unknown, extra: unknown): Promise<ToolResult>
  releaseAll(projectIds?: string[], why?: 'update' | 'usage' | 'user'): number
}

let handlers: AskHandlers | null = null

export function setAskHandlers(h: AskHandlers): void {
  handlers = h
}

export function askUserTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    ASK_TOOL_NAME,
    ASK_TOOL_DESCRIPTION,
    askInputShape,
    async (given, extra) => {
      if (!handlers) return { content: [{ type: 'text', text: 'ask_user is not available right now.' }], isError: true }
      // The card template filled in first (an action builds the "Allow <action>?" question), so every check reads the question.
      const args = fillAskTemplate((given ?? {}) as AskCardArgs)
      // Asking for a key, token, password or login before looking at the key list (src/shared/keyListFirst.ts).
      const keyFirst = keyListFirstGuard(project.id, (args ?? {}) as { question?: unknown; reason?: unknown })
      if (keyFirst) return { content: [{ type: 'text', text: keyFirst }], isError: true }
      // "Grant it in Settings › Keys" / "paste it" for a key the user already has: key_get's own card asks.
      const keyCard = keyCardGuard(project.id, (args ?? {}) as { question?: unknown; reason?: unknown })
      if (keyCard) return { content: [{ type: 'text', text: keyCard }], isError: true }
      // Paid OpenAI keys offered while a ChatGPT subscription is signed in: the subscription comes first (TOOL-24).
      const openAiCard = openAiKeyCardGuard(project.id, (args ?? {}) as { question?: unknown; reason?: unknown; options?: unknown; option_descriptions?: unknown })
      if (openAiCard) return { content: [{ type: 'text', text: openAiCard }], isError: true }
      // "May I use Bash?" is the Allow card's question, not the user's to answer twice (src/shared/permissionAsk.ts).
      if (isToolPermissionQuestion((args ?? {}) as { question?: unknown; reason?: unknown })) return { content: [{ type: 'text', text: TOOL_PERMISSION_REFUSAL }], isError: true }
      return handlers.call(project, args, extra)
    },
    // Always in the prompt (never deferred behind tool search), so agents know it's there.
    { alwaysLoad: true }
  )
}

// Other tool calls that wait on a card in the same way (request_tab, tabAccess.ts) return then too.
const otherWaits: ((projectIds?: string[]) => number)[] = []
export function onReleaseAskWaits(fn: (projectIds?: string[]) => number): void {
  otherWaits.push(fn)
}

// Restart & update: every waiting ask_user call returns now (see pause.ts).
// A usage pause: only its account's projects' calls (usagePause.ts).
export function releaseAskWaits(projectIds?: string[], why?: 'update' | 'usage' | 'user'): number {
  let n = handlers?.releaseAll(projectIds, why) ?? 0
  for (const fn of otherWaits) n += fn(projectIds)
  return n
}
