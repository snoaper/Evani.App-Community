// QQloop's light side (docs/qqloop.md): what the session hooks need, without the chat, the
// queue or the reviewer's session (qqLoopControl.ts registers the controller here), so
// addinHooks.ts and orchestrator.ts can import it with no cycle.
//
//   qqPreToolHook   every step: notes who called request_review, moves "issues" on to "fixing",
//                   and refuses edits to files under a review that's in progress
//   qqStopGate      a worker tries to end its run: sent back once to ask for its review
//   qqCaller        whose request_review call it is (the tool handler)
//   setQQNotes      the reviewer's standing notes for a project (orchestrator.ts)
//   Consent lives in qqConsent.ts; legacy project-wide raised bars do not authorize reviews.

import type { Project } from '../shared/types'
import { QQ_TOOL_FULL_NAME } from '../shared/qqLoop'
import { QQ_EDIT_DENY, qqEditBlocked, type QQController } from './qqLoopCore'
import { QQ_CODEX_TOOL_FULL_NAME } from './deviceMcpHttpCore'
import { qqReplayCallers } from './qqCallWatchCore'
import { getActivity } from './activity'
import { promptStagesRuntime } from './promptStagesBridge'

let ctl: QQController | null = null
export function setQQController(c: QQController | null): void {
  ctl = c
}
export const qqController = (): QQController | null => ctl

// ---- Who called (tool_use id -> agent, from the PreToolUse hook just before the call) ----

// A missing/foreign tool ID must never fall back to the opted-in orchestrator
// or another worker with matching arguments.
const callers = new Map<string, { projectId: string; agentId: string }>()
// After a restart: the calls a taken-back helper had open, from its replayed conversation (qqCallWatchCore.ts). The helper
// host re-sends such a call to this window with its own tool-use id, but its PreToolUse hook ran in the window before.
const replayed = qqReplayCallers
export const qqCaller = (projectId: string, toolUseId: string | undefined, _args: unknown): string => {
  const caller = toolUseId ? callers.get(toolUseId) : undefined
  if (!caller || caller.projectId !== projectId) return replayed.take(projectId, toolUseId)
  callers.delete(toolUseId!)
  replayed.take(projectId, toolUseId)
  return caller.agentId
}

// ---- The reviewer's standing notes (the safety guide, the folder rule, ...), per project ----

const notes = new Map<string, string[]>()
export function setQQNotes(projectId: string, list: string[]): void {
  notes.set(projectId, list.filter((n) => typeof n === 'string' && n.trim()))
}
export const qqNotesOf = (projectId: string): string[] => notes.get(projectId) ?? []

// ---- Hooks ----

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

// PreToolUse, every tool, every agent (orchestrator.ts).
export function qqPreToolHook(project: Pick<Project, 'id' | 'path'>, input: any): object {
  if (input?.hook_event_name && input.hook_event_name !== 'PreToolUse') return {}
  const tool = String(input?.tool_name ?? '')
  if (tool === QQ_TOOL_FULL_NAME) {
    if (input.tool_use_id) {
      callers.set(input.tool_use_id, { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
      while (callers.size > 200) callers.delete(callers.keys().next().value!)
    }
    return {}
  }
  // A Codex worker's call (codexGuard.ts runs this hook on its steps): its token already names the
  // builder (deviceMcpHttp.ts), so nothing to note; like the call above, it isn't a step of the work.
  if (tool === QQ_CODEX_TOOL_FULL_NAME) return {}
  const builder: string = input?.agent_id || 'orchestrator'
  const runtime = promptStagesRuntime(), origin = runtime?.origin(project.id, builder)
  if (runtime && origin) {
    const scope = runtime.stages.scopeOf(origin)
    if (scope.length && qqEditBlocked(scope, tool, input?.tool_input, input?.cwd || project.path)) return deny(QQ_EDIT_DENY)
    const guidance = runtime.guidanceStep(project.id, builder)
    return guidance ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: guidance } } : {}
  }
  if (!ctl) return {}
  try {
    const scope = ctl.scopeOf(project.id, builder)
    if (scope.length && qqEditBlocked(scope, tool, input?.tool_input, input?.cwd || project.path)) return deny(QQ_EDIT_DENY)
    ctl.stepTaken(project.id, builder)
  } catch {
    // The loop's bookkeeping never breaks a step.
  }
  return {}
}

// PreCompact (orchestrator.ts): a conversation about to be compacted may lose the stage note qqPreToolHook gave it, so
// its next step gets the note again. A helper's compaction names it (agent_id); the orchestrator's doesn't.
export function qqCompactHook(project: Pick<Project, 'id'>, input: any): object {
  if (input?.hook_event_name && input.hook_event_name !== 'PreCompact') return {}
  try {
    promptStagesRuntime()?.forgetSentNote(project.id, input?.agent_id ? String(input.agent_id) : undefined)
  } catch {
    // Never in the way of a compaction.
  }
  return {}
}

// SubagentStop of a worker (addinHooks.ts): a reason sends it back once to ask for its review.
export function qqStopGate(project: Pick<Project, 'id'>, agentId: string): string | null {
  if (promptStagesRuntime()?.origin(project.id, agentId)) return null
  if (!ctl || !agentId) return null
  try {
    const run = getActivity(project.id).runs.find((r) => r.id === agentId)
    if (!run) return null
    return ctl.stopGate(project.id, agentId, run.files?.length ?? 0)
  } catch {
    return null
  }
}

// A helper's merge into the main branch (mergeGateCore.ts): why its review hasn't passed, or null. Never a send-back.
export function qqMergeGate(project: Pick<Project, 'id'>, agentId: string): string | null {
  if (promptStagesRuntime()?.origin(project.id, agentId)) return null
  if (!ctl || !agentId) return null
  try {
    const run = getActivity(project.id).runs.find((r) => r.id === agentId)
    return run ? ctl.mergeGate(project.id, agentId, run.files?.length ?? 0) : null
  } catch {
    return null
  }
}

// Legacy qq-bar.json is left on disk for history. It never grants consent.
