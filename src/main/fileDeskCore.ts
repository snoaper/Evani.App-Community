// The shared file record (Stage 5b, step C0: docs/refactor/stage5b-file-coordination.md 3, 4.1, 8, 12.2; spec
// docs/spec/files.md FILES-001 … FILES-009, FILES-050, FILES-051, FILES-060, FILES-062, FILES-101, FILES-105).
//
// One SQLite database for the whole app (<data>/files/registry.sqlite, node:sqlite as the mail archive uses, WAL),
// written only by the main process through this module, in transactions:
//   - a scope per shared folder (a git repository and its branch, or a plain folder), whoever's project uses it;
//   - per file: where it is now (revision, step 9a/9b … of a change still in progress, content hash, deleted,
//     a size-and-time stamp), and its CHANGE REGISTER (file_changes): one entry per change, never overwritten by
//     anyone else's change; a task's edits are the steps of one entry (file_steps) while it works, compacted into one
//     entry when it is done; another task's change, an outside edit or the task's end closes the open one;
//   - what each agent read (reads), kept apart from what it was told (cursors, C1), so a note never counts as a read;
//   - the tables later steps fill (fences, reservations, waiters, copies, submissions) exist already, empty.
//
// C0 only WATCHES: the step hooks (fileDeskHookCore.ts) report reads, edits and shell steps; this records them,
// registers changes made outside Evani.App (a hash check before a read is recorded, a scan after shell steps, on the
// folder watch and now and then), takes hand commits in (and marks in-place steps a commit took in, `landed_in`),
// compacts finished tasks' changes, tidies old entries (180 days and the newest 100 per file, never one a job that
// hasn't ended still needs) and rebuilds itself from git's history if the database is lost or damaged. It refuses
// nothing and adds nothing to any step. Electron-free; the clock, git and the job record's answers are handed in.
// Tests: tests/fileDesk.test.mjs, tests/fileDeskHooks.test.mjs.

import { DatabaseSync, type StatementSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { QUIT_SAVE_MS, type SaveThread, type SaveWrite } from './saveThreadCore'
import {
  IDLE_CLOSE_MS, KEEP_DAYS, KEEP_NEWEST, NO_JOB_HOLD_MS, OUTSIDE, OUTSIDE_RUN_MS, REBUILD_JUMP, WITH_FILES_MAX,
  CHANGES_PAGE, NOTICE_FILES_MAX, clip, samePlace, clipDiff, combinedSummary, copyLine, digestText, inPlaceLine, interfacesOf, mergeInterfaces, namesUsed, noticeText, parseTrailers, posLabel, summaryOf, taskKey,
  JOB_FILES_MAX, VIEW_FILES_MAX, viewWho,
  type ChangeEntry, type FileDeskView, type Holder, type JobFiles, type KnownFrom, type NoticeFile, type Numbers, type Position, type SinceItem, type StaleRefusal, type StepEntry, type StepKind, type ViewCopy, type ViewFile, type Who
} from '../shared/fileDesk'
import { blobId, diskStates, gitConverts, looseBlob, nodeGit, parseLsFiles, quickDiff, parseRaw, parseStatus, sha256, splitDiff, stampOf, takeText, textBudget, type DiskState, type GitRunner, type HunkFacts } from './fileDeskGitCore'
import { createReservations, type Decision, type ReserveEvent, type Reservations } from './fileDeskReserveCore'
import { createAcceptance, type AcceptEvent, type Acceptance, type SubmitInput, type SubmitOutcome } from './fileDeskAcceptCore'
import { createCopies, type CopiesDesk, type CopyEvent, type CopyRow, type TaskEnding } from './fileDeskCopiesCore'

// 2 (C1): the notice clock (scopes.tick, file_changes.open_tick / close_tick) and what each agent was told up to
// (cursors.cs), added to a C0 record in place (columns only: nothing is rewritten).
// 3 (C2): reservations and their queue name their holder (role, engine, task title), the run of Evani.App that granted
// them (boot), and whether a waiter asked to wait and for which files (auto, wants); columns only, added in place.
// 4 (C4): a change's own line from its task (file_changes.own_note, used when it is compacted), and a submission's
// commits and project (submissions.old_commit, new_commit, project); columns only, added in place.
// 5 (C5): a copy made by Evani.App: its project, label, newest commit, links, why it is kept, size, times and the last
// automatic submission (copies.project … submitted); columns only, added in place.
export const SCHEMA = 5
const DAY = 24 * 3600_000
const SHELL_OPEN_MS = 10 * 60_000 // a shell step with no end (OpenAI runs report none) counts this long
const EDIT_GRACE_MS = 5_000 // an edit's file stays its own this long after its step ended (a scan racing the hook)
const EDIT_OPEN_MS = 2 * 60_000 // an edit whose "after" never came (refused by a later check) stops counting after this long
const FOLDER_WALK_MAX = 20_000 // a plain folder is walked at most this far
const SYNC_HASH_MAX = 8 * 1024 * 1024 // a pre-edit check hashes a file in the step only up to this size
const QUICK_SKIP = /^(\.git|\.evani|node_modules)(\/|$)|(^|\/)\.git(\/|$)/
const BIG_LOOK = 500 // a look at this many files or more is noted while it runs (the start-up guard, looks-running.json)
const LOOK_HOLD_MS = 6 * 3600_000 // a folder whose look closed Evani.App is set aside this long
const IGNORE_BATCH = 2000 // files per `git check-ignore --stdin`
const KEEP_FROM_DISK = 200 // a look reads at most this many more files from disk to keep their copies (files_diff)

export interface DeskDeps {
  dbFile: string
  now?: () => number
  log?: (line: string) => void
  git?: GitRunner
  // The job record's answers (S0): has this job or task ended? null when it doesn't know.
  jobEnded?: (jobId: string) => boolean | null
  taskEnded?: (taskId: string) => boolean | null
  excluded?: (abs: string) => boolean // Collaborate's shared folders: never in the record (FILES-062)
  moving?: (root: string) => (() => void) | null // the join's git move as one save for the safe point before Evani.App closes
  onFault?: (why: string) => void // the database can't write: the switch trips (FILES-101)
  keepDays?: number
  keepNewest?: number
  busyMs?: number
  platform?: string
  faultPoint?: (where: string) => void // tests: a crash in the middle of a transaction
  // Where the write-ahead log's checkpoints run (walCheckpointCore.ts: a thread of their own). None: on this thread.
  checkpointer?: { request(): void; close(): Promise<void> | void }
  checkpointMs?: number // how often a checkpoint may run after writes (default CHECKPOINT_MS; tests)
  // The app saves recovery markers off-thread; direct core callers may keep synchronous test saves.
  looksWriter?: SaveThread
  // C1: keep each recorded step's new text (privately, up to 1 MB, tidied with the register) so files_diff can show
  // any change; read live (the files.notices switch: not while it is off).
  keepContent?: () => boolean
  // C2 (reservations): this run of Evani.App (a reservation granted in another run belongs to an agent that is no
  // longer running), whether an agent still runs (the S0 record's agent.ended: false once it ended; null unknown),
  // a reservation granted or ended (the job's timeline), and a helper's wait for a file beginning or ending (S1).
  boot?: string
  agentRunning?: (agent: string) => boolean | null
  reserveEvent?: (e: ReserveEvent) => void
  waitChanged?: (agents: readonly string[]) => void
  // C4 (guarded acceptance): a submission received, accepted or sent back (the job's timeline); the shadow's log line
  // for a hand merge compared with what the desk would have decided; whether hand merges are compared now (files.accept
  // not off); J9·T1 for words written without a call (start-up recovery, a busy main folder).
  acceptEvent?: (e: AcceptEvent) => void
  acceptShadow?: (line: Record<string, unknown>) => void
  judgeMerges?: () => boolean
  numbers?: (projectId: string) => Numbers
  // C5 (copies made by Evani.App): Evani.App's own work folder for a main folder (scripts/devWork.mjs's rule; copies go
  // in <it>/copies), how a task ended (null: not ended or not known), whether a job was archived (its copy's branch then
  // goes, if merged), a task's report for its automatic submission, a sent-back automatic submission told to the task's
  // helper, a copy's events (the timeline), the shadow's log line, and (tests) the disk's free space and the limits.
  workRoot?: (mainRoot: string) => string
  reserveWorkspace?: import('./fileDeskCopiesCore').CopiesCtx['reserveWorkspace']
  taskEnding?: (taskId: string, copy: CopyRow) => TaskEnding | null
  jobArchived?: (jobId: string) => boolean | null
  // The owner let go of a stopped or failed task's work (he archived its thread himself, or marked it resolved): only
  // then is its copy tidied. Not given, or null: it is kept.
  copyLetGo?: (taskId: string, copy: CopyRow) => boolean | null
  // Is the task's thread paused or on hold (diskJobsCore.ts threadHeld)? Then its copy stays even when its task ended
  // with a report. Null: its thread can't be found (it stays too). Not given: not asked.
  copyOnHold?: (taskId: string, copy: CopyRow) => boolean | null
  copyProtection?: (copy: CopyRow, root: string) => string | null
  copyReport?: (row: CopyRow) => { summary: string; effects?: string } | null
  copySendBack?: (row: CopyRow, text: string) => void
  copyEvent?: (e: CopyEvent) => void
  copyShadow?: (line: Record<string, unknown>) => void
  freeBytes?: (dir: string) => { free: number; total: number } | null
  copyLimits?: { perFolder?: number; total?: number; freeMin?: number; freeShare?: number }
  // Test hook: Disk clean-up's switch for removing by itself (default DISK_NEW_REMOVAL_READY in shared/diskRetention.ts).
  // While off, a finished copy is kept instead of tidied (fileDeskCopiesCore.ts).
  removalReady?: boolean
  // C6 (the owner's view): the record changed (any transaction written). Called after the commit, never inside it: the
  // wiring only notes it and looks again a moment later (fileDeskViewCore.ts), so a step never waits for a screen.
  changed?: () => void
  // The record's check on opening (PRAGMA quick_check reads the whole file). 'open' (the default): checked here, before
  // the record is used, as always. 'later': the wiring has it checked off the main thread (checkRecordOffThread) and
  // reopens with 'open' if that finds damage, so the set-aside-and-rebuild below still happens. The check is the same.
  check?: 'open' | 'later'
}

// The record's check, off the main thread (freeze fix, Nov 2026): on the owner's PC the record is ~420 MB and its
// quick_check read all of it on the main thread at every start, 10–15 s from a cold disk (health logs: openDb,
// 9 stalls). The worker runs the very same check on its own connection and answers 'ok', what it found, or, when
// it couldn't look at all (busy, no worker), 'unknown' (nothing is concluded from that).
const DAMAGE_WORDS = /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database/i
const CHECK_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
let verdict
try {
  // No record yet: nothing to check (and the check never makes one).
  if (!require('node:fs').existsSync(workerData.file)) throw Object.assign(new Error('none'), { none: true })
  const { DatabaseSync } = require('node:sqlite')
  const d = new DatabaseSync(workerData.file)
  try {
    d.exec('PRAGMA busy_timeout=' + workerData.busyMs)
    const qc = d.prepare('PRAGMA quick_check').get()
    verdict = qc ? String(Object.values(qc)[0]) : 'ok'
  } finally {
    try { d.close() } catch {}
  }
} catch (e) {
  const msg = String((e && e.message) || e)
  if (e && e.none) verdict = 'ok'
  else verdict = ${DAMAGE_WORDS}.test(msg) ? msg : 'unknown: ' + msg
}
parentPort.postMessage(verdict)
`
export function checkRecordOffThread(dbFile: string, busyMs = 5000): Promise<string> {
  return new Promise((resolve) => {
    let done = false
    const end = (v: string) => { if (!done) { done = true; resolve(v) } }
    try {
      const w = new Worker(CHECK_WORKER, { eval: true, workerData: { file: dbFile, busyMs: Math.max(0, busyMs) } })
      w.once('message', (v) => end(String(v)))
      w.once('error', (e) => end(`unknown: ${String((e as Error)?.message ?? e)}`))
      w.once('exit', () => end('unknown: the check stopped'))
    } catch (e) {
      end(`unknown: ${String((e as Error)?.message ?? e)}`)
    }
  })
}
// What a check's answer means: the record is fine, damaged (set aside and rebuilt), or nothing can be concluded.
export const checkVerdict = (v: string): 'ok' | 'damaged' | 'unknown' => (v === 'ok' ? 'ok' : v.startsWith('unknown') ? 'unknown' : 'damaged')

// C3 (design 7.6): an in-place edit's check against the version its agent has. ok: its copy is current (`fresh`), the
// file's bytes are what it has although changes came and went (`same`), or the record holds no version of it (`new`).
export type StaleCheck = { ok: true; why: 'fresh' | 'same' | 'new' } | ({ ok: false } & Omit<StaleRefusal, 'path'>)

export interface ScopeInfo { id: number; key: string; root: string; branch: string; kind: 'git' | 'folder'; snapshot: string | null; seq: number; importedAt: number; importCommit: string | null; converting: boolean; rebuiltAt: number | null }
export interface FileInfo { path: string; rev: number; step: number; pos: string; hash: string | null; deleted: boolean; stamp: string | null; keptFrom: number; dirty: boolean; newest: ChangeEntry | null }

export interface StepInput {
  who: Who
  kind: StepKind
  hash: string | null
  deleted?: boolean
  stamp?: string | null
  summary: string
  interfaces?: readonly string[]
  commit?: string | null
  at?: number
  seq?: number // join a change set already made (several files of one commit or one scan)
}

type Row = Record<string, any>

// Order by the existing (scope, path) primary key. Finish each statement
// before yielding so other work can use the database between pages. Include
// deletion markers in the cursor so a long deleted range is bounded too.
export async function recordedFolderPaths(q: (sql: string) => StatementSync, scope: number, closed: () => boolean): Promise<Set<string> | null> {
  const paths = new Set<string>()
  const page = q('SELECT path, deleted FROM files WHERE scope = ? AND path > ? ORDER BY path LIMIT ?')
  const limit = 512
  let after = ''
  while (!closed()) {
    const rows = page.all(scope, after, limit) as Row[]
    for (const row of rows) if (!row.deleted) paths.add(String(row.path))
    if (rows.length < limit) return paths
    after = String(rows[rows.length - 1].path)
    await yieldToMain()
  }
  return null
}

const json = (v: unknown): string => JSON.stringify(v ?? [])
const parse = <T>(s: unknown, d: T): T => {
  try {
    return s ? (JSON.parse(String(s)) as T) : d
  } catch {
    return d
  }
}
type SqlValue = string | number | bigint | null | Uint8Array
const nul = (v: unknown): SqlValue => (v === undefined ? null : (v as SqlValue))
const posix = (p: string): string => p.split(path.sep).join('/')

const TABLES = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS scopes(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, root TEXT NOT NULL, branch TEXT NOT NULL, kind TEXT NOT NULL,
  snapshot TEXT, seq INTEGER NOT NULL DEFAULT 0, imported_at INTEGER NOT NULL, import_commit TEXT, converting INTEGER NOT NULL DEFAULT 0, rebuilt_at INTEGER, tick INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS files(scope INTEGER NOT NULL, path TEXT NOT NULL, rev INTEGER NOT NULL, step INTEGER NOT NULL DEFAULT 0, hash TEXT,
  deleted INTEGER NOT NULL DEFAULT 0, stamp TEXT, kept_from INTEGER NOT NULL DEFAULT 1, dirty INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS changes(scope INTEGER NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, commit_id TEXT, parent TEXT,
  by_agent TEXT, by_role TEXT, job TEXT, task TEXT, project TEXT, submission TEXT, summary TEXT, effects TEXT, files INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL,
  PRIMARY KEY(scope, seq));
CREATE TABLE IF NOT EXISTS file_changes(scope INTEGER NOT NULL, path TEXT NOT NULL, rev INTEGER NOT NULL, state TEXT NOT NULL, outside INTEGER NOT NULL DEFAULT 0,
  placeholder INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, job TEXT, task TEXT, task_key TEXT NOT NULL, task_title TEXT, agents TEXT NOT NULL, by_role TEXT NOT NULL,
  engine TEXT, project TEXT, author TEXT, change_sets TEXT NOT NULL, commits TEXT NOT NULL, steps INTEGER NOT NULL, summary TEXT NOT NULL, interfaces TEXT NOT NULL,
  interfaces_more INTEGER NOT NULL DEFAULT 0, with_files TEXT NOT NULL DEFAULT '[]', from_hash TEXT, to_hash TEXT, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
  first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, closed_at INTEGER, landed_in TEXT, open_tick INTEGER NOT NULL DEFAULT 0, close_tick INTEGER, PRIMARY KEY(scope, path, rev));
CREATE INDEX IF NOT EXISTS file_changes_seq ON file_changes(scope, last_seq);
CREATE INDEX IF NOT EXISTS file_changes_first ON file_changes(scope, first_seq);
CREATE INDEX IF NOT EXISTS file_changes_open ON file_changes(state, task_key);
CREATE INDEX IF NOT EXISTS file_changes_age ON file_changes(state, last_at);
CREATE TABLE IF NOT EXISTS file_steps(scope INTEGER NOT NULL, path TEXT NOT NULL, rev INTEGER NOT NULL, step INTEGER NOT NULL, seq INTEGER NOT NULL, change_set TEXT NOT NULL,
  kind TEXT NOT NULL, by_agent TEXT NOT NULL, by_role TEXT NOT NULL, engine TEXT, project TEXT, job TEXT, task TEXT, commit_id TEXT, landed_in TEXT, summary TEXT NOT NULL,
  interfaces TEXT NOT NULL, from_hash TEXT, to_hash TEXT, deleted INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY(scope, path, rev, step));
CREATE INDEX IF NOT EXISTS file_steps_seq ON file_steps(scope, seq);
CREATE INDEX IF NOT EXISTS file_steps_hash ON file_steps(scope, path, to_hash);
CREATE TABLE IF NOT EXISTS fences(scope INTEGER NOT NULL, path TEXT NOT NULL, floor INTEGER NOT NULL, PRIMARY KEY(scope, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reservations(scope INTEGER NOT NULL, path TEXT NOT NULL, fence INTEGER NOT NULL, agent TEXT NOT NULL, job TEXT, task TEXT, project TEXT,
  read_rev INTEGER, read_step INTEGER, granted_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, ended_at INTEGER, ended_why TEXT,
  role TEXT, engine TEXT, title TEXT, boot TEXT, need_read INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, path, fence)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS waiters(scope INTEGER NOT NULL, path TEXT NOT NULL, agent TEXT NOT NULL, job TEXT, task TEXT, project TEXT, at INTEGER NOT NULL,
  role TEXT, engine TEXT, title TEXT, auto INTEGER NOT NULL DEFAULT 0, wants TEXT, boot TEXT, PRIMARY KEY(scope, path, agent)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reads(scope INTEGER NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL, rev INTEGER NOT NULL, step INTEGER NOT NULL, job TEXT, task TEXT, at INTEGER NOT NULL,
  PRIMARY KEY(scope, agent, path)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS reads_file ON reads(scope, path, rev);
CREATE TABLE IF NOT EXISTS cursors(scope INTEGER NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, cs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, agent)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS copies(scope INTEGER NOT NULL, task TEXT NOT NULL, job TEXT, agent TEXT, folder TEXT NOT NULL, branch TEXT NOT NULL, base_commit TEXT, base_seq INTEGER,
  state TEXT NOT NULL, made_at INTEGER NOT NULL, PRIMARY KEY(scope, task));
CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY, scope INTEGER NOT NULL, job TEXT, task TEXT, agent TEXT, head TEXT, base TEXT, manifest TEXT, state TEXT NOT NULL,
  outcome TEXT, at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`

// Schema 2 (C1): the notice clock. `tick` rises once when a change opens (its first step lands) and once when it is
// compacted, never for the steps in between, so a note tells another task's change once in progress and once done
// (design 4.3); cursors.seq holds the tick an agent was told up to, cursors.cs the change set it was then (C<n>).
const MIGRATE: readonly [string, string, string][] = [
  ['scopes', 'tick', 'INTEGER NOT NULL DEFAULT 0'],
  ['file_changes', 'open_tick', 'INTEGER NOT NULL DEFAULT 0'],
  ['file_changes', 'close_tick', 'INTEGER'],
  ['cursors', 'cs', 'INTEGER NOT NULL DEFAULT 0'],
  // Schema 3 (C2): who holds or waits for a file, and in which run of Evani.App.
  ['reservations', 'role', 'TEXT'],
  ['reservations', 'engine', 'TEXT'],
  ['reservations', 'title', 'TEXT'],
  ['reservations', 'boot', 'TEXT'],
  ['reservations', 'need_read', 'INTEGER NOT NULL DEFAULT 0'],
  ['waiters', 'role', 'TEXT'],
  ['waiters', 'engine', 'TEXT'],
  ['waiters', 'title', 'TEXT'],
  ['waiters', 'auto', 'INTEGER NOT NULL DEFAULT 0'],
  ['waiters', 'wants', 'TEXT'],
  ['waiters', 'boot', 'TEXT'],
  // Schema 4 (C4): the task's own line for a file (its submission's fileNotes), and an acceptance's two commits.
  ['file_changes', 'own_note', 'TEXT'],
  ['submissions', 'old_commit', 'TEXT'],
  ['submissions', 'new_commit', 'TEXT'],
  ['submissions', 'project', 'TEXT'],
  // Schema 5 (C5): copies made by Evani.App.
  ['copies', 'project', 'TEXT'],
  ['copies', 'label', 'TEXT'],
  ['copies', 'head', 'TEXT'],
  ['copies', 'links', "TEXT NOT NULL DEFAULT '[]'"],
  ['copies', 'why', 'TEXT'],
  ['copies', 'bytes', 'INTEGER NOT NULL DEFAULT 0'],
  ['copies', 'used_at', 'INTEGER'],
  ['copies', 'ended_at', 'INTEGER'],
  ['copies', 'removed_at', 'INTEGER'],
  ['copies', 'submitted', 'TEXT']
]
const INDEXES = `
CREATE INDEX IF NOT EXISTS reservations_state ON reservations(scope, state, path);
CREATE INDEX IF NOT EXISTS file_changes_open_tick ON file_changes(scope, open_tick);
CREATE INDEX IF NOT EXISTS file_changes_close_tick ON file_changes(scope, close_tick);
CREATE INDEX IF NOT EXISTS file_changes_task ON file_changes(task_key, scope);
CREATE INDEX IF NOT EXISTS reads_agent ON reads(agent, scope);
CREATE INDEX IF NOT EXISTS file_steps_agent ON file_steps(by_agent, scope);
`
const CHECKPOINT_MS = 10_000 // the write-ahead log is copied into the database file at most this often
const CONTENT_MAX = 1024 * 1024 // a step's text is kept for files_diff only up to this size (C1)
const ENDED_KEEP_MS = 7 * DAY // an ended reservation is kept this long (its holder's late work is refused meanwhile)
// This run of Evani.App (C2): a reservation granted in another run belongs to an agent that is no longer running.
const BOOT = `${process.pid}-${Math.floor(performance.timeOrigin)}`

// Shell steps are timed by the wall clock too (`wall*`), because files on disk carry wall-clock times.
interface ShellWindow { id: string; scope: number; who: Who; began: number; ended: number | null; wallBegan: number; wallEnded: number | null }
interface PendingEdit { id: string; scope: number; rel: string; who: Who; began: number; ended: number | null; done?: boolean; edit?: { old?: string; new?: string } }

export type FileDesk = ReturnType<typeof createFileDesk>

export function createFileDesk(deps: DeskDeps) {
  const now = deps.now ?? Date.now
  const git = deps.git ?? nodeGit()
  const log = deps.log ?? (() => {})
  const win = (deps.platform ?? process.platform) === 'win32'
  const keepDays = deps.keepDays ?? KEEP_DAYS
  const keepNewest = deps.keepNewest ?? KEEP_NEWEST
  const dir = path.dirname(deps.dbFile)
  const anchorsFile = path.join(dir, 'anchors.json')

  let db!: DatabaseSync
  let readOnly = false
  let why: string | null = null
  let faults = 0
  let closed = false
  // Checkpoints off the step path (C2: a grant writes in the step): SQLite's automatic one would fall on whichever
  // commit crossed its limit, now and then a step's; instead a passive one runs at most every CHECKPOINT_MS after writes.
  // Was once a second: a page written many times in a few seconds (the cursors, the reads, an index) was copied into
  // the database file each time; now once (disk-writes job, 7 Dec 2026). The log itself is written as before.
  let walDirty = false
  // With deps.checkpointer (the app: walCheckpointCore.ts) it runs on a thread of its own, never on this one.
  const walTimer = setInterval(() => {
    if (!walDirty || closed || readOnly || depth > 0 || soon) return
    walDirty = false
    if (deps.checkpointer) return deps.checkpointer.request()
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch { /* the next one */ }
  }, deps.checkpointMs ?? CHECKPOINT_MS)
  walTimer.unref?.()
  let damagedAside: string | null = null
  const stmts = new Map<string, StatementSync>()

  // ---- Opening: crash-safe, a newer schema left alone, a damaged file set aside and rebuilt from git ----

  function openDb(): void {
    fs.mkdirSync(dir, { recursive: true })
    const tryOpen = (): DatabaseSync => {
      const d = new DatabaseSync(deps.dbFile)
      let verdict: string
      try {
        d.exec(`PRAGMA busy_timeout=${Math.max(0, deps.busyMs ?? 5000)}; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0;`)
        // 'later': the wiring checks it off the main thread (checkRecordOffThread) and reopens with 'open' on damage.
        const qc = deps.check === 'later' ? undefined : (d.prepare('PRAGMA quick_check').get() as Row | undefined)
        verdict = qc ? String(Object.values(qc)[0]) : 'ok'
      } catch (e) {
        try { d.close() } catch { /* never opened */ } // closed first, so a damaged file can be set aside (Windows keeps open files)
        throw e
      }
      if (verdict !== 'ok') {
        d.close()
        throw Object.assign(new Error(`the file record failed its check (${clip(verdict, 80)})`), { damaged: true })
      }
      return d
    }
    try {
      db = tryOpen()
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      const damaged = (e as { damaged?: boolean }).damaged || DAMAGE_WORDS.test(msg)
      if (!damaged) throw e
      // Set aside (never deleted), then a fresh one: scopes come back from git with their anchors (rebuild).
      const aside = `${deps.dbFile}.damaged-${now()}`
      for (const ext of ['', '-wal', '-shm']) try { if (fs.existsSync(deps.dbFile + ext)) fs.renameSync(deps.dbFile + ext, aside + ext) } catch { /* best effort */ }
      damagedAside = aside
      log(`file record damaged (${clip(msg, 120)}); set aside as ${path.basename(aside)} and rebuilt from git`)
      db = tryOpen()
    }
    db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)')
    const v = Number((db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as Row | undefined)?.value ?? 0)
    if (v > SCHEMA) {
      readOnly = true
      why = `a newer version of Evani.App keeps this file record (schema ${v}); this one leaves it as it is`
      log(why)
      return
    }
    // C2: the reservation tables a C0 or C1 record made (empty: nothing wrote them before C2) are made again keyed
    // without a separate row id, so a reservation's write touches fewer pages on the step path. One with rows is kept.
    for (const table of ['fences', 'reservations', 'waiters']) {
      const def = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as Row | undefined
      if (def && !/WITHOUT ROWID/i.test(String(def.sql)) && !db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) db.exec(`DROP TABLE ${table}`)
    }
    db.exec(TABLES)
    // A record an earlier version made gains the later columns in place (C0's schema 1 → 2: C1's notice clock).
    for (const [table, column, decl] of MIGRATE) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name))
      if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
    }
    db.exec(INDEXES)
    db.prepare("INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA))
  }
  openDb()

  // ---- A look that closed Evani.App is never repeated straight away (crash reports 1d4a6c50 and 1853a107) ----
  // 21 Nov 2026: the laptop's main process closed at the file record's look at a full-size worktree, then twice more within
  // a minute of each start, at the start-up look at every folder (FIRST_MS in fileDesk.ts): the look that closed the app
  // was never finished, so every start repeated it. Now each big look (BIG_LOOK files or more, and every import) is noted
  // in <files>/looks-running.json before it starts and cleared when it ends. A look still noted from another run means that
  // run closed in the middle of it: the folder is set aside for LOOK_HOLD_MS (no look, no import; its changes aren't
  // recorded meanwhile, as for a folder the record doesn't know), said once in the log, then looked at again as usual.
  interface Look { root: string; files: number; boot: string; at: number }
  interface Held { root: string; files: number; until: number }
  const looksFile = path.join(dir, 'looks-running.json')
  const thisBoot = deps.boot ?? BOOT
  const looks: { running: Record<string, Look>; held: Record<string, Held> } = { running: {}, held: {} }
  let lastLooksWrite: SaveWrite | null = null
  let looksSaved = Promise.resolve(true)
  function writeLooks(retry = true): Promise<boolean> {
    try {
      if (deps.looksWriter) {
        const write = lastLooksWrite = deps.looksWriter.write(looksFile, JSON.stringify(looks), { durable: true })
        return looksSaved = write.done.then((result): boolean | Promise<boolean> => {
          if (result.ok) return true
          log(`file record: recovery marker save failed (${clip(result.error ?? 'unknown error', 120)})`)
          // A newer snapshot already includes all outstanding looks. Never put
          // an obsolete snapshot back after a clear or a different scope's save.
          if (lastLooksWrite !== write) return looksSaved
          return retry && !closed ? writeLooks(false) : false
        })
      }
      const tmp = `${looksFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(looks))
      fs.renameSync(tmp, looksFile)
    } catch (e) {
      log(`file record: recovery marker save failed (${clip(String(e), 120)})`)
      return looksSaved = Promise.resolve(false)
    }
    return looksSaved = Promise.resolve(true)
  }
  ;(() => {
    let saved: { running?: Record<string, Look>; held?: Record<string, Held> } = {}
    try { saved = JSON.parse(fs.readFileSync(looksFile, 'utf8')) ?? {} } catch { return }
    const at = now()
    for (const [key, h] of Object.entries(saved.held ?? {})) if (h && typeof h.until === 'number' && h.until > at) looks.held[key] = h
    for (const [key, l] of Object.entries(saved.running ?? {})) {
      if (!l || l.boot === thisBoot) continue
      const until = at + LOOK_HOLD_MS
      looks.held[key] = { root: String(l.root), files: Number(l.files) || 0, until }
      const what = Number(l.files) > 0 ? `its look at ${Number(l.files)} files there` : 'its first look at that folder'
      log(`file record: ${l.root} set aside until ${new Date(until).toISOString()}: Evani.App closed during ${what}, so that look isn't repeated straight away; changes there aren't recorded meanwhile`)
    }
    writeLooks()
  })()
  const heldLook = (key: string): boolean => {
    const h = looks.held[key]
    if (!h) return false
    if (h.until > now()) return true
    delete looks.held[key]
    writeLooks()
    return false
  }
  // Nested looks at one folder (a scan's refresh inside it) share one note; the last to end clears it.
  const lookDepth = new Map<string, number>()
  async function lookBegins(key: string, root: string, files: number): Promise<void> {
    const depth = lookDepth.get(key) ?? 0
    lookDepth.set(key, depth + 1)
    const cur = looks.running[key]
    if (depth > 0 && cur) {
      // Already noted: only a bigger count is worth a write (the log line then says how big the look was).
      if (files > cur.files && files >= BIG_LOOK) { cur.files = files; writeLooks() }
    } else {
      looks.running[key] = { root, files, boot: thisBoot, at: now() }
      writeLooks()
    }
    if (!await looksSaved) throw new Error('Could not save the recovery marker before scanning')
  }
  async function lookEnds(key: string): Promise<void> {
    const depth = (lookDepth.get(key) ?? 1) - 1
    if (depth > 0) { lookDepth.set(key, depth); return }
    lookDepth.delete(key)
    if (!looks.running[key]) return
    delete looks.running[key]
    await writeLooks()
  }

  const q = (sql: string): StatementSync => {
    let s = stmts.get(sql)
    if (!s) {
      s = db.prepare(sql)
      stmts.set(sql, s)
    }
    return s
  }

  let depth = 0
  // C6: after every commit, the owner's view hears the record changed (it only notes it; nothing runs in the step).
  const told = (): void => {
    try { deps.changed?.() } catch { /* the view never gets in the way */ }
  }
  // C2: reservations' own transactions (txSoon) are seen at once by every decision in this process and written just
  // after the step (the next tick), so the step never waits for the disk (C1's told marks follow the same rule). Any
  // other transaction writes them first; a crash in between loses at most that tick's reservations (the safe direction:
  // after a start every reservation from before is a hold anyway, and fencing numbers restart above the saved bound).
  let soon = false
  function commitSoon(): void {
    if (!soon) return
    soon = false
    try {
      db.exec('COMMIT')
      walDirty = true
      told()
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* already gone */ }
      fault(e, 'reservations')
    }
  }
  function txSoon<T>(fn: () => T): T {
    if (readOnly) throw new Error(why ?? 'read only')
    if (depth > 0) return fn() // inside a record transaction (a change cancelling a reservation): part of it
    if (!soon) {
      db.exec('BEGIN IMMEDIATE')
      soon = true
      setImmediate(commitSoon)
    }
    db.exec('SAVEPOINT reserve')
    depth++
    try {
      const r = fn()
      db.exec('RELEASE reserve')
      return r
    } catch (e) {
      try { db.exec('ROLLBACK TO reserve'); db.exec('RELEASE reserve') } catch { /* already gone */ }
      throw e
    } finally {
      depth--
    }
  }
  function tx<T>(fn: () => T): T {
    if (readOnly) throw new Error(why ?? 'read only')
    if (depth > 0) return fn()
    commitSoon() // reservations decided a moment ago are written first
    db.exec('BEGIN IMMEDIATE')
    depth++
    try {
      const r = fn()
      deps.faultPoint?.('before-commit')
      db.exec('COMMIT')
      walDirty = true
      told()
      return r
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* already gone */ }
      throw e
    } finally {
      depth--
    }
  }

  function fault(e: unknown, where: string): void {
    faults++
    const msg = `${where}: ${clip(String((e as Error)?.message ?? e), 200)}`
    log(`file record: ${msg}`)
    if (/SQLITE_(BUSY|LOCKED|FULL|IOERR|READONLY|CANTOPEN|CORRUPT)|database is locked|disk I\/O|readonly|no such table|not a database|malformed/i.test(msg)) deps.onFault?.(`the file record could not write (${msg})`)
  }

  // ---- Anchors: where each scope's record started, kept beside the database so a lost one is rebuilt from there ----

  // `fences` (C2): a bound above every fencing number ever given in that folder, saved a block ahead, so a lost or
  // rebuilt record starts its numbers above it (FILES-024).
  type Anchor = { root: string; branch: string; commit: string | null; at: number; fences?: number }
  function anchors(): Record<string, Anchor> {
    try {
      return JSON.parse(fs.readFileSync(anchorsFile, 'utf8'))
    } catch {
      return {}
    }
  }
  function writeAnchors(all: Record<string, Anchor>): void {
    const tmp = `${anchorsFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(all, null, 1))
    fs.renameSync(tmp, anchorsFile)
  }
  function setAnchor(key: string, a: Anchor): void {
    try {
      const all = anchors()
      if (all[key]?.commit && all[key].commit === a.commit) return
      // The first import's anchor is kept (history before it was never in the record); a saved fencing bound stays.
      all[key] = all[key]?.commit ? all[key] : { ...a, ...(all[key]?.fences ? { fences: all[key].fences } : {}) }
      writeAnchors(all)
    } catch (e) {
      log(`file record: anchors not saved (${clip(String(e), 120)})`)
    }
  }
  const fenceBound = (scope: number): number => {
    const row = scopeRow(scope)
    return row ? Number(anchors()[String(row.key)]?.fences ?? 0) : 0
  }
  function setFenceBound(scope: number, bound: number): void {
    const row = scopeRow(scope)
    if (!row) return
    try {
      const all = anchors()
      const key = String(row.key)
      const had = all[key]
      if (Number(had?.fences ?? 0) >= bound) return
      all[key] = had ? { ...had, fences: bound } : { root: String(row.root), branch: String(row.branch), commit: null, at: now(), fences: bound }
      writeAnchors(all)
    } catch (e) {
      log(`file record: fencing bound not saved (${clip(String(e), 120)})`)
    }
  }

  // ---- Rows ----

  const scopeRow = (id: number): Row | undefined => q('SELECT * FROM scopes WHERE id = ?').get(id) as Row | undefined
  const scopeInfo = (r: Row): ScopeInfo => ({ id: r.id, key: r.key, root: r.root, branch: r.branch, kind: r.kind, snapshot: r.snapshot ?? null, seq: r.seq, importedAt: r.imported_at, importCommit: r.import_commit ?? null, converting: !!r.converting, rebuiltAt: r.rebuilt_at ?? null })
  const fileRow = (scope: number, rel: string): Row | undefined => q('SELECT * FROM files WHERE scope = ? AND path = ?').get(scope, rel) as Row | undefined
  const entryRow = (scope: number, rel: string, rev: number): Row | undefined => q('SELECT * FROM file_changes WHERE scope = ? AND path = ? AND rev = ?').get(scope, rel, rev) as Row | undefined

  function entryOf(r: Row): ChangeEntry {
    return {
      path: r.path, rev: r.rev, state: r.state, outside: !!r.outside, placeholder: !!r.placeholder, kind: r.kind, job: r.job ?? null, task: r.task ?? null, taskTitle: r.task_title ?? null,
      agents: parse<string[]>(r.agents, []), role: r.by_role, engine: r.engine ?? null, project: r.project ?? null, author: r.author ?? null, changeSets: parse<string[]>(r.change_sets, []),
      commits: parse<string[]>(r.commits, []), steps: r.steps, summary: r.summary, interfaces: parse<string[]>(r.interfaces, []), interfacesMore: r.interfaces_more ?? 0,
      withFiles: parse<string[]>(r.with_files, []), fromHash: r.from_hash ?? null, toHash: r.to_hash ?? null, firstAt: r.first_at, lastAt: r.last_at, closedAt: r.closed_at ?? null, landedIn: r.landed_in ?? null,
      openTick: Number(r.open_tick ?? 0), closeTick: r.close_tick === null || r.close_tick === undefined ? null : Number(r.close_tick)
    }
  }
  function stepOf(r: Row): StepEntry {
    return {
      path: r.path, rev: r.rev, step: r.step, seq: r.seq, changeSet: r.change_set, kind: r.kind, agent: r.by_agent, role: r.by_role, engine: r.engine ?? null, job: r.job ?? null, task: r.task ?? null,
      commit: r.commit_id ?? null, landedIn: r.landed_in ?? null, summary: r.summary, interfaces: parse<string[]>(r.interfaces, []), fromHash: r.from_hash ?? null, toHash: r.to_hash ?? null, deleted: !!r.deleted, at: r.at
    }
  }

  // ---- Reservations (C2, design 5): Collaborate's lease desk on these tables (fileDeskReserveCore.ts) ----

  // Reads not in the record yet (the read hook's work is queued off the step path): the file's stamp when the agent got
  // it, so its first edit right after a read is never told to read first.
  // C3: with the version it read when the record already agreed with the disk then (`pos`).
  const recentReads = new Map<string, { stamp: string | null; at: number; pos?: Position }>()
  const readKey = (agent: string, abs: string): string => `${agent}|${win ? path.resolve(abs).toLowerCase() : path.resolve(abs)}`
  function knows(scope: number, rel: string, who: Who): boolean {
    const f = fileRow(scope, rel)
    if (!f || f.deleted) return true // a new file needs no read
    const r = q('SELECT rev, step FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scope, who.agent, rel) as Row | undefined
    const cur = { rev: Number(f.rev), step: Number(f.step) }
    if (r) {
      const e = Number(r.rev) === cur.rev ? entryRow(scope, rel, cur.rev) : undefined
      if (Number(r.rev) === cur.rev && samePlace({ rev: Number(r.rev), step: Number(r.step) }, cur, () => (e ? Number(e.steps) : null))) return true
    }
    // Its own change is the newest (its own last step counts as read).
    const last = q('SELECT by_agent FROM file_steps WHERE scope = ? AND path = ? AND rev = ? ORDER BY step DESC LIMIT 1').get(scope, rel, cur.rev) as Row | undefined
    if (last) { if (String(last.by_agent) === who.agent) return true }
    else {
      const e = entryRow(scope, rel, cur.rev)
      const agents = e && !e.outside ? parse<string[]>(e.agents, []) : []
      if (agents.length === 1 && agents[0] === who.agent) return true
    }
    // A read on its way into the record, of what the disk still holds.
    const row = scopeRow(scope)
    const rr = row ? recentReads.get(readKey(who.agent, path.join(String(row.root), rel))) : undefined
    if (rr?.stamp) {
      try { if (stampOf(fs.statSync(path.join(String(row!.root), rel))) === rr.stamp) return true } catch { /* gone */ }
    }
    return false
  }
  const readPos = (scope: number, agent: string, rel: string): Position | null => {
    const r = q('SELECT rev, step FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scope, agent, rel) as Row | undefined
    return r ? { rev: Number(r.rev), step: Number(r.step) } : null
  }
  const lastReadAt = (scope: number, agent: string, rel: string): number | null => {
    const r = q('SELECT at FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scope, agent, rel) as Row | undefined
    const row = scopeRow(scope)
    const rr = row ? recentReads.get(readKey(agent, path.join(String(row.root), rel))) : undefined
    const at = Math.max(Number(r?.at ?? 0), rr?.at ?? 0)
    return at || null
  }
  const reserve: Reservations = createReservations({
    q, tx: txSoon, now, boot: deps.boot ?? BOOT,
    agentRunning: deps.agentRunning, taskEnded: deps.taskEnded, jobEnded: deps.jobEnded,
    fenceAnchor: fenceBound, saveFenceAnchor: setFenceBound,
    fileHere: (scope, rel) => {
      const f = fileRow(scope, rel)
      return { exists: !!f, deleted: !!f?.deleted, pos: { rev: Number(f?.rev ?? 0), step: Number(f?.step ?? 0) } }
    },
    knows, readPos, lastReadAt,
    event: deps.reserveEvent, waitChanged: deps.waitChanged, log
  })
  // At start-up: reservations from an earlier run of Evani.App become holds for their tasks (FILES-104).
  if (!readOnly) try { reserve.sweepAll() } catch (e) { fault(e, 'reservations') }

  // ---- The notice clock and what each agent was told (C1, design 4.3) ----

  // Inside the change's own transaction, so a rolled-back change takes its tick with it.
  const bumpTick = (scope: number): number => Number((q('UPDATE scopes SET tick = tick + 1 WHERE id = ? RETURNING tick').get(scope) as Row).tick)
  // The scopes an agent has read in or changed something in (where a note can be due), in memory; filled from the
  // record the first time an agent is asked about after a start.
  const interests = new Map<string, Set<number>>()
  const interestLoaded = new Set<string>()
  function interest(agent: string): Set<number> {
    let s = interests.get(agent)
    if (!s) {
      s = new Set()
      interests.set(agent, s)
      if (interests.size > 5000) for (const k of [...interests.keys()].slice(0, 2500)) { interests.delete(k); interestLoaded.delete(k) }
    }
    return s
  }
  function interestOf(agent: string, task: string | undefined): Set<number> {
    const s = interest(agent)
    if (!interestLoaded.has(agent) && !readOnly) {
      interestLoaded.add(agent)
      const key = task ? `task:${task}` : `agent:${agent}`
      for (const r of q('SELECT DISTINCT scope FROM reads WHERE agent = ? UNION SELECT DISTINCT scope FROM file_steps WHERE by_agent = ? UNION SELECT DISTINCT scope FROM file_changes WHERE task_key = ? UNION SELECT scope FROM cursors WHERE agent = ?').all(agent, agent, key, agent) as Row[]) s.add(Number(r.scope))
    }
    return s
  }
  // The names each agent's own changed lines use (design 4.3 "you use it": a plain word match), the newest 400, in
  // memory only (never saved, never file text).
  const usedBy = new Map<string, string[]>()
  function noteUsed(agent: string, words: readonly string[]): void {
    if (!words.length) return
    usedBy.set(agent, [...new Set([...words, ...(usedBy.get(agent) ?? [])])].slice(0, 400))
    if (usedBy.size > 2000) for (const k of [...usedBy.keys()].slice(0, 1000)) usedBy.delete(k)
  }
  // cursors: the tick each agent was told up to (and the change set it was then). Being told never touches reads.
  const toldCache = new Map<string, { tick: number; cs: number } | null>()
  // Cursor moves not yet written: a note's step is never held up by a write (the hook path stays read-only). They
  // are written together just after (writeTold), by flush() and at close; lost only in a crash, when the note is
  // given again (the safe direction: a repeat, never a miss).
  const toldPending = new Map<string, { scope: number; agent: string; tick: number; cs: number; at: number }>()
  let toldWrite: Promise<void> | null = null
  function writeTold(): void {
    if (!toldPending.size || closed || readOnly) return
    const all = [...toldPending.values()]
    toldPending.clear()
    try {
      tx(() => { for (const m of all) markToldTx(m.scope, m.agent, m.tick, m.cs, m.at) })
    } catch (e) {
      fault(e, 'told')
    }
  }
  function toldOf(scope: number, agent: string): { tick: number; cs: number } | null {
    const k = `${scope}|${agent}`
    if (toldCache.has(k)) return toldCache.get(k)!
    const p = toldPending.get(k)
    if (p) return { tick: p.tick, cs: p.cs }
    const r = q('SELECT seq, cs FROM cursors WHERE scope = ? AND agent = ?').get(scope, agent) as Row | undefined
    const v = r ? { tick: Number(r.seq), cs: Number(r.cs ?? 0) } : null
    if (toldCache.size > 20_000) toldCache.clear()
    toldCache.set(k, v)
    return v
  }
  function markToldTx(scope: number, agent: string, tick: number, cs: number, at: number): void {
    q(`INSERT INTO cursors(scope, agent, seq, at, cs) VALUES(?,?,?,?,?)
       ON CONFLICT(scope, agent) DO UPDATE SET seq = MAX(seq, excluded.seq), cs = MAX(cs, excluded.cs), at = excluded.at`).run(scope, agent, tick, at, cs)
    interest(agent).add(scope)
  }

  // ---- Change sets and steps: the register's one write path ----

  function newChangeSet(scope: number, c: { kind: string; who?: Who; commit?: string | null; parent?: string | null; summary?: string; at: number; seq?: number }): number {
    const cur = Number((q('SELECT seq FROM scopes WHERE id = ?').get(scope) as Row).seq)
    const seq = c.seq ?? cur + 1
    q('UPDATE scopes SET seq = ? WHERE id = ?').run(Math.max(cur, seq), scope)
    q('INSERT INTO changes(scope, seq, id, kind, commit_id, parent, by_agent, by_role, job, task, project, summary, at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      scope, seq, `C${seq}`, c.kind, nul(c.commit), nul(c.parent), nul(c.who?.agent), nul(c.who?.role), nul(c.who?.job), nul(c.who?.task), nul(c.who?.project), clip(c.summary ?? '', 200), c.at)
    return seq
  }

  const holds = (r: Row, at: number): boolean => {
    if (r.job) {
      const ended = deps.jobEnded?.(String(r.job)) ?? null
      if (ended === true) return false
      if (ended === false) return true
      return at - Number(r.at) < keepDays * DAY
    }
    return at - Number(r.at) < NO_JOB_HOLD_MS
  }

  // Does a job that hasn't ended know a position INSIDE this change (it read 9b of a change that ended at 9d)?
  function stepsNeeded(scope: number, rel: string, rev: number, steps: number, at: number): boolean {
    const rows = q('SELECT job, at FROM reads WHERE scope = ? AND path = ? AND rev = ? AND step > 0 AND step < ?').all(scope, rel, rev, steps) as Row[]
    return rows.some((r) => holds(r, at))
  }

  // Close (compact) one change: one entry with its combined summary, interfaces and files (design 3.6).
  function closeTx(scope: number, e: Row, at: number): void {
    if (e.state !== 'open') return
    const steps = q('SELECT summary, interfaces FROM file_steps WHERE scope = ? AND path = ? AND rev = ? ORDER BY step').all(scope, e.path, e.rev) as Row[]
    // C4: the task's own line for the file (its last submission's fileNotes), else its steps' summaries joined.
    const summary = steps.length ? combinedSummary(steps.map((s) => String(s.summary)), e.own_note ? String(e.own_note) : null) : e.own_note ? clip(e.own_note, 200) : String(e.summary)
    const ifs = steps.length ? mergeInterfaces(steps.map((s) => parse<string[]>(s.interfaces, []))) : { names: parse<string[]>(e.interfaces, []), more: e.interfaces_more ?? 0 }
    let withFiles: string[]
    if (e.task_key === 'outside') {
      withFiles = (q(`SELECT DISTINCT path FROM file_steps WHERE scope = ? AND path != ? AND seq IN (SELECT seq FROM file_steps WHERE scope = ? AND path = ? AND rev = ?) LIMIT ${WITH_FILES_MAX}`).all(scope, e.path, scope, e.path, e.rev) as Row[]).map((r) => String(r.path))
    } else if (String(e.task_key).startsWith('task:')) {
      withFiles = (q(`SELECT DISTINCT path FROM file_changes WHERE scope = ? AND task_key = ? AND path != ? ORDER BY first_seq LIMIT ${WITH_FILES_MAX}`).all(scope, e.task_key, e.path) as Row[]).map((r) => String(r.path))
    } else {
      withFiles = (q(`SELECT DISTINCT path FROM file_changes WHERE scope = ? AND task_key = ? AND path != ? AND last_at >= ? ORDER BY first_seq LIMIT ${WITH_FILES_MAX}`).all(scope, e.task_key, e.path, Number(e.first_at) - IDLE_CLOSE_MS) as Row[]).map((r) => String(r.path))
    }
    q("UPDATE file_changes SET state = 'closed', summary = ?, interfaces = ?, interfaces_more = ?, with_files = ?, closed_at = ?, steps = ?, close_tick = ? WHERE scope = ? AND path = ? AND rev = ?").run(
      summary, json(ifs.names), ifs.more, json(withFiles), at, Math.max(steps.length, Number(e.steps)), bumpTick(scope), scope, e.path, e.rev)
    q('UPDATE files SET step = 0 WHERE scope = ? AND path = ? AND rev = ?').run(scope, e.path, e.rev)
    if (!stepsNeeded(scope, e.path, e.rev, Number(e.steps), at)) q('DELETE FROM file_steps WHERE scope = ? AND path = ? AND rev = ?').run(scope, e.path, e.rev)
  }

  // One step of one file (design 3.6): the next step of this task's open change to the file, or the first step of a
  // new change (revision + 1). Someone else's change, an outside edit, or an outside run that went quiet closes the
  // open one first. Earlier entries are never touched.
  function recordTx(scope: number, rel: string, s: StepInput): { rev: number; step: number; seq: number } {
    const at = s.at ?? now()
    const f = fileRow(scope, rel)
    const key = taskKey(s.who)
    const outside = s.who.role === 'outside'
    let open = f && Number(f.step) > 0 ? entryRow(scope, rel, Number(f.rev)) : undefined
    if (open && open.state !== 'open') open = undefined
    let same = false
    if (open) {
      same = outside ? open.task_key === 'outside' && at - Number(open.last_at) <= OUTSIDE_RUN_MS : open.task_key === key
      if (!same) closeTx(scope, open, at)
    }
    const seq = s.seq ?? newChangeSet(scope, { kind: s.kind === 'commit' ? 'outside' : s.kind, who: s.who, commit: s.commit, summary: s.summary, at })
    const changeSet = `C${seq}`
    const rev = same ? Number(f!.rev) : Number(f?.rev ?? 0) + 1
    const step = same ? Number(f!.step) + 1 : 1
    const ifs = [...(s.interfaces ?? [])]
    const deleted = !!s.deleted
    if (!same) {
      q(`INSERT INTO file_changes(scope, path, rev, state, outside, placeholder, kind, job, task, task_key, task_title, agents, by_role, engine, project, author, change_sets, commits,
         steps, summary, interfaces, interfaces_more, with_files, from_hash, to_hash, first_at, last_at, first_seq, last_seq, open_tick) VALUES(?,?,?, 'open', ?, 0, ?,?,?,?,?,?,?,?,?,?,?,?, 0, ?, '[]', 0, '[]', ?,?,?,?,?,?,?)`).run(
        scope, rel, rev, outside ? 1 : 0, s.kind, nul(s.who.job), nul(s.who.task), key, nul(s.who.taskTitle), json([s.who.agent]), s.who.role, nul(s.who.engine), nul(s.who.project || null),
        nul(s.who.author), json([]), json([]), clip(s.summary, 200), nul(f?.hash ?? null), nul(s.hash), at, at, seq, seq, bumpTick(scope))
    }
    if (!outside) interest(s.who.agent).add(scope)
    q(`INSERT INTO file_steps(scope, path, rev, step, seq, change_set, kind, by_agent, by_role, engine, project, job, task, commit_id, summary, interfaces, from_hash, to_hash, deleted, at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      scope, rel, rev, step, seq, changeSet, s.kind, s.who.agent, s.who.role, nul(s.who.engine), nul(s.who.project || null), nul(s.who.job), nul(s.who.task), nul(s.commit), clip(s.summary, 200), json(ifs),
      nul(f?.hash ?? null), nul(s.hash), deleted ? 1 : 0, at)
    deps.faultPoint?.('step-written')
    const e = entryRow(scope, rel, rev)!
    const agents = parse<string[]>(e.agents, [])
    if (!agents.includes(s.who.agent)) agents.push(s.who.agent)
    const sets = parse<string[]>(e.change_sets, [])
    if (!sets.includes(changeSet)) sets.push(changeSet)
    const commits = parse<string[]>(e.commits, [])
    if (s.commit && !commits.includes(s.commit)) commits.push(s.commit)
    const merged = mergeInterfaces([parse<string[]>(e.interfaces, []), ifs])
    q(`UPDATE file_changes SET steps = ?, summary = ?, interfaces = ?, interfaces_more = ?, agents = ?, change_sets = ?, commits = ?, to_hash = ?, last_at = ?, last_seq = ?,
       author = COALESCE(?, author), task_title = COALESCE(task_title, ?) WHERE scope = ? AND path = ? AND rev = ?`).run(
      step, clip(s.summary, 200), json(merged.names), merged.more, json(agents), json(sets), json(commits), nul(s.hash), at, seq, nul(s.who.author), nul(s.who.taskTitle), scope, rel, rev)
    q(`INSERT INTO files(scope, path, rev, step, hash, deleted, stamp, kept_from, dirty) VALUES(?,?,?,?,?,?,?,?,1)
       ON CONFLICT(scope, path) DO UPDATE SET rev = excluded.rev, step = excluded.step, hash = excluded.hash, deleted = excluded.deleted, stamp = excluded.stamp, dirty = 1`).run(
      scope, rel, rev, step, nul(s.hash), deleted ? 1 : 0, nul(s.stamp ?? null), f ? Number(f.kept_from) : 1)
    q('UPDATE changes SET files = files + 1 WHERE scope = ? AND seq = ?').run(scope, seq)
    // C2: a change its holder didn't make (outside Evani.App, or a command another agent ran) cancels its reservation.
    if (outside || s.kind === 'shell' || s.kind === 'commit' || s.kind === 'outside') reserve.changedTx(scope, rel, s.who, s.kind, at)
    return { rev, step, seq }
  }

  // `pos` (C3): the version it read, when the file changed again before this was recorded; never moves a read back.
  function readTx(scope: number, rel: string, who: Who, at: number, pos?: Position): boolean {
    const f = fileRow(scope, rel)
    if (!f || f.deleted) return false
    interest(who.agent).add(scope)
    const p = pos ?? { rev: Number(f.rev), step: Number(f.step) }
    if (pos) {
      const had = q('SELECT rev, step FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scope, who.agent, rel) as Row | undefined
      if (had && !later(fullPos(scope, rel, pos), fullPos(scope, rel, { rev: Number(had.rev), step: Number(had.step) }))) return false
    }
    q(`INSERT INTO reads(scope, agent, path, rev, step, job, task, at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(scope, agent, path) DO UPDATE SET rev = excluded.rev, step = excluded.step, job = excluded.job, task = excluded.task, at = excluded.at`).run(
      scope, who.agent, rel, p.rev, p.step, nul(who.job), nul(who.task), at)
    return true
  }

  // Steps a commit took in (design 3.8): in-place, shell and outside steps without a commit, up to the one whose
  // content the commit holds; committing them adds no step and no revision. An outside run it took in is closed.
  function landedTx(scope: number, rel: string, commit: string, uptoSeq: number, at: number): void {
    q('UPDATE file_steps SET landed_in = ? WHERE scope = ? AND path = ? AND landed_in IS NULL AND commit_id IS NULL AND seq <= ?').run(commit, scope, rel, uptoSeq)
    q("UPDATE file_changes SET landed_in = ? WHERE scope = ? AND path = ? AND landed_in IS NULL AND kind IN ('in-place', 'shell', 'outside') AND first_seq <= ?").run(commit, scope, rel, uptoSeq)
    const f = fileRow(scope, rel)
    if (f && Number(f.step) > 0) {
      const e = entryRow(scope, rel, Number(f.rev))
      if (e && e.state === 'open' && e.task_key === 'outside') closeTx(scope, e, at)
    }
  }

  // ---- Scopes: a folder, not a project (FILES-060) ----

  interface Resolved { key: string; root: string; branch: string; kind: 'git' | 'folder' }
  const dirCache = new Map<string, { r: Resolved | null; at: number }>()
  // A repository's top folder → git's answer for it (resolveDir), so its other folders need no git call of their own.
  const rootCache = new Map<string, { r: Resolved; at: number }>()
  const rootAsks = new Map<string, Promise<{ root: string; branch: string } | null>>()
  // git's answer for a folder: its repository's top and branch, or null outside a repository.
  async function askGit(d: string): Promise<{ root: string; branch: string } | null> {
    const top = await git(d, ['rev-parse', '--show-toplevel'])
    if (top.code !== 0 || !top.stdout.trim()) return null
    const root = path.resolve(top.stdout.trim())
    const b = await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])
    return { root, branch: b.stdout.trim() || 'HEAD' }
  }
  const sameDir = (a: string, b: string): boolean => {
    const x = path.resolve(a).replace(/[\\/]+$/, '')
    const y = path.resolve(b).replace(/[\\/]+$/, '')
    return win ? x.toLowerCase() === y.toLowerCase() : x === y
  }
  // The nearest folder (this one or above) holding a `.git` (a folder, or a worktree's file); null inside a `.git` itself.
  const nearestGitTop = (d: string): string | null => {
    let a = path.resolve(d)
    if (a.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) return null
    for (;;) {
      try { if (fs.existsSync(path.join(a, '.git'))) return a } catch { return null }
      const up = path.dirname(a)
      if (up === a) return null
      a = up
    }
  }
  const canon = (p: string): string => {
    let real = p
    try { real = fs.realpathSync.native(p) } catch { /* not there yet */ }
    const s = posix(path.resolve(real)).replace(/\/+$/, '')
    return win ? s.toLowerCase() : s
  }
  const inside = (parent: string, child: string): boolean => {
    const rel = path.relative(path.resolve(parent), path.resolve(child))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  async function resolveDir(abs: string, homes: readonly string[]): Promise<Resolved | null> {
    let d = path.resolve(abs)
    try {
      if (!fs.statSync(d).isDirectory()) d = path.dirname(d)
    } catch {
      d = path.dirname(d)
      while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d)
    }
    const hit = dirCache.get(d)
    if (hit && now() - hit.at < 30_000) return hit.r
    // A folder inside a repository git already named (within the same 30 s): that answer, with no git call. Only when the
    // nearest folder holding a `.git` is that repository's own top, so a nested repository or submodule (its own `.git`)
    // is still asked. Two git calls a new folder cost 0.3-10 s on a busy Windows PC: 50 folders of a 10,000-file
    // repository held a look (and the file desk's speed tests) for minutes.
    const gitTop = nearestGitTop(d)
    const known = gitTop ? rootCache.get(gitTop) : undefined
    if (known && now() - known.at < 30_000 && (readOnly || !copies().isCopyRoot(known.r.root))) {
      dirCache.set(d, { r: known.r, at: known.at })
      return known.r
    }
    let r: Resolved | null = null
    // Folders of one repository looked up at the same moment (an agent's burst of steps) share one asking of git.
    let asked: { root: string; branch: string } | null = null
    if (gitTop) {
      let p = rootAsks.get(gitTop)
      if (!p) {
        p = askGit(d).finally(() => rootAsks.delete(gitTop))
        rootAsks.set(gitTop, p)
      }
      asked = await p
      if (asked && !sameDir(gitTop, asked.root)) asked = await askGit(d) // its `.git` isn't the repository's top: ask for this folder
    } else asked = await askGit(d)
    if (asked) {
      const { root, branch } = asked
      // C5: a copy made by Evani.App is never a folder record of its own: its files are the main version's (copyAt).
      if (!readOnly && copies().isCopyRoot(root)) return null
      r = { key: `${canon(root)}|${branch}`, root, branch, kind: 'git' }
      if (gitTop && sameDir(gitTop, root)) {
        if (rootCache.size > 500) rootCache.clear()
        rootCache.set(gitTop, { r, at: now() })
      }
    } else {
      const home = homes.map((h) => path.resolve(h)).filter((h) => inside(h, d)).sort((a, b) => b.length - a.length)[0]
      if (home) r = { key: `${canon(home)}|`, root: home, branch: '', kind: 'folder' }
    }
    if (dirCache.size > 5000) dirCache.clear()
    dirCache.set(d, { r, at: now() })
    return r
  }

  const relOf = (root: string, abs: string): string | null => {
    const rel = path.relative(root, path.resolve(abs))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    const p = posix(rel)
    return QUICK_SKIP.test(p) ? null : p
  }

  const scopeIdByKey = new Map<string, number>()
  const making = new Map<string, Promise<number>>()

  async function ensureScope(r: Resolved): Promise<number | null> {
    const known = scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id
    if (known) {
      scopeIdByKey.set(r.key, known)
      return known
    }
    if (readOnly || heldLook(r.key)) return null
    let p = making.get(r.key)
    if (!p) {
      const anchor = anchors()[r.key]
      // The first look at a folder (its import or rebuild) is always noted while it runs (looks-running.json).
      p = (async () => {
        try {
          await lookBegins(r.key, r.root, 0)
          if (closed) return 0
          return await (anchor && r.kind === 'git' ? rebuildScope(r, anchor.commit) : importScope(r))
        } finally {
          await lookEnds(r.key)
        }
      })().finally(() => making.delete(r.key))
      making.set(r.key, p)
    }
    const id = await p
    if (closed) return null
    scopeIdByKey.set(r.key, id)
    return id
  }

  // ---- Import (design 3.3): every tracked file at revision 1, as Evani.App first saw it ----

  async function trackedNow(root: string): Promise<{ head: string | null; ls: Map<string, string>; status: ReturnType<typeof parseStatus> }> {
    const head = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() || null
    const ls = parseLsFiles((await git(root, ['ls-files', '-s', '-z'])).stdout)
    const status = parseStatus((await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).stdout)
    return { head, ls, status }
  }

  async function walk(root: string): Promise<string[]> {
    const out: string[] = []
    const stack = ['']
    while (stack.length && out.length < FOLDER_WALK_MAX) {
      const rel = stack.pop()!
      let names: fs.Dirent[]
      try {
        names = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })
      } catch {
        continue
      }
      for (const n of names) {
        const r = rel ? `${rel}/${n.name}` : n.name
        if (QUICK_SKIP.test(r)) continue
        if (n.isDirectory()) stack.push(r)
        else if (n.isFile()) out.push(r)
        if (out.length >= FOLDER_WALK_MAX) break
      }
    }
    return out
  }

  const excluded = (root: string, rel: string): boolean => !!deps.excluded?.(path.join(root, rel))

  async function importScope(r: Resolved): Promise<number> {
    const at = now()
    let head: string | null = null
    let converting = false
    let states: Map<string, DiskState>
    let dirty = new Set<string>()
    if (r.kind === 'git') {
      const t = await trackedNow(r.root)
      head = t.head
      converting = await gitConverts(r.root, git)
      dirty = new Set(t.status.map((s) => s.path))
      const rels = [...new Set([...t.ls.keys(), ...t.status.filter((s) => s.untracked).map((s) => s.path)])].filter((rel) => !QUICK_SKIP.test(rel) && !excluded(r.root, rel))
      states = await diskStates(r.root, rels, converting ? 'git' : 'blob', git, { known: (rel) => (!converting && !dirty.has(rel) && t.ls.has(rel) ? { stamp: null, hash: t.ls.get(rel)! } : null), trust: true })
    } else {
      // A plain folder: stamps only now; a file is hashed the first time its stamp moves (it may hold gigabytes).
      const rels = (await walk(r.root)).filter((rel) => !excluded(r.root, rel))
      states = await diskStates(r.root, rels, 'sha256', git, { statOnly: true })
    }
    if (closed) throw new Error('closed')
    const id = tx(() => {
      q('INSERT INTO scopes(key, root, branch, kind, snapshot, seq, imported_at, import_commit, converting) VALUES(?,?,?,?,?,0,?,?,?)').run(r.key, r.root, r.branch, r.kind, nul(head), at, nul(head), converting ? 1 : 0)
      const sid = Number((q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row).id)
      newChangeSet(sid, { kind: 'import', commit: head, summary: `imported ${states.size} files`, at })
      const ins = q('INSERT OR IGNORE INTO files(scope, path, rev, step, hash, deleted, stamp, kept_from, dirty) VALUES(?,?,1,0,?,0,?,2,?)')
      for (const [rel, s] of states) if (!s.deleted && (s.hash || r.kind === 'folder')) ins.run(sid, rel, nul(s.hash), nul(s.stamp), dirty.has(rel) ? 1 : 0)
      q('UPDATE changes SET files = ? WHERE scope = ? AND seq = 1').run(states.size, sid)
      return sid
    })
    if (r.kind === 'git') setAnchor(r.key, { root: r.root, branch: r.branch, commit: head, at })
    log(`file record: ${r.kind === 'git' ? `repository ${r.root} (${r.branch})` : `folder ${r.root}`} imported, ${states.size} files`)
    return id
  }

  // ---- Who changed a file nobody reported: an edit in flight, a shell step, or outside Evani.App ----

  const shells = new Map<string, ShellWindow>()
  const edits = new Map<string, PendingEdit>()
  const editStarts = new Map<string, Promise<PendingEdit | null>>()
  const shellStarts = new Map<string, Promise<ShellWindow | null>>()

  function attribute(scope: number, rel: string, mtimeMs: number, at: number, exceptEdit?: string): { who: Who; kind: StepKind } {
    for (const e of edits.values()) if (e.id !== exceptEdit && e.scope === scope && e.rel === rel && !e.done && (e.ended !== null || at - e.began < EDIT_OPEN_MS)) return { who: e.who, kind: 'in-place' }
    let best: ShellWindow | null = null
    const wall = Date.now()
    for (const s of shells.values()) {
      if (s.scope !== scope) continue
      const end = s.wallEnded ?? Math.min(wall, s.wallBegan + SHELL_OPEN_MS)
      if (mtimeMs >= s.wallBegan - 1500 && mtimeMs <= end + 1500 && (!best || s.wallBegan > best.wallBegan)) best = s
    }
    return best ? { who: best.who, kind: 'shell' } : { who: OUTSIDE, kind: 'outside' }
  }

  // The names and line counts of changed files: one git call per 100 files (vs the index, or between two commits).
  async function hunkFacts(scope: ScopeInfo, rels: readonly string[], range?: [string, string]): Promise<Map<string, HunkFacts>> {
    const out = new Map<string, HunkFacts>()
    if (scope.kind !== 'git' || !rels.length) return out
    for (let i = 0; i < rels.length; i += 100) {
      const part = rels.slice(i, i + 100)
      const r = await git(scope.root, ['diff', '-U0', '--no-color', '--no-ext-diff', ...(range ?? []), '--', ...part])
      for (const [k, v] of splitDiff(r.stdout)) out.set(k, v)
    }
    return out
  }

  const kindOf = (s: ScopeInfo): 'blob' | 'git' | 'sha256' => (s.kind === 'folder' ? 'sha256' : s.converting ? 'git' : 'blob')
  const ignoredCache = new Map<string, boolean>()
  // Which of these files git ignores: one `git check-ignore --stdin` per IGNORE_BATCH files (it was one git per new file:
  // 2,000 new files held a look for minutes, crash report 1d4a6c50).
  async function ignoredMany(scope: ScopeInfo, rels: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>()
    const ask: string[] = []
    for (const rel of rels) {
      if (QUICK_SKIP.test(rel) || excluded(scope.root, rel)) out.add(rel)
      else if (scope.kind === 'git') {
        const hit = ignoredCache.get(`${scope.id}|${rel}`)
        if (hit === undefined) ask.push(rel)
        else if (hit) out.add(rel)
      }
    }
    for (let i = 0; i < ask.length; i += IGNORE_BATCH) {
      const part = ask.slice(i, i + IGNORE_BATCH).filter((r) => !r.includes('\0'))
      // Exit 0: some are ignored (listed), 1: none is, anything else: unknown (taken as not ignored, as before a check).
      const r = await git(scope.root, ['check-ignore', '-z', '--stdin'], { input: part.join('\0') + '\0' })
      const hits = r.code === 0 ? new Set(r.stdout.split('\0').filter(Boolean)) : new Set<string>()
      if (ignoredCache.size > 20_000) ignoredCache.clear()
      for (const rel of part) {
        const yes = hits.has(rel)
        if (r.code === 0 || r.code === 1) ignoredCache.set(`${scope.id}|${rel}`, yes)
        if (yes) out.add(rel)
      }
    }
    return out
  }
  const ignored = async (scope: ScopeInfo, rel: string): Promise<boolean> => (await ignoredMany(scope, [rel])).has(rel)

  // Compare files on disk with the record; record what changed (design 4.1, 8.1, 8.2).
  async function refresh(scopeId: number, rels: readonly string[] | Set<string>, o: { dirtyNow?: Set<string>; created?: Map<string, string | null> } = {}): Promise<number> {
    const row = scopeRow(scopeId)
    if (!row) return 0
    const scope = scopeInfo(row)
    const list: string[] = []
    let slice = performance.now()
    for (const rel of rels instanceof Set ? rels : new Set(rels)) {
      if (!QUICK_SKIP.test(rel) && !excluded(scope.root, rel)) list.push(rel)
      if (performance.now() - slice >= 8) {
        await yieldToMain()
        if (closed) return 0
        slice = performance.now()
      }
    }
    if (!list.length) return 0
    // A big look is noted before it starts and cleared when it ends: if Evani.App closes in the middle of it, the next
    // start sets this folder aside for a while instead of repeating the look that closed it (scanGuard below).
    const big = list.length >= BIG_LOOK
    try {
    if (big) await lookBegins(scope.key, scope.root, list.length)
    if (closed) return 0
    // One budget for the text this look keeps in memory (fileDeskGitCore.ts TEXT_BUDGET), whatever it finds.
    const budget = textBudget()
    const states = await diskStates(scope.root, list, kindOf(scope), git, {
      known: (rel) => {
        const f = fileRow(scopeId, rel)
        return f && !f.deleted ? { stamp: f.stamp ?? null, hash: f.hash ?? null } : null
      },
      wantText: (rel) => !fileRow(scopeId, rel),
      lazy: scope.kind === 'folder',
      budget
    })
    const at = now()
    let changed: { rel: string; s: DiskState; created: boolean }[] = []
    const touch: { rel: string; stamp: string | null }[] = []
    const fresh: string[] = []
    const dirtyNow = o.dirtyNow
    const flags = new Map<string, number>()
    slice = performance.now()
    for (const rel of list) {
      if (performance.now() - slice >= 8) {
        await yieldToMain()
        if (closed) return 0
        slice = performance.now()
      }
      const s = states.get(rel)
      const f = fileRow(scopeId, rel)
      if (dirtyNow && f && !!f.dirty !== dirtyNow.has(rel)) flags.set(rel, dirtyNow.has(rel) ? 1 : 0)
      if (!s) continue
      if (!f) {
        if (s.deleted || !s.hash) continue
        fresh.push(rel)
        changed.push({ rel, s, created: true })
      } else if (s.deleted) {
        if (!f.deleted) changed.push({ rel, s, created: false })
      } else if (f.deleted || (s.hash !== f.hash && !(s.hash === null && f.hash === null))) changed.push({ rel, s, created: !!f.deleted })
      else if (s.stamp !== f.stamp) touch.push({ rel, stamp: s.stamp })
    }
    const skip = fresh.length ? await ignoredMany(scope, fresh) : new Set<string>()
    if (skip.size) changed = changed.filter(({ rel }) => !skip.has(rel))
    // Recording a change sets dirty=1. A file absent from this Git status must finish clean.
    if (dirtyNow) for (const { rel } of changed) if (!dirtyNow.has(rel)) flags.set(rel, 0)
    // C1: each change's own names (its diff from the version the record held), not everything uncommitted in the file;
    // git's diff against its index only for the changes whose own diff can't be had (it was asked for every change first
    // and then mostly replaced: one git started per changed file for nothing).
    const facts = new Map<string, HunkFacts>()
    const texts = new Map<string, string>()
    if (deps.keepContent?.()) for (const c of changed) {
      if (c.s.deleted) continue
      let t = c.s.text
      if (t === null && budget.left > 0) try {
        const st = await fs.promises.stat(path.join(scope.root, c.rel))
        const bytes = st.size <= CONTENT_MAX && takeText(budget, st.size) ? await fs.promises.readFile(path.join(scope.root, c.rel)) : null
        t = bytes && !bytes.subarray(0, 8000).includes(0) ? bytes.toString('utf8') : null
      } catch { t = null }
      if (t === null) continue
      texts.set(c.rel, t)
      if (!c.created) {
        const own = await ownFacts(scope, c.rel, fileRow(scopeId, c.rel)?.hash ?? null, t)
        if (own) facts.set(c.rel, own)
      }
    }
    const rest = changed.filter((c) => !c.created && !c.s.deleted && !facts.has(c.rel)).map((c) => c.rel)
    if (rest.length) for (const [rel, f] of await hunkFacts(scope, rest)) facts.set(rel, f)
    if (closed) return 0
    if (!changed.length && !touch.length && !flags.size) return 0
    tx(() => {
      for (const t of touch) q('UPDATE files SET stamp = ? WHERE scope = ? AND path = ?').run(nul(t.stamp), scopeId, t.rel)
      // One change set per changer: an outside run's files together, each agent's (shell step, edit) together.
      const sets = new Map<string, number>()
      for (const c of changed) {
        const a = attribute(scopeId, c.rel, c.s.mtimeMs, at)
        const k = a.kind === 'outside' ? 'outside' : `${a.kind}|${a.who.agent}`
        const fact = facts.get(c.rel)
        const ifs = c.created ? interfacesOf((c.s.text ?? '').split('\n').map((l) => `+${l}`).join('\n')) : fact?.interfaces ?? []
        const by = a.who.task ? 'its task' : a.who.role === 'orchestrator' ? 'the orchestrator' : 'a helper'
        const summary = summaryOf({ kind: a.kind, created: c.created, deleted: c.s.deleted, interfaces: ifs, ...(fact ? { added: fact.added, removed: fact.removed } : {}), by })
        let seq = sets.get(k)
        if (seq === undefined) {
          seq = newChangeSet(scopeId, { kind: a.kind, who: a.who, summary, at })
          sets.set(k, seq)
        }
        recordTx(scopeId, c.rel, { who: a.who, kind: a.kind, hash: c.s.hash, deleted: c.s.deleted, stamp: c.s.stamp, summary, interfaces: ifs, seq, at })
      }
      if (flags.size) {
        const updateDirty = q('UPDATE files SET dirty = ? WHERE scope = ? AND path = ? AND dirty != ?')
        for (const [rel, dirty] of flags) updateDirty.run(dirty, scopeId, rel, dirty)
      }
    })
    // Kept copies for files_diff: the texts in hand, then at most KEEP_FROM_DISK more read one at a time (a step that made
    // thousands of files doesn't keep a copy of each from the main process).
    let fromDisk = 0
    for (const c of changed) if (!c.s.deleted) { const t = texts.get(c.rel) ?? c.s.text; if (t !== null) keepContent(c.s.hash, t); else if (fromDisk++ < KEEP_FROM_DISK) await keepFromDisk(scope.root, c.rel, c.s.hash) }
    return changed.length
    } finally {
      if (big) await lookEnds(scope.key)
    }
  }

  // Commits the branch gained without Evani.App (design 3.8, 8.2): each file a commit changed either took in steps the
  // record already has (landed_in), or is an outside change by that commit, with git's author.
  async function takeIn(scope: ScopeInfo, from: string | null, to: string): Promise<void> {
    if (!from) {
      tx(() => q('UPDATE scopes SET snapshot = ? WHERE id = ?').run(to, scope.id))
      return
    }
    const anc = await git(scope.root, ['merge-base', '--is-ancestor', from, to])
    let commits: { id: string; parent: string; author: string; subject: string; body: string; parents?: string[] }[] = []
    if (anc.code === 0) {
      const lr = await git(scope.root, ['log', '--first-parent', '--reverse', '--format=%x1e%H%x1f%P%x1f%an%x1f%s%x1f%B', `${from}..${to}`])
      let prev = from
      for (const rec of lr.stdout.split('\x1e')) {
        if (!rec.trim()) continue
        const [id, parents, author, subject, ...body] = rec.split('\x1f')
        commits.push({ id: id.trim(), parent: prev, author: author ?? '', subject: subject ?? '', body: body.join('\x1f'), parents: String(parents ?? '').trim().split(/\s+/).filter(Boolean) })
        prev = id.trim()
      }
      if (commits.length > 200) {
        const keep = commits.slice(-199)
        commits = [{ id: keep[0].parent, parent: from, author: 'several authors', subject: `${commits.length - 199} commits`, body: '' }, ...keep]
      }
    } else commits = [{ id: to, parent: from, author: 'git (the branch moved)', subject: 'the branch moved', body: '' }]
    for (const c of commits) {
      const raw = parseRaw((await git(scope.root, ['diff', '-z', '--raw', '--no-abbrev', '--no-renames', c.parent, c.id])).stdout).filter((x) => !QUICK_SKIP.test(x.path) && !excluded(scope.root, x.path))
      const facts = await hunkFacts(scope, raw.filter((x) => x.newBlob && x.oldBlob).map((x) => x.path), [c.parent, c.id])
      const trailers = parseTrailers(c.body)
      // C4's shadow (files.accept not off): a merge made by hand, compared with what the acceptance desk would have
      // decided for it (logged as names and counts), before the record takes it in.
      if ((c.parents?.length ?? 0) >= 2 && !trailers.submission && deps.judgeMerges?.()) await acceptance().judgeHandMerge(scope.id, c.id, c.parents![0], c.parents![1])
      if (closed) return
      tx(() => {
        const at = now()
        let seq: number | null = null
        for (const x of raw) {
          const f = fileRow(scope.id, x.path)
          if (!f && !x.newBlob) continue
          if (f && (x.newBlob ? !f.deleted && f.hash === x.newBlob : !!f.deleted)) {
            landedTx(scope.id, x.path, c.id, Number.MAX_SAFE_INTEGER, at)
            continue
          }
          const hit = x.newBlob ? (q('SELECT seq FROM file_steps WHERE scope = ? AND path = ? AND to_hash = ? AND landed_in IS NULL AND commit_id IS NULL ORDER BY seq DESC LIMIT 1').get(scope.id, x.path, x.newBlob) as Row | undefined) : undefined
          if (hit) {
            landedTx(scope.id, x.path, c.id, Number(hit.seq), at)
            continue
          }
          // An acceptance commit this record already holds (C4) is never counted twice.
          if (trailers.files.some((t) => t.path === x.path) && q('SELECT 1 FROM file_steps WHERE scope = ? AND path = ? AND commit_id = ?').get(scope.id, x.path, c.id)) continue
          const who: Who = { ...OUTSIDE, author: clip(c.author, 80) }
          const fact = facts.get(x.path)
          const summary = summaryOf({ kind: 'commit', created: !f || !!f.deleted, deleted: !x.newBlob, interfaces: fact?.interfaces ?? [], ...(fact ? { added: fact.added, removed: fact.removed } : {}) })
          seq ??= newChangeSet(scope.id, { kind: 'outside', who, commit: c.id, parent: c.parent, summary: c.subject, at })
          recordTx(scope.id, x.path, { who, kind: 'commit', hash: x.newBlob, deleted: !x.newBlob, stamp: null, summary, interfaces: fact?.interfaces ?? [], commit: c.id, seq, at })
          // A commit closes an outside run (design 3.6).
          const nf = fileRow(scope.id, x.path)!
          const e = entryRow(scope.id, x.path, Number(nf.rev))
          if (e && e.state === 'open') closeTx(scope.id, e, at)
        }
        q('UPDATE scopes SET snapshot = ? WHERE id = ?').run(c.id, scope.id)
      })
    }
    tx(() => q('UPDATE scopes SET snapshot = ? WHERE id = ?').run(to, scope.id))
  }

  async function scanNow(scopeId: number): Promise<number> {
    const row = scopeRow(scopeId)
    if (!row || readOnly) return 0
    const scope = scopeInfo(row)
    if (heldLook(scope.key)) return 0 // set aside: the last run closed during a look here (looks-running.json)
    // Every scan is noted while it runs (the commits it takes in, then its refresh): the start-up look at every folder
    // is what closed the laptop's app twice in a row.
    try {
      await lookBegins(scope.key, scope.root, 0)
      if (closed) return 0
      return await scanScope(scopeId, scope)
    } finally {
      await lookEnds(scope.key)
    }
  }
  async function scanScope(scopeId: number, scope: ScopeInfo): Promise<number> {
    if (scope.kind === 'git') {
      const head = (await git(scope.root, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() || null
      if (head && head !== scope.snapshot) await takeIn(scope, scope.snapshot, head)
      const st = await git(scope.root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])
      if (st.code !== 0) return 0
      const status = parseStatus(st.stdout)
      const dirtyNow = new Set<string>()
      for (const s of status) {
        dirtyNow.add(s.path)
        if (s.from) dirtyNow.add(s.from)
      }
      const prev = (q('SELECT path FROM files WHERE scope = ? AND dirty = 1').all(scopeId) as Row[]).map((r) => String(r.path))
      return refresh(scopeId, [...dirtyNow, ...prev], { dirtyNow })
    }
    const known = await recordedFolderPaths(q, scopeId, () => closed)
    if (!known || closed) return 0
    const disk = await walk(scope.root)
    if (closed) return 0
    for (const rel of disk) known.add(rel)
    return refresh(scopeId, known)
  }

  // ---- One queue per scope: every event of a scope in order, off the step path ----

  const queues = new Map<number, Promise<unknown>>()
  function enqueue<T>(scopeId: number, fn: () => Promise<T>, where: string): Promise<T | undefined> {
    const prev = queues.get(scopeId) ?? Promise.resolve()
    const next = prev.then(() => (closed ? undefined : fn())).catch((e) => {
      fault(e, where)
      return undefined
    })
    queues.set(scopeId, next)
    void next.finally(() => {
      if (queues.get(scopeId) === next) queues.delete(scopeId)
    })
    return next as Promise<T | undefined>
  }
  const pendingResolves = new Set<Promise<unknown>>()
  function track<T>(p: Promise<T>): Promise<T> {
    pendingResolves.add(p)
    void p.finally(() => pendingResolves.delete(p)).catch(() => {})
    return p
  }

  async function scopeAndRel(abs: string, homes: readonly string[]): Promise<{ scope: number; rel: string } | null> {
    if (deps.excluded?.(abs)) return null
    const r = await resolveDir(abs, homes)
    if (!r) return null
    const rel = relOf(r.root, abs)
    if (!rel) return null
    const scope = await ensureScope(r)
    return scope ? { scope, rel } : null
  }

  const scanTimers = new Map<number, NodeJS.Timeout>()
  function requestScan(scopeId: number, ms = 2000): void {
    if (closed || readOnly || scanTimers.has(scopeId)) return
    const t = setTimeout(() => {
      scanTimers.delete(scopeId)
      void enqueue(scopeId, () => scanNow(scopeId), 'scan')
    }, ms)
    t.unref?.()
    scanTimers.set(scopeId, t)
  }

  function prune(at: number): void {
    const wall = Date.now()
    for (const [id, s] of shells) if ((s.wallEnded ?? s.wallBegan + SHELL_OPEN_MS) + 60_000 < wall) shells.delete(id)
    for (const [id, e] of edits) if ((e.ended !== null && at - e.ended > EDIT_GRACE_MS * 4) || (e.ended === null && at - e.began > EDIT_OPEN_MS)) {
      edits.delete(id)
      editStarts.delete(id)
    }
  }

  // ---- Settling: compaction when a task ends (design 3.6), idle closes ----

  function settleNow(at = now()): number {
    if (readOnly) return 0
    const open = q("SELECT * FROM file_changes WHERE state = 'open'").all() as Row[]
    let n = 0
    if (!open.length) return 0
    tx(() => {
      for (const e of open) {
        const k = String(e.task_key)
        const done = k.startsWith('task:') ? deps.taskEnded?.(String(e.task)) === true : k === 'outside' ? at - Number(e.last_at) > OUTSIDE_RUN_MS : at - Number(e.last_at) > IDLE_CLOSE_MS
        if (done) {
          closeTx(Number(e.scope), e, at)
          n++
        }
      }
    })
    return n
  }

  // ---- Tidying (design 3.7): never what a job that hasn't ended still needs ----

  function tidyNow(at = now()): { steps: number; entries: number; changeSets: number; contents: number } {
    if (readOnly) return { steps: 0, entries: 0, changeSets: 0, contents: 0 }
    let steps = 0
    let entries = 0
    const kept = q("SELECT DISTINCT s.scope AS scope, s.path AS path, s.rev AS rev, c.steps AS steps FROM file_steps s JOIN file_changes c ON c.scope = s.scope AND c.path = s.path AND c.rev = s.rev WHERE c.state = 'closed'").all() as Row[]
    for (let i = 0; i < kept.length; i += 200) {
      tx(() => {
        for (const g of kept.slice(i, i + 200)) {
          if (stepsNeeded(g.scope, g.path, g.rev, g.steps, at)) continue
          steps += Number(q('DELETE FROM file_steps WHERE scope = ? AND path = ? AND rev = ?').run(g.scope, g.path, g.rev).changes)
        }
      })
    }
    const cutoff = at - keepDays * DAY
    const old = q("SELECT DISTINCT scope, path FROM file_changes WHERE state = 'closed' AND last_at < ?").all(cutoff) as Row[]
    for (let i = 0; i < old.length; i += 200) {
      tx(() => {
        for (const g of old.slice(i, i + 200)) {
          const newestFloor = Number((q('SELECT rev FROM file_changes WHERE scope = ? AND path = ? ORDER BY rev DESC LIMIT 1 OFFSET ?').get(g.scope, g.path, keepNewest - 1) as Row | undefined)?.rev ?? 0)
          if (!newestFloor) continue // fewer than the newest-N: all kept
          let floor = newestFloor
          // What a job that hasn't ended knew: its reads, and (C2) the read position of a reservation still held.
          const held = q("SELECT read_rev AS rev, read_step AS step, job, granted_at AS at FROM reservations WHERE scope = ? AND path = ? AND state IN ('live', 'task-hold') AND read_rev IS NOT NULL").all(g.scope, g.path) as Row[]
          for (const r of [...(q('SELECT rev, step, job, at FROM reads WHERE scope = ? AND path = ?').all(g.scope, g.path) as Row[]), ...held]) {
            if (!holds(r, at)) continue
            // A read at a step inside a change needs that change; at its last step (or the whole change), only what came after.
            const e = Number(r.step) > 0 ? entryRow(g.scope, g.path, Number(r.rev)) : undefined
            const inside = !!e && (e.state === 'open' || Number(r.step) < Number(e.steps))
            floor = Math.min(floor, inside ? Number(r.rev) : Number(r.rev) + 1)
          }
          const gone = q("SELECT rev FROM file_changes WHERE scope = ? AND path = ? AND state = 'closed' AND last_at < ? AND rev < ?").all(g.scope, g.path, cutoff, floor) as Row[]
          if (!gone.length) continue
          for (const r of gone) {
            q('DELETE FROM file_steps WHERE scope = ? AND path = ? AND rev = ?').run(g.scope, g.path, r.rev)
            q('DELETE FROM file_changes WHERE scope = ? AND path = ? AND rev = ?').run(g.scope, g.path, r.rev)
            entries++
          }
          q("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`tidied:${g.scope}`, new Date(at).toISOString())
          const min = Number((q('SELECT MIN(rev) AS m FROM file_changes WHERE scope = ? AND path = ?').get(g.scope, g.path) as Row | undefined)?.m ?? 0)
          const f = fileRow(g.scope, g.path)
          const keptFrom = min || Number(f?.rev ?? 0) + 1
          q('UPDATE files SET kept_from = MAX(kept_from, ?) WHERE scope = ? AND path = ?').run(keptFrom, g.scope, g.path)
        }
      })
    }
    const changeSets = tx(() => Number(q(`DELETE FROM changes WHERE kind != 'import'
      AND NOT EXISTS (SELECT 1 FROM file_steps s WHERE s.scope = changes.scope AND s.seq = changes.seq)
      AND NOT EXISTS (SELECT 1 FROM file_changes c WHERE c.scope = changes.scope AND changes.seq BETWEEN c.first_seq AND c.last_seq)`).run().changes))
    // C1's kept texts go with the steps and entries that named them (an hour's grace for one being written now).
    let contents = 0
    try {
      if (fs.existsSync(contentDir)) {
        const live = new Set<string>()
        for (const r of q('SELECT from_hash AS h FROM file_changes UNION SELECT to_hash FROM file_changes UNION SELECT from_hash FROM file_steps UNION SELECT to_hash FROM file_steps UNION SELECT hash FROM files').all() as Row[]) if (r.h) live.add(String(r.h))
        const wall = Date.now()
        for (const d of fs.readdirSync(contentDir)) {
          const sub = path.join(contentDir, d)
          for (const n of fs.readdirSync(sub)) {
            if (!n.endsWith('.gz') || live.has(n.slice(0, -3))) continue
            const f = path.join(sub, n)
            try {
              if (wall - fs.statSync(f).mtimeMs < 3600_000) continue
              fs.rmSync(f)
              contents++
            } catch { /* in use: next time */ }
          }
        }
      }
    } catch { /* the kept texts are a cache: never a fault */ }
    // C2: ended reservations go after a week (fencing numbers stay in `fences`, which never shrinks).
    tx(() => q("DELETE FROM reservations WHERE state = 'ended' AND ended_at < ?").run(at - ENDED_KEEP_MS))
    return { steps, entries, changeSets, contents }
  }

  // ---- Rebuild from git (design 3.3, 3.8): trailers give accepted steps exactly; gaps become placeholders;
  // anything git can't place jumps REBUILD_JUMP, so a revision number is never given twice ----

  async function rebuildScope(r: Resolved, anchor: string | null): Promise<number> {
    const at = now()
    const root = r.root
    const head = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() || null
    type Commit = { id: string; author: string; subject: string; body: string }
    const logOf = async (range: string): Promise<Commit[]> => {
      const out: Commit[] = []
      const lr = await git(root, ['log', '--first-parent', '--reverse', '--format=%x1e%H%x1f%an%x1f%s%x1f%B', range])
      for (const rec of lr.stdout.split('\x1e')) {
        if (!rec.trim()) continue
        const [cid, author, subject, ...body] = rec.split('\x1f')
        out.push({ id: cid.trim(), author: author ?? '', subject: subject ?? '', body: body.join('\x1f') })
      }
      return out
    }
    // The base: the anchor (where the record first started) when the branch still holds it; without one, the
    // parent of the first acceptance commit (C4's trailers); else HEAD, with nothing to replay.
    let base: string | null = null
    let replay: Commit[] = []
    const anchorOk = !!(anchor && head && (anchor === head || (await git(root, ['merge-base', '--is-ancestor', anchor, head])).code === 0))
    if (anchorOk) {
      base = anchor
      replay = anchor === head ? [] : await logOf(`${anchor}..${head}`)
    } else if (head) {
      const all = await logOf(head)
      const first = all.findIndex((c) => parseTrailers(c.body).changeSet)
      if (first >= 0) {
        base = first > 0 ? all[first - 1].id : null
        replay = all.slice(first)
      } else base = head
    }
    const converting = await gitConverts(root, git)
    const baseFiles = base ? parseLsFiles((await git(root, ['ls-tree', '-r', '-z', base])).stdout) : new Map<string, string>()
    // Per commit: what it changed, and its names.
    const diffs: { c: Commit; parent: string | null; raw: ReturnType<typeof parseRaw>; facts: Map<string, HunkFacts> }[] = []
    let prev = base
    for (const c of replay) {
      const p = prev ?? '4b825dc642cb6eb9a060e54bf8d69288fbee4904' // git's empty tree
      const raw = parseRaw((await git(root, ['diff', '-z', '--raw', '--no-abbrev', '--no-renames', p, c.id])).stdout).filter((x) => !QUICK_SKIP.test(x.path) && !excluded(root, x.path))
      const scope = { id: 0, key: r.key, root, branch: r.branch, kind: 'git', snapshot: null, seq: 0, importedAt: at, importCommit: base, converting, rebuiltAt: at } as ScopeInfo
      diffs.push({ c, parent: prev, raw, facts: await hunkFacts(scope, raw.filter((x) => x.newBlob && x.oldBlob).map((x) => x.path), [p, c.id]) })
      prev = c.id
    }
    const status = head ? parseStatus((await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).stdout) : []
    if (closed) throw new Error('closed')
    const when = new Date(at).toISOString().slice(0, 10)
    const id = tx(() => {
      const old = q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined
      if (old) for (const t of ['files', 'changes', 'file_changes', 'file_steps', 'fences', 'reservations', 'waiters', 'reads', 'cursors', 'copies']) q(`DELETE FROM ${t} WHERE scope = ?`).run(old.id)
      if (old) q('DELETE FROM scopes WHERE id = ?').run(old.id)
      // Its cursors went with it: nothing still waiting to be written or remembered for that folder.
      if (old) for (const m of [toldPending, toldCache]) for (const k of m.keys()) if (k.startsWith(`${old.id}|`)) m.delete(k)
      q('INSERT INTO scopes(key, root, branch, kind, snapshot, seq, imported_at, import_commit, converting, rebuilt_at) VALUES(?,?,?,?,?,0,?,?,?,?)').run(r.key, root, r.branch, 'git', nul(base), at, nul(base), converting ? 1 : 0, at)
      const sid = Number((q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row).id)
      newChangeSet(sid, { kind: 'import', commit: base, summary: `rebuilt from git on ${when}`, at, seq: 1 })
      const ins = q('INSERT INTO files(scope, path, rev, step, hash, deleted, stamp, kept_from, dirty) VALUES(?,?,1,0,?,0,NULL,2,0)')
      for (const [rel, blob] of baseFiles) if (!QUICK_SKIP.test(rel) && !excluded(root, rel)) ins.run(sid, rel, blob)
      const trailerSeqs = diffs.map((d) => Number(/^C(\d+)$/.exec(parseTrailers(d.c.body).changeSet ?? '')?.[1] ?? 0)).filter(Boolean)
      let nextSeq = Math.max(1, ...trailerSeqs) + REBUILD_JUMP
      const pending = new Map<string, { c: Commit; blob: string | null; facts?: HunkFacts }[]>() // hand commits after the last fixed position
      const jumped = new Set<string>()
      // Writes one step at a fixed position (the entry made if new). `placeholder`: a gap kept as one entry.
      const put = (rel: string, pos: Position, o: { kind: StepKind; who: Who; hash: string | null; summary: string; interfaces: string[]; commit: string | null; seq: number; placeholder?: boolean }) => {
        const f = fileRow(sid, rel)
        const e = entryRow(sid, rel, pos.rev)
        const key = taskKey(o.who)
        if (!e) {
          q(`INSERT INTO file_changes(scope, path, rev, state, outside, placeholder, kind, job, task, task_key, task_title, agents, by_role, engine, project, author, change_sets, commits,
             steps, summary, interfaces, interfaces_more, with_files, from_hash, to_hash, first_at, last_at, first_seq, last_seq) VALUES(?,?,?, 'open', ?,?,?,?,?,?,NULL,?,?,NULL,NULL,?,?,?, ?, ?, ?, 0, '[]', ?,?,?,?,?,?)`).run(
            sid, rel, pos.rev, o.who.role === 'outside' ? 1 : 0, o.placeholder ? 1 : 0, o.kind, nul(o.who.job), nul(o.who.task), key, json([o.who.agent]), o.who.role, nul(o.who.author),
            json([`C${o.seq}`]), json(o.commit ? [o.commit] : []), Math.max(1, pos.step), clip(o.summary, 200), json(o.interfaces.slice(0, 8)), nul(f?.hash ?? null), nul(o.hash), at, at, o.seq, o.seq)
        } else {
          const sets = parse<string[]>(e.change_sets, [])
          if (!sets.includes(`C${o.seq}`)) sets.push(`C${o.seq}`)
          const commits = parse<string[]>(e.commits, [])
          if (o.commit && !commits.includes(o.commit)) commits.push(o.commit)
          q('UPDATE file_changes SET steps = ?, summary = ?, change_sets = ?, commits = ?, to_hash = ?, last_seq = ? WHERE scope = ? AND path = ? AND rev = ?').run(Math.max(Number(e.steps), pos.step), clip(o.summary, 200), json(sets), json(commits), nul(o.hash), o.seq, sid, rel, pos.rev)
        }
        if (!o.placeholder) q(`INSERT OR REPLACE INTO file_steps(scope, path, rev, step, seq, change_set, kind, by_agent, by_role, engine, project, job, task, commit_id, summary, interfaces, from_hash, to_hash, deleted, at)
           VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,?)`).run(sid, rel, pos.rev, Math.max(1, pos.step), o.seq, `C${o.seq}`, o.kind, o.who.agent, o.who.role, nul(o.who.job), nul(o.who.task), nul(o.commit), clip(o.summary, 200), json(o.interfaces), nul(f?.hash ?? null), nul(o.hash), o.hash ? 0 : 1, at)
        q(`INSERT INTO files(scope, path, rev, step, hash, deleted, stamp, kept_from, dirty) VALUES(?,?,?,?,?,?,NULL,?,0)
           ON CONFLICT(scope, path) DO UPDATE SET rev = excluded.rev, step = excluded.step, hash = excluded.hash, deleted = excluded.deleted, stamp = NULL`).run(sid, rel, pos.rev, Math.max(1, pos.step), nul(o.hash), o.hash ? 0 : 1, f ? Number(f.kept_from) : 1)
      }
      for (const d of diffs) {
        const tr = parseTrailers(d.c.body)
        const trSeq = Number(/^C(\d+)$/.exec(tr.changeSet ?? '')?.[1] ?? 0) || null
        const seq = trSeq ?? nextSeq++
        newChangeSet(sid, { kind: trSeq ? 'accepted' : 'outside', commit: d.c.id, parent: d.parent, summary: d.c.subject, at, seq })
        for (const x of d.raw) {
          const t = tr.files.find((ft) => ft.path === x.path)
          const f = fileRow(sid, x.path)
          const cur: Position = f ? { rev: Number(f.rev), step: Number(f.step) } : { rev: 0, step: 0 }
          if (!t) {
            pending.set(x.path, [...(pending.get(x.path) ?? []), { c: d.c, blob: x.newBlob, facts: d.facts.get(x.path) }])
            continue
          }
          const P = t.pos
          const hand = pending.get(x.path) ?? []
          pending.delete(x.path)
          if (P.rev > cur.rev + 1 || (P.rev === cur.rev + 1 && P.step > 1)) {
            // A gap: changes made in place between two positions git fixes. One placeholder keeps the count.
            const gapTo = P.step > 1 && P.rev === cur.rev + 1 ? null : P.rev - 1
            if (gapTo !== null && gapTo > cur.rev) {
              const n = gapTo - cur.rev
              put(x.path, { rev: gapTo, step: 1 }, { kind: 'rebuilt', who: { agent: 'rebuilt', project: '', role: 'helper' }, hash: hand[hand.length - 1]?.blob ?? f?.hash ?? null, summary: `${n} change${n === 1 ? '' : 's'} (r${cur.rev + 1}${n > 1 ? `–r${gapTo}` : ''}) made before C${seq}; details lost when the record was rebuilt on ${when}`, interfaces: [], commit: hand[hand.length - 1]?.c.id ?? null, seq, placeholder: true })
            }
          }
          const who: Who = { agent: `rebuilt/${tr.job?.label ?? 'helper'}`, project: '', role: 'helper', ...(tr.job?.jobId ? { job: tr.job.jobId } : {}), ...(tr.job?.taskId ? { task: tr.job.taskId } : {}) }
          put(x.path, P, { kind: 'accepted', who, hash: x.newBlob, summary: t.summary || summaryOf({ kind: 'accepted', interfaces: t.interfaces }), interfaces: t.interfaces, commit: d.c.id, seq })
        }
      }
      // Hand commits after the last fixed position, then whatever the disk holds beyond HEAD: each an outside change;
      // the first jumps REBUILD_JUMP (changes made in place there were never in git, so their numbers are unknown).
      const nextRev = (rel: string): number => {
        const f = fileRow(sid, rel)
        const cur = Number(f?.rev ?? 0)
        if (jumped.has(rel)) return cur + 1
        jumped.add(rel)
        return cur + REBUILD_JUMP
      }
      for (const [rel, list] of pending) {
        for (const h of list) {
          const seqRow = q('SELECT seq FROM changes WHERE scope = ? AND commit_id = ?').get(sid, h.c.id) as Row | undefined
          const seq = Number(seqRow?.seq ?? nextSeq++)
          put(rel, { rev: nextRev(rel), step: 1 }, { kind: 'commit', who: { ...OUTSIDE, author: clip(h.c.author, 80) }, hash: h.blob, summary: summaryOf({ kind: 'commit', deleted: !h.blob, interfaces: h.facts?.interfaces ?? [], ...(h.facts ? { added: h.facts.added, removed: h.facts.removed } : {}) }), interfaces: h.facts?.interfaces ?? [], commit: h.c.id, seq })
        }
      }
      const disk = status.map((s) => s.path).filter((rel) => !QUICK_SKIP.test(rel) && !excluded(root, rel))
      q('UPDATE scopes SET snapshot = ?, seq = MAX(seq, ?) WHERE id = ?').run(nul(head), nextSeq, sid)
      // Entries: the newest of each file stays open only while its task hasn't ended; every other one is closed.
      const rows = q('SELECT * FROM file_changes WHERE scope = ? ORDER BY path, rev').all(sid) as Row[]
      const newest = new Map<string, number>()
      for (const e of rows) newest.set(String(e.path), Math.max(newest.get(String(e.path)) ?? 0, Number(e.rev)))
      for (const e of rows) {
        const last = newest.get(String(e.path)) === Number(e.rev)
        const keepOpen = last && String(e.task_key).startsWith('task:') && deps.taskEnded?.(String(e.task)) !== true
        if (!keepOpen) closeTx(sid, e, at)
      }
      return { sid, disk, jumped }
    })
    // Beyond HEAD: one outside change per file whose disk differs (hashed now, outside the transaction), at a
    // jumped revision unless the file already jumped for a hand commit.
    const sid = id.sid
    const states = await diskStates(root, id.disk, converting ? 'git' : 'blob', git)
    tx(() => {
      let seq: number | null = null
      for (const [rel, s] of states) {
        const f = fileRow(sid, rel)
        q('UPDATE files SET dirty = 1 WHERE scope = ? AND path = ?').run(sid, rel)
        if ((f && !f.deleted && f.hash === s.hash && !s.deleted) || (!f && s.deleted) || (f && f.deleted && s.deleted)) {
          if (f && s.stamp) q('UPDATE files SET stamp = ? WHERE scope = ? AND path = ?').run(s.stamp, sid, rel)
          continue
        }
        if (!f && !s.hash) continue
        const cur = Number(f?.rev ?? 0)
        const rev = id.jumped.has(rel) ? cur + 1 : cur + REBUILD_JUMP
        seq ??= newChangeSet(sid, { kind: 'rebuilt', who: OUTSIDE, summary: 'changes on disk beyond the last commit', at })
        recordTx(sid, rel, { who: OUTSIDE, kind: 'outside', hash: s.hash, deleted: s.deleted, stamp: s.stamp, summary: `changed outside Evani.App before the record was rebuilt on ${when}`, seq, at })
        const nf = fileRow(sid, rel)!
        if (Number(nf.rev) !== rev) {
          q('UPDATE file_steps SET rev = ? WHERE scope = ? AND path = ? AND rev = ?').run(rev, sid, rel, nf.rev)
          q('UPDATE file_changes SET rev = ? WHERE scope = ? AND path = ? AND rev = ?').run(rev, sid, rel, nf.rev)
          q('UPDATE files SET rev = ? WHERE scope = ? AND path = ?').run(rev, sid, rel)
        }
        const e = entryRow(sid, rel, rev)
        if (e) closeTx(sid, e, at)
      }
    })
    log(`file record: repository ${root} (${r.branch}) rebuilt from git: ${replay.length} commits from ${base ? base.slice(0, 8) : 'the start'}`)
    return sid
  }

  // A read that really got the file (design 4.1). `stamp`: the file's stamp when the agent got it (taken in the
  // hook); the read is recorded only if the disk still holds that, after any outside change was registered first.
  function noteRead(e: { who: Who; abs: string; homes?: readonly string[]; stamp?: string | null; at?: number }): void {
    if (readOnly || closed) return
    const at = e.at ?? now()
    // C3: the version it read, when the record already agrees with the disk it read (a lookup, no hash in the step).
    let pos: Position | undefined
    try {
      const sync = e.stamp ? syncScope(e.abs) : null
      const f0 = sync ? fileRow(sync.scope, sync.rel) : undefined
      if (f0 && !f0.deleted && f0.stamp && f0.stamp === e.stamp) pos = { rev: Number(f0.rev), step: Number(f0.step) }
    } catch { /* only a hint */ }
    // C2: kept at once, so an edit right after the read (its record still queued) counts it.
    recentReads.set(readKey(e.who.agent, e.abs), { stamp: e.stamp ?? null, at, ...(pos ? { pos } : {}) })
    if (recentReads.size > 5000) for (const k of [...recentReads.keys()].slice(0, 2500)) recentReads.delete(k)
    void track(scopeAndRel(e.abs, e.homes ?? []).then((sr) => sr && enqueue(sr.scope, async () => {
      // C3: what the record held before it looks at the disk again, in case someone changed the file since this read.
      const f0 = fileRow(sr.scope, sr.rel)
      const before: Position | null = f0 && !f0.deleted && f0.stamp && e.stamp && f0.stamp === e.stamp ? { rev: Number(f0.rev), step: Number(f0.step) } : null
      await refresh(sr.scope, [sr.rel])
      const f = fileRow(sr.scope, sr.rel)
      if (!f || f.deleted) return
      if (e.stamp !== undefined && e.stamp !== null && f.stamp && f.stamp !== e.stamp) {
        // Changed again since it read: the version it got, when the record knew it then; otherwise nothing (the safe
        // direction: its next edit is asked to read again).
        const got = before ?? pos
        if (got) tx(() => readTx(sr.scope, sr.rel, e.who, at, got))
        return
      }
      tx(() => readTx(sr.scope, sr.rel, e.who, at))
    }, 'read'))).catch((err) => fault(err, 'read'))
  }

  // Every change between the position an agent knew and now (design 3.6): finished changes as one item each, the
  // steps of one still in progress. Nothing reads only the newest entry.
  function sinceOf(scopeId: number, rel: string, known: Position): SinceItem[] {
    const items: SinceItem[] = []
    const rows = q('SELECT * FROM file_changes WHERE scope = ? AND path = ? AND rev >= ? ORDER BY rev').all(scopeId, rel, known.rev) as Row[]
    const stepsAfter = (rev: number, after: number) => (q('SELECT * FROM file_steps WHERE scope = ? AND path = ? AND rev = ? AND step > ? ORDER BY step').all(scopeId, rel, rev, after) as Row[]).map(stepOf)
    for (const r of rows) {
      const entry = entryOf(r)
      if (entry.rev === known.rev) {
        if (known.step === 0 || entry.steps <= known.step) continue
        if (entry.state === 'closed') items.push({ kind: 'finished', entry, knewStep: known.step, steps: stepsAfter(entry.rev, known.step) })
        else items.push({ kind: 'progress', entry, steps: stepsAfter(entry.rev, known.step) })
      } else if (entry.state === 'closed') items.push({ kind: 'change', entry })
      else items.push({ kind: 'progress', entry, steps: stepsAfter(entry.rev, 0) })
    }
    return items
  }

  // Changes from before where a file's register now starts (design 3.7): git's history of the path, saying so. Each
  // commit with its position when an acceptance commit's trailer gives one. A plain folder has none to fall back on.
  async function historyOf(scopeId: number, rel: string, o: { limit?: number } = {}): Promise<{ note: string; commits: { commit: string; author: string; at: number; subject: string; pos: string | null }[] }> {
    const row = readOnly ? undefined : scopeRow(scopeId)
    if (!row) return { note: 'no record of this folder', commits: [] }
    const f = fileRow(scopeId, rel)
    const from = Number(f?.kept_from ?? 1)
    const when = (q('SELECT value FROM meta WHERE key = ?').get(`tidied:${scopeId}`) as Row | undefined)?.value
    const since = `${when ? ` on ${String(when).slice(0, 10)}` : ''}`
    if (row.kind !== 'git') return { note: `This folder has no history to fall back on: changes before r${from} were tidied${since} and are gone.`, commits: [] }
    const r = await git(String(row.root), ['log', `-n${Math.max(1, o.limit ?? 50)}`, '--format=%x1e%H%x1f%an%x1f%ct%x1f%s%x1f%B', '--', rel])
    const commits = r.stdout.split('\x1e').filter((x) => x.trim()).map((rec) => {
      const [commit, author, ct, subject, ...body] = rec.split('\x1f')
      const t = parseTrailers(body.join('\x1f')).files.find((x) => x.path === rel)
      return { commit: commit.trim(), author: author ?? '', at: Number(ct) * 1000, subject: subject ?? '', pos: t ? posLabel(t.pos) : null }
    })
    return { note: `Changes before r${from} were tidied${since}; these come from git history; changes made in place before r${from} were in the register only.`, commits }
  }

  // ---- Change notes (C1, design 4.3): every change since the position each agent knew ----

  // Another task's change, an outside edit or someone else's: never the agent's own (its task's, or its own steps).
  const isOwn = (e: ChangeEntry, who: Who): boolean => !e.outside && !e.placeholder && ((!!who.task && e.task === who.task) || (e.agents.length > 0 && e.agents.every((a) => a === who.agent)))
  // A change is news once when it opens (its first step lands) and once more when it is compacted; an outside edit
  // once, when it is seen; the steps in between never (design 4.3).
  const newsSince = (it: SinceItem, told: number): boolean => {
    const e = it.entry
    if ((e.openTick ?? 0) > told) return true
    return !e.outside && it.kind !== 'progress' && (e.closeTick ?? 0) > told
  }
  const newsTick = (it: SinceItem): number => Math.max(it.entry.openTick ?? 0, it.kind === 'progress' || it.entry.outside ? 0 : it.entry.closeTick ?? 0)

  function shownPath(root: string, rel: string, primaryRoot?: string): string {
    if (!primaryRoot) return rel
    const abs = path.join(root, rel)
    const r = path.relative(primaryRoot, abs)
    return !r || r.startsWith('..') || path.isAbsolute(r) ? posix(abs) : posix(r)
  }

  interface NoticeOpts {
    told?: (scope: number) => { tick: number; cs: number } | null // a shadow's own cursors instead of the record's
    floor?: (scope: number) => number // ticks already given to steps whose outcome isn't known yet: not told twice
    named?: ReadonlyMap<number, ReadonlyMap<string, Position>> // files its brief names, at its task's start
    uses?: readonly string[] // names its own changed lines use (a plain word match)
    primaryRoot?: string // its project's folder: paths there are shown relative to it
    numbers?: Numbers
  }
  interface NoticeResult { text: string | null; marks: { scope: number; tick: number; cs: number }[]; files: string[]; lines: number; chars: number; others: number }

  // The files of one scope that matter to an agent, and the position it knew each at.
  function knownFiles(scope: number, who: Who, named: ReadonlyMap<string, Position> | undefined): Map<string, { known: Position; from: KnownFrom; cls: number }> {
    const out = new Map<string, { known: Position; from: KnownFrom; cls: number }>()
    for (const r of q('SELECT path, rev, step FROM reads WHERE scope = ? AND agent = ?').all(scope, who.agent) as Row[]) out.set(String(r.path), { known: { rev: Number(r.rev), step: Number(r.step) }, from: 'read', cls: 0 })
    const key = taskKey(who)
    const own = q('SELECT path, MIN(rev) AS rev FROM file_changes WHERE scope = ? AND task_key = ? GROUP BY path').all(scope, key) as Row[]
    const mine = q('SELECT path, MIN(rev) AS rev FROM file_steps WHERE by_agent = ? AND scope = ? GROUP BY path').all(who.agent, scope) as Row[]
    for (const r of [...own, ...mine]) {
      const p = String(r.path)
      const k = { known: { rev: Math.max(0, Number(r.rev) - 1), step: 0 }, from: 'own' as KnownFrom, cls: 1 }
      const had = out.get(p)
      if (!had || (had.cls === 1 && k.known.rev < had.known.rev)) out.set(p, k)
    }
    for (const [p, pos] of named ?? []) if (!out.has(p)) out.set(p, { known: pos, from: 'task-start', cls: 2 })
    return out
  }

  function noticeNow(who: Who, o: NoticeOpts = {}): NoticeResult {
    const none: NoticeResult = { text: null, marks: [], files: [], lines: 0, chars: 0, others: 0 }
    if (readOnly || closed) return none
    const scopes = new Set(interestOf(who.agent, who.task))
    for (const s of o.named?.keys() ?? []) scopes.add(s)
    const lines: (NoticeFile & { cls: number; newest: number })[] = []
    const marks: NoticeResult['marks'] = []
    let others = 0
    let othersSince: string | null = null
    let moreKnown = 0
    for (const scope of scopes) {
      const row = q('SELECT root, tick, seq FROM scopes WHERE id = ?').get(scope) as Row | undefined
      if (!row) continue
      const tick = Number(row.tick)
      const toldRow = o.told ? o.told(scope) : toldOf(scope, who.agent)
      const floor = o.floor?.(scope) ?? -1
      const first = toldRow === null && floor < 0
      const told = Math.max(toldRow?.tick ?? -1, floor)
      if (!first && tick <= told) continue
      marks.push({ scope, tick, cs: Number(row.seq) })
      const known = knownFiles(scope, who, o.named?.get(scope))
      // Which files have news: on first contact every file it knows; after, those with a change since its cursor.
      let candidates: string[]
      const news = new Map<string, { own: boolean }[]>()
      if (first) candidates = [...known.keys()]
      else {
        const rows = q('SELECT path, task_key, outside FROM file_changes WHERE scope = ? AND open_tick > ? UNION ALL SELECT path, task_key, outside FROM file_changes WHERE scope = ? AND close_tick > ? AND outside = 0').all(scope, told, scope, told) as Row[]
        const ownKey = taskKey(who)
        for (const r of rows) {
          const list = news.get(String(r.path)) ?? []
          list.push({ own: !r.outside && String(r.task_key) === ownKey })
          news.set(String(r.path), list)
        }
        candidates = [...news.keys()].filter((p) => known.has(p))
        others += [...news].filter(([p, l]) => !known.has(p) && l.some((x) => !x.own)).length
        if (toldRow) othersSince = `C${toldRow.cs}`
      }
      if (!candidates.length) continue
      // The names it relies on: those its own changes touched, and the names its own changed lines use.
      const ownNames = new Set([...(o.uses ?? []), ...(usedBy.get(who.agent) ?? [])])
      for (const r of q('SELECT interfaces FROM file_changes WHERE scope = ? AND task_key = ?').all(scope, taskKey(who)) as Row[]) for (const n of parse<string[]>(r.interfaces, [])) ownNames.add(n)
      for (const rel of candidates) {
        const k = known.get(rel)!
        const items = sinceOf(scope, rel, k.known)
        // Its own changes right after what it knew move what it knew (it knows its own work); later ones are left out.
        let pos = k.known
        let from = k.from
        let i = 0
        while (i < items.length && isOwn(items[i].entry, who)) {
          const it = items[i]
          pos = it.kind === 'progress' ? { rev: it.entry.rev, step: it.entry.steps } : { rev: it.entry.rev, step: 0 }
          from = 'own'
          i++
        }
        const theirs = items.slice(i).filter((it) => !isOwn(it.entry, who))
        if (!theirs.length) continue
        // A position at a closed change's last step is that change: shown as r9, not r9a (design 3.6 "positions").
        if (pos.step > 0) {
          const e = entryRow(scope, rel, pos.rev)
          if (e && e.state === 'closed' && pos.step >= Number(e.steps)) pos = { rev: pos.rev, step: 0 }
        }
        if (!first && !theirs.some((it) => newsSince(it, told))) continue
        const f = fileRow(scope, rel)
        // An outside run still open is shown as its change (r9), not its steps: nobody's task is working on it.
        const newestItem = theirs[theirs.length - 1]
        const nowPos: Position = f ? { rev: Number(f.rev), step: newestItem?.entry.outside && Number(f.rev) === newestItem.entry.rev ? 0 : Number(f.step) } : pos
        lines.push({ path: shownPath(String(row.root), rel, o.primaryRoot), known: pos, knownFrom: from, now: nowPos, items: theirs, usesNames: [...ownNames], cls: k.cls, newest: Math.max(...theirs.map((it) => it.entry.lastAt)) })
      }
    }
    if (!lines.length) return { ...none, marks }
    lines.sort((a, b) => a.cls - b.cls || b.newest - a.newest)
    if (lines.length > NOTICE_FILES_MAX) moreKnown = lines.length - NOTICE_FILES_MAX
    const shown = lines.slice(0, NOTICE_FILES_MAX)
    const text = noticeText({ files: shown, moreKnown, others, othersSince, numbers: o.numbers })
    return { text, marks, files: shown.map((l) => l.path), lines: shown.length, chars: text?.length ?? 0, others }
  }

  // ---- Content for files_diff (C1, design 4.4): the text of each step's new version, kept privately ----

  const contentDir = path.join(dir, 'content')
  const contentFile = (hash: string): string | null => (/^[0-9a-f]{40,64}$/.test(hash) ? path.join(contentDir, hash.slice(0, 2), `${hash}.gz`) : null)
  function keepContent(hash: string | null, text: string | null | undefined): void {
    if (!hash || text === null || text === undefined || !(deps.keepContent?.() ?? false) || text.length > CONTENT_MAX || text.includes('\0')) return
    const f = contentFile(hash)
    if (!f || fs.existsSync(f)) return
    void track((async () => {
      try {
        await fs.promises.mkdir(path.dirname(f), { recursive: true })
        const tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
        await fs.promises.writeFile(tmp, zlib.gzipSync(Buffer.from(text, 'utf8')))
        await fs.promises.rename(tmp, f)
      } catch { /* best effort: a diff then says the earlier version wasn't kept */ }
    })())
  }
  // The names and line counts of ONE change (C1): the diff between the version the record held and the new text, when
  // the earlier text is kept (or in git), rather than everything uncommitted in the file; undefined when it isn't.
  async function ownFacts(scope: ScopeInfo, rel: string, fromHash: string | null, newText: string | null): Promise<HunkFacts | undefined> {
    if (!fromHash || newText === null || !(deps.keepContent?.() ?? false)) return undefined
    const before = await contentOf(scope, rel, fromHash).catch(() => null)
    if (before === null) return undefined
    // A one-block change: git's own answer, worked out here (no git started; quickDiff says when that is exact).
    const quick = quickDiff(before, newText)
    if (quick !== null) return splitDiff(quick).get('b')
    const tmp = path.join(dir, 'tmp', `facts-${process.pid}-${Math.random().toString(36).slice(2, 10)}`)
    try {
      await fs.promises.mkdir(tmp, { recursive: true })
      await fs.promises.writeFile(path.join(tmp, 'a'), before)
      await fs.promises.writeFile(path.join(tmp, 'b'), newText)
      const r = await git(tmp, ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U0', '--', 'a', 'b'])
      // git names the hunks' functions from the file's own kind (by its name), so the hunk headers are rewritten from the text.
      return splitDiff(r.stdout).get('b')
    } catch {
      return undefined
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  }
  async function keepFromDisk(root: string, rel: string, hash: string | null): Promise<void> {
    if (!hash || !(deps.keepContent?.() ?? false)) return
    const f = contentFile(hash)
    if (!f || fs.existsSync(f)) return
    try {
      const abs = path.join(root, rel)
      const st = await fs.promises.stat(abs)
      if (st.size > CONTENT_MAX) return
      const bytes = await fs.promises.readFile(abs)
      if (!bytes.subarray(0, 8000).includes(0)) keepContent(hash, bytes.toString('utf8'))
    } catch { /* gone again */ }
  }
  async function contentOf(scope: ScopeInfo, rel: string, hash: string | null): Promise<string | null> {
    if (!hash) return null
    const f = contentFile(hash)
    if (f) try { return zlib.gunzipSync(await fs.promises.readFile(f)).toString('utf8') } catch { /* not kept here */ }
    if (scope.kind === 'git' && /^[0-9a-f]{40}$/.test(hash)) {
      // git's loose copy read in-process first (no git started); a packed one through `git cat-file`.
      const loose = await looseBlob(scope.root, hash)
      if (loose && !loose.subarray(0, 8000).includes(0)) return loose.toString('utf8')
      if (!loose) {
        const r = await git(scope.root, ['cat-file', 'blob', hash])
        if (r.code === 0 && !r.stdout.slice(0, 8000).includes('\0')) return r.stdout
      }
    }
    const cur = fileRow(scope.id, rel)
    if (cur && cur.hash === hash) try { return await fs.promises.readFile(path.join(scope.root, rel), 'utf8') } catch { /* gone */ }
    return null
  }
  // The content hash at a position: a step's own, a change's last, or (between changes) what the next one started from.
  function hashAt(scope: number, rel: string, p: Position): string | null | 'none' {
    if (p.rev <= 0) return 'none'
    if (p.step > 0) {
      const s = q('SELECT to_hash FROM file_steps WHERE scope = ? AND path = ? AND rev = ? AND step = ?').get(scope, rel, p.rev, p.step) as Row | undefined
      if (s) return s.to_hash ?? 'none'
      const e = entryRow(scope, rel, p.rev)
      return e && e.state === 'closed' && p.step >= Number(e.steps) ? e.to_hash ?? 'none' : null
    }
    const e = entryRow(scope, rel, p.rev)
    if (e) return e.to_hash ?? 'none'
    const next = q('SELECT from_hash FROM file_changes WHERE scope = ? AND path = ? AND rev > ? ORDER BY rev LIMIT 1').get(scope, rel, p.rev) as Row | undefined
    if (next) return next.from_hash ?? 'none'
    const f = fileRow(scope, rel)
    return f && Number(f.rev) === p.rev ? (f.deleted ? 'none' : f.hash ?? null) : null
  }
  async function unifiedDiff(rel: string, a: string, b: string): Promise<string> {
    const tmp = path.join(dir, 'tmp', `diff-${process.pid}-${Math.random().toString(36).slice(2, 10)}`)
    await fs.promises.mkdir(tmp, { recursive: true })
    try {
      await fs.promises.writeFile(path.join(tmp, 'a'), a)
      await fs.promises.writeFile(path.join(tmp, 'b'), b)
      const r = await git(tmp, ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U3', '--', 'a', 'b'])
      return r.stdout.split('\n').filter((l) => !/^(diff --git|index |new file mode|deleted file mode|similarity|old mode|new mode)/.test(l)).map((l) => (l === '--- a/a' ? `--- a/${rel}` : l === '+++ b/b' ? `+++ b/${rel}` : l)).join('\n')
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  }

  // ---- C4: guarded acceptance (fileDeskAcceptCore.ts), on the record's own parts ----

  // The files an acceptance is writing right now, per folder: a Read or an edit of one waits until they are all written
  // and recorded (design 7.3 step 3), and the step hooks' own look registers nothing in that folder meanwhile.
  const applyingNow = new Map<number, Set<string>>()
  const appliedWaiters = new Map<number, (() => void)[]>()
  function setApplying(scope: number, rels: readonly string[] | null): void {
    if (rels) { applyingNow.set(scope, new Set(rels)); return }
    applyingNow.delete(scope)
    const list = appliedWaiters.get(scope) ?? []
    appliedWaiters.delete(scope)
    for (const f of list) f()
  }
  let acceptDesk: Acceptance | null = null
  function acceptance(): Acceptance {
    if (acceptDesk) return acceptDesk
    acceptDesk = createAcceptance({
      q, tx, now, git, log,
      // FULL around an acceptance's own transaction (C0 runs NORMAL: it only records), set outside any transaction.
      setSync: (full) => {
        if (readOnly || closed || depth > 0) return
        commitSoon()
        try { db.exec(`PRAGMA synchronous=${full ? 'FULL' : 'NORMAL'}`) } catch { /* the default stands */ }
      },
      enqueue: (scope, fn, where) => enqueue(scope, fn, where),
      readOnly: () => readOnly || closed,
      scopeRoot: (scope) => { const r = scopeRow(scope); return r ? { root: String(r.root), branch: String(r.branch), kind: r.kind === 'folder' ? 'folder' : 'git', converting: !!r.converting } : null },
      kept: (root, rel) => !QUICK_SKIP.test(rel) && !excluded(root, rel),
      fileRow, entryRow, since: sinceOf, hashAt, fullPos, later, isOwn,
      scanNow: (scope) => scanNow(scope),
      record: (scope, rel, s) => recordTx(scope, rel, s),
      newChangeSet,
      hunkFacts: async (scope, rels, range) => { const r = scopeRow(scope); return r ? hunkFacts(scopeInfo(r), rels, range) : new Map<string, HunkFacts>() },
      reserve,
      lastRead: (scope, agent, rel) => readPos(scope, agent, rel),
      lastReadAt,
      applying: setApplying,
      moving: deps.moving,
      faultPoint: deps.faultPoint, event: deps.acceptEvent, shadow: deps.acceptShadow, numbers: deps.numbers, waitChanged: deps.waitChanged
    })
    return acceptDesk
  }
  // At start-up: an acceptance a crash left half done is finished or undone, queued before any scan or new submission
  // in its folder (design 7.5, FILES-102).
  let recovering: Promise<number> = Promise.resolve(0)
  if (!readOnly) {
    try {
      if (q("SELECT 1 FROM submissions WHERE state IN ('prepared', 'moved', 'recorded', 'waiting') LIMIT 1").get()) recovering = acceptance().recover()
    } catch (e) {
      fault(e, 'accept recovery')
    }
  }

  // ---- C5: copies made by Evani.App (fileDeskCopiesCore.ts), on the record's own parts ----

  let copiesDesk: CopiesDesk | null = null
  function copies(): CopiesDesk {
    if (copiesDesk) return copiesDesk
    copiesDesk = createCopies({
      q, tx, now, git, log,
      readOnly: () => readOnly || closed,
      scopeRoot: (scope) => { const r = scopeRow(scope); return r ? { root: String(r.root), branch: String(r.branch), kind: r.kind === 'folder' ? 'folder' : 'git' } : null },
      workRoot: (root) => (deps.workRoot ? deps.workRoot(root) : path.join(dir, 'copies-work', crypto.createHash('sha256').update(canon(root)).digest('hex').slice(0, 12))),
      reserveWorkspace: deps.reserveWorkspace,
      taskEnding: (t, row) => (deps.taskEnding ? deps.taskEnding(t, row) : deps.taskEnded?.(t) ? 'done' : null),
      jobArchived: deps.jobArchived,
      letGo: deps.copyLetGo,
      onHold: deps.copyOnHold,
      protection: deps.copyProtection,
      submit: (inp) => acceptance().submit(inp),
      report: deps.copyReport, sendBack: deps.copySendBack, numbers: deps.numbers, event: deps.copyEvent, shadow: deps.copyShadow,
      freeBytes: deps.freeBytes, limits: deps.copyLimits, platform: deps.platform, faultPoint: deps.faultPoint,
      removalReady: deps.removalReady
    })
    return copiesDesk
  }
  // At start-up: a copy a crash left half made is finished or undone; one whose folder went is marked (its branch stays).
  let recoveringCopies: Promise<number> = Promise.resolve(0)
  if (!readOnly) {
    try {
      if (q("SELECT 1 FROM copies WHERE state IN ('making', 'live', 'held') LIMIT 1").get()) recoveringCopies = recovering.then(() => copies().recover()).catch((e) => (fault(e, 'copy recovery'), 0))
    } catch (e) {
      fault(e, 'copy recovery')
    }
  }
  function copyAtFn(abs: string): { row: CopyRow; scope: number; rel: string; mainAbs: string } | null {
    if (readOnly || closed) return null
    const hit = copies().at(abs)
    if (!hit) return null
    const sc = scopeRow(hit.row.scope)
    if (!sc || !hit.rel || QUICK_SKIP.test(hit.rel)) return null
    return { row: hit.row, scope: hit.row.scope, rel: hit.rel, mainAbs: path.join(String(sc.root), hit.rel) }
  }
  // C5: the base content of a file in a copy, per commit (a read in a copy counts as reading the version the copy has).
  const baseBlobs = new Map<string, string | null>()
  async function baseBlob(root: string, commit: string, rel: string): Promise<string | null> {
    const k = `${commit}:${rel}`
    if (baseBlobs.has(k)) return baseBlobs.get(k)!
    const r = await git(root, ['rev-parse', '--verify', '-q', `${commit}:${rel}`])
    const v = r.code === 0 ? r.stdout.trim() || null : null
    if (baseBlobs.size > 5000) baseBlobs.clear()
    baseBlobs.set(k, v)
    return v
  }

  // ---- The public face ----

  return {
    get readOnly() { return readOnly },
    status() {
      const scopes = readOnly ? 0 : Number((q('SELECT COUNT(*) AS n FROM scopes').get() as Row).n)
      return { readOnly, why, scopes, faults, damagedAside, file: deps.dbFile }
    },

    // The scope of a path (imported, or rebuilt from its anchor, the first time a folder is seen).
    async scopeFor(abs: string, homes: readonly string[] = []): Promise<ScopeInfo | null> {
      if (deps.excluded?.(abs)) return null
      const r = await scopeAndRel(abs, homes).catch((e) => (fault(e, 'scope'), null))
      if (r) return scopeInfo(scopeRow(r.scope)!)
      const d = await resolveDir(abs, homes)
      if (!d) return null
      const id = await ensureScope(d).catch((e) => (fault(e, 'scope'), null))
      return id ? scopeInfo(scopeRow(id)!) : null
    },

    // ---- Events from the step hooks: they only record (C0) ----

    noteRead,

    // Before an edit runs (in the step): if the file changed since the record last saw it, that change is registered
    // first as an outside one (hashed here, small files in non-converting scopes only), so the edit's own step holds
    // only the edit. Cheap when nothing changed: a lookup and a stat.
    noteEditStart(e: { id: string; who: Who; abs: string; homes?: readonly string[]; at?: number; edit?: { old?: string; new?: string } }): void {
      if (readOnly || closed) return
      const at = e.at ?? now()
      try {
        if (deps.excluded?.(e.abs)) return
        const sync = syncScope(e.abs)
        if (sync) {
          const pe: PendingEdit = { id: e.id, scope: sync.scope, rel: sync.rel, who: e.who, began: at, ended: null, ...(e.edit ? { edit: e.edit } : {}) }
          edits.set(e.id, pe)
          editStarts.set(e.id, Promise.resolve(pe))
          preCheck(sync.scope, sync.rel, at, e.id)
          return
        }
      } catch (err) {
        fault(err, 'edit start')
      }
      editStarts.set(e.id, track(scopeAndRel(e.abs, e.homes ?? []).then((sr) => {
        if (!sr) return null
        const pe: PendingEdit = { id: e.id, scope: sr.scope, rel: sr.rel, who: e.who, began: at, ended: null, ...(e.edit ? { edit: e.edit } : {}) }
        edits.set(e.id, pe)
        return pe
      }).catch((err) => (fault(err, 'edit start'), null))))
    },

    // After an edit (PostToolUse, or its failure): the file's new hash makes a step of this agent's task (design 7.6's
    // recording half: in C0 nothing is checked or refused).
    noteEditEnd(e: { id: string; at?: number }): void {
      if (readOnly || closed) return
      const start = editStarts.get(e.id)
      editStarts.delete(e.id)
      if (!start) return
      void track(start.then((pe) => {
        if (!pe) return
        pe.ended = e.at ?? now()
        return enqueue(pe.scope, async () => {
          const row = scopeRow(pe.scope)
          if (!row) return
          const scope = scopeInfo(row)
          const f = fileRow(pe.scope, pe.rel)
          const states = await diskStates(scope.root, [pe.rel], kindOf(scope), git, { known: () => (f && !f.deleted ? { stamp: f.stamp ?? null, hash: f.hash ?? null } : null), wantText: () => true })
          const s = states.get(pe.rel)
          if (!s) return
          // A plain folder's file not hashed yet whose stamp didn't move: the edit changed nothing; keep its hash now.
          if (f && !f.deleted && f.hash === null && !s.deleted && s.stamp === f.stamp) {
            tx(() => q('UPDATE files SET hash = ? WHERE scope = ? AND path = ?').run(nul(s.hash), pe.scope, pe.rel))
            return
          }
          if (f ? (s.deleted ? !!f.deleted : !f.deleted && s.hash === f.hash) : s.deleted) {
            if (f && s.stamp !== f.stamp) tx(() => q('UPDATE files SET stamp = ? WHERE scope = ? AND path = ?').run(nul(s.stamp), pe.scope, pe.rel))
            return
          }
          if (!f && (await ignored(scope, pe.rel))) return
          let ifs: string[] = []
          let fact: HunkFacts | undefined
          if (pe.edit && (pe.edit.old || pe.edit.new)) {
            ifs = interfacesOf([...(pe.edit.old ?? '').split('\n').map((l) => `-${l}`), ...(pe.edit.new ?? '').split('\n').map((l) => `+${l}`)].join('\n'))
            const enclosing = s.text && pe.edit.new ? enclosingName(s.text, pe.edit.new) : null
            if (enclosing && !ifs.includes(enclosing)) ifs.unshift(enclosing)
          } else if (f && !f.deleted && !s.deleted) {
            fact = (await ownFacts(scope, pe.rel, f.hash ?? null, s.text)) ?? (await hunkFacts(scope, [pe.rel])).get(pe.rel)
            ifs = fact?.interfaces ?? []
          } else if (s.text) ifs = interfacesOf(s.text.split('\n').map((l) => `+${l}`).join('\n'))
          const summary = summaryOf({ kind: 'in-place', created: !f || !!f.deleted, deleted: s.deleted, interfaces: ifs, ...(fact ? { added: fact.added, removed: fact.removed } : {}) })
          if (closed) return
          noteUsed(pe.who.agent, pe.edit && (pe.edit.old || pe.edit.new) ? namesUsed(`${pe.edit.old ?? ''}\n${pe.edit.new ?? ''}`, 100) : fact?.words ?? (s.text ? namesUsed(s.text, 100) : []))
          tx(() => recordTx(pe.scope, pe.rel, { who: pe.who, kind: 'in-place', hash: s.hash, deleted: s.deleted, stamp: s.stamp, summary, interfaces: ifs, at: pe.ended! }))
          if (!s.deleted) { if (s.text !== null) keepContent(s.hash, s.text); else await keepFromDisk(scope.root, pe.rel, s.hash) }
        }, 'edit').finally(() => { pe.done = true })
      }).catch((err) => fault(err, 'edit end')))
    },

    // A shell step began / ended (design 8.1): files it changed are put down to it, not to "outside".
    noteShellStart(e: { id: string; who: Who; cwd: string; homes?: readonly string[]; at?: number; reads?: readonly string[] }): void {
      if (readOnly || closed) return
      const at = e.at ?? now()
      prune(at)
      // An agent's earlier shell step without an end (OpenAI runs report none) ends where its next step begins.
      const wall = Date.now()
      for (const s of shells.values()) if (s.who.agent === e.who.agent && s.ended === null) { s.ended = at; s.wallEnded = wall }
      shellStarts.set(e.id, track(scopeAndRel(path.join(e.cwd, '.evani-scope-probe'), e.homes ?? []).then((sr) => {
        if (!sr) return null
        const w: ShellWindow = { id: e.id, scope: sr.scope, who: e.who, began: at, ended: null, wallBegan: wall, wallEnded: null }
        shells.set(e.id, w)
        requestScan(sr.scope, 5_000) // OpenAI runs: no end comes, so look a little later anyway
        return w
      }).catch((err) => (fault(err, 'shell start'), null))))
      if (shellStarts.size > 500) for (const k of [...shellStarts.keys()].slice(0, 250)) shellStarts.delete(k)
      for (const abs of e.reads ?? []) noteRead({ who: e.who, abs, homes: e.homes, at })
    },
    noteShellEnd(e: { id: string; at?: number }): void {
      const at = e.at ?? now()
      const wall = Date.now()
      const start = shellStarts.get(e.id)
      shellStarts.delete(e.id)
      if (!start) return
      void track(start.then((s) => {
        if (!s) return
        s.ended = at
        s.wallEnded = wall
        const t = scanTimers.get(s.scope)
        if (t) { clearTimeout(t); scanTimers.delete(s.scope) }
        requestScan(s.scope, 300)
      }))
    },

    // The folder watch said something changed (design 8.1): one coalesced scan.
    noteFolderChanged(abs: string, homes: readonly string[] = []): void {
      if (readOnly || closed) return
      void track(resolveDir(abs, homes).then(async (r) => {
        if (!r) return
        const id = scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id
        if (id) requestScan(Number(id), 2_000)
      }).catch((err) => fault(err, 'watch')))
    },

    scan(scopeId: number): Promise<number | undefined> {
      return enqueue(scopeId, () => scanNow(scopeId), 'scan')
    },
    async scanAll(): Promise<void> {
      if (readOnly) return
      for (const r of q('SELECT id FROM scopes').all() as Row[]) await enqueue(Number(r.id), () => scanNow(Number(r.id)), 'scan')
    },
    settle(at?: number): number {
      try {
        prune(at ?? now())
        // C2: reservations due to end (task, job, agent, idle time, a hold run out) and their queues served.
        if (!readOnly) try { reserve.sweepAll(at ?? now()) } catch (e) { fault(e, 'reservations') }
        return settleNow(at)
      } catch (e) {
        fault(e, 'settle')
        return 0
      }
    },
    // Compaction for one task right away (its ending was seen on the job record's change feed).
    endTask(taskId: string, at = now()): number {
      if (readOnly) return 0
      try {
        const open = q("SELECT * FROM file_changes WHERE state = 'open' AND task_key = ?").all(`task:${taskId}`) as Row[]
        if (open.length) tx(() => { for (const e of open) closeTx(Number(e.scope), e, at) })
        // C2: its reservations, holds and queue places end with it.
        reserve.endTask(taskId, at)
        return open.length
      } catch (e) {
        fault(e, 'end task')
        return 0
      }
    },
    tidy(at?: number) {
      try {
        return tidyNow(at)
      } catch (e) {
        fault(e, 'tidy')
        return { steps: 0, entries: 0, changeSets: 0, contents: 0 }
      }
    },
    async rebuild(scopeId: number): Promise<number> {
      const row = scopeRow(scopeId)
      if (!row) throw new Error('no such scope')
      const s = scopeInfo(row)
      scopeIdByKey.delete(s.key)
      const id = await rebuildScope({ key: s.key, root: s.root, branch: s.branch, kind: 'git' }, s.importCommit)
      scopeIdByKey.set(s.key, id)
      return id
    },
    // Every queued event of every scope done (tests; before quitting).
    async flush(): Promise<void> {
      for (let i = 0; i < 50; i++) {
        const waiting = [...pendingResolves, ...queues.values()]
        if (!waiting.length) {
          commitSoon() // reservations decided a moment ago, written
          await looksSaved
          return
        }
        await Promise.allSettled(waiting)
      }
    },
    close(quitting = false): void {
      if (closed) return
      writeTold() // cursor moves still waiting for their write
      commitSoon() // and reservations decided a moment ago
      closed = true
      // Closed on purpose (a quit, the switch off): a look still running didn't close Evani.App, so it isn't held next time.
      if (Object.keys(looks.running).length) { looks.running = {}; writeLooks() }
      // Only quitting may wait synchronously. Switching the record off keeps the
      // interface free; the shared writer still finishes its queued clear.
      if (quitting && lastLooksWrite) deps.looksWriter?.waitSync(lastLooksWrite.id, QUIT_SAVE_MS)
      acceptDesk?.stop()
      clearInterval(walTimer)
      void deps.checkpointer?.close()
      for (const t of scanTimers.values()) clearTimeout(t)
      scanTimers.clear()
      try { db.close() } catch { /* already closed */ }
    },
    // Folders set aside because Evani.App closed during a look at them (looks-running.json): support and tests.
    heldLooks(): { root: string; files: number; until: number }[] {
      return Object.values(looks.held).filter((h) => h.until > now())
    },

    // ---- Reading the record: never moves a read or a cursor ----

    scopes(): ScopeInfo[] {
      return readOnly ? [] : (q('SELECT * FROM scopes ORDER BY id').all() as Row[]).map(scopeInfo)
    },
    scopeById(id: number): ScopeInfo | null {
      const r = readOnly ? undefined : scopeRow(id)
      return r ? scopeInfo(r) : null
    },
    file(scopeId: number, rel: string): FileInfo | null {
      if (readOnly) return null
      const f = fileRow(scopeId, rel)
      if (!f) return null
      const newest = q('SELECT * FROM file_changes WHERE scope = ? AND path = ? ORDER BY rev DESC LIMIT 1').get(scopeId, rel) as Row | undefined
      return { path: rel, rev: f.rev, step: f.step, pos: posLabel({ rev: f.rev, step: f.step }), hash: f.hash ?? null, deleted: !!f.deleted, stamp: f.stamp ?? null, keptFrom: f.kept_from, dirty: !!f.dirty, newest: newest ? entryOf(newest) : null }
    },
    files(scopeId: number): string[] {
      return readOnly ? [] : (q('SELECT path FROM files WHERE scope = ? AND deleted = 0 ORDER BY path').all(scopeId) as Row[]).map((r) => String(r.path))
    },
    // The change register of a file, oldest first: every entry from `since` (exclusive) up to `to` (inclusive).
    register(scopeId: number, rel: string, o: { since?: number; to?: number } = {}): ChangeEntry[] {
      if (readOnly) return []
      return (q('SELECT * FROM file_changes WHERE scope = ? AND path = ? AND rev > ? AND rev <= ? ORDER BY rev').all(scopeId, rel, o.since ?? 0, o.to ?? Number.MAX_SAFE_INTEGER) as Row[]).map(entryOf)
    },
    steps(scopeId: number, rel: string, rev: number): StepEntry[] {
      if (readOnly) return []
      return (q('SELECT * FROM file_steps WHERE scope = ? AND path = ? AND rev = ? ORDER BY step').all(scopeId, rel, rev) as Row[]).map(stepOf)
    },
    changeSet(scopeId: number, seq: number): Row | null {
      return readOnly ? null : ((q('SELECT * FROM changes WHERE scope = ? AND seq = ?').get(scopeId, seq) as Row | undefined) ?? null)
    },
    // Every change between the position an agent knew and now (design 3.6): finished changes as one item each, the
    // steps of one still in progress. Nothing reads only the newest entry.
    since(scopeId: number, rel: string, known: Position): SinceItem[] {
      return readOnly ? [] : sinceOf(scopeId, rel, known)
    },
    // Changes from before where a file's register now starts (design 3.7): git's history of the path, saying so. Each
    // commit with its position when an acceptance commit's trailer gives one. A plain folder has none to fall back on.
    history(scopeId: number, rel: string, o: { limit?: number } = {}) {
      return historyOf(scopeId, rel, o)
    },
    lastRead(scopeId: number, agent: string, rel: string): (Position & { at: number; job: string | null }) | null {
      if (readOnly) return null
      const r = q('SELECT rev, step, at, job FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scopeId, agent, rel) as Row | undefined
      return r ? { rev: r.rev, step: r.step, at: r.at, job: r.job ?? null } : null
    },
    cursor(scopeId: number, agent: string): number | null {
      if (readOnly) return null
      return toldOf(scopeId, agent)?.tick ?? null
    },

    // ---- C1: change notes, the start digest, and the three look-ups (design 4.2–4.5) ----

    // The note an agent's next step would carry (design 4.3), and the marks to save once it is delivered. Synchronous
    // and read-only: nothing moves until `markTold`. Never moves a read (FILES-002).
    notice(who: Who, o: NoticeOpts = {}): NoticeResult {
      try {
        return noticeNow(who, o)
      } catch (e) {
        fault(e, 'notice')
        return { text: null, marks: [], files: [], lines: 0, chars: 0, others: 0 }
      }
    },
    // The note was delivered (or there was nothing to say): the agent's cursor moves; its reads never do.
    // Synchronous for every reader (toldOf, cursor, the next note); the write itself comes just after the step.
    markTold(agent: string, marks: readonly { scope: number; tick: number; cs: number }[], at = now()): void {
      if (readOnly || closed || !marks.length) return
      for (const m of marks) {
        const k = `${m.scope}|${agent}`
        const had = toldOf(m.scope, agent)
        const v = { tick: Math.max(had?.tick ?? -1, m.tick), cs: Math.max(had?.cs ?? 0, m.cs) }
        if (toldCache.size > 20_000) toldCache.clear()
        toldCache.set(k, v)
        toldPending.set(k, { scope: m.scope, agent, ...v, at })
        interest(agent).add(m.scope)
      }
      if (!toldWrite) {
        toldWrite = track(new Promise<void>((resolve) => setImmediate(() => {
          toldWrite = null
          writeTold()
          resolve()
        })))
      }
    },
    // The change set an agent was told up to in a folder (files_status changes_since "cursor"); null: never told.
    toldCs(scopeId: number, agent: string): number | null {
      return readOnly ? null : toldOf(scopeId, agent)?.cs ?? null
    },
    tickOf(scopeId: number): number {
      return readOnly ? 0 : Number((q('SELECT tick FROM scopes WHERE id = ?').get(scopeId) as Row | undefined)?.tick ?? 0)
    },

    // The start digest (design 4.2) for a helper starting in `abs` (its project's folder): only a folder already in
    // the record (a start never waits for an import). `brief`: its task's words, for the files they name.
    async digest(who: Who, abs: string, o: { homes?: readonly string[]; brief?: string; numbers?: Numbers; tools?: boolean; primaryRoot?: string; reserve?: boolean; inPlace?: boolean; inPlaceWhy?: string; copy?: { folder: string; branch: string; base: string; main: string; resumed?: boolean; startsThere?: boolean } } = {}): Promise<{ text: string; mark: { scope: number; tick: number; cs: number }; named: Map<string, Position> } | null> {
      if (readOnly || closed) return null
      try {
        const r = await resolveDir(abs, o.homes ?? [abs])
        if (!r) return null
        const id = scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id
        if (!id) return null
        const sc = scopeRow(Number(id))
        if (!sc) return null
        const scope = Number(id)
        const at = now()
        const ownKey = taskKey(who)
        const show = (rel: string) => shownPath(String(sc.root), rel, o.primaryRoot)
        const open = (q("SELECT * FROM file_changes WHERE scope = ? AND state = 'open' AND outside = 0 AND task_key != ? ORDER BY last_seq DESC LIMIT 50").all(scope, ownKey) as Row[]).map(entryOf)
        const progress = open.map((e) => ({ path: show(e.path), entry: e, pos: { rev: e.rev, step: e.steps } }))
        const seen = new Set<string>()
        const recent: { path: string; entry: ChangeEntry }[] = []
        let recentMore = 0
        for (const e of (q("SELECT * FROM file_changes WHERE scope = ? AND last_at >= ? AND (state = 'closed' OR outside = 1) AND task_key != ? ORDER BY last_at DESC LIMIT 200").all(scope, at - 3600_000, ownKey) as Row[]).map(entryOf)) {
          if (seen.has(e.path) || open.some((x) => x.path === e.path)) continue
          seen.add(e.path)
          if (recent.length < 3) recent.push({ path: show(e.path), entry: e })
          else recentMore++
        }
        // Files its brief names: a word with a file ending that is one tracked file (its path, or a name only it has).
        const named = new Map<string, Position>()
        const namedOut: { path: string; pos: Position; entry: ChangeEntry | null }[] = []
        const words = [...new Set([...String(o.brief ?? '').matchAll(/[\w.\-/\\]+\.[A-Za-z][A-Za-z0-9]{0,7}\b/g)].map((m) => m[0].replace(/\\/g, '/').replace(/^\.\//, '')))].slice(0, 40)
        for (const w0 of words) {
          let w = w0
          const absW = path.isAbsolute(w0) ? posix(path.relative(String(sc.root), w0)) : null
          if (absW && !absW.startsWith('..')) w = absW
          let rel: string | null = fileRow(scope, w) ? w : null
          if (!rel) {
            const hits = q("SELECT path FROM files WHERE scope = ? AND deleted = 0 AND (path LIKE ? ESCAPE '!') LIMIT 2").all(scope, `%/${w.replace(/[!%_]/g, '!$&')}`) as Row[]
            if (hits.length === 1) rel = String(hits[0].path)
          }
          if (!rel || named.has(rel) || named.size >= 8) continue
          const f = fileRow(scope, rel)!
          const pos = { rev: Number(f.rev), step: Number(f.step) }
          named.set(rel, pos)
          const newest = q('SELECT * FROM file_changes WHERE scope = ? AND path = ? ORDER BY rev DESC LIMIT 1').get(scope, rel) as Row | undefined
          namedOut.push({ path: show(rel), pos, entry: newest ? entryOf(newest) : null })
        }
        const last = q("SELECT MAX(at) AS at FROM changes WHERE scope = ? AND kind != 'import'").get(scope) as Row | undefined
        // C2 (files.reserve on): who has which file now, and the reservation hint.
        const held = o.reserve ? reserve.reservedIn(scope, at).filter((r) => r.agent !== who.agent) : []
        const reserved = held.slice(0, 4).map((r) => ({ path: show(r.path), holder: r, until: r.until }))
        const text = digestText({ atSeq: Number(sc.seq), newestAgoMs: last?.at ? at - Number(last.at) : null, progress: progress.slice(0, 4), progressMore: Math.max(0, progress.length - 4), recent, recentMore, named: namedOut, tools: !!o.tools, numbers: o.numbers, ...(o.reserve ? { reserved, reservedMore: Math.max(0, held.length - reserved.length), reserveTools: true, project: who.project } : {}), ...(o.inPlace ? { inPlace: { plain: sc.kind === 'folder', ...(o.inPlaceWhy ? { why: o.inPlaceWhy } : {}) } } : {}), ...(o.copy ? { copy: o.copy } : {}) })
        return { text, mark: { scope, tick: Number(sc.tick), cs: Number(sc.seq) }, named }
      } catch (e) {
        fault(e, 'digest')
        return null
      }
    },

    // C3 (files.staleEdits on, files.notices not): the start packet's one file line for a task that works in place, in
    // a folder already in the record (FILES-106); null otherwise.
    async inPlaceNote(abs: string, homes: readonly string[] = [abs], o: { why?: string; copy?: { folder: string; branch: string; base: string; main: string; resumed?: boolean; startsThere?: boolean } } = {}): Promise<string | null> {
      if (readOnly || closed) return null
      try {
        const r = await resolveDir(abs, homes)
        if (!r) return null
        const id = scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id
        if (!id) return null
        // C5: a helper with a copy gets its copy's line instead (where to work).
        return `Files (Evani.App's shared record of this folder):
${o.copy ? copyLine(o.copy) : inPlaceLine({ plain: r.kind === 'folder', ...(o.why ? { why: o.why } : {}) })}`
      } catch (e) {
        fault(e, 'in-place note')
        return null
      }
    },

    // A path an agent named (relative to its folder, or full) → its scope and path in the record; null when it isn't
    // a file of a folder the record keeps.
    async locate(raw: string, base: string, homes: readonly string[] = [base]): Promise<{ scope: ScopeInfo; rel: string } | null> {
      if (readOnly || closed) return null
      const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw)
      const sr = await scopeAndRel(abs, homes).catch(() => null)
      if (!sr) return null
      const row = scopeRow(sr.scope)
      return row ? { scope: scopeInfo(row), rel: sr.rel } : null
    },

    // files_status (design 4.5): where a file is, its newest change, how many changes since the agent's last read.
    // Never a read, never moves the cursor.
    statusOf(who: Who, scopeId: number, rels: readonly string[]) {
      if (readOnly) return []
      return rels.map((rel) => {
        const f = fileRow(scopeId, rel)
        if (!f) return { path: rel, tracked: false as const }
        const newest = q('SELECT * FROM file_changes WHERE scope = ? AND path = ? ORDER BY rev DESC LIMIT 1').get(scopeId, rel) as Row | undefined
        const read = q('SELECT rev, step, at FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scopeId, who.agent, rel) as Row | undefined
        const sinceRead = read ? sinceOf(scopeId, rel, { rev: Number(read.rev), step: Number(read.step) }).filter((it) => !isOwn(it.entry, who)).length : null
        return {
          path: rel, tracked: true as const, pos: posLabel({ rev: Number(f.rev), step: Number(f.step) }), hash: f.hash ? String(f.hash).slice(0, 12) : null, deleted: !!f.deleted,
          newest: newest ? entryOf(newest) : null, changesSinceYourRead: sinceRead, yourLastRead: read ? posLabel({ rev: Number(read.rev), step: Number(read.step) }) : null,
          keptFrom: Number(f.kept_from)
        }
      })
    },
    // The change sets of a folder since change set `since` (exclusive), oldest first, a page at a time.
    changeSetsSince(scopeId: number, since: number, limit = 50): { sets: Row[]; more: number } {
      if (readOnly) return { sets: [], more: 0 }
      const rows = q('SELECT seq, id, kind, commit_id, by_agent, by_role, job, task, project, summary, files, at FROM changes WHERE scope = ? AND seq > ? ORDER BY seq LIMIT ?').all(scopeId, since, limit + 1) as Row[]
      const total = Number((q('SELECT COUNT(*) AS n FROM changes WHERE scope = ? AND seq > ?').get(scopeId, since) as Row).n)
      return { sets: rows.slice(0, limit), more: Math.max(0, total - limit) }
    },
    // files_changes (design 4.5): every register entry after `from` up to `to`, oldest first, CHANGES_PAGE a page; the
    // steps of a change still in progress (and of a closed one while kept, with `steps`); changes from before where the
    // register now starts come from git, saying so. Never file text, never a read, never moves the cursor.
    async changesOf(scopeId: number, rel: string, o: { from?: Position; to?: Position; steps?: boolean; page?: number } = {}) {
      if (readOnly) return { entries: [], more: 0, keptFrom: 1, older: null }
      const f = fileRow(scopeId, rel)
      const from = o.from ?? { rev: 0, step: 0 }
      const lo = from.step > 0 ? from.rev - 1 : from.rev
      const all = (q('SELECT * FROM file_changes WHERE scope = ? AND path = ? AND rev > ? AND rev <= ? ORDER BY rev').all(scopeId, rel, lo, o.to?.rev ?? Number.MAX_SAFE_INTEGER) as Row[]).map(entryOf)
      const page = Math.max(0, Math.floor(o.page ?? 0))
      const slice = all.slice(page * CHANGES_PAGE, (page + 1) * CHANGES_PAGE)
      const entries = slice.map((e) => {
        const stepsKept = e.state === 'open' || o.steps ? (q('SELECT * FROM file_steps WHERE scope = ? AND path = ? AND rev = ? AND step > ? ORDER BY step').all(scopeId, rel, e.rev, e.rev === from.rev ? from.step : 0) as Row[]).map(stepOf) : []
        return { ...e, ...(stepsKept.length ? { stepList: stepsKept } : {}) }
      })
      const keptFrom = Number(f?.kept_from ?? 1)
      const older = from.rev + 1 < keptFrom && page === 0 ? await historyOf(scopeId, rel, { limit: 20 }) : null
      return { entries, more: Math.max(0, all.length - (page + 1) * CHANGES_PAGE), keptFrom, older }
    },
    // files_diff (design 4.4): one change (`rev` 9: r8 → r9), one step (`rev` 9b: 9a → 9b), or any two positions
    // (default: `from` the agent's read, `to` now), capped at DIFF_LINES_MAX lines. Never a read.
    async diffOf(scopeId: number, rel: string, o: { rev?: Position; from?: Position; to?: Position }): Promise<{ text: string; truncated: number; from: string; to: string; note?: string }> {
      const row = readOnly ? undefined : scopeRow(scopeId)
      if (!row) return { text: '', truncated: 0, from: '', to: '', note: 'no record of this folder' }
      const scope = scopeInfo(row)
      let a: string | null | 'none'
      let b: string | null | 'none'
      let fromL: string
      let toL: string
      if (o.rev) {
        if (o.rev.step > 0) {
          const s = q('SELECT from_hash, to_hash, deleted FROM file_steps WHERE scope = ? AND path = ? AND rev = ? AND step = ?').get(scopeId, rel, o.rev.rev, o.rev.step) as Row | undefined
          if (!s) return { text: '', truncated: 0, from: '', to: posLabel(o.rev), note: `step ${posLabel(o.rev)} isn't kept any more (its change was compacted): ask for rev ${o.rev.rev} instead` }
          a = s.from_hash ?? 'none'
          b = s.deleted ? 'none' : s.to_hash ?? null
          fromL = o.rev.step > 1 ? posLabel({ rev: o.rev.rev, step: o.rev.step - 1 }) : String(o.rev.rev - 1)
        } else {
          const e = entryRow(scopeId, rel, o.rev.rev)
          if (!e) return { text: '', truncated: 0, from: '', to: posLabel(o.rev), note: `there is no change r${o.rev.rev} in this file's register` }
          a = e.from_hash ?? 'none'
          b = e.to_hash ?? 'none'
          fromL = String(o.rev.rev - 1)
        }
        toL = posLabel(o.rev)
      } else {
        const f = fileRow(scopeId, rel)
        const to = o.to ?? (f ? { rev: Number(f.rev), step: Number(f.step) } : { rev: 0, step: 0 })
        const from = o.from ?? { rev: 0, step: 0 }
        a = hashAt(scopeId, rel, from)
        b = hashAt(scopeId, rel, to)
        fromL = posLabel(from)
        toL = posLabel(to)
      }
      const textOf = async (h: string | null | 'none'): Promise<string | null> => (h === 'none' ? '' : contentOf(scope, rel, h))
      const [ta, tb] = await Promise.all([textOf(a), textOf(b)])
      if (ta === null || tb === null) return { text: '', truncated: 0, from: fromL, to: toL, note: `the text of r${ta === null ? fromL : toL} wasn't kept (it was never committed, or it is not a text file under 1 MB), so this diff can't be shown; files_changes still lists the change` }
      if (ta === tb) return { text: '', truncated: 0, from: fromL, to: toL, note: `r${fromL} and r${toL} have the same content` }
      const c = clipDiff(await unifiedDiff(rel, ta, tb))
      return { text: c.text, truncated: c.truncated, from: fromL, to: toL }
    },

    // ---- C6: the owner's view (design 9; switch files.view) ----

    // The Files tab's marks for one project's folder (`abs`): the files reserved now and the changes in progress, each
    // with its revision, and the helpers' own copies of it. `reserve`: reservations are real (files.reserve on); in C2's
    // shadow a reservation is only what "on" would hold, so it isn't shown. Read only: never a read, never a cursor,
    // nothing written; only a folder already in the record (a look never starts an import). Paths relative to `abs`.
    async viewOf(abs: string, homes: readonly string[], o: { reserve: boolean; numbers?: Numbers; project?: string; at?: number; max?: number }): Promise<FileDeskView | null> {
      if (readOnly || closed) return null
      try {
        const r = await resolveDir(abs, homes)
        if (!r) return null
        const id = scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id
        if (!id) return null
        return viewNow(Number(id), path.resolve(abs), o)
      } catch (e) {
        fault(e, 'view')
        return null
      }
    },
    // The files each of a project's jobs holds now (a live reservation, or a hold kept for its task), for the job rows on
    // the Threads tab: job id → its files, paths relative to the project's folder `abs`. Read only and synchronous (no
    // git): every folder the record keeps, a few indexed look-ups each.
    jobFilesOf(projectId: string, abs: string, o: { numbers?: Numbers; at?: number; max?: number } = {}): Map<string, JobFiles> {
      const out = new Map<string, JobFiles>()
      if (readOnly || closed) return out
      try {
        const at = o.at ?? now()
        const max = o.max ?? JOB_FILES_MAX
        const primary = path.resolve(abs)
        for (const s of q("SELECT DISTINCT s.id, s.root FROM scopes s JOIN reservations r ON r.scope = s.id WHERE r.project = ? AND r.state IN ('live', 'task-hold')").all(projectId) as Row[]) {
          for (const h of reserve.heldIn(Number(s.id), at, { project: projectId })) {
            if (!h.job) continue
            let j = out.get(h.job)
            if (!j) out.set(h.job, (j = { files: [], more: 0 }))
            if (j.files.length >= max) { j.more++; continue }
            const f = fileRow(Number(s.id), h.path)
            j.files.push({ path: shownPath(String(s.root), h.path, primary), rev: f ? posLabel({ rev: Number(f.rev), step: Number(f.step) }) : '1', task: (h.task && o.numbers?.task?.(h.task)) || null, kept: h.kept, until: h.until })
          }
        }
      } catch (e) {
        fault(e, 'job files')
      }
      return out
    },

    // ---- C2: reservations (design 5) ----

    // An edit's automatic reservation (design 5.2), asked in the step before it runs: null when the record has no say
    // (not a file of a folder it keeps, an ignored file, the record off); else the decision. A change made outside
    // Evani.App since the record last looked is registered first, so it cancels a reservation before it is used.
    async reserveAtEdit(e: { id: string; who: Who; abs: string; homes?: readonly string[]; at?: number }): Promise<{ scope: number; rel: string; decision: Decision } | null> {
      if (readOnly || closed || deps.excluded?.(e.abs)) return null
      const at = e.at ?? now()
      try {
        const sr = syncScope(e.abs) ?? (await stepScope(e.abs, e.homes ?? []))
        if (!sr) return null
        const { scope, rel } = sr
        // A change made outside Evani.App since the record last looked is registered first (a stat; a hash only when
        // the stamp moved), so it cancels the reservation before the holder's edit could write over it.
        preCheck(scope, rel, at, e.id)
        if (reserve.holds(e.who, scope, rel, at)) {
          reserve.alive(e.who.agent, at)
          return { scope, rel, decision: { ok: true, granted: [], had: [rel] } }
        }
        const row = scopeRow(scope)
        if (!fileRow(scope, rel) && row && (await ignored(scopeInfo(row), rel))) return null
        return { scope, rel, decision: reserve.decide(e.who, scope, [rel], { at }) }
      } catch (err) {
        fault(err, 'reserve')
        return null
      }
    },
    // ---- C3: every in-place edit checked against the version its agent has (design 7.6) ----

    // Asked in the step before an edit runs, on every engine (Claude Code's Write, Edit, MultiEdit, NotebookEdit; each
    // file of an OpenAI patch). A change made outside Evani.App since the record last looked is registered first (a
    // stat; a hash only when the stamp moved), so it counts as a change the agent hasn't seen. Otherwise read only: a
    // refusal changes nothing. null when the record has no say (not a file of a folder it keeps, the record off); a
    // file the record doesn't hold (new, deleted or ignored) needs no read.
    async staleAtEdit(e: { id: string; who: Who; abs: string; homes?: readonly string[]; at?: number }): Promise<{ scope: number; rel: string; check: StaleCheck } | null> {
      if (readOnly || closed || deps.excluded?.(e.abs)) return null
      const at = e.at ?? now()
      try {
        const sr = syncScope(e.abs) ?? (await stepScope(e.abs, e.homes ?? []))
        if (!sr) return null
        preCheck(sr.scope, sr.rel, at, e.id)
        return { ...sr, check: staleNow(sr.scope, sr.rel, e.who, e.id, at) }
      } catch (err) {
        fault(err, 'stale check')
        return null
      }
    },
    // The version an agent has of a file (its last read, or its own newest change), as the check sees it.
    knownOf(scopeId: number, rel: string, who: Who): { pos: Position; from: KnownFrom } | null {
      return readOnly ? null : knownPos(scopeId, rel, who)
    },

    // files_reserve (design 4.5, 5.2): up to 20 files of one folder, all or nothing; `wait`: a refusal because someone
    // holds one becomes a place in its queue that is served by itself (see waitFor).
    reserveFiles(who: Who, scopeId: number, rels: readonly string[], o: { wait?: boolean; at?: number } = {}): Decision | null {
      if (readOnly || closed) return null
      try {
        return reserve.decide(who, scopeId, rels, o)
      } catch (err) {
        fault(err, 'reserve')
        return null
      }
    },
    releaseFiles(who: Who, scopeId: number, rels: readonly string[] | null, why: 'released' | 'accepted' = 'released', at?: number): string[] {
      if (readOnly || closed) return []
      try {
        return reserve.release(who, scopeId, rels, why, at)
      } catch (err) {
        fault(err, 'release')
        return []
      }
    },
    // The S0 record's agent.ended (or a session seen ending): its reservations become holds for its task now.
    endAgent(agent: string, at?: number): number {
      if (readOnly || closed) return 0
      try {
        return reserve.endAgent(agent, at)
      } catch (err) {
        fault(err, 'end agent')
        return 0
      }
    },
    // C4's late-submission check (design 7.2 step 3), built with the reservations it checks.
    fenceCheck(scopeId: number, rel: string, agent: string, fence: number, at?: number) {
      if (readOnly) return { ok: false as const, why: 'none' as const }
      return reserve.fenceCheck(scopeId, rel, agent, fence, at)
    },
    // The reservations themselves: life signs, news, waits, who holds what (the hooks, the tools and S1 read these).
    get reservations(): Reservations { return reserve },

    // ---- C4: guarded acceptance (design 7) ----

    // files_submit: the checks, then one change set joining the main version, or why not (never throws).
    submit(inp: SubmitInput): Promise<SubmitOutcome> {
      return acceptance().submit(inp)
    },
    // Start-up recovery's run (tests wait for it), and another one on demand.
    recovered(): Promise<number> { return recovering },
    // ---- C5: copies made by Evani.App (fileDeskCopiesCore.ts) ----
    get copies(): CopiesDesk { return copies() },
    copiesRecovered(): Promise<number> { return recoveringCopies },
    // A path in a copy made by Evani.App → its copy, and the same file in the main version (design 5.2), from memory.
    copyAt: copyAtFn,
    // An edit in a copy (design 5.2): its file in the main version is reserved for the agent at its first edit; the copy's
    // base stands for the read (the acceptance's newer-revision check is the guard there, as C4's submissions do).
    reserveInCopy(who: Who, abs: string, at = now()): { scope: number; rel: string; decision: Decision } | null {
      if (readOnly || closed) return null
      const hit = copyAtFn(abs)
      if (!hit) return null
      try {
        return { scope: hit.scope, rel: hit.rel, decision: reserve.decide(who, hit.scope, [hit.rel], { at, known: () => true }) }
      } catch (e) {
        fault(e, 'reserve in copy')
        return null
      }
    },
    // A read in its own copy of a file its task hasn't changed there counts as reading the version the copy holds
    // (design 4.1), recorded off the step path; anything else in a copy is its own work, not a read of the main version.
    noteCopyRead(who: Who, abs: string, at = now()): void {
      if (readOnly || closed) return
      const hit = copyAtFn(abs)
      if (!hit || !who.task || hit.row.task !== who.task || !hit.row.base) return
      const sc = scopeRow(hit.scope)
      if (!sc || sc.converting) return
      void track((async () => {
        let bytes: Buffer
        try {
          const st = await fs.promises.stat(abs)
          if (!st.isFile() || st.size > SYNC_HASH_MAX) return
          bytes = await fs.promises.readFile(abs)
        } catch { return }
        const blob = blobId(bytes)
        if (blob !== (await baseBlob(String(sc.root), hit.row.base!, hit.rel))) return
        const pos = acceptance().posOfBlob(hit.scope, hit.rel, blob)
        if (pos.rev <= 0) return
        tx(() => readTx(hit.scope, hit.rel, who, at, pos))
      })().catch((e) => fault(e, 'copy read')))
    },
    // Is `abs` a file of a git folder's main version that isn't ignored (a helper with a copy is steered off it)?
    async mainFileOf(abs: string, homes: readonly string[] = []): Promise<{ scope: number; rel: string } | null> {
      if (readOnly || closed) return null
      const sr = await scopeAndRel(abs, homes).catch(() => null)
      if (!sr) return null
      const sc = scopeRow(sr.scope)
      if (!sc || sc.kind !== 'git') return null
      if (await ignored(scopeInfo(sc), sr.rel)) return null
      return sr
    },
    recoverAcceptances(): Promise<number> { return readOnly || closed ? Promise.resolve(0) : acceptance().recover() },
    submission(id: string) { return readOnly ? null : acceptance().submission(id) },
    get acceptance(): Acceptance { return acceptance() },
    // A Read or an edit of a file an acceptance is writing this moment: a promise that settles once it is written and
    // recorded (well under a second); null when nothing is being written there.
    applyingAt(abs: string): Promise<void> | null {
      if (!applyingNow.size) return null
      for (const [scope, rels] of applyingNow) {
        const row = scopeRow(scope)
        const rel = row ? relOf(String(row.root), abs) : null
        if (rel && rels.has(rel)) {
          return new Promise<void>((res) => { const list = appliedWaiters.get(scope) ?? []; list.push(res); appliedWaiters.set(scope, list) })
        }
      }
      return null
    },

    // ---- Direct writes (tests, and later steps' own paths: C4's acceptance) ----

    // One change set several files' steps join (pass its seq to record): an acceptance's files together (C4).
    openChangeSet(scopeId: number, c: { kind: string; who?: Who; commit?: string | null; summary?: string; at?: number }): number {
      return tx(() => newChangeSet(scopeId, { ...c, at: c.at ?? now() }))
    },
    record(scopeId: number, rel: string, s: StepInput): { rev: number; step: number; seq: number } {
      return tx(() => recordTx(scopeId, rel, s))
    },
    recordRead(scopeId: number, rel: string, who: Who, at = now()): boolean {
      return tx(() => readTx(scopeId, rel, who, at))
    },
    // For tests and support: the raw database (read it, never write it from outside this module).
    sql(text: string, ...params: (string | number | null)[]): Row[] {
      return db.prepare(text).all(...params) as Row[]
    }
  }

  // ---- In-step helpers ----

  // The scope of a path from what is already known (no git call): for the pre-edit check inside the step.
  // Only the file's own folder, as already resolved: a parent's answer could belong to another (nested) repository.
  function syncScope(abs: string): { scope: number; rel: string } | null {
    const hit = dirCache.get(path.dirname(path.resolve(abs)))
    if (!hit?.r) return null
    const id = scopeIdByKey.get(hit.r.key)
    if (!id) return null
    const rel = relOf(hit.r.root, abs)
    return rel ? { scope: id, rel } : null
  }

  // The scope of a path from its folder (one git call the first time); never an import on the step path.
  async function stepScope(abs: string, homes: readonly string[]): Promise<{ scope: number; rel: string } | null> {
    const r = await resolveDir(abs, homes)
    const id = r ? scopeIdByKey.get(r.key) ?? (q('SELECT id FROM scopes WHERE key = ?').get(r.key) as Row | undefined)?.id : undefined
    const rel = r ? relOf(r.root, abs) : null
    if (!id || !rel) return null
    scopeIdByKey.set(r!.key, Number(id))
    return { scope: Number(id), rel }
  }

  // ---- C3: the version an agent has, and the in-place edit check (design 7.6) ----

  // A position with a closed change's "whole" (step 0) read as its last step, so two positions compare in order.
  // (Function declarations: this part of the module sits after the desk's return, so only hoisted ones exist.)
  function fullPos(scope: number, rel: string, p: Position): Position {
    if (p.step > 0) return p
    const e = entryRow(scope, rel, p.rev)
    return { rev: p.rev, step: e && e.state === 'closed' ? Number(e.steps) : 0 }
  }
  function later(a: Position, b: Position): boolean {
    return a.rev > b.rev || (a.rev === b.rev && a.step > b.step)
  }

  // What an agent has of a file: the later of its last read and its own newest change (its own steps are what it wrote,
  // so they count as read: design 7.6). Never what it was told (FILES-002): a note moves no read.
  function knownPos(scope: number, rel: string, who: Who): { pos: Position; from: KnownFrom } | null {
    const r = q('SELECT rev, step FROM reads WHERE scope = ? AND agent = ? AND path = ?').get(scope, who.agent, rel) as Row | undefined
    let best: { pos: Position; from: KnownFrom } | null = r ? { pos: fullPos(scope, rel, { rev: Number(r.rev), step: Number(r.step) }), from: 'read' } : null
    const s = q('SELECT rev, step FROM file_steps WHERE scope = ? AND path = ? AND by_agent = ? ORDER BY rev DESC, step DESC LIMIT 1').get(scope, rel, who.agent) as Row | undefined
    const own: Position | null = s ? { rev: Number(s.rev), step: Number(s.step) } : null
    // A compacted change whose steps are gone: its own when it made every step of it.
    let ownWhole: Position | null = null
    for (const e of q('SELECT rev, steps, agents, outside, placeholder FROM file_changes WHERE scope = ? AND path = ? ORDER BY rev DESC LIMIT 3').all(scope, rel) as Row[]) {
      if (own && Number(e.rev) <= own.rev) break
      const agents = !e.outside && !e.placeholder ? parse<string[]>(e.agents, []) : []
      if (agents.length === 1 && agents[0] === who.agent) { ownWhole = { rev: Number(e.rev), step: Number(e.steps) }; break }
    }
    for (const p of [own, ownWhole]) if (p && (!best || later(p, best.pos))) best = { pos: p, from: 'own' }
    // A read still on its way into the record, of a version the record knew then.
    const row = scopeRow(scope)
    const rr = row ? recentReads.get(readKey(who.agent, path.join(String(row.root), rel))) : undefined
    if (rr?.pos) {
      const p = fullPos(scope, rel, rr.pos)
      if (!best || later(p, best.pos)) best = { pos: p, from: 'read' }
    }
    return best
  }

  // Another agent's edit of this file on its way into the record (its step began, its change not recorded yet).
  function editLanding(scope: number, rel: string, agent: string, editId: string, at: number): PendingEdit | null {
    for (const e of edits.values()) if (e.id !== editId && e.scope === scope && e.rel === rel && !e.done && e.who.agent !== agent && (e.ended !== null || at - e.began < EDIT_OPEN_MS)) return e
    return null
  }

  // The check itself, after preCheck brought the record up to the disk. The fresh path is a few indexed lookups.
  function staleNow(scope: number, rel: string, who: Who, editId: string, at: number): StaleCheck {
    const f = fileRow(scope, rel)
    if (!f || f.deleted) return { ok: true, why: 'new' } // a new file needs no read (an ignored one isn't held at all)
    const cur: Position = { rev: Number(f.rev), step: Number(f.step) }
    const row = scopeRow(scope)
    const abs = row ? path.join(String(row.root), rel) : ''
    let disk: string | null | undefined
    const diskStamp = (): string | null => {
      if (disk === undefined) { try { disk = stampOf(fs.statSync(abs)) } catch { disk = null } }
      return disk
    }
    const rr = abs ? recentReads.get(readKey(who.agent, abs)) : undefined
    // A read on its way into the record, of exactly what the disk holds now: it has the current version.
    const readsDisk = (): boolean => !!rr?.stamp && rr.stamp === diskStamp()
    // Another agent's edit is on disk but not in the record yet (preCheck leaves it to that edit's own step): the
    // record lags the disk, so whatever position the agent has, its copy misses that edit.
    const landing = editLanding(scope, rel, who.agent, editId, at)
    if (landing && diskStamp() !== (f.stamp ?? null) && !readsDisk()) {
      return { ok: false, why: 'busy', now: cur, by: { agent: landing.who.agent, project: landing.who.project, role: landing.who.role, engine: landing.who.engine ?? null, job: landing.who.job ?? null, task: landing.who.task ?? null, title: landing.who.taskTitle ?? null } }
    }
    const known = knownPos(scope, rel, who)
    if (known && samePlace(known.pos, cur, (rev) => { const e = entryRow(scope, rel, rev); return e ? Number(e.steps) : null })) return { ok: true, why: 'fresh' }
    if (readsDisk()) return { ok: true, why: 'fresh' }
    if (!known) return { ok: false, why: 'unread', now: cur }
    // The same bytes as the version it has (the changes since undid each other): its copy is current.
    const had = hashAt(scope, rel, known.pos)
    if (had && had !== 'none' && f.hash && had === f.hash) return { ok: true, why: 'same' }
    // Every change since the version it has, not only the newest (design 3.6): its own are what it wrote.
    const items = sinceOf(scope, rel, known.pos)
    if (!items.length) return { ok: true, why: 'fresh' }
    // Shown as a note shows them (C1): a position at a closed change's last step is that change ("r2", not "r2d"), and
    // an outside run still open is its change ("r4", not "r4a": nobody's task is working on it).
    const k = known.pos.step > 0 ? entryRow(scope, rel, known.pos.rev) : undefined
    const knownShown = k && k.state === 'closed' && known.pos.step >= Number(k.steps) ? { rev: known.pos.rev, step: 0 } : known.pos
    const top = items[items.length - 1]
    const nowShown = cur.step > 0 && top?.entry.outside && top.entry.rev === cur.rev ? { rev: cur.rev, step: 0 } : cur
    return { ok: false, why: 'stale', now: nowShown, known: knownShown, knownFrom: known.from, items, keptFrom: Number(f.kept_from ?? 1) }
  }

  function preCheck(scopeId: number, rel: string, at: number, editId: string): void {
    // C4: an acceptance is writing this folder right now (its change set's number and positions are taken): nothing is
    // registered from the step; the change is seen by the next look.
    if (applyingNow.has(scopeId)) return
    // An earlier edit of this file still on its way into the record (its step queued): its change is its own, not outside.
    for (const e of edits.values()) if (e.id !== editId && e.scope === scopeId && e.rel === rel && !e.done) return
    const f = fileRow(scopeId, rel)
    if (!f || f.deleted) return
    const row = scopeRow(scopeId)
    if (!row || row.converting) return
    const abs = path.join(String(row.root), rel)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      return
    }
    const stamp = stampOf(st)
    if (stamp === f.stamp || st.size > SYNC_HASH_MAX) return
    let bytes: Buffer
    try {
      bytes = fs.readFileSync(abs)
    } catch {
      return
    }
    const hash = row.kind === 'folder' ? sha256(bytes) : blobId(bytes)
    if (hash === f.hash) {
      tx(() => q('UPDATE files SET stamp = ? WHERE scope = ? AND path = ?').run(stamp, scopeId, rel))
      return
    }
    // Someone else's change (a shell step, or outside Evani.App) is recorded first, so the edit's step holds only the edit.
    const a = attribute(scopeId, rel, st.mtimeMs, at, editId)
    tx(() => recordTx(scopeId, rel, { who: a.who, kind: a.kind, hash, stamp, summary: summaryOf({ kind: a.kind, by: a.who.task ? 'its task' : 'an agent' }), interfaces: [], at }))
    if (bytes.length <= CONTENT_MAX && !bytes.subarray(0, 8000).includes(0)) keepContent(hash, bytes.toString('utf8'))
  }

  // ---- C6: the owner's view of one folder (viewOf), from the record as it stands ----
  function viewNow(scope: number, primaryRoot: string, o: { reserve: boolean; numbers?: Numbers; project?: string; at?: number; max?: number }): FileDeskView | null {
    const sc = scopeRow(scope)
    if (!sc) return null
    const at = o.at ?? now()
    const n = o.numbers ?? {}
    const root = String(sc.root)
    // The project's folder is the record's folder (the usual case): paths as they are, all inside.
    const same = canon(root) === canon(primaryRoot)
    const files = new Map<string, ViewFile>()
    const revOf = q('SELECT rev, step FROM files WHERE scope = ? AND path = ?')
    const place = (rel: string, rev?: Position): ViewFile => {
      let f = files.get(rel)
      if (!f) {
        let shown = rel
        let inside = true
        if (!same) {
          const abs = path.join(root, rel)
          const r = path.relative(primaryRoot, abs)
          inside = !!r && !r.startsWith('..') && !path.isAbsolute(r)
          shown = posix(inside ? r : abs)
        }
        const fr = rev ? null : (revOf.get(scope, rel) as Row | undefined)
        f = { path: shown, inside, rev: posLabel(rev ?? (fr ? { rev: Number(fr.rev), step: Number(fr.step) } : { rev: 1, step: 0 })) }
        files.set(rel, f)
      }
      return f
    }
    // Many files share a holder: its words are worked out once.
    const whoMemo = new Map<string, ReturnType<typeof viewWho>>()
    const whoOf = (h: Holder) => {
      const k = `${h.project}\u0000${h.role ?? ''}\u0000${h.engine ?? ''}\u0000${h.job ?? ''}\u0000${h.task ?? ''}\u0000${h.title ?? ''}`
      let w = whoMemo.get(k)
      if (!w) whoMemo.set(k, (w = viewWho(h, n, o.project)))
      return w
    }
    // A task's change in progress (an outside edit isn't anyone's work in progress: the register tells it as it is):
    // only the columns the view shows, with the file's revision in the same look.
    for (const row of q(`SELECT c.path, c.rev, c.steps, c.by_role, c.engine, c.project, c.job, c.task, c.task_title, c.first_at, c.last_at, f.rev AS frev, f.step AS fstep
        FROM file_changes c LEFT JOIN files f ON f.scope = c.scope AND f.path = c.path
        WHERE c.scope = ? AND c.state = 'open' AND c.outside = 0 AND c.placeholder = 0 ORDER BY c.last_seq DESC LIMIT 400`).all(scope) as Row[]) {
      const h: Holder = { agent: '', project: String(row.project ?? ''), role: row.by_role ?? null, engine: row.engine ?? null, job: row.job ?? null, task: row.task ?? null, title: row.task_title ?? null }
      const steps = Number(row.steps)
      const fileAt = row.frev == null ? undefined : { rev: Number(row.frev), step: Number(row.fstep) }
      place(String(row.path), fileAt).changing = { by: whoOf(h), rev: posLabel({ rev: Number(row.rev), step: steps }), steps, since: Number(row.first_at), at: Number(row.last_at) }
    }
    if (o.reserve) {
      for (const h of reserve.heldIn(scope, at)) place(h.path).reserved = { by: whoOf(h), since: h.since, until: h.until, kept: h.kept, waiting: h.waiting, fence: h.fence }
    }
    // Reserved first, then the newest.
    const newest = (f: ViewFile) => Math.max(f.reserved?.since ?? 0, f.changing?.at ?? 0)
    const all = [...files.values()].sort((a, b) => Number(!!b.reserved) - Number(!!a.reserved) || newest(b) - newest(a) || (a.path < b.path ? -1 : 1))
    const max = o.max ?? VIEW_FILES_MAX
    // C5: the helpers' own copies of this folder, in use or kept for work that isn't in the main version yet. A copy
    // keeps no title or engine of its own: its task's newest reservation or change says them, when there is one.
    const face = (task: string): { title: string | null; engine: string | null } => {
      const r = q('SELECT title, engine FROM reservations WHERE task = ? ORDER BY granted_at DESC LIMIT 1').get(task) as Row | undefined
      if (r && (r.title || r.engine)) return { title: r.title ?? null, engine: r.engine ?? null }
      const e = q("SELECT task_title, engine FROM file_changes WHERE task_key = ? ORDER BY last_seq DESC LIMIT 1").get(`task:${task}`) as Row | undefined
      return { title: e?.task_title ?? null, engine: e?.engine ?? null }
    }
    const copiesOut: ViewCopy[] = copies().list(scope).filter((c) => c.state === 'making' || c.state === 'live' || c.state === 'held').map((c) => ({
      label: c.label,
      by: viewWho({ agent: c.agent ?? `task:${c.task}`, project: c.project ?? '', role: 'helper', job: c.job, task: c.task, ...face(c.task) }, n, o.project),
      state: c.state === 'held' ? 'kept' : 'in-use',
      why: c.state === 'held' ? c.why : null,
      branch: c.branch,
      folder: c.folder,
      since: c.madeAt
    }))
    return { files: all.slice(0, max), more: Math.max(0, all.length - max), copies: copiesOut, reserving: o.reserve, at }
  }
}

// The function or class around an edit, from the nearest declaration above where its new text sits.
function enclosingName(text: string, newText: string): string | null {
  const at = text.indexOf(newText)
  if (at < 0) return null
  const before = text.slice(0, at).split('\n').slice(-200).reverse()
  for (const line of before) {
    const names = interfacesOf(`+${line}`, 1)
    if (names.length) return names[0]
  }
  return null
}
