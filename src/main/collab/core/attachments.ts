// Files attached to a group chat message: what a received name may be, what the file really is, and whether opening it
// needs a warning first. Nothing here touches the disk or runs anything. Pure. tests/collabAttachments.test.mjs.
//
// A name comes from someone else, so it is never used as it came: cleanAttachmentName gives the one name this PC ever
// shows, saves or opens it under. The content lives under its hash (share/attachments.ts), never under this name.
// What a file "is" comes from its bytes where they are known (magicOf), the name only when they aren't.

import { formatBytes } from '../../../shared/byteSize'
import { COLLAB_ATTACH } from '../../../shared/collab'
import { MACRO_EXTENSIONS, PAGE_EXTENSIONS, RISKY_EXTENSIONS } from '../../../shared/mailScamData'
import { stripHidden } from './injection'
import { BLOCKED_EXT, checkSharedPath, EXPECTED_MAGIC, magicOf, RUNNABLE_MAGIC } from './scan'

export interface RoomAttachment {
  name: string
  size: number
  hash: string // sha-256 of the content, hex
}

const NAME_CHARS = 120
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)/i

// The file's name without folders, tricks or anything Windows would change, its real ending kept and visible:
//   ..\..\evil.exe → evil.exe; a.txt:stream → a.txt_stream; "con.txt" → "_con.txt"; a right-to-left override, zero-width
//   characters and control characters go, and so do the spaces that push an ending out of sight.
// Asking again gives the same answer, so a peer's name can be checked by cleaning it.
export function cleanAttachmentName(raw: unknown): string {
  let s = typeof raw === 'string' ? raw.slice(0, 4000) : ''
  s = stripHidden(s).text.normalize('NFKC') // NFKC first: a fullwidth "／" or "．" becomes the real character it looks like
  s = s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
  s = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1)
  s = s.replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').replace(/ \./g, '.')
  s = s.replace(/^[ .]+|[ .]+$/g, '')
  if (RESERVED.test(s)) s = `_${s}`
  s = s.replace(/~(\d)/g, '-$1') // not a Windows short name
  const chars = [...s]
  if (chars.length > NAME_CHARS) {
    const end = s.lastIndexOf('.')
    const ending = end > 0 && s.length - end <= 16 ? [...s.slice(end)] : []
    s = [...chars.slice(0, NAME_CHARS - ending.length), ...ending].join('').replace(/ \./g, '.')
  }
  s = s.replace(/^[ .]+|[ .]+$/g, '')
  return s && checkSharedPath(s).ok ? s : 'attachment'
}

// The name in two parts, so a long name can shorten with "…" and its real ending stays in sight.
export function splitAttachmentName(name: string): { stem: string; ext: string } {
  const i = name.lastIndexOf('.')
  return i > 0 && name.length - i <= 16 ? { stem: name.slice(0, i), ext: name.slice(i) } : { stem: name, ext: '' }
}

const endings = (name: string) => name.toLowerCase().split('.').slice(1)
const lastEnding = (name: string) => endings(name).pop() ?? ''

// Run when opened, beyond the lists Mail and the shared folder already keep.
const SCRIPT_EXT = new Set(['py', 'pyw', 'pl', 'rb', 'php', 'mjs', 'cjs', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'app', 'deb', 'rpm', 'run', 'bin', 'wsc', 'psd1', 'ps1xml', 'psc1', 'vb', 'desktop'])
const opensAsCode = (e: string) => BLOCKED_EXT.has(e) || RISKY_EXTENSIONS.has(e) || SCRIPT_EXT.has(e)

const TYPE_WORDS: Record<string, string> = {
  png: 'PNG picture', jpg: 'JPEG picture', jpeg: 'JPEG picture', gif: 'GIF picture', webp: 'WebP picture', bmp: 'BMP picture', ico: 'icon', heic: 'HEIC picture', avif: 'AVIF picture',
  svg: 'SVG drawing', pdf: 'PDF document', doc: 'Word document', docx: 'Word document', xls: 'Excel spreadsheet', xlsx: 'Excel spreadsheet', ppt: 'PowerPoint file', pptx: 'PowerPoint file',
  odt: 'text document', ods: 'spreadsheet', odp: 'presentation', rtf: 'text document', txt: 'text file', md: 'text file', log: 'text file', csv: 'CSV spreadsheet', json: 'JSON file', xml: 'XML file',
  zip: 'ZIP archive', rar: 'RAR archive', '7z': '7z archive', gz: 'GZIP archive', tar: 'TAR archive', mp3: 'MP3 audio', wav: 'WAV audio', ogg: 'Ogg audio', flac: 'FLAC audio', m4a: 'M4A audio',
  mp4: 'MP4 video', mov: 'MOV video', webm: 'WebM video', mkv: 'MKV video', avi: 'AVI video', glb: '3D model', gltf: '3D model', html: 'web page', htm: 'web page', mhtml: 'web page', xhtml: 'web page'
}

// The kind of file a name says it is. Used in the plain line older copies see, and until the bytes are here.
export function typeFromName(name: string): string {
  const e = lastEnding(name)
  if (!e) return 'file'
  if (MACRO_EXTENSIONS.has(e) && !TYPE_WORDS[e]) return `Office file with macros (.${e.toUpperCase()})`
  if (opensAsCode(e)) return `program or script (.${e.toUpperCase()})`
  return TYPE_WORDS[e] ?? `${e.toUpperCase()} file`
}

const IMAGE_MEDIA: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }
const MAGIC_WORDS: Record<string, string> = { png: 'PNG picture', jpeg: 'JPEG picture', gif: 'GIF picture', webp: 'WebP picture', bmp: 'BMP picture', pdf: 'PDF document', zip: 'ZIP archive' }

export interface AttachmentFacts {
  type: string // what it really is, in plain words
  image: string | null // show it as a picture: the media type its BYTES prove. Never SVG, never from the name or the sender
  warn: string | null // why opening it needs a yes first, in plain words
  mismatch: boolean // its name and its contents disagree
}

// What this file is. magic: from its first bytes (undefined: they aren't on this PC yet).
export function describeAttachment(name: string, magic?: string | null): AttachmentFacts {
  const ends = endings(name)
  const last = ends[ends.length - 1] ?? ''
  const before = ends[ends.length - 2] ?? ''
  const known = magic !== undefined
  const isProgram = !!magic && (RUNNABLE_MAGIC as ReadonlySet<string | null>).has(magic)
  const expected = EXPECTED_MAGIC[last] as readonly (string | null)[] | undefined
  const mismatch = known && !!expected && !isProgram && !expected.includes(magic ?? null)
  const nameRuns = opensAsCode(last)
  let warn: string | null = null
  if (isProgram) warn = nameRuns ? 'It is a program: opening it runs it on your PC.' : `Its name says ${last ? last.toUpperCase() : 'nothing about its type'}, but it is really a program. Opening it could run it on your PC.`
  else if (MACRO_EXTENSIONS.has(last)) warn = 'It is an Office file that can run macros.'
  else if (nameRuns && before && before !== last && (TYPE_WORDS[before] || EXPECTED_MAGIC[before])) warn = `It has two endings (.${before}.${last}), a common trick. It is really a program or script: opening it runs it on your PC.`
  else if (nameRuns) warn = 'It is a program or script: opening it runs it on your PC.'
  else if (PAGE_EXTENSIONS.has(last)) warn = last === 'svg' ? 'This kind of drawing can hold scripts, which run if it opens in a browser.' : 'It is a web page sent as a file, a common way to fake a sign-in page, and it can hold scripts.'
  else if (mismatch) warn = `Its name says ${last.toUpperCase()}, but its contents don’t match.`
  const media = magic ? IMAGE_MEDIA[magic] : undefined
  const image = media && !nameRuns && !PAGE_EXTENSIONS.has(last) ? media : null
  let type = typeFromName(name)
  if (isProgram) type = 'program'
  else if (mismatch && magic && MAGIC_WORDS[magic]) type = `really a ${MAGIC_WORDS[magic]}`
  else if (mismatch) type = `not really ${last.toUpperCase()}`
  return { type, image, warn, mismatch }
}

export const magicName = (firstBytes: Uint8Array): string | null => magicOf(firstBytes)

// ---- The message's own words about its files ----
// One plain line per file comes first in the message's text. It is what a copy of Evani.App from before attachments
// shows, and what agents and the orchestrator get: details only, inside the same quote as the rest of the message.

export const attachmentLine = (a: Pick<RoomAttachment, 'name' | 'size'>): string => `[Attachment: "${a.name}", ${typeFromName(a.name)}, ${formatBytes(a.size)}. Open it in the group chat of an up-to-date Evani.App.]`
export const attachmentLines = (list: readonly RoomAttachment[]): string => list.map(attachmentLine).join('\n')

// Is this list of files, as it came from someone else, one this PC could have made? Null: yes. Otherwise why not.
export function badAttachments(m: { kind?: unknown; text?: unknown; att?: unknown; linesChars?: unknown }): string | null {
  const list = m.att
  if (!Array.isArray(list) || !list.length || list.length > COLLAB_ATTACH.perMessage) return 'it has too many files, or none'
  if (m.kind !== 'person') return 'only people can attach files'
  const text = typeof m.text === 'string' ? m.text : ''
  const n = m.linesChars
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0 || n > text.length || (n < text.length && text[n] !== '\n')) return 'its text doesn’t match its files'
  const lines = text.slice(0, n).split('\n')
  if (lines.length !== list.length) return 'its text doesn’t match its files'
  for (let i = 0; i < list.length; i++) {
    const a = list[i] as RoomAttachment
    if (!a || typeof a.name !== 'string' || a.name !== cleanAttachmentName(a.name)) return 'a file’s name isn’t safe'
    if (!Number.isInteger(a.size) || a.size < 0 || a.size > COLLAB_ATTACH.maxBytes) return 'a file is over the limit'
    if (typeof a.hash !== 'string' || !/^[0-9a-f]{64}$/.test(a.hash)) return 'a file’s fingerprint isn’t right'
    if (!lines[i].startsWith(`[Attachment: "${a.name}"`)) return 'its text doesn’t match its files'
  }
  return null
}
