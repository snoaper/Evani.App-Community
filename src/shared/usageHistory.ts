// Per-model token history and "value per 1% of the weekly limit" (Settings >
// Usage value).
//
// The main process (src/main/usageHistory.ts) adds every API response in the
// Claude Code transcripts into hourly buckets per model, and records plan
// usage readings per limit window. This file turns that into weeks, KPIs and
// a CSV. Pure functions and types only (no imports at run time), so the
// Settings UI and scripts/usage-history-report.mjs can use it too.

import type { TokenCounts } from './usageCost'

export const HOUR_MS = 3600 * 1000
export const DAY_MS = 24 * HOUR_MS
export const WEEK_MS = 7 * DAY_MS
export const SESSION_MS = 5 * HOUR_MS

// One model's usage in one hour:
// [messages, input, output, cacheWrite5m, cacheWrite1h, cacheRead, cost in $ at API list prices]
export type Bucket = number[]
export const emptyBucket = (): Bucket => [0, 0, 0, 0, 0, 0, 0]

export function addToBucket(b: Bucket, messages: number, c: TokenCounts, cost: number): void {
  b[0] += messages
  b[1] += c.input
  b[2] += c.output
  b[3] += c.cacheWrite5m
  b[4] += c.cacheWrite1h
  b[5] += c.cacheRead
  b[6] += cost
}

// Where a plan usage reading came from:
//   sdk       the Claude Agent SDK's usage call on a running orchestrator
//   endpoint  the plan usage endpoint, asked directly
//   headers   the limit headers on an API response (via the SDK's rate limit events)
export type UsageSource = 'sdk' | 'endpoint' | 'headers'

// Plan usage readings for one limit window (a week or a 5-hour session).
export interface PlanWindow {
  reset: number // when the window resets (ms, to the minute)
  start: number // reset minus the window length
  first: [number, number] // first reading in the window: [percent, at]
  last: [number, number] // latest reading: [percent, at]
  src: UsageSource // where the latest reading came from
  share?: number // Claude Code's part of the week's use (0-1), latest known (weeks only)
  // Usage in the transcripts from the window's start to the latest reading.
  local?: { cost: number; tokens: number; output: number; messages: number; to: number }
}

// Kept in userData/usage-history.json, so the history outlives the transcripts.
export interface UsageHistoryData {
  v: 1
  firstMessage: number | null // earliest API response ever counted
  backfilledAt: number | null // when every transcript was first read
  // Messages older than this have been counted already: copies of them that
  // turn up later (resumed or forked conversations) are ignored.
  closedBefore: number
  hours: Record<string, Record<string, Bucket>> // hour number (ms / HOUR_MS) -> model id -> bucket
  weeks: PlanWindow[]
  sessions: PlanWindow[]
}

export const emptyHistory = (): UsageHistoryData => ({
  v: 1,
  firstMessage: null,
  backfilledAt: null,
  closedBefore: 0,
  hours: {},
  weeks: [],
  sessions: []
})

// ---- Models ----

export const FAMILIES = ['Opus', 'Sonnet', 'Haiku', 'Fable', 'Other'] as const
export type Family = (typeof FAMILIES)[number]

export function modelFamily(model: string): Family {
  if (/fable|mythos/.test(model)) return 'Fable'
  if (/opus/.test(model)) return 'Opus'
  if (/sonnet/.test(model)) return 'Sonnet'
  if (/haiku/.test(model)) return 'Haiku'
  return 'Other'
}

// "claude-opus-5-5" -> "Opus 5.5", "claude-haiku-4-5-20251001" -> "Haiku 4.5",
// "claude-3-5-sonnet-20241022" -> "Sonnet 3.5".
export function modelLabel(model: string): string {
  const id = model.replace(/^claude-/, '').replace(/\[.*\]$/, '').replace(/-\d{8}$/, '')
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  let m = id.match(/^([a-z]+)-(\d+)(?:-(\d{1,2}))?$/)
  if (m) return `${cap(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  m = id.match(/^(\d+)(?:-(\d{1,2}))?-([a-z]+)$/)
  if (m) return `${cap(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ''}`
  return model
}

// ---- Weeks ----

// Monday 00:00 local time, on or before t (ISO weeks).
function isoWeekStart(t: number): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
}

// The start of the week holding t: weeks run from one weekly reset to the
// next (the latest one the plan reported), else ISO weeks.
export function weekStartFor(t: number, anchor: number | null): number {
  if (anchor == null) return isoWeekStart(t)
  return anchor + Math.floor((t - anchor) / WEEK_MS) * WEEK_MS
}

function nextWeekStart(start: number, anchor: number | null): number {
  if (anchor != null) return start + WEEK_MS
  // Seven local days (a clock change makes the week an hour longer or shorter).
  return isoWeekStart(start + WEEK_MS + 12 * HOUR_MS)
}

// ---- The report ----

export interface ModelRow extends TokenCounts {
  model: string // the model id, or "all"
  label: string
  family: Family | 'All'
  messages: number
  cost: number // $ at API list prices
}

export interface ValuePer {
  cost: number // $ of API-price usage per 1%
  output: number // output tokens per 1%
  tokens: number // all tokens (input, output, cache) per 1%
}

export interface WeekPlan {
  percent: number // latest reading of the weekly limit (all models)
  at: number // when it was read
  src: UsageSource
  share?: number // Claude Code's part of the week's use (0-1), if known
  effective: number // percent x share: the part transcripts can be matched with
  complete: boolean // read within the last 6 hours before the reset
}

export interface WeekReport {
  start: number
  end: number
  current: boolean // the week now under way
  models: ModelRow[] // by cost, largest first
  total: ModelRow
  mix: { family: Family; share: number }[] // share of the week's cost, by model family
  plan: WeekPlan | null // null: no plan reading for this week
  value: { per: ValuePer; error: number; basis: { cost: number; output: number; tokens: number; percent: number } } | null
  // 5-hour sessions that reset in this week, pooled.
  sessions: { count: number; percent: number; tokens: number; cost: number; perPercent: { tokens: number; cost: number }; error: number } | null
}

export interface Kpi {
  per: ValuePer
  error: number // relative, e.g. 0.02 for ±2%
  weeks: number // weeks pooled
}

export interface UsageValueKpis {
  thisWeek: Kpi | null
  lastWeek: Kpi | null
  avg4: Kpi | null // up to 4 weeks before this one that have plan readings
  vsLast: number | null // this week vs last week, e.g. -0.12 for 12% less
  vsAvg: number | null
  trend: 'up' | 'down' | 'flat' | null // this week vs the 4-week average, beyond the error bars
  flag: string | null // a drop of more than ~10% that's bigger than the error bars
  note: string | null // e.g. too early in the week to say
}

export interface UsageValueStatus {
  scanning: boolean // reading transcripts for the first time
  scannedBytes: number
  totalBytes: number
  files: number
  firstMessage: number | null
  lastScan: number | null
  readings: number // plan usage windows with readings
  lastReading: { at: number; src: UsageSource } | null
  readingError: string | null // why the latest attempt to read plan usage failed
}

export interface UsageValueReport {
  at: number
  status: UsageValueStatus
  weekBasis: 'plan' | 'iso' // weeks follow the plan's weekly reset, or ISO weeks
  reset: number | null // a weekly reset time the weeks are aligned to
  weeks: WeekReport[] // newest first
  kpi: UsageValueKpis
}

const KIND_INDEX: [keyof TokenCounts, number][] = [
  ['input', 1],
  ['output', 2],
  ['cacheWrite5m', 3],
  ['cacheWrite1h', 4],
  ['cacheRead', 5]
]

function rowFrom(model: string, b: Bucket): ModelRow {
  const row: ModelRow = {
    model,
    label: model === 'all' ? 'All models' : modelLabel(model),
    family: model === 'all' ? 'All' : modelFamily(model),
    messages: b[0],
    cost: b[6],
    input: 0,
    output: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0
  }
  for (const [k, i] of KIND_INDEX) row[k] = b[i]
  return row
}

export const rowTokens = (r: TokenCounts) => r.input + r.output + r.cacheWrite5m + r.cacheWrite1h + r.cacheRead

// Adds up the hourly buckets in [from, to) per model.
export function sumHours(data: UsageHistoryData, from: number, to: number): Map<string, Bucket> {
  const out = new Map<string, Bucket>()
  const lo = Math.ceil(from / HOUR_MS)
  const hi = Math.ceil(to / HOUR_MS)
  for (const [key, models] of Object.entries(data.hours)) {
    const h = Number(key)
    if (h < lo || h >= hi) continue
    for (const [model, b] of Object.entries(models)) {
      const acc = out.get(model) ?? emptyBucket()
      for (let i = 0; i < acc.length; i++) acc[i] += b[i] || 0
      out.set(model, acc)
    }
  }
  return out
}

// How far off a reading can be: the endpoint and the SDK give whole percents
// (±0.5); the response headers give hundredths of the limit that read up to a
// point lower than the endpoint, so ±1.
const readingError = (src: UsageSource) => (src === 'headers' ? 1 : 0.5)

// Find the plan window that ends at a week's end (the reset can be a few
// minutes off the hour, or the weekly reset may have moved).
const windowFor = (windows: PlanWindow[], end: number) =>
  windows.filter((w) => Math.abs(w.reset - end) < 12 * HOUR_MS).sort((a, b) => b.last[1] - a.last[1])[0]

export function buildReport(data: UsageHistoryData, status: UsageValueStatus, now = Date.now()): UsageValueReport {
  const anchor = data.weeks.length ? Math.max(...data.weeks.map((w) => w.reset)) : null
  // Weeks from the first message to now.
  const hourKeys = Object.keys(data.hours).map(Number)
  const first = data.firstMessage ?? (hourKeys.length ? Math.min(...hourKeys) * HOUR_MS : now)
  const weeks: WeekReport[] = []
  for (let start = weekStartFor(first, anchor); start <= now; ) {
    const end = nextWeekStart(start, anchor)
    weeks.push(weekReport(data, start, end, now))
    start = end
  }
  weeks.reverse()
  return {
    at: now,
    status,
    weekBasis: anchor != null ? 'plan' : 'iso',
    reset: anchor,
    weeks,
    kpi: kpis(weeks)
  }
}

function weekReport(data: UsageHistoryData, start: number, end: number, now: number): WeekReport {
  const sums = sumHours(data, start, end)
  const models = [...sums.entries()].map(([m, b]) => rowFrom(m, b)).sort((a, b) => b.cost - a.cost)
  const all = emptyBucket()
  for (const b of sums.values()) for (let i = 0; i < all.length; i++) all[i] += b[i]
  const total = rowFrom('all', all)
  const byFamily = new Map<Family, number>()
  for (const r of models) byFamily.set(r.family as Family, (byFamily.get(r.family as Family) ?? 0) + r.cost)
  const mix = FAMILIES.filter((f) => byFamily.get(f)).map((f) => ({ family: f, share: total.cost ? byFamily.get(f)! / total.cost : 0 }))

  let plan: WeekPlan | null = null
  let value: WeekReport['value'] = null
  const w = windowFor(data.weeks, end)
  if (w) {
    const share = w.share
    const percent = w.last[0]
    plan = {
      percent,
      at: w.last[1],
      src: w.src,
      share,
      effective: percent * (share ?? 1),
      complete: w.last[1] >= end - 6 * HOUR_MS
    }
    // Local usage up to the reading, so it matches the percent read.
    let basis = w.local
      ? { cost: w.local.cost, output: w.local.output, tokens: w.local.tokens }
      : plan.at >= end - HOUR_MS
        ? { cost: total.cost, output: total.output, tokens: rowTokens(total) }
        : null
    if (basis && percent >= 1 && plan.effective > 0) {
      const rel = readingError(w.src) / percent
      const shareRel = share != null ? 0.005 / Math.max(share, 0.01) : 0
      value = {
        per: { cost: basis.cost / plan.effective, output: basis.output / plan.effective, tokens: basis.tokens / plan.effective },
        error: Math.sqrt(rel ** 2 + shareRel ** 2),
        basis: { ...basis, percent: plan.effective }
      }
    }
  }

  // Sessions that reset during this week.
  const ses = data.sessions.filter((s) => s.reset > start && s.reset <= end && s.local && s.last[0] >= 1)
  let sessions: WeekReport['sessions'] = null
  if (ses.length) {
    const share = plan?.share ?? 1
    const percent = ses.reduce((s, x) => s + x.last[0], 0) * share
    const tokens = ses.reduce((s, x) => s + x.local!.tokens, 0)
    const cost = ses.reduce((s, x) => s + x.local!.cost, 0)
    const abs = Math.sqrt(ses.reduce((s, x) => s + readingError(x.src) ** 2, 0)) * share
    sessions = { count: ses.length, percent, tokens, cost, perPercent: { tokens: tokens / percent, cost: cost / percent }, error: abs / percent }
  }

  return { start, end, current: start <= now && now < end, models, total, mix, plan, value, sessions }
}

function kpis(weeks: WeekReport[]): UsageValueKpis {
  const asKpi = (w: WeekReport | undefined): Kpi | null => (w?.value ? { per: w.value.per, error: w.value.error, weeks: 1 } : null)
  const thisWeek = asKpi(weeks[0])
  const lastWeek = asKpi(weeks[1])
  // Pooled over up to 4 earlier weeks with readings: total usage / total percent.
  const prior = weeks.slice(1).filter((w) => w.value).slice(0, 4)
  let avg4: Kpi | null = null
  if (prior.length) {
    const pct = prior.reduce((s, w) => s + w.value!.basis.percent, 0)
    const sum = (k: keyof ValuePer) => prior.reduce((s, w) => s + w.value!.basis[k], 0) / pct
    const abs = Math.sqrt(prior.reduce((s, w) => s + (w.value!.error * w.value!.basis.percent) ** 2, 0))
    avg4 = { per: { cost: sum('cost'), output: sum('output'), tokens: sum('tokens') }, error: abs / pct, weeks: prior.length }
  }
  const change = (a: Kpi | null, b: Kpi | null) => (a && b && b.per.cost ? a.per.cost / b.per.cost - 1 : null)
  const noise = (a: Kpi | null, b: Kpi | null) => (a && b ? Math.sqrt(a.error ** 2 + b.error ** 2) : 0)
  const vsLast = change(thisWeek, lastWeek)
  const vsAvg = change(thisWeek, avg4)
  const ref = avg4 ?? lastWeek
  const vsRef = avg4 ? vsAvg : vsLast
  let trend: UsageValueKpis['trend'] = null
  if (vsRef != null) trend = Math.abs(vsRef) <= Math.max(0.03, noise(thisWeek, ref)) ? 'flat' : vsRef > 0 ? 'up' : 'down'

  const drops: string[] = []
  if (vsLast != null && vsLast < -0.1 && -vsLast > noise(thisWeek, lastWeek)) drops.push(`${pct(-vsLast)} less than last week`)
  if (vsAvg != null && vsAvg < -0.1 && -vsAvg > noise(thisWeek, avg4)) drops.push(`${pct(-vsAvg)} less than the ${avg4!.weeks}-week average`)
  const flag = drops.length ? `Each 1% of your weekly limit is buying ${drops.join(' and ')}.` : null

  let note: string | null = null
  const current = weeks[0]
  if (!current?.plan) note = 'No plan reading for this week yet.'
  else if (thisWeek && thisWeek.error > 0.05) note = `Early in the week: this week's figure is only good to ±${pct(thisWeek.error)}.`
  return { thisWeek, lastWeek, avg4, vsLast, vsAvg, trend, flag, note }
}

const pct = (x: number) => `${Math.round(x * 100)}%`

// ---- CSV ----

const csvCell = (v: unknown) => {
  const s = v == null ? '' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const iso = (t: number) => new Date(t).toISOString()
const localDay = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Daily and weekly totals per model, with the plan readings and value per 1%
// on the weekly rows. Days are in this computer's time zone; weeks run from
// reset to reset (see weekBasis).
export function historyCsv(data: UsageHistoryData, report: UsageValueReport): string {
  const header = [
    'period',
    'local_date',
    'start',
    'end',
    'model',
    'family',
    'messages',
    'input_tokens',
    'output_tokens',
    'cache_write_5m_tokens',
    'cache_write_1h_tokens',
    'cache_read_tokens',
    'total_tokens',
    'cost_usd_api_prices',
    'week_limit_pct',
    'week_reading_at',
    'reading_source',
    'claude_code_share',
    'usd_per_1pct_week',
    'output_tokens_per_1pct_week',
    'tokens_per_1pct_week',
    'relative_error',
    'session_tokens_per_1pct',
    'sessions'
  ]
  const lines = [header.join(',')]
  const row = (period: string, start: number, end: number, r: ModelRow, extra: unknown[] = []) =>
    lines.push(
      [
        period,
        localDay(start),
        iso(start),
        iso(end),
        r.model,
        r.family,
        r.messages,
        r.input,
        r.output,
        r.cacheWrite5m,
        r.cacheWrite1h,
        r.cacheRead,
        rowTokens(r),
        r.cost,
        ...extra
      ]
        .map(csvCell)
        .join(',')
    )

  for (const w of [...report.weeks].reverse()) {
    const p = w.plan
    const extra = [
      p?.percent,
      p && iso(p.at),
      p?.src ?? 'no plan reading',
      p?.share,
      w.value?.per.cost,
      w.value?.per.output,
      w.value?.per.tokens,
      w.value?.error,
      w.sessions?.perPercent.tokens,
      w.sessions?.count
    ]
    row('week', w.start, w.end, w.total, extra)
    for (const m of w.models) row('week', w.start, w.end, m)
  }

  // Days, from the hourly buckets.
  const days = new Map<string, { start: number; models: Map<string, Bucket> }>()
  for (const [key, models] of Object.entries(data.hours)) {
    const t = Number(key) * HOUR_MS
    const day = localDay(t)
    const d = days.get(day) ?? { start: new Date(`${day}T00:00:00`).getTime(), models: new Map() }
    for (const [model, b] of Object.entries(models)) {
      const acc = d.models.get(model) ?? emptyBucket()
      for (let i = 0; i < acc.length; i++) acc[i] += b[i] || 0
      d.models.set(model, acc)
    }
    days.set(day, d)
  }
  for (const [, d] of [...days.entries()].sort((a, b) => a[1].start - b[1].start)) {
    const end = new Date(d.start + 36 * HOUR_MS).setHours(0, 0, 0, 0)
    for (const [model, b] of [...d.models.entries()].sort((a, b) => b[1][6] - a[1][6])) row('day', d.start, end, rowFrom(model, b))
  }
  return lines.join('\r\n') + '\r\n'
}
