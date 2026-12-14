// Stage 6 T6 (docs/refactor/stage6-tools.md 4.6): where a helper starts, and the plain hand-off.
//
//   The start check (MODELS-047, WORKERS-031): before a helper starts on a model, what its task needs (pictures it
//   must see, Claude in Chrome named, the tools its brief names, verified tool calls) is compared with that model's
//   record (shared/capabilities.ts). If something is missing, it starts on the nearest model the owner allows that has
//   it, and the job's timeline and the orchestrator's answer say so in one line ("Started on Sonnet instead of Qwen 3B:
//   the task has pictures and Qwen 3B can't see them"). If no allowed model has it, nothing starts and the orchestrator
//   is told at once, before anything runs (MODELS-051): never half-way through the job.
//
//   hand_off (MODELS-051): a helper whose model can't do one step (it can't see a picture it must judge, it has no
//   Claude in Chrome, its sized tool set leaves the tool out) hands that step over in one call. Evani.App starts it as a
//   new task in the same job on the nearest model that can (Stage 5 S3's ids), notes it on the job's timeline as a plan
//   change with its reason (S6's timeline shows it: "Part handed to Sonnet: needs Claude in Chrome") and tells the
//   orchestrator as information.
//   With no model allowed that can, the orchestrator is asked once and may ask the owner one decision. Never "blocked".
//
// The sources (every model the owner allows, each with its record, and how to start one) are workerAccount.ts's,
// registered at start-up; the conformance world registers stand-ins. The switch is tools.capabilities.

import { handOffNeeds, missingFor, nearestCapable, needsWords, noCapableLine, startedInsteadLine, taskNeeds, type Candidate, type Capabilities, type Missing, type TaskInput } from '../shared/capabilities'
import { noteCapabilityDifference } from '../shared/toolsShadow'
import { capabilityMode } from './capabilityMode'

export interface CapabilitySources {
  // Every model the owner allows for this worker type, each with its record and where it runs (Candidate.ref).
  candidates(projectId: string, worker: string): Candidate[]
  // Evani.App's served tool names (to read the tools a brief or a hand-off names).
  toolNames(): string[]
}
let sources: CapabilitySources | null = null
export function setCapabilitySources(s: CapabilitySources | null): void {
  sources = s
}

export type StartDecision =
  | { kind: 'go' }
  | { kind: 'move'; to: Candidate; line: string; missing: Missing[] }
  | { kind: 'none'; line: string; missing: Missing[] }

/**
 * The start check for one helper start. `target`: the model it would start on, with what its sized set holds.
 * Off: always go. Shadow: works out the answer, notes a difference (names only), and goes as today.
 */
export function startCheck(projectId: string, worker: string, task: TaskInput, target: { caps: Capabilities; sized?: (tool: string) => boolean }): StartDecision {
  const mode = capabilityMode()
  if (mode === 'off') return { kind: 'go' }
  let decision: StartDecision = { kind: 'go' }
  try {
    const needs = taskNeeds({ ...task, toolNames: sources?.toolNames() ?? [] })
    const missing = missingFor(needs, target.caps, target.sized)
    if (missing.length) {
      const to = nearestCapable(target.caps, needs, sources?.candidates(projectId, worker) ?? [])
      decision = to ? { kind: 'move', to, line: startedInsteadLine(to.caps, target.caps, missing), missing } : { kind: 'none', line: noCapableLine(target.caps, missing), missing }
    }
  } catch {
    return { kind: 'go' }
  }
  if (mode === 'shadow') {
    if (decision.kind !== 'go') noteCapabilityDifference({ at: new Date().toISOString(), kind: 'capabilities', engine: target.caps.engine, role: 'helper', what: 'start', today: `starts on ${target.caps.engine}`, sized: decision.kind === 'move' ? `starts on ${decision.to.caps.engine} (${decision.missing.map((m) => m.need).join(', ')})` : `not started (${decision.missing.map((m) => m.need).join(', ')})` })
    return { kind: 'go' }
  }
  return decision
}

// ---- hand_off ----

export interface HandOffCaller {
  runId: string
  worker: string
  task: string
  caps: Capabilities
}
export interface HandOffDesk {
  // The helper that called (from the transport, never the arguments): null for the orchestrator or an unknown caller.
  caller(projectId: string, extra: unknown): HandOffCaller | null
  // Start the step as a new task in the caller's job on the chosen model (the same start run_worker_on_account makes).
  start(projectId: string, o: { from: HandOffCaller; to: Candidate; step: string; details?: string; needs: string }): Promise<{ ok: true; runId?: string } | { ok: false; why: string }>
  // One line on the job's timeline (a plan change with its reason: Stage 5 S6's when it lands).
  timeline(projectId: string, runId: string, text: string, data: Record<string, unknown>): void
  // Tell the orchestrator: information after a hand-off, or (ask) one request when no model can.
  tell(projectId: string, runId: string, text: string, ask: boolean): void
}
let desk: HandOffDesk | null = null
export function setHandOffDesk(d: HandOffDesk | null): void {
  desk = d
}
// Tests only: how a handed-over step starts (no orchestrator or session in a stand-in world); null: the desk's own start.
let starter: HandOffDesk['start'] | null = null
export function setHandOffStarterForTests(fn: HandOffDesk['start'] | null): void {
  starter = fn
}

export interface ToolText { content: { type: 'text'; text: string }[]; isError?: boolean; [k: string]: unknown }
const said = (text: string, isError = false): ToolText => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// One hand-off at a time per helper and step: the same call twice (a retry after a slow answer) starts it once.
const recent = new Map<string, { at: number; text: string }>()
const SAME_MS = 10 * 60_000

/** hand_off's handler, on every engine (the one definition: handOffTool.ts). */
export async function handOff(projectId: string, args: { needs?: unknown; step?: unknown; details?: unknown }, extra: unknown): Promise<ToolText> {
  if (capabilityMode() !== 'on' || !desk) return said('hand_off isn’t switched on here yet. Tell the orchestrator with ask_orchestrator what this step needs, and carry on with the rest of your task.', true)
  const needsText = String(args.needs ?? '').trim()
  const step = String(args.step ?? '').trim()
  if (!needsText || !step) return said('Say what the step needs (needs: the tool or ability, e.g. "Claude in Chrome", "pictures", "evani_publish") and what to do (step, in plain words).', true)
  const from = desk.caller(projectId, extra)
  if (!from) return said('hand_off is for helpers. As the orchestrator, start a helper on a model that can do the step (run_worker_on_account), or ask the owner one short decision.', true)
  const key = JSON.stringify([projectId, from.runId, step.toLowerCase()])
  const now = Date.now()
  for (const [k, v] of recent) if (now - v.at > SAME_MS) recent.delete(k)
  const again = recent.get(key)
  if (again) return said(again.text)
  const needs = handOffNeeds(needsText, sources?.toolNames() ?? [])
  const words = needsWords(needs)
  const to = nearestCapable(from.caps, needs, sources?.candidates(projectId, from.worker) ?? [])
  if (!to) {
    const missing = missingFor(needs, from.caps)
    const line = `Part of “${clip(from.task, 80)}” needs a model that can: ${clip(step, 160)} (${words}). ${missing.length ? noCapableLine(from.caps, missing) : 'No other model you allow here can take it.'}`
    desk.tell(projectId, from.runId, line, true)
    desk.timeline(projectId, from.runId, `Part waiting for a model that can: ${clip(step, 120)} (${words})`, { why: `${from.caps.label} ${words.replace(/^needs /, 'can’t do it: it needs ')}, and no model allowed here can`, handOff: { step: clip(step, 300), needs: words, to: null } })
    const text = `No model allowed here can do that step (${words}), so Evani.App asked the orchestrator, which may ask the owner one short decision. Carry on with the rest of your task, and say in your report that this step was handed over.`
    recent.set(key, { at: now, text })
    return said(text)
  }
  const started = await (starter ?? desk.start)(projectId, { from, to, step, ...(typeof args.details === 'string' && args.details.trim() ? { details: args.details.trim() } : {}), needs: words })
  if (!started.ok) return said(`The step wasn’t handed over: ${started.why} Tell the orchestrator with ask_orchestrator what it needs, and carry on with the rest.`, true)
  desk.timeline(projectId, from.runId, `Part handed to ${to.caps.label}: ${words} — ${clip(step, 120)}`, { why: `${from.caps.label} can’t do this step here (${words}); ${to.caps.label} can`, handOff: { step: clip(step, 300), needs: words, to: to.caps.label, engine: to.caps.engine, ...(started.runId ? { runId: started.runId } : {}) } })
  desk.tell(projectId, from.runId, `Evani.App handed part of “${clip(from.task, 80)}” to ${to.caps.label} as a new task in the same job (${words}): ${clip(step, 160)}. Nothing for you to do unless it asks.`, false)
  const text = `Handed to ${to.caps.label} as a new task in this job (${words}): “${clip(step, 160)}”. Don’t do that step yourself; carry on with the rest of your task, and mention the hand-off in your report.`
  recent.set(key, { at: now, text })
  return said(text)
}

/** Tests: forget the recent hand-offs. */
export function resetHandOffs(): void {
  recent.clear()
}

// ---- Who calls hand_off: from the transport, never the arguments (TOOLS-032) ----

// Claude Code sessions: the PreToolUse hook names the agent for each tool-use id (activity.ts onHookEvent).
const callers = new Map<string, { projectId: string; agentId: string }>()
export function noteHandOffCaller(projectId: string, input: any): void {
  if (!input?.tool_use_id || !/(?:^|__)hand_off$/.test(String(input.tool_name ?? ''))) return
  callers.set(String(input.tool_use_id), { projectId, agentId: input.agent_id ? String(input.agent_id) : 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
}
// An OpenAI helper: its run id comes with its authenticated call (deviceMcpHttpCore.ts CODEX_RUN_META, the same key).
const CODEX_RUN = 'evani/codexRun'
/** The agent that made this hand_off call ('orchestrator' for the orchestrator), or null when it can't be told. */
export function handOffCallerOf(projectId: string, extra: unknown): string | null {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  if (typeof meta?.[CODEX_RUN] === 'string') return meta[CODEX_RUN] as string
  const id = meta?.['claudecode/toolUseId']
  if (typeof id !== 'string') return null
  const c = callers.get(id)
  if (!c || c.projectId !== projectId) return null
  callers.delete(id)
  return c.agentId
}

// ---- The orchestrator, asked once when no model can (askOrchestrator.ts registers its support desk) ----

type Ask = (projectId: string, runId: string, message: string) => Promise<unknown>
let asker: Ask | null = null
export function setHandOffAsk(fn: Ask | null): void {
  asker = fn
}
export async function askOrchestratorFor(projectId: string, runId: string, message: string): Promise<void> {
  if (asker) await asker(projectId, runId, message)
}

// ---- The job's timeline (Stage 5's record; index.ts sets it, as for the owner's word) ----

export interface CapabilityJobRecord {
  jobs(projectId: string): readonly { id: string; tasks: readonly { id: string; agents: readonly { id: string }[] }[] }[] | null
  record(projectId: string, e: { kind: 'account.moved' | 'plan.changed'; at: number; by: 'evani'; jobId: string; taskId?: string; text: string; data: Record<string, unknown> }): boolean
  /** True when `fn` was put off until the project's jobs are read in (jobShadow.ts jobRecordsLater). */
  later?(projectId: string, fn: () => void): boolean
}
let jobRecord: CapabilityJobRecord | null = null
export function setCapabilityJobRecord(r: CapabilityJobRecord | null): void {
  jobRecord = r
}
type TimelineSink = (projectId: string, e: { runId: string; kind: 'account.moved' | 'plan.changed'; text: string; data: Record<string, unknown> }) => void
let sink: TimelineSink | null = null
/** Tests: where the timeline lines go (null: the job record). */
export function setCapabilityTimeline(fn: TimelineSink | null): void {
  sink = fn
}
/** One line on the job of `runId`'s task: a start moved to another model (account.moved), a hand-off (plan.changed). */
export function capabilityTimeline(projectId: string, runId: string, kind: 'account.moved' | 'plan.changed', text: string, data: Record<string, unknown>): void {
  try {
    if (sink) return sink(projectId, { runId, kind, text, data })
    // The project's jobs not read in yet (start-up): the line goes on once they are, never loading them here.
    if (!jobRecord?.jobs(projectId) && jobRecord?.later?.(projectId, () => capabilityTimeline(projectId, runId, kind, text, data))) return
    for (const j of jobRecord?.jobs(projectId) ?? []) {
      const t = j.tasks.find((x) => x.agents.some((a) => a.id === runId))
      if (t) { jobRecord!.record(projectId, { kind, at: Date.now(), by: 'evani', jobId: j.id, taskId: t.id, text: clip(text, 300), data }); return }
    }
  } catch {
    // A timeline line is never worth a failed start.
  }
}
