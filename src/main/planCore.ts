// The milestone plan tools (submit_plan, plan_update) and how a plan follows its
// agent's life, as plain logic (tests/milestones.test.mjs). The plan itself,
// its shapes and what the bar shows: src/shared/milestones.ts. Wiring to the
// real hooks and threads: planControl.ts.

import { z } from 'zod'
import { unfinishedPlan } from '../shared/workerEnd'
import { MILESTONE_TYPES, PLAN_MAX, PLAN_MIN, PLAN_TOOL_NAMES, applyPlanUpdate, parsePlan, type MilestonePlan, type ParentPlanRetirementReason, type RetiredOrchestratorPlan } from '../shared/milestones'
import { PLAN_UPDATE_DESCRIPTION_LIVING, SUBMIT_PLAN_DESCRIPTION_LIVING, replanOf } from '../shared/jobPlans'

export const PLAN_TOOL_FULL_NAMES = {
  submit: `mcp__vibedeck__${PLAN_TOOL_NAMES.submit}`,
  update: `mcp__vibedeck__${PLAN_TOOL_NAMES.update}`
} as const
export const PLAN_TOOL_LIST: string[] = [PLAN_TOOL_FULL_NAMES.submit, PLAN_TOOL_FULL_NAMES.update]

// Short on purpose: these sit in every agent's prompt.
export const SUBMIT_PLAN_DESCRIPTION = `Plan your own work on your thread: ${PLAN_MIN}-${PLAN_MAX} milestones. Workers: call first. Only workers use milestone plans. Direct project work needs no plan tool.`
export const PLAN_UPDATE_DESCRIPTION = 'Mark milestone `step` (from 1) done, active, blocked (give why) or skipped. Only at milestone boundaries.'

export const submitPlanShape = {
  milestones: z.array(z.object({ type: z.enum(MILESTONE_TYPES), label: z.string().describe('a few plain words') })),
  independent: z.boolean().optional().describe('Legacy saved-plan compatibility only; this never permits an orchestrator to create a plan.')
}
export const planUpdateShape = {
  step: z.number().int(),
  state: z.enum(['done', 'active', 'blocked', 'skipped']),
  why: z.string().optional().describe('blocked only: why, in plain words. Held for later by the user or orchestrator: start with "on hold:"'),
  waiting_for: z.string().optional().describe('blocked only, when it just waits for other running work: that thread\'s title or id')
}

// Stage 5 S6 (jobs.plans on): living plans. submit_plan takes a reason for a re-plan (finished milestones stay
// finished); plan_update offers no "blocked" state (design 6): done, active or skipped. Its state is a plain string so an
// older prompt that still sends "blocked" reaches the handler (read as the orchestrator helping, planControl.ts) instead
// of failing the call.
export const submitPlanShapeLiving = {
  milestones: submitPlanShape.milestones,
  reason: z.string().max(300).optional().describe('When you change your plan: one plain line on why (it goes on the job’s timeline). Not needed for your first plan.')
}
export const planUpdateShapeLiving = {
  step: z.number().int(),
  state: z.string().describe('done, active or skipped')
}

// One definition for the Claude SDK and Codex's HTTP endpoint. Each transport
// adapts the schema, but the name, description and input always come from here.
export const PLAN_TOOLS = [
  { which: 'submit', name: PLAN_TOOL_NAMES.submit, description: SUBMIT_PLAN_DESCRIPTION, shape: submitPlanShape },
  { which: 'update', name: PLAN_TOOL_NAMES.update, description: PLAN_UPDATE_DESCRIPTION, shape: planUpdateShape }
] as const
export const PLAN_TOOLS_LIVING = [
  { which: 'submit', name: PLAN_TOOL_NAMES.submit, description: SUBMIT_PLAN_DESCRIPTION_LIVING, shape: submitPlanShapeLiving },
  { which: 'update', name: PLAN_TOOL_NAMES.update, description: PLAN_UPDATE_DESCRIPTION_LIVING, shape: planUpdateShapeLiving }
] as const
// The plan tools as offered now: living plans while jobs.plans is on, today's otherwise.
export const planToolDefs = (living: boolean) => (living ? PLAN_TOOLS_LIVING : PLAN_TOOLS)

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

// ---- Who called: tool_use id -> agent, from the PreToolUse hook (as ask_user does) ----
// Claude Code passes in-process MCP tools the call's tool_use id (_meta
// "claudecode/toolUseId"); the PreToolUse hook just before says whose call it is.

export interface HookInput {
  tool_name?: string
  tool_use_id?: string
  agent_id?: string
  tool_input?: unknown
}

export function createCallerMap(max = 200, tools: readonly string[] = PLAN_TOOL_LIST, requireId = false) {
  const callers = new Map<string, { projectId: string; agentId: string; input: string }>()
  return {
    note(projectId: string, input: HookInput): void {
      if (!input?.tool_use_id || !tools.includes(String(input.tool_name))) return
      callers.set(String(input.tool_use_id), { projectId, agentId: input.agent_id || 'orchestrator', input: JSON.stringify(input.tool_input ?? {}) })
      while (callers.size > max) callers.delete(callers.keys().next().value!)
    },
    // The agent behind a call, and whether it was found by the call's own id (sure) rather than by matching its input.
    which(projectId: string, toolUseId: string | undefined, args: unknown): { who: string; sure: boolean } {
      const byId = toolUseId ? callers.get(toolUseId) : undefined
      if (byId && byId.projectId === projectId) {
        callers.delete(toolUseId!)
        return { who: byId.agentId, sure: true }
      }
      return { who: this.who(projectId, undefined, args), sure: false }
    },
    // The agent behind a call; with no id, the latest call in the project with the same input.
    who(projectId: string, toolUseId: string | undefined, args: unknown): string {
      const byId = toolUseId ? callers.get(toolUseId) : undefined
      if (byId && byId.projectId === projectId) {
        callers.delete(toolUseId!)
        return byId.agentId
      }
      // Progress ownership must never be inferred from matching agent-supplied
      // arguments: concurrent calls can have identical inputs.
      if (requireId) return 'orchestrator'
      const wanted = JSON.stringify(args ?? {})
      const match = [...callers.entries()].reverse().find(([, c]) => c.projectId === projectId && c.input === wanted)
      if (match) {
        callers.delete(match[0])
        return match[1].agentId
      }
      return 'orchestrator'
    },
    size: () => callers.size
  }
}

// ---- A call: the new plan, or a short reason to fix ----

// `living` (Stage 5 S6, jobs.plans on): a submit while it already has a plan is a re-plan: its finished milestones stay
// finished (by label; finished ones it leaves out stay in front) and its reason is kept (replan). Off: a new plan
// starts over, as today.
export function planCall(which: 'submit' | 'update', current: MilestonePlan | undefined, args: unknown, now: number, o: { living?: boolean } = {}): { plan?: MilestonePlan; result: ToolResult; replan?: { offset: number; kept: number; why: string; same: boolean } } {
  const r = which === 'submit' ? parsePlan(args, now) : applyPlanUpdate(current, args, now)
  if (!r.ok) return { result: { content: [{ type: 'text', text: `Not shown: ${r.error}` }], isError: true } }
  if (o.living && which === 'submit' && current?.milestones?.length) {
    const why = String((args as { reason?: unknown } | null)?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const re = replanOf(current, r.plan, why, now)
    const text = re.same ? 'Plan unchanged.' : `Plan changed${re.kept ? `: ${re.kept} finished milestone${re.kept === 1 ? '' : 's'} kept` : ''}.${why ? '' : ' Next time give a reason: one plain line on why (it goes on the job’s timeline).'}`
    return { plan: re.plan, result: { content: [{ type: 'text', text }] }, replan: { offset: re.offset, kept: re.kept, why, same: re.same } }
  }
  return { plan: r.plan, result: { content: [{ type: 'text', text: which === 'submit' ? 'Plan shown.' : 'Updated.' }] } }
}

// ---- A worker marks a step blocked (event-driven, zero tokens) ----
// planControl.ts calls emitStepBlocked just before the blocked plan is saved, so the listener
// (threadRepair.ts: the orchestrator-first recovery desk) has put the thread's recovery record
// in place by the time the window first sees the step: it shows "being fixed", never a flash of
// blocked. A listener that throws never stops the plan from being saved.

export interface StepBlocked {
  projectId: string
  runId: string
  step: number // from 1, in the saved plan
  label: string
  why: string // the worker's own words ('' when it gave none)
  plan: MilestonePlan // the plan with the step blocked, about to be saved
}

type StepBlockedListener = (e: StepBlocked) => void
const stepBlockedListeners: StepBlockedListener[] = []

export function onStepBlocked(fn: StepBlockedListener): () => void {
  stepBlockedListeners.push(fn)
  return () => {
    const i = stepBlockedListeners.indexOf(fn)
    if (i >= 0) stepBlockedListeners.splice(i, 1)
  }
}

export function emitStepBlocked(e: StepBlocked): void {
  for (const fn of [...stepBlockedListeners]) {
    try {
      fn(e)
    } catch {
      // Best effort: the plan is still saved and the sweep still sees the thread.
    }
  }
}

// The step a plan change newly blocks (null: none). Only a step that wasn't blocked before.
export function newlyBlocked(before: MilestonePlan | undefined, after: MilestonePlan | undefined): { step: number; label: string; why: string } | null {
  const i = after?.milestones.findIndex((m, j) => m.state === 'blocked' && before?.milestones[j]?.state !== 'blocked') ?? -1
  if (!after || i < 0) return null
  const m = after.milestones[i]
  return { step: i + 1, label: m.label, why: m.why ?? '' }
}

// ---- A fresh worker carrying on a thread (src/shared/threadChain.ts) ----
// It starts with the plan of the worker before it, so the bar doesn't drop to 0. If it
// submits its own plan, the two are merged (src/shared/planCarry.ts mergeCarriedPlan).

// The plan a carrying-on worker starts with: the one before it, still open.
export function carriedPlan(plan: MilestonePlan | undefined): MilestonePlan | undefined {
  if (!plan?.milestones?.length) return undefined
  const { outcome: _, ...rest } = plan
  return { ...rest, milestones: plan.milestones.map((m) => ({ ...m })) }
}

// ---- How a plan follows its agent (hook events only; no model calls) ----

export interface RunLike {
  id: string
  startedAt?: number
  plan?: MilestonePlan
  endedAt?: number
  paused?: boolean
}

export interface ActivityLike {
  runs: RunLike[]
  orchestratorPlan?: MilestonePlan
  retiredOrchestratorPlans?: RetiredOrchestratorPlan[]
}

export interface PlanChange {
  agentId: string // 'orchestrator' or a worker's agent id
  plan: MilestonePlan | undefined
  retirementReason?: ParentPlanRetirementReason
}

// The plan's persisted identity and milestone states are retained verbatim; no
// Stop/result/worker handoff is proof that its release milestones succeeded.
// This never changes worker execution, the conversation or current chat status.
export function retireParentPlan(a: ActivityLike, reason: ParentPlanRetirementReason, now: number): boolean {
  const plan = a.orchestratorPlan
  if (!plan) return false
  ;(a.retiredOrchestratorPlans ??= []).push({ plan: { ...plan, milestones: plan.milestones.map((m) => ({ ...m })) }, retiredAt: now, reason })
  delete a.orchestratorPlan
  return true
}

// Called only after a worker has really started. Retire a superseded parent plan,
// without completing it or changing the worker's plan. A newer parent plan is not
// the plan that was handed off while this worker was starting.
export function delegatedPlanChanges(agentId: string, a: ActivityLike): PlanChange[] {
  const run = a.runs.find((r) => r.id === agentId)
  const plan = a.orchestratorPlan
  if (!run || run.endedAt || run.paused || !plan || plan.outcome) return []
  if (run.startedAt !== undefined && plan.at > run.startedAt) return []
  return [{ agentId: 'orchestrator', plan: undefined }]
}

// Its first blocked step is the one it's on again (the rest stay as they were; nothing is removed).
export function unblockPlan(plan: MilestonePlan): MilestonePlan {
  const i = plan.milestones.findIndex((m) => m.state === 'blocked')
  if (i < 0) return plan
  const milestones = plan.milestones.map((m, j) => {
    if (j !== i) return { ...m, ...(m.state === 'active' ? { state: 'todo' as const } : {}) }
    const { why: _, ...rest } = m
    return { ...rest, state: 'active' as const }
  })
  return { ...plan, milestones }
}

// After a hook event has been applied to the threads (activity.ts):
//   SubagentStop      a worker finished by itself: its plan settles as done
//   SubagentStart     a finished worker carries on (resumed): unsettled again
//   Stop              retire legacy parent execution, even if unrelated workers continue
//   UserPromptSubmit  a new request cannot adopt an unfinished legacy parent plan
// A worker you stopped (or cut off by a restart) gets no SubagentStop, so its
// plan stays unsettled and shows where it stopped.
export function lifecycleChanges(event: string, agentId: string, a: ActivityLike, delegationPending = false): PlanChange[] {
  if (event === 'SubagentStop') {
    const run = a.runs.find((r) => r.id === agentId)
    if (run?.plan && run.endedAt && !run.paused) {
      if (unfinishedPlan(run.plan).length) return run.plan.outcome ? [{ agentId, plan: { ...run.plan, outcome: undefined } }] : []
      if (run.plan.outcome !== 'done') return [{ agentId, plan: { ...run.plan, outcome: 'done' } }]
    }
  } else if (event === 'SubagentStart') {
    const run = a.runs.find((r) => r.id === agentId)
    const changes = delegationPending ? [] : delegatedPlanChanges(agentId, a)
    // Carrying on is the fix for a blocked step (the orchestrator's repair, or your reply):
    // it is the one being worked on again. If it is still stuck, the worker marks it again.
    const blocked = !run?.endedAt && run?.plan?.milestones.some((m) => m.state === 'blocked')
    if (run?.plan && (run.plan.outcome || blocked)) {
      const { outcome: _, ...rest } = run.plan
      const plan = blocked ? unblockPlan(rest) : rest
      changes.push({ agentId, plan })
    }
    return changes
  } else if (event === 'Stop' && agentId === 'orchestrator') {
    if (a.orchestratorPlan) return [{ agentId, plan: undefined, retirementReason: 'turn-ended' }]
  } else if (event === 'UserPromptSubmit' && agentId === 'orchestrator') {
    if (a.orchestratorPlan) return [{ agentId, plan: undefined, retirementReason: 'new-turn' }]
  }
  return []
}
