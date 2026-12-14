// The thread tidy tools (threads_list_stale, threads_archive) for each project's
// in-process `vibedeck` MCP server (orchestrator.ts). What they do lives in
// threadTidyCore.ts, wired up by threadTidy.ts, which registers itself here; this file
// stays light so orchestrator.ts can import it without an import cycle (like mailTool.ts).
// Both are bound to the calling project: they list and archive its own threads only.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { ARCHIVE_DESCRIPTION, LIST_STALE_DESCRIPTION, TIDY_TOOL_NAMES } from './threadTidyCore'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface ThreadTidyDesk {
  list(projectId: string): Promise<string>
  archive(projectId: string, ids: string[], reason: string): Promise<{ text: string; isError: boolean }>
}

let desk: ThreadTidyDesk | null = null
export function setThreadTidyDesk(d: ThreadTidyDesk | null): void {
  desk = d
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const unavailable = text('Thread tidy is not available right now.', true)

export const archiveShape = {
  ids: z.array(z.string().min(1).max(200)).min(1).max(50).describe('Thread ids from threads_list_stale (any worker of a thread archives the whole thread)'),
  reason: z.string().min(3).max(200).describe('A short plain reason, e.g. "Leftover from a handover"')
}

export function threadTidyTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(TIDY_TOOL_NAMES.list, LIST_STALE_DESCRIPTION, {}, async () => (desk ? text(await desk.list(project.id)) : unavailable)),
    tool(TIDY_TOOL_NAMES.archive, ARCHIVE_DESCRIPTION, archiveShape, async (args) => {
      if (!desk) return unavailable
      const r = await desk.archive(project.id, args.ids, args.reason)
      return text(r.text, r.isError)
    })
  ]
}
