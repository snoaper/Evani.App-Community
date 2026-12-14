// "Where time goes": every job's wall-clock time split into model time, tool time, waiting on you,
// waiting in Evani.App and overhead, plus prompt-cache use. Pure: no Electron, no files (the main
// side is src/main/timeSplit.ts, storage src/main/timeSplitCore.ts). tests/timeSplit.test.mjs.
//
// A job is one stretch of work: an orchestrator turn (your message to its reply), a worker run
// (start to end; a pause stays inside it), a QQloop review or a helper call (the prompt engineer,
// a Next steps review...). Each job keeps a list of spans, each one part of its time:
//   model   a model request: from when it was sent (or the last thing that finished) to its last word
//   tool    a step running (Read, Bash, an MCP tool...), by tool name only (never a command or path)
//   you     waiting on you: a permission card, an ask_user question, a key card
//   app     waiting in Evani.App: starting up, a pause, a QQloop review, the device queue
//   worker  the orchestrator waiting on a worker in the foreground (that time is the worker's own job)
//   other   known overhead: tidying the conversation (compaction), a retry after an API error
//   gap     Evani.App was closed: not counted at all
// Spans overlap (steps side by side, a card inside a step): each moment counts once, for the part
// that ranks highest (gap, you, app, worker, tool, model, other). Time no span covers is overhead.
// Ideas borrowed (not code) from OpenTelemetry's GenAI conventions (chat / execute_tool / invoke_agent
// spans, time to first token on the model span) and Langfuse's trace waterfall.
// Nothing here keeps message content, prompts, commands or file paths: tool names, model names, numbers.
// Engines other than Claude feed it through one engine-neutral event model (engineTiming.ts); a job
// on an AI it can't read is marked untimed and says "timing not available for this AI", never 100% other.

import { engineTimed, UNTIMED_TEXT, type EngineEvent } from './engineTiming'

export type JobKind = 'orchestrator' | 'worker' | 'reviewer' | 'helper'
export type SpanPart = 'model' | 'tool' | 'you' | 'app' | 'worker' | 'other' | 'gap'
export type JobEnd = 'done' | 'stopped' | 'error' | 'cut-off'

export interface Span {
  p: SpanPart
  s: number // start (ms since epoch)
  e?: number // end; unset while it runs
  l?: string // label: a tool name, "permission card", "paused"... never content
  bg?: true // a step sent to the background (only its launch is timed)
  na?: true // a wait that ended with no answer (the job ended, was stopped or Evani.App closed)
}

export interface JobUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

export interface PartTimes {
  total: number // wall clock, less the time Evani.App was closed
  model: number
  tools: number
  you: number
  app: number
  workers: number
  other: number
  untimed?: number // jobs on an AI whose activity couldn't be read: their time not split (not "other")
  // Of `other`: the quiet stretches of WAIT_MIN_MS or more with nothing running at all (no AI request,
  // step or wait), such as a job waiting for a command it left running in the background or for a
  // message. Shown as "Waiting"; `other` keeps them too, so the parts still add up to the total.
  waited?: number
}

export interface Split extends PartTimes {
  byTool: Record<string, { ms: number; n: number }>
  byWait: Record<string, number> // "you" and "app" time by label ("permission card", "paused"...)
}

export interface JobRecord {
  v: 1
  id: string
  project: string
  run: string // the worker's agent id, 'orchestrator', or the helper's kind
  kind: JobKind
  worker?: string // the worker's type ("opus-high") or the helper's kind ("prompt engineer")
  model?: string
  effort?: string
  start: number
  end?: number
  how?: JobEnd
  spans: Span[]
  usage: JobUsage
  ttft: number[] // time to first token per model request, ms (the last MAX_TTFT)
  apiMs?: number // Claude Code's own model time for the job, when it says (a turn's result)
  split?: Split // worked out when it ends
  engine?: string // the AI it ran on, when not Claude ("codex"); unset: Claude (records before this)
  untimed?: true // its AI's activity couldn't be read: its time shows as "timing not available"
}

// A finished job without its spans: what the 7/30-day page and the thread lines need.
export type JobSummary = Omit<JobRecord, 'spans'> & { split: Split }

export const PARTS = ['model', 'tools', 'you', 'app', 'workers', 'other'] as const
export type PartKey = (typeof PARTS)[number]

// Plain names for Chris (the thread line, the timeline, the page).
export const PART_NAMES: Record<PartKey, string> = {
  model: 'AI',
  tools: 'tools',
  you: 'waiting on you',
  app: 'waiting in Evani.App',
  workers: 'workers',
  other: 'other'
}

// Settings > Chat & agents > Where time goes: on unless turned off.
export const timeSplitOn = (settings: { timeSplit?: boolean } | null | undefined): boolean => settings?.timeSplit !== false

export const MAX_SPANS = 1500
export const MAX_TTFT = 200
export const STALE_MS = 24 * 3600_000 // a job with no sign of life this long is closed as cut off
export const RESUME_MS = 30 * 60_000 // a worker cut off by a restart and not picked back up by then: closed
export const KEEP_DAYS = 30
export const WAIT_MIN_MS = 60_000 // a stretch with nothing running this long is waiting, not overhead

const RANK: Record<SpanPart, number> = { gap: 6, you: 5, app: 4, worker: 3, tool: 2, model: 1, other: 0 }

export const emptyUsage = (): JobUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 })
export const emptySplit = (): Split => ({ total: 0, model: 0, tools: 0, you: 0, app: 0, workers: 0, other: 0, byTool: {}, byWait: {} })

// ---- Which part a step is, and its name ----

const YOU_TOOLS = /(^|__)(ask_user|key_get)$|^AskUserQuestion$|^ExitPlanMode$/
const APP_TOOLS = /(^|__)(request_review|request_device)$/
const WORKER_TOOLS = /^(Agent|Task)$/

function messageWait(tool: string, input: unknown): string | undefined {
  if (!/^(?:mcp__(?:vibedeck|evani)__)?ask_orchestrator$/.test(tool)) return
  const args = input as { wait?: unknown, action?: unknown } | null
  if (args?.wait !== true || args.action === 'list') return
  return String(args.action ?? '').toLowerCase() === 'inbox' ? 'agent inbox' : 'agent reply'
}

export function stepPart(tool: string, input?: unknown): SpanPart {
  if (messageWait(tool, input)) return 'app'
  if (YOU_TOOLS.test(tool)) return 'you'
  if (APP_TOOLS.test(tool)) return 'app'
  if (WORKER_TOOLS.test(tool)) return 'worker'
  return 'tool'
}

// A shell step's kind, from its command, never the command itself: tests, build, install, git.
export function shellKind(command: string): string | null {
  const c = command.toLowerCase()
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?test\b|\bnode\s+--test\b|\b(vitest|jest|pytest|mocha|playwright\s+test)\b|\bcargo\s+test\b|\bgo\s+test\b|\bdotnet\s+test\b/.test(c)) return 'tests'
  if (/\b(typecheck|tsc)\b|\b(npm|pnpm|yarn)\s+run\s+(build|dist|package)\b|\bcargo\s+(build|check|clippy)\b|\b(vite|webpack|esbuild|electron-builder)\b|\bgo\s+build\b|\bdotnet\s+build\b|\bmsbuild\b|\bgradlew?\b/.test(c)) return 'build'
  if (/\b(npm|pnpm|yarn)\s+(i|install|ci|add)\b|\bpip3?\s+install\b|\bcargo\s+(install|fetch)\b|\bwinget\s+install\b/.test(c)) return 'install'
  if (/(^|[;&|]\s*)git\s/.test(c)) return 'git'
  return null
}

// The name a step is counted under: the tool's name, an MCP tool as "server: tool", a shell step with its kind.
export function toolLabel(tool: string, input?: unknown): string {
  const wait = messageWait(tool, input)
  if (wait) return wait
  const t = String(tool || 'tool')
  if (t === 'Bash' || t === 'PowerShell' || t === 'Shell') {
    const kind = shellKind(String((input as { command?: unknown } | null | undefined)?.command ?? ''))
    return kind ? `${t} (${kind})` : t
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(t)
  if (mcp) return `${mcp[1].replace(/^plugin_[^_]+_/, '')}: ${mcp[2]}`.slice(0, 80)
  return t.slice(0, 80)
}

// ---- The split ----

// One job's time, split into its parts (open spans run to the job's end, or `now` while it runs).
export function splitJob(job: Pick<JobRecord, 'start' | 'end' | 'spans'> & { untimed?: boolean }, now: number): Split {
  const out = emptySplit()
  const end = Math.max(job.start, job.end ?? now)
  const clip = (t: number) => Math.min(end, Math.max(job.start, t))
  const spans = job.spans
    .map((s) => ({ p: s.p, l: s.l ?? '', s: clip(s.s), e: clip(s.e ?? end) }))
    .filter((s) => s.e > s.s)
  const points = [...new Set([job.start, end, ...spans.flatMap((s) => [s.s, s.e])])].sort((a, b) => a - b)
  // Steps counted by how many there were, whatever their time.
  for (const s of job.spans) if (s.p === 'tool') (out.byTool[s.l ?? 'tool'] ??= { ms: 0, n: 0 }).n++
  let gap = 0
  // Spans sorted by start: each slice looks only at those that started by then.
  const byStart = spans.slice().sort((a, b) => a.s - b.s)
  let from = 0
  const active: typeof spans = []
  // A run of slices with nothing running: a long one is waiting (out.waited), a short one overhead.
  let quiet = 0
  let waited = 0
  const endQuiet = () => {
    if (quiet >= WAIT_MIN_MS) waited += quiet
    quiet = 0
  }
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    const d = b - a
    if (d <= 0) continue
    while (from < byStart.length && byStart[from].s <= a) active.push(byStart[from++])
    for (let k = active.length - 1; k >= 0; k--) if (active[k].e <= a) active.splice(k, 1)
    let top: (typeof spans)[number] | null = null
    for (const s of active) if (!top || RANK[s.p] > RANK[top.p]) top = s
    if (!top) {
      out.other += d
      quiet += d
      continue
    }
    endQuiet()
    switch (top.p) {
      case 'gap':
        gap += d
        break
      case 'you':
      case 'app':
        out[top.p] += d
        out.byWait[top.l || top.p] = (out.byWait[top.l || top.p] ?? 0) + d
        break
      case 'worker':
        out.workers += d
        break
      case 'tool': {
        out.tools += d
        // Steps side by side share the slice.
        const tools = active.filter((s) => s.p === 'tool')
        for (const t of tools) (out.byTool[t.l || 'tool'] ??= { ms: 0, n: 0 }).ms += d / tools.length
        break
      }
      case 'model':
        out.model += d
        break
      default:
        out.other += d
    }
  }
  endQuiet()
  out.total = Math.max(0, end - job.start - gap)
  for (const k of Object.keys(out.byTool)) out.byTool[k].ms = Math.round(out.byTool[k].ms)
  // An AI whose activity couldn't be read: what no span covers is unknown, not overhead.
  if (job.untimed) {
    out.untimed = out.other
    out.other = 0
  } else if (waited > 0 && spans.length) out.waited = waited // nothing recorded at all: unknown, stays other
  return out
}

// The stretches of a job the split counts as AI working, for the timeline to draw: each model request
// less the moments a step, wait, worker or closed time ranked above it (a reply streams on for a moment
// after its step has started), and less what an earlier request already covered. `i`: the request's
// index in job.spans. They add up to splitJob(job, now).model, so the bars agree with the figure.
export function aiPieces(job: Pick<JobRecord, 'start' | 'end' | 'spans'>, now: number): { s: number; e: number; i: number }[] {
  const end = Math.max(job.start, job.end ?? now)
  const clip = (t: number) => Math.min(end, Math.max(job.start, t))
  const higher = job.spans
    .filter((s) => RANK[s.p] > RANK.model)
    .map((s) => ({ s: clip(s.s), e: clip(s.e ?? end) }))
    .filter((s) => s.e > s.s)
    .sort((a, b) => a.s - b.s)
  const out: { s: number; e: number; i: number }[] = []
  const requests = job.spans.map((s, i) => ({ s: clip(s.s), e: clip(s.e ?? end), p: s.p, i })).filter((s) => s.p === 'model' && s.e > s.s)
  requests.sort((a, b) => a.s - b.s)
  let covered = job.start
  for (const r of requests) {
    let a = Math.max(r.s, covered)
    const b = r.e
    if (b <= a) continue
    covered = b
    for (const h of higher) {
      if (h.e <= a) continue
      if (h.s >= b) break
      if (h.s > a) out.push({ s: a, e: h.s, i: r.i })
      a = Math.max(a, h.e)
      if (a >= b) break
    }
    if (a < b) out.push({ s: a, e: b, i: r.i })
  }
  return out
}

// Several splits added up (a thread carried on by fresh workers; a week of jobs).
export function addSplits(splits: readonly Split[]): Split {
  const out = emptySplit()
  for (const s of splits) {
    for (const k of ['total', ...PARTS] as const) out[k] += s[k]
    if (s.untimed) out.untimed = (out.untimed ?? 0) + s.untimed
    if (s.waited) out.waited = (out.waited ?? 0) + s.waited
    for (const [l, t] of Object.entries(s.byTool)) {
      const o = (out.byTool[l] ??= { ms: 0, n: 0 })
      o.ms += t.ms
      o.n += t.n
    }
    for (const [l, ms] of Object.entries(s.byWait)) out.byWait[l] = (out.byWait[l] ?? 0) + ms
  }
  return out
}

// ---- Words ----

// "12 min", "1.5 min", "40 s", "2 h 5 min".
export function durationText(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${Math.max(0, s)} s`
  const m = ms / 60_000
  if (m < 10) return `${Math.round(m * 10) / 10} min`
  if (m < 120) return `${Math.round(m)} min`
  const h = Math.floor(m / 60)
  const rest = Math.round(m - h * 60)
  return rest ? `${h} h ${rest} min` : `${h} h`
}

// The line on a thread: "12 min: AI 5 min, tools 4 min, waiting on you 2 min, other 1 min" (each
// part with its unit; parts under 3 seconds left out).
// Time on an AI that couldn't be timed reads "timing not available for this AI" (with its time when
// other parts are shown too).
export function threadLine(split: PartTimes): string {
  if (split.total < 1000) return ''
  const waited = waitedOf(split)
  const parts = PARTS.flatMap((k) => {
    if (k !== 'other') return split[k] >= 3000 ? [`${PART_NAMES[k]} ${durationText(split[k])}`] : []
    const rest = split.other - waited
    return [...(waited >= 3000 ? [`waiting ${durationText(waited)}`] : []), ...(rest >= 3000 ? [`${PART_NAMES.other} ${durationText(rest)}`] : [])]
  })
  const untimed = split.untimed ?? 0
  if (untimed >= 3000) parts.push(parts.length ? `${UNTIMED_TEXT} ${durationText(untimed)}` : UNTIMED_TEXT)
  return `${durationText(split.total)}${parts.length ? `: ${parts.join(', ')}` : ''}`
}

// A step's plain name for Chris ("running tests" rather than "Bash (tests)"); the tool name otherwise.
export function plainToolName(label: string): string {
  const shell = /^(Bash|PowerShell|Shell)(?: \((\w+)\))?$/.exec(label)
  if (shell) return ({ tests: 'running tests', build: 'builds and type checks', install: 'installing packages', git: 'git (saving versions)' } as Record<string, string>)[shell[2] ?? ''] ?? 'other commands'
  const names: Record<string, string> = {
    Read: 'reading files',
    Edit: 'editing files',
    MultiEdit: 'editing files',
    Write: 'writing files',
    NotebookEdit: 'editing notebooks',
    Grep: 'searching files',
    Glob: 'finding files',
    WebFetch: 'reading web pages',
    WebSearch: 'searching the web',
    TaskOutput: 'waiting for a background step',
    Monitor: 'watching a background step'
  }
  if (names[label]) return names[label]
  if (/^claude-in-chrome: /.test(label)) return 'the browser (Chrome)'
  return `the ${label} tool`
}

// The waiting inside `other` (never more than it).
export const waitedOf = (split: PartTimes): number => Math.max(0, Math.min(split.other, split.waited ?? 0))

// A job's split for the screens: its saved figures, with its waiting worked out from its spans (records
// saved before "Waiting" existed keep their figures; only how they're shown changes). Running: from now.
export function splitForShow(job: Pick<JobRecord, 'start' | 'end' | 'spans' | 'split' | 'untimed'>, now: number): Split {
  if (job.end === undefined || !job.split) return splitJob(job, now)
  if (job.split.waited !== undefined || job.untimed || !job.spans?.length) return job.split
  const w = splitJob(job, job.end).waited
  return w ? { ...job.split, waited: w } : job.split
}

export interface StepRow {
  name: string // the plain name ("other commands"), each once
  labels: string[] // the step names counted under it, most time first
  ms: number
  n: number
}

// The steps under their plain names, each name once (Bash and PowerShell steps of no known kind are
// both "other commands": one row), longest first. Past `max` rows the rest are one "all other steps"
// row, so the rows add up to the tools time.
export function toolRows(byTool: Split['byTool'], max = 3): StepRow[] {
  const by = new Map<string, StepRow>()
  for (const [label, t] of Object.entries(byTool).sort((a, b) => b[1].ms - a[1].ms)) {
    const name = plainToolName(label)
    const row = by.get(name) ?? { name, labels: [], ms: 0, n: 0 }
    row.labels.push(label)
    row.ms += t.ms
    row.n += t.n
    by.set(name, row)
  }
  const rows = [...by.values()].sort((a, b) => b.ms - a.ms || b.n - a.n)
  if (rows.length <= max) return rows
  const rest = rows.slice(max).reduce((a, r) => ({ ...a, labels: [...a.labels, ...r.labels], ms: a.ms + r.ms, n: a.n + r.n }), { name: 'all other steps', labels: [] as string[], ms: 0, n: 0 })
  return [...rows.slice(0, max), rest]
}

// Whole percentages of `total` that add up to 100 (largest remainder), for rows that add up to it.
export function shares(values: readonly number[], total: number): number[] {
  if (!(total > 0)) return values.map(() => 0)
  const raw = values.map((v) => (Math.max(0, v) / total) * 100)
  const out = raw.map(Math.floor)
  const target = Math.round(raw.reduce((a, b) => a + b, 0))
  const order = raw.map((r, i) => ({ i, f: r - Math.floor(r) })).sort((a, b) => b.f - a.f)
  for (let k = 0, left = target - out.reduce((a, b) => a + b, 0); left > 0 && order.length; k++, left--) out[order[k % order.length].i]++
  return out
}

// Cache hits: the share of what was sent in that came from the prompt cache.
export function cacheRate(u: Pick<JobUsage, 'input' | 'cacheRead' | 'cacheWrite'>): number | null {
  const all = u.input + u.cacheRead + u.cacheWrite
  return all > 0 ? u.cacheRead / all : null
}

export function addUsage(a: JobUsage, b: Partial<JobUsage>): JobUsage {
  return {
    input: a.input + (b.input ?? 0),
    output: a.output + (b.output ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    requests: a.requests + (b.requests ?? 0)
  }
}

// An API usage object (snake_case, from a message or a result) or modelUsage entries (camelCase).
export function usageOf(u: any): Omit<JobUsage, 'requests'> {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  return {
    input: n(u?.input_tokens ?? u?.inputTokens),
    output: n(u?.output_tokens ?? u?.outputTokens),
    cacheRead: n(u?.cache_read_input_tokens ?? u?.cacheReadInputTokens),
    cacheWrite: n(u?.cache_creation_input_tokens ?? u?.cacheCreationInputTokens)
  }
}

// ---- The recorder: one per app, fed by the hooks, the SDK's messages and Evani.App's own cards ----

export interface TimeBookDeps {
  now(): number
  enabled(): boolean // Settings > Where time goes; off: nothing new is recorded
  onClose(job: JobRecord): void // a job ended (its split is filled): store it
  onChange?(projectId: string): void
}

interface Live {
  job: JobRecord
  boundary: number // when the last thing ended: a model request starts from here
  lastAt: number
  requestAt?: number // Claude Code said it is sending a request ("requesting")
  msgs: Map<string, { span: Span; usage: Omit<JobUsage, 'requests'> }>
  current?: string // the model message streaming now
  compacting?: Span
  eng?: EngineState // set once an engine-neutral event came (engineTiming.ts)
}

// What the engine-neutral events have open: AI working inside a turn while no step is open.
interface EngineState {
  events: number
  turns: number
  turn: boolean
  model?: Span
  steps: Map<string, Span | null> // null: a step seen but timed elsewhere (the chat's own step hooks)
}

export interface TimeBook {
  messageSent(project: string): void
  turnStart(project: string, info?: { model?: string; effort?: string }): void
  turnEnd(project: string, how?: JobEnd): void
  runStart(project: string, run: string, info?: { worker?: string; effort?: string }): void
  runEnd(project: string, run: string, how?: JobEnd): void
  stepStart(project: string, run: string | null, toolUseId: string, tool: string, input?: unknown): void
  stepEnd(project: string, run: string | null, toolUseId: string, o?: { background?: boolean }): void
  waitStart(project: string, run: string | null, key: string, part: 'you' | 'app', label: string): void
  waitEnd(key: string): void
  endWaits(project: string, part: 'you' | 'app'): void
  // run: the message comes from a worker in a session of its own (its top-level messages are its
  // own, not the orchestrator's); left out, the run is found from parent_tool_use_id.
  sdkMessage(project: string, m: any, run?: string): void
  helperRun(project: string, kind: string, result: any, o?: { reviewer?: boolean; model?: string }): void
  // The AI a job runs on, when not Claude (run null: the orchestrator's turn). One with no adapter
  // (engineTiming.ts TIMED_ENGINES) is untimed from here.
  engine(project: string, run: string | null, engine: string, model?: string): void
  // One engine-neutral event for a running job (engineTiming.ts). steps false: its steps are timed by
  // the step hooks already (the OpenAI chat), so they only end and restart the AI's stretches here.
  engineEvent(project: string, run: string | null, ev: EngineEvent, o?: { steps?: boolean; engine?: string }): void
  open(project?: string): JobRecord[]
  // The running jobs as the screens show them: copies, with the model request in flight drawn as an
  // open span when nothing else is open. Memory only; saved records never get it.
  view(project?: string): JobRecord[]
  // Workers cut off by a restart, not picked back up yet: their time runs until `until`.
  waitingToResume(project?: string): { job: JobRecord; until: number }[]
  snapshot(): { alive: number; jobs: JobRecord[] }
  restore(snap: { alive?: number; jobs?: unknown[] } | null | undefined): void
  sweep(): void
}

const ORCH = 'orchestrator'

export const newEngineState = (): EngineState => ({ events: 0, turns: 0, turn: false, steps: new Map() })

// One engine-neutral event applied to a job at `at` (live: now; a saved log: its own timestamp).
// AI working runs inside a turn while no step is open; each stretch is one model request. Steps get
// their spans unless `recordSteps` is false (timed elsewhere). Pure apart from the job and state.
export function applyEngineEvent(job: JobRecord, st: EngineState, ev: EngineEvent, at: number, recordSteps = true): void {
  st.events++
  const openModel = () => {
    if (st.model || !st.turn || st.steps.size) return
    st.model = { p: 'model', s: at }
    job.spans.push(st.model)
  }
  const closeModel = () => {
    const m = st.model
    if (!m) return
    st.model = undefined
    m.e = Math.max(m.s, at)
    // A step asked for at once (no time between): no request to show.
    if (m.e > m.s) job.usage.requests++
    else job.spans.splice(job.spans.lastIndexOf(m), 1)
  }
  const countStep = (tool: string, input: unknown) => {
    if (recordSteps) job.spans.push({ p: stepPart(tool, input), s: at, e: at, l: toolLabel(tool, input) })
  }
  switch (ev.k) {
    case 'turn-start':
      if (st.turn) return
      // A worker's first turn: the time before it (its process starting) is start-up in Evani.App.
      if (!st.turns && job.kind === 'worker' && job.start < at && !job.spans.some((s) => s.p === 'model' || s.p === 'tool')) job.spans.push({ p: 'app', s: job.start, e: at, l: 'starting' })
      st.turns++
      st.turn = true
      openModel()
      return
    case 'step-start': {
      closeModel()
      if (st.steps.has(ev.id)) return
      if (!recordSteps) {
        st.steps.set(ev.id, null)
        return
      }
      const span: Span = { p: stepPart(ev.tool, ev.input), s: at, l: toolLabel(ev.tool, ev.input) }
      job.spans.push(span)
      st.steps.set(ev.id, span)
      return
    }
    case 'step-end': {
      const span = st.steps.get(ev.id)
      if (span === undefined) {
        // Seen only when done (Codex's file changes): counted, not timed.
        if (ev.tool) {
          closeModel()
          countStep(ev.tool, ev.input)
        }
      } else {
        st.steps.delete(ev.id)
        if (span) span.e = Math.max(span.s, at)
      }
      openModel()
      return
    }
    case 'step':
      closeModel()
      countStep(ev.tool, ev.input)
      openModel()
      return
    case 'turn-end':
      closeModel()
      for (const span of st.steps.values()) if (span && span.e === undefined) span.e = Math.max(span.s, at)
      st.steps.clear()
      st.turn = false
      if (ev.usage) job.usage = addUsage(job.usage, ev.usage)
      return
    case 'model':
      if (ev.model && !job.model) job.model = ev.model.slice(0, 80)
      return
  }
}

export function createTimeBook(d: TimeBookDeps): TimeBook {
  const live = new Map<string, Live>()
  const sent = new Map<string, number>() // project -> when your message went, before its turn began
  const toolRun = new Map<string, string>() // project + Agent tool_use_id -> the worker's agent id
  const steps = new Map<string, { key: string; span: Span }>() // project + tool_use_id
  const waits = new Map<string, { key: string; span: Span }>()
  // Workers running when Evani.App closed, waiting to be picked back up (restore).
  const resumable = new Map<string, { job: JobRecord; alive: number; restoredAt: number; gap?: Span }>()
  const keyOf = (project: string, run: string) => `${project}\u0000${run}`

  // A worker picked back up after a restart: the time in between isn't counted.
  const take = (key: string, now: number): Live | null => {
    const r = resumable.get(key)
    if (!r) return null
    resumable.delete(key)
    if (r.gap) r.gap.e = now
    else if (now > r.alive) r.job.spans.push({ p: 'gap', s: r.alive, e: now, l: 'Evani.App closed' })
    const l: Live = { job: r.job, boundary: now, lastAt: now, msgs: new Map() }
    live.set(key, l)
    for (const s of r.job.spans) if (s.e === undefined && s.l === 'paused') waits.set(`pause\u0000${r.job.project}\u0000${r.job.run}`, { key, span: s })
    return l
  }

  const changed = (project: string) => {
    try {
      d.onChange?.(project)
    } catch {
      // a listener's problem never stops the recording
    }
  }

  const coarsen = (job: JobRecord) => {
    // Rare: a very long job. Neighbouring finished spans of the same part and name a few seconds
    // apart become one, so the job stays a sensible size without changing its split much.
    if (job.spans.length <= MAX_SPANS) return
    const out: Span[] = []
    for (const s of job.spans) {
      const prev = out[out.length - 1]
      if (prev && prev.e !== undefined && s.e !== undefined && prev.p === s.p && prev.l === s.l && !prev.bg && !s.bg && s.s - prev.e < 5000) prev.e = Math.max(prev.e, s.e)
      else out.push(s)
    }
    job.spans = out.length > MAX_SPANS ? out.slice(out.length - MAX_SPANS) : out
  }

  const open = (project: string, run: string, kind: JobKind, start: number, info: { worker?: string; model?: string; effort?: string } = {}): Live => {
    const job: JobRecord = {
      v: 1,
      id: `${run}@${start.toString(36)}`,
      project,
      run,
      kind,
      ...(info.worker ? { worker: info.worker } : {}),
      ...(info.model ? { model: info.model } : {}),
      ...(info.effort ? { effort: info.effort } : {}),
      start,
      spans: [],
      usage: emptyUsage(),
      ttft: []
    }
    const l: Live = { job, boundary: start, lastAt: start, msgs: new Map() }
    live.set(keyOf(project, run), l)
    return l
  }

  // The live job of `run` (null: the orchestrator); a step from a job not seen starting opens one.
  const ensure = (project: string, run: string | null): Live => {
    const r = run || ORCH
    const now = d.now()
    const l = live.get(keyOf(project, r)) ?? take(keyOf(project, r), now)
    if (l) return l
    if (r === ORCH) return startTurn(project, now)
    return open(project, r, 'worker', now)
  }

  const startTurn = (project: string, now: number, info: { model?: string; effort?: string } = {}): Live => {
    const at = sent.get(project)
    sent.delete(project)
    // A message that never started a turn (a slash command) mustn't stretch the next one: 30 min at most.
    const start = at !== undefined && at <= now && now - at < RESUME_MS ? at : now
    const l = open(project, ORCH, 'orchestrator', start, info)
    if (start < now) l.job.spans.push({ p: 'app', s: start, e: now, l: 'starting' })
    l.boundary = now
    return l
  }

  const close = (key: string, how: JobEnd, at?: number) => {
    const l = live.get(key)
    if (!l) return
    live.delete(key)
    const end = Math.max(l.job.start, at ?? d.now())
    l.job.end = end
    l.job.how = how
    for (const s of l.job.spans) {
      if (s.e !== undefined) continue
      s.e = end
      if (s.p === 'you' || s.p === 'app') s.na = true
    }
    if (l.eng?.model && l.eng.model.e === end && l.eng.model.s < end) l.job.usage.requests++
    // Declared on another AI but nothing it did could be read: its time is unknown, not overhead.
    if (l.job.engine && l.job.engine !== 'claude' && !l.eng?.events && !l.job.spans.some((s) => s.p === 'model')) l.job.untimed = true
    for (const [k, v] of steps) if (v.key === key) steps.delete(k)
    for (const [k, v] of waits) if (v.key === key) waits.delete(k)
    l.job.split = splitJob(l.job, end)
    try {
      // Turned off meanwhile: nothing new is kept.
      if (d.enabled()) d.onClose(l.job)
    } catch {
      // storing failed: nothing else to do
    }
    changed(l.job.project)
  }

  const touch = (l: Live, now: number) => {
    l.lastAt = now
  }

  const useOf = (l: Live, id: string, u: Omit<JobUsage, 'requests'>) => {
    const m = l.msgs.get(id)
    if (!m) return
    // Streamed pieces of one reply repeat its usage, growing: count only what's new.
    const before = m.usage
    const next = {
      input: Math.max(before.input, u.input),
      output: Math.max(before.output, u.output),
      cacheRead: Math.max(before.cacheRead, u.cacheRead),
      cacheWrite: Math.max(before.cacheWrite, u.cacheWrite)
    }
    l.job.usage = addUsage(l.job.usage, {
      input: next.input - before.input,
      output: next.output - before.output,
      cacheRead: next.cacheRead - before.cacheRead,
      cacheWrite: next.cacheWrite - before.cacheWrite
    })
    m.usage = next
  }

  // A model reply seen for the first time: its span starts when the request went (or the last thing ended).
  const replyOf = (l: Live, id: string, now: number, ttft?: number): { span: Span } => {
    let m = l.msgs.get(id)
    if (m) return m
    // A new request means this agent's steps are all back: one with no end (refused by a hook before
    // it ran) ended when the last thing did.
    const key = keyOf(l.job.project, l.job.run)
    for (const [k, st] of steps) {
      if (st.key !== key || st.span.e !== undefined) continue
      st.span.e = Math.max(st.span.s, Math.min(now, l.boundary))
      steps.delete(k)
    }
    let s = l.requestAt ?? l.boundary
    if (typeof ttft === 'number' && ttft > 0 && Number.isFinite(ttft)) {
      s = Math.max(s, now - ttft)
      l.job.ttft.push(Math.round(ttft))
      if (l.job.ttft.length > MAX_TTFT) l.job.ttft.shift()
    } else if (l.requestAt !== undefined) {
      // Claude Code said when the request went: the first word came now.
      l.job.ttft.push(Math.max(0, now - l.requestAt))
      if (l.job.ttft.length > MAX_TTFT) l.job.ttft.shift()
    }
    l.requestAt = undefined
    const span: Span = { p: 'model', s: Math.min(s, now), e: now }
    l.job.spans.push(span)
    coarsen(l.job)
    m = { span, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    l.msgs.set(id, m)
    // Keep only the replies of the last few requests (their usage is counted already).
    if (l.msgs.size > 8) l.msgs.delete(l.msgs.keys().next().value!)
    l.job.usage.requests++
    l.current = id
    return m
  }

  const runOfMessage = (project: string, m: any): string | null => {
    const parent = typeof m?.parent_tool_use_id === 'string' && m.parent_tool_use_id ? m.parent_tool_use_id : null
    if (!parent) return ORCH
    return toolRun.get(`${project}\u0000${parent}`) ?? null
  }

  return {
    messageSent(project) {
      if (!d.enabled()) return
      if (live.has(keyOf(project, ORCH)) || sent.has(project)) return
      sent.set(project, d.now())
    },

    turnStart(project, info = {}) {
      if (!d.enabled()) return
      const now = d.now()
      const l = live.get(keyOf(project, ORCH))
      if (l) {
        // A message folded into the running turn: the same job.
        sent.delete(project)
        touch(l, now)
        return
      }
      startTurn(project, now, info)
      changed(project)
    },

    turnEnd(project, how = 'done') {
      sent.delete(project)
      close(keyOf(project, ORCH), how)
    },

    runStart(project, run, info = {}) {
      if (!d.enabled() || !run) return
      const now = d.now()
      const l = live.get(keyOf(project, run)) ?? take(keyOf(project, run), now)
      if (l) {
        // Resumed after a pause: the pause ends here, the job carries on.
        for (const [k, w] of waits) if (w.key === keyOf(project, run) && w.span.l === 'paused') {
          w.span.e = now
          waits.delete(k)
        }
        if (info.worker && !l.job.worker) l.job.worker = info.worker
        l.boundary = now
        touch(l, now)
      } else open(project, run, 'worker', now, info)
      changed(project)
    },

    runEnd(project, run, how = 'done') {
      if (!run) return
      close(keyOf(project, run), how)
    },

    stepStart(project, run, toolUseId, tool, input) {
      if (!d.enabled() || !toolUseId) return
      const l = ensure(project, run)
      const now = d.now()
      const span: Span = { p: stepPart(tool, input), s: now, l: toolLabel(tool, input) }
      l.job.spans.push(span)
      coarsen(l.job)
      steps.set(`${project}\u0000${toolUseId}`, { key: keyOf(project, l.job.run), span })
      l.current = undefined
      touch(l, now)
    },

    stepEnd(project, _run, toolUseId, o = {}) {
      const k = `${project}\u0000${toolUseId}`
      const st = steps.get(k)
      if (!st) return
      steps.delete(k)
      const now = d.now()
      st.span.e = now
      if (o.background) st.span.bg = true
      const l = live.get(st.key)
      if (l) {
        l.boundary = Math.max(l.boundary, now)
        touch(l, now)
      }
    },

    waitStart(project, run, key, part, label) {
      if (!d.enabled() || !key || waits.has(key)) return
      const l = ensure(project, run)
      const now = d.now()
      const span: Span = { p: part, s: now, l: label }
      l.job.spans.push(span)
      waits.set(key, { key: keyOf(project, l.job.run), span })
      touch(l, now)
      changed(project)
    },

    waitEnd(key) {
      const w = waits.get(key)
      if (!w) return
      waits.delete(key)
      const now = d.now()
      w.span.e = now
      const l = live.get(w.key)
      if (l) {
        l.boundary = Math.max(l.boundary, now)
        touch(l, now)
        changed(l.job.project)
      }
    },

    endWaits(project, part) {
      const now = d.now()
      for (const [k, w] of waits) {
        if (!w.key.startsWith(`${project}\u0000`) || w.span.p !== part) continue
        w.span.e = now
        w.span.na = true
        waits.delete(k)
      }
    },

    sdkMessage(project, m, own) {
      if (!d.enabled() || !m || typeof m !== 'object') return
      const now = d.now()
      if (own !== undefined) {
        // A worker's own session: only its own top-level messages (and never its task bookkeeping).
        if (!own || own === ORCH || m.parent_tool_use_id || (m.type === 'system' && m.subtype?.startsWith?.('task_'))) return
      } else if (m.type === 'system' && m.subtype === 'task_started' && m.tool_use_id && m.task_id) {
        toolRun.set(`${project}\u0000${m.tool_use_id}`, String(m.task_id))
        if (toolRun.size > 2000) toolRun.delete(toolRun.keys().next().value!)
        return
      }
      const run = own ?? runOfMessage(project, m)
      if (!run) return
      const l = live.get(keyOf(project, run))
      if (!l) return
      touch(l, now)
      if (m.type === 'system') {
        if (m.subtype === 'status') {
          if (m.status === 'requesting') l.requestAt = now
          if (m.status === 'compacting' && !l.compacting) {
            l.compacting = { p: 'other', s: now, l: 'tidying the conversation' }
            l.job.spans.push(l.compacting)
          } else if (m.status !== 'compacting' && l.compacting) {
            l.compacting.e = now
            l.compacting = undefined
            l.boundary = now
          }
        } else if (m.subtype === 'compact_boundary' && l.compacting) {
          l.compacting.e = now
          l.compacting = undefined
          l.boundary = now
        } else if (m.subtype === 'api_retry') {
          const wait = typeof m.retry_delay_ms === 'number' && m.retry_delay_ms > 0 ? m.retry_delay_ms : 0
          l.job.spans.push({ p: 'other', s: l.requestAt ?? l.boundary, e: now + wait, l: 'retry after an error' })
          l.requestAt = undefined
          l.boundary = now + wait
        }
        return
      }
      if (m.type === 'stream_event') {
        const ev = m.event
        if (ev?.type === 'message_start' && ev.message?.id) {
          const r = replyOf(l, String(ev.message.id), now, m.ttft_ms)
          r.span.e = now
          if (ev.message.model && !l.job.model) l.job.model = String(ev.message.model)
          useOf(l, String(ev.message.id), usageOf(ev.message.usage))
        } else if (l.current) {
          const r = l.msgs.get(l.current)
          if (r) {
            r.span.e = now
            if (ev?.type === 'message_delta' && ev.usage) useOf(l, l.current, { ...r.usage, ...pick(usageOf(ev.usage)) })
          }
        }
        l.boundary = Math.max(l.boundary, now)
        return
      }
      if (m.type === 'assistant' && m.message?.id) {
        const id = String(m.message.id)
        const r = replyOf(l, id, now)
        r.span.e = now
        if (m.message.model && !l.job.model && m.message.model !== '<synthetic>') l.job.model = String(m.message.model)
        useOf(l, id, usageOf(m.message.usage))
        l.boundary = Math.max(l.boundary, now)
        return
      }
      if (m.type === 'result' && run === ORCH) {
        if (typeof m.duration_api_ms === 'number' && m.duration_api_ms >= 0) l.job.apiMs = m.duration_api_ms
        // No replies seen (a very short turn): the result's own usage.
        if (!l.job.usage.requests && m.usage) l.job.usage = addUsage(l.job.usage, { ...usageOf(m.usage), requests: 1 })
      }
    },

    helperRun(project, kind, result, o = {}) {
      if (!d.enabled() || !result) return
      const now = d.now()
      const total = typeof result.duration_ms === 'number' && result.duration_ms > 0 ? result.duration_ms : 0
      const api = typeof result.duration_api_ms === 'number' && result.duration_api_ms > 0 ? Math.min(result.duration_api_ms, total || result.duration_api_ms) : 0
      const start = now - (total || api)
      let usage = emptyUsage()
      if (result.usage) usage = addUsage(usage, usageOf(result.usage))
      else if (result.modelUsage && typeof result.modelUsage === 'object') for (const u of Object.values(result.modelUsage)) usage = addUsage(usage, usageOf(u))
      usage.requests = typeof result.num_turns === 'number' && result.num_turns > 0 ? result.num_turns : 1
      // A Codex helper's answer says what it ran on (runModelCore.ts claudeShapedReply).
      const eng = result.evani_engine && typeof result.evani_engine === 'object' ? result.evani_engine : null
      const engine = typeof eng?.engine === 'string' && eng.engine !== 'claude' ? eng.engine.slice(0, 40) : undefined
      const model = o.model ?? (typeof eng?.model === 'string' && eng.model ? eng.model : undefined) ?? (result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage)[0] : undefined)
      if (engine && !result.usage && eng?.usage && typeof eng.usage === 'object') usage = addUsage(usage, { input: Math.max(0, (Number(eng.usage.input) || 0) - (Number(eng.usage.cached) || 0)), cacheRead: Number(eng.usage.cached) || 0, output: Number(eng.usage.output) || 0 })
      const slug = kind.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) || 'helper'
      const job: JobRecord = {
        v: 1,
        id: `${slug}@${start.toString(36)}`,
        project,
        run: slug,
        kind: o.reviewer ? 'reviewer' : 'helper',
        worker: kind.slice(0, 60),
        ...(model ? { model } : {}),
        start,
        end: now,
        how: result.is_error ? 'error' : 'done',
        // Claude Code says how long its model requests took in all, not when: shown at the end.
        spans: api ? [{ p: 'model', s: now - api, e: now }] : [],
        usage,
        ttft: typeof result.ttft_ms === 'number' && result.ttft_ms > 0 ? [Math.round(result.ttft_ms)] : [],
        ...(api ? { apiMs: api } : {}),
        ...(engine ? { engine } : {}),
        // Another AI that said nothing of its model time: unknown, not overhead.
        ...((engine && !api) || (engine && !engineTimed(engine)) ? { untimed: true as const } : {})
      }
      job.split = splitJob(job, now)
      try {
        d.onClose(job)
      } catch {
        // not stored
      }
      changed(project)
    },

    engine(project, run, engine, model) {
      if (!d.enabled() || !engine) return
      const l = live.get(keyOf(project, run || ORCH)) ?? take(keyOf(project, run || ORCH), d.now())
      if (!l) return
      const name = String(engine).toLowerCase().slice(0, 40)
      if (name !== 'claude') l.job.engine = name
      if (model && !l.job.model) l.job.model = String(model).slice(0, 80)
      if (!engineTimed(name)) l.job.untimed = true
      changed(project)
    },

    engineEvent(project, run, ev, o = {}) {
      if (!d.enabled() || !ev || typeof ev !== 'object') return
      const r = run || ORCH
      const now = d.now()
      let l = live.get(keyOf(project, r)) ?? take(keyOf(project, r), now)
      // The chat's turn starts here when its engine says so (your message's start-up counted as for Claude).
      if (!l && r === ORCH && ev.k === 'turn-start') l = startTurn(project, now)
      if (!l) return
      if (o.engine && o.engine !== 'claude' && !l.job.engine) l.job.engine = o.engine.slice(0, 40)
      applyEngineEvent(l.job, (l.eng ??= newEngineState()), ev, now, o.steps !== false)
      coarsen(l.job)
      l.boundary = Math.max(l.boundary, now)
      touch(l, now)
      if (ev.k === 'turn-start' || ev.k === 'turn-end') changed(project)
    },

    open(project) {
      return [...live.values()].map((l) => l.job).filter((j) => !project || j.project === project)
    },

    view(project) {
      const now = d.now()
      return [...live.values()]
        .filter((l) => !project || l.job.project === project)
        .map((l) => {
          const spans = l.job.spans.map((s) => ({ ...s }))
          // Nothing open: a model request is in flight (sent, first word not here yet, or between
          // replies). It runs from when the last thing ended until now, and has no end yet.
          // Not for another AI: its engine events open its AI stretches themselves (engineTiming.ts).
          const idle = !spans.some((s) => s.e === undefined) && !l.compacting && !l.eng && !l.job.engine
          const from = Math.max(l.job.start, l.requestAt ?? l.boundary)
          if (idle && from < now) spans.push({ p: 'model', s: from })
          return { ...l.job, spans }
        })
    },

    waitingToResume(project) {
      return [...resumable.values()].filter((r) => !project || r.job.project === project).map((r) => ({ job: r.job, until: r.alive }))
    },

    snapshot() {
      const now = d.now()
      // A worker still waiting to be picked up: the time since it was cut off isn't counted either.
      for (const r of resumable.values()) {
        if (!r.gap) {
          r.gap = { p: 'gap', s: r.alive, e: now, l: 'Evani.App closed' }
          r.job.spans.push(r.gap)
        } else r.gap.e = now
      }
      return { alive: now, jobs: [...[...live.values()].map((l) => l.job), ...[...resumable.values()].map((r) => r.job)] }
    },

    restore(snap) {
      if (!snap || !Array.isArray(snap.jobs)) return
      const now = d.now()
      const alive = typeof snap.alive === 'number' && snap.alive <= now ? snap.alive : now
      for (const raw of snap.jobs) {
        const job = cleanJob(raw)
        if (!job || job.end !== undefined) continue
        // Steps and replies running when Evani.App closed were cut off there.
        for (const s of job.spans) if (s.e === undefined && s.l !== 'paused') {
          s.e = Math.max(s.s, alive)
          if (s.p === 'you' || s.p === 'app') s.na = true
        }
        const key = keyOf(job.project, job.run)
        if (job.kind !== 'worker' || now - alive > STALE_MS || live.has(key) || resumable.has(key)) {
          // A turn doesn't outlive Evani.App (it's resumed as a new one); nor does a job gone quiet for a day.
          const l: Live = { job, boundary: alive, lastAt: alive, msgs: new Map() }
          live.set(`restore\u0000${job.id}`, l)
          close(`restore\u0000${job.id}`, 'cut-off', alive)
          continue
        }
        // A worker carries on if it's picked back up soon (runStart, or its next step): until then it
        // waits here, and the time Evani.App was closed isn't counted. Not picked up: cut off (sweep).
        resumable.set(key, { job, alive, restoredAt: now })
        changed(job.project)
      }
    },

    sweep() {
      const now = d.now()
      for (const [k, l] of [...live]) if (now - l.lastAt > STALE_MS) close(k, 'cut-off', l.lastAt)
      for (const [p, at] of [...sent]) if (now - at > STALE_MS) sent.delete(p)
      for (const [k, r] of [...resumable]) {
        if (now - r.restoredAt < RESUME_MS) continue
        resumable.delete(k)
        if (r.gap) r.job.spans.splice(r.job.spans.indexOf(r.gap), 1)
        const l: Live = { job: r.job, boundary: r.alive, lastAt: r.alive, msgs: new Map() }
        live.set(`restore\u0000${r.job.id}`, l)
        close(`restore\u0000${r.job.id}`, 'cut-off', r.alive)
      }
    }
  }
}

// message_delta's usage holds the output so far (and sometimes the input figures): keep what it has.
function pick(u: Omit<JobUsage, 'requests'>): Partial<Omit<JobUsage, 'requests'>> {
  const out: Partial<Omit<JobUsage, 'requests'>> = {}
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) if (u[k] > 0) out[k] = u[k]
  return out
}

// A stored job, checked (a damaged line or an older shape is dropped, never trusted).
export function cleanJob(raw: unknown): JobRecord | null {
  const j = raw as JobRecord
  if (!j || typeof j !== 'object' || j.v !== 1 || typeof j.id !== 'string' || typeof j.project !== 'string' || typeof j.run !== 'string') return null
  if (typeof j.start !== 'number' || !Number.isFinite(j.start)) return null
  if (!['orchestrator', 'worker', 'reviewer', 'helper'].includes(j.kind)) return null
  const spans = Array.isArray(j.spans) ? j.spans.filter((s) => s && typeof s.s === 'number' && typeof s.p === 'string' && s.p in RANK) : []
  const u = j.usage ?? emptyUsage()
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  const { engine, untimed, ...rest } = j
  return {
    ...rest,
    ...(typeof engine === 'string' && engine && engine !== 'claude' ? { engine: engine.slice(0, 40) } : {}),
    ...(untimed === true ? { untimed: true as const } : {}),
    spans,
    usage: { input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), requests: num(u.requests) },
    ttft: Array.isArray(j.ttft) ? j.ttft.filter((t) => typeof t === 'number' && t >= 0).slice(-MAX_TTFT) : []
  }
}

// A finished job recorded before its AI's events were read, recounted from that AI's own saved log
// (engineTiming.ts codexRolloutEvents): its events inside the job's time added to the spans it has,
// then split again. A copy; the saved record is never changed. Null when the log shows nothing of it.
export function recountJob(job: JobRecord, events: readonly EngineEvent[], o: { usage?: Partial<Omit<JobUsage, 'requests'>>; model?: string; engine?: string; steps?: boolean } = {}): JobRecord | null {
  if (job.end === undefined) return null
  const end = job.end
  const inside = events.filter((e) => e.k === 'model' || (typeof (e as { at?: number }).at === 'number' && (e as { at: number }).at >= job.start && (e as { at: number }).at <= end))
  if (!inside.some((e) => e.k === 'turn-start' || e.k === 'step-start')) return null
  const out: JobRecord = { ...job, spans: job.spans.map((s) => ({ ...s })), usage: { ...job.usage }, ttft: [...job.ttft] }
  const st = newEngineState()
  // A job that began inside a turn: the AI was already working when it started.
  if (inside[0] && inside[0].k !== 'turn-start' && inside[0].k !== 'model') applyEngineEvent(out, st, { k: 'turn-start' }, job.start, o.steps !== false)
  for (const e of inside) applyEngineEvent(out, st, e, (e as { at?: number }).at ?? job.start, o.steps !== false)
  if (st.turn) applyEngineEvent(out, st, { k: 'turn-end' }, end, o.steps !== false)
  if (o.usage) out.usage = addUsage(out.usage, o.usage)
  if (o.model && !out.model) out.model = o.model.slice(0, 80)
  if (o.engine && o.engine !== 'claude') out.engine = o.engine.slice(0, 40)
  delete out.untimed
  out.split = splitJob(out, end)
  return out
}

export function summaryOf(job: JobRecord): JobSummary {
  const { spans, ...rest } = job
  return { ...rest, split: job.split ?? splitJob(job, job.end ?? job.start) }
}

// One project's finished jobs, by run, for the line on each thread: each run's splits in one list (added to in
// place), and the orchestrator's latest turn by itself (its line is that turn only, so its earlier turns are never
// listed or added up). Linear in the jobs: this is asked for on every switch to a project, every few seconds while
// its Threads are shown, and a busy project has ten thousand jobs, thousands of them orchestrator turns (rebuilding
// a run's list for every job took 65-110 ms of the main process each time, 810 ms at worst: the owner's health log,
// 18 Nov 2026).
export function runSplits(jobs: readonly JobSummary[], projectId: string, splitOf: (job: JobSummary) => Split = (j) => j.split): { byRun: Map<string, Split[]>; lastTurn: JobSummary | undefined } {
  const byRun = new Map<string, Split[]>()
  let lastTurn: JobSummary | undefined
  for (const j of jobs) {
    if (j.project !== projectId) continue
    if (j.run === 'orchestrator') {
      lastTurn = j
      continue
    }
    const split = splitOf(j)
    const list = byRun.get(j.run)
    if (list) list.push(split)
    else byRun.set(j.run, [split])
  }
  return { byRun, lastTurn }
}

// ---- The 7/30-day page and the baseline report ----

export interface ToolRow {
  label: string
  ms: number
  n: number
}

export interface TtftRow {
  model: string
  effort: string
  avg: number
  median: number
  n: number
}

export interface Sink {
  key: string // 'model' | 'you' | 'app' | 'other' | 'tool:<label>' | 'wait:<label>'
  label: string // plain words
  ms: number
}

export interface TimeReport {
  from: number
  to: number
  jobs: number
  split: Split
  byKind: Record<JobKind, { jobs: number; ms: number }>
  tools: ToolRow[] // slowest tools: most time in all
  ttft: TtftRow[]
  cache: { input: number; cacheRead: number; cacheWrite: number; rate: number | null }
  waits: { label: string; part: 'you' | 'app'; ms: number }[]
  projects: { project: string; jobs: number; ms: number; split: PartTimes }[]
  sinks: Sink[]
  days: { start: number; split: PartTimes }[]
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = xs.slice().sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// Plain names for the waits ("permission card" stays as it is).
const WAIT_NAMES: Record<string, string> = {
  starting: 'starting up',
  paused: 'paused',
  'request_review': 'QQloop review',
  'vibedeck: request_review': 'QQloop review',
  'vibedeck: request_device': 'waiting for a test device',
  'vibedeck: ask_user': 'your answer to a question',
  'vibedeck: key_get': 'a key card',
  AskUserQuestion: 'your answer to a question',
  ExitPlanMode: 'a plan to approve',
  // A heavy step's turn in the computer queue (src/main/computerQueue.ts): other helpers' tests or builds ran first.
  'computer queue': 'waiting for the computer',
  'agent inbox': 'waiting for an agent message',
  'agent reply': 'waiting for an agent reply'
}
export const waitName = (label: string): string => WAIT_NAMES[label] ?? label

const startOfDay = (t: number): number => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// The page's figures for the jobs that ended in [from, to) (one project, or all of them).
export function timeReport(jobs: readonly JobSummary[], o: { from: number; to: number; project?: string; topTools?: number }): TimeReport {
  const mine = jobs.filter((j) => (j.end ?? j.start) >= o.from && (j.end ?? j.start) < o.to && (!o.project || j.project === o.project))
  const split = addSplits(mine.map((j) => j.split))
  const byKind: TimeReport['byKind'] = { orchestrator: { jobs: 0, ms: 0 }, worker: { jobs: 0, ms: 0 }, reviewer: { jobs: 0, ms: 0 }, helper: { jobs: 0, ms: 0 } }
  let usage = emptyUsage()
  const ttftBy = new Map<string, { model: string; effort: string; xs: number[] }>()
  const projects = new Map<string, { jobs: number; splits: Split[] }>()
  const days = new Map<number, Split[]>()
  for (const j of mine) {
    byKind[j.kind].jobs++
    byKind[j.kind].ms += j.split.total
    usage = addUsage(usage, j.usage)
    if (j.ttft.length) {
      const model = j.model ?? 'unknown'
      const effort = j.effort ?? ''
      const k = `${model}\u0000${effort}`
      const row = ttftBy.get(k) ?? { model, effort, xs: [] }
      row.xs.push(...j.ttft)
      ttftBy.set(k, row)
    }
    const p = projects.get(j.project) ?? { jobs: 0, splits: [] }
    p.jobs++
    p.splits.push(j.split)
    projects.set(j.project, p)
    const day = startOfDay(j.end ?? j.start)
    days.set(day, [...(days.get(day) ?? []), j.split])
  }
  const tools = Object.entries(split.byTool)
    .map(([label, t]) => ({ label, ms: t.ms, n: t.n }))
    .filter((t) => t.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, o.topTools ?? 10)
  const waitPart = (label: string): 'you' | 'app' => (/permission|ask_user|key_get|AskUserQuestion|ExitPlanMode|key card|question/.test(label) ? 'you' : 'app')
  const waits = Object.entries(split.byWait)
    .map(([label, ms]) => ({ label: waitName(label), part: waitPart(label), ms }))
    .sort((a, b) => b.ms - a.ms)
  const sinks: Sink[] = [
    { key: 'model', label: 'AI working (thinking and writing)', ms: split.model },
    // Each plain name once (Bash and PowerShell steps of no known kind are both "other commands").
    ...toolRows(Object.fromEntries(tools.map((t) => [t.label, { ms: t.ms, n: t.n }])), Infinity).map((t) => ({ key: `tool:${t.labels[0]}`, label: t.name, ms: t.ms })),
    ...waits.map((w) => ({ key: `wait:${w.label}`, label: `${w.part === 'you' ? 'waiting on you' : 'waiting in Evani.App'}: ${w.label}`, ms: w.ms })),
    { key: 'waiting', label: 'waiting with nothing running (a step left running in the background, a message)', ms: waitedOf(split) },
    { key: 'other', label: 'overhead between steps', ms: split.other - waitedOf(split) }
  ]
    .filter((s) => s.ms > 0)
    .sort((a, b) => b.ms - a.ms)
  const parts = (s: Split): PartTimes => ({ total: s.total, model: s.model, tools: s.tools, you: s.you, app: s.app, workers: s.workers, other: s.other, ...(s.untimed ? { untimed: s.untimed } : {}), ...(s.waited ? { waited: s.waited } : {}) })
  return {
    from: o.from,
    to: o.to,
    jobs: mine.length,
    split,
    byKind,
    tools,
    ttft: [...ttftBy.values()]
      .map((r) => ({ model: r.model, effort: r.effort, avg: Math.round(r.xs.reduce((a, b) => a + b, 0) / r.xs.length), median: Math.round(median(r.xs)), n: r.xs.length }))
      .sort((a, b) => b.n - a.n),
    cache: { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, rate: cacheRate(usage) },
    waits,
    projects: [...projects.entries()].map(([project, p]) => ({ project, jobs: p.jobs, ms: addSplits(p.splits).total, split: parts(addSplits(p.splits)) })).sort((a, b) => b.ms - a.ms),
    sinks,
    days: [...days.entries()].sort((a, b) => a[0] - b[0]).map(([start, xs]) => ({ start, split: parts(addSplits(xs)) }))
  }
}

// A first idea for each kind of time sink, for the baseline report (Chris decides; nothing is applied).
// share: the part of that time the fix could plausibly save (a rough, stated guess).
export function fixIdea(sink: Sink): { fix: string; share: number } {
  const k = sink.key
  if (/\(tests\)$/.test(k)) return { fix: 'While working, run only the tests for what changed (one file or one package); run the whole suite once at the end. A test-impact map (changed file -> test files) makes that automatic.', share: 0.5 }
  if (/\(build\)$/.test(k)) return { fix: 'Make builds and type checks incremental (tsc --incremental with a kept build info file, cargo with a shared target folder), and type-check only the touched part while working.', share: 0.4 }
  if (/\(install\)$/.test(k)) return { fix: 'Keep a warm package cache and skip installs when the lockfile has not changed.', share: 0.6 }
  if (/^tool:(Bash|PowerShell)$/.test(k)) return { fix: 'Shell steps: move slow ones to the background and use Grep, Glob and Read for reading and searching (each shell call costs 3-5 s to start).', share: 0.3 }
  if (/^tool:(WebFetch|WebSearch)$/.test(k)) return { fix: 'Web lookups: search once in a batch, cache pages already read in this project, and prefer standard search mode.', share: 0.3 }
  if (/^tool:/.test(k)) return { fix: 'Look at why this tool is slow (time per call against calls made) and whether fewer, larger calls would do.', share: 0.25 }
  if (/permission|key card/.test(k)) return { fix: 'Fewer permission cards: let common safe steps through (a per-project allow list), and group several asks into one card.', share: 0.5 }
  if (/question/.test(k)) return { fix: 'Ask fewer, better questions: decide reversible choices and report them, and let questions wait (wait: false) while other work carries on.', share: 0.4 }
  if (/QQloop review/.test(k)) return { fix: 'Start the QQloop review earlier on finished parts (partial reviews) so the builder keeps working while it reads; give the reviewer a narrower scope.', share: 0.4 }
  if (/starting up/.test(k)) return { fix: 'Keep orchestrator sessions warm between messages, and start them as soon as a project is opened.', share: 0.6 }
  if (/paused/.test(k)) return { fix: 'Shorter pauses: resume jobs as soon as the reason clears (usage reset, update done), and pause only the jobs that must.', share: 0.3 }
  if (/test device/.test(k)) return { fix: 'A second test device or emulator, or shorter device holds (release as soon as the device step is done).', share: 0.5 }
  if (k === 'model') return { fix: 'AI working time: give routine work to faster workers (Sonnet or Haiku at lower effort), keep prompts and context short, and keep the prompt cache warm so each turn re-reads less.', share: 0.2 }
  if (k === 'other') return { fix: 'Overhead between steps: look at hooks and conversation tidying (compaction); fewer, larger steps leave less in-between time.', share: 0.3 }
  return { fix: 'Look into why this takes long.', share: 0.2 }
}

// The baseline report (Markdown): the top places time goes, each with a first fix idea and what it could save.
export function baselineMarkdown(r: TimeReport, o: { title: string; projectName?: (id: string) => string; made: number }): string {
  const name = o.projectName ?? ((id: string) => id)
  const d = (t: number) => {
    const x = new Date(t)
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
  }
  const pc = (ms: number) => (r.split.total ? `${Math.round((ms / r.split.total) * 100)}%` : '0%')
  const lines: string[] = []
  lines.push(`# ${o.title}`, '')
  lines.push(`Made ${d(o.made)} ${new Date(o.made).toTimeString().slice(0, 5)} from Evani.App's "Where time goes" records, ${d(r.from)} to ${d(r.to - 1)}. Numbers only: no message content, prompts, commands or file paths are recorded.`, '')
  lines.push(`## In short`, '')
  lines.push(`${r.jobs} jobs, ${durationText(r.split.total)} of job time in all (orchestrator turns ${r.byKind.orchestrator.jobs}, workers ${r.byKind.worker.jobs}, reviews ${r.byKind.reviewer.jobs}, helpers ${r.byKind.helper.jobs}). Jobs run side by side, so this is more than the clock time that passed.`, '')
  lines.push('| Part | Time | Share |', '|---|---|---|')
  for (const k of PARTS) if (r.split[k] > 0 || k !== 'workers') lines.push(`| ${k === 'model' ? 'AI working' : PART_NAMES[k]} | ${durationText(r.split[k])} | ${pc(r.split[k])} |`)
  lines.push('')
  const rate = r.cache.rate
  lines.push(`Cache hits: ${rate === null ? 'no model requests recorded' : `${Math.round(rate * 100)}% of what was sent to the model came from the prompt cache`}.`, '')
  lines.push('## Top 3 places we lose time', '')
  const top = r.sinks.slice(0, 3)
  if (!top.length) lines.push('Nothing recorded yet.', '')
  top.forEach((s, i) => {
    const idea = fixIdea(s)
    lines.push(`${i + 1}. **${s.label}**: ${durationText(s.ms)} (${pc(s.ms)} of job time).`)
    lines.push(`   - Fix to try: ${idea.fix}`)
    lines.push(`   - Could save about ${durationText(s.ms * idea.share)} over this period (a rough guess: ${Math.round(idea.share * 100)}% of it).`)
  })
  lines.push('', 'Nothing has been changed: Chris decides which fixes to make.', '')
  lines.push('## Slowest tools', '', '| Tool | Time in all | Calls | Average |', '|---|---|---|---|')
  for (const t of r.tools) lines.push(`| ${t.label} | ${durationText(t.ms)} | ${t.n} | ${durationText(t.n ? t.ms / t.n : 0)} |`)
  lines.push('', '## Time to the first word, per model and effort', '', '| Model | Effort | Average | Median | Requests |', '|---|---|---|---|---|')
  for (const t of r.ttft) lines.push(`| ${t.model} | ${t.effort || '-'} | ${(t.avg / 1000).toFixed(1)} s | ${(t.median / 1000).toFixed(1)} s | ${t.n} |`)
  lines.push('', '## Waiting', '', '| What | Whose | Time |', '|---|---|---|')
  for (const w of r.waits) lines.push(`| ${w.label} | ${w.part === 'you' ? 'you' : 'Evani.App'} | ${durationText(w.ms)} |`)
  lines.push('', '## By project', '', '| Project | Jobs | Time |', '|---|---|---|')
  for (const p of r.projects) lines.push(`| ${name(p.project)} | ${p.jobs} | ${durationText(p.ms)} |`)
  lines.push('')
  return lines.join('\n')
}
