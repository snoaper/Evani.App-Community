// The design_access_status tool for each project's in-process `vibedeck` MCP server (orchestrator.ts);
// workers inherit it. Every Claude account's sign-in and Claude Design permission, as status values
// only (designAccessCore.ts). design.ts registers the desk (it knows the accounts); this file stays
// light so orchestrator.ts can import it without an import cycle (like resourceTool.ts). It only
// reads: it never needs the user's permission and never touches a credential's value.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { DESIGN_ACCESS_DESCRIPTION, DESIGN_ACCESS_TOOL_NAME, formatDesignAccess, type AccountDesignAccess } from './designAccessCore'

export interface DesignAccessDesk {
  list(projectId?: string): AccountDesignAccess[]
}

let desk: DesignAccessDesk | null = null
export function setDesignAccessDesk(d: DesignAccessDesk | null): void {
  desk = d
}

export function designAccessTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      DESIGN_ACCESS_TOOL_NAME,
      DESIGN_ACCESS_DESCRIPTION,
      {},
      async () => {
        if (!desk) return { content: [{ type: 'text' as const, text: 'The Claude Design permission check is not available right now.' }] }
        try {
          return { content: [{ type: 'text' as const, text: formatDesignAccess(desk.list(project.id)) }] }
        } catch {
          // Never echo the error: it could name a file. Status only.
          return { content: [{ type: 'text' as const, text: 'The Claude Design permission check failed just now. Try again in a moment.' }], isError: true }
        }
      },
      { annotations: { readOnlyHint: true, title: 'Claude Design permission per account' } }
    )
  ]
}
