// Token history per model, kept for good (userData/usage-history.json), and
// plan usage readings per week and 5-hour session, for Settings > Usage value.
//
// Every API response in the Claude Code transcripts (~/.claude/projects, all
// projects, workers included) is added into hourly buckets per model. The
// first run reads everything there is; after that only what's been added to
// each file since (the byte offsets are kept), once a minute. Claude Code
// deletes old transcripts after a while, but the buckets stay.
//
// A message shows up on several lines while it streams, and again in resumed
// or forked conversations, so messages are de-duplicated by id: ids from the
// last RETAIN days are kept (with the counts already added); anything older
// than that has been counted already, so a copy turning up later is ignored.
//
// Each Claude account (see accountDirs.ts) has its own limits, so each has its
// own history: Account 1 in usage-history.json, an added account in
// usage-history-<account id>.json, each read from that account's transcripts.
// A conversation moved between accounts only counts for the account that sent
// each message. `account` defaults to Account 1 everywhere.
//
// No Electron imports, so scripts/usage-history-report.mjs can run this too.

import fs from 'node:fs'
import path from 'node:path'
import type { UsageLimit } from '../shared/types'
import { costOf, type MessageUsage, type TokenCounts } from '../shared/usageCost'
import {
  DAY_MS,
  HOUR_MS,
  SESSION_MS,
  WEEK_MS,
  addToBucket,
  buildReport,
  emptyBucket,
  emptyHistory,
  historyCsv,
  sumHours,
  type PlanWindow,
  type UsageHistoryData,
  type UsageSource,
  type UsageValueReport
} from '../shared/usageHistory'
import { lastUsageError, markUsageActive, onUsage } from './usage'
import { DEFAULT_ACCOUNT, knownAccounts, sentWith } from './accountDirs'
import { feedFor, type TranscriptListener } from './transcriptFeed'
import { cacheReadoutByAccount, type CacheReadout } from '../shared/cacheAware'
import { writeFileAtomic, writeFileAtomicSync } from './atomicWriteCore'

const RETAIN = 10 * DAY_MS // longer than a week, so a week's usage up to any reading can be added up
const SCAN_EVERY = 60 * 1000
const SAVE_DELAY = 30 * 1000 // the file is a couple of MB: not rewritten more than twice a minute
const RECOMPUTE = 2 * DAY_MS // windows read this recently are re-added (transcripts can lag)
const KEEP_SESSIONS = 400 * DAY_MS
const SHARED_SCAN_MAX_AGE = 45 * 1000 // the minute timers (here and in agentUsage.ts) share one scan
const KINDS: (keyof TokenCounts)[] = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']

// A message already counted: when, which model, and the counts added so far.
interface Seen {
  t: number
  model: string
  fast: boolean
  c: TokenCounts
}

interface FileScan {
  offset: number // bytes read (always at the start of a line)
  skipping: boolean // inside a line too long to read
}

// What's saved: the history, plus where reading stopped in each transcript and
// the recent message ids.
interface SavedState extends UsageHistoryData {
  scan?: {
    files: Record<string, [number, number]> // path -> [offset, skipping]
    models: string[]
    seen: Record<string, number[]> // id -> [time, model index, fast, input, output, cacheWrite5m, cacheWrite1h, cacheRead]
  }
}

// One account's history and where reading its transcripts got to.
interface History {
  account: string
  data: UsageHistoryData
  files: Map<string, FileScan>
  seen: Map<string, Seen>
  loaded: boolean
  listening: boolean // registered with the shared transcript scan (after the saved offsets are loaded)
  added: number // messages counted since the last scan was finished off
  backfilled: boolean
  scanning: Promise<void> | null
  lastScan: number | null
  scannedBytes: number
  totalBytes: number
  fileCount: number
  dirty: boolean
  saveTimer: NodeJS.Timeout | null
  saving: Promise<void> | null // a background save under way
  saveGen: number // counts saves started: a background save whose number is no longer the latest drops its copy
}

let dataDir: string | null = null
const histories = new Map<string, History>()

function historyFor(account: string = DEFAULT_ACCOUNT): History {
  let h = histories.get(account)
  if (!h) {
    h = {
      account,
      data: emptyHistory(),
      files: new Map(),
      seen: new Map(),
      loaded: false,
      listening: false,
      added: 0,
      backfilled: false,
      scanning: null,
      lastScan: null,
      scannedBytes: 0,
      totalBytes: 0,
      fileCount: 0,
      dirty: false,
      saveTimer: null,
      saving: null,
      saveGen: 0
    }
    histories.set(account, h)
  }
  return h
}

const historyFile = (h: History) =>
  dataDir ? path.join(dataDir, h.account === DEFAULT_ACCOUNT ? 'usage-history.json' : `usage-history-${h.account}.json`) : null

// ---- Loading and saving ----

function load(h: History): void {
  if (h.loaded) return
  h.loaded = true
  const file = historyFile(h)
  if (!file) return
  let saved: SavedState
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return // nothing yet (or unreadable: start again, the transcripts are still there)
  }
  if (saved?.v !== 1) return
  h.data = {
    v: 1,
    firstMessage: saved.firstMessage ?? null,
    backfilledAt: saved.backfilledAt ?? null,
    closedBefore: saved.closedBefore ?? 0,
    hours: saved.hours ?? {},
    weeks: saved.weeks ?? [],
    sessions: saved.sessions ?? []
  }
  if (!h.data.backfilledAt || !saved.scan) {
    // Readings without a finished first read: keep the readings, read everything again.
    h.data = { ...emptyHistory(), weeks: h.data.weeks, sessions: h.data.sessions }
    return
  }
  h.backfilled = true
  for (const [f, [offset, skipping]] of Object.entries(saved.scan.files)) h.files.set(f, { offset, skipping: !!skipping })
  const models = saved.scan.models
  for (const [id, v] of Object.entries(saved.scan.seen)) {
    h.seen.set(id, {
      t: v[0],
      model: models[v[1]] ?? 'unknown',
      fast: !!v[2],
      c: { input: v[3], output: v[4], cacheWrite5m: v[5], cacheWrite1h: v[6], cacheRead: v[7] }
    })
  }
}

function scheduleSave(h: History): void {
  h.dirty = true
  armSave(h)
}

function armSave(h: History): void {
  if (!historyFile(h) || h.saveTimer || !h.backfilled) return
  h.saveTimer = setTimeout(() => {
    h.saveTimer = null
    void saveInBackground(h)
  }, SAVE_DELAY)
  h.saveTimer.unref?.()
}

// Write every account's history that has changed (on quit: the app is closing, so this one may wait).
export function saveUsageHistory(): void {
  for (const h of histories.values()) {
    if (!h.dirty) continue
    const file = historyFile(h)
    const out = savedState(h)
    if (!file || !out) continue
    h.saveGen++ // a background save still under way is dropped before its rename
    try {
      writeFileAtomicSync(file, JSON.stringify(out))
      h.dirty = false
    } catch {
      // Kept in memory; the transcripts are still there.
    }
  }
}

// The timer's save, off the main thread (crash report 029178a0, 5 Nov 2026: the old renameSync here held the
// main thread for 24.8 s). One at a time per account; a change while it writes is saved by the next timer.
function saveInBackground(h: History): Promise<void> {
  if (h.saving) return h.saving // the save under way re-arms the timer when it ends (h.dirty stays set)
  const file = historyFile(h)
  const out = savedState(h)
  if (!file || !out) return Promise.resolve()
  const gen = ++h.saveGen
  const text = JSON.stringify(out)
  h.dirty = false // what changes from here on is newer than this copy
  h.saving = writeFileAtomic(file, text, { stillWanted: () => h.saveGen === gen })
    .then(() => {}, () => {
      h.dirty = true // kept in memory; written with the next save
    })
    .finally(() => {
      h.saving = null
      if (h.dirty) armSave(h)
    })
  return h.saving
}

// What the file holds: the history, plus where reading stopped and the recent ids (null: nothing to save yet).
function savedState(h: History): SavedState | null {
  if (!h.backfilled) return null
  const models: string[] = []
  const index = new Map<string, number>()
  const seenOut: Record<string, number[]> = {}
  for (const [id, s] of h.seen) {
    let i = index.get(s.model)
    if (i == null) {
      i = models.push(s.model) - 1
      index.set(s.model, i)
    }
    seenOut[id] = [s.t, i, s.fast ? 1 : 0, s.c.input, s.c.output, s.c.cacheWrite5m, s.c.cacheWrite1h, s.c.cacheRead]
  }
  const filesOut: Record<string, [number, number]> = {}
  for (const [f, st] of h.files) filesOut[f] = [st.offset, st.skipping ? 1 : 0]
  // Round costs so the file stays small; a micro-dollar is plenty.
  const hours: UsageHistoryData['hours'] = {}
  for (const [hour, models] of Object.entries(h.data.hours)) {
    hours[hour] = {}
    for (const [m, b] of Object.entries(models)) hours[hour][m] = [...b.slice(0, 6), Math.round(b[6] * 1e6) / 1e6]
  }
  return { ...h.data, hours, scan: { files: filesOut, models, seen: seenOut } }
}

// Tests: wait for a background save under way, and run the timer's save now.
export async function flushUsageHistoryForTest(account: string = DEFAULT_ACCOUNT): Promise<void> {
  const h = historyFor(account)
  if (h.saveTimer) clearTimeout(h.saveTimer)
  h.saveTimer = null
  if (h.saving) await h.saving
  if (h.saveTimer) clearTimeout(h.saveTimer)
  h.saveTimer = null
  await saveInBackground(h)
}

// ---- Counting messages ----

function addMessage(h: History, msg: MessageUsage, file: string): boolean {
  const data = h.data
  if (!msg.time || msg.time < data.closedBefore) return false
  // A moved conversation's messages sent with another account aren't this one's.
  if (!sentWith(h.account, file, msg.time)) return false
  const prev = h.seen.get(msg.id)
  const delta: TokenCounts = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }
  let grew = false
  for (const k of KINDS) {
    const d = msg[k] - (prev?.c[k] ?? 0)
    if (d > 0) {
      delta[k] = d
      grew = true
    }
  }
  if (!grew) return false
  const entry = prev ?? { t: msg.time, model: msg.model, fast: msg.fast, c: { ...delta } }
  if (prev) for (const k of KINDS) prev.c[k] += delta[k]
  else h.seen.set(msg.id, entry)
  const hour = String(Math.floor(entry.t / HOUR_MS))
  const bucket = ((data.hours[hour] ??= {})[entry.model] ??= emptyBucket())
  addToBucket(bucket, prev ? 0 : 1, delta, costOf(entry.model, delta, entry.fast))
  if (data.firstMessage == null || entry.t < data.firstMessage) data.firstMessage = entry.t
  return true
}

// ---- Reading transcripts ----

// What the shared transcript scan (transcriptFeed.ts) hands this account's history.
// It starts listening only once the saved offsets are loaded, so nothing is
// counted twice.
function listenerFor(h: History): TranscriptListener {
  return {
    listed: (files) => {
      h.totalBytes = [...files.values()].reduce((sum, f) => sum + f.size, 0)
      h.scannedBytes = [...h.files.entries()].reduce((sum, [f, st]) => sum + (files.has(f) ? Math.min(st.offset, files.get(f)!.size) : 0), 0)
      h.fileCount = files.size
    },
    wants: () => true,
    position: (file) => {
      let st = h.files.get(file)
      if (!st) h.files.set(file, (st = { offset: 0, skipping: false }))
      return { offset: st.offset, skipping: st.skipping }
    },
    rewind: (file) => {
      // Replaced or cut short: start over (repeats are ignored).
      const st = h.files.get(file)
      if (st) {
        st.offset = 0
        st.skipping = false
      }
    },
    message: (file, msg) => {
      if (addMessage(h, msg, file)) h.added++
    },
    moved: (file, position) => {
      const st = h.files.get(file)
      if (!st) return
      h.scannedBytes += position.offset - st.offset
      st.offset = position.offset
      st.skipping = position.skipping
    }
  }
}

async function scan(h: History, maxAgeMs: number): Promise<void> {
  load(h)
  if (!h.listening) {
    h.listening = true
    feedFor(h.account).listen(listenerFor(h))
  }
  const { files } = await feedFor(h.account).scan(maxAgeMs)
  // Forget transcripts Claude Code has deleted (their counts stay in the buckets).
  for (const file of [...h.files.keys()]) if (!files.has(file)) h.files.delete(file)
  const added = h.added
  h.added = 0

  const now = Date.now()
  if (!h.backfilled) {
    h.backfilled = true
    h.data.backfilledAt = now
  }
  // Only recent ids are kept; older messages count as closed.
  const horizon = now - RETAIN
  for (const [id, s] of h.seen) if (s.t < horizon) h.seen.delete(id)
  h.data.closedBefore = Math.max(h.data.closedBefore, horizon)
  updateWindows(h, now)
  if (added) markUsageActive(h.account)
  h.lastScan = now
  if (added || h.dirty) scheduleSave(h)
}

// Bring an account's history up to date (one scan at a time).
// A scan someone else made within `maxAgeMs` is reused (0 = always read what's new).
export function scanUsageHistory(account: string = DEFAULT_ACCOUNT, maxAgeMs = 0): Promise<void> {
  const h = historyFor(account)
  h.scanning ??= scan(h, maxAgeMs).finally(() => (h.scanning = null))
  return h.scanning
}

// ---- Plan usage readings ----

// For each limit window read recently, add up the local usage from its start
// to its latest reading.
function updateWindows(h: History, now: number): void {
  if (!h.backfilled) return
  const data = h.data
  // Every message since closedBefore is kept, so only windows since then can
  // be added up exactly; older ones keep what they had.
  const can = [...data.weeks, ...data.sessions].filter(
    (w) => w.start >= data.closedBefore && (!w.local || w.local.to !== w.last[1] || w.last[1] > now - RECOMPUTE)
  )
  if (!can.length) return
  const sums = can.map(() => ({ cost: 0, tokens: 0, output: 0, messages: 0 }))
  for (const s of h.seen.values()) {
    for (let i = 0; i < can.length; i++) {
      const w = can[i]
      if (s.t < w.start || s.t > w.last[1]) continue
      const sum = sums[i]
      sum.cost += costOf(s.model, s.c, s.fast)
      sum.tokens += s.c.input + s.c.output + s.c.cacheWrite5m + s.c.cacheWrite1h + s.c.cacheRead
      sum.output += s.c.output
      sum.messages++
    }
  }
  can.forEach((w, i) => {
    const before = w.local
    w.local = { ...sums[i], to: w.last[1] }
    if (!before || before.cost !== w.local.cost || before.to !== w.local.to) h.dirty = true
  })
}

const minute = (t: number) => Math.round(t / 60000) * 60000

function record(list: PlanWindow[], length: number, percent: number, resetsAt: number, at: number, src: UsageSource, share?: number): void {
  const reset = minute(resetsAt)
  let w = list.find((x) => Math.abs(x.reset - reset) <= 5 * 60000)
  if (!w) {
    // A window can't start before the previous one reset.
    const before = list.filter((x) => x.reset < reset).reduce((m, x) => Math.max(m, x.reset), 0)
    w = { reset, start: Math.max(reset - length, before), first: [percent, at], last: [percent, at], src }
    list.push(w)
    list.sort((a, b) => a.reset - b.reset)
  } else if (at >= w.last[1]) {
    // Use only grows within a window; a lower reading is a coarser source (the
    // headers can read a point under the endpoint), so keep the higher one.
    w.last = [Math.max(percent, w.last[0]), at]
    if (percent >= w.last[0]) w.src = src
  }
  if (at < w.first[1]) w.first = [percent, at]
  if (share != null) w.share = share
}

// A plan usage reading for an account (from usage.ts: the SDK, the endpoint or the response headers).
export function recordReading(
  limits: UsageLimit[],
  at: number,
  claudeCodeShare?: number,
  src: UsageSource = 'endpoint',
  account: string = DEFAULT_ACCOUNT
): void {
  const h = historyFor(account)
  load(h)
  for (const l of limits) {
    const resetsAt = Date.parse(l.resetsAt)
    const percent = Number(l.percent)
    if (!resetsAt || !Number.isFinite(percent)) continue
    if (l.label === 'Week') record(h.data.weeks, WEEK_MS, percent, resetsAt, at, src, claudeCodeShare)
    // A model's own 5-hour window (Fable's) is not the account's session.
    else if (l.label === 'Session' && !l.model) record(h.data.sessions, SESSION_MS, percent, resetsAt, at, src)
  }
  const cutoff = at - KEEP_SESSIONS
  h.data.sessions = h.data.sessions.filter((s) => s.reset >= cutoff)
  if (!h.scanning) updateWindows(h, Date.now())
  scheduleSave(h)
}

// ---- What Settings shows ----

export async function getUsageValue(account: string = DEFAULT_ACCOUNT): Promise<UsageValueReport> {
  requireHistoryAccount(account)
  const h = historyFor(account)
  load(h)
  if (!h.backfilled) {
    // The first read takes a while: answer with progress, keep reading.
    scanUsageHistory(account).catch(() => {})
  } else if (!h.lastScan || Date.now() - h.lastScan > 15 * 1000) {
    await scanUsageHistory(account, 10 * 1000).catch(() => {})
  }
  const data = h.data
  const latest = [...data.weeks, ...data.sessions].sort((a, b) => b.last[1] - a.last[1])[0]
  return buildReport(data, {
    scanning: !h.backfilled,
    scannedBytes: h.scannedBytes,
    totalBytes: h.totalBytes,
    files: h.fileCount,
    firstMessage: data.firstMessage,
    lastScan: h.lastScan,
    readings: data.weeks.length + data.sessions.length,
    lastReading: latest ? { at: latest.last[1], src: latest.src } : null,
    readingError: lastUsageError(account)
  })
}

export async function usageHistoryCsv(account: string = DEFAULT_ACCOUNT): Promise<string> {
  requireHistoryAccount(account)
  await scanUsageHistory(account)
  return historyCsv(historyFor(account).data, await getUsageValue(account))
}

// Unknown provider ids must never resolve to Account 1's Claude transcripts.
function requireHistoryAccount(account: string): void {
  if (!knownAccounts().includes(account)) throw new Error('Usage value history is not available for this account. Choose a Claude account; current OpenAI limits are under Usage and Settings > Accounts.')
}

// The usage meter's cache line: how much of today's prompts (since local midnight,
// every account, orchestrators and workers alike) was re-read from the prompt
// cache, and roughly what the misses cost (shared/cacheAware.ts).
export function cacheToday(now = Date.now()): CacheReadout {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  // Kept per account: the total is the same readout of all the rows as before, and each account's part sits beside it
  // for the All accounts box's breakdown (shared/cacheAware.ts cacheReadoutByAccount).
  const byAccount: { id: string; rows: { model: string; counts: TokenCounts }[] }[] = []
  for (const account of knownAccounts()) {
    const h = historyFor(account)
    load(h)
    const rows: { model: string; counts: TokenCounts }[] = []
    for (const [model, b] of sumHours(h.data, midnight.getTime(), now + HOUR_MS)) {
      rows.push({ model, counts: { input: b[1], output: b[2], cacheWrite5m: b[3], cacheWrite1h: b[4], cacheRead: b[5] } })
    }
    byAccount.push({ id: account, rows })
  }
  return cacheReadoutByAccount(byAccount)
}

// The raw history (for scripts).
export function usageHistoryData(account: string = DEFAULT_ACCOUNT): UsageHistoryData {
  return historyFor(account).data
}

// ---- Start ----

let started = false

// dir: where the history files live (userData), or null to keep them in memory.
// Every known account is read in the background; this waits for Account 1's.
export function startUsageHistory(dir: string | null, options: { background?: boolean } = {}): Promise<void> {
  dataDir = dir
  load(historyFor(DEFAULT_ACCOUNT))
  if (!started) {
    started = true
    onUsage((limits, at, share, src, account) => recordReading(limits, at, share, src, account), { allAccounts: true })
    if (options.background !== false) {
      setInterval(() => {
        for (const account of knownAccounts()) scanUsageHistory(account, SHARED_SCAN_MAX_AGE).catch(() => {})
      }, SCAN_EVERY).unref()
    }
  }
  return scanUsageHistory(DEFAULT_ACCOUNT)
}
