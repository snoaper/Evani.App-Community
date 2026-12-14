// Heavy programs started outside the computer queue (owner, 2026-11-01: "you're not capturing all of the jobs properly…
// which you should be"). A helper's headless test browser, a cargo/rustc build it started with Start-Process, a dev
// server, a Blender or python render: the processes panel already knows each one, which project it belongs to and which
// helper started it (procManagerCore.ts, procAttrCore.ts: one home for that, never a second tracker). The queue counts
// those it isn't already running as one of its own jobs: they show under "Running now" as "started outside the queue",
// count toward the heavy-jobs limit, and the CPU-room check sees their load in the whole computer's reading. They can't
// be made to wait (they already run); the queue never stops, pauses or re-prioritises them.
//
// Pure: no Electron, no fs (tests/computerQueueCaptures.test.mjs). Wired in computerQueue.ts; shown by
// src/renderer/src/components/ComputerQueuePanel.tsx.

import type { ProcItem, ProcView } from '../shared/procs'
import type { QueueOutsideView } from '../shared/computerQueue'
import { gpuProgram } from '../shared/gpuBrowserFlags'

/** A running queue job, as far as telling its programs apart needs. */
export interface QueuedRun {
  projectId: string
  runId: string
  startedAt?: number
  pids?: readonly number[]
  gpu?: boolean // a graphics-card job: it already holds the card's place
}

// A program its helper started this soon before the helper's queued job got its place still belongs to that job.
export const SAME_JOB_EARLY_MS = 5_000

// A server (or small tool) that sits idle takes no room: it holds a slot only while it really uses the computer, never
// because of its label (owner, 2026-11-02: two idle "Python server" rows held 5 of 3 slots on a PC at 30% CPU). Builds,
// browsers, emulators, encoders and the like count as before; a reading that is missing counts too (in doubt, count it).
export const IDLE_CPU_PERCENT = 3
export const IDLE_MEMORY_BYTES = 500 * 1024 * 1024
export function idleServer(it: Pick<ProcItem, 'kind' | 'cpu' | 'memory'>): boolean {
  if (it.kind !== 'server' && it.kind !== 'tool') return false
  if (typeof it.cpu !== 'number' || typeof it.memory !== 'number' || !Number.isFinite(it.cpu) || !Number.isFinite(it.memory)) return false
  return it.cpu < IDLE_CPU_PERCENT && it.memory < IDLE_MEMORY_BYTES
}

// Real, current load decides, whatever the program is (owner, 2026-11-03: "Test browser: headless Chrome (0% CPU)" and
// "dx (0% CPU)" held slots for 20-40 minutes while helpers' tests waited). The processes panel's looks (every 5 s) are
// kept per program and judged over a short window, never one sample and never by type:
//   - busy = average CPU over the last 30 s is 3% or more of the PC, or its memory grew by 200 MB or more in that window
//     (it is loading or building something; the processes list has no GPU reading, so memory growth is the second signal);
//   - a program that was busy keeps its slot for 60 s after it last was (HOLD), so a test browser that pauses between
//     steps does not flicker in and out;
//   - a program seen for less than 30 s has no window yet and counts (in doubt, count it), as does one with no reading.
// Real builds and emulators still count while they work (their CPU is up); the PC-wide CPU budget rule is untouched.
export const LOAD_WINDOW_MS = 30_000
export const LOAD_HOLD_MS = 60_000
export const LOAD_BUSY_CPU_PERCENT = 3
export const LOAD_BUSY_MEMORY_GROWTH_BYTES = 200 * 1024 * 1024

interface LoadSample { t: number; cpu: number; mem: number }
interface LoadTrack { first: number; samples: LoadSample[]; lastBusy: number }

export interface OutsideLoad {
  /** Record one look of the processes panel (call at every look). */
  record(view: ProcView | null | undefined, now: number): void
  /** True when this program has been idle long enough to take no slot. */
  idle(id: string, now: number): boolean
}

export function createOutsideLoad(): OutsideLoad {
  const tracks = new Map<string, LoadTrack>()
  return {
    record(view, now) {
      const seen = new Set<string>()
      for (const p of view?.projects ?? []) for (const it of p.items ?? []) {
        seen.add(it.id)
        let tr = tracks.get(it.id)
        if (!tr) { tr = { first: now, samples: [], lastBusy: now }; tracks.set(it.id, tr) }
        const cpu = typeof it.cpu === 'number' && Number.isFinite(it.cpu) ? Math.max(0, it.cpu) : NaN
        const mem = typeof it.memory === 'number' && Number.isFinite(it.memory) ? it.memory : NaN
        if (Number.isNaN(cpu)) { tr.lastBusy = now; continue } // no reading: counts
        tr.samples.push({ t: now, cpu, mem })
        while (tr.samples.length > 1 && tr.samples[0].t < now - LOAD_WINDOW_MS) tr.samples.shift()
        if (now - tr.first < LOAD_WINDOW_MS) { tr.lastBusy = now; continue } // no full window yet: counts
        const avg = tr.samples.reduce((a, s) => a + s.cpu, 0) / tr.samples.length
        const mems = tr.samples.map((s) => s.mem).filter((m) => !Number.isNaN(m))
        const grew = mems.length > 1 && mems[mems.length - 1] - Math.min(...mems) >= LOAD_BUSY_MEMORY_GROWTH_BYTES
        if (avg >= LOAD_BUSY_CPU_PERCENT || grew) tr.lastBusy = now
      }
      for (const id of [...tracks.keys()]) if (!seen.has(id)) tracks.delete(id)
    },
    idle(id, now) {
      const tr = tracks.get(id)
      if (!tr) return false // never looked at: counts
      return now - tr.lastBusy >= LOAD_HOLD_MS
    }
  }
}

/**
 * The queued job that already counts this program (its own programs, or its helper's programs started since it began).
 * Its helper's only when that is proven (`sure`: the step's own shell is above it): a "Likely" match is a guess by its
 * command's words, and a guess never takes a program out of the count (2026-12-11, a Satoshi's Deep test was put down
 * to an Evani.Dev job).
 */
export function coveringJob<J extends QueuedRun>(projectId: string, it: Pick<ProcItem, 'pid' | 'startedAt' | 'job'>, jobs: readonly J[]): J | null {
  for (const j of jobs) {
    if (j.pids?.includes(it.pid)) return j
    if (j.projectId !== projectId || !it.job || it.job.sure === false || it.job.agentId !== j.runId || j.startedAt === undefined) continue
    if (it.startedAt >= j.startedAt - SAME_JOB_EARLY_MS) return j
  }
  return null
}
export const coveredByQueue = (projectId: string, it: Pick<ProcItem, 'pid' | 'startedAt' | 'job'>, jobs: readonly QueuedRun[]): boolean => !!coveringJob(projectId, it, jobs)

/**
 * The heavy programs a project's helpers run outside the queue, from the processes panel's own list: every row tied to
 * a project (never "Other heavy programs on this PC", the owner's own browser or apps), not one being closed, not one a
 * queued job already counts. Oldest first. `totalMemBytes` turns its memory into a share of the computer's.
 */
export function outsidePrograms(view: ProcView | null | undefined, jobs: readonly QueuedRun[], totalMemBytes: number, load?: OutsideLoad | null, now: number = Date.now()): QueueOutsideView[] {
  const out: QueueOutsideView[] = []
  for (const p of view?.projects ?? []) {
    for (const it of p.items ?? []) {
      if (it.viewOnly || it.closing) continue
      if (coveredByQueue(p.projectId, it, jobs)) continue
      if (idleServer(it)) continue
      if (load?.idle(it.id, now)) continue
      out.push({
        id: `outside:${it.id}`,
        pid: it.pid,
        projectId: p.projectId,
        projectName: p.name ?? '',
        label: it.label,
        kind: it.kind,
        ...(it.detail ? { command: it.detail } : {}),
        startedAt: it.startedAt,
        ...(it.job ? { runId: it.job.agentId, thread: it.job.title, sure: it.job.sure } : {}),
        ...(typeof it.cpu === 'number' && Number.isFinite(it.cpu) ? { cpu: Math.max(0, it.cpu) } : {}),
        ...(typeof it.memory === 'number' && Number.isFinite(it.memory) ? { memory: it.memory, ...(totalMemBytes > 0 ? { ram: (100 * it.memory) / totalMemBytes } : {}) } : {}),
        ...(it.fromBefore ? { fromBefore: true } : {}),
        ...(gpuProgram(it) ? { gpu: true } : {})
      })
    }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt)
}

/**
 * Programs that render on the graphics card and hold its one place (SAFE-17) although the list above leaves them out:
 *   - a test browser the CPU reading calls idle, while the card itself is busy (`cardBusy`: gpuReading.ts). A page that
 *     saturates the card can sit near 0% CPU: on 7 Nov 2026 one stopped answering for 120 s, and the card's watchdog reset
 *     it six times that day while several such browsers and a render ran side by side;
 *   - one inside a queued job that is not a graphics-card job (a test run or a check that starts a rendering browser),
 *     while it works or the card is busy: one per job, as a graphics-card job counts once however many browsers it starts.
 * They count only toward the graphics-card bound, never toward the heavy-job slots: an idle browser still takes no slot
 * (owner, 2026-11-03), and a render that waits for them starts after GPU_OUTSIDE_WAIT_MS all the same.
 */
export function gpuHolders(view: ProcView | null | undefined, jobs: readonly QueuedRun[], load: OutsideLoad | null | undefined, cardBusy: boolean | null, now: number = Date.now()): number {
  let quiet = 0
  const jobsDrawing = new Set<string>()
  for (const p of view?.projects ?? []) {
    for (const it of p.items ?? []) {
      if (it.viewOnly || it.closing || !gpuProgram(it)) continue
      const quietNow = idleServer(it) || !!load?.idle(it.id, now)
      const j = coveringJob(p.projectId, it, jobs)
      if (j) {
        // Inside a job: it holds the card while it works, or while the card is busy (quiet and the card idle: it doesn't).
        if (!j.gpu && (!quietNow || cardBusy === true)) jobsDrawing.add(`${j.projectId}\u0000${j.runId}`)
        continue
      }
      if (quietNow && cardBusy === true) quiet++ // a working one is in outsidePrograms' list already
    }
  }
  return quiet + jobsDrawing.size
}

/** The same programs as last time (by id)? Their numbers change every look; only a program starting or ending matters. */
export const sameOutside = (a: readonly Pick<QueueOutsideView, 'id'>[], b: readonly Pick<QueueOutsideView, 'id'>[]): boolean =>
  a.length === b.length && a.every((x, i) => x.id === b[i].id)
