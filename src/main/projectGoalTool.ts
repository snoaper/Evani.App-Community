// The orchestrator's project_goal tool, on each project's in-process `vibedeck`
// MCP server (orchestrator.ts): reads the project's goal (src/shared/projectGoal.ts)
// as saved now. Read only: the orchestrator may suggest a goal with ask_user,
// but only you set it (Threads tab or the project's right-click menu).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { GOAL_TOOL_DESCRIPTION, GOAL_TOOL_NAME, goalOf, goalToolText } from '../shared/projectGoal'
import { getState } from './store'

export function projectGoalTool(project: Project): SdkMcpToolDefinition<any> {
  return tool(GOAL_TOOL_NAME, GOAL_TOOL_DESCRIPTION, {}, async () => {
    const live = getState().projects.find((p) => p.id === project.id) ?? project
    return { content: [{ type: 'text' as const, text: goalToolText(goalOf(live)) }] }
  })
}
