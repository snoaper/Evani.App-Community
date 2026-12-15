// The record of what Evani.App, its helpers and its scripts make in and for a project, written at the moment a file or
// folder is made, so Disk clean-up never has to guess afterwards who made something or whether it may go
// (docs/disk-cleanup.md, "The record"; the Evani Bible's SAFE-24 and SAFE-25).
//
//   <project>/.evani/files.jsonl      one line per thing made: its path, who made it, its category, what it is for and
//                                     its keep-or-remove rule. Inside the project folder, so it travels with the project;
//                                     `.evani/` ignores itself in git, so it is never committed.
//
// One entry is one folder or file Evani.App hands out (`.evani/tmp/<name>`, a working copy, a build folder), never every
// file inside it, so the record stays small. It prunes itself: an entry whose path is gone is dropped at the next prune,
// the same path is kept once, and past RECORD_MAX entries the oldest go (what they named then reads as "unknown
// origin", which is only ever flagged, never removed by itself: losing an entry is always the safe way round).
//
// Paths are stored relative to the project folder (forward slashes); a path in this checkout's own work folder
// (scripts/devWork.mjs) as `work:<path>`; anything else in full, which marks it as saved outside Evani.App's folders.
//
// Two more things an entry can say, which Disk clean-up needs before it removes anything outside Evani.App's own
// folders ("External Project Files", docs/disk-cleanup.md):
//   created   proof that the step made it: the path was not there before the step and was there after it. A note
//             without it only says a step wrote there (an edit of a file that was already yours is noted too). Once
//             given it stays for as long as the entry does.
//   again     it can be made again by the same command (build output, temp files). It holds only while every note of
//             the path says so: one note of anything else there (a file a step wrote, a folder it made) ends it.
//
// And two things written when a job ends (the owner's brief of 13 Nov 2026, "Job artefact lifecycle": the record is
// each job's list of what it made; src/main/jobTeardownCore.ts writes them):
//   end       { at, how }: the jobs the entry names had all ended then ('finished', 'stopped', or 'gone': the job can
//             no longer be found). A job writing there again takes it off: the thing is in use again.
//   hold      { why, until?, when? }: what keeps the thing from then on, and when that ends: on a date (`until`, ms) or
//             when something happens (`when`, in words). Written with the end, so a later check can decide without
//             the list of threads.
// A line from before these existed has neither, and reads exactly as it did.
//
// One implementation for the check scripts and the app (src/main/diskRecordCore.ts imports this file). Never throws: a
// record that cannot be written leaves the file "unknown origin". No dependencies. Tests: tests/diskRecord.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { devWorkRoot } from './devWorkPaths.mjs'

export const RECORD_DIR = '.evani'
export const RECORD_FILE = 'files.jsonl'
export const RECORD_MAX = 2000 // entries kept; the oldest go first
export const RECORD_MAX_BYTES = 512 * 1024 // past this the file is pruned and rewritten
export const RECORD_SAME_MS = 24 * 3_600_000 // the same thing made again by the same maker is noted at most once a day
export const RECORD_JOBS_MAX = 24 // the jobs one entry names (every job that wrote there); past it the oldest are dropped
export const WORK_PREFIX = 'work:'

// The keep-or-remove rule of each category a script can make (the whole list, with the plain words, is
// src/shared/diskCategories.ts; tests/diskCategories.test.mjs keeps these in step).
export const RECORD_RULES = {
  screenshot: 'age',
  'progress-shot': 'age',
  scratch: 'age',
  'job-notes': 'review',
  'test-scratch': 'run',
  build: 'newest',
  kept: 'never',
  'dev-work': 'age',
  worktree: 'merged',
  'build-cache': 'newest',
  generated: 'never',
  'external-temp': 'age',
  'external-result': 'review',
  outside: 'review'
}

const GITIGNORE = '# Made by Evani.App: nothing in this folder is ever committed.\n*\n'
const isWin = process.platform === 'win32'
const fold = (s) => (isWin ? s.toLowerCase() : s)
const slash = (s) => s.replace(/\\/g, '/')

function under(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function recordPath(projectRoot) {
  return path.join(projectRoot, RECORD_DIR, RECORD_FILE)
}

function workRootOf(projectRoot, env) {
  try {
    return devWorkRoot(projectRoot, env)
  } catch {
    return null // it would sit inside the project or the live app's folders: no work folder
  }
}

// How a path is written in the record: from the project folder, `work:` from this checkout's work folder, else in full.
export function recordKey(projectRoot, target, env = process.env) {
  const abs = path.resolve(projectRoot, String(target))
  const root = path.resolve(projectRoot)
  if (under(root, abs)) return slash(path.relative(root, abs)) || '.'
  const work = workRootOf(root, env)
  if (work && under(work, abs)) return WORK_PREFIX + slash(path.relative(work, abs))
  return slash(abs)
}

// The full path a record's key names, or null for a key that climbs out of where it says it is.
export function resolveKey(projectRoot, key, env = process.env) {
  const k = String(key ?? '')
  if (!k || k.split('/').some((part) => part === '..')) return null
  const root = path.resolve(projectRoot)
  if (k.startsWith(WORK_PREFIX)) {
    const work = workRootOf(root, env)
    return work ? path.join(work, ...k.slice(WORK_PREFIX.length).split('/')) : null
  }
  if (path.isAbsolute(k) || /^[A-Za-z]:\//.test(k)) return path.resolve(k)
  return k === '.' ? root : path.join(root, ...k.split('/'))
}

// Is this key outside the project folder and its work folder (saved outside Evani.App's folders)?
export const isOutsideKey = (key) => !String(key).startsWith(WORK_PREFIX) && (path.isAbsolute(String(key)) || /^[A-Za-z]:\//.test(String(key)))

export const END_HOWS = ['finished', 'stopped', 'gone']
const short = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 160)
// A well-formed end stamp or hold, or null (anything else on a line is ignored: the entry then reads as it always did).
export function cleanEnd(x) {
  if (!x || typeof x !== 'object' || !(Number(x.at) > 0) || !END_HOWS.includes(x.how)) return null
  return { at: Number(x.at), how: x.how }
}
export function cleanHold(x) {
  if (!x || typeof x !== 'object' || typeof x.why !== 'string' || !short(x.why)) return null
  const until = Number(x.until)
  const when = typeof x.when === 'string' ? short(x.when) : ''
  return { why: short(x.why), ...(Number.isFinite(until) && until > 0 ? { until } : {}), ...(when ? { when } : {}) }
}

function parse(text, strict = false) {
  const out = new Map()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let j
    try {
      j = JSON.parse(line)
    } catch {
      if (strict) throw new Error('Unfinished file origin record')
      continue // a torn line (two writers at once): that entry is lost, which is the safe way round
    }
    if (strict && (!j || typeof j.p !== 'string' || !j.p || !Object.hasOwn(RECORD_RULES,j.c) || !Number.isFinite(j.at) ||
      j.at <= 0 || (j.e && !cleanEnd(j.e)) || (j.h && !cleanHold(j.h)) || (j.jobs && (!Array.isArray(j.jobs) || j.jobs.some(id=>!id || typeof id!=='string'))))) throw new Error('Invalid file origin record')
    if (!j || typeof j.p !== 'string' || typeof j.c !== 'string') continue
    const e = { path: j.p, category: j.c, by: typeof j.by === 'string' ? j.by : '', purpose: typeof j.why === 'string' ? j.why : '', rule: typeof j.rule === 'string' ? j.rule : '', at: Number(j.at) || 0, ...(typeof j.job === 'string' && j.job ? { job: j.job } : {}) }
    // Every job that wrote there stays on the entry, not only the last one (a folder two jobs share is still needed
    // while either of them is unfinished or on hold).
    const before = out.get(fold(e.path))
    const all = allJobs(before, Array.isArray(j.jobs) ? j.jobs : [], e.job, j.more === true)
    if (all.jobs.length) e.jobs = all.jobs
    if (all.more) e.more = true
    if (j.m === 1 || before?.created) e.created = true
    if (j.a === 1 && (!before || before.again)) e.again = true
    // When the path was first noted: the earliest of what the line says, what an earlier line of it said and the
    // line's own time. A note says who wrote in a place from then on, never who made what was there before
    // (Disk clean-up, diskScanCore.ts sortItems).
    const first = [Number(j.s) || 0, before?.since ?? 0, e.at].filter((t) => t > 0)
    if (first.length) e.since = Math.min(...first)
    // (The end and the hold are the newest line's own: a later note of the path, with neither, means a job is at work
    // there again.)
    const end = cleanEnd(j.e)
    if (end) e.end = end
    const hold = cleanHold(j.h)
    if (hold) e.hold = hold
    out.delete(fold(e.path)) // the newest line for a path wins, and takes its place in the order
    out.set(fold(e.path), e)
  }
  return out
}

// The jobs an entry names: the ones it had, the ones a line lists and the one that just wrote, the newest last. Past
// RECORD_JOBS_MAX the oldest are dropped and the entry says so (`more`): Disk clean-up then can't place them all, so
// what the entry names waits for a tick.
function allJobs(before, listed, job, more = false) {
  const jobs = []
  for (const x of [...(before?.jobs ?? (before?.job ? [before.job] : [])), ...listed, job]) {
    if (typeof x !== 'string' || !x) continue
    const at = jobs.indexOf(x)
    if (at >= 0) jobs.splice(at, 1)
    jobs.push(x)
  }
  const over = jobs.length > RECORD_JOBS_MAX
  return { jobs: over ? jobs.slice(jobs.length - RECORD_JOBS_MAX) : jobs, more: more || before?.more === true || over }
}

const line = (e) =>
  JSON.stringify({ p: e.path, c: e.category, by: e.by, why: e.purpose, rule: e.rule, at: e.at, ...(e.since && e.since !== e.at ? { s: e.since } : {}), ...(e.job ? { job: e.job } : {}), ...(e.jobs?.length > 1 || (e.jobs?.length && !e.job) ? { jobs: e.jobs } : {}), ...(e.more ? { more: true } : {}), ...(e.created ? { m: 1 } : {}), ...(e.again ? { a: 1 } : {}), ...(e.end ? { e: e.end } : {}), ...(e.hold ? { h: e.hold } : {}) }) + '\n'

// Everything on record for a project: key -> { path, category, by, purpose, rule, at, since, job? }. Never throws.
export function readMade(projectRoot, strict = false) {
  try {
    const file = recordPath(projectRoot)
    if (strict) {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink() || st.size > 8 * 1024 ** 2 ||
          path.relative(fs.realpathSync.native(file), file)) throw new Error('Unsafe or oversized file origin record')
    }
    return parse(fs.readFileSync(file, 'utf8'),strict)
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw e
    return new Map()
  }
}

// What the record says about one path: its own entry, or the entry of the folder it is in (the nearest one).
export function madeFor(made, projectRoot, target, env = process.env) {
  let key = fold(recordKey(projectRoot, target, env))
  for (;;) {
    const hit = made.get(key)
    if (hit) return hit
    const cut = key.lastIndexOf('/')
    if (cut <= 0 || key.slice(0, cut).endsWith(':')) return null
    key = key.slice(0, cut)
  }
}

// `.evani/` as a real folder that ignores itself in git; null when it is a link (nothing is written through it) or
// when there is no project folder to keep it in (a path that was only worked out is never made here).
function recordDir(projectRoot) {
  const dir = path.join(projectRoot, RECORD_DIR)
  try {
    if (!fs.statSync(projectRoot).isDirectory()) return null
  } catch {
    return null
  }
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return null
  } catch (e) {
    if (e?.code !== 'ENOENT') return null
  }
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), GITIGNORE, { flag: 'wx' })
  } catch {
    // Already there.
  }
  return dir
}

function rewrite(projectRoot, entries) {
  const file = recordPath(projectRoot)
  if (!entries.length) {
    fs.rmSync(file, { force: true })
    return
  }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, entries.map(line).join(''))
  fs.renameSync(tmp, file)
}

// This process's copy of each record it writes, so noting the same thing again costs one stat and no write. It is read
// again whenever the file changed under it (another writer, a prune, a clean-up), so it never hides a path that was
// taken off the record.
const recent = new Map() // record file -> { stamp, seen: Map }
const stampOf = (file) => {
  try {
    const st = fs.statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}
function known(projectRoot, file) {
  const stamp = stampOf(file)
  let c = recent.get(file)
  if (!c || c.stamp !== stamp) {
    c = { stamp, seen: stamp ? readMade(projectRoot) : new Map() }
    recent.set(file, c)
  }
  return c
}

// Note that something was made. `entry`: { path, category, by, purpose, rule?, job?, created?, again? }; `path` may be
// full or from the project folder. True when it is on record (now, or already within the last day). Never throws.
export function recordMade(projectRoot, entry, o = {}) {
  try {
    const now = (o.now ?? Date.now)()
    const env = o.env ?? process.env
    const category = String(entry?.category ?? '')
    if (!entry?.path || !category) return false
    const key = recordKey(projectRoot, entry.path, env)
    if (key === '.') return false // the project folder itself is not something Evani.App made
    const by = String(entry.by ?? '').slice(0, 120) || 'Evani.App'
    const job = entry.job ? String(entry.job).slice(0, 120) : ''
    const file = recordPath(projectRoot)
    const c = known(projectRoot, file)
    const before = c.seen.get(fold(key))
    // (Proof that a step made it is never lost to "already noted today", and neither is the end of "can be made again".)
    const created = entry.created === true || before?.created === true
    const again = entry.again === true && (!before || before.again === true)
    const same = !!before && !before.end && !before.hold && !!before.created === created && !!before.again === again
    if (before && same && before.category === category && before.by === by && (before.job ?? '') === job && now - before.at < RECORD_SAME_MS) return true
    // A job the entry already names, writing there again within the day (two jobs taking turns in one folder).
    if (before && same && job && before.category === category && (before.jobs ?? []).includes(job) && now - before.at < RECORD_SAME_MS) return true
    if (!recordDir(projectRoot)) return false
    const all = allJobs(before, [], job)
    // (`since`: when the path was first noted; it stays whatever is noted there later.)
    const since = Math.min(now, before?.since ?? before?.at ?? now)
    const e = { path: key, category, by, purpose: String(entry.purpose ?? '').replace(/\s+/g, ' ').slice(0, 160), rule: String(entry.rule ?? RECORD_RULES[category] ?? ''), at: now, since, ...(job ? { job } : {}), ...(all.jobs.length ? { jobs: all.jobs } : {}), ...(all.more ? { more: true } : {}), ...(created ? { created: true } : {}), ...(again ? { again: true } : {}) }
    fs.appendFileSync(file, line(e))
    c.seen.delete(fold(key))
    c.seen.set(fold(key), e)
    c.stamp = stampOf(file)
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      // Gone meanwhile.
    }
    if (size > (o.maxBytes ?? RECORD_MAX_BYTES)) pruneMade(projectRoot, { env, max: o.max })
    return true
  } catch {
    return false
  }
}

// ---- A job's list of what it made, and what is written when it ends ----

// Everything on record that a job made or wrote in (its own entries, and ones it shares with other jobs), in the
// record's order, each with its full path (`abs`; an entry whose key can't be placed is left out). Never throws.
export function manifestOf(projectRoot, job, o = {}) {
  const out = []
  const id = String(job ?? '')
  if (!id) return out
  try {
    const env = o.env ?? process.env
    for (const e of readMade(projectRoot).values()) {
      if (e.job !== id && !(e.jobs ?? []).includes(id)) continue
      const abs = resolveKey(projectRoot, e.path, env)
      if (abs) out.push({ ...e, abs })
    }
  } catch {
    // Nothing on record.
  }
  return out
}

// Write an entry again with a change (its end stamp, its hold). Only an entry that is on record, by its exact path:
// nothing is ever put on record this way. True when it is written.
function amend(projectRoot, target, change, o) {
  try {
    const env = o.env ?? process.env
    const key = recordKey(projectRoot, target, env)
    const file = recordPath(projectRoot)
    const c = known(projectRoot, file)
    const before = c.seen.get(fold(key))
    if (!before || !recordDir(projectRoot)) return false
    const e = change({ ...before })
    if (!e) return false
    fs.appendFileSync(file, line(e))
    c.seen.delete(fold(key))
    c.seen.set(fold(key), e)
    c.stamp = stampOf(file)
    return true
  } catch {
    return false
  }
}

// Note that the jobs an entry names have all ended (`end`: { at, how }), with what holds the thing from then on
// (`hold`: { why, until?, when? }, or none). The caller decides that they have ended; the record only writes it down.
export function stampEnd(projectRoot, target, end, hold = null, o = {}) {
  const e1 = cleanEnd(end)
  if (!e1) return false
  const h1 = hold ? cleanHold(hold) : null
  return amend(
    projectRoot,
    target,
    (e) => {
      e.end = e1
      if (h1) e.hold = h1
      else delete e.hold
      return e
    },
    o
  )
}

// Set what holds something on record, or take the hold off (`hold` null). Its end stamp stays as it is.
export function recordHold(projectRoot, target, hold, o = {}) {
  const h1 = hold ? cleanHold(hold) : null
  if (hold && !h1) return false
  return amend(
    projectRoot,
    target,
    (e) => {
      if (h1) e.hold = h1
      else delete e.hold
      return e
    },
    o
  )
}

// Take paths off the record: what was cleaned up (each path, and anything on record inside it). Returns how many went.
export function forgetMade(projectRoot, targets, o = {}) {
  try {
    const env = o.env ?? process.env
    const made = readMade(projectRoot)
    if (!made.size) return 0
    const keys = targets.map((t) => fold(recordKey(projectRoot, t, env)))
    let gone = 0
    for (const k of [...made.keys()]) {
      if (keys.some((x) => k === x || k.startsWith(`${x}/`))) {
        made.delete(k)
        gone++
      }
    }
    if (gone) {
      rewrite(projectRoot, [...made.values()])
      recent.delete(recordPath(projectRoot))
    }
    return gone
  } catch {
    return 0
  }
}

// Tidy the record: entries whose path is gone are dropped, each path is kept once, and only the newest `max` stay.
export function pruneMade(projectRoot, o = {}) {
  const out = { kept: 0, dropped: 0 }
  try {
    const env = o.env ?? process.env
    const exists = o.exists ?? ((abs) => fs.existsSync(abs))
    const file = recordPath(projectRoot)
    let lines = 0
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length
    } catch {
      return out
    }
    const made = readMade(projectRoot)
    let entries = [...made.values()].filter((e) => {
      const abs = resolveKey(projectRoot, e.path, env)
      return !!abs && exists(abs)
    })
    const max = Math.max(1, o.max ?? RECORD_MAX)
    if (entries.length > max) entries = entries.sort((a, b) => a.at - b.at).slice(entries.length - max)
    out.kept = entries.length
    out.dropped = lines - entries.length
    if (out.dropped > 0) {
      rewrite(projectRoot, entries)
      recent.delete(file)
    }
    return out
  } catch {
    return out
  }
}

// Tests: forget what this process remembers having recorded.
export function forgetRecent() {
  recent.clear()
}
