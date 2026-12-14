// The edit journal: what each file looked like just before an orchestrator or
// one of its threads first wrote it (Write, Edit, MultiEdit, NotebookEdit), and
// what it looked like right after each write. "Stop, then Remove"
// (stopWork.ts) uses it to put back only the stopped work's own changes:
//
//   before   PreToolUse of a write: the file's content now (or "it didn't
//            exist"), kept once per content (blobs by hash) in Evani.App's data
//            folder, never in the project.
//   after    PostToolUse: the file's content hash after the write.
//
//   the plan   per file the stopped work wrote, put it back to how it was just
//              before its first write, but only when that's safe:
//                - nothing else wrote it after the stopped work started on it
//                  (another thread, an earlier turn): "changed by other work too"
//                - it's still exactly as the stopped work left it (not edited by
//                  you or a command since): "changed since"
//                - its change isn't committed: "already saved in a commit"
//                - it's inside the project folder
//              Anything else is listed as kept, and left alone.
//   applying   each file's current content goes into the recovery folder first;
//              then it's written back (or removed, if the work created it).
//   undo       puts each file back as the stopped work left it, if it's still
//              as the removal left it.
//
// Changes made by shell commands (npm, git, scripts) aren't edits Evani.App can
// see, so they're never touched. Plain node:fs logic; tests/stopWork.test.mjs runs it.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
export const MAX_BACKUP_BYTES = 20 * 1024 * 1024 // bigger files aren't backed up (so never put back)
export const KEEP_MS = 8 * 24 * 3600_000 // entries (and their backups) kept this long
const MAX_ENTRIES = 3000 // per project
const SAVE_MS = 1000 // the journal file is written at most this often per project

export interface JournalEntry {
  id: string // the tool_use id
  agentId: string // 'orchestrator' or a thread's agent id
  file: string // full path
  time: number
  pre: string | null // hash of the content before (null: the file didn't exist)
  noBackup?: boolean // too big or unreadable: no copy of how it was before
  post?: string | null // hash after the write (unset: not known)
}

export const hashOf = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex')

// The hash of a file's content now (null: there's no such file).
export function fileHash(file: string): string | null {
  try {
    return hashOf(fs.readFileSync(file))
  } catch {
    return null
  }
}

export function inside(folder: string, file: string): boolean {
  const rel = path.relative(path.resolve(folder), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const key = (file: string) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file))

export function createJournal(o: { dir: string; now?: () => number; keepMs?: number }) {
  const now = o.now ?? Date.now
  const keepMs = o.keepMs ?? KEEP_MS
  const blobDir = path.join(o.dir, 'blobs')
  const cache = new Map<string, JournalEntry[]>()
  const pending = new Map<string, string>() // tool_use id -> project id
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  // Soon, not on every write (a busy thread edits often).
  function saveSoon(projectId: string): void {
    if (timers.has(projectId)) return
    const timer = setTimeout(() => {
      timers.delete(projectId)
      save(projectId)
    }, SAVE_MS)
    ;(timer as { unref?: () => void }).unref?.()
    timers.set(projectId, timer)
  }

  // Everything not yet written (before quitting, and before a removal reads it).
  function flush(): void {
    for (const [projectId, timer] of timers) {
      clearTimeout(timer)
      timers.delete(projectId)
      save(projectId)
    }
  }

  const fileOf = (projectId: string) => path.join(o.dir, `${projectId.replace(/[^\w-]/g, '_')}.json`)

  function entries(projectId: string): JournalEntry[] {
    let list = cache.get(projectId)
    if (!list) {
      try {
        const saved = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
        list = Array.isArray(saved?.entries) ? saved.entries : []
      } catch {
        list = []
      }
      cache.set(projectId, list!)
    }
    return list!
  }

  function save(projectId: string): void {
    const cutoff = now() - keepMs
    const list = entries(projectId).filter((e) => e.time >= cutoff).slice(-MAX_ENTRIES)
    cache.set(projectId, list)
    try {
      fs.mkdirSync(o.dir, { recursive: true })
      const target = fileOf(projectId)
      fs.writeFileSync(`${target}.tmp`, JSON.stringify({ version: 1, entries: list }))
      fs.renameSync(`${target}.tmp`, target)
    } catch {
      // The journal is best effort: a write that isn't journaled is just never put back.
    }
  }

  function keepBlob(data: Buffer): string {
    const hash = hashOf(data)
    const target = path.join(blobDir, hash)
    if (!fs.existsSync(target)) {
      fs.mkdirSync(blobDir, { recursive: true })
      fs.writeFileSync(`${target}.tmp`, data)
      fs.renameSync(`${target}.tmp`, target)
    }
    return hash
  }

  // PreToolUse of a write: remember how the file is now.
  function before(e: { projectId: string; agentId: string; toolUseId: string; file: string }): void {
    if (!e.toolUseId || !e.file) return
    const file = path.resolve(e.file)
    let pre: string | null = null
    let noBackup = false
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile() || stat.size > MAX_BACKUP_BYTES) noBackup = true
      else pre = keepBlob(fs.readFileSync(file))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') noBackup = true
    }
    const list = entries(e.projectId)
    if (list.some((x) => x.id === e.toolUseId)) return
    list.push({ id: e.toolUseId, agentId: e.agentId || 'orchestrator', file, time: now(), pre, ...(noBackup ? { noBackup: true } : {}) })
    pending.set(e.toolUseId, e.projectId)
    saveSoon(e.projectId)
  }

  // PostToolUse (or its failure): how the file is after the write.
  function after(toolUseId: string): void {
    const projectId = pending.get(toolUseId)
    if (!projectId) return
    pending.delete(toolUseId)
    const entry = entries(projectId).find((x) => x.id === toolUseId)
    if (!entry) return
    entry.post = fileHash(entry.file)
    saveSoon(projectId)
  }

  function blob(hash: string): Buffer | null {
    try {
      return fs.readFileSync(path.join(blobDir, hash))
    } catch {
      return null
    }
  }

  // Backups no entry needs any more (run now and then).
  function prune(): void {
    flush()
    const used = new Set<string>()
    let names: string[] = []
    try {
      names = fs.readdirSync(o.dir).filter((n) => n.endsWith('.json'))
    } catch {
      return
    }
    for (const name of names) {
      const projectId = name.slice(0, -5)
      cache.delete(projectId)
      save(projectId)
      for (const e of entries(projectId)) if (e.pre) used.add(e.pre)
    }
    try {
      for (const name of fs.readdirSync(blobDir)) {
        if (used.has(name)) continue
        const full = path.join(blobDir, name)
        if (now() - fs.statSync(full).mtimeMs > 3600_000) fs.rmSync(full, { force: true })
      }
    } catch {
      // No backups yet.
    }
  }

  return { before, after, entries, blob, keepBlob, prune, flush }
}

export type Journal = ReturnType<typeof createJournal>

// ---- What removing the stopped work would do to its files ----

export interface FilePlan {
  file: string // full path
  rel: string // shown: relative to the project
  change: 'added' | 'changed' | 'deleted' // what the stopped work did to it
  action: 'revert' | 'keep'
  why?: string // keep: in plain words
  pre: string | null // revert: the content to put back (null: remove the file)
  expect: string | null // revert: the file must still be exactly this
}

export function planFiles(o: {
  entries: readonly JournalEntry[]
  inScope: (e: JournalEntry) => boolean
  projectPath: string
  current?: (file: string) => string | null // the file's hash now
  // The file's content now is what's in the last commit (no uncommitted change).
  committed?: (file: string) => boolean
}): FilePlan[] {
  const current = o.current ?? fileHash
  const byFile = new Map<string, JournalEntry[]>()
  for (const e of [...o.entries].sort((a, b) => a.time - b.time)) {
    const k = key(e.file)
    byFile.set(k, [...(byFile.get(k) ?? []), e])
  }
  const plans: FilePlan[] = []
  for (const list of byFile.values()) {
    const own = list.filter(o.inScope)
    if (!own.length) continue
    const first = own[0]
    const file = first.file
    const rel = inside(o.projectPath, file) ? path.relative(o.projectPath, file).split(path.sep).join('/') : file
    const now = current(file)
    const change: FilePlan['change'] = first.pre === null && !first.noBackup ? 'added' : now === null ? 'deleted' : 'changed'
    const keep = (why: string): FilePlan => ({ file, rel, change, action: 'keep', why, pre: first.pre, expect: now })
    // No net change: nothing to put back, nothing to list.
    if (!first.noBackup && now === first.pre) continue
    if (!inside(o.projectPath, file)) {
      plans.push(keep('It’s outside the project folder, so it’s kept.'))
      continue
    }
    if (first.noBackup) {
      plans.push(keep('It’s too large to have a copy of how it was before, so it’s kept.'))
      continue
    }
    const index = list.indexOf(first)
    const others = list.slice(index).filter((e) => !o.inScope(e))
    if (others.length) {
      plans.push(keep('Other work changed it too, so it’s kept.'))
      continue
    }
    const last = list[list.length - 1]
    const left = last.post === undefined ? now : last.post
    if (now !== left) {
      plans.push(keep('It has changed since (by you or something else), so it’s kept.'))
      continue
    }
    if (o.committed?.(file)) {
      plans.push(keep('This change is already saved in a commit, so it’s kept.'))
      continue
    }
    plans.push({ file, rel, change, action: 'revert', pre: first.pre, expect: now })
  }
  return plans.sort((a, b) => a.rel.localeCompare(b.rel))
}

export const fileChangeLabel = (p: Pick<FilePlan, 'rel' | 'change'>) =>
  `${p.rel}: ${p.change === 'added' ? 'new file (it would be deleted)' : p.change === 'deleted' ? 'deleted (it would come back)' : 'changed (it would go back to how it was)'}`

// ---- Putting files back, and Undo ----

export interface FileRecord {
  file: string
  rel: string
  restoredTo: string | null // the content put back (null: the file was removed)
  left: string | null // how the stopped work had left it (hash)
  backup: string | null // its copy in the recovery folder (null: there was no file)
}

// Revert the plans (only those ticked), each one's current content saved in
// `recoveryDir` first. Returns what was done and what was kept.
export function applyFiles(
  plans: readonly FilePlan[],
  recoveryDir: string,
  blob: (hash: string) => Buffer | null
): { done: FileRecord[]; kept: { rel: string; why: string }[] } {
  const done: FileRecord[] = []
  const kept: { rel: string; why: string }[] = []
  const backups = path.join(recoveryDir, 'files')
  let n = 0
  for (const p of plans) {
    if (p.action !== 'revert') continue
    const now = fileHash(p.file)
    if (now !== p.expect) {
      kept.push({ rel: p.rel, why: 'It changed just now, so it’s kept.' })
      continue
    }
    const content = p.pre === null ? null : blob(p.pre)
    if (p.pre !== null && !content) {
      kept.push({ rel: p.rel, why: 'Its copy of how it was before is missing, so it’s kept.' })
      continue
    }
    try {
      let backup: string | null = null
      if (now !== null) {
        fs.mkdirSync(backups, { recursive: true })
        backup = `${++n}-${path.basename(p.file)}`
        fs.copyFileSync(p.file, path.join(backups, backup))
      }
      if (content) {
        fs.mkdirSync(path.dirname(p.file), { recursive: true })
        fs.writeFileSync(p.file, content)
      } else fs.rmSync(p.file, { force: true })
      done.push({ file: p.file, rel: p.rel, restoredTo: p.pre, left: now, backup })
    } catch (e) {
      kept.push({ rel: p.rel, why: `It couldn’t be changed (${(e as Error).message}), so it’s kept.` })
    }
  }
  return { done, kept }
}

// Undo: each file back as the stopped work left it, if it's still as the removal left it.
export function undoFiles(records: readonly FileRecord[], recoveryDir: string): { restored: number; kept: { rel: string; why: string }[] } {
  let restored = 0
  const kept: { rel: string; why: string }[] = []
  for (const r of records) {
    if (fileHash(r.file) !== r.restoredTo) {
      kept.push({ rel: r.rel, why: 'It has changed since it was removed, so it was left as it is.' })
      continue
    }
    try {
      if (r.backup) {
        fs.mkdirSync(path.dirname(r.file), { recursive: true })
        fs.copyFileSync(path.join(recoveryDir, 'files', r.backup), r.file)
      } else fs.rmSync(r.file, { force: true })
      restored++
    } catch (e) {
      kept.push({ rel: r.rel, why: `It couldn’t be put back (${(e as Error).message}).` })
    }
  }
  return { restored, kept }
}
