// Every thread either finishes or asks for help. Nothing sits still with no next step.
//
// The orchestrator is the first helper: it gets up to ORCHESTRATOR_TRIES automatic attempts to
// get a thread going, and you are asked only when those fail (or when only you can decide).
//
//   stalled   it is running, but nothing has moved for STALL_MS (no tool call started or
//             finished). The orchestrator is asked (it can nudge the helper, stop it, or ask
//             you); still nothing for HELP_ESCALATE_MS, it is asked once more, more firmly.
//             Still nothing after that, or Evani.App may not message the orchestrator by
//             itself (a side-by-side copy, a pause, a question only you can answer), you are asked.
//   stuck     it ended and can't carry on by itself: its automatic tries are used up, or
//             Evani.App may not restart it on its own (a safety hold). Before that shows, an
//             unfinished thread that got no try of its own is taken to the orchestrator (up to
//             ORCHESTRATOR_TRIES over the thread: workerEndCore.ts); a real human matter (a
//             permission or question waiting on you, a declined action) goes straight to you.
//   finished  it sent its final report but never ticked its plan off: its plain open steps are
//             ticked off and it is finished (workerEndCore.ts deliveredFinish), not stuck.
//
// Either way the thread shows the help request, and a reply in the thread's message box
// picks it back up in its own conversation, so nothing it did before is lost.
//
// Saved on the run as AgentRun.help (optional; older saved threads have none). A stuck
// thread's request is worked out from how it ended (AgentRun.end), so threads saved before
// this change show one too without being rewritten.
//
// Pure: no Electron (tests/threadHelp.test.mjs).

import type { AgentRun } from './types'
import { PENDING_LABEL, blockedReasonOf } from './pendingAction'
import { MAX_TRIES, awaitingCarryOn, hasGivenUp, isBeingResumed, isStoppedOnPurpose, unfinishedPlan, type WorkerEnd } from './workerEnd'
import { HEALTHY_HOW, QUIET_STALL } from './bible/orchestration' // words: the Evani Bible

// ---- The one timing to change ----

// No progress for this long while running: it needs help. Conservative on purpose.
export const STALL_MS = 10 * 60_000
// While one step (a tool call, e.g. a long build) is still running, it may take this many
// times longer before it counts as stalled.
export const LONG_STEP_FACTOR = 3
// The orchestrator was asked and still nothing moved this long after: it is asked again, then you.
export const HELP_ESCALATE_MS = STALL_MS
// Automatic attempts the orchestrator gets before you are asked (bounded: never a loop).
export const ORCHESTRATOR_TRIES = 2

export const stallAfter = (stepOpen: boolean, stallMs = STALL_MS): number => (stepOpen ? stallMs * LONG_STEP_FACTOR : stallMs)

// ---- The help request ----

export type HelpWhy = 'stalled' | 'stuck'
export type HelpTo = 'orchestrator' | 'user'

export interface HelpRequest {
  why: HelpWhy
  at: number // when it was raised
  to: HelpTo // who is asked now
  question: string // plain words, shown in the thread
  askedOrchestratorAt?: number // when the orchestrator was last asked (stalled)
  tries?: number // how many times the orchestrator has been asked (stalled; none: once)
}

// ---- What each progress check found (a status entry in the thread, and context for the orchestrator) ----
//
// Every time the stall watch looks at a running thread it leaves one entry, saved on the run as
// AgentRun.checks (optional; older saved threads have none), so a check that ran in the background
// is never invisible: not to you (the thread's "Progress checks"), and not to the orchestrator (the
// check-in message carries it, or the next message it gets: threadStallCore.ts check notes).
// Deterministic wording from the check's own facts: no model is asked to write it.

export type CheckOutcome = 'progress' | 'noChange' | 'stalled' | 'escalated'

export interface StallCheck {
  at: number // when the check ran
  outcome: CheckOutcome
  quietMs: number // how long since it last moved
  detail?: string // plain words: why, or what happens next
}

export const CHECKS_KEPT = 6
export const CHECKS_LABEL = 'Progress checks'
export const NO_CHANGE_TEXT = 'still running, no change'

// "14:05" (local time, 24-hour).
export const hhmm = (t: number): string => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export const OUTCOME_LABEL: Record<CheckOutcome, string> = { progress: 'Progress seen', noChange: 'No change', stalled: 'Stalled', escalated: 'Escalated' }

// "Checked at 14:05, still running, no change. Waiting on your answer to its question."
export function checkText(c: StallCheck, clock: (t: number) => string = hhmm): string {
  const when = `Checked at ${clock(c.at)}`
  const head =
    c.outcome === 'noChange'
      ? `${when}, ${NO_CHANGE_TEXT}`
      : c.outcome === 'progress'
        ? `${when}, still running, progress seen (its last step ${c.quietMs < 60_000 ? 'under a minute' : minutes(c.quietMs)} ago)`
        : `${when}, ${c.outcome === 'stalled' ? 'stalled' : 'escalated'}: no progress for ${minutes(c.quietMs)}`
  const detail = c.detail ? ` ${clip(c.detail, 240).replace(/([^.!?…])$/, '$1.')}` : ''
  return `${head}.${detail}`
}

// The run's entries with this one added (newest last, bounded).
export const addCheck = (list: readonly StallCheck[] | undefined, c: StallCheck): StallCheck[] => [...(list ?? []), c].slice(-CHECKS_KEPT)

export const lastCheck = (run: Pick<AgentRun, 'checks'>): StallCheck | null => run.checks?.[run.checks.length - 1] ?? null

// The help card's label: what was checked, when, and what it found ("Pending action · Stalled · checked at 14:05 · asked the orchestrator").
export function helpCardLabel(help: HelpRequest, check: StallCheck | null, clock: (t: number) => string = hhmm): string {
  const who = help.to === 'orchestrator' ? `asked the orchestrator${help.tries ? ` (${help.tries} of ${ORCHESTRATOR_TRIES})` : ''}` : 'asking you'
  if (help.why !== 'stalled' || !check || check.at < help.at) return who
  return `${OUTCOME_LABEL[check.outcome]} · checked at ${clock(check.at)} · ${who}`
}

export const HELP_LABEL = PENDING_LABEL
export const HELP_REPLY_HINT = 'Reply below: your message picks this thread back up where it left off, with everything it did so far.'

const minutes = (ms: number): string => {
  const m = Math.max(1, Math.round(ms / 60_000))
  return `${m} minute${m === 1 ? '' : 's'}`
}
export const minutesText = minutes
const clip = (s: string | undefined, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// A running thread that hasn't moved.
export const timesWord = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`)

export function stalledQuestion(o: { quietMs: number; lastStep?: string; to: HelpTo; askedOrchestratorMs?: number; tries?: number }): string {
  const step = o.lastStep ? ` Its last step: ${clip(o.lastStep, 120)}.` : ''
  const head = `This helper hasn't made progress for ${minutes(o.quietMs)}.${step}`
  if (o.to === 'orchestrator') return `${head} The orchestrator has been asked to check on it${(o.tries ?? 1) > 1 ? ' again' : ''}.`
  const asked = o.askedOrchestratorMs !== undefined ? ` The orchestrator was asked ${timesWord(o.tries ?? 1)}, last ${minutes(o.askedOrchestratorMs)} ago, and nothing has moved since.` : ''
  return `${head}${asked} Is it stuck? Reply to nudge it or tell it what to do, or stop it.`
}

// An ended thread that can't carry on by itself (its end is "gaveUp").
export function stuckQuestion(run: Pick<AgentRun, 'plan' | 'summary' | 'orchestratorAsks'> & { end?: WorkerEnd }): string {
  const end = run.end
  const reason = clip(end?.reason, 300).replace(/[.\s]+$/, '')
  const reported = !!run.summary?.trim()
  const open = unfinishedPlan(run.plan)
  const asks = run.orchestratorAsks ?? 0
  const asked = asks ? ` The orchestrator was asked ${timesWord(asks)} and couldn't get it going.` : ''
  if (end?.failure === 'blocked') {
    const steps = open.length ? ` Its plan still lists ${open.length} unfinished step${open.length === 1 ? '' : 's'}.` : ''
    const done = reported ? ' It sent a report: if that covers the work, close it as resolved.' : ''
    return `${blockedReasonOf(end).text}${steps}${asked}${done} Otherwise reply to tell it how to go on.`
  }
  if (end?.failure === 'incomplete') {
    const list = open.length ? `: ${clip(open.join('; '), 200)}` : ''
    const done = reported ? ' It sent a report, so it may have finished without ticking them off: if the report covers the work, close it as resolved.' : ''
    return `It stopped with ${open.length || 'some'} plan step${open.length === 1 ? '' : 's'} still open${list}.${asked}${done} Otherwise reply to tell it to finish them.`
  }
  const tries = end?.tries ?? 0
  const tried = tries >= MAX_TRIES ? ` and ${MAX_TRIES} automatic tries didn't get it going` : tries ? ` and ${tries} automatic ${tries === 1 ? 'try' : 'tries'} didn't get it going` : ''
  return `It stopped (${reason})${tried}. Reply to pick it back up with your instructions.`
}

// The help request a run has now, or null. A stuck one's is worked out from how it ended.
export function helpOf(run: Pick<AgentRun, 'endedAt' | 'plan' | 'summary' | 'help' | 'orchestratorAsks' | 'archived'> & { end?: WorkerEnd }): HelpRequest | null {
  // An archived thread waits for no one (Restore brings a stuck one's request back, worked out from `end`).
  if (run.archived) return null
  if (!run.endedAt) return run.help ?? null
  if (hasGivenUp(run)) return { why: 'stuck', at: run.end?.at ?? 0, to: 'user', question: stuckQuestion(run) }
  return null
}

// What the orchestrator is told about a stalled helper.
export const HELP_LABEL_TAG = '[Evani.App: a helper needs help]'
const SAFE_NOTE = "Don't redo finished work, and never repeat a paid, publish, deploy or install step without checking it first."
const quoteTask = (task: string): string => clip(task, 120).replace(/"/g, "'")

export function orchestratorHelpMessage(o: { agentId: string; worker: string; task: string; quietMs: number; lastStep?: string; attempt?: number; check?: StallCheck }): string {
  const step = o.lastStep ? ` Its last step was: ${clip(o.lastStep, 160)}.` : ''
  // The check that found it (the same entry the thread shows), so the result is in your context.
  const checked = o.check ? ` Evani.App's progress check: ${checkText(o.check)}` : ''
  const head = `${HELP_LABEL_TAG} The worker ${o.agentId} ("${quoteTask(o.task)}", ${o.worker}) has made no progress for ${minutes(o.quietMs)}.${step}${checked} `
  if ((o.attempt ?? 1) >= ORCHESTRATOR_TRIES) {
    return (
      `${head}This is the last check (${ORCHESTRATOR_TRIES} of ${ORCHESTRATOR_TRIES}) before the user is asked: it still hasn't moved since you were first asked. ` +
      `Don't just leave it. SendMessage to ${o.agentId} with a direct corrective instruction (exactly what to do next, and to finish with its report), ` +
      `or stop it and start a fresh worker that carries the job on from where it got to. Only if neither can work, or it needs a decision, ask the user with ask_user. ${SAFE_NOTE}`
    )
  }
  return (
    `${head}Check on it: if it is only in a long step and healthy, leave it running and record that with thread_edit ${o.agentId} healthy (${HEALTHY_HOW}, e.g. "Running its full test suite; output still coming"), not only in chat: that clears its Stuck badge ${QUIET_STALL}. If it looks stuck, SendMessage to ${o.agentId} to nudge it with what to do next, ` +
    `or stop it and start a fresh worker that carries the job on. If you can't tell or it needs a decision, ask the user with ask_user. ${SAFE_NOTE}`
  )
}

// What the orchestrator is told about an ended thread that is unfinished, before you are asked.
// "Already done:" is the reply Evani.App understands (workerEndCore.ts saysAlreadyDone): it ticks
// the thread's plan off (a release step too, which the orchestrator vouches for; never a blocked step:
// workerEnd.ts tickablePlan, workerEndCore.ts turnEnded).
export function orchestratorConsultMessage(o: { agentId: string; worker: string; task: string; reason: string; open: readonly string[]; report?: string; attempt: number }): string {
  const steps = o.open.length ? ` Its plan still lists: ${clip(o.open.join('; '), 240)}.` : ''
  const report = o.report?.trim() ? ` Its last report began: "${clip(o.report, 400).replace(/"/g, "'")}".` : ' It sent no report.'
  const last = o.attempt >= ORCHESTRATOR_TRIES ? ` This is the last attempt (${ORCHESTRATOR_TRIES} of ${ORCHESTRATOR_TRIES}) before the user is asked.` : ` (Attempt ${o.attempt} of ${ORCHESTRATOR_TRIES} before the user is asked.)`
  return (
    `${HELP_LABEL_TAG} The worker ${o.agentId} ("${quoteTask(o.task)}", ${o.worker}) ended before it finished: ${clip(o.reason, 300).replace(/[.\s]+$/, '')}.${steps}${report}${last} ` +
    `Check its work against its plan. If the work is done (only the plan wasn't ticked off), reply with one line that starts with "Already done:" and Evani.App ticks its plan off. ` +
    `If a step is missing, carry just that step on: SendMessage to ${o.agentId} with what to finish, or start a fresh worker for it. ` +
    `Only if it needs a decision only the user can make, ask the user with ask_user. ${SAFE_NOTE}`
  )
}

// ---- Where a thread stands, and its next step ----

export type Lifecycle = 'working' | 'paused' | 'resuming' | 'handingOver' | 'awaitingHelp' | 'stopped' | 'completed'

export interface LifecycleView {
  state: Lifecycle
  next: string | null // what happens next (or what you can do), in plain words
  help: HelpRequest | null
}

type LifeRun = Pick<AgentRun, 'endedAt' | 'paused' | 'plan' | 'summary' | 'help' | 'handedOver' | 'finishedElsewhere' | 'resolved' | 'archived' | 'orchestratorAsks'> & { end?: WorkerEnd }

// Every thread has a next step or a help request (tests/threadHelp.test.mjs checks each state).
export function threadLifecycle(run: LifeRun): LifecycleView {
  const help = helpOf(run)
  if (help) return { state: 'awaitingHelp', next: help.to === 'orchestrator' ? 'The orchestrator is checking on it.' : 'Reply in the thread to pick it back up.', help }
  if (run.paused) return { state: 'paused', next: 'Resume carries it on.', help: null }
  if (!run.endedAt) return { state: 'working', next: 'It is working.', help: null }
  if (isStoppedOnPurpose(run)) return { state: 'stopped', next: 'Stopped on purpose. Restore puts it back; a reply picks it back up.', help: null }
  if (isBeingResumed(run)) return { state: 'resuming', next: run.end?.asking ? 'The orchestrator is checking on it.' : 'Evani.App is picking it back up.', help: null }
  if (awaitingCarryOn(run)) return { state: 'handingOver', next: 'A fresh worker carries it on.', help: null }
  // A failed end that isn't given up is being resumed (above); one that is has a help request.
  return { state: 'completed', next: run.resolved ? 'Resolved.' : 'Ready for you to review.', help: null }
}
