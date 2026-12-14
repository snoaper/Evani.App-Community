// The offer_handoff tool's definition, for each orchestrator's in-process
// `vibedeck` MCP server (orchestrator.ts). What it does lives in
// handoffControl.ts (logic in handoffCore.ts), which registers itself here;
// this file stays light so orchestrator.ts can import it without pulling in
// the chat and queue modules (import cycles), like askUserTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { HANDOFF_TOOL_DESCRIPTION, HANDOFF_TOOL_NAME, handoffInputShape, type ToolResult } from './handoffCore'

type OfferHandler = (project: Project, args: unknown, extra: unknown) => Promise<ToolResult> | ToolResult

let handler: OfferHandler | null = null

export function setHandoffHandler(h: OfferHandler): void {
  handler = h
}

export function handoffTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    HANDOFF_TOOL_NAME,
    HANDOFF_TOOL_DESCRIPTION,
    handoffInputShape,
    async (args, extra) => {
      if (!handler) return { content: [{ type: 'text', text: 'offer_handoff is not available right now.' }], isError: true }
      return handler(project, args, extra)
    },
    // Always in the prompt (never deferred behind tool search), so the orchestrator knows it's there.
    { alwaysLoad: true }
  )
}
