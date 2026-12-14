// Evani.Mail's calendar: what the window and the main process share (types, the views' date ranges,
// how events sit side by side in a day). Electron-free, no DOM. Outlook's layout and behaviour as the
// checklist, in Evani's own look; no outside code.

export type CalView = 'day' | '3day' | 'workweek' | 'week' | 'month' | 'agenda'
export const CAL_VIEWS: { id: CalView; label: string; short: string }[] = [
  { id: 'day', label: 'Day', short: 'Day' },
  { id: '3day', label: '3 days', short: '3d' },
  { id: 'workweek', label: 'Work week', short: 'Work' },
  { id: 'week', label: 'Week', short: 'Week' },
  { id: 'month', label: 'Month', short: 'Month' },
  { id: 'agenda', label: 'Agenda', short: 'List' }
]

export type CalShowAs = 'busy' | 'free' | 'tentative'
export type CalResponse = 'accepted' | 'tentative' | 'declined' | 'needs-action'
export type CalRole = 'required' | 'optional' | 'chair'

export interface CalPerson {
  email: string
  name?: string
  role?: CalRole
  response?: CalResponse
}

// One event as stored (a single event, the master of a series, or one changed occurrence of a series).
// Times are wall-clock strings in `tz` ("2026-11-23T09:30:00"), or dates for all-day ("2026-11-23", end
// exclusive). tz is an IANA name, "UTC" or "floating" (this computer's own zone).
export interface CalEventData {
  summary: string
  location?: string
  notes?: string
  allDay: boolean
  start: string
  end: string
  tz: string
  tzRules?: string // a VTIMEZONE we were given whose name we can't map (kept as written)
  rrule?: string // "FREQ=WEEKLY;BYDAY=MO,WE"
  exdates?: string[] // recurrence ids of removed occurrences
  rdates?: string[]
  organizer?: CalPerson
  people?: CalPerson[]
  reminder?: number | null // minutes before (null: none)
  category?: string
  showAs?: CalShowAs
  status?: 'confirmed' | 'tentative' | 'cancelled'
  sequence?: number
  myResponse?: CalResponse // when it came as an invite
  url?: string
  fromMail?: { accountId: string; folder: string; uid: number; messageId?: string }
}

export interface CalendarInfo {
  key: string // "<account id>:<calendar id>" (unique across accounts)
  accountId: string
  id: string
  name: string
  color: string
  kind: 'local' | 'subscribed' | 'caldav'
  url?: string // subscribed and CalDAV
  readOnly: boolean
  visible: boolean
  isDefault: boolean
  lastSync?: number
  problem?: string
}

// One occurrence in the shown range (what the grid draws).
export interface CalOccurrence {
  key: string // unique in the range: "<calendar key>|<event id>|<recurrence id>"
  calendarKey: string
  eventId: number // the stored row: the master for a plain occurrence, the changed one for an edited occurrence
  uid: string
  recurrenceId: string // "" for a single event; else the occurrence's original start ("20261123T093000Z" or "20261123")
  start: number // ms
  end: number // ms
  allDay: boolean
  startDate?: string // all-day: "2026-11-23"
  endDate?: string // all-day, exclusive
  summary: string
  location?: string
  showAs: CalShowAs
  category?: string
  repeats: boolean // part of a series
  changed: boolean // an occurrence edited on its own
  cancelled: boolean
  myResponse?: CalResponse
  readOnly: boolean
  hasPeople: boolean
  reminder?: number | null
}

export interface CalEventView {
  eventId: number
  calendarKey: string
  uid: string
  recurrenceId: string
  data: CalEventData
  master?: CalEventData // when this is one occurrence of a series: the series itself
  readOnly: boolean
}

export interface CalEventInput {
  calendarKey: string
  data: CalEventData
}

// Changing one occurrence of a series, or all of it.
export type CalScope = 'one' | 'series'

export interface CalReminder {
  key: string // "<occurrence key>"
  calendarKey: string
  eventId: number
  recurrenceId: string
  summary: string
  location?: string
  start: number
  allDay: boolean
}

export interface CalImportResult {
  added: number
  updated: number
  skipped: number
  problems: string[]
}

// An invite in an email (iMIP): what the reading pane's card shows.
export interface CalInviteView {
  method: 'REQUEST' | 'CANCEL' | 'REPLY' | 'PUBLISH' | 'COUNTER' | 'REFRESH' | 'ADD' | 'DECLINECOUNTER' | 'OTHER'
  uid: string
  summary: string
  location?: string
  start: number
  end: number
  allDay: boolean
  startDate?: string
  endDate?: string
  tz: string
  repeats: string // plain words ("Every week on Monday"), "" when it doesn't
  recurrenceId: string // the invite is about one occurrence only
  organizer?: CalPerson
  people: CalPerson[]
  me?: CalPerson // you, as an attendee (null: not listed)
  myAddress: string
  inCalendar: boolean
  calendarKey?: string
  eventId?: number
  myResponse?: CalResponse
  // REPLY: who answered and how; CANCEL: whether it's already off your calendar
  replyFrom?: CalPerson
  cancelledInCalendar?: boolean
  conflicts: { summary: string; start: number; end: number }[]
  notes?: string
  partId: string
}

// ---- Colours: Evani's own palette (not Outlook's). Each works on Dark, Light and Sticker. ----
export const CAL_COLORS = ['#4f8cff', '#2bb3a0', '#e0803b', '#c75fd4', '#d9534f', '#7a9b2f', '#d4a72c', '#6a6fd6', '#3aa3c9', '#b0708a']
export const CAL_CATEGORIES: { name: string; color: string }[] = [
  { name: 'Blue', color: '#4f8cff' },
  { name: 'Green', color: '#2bb3a0' },
  { name: 'Orange', color: '#e0803b' },
  { name: 'Purple', color: '#c75fd4' },
  { name: 'Red', color: '#d9534f' },
  { name: 'Yellow', color: '#d4a72c' }
]

// ---- Dates (local to this computer, the way the grid shows them) ----

export const DAY_MS = 86_400_000
export const startOfDay = (t: number): number => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
export const addDays = (t: number, n: number): number => {
  const d = new Date(t)
  d.setDate(d.getDate() + n)
  return d.getTime()
}
export const sameDay = (a: number, b: number): boolean => startOfDay(a) === startOfDay(b)
const pad = (n: number) => String(n).padStart(2, '0')
export const dateKey = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
export const fromDateKey = (s: string): number => {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : NaN
}
export const wallString = (t: number): string => {
  const d = new Date(t)
  return `${dateKey(t)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`
}
export const fromWallString = (s: string): number => {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/)
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)).getTime() : NaN
}

export interface CalRange {
  start: number // local midnight
  end: number // local midnight, exclusive
  days: number[] // each shown day's midnight (time-grid views), or every cell (month)
}

// The days a view shows around a date. weekStart: 0 Sunday, 1 Monday.
export function viewRange(view: CalView, anchor: number, weekStart = 1): CalRange {
  const a = startOfDay(anchor)
  const dow = new Date(a).getDay()
  const weekFirst = addDays(a, -((dow - weekStart + 7) % 7))
  let start = a
  let n = 1
  if (view === '3day') n = 3
  else if (view === 'week') ((start = weekFirst), (n = 7))
  else if (view === 'workweek') {
    // Monday to Friday, whatever the first day of the week
    const mon = addDays(a, -((dow + 6) % 7))
    start = mon
    n = 5
  } else if (view === 'month') {
    const first = new Date(a)
    first.setDate(1)
    const fdow = first.getDay()
    start = addDays(first.getTime(), -((fdow - weekStart + 7) % 7))
    n = 42
  } else if (view === 'agenda') n = 30
  const days = Array.from({ length: n }, (_, i) => addDays(start, i))
  return { start, end: addDays(start, n), days }
}

// Today / Next / Previous: how far a view moves.
export function stepAnchor(view: CalView, anchor: number, dir: 1 | -1): number {
  if (view === 'month') {
    const d = new Date(anchor)
    d.setDate(1)
    d.setMonth(d.getMonth() + dir)
    return d.getTime()
  }
  const n = view === 'day' ? 1 : view === '3day' ? 3 : view === 'agenda' ? 30 : 7
  return addDays(anchor, n * dir)
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
export function rangeTitle(view: CalView, anchor: number, r: CalRange): string {
  const a = new Date(anchor)
  if (view === 'month') return `${MONTHS[a.getMonth()]} ${a.getFullYear()}`
  if (view === 'day') return a.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const s = new Date(r.start)
  const e = new Date(addDays(r.end, -1))
  if (s.getMonth() === e.getMonth()) return `${s.getDate()}–${e.getDate()} ${MONTHS[s.getMonth()]} ${s.getFullYear()}`
  if (s.getFullYear() === e.getFullYear()) return `${s.getDate()} ${MONTHS[s.getMonth()].slice(0, 3)} – ${e.getDate()} ${MONTHS[e.getMonth()].slice(0, 3)} ${e.getFullYear()}`
  return `${s.getDate()} ${MONTHS[s.getMonth()].slice(0, 3)} ${s.getFullYear()} – ${e.getDate()} ${MONTHS[e.getMonth()].slice(0, 3)} ${e.getFullYear()}`
}

// ---- Laying out one day's timed events side by side (overlaps share the width) ----

export interface Placed<T> {
  item: T
  top: number // minutes from the day's start
  height: number // minutes
  col: number
  cols: number
}

export function layoutDay<T extends { start: number; end: number }>(items: T[], dayStart: number, minMinutes = 20): Placed<T>[] {
  const dayEnd = addDays(dayStart, 1)
  const list = items
    .filter((x) => x.end > dayStart && x.start < dayEnd)
    .map((item) => {
      const s = Math.max(item.start, dayStart)
      const e = Math.min(Math.max(item.end, item.start + 1), dayEnd)
      const top = (s - dayStart) / 60_000
      return { item, top, height: Math.max(minMinutes, (e - s) / 60_000), col: 0, cols: 1 }
    })
    .sort((a, b) => a.top - b.top || b.height - a.height)
  // Groups of events that overlap one another; each group shares its width.
  let group: typeof list = []
  let groupEnd = -1
  const flush = () => {
    const colEnds: number[] = []
    for (const p of group) {
      let c = colEnds.findIndex((end) => end <= p.top)
      if (c < 0) ((c = colEnds.length), colEnds.push(0))
      colEnds[c] = p.top + p.height
      p.col = c
    }
    for (const p of group) p.cols = colEnds.length
    group = []
  }
  for (const p of list) {
    if (group.length && p.top >= groupEnd) flush()
    group.push(p)
    groupEnd = Math.max(groupEnd, p.top + p.height)
  }
  if (group.length) flush()
  return list
}

// ---- Month cells: all-day and multi-day bars in rows, each day's other events after ----

export const SNAP_MINUTES = 15
export const snapMinutes = (min: number, snap = SNAP_MINUTES): number => Math.round(min / snap) * snap

export const RESPONSE_WORDS: Record<CalResponse, string> = {
  accepted: 'Accepted',
  tentative: 'Tentative',
  declined: 'Declined',
  'needs-action': 'Not answered yet'
}

export const REMINDER_CHOICES: { minutes: number | null; label: string }[] = [
  { minutes: null, label: 'No reminder' },
  { minutes: 0, label: 'At the start' },
  { minutes: 5, label: '5 minutes before' },
  { minutes: 15, label: '15 minutes before' },
  { minutes: 30, label: '30 minutes before' },
  { minutes: 60, label: '1 hour before' },
  { minutes: 120, label: '2 hours before' },
  { minutes: 1440, label: '1 day before' },
  { minutes: 10080, label: '1 week before' }
]

export const SNOOZE_CHOICES: { minutes: number; label: string }[] = [
  { minutes: 5, label: '5 minutes' },
  { minutes: 10, label: '10 minutes' },
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '1 day' }
]

// The editor's "Repeat" choices, as rules for a start date.
export type RepeatChoice = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly-day' | 'monthly-nth' | 'yearly' | 'custom'
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
export function repeatRule(choice: RepeatChoice, startMs: number, until?: string, count?: number): string | undefined {
  const d = new Date(startMs)
  const nth = Math.ceil(d.getDate() / 7)
  const last = d.getDate() + 7 > new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  let r: string | undefined
  switch (choice) {
    case 'daily':
      r = 'FREQ=DAILY'
      break
    case 'weekdays':
      r = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'
      break
    case 'weekly':
      r = `FREQ=WEEKLY;BYDAY=${WD[d.getDay()]}`
      break
    case 'monthly-day':
      r = `FREQ=MONTHLY;BYMONTHDAY=${d.getDate()}`
      break
    case 'monthly-nth':
      r = `FREQ=MONTHLY;BYDAY=${last && nth > 4 ? -1 : nth}${WD[d.getDay()]}`
      break
    case 'yearly':
      r = `FREQ=YEARLY;BYMONTH=${d.getMonth() + 1};BYMONTHDAY=${d.getDate()}`
      break
    default:
      return undefined
  }
  if (count && count > 0) r += `;COUNT=${Math.min(Math.floor(count), 999)}`
  else if (until && /^\d{4}-\d{2}-\d{2}$/.test(until)) r += `;UNTIL=${until.replace(/-/g, '')}T235959`
  return r
}

export function repeatChoiceOf(rrule: string | undefined, startMs: number): RepeatChoice {
  if (!rrule) return 'none'
  const base = rrule.replace(/;(COUNT|UNTIL)=[^;]*/g, '')
  for (const c of ['daily', 'weekdays', 'weekly', 'monthly-day', 'monthly-nth', 'yearly'] as RepeatChoice[]) if (repeatRule(c, startMs) === base) return c
  return 'custom'
}

export const MAX_ICS_BYTES = 5 * 1024 * 1024

// This computer's own time zone (IANA name).
export const localZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

// An email attachment that is an invite or a calendar file (src/main/calendarInviteCore.ts reads it).
export const CAL_PART_TYPES = ['text/calendar', 'application/ics', 'text/x-vcalendar', 'application/x-ics']
export const MAX_INVITE_BYTES = 1024 * 1024
export const isCalendarAttachment = (a: { contentType?: string; name?: string; size?: number }): boolean =>
  (CAL_PART_TYPES.includes(String(a.contentType ?? '').toLowerCase()) || /\.(ics|ical|ifb|vcs)$/i.test(String(a.name ?? ''))) && (a.size ?? 0) <= MAX_INVITE_BYTES
