// The computer queue's live numbers: reading the sampler's output, telling which programs belong to each running job,
// and adding them up. Electron-free (tests/queueUsage.test.mjs); the wiring (starting the sampler only while the panel
// is open, every 2 seconds) is queueUsage.ts, the words and shapes src/shared/queueUsage.ts.
//
// Which programs are a job's. A helper's heavy command runs in its own shell started straight under its session
// (claude.exe, or codex.exe for an OpenAI helper): bash for Bash, cmd → powershell for PowerShell. That shell and
// everything it started (tests, builds, their workers) is the job. The shell is found by
//   1. its command line holding the job's command (Bash puts it there; PowerShell doesn't), else
//   2. its start time: the shell under a session that started closest to when the job got its slot.
// Once found, a job keeps its shell for as long as that program runs.

import { unknownCell, unknownTriple, type QueueUsageView, type UsageCell, type UsageTriple } from '../shared/queueUsage'
import { evaniFamily, isSessionProgram, noExtName, treeOf, type HostRecord } from './procFamilyCore'

export { treeOf }

export interface ProcSnap {
  pid: number
  ppid: number
  name: string // "node.exe"
  created: string // tells a reused id apart ('' when unknown)
  startMs?: number // when it started (ms since 1970), when known
  cpuTime?: number // CPU used since it started, in 100 ns units (Windows)
  cpuCores?: number // or: cores' worth of CPU right now (macOS top: 150 = a core and a half → 1.5)
  memBytes: number
  cmd?: string // only for programs started straight under a session
}

export interface GpuUse {
  pid: number
  engine: string
  percent: number
}

export interface Frame {
  at: number // ms on the sampler's clock (only differences matter)
  procs: ProcSnap[]
  gpu: GpuUse[] | null // null: the graphics card can't be read per program here
}

export const FILETIME_EPOCH_MS = 11_644_473_600_000
/** A Windows FILETIME (100 ns since 1601) as ms since 1970; undefined when it isn't one. */
export function fileTimeMs(ft: string): number | undefined {
  const n = Number(ft)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.round(n / 10_000 - FILETIME_EPOCH_MS)
}

const lower = (s: string): string => s.toLowerCase()
const noExt = noExtName
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh'])
/** A Claude or OpenAI session's program, plain or as the helper host runs it (claude-<size>-<mtime>). */
export const isSessionName = isSessionProgram
export const isShellName = (name: string): boolean => SHELLS.has(noExt(name))
export const procKey = (p: Pick<ProcSnap, 'pid' | 'created'>): string => `${p.pid}:${p.created}`

// ---- Reading the sampler ----

/** Whole looks out of the sampler's output so far (each ends with an "E|" line), and what is left over. */
export function takeBlocks(buffer: string): { blocks: string[]; rest: string } {
  const blocks: string[] = []
  let rest = buffer
  for (;;) {
    const m = /(^|\n)E\|[^\n]*\n/.exec(rest)
    if (!m) break
    const end = m.index + m[0].length
    blocks.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  return { blocks, rest }
}

/** One Windows look (queueUsageScript.ts). null: not a look. Command lines come keyed by pid:start. */
export function parseWindowsBlock(text: string): { frame: Frame; cmds: [string, string][]; gpuOk: boolean; error?: string } | null {
  let at: number | null = null
  const procs: ProcSnap[] = []
  const cmds: [string, string][] = []
  const gpu: GpuUse[] = []
  let gpuOk = false
  let error: string | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.startsWith('B|')) at = Number(line.slice(2))
    else if (line.startsWith('P|')) {
      const p = line.split('|')
      if (p.length < 7) continue
      const pid = Number(p[1])
      if (!(pid > 0)) continue
      procs.push({
        pid,
        ppid: Number(p[2]) || 0,
        created: p[3],
        startMs: fileTimeMs(p[3]),
        cpuTime: Number(p[4]) || 0,
        memBytes: Math.max(0, Number(p[5]) || 0),
        name: p.slice(6).join('|')
      })
    } else if (line.startsWith('C|')) {
      const p = line.split('|')
      if (p.length >= 4) cmds.push([`${p[1]}:${p[2]}`, p.slice(3).join('|')])
    } else if (line.startsWith('G|')) {
      const m = /^G\|(\d+)\|([^|]+)\|([\d.]+)$/.exec(line)
      if (m) gpu.push({ pid: Number(m[1]), engine: m[2], percent: Number(m[3]) })
    } else if (line.startsWith('E|')) gpuOk = line.slice(2).trim() === 'ok'
    else if (line.startsWith('X|')) error = line.slice(2)
  }
  if (at === null || !Number.isFinite(at)) return null
  return { frame: { at, procs, gpu: gpuOk ? gpu : null }, cmds, gpuOk, ...(error ? { error } : {}) }
}

// macOS: `top -l 0 -s 2 -stats pid,ppid,cpu,mem,command` prints a look every 2 seconds, each starting "Processes:".
export const TOP_ARGS = ['-l', '0', '-s', '2', '-stats', 'pid,ppid,cpu,mem,command']

/** top's memory column ("4864K", "18M+", "1.2G", "512B") in bytes. */
export function topBytes(s: string): number {
  const m = /^([\d.]+)([BKMGT]?)[+-]?$/i.exec(s.trim())
  if (!m) return 0
  const mult: Record<string, number> = { '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
  return Math.round(Number(m[1]) * (mult[m[2].toUpperCase()] ?? 1))
}

/** Whole looks out of top's output so far: a look is complete when the next one starts. */
export function takeTopSamples(buffer: string): { samples: string[]; rest: string } {
  const starts: number[] = []
  const re = /(^|\n)Processes:/g
  let m: RegExpExecArray | null
  while ((m = re.exec(buffer))) starts.push(m.index + (m[1] ? 1 : 0))
  if (starts.length < 2) return { samples: [], rest: buffer }
  const samples: string[] = []
  for (let i = 0; i < starts.length - 1; i++) samples.push(buffer.slice(starts[i], starts[i + 1]))
  return { samples, rest: buffer.slice(starts[starts.length - 1]) }
}

/** One top look's process rows. */
export function parseTopSample(text: string, at: number): Frame | null {
  const lines = text.split(/\r?\n/)
  const head = lines.findIndex((l) => /^\s*PID\s+PPID\s+%CPU\s+MEM\s+COMMAND/.test(l))
  if (head < 0) return null
  const procs: ProcSnap[] = []
  for (const line of lines.slice(head + 1)) {
    const m = /^\s*(\d+)\*?\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.*\S)\s*$/.exec(line)
    if (!m) continue
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), cpuCores: Number(m[3]) / 100, memBytes: topBytes(m[4]), name: m[5], created: '' })
  }
  return procs.length ? { at, procs, gpu: null } : null
}

// ---- Adding up ----

/** Each program's CPU, in cores' worth, between the last look and this one. */
export function coresOf(prev: Frame | null, cur: Frame): Map<number, number> {
  const out = new Map<number, number>()
  const before = new Map<string, number>()
  if (prev) for (const p of prev.procs) if (p.cpuTime !== undefined) before.set(procKey(p), p.cpuTime)
  const elapsed = prev ? cur.at - prev.at : 0
  for (const p of cur.procs) {
    if (p.cpuCores !== undefined) out.set(p.pid, Math.max(0, p.cpuCores))
    else if (p.cpuTime !== undefined && elapsed > 0) {
      const was = before.get(procKey(p))
      // A program that started since the last look: all its CPU time was used in between.
      const used = was === undefined ? p.cpuTime : p.cpuTime - was
      out.set(p.pid, Math.max(0, used) / (elapsed * 10_000))
    }
  }
  return out
}

/** The graphics card's load from these programs: per engine added up, the busiest engine (like Task Manager). */
export function gpuPercentOf(gpu: readonly GpuUse[], pids: ReadonlySet<number> | null): number {
  const byEngine = new Map<string, number>()
  for (const g of gpu) if (!pids || pids.has(g.pid)) byEngine.set(g.engine, (byEngine.get(g.engine) ?? 0) + g.percent)
  return Math.min(100, Math.max(0, ...byEngine.values()))
}

// ---- Which programs are a job's ----

export interface RunningJob {
  id: string
  command: string // as the queue shows it (spaces squeezed, clipped)
  startedAt?: number // when it got its slot (ms since 1970)
  kind?: string // 'export': an Evani.Motion export, made in the app's own window (no shell of its own)
  // A heavy program started outside the queue (computerQueueOutsideCore.ts): its own program is known, so it and what it
  // started are its share (no shell to find).
  root?: number
}

// An Evani.Motion export runs in the app's page processes: each hidden stage it loads is a page process of its own,
// started after the export got its place. Its share is those (Evani's own WebView2 or Electron page programs started
// since then), never a helper's shell.
const PAGE_PROGRAMS = new Set(['msedgewebview2.exe', 'electron.exe', 'electron'])
export function exportPrograms(job: RunningJob, procs: readonly ProcSnap[], family: ReadonlySet<number>): Set<number> {
  const out = new Set<number>()
  if (job.startedAt === undefined) return out
  for (const p of procs) {
    if (!family.has(p.pid) || !PAGE_PROGRAMS.has(p.name.toLowerCase())) continue
    if (p.startMs !== undefined && p.startMs >= job.startedAt - MATCH_EARLY_MS) out.add(p.pid)
  }
  return out
}

// Quotes, backslashes and spaces out (Bash's quoting changes them), lower case.
const squash = (s: string): string => lower(s.replace(/…$/, '')).replace(/[\s"'`\\]/g, '')

export const MATCH_EARLY_MS = 3000 // a shell can't start long before the slot was given
export const MATCH_LATE_MS = 30_000

/**
 * Each running job's shell (its root program), by command line first, then by start time. `kept`: what was found
 * before (entry id → pid:start); it is updated in place (gone programs and ended jobs are dropped).
 */
export function matchJobs(jobs: readonly RunningJob[], procs: readonly ProcSnap[], kept: Map<string, string>): Map<string, number> {
  const byPid = new Map<number, ProcSnap>()
  for (const p of procs) byPid.set(p.pid, p)
  const alive = new Map<string, ProcSnap>()
  for (const p of procs) alive.set(procKey(p), p)
  const ids = new Set(jobs.map((j) => j.id))
  for (const [id, key] of [...kept]) if (!ids.has(id) || !alive.has(key)) kept.delete(id)

  const out = new Map<string, number>()
  const claimed = new Set<string>()
  for (const [id, key] of kept) {
    out.set(id, alive.get(key)!.pid)
    claimed.add(key)
  }
  const candidates = procs.filter((p) => isShellName(p.name) && isSessionName(byPid.get(p.ppid)?.name ?? ''))
  const open = [...jobs].filter((j) => !out.has(j.id)).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  const timeGap = (j: RunningJob, p: ProcSnap): number => (j.startedAt !== undefined && p.startMs !== undefined ? p.startMs - j.startedAt : NaN)
  const inWindow = (gap: number): boolean => Number.isFinite(gap) && gap >= -MATCH_EARLY_MS && gap <= MATCH_LATE_MS
  const take = (j: RunningJob, p: ProcSnap) => {
    const key = procKey(p)
    claimed.add(key)
    kept.set(j.id, key)
    out.set(j.id, p.pid)
  }

  // 1. The command line holds the command (Bash).
  for (const j of open) {
    const want = squash(j.command).slice(0, 60)
    if (want.length < 6) continue
    const hits = candidates.filter((p) => !claimed.has(procKey(p)) && p.cmd && squash(p.cmd).includes(want))
    if (!hits.length) continue
    // Several shells ran the same command: the one closest in time.
    hits.sort((a, b) => Math.abs(timeGap(j, a) || 1e12) - Math.abs(timeGap(j, b) || 1e12))
    take(j, hits[0])
  }
  // 2. Start time (PowerShell, or a command line that couldn't be read).
  for (const j of open) {
    if (out.has(j.id)) continue
    let best: ProcSnap | null = null
    let bestGap = Infinity
    for (const p of candidates) {
      if (claimed.has(procKey(p))) continue
      // A shell whose command line was read and names something else is another step.
      if (p.cmd && /\beval\b/.test(p.cmd)) continue
      const gap = timeGap(j, p)
      if (!inWindow(gap)) continue
      if (Math.abs(gap) < bestGap) {
        bestGap = Math.abs(gap)
        best = p
      }
    }
    if (best) take(j, best)
  }
  return out
}

// ---- The view ----

export const NOTES = {
  notFound: "Evani.App can't find this job's programs right now: it may still be starting, or it has just finished.",
  gpuOff: "Windows didn't give its graphics-card counters on this computer, so the graphics load can't be measured.",
  gpuMacJob: "macOS doesn't report graphics-card use per program, so a job's own share can't be measured.",
  gpuMachineMac: "This Mac doesn't report how busy its graphics card is.",
  perJobOther: 'Per-job numbers are measured on Windows and macOS only.',
  starting: 'Measuring: the first numbers come a couple of seconds after the panel opens.',
  samplerDown: "Evani.App's usage sampler isn't running, so per-program numbers can't be measured right now.",
  cpuUnknown: "The computer didn't say how busy its CPU is."
} as const

// One decimal; a little above nothing stays above nothing (shown as "<1%", not "0%").
const pct = (v: number): UsageCell => {
  const r = Math.round(Math.min(100, Math.max(0, v)) * 10) / 10
  return { value: r === 0 && v > 0 ? 0.1 : r }
}

export interface ViewInput {
  now: number
  cores: number
  totalMemBytes: number
  freeMemBytes: number
  machineCpu: number | null // whole-PC CPU %, from the system's own counters
  machineGpu: UsageCell // the whole card, when the per-program counters can't say (nvidia-smi, ioreg) or as they say
  prev: Frame | null
  cur: Frame | null // null: no per-program look (yet, or on this system)
  perProgramNote: string // why there is no per-program look, when cur is null
  gpuPerProgramNote: string // why the graphics card can't be split per program, when cur.gpu is null
  jobs: readonly RunningJob[]
  appRootPid: number // Evani.App's own top program (everything under it is Evani's)
  kept: Map<string, string>
  hosts?: readonly HostRecord[] // live helper hosts (their files): a host outlives the app, so it isn't always under appRootPid
  projectPaths?: readonly string[] // project folders: a helper's leftover test or build runs in one
}

/** The rest of the computer: the whole minus Evani's share, per figure that both are known for. Never attributed to Evani. */
export function otherOf(machine: UsageTriple, evani: UsageTriple): UsageTriple {
  const rest = (m: UsageCell, e: UsageCell): UsageCell => (m.value === null ? m : e.value === null ? unknownCell(e.note ?? NOTES.notFound) : pct(m.value - e.value))
  return { cpu: rest(machine.cpu, evani.cpu), ram: rest(machine.ram, evani.ram), gpu: rest(machine.gpu, evani.gpu) }
}

export function buildView(i: ViewInput): QueueUsageView {
  const cores = Math.max(1, i.cores)
  const machine: UsageTriple = {
    cpu: i.machineCpu === null ? unknownCell(NOTES.cpuUnknown) : pct(i.machineCpu),
    ram: i.totalMemBytes > 0 ? pct((100 * (i.totalMemBytes - i.freeMemBytes)) / i.totalMemBytes) : unknownCell('The computer didn’t say how much memory it has.'),
    gpu: i.cur?.gpu ? pct(gpuPercentOf(i.cur.gpu, null)) : i.machineGpu
  }
  if (!i.cur) {
    const jobs: Record<string, UsageTriple> = {}
    for (const j of i.jobs) jobs[j.id] = unknownTriple(i.perProgramNote)
    return { at: i.now, machine, evani: unknownTriple(i.perProgramNote), other: unknownTriple(i.perProgramNote), leftovers: [], jobs }
  }
  const cur = i.cur
  const rates = coresOf(i.prev, cur)
  const mem = new Map<number, number>()
  for (const p of cur.procs) mem.set(p.pid, p.memBytes)
  const triple = (pids: ReadonlySet<number>): UsageTriple => {
    let c = 0
    let m = 0
    for (const pid of pids) {
      c += rates.get(pid) ?? 0
      m += mem.get(pid) ?? 0
    }
    return {
      // The first look has nothing to compare with yet.
      cpu: i.prev || [...pids].some((p) => cur.procs.find((x) => x.pid === p)?.cpuCores !== undefined) ? pct((100 * c) / cores) : unknownCell(NOTES.starting),
      ram: i.totalMemBytes > 0 ? pct((100 * m) / i.totalMemBytes) : unknownCell('The computer didn’t say how much memory it has.'),
      gpu: cur.gpu ? pct(gpuPercentOf(cur.gpu, pids)) : unknownCell(i.gpuPerProgramNote)
    }
  }
  // Evani is the app's tree, the helper host's tree (outside the app since a restart), every helper session's, and leftovers.
  const family = evaniFamily({ procs: cur.procs, appRootPid: i.appRootPid, hosts: i.hosts, projectPaths: i.projectPaths })
  const roots = matchJobs(i.jobs.filter((j) => j.kind !== 'export' && j.root === undefined), cur.procs, i.kept)
  const jobs: Record<string, UsageTriple> = {}
  for (const j of i.jobs) {
    if (j.kind === 'export') {
      const pids = exportPrograms(j, cur.procs, family.pids)
      jobs[j.id] = pids.size ? triple(pids) : unknownTriple(NOTES.notFound)
      continue
    }
    const root = j.root ?? roots.get(j.id)
    const tree = root === undefined ? null : treeOf(cur.procs, root)
    jobs[j.id] = !tree?.size ? unknownTriple(NOTES.notFound) : triple(tree)
  }
  // A heavy program a helper started outside the queue is Evani's too, even with its parent gone (a Start-Process'd
  // headless browser): the processes panel tied it to the helper (computerQueueOutsideCore.ts).
  const evaniPids = new Set(family.pids)
  for (const j of i.jobs) if (j.root !== undefined) for (const pid of treeOf(cur.procs, j.root)) evaniPids.add(pid)
  const evani = evaniPids.size ? triple(evaniPids) : unknownTriple(NOTES.notFound)
  return { at: i.now, machine, evani, other: otherOf(machine, evani), leftovers: family.leftovers.map((l) => ({ pid: l.pid, label: l.label })), jobs }
}

/** Evani.App's own top program: the Rust shell above this process when there is one, else this process. */
export function appRootOf(selfPid: number, procs: readonly ProcSnap[]): number {
  const self = procs.find((p) => p.pid === selfPid)
  const up = self ? procs.find((p) => p.pid === self.ppid) : undefined
  return up && /^evani-shell/i.test(up.name) ? up.pid : selfPid
}
