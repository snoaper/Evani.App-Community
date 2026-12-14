// The register of every program Evani.App started, the leftover sweep and "close everything this job started", wired
// up (the rules: procRegistryCore.ts; the footprint: footprintCore.ts; rule SAFE-19). No Electron here: freezeWatch.ts
// feeds it each census (every SWEEP_EVERY_MS) and gives it its log; the computer queue calls closeJobTree when a job is
// stopped or its programs end; resource_check reads the footprint.
//
// Only programs this register recorded (by id and start time, under one of Evani.App's roots) are ever closed, each by
// its id after checking its start time, and each close is logged in health.log ("closed"). Nothing is closed by name.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { killTree } from './killTree'
import { CENSUS_SCRIPT, parseCensus, type Proc } from './freezeWatchCore'
import { closeLine, createdFromFileTime, isAutomationBrowser, isSession, keptForOwner, parseWindowed, windowedScript, jobNotBefore, keyOf, lineage, liveTree, observe, ownedByApp, parseRunning, readRegister, runningScript, sweepPlan, topsOf, type RegEntry, type RegRoot } from './procRegistryCore'
import { footprintOf, nextCpuBase, type Footprint } from './footprintCore'
import { isHostedName } from './procFamilyCore'

type LogFn = (kind: string, data: unknown) => void

let entries: RegEntry[] = []
let file: string | null = null
let logFn: LogFn = () => {}
let noteFn: (text: string) => void = () => {}
let stopsAllowed = false
let last: { at: number; procs: Proc[] } | null = null
let cpuBefore: { at: number; cpuMs: Map<string, number> } | null = null
let foot: Footprint | null = null
let sweeping = false
// The live helper hosts (helperHostRoots.ts liveHostRecords, given at start so this file needs no Electron).
let hostsFn: () => readonly { pid: number; startedAt: number }[] = () => []

/** freezeWatch.ts at start: where the register is kept, its log, and whether this instance may close anything. */
export function initRegistry(o: { file: string; log: LogFn; note: (text: string) => void; stops: boolean; hosts?: () => readonly { pid: number; startedAt: number }[] }): void {
  file = o.file
  if (o.hosts) hostsFn = o.hosts
  logFn = o.log
  noteFn = o.note
  stopsAllowed = o.stops
  try {
    entries = readRegister(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    entries = []
  }
}

function save(): void {
  if (!file) return
  try {
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(entries))
    fs.renameSync(tmp, file)
  } catch {
    // Only matters across restarts.
  }
}

/** Evani.App's roots now: its main program, the window's shell above it (Rust shell), and each live helper host. */
export function rootsNow(procs: readonly Proc[]): RegRoot[] {
  const roots: RegRoot[] = [{ pid: process.pid, kind: 'app' }]
  const me = procs.find((p) => p.pid === process.pid)
  const up = me ? procs.find((p) => p.pid === me.ppid) : undefined
  if (up && /^(evani-shell|evani\.app|electron)(\.exe)?$/i.test(up.name) && !(up.created && me!.created && up.created > me!.created)) roots.push({ pid: up.pid, created: up.created, kind: 'shell' })
  for (const h of hostsFn()) roots.push({ pid: h.pid, created: h.startedAt, kind: 'host' })
  return roots
}

const protectedPids = (roots: readonly RegRoot[]): Set<number> => new Set([process.pid, process.ppid, ...roots.map((r) => r.pid)])

/** One look at the process list, as the footprint saw it: for the named readout (namedUse.ts, SAFE-32), display only. */
export interface LookSeen {
  procs: readonly Proc[]
  roots: readonly RegRoot[]
  register: readonly RegEntry[]
  before: { at: number; cpuMs: Map<string, number> } | null // the CPU base before this look
  takenAt: number
}
const lookListeners: ((look: LookSeen) => void)[] = []
/** Every look the footprint takes (the census and resource_check's own), shared: nothing looks again for it. */
export function onLook(fn: (look: LookSeen) => void): void {
  lookListeners.push(fn)
}
function tellLook(look: LookSeen): void {
  for (const fn of lookListeners) {
    try {
      fn(look)
    } catch {
      // a readout must never stop the register
    }
  }
}

/** The latest footprint (resource_check), and when it was taken. */
export function latestFootprint(): Footprint | null {
  return foot
}

let refreshing: Promise<Footprint | null> | null = null
/**
 * resource_check: the footprint no older than `maxAgeMs`, taking one look now if the last is older (shared by callers
 * asking together; nothing is closed by it). Falls back to the last one when the look fails.
 */
export function freshFootprint(maxAgeMs: number): Promise<Footprint | null> {
  if (foot && Date.now() - foot.at <= maxAgeMs) return Promise.resolve(foot)
  if (refreshing) return refreshing
  // Stamped when the look is taken, not when its answer arrives (footprintCore.ts MIN_CPU_WINDOW_MS, nextCpuBase).
  const takenAt = Date.now()
  refreshing = readCensusNow()
    .then((procs) => {
      if (!procs) return foot
      const now = Date.now()
      const roots = rootsNow(procs)
      entries = observe(entries, procs, roots, now)
      last = { at: now, procs }
      // A look older than the footprint already kept (the 3-minute census answered meanwhile): keep that one.
      if (foot && foot.at >= takenAt) return foot
      const shell = roots.find((r) => r.kind === 'shell')?.pid
      foot = footprintOf(procs, { appPid: process.pid, shellPid: shell, hostPids: roots.filter((r) => r.kind === 'host').map((r) => r.pid), register: entries, before: cpuBefore, now: takenAt, cores: os.cpus().length })
      tellLook({ procs, roots, register: entries, before: cpuBefore, takenAt })
      cpuBefore = nextCpuBase(cpuBefore, takenAt, procs)
      return foot
    })
    .catch(() => foot)
    .finally(() => {
      refreshing = null
    })
  return refreshing
}

// A job close's second look when the first ran out of time on a busy PC.
const SLOW_LOOK_MS = 60_000

/** One look at every program now (the census script, at below-normal priority). null: it couldn't be read. */
export function readCensusNow(timeoutMs = 20_000): Promise<Proc[] | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve) => {
    try {
      const child = execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CENSUS_SCRIPT, 'utf16le').toString('base64')], { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null)
        const self = child.pid
        resolve(parseCensus(String(stdout)).filter((p) => p.pid !== self && p.ppid !== self))
      })
      try {
        if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        // Fine at normal priority.
      }
    } catch {
      resolve(null)
    }
  })
}

/**
 * Each census (freezeWatch.ts): record what is new, work out the footprint, then the sweep. The census rows are passed
 * in; nothing here reads the list again unless something is to be closed.
 */
export async function onCensus(procs: Proc[], now = Date.now(), takenAt = now): Promise<void> {
  const roots = rootsNow(procs)
  entries = observe(entries, procs, roots, now)
  last = { at: now, procs }
  // `takenAt`: when the census started (its rows are from then); a footprint taken later is kept (nextCpuBase).
  if (!foot || foot.at < takenAt) {
    try {
      const shell = roots.find((r) => r.kind === 'shell')?.pid
      foot = footprintOf(procs, { appPid: process.pid, shellPid: shell, hostPids: roots.filter((r) => r.kind === 'host').map((r) => r.pid), register: entries, before: cpuBefore, now: takenAt, cores: os.cpus().length })
      logFn('footprint', { total: foot.total, groups: foot.groups.map((g) => ({ k: g.key, n: g.n, s: g.sessions, mb: g.privMb || g.mb, c: g.cores })) })
    } catch (e) {
      logFn('footprint', { error: (e as Error).message })
    }
    tellLook({ procs, roots, register: entries, before: cpuBefore, takenAt })
  }
  cpuBefore = nextCpuBase(cpuBefore, takenAt, procs)
  if (stopsAllowed && !sweeping) {
    sweeping = true
    try {
      await sweep(procs, roots, now)
    } catch (e) {
      logFn('sweep', { error: (e as Error).message })
    } finally {
      sweeping = false
    }
  }
  save()
}

async function sweep(procs: Proc[], roots: RegRoot[], now: number): Promise<void> {
  const protect = protectedPids(roots)
  let plan = sweepPlan(entries, procs, now, { protect, facts: null })
  // Servers and scripts are closed only after a look at who uses them (browsers need none).
  if (plan.kept.length) {
    try {
      const { inUseFacts } = await import('./helperLeftovers')
      const u = await inUseFacts()
      if (!u.unsure.length) plan = sweepPlan(entries, procs, now, { protect, facts: u.facts, keepPorts: u.keep })
    } catch {
      // Without the look, only the browsers in the first plan go.
    }
  }
  if (!plan.stop.length) return
  // Too old a look to act on (the census can take a while): a fresh one decides next time.
  if (Date.now() - now > 60_000) return
  // Never a program that shows a window (the owner may be using it), nor one with such a program under it.
  const shown = await windowedNow(plan.stop.flatMap((i) => liveTree(procs, i.proc).map((p) => p.pid)))
  if (!shown) return
  const closed: string[] = []
  for (const item of plan.stop) {
    if (liveTree(procs, item.proc).some((p) => shown.has(p.pid))) {
      logFn('sweep-kept', { pid: item.proc.pid, name: item.proc.name, why: 'it shows a window' })
      continue
    }
    if (!(await stillSame(item.proc.pid, item.proc.created))) continue
    await killTree(item.proc.pid)
    logFn('closed', closeLine(item, now))
    closed.push(`${item.proc.name} ${item.proc.pid}`)
  }
  if (closed.length) noteFn(`Closed ${closed.length} leftover program${closed.length === 1 ? '' : 's'} whose work had ended: ${closed.slice(0, 4).join(', ')}${closed.length > 4 ? ', …' : ''}`)
}

// The program with this id is still the one that started at `created` (Windows: one quick Get-Process look).
function stillSame(pid: number, created: number): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(true)
  // No start time known: its id alone can't tell it from another program that reused it.
  if (!created) return Promise.resolve(false)
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `try{([DateTimeOffset](Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()}catch{''}`], { windowsHide: true, timeout: 10_000 }, (err, out) => {
      const ms = Number(String(out ?? '').trim())
      resolve(!err && Number.isFinite(ms) && ms > 0 && Math.abs(ms - created) < 1500)
    })
  })
}

// Which of these programs are really running now (procRegistryCore.runningScript: ended ones the census still lists are
// not). null: the look failed (then the census's word stands).
function runningNow(procs: readonly { pid: number; created: number }[]): Promise<Set<string> | null> {
  if (!procs.length) return Promise.resolve(new Set())
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', runningScript(procs.map((p) => p.pid))], { windowsHide: true, timeout: 15_000 }, (err, out) => resolve(err ? null : parseRunning(String(out ?? ''), procs)))
  })
}

// Which of these programs show a window now (procRegistryCore.windowedScript). null: the look failed (then nothing is
// closed by the sweep or a job's own end: a window may be the owner's).
function windowedNow(pids: readonly number[]): Promise<Set<number> | null> {
  if (!pids.length) return Promise.resolve(new Set())
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowedScript(pids)], { windowsHide: true, timeout: 15_000 }, (err, out) => resolve(err ? null : parseWindowed(String(out ?? ''))))
  })
}

export interface JobClose {
  closed: number // programs closed (tops: each with what runs under it)
  left: number // recorded programs of the job still running after the close (should be 0)
  kept: { pid: number; why: string }[]
}

/**
 * Closes a job's program and its whole recorded line (see SAFE-19), orphaned ones too (e.g. a headless browser whose
 * script already ended), plus what runs under them now. `unusedOnly`: only what
 * nothing uses (a job that ended by itself); otherwise everything (the owner pressed Stop). Never Evani.App, its window,
 * a helper host or a session. Checks afterwards and closes anything that survived.
 */
export async function closeJobTree(pid: number, o: { created?: number; unusedOnly?: boolean; why?: string; notBefore?: number } = {}): Promise<JobClose> {
  const none: JobClose = { closed: 0, left: 0, kept: [] }
  if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid || pid === process.ppid) return none
  let procs = await readCensusNow()
  if (!procs) {
    // The list couldn't be read in time (a busy PC): Stop still ends the job's own tree at once; then one slower look
    // traces, through the register, what had lost its parent (2026-11-08: a busy PC left one such program behind).
    if (!o.unusedOnly) await killTree(pid)
    procs = await readCensusNow(SLOW_LOOK_MS)
    if (!procs) {
      logFn('closed-job', { pid, why: o.why ?? null, unusedOnly: !!o.unusedOnly, census: 'unreadable', programs: 0 })
      return none
    }
  }
  const now = Date.now()
  const roots = rootsNow(procs)
  entries = observe(entries, procs, roots, now)
  const live = procs.find((p) => p.pid === pid && (!o.created || Math.abs(p.created - o.created) < 1500))
  // Its key: the live program's, else the register's record of it (it has ended, its programs may not have).
  const key = live ? keyOf(live) : o.created ? `${pid}:${o.created}` : entries.filter((e) => e.pid === pid).sort((a, b) => b.firstSeen - a.firstSeen)[0]?.key
  if (!key) return none
  // A program that started well before the job is not the job's (its id was reused, or the list was wrong).
  const tooOld = (created: number) => !!o.notBefore && created > 0 && created < o.notBefore
  if (tooOld(Number(key.slice(key.indexOf(':') + 1)))) {
    logFn('closed-job', { pid, key, why: o.why ?? null, skipped: 'started before the job', notBefore: o.notBefore, programs: 0 })
    return none
  }
  const protect = protectedPids(roots)
  const byPid = new Map(procs.map((p) => [p.pid, p] as const))
  let list = lineage(entries, procs, key).filter((p) => !protect.has(p.pid) && !isSession(p) && !isHostedName(p.name) && !tooOld(p.created))
  // Never something with a session or Evani.App under it, and never Evani.App's own programs (the window's WebView2,
  // the engine, a chat's launcher): what came down from the app, its shell or a helper host without passing a session.
  list = list.filter((p) => !liveTree(procs, p).some((x) => protect.has(x.pid) || isSession(x)) && !ownedByApp(p, byPid, protect))
  const kept: JobClose['kept'] = []
  if (o.unusedOnly && list.length) {
    // A job that ended by itself never takes a program the owner may be using: a desktop browser, File Explorer, or
    // anything showing a window (with what started it). Stop on the job still closes them.
    // A hidden test browser is never his, even when the window look fails (keptForOwner).
    const shown = await windowedNow(list.map((p) => p.pid))
    const keepTrees = keptForOwner(list, procs, shown)
    if (keepTrees.size) {
      for (const p of list.filter((x) => keepTrees.has(x.pid))) kept.push({ pid: p.pid, why: 'the owner may be using it (a window or his own browser)' })
      list = list.filter((p) => !keepTrees.has(p.pid))
    }
  }
  if (o.unusedOnly && list.length) {
    // Only what nothing uses: browsers always; others after the look at ports.
    try {
      const { inUseFacts } = await import('./helperLeftovers')
      const { shutdownPlan } = await import('./helperLeftoversCore')
      const u = await inUseFacts()
      if (u.unsure.length) {
        for (const p of list.filter((x) => !isAutomationBrowser(x))) kept.push({ pid: p.pid, why: 'a page’s server could not be told apart' })
        list = list.filter((x) => isAutomationBrowser(x))
      } else {
        const plan = shutdownPlan(list.map((p) => ({ pid: p.pid, ppid: p.ppid, startMs: p.created || undefined, cmd: p.cmd })), u.facts, u.keep)
        const keepPids = new Set(plan.kept.map((k) => k.proc.pid))
        for (const k of plan.kept) kept.push({ pid: k.proc.pid, why: k.why })
        list = list.filter((p) => !keepPids.has(p.pid))
      }
    } catch {
      list = list.filter((x) => isAutomationBrowser(x))
    }
  }
  // Only what really runs: one that has ended but is still listed is neither closed again nor counted as left.
  const runningBefore = await runningNow(list)
  if (runningBefore) list = list.filter((p) => runningBefore.has(keyOf(p)))
  if (!list.length) return { ...none, kept }
  const tops = topsOf(list)
  await Promise.all(tops.map((p) => killTree(p.pid)))
  // Anything that survived (taskkill can miss a program that changed parent meanwhile): once more, one by one.
  const runningAfter = await runningNow(list)
  let left: typeof list
  if (runningAfter) left = list.filter((p) => runningAfter.has(keyOf(p)))
  else {
    const after = (await readCensusNow()) ?? (await readCensusNow(SLOW_LOOK_MS))
    const want = new Set(list.map(keyOf))
    left = after ? after.filter((p) => want.has(keyOf(p))) : []
  }
  await Promise.all(left.map((p) => killTree(p.pid, { tree: false })))
  const runningLast = left.length ? await runningNow(left) : new Set<string>()
  const still = runningLast ? runningLast.size : left.length
  logFn('closed-job', { pid, key, why: o.why ?? null, unusedOnly: !!o.unusedOnly, programs: list.length, tops: tops.map((p) => `${p.name} ${p.pid}`).slice(0, 12), parentGone: list.filter((p) => !byPid.get(p.ppid)).length, survivors: left.length, still, kept })
  return { closed: tops.length, left: still, kept }
}

// The reasons a queue job ends with its programs done (computerQueueCore.ts release): then what they left can go.
const JOB_DONE = /^(its step finished|its background command ended|its programs have ended|its step ended before it started|stopped by you)$/

/**
 * A computer-queue job ended (computerQueue.ts): close what it left running. Its programs the queue's looks found, with
 * everything that came down from them (closeJobTree); and test browsers its helper's session started during the job
 * that have lost their parent (their script is gone, so nothing drives them). Stopped by the owner: everything; ended
 * by itself: only what nothing uses. Other ends (a slot given back while the command still runs) close nothing.
 */
export async function closeJobLeftovers(o: { pids?: readonly number[]; sessionPid?: number; since?: number; queuedAt?: number; why: string }): Promise<number> {
  if (!JOB_DONE.test(o.why)) return 0
  const stopped = o.why === 'stopped by you'
  // Its programs started after it was queued (procRegistryCore.jobNotBefore): an older one in the list is not its.
  const notBefore = jobNotBefore({ queuedAt: o.queuedAt, startedAt: o.since })
  let closed = 0
  for (const pid of o.pids ?? []) closed += (await closeJobTree(pid, { unusedOnly: !stopped, why: o.why, ...(notBefore ? { notBefore } : {}) })).closed
  // Browsers of its session started during the job (recorded at a census while their script still ran).
  if (!o.sessionPid) return closed
  const since = (o.since ?? 0) - 5000
  const mine = entries.filter((e) => e.session?.startsWith(`${o.sessionPid}:`) && e.goneAt === undefined && e.firstSeen >= since && isAutomationBrowser(e))
  if (!mine.length) return closed
  const procs = await readCensusNow()
  if (!procs) return closed
  const now = Date.now()
  entries = observe(entries, procs, rootsNow(procs), now)
  const byPid = new Map(procs.map((p) => [p.pid, p] as const))
  const keys = new Set(mine.map((e) => e.key))
  const orphans = procs.filter((p) => keys.has(keyOf(p)) && !(byPid.get(p.ppid) && !(byPid.get(p.ppid)!.created > p.created + 1000)))
  for (const p of orphans) closed += (await closeJobTree(p.pid, { created: p.created, unusedOnly: true, why: `${o.why}: its test browser lost its script`, ...(notBefore ? { notBefore } : {}) })).closed
  return closed
}

/**
 * A light look (the 2-second sampler, borrowed while heavy jobs run): records new programs and their line, so one that
 * starts a test browser and ends within seconds is still traced. Ids, parents and start times only: nothing is closed,
 * nothing is saved here (the 3-minute census does both).
 */
export function observeLight(procs: readonly { pid: number; ppid: number; name: string; created: string; cmd?: string }[], now = Date.now()): void {
  const list: Proc[] = procs.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, created: createdFromFileTime(p.created), mb: 0, cpuMs: 0, cmd: p.cmd ?? '' }))
  entries = observe(entries, list, rootsNow(list), now)
}

/** For tests and the check script: the register as it is. */
export function registerNow(): readonly RegEntry[] {
  return entries
}
/** For the check script: start from an empty register, with a log of its own. */
export function resetRegistry(o: { log?: LogFn; stops?: boolean } = {}): void {
  entries = []
  file = null
  last = null
  foot = null
  cpuBefore = null
  logFn = o.log ?? (() => {})
  stopsAllowed = !!o.stops
}
/** The last census this register saw (its time), for resource_check's "looked N s ago". */
export function lastLookAt(): number | null {
  return last?.at ?? null
}
