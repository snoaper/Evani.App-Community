// A worker in a session of its own, on its own usage account (src/shared/workerAccount.ts
// decides when; workerAccount.ts runs it). Pure: no Electron. tests/workerAccount.test.mjs.
//
// The session is set up from the orchestrator's own options, built for the worker's account
// (orchestrator.ts orchestratorOptions with `account`), so it gets every guard a worker in
// the orchestrator's session gets (the data guard, the publish and real-input holds, the
// folder lock, Restart & update's pause, the add-ins...). Then:
//   - it runs AS the worker: Claude Code's main-thread agent (its prompt, model and effort)
//   - a fresh conversation (never the orchestrator's), with its own session id
//   - no workers of its own (no Agent tool) and no run_worker_on_account
//   - its environment is exactly the one built for its account: only that account's
//     sign-in folder (CLAUDE_CONFIG_DIR). Anything else is refused, never mixed.
//   - every hook hears it as the worker it is (agent_id = its run id), and its end (Stop)
//     as a worker's end (SubagentStop), so Threads, the add-ins and Stop treat it as one;
//     a Stop while its background commands still run isn't its end (workerWaitCore.ts).

import type { HookCallback, HookCallbackMatcher, HookEvent, Options } from '@anthropic-ai/claude-agent-sdk'
import { formatWorkerReport, type WorkerReportInput } from '../shared/workerReportFrame'
import { ORCHESTRATOR_ONLY_NAMES } from '../shared/toolRegistry'

export const RUN_WORKER_TOOL_NAME = 'run_worker_on_account'
export const RUN_WORKER_TOOL_FULL_NAME = `mcp__vibedeck__${RUN_WORKER_TOOL_NAME}`
// Stage 6 T8 (oneStartCore.ts): run_worker, the one start tool, by its full name; a helper has neither name.
export const ONE_START_TOOL_FULL_NAME = 'mcp__vibedeck__run_worker'

export const RUN_WORKER_TOOL_DESCRIPTION =
  'Start a worker in a session of its own using the project routing and account choices. Claude orchestrators: use it when Evani.App redirects an Agent call to another account; ' +
  'pass the same subagent_type, description and prompt. OpenAI orchestrators: use run_worker or this tool directly for worker launches. It returns at once; ' +
  'the worker’s report comes to you later as a message starting with <worker-report>. Acknowledge briefly, then wait for that report without polling or repeating worker progress in the parent chat. ' +
  'On an OpenAI account the worker runs as a Codex agent (OpenAI’s Codex CLI, in the project folder) on any model that account’s Codex offers; ' +
  'pass model to pick one (a model the account doesn’t offer is refused and the reply lists the ones it does), or leave it out for the account’s Astra model (the Codex model made for coding).'

// Claude Code's sign-in settings: a worker's environment has its own account's only.
const LOGIN_ENV = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN']

export interface OwnSessionSpec {
  worker: string // its agent name (e.g. "sonnet-medium")
  runId: string // its id in Threads (the agent_id its hooks see)
  sessionId: string // its own conversation
  env: Record<string, string> // built for its account
  configDir: string // that account's sign-in folder
  defaultConfigDir: string // where Claude Code looks when CLAUDE_CONFIG_DIR isn't set
  // Its turn ended with background work still running (workerWaitCore.ts holdEnd): not its end, so
  // its Stop isn't passed on as SubagentStop. Same input, same answer.
  holdEnd?: (input: unknown) => boolean
}

// The sign-in folder a session with this environment uses.
export const configDirOfEnv = (env: Record<string, string | undefined>, defaultConfigDir: string): string => env.CLAUDE_CONFIG_DIR || defaultConfigDir

const sameDir = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()

// Its hooks hear it as the worker: its run id and type on every event.
function asWorker(cb: HookCallback, spec: OwnSessionSpec, end = false): HookCallback {
  return async (input, toolUseId, options) => {
    // Waiting for its background work: it isn't done, so its end hooks don't run yet.
    if (end && spec.holdEnd?.(input)) return {}
    const tagged: any = { ...input, agent_id: spec.runId, agent_type: spec.worker }
    if (end) {
      tagged.hook_event_name = 'SubagentStop'
      tagged.agent_transcript_path = (input as any).transcript_path
    }
    return cb(tagged, toolUseId, options)
  }
}

const wrap = (matchers: HookCallbackMatcher[] | undefined, spec: OwnSessionSpec, end = false): HookCallbackMatcher[] =>
  (matchers ?? []).map((m) => ({ ...m, hooks: m.hooks.map((cb) => asWorker(cb, spec, end)) }))

// Its account's sign-in folder, and no other sign-in setting at all.
function accountEnv(spec: Pick<OwnSessionSpec, 'env' | 'configDir' | 'defaultConfigDir'>): Record<string, string> {
  const env: Record<string, string> = { ...spec.env }
  const dir = configDirOfEnv(env, spec.defaultConfigDir)
  if (!sameDir(dir, spec.configDir)) throw new Error('The worker’s environment points at another account’s sign-in, so it wasn’t started.')
  // An added account: no token or other setting that would make it sign in as someone else.
  if (!sameDir(spec.configDir, spec.defaultConfigDir)) for (const key of LOGIN_ENV) if (key !== 'CLAUDE_CONFIG_DIR') delete env[key]
  return env
}

export function ownSessionOptions(base: Options, spec: OwnSessionSpec): Options {
  const def = base.agents?.[spec.worker]
  if (!def) throw new Error(`There is no worker called ${spec.worker} in this project.`)
  const env = accountEnv(spec)

  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {}
  for (const [event, matchers] of Object.entries(base.hooks ?? {}) as [HookEvent, HookCallbackMatcher[]][]) {
    // Its own prompt isn't the user's, and it has no workers to start.
    if (event === 'UserPromptSubmit' || event === 'SubagentStart' || event === 'Stop') continue
    // A worker's end: its session's Stop, heard as SubagentStop (the add-ins may still send it back to run a check).
    if (event === 'SubagentStop') hooks.Stop = wrap(matchers, spec, true)
    else hooks[event] = wrap(matchers, spec)
  }
  // Its Stop is always heard by holdEnd, even with no end hooks to pass it on to.
  if (spec.holdEnd && !hooks.Stop?.length) {
    const hold = spec.holdEnd
    hooks.Stop = [{ hooks: [async (input) => (hold(input), {})] }]
  }

  const out: Options = {
    ...base,
    agent: spec.worker,
    ...(def.model ? { model: def.model } : {}),
    hooks,
    env,
    sessionId: spec.sessionId,
    disallowedTools: [...new Set([...(base.disallowedTools ?? []), ...HELPER_REMOVED_TOOLS])],
    allowedTools: (base.allowedTools ?? []).filter((t) => !HELPER_REMOVED_TOOLS.includes(t))
  }
  if (def.effort !== undefined) out.effort = def.effort as Options['effort']
  else delete out.effort
  // The worker's own prompt, not the orchestrator's; a conversation of its own.
  delete out.systemPrompt
  delete out.resume
  delete out.resumeSessionAt
  delete out.forkSession
  delete out.continue
  return out
}

// ---- A helper session: a tab's own AI with a worker's tools (the Motion tab's Motion AI) ----
// The same options a worker in a session of its own gets (built from orchestratorOptions for the
// project's account): every MCP server and `vibedeck` tool, the shell, file, browser and media tools,
// the hooks (data guard, key guard, folder lock, publish and real-input holds, Restart & update's
// pause...), the permission mode and the approval cards (the caller's canUseTool). The differences:
//   - it isn't a thread: no SubagentStart/Stop (its turn's end isn't a worker's delivery) and no
//     Notification (the tab shows its own state), and no UserPromptSubmit (its prompt isn't the user's
//     chat). Every other hook hears it as the agent `id`, which isHelperSession() knows, so the
//     orchestrator-only rule treats it as a worker;
//   - its own prompt and conversation (never the orchestrator's), no workers of its own.
// The caller (motion.ts via motionAiSessionCore.ts) adds its own model, folder, prompt and tools.

export interface HelperSessionSpec {
  id: string // the agent id its hooks see (registered with registerHelperSession)
  name: string // shown as its agent type
  env: Record<string, string> // built for its account
  configDir: string
  defaultConfigDir: string
}

export function helperSessionOptions(base: Options, spec: HelperSessionSpec): Options {
  const env = accountEnv(spec)
  const tag: OwnSessionSpec = { worker: spec.name, runId: spec.id, sessionId: '', env, configDir: spec.configDir, defaultConfigDir: spec.defaultConfigDir }
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {}
  for (const [event, matchers] of Object.entries(base.hooks ?? {}) as [HookEvent, HookCallbackMatcher[]][]) {
    if (HELPER_SKIPPED_EVENTS.includes(event)) continue
    hooks[event] = wrap(matchers, tag)
  }
  const out: Options = {
    ...base,
    hooks,
    env,
    disallowedTools: [...new Set([...(base.disallowedTools ?? []), ...HELPER_REMOVED_TOOLS])],
    allowedTools: (base.allowedTools ?? []).filter((t) => !HELPER_REMOVED_TOOLS.includes(t))
  }
  for (const k of ['agents', 'agent', 'systemPrompt', 'resume', 'resumeSessionAt', 'forkSession', 'continue', 'sessionId'] as const) delete (out as Record<string, unknown>)[k]
  return out
}

// What a worker in a session of its own doesn't have either (ownSessionOptions): no workers of its own.
export const HELPER_REMOVED_TOOLS: readonly string[] = ['Agent', 'Task', 'mcp__tess', ...ORCHESTRATOR_ONLY_NAMES]
export const HELPER_SKIPPED_EVENTS: readonly HookEvent[] = ['UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Notification']

// The helper sessions running now, per project: agent id -> its name (cards and checkpoints say who asks)
// and the folders outside the project it may also write (the folder lock, activity.ts). The
// orchestrator-only rule (orchestrator.ts) counts them as workers.
const helpers = new Map<string, Map<string, { name: string; writable: string[] }>>()
export function registerHelperSession(projectId: string, id: string, name: string, writable: string[] = []): () => void {
  let m = helpers.get(projectId)
  if (!m) helpers.set(projectId, (m = new Map()))
  const entry = { name, writable: [...writable] }
  m.set(id, entry)
  return () => {
    const now = helpers.get(projectId)
    if (now?.get(id) === entry) now.delete(id)
    if (now && !now.size) helpers.delete(projectId)
  }
}
export const isHelperSession = (projectId: string, id: unknown): boolean => typeof id === 'string' && !!helpers.get(projectId)?.has(id)
export const helperSessionName = (projectId: string, id: unknown): string | undefined => (typeof id === 'string' ? helpers.get(projectId)?.get(id)?.name : undefined)
export const helperWritable = (projectId: string, id: unknown): string[] => (typeof id === 'string' ? helpers.get(projectId)?.get(id)?.writable ?? [] : [])

// The message its orchestrator gets when it ends: framed like a task notification, with its
// whole final report (cut with a pointer to the saved full text), src/shared/workerReportFrame.ts.
export function workerReportMessage(o: Omit<WorkerReportInput, 'tool'>): string {
  return formatWorkerReport({ ...o, tool: RUN_WORKER_TOOL_NAME })
}

// Why an Agent call was refused: start it on its own account instead.
// `forProject`: the user put all of this project's workers on that account ("Run this project on"
// an OpenAI account in the chat header), not just this one. `how`: how they run there (default: as Codex agents).
export function redirectReason(o: { worker: string; accountLabel: string; ownLabel: string; forProject?: boolean; how?: string }): string {
  const who = o.forProject ? `The user put this project's workers on ${o.accountLabel} (they run there ${o.how ?? 'as Codex agents'})` : `The user chose ${o.accountLabel} for this worker`
  return (
    `${who}, and you run on ${o.ownLabel}, so it can't run inside your session. ` +
    `Start it now with the ${RUN_WORKER_TOOL_FULL_NAME} tool instead, with exactly the same subagent_type ("${o.worker}"), description and prompt ` +
    `(if that tool isn't loaded yet, load it first with ToolSearch "select:${RUN_WORKER_TOOL_FULL_NAME}"). ` +
    "Don't pick another worker or account for it, and don't tell the user it failed: it starts there, and its report comes to you as a message."
  )
}
