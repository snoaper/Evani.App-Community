// Evani.Mail's search filters (no Electron, no React): From, To, Subject, has attachment, unread,
// flagged, a date range, and where to look (this folder or every folder). The window builds a
// filter, the main process turns it into an IMAP SEARCH (imapCriteria) or checks rows itself
// (matchesFilter: a Cloudflare inbox, and the attachment test IMAP can't do exactly).

import type { MailAddress } from './mail'

export type MailDateRange = '' | 'today' | 'week' | 'month' | 'year' | 'older'
export type MailSearchScope = 'folder' | 'all'

export interface MailSearchFilter {
  words?: string // anywhere in the email (the search box)
  from?: string
  to?: string
  subject?: string
  hasAttachment?: boolean
  unread?: boolean
  flagged?: boolean
  date?: MailDateRange
  scope?: MailSearchScope
}

export const DATE_RANGE_LABELS: Record<Exclude<MailDateRange, ''>, string> = {
  today: 'Today',
  week: 'Last 7 days',
  month: 'Last 30 days',
  year: 'Last 12 months',
  older: 'Older than a year'
}

const text = (v: unknown, max = 200): string => String(v ?? '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, max)

// What came from the window, checked: unknown fields dropped, text trimmed and capped.
export function cleanFilter(f: unknown): MailSearchFilter {
  const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>
  const out: MailSearchFilter = {}
  for (const k of ['words', 'from', 'to', 'subject'] as const) {
    const v = text(o[k])
    if (v) out[k] = v
  }
  for (const k of ['hasAttachment', 'unread', 'flagged'] as const) if (o[k] === true) out[k] = true
  if (typeof o.date === 'string' && o.date in DATE_RANGE_LABELS) out.date = o.date as MailDateRange
  if (o.scope === 'all') out.scope = 'all'
  return out
}

// Nothing to look for (where to look alone isn't a search).
export const filterIsEmpty = (f: MailSearchFilter | undefined): boolean => !f || !(f.words || f.from || f.to || f.subject || f.hasAttachment || f.unread || f.flagged || f.date)

// Anything besides the words in the search box.
export const hasFilters = (f: MailSearchFilter | undefined): boolean => !!f && !!(f.from || f.to || f.subject || f.hasAttachment || f.unread || f.flagged || f.date || f.scope === 'all')

// The start (and end) of a date range, as ms, from now.
export function dateBounds(range: MailDateRange | undefined, now: number): { since?: number; before?: number } {
  const day = 24 * 3600_000
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  switch (range) {
    case 'today':
      return { since: midnight.getTime() }
    case 'week':
      return { since: midnight.getTime() - 6 * day }
    case 'month':
      return { since: midnight.getTime() - 29 * day }
    case 'year':
      return { since: midnight.getTime() - 364 * day }
    case 'older':
      return { before: midnight.getTime() - 364 * day }
    default:
      return {}
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// IMAP's date: 9-Oct-2026 (RFC 3501 date-text).
export const imapDate = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getDate()}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`
}

// IMAP SEARCH keys for a filter. quote: the IMAP client's own quoting (a Buffer for non-ASCII words).
// Has attachment has no exact IMAP key: "multipart/mixed" in Content-Type finds the candidates, and
// the rows are checked again with their structure (matchesFilter).
export function imapCriteria(f: MailSearchFilter, now: number, quote: (s: string) => string | Buffer): (string | Buffer)[] {
  const out: (string | Buffer)[] = []
  const add = (key: string, value?: string) => {
    if (out.length) out.push(' ')
    out.push(key)
    if (value !== undefined) out.push(' ', quote(value))
  }
  if (f.words) for (const w of f.words.split(/\s+/).filter(Boolean).slice(0, 8)) add('TEXT', w)
  if (f.from) add('FROM', f.from)
  if (f.to) {
    // To or Cc, as people mean it.
    if (out.length) out.push(' ')
    out.push('OR TO ', quote(f.to), ' CC ', quote(f.to))
  }
  if (f.subject) add('SUBJECT', f.subject)
  if (f.unread) add('UNSEEN')
  if (f.flagged) add('FLAGGED')
  if (f.hasAttachment) add('HEADER Content-Type', 'multipart/mixed')
  const { since, before } = dateBounds(f.date, now)
  if (since) add(`SINCE ${imapDate(since)}`)
  if (before) add(`BEFORE ${imapDate(before)}`)
  if (!out.length) out.push('ALL')
  return out
}

export interface FilterRow {
  from: MailAddress[]
  to: MailAddress[]
  subject: string
  date: number
  seen: boolean
  flagged: boolean
  hasAttachments: boolean
}

const people = (list: MailAddress[] | undefined): string => (list ?? []).map((a) => `${a.name ?? ''} ${a.address}`).join(' ').toLowerCase()

// A row as the filter sees it (words are matched against what the row has: sender, people, subject).
export function matchesFilter(row: FilterRow, f: MailSearchFilter, now: number): boolean {
  if (f.from && !people(row.from).includes(f.from.toLowerCase())) return false
  if (f.to && !people(row.to).includes(f.to.toLowerCase())) return false
  if (f.subject && !String(row.subject ?? '').toLowerCase().includes(f.subject.toLowerCase())) return false
  if (f.unread && row.seen) return false
  if (f.flagged && !row.flagged) return false
  if (f.hasAttachment && !row.hasAttachments) return false
  const { since, before } = dateBounds(f.date, now)
  if (since && row.date < since) return false
  if (before && row.date >= before) return false
  if (f.words) {
    const hay = `${people(row.from)} ${people(row.to)} ${String(row.subject ?? '').toLowerCase()}`
    if (!f.words.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false
  }
  return true
}

// The filter in plain words, for the list's head ("From priya · Unread · Last 7 days").
export function filterSummary(f: MailSearchFilter): string {
  const bits: string[] = []
  if (f.words) bits.push(`“${f.words}”`)
  if (f.from) bits.push(`From ${f.from}`)
  if (f.to) bits.push(`To ${f.to}`)
  if (f.subject) bits.push(`Subject “${f.subject}”`)
  if (f.hasAttachment) bits.push('Has attachments')
  if (f.unread) bits.push('Unread')
  if (f.flagged) bits.push('Flagged')
  if (f.date) bits.push(DATE_RANGE_LABELS[f.date as Exclude<MailDateRange, ''>])
  if (f.scope === 'all') bits.push('All folders')
  return bits.join(' · ')
}
