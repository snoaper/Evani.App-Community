// THE HOLD of the kept pictures' store (keptPicturesCore.ts; the Evani Bible, REPO-17): a file a helper's thread shows
// that the store has NO copy of (too big, the store full, the thread past its count, a copy that failed). Its thread
// opens the file itself, so no clean-up may remove it. Every look that ends without a copy leaves a note with `skipped`
// and the real file it means (keptPicturesCore.ts keepOne, capturePicture); this is where every clean-up asks.
//
//   - What is compared is where a file really is: Git Bash, WSL and \\?\ spellings mean their Windows path, a short
//     8.3 name means its long one, and letter case doesn't count.
//   - Unknown is never "nothing held": a note that can't be read, a note that says "no copy" without saying of what,
//     or a part of the store that can't be listed, holds everything until it reads again.
//   - No count limit, and no wait: a note this program writes is held from the moment its write begins (holdHears);
//     one another program writes is seen at the next ask (the store's stamp, which every such write bumps); and the
//     store is looked through again every HOLD_REREAD_MS for anything written some other way.
//
// Reading: the whole store once, then only the thread folders that changed (a folder's own time changes with every
// note written into it). keptHoldsRead does it without holding the program up; clean-ups call it before they ask.
// Only reads the store (and bumps its stamp); never removes anything. Asked by Disk clean-up's deleteItems and its
// check (diskScanCore.ts). Pure Node, no Electron: tests/keptHold.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { runNow, runPaced, type Paced } from './pacedCore'

export const KEPT_HOLD_WHY = 'A helper’s thread shows it and Evani.App has no copy of it, so it stays'
export const KEPT_HOLD_UNKNOWN_WHY = 'Evani.App can’t read its notes of the pictures its threads show just now, so nothing is removed in case a thread shows it'
export const KEPT_STORE_WHY = 'Evani.App keeps the pictures its threads show here, and only their own rule removes them'

// The store's layout, as far as its notes go: <store>/<project>/<thread>/<10 hex>.json (a chip's note) and
// <store>/<project>/<thread>/c/<16 hex>.json (a captured picture's record).
export const KEPT_CAPTURE_DIR = 'c'
const SAFE_ID = /^[A-Za-z0-9_.-]{1,80}$/
export const keptSafeId = (id: string): boolean => SAFE_ID.test(id) && id !== '.' && id !== '..'
const CHIP_NOTE = /^[0-9a-f]{10}\.json$/
const CAPTURE_NOTE = /^[0-9a-f]{16}\.json$/

export const HOLD_STAMP = '.hold-stamp' // in the store's own folder: grows by a byte with every "no copy" note written
const HOLD_REREAD_MS = 60_000 // the store is looked through again at least this often (what the stamp can't tell)
const HOLD_RETRY_MS = 2_000 // a store that couldn't be read is read again after this (it may have been mended)
const HOLD_FRESH_MS = 5_000 // a folder changed this recently is read again next time (a coarse file-time clock)
const HOLD_WALK_MAX = 100_000 // a folder looked through for an older note's file: more than this holds it

const isWin = process.platform === 'win32'
const errCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? ''

// Where it really is (its long name, links followed). Null: it isn't there, or that can't be told.
export function realPlace(p: string): string | null {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}

// Where a written path is on this computer, however it was written: C:\a\b, C:/a/b, Git Bash's /c/a/b, WSL's
// /mnt/c/a/b, Cygwin's /cygdrive/c/a/b, \\?\C:\a\b. Null: it doesn't say (a relative path, or one from a root this
// computer has no drive for, like /tmp/a).
export function writtenPlace(written: unknown): string | null {
  let s = typeof written === 'string' ? written.trim() : ''
  if (!s || s.includes('\0')) return null
  if (!isWin) return path.isAbsolute(s) ? path.resolve(s) : null
  s = s.replace(/^[\\/]{2}\?[\\/](?=[a-zA-Z]:)/, '')
  const unix = /^\/(?:(?:mnt|cygdrive)\/)?([a-zA-Z])(?:\/(.*))?$/.exec(s.replace(/\\/g, '/'))
  if (unix) s = `${unix[1].toUpperCase()}:/${unix[2] ?? ''}`
  return /^[a-zA-Z]:[\\/]/.test(s) || /^[\\/]{2}[^\\/?.]/.test(s) ? path.resolve(s) : null
}

// One spelling for one place: no trailing separator, and no letter case where case doesn't count.
export function placeKey(p: string): string {
  const s = path.resolve(p).replace(/[\\/]+$/, '')
  return isWin ? s.toLowerCase() : s
}

// A place as written and as it really is.
export function placeKeys(written: string): string[] {
  const at = writtenPlace(written) ?? path.resolve(written)
  const real = realPlace(at)
  return real ? [...new Set([placeKey(at), placeKey(real)])] : [placeKey(at)]
}

// What one note holds. `keys`: the places of the file it means. `tails`: an older note (from before notes named the
// real file) of a path that doesn't say where it starts: anything whose path ends with it is held.
interface Held {
  keys: string[]
  tails: string[]
}

function tailOf(original: string): string | null {
  const s = original.trim().replace(/\\/g, '/')
  const parts = s.split('/').filter((p) => p && p !== '.')
  if (s.startsWith('/')) parts.shift() // (/tmp/a.png: that root's own folder is somewhere else on this computer)
  if (!parts.length || parts.some((p) => p === '..' || p.includes(':') || p.includes('\0'))) return null
  const tail = parts.join(path.sep)
  return isWin ? tail.toLowerCase() : tail
}

// Null: the note holds nothing (there is a copy, or nothing to copy). 'unknown': it can't be told.
function heldOfNote(note: unknown): Held | null | 'unknown' {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return 'unknown'
  const n = note as { skipped?: unknown; full?: unknown; original?: unknown }
  if (!n.skipped) return null
  const keys: string[] = []
  for (const written of [n.full, n.original]) {
    const at = writtenPlace(written)
    if (!at) continue
    keys.push(placeKey(at))
    const real = realPlace(at)
    if (real) keys.push(placeKey(real))
  }
  if (keys.length) return { keys: [...new Set(keys)], tails: [] }
  const tail = typeof n.original === 'string' ? tailOf(n.original) : null
  return tail ? { keys: [], tails: [tail] } : 'unknown'
}

function heldOfText(text: string): Held | null | 'unknown' {
  try {
    return heldOfNote(JSON.parse(text))
  } catch {
    return 'unknown'
  }
}

// Where a note file is: <store>/<project>/<thread>/<note>, or .../<thread>/c/<note> for a capture's.
function storeOfNote(file: string): string {
  const dir = path.dirname(file)
  return path.dirname(path.dirname(CAPTURE_NOTE.test(path.basename(file)) ? path.dirname(dir) : dir))
}

// One name for one store, however its folder was spelled (a short 8.3 name, a link): where it really is.
const storeKey = (store: string): string => placeKey(realPlace(store) ?? store)

// What this program's own writes say, by note file: held from the moment the write begins, until this program writes
// that note again without a hold, or its sweep removes it.
const holdsHeard = new Map<string, { store: string; held: Held | 'unknown' }>()
let holdsVersion = 0 // goes up whenever what is held may have changed (the sets below are then made again)

// One thread's folder, as last read.
interface ThreadHolds {
  times: string // its folder's own time and its captures folder's, when read
  again: boolean // read it again next time whatever its times say (it had just changed, or something in it was unknown)
  notes: Map<string, Held> // its "no copy" notes, by note file
  unknown: string | null // the first thing in it that couldn't be read
}
interface HoldSets {
  version: number
  unknown: boolean
  files: Set<string> // every held file's places
  dirs: Set<string> // every folder above one
  tails: string[]
}
interface HoldIndex {
  stamp: string
  at: number
  threads: Map<string, ThreadHolds> // by thread folder (as the store was walked)
  unknown: string | null // the first folder of the store that couldn't be listed
  sets?: HoldSets
}
const holdIndexes = new Map<string, HoldIndex>()

function stampOf(store: string): string {
  try {
    const st = fs.statSync(path.join(store, HOLD_STAMP))
    return `${st.size}:${st.mtimeMs}`
  } catch (e) {
    return errCode(e) === 'ENOENT' ? 'none' : 'unreadable'
  }
}

// Before a note is written (keptPicturesCore.ts writeMeta): what it says is held from this moment, whatever the disk
// does next. Returns whether it is a "no copy" note.
export function holdHears(file: string, note: unknown): boolean {
  const held = heldOfNote(note)
  if (!held) return false
  holdsHeard.set(placeKey(file), { store: storeKey(storeOfNote(file)), held })
  holdsVersion++
  return true
}

// What the index read from the disk for one note, taken out (the note was written without a hold, or removed).
function dropRead(file: string): void {
  const key = placeKey(file)
  for (const t of holdIndexes.get(storeKey(storeOfNote(file)))?.threads.values() ?? []) if (t.notes.delete(key)) holdsVersion++
}

// After a note is on the disk: a "no copy" note bumps the store's stamp (other programs' asks then look through the
// store again); any other note ends the hold its file had.
export function holdWritten(file: string, held: boolean): void {
  if (!held) {
    if (holdsHeard.delete(placeKey(file))) holdsVersion++
    dropRead(file)
    return
  }
  const store = storeOfNote(file)
  try {
    const ix = holdIndexes.get(storeKey(store))
    const before = stampOf(store)
    fs.appendFileSync(path.join(store, HOLD_STAMP), '.')
    // (This program's own bump: what it wrote is already held, so its index needn't look through the store for it.)
    if (ix && ix.stamp === before) ix.stamp = stampOf(store)
  } catch {
    /* the stamp is for other programs' asks; this one already holds it */
  }
}

// A note the store's sweep removed (its conversation is gone): its hold ends with it.
export function holdForgets(file: string): void {
  if (holdsHeard.delete(placeKey(file))) holdsVersion++
  dropRead(file)
}

// ---- Reading the store ----

// The store is read by one routine, run either straight through (an ask that can't wait) or without holding the
// program up (keptHoldsRead): it asks for one thing from the disk at a time and is handed the answer.
type Ask = { op: 'list'; dir: string } | { op: 'stat'; path: string } | { op: 'read'; file: string }
type Entry = { name: string; dir: boolean; link: boolean }
type Answer = { entries: Entry[] } | { dir: boolean; time: number } | { text: string } | { error: string }

const entriesOf = (list: fs.Dirent[]): Answer => ({ entries: list.map((e) => ({ name: e.name, dir: e.isDirectory(), link: e.isSymbolicLink() })) })
function answerSync(a: Ask): Answer {
  try {
    if (a.op === 'list') return entriesOf(fs.readdirSync(a.dir, { withFileTypes: true }))
    if (a.op === 'read') return { text: fs.readFileSync(a.file, 'utf8') }
    const st = fs.statSync(a.path)
    return { dir: st.isDirectory(), time: st.mtimeMs }
  } catch (e) {
    return { error: errCode(e) || 'error' }
  }
}
async function answerLater(a: Ask): Promise<Answer> {
  try {
    if (a.op === 'list') return entriesOf(await fs.promises.readdir(a.dir, { withFileTypes: true }))
    if (a.op === 'read') return { text: await fs.promises.readFile(a.file, 'utf8') }
    const st = await fs.promises.stat(a.path)
    return { dir: st.isDirectory(), time: st.mtimeMs }
  } catch (e) {
    return { error: errCode(e) || 'error' }
  }
}

type Reading<T> = Generator<Ask, T, Answer>
// What couldn't be read is noted on `into` (unless it simply isn't there).
function* listOf(dir: string, into: { unknown: string | null }): Reading<Entry[]> {
  const a = yield { op: 'list', dir }
  if ('entries' in a) return a.entries
  if (!('error' in a) || a.error !== 'ENOENT') into.unknown ??= dir
  return []
}
// A folder's own time; null: it isn't a folder (or isn't there). A link to a folder counts: the store writes through
// one, so its notes are read through it too.
function* folderTime(full: string, into: { unknown: string | null }): Reading<number | null> {
  const a = yield { op: 'stat', path: full }
  if ('time' in a) return a.dir ? a.time : null
  if (!('error' in a) || (a.error !== 'ENOENT' && a.error !== 'ENOTDIR')) into.unknown ??= full
  return null
}

// Every "no copy" note in the store, by the store's own layout. Anything at a note's place that can't be read, and any
// folder of the store that can't be listed, is unknown. A thread folder whose own times haven't changed since `old`
// read it is taken as read (every note is written into it under a new name first, which changes its time).
function* readStore(store: string, old: HoldIndex | undefined, now: number): Reading<Pick<HoldIndex, 'threads' | 'unknown'>> {
  const threads = new Map<string, ThreadHolds>()
  const top = { unknown: null as string | null }
  for (const p of yield* listOf(store, top)) {
    const pdir = path.join(store, p.name)
    if (!keptSafeId(p.name) || !(p.dir || p.link)) continue
    for (const t of yield* listOf(pdir, top)) {
      const tdir = path.join(pdir, t.name)
      if (!keptSafeId(t.name) || !(t.dir || t.link)) continue
      const mine: ThreadHolds = { times: '', again: false, notes: new Map(), unknown: null }
      const own = yield* folderTime(tdir, mine)
      if (own === null && !mine.unknown) continue
      const cdir = path.join(tdir, KEPT_CAPTURE_DIR)
      const cap = yield* folderTime(cdir, mine)
      mine.times = `${own}:${cap}`
      const was = old?.threads.get(tdir)
      if (was && !was.again && !mine.unknown && was.times === mine.times) {
        threads.set(tdir, was)
        continue
      }
      mine.again = [own, cap].some((time) => time !== null && Math.abs(now - time) < HOLD_FRESH_MS)
      const notes: string[] = []
      for (const n of yield* listOf(tdir, mine)) if (CHIP_NOTE.test(n.name)) notes.push(path.join(tdir, n.name))
      if (cap !== null) for (const c of yield* listOf(cdir, mine)) if (CAPTURE_NOTE.test(c.name)) notes.push(path.join(cdir, c.name))
      for (const file of notes) {
        const a = yield { op: 'read', file }
        if ('error' in a && a.error === 'ENOENT') continue
        const held = 'text' in a ? heldOfText(a.text) : 'unknown'
        if (held === 'unknown') mine.unknown ??= file
        else if (held) mine.notes.set(placeKey(file), held)
      }
      if (mine.unknown) mine.again = true
      threads.set(tdir, mine)
    }
  }
  return { threads, unknown: top.unknown }
}

function indexFrom(store: string, stamp: string, now: number, read: Pick<HoldIndex, 'threads' | 'unknown'>): HoldIndex {
  const inThread = [...read.threads.values()].find((t) => t.unknown)?.unknown ?? null
  const ix: HoldIndex = { stamp, at: now, threads: read.threads, unknown: stamp === 'unreadable' ? path.join(store, HOLD_STAMP) : (read.unknown ?? inThread) }
  holdIndexes.set(storeKey(store), ix)
  holdsVersion++
  return ix
}

const unknownIn = (ix: HoldIndex): boolean => !!ix.unknown
const due = (ix: HoldIndex | undefined, stamp: string, now: number): boolean =>
  !ix || ix.stamp !== stamp || now < ix.at || now - ix.at >= (unknownIn(ix) ? HOLD_RETRY_MS : HOLD_REREAD_MS)

// The index as it is now, read where it is due. A step at a time (pacedCore.ts): straight through for an ask that can't
// wait, or handing the main process back between steps (keptHoldReasonLater).
function* indexSteps(store: string, now: number): Paced<HoldIndex> {
  const stamp = stampOf(store) // (read before the store: a note written while the store is read changes it again)
  const key = storeKey(store)
  const ix = holdIndexes.get(key)
  if (ix && !due(ix, stamp, now)) return ix
  const reading = readStore(store, ix, now)
  let step = reading.next()
  while (!step.done) {
    yield
    step = reading.next(answerSync(step.value))
  }
  // (Read in pieces: if another ask read the store itself meanwhile, that newer reading stays.)
  const cur = holdIndexes.get(key)
  if (cur && cur !== ix) return cur
  return indexFrom(store, stamp, now, step.value)
}

// Looks through the store now, without holding the program up, so the asks that follow needn't. Clean-ups call it
// before a run (a check, a removal); an ask that comes without it still reads what it must itself.
export async function keptHoldsRead(base: string | null = keptStore, now = Date.now()): Promise<void> {
  if (!base) return
  const stamp = stampOf(base)
  const ix = holdIndexes.get(storeKey(base))
  if (ix && !due(ix, stamp, now)) return
  const reading = readStore(base, ix, now)
  let step = reading.next()
  while (!step.done) step = reading.next(await answerLater(step.value))
  // (Read alongside other work: if an ask read the store itself meanwhile, that newer reading stays.)
  if (holdIndexes.get(storeKey(base)) === ix) indexFrom(base, stamp, now, step.value)
}

function* holdSetsSteps(store: string, now: number): Paced<HoldSets> {
  const ix = yield* indexSteps(store, now)
  if (!ix.sets || ix.sets.version !== holdsVersion) {
    const version = holdsVersion
    const sets: HoldSets = { version, unknown: unknownIn(ix), files: new Set(), dirs: new Set(), tails: [] }
    const add = (h: Held | 'unknown'): void => {
      if (h === 'unknown') {
        sets.unknown = true
        return
      }
      for (const k of h.keys) {
        sets.files.add(k)
        for (let d = path.dirname(k); d !== path.dirname(d); d = path.dirname(d)) sets.dirs.add(placeKey(d))
        sets.dirs.add(placeKey(path.parse(k).root))
      }
      for (const t of h.tails) if (!sets.tails.includes(t)) sets.tails.push(t)
    }
    for (const t of ix.threads.values()) {
      yield
      for (const h of t.notes.values()) add(h)
    }
    const key = storeKey(store)
    for (const h of holdsHeard.values()) if (h.store === key) add(h.held)
    // (Made in pieces: what is held changed meanwhile, so they are made again, in one go, as it is now.)
    if (version !== holdsVersion) return runNow(holdSetsSteps(store, now))
    ix.sets = sets
  }
  return ix.sets
}

// An older note's file (a path that doesn't say where it starts): is `asked` it, or a folder with it somewhere inside?
function* tailHeldSteps(asked: string[], tails: string[]): Paced<boolean | 'unknown'> {
  for (const a of asked) for (const t of tails) if (a === t || a.endsWith(path.sep + t)) return true
  const names = new Set(tails.map((t) => t.slice(t.lastIndexOf(path.sep) + 1)))
  const top = asked[asked.length - 1]
  let seen = 0
  const stack = [top]
  while (stack.length) {
    const dir = stack.pop()!
    let list: fs.Dirent[]
    try {
      list = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      // (Not a folder, or gone: nothing inside it to hold. Anything else: it can't be looked through.)
      if (errCode(e) === 'ENOENT' || (dir === top && errCode(e) === 'ENOTDIR')) continue
      return 'unknown'
    }
    for (const e of list) {
      yield
      if (++seen > HOLD_WALK_MAX) return 'unknown'
      const full = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (names.has(isWin ? e.name.toLowerCase() : e.name)) {
        const k = placeKey(full)
        if (tails.some((t) => k.endsWith(path.sep + t))) return true
      }
    }
  }
  return false
}

// Set once by the app (artifactsControl.ts): where the store is, so clean-ups can ask without knowing it.
let keptStore: string | null = null
export function setKeptHoldBase(base: string | null): void {
  keptStore = base
}
export const keptHoldBase = (): string | null => keptStore

// THE HOLD: may a clean-up remove this file or folder? Non-null (the plain reason) when it must not: it is the store
// (or inside it, or holds it); it is a file a thread shows that the store has no copy of, or a folder with one inside;
// or the store's notes can't all be read, so that can't be told.
// As a removal's own last look asks it: straight through.
export function keptHoldReason(abs: string, base: string | null = keptStore, now = Date.now()): string | null {
  return runNow(keptHoldSteps(abs, base, now))
}

// The same answer, handing the main process back while it reads the store and looks through the asked folder (Disk
// clean-up's checks: diskScanCore.ts sortItemsYielding). The store is read without holding the program up first.
export async function keptHoldReasonLater(abs: string, base: string | null = keptStore, now = Date.now()): Promise<string | null> {
  if (base) await keptHoldsRead(base, now)
  return runPaced(keptHoldSteps(abs, base, now))
}

export function* keptHoldSteps(abs: string, base: string | null = keptStore, now = Date.now()): Paced<string | null> {
  if (!base || typeof abs !== 'string' || !abs) return null
  const asked = placeKeys(abs)
  for (const b of placeKeys(base)) for (const a of asked) if (a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)) return KEPT_STORE_WHY
  const sets = yield* holdSetsSteps(base, now)
  if (sets.unknown) return KEPT_HOLD_UNKNOWN_WHY
  if (asked.some((a) => sets.files.has(a) || sets.dirs.has(a))) return KEPT_HOLD_WHY
  if (sets.tails.length) {
    const held = yield* tailHeldSteps(asked, sets.tails)
    if (held) return held === 'unknown' ? KEPT_HOLD_UNKNOWN_WHY : KEPT_HOLD_WHY
  }
  return null
}

// As after a restart: nothing remembered (tests).
export function forgetKeptHolds(): void {
  holdIndexes.clear()
  holdsHeard.clear()
  holdsVersion++
}
