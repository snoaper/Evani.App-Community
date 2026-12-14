// Evani.App's tools for Codex workers (OpenAI's Codex CLI, codexRunCore.ts), which
// can't use the in-process `vibedeck` server Claude agents get. Evani.App runs a
// tiny MCP endpoint on this computer only (127.0.0.1, deviceMcpHttp.ts), and each
// Codex run is pointed at it with its own bearer token, which is bound to the run's
// project (and, for a worker, to its run) and dropped when the run ends. It offers
// the four device tools (list_devices, request_device, release_device,
// unlock_device), with the same lease and approval checks (deviceDeskCore.ts), and
// to a worker run QQloop's request_review (docs/qqloop.md), answered by the same
// controller as a Claude worker's (qqLoopControl.ts requestReviewFor), with the run
// as its builder, and custom tabs' actions and reads (custom_tab_actions, _read,
// _call: customTabActionsCore.ts, the same checks and cards as a Claude agent's).
// Milestone tools use the shared definitions and controller (planCore.ts,
// planTool.ts, planControl.ts), with the authenticated run as their caller.
// Every other tool a Claude worker gets comes through the SharedToolDesk below
// (codexSharedTools.ts; docs/codex-workers.md), to worker runs only.
// So nothing a Codex worker can do here is more than a Claude worker in the same
// project can (tests/codexToolParity.test.mjs).
//
// MCP over streamable HTTP, the plain-JSON way: each POST carries one JSON-RPC
// message and gets one JSON answer (or 202 for a notification); there's no event
// stream (GET is 405) and no session. No Electron: tests/devicePin.test.mjs
// drives it in Node, and scripts/codex-device-tools-check.mjs points the real
// Codex CLI at it (no model call, no quota).

import { timingSafeEqual } from 'node:crypto'
import { isAssistant } from '../shared/assistant'
import { orchestratorDenialFor } from './orchestratorExecutionCore'
import { z } from 'zod'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { QQ_LABEL, QQ_TOOL, QQ_TOOL_DESCRIPTION, QQ_UNAVAILABLE_TEXT } from '../shared/qqLoop'
import { requestReviewShape } from './qqLoopCore'
import { DEVICE_TOOL_NAMES, HEADSET_ACTIONS, HEADSET_ARG_WORDS, HEADSET_PREVIEW_DESCRIPTION, LIST_DEVICES_DESCRIPTION, RELEASE_DEVICE_DESCRIPTION, REQUEST_DEVICE_DESCRIPTION, UNLOCK_DEVICE_DESCRIPTION, type ToolResult } from './deviceDeskCore'
import { CUSTOM_TAB_ACTIONS_PROMPT_NOTE, CUSTOM_TAB_TOOL_NAMES } from '../shared/customTabs'
import { ACTIONS_TOOL_DESCRIPTION, CALL_TOOL_DESCRIPTION, READ_TOOL_DESCRIPTION, TOOL_ARG_WORDS } from '../shared/customTabActions'
import { ORCHESTRATOR_HANDOFF_NOTE, ORCHESTRATOR_PLAN_NOTE, WORKER_PLAN_NOTE } from '../shared/milestones'
import { PLAN_TOOLS, PLAN_TOOLS_LIVING, planToolDefs } from './planCore'
import { WORKER_PLAN_NOTE_LIVING } from '../shared/jobPlans'
import { noteToolListing } from '../shared/toolsShadow'
import { planForRun } from './planTool'

export const CODEX_TOOLS_SERVER = 'evani' // the server's name in Codex's config ("evani.unlock_device")
export const CODEX_TOOLS_TOKEN_ENV = 'EVANI_DEVICES_TOKEN' // its *TOKEN* name keeps it out of Codex's shell commands
export const MCP_PATH = '/mcp'
export const MAX_BODY = 64 * 1024
// The registered catalog includes reports of 100,000 characters, and file
// bundles. Use the same hard ceiling as Codex's own preflight hook for these.
export const MAX_PROJECT_TOOL_BODY = 8 * 1024 * 1024

// Who a token belongs to: a run in a project. `runId` only for a worker run (its Threads row,
// the builder of its QQloop); a run without one never gets request_review.
export interface McpCaller {
  projectId: string
  runId?: string
  role?: 'orchestrator'
  releaseBash?: ReleaseBash
}

// Attached to the worker's token by the host, never to the shared tool catalog.
export interface ReleaseBash {
  readonly projectId: string
  readonly runId: string
  live(): boolean
  run(command: string, signal: AbortSignal): Promise<ToolResult>
}
export const RELEASE_BASH = 'launch_pad_release_bash'
const releaseInput = z.object({ command: z.string().min(1).max(600) }).strict()
const releaseTool = {
  name: RELEASE_BASH,
  description: 'Launch Pad’s protected Git Bash tool for this release only (ASK-26). Supply the exact one-line command from the release brief, including its release checkout.',
  inputSchema: z.toJSONSchema(releaseInput)
}
function releaseFor(caller: McpCaller, server?: string): ReleaseBash | undefined {
  if (!caller.runId || caller.role || (server && server !== 'evani')) return
  const route = caller.releaseBash
  return route && route.projectId === caller.projectId && route.runId === caller.runId && route.live() ? route : undefined
}

// A worker's request_review call (qqLoopControl.ts requestReviewFor); `signal` aborts when the
// HTTP request closes before the answer.
export type CodexReviewHandler = (projectId: string, runId: string, args: unknown, signal: AbortSignal) => Promise<ToolResult>

export interface DeviceToolsDesk {
  toolList(projectId: string): Promise<ToolResult>
  toolRequest(projectId: string, args: any): Promise<ToolResult>
  toolRelease(projectId: string, args: any): Promise<ToolResult>
  toolUnlock(projectId: string, args: any): Promise<ToolResult>
  toolHeadset(projectId: string, args: any): Promise<ToolResult>
}

const str = (maxLength: number, description: string) => ({ type: 'string', minLength: 1, maxLength, description })

export const CODEX_DEVICE_TOOLS = [
  { name: DEVICE_TOOL_NAMES.list, description: LIST_DEVICES_DESCRIPTION, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: DEVICE_TOOL_NAMES.request,
    description: REQUEST_DEVICE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { device: str(200, 'Which device: its name as list_devices shows it, or "phone" / "tablet" when there is only one'), plan: str(600, 'The work you will do on it, in plain words. Required.') },
      required: ['device', 'plan'],
      additionalProperties: false
    }
  },
  {
    name: DEVICE_TOOL_NAMES.release,
    description: RELEASE_DEVICE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { device: str(200, 'Which device'), note: { type: 'string', maxLength: 400, description: 'Optional: one line on what you did or found' } },
      required: ['device'],
      additionalProperties: false
    }
  },
  {
    name: DEVICE_TOOL_NAMES.unlock,
    description: UNLOCK_DEVICE_DESCRIPTION,
    inputSchema: { type: 'object', properties: { device: str(200, 'Which device: its name as list_devices shows it, or "phone" / "tablet" when there is only one') }, required: ['device'], additionalProperties: false }
  },
  {
    name: DEVICE_TOOL_NAMES.headset,
    description: HEADSET_PREVIEW_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: [...HEADSET_ACTIONS], description: HEADSET_ARG_WORDS.action }, device: str(200, HEADSET_ARG_WORDS.device), url: str(2000, HEADSET_ARG_WORDS.url) },
      required: ['action', 'device'],
      additionalProperties: false
    }
  }
]

// QQloop's request_review, with the input Claude workers' tool takes (qqReviewTool.ts).
const reviewInput = z.object(requestReviewShape)
const { $schema: _schema, ...reviewSchema } = z.toJSONSchema(reviewInput, { io: 'input' }) as Record<string, unknown>
export const CODEX_REVIEW_TOOL = {
  name: QQ_TOOL,
  description: QQ_TOOL_DESCRIPTION,
  inputSchema: reviewSchema,
  annotations: { readOnlyHint: true, title: `${QQ_LABEL} review` }
}

// How Codex's hooks name it (codexGuardCore.ts: MCP tools as mcp__<server>__<tool>).
export const QQ_CODEX_TOOL_FULL_NAME = `mcp__${CODEX_TOOLS_SERVER}__${QQ_TOOL}`

export const CODEX_PLAN_TOOLS = PLAN_TOOLS.map(({ name, description, shape }) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(z.object(shape), { io: 'input' })
  return { name, description, inputSchema }
})
// Stage 5 S6 (jobs.plans on): the living plan tools (a re-plan with a reason; no "blocked" step state), the same
// definitions Claude agents get (planCore.ts planToolDefs). The switch is read through a setter (src/main/jobPlans.ts),
// so this file stays Electron-free.
export const CODEX_PLAN_TOOLS_LIVING = PLAN_TOOLS_LIVING.map(({ name, description, shape }) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(z.object(shape), { io: 'input' })
  return { name, description, inputSchema }
})
let plansLiving: () => boolean = () => false
export const setCodexPlansLiving = (fn: () => boolean): void => { plansLiving = fn }
const codexPlanTools = () => (plansLiving() ? CODEX_PLAN_TOOLS_LIVING : CODEX_PLAN_TOOLS)

// Custom tabs' actions and reads (customTabActionsCore.ts), the same three tools Claude agents get
// (customTabTool.ts), through the same checks and cards.
export interface CodexTabDesk {
  actions(projectId: string, who: string, args: unknown): Promise<ToolResult>
  read(projectId: string, who: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  call(projectId: string, who: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
}
// customTabs.ts registers it at start (kept here, not imported there, so no import cycle).
let tabDesk: CodexTabDesk | null = null
export const setCodexTabDesk = (d: CodexTabDesk | null): void => {
  tabDesk = d
}
export const codexTabDesk = (): CodexTabDesk | null => tabDesk

const tabArgs = { type: 'object', additionalProperties: true, description: TOOL_ARG_WORDS.arguments }
export const CODEX_TAB_TOOLS = [
  {
    name: CUSTOM_TAB_TOOL_NAMES.actions,
    description: ACTIONS_TOOL_DESCRIPTION,
    inputSchema: { type: 'object', properties: { tab: { type: 'string', maxLength: 100, description: TOOL_ARG_WORDS.only } }, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  {
    name: CUSTOM_TAB_TOOL_NAMES.read,
    description: READ_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { tab: str(100, TOOL_ARG_WORDS.tab), name: str(100, TOOL_ARG_WORDS.name), arguments: tabArgs, offset: { type: 'integer', minimum: 0, description: TOOL_ARG_WORDS.offset } },
      required: ['tab', 'name'],
      additionalProperties: false
    }
  },
  {
    name: CUSTOM_TAB_TOOL_NAMES.call,
    description: CALL_TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { tab: str(100, TOOL_ARG_WORDS.tab), action: str(100, TOOL_ARG_WORDS.action), arguments: tabArgs, offset: { type: 'integer', minimum: 0, description: TOOL_ARG_WORDS.offset } },
      required: ['tab', 'action'],
      additionalProperties: false
    }
  }
]

// ---- Every other Evani.App tool a Claude worker gets ----
//
// A Claude worker has no tools list, so it inherits its project's whole `vibedeck` server
// (orchestrator.ts projectVibedeckTools, update.ts vibedeckServerTools). A Codex worker run gets the
// same tools here, each from its ONE definition (name, description, input, handler): the input is
// checked with the definition's own zod shape, and the call goes through the same checks and cards as
// a Claude worker's step (codexSharedTools.ts), with the run as the caller. Not here:
//   - callers outside a registered project session use the standalone device and tab routes;
//   - run_worker_on_account: the orchestrator's alone (a Claude worker is refused it too: workerAccount.ts);
//   - CODEX_WORKER_TOOL_EXCEPTIONS below, each with its reason (docs/codex-workers.md).
// A shared tool's answer, as its handler gives it (text, and pictures for the tools that take one).
// structuredContent: a refusal's machine-readable form (codexOrchestratorTools.ts refusal), passed on as is.
export type SharedToolResult = { content: unknown[]; isError?: boolean; structuredContent?: Record<string, unknown> }

export interface SharedToolDesk {
  // The `vibedeck` server's tools a Claude worker in this project gets now (rebuilt each time, so a
  // tool that comes and goes with a setting, like a local video model, follows it).
  definitions(projectId: string): readonly SdkMcpToolDefinition<any>[]
  // One call by a worker run, its input already checked: refusals, cards and the handler (codexSharedTools.ts).
  call(projectId: string, runId: string, def: SdkMcpToolDefinition<any>, args: Record<string, unknown>, signal: AbortSignal): Promise<SharedToolResult>
  end?(projectId: string, runId: string): void
  orchestratorDefinitions?(projectId: string, runId: string): readonly SdkMcpToolDefinition<any>[]
  orchestratorCall?(projectId: string, def: SdkMcpToolDefinition<any>, args: Record<string, unknown>, signal: AbortSignal, runId: string): Promise<SharedToolResult>
}
// codexSharedTools.ts registers it at start (kept here, not imported there, so no import cycle).
let sharedDesk: SharedToolDesk | null = null
let desktopDesk: SharedToolDesk | null = null
let assistantDesk: SharedToolDesk | null = null
type Namespace = 'evani' | 'desktop' | 'tess'
const assistantCaller = (caller: McpCaller) => caller.role === 'orchestrator' && !!caller.runId && isAssistant(caller.projectId)
export const setSharedToolDesk = (d: SharedToolDesk | null, server: Namespace = 'evani'): void => {
  if (server === 'desktop') desktopDesk = d
  else if (server === 'tess') assistantDesk = d
  else sharedDesk = d
}
export const sharedToolDesk = (server: Namespace = 'evani'): SharedToolDesk | null =>
  server === 'tess' ? assistantDesk : server === 'desktop' ? desktopDesk : sharedDesk
export const CODEX_DESKTOP_PATH = `${MCP_PATH}/desktop`
export const CODEX_ASSISTANT_PATH = `${MCP_PATH}/tess`

export { CODEX_RUN_META } from './toolCallIdentity'

// The orchestrator's own: Claude workers never have it either.
// The thread repair tools too (threadRepairCore.ts REPAIR_TOOL_NAMES): workers never archive, edit, restart or repair threads.
import { ORCHESTRATOR_ONLY_TOOLS } from '../shared/toolRegistry'
export { ORCHESTRATOR_ONLY_TOOLS }

// Tools a Claude worker has that a Codex worker doesn't, and why. Keep it short: every entry is a
// difference between the two (tests/codexToolParity.test.mjs fails on any other gap).
export const CODEX_WORKER_TOOL_EXCEPTIONS: Readonly<Record<string, string>> = {
  pause_and_quit:
    'It pauses all work at a safe point and resumes it after. A Codex run can’t be held at a step and carried on later (it runs to its end), ' +
    'so a Codex worker calling it would end its own run instead of being paused and resumed; closing Evani.App is the orchestrator’s and the user’s call.',
  restart_and_update:
    'The same pause and resume as pause_and_quit, and only in Evani.App’s own project, where the project rules say Restart & update is started by the user or the orchestrator.'
}

// Evani.App's own MCP servers besides `vibedeck` that a Claude worker gets, when a Codex worker doesn't
// (x-share is given to Codex as the same server: workerAccount.ts codexStdioServerConfig).
export const CODEX_WORKER_SERVER_EXCEPTIONS: Readonly<Record<string, string>> = {}

// Whether a Claude worker's tool goes through the shared desk for a Codex worker.
// Stage 6 T8 (tools.oneStart on): an OpenAI helper that calls a start tool gets the one answer every engine gives a helper
// (oneStartCore.ts ONLY_ORCHESTRATOR_STARTS), set by workerAccount.ts so this file reads no switch; null: "Unknown tool", as today.
let helperStartAnswer: (() => string | null) | null = null
export function setHelperStartAnswer(fn: (() => string | null) | null): void {
  helperStartAnswer = fn
}
export const sharedForCodex = (name: string): boolean => !ORCHESTRATOR_ONLY_TOOLS.has(name) && !(name in CODEX_WORKER_TOOL_EXCEPTIONS)

// A definition's input as JSON Schema for tools/list (the same conversion as the plan tools'). A shape
// zod can't write out gets an open object; the call is still checked with the shape itself.
function inputSchemaOf(def: SdkMcpToolDefinition<any>): Record<string, unknown> {
  try {
    const { $schema: _schema, ...schema } = z.toJSONSchema(z.object(def.inputSchema as z.ZodRawShape), { io: 'input' }) as Record<string, unknown>
    return schema
  } catch {
    return { type: 'object', additionalProperties: true }
  }
}

// Stage 6 T9 (tools.codexRuntime on, stage6-tools.md 4.3): a helper on the long-lived Codex runtime is paused at a safe
// step and resumed in the same conversation like a Claude helper, so the exceptions above no longer apply to it: it is
// given pause_and_quit and restart_and_update (each raises its own card as for a Claude worker). Registered by
// codexHelperLive.ts with the switch (a setter, so this file stays Electron-free); none: today's list.
let workerKeepsExceptions: ((caller: McpCaller) => boolean) | null = null
export function setWorkerKeepsExceptions(fn: ((caller: McpCaller) => boolean) | null): void {
  workerKeepsExceptions = fn
}
// Whether a worker run (this caller) gets a Claude worker's tool through the shared desk.
export function sharedForCodexWorker(name: string, caller: McpCaller): boolean {
  if (sharedForCodex(name)) return true
  if (!(name in CODEX_WORKER_TOOL_EXCEPTIONS) || ORCHESTRATOR_ONLY_TOOLS.has(name)) return false
  try {
    return !!workerKeepsExceptions?.(caller)
  } catch {
    return false
  }
}

// The shared tools for a worker run (helpers, with no Threads row, get none).
export function codexSharedDefinitions(caller: McpCaller, desk: SharedToolDesk | null | undefined): SdkMcpToolDefinition<any>[] {
  if (!caller.runId || !desk) return []
  try {
    if (caller.role === 'orchestrator') return [...(desk.orchestratorDefinitions?.(caller.projectId, caller.runId) ?? [])]
    return desk.definitions(caller.projectId).filter((d) => sharedForCodexWorker(d.name, caller))
  } catch {
    return []
  }
}

const sharedListEntry = (def: SdkMcpToolDefinition<any>) => ({
  name: def.name,
  description: def.description,
  inputSchema: inputSchemaOf(def),
  ...(def.annotations ? { annotations: def.annotations } : {})
})

// ---- Limits in words (docs/tool-compatibility.md) ----
//
// Codex hands MCP input schemas to OpenAI models without maxLength, maxItems, minimum and the like
// (checked against Codex CLI 0.163 with a local stand-in for the model), so the model never sees a
// limit that the definition's own zod shape then enforces, and a call that breaks one is refused.
// Each limit is also written into that field's description, in plain words. The schema keeps every
// keyword and the call is still checked with the shape itself; only description text is added.
const SAFE_INT = Number.MAX_SAFE_INTEGER
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

function limitWords(s: Record<string, any>): string[] {
  const out: string[] = []
  const size = (lo: unknown, hi: unknown, unit: string) => {
    const min = typeof lo === 'number' && lo > 1 ? lo : null
    const max = typeof hi === 'number' ? hi : null
    if (min !== null && max !== null) out.push(min === max ? `exactly ${plural(max, unit)}` : `${min} to ${plural(max, unit)}`)
    else if (max !== null) out.push(`at most ${plural(max, unit)}`)
    else if (min !== null) out.push(`at least ${plural(min, unit)}`)
  }
  if (s.type === 'string') size(s.minLength, s.maxLength, 'character')
  if (s.type === 'array') size(s.minItems, s.maxItems, 'item')
  if (s.type === 'number' || s.type === 'integer') {
    const real = (v: unknown): v is number => typeof v === 'number' && Math.abs(v) < SAFE_INT
    const lo = real(s.minimum) ? `${s.minimum} or more` : real(s.exclusiveMinimum) ? `more than ${s.exclusiveMinimum}` : null
    const hi = real(s.maximum) ? `${s.maximum} or less` : real(s.exclusiveMaximum) ? `less than ${s.exclusiveMaximum}` : null
    const range = real(s.minimum) && real(s.maximum) ? `from ${s.minimum} to ${s.maximum}` : [lo, hi].filter(Boolean).join(', ')
    if (range) out.push(s.type === 'integer' ? `a whole number, ${range}` : range)
  }
  return out
}

// A copy of an input schema with every field's limits also in its description. Pure; never throws.
export function withLimitWords<T>(schema: T): T {
  const walk = (s: unknown): unknown => {
    if (Array.isArray(s)) return s.map(walk)
    if (!s || typeof s !== 'object') return s
    const node: Record<string, any> = {}
    for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) node[k] = Object.fromEntries(Object.entries(v).map(([p, x]) => [p, walk(x)]))
      else if (['items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties'].includes(k)) node[k] = walk(v)
      else node[k] = v
    }
    const words = limitWords(node).join('; ')
    if (words) {
      const said = typeof node.description === 'string' ? node.description.trim() : ''
      node.description = said ? `${said} (${words})` : `${words[0].toUpperCase()}${words.slice(1)}.`
    }
    return node
  }
  try {
    return walk(schema) as T
  } catch {
    return schema
  }
}

const withLimits = <E extends { inputSchema: unknown }>(entry: E): E => ({ ...entry, inputSchema: withLimitWords(entry.inputSchema) })

// Plans and request_review belong to a worker's Threads row; helpers have no row. So do the shared tools.
export const codexToolsFor = (caller: McpCaller, withTabs = false, shared: SharedToolDesk | null = null, server: Namespace = 'evani') => (server === 'tess' && !assistantCaller(caller) ? [] : server === 'desktop' || caller.role === 'orchestrator' || (caller.runId && shared) ? codexSharedDefinitions(caller, shared).map(sharedListEntry) : [
  ...CODEX_DEVICE_TOOLS,
  ...(caller.runId ? [CODEX_REVIEW_TOOL] : []),
  ...(caller.runId ? codexPlanTools() : []),
  ...(withTabs ? CODEX_TAB_TOOLS : [])
]).map((entry) => withLimits(entry))

// ---- Who may call ----

export interface RequestFacts {
  method: string
  path: string
  host?: string
  origin?: string
  authorization?: string
  port: number
}

// The project a request acts for, or the HTTP answer that refuses it. Only this computer's own
// address (a web page can't reach it: no Origin is accepted, and the Host must be the loopback
// address, which stops DNS rebinding), and only with a live run's token.
export function whoCalls(r: RequestFacts, tokens: ReadonlyMap<string, McpCaller>): McpCaller | { status: number; error: string } {
  const hostOk = r.host === `127.0.0.1:${r.port}` || r.host === `localhost:${r.port}`
  if (!hostOk || r.origin) return { status: 403, error: 'Forbidden' }
  const route = r.path.split('?')[0]
  if (![MCP_PATH, CODEX_DESKTOP_PATH, CODEX_ASSISTANT_PATH].includes(route)) return { status: 404, error: 'Not found' }
  const m = /^Bearer\s+(\S+)$/i.exec(String(r.authorization ?? ''))
  const caller = m ? tokenCaller(m[1], tokens) : null
  if (!caller) return { status: 401, error: 'Unauthorized' }
  if (route === CODEX_ASSISTANT_PATH && !assistantCaller(caller)) return { status: 403, error: 'Forbidden' }
  if (r.method !== 'POST') return { status: 405, error: 'Method not allowed' }
  return { ...caller }
}

function tokenCaller(token: string, tokens: ReadonlyMap<string, McpCaller>): McpCaller | null {
  const given = Buffer.from(token)
  for (const [t, caller] of tokens) {
    const want = Buffer.from(t)
    if (want.length === given.length && timingSafeEqual(want, given)) return caller
  }
  return null
}

// ---- The messages ----

type RpcId = string | number | null
const reply = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0', id, result })
const fail = (id: RpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

export interface McpOptions {
  server?: Namespace
  review?: CodexReviewHandler | null // request_review's handler (none: reviews aren't available)
  tabs?: CodexTabDesk | null // custom tabs' actions and reads (none: those tools aren't offered)
  shared?: SharedToolDesk | null // every other tool a Claude worker gets (none: only the tools above)
  signal?: AbortSignal // aborts when the HTTP request closes before the answer
}

// The endpoint's instructions line on the shared tools (the brief says more: codexSharedTools.ts).
import { CODEX_MCP_DESKTOP, CODEX_MCP_DEVICES, CODEX_SHARED_TOOLS_NOTE, codexMcpQQ } from '../shared/bible/codex' // words: the Evani Bible
export { CODEX_SHARED_TOOLS_NOTE }

// A worker's call to a shared tool: its input checked with the definition's own shape, then the desk.
async function sharedCall(def: SdkMcpToolDefinition<any>, caller: McpCaller & { runId: string }, args: unknown, desk: SharedToolDesk, signal?: AbortSignal): Promise<SharedToolResult> {
  const parsed = z.object(def.inputSchema as z.ZodRawShape).safeParse(args ?? {})
  if (!parsed.success) {
    const why = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
      .join('; ')
    return textResult(`Invalid arguments for ${def.name}: ${why}`, true)
  }
  try {
    if (caller.role === 'orchestrator') return await desk.orchestratorCall?.(caller.projectId, def, parsed.data as Record<string, unknown>, signal ?? new AbortController().signal, caller.runId) ?? textResult('The orchestrator tools are unavailable.', true)
    return await desk.call(caller.projectId, caller.runId, def, parsed.data as Record<string, unknown>, signal ?? new AbortController().signal)
  } catch {
    return textResult(`${def.name} failed this time. Try again later, or carry on without it and say so in your report.`, true)
  }
}

const TAB_TOOL_SET = new Set<string>([CUSTOM_TAB_TOOL_NAMES.actions, CUSTOM_TAB_TOOL_NAMES.read, CUSTOM_TAB_TOOL_NAMES.call])

// A custom tab tool: who is the run (its Threads row) or "codex" for a helper with no row.
async function tabTool(name: string, caller: McpCaller, args: unknown, tabs: CodexTabDesk, signal?: AbortSignal): Promise<ToolResult> {
  const who = caller.runId ?? 'codex'
  try {
    if (name === CUSTOM_TAB_TOOL_NAMES.actions) return await tabs.actions(caller.projectId, who, args)
    if (name === CUSTOM_TAB_TOOL_NAMES.read) return await tabs.read(caller.projectId, who, args, signal)
    return await tabs.call(caller.projectId, who, args, signal)
  } catch {
    return textResult('That custom tab tool failed. Try again later, or carry on without it.', true)
  }
}

// One JSON-RPC message (or a batch). Returns the answer, or null for notifications only.
export async function handleMcp(body: unknown, caller: McpCaller, desk: DeviceToolsDesk | null, o: McpOptions = {}): Promise<unknown | null> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(m, caller, desk, o)))).filter((x) => x !== null)
    return out.length ? out : null
  }
  return one(body, caller, desk, o)
}

const textResult = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })

// A worker's request_review: its input checked as the Claude tool's is, then the controller's answer.
async function review(projectId: string, runId: string, args: unknown, o: McpOptions): Promise<ToolResult> {
  const parsed = reviewInput.safeParse(args)
  if (!parsed.success) {
    const why = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
      .join('; ')
    return textResult(`Invalid arguments for ${QQ_TOOL}: ${why}`, true)
  }
  if (!o.review) return textResult(QQ_UNAVAILABLE_TEXT)
  try {
    return await o.review(projectId, runId, parsed.data, o.signal ?? new AbortController().signal)
  } catch {
    return textResult(`${QQ_LABEL}: the review couldn't run this time; carry on and finish as usual.`, true)
  }
}

async function one(msg: any, caller: McpCaller, desk: DeviceToolsDesk | null, o: McpOptions): Promise<unknown | null> {
  const { projectId, runId } = caller
  if (msg && typeof msg === 'object' && !('method' in msg) && ('result' in msg || 'error' in msg)) return null // an answer: this server asks nothing
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg?.id ?? null, -32600, 'Invalid request')
  const isNote = !('id' in msg)
  const id: RpcId = isNote ? null : msg.id
  if (isNote) return null // notifications/initialized, cancelled: nothing to answer
  if (o.server === 'tess' && !assistantCaller(caller)) return fail(id, -32602, 'Unavailable outside EVANI AI.')
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion
      return reply(id, {
        protocolVersion: typeof asked === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: o.server === 'tess' ? 'tess' : o.server === 'desktop' ? 'desktop' : 'evani-tools', title: 'Evani.App tools', version: '1.0.0' },
        instructions: o.server === 'tess' ? 'EVANI AI project controls' : o.server === 'desktop' ? CODEX_MCP_DESKTOP :
          CODEX_MCP_DEVICES +
          (runId && caller.role !== 'orchestrator' ? ` ${codexMcpQQ(QQ_LABEL, QQ_TOOL)}` : '') +
          (caller.role === 'orchestrator' ? ` ${ORCHESTRATOR_PLAN_NOTE} ${ORCHESTRATOR_HANDOFF_NOTE}` : runId ? ` ${plansLiving() ? WORKER_PLAN_NOTE_LIVING : WORKER_PLAN_NOTE}` : '') +
          (o.tabs ? ` ${CUSTOM_TAB_ACTIONS_PROMPT_NOTE}` : '') +
          (runId && o.shared ? ` ${CODEX_SHARED_TOOLS_NOTE}` : '')
      })
    }
    case 'ping':
      return reply(id, {})
    case 'tools/list': {
      const tools = [...codexToolsFor(caller, !!o.tabs, o.shared ?? null, o.server), ...(releaseFor(caller, o.server) ? [releaseTool] : [])]
      // The one tool list in the shadow (Stage 6 T0, shared/toolsShadow.ts): the names served, noted; the list is unchanged.
      if (o.server !== 'tess') noteToolListing('codex', caller.role === 'orchestrator' ? 'orchestrator' : 'helper', o.server === 'desktop' ? 'desktop' : 'vibedeck', tools.map((t) => t.name))
      return reply(id, { tools })
    }
    case 'tools/call': {
      const name = msg.params?.name
      // caller.role was granted by the app's token table, never by arguments.
      if (caller.role === 'orchestrator') {
        // This authenticated app endpoint uses the canonical policy namespace,
        // as codexSteps does for native hooks. Other MCP servers cannot alias it.
        const namespace = o.server === 'tess' ? 'tess' : o.server === 'desktop' ? 'desktop' : 'vibedeck'
        const why = await orchestratorDenialFor(caller.projectId, `mcp__${namespace}__${String(name)}`, msg.params?.arguments, undefined, { bound: `codex-orchestrator:${caller.runId ?? ''}` })
        if (why) return reply(id, textResult(why, true))
      }
      if (caller.role !== 'orchestrator' && (name === 'run_worker' || name === 'run_worker_on_account')) {
        const said = helperStartAnswer?.()
        if (said) return reply(id, textResult(said, true))
      }
      const args = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}
      const unavailable: ToolResult = { content: [{ type: 'text', text: 'Test devices are not available right now.' }], isError: true }
      let r: SharedToolResult
      let shared: SdkMcpToolDefinition<any> | undefined
      try {
        if (name === RELEASE_BASH) {
          const route = releaseFor(caller, o.server)
          if (!route) return fail(id, -32602, 'Launch Pad release Bash is unavailable for this run.')
          const parsed = releaseInput.safeParse(msg.params?.arguments)
          if (!parsed.success) return fail(id, -32602, 'Supply only the release command.')
          r = await route.run(parsed.data.command, o.signal ?? new AbortController().signal)
        } else if (caller.role === 'orchestrator' || o.server === 'desktop' || (runId && o.shared)) {
          shared = codexSharedDefinitions(caller, o.shared).find((d) => d.name === name)
          if (!runId || !o.shared || !shared) return fail(id, -32602, `Unknown tool: ${String(name).slice(0, 60)}`)
          r = await sharedCall(shared, { ...caller, runId }, msg.params?.arguments, o.shared, o.signal)
        } else if (name === QQ_TOOL && runId) r = await review(projectId, runId, msg.params?.arguments, o)
        else if (name === QQ_TOOL) return fail(id, -32602, `Unknown tool: ${QQ_TOOL}`) // not a worker run
        else if (PLAN_TOOLS.some((t) => t.name === name)) {
          if (!runId) return fail(id, -32602, `Unknown tool: ${String(name)}`)
          const definition = planToolDefs(plansLiving()).find((t) => t.name === name)!
          const parsed = z.object(definition.shape).safeParse(msg.params?.arguments)
          r = parsed.success ? planForRun(projectId, runId, definition.which, parsed.data) : textResult(`Invalid arguments for ${name}: ${parsed.error.issues[0]?.message ?? 'check the input'}`, true)
        } else if (TAB_TOOL_SET.has(name)) {
          if (!o.tabs) return fail(id, -32602, `Unknown tool: ${String(name)}`)
          r = await tabTool(name, caller, args, o.tabs, o.signal)
        } else if (!desk) r = unavailable
        else if (name === DEVICE_TOOL_NAMES.list) r = await desk.toolList(projectId)
        else if (name === DEVICE_TOOL_NAMES.request) r = await desk.toolRequest(projectId, args)
        else if (name === DEVICE_TOOL_NAMES.release) r = await desk.toolRelease(projectId, args)
        else if (name === DEVICE_TOOL_NAMES.unlock) r = await desk.toolUnlock(projectId, args)
        else if (name === DEVICE_TOOL_NAMES.headset) r = await desk.toolHeadset(projectId, args)
        else return fail(id, -32602, `Unknown tool: ${String(name).slice(0, 60)}`)
      } catch {
        // Named for the tool that failed (it was always "device tool", also for plans, reviews and tabs).
        const device = (Object.values(DEVICE_TOOL_NAMES) as unknown[]).includes(name)
        r = {
          content: [{ type: 'text', text: device ? 'That device tool failed. Try again, or ask the user.' : `${String(name).slice(0, 60)} failed in Evani.App. Try it once more; if it fails again, carry on and say so in your report.` }],
          isError: true
        }
      }
      const structured = (r as SharedToolResult).structuredContent
      return reply(id, { content: r.content, isError: !!r.isError, ...(structured ? { structuredContent: structured } : {}) })
    }
    case 'resources/list':
      return reply(id, { resources: [] })
    case 'resources/templates/list':
      return reply(id, { resourceTemplates: [] })
    case 'prompts/list':
      return reply(id, { prompts: [] })
    default:
      return fail(id, -32601, 'Method not found')
  }
}

// ---- Codex's side ----

// The `-c` settings that point one `codex exec` run at the endpoint. The token isn't here: Codex
// reads it from the run's environment (CODEX_TOOLS_TOKEN_ENV), so it's never on a command line.
// `toolTimeoutSec`: how long Codex waits for one call (never under 30 minutes): ask_user waits for the
// user's answer as long as Settings allows (shared/askUser.ts askMaxWaitMinutes), so a worker run is
// given that wait and a few minutes more (deviceMcpHttp.ts).
export function codexToolsConfig(url: string, toolTimeoutSec = CODEX_TOOL_TIMEOUT_SEC, server: Namespace = CODEX_TOOLS_SERVER): string[] {
  const s = `mcp_servers.${server}`
  return [
    '-c',
    `${s}.url=${JSON.stringify(url)}`,
    '-c',
    `${s}.bearer_token_env_var="${CODEX_TOOLS_TOKEN_ENV}"`,
    // Asking is done by Evani.App's own cards (approval_policy is "never" for workers).
    '-c',
    `${s}.default_tools_approval_mode="approve"`,
    '-c',
    `${s}.startup_timeout_sec=15`,
    // Evani.App's own tools are required. Since Codex 0.145 every MCP server is optional unless marked so: a run's first
    // turn waits only a short grace (about 1 s) and then goes ahead with whatever tools are ready. On a busy PC this
    // endpoint's handshake can take longer, and the helper then started with none of Evani.App's tools (no plan, cards,
    // key_list or report: the conformance smoke's "key_list is not offered", 12 Nov 2026). Required, Codex waits for it up
    // to startup_timeout_sec, or stops with an error instead of running without them. The desktop server stays optional.
    ...(server === CODEX_TOOLS_SERVER ? ['-c', `${s}.required=true`] : []),
    // request_device and unlock_device can wait for the user's answer on a card, and request_review
    // for its reviewer (up to qqLoopCore.ts QQ_TIMEOUT_MS, 15 minutes with gathering the work, a
    // little more to wrap up). Evani.App always answers by then, so Codex mustn't give up first:
    // a call Codex drops closes its request, and that ends the review as cancelled.
    '-c',
    `${s}.tool_timeout_sec=${Math.max(CODEX_TOOL_TIMEOUT_SEC, Math.ceil(toolTimeoutSec) || 0)}`
  ]
}

export const CODEX_TOOL_TIMEOUT_SEC = 1800

// The `-c` settings for one of Evani.App's own stdio MCP servers that Claude workers get as a server of
// their own (x-share: xShare.ts xShareMcpServers), so a Codex worker runs the same server, under the
// same name, with the same environment. Codex starts it itself; its calls go through the run's hook
// like every other step (codexGuard.ts). Values are TOML strings (JSON's escaping is valid TOML).
export function codexStdioServerConfig(name: string, server: { command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }): string[] {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return []
  const s = `mcp_servers.${name}`
  const env = Object.entries(server.env ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
  return [
    '-c',
    `${s}.command=${JSON.stringify(server.command)}`,
    '-c',
    `${s}.args=[${(server.args ?? []).map((a) => JSON.stringify(a)).join(', ')}]`,
    ...(env.length ? ['-c', `${s}.env={ ${env.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }`] : []),
    '-c',
    `${s}.default_tools_approval_mode="approve"`,
    '-c',
    `${s}.startup_timeout_sec=15`
  ]
}

// A worker run's timeout: ask_user's longest wait (minutes, from Settings) and five minutes more.
export const codexWorkerToolTimeoutSec = (askMaxWaitMinutes: number): number => Math.max(CODEX_TOOL_TIMEOUT_SEC, Math.round(askMaxWaitMinutes) * 60 + 300)
