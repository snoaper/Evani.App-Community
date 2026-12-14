// "Where time goes" for any AI: one engine-neutral event model that the recorder (timeSplit.ts
// createTimeBook engineEvent) turns into the same parts as a Claude job (AI working, tools, waiting,
// other). Pure: no Electron, no files. tests/engineTiming.test.mjs.
//
// An engine reports only what it knows for sure:
//   turn-start   the AI took the work (a turn began): it's working from here
//   step-start   a step began (a command, an edit, a tool call): the AI's reply that asked for it ended
//   step-end     that step finished: the AI works again (inside a turn, when no other step is open);
//                one never seen starting (Codex reports file changes only when done) is counted, not timed
//   step         a step seen only once it was done (no start): counted, not timed
//   turn-end     the turn ended (its usage, when the engine says)
//   model        the model it runs on
// So AI working is the time inside a turn that no step covers, which is what Codex's own records can
// show (they hold no per-request start and end). A wait (a permission card, a pause) comes from
// Evani.App's own cards as for Claude and ranks above it.
//
// Adapters: Claude keeps its own message reader (timeSplit.ts sdkMessage: its SDK says when each
// request went and when its last word came, so its numbers don't change). Codex has three:
// `codex exec --json` (workers and helpers), the app-server notifications (the OpenAI chat), and its
// saved rollout file (recounting old jobs). An engine with no adapter is marked untimed: its jobs say
// "timing not available for this AI" rather than putting everything under Other.
// Never content: tool names and numbers only (toolLabel drops commands and paths).

import type { JobUsage } from './timeSplit'

export type EngineUsage = Partial<Omit<JobUsage, 'requests'>>

export type EngineEvent =
  | { k: 'turn-start'; at?: number }
  | { k: 'turn-end'; at?: number; usage?: EngineUsage }
  | { k: 'step-start'; id: string; tool: string; input?: unknown; at?: number }
  | { k: 'step-end'; id: string; tool?: string; input?: unknown; at?: number }
  | { k: 'step'; tool: string; input?: unknown; at?: number }
  | { k: 'model'; model: string }

// The engines whose activity the recorder can read. Anything else is untimed.
export const TIMED_ENGINES = ['claude', 'codex'] as const
export const engineTimed = (engine: string | undefined): boolean => !engine || (TIMED_ENGINES as readonly string[]).includes(engine)

// The words shown for a job (or the part of a thread) whose AI couldn't be timed.
export const UNTIMED_TEXT = 'timing not available for this AI'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

// OpenAI counts cached input inside input_tokens; the split's input is the uncached part (as Claude's).
export function openAiUsage(u: any): EngineUsage | undefined {
  if (!u || typeof u !== 'object') return undefined
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  const input = n(u.input_tokens ?? u.inputTokens)
  const cached = Math.min(input, n(u.cached_input_tokens ?? u.cachedInputTokens))
  return { input: input - cached, cacheRead: cached, output: n(u.output_tokens ?? u.outputTokens) }
}

// A Codex step's tool name and the bits toolLabel needs (never kept: toolLabel keeps only a kind).
function codexStep(type: string, item: any): { tool: string; input?: unknown } | null {
  switch (type) {
    case 'command_execution':
    case 'commandExecution':
      return { tool: 'Shell', input: { command: str(item?.command) } }
    case 'file_change':
    case 'fileChange':
      return { tool: 'Edit' }
    case 'mcp_tool_call':
    case 'mcpToolCall': {
      const server = str(item?.server) || 'mcp'
      const tool = str(item?.tool) || 'tool'
      // Keep only the two scheduling signals. Arguments can contain messages,
      // private paths and keys, which must never enter a timing record.
      const args = item?.arguments
      const wait = tool === 'ask_orchestrator' && (server === 'evani' || server === 'vibedeck') && args?.wait === true
      return { tool: `mcp__${server}__${tool}`, ...(wait ? { input: { wait: true, action: str(args.action).toLowerCase() === 'inbox' ? 'inbox' : 'reply' } } : {}) }
    }
    case 'web_search':
    case 'webSearch':
      return { tool: 'WebSearch' }
    case 'collab_tool_call':
    case 'collabAgentToolCall':
      return { tool: 'Agent' }
    default:
      return null
  }
}

// `codex exec --json`: one event per line (codexRunCore.ts applyCodexEvent reads the same stream).
export function codexExecEvents(ev: any): EngineEvent[] {
  if (!ev || typeof ev !== 'object') return []
  switch (ev.type) {
    case 'turn.started':
      return [{ k: 'turn-start' }]
    case 'turn.completed':
      return [{ k: 'turn-end', ...(openAiUsage(ev.usage) ? { usage: openAiUsage(ev.usage) } : {}) }]
    case 'turn.failed':
      return [{ k: 'turn-end' }]
    case 'item.started':
    case 'item.completed': {
      const item = ev.item ?? {}
      const step = codexStep(str(item.type), item)
      if (!step) return []
      const id = str(item.id)
      if (ev.type === 'item.started') return id ? [{ k: 'step-start', id, ...step }] : []
      return id ? [{ k: 'step-end', id, ...step }] : [{ k: 'step', ...step }]
    }
    default:
      return []
  }
}

// The Codex app-server's notifications (the OpenAI chat, codexChatRuntimeCore.ts).
export function codexAppServerEvents(method: string, params: any): EngineEvent[] {
  switch (method) {
    case 'turn/started':
      return [{ k: 'turn-start' }]
    case 'turn/completed':
      return [{ k: 'turn-end' }]
    case 'item/started':
    case 'item/completed': {
      const item = params?.item ?? {}
      const step = codexStep(str(item.type), item)
      const id = str(item.id)
      if (!step || !id) return []
      return [{ k: method === 'item/started' ? 'step-start' : 'step-end', id, ...step }]
    }
    default:
      return []
  }
}

// ---- Codex's saved record (rollout-*.jsonl), for recounting jobs recorded before this ----

const ROLLOUT_STEP_CALLS = new Set(['function_call', 'custom_tool_call', 'local_shell_call'])
const ROLLOUT_STEP_OUTPUTS = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'])

function rolloutTool(name: string): { tool: string; input?: unknown } {
  if (/^(shell|exec|exec_command|shell_command|local_shell|container\.exec|unified_exec)$/i.test(name)) return { tool: 'Shell', input: { command: '' } }
  if (/^apply_patch$/i.test(name)) return { tool: 'Edit' }
  if (/^web_search/i.test(name)) return { tool: 'WebSearch' }
  if (/^mcp__/.test(name)) return { tool: name }
  const mcp = /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name)
  if (mcp) return { tool: `mcp__${mcp[1]}__${mcp[2]}` }
  return { tool: name || 'tool' }
}

// The rollout's lines as timed engine events, between `from` and `to` (a resumed Codex thread holds
// earlier runs too). Null when it lacks the detail (no turn boundaries, or no timestamps): the job is
// then left as it was recorded. Usage: what the token counts grew by inside the window.
export function codexRolloutEvents(jsonl: string, from = -Infinity, to = Infinity): { events: EngineEvent[]; usage?: EngineUsage; model?: string } | null {
  const events: EngineEvent[] = []
  let turns = 0
  let model: string | undefined
  let before: EngineUsage | undefined
  let last: EngineUsage | undefined
  let inTurn = false
  for (const line of String(jsonl ?? '').split('\n')) {
    if (!line.trim()) continue
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      continue // a half-written last line
    }
    const at = Date.parse(str(j?.timestamp))
    if (!Number.isFinite(at)) continue
    const p = j.payload ?? {}
    if (j.type === 'turn_context' && str(p.model)) model = str(p.model)
    if (j.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
      const u = openAiUsage(p.info.total_token_usage)
      if (at < from) before = u
      else if (at <= to) last = u
    }
    if (at < from || at > to) continue
    if (j.type === 'event_msg' && p.type === 'task_started') {
      turns++
      inTurn = true
      events.push({ k: 'turn-start', at })
    } else if (j.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
      inTurn = false
      events.push({ k: 'turn-end', at })
    } else if (j.type === 'response_item' && ROLLOUT_STEP_CALLS.has(p.type)) {
      const id = str(p.call_id) || str(p.id)
      const step = rolloutTool(p.type === 'local_shell_call' ? 'local_shell' : str(p.name))
      if (id) events.push({ k: 'step-start', id, ...step, at })
      else events.push({ k: 'step', ...step, at })
    } else if (j.type === 'response_item' && ROLLOUT_STEP_OUTPUTS.has(p.type) && str(p.call_id)) {
      events.push({ k: 'step-end', id: str(p.call_id), at })
    } else if (j.type === 'response_item' && p.type === 'web_search_call') {
      events.push({ k: 'step', tool: 'WebSearch', at })
    }
  }
  if (!turns) return null
  if (inTurn) {
    // Cut off mid-turn: it ended at its last line in the window.
    const lastAt = [...events].reverse().find((e) => e.k !== 'model' && typeof (e as { at?: number }).at === 'number') as { at: number } | undefined
    if (lastAt) events.push({ k: 'turn-end', at: lastAt.at })
  }
  const usage = last
    ? { input: Math.max(0, (last.input ?? 0) - (before?.input ?? 0)), cacheRead: Math.max(0, (last.cacheRead ?? 0) - (before?.cacheRead ?? 0)), output: Math.max(0, (last.output ?? 0) - (before?.output ?? 0)) }
    : undefined
  return { events, ...(usage ? { usage } : {}), ...(model ? { model } : {}) }
}
