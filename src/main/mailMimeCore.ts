// The Mail tab's own MIME reading and writing (no libraries, from the RFCs):
//
//   reading (RFC 2045-2047, 2231, 5322): headers, multipart/*, quoted-printable,
//   base64, encoded words (=?utf-8?B?...?=), charsets through TextDecoder, the
//   text and HTML bodies, attachments by name and size, and pictures inside the
//   message (cid:) for the reading pane;
//
//   writing: a plain-text message with a simple HTML copy, replies with
//   In-Reply-To and References, and files attached from this computer.
//
// No Electron here, so tests run it in Node (tests/mailMime.test.mjs).

import { randomBytes } from 'node:crypto'
import type { MailAddress } from '../shared/mail'

// ---- Bytes and charsets ----

const LATIN1 = 'latin1' as const

// Text in a charset; unknown charsets fall back to UTF-8, then Latin-1.
export function decodeCharset(buf: Buffer, charset?: string): string {
  let cs = String(charset ?? '').trim().toLowerCase().replace(/^"|"$/g, '')
  if (!cs || cs === 'us-ascii' || cs === 'ascii' || cs === 'ansi_x3.4-1968') cs = 'utf-8'
  if (cs === 'utf8') cs = 'utf-8'
  if (cs === 'latin1' || cs === 'iso-8859-1') cs = 'windows-1252' // what senders really mean
  if (cs === 'gb2312') cs = 'gbk'
  try {
    return new TextDecoder(cs).decode(buf)
  } catch {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf)
    } catch {
      return buf.toString(LATIN1)
    }
  }
}

// Raw header bytes (kept as a latin1 string): UTF-8 when it is (RFC 6532), else Latin-1.
function headerText(raw: string): string {
  if (!/[\x80-\xff]/.test(raw)) return raw
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, LATIN1))
  } catch {
    return raw
  }
}

export function decodeQuotedPrintable(input: string | Buffer, header = false): Buffer {
  const s = typeof input === 'string' ? input : input.toString(LATIN1)
  const out: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '=') {
      const next = s.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(next)) {
        out.push(parseInt(next, 16))
        i += 2
        continue
      }
      // A soft line break: "=" at the end of a line.
      const m = s.slice(i + 1).match(/^[ \t]*\r?\n/)
      if (m) {
        i += m[0].length
        continue
      }
      out.push(0x3d)
    } else if (header && c === '_') out.push(0x20)
    else out.push(s.charCodeAt(i) & 0xff)
  }
  return Buffer.from(out)
}

export const decodeBase64 = (input: string | Buffer): Buffer => Buffer.from((typeof input === 'string' ? input : input.toString(LATIN1)).replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')

export function decodeTransfer(body: string, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase()
  if (enc === 'base64') return decodeBase64(body)
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body)
  return Buffer.from(body, LATIN1)
}

// ---- Encoded words (RFC 2047) ----

export function decodeWords(input: string): string {
  const s = String(input ?? '')
  if (!s.includes('=?')) return s
  // Whitespace between two encoded words is dropped.
  const joined = s.replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/g, '$1')
  // Adjacent words in the same charset are joined before decoding (a character can be split across them).
  const parts: { charset: string; bytes: Buffer }[] = []
  let out = ''
  let last = 0
  const flush = () => {
    if (!parts.length) return
    let i = 0
    while (i < parts.length) {
      let j = i
      const chunks: Buffer[] = []
      while (j < parts.length && parts[j].charset === parts[i].charset) chunks.push(parts[j++].bytes)
      out += decodeCharset(Buffer.concat(chunks), parts[i].charset)
      i = j
    }
    parts.length = 0
  }
  const re = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g
  let m: RegExpExecArray | null
  while ((m = re.exec(joined))) {
    if (m.index > last) {
      flush()
      out += joined.slice(last, m.index)
    }
    const charset = m[1].split('*')[0] // RFC 2231 language suffix
    const bytes = m[2].toLowerCase() === 'b' ? decodeBase64(m[3]) : decodeQuotedPrintable(m[3], true)
    parts.push({ charset: charset.toLowerCase(), bytes })
    last = m.index + m[0].length
  }
  flush()
  out += joined.slice(last)
  return out
}

// ---- Headers ----

export interface Header {
  name: string // lower case
  value: string // unfolded, raw (encoded words still encoded)
}

export function parseHeaderBlock(block: string): Header[] {
  const out: Header[] = []
  const unfolded = block.replace(/\r?\n[ \t]/g, ' ')
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    out.push({ name: line.slice(0, i).trim().toLowerCase(), value: headerText(line.slice(i + 1).trim()) })
  }
  return out
}

const first = (headers: Header[], name: string): string | undefined => headers.find((h) => h.name === name)?.value

export interface HeaderValue {
  value: string
  params: Record<string, string>
}

// "text/plain; charset=utf-8; name*=utf-8''r%C3%A9sum%C3%A9.pdf" → value and params (RFC 2231 too).
export function parseParams(text: string | undefined): HeaderValue {
  const s = String(text ?? '')
  const pieces: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && quoted) {
      cur += s[++i] ?? ''
      continue
    }
    if (c === '"') {
      quoted = !quoted
      cur += c
      continue
    }
    if (c === ';' && !quoted) {
      pieces.push(cur)
      cur = ''
    } else cur += c
  }
  pieces.push(cur)
  const value = (pieces.shift() ?? '').trim().toLowerCase()
  const plain: Record<string, string> = {}
  const extended: Record<string, { charset?: string; parts: Map<number, { text: string; encoded: boolean }> }> = {}
  for (const p of pieces) {
    const i = p.indexOf('=')
    if (i < 0) continue
    const key = p.slice(0, i).trim().toLowerCase()
    let v = p.slice(i + 1).trim()
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1)
    const m = key.match(/^([^*]+)(?:\*(\d+))?(\*)?$/)
    if (!m) continue
    const [, base, num, star] = m
    if (num === undefined && !star) {
      plain[base] = v
      continue
    }
    const entry = (extended[base] ??= { parts: new Map() })
    const n = num === undefined ? 0 : Number(num)
    let text = v
    if (star && n === 0) {
      const q = v.match(/^([^']*)'[^']*'(.*)$/)
      if (q) {
        entry.charset = q[1] || 'utf-8'
        text = q[2]
      }
    }
    entry.parts.set(n, { text, encoded: !!star })
  }
  const params: Record<string, string> = { ...plain }
  for (const [base, e] of Object.entries(extended)) {
    const ordered = [...e.parts.entries()].sort((a, b) => a[0] - b[0])
    const bytes: number[] = []
    for (const [, part] of ordered) {
      if (part.encoded) {
        for (let i = 0; i < part.text.length; i++) {
          if (part.text[i] === '%' && /^[0-9a-fA-F]{2}$/.test(part.text.slice(i + 1, i + 3))) {
            bytes.push(parseInt(part.text.slice(i + 1, i + 3), 16))
            i += 2
          } else bytes.push(part.text.charCodeAt(i) & 0xff)
        }
      } else for (const b of Buffer.from(part.text, 'utf8')) bytes.push(b)
    }
    params[base] = decodeCharset(Buffer.from(bytes), e.charset ?? 'utf-8')
  }
  for (const k of Object.keys(params)) params[k] = decodeWords(params[k])
  return { value, params }
}

// "Ann Smith <ann@x.com>, "Bob, Jr" <bob@y.com>, carol@z.com" → addresses (names decoded).
export function parseAddresses(text: string | undefined): MailAddress[] {
  const s = String(text ?? '')
  if (!s.trim()) return []
  const out: MailAddress[] = []
  const pieces: string[] = []
  let cur = ''
  let quoted = false
  let angle = 0
  let comment = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && quoted) {
      cur += c + (s[++i] ?? '')
      continue
    }
    if (c === '"' && !comment) quoted = !quoted
    else if (!quoted && c === '(') comment++
    else if (!quoted && c === ')' && comment) comment--
    else if (!quoted && !comment && c === '<') angle++
    else if (!quoted && !comment && c === '>' && angle) angle--
    if (c === ',' && !quoted && !angle && !comment) {
      pieces.push(cur)
      cur = ''
    } else cur += c
  }
  pieces.push(cur)
  for (const raw of pieces) {
    let p = raw.trim()
    if (!p) continue
    // A group ("Team: a@x, b@y;") — keep its members.
    p = p.replace(/^[^"<]*:\s*/, (g) => (g.includes('@') ? g : '')).replace(/;\s*$/, '')
    const m = p.match(/^(.*?)<([^<>]*)>/)
    let name = ''
    let address = ''
    if (m) {
      name = m[1].trim()
      address = m[2].trim()
    } else {
      const c = p.match(/^([^\s(]+)\s*\((.*)\)\s*$/)
      if (c) {
        address = c[1]
        name = c[2]
      } else address = p
    }
    name = name.replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1').trim()
    name = decodeWords(name)
    address = address.replace(/^mailto:/i, '').trim()
    if (!address) continue
    out.push(name && name !== address ? { name, address } : { address })
  }
  return out
}

export function parseDate(text: string | undefined): number {
  const t = Date.parse(String(text ?? '').replace(/\s*\([^)]*\)\s*$/, ''))
  return Number.isFinite(t) ? t : 0
}

// ---- Messages ----

export interface MimePart {
  id: string // "1", "1.2", ... ("" for the whole message when it isn't multipart)
  headers: Header[]
  type: string // "text/plain"
  params: Record<string, string>
  disposition: string // "inline", "attachment" or ""
  dispositionParams: Record<string, string>
  encoding: string
  contentId?: string
  body: string // raw, still transfer-encoded (latin1)
  children: MimePart[]
}

function splitHeadBody(raw: string): { head: string; body: string } {
  const m = raw.match(/\r?\n\r?\n/)
  if (!m || m.index === undefined) {
    // No blank line: all headers when it looks like them, else all body.
    return /^[!-9;-~]+:/.test(raw) ? { head: raw, body: '' } : { head: '', body: raw }
  }
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) }
}

const MAX_DEPTH = 20

export function parsePart(raw: string, id: string, depth = 0, defaultType = 'text/plain'): MimePart {
  const { head, body } = splitHeadBody(raw)
  const headers = parseHeaderBlock(head)
  const ct = parseParams(first(headers, 'content-type') ?? defaultType)
  const type = ct.value && ct.value.includes('/') ? ct.value : defaultType
  const cd = parseParams(first(headers, 'content-disposition'))
  const cid = first(headers, 'content-id')?.replace(/^<|>$/g, '').trim()
  const part: MimePart = {
    id,
    headers,
    type,
    params: ct.params,
    disposition: cd.value,
    dispositionParams: cd.params,
    encoding: (first(headers, 'content-transfer-encoding') ?? '7bit').toLowerCase(),
    ...(cid ? { contentId: cid } : {}),
    body,
    children: []
  }
  if (type.startsWith('multipart/') && ct.params.boundary && depth < MAX_DEPTH) {
    const boundary = ct.params.boundary
    const lines = body.split(/\r?\n/)
    let current: string[] | null = null
    const chunks: string[] = []
    for (const line of lines) {
      if (line.startsWith(`--${boundary}`)) {
        const rest = line.slice(boundary.length + 2)
        if (current) chunks.push(current.join('\r\n'))
        if (rest.startsWith('--')) {
          current = null
          break
        }
        current = []
      } else if (current) current.push(line)
    }
    if (current) chunks.push(current.join('\r\n')) // no closing boundary
    const childDefault = type === 'multipart/digest' ? 'message/rfc822' : 'text/plain'
    part.children = chunks.map((c, i) => parsePart(c, id ? `${id}.${i + 1}` : String(i + 1), depth + 1, childDefault))
  }
  return part
}

export interface ParsedAttachment {
  id: string
  name: string
  contentType: string
  size: number
  contentId?: string
  inline: boolean
  data: Buffer
}

export interface ParsedMessage {
  headers: Header[]
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  cc: MailAddress[]
  replyTo: MailAddress[]
  deliveredTo: string[]
  date: number
  messageId: string
  inReplyTo: string
  references: string[]
  text: string
  html?: string
  attachments: ParsedAttachment[]
}

const fileNameOf = (p: MimePart): string => p.dispositionParams.filename || p.params.name || ''

export function partBytes(p: MimePart): Buffer {
  return decodeTransfer(p.body, p.encoding)
}

export function partText(p: MimePart): string {
  return decodeCharset(partBytes(p), p.params.charset)
}

const MSG_IDS = (s: string | undefined): string[] => (String(s ?? '').match(/<[^<>\s]+>/g) ?? []).map((x) => x.trim())

export function parseMessage(input: Buffer | string): ParsedMessage {
  const raw = typeof input === 'string' ? Buffer.from(input, 'utf8').toString(LATIN1) : input.toString(LATIN1)
  const root = parsePart(raw, '')
  const h = root.headers
  const texts: string[] = []
  const htmls: string[] = []
  const attachments: ParsedAttachment[] = []
  const attach = (p: MimePart, inline: boolean) => {
    const data = partBytes(p)
    let name = fileNameOf(p)
    if (!name && p.type === 'message/rfc822') {
      const inner = parseHeaderBlock(splitHeadBody(data.toString(LATIN1)).head)
      name = `${decodeWords(first(inner, 'subject') ?? 'message').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'message'}.eml`
    }
    attachments.push({
      id: p.id || '1',
      name: name || `${p.type.replace('/', '-')}`,
      contentType: p.type,
      size: data.length,
      ...(p.contentId ? { contentId: p.contentId } : {}),
      inline,
      data
    })
  }
  const walk = (p: MimePart, inAlternative: boolean) => {
    if (p.children.length) {
      if (p.type === 'multipart/alternative') {
        // The richest version of each kind.
        const html = [...p.children].reverse().find((c) => c.type === 'text/html' || (c.children.length && c.children.some((x) => x.type === 'text/html')))
        const text = p.children.find((c) => c.type === 'text/plain')
        if (text) texts.push(partText(text))
        if (html) walk(html, true)
        for (const c of p.children) if (c !== html && c !== text && c.type !== 'text/plain' && c.type !== 'text/html') walk(c, true)
        return
      }
      for (const c of p.children) walk(c, inAlternative)
      return
    }
    const isAttachment = p.disposition === 'attachment' || (!!fileNameOf(p) && !p.type.startsWith('text/')) || p.type === 'message/rfc822'
    if (!isAttachment && p.type === 'text/plain') texts.push(partText(p))
    else if (!isAttachment && p.type === 'text/html') htmls.push(partText(p))
    else attach(p, !!p.contentId && p.disposition !== 'attachment' && p.type.startsWith('image/'))
  }
  walk(root, false)
  return {
    headers: h,
    subject: decodeWords(first(h, 'subject') ?? ''),
    from: parseAddresses(first(h, 'from')),
    to: parseAddresses(h.filter((x) => x.name === 'to').map((x) => x.value).join(', ')),
    cc: parseAddresses(h.filter((x) => x.name === 'cc').map((x) => x.value).join(', ')),
    replyTo: parseAddresses(first(h, 'reply-to')),
    deliveredTo: h.filter((x) => x.name === 'delivered-to' || x.name === 'x-original-to').flatMap((x) => parseAddresses(x.value).map((a) => a.address)),
    date: parseDate(first(h, 'date')),
    messageId: MSG_IDS(first(h, 'message-id'))[0] ?? '',
    inReplyTo: MSG_IDS(first(h, 'in-reply-to'))[0] ?? '',
    references: MSG_IDS(first(h, 'references')),
    text: texts.join('\n\n'),
    ...(htmls.length ? { html: htmls.join('<hr>') } : {}),
    attachments
  }
}

// One attachment's bytes, by the id parseMessage gave it.
export function attachmentData(input: Buffer, id: string): ParsedAttachment | undefined {
  return parseMessage(input).attachments.find((a) => a.id === id)
}

// ---- Writing ----

const CRLF = '\r\n'

const needsEncoding = (s: string) => /[^\x20-\x7e]/.test(s)

// A header value as encoded words when it isn't plain ASCII (each word at most 75 characters).
export function encodeWords(text: string): string {
  if (!needsEncoding(text)) return text
  const words: string[] = []
  let chunk = ''
  const flush = () => {
    if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
    chunk = ''
  }
  for (const ch of text) {
    // 45 bytes of UTF-8 → 60 base64 characters, + 12 for =?UTF-8?B??= = 72.
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) flush()
    chunk += ch
  }
  flush()
  return words.join(`${CRLF} `)
}

export function encodeAddress(a: MailAddress): string {
  if (!a.name) return `<${a.address}>`
  const name = needsEncoding(a.name) ? encodeWords(a.name) : /[()<>@,;:\\".[\]]/.test(a.name) ? `"${a.name.replace(/(["\\])/g, '\\$1')}"` : a.name
  return `${name} <${a.address}>`
}

export function encodeQuotedPrintable(text: string): string {
  const bytes = Buffer.from(text.replace(/\r?\n/g, '\n'), 'utf8')
  const lines: string[] = []
  let line = ''
  const push = (piece: string) => {
    if (line.length + piece.length > 75) {
      lines.push(`${line}=`)
      line = ''
    }
    line += piece
  }
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b === 0x0a) {
      // Trailing space or tab before a line break must be encoded.
      if (/[ \t]$/.test(line)) line = line.slice(0, -1) + `=${line.charCodeAt(line.length - 1).toString(16).toUpperCase().padStart(2, '0')}`
      lines.push(line)
      line = ''
      continue
    }
    const safe = (b >= 33 && b <= 126 && b !== 61) || b === 32 || b === 9
    let piece = safe ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`
    // A line starting with "." or "From " is left alone by the dot-stuffing; still keep it simple.
    if (line === '' && b === 0x2e) piece = '=2E'
    push(piece)
  }
  if (/[ \t]$/.test(line)) line = line.slice(0, -1) + `=${line.charCodeAt(line.length - 1).toString(16).toUpperCase().padStart(2, '0')}`
  lines.push(line)
  return lines.join(CRLF)
}

const base64Lines = (buf: Buffer): string => (buf.toString('base64').match(/.{1,76}/g) ?? ['']).join(CRLF)

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Plain text as simple HTML: paragraphs kept, "> " quotes as blockquotes, links left as text.
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let out = ''
  let depth = 0
  for (const line of lines) {
    const m = line.match(/^((?:>\s?)*)(.*)$/)!
    const d = (m[1].match(/>/g) ?? []).length
    while (depth < d) {
      out += '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">'
      depth++
    }
    while (depth > d) {
      out += '</blockquote>'
      depth--
    }
    out += `${escapeHtml(m[2])}<br>`
  }
  while (depth-- > 0) out += '</blockquote>'
  return `<div style="font-family:sans-serif;font-size:14px">${out}</div>`
}

export interface OutgoingAttachment {
  name: string
  contentType: string
  data: Buffer
}

export interface OutgoingMessage {
  from: MailAddress
  to: MailAddress[]
  cc?: MailAddress[]
  bcc?: MailAddress[]
  subject: string
  text: string
  html?: string // made from the text when left out
  inReplyTo?: string
  references?: string[]
  attachments?: OutgoingAttachment[]
  inline?: (OutgoingAttachment & { cid: string })[] // pictures in the HTML (cid:), in a multipart/related
  date?: Date
  messageId?: string
  domain?: string // for the Message-ID
  calendar?: { method: string; text: string } // a meeting invite or answer (iMIP, RFC 6047): a text/calendar part beside the text
}

const boundary = () => `=_vd_${randomBytes(12).toString('hex')}`

export function newMessageId(fromAddress: string): string {
  const domain = fromAddress.split('@')[1]?.replace(/[^A-Za-z0-9.-]/g, '') || 'evani.local'
  return `<${Date.now().toString(36)}.${randomBytes(9).toString('hex')}@${domain}>`
}

const fold = (name: string, value: string): string => {
  // Fold address lists at commas so lines stay under 78 characters.
  const full = `${name}: ${value}`
  if (full.length <= 78 || !value.includes(', ')) return full
  const pieces = value.split(', ')
  let line = `${name}: `
  const lines: string[] = []
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i] + (i < pieces.length - 1 ? ',' : '')
    if (line.trim().length > name.length + 1 && line.length + piece.length > 78) {
      lines.push(line.trimEnd())
      line = ' '
    }
    line += piece + ' '
  }
  lines.push(line.trimEnd())
  return lines.join(CRLF)
}

// The whole message, ready for SMTP and for saving to Sent. Bcc is never written.
export function buildMessage(m: OutgoingMessage): { raw: string; messageId: string } {
  const messageId = m.messageId ?? newMessageId(m.from.address)
  const headers: string[] = []
  headers.push(`Date: ${(m.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`)
  headers.push(fold('From', encodeAddress(m.from)))
  if (m.to.length) headers.push(fold('To', m.to.map(encodeAddress).join(', ')))
  if (m.cc?.length) headers.push(fold('Cc', m.cc.map(encodeAddress).join(', ')))
  headers.push(`Subject: ${encodeWords(m.subject.replace(/[\r\n]+/g, ' '))}`)
  headers.push(`Message-ID: ${messageId}`)
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`)
  if (m.references?.length) headers.push(`References: ${m.references.slice(-20).join(`${CRLF} `)}`)
  headers.push('MIME-Version: 1.0')
  headers.push('X-Mailer: Evani.App Mail')

  const textPart = `Content-Type: text/plain; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}${encodeQuotedPrintable(m.text)}`
  const htmlPart = `Content-Type: text/html; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}${encodeQuotedPrintable(m.html ?? textToHtml(m.text))}`
  const alt = boundary()
  const calPart = m.calendar
    ? `${CRLF}--${alt}${CRLF}Content-Type: text/calendar; charset=utf-8; method=${m.calendar.method.replace(/[^A-Z]/gi, '').toUpperCase()}${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${base64Lines(Buffer.from(m.calendar.text, 'utf8'))}`
    : ''
  const alternativeOnly = `Content-Type: multipart/alternative; boundary="${alt}"${CRLF}${CRLF}--${alt}${CRLF}${textPart}${CRLF}--${alt}${CRLF}${htmlPart}${calPart}${CRLF}--${alt}--`
  // Pictures written into the email: beside the text and HTML in a multipart/related (RFC 2387).
  let alternative = alternativeOnly
  if (m.inline?.length) {
    const rel = boundary()
    const parts = [alternativeOnly]
    for (const p of m.inline) {
      const name = p.name.replace(/[\r\n"]/g, '_')
      const cid = p.cid.replace(/[\r\n<>]/g, '')
      parts.push(
        `Content-Type: ${p.contentType || 'application/octet-stream'}; name="${name}"${CRLF}Content-Disposition: inline; filename="${name}"${CRLF}Content-ID: <${cid}>${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${base64Lines(p.data)}`
      )
    }
    alternative = `Content-Type: multipart/related; type="multipart/alternative"; boundary="${rel}"${CRLF}${CRLF}` + parts.map((p) => `--${rel}${CRLF}${p}`).join(CRLF) + `${CRLF}--${rel}--`
  }
  let body: string
  if (m.attachments?.length) {
    const mix = boundary()
    const parts = [alternative]
    for (const a of m.attachments) {
      const name = a.name.replace(/[\r\n"]/g, '_')
      const ascii = !needsEncoding(name)
      const nameParam = ascii ? `name="${name}"` : `name="${encodeWords(name)}"`
      const fileParam = ascii ? `filename="${name}"` : `filename*=utf-8''${encodeURIComponent(name)}`
      parts.push(`Content-Type: ${a.contentType || 'application/octet-stream'}; ${nameParam}${CRLF}Content-Disposition: attachment; ${fileParam}${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${base64Lines(a.data)}`)
    }
    body = `Content-Type: multipart/mixed; boundary="${mix}"${CRLF}${CRLF}This is a message in MIME format.${CRLF}` + parts.map((p) => `--${mix}${CRLF}${p}`).join(CRLF) + `${CRLF}--${mix}--`
  } else body = alternative
  // body starts with its own Content-Type header line(s): put them with the message's headers.
  const { head, body: rest } = splitHeadBody(body)
  return { raw: `${headers.join(CRLF)}${CRLF}${head}${CRLF}${CRLF}${rest}${CRLF}`, messageId }
}

// A file's content type by its name (for attachments you pick).
export function contentTypeFor(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    html: 'text/html',
    json: 'application/json',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    zip: 'application/zip',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  }
  return map[ext] ?? 'application/octet-stream'
}
