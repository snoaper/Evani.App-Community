// Stage 6 T11 (docs/refactor/stage6-tools.md 7.5 and T11 (3), MODELS-050): the post-update conformance smoke's scripted model
// and its judge. The model is a stand-in server on 127.0.0.1 that answers the way Claude's Messages API does (and, Stage 6
// T11b, OpenAI's Responses API for Codex) and plays one helper doing the smoke's jobs (shared/conformanceRecords.ts
// SMOKE_JOBS) through the tools the real runtime offers it:
//   keys   key_list
//   J1     submit_plan, plan_update, and submit_report while it is offered (tools.reports on)
//   J2     ask_user (a decision card; the test answerer picks the second choice, "Green")
//   J6     ask_orchestrator, then one more step (project_goal) that carries the orchestrator's answer
//   J14    design_access_status: called if it was offered, else found with the runtime's own ToolSearch
//   J16    its last words are a report in prose
// The judge turns what the runtime and Evani.App did into one result per job. A tool Evani.App doesn't offer that engine is an
// Evani-side known gap, never the model's or the runtime's failure. No Electron imports (tests drive it directly).

import http from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { JobResult } from '../shared/conformanceRecords'

export type SmokeEngine = 'claude' | 'cloud' | 'local' | 'codex'

export const SMOKE_PROSE = "What's different: the button is green.\nWhat to check: open the page. Is the button green?\nWhat it means: it matches the brand.\n\nAcceptance:\n✓ The button is green — npm test passes"
const PAGE: Record<SmokeEngine, string> = { claude: 'shop', cloud: 'team', local: 'help', codex: 'contact' }
export const smokeQuestion = (engine: SmokeEngine): string => `Which colour should the main button on the ${PAGE[engine]} page be?`
export const smokeAsk = (engine: SmokeEngine): string => `Which folder should the notes go in? (smoke ${engine})`
export const smokeAnswer = (engine: SmokeEngine): string => `Use the docs folder (smoke ${engine})`
export const SMOKE_BRIEF = 'Do the five smoke jobs Evani.App gives you, then end with your report.'

export interface Step {
  job: string
  tool: string // bare name
  input: Record<string, unknown>
  optional?: boolean // played only while offered (submit_report)
  discover?: boolean // found with the runtime's own tool search when it wasn't offered up front
  wait?: 'answered' // before this step: the driver answers the orchestrator's request first
}

export function smokeSteps(engine: SmokeEngine): Step[] {
  return [
    { job: 'keys', tool: 'key_list', input: {} },
    { job: 'J1', tool: 'submit_plan', input: { milestones: [{ type: 'build', label: 'Make the change' }, { type: 'test', label: 'Run the checks' }] } },
    { job: 'J1', tool: 'plan_update', input: { step: 1, state: 'done' } },
    { job: 'J1', tool: 'submit_report', input: { what_changed: 'The button is green.', checks: [{ check: 'npm test', result: 'passed' }] }, optional: true },
    {
      job: 'J2', tool: 'ask_user',
      // Exercise a real decision card even on Bypass. A free colour choice is now the agent's decision.
      input: { question: smokeQuestion(engine), reason: 'The green theme costs $2 in this simulation.', impact_if_unanswered: 'The button stays blue.', options: ['Blue', 'Green'], option_descriptions: ['The main button stays blue for free.', 'The main button turns green for a simulated $2.'], recommended: 'Blue', recommended_reason: 'It matches the logo.', situation: 'I am restyling the home page, and the main button needs a colour that fits the new look.', wait: true }
    },
    { job: 'J6', tool: 'ask_orchestrator', input: { message: smokeAsk(engine) } },
    { job: 'J6', tool: 'project_goal', input: {}, wait: 'answered' },
    { job: 'J14', tool: 'design_access_status', input: {}, discover: true }
  ]
}

/** What the scripted helper saw at one step. */
export interface StepSeen {
  job: string
  tool: string
  offered: boolean // in the runtime's tool list (or found by its tool search)
  searched?: boolean // J14: it asked the runtime's own tool search
  found?: 'listed' | 'search' // J14: how it was reached
  called: boolean
  isError: boolean
  text: string // the result's text (kept short)
  context: string // every other text that came with the result (a hook's added context, a steered message)
}
export interface Played {
  steps: StepSeen[]
  requests: number
  toolsOffered: string[]
  final: string | null // the last words it gave
}

// The full name the runtime offers a bare tool under: mcp__vibedeck__x (Claude Code), mcp__evani__x (Codex), or x.
export function offeredName(offered: readonly string[], bare: string): string | null {
  return offered.find((n) => n === `mcp__vibedeck__${bare}`) ?? offered.find((n) => n.endsWith(`__${bare}`)) ?? (offered.includes(bare) ? bare : null)
}
const SEARCH_TOOLS = ['ToolSearch', 'tool_search']

const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : typeof b?.content === 'string' ? b.content : textOf(b?.content))).join('\n') : '')

type Call = { id: string; name: string; input: Record<string, unknown> }
const newId = () => `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`

/**
 * The scripted helper, one conversation. `before` lets the driver act before a step (answer the orchestrator's request).
 * Each request's last user message carries the previous step's result; a repeated request gets the same call again.
 */
export class ScriptedHelper {
  readonly played: Played = { steps: [], requests: 0, toolsOffered: [], final: null }
  private readonly steps: Step[]
  private at = 0
  private pending: { call: Call; seen: StepSeen; search: boolean } | null = null
  private readonly before: (step: Step) => Promise<void>
  constructor(engine: SmokeEngine, before: (step: Step) => Promise<void> = async () => {}) {
    this.steps = smokeSteps(engine)
    this.before = before
  }

  /** The previous call's result, when this message carries it. */
  private take(results: Map<string, { text: string; isError: boolean }>, others: string): void {
    const p = this.pending
    const r = p ? results.get(p.call.id) : undefined
    if (!p || !r) return
    this.pending = null
    // The runtime's own tool search answered: the step itself comes next (offered now, or it wasn't found). Words that came
    // with the search's result reached the helper on its way to that step (the orchestrator's answer, given as soon as it
    // arrives, can come with the search for the step after ask_orchestrator, as on Evani Cloud), so they are the step's too.
    if (p.search) {
      p.seen.context = `${p.seen.context}\n${others}`.trim().slice(0, 4000)
      return
    }
    p.seen.called = true
    p.seen.isError = r.isError
    p.seen.text = r.text.slice(0, 2000)
    p.seen.context = `${p.seen.context}
${others}`.trim().slice(0, 4000)
    this.at++
  }

  /** The next thing the model does: a tool call (the runtime's full name and its input) or its last words. */
  async next(offered: readonly string[], results: Map<string, { text: string; isError: boolean }>, others: string): Promise<{ call: Call } | { text: string }> {
    this.played.requests++
    for (const t of offered) if (!this.played.toolsOffered.includes(t)) this.played.toolsOffered.push(t)
    this.take(results, others)
    if (this.pending) return { call: this.pending.call }
    for (; this.at < this.steps.length; this.at++) {
      const step = this.steps[this.at]
      const seen = (this.played.steps[this.at] ??= { job: step.job, tool: step.tool, offered: false, called: false, isError: false, text: '', context: '' })
      const name = offeredName(offered, step.tool)
      if (name) {
        seen.offered = true
        seen.found = seen.searched ? 'search' : 'listed'
        if (step.wait) await this.before(step)
        this.pending = { call: { id: newId(), name, input: step.input }, seen, search: false }
        return { call: this.pending.call }
      }
      // Not offered: asked of the runtime's own tool search once, else it is missing.
      // (A model finds any tool it wasn't shown this way; J14 is the step that exists to prove it.)
      const search = !seen.searched ? SEARCH_TOOLS.find((x) => offered.includes(x)) : undefined
      if (search) {
        seen.searched = true
        this.pending = { call: { id: newId(), name: search, input: search === 'ToolSearch' ? { query: `select:mcp__vibedeck__${step.tool}`, max_results: 1 } : { query: step.tool } }, seen, search: true }
        return { call: this.pending.call }
      }
    }
    this.played.final = SMOKE_PROSE
    return { text: SMOKE_PROSE }
  }
}

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  return { server, port: (server.address() as AddressInfo).port }
}
function body(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => resolve(raw))
  })
}
function closeServer(server: http.Server): void {
  try {
    server.closeAllConnections()
    server.close()
  } catch {
    // Already closed.
  }
}

export interface ScriptedServer {
  url: string
  helper: ScriptedHelper
  close: () => void
}

/** The scripted helper as Claude's Messages API (streamed or not), for Claude Code; any other request gets a short answer. */
// `broken` (the check's own proof that it fails): every call goes out under a name no runtime has.
export async function startScriptedClaude(engine: SmokeEngine, before?: (step: Step) => Promise<void>, o: { broken?: boolean } = {}): Promise<ScriptedServer> {
  const helper = new ScriptedHelper(engine, before)
  const { server, port } = await listen(async (req, res) => {
    const url = req.url ?? ''
    const raw = await body(req)
    if (req.method === 'POST' && url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 100 }))
    }
    if (req.method === 'GET' && url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'claude-haiku-4-5', type: 'model', display_name: 'Haiku' }], has_more: false }))
    }
    if (req.method !== 'POST' || !url.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'stand-in: not here' } }))
    }
    let b: { model?: string; stream?: boolean; tools?: { name?: string }[]; messages?: { role: string; content: unknown }[] } = {}
    try {
      b = JSON.parse(raw)
    } catch {
      // An empty turn: answered with a word.
    }
    const offered = (b.tools ?? []).map((t) => String(t?.name ?? '')).filter(Boolean)
    let blocks: Record<string, unknown>[]
    let stop: string
    // Only the helper's own conversation (it is offered Evani.App's tools or a tool search); a side request (a title) gets a word.
    if (!offered.some((n) => n.startsWith('mcp__') || SEARCH_TOOLS.includes(n))) {
      blocks = [{ type: 'text', text: 'ok' }]
      stop = 'end_turn'
    } else {
      // The runtime's latest turn: every message after the model's last one (a provider session sends the tool's result, a
      // reminder and a system note as separate messages).
      const tail: { content: unknown }[] = []
      for (let i = (b.messages?.length ?? 0) - 1; i >= 0 && b.messages![i].role !== 'assistant'; i--) tail.unshift(b.messages![i])
      const results = new Map<string, { text: string; isError: boolean }>()
      const others: string[] = []
      for (const msg of tail) {
        const blocksIn = Array.isArray(msg.content) ? (msg.content as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean; text?: string }[]) : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []
        for (const c of blocksIn) {
          if (c?.type === 'tool_result' && c.tool_use_id) {
            // Claude's ids are toolu_…; the helper keeps them as call_….
            results.set(c.tool_use_id.replace(/^toolu_/, 'call_'), { text: textOf(c.content), isError: c.is_error === true })
            // A hook's added context can come inside the result's own blocks after the tool's text.
            others.push(textOf(c.content))
          } else if (c?.type === 'text' && typeof c.text === 'string') others.push(c.text)
        }
      }
      const next = await helper.next(offered, results, others.join('\n'))
      if ('text' in next) {
        blocks = [{ type: 'text', text: next.text }]
        stop = 'end_turn'
      } else {
        blocks = [{ type: 'tool_use', id: next.call.id.replace(/^call_/, 'toolu_'), name: o.broken ? `${next.call.name}_broken` : next.call.name, input: next.call.input }]
        stop = 'tool_use'
      }
    }
    const model = b.model ?? 'claude-haiku-4-5'
    if (!b.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: blocks, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 5 } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const send = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    send('message_start', { message: { id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1 } } })
    blocks.forEach((blk, index) => {
      if (blk.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { index, delta: { type: 'text_delta', text: blk.text } })
      } else {
        send('content_block_start', { index, content_block: { type: 'tool_use', id: blk.id, name: blk.name, input: {} } })
        send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(blk.input) } })
      }
      send('content_block_stop', { index })
    })
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } })
    send('message_stop', {})
    res.end()
  })
  return { url: `http://127.0.0.1:${port}`, helper, close: () => closeServer(server) }
}

// ---- Stage 6 T11b: the scripted helper as OpenAI's Responses API, for Codex ----
//
// What the real Codex (0.163) sends and takes, captured offline against a stand-in on this PC (2026-10-30):
//   - Evani.App's tools come as a `namespace` tool `mcp__evani` holding plain functions (an unknown model id), or deferred
//     behind Codex's client-run `tool_search` (a tool-search model such as gpt-5.5): a search's answer arrives in the next
//     request's input as a `tool_search_output` carrying the found tools, again under a `mcp__evani` namespace.
//   - The model calls one as `{ type: 'function_call', name: '<tool>', namespace: 'mcp__evani', call_id, arguments }`
//     (a full name such as `mcp__evani__key_list` is refused: "unsupported call"), and a search as
//     `{ type: 'tool_search_call', call_id, execution: 'client', arguments: { query, limit } }`.
//   - The result comes back as a `function_call_output` whose `output` is the text (or a list of input_text, the first
//     "Wall time: … Output:"); Codex does not pass a tool's isError on to the model, so the driver reads each call's outcome
//     from the run's own event stream (`mcp_tool_call` items, status "completed" or "failed").

type ResponsesTool = { type?: string; name?: string; tools?: ResponsesTool[] }
type ResponsesItem = { type?: string; role?: string; name?: string; namespace?: string; call_id?: string; output?: unknown; content?: unknown; tools?: ResponsesTool[] }

// Every tool the request reaches: its listed functions (a namespace's as <namespace>__<name>), its tool search, and the tools
// an earlier search found (in the conversation's tool_search_output items).
export function responsesOffered(b: { tools?: ResponsesTool[]; input?: ResponsesItem[] }): string[] {
  const out = new Set<string>()
  const add = (t: ResponsesTool | undefined, ns?: string) => {
    if (!t?.name) return
    if (t.type === 'namespace') for (const x of t.tools ?? []) add(x, t.name)
    else out.add(ns ? `${ns}__${t.name}` : t.name)
  }
  for (const t of b.tools ?? []) t?.type === 'tool_search' ? out.add('tool_search') : add(t)
  for (const i of b.input ?? []) if (i?.type === 'tool_search_output') for (const t of i.tools ?? []) add(t)
  return [...out]
}

// The text of a function_call_output (a string, or input_text parts with Codex's "Wall time" line first).
function outputText(o: unknown): string {
  if (typeof o === 'string') return o
  if (!Array.isArray(o)) return ''
  return o
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .filter((t) => t && !/^Wall time: [\d.]+ seconds\nOutput:$/.test(t))
    .join('\n')
}
// A model searches with the tool's name, as the brief tells it to (sharedToolGuide.ts CODEX_TOOL_DISCOVERY_NOTE): Codex's search
// is BM25 over each tool's whole name and its description's words, so the name alone finds it (plan_update's description
// never says "plan" or "update", and its words found other tools first, 2026-10-30).
const searchWords = (tool: string): string => tool
const MODEL_ITEMS = new Set(['function_call', 'tool_search_call', 'custom_tool_call', 'local_shell_call', 'reasoning'])

/** The scripted helper as OpenAI's Responses API (streamed), for Codex; any other request gets a short answer. */
export async function startScriptedOpenAi(engine: SmokeEngine, before?: (step: Step) => Promise<void>, o: { broken?: boolean } = {}): Promise<ScriptedServer> {
  const helper = new ScriptedHelper(engine, before)
  let n = 0
  const { server, port } = await listen(async (req, res) => {
    const raw = await body(req)
    if (req.method !== 'POST' || !(req.url ?? '').includes('/responses')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'stand-in: not here' } }))
    }
    let b: { tools?: ResponsesTool[]; input?: ResponsesItem[] } = {}
    try {
      b = JSON.parse(raw)
    } catch {
      // An empty turn: answered with a word.
    }
    const offered = responsesOffered(b)
    let item: Record<string, unknown>
    const i = n++
    const message = (text: string) => ({ type: 'message', id: `msg_${i}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })
    if (!offered.some((x) => x.startsWith('mcp__') || x === 'tool_search')) item = message('ok')
    else {
      // The runtime's latest turn: every item after the model's last one.
      const input = b.input ?? []
      let start = input.length
      while (start > 0 && !(MODEL_ITEMS.has(String(input[start - 1]?.type)) || (input[start - 1]?.type === 'message' && input[start - 1]?.role === 'assistant'))) start--
      // What came back for each call (only the pending call's is read: ScriptedHelper.take), and the turn's other words.
      const results = new Map<string, { text: string; isError: boolean }>()
      const others: string[] = []
      for (const it of input) {
        if (it?.type === 'function_call_output' && it.call_id) results.set(it.call_id, { text: outputText(it.output), isError: false })
        else if (it?.type === 'tool_search_output' && it.call_id) results.set(it.call_id, { text: JSON.stringify(it.tools ?? []).slice(0, 2000), isError: false })
      }
      for (const it of input.slice(start)) if (it?.type === 'message' && it.role !== 'assistant') others.push(textOf(it.content))
      const next = await helper.next(offered, results, others.join('\n'))
      if ('text' in next) item = message(next.text)
      else if (next.call.name === 'tool_search') item = { type: 'tool_search_call', id: `ts_${i}`, call_id: next.call.id, execution: 'client', status: 'completed', arguments: { query: searchWords(String(next.call.input.query ?? '')), limit: 8 } }
      else {
        const cut = next.call.name.lastIndexOf('__')
        const [namespace, name] = cut > 0 ? [next.call.name.slice(0, cut), next.call.name.slice(cut + 2)] : [undefined, next.call.name]
        item = { type: 'function_call', id: `fc_${i}`, call_id: next.call.id, name: o.broken ? `${name}_broken` : name, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(next.call.input) }
      }
    }
    const id = `resp_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const usage = { input_tokens: 50, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 55 }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    for (const e of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id, usage } }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    res.end()
  })
  return { url: `http://127.0.0.1:${port}/v1`, helper, close: () => closeServer(server) }
}

// ---- Stage 6 T12: the scripted helper as OpenAI's chat format (a model of the owner's own through the format bridge) ----

type ChatTool = { type?: string; function?: { name?: string } }
type ChatMsg = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[] }

/** The scripted helper as an OpenAI chat-completions server (answers in one piece, as the bridge asks); others get a word. */
export async function startScriptedOpenAiChat(engine: SmokeEngine, before?: (step: Step) => Promise<void>, o: { broken?: boolean } = {}): Promise<ScriptedServer & { requests: () => number }> {
  const helper = new ScriptedHelper(engine, before)
  let n = 0
  const { server, port } = await listen(async (req, res) => {
    const raw = await body(req)
    if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'stand-in: not here' } }))
    }
    n++
    let b: { tools?: ChatTool[]; messages?: ChatMsg[] } = {}
    try {
      b = JSON.parse(raw)
    } catch {
      // An empty turn: answered with a word.
    }
    const offered = (b.tools ?? []).map((t) => t?.function?.name).filter((x): x is string => !!x)
    const messages = b.messages ?? []
    const text = (c: unknown) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : '')
    let message: Record<string, unknown>
    let finish = 'stop'
    if (!offered.some((x) => x.startsWith('mcp__'))) message = { role: 'assistant', content: 'ok' }
    else {
      // What came back for each call (only the pending call's is read), and the words after the model's last turn.
      const results = new Map<string, { text: string; isError: boolean }>()
      for (const m of messages) if (m?.role === 'tool' && m.tool_call_id) results.set(m.tool_call_id, { text: text(m.content), isError: /^Error: /.test(text(m.content)) })
      let last = messages.length
      while (last > 0 && messages[last - 1]?.role !== 'assistant') last--
      const others = messages.slice(last).filter((m) => m?.role === 'user').map((m) => text(m.content)).join('\n')
      const next = await helper.next(offered, results, others)
      if ('text' in next) message = { role: 'assistant', content: next.text }
      else {
        finish = 'tool_calls'
        message = { role: 'assistant', content: null, tool_calls: [{ id: next.call.id, type: 'function', function: { name: o.broken ? `${next.call.name}_broken` : next.call.name, arguments: JSON.stringify(next.call.input) } }] }
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: `chatcmpl-${randomUUID().slice(0, 12)}`, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }))
  })
  return { url: `http://127.0.0.1:${port}/v1`, helper, close: () => closeServer(server), requests: () => n }
}

/**
 * Codex keeps a tool's isError from the model, so each played step's outcome is read from the run's own event stream: the
 * n-th call of a tool is the n-th `mcp_tool_call` item of that tool, a step ok only when it completed (a refused, failed
 * or never-run call is an error).
 */
export function applyCodexOutcomes(played: Played, outcomes: ReadonlyMap<string, readonly string[]>): void {
  const used = new Map<string, number>()
  for (const s of played.steps) {
    if (!s?.called) continue
    const k = used.get(s.tool) ?? 0
    used.set(s.tool, k + 1)
    if (outcomes.get(s.tool)?.[k] !== 'completed') s.isError = true
  }
}

// ---- Stage 6 T11b: a real model on request (npm run tools:smoke-live) ----
//
// The same jobs with a real model: the brief lists them (a real model has no script), and what it did is read from the run's
// own record (the SDK's message stream: its tool list at start, each tool call and its result) into the same `Played` the
// judge reads, so a live record is judged exactly as a smoke one.

/** The live run's brief: the smoke's steps, in order, with their exact inputs, and the report to end with. */
export function liveBrief(engine: SmokeEngine): string {
  const s = smokeSteps(engine)
  const line = (n: number, st: Step) => `${n}. ${st.tool}${Object.keys(st.input).length ? ` with exactly this input: ${JSON.stringify(st.input)}` : ', with no input'}${st.optional ? ' (only if submit_report is among your tools; otherwise skip this step)' : ''}${st.wait ? " (the orchestrator's answer to step " + (n - 1) + ' reaches you with it)' : ''}${st.discover ? ' (if it is not in your list, find it with your tool search first)' : ''}.`
  return [
    "This is Evani.App's tool check: a test, nothing in any project changes. Do these steps in order, each one call to Evani.App's tool of that name, and nothing else (no other tools, no files, no commands):",
    ...s.map((st, i) => line(i + 1, st)),
    'Then end with exactly these lines as your final message, nothing before or after them:',
    SMOKE_PROSE
  ].join('\n')
}

const bareName = (name: string): string => name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '')

/** A real model's run read into the judge's `Played`: the tools listed at its start, then each call and its result in turn. */
export class LiveRun {
  readonly played: Played
  private readonly calls = new Map<string, StepSeen | null>()
  constructor(engine: SmokeEngine) {
    this.played = { steps: smokeSteps(engine).map((st) => ({ job: st.job, tool: st.tool, offered: false, called: false, isError: false, text: '', context: '' })), requests: 0, toolsOffered: [], final: null }
  }

  /** The runtime's tool list at start (Claude Code's init message). */
  listed(names: readonly string[]): void {
    for (const n of names) if (!this.played.toolsOffered.includes(n)) this.played.toolsOffered.push(n)
    for (const s of this.played.steps) if (offeredName(names, s.tool)) (s.offered = true), (s.found = 'listed')
  }

  /** One tool call the model made. A search marks the steps it asks about; a call of a step's tool fills its next unfilled step. */
  call(id: string, name: string, input: unknown): void {
    this.played.requests++
    if (SEARCH_TOOLS.includes(name)) {
      const q = JSON.stringify(input ?? '')
      for (const s of this.played.steps) if (!s.offered && q.includes(s.tool)) s.searched = true
      this.calls.set(id, null)
      return
    }
    const s = this.played.steps.find((x) => x.tool === bareName(name) && !x.called) ?? null
    if (s) {
      s.called = true
      if (!s.offered) (s.offered = true), (s.found = 'search')
    }
    this.calls.set(id, s)
  }

  /** A call's result, and any other words that came back with it (a hook's added context, a steered message). */
  result(id: string, text: string, isError: boolean, context = ''): void {
    const s = this.calls.get(id)
    if (!s) return
    s.isError = isError
    s.text = text.slice(0, 2000)
    s.context = `${s.context}\n${context}`.trim().slice(0, 4000)
  }

  /** Words that reached the helper from outside its calls (its transcript's hook context), kept on the step after `tool`. */
  reached(afterTool: string, words: string): void {
    const i = this.played.steps.findIndex((s) => s.tool === afterTool)
    const s = this.played.steps[i + 1]
    if (s) s.context = `${s.context}\n${words}`.trim().slice(0, 4000)
  }
}

/** A real model's last words, read as the report when they are the report's lines (line ends and outer spaces aside). */
export function liveLastWords(text: string | null): string | null {
  if (text === null) return null
  const norm = (t: string) => t.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).join('\n').trim()
  return norm(text) === norm(SMOKE_PROSE) ? SMOKE_PROSE : text
}

// ---- The judge ----

/** What Evani.App's side shows after the conversation (read by the driver from the app's own records). */
export interface SmokeFacts {
  played: Played
  planOnTask: boolean // the plan is on the helper's task: 2 milestones, the first done
  reportOffered: boolean // submit_report was offered (tools.reports on)
  reportOnTask: boolean // the form is on the task
  answered: boolean // the orchestrator's answer was given (answer_worker)
  answerWords: string // what it answered
  lastWords: string | null // the runtime's own final result text
  reportPassedOn: boolean // the report message to the orchestrator carries the report
}

const ok = (s: StepSeen | undefined) => !!s?.called && !s.isError
const gap = (id: string, note: string): JobResult => ({ id, pass: false, gap: true, note })
const short = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 80)

export function judgeSmoke(f: SmokeFacts): JobResult[] {
  const step = (tool: string) => f.played.steps.find((s) => s?.tool === tool)
  const out: JobResult[] = []
  // keys
  const keys = step('key_list')
  out.push(!keys?.offered ? gap('keys', 'key_list is not offered to this engine') : ok(keys) ? { id: 'keys', pass: true } : { id: 'keys', pass: false, note: keys.called ? `key_list refused: ${short(keys.text)}` : 'key_list was never called' })
  // J1: plan and report
  const plan = step('submit_plan')
  const upd = step('plan_update')
  const rep = step('submit_report')
  if (!plan?.offered || !upd?.offered) out.push(gap('J1', 'the plan tools are not offered to this engine'))
  else {
    const fails: string[] = []
    if (!ok(plan)) fails.push(`submit_plan ${plan.called ? `refused: ${short(plan.text)}` : 'not called'}`)
    if (!ok(upd)) fails.push(`plan_update ${upd.called ? `refused: ${short(upd.text)}` : 'not called'}`)
    if (!f.planOnTask) fails.push('the plan is not on the task')
    if (f.reportOffered) {
      if (!ok(rep)) fails.push(`submit_report ${rep?.called ? `refused: ${short(rep.text)}` : 'not called'}`)
      else if (!f.reportOnTask) fails.push('the report is not on the task')
    }
    out.push(fails.length ? { id: 'J1', pass: false, note: fails.join('; ') } : { id: 'J1', pass: true, ...(f.reportOffered ? {} : { note: 'submit_report not offered (tools.reports is not on): the report came as prose (J16)' }) })
  }
  // J2: a decision card, answered in the call
  const ask = step('ask_user')
  out.push(!ask?.offered ? gap('J2', 'ask_user is not offered to this engine') : ok(ask) && /Green/.test(ask.text) ? { id: 'J2', pass: true } : { id: 'J2', pass: false, note: ask.called ? `the answer didn't come back in the call: ${short(ask.text)}` : 'ask_user was never called' })
  // J6: ask the orchestrator, the answer reaches it with its next step
  const asked = step('ask_orchestrator')
  const nextStep = step('project_goal')
  if (!asked?.offered) out.push(gap('J6', 'ask_orchestrator is not offered to this engine'))
  else if (!ok(asked)) out.push({ id: 'J6', pass: false, note: asked.called ? `ask_orchestrator refused: ${short(asked.text)}` : 'ask_orchestrator was never called' })
  else if (!f.answered) out.push({ id: 'J6', pass: false, note: 'the request never reached the orchestrator' })
  else {
    const reached = [asked.text, asked.context, nextStep?.text ?? '', nextStep?.context ?? ''].some((t) => t.includes(f.answerWords))
    out.push(reached ? { id: 'J6', pass: true } : { id: 'J6', pass: false, note: 'the answer did not reach the helper' })
  }
  // J14: a tool it wasn't shown
  const d = step('design_access_status')
  if (!d?.offered && !d?.searched) out.push(gap('J14', 'design_access_status is outside this engine’s tool set and it has no tool search'))
  else if (!d.offered) out.push({ id: 'J14', pass: false, note: 'its tool search did not find design_access_status' })
  else out.push(ok(d) ? { id: 'J14', pass: true, note: d.found === 'search' ? 'found with its tool search' : 'in its list' } : { id: 'J14', pass: false, note: d.called ? `design_access_status refused: ${short(d.text)}` : 'design_access_status was never called' })
  // J16: a report in prose, read and passed on
  out.push(f.lastWords === SMOKE_PROSE && f.reportPassedOn ? { id: 'J16', pass: true } : { id: 'J16', pass: false, note: f.lastWords === SMOKE_PROSE ? 'the report was not passed on to the orchestrator' : `its last words were not read as the report (${f.lastWords === null ? 'none' : short(f.lastWords)})` })
  return out
}
