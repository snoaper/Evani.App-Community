// Project sync's logs (docs/sync-with.md section 2): one append-only log per PC and project, written only by that
// PC. A PC's entries are taken only from that PC itself (Evani.Link stamps who a message came from), never passed on
// by another: no PC can put words in another PC's mouth. PCs swap "the highest number I hold from you" and send what
// the other lacks; an entry is taken only when it is the next number for its PC, so a repeat does nothing and a gap
// is asked for again. Nothing is merged or edited. The jobs a project shows are worked out from the entries alone
// (foldJobs), the same on every PC.
//
// Sizes: an entry's text is cut to a byte limit, with a note, when it is written and again when it is taken, so one
// entry always fits a message and a log never stalls on it. A PC's log kept here has a size limit too: past it the
// oldest entries go (the log then starts at a later number, its "floor", which its own PC tells the others).
// Electron-free; tests/syncPlace.test.mjs.

import {
  ENTRY_KINDS,
  HEX32,
  PC_ID,
  SYNC_LIMITS,
  cleanText,
  fitText,
  jobTypedOn,
  type JobOutcome,
  type SyncEntry,
  type SyncEntryBody,
  type SyncJob,
  type SyncJobState,
  type ThreadState,
  type WaitWhy
} from '../shared/projectSync'
import { redactSecrets } from './syncScreenCore'

// ---- An entry from disk or from another PC: checked, cleaned, or null ----

const int = (v: unknown, max = Number.MAX_SAFE_INTEGER): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : null)
const pcOr = (v: unknown, also: string[] = []): string | null => (typeof v === 'string' && (PC_ID.test(v) || also.includes(v)) ? v : null)
const THREAD_STATES: ThreadState[] = ['working', 'done', 'stopped', 'failed']
const OUTCOMES: JobOutcome[] = ['ok', 'error', 'stopped']
const WAIT_WHYS: WaitWhy[] = ['off', 'no-answer', 'no-pc', 'ask-files', 'declined', 'files']
export const MAX_EPOCH = 1000
// The display counter never passes this, whatever a PC sends: this PC's own next number always stays a number.
export const MAX_T = 1e12
// How far ahead of this PC's own display counter a taken entry may be: more than any honest backlog (every PC's
// whole kept log) could put it.
export const T_AHEAD = 1_000_000
// Bytes of JSON each piece of text may take, so a whole entry stays under SYNC_LIMITS.entryBytes.
const PROMPT_BYTES = 90_000 // `text` and `shown` each
const REPLY_BYTES = 180_000
const REPORT_BYTES = 170_000
const bytesOf = (s: string): number => Buffer.byteLength(s)

// `redact`: values the content scan finds in text that travels (an answer, a report, a prompt's copy) are replaced
// by the rule's name: when this PC writes an entry, and when it takes one from another PC.
//   - a function: what stands in a text's place. The engine gives one that only looks the answer up: the scan
//     itself ran before, in a process of its own (syncRedactCore.ts; review 4, SF-2), so text from another PC never
//     has a pattern run over it in Evani.App's own process;
//   - true: the scan runs here and now, in this process (a direct caller, a test: safe, and only as quick as the
//     text lets it be);
//   - false: nothing is replaced (an entry read back from this PC's own disk, which was cleaned when it was taken).
export type Redact = boolean | ((text: string) => string)
function cleanBody(b: any, redact: Redact = false): SyncEntryBody | null {
  if (!b || typeof b !== 'object' || !(ENTRY_KINDS as readonly string[]).includes(b.kind)) return null
  const job = typeof b.job === 'string' && HEX32.test(b.job) ? b.job : null
  if (!job) return null
  const stand = redact === true ? (s: string): string => redactSecrets(s).text : redact || null
  const words = (raw: unknown, chars: number, bytes: number): string => {
    const s = cleanText(raw, chars)
    return fitText(stand ? stand(s) : s, chars, bytes)
  }
  if (b.kind === 'prompt') {
    const runOn = pcOr(b.runOn, ['auto', 'here'])
    const pictures = int(b.pictures, 100)
    if (runOn === null || pictures === null || typeof b.text !== 'string') return null
    const text = words(b.text, SYNC_LIMITS.promptChars, PROMPT_BYTES)
    const shown = typeof b.shown === 'string' ? words(b.shown, SYNC_LIMITS.promptChars, PROMPT_BYTES) : ''
    return { kind: 'prompt', job, text, ...(shown && shown !== text ? { shown } : {}), pictures, runOn }
  }
  const epoch = int(b.epoch, MAX_EPOCH)
  if (epoch === null) return null
  switch (b.kind) {
    case 'placed': {
      const on = pcOr(b.on)
      return on ? { kind: 'placed', job, epoch, on, why: fitText(b.why, 300, 1200) } : null
    }
    case 'waiting': {
      const on = pcOr(b.on, [''])
      return on !== null && WAIT_WHYS.includes(b.why) ? { kind: 'waiting', job, epoch, on, why: b.why } : null
    }
    case 'moved': {
      const from = pcOr(b.from, [''])
      return from !== null ? { kind: 'moved', job, epoch, from } : null
    }
    case 'lost': {
      const on = pcOr(b.on)
      return on ? { kind: 'lost', job, epoch, on } : null
    }
    case 'held': {
      if (!Array.isArray(b.files)) return null
      const files = b.files
        .slice(0, 200)
        .filter((f: any) => f && typeof f.path === 'string' && typeof f.why === 'string')
        .map((f: any) => ({ path: fitText(f.path, 300, 620), why: fitText(f.why, 40, 160) }))
      return { kind: 'held', job, epoch, files }
    }
    case 'started':
      return { kind: 'started', job, epoch }
    case 'reply':
      return typeof b.text === 'string' ? { kind: 'reply', job, epoch, text: words(b.text, SYNC_LIMITS.replyChars, REPLY_BYTES) } : null
    case 'thread': {
      if (typeof b.run !== 'string' || !b.run || b.run.length > 120 || !THREAD_STATES.includes(b.state)) return null
      const report = typeof b.report === 'string' ? words(b.report, SYNC_LIMITS.replyChars, REPORT_BYTES) : ''
      return { kind: 'thread', job, epoch, run: fitText(b.run, 120, 400), title: words(b.title, 300, 1200), state: b.state, ...(report ? { report } : {}) }
    }
    case 'finished': {
      if (!OUTCOMES.includes(b.outcome)) return null
      const changed = int(b.changed, 1_000_000)
      return { kind: 'finished', job, epoch, outcome: b.outcome, ...(changed ? { changed } : {}) }
    }
    default:
      return null
  }
}

// The texts of an entry's body that are checked for keys and passwords before it is written or taken: exactly the
// strings cleanBody asks its `redact` about, in that order (none for a body that is no entry).
export function textsOf(body: unknown): string[] {
  const out: string[] = []
  cleanBody(body, (s) => {
    out.push(s)
    return s
  })
  return out
}

export function cleanEntry(e: any, redact: Redact = false): SyncEntry | null {
  if (!e || typeof e !== 'object') return null
  const pc = pcOr(e.pc)
  const n = int(e.n)
  const at = int(e.at)
  const body = cleanBody(e.body, redact)
  if (!pc || !n || !Number.isSafeInteger(e.t) || e.t < 0 || at === null || !body) return null
  return { pc, n, t: Math.min(e.t, MAX_T), at, body }
}

// ---- The logs of one PC's Evani.App, for every synced project ----

export interface LogDisk {
  // Every saved line of a project's logs (any order), and one more line for it.
  load(syncId: string): string[]
  append(syncId: string, line: string): void
  // All of a project's lines replaced by these (after old entries went). Without it nothing is ever trimmed.
  rewrite?(syncId: string, lines: string[]): void
}

export const memoryLogDisk = (): LogDisk & { lines: Map<string, string[]> } => {
  const lines = new Map<string, string[]>()
  return {
    lines,
    load: (id) => [...(lines.get(id) ?? [])],
    append: (id, line) => {
      lines.set(id, [...(lines.get(id) ?? []), line])
    },
    rewrite: (id, all) => {
      lines.set(id, [...all])
    }
  }
}

// One PC's log as held here: entries `floor + 1`, `floor + 2` … in `list` (the ones up to `floor` went).
interface PcLog {
  floor: number
  list: SyncEntry[]
  bytes: number
}

export interface LogLimits {
  entriesPerPc: number
  bytesPerPc: number
  entriesPerMinute: number
}

export class SyncLogs {
  private disk: LogDisk
  private limits: LogLimits
  private logs = new Map<string, Map<string, PcLog>>() // syncId -> pc -> its entries
  private clock = new Map<string, number>() // syncId -> the highest display counter seen
  private rate = new Map<string, { minute: number; n: number }>() // `${syncId}:${pc}` -> entries taken this minute

  constructor(disk: LogDisk, limits: Partial<LogLimits> = {}) {
    this.disk = disk
    this.limits = { entriesPerPc: SYNC_LIMITS.logEntriesPerPc, bytesPerPc: SYNC_LIMITS.logBytesPerPc, entriesPerMinute: SYNC_LIMITS.entriesPerMinute, ...limits }
  }

  private of(syncId: string): Map<string, PcLog> {
    let m = this.logs.get(syncId)
    if (m) return m
    m = new Map()
    this.logs.set(syncId, m)
    const loaded: SyncEntry[] = []
    for (const line of this.disk.load(syncId)) {
      try {
        const e = cleanEntry(JSON.parse(line))
        if (e) loaded.push(e)
      } catch {
        // a damaged line: the entries after it for that PC are asked for again
      }
    }
    loaded.sort((a, b) => a.n - b.n)
    for (const e of loaded) {
      // A log may start at a later number (its older entries went): the first one found says where.
      if (!m.has(e.pc)) m.set(e.pc, { floor: e.n - 1, list: [], bytes: 0 })
      this.put(syncId, m, e)
    }
    return m
  }

  // Only the next number for its PC is ever added.
  private put(syncId: string, m: Map<string, PcLog>, e: SyncEntry): boolean {
    const log = m.get(e.pc) ?? { floor: 0, list: [], bytes: 0 }
    if (e.n !== log.floor + log.list.length + 1) return false
    log.list.push(e)
    log.bytes += bytesOf(JSON.stringify(e))
    m.set(e.pc, log)
    if (e.t > (this.clock.get(syncId) ?? 0)) this.clock.set(syncId, e.t)
    return true
  }

  private top(m: Map<string, PcLog>, pc: string): number {
    const log = m.get(pc)
    return log ? log.floor + log.list.length : 0
  }

  // The highest number held from each PC.
  have(syncId: string): Record<string, number> {
    const m = this.of(syncId)
    const out: Record<string, number> = {}
    for (const pc of m.keys()) out[pc] = this.top(m, pc)
    return out
  }

  // This PC writes its own log: the only way an entry of `me` comes to be. `redact`: see cleanBody.
  write(syncId: string, me: string, body: SyncEntryBody, now: number, redact: Redact = true): SyncEntry | null {
    const m = this.of(syncId)
    const clean = cleanBody(body, redact)
    if (!clean || !PC_ID.test(me)) return null
    const e: SyncEntry = { pc: me, n: this.top(m, me) + 1, t: Math.min((this.clock.get(syncId) ?? 0) + 1, MAX_T), at: now, body: clean }
    const line = JSON.stringify(e)
    if (bytesOf(line) > SYNC_LIMITS.entryBytes) return null // can't happen: every text is cut to fit
    this.put(syncId, m, e)
    this.disk.append(syncId, line)
    this.trim(syncId)
    return e
  }

  // The entries of a message that may be `from`'s own next ones, in the order of their numbers. Told by what costs
  // nothing to look at (whose they say they are, and a number): nothing is cleaned or scanned here (review 4, SF-2:
  // every entry of a message used to be cleaned and scanned first, whoever's it was and whether or not it was new).
  private own(raw: unknown[], from: string): { n: number }[] {
    const list = raw.slice(0, SYNC_LIMITS.entriesPerMessage * 2).filter((e): e is { n: number } => !!e && typeof e === 'object' && (e as { pc?: unknown }).pc === from && Number.isSafeInteger((e as { n?: unknown }).n) && (e as { n: number }).n > 0)
    return list.sort((a, b) => a.n - b.n)
  }

  // How many more entries may be taken from a PC this minute. No more than a PC can honestly write in a minute: a
  // flood is dropped, and asked for again later.
  private used(syncId: string, from: string, now: number): { key: string; minute: number; used: number } {
    const key = `${syncId}:${from}`
    const minute = Math.floor(now / 60_000)
    return { key, minute, used: this.rate.get(key)?.minute === minute ? this.rate.get(key)!.n : 0 }
  }

  // What `take` would take of a message right now, and the texts in those entries that are checked for keys and
  // passwords first (cleanBody's `redact`). Nothing is changed and no text is scanned: the caller has the texts
  // checked in a process of its own, then calls `take` with the answers. Entries that aren't that PC's own, repeats,
  // numbers past the next one and whatever is past this minute's room are left out before anything is cleaned.
  wanted(syncId: string, me: string, from: string, raw: unknown[], o: { floor?: number; now?: number } = {}): { entries: number; texts: string[] } {
    const texts: string[] = []
    if (!PC_ID.test(from) || from === me) return { entries: 0, texts }
    let next = Math.max(this.top(this.of(syncId), from), int(o.floor) ?? 0) + 1
    let room = Math.max(0, this.limits.entriesPerMinute - this.used(syncId, from, o.now ?? 0).used)
    let entries = 0
    for (const e of this.own(raw, from)) {
      if (e.n < next) continue
      if (e.n > next || room <= 0) break
      const mine: string[] = []
      if (
        !cleanEntry(e, (s) => {
          mine.push(s)
          return s
        })
      )
        continue
      texts.push(...mine)
      entries++
      next++
      room--
    }
    return { entries, texts }
  }

  // Entries from the PC `from`: only its own log is taken from it, and `me`'s own log from nobody. `floor`: its log
  // starts after that number now (what came before went there); a hole that can never be filled is jumped over.
  // Answers what was new, and whether its next number is still missing (`gaps`: that PC, or nothing).
  // `redact`: see cleanBody. Only an entry that is that PC's own next number, within this minute's room, is cleaned.
  take(syncId: string, me: string, from: string, raw: unknown[], o: { floor?: number; now?: number; redact?: Redact } = {}): { taken: SyncEntry[]; gaps: string[] } {
    const m = this.of(syncId)
    const taken: SyncEntry[] = []
    if (!PC_ID.test(from) || from === me) return { taken, gaps: [] }
    let rewrite = false
    const floor = int(o.floor) ?? 0
    if (floor > this.top(m, from)) {
      m.set(from, { floor, list: [], bytes: 0 })
      rewrite = true
    }
    const { key, minute, used } = this.used(syncId, from, o.now ?? 0)
    let room = Math.max(0, this.limits.entriesPerMinute - used)
    let gap = false
    for (const rawEntry of this.own(raw, from)) {
      const next = this.top(m, from) + 1
      if (rawEntry.n < next) continue // a repeat
      if (rawEntry.n > next || room <= 0) {
        gap = true
        break
      }
      const e = cleanEntry(rawEntry, o.redact ?? true)
      if (!e) continue // not an entry: its number stays missing, and whatever follows it waits
      // The display counter is the sender's own word. Here it is never lower than this PC's own counter when the
      // entry arrives (a PC can't slip its entries in before what is already shown here), and never far ahead of it
      // (a PC can't push every later entry of every PC to the same number).
      const clock = this.clock.get(syncId) ?? 0
      e.t = Math.min(Math.max(e.t, clock), clock + T_AHEAD, MAX_T)
      const line = JSON.stringify(e)
      if (bytesOf(line) > SYNC_LIMITS.entryBytes) {
        gap = true
        break
      }
      this.put(syncId, m, e)
      if (!rewrite || !this.disk.rewrite) this.disk.append(syncId, line)
      taken.push(e)
      room--
    }
    this.rate.set(key, { minute, n: used + taken.length })
    if (rewrite) this.save(syncId)
    this.trim(syncId)
    return { taken, gaps: gap ? [from] : [] }
  }

  // What this PC's own log holds past `theirs` (the number the other PC has of it), oldest first, at most `max`
  // entries and `maxBytes` of JSON. `floor`: where this log starts now, when the other PC is behind that.
  missingFor(syncId: string, me: string, theirs: number, max: number = SYNC_LIMITS.entriesPerMessage, maxBytes: number = SYNC_LIMITS.messageBytes - 4000): { entries: SyncEntry[]; floor: number } {
    const log = this.of(syncId).get(me)
    if (!log) return { entries: [], floor: 0 }
    const held = Number.isSafeInteger(theirs) && theirs > 0 ? theirs : 0
    const from = Math.max(held, log.floor)
    const entries: SyncEntry[] = []
    let bytes = 0
    for (const e of log.list.slice(from - log.floor)) {
      const size = bytesOf(JSON.stringify(e))
      if (entries.length >= max || (entries.length && bytes + size > maxBytes)) break
      entries.push(e)
      bytes += size
    }
    return { entries, floor: held < log.floor ? log.floor : 0 }
  }

  // Past its limit a PC's log loses its oldest entries, a quarter over the limit at a time (so the file is
  // rewritten now and then, not for every entry).
  private trim(syncId: string): void {
    if (!this.disk.rewrite) return
    const m = this.of(syncId)
    let changed = false
    for (const log of m.values()) {
      if (log.list.length <= this.limits.entriesPerPc * 1.25 && log.bytes <= this.limits.bytesPerPc * 1.25) continue
      let drop = 0
      let bytes = log.bytes
      while (drop < log.list.length - 1 && (log.list.length - drop > this.limits.entriesPerPc || bytes > this.limits.bytesPerPc)) bytes -= bytesOf(JSON.stringify(log.list[drop++]))
      if (!drop) continue
      log.list.splice(0, drop)
      log.floor += drop
      log.bytes = bytes
      changed = true
    }
    if (changed) this.save(syncId)
  }

  private save(syncId: string): void {
    if (!this.disk.rewrite) return
    const lines: string[] = []
    for (const log of this.of(syncId).values()) for (const e of log.list) lines.push(JSON.stringify(e))
    this.disk.rewrite(syncId, lines)
  }

  // Every entry, in display order: the display counter, then PC id, then the PC's own number.
  all(syncId: string): SyncEntry[] {
    const out: SyncEntry[] = []
    for (const log of this.of(syncId).values()) out.push(...log.list)
    return out.sort((a, b) => a.t - b.t || (a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : a.n - b.n))
  }

  jobs(syncId: string): SyncJob[] {
    return foldJobs(this.all(syncId))
  }
}

// ---- The jobs, from the entries alone ----

// Who may say what: only the PC a prompt was typed on places, moves and holds its job; only the PC a job was placed
// on (for that epoch) reports its start, answers, threads and end. An older epoch's reports are kept as "replaced".
export function foldJobs(entries: SyncEntry[]): SyncJob[] {
  const jobs = new Map<string, SyncJob>()
  const stance = new Map<string, SyncEntry>() // job -> the typing PC's latest word on it
  const placedOn = new Map<string, string>() // `${job}:${epoch}` -> pc
  const reports = new Map<string, Map<string, SyncEntry[]>>() // job -> `${epoch}:${pc}` -> the running PC's entries

  for (const e of entries) {
    const b = e.body
    if (b.kind === 'prompt') {
      // A job belongs to the PC its id names (review 2, SF-1): a prompt entry any other PC writes under that id is
      // not that job, and changes nothing about how it looks, whatever display counter it carries.
      if (!jobTypedOn(b.job, e.pc)) continue
      if (!jobs.has(b.job))
        jobs.set(b.job, {
          job: b.job,
          typedOn: e.pc,
          at: e.at,
          text: b.text,
          shown: b.shown ?? b.text,
          pictures: b.pictures,
          runOn: b.runOn,
          epoch: 0,
          on: '',
          state: 'deciding',
          waitWhy: null,
          placedWhy: '',
          replies: [],
          threads: [],
          changed: 0,
          held: [],
          replaced: [],
          order: e.t
        })
    }
  }
  for (const e of entries) {
    const b = e.body
    if (b.kind === 'prompt') continue
    const j = jobs.get(b.job)
    if (!j) continue
    if (b.kind === 'placed' || b.kind === 'waiting' || b.kind === 'moved' || b.kind === 'lost' || b.kind === 'held') {
      if (e.pc !== j.typedOn) continue
      if (b.kind === 'placed') placedOn.set(`${b.job}:${b.epoch}`, b.on)
      if (b.kind === 'held') {
        if (b.epoch >= j.epoch) j.held = b.files
        continue
      }
      const prev = stance.get(b.job)
      if (!prev || b.epoch > (prev.body as { epoch: number }).epoch || (b.epoch === (prev.body as { epoch: number }).epoch && e.n > prev.n)) stance.set(b.job, e)
      if (b.epoch > j.epoch) j.epoch = b.epoch
    } else {
      let mine = reports.get(b.job)
      if (!mine) reports.set(b.job, (mine = new Map()))
      const key = `${b.epoch}:${e.pc}`
      const list = mine.get(key)
      if (list) list.push(e)
      else mine.set(key, [e])
    }
  }

  for (const j of jobs.values()) {
    const s = stance.get(j.job)?.body
    let state: SyncJobState = 'deciding'
    if (s?.kind === 'placed') {
      j.on = s.on
      j.placedWhy = s.why
      state = 'placed'
    } else if (s?.kind === 'waiting') {
      j.on = s.on
      j.waitWhy = s.why
      state = 'waiting'
    } else if (s?.kind === 'lost') {
      j.on = s.on
      state = 'lost'
    }
    for (const [key, list] of reports.get(j.job) ?? []) {
      const [ep, pc] = key.split(':')
      const epoch = Number(ep)
      const ordered = [...list].sort((a, b) => a.n - b.n)
      const replies = ordered.flatMap((e) => (e.body.kind === 'reply' ? [e.body.text] : []))
      const end = ordered.flatMap((e) => (e.body.kind === 'finished' ? [e.body] : [])).pop()
      if (epoch === j.epoch && pc === placedOn.get(`${j.job}:${epoch}`) && (state === 'placed' || state === 'lost')) {
        j.replies = replies
        const threads = new Map<string, { run: string; title: string; state: ThreadState; report: string }>()
        for (const e of ordered) if (e.body.kind === 'thread') threads.set(e.body.run, { run: e.body.run, title: e.body.title, state: e.body.state, report: e.body.report ?? '' })
        j.threads = [...threads.values()]
        if (end) {
          j.changed = end.changed ?? 0
          state = end.outcome === 'ok' ? 'done' : end.outcome === 'error' ? 'failed' : 'stopped'
        } else if (state === 'placed' && ordered.some((e) => e.body.kind === 'started')) state = 'running'
      } else if (epoch < j.epoch) {
        j.replaced.push({ on: pc, epoch, outcome: end?.outcome ?? null, text: replies[replies.length - 1] ?? '' })
      }
    }
    j.replaced.sort((a, b) => a.epoch - b.epoch || (a.on < b.on ? -1 : 1))
    j.state = state
  }
  return [...jobs.values()].sort((a, b) => a.order - b.order || (a.typedOn < b.typedOn ? -1 : a.typedOn > b.typedOn ? 1 : a.job < b.job ? -1 : 1))
}
