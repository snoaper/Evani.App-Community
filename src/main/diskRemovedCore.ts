// What Disk clean-up removed, written down (no Electron). Nothing goes to the Recycle Bin: what goes is kept 2 days in
// the hold when its drive has room (diskHoldCore.ts; the entry then carries `heldUntil`, asked of the same plan the
// remover follows), else deleted for good at once. So
// each thing that goes is written down first, in a list the owner can read afterwards: what it was, how big, which
// rule let it go, which job made it, when, and which moment removed it (the timer, after a job, his own Check press,
// his own tick, the screenshot clear-out, Archived Versions' Automatic, a finished task's copy).
//
// Where: `<project>/.evani/removed.jsonl`, one line of JSON per removal, in the project the thing was in. What goes
// from Evani.App's own places (its work folder, its engines) is written in the data folder (`disk-removed.jsonl`).
// Settings > Computer & browser > Disk clean-up shows the newest of them all as "Recently removed".
//
// Written BEFORE the thing is removed (noteRemoving): if it can't be written down, nothing goes by itself. When the
// removal then fails, a second line takes it back (`undone`) or marks it as only partly removed (`part`). The file
// is bounded (the newest REMOVED_MAX entries), never listed as something to clean and never removed by a check
// (`.evani`'s own files: diskScanCore.ts deletableByName). Nothing here ever throws.
//
// Asked for by the owner's orchestrator on 11 Nov 2026 as a condition for the new removal's switch, after the second
// safety check found that a removal left one console line and a total, and no list (docs/disk-cleanup.md, "The second
// check", L4). Tests: tests/diskRemoved.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'
import { ensureEvaniRoot } from './evaniDirCore'
import { holdPlanFor } from './diskHoldCore'
import type { DiskItem } from '../shared/diskRetention'
import { NOT_NOTED_WHY, type RemovedEntry, type RemovedHow, type RemovedSpace } from '../shared/diskRemoved'

export const REMOVED_FILE = 'removed.jsonl'
export const PLACES_REMOVED_FILE = 'disk-removed.jsonl'
export const REMOVED_MAX = 1000 // entries kept; the oldest go first
export const REMOVED_MAX_BYTES = 512 * 1024 // past this the file is cut back to the newest REMOVED_MAX

// Where a project's list is kept.
export const removedFileIn = (projectRoot: string): string => path.join(projectRoot, '.evani', REMOVED_FILE)

// Where to write: a project's own list (its `.evani` folder is made if missing, never through a link), or a named file.
export type RemovedPlace = { root: string } | { file: string }

const fileOf = (place: RemovedPlace, make: boolean): string => {
  if ('file' in place) {
    if (make) fs.mkdirSync(path.dirname(place.file), { recursive: true })
    return place.file
  }
  // (A project folder that is not there is never made for the sake of the list.)
  if (make && !fs.statSync(place.root).isDirectory()) throw new Error('not a folder')
  return path.join(make ? ensureEvaniRoot(place.root) : path.join(place.root, '.evani'), REMOVED_FILE)
}

let seq = 0
const newId = (at: number): string => `${at.toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

// One line of the file as an entry, or as a line that takes one back / marks it partly removed. Null: not a line of ours.
const spaceOf = (v: unknown): RemovedSpace | undefined => {
  const s = v as Partial<RemovedSpace> | null
  return s && typeof s === 'object' && typeof s.volume === 'string' && Number.isFinite(Number(s.before)) && Number.isFinite(Number(s.after)) ? { volume: s.volume, before: Number(s.before), after: Number(s.after) } : undefined
}

function parseLine(line: string): { entry: RemovedEntry } | { fix: { n: string; undone: boolean; note?: string } } | { space: { ns: string[]; space: RemovedSpace } } | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object') return null
  // A line that only gives the free space measured around a clean-up, for the entries it names (noteSpace).
  if (Array.isArray(j.ns) && spaceOf(j.space)) return { space: { ns: (j.ns as unknown[]).filter((x): x is string => typeof x === 'string'), space: spaceOf(j.space)! } }
  if (typeof j.n !== 'string') return null
  // A line that names no thing only speaks of an earlier one: it was not removed after all, or only partly.
  if (typeof j.what !== 'string') return j.undone === true || j.part === true ? { fix: { n: j.n, undone: j.undone === true, note: str(j.note) } } : null
  const at = Number(j.at)
  if (!Number.isFinite(at) || typeof j.how !== 'string') return null
  return {
    entry: {
      n: j.n,
      at,
      what: j.what,
      path: str(j.path) ?? j.what,
      bytes: Number.isFinite(Number(j.bytes)) ? Number(j.bytes) : 0,
      how: j.how as RemovedHow,
      rule: str(j.rule) ?? '',
      ...(str(j.kind) ? { kind: j.kind as 'dir' | 'file' } : {}),
      ...(str(j.cls) ? { cls: str(j.cls) } : {}),
      ...(str(j.category) ? { category: str(j.category) } : {}),
      ...(str(j.by) ? { by: str(j.by) } : {}),
      ...(str(j.purpose) ? { purpose: str(j.purpose) } : {}),
      ...(str(j.job) ? { job: str(j.job) } : {}),
      ...(Array.isArray(j.jobs) && j.jobs.every((x) => typeof x === 'string') && j.jobs.length ? { jobs: j.jobs as string[] } : {}),
      ...(j.atLeast === true ? { atLeast: true } : {}),
      ...(spaceOf(j.space) ? { space: spaceOf(j.space) } : {}),
      ...(Number.isFinite(Number(j.heldUntil)) && Number(j.heldUntil) > 0 ? { heldUntil: Number(j.heldUntil) } : {}),
      ...(str(j.heldIn) ? { heldIn: str(j.heldIn) } : {}),
      // (An entry written again when the file was cut back carries its own mark.)
      ...(j.part === true ? { part: true, ...(str(j.note) ? { note: str(j.note) } : {}) } : {})
    }
  }
}

const lineOf = (e: RemovedEntry): string =>
  JSON.stringify({
    n: e.n,
    at: e.at,
    when: new Date(e.at).toISOString(),
    what: e.what,
    path: e.path,
    bytes: e.bytes,
    ...(e.atLeast ? { atLeast: true } : {}),
    how: e.how,
    rule: e.rule,
    ...(e.kind ? { kind: e.kind } : {}),
    ...(e.cls ? { cls: e.cls } : {}),
    ...(e.category ? { category: e.category } : {}),
    ...(e.by ? { by: e.by } : {}),
    ...(e.purpose ? { purpose: e.purpose } : {}),
    ...(e.job ? { job: e.job } : {}),
    ...(e.jobs?.length ? { jobs: e.jobs } : {}),
    ...(e.part ? { part: true, ...(e.note ? { note: e.note } : {}) } : {}),
    ...(e.space ? { space: e.space } : {}),
    ...(e.heldUntil ? { heldUntil: e.heldUntil } : {}),
    ...(e.heldUntil && e.heldIn ? { heldIn: e.heldIn } : {})
  })

// Kept in the 2-day hold, until when and in which hold folder: the same plan the remover (diskScanCore.ts
// removeNoFollow) will take. `bytes`: its size (one deleted for good counts as freed for the next: diskHoldCore.ts).
const heldFor = (abs: string, bytes?: number): { heldUntil?: number; heldIn?: string } => {
  const plan = holdPlanFor(abs, bytes)
  return plan ? { heldUntil: plan.until, heldIn: plan.dir } : {}
}

// The entries of a file, newest first, with what was taken back left out and what was only partly removed marked.
// A file that isn't there, or can't be read, has none.
export function readRemovedFile(file: string): RemovedEntry[] {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const byId = new Map<string, RemovedEntry>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const p = parseLine(line)
    if (!p) continue
    if ('entry' in p) byId.set(p.entry.n, p.entry)
    else if ('space' in p) {
      for (const n of p.space.ns) {
        const e = byId.get(n)
        if (e) e.space = p.space.space
      }
    } else if (p.fix.undone) byId.delete(p.fix.n)
    else {
      const e = byId.get(p.fix.n)
      if (e) {
        e.part = true
        if (p.fix.note) e.note = p.fix.note
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.at - a.at)
}

export const readRemoved = (place: RemovedPlace): RemovedEntry[] => {
  try {
    return readRemovedFile(fileOf(place, false))
  } catch {
    return []
  }
}

// Past its size the file is cut back to its newest entries: at most REMOVED_MAX of them and half the size it may
// reach, so it is not cut back again at the very next removal (written beside it, then put in its place).
function trim(file: string): void {
  try {
    if (fs.statSync(file).size <= REMOVED_MAX_BYTES) return
    const lines: string[] = []
    let bytes = 0
    for (const e of readRemovedFile(file).slice(0, REMOVED_MAX)) {
      const line = `${lineOf(e)}\n`
      bytes += Buffer.byteLength(line)
      if (bytes > REMOVED_MAX_BYTES / 2 && lines.length) break
      lines.push(line)
    }
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, lines.reverse().join(''))
    fs.renameSync(tmp, file)
  } catch {
    // It stays as long as it is; the next removal tries again.
  }
}

export type RemovingNote = Omit<RemovedEntry, 'n' | 'part' | 'note'>

// Write down what is about to be removed. Returns the entry's own id, or null when it could not be written (the
// caller then leaves the thing where it is, unless the owner ticked it himself). A thing that goes through Disk
// clean-up's remover (every `how` but a tool's own command) says whether it will be held (heldUntil), unless given.
export function noteRemoving(place: RemovedPlace, e: RemovingNote): string | null {
  try {
    const file = fileOf(place, true)
    const n = newId(e.at)
    const held = e.heldUntil === undefined && e.how !== 'tool' && e.path ? heldFor(e.path, e.bytes) : {}
    fs.appendFileSync(file, `${lineOf({ ...e, ...held, n })}\n`)
    trim(file)
    return n
  } catch {
    return null
  }
}

// The removal that was written down did not happen (`part`: some of it is gone, the rest is still there).
export function noteNotRemoved(place: RemovedPlace, n: string, o: { part?: boolean; note?: string } = {}): void {
  try {
    fs.appendFileSync(fileOf(place, true), `${JSON.stringify({ n, ...(o.part ? { part: true } : { undone: true }), at: Date.now(), ...(o.note ? { note: o.note } : {}) })}\n`)
  } catch {
    // The first line stands; nothing more can be said.
  }
}

// A held thing was put back (Settings' "Held for 2 days": diskHoldCore.ts putBack): every entry naming that hold folder
// is taken back, so "Recently removed" no longer lists it. Returns how many were.
export function notePutBack(place: RemovedPlace, heldIn: string): number {
  const want = path.resolve(heldIn).toLowerCase()
  let n = 0
  for (const e of readRemoved(place)) {
    if (!e.heldIn || path.resolve(e.heldIn).toLowerCase() !== want) continue
    noteNotRemoved(place, e.n, { note: 'Put back' })
    n++
  }
  return n
}

// The free space measured on the drive before and after one clean-up, for the entries it wrote (`ns`): one line,
// read back onto each of them (Settings shows it beside their estimated size).
export function noteSpace(place: RemovedPlace, ns: readonly string[], space: RemovedSpace): void {
  if (!ns.length) return
  try {
    fs.appendFileSync(fileOf(place, true), `${JSON.stringify({ ns, space: { volume: space.volume, before: space.before, after: space.after }, at: Date.now() })}
`)
  } catch {
    // The entries stand without it.
  }
}

// ---- For the code that removes (diskScanCore.ts deleteItems, diskPlacesCore.ts deleteVersions, diskCopiesCore.ts
// removeCopies): asked right before each thing goes, told when it then did not ----

export interface RemovalNotes {
  // Write it down. False: it could not be written down, so it stays (the skipped item says NOT_NOTED_WHY).
  before(id: string, abs: string, bytes: number): boolean
  // The same, without holding up the program while the disk writes (deleteItems uses it when it is there): the entries
  // asked for at about the same time go out as one write, and the answer comes when that write has been made, so it is
  // still written down BEFORE the thing goes.
  beforeAsync?(id: string, abs: string, bytes: number): Promise<boolean>
  // It did not go after all (`part`: some of it did).
  failed(id: string, part: boolean, note: string): void
  // The entries written so far, and where (for the free space measured around the run: noteSpace).
  written?(): string[]
  place?: RemovedPlace | null
  // The run is over: the list's file is closed and cut back if it grew past its size. Also done by itself 2 s after the
  // last entry (a run that ended some other way).
  done?(): void
}

export { NOT_NOTED_WHY }

// The notes for one run of removals. `items`: the check's own items (what each is, which rule lets it go, which job
// made it). `must`: nothing goes unless it was written down (every removal without the owner's own tick); when the
// owner ticked it himself a failed note never stops his delete (a full disk must still be cleanable).
// `place` null: there is nowhere to write (then, with `must`, nothing goes).
export function removalNotes(place: RemovedPlace | null, how: RemovedHow, items: readonly DiskItem[], now: () => number, must: boolean): RemovalNotes {
  const byId = new Map(items.map((i) => [i.id, i]))
  const written = new Map<string, string>()
  // One run writes thousands of lines (an owner's delete of 12,000 items): the file is found and opened ONCE and each
  // line is a plain write to it, still before the thing goes (a few microseconds instead of open + write + close + size
  // check for every item, which measured at 15 ms each on a PC with a virus scanner). It is closed, and cut back to its
  // size limit, when the run is over (`done`) or 2 s after its last line.
  let sink: { file: string; fd: number } | null = null
  let idle: ReturnType<typeof setTimeout> | null = null
  const close = (): void => {
    if (idle) clearTimeout(idle)
    idle = null
    const s = sink
    sink = null
    if (!s) return
    try {
      fs.closeSync(s.fd)
    } catch {
      // (nothing more to do with it)
    }
    trim(s.file)
  }
  // The entries waiting to be written together (see beforeAsync), and whether a write is going.
  let queue: { line: string; done: (ok: boolean) => void }[] = []
  let flushing = false
  const flush = (): void => {
    if (flushing || !queue.length) return
    const batch = queue
    queue = []
    flushing = true
    const finish = (ok: boolean): void => {
      flushing = false
      for (const q of batch) q.done(ok)
      flush()
    }
    try {
      if (!sink) {
        const file = fileOf(place!, true)
        sink = { file, fd: fs.openSync(file, 'a') }
      }
      const fd = sink.fd
      fs.write(fd, batch.map((q) => q.line).join(''), (err) => {
        if (err) sink = null
        finish(!err)
      })
    } catch {
      sink = null
      finish(false)
    }
  }
  const writeLater = (e: RemovingNote): Promise<string | null> =>
    new Promise((resolve) => {
      const n = newId(e.at)
      queue.push({ line: `${lineOf({ ...e, n })}
`, done: (ok) => resolve(ok ? n : null) })
      if (idle) clearTimeout(idle)
      idle = setTimeout(close, 2000)
      idle.unref?.()
      setImmediate(flush) // (what is asked for in the same moment goes out together)
    })
  const write = (e: RemovingNote): string | null => {
    try {
      if (!sink) {
        const file = fileOf(place!, true)
        sink = { file, fd: fs.openSync(file, 'a') }
      }
      const n = newId(e.at)
      fs.writeSync(sink.fd, `${lineOf({ ...e, n })}
`)
      if (idle) clearTimeout(idle)
      idle = setTimeout(close, 2000)
      idle.unref?.()
      return n
    } catch {
      sink = null // (opened again by the next line; this one could not be written down)
      return null
    }
  }
  const noteOf = (id: string, abs: string, bytes: number): RemovingNote => {
    const it = byId.get(id)
    return {
      at: now(),
      what: id,
      path: abs,
      bytes,
      how,
      rule: it?.why ?? '',
      ...(it?.kind ? { kind: it.kind } : {}),
      ...(it?.cls ? { cls: it.cls } : {}),
      ...(it?.category ? { category: it.category } : {}),
      ...(it?.creator ? { by: it.creator } : {}),
      ...(it?.purpose ? { purpose: it.purpose } : {}),
      ...(it?.job ? { job: it.job } : {}),
      ...(it?.jobs?.length ? { jobs: it.jobs } : {}),
      ...heldFor(abs, bytes)
    }
  }
  return {
    async beforeAsync(id, abs, bytes) {
      const n = place ? await writeLater(noteOf(id, abs, bytes)) : null
      if (n) written.set(id, n)
      return !!n || !must
    },
    before(id, abs, bytes) {
      const n = place ? write(noteOf(id, abs, bytes)) : null
      if (n) written.set(id, n)
      return !!n || !must
    },
    failed(id, part, note) {
      const n = written.get(id)
      if (n && place) noteNotRemoved(place, n, { part, note })
    },
    written: () => [...written.values()],
    place,
    done: close
  }
}

// ---- What Settings shows ----

export interface RemovedSource {
  name: string // the project's name, or "Evani.App’s own folders"
  place: RemovedPlace
}

// The newest removals of every source together, newest first, each with where it was. `total`: how many there are.
export function recentlyRemoved(sources: readonly RemovedSource[], max = 50): { entries: (RemovedEntry & { where: string })[]; total: number } {
  const all: (RemovedEntry & { where: string })[] = []
  for (const s of sources) for (const e of readRemoved(s.place)) all.push({ ...e, where: s.name })
  all.sort((a, b) => b.at - a.at)
  return { entries: all.slice(0, Math.max(0, max)), total: all.length }
}

// How big a folder is, never entering a link, looking at no more than `max` entries (`atLeast`: it stopped there).
export function sizeOf(abs: string, max = 200_000): { bytes: number; atLeast: boolean } {
  let bytes = 0
  let left = max
  const stack = [abs]
  while (stack.length) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return { bytes, atLeast: true }
    }
    for (const e of entries) {
      if (--left < 0) return { bytes, atLeast: true }
      if (e.isSymbolicLink()) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else {
        try {
          bytes += fs.lstatSync(p).size
        } catch {
          // Gone meanwhile.
        }
      }
    }
  }
  return { bytes, atLeast: false }
}
