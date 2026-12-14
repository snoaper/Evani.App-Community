// How a worker's run ended when it wasn't a plain finish, and what Evani.App does
// about it (src/main/workerEndCore.ts decides; src/main/workerResume.ts wires it).
//
//   completed            a normal end: its report goes to Ready for review as before
//   stopped on purpose   you (or the orchestrator, e.g. a change of plan) stopped it:
//                        it leaves Ready for review and "needs you" and waits under
//                        Archived, "Stopped on purpose", with Restore. Never resumed.
//   failed               it crashed, hit an error, lost its session, ran out of usage,
//                        or handed over and no fresh worker carried it on. Evani.App picks
//                        it back up by itself (3 tries, about 1, 5 and 15 minutes apart;
//                        usage: once an account can take work again). After the third
//                        try it shows "Pending action … Reply or try again?" with a help request.
//
// A handover can also be carried on without a fresh worker: the orchestrator says it
// finished the job itself, or the work is committed (AgentRun.finishedElsewhere). Then it
// is finished, not failed.
//
// Stored on the run (AgentRun.end, optional), so the activity files stay compatible.
// Pure: no Electron (tests/workerEnd.test.mjs).

import type { MilestonePlan } from './milestones'
import { blockedReasonOf, type BlockedReason } from './pendingAction'

// safety: Claude's safety check stopped it (src/shared/safeguardRetry.ts): up to three fresh workers with the same
// task (the same worker, then Opus, then the next model that's on), never the same session.
export type FailKind = 'crash' | 'error' | 'usage' | 'lost' | 'unfinished_handover' | 'safety' | 'incomplete' | 'blocked'
// app: Evani.App ended it, never your Stop: a custom tab took its helper over, its model was switched off, or a session it
// had already handed over closed (2026-11-08, thread aad9972c12b9513da: a hand-over read "You stopped it"). Only your own
// Stop (stopWork.ts) or your typed message records 'user'; an end saved before 'by' existed counts as yours.
export type StoppedBy = 'user' | 'orchestrator' | 'app'

// What Evani.App is doing about a failed run.
//   scheduled     waiting for its next try (nextAt)
//   waitingUsage  waiting until an account can take work again
//   resuming      a try was sent to the orchestrator; waiting for the worker to start
//   running       the worker is working again after a try
//   gaveUp        three tries didn't finish it: it needs you (Try again)
//   waiting       held until other work it waits on finishes (AgentRun.waitingFor,
//                 src/shared/dependencyWait.ts); then its recovery goes on by itself
export type ResumePhase = 'scheduled' | 'waitingUsage' | 'resuming' | 'running' | 'gaveUp' | 'waiting'

export interface WorkerEnd {
  kind: 'stopped' | 'failed'
  by?: StoppedBy // stopped
  failure?: FailKind // failed
  reason: string // in plain words, e.g. "it lost its connection"
  // blocked: exactly what it waits for, as a kind and one first-person sentence (src/shared/pendingAction.ts).
  // Optional only for older saved threads: they get a best guess from `reason` (blockedReasonOf), or
  // "Reason not recorded.". Every code path that writes a blocked end supplies one (BlockedEnd below).
  blocked?: BlockedReason
  at: number // when it ended this way
  tries?: number // tries Evani.App has started to pick it back up
  phase?: ResumePhase
  nextAt?: number // the next scheduled wake-up (scheduled, resuming)
  restored?: boolean // stopped: you pressed Restore (back where a finished thread goes), or your card answer lifted it
  lifted?: { cardId: string; at: number } // stopped: your answer on this card said to carry it on (ownerStopLift.ts)
  // stopped: the Stop went to a helper still on the helper host, which hasn't confirmed it ended yet (helperHost.ts
  // stopOnHost keeps trying): the row's plain words until it has. Unset: it really has stopped.
  unconfirmed?: string
  asking?: boolean // resuming: the orchestrator was asked to get it going (no try of Evani.App's own)
  sentAt?: number // resuming: when the try (or the ask) was sent (older saved ends: resumeSentAt guesses)
  category?: string // safety: the safety check's category, when known (Details only, never the row)
  tried?: string[] // safety: the models its tries ran on so far (model ids), so the next try picks another
  until?: number // usage: when the limit resets, as its limit message said (no try before then)
  // waitingUsage: when an account it can run on is expected to have room again (its limit's reset, or the first reset
  // in the Claude bundle), for its row and the thread tools' words. Never holds a try: room found sooner moves it then.
  resetsAt?: number
  // waitingUsage: which limit it waits for, in plain words ("the Fable weekly limit"), and the bundle account that has
  // room again first when that isn't the one it ran on ("Account 3"). Its row names them, so a wait of days reads as
  // that limit's own reset with its date, never a bare clock time (2026-11-20, Holy Hell helpers a7c346afccd72702b,
  // a499348846c0aa2e0, af84fb3abd76059ea: "resets about 02:01" was 23 Nov, read as a reset already past).
  waitFor?: string
  resetsOn?: string
  // Stage 5 S1 (src/shared/jobWaits.ts, jobs.waits on): it ended while a recorded wait held it (phase 'waiting'):
  // no tries, no orchestrator asks, no "couldn't finish". The wait's own words, for its row.
  heldFor?: string
  // Stage 5 S1: it carries on because the wait ended (phase 'resuming'): "Resumed after your decision". No try counted.
  afterWait?: string
}

// A blocked end always carries its reason: the type forces it (a blocked end without one fails typecheck).
export type BlockedEnd = WorkerEnd & { kind: 'failed'; failure: 'blocked'; blocked: BlockedReason }
export const blockedEnd = (end: Omit<WorkerEnd, 'failure' | 'blocked' | 'kind'>, blocked: BlockedReason): BlockedEnd => ({ ...end, kind: 'failed', failure: 'blocked', blocked })

export interface FinishedElsewhere {
  // handedOn: handed to the orchestrator, which carries the job on its own way (Evani.App
  // doesn't resend handovers unless automatic handover tries are turned on).
  by: 'orchestrator' | 'commit' | 'handedOn'
  at: number
  why: string // in plain words, shown on its row
}

export const FINISHED_ELSEWHERE_WHY: Record<FinishedElsewhere['by'], string> = {
  orchestrator: 'The orchestrator finished it itself after the handover.',
  commit: 'Its work was committed after the handover.',
  handedOn: 'It handed over; the orchestrator carries the job on.'
}

// A handover that never reached its orchestrator (it wasn't running): the one handover
// that waits for you instead of being treated as handed on.
export const UNDELIVERED_HANDOVER_WHY = "it handed over while its orchestrator wasn't running"

export const MAX_TRIES = 3
// The wait before each try (1, 5 and 15 minutes), and how long a sent try may take to start.
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000]
export const START_WAIT_MS = 10 * 60_000
// The backstop for "resuming": a sent try (or ask) whose worker hasn't started this long after it
// was sent is not in flight any more, however busy the orchestrator is. Evani.App's runner then
// moves it on (its next try, or Couldn't finish), and Archive no longer waits for it.
export const RESUME_IN_FLIGHT_MS = 15 * 60_000
// A leftover from before a restart is picked back up only if it ended this recently.
export const RECENT_MS = 24 * 3600_000

export const backoffFor = (tries: number): number => BACKOFF_MS[Math.min(Math.max(tries, 0), BACKOFF_MS.length - 1)]
// A safety-check stop: up to three tries (each a fresh worker), after a short wait; a
// "reasoning_extraction" stop only the first (src/shared/safeguardRetry.ts CONTEXT_ONLY_CATEGORIES).
export const SAFETY_TRIES = 3
export const SAFETY_WAIT_MS = 10_000

// ---- Plain words ----

export const FAIL_WHY: Record<FailKind, string> = {
  crash: 'its orchestrator stopped unexpectedly',
  error: 'it hit an error',
  usage: 'the plan usage ran out',
  lost: 'Evani.App closed while it was working',
  unfinished_handover: 'it handed over and no fresh worker carried it on',
  safety: 'Claude’s safety check stopped it',
  incomplete: 'its saved plan still has unfinished work',
  blocked: 'a prerequisite needs attention before it can continue'
}

export const STOPPED_LABEL = 'Stopped on purpose'
export const stoppedWhy = (by: StoppedBy | undefined): string =>
  by === 'orchestrator' ? 'The orchestrator stopped it (a change of plan).' : by === 'app' ? 'Evani.App ended it (a tab took it over, or its model was switched off), not your Stop.' : 'You stopped it.'
// A helper still working when its thread was archived is stopped after its wrap-up time (closingArchive.ts): the reason names who archived it.
export const closedStopWhy = (closedBy: 'owner' | 'orchestrator' | 'app' | undefined): string =>
  `${closedBy === 'owner' ? 'You' : closedBy === 'app' ? 'Evani.App (tidying up)' : 'The orchestrator'} archived this thread while it was still working, so it was stopped after its wrap-up time.`
export const APP_STOPPED_LABEL = 'Ended by Evani.App'
export const stoppedLabel = (by: StoppedBy | undefined): string => (by === 'app' ? APP_STOPPED_LABEL : STOPPED_LABEL)
// Your own Stop, still in force: only the owner picks it back up (a reply, Restore, or his card answer: ownerStopLift.ts).
// An end saved before 'by' existed counts as yours. Restored (Restore, or the owner's card) no longer holds.
export const ownerStopHolds = (r: { end?: Pick<WorkerEnd, 'kind' | 'by' | 'restored'> }): boolean =>
  r.end?.kind === 'stopped' && !r.end.restored && (r.end.by ?? 'user') === 'user'
// Does this end move its thread to Archived? A stop by you or the orchestrator does. Evani.App's own end never does: a tab
// taking a column over stops its old author and starts a new one on the same thread, and archiving that thread archived
// the new author too, at its start (2026-11-08 23:58:59, Evani.Dev column 29, author ad7cf1e2f4e9cdcf1).
export const archivesThread = (end: Pick<WorkerEnd, 'kind' | 'by' | 'restored'>): boolean => end.kind === 'stopped' && !end.restored && end.by !== 'app'
// A stop (anyone's) still in force: not Restored, and not lifted by the owner's card answer (ownerStopLift.ts).
export const stopHolds = (r: { end?: Pick<WorkerEnd, 'kind' | 'restored'> }): boolean => r.end?.kind === 'stopped' && !r.end.restored
// Does a 'stopped' end by `by` mark this run (activity.ts endRuns)? Your Stop does, over anything but your own earlier
// Stop (an end Evani.App wrote a moment before, as its session closed). Evani.App's never marks a run that already ended,
// handed over or was stopped: its session closing after its end (a hand-over's note, a final report with background work
// left) stops nothing (2026-11-08, thread aad9972c12b9513da: archived "You stopped it" 34 s after its hand-over).
export const stopMarks = (run: { endedAt?: number; handedOver?: boolean; end?: Pick<WorkerEnd, 'kind' | 'by'> }, by: StoppedBy): boolean =>
  by === 'user' ? !(run.end?.kind === 'stopped' && (run.end.by ?? 'user') === 'user') : !run.endedAt && !run.handedOver && run.end?.kind !== 'stopped'

// A time of day in plain words ("17:10"), local time.
export const clockAt = (ms: number): string => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
// A time with its day when it isn't today ("17:10", "tomorrow 02:01", "Mon 23 Nov, 02:01"), local time: a weekly limit's
// reset is days away, and a bare clock time read as one already past.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const whenAt = (ms: number, now: number = Date.now()): string => {
  const d = new Date(ms), today = new Date(now)
  const dayNo = (x: Date) => Math.round(new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() / 86_400_000)
  const days = dayNo(d) - dayNo(today)
  if (days === 0) return clockAt(ms)
  if (days === 1) return `tomorrow ${clockAt(ms)}`
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${clockAt(ms)}`
}
// A usage wait in plain words: "Waiting for the Fable weekly limit (Account 3 has room again Mon 23 Nov, 02:01)".
export function usageWaitWords(end: Pick<WorkerEnd, 'resetsAt' | 'waitFor' | 'resetsOn'>, now: number = Date.now()): string {
  const when = end.resetsAt ? ` (${end.resetsOn ? `${end.resetsOn} has room again` : 'resets'} ${whenAt(end.resetsAt, now)})` : ''
  return `Waiting for ${end.waitFor || 'usage to come back'}${when}`
}

// The line on its Threads row.
export function endRowText(end: WorkerEnd | undefined, now: number = Date.now()): string {
  if (!end) return ''
  if (end.kind === 'stopped') return end.unconfirmed || stoppedLabel(end.by)
  if (end.phase === 'resuming' && end.asking) return 'The orchestrator is checking on it…'
  // Stage 5 S1: a recorded wait holds it, or it carries on because that wait ended (never a try or a failure).
  if (end.phase === 'waiting' && end.heldFor) return end.heldFor
  if ((end.phase === 'resuming' || end.phase === 'running') && end.afterWait) return `${end.afterWait}…`
  if (end.phase === 'waiting') return 'Waiting for other work to finish, then carrying on'
  if (end.failure === 'blocked') return blockedReasonOf(end).text
  if (end.failure === 'incomplete' && end.phase === 'gaveUp') return `Unfinished: ${end.reason}. Resume when ready.`
  const tries = end.tries ?? 0
  // Leaving an account at its limit isn't an interruption or a try: it is moving (src/main/limitTransferCore.ts).
  if (end.failure === 'usage' && (end.phase === 'scheduled' || end.phase === 'resuming' || end.phase === 'running')) return 'Moving to another account with room, then carrying on…'
  switch (end.phase) {
    case 'waitingUsage':
      return `${usageWaitWords(end, now)}, then carrying on`
    case 'scheduled':
      return tries ? `Couldn't carry on yet; trying again shortly (try ${Math.min(tries + 1, MAX_TRIES)} of ${MAX_TRIES})…` : `Interrupted: ${end.reason}. Picking this back up shortly…`
    case 'resuming':
    case 'running':
      return `Picking this back up (try ${Math.max(tries, 1)} of ${MAX_TRIES})…`
    case 'gaveUp':
      return gaveUpText(end)
    default:
      return `Interrupted: ${end.reason}`
  }
}

export const gaveUpText = (end: Pick<WorkerEnd, 'reason' | 'tries'> & Partial<Pick<WorkerEnd, 'failure' | 'blocked'>>): string =>
  end.failure === 'blocked' ? blockedReasonOf(end).text : end.failure === 'incomplete' ? `Unfinished: ${end.reason}. Resume when ready.` :
    (end.tries ?? 0) >= MAX_TRIES ? `Pending action after ${MAX_TRIES} tries: ${end.reason}. Reply or try again?` : `Pending action: ${end.reason}. Reply or try again?`

// ---- Where a run belongs in Threads and "needs you" ----

// Stopped on purpose (and not restored): under Archived, never in review or "needs you".
export const isStoppedOnPurpose = (r: { end?: WorkerEnd }): boolean => r.end?.kind === 'stopped' && !r.end.restored
// Failed, and Evani.App is still picking it back up (shown as working).
export const isBeingResumed = (r: { end?: WorkerEnd }): boolean => r.end?.kind === 'failed' && r.end.phase !== 'gaveUp'
// When its try (or ask) went to the orchestrator. Ends saved before sentAt existed: the try's
// first wake-up was START_WAIT_MS after it was sent.
export const resumeSentAt = (end: WorkerEnd): number => end.sentAt ?? (end.nextAt ? end.nextAt - START_WAIT_MS : end.at)
// A try (or an ask) sent to the orchestrator that may really be starting its worker right now:
// sent within RESUME_IN_FLIGHT_MS, and no newer worker of the same thread or request started since
// (`newerStart`: the latest start among those). A leftover "resuming" mark is not.
export function resumeInFlight(r: { end?: WorkerEnd }, now: number, newerStart = 0): boolean {
  const end = r.end
  if (end?.kind !== 'failed' || end.phase !== 'resuming') return false
  const sent = resumeSentAt(end)
  // No time saved at all (never written that way): treated as in flight, the safe side.
  if (!Number.isFinite(sent)) return true
  return now - sent < RESUME_IN_FLIGHT_MS && !(newerStart > sent)
}
// Failed for good: a "Couldn't finish" item that needs you.
export const hasGivenUp = (r: { end?: WorkerEnd }): boolean => r.end?.kind === 'failed' && r.end.phase === 'gaveUp'
// Only a completed run (or a stopped one you restored) goes to Ready for review.
// (A handover finished without a fresh worker counts as completed.)
type HandoverState = { end?: WorkerEnd; handedOver?: boolean; finishedElsewhere?: FinishedElsewhere; plan?: { milestones: readonly { state: string; label: string }[] } }
export function unfinishedPlan(plan: HandoverState['plan']): string[] {
  return (plan?.milestones ?? []).filter(m => ['todo', 'active', 'blocked'].includes(m.state)).map(m => m.label)
}
// A plan whose open steps can be ticked off once the work is shown done (its final report
// arrived, or the orchestrator checked it): only plain todo/active steps. A step it marked
// blocked is never ticked off for it. An open release step is only when something proves it
// (releaseProven): the helper changed no files, so its report is its whole delivery (a read-only
// check's "Report verdicts" step, 2026-10-29), or the orchestrator checked it and said "Already done:".
type TickPlan = { milestones: readonly { state: string; type?: string; label: string }[]; outcome?: string }
export function tickablePlan(plan: TickPlan | undefined, o: { releaseProven?: boolean } = {}): boolean {
  const open = (plan?.milestones ?? []).filter(m => ['todo', 'active', 'blocked'].includes(m.state))
  return open.length > 0 && open.every(m => m.state !== 'blocked' && (m.type !== 'release' || !!o.releaseProven))
}
// The same, with proof Evani.App saw itself: its final report arrived, and a commit of its own was
// made while it worked (ThreadReview.ownCommits, from git; never the report's words alone). That
// proves an open release step too (its handover and commit are done). A blocked step still never
// ticks off for it. Without an own commit this is tickablePlan's rule, unchanged.
export interface FinishProof {
  finalReport: boolean
  ownCommits?: readonly unknown[]
}
export function provenFinish(plan: TickPlan | undefined, proof: FinishProof): boolean {
  if (!proof.finalReport) return false
  if (tickablePlan(plan)) return true
  const open = (plan?.milestones ?? []).filter(m => ['todo', 'active', 'blocked'].includes(m.state))
  return open.length > 0 && (proof.ownCommits?.length ?? 0) > 0 && open.every(m => m.state !== 'blocked')
}
// The holds that only stop Evani.App picking an ended run back up by itself (workerResume.ts recoveryHold): no verified
// task binding, another task active, a pick-up that couldn't be sent, the orchestrator's own. Never something the user
// must answer: for a run that already finished with its report, there is nothing left to pick up.
export const PICK_UP_HOLDS: ReadonlySet<string> = new Set(['unbound', 'other-task', 'dispatch', 'orchestrator'])
type EndFacts = { endedAt?: number; end?: WorkerEnd; plan?: { milestones: readonly { state: string }[] } }
// Its saved end is held only by a pick-up hold, with no step it marked blocked.
export const pickUpHeldOnly = (run: EndFacts): boolean =>
  run.end?.kind === 'failed' && run.end.failure === 'blocked' && PICK_UP_HOLDS.has(blockedReasonOf(run.end).kind) &&
  !(run.plan?.milestones ?? []).some((m) => m.state === 'blocked')
// The one rule for an end saved on a run that no longer says anything of its own (the foundation of 2026-10-30's false
// alarms on finished helpers): an "incomplete" end only ever meant "steps left open", which its plan says itself now
// (open: "unfinished", which the orchestrator can confirm; all ticked, also after it ended: nothing left), and a pick-up
// hold on a run that sent its final report holds nothing (it finished; nobody needs to pick it up). Such an end is never
// "failed or interrupted" or "blocked": its plan, its report and its checks decide, as for any finished run. A crash,
// an error, a lost session, a usage end, a safety stop or a block only you can clear still holds.
// `finalReport`: it sent its final report (finalReport.ts looksLikeClosingReport / hasFinalReport).
export function endNoLongerHolds(run: EndFacts, finalReport: boolean): boolean {
  if (!run.endedAt || run.end?.kind !== 'failed') return false
  if (run.end.failure === 'incomplete') return true
  return finalReport && pickUpHeldOnly(run)
}
// Its end has been handled already: the orchestrator was asked about it (its end consult, or the Needs help desk's ask)
// or it has a help request. Then the short wait after an end before it may be archived ("its ready card may still be on
// its way") has nothing left to wait for: the orchestrator archiving the thread it was just told about was refused "it
// only just ended", so the same help notice came twice before the archive went through (2026-10-30).
// A stopped one too (you or its orchestrator): a stop sends no ready card, so nothing is on its way and it
// can be archived at once (src/shared/jobStop.ts).
export const endAlreadyHandled = (r: { endedAt?: number; orchestratorAsks?: number; recovery?: { askedAt?: number }; help?: unknown; end?: { kind: string; restored?: boolean } }): boolean =>
  !!r.endedAt && ((r.orchestratorAsks ?? 0) > 0 || r.recovery?.askedAt !== undefined || !!r.help || (r.end?.kind === 'stopped' && !r.end.restored))
// Its open steps ticked off, settled as done.
export function tickedPlan(plan: MilestonePlan, now: number): MilestonePlan {
  return { ...plan, milestones: plan.milestones.map(m => (m.state === 'todo' || m.state === 'active' ? { ...m, state: 'done' as const } : m)), outcome: 'done', updatedAt: now }
}
export const reviewable =(r: HandoverState): boolean => !unfinishedPlan(r.plan).length && (!r.handedOver || !!r.finishedElsewhere) && (!r.end || (r.end.kind === 'stopped' && !!r.end.restored))
// It handed over and its fresh worker hasn't started (or been linked) yet: still working,
// never in Ready for review or "needs you" (Evani.App picks it up if no worker comes).
export const awaitingCarryOn = (r: HandoverState): boolean => !!r.handedOver && !r.end && !r.finishedElsewhere
// An ended thread head that still belongs under Working.
export const stillGoing = (r: HandoverState): boolean => awaitingCarryOn(r) || isBeingResumed(r)
