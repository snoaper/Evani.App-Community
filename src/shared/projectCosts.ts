// Project Cost Tracker: what a project's agents have cost, worked out from token
// counts. Pure functions only (no Electron, no files), so tests and the
// main-process wiring (src/main/projectCostsCore.ts) share them.
//
// A project's ledger holds one row per API response (de-duplicated by message
// id) with its four token kinds. Costs are NOT stored: they are worked out when
// the report is built, from the one price table in usageCost.ts (PRICES), so
// editing a price corrects the whole history. The figures are an estimate of
// the equivalent pay-as-you-go API cost, not a bill.

import { costOf, emptyCounts, priceFor, cloudTokenPriceFor, type TokenCounts } from './usageCost'

export const COST_LEDGER_VERSION = 1
export const TOP_THREADS = 10
export const CHART_DAYS = 30

// Where a row's tokens came from. Kept as a short string and resolved to a
// plain label when the report is built:
//   o:<session>             a conversation's own transcript (the orchestrator, or a chat)
//   w:<session>:<agent>     a worker's transcript (<session>/subagents/agent-<agent>.jsonl)
//   x:<session>             an old-format worker line inside its parent's transcript
//   h:<kind>                a helper call that reports its usage but leaves no transcript
export type Source = string

// One API response: [id, time, model index, source index, fast (0/1), input, output, cacheWrite5m, cacheWrite1h, cacheRead].
export type Row = [string, number, number, number, number, number, number, number, number, number]

export interface CostLedger {
  v: 1
  projectId: string
  startedAt: number // when Evani.App began tracking this project
  firstMessage: number | null // the earliest message in the ledger (older than startedAt when past usage was read in)
  models: string[]
  sources: Source[]
  rows: Row[]
  // Where reading stopped in each transcript: path -> [bytes read, inside a too-long line].
  files: Record<string, [number, number]>
  // Sessions that started workers: they are the orchestrator's conversations.
  orchestrators: string[]
  // What Evani.App knew about each worker when it ran (agent id -> [worker type, task]), kept for good.
  agents: Record<string, [string, string]>
  // App Studio design-edit conversations (session id).
  studio: string[]
  // Workers of a thread carried on by fresh workers (src/shared/threadChain.ts): agent id ->
  // the thread's first worker's id. Kept for good, like `agents`.
  threads?: Record<string, string>
}

export function emptyLedger(projectId: string, now: number): CostLedger {
  return { v: 1, projectId, startedAt: now, firstMessage: null, models: [], sources: [], rows: [], files: {}, orchestrators: [], agents: {}, studio: [] }
}

const KINDS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'] as const

// The ledger plus lookups for adding messages quickly. Rebuild it from a
// ledger with `indexOf`; the ledger itself is what gets saved.
export interface LedgerIndex {
  ledger: CostLedger
  byId: Map<string, number> // message id -> row number
  modelIndex: Map<string, number>
  sourceIndex: Map<string, number>
}

export function indexLedger(ledger: CostLedger): LedgerIndex {
  const byId = new Map<string, number>()
  ledger.rows.forEach((r, i) => byId.set(r[0], i))
  return {
    ledger,
    byId,
    modelIndex: new Map(ledger.models.map((m, i) => [m, i])),
    sourceIndex: new Map(ledger.sources.map((s, i) => [s, i]))
  }
}

function intern(list: string[], map: Map<string, number>, value: string): number {
  let i = map.get(value)
  if (i == null) {
    i = list.push(value) - 1
    map.set(value, i)
  }
  return i
}

export interface UsageInput extends TokenCounts {
  id: string
  model: string
  time: number
  fast: boolean
}

// Add one API response. Returns true if the ledger changed. A message seen
// before (the same id on another streaming line, or again in a resumed or
// forked conversation) only counts for whatever it has grown by: the largest of
// each token kind wins, so a re-scan never double counts.
export function addUsage(idx: LedgerIndex, msg: UsageInput, source: Source): boolean {
  if (!msg.id || !msg.time || !msg.model) return false
  const { ledger } = idx
  const at = idx.byId.get(msg.id)
  if (at != null) {
    const row = ledger.rows[at]
    let grew = false
    KINDS.forEach((k, j) => {
      if (msg[k] > (row[5 + j] as number)) {
        ;(row as unknown as number[])[5 + j] = msg[k]
        grew = true
      }
    })
    return grew
  }
  const row: Row = [
    msg.id,
    msg.time,
    intern(ledger.models, idx.modelIndex, msg.model),
    intern(ledger.sources, idx.sourceIndex, source),
    msg.fast ? 1 : 0,
    msg.input,
    msg.output,
    msg.cacheWrite5m,
    msg.cacheWrite1h,
    msg.cacheRead
  ]
  idx.byId.set(msg.id, ledger.rows.length)
  ledger.rows.push(row)
  if (ledger.firstMessage == null || msg.time < ledger.firstMessage) ledger.firstMessage = msg.time
  return true
}

// ---- Source naming ----

// What a transcript file is, from its path under the projects folder:
// <slug>/<session>.jsonl, or <slug>/<session>/subagents/agent-<id>.jsonl.
export function sourceOfFile(relPath: string, sidechain: boolean): Source | null {
  const parts = relPath.split(/[\\/]/).filter(Boolean)
  if (parts.length < 2) return null
  const rest = parts.slice(1)
  const sub = rest.lastIndexOf('subagents')
  if (sub > 0) {
    const agent = /^agent-(.+)\.jsonl$/.exec(rest[rest.length - 1] ?? '')
    return `w:${rest[sub - 1]}:${agent ? agent[1] : rest[rest.length - 1]}`
  }
  const base = rest[rest.length - 1] ?? ''
  if (!base.endsWith('.jsonl')) return null
  // An old-style worker line lives in its parent's file.
  const session = base.slice(0, -'.jsonl'.length)
  return sidechain ? `x:${session}` : `o:${session}`
}

// "Opus 5.5", "Sonnet 5.5", "Haiku 4.5", "Fable 5.1"... from a model id.
export function modelLabel(id: string): string {
  const m = /(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/i.exec(id)
  if (m) {
    const name = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()
    return `${name} ${m[2]}${m[3] && m[3].length < 3 ? '.' + m[3] : ''}`
  }
  const old = /claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)/i.exec(id)
  if (old) return `${old[3][0].toUpperCase()}${old[3].slice(1).toLowerCase()} ${old[1]}${old[2] ? '.' + old[2] : ''}`
  return id || 'Unknown model'
}

// ---- The report ----

export interface Figures {
  cost: number
  tokens: number
  messages: number
}

export interface DayFigures extends Figures {
  day: string // YYYY-MM-DD, local time
  start: number // local midnight, ms
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface Share {
  key: string
  label: string
  cost: number
  share: number // 0-1 of the total
  tokens: number
  messages: number
}

export interface TopThread extends Share {
  who: string
  last: number // when it last spent anything
  // A thread carried on by fresh workers: each worker's part, oldest first ("By who" keeps them apart).
  segments?: { who: string; cost: number }[]
}

export interface CacheFigures {
  inputTokens: number // everything sent in: uncached + cache writes + cache reads
  readTokens: number
  readShare: number // 0-1 of input served from the cache
  cost: number // what it cost
  noCacheCost: number // the same tokens with no caching at all
  saving: number // noCacheCost - cost (negative if cache writes were never read back)
}

export interface CostReport {
  projectId: string
  startedAt: number
  firstMessage: number | null
  kind: 'backfill' | 'tracking' // past usage was read in from transcripts, or tracking starts at startedAt
  from: number // the date the figures start from
  total: Figures & { input: number; output: number; cacheRead: number; cacheWrite: number }
  today: Figures
  last7: Figures
  last30: Figures
  days: DayFigures[] // the last CHART_DAYS days, oldest first, none skipped
  models: Share[]
  who: Share[]
  top: TopThread[]
  cache: CacheFigures
  notes: string[]
  generatedAt: number
}

// Names Evani.App knows (set by the main process from its activity records).
export interface CostNames {
  agents: Record<string, [string, string]> // agent id -> [worker type, task]
  orchestrators: string[]
  studio: string[]
  currentOrchestrator?: string
  threads?: Record<string, string> // agent id -> its thread's first worker (threads with more than one worker)
}

export const dayKey = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const startOfDay = (t: number): number => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
const addDays = (t: number, n: number): number => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime()
}

const rowCounts = (r: Row): TokenCounts => ({ input: r[5], output: r[6], cacheWrite5m: r[7], cacheWrite1h: r[8], cacheRead: r[9] })
const rowTokens = (r: Row) => r[5] + r[6] + r[7] + r[8] + r[9]

// What one row costs now (prices are read from the price table every time).
export function rowCost(ledger: CostLedger, r: Row): number {
  return costOf(ledger.models[r[2]] ?? '', rowCounts(r), r[4] === 1)
}

// The same tokens, if nothing had been cached: all input at the plain input price.
function noCacheCostOf(model: string, c: TokenCounts, fast: boolean): number {
  const p = priceFor(model)
  const input = c.input + c.cacheWrite5m + c.cacheWrite1h + c.cacheRead
  return ((input * p.input + c.output * p.output) / 1e6) * (fast && !cloudTokenPriceFor(model) ? 2 : 1)
}

interface Who {
  key: string
  label: string
}

function whoOf(kind: string, a: string, b: string, names: CostNames, studio: Set<string>, orchestrators: Set<string>): Who {
  if (kind === 'h') return { key: `h:${a}`, label: 'Helper calls (next steps, prompt engineer…)' }
  if (kind === 'w') {
    const worker = names.agents[b]?.[0]
    return worker ? { key: `w:${worker}`, label: `Worker ${worker}` } : { key: 'w:?', label: 'Workers (type unknown)' }
  }
  if (kind === 'x') return { key: 'w:?', label: 'Workers (type unknown)' }
  // o:<session>
  if (studio.has(a)) return { key: 'studio', label: 'App Studio' }
  if (orchestrators.has(a) || names.currentOrchestrator === a) return { key: 'orchestrator', label: 'Orchestrator' }
  return { key: 'other', label: 'Other chats and helpers' }
}

export function buildCostReport(ledger: CostLedger, names: CostNames, now: number): CostReport {
  const steps = costReportSteps(ledger, names, now)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export function* costReportSteps(ledger: CostLedger, names: CostNames, now: number): Generator<void, CostReport, void> {
  const todayStart = startOfDay(now)
  const cut7 = addDays(todayStart, -6)
  const cut30 = addDays(todayStart, -29)
  const none = (): Figures => ({ cost: 0, tokens: 0, messages: 0 })
  const total = { ...none(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const today = none()
  const last7 = none()
  const last30 = none()
  const dayMap = new Map<string, DayFigures>()
  const studio = new Set(names.studio)
  const orchestrators = new Set(names.orchestrators)
  const { firstMessage } = ledger
  const rowCount = ledger.rows.length
  const models = new Map<string, Share>()
  const who = new Map<string, Share>()
  const threads = new Map<string, TopThread>()
  // Threads carried on by fresh workers: each worker's part (thread key -> agent id -> part).
  const parts = new Map<string, Map<string, { who: string; cost: number; first: number }>>()
  let cacheCost = 0
  let noCache = 0
  let readTokens = 0
  let inputTokens = 0

  const bump = (f: Figures, cost: number, tokens: number) => {
    f.cost += cost
    f.tokens += tokens
    f.messages++
  }
  const share = (map: Map<string, Share>, key: string, label: string, cost: number, tokens: number) => {
    let s = map.get(key)
    if (!s) map.set(key, (s = { key, label, cost: 0, share: 0, tokens: 0, messages: 0 }))
    s.cost += cost
    s.tokens += tokens
    s.messages++
  }

  for (let at = 0; at < rowCount; at++) {
    const r = ledger.rows[at]
    const model = ledger.models[r[2]] ?? ''
    const source = ledger.sources[r[3]] ?? ''
    const counts = rowCounts(r)
    const cost = costOf(model, counts, r[4] === 1)
    const tokens = rowTokens(r)
    const t = r[1]
    bump(total, cost, tokens)
    total.input += r[5]
    total.output += r[6]
    total.cacheWrite += r[7] + r[8]
    total.cacheRead += r[9]
    if (t >= todayStart) bump(today, cost, tokens)
    if (t >= cut7) bump(last7, cost, tokens)
    if (t >= cut30) bump(last30, cost, tokens)

    if (t >= cut30) {
      const key = dayKey(t)
      let d = dayMap.get(key)
      if (!d) dayMap.set(key, (d = { day: key, start: startOfDay(t), cost: 0, tokens: 0, messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))
      bump(d, cost, tokens)
      d.input += r[5]
      d.output += r[6]
      d.cacheWrite += r[7] + r[8]
      d.cacheRead += r[9]
    }

    share(models, model, models.get(model)?.label ?? modelLabel(model), cost, tokens)
    const [kind, a, b] = source.split(':')
    const w = whoOf(kind, a, b, names, studio, orchestrators)
    share(who, w.key, w.label, cost, tokens)

    // The task or conversation this belongs to.
    let tkey = source
    let title: string
    if (kind === 'w') {
      const known = names.agents[b]
      title = known?.[1] || `Worker ${b.slice(0, 8)}`
      // One thread, several workers: one entry, named after its first worker's task.
      const root = names.threads?.[b]
      if (root) {
        tkey = `t:${root}`
        title = names.agents[root]?.[1] || title
        let byAgent = parts.get(tkey)
        if (!byAgent) parts.set(tkey, (byAgent = new Map()))
        let part = byAgent.get(b)
        if (!part) byAgent.set(b, (part = { who: known?.[0] || 'worker', cost: 0, first: t }))
        part.cost += cost
        if (t < part.first) part.first = t
      }
    } else if (kind === 'x') {
      tkey = `o:${a}`
      title = 'Orchestrator conversation (older worker lines)'
    } else if (kind === 'h') {
      title = `Helper calls: ${a}`
    } else if (studio.has(a)) {
      title = 'App Studio design edit'
    } else {
      title = w.key === 'orchestrator' ? 'Orchestrator conversation' : 'Chat or helper conversation'
    }
    let th = threads.get(tkey)
    if (!th) threads.set(tkey, (th = { key: tkey, label: title, who: w.label, cost: 0, share: 0, tokens: 0, messages: 0, last: 0 }))
    th.cost += cost
    th.tokens += tokens
    th.messages++
    if (t > th.last) th.last = t

    cacheCost += cost
    noCache += noCacheCostOf(model, counts, r[4] === 1)
    inputTokens += r[5] + r[7] + r[8] + r[9]
    readTokens += r[9]
    if (at % 64 === 63) yield
  }

  for (const [key, byAgent] of parts) {
    const th = threads.get(key)!
    const segments = [...byAgent.values()].sort((x, y) => x.first - y.first)
    th.segments = segments.map(({ who, cost }) => ({ who, cost }))
    if (segments.length > 1) th.who = `${segments.length} workers`
    yield
  }

  const withShares = <T extends Share>(list: T[]): T[] => {
    for (const s of list) s.share = total.cost > 0 ? s.cost / total.cost : 0
    return list.sort((a, b) => b.cost - a.cost)
  }

  // Take only the first TOP_THREADS, keeping ties in ledger order as the stable sort did.
  const top: TopThread[] = []
  let considered = 0
  for (const thread of threads.values()) {
    const before = top.findIndex((other) => other.cost < thread.cost)
    if (before >= 0) top.splice(before, 0, thread)
    else if (top.length < TOP_THREADS) top.push(thread)
    if (top.length > TOP_THREADS) top.pop()
    if (++considered % 64 === 0) yield
  }
  for (const thread of top) thread.share = total.cost > 0 ? thread.cost / total.cost : 0

  // The chart: the last CHART_DAYS days, none skipped, but no earlier than the first day with data.
  const first = firstMessage != null ? startOfDay(firstMessage) : todayStart
  const chartFrom = Math.max(cut30, first)
  const days: DayFigures[] = []
  for (let s = chartFrom; s <= todayStart; s = addDays(s, 1)) {
    const key = dayKey(s)
    days.push(dayMap.get(key) ?? { day: key, start: s, cost: 0, tokens: 0, messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  }

  const backfill = firstMessage != null && firstMessage < ledger.startedAt - 60 * 1000
  const notes = [
    'EVANI AI (the voice assistant) and other providers\' models (for example GPT) are not included: their usage is not reported to a project.',
    'Messages in a conversation Claude Code has already deleted from disk before Evani.App first read it are not counted.'
  ]
  return {
    projectId: ledger.projectId,
    startedAt: ledger.startedAt,
    firstMessage,
    kind: backfill ? 'backfill' : 'tracking',
    from: backfill ? firstMessage : ledger.startedAt,
    total,
    today,
    last7,
    last30,
    days,
    models: withShares([...models.values()]),
    who: withShares([...who.values()]),
    top,
    cache: {
      inputTokens,
      readTokens,
      readShare: inputTokens > 0 ? readTokens / inputTokens : 0,
      cost: cacheCost,
      noCacheCost: noCache,
      saving: noCache - cacheCost
    },
    notes,
    generatedAt: now
  }
}

// ---- Saving ----

// Costs are never saved (see the top), so the file is rows, offsets and names.
// Compact enough for tens of thousands of messages.
export function serializeLedger(ledger: CostLedger): string {
  return JSON.stringify(ledger)
}

export function parseLedger(text: string, projectId: string): CostLedger | null {
  try {
    const o = JSON.parse(text)
    if (o?.v !== 1 || o.projectId !== projectId || !Array.isArray(o.rows) || !Array.isArray(o.models) || !Array.isArray(o.sources)) return null
    return {
      v: 1,
      projectId,
      startedAt: Number(o.startedAt) || Date.now(),
      firstMessage: typeof o.firstMessage === 'number' ? o.firstMessage : null,
      models: o.models,
      sources: o.sources,
      rows: o.rows,
      files: o.files && typeof o.files === 'object' ? o.files : {},
      orchestrators: Array.isArray(o.orchestrators) ? o.orchestrators : [],
      agents: o.agents && typeof o.agents === 'object' ? o.agents : {},
      studio: Array.isArray(o.studio) ? o.studio : [],
      ...(o.threads && typeof o.threads === 'object' ? { threads: o.threads } : {})
    }
  } catch {
    return null
  }
}

// Tokens of a model-usage record from an SDK result message ({ inputTokens, outputTokens,
// cacheReadInputTokens, cacheCreationInputTokens }), for helper calls that leave no transcript.
export function countsFromModelUsage(u: any): TokenCounts {
  const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0)
  return { ...emptyCounts(), input: n(u?.inputTokens), output: n(u?.outputTokens), cacheRead: n(u?.cacheReadInputTokens), cacheWrite5m: n(u?.cacheCreationInputTokens) }
}
