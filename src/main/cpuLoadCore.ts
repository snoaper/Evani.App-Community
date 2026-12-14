// The computer queue's load check, as it reads the processor (the 18 Nov 2026 freezes). Pure: no I/O, no Electron
// (tests/cpuLoad.test.mjs).
//
// Why: the whole-PC average hid the trouble. In the freeze recordings of 18 Nov (00:42, 00:53) the 4 small cores
// (logical 12-15 on the owner's i5-14400F) were 98.5-99.1% busy while the 12 main ones were 22-32%: the average read
// 40-50%, under the 60% budget, so the queue let more low-priority work in, and Windows ran that work on the full small
// cores. The processor queue (threads ready to run that wait for a core) reached 300 at the same time.
//
// What the check now counts, from the process owner's `cores` answer (procown/src/bin/owner/qos.rs) and Node's per-core
// times:
//   - While helpers' work is kept to the main cores (`pinning`: the owner's sweep, on mains power with two kinds of
//     core), a new job runs on the main cores only: its room is the main cores' load, and its share is of them. The
//     reading is the larger of the whole-PC average and the main cores' average.
//   - When it isn't (battery, switch off, an older owner), low-priority work lands on the small cores; with all of them
//     full (SMALL_FULL_PCT) the small cores' load is the reading.
//   - The processor queue, averaged over the owner's last looks: from one waiting thread per logical core it counts as
//     load, reaching 100% at QUEUE_FULL_PER_CORE per core (Windows' own rule of thumb for a processor bottleneck).
//     Except (3 Dec 2026, the queue held 10 jobs for 40+ minutes, one at a time, at "CPU 100%" with the main cores
//     48-62% busy): while helpers' work is kept to the main cores, every small core is full and the main cores are not
//     (under SMALL_FULL_PCT), the waiting threads are waiting for the small cores: a thread allowed on a main core would
//     get one of the idle ones. They are outside programs Windows keeps on the small cores (the virus scanner, browsers'
//     background tabs, other apps at low quality-of-service), a new job won't run there and holding it frees nothing, so
//     they are said but not counted.
// The budget itself is untouched (the owner's number, 60% here).

/** A small core counts as full at this busy percent. */
export const SMALL_FULL_PCT = 90
/** Threads waiting per logical core that make the processor queue read as 100%; it counts from half that. */
export const QUEUE_FULL_PER_CORE = 2
/** The owner's answer is used while it is at most this old. */
export const CORE_INFO_MAX_AGE_MS = 60_000

/** The process owner's `cores` answer: the small and main cores (logical indexes), whether helpers' work keeps off the small ones now, the processor queue. */
export interface CoreInfo {
  small: number[]
  main: number[]
  pinning: boolean
  queue: number | null
  queueAvg: number | null
  at: number
}

/** The load the queue admits by: `percent` of `cores` (the cores a new job may use), and in words what it is made of ('' when it is the plain average). */
export interface AdmissionLoad {
  percent: number
  cores: number
  basis: string
}

/** One core's times (os.cpus()[i].times). */
export interface CoreTimes {
  idle: number
  total: number
}

export const coreTimesOf = (cpus: readonly { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CoreTimes[] =>
  cpus.map((c) => ({ idle: c.times.idle, total: c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }))

/** Each core's busy percent (0-100) between two readings; null when they don't match (or no time passed). */
export function perCoreBetween(a: readonly CoreTimes[], b: readonly CoreTimes[]): number[] | null {
  if (!a.length || a.length !== b.length) return null
  const out: number[] = []
  for (let i = 0; i < a.length; i++) {
    const total = b[i].total - a[i].total
    if (!(total > 0)) return null
    out.push(Math.min(100, Math.max(0, (100 * (total - (b[i].idle - a[i].idle))) / total)))
  }
  return out
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0)

/** The owner's `cores` answer read safely (any field missing or wrong: left out). null: not an answer. */
export function parseCoreInfo(j: unknown, at: number): CoreInfo | null {
  if (!j || typeof j !== 'object') return null
  const o = j as Record<string, unknown>
  const idx = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < 1024) : [])
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  return { small: idx(o.small), main: idx(o.main), pinning: o.pinning === true, queue: num(o.queue), queueAvg: num(o.queueAvg), at }
}

/**
 * The load a new heavy job is admitted by. `percent`: the whole-PC average; `perCore`: each logical core's busy percent
 * over the same span (null: not known); `info`: the owner's last `cores` answer (null or stale: not known); `total`: the
 * logical cores. With nothing more known it is the average over every core, as before.
 */
export function admissionLoad(o: { percent: number; perCore?: readonly number[] | null; info?: CoreInfo | null; total: number; now: number }): AdmissionLoad {
  const total = Math.max(1, Math.floor(o.total))
  let percent = o.percent
  let cores = total
  const parts: string[] = []
  const info = o.info && o.now - o.info.at <= CORE_INFO_MAX_AGE_MS ? o.info : null
  const per = o.perCore && o.perCore.length >= total ? o.perCore : null
  let queueOnSmall = false // the processor queue is threads waiting for the small cores (the top of this file)
  if (info && per && info.small.length && info.main.length && [...info.small, ...info.main].every((i) => i < per.length)) {
    const small = info.small.map((i) => per[i])
    const full = small.filter((b) => b >= SMALL_FULL_PCT).length
    const mainBusy = mean(info.main.map((i) => per[i]))
    queueOnSmall = info.pinning && full === small.length && mainBusy < SMALL_FULL_PCT
    if (info.pinning) {
      // Helpers' work runs on the main cores only: their load is the room.
      percent = Math.max(percent, mainBusy)
      cores = info.main.length
      parts.push(`main cores ${Math.round(mainBusy)}%`)
    } else if (full === small.length) {
      // Low-priority work lands on the small cores, and they are full.
      percent = Math.max(percent, mean(small))
    }
    if (full) parts.push(`small cores ${full} of ${small.length} full`)
  }
  const q = info?.queueAvg
  if (q !== null && q !== undefined && q >= (QUEUE_FULL_PER_CORE / 2) * total && queueOnSmall) {
    parts.push(`${Math.round(q)} threads waiting for the small cores, not counted`)
  } else if (q !== null && q !== undefined && q >= (QUEUE_FULL_PER_CORE / 2) * total) {
    percent = Math.max(percent, Math.min(100, (100 * q) / (QUEUE_FULL_PER_CORE * total)))
    parts.push(`${Math.round(q)} threads waiting for a core`)
  }
  return { percent: Math.min(100, Math.max(0, percent)), cores, basis: parts.join(', ') }
}
