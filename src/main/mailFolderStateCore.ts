// A saved record of each mail folder, per account (no Electron; tests/mail-identity.test.mjs).
//
// What Evani.App last knew a folder to be, kept in the account's own data folder (mail-data/cache/<id>/,
// which agents can't reach) so it still holds after a restart:
//   edition  the folder's edition the numbers were handed out under (src/shared/mailIdentity.ts)
//   at       when the mailbox last answered a read of the folder's list (the Mail tab's "Updated …")
//   total    how many emails it held then
//   uids     its newest emails then (up to KEEP_UIDS), newest first: what a later read is compared with
// Only numbers and times: never an address, a subject or any text of an email.
//
// Written when a folder's content changed, and otherwise at most once a minute (a read that found
// nothing new only moves `at`, which this run always has in memory).
//
// fileMemory: the same kind of small saved file for the own-domain reader's own notes (the keys it
// took out of a folder a moment ago, mailCfInboxCore.ts), so they also survive a restart.

import fs from 'node:fs'
import { writeFileAtomicSync } from './atomicWriteCore'

export const KEEP_UIDS = 500
export const SAVE_TIME_EVERY_MS = 60_000

export interface FolderRecord {
  edition: number
  at: number
  total: number
  uids: number[]
}

interface AccountBook {
  folders: Map<string, FolderRecord>
  savedAt: number // when it was last written (or read from disk)
  dirty: boolean // something other than a time changed since
  stale: boolean // anything at all changed since (a time too)
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null // not there, or damaged: nothing saved
  }
}

const cleanRecord = (r: any): FolderRecord | null => {
  if (!r || typeof r !== 'object') return null
  const edition = Number(r.edition)
  const at = Number(r.at)
  const total = Number(r.total)
  if (!Number.isFinite(edition) || !Number.isFinite(at) || !Number.isFinite(total)) return null
  const uids = (Array.isArray(r.uids) ? r.uids : []).map(Number).filter((u: number) => Number.isFinite(u) && u > 0).slice(0, KEEP_UIDS)
  return { edition, at, total: Math.max(0, Math.floor(total)), uids }
}

export function createFolderStates(d: { file: (accountId: string) => string; now?: () => number; onSave?: (accountId: string) => void; log?: (line: string) => void }) {
  const now = d.now ?? Date.now
  const books = new Map<string, AccountBook>()

  const book = (accountId: string): AccountBook => {
    let b = books.get(accountId)
    if (b) return b
    const folders = new Map<string, FolderRecord>()
    const saved = readJson(d.file(accountId))
    if (saved?.folders && typeof saved.folders === 'object') {
      for (const [path, r] of Object.entries(saved.folders)) {
        const clean = cleanRecord(r)
        if (clean) folders.set(path, clean)
      }
    }
    b = { folders, savedAt: now(), dirty: false, stale: false }
    books.set(accountId, b)
    return b
  }

  const save = (accountId: string, b: AccountBook): void => {
    try {
      writeFileAtomicSync(d.file(accountId), JSON.stringify({ v: 1, folders: Object.fromEntries(b.folders) }))
      b.savedAt = now()
      b.dirty = false
      b.stale = false
      d.onSave?.(accountId)
    } catch (e) {
      // Only a record of what was last seen: the next change tries again.
      d.log?.(`[mail] couldn't save a folder's record: ${(e as Error).message}`)
    }
  }
  // content: something other than the time changed (always written). Otherwise at most once a minute.
  const changed = (accountId: string, b: AccountBook, content: boolean): void => {
    b.stale = true
    if (content) b.dirty = true
    if (b.dirty || now() - b.savedAt >= SAVE_TIME_EVERY_MS) save(accountId, b)
  }

  return {
    // A copy of the folder's record (nothing: never read, or forgotten).
    get(accountId: string, folder: string): FolderRecord | undefined {
      const r = book(accountId).folders.get(folder)
      return r ? { ...r, uids: [...r.uids] } : undefined
    },
    // The edition the folder's numbers were last handed out under.
    edition: (accountId: string, folder: string): number | undefined => book(accountId).folders.get(folder)?.edition,
    // The mailbox answered a read of the folder's list just now. total and uids: when the read saw the
    // whole folder's newest emails (not a search, not half of it); left out, they stay as they were.
    // A different edition starts the record again.
    read(accountId: string, folder: string, r: { edition: number; total?: number; uids?: number[] }): FolderRecord {
      const b = book(accountId)
      const was = b.folders.get(folder)
      const fresh = !was || was.edition !== r.edition
      const next: FolderRecord = {
        edition: r.edition,
        at: now(),
        total: r.total !== undefined ? Math.max(0, Math.floor(r.total)) : fresh ? 0 : was.total,
        uids: r.uids ? r.uids.slice(0, KEEP_UIDS) : fresh ? [] : was.uids
      }
      const content = fresh || next.total !== was.total || next.uids.length !== was.uids.length || next.uids.some((u, i) => u !== was.uids[i])
      b.folders.set(folder, next)
      changed(accountId, b, content)
      return { ...next, uids: [...next.uids] }
    },
    // This app took these emails out of the folder itself (moved, archived, deleted): no longer expected there.
    took(accountId: string, folder: string, uids: number[]): void {
      const b = book(accountId)
      const r = b.folders.get(folder)
      if (!r || !uids.length) return
      const gone = new Set(uids)
      b.folders.set(folder, { ...r, total: Math.max(0, r.total - uids.length), uids: r.uids.filter((u) => !gone.has(u)) })
      changed(accountId, b, true)
    },
    // This app emptied the folder itself.
    emptied(accountId: string, folder: string): void {
      const b = book(accountId)
      const r = b.folders.get(folder)
      if (!r) return
      b.folders.set(folder, { ...r, total: 0, uids: [] })
      changed(accountId, b, true)
    },
    // A folder (renamed, deleted) or a whole account (removed) is no longer kept.
    forget(accountId: string, folder?: string): void {
      if (folder !== undefined) {
        const b = book(accountId)
        if (b.folders.delete(folder)) changed(accountId, b, true)
        return
      }
      books.delete(accountId)
      try {
        fs.rmSync(d.file(accountId), { force: true })
      } catch {
        // the account's whole data folder goes with it anyway
      }
    },
    // Write what is only in memory (the latest times), e.g. before quitting.
    flush(): void {
      for (const [id, b] of books) if (b.stale) save(id, b)
    }
  }
}

export type FolderStates = ReturnType<typeof createFolderStates>

// A small saved note per account, for the own-domain reader (mailCfInboxCore.ts InboxMemory).
export function fileMemory<T extends object>(file: (accountId: string) => string, log?: (line: string) => void): { load: (accountId: string) => T | undefined; save: (accountId: string, value: T) => void } {
  return {
    load: (accountId) => {
      const v = readJson(file(accountId))
      return v && typeof v === 'object' ? (v as T) : undefined
    },
    save: (accountId, value) => {
      try {
        writeFileAtomicSync(file(accountId), JSON.stringify(value))
      } catch (e) {
        log?.(`[mail] couldn't save the inbox's notes: ${(e as Error).message}`)
      }
    }
  }
}
