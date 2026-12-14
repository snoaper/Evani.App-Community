// QQloop's request_review tool definition (docs/qqloop.md), for each orchestrator's in-process
// project MCP server. The local Codex endpoint exposes the same definition and supplies its run identity.
// The review itself lives in
// qqLoopControl.ts, which registers itself here; this file stays light (no import cycles),
// like planTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { QQ_LABEL, QQ_TOOL, QQ_TOOL_DESCRIPTION, QQ_UNAVAILABLE_TEXT } from '../shared/qqLoop'
import { requestReviewShape } from './qqLoopCore'
import type { ToolResult } from './planCore'
import { codexRunOf } from './toolCallIdentity'

export type QQToolHandler = (project: Project, args: unknown, extra: unknown) => Promise<ToolResult>

let handler: QQToolHandler | null = null

export function setQQHandler(h: QQToolHandler | null): void {
  handler = h
}

// The same tool for Codex workers, through Evani.App's local tool endpoint (deviceMcpHttp.ts):
// the call names its builder itself (the run its token belongs to), and has no progress channel.
export type QQRunReviewHandler = (projectId: string, builderId: string, args: unknown, signal?: AbortSignal) => Promise<ToolResult>

let runHandler: QQRunReviewHandler | null = null

export function setQQRunReviewHandler(h: QQRunReviewHandler | null): void {
  runHandler = h
}
export const qqRunReviewHandler = (): QQRunReviewHandler | null => runHandler

const unavailable: ToolResult = { content: [{ type: 'text', text: QQ_UNAVAILABLE_TEXT }] }

export function qqReviewTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(QQ_TOOL, QQ_TOOL_DESCRIPTION, requestReviewShape, async (args, extra) => {
      const run = codexRunOf(extra)
      if (run) return runHandler ? runHandler(project.id, run, args, (extra as { signal?: AbortSignal }).signal) : unavailable
      return handler ? handler(project, args, extra) : unavailable
    }, {
      // Always available, with consent enforced by the controller before any reviewer work.
      annotations: { readOnlyHint: true, title: `${QQ_LABEL} review` },
      alwaysLoad: true
    })
  ]
}
