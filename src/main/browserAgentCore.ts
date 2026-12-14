// The browser_* tools (browserTool.ts) on the live Browser tab page: what a helper
// may ask for (parseAgentOp), and everything that shapes what it gets back:
//   - the page structure: an accessibility-style tree, each line with a reference
//     number (the element's DevTools backend node id: stable while the page lives);
//   - console messages and network requests in small rolling buffers (on only while
//     a helper uses the tools: browserAgent.ts);
//   - secrets removed from everything: authorization and cookie headers, password
//     fields' values (wherever they would show), password-like fields in request
//     bodies; and every answer capped in size, with a note saying so.
// No Electron imports: tests/browserTools.test.mjs runs it in Node.

import { z } from 'zod'

// ---- Size caps ----

export const CAP = {
  tree: 40_000, // characters of page structure
  treeNodes: 2_000,
  text: 30_000, // characters of page text
  find: 50, // matches
  logs: 200, // console entries returned
  logEntry: 2_000, // characters per console entry
  logBuffer: 300, // console entries kept
  network: 150, // requests returned
  netBuffer: 300, // requests kept
  headerValue: 1_000,
  body: 20_000, // characters of a response or request body
  evalResult: 20_000,
  url: 2_000
} as const

// Cut text to `max` characters, saying how much was left out.
export function capText(text: string, max: number, what = 'characters'): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… [cut: ${text.length - max} more ${what} not shown]`
}

// ---- Secrets ----

export const HIDDEN = '[hidden]'
export const HIDDEN_PASSWORD = '[hidden password]'

// Headers never shown to helpers (their names stay, so the helper knows one was sent).
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'set-cookie2', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token', 'api-key'])
export const isSecretHeader = (name: string) => SECRET_HEADERS.has(name.trim().toLowerCase())

export function redactHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers || typeof headers !== 'object') return out
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    out[k] = isSecretHeader(k) ? HIDDEN : capText(String(v ?? ''), CAP.headerValue)
  }
  return out
}

// Field names whose values are secrets in a form or JSON body.
const SECRET_FIELD = /pass(?:word|wd|phrase)?|secret|token|api[-_]?key|auth|session|credential|otp|pin\b|cvv|cvc/i

// A request or response body with password-like fields blanked (JSON and form-encoded),
// plus any known password value anywhere in it.
export function redactBody(body: string, secrets: readonly string[] = []): string {
  let text = body
  const trimmed = text.trim()
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length < 2_000_000) {
    try {
      const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk)
        if (v && typeof v === 'object') {
          const o: Record<string, unknown> = {}
          for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = SECRET_FIELD.test(k) && (typeof x === 'string' || typeof x === 'number') ? HIDDEN : walk(x)
          return o
        }
        return v
      }
      text = JSON.stringify(walk(JSON.parse(trimmed)))
    } catch {
      // Not JSON after all: treated as text below.
    }
  } else if (/^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/.test(trimmed)) {
    text = trimmed
      .split('&')
      .map((pair) => {
        const at = pair.indexOf('=')
        let name = pair.slice(0, at)
        try {
          name = decodeURIComponent(name.replace(/\+/g, ' '))
        } catch {
          // Keep it as it is.
        }
        return SECRET_FIELD.test(name) ? `${pair.slice(0, at)}=${HIDDEN}` : pair
      })
      .join('&')
  }
  return scrubSecrets(text, secrets)
}

// Known secret values (the page's password fields right now) and bearer tokens, wherever they appear.
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${HIDDEN}`)
  const list = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 3))].sort((a, b) => b.length - a.length)
  for (const s of list) out = out.split(s).join(HIDDEN_PASSWORD)
  return out
}

// ---- What a helper may ask ----

const ref = z.number().int().positive().max(2 ** 31)
const selector = z.string().min(1).max(500)
const target = { ref: ref.optional(), selector: selector.optional() }
const waitFor = z
  .object({
    text: z.string().min(1).max(500).optional(), // this text shows on the page
    selector: selector.optional(), // an element matching this shows
    gone: z.boolean().optional(), // ... or is gone instead
    load: z.boolean().optional(), // the page finished loading
    ms: z.number().int().min(0).max(30_000).optional(), // just wait this long
    timeoutMs: z.number().int().min(100).max(30_000).optional()
  })
  .strict()

const opSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('info') }).strict(),
  z.object({ op: z.literal('tree'), interactive: z.boolean().optional(), maxChars: z.number().int().min(500).max(CAP.tree).optional() }).strict(),
  z.object({ op: z.literal('text'), maxChars: z.number().int().min(200).max(CAP.text).optional() }).strict(),
  z.object({ op: z.literal('find'), query: z.string().min(1).max(500) }).strict(),
  z.object({ op: z.literal('logs'), level: z.enum(['all', 'error', 'warning', 'info', 'log', 'debug']).optional(), filter: z.string().max(500).optional(), limit: z.number().int().min(1).max(CAP.logs).optional(), clear: z.boolean().optional() }).strict(),
  z
    .object({
      op: z.literal('network'),
      filter: z.string().max(500).optional(),
      failedOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(CAP.network).optional(),
      id: z.string().max(200).optional(), // one request in full: its headers (and body: true)
      body: z.boolean().optional(),
      clear: z.boolean().optional()
    })
    .strict(),
  z.object({ op: z.literal('watch'), on: z.boolean() }).strict(),
  z.object({ op: z.literal('click'), ...target, double: z.boolean().optional(), button: z.enum(['left', 'right', 'middle']).optional(), waitFor: waitFor.optional() }).strict(),
  z.object({ op: z.literal('hover'), ...target }).strict(),
  z.object({ op: z.literal('type'), ...target, text: z.string().max(10_000), clear: z.boolean().optional(), submit: z.boolean().optional(), waitFor: waitFor.optional() }).strict(),
  z.object({ op: z.literal('key'), keys: z.string().min(1).max(200), ...target, waitFor: waitFor.optional() }).strict(),
  z.object({ op: z.literal('scroll'), ...target, dx: z.number().finite().min(-100_000).max(100_000).optional(), dy: z.number().finite().min(-100_000).max(100_000).optional() }).strict(),
  z
    .object({
      op: z.literal('fill'),
      fields: z.array(z.object({ ...target, value: z.union([z.string().max(10_000), z.boolean()]) }).strict()).min(1).max(50),
      waitFor: waitFor.optional()
    })
    .strict(),
  z.object({ op: z.literal('upload'), ...target, files: z.array(z.string().min(1).max(1000)).min(1).max(20) }).strict(),
  z.object({ op: z.literal('wait'), waitFor }).strict(),
  z.object({ op: z.literal('eval'), code: z.string().min(1).max(50_000), timeoutMs: z.number().int().min(100).max(30_000).optional() }).strict()
])

export type AgentOp = z.infer<typeof opSchema>
export type WaitFor = z.infer<typeof waitFor>
export type AgentTarget = { ref?: number; selector?: string }

export const TARGET_OPS = new Set(['click', 'hover', 'type', 'upload'])

// A request, checked; a plain error when it's wrong.
export function parseAgentOp(raw: unknown): AgentOp | { error: string } {
  const parsed = opSchema.safeParse(raw)
  if (!parsed.success) return { error: `That request isn't right: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ')}` }
  const op = parsed.data
  if (TARGET_OPS.has(op.op) && !('ref' in op && op.ref) && !('selector' in op && op.selector)) return { error: 'Say which element: a ref number from the page structure, or a CSS selector.' }
  if (op.op === 'fill' && op.fields.some((f) => !f.ref && !f.selector)) return { error: 'Each field needs a ref number or a CSS selector.' }
  return op
}

export const isReadOp = (op: AgentOp) => op.op === 'info' || op.op === 'tree' || op.op === 'text' || op.op === 'find' || op.op === 'logs' || op.op === 'network' || op.op === 'watch' || op.op === 'wait'

// ---- The page structure ----

// One node of DevTools' Accessibility.getFullAXTree, as much as is used here.
export interface AXNode {
  nodeId: string
  ignored?: boolean
  role?: { value?: unknown }
  name?: { value?: unknown }
  value?: { value?: unknown }
  description?: { value?: unknown }
  properties?: { name: string; value?: { value?: unknown } }[]
  childIds?: string[]
  parentId?: string
  backendDOMNodeId?: number
}

const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'textField', 'TextField'])
// Wrappers that add nothing on their own: their children are shown in their place.
const PLAIN = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'Section', 'LineBreak', 'InlineTextBox', 'RootWebArea', 'WebArea', 'paragraph', 'Div'])
const STATES = ['checked', 'selected', 'expanded', 'pressed', 'disabled', 'required', 'invalid', 'focused', 'level'] as const

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const quote = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').trim().slice(0, 300))

export interface TreeResult {
  text: string
  nodes: number // lines shown
  cut: boolean
}

// The tree as indented lines: `- button "Save" [ref=123]`. `passwords`: backend node
// ids of password fields (their values never show). `interactive`: only things you
// can click or type into, as a flat list.
export function buildTree(nodes: readonly AXNode[], opts: { passwords?: ReadonlySet<number>; interactive?: boolean; maxChars?: number; secrets?: readonly string[] } = {}): TreeResult {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]))
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId)) ?? nodes[0]
  const maxChars = opts.maxChars ?? CAP.tree
  const lines: string[] = []
  let chars = 0
  let cut = false
  const seen = new Set<string>()

  const line = (n: AXNode, depth: number): boolean => {
    const role = str(n.role?.value)
    const name = str(n.name?.value)
    const isPassword = n.backendDOMNodeId !== undefined && !!opts.passwords?.has(n.backendDOMNodeId)
    if (role === 'StaticText') {
      if (opts.interactive || !name.trim()) return false
      return push(`${'  '.repeat(depth)}- text ${quote(name)}`)
    }
    if (opts.interactive ? !INTERACTIVE.has(role) : PLAIN.has(role) && !name.trim()) return false
    let s = `${opts.interactive ? '' : '  '.repeat(depth)}- ${role || 'node'}`
    if (name.trim()) s += ` ${quote(name)}`
    const value = str(n.value?.value)
    if (value) s += `: ${isPassword ? HIDDEN_PASSWORD : quote(value)}`
    else if (isPassword) s += ' (password field)'
    for (const p of n.properties ?? []) {
      if (!(STATES as readonly string[]).includes(p.name)) continue
      const v = p.value?.value
      if (v === false || v === undefined || v === 'false') continue
      s += p.name === 'level' ? ` [level=${str(v)}]` : v === true || v === 'true' ? ` [${p.name}]` : ` [${p.name}=${str(v)}]`
    }
    const url = (n.properties ?? []).find((p) => p.name === 'url')?.value?.value
    if (role === 'link' && typeof url === 'string' && url) s += ` (${capText(url, 200)})`
    if (n.backendDOMNodeId) s += ` [ref=${n.backendDOMNodeId}]`
    return push(s)
  }
  const push = (s: string): boolean => {
    if (cut) return false
    const clean = scrubSecrets(s, opts.secrets)
    if (chars + clean.length + 1 > maxChars || lines.length >= CAP.treeNodes) {
      cut = true
      return false
    }
    lines.push(clean)
    chars += clean.length + 1
    return true
  }
  const walk = (n: AXNode | undefined, depth: number) => {
    if (!n || seen.has(n.nodeId) || cut) return
    seen.add(n.nodeId)
    const shown = !n.ignored && line(n, depth)
    for (const id of n.childIds ?? []) walk(byId.get(id), shown ? depth + 1 : depth)
  }
  walk(root, 0)
  const text = lines.join('\n') + (cut ? `\n… [cut: the page has more than fits (${maxChars} characters). Use interactive: true, find, or scroll and read again.]` : '')
  return { text: text || '(the page has nothing to show yet)', nodes: lines.length, cut }
}

// ---- Console and network buffers ----

export interface LogEntry {
  at: number
  level: 'error' | 'warning' | 'info' | 'log' | 'debug'
  text: string
  where?: string // url:line
}

export function levelOf(type: unknown): LogEntry['level'] {
  const t = String(type ?? '')
  if (t === 'error' || t === 'assert') return 'error'
  if (t === 'warning' || t === 'warn') return 'warning'
  if (t === 'info') return 'info'
  if (t === 'debug' || t === 'verbose' || t === 'trace') return 'debug'
  return 'log'
}

// A console argument (DevTools RemoteObject) as text.
export function remoteText(arg: unknown): string {
  const a = (arg ?? {}) as { type?: string; value?: unknown; unserializableValue?: string; description?: string; preview?: { properties?: { name: string; value?: string }[] } }
  if (a.unserializableValue) return a.unserializableValue
  if (a.type === 'string') return String(a.value ?? '')
  if (a.value !== undefined) {
    try {
      return JSON.stringify(a.value)
    } catch {
      return String(a.value)
    }
  }
  if (a.preview?.properties?.length) return `${a.description ?? 'Object'} {${a.preview.properties.map((p) => `${p.name}: ${p.value ?? '…'}`).join(', ')}}`
  return a.description ?? a.type ?? ''
}

export class Ring<T> {
  private items: T[] = []
  // A plain field, not a parameter property: tests load Core files with Node's type stripping.
  private readonly max: number
  constructor(max: number) {
    this.max = max
  }
  push(item: T): void {
    this.items.push(item)
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max)
  }
  all(): T[] {
    return [...this.items]
  }
  clear(): void {
    this.items = []
  }
  get size(): number {
    return this.items.length
  }
}

export function formatLogs(entries: readonly LogEntry[], opts: { level?: string; filter?: string; limit?: number; secrets?: readonly string[]; since: number; watching: boolean }): string {
  const level = opts.level && opts.level !== 'all' ? opts.level : null
  const f = opts.filter?.toLowerCase()
  const match = entries.filter((e) => (!level || e.level === level) && (!f || e.text.toLowerCase().includes(f) || e.where?.toLowerCase().includes(f)))
  const limit = opts.limit ?? 100
  const shown = match.slice(-limit)
  const head = `${match.length} console ${match.length === 1 ? 'entry' : 'entries'}${level ? ` (${level})` : ''}${f ? ` matching "${opts.filter}"` : ''} since helpers started watching (${new Date(opts.since).toISOString()})${match.length > shown.length ? `; the last ${shown.length} shown` : ''}.`
  const lines = shown.map((e) => `[${new Date(e.at).toISOString().slice(11, 23)}] ${e.level.toUpperCase()}: ${capText(scrubSecrets(e.text, opts.secrets), CAP.logEntry)}${e.where ? `  (${e.where})` : ''}`)
  return [head, ...lines].join('\n') + (opts.watching ? '' : '\n(Watching is off now: nothing new is collected until a browser tool is used again.)')
}

export interface NetEntry {
  id: string
  method: string
  url: string
  type?: string
  status?: number
  statusText?: string
  mimeType?: string
  started: number // DevTools timestamp (s)
  wallStart: number // ms since 1970
  ms?: number // how long it took
  bytes?: number
  failed?: string
  requestHeaders?: Record<string, unknown>
  responseHeaders?: Record<string, unknown>
  postData?: string
}

export function formatNetworkList(entries: readonly NetEntry[], opts: { filter?: string; failedOnly?: boolean; limit?: number }): string {
  const f = opts.filter?.toLowerCase()
  const match = entries.filter((e) => (!f || e.url.toLowerCase().includes(f) || e.method.toLowerCase() === f) && (!opts.failedOnly || !!e.failed || (e.status ?? 0) >= 400))
  const limit = opts.limit ?? 50
  const shown = match.slice(-limit)
  const head = `${match.length} request${match.length === 1 ? '' : 's'}${f ? ` matching "${opts.filter}"` : ''}${match.length > shown.length ? `; the last ${shown.length} shown` : ''}. Ask for one by id (with body: true for its body).`
  const lines = shown.map((e) => {
    const status = e.failed ? `FAILED (${e.failed})` : e.status !== undefined ? String(e.status) : 'pending'
    const time = e.ms !== undefined ? ` ${Math.round(e.ms)} ms` : ''
    const size = e.bytes !== undefined ? ` ${e.bytes} B` : ''
    return `[${e.id}] ${e.method} ${capText(stripUrlSecrets(e.url), 300)} → ${status}${time}${size}${e.type ? ` ${e.type}` : ''}`
  })
  return [head, ...lines].join('\n')
}

// Query values that look like secrets (?token=, ?password=) blanked in a shown address.
export function stripUrlSecrets(url: string): string {
  try {
    const u = new URL(url)
    let changed = false
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_FIELD.test(k)) {
        u.searchParams.set(k, 'hidden')
        changed = true
      }
    }
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
      changed = true
    }
    return capText(changed ? u.toString() : url, CAP.url)
  } catch {
    return capText(url, CAP.url)
  }
}

export function formatNetworkEntry(e: NetEntry, body: { text: string; base64: boolean } | null | 'none' | 'unavailable', secrets: readonly string[] = []): string {
  const out: string[] = []
  out.push(`${e.method} ${stripUrlSecrets(e.url)}`)
  out.push(`Status: ${e.failed ? `failed (${e.failed})` : (e.status ?? 'pending')}${e.statusText ? ` ${e.statusText}` : ''}${e.mimeType ? `, ${e.mimeType}` : ''}${e.ms !== undefined ? `, ${Math.round(e.ms)} ms` : ''}${e.bytes !== undefined ? `, ${e.bytes} bytes` : ''}`)
  const headers = (title: string, h: Record<string, unknown> | undefined) => {
    if (!h) return
    out.push(`${title}:`)
    for (const [k, v] of Object.entries(redactHeaders(h))) out.push(`  ${k}: ${scrubSecrets(v, secrets)}`)
  }
  headers('Request headers', e.requestHeaders)
  if (e.postData) out.push(`Request body:\n${capText(redactBody(e.postData, secrets), CAP.body)}`)
  headers('Response headers', e.responseHeaders)
  if (body === 'unavailable') out.push('Response body: not available (the page may have moved on, or it was never kept).')
  else if (body && body !== 'none') {
    if (body.base64) out.push(`Response body: binary (${Math.round((body.text.length * 3) / 4)} bytes), not shown.`)
    else out.push(`Response body:\n${capText(redactBody(body.text, secrets), CAP.body)}`)
  }
  return out.join('\n')
}

// ---- Page text and finding ----

export function findLines(text: string, query: string, max = CAP.find): string {
  const q = query.toLowerCase()
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean)
  const hits = lines.filter((l) => l.toLowerCase().includes(q))
  if (!hits.length) return `"${query}" isn't in the page's text.`
  return [`${hits.length} line${hits.length === 1 ? '' : 's'} with "${query}"${hits.length > max ? ` (first ${max})` : ''}:`, ...hits.slice(0, max).map((l) => `- ${capText(l, 300)}`)].join('\n')
}

// ---- Keys ----

export interface KeyEvent {
  key: string
  code: string
  keyCode: number
  text?: string
  modifiers: number // Alt 1, Ctrl 2, Meta 4, Shift 8
}

const NAMED: Record<string, [string, number, string?]> = {
  enter: ['Enter', 13, '\r'],
  tab: ['Tab', 9],
  escape: ['Escape', 27],
  esc: ['Escape', 27],
  backspace: ['Backspace', 8],
  delete: ['Delete', 46],
  space: [' ', 32, ' '],
  arrowup: ['ArrowUp', 38],
  arrowdown: ['ArrowDown', 40],
  arrowleft: ['ArrowLeft', 37],
  arrowright: ['ArrowRight', 39],
  up: ['ArrowUp', 38],
  down: ['ArrowDown', 40],
  left: ['ArrowLeft', 37],
  right: ['ArrowRight', 39],
  home: ['Home', 36],
  end: ['End', 35],
  pageup: ['PageUp', 33],
  pagedown: ['PageDown', 34]
}
const CODES: Record<string, string> = { Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', ' ': 'Space', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' }

// "Enter", "Control+A", "Shift+Tab", "a", "F5" → one key press each (space-separated for several).
export function parseKeys(spec: string): KeyEvent[] | { error: string } {
  const out: KeyEvent[] = []
  for (const chord of spec.trim().split(/\s+/)) {
    const parts = chord.split('+').filter(Boolean)
    if (!parts.length) continue
    let modifiers = 0
    for (const m of parts.slice(0, -1)) {
      const l = m.toLowerCase()
      if (l === 'alt') modifiers |= 1
      else if (l === 'control' || l === 'ctrl') modifiers |= 2
      else if (l === 'meta' || l === 'cmd' || l === 'command') modifiers |= 4
      else if (l === 'shift') modifiers |= 8
      else return { error: `"${m}" isn't a key modifier (use Control, Shift, Alt or Meta).` }
    }
    const k = parts[parts.length - 1]
    const named = NAMED[k.toLowerCase()]
    if (named) {
      out.push({ key: named[0], code: CODES[named[0]] ?? named[0], keyCode: named[1], ...(named[2] && !(modifiers & 7) ? { text: named[2] } : {}), modifiers })
    } else if (/^f([1-9]|1[0-2])$/i.test(k)) {
      const n = Number(k.slice(1))
      out.push({ key: `F${n}`, code: `F${n}`, keyCode: 111 + n, modifiers })
    } else if (k.length === 1) {
      const upper = k.toUpperCase()
      const isLetter = /[a-z]/i.test(k)
      const isDigit = /[0-9]/.test(k)
      const shifted = !!(modifiers & 8) && isLetter
      const ch = shifted ? upper : k
      out.push({
        key: ch,
        code: isLetter ? `Key${upper}` : isDigit ? `Digit${k}` : '',
        keyCode: isLetter ? upper.charCodeAt(0) : isDigit ? k.charCodeAt(0) : 0,
        ...(modifiers & 7 ? {} : { text: ch }),
        modifiers
      })
    } else return { error: `"${k}" isn't a key this understands (try Enter, Tab, Escape, ArrowDown, F5, a letter or a digit).` }
  }
  return out.length ? out : { error: 'No keys given.' }
}

// ---- Running a helper's script ----

// The code as an expression, in its own scope (nothing leaks into the page's globals);
// asStatements: as a function body (when it has statements and a `return`).
export function wrapEval(code: string, asStatements: boolean): string {
  return asStatements ? `(async () => {\n${code}\n})()` : `(async () => (\n${code}\n))()`
}

export function evalResultText(result: { type?: string; subtype?: string; value?: unknown; unserializableValue?: string; description?: string } | undefined, secrets: readonly string[] = []): string {
  if (!result) return 'undefined'
  let text: string
  if (result.unserializableValue) text = result.unserializableValue
  else if (result.type === 'undefined') text = 'undefined'
  else if (result.value !== undefined) {
    try {
      text = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2)
    } catch {
      text = String(result.value)
    }
  } else text = result.description ?? result.type ?? 'undefined'
  return capText(scrubSecrets(text ?? 'undefined', secrets), CAP.evalResult)
}
