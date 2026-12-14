// Evani.Collaborate's agent tools on each project's in-process `vibedeck` MCP server (orchestrator.ts);
// workers inherit them. Schemas and wording: collabToolCore.ts. collab.ts gives them the service, so
// this file stays light and orchestrator.ts can import it without an import cycle (like nextStepsTool.ts).
// Closed while the Labs switch is off or the tab is hidden (src/shared/tabTools.ts: collab_*).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { COLLAB_DESCRIPTIONS, COLLAB_TOOL_NAMES, asResult, collabCall, collabShapes, type CollabToolHandlers } from './collabToolCore'

let handlers: CollabToolHandlers | null = null
export function setCollabToolHandlers(h: CollabToolHandlers): void {
  handlers = h
}

const unavailable = asResult({ ok: false, why: 'Evani.Collaborate isn’t available right now.' })

export function collabTools(project: Project): SdkMcpToolDefinition<any>[] {
  return (Object.keys(COLLAB_TOOL_NAMES) as (keyof typeof COLLAB_TOOL_NAMES)[]).map((k) =>
    tool(COLLAB_TOOL_NAMES[k], COLLAB_DESCRIPTIONS[k], collabShapes[k] as any, async (args: any, extra: any) => {
      if (!handlers) return unavailable
      try {
        if (args?.agent) handlers.seen?.(project.id, args.agent, extra?._meta?.['claudecode/toolUseId'])
      } catch {
        /* remembering the caller never stops the tool */
      }
      return asResult(await collabCall(handlers, project.id, k, args).catch((e) => ({ ok: false, why: e instanceof Error ? e.message : String(e) })))
    })
  )
}
