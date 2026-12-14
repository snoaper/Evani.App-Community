// Looking at the whole PC: RAM and CPU from Node's own os module (free), the graphics card
// from nvidia-smi when it is there, else (Windows) the GPU Engine counters in one PowerShell
// call, else (macOS) ioreg, else "unknown". Electron-free. The parsing and the words are in
// resourceCheckCore.ts.
//
// Cheap on purpose: the CPU reading is the difference between two readings (about a second
// apart for resource_check, since the last look for the guard), and a graphics reading is
// kept for a while (the Windows counters take seconds, so they are looked at rarely and
// never twice at once). A tool that is missing (no such file) is remembered and not tried
// again; one that is there but did not answer (a busy PC, the driver resetting after a
// graphics-card watchdog) is tried again a minute later, never written off for the session
// (8 Nov 2026: one slow answer had left resource_check and the computer queue without any
// reading of the card while nvidia-smi answered in 0.2 s).
//
// The card's name and its memory are facts that don't change while the PC runs: once known (from
// nvidia-smi's last good answer, else the PC's card list, gpuCards.ts via gpuPickNow.ts), every later
// reading keeps them, even one from the Windows counters or one that is "unknown" because nvidia-smi
// was slow (8 Dec 2026: the E.Mesh tab read a slow answer's missing name as "no graphics card" on an
// RTX 4060 Ti). Only how busy the card is and how much memory is in use can be unknown.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  GPU_COUNTERS_SCRIPT,
  NO_GPU,
  cpuPercentBetween,
  cpuTimesOf,
  parseGpuCounters,
  parseIoreg,
  parseNvidiaSmi,
  type CpuTimes,
  type GpuReading,
  type MachineSample
} from './resourceCheckCore'
import { memoryNow } from './systemMemory'
import { coreTimesOf, perCoreBetween, type CoreTimes } from './cpuLoadCore'

const NVIDIA_ARGS = ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits']
const COUNTERS_MIN_AGE_MS = 60_000 // the Windows counters take seconds: not looked at more often than this
const CPU_SAMPLE_MS = 1000
export const NVIDIA_RETRY_MS = 60_000 // nvidia-smi there but silent: asked again after this long

/** A tool's answer: its output, or null; `missing` only when the program itself isn't there. */
export interface ToolAnswer {
  out: string | null
  missing: boolean
}
export type ToolRunner = (file: string, args: string[], timeout: number) => Promise<ToolAnswer>

/** A graphics card the PC lists (gpuCards.ts): its name, maker and memory. */
export interface ListedCard {
  name: string
  vendor: string
  memoryMb?: number
}

/**
 * The card a reading names when nvidia-smi didn't answer: the last one nvidia-smi named (with its memory), else the PC's
 * card list's biggest NVIDIA card, else its biggest card with memory known. Null: none known.
 */
export function cardFacts(last: { name: string; vramTotalBytes?: number } | null, listed: readonly ListedCard[]): { name: string; vramTotalBytes?: number } | null {
  if (last?.name) return last
  const known = listed.filter((c) => c && typeof c.name === 'string' && c.name.trim())
  const mem = (c: ListedCard) => (typeof c.memoryMb === 'number' && c.memoryMb > 0 ? c.memoryMb : 0)
  const best = [...known].sort((a, b) => Number(/nvidia/i.test(b.vendor)) - Number(/nvidia/i.test(a.vendor)) || mem(b) - mem(a))[0]
  if (!best) return null
  return { name: best.name.trim(), ...(mem(best) ? { vramTotalBytes: mem(best) * 1024 * 1024 } : {}) }
}

/** A reading with the card's name and memory added where it lacks them (its own figures always win). */
export function withCard(reading: GpuReading, card: { name: string; vramTotalBytes?: number } | null): GpuReading {
  if (!card || reading.source === 'nvidia-smi') return reading
  return {
    ...reading,
    ...(reading.name ? {} : { name: card.name }),
    ...(reading.vramTotalBytes || !card.vramTotalBytes ? {} : { vramTotalBytes: card.vramTotalBytes })
  }
}

const run: ToolRunner = (file, args, timeout) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (err, stdout) =>
        resolve(err ? { out: null, missing: (err as NodeJS.ErrnoException).code === 'ENOENT' } : { out: String(stdout), missing: false })
      )
    } catch (e) {
      resolve({ out: null, missing: (e as NodeJS.ErrnoException)?.code === 'ENOENT' })
    }
  })

// nvidia-smi on PATH, else where NVIDIA puts it on Windows.
function nvidiaSmiPaths(): string[] {
  if (process.platform !== 'win32') return ['nvidia-smi']
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
  const programs = process.env.ProgramFiles || 'C:\\Program Files'
  return ['nvidia-smi', path.join(root, 'System32', 'nvidia-smi.exe'), path.join(programs, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')].filter(
    (p, i) => i === 0 || fs.existsSync(p)
  )
}

// Tests hand in their own runner, clock and nvidia-smi paths (tests/resourceSample.test.mjs).
// cards: the PC's card list (resourceGuard.ts and queueUsage.ts hand in gpuPickNow's), read from memory, never a new look.
export function createSampler(deps: { run?: ToolRunner; now?: () => number; nvidiaPaths?: () => string[]; cards?: () => readonly ListedCard[] } = {}) {
  const runTool = deps.run ?? run
  const clock = deps.now ?? Date.now
  const smiPaths = deps.nvidiaPaths ?? nvidiaSmiPaths
  const listed = (): readonly ListedCard[] => {
    try {
      return deps.cards?.() ?? []
    } catch {
      return []
    }
  }
  let lastCard: { name: string; vramTotalBytes?: number } | null = null // nvidia-smi's last good answer: the card's name and memory
  let lastCpu: CpuTimes | null = null
  let lastCores: CoreTimes[] | null = null
  let perCore: number[] | null = null // each core's load over the same span as the last CPU reading (cpuLoadCore.ts)
  let nvidiaMissing = false // no nvidia-smi on this computer at all
  let nvidiaFailedAt = 0 // when it last didn't answer (it is there): asked again after NVIDIA_RETRY_MS
  let nvidiaPath: string | null = null
  let countersBroken = 0 // when it last failed (ms); not tried again for a while
  let gpuKept: { at: number; reading: GpuReading } | null = null
  let gpuLooking: Promise<GpuReading> | null = null

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  async function cpu(waitForIt: boolean): Promise<number | null> {
    const cpus = os.cpus()
    const first = cpuTimesOf(cpus)
    const firstCores = coreTimesOf(cpus)
    // The guard looks every 10-15 seconds: the load since its last look is a fine reading.
    if (!waitForIt && lastCpu) {
      const p = cpuPercentBetween(lastCpu, first)
      perCore = lastCores ? perCoreBetween(lastCores, firstCores) : null
      lastCpu = first
      lastCores = firstCores
      if (p !== null) return p
    }
    await wait(CPU_SAMPLE_MS)
    const later = os.cpus()
    const second = cpuTimesOf(later)
    const secondCores = coreTimesOf(later)
    perCore = perCoreBetween(firstCores, secondCores)
    lastCpu = second
    lastCores = secondCores
    return cpuPercentBetween(first, second)
  }

  // nvidia-smi's reading, or null (not there, or no answer this time).
  async function readNvidia(): Promise<GpuReading | null> {
    if (nvidiaMissing || (nvidiaFailedAt && clock() - nvidiaFailedAt < NVIDIA_RETRY_MS)) return null
    let allMissing = true
    for (const file of nvidiaPath ? [nvidiaPath] : smiPaths()) {
      const answer = await runTool(file, NVIDIA_ARGS, 8000)
      if (!answer.missing) allMissing = false
      const reading = answer.out ? parseNvidiaSmi(answer.out) : null
      if (reading) {
        nvidiaPath = file
        nvidiaFailedAt = 0
        if (reading.name) lastCard = { name: reading.name, ...(reading.vramTotalBytes ? { vramTotalBytes: reading.vramTotalBytes } : {}) }
        return reading
      }
    }
    if (allMissing && !nvidiaPath) nvidiaMissing = true
    else nvidiaFailedAt = clock()
    return null
  }

  async function readGpu(): Promise<GpuReading> {
    return withCard(await readGpuNow(), cardFacts(lastCard, listed()))
  }

  async function readGpuNow(): Promise<GpuReading> {
    const nvidia = await readNvidia()
    if (nvidia) return nvidia
    if (process.platform === 'win32') {
      const why = nvidiaMissing ? 'no NVIDIA tool' : 'the NVIDIA tool did not answer just now'
      if (clock() - countersBroken < 30 * 60_000 && countersBroken) return { ...NO_GPU, note: nvidiaMissing ? 'Windows GPU counters are not available here' : why }
      const ps = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const { out } = await runTool(ps, ['-NoProfile', '-NonInteractive', '-Command', GPU_COUNTERS_SCRIPT], 25_000)
      const reading = out ? parseGpuCounters(out) : null
      if (reading) return reading
      countersBroken = clock()
      return { ...NO_GPU, note: `${why}, and the Windows GPU counters did not answer` }
    }
    if (process.platform === 'darwin') {
      const { out } = await runTool('ioreg', ['-r', '-d', '1', '-w0', '-c', 'IOAccelerator'], 5000)
      return (out && parseIoreg(out)) || { ...NO_GPU, note: 'this Mac does not report GPU use' }
    }
    return { ...NO_GPU, note: nvidiaMissing ? 'no NVIDIA tool on this computer' : 'the NVIDIA tool did not answer just now' }
  }

  // The graphics card, kept for gpuMaxAgeMs (the Windows counters for at least a minute); one look at a time.
  async function gpu(gpuMaxAgeMs: number): Promise<GpuReading> {
    const now = clock()
    if (gpuKept) {
      const age = now - gpuKept.at
      const limit = gpuKept.reading.source === 'counters' ? Math.max(gpuMaxAgeMs, COUNTERS_MIN_AGE_MS) : gpuMaxAgeMs
      if (age < limit) return gpuKept.reading
    }
    gpuLooking ??= readGpu()
      .then((reading) => {
        gpuKept = { at: clock(), reading }
        return reading
      })
      .catch(() => withCard(NO_GPU, cardFacts(lastCard, listed())))
      .finally(() => {
        gpuLooking = null
      })
    return gpuLooking
  }

  return {
    gpu,
    // waitForCpu: take a second to measure the CPU (resource_check); otherwise it is the load since the last look.
    // gpuMaxAgeMs null: the graphics card is not looked at (the guard does that only when something is running).
    async sample(o: { waitForCpu: boolean; gpuMaxAgeMs: number | null }): Promise<MachineSample> {
      const [cpuPercent, gpuReading] = await Promise.all([
        cpu(o.waitForCpu),
        o.gpuMaxAgeMs === null ? Promise.resolve<GpuReading>({ ...NO_GPU, note: 'not looked at while nothing of Evani.App is running' }) : gpu(o.gpuMaxAgeMs)
      ])
      // "Free" is what the computer can spare: on a Mac macOS's own figure, not os.freemem()'s
      // empty pages (which made every Mac look 98% full: systemMemoryCore.ts).
      const mem = memoryNow()
      return {
        at: Date.now(),
        ram: { totalBytes: mem.totalBytes, freeBytes: mem.availBytes },
        cpu: { percent: cpuPercent, cores: Math.max(1, os.cpus().length), perCore },
        gpu: gpuReading
      }
    }
  }
}
