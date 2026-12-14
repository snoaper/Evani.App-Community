// The keys-folder grants' own record (key approvals remembered per project, 18 Nov 2026). The owner, shown a key card
// again for a key he had allowed: "I have approved this before. This project has approval. So, we need to make sure
// the registry that's keeping this is very robust. I don't want to be having to re-approve these every time."
//
// A keys-folder grant ("Use it freely in this project", "Allow for this project" on the whole folder) is saved on its
// project in settings.json (Project.keyUseGrants / keysFolderGrant), flushed to the disk at once (atomicWriteCore.ts).
// But a settings.json that can't be read at start-up is replaced by its last-known-good copy (stateFileCore.ts), and
// that copy is from the start before: every grant made, and every grant taken back, since then would be lost with it
// (the "lost two hours" kind of rollback, 16 Nov 2026). So every change to them is also written here, in a small file
// of its own (key-grants/folder-grants.json): whole, flushed, twice (its copy first, then the file; the newest whole
// one is read), with the time it was written.
//
// At start-up (planFolderGrantSync): settings.json read as it was saved: it is the truth, and this record is written
// from it. settings.json rolled back to an older copy, and this record is newer than that copy: the projects' grants
// are put back as this record has them, the ones taken back since included. Nothing else is ever taken from here: it
// never adds a project, never reaches another project's grants, and never adds a key a project didn't have in it.
//
// Vault keys (Settings › Keys) are kept in the key vault itself, which is written the same way (keyVaultCore.ts).
// No Electron here: tests/keyGrantsRemembered.test.mjs.

import fs from 'node:fs'
import { writeFileAtomicSync } from './atomicWriteCore'
import type { KeyRef } from '../shared/keyFolderKeys'

export interface FolderGrantsOf {
  keys?: KeyRef[]
  folder?: string // the whole keys folder (Project.keysFolderGrant)
}

export interface FolderGrantRecord {
  v: 1
  rev: number
  savedAt: number
  projects: Record<string, FolderGrantsOf>
}

export const RECORD_COPY_SUFFIX = '.bak'

// What a project's grants look like in settings.json (only these fields are read or written).
export interface ProjectGrantFields {
  id: string
  keyUseGrants?: KeyRef[]
  keysFolderGrant?: string
}

const cleanRef = (k: unknown): KeyRef | null => {
  const r = k as { file?: unknown; field?: unknown } | null
  return r && typeof r.file === 'string' && r.file && typeof r.field === 'string' ? { file: r.file, field: r.field } : null
}

function parseRecord(text: string): FolderGrantRecord | null {
  try {
    const raw = JSON.parse(text)
    if (!raw || raw.v !== 1 || !Number.isSafeInteger(raw.rev) || raw.rev < 1 || typeof raw.savedAt !== 'number' || !raw.projects || typeof raw.projects !== 'object') return null
    const projects: Record<string, FolderGrantsOf> = {}
    for (const [id, g] of Object.entries<any>(raw.projects)) {
      if (!id || !g || typeof g !== 'object') continue
      const keys = Array.isArray(g.keys) ? g.keys.map(cleanRef).filter((x: KeyRef | null): x is KeyRef => !!x) : []
      const folder = typeof g.folder === 'string' && g.folder ? g.folder : undefined
      if (keys.length || folder) projects[id] = { ...(keys.length ? { keys } : {}), ...(folder ? { folder } : {}) }
    }
    return { v: 1, rev: raw.rev, savedAt: raw.savedAt, projects }
  } catch {
    return null
  }
}

function readOne(file: string): FolderGrantRecord | null {
  try {
    return parseRecord(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Every project's keys-folder grants as settings.json has them now (projects with none left out). */
export function snapshotOf(projects: readonly ProjectGrantFields[]): Record<string, FolderGrantsOf> {
  const out: Record<string, FolderGrantsOf> = {}
  for (const p of projects) {
    const keys = (p.keyUseGrants ?? []).map(cleanRef).filter((x): x is KeyRef => !!x)
    const folder = typeof p.keysFolderGrant === 'string' && p.keysFolderGrant ? p.keysFolderGrant : undefined
    if (keys.length || folder) out[p.id] = { ...(keys.length ? { keys } : {}), ...(folder ? { folder } : {}) }
  }
  return out
}

export function createFolderGrantRecord(o: { file: string; now?: () => number }) {
  const now = o.now ?? Date.now
  const copyFile = `${o.file}${RECORD_COPY_SUFFIX}`
  return {
    /** The newest whole record of the two copies, or null (none, or neither can be read). */
    read(): FolderGrantRecord | null {
      const a = readOne(o.file)
      const b = readOne(copyFile)
      if (a && b) return b.rev > a.rev ? b : a
      return a ?? b
    },
    /** Written whole and flushed, its copy first: a crash at any moment leaves one whole record. Throws on failure. */
    write(projects: Record<string, FolderGrantsOf>): FolderGrantRecord {
      const prev = this.read()
      const next: FolderGrantRecord = { v: 1, rev: (prev?.rev ?? 0) + 1, savedAt: now(), projects }
      const text = JSON.stringify(next)
      writeFileAtomicSync(copyFile, text)
      writeFileAtomicSync(o.file, text)
      return next
    },
    /** Both copies gone (a record that couldn't be kept up to date must never be read later). */
    remove(): void {
      fs.rmSync(copyFile, { force: true })
      fs.rmSync(o.file, { force: true })
    }
  }
}
export type FolderGrantRecordStore = ReturnType<typeof createFolderGrantRecord>

/** How settings.json was read at start-up (store.ts stateLoadInfo; stateFileCore.ts). */
export interface StateLoadInfo {
  from: 'file' | 'last-good' | 'temp' | 'none'
  copySavedAt?: number
}

/**
 * At start-up: 'restore' when settings.json was rolled back to a copy older than this record (put the projects' grants
 * back as the record has them), else 'record' (settings.json is the truth; write the record from it).
 */
export function planFolderGrantSync(load: StateLoadInfo | null, record: FolderGrantRecord | null): 'restore' | 'record' {
  // Only a fallback to an older copy of the projects is a rollback; no settings at all ('none') has no projects to
  // put grants back on.
  if (!load || (load.from !== 'last-good' && load.from !== 'temp') || !record) return 'record'
  return record.savedAt > (load.copySavedAt ?? 0) ? 'restore' : 'record'
}

/**
 * The projects' grants put back as the record has them (taken-back ones taken back again), for projects that are in
 * settings.json now. Returns the ids of the projects whose grants changed. Never adds a project.
 */
export function restoreFolderGrants(projects: ProjectGrantFields[], record: FolderGrantRecord): string[] {
  const changed: string[] = []
  const same = (a: readonly KeyRef[] | undefined, b: readonly KeyRef[] | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
  for (const p of projects) {
    const want = record.projects[p.id] ?? {}
    const keys = want.keys ?? []
    if (same(p.keyUseGrants, keys) && (p.keysFolderGrant || undefined) === want.folder) continue
    if (keys.length) p.keyUseGrants = keys.map((k) => ({ ...k }))
    else delete p.keyUseGrants
    if (want.folder) p.keysFolderGrant = want.folder
    else delete p.keysFolderGrant
    changed.push(p.id)
  }
  return changed
}
