// The Mail tab's own IMAP client (RFC 9051 / 3501; no libraries):
//
//   - reading responses: lines, literals {n}, quoted strings, lists, NIL,
//     untagged and tagged answers, continuation requests;
//   - LOGIN and AUTHENTICATE XOAUTH2; LIST; STATUS; SELECT; UID SEARCH;
//     FETCH / UID FETCH (ENVELOPE, FLAGS, INTERNALDATE, RFC822.SIZE,
//     BODYSTRUCTURE, BODY.PEEK[]); UID STORE; UID MOVE (or COPY + delete +
//     EXPUNGE when the server can't move); APPEND;
//   - one command at a time, a time limit on each, and a clear error when the
//     connection drops (the caller opens a new one: mailCore.ts).
//
// No Electron here, so tests run it in Node (tests/mailImap.test.mjs) against
// the stand-in server (scripts/fakeMail.mjs).

import type net from 'node:net'
import { decodeWords } from './mailMimeCore'
import { MailNetError, openSocket, upgradeSocket, type OpenOptions } from './mailNetCore'
import type { MailAddress, MailFolder, MailSpecial } from '../shared/mail'

// ---- Values ----

// An atom or quoted string (text), a literal (bytes), NIL (null), or a list.
export type ImapValue = string | Buffer | null | ImapValue[]

export interface ImapResponse {
  tag: string // '*' untagged, '+' continuation, or the command's tag
  kind: string // OK, NO, BAD, BYE, PREAUTH, CAPABILITY, LIST, STATUS, SEARCH, FETCH, EXISTS, ...
  num?: number // the number before EXISTS / EXPUNGE / FETCH
  code?: string // [UIDVALIDITY 3] → "UIDVALIDITY 3"
  text: string // what follows a status, in words
  values: ImapValue[] // the rest, parsed
}

export const asText = (v: ImapValue | undefined): string => (v == null ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : Array.isArray(v) ? '' : v)

// ---- Reading the byte stream into responses ----

// Collects bytes and hands back complete responses: a line, plus any literal
// it announces ({n} at its end) and the line that continues after it.
export class ResponseReader {
  private buf: Buffer = Buffer.alloc(0)
  private parts: (string | Buffer)[] = []

  push(chunk: Buffer): (string | Buffer)[][] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const done: (string | Buffer)[][] = []
    for (;;) {
      const nl = this.buf.indexOf('\r\n')
      if (nl < 0) break
      const line = this.buf.subarray(0, nl).toString('utf8')
      const lit = /\{(\d+)\+?\}$/.exec(line)
      if (lit) {
        const n = Number(lit[1])
        if (this.buf.length < nl + 2 + n) break // wait for the whole literal
        this.parts.push(line)
        this.parts.push(Buffer.from(this.buf.subarray(nl + 2, nl + 2 + n)))
        this.buf = this.buf.subarray(nl + 2 + n)
        continue
      }
      this.parts.push(line)
      this.buf = this.buf.subarray(nl + 2)
      done.push(this.parts)
      this.parts = []
    }
    return done
  }
}

// Walks the text and literals of one response.
class Cursor {
  private parts: (string | Buffer)[]
  private pi = 0
  private pos = 0
  constructor(parts: (string | Buffer)[]) {
    this.parts = parts
  }
  private get s(): string {
    const p = this.parts[this.pi]
    return typeof p === 'string' ? p : ''
  }
  done(): boolean {
    this.skipSpaces()
    return this.pi >= this.parts.length || (this.pi === this.parts.length - 1 && this.pos >= this.s.length)
  }
  skipSpaces(): void {
    for (;;) {
      while (this.pos < this.s.length && this.s[this.pos] === ' ') this.pos++
      // The end of a text part that announced a literal: the literal is next.
      if (this.pos >= this.s.length && this.pi < this.parts.length - 1 && typeof this.parts[this.pi] === 'string') {
        const nextPart = this.parts[this.pi + 1]
        if (Buffer.isBuffer(nextPart)) return
        this.pi++
        this.pos = 0
        continue
      }
      return
    }
  }
  rest(): string {
    return this.s.slice(this.pos)
  }
  word(): string {
    this.skipSpaces()
    const m = /^[^ ]*/.exec(this.s.slice(this.pos))![0]
    this.pos += m.length
    return m
  }
  value(depth = 0): ImapValue {
    this.skipSpaces()
    const s = this.s
    const c = s[this.pos]
    if (c === '(') {
      this.pos++
      const list: ImapValue[] = []
      for (;;) {
        this.skipSpaces()
        if (this.s[this.pos] === ')') {
          this.pos++
          return list
        }
        if (this.pi >= this.parts.length || (this.pos >= this.s.length && this.pi >= this.parts.length - 1)) return list // unclosed
        if (depth > 60) throw new Error('IMAP: lists nested too deeply')
        list.push(this.value(depth + 1))
      }
    }
    if (c === '"') {
      let out = ''
      let i = this.pos + 1
      for (; i < s.length; i++) {
        if (s[i] === '\\') out += s[++i] ?? ''
        else if (s[i] === '"') break
        else out += s[i]
      }
      this.pos = i + 1
      return out
    }
    if (c === '{') {
      const m = /^\{(\d+)\+?\}$/.exec(s.slice(this.pos))
      const lit = this.parts[this.pi + 1]
      if (m && Buffer.isBuffer(lit)) {
        this.pi += 2
        this.pos = 0
        return lit
      }
    }
    // An atom: up to a space or bracket, with [sections] (which can hold spaces and parens) kept whole.
    let i = this.pos
    let bracket = 0
    for (; i < s.length; i++) {
      const ch = s[i]
      if (ch === '[') bracket++
      else if (ch === ']') bracket = Math.max(0, bracket - 1)
      else if (!bracket && (ch === ' ' || ch === '(' || ch === ')')) break
    }
    if (i === this.pos && (s[i] === '(' || s[i] === ')')) i++
    const atom = s.slice(this.pos, i)
    this.pos = i
    if (atom.toUpperCase() === 'NIL') return null
    return atom
  }
}

export function parseResponse(parts: (string | Buffer)[]): ImapResponse {
  const first = typeof parts[0] === 'string' ? parts[0] : ''
  if (first.startsWith('+')) return { tag: '+', kind: 'CONTINUE', text: first.slice(1).trim(), values: [] }
  const status = /^(\S+) (OK|NO|BAD|BYE|PREAUTH)(?: \[([^\]]*)\])?\s?(.*)$/i.exec(first)
  if (status && parts.length === 1) return { tag: status[1], kind: status[2].toUpperCase(), ...(status[3] !== undefined ? { code: status[3] } : {}), text: status[4], values: [] }
  const c = new Cursor(parts)
  const tag = c.word()
  let kind = c.word()
  let num: number | undefined
  if (/^\d+$/.test(kind)) {
    num = Number(kind)
    kind = c.word()
  }
  kind = kind.toUpperCase()
  const values: ImapValue[] = []
  let guard = 0
  while (!c.done() && guard++ < 100_000) values.push(c.value())
  return { tag, kind, ...(num !== undefined ? { num } : {}), text: '', values }
}

// ---- Pieces of answers ----

// FETCH's list "(UID 5 FLAGS (\Seen) ...)" as a map with upper-case keys.
export function fetchMap(r: ImapResponse): Map<string, ImapValue> {
  const list = Array.isArray(r.values[0]) ? (r.values[0] as ImapValue[]) : []
  const m = new Map<string, ImapValue>()
  for (let i = 0; i + 1 < list.length; i += 2) m.set(asText(list[i]).toUpperCase(), list[i + 1])
  return m
}

function addresses(v: ImapValue): MailAddress[] {
  if (!Array.isArray(v)) return []
  const out: MailAddress[] = []
  for (const a of v) {
    if (!Array.isArray(a)) continue
    const [name, , mailbox, host] = a
    if (host == null) continue // the start or end of a group
    const address = `${asText(mailbox)}@${asText(host)}`
    const n = decodeWords(asText(name)).trim()
    out.push(n && n !== address ? { name: n, address } : { address })
  }
  return out
}

export interface Envelope {
  date: number
  subject: string
  from: MailAddress[]
  replyTo: MailAddress[]
  to: MailAddress[]
  cc: MailAddress[]
  inReplyTo: string
  messageId: string
}

export function parseEnvelope(v: ImapValue | undefined): Envelope {
  const e = Array.isArray(v) ? v : []
  const t = Date.parse(asText(e[0]).replace(/\s*\([^)]*\)\s*$/, ''))
  return {
    date: Number.isFinite(t) ? t : 0,
    subject: decodeWords(asText(e[1])),
    from: addresses(e[2] ?? null),
    replyTo: addresses(e[4] ?? null),
    to: addresses(e[5] ?? null),
    cc: addresses(e[6] ?? null),
    inReplyTo: asText(e[8]),
    messageId: asText(e[9])
  }
}

export interface BodyPart {
  type: string // "text/plain"
  params: Record<string, string>
  disposition?: string
  dispositionParams: Record<string, string>
  size: number
  children: BodyPart[]
}

const paramMap = (v: ImapValue | undefined): Record<string, string> => {
  const out: Record<string, string> = {}
  if (!Array.isArray(v)) return out
  for (let i = 0; i + 1 < v.length; i += 2) out[asText(v[i]).toLowerCase()] = decodeWords(asText(v[i + 1]))
  return out
}

export function parseBodyStructure(v: ImapValue | undefined, depth = 0): BodyPart {
  const empty: BodyPart = { type: 'application/octet-stream', params: {}, dispositionParams: {}, size: 0, children: [] }
  if (!Array.isArray(v) || depth > 30) return empty
  if (Array.isArray(v[0])) {
    // Multipart: the parts, then the subtype, then extension data.
    const children: BodyPart[] = []
    let i = 0
    while (i < v.length && Array.isArray(v[i])) children.push(parseBodyStructure(v[i++], depth + 1))
    const subtype = asText(v[i]).toLowerCase()
    const params = paramMap(v[i + 1])
    const disp = v[i + 2]
    return {
      type: `multipart/${subtype}`,
      params,
      ...(Array.isArray(disp) ? { disposition: asText(disp[0]).toLowerCase() } : {}),
      dispositionParams: Array.isArray(disp) ? paramMap(disp[1]) : {},
      size: children.reduce((n, c) => n + c.size, 0),
      children
    }
  }
  const type = `${asText(v[0]).toLowerCase()}/${asText(v[1]).toLowerCase()}`
  const params = paramMap(v[2])
  const size = Number(asText(v[6])) || 0
  // Extension data starts after the basic fields (text/* has a line count;
  // message/rfc822 has an envelope, a body and a line count). Look for the
  // disposition: a list whose first item is a disposition word.
  const start = type.startsWith('text/') ? 8 : type === 'message/rfc822' ? 10 : 7
  let disposition: string | undefined
  let dispositionParams: Record<string, string> = {}
  for (let i = start; i < v.length; i++) {
    const x = v[i]
    if (Array.isArray(x) && typeof x[0] === 'string' && /^(attachment|inline|[a-z-]+)$/i.test(x[0]) && (x[1] === null || Array.isArray(x[1]))) {
      disposition = x[0].toLowerCase()
      dispositionParams = paramMap(x[1])
      break
    }
  }
  return { type, params, ...(disposition ? { disposition } : {}), dispositionParams, size, children: [] }
}

// Does it carry files you'd call attachments?
export function hasAttachments(b: BodyPart): boolean {
  if (b.children.length) return b.children.some(hasAttachments)
  if (b.type === 'message/rfc822') return true
  if (b.disposition === 'attachment') return true
  const named = !!(b.dispositionParams.filename || b.params.name)
  return named && b.disposition !== 'inline' && !b.type.startsWith('text/')
}

// ---- Mailbox names (modified UTF-7, RFC 3501 5.1.3) ----

export function decodeMailboxName(name: string): string {
  return name.replace(/&([^-]*)-/g, (_m, b64: string) => {
    if (!b64) return '&'
    const bytes = Buffer.from(b64.replace(/,/g, '/'), 'base64')
    let out = ''
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
    return out
  })
}

export function encodeMailboxName(name: string): string {
  let out = ''
  let run = ''
  const flush = () => {
    if (!run) return
    const bytes: number[] = []
    for (let i = 0; i < run.length; i++) {
      const c = run.charCodeAt(i)
      bytes.push(c >> 8, c & 0xff)
    }
    out += `&${Buffer.from(bytes).toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`
    run = ''
  }
  for (const ch of name) {
    const c = ch.charCodeAt(0)
    if (c >= 0x20 && c <= 0x7e) {
      flush()
      out += ch === '&' ? '&-' : ch
    } else run += ch
  }
  flush()
  return out
}

// ---- Commands' text ----

// A string as an IMAP quoted string, or as a literal when it can't be one.
export function quoteArg(s: string): string | Buffer {
  if (/^[\x20-\x7e]*$/.test(s) && s.length < 1000) return `"${s.replace(/(["\\])/g, '\\$1')}"`
  return Buffer.from(s, 'utf8')
}

// 1,2,3,7,9,10 → "1:3,7,9:10"
export function uidSet(uids: number[]): string {
  const sorted = [...new Set(uids.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  const out: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++
    out.push(i === j ? String(sorted[i]) : `${sorted[i]}:${sorted[j]}`)
    i = j + 1
  }
  return out.join(',')
}

// Which folder is which (special-use flags first, then common names).
export function specialOf(path: string, flags: string[]): MailSpecial | undefined {
  const f = flags.map((x) => x.toLowerCase())
  if (path.toUpperCase() === 'INBOX') return 'inbox'
  for (const [flag, kind] of [['\\sent', 'sent'], ['\\drafts', 'drafts'], ['\\trash', 'trash'], ['\\junk', 'junk'], ['\\archive', 'archive'], ['\\all', 'all'], ['\\flagged', 'flagged']] as const) {
    if (f.includes(flag)) return kind
  }
  const last = decodeMailboxName(path).split(/[/.]/).pop()!.toLowerCase()
  if (['sent', 'sent items', 'sent messages', 'sent mail'].includes(last)) return 'sent'
  if (['drafts', 'draft'].includes(last)) return 'drafts'
  if (['trash', 'deleted items', 'deleted messages', 'bin'].includes(last)) return 'trash'
  if (['junk', 'spam', 'junk email', 'bulk mail'].includes(last)) return 'junk'
  if (['archive', 'archives'].includes(last)) return 'archive'
  return undefined
}

const SPECIAL_ORDER: (MailSpecial | undefined)[] = ['inbox', 'flagged', 'drafts', 'sent', 'archive', 'all', 'junk', 'trash']

export function folderFromList(r: ImapResponse): MailFolder & { delimiter: string; flags: string[] } {
  const flags = Array.isArray(r.values[0]) ? (r.values[0] as ImapValue[]).map(asText) : []
  const delimiter = asText(r.values[1])
  const path = asText(r.values[2])
  const decoded = decodeMailboxName(path)
  const pieces = delimiter ? decoded.split(delimiter) : [decoded]
  const special = specialOf(path, flags)
  return {
    path,
    name: special === 'inbox' ? 'Inbox' : pieces[pieces.length - 1] || decoded,
    depth: Math.max(0, pieces.length - 1),
    ...(special ? { special } : {}),
    selectable: !flags.some((f) => /^\\(noselect|nonexistent)$/i.test(f)),
    delimiter,
    flags
  }
}

// Inbox and the usual folders first, then the rest by name (children under their parent).
export function sortFolders<T extends MailFolder>(list: T[]): T[] {
  const rank = (f: T) => {
    const i = SPECIAL_ORDER.indexOf(f.special)
    return i < 0 ? 100 : i
  }
  return [...list].sort((a, b) => {
    const top = (f: T) => (f.depth === 0 ? f : list.find((p) => p.depth === 0 && f.path.startsWith(p.path)) ?? f)
    const ta = top(a)
    const tb = top(b)
    if (ta !== tb) return rank(ta) - rank(tb) || ta.path.localeCompare(tb.path)
    return a.path.localeCompare(b.path)
  })
}

// ---- The connection ----

export class ImapError extends Error {
  kind: 'no' | 'bad' | 'bye' | 'auth' | 'protocol'
  constructor(kind: ImapError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

export interface ImapOpenOptions extends OpenOptions {
  commandTimeoutMs?: number
}

export interface Selected {
  path: string
  exists: number
  uidValidity: number
  uidNext: number
}

export interface FetchedItem {
  seq: number
  uid: number
  flags: string[]
  internalDate: number
  size: number
  envelope?: Envelope
  body?: BodyPart
  raw?: Buffer
  header?: Buffer // BODY.PEEK[HEADER]: the header block only (Focus / Other sorting)
}

export class ImapClient {
  capabilities = new Set<string>()
  selected: Selected | null = null
  closed = false
  lastUsed = Date.now()
  private sock: net.Socket
  private reader = new ResponseReader()
  private tagN = 0
  private current: { tag: string; untagged: ImapResponse[]; resolve: (r: { status: ImapResponse; untagged: ImapResponse[] }) => void; reject: (e: Error) => void; onContinue?: (r: ImapResponse) => void } | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private greeting: { resolve: (r: ImapResponse) => void; reject: (e: Error) => void } | null = null
  private commandTimeoutMs: number
  private host: string
  private onData = (chunk: Buffer) => this.received(chunk)

  private constructor(sock: net.Socket, host: string, commandTimeoutMs: number) {
    this.sock = sock
    this.host = host
    this.commandTimeoutMs = commandTimeoutMs
    this.attach()
  }

  private attach(): void {
    this.sock.on('data', this.onData)
    this.sock.on('close', () => this.fail(new MailNetError('closed', 'The mail server closed the connection.')))
    this.sock.on('error', (e) => this.fail(new MailNetError('closed', `The mail connection failed (${e.message}).`)))
  }

  static async open(o: ImapOpenOptions): Promise<ImapClient> {
    const sock = await openSocket(o)
    const c = new ImapClient(sock, o.server.host, o.commandTimeoutMs ?? 90_000)
    let helloTimer: NodeJS.Timeout | undefined
    const hello = await new Promise<ImapResponse>((resolve, reject) => {
      c.greeting = { resolve, reject }
      helloTimer = setTimeout(() => {
        c.close()
        reject(new MailNetError('timeout', 'The mail server didn’t say hello.'))
      }, o.timeoutMs ?? 20_000)
    }).finally(() => clearTimeout(helloTimer))
    if (hello.kind === 'BYE') throw new ImapError('bye', `The mail server turned the connection away: ${hello.text}`)
    if (hello.code?.toUpperCase().startsWith('CAPABILITY')) c.setCaps(hello.code)
    if (o.server.security === 'starttls') {
      if (!c.capabilities.size) await c.capability()
      if (!c.capabilities.has('STARTTLS')) {
        c.close()
        throw new ImapError('protocol', 'This server doesn’t offer an encrypted connection on that port.')
      }
      await c.run('STARTTLS')
      c.sock.off('data', c.onData)
      c.sock.removeAllListeners('close')
      c.sock.removeAllListeners('error')
      c.sock = await upgradeSocket(c.sock, o.server.host)
      c.reader = new ResponseReader()
      c.attach()
      c.capabilities.clear()
    }
    if (!c.capabilities.size) await c.capability()
    return c
  }

  private setCaps(text: string): void {
    this.capabilities = new Set(text.split(/\s+/).slice(1).map((x) => x.toUpperCase()))
  }

  private received(chunk: Buffer): void {
    let responses: (string | Buffer)[][]
    try {
      responses = this.reader.push(chunk)
    } catch (e) {
      this.fail(e as Error)
      return
    }
    for (const parts of responses) {
      let r: ImapResponse
      try {
        r = parseResponse(parts)
      } catch (e) {
        this.fail(new ImapError('protocol', `The mail server's answer couldn't be read (${(e as Error).message}).`))
        return
      }
      if (this.greeting) {
        const g = this.greeting
        this.greeting = null
        g.resolve(r)
        continue
      }
      if (r.tag === '+') {
        this.current?.onContinue?.(r)
        continue
      }
      if (r.tag === '*') {
        if (r.kind === 'CAPABILITY') this.capabilities = new Set(r.values.map((v) => asText(v).toUpperCase()))
        if (r.kind === 'EXISTS' && this.selected && r.num !== undefined) this.selected.exists = r.num
        if (r.kind === 'BYE' && !this.current) this.fail(new ImapError('bye', 'The mail server ended the connection.'))
        this.current?.untagged.push(r)
        continue
      }
      if (this.current && r.tag === this.current.tag) {
        const cur = this.current
        this.current = null
        if (r.code?.toUpperCase().startsWith('CAPABILITY')) this.setCaps(r.code)
        cur.resolve({ status: r, untagged: cur.untagged })
      }
    }
  }

  private fail(e: Error): void {
    if (this.closed) return
    this.closed = true
    this.selected = null
    const cur = this.current
    this.current = null
    cur?.reject(e)
    this.greeting?.reject(e)
    this.greeting = null
    try {
      this.sock.destroy()
    } catch {
      // gone already
    }
  }

  close(): void {
    this.fail(new MailNetError('closed', 'Closed.'))
  }

  async logout(): Promise<void> {
    if (this.closed) return
    try {
      await Promise.race([this.run('LOGOUT'), new Promise((r) => setTimeout(r, 3000))])
    } catch {
      // closing anyway
    }
    this.close()
  }

  // Runs one command (parts: text, and Buffers sent as literals). Commands wait their turn.
  run(...parts: (string | Buffer)[]): Promise<{ status: ImapResponse; untagged: ImapResponse[] }> {
    const next = this.queue.then(() => this.exec(parts))
    this.queue = next.catch(() => undefined)
    return next
  }

  private exec(parts: (string | Buffer)[]): Promise<{ status: ImapResponse; untagged: ImapResponse[] }> {
    if (this.closed) return Promise.reject(new MailNetError('closed', 'The mail connection is closed.'))
    this.lastUsed = Date.now()
    const tag = `V${++this.tagN}`
    // Split into chunks at each literal: text{n}\r\n, wait for "+", bytes, ...
    const chunks: { text: string; literal?: Buffer }[] = []
    let text = `${tag} `
    for (const p of parts) {
      if (Buffer.isBuffer(p)) {
        chunks.push({ text: `${text}{${p.length}}\r\n`, literal: p })
        text = ''
      } else text += p
    }
    chunks.push({ text: `${text}\r\n` })
    const literalPlus = this.capabilities.has('LITERAL+')
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const settle = <T>(fn: (v: T) => void) => (v: T) => {
        clearTimeout(timer)
        fn(v)
      }
      const done = settle(resolve)
      const failed = settle(reject)
      timer = setTimeout(() => {
        this.fail(new MailNetError('timeout', `The mail server ${this.host} took too long to answer.`))
      }, this.commandTimeoutMs)
      let i = 0
      const sendNext = () => {
        const ch = chunks[i++]
        if (!ch) return
        if (ch.literal && literalPlus) {
          this.sock.write(ch.text.replace(/\{(\d+)\}\r\n$/, '{$1+}\r\n'))
          this.sock.write(ch.literal)
          sendNext()
          return
        }
        this.sock.write(ch.text)
        if (ch.literal) pendingLiteral = ch.literal
      }
      let pendingLiteral: Buffer | null = null
      this.current = {
        tag,
        untagged: [],
        resolve: (r) => {
          const k = r.status.kind
          if (k === 'OK') done(r)
          else failed(new ImapError(k === 'NO' ? 'no' : 'bad', r.status.text || `The server said ${k}.`))
        },
        reject: failed,
        onContinue: (r) => {
          if (pendingLiteral) {
            const lit = pendingLiteral
            pendingLiteral = null
            this.sock.write(lit)
            sendNext()
          } else if (authContinue) authContinue(r)
        }
      }
      let authContinue: ((r: ImapResponse) => void) | null = null
      // AUTHENTICATE: an error comes back as a continuation; answer it with an empty line.
      if (/^AUTHENTICATE /i.test(String(parts[0]))) authContinue = () => this.sock.write('\r\n')
      sendNext()
    })
  }

  async capability(): Promise<void> {
    await this.run('CAPABILITY')
  }

  async login(user: string, password: string): Promise<void> {
    if (this.capabilities.has('LOGINDISABLED')) throw new ImapError('auth', 'This server doesn’t allow password sign-in on this connection.')
    try {
      await this.run('LOGIN ', quoteArg(user), ' ', quoteArg(password))
    } catch (e) {
      if (e instanceof ImapError) throw new ImapError('auth', e.message)
      throw e
    }
    if (!this.capabilities.has('IMAP4REV1') && !this.capabilities.has('IMAP4REV2')) await this.capability().catch(() => undefined)
  }

  async xoauth2(user: string, accessToken: string): Promise<void> {
    const sasl = Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64')
    try {
      await this.run(`AUTHENTICATE XOAUTH2 ${sasl}`)
    } catch (e) {
      if (e instanceof ImapError) throw new ImapError('auth', e.message)
      throw e
    }
    await this.capability().catch(() => undefined)
  }

  async list(): Promise<(MailFolder & { delimiter: string; flags: string[] })[]> {
    const { untagged } = await this.run('LIST "" "*"')
    return untagged.filter((r) => r.kind === 'LIST').map(folderFromList)
  }

  async status(path: string, items = ['MESSAGES', 'UNSEEN', 'UIDNEXT', 'UIDVALIDITY']): Promise<Record<string, number>> {
    const { untagged } = await this.run('STATUS ', quoteArg(path), ` (${items.join(' ')})`)
    const r = untagged.find((u) => u.kind === 'STATUS')
    const out: Record<string, number> = {}
    const list = r && Array.isArray(r.values[1]) ? (r.values[1] as ImapValue[]) : []
    for (let i = 0; i + 1 < list.length; i += 2) out[asText(list[i]).toUpperCase()] = Number(asText(list[i + 1]))
    return out
  }

  async select(path: string, force = false): Promise<Selected> {
    if (!force && this.selected?.path === path) return this.selected
    this.selected = null
    const { untagged } = await this.run('SELECT ', quoteArg(path))
    const sel: Selected = { path, exists: 0, uidValidity: 0, uidNext: 0 }
    for (const u of untagged) {
      if (u.kind === 'EXISTS' && u.num !== undefined) sel.exists = u.num
      const code = u.code?.toUpperCase() ?? ''
      if (code.startsWith('UIDVALIDITY ')) sel.uidValidity = Number(code.split(' ')[1])
      if (code.startsWith('UIDNEXT ')) sel.uidNext = Number(code.split(' ')[1])
    }
    this.selected = sel
    return sel
  }

  // UID SEARCH with criteria parts (text and literals). Non-ASCII words go as UTF-8.
  async uidSearch(...criteria: (string | Buffer)[]): Promise<number[]> {
    const utf8 = criteria.some((c) => Buffer.isBuffer(c))
    const { untagged } = await this.run(utf8 ? 'UID SEARCH CHARSET UTF-8 ' : 'UID SEARCH ', ...criteria)
    const out: number[] = []
    for (const u of untagged) if (u.kind === 'SEARCH') for (const v of u.values) if (/^\d+$/.test(asText(v))) out.push(Number(asText(v)))
    return out
  }

  private toItems(untagged: ImapResponse[]): FetchedItem[] {
    const out: FetchedItem[] = []
    for (const u of untagged) {
      if (u.kind !== 'FETCH' || u.num === undefined) continue
      const m = fetchMap(u)
      const flagsV = m.get('FLAGS')
      const raw = m.get('BODY[]')
      const head = m.get('BODY[HEADER]')
      const t = Date.parse(asText(m.get('INTERNALDATE')))
      out.push({
        seq: u.num,
        uid: Number(asText(m.get('UID'))) || 0,
        flags: Array.isArray(flagsV) ? flagsV.map(asText) : [],
        internalDate: Number.isFinite(t) ? t : 0,
        size: Number(asText(m.get('RFC822.SIZE'))) || 0,
        ...(m.has('ENVELOPE') ? { envelope: parseEnvelope(m.get('ENVELOPE')) } : {}),
        ...(m.has('BODYSTRUCTURE') ? { body: parseBodyStructure(m.get('BODYSTRUCTURE')) } : {}),
        ...(raw !== undefined ? { raw: Buffer.isBuffer(raw) ? raw : Buffer.from(asText(raw), 'utf8') } : {}),
        ...(head !== undefined ? { header: Buffer.isBuffer(head) ? head : Buffer.from(asText(head), 'utf8') } : {})
      })
    }
    return out
  }

  static LIST_ITEMS = '(UID FLAGS INTERNALDATE RFC822.SIZE ENVELOPE BODYSTRUCTURE)'

  async fetchSeq(range: string, items = ImapClient.LIST_ITEMS): Promise<FetchedItem[]> {
    const { untagged } = await this.run(`FETCH ${range} ${items}`)
    return this.toItems(untagged)
  }

  async uidFetch(uids: number[], items = ImapClient.LIST_ITEMS): Promise<FetchedItem[]> {
    if (!uids.length) return []
    const { untagged } = await this.run(`UID FETCH ${uidSet(uids)} ${items}`)
    return this.toItems(untagged).filter((i) => uids.includes(i.uid))
  }

  // Envelope and the header block, without marking anything read (Focus / Other sorting).
  static HEADER_ITEMS = '(UID FLAGS ENVELOPE BODY.PEEK[HEADER])'
  async uidFetchHeaders(uids: number[]): Promise<FetchedItem[]> {
    return this.uidFetch(uids, ImapClient.HEADER_ITEMS)
  }

  async fetchRaw(uid: number): Promise<FetchedItem | undefined> {
    return (await this.uidFetch([uid], '(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])'))[0]
  }

  async uidStore(uids: number[], change: '+FLAGS.SILENT' | '-FLAGS.SILENT', flags: string[]): Promise<void> {
    if (!uids.length) return
    await this.run(`UID STORE ${uidSet(uids)} ${change} (${flags.join(' ')})`)
  }

  async uidMove(uids: number[], dest: string): Promise<void> {
    if (!uids.length) return
    const set = uidSet(uids)
    if (this.capabilities.has('MOVE')) {
      await this.run(`UID MOVE ${set} `, quoteArg(dest))
      return
    }
    await this.run(`UID COPY ${set} `, quoteArg(dest))
    await this.run(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`)
    if (this.capabilities.has('UIDPLUS')) await this.run(`UID EXPUNGE ${set}`)
    else await this.run('EXPUNGE')
  }

  async append(path: string, raw: Buffer, flags: string[] = ['\\Seen']): Promise<void> {
    await this.run('APPEND ', quoteArg(path), ` (${flags.join(' ')}) `, raw)
  }

  // Removes these messages from the selected folder for good (\Deleted, then expunged).
  // Without UIDPLUS the plain EXPUNGE also clears anything else already marked \Deleted there.
  async uidDeleteForever(uids: number[]): Promise<void> {
    if (!uids.length) return
    const set = uidSet(uids)
    await this.run(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`)
    if (this.capabilities.has('UIDPLUS')) await this.run(`UID EXPUNGE ${set}`)
    else await this.run('EXPUNGE')
  }

  // Empties the selected folder for good.
  async deleteAllForever(): Promise<void> {
    if (!this.selected?.exists) return
    await this.run('STORE 1:* +FLAGS.SILENT (\\Deleted)')
    await this.run('EXPUNGE')
    this.selected = null
  }

  // ---- Folders (paths as the server names them: modified UTF-7, its own separator) ----

  async createFolder(path: string): Promise<void> {
    await this.run('CREATE ', quoteArg(path))
    await this.run('SUBSCRIBE ', quoteArg(path)).catch(() => undefined)
  }

  // The folders inside go with it (RFC 3501 6.3.5).
  async renameFolder(from: string, to: string): Promise<void> {
    this.selected = null
    await this.run('RENAME ', quoteArg(from), ' ', quoteArg(to))
    await this.run('UNSUBSCRIBE ', quoteArg(from)).catch(() => undefined)
    await this.run('SUBSCRIBE ', quoteArg(to)).catch(() => undefined)
  }

  async deleteFolder(path: string): Promise<void> {
    this.selected = null
    await this.run('UNSUBSCRIBE ', quoteArg(path)).catch(() => undefined)
    await this.run('DELETE ', quoteArg(path))
  }

  async noop(): Promise<void> {
    await this.run('NOOP')
  }
}
