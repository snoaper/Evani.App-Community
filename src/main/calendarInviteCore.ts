// Evani.Mail's calendar: meeting invites inside mail (iMIP, RFC 6047, with iTIP methods from RFC 5546),
// written in-house from the standards. Electron-free.
//
//   - An email's text/calendar part (or .ics attachment) is read into the reading pane's invite card.
//   - Accept, Tentative and Decline (for the whole series or one occurrence) make a METHOD:REPLY that
//     goes back to the organizer through the ordinary send path (mailCore.ts send, draft.calendar).
//   - REQUEST puts the meeting in your calendar with your answer; CANCEL takes it (or one occurrence)
//     off; a REPLY to a meeting you organised records that person's answer.
// Invites are untrusted mail: they are read with calendarIcsCore.ts's bounded parser.

import { isCalendarAttachment, type CalInviteView, type CalPerson, type CalResponse } from '../shared/calendar'
import { ruleWords, parseRRule } from './calendarRecurCore'
import { escapeText, foldLine, personLine, readCalendar, ridLine, unfold, utcStamp, writeComp, type ReadCalendar, type ReadEvent } from './calendarIcsCore'
import { occurrenceData, occurrencesOf, spanOf } from './calendarEventCore'
import { DEFAULT_CALENDAR, type CalendarStore } from './calendarStoreCore'

// Is this attachment an invite (or a calendar file)? One rule for the window and here.
export const isCalendarPart = isCalendarAttachment

const METHODS = ['REQUEST', 'CANCEL', 'REPLY', 'PUBLISH', 'COUNTER', 'REFRESH', 'ADD', 'DECLINECOUNTER'] as const

const lower = (s: string | undefined) => String(s ?? '').trim().toLowerCase()

// The event a card is about: the series (or single event) first, else the first occurrence given.
function mainEvent(cal: ReadCalendar): { main: ReadEvent; uid: string; all: ReadEvent[] } | null {
  const first = cal.events[0]
  if (!first) return null
  const all = cal.events.filter((e) => e.uid === first.uid)
  return { main: all.find((e) => !e.recurrenceId) ?? all[0], uid: first.uid, all }
}

export interface InviteContext {
  myAddresses: string[] // the account's own addresses (the one the mail came to first)
  store?: CalendarStore
  calendarKeyOf?: (calId: string) => string
}

export function readInvite(text: string, partId: string, ctx: InviteContext): CalInviteView | null {
  const cal = readCalendar(text, 500)
  const ev = mainEvent(cal)
  if (!ev) return null
  const { main } = ev
  const method = (METHODS as readonly string[]).includes(cal.method) ? (cal.method as CalInviteView['method']) : cal.method ? 'OTHER' : 'PUBLISH'
  const mine = ctx.myAddresses.map(lower)
  const people = main.data.people ?? []
  const me = people.find((p) => mine.includes(lower(p.email)))
  const myAddress = me?.email ?? ctx.myAddresses[0] ?? ''
  const sp = spanOf(main.data)
  const view: CalInviteView = {
    method,
    uid: ev.uid,
    summary: main.data.summary,
    ...(main.data.location ? { location: main.data.location } : {}),
    start: sp.start,
    end: sp.end,
    allDay: main.data.allDay,
    ...(main.data.allDay ? { startDate: main.data.start, endDate: main.data.end } : {}),
    tz: main.data.tz,
    repeats: main.data.rrule ? ruleWords(parseRRule(main.data.rrule)) : '',
    recurrenceId: main.recurrenceId,
    ...(main.data.organizer ? { organizer: main.data.organizer } : {}),
    people: people.slice(0, 50),
    ...(me ? { me } : {}),
    myAddress,
    inCalendar: false,
    conflicts: [],
    ...(main.data.notes ? { notes: main.data.notes.slice(0, 4000) } : {}),
    partId
  }
  if (method === 'REPLY') {
    const who = people[0]
    if (who) view.replyFrom = who
  }
  const s = ctx.store
  if (s) {
    const found = s.findUid(ev.uid)
    const row = found.find((x) => x.recurrenceId === main.recurrenceId) ?? found.find((x) => !x.recurrenceId) ?? found[0]
    if (row) {
      view.inCalendar = row.data.status !== 'cancelled'
      view.calendarKey = row.calendarKey
      view.eventId = row.id
      if (row.data.myResponse) view.myResponse = row.data.myResponse
      if (method === 'CANCEL') view.cancelledInCalendar = row.data.status === 'cancelled' || (!!main.recurrenceId && !!found.find((x) => !x.recurrenceId)?.data.exdates?.includes(main.recurrenceId))
    }
    if (method === 'REQUEST' || method === 'PUBLISH') {
      view.conflicts = s
        .range(sp.start, Math.max(sp.end, sp.start + 60_000))
        .filter((o) => o.uid !== ev.uid && !o.cancelled && o.showAs !== 'free' && !o.allDay)
        .slice(0, 3)
        .map((o) => ({ summary: o.summary, start: o.start, end: o.end }))
    }
  }
  return view
}

const VERB: Record<Exclude<CalResponse, 'needs-action'>, string> = { accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined' }
const SENTENCE: Record<Exclude<CalResponse, 'needs-action'>, string> = { accepted: 'has accepted', tentative: 'has tentatively accepted', declined: 'has declined' }

export interface ReplyMail {
  to: string // the organizer
  subject: string
  text: string
  ics: string // METHOD:REPLY
}

// The answer to an invite (RFC 5546 REPLY): only you as the attendee, with your PARTSTAT, the same
// UID and SEQUENCE, and RECURRENCE-ID when it's about one occurrence.
export function buildReply(text: string, o: { me: CalPerson; response: Exclude<CalResponse, 'needs-action'>; recurrenceId?: string; comment?: string; now?: number }): ReplyMail {
  const cal = readCalendar(text, 500)
  const ev = mainEvent(cal)
  if (!ev) throw new Error('This invite can’t be read.')
  const org = ev.main.data.organizer
  if (!org?.email) throw new Error('This invite doesn’t say who to answer.')
  const rid = o.recurrenceId ?? ev.main.recurrenceId
  // The event as written, cut down to what a reply carries.
  const src = rid ? (ev.all.find((e) => e.recurrenceId === rid) ?? ev.main) : ev.main
  const keep = new Set(['UID', 'SEQUENCE', 'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'LOCATION'])
  // One occurrence of a series the invite has no own part for: its times are worked out (in UTC).
  const ownComp = src.recurrenceId === (rid ?? '')
  const timeProps = new Set(['DTSTART', 'DTEND', 'DURATION'])
  const lines = ['BEGIN:VEVENT']
  for (const p of src.comp.props) if (keep.has(p.name) && (ownComp || !timeProps.has(p.name))) lines.push(...writeComp({ name: 'X', props: [p], comps: [] }).slice(1, -1))
  if (!ownComp && rid) {
    const occ = occurrenceData(ev.main.data, rid)
    const sp = spanOf(occ)
    if (occ.allDay) lines.push(`DTSTART;VALUE=DATE:${rid.slice(0, 8)}`)
    else if (Number.isFinite(sp.start)) lines.push(`DTSTART:${utcStamp(sp.start)}`, `DTEND:${utcStamp(sp.end)}`)
  }
  if (!src.comp.props.some((p) => p.name === 'SEQUENCE')) lines.push('SEQUENCE:0')
  if (rid && !src.comp.props.some((p) => p.name === 'RECURRENCE-ID')) lines.push(ridLine('RECURRENCE-ID', rid))
  else if (rid) lines.push(...writeComp({ name: 'X', props: src.comp.props.filter((p) => p.name === 'RECURRENCE-ID'), comps: [] }).slice(1, -1))
  lines.push(`DTSTAMP:${utcStamp(o.now ?? Date.now())}`)
  lines.push(personLine('ORGANIZER', org))
  lines.push(personLine('ATTENDEE', { ...o.me, response: o.response, role: o.me.role ?? 'required' }))
  if (o.comment) lines.push(`COMMENT:${escapeText(o.comment.slice(0, 2000))}`)
  lines.push(`REQUEST-STATUS:2.0;Success`)
  lines.push('END:VEVENT')
  const tzs = [...cal.zones.raw.values()].flatMap((z) => unfold(z))
  const all = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Evani//Evani.Mail Calendar//EN', 'METHOD:REPLY', ...tzs, ...lines, 'END:VCALENDAR']
  const ics = all.map(foldLine).join('\r\n') + '\r\n'
  const who = o.me.name || o.me.email
  const when = rid ? ' (one occurrence)' : ''
  return {
    to: org.email,
    subject: `${VERB[o.response]}: ${ev.main.data.summary}${when}`,
    text: `${who} ${SENTENCE[o.response]} this invitation${when ? ' for one occurrence' : ''}.${o.comment ? `\n\n${o.comment}` : ''}`,
    ics
  }
}

// ---- Putting invites in the calendar ----

export interface ApplyResult {
  calendarId: string
  eventId?: number
  changed: number
}

// REQUEST (or PUBLISH / "Add to calendar"): the meeting goes into the calendar (the one it is already
// in, else the account's own), with your answer; your own reminder and category are kept on updates.
export function applyRequest(store: CalendarStore, text: string, o: { myAddresses: string[]; response?: CalResponse; recurrenceId?: string; calendarId?: string; fromMail?: { accountId: string; folder: string; uid: number } }): ApplyResult {
  const cal = readCalendar(text, 2000)
  const ev = mainEvent(cal)
  if (!ev) throw new Error('This invite can’t be read.')
  const mine = o.myAddresses.map(lower)
  const existing = store.findUid(ev.uid).filter((x) => !x.readOnly)
  const calId = existing[0]?.calendarKey.slice(existing[0].calendarKey.lastIndexOf(':') + 1) ?? o.calendarId ?? DEFAULT_CALENDAR
  const withMe = (data: ReadEvent['data'], response?: CalResponse): ReadEvent['data'] => {
    const people = (data.people ?? []).map((p) => (response && mine.includes(lower(p.email)) ? { ...p, response } : p))
    return {
      ...data,
      people,
      ...(response ? { myResponse: response } : {}),
      ...(response === 'tentative' && data.showAs !== 'free' ? { showAs: 'tentative' as const } : {}),
      ...(o.fromMail ? { fromMail: o.fromMail } : {})
    }
  }
  const keep = (old: ReadEvent['data']) => ({
    ...(old.reminder !== undefined ? { reminder: old.reminder } : {}),
    ...(old.category ? { category: old.category } : {}),
    ...(old.myResponse && !o.response ? { myResponse: old.myResponse } : {})
  })
  let changed = 0
  let eventId: number | undefined
  if (o.recurrenceId && !ev.all.some((e) => e.recurrenceId === o.recurrenceId)) {
    // An answer for one occurrence of a series: that occurrence gets its own row.
    const series = ev.all.find((e) => !e.recurrenceId)
    if (!series) throw new Error('This invite has no series to pick an occurrence from.')
    // the series keeps the answer it had (this answer is for one occurrence only)
    const r = store.upsert(calId, { ...series, data: withMe(series.data) }, { keep: (old) => ({ ...keep(old), ...(old.myResponse ? { myResponse: old.myResponse } : {}), ...(old.people ? { people: old.people } : {}), ...(old.showAs ? { showAs: old.showAs } : {}) }) })
    if (r !== 'skipped') changed++
    const master = store.series(calId, ev.uid).master
    if (master) {
      const occ = occurrenceData(master.data, o.recurrenceId)
      eventId = store.editOccurrence(master.id, o.recurrenceId, withMe({ ...occ, sequence: series.sequence }, o.response))
      changed++
    }
    return { calendarId: calId, eventId, changed }
  }
  for (const e of ev.all) {
    const isTarget = !o.recurrenceId || e.recurrenceId === o.recurrenceId
    const r = store.upsert(calId, { ...e, data: withMe(e.data, isTarget ? o.response : undefined) }, { keep })
    if (r !== 'skipped') changed++
  }
  const s = store.series(calId, ev.uid)
  eventId = (o.recurrenceId ? s.overrides.find((x) => x.recurrenceId === o.recurrenceId)?.id : undefined) ?? s.master?.id ?? s.overrides[0]?.id
  return { calendarId: calId, eventId, changed }
}

// CANCEL: the whole meeting, or one occurrence of it, is marked cancelled (kept so the card can say so;
// "Remove from calendar" then deletes it).
export function applyCancel(store: CalendarStore, text: string): number {
  const cal = readCalendar(text, 2000)
  const ev = mainEvent(cal)
  if (!ev) return 0
  let n = 0
  for (const row of store.findUid(ev.uid)) {
    if (row.readOnly) continue
    const rids = ev.all.map((e) => e.recurrenceId)
    if (rids.includes('')) {
      store.update(row.id, { ...row.data, status: 'cancelled' })
      n++
    } else if (!row.recurrenceId) {
      for (const rid of rids) {
        const have = store.findUid(ev.uid).find((x) => x.recurrenceId === rid)
        if (have) store.update(have.id, { ...have.data, status: 'cancelled' })
        else store.editOccurrence(row.id, rid, { ...occurrenceData(row.data, rid), status: 'cancelled' })
        n++
      }
    }
  }
  return n
}

// A REPLY to a meeting you organised: that attendee's answer is recorded on your copy.
export function applyReply(store: CalendarStore, text: string): number {
  const cal = readCalendar(text, 50)
  const ev = mainEvent(cal)
  const who = ev?.main.data.people?.[0]
  if (!ev || !who) return 0
  let n = 0
  for (const row of store.findUid(ev.uid)) {
    if (row.readOnly) continue
    if (ev.main.recurrenceId && row.recurrenceId !== ev.main.recurrenceId && row.recurrenceId) continue
    if (ev.main.recurrenceId && !row.recurrenceId) {
      const occ = occurrenceData(row.data, ev.main.recurrenceId)
      const people = (occ.people ?? []).map((p) => (lower(p.email) === lower(who.email) ? { ...p, response: who.response } : p))
      if (people.some((p) => lower(p.email) === lower(who.email))) (store.editOccurrence(row.id, ev.main.recurrenceId, { ...occ, people }), n++)
      continue
    }
    const people = (row.data.people ?? []).map((p) => (lower(p.email) === lower(who.email) ? { ...p, response: who.response } : p))
    if (JSON.stringify(people) !== JSON.stringify(row.data.people ?? [])) (store.update(row.id, { ...row.data, people }), n++)
  }
  return n
}

// The occurrences of a series an answer can be for (the next few from now), for the card's picker.
export function upcomingOccurrences(text: string, from: number, count = 8): { recurrenceId: string; start: number }[] {
  const cal = readCalendar(text, 500)
  const ev = mainEvent(cal)
  if (!ev || !ev.main.data.rrule) return []
  const fake = { id: 0, calendarKey: 'x', uid: ev.uid, recurrenceId: '', data: ev.main.data, readOnly: true }
  return occurrencesOf(fake, [], from, from + 400 * 86_400_000, count).map((o) => ({ recurrenceId: o.recurrenceId, start: o.start }))
}

