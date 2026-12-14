// Stage 6 T5, wired to the app: what the job record (Stage 5 S4/S5) says is really going on with a thread the
// orchestrator acts on (the rules: orchestratorDirectCore.ts turnEndedWhy and pickUpOf). The thread tools
// (threadRepair.ts) read it so they never refuse a job that is truly finished or stuck with "still working" (a helper
// whose turn ended though its end never reached Evani.App) or "being picked back up" (a pick-up that never started, a
// try due later, a job its record says ended). The owner's live evidence of 2026-10-28: the orchestrator couldn't clear
// either, and the owner pressed Stop himself.
//
// Its facts are S4's and S5's own: whether the helper's process runs (jobResume.ts processAlive), the ending S5 recorded
// (jobEndings.ts recordedEnding: a wake-up that never came, a job that ended), and Claude Code's own report that a
// helper's task finished (chat.ts onTaskEvent). When the orchestrator's action really runs, the thread it acts on is
// settled to match (settleTruth): a turn that ended gets its end, and a pick-up the action carries on is let go, so the
// resume runner never starts a second copy. Loaded when used (threadRepair.ts), so its imports stay out of start-up.

import type { AgentRun } from '../shared/types'
import { recordedEnding } from '../shared/jobEndings'
import { isBeingResumed } from '../shared/workerEnd'
import { groupThreads } from '../shared/threadChain'
import { pickUpOf, turnEndedWhy } from './orchestratorDirectCore'
import type { RepairTruth } from './threadRepairCore'
import { processAlive } from './jobResume'
import { getActivity, setRunEnd, updateExternalRun } from './activity'
import { onTaskEvent } from './chat'
import { toolGate } from './toolGate'

const log = (line: string) => console.log(`[orchestrator direct] ${line}`)

// Claude Code's own word that a helper's task finished (task_notification), kept per project for a while: a helper
// inside the orchestrator's session whose end (SubagentStop) never reached Evani.App is not "still working".
const finished = new Map<string, Map<string, number>>()
const KEEP_MS = 24 * 3600_000
onTaskEvent((projectId, e) => {
  let m = finished.get(projectId)
  if (e.kind === 'started') { m?.delete(e.taskId); return }
  if (e.kind !== 'ended') return
  if (!m) finished.set(projectId, (m = new Map()))
  const now = Date.now()
  m.set(e.taskId, now)
  if (m.size > 500) for (const [id, at] of m) if (now - at > KEEP_MS || m.size > 500) m.delete(id)
})
/** Tests: Claude Code reported this helper's task finished (as its task_notification does). */
export function noteTaskFinished(projectId: string, taskId: string, at = Date.now()): void {
  let m = finished.get(projectId)
  if (!m) finished.set(projectId, (m = new Map()))
  m.set(taskId, at)
}
export const taskFinished = (projectId: string, runId: string): boolean => finished.get(projectId)?.has(runId) ?? false

// Tests: S4's process check without a running app (null: the real one).
let aliveForTests: ((projectId: string, run: AgentRun) => boolean) | null = null
export function setProcessAliveForTests(fn: typeof aliveForTests): void {
  aliveForTests = fn
}
const alive = (projectId: string, run: AgentRun): boolean => {
  try {
    return (aliveForTests ?? processAlive)(projectId, run)
  } catch {
    return true // unknown: taken as running, never as gone (S4's rule)
  }
}

const lastOf = (r: AgentRun): number => Math.max(r.lastAt ?? 0, r.startedAt ?? 0)

/** What is really going on with each thread of the project (`held`: runs a pause of yours, usage or the update holds). */
export function repairTruth(projectId: string, runs: readonly AgentRun[], held: ReadonlySet<string>, now = Date.now()): RepairTruth {
  const turnEnded = new Map<string, string>()
  const pickUp = new Map<string, { state: ReturnType<typeof pickUpOf>['state']; why: string; until?: number }>()
  const closed = toolGate.isClosedFor(projectId)
  for (const run of runs) {
    if (run.endedAt || run.archived) continue
    const ending = recordedEnding(run)
    const why = turnEndedWhy({
      now,
      ended: false,
      paused: !!run.paused || held.has(run.id) || closed || toolGate.jobPaused(run.id),
      processAlive: alive(projectId, run),
      taskFinished: taskFinished(projectId, run.id),
      wakeNeverCame: ending?.call === 'picking-back-up' && ending.endedAt === 0,
      lastAt: lastOf(run)
    })
    if (why) turnEnded.set(run.id, why)
  }
  const groups = groupThreads([...runs])
  for (const run of runs) {
    if (!run.endedAt || run.archived || !isBeingResumed(run) || held.has(run.id)) continue
    const g = groups.find((x) => x.segments.some((s) => s.id === run.id))
    const request = run.submittedRequest?.submissionId
    const newer = runs.filter((r) => r.id !== run.id && r.startedAt > run.startedAt && (g?.segments.some((s) => s.id === r.id) || (!!request && r.submittedRequest?.submissionId === request)))
    const running = !!g?.segments.some((s) => s.id !== run.id && !s.endedAt && !turnEnded.has(s.id))
    const ending = recordedEnding(run)
    pickUp.set(run.id, pickUpOf({ now, end: run.end!, newerStart: Math.max(0, ...newer.map((r) => r.startedAt)), running, lastAt: lastOf(run), ...(ending ? { ending: { call: ending.call, at: ending.at } } : {}) }))
  }
  return { turnEnded, pickUp }
}

/**
 * The orchestrator's action on these runs really runs (archive, restart, repair, a delivery confirmed, job_resume): a
 * turn that ended gets its end (its last step's time), and a pick-up the action carries on or clears is let go (the
 * resume runner then never starts a second copy). Returns what was settled, in plain words, for the thread's log.
 */
export function settleTruth(projectId: string, runIds: readonly string[], truth: RepairTruth | undefined): string[] {
  if (!truth) return []
  const out: string[] = []
  const runs = getActivity(projectId).runs
  for (const id of new Set(runIds)) {
    const run = runs.find((r) => r.id === id)
    if (!run) continue
    const ended = truth.turnEnded.get(id)
    if (ended && !run.endedAt) {
      updateExternalRun(projectId, id, { endedAt: lastOf(run) || Date.now() })
      out.push(`its turn had ended (${ended}), so Evani.App recorded its end`)
      log(`${projectId}/${id}: turn ended unseen (${ended}); end recorded for the orchestrator's action`)
    }
    const p = truth.pickUp.get(id)
    if (p && p.state !== 'in-flight' && run.end && isBeingResumed(run)) {
      setRunEnd(projectId, id, undefined)
      out.push(`Evani.App’s own pick-up (${p.why}) was let go, so it isn’t started twice`)
      log(`${projectId}/${id}: pick-up let go for the orchestrator's action (${p.state}: ${p.why})`)
    }
  }
  return out
}

/** The thread (every worker of it) a tool's id names, for settling. */
export function threadRunIds(projectId: string, id: string): string[] {
  const runs = getActivity(projectId).runs
  const g = groupThreads([...runs]).find((x) => x.segments.some((s) => s.id === String(id ?? '').trim()))
  return g ? g.segments.map((s) => s.id) : []
}
