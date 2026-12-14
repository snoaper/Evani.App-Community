// "Pin to chat" for an email: the email in the usual marked-as-untrusted block (mailCore.ts
// emailChatBlock), plus what the chat agent can read from its attachments, all inside that same
// block so nothing from the email is ever presented as the user's words.
//
//   text files          the text (cut when long)
//   pictures            sent along as pictures (PNG, JPEG, GIF, WebP)
//   PDFs, Office files  saved to a private folder (never the project) and named by path: the agent reads them
//   programs, scripts, web pages, macros, compressed files, infected or too big: left out, with a plain note
//
// Every attachment is virus-checked first (mailScanCore.ts). Electron-free: the check and the
// saving are passed in, so tests/mail-pin.test.mjs runs it with stand-ins.

import { emailChatBlock, type ChatBlockInput } from './mailCore'
import { riskyAttachmentKind, type ScanResult } from '../shared/mailScan'
import type { ImageAttachment } from '../shared/types'

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024 // bigger than this isn't read at all
export const MAX_PICTURE_BYTES = 3.5 * 1024 * 1024 // a bigger picture goes by its path
export const MAX_ATTACHMENT_TEXT = 20_000 // characters read from one text attachment
export const MAX_ATTACHMENTS_TEXT = 60_000 // characters read from all of an email's attachments
export const MAX_PICTURES = 4 // pictures sent for one email

const KB = (n: number): string => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export interface PinFile {
  id: string
  name: string
  contentType: string
  size: number
  data: Buffer
}

export interface PinSource {
  input: ChatBlockInput
  messageId: string
  files: PinFile[]
}

export interface PinDeps {
  neverOpen: (name: string) => boolean // programs and scripts
  scan: (name: string, data: Buffer) => Promise<Pick<ScanResult, 'status'>>
  // Saves the file where the agent can read it (checked again on the way); returns its path, or null when it was blocked.
  save: (name: string, data: Buffer) => Promise<string | null>
  nonce?: string
}

export interface PinnedMail {
  key: string // the same email pins once, even from another folder
  ref: string // account, folder and number
  title: string
  text: string
  images: ImageAttachment[]
  notes: string[] // plain lines about attachments that were left out
}

const extOf = (name: string): string => (name.match(/\.([A-Za-z0-9]+)\s*$/)?.[1] ?? '').toLowerCase()
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'log', 'yml', 'yaml', 'ini', 'ics', 'vcf', 'rtf', 'srt', 'tex'])
const PICTURE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

export const isTextAttachment = (name: string, contentType: string): boolean =>
  (/^text\//i.test(contentType) && !/html/i.test(contentType)) || /^application\/(json|xml|x-yaml|csv)/i.test(contentType) || TEXT_EXT.has(extOf(name))

// A picture's type from its file ending (the email's own label can lie).
export const pictureType = (name: string): string | undefined => PICTURE_TYPES[extOf(name)]

const looksBinary = (b: Buffer): boolean => b.subarray(0, 4000).includes(0)

export async function pinMail(src: PinSource, deps: PinDeps, accountId: string, folder: string, uid: number): Promise<PinnedMail> {
  const images: ImageAttachment[] = []
  const notes: string[] = []
  const reads: string[] = []
  const status: { name: string; size: number; note: string }[] = []
  let textLeft = MAX_ATTACHMENTS_TEXT

  for (const f of src.files) {
    const name = f.name || 'attachment'
    const left = (why: string) => {
      status.push({ name, size: f.size, note: `left out: ${why}` })
      notes.push(`${name}: ${why}`)
    }
    try {
      const risky = deps.neverOpen(name) ? 'a program or script' : riskyAttachmentKind(name)
      if (risky) {
        left(risky)
        continue
      }
      if (f.data.length > MAX_ATTACHMENT_BYTES) {
        left(`too big (${KB(f.data.length)}; the limit is ${KB(MAX_ATTACHMENT_BYTES)})`)
        continue
      }
      const scan = await deps.scan(name, f.data)
      if (scan.status === 'infected') {
        left('your computer’s protection found a virus in it')
        continue
      }
      const unchecked = scan.status === 'unavailable' ? '; it could not be checked for viruses' : ''
      const picture = pictureType(name)
      if (picture && f.data.length <= MAX_PICTURE_BYTES && images.length < MAX_PICTURES) {
        images.push({ mediaType: picture, data: f.data.toString('base64') })
        status.push({ name, size: f.size, note: `sent along as a picture${unchecked}` })
      } else if (isTextAttachment(name, f.contentType) && !looksBinary(f.data)) {
        if (textLeft <= 0) {
          left('too much attachment text for one pin')
          continue
        }
        const raw = f.data.toString('utf8').replace(/\r\n?/g, '\n')
        const take = Math.min(MAX_ATTACHMENT_TEXT, textLeft)
        const cut = raw.length > take
        textLeft -= Math.min(raw.length, take)
        status.push({ name, size: f.size, note: `text below${cut ? ' (cut)' : ''}${unchecked}` })
        reads.push(`--- Attachment: ${name.replace(/[\r\n]+/g, ' ')}${cut ? ` (first ${take.toLocaleString()} of ${raw.length.toLocaleString()} characters)` : ''}\n${cut ? raw.slice(0, take) : raw}`)
      } else if (/\.html?$/i.test(name)) {
        left('a web page sent as a file')
      } else {
        const where = await deps.save(name, f.data)
        if (!where) {
          left('your computer’s protection blocked it')
          continue
        }
        status.push({ name, size: f.size, note: `saved at ${where.replace(/[\r\n]+/g, ' ')}; read it from there when you need it${unchecked}` })
      }
    } catch {
      left('it could not be read')
    }
  }

  const block = emailChatBlock({ ...src.input, attachments: src.files.length ? status : [], extra: reads.join('\n\n') }, deps.nonce)
  const ref = `mail:${accountId}:${folder}:${uid}`
  return { key: src.messageId ? `mail:${accountId}:${src.messageId}` : ref, ref, title: block.title, text: block.text, images, notes }
}
