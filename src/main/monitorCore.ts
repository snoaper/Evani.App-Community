// Monitor (the Browser tab's Monitor button): the pure parts, without Electron
// or files, so tests load them directly (tests/monitor*.test.mjs).
//
// Monitor watches the project's page (mainly 3D web games) as cheaply as it
// can and writes a "monitor packet" into the project, for its orchestrator:
//   <project>/.vibedeck/monitor/<YYYY-MM-DD_HH-MM-SS>/
//     summary.md      about 3 KB of plain sentences, worst moments first
//     frames.csv      one row per second: FPS and frame times
//     metrics.csv     every 2 s: memory, page work, processes, three.js, network
//     events.jsonl    errors, long frames, graphics, crashes, requests (at most 2,000 lines)
//     env.json        versions, graphics card, screen, what was measured
//     screenshots/    small pictures, only at bad moments
//     trace.json.gz   only with Deep record
//   <project>/.vibedeck/monitor/latest   the newest packet's folder name
//
//   redactUrl / redactText   no queries, tokens, keys or passwords; 300 characters
//   binOf / histPercentile   the frame-time histogram (matches monitorProbe.ts)
//   parseProbeBatch          what the page sent, checked (it's the page's data)
//   createSession            everything Monitor learned, the CSV rows and event
//                            lines still to write, the live figures, summary.md
//   heapTrend                memory growth per minute and "possible leak"
//   rotationPlan             which old packets go (newest 10 kept, none over 7 days)
//   gitignorePlan            add .vibedeck/monitor/ to a project's .gitignore
//   packetName, latestText, composeLine

import { z } from 'zod'
import { clip, looksLikeToken, scrubText } from '../shared/browser'

export const MONITOR_LIMITS = {
  pollMs: 1000, // collect from the page
  metricsMs: 2000, // Performance.getMetrics
  appMetricsMs: 5000, // app.getAppMetrics
  flushMs: 5000, // write to disk
  summaryMs: 5 * 60_000, // the rolling summary
  events: 2000,
  uniqueErrors: 500,
  messageChars: 300,
  screenshots: 20,
  screenshotGapMs: 10_000,
  spikeMs: 200, // a frame this slow gets a screenshot
  errorBurst: 10, // errors in one second
  packetBytes: 5 * 1024 * 1024,
  traceBytes: 30 * 1024 * 1024,
  traceSeconds: 30,
  keepPackets: 10,
  keepDays: 7,
  loafPerMinute: 50
} as const

// ---- Hiding secrets ----

const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'<>`)\]]+/gi

// An address without its query, fragment, user name or password, and with
// token-like path parts hidden.
export function redactUrl(raw: unknown): string {
  const s = String(raw ?? '').slice(0, 4000)
  const cut = s.split(/[?#]/)[0]
  try {
    const u = new URL(cut)
    if (!/^(https?|wss?):$/.test(u.protocol)) return clip(`${u.protocol}…`, 300)
    const path = u.pathname
      .split('/')
      .map((seg) => {
        let d = seg
        try {
          d = decodeURIComponent(seg)
        } catch {
          // As it is.
        }
        return looksLikeToken(d) ? '[hidden]' : seg
      })
      .join('/')
    return clip(`${u.protocol}//${u.host}${path}`, 300)
  } catch {
    return clip(cut, 300)
  }
}

// Text with secrets hidden (addresses lose their queries; Bearer, JWT, sk-
// keys and key=, token=, password= style values become [hidden]), at most 300 characters.
export function redactText(raw: unknown, max: number = MONITOR_LIMITS.messageChars): string {
  let t = String(raw ?? '').slice(0, 4000)
  t = t.replace(URL_IN_TEXT, (u) => redactUrl(u))
  t = scrubText(t)
  t = t
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [hidden]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}/g, '[hidden token]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[hidden key]')
    .replace(/\b([A-Za-z0-9_.-]*(?:key|token|passw|pwd|secret|auth|sig|session|credential)[A-Za-z0-9_.-]*)(\s*=\s*)(["']?)[^\s"'&,;]+\3/gi, '$1$2$3[hidden]$3')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  return clip(t.trim(), max)
}

// ---- Frame times ----
// The probe counts every frame into 491 bins: 0.25 ms wide up to 100 ms, 10 ms
// wide up to 1 s, then one for anything slower.

export const BINS = 491
export const binOf = (ms: number): number => (ms < 100 ? Math.floor(ms * 4) : ms < 1000 ? 400 + Math.floor((ms - 100) / 10) : 490)
export const binMid = (i: number): number => (i < 400 ? i / 4 + 0.125 : i < 490 ? 100 + (i - 400) * 10 + 5 : 1000)

// The p-th percentile (0..1) of the frames in a histogram.
export function histPercentile(hist: ArrayLike<number>, p: number): number {
  let total = 0
  for (let i = 0; i < hist.length; i++) total += hist[i]
  if (!total) return 0
  const rank = Math.min(total - 1, Math.floor(p * total))
  let seen = 0
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i]
    if (seen > rank) return binMid(i)
  }
  return binMid(hist.length - 1)
}

// The mean frame time of the slowest share (0..1) of the frames: "1% low" is
// 1000 / histSlowestMean(hist, 0.01).
export function histSlowestMean(hist: ArrayLike<number>, share: number): number {
  let total = 0
  for (let i = 0; i < hist.length; i++) total += hist[i]
  if (!total) return 0
  const want = Math.max(1, Math.ceil(share * total))
  let left = want
  let sum = 0
  for (let i = hist.length - 1; i >= 0 && left > 0; i--) {
    const take = Math.min(hist[i], left)
    sum += take * binMid(i)
    left -= take
  }
  return sum / want
}

// The p-th percentile of numbers already sorted ascending.
export const percentile = (sorted: ArrayLike<number>, p: number): number => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0)

// ---- What the page sends (checked: it's the page's own data) ----

const num = z.number().finite()
const str = (n: number) => z.string().max(n)
const probeBatch = z.object({
  v: z.literal(1),
  at: num,
  self: num,
  secs: z.array(z.tuple([num, num, num, num, num, num, num, num])).max(64).optional(),
  hist: z.array(num).max(BINS * 2).optional(),
  spikes: z.array(z.tuple([num, num, z.array(num).max(120)])).max(8).optional(),
  loaf: z.array(z.tuple([num, num, num, num, z.array(z.tuple([str(300), str(120), str(160), num])).max(3)])).max(20).optional(),
  loafCount: num.optional(),
  input: z.array(z.tuple([num, num, str(40), num, num, num])).max(5).optional(),
  inputCount: num.optional(),
  err: z.array(z.tuple([str(20), str(300), str(340), num])).max(50).optional(),
  errDropped: num.optional(),
  gfx: z.array(z.tuple([z.enum(['gl-lost', 'gl-restored', 'gpu-lost']), num, str(200)])).max(50).optional(),
  gpuErr: z.tuple([num, str(300)]).optional(),
  req: z.array(z.tuple([str(300), str(20), num, num, num])).max(150).optional(),
  reqCount: z.tuple([num, num]).optional(),
  ws: z.array(num).min(7).max(8).optional(), // 8th: sockets found already open (newer probes)
  three: z.array(num).length(7).optional(),
  hidden: num.optional(),
  ctx: z.tuple([num, num]).optional(),
  env: z
    .object({
      vw: num,
      vh: num,
      dpr: num,
      three: str(40),
      gl: num,
      gpu: num,
      webgpu: z.boolean(),
      observes: z.object({ loaf: z.boolean(), events: z.boolean(), resources: z.boolean() })
    })
    .optional()
})
export type ProbeBatch = z.infer<typeof probeBatch>

export function parseProbeBatch(text: unknown): ProbeBatch | null {
  if (typeof text !== 'string' || !text || text.length > 512 * 1024) return null
  try {
    const parsed = probeBatch.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// ---- Small formatting ----

export const pad2 = (n: number) => String(Math.floor(n)).padStart(2, '0')

// "03:12" (or "1:03:12") since the start.
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${pad2(m)}:${pad2(s % 60)}`
}

// "12 min 30 s"
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h} h ${m} min` : `${m} min${s % 60 ? ` ${s % 60} s` : ''}`
}

const r1 = (x: number) => Math.round(x * 10) / 10
const mb = (bytes: number) => r1(bytes / 1048576)
const csvCell = (x: unknown) => (x === null || x === undefined || (typeof x === 'number' && !Number.isFinite(x)) ? '' : typeof x === 'number' ? String(x) : `"${String(x).replace(/"/g, '""')}"`)
export const csvRow = (cells: unknown[]): string => cells.map(csvCell).join(',')

export const FRAMES_HEADER = 't_s,fps,p50_ms,p95_ms,p99_ms,max_ms,frames_over_33ms,frames_over_50ms'
export const METRICS_HEADER =
  't_s,heap_used_mb,heap_total_mb,dom_nodes,js_listeners,layouts_per_s,script_ms_per_s,main_thread_busy_pct,page_cpu_pct,page_mb,gpu_process_cpu_pct,gpu_process_mb,draw_calls,triangles,geometries,textures,shader_programs,ws_in_msgs,ws_in_kb,ws_out_msgs,ws_out_kb,requests,request_kb,probe_ms_per_s'

// ---- Memory trend ----

// Heap samples [seconds, MB] -> its start, end and growth per minute (least
// squares), and whether it looks like a leak: at least 2 minutes, growing over
// 1 MB a minute, steadily (r² >= 0.6), and the last quarter all above the first.
export function heapTrend(samples: [number, number][]): { startMb: number; endMb: number; perMinute: number; leak: boolean; minutes: number } | null {
  if (samples.length < 3) return null
  const n = samples.length
  const t0 = samples[0][0]
  let sx = 0
  let sy = 0
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (const [t, y] of samples) {
    const x = (t - t0) / 60
    sx += x
    sy += y
    sxx += x * x
    sxy += x * y
    syy += y * y
  }
  const den = n * sxx - sx * sx
  const slope = den ? (n * sxy - sx * sy) / den : 0
  const vy = n * syy - sy * sy
  const r2 = den && vy > 0 ? Math.pow(n * sxy - sx * sy, 2) / (den * vy) : 0
  const minutes = (samples[n - 1][0] - t0) / 60
  const q = Math.max(1, Math.floor(n / 4))
  const firstMax = Math.max(...samples.slice(0, q).map((s) => s[1]))
  const lastMin = Math.min(...samples.slice(n - q).map((s) => s[1]))
  const leak = minutes >= 2 && slope > 1 && r2 >= 0.6 && lastMin > firstMax
  return { startMb: r1(samples[0][1]), endMb: r1(samples[n - 1][1]), perMinute: r1(slope), leak, minutes: r1(minutes) }
}

// ---- The session ----

export type MonitorEventKind =
  | 'start'
  | 'stop'
  | 'navigate'
  | 'long-frame'
  | 'spike'
  | 'error'
  | 'warning'
  | 'error-burst'
  | 'request-failed'
  | 'request-slow'
  | 'gl-lost'
  | 'gl-restored'
  | 'gpu-lost'
  | 'gpu-errors'
  | 'crash'
  | 'gpu-process-gone'
  | 'hang'
  | 'responsive'
  | 'slow-input'
  | 'websocket'
  | 'screenshot'
  | 'deep-record'
  | 'cap'

// How much an event matters when the 2,000-line cap is hit (the least goes first).
const SEVERITY: Record<MonitorEventKind, number> = {
  start: 1000,
  stop: 1000,
  'deep-record': 1000,
  cap: 1000,
  crash: 100,
  'gpu-process-gone': 95,
  'gl-lost': 90,
  'gpu-lost': 90,
  hang: 80,
  responsive: 79,
  'error-burst': 70,
  screenshot: 65,
  error: 60,
  'gl-restored': 55,
  'gpu-errors': 55,
  navigate: 50,
  spike: 40,
  'long-frame': 30,
  'request-failed': 25,
  'slow-input': 20,
  warning: 15,
  'request-slow': 12,
  websocket: 5
}

interface StoredEvent {
  t: number
  sev: number
  line: string
}

export interface Moment {
  t: number // seconds since the start
  kind: 'spike' | 'long-frame' | 'crash' | 'gl-lost' | 'gpu-lost' | 'hang' | 'error-burst' | 'gpu-process-gone'
  what: string // "a 412 ms frame"
  cause: string // "script game.js updatePhysics (380 ms)", or ''
  severity: number
  screenshot?: string
}

export interface ErrorTally {
  kind: string
  text: string
  where: string
  count: number
  first: number
  last: number
  level: 'error' | 'warning'
}

export interface ScreenshotRecord {
  file: string // screenshots/<name>.jpg
  t: number
  cause: string
  severity: number
  bytes: number
}

export interface LogEntry {
  source?: string
  level?: string
  text?: string
  url?: string
  lineNumber?: number
}

export interface SessionOptions {
  startedAt: number // epoch ms
  url: string
  title?: string
  deep?: boolean
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-GB')
// "1 frame", "3 frames".
const count = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${Math.round(n) === 1 ? one : many}`

export function createSession(o: SessionOptions) {
  const L = MONITOR_LIMITS
  const startedAt = o.startedAt
  let lastAt = startedAt
  let url = redactUrl(o.url)
  let title = redactText(o.title ?? '', 120)
  const tOf = (epochMs: number) => Math.max(0, (epochMs - startedAt) / 1000)

  // Frames
  const hist = new Float64Array(BINS)
  let frames = 0
  let framedSeconds = 0
  let worstFrame = 0
  let over33 = 0
  let over50 = 0
  let hiddenMs = 0
  let lastSecFps: number | null = null
  let lastSecAt = 0
  let probeSelfMs = 0
  let probeSelfWindowMs = 0
  let probeMaxPerSecond = 0
  let probeBatches = 0
  let badBatches = 0

  // Rows and events waiting to be written
  let framesRows: string[] = []
  let metricsRows: string[] = []
  const events: StoredEvent[] = []
  let appendQueue: string[] = []
  let rewrite = false
  let eventsDropped = 0
  let bytes = 0 // written to the packet so far (all files but the trace)
  let capNoted = false
  let metricsRowCount = 0

  // What happened
  const errors = new Map<string, ErrorTally>()
  let errorsOther = 0
  let errorCount = 0
  let warningCount = 0
  const failed = new Map<string, { url: string; reason: string; count: number; first: number }>()
  let failedCount = 0
  let requests = 0
  let requestBytes = 0
  let slowRequests = 0
  const ws = [0, 0, 0, 0, 0, 0, 0, 0] // opened, closed, in msgs, in bytes, out msgs, out bytes, errors, found already open
  let wsWindow = [0, 0, 0, 0]
  let reqWindow = [0, 0]
  let glLost = 0
  let glRestored = 0
  let gpuLost = 0
  let gpuErrors = 0
  let gpuErrorText = ''
  const crashes: { t: number; reason: string }[] = []
  const gpuGone: { t: number; reason: string }[] = []
  const hangs: { t: number; seconds: number | null }[] = []
  let hangSince: number | null = null
  let slowInputs = 0
  let worstInput: { t: number; name: string; ms: number; delay: number } | null = null
  let longFrames = 0
  const loafMinute = new Map<number, number>()
  const recentLoafs: { at: number; dur: number; cause: string }[] = []
  const moments: Moment[] = []
  const screenshots: ScreenshotRecord[] = []
  let lastShotAt = -1e12
  let trigger: { cause: string; severity: number; at: number } | null = null
  let lastBurstAt = -1e12
  let navigations = 0

  // Metrics
  const heap: [number, number][] = []
  let lastPerf: Record<string, number> | null = null
  let latest: Record<string, number | null> = {}
  let three: number[] | null = null
  let threeFirst: number[] | null = null
  const env: { probe?: NonNullable<ProbeBatch['env']>; observes?: { loaf: boolean; events: boolean; resources: boolean }; contexts: [number, number] } = { contexts: [0, 0] }
  let crossOriginSizes = 0
  let pageMbLast: number | null = null
  let gpuMbLast: number | null = null
  let gpuMbMax = 0

  function addEvent(kind: MonitorEventKind, at: number, fields: Record<string, unknown> = {}): void {
    const sev = SEVERITY[kind] + (typeof fields.ms === 'number' ? Math.min(19, (fields.ms as number) / 50) : 0)
    const t = r1(tOf(at))
    const line = JSON.stringify({ t, at: new Date(at).toISOString(), kind, ...fields })
    const nearlyFull = bytes > L.packetBytes * 0.9
    if (nearlyFull && sev < 40) {
      eventsDropped++
      return
    }
    if (events.length < L.events) {
      events.push({ t, sev, line })
      if (!rewrite) appendQueue.push(line)
      return
    }
    // Full: the least important (oldest of those) makes room for a worse one.
    let min = 0
    for (let i = 1; i < events.length; i++) if (events[i].sev < events[min].sev) min = i
    if (events[min].sev >= sev) {
      eventsDropped++
      return
    }
    events[min] = { t, sev, line }
    eventsDropped++
    rewrite = true
    appendQueue = []
  }

  function addMoment(m: Moment): void {
    moments.push(m)
    if (moments.length > 60) {
      moments.sort((a, b) => b.severity - a.severity)
      moments.length = 40
    }
  }

  function want(cause: string, severity: number, at: number): void {
    if (!trigger || severity > trigger.severity) trigger = { cause, severity, at }
  }

  function tallyError(kind: string, level: 'error' | 'warning', rawText: string, rawWhere: string, count: number, at: number): void {
    const text = redactText(rawText)
    const where = redactText(rawWhere, 200)
    const key = `${kind} ${text}`
    const had = errors.get(key)
    if (level === 'error') errorCount += count
    else warningCount += count
    if (had) {
      had.count += count
      had.last = tOf(at)
      return
    }
    if (errors.size >= L.uniqueErrors) {
      errorsOther += count
      return
    }
    errors.set(key, { kind, text, where, count, first: tOf(at), last: tOf(at), level })
    addEvent(level === 'error' ? 'error' : 'warning', at, { source: kind, message: text, ...(where ? { where } : {}) })
  }

  function failRequest(rawUrl: string, reason: string, at: number, extra: Record<string, unknown> = {}): void {
    const u = redactUrl(rawUrl)
    const key = `${u} ${reason}`
    failedCount++
    const had = failed.get(key)
    if (had) had.count++
    else if (failed.size < 300) {
      failed.set(key, { url: u, reason, count: 1, first: tOf(at) })
      addEvent('request-failed', at, { url: u, reason, ...extra })
    }
  }

  // A loaf's main cause, in words.
  const causeOf = (scripts: [string, string, string, number][]): string => {
    const s = scripts[0]
    if (!s) return ''
    const file = redactUrl(s[0]).replace(/^https?:\/\/[^/]+/, '') || 'the page'
    const fn = redactText(s[1], 80)
    const inv = redactText(s[2], 80)
    return `script ${file}${fn ? ` ${fn}` : ''}${!fn && inv ? ` (${inv})` : ''} (${Math.round(s[3])} ms)`
  }

  return {
    get startedAt() {
      return startedAt
    },
    setPage(nextUrl: string, nextTitle?: string) {
      const u = redactUrl(nextUrl)
      if (u !== url) {
        navigations++
        addEvent('navigate', Date.now(), { url: u })
      }
      url = u
      if (nextTitle !== undefined) title = redactText(nextTitle, 120)
    },
    setTitle(nextTitle: string) {
      title = redactText(nextTitle, 120)
    },
    event: addEvent,

    // One collection from the page.
    ingestProbe(b: ProbeBatch, at: number): void {
      lastAt = Math.max(lastAt, at)
      probeBatches++
      probeSelfMs += b.self
      probeSelfWindowMs += b.self
      if (b.env) {
        env.probe = b.env
        env.observes = b.env.observes
        env.contexts = [b.env.gl, b.env.gpu]
      }
      if (b.ctx) env.contexts = [b.ctx[0], b.ctx[1]]
      if (b.hidden) hiddenMs += b.hidden
      for (const s of b.secs ?? []) {
        const [sec, n, p50, p95, p99, max, o33, o50] = s
        frames += n
        framedSeconds++
        over33 += o33
        over50 += o50
        worstFrame = Math.max(worstFrame, max)
        lastSecFps = n
        lastSecAt = sec * 1000
        const row = csvRow([Math.round(tOf(sec * 1000)), n, p50, p95, p99, max, o33, o50])
        const bad = n < 30 || max > 50 || o50 > 0
        if (bytes < L.packetBytes * 0.8 || bad) framesRows.push(row)
      }
      if (b.hist) for (let i = 0; i + 1 < b.hist.length; i += 2) if (b.hist[i] >= 0 && b.hist[i] < BINS) hist[b.hist[i]] += b.hist[i + 1]
      for (const l of b.loaf ?? []) {
        const [start, dur, blocking, styleLayout, scripts] = l
        const cause = causeOf(scripts)
        recentLoafs.push({ at: start, dur, cause })
        if (recentLoafs.length > 60) recentLoafs.splice(0, recentLoafs.length - 60)
        const minute = Math.floor(tOf(start) / 60)
        const inMinute = loafMinute.get(minute) ?? 0
        if (inMinute < L.loafPerMinute) {
          loafMinute.set(minute, inMinute + 1)
          addEvent('long-frame', start, {
            ms: dur,
            blockingMs: blocking,
            ...(styleLayout ? { styleLayoutMs: styleLayout } : {}),
            scripts: scripts.map((s) => ({ file: redactUrl(s[0]), function: redactText(s[1], 120), invoker: redactText(s[2], 160), ms: Math.round(s[3]) }))
          })
        }
        if (dur >= 100) addMoment({ t: tOf(start), kind: 'long-frame', what: `a ${Math.round(dur)} ms long frame`, cause, severity: 30 + Math.min(40, dur / 25) })
      }
      longFrames += b.loafCount ?? 0
      for (const s of b.spikes ?? []) {
        const [sAt, ms, around] = s
        const loaf = recentLoafs.find((x) => Math.abs(x.at + x.dur - sAt) < 150 || (sAt >= x.at && sAt <= x.at + x.dur + 50))
        const cause = loaf?.cause ?? ''
        addEvent('spike', sAt, { ms, ...(cause ? { cause } : {}), framesBefore: around })
        addMoment({ t: tOf(sAt), kind: 'spike', what: `a ${Math.round(ms)} ms frame`, cause, severity: 40 + Math.min(45, ms / 20) })
        want(`frame-${Math.round(ms)}ms`, 40 + Math.min(45, ms / 20), sAt)
      }
      for (const i of b.input ?? []) {
        const [iAt, ms, name, delay, handling, presentation] = i
        if (ms >= 100) {
          slowInputs++
          addEvent('slow-input', iAt, { ms, event: redactText(name, 40), inputDelayMs: delay, handlingMs: handling, drawingMs: presentation })
        }
        if (!worstInput || ms > worstInput.ms) worstInput = { t: tOf(iAt), name: redactText(name, 40), ms, delay }
      }
      let errsNow = 0
      for (const e of b.err ?? []) {
        const [kind, text, where, count] = e
        const level = kind === 'console.warn' ? 'warning' : 'error'
        if (level === 'error') errsNow += count
        tallyError(kind, level, text, where, Math.max(1, Math.min(1e6, Math.round(count))), at)
      }
      if (b.errDropped) errorsOther += b.errDropped
      if (errsNow >= L.errorBurst && at - lastBurstAt > 10_000) {
        lastBurstAt = at
        addEvent('error-burst', at, { errors: errsNow })
        addMoment({ t: tOf(at), kind: 'error-burst', what: `${errsNow} errors in one second`, cause: [...errors.values()].filter((x) => x.level === 'error').sort((a, b2) => b2.last - a.last)[0]?.text ?? '', severity: 70 })
        want('error-burst', 70, at)
      }
      for (const g of b.gfx ?? []) {
        const [kind, gAt, detail] = g
        const d = redactText(detail, 200)
        if (kind === 'gl-lost') {
          glLost++
          addEvent('gl-lost', gAt, d ? { detail: d } : {})
          addMoment({ t: tOf(gAt), kind: 'gl-lost', what: 'the WebGL context was lost (the game’s graphics were thrown away)', cause: d, severity: 90 })
          want('context-lost', 90, gAt)
        } else if (kind === 'gl-restored') {
          glRestored++
          addEvent('gl-restored', gAt)
        } else {
          gpuLost++
          addEvent('gpu-lost', gAt, d ? { detail: d } : {})
          addMoment({ t: tOf(gAt), kind: 'gpu-lost', what: 'the WebGPU device was lost', cause: d, severity: 90 })
          want('gpu-device-lost', 90, gAt)
        }
      }
      if (b.gpuErr) {
        gpuErrors += b.gpuErr[0]
        if (!gpuErrorText && b.gpuErr[1]) {
          gpuErrorText = redactText(b.gpuErr[1])
          addEvent('gpu-errors', at, { count: b.gpuErr[0], first: gpuErrorText })
        }
      }
      if (b.reqCount) {
        requests += b.reqCount[0]
        requestBytes += b.reqCount[1]
        reqWindow[0] += b.reqCount[0]
        reqWindow[1] += b.reqCount[1]
      }
      for (const r of b.req ?? []) {
        const [rUrl, type, status, size, ms] = r
        if (status >= 400) failRequest(rUrl, `HTTP ${status}`, at, { type: redactText(type, 20), ms })
        else if (ms > 2000) {
          slowRequests++
          if (slowRequests <= 200) addEvent('request-slow', at, { url: redactUrl(rUrl), type: redactText(type, 20), ms, kb: r1(size / 1024) })
        }
        if (!size && !status) crossOriginSizes++
      }
      if (b.ws) {
        for (let i = 0; i < b.ws.length; i++) ws[i] += b.ws[i]
        wsWindow = [wsWindow[0] + b.ws[2], wsWindow[1] + b.ws[3], wsWindow[2] + b.ws[4], wsWindow[3] + b.ws[5]]
      }
      if (b.three) {
        three = b.three
        threeFirst ??= b.three
      }
    },

    // Performance.getMetrics (every 2 s): a metrics.csv row.
    ingestPerf(list: { name: string; value: number }[], at: number, app: { pageCpu?: number | null; pageMb?: number | null; gpuCpu?: number | null; gpuMb?: number | null } = {}): void {
      const m: Record<string, number> = {}
      for (const x of list) if (typeof x?.name === 'string' && Number.isFinite(x.value)) m[x.name] = x.value
      const t = tOf(at)
      const prev = lastPerf
      lastPerf = m
      const dt = prev && m.Timestamp && prev.Timestamp ? m.Timestamp - prev.Timestamp : 0
      const rate = (k: string) => (dt > 0 && prev && m[k] !== undefined && prev[k] !== undefined ? Math.max(0, (m[k] - prev[k]) / dt) : null)
      const heapUsed = m.JSHeapUsedSize !== undefined ? mb(m.JSHeapUsedSize) : null
      if (heapUsed !== null) {
        heap.push([t, heapUsed])
        if (heap.length > 4000) for (let i = heap.length - 1; i > 0; i -= 2) heap.splice(i, 1) // halve, keeping the start
      }
      if (app.pageMb !== undefined) pageMbLast = app.pageMb
      if (app.gpuMb !== undefined) {
        gpuMbLast = app.gpuMb
        if (app.gpuMb) gpuMbMax = Math.max(gpuMbMax, app.gpuMb)
      }
      const script = rate('ScriptDuration')
      const task = rate('TaskDuration')
      const layouts = rate('LayoutCount')
      const selfPerS = dt > 0 ? probeSelfWindowMs / dt : null // dt is in seconds
      if (selfPerS !== null) probeMaxPerSecond = Math.max(probeMaxPerSecond, selfPerS)
      probeSelfWindowMs = 0
      latest = { heapUsed, nodes: m.Nodes ?? null, scriptMsPerS: script === null ? null : script * 1000, busyPct: task === null ? null : task * 100 }
      const row = csvRow([
        Math.round(t),
        heapUsed,
        m.JSHeapTotalSize !== undefined ? mb(m.JSHeapTotalSize) : null,
        m.Nodes ?? null,
        m.JSEventListeners ?? null,
        layouts === null ? null : r1(layouts),
        script === null ? null : r1(script * 1000),
        task === null ? null : r1(task * 100),
        app.pageCpu ?? null,
        app.pageMb ?? null,
        app.gpuCpu ?? null,
        app.gpuMb ?? null,
        three?.[0] ?? null,
        three?.[1] ?? null,
        three?.[4] ?? null,
        three?.[5] ?? null,
        three?.[6] ?? null,
        wsWindow[0],
        r1(wsWindow[1] / 1024),
        wsWindow[2],
        r1(wsWindow[3] / 1024),
        reqWindow[0],
        r1(reqWindow[1] / 1024),
        selfPerS === null ? null : Math.round(selfPerS * 1000) / 1000
      ])
      if (wsWindow[0] + wsWindow[2] > 0 && metricsRowCount % 5 === 0) addEvent('websocket', at, { inMsgs: wsWindow[0], inKb: r1(wsWindow[1] / 1024), outMsgs: wsWindow[2], outKb: r1(wsWindow[3] / 1024), overSeconds: r1(dt) })
      wsWindow = [0, 0, 0, 0]
      reqWindow = [0, 0]
      metricsRowCount++
      if (bytes < L.packetBytes * 0.8 || metricsRowCount % 5 === 0) metricsRows.push(row)
    },

    // The browser's own console messages (Log.entryAdded): failed requests,
    // graphics warnings, security and the like. Console calls from the page
    // come through the probe instead.
    ingestLog(e: LogEntry, at: number): void {
      const text = String(e?.text ?? '')
      const level = e?.level
      if (e?.source === 'network') {
        if (/status of \d{3}/.test(text) && env.observes?.resources) return // counted from Resource Timing
        const reason = text.match(/net::ERR_[A-Z_]+/)?.[0] ?? text.match(/status of (\d{3})/)?.[1]?.replace(/^/, 'HTTP ') ?? 'failed'
        return failRequest(e.url ?? text, reason, at)
      }
      if (level === 'error') tallyError(`browser ${e?.source ?? ''}`.trim(), 'error', text, e?.url ? `${e.url}${e.lineNumber !== undefined ? `:${e.lineNumber + 1}` : ''}` : '', 1, at)
      else if (level === 'warning') tallyError(`browser ${e?.source ?? ''}`.trim(), 'warning', text, e?.url ?? '', 1, at)
    },

    crash(reason: string, at: number): void {
      crashes.push({ t: tOf(at), reason: redactText(reason, 80) })
      addEvent('crash', at, { reason: redactText(reason, 80) })
      addMoment({ t: tOf(at), kind: 'crash', what: 'the page crashed', cause: redactText(reason, 80), severity: 100 })
    },
    gpuProcessGone(reason: string, at: number): void {
      gpuGone.push({ t: tOf(at), reason: redactText(reason, 80) })
      addEvent('gpu-process-gone', at, { reason: redactText(reason, 80) })
      addMoment({ t: tOf(at), kind: 'gpu-process-gone', what: 'the graphics process stopped', cause: redactText(reason, 80), severity: 95 })
    },
    unresponsive(at: number): void {
      if (hangSince !== null) return
      hangSince = at
      hangs.push({ t: tOf(at), seconds: null })
      addEvent('hang', at)
      want('not-responding', 80, at)
    },
    responsive(at: number): void {
      if (hangSince === null) return
      const seconds = r1((at - hangSince) / 1000)
      const h = hangs[hangs.length - 1]
      if (h) h.seconds = seconds
      addEvent('responsive', at, { afterSeconds: seconds })
      addMoment({ t: tOf(hangSince), kind: 'hang', what: `the page stopped responding for ${seconds} s`, cause: '', severity: 80 })
      hangSince = null
    },

    // A screenshot to take now? Only at a bad moment, at most one per 10 s; past
    // 20, only for a worse moment than the mildest one kept (which then goes).
    screenshotWanted(at: number): { cause: string; severity: number; replace: ScreenshotRecord | null } | null {
      const t = trigger
      if (!t) return null
      if (at - t.at > 15_000) {
        trigger = null
        return null
      }
      if (at - lastShotAt < L.screenshotGapMs) return null
      trigger = null
      if (screenshots.length < L.screenshots) return { cause: t.cause, severity: t.severity, replace: null }
      let min = screenshots[0]
      for (const s of screenshots) if (s.severity < min.severity) min = s
      return t.severity > min.severity ? { cause: t.cause, severity: t.severity, replace: min } : null
    },
    screenshotName(at: number, cause: string): string {
      const n = screenshots.length + 1
      const t = Math.floor(tOf(at))
      return `screenshots/${String(n).padStart(2, '0')}-${pad2(t / 60)}m${pad2(t % 60)}s-${cause.replace(/[^a-z0-9-]/gi, '').slice(0, 40)}.jpg`
    },
    addScreenshot(rec: Omit<ScreenshotRecord, 't'> & { at: number }, replaced: ScreenshotRecord | null): void {
      lastShotAt = rec.at
      if (replaced) {
        const i = screenshots.indexOf(replaced)
        if (i >= 0) screenshots.splice(i, 1)
        bytes -= replaced.bytes
        for (const m of moments) if (m.screenshot === replaced.file) delete m.screenshot
      }
      const s: ScreenshotRecord = { file: rec.file, t: tOf(rec.at), cause: rec.cause, severity: rec.severity, bytes: rec.bytes }
      screenshots.push(s)
      bytes += rec.bytes
      addEvent('screenshot', rec.at, { file: rec.file, cause: rec.cause })
      // The moment it shows (the worst one within 5 s before it).
      let best: Moment | null = null
      for (const m of moments) if (!m.screenshot && s.t - m.t <= 5 && s.t - m.t >= -1 && (!best || m.severity > best.severity)) best = m
      if (best) best.screenshot = rec.file
    },

    // The rows and lines to write now.
    drain(): { frames: string[]; metrics: string[]; events: { mode: 'append' | 'rewrite'; lines: string[] } } {
      const out = {
        frames: framesRows,
        metrics: metricsRows,
        events: rewrite ? { mode: 'rewrite' as const, lines: [...events].sort((a, b) => a.t - b.t).map((e) => e.line) } : { mode: 'append' as const, lines: appendQueue }
      }
      framesRows = []
      metricsRows = []
      appendQueue = []
      rewrite = false
      const written = out.frames.reduce((a, l) => a + l.length + 1, 0) + out.metrics.reduce((a, l) => a + l.length + 1, 0) + (out.events.mode === 'append' ? out.events.lines.reduce((a, l) => a + l.length + 1, 0) : 0)
      bytes += written
      if (bytes > L.packetBytes * 0.8 && !capNoted) {
        capNoted = true
        addEvent('cap', Date.now(), { note: 'Nearly at the 5 MB limit: from here only bad seconds, every 5th metrics row and important events are kept.' })
      }
      return out
    },
    addBytes(n: number): void {
      bytes += n
    },
    get bytes() {
      return bytes
    },

    // For the button: FPS of the last full second, errors and warnings so far.
    live(): { fps: number | null; errors: number; warnings: number } {
      return { fps: lastSecFps !== null && Date.now() - lastSecAt < 4000 ? lastSecFps : null, errors: errorCount, warnings: warningCount }
    },

    stats() {
      const seconds = tOf(lastAt)
      return {
        seconds,
        frames,
        framedSeconds,
        fps: framedSeconds ? frames / framedSeconds : null,
        p50: histPercentile(hist, 0.5),
        p95: histPercentile(hist, 0.95),
        p99: histPercentile(hist, 0.99),
        slowest1Ms: histSlowestMean(hist, 0.01),
        worstFrame,
        over33,
        over50,
        errors: errorCount,
        warnings: warningCount,
        failed: failedCount,
        glLost,
        crashes: crashes.length,
        hangs: hangs.length,
        screenshots: screenshots.length,
        events: events.length,
        eventsDropped,
        probeMsPerSecond: seconds > 0 ? probeSelfMs / seconds : 0,
        probeMaxMsPerSecond: probeMaxPerSecond,
        probeBatches,
        badBatches,
        heap: heapTrend(heap)
      }
    },
    badBatch(): void {
      badBatches++
    },
    pageInfo: () => ({ url, title }),
    probeEnv: () => env,

    // summary.md: plain sentences, worst moments first (about 3 KB).
    summary(s: { endedAt: number; final: boolean; gitignore: 'added' | 'covered' | 'none'; trace?: string | null; traceNote?: string; device?: string | null; unavailable?: string[] }): string {
      lastAt = Math.max(lastAt, s.endedAt)
      const st = this.stats()
      const lines: string[] = []
      const start = new Date(startedAt)
      const end = new Date(s.endedAt)
      const when = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
      lines.push(`# Monitor report${title ? `: ${title}` : ''}`)
      lines.push('')
      lines.push(
        `Recorded ${duration(tOf(s.endedAt))} of ${url || 'the page'} in Evani.App's Browser tab, from ${when(start)} to ${when(end).slice(11)}${s.device ? `, seen as ${s.device}` : ''}. ${s.final ? 'Saved when Monitor was stopped.' : 'Monitor was still running: this is a rolling save, rewritten every 5 minutes and when it stops.'}`
      )
      if (navigations) lines.push(`The page changed address ${navigations} time${navigations === 1 ? '' : 's'} (see "navigate" in events.jsonl).`)
      lines.push('')
      lines.push('## How smooth it ran')
      if (st.frames) {
        const low = st.slowest1Ms ? 1000 / st.slowest1Ms : 0
        lines.push(`- Average ${r1(st.fps ?? 0)} FPS; 1% low ${r1(low)} FPS. Frame time: median ${r1(st.p50)} ms, 95th percentile ${r1(st.p95)} ms, 99th percentile ${r1(st.p99)} ms, worst ${Math.round(st.worstFrame)} ms.`)
        const pct = (n: number) => (st.frames ? `${r1((n / st.frames) * 100)}%` : '0%')
        lines.push(`- ${count(st.over50, 'frame')} took over 50 ms (${pct(st.over50)}) and ${fmt(st.over33)} over 33 ms (${pct(st.over33)}), out of ${fmt(st.frames)}. ${count(longFrames, 'long animation frame')}.`)
      } else lines.push('- No frames were drawn while Monitor watched (the page was hidden, or it doesn’t animate).')
      if (hiddenMs > 1000) lines.push(`- The page was hidden for ${duration(hiddenMs / 1000)} (not counted: browsers pause hidden pages).`)
      lines.push('')
      lines.push('## The 5 worst moments')
      const worst = [...moments].sort((a, b) => b.severity - a.severity).slice(0, 5)
      if (!worst.length) lines.push('- None: no slow frames over 100 ms, crashes, hangs or graphics losses.')
      worst.forEach((m, i) => lines.push(`${i + 1}. ${clock(m.t)}: ${m.what}${m.cause ? `; ${m.cause}` : ''}.${m.screenshot ? ` Screenshot: ${m.screenshot}` : ''}`))
      lines.push('')
      lines.push('## Errors and warnings')
      lines.push(`- ${count(errorCount, 'error')} (${[...errors.values()].filter((e) => e.level === 'error').length} different), ${count(warningCount, 'warning')}, ${count(failedCount, 'failed request')}.${errorsOther ? ` ${fmt(errorsOther)} more not itemised.` : ''}`)
      const top = (level: 'error' | 'warning') =>
        [...errors.values()]
          .filter((e) => e.level === level)
          .sort((a, b) => b.count - a.count)
          .slice(0, 5)
      for (const e of top('error')) lines.push(`  - Error ×${fmt(e.count)}: "${clip(e.text, 160)}"${e.where ? ` (${clip(e.where, 80)})` : ''}, first at ${clock(e.first)}.`)
      for (const e of top('warning').slice(0, 3)) lines.push(`  - Warning ×${fmt(e.count)}: "${clip(e.text, 120)}".`)
      for (const f of [...failed.values()].sort((a, b) => b.count - a.count).slice(0, 5)) lines.push(`  - Failed request ×${fmt(f.count)}: ${clip(f.url, 120)} (${f.reason}).`)
      lines.push('')
      lines.push('## Graphics, crashes and hangs')
      lines.push(`- WebGL context lost ${glLost} time${glLost === 1 ? '' : 's'}${glLost ? `, restored ${glRestored}` : ''}.${gpuLost ? ` WebGPU device lost ${gpuLost} time${gpuLost === 1 ? '' : 's'}.` : ''}${gpuErrors ? ` ${fmt(gpuErrors)} WebGPU errors, first: "${clip(gpuErrorText, 120)}".` : ''}`)
      lines.push(
        `- ${crashes.length ? `The page crashed ${crashes.length} time${crashes.length === 1 ? '' : 's'} (${crashes.map((c) => `${clock(c.t)} ${c.reason}`).join(', ')}).` : 'No crashes.'}${gpuGone.length ? ` The graphics process stopped ${gpuGone.length} time${gpuGone.length === 1 ? '' : 's'}.` : ''} ${hangs.length ? `It stopped responding ${hangs.length} time${hangs.length === 1 ? '' : 's'} (${hangs.map((h) => `${clock(h.t)}${h.seconds !== null ? ` for ${h.seconds} s` : ', still stuck'}`).join(', ')}).` : 'It never stopped responding.'}`
      )
      if (three) {
        const rev = env.probe?.three ? `three.js r${env.probe.three}` : 'three.js'
        const grew = threeFirst && (three[4] > threeFirst[4] * 1.5 + 10 || three[5] > threeFirst[5] * 1.5 + 10)
        lines.push(`- ${rev}, last frame: ${count(three[0], 'draw call')}, ${count(three[1], 'triangle')}; ${count(three[4], 'geometry', 'geometries')} and ${count(three[5], 'texture')} in memory${threeFirst ? ` (${fmt(threeFirst[4])} and ${fmt(threeFirst[5])} at the start)` : ''}, ${count(three[6], 'shader program')}.${grew ? ' Geometries or textures kept growing: possibly not disposed.' : ''}`)
      }
      lines.push('')
      lines.push('## Memory')
      const h = st.heap
      if (h) lines.push(`- JavaScript heap ${h.startMb} MB at the start, ${h.endMb} MB at the end: ${h.perMinute >= 0 ? 'growing' : 'shrinking'} ${Math.abs(h.perMinute)} MB per minute.${h.leak ? ' Possible leak: it grew steadily the whole time.' : ''}`)
      else lines.push('- Not enough samples for a trend.')
      if (pageMbLast !== null || gpuMbLast !== null) {
        const parts = [pageMbLast !== null ? `the page's process ${pageMbLast} MB` : '', gpuMbLast !== null ? `the graphics process ${gpuMbLast} MB (most ${gpuMbMax || gpuMbLast} MB)` : ''].filter(Boolean)
        lines.push(`- At the end: ${parts.join(', ')}.`)
      }
      lines.push('')
      lines.push('## Input and network')
      lines.push(`- ${slowInputs ? `${slowInputs} slow input${slowInputs === 1 ? '' : 's'} (over 100 ms)` : 'No slow inputs (over 100 ms)'}${worstInput ? `; worst: ${worstInput.name} at ${clock(worstInput.t)}, ${worstInput.ms} ms (${worstInput.delay} ms before the page handled it)` : ''}.`)
      lines.push(`- ${count(requests, 'request')} (${mb(requestBytes)} MB), ${fmt(slowRequests)} slower than 2 s. WebSocket: ${fmt(ws[0])} opened${ws[7] ? ` and ${fmt(ws[7])} already open` : ''}, ${fmt(ws[2])} messages in (${mb(ws[3])} MB), ${fmt(ws[4])} out (${mb(ws[5])} MB)${ws[6] ? `, ${ws[6]} errors` : ''}.`)
      lines.push('')
      lines.push('## Not available')
      const unavailable = [...(s.unavailable ?? [])]
      unavailable.push('GPU memory use: browsers don’t report it (the graphics process’s own memory is in metrics.csv).')
      if (!three) unavailable.push('three.js draw calls and triangles: no three.js renderer announced itself (none, or it started before Monitor: reload the page while monitoring).')
      if (ws[7]) unavailable.push('WebSocket messages in on sockets opened before Monitor: counted only from each one’s first message out (reload the page while monitoring to count them fully).')
      else if (!ws[0]) unavailable.push('WebSocket traffic: only sockets opened while Monitor is on are counted (reload the page while monitoring to include its sockets).')
      if (pageMbLast === null && gpuMbLast !== null) unavailable.push('The page’s own process memory and CPU: this browser doesn’t say which process runs the page.')
      if (env.observes && !env.observes.loaf) unavailable.push('Long animation frames with script names (only long tasks).')
      if (env.observes && !env.observes.events) unavailable.push('Input timing.')
      if (crossOriginSizes) unavailable.push(`Sizes and status of ${fmt(crossOriginSizes)} requests to other sites (they don’t allow it).`)
      for (const u of unavailable) lines.push(`- ${u}`)
      lines.push('')
      lines.push('## Files')
      lines.push(
        `frames.csv (one row per second), metrics.csv (every 2 s), events.jsonl (${fmt(events.length)} lines${eventsDropped ? `, ${fmt(eventsDropped)} milder ones dropped at the limit` : ''}), env.json${screenshots.length ? `, screenshots/ (${screenshots.length})` : ''}${s.trace ? `, ${s.trace} (Deep record: open it in Chrome DevTools' Performance panel or ui.perfetto.dev)` : ''}.${s.traceNote ? ` ${s.traceNote}` : ''} Times are minutes:seconds from the start.`
      )
      lines.push(`Monitor's own cost: about ${r1(st.probeMsPerSecond)} ms of the page's time per second.`)
      if (s.gitignore === 'none') lines.push('This project has no .gitignore: add ".vibedeck/monitor/" to one so these reports stay out of git.')
      return lines.join('\n') + '\n'
    }
  }
}

export type MonitorSession = ReturnType<typeof createSession>

// ---- Packets on disk ----

const PACKET = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-\d+)?$/

// A packet's folder name, local time: 2026-10-10_19-30-05.
export const packetName = (d: Date): string =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`

export function packetTime(name: string): number | null {
  const m = PACKET.exec(name)
  if (!m) return null
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
  return Number.isFinite(t) ? t : null
}

// Which packet folders to delete: all but the newest `keep`, and any older
// than `days`; never `current`, never anything that isn't a packet's name.
export function rotationPlan(names: string[], now: number, o: { keep?: number; days?: number; current?: string } = {}): string[] {
  const keep = o.keep ?? MONITOR_LIMITS.keepPackets
  const maxAge = (o.days ?? MONITOR_LIMITS.keepDays) * 86_400_000
  const packets = names
    .map((name) => ({ name, t: packetTime(name) }))
    .filter((p): p is { name: string; t: number } => p.t !== null)
    .sort((a, b) => b.t - a.t || (a.name < b.name ? 1 : -1))
  return packets.filter((p, i) => p.name !== o.current && (i >= keep || now - p.t > maxAge)).map((p) => p.name)
}

// The project's .gitignore: add .vibedeck/monitor/ unless it's already covered.
// No .gitignore: leave it (summary.md says so).
export function gitignorePlan(content: string | null): { action: 'none' | 'covered' | 'add'; next?: string } {
  if (content === null) return { action: 'none' }
  const covered = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .some((l) => /^\/?\.vibedeck(\/|\/\*\*?|\/monitor\/?|\/monitor\/\*\*?)?$/.test(l))
  if (covered) return { action: 'covered' }
  const nl = content.includes('\r\n') ? '\r\n' : '\n'
  const sep = content.length && !content.endsWith('\n') ? nl : ''
  return { action: 'add', next: `${content}${sep}# Evani.App Monitor reports (Browser tab)${nl}.vibedeck/monitor/${nl}` }
}

// Is this the project's Monitor folder (<project>/.vibedeck/monitor, absolute)?
export const validMonitorRoot = (root: unknown): root is string =>
  typeof root === 'string' && root.length < 1000 && /^([A-Za-z]:[\\/]|[\\/])/.test(root) && /[\\/]\.vibedeck[\\/]monitor$/.test(root) && !/(^|[\\/])\.\.?([\\/]|$)/.test(root)

// The `latest` pointer: the newest packet's folder name, then a hint.
export const latestText = (name: string): string => `${name}\nThe newest monitor packet. Read ${name}/summary.md first.\n`

// The line "Tell the orchestrator" puts in the message box (shared: the window writes it).
export { monitorComposeLine as composeLine } from '../shared/browser'
