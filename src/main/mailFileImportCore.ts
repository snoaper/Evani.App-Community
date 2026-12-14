// "Import old mail" from a file on this computer (an Outlook data file, .pst),
// Electron-free. The reader itself (src/main/mailPstReader.ts, on pst-extractor)
// sits behind MailFileReader, so tests can hand the import a made-up file; the
// import loop is runFile in mailImportCore.ts.
//
//   - Outlook keeps a message as properties (subject, sender, bodies,
//     attachments), not as the email it arrived as. buildFileMessage turns them
//     back into a normal email (MIME): the original internet headers when
//     Outlook kept them, the plain and HTML bodies, pictures inside the email
//     and attachments. It is deterministic (the same message gives the same
//     bytes, boundaries included), so the archive's SHA-256 recognises a
//     message it already has, even from a second export of the same mailbox.
//   - Folders keep their tree; Outlook's own top folder ("Top of Outlook data
//     file") is left out, and Inbox, Sent Items, Drafts, Deleted Items, Junk
//     Email and Archive map onto the archive's kinds of folder.
//
// Nothing here logs mail contents, addresses or folder names.

import { createHash } from 'node:crypto'
import { contentTypeFor, encodeAddress, encodeQuotedPrintable, encodeWords } from './mailMimeCore'
import type { MailAddress, MailSpecial } from '../shared/mail'

export interface FileFolder {
  key: string // the reader's own id for the folder
  path: string // in the archive: "Inbox", "Projects/2024" ("/" between levels)
  name: string
  depth: number
  special?: MailSpecial
  count: number // items in it (non-mail items such as contacts are left out when read)
  hasChildren?: boolean
}

export interface FileAttachment {
  name: string
  contentType?: string
  data: Buffer
  contentId?: string // a picture shown inside the email (cid:)
  inline?: boolean
}

export interface FileMessage {
  headers?: string // the internet headers Outlook kept for mail it received
  from?: MailAddress
  to: MailAddress[]
  cc: MailAddress[]
  replyTo?: MailAddress[]
  subject: string
  date?: number // ms
  messageId?: string
  inReplyTo?: string
  text?: string
  html?: string
  attachments: FileAttachment[]
  embedded?: { name: string; message: FileMessage }[] // an email attached to this one
  read: boolean
  flagged: boolean
  categories: string[]
  conversationId?: string
}

export interface FileItem {
  key: string // stays the same for this message in this file ("pst:<file id>:<node id>")
  position: number // where the folder's reading got to, after this item (for the checkpoint)
  date?: number // ms, for the date range (read without loading the message's attachments)
  message: () => FileMessage | null // the whole message (null: not an email, e.g. a contact)
}

export interface MailFileReader {
  readonly id: string // a fingerprint of the file: the same file gives the same id
  readonly size: number // bytes
  folders(): FileFolder[]
  items(folderKey: string, from: number): Iterable<FileItem> // one at a time, from position `from`
  close(): void
}

export type OpenMailFile = (file: string) => MailFileReader

// ---- Outlook's folders ----

const SPECIAL_NAMES: Record<string, MailSpecial> = {
  inbox: 'inbox',
  'sent items': 'sent',
  sent: 'sent',
  drafts: 'drafts',
  'deleted items': 'trash',
  'junk email': 'junk',
  'junk e-mail': 'junk',
  archive: 'archive'
}

// A top-level Outlook folder's kind (by its English name, as Outlook exports them).
export const pstSpecial = (name: string, depth: number): MailSpecial | undefined => (depth === 0 ? SPECIAL_NAMES[name.trim().toLowerCase()] : undefined)

// One level of a folder path: "/" inside a name can't split it.
export const pstSegment = (name: string, depth: number): string => {
  const n = String(name ?? '').replace(/[\x00-\x1f]/g, ' ').trim().replace(/\//g, '∕') || 'Folder'
  return pstSpecial(n, depth) === 'inbox' ? 'Inbox' : n
}

// Outlook's own wrapper folders: walked through, not shown.
export const isPstTop = (name: string): boolean => /^top of /i.test(String(name ?? '').trim())
// Outlook's search and housekeeping folders at the file's root: left out.
export const isPstSystem = (name: string): boolean => /^(search root|spam search folder.*|itemprocsearch|finder|common views|views|shortcuts)$/i.test(String(name ?? '').trim())
// Folders that hold mail ("" when Outlook didn't say): calendars, contacts, tasks and notes are left out.
export const isMailContainer = (containerClass: string): boolean => {
  const c = String(containerClass ?? '').trim()
  return !c || /^IPF\.(Note|Imap)\b/i.test(c)
}
// Items that are email (or reports and meeting mail): contacts, appointments, tasks and notes aren't.
export const isMailClass = (messageClass: string): boolean => {
  const c = String(messageClass ?? '').trim()
  return !/^IPM\.(Contact|DistList|Appointment|Task|StickyNote|Activity|Document|OLE\.CLASS)/i.test(c)
}

// ---- Rebuilding the email ----

const CRLF = '\r\n'
const plain = (s: string) => !/[^\x20-\x7e]/.test(s)

const base64Lines = (data: Buffer): string => {
  const b = data.toString('base64')
  const out: string[] = []
  for (let i = 0; i < b.length; i += 76) out.push(b.slice(i, i + 76))
  return out.join(CRLF)
}

const rfcDate = (ms: number) => new Date(ms).toUTCString().replace('GMT', '+0000')

const cleanAddrs = (list: MailAddress[] | undefined): MailAddress[] =>
  (list ?? [])
    .map((a) => ({ ...(a.name && a.name.trim() && a.name.trim() !== a.address ? { name: a.name.replace(/[\r\n]+/g, ' ').trim() } : {}), address: String(a.address ?? '').replace(/[\s<>]/g, '') }))
    .filter((a) => a.address.includes('@'))

const msgId = (s: string | undefined): string | undefined => {
  const v = String(s ?? '').trim()
  if (!v) return undefined
  return /^<[^<>\s]+>$/.test(v) ? v : /^[^<>\s]+@[^<>\s]+$/.test(v) ? `<${v}>` : undefined
}

// The kept internet headers, without the ones about the old body (it is rebuilt).
export function keptHeaders(block: string): { lines: string[]; names: Set<string> } {
  const unfolded: string[] = []
  for (const line of String(block ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) {
      if (unfolded.length) break // the end of the headers
      continue
    }
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += `${CRLF}${line}`
    else if (/^[!-9;-~]+:/.test(line)) unfolded.push(line)
  }
  const lines = unfolded.filter((l) => !/^(content-[a-z-]*|mime-version|bcc)\s*:/i.test(l))
  return { lines, names: new Set(lines.map((l) => l.slice(0, l.indexOf(':')).trim().toLowerCase())) }
}

function fileParams(name: string): { type: string; disposition: string } {
  const n = name.replace(/[\r\n"\\]/g, '_')
  if (plain(n)) return { type: `name="${n}"`, disposition: `filename="${n}"` }
  return { type: `name="${encodeWords(n)}"`, disposition: `filename*=utf-8''${encodeURIComponent(n)}` }
}

// A boundary from what it separates: the same message always gets the same one.
const boundaryFor = (kind: string, parts: string[]): string => {
  const h = createHash('sha256').update(kind)
  for (const p of parts) h.update(p)
  return `=_evani_${kind}_${h.digest('hex').slice(0, 24)}`
}

const multipart = (kind: 'mixed' | 'related' | 'alternative', parts: string[], extra = ''): string => {
  const b = boundaryFor(kind, parts)
  return `Content-Type: multipart/${kind}; boundary="${b}"${extra}${CRLF}${CRLF}` + parts.map((p) => `--${b}${CRLF}${p}`).join(CRLF) + `${CRLF}--${b}--`
}

const textPart = (type: 'plain' | 'html', body: string) =>
  `Content-Type: text/${type}; charset=utf-8${CRLF}Content-Transfer-Encoding: quoted-printable${CRLF}${CRLF}${encodeQuotedPrintable(body)}`

function attachmentPart(a: FileAttachment, inline: boolean): string {
  const name = String(a.name ?? '').trim() || 'attachment'
  const type = (a.contentType && /^[\w.+-]+\/[\w.+-]+$/.test(a.contentType.trim()) ? a.contentType.trim() : contentTypeFor(name)).toLowerCase()
  const p = fileParams(name)
  const cid = a.contentId ? String(a.contentId).replace(/[<>\s]/g, '') : ''
  return (
    `Content-Type: ${type}; ${p.type}${CRLF}` +
    `Content-Disposition: ${inline ? 'inline' : 'attachment'}; ${p.disposition}${CRLF}` +
    (cid ? `Content-ID: <${cid}>${CRLF}` : '') +
    `Content-Transfer-Encoding: base64${CRLF}${CRLF}${base64Lines(a.data)}`
  )
}

// One message as a normal email, ready for the archive (mailStoreCore.ts add).
export function buildFileMessage(m: FileMessage, depth = 0): Buffer {
  const kept = keptHeaders(m.headers ?? '')
  const head: string[] = [...kept.lines]
  const has = (n: string) => kept.names.has(n)
  const from = cleanAddrs(m.from ? [m.from] : [])
  const to = cleanAddrs(m.to)
  const cc = cleanAddrs(m.cc)
  const replyTo = cleanAddrs(m.replyTo)
  if (!has('date') && m.date && Number.isFinite(m.date)) head.push(`Date: ${rfcDate(m.date)}`)
  if (!has('from') && from.length) head.push(`From: ${encodeAddress(from[0])}`)
  if (!has('to') && to.length) head.push(`To: ${to.map(encodeAddress).join(`,${CRLF} `)}`)
  if (!has('cc') && cc.length) head.push(`Cc: ${cc.map(encodeAddress).join(`,${CRLF} `)}`)
  if (!has('reply-to') && replyTo.length) head.push(`Reply-To: ${replyTo.map(encodeAddress).join(`,${CRLF} `)}`)
  if (!has('subject')) head.push(`Subject: ${encodeWords(String(m.subject ?? '').replace(/[\r\n]+/g, ' '))}`)
  const id = msgId(m.messageId)
  if (!has('message-id') && id) head.push(`Message-ID: ${id}`)
  const reply = msgId(m.inReplyTo)
  if (!has('in-reply-to') && reply) head.push(`In-Reply-To: ${reply}`)
  head.push('MIME-Version: 1.0')

  // The body: plain and HTML side by side, pictures with the HTML, then the attachments.
  const text = m.text ?? ''
  const html = m.html ?? ''
  let body = html && text ? multipart('alternative', [textPart('plain', text), textPart('html', html)]) : html ? textPart('html', html) : textPart('plain', text)
  const atts = m.attachments ?? []
  const pictures = html ? atts.filter((a) => a.contentId && (a.inline || /^image\//i.test(a.contentType ?? contentTypeFor(a.name)))) : []
  if (pictures.length) body = multipart('related', [body, ...pictures.map((a) => attachmentPart(a, true))])
  const files = atts.filter((a) => !pictures.includes(a)).map((a) => attachmentPart(a, false))
  if (depth < 3) {
    for (const e of m.embedded ?? []) {
      const p = fileParams(`${String(e.name ?? '').trim() || 'message'}.eml`)
      files.push(`Content-Type: message/rfc822; ${p.type}${CRLF}Content-Disposition: attachment; ${p.disposition}${CRLF}${CRLF}${buildFileMessage(e.message, depth + 1).toString('latin1')}`)
    }
  }
  if (files.length) body = multipart('mixed', [body, ...files])
  // The headers as UTF-8 (kept headers are text again by now); the body is ASCII
  // (quoted-printable, base64), with any attached email as its own bytes.
  return Buffer.concat([Buffer.from(`${head.join(CRLF)}${CRLF}`, 'utf8'), Buffer.from(`${body}${CRLF}`, 'latin1')])
}

// ---- Outlook's RTF bodies ----

// Outlook often keeps a message's body only as (compressed) RTF. Mail that arrived
// as HTML is HTML wrapped in RTF (\fromhtml1, [MS-OXRTFEX]): the original HTML is
// rebuilt from the {\*\htmltag} groups and the text between them, leaving out what
// \htmlrtf marks as RTF-only. Any other RTF becomes plain text.
const RTF_SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr', 'fldinst'])

export function rtfBody(rtf: string): { html?: string; text?: string } {
  const s = String(rtf ?? '')
  if (!/^\s*\{\\rtf/.test(s)) return {}
  const fromHtml = /\\fromhtml1/.test(s.slice(0, 2000))
  const cp = /\\ansicpg(\d+)/.exec(s.slice(0, 2000))?.[1]
  const charset = cp === '65001' ? 'utf-8' : `windows-${cp || '1252'}` // \'hh bytes: RTF's ANSI code page
  interface G {
    skip: boolean // a destination that isn't body (font table, a \* group)
    tag: boolean // inside {\*\htmltag}: HTML to keep
    rtfOnly: boolean // \htmlrtf on: RTF-only text, left out of the HTML
    uc: number // characters standing in for each \u (to step over)
  }
  let g: G = { skip: false, tag: false, rtfOnly: false, uc: 1 }
  const stack: G[] = []
  const out: string[] = []
  let bytes: number[] = []
  let skipChars = 0 // after \u: its stand-in characters
  let groupStart = false // straight after "{" (a destination word may follow)
  let starred = false // "{\*": an optional destination
  const flush = () => {
    if (bytes.length) out.push(decodeCharsetLite(Buffer.from(bytes), charset))
    bytes = []
  }
  const live = () => !g.skip && (!fromHtml || g.tag || !g.rtfOnly)
  const emit = (t: string) => {
    if (!live()) return
    flush()
    out.push(t)
  }
  for (let i = 0; i < s.length; ) {
    const c = s[i]
    if (c === '{') {
      stack.push(g)
      g = { ...g }
      skipChars = 0
      groupStart = true
      starred = false
      i++
      continue
    }
    if (c === '}') {
      flush()
      g = stack.pop() ?? g
      skipChars = 0
      groupStart = false
      starred = false
      i++
      continue
    }
    if (c === '\\') {
      const n = s[i + 1]
      if (n === undefined) break
      if (/[a-zA-Z]/.test(n)) {
        const m = /^\\([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(s.slice(i, i + 48))!
        i += m[0].length
        const word = m[1]
        const param = m[2] === undefined ? undefined : Number(m[2])
        const first = groupStart
        groupStart = false
        if (first && starred) {
          // {\*\word ...}: keep only Outlook's HTML tags
          starred = false
          if (fromHtml && word === 'htmltag') {
            g.tag = true
            g.rtfOnly = false
          } else g.skip = true
          continue
        }
        if (first && RTF_SKIP.has(word)) {
          g.skip = true
          continue
        }
        if (word === 'htmlrtf') {
          flush()
          g.rtfOnly = param !== 0
          continue
        }
        if (word === 'bin' && param) {
          i += Math.max(0, param)
          continue
        }
        if (word === 'uc') g.uc = Math.max(0, param ?? 1)
        else if (word === 'u' && param !== undefined) {
          emit(String.fromCharCode(param < 0 ? param + 65536 : param))
          skipChars = g.uc
        } else if (word === 'par' || word === 'line') emit('\r\n')
        else if (word === 'tab') emit('\t')
        continue
      }
      groupStart = false
      if (n === '*') {
        starred = true
        groupStart = true
        i += 2
        continue
      }
      if (n === "'") {
        const hex = s.slice(i + 2, i + 4)
        i += 4
        if (skipChars > 0) {
          skipChars--
          continue
        }
        if (live() && /^[0-9a-fA-F]{2}$/.test(hex)) bytes.push(parseInt(hex, 16))
        continue
      }
      i += 2
      if (skipChars > 0) {
        skipChars--
        continue
      }
      if (n === '\r' || n === '\n') emit('\r\n')
      else if (n === '~') emit(String.fromCharCode(0xa0)) // a no-break space
      else if (n === '_') emit('-')
      else if (n === '{' || n === '}' || n === '\\') emit(n)
      continue
    }
    groupStart = false
    starred = false
    i++
    if (c === '\r' || c === '\n') continue
    if (skipChars > 0) {
      skipChars--
      continue
    }
    if (!live()) continue
    // A run of plain characters at once.
    let j = i
    while (j < s.length && !'{}\\\r\n'.includes(s[j])) j++
    emit(c + s.slice(i, j))
    i = j
  }
  flush()
  const body = out.join('')
  if (fromHtml) return body.trim() ? { html: body } : {}
  const text = body.replace(/[ \t]+\r\n/g, '\r\n').trim()
  return text ? { text } : {}
}

const decodeCharsetLite = (b: Buffer, charset: string): string => {
  try {
    return new TextDecoder(charset).decode(b)
  } catch {
    return b.toString('latin1')
  }
}

// ---- Keeping a library quiet ----

// Runs fn with console output held back: pst-extractor prints folder names and
// text it can't decode, which would put mail contents in the app's log. Only
// for synchronous work (nothing else runs meanwhile). Returns how many lines were held.
export function quietly<T>(fn: () => T, held?: { count: number }): T {
  const c = console as unknown as Record<string, (...a: unknown[]) => void>
  const keys = ['log', 'error', 'warn', 'info', 'debug', 'trace'] as const
  const saved = keys.map((k) => c[k])
  for (const k of keys)
    c[k] = () => {
      if (held) held.count++
    }
  try {
    return fn()
  } finally {
    keys.forEach((k, i) => (c[k] = saved[i]))
  }
}
