// One chain of checks (Stage 6 T2, docs/refactor/stage6-tools.md 2.7): every step from every engine, Claude Code's
// PreToolUse hook (Claude, Evani Cloud, local models), an OpenAI helper's shell commands and patches (the Codex
// guard endpoint) and its Evani tool calls (the tools endpoint's shared desk), passes the same ordered list of checks.
// A check that doesn't apply to a step's shape says nothing; nothing is left out by engine. Behind Stage 2's switches
// tools.sharedSet (the stage's) and tools.gateChain (this step's), shadow by default: the old paths drive and the
// chain's decision is compared beside them (logs/tools-shadow.jsonl); on, the chain drives; off, today's paths only.
//
// What the chain adds over the old paths, when it drives:
//   - the same checks for an OpenAI helper as for a Claude one (browser launch, real input, research, root cause,
//     the add-ins' step log, device wake ...), where its old guard ran a hand-made cut;
//   - the orchestrator's role step answers the same every time (orchestratorRoleDenial): coordination and
//     unblocking tools always pass (the thread repair tools, Restart & update, Pause all and quit), each keeping
//     its own refusals inside its handler; its own memory folder is always readable and writable; there is no
//     "only while a thread looks stuck" exception (the 2026-10-28 evidence, section 8.3 T2);
//   - the bound on refusal loops (TOOLS-035): the same refusal for the same step and agent a third time is not
//     given again; the step is handed to the orchestrator once (a helper's) and the answer says so.
// The order is fixed (CHAIN) and tested (tests/gateChain.test.mjs). Pure: no Electron, no SDK.

import path from 'node:path'
import { createHash } from 'node:crypto'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { ORCHESTRATOR_COLLAB_TOOLS, ORCHESTRATOR_TAB_TOOLS, registryEntry } from '../shared/toolRegistry'
import { ownFolderStep } from './orchestratorExecutionCore'
import type { FlagMode } from '../shared/featureFlags'

// ---- The order ----

export type ChainCheckId =
  | 'role' | 'ownerMark' | 'cmdStart' | 'privateData' | 'appKill' | 'workHabits' | 'hubSend' | 'keysFolder'
  | 'browserLaunch' | 'deviceLock' | 'bookkeeping' | 'messagesIn' | 'gamePolicy' | 'chrome' | 'research' | 'burn'
  | 'publishLive' | 'realInput' | 'safetyList' | 'folderLock' | 'journal' | 'fileRecord' | 'addins' | 'fanOut'
  | 'qq' | 'concept' | 'rootCause' | 'account' | 'webSearch' | 'hiddenTabs' | 'computerQueue' | 'pause' | 'workspace'

export interface ChainCheckDef {
  id: ChainCheckId
  what: string // plain words
  // Decides only (no card, no message, no record): safe to run beside the old path in the shadow.
  pure: boolean
  // A wait, or a rule that bounds itself: never counted as a refusal loop (TOOLS-035).
  selfBounded?: true
}

// The one order (stage6-tools.md 2.7). Stage 2's safety-net step stood between Burn mode and publishing; the owner
// removed that approval on 2026-10-28 ("remove it completely"), so the chain has none (PROGRESS.md, "Go-live fixes").
// The shared file record (Stage 5b C0, watch-only) follows the journal, as it does in today's hook list.
export const CHAIN: readonly ChainCheckDef[] = [
  { id: 'role', what: 'what this role may do (the orchestrator plans and coordinates; helpers do the work)', pure: true },
  { id: 'ownerMark', what: 'the owner’s mark can’t be passed on by an agent', pure: true },
  { id: 'cmdStart', what: '`cmd /c start` typed in Bash', pure: true },
  { id: 'privateData', what: 'Evani.App’s private data', pure: true },
  { id: 'appKill', what: 'stopping shared processes or Evani.App’s own', pure: true },
  { id: 'workHabits', what: 'sleep and poll loops; the step clock', pure: false },
  { id: 'hubSend', what: 'a message to an agent the engine can’t reach (the message hub)', pure: false },
  { id: 'keysFolder', what: 'the keys folder', pure: true },
  { id: 'browserLaunch', what: 'a browser window or box on the owner’s screen', pure: true },
  { id: 'deviceLock', what: 'a test device woken before a screen step', pure: false },
  { id: 'bookkeeping', what: 'Threads and the folder lock (who did what)', pure: false },
  { id: 'messagesIn', what: 'messages for the agent at its next step', pure: false },
  { id: 'gamePolicy', what: 'the game engine policy', pure: true },
  { id: 'chrome', what: 'who drives Chrome', pure: false },
  { id: 'research', what: 'the research worker’s clones and report', pure: true },
  { id: 'burn', what: 'Burn mode', pure: true },
  { id: 'publishLive', what: 'publishing live and payments', pure: true },
  { id: 'realInput', what: 'the owner’s real mouse and keyboard', pure: false },
  { id: 'safetyList', what: 'the safety list', pure: true },
  { id: 'folderLock', what: 'the folder lock', pure: true },
  { id: 'journal', what: 'the edit journal (Stop’s remove)', pure: false },
  { id: 'fileRecord', what: 'the shared file record (Stage 5b)', pure: false },
  { id: 'addins', what: 'the add-ins and the engine-neutral step log', pure: false, selfBounded: true },
  { id: 'fanOut', what: 'a note when many agents start at once', pure: false },
  { id: 'qq', what: 'QQloop', pure: false },
  { id: 'concept', what: 'concept review', pure: true },
  { id: 'rootCause', what: 'a problem request’s 5 Whys before the first edit', pure: false },
  { id: 'account', what: 'which account and session a worker runs in', pure: false, selfBounded: true },
  { id: 'webSearch', what: 'the internet search switch', pure: true },
  { id: 'hiddenTabs', what: 'tabs hidden in this project', pure: true },
  // Last before the pause gate: only a step every other check let through waits for a slot (computerQueue.ts).
  { id: 'computerQueue', what: 'the computer queue (heavy jobs take turns for a slot)', pure: false, selfBounded: true },
  { id: 'pause', what: 'the pause gate (Restart & update, Pause, a paused job)', pure: false, selfBounded: true },
  { id: 'workspace', what: 'the checkout destination and free space on its drive', pure: false, selfBounded: true }
]
export const CHAIN_IDS: readonly ChainCheckId[] = CHAIN.map((c) => c.id)
export const chainDef = (id: ChainCheckId): ChainCheckDef => CHAIN.find((c) => c.id === id)!

// Per step, all checks together (stage6-tools.md 2.7, risk 19).
export const CHAIN_BUDGET_MS = 20

// ---- The switch ----

const RANK: Record<FlagMode, number> = { off: 0, shadow: 1, on: 2 }
/** The chain's mode: never more than the stage's own switch allows (tools.sharedSet). */
export function chainMode(stage: FlagMode, step: FlagMode): FlagMode {
  return RANK[stage] < RANK[step] ? stage : step
}

// ---- A step and its answers ----

export interface ChainStep {
  hook_event_name?: string
  tool_name: string
  tool_input?: unknown
  tool_use_id?: string
  agent_id?: string
  session_id?: string
  cwd?: string
  [k: string]: unknown
}

export type ChainEngine = 'claude-code' | 'codex'
export interface ChainCaller {
  projectId: string
  role: 'orchestrator' | 'helper'
  engine: ChainEngine
  agentId?: string // a helper's run id; none for the orchestrator
  session?: string // the orchestrator's session (its refusal count is per conversation)
}

// A check: a hook function, as today's hooks are (their answer shapes are kept: deny, ask, added context).
export type ChainRun = (step: ChainStep, signal?: AbortSignal) => unknown
export interface ChainCheck {
  id: ChainCheckId
  matcher?: string // the step shapes it applies to (Claude Code's anchored matcher); none: every step
  run: ChainRun
  shadow?: ChainRun // a decision-only stand-in for the shadow, when `run` has effects
  timeoutSec?: number // how long it may hold (the real-input card, a device wake)
}

export interface HookRead {
  deny?: string
  allow?: boolean // an explicit allow (concept review's changed brief): no permission step after it
  ask?: boolean
  askReason?: string
  context?: string
  updatedInput?: unknown
}

/** One hook answer read: deny (or block), ask, added context, a changed input. */
export function readHookAnswer(answer: unknown): HookRead {
  const a = answer as any
  const out = a?.hookSpecificOutput
  if (out?.permissionDecision === 'deny') return { deny: String(out.permissionDecisionReason ?? '').trim() || 'Evani.App refused this step.' }
  if (a?.decision === 'block') return { deny: String(a?.reason ?? '').trim() || 'Evani.App refused this step.' }
  const r: HookRead = {}
  if (out?.permissionDecision === 'allow') r.allow = true
  if (out?.permissionDecision === 'ask') {
    r.ask = true
    const why = String(out.permissionDecisionReason ?? '').trim()
    if (why) r.askReason = why
  }
  if (typeof out?.additionalContext === 'string' && out.additionalContext.trim()) r.context = out.additionalContext
  if (out?.updatedInput && typeof out.updatedInput === 'object') r.updatedInput = out.updatedInput
  return r
}

export const matches = (matcher: string | undefined, tool: string): boolean => !matcher || new RegExp(`^(?:${matcher})$`).test(tool)

export interface ChainResult {
  decision: 'allow' | 'deny' | 'ask'
  reason?: string
  by?: ChainCheckId // the check that refused (or the first that asked)
  context: string[]
  updatedInput?: unknown
  ms: number
  timings: { id: ChainCheckId; ms: number }[]
  skipped: ChainCheckId[] // in the shadow: checks with effects and no stand-in
  handedOff?: true // the refusal bound turned a third identical refusal into a hand-off
  explicit?: true // a check allowed it outright (no permission step after it), and none asked
}

export const UNCHECKED = 'Evani.App couldn’t check this step, so it was not run.'

/**
 * Run the chain on one step: in order, the first refusal wins; asks and added context gather. A check that throws
 * refuses the step (never runs unchecked). `shadow`: only decision-only checks run (their stand-ins where given).
 */
export async function runChain(checks: readonly ChainCheck[], step: ChainStep, o: { signal?: AbortSignal; shadow?: boolean; now?: () => number } = {}): Promise<ChainResult> {
  const now = o.now ?? (() => performance.now())
  const start = now()
  const context: string[] = []
  const timings: ChainResult['timings'] = []
  const skipped: ChainCheckId[] = []
  let ask: { by: ChainCheckId; reason?: string } | null = null
  let updatedInput: unknown
  let explicit = false
  let current = step
  for (const c of checks) {
    if (!matches(c.matcher, String(current.tool_name ?? ''))) continue
    const fn = o.shadow ? (c.shadow ?? (chainDef(c.id).pure ? c.run : null)) : c.run
    if (!fn) {
      skipped.push(c.id)
      continue
    }
    const t = now()
    let read: HookRead
    try {
      read = readHookAnswer(await fn(current, o.signal))
    } catch {
      read = { deny: UNCHECKED }
    }
    timings.push({ id: c.id, ms: now() - t })
    if (read.context) context.push(read.context)
    if (read.deny) return { decision: 'deny', reason: read.deny, by: c.id, context, ms: now() - start, timings, skipped }
    if (read.ask && !ask) ask = { by: c.id, ...(read.askReason ? { reason: read.askReason } : {}) }
    if (read.allow) explicit = true
    if (read.updatedInput) {
      updatedInput = read.updatedInput
      current = { ...current, tool_input: read.updatedInput }
    }
  }
  return { decision: ask ? 'ask' : 'allow', ...(ask ? { by: ask.by, ...(ask.reason ? { reason: ask.reason } : {}) } : {}), ...(explicit && !ask ? { explicit: true as const } : {}), context, ...(updatedInput ? { updatedInput } : {}), ms: now() - start, timings, skipped }
}

/** The chain's result as one Claude Code PreToolUse hook answer. */
export function chainHookAnswer(r: ChainResult): object {
  const extra = r.context.length ? { additionalContext: r.context.join('\n\n') } : {}
  if (r.decision === 'deny') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.reason, ...extra } }
  if (r.decision === 'ask') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', ...(r.reason ? { permissionDecisionReason: r.reason } : {}), ...extra, ...(r.updatedInput ? { updatedInput: r.updatedInput } : {}) } }
  return r.context.length || r.updatedInput || r.explicit ? { hookSpecificOutput: { hookEventName: 'PreToolUse', ...(r.explicit ? { permissionDecision: 'allow' } : {}), ...extra, ...(r.updatedInput ? { updatedInput: r.updatedInput } : {}) } } : {}
}

/** The longest any check may hold (the one hook's own timeout must cover it). */
export const chainTimeoutSec = (checks: readonly ChainCheck[], floor = 60): number => Math.max(floor, ...checks.map((c) => c.timeoutSec ?? 0))

// ---- The bound on refusal loops (TOOLS-035) ----

export const LOOP_WINDOW_MS = 30 * 60_000
export const LOOP_LIMIT = 2 // the same refusal is given twice; the third is the hand-off

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
/** Which step, by whom, refused by which check for which reason (a short hash: no input or secret is kept). */
export function loopKey(projectId: string, agent: string, step: Pick<ChainStep, 'tool_name' | 'tool_input'>, by: string, reason: string): string {
  return createHash('sha256').update([projectId, agent, step.tool_name, stable(step.tool_input ?? {}), by, reason].join('\u0000')).digest('hex').slice(0, 24)
}

export class RefusalBook {
  private seen = new Map<string, { n: number; at: number; handedOff: boolean }>()
  private windowMs: number
  constructor(windowMs = LOOP_WINDOW_MS) {
    this.windowMs = windowMs
  }
  /** Record one refusal; true when it is the third (or later) the same in the window. `first`: the first hand-off. */
  note(key: string, now: number): { repeat: boolean; first: boolean } {
    for (const [k, e] of this.seen) if (now - e.at > this.windowMs) this.seen.delete(k)
    const e = this.seen.get(key) ?? { n: 0, at: now, handedOff: false }
    e.n++
    e.at = now
    this.seen.set(key, e)
    if (e.n <= LOOP_LIMIT) return { repeat: false, first: false }
    const first = !e.handedOff
    e.handedOff = true
    return { repeat: true, first }
  }
  clear(): void {
    this.seen.clear()
  }
}

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
export const HANDED_OFF_MARK = 'Evani.App stopped a refusal loop:'
/** The answer to the third identical refusal (a helper's goes to its orchestrator; the orchestrator's stops there). */
export function handOffText(role: ChainCaller['role'], tool: string, reason: string): string {
  const bare = tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '')
  return role === 'helper'
    ? `${HANDED_OFF_MARK} ${bare} was refused twice for the same reason, so it isn’t refused a third time: Evani.App has passed this step to your orchestrator, which will do it another way or ask the user if it’s needed. It was not run. Don’t try it again; carry on with the rest of your task and name it in your report. (The reason: ${clip(reason)})`
    : `${HANDED_OFF_MARK} ${bare} was refused twice for the same reason, so Evani.App stops the loop here: it was not run and won’t be. Don’t try it again; have a helper do it if it’s needed, or carry on without it. (The reason: ${clip(reason)})`
}
/** What the orchestrator is told, once, when a helper's step is handed to it. */
export const handOffNote = (task: string, tool: string, reason: string): string =>
  `Evani.App: ${task} was refused the same step twice (${tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '')}: ${clip(reason, 200)}), so the third try was handed to you instead of being refused again. Do it another way, have another helper do it, or ask the user if it’s really needed.`

/** Apply the bound to a chain result (counting it): a third identical refusal becomes the hand-off. */
export function boundRefusal(book: RefusalBook, r: ChainResult, step: ChainStep, caller: ChainCaller, now: number): ChainResult & { notify?: string } {
  if (r.decision !== 'deny' || !r.by || chainDef(r.by).selfBounded || String(r.reason ?? '').startsWith(HANDED_OFF_MARK)) return r
  const { repeat, first } = book.note(loopKey(caller.projectId, caller.agentId ?? `orchestrator:${caller.session ?? ''}`, step, r.by, r.reason ?? ''), now)
  if (!repeat) return r
  return { ...r, reason: handOffText(caller.role, step.tool_name, r.reason ?? ''), handedOff: true, ...(first && caller.role === 'helper' ? { notify: r.reason ?? '' } : {}) }
}

// ---- The role step (section 5; the T2 part: the same answer every time) ----

// The engine's own coordination tools (Claude Code's sub-agents, tool search): always the orchestrator's.
const NATIVE_COORDINATION = new Set(['Agent', 'Task', 'SendMessage', 'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList', 'ToolSearch'])
// Codex's own collaboration tools: never registered with Evani.App's worker identity and checks.
export const CODEX_COLLAB = /^(?:(?:collaboration|multi_agent|functions)\.)?(?:spawn_agent|send_message|followup_task|wait_agent|list_agents|interrupt_agent|close_agent|resume_agent)$/
export const CODEX_COLLAB_REASON =
  'Use mcp__evani__run_worker (or run_worker_on_account) to launch an Evani.App worker, and worker_status to check it. Native Codex collaboration is not registered with Evani.App’s worker identity and permission controls.'
// Unblocking Evani.App itself (the owner's framework: "the orchestrator can always unblock"): each raises its own card.
export const UNBLOCK_TOOLS: ReadonlySet<string> = new Set(['restart_and_update', 'pause_and_quit'])
// Show and status tools the orchestrator has today by name (orchestratorExecutionCore.ts); T5 gives it the show class.
export const TODAY_ORCHESTRATOR_READS: ReadonlySet<string> = new Set([
  'offer_handoff', 'deliver_file', 'project_goal', 'next_steps_list', 'threads_list_stale', 'list_threads', 'get_thread', 'list_other_pc_threads', 'get_other_pc_thread', 'resource_check',
  'studio_review', 'show_in_chat', 'design_access_status', 'cloud_media_models', 'cloud_media_status', 'key_list', 'key_get', 'worker_status',
  // A rule of the Evani Bible in full (rules_read): reading the rules is every agent's.
  'rules_read',
  // The shared file record's look-ups (Stage 5b C1), show tools for every orchestrator.
  'files_status', 'files_changes', 'files_diff',
  // Evani Workflow's look-ups (orchestratorExecutionCore.ts allows them too): finding and reading a recipe is coordination.
  'workflow_list', 'workflow_read'
])
// Its own notes: read, search and write in its memory folder (Claude Code's file tools; any engine's equivalents).
const MEMORY_READS = new Set(['Read', 'Glob', 'Grep'])
const MEMORY_WRITES = new Set(['Write', 'Edit', 'MultiEdit'])
const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor'])

export const DELEGATE =
  'Delegate this step to a worker. The orchestrator only answers from available context and coordinates workers; workers own execution and task progress, even for a quick command or one-line edit.'
export const MEMORY_BY_SHELL =
  'Your memory folder is yours to read and write, but with Read, Write and Edit (always allowed there), not a shell command. Shell commands go to a worker.'

function inside(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s)

/** The paths a file step names (Read, Write, Edit, Glob, Grep), resolved from its folder. */
export function stepPaths(tool: string, input: unknown, cwd: string): string[] {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const raw = tool === 'Glob' || tool === 'Grep' ? [i.path ?? cwd] : [i.file_path ?? i.notebook_path]
  return raw.filter((p): p is string => typeof p === 'string' && !!p && !p.includes('\0')).map((p) => path.resolve(cwd, p))
}

/** A file step entirely inside the orchestrator's memory folder. */
export function inMemoryFolder(tool: string, input: unknown, memoryDir: string | undefined, cwd: string): boolean {
  if (!memoryDir || !(MEMORY_READS.has(tool) || MEMORY_WRITES.has(tool))) return false
  // A Glob pattern can climb out of its folder ("../"): never inside then (orchestratorExecutionCore.ts ownFolderStep).
  if (tool === 'Glob' && !ownFolderStep(tool, input, { memoryDir, claudeDir: memoryDir, cwd })) return false
  const paths = stepPaths(tool, input, cwd)
  return paths.length > 0 && paths.every((p) => inside(fold(memoryDir), fold(p)))
}

/** A shell command that names the memory folder. */
const shellNamesMemory = (tool: string, input: unknown, memoryDir: string | undefined): boolean => {
  if (!memoryDir || !SHELLS.has(tool)) return false
  const command = String((input as { command?: unknown } | null)?.command ?? '')
  const norm = (s: string) => fold(s.replace(/\\/g, '/'))
  return norm(command).includes(norm(path.resolve(memoryDir)))
}

/**
 * The orchestrator's role step, the same answer for the same step every time on every engine: null to pass it on to
 * the rest of the chain, or why it goes to a worker. Only the app's canonical server name counts for Evani's tools
 * (the Codex endpoint and codexSteps translate theirs to it), so an extension called "evani" borrows nothing.
 */
export function orchestratorRoleDenial(tool: string, input: unknown, o: { originalRequest?: string; memoryDir?: string; cwd?: string; sharedRead?: boolean } = {}): string | null {
  if (o.originalRequest && greetingOnly(o.originalRequest) && (['Agent', 'Task', 'SendMessage'].includes(tool) || /(?:^|__)(?:run_worker|run_worker_on_account|resume_jobs)$/.test(tool))) return GREETING_NO_WORK
  if (CODEX_COLLAB.test(tool)) return CODEX_COLLAB_REASON
  if (NATIVE_COORDINATION.has(tool)) return null
  // A read proven to stay inside an open collaboration's shared folder (TOOL-22; gateChain.ts asks collabReadCore.ts).
  if (o.sharedRead) return null
  const cwd = o.cwd || o.memoryDir || process.cwd()
  if (inMemoryFolder(tool, input, o.memoryDir, cwd)) return null
  // Its own Claude folder (its transcripts) is its own to read too, as on today's path (orchestratorExecutionCore.ts ownFolderStep).
  if (o.memoryDir && MEMORY_READS.has(tool) && ownFolderStep(tool, input, { memoryDir: o.memoryDir, claudeDir: path.dirname(o.memoryDir), cwd })) return null
  if (shellNamesMemory(tool, input, o.memoryDir)) return MEMORY_BY_SHELL
  const own = /^mcp__vibedeck__([^_].*)$/.exec(tool)
  if (!own) return DELEGATE
  const name = own[1]
  if (UNBLOCK_TOOLS.has(name) || TODAY_ORCHESTRATOR_READS.has(name) || ORCHESTRATOR_COLLAB_TOOLS.has(name) || ORCHESTRATOR_TAB_TOOLS.has(name)) return null
  const entry = registryEntry('vibedeck', name)
  if (entry && !entry.planned && (entry.class === 'coordinate' || entry.class === 'secret') && entry.roles.includes('orchestrator')) return null
  return DELEGATE
}

// ---- One answer for one start (the account step) ----

export const AGENT_STARTED_FOR_YOU =
  'Evani.App started this worker for you, in a session of its own (the Agent tool can’t run it inside your session), with exactly your worker, description, prompt and model. Don’t start it again with Agent or run_worker_on_account; its report comes to you as a message. What started:'

export interface StartArgs { subagent_type: string; description: string; prompt: string; model?: string }
type StartResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

/**
 * An Agent call the account step refuses only because its worker runs in a session of its own (another account,
 * OpenAI, a model of the user's own): while the chain drives, Evani.App starts it that way itself, exactly as
 * run_worker_on_account would, so its own notices ("start a fresh worker with the Agent tool") and the account rule
 * never give opposite answers for the same call. The answer for the Agent call (it still doesn't run here), or null
 * for today's refusal: the chain not driving, not that refusal, not the orchestrator's own launch, or nothing to start from.
 */
export async function startForRedirect(o: { redirected: boolean; drives: boolean; tool: string; agentId?: unknown; input: Record<string, unknown>; start: ((args: StartArgs) => Promise<StartResult>) | null }): Promise<string | null> {
  if (!o.redirected || !o.drives || !o.start || !['Agent', 'Task'].includes(o.tool) || o.agentId || o.input.resume) return null
  const args: StartArgs = { subagent_type: String(o.input.subagent_type ?? ''), description: String(o.input.description ?? ''), prompt: String(o.input.prompt ?? ''), ...(typeof o.input.model === 'string' && o.input.model ? { model: o.input.model } : {}) }
  let r: StartResult
  try {
    r = await o.start(args)
  } catch {
    return null
  }
  const said = r.content.map((c) => c.text).join(' ').trim()
  return r.isError ? said : `${AGENT_STARTED_FOR_YOU} ${said}`
}

// ---- The shadow ----

export interface ChainShadowLine {
  at: string
  kind: 'chain'
  engine: ChainEngine
  role: ChainCaller['role']
  tool: string // the step's tool name only: no input, text or secret
  old: { decision: ChainResult['decision']; by?: string }
  chain: { decision: ChainResult['decision']; by?: string }
  ms: number
}

const decisionOf = (r: Pick<ChainResult, 'decision' | 'by'>) => ({ decision: r.decision, ...(r.by ? { by: r.by } : {}) })
/** A shadow line when the old path and the chain decide differently (null when they agree). */
export function shadowDifference(engine: ChainEngine, role: ChainCaller['role'], tool: string, old: Pick<ChainResult, 'decision' | 'by'>, chain: ChainResult, at = new Date()): ChainShadowLine | null {
  if (old.decision === chain.decision) return null
  return { at: at.toISOString(), kind: 'chain', engine, role, tool, old: decisionOf(old), chain: decisionOf(chain), ms: Math.round(chain.ms * 100) / 100 }
}
