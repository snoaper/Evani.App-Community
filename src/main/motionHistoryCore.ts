// The Motion tab's checkpoints: one per agent step (a Write or Edit by the tab's AI, a motion_write
// call, a settled outside change), so Undo goes back one step and Redo forward again, like
// Evani.dev's live history ({head, can_undo, can_redo, entries}). Stored in the motion folder's
// own .motion/history/: index.json plus content-addressed blobs (sha256), so an unchanged file is
// never stored twice.
//
//   - record() is a no-op when nothing changed since the head; a new step after an undo cuts off
//     the redo branch (the way an editor's undo works).
//   - The stage page reports ready or error for each version: markGood / markBad. Undo and Redo
//     skip broken steps, so they always land on a version that played.
//   - restore() writes the snapshot's files back and removes tracked files that weren't in it.
//     .motion/ (this store) and exports/ are never touched, nor hidden files or node_modules.
//   - The newest 200 steps are kept; blobs no step uses any more are removed.
//
// No Electron here: tests/motionHistory.test.mjs runs it on a temp folder.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MOTION_EXPORTS_DIR, MOTION_STATE_DIR, changeSummary, type MotionHistory, type MotionHistoryEntry, type MotionWhoKind } from '../shared/motion'

export const HISTORY_KEEP = 200
const RACY_MS = 2000 // file times can be this coarse (FAT, some network drives)
export const MAX_TRACKED_BYTES = 64 * 1024 * 1024 // one file; bigger ones aren't checkpointed
export const MAX_TRACKED_FILES = 2000
const SKIP_DIRS = new Set([MOTION_STATE_DIR, MOTION_EXPORTS_DIR, 'node_modules', '.git'])

type Tree = Record<string, string> // rel path -> sha256
interface Stored extends MotionHistoryEntry {
  tree: Tree
}
interface Index {
  v: 1
  head: number
  nextId: number
  entries: Stored[]
}

export interface StepInfo {
  who: string
  whoKind: MotionWhoKind
  why: string
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const one = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// The files a checkpoint covers: everything in the folder but Evani.App's own state, the exports,
// hidden names and dependencies. Sorted, forward slashes.
export function trackedFiles(dir: string): { rel: string; abs: string; size: number; mtimeMs: number }[] {
  const out: { rel: string; abs: string; size: number; mtimeMs: number }[] = []
  const walk = (abs: string, rel: string, depth: number) => {
    if (depth > 8 || out.length >= MAX_TRACKED_FILES) return
    let names: fs.Dirent[]
    try {
      names = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of names) {
      if (out.length >= MAX_TRACKED_FILES) return
      if (e.name.startsWith('.') || (depth === 0 && SKIP_DIRS.has(e.name)) || e.name === 'node_modules') continue
      const r = rel ? `${rel}/${e.name}` : e.name
      const a = path.join(abs, e.name)
      if (e.isDirectory()) walk(a, r, depth + 1)
      else if (e.isFile()) {
        try {
          const st = fs.statSync(a)
          if (st.size <= MAX_TRACKED_BYTES) out.push({ rel: r, abs: a, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          // Gone meanwhile.
        }
      }
    }
  }
  walk(dir, '', 0)
  return out
}

// trackedFiles without holding the process: the same files, the same order, read with async calls
// and a break every few hundred entries (a big motion has thousands of files).
export async function trackedFilesAsync(dir: string): Promise<{ rel: string; abs: string; size: number; mtimeMs: number }[]> {
  const out: { rel: string; abs: string; size: number; mtimeMs: number }[] = []
  let seen = 0
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (depth > 8 || out.length >= MAX_TRACKED_FILES) return
    let names: fs.Dirent[]
    try {
      names = await fs.promises.readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of names) {
      if (out.length >= MAX_TRACKED_FILES) return
      if (e.name.startsWith('.') || (depth === 0 && SKIP_DIRS.has(e.name)) || e.name === 'node_modules') continue
      const r = rel ? `${rel}/${e.name}` : e.name
      const a = path.join(abs, e.name)
      if (++seen % 200 === 0) await pause()
      if (e.isDirectory()) await walk(a, r, depth + 1)
      else if (e.isFile()) {
        try {
          const st = await fs.promises.stat(a)
          if (st.size <= MAX_TRACKED_BYTES) out.push({ rel: r, abs: a, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          // Gone meanwhile.
        }
      }
    }
  }
  await walk(dir, '', 0)
  return out
}

const pause = () => new Promise<void>((r) => setImmediate(r))
// Read in pieces of this size: hashing one takes a few milliseconds, then other work gets its turn.
const HASH_CHUNK = 1024 * 1024

// A file's sha256, read in pieces (each piece is its own turn of the event loop).
export function hashFileAsync(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const s = fs.createReadStream(abs, { highWaterMark: HASH_CHUNK })
    s.on('data', (b) => h.update(b))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

export interface PrimeProgress {
  done: number // bytes looked at so far
  total: number // bytes in all tracked files
  files: number
  filesDone: number
}

export function createMotionHistory(dir: string, o: { clock?: () => number; keep?: number } = {}) {
  const clock = o.clock ?? Date.now
  const keep = Math.max(2, o.keep ?? HISTORY_KEEP)
  const home = path.join(dir, MOTION_STATE_DIR, 'history')
  const blobs = path.join(home, 'blobs')
  const indexFile = path.join(home, 'index.json')
  // rel -> what it hashed to last time, so a big unchanged file isn't read again.
  // Trusted only when the file was last changed well before it was hashed: a same-size change in
  // the same clock tick (two quick saves) keeps the same size and time, so a recent one is read again.
  const hashed = new Map<string, { size: number; mtimeMs: number; sha: string; at: number }>()
  let index: Index = load()
  // The files the last look found (rel and size), so the tab's file list needn't walk the folder
  // on every refresh; null when unknown (after a restore wrote files back).
  let lastFiles: { rel: string; bytes: number }[] | null = null

  function load(): Index {
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
      if (raw?.v === 1 && Array.isArray(raw.entries)) {
        const entries: Stored[] = raw.entries.filter((e: any) => typeof e?.id === 'number' && e.tree && typeof e.tree === 'object')
        const head = entries.some((e) => e.id === raw.head) ? raw.head : entries.length ? entries[entries.length - 1].id : 0
        return { v: 1, head, nextId: Math.max(Number(raw.nextId) || 1, ...entries.map((e) => e.id + 1)), entries }
      }
    } catch {
      // None yet (or unreadable): start afresh; the files themselves are untouched.
    }
    return { v: 1, head: 0, nextId: 1, entries: [] }
  }

  function save(): void {
    fs.mkdirSync(home, { recursive: true })
    const tmp = `${indexFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(index))
    fs.renameSync(tmp, indexFile)
  }

  function scan(): Tree {
    const tree: Tree = {}
    const files = trackedFiles(dir)
    lastFiles = files.map((f) => ({ rel: f.rel, bytes: f.size }))
    for (const f of files) {
      const seen = hashed.get(f.rel)
      if (seen && seen.size === f.size && seen.mtimeMs === f.mtimeMs && f.mtimeMs < seen.at - RACY_MS) {
        tree[f.rel] = seen.sha
        continue
      }
      try {
        const at = Date.now()
        const h = sha(fs.readFileSync(f.abs))
        hashed.set(f.rel, { size: f.size, mtimeMs: f.mtimeMs, sha: h, at })
        tree[f.rel] = h
      } catch {
        // Gone meanwhile: not part of this step.
      }
    }
    return tree
  }

  const blobPath = (h: string) => path.join(blobs, h.slice(0, 2), h)

  // Stores the file as it is now and returns the hash it's stored under (it may have changed since
  // the scan hashed it), or null when it's gone.
  function storeBlob(h: string, abs: string): string | null {
    if (fs.existsSync(blobPath(h))) return h
    let data: Buffer
    try {
      data = fs.readFileSync(abs)
    } catch {
      return null
    }
    const real = sha(data)
    const target = blobPath(real)
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.${process.pid}.tmp`
      fs.writeFileSync(tmp, data)
      fs.renameSync(tmp, target)
    }
    return real
  }

  // storeBlob for prime(): the copy is made by the file system off this thread, then checked
  // against the hash (a file that changed meanwhile is left for record() to store as it is then).
  async function storeBlobAsync(h: string, abs: string): Promise<void> {
    const target = blobPath(h)
    if (fs.existsSync(target)) return
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    try {
      await fs.promises.copyFile(abs, tmp)
      if ((await hashFileAsync(tmp)) === h && !fs.existsSync(target)) await fs.promises.rename(tmp, target)
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
    }
  }

  // The first look at a folder, in the background: every tracked file hashed in pieces, and content
  // no checkpoint has yet copied into the store, so the dirty() and record() that follow find it all
  // known and never read a big unchanged file again. Opening a large motion this way never holds
  // the process for long (the owner, 2026-11-01: opening one "freezes it up for a bit").
  async function prime(opts: { onProgress?: (p: PrimeProgress) => void; stopped?: () => boolean } = {}): Promise<void> {
    const files = await trackedFilesAsync(dir)
    lastFiles = files.map((f) => ({ rel: f.rel, bytes: f.size }))
    const total = files.reduce((n, f) => n + f.size, 0)
    let done = 0
    let filesDone = 0
    const tell = () => opts.onProgress?.({ done, total, files: files.length, filesDone })
    tell()
    for (const f of files) {
      if (opts.stopped?.()) return
      const seen = hashed.get(f.rel)
      if (!(seen && seen.size === f.size && seen.mtimeMs === f.mtimeMs && f.mtimeMs < seen.at - RACY_MS)) {
        try {
          const at = Date.now()
          const h = await hashFileAsync(f.abs)
          const st = await fs.promises.stat(f.abs)
          if (st.size === f.size && st.mtimeMs === f.mtimeMs) {
            hashed.set(f.rel, { size: f.size, mtimeMs: f.mtimeMs, sha: h, at })
            await storeBlobAsync(h, f.abs)
          }
        } catch {
          // Gone or locked meanwhile: record() looks at it as it is then.
        }
      }
      done += f.size
      filesDone++
      tell()
      await pause()
    }
  }

  const headEntry = (): Stored | null => index.entries.find((e) => e.id === index.head) ?? null
  const position = (id: number) => index.entries.findIndex((e) => e.id === id)

  function diff(from: Tree, to: Tree): { added: string[]; changed: string[]; removed: string[] } {
    const added: string[] = []
    const changed: string[] = []
    const removed: string[] = []
    for (const [rel, h] of Object.entries(to)) {
      if (!(rel in from)) added.push(rel)
      else if (from[rel] !== h) changed.push(rel)
    }
    for (const rel of Object.keys(from)) if (!(rel in to)) removed.push(rel)
    return { added, changed, removed }
  }

  function prune(): void {
    if (index.entries.length <= keep) return
    index.entries = index.entries.slice(index.entries.length - keep)
    const used = new Set(index.entries.flatMap((e) => Object.values(e.tree)))
    try {
      for (const sub of fs.readdirSync(blobs)) {
        for (const name of fs.readdirSync(path.join(blobs, sub))) if (!used.has(name)) fs.rmSync(path.join(blobs, sub, name), { force: true })
      }
    } catch {
      // Tidying only.
    }
  }

  // A checkpoint of the folder as it is now, or null when nothing changed since the head.
  function record(step: StepInfo): MotionHistoryEntry | null {
    const tree = scan()
    const head = headEntry()
    const d = diff(head?.tree ?? {}, tree)
    if (head && !d.added.length && !d.changed.length && !d.removed.length) return null
    for (const rel of [...d.added, ...d.changed]) {
      const stored = storeBlob(tree[rel], path.join(dir, ...rel.split('/')))
      if (stored) tree[rel] = stored
      else delete tree[rel]
    }
    // A new step after an undo: the steps that were undone can't be redone any more.
    const at = head ? position(head.id) : -1
    if (at >= 0) index.entries = index.entries.slice(0, at + 1)
    else if (index.entries.length) index.entries = []
    const entry: Stored = {
      id: index.nextId++,
      at: clock(),
      who: one(step.who, 80) || 'Unknown',
      whoKind: step.whoKind,
      why: one(step.why, 300),
      summary: head ? changeSummary(d.added, d.changed, d.removed) : 'First version',
      files: [...d.changed, ...d.added, ...d.removed].slice(0, 50),
      state: 'pending',
      tree
    }
    index.entries.push(entry)
    index.head = entry.id
    prune()
    save()
    return strip(entry)
  }

  function mark(id: number, state: 'good' | 'broken', error?: string): boolean {
    const e = index.entries.find((x) => x.id === id)
    if (!e) return false
    if (e.state === state && (state === 'good' || e.error === error)) return false
    e.state = state
    if (state === 'broken') e.error = one(error, 400) || 'The page didn’t load.'
    else delete e.error
    save()
    return true
  }

  // Writes the snapshot back: changed files rewritten, missing ones made, tracked extras removed.
  function restore(id: number): { ok: true; entry: MotionHistoryEntry; written: string[]; removed: string[] } | { ok: false; reason: string } {
    const target = index.entries.find((e) => e.id === id)
    if (!target) return { ok: false, reason: 'That step isn’t in the history any more.' }
    const now = scan()
    const d = diff(now, target.tree)
    for (const rel of [...d.added, ...d.changed]) {
      const src = blobPath(target.tree[rel])
      if (!fs.existsSync(src)) return { ok: false, reason: `The saved copy of ${rel} is missing, so that step can’t be brought back.` }
    }
    const written: string[] = []
    for (const rel of [...d.added, ...d.changed]) {
      const abs = path.join(dir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      const tmp = `${abs}.${process.pid}.motion-tmp`
      fs.copyFileSync(blobPath(target.tree[rel]), tmp)
      fs.renameSync(tmp, abs)
      hashed.delete(rel)
      written.push(rel)
    }
    for (const rel of d.removed) {
      fs.rmSync(path.join(dir, ...rel.split('/')), { force: true })
      hashed.delete(rel)
      // Folders it leaves empty go too (never the motion folder itself).
      let parent = path.dirname(path.join(dir, ...rel.split('/')))
      while (parent.length > dir.length && path.relative(dir, parent) && !path.relative(dir, parent).startsWith('..')) {
        try {
          if (fs.readdirSync(parent).length) break
          fs.rmdirSync(parent)
        } catch {
          break
        }
        parent = path.dirname(parent)
      }
    }
    index.head = target.id
    lastFiles = null
    save()
    return { ok: true, entry: strip(target), written, removed: d.removed }
  }

  const usable = (e: Stored) => e.state !== 'broken'

  function undoTarget(): Stored | null {
    const at = position(index.head)
    for (let i = at - 1; i >= 0; i--) if (usable(index.entries[i])) return index.entries[i]
    return null
  }
  function redoTarget(): Stored | null {
    const at = position(index.head)
    if (at < 0) return null
    for (let i = at + 1; i < index.entries.length; i++) if (usable(index.entries[i])) return index.entries[i]
    return null
  }

  function undo() {
    const t = undoTarget()
    return t ? restore(t.id) : ({ ok: false, reason: 'There’s nothing to undo.' } as const)
  }
  function redo() {
    const t = redoTarget()
    return t ? restore(t.id) : ({ ok: false, reason: 'There’s nothing to redo.' } as const)
  }

  function view(max = 60): MotionHistory {
    return { head: index.head, canUndo: !!undoTarget(), canRedo: !!redoTarget(), entries: index.entries.slice(-max).map(strip) }
  }

  // The files of a step, for the read-only code view of an older version.
  function fileAt(id: number, rel: string): Buffer | null {
    const e = index.entries.find((x) => x.id === id)
    const h = e?.tree[rel]
    if (!h) return null
    try {
      return fs.readFileSync(blobPath(h))
    } catch {
      return null
    }
  }

  return {
    record,
    prime,
    markGood: (id: number) => mark(id, 'good'),
    markBad: (id: number, error: string) => mark(id, 'broken', error),
    restore,
    undo,
    redo,
    view,
    fileAt,
    files: (): { rel: string; bytes: number }[] | null => lastFiles,
    get head(): number {
      return index.head
    },
    entry: (id: number): MotionHistoryEntry | null => {
      const e = index.entries.find((x) => x.id === id)
      return e ? strip(e) : null
    },
    // Has the folder changed since the head (without recording)?
    dirty: (): boolean => {
      const head = headEntry()
      if (!head) return true
      const d = diff(head.tree, scan())
      return !!(d.added.length || d.changed.length || d.removed.length)
    }
  }
}

function strip(e: Stored): MotionHistoryEntry {
  const { tree: _tree, ...rest } = e
  return { ...rest, files: [...rest.files] }
}

export type MotionHistoryStore = ReturnType<typeof createMotionHistory>
