// The job store (docs/refactor/stage5-job-core.md 3.1–3.3, step S0): one folder per job in Evani.App's data
// folder, written through ONE path (record), with the timeline as the truth and the record as its snapshot.
//
//   jobs/<projectId>/index.json                  every job of the project, one line each (rebuildable)
//   jobs/<projectId>/<jobId>/job.json            THE record (schema 1)
//   jobs/<projectId>/<jobId>/timeline.jsonl      one event per line, append-only, numbered (seq)
//   jobs/<projectId>/<jobId>/checkpoints.jsonl   one checkpoint per line, append-only
//
// Write path (record): check the event (jobCore eventProblem) → apply it (jobCore apply, pure) → append it
// to timeline.jsonl → write job.json whole through a temporary file and a rename → update memory and the
// index (saved at most once a second) → announce it on the change feed. A change is saved before it is
// announced. Writes are synchronous, so the writes of one job never overlap.
//
// Responsive mode (deps.background, the app's): the timeline line is still appended before the change is announced
// (it is the truth, and a plain append costs a fraction of a millisecond), but job.json and index.json, which are the
// snapshot and its list and rebuildable from the timeline, are saved in the background: each job's record a moment
// after its last change (RECORD_DELAY_MS, many events of a job → one write of its newest state), then through the
// save queue (saveQueueCore.ts: one write under way per file, the JSON made when the write starts, a failed write
// tried again), the write itself through a temporary file, flushed, and a rename off the main thread
// (writeFileAtomic). A crash before one lands is the case load() already sets right (events newer than the
// record are applied again); flush() writes what is due now, in one go, before quitting.
//
// Crash safety (load): events in timeline.jsonl newer than job.json's seq are applied again; a cut-off
// last line is set aside (timeline.jsonl.cut-<time>) and the file rewritten without it; an unreadable
// job.json is kept aside (keepUnreadableCopy) and rebuilt by replaying the timeline from the start; a
// job.json with a newer schema makes the project's jobs read-only (a rollback never writes over newer
// records). The store never throws to its callers and never touches any other file of the app.
//
// Electron-free (the wiring, src/main/jobShadow.ts, gives it the folder). Tests: tests/jobStore.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { keepUnreadableCopy, writeFileAtomic, writeFileAtomicSync } from './atomicWriteCore'
import { createSaveQueue } from './saveQueueCore'
import { apply, eventProblem, JOB_SCHEMA, jobView, replay, sectionOf, type Checkpoint, type Job, type JobEvent, type JobView, type TimelineEntry } from '../shared/jobCore'

export interface JobChange { projectId: string; jobId: string; seq: number; view: JobView }
export type RecordResult = { ok: true; entry: TimelineEntry; job: Job; warning?: string } | { ok: false; why: string }

export interface JobStoreDeps {
  // Test seams: how a line is appended and a file written (a crash between them is what the tests cut).
  append?: (file: string, data: string) => void
  write?: (file: string, data: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  now?: () => number
  log?: (line: string) => void
  indexDelayMs?: number
  /** prime's reads on their own thread (the default); false: with async calls on the main thread's file pool, as before. */
  readThread?: boolean
  /** Save job.json and index.json in the background (see the top of this file). Absent: saved before record returns. */
  background?: {
    /** Write `data` to `file` safely off the main thread; false when it was dropped on purpose (stillWanted said no). */
    write?: (file: string, data: string, stillWanted: () => boolean) => Promise<boolean>
    /** How long after a job's last change its record is written. */
    recordDelayMs?: number
  }
}

export const RECORD_DELAY_MS = 400

export interface IndexLine { id: string; no: number; title: string; topic?: string; state: Job['state']; section: string; updatedAt: number; seq: number; keys?: string[] }

interface ProjectJobs {
  jobs: Map<string, Job>
  readOnly: string | null // why its records are read-only (a newer schema), or null
  problems: string[] // what loading found and set right (cut lines, rebuilt records)
}

export const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/
const safeName = (id: string): string => (SAFE_ID.test(id) ? id : id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || '_')

// Reads a JSON-lines file: the good entries, and what was wrong (a cut-off last line, a bad middle line).
// clean: false when the file must be rewritten before anything is appended (a cut line, or a last line
// without its newline, which the next append would run into).
export type Lines<T> = { items: T[]; cut: string | null; bad: number; clean: boolean }
export function readLines<T>(file: string): Lines<T> {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { items: [], cut: null, bad: 0, clean: true }
  }
  return parseLines<T>(text)
}

export function parseLines<T>(text: string): Lines<T> {
  const lines = text.split('\n')
  const items: T[] = []
  let cut: string | null = null
  let bad = 0
  lines.forEach((line, i) => {
    if (!line.trim()) return
    const last = i === lines.length - 1 || (i === lines.length - 2 && lines[lines.length - 1] === '')
    try {
      items.push(JSON.parse(line) as T)
    } catch {
      if (last) cut = line
      else bad++
    }
  })
  return { items, cut, bad, clean: cut === null && (text === '' || text.endsWith('\n')) }
}

// The last line of a JSON-lines file, read from its end only (freeze fix, Nov 2026: loading every job read every
// timeline whole, 31 MB over ~1,660 jobs on the owner's PC, 10–11 s stalls). 'none': no file or an empty one;
// 'line': the last line, parsed, in a file that ends with its newline; 'full': anything else (a cut or unreadable
// last line, no newline at the end, a line longer than the look): read the whole file as before.
export type Tail<T> = { kind: 'none' } | { kind: 'line'; item: T } | { kind: 'full' }
const TAIL_LOOKS = [4 * 1024, 64 * 1024] // a first small look, a bigger one only for a long last line

// What the file's last bytes say ('more': the last line starts before them, and there is more to look at).
function tailFrom<T>(buf: Buffer, size: number): Tail<T> | 'more' {
  const n = buf.length
  if (size === 0) return { kind: 'none' }
  if (n < 2 || buf[n - 1] !== 0x0a) return { kind: 'full' }
  // The line before the final newline: from the newline before it (a newline byte is never inside a UTF-8 character).
  const from = buf.lastIndexOf(0x0a, n - 2)
  if (from < 0 && n < size) return 'more'
  const text = buf.subarray(from + 1, n - 1).toString('utf8')
  if (!text.trim()) return { kind: 'full' }
  try {
    return { kind: 'line', item: JSON.parse(text) as T }
  } catch {
    return { kind: 'full' }
  }
}

export function lastLine<T>(file: string): Tail<T> {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    return { kind: 'none' }
  }
  try {
    const size = fs.fstatSync(fd).size
    for (const look of TAIL_LOOKS) {
      const n = Math.min(size, look)
      const buf = Buffer.alloc(n)
      let got = 0
      while (got < n) {
        const r = fs.readSync(fd, buf, got, n - got, size - n + got)
        if (r <= 0) break
        got += r
      }
      if (got !== n) return { kind: 'full' }
      const t = tailFrom<T>(buf, size)
      if (t !== 'more') return t
      if (n === size) break
    }
    return { kind: 'full' }
  } catch {
    return { kind: 'full' }
  } finally {
    try { fs.closeSync(fd) } catch { /* closed */ }
  }
}

// lastLine with its reads off the main thread.
export async function lastLineAsync<T>(file: string): Promise<Tail<T>> {
  let h: fs.promises.FileHandle
  try {
    h = await fs.promises.open(file, 'r')
  } catch {
    return { kind: 'none' }
  }
  try {
    const size = (await h.stat()).size
    for (const look of TAIL_LOOKS) {
      const n = Math.min(size, look)
      const buf = Buffer.alloc(n)
      let got = 0
      while (got < n) {
        const { bytesRead } = await h.read(buf, got, n - got, size - n + got)
        if (bytesRead <= 0) break
        got += bytesRead
      }
      if (got !== n) return { kind: 'full' }
      const t = tailFrom<T>(buf, size)
      if (t !== 'more') return t
      if (n === size) break
    }
    return { kind: 'full' }
  } catch {
    return { kind: 'full' }
  } finally {
    await h.close().catch(() => {})
  }
}

// What loading one job reads, from the disk now (sync) or fetched beforehand off the main thread (prime).
// readJob: exists false when there is no record; text missing when there is one it couldn't read.
interface JobSource {
  readJob(): { exists: boolean; text?: string }
  tail(): Tail<TimelineEntry>
  timeline(): Lines<TimelineEntry>
}
type JobPaths = { job: string; timeline: string }
const diskSource = (f: JobPaths): JobSource => ({
  // One open, not a look and then an open; a read that fails for another reason than "no file" asks whether it's there.
  readJob: () => {
    try {
      return { exists: true, text: fs.readFileSync(f.job, 'utf8') }
    } catch (e) {
      return { exists: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? false : fs.existsSync(f.job) }
    }
  },
  tail: () => lastLine<TimelineEntry>(f.timeline),
  timeline: () => readLines<TimelineEntry>(f.timeline)
})
// The same reads, done now with async calls; the whole timeline only when its last line won't do (as loadJob decides);
// a read loadJob asks for that wasn't fetched (a record behind its timeline, after a crash) is made then, from the disk.
async function fetchSource(f: JobPaths): Promise<JobSource> {
  const rec: { exists: boolean; text?: string } = await fs.promises.readFile(f.job, 'utf8').then(
    (text) => ({ exists: true, text }),
    () => fs.promises.access(f.job).then(() => ({ exists: true }), () => ({ exists: false }))
  )
  const tail = await lastLineAsync<TimelineEntry>(f.timeline)
  const whole = rec.text === undefined || tail.kind === 'full'
    ? await fs.promises.readFile(f.timeline, 'utf8').then((text) => parseLines<TimelineEntry>(text), () => parseLines<TimelineEntry>(''))
    : undefined
  return { readJob: () => rec, tail: () => tail, timeline: () => whole ?? readLines<TimelineEntry>(f.timeline) }
}
const PRIME_AT_ONCE = 4 // job folders read at once by prime: room left in Node's file pool for the rest of the app

// ---- The read-ahead's own thread (start-up freeze, 19 Nov 2026) ----
// fetchSource reads a job folder with about six async file calls, each one a hop back to the main thread before the
// next can start. On the owner's PC at start-up the main thread was busy for seconds at a time, so every hop waited for
// it: 2 of 32 projects were read ahead in 61 s ("jobs read ahead off the main thread", health log), and everything that
// needed a project's jobs before then loaded them on the main thread instead (a 10.5 s stall-stack). This thread reads a
// whole project's job folders with plain synchronous calls, one after another, and sends them back a part at a time:
// one hop per part instead of six per job, so the read-ahead no longer waits on the main thread, and each part is
// loaded in one short step. Same bytes, same rules as fetchSource (the whole timeline only when its last line won't
// do); a thread that can't start or stops falls back to fetchSource.
export const PRIME_PART = 64 // job folders per message back
export const READ_THREADS = 3 // a project's folders are shared out between this many threads (plain reads one after another were the floor)
type FetchedJob = { i: number; name: string; rec: { exists: boolean; text?: string }; tail: Tail<TimelineEntry>; whole?: string }
const JOB_READ_WORKER = `
const { parentPort } = require('node:worker_threads')
const fs = require('node:fs')
const tailFrom = ${tailFrom.toString()}
const LOOKS = ${JSON.stringify(TAIL_LOOKS)}
function lastLine(file) {
  let fd
  try { fd = fs.openSync(file, 'r') } catch { return { kind: 'none' } }
  try {
    const size = fs.fstatSync(fd).size
    for (const look of LOOKS) {
      const n = Math.min(size, look)
      const buf = Buffer.alloc(n)
      let got = 0
      while (got < n) { const r = fs.readSync(fd, buf, got, n - got, size - n + got); if (r <= 0) break; got += r }
      if (got !== n) return { kind: 'full' }
      const t = tailFrom(buf, size)
      if (t !== 'more') return t
      if (n === size) break
    }
    return { kind: 'full' }
  } catch { return { kind: 'full' } } finally { try { fs.closeSync(fd) } catch {} }
}
function readJob(file) {
  try { return { exists: true, text: fs.readFileSync(file, 'utf8') } } catch (e) { return { exists: e && e.code === 'ENOENT' ? false : fs.existsSync(file) } }
}
parentPort.on('message', ({ id, jobs, part }) => {
  let out = []
  for (const j of jobs) {
    const rec = readJob(j.job)
    const tail = lastLine(j.timeline)
    let whole
    if (rec.text === undefined || tail.kind === 'full') { try { whole = fs.readFileSync(j.timeline, 'utf8') } catch { whole = '' } }
    out.push(whole === undefined ? { i: j.i, name: j.name, rec, tail } : { i: j.i, name: j.name, rec, tail, whole })
    if (out.length >= part) { parentPort.postMessage({ id, part: out }); out = [] }
  }
  parentPort.postMessage({ id, part: out, done: true })
})
`
// The reader threads of one store, started on first use, idle (unref'd) between projects. read() shares the folders out
// between them and calls onPart with each part as it comes (each item carries its place in `jobs`), resolving once every
// part is in; it rejects when a thread can't be used (the caller falls back, and the threads aren't used again).
function createJobReadThread(count = READ_THREADS) {
  const threads: (Worker | null)[] = Array.from({ length: count }, () => null)
  let broken = false
  let seq = 0
  const waiting = new Map<number, { onPart: (part: FetchedJob[]) => void; resolve: () => void; reject: (e: unknown) => void }>()
  const owner = new Map<number, Worker>() // a request's id → the thread reading it
  const fail = (e: unknown): void => {
    broken = true
    for (let i = 0; i < threads.length; i++) { const t = threads[i]; threads[i] = null; void t?.terminate().catch(() => {}) }
    for (const x of waiting.values()) x.reject(e)
    waiting.clear()
  }
  const thread = (n: number): Worker => {
    const had = threads[n]
    if (had) return had
    const t = new Worker(JOB_READ_WORKER, { eval: true })
    t.on('message', (m: { id: number; part: FetchedJob[]; done?: boolean }) => {
      const x = waiting.get(m.id)
      if (!x) return
      try { x.onPart(m.part) } catch (e) { waiting.delete(m.id); x.reject(e); return }
      if (!m.done) return
      waiting.delete(m.id)
      x.resolve()
      if (![...waiting.keys()].some((id) => owner.get(id) === t)) t.unref()
    })
    t.on('error', fail)
    t.on('exit', () => { if (threads[n] === t) fail(new Error('a job read thread stopped')) })
    threads[n] = t
    return t
  }
  return {
    usable: (): boolean => !broken,
    async read(jobs: { name: string; job: string; timeline: string }[], onPart: (part: FetchedJob[]) => void): Promise<void> {
      if (broken) throw new Error('a job read thread stopped')
      const per = Math.ceil(jobs.length / threads.length)
      const asks: Promise<void>[] = []
      for (let n = 0; n < threads.length && n * per < jobs.length; n++) {
        const slice = jobs.slice(n * per, (n + 1) * per).map((j, k) => ({ ...j, i: n * per + k }))
        asks.push(new Promise<void>((resolve, reject) => {
          const id = ++seq
          waiting.set(id, { onPart, resolve: () => { owner.delete(id); resolve() }, reject: (e) => { owner.delete(id); reject(e) } })
          try {
            const t = thread(n)
            owner.set(id, t)
            t.ref()
            t.postMessage({ id, jobs: slice, part: PRIME_PART })
          } catch (e) {
            waiting.delete(id)
            owner.delete(id)
            fail(e)
            reject(e)
          }
        }))
      }
      await Promise.all(asks)
    }
  }
}
const fetchedSource = (f: JobPaths, x: FetchedJob): JobSource => {
  const whole = x.whole === undefined ? undefined : parseLines<TimelineEntry>(x.whole)
  return { readJob: () => x.rec, tail: () => x.tail, timeline: () => whole ?? readLines<TimelineEntry>(f.timeline) }
}

export function createJobStore(dir: string, deps: JobStoreDeps = {}) {
  const appendLine = deps.append ?? ((file: string, data: string) => fs.appendFileSync(file, data))
  const writeFile = deps.write ?? ((file: string, data: string) => writeFileAtomicSync(file, data))
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); (t as any).unref?.(); return t })
  const clearTimer = deps.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout))
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => {})
  const indexDelay = deps.indexDelayMs ?? 1000
  const bg = deps.background
  const bgWrite = bg ? (bg.write ?? ((file: string, data: string, stillWanted: () => boolean) => writeFileAtomic(file, data, { stillWanted }))) : null
  const recordDelay = bg?.recordDelayMs ?? RECORD_DELAY_MS
  const readThread = deps.readThread === false ? null : createJobReadThread()

  const projects = new Map<string, ProjectJobs>()
  const listeners = new Set<(c: JobChange) => void>()
  const indexTimers = new Map<string, unknown>()
  const madeDirs = new Set<string>() // job folders made (or found) by this run: no mkdir on each event
  // Background saves (responsive mode): a key per file, the timers waiting for a job's quiet moment, what is being written.
  const BG_SEP = '\u0000'
  const recordTimers = new Map<string, unknown>()
  const inFlight = new Set<Promise<unknown>>()
  const generation = new Map<string, number>() // key → bumped by flush: a write started before it is dropped
  const keyOf = (pid: string, what: string): string => pid + BG_SEP + what
  const splitKey = (key: string): [string, string] => { const i = key.indexOf(BG_SEP); return [key.slice(0, i), key.slice(i + 1)] }

  const projectDir = (pid: string) => path.join(dir, safeName(pid))
  const jobDir = (pid: string, jobId: string) => path.join(projectDir(pid), safeName(jobId))
  const files = (pid: string, jobId: string) => {
    const d = jobDir(pid, jobId)
    return { dir: d, job: path.join(d, 'job.json'), timeline: path.join(d, 'timeline.jsonl'), checkpoints: path.join(d, 'checkpoints.jsonl') }
  }

  // One job from its folder, set right after a crash (see the top of this file).
  function loadJob(pid: string, jobId: string, p: ProjectJobs, src: JobSource = diskSource(files(pid, jobId))): Job | undefined {
    const f = files(pid, jobId)
    let job: Job | undefined
    let unreadable = false
    const rec = src.readJob()
    if (rec.exists) {
      try {
        if (rec.text === undefined) throw new Error('unreadable')
        job = JSON.parse(rec.text) as Job
        // A later schema may no longer have today's id/tasks layout. Check
        // the version before deciding to rebuild anything from the timeline.
        if (job && Number(job.schema) > JOB_SCHEMA) {
          p.readOnly = `job ${jobId} has schema ${Number(job.schema)}, newer than this version knows (${JOB_SCHEMA}): the project's jobs are read-only`
          return job.id === jobId && Array.isArray(job.tasks) ? job : undefined
        }
        if (!job || typeof job !== 'object' || job.id !== jobId || !Array.isArray(job.tasks)) throw new Error('not a job record')
      } catch {
        unreadable = true
        job = undefined
      }
    }
    // A readable record and a timeline whose last line it already holds (timeline lines are appended in seq order and
    // rewritten sorted, so the last is the newest): nothing to apply again and nothing cut, so only that line is read.
    // Anything else reads the whole timeline, as before.
    const tail: Tail<TimelineEntry> = job && !unreadable ? src.tail() : { kind: 'full' }
    const upToDate = tail.kind === 'none' || (tail.kind === 'line' && tail.item?.jobId === jobId && Number.isInteger(tail.item.seq) && tail.item.seq <= Number(job!.seq))
    if (upToDate) return job
    const t = src.timeline()
    const entries = t.items.filter((e) => e && Number.isInteger(e.seq) && e.jobId === jobId).sort((a, b) => a.seq - b.seq)
    // Keep the original bytes before any rewrite, including when both a
    // middle line and the tail are damaged. A copy made afterwards is too late.
    const skipped = t.bad + t.items.length - entries.length
    if (skipped) {
      const kept = keepUnreadableCopy(f.timeline)
      if (!kept) p.readOnly = `${jobId}: could not preserve the damaged timeline. The project's jobs are read-only.`
      p.problems.push(`${jobId}: ${skipped} unreadable timeline line(s) skipped (${kept ? 'a copy was kept' : 'original left in place'})`)
    }
    if (!t.clean && !p.readOnly) {
      // A crash cut the last line short (set aside, the rest kept), or left it without its newline.
      try {
        if (t.cut !== null) fs.writeFileSync(`${f.timeline}.cut-${now()}`, t.cut, { flag: 'wx' })
        writeFile(f.timeline, entries.map((e) => JSON.stringify(e) + '\n').join(''))
        if (t.cut !== null) p.problems.push(`${jobId}: a cut-off last timeline line was set aside`)
      } catch (e) {
        // Appending behind a partial JSON line would destroy the next event.
        p.readOnly = `${jobId}: could not repair the timeline. The project's jobs are read-only.`
        p.problems.push(`${jobId}: could not set a cut-off line aside (${String(e)})`)
      }
    }
    let replayed = 0
    try {
      if (!job) {
        if (unreadable && rec.text !== '' && !keepUnreadableCopy(f.job)) {
          p.readOnly = `${jobId}: could not preserve the unreadable record. The project's jobs are read-only.`
        }
        job = entries.length ? replay(entries) : undefined
        replayed = entries.length
        if (job && unreadable) p.problems.push(`${jobId}: an unreadable record was rebuilt from its timeline`)
      } else {
        for (const e of entries) if (e.seq > job.seq) { job = apply(job, e); replayed++ }
        if (replayed) p.problems.push(`${jobId}: ${replayed} event(s) newer than the record were applied again`)
      }
    } catch (e) {
      p.problems.push(`${jobId}: its timeline could not be replayed (${String(e)})`)
    }
    if (job && replayed && !p.readOnly) {
      try { writeFile(f.job, JSON.stringify(job)) } catch { /* the timeline still holds it; the next write saves it */ }
    }
    return job
  }

  function load(pid: string): ProjectJobs {
    const p = projects.get(pid)
    if (p) return p
    let names: string[] = []
    try {
      names = fs.readdirSync(projectDir(pid), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      // No jobs yet.
    }
    return loadFrom(pid, names, (name) => diskSource(files(pid, name)))
  }

  function loadFrom(pid: string, names: readonly string[], sourceOf: (name: string) => JobSource): ProjectJobs {
    const p: ProjectJobs = { jobs: new Map(), readOnly: null, problems: [] }
    for (const name of names) {
      const job = loadJob(pid, name, p, sourceOf(name))
      if (job) p.jobs.set(job.id, job)
    }
    projects.set(pid, p)
    if (p.problems.length) log(`[jobs] ${pid}: ${p.problems.join('; ')}`)
    return p
  }

  // A project's jobs loaded ahead of their first use, with every file read off the main thread (freeze fix, Nov 2026:
  // the first look at every project's jobs at start-up held the main thread 10–41 s on a busy disk). The reads are
  // made on the read thread (createJobReadThread) and loaded exactly as load() does, from those bytes, a part at a time
  // (without it: fetched a few folders at a time with async calls, then loaded in one step). A load
  // that comes first (a read or a write needs the jobs now) wins and the fetched bytes are dropped: the store has one
  // writer, and nothing is written to a project's job folders before it is loaded, so the bytes can't be stale.
  async function prime(pid: string): Promise<boolean> {
    if (projects.has(pid)) return false
    let names: string[] = []
    try {
      names = (await fs.promises.readdir(projectDir(pid), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      // No jobs yet.
    }
    if (projects.has(pid)) return false
    // On the read thread (above): each part is loaded as it arrives, in the folders' order, into a project that joins
    // the store only once every part is in (a load that came first meanwhile wins, and this one is dropped).
    if (readThread?.usable() && names.length) {
      const p: ProjectJobs = { jobs: new Map(), readOnly: null, problems: [] }
      const loaded: (Job | undefined)[] = new Array(names.length)
      try {
        await readThread.read(names.map((name) => { const f = files(pid, name); return { name, job: f.job, timeline: f.timeline } }), (part) => {
          if (projects.has(pid)) return
          for (const x of part) loaded[x.i] = loadJob(pid, x.name, p, fetchedSource(files(pid, x.name), x))
        })
        if (projects.has(pid)) return false
        for (const job of loaded) if (job) p.jobs.set(job.id, job)
        projects.set(pid, p)
        if (p.problems.length) log(`[jobs] ${pid}: ${p.problems.join('; ')}`)
        return true
      } catch {
        // The thread couldn't be used: read the async way below (nothing was kept from it).
        if (projects.has(pid)) return false
      }
    }
    const fetched = new Map<string, JobSource>()
    let next = 0
    const reader = async (): Promise<void> => {
      while (next < names.length && !projects.has(pid)) {
        const name = names[next++]
        fetched.set(name, await fetchSource(files(pid, name)))
      }
    }
    await Promise.all(Array.from({ length: Math.min(PRIME_AT_ONCE, names.length) }, reader))
    if (projects.has(pid)) return false
    loadFrom(pid, names, (name) => fetched.get(name) ?? diskSource(files(pid, name)))
    return true
  }

  function indexOf(p: ProjectJobs): { schema: number; savedAt: number; jobs: IndexLine[] } {
    const jobs = [...p.jobs.values()].sort((a, b) => a.no - b.no).map((j) => ({ id: j.id, no: j.no, title: j.title, ...(j.topic ? { topic: j.topic } : {}), state: j.state, section: sectionOf(j), updatedAt: j.updatedAt, seq: j.seq, ...(j.legacy?.keys?.length ? { keys: j.legacy.keys } : {}) }))
    return { schema: JOB_SCHEMA, savedAt: now(), jobs }
  }
  const INDEX = 'index.json'
  // The file a background key stands for, and the text to write now (the newest state, made when the write starts).
  const fileOfKey = (key: string): string => {
    const [pid, what] = splitKey(key)
    return what === INDEX ? path.join(projectDir(pid), INDEX) : files(pid, what).job
  }
  const textOfKey = (key: string): string => {
    const [pid, what] = splitKey(key)
    const p = projects.get(pid)
    if (!p || p.readOnly) return ''
    if (what === INDEX) return JSON.stringify(indexOf(p))
    const job = p.jobs.get(what)
    return job ? JSON.stringify(job) : ''
  }
  const queue = bgWrite
    ? createSaveQueue<string>({
        snapshot: textOfKey,
        write: (key, text) => {
          if (!text) return Promise.resolve(false)
          const gen = generation.get(key) ?? 0
          const done = bgWrite(fileOfKey(key), text, () => (generation.get(key) ?? 0) === gen)
          inFlight.add(done)
          const forget = (): void => { inFlight.delete(done) }
          done.then(forget, forget)
          return done
        },
        onError: (key, error, failures) => {
          const [pid, what] = splitKey(key)
          // The timeline holds every change: a record that can't be written is applied again from it on the next load.
          if (failures === 1 || failures % 12 === 0) log(`[jobs] ${pid}: the ${what === INDEX ? 'index' : `record of ${what}`} could not be saved in the background (${String((error as Error)?.message ?? error)}); tried again`)
        },
        setTimer,
        clearTimer
      })
    : null
  function saveLater(key: string, delay: number): void {
    if (recordTimers.has(key)) return
    recordTimers.set(key, setTimer(() => { recordTimers.delete(key); queue!.request(key) }, delay))
  }
  function saveIndex(pid: string): void {
    indexTimers.delete(pid)
    const p = projects.get(pid)
    if (!p || p.readOnly) return
    if (queue) { queue.request(keyOf(pid, INDEX)); return }
    try { writeFile(path.join(projectDir(pid), INDEX), JSON.stringify(indexOf(p))) } catch (e) { log(`[jobs] ${pid}: the index could not be saved (${String(e)}); it is rebuilt on the next load`) }
  }
  function indexLater(pid: string): void {
    if (indexTimers.has(pid)) return
    indexTimers.set(pid, setTimer(() => saveIndex(pid), indexDelay))
  }

  function announce(pid: string, job: Job): void {
    if (!listeners.size) return
    const change: JobChange = { projectId: pid, jobId: job.id, seq: job.seq, view: jobView(job) }
    for (const fn of listeners) {
      try { fn(change) } catch { /* a subscriber's problem never reaches the write path */ }
    }
  }

  // The one write path for a run of events (one job's events are applied in order, then written once:
  // one append of their lines, one record). Returns one result per event, in order.
  function recordMany(pid: string, events: readonly JobEvent[]): RecordResult[] {
    const out: RecordResult[] = []
    const p = load(pid)
    if (p.readOnly) return events.map(() => ({ ok: false, why: p.readOnly! }))
    const byJob = new Map<string, number[]>()
    events.forEach((e, i) => { const list = byJob.get(e.jobId) ?? []; list.push(i); byJob.set(e.jobId, list) })
    const results = new Array<RecordResult>(events.length)
    for (const [jobId, idx] of byJob) {
      let job = p.jobs.get(jobId)
      const before = job
      const entries: TimelineEntry[] = []
      for (const i of idx) {
        const e = events[i]
        const problem = eventProblem(job, e)
        if (problem) { results[i] = { ok: false, why: problem }; continue }
        const entry: TimelineEntry = { ...e, seq: (job?.seq ?? 0) + 1, ...(e.data ? { data: e.data } : {}) }
        try {
          job = apply(job, entry)
        } catch (err) {
          results[i] = { ok: false, why: `could not apply: ${String(err)}` }
          continue
        }
        entries.push(entry)
        results[i] = { ok: true, entry, job }
      }
      if (!entries.length || !job) continue
      const f = files(pid, jobId)
      try {
        if (!madeDirs.has(f.dir)) { fs.mkdirSync(f.dir, { recursive: true }); madeDirs.add(f.dir) }
        appendLine(f.timeline, entries.map((x) => JSON.stringify(x) + '\n').join(''))
      } catch (err) {
        madeDirs.delete(f.dir)
        // Nothing was saved: memory stays as it was, and each event reports it.
        for (const i of idx) if (results[i]?.ok) results[i] = { ok: false, why: `the timeline could not be written (${String(err)})` }
        if (before) p.jobs.set(jobId, before)
        continue
      }
      let warning: string | undefined
      if (queue) {
        saveLater(keyOf(pid, jobId), recordDelay) // the newest state, a moment after the job's last change
      } else {
        try {
          writeFile(f.job, JSON.stringify(job))
        } catch (err) {
          // The timeline holds the events (the truth): the next load applies them again.
          warning = `the record could not be written (${String(err)}); its timeline has the change`
        }
      }
      p.jobs.set(jobId, job)
      if (warning) for (const i of idx) if (results[i]?.ok) (results[i] as { warning?: string }).warning = warning
      indexLater(pid)
      announce(pid, job)
    }
    for (let i = 0; i < events.length; i++) out.push(results[i] ?? { ok: false, why: 'not recorded' })
    return out
  }

  return {
    dir,
    load,
    prime,
    /** Whether a project's jobs are in memory already (loaded or primed). */
    loaded: (pid: string): boolean => projects.has(pid),
    /** The one write path (design 3.2). */
    record: (pid: string, e: JobEvent): RecordResult => recordMany(pid, [e])[0],
    recordMany,
    jobs: (pid: string): Job[] => [...load(pid).jobs.values()].sort((a, b) => a.no - b.no),
    get: (pid: string, jobId: string): Job | undefined => load(pid).jobs.get(jobId),
    view: (pid: string, jobId: string): JobView | undefined => { const j = load(pid).jobs.get(jobId); return j ? jobView(j) : undefined },
    /** The next free short number (J<n>) for a new job of the project. */
    nextNo: (pid: string): number => Math.max(0, ...[...load(pid).jobs.values()].map((j) => j.no)) + 1,
    readOnly: (pid: string): string | null => load(pid).readOnly,
    problems: (pid: string): string[] => [...load(pid).problems],
    timeline: (pid: string, jobId: string): TimelineEntry[] => readLines<TimelineEntry>(files(pid, jobId).timeline).items.filter((e) => e && Number.isInteger(e.seq)).sort((a, b) => a.seq - b.seq),
    checkpoint(pid: string, cp: Omit<Checkpoint, 'id'> & { id?: string }): boolean {
      const p = load(pid)
      if (p.readOnly || !p.jobs.get(cp.jobId)?.tasks.some((t) => t.id === cp.taskId)) return false
      const f = files(pid, cp.jobId)
      const line: Checkpoint = { ...cp, id: cp.id ?? `${cp.taskId}:${cp.at}:${cp.kind}` }
      try {
        if (!madeDirs.has(f.dir)) { fs.mkdirSync(f.dir, { recursive: true }); madeDirs.add(f.dir) }
        appendLine(f.checkpoints, JSON.stringify(line) + '\n')
        return true
      } catch {
        madeDirs.delete(f.dir)
        return false
      }
    },
    checkpoints: (pid: string, jobId: string): Checkpoint[] => readLines<Checkpoint>(files(pid, jobId).checkpoints).items,
    /** The change feed (design 3.3): every saved change, straight after it is written. Nothing reads it in S0. */
    onChange(fn: (c: JobChange) => void): () => void {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    /**
     * Saves every index (and, in responsive mode, every record waiting or being written) now, whole, through the same
     * safe write, before returning (before quitting). A background write under way is dropped before its rename, so an
     * older copy never lands over this one.
     */
    flush(): void {
      const due = new Set<string>([...indexTimers.keys()].map((pid) => keyOf(pid, INDEX)))
      if (queue) for (const k of [...recordTimers.keys(), ...queue.busy()]) due.add(k)
      for (const t of indexTimers.values()) clearTimer(t)
      indexTimers.clear()
      for (const t of recordTimers.values()) clearTimer(t)
      recordTimers.clear()
      for (const k of due) {
        const [pid, what] = splitKey(k)
        generation.set(k, (generation.get(k) ?? 0) + 1)
        const text = textOfKey(k)
        if (text) {
          try {
            writeFile(fileOfKey(k), text)
          } catch (e) {
            log(`[jobs] ${pid}: the ${what === INDEX ? 'index' : `record of ${what}`} could not be saved on quitting (${String(e)}); ${what === INDEX ? 'it is rebuilt on the next load' : 'its timeline has the change'}`)
          }
        }
        queue?.settled(k)
      }
    },
    /** Responsive mode: resolves once every record and index due or being written is on the disk (tests; nothing in the app waits for it). */
    async settle(): Promise<void> {
      if (!queue) return
      for (const [pid, t] of [...indexTimers]) { clearTimer(t); saveIndex(pid) }
      for (const [key, t] of [...recordTimers]) { clearTimer(t); recordTimers.delete(key); queue.request(key) }
      for (let i = 0; i < 1000 && (queue.busy().length || inFlight.size); i++) {
        await Promise.allSettled([...inFlight])
        await new Promise<void>((r) => setImmediate(r))
      }
    },
    /** Forgets what is in memory (a test's restart): the next read loads from the folder again. */
    forget(): void {
      for (const t of indexTimers.values()) clearTimer(t)
      indexTimers.clear()
      for (const t of recordTimers.values()) clearTimer(t)
      recordTimers.clear()
      projects.clear()
    },
    /** Responsive mode: how many files are waiting to be written or being written (0 in the plain mode). */
    pendingSaves: (): number => (queue ? new Set([...recordTimers.keys(), ...queue.busy()]).size : 0),
    indexFile: (pid: string): string => path.join(projectDir(pid), 'index.json'),
    jobFiles: files
  }
}

export type JobStore = ReturnType<typeof createJobStore>

// One read-ahead (prime) per project at a time, shared by the start's pass and any view that asked first. ifLoaded never
// reads a project's jobs on the caller's thread: loaded, it answers now; not yet, it answers null, moves the project's
// read-ahead up, and onReady's listeners hear once it's in (the view asks again then). 17 Nov 2026: the activity's first
// send at start-up loaded a project's every job folder on the main thread (10 s on a loaded PC) before the read-ahead
// reached it, and the new version didn't report healthy in time (tests/startHealthStalls.test.mjs).
export function createReadAhead(store: Pick<JobStore, 'prime' | 'loaded'>) {
  const inFlight = new Map<string, Promise<boolean>>()
  const asked = new Set<string>()
  const listeners: ((projectId: string) => void)[] = []
  function prime(pid: string): Promise<boolean> {
    let p = inFlight.get(pid)
    if (!p) {
      p = store.prime(pid).catch(() => false).finally(() => {
        inFlight.delete(pid)
        if (!asked.delete(pid) || !store.loaded(pid)) return
        for (const fn of listeners) {
          try { fn(pid) } catch { /* a listener's problem is its own */ }
        }
      })
      inFlight.set(pid, p)
    }
    return p
  }
  return {
    prime,
    ifLoaded<T>(pid: string, read: () => T): T | null {
      if (store.loaded(pid)) return read()
      asked.add(pid)
      void prime(pid)
      return null
    },
    // 19 Nov 2026 (start-up freeze): every other way into a project's jobs from a timer or a hook (the wait desk's record,
    // the record's own pass, list_threads' views, a start's job numbers) loaded them on the main thread too, before the
    // read-ahead reached them: a 10.5 s stall-stack (load < readOnly < recordJobWait < the wait desk's pass).
    /** Whether the project's jobs are in memory now; when not, its read-ahead is moved up and nothing is read here. */
    held(pid: string): boolean {
      if (store.loaded(pid)) return true
      void prime(pid)
      return false
    },
    /** `fn` once the project's jobs are in memory: now when they are, else when its read-ahead is in (in call order). */
    later(pid: string, fn: () => void): void {
      if (store.loaded(pid)) { fn(); return }
      void prime(pid).then(() => { if (store.loaded(pid)) fn() })
    },
    onReady(fn: (projectId: string) => void): void {
      listeners.push(fn)
    }
  }
}
