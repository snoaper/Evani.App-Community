// Evani.commons: Start again for one block (one asset in one style), and its undo, Put back (10 Dec 2026).
//
// The owner, in Evani.Dev's chat (10 Dec 2026, 05:47:59Z): "The the soil, the short grass, the turf, and the volumetric
// looking clouds, they need to be completely deleted so that I can start again. I guess the distance fog is kind of okay."
// Nothing could retire an item before: a column's removal keeps its rounds with their block, the old tab's stored
// reference has no remove, and an own lock is made again or put back. Start again retires, for one block and its style
// only, and deletes nothing:
//   - its rounds: hidden from every read of the ledger (ledger.ts `block.retired`); their records and files stay;
//   - its record: the block record keeps its kind and parts and loses its versions (live, local, held, claim), so the
//     Tree shows it not started; the record as it was rides in the event for Put back;
//   - its stored reference(s): moved out of the shared reference store into that store's own `retired` record
//     (commonsGlobalCore.ts retireRefs), which also keeps a stale copy from merging them back;
//   - its own files in the blocks' home: its own lock (.evani/commons/own/<block>), the old tab's lock copy
//     (.evani/commons/locked/<asset>/<style>) and its packages (.evani/commons/out and evani/commons/out,
//     <block>-<version>), moved into a holding folder, .evani/commons/retired/<block>/<n>/files/, with a record of every
//     file and its SHA-256. A link anywhere on their way is refused (never followed: Bible SAFE-48).
// While it stands the heartbeat folds nothing of the block in and writes no record of it, the lock restore leaves it
// alone, and its old rounds are never handed in or read back from a receipt. It is started again by a new column of the
// block (the owner's Add column or Go); its old rounds stay retired then. Put back (`block.restored`) undoes it exactly:
// the files go back where they were (checked against the record, never over a file that is there now), the store
// entries go back, and the block's record is the one it had; only while nothing of the block was started again since.
//
// Safe under any failure (the third safety review, 10 Dec 2026: S1 two runs at once undoing each other, S2 an undo
// re-retiring under other ids, S3 the app closed between steps):
//   - One run at a time on a blocks' home: every Start again, Put back, order run and recovery takes its turn in this
//     process (one queue per home, its real path) and holds the home's lock file, .evani/commons/retired/lock.json, made
//     with an exclusive create. The lock names its program and is let go of when the run ends, however it ends, and when
//     the program exits; one left by a program that is gone (killed, or the app closed) is taken over by the next run.
//   - A journal, .evani/commons/retired/journal.json, written before each step (the files, the store, the log line): it
//     names the run (its id rides in the log line), every file move and every store entry the run will make, with the
//     store entries' ids chosen before anything is written. Only what a journal lists is ever moved back by an undo.
//   - Recovery (`recoverStartAgain`, at the desk's opening, before anything else of the project; and first in every run):
//     a journal left by a run that did not end is settled by what the log says. Its line in the log: the run is finished
//     (its files and entries where the line says). Not in the log: the run is undone (its own moves only). Can't be told
//     yet (a write the ledger could not finish, so the disk may hold more than it shows): nothing is moved, and every run
//     is refused until the log is read again. Recovery never writes the log: it only makes the files and the store agree
//     with it, so it can never retire or put back anything by itself.
//   - A run that fails before its line is written undoes itself the same way (its own moves, from its journal).
// The two files of the home's bookkeeping are the only ones Start again removes or replaces (its lock, made and let go
// of by the same run; its journal, kept beside as journal.last.json once settled); nothing of the owner's is deleted.
//
// The four items of the owner's words are retired once, by START_AGAIN_ORDERS, when the blocks' home's desk opens and no
// column of the block is left (Evani.Dev removes its columns itself). Distance fog and Sun and moon are never in it.
//
// No Electron here; tests: tests/commonsFlow/startAgain.test.mjs, startAgainFaults.test.mjs, startAgainRecovery.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import type { BlockRecord } from '../../shared/commonsRecords.ts'
import { LedgerRefusal, retiredRecord, type Ledger, type LedgerLine, type RetireEntry } from './ledger.ts'
// A ledger refusal given before anything was written (an undo is safe); any other failure may have reached the disk.
const PRE_WRITE: readonly string[] = ['writer-held', 'lost-lock', 'read-only', 'closed', 'log-damaged', 'bad-event', 'bad-record', 'too-big', 'broken']

export const HOLDING_FOLDER = ['.evani', 'commons', 'retired'] as const
export const MANIFEST = 'manifest.json'
export const LOCK_FILE = 'lock.json'
export const JOURNAL_FILE = 'journal.json'
const JOURNAL_LAST = 'journal.last.json'
const FILES = 'files'
// A lock whose program shows no sign of life for this long is taken over even if a program with its id runs.
export const HOME_LOCK_STALE_MS = 600_000
const SAME_START_SLACK_MS = 2_000
const OP_RE = /^sa-[0-9a-f]{16}$/

// ---------------------------------------------------------------------------------------------------------------------
// 1. The block's own files, and the holding folder
// ---------------------------------------------------------------------------------------------------------------------

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')
const relOf = (parts: readonly string[]): string => parts.join('/')
const fullOf = (home: string, rel: string): string => path.join(home, ...rel.split('/'))
const clip = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const errText = (error: unknown): string => clip((error as Error)?.message ?? error, 160)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// The files and folders that are this block's alone in its home (relative, with "/"), sorted.
export function ownFilesOf(home: string, block: string): string[] {
  if (!BLOCK_RE.test(block)) return []
  const [asset, style] = block.split('@')
  const out: string[] = []
  for (const rel of [relOf(['.evani', 'commons', 'own', block]), relOf(['.evani', 'commons', 'locked', asset, style])]) if (there(fullOf(home, rel))) out.push(rel)
  const pack = new RegExp(`^${escapeRe(block)}-[0-9a-f]{12}(?:\\.load\\.json)?$`)
  for (const dir of [['.evani', 'commons', 'out'], ['evani', 'commons', 'out']]) {
    let names: string[] = []
    try {
      names = fs.readdirSync(fullOf(home, relOf(dir)))
    } catch {
      continue
    }
    for (const n of names) if (pack.test(n)) out.push(relOf([...dir, n]))
  }
  return out.sort()
}

export interface HeldFile {
  rel: string
  sha256: string
  bytes: number
}
export interface HeldMove {
  // Where it was (relative to the home), and whether it was a folder.
  from: string
  dir: boolean
  // Every file in it (a file: itself), relative to `from` ('' for a file).
  files: HeldFile[]
}
export interface HoldManifest {
  v: 1
  block: string
  at: string
  why: string
  // 'moving' while its files are on their way in, 'held' once the retirement is in the log, 'returned' once they went
  // back (a Put back, or an undone try).
  state: 'moving' | 'held' | 'returned'
  moves: HeldMove[]
  // What a recovery found that it left as it is (something made new in a place since): never written over, kept here.
  notes?: { at: string; note: string }[]
}

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const within = (base: string, full: string): boolean => {
  const b = caseless ? path.resolve(base).toLowerCase() : path.resolve(base)
  const f = caseless ? path.resolve(full).toLowerCase() : path.resolve(full)
  return f === b || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// Every file under `full` (itself when a file), with its hash; or why not (a link anywhere is refused, never followed).
function walk(full: string, under = ''): HeldFile[] | string {
  let st: fs.Stats
  try {
    st = fs.lstatSync(full)
  } catch (error) {
    return `${under || path.basename(full)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`
  }
  if (st.isSymbolicLink()) return `${under || path.basename(full)} is a link, which Start again never follows or moves`
  if (st.isFile()) {
    try {
      const body = fs.readFileSync(full)
      return [{ rel: under, sha256: sha256(body), bytes: body.length }]
    } catch (error) {
      return `${under || path.basename(full)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`
    }
  }
  if (!st.isDirectory()) return `${under || path.basename(full)} is neither a file nor a folder`
  const out: HeldFile[] = []
  let names: string[]
  try {
    names = fs.readdirSync(full).sort()
  } catch (error) {
    return `${under || path.basename(full)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`
  }
  for (const name of names) {
    const got = walk(path.join(full, name), under === '' ? name : `${under}/${name}`)
    if (typeof got === 'string') return got
    out.push(...got)
  }
  return out
}
const stableFiles = (files: HeldFile[]): string => JSON.stringify([...files].sort((a, b) => (a.rel < b.rel ? -1 : 1)).map((f) => [f.rel, f.sha256, f.bytes]))
function there(full: string): boolean {
  try {
    fs.lstatSync(full)
    return true
  } catch {
    return false
  }
}
// Whether what is at `rel` now is exactly what a move lists.
const sameAsListed = (home: string, rel: string, mv: HeldMove): boolean => {
  const now = walk(fullOf(home, rel))
  return typeof now !== 'string' && stableFiles(now) === stableFiles(mv.files)
}
// What a folder holds: nothing there, only folders, any file, or a link (never followed).
function contents(full: string): 'none' | 'empty' | 'files' | 'link' {
  let st: fs.Stats
  try {
    st = fs.lstatSync(full)
  } catch {
    return 'none'
  }
  if (st.isSymbolicLink()) return 'link'
  if (!st.isDirectory()) return 'files'
  let found: 'empty' | 'files' = 'empty'
  for (const name of fs.readdirSync(full)) {
    const c = contents(path.join(full, name))
    if (c === 'link') return 'link'
    if (c === 'files') found = 'files'
  }
  return found
}

// The whole way from the home to `rel` (a relative path with "/"): every part of it that exists is a real folder or file,
// never a link (a junction counts as one), and the deepest part that exists is really inside the home. Checked before
// anything on that way is read, made or moved, so nothing is ever followed out of the project (Bible SAFE-48).
export function safeWay(home: string, rel: string): boolean {
  let realHome: string
  try {
    realHome = fs.realpathSync.native(home)
  } catch {
    return false
  }
  let cur = home
  let deepest = home
  for (const part of rel.split('/')) {
    if (part === '' || part === '.' || part === '..' || /[\\:]/.test(part)) return false
    cur = path.join(cur, part)
    let st: fs.Stats
    try {
      st = fs.lstatSync(cur)
    } catch {
      break
    }
    if (st.isSymbolicLink()) return false
    deepest = cur
  }
  try {
    return within(realHome, fs.realpathSync.native(deepest))
  } catch {
    return false
  }
}

// Whether `rel` is one of the block's own places (the ones ownFilesOf lists): a holding record can name no other.
export function isOwnPlace(block: string, rel: unknown): boolean {
  if (!BLOCK_RE.test(block) || typeof rel !== 'string') return false
  const [asset, style] = block.split('@')
  if (rel === relOf(['.evani', 'commons', 'own', block]) || rel === relOf(['.evani', 'commons', 'locked', asset, style])) return true
  const pack = new RegExp(`^(?:\\.evani|evani)/commons/out/${escapeRe(block)}-[0-9a-f]{12}(?:\\.load\\.json)?$`)
  return pack.test(rel)
}

// A JSON file written whole or not at all (a copy beside it, then renamed over it).
function writeJsonFile(full: string, value: unknown): void {
  const tmp = `${full}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, full)
}
const writeManifest = (home: string, held: string, m: HoldManifest): void => {
  if (!safeWay(home, `${held}/${MANIFEST}`)) throw new Error(`the holding folder ${held} is not inside the project (a link on its way)`)
  writeJsonFile(path.join(fullOf(home, held), MANIFEST), m)
}
// The record is a note of what was meant; where each file really is decides (every reader checks each move in both
// places). So a record that could not be rewritten never misleads: the next reader finds where each file is.
const tryWriteManifest = (home: string, held: string, m: HoldManifest): boolean => {
  try {
    writeManifest(home, held, m)
    return true
  } catch {
    return false
  }
}
export function readManifest(home: string, held: string): HoldManifest | null {
  try {
    if (!safeWay(home, `${held}/${MANIFEST}`)) return null
    const m = JSON.parse(fs.readFileSync(path.join(fullOf(home, held), MANIFEST), 'utf8')) as HoldManifest
    return m && m.v === 1 && Array.isArray(m.moves) ? m : null
  } catch {
    return null
  }
}

// Where one listed move really is: 'held' (in the holding folder, exactly as listed, its place empty), 'placed' (in its
// own place, not in the holding folder), 'gone' (in neither), 'both' (held, and something made new in its place since),
// or why it can't be told (not one of the block's own places, a link on a way, a held file changed).
type MoveWhere = { at: 'held' | 'placed' | 'gone' | 'both' } | { at: 'bad'; why: string }
function whereIs(home: string, heldRel: string, block: string, mv: HeldMove): MoveWhere {
  if (!isObj(mv) || !isOwnPlace(block, mv.from) || !Array.isArray(mv.files)) return { at: 'bad', why: `the holding record names ${clip((mv as { from?: unknown } | null)?.from, 120)}, which is not one of ${block}’s own places` }
  const inHoldRel = `${heldRel}/${FILES}/${mv.from}`
  if (!safeWay(home, inHoldRel)) return { at: 'bad', why: `the holding folder’s way to ${mv.from} has a link or leaves the project` }
  if (!safeWay(home, mv.from)) return { at: 'bad', why: `the way to ${mv.from} has a link or leaves the project` }
  const inHold = there(fullOf(home, inHoldRel))
  const inPlace = there(fullOf(home, mv.from))
  if (inHold && inPlace) return { at: 'both' }
  if (!inHold) return { at: inPlace ? 'placed' : 'gone' }
  const got = walk(fullOf(home, inHoldRel))
  if (typeof got === 'string') return { at: 'bad', why: `${mv.from} in the holding folder: ${got}` }
  if (stableFiles(got) !== stableFiles(mv.files)) return { at: 'bad', why: `${mv.from} in the holding folder is not what was moved there (its files changed)` }
  return { at: 'held' }
}

// One move into the holding folder, or out of it to its place: every way checked just before, never over anything that
// is there. Answers why not, or null once it moved.
function moveIn(home: string, held: string, mv: HeldMove): string | null {
  const toRel = `${held}/${FILES}/${mv.from}`
  try {
    if (!safeWay(home, toRel) || !safeWay(home, mv.from)) return `the way to ${mv.from} has a link or leaves the project`
    if (there(fullOf(home, toRel))) return `the holding folder already has ${mv.from}`
    fs.mkdirSync(path.dirname(fullOf(home, toRel)), { recursive: true })
    if (!safeWay(home, toRel)) return `the holding folder’s way to ${mv.from} has a link or leaves the project`
    fs.renameSync(fullOf(home, mv.from), fullOf(home, toRel))
    return null
  } catch (error) {
    return `${mv.from} could not be moved into the holding folder (${errText(error)})`
  }
}
function moveOut(home: string, held: string, mv: HeldMove): string | null {
  const fromRel = `${held}/${FILES}/${mv.from}`
  try {
    if (!safeWay(home, fromRel) || !safeWay(home, mv.from)) return `the way to ${mv.from} has a link or leaves the project`
    if (there(fullOf(home, mv.from))) return `${mv.from} is there again (something new was made in its place), so nothing is put back over it`
    fs.mkdirSync(path.dirname(fullOf(home, mv.from)), { recursive: true })
    if (!safeWay(home, mv.from)) return `the way to ${mv.from} has a link or leaves the project`
    fs.renameSync(fullOf(home, fromRel), fullOf(home, mv.from))
    return null
  } catch (error) {
    return `${mv.from} could not be put back (${errText(error)})`
  }
}

// The holding folder a retirement takes and the moves it makes: the block's own files as they are now (each walked:
// a link anywhere refuses). The folder: the first number from `n0` that no retirement in the log names and that holds
// no file (an earlier try that was undone leaves only empty folders and its record, which is kept beside); one that
// still holds files (kept aside by a recovery that would not write over something new) is passed over.
function planHold(home: string, block: string, n0: number, named: ReadonlySet<string>): { ok: true; held: string | null; moves: HeldMove[]; reuse: boolean } | { ok: false; why: string } {
  const rels = ownFilesOf(home, block)
  if (rels.length === 0) return { ok: true, held: null, moves: [], reuse: false }
  const moves: HeldMove[] = []
  for (const rel of rels) {
    if (!safeWay(home, rel)) return { ok: false, why: `${rel} is not inside the project (a link on its way), so nothing was moved` }
    const files = walk(fullOf(home, rel))
    if (typeof files === 'string') return { ok: false, why: `${files}: nothing was moved` }
    moves.push({ from: rel, dir: fs.lstatSync(fullOf(home, rel)).isDirectory(), files })
  }
  for (let n = Math.max(1, n0); n < n0 + 1000; n++) {
    const held = relOf([...HOLDING_FOLDER, block, String(n)])
    if (named.has(held)) continue
    if (!safeWay(home, `${held}/${FILES}`)) return { ok: false, why: `the holding folder ${held} is not inside the project (a link on its way), so nothing was moved` }
    const has = contents(fullOf(home, `${held}/${FILES}`))
    if (has === 'link') return { ok: false, why: `the holding folder ${held} has a link in it, which Start again never follows, so nothing was moved` }
    if (has === 'files') continue
    const m = readManifest(home, held)
    if (m !== null && m.block !== block) continue
    return { ok: true, held, moves, reuse: m !== null }
  }
  return { ok: false, why: `no free holding folder for ${block}, so nothing was moved` }
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. One run at a time on a blocks' home: its queue in this process, and its lock file
// ---------------------------------------------------------------------------------------------------------------------

interface LockNote {
  pid: number
  token: string
  at: string
}
export interface LockLook {
  pidAlive?: (pid: number) => boolean
  // When the program with that id started (ms), or null when it can't be told (commons/pidStart.ts realPidStarted): a
  // lock older than its holder's program was left by another program that had the same id.
  pidStarted?: (pid: number) => Promise<number | null>
  now?: () => number
}
export type HomeLock = { ok: true; drop: () => void; beat: () => void; how: 'taken' | 'taken-over' } | { ok: false; why: string }

function realPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}
// A lock file's note, its text and when it was last written; null when there is none. A note that can't be read keeps
// its file's own time (a lock being written right now is fresh, never taken over at once: the fourth review's L2); a
// file whose time can't be read counts as fresh.
function readLockNote(file: string): { note: LockNote | null; text: string; mtimeMs: number } | null {
  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(file).mtimeMs
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { note: null, text: '', mtimeMs: Number.POSITIVE_INFINITY }
  }
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
    const v: unknown = JSON.parse(text)
    const ok = isObj(v) && Number.isInteger(v.pid) && typeof v.token === 'string' && typeof v.at === 'string'
    return { note: ok ? (v as unknown as LockNote) : null, text, mtimeMs }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { note: null, text, mtimeMs }
  }
}
// The locks this program holds now (their tokens), and their let-go, run when it exits however it exits normally.
const liveTokens = new Set<string>()
const dropsOnExit = new Set<() => void>()
let exitHooked = false
function dropOnExit(drop: () => void): void {
  dropsOnExit.add(drop)
  if (exitHooked) return
  exitHooked = true
  process.once('exit', () => {
    for (const d of [...dropsOnExit]) d()
  })
}
async function holderGone(note: LockNote, look: LockLook): Promise<boolean> {
  // This program: its own lock only while one of its runs holds it (one left by a run of it that was cut short is gone).
  if (note.pid === process.pid) return !liveTokens.has(note.token)
  if (!(look.pidAlive ?? realPidAlive)(note.pid)) return true
  const took = Date.parse(note.at)
  if (!Number.isFinite(took)) return false
  const started = await (look.pidStarted ?? (async () => null))(note.pid).catch(() => null)
  return started !== null && started > took + SAME_START_SLACK_MS
}

// Takes the blocks' home's lock (.evani/commons/retired/lock.json), or says who has it. Its file is made with an
// exclusive create; one whose program is gone (or quiet for HOME_LOCK_STALE_MS) is taken over, and two programs taking
// it over at once are told apart by the token in the file. `drop` lets go of it (only while the file is still this
// run's); it is also let go of when this program exits.
export async function takeHomeLock(home: string, look: LockLook = {}): Promise<HomeLock> {
  const dirRel = relOf(HOLDING_FOLDER)
  const rel = `${dirRel}/${LOCK_FILE}`
  const now = look.now ?? Date.now
  if (!safeWay(home, rel)) return { ok: false, why: `the holding folder ${dirRel} is not inside the project (a link on its way)` }
  try {
    fs.mkdirSync(fullOf(home, dirRel), { recursive: true })
  } catch (error) {
    return { ok: false, why: `the holding folder ${dirRel} could not be made (${errText(error)})` }
  }
  if (!safeWay(home, rel)) return { ok: false, why: `the holding folder ${dirRel} is not inside the project (a link on its way)` }
  const file = fullOf(home, rel)
  const token = crypto.randomBytes(16).toString('hex')
  const mine = JSON.stringify({ pid: process.pid, token, at: new Date(now()).toISOString() })
  let how: 'taken' | 'taken-over' = 'taken'
  try {
    fs.writeFileSync(file, mine, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, why: `the blocks’ home’s lock could not be written (${errText(error)})` }
    const atOnce = 'another run took this blocks’ home’s lock at the same moment'
    const held = readLockNote(file)
    if (held) {
      const quiet = now() - held.mtimeMs >= HOME_LOCK_STALE_MS
      if (!quiet && (held.note === null || !(await holderGone(held.note, look)))) {
        return { ok: false, why: held.note ? `another run (program ${held.note.pid}, since ${held.note.at}) is starting an item again or putting one back in this blocks’ home` : 'another run is taking this blocks’ home’s lock' }
      }
      // Taken over: the note judged gone is moved aside by one rename (of two programs at once, one moves it), checked to
      // be that very note (one made new meanwhile is put back where it was, never taken), then dropped (the gone run's
      // lock file, like the lock's own let-go).
      const aside = `${file}.${token}.gone`
      try {
        fs.renameSync(file, aside)
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, why: `the blocks’ home’s lock could not be taken over (${errText(e2)})` }
      }
      if (there(aside)) {
        let moved = ''
        try {
          moved = fs.readFileSync(aside, 'utf8')
        } catch {
          moved = '\u0000'
        }
        if (moved !== held.text) {
          try {
            fs.linkSync(aside, file)
          } catch {
            // One was made in its place meanwhile: that one holds the lock.
          }
          try {
            fs.rmSync(aside, { force: true })
          } catch {
            // A spare name of a live note; its holder's own file is the one above.
          }
          return { ok: false, why: atOnce }
        }
        try {
          fs.rmSync(aside, { force: true })
        } catch {
          // Left beside: a gone run's note, never read again.
        }
      }
    }
    // Made new with an exclusive create, as a first lock is: of two programs at once, one has it.
    try {
      fs.writeFileSync(file, mine, { flag: 'wx' })
    } catch (e3) {
      return { ok: false, why: (e3 as NodeJS.ErrnoException).code === 'EEXIST' ? atOnce : `the blocks’ home’s lock could not be taken over (${errText(e3)})` }
    }
    how = 'taken-over'
  }
  const after = readLockNote(file)
  if (!after?.note || after.note.token !== token) return { ok: false, why: 'another run took this blocks’ home’s lock at the same moment' }
  liveTokens.add(token)
  const drop = (): void => {
    dropsOnExit.delete(drop)
    liveTokens.delete(token)
    try {
      // The lock file is this run's own bookkeeping (made by it above): the one file Start again removes.
      if (readLockNote(file)?.note?.token === token) fs.rmSync(file, { force: true })
    } catch {
      // Left behind: the next run takes it over (this program no longer holds it).
    }
  }
  dropOnExit(drop)
  const beat = (): void => {
    try {
      if (readLockNote(file)?.note?.token === token) {
        const t = new Date(now())
        fs.utimesSync(file, t, t)
      }
    } catch {
      // The next run looks at its program first.
    }
  }
  return { ok: true, drop, beat, how }
}

// Each blocks' home's queue in this program, by its real path (a junction to it is the same home).
const queues = new Map<string, Promise<void>>()
const homeKey = (home: string | null): string => {
  if (home === null) return '(no home)'
  let p = path.resolve(home)
  try {
    p = fs.realpathSync.native(home)
  } catch {
    // Not there (yet): its path as given.
  }
  return caseless ? p.toLowerCase() : p
}
// Runs `work` when the home's turn comes and its lock is held; lets go of both however it ends.
async function inTurn<T>(deps: StartAgainDeps, busy: (why: string) => T, work: (lock: Extract<HomeLock, { ok: true }> | null) => Promise<T>): Promise<T> {
  const key = homeKey(deps.home)
  const before = queues.get(key) ?? Promise.resolve()
  let done: () => void = () => {}
  const mine = new Promise<void>((resolve) => (done = resolve))
  const tail = before.then(() => mine)
  queues.set(key, tail)
  try {
    await before
    let lock: Extract<HomeLock, { ok: true }> | null = null
    if (deps.home !== null) {
      const l = await takeHomeLock(deps.home, deps.look ?? {})
      if (!l.ok) return busy(l.why)
      lock = l
    }
    try {
      return await work(lock)
    } finally {
      lock?.drop()
    }
  } finally {
    done()
    if (queues.get(key) === tail) queues.delete(key)
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. The journal, and the recovery of a run cut short
// ---------------------------------------------------------------------------------------------------------------------

// The shared reference store's part (commonsGlobalCore.ts): the entries of one block in its style, moved out and back,
// each under the id its run's journal named before anything was written.
export interface RefMove {
  key: string
  ak: string
  id: string
  // What the asset key held (its item, backups and prompt) as one hash.
  sha256: string
}
// A store entry as a journal lists it: an undo of a Put back takes it out again with its own time and reason.
type JournalRef = RefMove & { at?: string; why?: string }
export interface RefStorePart {
  plan(block: string): { key: string; ak: string; sha256: string }[]
  retire(block: string, meta: { at: string; why: string }, only: readonly JournalRef[], lenient?: boolean): { moved: RefMove[]; left: string[] }
  restore(block: string, moves: readonly RefMove[], mode?: 'strict' | 'check' | 'lenient'): { ok: true; left: string[]; metas: Record<string, { at: string; why: string }> } | { ok: false; why: string }
}
export interface StartAgainDeps {
  ledger: Pick<Ledger, 'block' | 'rounds' | 'columns' | 'retired' | 'retirements' | 'append'> & Partial<Pick<Ledger, 'writable'>>
  // The blocks' home (the engine checkout whose folders hold the block's own files, its lock and its journal), or null
  // (no files are moved, nothing is journaled: only the log changes, in one line).
  home: string | null
  refs?: RefStorePart | null
  log?: (line: string) => void
  // How the home's lock tells whether its holder still runs (tests; the app hands in pidStart.ts realPidStarted).
  look?: LockLook
}
export interface StartAgainAsk {
  block: string
  at: string
  who: LedgerLine['who']
  why: string
  // The owner's own words it was done on, and when (the orchestrator's, or a one-off order).
  said?: { quote: string; at: string } | null
  order?: string
}
export type StartAgainAnswer = { ok: true; words: string; seq: number; held: string | null; rounds: number; refs: number } | { ok: false; code: string; words: string }
export type PutBackAnswer = { ok: true; words: string; seq: number } | { ok: false; code: string; words: string }

export interface Journal {
  v: 1
  op: 'retire' | 'restore'
  // The run's id: it rides in the run's log line (data.op), so a recovery tells whether the line was written.
  id: string
  block: string
  at: string
  who: string
  why: string
  // The holding folder (relative), or null; and for a Put back, the retirement it undoes (its seq).
  held: string | null
  of: number | null
  // Everything the run moves, listed before the first move: Start again, the block's files it takes into the holding
  // folder and the store entries it takes out; Put back, the held files it puts back and the entries it puts back.
  moves: HeldMove[]
  refs: JournalRef[]
  // The step it is at (written before each): 'files', 'refs', then 'log' (the line is being written).
  step: 'files' | 'refs' | 'log'
}
const journalRel = (): string => relOf([...HOLDING_FOLDER, JOURNAL_FILE])
const heldRe = (block: string): RegExp => new RegExp(`^\\.evani/commons/retired/${escapeRe(block)}/[1-9][0-9]{0,5}$`)
function journalProblem(j: unknown): string | null {
  if (!isObj(j) || j.v !== 1 || (j.op !== 'retire' && j.op !== 'restore') || typeof j.id !== 'string' || !OP_RE.test(j.id) || typeof j.block !== 'string' || !BLOCK_RE.test(j.block)) return 'it names no run or block'
  if (typeof j.at !== 'string' || typeof j.who !== 'string' || typeof j.why !== 'string') return 'it has no time, who or why'
  if (j.held !== null && !(typeof j.held === 'string' && heldRe(j.block).test(j.held))) return 'its holding folder is not the block’s own'
  if (!Array.isArray(j.moves) || !Array.isArray(j.refs) || (j.step !== 'files' && j.step !== 'refs' && j.step !== 'log')) return 'its moves cannot be read'
  if (j.op === 'restore' ? !Number.isSafeInteger(j.of) : j.of !== null) return 'it does not name the retirement it undoes'
  if (j.held === null && j.moves.length > 0) return 'it lists moves without a holding folder'
  return null
}
function readJournal(home: string): { j: Journal | null } | { bad: string } {
  if (!safeWay(home, journalRel())) return { bad: `the journal of this blocks’ home (${journalRel()}) has a link on its way, which Start again never follows` }
  let text: string
  try {
    text = fs.readFileSync(fullOf(home, journalRel()), 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { j: null } : { bad: `the journal of this blocks’ home could not be read (${errText(error)})` }
  }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { bad: `the journal of this blocks’ home (${journalRel()}) is not whole: it is left as it is for a look` }
  }
  const bad = journalProblem(v)
  return bad === null ? { j: v as Journal } : { bad: `the journal of this blocks’ home (${journalRel()}) can't be used (${bad}): it is left as it is for a look` }
}
function writeJournal(home: string, j: Journal): void {
  if (!safeWay(home, journalRel())) throw new Error(`the journal’s way (${journalRel()}) has a link or leaves the project`)
  writeJsonFile(fullOf(home, journalRel()), j)
}
// A settled journal is kept beside as the last one (replacing the one before): nothing more of the run is to be done.
function closeJournal(home: string, j: Journal): void {
  try {
    const now = readJournal(home)
    if ('j' in now && now.j !== null && now.j.id === j.id && safeWay(home, relOf([...HOLDING_FOLDER, JOURNAL_LAST]))) fs.renameSync(fullOf(home, journalRel()), fullOf(home, relOf([...HOLDING_FOLDER, JOURNAL_LAST])))
  } catch {
    // Left: the next run settles it again, and finds everything already where it belongs.
  }
}

const verbOf = (j: Journal): string => (j.op === 'retire' ? 'Start again' : 'Put back')
// Whether the run's log line was written: true, false, or null when it can't be told yet (the ledger could not finish a
// write, so the disk may hold the line without the ledger showing it; once the log is read again, it can).
// 'over': the line is in the log and the log has moved on since (that retirement was put back or started again, or the
// block was retired again after the Put back): a journal of it is stale (a copy brought back from somewhere), and
// nothing of it is moved any more (the fourth review's L1).
function lineLanded(ledger: StartAgainDeps['ledger'], j: Journal): boolean | null | 'over' {
  const rs = ledger.retirements(j.block)
  if (j.op === 'retire') {
    const r = rs.find((x) => x.op === j.id)
    if (r !== undefined) return r.restored === null && !r.started ? true : 'over'
  } else {
    const r = rs.find((x) => x.seq === j.of)
    if (r !== undefined && r.restored !== null) return rs.some((x) => x.seq > (r.restored as { seq: number }).seq) ? 'over' : true
  }
  if (j.step !== 'log') return false
  const why = typeof ledger.writable === 'function' ? ledger.writable() : null
  return why === null ? false : null
}

// Makes the files and the store agree with the log for one run: `landed` (its line is in the log) finishes it, else it
// is undone. Only the moves and entries its journal lists, and of those only where they really are now: a move already
// where it belongs is left; one whose place holds something made new since is never written over (both are kept, and
// the holding record notes it). Fails (to be tried again) on a link, a held file that changed, or a move that can't be
// made now.
function settle(deps: StartAgainDeps, j: Journal, landed: boolean): { ok: true; notes: string[] } | { ok: false; why: string } {
  const home = deps.home as string
  // Where the run's things belong now: in the holding folder and the store's retired record (a Start again whose line
  // is in the log, or a Put back whose line is not), or back in their places.
  const intoHold = (j.op === 'retire') === landed
  const notes: string[] = []
  if (j.held !== null) {
    for (const mv of intoHold ? j.moves : [...j.moves].reverse()) {
      const w = whereIs(home, j.held, j.block, mv)
      if (w.at === 'bad') return { ok: false, why: w.why }
      if (w.at === 'both') {
        notes.push(`${mv.from} is in ${j.held} and something made new since is in its place: both are kept as they are`)
        continue
      }
      if (w.at === 'gone') {
        notes.push(`${mv.from} is in neither its place nor ${j.held}`)
        continue
      }
      if (intoHold) {
        if (w.at === 'held') continue
        if (!sameAsListed(home, mv.from, mv)) {
          notes.push(`${mv.from} in its place is not the one listed (made new since): it stays where it is`)
          continue
        }
        const why = moveIn(home, j.held, mv)
        if (why !== null) return { ok: false, why }
      } else {
        if (w.at === 'placed') continue
        const why = moveOut(home, j.held, mv)
        if (why !== null) return { ok: false, why }
      }
    }
  }
  if (j.refs.length > 0) {
    if (!deps.refs) return { ok: false, why: 'the shared reference store is not open here' }
    try {
      if (intoHold) {
        const r = deps.refs.retire(j.block, { at: j.at, why: j.why }, j.refs, true)
        for (const ak of r.left) notes.push(`${ak}’s stored reference changed since it was looked at: it stays in the store`)
      } else {
        const r = deps.refs.restore(j.block, j.refs, 'lenient')
        if (!r.ok) return { ok: false, why: r.why }
        for (const ak of r.left) notes.push(`a new reference for ${ak} was stored since: the old one stays kept in the store’s retired record`)
      }
    } catch (error) {
      return { ok: false, why: `the shared reference store could not be written (${errText(error)})` }
    }
  }
  if (j.held !== null) {
    const m = readManifest(home, j.held)
    if (m !== null && m.block === j.block) {
      m.state = intoHold ? 'held' : 'returned'
      if (notes.length > 0) m.notes = [...(Array.isArray(m.notes) ? m.notes : []), ...notes.map((note) => ({ at: j.at, note: clip(note, 300) }))]
      tryWriteManifest(home, j.held, m)
    }
  }
  return { ok: true, notes }
}

// A run the home's journal says did not end, finished or undone by what the log says (the first thing every run does,
// and the desk's opening). Its outcome is logged in plain words.
function settlePending(deps: StartAgainDeps): { ok: true; words: string | null } | { ok: false; why: string } {
  if (deps.home === null) return { ok: true, words: null }
  const r = readJournal(deps.home)
  if ('bad' in r) return { ok: false, why: r.bad }
  const j = r.j
  if (j === null) return { ok: true, words: null }
  const landed = lineLanded(deps.ledger, j)
  if (landed === null) return { ok: false, why: `An earlier ${verbOf(j)} of ${j.block} (${j.at}) could not finish writing its log line: whether it is in the log shows once the log is read again (when Evani.App starts), and it is finished or undone then` }
  if (landed === 'over') {
    closeJournal(deps.home, j)
    const words = `${verbOf(j)} of ${j.block} (${j.at}) left a journal the log has moved on from since: nothing of it was moved`
    deps.log?.(`[commons] ${words}`)
    return { ok: true, words }
  }
  const s = settle(deps, j, landed)
  if (!s.ok) return { ok: false, why: `An earlier ${verbOf(j)} of ${j.block} (${j.at}) was cut short and is not settled yet (${s.why}); it is tried again at the next press and when Evani.App starts` }
  closeJournal(deps.home, j)
  const words = clip(`${verbOf(j)} of ${j.block} (${j.at}) was cut short; ${landed ? 'its log line was written, so it was finished' : 'its log line was never written, so what it had moved was put back as it was'}${s.notes.length ? `. Left as they are: ${s.notes.join('; ')}` : ''}`, 600)
  deps.log?.(`[commons] ${words}`)
  return { ok: true, words }
}

// ---------------------------------------------------------------------------------------------------------------------
// 4. Start again and Put back
// ---------------------------------------------------------------------------------------------------------------------

const no = (code: string, words: string): { ok: false; code: string; words: string } => ({ ok: false, code, words: clip(words, 420) })
const newOpId = (): string => `sa-${crypto.randomBytes(8).toString('hex')}`
// A store entry's id: made from the block, its asset key and the run, so only that run's journal names it.
const refIdOf = (block: string, ak: string, op: string): string => `rt-${sha256(`${block}\n${ak}\n${op}`).slice(0, 16)}`
const cantWrite = (ledger: StartAgainDeps['ledger']): string | null => (typeof ledger.writable === 'function' ? ledger.writable() : null)

// What stands in the way of retiring the block now, or null.
export function retireProblem(ledger: StartAgainDeps['ledger'], block: string): string | null {
  if (typeof block !== 'string' || !BLOCK_RE.test(block)) return 'that is not a block id (“<asset>@<style>”)'
  const standing = ledger.retired(block)
  if (standing !== null) return `${block} was retired already (${standing.at}); Put back undoes it`
  const cols = Object.values(ledger.columns()).filter((c) => c.block === block).map((c) => c.column)
  if (cols.length > 0) return `${block} still has ${cols.length === 1 ? 'a column' : 'columns'} (${cols.join(', ')}): remove ${cols.length === 1 ? 'it' : 'them'} in the Workshop first`
  return null
}

// A run that could not finish before its line was written: what its journal lists goes back as it was.
function undoRun(deps: StartAgainDeps, j: Journal | null, code: string, why: string, nothing: string): { ok: false; code: string; words: string } {
  if (j === null || deps.home === null) return no(code, `${why}. ${nothing}`)
  // Refused before writing: its line is not in the log (a line found there all the same is never undone here).
  const l = lineLanded(deps.ledger, j)
  if (l === true || l === 'over') return no(code, `${why}. Its log line is written all the same; it is finished at the next press and when Evani.App starts`)
  const s = settle(deps, j, false)
  if (!s.ok) return no(code, `${why}. ${nothing} yet: what it moved is put back at the next press and when Evani.App starts (${s.why})`)
  closeJournal(deps.home, j)
  return no(code, `${why}. ${nothing}${s.notes.length ? ` (left as they are: ${s.notes.join('; ')})` : ''}`)
}

async function retireNow(deps: StartAgainDeps, ask: StartAgainAsk, lock: Extract<HomeLock, { ok: true }> | null): Promise<StartAgainAnswer> {
  const { ledger, home } = deps
  const block = ask.block
  const nothing = 'Nothing was retired'
  const first = settlePending(deps)
  if (!first.ok) return no('pending', `${first.why}. ${nothing}`)
  const bad = retireProblem(ledger, block)
  if (bad !== null) return no('refused', `${bad}. ${nothing}`)
  const cant = cantWrite(ledger)
  if (cant !== null) return no('ledger', `The log can't be written now (${cant}). ${nothing}`)
  if (home === null && deps.refs) return no('files', `The blocks’ home is not open here (Start again keeps its journal there). ${nothing}`)
  const rounds = Object.keys(ledger.rounds(block)).sort()
  const before: BlockRecord | null = ledger.block(block)
  const id = newOpId()
  // The plan, all of it before anything moves: the files, then the store entries (ids chosen now).
  let held: string | null = null
  let moves: HeldMove[] = []
  let reuse = false
  if (home !== null) {
    let p: ReturnType<typeof planHold>
    try {
      p = planHold(home, block, ledger.retirements(block).length + 1, new Set(ledger.retirements(block).map((r) => r.held).filter((x): x is string => typeof x === 'string')))
    } catch (error) {
      return no('files', `Its files could not be looked at (${errText(error)}). ${nothing}`)
    }
    if (!p.ok) return no('files', `${p.why}. ${nothing}`)
    ;({ held, moves, reuse } = p)
  }
  let refs: RefMove[] = []
  if (deps.refs) {
    try {
      refs = deps.refs.plan(block).map((x) => ({ key: x.key, ak: x.ak, id: refIdOf(block, x.ak, id), sha256: x.sha256 }))
    } catch (error) {
      return no('refs', `Its stored references could not be looked at (${errText(error)}). ${nothing}`)
    }
  }
  const j: Journal | null = home !== null && (moves.length > 0 || refs.length > 0) ? { v: 1, op: 'retire', id, block, at: ask.at, who: ask.who, why: clip(ask.why, 400), held, of: null, moves, refs, step: 'files' } : null
  if (j !== null) {
    try {
      writeJournal(home as string, j)
    } catch (error) {
      return no('journal', `Start again could not write its journal (${errText(error)}). ${nothing}`)
    }
  }
  // 1. Its own files into the holding folder (its record first, so Put back knows every file and its hash).
  if (home !== null && held !== null) {
    try {
      fs.mkdirSync(fullOf(home, `${held}/${FILES}`), { recursive: true })
      if (!safeWay(home, `${held}/${FILES}`)) throw new Error(`the holding folder ${held} is not inside the project (a link on its way)`)
      if (reuse) fs.renameSync(path.join(fullOf(home, held), MANIFEST), path.join(fullOf(home, held), `manifest.returned-${Date.now()}.json`))
      writeManifest(home, held, { v: 1, block, at: ask.at, why: clip(ask.why, 400), state: 'moving', moves })
    } catch (error) {
      return undoRun(deps, j, 'files', `Its holding folder could not be made ready (${errText(error)})`, nothing)
    }
    for (const mv of moves) {
      const why = moveIn(home, held, mv)
      if (why !== null) return undoRun(deps, j, 'files', `Its files could not be moved (${why})`, nothing)
    }
  }
  // 2. Its stored references out of the shared store, under the ids its journal names.
  if (refs.length > 0 && deps.refs && j !== null) {
    try {
      j.step = 'refs'
      writeJournal(home as string, j)
      deps.refs.retire(block, { at: ask.at, why: clip(ask.why, 400) }, refs, false)
    } catch (error) {
      return undoRun(deps, j, 'refs', `Its stored references could not be moved (${errText(error)})`, nothing)
    }
  }
  // 3. The log line: its rounds hidden, its record without this PC's part.
  if (j !== null) {
    try {
      j.step = 'log'
      writeJournal(home as string, j)
    } catch (error) {
      return undoRun(deps, j, 'journal', `Start again could not write its journal (${errText(error)})`, nothing)
    }
  }
  const words = clip(`Start again: ${block}${rounds.length ? `, its ${rounds.length} round${rounds.length === 1 ? '' : 's'}` : ''}, its local record${refs.length ? `, ${refs.length} stored reference${refs.length === 1 ? '' : 's'}` : ''}${held ? ' and its own files' : ''} retired (nothing deleted${held ? `; the files are kept in ${held}` : ''}); Put back undoes it.${ask.said ? ` The owner’s words (${ask.said.at}): “${clip(ask.said.quote, 120)}”` : ''}`, 400)
  lock?.beat()
  let seq: number
  try {
    const [e] = await ledger.append(
      { at: ask.at, who: ask.who, type: 'block.retired', words, data: { block, rounds, before, held, refs, why: clip(ask.why, 400), op: id, ...(ask.said ? { said: { quote: clip(ask.said.quote, 2000), at: ask.said.at } } : {}), ...(ask.order ? { order: ask.order } : {}) } },
      before === null ? {} : { block: retiredRecord(before) }
    )
    seq = e.seq
  } catch (error) {
    const msg = clip((error as Error)?.message, 200) || 'The log could not be written'
    if (error instanceof LedgerRefusal && PRE_WRITE.includes(error.code)) return undoRun(deps, j, 'ledger', msg, nothing)
    // A write that failed may have reached the disk: nothing is undone now. The journal stays; once the log is read
    // again (when Evani.App starts) the recovery finishes it or undoes it, and until then every run waits.
    return no('ledger', `${msg}. It may or may not be retired: its files and stored references stay set aside until the log is read again, when Evani.App finishes it or undoes it by itself`)
  }
  // Done: the record says held, and the journal is settled.
  if (home !== null && held !== null) {
    const m = readManifest(home, held)
    if (m !== null) tryWriteManifest(home, held, { ...m, state: 'held' })
  }
  if (j !== null) closeJournal(home as string, j)
  deps.log?.(`[commons] ${words}`)
  return { ok: true, words, seq, held, rounds: rounds.length, refs: refs.length }
}

async function putBackNow(deps: StartAgainDeps, ask: { block: string; at: string; who: LedgerLine['who']; why: string }, lock: Extract<HomeLock, { ok: true }> | null): Promise<PutBackAnswer> {
  const { ledger, home } = deps
  const block = ask.block
  const nothing = 'Nothing was put back'
  if (typeof block !== 'string' || !BLOCK_RE.test(block)) return no('bad-arguments', `that is not a block id (“<asset>@<style>”). ${nothing}`)
  const first = settlePending(deps)
  if (!first.ok) return no('pending', `${first.why}. ${nothing}`)
  const r: RetireEntry | null = ledger.retired(block)
  if (r === null) {
    const last = ledger.retirements(block).at(-1)
    if (last && last.restored === null && last.started) return no('started', `${block} was started again since it was retired, so its old rounds are not put back over the new work. ${nothing}`)
    return no('not-retired', `${block} is not retired: there is nothing to put back`)
  }
  if (JSON.stringify(ledger.block(block)) !== JSON.stringify(r.after)) return no('changed', `${block}’s record changed since it was retired, so it is not put back over that. ${nothing}`)
  const cant = cantWrite(ledger)
  if (cant !== null) return no('ledger', `The log can't be written now (${cant}). ${nothing}`)
  // The plan, all of it checked before anything moves: the held files still to go back (one already back exactly is
  // left), and the store entries (each still in the store's retired record and its places empty).
  let moves: HeldMove[] = []
  if (r.held !== null) {
    if (home === null) return no('files', `${block}’s files are in ${r.held} of the blocks’ home, which is not open here. ${nothing}`)
    if (!safeWay(home, `${r.held}/${FILES}`)) return no('files', `the holding folder ${r.held} is not inside the project (a link on its way). ${nothing}`)
    const m = readManifest(home, r.held)
    if (m === null) return no('files', `the holding folder ${r.held} has no record of what it holds. ${nothing}`)
    if (m.block !== block) return no('files', `the holding folder ${r.held} holds another block’s files. ${nothing}`)
    for (const mv of m.moves) {
      const w = whereIs(home, r.held, block, mv)
      if (w.at === 'bad') return no('files', `${w.why}. ${nothing}`)
      if (w.at === 'both') return no('files', `${mv.from} is there again (something new was made in its place) while it is also in the holding folder, so nothing is put back over it. ${nothing}`)
      if (w.at === 'gone') return no('files', `${mv.from} is missing from the holding folder. ${nothing}`)
      if (w.at === 'placed') {
        if (sameAsListed(home, mv.from, mv)) continue
        return no('files', `${mv.from} is missing from the holding folder, and its place holds something else. ${nothing}`)
      }
      moves.push(mv)
    }
  }
  const all = (Array.isArray(r.refs) ? (r.refs as RefMove[]) : []).filter((m) => isObj(m) && typeof m.key === 'string' && typeof m.ak === 'string' && typeof m.id === 'string' && typeof m.sha256 === 'string')
  let refs: JournalRef[] = []
  if (all.length > 0) {
    if (!deps.refs) return no('refs', `Its stored references could not be put back (the shared reference store is not open here). ${nothing}`)
    if (home === null) return no('refs', `The blocks’ home is not open here (Put back keeps its journal there). ${nothing}`)
    let c: ReturnType<RefStorePart['restore']>
    try {
      c = deps.refs.restore(block, all, 'check')
    } catch (error) {
      return no('refs', `Its stored references could not be put back (${errText(error)}). ${nothing}`)
    }
    if (!c.ok) return no('refs', `Its stored references could not be put back (${c.why}). ${nothing}`)
    const metas = c.metas
    // Only the entries this run moves (ones back already are not its own to take out again on an undo).
    refs = all.filter((m) => metas[m.id] !== undefined).map((m) => ({ key: m.key, ak: m.ak, id: m.id, sha256: m.sha256, at: metas[m.id].at, why: metas[m.id].why }))
  }
  const id = newOpId()
  const j: Journal | null = home !== null && (moves.length > 0 || refs.length > 0) ? { v: 1, op: 'restore', id, block, at: ask.at, who: ask.who, why: clip(ask.why, 400), held: r.held, of: r.seq, moves, refs, step: 'files' } : null
  if (j !== null) {
    try {
      writeJournal(home as string, j)
    } catch (error) {
      return no('journal', `Put back could not write its journal (${errText(error)}). ${nothing}`)
    }
  }
  // 1. The files back where they were.
  if (home !== null && r.held !== null) {
    for (const mv of moves) {
      const why = moveOut(home, r.held, mv)
      if (why !== null) return undoRun(deps, j, 'files', `Its files could not be put back (${why})`, nothing)
    }
  }
  // 2. The store entries back.
  if (all.length > 0 && deps.refs && j !== null) {
    try {
      j.step = 'refs'
      writeJournal(home as string, j)
      const back = deps.refs.restore(block, all, 'strict')
      if (!back.ok) return undoRun(deps, j, 'refs', `Its stored references could not be put back (${back.why})`, nothing)
    } catch (error) {
      return undoRun(deps, j, 'refs', `Its stored references could not be put back (${errText(error)})`, nothing)
    }
  }
  // 3. The log line: its rounds and record as they were.
  if (j !== null) {
    try {
      j.step = 'log'
      writeJournal(home as string, j)
    } catch (error) {
      return undoRun(deps, j, 'journal', `Put back could not write its journal (${errText(error)})`, nothing)
    }
  }
  const words = clip(`Put back: ${block}${r.rounds.length ? `, its ${r.rounds.length} round${r.rounds.length === 1 ? '' : 's'}` : ''}, its local record${all.length ? `, ${all.length} stored reference${all.length === 1 ? '' : 's'}` : ''}${r.held ? ' and its own files' : ''} are back as they were before Start again (${r.at})`, 400)
  lock?.beat()
  let seq: number
  try {
    const [e] = await ledger.append({ at: ask.at, who: ask.who, type: 'block.restored', words, data: { block, of: r.seq, why: clip(ask.why, 400), op: id } }, r.before === null ? {} : { block: r.before })
    seq = e.seq
  } catch (error) {
    const msg = clip((error as Error)?.message, 200) || 'The log could not be written'
    if (error instanceof LedgerRefusal && PRE_WRITE.includes(error.code)) return undoRun(deps, j, 'ledger', msg, nothing)
    return no('ledger', `${msg}. It may or may not be put back: its files and stored references stay as they are now until the log is read again, when Evani.App finishes it or undoes it by itself`)
  }
  if (home !== null && r.held !== null) {
    const m = readManifest(home, r.held)
    if (m !== null) tryWriteManifest(home, r.held, { ...m, state: 'returned' })
  }
  if (j !== null) closeJournal(home as string, j)
  deps.log?.(`[commons] ${words}`)
  return { ok: true, words, seq }
}

// Start again for one block, in the home's turn (one run at a time; an earlier run cut short is settled first).
export function startAgain(deps: StartAgainDeps, ask: StartAgainAsk): Promise<StartAgainAnswer> {
  // A refusal the log alone gives (a column left, retired already) needs no turn and makes nothing; in its turn the run
  // asks again.
  const bad = retireProblem(deps.ledger, ask.block)
  if (bad !== null) return Promise.resolve(no('refused', `${bad}. Nothing was retired`))
  return inTurn<StartAgainAnswer>(deps, (why) => no('busy', `${why}. Nothing was retired; press again in a minute`), (lock) => retireNow(deps, ask, lock))
}
// Put back for one block, in the home's turn.
export function putBack(deps: StartAgainDeps, ask: { block: string; at: string; who: LedgerLine['who']; why: string }): Promise<PutBackAnswer> {
  return inTurn<PutBackAnswer>(deps, (why) => no('busy', `${why}. Nothing was put back; press again in a minute`), (lock) => putBackNow(deps, ask, lock))
}
// The recovery when a blocks' home's desk opens: a run the app's closing cut short is finished or undone by what the
// log says (before anything else of the project runs). words: what it did, or null (nothing was waiting).
export function recoverStartAgain(deps: StartAgainDeps): Promise<{ ok: true; words: string | null } | { ok: false; words: string }> {
  // No journal and no lock: nothing waits, and nothing is taken or made (a desk of any project opens this way). A lock
  // left by a program that is gone is taken over and let go of here. A run of this program going on now keeps its
  // journal until it ends; the turn below waits for it, then finds nothing left.
  if (deps.home === null || (!there(fullOf(deps.home, journalRel())) && !there(fullOf(deps.home, relOf([...HOLDING_FOLDER, LOCK_FILE]))))) return Promise.resolve({ ok: true, words: null })
  return inTurn<{ ok: true; words: string | null } | { ok: false; words: string }>(
    deps,
    (why) => ({ ok: false, words: `Start again’s recovery waits: ${why}` }),
    async () => {
      const s = settlePending(deps)
      return s.ok ? { ok: true, words: s.words } : { ok: false, words: s.why }
    }
  )
}

// ---------------------------------------------------------------------------------------------------------------------
// 5. The owner's order of 10 Dec 2026: the four Voxel items, once
// ---------------------------------------------------------------------------------------------------------------------
// His words were checked in Evani.Dev's own transcript (session 5e480349, headed "[Owner message KGEOFNPB: typed by the
// owner in Evani.App (chat)]"). Each block is retired once, ever (its `order` in the log), when the blocks' home's desk
// opens and the block has no column left; a block Put back later is never retired again by this list. Distance fog
// (sky-distance-fog@voxel) and Sun and moon (sky-sun-and-moon-discs@voxel) are not in it, and never may be.
export interface StartAgainOrder {
  id: string
  blocks: readonly string[]
  said: { quote: string; at: string }
  why: string
}
export const START_AGAIN_ORDERS: readonly StartAgainOrder[] = [
  {
    id: 'voxel-fresh-start-2026-12-10',
    blocks: ['material-land-soil-soil-dark-loam@voxel', 'material-soil-dark-loam@voxel', 'vegetation-short-grass@voxel', 'mix-turf@voxel', 'sky-volumetric-looking-clouds@voxel'],
    said: { quote: 'The the soil, the short grass, the turf, and the volumetric looking clouds, they need to be completely deleted so that I can start again. I guess the distance fog is kind of okay.', at: '2026-12-10T05:47:59Z' },
    why: 'The owner’s own words in Evani.Dev’s chat: Soil, Short grass, Turf and Volumetric-looking clouds in the Voxel style are deleted so he can start again (Distance fog and Sun and moon stay)'
  }
]
// Never in an order: the owner kept them.
export const KEPT_BLOCKS: readonly string[] = ['sky-distance-fog@voxel', 'sky-sun-and-moon-discs@voxel']

export interface OrderRun {
  block: string
  done?: string
  waiting?: string
  refused?: string
}
// Runs the orders for the blocks' home, the whole run in one turn: a block done once is never done again; one with a
// column waits for its removal. Two runs (two column removals one after the other) go one after the other: the second
// finds the first's work in the log and leaves it.
// Where one block of an order stands now, by the log (and its files): kept by the owner, done once already, waiting for
// its column's removal, nothing of it to retire, or due.
type OrderState = { is: 'kept' | 'done' | 'nothing' | 'due' } | { is: 'waiting'; why: string }
function orderState(deps: StartAgainDeps, order: StartAgainOrder, block: string): OrderState {
  if (KEPT_BLOCKS.includes(block)) return { is: 'kept' }
  if (deps.ledger.retirements(block).some((r) => r.order === order.id)) return { is: 'done' }
  const cols = Object.values(deps.ledger.columns()).filter((c) => c.block === block)
  if (cols.length > 0) return { is: 'waiting', why: `its column${cols.length === 1 ? '' : 's'} ${cols.map((c) => c.column).join(', ')} must be removed first` }
  const has = Object.keys(deps.ledger.rounds(block)).length > 0 || deps.ledger.block(block) !== null || (deps.home !== null && ownFilesOf(deps.home, block).length > 0)
  return has || deps.refs ? { is: 'due' } : { is: 'nothing' }
}
// Runs the orders for the blocks' home, the whole run in one turn: a block done once is never done again; one with a
// column waits for its removal. Two runs (two column removals one after the other) go one after the other: the second
// finds the first's work in the log and leaves it. With no block due, nothing is taken or made.
export function runStartAgainOrders(deps: StartAgainDeps, at: string, orders: readonly StartAgainOrder[] = START_AGAIN_ORDERS): Promise<OrderRun[]> {
  const pass = async (lock: Extract<HomeLock, { ok: true }> | null, act: boolean): Promise<OrderRun[]> => {
    const out: OrderRun[] = []
    for (const order of orders) {
      for (const block of order.blocks) {
        const s = orderState(deps, order, block)
        if (s.is === 'kept') out.push({ block, refused: 'the owner kept it' })
        else if (s.is === 'waiting') out.push({ block, waiting: s.why })
        else if (s.is === 'due' && act) {
          const a = await retireNow(deps, { block, at, who: 'machine', why: order.why, said: order.said, order: order.id }, lock)
          out.push(a.ok ? { block, done: a.words } : { block, refused: a.words })
        }
      }
    }
    return out
  }
  if (!orders.some((o) => o.blocks.some((b) => orderState(deps, o, b).is === 'due'))) return pass(null, false)
  return inTurn<OrderRun[]>(
    deps,
    (why) => orders.flatMap((o) => o.blocks.filter((b) => !KEPT_BLOCKS.includes(b)).map((block) => ({ block, waiting: `the blocks’ home is busy (${why}); the order runs again at the next column removal or start` }))),
    (lock) => pass(lock, true)
  )
}
