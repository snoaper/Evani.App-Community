// An Outlook data file (.pst) as a MailFileReader (src/main/mailFileImportCore.ts),
// on pst-extractor (MIT, Ed Pfromer; https://github.com/epfromer/pst-extractor).
//
//   - pst-extractor reads the file in small pieces from an open file handle
//     (positioned reads), never the whole file into memory. Each message is read
//     when its turn comes, attachments only then.
//   - Everything it does runs inside quietly(): it prints folder names and text
//     it can't decode, which must not reach the app's log.
//   - It keeps one name table for all open files (a static NodeMap), so only one
//     Outlook file is read at a time; the same file twice (a plan while its
//     import runs) is fine.
//
// Nothing here logs mail contents, addresses or folder names.

import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { PSTFile, type PSTAttachment, type PSTFolder, type PSTMessage } from 'pst-extractor'
import type { MailAddress } from '../shared/mail'
import { isMailClass, isMailContainer, isPstSystem, isPstTop, pstSegment, pstSpecial, quietly, rtfBody, type FileAttachment, type FileFolder, type FileItem, type FileMessage, type MailFileReader } from './mailFileImportCore'

const PR_SENDER_SMTP_ADDRESS = 0x5d01
const PR_SENT_REPRESENTING_SMTP_ADDRESS = 0x5d02
const PR_FLAG_STATUS = 0x1090
const ATTACH_EMBEDDED = 5

let openFile: { file: string; uses: number } | null = null

// Problems the reader printed (held back by quietly), counted for one plain log line.
export const pstHeld = { count: 0 }

const plainError = (): Error => new Error('This file couldn’t be read as an Outlook data file. It may be damaged, or still being written.')

function fingerprint(file: string, size: number): string {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(Math.min(size, 4096))
    fs.readSync(fd, head, 0, head.length, 0)
    return createHash('sha256').update(head).update(String(size)).digest('hex').slice(0, 16)
  } finally {
    fs.closeSync(fd)
  }
}

const str = (o: unknown, id: number): string => {
  try {
    const v = (o as { getStringItem?: (n: number) => string }).getStringItem?.(id)
    return typeof v === 'string' ? v : ''
  } catch {
    return ''
  }
}
const int = (o: unknown, id: number): number => {
  try {
    return Number((o as { getIntItem?: (n: number) => number }).getIntItem?.(id)) || 0
  } catch {
    return 0
  }
}
const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn()
  } catch {
    return fallback
  }
}
const ms = (d: Date | null | undefined): number | undefined => (d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : undefined)
const smtp = (...candidates: string[]): string => candidates.find((c) => /^[^\s@<>]+@[^\s@<>]+$/.test(String(c ?? '').trim()))?.trim() ?? ''

function attachmentOf(a: PSTAttachment): FileAttachment | null {
  const stream = safe(() => a.fileInputStream, null)
  if (!stream) return null
  const length = safe(() => stream.length.toNumber(), 0)
  const data = Buffer.alloc(Math.max(0, length))
  if (length > 0) stream.readCompletely(data)
  const name = safe(() => a.longFilename, '') || safe(() => a.filename, '') || safe(() => a.displayName, '') || 'attachment'
  const contentId = safe(() => a.contentId, '')
  return {
    name,
    ...(safe(() => a.mimeTag, '') ? { contentType: a.mimeTag } : {}),
    data,
    ...(contentId ? { contentId } : {}),
    inline: !!contentId
  }
}

// One Outlook message as plain fields (the email itself is rebuilt by buildFileMessage).
export function messageOf(m: PSTMessage, depth = 0): FileMessage {
  const recipients = { to: [] as MailAddress[], cc: [] as MailAddress[] }
  const nr = safe(() => m.numberOfRecipients, 0)
  for (let i = 0; i < nr; i++) {
    const r = safe(() => m.getRecipient(i), null)
    if (!r) continue
    const address = smtp(safe(() => r.smtpAddress, ''), safe(() => r.emailAddress, ''))
    if (!address) continue
    const name = safe(() => r.displayName, '')
    const type = safe(() => r.recipientType, 1)
    if (type === 1) recipients.to.push({ ...(name ? { name } : {}), address })
    else if (type === 2) recipients.cc.push({ ...(name ? { name } : {}), address })
  }
  const fromAddress = smtp(str(m, PR_SENDER_SMTP_ADDRESS), safe(() => m.senderEmailAddress, ''), str(m, PR_SENT_REPRESENTING_SMTP_ADDRESS), safe(() => m.sentRepresentingEmailAddress, ''))
  const fromName = safe(() => m.senderName, '') || safe(() => m.sentRepresentingName, '')
  const attachments: FileAttachment[] = []
  const embedded: { name: string; message: FileMessage }[] = []
  const na = safe(() => m.numberOfAttachments, 0)
  for (let i = 0; i < na; i++) {
    const a = safe(() => m.getAttachment(i), null)
    if (!a) continue
    if (safe(() => a.attachMethod, 0) === ATTACH_EMBEDDED) {
      const inner = depth < 2 ? safe(() => a.embeddedPSTMessage, null) : null
      if (inner) embedded.push({ name: safe(() => inner.subject, '') || safe(() => a.displayName, '') || 'message', message: messageOf(inner, depth + 1) })
      continue
    }
    const f = safe(() => attachmentOf(a), null)
    if (f) attachments.push(f)
  }
  const conv = safe(() => m.conversationId, null)
  // The body: plain and HTML as Outlook kept them, else rebuilt from its RTF (most Outlook 365 mail).
  let text = safe(() => m.body, '')
  let html = safe(() => m.bodyHTML, '') || undefined
  if (!text.trim() && !html) {
    const b = safe(() => rtfBody(m.bodyRTF), {} as { html?: string; text?: string })
    html = b.html
    text = b.text ?? ''
  }
  return {
    headers: safe(() => m.transportMessageHeaders, '') || undefined,
    ...(fromAddress ? { from: { ...(fromName ? { name: fromName } : {}), address: fromAddress } } : {}),
    to: recipients.to,
    cc: recipients.cc,
    subject: safe(() => m.subject, ''),
    date: ms(safe(() => m.messageDeliveryTime, null)) ?? ms(safe(() => m.clientSubmitTime, null)),
    messageId: safe(() => m.internetMessageId, '') || undefined,
    inReplyTo: safe(() => m.inReplyToId, '') || undefined,
    text,
    html,
    attachments,
    embedded,
    read: safe(() => m.isRead, false),
    flagged: int(m, PR_FLAG_STATUS) === 2,
    categories: safe(() => m.colorCategories, [] as string[]).filter((c) => typeof c === 'string' && c),
    ...(conv && conv.length ? { conversationId: conv.toString('hex') } : {})
  }
}

export function openPstFile(file: string): MailFileReader {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    throw new Error('The Outlook data file isn’t where it was. Pick it again with “Import old mail…”.')
  }
  if (openFile && openFile.file !== file) throw new Error('Another Outlook file is being read. Try again when that import has finished.')
  let id: string
  let pst: PSTFile
  try {
    id = fingerprint(file, stat.size)
    pst = quietly(() => new PSTFile(file), pstHeld)
  } catch {
    throw plainError()
  }
  openFile = openFile ? { file, uses: openFile.uses + 1 } : { file, uses: 1 }
  let closed = false
  const byKey = new Map<string, PSTFolder>()
  let tree: FileFolder[] | null = null

  function folders(): FileFolder[] {
    if (tree) return tree
    const out: FileFolder[] = []
    const used = new Set<string>()
    const add = (f: PSTFolder, parent: string, depth: number) => {
      const name = safe(() => f.displayName, '')
      if (!isMailContainer(safe(() => f.containerClass, ''))) return
      let path = parent ? `${parent}/${pstSegment(name, depth)}` : pstSegment(name, depth)
      for (let n = 2; used.has(path.toLowerCase()); n++) path = `${parent ? `${parent}/` : ''}${pstSegment(name, depth)} (${n})`
      used.add(path.toLowerCase())
      const subs = safe(() => f.getSubFolders(), [] as PSTFolder[])
      const special = pstSpecial(name, depth)
      byKey.set(path, f)
      out.push({ key: path, path, name: path.split('/').pop()!, depth, ...(special ? { special } : {}), count: safe(() => f.contentCount, 0), ...(subs.length ? { hasChildren: true } : {}) })
      for (const s of subs) add(s, path, depth + 1)
    }
    const walkTop = (f: PSTFolder) => {
      // Outlook's wrapper ("Top of Outlook data file"): its folders are the top level.
      if (safe(() => f.contentCount, 0) > 0) add(f, '', 0)
      for (const s of safe(() => f.getSubFolders(), [] as PSTFolder[])) add(s, '', 0)
    }
    try {
      quietly(() => {
        const root = pst.getRootFolder()
        const top = safe(() => root.getSubFolders(), [] as PSTFolder[]).filter((f) => !isPstSystem(safe(() => f.displayName, '')))
        const wrappers = top.filter((f) => isPstTop(safe(() => f.displayName, '')))
        if (wrappers.length) wrappers.forEach(walkTop)
        else for (const f of top) add(f, '', 0)
      }, pstHeld)
    } catch {
      throw plainError() // (the reader's own message can name folders)
    }
    tree = out
    return out
  }

  function* items(folderKey: string, from: number): Iterable<FileItem> {
    if (!tree) folders()
    const f = byKey.get(folderKey)
    if (!f) return
    quietly(() => safe(() => f.moveChildCursorTo(Math.max(0, from)), undefined), pstHeld)
    for (;;) {
      if (closed) return
      let m: PSTMessage | null = null
      let failed = false
      try {
        m = quietly(() => f.getNextChild() as PSTMessage | null, pstHeld)
      } catch {
        failed = true // one unreadable item: step over it
      }
      let position = Number((f as unknown as { currentEmailIndex?: number }).currentEmailIndex) || 0
      if (failed) {
        // Step past it (the reader may not have moved on by itself).
        position = Math.max(position, from + 1)
        if (position > safe(() => f.contentCount, 0)) return
        quietly(() => safe(() => f.moveChildCursorTo(position), undefined), pstHeld)
        from = position
        continue
      }
      if (!m) return
      from = position
      const msg = m
      if (!quietly(() => isMailClass(safe(() => msg.messageClass, '')), pstHeld)) continue
      const node = quietly(() => safe(() => msg.descriptorNodeId.toString(), ''), pstHeld)
      yield {
        key: `pst:${id}:${node || `${folderKey}#${position}`}`,
        position,
        date: quietly(() => ms(safe(() => msg.messageDeliveryTime, null)) ?? ms(safe(() => msg.clientSubmitTime, null)), pstHeld),
        message: () => quietly(() => messageOf(msg), pstHeld)
      }
    }
  }

  return {
    id,
    size: stat.size,
    folders,
    items,
    close() {
      if (closed) return
      closed = true
      quietly(() => safe(() => pst.close(), undefined), pstHeld)
      if (openFile && openFile.file === file) openFile = openFile.uses > 1 ? { file, uses: openFile.uses - 1 } : null
    }
  }
}
