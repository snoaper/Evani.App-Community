// Stand-in Claude and OpenAI services for the safety net's automatic check (safetyGate.ts):
// small http servers on 127.0.0.1 that answer the way the real services do, so the app's
// own Claude Code and Codex run a real turn with no account, no real session and no usage.
// They answer only this PC (127.0.0.1, any free port) and only for the check's lifetime.
//
//   Claude (the Messages API, streamed or not): asks for one of Evani.App's own tools
//   (mcp__vibedeck__resource_check) when the turn offers it, then says "ready".
//   OpenAI (the Responses API, streamed): says "ready".
//
// No Electron imports (tests/safetyGate.test.mjs runs them).

import http from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'

export const STAND_IN_WORD = 'ready'
export const STAND_IN_TOOL = 'mcp__vibedeck__resource_check'

export interface StandIn {
  url: string
  close: () => void
  seen: { requests: number; toolsOffered: string[]; toolAsked: boolean; toolAnswered: string | null }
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

const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : typeof b?.content === 'string' ? b.content : textOf(b?.content))).join(' ') : '')

export async function startClaudeStandIn(): Promise<StandIn> {
  const seen: StandIn['seen'] = { requests: 0, toolsOffered: [], toolAsked: false, toolAnswered: null }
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
      // An empty turn: answered with the word.
    }
    seen.requests++
    const tools = (b.tools ?? []).map((t) => String(t?.name ?? ''))
    for (const t of tools) if (!seen.toolsOffered.includes(t)) seen.toolsOffered.push(t)
    const last = b.messages?.[b.messages.length - 1]
    const result = Array.isArray(last?.content) ? (last!.content as { type?: string; content?: unknown }[]).find((c) => c?.type === 'tool_result') : null
    let blocks: Record<string, unknown>[]
    let stop: string
    if (result) {
      seen.toolAnswered = textOf(result.content).slice(0, 400)
      blocks = [{ type: 'text', text: STAND_IN_WORD }]
      stop = 'end_turn'
    } else if (tools.includes(STAND_IN_TOOL) && !seen.toolAsked) {
      seen.toolAsked = true
      blocks = [{ type: 'tool_use', id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`, name: STAND_IN_TOOL, input: {} }]
      stop = 'tool_use'
    } else {
      blocks = [{ type: 'text', text: STAND_IN_WORD }]
      stop = 'end_turn'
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
  return { url: `http://127.0.0.1:${port}`, seen, close: () => closeServer(server) }
}

export async function startOpenAiStandIn(): Promise<StandIn> {
  const seen: StandIn['seen'] = { requests: 0, toolsOffered: [], toolAsked: false, toolAnswered: null }
  const { server, port } = await listen(async (req, res) => {
    await body(req)
    if (req.method !== 'POST' || !(req.url ?? '').includes('responses')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end('{}')
    }
    seen.requests++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const id = `resp_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const item = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text: STAND_IN_WORD, annotations: [] }] }
    for (const event of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } }]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.end()
  })
  return { url: `http://127.0.0.1:${port}/v1`, seen, close: () => closeServer(server) }
}

function closeServer(server: http.Server): void {
  try {
    server.closeAllConnections()
    server.close()
  } catch {
    // Already closed.
  }
}
