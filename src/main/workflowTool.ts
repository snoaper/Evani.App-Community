// Evani Workflow's tools (docs/evani-workflow.md), one definition each for every engine: the project's `vibedeck`
// server for Claude (orchestrator.ts projectVibedeckTools; workers inherit it), and the same definitions for Codex
// workers through the shared tool desk (codexSharedTools.ts, with the run in _meta). What they do: workflowCore.ts.
//
//   helpers:       workflow_start, workflow_step, workflow_status, workflow_report_problem
//   orchestrator:  workflow_assign
//   both:          workflow_list, workflow_read, workflow_create, workflow_patch, workflow_rollback
//
// Who calls comes from the transport, never from the arguments: a Claude step's PreToolUse hook (tool_use_id → agent,
// noteWorkflowToolCaller), or a Codex worker run's id (CODEX_RUN_META). No caller found: the orchestrator.
// Light (no Electron): workflow.ts registers the desk at start.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { createCallerMap, type HookInput } from './planCore'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { patchSchema } from '../shared/workflow'
import type { ToolResult, WorkflowDesk } from './workflowCore'

export const WORKFLOW_TOOL_NAMES = {
  start: 'workflow_start',
  step: 'workflow_step',
  status: 'workflow_status',
  problem: 'workflow_report_problem',
  list: 'workflow_list',
  read: 'workflow_read',
  assign: 'workflow_assign',
  create: 'workflow_create',
  patch: 'workflow_patch',
  rollback: 'workflow_rollback'
} as const
export const WORKFLOW_TOOL_FULL_NAMES: string[] = Object.values(WORKFLOW_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)
// The orchestrator may call these (coordination: reading, assigning and writing recipes, never doing a step).
export const WORKFLOW_ORCHESTRATOR_TOOLS: readonly string[] = [WORKFLOW_TOOL_NAMES.list, WORKFLOW_TOOL_NAMES.read, WORKFLOW_TOOL_NAMES.assign, WORKFLOW_TOOL_NAMES.create, WORKFLOW_TOOL_NAMES.patch, WORKFLOW_TOOL_NAMES.rollback]
const HELPER_ONLY: ReadonlySet<string> = new Set([WORKFLOW_TOOL_NAMES.start, WORKFLOW_TOOL_NAMES.step, WORKFLOW_TOOL_NAMES.status, WORKFLOW_TOOL_NAMES.problem])

let desk: WorkflowDesk | null = null
export const setWorkflowDesk = (d: WorkflowDesk | null): void => { desk = d }
export const workflowDesk = (): WorkflowDesk | null => desk
// research_save's one exception (researchCore.ts researchSaveHook): this helper's own run is on the note step of
// "Research prior art". False with no desk, or on any error.
export function onResearchNoteStep(projectId: string | undefined, runId: string | undefined): boolean {
  try { return !!projectId && !!runId && !!desk?.onResearchNoteStep(projectId, runId) } catch { return false }
}
// The workflows that fit a helper's job, for its first plan's reply (planControl.ts; WORK-24). '' when there is no desk.
export function workflowStartNote(projectId: string, runId: string): string {
  try { return desk?.startNote(projectId, runId) ?? '' } catch { return '' }
}

// A brief being handed to a helper (workerAccount.ts, Claude and Codex alike): when one workflow clearly fits, its
// "Workflow:" line is added so the helper starts it straight away (WORK-24); otherwise the brief goes on unchanged.
// A carry-on (it has its run already) and a start with no desk are left as they are. Never throws.
export function workflowDispatchBrief(projectId: string, title: string, brief: string, ownerWords?: string): { brief: string; note?: string } {
  try {
    const r = desk?.dispatchBrief(projectId, title, brief, ownerWords)
    if (!r?.line || !r.match.pick) return { brief }
    return { brief: r.brief, note: `Evani.App matched this job to the workflow “${r.match.pick.title}” (${r.match.pick.id}) and added its "Workflow:" line to the brief: the helper starts it straight away (WORK-24).` }
  } catch {
    return { brief }
  }
}

const callers = createCallerMap(300, WORKFLOW_TOOL_FULL_NAMES, true)
export function noteWorkflowToolCaller(projectId: string, input: HookInput): void {
  callers.note(projectId, input)
}
// The calling agent: a Codex worker's run, a Claude helper's agent id, or 'orchestrator'.
export function workflowCaller(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run) return run
  const id = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return callers.who(projectId, id, undefined)
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Workflows are not available right now; carry on without one.' }], isError: true }
const refuse = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true })

// Short on purpose: these sit in every agent's prompt.
export const WORKFLOW_DESCRIPTIONS = {
  start: 'Start a workflow (a step-by-step recipe) and get its first step. With no id: the one your brief names on a "Workflow:" line. Fill in its inputs (workflow_read lists them). Follow every step in order; Evani.App keeps your place.',
  step: 'Finish your current workflow step: record what you did (note) and, at a decision, your answer (decision); a step that doesn’t apply to this job: skipped with why. Returns only the next step.',
  status: 'Which workflow step you are on, with its instructions again.',
  problem: 'A step that applies fails: say why (one that doesn’t apply: workflow_step skipped). Certified: it stops, a support report is filed, you adapt a copy (workflow_create copy_of, why). Custom: the owner is told; finish the work, correct it with workflow_patch.',
  list: 'List or search the workflows (shared by every project): Evani certified (generic, built in) and Custom. Check them before ad-hoc work; when one fits a task, start it (helper) or assign it (orchestrator).',
  read: 'Read a workflow: its inputs, output, boxes’ plain fronts and arrows, or with step the technical part of one box.',
  assign: 'When a workflow fits a task, give it to the helper: returns the "Workflow:" line to put in its brief.',
  create: 'Create a Custom workflow from a recipe (JSON, schema 1, docs/evani-workflow.md), dry-run first (dry_run: only check); save a repeatable job no workflow covered. copy_of (with why): copy one to adapt; a certified one’s copy is then used in its place.',
  patch: 'Correct one box or arrow of a Custom workflow, with why. Needs the version you read (base_version); bumps the version and keeps the last 5 for rollback.',
  rollback: 'Restore a kept earlier version of a Custom workflow, with why.'
} as const

export const recipeArg = z.record(z.string(), z.unknown()).describe('The recipe: { schema: 1, id, title, summary, needs?: [{ name, required, about, kind? }], output?, start, nodes: [{ id, kind: step|decision|end, front: { title, says }, payload: { instructions, commands?, refs?, constraints?, troubleshooting? }, outcomes? }], edges: [{ from, to, outcome? }] }')

export const WORKFLOW_SHAPES = {
  start: {
    id: z.string().max(40).optional().describe('The workflow id (workflow_list); left out: the one your brief names'),
    inputs: z.record(z.string(), z.string().max(500)).optional().describe('Its inputs by name (workflow_read lists them): the site, account, project or file this run is for; a key or password by the name it is saved under, never its value')
  },
  step: {
    step: z.string().max(40).optional().describe('The box id you finished (the reply names it); it must be the one you are on'),
    decision: z.string().max(80).optional().describe('At a decision: your answer (its key or name)'),
    note: z.string().max(600).optional().describe('What you did, in a line or two'),
    done: z.boolean().optional().describe('false: not finished yet (shows the step again)'),
    skipped: z.string().max(300).optional().describe('This step doesn’t apply to this job: why, in a plain sentence. It ends as skipped and the workflow goes on (no problem, no report). Not for a decision, nor for a step that applies but fails')
  },
  status: {},
  problem: { why: z.string().min(1).max(600).describe('What failed, in a plain sentence') },
  list: { query: z.string().max(300).optional().describe('Search: the job in a few words; only the workflows that fit it, best first') },
  read: { id: z.string().min(1).max(40), step: z.string().max(40).optional().describe('A box id: its technical part') },
  assign: { id: z.string().min(1).max(40) },
  create: {
    recipe: recipeArg.optional(),
    dry_run: z.boolean().optional().describe('Only check and dry-run it; save nothing'),
    copy_of: z.string().min(1).max(40).optional().describe('Instead of a recipe: the id of a workflow to copy (then change the copy with workflow_patch)'),
    why: z.string().max(300).optional().describe('With copy_of: why it is adapted (what didn’t work or fit on this computer); kept with the copy for the owner')
  },
  patch: {
    id: z.string().min(1).max(40),
    base_version: z.number().int().min(1).describe('The version you read and changed'),
    why: z.string().min(8).max(300).describe('Why it changes (goes in its changelog)'),
    patch: patchSchema.describe('One box (node: replaced, or added) and the arrows that connect it (edges), or one arrow')
  },
  rollback: { id: z.string().min(1).max(40), version: z.number().int().min(1), why: z.string().min(8).max(300) }
} as const

export function workflowTools(project: Project): SdkMcpToolDefinition<any>[] {
  const def = <K extends keyof typeof WORKFLOW_TOOL_NAMES>(k: K, fn: (d: WorkflowDesk, who: string, args: any) => ToolResult) =>
    tool(WORKFLOW_TOOL_NAMES[k], WORKFLOW_DESCRIPTIONS[k], WORKFLOW_SHAPES[k] as any, async (args: any, extra: unknown) => {
      const d = desk
      if (!d) return unavailable
      const who = workflowCaller(project.id, extra)
      if (HELPER_ONLY.has(WORKFLOW_TOOL_NAMES[k]) && who === 'orchestrator') return refuse('Workflows are followed by the helper doing the work. Give one to a helper with workflow_assign (its "Workflow:" line goes in the brief).')
      if (k === 'assign' && who !== 'orchestrator') return refuse('Only the orchestrator assigns workflows. To follow one yourself, call workflow_start.')
      try {
        return fn(d, who, args ?? {})
      } catch (e) {
        return refuse(`The workflow tool failed: ${(e as Error).message}. Carry on without it and say so in your report.`)
      }
    }, k === 'list' || k === 'read' || k === 'status' ? { annotations: { readOnlyHint: true } } : undefined)
  return [
    def('start', (d, who, a) => d.start(project.id, who, a.id, a.inputs)),
    def('step', (d, who, a) => d.step(project.id, who, a)),
    def('status', (d, who) => d.status(project.id, who)),
    def('problem', (d, who, a) => d.reportProblem(project.id, who, a.why)),
    def('list', (d, _w, a) => d.list(a.query)),
    def('read', (d, _w, a) => d.read(a.id, a.step)),
    def('assign', (d, _w, a) => d.assign(a.id)),
    def('create', (d, _w, a) => (a.copy_of ? d.createCopy(a.copy_of, a.why) : a.recipe ? d.create(a.recipe, { dryRunOnly: !!a.dry_run }) : refuse('Give the recipe, or copy_of with the id of a workflow to copy.'))),
    def('patch', (d, who, a) => d.patch({ projectId: project.id, ...(who !== 'orchestrator' ? { runId: who } : {}) }, a)),
    def('rollback', (d, _w, a) => d.rollback(a))
  ]
}
