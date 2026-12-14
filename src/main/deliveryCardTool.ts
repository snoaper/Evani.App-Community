// The deliver_file tool's definition (ASK-21, src/shared/deliveryCard.ts), for each project's in-process `vibedeck`
// MCP server (orchestrator.ts projectVibedeckTools). What it does lives in deliveryCard.ts (which registers itself here)
// and deliveryCardCore.ts; this file stays light (no import cycles), like rootCauseTool.ts.

import { z } from 'zod'
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { DELIVER_FILE_DESCRIPTION, DELIVER_FILE_TOOL, MAX_NEXT, MAX_NOTE } from '../shared/deliveryCard'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

let handler: ((project: Project, args: unknown, extra: unknown) => ToolResult) | null = null
export function setDeliveryHandler(h: typeof handler): void {
  handler = h
}

export const deliverFileShape = {
  path: z.string().max(2000).describe('The absolute path of the finished file (or folder), like C:\\Projects\\App\\release\\setup.exe. It must exist now.'),
  next_step: z.string().max(MAX_NEXT).describe('One short plain sentence: what the owner does with it, like "Install it on both PCs: double-click it and click Yes."'),
  note: z.string().max(MAX_NOTE).optional().describe('Optional: one plain line about it, like "The fix for dragging files over the left edge."')
}

export function deliverFileTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(
    DELIVER_FILE_TOOL,
    DELIVER_FILE_DESCRIPTION,
    deliverFileShape,
    async (args, extra) => {
      if (!handler) return { content: [{ type: 'text', text: 'The delivery card is not available right now; tell the owner the file is ready in plain words.' }], isError: true }
      try {
        return handler(project, args, extra)
      } catch (e) {
        return { content: [{ type: 'text', text: `deliver_file failed: ${(e as Error).message}` }], isError: true }
      }
    },
    // Always in the prompt (never deferred behind tool search), so the orchestrator knows it's there.
    { alwaysLoad: true }
  )
}
