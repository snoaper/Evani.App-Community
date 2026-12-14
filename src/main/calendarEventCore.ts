// Evani.Mail's calendar: from stored events to the occurrences a range shows (series expanded, removed
// dates dropped, edited occurrences put in their place). Electron-free.

import type { CalEventData, CalOccurrence } from '../shared/calendar'
import { expandRule, parseRRule, wallFromKey, wallKey, type Wall } from './calendarRecurCore'
import { resolveZone, type Zone } from './calendarTzCore'
import { fileZones, fromUtcStamp, parseIcs, utcStamp, wallOfIso } from './calendarIcsCore'

export interface StoredEvent {
  id: number
  calendarKey: string
  uid: string
  recurrenceId: string
  data: CalEventData
  readOnly: boolean
}

const zoneCache = new Map<string, Zone>()
export function zoneOfData(d: Pick<CalEventData, 'tz' | 'tzRules'>): Zone {
  if (!d.tzRules) return resolveZone(d.tz)
  const key = `${d.tz}\0${d.tzRules}`
  let z = zoneCache.get(key)
  if (!z) {
    const cal = parseIcs(`BEGIN:VCALENDAR\r\n${d.tzRules}\r\nEND:VCALENDAR`)[0]
    z = resolveZone(d.tz, cal ? fileZones(cal).rules.get(d.tz) : undefined)
    if (zoneCache.size > 200) zoneCache.clear()
    zoneCache.set(key, z)
  }
  return z
}

const localMidnight = (w: Wall) => new Date(w.y, w.m - 1, w.d).getTime()
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const dateRid = (w: Wall) => `${pad(w.y, 4)}${pad(w.m)}${pad(w.d)}`
const isoOfDateRid = (rid: string) => `${rid.slice(0, 4)}-${rid.slice(4, 6)}-${rid.slice(6, 8)}`
const wallOfDateRid = (rid: string): Wall => ({ y: +rid.slice(0, 4), m: +rid.slice(4, 6), d: +rid.slice(6, 8), h: 0, mi: 0, s: 0 })

// A single event's own start and end (ms; all-day: this computer's midnights).
export function spanOf(d: CalEventData): { start: number; end: number } {
  const s = wallOfIso(d.start)
  const e = wallOfIso(d.end) ?? s
  if (!s || !e) return { start: 0, end: 0 }
  if (d.allDay) {
    const start = localMidnight(s)
    return { start, end: Math.max(localMidnight(e), start + 86_400_000 - 3_600_000) }
  }
  const z = zoneOfData(d)
  const start = z.toUtc(s)
  return { start, end: Math.max(start, z.toUtc(e)) }
}

// The id of the occurrence that starts at this wall time (our recurrence-id form).
export function ridAt(d: CalEventData, w: Wall): string {
  return d.allDay ? dateRid(w) : utcStamp(zoneOfData(d).toUtc(w))
}

// An occurrence's original start (ms; all-day: local midnight) from its recurrence id.
export function ridStart(d: CalEventData, rid: string): number {
  if (/^\d{8}$/.test(rid)) return localMidnight(wallOfDateRid(rid))
  return fromUtcStamp(rid)
}

// The start and end walls (ISO) of one occurrence of a series, by its recurrence id: what an edited
// occurrence starts from.
export function occurrenceData(master: CalEventData, rid: string): CalEventData {
  const s = wallOfIso(master.start)
  const e = wallOfIso(master.end)
  if (!s || !e) return { ...master }
  const { rrule: _r, exdates: _x, rdates: _rd, ...rest } = master
  if (master.allDay) {
    const days = Math.round((Date.UTC(e.y, e.m - 1, e.d) - Date.UTC(s.y, s.m - 1, s.d)) / 86_400_000)
    const w = wallOfDateRid(rid)
    const end = new Date(Date.UTC(w.y, w.m - 1, w.d + Math.max(1, days)))
    return { ...rest, start: isoOfDateRid(rid), end: `${end.getUTCFullYear()}-${pad(end.getUTCMonth() + 1)}-${pad(end.getUTCDate())}` }
  }
  const z = zoneOfData(master)
  const dur = z.toUtc(e) - z.toUtc(s)
  const startMs = fromUtcStamp(rid)
  if (!Number.isFinite(startMs)) return { ...rest }
  const iso = (w: Wall) => `${pad(w.y, 4)}-${pad(w.m)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`
  return { ...rest, start: iso(z.toWall(startMs)), end: iso(z.toWall(startMs + dur)) }
}

function occ(ev: StoredEvent, rid: string, start: number, end: number, repeats: boolean, changed: boolean): CalOccurrence {
  const d = ev.data
  const sd = d.allDay ? wallOfIso(d.start) : null
  return {
    key: `${ev.calendarKey}|${ev.id}|${rid}`,
    calendarKey: ev.calendarKey,
    eventId: ev.id,
    uid: ev.uid,
    recurrenceId: rid,
    start,
    end,
    allDay: d.allDay,
    ...(d.allDay && sd ? { startDate: new Date(start).toISOString().slice(0, 10), endDate: new Date(end).toISOString().slice(0, 10) } : {}),
    summary: d.summary,
    ...(d.location ? { location: d.location } : {}),
    showAs: d.showAs ?? 'busy',
    ...(d.category ? { category: d.category } : {}),
    repeats,
    changed,
    cancelled: d.status === 'cancelled',
    ...(d.myResponse ? { myResponse: d.myResponse } : {}),
    readOnly: ev.readOnly,
    hasPeople: !!d.people?.length,
    reminder: d.reminder ?? null
  }
}

// Local all-day dates as strings for the grid (yyyy-mm-dd of local midnights).
function fixDates(o: CalOccurrence): CalOccurrence {
  if (!o.allDay) return o
  const f = (t: number) => {
    const x = new Date(t)
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`
  }
  return { ...o, startDate: f(o.start), endDate: f(o.end) }
}

// Every occurrence of one event (single, or a series with its edited occurrences) touching [from, to).
export function occurrencesOf(master: StoredEvent, overrides: StoredEvent[], from: number, to: number, max = 2000): CalOccurrence[] {
  const d = master.data
  const out: CalOccurrence[] = []
  const rule = d.rrule ? parseRRule(d.rrule) : null
  const byRid = new Map(overrides.map((o) => [o.recurrenceId, o]))
  const pushOverride = (o: StoredEvent) => {
    const sp = spanOf(o.data)
    if (sp.end > from && sp.start < to) out.push(fixDates(occ(o, o.recurrenceId, sp.start, sp.end, true, true)))
  }
  if (!rule && !d.rdates?.length) {
    const sp = spanOf(d)
    if (sp.end > from && sp.start < to) out.push(fixDates(occ(master, '', sp.start, sp.end, false, false)))
    // An edited occurrence whose series has no rule any more still shows.
    for (const o of overrides) pushOverride(o)
    return out
  }
  const s = wallOfIso(d.start)
  const e = wallOfIso(d.end)
  if (!s || !e) return out
  const ex = new Set(d.exdates ?? [])
  const seen = new Set<string>()
  if (d.allDay) {
    const days = Math.max(1, Math.round((Date.UTC(e.y, e.m - 1, e.d) - Date.UTC(s.y, s.m - 1, s.d)) / 86_400_000))
    const fromW = new Date(from - days * 86_400_000)
    const toW = new Date(to + 86_400_000)
    const keys = rule
      ? expandRule(rule, s, {
          fromKey: Date.UTC(fromW.getFullYear(), fromW.getMonth(), fromW.getDate()),
          beforeKey: Date.UTC(toW.getFullYear(), toW.getMonth(), toW.getDate()),
          afterUntil: (k) => k > wallKey({ ...rule.until!.wall, h: 23, mi: 59, s: 59 }),
          max
        })
      : [wallKey(s)]
    const walls = keys.map(wallFromKey)
    for (const r of d.rdates ?? []) if (/^\d{8}$/.test(r)) walls.push(wallOfDateRid(r))
    for (const w of walls) {
      const rid = dateRid(w)
      if (seen.has(rid) || ex.has(rid)) continue
      seen.add(rid)
      const o = byRid.get(rid)
      if (o) continue
      const start = localMidnight(w)
      const end = new Date(w.y, w.m - 1, w.d + days).getTime()
      if (end > from && start < to) out.push(fixDates(occ(master, rid, start, end, true, false)))
      if (out.length >= max) break
    }
  } else {
    const z = zoneOfData(d)
    const dur = Math.max(0, z.toUtc(e) - z.toUtc(s))
    const fromKey = wallKey(z.toWall(from - dur)) - 86_400_000
    const beforeKey = wallKey(z.toWall(to)) + 86_400_000
    const untilUtc = rule?.until?.utc ? Date.UTC(rule.until.wall.y, rule.until.wall.m - 1, rule.until.wall.d, rule.until.wall.h, rule.until.wall.mi, rule.until.wall.s) : NaN
    const keys = rule ? expandRule(rule, s, { fromKey, beforeKey, afterUntil: (k) => z.toUtc(wallFromKey(k)) > untilUtc, max }) : [wallKey(s)]
    const starts = keys.map((k) => z.toUtc(wallFromKey(k)))
    for (const r of d.rdates ?? []) {
      const t = fromUtcStamp(r)
      if (Number.isFinite(t)) starts.push(t)
    }
    for (const start of starts) {
      const rid = utcStamp(start)
      if (seen.has(rid) || ex.has(rid)) continue
      seen.add(rid)
      if (byRid.has(rid)) continue
      if (start + dur > from && start < to) out.push(occ(master, rid, start, start + dur, true, false))
      if (out.length >= max) break
    }
  }
  for (const o of overrides) if (!ex.has(o.recurrenceId)) pushOverride(o)
  return out.sort((a, b) => a.start - b.start)
}

// The last moment a series can reach (for the store's range index): its UNTIL, or "never" (COUNT
// series are worked out by expanding, capped).
export function seriesEnd(d: CalEventData): number {
  const sp = spanOf(d)
  const rule = d.rrule ? parseRRule(d.rrule) : null
  let end = sp.end
  for (const r of d.rdates ?? []) {
    const t = /^\d{8}$/.test(r) ? localMidnight(wallOfDateRid(r)) + 2 * 86_400_000 : fromUtcStamp(r) + (sp.end - sp.start)
    if (Number.isFinite(t)) end = Math.max(end, t)
  }
  if (!rule) return end
  if (rule.until) {
    const u = rule.until.wall
    return Math.max(end, Date.UTC(u.y, u.m - 1, u.d, 23, 59, 59) + 2 * 86_400_000 + (sp.end - sp.start))
  }
  if (rule.count) {
    const s = wallOfIso(d.start)
    if (!s) return 8.64e15
    const keys = expandRule(rule, s, { max: Math.min(rule.count, 5000) })
    if (keys.length >= Math.min(rule.count, 5000) && rule.count > 5000) return 8.64e15
    const last = keys[keys.length - 1]
    return last === undefined ? end : Math.max(end, last + 2 * 86_400_000 + (sp.end - sp.start))
  }
  return 8.64e15
}
