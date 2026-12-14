// How much memory the computer really has to spare, and whether it is short (the rules; the
// reading is in systemMemory.ts). Electron-free (tests/systemMemory.test.mjs).
//
// Why (2026-11-06, @jdholst's Mac crashes): Node's os.freemem() on macOS is only the pages that
// hold nothing at all. macOS keeps nearly all memory busy with caches it gives back at once, so
// "free" sits at 1-2% on a healthy Mac (85-159 MB of 8 GB in every one of his snapshots). The
// health log, the resource guard and the computer queue's panel all read that number, so a Mac
// always looked out of memory, and a Mac that really was could not be told apart. macOS itself
// says how much is available (kern.memorystatus_level, the percentage memory_pressure reports as
// "System-wide memory free percentage") and how hard pressed it is
// (kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical). Windows and Linux: Node's
// own number is already "available" (Windows' available physical memory, Linux's MemAvailable).

import { SMALL_MEMORY_BYTES } from '../shared/computerQueue'

export type Pressure = 'normal' | 'warn' | 'critical'

export interface MacMemory {
  level?: number // kern.memorystatus_level: percent of memory available (0-100)
  pressure?: Pressure
  swapUsedMB?: number
  swapTotalMB?: number
}

export interface MemoryReading {
  totalBytes: number
  freeBytes: number // what os.freemem() says (kept for comparison with older logs)
  availBytes: number // what can be had without the system struggling
  pressure?: Pressure // macOS only
  swapUsedMB?: number // macOS only
  source: 'macos' | 'os'
  platform: string
}

// The sysctl names read in one call (sysctl prints "name: value" per line).
export const MAC_SYSCTL_NAMES = ['kern.memorystatus_level', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage']

const mb = (v: string, unit: string): number => {
  const n = Number(v)
  if (!Number.isFinite(n)) return NaN
  const u = unit.toUpperCase()
  return Math.round(u === 'G' ? n * 1024 : u === 'K' ? n / 1024 : n)
}

export function parseMacSysctl(text: string): MacMemory {
  const out: MacMemory = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*([\w.]+)\s*[:=]\s*(.*)$/.exec(line)
    if (!m) continue
    const [, name, value] = m
    if (name === 'kern.memorystatus_level') {
      const n = Number(value.trim())
      if (Number.isFinite(n) && n >= 0 && n <= 100) out.level = n
    } else if (name === 'kern.memorystatus_vm_pressure_level') {
      const n = Number(value.trim())
      if (n === 1) out.pressure = 'normal'
      else if (n === 2) out.pressure = 'warn'
      else if (n === 4) out.pressure = 'critical'
    } else if (name === 'vm.swapusage') {
      const total = /total\s*=\s*([\d.]+)\s*([KMG])/i.exec(value)
      const used = /used\s*=\s*([\d.]+)\s*([KMG])/i.exec(value)
      if (total) out.swapTotalMB = mb(total[1], total[2])
      if (used) out.swapUsedMB = mb(used[1], used[2])
    }
  }
  return out
}

export function readingOf(o: { platform: string; totalBytes: number; freeBytes: number; mac?: MacMemory | null }): MemoryReading {
  const total = Math.max(0, o.totalBytes)
  const free = Math.max(0, Math.min(total || Infinity, o.freeBytes))
  const mac = o.platform === 'darwin' ? o.mac : null
  if (mac && typeof mac.level === 'number') {
    return {
      totalBytes: total,
      freeBytes: free,
      availBytes: Math.round((total * mac.level) / 100),
      ...(mac.pressure ? { pressure: mac.pressure } : {}),
      ...(typeof mac.swapUsedMB === 'number' && Number.isFinite(mac.swapUsedMB) ? { swapUsedMB: mac.swapUsedMB } : {}),
      source: 'macos',
      platform: o.platform
    }
  }
  return { totalBytes: total, freeBytes: free, availBytes: free, ...(mac?.pressure ? { pressure: mac.pressure } : {}), source: 'os', platform: o.platform }
}

// ---- Short of memory ----

const MB = 1024 * 1024
const GB = 1024 * MB
// A computer with this much memory or less is a small one: one heavy job at a time by default
// (computerQueue's defaultLimit) and a careful start after it closed unexpectedly twice.
export const SMALL_MACHINE_BYTES = SMALL_MEMORY_BYTES
// Tight: macOS says memory is critical, or less than this share (and this much) is available.
export const TIGHT_SHARE = 0.05
export const TIGHT_MIN_BYTES = 400 * MB

export const isSmallMachine = (totalBytes: number): boolean => totalBytes > 0 && totalBytes <= SMALL_MACHINE_BYTES

// Why memory is tight right now, in plain words, or null.
export function tightWhy(r: MemoryReading | null | undefined): string | null {
  if (!r || !(r.totalBytes > 0)) return null
  if (r.pressure === 'critical') return 'macOS says memory is critically low'
  // On a Mac without macOS's own reading, "free" is not "available": never call it tight on that alone.
  if (r.source === 'os' && r.platform === 'darwin') return null
  if (r.availBytes < Math.max(TIGHT_MIN_BYTES, r.totalBytes * TIGHT_SHARE)) return `only ${Math.round(r.availBytes / MB)} MB of ${Math.round(r.totalBytes / GB)} GB memory is available`
  return null
}

// Memory in use (0-100) for the computer queue's memory gate (computerQueue.ts ram; SAFE-20), from what the computer can
// spare. null when not known: a Mac without macOS's own figure only has os.freemem(), which sits at 1-2% on a healthy
// Mac, so reading it as "available" would hold every heavy job but one for ever (Mac check, 2026-11-09).
export function usedPercentOf(r: MemoryReading | null | undefined): number | null {
  if (!r || !(r.totalBytes > 0)) return null
  if (r.source === 'os' && r.platform === 'darwin') return null
  return Math.max(0, Math.min(100, (100 * (r.totalBytes - r.availBytes)) / r.totalBytes))
}

// The information card (resourceGuard.ts memoryNotice), in plain words.
export function memoryCardText(why: 'tight' | 'careful'): { question: string; reason: string; impact: string } {
  return why === 'careful'
    ? {
        question: 'Evani.App closed unexpectedly twice in a short time.',
        reason: 'This usually means the computer ran out of memory. For the next half hour Evani.App runs one heavy job, such as tests or a build, at a time.',
        impact: 'Running fewer helpers at once, or closing programs you don’t need, makes it less likely to happen again.'
      }
    : {
        question: 'Your computer is very short of memory.',
        reason: 'Evani.App may close unexpectedly if this goes on. For now it runs one heavy job, such as tests or a build, at a time.',
        impact: 'Running fewer helpers at once, or closing programs you don’t need, frees memory.'
      }
}

// What a snapshot (freezeWatch.ts, kept in last-activity.json) says about memory: its pc block.
export interface SnapshotMemory {
  freeMB?: number
  totalMB?: number
  availMB?: number
  pressure?: Pressure
  swapUsedMB?: number
}

// Was the computer short of memory in that snapshot? 'yes', 'maybe' (only an old-style "free"
// number on a Mac, which can't say), or 'no'.
export function snapshotLow(pc: SnapshotMemory | null | undefined, platform: string): 'yes' | 'maybe' | 'no' {
  if (!pc || !(Number(pc.totalMB) > 0)) return 'no'
  const total = Number(pc.totalMB)
  if (pc.pressure === 'critical') return 'yes'
  const limit = Math.max(TIGHT_MIN_BYTES / MB, total * TIGHT_SHARE)
  if (typeof pc.availMB === 'number') return pc.availMB < limit ? 'yes' : pc.pressure === 'warn' ? 'maybe' : 'no'
  if (typeof pc.freeMB !== 'number') return 'no'
  if (platform === 'darwin') return pc.freeMB < limit ? 'maybe' : 'no'
  return pc.freeMB < limit ? 'yes' : 'no'
}
