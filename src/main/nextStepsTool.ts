// The orchestrator's Next steps tools, for each project's in-process `vibedeck`
// MCP server (orchestrator.ts); its workers inherit them. Schemas and handlers
// live in nextStepsToolCore.ts; nextsteps.ts registers the handlers here (with
// the store, the panel push and the review), so this file stays light and
// orchestrator.ts can import it without an import cycle (like askUserTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import {
  NEXT_STEPS_LIST_DESCRIPTION,
  NEXT_STEPS_REVIEW_DESCRIPTION,
  NEXT_STEPS_TOOL_NAMES,
  NEXT_STEPS_UPDATE_DESCRIPTION,
  nextStepsListShape,
  nextStepsReviewShape,
  nextStepsUpdateShape,
  type NextStepsToolHandlers
} from './nextStepsToolCore'

let handlers: NextStepsToolHandlers | null = null

export function setNextStepsToolHandlers(h: NextStepsToolHandlers): void {
  handlers = h
}

const unavailable = { content: [{ type: 'text' as const, text: 'Next steps are not available right now.' }], isError: true }

// Bound to this project: the tools never see or change another project's list.
export function nextStepsTools(project: Project): SdkMcpToolDefinition<any>[] {
  const always = { alwaysLoad: true } // in the prompt, never deferred behind tool search
  return [
    tool(NEXT_STEPS_TOOL_NAMES.list, NEXT_STEPS_LIST_DESCRIPTION, nextStepsListShape, async () => handlers?.list(project.id) ?? unavailable, always),
    tool(NEXT_STEPS_TOOL_NAMES.update, NEXT_STEPS_UPDATE_DESCRIPTION, nextStepsUpdateShape, async (args) => handlers?.update(project.id, args) ?? unavailable, always),
    tool(NEXT_STEPS_TOOL_NAMES.review, NEXT_STEPS_REVIEW_DESCRIPTION, nextStepsReviewShape, async () => (handlers ? handlers.review(project.id) : unavailable), always)
  ]
}
