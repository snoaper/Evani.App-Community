// The resource_check tool, for each project's in-process `vibedeck` MCP server (orchestrator.ts):
// how much of this PC is free before a worker starts heavy work. What it does lives in
// resourceCheckCore.ts and resourceGuard.ts, which registers itself here; this file stays
// light so orchestrator.ts can import it without an import cycle (like threadTidyTool.ts).
// It only reads: it never needs the user's permission.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { RESOURCE_TOOL_NAME } from '../shared/resourceBudget'
import { RESOURCE_TOOL_DESCRIPTION, type MachineSample } from './resourceCheckCore'

export interface ResourceDesk {
  check(): Promise<string>
  /** The raw reading (kept a few seconds), for code that decides by itself, e.g. the video clip queue. */
  machine?(): Promise<MachineSample>
  /** The owner's budget in percent (default 70). */
  budget?(): number
}

/** The current desk, for in-app callers (localGenerators.ts); null until resourceGuard.ts registers it. */
export const resourceDesk = (): ResourceDesk | null => desk

let desk: ResourceDesk | null = null
export function setResourceDesk(d: ResourceDesk | null): void {
  desk = d
}

export function resourceTools(): SdkMcpToolDefinition<any>[] {
  return [
    tool(RESOURCE_TOOL_NAME, RESOURCE_TOOL_DESCRIPTION, {}, async () => {
      if (!desk) return { content: [{ type: 'text' as const, text: 'The computer check is not available right now. Be careful with heavy work, and ask the owner first if unsure.' }] }
      try {
        return { content: [{ type: 'text' as const, text: await desk.check() }] }
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `The computer check failed (${(e as Error).message}). Be careful with heavy work, and ask the owner first if unsure.` }], isError: true }
      }
    })
  ]
}
