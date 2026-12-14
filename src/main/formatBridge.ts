// Stage 6 T12 (docs/refactor/stage6-tools.md T12, Q-MODELS-08 (b)): the format bridge, a small server on 127.0.0.1 in front
// of a model of the owner's own whose server speaks only OpenAI's chat format. Claude Code (the runtime every model of the
// owner's own runs on) talks Anthropic's Messages format to it; it asks the server in OpenAI's format and answers back in
// Anthropic's (shared/formatBridgeCore.ts). One server for every such model, started as the app loads while its switch isn't off:
//   POST <bridge>/b/<secret>/<server address, base64url>/v1/messages               the turn (streamed back when asked)
//   POST <bridge>/b/<secret>/<server address, base64url>/v1/messages/count_tokens  a rough count (the server has none)
//   GET  <bridge>/b/<secret>/<server address, base64url>/v1/models                 the server's list, in Anthropic's shape
// The secret is new each time the app starts, so no web page or other program can use the bridge to reach anything; the
// session's own key (ANTHROPIC_AUTH_TOKEN, the provider's key or the local word) is passed on to the server as its bearer.
// Behind `tools.formatBridge` under `tools.sharedSet` (main/formatBridgeMode.ts): providerSession() routes a provider saved
// with `format: "openai"` through it only while the switch is on.

import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { answerEvents, chatUrl, errorAnswer, fromChatAnswer, roughTokens, sse, toChatRequest, type AnthropicRequest } from '../shared/formatBridgeCore'

const MAX_BODY = 64 * 1024 * 1024 // pictures included
const UPSTREAM_MS = 10 * 60_000 // a local model may load first, and answers in one piece

let bridge: { server: http.Server; port: number; secret: string } | null = null
let starting: Promise<{ port: number; secret: string }> | null = null

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const unb64 = (s: string) => {
  try {
    return Buffer.from(s, 'base64url').toString('utf8')
  } catch {
    return ''
  }
}

/**
 * The address a session (or the connection check) uses for a server that speaks only OpenAI's format; null while the bridge
 * is still starting (it starts as the app loads while its switch isn't off: formatBridgeRoute.ts), which also starts it.
 */
export function bridgeBaseUrl(upstream: string): string | null {
  if (!bridge) {
    void startFormatBridge().catch(() => {})
    return null
  }
  return `http://127.0.0.1:${bridge.port}/b/${bridge.secret}/${b64(upstream)}`
}

/** True when an address is the bridge's (a session's environment already points through it). */
export const isBridgeUrl = (url: string): boolean => !!bridge && url.startsWith(`http://127.0.0.1:${bridge.port}/b/${bridge.secret}/`)

/** Starts the bridge once (127.0.0.1, a port of its own, a new secret); later calls get the same one. */
export function startFormatBridge(): Promise<{ port: number; secret: string }> {
  if (bridge) return Promise.resolve(bridge)
  starting ??= new Promise((resolve, reject) => {
    const secret = randomBytes(18).toString('base64url')
    const server = http.createServer((req, res) => void handle(req, res, secret))
    server.once('error', (e) => {
      starting = null
      reject(e)
    })
    server.listen(0, '127.0.0.1', () => {
      // Never what keeps the app (or a test) running.
      server.unref()
      bridge = { server, port: (server.address() as AddressInfo).port, secret }
      resolve(bridge)
    })
  })
  return starting
}

/** Tests and shutdown. */
export async function stopFormatBridge(): Promise<void> {
  const b = bridge
  bridge = null
  starting = null
  if (b) await new Promise<void>((ok) => b.server.close(() => ok()))
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= MAX_BODY) chunks.push(c)
    })
    req.on('end', () => resolve(size > MAX_BODY ? null : Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, secret: string): Promise<void> {
  const m = /^\/b\/([^/]+)\/([^/]+)(\/v1\/[a-z_/]+)(?:\?.*)?$/.exec(req.url ?? '')
  if (!m || m[1] !== secret) {
    req.resume()
    return json(res, 404, errorAnswer(404, 'not here'))
  }
  const upstream = unb64(m[2])
  if (!/^https?:\/\/[^\s]+$/i.test(upstream)) {
    req.resume()
    return json(res, 400, errorAnswer(400, 'the model server’s address could not be read'))
  }
  const route = m[3]
  const token = String(req.headers['x-api-key'] ?? '').trim() || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  if (req.method === 'GET' && route === '/v1/models') {
    req.resume()
    try {
      const base = upstream.replace(/\/+$/, '')
      const r = await fetch(/\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`, { headers: auth, signal: AbortSignal.timeout(15_000) })
      const body: any = await r.json().catch(() => ({}))
      const ids: string[] = Array.isArray(body?.data) ? body.data.map((x: any) => String(x?.id ?? '')).filter(Boolean) : []
      return json(res, r.ok ? 200 : r.status, r.ok ? { data: ids.map((id) => ({ type: 'model', id, display_name: id })), has_more: false } : errorAnswer(r.status, String(body?.error?.message ?? '')))
    } catch (e) {
      return json(res, 502, errorAnswer(502, `the model server could not be reached: ${(e as Error).message}`))
    }
  }
  if (req.method !== 'POST') {
    req.resume()
    return json(res, 405, errorAnswer(405, 'not here'))
  }
  const raw = await readBody(req)
  let body: AnthropicRequest
  try {
    if (raw === null) throw new Error('too big')
    body = JSON.parse(raw)
  } catch {
    return json(res, 400, errorAnswer(400, 'the request could not be read'))
  }
  if (route === '/v1/messages/count_tokens') return json(res, 200, { input_tokens: roughTokens(body) })
  if (route !== '/v1/messages') return json(res, 404, errorAnswer(404, 'not here'))
  const model = String(body.model ?? '')
  let answer
  try {
    const r = await fetch(chatUrl(upstream), { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(toChatRequest(body, model)), signal: AbortSignal.timeout(UPSTREAM_MS) })
    const text = await r.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    } catch {
      // Not JSON: its words are the error.
    }
    if (!r.ok) return json(res, r.status, errorAnswer(r.status, String(parsed?.error?.message ?? parsed?.error ?? text).slice(0, 500)))
    if (!parsed?.choices) return json(res, 502, errorAnswer(502, 'the model server answered without a reply (no choices)'))
    answer = fromChatAnswer(parsed, model, () => `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`)
  } catch (e) {
    return json(res, 502, errorAnswer(502, `the model server could not be reached: ${(e as Error).message}`))
  }
  if (!body.stream) return json(res, 200, answer)
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  res.end(sse(answerEvents(answer)))
}
