// The freeze watch: a small, always-on record of Evani.App's health, so a PC
// freeze can be pinned down afterwards (see freezeWatchCore.ts for why and
// what). Files, all in userData/logs:
//
//   health.log (+ .1, .2)      at most 12 MB: snapshots, process censuses, stalls, graphics
//                              process failures, windows not responding, sleep
//   last-activity.json         the last things Evani.App did, flushed to disk
//                              every few seconds by a worker thread (survives a
//                              hard power-off; read and logged on the next start)
//   last-activity.previous.json  the previous run's copy, when it didn't quit normally
//   exit.json                  how the last run ended (quit or Windows shutdown)
//   worker-processes.json      processes Evani.App's workers started (to spot
//                              what a finished worker left running)
//   process-registry.json      every program started under Evani.App, its window
//                              or a helper host, by id and start time, with the line
//                              it came down (procRegistry.ts: the leftover sweep)
//
// Off in headless test instances unless VIBEDECK_FREEZE_WATCH=1 (and even then
// it never stops a process).

import { app, powerMonitor, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import { Worker } from 'node:worker_threads'
import { headless } from './health'
import { heapLine, heapReading, heapStep, type HeapReading } from './heapWatchCore'
import { memoryPressure } from './memoryGuardCore'
import { killTree as killTreeLimited } from './killTree'
import { offThreadBounded } from './offThreadExecCore'
import { CLOSES_FILE, backToBack, noteUnexpectedClose, recordClose, recoveryFile } from './crashRestartCore'
import { closeOfRun, parseClose, type PcClose } from '../shared/pcHealth'
import { CAREFUL_MS, memoryNow, startCarefully } from './systemMemory'
import { isSmallMachine, snapshotLow, type SnapshotMemory } from './systemMemoryCore'
import { redactSecrets } from './secretRedact'
import { isTrailLine } from './browserTrailCore'
import { initRegistry, observeLight, onCensus } from './procRegistry'
import { onSamplerFrame } from './queueUsage'
import { liveHostRecords } from './helperHostRoots'
import { installSyncFsGuard, syncFsLine } from './syncFsGuardCore'
import { recentSlowTasks } from './lagWatchCore'
import { HANG_MS } from '../shared/lagSeverity'
import {
  addActivity,
  analyseCensus,
  CENSUS_EVERY_MS,
  CENSUS_GONE_CHECK_MS,
  CENSUS_SCRIPT,
  CENSUS_SOON_MS,
  CENSUS_TIMEOUT_MS,
  childGoneText,
  cpuPercent,
  cpuTimesOf,
  describeStall,
  LOG_KEEP,
  LOG_MAX_BYTES,
  logLine,
  logSizer,
  MARKER_EVERY_MS,
  MARKER_HEARTBEAT_MS,
  MARKER_SLOW_MS,
  MARKER_SYNC_MS,
  MARKER_WORKER_CODE,
  MAX_BROWSER_TRAIL,
  MAX_STALLS,
  parseCensus,
  pidAlive,
  previousRunReport,
  rotation,
  SNAPSHOT_EVERY_MS,
  stallKind,
  stallOf,
  stallTasks,
  stepLine,
  STACK_AFTER_MS,
  STACK_ALIVE_MS,
  STACK_KEEP,
  STACK_MAX_DUMPS,
  STACK_QUICK_GAP_MS,
  STACK_QUICK_MAX,
  STACK_QUICK_MS,
  STACK_QUICK_PER_HOUR,
  STACK_WORKER_CODE,
  stacksDuring,
  type StackSample,
  STALL_MS,
  summarizeMetrics,
  TICK_MS,
  type Activity,
  type AppMetric,
  type ExitNote,
  type Known,
  type Marker,
  type Proc,
  type Stall
} from './freezeWatchCore'

const enabled = !headless || process.env.VIBEDECK_FREEZE_WATCH === '1'
// Test instances with the watch on: quicker clocks, never stop anything.
const fast = headless && process.env.VIBEDECK_FREEZE_WATCH === '1'

let started = false
let activities: Activity[] = []
let browserTrail: Activity[] = [] // the Browser tab's last steps (browserTrailCore.ts), kept apart from the rest
let stalls: Stall[] = []
const workerStalls: Stall[] = []
const sleeps: { from: number; to: number }[] = []
let asleepSince: number | null = null
let worker: Worker | null = null
let lastSnapshot: Record<string, unknown> | null = null
let lastCensus: Record<string, unknown> | null = null
let known: Known[] = []
let censusBefore: { at: number; cpuMs: Map<string, number> } | null = null
let censusRunning = false
let lastCensusAt = 0
let prevCpus = os.cpus()
let mainLagMax = 0
let workerLagMax = 0
let exitWritten = false
// The main process's JavaScript memory (heapWatchCore.ts): the last reading and the last band noted in the trail.
let lastHeap: HeapReading | null = null
let heapBandNoted = -1

const dir = () => path.join(app.getPath('userData'), 'logs')
const file = (name: string) => path.join(dir(), name)

// ---- The log ----

// Serialize appends and rotation off the event loop. A blocked drive only holds one batch and a bounded backlog.
const logSize = logSizer(LOG_MAX_BYTES)
const pendingLog: string[] = []
let logging = false
let droppedLogLines = 0

function log(kind: string, data: unknown): void {
  if (!enabled) return
  if (pendingLog.length >= 128) {
    droppedLogLines++
    return
  }
  try { pendingLog.push(redactSecrets(logLine(kind, data, Date.now()))) } catch { return }
  if (!logging) void flushLog()
}

async function flushLog(): Promise<void> {
  logging = true
  try {
    const f = file('health.log')
    while (pendingLog.length) {
      const line = pendingLog.shift()!
      const size = logSize.needsSize() ? (await fs.promises.stat(f).catch(() => undefined))?.size ?? 0 : 0
      if (logSize.full(() => size)) {
        const r = rotation(f, LOG_KEEP)
        await fs.promises.rm(r.drop, { force: true })
        for (const [from, to] of r.moves) {
          await fs.promises.rename(from, to).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
        }
        logSize.rotated()
      }
      const skipped = droppedLogLines ? logLine('watch', { droppedLogLines }, Date.now()) : ''
      droppedLogLines = 0
      const batch = skipped + line
      try {
        await fs.promises.appendFile(f, batch)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        await fs.promises.mkdir(dir(), { recursive: true })
        await fs.promises.appendFile(f, batch)
      }
      logSize.wrote(Buffer.byteLength(batch))
    }
  } catch {
    logSize.forget()
    droppedLogLines += pendingLog.length + 1
    pendingLog.length = 0
  } finally {
    logging = false
  }
}

// A line in health.log from elsewhere (lagWatch.ts: stalls of the main process and window).
export function healthLog(kind: string, data: unknown): void {
  log(kind, data)
}

// ---- What Evani.App is doing (the marker) ----

// flush: on disk at once (well, within a fifth of a second), not with the next save a few seconds
// later: for the steps a crash may follow straight away (the Browser tab's, browserTrailCore.ts).
export function noteActivity(what: string, o: { flush?: boolean } = {}): void {
  if (!enabled) return
  const clean = redactSecrets(what)
  const at = Date.now()
  activities = addActivity(activities, clean, at)
  // The Browser tab's own last steps are kept apart too, so a burst of helpers' steps can't push them out.
  if (isTrailLine(clean)) browserTrail = addActivity(browserTrail, clean, at, MAX_BROWSER_TRAIL)
  postMarker(!!o.flush)
}

// One state message with the marker's thread at a time (it answers "took"): while the drive holds that thread's save,
// only the newest state waits here, never a queue of copies (17 Nov 2026 disk watch: held 33–46 s).
let markerBusy = false
let markerWaiting: { flush: boolean } | null = null
function postMarker(flush: boolean): void {
  if (!worker) return
  if (markerBusy) {
    markerWaiting = { flush: flush || !!markerWaiting?.flush }
    return
  }
  markerBusy = true
  worker.postMessage({ type: 'state', state: { activities, browser: browserTrail }, ...(flush ? { flush: true } : {}) })
}

// A worker's or orchestrator's step (activity.ts hook events).
export function noteStep(project: string, agent: string, tool: string, input: unknown): void {
  if (!enabled || !tool) return
  noteActivity(stepLine(project, agent, tool, input))
}

function startWorker(state: Marker): void {
  try {
    worker = new Worker(MARKER_WORKER_CODE, {
      eval: true,
      workerData: { file: file('last-activity.json'), tick: TICK_MS, stallMs: STALL_MS, every: MARKER_EVERY_MS, heartbeat: MARKER_HEARTBEAT_MS, syncEvery: MARKER_SYNC_MS, slowMs: MARKER_SLOW_MS, state },
      resourceLimits: { maxOldGenerationSizeMb: 32 }
    })
    worker.unref()
    worker.on('message', (m: { type: string; ms?: number; stall?: Stall; durable?: boolean }) => {
      if (m.type === 'took') {
        markerBusy = false
        const next = markerWaiting
        markerWaiting = null
        if (next) postMarker(next.flush)
      } else if (m.type === 'slow-save' && m.ms) log('slow-save', { file: 'last-activity.json', ms: m.ms, flushed: !!m.durable, note: `The drive held the activity marker's save for ${Math.round(m.ms / 1000)} s; Evani.App kept working meanwhile.` })
      else if (m.type === 'lag' && m.ms) workerLagMax = Math.max(workerLagMax, m.ms)
      else if (m.type === 'stall' && m.stall) {
        workerStalls.push(m.stall)
        if (workerStalls.length > MAX_STALLS) workerStalls.shift()
      }
    })
    worker.on('error', (e) => log('watch', `the marker thread stopped: ${e.message}`))
  } catch (e) {
    log('watch', `couldn't start the marker thread: ${(e as Error).message}`)
  }
}

// What the main thread is stuck in, once it has been for STACK_AFTER_MS (written to the log), and from STACK_QUICK_MS
// into any stall (handed here for the stall's lag line: stallStacks) (freezeWatchCore.ts STACK_WORKER_CODE).
// VIBEDECK_STALL_STACK_MS sets the first time (tests), VIBEDECK_STALL_QUICK_MS the second; 0 turns each off.
let stackSamples: StackSample[] = []
const msEnv = (name: string, fallback: number): number => {
  const v = process.env[name]
  return v !== undefined && /^\d+$/.test(v) ? Number(v) : fallback
}
function startStackWorker(): void {
  const afterMs = msEnv('VIBEDECK_STALL_STACK_MS', STACK_AFTER_MS)
  const quickMs = msEnv('VIBEDECK_STALL_QUICK_MS', STACK_QUICK_MS)
  if (!afterMs && !quickMs) return
  try {
    fs.mkdirSync(dir(), { recursive: true })
    const w = new Worker(STACK_WORKER_CODE, {
      eval: true,
      workerData: { out: file('health.log'), hangMs: HANG_MS, afterMs: afterMs || Number.MAX_SAFE_INTEGER, maxDumps: afterMs ? STACK_MAX_DUMPS : 0, quickMs, quickGapMs: STACK_QUICK_GAP_MS, quickMax: STACK_QUICK_MAX, quickPerHour: STACK_QUICK_PER_HOUR },
      resourceLimits: { maxOldGenerationSizeMb: 32 }
    })
    w.unref()
    w.on('error', (e) => log('watch', `the stall-stack thread stopped: ${e.message}`))
    w.on('message', (m: { type?: string } & Partial<StackSample>) => {
      if (m?.type !== 'stack' || typeof m.at !== 'number' || !Array.isArray(m.frames)) return
      stackSamples = [...stackSamples, { at: m.at, since: Number(m.since) || m.at, frames: m.frames.map(String) }].slice(-STACK_KEEP)
    })
    setInterval(() => w.postMessage('alive'), STACK_ALIVE_MS).unref?.()
  } catch (e) {
    log('watch', `couldn't start the stall-stack thread: ${(e as Error).message}`)
  }
}

// The stacks the stall-stack thread took during [from, to] (wall-clock ms), for a stall's lag line (lagWatch.ts).
export function stallStacks(from: number, to: number): { atMs: number; frames: string[] }[] {
  return stacksDuring(stackSamples, from, to)
}

// Windows ending the session, then Evani.App quitting moments later, is one
// shutdown or restart (kept as such: a forced restart after a freeze goes this
// way). A quit long after a cancelled shutdown is a normal quit.
let windowsEndAt = 0
function writeExit(how: ExitNote['how']): void {
  if (!started) return
  if (exitWritten && !(how === 'quit' && windowsEndAt && Date.now() - windowsEndAt > 60_000)) return
  exitWritten = true
  if (how === 'windows-shutdown') windowsEndAt = Date.now()
  try {
    const note: ExitNote = { pid: process.pid, at: Date.now(), how }
    fs.writeFileSync(file('exit.json'), JSON.stringify(note))
  } catch {
    // Next start then reports this run as not closed normally.
  }
  log('exit', how === 'quit' ? 'Evani.App quit' : 'Windows is shutting down or restarting')
}

// ---- Stalls (the main thread's clock) ----

function startClock(): void {
  let expected = Date.now() + TICK_MS
  setInterval(() => {
    const now = Date.now()
    const late = now - expected
    expected = now + TICK_MS
    mainLagMax = Math.max(mainLagMax, late)
    watchHeap(now)
    const s = stallOf(now - late, now)
    if (!s) return
    // The worker thread's report of the same stretch arrives just after.
    setTimeout(() => {
      const kind = stallKind(s, workerStalls, sleeps)
      if (kind === 'sleep') return
      const text = describeStall(kind, s)
      stalls = [...stalls, s].slice(-MAX_STALLS)
      worker?.postMessage({ type: 'state', state: { stalls } })
      // What held the main thread, when it was a named task (an Evani.commons board read, sent-message views...).
      const during = kind === 'vibedeck' ? stallTasks(s, recentSlowTasks(), Date.now(), performance.now()) : []
      log('stall', { kind, from: new Date(s.from).toISOString(), seconds: Math.round(s.ms / 1000), text, ...(during.length ? { during } : {}) })
      noteActivity(text)
      censusSoon('after a stall')
    }, 1500).unref?.()
  }, TICK_MS).unref?.()
}

// ---- The main process's JavaScript memory (every tick: a few microseconds) ----

// Past 70, 80 and 90 percent of its limit, a line in the crash trail (flushed at once) and the health log, and the reading
// in the marker; the reading also rides on every snapshot. Running out of it closes the whole app (heapWatchCore.ts).
function watchHeap(now: number): void {
  try {
    const r = heapReading(v8.getHeapStatistics(), now)
    if (!r) return
    lastHeap = r
    const step = heapStep(r, heapBandNoted)
    if (step.band < heapBandNoted) heapBandNoted = step.band
    if (!step.note) return
    heapBandNoted = step.band
    worker?.postMessage({ type: 'state', state: { heap: r } })
    // What holds it (V8's spaces and the registered holders, biggest first), and from 80 percent the holders let go
    // (memoryGuardCore.ts): in the health log and the crash trail, so the next report names them.
    const summary = memoryPressure(r)
    log('heap', { usedMB: r.usedMB, limitMB: r.limitMB, text: heapLine(r), summary })
    noteActivity(summary, { flush: true })
  } catch {
    // The watch must never be the thing that fails.
  }
}

// ---- Snapshots (every 30 s, in-process: cheap) ----

function snapshot(): void {
  try {
    const vd = summarizeMetrics(app.getAppMetrics() as unknown as AppMetric[])
    const cpus = os.cpus()
    const pcCpu = cpuPercent(prevCpus, cpus)
    prevCpus = cpus
    // availMB: what the computer can really spare (on a Mac, macOS's own figure; freeMB alone sits near
    // zero on a healthy Mac); pressure and swap on macOS (systemMemoryCore.ts).
    const mem = memoryNow()
    lastSnapshot = {
      vd,
      pc: {
        cpu: pcCpu,
        freeMB: Math.round(mem.freeBytes / 1048576),
        totalMB: Math.round(mem.totalBytes / 1048576),
        availMB: Math.round(mem.availBytes / 1048576),
        ...(mem.pressure ? { pressure: mem.pressure } : {}),
        ...(typeof mem.swapUsedMB === 'number' ? { swapUsedMB: mem.swapUsedMB } : {})
      },
      lagMs: { main: Math.max(0, mainLagMax), worker: Math.max(0, workerLagMax) },
      ...(lastHeap ? { heap: { usedMB: lastHeap.usedMB, limitMB: lastHeap.limitMB } } : {}),
      census: lastCensus
    }
    mainLagMax = 0
    workerLagMax = 0
    log('snapshot', lastSnapshot)
    worker?.postMessage({ type: 'state', state: { snapshot: lastSnapshot, ...(lastHeap ? { heap: lastHeap } : {}) } })
  } catch (e) {
    log('watch', `snapshot failed: ${(e as Error).message}`)
  }
}

// ---- The census (every 3 min, one PowerShell call; it also feeds the register and the leftover sweep) ----

const powershell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// taskkill with a time limit (killTree.ts): a stuck taskkill is ended, never left running.
function killTree(pid: number): Promise<boolean> {
  return killTreeLimited(pid)
}

function censusSoon(reason: string): void {
  if (Date.now() - lastCensusAt >= CENSUS_SOON_MS) runCensus(reason)
}

function runCensus(reason: string): void {
  if (censusRunning || process.platform !== 'win32') return
  censusRunning = true
  lastCensusAt = Date.now()
  const t0 = Date.now()
  // Started from the command thread (offThreadExecCore.ts), below normal priority, ended with what it started at its
  // limit: its start on this thread held the main thread up to 5 s on a busy PC (21 Nov 2026,
  // scripts/load-stall-check.mjs). Here as before only when there is no worker.
  const off = offThreadBounded(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CENSUS_SCRIPT, 'utf16le').toString('base64')], {
    timeoutMs: CENSUS_TIMEOUT_MS, maxBytes: 8_000_000, maxErrBytes: 4096, lowPriority: true
  })
  if (off) {
    void off.then((r) => {
      censusRunning = false
      const ms = Date.now() - t0
      if (r.timedOut) {
        log('census', { reason, error: `listing the PC's processes took over ${CENSUS_TIMEOUT_MS / 1000}s` })
        noteActivity(`Listing the PC's processes took over ${CENSUS_TIMEOUT_MS / 1000}s`)
        return
      }
      if (r.error) return log('census', { reason, error: r.error })
      // Not counting the census itself (its PowerShell and console host).
      handleCensus(parseCensus(r.stdout).filter((p) => p.pid !== r.pid && p.ppid !== r.pid), reason, ms)
    }, (e) => {
      censusRunning = false
      log('census', { reason, error: String((e as Error)?.message ?? e) })
    })
    return
  }
  let out = ''
  let timedOut = false
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CENSUS_SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch (e) {
    censusRunning = false
    log('census', { reason, error: (e as Error).message })
    return
  }
  // It never competes with you for the CPU.
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // Fine at normal priority.
  }
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (d: string) => {
    if (out.length < 8_000_000) out += d
  })
  let finished = false
  const timer = setTimeout(() => {
    timedOut = true
    const pid = child.pid
    // One census at a time: censusRunning stays set until the old one is really gone (its 'close', or a check that
    // its process no longer exists), retrying the kill, so a stuck one can never overlap the next.
    const untilGone = (): void => {
      void (pid ? killTree(pid) : Promise.resolve(false)).then(() => {
        const later = setTimeout(() => {
          if (finished) return
          if (pidAlive(pid)) return untilGone()
          finished = true
          censusRunning = false
          log('census', { reason, error: 'the stuck census was ended late' })
        }, CENSUS_GONE_CHECK_MS)
        later.unref?.()
      })
    }
    untilGone()
  }, CENSUS_TIMEOUT_MS)
  timer.unref?.()
  child.on('error', () => {})
  child.on('close', () => {
    clearTimeout(timer)
    if (finished) return
    finished = true
    censusRunning = false
    const ms = Date.now() - t0
    if (timedOut) {
      // Itself a sign: listing processes normally takes about 2 seconds.
      log('census', { reason, error: `listing the PC's processes took over ${CENSUS_TIMEOUT_MS / 1000}s` })
      noteActivity(`Listing the PC's processes took over ${CENSUS_TIMEOUT_MS / 1000}s`)
      return
    }
    // Not counting the census itself (its PowerShell and console host).
    const self = child.pid
    handleCensus(parseCensus(out).filter((p) => p.pid !== self && p.ppid !== self), reason, ms)
  })
}

function handleCensus(procs: Proc[], reason: string, ms: number): void {
  if (!procs.length) return log('census', { reason, error: 'no processes listed' })
  const now = Date.now()
  // Its rows are from when it started, not when it answered (a census can take 5-20 s on a busy PC): CPU figures are
  // worked out over the time between two starts (footprintCore.ts MIN_CPU_WINDOW_MS says why).
  const takenAt = now - Math.max(0, ms)
  const r = analyseCensus(procs, { mainPid: process.pid, now: takenAt, known, before: censusBefore, cores: os.cpus().length })
  censusBefore = { at: takenAt, cpuMs: cpuTimesOf(procs) }
  known = r.known
  try {
    fs.writeFileSync(file('worker-processes.json'), JSON.stringify(known))
  } catch {
    // Only matters across restarts.
  }
  lastCensus = { at: new Date(now).toISOString(), tree: r.tree, sessions: r.sessions, emulators: r.emulators.length, headless: r.headless.length, orphans: r.orphans.length }
  log('census', {
    reason,
    ms,
    vibedeck: { procs: r.tree, sessions: r.sessions, mb: r.treeMb, byName: r.byName },
    pc: { procs: r.pcProcs },
    busiest: r.busiest,
    emulators: r.emulators,
    headless: r.headless,
    orphans: r.orphans
  })
  if (r.orphans.length) noteActivity(`${r.orphans.length} process(es) left running by finished workers: ${r.orphans.slice(0, 4).map((o) => `${o.name} ${o.pid}`).join(', ')}`)
  // The register of every program Evani.App started, its footprint, and the leftover sweep (procRegistry.ts). It
  // closes what the old rule here did (a headless browser a finished worker left for an hour) and more: what a helper
  // on the helper host left, and what lost its parent on the way. Test instances record but never close.
  void onCensus(procs, now, takenAt).catch((e) => log('sweep', { error: (e as Error).message }))
}

// ---- Start ----

function readJson<T>(name: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8')) as T
  } catch {
    return null
  }
}

// The last unexpected close, for the other PC's health view (shared/pcHealth.ts, sent in the sync hello): kept in
// logs/last-close.json so a normal restart after it doesn't forget it, and the unexpected closes' times
// (unexpected-closes.json) for "N times in the last day". Read once at start.
const LAST_CLOSE_FILE = 'last-close.json'
let lastClose: PcClose | null = null
let closeTimes: number[] = []
export function lastUnexpectedClose(now = Date.now()): { close: PcClose | null; closes24h: number } {
  return { close: lastClose, closes24h: closeTimes.filter((t) => now - t >= 0 && now - t < 86_400_000).length }
}
function noteLastClose(prev: Marker | null, exit: ExitNote | null, bootAt: number): void {
  try {
    const c = closeOfRun(prev, exit, process.pid, bootAt)
    if (c) {
      lastClose = { ...c, doing: redactSecrets(c.doing) }
      fs.writeFileSync(file(LAST_CLOSE_FILE), JSON.stringify(lastClose))
    } else lastClose = parseClose(readJson<unknown>(LAST_CLOSE_FILE), Date.now())
    const list = readJson<unknown>(CLOSES_FILE)
    closeTimes = Array.isArray(list) ? list.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)) : []
  } catch {
    // The health note goes without it.
  }
}

export function startFreezeWatch(): void {
  if (!enabled || started) return
  started = true
  try {
    fs.mkdirSync(dir(), { recursive: true })
  } catch {
    // log() retries.
  }
  // How did the last run end? (Read before this run's marker replaces it.)
  const prev = readJson<Marker>('last-activity.json')
  const exit = readJson<ExitNote>('exit.json')
  const bootAt = Date.now() - os.uptime() * 1000
  const report = previousRunReport(prev, exit, process.pid, bootAt)
  if (report) {
    log('previous-run', report)
    // This launch is a recovery: no "Update now" before the interrupted work is going again (crashRestartCore.ts).
    noteUnexpectedClose(recoveryFile(path.join(app.getPath('userData'), 'update')), report)
    try {
      fs.copyFileSync(file('last-activity.json'), file('last-activity.previous.json'))
    } catch {
      // The report is in the log.
    }
    // Closed unexpectedly again soon after the last time (not the PC going down): on a small
    // computer, or one that was short of memory, start carefully (crashRestartCore.ts backToBack).
    const pcWentDown = (exit?.pid === prev!.pid && exit.how === 'windows-shutdown') || prev!.heartbeatAt < bootAt
    if (!pcWentDown) {
      const closes = recordClose(dir(), prev!.heartbeatAt)
      const pc = (prev!.snapshot as { pc?: SnapshotMemory } | undefined)?.pc
      const low = snapshotLow(pc, process.platform)
      if (backToBack(closes, Date.now()) && (isSmallMachine(os.totalmem()) || low !== 'no')) {
        const why = 'Evani.App closed unexpectedly twice in a short time, so it starts carefully'
        startCarefully(why)
        log('careful-start', { closes: closes.slice(-2).map((t) => new Date(t).toISOString()), totalMB: Math.round(os.totalmem() / 1048576), lowMemory: low, minutes: CAREFUL_MS / 60_000 })
        noteActivity(`${why}: one heavy job at a time for ${CAREFUL_MS / 60_000} minutes`)
      }
    }
  }
  noteLastClose(prev, exit, bootAt)
  known = readJson<Known[]>('worker-processes.json') ?? []
  initRegistry({ file: file('process-registry.json'), log, note: noteActivity, stops: !fast, hosts: () => liveHostRecords() })
  // While heavy jobs run the computer queue lends the register its 2-second sampler (queueUsage.ts), so short-lived
  // scripts are traced too; between them, the census above.
  onSamplerFrame((procs) => observeLight(procs))
  log('start', {
    pid: process.pid,
    version: app.getVersion(),
    electron: process.versions.electron,
    windowsStarted: new Date(bootAt).toISOString(),
    // How long this process ran before the app's code was loaded and ready: what an update's 60 s health wait is
    // mostly spent on (10 Dec 2026: 57 s, a start-up sweep, shredLeftovers.ts).
    loadedAfterMs: Math.round(process.uptime() * 1000),
    cores: os.cpus().length,
    totalMB: Math.round(os.totalmem() / 1048576)
  })

  const state: Marker = { pid: process.pid, startedAt: Date.now(), heartbeatAt: Date.now(), activities: [], stalls: [] }
  startWorker(state)
  startStackWorker()
  startClock()
  // A turn of the main thread that waits over ~200 ms in blocking file calls (a folder walk) gets a line of its own
  // (syncFsGuardCore.ts; freeze fix, 2026-12-09). VIBEDECK_SYNC_FS_GUARD=0 leaves it off.
  if (process.env.VIBEDECK_SYNC_FS_GUARD !== '0') {
    try {
      installSyncFsGuard(fs as unknown as Record<string, unknown>, { report: (r) => log('sync-fs', syncFsLine(r)) })
    } catch (e) {
      log('watch', `couldn't start the blocking file call guard: ${(e as Error).message}`)
    }
  }
  noteActivity('Evani.App started')

  const every = (ms: number, fn: () => void) => setInterval(fn, fast ? Math.min(ms, 10_000) : ms).unref?.()
  every(SNAPSHOT_EVERY_MS, snapshot)
  every(CENSUS_EVERY_MS, () => runCensus('every 3 minutes'))
  setTimeout(() => runCensus('after start'), fast ? 3000 : 20_000).unref?.()

  // Evani.App's graphics process (and other helpers) failing.
  app.on('child-process-gone', (_e, d) => {
    const text = childGoneText(d)
    // pages, webview2Reason: the Rust shell's (rust-shell/bridge/shim/processGone.cjs), one line per stop.
    const x = d as typeof d & { pages?: number; webview2Reason?: string }
    log('child-gone', { type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name, serviceName: d.serviceName, pages: x.pages, webview2Reason: x.webview2Reason, text })
    noteActivity(text)
    if (d.type === 'GPU') censusSoon('after the graphics process failed')
  })
  app.on('render-process-gone', (_e, wc, d) => {
    let url = ''
    try {
      url = wc.getURL().slice(0, 120)
    } catch {
      // Gone.
    }
    log('page-gone', { reason: d.reason, exitCode: d.exitCode, url })
  })

  // Sleep isn't a stall; locking and unlocking help read the log.
  powerMonitor.on('suspend', () => {
    asleepSince = Date.now()
    log('power', 'the PC is going to sleep')
    noteActivity('The PC went to sleep')
  })
  powerMonitor.on('resume', () => {
    const now = Date.now()
    sleeps.push({ from: asleepSince ?? now - 60_000, to: now })
    if (sleeps.length > MAX_STALLS) sleeps.shift()
    asleepSince = null
    log('power', 'the PC woke up')
    noteActivity('The PC woke up')
  })
  powerMonitor.on('lock-screen', () => log('power', 'screen locked'))
  powerMonitor.on('unlock-screen', () => log('power', 'screen unlocked'))

  app.on('will-quit', () => writeExit('quit'))
  process.on('exit', () => writeExit('quit'))
}

// The main window: not responding (its page is stuck), and Windows ending the session.
export function watchWindowFreezes(win: BrowserWindow): void {
  if (!enabled) return
  win.on('unresponsive', () => {
    log('window', "Evani.App's window stopped responding")
    noteActivity("Evani.App's window stopped responding")
    censusSoon('window not responding')
  })
  win.on('responsive', () => {
    log('window', "Evani.App's window is responding again")
    noteActivity("Evani.App's window is responding again")
  })
  win.on('session-end', () => writeExit('windows-shutdown'))
}
