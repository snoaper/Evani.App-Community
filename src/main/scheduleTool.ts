// schedule_create's definition (a helper makes one of Evani.App's schedules: scheduleToolCore.ts) for each project's
// `vibedeck` MCP server. It is in projectVibedeckTools (orchestrator.ts), the one list every helper gets: Claude workers
// inside the orchestrator's session, helpers in a session of their own (also on the helper host, whose sessions are
// rebuilt from the same list when Evani.App takes them back after an update) and OpenAI helpers (codexSharedTools.ts).
// What it does is scheduleControl.ts's, registered here, so this file stays light (no import cycles), like planTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { SCHEDULE_TOOL, SCHEDULE_TOOL_DESCRIPTION, scheduleToolShape, type ToolResult } from './scheduleToolCore'

type Handler = (projectId: string, args: unknown, extra: unknown) => ToolResult
let handler: Handler | null = null
export function setScheduleToolHandler(h: Handler | null): void {
  handler = h
}

const unavailable: ToolResult = { content: [{ type: 'text', text: "Evani.App's schedules are not available right now. Say in your report what should be scheduled." }], isError: true }

export function scheduleTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [tool(SCHEDULE_TOOL, SCHEDULE_TOOL_DESCRIPTION, scheduleToolShape, async (args, extra) => (handler ? handler(project.id, args, extra) : unavailable))]
}
