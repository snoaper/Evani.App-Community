// The Threads row's Check now and its Nudge / Restart (the rules: threadCheckNowCore.ts and
// src/shared/runStatus.ts). Check now only reads (with the stall watch's zero-token look at a session
// of its own: sessionLife.ts). Nudge and Restart reuse what is already there:
//   Nudge    a job still running: the stall watch's own check-in (the orchestrator is asked to check on
//            it, as threadStallCore.ts does after 10 quiet minutes); a job that ended: thread_repair.
//   Restart  thread_restart (rung 1 of the repair ladder), with all its refusals.
// The renderer confirms Restart before it calls this.

import type { CheckFinding } from '../shared/runStatus'
import { orchestratorHelpMessage } from '../shared/threadHelp'
import { waitIndex } from '../shared/dependencyWait'
import { getActivity } from './activity'
import * as chat from './chat'
import { ownSessionWorkers } from './ownSessionWorkers'
import { pendingAsks } from './askUserControl'
import { checkIn, markHealthy, stallLook } from './workerResume'
import { repairFromRow } from './threadRepairTool'
import { findingFor, healthyFromCheck, plainRepairText } from './threadCheckNowCore'
import { lifeOf } from './sessionLife'

export function checkNow(projectId: string, ids: readonly string[]): CheckFinding[] {
  const a = getActivity(projectId)
  const own = new Set(ownSessionWorkers(projectId))
  // Its process is up (the same "connected" the Threads tab's chip reads), not merely a chat record.
  const open = chat.chatStatus(projectId).connected
  const waits = waitIndex(a.runs)
  const asks = pendingAsks(projectId)
  const now = Date.now()
  return ids.flatMap((id) => {
    const run = a.runs.find((r) => r.id === id)
    if (!run) return []
    const found = findingFor(run, {
      now,
      chatOpen: open,
      sessionLive: (runId) => own.has(runId),
      look: (runId) => stallLook(projectId, runId),
      waitingOnYou: (r) => asks.some((q) => q.agentId === r.id && !q.fyi) || a.waiting.some((w) => w.agentId === r.id),
      waitingOnOthers: (r) => !!r.waitingFor && waits(r) !== null,
      // The same zero-token look the stall watch takes (sessionLifeCore.ts), now.
      life: (r) => lifeOf(r.id, now)
    })
    // Found alive while quiet: the same healthy mark as the orchestrator's check (row, header count, stall watch).
    const ok = healthyFromCheck(found)
    if (ok && markHealthy(projectId, run.id, ok.why, 'check', ok.at)) return [{ ...found, healthy: { ...ok, by: 'check' as const } }]
    return [found]
  })
}

export async function nudgeThread(projectId: string, id: string, kind: 'nudge' | 'restart'): Promise<{ ok: boolean; text: string }> {
  const run = getActivity(projectId).runs.find((r) => r.id === id)
  if (!run) return { ok: false, text: "That job isn't in this project's list any more." }
  if (kind === 'nudge' && !run.endedAt) {
    try {
      const quietMs = Math.max(0, Date.now() - Math.max(run.lastAt ?? 0, stallLook(projectId, id)?.at ?? 0, run.startedAt))
      await checkIn(projectId, run, orchestratorHelpMessage({ agentId: run.id, worker: run.worker, task: run.task, quietMs, lastStep: run.now, attempt: 1 }), `Checking on “${run.task.replace(/\s+/g, ' ').trim()}”: you pressed Nudge on its row.`)
      return { ok: true, text: 'Nudged: the orchestrator was asked to check on it and get it moving.' }
    } catch (e) {
      return { ok: false, text: `Couldn't nudge it: ${plainRepairText(e instanceof Error ? e.message : String(e))}` }
    }
  }
  const r = await repairFromRow(projectId, id, kind === 'restart' ? 'restart' : 'repair')
  const said = plainRepairText(r.text)
  return { ok: !r.isError, text: r.isError ? `Not done: ${said}` : said }
}
