// The thread-check heartbeat wired to the app (the rules: threadCheckCore.ts; Settings "Check
// threads regularly", keepGoalMoving.ts). Driven by activity changes and its own timer per project,
// never a loop; reads thread status only. Its one notice goes the way the recovery desk's check-ins
// do (workerResume.ts checkIn), and each notice leaves a line in the orchestrator-fixes audit log.

import type { AgentRun } from '../shared/types'
import { threadChecksOf } from '../shared/keepGoalMoving'
import { getActivity, onActivityChange, updateExternalRun } from './activity'
import { getState } from './store'
import { headless } from './health'
import { isSideBySide } from './sideBySide'
import { isPaused } from './scheduleControl'
import { checkIn, checkInHold, stuckEvidence } from './workerResume'
import { createThreadCheck, type ThreadCheck } from './threadCheckCore'
import { writeStuckAudit } from './stuckWork'
import { busyInComputerQueue } from './computerQueue'
import { createStuckNotice, type StuckNotice } from './stuckNoticeCore'
import { customTabStalls, relaunchCustomTabCopy } from './customTabs'
import { canSendNow } from './queueControl'
import { pendingAsks } from './askUserControl'
import { holdsOrchestrator } from '../shared/chatSendGate'
import { onThreadCheckExpired } from './outboxEvents'

const log = (line: string) => console.log(`[thread check] ${line}`)

// A "stuck" notice is true only for a moment (owner's report 2026-11-20: notices written at 02:00 reached the orchestrator at
// 05:41, held behind its own open question, naming threads that had moved on or finished). So it goes only when the
// orchestrator can read it straight away; otherwise nothing is queued and the next sweep (within a minute) works it out
// afresh. One that still has to wait in the outbox (a turn began in between) runs out after NOTICE_FRESH_MS unsent.
export const NOTICE_FRESH_MS = 2 * 60_000
function noticeHold(projectId: string): string | null {
  if (!canSendNow(projectId)) return 'the orchestrator is busy now; looked at again shortly'
  if (pendingAsks(projectId).some(holdsOrchestrator)) return 'the orchestrator’s own question is open; looked at again shortly'
  return null
}
const noticeExtra = (ids: readonly string[]) => ({ freshUntil: Date.now() + NOTICE_FRESH_MS, threadCheck: [...ids] })
// The orchestrator's own workers (not App Studio, not threads from another Claude Code session).
const ours = (r: AgentRun) => !r.sessionId && r.worker !== 'app-studio'
const runsOf = (projectId: string): AgentRun[] => getActivity(projectId).runs.filter(ours)

let check: ThreadCheck | null = null
let stuck: StuckNotice | null = null

export function setupThreadCheck(): void {
  // Headless smoke tests never message an orchestrator by themselves.
  if (headless) return
  check = createThreadCheck({
    now: () => Date.now(),
    settings: () => threadChecksOf(getState().settings),
    runs: runsOf,
    // Waiting in line, or its own heavy job runs on in the background in the queue: never a stalled thread.
    waitingOnComputer: busyInComputerQueue,
    held: (projectId) => (isSideBySide() ? 'a side-by-side copy' : isPaused(projectId)),
    notify: async (projectId, text, problems) => {
      const run = runsOf(projectId).find((r) => r.id === problems[0].id)
      if (!run) throw new Error('its thread is gone')
      const hold = noticeHold(projectId)
      if (hold) throw new Error(hold)
      await checkIn(projectId, run, text, problems.length === 1 ? `Thread check: “${problems[0].task}” needs a look.` : `Thread check: ${problems.length} threads need a look.`, run.id, noticeExtra(problems.map((p) => p.id)))
    },
    audit: (projectId, problems) =>
      writeStuckAudit({ at: new Date().toISOString(), projectId, tool: 'thread_check', threads: problems.map((p) => p.id), why: problems.map((p) => `${p.id}: ${p.detail}`).join('; ') }),
    schedule(at, fn) {
      const t = setTimeout(fn, Math.max(0, at - Date.now()))
      t.unref?.()
      return () => clearTimeout(t)
    },
    log
  })
  onActivityChange((projectId) => check?.kick(projectId), 'thread check')
  // A thread whose Threads row says Stuck tells its orchestrator at once, with no window open (stuckNoticeCore.ts).
  stuck = createStuckNotice({
    now: () => Date.now(),
    on: () => threadChecksOf(getState().settings).on,
    projects: () => getState().projects.map((p) => p.id),
    runs: runsOf,
    evidence: stuckEvidence,
    hold: (projectId, run) => (isSideBySide() ? 'a side-by-side copy' : isPaused(projectId) ? 'paused' : checkInHold(projectId, run as AgentRun)),
    notify: async (projectId, text, threads) => {
      const run = runsOf(projectId).find((r) => r.id === threads[0].id)
      if (!run) throw new Error('its thread is gone')
      const hold = noticeHold(projectId)
      if (hold) throw new Error(hold)
      await checkIn(projectId, run, text, threads.length === 1 ? `Stuck thread: “${threads[0].task.replace(/\s+/g, ' ').trim()}”.` : `Stuck threads: ${threads.length} need a look.`, run.id, noticeExtra(threads.map((t) => t.id)))
    },
    audit: (projectId, threads) =>
      writeStuckAudit({ at: new Date().toISOString(), projectId, tool: 'thread_check', threads: threads.map((t) => t.id), why: threads.map((t) => `${t.id}: stuck, nothing for ${Math.round(t.quietMs / 60_000)} min`).join('; ') }),
    // "Already told" is saved on the run, so a restart never tells the same stall again (ORCH-32).
    remember: (projectId, runId, stamp) => updateExternalRun(projectId, runId, { stuckTold: stamp }),
    // A custom tab whose helpers wait for it while it does nothing (TOOL-26): its hidden copy is reloaded once, then one notice.
    tabStalls: (projectId) => customTabStalls(projectId),
    relaunch: (tabId, projectId) => relaunchCustomTabCopy(tabId, projectId),
    schedule(at, fn) {
      const t = setTimeout(fn, Math.max(0, at - Date.now()))
      t.unref?.()
      return () => clearTimeout(t)
    },
    log
  })
  stuck.start()
  // A notice that ran out unsent: its threads may be named again at the next look (outboxEvents.ts).
  onThreadCheckExpired((projectId, ids) => {
    check?.forget(projectId, ids)
    stuck?.forget(projectId, ids)
    log(`${projectId}: a thread-check notice ran out unsent (${ids.join(', ')}); looked at again freshly`)
  })
  for (const p of getState().projects) check.kick(p.id)
}
