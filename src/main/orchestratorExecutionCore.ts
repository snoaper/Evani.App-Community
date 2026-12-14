// Role policy shared by every orchestrator runtime, including custom/local
// models using the SDK and authenticated Codex dispatch. This is
// deliberately an allowlist: new tools and generic/nested execution wrappers
// must not silently give the conversation owner execution capabilities.
import path from 'node:path'
import { directWorkDecision } from './directProjectWorkCore'
import { isAssistantTool } from './assistantTools'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { isMemoryTool, stuckToolOf } from './stuckWorkCore'
import { ORCHESTRATOR_COLLAB_TOOLS, ORCHESTRATOR_TAB_TOOLS } from '../shared/toolRegistry'
import { sharedReadOk } from './collabReadCore'
import { isAssistant } from '../shared/assistant'
import { DELEGATION_REQUIRED } from '../shared/bible/orchestration' // words: the Evani Bible
export { DELEGATION_REQUIRED }

import { ORCHESTRATOR_EXECUTION_RULE } from '../shared/bible/orchestration' // words: the Evani Bible
export { ORCHESTRATOR_EXECUTION_RULE }

const coordination = new Set([
  'Agent', 'Task', 'SendMessage', 'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList', 'ToolSearch'
])
const evaniCoordination = new Set([
  'run_worker', 'run_worker_on_account', 'worker_status',
  'ask_user', 'answer_worker', 'offer_handoff', 'project_goal',
  // A finished file's delivery card (ASK-21): it only shows the card; Open folder only reveals the file.
  'deliver_file',
  // The message hub between agents (docs/agent-hub.md): an orchestrator messages any agent with it.
  'ask_orchestrator',
  'next_steps_list', 'next_steps_update', 'next_steps_review',
  'pause_jobs', 'resume_jobs', 'threads_list_stale', 'threads_archive', 'list_threads', 'get_thread',
  // The other PC's jobs in a synced project, read-only (ORCH-38): checking for a clash before a start is coordination.
  'list_other_pc_threads', 'get_other_pc_thread',
  'research_resolve', 'request_tab', 'resource_check', 'studio_review',
  // Showing the owner something inside the orchestrator's own chat (ORCH-35): it only shows.
  'show_in_chat',
  // Reading a rule of the Evani Bible in full (rules_read): looking up the rules is coordination.
  'rules_read',
  // Status values only: which Claude accounts are signed in and hold the Claude Design permission.
  'design_access_status',
  'cloud_media_models', 'cloud_media_status', 'cloud_media_cancel',
  // The shared file record's look-ups (Stage 5b C1): who is changing which file, every change to it, one diff. Show
  // tools for every orchestrator (design 4.5); offered only while files.notices is on.
  'files_status', 'files_changes', 'files_diff',
  // The owner's rule (2026-10-22): every agent sees which keys exist and asks for first use on the
  // key card. key_list is names only; the orchestrator's key_get gets the owner's OK and gives the
  // key to the project, but never hands it a value (keyFolderGate.ts keyGetFor).
  'key_list', 'key_get',
  // App-bound review of a quarantined package. The tool accepts no execution
  // command; activation still requires the app's independent runtime evidence.
  'custom_tab_import_review',
  // Stage 5 S6's job_plan, offered only while jobs.plans is on: laying out and changing a job's plan is coordination, not
  // execution. (S4's job_resume passes by Stage 6 T5's role policy once tools.orchestratorDirect is on.)
  'job_plan',
  // The thread tools are coordination at any time, not only while a thread looks stuck: each refuses itself only what it
  // really can't do (threadRepairCore.ts: "still working", archived, …). Before 2026-10-30 they passed only through the
  // stuck-work check below, which read the thread's live state, so the same call passed at one moment and was refused
  // at the next (and a multi-id archive failed when any one thread wasn't "stuck"); Evani.App's own help notices tell the
  // orchestrator to use them. Restart & update raises its own card (the owner's framework: "the orchestrator can
  // always unblock"; gateChainCore.ts UNBLOCK_TOOLS).
  'thread_archive', 'thread_edit', 'thread_restart', 'thread_repair', 'thread_restore', 'restart_and_update',
  // ORCH-29: Evani.App runs the check and re-reads the facts itself; the orchestrator only names the thread and why.
  'gate_recheck', 'thread_fix_state',
  // ORCH-36: one thread paused or resumed (an owner's pause only with his own words, checked by Evani.App).
  'thread_pause', 'thread_resume',
  // Evani Workflow (docs/evani-workflow.md): finding, reading, assigning and writing recipes is coordination; following
  // one (workflow_start, workflow_step …) is the helper's, refused to the orchestrator by the tools themselves.
  'workflow_list', 'workflow_read', 'workflow_assign', 'workflow_create', 'workflow_patch', 'workflow_rollback'
])

// EVANI AI's own read-only looks across every project, in her chat only (never a project's orchestrator): the full disk
// check (disk_scan: it measures and lists, deletes nothing, and shows the all-projects Disk clean-up view in her chat,
// where only the owner ticks and confirms). The owner's request, 12 Nov 2026: "update Evani AI so it can do the full
// disc scan".
const ASSISTANT_READS: ReadonlySet<string> = new Set(['disk_scan'])
export function assistantRead(projectId: string | undefined, tool: string): boolean {
  const own = /^mcp__vibedeck__([^_].*)$/.exec(tool)
  return !!own && isAssistant(projectId) && ASSISTANT_READS.has(own[1])
}

// Claude Code's file tools the orchestrator may use on its own Claude folder (ownFolderStep).
const OWN_READS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep'])
const OWN_WRITES: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit'])

/** The orchestrator's own folders: its memory folder, and the Claude project folder holding it (its transcripts). */
export interface OwnFolders {
  memoryDir: string
  claudeDir: string // path.dirname(memoryDir): the session transcripts and the memory folder
  cwd?: string // where relative paths start (the session's folder, else the project's)
}

const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
function within(dir: string, file: string): boolean {
  const rel = path.relative(fold(path.resolve(dir)), fold(path.resolve(file)))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * A file step entirely inside the orchestrator's own Claude folder: Read, Glob and Grep anywhere in it (its transcripts
 * and memory), Write, Edit and MultiEdit only in its memory folder. The same answer whatever the thread state, trigger
 * or Settings switch. Everything else (the project, any other folder) is not its own.
 */
export function ownFolderStep(tool: string, input: unknown, f: OwnFolders): boolean {
  const reading = OWN_READS.has(tool)
  if (!reading && !OWN_WRITES.has(tool)) return false
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const cwd = f.cwd || f.memoryDir
  // A Glob pattern can name its own folder: never one that climbs out ("../"); an absolute one is where it searches.
  const absPattern = tool === 'Glob' && typeof i.pattern === 'string' && path.isAbsolute(i.pattern) ? i.pattern.replace(/[*?[{].*$/, '') || i.pattern : null
  if (tool === 'Glob' && typeof i.pattern === 'string' && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(i.pattern)) return false
  const raw: unknown[] = tool === 'Glob' || tool === 'Grep' ? (i.path === undefined && absPattern ? [absPattern] : [i.path ?? cwd, ...(absPattern ? [absPattern] : [])]) : [i.file_path]
  const paths = raw.filter((p): p is string => typeof p === 'string' && !!p && !p.includes('\0')).map((p) => path.resolve(cwd, p))
  if (paths.length !== raw.length || !paths.length) return false
  const root = reading ? f.claudeDir : f.memoryDir
  return paths.every((p) => within(root, p))
}

let ownFolders: ((projectId: string, cwd?: string) => OwnFolders | null) | null = null
/** Registered by gateChain.ts (the project's account and folder); none, and nothing passes by it. */
export function setOwnFolders(fn: typeof ownFolders): void {
  ownFolders = fn
}

export function orchestratorExecutionDenial(tool: string, originalRequest?: string): string | null {
  if (originalRequest && greetingOnly(originalRequest) && (['Agent', 'Task', 'SendMessage'].includes(tool) || /(?:^|__)(?:run_worker|run_worker_on_account|resume_jobs)$/.test(tool))) return GREETING_NO_WORK
  if (/^(?:(?:collaboration|multi_agent|functions)\.)?(?:spawn_agent|send_message|followup_task|wait_agent|list_agents|interrupt_agent|close_agent|resume_agent)$/.test(tool)) {
    return 'Use mcp__evani__run_worker (or run_worker_on_account) to launch an Evani.App worker, and worker_status to check it. Native Codex collaboration is not registered with Evani.App’s worker identity and permission controls.'
  }
  if (coordination.has(tool)) return null
  // Only the app's canonical SDK namespace is trusted here. Codex dispatch
  // translates its authenticated endpoint to this name; an SDK extension
  // called "evani" must not borrow coordination authority by naming a tool.
  const own = /^mcp__vibedeck__([^_].*)$/.exec(tool)
  // The collab tools: the owner's word (ORCH-27); a custom tab's reads and actions: TOOL-09.
  return own && (evaniCoordination.has(own[1]) || ORCHESTRATOR_COLLAB_TOOLS.has(own[1]) || ORCHESTRATOR_TAB_TOOLS.has(own[1])) ? null : DELEGATION_REQUIRED
}

// Only the SDK hook envelope (or an app-bound own-session wrapper) supplies
// agent_id. Never read identity from tool_input, owner, role or independent.
export function executionRoleForHook(input: { agent_id?: unknown }, knownWorker: (id: string) => boolean): 'worker' | 'orchestrator' {
  return typeof input.agent_id === 'string' && input.agent_id !== 'orchestrator' && knownWorker(input.agent_id) ? 'worker' : 'orchestrator'
}

export function orchestratorExecutionHook(input: { hook_event_name?: string; tool_name?: string; agent_id?: unknown }, knownWorker: (id: string) => boolean, originalRequest?: string): object {
  if (input.hook_event_name !== 'PreToolUse' || executionRoleForHook(input, knownWorker) === 'worker') return {}
  const why = orchestratorExecutionDenial(String(input.tool_name ?? ''), originalRequest)
  return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {}
}

// "Keep the goal moving" (src/shared/keepGoalMoving.ts): the one narrow way past DELEGATION_REQUIRED.
// Registered by stuckWork.ts (the Settings switch, the stuck check and the audit log); none
// registered, or the switch off, and every answer is exactly the synchronous policy above.
// `audit`: write the audit line (only the PreToolUse hook does, so each direct use is logged once).
export type StuckWorkCheck = (projectId: string, tool: string, toolInput: unknown, o: { cwd?: string; audit?: boolean }) => Promise<boolean>
let stuckWorkCheck: StuckWorkCheck | null = null
export function setStuckWorkCheck(fn: StuckWorkCheck | null): void {
  stuckWorkCheck = fn
}

// Stage 6 T2 (gateChain.ts): the one chain's role step. With tools.gateChain on it answers instead of the name list and
// the stuck-work exception below (`decide` gives a string or null); otherwise `decide` gives undefined and today's
// answer stands, and `observe` notes (in the shadow) where the chain would have answered differently.
export interface RoleStep {
  // `bound`: the conversation whose refusals this call counts toward (the refusal-loop bound), when no hook chain counts them.
  decide(projectId: string | undefined, tool: string, toolInput: unknown, originalRequest: string | undefined, cwd: string | undefined, bound?: string, projectWork?: boolean): string | null | undefined
  observe(projectId: string | undefined, tool: string, toolInput: unknown, originalRequest: string | undefined, cwd: string | undefined, today: string | null): void
}
let roleStep: RoleStep | null = null
export function setRoleStep(step: RoleStep | null): void {
  roleStep = step
}

// `bound`: an OpenAI orchestrator's call (its tools endpoint, its chat's own steps): its refusals count toward the
// one chain's refusal-loop bound, as a Claude Code session's do in its hook chain.
export async function orchestratorDenialFor(projectId: string | undefined, tool: string, toolInput: unknown, originalRequest?: string, o: { cwd?: string; audit?: boolean; bound?: string } = {}): Promise<string | null> {
  const direct = await directWorkDecision(projectId, tool)
  if (direct) return direct
  if (assistantRead(projectId, tool) || isAssistantTool(projectId, tool)) return null
  const chain = roleStep?.decide(projectId, tool, toolInput, originalRequest, o.cwd, o.bound, direct === null)
  if (chain !== undefined) return chain
  if (direct === null) return null
  const today = await todayDenialFor(projectId, tool, toolInput, originalRequest, o)
  try { roleStep?.observe(projectId, tool, toolInput, originalRequest, o.cwd, today) } catch { /* the shadow never changes the answer */ }
  return today
}

async function todayDenialFor(projectId: string | undefined, tool: string, toolInput: unknown, originalRequest?: string, o: { cwd?: string; audit?: boolean } = {}): Promise<string | null> {
  const why = orchestratorExecutionDenial(tool, originalRequest)
  if (why !== DELEGATION_REQUIRED || !projectId) return why
  // Its own Claude folder (transcripts and memory) is its own, always: no thread state, trigger or switch decides it.
  try {
    const own = ownFolders?.(projectId, o.cwd)
    if (own && ownFolderStep(tool, toolInput, own)) return null
  } catch { /* no folder known: the answer below stands */ }
  // A read proven to stay inside this project's open collaboration shared folder (TOOL-22): every party's to read.
  if (sharedReadOk(projectId, tool, toolInput, o.cwd)) return null
  // The stuck-work exception (its Settings switch): today only a .md note it could still name outside the above.
  if (!stuckWorkCheck || (!stuckToolOf(tool) && !isMemoryTool(tool))) return why
  try {
    return (await stuckWorkCheck(projectId, tool, toolInput, o)) ? null : why
  } catch {
    return why
  }
}

export async function orchestratorExecutionHookFor(projectId: string, input: { hook_event_name?: string; tool_name?: string; tool_input?: unknown; agent_id?: unknown; cwd?: string }, knownWorker: (id: string) => boolean, originalRequest?: string): Promise<object> {
  if (input.hook_event_name !== 'PreToolUse') return {}
  if (executionRoleForHook(input, knownWorker) === 'worker') {
    if (String(input.tool_name ?? '').startsWith('mcp__tess__') || assistantRead(projectId, String(input.tool_name ?? ''))) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Only EVANI AI’s main chat can use this tool.' } }
    }
    return {}
  }
  // An unregistered helper cannot inherit the ongoing owner's direct turn.
  if (input.agent_id) return orchestratorExecutionHook(input, knownWorker, originalRequest)
  const why = await orchestratorDenialFor(projectId, String(input.tool_name ?? ''), input.tool_input, originalRequest, { cwd: input.cwd, audit: true })
  return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {}
}
