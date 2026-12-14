// App Studio's history: a snapshot of the design before and after every edit,
// so Undo and Redo (and "EVANI AI, undo that") put the files back exactly.
//
// Kept in the design folder under .studio/history (the design's .gitignore
// leaves it out of git), as a tiny content-addressed store:
//   blobs/<sha1>          each file version, once
//   states/<sha1>.json    one snapshot: { rel path: blob sha1 } for every file
//                         the studio looks after (appStudioGuard.ts: not
//                         node_modules, android, build output, secrets...)
//   thumbs/<entry>.png    a small picture of the preview after an edit
//   history.json          the edits (oldest first), each with the snapshot
//                         before and after it, and how many are applied
// Undo restores the "before" of the latest applied edit; Redo the "after" of
// the next one. A new edit after an undo drops the edits that were undone.
// No Electron here, so the tests run it in plain Node.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EditSource, HistoryEntry, StudioHistory } from '../shared/appStudio'
import { isManagedRel, listManagedFiles } from './appStudioGuard'

export const MAX_ENTRIES = 200

interface StoredEntry {
  id: string
  label: string
  at: number
  source?: EditSource | 'restore'
  before: string // state id
  after: string // state id
  changed: string[]
  costUsd?: number
  ms?: number
}

interface StoredHistory {
  version: 1
  entries: StoredEntry[]
  position: number
}

type State = Record<string, string> // rel -> blob sha1

const dirOf = (root: string, ...parts: string[]) => path.join(root, '.studio', 'history', ...parts)
const sha1 = (data: Buffer | string) => crypto.createHash('sha1').update(data).digest('hex')

function writeAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, data)
  fs.renameSync(temp, file)
}

function load(root: string): StoredHistory {
  try {
    const saved = JSON.parse(fs.readFileSync(dirOf(root, 'history.json'), 'utf8'))
    if (saved?.version === 1 && Array.isArray(saved.entries)) {
      const position = Math.max(0, Math.min(saved.entries.length, Number(saved.position) || 0))
      return { version: 1, entries: saved.entries, position }
    }
  } catch {
    // none yet
  }
  return { version: 1, entries: [], position: 0 }
}

function save(root: string, h: StoredHistory): void {
  writeAtomic(dirOf(root, 'history.json'), JSON.stringify(h, null, 1))
}

// ---- Snapshots ----

// The design's files as they are now, stored; returns the snapshot id.
export function snapshot(root: string): string {
  const state: State = {}
  for (const f of listManagedFiles(root)) {
    let data: Buffer
    try {
      data = fs.readFileSync(path.join(root, ...f.rel.split('/')))
    } catch {
      continue
    }
    const hash = sha1(data)
    const blob = dirOf(root, 'blobs', hash)
    if (!fs.existsSync(blob)) writeAtomic(blob, data)
    state[f.rel] = hash
  }
  const json = JSON.stringify(state)
  const id = sha1(json)
  const file = dirOf(root, 'states', `${id}.json`)
  if (!fs.existsSync(file)) writeAtomic(file, json)
  return id
}

function readState(root: string, id: string): State {
  if (!/^[0-9a-f]{40}$/.test(id)) throw new Error('Not a snapshot.')
  return JSON.parse(fs.readFileSync(dirOf(root, 'states', `${id}.json`), 'utf8'))
}

// Files that differ between two snapshots.
export function diffStates(root: string, a: string, b: string): string[] {
  if (a === b) return []
  const x = readState(root, a)
  const y = readState(root, b)
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((rel) => x[rel] !== y[rel]).sort()
}

// Put the design's files back as they were in a snapshot: changed files are
// rewritten, files that didn't exist then are removed (only files the studio
// looks after; never node_modules, android, secrets...). Returns what changed.
export function restore(root: string, id: string): string[] {
  const state = readState(root, id)
  const changed: string[] = []
  // The same files a snapshot takes (so nothing it leaves out, e.g. a very large file, is ever removed).
  const current = new Map(listManagedFiles(root).map((f) => [f.rel, f]))
  for (const rel of current.keys()) {
    if (rel in state || !isManagedRel(rel)) continue
    try {
      fs.rmSync(path.join(root, ...rel.split('/')))
      changed.push(rel)
    } catch {
      // locked; left as it is
    }
  }
  for (const [rel, hash] of Object.entries(state)) {
    if (!isManagedRel(rel) || !/^[0-9a-f]{40}$/.test(hash)) continue
    const full = path.join(root, ...rel.split('/'))
    try {
      if (current.has(rel) && sha1(fs.readFileSync(full)) === hash) continue
    } catch {
      // unreadable: write it
    }
    const data = fs.readFileSync(dirOf(root, 'blobs', hash))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, data)
    changed.push(rel)
  }
  // Folders left empty by removed files.
  for (const rel of changed) {
    let dir = path.dirname(path.join(root, ...rel.split('/')))
    while (path.resolve(dir) !== path.resolve(root)) {
      try {
        if (fs.readdirSync(dir).length) break
        fs.rmdirSync(dir)
      } catch {
        break
      }
      dir = path.dirname(dir)
    }
  }
  return changed.sort()
}

// ---- Edits ----

// Record an edit: the snapshot from before it and one taken now. Edits that
// were undone are dropped. Nothing is recorded if the files didn't change.
export function recordEdit(
  root: string,
  before: string,
  info: { label: string; source?: EditSource | 'restore'; costUsd?: number; ms?: number; id?: string }
): { entry: HistoryEntry | null; after: string; changed: string[] } {
  const after = snapshot(root)
  const changed = diffStates(root, before, after)
  if (!changed.length) return { entry: null, after, changed }
  const h = load(root)
  h.entries = h.entries.slice(0, h.position)
  const entry: StoredEntry = {
    id: info.id ?? crypto.randomUUID(),
    label: String(info.label).replace(/\s+/g, ' ').trim().slice(0, 300),
    at: Date.now(),
    ...(info.source ? { source: info.source } : {}),
    before,
    after,
    changed,
    ...(info.costUsd !== undefined ? { costUsd: info.costUsd } : {}),
    ...(info.ms !== undefined ? { ms: info.ms } : {})
  }
  h.entries.push(entry)
  if (h.entries.length > MAX_ENTRIES) h.entries = h.entries.slice(-MAX_ENTRIES)
  h.position = h.entries.length
  save(root, h)
  return { entry: toPublic(root, entry), after, changed }
}

function toPublic(root: string, e: StoredEntry): HistoryEntry {
  const thumb = thumbData(root, e.id)
  return {
    id: e.id,
    label: e.label,
    at: e.at,
    ...(e.source ? { source: e.source } : {}),
    changed: e.changed,
    ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
    ...(e.ms !== undefined ? { ms: e.ms } : {}),
    ...(thumb ? { thumb } : {})
  }
}

export function getHistory(root: string): StudioHistory {
  const h = load(root)
  return {
    entries: h.entries.map((e) => toPublic(root, e)),
    position: h.position,
    canUndo: h.position > 0,
    canRedo: h.position < h.entries.length
  }
}

// Undo the latest applied edit: its files go back to how they were before it.
export function undo(root: string): { label: string; changed: string[] } | null {
  const h = load(root)
  if (h.position <= 0) return null
  const entry = h.entries[h.position - 1]
  const changed = restore(root, entry.before)
  h.position--
  save(root, h)
  return { label: entry.label, changed }
}

export function redo(root: string): { label: string; changed: string[] } | null {
  const h = load(root)
  if (h.position >= h.entries.length) return null
  const entry = h.entries[h.position]
  const changed = restore(root, entry.after)
  h.position++
  save(root, h)
  return { label: entry.label, changed }
}

// Go straight to how the design was right after one entry (or before the first: null).
export function goTo(root: string, entryId: string | null): { changed: string[] } {
  const h = load(root)
  const index = entryId === null ? 0 : h.entries.findIndex((e) => e.id === entryId) + 1
  if (index < 0 || (entryId !== null && index === 0)) throw new Error('That change is no longer in the history.')
  const target = index === 0 ? h.entries[0]?.before : h.entries[index - 1].after
  if (!target) return { changed: [] }
  const changed = restore(root, target)
  h.position = index
  save(root, h)
  return { changed }
}

// ---- Thumbnails ----

const thumbFile = (root: string, id: string) => dirOf(root, 'thumbs', `${id}.png`)

export function saveThumb(root: string, entryId: string, png: Buffer): void {
  if (!/^[0-9a-f-]{36}$/i.test(entryId) || png.length > 512 * 1024) return
  if (!load(root).entries.some((e) => e.id === entryId)) return
  writeAtomic(thumbFile(root, entryId), png)
}

function thumbData(root: string, id: string): string | null {
  try {
    return `data:image/png;base64,${fs.readFileSync(thumbFile(root, id)).toString('base64')}`
  } catch {
    return null
  }
}
