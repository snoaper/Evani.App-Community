// Project sync reads file content in a process of its own (docs/sync-with.md section 4; the Evani Bible's SAFE-41;
// review 3, MF-1). A file that travels may be anything: a PDF or Word file of a few hundred bytes froze a test copy
// of Evani.App, or ran it out of memory, when its content was read in Evani.App's own process. So Evani.App never
// runs a pattern or a document reader over a file's content itself. This file is the side that stays in Evani.App: it
// starts the reader (syncReader.ts: a small Node program with nothing but the scan in it), hands it one file at a
// time over a pipe, and takes back a few words: clean, a secret (the rule's name), not readable. Electron-free;
// tests/syncReader.test.mjs.
//
// The reader's limits, all enforced from outside the code that reads:
//   memory   its heap is capped when it starts (--max-old-space-size), and a watch thread inside it ends the whole
//            process when it holds more than `rssMb` in all (buffers too);
//   time     every file has a time limit by its size; past it the process is stopped by its PID;
//   output   an answer is one short line; anything longer stops the process.
// A reader that ends, is stopped, or answers nonsense fails that one file: it goes to the owner's "ask me" card
// (never "checked"), the next file gets a fresh reader, and Evani.App itself is untouched.
//
// Nothing is read twice in vain: an answer is remembered by the content's SHA-256 while Evani.App runs, and a
// failure is written down (`memo`), with the file being read at that moment once it takes more than a blink.
//
// A file that was being read when Evani.App closed is "not checked yet", never "failed" (review 4, SF-3): closing
// Evani.App (a quit, Restart & update) ends the read without a note against the file, and it is read again next
// time. Only when Evani.App ended without closing (a crash, the power) while a file was being read is that file
// remembered: it is read once more at the next start, and counts as failed ('interrupted') only if Evani.App ends
// that way again while reading it. So no file can stop Evani.App at every start, and no quit costs a file 30 days
// on the owner's card.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ReadAsk {
  bare: boolean // values without quotes count (settings files, documents, plain text)
  plain?: boolean // only the patterns: nothing is unpacked (a piece of a file too big to hold)
  text?: boolean // the content is text already (it is never unpacked)
  // The content is a text that travels as a message (an answer, a report, a prompt): the answer is where to cut it
  // (syncRedactCore.ts reads it; review 4, SF-2), not whether it may go.
  redact?: boolean
}

// What the reader says about one file. The words are checked by the caller (syncScreenCore.ts): a rule's name, flags,
// a kind from a short list. Nothing a file holds is ever in it.
export type ReadAnswer = Record<string, unknown>

export type ReadFailure =
  | 'time' // past its time limit
  | 'memory' // it ran out of memory
  | 'crash' // the reader ended before it answered
  | 'output' // it answered more than an answer is
  | 'interrupted' // Evani.App ended without closing while it was being read, twice in a row
  | 'broken' // the reader itself can't be started: nothing can be checked on this PC right now

export type ReadResult = { ok: true; answer: ReadAnswer } | { ok: false; why: ReadFailure }

export interface ReaderLaunch {
  command: string
  flags: string[] // for the program that runs the script (before it)
  script: string
  env: NodeJS.ProcessEnv
}

export interface ReaderMemo {
  load(): string | null
  save(text: string): void
}

export interface ReaderOptions {
  launch?: () => ReaderLaunch
  heapMb?: number
  rssMb?: number
  timeoutMs?: (bytes: number) => number
  startMs?: number // how long a new reader may take to say it is ready
  idleMs?: number // a reader nothing was asked of this long ends
  slowMs?: number // a file still being read after this long is written down first
  memo?: ReaderMemo | null
  keep?: number // how many answers are remembered while Evani.App runs
  lowPriority?: boolean // below everything else on the PC (the default); false for the short texts of the chat
  now?: () => number
  log?: (line: string) => void
}

export interface Reader {
  read(content: Buffer, ask: ReadAsk): Promise<ReadResult>
  stop(): void
  // For tests and the log.
  stats(): { started: number; asked: number; remembered: number; failed: number; pid: number | null }
}

export const READER_HEAP_MB = 512
export const READER_RSS_MB = 1536
export const READER_ANSWER_BYTES = 16 * 1024
// 20 s, and a second more for every MB (a 64 MB file read whole: 84 s).
export const readerTimeoutMs = (bytes: number): number => 20_000 + Math.ceil(bytes / (1024 * 1024)) * 1000
const MEMO_VERSION = 1
const MEMO_ENTRIES = 4000
const MEMO_KEEP_MS = 30 * 24 * 3600 * 1000
const GOOD_ENTRIES = 20_000

// ---- How the reader is started ----

// Only what a Node program needs to start: no NODE_OPTIONS (which could lift the memory cap or load other code),
// nothing of the user's.
function readerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k]
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

// From source (the tests): Node strips the types itself, and this small hook finds "./file" as "./file.ts".
const TS_RESOLVE = `data:text/javascript,${encodeURIComponent("export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (!/^\\.\\.?\\//.test(s) || /\\.[cm]?[jt]s$/.test(s)) throw e; return n(s + '.ts', c) } }")}`
const TS_REGISTER = `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module'; register(${JSON.stringify(TS_RESOLVE)})`)}`

// The built app has the reader as its own file next to the main one (electron.vite.config.ts: syncReader.js).
export function defaultReaderLaunch(): ReaderLaunch {
  if (typeof __dirname === 'string') return { command: process.execPath, flags: [], script: path.join(__dirname, 'syncReader.js'), env: readerEnv() }
  const here = path.dirname(fileURLToPath(import.meta.url))
  return { command: process.execPath, flags: ['--import', TS_REGISTER], script: path.join(here, 'syncReader.ts'), env: readerEnv() }
}

// ---- What is remembered ----

interface Memo {
  failed: Map<string, { why: ReadFailure; at: number }>
  pending: Map<string, number>
  // Files that were being read when Evani.App last ended without closing: each is read once more.
  again: Map<string, number>
}

function loadMemo(disk: ReaderMemo | null | undefined, now: number): Memo {
  const memo: Memo = { failed: new Map(), pending: new Map(), again: new Map() }
  if (!disk) return memo
  try {
    const raw = JSON.parse(disk.load() ?? 'null')
    if (!raw || raw.v !== MEMO_VERSION) return memo
    const whys = new Set(['time', 'memory', 'crash', 'output', 'interrupted'])
    const keyed = (e: unknown): e is [string, ...unknown[]] => Array.isArray(e) && typeof e[0] === 'string' && e[0].length <= 80
    for (const e of Array.isArray(raw.failed) ? raw.failed.slice(-MEMO_ENTRIES) : [])
      if (keyed(e) && whys.has(e[1] as string) && typeof e[2] === 'number' && now - e[2] < MEMO_KEEP_MS) memo.failed.set(e[0], { why: e[1] as ReadFailure, at: e[2] })
    for (const e of Array.isArray(raw.again) ? raw.again.slice(-MEMO_ENTRIES) : []) if (keyed(e) && typeof e[1] === 'number' && now - e[1] < MEMO_KEEP_MS) memo.again.set(e[0], e[1])
    // A pending note is still there only when Evani.App ended without closing (closing clears them: stop). The
    // file it names is read once more; one that was already on that second read has failed.
    for (const e of Array.isArray(raw.pending) ? raw.pending.slice(-MEMO_ENTRIES) : []) {
      if (!keyed(e)) continue
      if (memo.again.delete(e[0])) memo.failed.set(e[0], { why: 'interrupted', at: now })
      else if (!memo.failed.has(e[0])) memo.again.set(e[0], now)
    }
  } catch {}
  return memo
}

const memoText = (m: Memo): string =>
  JSON.stringify({ v: MEMO_VERSION, failed: [...m.failed].slice(-MEMO_ENTRIES).map(([k, v]) => [k, v.why, v.at]), pending: [...m.pending], again: [...m.again].slice(-MEMO_ENTRIES) })

// ---- The reader ----

export function createReader(o: ReaderOptions = {}): Reader {
  const now = o.now ?? Date.now
  const log = o.log ?? (() => undefined)
  const launch = o.launch ?? defaultReaderLaunch
  const heapMb = o.heapMb ?? READER_HEAP_MB
  const rssMb = o.rssMb ?? READER_RSS_MB
  const timeoutMs = o.timeoutMs ?? readerTimeoutMs
  const startMs = o.startMs ?? 20_000
  const idleMs = o.idleMs ?? 4000
  const slowMs = o.slowMs ?? 300
  const keep = o.keep ?? GOOD_ENTRIES
  const memo = loadMemo(o.memo, now())
  const good = new Map<string, ReadAnswer>()
  const stats = { started: 0, asked: 0, remembered: 0, failed: 0 }
  // The pending list was folded into "read once more" and the failures: write that down before anything is read.
  let saved = ''
  const save = (): void => {
    if (!o.memo) return
    const text = memoText(memo)
    if (text === saved) return
    try {
      o.memo.save(text)
      saved = text
    } catch (e) {
      log(`the reader's notes couldn't be saved: ${String((e as Error)?.message ?? e).slice(0, 120)}`)
    }
  }
  save()

  interface Running {
    child: ChildProcess
    ready: Promise<boolean>
    out: string
    err: string
    gone: boolean
    onLine: ((line: string) => void) | null
    onGone: (() => void) | null
  }
  let running: Running | null = null
  let brokenUntil = 0
  let chain: Promise<unknown> = Promise.resolve()
  let idle: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  // The read under way, so it can be ended from outside (stop).
  let inFlight: ((res: ReadResult) => void) | null = null

  const hold = (r: Running, on: boolean): void => {
    // While nothing is asked the reader keeps no program open that would otherwise be done (a test, the app at quit).
    const ends = [r.child, r.child.stdin, r.child.stdout, r.child.stderr] as { ref?: () => void; unref?: () => void }[]
    for (const e of ends) (on ? e?.ref : e?.unref)?.call(e)
  }

  const end = (r: Running, kill: boolean): void => {
    if (running === r) running = null
    if (r.gone) return
    try {
      if (kill) r.child.kill()
      else r.child.stdin?.end()
    } catch {}
  }

  function start(): Running {
    const l = launch()
    stats.started++
    const child = spawn(l.command, [...l.flags, `--max-old-space-size=${heapMb}`, l.script, `--rss-mb=${rssMb}`], { env: l.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const r: Running = { child, ready: Promise.resolve(false), out: '', err: '', gone: false, onLine: null, onGone: null }
    // Below everything else on the PC: reading files never slows the owner's work.
    try {
      if (child.pid && o.lowPriority !== false) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {}
    r.ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), startMs)
      r.onLine = (line) => {
        clearTimeout(timer)
        r.onLine = null
        resolve(line === '{"ready":1}')
      }
      r.onGone = () => {
        clearTimeout(timer)
        resolve(false)
      }
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      r.out += chunk
      // An answer is one short line: more than that is not an answer.
      if (r.out.length > READER_ANSWER_BYTES && !r.out.includes('\n')) {
        r.out = ''
        r.onLine?.('\u0000too-long')
        return
      }
      for (let nl = r.out.indexOf('\n'); nl >= 0; nl = r.out.indexOf('\n')) {
        const line = r.out.slice(0, nl)
        r.out = r.out.slice(nl + 1)
        r.onLine?.(line.length > READER_ANSWER_BYTES ? '\u0000too-long' : line)
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (r.err.length < 8000) r.err += chunk
    })
    const gone = (): void => {
      if (r.gone) return
      r.gone = true
      if (running === r) running = null
      r.onGone?.()
    }
    child.on('error', gone)
    child.on('exit', gone)
    child.stdin?.on('error', () => undefined)
    return r
  }

  async function ask(content: Buffer, q: ReadAsk, key: string): Promise<ReadResult> {
    if (stopped || now() < brokenUntil) return { ok: false, why: 'broken' }
    if (idle) clearTimeout(idle)
    idle = null
    let r = running
    if (!r) {
      try {
        r = running = start()
      } catch (e) {
        log(`the reader couldn't be started: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
        brokenUntil = now() + 60_000
        return { ok: false, why: 'broken' }
      }
    }
    hold(r, true)
    if (!(await r.ready)) {
      // It never said it was ready: the reader itself is broken, whatever the file is.
      log(`the reader didn't start: ${r.err.trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`)
      end(r, true)
      brokenUntil = now() + 60_000
      return { ok: false, why: 'broken' }
    }
    const limit = Math.max(1000, timeoutMs(content.length))
    const head = Buffer.from(JSON.stringify({ bare: q.bare, plain: !!q.plain, text: !!q.text, ...(q.redact ? { redact: true } : {}), bytes: content.length, ms: limit }), 'utf8')
    const size = Buffer.alloc(4)
    size.writeUInt32BE(head.length, 0)
    const running0 = r
    const result = await new Promise<ReadResult>((resolve) => {
      let done = false
      const finish = (res: ReadResult): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearTimeout(slow)
        running0.onLine = null
        running0.onGone = null
        if (inFlight === finish) inFlight = null
        resolve(res)
      }
      inFlight = finish
      const timer = setTimeout(() => {
        end(running0, true)
        finish({ ok: false, why: 'time' })
      }, limit)
      // A file that takes more than a blink is written down before it can take longer: if Evani.App ends now
      // without closing, the next start knows which file it was.
      const slow = setTimeout(() => {
        if (!o.memo) return
        memo.pending.set(key, now())
        save()
      }, slowMs)
      running0.onLine = (line) => {
        if (line.startsWith('\u0000')) {
          end(running0, true)
          return finish({ ok: false, why: 'output' })
        }
        let answer: unknown
        try {
          answer = JSON.parse(line)
        } catch {
          answer = null
        }
        if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
          end(running0, true)
          return finish({ ok: false, why: 'output' })
        }
        finish({ ok: true, answer: answer as ReadAnswer })
      }
      running0.onGone = () => finish({ ok: false, why: /heap out of memory|Allocation failed|out of memory/i.test(running0.err) ? 'memory' : 'crash' })
      if (running0.gone) return running0.onGone()
      try {
        running0.child.stdin?.write(size)
        running0.child.stdin?.write(head)
        running0.child.stdin?.write(content)
      } catch {
        end(running0, true)
        finish({ ok: false, why: 'crash' })
      }
    })
    if (running === running0) {
      hold(running0, false)
      idle = setTimeout(() => {
        if (running === running0) end(running0, false)
      }, idleMs)
      idle.unref?.()
    }
    return result
  }

  function read(content: Buffer, q: ReadAsk): Promise<ReadResult> {
    const key = `${createHash('sha256').update(content).digest('hex')}:${q.bare ? 1 : 0}${q.plain ? 1 : 0}${q.text ? 1 : 0}${q.redact ? 'r' : ''}`
    const run = async (): Promise<ReadResult> => {
      const had = good.get(key)
      if (had) {
        stats.remembered++
        return { ok: true, answer: had }
      }
      const failed = memo.failed.get(key)
      if (failed) {
        stats.remembered++
        return { ok: false, why: failed.why }
      }
      stats.asked++
      const res = await ask(content, q, key)
      let noted = memo.pending.delete(key)
      if (res.ok) {
        good.set(key, res.answer)
        while (good.size > keep) good.delete(good.keys().next().value as string)
        if (memo.again.delete(key)) noted = true // read through this time
      } else if (res.why !== 'broken') {
        stats.failed++
        memo.failed.set(key, { why: res.why, at: now() })
        memo.again.delete(key)
        if (memo.failed.size > MEMO_ENTRIES) memo.failed.delete(memo.failed.keys().next().value as string)
        log(`a file couldn't be read through (${res.why}); it is asked about instead`)
      }
      // 'broken' (no reader, or Evani.App is closing) says nothing about the file: it is not checked yet.
      if (noted || !res.ok) save()
      return res
    }
    // One file at a time: a failure is always that file's.
    const next = chain.then(run, run)
    chain = next.catch(() => undefined)
    return next
  }

  return {
    read,
    // Evani.App is closing (a quit, Restart & update), or this reader is no longer wanted. A read under way ends as
    // "not checked yet" ('broken': never a note against the file), and no file stays written down as being read:
    // each is read again next time (review 4, SF-3). Done here and now, not in a later step: the app may be gone
    // before one runs.
    stop: () => {
      stopped = true
      if (idle) clearTimeout(idle)
      inFlight?.({ ok: false, why: 'broken' })
      if (running) end(running, true)
      if (memo.pending.size) {
        memo.pending.clear()
        save()
      }
    },
    stats: () => ({ ...stats, pid: running?.child.pid ?? null })
  }
}

// ---- The one reader Evani.App's own process uses ----

let shared: Reader | null = null
let sharedOptions: ReaderOptions = {}

// Called once by the app (projectSync.ts) with where its notes are kept; without it nothing is written down.
export function configureReader(o: ReaderOptions): void {
  stopSharedReader()
  sharedOptions = o
}

export function sharedReader(): Reader {
  shared ??= createReader(sharedOptions)
  return shared
}

// ---- And the one for the texts of the chat ----

// Answers, reports and prompts are checked for keys and passwords before they travel, and when they arrive (review
// 4, SF-2): in a reader of their own, so a text never waits behind a file that takes its time. Nothing is written
// down for it (a text is not a file that comes back), a text gets a few seconds at most, and it runs at normal
// priority: it is small work the chat waits for.
export const TEXT_READ_MS = 3000
let sharedText: Reader | null = null
export function sharedTextReader(): Reader {
  // It stays for two minutes after its last text: while a chat is in use it isn't started again for every message.
  sharedText ??= createReader({ log: sharedOptions.log, memo: null, timeoutMs: () => TEXT_READ_MS, heapMb: 256, rssMb: 512, keep: 200, lowPriority: false, idleMs: 120_000 })
  return sharedText
}

export function stopSharedReader(): void {
  shared?.stop()
  shared = null
  sharedText?.stop()
  sharedText = null
}
