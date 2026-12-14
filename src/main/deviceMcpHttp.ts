// The local endpoint that gives Codex workers the test-device tools, QQloop's
// request_review, custom tabs' actions and reads, and every other Evani.App tool a
// Claude worker gets (codexSharedTools.ts; the rules: deviceMcpHttpCore.ts). Started when a Codex worker
// starts and closed when the last one ends; it listens on 127.0.0.1 only, on a
// port the system picks. Each run gets its own random token, bound to its project
// and run, and loses it when it ends. Nothing here logs a request body or a token.

import http from 'node:http'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { CODEX_DESKTOP_PATH, CODEX_TOOLS_TOKEN_ENV, MAX_BODY, MCP_PATH, codexTabDesk, codexToolsConfig, codexWorkerToolTimeoutSec, handleMcp, sharedToolDesk, whoCalls, type McpCaller, type SharedToolDesk } from './deviceMcpHttpCore'
import { deviceToolDesk } from './devicesTool'
import { qqRunReviewHandler } from './qqReviewTool'
import { getState } from './store'
import { askMaxWaitMinutes } from '../shared/askUser'
import { isAssistant } from '../shared/assistant'
import { CODEX_ASSISTANT_PATH, MAX_PROJECT_TOOL_BODY } from './deviceMcpHttpCore'

const tokens = new Map<string, McpCaller>() // token -> its project and run
// A film supplies a private tool desk. Its token must never resolve to the visible project's tools.
const privateTools = new Map<string, SharedToolDesk>()
const runSignals = new Map<string, AbortController>()
let server: http.Server | null = null
let starting: Promise<number> | null = null
// Tests only: hold each `initialize` answer this long, as a busy PC does (tests/conformanceGate.test.mjs proves Codex still
// waits for Evani.App's tools: deviceMcpHttpCore.ts codexToolsConfig `required`).
let handshakeDelayMs = 0
export function setCodexHandshakeDelayForTests(ms: number): void {
  handshakeDelayMs = Math.max(0, ms)
}

function serve(req: http.IncomingMessage, res: http.ServerResponse, port: number): void {
  const who = whoCalls(
    { method: req.method ?? '', path: req.url ?? '', host: req.headers.host, origin: req.headers.origin as string | undefined, authorization: req.headers.authorization, port },
    tokens
  )
  if ('status' in who) {
    res.writeHead(who.status, { 'content-type': 'text/plain', ...(who.status === 405 ? { allow: 'POST' } : {}) }).end(who.error)
    req.resume()
    return
  }
  const scoped = who.runId ? privateTools.get(who.runId) : undefined
  const lifetime = who.runId ? runSignals.get(who.runId)?.signal : undefined
  const route = req.url?.split('?')[0]
  const limit = scoped ? 3 * 1024 * 1024 : lifetime && route === MCP_PATH ? MAX_PROJECT_TOOL_BODY : MAX_BODY
  let size = 0
  const chunks: Buffer[] = []
  req.on('data', (c: Buffer) => {
    size += c.length
    if (size > limit) {
      res.writeHead(413).end()
      req.destroy()
    } else chunks.push(c)
  })
  req.on('end', () => {
    if (res.writableEnded) return
    let body: unknown
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      return
    }
    // Codex gave up on the call (its tool timeout, the run stopped): a review waiting for its reviewer ends.
    const gone = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    const review = qqRunReviewHandler()
    const namespace = route === CODEX_ASSISTANT_PATH ? 'tess' : route === CODEX_DESKTOP_PATH ? 'desktop' : 'evani'
    const signal = lifetime ? AbortSignal.any([gone.signal, lifetime]) : gone.signal
    const held = handshakeDelayMs && (body as { method?: unknown })?.method === 'initialize' ? new Promise((r) => setTimeout(r, handshakeDelayMs)) : Promise.resolve()
    void held.then(() => handleMcp(body, who, deviceToolDesk(), { server: namespace, review, tabs: codexTabDesk(), shared: scoped ?? sharedToolDesk(namespace), signal })).then(
      (out) => {
        if (res.writableEnded) return
        if (out === null) res.writeHead(202).end()
        else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out))
      },
      () => !res.writableEnded && res.writeHead(500).end()
    )
  })
}

function start(): Promise<number> {
  if (server?.listening) return Promise.resolve((server.address() as AddressInfo).port)
  if (starting) return starting
  starting = new Promise<number>((resolve, reject) => {
    const s = http.createServer((req, res) => serve(req, res, (s.address() as AddressInfo).port))
    // A tool call can wait for the user's answer on a card (up to Codex's tool timeout).
    s.requestTimeout = 0
    s.headersTimeout = 30_000
    s.keepAliveTimeout = 5_000
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      server = s
      resolve((s.address() as AddressInfo).port)
    })
  }).finally(() => {
    starting = null
  })
  return starting
}

function stopWhenIdle(): void {
  if (tokens.size || !server) return
  const s = server
  server = null
  s.close()
  s.closeAllConnections?.()
}

export interface CodexDeviceTools {
  bindReleaseBash: (route: NonNullable<McpCaller['releaseBash']>) => void
  args: string[] // the `-c` settings for `codex exec`
  env: Record<string, string> // the run's token (only in that run's environment)
  end: () => void // the run ended: its token stops working
}

// The tools for one Codex run in this project. `runId`: a worker's run (its Threads row), which also
// gets request_review with itself as the builder; helpers never pass one. Null when the endpoint
// can't start: the run goes ahead without them.
export async function codexDeviceTools(projectId: string, runId?: string, role?: 'orchestrator', scoped?: SharedToolDesk): Promise<CodexDeviceTools | null> {
  if (scoped && (!runId || role || runSignals.has(runId))) return null
  let port: number
  try {
    port = await start()
  } catch (e) {
    console.error(`[devices] the Codex device tools couldn't start: ${(e as Error).message}`)
    return null
  }
  const token = randomBytes(32).toString('base64url')
  const caller: McpCaller = { projectId, ...(runId ? { runId } : {}), ...(role ? { role } : {}) }
  tokens.set(token, caller)
  const lifetime = new AbortController()
  if (runId && scoped) privateTools.set(runId, scoped)
  if (runId) runSignals.set(runId, lifetime)
  let ended = false
  return {
    bindReleaseBash: (route) => {
      if (!ended && runId && !role && !scoped && !caller.releaseBash) caller.releaseBash = route
    },
    // A worker's ask_user can wait for the user as long as Settings allows: Codex mustn't give up first.
    args: [
      ...codexToolsConfig(`http://127.0.0.1:${port}${MCP_PATH}`, runId ? codexWorkerToolTimeoutSec(askMaxWaitMinutes(getState().settings)) : undefined),
      ...(runId && !scoped ? codexToolsConfig(`http://127.0.0.1:${port}${CODEX_DESKTOP_PATH}`, undefined, 'desktop') : []),
      ...(runId && role === 'orchestrator' && isAssistant(projectId) && !scoped
        ? codexToolsConfig(`http://127.0.0.1:${port}${CODEX_ASSISTANT_PATH}`, undefined, 'tess') : [])
    ],
    env: { [CODEX_TOOLS_TOKEN_ENV]: token },
    end: () => {
      if (ended) return
      ended = true
      tokens.delete(token)
      lifetime.abort()
      if (runId) {
        runSignals.delete(runId)
        privateTools.delete(runId)
        if (!scoped) sharedToolDesk('desktop')?.end?.(projectId, runId)
      }
      stopWhenIdle()
    }
  }
}
