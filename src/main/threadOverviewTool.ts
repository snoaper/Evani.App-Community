// The read-only thread overview tools (list_threads, get_thread) for each project's in-process
// `vibedeck` MCP server (orchestrator.ts). What they say lives in src/shared/threadOverview.ts,
// wired to the app's data by threadOverview.ts, which registers itself here; this file stays light
// so orchestrator.ts can import it without an import cycle (like threadTidyTool.ts).
// Both are bound to the calling project and never write anything.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { GET_THREAD_DESCRIPTION, LIST_THREADS_DESCRIPTION, OVERVIEW_TOOL_NAMES, THREAD_FILTERS, type ThreadFilter } from '../shared/threadOverview'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface ThreadOverviewDesk {
  list(projectId: string, filter: ThreadFilter | undefined): Promise<{ text: string; isError: boolean }>
  get(projectId: string, id: string, part?: 'handover'): Promise<{ text: string; isError: boolean }>
}

let desk: ThreadOverviewDesk | null = null
export function setThreadOverviewDesk(d: ThreadOverviewDesk | null): void {
  desk = d
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const unavailable = text('The thread overview is not available right now.', true)

export const listShape = {
  status: z.enum(THREAD_FILTERS as unknown as [ThreadFilter, ...ThreadFilter[]]).optional().describe('Only threads in this status ("help-needed" = the Threads tab\'s Pending action). Leave out for every thread.')
}
export const getShape = {
  id: z.string().min(1).max(200).describe('A thread id from list_threads (any worker of the thread works)'),
  part: z.enum(['handover']).optional().describe('"handover": instead of the details, the full brief Evani.App keeps for a helper that handed over (its handoff note and original task); give that helper\'s id')
}

export function threadOverviewTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(OVERVIEW_TOOL_NAMES.list, LIST_THREADS_DESCRIPTION, listShape, async (args) => {
      if (!desk) return unavailable
      const r = await desk.list(project.id, args.status)
      return text(r.text, r.isError)
    }),
    tool(OVERVIEW_TOOL_NAMES.get, GET_THREAD_DESCRIPTION, getShape, async (args) => {
      if (!desk) return unavailable
      const r = await desk.get(project.id, args.id, args.part)
      return text(r.text, r.isError)
    })
  ]
}
