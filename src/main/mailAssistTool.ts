// The orchestrator's mail tools (mail_list, mail_read, mail_search, mail_flag, mail_move,
// mail_archive, mail_trash, mail_send, mail_delete_permanently) for each project's in-process
// `vibedeck` MCP server (orchestrator.ts). What they do lives in mailAssistCore.ts, wired up by
// mailAssist.ts, which registers itself here; this file stays light so orchestrator.ts can import
// it without an import cycle (like mailTool.ts and evaniTool.ts). Bound to the project: a tool
// only ever sees this project's own Mail tab. Sending and deleting go through the user's card.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { MAIL_ASSIST_TOOL_NAMES } from '../shared/mailAgent'
import { MAIL_ASSIST_DESCRIPTIONS, MAIL_ASSIST_SHAPES, type ToolResult } from './mailAssistCore'

export interface MailAssistHandlers {
  list(projectId: string, args: unknown): Promise<ToolResult>
  read(projectId: string, args: unknown): Promise<ToolResult>
  search(projectId: string, args: unknown): Promise<ToolResult>
  flag(projectId: string, args: unknown): Promise<ToolResult>
  move(projectId: string, args: unknown): Promise<ToolResult>
  archive(projectId: string, args: unknown): Promise<ToolResult>
  trash(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
  send(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
  deletePermanently(projectId: string, args: unknown, toolUseId?: string): Promise<ToolResult>
}

let handlers: MailAssistHandlers | null = null

export function setMailAssistHandlers(h: MailAssistHandlers | null): void {
  handlers = h
}

// Every one of them: reading and sorting change nothing irreversible, and trash, send and
// permanent delete raise the user's card themselves (mailAssistCore.ts), so no permission prompt.
export const MAIL_ASSIST_TOOL_FULL_NAMES = Object.values(MAIL_ASSIST_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Evani.Mail is not available right now.' }], isError: true }
const callId = (extra: any): string | undefined => (typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined)

export function mailAssistTools(project: Project): SdkMcpToolDefinition<any>[] {
  const n = MAIL_ASSIST_TOOL_NAMES
  const s = MAIL_ASSIST_SHAPES
  const t = MAIL_ASSIST_DESCRIPTIONS
  return [
    tool(n.list, t.list, s.list, async (args) => (handlers ? handlers.list(project.id, args) : unavailable)),
    tool(n.read, t.read, s.read, async (args) => (handlers ? handlers.read(project.id, args) : unavailable)),
    tool(n.search, t.search, s.search, async (args) => (handlers ? handlers.search(project.id, args) : unavailable)),
    tool(n.flag, t.flag, s.flag, async (args) => (handlers ? handlers.flag(project.id, args) : unavailable)),
    tool(n.move, t.move, s.move, async (args) => (handlers ? handlers.move(project.id, args) : unavailable)),
    tool(n.archive, t.archive, s.archive, async (args) => (handlers ? handlers.archive(project.id, args) : unavailable)),
    tool(n.trash, t.trash, s.trash, async (args, extra) => (handlers ? handlers.trash(project.id, args, callId(extra)) : unavailable)),
    tool(n.send, t.send, s.send, async (args, extra) => (handlers ? handlers.send(project.id, args, callId(extra)) : unavailable)),
    tool(n.remove, t.remove, s.remove, async (args, extra) => (handlers ? handlers.deletePermanently(project.id, args, callId(extra)) : unavailable))
  ]
}
