// The computer queue's live numbers, wired up (the reading and adding up: queueUsageCore.ts; the words:
// src/shared/queueUsage.ts). Only while the panel is open: the window asks with computerQueue:watchUsage and renews
// that every 10 seconds; without a renewal for 25 seconds (or when it says it closed) the sampler stops.
//
//   Windows  one long-running hidden PowerShell (queueUsageScript.ts) at below-normal priority prints every program's
//            CPU time, memory and graphics load every 2 seconds, straight from Windows (no WMI, no new process per
//            look; about 0.02% of a 16-core PC). It ends by itself if Evani.App goes.
//   macOS    one long-running `top -l 0 -s 2` (per-program CPU and memory); a program started straight under a session
//            gets one `ps` look for its command line and start time. The graphics card from ioreg, every 10 seconds.
//   Other    the whole computer only (CPU and memory from Node, the graphics card from nvidia-smi when it is there).
// Each new look is sent to the window as computerQueue:usage.

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { app, type WebContents } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import { USAGE_EVERY_MS, USAGE_FIRST_GAP_MS, USAGE_LEASE_MS, USAGE_LINGER_MS, unknownCell, type QueueUsageView, type UsageCell } from '../shared/queueUsage'
import { computerQueueView } from './computerQueue'
import { cpuPercentBetween, cpuTimesOf, type CpuTimes } from './resourceCheckCore'
import { createSampler } from './resourceSample'
import { gpuPickNow } from './gpuPickNow'
import { NOTES, TOP_ARGS, appRootOf, buildView, isSessionName, parseTopSample, parseWindowsBlock, procKey, takeBlocks, takeTopSamples, type Frame, type ProcSnap } from './queueUsageCore'
import { WINDOWS_SAMPLER_SCRIPT } from './queueUsageScript'
import { liveHostRecords } from './helperHostRoots'
import { getState } from './store'
import { memoryNow } from './systemMemory'

const log = (line: string) => console.log(`[queue usage] ${line}`)
const RESTART_GAP_MS = 30_000
const MACHINE_GPU_EVERY_MS = 10_000

let ui: WebContents | null = null
let leaseUntil = 0
let child: ChildProcess | null = null
let lastStartTry = 0
let buffer = ''
let prev: Frame | null = null
let cur: Frame | null = null
let gpuPerProgram = false
let lastFrameAt = 0
let timer: ReturnType<typeof setInterval> | null = null
let lastCpu: CpuTimes | null = null
let machineCpu: number | null = null
let latest: QueueUsageView | null = null
const cmds = new Map<string, string>() // pid:start → command line (programs straight under a session)
const macStarts = new Map<number, number>() // pid → start ms (macOS, from ps)
const kept = new Map<string, string>() // queue entry id → its shell's pid:start
const machineGpuSampler = createSampler({ cards: () => gpuPickNow().cards })
let machineGpu: UsageCell = unknownCell(NOTES.starting)
let machineGpuAt = 0

export function setQueueUsageUi(webContents: WebContents): void {
  ui = webContents
}

const watching = (): boolean => Date.now() < leaseUntil
// The process register (procRegistry.ts) borrows the same sampler while heavy jobs run (2026-11-08), so a script that
// starts a test browser and ends within seconds is still traced to its job: its own lease, and each look is handed on.
let registerUntil = 0
const frameListeners: ((procs: readonly ProcSnap[]) => void)[] = []
const anyLease = (): boolean => watching() || Date.now() < registerUntil
/** Each look the sampler takes (every USAGE_EVERY_MS while anyone holds a lease): every program's id, parent and start. */
export function onSamplerFrame(fn: (procs: readonly ProcSnap[]) => void): void {
  frameListeners.push(fn)
}
/** The register's lease: the sampler runs at least `ms` more (renewed by each call; the panel's lease is its own). */
export function leaseSamplerFor(ms: number): void {
  if (process.platform !== 'win32') return
  registerUntil = Math.max(registerUntil, Date.now() + ms)
  if (!timer) {
    lastCpu = cpuTimesOf(os.cpus())
    timer = setInterval(loop, USAGE_EVERY_MS)
    timer.unref?.()
    startSampler()
  }
}

// ---- The sampler ----

function scriptFile(): string {
  let dir: string
  try { dir = app.getPath('userData') } catch { dir = os.tmpdir() }
  const f = path.join(dir, 'queue-usage-sampler.ps1')
  try {
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== WINDOWS_SAMPLER_SCRIPT) fs.writeFileSync(f, WINDOWS_SAMPLER_SCRIPT)
  } catch { /* the start below fails and is reported as "not running" */ }
  return f
}

function onFrame(frame: Frame): void {
  prev = cur
  cur = frame
  lastFrameAt = Date.now()
  for (const l of frameListeners) try { l(frame.procs) } catch { /* a listener never stops the sampler */ }
  publish()
}

function startSampler(): void {
  if (child || Date.now() - lastStartTry < RESTART_GAP_MS) return
  if (process.platform !== 'win32' && process.platform !== 'darwin') return
  lastStartTry = Date.now()
  buffer = ''
  prev = cur = null
  let proc: ChildProcess
  try {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      proc = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile(), '-Parent', String(process.pid), '-Every', String(USAGE_EVERY_MS), '-First', String(USAGE_FIRST_GAP_MS)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } else {
      proc = spawn('top', TOP_ARGS, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    }
  } catch (e) {
    log(`couldn't start the sampler: ${(e as Error).message}`)
    return
  }
  child = proc
  try { if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* runs at normal priority */ }
  log(`sampler started (pid ${proc.pid})`)
  proc.stdout?.setEncoding('utf8')
  proc.stdout?.on('data', (d: string) => {
    buffer += d
    if (buffer.length > 8 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024) // never grows without end
    if (process.platform === 'win32') {
      if (buffer.startsWith('H|')) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) return
        buffer = buffer.slice(nl + 1)
      }
      const { blocks, rest } = takeBlocks(buffer)
      buffer = rest
      const last = blocks.length ? parseWindowsBlock(blocks[blocks.length - 1]) : null
      if (!last) return
      for (const [k, c] of last.cmds) cmds.set(k, c)
      gpuPerProgram = last.gpuOk
      for (const p of last.frame.procs) {
        const c = cmds.get(procKey(p))
        if (c !== undefined) p.cmd = c
      }
      onFrame(last.frame)
    } else {
      const { samples, rest } = takeTopSamples(buffer)
      buffer = rest
      const frame = samples.length ? parseTopSample(samples[samples.length - 1], Date.now()) : null
      if (frame) void enrichMac(frame).then(() => onFrame(frame))
    }
  })
  proc.on('error', () => undefined)
  proc.on('exit', (code) => {
    if (child === proc) child = null
    prev = cur = null
    if (anyLease()) log(`sampler ended (${code ?? 'signal'}) while ${watching() ? 'the panel is open' : 'heavy jobs run'}`)
  })
}

// macOS: the command line and start time of programs straight under a session or without a parent, once each.
async function enrichMac(frame: Frame): Promise<void> {
  const byPid = new Map(frame.procs.map((p) => [p.pid, p]))
  // Straight under a session, or with no parent left (launchd's children: a helper's leftover test or build), once each.
  const fresh = frame.procs.filter((p) => (isSessionName(byPid.get(p.ppid)?.name ?? '') || p.ppid <= 1) && !cmds.has(`${p.pid}:`)).map((p) => p.pid)
  if (fresh.length) {
    const out = await new Promise<string>((resolve) => {
      execFile('ps', ['-o', 'pid=,lstart=,command=', '-p', fresh.slice(0, 150).join(',')], { windowsHide: true, timeout: 4000 }, (_e, stdout) => resolve(String(stdout ?? '')))
    })
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line)
      if (!m) continue
      const ms = Date.parse(m[2].replace(/\s+/g, ' '))
      if (Number.isFinite(ms)) macStarts.set(Number(m[1]), ms)
      cmds.set(`${m[1]}:`, m[3])
    }
    for (const pid of fresh) if (!cmds.has(`${pid}:`)) cmds.set(`${pid}:`, '')
  }
  for (const p of frame.procs) {
    const c = cmds.get(`${p.pid}:`)
    if (c) p.cmd = c
    const s = macStarts.get(p.pid)
    if (s !== undefined) p.startMs = s
  }
  if (cmds.size > 2000) cmds.clear()
}

function stopSampler(): void {
  const c = child
  child = null
  prev = cur = null
  buffer = ''
  if (c && c.exitCode === null) {
    try { c.kill() } catch { /* already gone */ }
    log(`sampler stopped (pid ${c.pid})`)
  }
}

// ---- Each look ----

function sampleMachine(): void {
  const now = cpuTimesOf(os.cpus())
  if (lastCpu) machineCpu = cpuPercentBetween(lastCpu, now) ?? machineCpu
  lastCpu = now
  // The whole graphics card, when the per-program counters can't say: nvidia-smi or ioreg, at most every 10 seconds.
  const perProgramGpu = process.platform === 'win32' && gpuPerProgram && cur?.gpu
  if (!perProgramGpu && Date.now() - machineGpuAt > MACHINE_GPU_EVERY_MS) {
    machineGpuAt = Date.now()
    void machineGpuSampler
      .gpu(MACHINE_GPU_EVERY_MS)
      .then((g) => {
        machineGpu = g.percent === null ? unknownCell(process.platform === 'darwin' ? NOTES.gpuMachineMac : g.note ? `Not measured: ${g.note}.` : NOTES.gpuOff) : { value: g.percent }
      })
      .catch(() => undefined)
  }
}

function publish(): void {
  if (!watching()) return
  sampleMachine()
  const view = computerQueueView()
  const jobs = [
    ...view.running.map((e) => ({ id: e.id, command: e.command, kind: e.kind, ...(e.startedAt ? { startedAt: e.startedAt } : {}) })),
    // Heavy programs started outside the queue: their own program and what it started.
    ...(view.outside ?? []).map((o) => ({ id: o.id, command: o.label, kind: 'outside', startedAt: o.startedAt, root: o.pid }))
  ]
  const supported = process.platform === 'win32' || process.platform === 'darwin'
  const perProgramNote = !supported ? NOTES.perJobOther : child ? NOTES.starting : NOTES.samplerDown
  const gpuNote = process.platform === 'darwin' ? NOTES.gpuMacJob : NOTES.gpuOff
  latest = buildView({
    now: Date.now(),
    cores: Math.max(1, os.cpus().length),
    totalMemBytes: os.totalmem(),
    freeMemBytes: memoryNow().availBytes, // what the computer can spare (on a Mac, macOS's own figure)
    machineCpu,
    machineGpu,
    prev,
    cur,
    perProgramNote,
    gpuPerProgramNote: gpuNote,
    jobs,
    appRootPid: cur ? appRootOf(process.pid, cur.procs) : process.pid,
    kept,
    hosts: liveHostRecords(),
    projectPaths: getState().projects.map((p) => p.path)
  })
  if (ui && !ui.isDestroyed()) ui.send('computerQueue:usage', latest)
}

function loop(): void {
  if (!anyLease()) {
    stopWatching()
    return
  }
  if (!child) startSampler()
  // No per-program look for a while (another system, or the sampler is down): the whole computer still updates.
  if (Date.now() - lastFrameAt > USAGE_EVERY_MS * 1.5) publish()
}

function stopWatching(): void {
  leaseUntil = 0
  registerUntil = 0
  if (timer) clearInterval(timer)
  timer = null
  stopSampler()
  kept.clear()
  cmds.clear()
  macStarts.clear()
  lastCpu = null
  latest = null
}

/** The panel opened (or is still open: renewed every 10 seconds), or closed. Answers with the latest numbers. */
export function watchQueueUsage(on: unknown): QueueUsageView | null {
  if (on !== true) {
    // Closed: the sampler runs on a minute more (about 0.02% of the CPU), so opening the panel again shows numbers at
    // once instead of a row of dashes while it starts (2026-11-01: the owner's screenshot, taken as the panel opened).
    if (timer) leaseUntil = Math.min(leaseUntil, Date.now() + USAGE_LINGER_MS)
    return null
  }
  leaseUntil = Date.now() + USAGE_LEASE_MS
  if (!timer) {
    lastCpu = cpuTimesOf(os.cpus())
    timer = setInterval(loop, USAGE_EVERY_MS)
    timer.unref?.()
    startSampler()
  }
  return latest
}

let wired = false
export function setupQueueUsage(): void {
  if (wired) return
  wired = true
  onServiceQuit('queue monitoring', stopWatching)
}
