// The file register's store (no Electron; the rules are src/shared/fileRegister.ts, the wiring src/main/fileRegister.ts).
//
//   <project>/.evani/registry/files.json   one per project, on this PC only (`.evani/` ignores itself in git, so it is
//                                          never committed or shared). Every write takes the register's lock, reads the
//                                          file again, changes it and saves it through a temporary file and a rename,
//                                          so several helpers and Evani.App writing at once never lose each other's
//                                          entries and a crash never leaves half a file. A file that can't be read is
//                                          kept aside under a name of its own before a fresh one is started.
//   <Evani.App data>/file-register-index.json   the central index: each project's counts (overdue, waiting, sizes) as
//                                          its own register last saved them, so the weekly card and the daily sweep
//                                          count across projects without walking any disk; and the weekly card's state.
//
// Keys are the ones the project's record of what was made uses (scripts/fileRecord.mjs recordKey): from the project
// folder with "/", or "work:<name>" in this checkout's work folder (scripts/devWork.mjs). Nothing here deletes a file:
// the register only writes down. Deleting goes through Disk clean-up's one delete path, which asks the never-delete list
// (shared/fileRegister.ts rootWhy) and its own checks again at that moment.
//
// Tests: tests/fileRegister.test.mjs (temp folders and an injected clock only).

import fs from 'node:fs'
import path from 'node:path'
import { recordKey, resolveKey } from '../../scripts/fileRecord.mjs'
import {
  DAY_MS,
  REGISTER_VERSION,
  ENTRY_STATUSES,
  RETENTION_CLASSES,
  RULES_REVIEWER,
  TOMBSTONES_MAX,
  TTL_DAYS_DEFAULT,
  retentionAtCreation,
  REBUILDABLE_DAYS,
  chooseForDeletion,
  countsOf,
  dueForDeletion,
  foldKey,
  isExpired,
  isOutsideKey,
  isRegisterOwn,
  isWorkKey,
  placeKey,
  resolveRetention,
  rootWhy,
  rulesReview,
  toWaitingList,
  type ClassInput,
  type EntryVia,
  type JobEndHow,
  type RegisterCounts,
  type RegisterEntry,
  type RegisterFile,
  type RegisterJob,
  type RegisterSettings,
  type RegisterTombstone,
  type RootAsk,
  type WeeklyState
} from '../shared/fileRegister'
import { keepUnreadableCopy, writeFileAtomicSync } from './atomicWriteCore'

type Env = Record<string, string | undefined>
const isWin = process.platform === 'win32'
const fold = (k: string): string => foldKey(k, isWin)

export const REGISTER_DIR = path.join('.evani', 'registry')
export const REGISTER_NAME = 'files.json'
export const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 3_000
const GITIGNORE = '# Made by Evani.App: nothing in this folder is ever committed.\n*\n'

export const registerFileOf = (root: string): string => path.join(root, REGISTER_DIR, REGISTER_NAME)

export function emptyRegister(root: string): RegisterFile {
  return { version: REGISTER_VERSION, root, entries: {}, jobs: {}, tombstones: [] }
}

// ---- The lock ----

const sleepSync = (ms: number): void => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // No wait available: try again at once.
  }
}
const alive = (pid: number): boolean => {
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

// Run `fn` holding `<file>.lock`. A lock left by a program that has gone, or older than LOCK_STALE_MS, is taken over.
// Throws when the lock can't be had within LOCK_WAIT_MS (the caller tries again later; nothing is written).
export function withLock<T>(file: string, fn: () => T, o: { now?: () => number; waitMs?: number } = {}): T {
  const lock = `${file}.lock`
  const now = o.now ?? Date.now
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const until = Date.now() + (o.waitMs ?? LOCK_WAIT_MS)
  let fd: number | null = null
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx')
      fs.writeSync(fd, `${process.pid} ${now()}`)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e
      let stale = false
      try {
        const [pid, at] = fs.readFileSync(lock, 'utf8').split(' ').map(Number)
        const st = fs.statSync(lock)
        const age = Date.now() - Math.max(st.mtimeMs, 0)
        stale = (pid !== process.pid && !alive(pid)) || age > LOCK_STALE_MS || (Number.isFinite(at) && now() - at > LOCK_STALE_MS && age > LOCK_STALE_MS)
      } catch {
        stale = false // gone or half written: look again
      }
      if (stale) {
        try {
          fs.rmSync(lock, { force: true })
        } catch {
          // Someone else took it over first.
        }
        continue
      }
      if (Date.now() > until) throw new Error('The file register is busy (another program holds its lock).')
      sleepSync(15)
    }
  }
  try {
    return fn()
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd)
    } catch {
      // Closed already.
    }
    try {
      fs.rmSync(lock, { force: true })
    } catch {
      // Taken over meanwhile: the other holder removes it.
    }
  }
}

// Take `<file>.lock` and keep it until the returned release is called (for work that waits on the disk, like the daily
// sweep); null when another program holds it and it is not stale: that run is skipped.
export function tryHoldLock(file: string, staleMs = 6 * 3_600_000): (() => void) | null {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx')
      fs.writeSync(fd, `${process.pid} ${Date.now()}`)
      fs.closeSync(fd)
      return () => {
        try {
          fs.rmSync(lock, { force: true })
        } catch {
          // Gone already.
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return null
      try {
        const [pid] = fs.readFileSync(lock, 'utf8').split(' ').map(Number)
        const age = Date.now() - fs.statSync(lock).mtimeMs
        if ((pid !== process.pid && !alive(pid)) || age > staleMs) fs.rmSync(lock, { force: true })
        else return null
      } catch {
        return null
      }
    }
  }
  return null
}

// ---- Reading and saving ----

function cleanEntry(x: unknown): RegisterEntry | null {
  if (!x || typeof x !== 'object') return null
  const e = x as RegisterEntry
  if (typeof e.path !== 'string' || !e.path || typeof e.retention !== 'string' || typeof e.status !== 'string') return null
  return e
}

export function parseRegister(root: string, text: string, strict = false): RegisterFile {
  const j = JSON.parse(text) as Partial<RegisterFile>
  if (!j || typeof j !== 'object' || typeof j.entries !== 'object' || j.entries === null) throw new Error('not a register')
  const reg = emptyRegister(root)
  if (j.unresolvedDamage !== undefined) reg.unresolvedDamage = true
  if (strict && (Array.isArray(j.entries) || (j.jobs !== undefined && (!j.jobs || typeof j.jobs !== 'object' || Array.isArray(j.jobs))))) throw new Error('Invalid register tables')
  const validTime = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0
  for (const v of Object.values(j.entries)) {
    const e = cleanEntry(v)
    if (strict && (!e || !ENTRY_STATUSES.includes(e.status) || !RETENTION_CLASSES.includes(e.retention) ||
        !['file', 'dir'].includes(e.kind) || !validTime(e.createdAt) || e.path.split(/[\\/]/).some(s => !s || s === '..' || s === '.') ||
        Object.hasOwn(reg.entries, fold(e.path)) || (e.retention === 'expires' && !validTime(e.expiresAt)) ||
        (e.status === 'waiting-delete' && !validTime(e.deleteOn)) ||
        [e.keepUntil, e.deleteOn, e.expiresAt, e.ttlDays].some(t => t !== undefined && !validTime(t)) ||
        (e.jobs !== undefined && (!Array.isArray(e.jobs) || e.jobs.some(j => typeof j !== 'string' || !j))) ||
        (e.job !== undefined && (typeof e.job !== 'string' || !e.job)))) throw new Error('Invalid or duplicate file register entry')
    if (e) reg.entries[fold(e.path)] = e
  }
  if (strict) for (const [id, job] of Object.entries(j.jobs ?? {})) {
    if (!job || !id || job.id !== id || (job.endedAt !== undefined && !validTime(job.endedAt))) throw new Error('Invalid file register job')
  }
  for (const [id, job] of Object.entries(j.jobs ?? {})) if (job && typeof job === 'object' && typeof (job as RegisterJob).id === 'string') reg.jobs[id] = job as RegisterJob
  reg.tombstones = Array.isArray(j.tombstones) ? j.tombstones.filter((t) => t && typeof t.path === 'string').slice(-TOMBSTONES_MAX) : []
  if (Number(j.scanAt) > 0) reg.scanAt = Number(j.scanAt)
  if (Number(j.backfillAt) > 0) reg.backfillAt = Number(j.backfillAt)
  if (Number(j.sweepAt) > 0) reg.sweepAt = Number(j.sweepAt)
  if (Array.isArray(j.deleting) && j.deleting.length) reg.deleting = j.deleting.filter((d) => d && typeof d.path === 'string')
  return reg
}

// The register as it is on disk (no lock: a look). Missing: empty. Unreadable: empty, and the next write keeps the
// damaged copy aside first.
export function readRegister(root: string): RegisterFile {
  const file = registerFileOf(root)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return emptyRegister(root)
  }
  try {
    return parseRegister(root, text)
  } catch {
    return emptyRegister(root)
  }
}

export const hasRegister = (root: string): boolean => fs.existsSync(registerFileOf(root))

function ensureDir(root: string): void {
  if (!fs.statSync(root).isDirectory()) throw new Error('No project folder')
  const evani = path.join(root, '.evani')
  try {
    if (fs.lstatSync(evani).isSymbolicLink()) throw new Error('The project’s .evani folder is a link: nothing is written through it.')
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e
  }
  fs.mkdirSync(path.join(root, REGISTER_DIR), { recursive: true })
  if (fs.lstatSync(path.join(root, REGISTER_DIR)).isSymbolicLink()) throw new Error('The file register folder is a link')
  try {
    fs.writeFileSync(path.join(evani, '.gitignore'), GITIGNORE, { flag: 'wx' })
  } catch {
    // Already there.
  }
}

// The index the counts go to after every save (set by the wiring; tests set their own). Null: none.
let indexFile: string | null = null
export function setRegisterIndexFile(file: string | null): void {
  indexFile = file
}
export const registerIndexFile = (): string | null => indexFile

export interface UpdateOptions {
  now?: () => number
  name?: string // the project's name, for the index
  projectId?: string
}

// Change a project's register under its lock: read it again, run `fn`, save it (only when `fn` changed something: it
// returns `changed: false` to skip the save), and note its counts in the central index.
export function updateRegister<T>(root: string, fn: (reg: RegisterFile, now: number) => T, o: UpdateOptions = {}): T {
  const now = (o.now ?? Date.now)()
  ensureDir(root)
  const file = registerFileOf(root)
  const out = withLock(file, () => {
    let reg: RegisterFile
    let text: string | null = null
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('The file register is not a private regular file')
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      reg = text === null ? emptyRegister(root) : parseRegister(root, text, true)
    } catch (error) {
      // Capture may resume, but losing a single malformed protection
      // must never turn into permission. The block survives later saves.
      if (!keepUnreadableCopy(file, now)) throw error
      reg = emptyRegister(root)
      reg.unresolvedDamage = true
    }
    reg.root = root
    const before = JSON.stringify(reg)
    const result = fn(reg, now)
    reg.tombstones = reg.tombstones.slice(-TOMBSTONES_MAX)
    const after = JSON.stringify(reg)
    if (after !== before) writeFileAtomicSync(file, after)
    return { result, reg }
  })
  if (indexFile) {
    try {
      noteCounts(indexFile, root, countsOf(out.reg, now), now, { ...(o.name ? { name: o.name } : {}), ...(o.projectId ? { id: o.projectId } : {}) })
    } catch {
      // The index is a convenience: the project's own register is the truth.
    }
  }
  return out.result
}

// ---- The central index ----

export interface IndexProject {
  root: string
  name?: string
  id?: string
  counts: RegisterCounts
  at: number
}
export interface RegisterIndex {
  version: number
  projects: Record<string, IndexProject>
  weekly: WeeklyState
  sweepAt?: number // the last daily sweep (all projects)
  sizeWarned?: Record<string, number> // project root (folded) -> when its size warning was last shown
}

export const emptyIndex = (): RegisterIndex => ({ version: REGISTER_VERSION, projects: {}, weekly: {} })

export function readIndex(file: string): RegisterIndex {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RegisterIndex>
    return { version: REGISTER_VERSION, projects: j.projects && typeof j.projects === 'object' ? j.projects : {}, weekly: j.weekly && typeof j.weekly === 'object' ? j.weekly : {}, ...(Number(j.sweepAt) > 0 ? { sweepAt: Number(j.sweepAt) } : {}), ...(j.sizeWarned && typeof j.sizeWarned === 'object' ? { sizeWarned: j.sizeWarned } : {}) }
  } catch {
    return emptyIndex()
  }
}

export function updateIndex<T>(file: string, fn: (ix: RegisterIndex) => T): T {
  return withLock(file, () => {
    const ix = readIndex(file)
    const before = JSON.stringify(ix)
    const r = fn(ix)
    const after = JSON.stringify(ix)
    if (after !== before) writeFileAtomicSync(file, after)
    return r
  })
}

function noteCounts(file: string, root: string, counts: RegisterCounts, at: number, meta: { name?: string; id?: string }): void {
  updateIndex(file, (ix) => {
    const k = fold(path.resolve(root))
    const was = ix.projects[k]
    ix.projects[k] = { root: path.resolve(root), ...(meta.name ?? was?.name ? { name: meta.name ?? was?.name } : {}), ...(meta.id ?? was?.id ? { id: meta.id ?? was?.id } : {}), counts, at }
  })
}

export function overdueAcross(ix: RegisterIndex): { total: number; projects: { root: string; name: string; id?: string; overdue: number }[] } {
  const projects = Object.values(ix.projects)
    .filter((p) => p.counts.overdue > 0)
    .map((p) => ({ root: p.root, name: p.name || path.basename(p.root), ...(p.id ? { id: p.id } : {}), overdue: p.counts.overdue }))
    .sort((a, b) => b.overdue - a.overdue)
  return { total: projects.reduce((n, p) => n + p.overdue, 0), projects }
}

// ---- Keys ----

// The register's key for a path (null: not something the register keeps: the project folder itself, the register's own
// files, git's folder, or a place outside the project and its work folder).
export function keyFor(root: string, target: string, env: Env = process.env): string | null {
  let key: string
  try {
    key = recordKey(root, target, env)
  } catch {
    return null
  }
  if (!key || key === '.' || key.split('/').includes('..') || isRegisterOwn(key) || isOutsideKey(key)) return null
  return key
}
export const absOf = (root: string, key: string, env: Env = process.env): string | null => resolveKey(root, key, env)

// The register's place for a path a step wrote (shared/fileRegister.ts placeKey): its key, its full path and whether it
// is a folder Evani.App hands out whole. Null: not something the register keeps.
export function placeOf(root: string, target: string, env: Env = process.env): { key: string; abs: string; folder: boolean } | null {
  const key = keyFor(root, target, env)
  if (!key) return null
  const p = placeKey(key)
  const abs = absOf(root, p.key, env)
  return abs ? { key: p.key, abs, folder: p.folder } : null
}

// The entry for a key: its own, or the nearest folder on the register that holds it.
export function findEntry(reg: RegisterFile, key: string): RegisterEntry | undefined {
  const exact = reg.entries[fold(key)]
  if (exact) return exact
  const dirs = new Set(Object.keys(reg.entries).filter((k) => reg.entries[k].kind === 'dir'))
  const at = coveredBy(dirs, key)
  return at ? reg.entries[at] : undefined
}

// ---- Who is asking ----

export interface Who {
  job: string // the asking job (a helper's run id, or "orchestrator")
  role: 'helper' | 'orchestrator' | 'reviewer' | 'owner' | 'app'
  by?: string
  worker?: string
  thread?: string
}

function jobRow(reg: RegisterFile, id: string, now: number, meta: Partial<RegisterJob> = {}): RegisterJob {
  const had = reg.jobs[id]
  const job: RegisterJob = had ?? { id, startedAt: now, beatAt: now }
  if (meta.thread && !job.thread) job.thread = meta.thread
  if (meta.worker && !job.worker) job.worker = meta.worker
  if (meta.by && !job.by) job.by = meta.by
  if (meta.reviewer) job.reviewer = true
  reg.jobs[id] = job
  return job
}

const entryJobs = (e: RegisterEntry): string[] => [...new Set([e.job, ...(e.jobs ?? [])].filter((j): j is string => !!j))]

// A job beating again after the register counted it as ended for going quiet (or as gone): it is working again, so its
// end is taken back and what it left unsorted is open again.
function reopen(reg: RegisterFile, job: RegisterJob, writing = false): void {
  if (!job.endedAt || (job.how !== 'quiet' && job.how !== 'gone' && !(writing && job.how === 'finished' && !job.carriedTo))) return
  delete job.endedAt
  delete job.how
  delete job.closedAt
  for (const e of Object.values(reg.entries)) {
    if (e.status === 'missed-review' && e.missedBy === job.id) {
      e.status = 'open'
      delete e.missedBy
      delete e.keepUntil
    } else if (e.status === 'reviewed' && e.reviewedBy === RULES_REVIEWER && entryJobs(e).includes(job.id)) {
      // (Sorted by the rules only because its job had ended: the job is working again, so it is its job's again.)
      e.status = 'open'
      e.retention = 'unreviewed'
      delete e.expiresAt
      delete e.reviewedAt
      delete e.reviewedBy
      delete e.keepUntil
    }
  }
}

// ---- Registering ----

export interface MadeInput {
  placeCreated?: boolean // an individual file can be new in a pre-existing, unowned folder
  abs: string
  kind: 'file' | 'dir'
  via: EntryVia
  created: boolean // the step made it (it was not there before)
  job?: string
  by?: string
  worker?: string
  thread?: string
  purpose?: string
  bytes?: number
}

// Note something a job made (or wrote again). A path that was there before the step and is not on the register yet is
// left alone (the project's own file; the backfill lists what was there before). Returns the entry, or null.
export function noteMade(root: string, m: MadeInput, o: UpdateOptions & { env?: Env } = {}): RegisterEntry | null {
  const place = placeOf(root, m.abs, o.env)
  if (!place) return null
  const exact = place.folder && m.placeCreated === false ? keyFor(root, m.abs, o.env) : null
  const key = exact ?? place.key
  const lifetime = retentionAtCreation(path.relative(root, m.abs), !!m.job)
  if (place.folder && !exact) m = { ...m, kind: 'dir', bytes: undefined }
  return updateRegister(
    root,
    (reg, now) => {
      const k = fold(key)
      const had = reg.entries[k] ?? (m.via === 'tool' ? findEntry(reg, key) : undefined)
      if (m.job) {
        const job = jobRow(reg, m.job, now, { ...(m.thread ? { thread: m.thread } : {}), ...(m.worker ? { worker: m.worker } : {}), ...(m.by ? { by: m.by } : {}) })
        job.beatAt = Math.max(job.beatAt, now)
        reopen(reg, job, true)
      }
      if (had) {
        if (m.job && !entryJobs(had).includes(m.job)) had.jobs = [...entryJobs(had), m.job]
        // A later writer may have put a unique result in a scratch folder.
        // Never shorten an existing hold or undo a person's retention choice.
        if (m.job && had.lifetime && !had.tracked && had.retention !== 'keep-for-good' &&
            (!had.reviewedBy || had.reviewedBy === RULES_REVIEWER)) {
          if (lifetime.ttlDays > (had.ttlDays ?? TTL_DAYS_DEFAULT)) Object.assign(had, lifetime)
          if (had.reviewedBy === RULES_REVIEWER || had.status === 'missed-review' || had.status === 'open') {
            had.status = 'open'
            had.retention = 'unreviewed'
            delete had.reviewedAt
            delete had.reviewedBy
            delete had.expiresAt
            delete had.keepUntil
            delete had.missedBy
            delete had.chosenAt
            delete had.chosenWhy
            delete had.deleteOn
          }
        }
        if (m.bytes !== undefined) {
          had.bytes = m.bytes
          had.sizedAt = now
        }
        // Written again while on the waiting list: in use again, so it comes off it and waits for a review.
        if (had.status === 'waiting-delete' && m.job) {
          had.status = 'open'
          had.retention = 'unreviewed'
          had.job = m.job
          delete had.deleteOn
          delete had.chosenAt
          delete had.chosenWhy
        }
        if (had.status === 'not-a-job' && m.job) {
          had.status = 'open'
          had.job = m.job
        }
        return had
      }
      if (!m.created && m.via === 'tool') return null
      const e: RegisterEntry = {
        path: key,
        kind: m.kind,
        createdAt: now,
        via: m.via,
        retention: 'unreviewed',
        status: m.job ? 'open' : 'not-a-job',
        ...lifetime,
        ...(m.job ? { job: m.job } : {}),
        ...(m.thread ? { thread: m.thread } : {}),
        ...(m.worker ? { worker: m.worker } : {}),
        ...(m.by ? { by: m.by.slice(0, 120) } : {}),
        ...(m.purpose ? { purpose: m.purpose.slice(0, 200) } : {}),
        ...(m.bytes !== undefined ? { bytes: m.bytes, sizedAt: now } : {}),
        ...(isWorkKey(key) ? { ignored: true as const } : {})
      }
      reg.entries[k] = e
      return e
    },
    o
  )
}

// A job's sign of life (a step it took, or Evani.App seeing it running or paused).
export function beat(root: string, job: string, meta: Partial<RegisterJob> = {}, o: UpdateOptions = {}): void {
  updateRegister(
    root,
    (reg, now) => {
      const j = jobRow(reg, job, now, meta)
      j.beatAt = Math.max(j.beatAt, now)
      reopen(reg, j)
    },
    o
  )
}

// ---- The listing of what is not in git (shell-made files, the backfill) ----

export interface ListedPath {
  key: string
  kind: 'file' | 'dir'
  ignored: boolean
  bytes?: number
}

// Is a key inside a listed path (or the path itself)? The listing names a whole new folder once.
export function coveredBy(listed: ReadonlySet<string>, key: string): string | null {
  let k = fold(key)
  for (;;) {
    if (listed.has(k)) return k
    const cut = k.lastIndexOf('/')
    if (cut <= 0 || k.slice(0, cut).endsWith(':')) return null
    k = k.slice(0, cut)
  }
}

// The files under a folder (relative, with "/"), links never followed; null past `max`.
export const EXPAND_MAX = 200
export function filesUnder(abs: string, max = EXPAND_MAX): string[] | null {
  const out: string[] = []
  const stack: string[] = ['']
  while (stack.length) {
    const rel = stack.pop()!
    let list: fs.Dirent[]
    try {
      list = fs.readdirSync(rel ? path.join(abs, ...rel.split('/')) : abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of list) {
      if (d.isSymbolicLink()) continue
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) stack.push(r)
      else {
        out.push(r)
        if (out.length > max) return null
      }
    }
  }
  return out.sort()
}

export interface ListingOptions extends UpdateOptions {
  env?: Env
  backfill?: boolean // the first look: what is there gets "not reviewed"
  // The jobs working in the project while these files could have appeared (since the last listing), newest first. A
  // new path is put down to them; with none, it is not a job's (the owner's own).
  active?: readonly { id: string; by?: string; worker?: string; thread?: string }[]
  exists?: (abs: string) => boolean
}

export interface ListingResult {
  added: number
  tracked: number // now saved in git: kept for good
  gone: number // no longer there: tombstoned
}

// Bring the register in line with a listing of everything git does not track. New paths go on it (put down to the jobs
// that were working, or as "not reviewed" at the backfill); entries no longer in the listing are either saved in git now
// (kept for good) or gone (a tombstone row says so). A failed listing (null) must never be passed here.
export function applyListing(root: string, listing: readonly ListedPath[], o: ListingOptions = {}): ListingResult {
  const exists = o.exists ?? ((abs: string) => fs.existsSync(abs))
  return updateRegister(
    root,
    (reg, now) => {
      const r: ListingResult = { added: 0, tracked: 0, gone: 0 }
      const listed = new Map<string, ListedPath>()
      for (const l of listing) if (l.key && !isRegisterOwn(l.key)) listed.set(fold(l.key), l)
      const keys = new Set(listed.keys())
      const active = o.active ?? []
      for (const a of active) {
        const j = jobRow(reg, a.id, now, a)
        j.beatAt = Math.max(j.beatAt, now)
      }
      // What is there and not on the register yet.
      const first = active[0]
      const make = (key: string, kind: 'file' | 'dir', ignored: boolean): RegisterEntry => {
        const e: RegisterEntry = {
          path: key,
          kind,
          createdAt: now,
          via: o.backfill ? 'backfill' : 'scan',
          retention: 'unreviewed',
          status: o.backfill ? 'not-reviewed' : first ? 'open' : 'not-a-job',
          ...retentionAtCreation(key, !o.backfill && !!first && ignored),
          ...(ignored ? { ignored: true as const } : {})
        }
        if (!o.backfill && first) {
          e.job = first.id
          if (active.length > 1) e.jobs = active.map((x) => x.id)
          if (first.by) e.by = first.by.slice(0, 120)
          if (first.worker) e.worker = first.worker
          if (first.thread) e.thread = first.thread
        }
        return e
      }
      const dirs = new Set(Object.keys(reg.entries).filter((x) => reg.entries[x].kind === 'dir'))
      for (const [k, l] of listed) {
        if (reg.entries[k]) {
          const e = reg.entries[k]
          if (l.ignored) e.ignored = true
          else delete e.ignored
          continue
        }
        // Inside a folder that is on the register already: the folder is the entry.
        const parent = coveredBy(dirs, l.key)
        if (parent && parent !== k) {
          const entry = reg.entries[parent]
          if (entry?.ttlDays === REBUILDABLE_DAYS) {
            const child = retentionAtCreation(l.key, true)
            if (child.ttlDays > REBUILDABLE_DAYS) {
              Object.assign(entry, child)
              if (!entry.tracked && entry.reviewedBy === RULES_REVIEWER) {
                entry.status = 'reviewed'
                entry.retention = 'expires'
                entry.keepUntil = entry.expiresAt = Math.max(entry.keepUntil ?? 0, entry.expiresAt ?? 0, now + child.ttlDays * DAY_MS)
                delete entry.deleteOn
                delete entry.chosenAt
                delete entry.chosenWhy
              }
            }
          }
          continue
        }
        // A new folder holding entries already on the register (files a step wrote in it): its other files go on one
        // by one (git named the whole folder, so every file in it is new), up to EXPAND_MAX; a bigger one is taken in
        // as one folder entry with their jobs, unless one of them has a class already (then they stay as they are).
        let inside: [string, RegisterEntry][] = []
        if (l.kind === 'dir') {
          inside = Object.entries(reg.entries).filter(([x]) => x.startsWith(`${k}/`))
          if (inside.length) {
            const abs = absOf(root, l.key, o.env)
            const files = abs ? filesUnder(abs, EXPAND_MAX) : null
            if (files) {
              for (const f of files) {
                const key = `${l.key}/${f}`
                if (reg.entries[fold(key)] || findEntry(reg, key)) continue
                reg.entries[fold(key)] = make(key, 'file', l.ignored)
                r.added++
              }
              continue
            }
            if (inside.some(([, e]) => e.status !== 'open' && e.status !== 'not-a-job')) continue
          }
          dirs.add(k)
        }
        const e = make(l.key, l.kind, l.ignored)
        if (l.bytes !== undefined) {
          e.bytes = l.bytes
          e.sizedAt = now
        }
        // A project's own packages: part of the project, kept for good (never a review).
        if (o.backfill && /^(.*\/)?node_modules$/i.test(l.key)) {
          e.retention = 'keep-for-good'
          e.status = 'reviewed'
          e.reviewedAt = now
          e.reviewedBy = 'rule'
          e.purpose = 'The project’s installed packages'
        }
        if (inside.length) {
          // Collapsing many newly observed paths must preserve the longest
          // lifetime, even when the parent looks like a test scratch folder.
          for (const [, child] of inside) {
            const days = child.ttlDays ?? TTL_DAYS_DEFAULT
            if (days > (e.ttlDays ?? 0)) { e.ttlDays = days; e.lifetime = child.lifetime ?? 'review' }
          }
          const jobs = [...new Set(inside.flatMap(([, x]) => entryJobs(x)))]
          if (jobs.length) {
            e.job = jobs[0]
            if (jobs.length > 1) e.jobs = jobs
            else delete e.jobs
            e.status = 'open'
            const f = inside.find(([, x]) => x.by)?.[1]
            if (f?.by) e.by = f.by
            if (f?.worker) e.worker = f.worker
            if (f?.thread) e.thread = f.thread
          }
          e.createdAt = Math.min(now, ...inside.map(([, x]) => x.createdAt))
          for (const [x] of inside) delete reg.entries[x]
        }
        reg.entries[k] = e
        r.added++
      }
      // What is on the register and no longer in the listing.
      for (const [k, e] of Object.entries(reg.entries)) {
        if (isWorkKey(e.path) || coveredBy(keys, e.path)) continue
        const abs = absOf(root, e.path, o.env)
        // `.evani/` ignores itself in git: what is in it is never tracked, whatever a listing left out.
        if (/^\.evani\//i.test(e.path)) {
          e.ignored = true
          if (abs && !exists(abs)) {
            tombstone(reg, e, 'Gone by itself (not deleted by Evani.App)', 'gone', now)
            delete reg.entries[k]
            r.gone++
          }
          continue
        }
        if (abs && exists(abs)) {
          if (!e.tracked) {
            e.tracked = true
            e.retention = 'keep-for-good'
            if (e.status !== 'not-a-job') e.status = 'reviewed'
            e.reviewedAt = now
            e.reviewedBy = 'git'
            delete e.expiresAt
            delete e.deleteOn
            delete e.chosenAt
            delete e.chosenWhy
            delete e.ignored
            r.tracked++
          }
        } else {
          tombstone(reg, e, 'Gone by itself (not deleted by Evani.App)', 'gone', now)
          delete reg.entries[k]
          r.gone++
        }
      }
      // Work-folder entries that are gone.
      for (const [k, e] of Object.entries(reg.entries)) {
        if (!isWorkKey(e.path)) continue
        const abs = absOf(root, e.path, o.env)
        if (abs && !exists(abs)) {
          tombstone(reg, e, 'Gone by itself (not deleted by Evani.App)', 'gone', now)
          delete reg.entries[k]
          r.gone++
        }
      }
      reg.scanAt = now
      if (o.backfill) reg.backfillAt = reg.backfillAt ?? now
      return r
    },
    o
  )
}

function tombstone(reg: RegisterFile, e: RegisterEntry, reason: string, how: RegisterTombstone['how'], now: number): void {
  reg.tombstones.push({ path: e.path, ...(e.bytes !== undefined ? { bytes: e.bytes } : {}), ...(e.job ? { job: e.job } : {}), reason, at: now, how })
}

// ---- A job's end ----

export interface CloseResult {
  carried: number
  missed: number
  waiting: number
  reviewed: number
  already?: true
}

// The register's end step for a job, however it ended (finished, failed, stopped, handed over, crashed or gone quiet):
//   - a hand-over (or a carry-on) passes its open entries to the carrying job, still to be reviewed there;
//   - otherwise its open entries are marked "missed-review" against it (unless another job they are put down to is
//     still working: that job's end decides);
//   - what it reviewed as delete-now (and what has run out) goes on the 7-day waiting list. Nothing is deleted here.
// Idempotent: a second call for the same end changes nothing.
export function closeJob(root: string, jobId: string, how: JobEndHow, ask: RootAsk & { carriedTo?: string; waitDays?: number }, o: UpdateOptions = {}): CloseResult {
  return updateRegister(
    root,
    (reg, now) => {
      const r: CloseResult = { carried: 0, missed: 0, waiting: 0, reviewed: 0 }
      const job = jobRow(reg, jobId, now)
      if (job.closedAt && job.how === how && (job.carriedTo ?? '') === (ask.carriedTo ?? '')) {
        r.already = true
        return r
      }
      job.endedAt = job.endedAt ?? now
      job.how = how
      job.closedAt = now
      if (ask.carriedTo && ask.carriedTo !== jobId) {
        job.carriedTo = ask.carriedTo
        const next = jobRow(reg, ask.carriedTo, now, { ...(job.thread ? { thread: job.thread } : {}) })
        next.beatAt = Math.max(next.beatAt, now)
      }
      const open = (j: string): boolean => j !== jobId && ask.jobOpen(j)
      for (const e of Object.values(reg.entries)) {
        const jobs = entryJobs(e)
        if (!jobs.includes(jobId)) continue
        if (ask.carriedTo && e.reviewedBy === RULES_REVIEWER && !e.tracked && e.retention === 'expires') {
          e.status = 'open'
          e.retention = 'unreviewed'
          delete e.expiresAt
          delete e.keepUntil
          delete e.reviewedAt
          delete e.reviewedBy
          delete e.chosenAt
          delete e.chosenWhy
          delete e.deleteOn
        }
        if (e.status === 'open' || (e.status === 'missed-review' && ask.carriedTo)) {
          if (ask.carriedTo && ask.carriedTo !== jobId) {
            e.job = ask.carriedTo
            e.jobs = [...new Set([ask.carriedTo, ...jobs.filter((j) => j !== jobId)])]
            if (e.jobs.length === 1) delete e.jobs
            e.carriedFrom = [...new Set([...(e.carriedFrom ?? []), jobId])]
            e.status = 'open'
            delete e.missedBy
            r.carried++
          } else if (jobs.some(open)) {
            // Another job it is put down to is still working.
          } else {
            e.status = 'missed-review'
            e.missedBy = jobId
            // (Its expiry from now on: ttlDays after this end, unless a review gives it a class first.)
            const end = jobs.reduce((latest, j) => Math.max(latest, reg.jobs[j]?.endedAt ?? 0), job.endedAt ?? now)
            if (e.ttlDays === REBUILDABLE_DAYS && (how !== 'finished' || !jobs.every(j => reg.jobs[j]?.how === 'finished'))) {
              e.ttlDays = TTL_DAYS_DEFAULT
            }
            e.keepUntil = end + (typeof e.ttlDays === 'number' && e.ttlDays > 0 ? e.ttlDays : TTL_DAYS_DEFAULT) * DAY_MS
            if (how === 'finished' && e.ttlDays === REBUILDABLE_DAYS && (e.lifetime === 'scratch' || e.lifetime === 'build-cache')
                && jobs.every(j => reg.jobs[j]?.how === 'finished') && !e.tracked) {
              e.retention = 'expires'
              e.expiresAt = e.keepUntil
              e.status = 'reviewed'
              e.reviewedBy = RULES_REVIEWER
              e.reviewedAt = now
              delete e.missedBy
              r.reviewed++
              continue
            }
            r.missed++
          }
        } else if (e.status === 'reviewed') r.reviewed++
      }
      for (const e of toWaitingList(reg, now, ask)) {
        if (!entryJobs(e).includes(jobId) && !isExpired(e, now)) continue
        chooseForDeletion(e, now, e.retention === 'delete-now' ? 'Marked to delete when its job ended' : 'Its keep ran out', ask.waitDays)
        r.waiting++
      }
      return r
    },
    o
  )
}

// ---- Reviewing ----

export interface ReviewItem extends ClassInput {
  path: string
  purpose?: string
}
export interface ReviewLine {
  path: string
  ok: boolean
  why?: string
  retention?: string
  expiresAt?: number
  deleteOn?: number
}

// Who may sort an entry: its own job (and the job a hand-over carried it to), the orchestrator, the weekly reviewer
// (only once its job has ended), the owner. Never git-tracked files, never another running job's, never the owner's own.
export function mayReview(e: RegisterEntry, who: Who, a: RootAsk): string | null {
  if (e.tracked) return 'It is saved in git, so it is kept for good.'
  if (who.role === 'owner') return null
  if (e.status === 'not-a-job') return 'No job made it: it is the owner’s own, so it is left alone.'
  const jobs = entryJobs(e)
  if (who.role === 'helper') return jobs.includes(who.job) ? null : 'It belongs to another job; only that job, the orchestrator or the clean-up reviewer can sort it.'
  if (jobs.some((j) => j !== who.job && a.jobOpen(j))) return 'Its job is still working; that job sorts it at its end.'
  return null
}

export function reviewEntries(root: string, who: Who, items: readonly ReviewItem[], ask: RootAsk & { done?: boolean; env?: Env; waitDays?: number }, o: UpdateOptions = {}): ReviewLine[] {
  return updateRegister(
    root,
    (reg, now) => {
      const out: ReviewLine[] = []
      const me = who.job ? jobRow(reg, who.job, now, { ...(who.role === 'reviewer' ? { reviewer: true } : {}), ...(who.by ? { by: who.by } : {}), ...(who.worker ? { worker: who.worker } : {}) }) : null
      if (me) {
        me.beatAt = Math.max(me.beatAt, now)
        reopen(reg, me)
      }
      for (const it of items) {
        const key = keyFor(root, it.path, ask.env)
        const e = key ? findEntry(reg, key) : undefined
        if (!e) {
          out.push({ path: it.path, ok: false, why: 'Not on the register (add it first with file_register_add, if your job made it).' })
          continue
        }
        const refuse = mayReview(e, who, ask)
        if (refuse) {
          out.push({ path: e.path, ok: false, why: refuse })
          continue
        }
        const c = resolveRetention(it, now)
        if ('error' in c) {
          out.push({ path: e.path, ok: false, why: c.error })
          continue
        }
        e.retention = c.retention
        if (c.expiresAt) e.expiresAt = c.expiresAt
        else delete e.expiresAt
        if (it.purpose) e.purpose = String(it.purpose).replace(/\s+/g, ' ').slice(0, 200)
        e.reviewedAt = now
        e.reviewedBy = who.role === 'reviewer' ? `reviewer:${who.job}` : who.role === 'owner' ? 'owner' : who.job
        // Off the waiting list when it is now kept; back on the list later only through a new choice.
        if (e.status === 'waiting-delete') {
          delete e.deleteOn
          delete e.chosenAt
          delete e.chosenWhy
        }
        e.status = 'reviewed'
        delete e.missedBy
        // Its job has ended (a review after the end, or the reviewer's): delete-now goes on the waiting list at once.
        const jobEnded = !entryJobs(e).some((j) => ask.jobOpen(j))
        if (jobEnded && (e.retention === 'delete-now' || isExpired(e, now)) && !rootWhy(e, ask)) chooseForDeletion(e, now, who.role === 'reviewer' ? 'The clean-up reviewer marked it to delete' : 'Marked to delete', ask.waitDays)
        out.push({ path: e.path, ok: true, retention: e.retention, ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}), ...(e.deleteOn ? { deleteOn: e.deleteOn } : {}) })
      }
      if (ask.done && me) me.reviewedAt = now
      return out
    },
    o
  )
}

// A helper's own addition: something its job made that the automatic capture missed (a file a script wrote elsewhere
// in the project, a folder in the work folder). It must be there.
export function addEntry(root: string, who: Who, it: { path: string; purpose?: string }, o: UpdateOptions & { env?: Env } = {}): RegisterEntry | string {
  const abs = path.resolve(root, it.path)
  let st: fs.Stats
  try {
    st = fs.lstatSync(abs)
  } catch {
    return `${it.path} is not there.`
  }
  if (st.isSymbolicLink()) return `${it.path} is a link: the register never follows or lists links.`
  const e = noteMade(root, { abs, kind: st.isDirectory() ? 'dir' : 'file', via: 'mcp', created: true, job: who.job, ...(who.by ? { by: who.by } : {}), ...(who.worker ? { worker: who.worker } : {}), ...(it.purpose ? { purpose: it.purpose } : {}), ...(st.isFile() ? { bytes: st.size } : {}) }, o)
  return e ?? `${it.path} is not a place the register keeps (the project folder itself, git's or the register's own files, or outside the project and its work folder).`
}

// ---- The waiting list: Keep and Undo ----

// Keep: off the waiting list, kept for good. Undo: off the waiting list and back to "not reviewed" (next week's card
// asks again). Only an entry that is on the waiting list.
export function takeOffWaitingList(root: string, key: string, how: 'keep' | 'undo', by: string, o: UpdateOptions & { env?: Env } = {}): RegisterEntry | null {
  return updateRegister(
    root,
    (reg, now) => {
      const e = reg.entries[fold(key)]
      if (!e || e.status !== 'waiting-delete') return null
      delete e.deleteOn
      delete e.chosenAt
      delete e.chosenWhy
      if (how === 'keep') {
        e.retention = 'keep-for-good'
        e.status = 'reviewed'
        delete e.expiresAt
      } else {
        e.retention = 'unreviewed'
        e.status = 'not-reviewed'
        delete e.expiresAt
      }
      e.reviewedAt = now
      e.reviewedBy = by
      return e
    },
    o
  )
}

// ---- The daily sweep (no deleting: that is Disk clean-up's delete path, given `due`) ----

export interface SweepAsk extends RootAsk {
  settings: RegisterSettings
  // Evani.App knows the job (running, paused, ended): null when it has never heard of it (gone).
  jobKnown?(job: string): boolean
  exists?(abs: string): boolean
  env?: Env
}
export interface SweepResult {
  quiet: string[] // jobs counted as ended for going quiet past the heartbeat timeout
  gone: number // entries that were no longer there
  waiting: number // entries put on the waiting list
  sorted: number // entries nobody sorted that the rules gave a class (rulesReview: ttlDays after their job ended)
  due: RegisterEntry[] // on the waiting list past its days: what Disk clean-up's delete path may take
  counts: RegisterCounts
}

export function sweepRegister(root: string, ask: SweepAsk, o: UpdateOptions = {}): SweepResult {
  const exists = ask.exists ?? ((abs: string) => fs.existsSync(abs))
  const quietAfter = ask.settings.heartbeatHours * 3_600_000
  const result = updateRegister(
    root,
    (reg, now) => {
      const r: Omit<SweepResult, 'counts' | 'due' | 'sorted'> = { quiet: [], gone: 0, waiting: 0 }
      for (const e of Object.entries(reg.entries)) {
        const abs = absOf(root, e[1].path, ask.env)
        if (abs && !exists(abs)) {
          tombstone(reg, e[1], 'Gone by itself (not deleted by Evani.App)', 'gone', now)
          delete reg.entries[e[0]]
          r.gone++
        }
      }
      reg.sweepAt = now
      return r
    },
    o
  )
  // Jobs that went quiet: closed one at a time through the same end step.
  const reg = readRegister(root)
  const now = (o.now ?? Date.now)()
  for (const job of Object.values(reg.jobs)) {
    if (job.closedAt || ask.jobOpen(job.id)) continue
    if (now - job.beatAt <= quietAfter) continue
    const known = ask.jobKnown?.(job.id)
    closeJob(root, job.id, known === false ? 'gone' : 'quiet', { jobOpen: ask.jobOpen, waitDays: ask.settings.waitDays }, o)
    result.quiet.push(job.id)
  }
  // What nobody sorted, once its job has ended, is given its class by the rules (no card, no reviewer: rulesReview),
  // then what was chosen for deletion or ran out goes on the waiting list.
  const { waiting, sorted } = updateRegister(
    root,
    (reg2, t) => {
      const sortedNow = rulesReview(reg2, t, ask)
      let n = 0
      for (const e of toWaitingList(reg2, t, ask)) {
        chooseForDeletion(e, t, e.retention === 'delete-now' ? 'Marked to delete' : 'Its keep ran out', ask.settings.waitDays)
        n++
      }
      return { waiting: n, sorted: sortedNow }
    },
    o
  )
  const after = readRegister(root)
  return { ...result, waiting, sorted, due: dueForDeletion(after, now, ask), counts: countsOf(after, now) }
}

// After Disk clean-up's delete path removed things: their tombstone rows, and they come off the register. Called only
// by that path, with what it really removed.
export function recordDeleted(root: string, removed: readonly { key: string; bytes?: number; reason: string }[], o: UpdateOptions = {}): number {
  return updateRegister(
    root,
    (reg, now) => {
      let n = 0
      for (const r of removed) {
        const k = fold(r.key)
        const e = reg.entries[k]
        if (!e) continue
        tombstone(reg, { ...e, ...(r.bytes !== undefined ? { bytes: r.bytes } : {}) }, r.reason, 'deleted', now)
        delete reg.entries[k]
        n++
      }
      if (reg.deleting) {
        const gone = new Set(removed.map((r) => fold(r.key)))
        reg.deleting = reg.deleting.filter((d) => !gone.has(fold(d.path)))
        if (!reg.deleting.length) delete reg.deleting
      }
      return n
    },
    o
  )
}

// ---- Looking ----

export interface ListFilter {
  job?: string
  status?: string
  overdue?: boolean
  limit?: number
  offset?: number
}

export function listEntries(root: string, f: ListFilter = {}): { total: number; entries: RegisterEntry[] } {
  const reg = readRegister(root)
  let all = Object.values(reg.entries)
  if (f.job) all = all.filter((e) => entryJobs(e).includes(f.job!) || (e.carriedFrom ?? []).includes(f.job!))
  if (f.status) all = all.filter((e) => e.status === f.status)
  if (f.overdue) all = all.filter((e) => !e.tracked && (e.status === 'missed-review' || e.status === 'not-reviewed'))
  all.sort((a, b) => a.createdAt - b.createdAt || a.path.localeCompare(b.path))
  const offset = Math.max(0, f.offset ?? 0)
  const limit = Math.min(500, Math.max(1, f.limit ?? 100))
  return { total: all.length, entries: all.slice(offset, offset + limit) }
}

export { entryJobs }
