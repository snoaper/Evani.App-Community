// Evani.Mail's calendar: an event as the window sends it, checked and cleaned before it is stored
// (lengths capped, times well formed, only known fields kept). Electron-free.

import type { CalEventData, CalPerson, CalResponse, CalRole, CalShowAs } from '../shared/calendar'
import { parseRRule } from './calendarRecurCore'
import { isIanaZone } from './calendarTzCore'

const str = (v: unknown, max: number) => String(v ?? '').replace(/\r\n/g, '\n').slice(0, max)
const DATE = /^\d{4}-\d{2}-\d{2}$/
const WALL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/
const RID = /^(\d{8}|\d{8}T\d{6}Z)$/
const ROLES: CalRole[] = ['required', 'optional', 'chair']
const RESPONSES: CalResponse[] = ['accepted', 'tentative', 'declined', 'needs-action']
const SHOW: CalShowAs[] = ['busy', 'free', 'tentative']

function person(p: any): CalPerson | null {
  const email = str(p?.email, 320).trim().toLowerCase()
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) return null
  const name = str(p?.name, 200).replace(/[\r\n]/g, ' ').trim()
  return {
    email,
    ...(name ? { name } : {}),
    role: ROLES.includes(p?.role) ? p.role : 'required',
    response: RESPONSES.includes(p?.response) ? p.response : 'needs-action'
  }
}

export function cleanEventData(input: unknown): CalEventData {
  const d = (input ?? {}) as Record<string, any>
  const allDay = d.allDay === true
  const start = str(d.start, 25)
  const end = str(d.end, 25)
  if (allDay ? !DATE.test(start) || !DATE.test(end) : !WALL.test(start) || !WALL.test(end)) throw new Error('The event needs a start and an end.')
  const pad = (s: string) => (allDay ? s : s.length === 16 ? `${s}:00` : s)
  if (pad(end) < pad(start)) throw new Error('The event ends before it starts.')
  if (allDay && end === start) throw new Error('An all-day event lasts at least one day.')
  const tz = str(d.tz, 64)
  const zone = tz === 'UTC' || tz === 'floating' || isIanaZone(tz) ? tz : d.tzRules ? tz : 'floating'
  const rrule = d.rrule ? str(d.rrule, 1000).replace(/^RRULE:/i, '') : ''
  const people = Array.isArray(d.people) ? d.people.slice(0, 300).map(person).filter((p): p is CalPerson => !!p) : []
  const org = d.organizer ? person(d.organizer) : null
  const reminder = d.reminder === null || d.reminder === undefined ? null : Math.min(Math.max(Math.round(Number(d.reminder)), 0), 40320)
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).filter((x) => RID.test(x)).slice(0, 5000) : [])
  const exdates = list(d.exdates)
  const rdates = list(d.rdates)
  const summary = str(d.summary, 500).replace(/[\r\n]+/g, ' ').trim()
  const location = str(d.location, 1000).replace(/[\r\n]+/g, ' ').trim()
  const notes = str(d.notes, 20000)
  const category = str(d.category, 60).trim()
  const url = str(d.url, 2000).trim()
  return {
    summary: summary || '(No title)',
    allDay,
    start: pad(start),
    end: pad(end),
    tz: allDay ? 'floating' : zone || 'floating',
    ...(d.tzRules && zone === tz && !isIanaZone(tz) ? { tzRules: str(d.tzRules, 20000) } : {}),
    ...(location ? { location } : {}),
    ...(notes.trim() ? { notes } : {}),
    ...(rrule && parseRRule(rrule) ? { rrule } : {}),
    ...(exdates.length && rrule ? { exdates } : {}),
    ...(rdates.length && rrule ? { rdates } : {}),
    ...(org ? { organizer: { email: org.email, ...(org.name ? { name: org.name } : {}) } } : {}),
    ...(people.length ? { people } : {}),
    reminder: Number.isFinite(reminder as number) || reminder === null ? reminder : null,
    ...(category ? { category } : {}),
    showAs: SHOW.includes(d.showAs) ? d.showAs : 'busy',
    ...(d.status === 'cancelled' || d.status === 'tentative' || d.status === 'confirmed' ? { status: d.status } : {}),
    sequence: Math.min(Math.max(Math.floor(Number(d.sequence) || 0), 0), 1e6),
    ...(RESPONSES.includes(d.myResponse) ? { myResponse: d.myResponse } : {}),
    ...(/^https?:\/\//i.test(url) ? { url } : {}),
    ...(d.fromMail && typeof d.fromMail === 'object' && typeof d.fromMail.accountId === 'string'
      ? { fromMail: { accountId: str(d.fromMail.accountId, 100), folder: str(d.fromMail.folder, 500), uid: Math.floor(Number(d.fromMail.uid) || 0) } }
      : {})
  }
}
