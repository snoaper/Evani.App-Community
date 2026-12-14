// Evani.Mail's calendar store: each mail account's calendars live in that account's own mail archive
// (userData/mail-data/archive/<account id>/archive.sqlite, mailStoreCore.ts), in tables of their own
// added by numbered migrations (meta "calendar_schema"). The archive's mail tables are never touched.
// Electron-free; node:sqlite.
//
//   cal_calendars  one row per calendar (the account's own "Calendar", ones you add, subscriptions)
//   cal_events     one row per event: a single event, a series (its rule in the data), or one edited
//                  occurrence of a series (recurrence_id set). start_ms / end_ms index the range a row
//                  can show in (a series: to its UNTIL, or forever).
//   cal_reminders  reminders you dismissed or snoozed, per occurrence

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { CAL_COLORS, type CalEventData, type CalendarInfo, type CalOccurrence } from '../shared/calendar'
import { occurrenceData, occurrencesOf, seriesEnd, spanOf, type StoredEvent } from './calendarEventCore'
import type { ReadEvent } from './calendarIcsCore'

export const CALENDAR_SCHEMA = 1
export const DEFAULT_CALENDAR = 'default'

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE IF NOT EXISTS cal_calendars(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'local',
      url TEXT NOT NULL DEFAULT '',
      read_only INTEGER NOT NULL DEFAULT 0,
      visible INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      last_sync INTEGER NOT NULL DEFAULT 0,
      problem TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cal_events(
      id INTEGER PRIMARY KEY,
      calendar_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      recurrence_id TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      UNIQUE(calendar_id, uid, recurrence_id)
    );
    CREATE INDEX IF NOT EXISTS cal_events_range ON cal_events(calendar_id, start_ms, end_ms);
    CREATE INDEX IF NOT EXISTS cal_events_uid ON cal_events(uid);
    CREATE TABLE IF NOT EXISTS cal_reminders(key TEXT PRIMARY KEY, state TEXT NOT NULL, until INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL) WITHOUT ROWID;
  `
}

export interface CalendarStoreOptions {
  now?: () => number
  newId?: () => string
}

const cleanColor = (c: unknown, fallback: string) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : fallback)
const cleanName = (n: unknown, fallback: string) => String(n ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || fallback

export function newEventUid(): string {
  return `${Date.now().toString(36)}-${randomBytes(10).toString('hex')}@evani.app`
}

// Open (and bring up to date) the calendar tables of one account's archive file.
export function openCalendarStore(file: string, accountId: string, opts: CalendarStoreOptions = {}) {
  const now = opts.now ?? Date.now
  const newId = opts.newId ?? (() => randomBytes(6).toString('hex'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
  db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const metaGet = db.prepare('SELECT value FROM meta WHERE key = ?')
  const metaSet = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const version = Number((metaGet.get('calendar_schema') as { value: string } | undefined)?.value ?? 0) || 0
  for (let v = version + 1; v <= CALENDAR_SCHEMA; v++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[v])
      metaSet.run('calendar_schema', String(v))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      db.close()
      throw e
    }
  }
  const key = (id: string) => `${accountId}:${id}`
  if (!db.prepare('SELECT 1 FROM cal_calendars WHERE id = ?').get(DEFAULT_CALENDAR))
    db.prepare('INSERT INTO cal_calendars(id, name, color, kind, read_only, visible, position, created_at) VALUES(?, ?, ?, ?, 0, 1, 0, ?)').run(DEFAULT_CALENDAR, 'Calendar', CAL_COLORS[0], 'local', now())

  const q = {
    cals: db.prepare('SELECT * FROM cal_calendars ORDER BY position, created_at'),
    cal: db.prepare('SELECT * FROM cal_calendars WHERE id = ?'),
    ev: db.prepare('SELECT * FROM cal_events WHERE id = ?'),
    byUid: db.prepare('SELECT * FROM cal_events WHERE calendar_id = ? AND uid = ? ORDER BY recurrence_id'),
    byUidAny: db.prepare('SELECT * FROM cal_events WHERE uid = ? ORDER BY calendar_id, recurrence_id'),
    one: db.prepare('SELECT * FROM cal_events WHERE calendar_id = ? AND uid = ? AND recurrence_id = ?'),
    insert: db.prepare('INSERT INTO cal_events(calendar_id, uid, recurrence_id, data, start_ms, end_ms, sequence, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE cal_events SET data = ?, start_ms = ?, end_ms = ?, sequence = ?, updated_at = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM cal_events WHERE id = ?'),
    delUid: db.prepare('DELETE FROM cal_events WHERE calendar_id = ? AND uid = ?'),
    delCal: db.prepare('DELETE FROM cal_events WHERE calendar_id = ?'),
    remGet: db.prepare('SELECT state, until FROM cal_reminders WHERE key = ?'),
    remSet: db.prepare('INSERT INTO cal_reminders(key, state, until, at) VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state, until = excluded.until, at = excluded.at'),
    remOld: db.prepare('DELETE FROM cal_reminders WHERE at < ?')
  }

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // already rolled back
      }
      throw e
    }
  }

  const infoOf = (r: any): CalendarInfo => ({
    key: key(String(r.id)),
    accountId,
    id: String(r.id),
    name: String(r.name),
    color: String(r.color),
    kind: (['local', 'subscribed', 'caldav'].includes(r.kind) ? r.kind : 'local') as CalendarInfo['kind'],
    ...(r.url ? { url: String(r.url) } : {}),
    readOnly: !!Number(r.read_only),
    visible: !!Number(r.visible),
    isDefault: r.id === DEFAULT_CALENDAR,
    ...(Number(r.last_sync) ? { lastSync: Number(r.last_sync) } : {}),
    ...(r.problem ? { problem: String(r.problem) } : {})
  })

  const parse = (s: string): CalEventData | null => {
    try {
      const v = JSON.parse(s)
      return v && typeof v === 'object' && typeof v.start === 'string' ? (v as CalEventData) : null
    } catch {
      return null
    }
  }
  const readOnlyCal = new Map<string, boolean>()
  const isReadOnly = (calId: string) => {
    if (!readOnlyCal.has(calId)) readOnlyCal.set(calId, !!Number((q.cal.get(calId) as any)?.read_only ?? 0))
    return readOnlyCal.get(calId)!
  }
  const stored = (r: any): StoredEvent | null => {
    const data = parse(String(r.data))
    if (!data) return null
    return { id: Number(r.id), calendarKey: key(String(r.calendar_id)), uid: String(r.uid), recurrenceId: String(r.recurrence_id), data, readOnly: isReadOnly(String(r.calendar_id)) }
  }
  const calOf = (r: any) => String(r.calendar_id)

  const indexOf = (data: CalEventData, rid: string) => {
    const sp = spanOf(data)
    return { start: sp.start, end: rid ? sp.end : seriesEnd(data) }
  }

  function requireCal(id: string) {
    const r = q.cal.get(id)
    if (!r) throw new Error('That calendar isn’t there any more.')
    return infoOf(r)
  }
  function requireWritable(id: string) {
    const c = requireCal(id)
    if (c.readOnly) throw new Error(`“${c.name}” can only be read: it comes from a subscription.`)
    return c
  }

  function insertRow(calId: string, uid: string, rid: string, data: CalEventData): number {
    const ix = indexOf(data, rid)
    const r = q.insert.run(calId, uid, rid, JSON.stringify(data), ix.start, ix.end, data.sequence ?? 0, now())
    return Number(r.lastInsertRowid)
  }
  function updateRow(id: number, data: CalEventData, rid: string) {
    const ix = indexOf(data, rid)
    q.update.run(JSON.stringify(data), ix.start, ix.end, data.sequence ?? 0, now(), id)
  }

  const api = {
    accountId,
    file,
    close() {
      try {
        db.close()
      } catch {
        // closed already
      }
    },
    schema: () => Number((metaGet.get('calendar_schema') as { value: string } | undefined)?.value ?? 0),

    // ---- Calendars ----
    calendars: (): CalendarInfo[] => (q.cals.all() as any[]).map(infoOf),
    calendar: (id: string): CalendarInfo | null => {
      const r = q.cal.get(id)
      return r ? infoOf(r) : null
    },
    addCalendar(input: { name: string; color?: string; kind?: CalendarInfo['kind']; url?: string; readOnly?: boolean }): CalendarInfo {
      const id = newId()
      const n = (q.cals.all() as any[]).length
      db.prepare('INSERT INTO cal_calendars(id, name, color, kind, url, read_only, visible, position, created_at) VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?)').run(
        id,
        cleanName(input.name, 'Calendar'),
        cleanColor(input.color, CAL_COLORS[n % CAL_COLORS.length]),
        input.kind ?? 'local',
        String(input.url ?? '').slice(0, 2000),
        input.readOnly ? 1 : 0,
        n,
        now()
      )
      readOnlyCal.delete(id)
      return infoOf(q.cal.get(id))
    },
    updateCalendar(id: string, patch: { name?: string; color?: string; visible?: boolean; lastSync?: number; problem?: string }): CalendarInfo {
      const c = requireCal(id)
      db.prepare('UPDATE cal_calendars SET name = ?, color = ?, visible = ?, last_sync = ?, problem = ? WHERE id = ?').run(
        patch.name !== undefined ? cleanName(patch.name, c.name) : c.name,
        patch.color !== undefined ? cleanColor(patch.color, c.color) : c.color,
        patch.visible !== undefined ? (patch.visible ? 1 : 0) : c.visible ? 1 : 0,
        patch.lastSync ?? c.lastSync ?? 0,
        patch.problem !== undefined ? String(patch.problem).slice(0, 300) : (c.problem ?? ''),
        id
      )
      return infoOf(q.cal.get(id))
    },
    removeCalendar(id: string): void {
      if (id === DEFAULT_CALENDAR) throw new Error('The account’s own calendar can’t be removed.')
      requireCal(id)
      tx(() => {
        q.delCal.run(id)
        db.prepare('DELETE FROM cal_calendars WHERE id = ?').run(id)
      })
      readOnlyCal.delete(id)
    },

    // ---- Reading ----
    // Every occurrence in [from, to) of the given calendars (all when left out).
    range(from: number, to: number, calendarIds?: string[]): CalOccurrence[] {
      const ids = (calendarIds ?? (q.cals.all() as any[]).map((r) => String(r.id))).slice(0, 100)
      if (!ids.length || !(to > from)) return []
      const ph = ids.map(() => '?').join(',')
      const rows = db.prepare(`SELECT * FROM cal_events WHERE calendar_id IN (${ph}) AND start_ms < ? AND end_ms > ? LIMIT 20000`).all(...ids, to, from) as any[]
      // The series (and their edited occurrences) the rows belong to.
      const groups = new Map<string, { master?: StoredEvent; overrides: StoredEvent[] }>()
      const want = new Set<string>()
      for (const r of rows) want.add(`${calOf(r)}\0${r.uid}`)
      for (const g of want) {
        const [cal, uid] = g.split('\0')
        const all = (q.byUid.all(cal, uid) as any[]).map(stored).filter((x): x is StoredEvent => !!x)
        groups.set(g, { master: all.find((x) => !x.recurrenceId), overrides: all.filter((x) => !!x.recurrenceId) })
      }
      const out: CalOccurrence[] = []
      for (const g of groups.values()) {
        if (g.master) out.push(...occurrencesOf(g.master, g.overrides, from, to))
        else for (const o of g.overrides) out.push(...occurrencesOf(o, [], from, to)) // an invite for one occurrence only
      }
      return out.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
    },
    event: (id: number): StoredEvent | null => {
      const r = q.ev.get(Number(id))
      return r ? stored(r) : null
    },
    series(calId: string, uid: string): { master?: StoredEvent; overrides: StoredEvent[] } {
      const all = (q.byUid.all(calId, uid) as any[]).map(stored).filter((x): x is StoredEvent => !!x)
      return { master: all.find((x) => !x.recurrenceId), overrides: all.filter((x) => !!x.recurrenceId) }
    },
    // Wherever this account has an event with this UID (an invite's event, in whichever calendar).
    findUid(uid: string): StoredEvent[] {
      return (q.byUidAny.all(uid) as any[]).map(stored).filter((x): x is StoredEvent => !!x)
    },
    allEvents(calId: string): StoredEvent[] {
      return (db.prepare('SELECT * FROM cal_events WHERE calendar_id = ? ORDER BY uid, recurrence_id').all(calId) as any[]).map(stored).filter((x): x is StoredEvent => !!x)
    },

    // ---- Changing ----
    create(calId: string, data: CalEventData, uid = newEventUid(), rid = ''): number {
      requireWritable(calId)
      return insertRow(calId, uid, rid, data)
    },
    update(id: number, data: CalEventData): void {
      const r = q.ev.get(Number(id)) as any
      if (!r) throw new Error('That event isn’t there any more.')
      requireWritable(calOf(r))
      updateRow(Number(id), data, String(r.recurrence_id))
    },
    // Moving an event to another calendar of the same account.
    moveTo(id: number, calId: string): number {
      const r = q.ev.get(Number(id)) as any
      if (!r) throw new Error('That event isn’t there any more.')
      requireWritable(calOf(r))
      requireWritable(calId)
      if (calOf(r) === calId) return Number(id)
      return tx(() => {
        let newMaster = Number(id)
        for (const row of q.byUid.all(calOf(r), r.uid) as any[]) {
          const n = insertRow(calId, String(row.uid), String(row.recurrence_id), parse(String(row.data))!)
          if (Number(row.id) === Number(id)) newMaster = n
        }
        q.delUid.run(calOf(r), r.uid)
        return newMaster
      })
    },
    // A whole event (a series with all its edited occurrences).
    remove(id: number): void {
      const r = q.ev.get(Number(id)) as any
      if (!r) return
      requireWritable(calOf(r))
      q.delUid.run(calOf(r), r.uid)
    },
    // One occurrence of a series changed on its own (its own row, keyed by its original start).
    editOccurrence(masterId: number, rid: string, data: CalEventData): number {
      const m = q.ev.get(Number(masterId)) as any
      if (!m) throw new Error('That event isn’t there any more.')
      requireWritable(calOf(m))
      const have = q.one.get(calOf(m), m.uid, rid) as any
      const clean: CalEventData = { ...data }
      delete clean.rrule
      delete clean.exdates
      delete clean.rdates
      if (have) {
        updateRow(Number(have.id), clean, rid)
        return Number(have.id)
      }
      return insertRow(calOf(m), String(m.uid), rid, clean)
    },
    // One occurrence taken out of its series.
    removeOccurrence(masterId: number, rid: string): void {
      const m = q.ev.get(Number(masterId)) as any
      if (!m) return
      requireWritable(calOf(m))
      const data = parse(String(m.data))
      if (!data) return
      tx(() => {
        if (!m.recurrence_id) {
          const ex = new Set(data.exdates ?? [])
          ex.add(rid)
          updateRow(Number(m.id), { ...data, exdates: [...ex].slice(-5000) }, '')
        }
        const have = q.one.get(calOf(m), m.uid, rid) as any
        if (have) q.del.run(Number(have.id))
      })
    },
    // The data an occurrence starts from when you edit it alone.
    occurrenceStart(masterId: number, rid: string): CalEventData | null {
      const m = q.ev.get(Number(masterId)) as any
      const data = m ? parse(String(m.data)) : null
      return data ? occurrenceData(data, rid) : null
    },

    // ---- Files, invites and subscriptions ----
    // An event from a file or an invite: added, or updated when it's newer (by SEQUENCE, then DTSTAMP).
    upsert(calId: string, e: Pick<ReadEvent, 'uid' | 'recurrenceId' | 'data' | 'sequence'>, opts: { force?: boolean; keep?: (old: CalEventData) => Partial<CalEventData> } = {}): 'added' | 'updated' | 'skipped' {
      const have = q.one.get(calId, e.uid, e.recurrenceId) as any
      if (!have) {
        insertRow(calId, e.uid, e.recurrenceId, e.data)
        return 'added'
      }
      if (!opts.force && Number(have.sequence) > e.sequence) return 'skipped'
      const old = parse(String(have.data))
      updateRow(Number(have.id), { ...e.data, ...(old && opts.keep ? opts.keep(old) : {}) }, e.recurrenceId)
      return 'updated'
    },
    // A subscription's events, replaced as a whole on each refresh.
    replaceAll(calId: string, events: Pick<ReadEvent, 'uid' | 'recurrenceId' | 'data' | 'sequence'>[]): number {
      requireCal(calId)
      return tx(() => {
        q.delCal.run(calId)
        let n = 0
        const seen = new Set<string>()
        for (const e of events.slice(0, 20000)) {
          const k = `${e.uid}\0${e.recurrenceId}`
          if (seen.has(k)) continue
          seen.add(k)
          insertRow(calId, e.uid, e.recurrenceId, e.data)
          n++
        }
        return n
      })
    },

    // ---- Reminders ----
    reminderState(k: string): { state: 'dismissed' | 'snoozed'; until: number } | null {
      const r = q.remGet.get(k) as { state: string; until: number } | undefined
      return r && (r.state === 'dismissed' || r.state === 'snoozed') ? { state: r.state, until: Number(r.until) } : null
    },
    setReminder(k: string, state: 'dismissed' | 'snoozed', until = 0): void {
      q.remSet.run(String(k).slice(0, 600), state, Math.floor(until), now())
    },
    tidyReminders(olderThan: number): void {
      q.remOld.run(olderThan)
    }
  }
  return api
}

export type CalendarStore = ReturnType<typeof openCalendarStore>
