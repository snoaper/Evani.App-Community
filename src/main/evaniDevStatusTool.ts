// The evani_dev_tab_status tool for each project's in-process `vibedeck` MCP server (orchestrator.ts);
// workers inherit it. What it does lives in evaniDevStatusCore.ts; evaniDev.ts registers the desk
// (the tab's state and picture) here. This file stays light so orchestrator.ts can import it
// without an import cycle (like resourceTool.ts). It reads; only start: true starts the local engine
// in the background (stopped again when unused), so it never needs permission.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { DEV_STATUS_DESCRIPTION, DEV_STATUS_TOOL_NAME, devStatusShape, runDevStatus, type DevStatusDesk } from './evaniDevStatusCore'
import { getState } from './store'

let desk: DevStatusDesk | null = null
export function setDevStatusDesk(d: DevStatusDesk | null): void {
  desk = d
}

export function devStatusTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      DEV_STATUS_TOOL_NAME,
      DEV_STATUS_DESCRIPTION,
      devStatusShape,
      async (args) => runDevStatus({ desk, args, caller: project.id, projects: getState().projects, now: Date.now }),
      { annotations: { readOnlyHint: false, title: 'Evani.dev tab status' } }
    )
  ]
}
