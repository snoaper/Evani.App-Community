// The local mail archive for one account (design ideas from msgvault, MIT;
// no code copied). Electron-free; mailImport.ts opens one per account under
// userData/mail-data/archive/<account id>/ (mail-data is private:
// dataGuardCore.ts PRIVATE_ITEMS).
//
//   archive.sqlite   one row per message (Message-ID, date, from, to, subject,
//                    flags, labels, thread), where it was (folder + UID), the
//                    import checkpoints, and a search index over subject,
//                    sender and body text (SQLite FTS5, built into Electron's
//                    node:sqlite; a small word index of our own if FTS5 is missing)
//   eml/ab/<sha256>.eml     each raw message, once (named by its SHA-256)
//   files/ab/<sha256>       each attachment, once, however many emails carry it
//
// The same message seen twice (a stop and restart, the same mail in two folders,
// a Gmail message with several labels) is stored once: its SHA-256 says so.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseMessage } from './mailMimeCore'
import { mailHtmlToText } from './mailHtmlCore'
import type { MailAddress, MailSpecial } from '../shared/mail'
import type { ArchiveAttachment, ArchiveFolder, ArchiveListItem, ArchiveListPage, ArchiveSource } from '../shared/mailArchive'
import { classifyFocus, normaliseSender, overrideFor, type FocusContext, type FocusOverrides } from '../shared/mailFocus' // Focus / Other
import { addColumnIfMissing, focusMessageFromParsed } from './mailFocusCore'

export interface ArchiveAddInput {
  raw: Buffer
  folders: { path: string; uid?: number }[] // where it was on the server
  flags?: string[] // IMAP flags (\Seen, \Flagged, ...)
  labels?: string[] // Gmail labels, Outlook categories
  remoteKey?: string // the server's own id for it ("imap:<folder>:<uidvalidity>:<uid>", "gm:<id>", "graph:<id>")
  threadId?: string // Gmail's X-GM-THRID or Outlook's conversation id
  internalDate?: number
}

export interface ArchiveRow {
  id: number
  sha256: string
  eml: string // full path of the .eml file
  item: ArchiveListItem
  cc: MailAddress[]
  replyTo: MailAddress[]
  attachments: (ArchiveAttachment & { part: string })[]
}

export interface ArchiveCheckpoint {
  uidValidity: number
  lastUid: number
}

const MAX_BODY_INDEX = 200_000 // characters of body text put in the index per message
const MAX_TERMS = 4000 // words per message in the fallback index

const shaOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

const writeOnce = (file: string, data: Buffer): void => {
  if (fs.existsSync(file)) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, data)
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    if (!fs.existsSync(file)) throw e
  }
}

// Words for the fallback index and its searches: lower case, accents off.
export function wordsOf(text: string): string[] {
  const plain = String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
  return plain.match(/[\p{L}\p{N}]+/gu) ?? []
}

// Is FTS5 compiled into this SQLite?
export function hasFts5(): boolean {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE VIRTUAL TABLE t USING fts5(a)')
    return true
  } catch {
    return false
  } finally {
    db.close()
  }
}

// A search box's words as an FTS5 query: every word must match (as a word
// start), "from:" and "subject:" look in one field, quotes keep a phrase.
export function ftsQuery(query: string): string {
  const out: string[] = []
  const re = /(?:(from|sender|subject|body):)?(?:"([^"]*)"|(\S+))/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(String(query ?? '')))) {
    const field = m[1]?.toLowerCase()
    const phrase = m[2] !== undefined
    const words = wordsOf(m[2] ?? m[3] ?? '')
    if (!words.length) continue
    const col = field === 'from' || field === 'sender' ? 'sender : ' : field === 'subject' ? 'subject : ' : field === 'body' ? 'body : ' : ''
    if (phrase) out.push(`${col}"${words.join(' ')}"`)
    else for (const w of words) out.push(`${col}"${w}"*`)
    if (out.length >= 16) break
  }
  return out.join(' AND ')
}

const addrJson = (list: MailAddress[] | undefined) => JSON.stringify((list ?? []).slice(0, 200))
const addrs = (s: unknown): MailAddress[] => {
  try {
    const v = JSON.parse(String(s ?? '[]'))
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}
const senderText = (list: MailAddress[]) => list.map((a) => `${a.name ?? ''} ${a.address}`).join(' ')

export interface ArchiveOptions {
  fts?: boolean // false: use the fallback word index even if FTS5 is there (tests)
  now?: () => number
  // Focus / Other: the account's rules context (its own addresses, Sent and choices). Imported
  // Inbox mail is sorted as it comes in; without it, it waits (NULL) for sortFocus.
  focus?: () => FocusContext | undefined
}

const isInboxPath = (f: string) => f.toUpperCase() === 'INBOX'

export function openArchive(dir: string, opts: ArchiveOptions = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const now = opts.now ?? Date.now
  const db = new DatabaseSync(path.join(dir, 'archive.sqlite'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(
      id INTEGER PRIMARY KEY,
      sha256 TEXT NOT NULL UNIQUE,
      message_id TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      date INTEGER NOT NULL DEFAULT 0,
      from_json TEXT NOT NULL DEFAULT '[]',
      to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      reply_to_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '',
      flags TEXT NOT NULL DEFAULT '',
      labels TEXT NOT NULL DEFAULT '[]',
      size INTEGER NOT NULL DEFAULT 0,
      has_attachments INTEGER NOT NULL DEFAULT 0,
      snippet TEXT NOT NULL DEFAULT '',
      imported_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_date ON messages(date DESC);
    CREATE INDEX IF NOT EXISTS messages_msgid ON messages(message_id);
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
    CREATE TABLE IF NOT EXISTS folders(path TEXT PRIMARY KEY, name TEXT NOT NULL, special TEXT, source TEXT NOT NULL DEFAULT 'imap');
    CREATE TABLE IF NOT EXISTS locations(folder TEXT NOT NULL, message INTEGER NOT NULL, uid INTEGER, PRIMARY KEY(folder, message)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS locations_message ON locations(message);
    CREATE TABLE IF NOT EXISTS remote(key TEXT PRIMARY KEY, message INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS checkpoints(folder TEXT PRIMARY KEY, uid_validity INTEGER NOT NULL, last_uid INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS attachments(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, content_type TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS message_attachments(message INTEGER NOT NULL, part TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(message, part)) WITHOUT ROWID;
  `)
  // Focus / Other (additive: older archives get the columns; NULL = not sorted yet).
  addColumnIfMissing(db, 'messages', 'focus_box', 'TEXT')
  addColumnIfMissing(db, 'messages', 'focus_reason', 'TEXT')
  // The search index: FTS5 when this SQLite has it (it does in Electron 44 and Node 24),
  // else our own word table. Which one is remembered, so an archive keeps its kind.
  const metaGet = db.prepare('SELECT value FROM meta WHERE key = ?')
  const metaSet = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const getMeta = (key: string): string | undefined => (metaGet.get(key) as { value: string } | undefined)?.value
  const setMeta = (key: string, value: string) => metaSet.run(key, value)
  let index = getMeta('index')
  if (!index) {
    index = opts.fts !== false && hasFts5() ? 'fts5' : 'words'
    setMeta('index', index)
  }
  const useFts = index === 'fts5'
  if (useFts) db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(subject, sender, body, tokenize='unicode61 remove_diacritics 2')")
  else db.exec('CREATE TABLE IF NOT EXISTS terms(term TEXT NOT NULL, message INTEGER NOT NULL, PRIMARY KEY(term, message)) WITHOUT ROWID')

  const emlPath = (sha: string) => path.join(dir, 'eml', sha.slice(0, 2), `${sha}.eml`)
  const filePath = (sha: string) => path.join(dir, 'files', sha.slice(0, 2), sha)

  const q = {
    bySha: db.prepare('SELECT id, labels FROM messages WHERE sha256 = ?'),
    insert: db.prepare(
      `INSERT INTO messages(sha256, message_id, thread_id, date, from_json, to_json, cc_json, reply_to_json, subject, flags, labels, size, has_attachments, snippet, imported_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    setLabels: db.prepare('UPDATE messages SET labels = ? WHERE id = ?'),
    location: db.prepare('INSERT OR IGNORE INTO locations(folder, message, uid) VALUES(?, ?, ?)'),
    remoteGet: db.prepare('SELECT message FROM remote WHERE key = ?'),
    remoteSet: db.prepare('INSERT OR IGNORE INTO remote(key, message) VALUES(?, ?)'),
    att: db.prepare('INSERT OR IGNORE INTO attachments(sha256, size, content_type) VALUES(?, ?, ?)'),
    msgAtt: db.prepare('INSERT OR IGNORE INTO message_attachments(message, part, sha256, name) VALUES(?, ?, ?, ?)'),
    fts: useFts ? db.prepare('INSERT INTO fts(rowid, subject, sender, body) VALUES(?, ?, ?, ?)') : null,
    term: useFts ? null : db.prepare('INSERT OR IGNORE INTO terms(term, message) VALUES(?, ?)'),
    folderSet: db.prepare('INSERT INTO folders(path, name, special, source) VALUES(?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET name = excluded.name, special = excluded.special, source = excluded.source'),
    cpGet: db.prepare('SELECT uid_validity, last_uid FROM checkpoints WHERE folder = ?'),
    cpSet: db.prepare('INSERT INTO checkpoints(folder, uid_validity, last_uid) VALUES(?, ?, ?) ON CONFLICT(folder) DO UPDATE SET uid_validity = excluded.uid_validity, last_uid = excluded.last_uid'),
    cpClear: db.prepare('DELETE FROM checkpoints'),
    row: db.prepare('SELECT * FROM messages WHERE id = ?'),
    rowFolders: db.prepare('SELECT folder FROM locations WHERE message = ? ORDER BY folder'),
    rowAtts: db.prepare('SELECT ma.part, ma.sha256, ma.name, a.size, a.content_type FROM message_attachments ma JOIN attachments a ON a.sha256 = ma.sha256 WHERE ma.message = ? ORDER BY ma.part'),
    setFocus: db.prepare('UPDATE messages SET focus_box = ?, focus_reason = ? WHERE id = ?'),
    // Inbox mail not sorted yet (Inbox: the folder named INBOX, or the one marked as the inbox).
    unsortedInbox: db.prepare(
      "SELECT m.id, m.sha256 FROM messages m WHERE m.focus_box IS NULL AND EXISTS (SELECT 1 FROM locations l LEFT JOIN folders f ON f.path = l.folder WHERE l.message = m.id AND (upper(l.folder) = 'INBOX' OR f.special = 'inbox')) ORDER BY m.date DESC LIMIT ?"
    ),
    unsortedCount: db.prepare("SELECT count(*) AS n FROM messages m WHERE m.focus_box IS NULL AND EXISTS (SELECT 1 FROM locations l LEFT JOIN folders f ON f.path = l.folder WHERE l.message = m.id AND (upper(l.folder) = 'INBOX' OR f.special = 'inbox'))"),
    sortedInbox: db.prepare('SELECT id, from_json, focus_box, focus_reason FROM messages WHERE focus_box IS NOT NULL')
  }

  let depth = 0
  // Runs fn in one transaction (nested calls join the outer one).
  function tx<T>(fn: () => T): T {
    if (depth > 0) {
      depth++
      try {
        return fn()
      } finally {
        depth--
      }
    }
    db.exec('BEGIN')
    depth = 1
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
    } finally {
      depth = 0
    }
  }

  const toItem = (r: any, folders?: string[]): ArchiveListItem => {
    const flags = String(r.flags ?? '').toLowerCase().split(' ')
    let labels: string[] = []
    try {
      labels = JSON.parse(String(r.labels ?? '[]'))
    } catch {
      labels = []
    }
    return {
      id: Number(r.id),
      folders: folders ?? (q.rowFolders.all(r.id) as { folder: string }[]).map((x) => x.folder),
      labels,
      messageId: String(r.message_id ?? ''),
      threadId: String(r.thread_id ?? ''),
      from: addrs(r.from_json),
      to: addrs(r.to_json),
      subject: String(r.subject ?? ''),
      date: Number(r.date) || 0,
      seen: flags.includes('\\seen'),
      flagged: flags.includes('\\flagged'),
      hasAttachments: !!Number(r.has_attachments),
      size: Number(r.size) || 0,
      snippet: String(r.snippet ?? ''),
      ...(r.focus_box === 'focus' || r.focus_box === 'other' ? { focusBox: r.focus_box as 'focus' | 'other', focusReason: String(r.focus_reason ?? '') } : {})
    }
  }

  // Focus / Other for one parsed Inbox email (null: no context to sort with yet).
  function focusOf(p: ReturnType<typeof parseMessage>): { box: string; reason: string } | null {
    const ctx = opts.focus?.()
    if (!ctx) return null
    const r = classifyFocus(focusMessageFromParsed(p), ctx)
    return { box: r.box, reason: r.reason.slice(0, 200) }
  }

  function addLocations(id: number, input: ArchiveAddInput) {
    for (const f of input.folders) q.location.run(f.path, id, f.uid ?? null)
    if (input.remoteKey) q.remoteSet.run(input.remoteKey, id)
  }

  // Store one raw message (or, if it's already here, just note where else it was).
  function add(input: ArchiveAddInput): { id: number; added: boolean } {
    const raw = input.raw
    const sha = shaOf(raw)
    const have = q.bySha.get(sha) as { id: number; labels: string } | undefined
    if (have) {
      return tx(() => {
        const id = Number(have.id)
        addLocations(id, input)
        if (input.labels?.length) {
          let old: string[] = []
          try {
            old = JSON.parse(have.labels)
          } catch {
            old = []
          }
          const merged = [...new Set([...old, ...input.labels])]
          if (merged.length !== old.length) q.setLabels.run(JSON.stringify(merged), id)
        }
        return { id, added: false }
      })
    }
    // The files first (written once, by hash), then the rows in one go.
    writeOnce(emlPath(sha), raw)
    const p = parseMessage(raw)
    const atts = p.attachments.map((a) => {
      const s = shaOf(a.data)
      writeOnce(filePath(s), a.data)
      return { part: a.id, sha: s, name: a.name || 'attachment', size: a.data.length, contentType: a.contentType || 'application/octet-stream' }
    })
    const body = (p.text || (p.html ? mailHtmlToText(p.html) : '')).slice(0, MAX_BODY_INDEX)
    const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 200)
    const thread = input.threadId || p.references[0] || p.inReplyTo || p.messageId || sha
    return tx(() => {
      const r = q.insert.run(
        sha,
        p.messageId,
        thread,
        p.date || input.internalDate || 0,
        addrJson(p.from),
        addrJson(p.to),
        addrJson(p.cc),
        addrJson(p.replyTo),
        p.subject,
        (input.flags ?? []).join(' '),
        JSON.stringify([...new Set(input.labels ?? [])]),
        raw.length,
        p.attachments.some((a) => !a.inline) ? 1 : 0,
        snippet,
        now()
      )
      const id = Number(r.lastInsertRowid)
      addLocations(id, input)
      // Focus / Other: imported Inbox mail is sorted as it comes in.
      if (input.folders.some((f) => isInboxPath(f.path))) {
        const f = focusOf(p)
        if (f) q.setFocus.run(f.box, f.reason, id)
      }
      for (const a of atts) {
        q.att.run(a.sha, a.size, a.contentType)
        q.msgAtt.run(id, a.part, a.sha, a.name)
      }
      const sender = senderText(p.from)
      if (q.fts) q.fts.run(id, p.subject, sender, body)
      else if (q.term) {
        const words = [...new Set([...wordsOf(p.subject), ...wordsOf(sender), ...wordsOf(body)])].slice(0, MAX_TERMS)
        for (const w of words) q.term.run(w, id)
      }
      return { id, added: true }
    })
  }

  // ---- Lists and search ----

  const folderClause = (folder: string | undefined) => (folder ? ' AND m.id IN (SELECT message FROM locations WHERE folder = ?)' : '')

  function page(folder: string, query: string, offset: number, limit: number, ids: { where: string; params: (string | number)[] }): ArchiveListPage {
    const off = Math.max(0, Math.floor(offset) || 0)
    const lim = Math.min(200, Math.max(1, Math.floor(limit) || 50))
    const fp = folder ? [folder] : []
    const total = Number((db.prepare(`SELECT count(*) AS n FROM messages m WHERE ${ids.where}${folderClause(folder)}`).get(...ids.params, ...fp) as { n: number }).n)
    const rows = db.prepare(`SELECT m.* FROM messages m WHERE ${ids.where}${folderClause(folder)} ORDER BY m.date DESC, m.id DESC LIMIT ? OFFSET ?`).all(...ids.params, ...fp, lim, off)
    return { folder, query, offset: off, limit: lim, total, items: rows.map((r) => toItem(r)), hasMore: off + rows.length < total }
  }

  function search(query: string, opts: { folder?: string; offset?: number; limit?: number } = {}): ArchiveListPage {
    const qtext = String(query ?? '').trim().slice(0, 300)
    const folder = opts.folder ?? ''
    if (!qtext) return list(folder, opts.offset, opts.limit)
    if (useFts) {
      const match = ftsQuery(qtext)
      if (!match) return { folder, query: qtext, offset: 0, limit: opts.limit ?? 50, total: 0, items: [], hasMore: false }
      return page(folder, qtext, opts.offset ?? 0, opts.limit ?? 50, { where: 'm.id IN (SELECT rowid FROM fts WHERE fts MATCH ?)', params: [match] })
    }
    // Our own index: every word must start a word somewhere in the message.
    const words = [...new Set(wordsOf(qtext.replace(/\b(from|sender|subject|body):/gi, ' ')))].slice(0, 16)
    if (!words.length) return { folder, query: qtext, offset: 0, limit: opts.limit ?? 50, total: 0, items: [], hasMore: false }
    const sub = words.map(() => 'SELECT message FROM terms WHERE term >= ? AND term < ?').join(' INTERSECT ')
    return page(folder, qtext, opts.offset ?? 0, opts.limit ?? 50, { where: `m.id IN (${sub})`, params: words.flatMap((w) => [w, `${w}￿`]) })
  }

  function list(folder = '', offset = 0, limit = 50): ArchiveListPage {
    return page(folder, '', offset, limit, { where: '1 = 1', params: [] })
  }

  return {
    dir,
    index: index as 'fts5' | 'words',
    tx,
    add,
    getMeta,
    setMeta,
    hasRemote: (key: string): boolean => !!q.remoteGet.get(key),
    // The archive's id for a server id it has seen (null: not here yet).
    remoteMessage: (key: string): number | null => {
      const r = q.remoteGet.get(key) as { message: number } | undefined
      return r ? Number(r.message) : null
    },
    // Focus / Other: Inbox mail not sorted yet (older archives, or imported before the rules
    // context was there), sorted in batches of `limit`, newest first. Returns how many were sorted.
    sortFocus(limit = 200): number {
      if (!opts.focus?.()) return 0
      const rows = q.unsortedInbox.all(limit) as { id: number; sha256: string }[]
      if (!rows.length) return 0
      tx(() => {
        for (const r of rows) {
          let f: { box: string; reason: string } | null = { box: 'focus', reason: 'Couldn’t be read' }
          try {
            f = focusOf(parseMessage(fs.readFileSync(emlPath(r.sha256))))
          } catch {
            // left as Focus: when unsure, Focus
          }
          if (f) q.setFocus.run(f.box, f.reason, r.id)
        }
      })
      return rows.length
    },
    unsortedFocus: (): number => Number((q.unsortedCount.get() as { n: number }).n),
    // A changed "Always Focus / Always Other": that sender's mail here follows it; mail a
    // removed choice covered is sorted again (back to NULL, then sortFocus).
    resortFocus(overrides: FocusOverrides): number {
      let n = 0
      tx(() => {
        for (const r of q.sortedInbox.all() as { id: number; from_json: string; focus_box: string; focus_reason: string | null }[]) {
          const sender = normaliseSender(addrs(r.from_json)[0]?.address)
          const chosen = sender ? overrideFor({ overrides }, sender) : null
          if (chosen) {
            const reason = chosen === 'focus' ? 'You chose Focus for this sender' : 'You chose Other for this sender'
            if (r.focus_box !== chosen || r.focus_reason !== reason) (q.setFocus.run(chosen, reason, r.id), n++)
          } else if ((r.focus_reason ?? '').startsWith('You chose')) (q.setFocus.run(null, null, r.id), n++)
        }
      })
      return n
    },
    // A message already here was also in this folder (a Gmail label added since): no download needed.
    addLocation: (id: number, folder: string, uid?: number) => q.location.run(folder, id, uid ?? null),
    setFolder(f: { path: string; name: string; special?: MailSpecial; source: ArchiveSource }) {
      q.folderSet.run(f.path, f.name, f.special ?? null, f.source)
    },
    checkpoint(folder: string): ArchiveCheckpoint | null {
      const r = q.cpGet.get(folder) as { uid_validity: number; last_uid: number } | undefined
      return r ? { uidValidity: Number(r.uid_validity), lastUid: Number(r.last_uid) } : null
    },
    setCheckpoint(folder: string, cp: ArchiveCheckpoint) {
      q.cpSet.run(folder, cp.uidValidity, cp.lastUid)
    },
    clearCheckpoints() {
      q.cpClear.run()
    },
    folders(): ArchiveFolder[] {
      const rows = db
        .prepare('SELECT l.folder AS path, count(*) AS n, f.name AS name, f.special AS special FROM locations l LEFT JOIN folders f ON f.path = l.folder GROUP BY l.folder')
        .all() as { path: string; n: number; name: string | null; special: string | null }[]
      return rows.map((r) => {
        const parts = r.path.split('/')
        return { path: r.path, name: r.name || parts[parts.length - 1], depth: parts.length - 1, ...(r.special ? { special: r.special as MailSpecial } : {}), count: Number(r.n) }
      })
    },
    list,
    search,
    get(id: number): ArchiveRow | null {
      const r = q.row.get(Number(id)) as any
      if (!r) return null
      const atts = (q.rowAtts.all(r.id) as any[]).map((a) => ({ id: String(a.sha256), part: String(a.part), name: String(a.name), size: Number(a.size), contentType: String(a.content_type) }))
      return { id: Number(r.id), sha256: String(r.sha256), eml: emlPath(String(r.sha256)), item: toItem(r), cc: addrs(r.cc_json), replyTo: addrs(r.reply_to_json), attachments: atts }
    },
    raw(id: number): Buffer | null {
      const r = q.row.get(Number(id)) as any
      if (!r) return null
      try {
        return fs.readFileSync(emlPath(String(r.sha256)))
      } catch {
        return null
      }
    },
    attachmentFile(sha: string): string | null {
      if (!/^[0-9a-f]{64}$/.test(sha)) return null
      const f = filePath(sha)
      return fs.existsSync(f) ? f : null
    },
    stats(): { messages: number; bytes: number; attachments: number } {
      const m = db.prepare('SELECT count(*) AS n, coalesce(sum(size), 0) AS b FROM messages').get() as { n: number; b: number }
      const a = db.prepare('SELECT count(*) AS n FROM attachments').get() as { n: number }
      return { messages: Number(m.n), bytes: Number(m.b), attachments: Number(a.n) }
    },
    close() {
      try {
        db.close()
      } catch {
        // closed already
      }
    }
  }
}

export type MailArchive = ReturnType<typeof openArchive>
