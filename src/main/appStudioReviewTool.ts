// The studio_review tool's definition, for each orchestrator's in-process
// `vibedeck` MCP server (orchestrator.ts). What it does lives in
// appStudioReview.ts (logic in appStudioReviewCore.ts), which registers itself
// here; this file stays light so orchestrator.ts can import it without
// pulling in the chat and App Studio modules (import cycles), like handoffTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { STUDIO_REVIEW_TOOL_DESCRIPTION, STUDIO_REVIEW_TOOL_NAME, studioReviewInputShape, type ToolResult } from './appStudioReviewCore'

type ReviewHandler = (project: Project, args: unknown, extra: unknown) => Promise<ToolResult> | ToolResult

let handler: ReviewHandler | null = null

export function setStudioReviewHandler(h: ReviewHandler): void {
  handler = h
}

export function studioReviewTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    STUDIO_REVIEW_TOOL_NAME,
    STUDIO_REVIEW_TOOL_DESCRIPTION,
    studioReviewInputShape,
    async (args, extra) => {
      if (!handler) return { content: [{ type: 'text', text: 'studio_review is not available right now.' }], isError: true }
      try {
        return await handler(project, args, extra)
      } catch (e) {
        return { content: [{ type: 'text', text: `studio_review failed: ${(e as Error).message}` }], isError: true }
      }
    },
    // Always in the prompt (never deferred behind tool search), so the orchestrator knows it's there.
    { alwaysLoad: true }
  )
}
