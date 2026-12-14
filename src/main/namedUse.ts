// The named readout of who uses this PC (SAFE-32), wired up: the logic and the words are namedUseCore.ts.
//
// Costs next to nothing: it never lists the processes itself. It keeps the last look the footprint took (procRegistry.ts
// onLook: the 3-minute census, or resource_check's own look when that is older than a minute) and the PC's own per-thread
// processor times at that moment (os.cpus, free), and works the readout out only when someone asks: the computer queue
// panel (when it opens, then at most once a minute while it stays open) and resource_check. The graphics card's
// per-program counters are the ones resource_check already keeps for 20 s (gpuProcUse.ts). Display only: nothing here
// closes or changes anything.

import os from 'node:os'
import { freshFootprint, onLook, type LookSeen } from './procRegistry'
import { namedUseOf, type NamedUse, type SessionFact } from './namedUseCore'
import { gpuProcUseNow } from './gpuProcUse'
import { readSavedSessions } from './helperHostClientCore'
import { hostDir } from './helperHostKept'
import { getActivity } from './activity'
import { getState } from './store'

interface Seen {
  look: LookSeen
  threads: { idle: number; total: number }[] // per logical processor, at the look
}

let last: Seen | null = null
let prevThreads: { idle: number; total: number }[] | null = null
let threadsBetween: number[] | null = null

const threadTimes = (): { idle: number; total: number }[] =>
  os.cpus().map((c) => ({ idle: c.times.idle, total: c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }))

let started = false
/** Once at start (index.ts): listen to the footprint's looks. */
export function setupNamedUse(): void {
  if (started) return
  started = true
  onLook((look) => {
    const now = threadTimes()
    if (prevThreads && prevThreads.length === now.length) {
      threadsBetween = now.map((t, i) => {
        const total = t.total - prevThreads![i].total
        return total > 0 ? Math.max(0, Math.min(100, (100 * (total - (t.idle - prevThreads![i].idle))) / total)) : 0
      })
    }
    prevThreads = now
    last = { look, threads: now }
  })
}

/** The helper and chat sessions Evani.App can name: the helper hosts' records, with each run's title from its project. */
function sessionFacts(): SessionFact[] {
  const out: SessionFact[] = []
  let records: ReturnType<typeof readSavedSessions> = []
  try {
    records = readSavedSessions(hostDir())
  } catch {
    return out
  }
  const projects = getState().projects
  for (const r of records) {
    if (r.state !== 'running' || !(r.pid > 0)) continue
    const runId = typeof r.meta?.runId === 'string' ? r.meta.runId : ''
    const projectId = typeof r.meta?.projectId === 'string' ? r.meta.projectId : undefined
    const project = projects.find((p) => p.id === projectId)
    let run: { task?: string; endedAt?: number } | undefined
    try {
      run = projectId ? getActivity(projectId).runs.find((x) => x.id === runId) : undefined
    } catch {
      run = undefined
    }
    out.push({
      pid: r.pid,
      title: run?.task?.trim() || 'a helper',
      ...(project ? { project: project.name, projectId: project.id } : typeof r.meta?.project === 'string' ? { project: r.meta.project } : {}),
      running: run ? !run.endedAt : null
    })
  }
  return out
}

/** The readout now, from the last look no older than `maxAgeMs` (one look is taken when it is older). null: no look. */
export async function namedUseNow(maxAgeMs = 60_000): Promise<NamedUse | null> {
  await freshFootprint(maxAgeMs).catch(() => null)
  const seen = last
  if (!seen) return null
  const gpu = await gpuProcUseNow().catch(() => null)
  const busy = threadsBetween
  const s = getState()
  return namedUseOf(seen.look.procs, {
    appPid: process.pid,
    shellPid: seen.look.roots.find((r) => r.kind === 'shell')?.pid,
    hostPids: seen.look.roots.filter((r) => r.kind === 'host').map((r) => r.pid),
    register: seen.look.register,
    sessions: sessionFacts(),
    thisProjectId: s.selectedProjectId ?? undefined,
    before: seen.look.before,
    now: seen.look.takenAt,
    cores: Math.max(1, os.cpus().length),
    busyPercent: busy ? busy.reduce((a, b) => a + b, 0) / busy.length : null,
    perThreadBusy: busy,
    gpu
  })
}
