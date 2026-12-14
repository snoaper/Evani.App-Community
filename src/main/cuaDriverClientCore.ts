// A tiny MCP client for Cua Driver (`cua-driver.exe mcp`): newline-delimited
// JSON-RPC over the driver's stdin and stdout. No Electron and no process
// handling here (cuaDriver.ts starts the program), so tests drive it with a
// stub driver.
//
// It also turns what Evani.App's desktop tools want into the driver's own
// arguments. The driver's tools change between versions (an element is an
// `element_index` in older ones, an `element_token` "<snapshot>:<index>" in
// newer ones; foreground is `delivery_mode:"foreground"`), and every tool
// rejects unknown keys, so arguments are built from the live `tools/list`
// schema rather than guessed.

// The driver's environment: only what Windows programs need (no keys or
// tokens from Evani.App's), its home folder inside Evani.App's profile, the
// usage reports and update checks it would otherwise make turned off, and
// approvals left on ("standard"; Evani.App never passes the bypass flag).
import { createLineFrames } from './lineFramesCore'

const PASS_ENV = [
  'SystemRoot', 'windir', 'SystemDrive', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'LOCALAPPDATA', 'APPDATA',
  'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
  'ALLUSERSPROFILE', 'PUBLIC', 'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS'
]
export function driverEnv(base: Record<string, string | undefined>, home: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lower = new Map(Object.keys(base).map((k) => [k.toLowerCase(), k]))
  for (const k of PASS_ENV) {
    const real = lower.get(k.toLowerCase())
    if (real && base[real] !== undefined) out[real] = String(base[real])
  }
  return {
    ...out,
    CUA_DRIVER_RS_HOME: home,
    DO_NOT_TRACK: '1',
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    CUA_TELEMETRY_ENABLED: '0',
    CUA_DRIVER_RS_UPDATE_CHECK: '0',
    CUA_DRIVER_PERMISSION_MODE: 'standard'
  }
}
export const DRIVER_ARGS = ['mcp'] // stdio MCP, the driver running inside its own process (no daemon, service or task)

export const MCP_PROTOCOL = '2025-06-18'
export const DEFAULT_TIMEOUT_MS = 30_000

export interface DriverTool {
  name: string
  description?: string
  inputSchema?: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }
}

export interface McpContent {
  type: string
  text?: string
  data?: string
  mimeType?: string
}

export interface RawToolResult {
  content?: McpContent[]
  structuredContent?: Record<string, any>
  isError?: boolean
}

export class McpError extends Error {
  code: number | string
  constructor(message: string, code: number | string) {
    super(message)
    this.code = code
  }
}

interface Pending {
  resolve(v: any): void
  reject(e: Error): void
  timer: ReturnType<typeof setTimeout> | null
  cleanup(): void
}

export interface McpClient {
  feed(chunk: string | Buffer): void
  closed(reason: string): void
  request(method: string, params?: unknown, o?: { signal?: AbortSignal; timeoutMs?: number }): Promise<any>
  notify(method: string, params?: unknown): void
  pending(): number
}

// A line longer than this is dropped (like desktopProbeCore.ts's
// RPC_MAX_LINE_CHARS), so a runaway driver can't fill Evani.App's memory.
export const MCP_MAX_LINE_CHARS = 32 * 1024 * 1024

export function createMcpClient(o: {
  write(line: string): void
  timeoutMs?: number
  onNotification?(method: string, params: any): void
  maxLineChars?: number
}): McpClient {
  let nextId = 1
  const maxLine = o.maxLineChars ?? MCP_MAX_LINE_CHARS
  let dead: string | null = null
  const waiting = new Map<number, Pending>()

  const settle = (id: number): Pending | undefined => {
    const p = waiting.get(id)
    if (!p) return undefined
    waiting.delete(id)
    if (p.timer) clearTimeout(p.timer)
    p.cleanup()
    return p
  }

  const handle = (msg: any): void => {
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = settle(Number(msg.id))
      if (!p) return
      if (msg.error) p.reject(new McpError(String(msg.error.message ?? 'Driver error'), msg.error.code ?? 'error'))
      else p.resolve(msg.result)
      return
    }
    if (typeof msg.method === 'string' && (msg.id === undefined || msg.id === null)) o.onNotification?.(msg.method, msg.params)
    // Requests from the driver (sampling, roots...) aren't supported: say so.
    else if (typeof msg.method === 'string') o.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported' } }) + '\n')
  }

  const frames = createLineFrames(maxLine, (line) => {
    try { handle(JSON.parse(line)) } catch { /* A log line on stdout: ignored. */ }
  })
  return {
    feed(chunk) { if (!dead) frames.feed(chunk) },
    closed(reason) {
      dead = reason
      frames.clear()
      for (const id of [...waiting.keys()]) settle(id)?.reject(new McpError(reason, 'closed'))
    },
    request(method, params, opts = {}) {
      if (dead) return Promise.reject(new McpError(dead, 'closed'))
      if (opts.signal?.aborted) return Promise.reject(new McpError('Stopped', 'aborted'))
      const id = nextId++
      return new Promise((resolve, reject) => {
        const cancel = (reason: string, code: string, message: string) => {
          const p = settle(id)
          if (!p) return
          try {
            o.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } }) + '\n')
          } catch {
            // Already gone.
          }
          p.reject(new McpError(message, code))
        }
        const onAbort = () => cancel('Stopped by the user', 'aborted', 'Stopped')
        const ms = opts.timeoutMs ?? o.timeoutMs ?? DEFAULT_TIMEOUT_MS
        const timer = ms > 0 ? setTimeout(() => cancel('Request timed out', 'timeout', `The driver didn't answer within ${Math.round(ms / 1000)} s`), ms) : null
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        waiting.set(id, { resolve, reject, timer, cleanup: () => opts.signal?.removeEventListener('abort', onAbort) })
        try {
          o.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n')
        } catch (e) {
          settle(id)?.reject(e instanceof Error ? e : new Error(String(e)))
        }
      })
    },
    notify(method, params) {
      if (dead) return
      o.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }) + '\n')
    },
    pending: () => waiting.size
  }
}

export async function initialize(client: McpClient, version: string): Promise<{ serverInfo?: { name?: string; version?: string } }> {
  const res = await client.request('initialize', { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: { name: 'Evani.App', version } }, { timeoutMs: 20_000 })
  client.notify('notifications/initialized')
  return res ?? {}
}

export async function listTools(client: McpClient): Promise<Map<string, DriverTool>> {
  const res = await client.request('tools/list', {}, { timeoutMs: 20_000 })
  const out = new Map<string, DriverTool>()
  for (const t of res?.tools ?? []) if (t && typeof t.name === 'string') out.set(t.name, t)
  return out
}

// ---- Arguments ----

export interface WantedArgs {
  [key: string]: unknown
  element?: number // a row index [N] from the latest read of this window
  foreground?: boolean
}

export type AdaptResult = { ok: true; args: Record<string, unknown> } | { ok: false; reason: string }

// What Evani.App wants -> what this driver version's tool accepts.
export function adaptArgs(tool: DriverTool | undefined, wanted: WantedArgs, snapshotId?: string | null): AdaptResult {
  if (!tool) return { ok: false, reason: "This version of the driver doesn't have that action." }
  const props = tool.inputSchema?.properties ?? {}
  const open = tool.inputSchema?.additionalProperties !== false
  const has = (k: string) => Object.prototype.hasOwnProperty.call(props, k)
  const out: Record<string, unknown> = {}
  if (wanted.element !== undefined && wanted.element !== null) {
    const n = Number(wanted.element)
    if (!Number.isInteger(n) || n < 0) return { ok: false, reason: 'element must be a row number [N] from desktop read.' }
    if (has('element_token') && snapshotId) {
      out.element_token = `${snapshotId}:${n}`
    } else if (has('element_index')) out.element_index = n
    else if (has('element_token')) return { ok: false, reason: 'Read the window first (desktop read), then use its row numbers.' }
    else return { ok: false, reason: "This action doesn't take an element." }
  }
  if (wanted.foreground) {
    if (has('delivery_mode')) out.delivery_mode = 'foreground'
    else if (has('foreground')) out.foreground = true
    else return { ok: false, reason: "This driver can't bring that app forward for this action." }
  }
  for (const [k, v] of Object.entries(wanted)) {
    if (k === 'element' || k === 'foreground' || v === undefined) continue
    // pid and window_id stay with a token: Cua Driver 0.34 needs pid at run time even though its schema doesn't mark it required.
    if (has(k) || open) out[k] = v
  }
  return { ok: true, args: out }
}

// ---- Results ----

export interface ToolOutcome {
  ok: boolean
  text: string
  images: { data: string; mimeType: string }[]
  structured: Record<string, any>
  code?: string // background_unavailable, element_not_visible, ...
}

export const BACKGROUND_CODES = new Set(['background_unavailable', 'background_occluded'])

export function outcomeOf(raw: RawToolResult | undefined): ToolOutcome {
  const content = Array.isArray(raw?.content) ? raw!.content : []
  const text = content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n')
  const images = content.filter((c) => c.type === 'image' && typeof c.data === 'string').map((c) => ({ data: c.data!, mimeType: c.mimeType || 'image/png' }))
  const structured = raw?.structuredContent && typeof raw.structuredContent === 'object' ? raw.structuredContent : {}
  let code: string | undefined = typeof structured.code === 'string' ? structured.code : typeof structured.refusal?.code === 'string' ? structured.refusal.code : undefined
  if (!code && raw?.isError && /background_unavailable|background_occluded/.test(text)) code = /background_occluded/.test(text) ? 'background_occluded' : 'background_unavailable'
  return { ok: !raw?.isError, text, images, structured, code }
}

export const needsForeground = (o: ToolOutcome): boolean => !o.ok && !!o.code && (BACKGROUND_CODES.has(o.code) || o.structured?.escalation?.recommended === 'foreground')

// ---- Window reads ----

export interface ElementRow {
  index: number
  role: string
  name: string
  id: string
  value: string
  line: string
}

export interface WindowRead {
  snapshotId: string | null
  windowId: number | null
  pid: number | null
  rows: Map<number, ElementRow>
}

const ROW = /^\s*[-+~]?\s*-?\s*\[(\d+)\]\s+(\S+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/

export function parseRow(line: string): ElementRow | null {
  const m = ROW.exec(line)
  if (!m) return null
  const rest = m[4] ?? ''
  const id = /\bid=([^\s\]]+)/.exec(rest)?.[1] ?? ''
  const value = /(?:^|\s)=\s*"((?:[^"\\]|\\.)*)"/.exec(rest)?.[1] ?? /\bvalue=("(?:[^"\\]|\\.)*"|[^\s\]]+)/.exec(rest)?.[1]?.replace(/^"|"$/g, '') ?? ''
  return { index: Number(m[1]), role: m[2], name: m[3] ?? '', id, value, line: line.trim() }
}

export function parseWindowRead(text: string, structured: Record<string, any> = {}): WindowRead {
  const head = String(text ?? '')
  const snapshotId = typeof structured.snapshot_id === 'string' ? structured.snapshot_id : /\b(s[0-9a-f]{8})\b/.exec(head)?.[1] ?? null
  const windowId = Number(structured.window_id ?? /\bwindow_id=(\d+)/.exec(head)?.[1] ?? NaN)
  const pid = Number(structured.pid ?? /\bpid=(\d+)/.exec(head)?.[1] ?? NaN)
  const rows = new Map<number, ElementRow>()
  const tree = typeof structured.tree_markdown === 'string' ? structured.tree_markdown : head
  for (const line of tree.split(/\r?\n/)) {
    const row = parseRow(line)
    if (row) rows.set(row.index, row)
  }
  return { snapshotId, windowId: Number.isFinite(windowId) ? windowId : null, pid: Number.isFinite(pid) ? pid : null, rows }
}

export interface DriverWindow {
  windowId: number
  pid: number
  app: string
  title: string
  onScreen: boolean
  minimized: boolean
  z: number | null
  bounds?: { x: number; y: number; width: number; height: number }
}

export function parseWindows(o: ToolOutcome): DriverWindow[] {
  const list = Array.isArray(o.structured?.windows) ? o.structured.windows : []
  return list
    .map((w: any) => ({
      windowId: Number(w.window_id),
      pid: Number(w.pid),
      app: String(w.app_name ?? ''),
      title: String(w.title ?? ''),
      onScreen: w.is_on_screen !== false,
      minimized: !!w.minimized,
      z: typeof w.z_index === 'number' ? w.z_index : null,
      bounds: w.bounds && typeof w.bounds === 'object' ? { x: Number(w.bounds.x), y: Number(w.bounds.y), width: Number(w.bounds.width), height: Number(w.bounds.height) } : undefined
    }))
    .filter((w: DriverWindow) => Number.isFinite(w.windowId) && Number.isFinite(w.pid))
}
