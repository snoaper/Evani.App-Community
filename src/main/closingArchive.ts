// Closing a thread whose helper still works, wired to the app (the rules: closingArchiveCore.ts). The archive paths
// (threadTidy.ts setPromptArchived and threads_archive, threadRepair.ts thread_archive) call closeThreads instead of
// refusing; this saves the close on the runs, tells each running helper to wrap up, and completes the archive on the
// helper's own end (an activity change or a task event), never on a loop and with no model call. At start-up it picks
// up closes saved before a restart (setupClosingArchive).

import type { ThreadArchive, ThreadClosing } from '../shared/types'
import { archiveRuns, endRuns, getActivity, onActivityChange, updateExternalRun } from './activity'
import * as chat from './chat'
import { getState } from './store'
import { tellHelper } from './runStopNotices'
import { toolGate } from './toolGate'
import { noteStopBy } from '../shared/stopBy'
import { closedStopWhy } from '../shared/workerEnd'
import { createClosingDesk, makeClosing, running, type ClosingDesk } from './closingArchiveCore'

const log = (line: string) => console.log(`[closing] ${line}`)

// A whole request row closed with its threads (threadTidy.ts registers it: setPromptArchived, once nothing runs).
type RowArchiver = (projectId: string, closing: ThreadClosing) => Promise<void> | void
let rowArchiver: RowArchiver | null = null
export function setRowArchiver(fn: RowArchiver): void {
  rowArchiver = fn
}

// Told once a close completed (threadRepair.ts settles the thread's ready cards and logs it, as thread_archive does).
const closedListeners: ((projectId: string, closing: ThreadClosing, runIds: string[]) => void)[] = []
export function onThreadClosed(fn: (projectId: string, closing: ThreadClosing, runIds: string[]) => void): void {
  closedListeners.push(fn)
}

const liveOf = (projectId: string): Set<string> => {
  try {
    return new Set(chat.liveAgentTasks(projectId))
  } catch {
    return new Set()
  }
}

let desk: ClosingDesk | null = null
function theDesk(): ClosingDesk {
  if (desk) return desk
  desk = createClosingDesk({
    now: () => Date.now(),
    runs: (projectId) => getActivity(projectId).runs,
    projects: () => getState().projects.map((p) => p.id),
    live: (projectId, runId) => liveOf(projectId).has(runId),
    mark: (projectId, runIds, closing) => {
      for (const id of runIds) updateExternalRun(projectId, id, { closing: closing ?? undefined })
    },
    signal: (projectId, runId, text) => {
      const now = tellHelper(projectId, runId, text)
      log(`${runId}: told to wrap up${now ? '' : ', at its next step'}`)
    },
    // Not finished in time: its process tree is stopped (on the helper host or in this window: killTree, taskkill /T /F
    // on Windows, its process group on macOS) and it ends as stopped by Evani.App, so nothing picks it back up by itself.
    stop: async (projectId, runId) => {
      noteStopBy(runId, 'app', Date.now(), closedStopWhy(getActivity(projectId).runs.find((r) => r.id === runId)?.closing?.by))
      await chat.stopAgentTask(projectId, runId, 'app')
      try {
        for (const step of chat.releasePermissions('This thread was closed.', [projectId], runId)) toolGate.finish(step)
        toolGate.clearAgent(runId)
      } catch { /* its end below still holds */ }
      endRuns(projectId, [runId], 'Closed: it was stopped after its wrap-up time.', 'stopped', 'app')
    },
    archive: async (projectId, closing, runIds) => {
      // The row's own archive first (its record, its cards, its job); if that fails, its runs still archive below.
      if (closing.row && rowArchiver) {
        try { await rowArchiver(projectId, closing) } catch (e) { log(`${closing.key}: the row's archive failed (${e instanceof Error ? e.message : String(e)}); its threads archive anyway`) }
      }
      const left = runIds.filter((id) => !getActivity(projectId).runs.find((r) => r.id === id)?.archived)
      if (left.length) archiveRuns(projectId, left, closing.archive)
      for (const fn of closedListeners) {
        try { fn(projectId, closing, runIds) } catch { /* one listener's problem mustn't undo the archive */ }
      }
    },
    later: (at, fn) => {
      const t = setTimeout(fn, Math.max(0, at - Date.now()) + 50)
      t.unref?.()
    },
    log
  })
  return desk
}

/** Of these runs, the ones still running now (not ended, or listed among the running tasks). */
export function runningOf(projectId: string, runIds: readonly string[]): string[] {
  const live = liveOf(projectId)
  return getActivity(projectId).runs.filter((r) => runIds.includes(r.id) && running(r, (x) => live.has(x))).map((r) => r.id)
}

/** Close these runs (a thread, or a whole request row with `row`): each running helper wraps up, then they archive. */
export function closeThreads(projectId: string, runIds: readonly string[], o: { archive: ThreadArchive; by: ThreadClosing['by']; key: string; row?: string; owner?: boolean }): { running: string[] } {
  // Already closing (a second Archive click, or the orchestrator asking again): the close under way stands.
  const runs = getActivity(projectId).runs.filter((r) => runIds.includes(r.id))
  if (runs.length && runs.every((r) => r.closing)) return { running: runningOf(projectId, runIds) }
  const closing = makeClosing({ now: Date.now(), archive: o.archive, by: o.by, key: `${o.key}@${Date.now()}`, ...(o.row ? { row: o.row } : {}), ...(o.owner ? { owner: true } : {}) })
  log(`${o.key}: closing ${runIds.length} run(s) (${o.by})`)
  return theDesk().begin(projectId, runIds, closing)
}

let checks = new Set<string>()
function soon(projectId: string): void {
  if (checks.has(projectId)) return
  if (!getActivity(projectId).runs.some((r) => r.closing)) return
  checks.add(projectId)
  setImmediate(() => {
    checks.delete(projectId)
    void theDesk().check(projectId).catch((e) => log(`check failed: ${e instanceof Error ? e.message : String(e)}`))
  })
}

export function setupClosingArchive(): void {
  checks = new Set()
  onActivityChange((projectId) => soon(projectId), 'closing threads')
  chat.onTaskEvent((projectId) => soon(projectId))
  chat.onChatEnded((projectId) => soon(projectId))
  // Closes saved before a restart: picked up once start-up has settled (the helper host's helpers are known by then).
  const t = setTimeout(() => void theDesk().resume().then((n) => n && log(`${n} close(s) from before the restart completed`)).catch(() => {}), 10_000)
  t.unref?.()
}
