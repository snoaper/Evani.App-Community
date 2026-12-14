// Wires the milestone plan tools (planTool.ts; logic in planCore.ts and
// src/shared/milestones.ts) to the real threads: a call is put on its own
// agent's thread (the PreToolUse hook says whose call it is), saved with the
// thread (activity.ts) and sent to the window straight away; hook events then
// settle it (a worker finished, the orchestrator's turn ended). No model calls.

import type { AgentRun } from '../shared/types'
import { findProject } from './store'
import { getActivity, handleHook, onHookEvent, setPlan, setStepHint, updateExternalRun } from './activity'
import { addinToolResultHook, onToolResult } from './addinHooks'
import { setPlanHandler } from './planTool'
import { milestonePhase } from '../shared/milestones'
import { createStepTracker, isTaskTool } from '../shared/stepHint'
import { mergeCarriedPlan, remapHandover, shiftStep } from '../shared/planCarry'
import { threadOf } from '../shared/threadChain'
import { createCallerMap, emitStepBlocked, lifecycleChanges, newlyBlocked, planCall, type ToolResult } from './planCore'
import { DELEGATION_REQUIRED } from './orchestratorExecutionCore'
import { setParentPlanSessionHandler } from './planSessionCore'
import { matchWaitTarget, type WaitingFor } from '../shared/dependencyWait'
import { classifyBlock } from '../shared/stepBlock'
import { CHECK_TIMEOUT_NOT_BLOCKED, checkTimeoutOnly } from '../shared/checkTimeout'
import { stepIsWait, waitsChangedSoon } from './jobWaitsHook'
import { plansMode } from './jobPlansMode'
import { askOrchestratorAs } from './askOrchestratorTool'
import { blockedAnswer, blockedRequest, replanText } from '../shared/jobPlans'
import { parsePlan, type MilestonePlan } from '../shared/milestones'
import { noteReplan, stepNamesWait } from './jobPlansHook'
import { workflowStartNote } from './workflowTool'

const callers = createCallerMap(200, undefined, true)

// What each agent is on right now, from its own task list when its session has one
// (TaskCreate, TaskUpdate, TodoWrite; src/shared/stepHint.ts). A hint for the bar only.
const steps = createStepTracker()
const stepKey = (projectId: string, agentId: string) => `${projectId}:${agentId}`

// Codex has runtime status events rather than SDK UserPromptSubmit/Stop hooks.
// All engines also reach these boundaries on cancellation, failure or closure.
// Connection alone is not ownership of a legacy execution plan.
setParentPlanSessionHandler((projectId, reason) => {
  if (getActivity(projectId).orchestratorPlan) setPlan(projectId, 'orchestrator', undefined, reason)
  steps.clear(stepKey(projectId, 'orchestrator'))
  setStepHint(projectId, 'orchestrator', undefined)
})

onHookEvent((project, event, activity, input) => {
  if (event === 'PreToolUse') return callers.note(project.id, input)
  const agentId = input?.agent_id || 'orchestrator'
  for (const change of lifecycleChanges(event, agentId, activity, input?.delegation_pending === true)) {
    setPlan(project.id, change.agentId, change.plan, change.retirementReason)
    if (!change.plan) {
      steps.clear(stepKey(project.id, change.agentId))
      setStepHint(project.id, change.agentId, undefined)
    }
  }
  // A worker's thread, or the orchestrator's turn, ended (or a new request began): its hint goes with it.
  if (event === 'SubagentStop' || (agentId === 'orchestrator' && (event === 'Stop' || event === 'UserPromptSubmit'))) {
    steps.clear(stepKey(project.id, agentId))
    setStepHint(project.id, agentId, undefined)
  }
})

// Every step's result, from the PostToolUse hook (addinHooks.ts). No model calls.
onToolResult((project, input) => {
  if (!isTaskTool(input?.tool_name)) return
  const agentId = input.agent_id || 'orchestrator'
  if (agentId === 'orchestrator') return
  const plan = planOf(project.id, agentId)
  const hint = steps.event(stepKey(project.id, agentId), { tool: input.tool_name, input: input.tool_input, response: input.tool_response }, plan ? milestonePhase(plan) : '')
  setStepHint(project.id, agentId, hint)
})

function planOf(projectId: string, agentId: string) {
  const a = getActivity(projectId)
  return agentId === 'orchestrator' ? a.orchestratorPlan : a.runs.find((r) => r.id === agentId)?.plan
}

function handle(projectId: string, which: 'submit' | 'update', args: unknown, extra: any, who?: string) {
  const toolUseId = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined
  const agentId = who ?? callers.who(projectId, toolUseId, args)
  const result = handleFor(projectId, which, args, agentId)
  // A helper's first plan (every engine plans first): the workflows that fit its job, once (WORK-24, workflowCore.ts startNote).
  if (which !== 'submit' || result.isError || agentId === 'orchestrator') return result
  const note = workflowStartNote(projectId, agentId)
  return note ? { ...result, content: [...result.content, { type: 'text' as const, text: note }] } : result
}

function handleFor(projectId: string, which: 'submit' | 'update', args: unknown, agentId: string): ToolResult {
  if (agentId === 'orchestrator') return { content: [{ type: 'text' as const, text: DELEGATION_REQUIRED }], isError: true }
  const current = planOf(projectId, agentId)
  const runs = getActivity(projectId).runs
  const run = agentId !== 'orchestrator' ? runs.find((r) => r.id === agentId) : undefined
  if (!run) return { content: [{ type: 'text' as const, text: 'That worker is no longer in Threads.' }], isError: true }
  // Its own step numbers, past the milestones kept in front of its plan (src/shared/planCarry.ts).
  const input = which === 'update' ? shiftStep(args, run?.planStepOffset, current?.milestones.length ?? 0) : args
  // A step "blocked" only because Evani.App's own check on a command didn't answer in time (a busy PC, report e7a9a230)
  // isn't recorded as blocked: no recovery desk, no orchestrator request, nothing for the repair ladder. The step stays
  // in progress and the worker is told to retry it (src/shared/checkTimeout.ts).
  if (which === 'update') {
    const a = input as { step?: unknown; state?: unknown; why?: unknown } | null
    if (String(a?.state ?? '') === 'blocked' && checkTimeoutOnly(String(a?.why ?? ''))) {
      const step = Number(a?.step)
      if (current && Number.isInteger(step) && step >= 1 && step <= current.milestones.length && current.milestones[step - 1].state !== 'active') {
        const { plan } = planCall('update', current, { step, state: 'active' }, Date.now())
        if (plan) setPlan(projectId, agentId, plan)
      }
      return { content: [{ type: 'text' as const, text: CHECK_TIMEOUT_NOT_BLOCKED }] }
    }
  }
  // Stage 5 S6 (jobs.plans on): living plans. A re-plan keeps its finished milestones and goes on the job's timeline
  // with its reason; a step marked "blocked" (an older prompt) that isn't a wait goes to the orchestrator as the
  // helper's own request (design 6). Shadow: today's path, and the re-plan's would-be keep is noted (jobPlansHook).
  const plans = plansMode()
  if (plans === 'on') {
    const living = livingPlan(projectId, which, current, input, run, agentId)
    if (living) return living
  } else if (plans === 'shadow' && which === 'submit' && current?.milestones?.length && !run.continues) {
    const fresh = parsePlan(input, Date.now())
    if (fresh.ok) noteReplan(projectId, agentId, current, mergeCarriedPlan(current, fresh.plan).plan, 'shadow')
  }
  // A step the helper used to mark blocked is open again once it moves on: its help request is no longer the news.
  if (run.stepHelp && which === 'update') updateExternalRun(projectId, agentId, { stepHelp: undefined })
  const { plan, result } = planCall(which, current, input, Date.now())
  if (!plan) return result
  // A fresh worker carrying on a thread: one bar for the whole thread. The same plan changes
  // nothing; a different one is remapped by label, keeping what's done, and the handshakes
  // move with their milestones.
  if (which === 'submit' && run?.continues && current?.milestones?.length) {
    const merge = mergeCarriedPlan(current, plan)
    if (merge.same) return result
    for (const s of threadOf(runs, run.id)?.segments ?? [run]) if (s.handoverAt) s.handoverAt = remapHandover(s.handoverAt, merge, s.id === run.id)
    if (merge.offset) run.planStepOffset = merge.offset
    else delete run.planStepOffset
    setPlan(projectId, agentId, merge.plan)
    return result
  }
  if (which === 'submit' && run) delete run.planStepOffset
  // A newly blocked step goes to the orchestrator-first recovery desk before the plan is saved,
  // so the window's first look at it already says "being fixed" (or shows the help card).
  const blocked = which === 'update' ? newlyBlocked(current, plan) : null
  // A step blocked only by other running or unfinished work (src/shared/dependencyWait.ts): it
  // waits under Waiting, with no recovery and no help card. Named by the worker (waiting_for),
  // or matched from its reason when that isn't something only you can clear.
  const wait = blocked ? dependencyOf(projectId, agentId, blocked.why, (args as { waiting_for?: unknown } | null)?.waiting_for) : null
  if (wait) updateExternalRun(projectId, agentId, { waitingFor: wait })
  else if (blocked) {
    // Stage 5 S1: a blocked step whose own words name what it waits for (your decision, usage, the update, a review …)
    // is a wait, recorded by the wait desk (src/main/jobWaits.ts). With jobs.waits on it never goes to the repair
    // desk: no "being fixed", no orchestrator tries, no help card (THREADS-067, THREADS-070). Shadow: as today.
    if (!stepIsWait(projectId, run, blocked.why)) emitStepBlocked({ projectId, runId: agentId, ...blocked, plan })
  }
  // No step blocked any more: a step wait it had is over.
  if (!wait && run.waitingFor?.by === 'step' && !plan.milestones.some((m) => m.state === 'blocked')) updateExternalRun(projectId, agentId, { waitingFor: undefined })
  setPlan(projectId, agentId, plan)
  waitsChangedSoon(projectId)
  return result
}

// ---- Stage 5 S6, jobs.plans on: living plans (src/shared/jobPlans.ts) ----
// null: carry on with today's path (a first plan, a plain step, a blocked step that is a wait).
function livingPlan(projectId: string, which: 'submit' | 'update', current: MilestonePlan | undefined, input: unknown, run: AgentRun, agentId: string) {
  const now = Date.now()
  const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })
  if (which === 'submit' && current?.milestones?.length) {
    // A re-plan (its own, or a fresh helper's on a carried plan): one bar, finished milestones kept by label, the
    // handshakes moved with their milestones, its step numbers shifted past those kept in front.
    const fresh = parsePlan(input, now)
    if (!fresh.ok) return text(`Not shown: ${fresh.error}`, true)
    const merge = mergeCarriedPlan(current, fresh.plan)
    if (merge.same) return text('Plan unchanged.')
    const runs = getActivity(projectId).runs
    for (const s of threadOf(runs, run.id)?.segments ?? [run]) if (s.handoverAt) s.handoverAt = remapHandover(s.handoverAt, merge, s.id === run.id)
    if (merge.offset) run.planStepOffset = merge.offset
    else delete run.planStepOffset
    const why = String((input as { reason?: unknown } | null)?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const kept = merge.plan.milestones.filter((m) => m.state === 'done' || m.state === 'skipped').length
    const next: MilestonePlan = { ...merge.plan, ...(why ? { change: { at: now, why } } : {}) }
    noteReplan(projectId, agentId, current, next, 'on', why, replanText(current, next, kept))
    setPlan(projectId, agentId, next)
    if (run.stepHelp) updateExternalRun(projectId, agentId, { stepHelp: undefined })
    waitsChangedSoon(projectId)
    return text(`Plan changed${kept ? `: ${kept} finished milestone${kept === 1 ? '' : 's'} kept` : ''}.${why ? '' : ' Next time give a reason: one plain line on why (it goes on the job’s timeline).'}`)
  }
  if (which !== 'update') return null
  const a = input as { step?: unknown; state?: unknown; why?: unknown; waiting_for?: unknown } | null
  const state = String(a?.state ?? '')
  if (state !== 'blocked') return ['done', 'active', 'skipped'].includes(state) || !current ? null : text('Not shown: state is done, active or skipped.', true)
  const step = Number(a?.step)
  if (!current || !Number.isInteger(step) || step < 1 || step > current.milestones.length) return null
  const why = String(a?.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  // A step that only waits (for other work, usage, the update, your decision …) is a wait: today's path records it.
  if (dependencyOf(projectId, agentId, why, a?.waiting_for) || stepIsWait(projectId, run, why) || stepNamesWait(projectId, run, why)) return null
  const { plan } = planCall('update', current, { step, state: 'active' }, now)
  if (!plan) return null
  setPlan(projectId, agentId, plan)
  updateExternalRun(projectId, agentId, { stepHelp: { at: now, step, why } })
  void askOrchestratorAs(projectId, agentId, blockedRequest(run.task, step, current.milestones[step - 1]?.label ?? '', why))?.catch(() => {})
  waitsChangedSoon(projectId)
  return text(blockedAnswer(step, why))
}

function dependencyOf(projectId: string, agentId: string, why: string, named: unknown): WaitingFor | null {
  const runs = getActivity(projectId).runs
  const arg = typeof named === 'string' ? named.slice(0, 300) : ''
  const m = (arg && matchWaitTarget({ arg, self: agentId, runs })) || (classifyBlock(why).genuine ? null : matchWaitTarget({ text: why, self: agentId, runs }))
  return m ? { by: 'step', ids: [m.head.id], since: Date.now(), ...(why ? { why: why.slice(0, 300) } : {}) } : null
}

setPlanHandler(handle)

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/milestones-ui-check.mjs ----
// It drives the real path: the hook events Claude Code would send, then the tool call.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckPlanTest = {
    hook: (projectId: string, input: Record<string, unknown>) => handleHook(findProject(projectId), input),
    // A step's result (PostToolUse), as the task-list hint reads it (scripts/milestones-ui-check.mjs).
    result: (projectId: string, input: Record<string, unknown>) => addinToolResultHook(findProject(projectId), input),
    call: (projectId: string, which: 'submit' | 'update', args: unknown, toolUseId?: string) =>
      handle(projectId, which, args, toolUseId ? { _meta: { 'claudecode/toolUseId': toolUseId } } : {}),
    // What addinHooks.ts notes on a run (e.g. handedOver just before its stop), for scripts/handover-bar-ui-check.mjs.
    update: (projectId: string, runId: string, change: Partial<AgentRun>) => updateExternalRun(projectId, runId, change),
    runs: (projectId: string) => getActivity(projectId).runs,
    // No orchestrator runs in a check: keep thread tidy from closing its open threads off.
    holdOpenThreads: async () => (await import('./threadTidy')).addTidyHold({ held: (projectId) => getActivity(projectId).runs.filter((r) => !r.endedAt).map((r) => r.id) })
  }
}
