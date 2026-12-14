// The thread-check heartbeat (docs/keep-goal-moving.md, Settings "Check threads regularly"). While at
// least one worker runs in a project, a cheap timer reads its threads' status every few minutes
// (20 by default; no model call). Only when it finds a thread stalled (running, nothing for 15 min),
// asking for help, or ended more than 10 minutes ago without a final report does it send that
// project's orchestrator ONE short notice naming them ("[Evani.App: thread check] ..."); a healthy
// sweep is silent. The same thread and problem is named at most once per 30 minutes; sweeps that find
// nothing new back off (20 -> 40 -> 60 min); no timer runs while no worker does, or while the
// project is paused or an update holds it.
//
// It is the safety net under the event-driven checks that already exist: per-thread stall wake-ups
// (threadStallCore.ts), the recovery desk for Pending action, blocked steps, failed ends and
// unconfirmed deliveries (threadRecoveryCore.ts), and the completion report (deliveryReportCore.ts).
// Plain logic with everything passed in (tests/keepGoalMoving.test.mjs). Wired in threadCheck.ts.

import { researchDelivered } from '../shared/researchDelivered'
import { heldWait, type RunWait } from '../shared/jobWaits'
import { HEALTHY_HOW } from '../shared/bible/orchestration' // words: the Evani Bible

export const THREAD_CHECK_PREFIX = '[Evani.App: thread check]'
export const STALLED_MS = 15 * 60_000
export const NO_REPORT_MS = 10 * 60_000
// An ended thread older than this is history, not a fresh problem (the recovery desk has it).
export const NO_REPORT_WINDOW_MS = 3 * 60 * 60_000
export const DEDUPE_MS = 30 * 60_000
// A notice that couldn't go (the orchestrator was mid-turn or its own question was open): looked at again this soon,
// freshly worked out, instead of being queued to arrive stale (owner's report 2026-11-20).
export const NOT_SENT_RETRY_MS = 60_000

// The few AgentRun fields it reads.
export interface CheckRun {
  id: string
  task: string
  startedAt: number
  endedAt?: number
  lastAt?: number
  summary?: string
  paused?: boolean
  handedOver?: boolean
  archived?: unknown
  help?: unknown
  end?: { kind: string }
  deliveryConfirmed?: unknown
  researchReport?: { file: string; at: number } // a research helper's saved report: its delivery
  healthy?: { at: number } // a check found it healthy (AgentRun.healthy): its quiet window starts again there
  wait?: RunWait // Stage 5 S1: its recorded wait (src/shared/jobWaits.ts): with jobs.waits on, never a problem to chase
  resolved?: unknown
}

export type ProblemKind = 'stalled' | 'help' | 'no-report'
export interface ThreadProblem {
  id: string
  task: string
  kind: ProblemKind
  detail: string
}

const mins = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`

// The worker counts as running (and so keeps the heartbeat going).
export const isRunning = (r: CheckRun): boolean => !r.endedAt && !r.paused && !r.archived

// `waitingOnComputer`: its heavy step waits for a slot in the computer queue (src/main/computerQueue.ts): never stalled.
export function threadProblems(runs: readonly CheckRun[], now: number, waitingOnComputer?: (runId: string) => boolean): ThreadProblem[] {
  const out: ThreadProblem[] = []
  for (const r of runs) {
    if (r.archived) continue
    if (!r.endedAt && waitingOnComputer?.(r.id)) continue
    // Stage 5 S1: a waiting thread is never stalled, asking for help or missing a report: it carries on by itself.
    if (heldWait(r)) continue
    // A research helper that ended with its report saved is done: nothing to chase.
    if (r.endedAt && researchDelivered(r)) continue
    const task = r.task.replace(/\s+/g, ' ').trim().slice(0, 80)
    if (r.help && !r.paused) {
      out.push({ id: r.id, task, kind: 'help', detail: 'asked for help' })
      continue
    }
    if (isRunning(r)) {
      // A check that found it healthy starts its quiet window again (owner's request, 2026-10-26).
      const quiet = now - Math.max(r.lastAt ?? 0, r.startedAt ?? 0, r.healthy?.at ?? 0)
      if (quiet > STALLED_MS) out.push({ id: r.id, task, kind: 'stalled', detail: `running, nothing for ${mins(quiet)}` })
      continue
    }
    if (!r.endedAt || r.paused || r.handedOver || r.summary?.trim() || r.deliveryConfirmed || r.end?.kind === 'stopped') continue
    const since = now - r.endedAt
    if (since > NO_REPORT_MS && since < NO_REPORT_WINDOW_MS) out.push({ id: r.id, task, kind: 'no-report', detail: `ended ${mins(since)} ago without a final report` })
  }
  return out
}

// The next wait: the chosen interval while it finds things, then x2, x3 (at most 60 min, or the
// interval itself when that is longer) while sweeps find nothing new.
export function nextIntervalMs(minutes: number, quietSweeps: number): number {
  const base = minutes * 60_000
  const cap = Math.max(base, Math.min(base * 3, 60 * 60_000))
  return Math.min(base * (1 + Math.max(0, quietSweeps)), cap)
}

export function noticeText(problems: readonly ThreadProblem[]): string {
  const list = problems.slice(0, 8).map((p) => `“${p.task}” (${p.id}): ${p.detail}`).join('; ')
  const more = problems.length > 8 ? `; and ${problems.length - 8} more` : ''
  return `${THREAD_CHECK_PREFIX} ${problems.length === 1 ? 'One thread needs' : `${problems.length} threads need`} a look: ${list}${more}. ` +
    'Use get_thread on each, find the cause and make the smallest fix that gets it moving (Keep the goal moving). ' +
    'If one is only quiet in a long step and healthy, record that with thread_edit healthy (' + HEALTHY_HOW + '), not only in chat: its Stuck badge clears until it stays quiet a full stall time after your check.'
}

export interface ThreadCheckDeps {
  now(): number
  settings(): { on: boolean; minutes: number }
  runs(projectId: string): readonly CheckRun[]
  // Its heavy step waits in the computer queue (src/main/computerQueue.ts): Waiting, never a problem to chase.
  waitingOnComputer?(projectId: string, runId: string): boolean
  // Why no check runs for it now (paused, an update holds it, side-by-side copy...), or null.
  held(projectId: string): string | null
  // The one notice to its orchestrator (the only step that can use a model).
  notify(projectId: string, text: string, problems: readonly ThreadProblem[]): Promise<void> | void
  audit?(projectId: string, problems: readonly ThreadProblem[]): void
  schedule(at: number, fn: () => void): () => void
  log?(line: string): void
}

export function createThreadCheck(d: ThreadCheckDeps) {
  const state = new Map<string, { cancel: (() => void) | null; quiet: number; sent: Map<string, number> }>()
  const stateOf = (projectId: string) => {
    let s = state.get(projectId)
    if (!s) state.set(projectId, (s = { cancel: null, quiet: 0, sent: new Map() }))
    return s
  }
  const stop = (projectId: string) => {
    const s = state.get(projectId)
    if (!s) return
    s.cancel?.()
    s.cancel = null
    s.quiet = 0
  }
  const active = (projectId: string): boolean => d.settings().on && !d.held(projectId) && d.runs(projectId).some(isRunning)

  // On every activity change: start the timer when a worker runs, stop it when none does.
  function kick(projectId: string): void {
    if (!active(projectId)) return stop(projectId)
    const s = stateOf(projectId)
    if (s.cancel) return
    s.cancel = d.schedule(d.now() + nextIntervalMs(d.settings().minutes, s.quiet), () => {
      s.cancel = null
      void sweep(projectId)
    })
  }

  async function sweep(projectId: string): Promise<ThreadProblem[]> {
    if (!active(projectId)) {
      stop(projectId)
      return []
    }
    const s = stateOf(projectId)
    const now = d.now()
    for (const [k, at] of s.sent) if (now - at >= DEDUPE_MS) s.sent.delete(k)
    const fresh = threadProblems(d.runs(projectId), now, d.waitingOnComputer ? (runId) => !!d.waitingOnComputer?.(projectId, runId) : undefined).filter((p) => !s.sent.has(`${p.id}\n${p.kind}`))
    if (fresh.length) {
      for (const p of fresh) s.sent.set(`${p.id}\n${p.kind}`, now)
      s.quiet = 0
      try {
        d.audit?.(projectId, fresh)
      } catch {
        // The audit line is best effort.
      }
      try {
        await d.notify(projectId, noticeText(fresh), fresh)
        d.log?.(`${projectId}: thread check named ${fresh.map((p) => `${p.id} (${p.kind})`).join(', ')}`)
      } catch (e) {
        // Not sent: nothing is remembered as told, and the next look (soon) works it out afresh.
        for (const p of fresh) s.sent.delete(`${p.id}\n${p.kind}`)
        d.log?.(`${projectId}: thread check notice not sent (${e instanceof Error ? e.message : String(e)})`)
        if (active(projectId)) {
          s.cancel?.()
          s.cancel = d.schedule(d.now() + NOT_SENT_RETRY_MS, () => {
            s.cancel = null
            void sweep(projectId)
          })
        }
        return []
      }
    } else s.quiet++
    kick(projectId)
    return fresh
  }

  // A notice that ran out unsent in the orchestrator's outbox (claudeDispatchCore.ts expiry): its threads may be named again.
  function forget(projectId: string, ids: readonly string[]): void {
    const s = state.get(projectId)
    if (!s) return
    for (const k of [...s.sent.keys()]) if (ids.includes(k.split('\n')[0])) s.sent.delete(k)
  }

  return { kick, sweep, stop, forget, timerOn: (projectId: string) => !!state.get(projectId)?.cancel, quietSweeps: (projectId: string) => state.get(projectId)?.quiet ?? 0 }
}

export type ThreadCheck = ReturnType<typeof createThreadCheck>
