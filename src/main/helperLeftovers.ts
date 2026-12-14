// Shut down, not in use (SAFE-15; the rules and the finding: helperLeftoversCore.ts). A helper that has finished for good
// (its run ended and nothing carries it on: helperLeftoversCore.runFinished) has what it left running stopped about a
// minute later (SHUTDOWN_GRACE_MS): everything its helper-host engines started that still runs, and its leftover lines
// in the computer queue, except what is still in use (see SAFE-15; helperLeftoversCore.shutdownPlan). Stopped by
// process id, never by name; Evani.App, the helper hosts and other helpers' engines are never touched. Its Threads row says what was shut down and what was kept (shutDownNote).
//
// Fed by helperHost.ts (noteHelperEngine when a hosted engine starts or is taken back, helperEngineExited when it ends)
// and by every activity change (a run that finishes). What a session Evani.App runs itself leaves is processJob.ts's.

import { killTree } from './killTree'
import { getActivity, onActivityChange, updateExternalRun } from './activity'
import { liveHostRecords } from './helperHostRoots'
import { createdMs } from './procFamilyCore'
import { powershellExe, run } from './resourceRows'
import { CPU_SCRIPT, parseCpuRows } from './sessionLifeCore'
import { SHUTDOWN_GRACE_MS, START_SLACK_MS, addListen, leftBehind, localPorts, parseLsof, parseNetstat, parsePs, runFinished, shutDownNote, shutdownPlan, type GoneEngine, type LeftProc, type PortFacts } from './helperLeftoversCore'

const log = (line: string) => console.log(`[shut down] ${line}`)

interface EngineRec extends GoneEngine {
  sid: string
}

const engines = new Map<string, EngineRec[]>() // by `${projectId}\n${runId}`
const scheduled = new Set<string>()
const done = new Set<string>() // `${key}\n${endedAt}`: swept once per ending (a resumed helper that ends again is swept again)
const keyOf = (projectId: string, runId: string) => `${projectId}\n${runId}`

/** A helper's engine started on (or was taken back from) the helper host. */
export function noteHelperEngine(projectId: string, runId: string, sid: string, startedAt: number): void {
  const list = engines.get(keyOf(projectId, runId)) ?? []
  if (!list.some((e) => e.sid === sid)) list.push({ sid, pid: 0, startedAt })
  engines.set(keyOf(projectId, runId), list)
}

/** It ended (its host said so). `pid`: its program's id, as the host gave it. */
export function helperEngineExited(projectId: string, runId: string, sid: string, pid: number | undefined): void {
  const e = engines.get(keyOf(projectId, runId))?.find((x) => x.sid === sid)
  if (!e) return
  e.pid = pid ?? 0
  e.exitedAt = Date.now()
  check(projectId)
}

const runOf = (projectId: string, runId: string) => getActivity(projectId).runs.find((r) => r.id === runId)

/** The runs to look at in a project: those with a hosted engine, and those with a line in the computer queue. */
async function candidates(projectId: string): Promise<string[]> {
  const ids = new Set<string>()
  for (const k of engines.keys()) {
    const [p, r] = k.split('\n')
    if (p === projectId) ids.add(r)
  }
  try {
    const { computerQueueView } = await import('./computerQueue')
    for (const j of computerQueueView().running ?? []) if (j.projectId === projectId && j.leftover) ids.add(j.runId)
  } catch {
    // No queue (tests).
  }
  return [...ids]
}

function check(projectId: string): void {
  void candidates(projectId).then((ids) => {
    for (const runId of ids) {
      const run = runOf(projectId, runId)
      if (!runFinished(run)) continue
      const key = keyOf(projectId, runId)
      if (scheduled.has(key) || done.has(`${key}\n${run!.endedAt ?? 0}`)) continue
      scheduled.add(key)
      const t = setTimeout(() => {
        scheduled.delete(key)
        void sweep(projectId, runId).catch((e) => log(`couldn't look at what ${runId} left: ${(e as Error).message}`))
      }, SHUTDOWN_GRACE_MS)
      t.unref?.()
    }
  })
}

let hooked = false
/** Listens for helpers that finish (index.ts, once at start). */
export function startHelperLeftovers(): void {
  if (hooked) return
  hooked = true
  onActivityChange((projectId) => check(projectId), 'shut down what finished helpers leave')
}

// ---- One look ----

async function snapshot(): Promise<LeftProc[] | null> {
  if (process.platform === 'win32') {
    const out = await run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', CPU_SCRIPT], 20_000)
    if (!out) return null
    return parseCpuRows(out).map((r) => {
      const startMs = createdMs(r.created)
      return { pid: r.pid, ppid: r.ppid, cmd: r.cmd, ...(startMs !== undefined ? { startMs } : {}) }
    })
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,pgid=,etime=,command='], 10_000)
  return out ? parsePs(out, Date.now()) : null
}

async function portFacts(): Promise<PortFacts> {
  if (process.platform === 'win32') return parseNetstat((await run('netstat', ['-ano'], 10_000)) ?? '')
  return parseLsof((await run('lsof', ['-nP', '-iTCP'], 10_000)) ?? '')
}

async function keptPagePorts(): Promise<number[]> {
  const urls: string[] = []
  try { urls.push(...(await import('./browser')).openPageUrls()) } catch { /* no Browser tab */ }
  try { urls.push(...(await import('./appStudioPanes')).paneUrls()) } catch { /* no App Studio */ }
  return localPorts(urls)
}

/**
 * Who uses what: the ports of pages open in the Browser tab and App Studio (`keep`), who listens and who is connected
 * (`facts`), and kept ports whose owner couldn't be found (`unsure`: then nothing should be stopped). Shared with the
 * leftover sweep (procRegistry.ts).
 */
export async function inUseFacts(): Promise<{ keep: number[]; facts: PortFacts; unsure: number[] }> {
  const keep = await keptPagePorts()
  const facts = await portFacts()
  // Windows' listening list can leave servers out (since the 2026-10-28 updates): a kept page's server is also found by
  // the server side of a short connection to it, as processJob.ts does for a session's leftovers.
  let unsure: number[] = []
  if (process.platform === 'win32' && keep.length) {
    try {
      const r = await (await import('./processJob')).portOwnersChecked(keep)
      for (const [port, pids] of r.owners) for (const pid of pids) addListen(facts, pid, port)
      unsure = r.unresolved.filter((port) => ![...facts.listens.values()].some((l) => l.includes(port)))
    } catch {
      unsure = keep.filter((port) => ![...facts.listens.values()].some((l) => l.includes(port)))
    }
  }
  return { keep, facts, unsure }
}

/** Programs and what they started (the queue's leftover lines, found by id), within the snapshot. */
function treesOf(procs: readonly LeftProc[], roots: readonly number[], protect: ReadonlySet<number>): LeftProc[] {
  const byPid = new Map(procs.map((p) => [p.pid, p] as const))
  const out = new Map<number, LeftProc>()
  const stack = roots.map((pid) => byPid.get(pid)).filter((p): p is LeftProc => !!p)
  while (stack.length) {
    const p = stack.pop()!
    if (out.has(p.pid) || protect.has(p.pid) || p.pid <= 4) continue
    out.set(p.pid, p)
    for (const k of procs) if (k.ppid === p.pid && k.pid !== p.pid && !(p.startMs !== undefined && k.startMs !== undefined && k.startMs + 1000 < p.startMs)) stack.push(k)
  }
  return [...out.values()]
}

function stopPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid || pid === process.ppid) return
  try {
    if (process.platform === 'win32') {
      void killTree(pid) // killTree.ts: time-limited, by id, the whole tree
      return
    }
    process.kill(pid, 'SIGTERM')
    // Still there after a few seconds: ended for good.
    setTimeout(() => { try { process.kill(pid, 0); process.kill(pid, 'SIGKILL') } catch { /* gone */ } }, 4000).unref?.()
  } catch {
    // Already gone.
  }
}

async function sweep(projectId: string, runId: string): Promise<void> {
  const run = runOf(projectId, runId)
  if (!runFinished(run)) return // carried on meanwhile: what it runs is its own again
  const key = keyOf(projectId, runId)
  done.add(`${key}\n${run!.endedAt ?? 0}`)
  const procs = await snapshot()
  if (!procs) return
  // Never touched: Evani.App, the helper hosts, and every engine still running.
  const protect = new Set<number>([process.pid, process.ppid])
  for (const h of liveHostRecords()) protect.add(h.pid)
  for (const list of engines.values()) for (const e of list) if (!e.exitedAt && e.pid) protect.add(e.pid)
  const left = new Map<number, LeftProc>()
  // Its own engines, and those of the helpers whose thread it carried on (a handover: what they left was handed to it).
  const keys = [key]
  for (let r = run, n = 0; r?.continues && n < 20; r = runOf(projectId, r.continues), n++) keys.push(keyOf(projectId, r.continues))
  for (const k of keys) {
    const list = engines.get(k) ?? []
    for (const e of list.filter((x) => x.exitedAt && x.pid)) {
      for (const p of leftBehind(procs, e, process.platform, protect)) left.set(p.pid, p)
    }
    const rest = list.filter((x) => !x.exitedAt)
    if (rest.length) engines.set(k, rest)
    else engines.delete(k)
  }
  // Its leftover lines in the computer queue (adopted programs, background runs), by the ids the queue's look found.
  let queueIds: string[] = []
  try {
    const q = await import('./computerQueue')
    // Only a program that started after its helper did: an id the queue saw earlier may belong to another program now.
    const since = (run!.startedAt ?? Date.now()) - START_SLACK_MS
    const started = new Map(procs.map((p) => [p.pid, p.startMs] as const))
    const roots = q.queue.jobPids().filter((j) => j.projectId === projectId && j.runId === runId).flatMap((j) => j.pids).filter((pid) => (started.get(pid) ?? -1) >= since)
    for (const p of treesOf(procs, roots, protect)) left.set(p.pid, p)
    queueIds = (q.computerQueueView().running ?? []).filter((j) => j.projectId === projectId && j.runId === runId).map((j) => j.id)
  } catch {
    // No queue (tests).
  }
  if (!left.size) return
  const { keep, facts, unsure } = await inUseFacts()
  // Fail safe: a kept page's port whose owner could not be found may belong to one of these programs. Stop nothing, say so.
  if (unsure.length) {
    log(`${run!.task?.slice(0, 60) || runId}: owner of port ${unsure.join(', ')} unknown, kept ${[...left.keys()].join(', ')} (not stopped)`)
    return
  }
  const plan = shutdownPlan([...left.values()], facts, keep)
  for (const p of plan.stop) stopPid(p.pid)
  if (!plan.kept.length && queueIds.length) {
    try {
      const q = await import('./computerQueue')
      for (const id of queueIds) q.queue.release(id, 'its helper finished: shut down, not in use')
    } catch {
      // Its programs are gone: the queue's next look frees the line.
    }
  }
  const note = shutDownNote(plan.stop, plan.kept)
  log(`${run!.task?.slice(0, 60) || runId}: stopped ${plan.stop.map((p) => p.pid).join(', ') || 'nothing'}; kept ${plan.kept.map((k) => `${k.proc.pid} (${k.why})`).join(', ') || 'nothing'}`)
  if (note) updateExternalRun(projectId, runId, { shutDownNote: note })
}
