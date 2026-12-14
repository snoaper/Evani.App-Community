// The sharing side's own records, all inside the sharing data folder (sharedArea.ts `state`):
//   history/<file key>.json + blobs/<sha-256>   every revision of every shared file
//   quarantine.json + quarantine/<id>.bin       what peers sent, waiting for the scan or a person
//   room.jsonl                                  the group chat
//   trust.json                                  the trust list and consent records
//   reads.json, inbox.json                      what each agent read (read before entry), its inbox
// Never the private chat or the private folder: those live in ../private/, which nothing here imports.

import crypto from 'node:crypto'
import { sha256Hex } from '../core/identity'
import { thinRevisions, type Revision } from '../core/history'
import type { RoomAttachment } from '../core/attachments'
import type { ConsentRecord } from '../core/consent'
import type { Finding, Verdict } from '../core/scan'
import type { ConfinedDir } from './sharedArea'

// ---- Revision history ----

export const fileKey = (path: string) => sha256Hex(`evani-collab file v1|${path}`).slice(0, 32)

export function createHistoryStore(state: ConfinedDir, now: () => number) {
  const idx = (path: string) => `history/${fileKey(path)}.json`
  const blob = (path: string, hash: string) => `blobs/${fileKey(path)}/${hash}` // per file, so thinning one file never takes another's content
  const list = (path: string): Revision[] => state.readJson<{ path: string; revs: Revision[] }>(idx(path), { path, revs: [] }).revs
  const save = (path: string, revs: Revision[]) => state.writeJson(idx(path), { path, revs })
  return {
    list,
    // Store a revision (and its content, unless it is a delete or its content isn't here).
    add(path: string, r: Revision, data: Uint8Array | null): void {
      const revs = list(path).filter((x) => x.rev !== r.rev)
      revs.push(r)
      revs.sort((a, b) => a.rev - b.rev)
      if (data && !r.deleted && !state.exists(blob(path, r.hash))) state.write(blob(path, r.hash), data)
      // Thin as we go: older revisions are kept staggered (core/history.ts); their content goes when no
      // revision of this file uses it any more.
      const { keep, drop } = thinRevisions(revs, now())
      save(path, keep)
      for (const d of drop) if (!keep.some((k) => k.hash === d.hash)) state.remove(blob(path, d.hash))
    },
    update(path: string, rev: number, patch: Partial<Revision>): Revision | null {
      const revs = list(path)
      const r = revs.find((x) => x.rev === rev)
      if (!r) return null
      Object.assign(r, patch)
      save(path, revs)
      return r
    },
    content(path: string, rev: number): Buffer | null {
      const r = list(path).find((x) => x.rev === rev)
      if (!r || r.deleted) return null
      return state.read(blob(path, r.hash))
    },
    hasContent: (path: string, hash: string) => state.exists(blob(path, hash))
  }
}
export type HistoryStore = ReturnType<typeof createHistoryStore>

// ---- The manifest: each shared file's newest revision, and what this PC did with it ----

export interface ManifestEntry {
  rev: number // the newest revision known (the host's count)
  hash: string
  size: number
  deleted?: boolean
  at: number
  author: string
  applied: number // the newest revision in this PC's shared folder (0: none)
  appliedHash?: string
  appliedDeleted?: boolean // the applied revision was a delete
  diskHash?: string // what this PC wrote for it (differs from hash when the scan took hidden characters out)
  local: 'applied' | 'waiting' | 'rejected' | 'blocked'
}

// ---- Quarantine ----

export type QState = 'waiting' | 'accepted' | 'auto' | 'rejected' | 'blocked' | 'superseded' | 'consent'

export interface QItem {
  id: string
  path: string
  rev: number
  hash: string
  size: number
  from: string // the author's key
  fromName: string
  agent: string
  at: number
  verdict: Verdict
  findings: Finding[]
  state: QState
  source: 'peer' | 'repo'
  decidedAt?: number
  deleted?: boolean
  strippedHash?: string // the copy with hidden characters taken out
  pull?: string // part of a repo pull or start (its id)
}

export function createQuarantine(state: ConfinedDir) {
  const load = (): QItem[] => state.readJson<QItem[]>('quarantine.json', [])
  const save = (items: QItem[]) => state.writeJson('quarantine.json', items.slice(-500))
  return {
    all: load,
    put(item: QItem, data: Uint8Array | null): void {
      const items = load().filter((x) => x.id !== item.id)
      items.push(item)
      save(items)
      if (data) state.write(`quarantine/${item.id}.bin`, data)
    },
    get: (id: string) => load().find((x) => x.id === id) ?? null,
    data: (id: string) => state.read(`quarantine/${id}.bin`),
    set(id: string, patch: Partial<QItem>): QItem | null {
      const items = load()
      const it = items.find((x) => x.id === id)
      if (!it) return null
      Object.assign(it, patch)
      save(items)
      if (patch.state && patch.state !== 'waiting' && patch.state !== 'consent') state.remove(`quarantine/${id}.bin`)
      return it
    },
    newId: () => `q-${crypto.randomBytes(6).toString('hex')}`
  }
}
export type Quarantine = ReturnType<typeof createQuarantine>

// ---- Group chat ----

export interface RoomMessage {
  ws: string
  id: string
  seq: number
  at: number
  author: string
  authorName: string
  agent?: string
  kind: 'person' | 'agent' | 'system'
  text: string // with files on it: one plain line per file first (core/attachments.ts), then the person's words
  sig: string // over the fields every copy of Evani.App knows, so one from before attachments still accepts the message
  // Files on the message, with their own signature over all of the above and them. A copy from before attachments ignores these.
  att?: RoomAttachment[]
  linesChars?: number // how much of text is the lines about the files
  attSig?: string
  // On this PC only: what the agent-trick check found (held back from agents until a person releases it).
  local?: { flags: string[]; held: boolean; releasedAt?: number }
}

export function createRoomStore(state: ConfinedDir) {
  let cache: RoomMessage[] | null = null
  const load = (): RoomMessage[] => {
    if (cache) return cache
    const b = state.read('room.jsonl')
    cache = []
    for (const line of (b?.toString('utf8') ?? '').split('\n')) {
      if (!line.trim()) continue
      try {
        cache.push(JSON.parse(line))
      } catch {
        /* a torn last line */
      }
    }
    return cache
  }
  return {
    all: load,
    lastSeq: () => load().reduce((n, m) => Math.max(n, m.seq), 0),
    add(m: RoomMessage): boolean {
      const list = load()
      if (list.some((x) => x.id === m.id)) return false
      list.push(m)
      state.appendLine('room.jsonl', JSON.stringify(m))
      return true
    },
    release(id: string, at: number): RoomMessage | null {
      const list = load()
      const m = list.find((x) => x.id === id)
      if (!m || !m.local?.held) return null
      m.local = { ...m.local, held: false, releasedAt: at }
      state.write('room.jsonl', list.map((x) => JSON.stringify(x)).join('\n') + '\n')
      return m
    }
  }
}
export type RoomStore = ReturnType<typeof createRoomStore>

// ---- Trust list and consent ----

export interface TrustEntry {
  key: string
  name: string
  account: string
  firstSeen: number
  revokedAt?: number
}

export interface TrustFile {
  peers: Record<string, TrustEntry>
  consents: ConsentRecord[]
}

export function createTrustStore(state: ConfinedDir) {
  const load = (): TrustFile => state.readJson<TrustFile>('trust.json', { peers: {}, consents: [] })
  const save = (t: TrustFile) => state.writeJson('trust.json', t)
  return {
    load,
    see(key: string, name: string, account: string, at: number): TrustEntry {
      const t = load()
      const e = t.peers[key] ?? { key, name, account, firstSeen: at }
      e.name = name || e.name
      e.account = account || e.account
      t.peers[key] = e
      save(t)
      return e
    },
    consent(rec: ConsentRecord): void {
      const t = load()
      t.consents.push(rec)
      save(t)
    },
    revoke(key: string, at: number): void {
      const t = load()
      const e = t.peers[key]
      if (e) e.revokedAt = at
      else t.peers[key] = { key, name: '', account: '', firstSeen: at, revokedAt: at }
      save(t)
    },
    // The group let them back in (a new code and its decision).
    unrevoke(key: string): void {
      const t = load()
      if (!t.peers[key]?.revokedAt) return
      delete t.peers[key].revokedAt
      save(t)
    },
    isRevoked: (key: string) => !!load().peers[key]?.revokedAt
  }
}
export type TrustStore = ReturnType<typeof createTrustStore>
