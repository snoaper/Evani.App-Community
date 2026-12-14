// Stage 6 T6: hand_off, a helper's one call for a step its model can't do (docs/refactor/stage6-tools.md 4.6, MODELS-051).
// One definition on every engine: the Claude Code `vibedeck` server (Claude, Evani Cloud, models of the owner's own) and
// the OpenAI helpers' endpoint (its shared desk serves these very definitions). Offered while tools.capabilities is on.
// Not offer_handoff (handoffTool.ts), which sends the owner's message to another project. The work: capabilityStart.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { handOff } from './capabilityStart'
import { capabilitiesOn } from './capabilityMode'

export const HAND_OFF_TOOL_NAME = 'hand_off'
// On the no-card list (orchestrator.ts allowedVibedeckTools): a coordinate tool, it raises no Allow card.
export const HAND_OFF_TOOL_FULL_NAMES: readonly string[] = [`mcp__vibedeck__${HAND_OFF_TOOL_NAME}`]
export const HAND_OFF_DESCRIPTION =
  'Hand one step of your task to a model that can do it, when your model can’t: it needs to see a picture you can’t, Claude in Chrome, a Claude Code plugin, or an Evani.App tool your tool set doesn’t have. ' +
  'Evani.App starts that step as a new task in this same job on the nearest model that can, notes it on the job, and tells the orchestrator; you carry on with the rest of your task (don’t do that step yourself) and mention the hand-off in your report. ' +
  'needs: the tool or ability, in plain words (e.g. "Claude in Chrome", "pictures", "evani_publish"). step: what to do, in plain words, so a new helper can do it alone. details: anything it must know (file paths, what you found). ' +
  'Use it instead of writing that a step is blocked; never for something you can do yourself.'

export function handOffStepTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!capabilitiesOn()) return []
  return [
    tool(
      HAND_OFF_TOOL_NAME,
      HAND_OFF_DESCRIPTION,
      {
        needs: z.string().describe('What the step needs that your model lacks: a tool name or an ability (e.g. "Claude in Chrome", "pictures").'),
        step: z.string().describe('The step to hand over, in plain words, complete enough for a new helper to do it alone.'),
        details: z.string().optional().describe('Anything the new helper must know: file paths, what you found, where to report.')
      },
      async (args, extra) => handOff(project.id, args, extra)
    )
  ]
}
