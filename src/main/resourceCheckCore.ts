// resource_check: how much of this PC is free, in plain text, for a worker that is about
// to start something heavy (the rule is in src/shared/resourceBudget.ts). Electron-free:
// the measuring is in resourceSample.ts, the tracked jobs come from the process manager
// (resourceGuard.ts), and tests feed made-up samples (tests/resource-check.test.mjs).
//
// Cheap on purpose: one answer is kept for 5 seconds (several workers asking at once share
// one look), and nothing here starts a process.

import { normalizeBudgetPercent } from '../shared/resourceBudget'
import { KIND_CORES, LIMIT_MAX, cpuHoldWords, slotsTop, type QueueOutsideView, type QueueView } from '../shared/computerQueue'
import type { AuditRecord } from './computerQueueLog'

export const CHECK_CACHE_MS = 5000

export interface GpuEngineUse {
  pid: number
  engine: string
  percent: number
}

export interface GpuReading {
  // The busiest engine as a share of the card (what Task Manager shows), or null: not known.
  percent: number | null
  name?: string
  vramUsedBytes?: number
  vramTotalBytes?: number
  source: 'nvidia-smi' | 'counters' | 'ioreg' | 'none'
  // Per process and engine (Windows counters only), so the jobs' own share can be told.
  engines?: GpuEngineUse[]
  note?: string // why it is unknown
}

export interface MachineSample {
  at: number
  ram: { totalBytes: number; freeBytes: number }
  cpu: { percent: number | null; cores: number; perCore?: number[] | null } // perCore: each logical core's busy percent (cpuLoadCore.ts)
  gpu: GpuReading
}

// What Evani.App's own tracked jobs (the process manager's list, not your browser or apps) use.
export interface EvaniUse {
  processes: number
  projects: number
  memoryBytes: number
  cpuPercent: number // % of the whole PC
  gpuPercent: number | null // % of the card, when the counters say (null: not measured)
}

export const NO_EVANI_USE: EvaniUse = { processes: 0, projects: 0, memoryBytes: 0, cpuPercent: 0, gpuPercent: null }

export const NO_GPU: GpuReading = { percent: null, source: 'none' }

// ---- Reading the numbers ----

export interface CpuTimes {
  idle: number
  total: number
}

// Idle and total CPU time added up over every core (os.cpus()).
export function cpuTimesOf(cpus: readonly { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CpuTimes {
  let idle = 0
  let total = 0
  for (const c of cpus) {
    idle += c.times.idle
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq
  }
  return { idle, total }
}

// How busy the whole CPU was between two readings, 0-100 (null: no time passed).
export function cpuPercentBetween(a: CpuTimes, b: CpuTimes): number | null {
  const total = b.total - a.total
  if (!(total > 0)) return null
  return Math.min(100, Math.max(0, Math.round((100 * (total - (b.idle - a.idle))) / total)))
}

const num = (s: string | undefined): number | null => {
  const n = Number((s ?? '').trim())
  return Number.isFinite(n) ? n : null
}

// nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits
// One line per card: the busiest card's load, the cards' memory added up.
export function parseNvidiaSmi(text: string): GpuReading | null {
  let percent: number | null = null
  let used = 0
  let total = 0
  let name = ''
  let cards = 0
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim())
    if (parts.length < 4) continue
    const util = num(parts[1])
    if (util === null) continue
    cards++
    if (percent === null || util > percent) percent = util
    used += num(parts[2]) ?? 0
    total += num(parts[3]) ?? 0
    if (!name) name = parts[0]
  }
  if (!cards || percent === null) return null
  const mb = 1024 * 1024
  return {
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    ...(name ? { name: cards > 1 ? `${name} and ${cards - 1} more` : name } : {}),
    ...(total > 0 ? { vramUsedBytes: used * mb, vramTotalBytes: total * mb } : {}),
    source: 'nvidia-smi'
  }
}

// The Windows GPU Engine counters, printed by gpuCountersScript as "<pid>|<engine>|<percent>".
// The card's load is its busiest engine (3D, compute, video...) added up over every process.
export function parseGpuCounters(text: string): GpuReading | null {
  const engines: GpuEngineUse[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+)\|([^|]+)\|([\d.]+)$/.exec(line.trim())
    if (!m) continue
    const percent = Number(m[3])
    if (Number.isFinite(percent) && percent > 0) engines.push({ pid: Number(m[1]), engine: m[2], percent })
  }
  if (!engines.length) return text.trim() === 'none' ? { percent: 0, source: 'counters', engines: [] } : null
  const byEngine = new Map<string, number>()
  for (const e of engines) byEngine.set(e.engine, (byEngine.get(e.engine) ?? 0) + e.percent)
  const busiest = Math.max(0, ...byEngine.values())
  return { percent: Math.min(100, Math.round(busiest)), source: 'counters', engines: engines.slice(0, 400) }
}

// The jobs' own share of the card: their processes' load on the busiest engine they use.
export function gpuShareOf(gpu: GpuReading, pids: ReadonlySet<number>): number | null {
  if (!gpu.engines || !pids.size) return null
  const byEngine = new Map<string, number>()
  for (const e of gpu.engines) if (pids.has(e.pid)) byEngine.set(e.engine, (byEngine.get(e.engine) ?? 0) + e.percent)
  return Math.min(100, Math.round(Math.max(0, ...byEngine.values())))
}

// macOS: ioreg's accelerator statistics (best effort; not every Mac reports them).
export function parseIoreg(text: string): GpuReading | null {
  const m = /"Device Utilization %"\s*=\s*(\d+)/.exec(text)
  if (!m) return null
  return { percent: Math.min(100, Number(m[1])), source: 'ioreg' }
}

// PowerShell text for the GPU Engine counters: one call, one line per process and engine that is busy.
// Prints "none" when the counters exist but nothing uses the card, and nothing at all when they don't.
export const GPU_COUNTERS_SCRIPT =
  "$ErrorActionPreference='Stop';try{$s=(Get-Counter '\\GPU Engine(*)\\Utilization Percentage').CounterSamples|Where-Object{$_.CookedValue -gt 0.4};" +
  "if(-not $s){'none'}else{$s|ForEach-Object{if($_.InstanceName -match '^pid_(\\d+)_.*engtype_(.+)$'){('{0}|{1}|{2}' -f $Matches[1],$Matches[2],[math]::Round($_.CookedValue,1))}}}}catch{}"

// The card memory each program holds (dedicated), "m|<pid>|<MB>" per instance; run after GPU_COUNTERS_SCRIPT in the same
// PowerShell call by gpuProcUse.ts. Silent where the counter does not exist. parseGpuCounters leaves these lines alone.
export const GPU_PROC_MEMORY_SCRIPT =
  "try{(Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage').CounterSamples|Where-Object{$_.CookedValue -gt 0}|ForEach-Object{if($_.InstanceName -match '^pid_(\\d+)_'){('m|{0}|{1}' -f $Matches[1],[math]::Round($_.CookedValue/1MB))}}}catch{}"

// ---- Saying it ----

const GB = 1024 * 1024 * 1024
const gb = (bytes: number): string => `${(bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1)} GB`

export type Resource = 'RAM' | 'CPU' | 'GPU'

// How full each resource is, 0-100 (null: not known).
export function usedPercents(s: MachineSample): Record<Resource, number | null> {
  const ram = s.ram.totalBytes > 0 ? Math.round((100 * (s.ram.totalBytes - s.ram.freeBytes)) / s.ram.totalBytes) : null
  return { RAM: ram, CPU: s.cpu.percent, GPU: s.gpu.percent }
}

export type Standing = 'room' | 'near' | 'over' | 'unknown'
export const NEAR_POINTS = 10 // within this many points of the budget is "near"

export function standing(used: number | null, budget: number): Standing {
  if (used === null) return 'unknown'
  if (used >= budget) return 'over'
  return used >= budget - NEAR_POINTS ? 'near' : 'room'
}

// ---- The computer queue, in a few lines (2026-10-31) ----
// Jobs running now (helper, command, its share of the PC's CPU), jobs waiting and why, the last few decisions. Empty and
// idle: one line.
const cut = (t: string, n: number) => { const f = t.replace(/\s+/g, ' ').trim(); return f.length > n ? `${f.slice(0, n - 1)}…` : f }
/**
 * One heavy program started outside the queue: "outside the queue: <project or unknown>[ (task)]: <label>, `<command>`
 * (n% CPU)". `lead` false leaves out the first words (the line it sits in already says them).
 */
export function outsideWords(o: QueueOutsideView, lead = true): string {
  const task = o.thread && o.sure !== false ? ` (${cut(o.thread, 40)})` : ''
  const command = o.command ? `, \`${cut(o.command, 70)}\`` : ''
  return `${lead ? 'outside the queue: ' : ''}${cut(o.projectName || 'unknown', 40)}${task}: ${cut(o.label, 40)}${command}${o.cpu !== undefined ? ` (${Math.round(o.cpu)}% CPU)` : ''}`
}
export function queueSectionLines(v: QueueView, recent: readonly AuditRecord[] = [], now = Date.now()): string[] {
  const cpuNote = v.busyMemory ? `, held for memory ${v.busyMemory.percent}% (budget ${v.busyMemory.budget}%)` : v.busyCpu ? `, held: ${cpuHoldWords(v.busyCpu)}` : ''
  const state = v.paused ? ', paused' : v.holding ? '' : ', holding switched off'
  const out = v.outside ?? []
  const limitWords = v.growsWithRoom ? `${v.limit}, more while the PC has room, up to ${LIMIT_MAX}` : `${v.limit}`
  const lines = [`Computer queue: ${v.running.length} running${out.length ? ` + ${out.length} started outside the queue` : ''}, ${v.waiting.length} waiting (limit ${limitWords}${state}${cpuNote}).`]
  const who = (e: { thread: string; projectName: string }) => cut(e.thread || e.projectName || 'a helper', 40)
  const share = (e: { kind: keyof typeof KIND_CORES }) => Math.round((100 * (KIND_CORES[e.kind] ?? 1)) / Math.max(1, v.cores))
  if (v.running.length) {
    lines.push('  Running: ' + v.running.slice(0, 4).map((e) => `${who(e)}: ${cut(e.command, 40)} (~${share(e)}% CPU${e.adopted ? ', unqueued' : ''})`).join('; ') + (v.running.length > 4 ? `; +${v.running.length - 4} more` : ''))
  }
  if (out.length) {
    // Each one by its project and its command, so that project's orchestrator can see it and put the work through the
    // queue; a helper's task only when it is proven, never a "Likely" guess (2026-12-11: a guess named another project's job).
    lines.push('  Started outside the queue (counted): ' + out.slice(0, 4).map((o) => outsideWords(o, false)).join('; ') + (out.length > 4 ? `; +${out.length - 4} more` : ''))
  }
  if (v.waiting.length) {
    const top = slotsTop(v)
    // A graphics-card job waits for the card (one at a time, SAFE-17); every other job only for slots, memory or the CPU.
    const cardBusy = v.running.some((e) => e.gpu) || out.some((o) => o.gpu)
    const why = (e: { gpu?: boolean }): string =>
      v.paused ? 'queue paused' : e.gpu && cardBusy ? 'the graphics card is in use (one such job at a time)' : v.running.length + out.length >= top ? `all ${top} slots busy` : v.busyMemory ? `memory ${v.busyMemory.percent}% in use` : v.busyCpu ? cpuHoldWords(v.busyCpu) : 'behind the job ahead'
    lines.push('  Waiting: ' + v.waiting.slice(0, 4).map((e, i) => `#${i + 1} ${who(e)}: ${cut(e.command, 40)} (${why(e)}, ${Math.max(0, Math.round((now - e.queuedAt) / 1000))}s)`).join('; ') + (v.waiting.length > 4 ? `; +${v.waiting.length - 4} more` : ''))
  }
  const last = recent.slice(-4)
  if (last.length) {
    lines.push('  Last decisions: ' + last.map((r) => `${new Date(r.at).toISOString().slice(11, 19)} ${cut(r.thread, 24)} ${r.kind}: ${r.note}${r.cpu === null ? '' : ` @ CPU ${Math.round(r.cpu)}%`}`).join('; '))
  }
  return lines
}

// `protect` (liveProtectCore.ts protectCheckLines): while Evani.Live Stream is live, one more
// line, and its verdict replaces the usual one (heavy work waits for the stream to end).
// `footprint` (footprintCore.ts footprintLines): Evani.App's whole footprint and the PC's 5 biggest programs; it takes
// the place of the tracked-jobs line, which counted only the process list's heavy rows (2026-11-08).
export function formatCheck(s: MachineSample, evani: EvaniUse, budgetPercent: number, protect?: { line: string; verdict: string } | null, queueLines?: readonly string[] | null, footprint?: readonly string[] | null): string {
  const budget = normalizeBudgetPercent(budgetPercent)
  const used = usedPercents(s)
  const lines: string[] = [`Computer headroom (budget: ${budget}% of RAM, CPU and GPU across the whole PC)`]

  if (used.RAM === null) lines.push('RAM: unknown.')
  else {
    const usedBytes = s.ram.totalBytes - s.ram.freeBytes
    const room = Math.max(0, (budget / 100) * s.ram.totalBytes - usedBytes)
    lines.push(`RAM: ${gb(usedBytes)} used of ${gb(s.ram.totalBytes)} (${used.RAM}%). Free: ${gb(s.ram.freeBytes)}. Headroom to the budget: ${gb(room)}.`)
  }

  if (used.CPU === null) lines.push(`CPU: unknown (${s.cpu.cores} cores).`)
  else {
    const points = Math.max(0, budget - used.CPU)
    lines.push(`CPU: ${used.CPU}% busy over about 1 second, ${s.cpu.cores} cores. Headroom to the budget: ${points} points (about ${Math.floor((points / 100) * s.cpu.cores)} cores' worth).`)
  }

  if (used.GPU === null) {
    // The card is still named with its memory when only how busy it is couldn't be read (resourceSample.ts withCard):
    // "(name); video memory 8.0 GB in all" keeps the name where readers look for it, never "no card".
    const card = s.gpu.name ? ` (${s.gpu.name})${s.gpu.vramTotalBytes ? `; video memory ${gb(s.gpu.vramTotalBytes)} in all` : ''}` : ''
    const why = s.gpu.note ? (card ? `. Not read just now: ${s.gpu.note}` : ` (${s.gpu.note})`) : ''
    lines.push(`GPU: unknown${card}${why}. Keep GPU work small, or ask the owner first.`)
  } else {
    const vram = s.gpu.vramTotalBytes
      ? s.gpu.vramUsedBytes !== undefined
        ? `; video memory ${gb(s.gpu.vramUsedBytes)} of ${gb(s.gpu.vramTotalBytes)} used`
        : `; video memory ${gb(s.gpu.vramTotalBytes)} in all (how much is in use wasn't read just now)`
      : ''
    lines.push(`GPU: ${used.GPU}% busy${s.gpu.name ? ` (${s.gpu.name})` : ''}${vram}. Headroom to the budget: ${Math.max(0, budget - used.GPU)} points.`)
  }

  if (footprint?.length) lines.push(...footprint)
  else if (!evani.processes) lines.push("Evani.App's own tracked jobs: none running.")
  else {
    const ramPct = s.ram.totalBytes > 0 ? ` (${Math.round((100 * evani.memoryBytes) / s.ram.totalBytes)}% of the PC)` : ''
    const gpu = evani.gpuPercent === null ? 'GPU use per job is not measured' : `${evani.gpuPercent}% of the GPU`
    lines.push(
      `Evani.App's own tracked jobs: ${evani.processes} ${evani.processes === 1 ? 'process' : 'processes'} in ${evani.projects} ${evani.projects === 1 ? 'project' : 'projects'} use ${gb(evani.memoryBytes)} of RAM${ramPct}, ${evani.cpuPercent}% of the CPU, ${gpu}.`
    )
  }

  if (queueLines?.length) lines.push(...queueLines)

  if (protect) {
    lines.push(protect.line, protect.verdict)
    return lines.join('\n')
  }

  const worst = (['RAM', 'CPU', 'GPU'] as const).map((r) => ({ r, st: standing(used[r], budget) }))
  const over = worst.filter((w) => w.st === 'over').map((w) => w.r)
  const near = worst.filter((w) => w.st === 'near').map((w) => w.r)
  const unknown = worst.filter((w) => w.st === 'unknown').map((w) => w.r)
  // Never "wait" or "ask the owner" here (2026-10-31): the PC sat at 80-100% all day from other projects, so helpers
  // that obeyed that waited or asked forever. Builds, tests and checks wait in the computer queue, which admits them by
  // real headroom and always lets one run; only work the queue can't see is the helper's own call to size down.
  if (over.length) lines.push(`Verdict: over the budget on ${over.join(', ')}. Heavy commands (tests, builds, checks) still just start: the computer queue holds them until there is room, so don't wait or ask the owner about load. Keep your own parallel work small (one heavy command at a time, low thread counts).`)
  else if (near.length) lines.push(`Verdict: close to the budget on ${near.join(', ')}. Size your own parallelism to the headroom above; heavy commands wait in the computer queue by themselves.`)
  else lines.push(`Verdict: room within the budget${unknown.length ? ` (${unknown.join(', ')} not known)` : ''}. Size parallelism to the headroom above, and stay under ${budget}%.`)
  return lines.join('\n')
}

// ---- Keeping one answer for 5 seconds ----

export interface CheckerDeps {
  sample(): Promise<MachineSample>
  evani(sample: MachineSample): EvaniUse
  budget(): number
  now(): number
  ttlMs?: number
  protect?(): { line: string; verdict: string } | null
  queue?(): readonly string[] | null
  // Evani.App's whole footprint, in lines (a fresh look when the last is old); null: not known on this computer.
  footprint?(): Promise<readonly string[] | null>
}

export function createChecker(d: CheckerDeps) {
  const ttl = d.ttlMs ?? CHECK_CACHE_MS
  let kept: { at: number; sample: MachineSample } | null = null
  let looking: Promise<MachineSample> | null = null

  async function machine(): Promise<MachineSample> {
    if (kept && d.now() - kept.at < ttl) return kept.sample
    // Workers asking together share one look.
    looking ??= d
      .sample()
      .then((sample) => {
        kept = { at: d.now(), sample }
        return sample
      })
      .finally(() => {
        looking = null
      })
    return looking
  }

  return {
    machine,
    async check(): Promise<string> {
      const [sample, foot] = await Promise.all([machine(), d.footprint ? d.footprint().catch(() => null) : Promise.resolve(null)])
      return formatCheck(sample, d.evani(sample), d.budget(), d.protect?.() ?? null, (() => { try { return d.queue?.() ?? null } catch { return null } })(), foot)
    }
  }
}

export const RESOURCE_TOOL_DESCRIPTION =
  "Check how much of this computer is free before you start heavy work (many processes, big models, builds, data processing). " +
  "Returns RAM, CPU and GPU use across the whole PC, Evani.App's full footprint (its window, background program, chat and helper sessions, the helper host and everything they started, leftovers included), the 5 biggest programs on the PC, the owner's budget (default 80%) and the headroom left for each. " +
  'Cheap (kept for 5 seconds); no arguments. Builds, tests and checks need no check first: the computer queue runs them when there is room. Ask the owner with ask_user only when one job of yours alone would need more than the budget.'
