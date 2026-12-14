// The local mail archive and "Import old mail" (src/main/mailStoreCore.ts,
// mailImportCore.ts, mailImport.ts): types shared by the main process, the
// Mail tab and the orchestrator's mail tools, plus small pure helpers.
//
// Each project mail account can copy its old mail onto this computer: every
// message kept once as an .eml file, one database row per message, and a
// search index over subject, sender and body. Imported folders keep their
// hierarchy and show under "Archive (imported)" in the Mail tab.

import type { MailAddress, MailSpecial } from './mail'

// How the mail comes in. 'imap' covers both the standard mail connection (an
// app password) and sign-in (Microsoft or Google over IMAP with XOAUTH2).
// 'gmail' is IMAP too, reading [Gmail]/All Mail once and rebuilding labels as
// folders. 'graph' is Outlook through Microsoft Graph. 'pst' is an Outlook data
// file (.pst) on this computer (src/main/mailFileImportCore.ts): no sign-in, so
// it works for any account, a Cloudflare inbox included.
export type ArchiveSource = 'imap' | 'gmail' | 'graph' | 'pst'

// ---- Reading the archive ----

export interface ArchiveFolder {
  path: string // e.g. "Projects/2024/Invoices" (always "/" between levels)
  name: string // the last part
  depth: number
  special?: MailSpecial
  count: number // messages in it (a Gmail message with two labels counts in both)
}

export interface ArchiveListItem {
  id: number // the archive's own id for the message (send this back)
  folders: string[]
  labels: string[] // Gmail labels and Outlook categories, as they were
  messageId: string
  threadId: string
  from: MailAddress[]
  to: MailAddress[]
  subject: string
  date: number // ms
  seen: boolean
  flagged: boolean
  hasAttachments: boolean
  size: number
  snippet: string // the first words of the text
  focusBox?: 'focus' | 'other' // Focus / Other, for mail that was in the Inbox (missing: not sorted)
  focusReason?: string
}

export interface ArchiveListPage {
  folder: string // '' for every folder
  query: string
  offset: number
  limit: number
  total: number
  items: ArchiveListItem[]
  hasMore: boolean
}

export interface ArchiveAttachment {
  id: string // its SHA-256 (attachments are stored once)
  name: string
  size: number
  contentType: string
}

// One archived message as the Mail tab shows it (html made safe in the main process).
export interface ArchiveMessageView extends ArchiveListItem {
  cc: MailAddress[]
  replyTo: MailAddress[]
  html: string
  text: string
  blockedImages: number
  pictures?: number // pictures shown through the safe picture proxy (once the adapter is wired)
  trackersRemoved?: number
  attachments: ArchiveAttachment[]
}

// One archived message as the orchestrator's tools get it: plain text only.
export interface ArchiveMessageText extends ArchiveListItem {
  cc: MailAddress[]
  text: string
  attachments: ArchiveAttachment[]
}

// ---- Importing ----

export interface ImportChoice {
  path: string // the server's folder (or Gmail label) name, as sent back in ImportOptions
  name: string
  depth: number
  special?: MailSpecial
  count?: number // messages on the server, when known
  on: boolean // ticked at first
  spamOrTrash: boolean // only imported when you tick "Include Spam and Trash"
  heading?: boolean // a folder that only holds folders: shown for the tree, can't be ticked
}

export interface ImportPlanView {
  accountId: string
  method: ArchiveSource
  methodLine: string // one plain line: how it connects
  folders: ImportChoice[]
  note?: string // e.g. Gmail's daily download limit
}

export interface ImportOptions {
  folders: string[] // picked paths (an empty list: every folder)
  includeSpamTrash: boolean
  since?: number // ms, from this day on
  until?: number // ms, before this day
  file?: string // an Outlook data file (.pst) on this computer: read from it, not from the mailbox online
}

export type ImportState = 'planning' | 'running' | 'paused' | 'waiting' | 'done' | 'cancelled' | 'error'

export interface ImportProgress {
  accountId: string
  state: ImportState
  method: ArchiveSource
  options: ImportOptions
  done: number // messages brought in (this import, across restarts)
  total: number // messages this import will bring in (done + still to go)
  skipped: number // already in the archive, or couldn't be read
  bytesDone: number
  bytesTotal?: number
  folder?: string // being read now
  startedAt: number
  updatedAt: number
  etaMs?: number
  resumeAt?: number // waiting: carries on by itself then
  message?: string // a problem or a wait, in plain words
}

// ---- What the orchestrator's mail tools call (src/main/mailImport.ts mailArchiveApi) ----

export interface MailArchiveApi {
  listFolders(projectId: string, accountId: string): ArchiveFolder[]
  listMessages(projectId: string, accountId: string, opts?: { folder?: string; offset?: number; limit?: number }): ArchiveListPage
  getMessage(projectId: string, accountId: string, id: number): ArchiveMessageText | null
  search(projectId: string, accountId: string, query: string, opts?: { folder?: string; offset?: number; limit?: number }): ArchiveListPage
}

// ---- Helpers ----

// A file the import can read: an Outlook data file (.pst). An .ost is Outlook's own cache, not an export.
export const isOutlookFile = (file: string): boolean => /\.pst$/i.test(String(file ?? '').trim())

export const ARCHIVE_TREE_NAME = 'Archive (imported)'
export const ARCHIVE_PAGE = 50
// Google allows about 2,500 MB of IMAP downloads a day; stay a little under it.
export const GMAIL_DAILY_BYTES = 2_400_000_000

export const isSpamOrTrash = (f: { special?: MailSpecial; path?: string }): boolean =>
  f.special === 'junk' || f.special === 'trash' || /(^|[/.])(spam|junk|junk e-?mail|trash|bin|deleted items|deleted messages)$/i.test(f.path ?? '')

// "about 3 hours", "about 4 days", "under a minute"
export function durationText(ms: number): string {
  const s = Math.max(0, ms) / 1000
  if (s < 60) return 'under a minute'
  const min = Math.round(s / 60)
  if (min < 60) return `about ${min} ${min === 1 ? 'minute' : 'minutes'}`
  const h = Math.round(s / 3600)
  if (h < 36) return `about ${h} ${h === 1 ? 'hour' : 'hours'}`
  const d = Math.round(s / 86400)
  return `about ${d} ${d === 1 ? 'day' : 'days'}`
}

const num = (n: number) => Math.max(0, Math.round(n)).toLocaleString('en-GB')

export function sizeWords(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

// "1,234 of 5,000, about 3 hours left"
export function progressLine(p: Pick<ImportProgress, 'state' | 'done' | 'total' | 'etaMs' | 'resumeAt'>, now = Date.now()): string {
  if (p.state === 'planning') return 'Looking at your folders…'
  const counts = `${num(p.done)} of ${num(p.total)}`
  if (p.state === 'done') return `Done: ${num(p.done)} ${p.done === 1 ? 'email' : 'emails'} imported`
  if (p.state === 'cancelled') return `Stopped at ${counts}. What came in stays.`
  if (p.state === 'paused') return `${counts}, paused`
  if (p.state === 'waiting' && p.resumeAt) return `${counts}, carries on by itself in ${durationText(p.resumeAt - now)}`
  if (p.state === 'error') return `${counts}, stopped by a problem`
  if (p.etaMs === undefined || p.done === 0) return `${counts}, working out the time left`
  return `${counts}, ${durationText(p.etaMs)} left`
}

// The plain line about Gmail's daily limit, with the days a mailbox this size takes.
export function gmailLimitNote(bytesTotal?: number): string {
  const base = 'Google lets an app download about 2.5 GB of Gmail a day, so a big mailbox takes days (10 GB takes about 4). It runs in the background and carries on by itself, even after a restart.'
  if (!bytesTotal || bytesTotal < GMAIL_DAILY_BYTES) return base
  const days = Math.ceil(bytesTotal / GMAIL_DAILY_BYTES)
  return `${base} This one is about ${sizeWords(bytesTotal)}, so about ${days} days.`
}

// Folder paths ("A/B/C") into a tree in reading order: parents first, then their
// children, with depths; parents that hold nothing themselves are added.
export function archiveTree(folders: ArchiveFolder[]): ArchiveFolder[] {
  const byPath = new Map<string, ArchiveFolder>()
  for (const f of folders) byPath.set(f.path, f)
  for (const f of folders) {
    const parts = f.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const p = parts.slice(0, i).join('/')
      if (!byPath.has(p)) byPath.set(p, { path: p, name: parts[i - 1], depth: i - 1, count: 0 })
    }
  }
  const rank = (f: ArchiveFolder) => {
    const order: (MailSpecial | undefined)[] = ['inbox', 'flagged', 'drafts', 'sent', 'archive', 'all', 'junk', 'trash']
    const i = order.indexOf(f.special)
    return i < 0 ? 100 : i
  }
  const kids = (parent: string | null): ArchiveFolder[] =>
    [...byPath.values()]
      .filter((f) => (parent === null ? !f.path.includes('/') : f.path.startsWith(`${parent}/`) && !f.path.slice(parent.length + 1).includes('/')))
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  const out: ArchiveFolder[] = []
  const walk = (parent: string | null) => {
    for (const f of kids(parent)) {
      out.push({ ...f, depth: f.path.split('/').length - 1 })
      walk(f.path)
    }
  }
  walk(null)
  return out
}
