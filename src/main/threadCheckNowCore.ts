// The Threads row's "Check now" (src/shared/runStatus.ts): a quick read-only look at one job. Is the
// process behind it up, when did it last move (a step starting or finishing, as the stall watch saw it),
// is a step still running, and what is it on. No model call, nothing changes. Plain logic with its facts
// passed in (tests/runStatus.test.mjs); wired in threadCheckNow.ts.

import type { AgentRun } from '../shared/types'
import { QUIET_MS, endKind, type CheckFinding, type HealthyMark } from '../shared/runStatus'
import { stillGoing } from '../shared/workerEnd'

export interface CheckNowFacts {
  now: number
  chatOpen: boolean // the orchestrator's process is up (a hook worker runs inside it)
  sessionLive(runId: string): boolean // a worker in a session of its own is running (ownSessionWorkers)
  look(runId: string): { at: number; open: number } | undefined // the stall watch's view
  waitingOnYou(run: AgentRun): boolean
  waitingOnOthers(run: AgentRun): boolean
  // A zero-token look now (sessionLifeCore.ts: its stream, an open step, the commands it waits for).
  // null: no session of its own known here; the stall watch's last look (AgentRun.life) stands.
  life?(run: AgentRun): { busy: boolean; what: string } | null
}

// Whether the process behind a working job is up: its own session's, or the orchestrator's for a worker
// that runs inside it. undefined: not known from here (another Claude Code session's thread).
export function aliveOf(run: AgentRun, f: Pick<CheckNowFacts, 'chatOpen' | 'sessionLive'>): boolean | undefined {
  if (run.workerSessionId || run.codexThreadId) return f.sessionLive(run.id)
  if (run.sessionId || run.worker === 'app-studio') return undefined
  return f.chatOpen
}

export function findingFor(run: AgentRun, f: CheckNowFacts): CheckFinding {
  const working = !run.endedAt || stillGoing(run)
  const seen = working ? f.look(run.id) : undefined
  const ended = endKind(run)
  const now = working && !run.endedAt ? f.life?.(run) : null
  const life = now ? { at: f.now, busy: now.busy, what: now.what } : run.life
  return {
    id: run.id,
    title: run.task,
    now: f.now,
    startedAt: run.startedAt,
    ...(run.lastAt || seen ? { lastAt: Math.max(run.lastAt ?? 0, seen?.at ?? 0) } : {}),
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.now ? { step: run.now } : {}),
    working,
    paused: !!run.paused,
    waitingOnYou: f.waitingOnYou(run),
    waitingOnOthers: working && f.waitingOnOthers(run),
    archived: !!run.archived,
    ...(ended ? { ended } : {}),
    // A job handing over has no process of its own for a moment: not "gone".
    ...(working && !run.endedAt ? { alive: aliveOf(run, f) } : {}),
    ...(seen ? { stepOpen: seen.open > 0 } : {}),
    stalled: run.help?.why === 'stalled',
    ...(life ? { life } : {}),
    ...(run.healthy ? { healthy: run.healthy } : {})
  }
}

// Check now found a quiet running job alive (owner's request, 2026-10-26): the same healthy mark the
// orchestrator's check sets (AgentRun.healthy), or null. Alive means its own zero-token look taken just
// now found it busy (its AI streaming, a step open, a command it waits for still working), or, for a
// worker with no session of its own here, its process is up with a step still running. Only for a
// quiet one (a running one needs no mark); never for a paused one, one waiting on you or other work.
export function healthyFromCheck(f: CheckFinding): Omit<HealthyMark, 'by'> | null {
  if (!f.working || f.endedAt || f.paused || f.waitingOnYou || f.waitingOnOthers || f.archived || f.alive === false) return null
  const quiet = f.now - Math.max(f.lastAt ?? 0, f.startedAt)
  if (quiet < QUIET_MS) return null
  const fresh = f.life && f.life.at === f.now ? f.life : undefined
  if (fresh) return fresh.busy ? { at: f.now, why: `Check now's own look found ${fresh.what}` } : null
  if (f.alive === true && f.stepOpen) return { at: f.now, why: `Check now found its process up and a step still running${f.step ? ` (${f.step.replace(/\s+/g, ' ').trim().slice(0, 120)})` : ''}` }
  return null
}

// The repair desk's answer (written for the orchestrator) in plain words for the row: no ids or tool names.
export function plainRepairText(text: string): string {
  return text
    .replace(/\s*\((?:a|ag|agent-)?[0-9a-f]{8,}\)/gi, '')
    .replace(/\bthread_restore\b/g, 'Restore')
    .replace(/\bthread_restart\b(?: fresh)?/g, 'Restart')
    .replace(/\bthread_repair\b/g, 'Nudge')
    .replace(/\bthread_edit\b(?: delivered)?/g, 'the orchestrator')
    .replace(/\bget_thread\b/g, 'the thread')
    .replace(/\s+/g, ' ')
    .trim()
}
