// How much of your Claude plan each agent used, as an estimate.
//
// The plan usage endpoint (usage.ts) only gives totals for the 5-hour session
// and the week. So:
//  1. Every API response Claude Code made on this computer is read from the
//     transcripts under ~/.claude/projects (all projects: they all draw on the
//     same limits) and priced at API list prices (shared/usageCost.ts).
//  2. Plan usage readings are kept (userData/usage-samples.json). A limit
//     starts each window at 0%, so the latest reading in a window, divided by
//     the cost of everything sent since that window began, gives "% per $".
//     Recent windows are pooled to calibrate that rate.
//  3. An agent's share is its own cost times that rate.
// Until the readings have moved far enough to be meaningful, only tokens are
// shown. Usage that isn't Claude Code on this computer (claude.ai, the phone
// app, another computer) counts against the limits but isn't in the
// transcripts, which makes these estimates come out high.
//
// Each Claude account (see accountDirs.ts) has its own limits, so all of this
// is per account: its own transcripts folder, its own readings
// (usage-samples-<account id>.json for an added account) and its own
// calibration. A project's agents are measured against its account's.

import fs from 'node:fs'
import { unavailableProjectUsage } from '../shared/aiAccounts'
import { writeFileAtomicSync } from './atomicWriteCore'
import path from 'node:path'
import { app } from 'electron'
import type { Project, UsageLimit } from '../shared/types'
import {
  UsageCounter,
  costOf,
  emptyCounts,
  type AgentUsage,
  type CalibrationFit,
  type ProjectUsage,
  type TokenCounts,
  type MessageUsage,
  type UsageCalibration,
  type UsageTotals
} from '../shared/usageCost'
import { getActivity } from './activity'
import { getUsage, onUsage, setUsageEstimator } from './usage'
import { DEFAULT_ACCOUNT, accountOf, knownAccounts, projectSlug, projectsDirFor, sentWith } from './accountDirs'
import { feedFor, readTranscriptRange, type TranscriptListener } from './transcriptFeed'

const HOUR = 3600 * 1000
const DAY = 24 * HOUR
const SESSION_MS = 5 * HOUR
const WEEK_MS = 7 * DAY
const LOOKBACK = 15 * DAY // transcripts read in the background: enough for this week and last
const KEEP_SAMPLES = 15 * DAY
const SCAN_EVERY = 10 * 1000
const SHARED_SCAN_MAX_AGE = 45 * 1000 // the minute timers (here and in usageHistory.ts) share one scan
const SAMPLE_EVERY = 60 * 1000 // never ask the endpoint more often than this (usage.ts also caches)
// How far a limit must have moved, added up over the windows used, before a
// percentage is shown. The endpoint reports whole percents, so less than this
// would be mostly rounding.
const MIN_PERCENT = { session: 5, week: 3 }
const SYSTEMATIC = 0.1 // price weights vs how the plan counts, model mix

// ---- Reading transcripts ----

interface FileState {
  offset: number // bytes read (always at the start of a line)
  skipping: boolean // inside a line too long to read
  counter: UsageCounter // this file's own messages
  main: boolean // a conversation's own file (not a worker's)
}

interface Sample {
  t: number // when it was read
  s?: [number, number] // session: percent, resets at (ms)
  w?: [number, number] // week (all models): percent, resets at (ms)
  c?: number // Claude Code's share of this week's use (0-1), if known
}

// One account's transcripts, readings and calibration.
interface Books {
  account: string
  files: Map<string, FileState>
  byAgentId: Map<string, string> // agent id -> its transcript
  ledger: UsageCounter // everything sent with this account, de-duplicated across files
  coveredFrom: number // messages since this time are all in the ledger
  scannedOnce: boolean
  lastScan: number
  lastGrowth: number
  ledgerVersion: number
  scanning: Promise<void> | null
  samples: Sample[] | null
  calibrationCache: { version: number; at: number; value: UsageCalibration } | null
}

const books = new Map<string, Books>()

function booksFor(account: string = DEFAULT_ACCOUNT): Books {
  let b = books.get(account)
  if (!b) {
    b = {
      account,
      files: new Map(),
      byAgentId: new Map(),
      ledger: new UsageCounter(),
      coveredFrom: Infinity,
      scannedOnce: false,
      lastScan: 0,
      lastGrowth: 0,
      ledgerVersion: 0,
      scanning: null,
      samples: null,
      calibrationCache: null
    }
    books.set(account, b)
    feedFor(account).listen(listenerFor(b)) // the shared transcript scan (transcriptFeed.ts) fills this account's books
  }
  return b
}

// C:\VibeArea\x -> C--VibeArea-x, as Claude Code names a project's folder (in the project's account).
function projectDir(project: Project): string {
  return path.join(projectsDirFor(accountOf(project)), projectSlug(project.path))
}

function stateFor(b: Books, file: string): FileState {
  let st = b.files.get(file)
  if (!st) {
    st = { offset: 0, skipping: false, counter: new UsageCounter(), main: !/[\\/]subagents[\\/]/.test(file) && !/^agent-/.test(path.basename(file)) }
    b.files.set(file, st)
    const agent = path.basename(file).match(/^agent-(.+)\.jsonl$/)
    if (agent) b.byAgentId.set(agent[1], file)
  }
  return st
}

// One message from a transcript, added to the account's ledger and the file's own counts.
function consume(b: Books, file: string, st: FileState, msg: MessageUsage): void {
  // A moved conversation's older messages were sent with another account:
  // they're the agent's usage, but not this account's limits.
  if (sentWith(b.account, file, msg.time) && b.ledger.add(msg) > 0) {
    b.lastGrowth = Date.now()
    b.ledgerVersion++
  }
  // Old Claude Code versions wrote workers' lines into the conversation's file.
  if (!(st.main && msg.sidechain)) st.counter.add(msg)
}

// What the shared transcript scan hands this account's books.
function listenerFor(b: Books): TranscriptListener {
  return {
    // Older transcripts are only read when an agent in them is asked about.
    wants: (file, info, startedAt) => b.files.has(file) || info.mtimeMs >= startedAt - LOOKBACK,
    position: (file) => {
      const st = stateFor(b, file)
      return { offset: st.offset, skipping: st.skipping }
    },
    rewind: (file) => {
      // Replaced or cut short: start over (the ledger ignores repeats).
      const st = stateFor(b, file)
      st.offset = 0
      st.skipping = false
      st.counter = new UsageCounter()
    },
    message: (file, msg) => consume(b, file, stateFor(b, file), msg),
    moved: (file, position) => {
      const st = stateFor(b, file)
      st.offset = position.offset
      st.skipping = position.skipping
    }
  }
}

async function scan(b: Books, maxAgeMs: number): Promise<void> {
  const { startedAt } = await feedFor(b.account).scan(maxAgeMs)
  if (!b.scannedOnce) b.coveredFrom = startedAt - LOOKBACK
  b.scannedOnce = true
  b.lastScan = Date.now()
}

// Bring an account's ledger up to date (at most every SCAN_EVERY). A scan the
// history reader (or another caller) made within `maxAgeMs` is reused.
function refresh(b: Books, force = false, maxAgeMs = SCAN_EVERY): Promise<void> {
  if (!b.scanning && (force || !b.scannedOnce || Date.now() - b.lastScan >= SCAN_EVERY)) {
    b.scanning = scan(b, force ? 0 : maxAgeMs).finally(() => (b.scanning = null))
  }
  return b.scanning ?? Promise.resolve()
}

// A transcript outside the background scan (an old agent): read it now.
async function track(b: Books, file: string): Promise<FileState | null> {
  try {
    const stat = await fs.promises.stat(file)
    const st = stateFor(b, file)
    if (stat.size < st.offset) listenerFor(b).rewind(file)
    if (stat.size !== st.offset) {
      await readTranscriptRange(
        file,
        { offset: st.offset, skipping: st.skipping },
        stat.size,
        (msg) => consume(b, file, st, msg),
        (position) => {
          st.offset = position.offset
          st.skipping = position.skipping
        }
      )
    }
    return st
  } catch {
    return null
  }
}

// ---- Plan usage readings ----

const samplesFile = (b: Books) =>
  path.join(app.getPath('userData'), b.account === DEFAULT_ACCOUNT ? 'usage-samples.json' : `usage-samples-${b.account}.json`)

function loadSamples(b: Books): Sample[] {
  if (!b.samples) {
    try {
      b.samples = JSON.parse(fs.readFileSync(samplesFile(b), 'utf8'))
      if (!Array.isArray(b.samples)) b.samples = []
    } catch {
      b.samples = []
    }
  }
  return b.samples!
}

function recordSample(limits: UsageLimit[], at: number, claudeCodeShare: number | undefined, account: string): void {
  const b = booksFor(account)
  const pick = (label: string): [number, number] | undefined => {
    const l = limits.find((x) => x.label === label)
    const resets = l && Date.parse(l.resetsAt)
    return l && resets ? [Number(l.percent) || 0, resets] : undefined
  }
  const sample: Sample = { t: at, s: pick('Session'), w: pick('Week'), c: claudeCodeShare }
  if (!sample.s && !sample.w) return
  const list = loadSamples(b)
  if (list.length && at - list[list.length - 1].t < SAMPLE_EVERY / 2) return
  list.push(sample)
  while (list.length && list[0].t < at - KEEP_SAMPLES) list.shift()
  b.calibrationCache = null
  try {
    fs.mkdirSync(path.dirname(samplesFile(b)), { recursive: true })
    fs.writeFileSync(samplesFile(b), JSON.stringify(list))
  } catch {
    // Kept in memory; written next time.
  }
}

// ---- Calibration ----

// Cost-equivalent of everything sent with the account in [from, to].
function costBetween(b: Books, from: number, to: number): number {
  let cost = 0
  for (const m of b.ledger.messages()) if (m.time >= from && m.time <= to) cost += costOf(m.model, m, m.fast)
  return cost
}

function fit(b: Books, kind: 's' | 'w', length: number, minPercent: number): { fit: CalibrationFit | null; note: string } {
  // The latest reading in each window (a limit counts up from 0% in each).
  // A window starts `length` before it resets, but never before the previous
  // window reset (in case the reset time is rounded).
  const minute = (t: number) => Math.round(t / 60000) * 60000
  const samples = loadSamples(b)
  const resets = [...new Set(samples.map((s) => s[kind] && minute(s[kind]![1])))].filter((t): t is number => !!t).sort((a, c) => a - c)
  const latest = new Map<number, [number, number, number]>() // window start -> [percent, time, Claude Code share]
  for (const sample of samples) {
    const v = sample[kind]
    if (!v) continue
    const reset = minute(v[1])
    const before = resets.filter((r) => r < reset).pop() ?? 0
    const start = Math.max(reset - length, before)
    if (start < b.coveredFrom || start > sample.t) continue
    const prev = latest.get(start)
    if (!prev || prev[1] < sample.t) latest.set(start, [v[0], sample.t, sample.c ?? 1])
  }
  // Pool the most recent windows that saw any use: 8 sessions, 2 weeks.
  const windows = [...latest.entries()]
    .sort((a, c) => c[0] - a[0])
    // Only the Claude Code part of the use can be matched with transcripts. The
    // endpoint gives that share for the week; it's used for sessions too.
    .map(([start, [percent, time, share]]) => ({ percent: percent * share, raw: percent, cost: costBetween(b, start, time) }))
    .filter((w) => w.cost > 0.01 && w.percent > 0)
    .slice(0, kind === 's' ? 8 : 2)
  const percent = windows.reduce((s, w) => s + w.percent, 0)
  const cost = windows.reduce((s, w) => s + w.cost, 0)
  if (!windows.length || percent < minPercent) {
    const name = kind === 's' ? 'session' : 'week'
    return { fit: null, note: `${name} limit has moved ${Math.round(percent)}% of the ${minPercent}% needed` }
  }
  const perDollar = percent / cost
  // Rough error: whole-percent rounding, how much the windows disagree, and
  // a fixed part for how far API prices are from how the plan counts.
  const whole = windows.every((w) => Number.isInteger(w.raw))
  const rounding = ((whole ? 0.5 : 0.05) * Math.sqrt(windows.length)) / percent
  const spread =
    windows.length > 2 ? Math.sqrt(windows.reduce((s, w) => s + w.cost * (w.percent / w.cost / perDollar - 1) ** 2, 0) / cost) : 0
  const error = Math.sqrt(rounding ** 2 + spread ** 2 + SYSTEMATIC ** 2)
  return { fit: { perDollar, windows: windows.length, percent, cost, error }, note: '' }
}

function calibration(b: Books): UsageCalibration {
  if (!b.scannedOnce) return { session: null, week: null, readings: loadSamples(b).length, note: 'Reading transcripts…' }
  const c = b.calibrationCache
  if (c && c.version === b.ledgerVersion && Date.now() - c.at < 60000) return c.value
  const session = fit(b, 's', SESSION_MS, MIN_PERCENT.session)
  const week = fit(b, 'w', WEEK_MS, MIN_PERCENT.week)
  const readings = loadSamples(b).length
  const value: UsageCalibration = {
    session: session.fit,
    week: week.fit,
    readings,
    note: !readings ? 'Waiting for a plan usage reading' : [session.note, week.note].filter(Boolean).join('; ')
  }
  b.calibrationCache = { version: b.ledgerVersion, at: Date.now(), value }
  return value
}

// An account's calibration (% per $ for the session and the week), after
// bringing its ledger up to date. Used by the usage forecast (usageForecast.ts).
export async function getCalibration(account: string = DEFAULT_ACCOUNT): Promise<UsageCalibration> {
  const b = booksFor(account)
  await refresh(b)
  return calibration(b)
}

// ---- Between readings ----
//
// Percent of an account's session and week used between two times by what
// this computer sent on it (the usage meter adds this to the last reading
// between reads: shared/usageEstimate.ts). On the high side: the account's own
// "% per $" plus twice its error; until it has one, the highest any account
// has. Null when nothing is known to estimate with (no scan yet, no calibration).
const PESSIMISM_MAX = 1 // at most double the fitted rate
const estimateCache = new Map<string, { version: number; to: number; value: { session: number; week: number } | null }>()

function highRate(f: CalibrationFit | null): number | null {
  return f && f.perDollar > 0 ? f.perDollar * (1 + Math.min(PESSIMISM_MAX, 2 * Math.max(0, f.error || 0))) : null
}

export function percentSince(account: string, from: number, to: number): { session: number; week: number } | null {
  const b = booksFor(account)
  if (!b.scannedOnce) return null
  const key = `${account}|${from}`
  const hit = estimateCache.get(key)
  if (hit && hit.version === b.ledgerVersion && Math.abs(to - hit.to) < 30_000) return hit.value
  const own = calibration(b)
  const rate = (kind: 'session' | 'week'): number | null => {
    const mine = highRate(own[kind])
    if (mine != null) return mine
    const others = [...books.values()].filter((x) => x !== b && x.scannedOnce).map((x) => highRate(calibration(x)[kind]))
    const known = others.filter((r): r is number => r != null)
    return known.length ? Math.max(...known) : null
  }
  const s = rate('session')
  const w = rate('week')
  let value: { session: number; week: number } | null = null
  if (s != null || w != null) {
    const cost = costBetween(b, from, to)
    value = { session: s == null ? 0 : cost * s, week: w == null ? 0 : cost * w }
  }
  if (estimateCache.size > 200) estimateCache.clear()
  estimateCache.set(key, { version: b.ledgerVersion, to, value })
  return value
}

// Everything sent with an account that its ledger holds (messages, cost, tokens),
// after bringing it up to date. For tests and diagnostics.
export async function ledgerTotals(account: string = DEFAULT_ACCOUNT): Promise<UsageTotals> {
  const b = booksFor(account)
  await refresh(b)
  return b.ledger.totals
}

// ---- Per agent ----

function toUsage(t: { tokens: TokenCounts; cost: number; messages: number; models: string[] }, cal: UsageCalibration): AgentUsage {
  return {
    ...t,
    session: cal.session ? t.cost * cal.session.perDollar : undefined,
    week: cal.week ? t.cost * cal.week.perDollar : undefined
  }
}

function fromTotals(t: UsageTotals): Stored {
  const { input, output, cacheWrite5m, cacheWrite1h, cacheRead } = t
  return { tokens: { input, output, cacheWrite5m, cacheWrite1h, cacheRead }, cost: t.cost, messages: t.messages, models: Object.keys(t.models) }
}

function sum(list: Stored[]): Stored | null {
  if (!list.length) return null
  const tokens = emptyCounts()
  const models = new Set<string>()
  let cost = 0
  let messages = 0
  for (const s of list) {
    for (const k of Object.keys(tokens) as (keyof TokenCounts)[]) tokens[k] += s.tokens[k]
    s.models.forEach((m) => models.add(m))
    cost += s.cost
    messages += s.messages
  }
  return { tokens, cost, messages, models: [...models] }
}

// Each agent's last known totals, so finished agents keep their numbers even
// after Claude Code cleans up old transcripts (userData/agent-usage.json).
type Stored = Omit<AgentUsage, 'session' | 'week'>
let stored: Record<string, Record<string, Stored>> | null = null
let storeTimer: NodeJS.Timeout | null = null
const storeFile = () => path.join(app.getPath('userData'), 'agent-usage.json')

function storedFor(projectId: string): Record<string, Stored> {
  if (!stored) {
    try {
      stored = JSON.parse(fs.readFileSync(storeFile(), 'utf8'))
    } catch {
      stored = {}
    }
  }
  return (stored![projectId] ??= {})
}

function remember(projectId: string, runId: string, value: Stored): void {
  const list = storedFor(projectId)
  if (list[runId]?.messages === value.messages && list[runId]?.cost === value.cost) return
  list[runId] = value
  storeTimer ??= setTimeout(() => {
    storeTimer = null
    try {
      writeFileAtomicSync(storeFile(), JSON.stringify(stored)) // never cut short by a crash (code audit 2026-10-22)
    } catch {
      // Try again with the next change.
    }
  }, 5000)
}

// A thread whose usage is known without a transcript to read, e.g. an App
// Studio design edit (appStudio.ts): its tokens and cost from the call itself.
export function recordRunUsage(projectId: string, runId: string, usage: Stored): void {
  remember(projectId, runId, usage)
}

// Where an agent's transcript is, if it isn't in the background scan (looked
// for once every 10 minutes at most, per account).
const looked = new Map<string, number>()

async function findAgentFile(b: Books, project: Project, agentId: string): Promise<string | null> {
  const known = b.byAgentId.get(agentId)
  if (known) return known
  const key = `${b.account}:${agentId}`
  if (Date.now() - (looked.get(key) ?? 0) < 10 * 60 * 1000) return null
  looked.set(key, Date.now())
  const dir = projectDir(project)
  const name = `agent-${agentId}.jsonl`
  try {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const file = entry.isDirectory() ? path.join(dir, entry.name, 'subagents', name) : null
      if (file && fs.existsSync(file)) return file
    }
    if (fs.existsSync(path.join(dir, name))) return path.join(dir, name)
  } catch {
    // No transcripts for this project.
  }
  return null
}

export async function getProjectUsage(project: Project): Promise<ProjectUsage> {
  const unavailable = unavailableProjectUsage(project)
  if (unavailable) return unavailable
  const b = booksFor(accountOf(project))
  await refresh(b)
  const cal = calibration(b)
  const runs = getActivity(project.id).runs
  const saved = storedFor(project.id)
  const agents: Record<string, AgentUsage> = {}
  for (const run of runs) {
    const file = await findAgentFile(b, project, run.id)
    const st = file && (b.files.get(file) ?? (await track(b, file)))
    if (st && st.counter.totals.messages) remember(project.id, run.id, fromTotals(st.counter.totals))
    if (saved[run.id]) agents[run.id] = toUsage(saved[run.id], cal)
  }

  // The orchestrator's conversation: its own file, plus its workers' folder.
  let orchestrator: Stored | null = null
  let conversation: Stored | null = null
  if (project.sessionId) {
    const main = path.join(projectDir(project), `${project.sessionId}.jsonl`)
    const st = b.files.get(main) ?? (await track(b, main))
    if (st) {
      orchestrator = fromTotals(st.counter.totals)
      const workers: Stored[] = []
      const sub = path.join(projectDir(project), project.sessionId, 'subagents')
      try {
        for (const n of await fs.promises.readdir(sub)) {
          if (!n.endsWith('.jsonl')) continue
          const w = b.files.get(path.join(sub, n)) ?? (await track(b, path.join(sub, n)))
          if (w) workers.push(fromTotals(w.counter.totals))
        }
      } catch {
        // No workers yet.
      }
      conversation = sum([orchestrator, ...workers])
    }
  }
  return {
    orchestrator: orchestrator && toUsage(orchestrator, cal),
    conversation: conversation && toUsage(conversation, cal),
    agents,
    calibration: cal
  }
}

// ---- Start ----
// Read every account's transcripts in the background, record every plan usage
// reading, and ask for a reading every minute while Claude Code is busy on this
// computer with that account (every 15 minutes otherwise), so windows have
// recent readings to calibrate. The gate in usage.ts decides whether a request
// really goes out (at most every 5 minutes per account while busy).

let started = false

export function startAgentUsage(): void {
  if (started) return
  started = true
  onUsage((limits, at, share, _source, account) => recordSample(limits, at, share, account), { allAccounts: true })
  setUsageEstimator(percentSince)
  refresh(booksFor(DEFAULT_ACCOUNT)).catch(() => {})
  setInterval(() => {
    for (const account of knownAccounts()) {
      const b = booksFor(account)
      refresh(b, false, SHARED_SCAN_MAX_AGE) // the history reader's scan this minute counts
        .then(() => {
          const list = loadSamples(b)
          const lastAt = list.length ? list[list.length - 1].t : 0
          if (Date.now() - b.lastGrowth < 10 * 60 * 1000 || Date.now() - lastAt > 15 * 60 * 1000) return getUsage(account)
          return undefined
        })
        .catch(() => {})
    }
  }, SAMPLE_EVERY).unref()
}
