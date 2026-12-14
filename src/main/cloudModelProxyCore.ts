import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

export interface CloudProxyJob {
  id: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  result?: unknown
  billingState: 'reserved' | 'settled' | 'usage-pending'
  dispatchPending?: boolean
}
export interface CloudProxyDeps {
  owner(): string | undefined
  canSubmit?(modelId: string, ownerId: string, body: Record<string, unknown>): string | null
  submit(body: Record<string, unknown>): Promise<{ job: CloudProxyJob }>
  status(id: string): Promise<{ job: CloudProxyJob }>
  cancel(id: string): Promise<unknown>
}
type Json = Record<string, any>
const object = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x)
const integer = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0
const text = (x: unknown): x is string => typeof x === 'string'
class HeldError extends Error {}
const fail = (message: string): never => { throw new HeldError(message) }
// These gateway codes are returned before reservation or provider dispatch.
// Keep arbitrary upstream errors private and never encourage a new paid request.
const rejectedBeforeDispatch: Record<string, string> = {
  'input-limit': 'The conversation and tool definitions exceed this model’s Cloud input limit. No credits were reserved for this rejected request.',
  'output-limit': 'The requested response exceeds this model’s output limit. No credits were reserved for this rejected request.',
  'unsupported-input': 'Evani Cloud rejected the message format before generation. No credits were reserved for this rejected request.',
  'effort-unavailable': 'This model does not support the requested reasoning effort. No credits were reserved for this rejected request.',
  'images-unavailable': 'This model cannot accept images. No credits were reserved for this rejected request.',
  'tools-unavailable': 'This model cannot accept the requested tools. No credits were reserved for this rejected request.',
  'insufficient-credits': 'Your available Evani credits do not cover this request’s maximum cost.',
  'model-unavailable': 'This Cloud model is currently unavailable.'
}
// Anthropic SDK cache hints and user attribution do not alter generation. The
// Evani gateway has its own owner attribution and does not implement Anthropic's
// prompt-cache hints. Remove only these documented hints, never semantic options.
function normalizeSdkHints(raw: Json): Json {
  const out = { ...raw }
  if (out.top_k !== undefined) fail('top_k is not supported by this Evani Cloud model.')
  if (out.output_config !== undefined) {
    if (!object(out.output_config) || Object.keys(out.output_config).some(k => k !== 'effort') || (out.output_config.effort !== undefined && !['low', 'medium', 'high'].includes(out.output_config.effort))) fail('This output format or effort is not supported by Evani Cloud.')
    if (!Object.keys(out.output_config).length) delete out.output_config
  }
  if (out.metadata !== undefined) {
    if (!object(out.metadata) || Object.keys(out.metadata).some(k => k !== 'user_id') || (out.metadata.user_id !== undefined && !text(out.metadata.user_id))) fail('Unsupported Messages metadata.')
    delete out.metadata
  }
  const block = (value: unknown): unknown => {
    if (!object(value)) return value
    const copy = { ...value }
    // SDK tool discovery runs locally. Its references advertise tools to the
    // SDK, while Together receives ordinary text and the discovered schemas.
    if (copy.type === 'tool_reference' && typeof copy.tool_name === 'string') return { type: 'text', text: `Available tool: ${copy.tool_name}` }
    if (copy.cache_control !== undefined) {
      const hint = copy.cache_control
      if (!object(hint) || hint.type !== 'ephemeral' || Object.keys(hint).some(k => !['type', 'ttl'].includes(k)) || (hint.ttl !== undefined && !['5m', '1h'].includes(hint.ttl))) fail('Unsupported cache-control hint.')
      delete copy.cache_control
    }
    if (copy.type === 'tool_result' && Array.isArray(copy.content)) copy.content = copy.content.map(block)
    return copy
  }
  if (Array.isArray(out.system)) out.system = out.system.map(block)
  if (Array.isArray(out.messages)) out.messages = out.messages.map(m => object(m) ? { ...m, ...(Array.isArray(m.content) ? { content: m.content.map(block) } : {}) } : m)
  if (Array.isArray(out.tools)) out.tools = out.tools.filter(t => !(t.name === 'DeferredToolPlaceholder' && t.defer_loading === true)).map(t => {
    const copy = block(t) as Json
    if (copy.defer_loading !== undefined) {
      if (typeof copy.defer_loading !== 'boolean') fail('Invalid tool discovery hint.')
      delete copy.defer_loading
    }
    return copy
  })
  return out
}
function content(value: unknown, result = false): boolean {
  if (!result && text(value)) return true
  return Array.isArray(value) && value.every(block => {
    if (!object(block)) return false
    if (block.type === 'text') return text(block.text)
    if (block.type === 'tool_use') return text(block.id) && !!block.id && text(block.name) && !!block.name && object(block.input)
    if (!result && block.type === 'tool_reference') return text(block.tool_name) && !!block.tool_name
    if (!result && block.type === 'tool_result') return text(block.tool_use_id) && content(block.content ?? '') && (block.is_error === undefined || typeof block.is_error === 'boolean')
    if (!result && block.type === 'image') return object(block.source) && block.source.type === 'base64' && text(block.source.data) && /^image\/(png|jpeg|gif|webp)$/.test(block.source.media_type)
    return false
  })
}
function requestBody(raw: unknown, modelId: string, count = false): Json {
  if (!object(raw)) return fail('Expected a Messages JSON object.')
  const allowed = new Set(['model', 'max_tokens', 'messages', 'system', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'stream', 'metadata', 'output_config'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return fail('Unsupported Messages field. Endpoint and credential overrides are not allowed.')
  if (raw.model !== modelId) return fail('The model must match this connection.')
  if ((!count || raw.max_tokens !== undefined) && (!integer(raw.max_tokens) || raw.max_tokens < 1 || raw.max_tokens > 1_000_000)) return fail('A valid max_tokens limit is required.')
  if (!Array.isArray(raw.messages) || raw.messages.length < 1 || raw.messages.length > 10000 || raw.messages.some((m: unknown) => !object(m) || !['user', 'assistant', 'system'].includes(m.role) || !content(m.content) || (m.role === 'system' && Array.isArray(m.content) && m.content.some((b: Json) => b.type !== 'text')))) return fail('Invalid Messages content.')
  if (raw.system !== undefined && !(text(raw.system) || (Array.isArray(raw.system) && raw.system.every((b: unknown) => object(b) && b.type === 'text' && text(b.text))))) return fail('Invalid system prompt.')
  if (raw.tools !== undefined && (!Array.isArray(raw.tools) || raw.tools.length > 256 || raw.tools.some((tool: unknown) => !object(tool) || !text(tool.name) || !tool.name || !object(tool.input_schema) || (tool.description !== undefined && !text(tool.description))))) return fail('Invalid tool definitions.')
  if (raw.tool_choice !== undefined && (!object(raw.tool_choice) || !['auto', 'any', 'tool', 'none'].includes(raw.tool_choice.type) || (raw.tool_choice.type === 'tool' && !text(raw.tool_choice.name)))) return fail('Invalid tool choice.')
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') return fail('Invalid stream flag.')
  for (const key of ['temperature', 'top_p']) if (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < 0 || raw[key] > 1)) return fail('Invalid sampling setting.')
  if (raw.top_k !== undefined && !integer(raw.top_k)) return fail('Invalid top_k.')
  if (raw.stop_sequences !== undefined && (!Array.isArray(raw.stop_sequences) || !raw.stop_sequences.every(text))) return fail('Invalid stop sequences.')
  if (raw.metadata !== undefined && !object(raw.metadata)) return fail('Invalid metadata.')
  if (raw.output_config !== undefined && !object(raw.output_config)) return fail('Invalid output configuration.')
  return normalizeSdkHints(raw)
}
function completed(job: CloudProxyJob, modelId: string): Json {
  if (job.billingState !== 'settled') return fail('Evani has not settled this job’s usage. Output is held; do not automatically retry this paid request.')
  const message = job.result
  if (!object(message) || message.type !== 'message' || message.role !== 'assistant' || !text(message.id) || !message.id || !content(message.content, true) || !object(message.usage) || !integer(message.usage.input_tokens) || !integer(message.usage.output_tokens)) return fail('Evani returned incomplete output or usage. Output is held; do not automatically retry this paid request.')
  if (![null, 'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal'].includes(message.stop_reason)) return fail('Evani returned an unsupported stop reason. Do not automatically retry this paid request.')
  const blocks = message.content.map((b: Json) => b.type === 'text' ? { type: 'text', text: b.text } : { type: 'tool_use', id: b.id, name: b.name, input: b.input })
  const usage: Json = { input_tokens: message.usage.input_tokens, output_tokens: message.usage.output_tokens }
  for (const key of ['cache_creation_input_tokens', 'cache_read_input_tokens']) if (integer(message.usage[key])) usage[key] = message.usage[key]
  return { id: message.id, type: 'message', role: 'assistant', model: modelId, content: blocks, stop_reason: message.stop_reason, stop_sequence: text(message.stop_sequence) ? message.stop_sequence : null, usage }
}

/** Local-only Messages transport. count_tokens is a deliberately conservative UTF-8
 * byte count plus structural overhead, not a provider tokenizer or billable usage.
 * Stream output is buffered until the server confirms completion and settled usage.
 */
export function createCloudModelProxy(deps: CloudProxyDeps, options: { pollMs?: number; deadlineMs?: number; maxBodyBytes?: number; submitRateLimitMs?: number } = {}) {
  const pollMs = Math.max(20, options.pollMs ?? 1000), deadlineMs = Math.max(100, options.deadlineMs ?? 300_000)
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? 8 * 1024 * 1024)
  const bindings = new Map<string, { modelId: string; ownerId: string; sdkEffortPolicy?: 'none' }>()
  const active = new Set<() => void>()
  const submitRateLimitMs = Math.max(20, Math.min(30_000, options.submitRateLimitMs ?? 30_000))
  // An explicit admission rejection occurs before a paid job is reserved. Hold
  // all this account's submissions briefly rather than turn it into an SDK error.
  let submitBlockedUntil = 0
  let port = 0, closing = false
  let starting: Promise<void> | undefined
  // One scheduler is shared by every model/job on this account's proxy. More
  // workers must not multiply the account's status request rate.
  let nextPollAt = 0
  function pollDelay(backoff: number): number {
    const now = Date.now(), at = Math.max(now + backoff, nextPollAt)
    nextPollAt = at + pollMs
    return at - now
  }
  const server = createServer((req, res) => { void handle(req, res).catch(() => error(res, 'The local model connection is unavailable. Reconnect before retrying.')) })
  function error(res: ServerResponse, message: string, status = 400) {
    if (res.destroyed || res.writableEnded) return
    const body = { type: 'error', error: { type: 'invalid_request_error', message } }
    if (res.headersSent) { res.write(`event: error\ndata: ${JSON.stringify(body)}\n\n`); res.end() }
    else { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closing) { error(res, 'This connection is closed.'); return }
    if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined || req.headers.cookie !== undefined) { error(res, 'Local connection credentials required.', 403); return }
    const key = req.headers['x-api-key'], auth = req.headers.authorization
    if ((Array.isArray(key)) || (key && auth)) { error(res, 'Invalid local authentication.', 401); return }
    const token = typeof key === 'string' ? key : auth?.startsWith('Bearer ') ? auth.slice(7) : ''
    const bound = token ? bindings.get(token) : undefined
    if (!bound || deps.owner() !== bound.ownerId) { error(res, 'This model connection belongs to a different or signed-out Evani account.', 401); return }
    const ownerOk = () => deps.owner() === bound.ownerId
    let route: string
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error()
      const url = new URL(req.url, `http://127.0.0.1:${port}`)
      if ([...url.searchParams].some(([key, value]) => key !== 'beta' || value !== 'true')) throw new Error()
      route = url.pathname
    } catch { error(res, 'Unsupported local Messages route.', 404); return }
    if (req.method === 'GET' && route === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ data: [{ id: bound.modelId, type: 'model', display_name: bound.modelId }], has_more: false, first_id: bound.modelId, last_id: bound.modelId })); return
    }
    if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(route)) { error(res, 'Unsupported local Messages route.', 404); return }
    if (!req.headers['content-type']?.startsWith('application/json')) { error(res, 'Expected application/json.'); return }
    let aborted = false, waitingForAdmission = false, jobId: string | undefined, cancelStarted = false, timer: ReturnType<typeof setTimeout> | undefined, ownerWatch: ReturnType<typeof setInterval> | undefined
    let interrupt!: (error: Error) => void
    let interruption: HeldError | undefined
    const stopped = new Promise<never>((_, reject) => { interrupt = reject }); void stopped.catch(() => {})
    const cancel = async () => {
      if (!jobId || cancelStarted || !ownerOk()) return
      cancelStarted = true
      try { await deps.cancel(jobId) } catch { /* Cancellation is best effort; the ledger remains authoritative. */ }
    }
    const stop = () => { if (aborted) return; aborted = true; interruption = new HeldError(waitingForAdmission ? 'The request stopped while waiting for Evani Cloud’s request limit. No credits were reserved for this request.' : 'The request stopped. Check its Evani job before retrying.'); interrupt(interruption); void cancel() }
    const clientClosed = () => { if (!res.writableEnded) stop() }
    active.add(stop); req.once('aborted', stop); res.once('close', clientClosed)
    timer = setTimeout(stop, deadlineMs)
    const guard = () => { if (!ownerOk()) { stop(); fail('The Evani account changed. Reconnect the model before continuing.') } if (aborted || closing) throw interruption ?? new HeldError('The request stopped. Check its Evani job before retrying.') }
    try {
      const chunks: Buffer[] = []; let bytes = 0
      let cleanup = () => {}
      try {
        await Promise.race([new Promise<void>((resolve, reject) => {
          const data = (chunk: Buffer) => {
            bytes += chunk.length
            if (bytes > maxBodyBytes) { reject(new HeldError('Messages request exceeds the local size limit.')); return }
            chunks.push(chunk)
          }
          const end = () => resolve(), bad = () => reject(new HeldError('Messages request interrupted.'))
          cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', bad) }
          req.on('data', data); req.once('end', end); req.once('error', bad)
        }), stopped])
      } finally { cleanup(); req.resume() }
      const count = route === '/v1/messages/count_tokens'
      let raw: unknown; try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { fail('Invalid Messages JSON.') }
      const body = requestBody(raw, bound.modelId, count); guard()
      if (bound.sdkEffortPolicy === 'none' && body.output_config !== undefined) {
        // This token is bound to an admitted no-effort model and a session/UI
        // with no effort choice. The actual SDK injects high even with effort
        // unset and empty supported-capabilities. Normalize only that default;
        // any other requested level is an error, never silently downgraded.
        if (body.output_config.effort !== 'high') fail('This model has no selectable reasoning effort. Remove the effort setting before retrying.')
        delete body.output_config
      }
      if (count) {
        const estimate = Buffer.byteLength(JSON.stringify(body), 'utf8') + 1024 + body.messages.length * 32
        res.writeHead(200, { 'content-type': 'application/json', 'x-evani-token-estimate': 'conservative-utf8-bytes-not-billable', 'cache-control': 'no-store' }); res.end(JSON.stringify({ input_tokens: estimate })); return
      }
      const stream = body.stream === true
      const event = (name: string, data: Json) => { if (!res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`) }
      // Do not commit HTTP200/SSE until settled output is validated. The Agent
      // SDK retries an error inside a200 stream as a fresh model request even
      // when its error type says invalid_request_error, duplicating paid work.
      // Ownership still gets checked while a long submission is outstanding.
      ownerWatch = setInterval(() => { if (!ownerOk()) stop() }, Math.min(1000, pollMs))
      const requestId = randomUUID()
      const held = deps.canSubmit?.(bound.modelId, bound.ownerId, body)
      if (held) fail(held)
      const submission = (async () => {
        let admissionRejects = 0
        while (true) {
          guard()
          const wait = submitBlockedUntil - Date.now()
          if (wait > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined
            waitingForAdmission = true
            try { await Promise.race([new Promise(resolve => { timer = setTimeout(resolve, wait) }), stopped]) }
            finally { waitingForAdmission = false; if (timer) clearTimeout(timer) }
            guard()
          }
          try {
            const value = await deps.submit({ ...body, stream: false, requestId, modelId: bound.modelId })
            if (value?.job && text(value.job.id) && value.job.id) jobId = value.job.id
            if (aborted) void cancel()
            return value
          } catch (e) {
            if ((e as { code?: string })?.code !== 'rate-limited') throw e
            // Only this explicit pre-reservation refusal is safe to retry. Keep
            // the same idempotency key; ambiguous/accepted requests never loop.
            if (++admissionRejects > 3) fail('Evani Cloud’s request limit is still busy. No credits were reserved for this request. Wait a moment before trying again.')
            submitBlockedUntil = Math.max(submitBlockedUntil, Date.now() + submitRateLimitMs)
          }
        }
      })()
      let job: CloudProxyJob
      try { job = (await Promise.race([submission, stopped])).job }
      catch (e) {
        guard()
        const code = (e as { code?: string })?.code
        if (code && Object.hasOwn(rejectedBeforeDispatch, code)) fail(rejectedBeforeDispatch[code])
        if (code !== 'unreachable') throw e
        // The API gateway can lose a long inference response while its server
        // invocation continues. Recover only by reading our original job ID.
        jobId = requestId
        job = { id: requestId, state: 'unknown', dispatchPending: true, billingState: 'reserved' }
      }
      let statusFailures = 0
      while (true) {
        guard()
        if (!job || !jobId || job.id !== jobId) fail('Evani returned an uncertain job identity. Do not automatically retry this paid request.')
        if (job.state === 'completed') break
        if (!['queued', 'running'].includes(job.state) && !(job.state === 'unknown' && job.dispatchPending)) fail('Evani could not confirm completion. Check the job before retrying; the request may already be billed.')
        const backoff = statusFailures ? Math.min(15_000, pollMs * 2 ** statusFailures) : pollMs
        await Promise.race([new Promise(resolve => setTimeout(resolve, pollDelay(backoff))), stopped]); guard()
        try {
          job = (await Promise.race([deps.status(jobId!), stopped])).job
          statusFailures = 0
        } catch (e) {
          guard()
          const code = (e as { code?: string })?.code
          // Status is an idempotent read of the SAME paid job. Retrying a
          // temporary read failure is safe; never repeat the submission.
          if (!['rate-limited', 'cloud-unavailable', 'unreachable'].includes(code ?? '') || ++statusFailures > 6) throw e
        }
      }
      const message = completed(job, bound.modelId); guard()
      if (!stream) { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(message)); return }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      event('ping', { type: 'ping' })
      event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { ...message.usage, output_tokens: 0 } } })
      message.content.forEach((block: Json, index: number) => {
        event('content_block_start', { type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id, name: block.name, input: {} } })
        event('content_block_delta', { type: 'content_block_delta', index, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
        event('content_block_stop', { type: 'content_block_stop', index })
      })
      event('message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence }, usage: { output_tokens: message.usage.output_tokens } })
      event('message_stop', { type: 'message_stop' }); res.end()
    } catch (e) {
      // Never return retryable 429/5xx: a lost submit/status reply may already have cost credits.
      error(res, e instanceof HeldError ? e.message : 'Evani could not confirm this request. Check the job before retrying; it may already be billed.')
    } finally {
      if (timer) clearTimeout(timer); if (ownerWatch) clearInterval(ownerWatch)
      active.delete(stop); req.off('aborted', stop); res.off('close', clientClosed)
    }
  }
  return {
    async start(): Promise<void> {
      if (port) return
      if (closing) throw new Error('Cloud model proxy is closed.')
      starting ??= new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); const address = server.address(); if (!address || typeof address === 'string') return reject(new Error('No loopback address.')); port = address.port; resolve() }) })
      await starting
    },
    bind(modelId: string, ownerId: string, policy: { sdkEffortPolicy?: 'none' } = {}): { baseUrl: string; token: string } {
      if (!port || closing || !modelId || modelId.length > 200 || !ownerId || deps.owner() !== ownerId) throw new Error('Start the proxy and sign in to the matching Evani account first.')
      const token = randomBytes(32).toString('base64url'); bindings.set(token, { modelId, ownerId, ...(policy.sdkEffortPolicy === 'none' ? { sdkEffortPolicy: 'none' } : {}) }); return { baseUrl: `http://127.0.0.1:${port}`, token }
    },
    revoke(token: string): void { bindings.delete(token) },
    async close(): Promise<void> {
      closing = true; bindings.clear(); for (const stop of active) stop()
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    }
  }
}


