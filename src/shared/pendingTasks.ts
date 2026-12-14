// The tasks an orchestrator (or a worker) has handed out whose agent hasn't started yet
// (src/main/activity.ts pendingTasks), as the prompt card's "Child launches are still pending"
// counts them (promptStagesRuntimeCore.ts pendingDelegations). Pure, so tests can check the rules.
//
// A launch is noted at its PreToolUse, before Evani.App's other guards may still refuse that call; a
// refused call never starts an agent. So a launch stops counting once it is older than
// PENDING_TASK_MS, or once its caller's turn has ended (settled): every agent it launched has started
// by then. A settled entry is kept until it ages out, so a late SubagentStart can still match it.

import type { SubmittedRequest } from './submittedRequest'

export const PENDING_TASK_MS = 10 * 60_000

export interface PendingLaunch {
  worker: string
  at: number
  by?: string // who handed it out: 'orchestrator' or the calling worker's id
  settled?: true // its caller's turn ended after it
  submittedRequest?: Pick<SubmittedRequest, 'submissionId' | 'owner'> | null
}

const fresh = (t: PendingLaunch, now: number): boolean => now - t.at < PENDING_TASK_MS

// How many launches for this request are still on their way.
export function countPendingLaunches(list: readonly PendingLaunch[], request: Pick<SubmittedRequest, 'submissionId' | 'owner'>, now: number): number {
  return list.filter((t) => !t.settled && fresh(t, now) && t.submittedRequest?.submissionId === request.submissionId && t.submittedRequest?.owner === request.owner).length
}

// The caller's turn ended: its leftover launches (refused calls) stop counting. Returns whether any changed.
export function settleLaunches(list: PendingLaunch[], by: string): boolean {
  let changed = false
  for (const t of list) {
    if (!t.settled && (t.by ?? 'orchestrator') === by) {
      t.settled = true
      changed = true
    }
  }
  return changed
}

// The launch a starting agent of this worker type matches: the oldest unsettled one, else the oldest
// settled one (still young enough). -1 for none. `list` holds only young entries (pruneLaunches).
export function matchLaunch(list: readonly PendingLaunch[], worker: string): number {
  const open = list.findIndex((t) => t.worker === worker && !t.settled)
  return open >= 0 ? open : list.findIndex((t) => t.worker === worker)
}

export const pruneLaunches = <T extends PendingLaunch>(list: readonly T[], now: number): T[] => list.filter((t) => fresh(t, now))

// How a starting agent started, from the launch it matched (AgentRun.launchedFrom): Evani.App's own start of a session; a
// tab's; the orchestrator's Agent call; a helper's whose run Evani.App has; else unknown (no launch matched, or its caller
// isn't a run Evani.App knows). Never from words.
export function launchOrigin(o: { ownSession: boolean; handed: { by?: string; origin?: 'tab' } | null | undefined; parentFound: boolean }): 'orchestrator' | 'helper' | 'tab' | 'app' | 'unknown' {
  if (!o.handed) return 'unknown'
  if (o.handed.origin === 'tab') return 'tab'
  if (o.ownSession) return 'app'
  if (o.handed.by === 'orchestrator') return 'orchestrator'
  return o.parentFound ? 'helper' : 'unknown'
}
