// Node's own crash file: the diagnostic report (JSON) the Rust shell's background program writes when it stops on a
// fatal error, such as running out of JavaScript memory (rust-shell/bridge/shim/app.cjs crashReporter.start: Node's
// process.report under a crash-file name in Crashpad/reports, so crashReport.ts finds it with the minidumps).
//
// Why (crash report 638f7d59, 16 Nov 2026): the background program ended with exit code 134 (Node's abort on a fatal
// error) and left node-sidecar-<start time>-<pid>.dmp, 19 KB of JSON. Only minidumps were read (minidumpCore.ts), so
// the report said "The crash file couldn't be read on this computer" and nothing about why it stopped. Now the few facts
// that say why leave the file: what stopped it (its trigger and, for a fatal error, Node's own one-line message), when,
// and its JavaScript memory (the limit and what was in use). Never its environment, command line, paths or stack.
//
// The file's name carries the time the program STARTED, not the time it crashed: Node takes the report's file name once,
// when crash records are switched on at start (process.report.filename). `at` (the report's dumpEventTime) is when it
// was written. Electron-free (tests/nodeReport.test.mjs).

export interface NodeReportFacts {
  trigger: string // Node's word for what wrote it: OOMError, FatalError, Exception, Signal, JavaScript API...
  event?: string // Node's one-line message for a fatal error ("Reached heap limit Allocation failed - JavaScript heap out of memory")
  at?: string // when it was written (the report's own time)
  heapLimitMB?: number // the JavaScript memory limit the program ran with
  heapUsedMB?: number // JavaScript memory in use when it was written
  maxRssMB?: number // the most memory the program held at once
  platform?: 'windows' | 'mac' | 'linux' | 'other'
  partial?: true // read from its first part only: the file was cut short or too big to read whole (scanNodeReport)
}

const MAX_TEXT = 4 * 1024 * 1024 // a report is a few tens of KB; past this it is read by name from its first part only
// Crash reports 1d4a6c50 and 1853a107 (21 Nov 2026): the laptop's crash files "couldn't be read on this computer". A
// report is written as the program stops; one cut short (the program ended while writing it, or the disk was full) or
// grown past MAX_TEXT (Node lists every open handle and every worker thread) is no JSON a parser takes whole. Its header
// and JavaScript memory come first, so those few facts are read from its first SCAN_MAX by name instead.
const SCAN_MAX = 512 * 1024
const OOM = /heap out of memory|reached heap limit|allocation failed|out of memory/i
// A fatal error's message is Node's or V8's own fixed words; an uncaught exception's is the program's (it may hold a task's
// words or a path), so only the former is kept.
const FATAL_TRIGGERS = /^(OOMError|FatalError)$/

const mb = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v / (1024 * 1024)) : undefined)
const text = (v: unknown, n: number): string | undefined => (typeof v === 'string' && v.trim() ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, n) : undefined)

function platformOf(osName: unknown, platform: unknown): NodeReportFacts['platform'] {
  const s = `${typeof osName === 'string' ? osName : ''} ${typeof platform === 'string' ? platform : ''}`
  if (/win/i.test(s)) return 'windows'
  if (/darwin/i.test(s)) return 'mac'
  if (/linux/i.test(s)) return 'linux'
  return s.trim() ? 'other' : undefined
}

/** Where a Node report's JSON starts (after any spaces or a BOM), or -1 when the bytes don't start like one. */
export function nodeReportStart(buf: Uint8Array): number {
  let i = 0
  while (i < buf.byteLength && i < 16 && (buf[i] === 0x20 || buf[i] === 0x0a || buf[i] === 0x0d || buf[i] === 0x09 || buf[i] === 0xef || buf[i] === 0xbb || buf[i] === 0xbf)) i++
  return i < buf.byteLength && buf[i] === 0x7b ? i : -1
}

/** The facts of a Node diagnostic report, or null when the bytes aren't one. */
export function readNodeReport(buf: Uint8Array): NodeReportFacts | null {
  if (!buf.byteLength) return null
  // Its first character (after any spaces or a BOM) is '{'.
  const i = nodeReportStart(buf)
  if (i < 0) return null
  if (buf.byteLength > MAX_TEXT) return scanNodeReport(new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(i, i + SCAN_MAX)))
  let json: unknown
  const body = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(i))
  try {
    json = JSON.parse(body)
  } catch {
    return scanNodeReport(body.slice(0, SCAN_MAX))
  }
  const r = json as { header?: Record<string, unknown>; javascriptHeap?: Record<string, unknown>; resourceUsage?: Record<string, unknown> } | null
  const h = r?.header
  if (!h || typeof h !== 'object' || typeof h.nodejsVersion !== 'string' || h.reportVersion === undefined) return null
  const trigger = text(h.trigger, 40) ?? 'unknown'
  const event = FATAL_TRIGGERS.test(trigger) ? text(h.event, 160) : undefined
  const heap = r?.javascriptHeap && typeof r.javascriptHeap === 'object' ? r.javascriptHeap : {}
  const use = r?.resourceUsage && typeof r.resourceUsage === 'object' ? r.resourceUsage : {}
  const facts: NodeReportFacts = { trigger }
  if (event) facts.event = event
  const at = text(h.dumpEventTime, 40)
  if (at) facts.at = at
  const limit = mb(heap.memoryLimit)
  if (limit !== undefined) facts.heapLimitMB = limit
  const used = mb(heap.usedMemory) ?? mb(heap.totalMemory)
  if (used !== undefined) facts.heapUsedMB = used
  const rss = mb(use.maxRss) ?? mb(use.rss)
  if (rss !== undefined) facts.maxRssMB = rss
  const p = platformOf(h.osName, h.platform)
  if (p) facts.platform = p
  return facts
}

// The same facts from a report that isn't whole JSON: each read by its name, the first time it appears (the main thread's
// header, then its JavaScript memory, come before any worker thread's). Null unless it really starts as a Node report.
export function scanNodeReport(raw: string): NodeReportFacts | null {
  const head = raw.slice(0, SCAN_MAX)
  const str = (k: string): string | undefined => {
    const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\\\r\\n]|\\\\.){0,400})"`).exec(head)
    if (!m) return undefined
    try {
      return JSON.parse(`"${m[1]}"`) as string
    } catch {
      return m[1]
    }
  }
  const num = (k: string): number | undefined => {
    const m = new RegExp(`"${k}"\\s*:\\s*"?(\\d{1,16})"?`).exec(head)
    return m ? Number(m[1]) : undefined
  }
  if (str('nodejsVersion') === undefined || num('reportVersion') === undefined) return null
  const trigger = text(str('trigger'), 40) ?? 'unknown'
  const facts: NodeReportFacts = { trigger, partial: true }
  const event = FATAL_TRIGGERS.test(trigger) ? text(str('event'), 160) : undefined
  if (event) facts.event = event
  const at = text(str('dumpEventTime'), 40)
  if (at) facts.at = at
  const limit = mb(num('memoryLimit'))
  if (limit !== undefined) facts.heapLimitMB = limit
  const used = mb(num('usedMemory')) ?? mb(num('totalMemory'))
  if (used !== undefined) facts.heapUsedMB = used
  const rss = mb(num('maxRss'))
  if (rss !== undefined) facts.maxRssMB = rss
  const p = platformOf(str('osName'), str('platform'))
  if (p) facts.platform = p
  return facts
}

/** It stopped because it ran out of JavaScript memory. */
export const nodeReportOom = (f: NodeReportFacts): boolean => f.trigger === 'OOMError' || (!!f.event && OOM.test(f.event))

/** What the report says, in plain words (nativeCrashCore.ts puts it in the problem report). */
export function nodeReportPlain(f: NodeReportFacts): string {
  const words = nodeReportWords(f)
  return f.partial ? `${words} (Only the first part of its crash file could be read.)` : words
}
function nodeReportWords(f: NodeReportFacts): string {
  const memory =
    f.heapLimitMB !== undefined
      ? ` It had ${f.heapUsedMB !== undefined ? `${f.heapUsedMB.toLocaleString('en-GB')} MB` : 'an unknown amount'} of JavaScript memory in use, against a limit of ${f.heapLimitMB.toLocaleString('en-GB')} MB.`
      : ''
  if (nodeReportOom(f)) return `It ran out of JavaScript memory and Node stopped it.${memory}`
  if (f.trigger === 'FatalError') return `Node stopped it on a fatal error${f.event ? ` ("${f.event}")` : ''}.${memory}`
  if (f.trigger === 'Exception') return `An uncaught JavaScript error ended it.${memory}`
  return `Node wrote a report when it stopped (${f.trigger}).${memory}`
}

// Why a crash file gave no facts, in a few plain words (crash reports 1d4a6c50 and 1853a107 said only "couldn't be read"):
// empty, cut short, too big, an unknown kind (its first four bytes in hex: a kind, never content), or not openable.
export type UnreadableKind = 'empty' | 'cut-short' | 'too-big' | 'unknown-kind' | 'could-not-open'
export function unreadableWhy(o: { bytes: number; head?: Uint8Array | null; error?: string; maxBytes?: number }): { kind: UnreadableKind; plain: string } {
  const size = o.bytes >= 1048576 ? `${Math.round(o.bytes / 1048576)} MB` : o.bytes >= 1024 ? `${Math.round(o.bytes / 1024)} KB` : `${o.bytes} bytes`
  if (o.error) return { kind: 'could-not-open', plain: `Evani.App couldn’t open it (${o.error.replace(/[^\w-]/g, '').slice(0, 20) || 'error'}).` }
  if (!o.bytes) return { kind: 'empty', plain: 'It is empty: the program ended before anything was written into it (it may have been stopped from outside, or the disk was full).' }
  if (o.maxBytes && o.bytes > o.maxBytes) return { kind: 'too-big', plain: `It is too big to read here (${size}).` }
  const h = o.head ?? new Uint8Array()
  if (h.length >= 4 && h[0] === 0x4d && h[1] === 0x44 && h[2] === 0x4d && h[3] === 0x50) return { kind: 'cut-short', plain: `It is a crash dump, but cut short or damaged (${size}).` }
  if (nodeReportStart(h) >= 0) return { kind: 'cut-short', plain: `It is Node’s own crash report, but cut short before its first details (${size}): the program ended while writing it.` }
  const hex = [...h.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
  return { kind: 'unknown-kind', plain: `It isn’t a kind of crash file Evani.App knows (${size}${hex ? `, starting ${hex}` : ''}).` }
}
