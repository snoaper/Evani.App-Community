import type { CanUseTool, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import { orchestratorHooks, orchestratorVibedeckTools, allowedVibedeckTools, startingMode } from './orchestrator'
import { vibedeckServerTools } from './update'
import { codexSharedDesk, codexDesktopDesk } from './codexSharedTools'
import { desktopReady, desktopTools } from './desktopTool'
import { tellHookListeners } from './activity'
import { getState } from './store'
import { chatPermissionMode } from './chat'
import { toolGate } from './toolGate'
import { chatStepDecision, chatHookAnswer, codexPlanStepDenied, refusalResult, withNote } from './codexOrchestratorCore'
import { setSharedToolDesk, type SharedToolResult } from './deviceMcpHttpCore'
import { assistantToolsFor, isAssistantTool } from './assistantTools'
import { randomUUID } from 'node:crypto'
import { bindTabImportOrchestrator } from './customTabImportTool'
import { orchestratorDenialFor } from './orchestratorExecutionCore'
import { submittedRequestForJob } from './completionRequestBridge'
import { agentHubInput } from './agentHubTool'
import { fileNoticeResult } from './fileDeskEntry'
import { z } from 'zod'
import { moneyGuardHook } from './moneyGuard'
import { refusalOf } from './codexGuardCore'
import { syncPublishAnswer } from './syncPublishGuard'

const contexts = new Map<string, { canUseTool: CanUseTool; ordinaryPermission: CanUseTool; signal: AbortSignal; importIdentity: string; runId?: string }>()
function activeContext(projectId: string, runId: string) {
  const c = contexts.get(projectId)
  return c && !c.signal.aborted && (!c.runId || c.runId === runId) ? c : undefined
}
const live = (id: string) => getState().projects.find((p) => p.id === id)
const refusal = (text: string): SharedToolResult => refusalResult(text)
let calls = 0

export function codexOrchestratorDefinitions(project: Project, canUseTool: CanUseTool): SdkMcpToolDefinition<any>[] {
  return vibedeckServerTools(project, orchestratorVibedeckTools(project, canUseTool))
}

async function call(projectId: string, def: SdkMcpToolDefinition<any>, args: Record<string, unknown>, signal: AbortSignal, runId: string, server: 'vibedeck' | 'desktop' | 'tess' = 'vibedeck'): Promise<SharedToolResult> {
  const context = activeContext(projectId, runId), project = live(projectId)
  if (!context || !project) return refusal('The orchestrator is no longer running; this step was not run.')
  signal = AbortSignal.any([signal, context.signal])
  if (signal.aborted) return refusal('This step was cancelled.')
  const closed = toolGate.closedReason(projectId)
  if (closed) return refusal(closed)
  const id = `codex-orchestrator-${++calls}`
  const name = `mcp__${server}__${def.name === 'run_worker' ? 'run_worker_on_account' : def.name}`
  if (server === 'tess' && !isAssistantTool(projectId, name)) return refusal('Unavailable outside EVANI AI.')
  const delegation = await orchestratorDenialFor(projectId, name, args, submittedRequestForJob(projectId, project.activeWorkerModelJob, true)?.text, { cwd: project.path })
  if (delegation) return refusal(delegation)
  if (codexPlanStepDenied(chatPermissionMode(projectId) ?? startingMode(project), name)) return refusal('Plan mode holds worker launches and file changes. Switch modes when you want to execute the plan.')
  const input = { hook_event_name: 'PreToolUse', tool_name: name, tool_input: args, tool_use_id: id, cwd: project.path }
  const hooks = orchestratorHooks(project)
  // Refused: with the check's own reason (Restart & update's wait says so, as it does to Claude), never a generic line.
  const ask = server === 'desktop' || (server === 'vibedeck' && !allowedVibedeckTools().includes(name) && def.name !== 'worker_status')
  const decision = await chatStepDecision(hooks, context.canUseTool, input, signal, ask, context.ordinaryPermission)
  if (!decision.allowed) return withPauseNote(projectId, refusal(decision.why ?? 'Evani.App refused this step.'))
  if (decision.updatedInput) {
    const checked = z.object(def.inputSchema).safeParse(decision.updatedInput)
    if (!checked.success) return refusal('The approved input does not match the tool. Nothing was run.')
    args = checked.data
    input.tool_input = args
    const held = refusalOf(moneyGuardHook(projectId, input, project.path)) ??
      refusalOf(await syncPublishAnswer(projectId, input, project.path))
    if (held) return refusal(held)
    const next = await chatHookAnswer(hooks, input, signal)
    if (next.deny || next.ask) return refusal(next.deny || 'The edited input needs a new approval.')
  }
  if (signal.aborted || activeContext(projectId, runId) !== context) return refusal('The chat changed before this step could run.')
  tellHookListeners(project, input)
  const result = await def.handler(args, { _meta: { 'claudecode/toolUseId': id, 'evani/importOrchestrator': context.importIdentity }, signal })
  await chatHookAnswer(hooks, { ...input, hook_event_name: 'PostToolUse', tool_response: result }, signal)
  const content = Array.isArray(result?.content) ? [...result.content] : []
  // No hook-added context reaches a Codex chat, so messages from other agents come with this result (agentHub.ts).
  const messages = agentHubInput(projectId, 'orchestrator', 'result')
  if (messages) content.push({ type: 'text', text: messages })
  // ... and, Stage 5b C1 (files.notices on), the note of every change since the version it knew (fileDeskEntry.ts).
  const files = fileNoticeResult(project, 'orchestrator')
  if (files) content.push({ type: 'text', text: files })
  return withPauseNote(projectId, { content, ...(result?.isError ? { isError: true } : {}),
    ...(result?.structuredContent ? { structuredContent: result.structuredContent } : {}) })
}

// While Evani.App waits to restart for its update, every result carries the pause's state (toolGate.ts
// pauseNote, the same source as Claude's refusals): a Codex chat gets no hook-added context.
const withPauseNote = (projectId: string, r: SharedToolResult): SharedToolResult => withNote(r, toolGate.pauseNote(projectId))

// Same endpoint and token rules as helpers, with a role granted by the app
// (never an argument supplied by the model or by a tools/call request).
export function bindCodexOrchestratorTools(project: Project, canUseTool: CanUseTool, signal: AbortSignal, ordinaryPermission = canUseTool, runId?: string): () => void {
  const importIdentity = `codex:${randomUUID()}`
  const unbindImport = bindTabImportOrchestrator(project.id, importIdentity)
  if (signal.aborted) unbindImport()
  else signal.addEventListener('abort', unbindImport, { once: true })
  contexts.set(project.id, { canUseTool, ordinaryPermission, signal, importIdentity, runId })
  codexSharedDesk.orchestratorDefinitions = (id, caller) => {
    const p = live(id), c = activeContext(id, caller)
    return p && c ? codexOrchestratorDefinitions(p, c.canUseTool) : []
  }
  codexSharedDesk.orchestratorCall = (id, def, args, sig, caller) => call(id, def, args, sig, caller)
  codexDesktopDesk.orchestratorDefinitions = (id, caller) => { const p = live(id); return p && activeContext(id, caller) && desktopReady() ? desktopTools(p) : [] }
  codexDesktopDesk.orchestratorCall = (id, def, args, sig, caller) => call(id, def, args, sig, caller, 'desktop')
  setSharedToolDesk({
    definitions: () => [],
    call: async () => refusal('Only EVANI AI’s main chat can use this tool.'),
    orchestratorDefinitions: (id, caller) => live(id) && activeContext(id, caller) ? assistantToolsFor(id) : [],
    orchestratorCall: (id, def, args, sig, caller) => call(id, def, args, sig, caller, 'tess')
  }, 'tess')
  return () => { signal.removeEventListener('abort', unbindImport); unbindImport(); if (contexts.get(project.id)?.signal === signal) contexts.delete(project.id) }
}
