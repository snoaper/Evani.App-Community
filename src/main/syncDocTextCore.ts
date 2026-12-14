// Reading the text of documents for project sync's content scan (docs/sync-with.md section 4; the Evani Bible's
// SAFE-41). A PDF keeps its text as glyph codes in packed streams, a Word or Excel file as runs of XML: a key or
// password in one is not in its bytes as letters. This file turns each back into the text a reader sees, so the scan
// (syncScreenCore.ts) can read it, and says when it could not read all of it: such a document never travels as
// "checked", it goes to the owner's card. Node's own zlib only; no PDF or Office library. Electron-free;
// tests/syncScreen.test.mjs, tests/syncReader.test.mjs.
//
// Where it runs (review 3, MF-1): only in the reader, a process of its own with a memory cap and a time limit
// (syncReaderCore.ts, syncReader.ts), never in Evani.App's own process. Inside it everything is counted too (Budget,
// below): what a file unpacks to, every value and table entry built from it, and the time; XML and letter tables are
// read in one pass; an object stream and a letter table are read once, however many times a file points at them. It
// also says when a document is mainly pictures (a scan, a screenshot): that goes to the owner's card as well.
//
//   PDF   every object and object stream is parsed; every stream is unpacked (Flate, LZW, ASCII85, ASCIIHex,
//         RunLength, with predictors); each page's and form's text operators (Tj, TJ, ', ") are read through its
//         fonts' ToUnicode tables or encodings; strings in the document's own records (title, notes, form fields)
//         and attached files are handed back too.
//   XML   (docx, xlsx, pptx, OpenDocument, EPUB parts) tags go, entities are decoded, runs are joined.
//   RTF   control words go, \'hh and \uN become letters.

import zlib from 'node:zlib'

// What reading one file may cost (review 3, MF-1). Everything the reader builds is counted against it: the bytes its
// streams unpack to and the text it reads out of them (`bytes`), the packed parts it opens (`parts`), every value it
// parses and every table entry it keeps (`work`), and the time it takes (`deadline`). Past any of them the reading
// stops (OverBudget): the file was not read through.
export interface Budget {
  bytes: number
  parts: number
  work: number
  deadline: number // ms since 1970; 0: no time limit
  ticks?: number
}
export const READ_BYTES = 256 * 1024 * 1024 // everything one file unpacks to, at most
export const READ_PARTS = 10_000
export const READ_WORK = 60_000_000
export const READ_MS = 12_000
export const newBudget = (o: Partial<Budget> = {}): Budget => ({ bytes: o.bytes ?? READ_BYTES, parts: o.parts ?? READ_PARTS, work: o.work ?? READ_WORK, deadline: o.deadline ?? Date.now() + READ_MS })

// (Plain fields, set in the constructor: the tests load this file with Node's own type stripping.)
export class OverBudget extends Error {
  what: 'bytes' | 'work' | 'time'
  constructor(what: 'bytes' | 'work' | 'time') {
    super(`reading stopped: over its ${what} limit`)
    this.what = what
  }
}
// `steps` of work done; the clock is looked at every few thousand calls.
export function spend(b: Budget | null | undefined, steps: number): void {
  if (!b) return
  b.work -= steps
  if (b.work < 0) throw new OverBudget('work')
  b.ticks = (b.ticks ?? 0) + 1
  if (b.deadline && (b.ticks & 2047) === 0 && Date.now() > b.deadline) throw new OverBudget('time')
}
// `n` bytes or characters built.
export function take(b: Budget | null | undefined, n: number): void {
  if (!b) return
  b.bytes -= n
  if (b.bytes < 0) throw new OverBudget('bytes')
}

// Bytes gathered one at a time, in a buffer that doubles (an array of numbers costs eight times as much).
class Bytes {
  buf: Buffer
  n: number
  constructor(room = 256) {
    this.buf = Buffer.allocUnsafe(Math.max(16, room))
    this.n = 0
  }
  push(b: number): void {
    if (this.n === this.buf.length) {
      const next = Buffer.allocUnsafe(this.buf.length * 2)
      this.buf.copy(next, 0, 0, this.n)
      this.buf = next
    }
    this.buf[this.n++] = b
  }
  done(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.n))
  }
}

export interface DocText {
  spaced: string[] // its text with a gap where the document has one: scanned as ordinary text
  tight: string[] // its text with nothing between its pieces: a value split over pieces is whole here
  raw: Buffer[] // unpacked parts as they are (scanned like a file's own bytes)
  inner: Buffer[] // files it carries inside (attachments): each is inspected like any file
  unread: string // why not all of its text could be read; '' when it could
  over: boolean // it unpacks to more than the budget allows
  pictures: string // why it counts as pictures more than as text (a scan, a screenshot); '' when it doesn't
}

const blank = (): DocText => ({ spaced: [], tight: [], raw: [], inner: [], unread: '', over: false, pictures: '' })

// ---- XML: the parts of Office and OpenDocument files, EPUB pages, a PDF's XML records ----

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const unEntity = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })

// Where a new line of text starts: the end of a paragraph, a cell, a row, a list item, a heading; a line break.
const XML_BREAK = new Set(['p', 'br', 'cr', 'tr', 'row', 'c', 'si', 'is', 'v', 'f', 'h', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'li', 'td', 'th', 'tc', 'title', 'table-cell', 'table-row', 'line-break', 'comment', 'sp', 'text'])
const XML_GAP = new Set(['tab', 's', 'ptab'])

export const looksXml = (b: Buffer): boolean => {
  let i = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0
  if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) return true
  while (i < b.length && i < 64 && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i++
  return b[i] === 0x3c // <
}

function textOf(b: Buffer): string {
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2, 2 + ((b.length - 2) & ~1)).toString('utf16le')
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))).swap16().toString('utf16le')
  return b.toString('utf8')
}

// The text of one XML part, two ways: `spaced` has a space for every tag (words stay apart), `tight` has nothing
// between the runs of a paragraph or a cell, and a new line where one ends (a value split over runs is whole).
// Read in one pass from left to right with indexOf (review 3, MF-1): the time it takes grows with the part's size
// and nothing else, whatever the part holds (a "<" with no ">", a comment that never ends).
const TAG_NAME = /^(\/?)(?:[A-Za-z_][\w.-]{0,200}:)?([A-Za-z_][\w.-]{0,200})/
export function xmlText(b: Buffer, budget?: Budget | null): { spaced: string; tight: string } {
  const src = textOf(b)
  const n = src.length
  const spaced: string[] = []
  const tight: string[] = []
  const both = (t: string): void => {
    if (!t) return
    spaced.push(t)
    tight.push(t)
  }
  let i = 0
  let gt = -2 // where the next ">" is, once looked for (-1: there is none)
  while (i < n) {
    spend(budget, 1)
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      both(src.slice(i))
      break
    }
    if (lt > i) both(src.slice(i, lt))
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      both(' ')
      i = end < 0 ? n : end + 3
      continue
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      both(src.slice(lt + 9, end < 0 ? n : end).replace(/&/g, '&amp;').replace(/</g, '&lt;'))
      i = end < 0 ? n : end + 3
      continue
    }
    if (gt !== -1 && gt <= lt) gt = src.indexOf('>', lt + 1)
    if (gt < 0) {
      // No ">" anywhere after this: the rest is text.
      both(src.slice(lt))
      break
    }
    const again = src.indexOf('<', lt + 1)
    if (again >= 0 && again < gt) {
      // Another "<" comes first: this one is a letter of the text.
      both(src.slice(lt, again))
      i = again
      continue
    }
    const first = src.charCodeAt(lt + 1)
    if (first === 63 || first === 33) both(' ') // <?…> and <!…>
    else {
      const m = TAG_NAME.exec(src.slice(lt + 1, Math.min(gt, lt + 420)))
      if (!m) both(src.slice(lt, gt + 1))
      else {
        const name = m[2].toLowerCase()
        const closes = !!m[1] || src.charCodeAt(gt - 1) === 47
        spaced.push(' ')
        if (XML_GAP.has(name)) tight.push(' ')
        else if (closes && XML_BREAK.has(name)) tight.push('\n')
      }
    }
    i = gt + 1
  }
  return { spaced: unEntity(spaced.join('')), tight: unEntity(tight.join('')) }
}

// ---- RTF ----

// `unread`: it holds another file inside it as an embedded object, which can't be read. `pictures`: how many
// pictures it holds (their data is left out: it can't be read).
export function rtfText(b: Buffer): { spaced: string; tight: string; unread: string; pictures: number } {
  const s = b.toString('latin1')
  let spaced = ''
  let tight = ''
  let unread = ''
  let pictures = 0
  let i = 0
  const n = s.length
  // Groups that hold a picture's or an object's data as hex are left out; an embedded object can't be read at all.
  const skipGroup = (): void => {
    let depth = 1
    while (i < n && depth > 0) {
      const c = s[i++]
      if (c === '\\') i++
      else if (c === '{') depth++
      else if (c === '}') depth--
    }
  }
  while (i < n) {
    const c = s[i]
    if (c === '{' || c === '}') {
      i++
      continue
    }
    if (c !== '\\') {
      if (c !== '\r' && c !== '\n') {
        spaced += c
        tight += c
      }
      i++
      continue
    }
    const next = s[i + 1]
    if (next === "'") {
      const ch = String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16) || 0x20)
      spaced += ch
      tight += ch
      i += 4
      continue
    }
    if (next === '\\' || next === '{' || next === '}') {
      spaced += next
      tight += next
      i += 2
      continue
    }
    if (next === '~') {
      spaced += ' '
      tight += ' '
      i += 2
      continue
    }
    if (next === '-' || next === '_' || next === '*' || next === ':' || next === '|') {
      if (next === '_') {
        spaced += '-'
        tight += '-'
      }
      i += 2
      continue
    }
    const m = /^\\([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(s.slice(i, i + 48))
    if (!m) {
      i += 2
      continue
    }
    i += m[0].length
    const word = m[1]
    if (word === 'u' && m[2] !== undefined) {
      let code = parseInt(m[2], 10)
      if (code < 0) code += 65536
      const ch = String.fromCharCode(code)
      spaced += ch
      tight += ch
      // The stand-in for readers that can't show it follows: one character, or one \'hh.
      if (s[i] === '\\' && s[i + 1] === "'") i += 4
      else if (s[i] !== '\\' && s[i] !== '{' && s[i] !== '}') i++
    } else if (word === 'bin' && m[2] !== undefined) i += Math.max(0, parseInt(m[2], 10))
    else if (word === 'objdata' || word === 'object') {
      unread = 'it holds another file inside it'
      if (word === 'objdata') skipGroup()
    } else if (word === 'pict' || word === 'fontfile' || word === 'themedata' || word === 'colorschememapping' || word === 'datastore' || word === 'latentstyles') {
      if (word === 'pict') pictures++
      skipGroup()
    }
    else if (word === 'par' || word === 'line' || word === 'row' || word === 'sect' || word === 'page' || word === 'cell') {
      spaced += '\n'
      tight += '\n'
    } else if (word === 'tab') {
      spaced += ' '
      tight += ' '
    } else spaced += ' '
  }
  return { spaced, tight, unread, pictures }
}

// ---- PDF: values ----

// (Plain fields, set in the constructor: the tests load this file with Node's own type stripping.)
class Ref {
  n: number
  constructor(n: number) {
    this.n = n
  }
}
class Name {
  v: string
  constructor(v: string) {
    this.v = v
  }
}
class Str {
  b: Buffer
  constructor(b: Buffer) {
    this.b = b
  }
}
class Word {
  k: string
  constructor(k: string) {
    this.k = k
  }
}
type Dict = Map<string, unknown>
const END = Symbol('end')

const isWs = (c: number): boolean => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32
const isDelim = (c: number): boolean => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37
const MAX_NEST = 64

// A reader of PDF syntax over the file (or one unpacked stream) as one-byte characters.
class Lex {
  i = 0
  s: string
  budget: Budget | null
  constructor(s: string, budget: Budget | null = null) {
    this.s = s
    this.budget = budget
  }

  skip(): void {
    const s = this.s
    for (;;) {
      const c = s.charCodeAt(this.i)
      if (isWs(c)) this.i++
      else if (c === 37) {
        while (this.i < s.length && s.charCodeAt(this.i) !== 10 && s.charCodeAt(this.i) !== 13) this.i++
      } else return
    }
  }

  // The next value: a number, a Name, a Str, an array, a Dict, a Ref, or a bare Word (an operator, a keyword).
  value(depth = 0): unknown {
    const s = this.s
    spend(this.budget, 1)
    this.skip()
    if (this.i >= s.length) return END
    const c = s.charCodeAt(this.i)
    if (c === 40) return this.literal()
    if (c === 60) {
      if (s.charCodeAt(this.i + 1) === 60) {
        this.i += 2
        const d: Dict = new Map()
        if (depth > MAX_NEST) return d
        for (;;) {
          this.skip()
          if (this.i >= s.length) return d
          if (s.charCodeAt(this.i) === 62 && s.charCodeAt(this.i + 1) === 62) {
            this.i += 2
            return d
          }
          const k = this.value(depth + 1)
          if (k === END) return d
          if (!(k instanceof Name)) continue // out of step: carry on at the next thing
          const v = this.value(depth + 1)
          if (v === END) return d
          if (v instanceof Word && v.k === '>>') return d
          d.set(k.v, v)
        }
      }
      return this.hex()
    }
    if (c === 62) {
      this.i += s.charCodeAt(this.i + 1) === 62 ? 2 : 1
      return new Word('>>')
    }
    if (c === 91) {
      this.i++
      const a: unknown[] = []
      if (depth > MAX_NEST) return a
      for (;;) {
        this.skip()
        if (this.i >= s.length) return a
        if (s.charCodeAt(this.i) === 93) {
          this.i++
          return a
        }
        const v = this.value(depth + 1)
        if (v === END) return a
        a.push(v)
      }
    }
    if (c === 93 || c === 123 || c === 125 || c === 41) {
      this.i++
      return new Word(s[this.i - 1])
    }
    if (c === 47) {
      this.i++
      const from = this.i
      while (this.i < s.length && !isWs(s.charCodeAt(this.i)) && !isDelim(s.charCodeAt(this.i))) this.i++
      const raw = s.slice(from, this.i)
      return new Name(raw.includes('#') ? raw.replace(/#([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))) : raw)
    }
    const from = this.i
    while (this.i < s.length && !isWs(s.charCodeAt(this.i)) && !isDelim(s.charCodeAt(this.i))) this.i++
    const word = s.slice(from, this.i)
    if (!word) {
      this.i++
      return new Word(s[from] ?? '')
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      const num = Number(word)
      // "12 0 R": a reference to another object.
      if (/^\d+$/.test(word)) {
        const m = /^[\0\t\n\f\r ]+(\d{1,5})[\0\t\n\f\r ]+R(?![A-Za-z0-9])/.exec(s.slice(this.i, this.i + 24))
        if (m) {
          this.i += m[0].length
          return new Ref(num)
        }
      }
      return num
    }
    return new Word(word)
  }

  private literal(): Str {
    const s = this.s
    this.i++
    let depth = 1
    const from = this.i
    const out = new Bytes()
    while (this.i < s.length) {
      let c = s.charCodeAt(this.i++)
      if (c === 92) {
        c = s.charCodeAt(this.i++)
        if (c === 110) out.push(10)
        else if (c === 114) out.push(13)
        else if (c === 116) out.push(9)
        else if (c === 98) out.push(8)
        else if (c === 102) out.push(12)
        else if (c === 13) {
          if (s.charCodeAt(this.i) === 10) this.i++
        } else if (c === 10) {
          // a line carried on: nothing
        } else if (c >= 48 && c <= 55) {
          let v = c - 48
          for (let k = 0; k < 2; k++) {
            const d = s.charCodeAt(this.i)
            if (d < 48 || d > 55) break
            v = v * 8 + (d - 48)
            this.i++
          }
          out.push(v & 255)
        } else if (!Number.isNaN(c)) out.push(c & 255)
        continue
      }
      if (c === 40) depth++
      else if (c === 41 && --depth === 0) break
      out.push(c & 255)
    }
    spend(this.budget, (this.i - from) >> 4)
    return new Str(out.done())
  }

  private hex(): Str {
    const s = this.s
    this.i++
    const end = s.indexOf('>', this.i)
    const body = (end < 0 ? s.slice(this.i) : s.slice(this.i, end)).replace(/[^0-9a-fA-F]/g, '')
    spend(this.budget, body.length >> 4)
    this.i = end < 0 ? s.length : end + 1
    return new Str(Buffer.from(body.length % 2 ? `${body}0` : body, 'hex'))
  }

  // After the "ID" of a picture written inside a page's text: its data runs to "EI".
  skipInlineImage(): void {
    const m = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g
    m.lastIndex = this.i
    const hit = m.exec(this.s)
    this.i = hit ? hit.index + hit[0].length : this.s.length
  }
}

// ---- PDF: unpacking a stream ----

const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode'])

function unPredict(data: Buffer, parms: Dict | null): Buffer | null {
  const predictor = Number(parms?.get('Predictor') ?? 1)
  if (!parms || predictor <= 1) return data
  const colors = Number(parms.get('Colors') ?? 1)
  const bpc = Number(parms.get('BitsPerComponent') ?? 8)
  const columns = Number(parms.get('Columns') ?? 1)
  if (!(colors >= 1 && colors <= 32 && [1, 2, 4, 8, 16].includes(bpc) && columns >= 1 && columns <= 1_000_000)) return null
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8))
  const row = Math.ceil((columns * colors * bpc) / 8)
  if (predictor === 2) {
    if (bpc !== 8) return null
    const out = Buffer.from(data)
    for (let r = 0; r + row <= out.length; r += row) for (let x = bpp; x < row; x++) out[r + x] = (out[r + x] + out[r + x - bpp]) & 255
    return out
  }
  const rows = Math.floor(data.length / (row + 1))
  const out = Buffer.alloc(rows * row)
  for (let r = 0; r < rows; r++) {
    const tag = data[r * (row + 1)]
    const src = r * (row + 1) + 1
    const dst = r * row
    for (let x = 0; x < row; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0
      const b = r > 0 ? out[dst - row + x] : 0
      const c = x >= bpp && r > 0 ? out[dst - row + x - bpp] : 0
      let v = data[src + x]
      if (tag === 1) v += a
      else if (tag === 2) v += b
      else if (tag === 3) v += (a + b) >> 1
      else if (tag === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      out[dst + x] = v & 255
    }
  }
  return out
}

// LZW as PDF and TIFF write it. The table has at most 4,096 entries, as the format says, and each is kept as a link
// to a shorter one plus one byte (review 3, MF-1: an entry kept as a whole copy cost 45 bytes of memory for every
// byte unpacked); the output is one buffer that never passes `max`.
function lzw(data: Buffer, early: boolean, max: number): Buffer | null {
  const SIZE = 4096
  const prefix = new Int32Array(SIZE)
  const last = new Uint8Array(SIZE)
  const first = new Uint8Array(SIZE)
  const length = new Int32Array(SIZE)
  for (let i = 0; i < 256; i++) {
    prefix[i] = -1
    last[i] = i
    first[i] = i
    length[i] = 1
  }
  let next = 258
  let out = Buffer.allocUnsafe(Math.min(Math.max(max, 1), Math.max(4096, data.length * 4)))
  let n = 0
  const room = (more: number): boolean => {
    if (n + more > max) return false
    if (n + more > out.length) {
      const bigger = Buffer.allocUnsafe(Math.min(Math.max(max, 1), Math.max(out.length * 2, n + more)))
      out.copy(bigger, 0, 0, n)
      out = bigger
    }
    return true
  }
  let bits = 9
  let acc = 0
  let have = 0
  let prev = -1
  for (let i = 0; i < data.length; i++) {
    acc = (acc << 8) | data[i]
    have += 8
    while (have >= bits) {
      const code = (acc >> (have - bits)) & ((1 << bits) - 1)
      have -= bits
      acc &= (1 << have) - 1
      if (code === 256) {
        next = 258
        bits = 9
        prev = -1
        continue
      }
      if (code === 257) return Buffer.from(out.subarray(0, n))
      let len: number
      if (code < next) {
        len = length[code]
        if (!room(len)) return null
        for (let c = code, k = n + len - 1; c >= 0; c = prefix[c]) out[k--] = last[c]
      } else if (code === next && prev >= 0) {
        // The entry being made right now: the one before it, then that one's first byte again.
        len = length[prev] + 1
        if (!room(len)) return null
        for (let c = prev, k = n + len - 2; c >= 0; c = prefix[c]) out[k--] = last[c]
        out[n + len - 1] = first[prev]
      } else return null
      const head = out[n]
      n += len
      if (prev >= 0 && next < SIZE) {
        prefix[next] = prev
        last[next] = head
        first[next] = first[prev]
        length[next] = length[prev] + 1
        next++
      }
      prev = code < SIZE ? code : -1
      const size = next + (early ? 1 : 0)
      if (size >= 2048) bits = 12
      else if (size >= 1024) bits = 11
      else if (size >= 512) bits = 10
    }
  }
  return Buffer.from(out.subarray(0, n))
}

function ascii85(data: Buffer): Buffer | null {
  const out = new Bytes(Math.min(data.length, 1 << 20))
  let group: number[] = []
  for (let i = 0; i < data.length; i++) {
    const c = data[i]
    if (isWs(c)) continue
    if (c === 0x7e) break // ~>
    if (c === 0x7a && !group.length) {
      for (let k = 0; k < 4; k++) out.push(0)
      continue
    }
    if (c < 0x21 || c > 0x75) return null
    group.push(c - 0x21)
    if (group.length === 5) {
      let v = 0
      for (const g of group) v = v * 85 + g
      out.push((v >>> 24) & 255)
      out.push((v >>> 16) & 255)
      out.push((v >>> 8) & 255)
      out.push(v & 255)
      group = []
    }
  }
  if (group.length === 1) return null
  if (group.length) {
    const len = group.length
    while (group.length < 5) group.push(84)
    let v = 0
    for (const g of group) v = v * 85 + g
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
    for (let k = 0; k < len - 1; k++) out.push(bytes[k])
  }
  return out.done()
}

function asciiHex(data: Buffer): Buffer {
  const s = data.toString('latin1')
  const end = s.indexOf('>')
  const body = (end < 0 ? s : s.slice(0, end)).replace(/[^0-9a-fA-F]/g, '')
  return Buffer.from(body.length % 2 ? `${body}0` : body, 'hex')
}

function runLength(data: Buffer, max: number): Buffer | null {
  const out: Buffer[] = []
  let size = 0
  for (let i = 0; i < data.length; ) {
    const len = data[i++]
    if (len === 128) break
    const part = len < 128 ? data.subarray(i, i + len + 1) : Buffer.alloc(257 - len, data[i] ?? 0)
    i += len < 128 ? len + 1 : 1
    size += part.length
    if (size > max) return null
    out.push(part)
  }
  return Buffer.concat(out)
}

type Unpacked = { kind: 'data'; data: Buffer } | { kind: 'image' } | { kind: 'unread' } | { kind: 'over' }

// ---- PDF: fonts ----

const GLYPH: Record<string, string> = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'", quoteright: "'", quoteleft: "'", parenleft: '(', parenright: ')',
  asterisk: '*', plus: '+', comma: ',', hyphen: '-', minus: '-', period: '.', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', ff: 'ff', fi: 'fi', fl: 'fl', ffi: 'ffi', ffl: 'ffl', endash: '-', emdash: '-', quotedblleft: '"', quotedblright: '"', nbspace: ' ',
  nonbreakingspace: ' ', sfthyphen: '-', periodcentered: '.', bullet: '*', fraction: '/', quotesinglbase: "'", quotedblbase: '"', circumflex: '^', tilde: '~', dotlessi: 'i', visiblespace: ' '
}

// The letter a glyph's name stands for; null when the name says nothing (g12, cid45, glyph7).
function glyphChar(name: string): string | null {
  if (name === '.notdef') return ''
  if (Object.hasOwn(GLYPH, name)) return GLYPH[name]
  if (/^[A-Za-z]$/.test(name)) return name
  let m = /^uni((?:[0-9A-F]{4})+)$/.exec(name)
  if (m) return (m[1].match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join('')
  m = /^u([0-9A-F]{4,6})$/.exec(name)
  if (m) return String.fromCodePoint(Math.min(0x10ffff, parseInt(m[1], 16)))
  const base = name.replace(/\.[a-z0-9]+$/i, '') // a.sc, one.oldstyle
  if (base !== name) return glyphChar(base)
  // A name made of letters only is one of the standard names for a letter with a mark or a sign (Adieresis,
  // eacute, section): never part of a key or a password written in plain letters and digits.
  if (/^[A-Za-z]{2,40}$/.test(name)) return '�'
  return null
}

interface FontMap {
  // The text of a string shown in this font; `gaps` goes up by one for every code no letter is known for.
  decode(b: Buffer, count: { gaps: number }): string
}

const utf16be = (hex: string): string => {
  let out = ''
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16))
  return out
}

// A range of codes that stand for letters in a row: kept as it is written and looked up (review 3, MF-1: spread out
// into one entry a code, a table of a few hundred bytes cost 80 MB, for each font that used it).
interface CMapRange {
  len: number
  lo: number
  hi: number
  head: string // the letters every code of the range starts with
  last: number // the last letter of the range's first code: one more for each code after it
}
interface CMap {
  spaces: { len: number; lo: number; hi: number }[]
  map: Map<number, string> // len * 2^32 + code -> text
  ranges: CMapRange[] // by len, then lo
  clash: boolean // two of its lines say different letters for one code: a reader can't tell which a viewer shows
}

const CMAP_ENTRIES = 400_000 // the codes and ranges one table may name; a table with more is not used

// What lies between each `begin` and the `end` after it, found with indexOf: a `begin` with no `end` is left out.
function sections(text: string, begin: string, end: string): string[] {
  const out: string[] = []
  for (let at = 0; ; ) {
    const a = text.indexOf(begin, at)
    if (a < 0) break
    const b = text.indexOf(end, a + begin.length)
    if (b < 0) break
    out.push(text.slice(a + begin.length, b))
    at = b + end.length
  }
  return out
}

// The pieces of one section: the hex digits of each <…>, and "[" and "]".
function cmapTokens(text: string, budget: Budget | null): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 91) out.push('[')
    else if (c === 93) out.push(']')
    else if (c === 60) {
      const end = text.indexOf('>', i + 1)
      if (end < 0) break
      spend(budget, 1 + ((end - i) >> 6))
      out.push(text.slice(i + 1, end).replace(/[^0-9a-fA-F]/g, ''))
      i = end
    }
  }
  return out
}

// null: the table names more codes than CMAP_ENTRIES.
function parseCMap(text: string, budget: Budget | null): CMap | null {
  const cm: CMap = { spaces: [], map: new Map(), ranges: [], clash: false }
  const key = (len: number, code: number): number => len * 4294967296 + code
  const mark = (t: string): boolean => t === '[' || t === ']'
  const src = (t: string): boolean => !mark(t) && t.length >= 2 && t.length <= 8 && t.length % 2 === 0
  let entries = 0
  const more = (): boolean => {
    spend(budget, 1)
    return ++entries <= CMAP_ENTRIES
  }
  const set = (k: number, text: string): void => {
    const had = cm.map.get(k)
    if (had !== undefined && had !== text) cm.clash = true
    cm.map.set(k, text)
  }
  for (const sec of sections(text, 'begincodespacerange', 'endcodespacerange')) {
    const t = cmapTokens(sec, budget)
    for (let i = 0; i + 1 < t.length; i += 2) {
      if (!src(t[i]) || t[i].length !== t[i + 1].length) continue
      if (!more()) return null
      cm.spaces.push({ len: t[i].length / 2, lo: parseInt(t[i], 16), hi: parseInt(t[i + 1], 16) })
    }
  }
  for (const sec of sections(text, 'beginbfchar', 'endbfchar')) {
    const t = cmapTokens(sec, budget)
    for (let i = 0; i + 1 < t.length; i += 2) {
      if (!src(t[i]) || mark(t[i + 1])) continue
      if (!more()) return null
      set(key(t[i].length / 2, parseInt(t[i], 16)), utf16be(t[i + 1]))
    }
  }
  for (const sec of sections(text, 'beginbfrange', 'endbfrange')) {
    const t = cmapTokens(sec, budget)
    for (let i = 0; i + 2 < t.length; ) {
      if (mark(t[i]) || mark(t[i + 1])) {
        i++
        continue
      }
      const lo = parseInt(t[i], 16)
      const hi = parseInt(t[i + 1], 16)
      const ok = src(t[i]) && hi >= lo
      const len = t[i].length / 2
      if (t[i + 2] === '[') {
        // One piece of text for each code, written out.
        let j = i + 3
        for (let c = lo; j < t.length && t[j] !== ']'; j++) {
          if (!ok || c > hi || mark(t[j])) continue
          if (!more()) return null
          set(key(len, c++), utf16be(t[j]))
        }
        i = j + 1
        continue
      }
      const first = mark(t[i + 2]) ? '' : utf16be(t[i + 2])
      if (ok && first) {
        if (!more()) return null
        cm.ranges.push({ len, lo, hi, head: first.slice(0, -1), last: first.charCodeAt(first.length - 1) })
      }
      i += 3
    }
  }
  cm.ranges.sort((a, b) => a.len - b.len || a.lo - b.lo)
  // Ranges that overlap, or a single code that a range also names with other letters: the table disagrees with itself.
  for (let i = 1; i < cm.ranges.length; i++) if (cm.ranges[i].len === cm.ranges[i - 1].len && cm.ranges[i].lo <= cm.ranges[i - 1].hi) cm.clash = true
  if (cm.ranges.length && !cm.clash)
    for (const [k, text] of cm.map) {
      spend(budget, 1)
      const hit = inRange(cm, Math.floor(k / 4294967296), k % 4294967296)
      if (hit !== undefined && hit !== text) {
        cm.clash = true
        break
      }
    }
  return cm
}

// The letters a range gives a code; undefined when no range names it.
function inRange(cm: CMap, len: number, code: number): string | undefined {
  const r = cm.ranges
  let lo = 0
  let hi = r.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const x = r[mid]
    if (x.len < len || (x.len === len && x.hi < code)) lo = mid + 1
    else if (x.len > len || x.lo > code) hi = mid - 1
    else return x.head + String.fromCharCode((x.last + (code - x.lo)) & 0xffff)
  }
  return undefined
}

// ---- PDF: the whole file ----

interface Obj {
  n: number
  value: unknown
  stream: { start: number; end: number } | null
}

// What one page or form shows: how many letters and digits, how many pictures it draws, how many strokes of plain
// drawing, and the forms it draws (their content counts with it).
interface Seen {
  letters: number
  images: number
  paths: number
  forms: Obj[]
}

const SPACE_GAP = -160 // a move this far back between two pieces of a line (thousandths of the letter size) is a space
const MAX_FILTERS = 8 // the ways one stream may be packed, one inside the other
// A page that draws a picture and shows fewer letters and digits than this is a picture (a scan, a screenshot); so is
// a page with next to no letters that is drawn out of this many strokes (text turned into shapes).
export const PICTURE_PAGE_LETTERS = 100
const SHAPES_PAGE_LETTERS = 20
const SHAPES_PAGE_STROKES = 200
const PICTURE_WHY = 'it holds pages that are pictures, which Evani.App can’t read'

export function pdfText(buf: Buffer, budget: Budget): DocText {
  const out = blank()
  const s = buf.toString('latin1')
  const table = new Map<number, Obj>()
  const all: Obj[] = []
  let unread = ''
  const cant = (why: string): void => {
    unread ||= why
  }

  const resolve = (v: unknown, hops = 0): unknown => (v instanceof Ref && hops < 8 ? resolve(table.get(v.n)?.value, hops + 1) : v)
  const dictOf = (v: unknown): Dict | null => {
    const r = resolve(v)
    return r instanceof Map ? (r as Dict) : null
  }
  const nameOf = (v: unknown): string => {
    const r = resolve(v)
    return r instanceof Name ? r.v : ''
  }
  const objOf = (v: unknown): Obj | null => (v instanceof Ref ? (table.get(v.n) ?? null) : null)

  function unpack(o: Obj): Unpacked {
    if (!o.stream || !(o.value instanceof Map)) return { kind: 'unread' }
    const d = o.value as Dict
    let data: Buffer = buf.subarray(o.stream.start, o.stream.end)
    const f = resolve(d.get('Filter') ?? d.get('F'))
    const filters = (Array.isArray(f) ? f : f === undefined || f === null ? [] : [f]).map((x) => nameOf(x))
    const p = resolve(d.get('DecodeParms') ?? d.get('DP'))
    const parms = (Array.isArray(p) ? p : [p]).map((x) => dictOf(x))
    if (filters.some((x) => IMAGE_FILTERS.has(x))) return { kind: 'image' }
    if (filters.length > MAX_FILTERS) return { kind: 'unread' }
    if (--budget.parts < 0) return { kind: 'over' }
    if (!filters.length) {
      budget.bytes -= data.length
      if (budget.bytes < 0) return { kind: 'over' }
    }
    for (let i = 0; i < filters.length; i++) {
      spend(budget, 1 + (data.length >> 10))
      const room = Math.max(1, budget.bytes)
      let next: Buffer | null
      switch (filters[i]) {
        case 'FlateDecode':
        case 'Fl':
          try {
            next = zlib.inflateSync(data, { maxOutputLength: room, finishFlush: zlib.constants.Z_SYNC_FLUSH })
          } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') return { kind: 'over' }
            try {
              next = zlib.inflateRawSync(data, { maxOutputLength: room, finishFlush: zlib.constants.Z_SYNC_FLUSH })
            } catch {
              next = null
            }
          }
          if (next) next = unPredict(next, parms[i] ?? null)
          break
        case 'LZWDecode':
        case 'LZW':
          next = lzw(data, Number(parms[i]?.get('EarlyChange') ?? 1) !== 0, room)
          if (next) next = unPredict(next, parms[i] ?? null)
          break
        case 'ASCII85Decode':
        case 'A85':
          next = ascii85(data)
          break
        case 'ASCIIHexDecode':
        case 'AHx':
          next = asciiHex(data)
          break
        case 'RunLengthDecode':
        case 'RL':
          next = runLength(data, room)
          break
        default:
          next = null // Crypt, or a filter this reader doesn't know
      }
      if (!next) return { kind: 'unread' }
      // Every step's output counts, not only the last one's.
      budget.bytes -= next.length
      if (budget.bytes < 0) return { kind: 'over' }
      data = next
    }
    return { kind: 'data', data }
  }

  // 1. Every object in the file, in the order it is written (a later one with the same number replaces an earlier
  //    one, as a saved change does), and the objects packed inside object streams.
  const OBJ = /(?<![0-9A-Za-z.+-])(\d{1,10})[\0\t\n\f\r ]+(\d{1,5})[\0\t\n\f\r ]+obj(?![A-Za-z0-9])/g
  const lex = new Lex(s, budget)
  // A stream's length may be kept in an object of its own, written after it: those are found in one pass.
  let numbers: Map<number, number> | null = null
  const directLength = (v: unknown): number | null => {
    if (typeof v === 'number') return v
    if (!(v instanceof Ref)) return null
    if (!numbers) {
      numbers = new Map()
      for (const m of s.matchAll(/(?<![0-9A-Za-z.+-])(\d{1,10})[\0\t\n\f\r ]+\d{1,5}[\0\t\n\f\r ]+obj[\0\t\n\f\r ]+(\d{1,12})[\0\t\n\f\r ]+endobj/g)) numbers.set(Number(m[1]), Number(m[2]))
    }
    return numbers.get(v.n) ?? null
  }
  let found = 0
  for (let m = OBJ.exec(s); m; m = OBJ.exec(s)) {
    if (++found > 2_000_000) break
    lex.i = OBJ.lastIndex
    const value = lex.value()
    if (value === END) break
    const o: Obj = { n: Number(m[1]), value, stream: null }
    lex.skip()
    if (value instanceof Map && s.startsWith('stream', lex.i)) {
      let start = lex.i + 6
      if (s.charCodeAt(start) === 13) start++
      if (s.charCodeAt(start) === 10) start++
      let end = -1
      const len = directLength((value as Dict).get('Length'))
      if (len !== null && len >= 0 && start + len <= s.length) {
        let after = start + len
        while (after < s.length && isWs(s.charCodeAt(after))) after++
        if (s.startsWith('endstream', after)) end = start + len
      }
      if (end < 0) {
        const at = s.indexOf('endstream', start)
        end = at < 0 ? s.length : at
        if (at > start && s.charCodeAt(end - 1) === 10) end--
        if (at > start && s.charCodeAt(end - 1) === 13) end--
      }
      o.stream = { start, end: Math.max(start, end) }
      const tail = s.indexOf('endstream', o.stream.end)
      OBJ.lastIndex = tail < 0 ? s.length : tail + 9
    } else OBJ.lastIndex = lex.i
    table.set(o.n, o)
    all.push(o)
    if (o.stream && value instanceof Map && (value as Dict).get('Type') instanceof Name && ((value as Dict).get('Type') as Name).v === 'ObjStm') {
      const u = unpack(o)
      if (u.kind === 'over') return { ...out, over: true }
      if (u.kind !== 'data') {
        cant('part of it is packed in a way Evani.App can’t open')
        continue
      }
      out.raw.push(u.data)
      const text = u.data.toString('latin1')
      const count = Math.min(Math.max(0, Number((value as Dict).get('N') ?? 0) || 0), 100_000)
      const first = Number((value as Dict).get('First') ?? 0) || 0
      // The list at its start: each object's number and where it begins.
      const index = new Lex(first > 0 ? text.slice(0, first) : text, budget)
      const head: number[] = []
      for (let k = 0; k < count * 2; k++) {
        const v = index.value()
        if (typeof v !== 'number') break
        head.push(v)
      }
      // Each object is read once, from its own start to the next one's start (review 3, MF-1: a list that named one
      // spot 100,000 times had it parsed, and kept, 100,000 times). The starts must go up, as the format says.
      let inOrder = first >= 0 && head.every((x) => Number.isSafeInteger(x) && x >= 0)
      for (let k = 3; k < head.length; k += 2) if (head[k] <= head[k - 2]) inOrder = false
      if (!inOrder) {
        cant('part of it is packed in a way Evani.App can’t open')
        continue
      }
      for (let k = 0; k + 1 < head.length; k += 2) {
        const from = first + head[k + 1]
        if (from >= text.length) break
        const to = k + 3 < head.length ? Math.min(text.length, first + head[k + 3]) : text.length
        const v = new Lex(text.slice(from, to), budget).value()
        if (v === END) continue
        const packed: Obj = { n: head[k], value: v, stream: null }
        table.set(packed.n, packed)
        all.push(packed)
      }
    }
  }
  if (!all.length) cant('its parts couldn’t be found')

  // 2. What each stream is for.
  const fontFiles = new Set<Obj>()
  const cmaps = new Set<Obj>()
  const attached = new Set<Obj>()
  const strings: string[] = []
  const pdfString = (b: Buffer): string => {
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))).swap16().toString('utf16le')
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2, 2 + ((b.length - 2) & ~1)).toString('utf16le')
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString('utf8')
    return b.toString('latin1')
  }
  const walk = (v: unknown, depth: number): void => {
    if (depth > MAX_NEST) return
    spend(budget, 1)
    if (v instanceof Str) {
      if (v.b.length >= 4) strings.push(pdfString(v.b))
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v instanceof Map)
      for (const [k, x] of v as Dict) {
        if (k === 'FontFile' || k === 'FontFile2' || k === 'FontFile3') {
          const o = objOf(x)
          if (o) fontFiles.add(o)
        } else if (k === 'ToUnicode') {
          const o = objOf(x)
          if (o) cmaps.add(o)
        } else if (k === 'EF' && dictOf(x)) {
          for (const f of dictOf(x)!.values()) {
            const o = objOf(f)
            if (o) attached.add(o)
          }
        }
        walk(x, depth + 1)
      }
  }
  for (const o of all) walk(o.value, 0)
  if (strings.length) {
    out.spaced.push(strings.join('\n'))
    out.tight.push(strings.join('\n'))
  }

  // Pictures big enough to show something: by the size they say they have, or by how much data they carry.
  const pictures = new Set<Obj>()
  for (const o of all) {
    if (!o.stream || !(o.value instanceof Map) || nameOf((o.value as Dict).get('Subtype')) !== 'Image') continue
    const d = o.value as Dict
    const area = (Number(resolve(d.get('Width'))) || 0) * (Number(resolve(d.get('Height'))) || 0)
    if (area >= 10_000 || o.stream.end - o.stream.start >= 1024) pictures.add(o)
  }

  const unpackedOf = new Map<Obj, Buffer | null>()
  let over = false
  const dataOf = (o: Obj): Buffer | null => {
    if (unpackedOf.has(o)) return unpackedOf.get(o)!
    const u = unpack(o)
    if (u.kind === 'over') over = true
    if (u.kind === 'unread') cant('part of it is packed in a way Evani.App can’t open')
    const data = u.kind === 'data' ? u.data : null
    unpackedOf.set(o, data)
    return data
  }
  // An unpacked part is scanned once, however many pages point at it.
  const rawSeen = new Set<Buffer>(out.raw)
  const raw = (data: Buffer): void => {
    if (rawSeen.has(data)) return
    rawSeen.add(data)
    out.raw.push(data)
  }

  // 3. Fonts: how the codes in a string become letters.
  const fontMaps = new Map<Dict, FontMap>()
  const none: FontMap = {
    decode: (b, count) => {
      count.gaps += b.length
      return b.toString('latin1')
    }
  }
  // Each letter table is read once, however many fonts use it.
  const tables = new Map<Obj, CMap | null>()
  const tableOf = (o: Obj): CMap | null => {
    if (tables.has(o)) return tables.get(o)!
    const data = dataOf(o)
    let cm: CMap | null = null
    if (data) {
      cm = parseCMap(data.toString('latin1'), budget)
      if (!cm) cant('one of its letter tables is too big to use')
      else if (cm.clash) {
        cant('one of its letter tables says two things for one code')
        cm = null
      }
    }
    tables.set(o, cm)
    return cm
  }
  function fontMap(f: Dict): FontMap {
    const had = fontMaps.get(f)
    if (had) return had
    const made = makeFont(f)
    fontMaps.set(f, made)
    return made
  }
  function makeFont(f: Dict): FontMap {
    spend(budget, 300)
    const subtype = nameOf(f.get('Subtype'))
    const composite = subtype === 'Type0'
    // The letters each one-byte code stands for, for a font that isn't composite; null: nothing is known for it.
    let simple: (string | null)[] | null = null
    if (!composite) {
      const latin = Array.from({ length: 256 }, (_x, i) => String.fromCharCode(i))
      const enc = resolve(f.get('Encoding'))
      const descriptor = dictOf(f.get('FontDescriptor'))
      const flags = Number(resolve(descriptor?.get('Flags')) ?? 0)
      const baseFont = nameOf(f.get('BaseFont')).replace(/^[A-Z]{6}\+/, '')
      if (enc instanceof Name) simple = enc.v === 'MacExpertEncoding' ? null : latin
      else if (enc instanceof Map) {
        const base = nameOf((enc as Dict).get('BaseEncoding'))
        // Without a base encoding a symbolic font starts from its own, which this reader doesn't know: only the
        // codes the list names are known.
        simple = base || !(flags & 4) || subtype === 'Type3' ? (subtype === 'Type3' ? latin.map(() => null) : latin) : latin.map(() => null)
        const diff = resolve((enc as Dict).get('Differences'))
        let code = 0
        if (Array.isArray(diff))
          for (const x of diff) {
            const v = resolve(x)
            if (typeof v === 'number') code = v
            else if (v instanceof Name && code >= 0 && code < 256) simple[code++] = glyphChar(v.v)
          }
      } else if (/^(Symbol|ZapfDingbats)$/.test(baseFont)) simple = null
      else if (!descriptor || flags & 32 || !(flags & 4)) simple = latin // one of the 14 standard fonts, or a font of ordinary letters
      else {
        // A symbolic Type 1 font with its own encoding (TeX's fonts): the font program says it in plain text.
        const file = objOf(descriptor.get('FontFile'))
        const program = file?.stream ? dataOf(file) : null
        const head = program ? program.subarray(0, 65_536).toString('latin1') : ''
        if (/\/Encoding\s{1,64}StandardEncoding\s{1,64}def/.test(head)) simple = latin
        else {
          const puts = [...head.matchAll(/dup\s{1,64}(\d{1,3})\s{0,64}\/([^\s/]{1,64})\s{1,64}put/g)]
          if (puts.length) {
            simple = latin.map(() => null)
            for (const p of puts) if (Number(p[1]) < 256) simple[Number(p[1])] = glyphChar(p[2])
          }
        }
      }
    }
    const tu = objOf(f.get('ToUnicode'))
    const cmap = tu?.stream ? tableOf(tu) : null
    if (cmap && (cmap.map.size || cmap.ranges.length)) {
      const lens = cmap.spaces.length ? [...new Set(cmap.spaces.map((x) => x.len))].sort((a, b) => a - b) : [composite ? 2 : 1]
      const spaces = cmap.spaces
      const map = cmap.map
      return {
        decode: (b, count) => {
          const parts: string[] = []
          for (let i = 0; i < b.length; ) {
            let took = 0
            for (const len of lens) {
              if (i + len > b.length) continue
              let code = 0
              for (let k = 0; k < len; k++) code = code * 256 + b[i + k]
              if (spaces.length && !spaces.some((x) => x.len === len && code >= x.lo && code <= x.hi)) continue
              const hit = map.get(len * 4294967296 + code) ?? inRange(cmap, len, code)
              if (hit !== undefined) parts.push(hit)
              else if (simple && len === 1 && simple[code] !== null) parts.push(simple[code]!)
              else {
                count.gaps++
                parts.push('�')
              }
              took = len
              break
            }
            if (!took) {
              count.gaps++
              took = 1
            }
            i += took
          }
          return parts.join('')
        }
      }
    }
    if (composite) {
      // Codes that are UTF-16 already (the UniXXX-UTF16 and -UCS2 encodings); any other needs a table.
      if (/^Uni.+-(UCS2|UTF16)-[HV]$/.test(nameOf(f.get('Encoding')))) return { decode: (b) => Buffer.from(b.subarray(0, b.length & ~1)).swap16().toString('utf16le') }
      return none
    }
    if (!simple) return none
    const letters = simple
    return {
      decode: (b, count) => {
        const parts: string[] = []
        for (const c of b) {
          const ch = letters[c]
          if (ch === null) {
            count.gaps++
            parts.push('�')
          } else parts.push(ch)
        }
        return parts.join('')
      }
    }
  }

  // Every font a name stands for anywhere in the file: for text whose own page can't be found. The same for the
  // pictures and forms a name stands for.
  const byName = new Map<string, Set<Dict>>()
  const drawnByName = new Map<string, Set<Obj>>()
  const fontsOf = (resources: unknown): Map<string, Dict> => {
    const fonts = new Map<string, Dict>()
    const list = dictOf(dictOf(resources)?.get('Font'))
    if (list)
      for (const [k, v] of list) {
        const d = dictOf(v)
        if (d) fonts.set(k, d)
      }
    return fonts
  }
  const drawnOf = (resources: unknown): Map<string, Obj> => {
    const drawn = new Map<string, Obj>()
    const list = dictOf(dictOf(resources)?.get('XObject'))
    if (list)
      for (const [k, v] of list) {
        const o = objOf(v)
        if (o) drawn.set(k, o)
      }
    return drawn
  }
  interface Unit {
    streams: Obj[]
    fonts: Map<string, Dict>
    drawn: Map<string, Obj>
    page: boolean
  }
  const units: Unit[] = []
  const owned = new Set<Obj>()
  for (const o of all) {
    if (!(o.value instanceof Map)) continue
    spend(budget, 1)
    const d = o.value as Dict
    let res: unknown = d.get('Resources')
    // A page takes its resources from the pages above it when it has none of its own.
    for (let up = dictOf(d.get('Parent')), hops = 0; !res && up && hops < 32; up = dictOf(up.get('Parent')), hops++) res = up.get('Resources')
    const fonts = fontsOf(res)
    for (const [k, f] of fonts) {
      const set = byName.get(k) ?? new Set<Dict>()
      set.add(f)
      byName.set(k, set)
    }
    const drawn = drawnOf(res)
    for (const [k, x] of drawn) {
      const set = drawnByName.get(k) ?? new Set<Obj>()
      set.add(x)
      drawnByName.set(k, set)
    }
    if (o.stream) {
      if (d.has('Resources')) {
        units.push({ streams: [o], fonts, drawn, page: false })
        owned.add(o)
      }
      continue
    }
    if (!d.has('Contents')) continue
    const c = d.get('Contents')
    const direct = resolve(c)
    const streams = (Array.isArray(direct) ? direct.map((x) => objOf(x)) : [objOf(c)]).filter((x): x is Obj => !!x?.stream)
    if (streams.length) {
      units.push({ streams, fonts, drawn, page: true })
      for (const x of streams) owned.add(x)
    }
  }

  // 4. The text operators of one page or form, and what else it draws.
  const count = { gaps: 0 }
  const isLetter = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c > 0xa0 && c !== 0xfffd)
  function show(text: string, fonts: (name: string) => FontMap, drawn: (name: string) => Obj[]): Seen {
    const lx = new Lex(text, budget)
    const seen: Seen = { letters: 0, images: 0, paths: 0, forms: [] }
    const spaced: string[] = []
    const tight: string[] = []
    let font: FontMap = none
    let lastY: unknown = null
    let stack: unknown[] = []
    const put = (v: unknown): void => {
      if (!(v instanceof Str)) return
      const t = font.decode(v.b, count)
      // The text read out counts against what the file may unpack to (twice: it is kept both ways).
      take(budget, t.length * 2)
      for (let i = 0; i < t.length; i++) if (isLetter(t.charCodeAt(i))) seen.letters++
      spaced.push(t)
      tight.push(t)
    }
    for (;;) {
      const v = lx.value()
      if (v === END) break
      if (!(v instanceof Word)) {
        if (stack.length < 64) stack.push(v)
        continue
      }
      const top = stack[stack.length - 1]
      switch (v.k) {
        case 'Tf': {
          const name = stack[stack.length - 2]
          font = name instanceof Name ? fonts(name.v) : none
          break
        }
        case 'Tj':
          put(top)
          break
        case "'":
        case '"':
          spaced.push('\n')
          put(top)
          break
        case 'TJ':
          if (Array.isArray(top))
            for (const x of top) {
              if (typeof x === 'number') {
                if (x <= SPACE_GAP) spaced.push(' ')
              } else put(x)
            }
          break
        case 'Td':
        case 'TD':
          if (top !== 0) spaced.push('\n')
          break
        case 'Tm':
          spaced.push(lastY !== null && top === lastY ? ' ' : '\n')
          lastY = top
          break
        case 'T*':
        case 'ET':
          spaced.push('\n')
          break
        case 'BT':
          lastY = null
          break
        case 'ID': {
          // A picture written inside the page's own text.
          const from = lx.i
          lx.skipInlineImage()
          if (lx.i - from >= 512) seen.images++
          break
        }
        case 'Do':
          // A picture or a form drawn by name.
          if (top instanceof Name)
            for (const x of drawn(top.v)) {
              if (pictures.has(x)) seen.images++
              else if (x.stream && x.value instanceof Map && nameOf((x.value as Dict).get('Subtype')) !== 'Image') seen.forms.push(x)
            }
          break
        case 'm':
        case 'l':
        case 'c':
        case 'v':
        case 'y':
        case 're':
          seen.paths++
          break
      }
      stack = []
    }
    const whole = tight.join('')
    if (whole.trim()) {
      out.spaced.push(spaced.join(''))
      out.tight.push(whole)
    }
    return seen
  }
  const anyFont = (name: string): FontMap => {
    const set = byName.get(name)
    return set && set.size === 1 ? fontMap([...set][0]) : none
  }
  const anyDrawn = (name: string): Obj[] => [...(drawnByName.get(name) ?? [])]
  // A stream nothing points at as a page is read as one when it is written like one: plain operators, some of
  // which show text.
  const SHOWS = /[\s\]>)](?:Tj|TJ)(?:$|[\s[<(/])/
  const pageLike = (text: string): boolean => {
    const head = text.slice(0, 2048)
    let plain = 0
    for (let i = 0; i < head.length; i++) {
      const c = head.charCodeAt(i)
      if ((c >= 32 && c < 127) || c === 9 || c === 10 || c === 13) plain++
    }
    return plain >= head.length * 0.9 && SHOWS.test(text)
  }

  const seenOf = new Map<Unit, Seen>()
  const formSeen = new Map<Obj, Seen>()
  let letters = 0
  for (const u of units) {
    const parts: string[] = []
    for (const o of u.streams) {
      const data = dataOf(o)
      if (data) {
        raw(data)
        parts.push(data.toString('latin1'))
      }
    }
    if (!parts.length) continue
    const seen = show(
      parts.join('\n'),
      (name) => (u.fonts.has(name) ? fontMap(u.fonts.get(name)!) : anyFont(name)),
      (name) => (u.drawn.has(name) ? [u.drawn.get(name)!] : anyDrawn(name))
    )
    letters += seen.letters
    seenOf.set(u, seen)
    if (!u.page) formSeen.set(u.streams[0], seen)
  }

  // 5. Every other stream: a picture and a font's program hold no text; an attached file is handed back whole; XML
  //    is read as XML; anything that shows text (a page left behind by an earlier save, a pattern) is read too.
  for (const o of all) {
    if (!o.stream || owned.has(o) || !(o.value instanceof Map)) continue
    const d = o.value as Dict
    const type = nameOf(d.get('Type'))
    const subtype = nameOf(d.get('Subtype'))
    if (type === 'ObjStm' || type === 'XRef' || subtype === 'Image' || fontFiles.has(o) || cmaps.has(o)) continue
    const data = dataOf(o)
    if (over) break
    if (!data) continue
    if (type === 'EmbeddedFile' || attached.has(o)) {
      out.inner.push(data)
      continue
    }
    raw(data)
    if (looksXml(data)) {
      const x = xmlText(data, budget)
      take(budget, x.spaced.length + x.tight.length)
      out.spaced.push(x.spaced)
      out.tight.push(x.tight)
      continue
    }
    const text = data.toString('latin1')
    if (pageLike(text)) letters += show(text, anyFont, anyDrawn).letters
  }
  if (over) return { ...out, over: true }
  if (count.gaps) cant('some of its text is kept as glyph numbers with no table that says which letters they are')

  // 6. Pages that are pictures (review 3, MF-3). A page counts with the forms it draws; a page that draws a picture
  //    and shows next to no text is a scan or a screenshot, which this reader can't read. So is a file with pictures
  //    and next to no text anywhere, whatever its pages point at.
  const sum = (seen: Seen, depth: number, done: Set<Obj>): { letters: number; images: number; paths: number } => {
    const t = { letters: seen.letters, images: seen.images, paths: seen.paths }
    if (depth < 8)
      for (const f of seen.forms) {
        if (done.has(f)) continue
        done.add(f)
        spend(budget, 1)
        const inner = formSeen.get(f)
        if (!inner) continue
        const more = sum(inner, depth + 1, done)
        t.letters += more.letters
        t.images += more.images
        t.paths += more.paths
      }
    return t
  }
  for (const u of units) {
    if (!u.page) continue
    const seen = seenOf.get(u)
    if (!seen) continue
    const t = sum(seen, 0, new Set())
    if ((t.images > 0 && t.letters < PICTURE_PAGE_LETTERS) || (t.images === 0 && t.letters < SHAPES_PAGE_LETTERS && t.paths >= SHAPES_PAGE_STROKES)) out.pictures = PICTURE_WHY
  }
  if (pictures.size && letters < PICTURE_PAGE_LETTERS) out.pictures = PICTURE_WHY
  out.unread = unread
  return out
}
