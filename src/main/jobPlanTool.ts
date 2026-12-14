// The orchestrator's job_plan (Stage 5 S6, docs/refactor/stage5-job-core.md 6) for each project's in-process `vibedeck`
// MCP server (orchestrator.ts): offered while jobs.plans is on (the tool list's `job_plan`, planned until then). What it
// does lives in jobPlans.ts (the desk: jobPlansCore.ts; the rules: src/shared/jobPlans.ts), which registers itself
// here; this file stays light so orchestrator.ts can import it without an import cycle (like threadRepairTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { plansOn } from './jobPlansMode'
import { CHANGE_KINDS, JOB_PLAN_DESCRIPTION, JOB_PLAN_NAME, OWNER_TOUCHES, type JobPlanArgs } from '../shared/jobPlans'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
type Handler = (projectId: string, args: JobPlanArgs) => { text: string; isError: boolean }

// Runs with no Allow card (orchestrator.ts allowedVibedeckTools): it only records on the job's own timeline; a change that
// needs the owner waits for their decision card (owner_ok), never this tool's own.
export const JOB_PLAN_FULL_NAME = `mcp__vibedeck__${JOB_PLAN_NAME}`

let handler: Handler | null = null
export function setJobPlanHandler(h: Handler | null): void { handler = h }

const ref = z.string().min(1).max(200)
const after = z.array(ref).max(10).optional().describe('The tasks it starts after (T1, or a title)')
const criteria = z.array(z.string().min(1).max(300)).max(20).optional().describe('Its own acceptance criteria, one plain line each')
export const jobPlanShape = {
  job: z.string().min(1).max(200).describe('The job: its number (J12, list_threads shows it), or a thread of it'),
  tasks: z
    .array(z.object({
      title: z.string().max(200).optional().describe('A new task: a few plain words'),
      task: z.string().max(60).optional().describe('An existing task to keep in this place (T1); with title, its new title'),
      after,
      criteria
    }))
    .max(30)
    .optional()
    .describe('The plan, in order: to lay it out (or, with a reason, a whole new plan)'),
  changes: z
    .array(z.object({
      do: z.enum(CHANGE_KINDS),
      task: z.string().max(60).optional().describe('The task it changes (T2): for drop, replace, split and edit'),
      title: z.string().max(200).optional().describe('add, replace: the new task; edit: its new title'),
      titles: z.array(z.string().min(1).max(200)).max(7).optional().describe('split: the new tasks'),
      order: z.array(ref).max(30).optional().describe('reorder: the tasks in their new order'),
      after,
      criteria
    }))
    .max(30)
    .optional()
    .describe('Changes to the plan: add, drop, replace, split, reorder or edit tasks'),
  reason: z.string().max(300).optional().describe('Why, in one plain line: needed for every change (it goes on the job’s timeline)'),
  changes_what_you_get: z.boolean().optional().describe('The change alters what the user gets: needs their answered decision card first (owner_ok)'),
  touches: z.array(z.enum(OWNER_TOUCHES)).max(5).optional().describe('It spends money, publishes, installs, deletes or uses a key: needs their answered decision card first (owner_ok)'),
  owner_ok: z.string().max(200).optional().describe('The id of the user’s answered decision card (ask_user) that said yes to this change'),
  owner_asked: z.boolean().optional().describe('The user’s own message in this turn asked for this change: Evani.App files that message under this job, as their change')
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Job plans are not available right now; carry on and say the change in your report.' }], isError: true }

export function jobPlanTools(project: Project): SdkMcpToolDefinition<any>[] {
  if (!plansOn()) return []
  return [
    tool(JOB_PLAN_NAME, JOB_PLAN_DESCRIPTION, jobPlanShape, async (a) => {
      if (!handler) return unavailable
      const r = handler(project.id, a as JobPlanArgs)
      return { content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) }
    })
  ]
}
