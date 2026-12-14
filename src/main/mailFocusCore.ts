// Focus / Other for the live Inbox (the rules themselves are pure, in src/shared/mailFocus.ts).
// Electron-free: mailCore.ts runs the sorter inside its own IMAP work, mail.ts opens the stores.
//
//   - One small SQLite file per account (userData/mail-data/focus/<account id>.sqlite, private
//     like the rest of mail-data): which Inbox email is in Focus or Other (`focus_box`, NULL =
//     not sorted yet), the account's "Always Focus / Always Other" choices, and what its Sent
//     mail says (addresses written to, Message-IDs sent), so replies and people stay in Focus.
//     Tables are only ever added to (CREATE IF NOT EXISTS, addColumnIfMissing): older files open.
//   - When: each time the Mail tab loads the Inbox's first page, AFTER the account's mail rules
//     have run (mailCore list()), so only mail still in the Inbox is sorted. New mail is sorted at
//     once; the rest of an existing Inbox ("Sort everything") is sorted in batches in the
//     background on a connection of its own, once.
//   - No model calls, no tokens: header rules only. Unsure mail stays in Focus.
//   - Nothing here logs addresses, subjects or mail text: counts only.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  applyOverride,
  classifyFocus,
  makeFocusContext,
  normaliseMessageId,
  normaliseSender,
  overrideFor,
  type FocusBox,
  type FocusContext,
  type FocusMessage,
  type FocusOverrides,
  type FocusResult,
  type FocusScope
} from '../shared/mailFocus'
import type { FetchedItem, ImapClient } from './mailImapCore'
import type { ParsedMessage } from './mailMimeCore'
import type { MailAccount } from '../shared/mail'

const MAX_HEADERS = 300
const MAX_VALUE = 2000

// A header block ("Name: value" lines, folded lines joined) as lower-case name -> first value.
export function parseHeaderBlock(block: Buffer | string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (!block) return out
  const text = (Buffer.isBuffer(block) ? block.toString('latin1') : block).split(/\r?\n\r?\n/)[0]
  let n = 0
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const c = line.indexOf(':')
    if (c <= 0) continue
    const k = line.slice(0, c).trim().toLowerCase()
    if (!k || k in out) continue
    out[k] = line.slice(c + 1).trim().slice(0, MAX_VALUE)
    if (++n >= MAX_HEADERS) break
  }
  return out
}

// What the rules need from one fetched Inbox email (envelope + header block).
export function focusMessageOf(item: Pick<FetchedItem, 'envelope' | 'header'>): FocusMessage {
  const e = item.envelope
  const h = parseHeaderBlock(item.header)
  const from = e?.from?.[0]
  return {
    from: from?.address ?? h.from ?? '',
    ...(from?.name ? { fromName: from.name } : {}),
    to: (e?.to ?? []).map((x) => x.address),
    cc: (e?.cc ?? []).map((x) => x.address),
    subject: e?.subject ?? '',
    headers: h,
    inReplyTo: e?.inReplyTo || h['in-reply-to'] || '',
    ...(h.references ? { references: h.references } : {})
  }
}

// The same from a whole parsed email (imported mail).
export function focusMessageFromParsed(p: ParsedMessage): FocusMessage {
  const headers: Record<string, string> = Object.create(null)
  for (const x of p.headers.slice(0, MAX_HEADERS)) {
    const k = String(x.name).toLowerCase()
    if (!(k in headers)) headers[k] = String(x.value ?? '').slice(0, MAX_VALUE)
  }
  return {
    from: p.from[0]?.address ?? '',
    ...(p.from[0]?.name ? { fromName: p.from[0].name } : {}),
    to: p.to.map((x) => x.address),
    cc: p.cc.map((x) => x.address),
    subject: p.subject,
    headers,
    inReplyTo: p.inReplyTo,
    references: p.references,
    snippet: String(p.text ?? '').slice(0, 600)
  }
}

// Additive schema changes only: a column is added when an older file doesn't have it yet.
export function addColumnIfMissing(db: DatabaseSync, table: string, column: string, decl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  return true
}

const isBox = (v: unknown): v is FocusBox => v === 'focus' || v === 'other'
const CHOSEN = 'You chose'

export interface FocusRow {
  uid: number
  sender: string
  messageId: string
  box: FocusBox
  reason: string
}

export function openFocusStore(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(uid INTEGER PRIMARY KEY, sender TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS overrides(key TEXT PRIMARY KEY, box TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sent(kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, value)) WITHOUT ROWID;
  `)
  // The per-message Focus / Other columns (NULL = not sorted yet), added to older files as needed.
  addColumnIfMissing(db, 'inbox', 'focus_box', 'TEXT')
  addColumnIfMissing(db, 'inbox', 'focus_reason', 'TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS inbox_box ON inbox(focus_box)')

  const q = {
    metaGet: db.prepare('SELECT value FROM meta WHERE key = ?'),
    metaSet: db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    uids: db.prepare('SELECT uid FROM inbox'),
    add: db.prepare('INSERT OR IGNORE INTO inbox(uid) VALUES(?)'),
    del: db.prepare('DELETE FROM inbox WHERE uid = ?'),
    clear: db.prepare('DELETE FROM inbox'),
    unsorted: db.prepare('SELECT uid FROM inbox WHERE focus_box IS NULL ORDER BY uid DESC LIMIT ?'),
    unsortedCount: db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE focus_box IS NULL'),
    set: db.prepare('UPDATE inbox SET sender = ?, message_id = ?, focus_box = ?, focus_reason = ? WHERE uid = ?'),
    setBox: db.prepare('UPDATE inbox SET focus_box = ?, focus_reason = ? WHERE uid = ?'),
    one: db.prepare('SELECT focus_box, focus_reason FROM inbox WHERE uid = ?'),
    inOther: db.prepare("SELECT uid FROM inbox WHERE focus_box = 'other' ORDER BY uid DESC"),
    inFocus: db.prepare("SELECT uid FROM inbox WHERE focus_box IS NULL OR focus_box <> 'other' ORDER BY uid DESC"),
    rows: db.prepare('SELECT uid, sender, focus_box, focus_reason FROM inbox WHERE sender <> \'\''),
    ovAll: db.prepare('SELECT key, box FROM overrides'),
    ovClear: db.prepare('DELETE FROM overrides'),
    ovSet: db.prepare('INSERT INTO overrides(key, box) VALUES(?, ?)'),
    sentAll: db.prepare('SELECT value FROM sent WHERE kind = ?'),
    sentAdd: db.prepare('INSERT OR IGNORE INTO sent(kind, value) VALUES(?, ?)')
  }
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const meta = (key: string): string | undefined => (q.metaGet.get(key) as { value: string } | undefined)?.value
  const setMeta = (key: string, value: string | number) => q.metaSet.run(key, String(value))

  return {
    meta,
    setMeta,
    // The Inbox's uids now (from the server): new ones added unsorted, gone ones dropped.
    syncUids(all: number[]): { added: number; removed: number } {
      const now = new Set(all)
      const have = new Set((q.uids.all() as { uid: number }[]).map((r) => r.uid))
      let added = 0
      let removed = 0
      tx(() => {
        for (const u of have) if (!now.has(u)) (q.del.run(u), removed++)
        for (const u of now) if (!have.has(u)) (q.add.run(u), added++)
      })
      return { added, removed }
    },
    count: (): number => (db.prepare('SELECT COUNT(*) AS n FROM inbox').get() as { n: number }).n,
    clearInbox: () => q.clear.run(),
    unsorted: (limit: number): number[] => (q.unsorted.all(limit) as { uid: number }[]).map((r) => r.uid),
    unsortedCount: (): number => (q.unsortedCount.get() as { n: number }).n,
    save(rows: FocusRow[]): void {
      tx(() => {
        for (const r of rows) q.set.run(r.sender, r.messageId, r.box, r.reason.slice(0, 200), r.uid)
      })
    },
    boxOf(uid: number): { box: FocusBox; reason: string } | null {
      const r = q.one.get(uid) as { focus_box: string | null; focus_reason: string | null } | undefined
      return r && isBox(r.focus_box) ? { box: r.focus_box, reason: r.focus_reason ?? '' } : null
    },
    // Newest first. Not sorted yet counts as Focus (when unsure, Focus).
    uidsIn: (box: FocusBox): number[] => ((box === 'other' ? q.inOther : q.inFocus).all() as { uid: number }[]).map((r) => r.uid),
    overrides(): FocusOverrides {
      const o: Record<string, FocusBox> = {}
      for (const r of q.ovAll.all() as { key: string; box: string }[]) if (isBox(r.box)) o[r.key] = r.box
      return o
    },
    setOverrides(o: FocusOverrides): void {
      tx(() => {
        q.ovClear.run()
        for (const [k, v] of Object.entries(o)) if (isBox(v)) q.ovSet.run(k, v)
      })
    },
    // After a choice changed: mail the choice covers follows it; mail a removed choice covered is sorted again.
    resort(overrides: FocusOverrides): { moved: number; again: number } {
      let moved = 0
      let again = 0
      tx(() => {
        for (const r of q.rows.all() as { uid: number; sender: string; focus_box: string | null; focus_reason: string | null }[]) {
          const chosen = overrideFor({ overrides }, r.sender)
          if (chosen) {
            const reason = chosen === 'focus' ? 'You chose Focus for this sender' : 'You chose Other for this sender'
            if (r.focus_box !== chosen || r.focus_reason !== reason) (q.setBox.run(chosen, reason, r.uid), moved++)
          } else if ((r.focus_reason ?? '').startsWith(CHOSEN)) (q.setBox.run(null, null, r.uid), again++)
        }
      })
      return { moved, again }
    },
    sentTo: (): string[] => (q.sentAll.all('to') as { value: string }[]).map((r) => r.value),
    sentIds: (): string[] => (q.sentAll.all('id') as { value: string }[]).map((r) => r.value),
    addSent(addresses: string[], ids: string[]): void {
      tx(() => {
        for (const a of addresses) {
          const n = normaliseSender(a)
          if (n) q.sentAdd.run('to', n)
        }
        for (const i of ids) {
          const n = normaliseMessageId(i)
          if (n) q.sentAdd.run('id', n)
        }
      })
    },
    close: () => db.close()
  }
}

export type FocusStore = ReturnType<typeof openFocusStore>

export interface FocusSorterDeps {
  store: (accountId: string) => FocusStore
  sentFolder: (a: MailAccount) => Promise<string | undefined> // the account's Sent folder path
  openConnection: (a: MailAccount) => Promise<ImapClient> // a connection of its own, for the backlog
  now?: () => number
  log?: (line: string) => void
  syncBatch?: number // sorted at once on a list (default 200)
  backgroundBatch?: number // per step in the background (default 200)
  pauseMs?: number // between background steps (default 300)
  sentEveryMs?: number // how often Sent is read again (default 5 minutes)
  sentFirst?: number // newest Sent emails read the first time (default 2000)
  // A Cloudflare inbox (no IMAP): one stored email, whole (null: it isn't there any more).
  readParsed?: (a: MailAccount, uid: number) => Promise<ParsedMessage | null>
  inlineBatch?: number // a Cloudflare inbox: sorted at once on a list (default 30; the rest in the background)
}

export interface FocusListInfo {
  box: FocusBox
  otherUnread: number
  focusUnread: number
  sorting: number // still waiting to be sorted (the backlog, in the background)
}

export function createFocusSorter(d: FocusSorterDeps) {
  const now = d.now ?? Date.now
  const syncBatch = d.syncBatch ?? 200
  const bgBatch = d.backgroundBatch ?? 200
  const pauseMs = d.pauseMs ?? 300
  const sentEvery = d.sentEveryMs ?? 5 * 60_000
  const sentFirst = d.sentFirst ?? 2000
  const inlineBatch = d.inlineBatch ?? 30
  const sentReadAt = new Map<string, number>()
  const running = new Map<string, Promise<void>>()
  const ctxCache = new Map<string, FocusContext>()

  const ownAddresses = (a: MailAccount): string[] => [a.address, a.username, ...(a.sendAs ?? [])].filter((x) => x && x.includes('@'))

  // The rules' lookups, built with makeFocusContext from this account's own addresses, Sent and choices.
  function contextFor(a: MailAccount): FocusContext {
    let c = ctxCache.get(a.id)
    if (!c) {
      const s = d.store(a.id)
      c = makeFocusContext({ ownAddresses: ownAddresses(a), sentTo: s.sentTo(), sentMessageIds: s.sentIds(), overrides: s.overrides() })
      ctxCache.set(a.id, c)
    }
    return c
  }

  // Sent mail: who you write to and the Message-IDs of what you sent (new ones since last time).
  async function readSent(a: MailAccount, c: ImapClient, force = false): Promise<void> {
    if (!force && now() - (sentReadAt.get(a.id) ?? 0) < sentEvery) return
    sentReadAt.set(a.id, now())
    const folder = await d.sentFolder(a).catch(() => undefined)
    if (!folder) return
    const s = d.store(a.id)
    const sel = await c.select(folder, true)
    let last = Number(s.meta('sent_last_uid') ?? 0)
    if (String(sel.uidValidity) !== s.meta('sent_validity')) {
      last = 0
      s.setMeta('sent_validity', sel.uidValidity)
    }
    if (!sel.exists) return
    const uids = (await c.uidSearch(`UID ${last + 1}:*`)).filter((u) => u > last).sort((x, y) => y - x)
    if (!uids.length) return
    const take = uids.slice(0, last ? 5000 : sentFirst)
    const to: string[] = []
    const ids: string[] = []
    for (let i = 0; i < take.length; i += 200) {
      for (const item of await c.uidFetch(take.slice(i, i + 200), '(UID ENVELOPE)')) {
        const e = item.envelope
        if (!e) continue
        for (const x of [...e.to, ...e.cc]) to.push(x.address)
        if (e.messageId) ids.push(e.messageId)
      }
    }
    s.addSent(to, ids)
    s.setMeta('sent_last_uid', uids[0])
    ctxCache.delete(a.id)
  }

  // Fetch the header blocks of these Inbox emails and sort them (the Inbox must be selected).
  async function sortUids(a: MailAccount, c: ImapClient, uids: number[]): Promise<number> {
    if (!uids.length) return 0
    const s = d.store(a.id)
    const ctx = contextFor(a)
    let n = 0
    for (let i = 0; i < uids.length; i += 100) {
      const rows: FocusRow[] = []
      for (const item of await c.uidFetchHeaders(uids.slice(i, i + 100))) {
        const m = focusMessageOf(item)
        const r: FocusResult = classifyFocus(m, ctx)
        rows.push({ uid: item.uid, sender: normaliseSender(m.from), messageId: normaliseMessageId(item.envelope?.messageId), box: r.box, reason: r.reason })
      }
      // An email the server no longer has: sorted as Focus so it isn't asked for again.
      const got = new Set(rows.map((r) => r.uid))
      for (const u of uids.slice(i, i + 100)) if (!got.has(u)) rows.push({ uid: u, sender: '', messageId: '', box: 'focus', reason: 'Not found on the server' })
      s.save(rows)
      n += rows.length
    }
    return n
  }

  // The list's step, on the list's own connection, after the mail rules: the Inbox's uids
  // brought up to date, then the newest unsorted emails sorted. The rest goes to the background.
  async function sync(a: MailAccount, c: ImapClient): Promise<void> {
    const s = d.store(a.id)
    try {
      await readSent(a, c)
    } catch (e) {
      d.log?.(`[mail focus] couldn't read Sent: ${(e as Error).message}`)
    }
    const sel = await c.select('INBOX', true)
    if (String(sel.uidValidity) !== s.meta('inbox_validity')) {
      s.clearInbox()
      s.setMeta('inbox_validity', sel.uidValidity)
      s.setMeta('inbox_next', 0)
    }
    // Nothing came or went since last time: no need to ask for every uid again.
    const same = Number(s.meta('inbox_next')) === sel.uidNext && s.count() === sel.exists && sel.uidNext > 0
    if (!same) {
      s.syncUids(sel.exists ? await c.uidSearch('ALL') : [])
      s.setMeta('inbox_next', sel.uidNext)
    }
    const sorted = await sortUids(a, c, s.unsorted(syncBatch))
    if (sorted) d.log?.(`[mail focus] sorted ${sorted} new email(s)`)
    if (s.unsortedCount() > 0) background(a)
  }

  // A Cloudflare inbox: each email read whole and sorted by the same rules. A read that fails
  // (not a missing email) stops the batch; those stay unsorted for next time.
  async function sortParsed(a: MailAccount, uids: number[]): Promise<number> {
    if (!uids.length || !d.readParsed) return 0
    const ctx = contextFor(a)
    const rows: FocusRow[] = []
    const read = d.readParsed
    try {
      // A few at a time: each is one read from the inbox's storage.
      for (let i = 0; i < uids.length; i += 6) {
        const part = uids.slice(i, i + 6)
        const got = await Promise.all(part.map((uid) => read(a, uid)))
        got.forEach((p, j) => {
          const uid = part[j]
          if (!p) return void rows.push({ uid, sender: '', messageId: '', box: 'focus', reason: 'Not found on the server' })
          const m = focusMessageFromParsed(p)
          const r: FocusResult = classifyFocus(m, ctx)
          rows.push({ uid, sender: normaliseSender(m.from), messageId: normaliseMessageId(p.messageId), box: r.box, reason: r.reason })
        })
      }
    } finally {
      if (rows.length) d.store(a.id).save(rows)
    }
    return rows.length
  }

  // The list's step for a Cloudflare inbox: its Inbox uids (from the list) brought up to date,
  // the newest few sorted at once, the rest in the background.
  async function syncInbox(a: MailAccount, uids: number[]): Promise<void> {
    const s = d.store(a.id)
    s.syncUids(uids)
    const sorted = await sortParsed(a, s.unsorted(inlineBatch))
    if (sorted) d.log?.(`[mail focus] sorted ${sorted} new email(s)`)
    if (s.unsortedCount() > 0) void background(a)
  }

  // Unread counts for the toggle from what the list already knows (a Cloudflare inbox).
  function unreadFrom(a: MailAccount, unseen: number[]): { otherUnread: number; focusUnread: number } {
    const other = new Set(d.store(a.id).uidsIn('other'))
    const o = unseen.filter((u) => other.has(u)).length
    return { otherUnread: o, focusUnread: unseen.length - o }
  }

  // "Sort everything": the rest of the Inbox in batches, on a connection of its own, once.
  function background(a: MailAccount): Promise<void> {
    const had = running.get(a.id)
    if (had) return had
    const job = (async () => {
      if (a.cloudflare) {
        let total = 0
        try {
          const s = d.store(a.id)
          for (;;) {
            const batch = s.unsorted(Math.min(bgBatch, 50))
            if (!batch.length) break
            const n = await sortParsed(a, batch)
            total += n
            if (n < batch.length) break // a read failed: next time
            await new Promise((r) => setTimeout(r, pauseMs))
          }
          if (total) d.log?.(`[mail focus] sorted ${total} older email(s) in the background`)
        } catch (e) {
          d.log?.(`[mail focus] background sorting stopped: ${(e as Error).message}`)
        } finally {
          running.delete(a.id)
        }
        return
      }
      let c: ImapClient | null = null
      let total = 0
      try {
        const s = d.store(a.id)
        c = await d.openConnection(a)
        await c.select('INBOX', true)
        for (;;) {
          const batch = s.unsorted(bgBatch)
          if (!batch.length) break
          total += await sortUids(a, c, batch)
          await new Promise((r) => setTimeout(r, pauseMs))
        }
        if (total) d.log?.(`[mail focus] sorted ${total} older email(s) in the background`)
      } catch (e) {
        d.log?.(`[mail focus] background sorting stopped: ${(e as Error).message}`)
      } finally {
        running.delete(a.id)
        await c?.logout().catch(() => undefined)
      }
    })()
    running.set(a.id, job)
    return job
  }

  // Unread counts for the toggle (the Inbox must be selected).
  async function unreadCounts(a: MailAccount, c: ImapClient): Promise<{ otherUnread: number; focusUnread: number }> {
    const unseen = await c.uidSearch('UNSEEN')
    const other = new Set(d.store(a.id).uidsIn('other'))
    let o = 0
    for (const u of unseen) if (other.has(u)) o++
    return { otherUnread: o, focusUnread: unseen.length - o }
  }

  // "Always Focus / Always Other" for a sender or its whole domain (box null: forget the choice).
  // That sender's mail already here follows at once; new mail follows from now on.
  function choose(a: MailAccount, sender: string, box: FocusBox | null, scope: FocusScope): { moved: number; overrides: FocusOverrides } {
    const s = d.store(a.id)
    const next = applyOverride(s.overrides(), sender, box, scope)
    s.setOverrides(next)
    ctxCache.delete(a.id)
    const r = s.resort(next)
    if (r.again) background(a)
    return { moved: r.moved + r.again, overrides: next }
  }

  return {
    sync,
    syncInbox,
    unreadFrom,
    background,
    unreadCounts,
    choose,
    contextFor,
    readSent,
    // Addresses this account has written to (its Sent mail), for the mail assistant.
    sentTo: (a: MailAccount): string[] => d.store(a.id).sentTo(),
    boxOf: (a: MailAccount, uid: number) => d.store(a.id).boxOf(uid),
    uidsIn: (a: MailAccount, box: FocusBox) => d.store(a.id).uidsIn(box),
    overrides: (a: MailAccount) => d.store(a.id).overrides(),
    pending: (a: MailAccount) => d.store(a.id).unsortedCount(),
    idle: (accountId: string) => running.get(accountId) ?? Promise.resolve(),
    forget(accountId: string) {
      ctxCache.delete(accountId)
      sentReadAt.delete(accountId)
    }
  }
}

export type FocusSorter = ReturnType<typeof createFocusSorter>
