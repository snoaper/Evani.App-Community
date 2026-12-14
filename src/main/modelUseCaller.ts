// Who is calling a paid-model tool, so a grant is only used by the agent it was given to.
// Light on purpose (no Electron): orchestrator.ts's tools and cloudMedia.ts import it.
//   Claude sessions: the PreToolUse hook notes the tool_use id -> agent (modelUse.ts feeds noteCaller).
//   Codex runs: codexSharedTools.ts passes its run id in _meta[CODEX_RUN_META]; a live run's id wins.
//   Unknown: the orchestrator (a grant for a worker is never used by it, and the reverse).
// withCaller/currentCaller carry the caller through a tool's async work (cloud_media_start -> the gate).
// Also holds the gate (setPaidGate), so the paid paths reach it without importing the app's wiring.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createCallerMap, type HookInput } from './planCore'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { MODEL_USE_TOOL_FULL_NAMES } from './modelUseCore'

const PAID_TOOL_FULL_NAMES = [...MODEL_USE_TOOL_FULL_NAMES, 'mcp__vibedeck__cloud_media_start', 'mcp__vibedeck__run_worker_on_account', 'mcp__vibedeck__run_worker']

const callers = createCallerMap(200, PAID_TOOL_FULL_NAMES, true)

// Set by modelUse.ts: is this a live run (thread) in the project?
let liveRun: (projectId: string, runId: string) => boolean = () => false
export function setLiveRunCheck(fn: (projectId: string, runId: string) => boolean): void {
  liveRun = fn
}

export function noteCaller(projectId: string, input: HookInput): void {
  callers.note(projectId, input)
}

// The agent behind a tool call (`extra`: the MCP handler's second argument).
export function callerOf(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && liveRun(projectId, run)) return run
  const toolUseId = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return callers.who(projectId, toolUseId, undefined)
}

// The work a paid call does, with the grant it took (cloudMedia.ts binds the job to it).
export interface CallerContext {
  agentId: string
  grantId?: string
  quoted?: number // the fixed price of the job it paid for, in credits
}

const store = new AsyncLocalStorage<CallerContext>()

export function withCaller<T>(agentId: string, fn: () => T): T {
  return store.run({ agentId }, fn)
}

// Undefined outside withCaller: the paid call is then refused (never guessed).
export function currentCaller(): CallerContext | undefined {
  return store.getStore()
}

// The gate itself (modelUse.ts sets it; modelUseCore.ts has the rules). Unset: every paid call is refused.
export interface PaidGate {
  takeGrant(projectId: string, agentId: string, modelId: string): Promise<{ id: string }>
  hasGrant(projectId: string, agentId: string, modelId: string): boolean
  restore(grantId: string): void
  bindJob(grantId: string, jobId: string, quoted?: number): void
  recordSpend(idOrJob: string, charged?: number): unknown
}
let gate: PaidGate | null = null
export function setPaidGate(g: PaidGate): void {
  gate = g
}
export const paidGate = (): PaidGate | null => gate
