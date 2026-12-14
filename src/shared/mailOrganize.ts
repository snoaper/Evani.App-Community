// Evani.Mail's own sorting marks (no Electron, no React): colour categories, Pin to top and Snooze.
//
// They are kept on this computer, per account (src/main/mailOrganizeCore.ts: mail-data/organize/<id>.json),
// keyed by each email's Message-ID so they follow it from folder to folder. The mail server is never
// changed by them. Flags stay the mailbox's own (\Flagged), as before.

export type CategoryColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'grey'
export const CATEGORY_COLORS: CategoryColor[] = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'grey']

export interface MailCategory {
  id: string
  name: string
  color: CategoryColor
}

// What every account starts with; each can be renamed (and more added) in Categories.
export const DEFAULT_CATEGORIES: MailCategory[] = [
  { id: 'red', name: 'Urgent', color: 'red' },
  { id: 'orange', name: 'Follow up', color: 'orange' },
  { id: 'yellow', name: 'Waiting', color: 'yellow' },
  { id: 'green', name: 'Personal', color: 'green' },
  { id: 'blue', name: 'Work', color: 'blue' },
  { id: 'purple', name: 'Ideas', color: 'purple' }
]
export const MAX_CATEGORIES = 20

export interface OrganizeMark {
  cats?: string[] // category ids
  pinned?: number // when it was pinned (pinned rows go to the top, the latest pin first)
  snoozeUntil?: number // hidden from the list until then (ms)
}

// The key a mark is kept under: the email's Message-ID (lower case, no <>), else its place in the folder.
export function markKey(item: { messageId?: string; uid: number }, folder: string): string {
  const id = String(item.messageId ?? '').trim().replace(/^<|>$/g, '').toLowerCase()
  return id ? `id:${id}` : `at:${folder}\0${item.uid}`
}

export function cleanCategory(c: unknown, fallbackId: string): MailCategory | null {
  const o = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>
  const name = String(o.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
  if (!name) return null
  const color = CATEGORY_COLORS.includes(o.color as CategoryColor) ? (o.color as CategoryColor) : 'grey'
  const id = typeof o.id === 'string' && /^[\w-]{1,40}$/.test(o.id) ? o.id : fallbackId
  return { id, name, color }
}

// ---- Snooze ----

export interface SnoozeChoice {
  id: 'later' | 'tomorrow' | 'weekend' | 'nextweek'
  label: string
  at: number
}

// Later today (3 hours on, on the hour, only before 6 pm), Tomorrow 8 am, This weekend (Saturday 8 am,
// not at the weekend itself) and Next week (Monday 8 am).
export function snoozeChoices(now: number): SnoozeChoice[] {
  const d = new Date(now)
  const at8 = (daysOn: number) => {
    const x = new Date(d)
    x.setDate(x.getDate() + daysOn)
    x.setHours(8, 0, 0, 0)
    return x.getTime()
  }
  const out: SnoozeChoice[] = []
  if (d.getHours() < 18) {
    const later = new Date(d)
    later.setHours(d.getHours() + 3, 0, 0, 0)
    out.push({ id: 'later', label: 'Later today', at: later.getTime() })
  }
  out.push({ id: 'tomorrow', label: 'Tomorrow', at: at8(1) })
  const day = d.getDay() // 0 Sunday … 6 Saturday
  if (day >= 1 && day <= 4) out.push({ id: 'weekend', label: 'This weekend', at: at8(6 - day) })
  out.push({ id: 'nextweek', label: 'Next week', at: at8(((8 - day) % 7) || 7) })
  return out
}

export function snoozeLabel(at: number, now: number): string {
  const d = new Date(at)
  const today = new Date(now)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.toDateString() === today.toDateString()) return `today at ${time}`
  const tomorrow = new Date(today)
  tomorrow.setDate(today.getDate() + 1)
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`
  return `${d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' })} at ${time}`
}

// ---- The list, with the marks ----

export interface OrganizedRow {
  uid: number
  messageId?: string
  cats?: string[]
  pinned?: number // when it was pinned
  snoozedUntil?: number
}

// Each row gets its categories, pin and snooze. Rows snoozed until later are left out (unless shown);
// a snooze that has ended is said in `due`, for the caller to clear (and mark the email unread).
export function organizeRows<T extends OrganizedRow>(
  rows: T[],
  folder: string,
  marks: Record<string, OrganizeMark>,
  now: number,
  showSnoozed = false
): { rows: T[]; snoozed: number; due: { key: string; uid: number }[] } {
  const out: T[] = []
  const due: { key: string; uid: number }[] = []
  let snoozed = 0
  for (const r of rows) {
    const key = markKey(r, folder)
    const m = marks[key]
    if (!m) {
      out.push(r)
      continue
    }
    if (m.snoozeUntil && m.snoozeUntil > now) {
      snoozed++
      if (!showSnoozed) continue
    } else if (m.snoozeUntil) due.push({ key, uid: r.uid })
    const row = { ...r }
    if (m.cats?.length) row.cats = [...m.cats]
    if (m.pinned) row.pinned = m.pinned
    if (m.snoozeUntil && m.snoozeUntil > now) row.snoozedUntil = m.snoozeUntil
    out.push(row)
  }
  return { rows: out, snoozed, due }
}

// Pinned rows first (in the order they were pinned, latest first), then the rest as they came.
export function pinnedFirst<T>(rows: T[], pinnedAt: (r: T) => number | undefined): T[] {
  const pinned = rows.filter((r) => !!pinnedAt(r)).sort((a, b) => (pinnedAt(b) ?? 0) - (pinnedAt(a) ?? 0))
  return [...pinned, ...rows.filter((r) => !pinnedAt(r))]
}
