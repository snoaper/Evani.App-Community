// The milestone plan tools' definitions (submit_plan, plan_update), for each
// orchestrator's in-process `vibedeck` MCP server (orchestrator.ts). Workers
// inherit them (they have no tools list). Codex uses the same definitions via
// deviceMcpHttpCore.ts and the same handler via planForRun. What they do lives in planControl.ts,
// which registers itself here; this file stays light (no import cycles), like
// askUserTool.ts.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { planToolDefs, type ToolResult } from './planCore'
import { codexRunOf } from './toolCallIdentity'

// Stage 5 S6: whether living plans are on (jobs.plans), set by src/main/jobPlans.ts, so this light file reads no
// switch file itself (no Electron import here: like askUserTool.ts).
let living: () => boolean = () => false
export function setPlanToolsLiving(fn: () => boolean): void {
  living = fn
}

type PlanHandler = (projectId: string, which: 'submit' | 'update', args: unknown, extra: unknown, who?: string) => ToolResult

let handler: PlanHandler | null = null

export function setPlanHandler(h: PlanHandler): void {
  handler = h
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Plans are not available right now; carry on.' }] }

// Codex has no Claude hook metadata. Its authenticated token supplies the run id;
// never take it from tool arguments or fall back to the orchestrator's plan.
export function planForRun(projectId: string, runId: string, which: 'submit' | 'update', args: unknown): ToolResult {
  return handler ? handler(projectId, which, args, undefined, runId) : unavailable
}

export function planTools(project: Project): SdkMcpToolDefinition<any>[] {
  // Inherited by workers, which plan first. Parent calls are refused by both
  // runtime dispatch and the handler's trusted caller check.
  const always = { alwaysLoad: true }
  // Stage 5 S6: living plans while jobs.plans is on (a re-plan with a reason; no "blocked" step state).
  return planToolDefs(living()).map(({ which, name, description, shape }) =>
    tool(name, description, shape as any, async (args, extra) => (handler ? handler(project.id, which, args, extra, codexRunOf(extra)) : unavailable), always)
  )
}
