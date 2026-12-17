// Evani.Mail's calendar, wired into the app: the window's calls (cal:*), reminders with snooze, ICS
// import and export, subscriptions by address, and meeting invites in mail (Accept, Tentative,
// Decline, Add to calendar, cancellations). The work itself is in the Electron-free calendar*Core.ts
// files; mail.ts hands this its account checks and its send path.
//
//   - Each mail account has its own calendars, kept in that account's mail archive file
//     (calendarStoreCore.ts); a removed account's calendars go with its archive.
//   - Nothing is sent without your click: an invite answer goes out only when you press Accept,
//     Tentative or Decline with "Send a reply" ticked, through the same send path as any email
//     (with its yes-the-first-time per account).
//   - A headless test copy (VIBEDECK_MAIL_TEST=1) never opens a file dialog or shows a notification:
//     VIBEDECK_CAL_TEST_IMPORT names a file to import, VIBEDECK_MAIL_TEST_SAVE a folder to export to.

import { app, dialog, Notification, type WebContents } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_ICS_BYTES, type CalEventData, type CalEventView, type CalImportResult, type CalInviteView, type CalOccurrence, type CalReminder, type CalResponse, type CalScope, type CalendarInfo } from '../shared/calendar'
import { ownAddresses, type MailAccount, type MailDraft } from '../shared/mail'
import { openCalendarStore, type CalendarStore } from './calendarStoreCore'
import { readCalendar, writeCalendar, type WriteEvent } from './calendarIcsCore'
import { applyCancel, applyReply, applyRequest, buildReply, isCalendarPart, readInvite, upcomingOccurrences } from './calendarInviteCore'
import { occurrenceData, spanOf, zoneOfData } from './calendarEventCore'
import { cleanEventData } from './calendarInputCore'

export interface CalendarWiring {
  handle: (channel: string, fn: (...args: any[]) => unknown) => void
  acct: (projectId: unknown, accountId: unknown) => MailAccount // checks the account is in that project
  accountsOf: (projectId: unknown) => MailAccount[]
  allAccounts: () => MailAccount[]
  dataDir: () => string // userData/mail-data
  ui: () => WebContents | null
  testMode: boolean
  headless: boolean
  attachment: (a: MailAccount, folder: string, uid: number, partId: string) => Promise<{ name: string; data: Buffer; contentType: string }>
  send: (projectId: string, accountId: string, draft: MailDraft, confirmed: boolean) => Promise<{ confirm: true } | { ok: true; messageId: string; savedToSent: boolean }>
}

let w: CalendarWiring | null = null
const stores = new Map<string, CalendarStore>()

const safeId = (id: string) => String(id).replace(/[^\w.-]/g, '_').slice(0, 100) // as mailImport.ts names archive folders
const archiveFile = (accountId: string) => path.join(w!.dataDir(), 'archive', safeId(accountId), 'archive.sqlite')

function storeFor(accountId: string): CalendarStore {
  let s = stores.get(accountId)
  if (!s) {
    s = openCalendarStore(archiveFile(accountId), accountId)
    stores.set(accountId, s)
  }
  return s
}

// A removed account: its calendar connection closes before its archive folder is deleted.
export function closeCalendarFor(accountId: string): void {
  stores.get(accountId)?.close()
  stores.delete(accountId)
}

function splitKey(key: unknown): { accountId: string; calId: string } {
  const k = String(key ?? '')
  const i = k.lastIndexOf(':')
  if (i <= 0) throw new Error('That calendar isn’t there any more.')
  return { accountId: k.slice(0, i), calId: k.slice(i + 1) }
}

// The store and calendar id of a key, after checking the account is in this project.
function calOf(projectId: unknown, key: unknown) {
  const { accountId, calId } = splitKey(key)
  const a = w!.acct(projectId, accountId)
  const s = storeFor(a.id)
  if (!s.calendar(calId)) throw new Error('That calendar isn’t there any more.')
  return { a, s, calId }
}

const changed = (projectId: string) => {
  const ui = w?.ui()
  if (ui && !ui.isDestroyed()) ui.send('cal:changed', { projectId })
}

const usable = (a: MailAccount) => !a.setup

// ---- Reading ----

function calendars(projectId: string): { accounts: { id: string; address: string; name: string }[]; calendars: CalendarInfo[] } {
  const accounts = w!.accountsOf(projectId).filter(usable)
  return {
    accounts: accounts.map((a) => ({ id: a.id, address: a.address, name: a.name })),
    calendars: accounts.flatMap((a) => storeFor(a.id).calendars())
  }
}

function range(projectId: string, from: unknown, to: unknown, keys: unknown): CalOccurrence[] {
  const f = Number(from)
  const t = Number(to)
  if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f || t - f > 400 * 86_400_000) return []
  const want = Array.isArray(keys) ? keys.map(String).slice(0, 200) : null
  const out: CalOccurrence[] = []
  for (const a of w!.accountsOf(projectId).filter(usable)) {
    const s = storeFor(a.id)
    const ids = s
      .calendars()
      .filter((c) => (want ? want.includes(c.key) : c.visible))
      .map((c) => c.id)
    if (ids.length) out.push(...s.range(f, t, ids))
  }
  return out.sort((x, y) => x.start - y.start)
}

function eventView(projectId: string, key: unknown, eventId: unknown, rid: unknown): CalEventView {
  const { s } = calOf(projectId, key)
  const ev = s.event(Number(eventId))
  if (!ev) throw new Error('That event isn’t there any more.')
  const r = String(rid ?? '')
  if (!r || ev.recurrenceId === r) {
    const master = ev.recurrenceId ? s.series(ev.calendarKey.slice(ev.calendarKey.lastIndexOf(':') + 1), ev.uid).master : undefined
    return { eventId: ev.id, calendarKey: ev.calendarKey, uid: ev.uid, recurrenceId: ev.recurrenceId, data: ev.data, ...(master ? { master: master.data } : {}), readOnly: ev.readOnly }
  }
  // one occurrence of a series that hasn't been changed on its own yet
  return { eventId: ev.id, calendarKey: ev.calendarKey, uid: ev.uid, recurrenceId: r, data: occurrenceData(ev.data, r), master: ev.data, readOnly: ev.readOnly }
}

// ---- Changing ----

interface SaveInput {
  calendarKey: string
  eventId?: number
  recurrenceId?: string
  scope?: CalScope
  data: CalEventData
}

function save(projectId: string, input: SaveInput): { eventId: number; calendarKey: string } {
  const { a, s, calId } = calOf(projectId, input?.calendarKey)
  const data = cleanEventData(input?.data)
  if (input.eventId === undefined || input.eventId === null) {
    const id = s.create(calId, data)
    changed(projectId)
    return { eventId: id, calendarKey: `${a.id}:${calId}` }
  }
  const ev = s.event(Number(input.eventId))
  if (!ev) throw new Error('That event isn’t there any more.')
  const rid = String(input.recurrenceId ?? '')
  const evCal = ev.calendarKey.slice(ev.calendarKey.lastIndexOf(':') + 1)
  let id = ev.id
  if (rid && input.scope !== 'series') {
    // one occurrence (of the series this row belongs to)
    const master = ev.recurrenceId ? s.series(evCal, ev.uid).master : ev
    if (!master) s.update(ev.id, { ...data, sequence: (ev.data.sequence ?? 0) + 1 })
    else id = s.editOccurrence(master.id, rid, { ...data, sequence: (ev.data.sequence ?? 0) + 1 })
  } else {
    const master = ev.recurrenceId ? (s.series(evCal, ev.uid).master ?? ev) : ev
    // The series keeps its rule unless the editor changed it; its removed dates stay.
    const next: CalEventData = { ...data, sequence: (master.data.sequence ?? 0) + 1, ...(master.data.exdates && data.rrule ? { exdates: master.data.exdates } : {}) }
    if (rid && master.data.rrule && input.scope === 'series') {
      // edited from one occurrence: shift the series' own start by the same change
      const occ = occurrenceData(master.data, rid)
      const shift = spanOf({ ...occ, ...data }).start - spanOf(occ).start
      const dur = spanOf(data).end - spanOf(data).start
      const startMs = spanOf(master.data).start + shift
      Object.assign(next, shiftTo(master.data, data, startMs, dur))
    }
    s.update(master.id, next)
    id = master.id
  }
  if (calId !== evCal) id = s.moveTo(id, calId)
  changed(projectId)
  return { eventId: id, calendarKey: `${a.id}:${calId}` }
}

// The series' start and end written for a new start instant, in its own zone.
function shiftTo(master: CalEventData, data: CalEventData, startMs: number, dur: number): Pick<CalEventData, 'start' | 'end'> {
  if (data.allDay) {
    const d0 = new Date(startMs)
    const d1 = new Date(startMs + Math.max(dur, 86_400_000))
    const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    return { start: iso(d0), end: iso(d1) }
  }
  const z = zoneOfData(data.tz ? data : master)
  const p = (n: number) => String(n).padStart(2, '0')
  const iso = (ms: number) => {
    const x = z.toWall(ms)
    return `${x.y}-${p(x.m)}-${p(x.d)}T${p(x.h)}:${p(x.mi)}:${p(x.s)}`
  }
  return { start: iso(startMs), end: iso(startMs + dur) }
}

interface MoveInput {
  calendarKey: string
  eventId: number
  recurrenceId?: string
  start: number // ms (all-day: local midnight)
  end: number
  allDay?: boolean
}

// Drag to move or resize: an occurrence of a series changes on its own (as in Outlook); a single
// event moves as a whole. Times keep the event's own zone.
function move(projectId: string, input: MoveInput): { eventId: number } {
  const { s } = calOf(projectId, input?.calendarKey)
  const ev = s.event(Number(input.eventId))
  if (!ev) throw new Error('That event isn’t there any more.')
  const start = Number(input.start)
  const end = Number(input.end)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('That isn’t a time the event can move to.')
  const rid = String(input.recurrenceId ?? '')
  const base = rid && rid !== ev.recurrenceId ? occurrenceData(ev.data, rid) : ev.data
  const allDay = input.allDay ?? base.allDay
  const data: CalEventData = { ...base, allDay, ...(allDay !== base.allDay && !allDay ? { tz: base.tz === 'floating' ? localTz() : base.tz } : {}) }
  Object.assign(data, shiftTo(base, data, start, end - start))
  data.sequence = (base.sequence ?? 0) + 1
  let id = ev.id
  if (rid && rid !== ev.recurrenceId && !ev.recurrenceId) id = s.editOccurrence(ev.id, rid, data)
  else s.update(ev.id, { ...ev.data, ...data, ...(ev.data.rrule ? { rrule: ev.data.rrule, exdates: ev.data.exdates } : {}) })
  changed(projectId)
  return { eventId: id }
}

const localTz = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function remove(projectId: string, input: { calendarKey: string; eventId: number; recurrenceId?: string; scope?: CalScope }): void {
  const { s } = calOf(projectId, input?.calendarKey)
  const ev = s.event(Number(input.eventId))
  if (!ev) return
  const rid = String(input.recurrenceId ?? '')
  if (rid && input.scope !== 'series') {
    const evCal = ev.calendarKey.slice(ev.calendarKey.lastIndexOf(':') + 1)
    const master = ev.recurrenceId ? s.series(evCal, ev.uid).master : ev
    if (master) s.removeOccurrence(master.id, rid)
    else s.remove(ev.id)
  } else s.remove(ev.id)
  changed(projectId)
}

// ---- Calendars ----

function addCalendar(projectId: string, accountId: string, input: { name: string; color?: string }): CalendarInfo {
  const a = w!.acct(projectId, accountId)
  const c = storeFor(a.id).addCalendar({ name: input?.name, color: input?.color })
  changed(projectId)
  return c
}

function updateCalendar(projectId: string, key: string, patch: { name?: string; color?: string; visible?: boolean }): CalendarInfo {
  const { s, calId } = calOf(projectId, key)
  const c = s.updateCalendar(calId, { ...(patch?.name !== undefined ? { name: patch.name } : {}), ...(patch?.color !== undefined ? { color: patch.color } : {}), ...(patch?.visible !== undefined ? { visible: !!patch.visible } : {}) })
  changed(projectId)
  return c
}

function removeCalendar(projectId: string, key: string): void {
  const { s, calId } = calOf(projectId, key)
  s.removeCalendar(calId)
  changed(projectId)
}

// ---- Files ----

function importText(s: CalendarStore, calId: string, text: string): CalImportResult {
  const cal = readCalendar(text)
  const out: CalImportResult = { added: 0, updated: 0, skipped: 0, problems: [] }
  if (!cal.events.length) out.problems.push('No events were found in that file.')
  for (const e of cal.events) {
    try {
      out[s.upsert(calId, e)]++
    } catch (err) {
      out.skipped++
      if (out.problems.length < 5) out.problems.push(`“${e.data.summary}” couldn’t be added: ${(err as Error).message}`)
    }
  }
  return out
}

async function importFile(projectId: string, key: string): Promise<CalImportResult | null> {
  const { s, calId } = calOf(projectId, key)
  let file: string | undefined
  if (w!.testMode) file = process.env.VIBEDECK_CAL_TEST_IMPORT || undefined
  else {
    const r = await dialog.showOpenDialog({ title: 'Import a calendar file', filters: [{ name: 'Calendar files', extensions: ['ics', 'ical', 'ifb', 'vcs'] }], properties: ['openFile'] })
    file = r.canceled ? undefined : r.filePaths[0]
  }
  if (!file) return null
  const st = fs.statSync(file)
  if (st.size > MAX_ICS_BYTES) throw new Error('That calendar file is too big (over 5 MB).')
  const r = importText(s, calId, fs.readFileSync(file, 'utf8'))
  changed(projectId)
  return r
}

function exportText(s: CalendarStore, calId: string): string {
  const c = s.calendar(calId)!
  const events: WriteEvent[] = s.allEvents(calId).map((e) => {
    const { fromMail: _m, myResponse: _r, ...data } = e.data
    return { uid: e.uid, recurrenceId: e.recurrenceId, data }
  })
  return writeCalendar({ name: c.name, events })
}

async function exportFile(projectId: string, key: string): Promise<string | null> {
  const { s, calId } = calOf(projectId, key)
  const c = s.calendar(calId)!
  const name = `${c.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80) || 'Calendar'}.ics`
  let target: string | undefined
  if (w!.testMode) {
    const dir = process.env.VIBEDECK_MAIL_TEST_SAVE
    if (!dir) return null
    target = path.join(dir, name)
  } else {
    const r = await dialog.showSaveDialog({ title: 'Export the calendar', defaultPath: path.join(app.getPath('downloads'), name), filters: [{ name: 'Calendar file', extensions: ['ics'] }] })
    target = r.canceled ? undefined : r.filePath
  }
  if (!target) return null
  fs.writeFileSync(target, exportText(s, calId), 'utf8')
  return target
}

// ---- Subscriptions by address ----

export function subscriptionUrl(raw: string, testMode: boolean): string {
  let u = String(raw ?? '').trim()
  if (/^webcals?:\/\//i.test(u)) u = u.replace(/^webcals?:/i, 'https:')
  let url: URL
  try {
    url = new URL(u)
  } catch {
    throw new Error('That doesn’t look like a web address.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only web addresses (https://, webcal://) can be subscribed to.')
  const host = url.hostname.toLowerCase()
  if (!testMode && (host === 'localhost' || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '[::1]'))
    throw new Error('Only addresses on the internet can be subscribed to.')
  if (url.username || url.password) throw new Error('Addresses with a sign-in in them aren’t used: ask the calendar for a public link.')
  return url.toString()
}

async function fetchIcs(url: string): Promise<string> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), 20_000)
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { accept: 'text/calendar, */*;q=0.5' } })
    if (!r.ok) throw new Error(`The calendar’s address answered “${r.status}”.`)
    if (Number(r.headers.get('content-length') ?? 0) > MAX_ICS_BYTES) throw new Error('That calendar is too big (over 5 MB).')
    const reader = r.body?.getReader()
    if (!reader) return await r.text()
    const chunks: Uint8Array[] = []
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.length
      if (n > MAX_ICS_BYTES) {
        ctl.abort()
        throw new Error('That calendar is too big (over 5 MB).')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new Error('The calendar’s address took too long to answer.')
    throw e
  } finally {
    clearTimeout(t)
  }
}

async function refreshSubscription(s: CalendarStore, calId: string): Promise<number> {
  const c = s.calendar(calId)
  if (!c || c.kind !== 'subscribed' || !c.url) return 0
  try {
    const cal = readCalendar(await fetchIcs(c.url))
    const n = s.replaceAll(calId, cal.events)
    s.updateCalendar(calId, { lastSync: Date.now(), problem: '' })
    return n
  } catch (e) {
    s.updateCalendar(calId, { problem: (e as Error).message })
    throw e
  }
}

async function subscribe(projectId: string, accountId: string, rawUrl: string, name?: string): Promise<CalendarInfo> {
  const a = w!.acct(projectId, accountId)
  const url = subscriptionUrl(rawUrl, w!.testMode)
  const text = await fetchIcs(url)
  const cal = readCalendar(text)
  if (!cal.events.length && !/BEGIN:VCALENDAR/i.test(text)) throw new Error('That address didn’t give a calendar.')
  const s = storeFor(a.id)
  const c = s.addCalendar({ name: name || cal.name || new URL(url).hostname, kind: 'subscribed', url, readOnly: true })
  s.replaceAll(c.id, cal.events)
  const info = s.updateCalendar(c.id, { lastSync: Date.now() })
  changed(projectId)
  return info
}

// ---- Invites in mail ----

async function inviteText(projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<{ a: MailAccount; text: string }> {
  const a = w!.acct(projectId, accountId)
  const file = await w!.attachment(a, String(folder), Math.floor(Number(uid)), String(partId))
  if (!isCalendarPart({ contentType: file.contentType, name: file.name, size: file.data.length })) throw new Error('That part of the email isn’t an invite.')
  return { a, text: file.data.toString('utf8') }
}

const myAddresses = (a: MailAccount) => ownAddresses(a)

async function invite(projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<(CalInviteView & { occurrences: { recurrenceId: string; start: number }[] }) | null> {
  const { a, text } = await inviteText(projectId, accountId, folder, uid, partId)
  const s = storeFor(a.id)
  // A REPLY to your own meeting is recorded straight away (it changes nothing but that person's answer).
  const cal = readCalendar(text, 50)
  if (cal.method === 'REPLY' && applyReply(s, text)) changed(projectId)
  const v = readInvite(text, String(partId), { myAddresses: myAddresses(a), store: s })
  if (!v) return null
  return { ...v, occurrences: v.repeats ? upcomingOccurrences(text, Date.now() - 86_400_000) : [] }
}

interface RespondInput {
  response: CalResponse | null // null: just "Add to calendar"
  recurrenceId?: string
  sendReply?: boolean
  comment?: string
}

async function respond(projectId: string, accountId: string, folder: string, uid: number, partId: string, input: RespondInput, confirmed: boolean): Promise<{ confirm: true } | { ok: true; sent: boolean; eventId?: number; calendarKey: string }> {
  const { a, text } = await inviteText(projectId, accountId, folder, uid, partId)
  const s = storeFor(a.id)
  const response = input?.response ?? null
  if (response !== null && !['accepted', 'tentative', 'declined'].includes(response)) throw new Error('Pick Accept, Tentative or Decline.')
  const rid = typeof input?.recurrenceId === 'string' && /^(\d{8}|\d{8}T\d{6}Z)$/.test(input.recurrenceId) ? input.recurrenceId : undefined
  const mine = myAddresses(a)
  let sent = false
  if (response && input?.sendReply !== false) {
    const v = readInvite(text, String(partId), { myAddresses: mine })
    if (!v) throw new Error('This invite can’t be read.')
    const me = v.me ?? { email: v.myAddress || a.address, ...(a.name ? { name: a.name } : {}), role: 'required' as const }
    const r = buildReply(text, { me, response: response as Exclude<CalResponse, 'needs-action'>, ...(rid ? { recurrenceId: rid } : {}), ...(input?.comment ? { comment: String(input.comment) } : {}) })
    const from = mine.find((x) => x.toLowerCase() === me.email.toLowerCase()) ?? a.address
    const draft: MailDraft = { from, to: r.to, cc: '', subject: r.subject, text: r.text, mode: 'reply', original: { folder: String(folder), uid: Math.floor(Number(uid)) }, calendar: { method: 'REPLY', ics: r.ics } }
    const res = await w!.send(projectId, a.id, draft, confirmed === true)
    if ('confirm' in res) return { confirm: true }
    sent = true
  }
  const out = applyRequest(s, text, { myAddresses: mine, ...(response ? { response } : {}), ...(rid ? { recurrenceId: rid } : {}), fromMail: { accountId: a.id, folder: String(folder), uid: Math.floor(Number(uid)) } })
  changed(projectId)
  return { ok: true, sent, ...(out.eventId !== undefined ? { eventId: out.eventId } : {}), calendarKey: `${a.id}:${out.calendarId}` }
}

async function applyCancellation(projectId: string, accountId: string, folder: string, uid: number, partId: string, removeIt: boolean): Promise<number> {
  const { a, text } = await inviteText(projectId, accountId, folder, uid, partId)
  const s = storeFor(a.id)
  let n = applyCancel(s, text)
  if (removeIt) {
    const cal = readCalendar(text, 50)
    const first = cal.events[0]
    if (first) {
      for (const row of s.findUid(first.uid)) {
        if (row.readOnly) continue
        if (first.recurrenceId) {
          const master = s.findUid(first.uid).find((x) => !x.recurrenceId && x.calendarKey === row.calendarKey)
          if (master) s.removeOccurrence(master.id, first.recurrenceId)
          else s.remove(row.id)
        } else s.remove(row.id)
        n++
        if (!first.recurrenceId) break
      }
    }
  }
  changed(projectId)
  return n
}

// ---- Reminders ----

const due = new Map<string, CalReminder & { accountId: string }>()
const notified = new Set<string>()
let lastSent = ''

function scanReminders(now = Date.now()): void {
  if (!w) return
  const list: (CalReminder & { accountId: string })[] = []
  for (const a of w.allAccounts().filter(usable)) {
    if (!stores.has(a.id) && !fs.existsSync(archiveFile(a.id))) continue
    let s: CalendarStore
    try {
      s = storeFor(a.id)
    } catch {
      continue
    }
    const visible = s.calendars().filter((c) => c.visible).map((c) => c.id)
    if (!visible.length) continue
    for (const o of s.range(now - 12 * 3_600_000, now + 8 * 86_400_000, visible)) {
      if (o.reminder === null || o.reminder === undefined || o.cancelled || o.myResponse === 'declined') continue
      const fireAt = o.start - o.reminder * 60_000
      if (fireAt > now || o.end < now) continue
      const st = s.reminderState(o.key)
      if (st?.state === 'dismissed' || (st?.state === 'snoozed' && st.until > now)) continue
      list.push({ key: o.key, accountId: a.id, calendarKey: o.calendarKey, eventId: o.eventId, recurrenceId: o.recurrenceId, summary: o.summary, ...(o.location ? { location: o.location } : {}), start: o.start, allDay: o.allDay })
    }
  }
  due.clear()
  for (const r of list) due.set(r.key, r)
  const sig = list.map((r) => r.key).sort().join('|')
  if (sig !== lastSent) {
    lastSent = sig
    const ui = w.ui()
    if (ui && !ui.isDestroyed()) ui.send('cal:reminders', { reminders: list })
  }
  for (const r of list) {
    if (notified.has(r.key)) continue
    notified.add(r.key)
    if (w.headless || !Notification.isSupported()) continue
    try {
      const when = r.allDay ? 'Today' : new Date(r.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      const n = new Notification({ title: r.summary, body: `${when}${r.location ? ` · ${r.location}` : ''}` })
      n.on('click', () => {
        const ui = w?.ui()
        if (ui && !ui.isDestroyed()) ui.send('cal:open', { calendarKey: r.calendarKey, eventId: r.eventId, recurrenceId: r.recurrenceId })
      })
      n.show()
    } catch {
      // the in-app reminder still shows
    }
  }
}

function reminderAction(key: string, action: 'dismiss' | 'snooze', minutes?: number): void {
  const r = due.get(String(key))
  if (!r) return
  const s = storeFor(r.accountId)
  if (action === 'dismiss') s.setReminder(r.key, 'dismissed')
  else {
    const m = Math.min(Math.max(Math.round(Number(minutes) || 5), 1), 7 * 1440)
    // Snoozing past the start shows it again then (Outlook-style "5 minutes before start" collapses to now + m).
    s.setReminder(r.key, 'snoozed', Date.now() + m * 60_000)
    notified.delete(r.key)
  }
  scanReminders()
}

let timer: NodeJS.Timeout | null = null
let subTimer: NodeJS.Timeout | null = null
const SUB_EVERY = 6 * 3_600_000

async function refreshDue(): Promise<void> {
  if (!w) return
  for (const a of w.allAccounts().filter(usable)) {
    if (!stores.has(a.id)) continue
    const s = stores.get(a.id)!
    for (const c of s.calendars()) {
      if (c.kind !== 'subscribed' || (c.lastSync && Date.now() - c.lastSync < SUB_EVERY)) continue
      try {
        await refreshSubscription(s, c.id)
        changed(a.projectId)
      } catch (e) {
        console.error(`[calendar] couldn't refresh a subscribed calendar: ${(e as Error).message}`)
      }
    }
  }
}

// ---- The wiring ----

export function registerCalendar(wiring: CalendarWiring): void {
  w = wiring
  const { handle } = wiring
  handle('cal:calendars', (projectId: string) => calendars(projectId))
  handle('cal:range', (projectId: string, from: number, to: number, keys?: string[]) => range(projectId, from, to, keys))
  handle('cal:event', (projectId: string, key: string, eventId: number, rid?: string) => eventView(projectId, key, eventId, rid))
  handle('cal:save', (projectId: string, input: SaveInput) => save(projectId, input))
  handle('cal:move', (projectId: string, input: MoveInput) => move(projectId, input))
  handle('cal:delete', (projectId: string, input: { calendarKey: string; eventId: number; recurrenceId?: string; scope?: CalScope }) => remove(projectId, input))
  handle('cal:addCalendar', (projectId: string, accountId: string, input: { name: string; color?: string }) => addCalendar(projectId, accountId, input))
  handle('cal:updateCalendar', (projectId: string, key: string, patch: { name?: string; color?: string; visible?: boolean }) => updateCalendar(projectId, key, patch))
  handle('cal:removeCalendar', (projectId: string, key: string) => removeCalendar(projectId, key))
  handle('cal:subscribe', (projectId: string, accountId: string, url: string, name?: string) => subscribe(projectId, accountId, url, name))
  handle('cal:refresh', async (projectId: string, key: string) => {
    const { s, calId } = calOf(projectId, key)
    const n = await refreshSubscription(s, calId)
    changed(projectId)
    return n
  })
  handle('cal:import', (projectId: string, key: string) => importFile(projectId, key))
  handle('cal:export', (projectId: string, key: string) => exportFile(projectId, key))
  handle('cal:invite', (projectId: string, accountId: string, folder: string, uid: number, partId: string) => invite(projectId, accountId, folder, uid, partId))
  handle('cal:respond', (projectId: string, accountId: string, folder: string, uid: number, partId: string, input: RespondInput, confirmed: boolean) => respond(projectId, accountId, folder, uid, partId, input, confirmed))
  handle('cal:cancelled', (projectId: string, accountId: string, folder: string, uid: number, partId: string, removeIt: boolean) => applyCancellation(projectId, accountId, folder, uid, partId, !!removeIt))
  handle('cal:reminders', () => [...due.values()])
  handle('cal:reminderAction', (key: string, action: 'dismiss' | 'snooze', minutes?: number) => reminderAction(key, action === 'snooze' ? 'snooze' : 'dismiss', minutes))
  if (!timer) {
    timer = setInterval(() => {
      try {
        scanReminders()
      } catch (e) {
        console.error(`[calendar] couldn't check reminders: ${(e as Error).message}`)
      }
    }, 30_000)
    timer.unref?.()
    const first = setTimeout(() => {
      try {
        scanReminders()
      } catch {
        // the next check tries again
      }
    }, 5000)
    first.unref?.()
    subTimer = setInterval(() => void refreshDue(), 30 * 60_000)
    subTimer.unref?.()
  }
  onServiceQuit('calendar', () => {
    if (timer) clearInterval(timer)
    if (subTimer) clearInterval(subTimer)
    for (const s of stores.values()) s.close()
    stores.clear()
  })
}

// For tests: the module's own pieces without Electron's dialogs.
export const calendarInternals = { importText, exportText, scanReminders, storeFor, reminderAction, dueReminders: () => [...due.values()] }

