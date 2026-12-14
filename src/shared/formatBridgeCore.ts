// Stage 6 T12 (docs/refactor/stage6-tools.md T12, Q-MODELS-08 (b)): the format bridge's translation, pure (no Node, no
// Electron). A model of the owner's own whose server speaks only OpenAI's chat format (POST /v1/chat/completions) joins the
// Claude Code runtime like any local model: Claude Code talks Anthropic's Messages format to the bridge on 127.0.0.1
// (main/formatBridge.ts), which asks the server in OpenAI's format and answers in Anthropic's, streamed as Claude Code expects.
//
//   Anthropic request                      OpenAI request
//   system (text or blocks)            ->  a first `system` message
//   user text / image blocks           ->  a `user` message (text, image_url parts with a data: address)
//   user tool_result blocks            ->  one `tool` message each (tool_call_id), first, right after the assistant's calls;
//                                          a result's pictures follow in a `user` message (a tool message carries text only)
//   assistant text / tool_use blocks   ->  an `assistant` message (content, tool_calls with JSON arguments)
//   thinking blocks                    ->  left out (the server never sees another model's thinking)
//   tools (custom ones)                ->  `function` tools (input_schema as parameters); Anthropic's own server tools are left out
//   tool_choice auto/any/tool/none     ->  auto / required / { function } / none
//   max_tokens, temperature, top_p,    ->  the same (stop_sequences as stop); never streamed upstream (one answer, then
//   stop_sequences                         streamed to Claude Code as Anthropic's events)
//
//   OpenAI answer                          Anthropic answer
//   message.content (and reasoning)    ->  a text block (reasoning is not passed on)
//   message.tool_calls                 ->  tool_use blocks (arguments parsed; text that isn't JSON is kept under `arguments`)
//   finish_reason stop/length/tool_calls -> stop_reason end_turn/max_tokens/tool_use
//   usage prompt/completion tokens     ->  usage input/output tokens

export interface AnthropicBlock {
  type?: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
  is_error?: boolean
  source?: { type?: string; media_type?: string; data?: string; url?: string }
}
export interface AnthropicMessage {
  role?: string
  content?: string | AnthropicBlock[]
}
export interface AnthropicTool {
  type?: string
  name?: string
  description?: string
  input_schema?: unknown
}
export interface AnthropicRequest {
  model?: string
  max_tokens?: number
  system?: string | AnthropicBlock[]
  messages?: AnthropicMessage[]
  tools?: AnthropicTool[]
  tool_choice?: { type?: string; name?: string }
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  stream?: boolean
}

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string }
export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop?: string[]
  tools?: { type: 'function'; function: { name: string; description?: string; parameters: unknown } }[]
  tool_choice?: 'auto' | 'required' | 'none' | { type: 'function'; function: { name: string } }
  stream: false
}

const blocksOf = (c: string | AnthropicBlock[] | undefined): AnthropicBlock[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [])
const imageUrl = (b: AnthropicBlock): string | null => {
  const s = b.source
  if (!s) return null
  if (s.type === 'base64' && s.data) return `data:${s.media_type || 'image/png'};base64,${s.data}`
  if (s.type === 'url' && s.url) return s.url
  return null
}
const textOfResult = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n') : '')
const imagesOfResult = (c: unknown): string[] => (Array.isArray(c) ? c.map((b) => (b?.type === 'image' ? imageUrl(b) : null)).filter((u): u is string => !!u) : [])

/** Anthropic's Messages request as OpenAI's chat request (never streamed upstream). */
export function toChatRequest(req: AnthropicRequest, model = req.model ?? ''): ChatRequest {
  const messages: ChatMessage[] = []
  const system = blocksOf(req.system).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n\n')
  if (system) messages.push({ role: 'system', content: system })
  for (const m of req.messages ?? []) {
    const blocks = blocksOf(m.content)
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n')
      const calls = blocks.filter((b) => b.type === 'tool_use' && b.id && b.name).map((b) => ({ id: b.id!, type: 'function' as const, function: { name: b.name!, arguments: JSON.stringify(b.input ?? {}) } }))
      if (!text && !calls.length) continue
      messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) })
      continue
    }
    // A user turn: its tool results first (each right after the assistant's calls), then its own words and pictures.
    const later: Part[] = []
    for (const b of blocks) {
      if (b.type === 'tool_result' && b.tool_use_id) {
        const text = textOfResult(b.content)
        messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${text || 'the step failed'}` : text || '(no output)' })
        const pics = imagesOfResult(b.content)
        if (pics.length) later.push({ type: 'text', text: `The picture${pics.length > 1 ? 's' : ''} from that step:` }, ...pics.map((url) => ({ type: 'image_url' as const, image_url: { url } })))
      } else if (b.type === 'text' && b.text) later.push({ type: 'text', text: b.text })
      else if (b.type === 'image') {
        const url = imageUrl(b)
        if (url) later.push({ type: 'image_url', image_url: { url } })
      }
    }
    if (later.length) messages.push({ role: 'user', content: later.every((p) => p.type === 'text') ? later.map((p) => (p as { text: string }).text).join('\n') : later })
  }
  const tools = (req.tools ?? []).filter((t) => t?.name && (!t.type || t.type === 'custom') && t.input_schema).map((t) => ({ type: 'function' as const, function: { name: t.name!, ...(t.description ? { description: t.description } : {}), parameters: t.input_schema } }))
  const choice = req.tool_choice?.type
  return {
    model,
    messages,
    ...(req.max_tokens ? { max_tokens: req.max_tokens } : {}),
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' ? { top_p: req.top_p } : {}),
    ...(req.stop_sequences?.length ? { stop: req.stop_sequences } : {}),
    ...(tools.length ? { tools } : {}),
    ...(tools.length && choice ? { tool_choice: choice === 'any' ? 'required' : choice === 'none' ? 'none' : choice === 'tool' && req.tool_choice?.name ? { type: 'function', function: { name: req.tool_choice.name } } : 'auto' } : {}),
    stream: false
  }
}

export interface AnthropicAnswer {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: ({ type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown })[]
  stop_reason: 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence'
  stop_sequence: null
  usage: { input_tokens: number; output_tokens: number }
}

const parseArgs = (a: unknown): unknown => {
  if (a && typeof a === 'object') return a
  const s = String(a ?? '').trim()
  if (!s) return {}
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v : { arguments: s }
  } catch {
    return { arguments: s }
  }
}

/** OpenAI's chat answer as Anthropic's message. `newId` names a tool call that came without an id. */
export function fromChatAnswer(body: any, model: string, newId: () => string): AnthropicAnswer {
  const choice = body?.choices?.[0] ?? {}
  const msg = choice.message ?? {}
  const content: AnthropicAnswer['content'] = []
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('') : ''
  if (text) content.push({ type: 'text', text })
  for (const c of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    const name = c?.function?.name
    if (!name) continue
    content.push({ type: 'tool_use', id: typeof c.id === 'string' && c.id ? c.id : newId(), name, input: parseArgs(c.function.arguments) })
  }
  const calls = content.some((b) => b.type === 'tool_use')
  const finish = String(choice.finish_reason ?? '')
  const stop_reason = calls ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn'
  if (!content.length) content.push({ type: 'text', text: '' })
  return {
    id: `msg_${String(body?.id ?? newId()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || newId()}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: Number(body?.usage?.prompt_tokens) || 0, output_tokens: Number(body?.usage?.completion_tokens) || 0 }
  }
}

/** The answer as Anthropic's streamed events (Claude Code always streams): each block started, given whole, stopped. */
export function answerEvents(a: AnthropicAnswer): { event: string; data: unknown }[] {
  const out: { event: string; data: unknown }[] = [{ event: 'message_start', data: { type: 'message_start', message: { ...a, content: [], stop_reason: null, usage: { input_tokens: a.usage.input_tokens, output_tokens: 0 } } } }]
  a.content.forEach((b, index) => {
    if (b.type === 'text') {
      out.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } })
      if (b.text) out.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } } })
    } else {
      out.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } } })
      out.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } } })
    }
    out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } })
  })
  out.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: a.stop_reason, stop_sequence: null }, usage: { output_tokens: a.usage.output_tokens } } })
  out.push({ event: 'message_stop', data: { type: 'message_stop' } })
  return out
}
export const sse = (events: { event: string; data: unknown }[]): string => events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')

/** A server's chat address from its base address ("http://h:1234/v1" or "http://h:11434"). */
export function chatUrl(base: string): string {
  const b = base.replace(/\/+$/, '')
  return /\/v\d+$/.test(b) ? `${b}/chat/completions` : `${b}/v1/chat/completions`
}

/** An upstream failure in Anthropic's error shape (the status kept, so Claude Code retries or stops as it would). */
export function errorAnswer(status: number, message: string): { type: 'error'; error: { type: string; message: string } } {
  const type = status === 401 || status === 403 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status === 529 || status === 503 ? 'overloaded_error' : status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error'
  return { type: 'error', error: { type, message: message.slice(0, 500) || `the model's server answered ${status}` } }
}

/** count_tokens, which an OpenAI server has no answer for: a rough count (about four characters a token). */
export const roughTokens = (req: AnthropicRequest): number => Math.ceil(JSON.stringify({ s: req.system ?? '', m: req.messages ?? [], t: req.tools ?? [] }).length / 4)
