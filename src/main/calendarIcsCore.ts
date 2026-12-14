// Evani.Mail's calendar: reading and writing iCalendar (.ics, RFC 5545), written in-house from the
// standard (no library code). Electron-free. Files and invites are untrusted: everything is bounded
// (size, lines, components, depth, list lengths) and anything odd is skipped, never thrown at the user.

import { MAX_ICS_BYTES, type CalEventData, type CalPerson, type CalResponse, type CalRole, type CalShowAs } from '../shared/calendar'
import { parseOffset, resolveZone, vtimezoneFor, ianaFor, isIanaZone, type Observance, type Zone } from './calendarTzCore'
import { parseRRule, type Wall } from './calendarRecurCore'

export interface IcsProp {
  name: string // upper case
  params: Record<string, string> // names upper case; a list stays comma-joined
  value: string // still escaped (TEXT values: unescapeText)
}
export interface IcsComp {
  name: string
  props: IcsProp[]
  comps: IcsComp[]
}

const MAX_LINES = 200_000
const MAX_COMPS = 20_000
const MAX_DEPTH = 8
const MAX_TEXT = 20_000 // characters kept of a SUMMARY / DESCRIPTION / LOCATION
const MAX_PEOPLE = 500

// ---- Lines ----

export function unfold(text: string): string[] {
  const src = String(text ?? '').replace(/^﻿/, '')
  const out: string[] = []
  for (const line of src.split(/\r\n|\n|\r/)) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) out[out.length - 1] += line.slice(1)
    else if (line.length) out.push(line)
    if (out.length > MAX_LINES) break
  }
  return out
}

export function parseLine(line: string): IcsProp | null {
  // name *(";" param) ":" value, where param values may be "quoted" (and hold ; : ,)
  let i = 0
  const n = line.length
  const nameEnd = line.slice(0, 200).search(/[;:]/)
  if (nameEnd <= 0) return null
  const name = line.slice(0, nameEnd).toUpperCase()
  if (!/^[A-Z0-9-]+$/.test(name)) return null
  i = nameEnd
  const params: Record<string, string> = {}
  let guard = 0
  while (i < n && line[i] === ';' && guard++ < 50) {
    i++
    const eq = line.indexOf('=', i)
    if (eq < 0) return null
    const pname = line.slice(i, eq).toUpperCase()
    i = eq + 1
    const values: string[] = []
    for (;;) {
      if (line[i] === '"') {
        const close = line.indexOf('"', i + 1)
        if (close < 0) return null
        values.push(line.slice(i + 1, close))
        i = close + 1
      } else {
        let j = i
        while (j < n && line[j] !== ',' && line[j] !== ';' && line[j] !== ':') j++
        values.push(line.slice(i, j))
        i = j
      }
      if (line[i] === ',') {
        i++
        continue
      }
      break
    }
    if (/^[A-Z0-9-]+$/.test(pname)) params[pname] = values.join(',').slice(0, 2000)
  }
  if (line[i] !== ':') return null
  return { name, params, value: line.slice(i + 1) }
}

export function parseIcs(text: string): IcsComp[] {
  if (typeof text !== 'string' || text.length > MAX_ICS_BYTES) return []
  const roots: IcsComp[] = []
  const stack: IcsComp[] = []
  let count = 0
  for (const line of unfold(text)) {
    const p = parseLine(line)
    if (!p) continue
    if (p.name === 'BEGIN') {
      const c: IcsComp = { name: p.value.trim().toUpperCase().slice(0, 60), props: [], comps: [] }
      if (++count > MAX_COMPS || stack.length >= MAX_DEPTH) break
      if (stack.length) stack[stack.length - 1].comps.push(c)
      else roots.push(c)
      stack.push(c)
    } else if (p.name === 'END') {
      const name = p.value.trim().toUpperCase()
      // close up to the matching one (a missing END closes with its parent)
      const at = stack.map((c) => c.name).lastIndexOf(name)
      if (at >= 0) stack.length = at
    } else if (stack.length) {
      const cur = stack[stack.length - 1]
      if (cur.props.length < 5000) cur.props.push(p)
    }
  }
  return roots
}

export const unescapeText = (v: string): string =>
  String(v ?? '')
    .replace(/\\([nN]|[,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c))
    .slice(0, MAX_TEXT)

export const escapeText = (v: string): string =>
  String(v ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')

const prop = (c: IcsComp, name: string) => c.props.find((p) => p.name === name)
const props = (c: IcsComp, name: string) => c.props.filter((p) => p.name === name)
const text = (c: IcsComp, name: string) => {
  const p = prop(c, name)
  return p ? unescapeText(p.value).trim() : ''
}

// ---- Dates ----

export interface IcsTime {
  dateOnly: boolean
  utc: boolean
  wall: Wall
  tzid?: string
}

export function parseTime(value: string, params: Record<string, string> = {}): IcsTime | null {
  const v = String(value ?? '').trim()
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/)
  if (!m) return null
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1000) return null
  const dateOnly = !m[4] || params.VALUE === 'DATE'
  const wall = { y, m: mo, d, h: dateOnly ? 0 : Math.min(23, +m[4]), mi: dateOnly ? 0 : Math.min(59, +m[5]), s: dateOnly ? 0 : Math.min(59, +(m[6] ?? 0)) }
  return { dateOnly, utc: !!m[7] && !dateOnly, wall, ...(params.TZID && !m[7] ? { tzid: params.TZID } : {}) }
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
export const isoDate = (w: Wall) => `${pad(w.y, 4)}-${pad(w.m)}-${pad(w.d)}`
export const isoWall = (w: Wall) => `${isoDate(w)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`
export const icsDate = (w: Wall) => `${pad(w.y, 4)}${pad(w.m)}${pad(w.d)}`
export const icsWall = (w: Wall) => `${icsDate(w)}T${pad(w.h)}${pad(w.mi)}${pad(w.s)}`
export function wallOfIso(s: string): Wall | null {
  const m = String(s ?? '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/)
  return m ? { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) } : null
}
export const utcStamp = (ms: number): string => {
  const t = new Date(ms)
  return `${pad(t.getUTCFullYear(), 4)}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}T${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}${pad(t.getUTCSeconds())}Z`
}
export const fromUtcStamp = (s: string): number => {
  const m = String(s).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN
}

// Durations: "PT1H30M", "-PT15M", "P1D", "P1W".
export function parseDuration(v: string): number | null {
  const m = String(v ?? '').trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/)
  if (!m || m[0] === 'P' || /P$|T$/.test(m[0])) return null
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000
  return m[1] === '-' ? -ms : ms
}

// ---- Time zones in a file ----

export interface FileZones {
  rules: Map<string, Observance[]>
  raw: Map<string, string> // each VTIMEZONE as written (kept with events whose zone has no IANA name)
}

export function fileZones(cal: IcsComp): FileZones {
  const rules = new Map<string, Observance[]>()
  const raw = new Map<string, string>()
  for (const tz of cal.comps.filter((c) => c.name === 'VTIMEZONE').slice(0, 100)) {
    const id = text(tz, 'TZID')
    if (!id) continue
    const obs: Observance[] = []
    for (const o of tz.comps.filter((c) => c.name === 'STANDARD' || c.name === 'DAYLIGHT').slice(0, 40)) {
      const st = prop(o, 'DTSTART')
      const t = st ? parseTime(st.value) : null
      const from = parseOffset(prop(o, 'TZOFFSETFROM')?.value ?? '')
      const to = parseOffset(prop(o, 'TZOFFSETTO')?.value ?? '')
      if (!t || !Number.isFinite(from) || !Number.isFinite(to)) continue
      const rr = prop(o, 'RRULE')?.value
      const rdates = props(o, 'RDATE')
        .flatMap((p) => p.value.split(','))
        .map((v) => parseTime(v)?.wall)
        .filter((w): w is Wall => !!w)
        .slice(0, 50)
      obs.push({ start: t.wall, from, to, ...(rr ? { rrule: rr } : {}), ...(rdates.length ? { rdates } : {}) })
    }
    rules.set(id, obs)
    raw.set(id, writeComp(tz).join('\r\n'))
  }
  return { rules, raw }
}

export function zoneOf(t: IcsTime, zones?: FileZones): Zone {
  if (t.utc) return resolveZone('UTC')
  if (!t.tzid) return resolveZone('floating')
  return resolveZone(t.tzid, zones?.rules.get(t.tzid))
}

export const instantOf = (t: IcsTime, zones?: FileZones): number => (t.dateOnly ? Date.UTC(t.wall.y, t.wall.m - 1, t.wall.d) : zoneOf(t, zones).toUtc(t.wall))

// A recurrence id in our one form: "YYYYMMDD" for dates, the UTC stamp for times.
export function recurrenceKey(t: IcsTime, zones?: FileZones): string {
  return t.dateOnly ? icsDate(t.wall) : utcStamp(zoneOf(t, zones).toUtc(t.wall))
}

// The zone we store for a time: an IANA name when there is one, else the file's own name with its rules.
function storedZone(t: IcsTime, zones?: FileZones): { tz: string; tzRules?: string } {
  if (t.dateOnly) return { tz: 'floating' }
  if (t.utc) return { tz: 'UTC' }
  if (!t.tzid) return { tz: 'floating' }
  const iana = ianaFor(t.tzid)
  if (iana) return { tz: iana }
  const raw = zones?.raw.get(t.tzid)
  return raw ? { tz: t.tzid, tzRules: raw } : { tz: 'floating' }
}

// ---- People ----

const mailto = (v: string) => String(v ?? '').replace(/^mailto:/i, '').trim().toLowerCase().slice(0, 320)
const ROLE: Record<string, CalRole> = { 'REQ-PARTICIPANT': 'required', 'OPT-PARTICIPANT': 'optional', CHAIR: 'chair', 'NON-PARTICIPANT': 'optional' }
const PARTSTAT: Record<string, CalResponse> = { ACCEPTED: 'accepted', TENTATIVE: 'tentative', DECLINED: 'declined', 'NEEDS-ACTION': 'needs-action', DELEGATED: 'declined' }
export const PARTSTAT_OF: Record<CalResponse, string> = { accepted: 'ACCEPTED', tentative: 'TENTATIVE', declined: 'DECLINED', 'needs-action': 'NEEDS-ACTION' }

export function personOf(p: IcsProp): CalPerson | null {
  const email = mailto(p.value)
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return null
  const name = (p.params.CN ?? '').replace(/^"|"$/g, '').trim().slice(0, 200)
  const role = ROLE[(p.params.ROLE ?? 'REQ-PARTICIPANT').toUpperCase()] ?? 'required'
  const response = PARTSTAT[(p.params.PARTSTAT ?? 'NEEDS-ACTION').toUpperCase()] ?? 'needs-action'
  return { email, ...(name && name.toLowerCase() !== email ? { name } : {}), role, response }
}

// ---- One VEVENT to our event ----

export interface ReadEvent {
  uid: string
  recurrenceId: string // "" for a single event or a series
  data: CalEventData
  sequence: number
  stamp: number // DTSTAMP (ms) or 0
  comp: IcsComp // as written (for replies)
}

const busyOf = (c: IcsComp): CalShowAs => {
  const ms = (prop(c, 'X-MICROSOFT-CDO-BUSYSTATUS')?.value ?? '').trim().toUpperCase()
  if (ms === 'FREE') return 'free'
  if (ms === 'TENTATIVE') return 'tentative'
  if (ms === 'BUSY' || ms === 'OOF') return 'busy'
  return (prop(c, 'TRANSP')?.value ?? '').trim().toUpperCase() === 'TRANSPARENT' ? 'free' : 'busy'
}

export function readEvent(c: IcsComp, zones?: FileZones): ReadEvent | null {
  const uid = (prop(c, 'UID')?.value ?? '').trim().slice(0, 500)
  const ds = prop(c, 'DTSTART')
  const start = ds ? parseTime(ds.value, ds.params) : null
  if (!start) return null
  const de = prop(c, 'DTEND') ?? prop(c, 'DUE')
  let end = de ? parseTime(de.value, de.params) : null
  const dur = parseDuration(prop(c, 'DURATION')?.value ?? '')
  const z = storedZone(start, zones)
  const startMs = instantOf(start, zones)
  let endMs: number
  if (end && end.dateOnly === start.dateOnly) endMs = instantOf(end, zones)
  else if (dur !== null) endMs = startMs + dur
  else endMs = start.dateOnly ? startMs + 86_400_000 : startMs
  if (!(endMs >= startMs)) endMs = start.dateOnly ? startMs + 86_400_000 : startMs
  if (endMs - startMs > 3 * 366 * 86_400_000) endMs = startMs + 3 * 366 * 86_400_000
  let startStr: string
  let endStr: string
  if (start.dateOnly) {
    startStr = isoDate(start.wall)
    const e = new Date(Math.max(endMs, startMs + 86_400_000))
    endStr = `${pad(e.getUTCFullYear(), 4)}-${pad(e.getUTCMonth() + 1)}-${pad(e.getUTCDate())}`
  } else {
    startStr = isoWall(start.wall)
    const zone = resolveZone(z.tz, z.tzRules ? zones?.rules.get(z.tz) : undefined)
    endStr = isoWall(zone.toWall(endMs))
  }
  const rr = prop(c, 'RRULE')?.value
  const rrule = rr && parseRRule(rr) ? rr.trim().slice(0, 1000) : undefined
  const listOf = (name: string) =>
    props(c, name)
      .flatMap((p) => p.value.split(',').map((v) => parseTime(v, p.params)))
      .filter((t): t is IcsTime => !!t)
      .slice(0, 2000)
      .map((t) => recurrenceKey(t, zones))
  const exdates = listOf('EXDATE')
  const rdates = listOf('RDATE')
  const rid = prop(c, 'RECURRENCE-ID')
  const ridT = rid ? parseTime(rid.value, rid.params) : null
  const organizer = prop(c, 'ORGANIZER')
  const org = organizer ? personOf(organizer) : null
  const people = props(c, 'ATTENDEE')
    .slice(0, MAX_PEOPLE)
    .map(personOf)
    .filter((p): p is CalPerson => !!p)
  // The first reminder that counts back from the start.
  let reminder: number | null = null
  for (const a of c.comps.filter((x) => x.name === 'VALARM').slice(0, 10)) {
    const tr = prop(a, 'TRIGGER')
    if (!tr || (tr.params.RELATED ?? 'START').toUpperCase() !== 'START' || tr.params.VALUE === 'DATE-TIME') continue
    const ms = parseDuration(tr.value)
    if (ms !== null && ms <= 0) {
      reminder = Math.round(-ms / 60_000)
      break
    }
  }
  const status = (prop(c, 'STATUS')?.value ?? '').trim().toUpperCase()
  const seq = Number((prop(c, 'SEQUENCE')?.value ?? '0').trim())
  const stamp = prop(c, 'DTSTAMP')
  const cat = text(c, 'CATEGORIES').split(',')[0]?.trim()
  const url = (prop(c, 'URL')?.value ?? '').trim()
  const data: CalEventData = {
    summary: text(c, 'SUMMARY').slice(0, 500) || '(No title)',
    allDay: start.dateOnly,
    start: startStr,
    end: endStr,
    tz: z.tz,
    ...(z.tzRules ? { tzRules: z.tzRules } : {}),
    ...(text(c, 'LOCATION') ? { location: text(c, 'LOCATION').slice(0, 1000) } : {}),
    ...(text(c, 'DESCRIPTION') ? { notes: unescapeText(prop(c, 'DESCRIPTION')!.value) } : {}),
    ...(rrule && !ridT ? { rrule } : {}),
    ...(exdates.length && !ridT ? { exdates } : {}),
    ...(rdates.length && !ridT ? { rdates } : {}),
    ...(org ? { organizer: { email: org.email, ...(org.name ? { name: org.name } : {}) } } : {}),
    ...(people.length ? { people } : {}),
    reminder,
    ...(cat ? { category: cat.slice(0, 60) } : {}),
    showAs: busyOf(c),
    ...(status === 'CANCELLED' ? { status: 'cancelled' as const } : status === 'TENTATIVE' ? { status: 'tentative' as const } : {}),
    sequence: Number.isFinite(seq) && seq >= 0 ? Math.min(seq, 1e6) : 0,
    ...(/^https?:\/\//i.test(url) ? { url: url.slice(0, 2000) } : {})
  }
  return {
    uid: uid || `evani-${startMs}-${Math.abs(hash(data.summary))}`,
    recurrenceId: ridT ? recurrenceKey(ridT, zones) : '',
    data,
    sequence: data.sequence ?? 0,
    stamp: stamp ? (fromUtcStamp(stamp.value.trim()) || 0) : 0,
    comp: c
  }
}

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}

export interface ReadCalendar {
  method: string // "" when none
  name: string // X-WR-CALNAME
  events: ReadEvent[]
  zones: FileZones
}

// Every event in a file (all its VCALENDARs).
export function readCalendar(textIn: string, max = 20_000): ReadCalendar {
  const roots = parseIcs(textIn)
  const out: ReadCalendar = { method: '', name: '', events: [], zones: { rules: new Map(), raw: new Map() } }
  for (const cal of roots.filter((r) => r.name === 'VCALENDAR')) {
    const z = fileZones(cal)
    for (const [k, v] of z.rules) out.zones.rules.set(k, v)
    for (const [k, v] of z.raw) out.zones.raw.set(k, v)
    out.method ||= (prop(cal, 'METHOD')?.value ?? '').trim().toUpperCase()
    out.name ||= text(cal, 'X-WR-CALNAME').slice(0, 100)
    for (const ev of cal.comps.filter((c) => c.name === 'VEVENT')) {
      if (out.events.length >= max) break
      const e = readEvent(ev, out.zones)
      if (e) out.events.push(e)
    }
  }
  return out
}

// ---- Writing ----

// One content line, folded at 75 octets without splitting a UTF-8 character.
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= 75) return line
  const out: string[] = []
  let cur = ''
  let curBytes = 0
  let limit = 75
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (curBytes + b > limit) {
      out.push(cur)
      cur = ''
      curBytes = 0
      limit = 74 // the leading space counts
    }
    cur += ch
    curBytes += b
  }
  out.push(cur)
  return out.join('\r\n ')
}

const paramValue = (v: string) => (/[;:,"]/.test(v) ? `"${v.replace(/"/g, "'")}"` : v)

export function writeComp(c: IcsComp): string[] {
  const lines = [`BEGIN:${c.name}`]
  for (const p of c.props) lines.push(`${p.name}${Object.entries(p.params).map(([k, v]) => `;${k}=${paramValue(v)}`).join('')}:${p.value}`)
  for (const k of c.comps) lines.push(...writeComp(k))
  lines.push(`END:${c.name}`)
  return lines
}

export const ROLE_OF: Record<CalRole, string> = { required: 'REQ-PARTICIPANT', optional: 'OPT-PARTICIPANT', chair: 'CHAIR' }

export function personLine(name: 'ORGANIZER' | 'ATTENDEE', p: CalPerson, extra: Record<string, string> = {}): string {
  const params: string[] = []
  if (p.name) params.push(`CN=${paramValue(p.name.replace(/[\r\n]/g, ' '))}`)
  if (name === 'ATTENDEE') {
    params.push(`ROLE=${ROLE_OF[p.role ?? 'required']}`)
    params.push(`PARTSTAT=${PARTSTAT_OF[p.response ?? 'needs-action']}`)
  }
  for (const [k, v] of Object.entries(extra)) params.push(`${k}=${paramValue(v)}`)
  return `${name}${params.map((x) => `;${x}`).join('')}:mailto:${p.email}`
}

// A time property as written for an event's zone.
export function timeLine(name: string, iso: string, data: Pick<CalEventData, 'allDay' | 'tz'>): string {
  const w = wallOfIso(iso)
  if (!w) return `${name}:19700101T000000Z`
  if (data.allDay) return `${name};VALUE=DATE:${icsDate(w)}`
  if (data.tz === 'UTC') return `${name}:${icsWall(w)}Z`
  if (!data.tz || data.tz === 'floating') return `${name}:${icsWall(w)}`
  return `${name};TZID=${paramValue(data.tz)}:${icsWall(w)}`
}

// A recurrence id (our form) as a property.
export function ridLine(name: string, rid: string): string {
  return /^\d{8}$/.test(rid) ? `${name};VALUE=DATE:${rid}` : `${name}:${rid}`
}

export interface WriteEvent {
  uid: string
  recurrenceId: string
  data: CalEventData
}

export function eventLines(e: WriteEvent, now = Date.now()): string[] {
  const d = e.data
  const lines = ['BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${utcStamp(now)}`]
  if (e.recurrenceId) lines.push(ridLine('RECURRENCE-ID', e.recurrenceId))
  lines.push(timeLine('DTSTART', d.start, d), timeLine('DTEND', d.end, d))
  lines.push(`SUMMARY:${escapeText(d.summary)}`)
  if (d.location) lines.push(`LOCATION:${escapeText(d.location)}`)
  if (d.notes) lines.push(`DESCRIPTION:${escapeText(d.notes)}`)
  if (d.rrule && !e.recurrenceId) lines.push(`RRULE:${d.rrule}`)
  for (const x of e.recurrenceId ? [] : (d.exdates ?? [])) lines.push(ridLine('EXDATE', x))
  for (const x of e.recurrenceId ? [] : (d.rdates ?? [])) lines.push(ridLine('RDATE', x))
  if (d.organizer) lines.push(personLine('ORGANIZER', d.organizer))
  for (const p of d.people ?? []) lines.push(personLine('ATTENDEE', p, p.response === 'needs-action' ? { RSVP: 'TRUE' } : {}))
  if (d.category) lines.push(`CATEGORIES:${escapeText(d.category)}`)
  lines.push(`TRANSP:${d.showAs === 'free' ? 'TRANSPARENT' : 'OPAQUE'}`)
  lines.push(`X-MICROSOFT-CDO-BUSYSTATUS:${d.showAs === 'free' ? 'FREE' : d.showAs === 'tentative' ? 'TENTATIVE' : 'BUSY'}`)
  if (d.status) lines.push(`STATUS:${d.status.toUpperCase()}`)
  lines.push(`SEQUENCE:${d.sequence ?? 0}`)
  if (d.url) lines.push(`URL:${d.url}`)
  if (typeof d.reminder === 'number' && d.reminder >= 0)
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escapeText(d.summary)}`, `TRIGGER:-PT${Math.round(d.reminder)}M`, 'END:VALARM')
  lines.push('END:VEVENT')
  return lines
}

// The zones a set of events uses, as VTIMEZONEs (IANA ones made from the zone data; others as given).
export function zoneLines(events: WriteEvent[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const e of events) {
    const tz = e.data.tz
    if (e.data.allDay || !tz || tz === 'UTC' || tz === 'floating' || seen.has(tz)) continue
    seen.add(tz)
    if (e.data.tzRules) out.push(...unfold(e.data.tzRules))
    else if (isIanaZone(tz)) {
      const y = wallOfIso(e.data.start)?.y ?? new Date().getUTCFullYear()
      out.push(...vtimezoneFor(tz, y))
    }
  }
  return out
}

export function writeCalendar(o: { method?: string; name?: string; events: WriteEvent[]; now?: number }): string {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Evani//Evani.Mail Calendar//EN', 'CALSCALE:GREGORIAN']
  if (o.method) lines.push(`METHOD:${o.method}`)
  if (o.name) lines.push(`X-WR-CALNAME:${escapeText(o.name)}`)
  lines.push(...zoneLines(o.events))
  for (const e of o.events) lines.push(...eventLines(e, o.now))
  lines.push('END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}
