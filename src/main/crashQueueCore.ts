// Crash and error reports on this computer: building one (scrubbed), keeping
// the newest 20, and sending the ones you agreed to, with retries that back
// off when the collector can't be reached. crashReport.ts wires it to Electron.
//
// On disk (<userData>/crash-reports/reports/<id>.json), one file per report:
//   { report, status, detail, attempts, nextTryAt, sentAt, jsonSent, local }
// `report` is exactly what is sent (already scrubbed); `local` never leaves
// this computer (where the crash file is).
//
// No Electron here: tests load it directly.

import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { CRASH_SCHEMA, KEEP_FEEDBACK, KEEP_REPORTS, LOG_TAIL_LINES, KIND_TITLE, isCrashKind, type CrashDetail, type CrashKind, type CrashReportSummary, type CrashStatus, type FeedbackPayload, type StuckTaskInfo } from '../shared/crashReports'
import { clipWhole, scrubLogLine, scrubText, type ScrubContext } from './crashScrubCore'
import { causeChain, cleanComponentStack, safeLabel, topFrame, type StackFrame, type WindowErrorContext } from '../shared/errorContext'
import type { NativeCrashInfo } from './nativeCrashCore'
import { benignWindowNotice } from '../shared/benignWindowErrors'

// Schema 2 (CRASH_SCHEMA) since the 'stuck-task' kind and its `stuck` fields; schema 1 reports (kept
// from before, or from older copies) read the same. The fields marked "newer" are optional additions (the
// collector and every reader accept reports with or without them). The order
// of the keys is the order in the JSON, and it matters: what finds the cause
// comes first (the error, where, the window, breadcrumbs, warnings), the
// periodic filler (logTail) last, so a report cut short loses the filler.
export interface CrashReport {
  schema: 1 | 2
  id: string
  kind: CrashKind
  time: number
  error?: { name?: string; message: string; stack?: string; cause?: { name?: string; message: string }[]; componentStack?: string }
  where?: StackFrame // newer: the first stack frame (bundle file name, line, column) for the source maps kept per build
  stuck?: StuckTaskInfo // schema 2, kind 'stuck-task': the task's ids, step, review status and repair ladder
  window?: WindowErrorContext // newer: the window's view, size, memory and breadcrumbs (window errors)
  counts?: { projects?: number } // newer
  logErrors?: string[] // newer: the last error and warning entries from the logs
  logEvents?: string[] // newer: the last log lines that aren't periodic snapshots
  app: { name: string; version: string; build?: string; dirty?: boolean; install?: string; shell?: string; electron?: string; chrome?: string; node?: string }
  os: { platform: string; release: string; arch: string; locale?: string }
  process?: { type?: string; reason?: string; exitCode?: number; name?: string; pages?: number } // pages: how many of the window's pages heard one shared helper's stop (rust shell)
  crash?: NativeCrashInfo // newer, kind 'native-crash': what the crash file says, in plain words (nativeCrashCore.ts)
  feedback?: FeedbackPayload // only on kind 'feedback' (feedbackCore.ts)
  dump?: { file: string; bytes: number } // the crash file's name (no folder)
  signature: string // the same error has the same one
  count: number // times it happened in that run
  installId: string // random, made on this computer; says nothing about you
  logTail: string[] // the last lines of the logs; periodic snapshots and census lines capped (compactTail)
}

// Report size: the whole JSON is kept under this; logTail, then logEvents,
// lose their oldest lines first.
export const REPORT_MAX_CHARS = 40_000
export const LOG_ERRORS_MAX = 20 // entries (an entry is a line and the stack under it)
export const LOG_EVENTS_MAX = 40
export const LOG_TAIL_KEEP = 40
export const LOG_TAIL_NOISE_KEEP = 3 // periodic lines (snapshot, census...) of each kind kept in logTail; the rest summed up

export interface StoredReport {
  report: CrashReport
  status: CrashStatus
  detail?: CrashDetail
  attempts: number
  nextTryAt?: number
  sentAt?: number
  jsonSent?: boolean // the error details went; the crash file still has to
  lastError?: string
  local?: { dumpPath?: string; screenshotPath?: string } // never sent (the paths of files kept beside the report)
}

export interface ReportInput {
  kind: CrashKind
  error?: unknown
  message?: string
  process?: CrashReport['process']
  time: number
  installId: string
  app: CrashReport['app']
  os: CrashReport['os']
  logLines?: string[]
  dump?: { file: string; bytes: number; path: string }
  context?: WindowErrorContext // from the window, already through cleanContext
  counts?: CrashReport['counts']
  stuck?: StuckTaskInfo // kind 'stuck-task' (threadRepair.ts rung 3)
  crash?: NativeCrashInfo // kind 'native-crash' (crashReport.ts scanDumpsAtStart)
}

const MAX_STACK = 8000
const MAX_MESSAGE = 1000

type RawError = { name?: string; message: string; stack?: string; cause?: { name?: string; message: string }[] }

const errorParts = (e: unknown, message?: string): RawError | undefined => {
  if (e instanceof Error) return { name: e.name, message: e.message, stack: e.stack, cause: causeChain(e) }
  if (e && typeof e === 'object' && 'message' in e) {
    const o = e as { message: unknown; stack?: unknown }
    return { message: String(o.message), stack: typeof o.stack === 'string' ? o.stack : undefined, cause: causeChain(e) }
  }
  if (e !== undefined) return { message: String(e) }
  if (message !== undefined) {
    // "Error: x\n    at …" from the window: the first line is the message.
    const [first, ...rest] = message.split('\n')
    const m = /^(\w*Error):\s*(.*)$/.exec(first)
    return { name: m?.[1], message: m ? m[2] : first, stack: rest.length ? message : undefined }
  }
  return undefined
}

// Where in the code: the kind, the error's name and the first few stack lines,
// without line numbers that move from build to build. A crash file: the part that crashed, how
// (its exception), and the reason; never its time, size or the memory at the time, so the same
// crash happening again groups with itself. Since 0.4.1 a crash file that says where it crashed
// (nativeFrames: module + offset, the same for the same build) also groups by its first two frames, so
// different crashes in the same process no longer share one signature (3432a0cccb6b6011 was every
// main-process bad access on a Mac); one that doesn't say keeps its signature from before.
export function signatureOf(kind: string, err?: { name?: string; message: string; stack?: string }, process?: CrashReport['process'], exception?: string, nativeFrames?: string[]): string {
  const frames = (err?.stack ?? '')
    .split('\n')
    .filter((l) => /^\s*at\s/.test(l))
    .slice(0, 3)
    .map((l) => l.trim().replace(/:\d+:\d+\)?$/, '').replace(/-[A-Za-z0-9_]{8}\.js/, '.js'))
  if (!err && nativeFrames?.length) frames.push(...nativeFrames.slice(0, 2).map((f) => f.replace(/^\(lr\) /, '')))
  const head = err ? `${err.name ?? ''}:${frames.length ? '' : err.message.slice(0, 120)}` : `${process?.type ?? ''}:${process?.reason ?? ''}${exception ? `:${exception}` : ''}`
  return createHash('sha1').update(`${kind}|${head}|${frames.join('|')}`).digest('hex').slice(0, 16)
}

export function buildReport(input: ReportInput, ctx: ScrubContext): { report: CrashReport; local: StoredReport['local'] } {
  const raw = errorParts(input.error, input.message)
  const w = input.context
  const causes = raw?.cause ?? w?.cause
  const componentStack = cleanComponentStack(w?.componentStack)
  const err = raw
    ? {
        ...(raw.name ? { name: scrubText(raw.name, ctx).slice(0, 100) } : {}),
        message: clipWhole(scrubText(raw.message, ctx), MAX_MESSAGE),
        ...(raw.stack ? { stack: scrubText(raw.stack, ctx).slice(0, MAX_STACK) } : {}),
        ...(causes?.length ? { cause: causes.slice(0, 3).map((c) => ({ ...(c.name ? { name: scrubText(c.name, ctx).slice(0, 60) } : {}), message: scrubText(c.message, ctx).slice(0, 300) })) } : {}),
        ...(componentStack ? { componentStack: scrubText(componentStack, ctx) } : {})
      }
    : undefined
  const where = topFrame(err?.stack)
  const windowCtx = w ? scrubWindow(w, ctx) : undefined
  const lines = (input.logLines ?? []).map((l) => scrubLogLine(l, ctx))
  const split = splitLog(lines)
  const proc = input.process
    ? {
        ...(input.process.type ? { type: String(input.process.type).slice(0, 40) } : {}),
        ...(input.process.reason ? { reason: String(input.process.reason).slice(0, 40) } : {}),
        ...(typeof input.process.exitCode === 'number' ? { exitCode: input.process.exitCode } : {}),
        ...(input.process.name ? { name: scrubText(String(input.process.name), ctx).slice(0, 80) } : {}),
        ...(typeof input.process.pages === 'number' && Number.isFinite(input.process.pages) ? { pages: Math.max(0, Math.min(999, Math.round(input.process.pages))) } : {})
      }
    : undefined
  const stuck = input.stuck ? scrubStuck(input.stuck, ctx) : undefined
  // Made here from the crash file's few facts (no paths or text from you), scrubbed all the same; the
  // trail is the crashed run's own steps (helpers' commands among them), so it is scrubbed like the log.
  const c = input.crash
  const crash = c
    ? {
        ...c,
        plain: clipWhole(scrubText(c.plain, ctx), 600),
        ...(c.exception ? { exception: c.exception.slice(0, 60) } : {}),
        ...(c.where
          ? {
              where: {
                arch: c.where.arch,
                ...(c.where.address ? { address: String(c.where.address).slice(0, 20) } : {}),
                ...(c.where.access ? { access: String(c.where.access).slice(0, 20) } : {}),
                frames: c.where.frames.slice(0, 16).map((f) => scrubText(String(f), ctx).slice(0, 120)),
                modules: c.where.modules.slice(0, 6).map((m) => ({ name: scrubText(String(m.name), ctx).slice(0, 80), ...(m.id ? { id: String(m.id).replace(/[^0-9A-Fa-f]/g, '').slice(0, 40) } : {}) }))
              }
            }
          : {}),
        ...(c.trail?.length ? { trail: c.trail.slice(-15).map((t) => clipWhole(scrubText(String(t), ctx), 240)) } : {})
      }
    : undefined
  const report: CrashReport = {
    schema: CRASH_SCHEMA as 2,
    id: randomUUID(),
    kind: input.kind,
    time: input.time,
    ...(err ? { error: err } : {}),
    ...(where ? { where } : {}),
    ...(stuck ? { stuck } : {}),
    ...(windowCtx ? { window: windowCtx } : {}),
    ...(input.counts && Object.keys(input.counts).length ? { counts: input.counts } : {}),
    ...(split.errors.length ? { logErrors: split.errors } : {}),
    ...(split.events.length ? { logEvents: split.events } : {}),
    app: input.app,
    os: input.os,
    ...(proc ? { process: proc } : {}),
    ...(crash ? { crash } : {}),
    ...(input.dump ? { dump: { file: path.basename(input.dump.file), bytes: input.dump.bytes } } : {}),
    signature: signatureOf(input.kind, err, proc, crash?.exception, crash?.where?.frames),
    count: 1,
    installId: input.installId,
    logTail: compactTail(lines)
  }
  return { report: fitReport(report), local: input.dump ? { dumpPath: input.dump.path } : undefined }
}

// The stuck task's fields: ids and numbers as they are, every string scrubbed and kept short.
function scrubStuck(st: StuckTaskInfo, ctx: ScrubContext): StuckTaskInfo {
  const s = (v: string, n: number) => clipWhole(scrubText(String(v ?? ''), ctx), n)
  const id = (v: string) => String(v ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64)
  const r = st.review
  return {
    thread: id(st.thread),
    workers: (st.workers ?? []).slice(-8).map(id),
    ...(st.worker ? { worker: s(st.worker, 40) } : {}),
    ...(st.step ? { step: { index: Number(st.step.index) || 0, label: s(st.step.label, 120) } } : {}),
    ...(st.waiting ? { waiting: s(st.waiting, 80) } : {}),
    ...(r
      ? {
          review: {
            status: s(r.status, 20),
            source: s(r.source, 80),
            ...(r.request ? { request: id(r.request) } : {}),
            ...(r.rounds ? { rounds: { full: Number(r.rounds.full) || 0, cap: Number(r.rounds.cap) || 0 } } : {}),
            ...(r.auto ? { auto: r.auto } : {}),
            ...(r.autoReason ? { autoReason: s(r.autoReason, 240) } : {}),
            ...(r.issues?.length ? { issues: r.issues.slice(0, 6).map((x) => s(x, 200)) } : {})
          }
        }
      : {}),
    ladder: {
      retried: Number(st.ladder?.retried) || 0,
      fresh: Number(st.ladder?.fresh) || 0,
      attempts: (st.ladder?.attempts ?? []).slice(-12).map((a) => ({ at: Number(a.at) || 0, run: id(a.run), by: s(a.by, 20), action: s(a.action, 40), ...(a.detail ? { detail: s(a.detail, 200) } : {}) }))
    }
  }
}

// The log's last lines with the periodic ones (snapshot, census, lag...) capped: the last few of each
// kind are kept and the rest summed up in one line at the top, so they no longer crowd out the lines
// that say what happened (report 15b51570: about 30 of its 40 lines were snapshots and census).
export function compactTail(lines: string[], keep = LOG_TAIL_KEEP, noiseKeep = LOG_TAIL_NOISE_KEEP): string[] {
  const entries: { kind: string; lines: string[] }[] = []
  for (const line of lines) {
    const m = ENTRY_HEAD.exec(line)
    if (m || !entries.length) entries.push({ kind: m ? m[1].replace(/^\[|\]$/g, '').toLowerCase() : '', lines: [line] })
    else entries[entries.length - 1].lines.push(line)
  }
  const seen = new Map<string, number>()
  const left = new Map<string, number>()
  const kept: { kind: string; lines: string[] }[] = []
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (NOISE_KINDS.has(e.kind)) {
      const n = (seen.get(e.kind) ?? 0) + 1
      seen.set(e.kind, n)
      if (n > noiseKeep) {
        left.set(e.kind, (left.get(e.kind) ?? 0) + 1)
        continue
      }
    }
    kept.unshift(e)
  }
  const flat = kept.flatMap((e) => e.lines)
  const out = flat.slice(-keep)
  const cutQuiet = flat.length - out.length
  const parts = [...left].map(([k, n]) => `${n} ${k}`)
  if (cutQuiet > 0) parts.push(`${cutQuiet} older`)
  return parts.length ? [`[log lines left out: ${parts.join(', ')}]`, ...out] : out
}

// The window's context, every string scrubbed again as text (it was already
// made of safe names in the window and in cleanContext).
function scrubWindow(w: WindowErrorContext, ctx: ScrubContext): WindowErrorContext | undefined {
  const s = (v: string) => scrubText(v, ctx)
  const out: WindowErrorContext = {
    ...(w.guard ? { guard: { area: s(w.guard.area), ...(w.guard.name ? { name: s(w.guard.name) } : {}) } } : {}),
    ...(w.view
      ? {
          view: {
            ...(w.view.tab ? { tab: s(w.view.tab) } : {}),
            ...(w.view.dialogs ? { dialogs: w.view.dialogs.map(s) } : {}),
            ...(w.view.popovers ? { popovers: w.view.popovers.map(s) } : {}),
            ...(w.view.focus ? { focus: s(w.view.focus) } : {}),
            ...(typeof w.view.hidden === 'boolean' ? { hidden: w.view.hidden } : {}),
            ...(typeof w.view.focused === 'boolean' ? { focused: w.view.focused } : {})
          }
        }
      : {}),
    ...(w.breadcrumbs?.length ? { breadcrumbs: w.breadcrumbs.map((b) => s(safeLabel(b))) } : {}),
    ...(w.window ? { window: w.window } : {}),
    ...(w.memory ? { memory: w.memory } : {})
  }
  return Object.keys(out).length ? out : undefined
}

// ---- The log, sorted by use ----

// Periodic lines (resource snapshots, process census, frame timings): useful
// for load, not for finding what broke.
const NOISE_KINDS = new Set(['snapshot', 'census', 'lag', 'lag-summary', 'stall', 'heartbeat'])
const ENTRY_HEAD = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s+(\S+)/
const WARNY = /\b(?:error|errors|warn|warning|fatal|exception|uncaught|unhandled|rejection|rejected|failed|crash(?:ed)?|TypeError|ReferenceError|RangeError|SyntaxError|EPIPE|ECONN\w*)\b/i

// Lines grouped into entries (a time-stamped line and the stack lines under it),
// then: the last error and warning entries, and the last lines that aren't
// periodic noise (each capped).
export function splitLog(lines: string[], maxErrors = LOG_ERRORS_MAX, maxEvents = LOG_EVENTS_MAX): { errors: string[]; events: string[] } {
  const entries: { kind: string; lines: string[] }[] = []
  for (const line of lines) {
    const m = ENTRY_HEAD.exec(line)
    if (m || !entries.length) entries.push({ kind: m ? m[1].replace(/^\[|\]$/g, '').toLowerCase() : '', lines: [line] })
    else entries[entries.length - 1].lines.push(line)
  }
  const quiet = entries.filter((e) => !NOISE_KINDS.has(e.kind))
  const errors = quiet.filter((e) => WARNY.test(e.lines[0]) || e.lines.length > 1).slice(-maxErrors)
  return {
    errors: errors.flatMap((e) => e.lines.slice(0, 12)),
    events: quiet.flatMap((e) => e.lines.slice(0, 1)).slice(-maxEvents)
  }
}

// Under REPORT_MAX_CHARS: the oldest logTail lines go first, then the oldest
// logEvents, then logErrors; the error itself, where and the window stay.
export function fitReport(r: CrashReport, max = REPORT_MAX_CHARS): CrashReport {
  let out = r
  const size = () => JSON.stringify(out).length
  for (const key of ['logTail', 'logEvents', 'logErrors'] as const) {
    while (size() > max && (out[key]?.length ?? 0) > 0) {
      const arr = out[key]!
      const drop = Math.max(1, Math.ceil(arr.length / 4))
      out = { ...out, [key]: arr.slice(drop) }
    }
    if (key !== 'logTail' && out[key] && !out[key]!.length) {
      const { [key]: _gone, ...rest } = out
      out = rest as CrashReport
    }
  }
  if (size() > max && out.error?.stack) out = { ...out, error: { ...out.error, stack: out.error.stack.slice(0, 4000) } }
  return out
}

// One plain line for the card and Settings.
export function titleOf(r: CrashReport): string {
  const lowMemory = r.crash?.memory?.low === 'yes' ? ', low memory' : ''
  const what = r.error?.message ? `: ${r.error.message.split('\n')[0].slice(0, 120)}` : r.process?.reason ? ` (${r.process.type ? `${r.process.type}, ` : ''}${r.process.reason}${lowMemory})` : ''
  return `${KIND_TITLE[r.kind]}${what}`
}

export const summaryOf = (s: StoredReport): CrashReportSummary => ({
  id: s.report.id,
  kind: s.report.kind,
  time: s.report.time,
  status: s.status,
  crash: isCrashKind(s.report.kind),
  hasDump: !!s.report.dump,
  title: titleOf(s.report),
  count: s.report.count
})

// ---- The last log lines ----

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s/

// The end of each log file (never the whole of a 4 MB log), merged by time.
// Lines without a time (a stack under an error) stay with the line above.
export function readLogTail(files: string[], lines = LOG_TAIL_LINES, maxBytes = 256 * 1024): string[] {
  const entries: { t: string; order: number; lines: string[] }[] = []
  let order = 0
  for (const file of files) {
    let text = ''
    try {
      const size = fs.statSync(file).size
      const start = Math.max(0, size - maxBytes)
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        text = buf.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
      if (start > 0) text = text.slice(text.indexOf('\n') + 1) // a cut line
    } catch {
      continue
    }
    let current: { t: string; order: number; lines: string[] } | null = null
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue
      if (ISO.test(line) || !current) {
        current = { t: ISO.test(line) ? line.slice(0, 24) : '', order: order++, lines: [line] }
        entries.push(current)
      } else current.lines.push(line)
    }
  }
  entries.sort((a, b) => (a.t === b.t ? a.order - b.order : a.t < b.t ? -1 : 1))
  return entries.flatMap((e) => e.lines).slice(-lines)
}

// ---- Keeping them ----

export interface CrashStore {
  dir: string
  list(): StoredReport[] // newest first
  get(id: string): StoredReport | undefined
  add(rec: StoredReport): StoredReport
  update(id: string, change: (rec: StoredReport) => StoredReport | null): StoredReport | null
}

// The newest `keep` crash reports and, separately, the newest `keepFeedback`
// feedback messages: a burst of errors can't push out what someone wrote.
export function createCrashStore(dir: string, keep = KEEP_REPORTS, keepFeedback = KEEP_FEEDBACK): CrashStore {
  const file = (id: string) => path.join(dir, `${id.replace(/[^A-Za-z0-9-]/g, '')}.json`)
  const write = (rec: StoredReport) => {
    fs.mkdirSync(dir, { recursive: true })
    const f = file(rec.report.id)
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(rec, null, 1))
    fs.renameSync(`${f}.tmp`, f)
  }
  const read = (f: string): StoredReport | null => {
    try {
      const rec = JSON.parse(fs.readFileSync(f, 'utf8')) as StoredReport
      return rec?.report?.id ? rec : null
    } catch {
      return null
    }
  }
  const list = (): StoredReport[] => {
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
    } catch {
      return []
    }
    return names
      .map((n) => read(path.join(dir, n)))
      .filter((r): r is StoredReport => !!r)
      .sort((a, b) => b.report.time - a.report.time)
  }
  const remove = (rec: StoredReport) => {
    fs.rmSync(file(rec.report.id), { force: true })
    if (rec.local?.screenshotPath) fs.rmSync(rec.local.screenshotPath, { force: true })
  }
  const prune = () => {
    const all = list()
    const feedback = all.filter((r) => r.report.kind === 'feedback')
    const crashes = all.filter((r) => r.report.kind !== 'feedback')
    for (const old of [...crashes.slice(keep), ...feedback.slice(keepFeedback)]) remove(old)
  }
  return {
    dir,
    list,
    get: (id) => read(file(id)) ?? undefined,
    add(rec) {
      write(rec)
      prune()
      return rec
    },
    update(id, change) {
      const rec = read(file(id))
      if (!rec) return null
      const next = change(rec)
      if (next) write(next)
      else remove(rec)
      return next
    }
  }
}

// ---- Sending ----

// Wait before the next try: 1 min, 2, 4… up to 6 hours, give or take a fifth
// (so many computers don't retry at the same moment).
export const RETRY_BASE_MS = 60_000
export const RETRY_MAX_MS = 6 * 3600_000
export function retryDelay(attempts: number, rand: () => number = Math.random): number {
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1))
  return Math.round(base * (0.8 + 0.4 * rand()))
}

export type SendResult = { ok: true } | { ok: false; retry: boolean; error: string; jsonSent?: boolean }

// Sends every report that's queued and due, one at a time. Only 'queued' ones
// ever go: that status is only set by your answer or the Settings switch.
// Returns when the next one is due (or null: nothing waiting).
export async function sendDue(store: CrashStore, send: (rec: StoredReport) => Promise<SendResult>, now: () => number, rand?: () => number): Promise<number | null> {
  for (const rec of store.list().reverse()) {
    if (rec.status !== 'queued' || (rec.nextTryAt ?? 0) > now()) continue
    // A benign browser notice queued before it was filtered (a ResizeObserver loop, report 12607ccc) is never sent.
    if (/^window-/.test(rec.report.kind) && benignWindowNotice(rec.report.error?.message)) {
      store.update(rec.report.id, (cur) => (cur.status === 'queued' ? { ...cur, status: 'declined', nextTryAt: undefined } : cur))
      continue
    }
    let result: SendResult
    try {
      result = await send(rec)
    } catch (e) {
      result = { ok: false, retry: true, error: String((e as Error)?.message ?? e) }
    }
    store.update(rec.report.id, (cur) => {
      if (cur.status !== 'queued') return cur // you changed your mind meanwhile
      if (result.ok) return { ...cur, status: 'sent', sentAt: now(), nextTryAt: undefined, lastError: undefined }
      const attempts = cur.attempts + 1
      const jsonSent = cur.jsonSent || !!result.jsonSent
      if (!result.retry) return { ...cur, status: 'rejected', attempts, jsonSent, lastError: result.error.slice(0, 300) }
      return { ...cur, attempts, jsonSent, nextTryAt: now() + retryDelay(attempts, rand), lastError: result.error.slice(0, 300) }
    })
    if (!result.ok && result.retry) break // can't reach it: the rest wait too
  }
  const due = store
    .list()
    .filter((r) => r.status === 'queued')
    .map((r) => r.nextTryAt ?? now())
  return due.length ? Math.min(...due) : null
}

// ---- The requests (fetch-ready) ----

export const reportUrl = (endpoint: string, route: 'report' | 'crash') => `${endpoint.replace(/\/+$/, '')}/${route}`

export function reportBody(rec: StoredReport): string {
  return JSON.stringify(rec.report)
}

// The schema 1 shape of a schema 2 report, for a collector from before it (it checks schema === 1
// and a known kind): kind 'stuck-task' goes as 'main-exception' with `kindNow` saying what it is;
// every field stays in. null: already schema 1.
export function legacyReport(r: CrashReport): (Omit<CrashReport, 'schema' | 'kind'> & { schema: 1; kind: CrashKind; kindNow?: CrashKind }) | null {
  if (r.schema === 1) return null
  return { ...r, schema: 1, kind: r.kind === 'stuck-task' || r.kind === 'commons-send' || r.kind === 'workflow-failed' || r.kind === 'commons-repair' ? 'main-exception' : r.kind, ...(r.kind === 'stuck-task' || r.kind === 'commons-send' || r.kind === 'workflow-failed' || r.kind === 'commons-repair' ? { kindNow: r.kind } : {}) }
}

// multipart/form-data built by hand (as Crashpad sends it: the dump in
// "upload_file_minidump", annotations as fields), so nothing extra is bundled.
export function crashBody(rec: StoredReport, dump: Uint8Array, boundary = `----evanicrash${randomUUID().replace(/-/g, '')}`): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const r = rec.report
  const fields: Record<string, string> = {
    prod: r.app.name,
    ver: r.app.version,
    install_id: r.installId,
    report_id: r.id,
    kind: r.kind,
    platform: r.os.platform,
    ...(r.app.build ? { build: r.app.build } : {}),
    ...(r.process?.type ? { ptype: r.process.type } : {})
  }
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="upload_file_minidump"; filename="${r.id}.dmp"\r\nContent-Type: application/octet-stream\r\n\r\n`))
  parts.push(Buffer.from(dump))
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`))
  const all = Buffer.concat(parts)
  const body = new Uint8Array(new ArrayBuffer(all.length))
  body.set(all)
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

// The collector's answer: 2xx sent; 429 and 5xx (and no answer) try again
// later; other 4xx won't get better by retrying.
export const retryable = (status: number) => status === 408 || status === 429 || status >= 500
