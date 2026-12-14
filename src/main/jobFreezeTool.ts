// pause_jobs and resume_jobs, for each project's in-process `vibedeck` MCP server
// (orchestrator.ts). What they do lives in jobFreezeCore.ts, wired up by jobFreeze.ts,
// which registers itself here; this file stays light so orchestrator.ts can import it
// without an import cycle (like resourceTool.ts). Both are bound to the calling project:
// they pause and resume its own jobs only.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { PAUSE_TOOL_NAME, RESUME_TOOL_NAME } from '../shared/jobFreeze'
import { PAUSE_TOOL_DESCRIPTION, RESUME_TOOL_DESCRIPTION } from './jobFreezeCore'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface FreezeDesk {
  pause(projectId: string, args: { ids: string[]; minutes: number; reason: string }): Promise<{ text: string; isError: boolean }>
  resume(projectId: string, ids: string[] | 'all'): Promise<{ text: string; isError: boolean }>
}

let desk: FreezeDesk | null = null
export function setFreezeDesk(d: FreezeDesk | null): void {
  desk = d
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const unavailable = text('Pausing jobs is not available right now.', true)

export const pauseShape = {
  ids: z.array(z.string().min(1).max(60)).min(1).max(50).describe('Job ids from the census, like "1234:133712345678901234"'),
  minutes: z.number().describe('How long to pause them, 1 to 120 minutes (clamped)'),
  reason: z.string().min(3).max(200).describe('One plain line the user sees, e.g. "The wake-word training can wait while the build runs"')
}

export const resumeShape = {
  ids: z.array(z.string().min(1).max(60)).max(50).optional().describe('Job ids pause_jobs gave'),
  all: z.boolean().optional().describe('true: resume every paused job of this project')
}

export function jobFreezeTools(project: { id: string }): SdkMcpToolDefinition<any>[] {
  return [
    tool(PAUSE_TOOL_NAME, PAUSE_TOOL_DESCRIPTION, pauseShape, async (args) => {
      if (!desk) return unavailable
      try {
        const r = await desk.pause(project.id, args)
        return text(r.text, r.isError)
      } catch (e) {
        return text(`Pausing failed: ${(e as Error).message}. Nothing more was paused.`, true)
      }
    }),
    tool(RESUME_TOOL_NAME, RESUME_TOOL_DESCRIPTION, resumeShape, async (args) => {
      if (!desk) return unavailable
      const ids = args.all ? 'all' : (args.ids ?? [])
      if (ids !== 'all' && !ids.length) return text('Give the ids to resume, or all: true.', true)
      try {
        const r = await desk.resume(project.id, ids)
        return text(r.text, r.isError)
      } catch (e) {
        return text(`Resuming failed: ${(e as Error).message}`, true)
      }
    })
  ]
}
