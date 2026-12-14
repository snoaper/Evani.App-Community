// The egm tool for each project's in-process `vibedeck` MCP server (orchestrator.ts): EGM, the Evani Game Builder
// (the Evani Bible's TOOL-36). What it does lives in egmToolsCore.ts; its wiring (the job's tick, My items, the 3D
// makers, the chat) in egmDesk.ts, which registers itself here (setEgmDesk). This file stays light so orchestrator.ts can
// import it without pulling in the chat (import cycles), like generateImageTool.ts.
//
// Always listed (so a helper learns why when it can't be used), and refused in plain words unless the job that calls it
// has EGM ticked: with EGM off it does nothing at all.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { EGM_ACTIONS, EGM_DESCRIPTION, EGM_TOOL, EGM_TOOL_FULL_NAME, type ToolResult } from './egmToolsCore'

export { EGM_TOOL_FULL_NAME }

export interface EgmDesk {
  run(projectId: string, args: unknown, extra: unknown, signal?: AbortSignal): Promise<ToolResult>
}

let desk: EgmDesk | null = null
export function setEgmDesk(d: EgmDesk | null): void {
  desk = d
}

const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}

export function egmTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      EGM_TOOL,
      EGM_DESCRIPTION,
      {
        action: z.enum(EGM_ACTIONS).describe('toolkit: the guide and the toolkit command. add_item: keep one asset as its own My item. make_model: the optional 3D step for one asset.'),
        spec: z.string().optional().describe('add_item and make_model: the game spec in this project, egm/<game>/spec.json.'),
        asset: z.string().optional().describe('add_item and make_model: the asset’s id in the spec.')
      },
      async (args, extra) => {
        if (!desk) return { content: [{ type: 'text', text: 'EGM isn’t available right now.' }], isError: true }
        try {
          return await desk.run(project.id, args, extra, signalOf(extra))
        } catch (e) {
          return { content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true }
        }
      },
      { annotations: { title: 'EGM, the Evani Game Builder', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
    )
  ]
}
