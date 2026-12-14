// Stuck threads tell their orchestrator at once (owner's request, 2026-11-06: "the Orchestrator should be notified the
// instant something becomes stuck").
//
// Root cause it fixes: the Threads "Stuck" badge (src/shared/runStatus.ts) is worked out from timestamps whenever a row is
// drawn, but the stall watch (threadStallCore.ts) only wakes from in-memory timers that a helper's own steps arm. A helper
// whose timer was never armed or was lost (taken back after a restart: threadDirect.ts reattachClaudeHelper sends no start;
// mid-turn and idle for a tab's helper) showed Stuck and nobody was told, and the 20-minute sweep (threadCheckCore.ts) only
// names a thread after 15 minutes of silence, once per 20-60 minutes, and only if its setting is on.
//
// This is a second, timer-free look at the very same condition: every sweep it asks runStatus (the badge's own function)
// about each working thread, and a thread that reads Stuck gets ONE "[Evani.App: thread check]" notice to its project's
// orchestrator (id, title, idle time, last step). No new definition of stuck:
//   - once per stall: remembered by the thread's last move (and the healthy mark), so it is sent again only after the
//     thread moved (or a check found it healthy and it then went quiet a full stall time) and stalls anew;
//   - the stall watch got there first (it raised a stalled help request, so the orchestrator was already asked): nothing more;
//   - a tab's helper between rounds ("Waiting for its tab", ended normally) is not working, so never stuck;
//   - the orchestrator's healthy mark (thread_edit healthy) is part of runStatus: Quiet until a full stall time after it;
//   - a thread is its NEWEST worker (owner's bug, 2026-11-08: old handed-over workers were named stuck, "no step taken yet", counted
//     from their last step, while the thread's live worker was healthy): a worker with a successor (another run `continues` it) is
//     never listed, a task already delivered or committed is never listed, and a healthy mark on any worker of the thread counts
//     for its live one (see threadSweepView);
//   - an old hand-over is history, not work running now (ORCH-32, the 6 and 10 Nov 2026 idle-project wakes): one carried on,
//     replaced by a later attempt, of a job that was stopped, or handed over longer ago than LEFTOVER_AFTER_MS
//     (carriedOn.ts handoverLeftover) is never listed, so a project nobody asked anything of is never woken about it;
//   - "already told" survives a restart: the stamp is saved on the run (AgentRun.stuckTold, through `remember`), so a
//     restart never tells the same stall again.
// A stalled TAB is the same look at the other side of "Waiting for its tab" (TOOL-26): a custom tab's run is open, one or more of
// its helpers ended their turn and wait for it, and the tab has sent them nothing and started nothing for the stall time, so the tab's
// page or hidden background copy closed, crashed or hung. Its hidden copy is reloaded once first (relaunch); if the helpers
// still wait a few minutes later, ONE notice names the tab, the run and the waiting helpers. It goes through the same notify,
// hold, audit and once-per-stall memory, and never names a helper this sweep already told about as stuck (those are working
// threads; a waiting helper is never stuck: tabWaiting above), so the two notices cannot double up.
// Plain logic with everything passed in (tests/stuckNotice.test.mjs). Wired in threadCheck.ts. No model call except the
// notice itself.

import type { AgentRun } from '../shared/types'
import { agoText, runStatus, type RunEvidence } from '../shared/runStatus'
import { STALL_MS } from '../shared/threadHelp'
import { tabStalled, tabWaiting } from '../shared/tabHelper'
import { THREAD_CHECK_PREFIX } from './threadCheckCore'
import { HEALTHY_HOW } from '../shared/bible/orchestration' // words: the Evani Bible
import { handoverLeftover } from '../shared/carriedOn'

export const STUCK_SWEEP_MS = 60_000
// After the hidden copy was reloaded, the tab gets this long to pick its helpers up before the orchestrator is told.
export const RELAUNCH_WAIT_MS = 3 * 60_000

export type StuckRun = Pick<AgentRun, 'id' | 'task' | 'startedAt' | 'lastAt' | 'endedAt' | 'now' | 'help' | 'healthy' | 'archived' | 'tabHelper' | 'end' | 'endedHow'> &
  Partial<Pick<AgentRun, 'continues' | 'handedOver' | 'summary' | 'resolved' | 'finishedElsewhere' | 'deliveryConfirmed' | 'carriedOnBy' | 'workerModelJob' | 'qqTaskId' | 'start' | 'stuckTold'>>

// A run whose work is over for good: it ended and was delivered, committed, resolved or finished elsewhere. Never Stuck.
export const taskDone = (r: StuckRun): boolean => !!r.endedAt && (!!r.deliveryConfirmed || !!r.finishedElsewhere || !!r.resolved || (!!r.summary?.trim() && !r.handedOver))

// What the sweep looks at: only each thread's live (newest) worker. `heads`: the runs that no other run continues; `healthyOf`: the
// newest healthy mark among a head's whole chain (its own, or one an orchestrator put on an older worker id of the thread).
export function threadSweepView(runs: readonly StuckRun[]): { heads: StuckRun[]; healthyOf(run: StuckRun): StuckRun['healthy'] } {
  const byId = new Map(runs.map((r) => [r.id, r]))
  const continued = new Set(runs.map((r) => r.continues).filter((id): id is string => !!id && byId.has(id)))
  const heads = runs.filter((r) => !continued.has(r.id))
  const healthyOf = (run: StuckRun): StuckRun['healthy'] => {
    let best = run.healthy
    const seen = new Set([run.id])
    for (let r = run.continues ? byId.get(run.continues) : undefined; r && !seen.has(r.id); r = r.continues ? byId.get(r.continues) : undefined) {
      seen.add(r.id)
      if (r.healthy && (!best || r.healthy.at > best.at)) best = r.healthy
    }
    return best
  }
  return { heads, healthyOf }
}

// A tab whose run is open while its helpers wait for it (tabAbilitiesCore.ts stalls()).
export interface TabStallInfo {
  tabId: string
  tabName: string
  projectId: string
  runId: string
  quietSince: number // the tab's last move for the run
  helpers: readonly { id: string; title: string; role?: string; waitingSince: number }[]
  // One stalled column while other helpers of the run work: the tab is alive, so its copy is never reloaded.
  tabBusy?: true
  column?: { key: string; title: string }
}

export interface StuckThread {
  id: string
  task: string
  quietMs: number
  step?: string
}

const clean = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

export function stuckNoticeText(threads: readonly StuckThread[]): string {
  const list = threads
    .slice(0, 8)
    .map((t) => `“${clean(t.task, 80) || 'Untitled thread'}” (${t.id}): stuck, no activity for ${agoText(t.quietMs)}${t.step ? `, last step: ${clean(t.step, 100)}` : ', no step taken yet'}`)
    .join('; ')
  const more = threads.length > 8 ? `; and ${threads.length - 8} more` : ''
  return (
    `${THREAD_CHECK_PREFIX} ${threads.length === 1 ? 'One thread is' : `${threads.length} threads are`} stuck (the Threads row says Stuck): ${list}${more}. ` +
    'Use get_thread on each, find the cause and make the smallest fix that gets it moving (Keep the goal moving). ' +
    `If one is only quiet in a long step and healthy, record that with thread_edit healthy (${HEALTHY_HOW}), not only in chat: its Stuck badge clears until it stays quiet a full stall time after your check.`
  )
}

export function tabStallText(st: Pick<TabStallInfo, 'tabName' | 'runId'>, helpers: readonly { id: string; title: string; role?: string; waitingMs: number }[], quietMs: number, relaunched: boolean): string {
  const list = helpers
    .slice(0, 8)
    .map((h) => `“${clean(h.title, 80) || 'Untitled helper'}”${h.role ? ` (${clean(h.role, 30)})` : ''} (${h.id}), waiting ${agoText(h.waitingMs)}`)
    .join('; ')
  const more = helpers.length > 8 ? `; and ${helpers.length - 8} more` : ''
  return (
    `${THREAD_CHECK_PREFIX} The “${clean(st.tabName, 60)}” custom tab seems stalled (run ${clean(st.runId, 60)}): ${helpers.length === 1 ? 'a helper has' : `${helpers.length} helpers have`} ended ${helpers.length === 1 ? 'its' : 'their'} turn and wait for it, ` +
    `but the tab has sent them nothing and started nothing for ${agoText(quietMs)}: ${list}${more}. ` +
    `Its page or hidden background copy probably closed, crashed or hung${relaunched ? ' (Evani.App reloaded the copy once and it did not pick them up)' : ''}. ` +
    'These helpers are not stuck, they are waiting for the tab. Look at the tab (custom_tab_list, custom_tab_read) and the helpers (get_thread), make the smallest fix that gets the tab moving again (if it needs a visible page, tell the owner), or wake a waiting helper yourself.'
  )
}

// One column of a tab's open run stalled while its other helpers work (tabAbilitiesCore.ts roundOf): the tab is alive but
// left this column. Its helpers show "Its tab needs a look" in Threads until it moves again or the orchestrator settles it.
export function tabColumnStallText(st: Pick<TabStallInfo, 'tabName' | 'runId' | 'column'>, helpers: readonly { id: string; title: string; role?: string; waitingMs: number }[], quietMs: number): string {
  const list = helpers
    .slice(0, 8)
    .map((h) => `“${clean(h.title, 80) || 'Untitled helper'}”${h.role ? ` (${clean(h.role, 30)})` : ''} (${h.id}), waiting ${agoText(h.waitingMs)}`)
    .join('; ')
  const more = helpers.length > 8 ? `; and ${helpers.length - 8} more` : ''
  return (
    `${THREAD_CHECK_PREFIX} In the “${clean(st.tabName, 60)}” custom tab (run ${clean(st.runId, 60)}), the column “${clean(st.column?.title ?? '', 80) || 'a column'}” has had nothing running for ${agoText(quietMs)} while the tab's other helpers work: ${list}${more}. ` +
    'Its round is still open, so the tab should have woken or finished it. Look at the tab (custom_tab_list, custom_tab_read) and the helpers (get_thread): if the column is really finished, archive its helpers (thread_archive); if not, wake its helper with what the column needs next, or tell the owner what the tab is missing.'
  )
}

export interface StuckNoticeDeps {
  now(): number
  // "Check threads regularly" (Settings): switched off, nothing is sent.
  on(): boolean
  projects(): readonly string[]
  runs(projectId: string): readonly StuckRun[]
  // The Threads row's own evidence for this run (everything runStatus reads, without `now`).
  evidence(projectId: string, run: StuckRun): Omit<RunEvidence, 'now'>
  // Why no notice may go for it now (paused, an update holds it, side-by-side copy...), or null.
  hold(projectId: string, run: StuckRun): string | null
  // The one notice to the project's orchestrator.
  notify(projectId: string, text: string, threads: readonly StuckThread[]): Promise<void> | void
  audit?(projectId: string, threads: readonly StuckThread[]): void
  // Save "told about this stall" on the run (AgentRun.stuckTold), so a restart doesn't tell it again. Left out: memory only.
  remember?(projectId: string, runId: string, stamp: string): void
  // Custom tabs whose run is open while their helpers wait for them (tabAbilitiesCore.ts stalls()). Left out: none looked at.
  tabStalls?(projectId: string): readonly TabStallInfo[]
  // Reload the tab's hidden background copy (customTabKeepAlive.ts), once per stall, before anyone is told.
  relaunch?(tabId: string, projectId: string): void
  schedule(at: number, fn: () => void): () => void
  everyMs?: number
  log?(line: string): void
}

export function createStuckNotice(d: StuckNoticeDeps) {
  // What was last told, per thread: the move (and healthy check) the stall was told for.
  const told = new Map<string, string>()
  const relaunched = new Map<string, number>() // stalled tabs: when their copy was reloaded
  const k = (projectId: string, id: string) => `${projectId}\n${id}`
  let cancel: (() => void) | null = null
  const keep = (projectId: string, runId: string, stamp: string): void => {
    try {
      d.remember?.(projectId, runId, stamp)
    } catch {
      // best effort: the in-memory mark still holds until a restart
    }
  }

  // One look at every project; returns the threads named.
  async function sweep(): Promise<StuckThread[]> {
    const named: StuckThread[] = []
    if (!d.on()) return named
    const now = d.now()
    const alive = new Set<string>()
    for (const projectId of d.projects()) {
      const fresh: StuckThread[] = []
      const marks: [string, string][] = []
      const all = d.runs(projectId)
      const view = threadSweepView(all)
      const heads = new Set(view.heads.map((r) => r.id))
      for (const run of all) {
        const key = k(projectId, run.id)
        alive.add(key)
        // A worker that handed over to a newer one, or a task already delivered: the thread's live worker (if any) is the one that counts.
        if (!heads.has(run.id) || taskDone(run)) continue
        // An old hand-over (carried on, replaced, its job stopped, or long ago): history, never an alarm (ORCH-32).
        if (handoverLeftover(run, all, now)) continue
        // A tab's helper between rounds ended its turn normally: Waiting for its tab, never stuck.
        if (run.archived || tabWaiting(run) || tabStalled(run)) continue
        const ev = d.evidence(projectId, run)
        const healthy = view.healthyOf(run)
        const status = runStatus({ ...ev, ...(healthy ? { healthy } : {}), now })
        if (status.kind !== 'stuck') continue
        const stamp = `${Math.max(run.lastAt ?? 0, run.startedAt ?? 0)}:${healthy?.at ?? 0}`
        if (told.get(key) === stamp || run.stuckTold === stamp) continue
        // The stall watch got there first: its help request already asked the orchestrator (or you). Nothing more for this stall.
        if (run.help?.why === 'stalled') {
          told.set(key, stamp)
          keep(projectId, run.id, stamp)
          continue
        }
        if (d.hold(projectId, run)) continue // not now; looked at again next sweep
        fresh.push({ id: run.id, task: run.task, quietMs: status.quietMs ?? 0, ...(run.now ? { step: run.now } : {}) })
        marks.push([key, stamp])
      }
      if (fresh.length) {
        for (const [key, stamp] of marks) told.set(key, stamp)
        try {
          d.audit?.(projectId, fresh)
        } catch {
          // best effort
        }
        try {
          await d.notify(projectId, stuckNoticeText(fresh), fresh)
          for (const [key, stamp] of marks) keep(projectId, key.slice(projectId.length + 1), stamp)
          named.push(...fresh)
          d.log?.(`${projectId}: told the orchestrator ${fresh.map((t) => t.id).join(', ')} stuck`)
        } catch (e) {
          for (const [key] of marks) told.delete(key) // not sent: tried again next sweep
          d.log?.(`${projectId}: stuck notice not sent (${e instanceof Error ? e.message : String(e)})`)
        }
      }
      // Stalled custom tabs in the same look (after the stuck threads, so a helper named above is never named again here).
      named.push(...(await sweepTabs(projectId, now, alive, new Set(fresh.map((t) => t.id)))))
    }
    for (const key of [...told.keys()]) if (!alive.has(key)) told.delete(key) // gone threads
    for (const key of [...relaunched.keys()]) if (!alive.has(key)) relaunched.delete(key)
    return named
  }

  // Stalled tabs of one project (see the top). Returns the helpers named; a stall already told, or being waited out, names none.
  async function sweepTabs(projectId: string, now: number, alive: Set<string>, namedNow: ReadonlySet<string>): Promise<StuckThread[]> {
    const named: StuckThread[] = []
    let stalls: readonly TabStallInfo[] = []
    try {
      stalls = d.tabStalls?.(projectId) ?? []
    } catch {
      return named
    }
    const runs = d.runs(projectId)
    for (const st of stalls) {
      const key = `tab\n${projectId}\n${st.tabId}\n${st.runId}${st.column ? `\n${st.column.key}` : ''}`
      alive.add(key)
      const quietMs = now - st.quietSince
      if (quietMs < STALL_MS) {
        relaunched.delete(key) // it moved: a later stall starts afresh
        continue
      }
      // Helpers already named as stuck threads are theirs to that notice (they are working threads, not waiting ones).
      const waiting = st.helpers.filter((h) => now - h.waitingSince >= STALL_MS && !namedNow.has(h.id) && runs.some((r) => r.id === h.id && !r.archived && (tabWaiting(r) || tabStalled(r))))
      if (!waiting.length) continue
      const stamp = `${st.quietSince}:${waiting.map((h) => `${h.id}@${h.waitingSince}`).sort().join(',')}`
      if (told.get(key) === stamp) continue
      // First, the cheap fix: reload its hidden copy (if it should be running and isn't, this starts it). Not for one column
      // of a tab whose other helpers work: the tab is alive, and a reload would interrupt them.
      const did = st.tabBusy ? undefined : relaunched.get(key)
      if (did === undefined && d.relaunch && !st.tabBusy) {
        relaunched.set(key, now)
        try {
          d.relaunch(st.tabId, projectId)
          d.log?.(`${projectId}: reloaded the background copy of the ${st.tabName} tab (its helpers wait)`)
        } catch (e) {
          d.log?.(`${projectId}: the ${st.tabName} tab's copy was not reloaded (${e instanceof Error ? e.message : String(e)})`)
        }
        continue
      }
      if (did !== undefined && now - did < RELAUNCH_WAIT_MS) continue
      const first = runs.find((r) => r.id === waiting[0].id)
      if (!first || d.hold(projectId, first)) continue // not now; looked at again next sweep
      const threads: StuckThread[] = waiting.map((h) => ({ id: h.id, task: h.role ? `${h.title} (${h.role})` : h.title, quietMs: now - h.waitingSince }))
      told.set(key, stamp)
      try {
        d.audit?.(projectId, threads)
      } catch {
        // best effort
      }
      try {
        const helpers = waiting.map((h) => ({ ...h, waitingMs: now - h.waitingSince }))
        await d.notify(projectId, st.tabBusy ? tabColumnStallText(st, helpers, quietMs) : tabStallText(st, helpers, quietMs, did !== undefined), threads)
        named.push(...threads)
        d.log?.(`${projectId}: told the orchestrator the ${st.tabName} tab stalled (${threads.map((t) => t.id).join(', ')})`)
      } catch (e) {
        told.delete(key) // not sent: tried again next sweep
        d.log?.(`${projectId}: stalled tab notice not sent (${e instanceof Error ? e.message : String(e)})`)
      }
    }
    return named
  }

  // Its notice ran out unsent in the orchestrator's outbox (claudeDispatchCore.ts expiry): "already told" is taken back,
  // so a thread still stuck at the next sweep is named again, freshly worked out.
  function forget(projectId: string, ids: readonly string[]): void {
    // Also after a restart (the outbox keeps its rows on disk): the saved mark on the run is cleared too.
    for (const id of ids) {
      told.delete(k(projectId, id))
      keep(projectId, id, '')
    }
  }

  function start(): void {
    if (cancel) return
    const every = d.everyMs ?? STUCK_SWEEP_MS
    const tick = () => {
      cancel = d.schedule(d.now() + every, () => {
        cancel = null
        void sweep().finally(tick)
      })
    }
    tick()
  }
  function stop(): void {
    cancel?.()
    cancel = null
  }

  return { sweep, start, stop, forget, running: () => !!cancel }
}

export type StuckNotice = ReturnType<typeof createStuckNotice>
