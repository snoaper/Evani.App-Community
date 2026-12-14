// A helper a custom tab started ends each turn by design (TOOL-26): the tab wakes it for the next round with
// agents.send, so a turn that ended normally is not an unfinished task. Such a helper is "waiting for its tab"
// (wakeable) while its tab's run is open or the tab may still wake it: never "ended before it finished", never
// Pending action, no help check-ins or cards, and no plan-completion or delivery checks. A real failure (a crash, a
// start that failed, a turn that errored, a usage limit or safety stop) is reported as for any helper, and the tab
// gets its terminal event (tabAgentSink.ts). When the tab's run ends, or the helper is stopped or archived, it
// settles as done. Pure: no Node, no Electron (tests/tabHelper.test.mjs).

import type { AgentRun } from './types'

// Queued, not working (owner's rule 2026-11-08, workingTruth.ts): nothing runs for it until its tab wakes it.
export const TAB_WAIT_LABEL = 'queued for its tab'
export const TAB_WAIT_TEXT = 'Queued for its tab'
export const TAB_WAIT_WHY = 'Queued: nothing runs for this helper now; its tab wakes it for its next round. Nothing is waiting on you.'

type TabRun = Pick<AgentRun, 'tabHelper' | 'archived' | 'end' | 'endedAt' | 'endedHow'>

// A helper a custom tab started (its record is kept across restarts).
export const isTabHelper = (run: Pick<AgentRun, 'tabHelper'> | null | undefined): boolean => !!run?.tabHelper?.tabId

// A tab helper whose tab may still wake it: not settled (its tab run ended), not archived, not stopped on purpose.
export const tabMayWake = (run: TabRun | null | undefined): boolean =>
  !!run && isTabHelper(run) && !run.tabHelper!.settledAt && !run.archived && run.end?.kind !== 'stopped' && run.endedHow !== 'stopped'

// The end of its turn that is a real failure (a crash, a turn that errored, a usage limit, a safety stop, a lost
// session): reported as for any helper. A plan left open ('incomplete') is not one: the tab drives its plan.
const REAL_FAILURES = new Set(['crash', 'error', 'usage', 'lost', 'safety', 'unfinished_handover', 'blocked'])
// How the run ended when it did not finish its turn: Evani.App closed, its session was lost or it failed.
const REAL_ENDED_HOW = new Set(['failed', 'lost', 'closed', 'interrupted'])
export const realFailureEnd = (run: Pick<AgentRun, 'end' | 'endedHow'>): boolean =>
  (run.end?.kind === 'failed' && !!run.end.failure && REAL_FAILURES.has(run.end.failure)) || REAL_ENDED_HOW.has(run.endedHow ?? '')

// Idle between rounds, its turn ended and its tab may still wake it: queued for its tab, or (its column stalled) needing a look.
const tabIdle = (run: TabRun | null | undefined): boolean => !!run && !!run.endedAt && tabMayWake(run) && !realFailureEnd(run)

// Idle between rounds: its turn ended normally and its tab may wake it, and its column runs (not stalled). Working ones
// (no end yet) are not this.
export const tabWaiting = (run: TabRun | null | undefined): boolean => tabIdle(run) && !run!.tabHelper!.stalledAt

// Its column is in its tab's open run, but nothing of it has run or moved for the stall time (tabAbilitiesCore.ts roundOf):
// not Waiting. It needs a look, and the orchestrator's thread check is told (stuckNoticeCore.ts sweepTabs).
export const tabStalled = (run: TabRun | null | undefined): boolean => tabIdle(run) && !!run!.tabHelper!.stalledAt
export const TAB_STALL_LABEL = 'its tab needs a look'
export const TAB_STALL_TEXT = 'Its tab needs a look'
export const TAB_STALL_WHY = 'Its tab’s round is open, but nothing has run for this helper’s column for over 10 minutes. The orchestrator is checking the tab.'

// ---- A tab waking a helper that was archived ----
// The Holy Hell case (19 Nov 2026, column 28): the orchestrator archived a helper, and the tab's next message a moment later
// brought it back without a word ("Brought back from Archived", credited to no one), then used it again for the column's
// closing step. What a tab's wake does with an archived helper:
//   - the owner's own archive stays (src/shared/ownerArchive.ts): it is not brought back (as before);
//   - an archive by the orchestrator (not automatic) that calls it a duplicate is the orchestrator's explicit call: the wake
//     is refused, nothing is sent and the archive stays. The refusal says the helper is stopped for the tab, so the tab
//     takes it as gone and its column's next helper takes over (Evani.commons as2.js sendTo);
//   - any other archive (the orchestrator parked a helper of a finished column, Evani.App's tidy): the tab picking it up
//     for its next round is the intended resume path, so it comes back, visibly: its Threads timeline and its job say it
//     was its tab that brought it back, and why it had been archived.
export type TabWakeArchive = { act: 'none' } | { act: 'keep' } | { act: 'revive'; note: string } | { act: 'refuse'; error: string }
type ArchiveLike = { reason?: string; auto?: boolean; byUser?: true } | null | undefined
const DUPLICATE_WORDS = /\b(duplicates?|duplicated|dupes?|second (author|reviewer|worker|helper))\b/i
const NOT_DUPLICATE = /\bnot (a |an )?(duplicate|dupe)/i
const clip = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}
// Does this archive record the orchestrator's call that the helper is a duplicate?
export const archivedAsDuplicate = (a: ArchiveLike): boolean => !!a && !a.byUser && !a.auto && DUPLICATE_WORDS.test(a.reason ?? '') && !NOT_DUPLICATE.test(a.reason ?? '')
export function tabWakeArchive(a: ArchiveLike, tabName: string): TabWakeArchive {
  if (!a) return { act: 'none' }
  if (a.byUser) return { act: 'keep' }
  const why = clip(a.reason ?? '', 160)
  if (archivedAsDuplicate(a))
    return {
      act: 'refuse',
      error: `this helper is stopped for this tab: the orchestrator archived it as a duplicate${why ? ` (“${why}”)` : ''}, so nothing was sent. Its column's next helper takes over; only the orchestrator's thread_restore brings this one back.`
    }
  return { act: 'revive', note: `by its tab (${clip(tabName, 60) || 'a custom tab'}) for its next round; it had been archived ${a.auto ? 'automatically' : 'by the orchestrator'}${why ? `: ${why}` : ''}` }
}
