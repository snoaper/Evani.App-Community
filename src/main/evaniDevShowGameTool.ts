// The evani_dev_show_game tool for each project's in-process `vibedeck` MCP server (orchestrator.ts);
// workers inherit it. What it does lives in evaniDevShowGameCore.ts; evaniDev.ts registers the desk.
// Light on purpose (like evaniDevStatusTool.ts), so orchestrator.ts can import it without a cycle.
// It is not one of the Evani.dev tab's own tools (shared/tabTools.ts): with the tab hidden it still
// answers, to say so and offer request_tab or the browser, and it never shows the tab itself.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { SHOW_GAME_DESCRIPTION, SHOW_GAME_TOOL_NAME, runShowGame, showGameShape, type ShowGameDesk } from './evaniDevShowGameCore'

let desk: ShowGameDesk | null = null
export function setShowGameDesk(d: ShowGameDesk | null): void {
  desk = d
}

export function showGameTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(SHOW_GAME_TOOL_NAME, SHOW_GAME_DESCRIPTION, showGameShape, async (args) => runShowGame({ desk, args, caller: project.id }), {
      annotations: { readOnlyHint: false, title: 'Load a game in the Evani.dev tab' }
    })
  ]
}
