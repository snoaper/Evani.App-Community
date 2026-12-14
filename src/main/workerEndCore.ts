// When a worker ends early: how it ended (the classifier) and picking it back up
// (the resume runner). Rules and words: src/shared/workerEnd.ts.
//
// The classifier only uses what Evani.App already sees (hook events, Claude Code's
// task notifications, the chat's turn ends, a restart), so it costs no tokens.
//
// The runner is driven by events. Its only timers are the scheduled wake-ups:
// the wait before each try (about 1, 5 and 15 minutes), the time a sent try may
// take to start, and an account's known reset time. A try asks the orchestrator
// to resume the same worker (SendMessage: the worker's own session, its whole
// context) with a short "carry on" message; one that can't be resumed (its
// transcript is gone, or Claude Code's stop marker won't clear) gets a fresh
// worker with a continuation brief that links to the same thread
// (threadChain.ts), so the plan bar carries on on the same row. A handover whose
// fresh worker never started is started again from its handoff, the same way the
// handover itself does it. Usage: it waits until the project's account can take
// work again (the account policy: in Automatic, a move to an account with room;
// a pin or Manual keeps it waiting for its own account), never a fixed timer.
// Work you (or the orchestrator) stopped is never picked up.
//
// Before an unfinished thread is shown to you ("Pending action"), the orchestrator is asked to
// check it (up to ORCHESTRATOR_TRIES over the thread; never for something only you can
// answer): it can say the work is done (its plain open steps are ticked off), carry the
// missing step on, or ask you. A worker that sent its final report without ticking its plan
// off is finished, not failed (deliveredFinish).
//
// Plain logic with everything passed in (tests/workerEnd.test.mjs). Wired up in
// workerResume.ts.

import fs from 'node:fs'
import { createHash } from 'node:crypto'
import type { AgentRun } from '../shared/types'
import {
  FAIL_WHY,
  FINISHED_ELSEWHERE_WHY,
  MAX_TRIES,
  RECENT_MS,
  RESUME_IN_FLIGHT_MS,
  SAFETY_TRIES,
  SAFETY_WAIT_MS,
  START_WAIT_MS,
  UNDELIVERED_HANDOVER_WHY,
  backoffFor,
  resumeSentAt,
  stoppedWhy,
  ownerStopHolds,
  PICK_UP_HOLDS,
  tickablePlan,
  unfinishedPlan,
  type FailKind,
  type FinishedElsewhere,
  type StoppedBy,
  type WorkerEnd
} from '../shared/workerEnd'
import { attrText as attr, carryOnBlock } from '../shared/handoffNote'
import { carryOnRefLine } from '../shared/carryOnRef'
import { carriesOnFrom, carryOnInfo, threadLinkLine } from '../shared/threadChain'
import { safeguardBlockOf } from '../shared/safeguardBlock'
import { CONTEXT_ONLY_CATEGORIES } from '../shared/safeguardRetry'
import { ORCHESTRATOR_TRIES, orchestratorConsultMessage } from '../shared/threadHelp'
import { blockedFromHold, reasonOf, type BlockedReason } from '../shared/pendingAction'
import { ACTIVE_TASK_HOLD, createWaitIndex, type WaitingFor } from '../shared/dependencyWait'
import { limitResetAt } from '../shared/limitHit'
import { unmetTicks } from '../shared/doneCheck'
import { stopWhyOf, stoppedByFor, takeAppInterrupt } from '../shared/stopBy'
import { handoverNoticeOf, onHandoverNotice } from '../shared/handoverNotice'

// ---- The classifier ----

// What Evani.App saw when a worker's run ended.
export type EndEvidence =
  | { via: 'subagentStop'; lastMessage?: string } // it ended its turn (Claude Code's SubagentStop)
  | { via: 'task'; status: 'completed' | 'failed' | 'stopped'; summary?: string; reason?: string } // Claude Code's task notification
  | { via: 'orchestratorDied'; error?: string } // its orchestrator stopped by itself mid-run
  | { via: 'turnStopped' } // you stopped the orchestrator's turn
  | { via: 'userStop' } // Stop on its Threads row (or Stop for the whole project)
  | { via: 'appRestart' } // it was still working when Evani.App last closed
  | { via: 'handoverUnfinished' } // it handed over and no fresh worker carried it on

export interface EndContext {
  plan?: AgentRun['plan']
  pendingHumanAction?: string // app-owned pending permission/question, never a worker's claim
  vibedeckPausing?: boolean // an Evani.App pause (update, usage, a job pause) is ending it: that flow resumes it
  orchestratorStopped?: boolean // the orchestrator called TaskStop on it
  stoppedByUser?: boolean // you pressed Stop (stopWork.ts) just before
  // A research helper whose Prior art report was saved (src/shared/researchDelivered.ts): its job is
  // done, whatever ended its session afterwards (e.g. a later message that crashed on resume).
  researchSaved?: boolean
  // It wrote or edited no files (AgentRun.files empty): a read-only helper, whose report is its whole delivery, so
  // its open release step ("Report verdicts") is proven by that report (deliveredFinish).
  readOnly?: boolean
  failingCheck?: boolean // its last check after its latest change fails (AgentRun.check): never finished on its report
  // Whether a commit its report names is in the project's own history now (git, never the report's words alone):
  // mergedCommitIn in workerResume.ts. Asked only for an open release step its report would otherwise leave unproven.
  mergedCommit?: (report: string) => boolean
  // Its branch is in the merge line or was merged by it (AgentRun.mergeLine, MERGE-04): handing in is its release step,
  // so its closing report finishes the thread; the line merges it, or sends it back and reopens the same thread.
  inMergeLine?: boolean
  // A helper a custom tab started whose tab may still wake it (tabHelper.ts): a turn that ended normally is complete.
  tabHelper?: boolean
  now?: number // for a usage end's reset time ("resets 12:10pm (Europe/Copenhagen)"); default: the clock
}

export type EndClass =
  | { kind: 'completed'; tick?: boolean } // tick: it sent its final report without ticking its plan off (tick it off)
  | { kind: 'stopped'; by: StoppedBy }
  | { kind: 'failed'; failure: Exclude<FailKind, 'blocked'>; reason: string; category?: string; until?: number } // category: a safety stop's, when known; until: a usage limit's reset, when its text says
  | { kind: 'failed'; failure: 'blocked'; reason: string; blocked: BlockedReason } // blocked: exactly what it waits for (the type forces one)
  | { kind: 'none' } // not this one's business (an Evani.App pause carries it on)

// Error, usage-limit and final-report texts: one rule for every reader (src/shared/finalReport.ts).
import { looksLikeClosingReport, looksLikeError, looksLikeFinalReport, looksLikeUsageLimit } from '../shared/finalReport'
export { looksLikeClosingReport, looksLikeError, looksLikeFinalReport, looksLikeUsageLimit }
// A report that says its release isn't done ("ready to merge, not merged"): never proves a release step.
const UNRELEASED = /\bnot\s+(?:yet\s+)?(?:been\s+)?(?:merged|committed|published|deployed|released|pushed|uploaded|shipped)\b|\bready to (?:merge|commit|publish|deploy|release|ship)\b/i
export interface FinishFacts {
  readOnly?: boolean // it changed no files (EndContext.readOnly)
  failingCheck?: boolean // its last check fails
  vouched?: boolean // the orchestrator checked it and said "Already done:"
}
// It delivered its final report but never ticked its plan off: the work is done, so its plain
// open steps are ticked off and it finishes. A plain-words closing report counts as well as the
// format (finalReport.ts looksLikeClosingReport). A blocked step is never ticked off for it; a
// release step only when a read-only helper's report doesn't say its release is still to do (its
// report is its whole delivery). Its start binding plays no part: that only matters for picking
// up an interrupted helper, never for one that finished (2026-10-29, thread ade0b6cdf2f897299).
// (Files are seen only through the edit tools, so a release step that names an outward act, a merge, commit or
// publish, is never proven by a "read-only" report: a helper may have changed files another way.)
const OUTWARD_STEP = /\b(?:merg|commit|publish|deploy|push|ship|upload|install|releas|tag)/i
export const deliveredFinish = (plan: AgentRun['plan'], report: string | null | undefined, o: FinishFacts = {}): boolean => {
  if (o.failingCheck || !looksLikeClosingReport(report)) return false
  const openRelease = (plan?.milestones ?? []).filter((m) => (m.state === 'todo' || m.state === 'active') && m.type === 'release')
  const readOnlyRelease = !!o.readOnly && !UNRELEASED.test(String(report ?? '')) && openRelease.every((m) => !OUTWARD_STEP.test(m.label))
  return tickablePlan(plan, { releaseProven: !!o.vouched || readOnlyRelease })
}

const failed = (failure: Exclude<FailKind, 'blocked'>): EndClass => ({ kind: 'failed', failure, reason: FAIL_WHY[failure] })
// A usage-limit end, with its reset when the limit message says (src/shared/limitHit.ts): no try before then.
const usageEnd = (text: string | undefined, ctx: EndContext): EndClass => {
  const until = limitResetAt(text, ctx.now ?? Date.now())
  return { kind: 'failed', failure: 'usage', reason: FAIL_WHY.usage, ...(until ? { until } : {}) }
}
// A safety-check stop, with its category when the text names one (Details only).
const safetyStop = (...texts: (string | undefined)[]): EndClass => {
  const category = texts.map((t) => safeguardBlockOf(t)?.category).find(Boolean)
  return { kind: 'failed', failure: 'safety', reason: FAIL_WHY.safety, ...(category ? { category } : {}) }
}
// Its work is merged, with proof Evani.App saw itself: a commit its final report names is in the project's own history
// (git), its report leaves none of its own criteria unmet, and its last check doesn't fail. That proves an open release
// step ("Merge into Evani.app"), as an own commit does for the recovery desk (workerEnd.ts provenFinish). A helper that
// merged and reported but didn't tick its plan off finished "unfinished", went down the pick-up path and, as a carry-on,
// ended "no verified original task binding" under needs help (2026-10-30: threads a2c50ad45e9443522, a305c4bffc0475c38).
export const COMMIT_HASH_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g
export const commitHashesIn = (report: string | null | undefined): string[] => [...new Set(String(report ?? '').match(COMMIT_HASH_RE) ?? [])].slice(0, 6)
export function mergedProof(ctx: Pick<EndContext, 'mergedCommit' | 'failingCheck' | 'plan'>, report: string | undefined): boolean {
  if (!report || ctx.failingCheck || !ctx.mergedCommit || !looksLikeClosingReport(report)) return false
  if (!(ctx.plan?.milestones ?? []).some((m) => (m.state === 'todo' || m.state === 'active') && m.type === 'release')) return false
  if (unmetTicks(report, null).length || !commitHashesIn(report).length) return false
  try { return ctx.mergedCommit(report) } catch { return false }
}
function completion(ctx: EndContext, report?: string): EndClass {
  if (ctx.pendingHumanAction) return { kind: 'failed', failure: 'blocked', reason: ctx.pendingHumanAction.slice(0, 500), blocked: blockedFromHold(ctx.pendingHumanAction) }
  // The tab drives its helper's plan and wakes it for the next round: its normal end is never unfinished.
  if (ctx.tabHelper) return { kind: 'completed' }
  if (deliveredFinish(ctx.plan, report, { readOnly: ctx.readOnly, failingCheck: ctx.failingCheck })) return { kind: 'completed', tick: true }
  if (mergedProof(ctx, report) && deliveredFinish(ctx.plan, report, { failingCheck: ctx.failingCheck, vouched: true })) return { kind: 'completed', tick: true }
  if (ctx.inMergeLine && deliveredFinish(ctx.plan, report, { failingCheck: ctx.failingCheck, vouched: true })) return { kind: 'completed', tick: true }
  const remaining = unfinishedPlan(ctx.plan)
  return remaining.length ? { kind: 'failed', failure: 'incomplete', reason: `Remaining milestones: ${remaining.join('; ').slice(0, 500)}` } : { kind: 'completed' }
}

export function classifyEnd(e: EndEvidence, ctx: EndContext = {}): EndClass {
  if (e.via === 'userStop' || e.via === 'turnStopped' || ctx.stoppedByUser) return { kind: 'stopped', by: 'user' }
  if (ctx.researchSaved) return { kind: 'completed' }
  if (ctx.vibedeckPausing && e.via !== 'appRestart' && e.via !== 'orchestratorDied') return { kind: 'none' }
  switch (e.via) {
    case 'subagentStop':
      // Claude's safety check stopped it (src/shared/safeguardRetry.ts): a fresh worker, not the same session.
      if (safeguardBlockOf(e.lastMessage)) return safetyStop(e.lastMessage)
      if (looksLikeUsageLimit(e.lastMessage)) return usageEnd(e.lastMessage, ctx)
      if (looksLikeError(e.lastMessage)) return failed('error')
      return completion(ctx, e.lastMessage)
    case 'task':
      // Its final report comes with it (a helper in a session of its own ends here, not through SubagentStop): a report
      // that covers its open steps finishes it, as SubagentStop's does. Before 2026-10-28 it was dropped, so a finished
      // own-session helper with one step left unticked read "unfinished" and went down the repair path, ending in "no
      // verified original task binding" under needs help (Stage 5 S4's brief).
      if (e.status === 'completed') return completion(ctx, e.summary)
      if (e.status === 'stopped') {
        if (e.reason === 'worker_restart') return failed('lost')
        return { kind: 'stopped', by: ctx.orchestratorStopped ? 'orchestrator' : 'user' }
      }
      if (safeguardBlockOf(e.summary) || safeguardBlockOf(e.reason)) return safetyStop(e.summary, e.reason)
      return looksLikeUsageLimit(e.summary) ? usageEnd(e.summary, ctx) : failed('error')
    case 'orchestratorDied':
      return looksLikeUsageLimit(e.error) ? usageEnd(e.error, ctx) : failed('crash')
    case 'appRestart':
      return failed('lost')
    case 'handoverUnfinished':
      return failed('unfinished_handover')
  }
}

// The orchestrator's reply to a handover (or a try) says the job needs no fresh worker:
// it finished the rest itself, or someone already carried it on ("I'll finish it myself",
// "I already finished that job myself", "I'm not starting this job again", "Already carried on: …").
// Only its opening matters (a long reply can mention "already" about anything).
const ALREADY_DONE = [
  /^\W*already carried on\b/i,
  /\b(?:not|won't|will not|didn't|did not|no need to)\s+(?:be\s+)?(?:start|starting|restart|restarting|re-start|pick(?:ing)?\s+(?:it|this)\s+(?:back\s+)?up)\b[^.\n]{0,60}\bagain\b/i,
  /\b(?:not|won't|didn't|did not)\s+(?:start|starting|restart|restarting)\s+(?:it|this|that|the)\b[^.\n]{0,60}\b(?:because|since|as)\b[^.\n]{0,80}\balready\b/i,
  /\balready\s+(?:finished|completed|carried|took|taken|picked|handled|done)\b/i,
  /\b(?:i['’]ll|i will|i['’]m going to|i['’]m|let me)\s+(?:finish|finishing|do|doing|complete|completing|wrap|wrapping)\s+(?:it|this|that|the rest|the remaining|the last|them)\b[^.\n]{0,40}\bmyself\b/i
]
export const saysAlreadyDone = (reply: string | null | undefined): boolean => {
  const head = String(reply ?? '').slice(0, 400)
  return !/^\s*API Error/i.test(head) && ALREADY_DONE.some((re) => re.test(head))
}

// The orchestrator's transcript (JSONL text): did any reply right after a handover or a try
// for this worker say the job needed no fresh worker? (start-up repair of older threads)
export function saidAlreadyDoneFor(transcriptText: string, agentId: string): boolean {
  const mark = `The worker ${agentId} (`
  let inReply = false
  for (const line of transcriptText.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const c = e?.message?.content
    if (e?.type === 'user') {
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n') : ''
      // A tool result, or a note Claude Code adds itself (e.g. a safety classifier's): the same turn goes on.
      if (!text.trim() || e.isMeta) continue
      inReply = text.includes(mark) && /\[(?:VibeDeck|Evani\.App): (?:a long job handed over|picking a job back up)\]/.test(text) // the old name in older threads
      continue
    }
    if (!inReply || !Array.isArray(c)) continue
    for (const b of c) if (b?.type === 'text' && saysAlreadyDone(String(b.text ?? ''))) return true
  }
  return false
}

// ---- What the orchestrator is told ----

export const RESUME_LABEL = '[Evani.App: picking a job back up]'

// The few words the worker itself gets.
export const carryOnText = (reason: string): string =>
  `You were interrupted (${reason}). Carry on from where you left off; don't redo finished steps; report as originally asked. First reconcile saved milestones against actual results and receipts. A stale plan may be corrected from evidence without repeating work. Never blindly repeat a paid, publish, deployment or installation action; inspect its existing operation status first. A denied permission or a real human prerequisite must remain held; ask through the existing permission/question flow.`

export function incompleteTaskKey(run: AgentRun): string {
  const r = run.submittedRequest
  return createHash('sha256').update(JSON.stringify(r ? [r.projectId, r.owner, r.submissionId] : ['unbound', run.id])).digest('hex')
}

const STOPPED_ON_PURPOSE_NOTE = "If you or the user stopped or replaced this job on purpose, don't pick it up: just say so in one line."

// Stage 5 S1: what the worker gets when what it waited for has arrived ("Resumed: usage is back"). Never "interrupted",
// a try count or a failure: it waited, and now it carries on.
export const afterWaitText = (words: string): string =>
  `${words.replace(/[.\s]+$/, '')}. Carry on from where you were waiting; don't redo finished steps; report as originally asked. First check that what you waited for is really there. Never blindly repeat a paid, publish, deployment or installation action; inspect its existing operation status first.`
// Resume the same worker (or a fresh one from `continuation`) after its wait ended.
export function afterWaitMessage(o: { agentId: string; worker: string; task: string; words: string; continuation: string | null }): string {
  const head = `${RESUME_LABEL} The worker ${o.agentId} ("${attr(o.task)}", ${o.worker}) was waiting, and what it waited for has arrived (${o.words.replace(/[.\s]+$/, '').toLowerCase()}). Evani.App is carrying it on.`
  if (!o.continuation) return `${head} Resume it now with SendMessage to ${o.agentId}, with exactly this message: "${afterWaitText(o.words)}" Then handle its report as usual. ${STOPPED_ON_PURPOSE_NOTE}`
  return (
    `${head} It can't be picked up with its own memory, so don't use SendMessage for it. Start a fresh worker with the Agent tool instead: ` +
    `subagent_type "${o.worker}", description "${attr(o.task)}", and the text inside the <continue> tags below, word for word, as its prompt. ` +
    `Then handle its report as usual. ${STOPPED_ON_PURPOSE_NOTE}\n` +
    carryOnBlock({ worker: o.worker, task: o.task, previousId: o.agentId }, `${afterWaitText(o.words)}\n\n${o.continuation}`)
  )
}
export const afterWaitShown = (task: string, words: string): string => `${words.replace(/[.\s]+$/, '')}: carrying “${task.replace(/\s+/g, ' ').trim()}” on.`

// Resume the same worker (its session and context), or, when it can't be resumed, a fresh one from `continuation`.
export function resumeMessage(o: { agentId: string; worker: string; task: string; reason: string; tryNo: number; continuation: string | null; of?: number }): string {
  const head = `${RESUME_LABEL} The worker ${o.agentId} ("${attr(o.task)}", ${o.worker}) was interrupted (${o.reason}) before it finished. Evani.App is picking it back up (try ${o.tryNo} of ${o.of ?? MAX_TRIES}).`
  if (!o.continuation) {
    return (
      `${head} Resume it now with SendMessage to ${o.agentId}, with exactly this message: "${carryOnText(o.reason)}" ` +
      `Then handle its report as usual. ${STOPPED_ON_PURPOSE_NOTE}`
    )
  }
  return (
    `${head} It can't be picked up with its own memory, so don't use SendMessage for it. Start a fresh worker with the Agent tool instead: ` +
    `subagent_type "${o.worker}", description "${attr(o.task)}", and the text inside the <continue> tags below, word for word, as its prompt. ` +
    `Then handle its report as usual. ${STOPPED_ON_PURPOSE_NOTE}\n` +
    carryOnBlock({ worker: o.worker, task: o.task, previousId: o.agentId }, `${carryOnText(o.reason)}\n\n${o.continuation}`)
  )
}

// A handover whose fresh worker never started: started again from its handoff, as the handover does it.
// `byRef` (ORCH-31): Evani.App keeps the brief, so the orchestrator starts it with the one reference line instead.
export function handoverAgainMessage(o: { agentId: string; worker: string; task: string; prompt: string; tryNo: number; byRef?: boolean }): string {
  const head =
    `${RESUME_LABEL} The worker ${o.agentId} ("${attr(o.task)}", ${o.worker}) handed over to a fresh worker earlier, but no fresh worker carried it on, ` +
    `so its job is unfinished. Evani.App is picking it back up (try ${o.tryNo} of ${MAX_TRIES}). ` +
    `If you already carried this job on with another worker, or finished it yourself, don't start it again: just say so in one line that starts with "Already carried on:". `
  if (o.byRef)
    return (
      head +
      `Otherwise start the fresh worker now: call the Agent tool with subagent_type "${o.worker}", description "${attr(o.task)}", and as its prompt just this line:\n` +
      `${carryOnRefLine(o.agentId)}\n` +
      'Evani.App writes its full brief from the stored note and the original task, word for word. ' +
      `The full note: get_thread with id "${o.agentId}" and part "handover". Don't SendMessage the old worker. Then carry on as usual.`
    )
  return (
    head +
    `Otherwise start the fresh worker now: call the Agent tool with subagent_type "${o.worker}", description "${attr(o.task)}", ` +
    "and the text inside the <continue> tags below, word for word, as its prompt. Don't SendMessage the old worker. Then carry on as usual.\n" +
    carryOnBlock({ worker: o.worker, task: o.task, previousId: o.agentId }, withLink(o.prompt, o.agentId))
  )
}

// A brief that carries a thread on names the run before it, so the link holds even when the task is renamed.
export const withLink = (brief: string, previousId: string): string => (brief.includes(threadLinkLine(previousId)) ? brief : `${brief.trimEnd()}\n\n${threadLinkLine(previousId)}`)

export const resumeShown = (task: string, tryNo: number, of = MAX_TRIES): string => `Picking “${task.replace(/\s+/g, ' ').trim()}” back up (try ${tryNo} of ${of}).`

// ---- The runner ----

export interface ResumeDeps {
  runs?(projectId: string): readonly AgentRun[]
  setRecovery?(projectId: string, runId: string, recovery: NonNullable<AgentRun['incompleteRecovery']>): void
  recoveryUsed?(projectId: string, run: AgentRun): boolean
  claimRecovery?(projectId: string, run: AgentRun): boolean
  recoveryHold?(projectId: string, run: AgentRun): string | null
  // It ended moments ago and its own session is still closing (its account claim not released yet), so
  // whether its execution end is confirmed isn't known yet (claudePlacement.ts claudeContinuationState).
  // Its end is looked at again shortly instead of being decided on that passing state. Unset: never.
  closing?(projectId: string, run: AgentRun): boolean
  // Its hand-in is recorded by the tab that seats it (an Evani.commons Workshop round built and recorded, commonsFlow.ts):
  // with every step of its plan ticked, a later drop of its connection ends it as finished. Unset: never.
  handedIn?(projectId: string, run: AgentRun): boolean
  now(): number
  run(projectId: string, runId: string): AgentRun | undefined
  // Store how it ended (undefined: a plain finish). Failed or stopped also ends the run (endedAt).
  setEnd(projectId: string, runId: string, end: WorkerEnd | undefined): void
  // Can the project's account take work right now? (the account policy's "usable" signal)
  usable(projectId: string, run?: AgentRun): boolean
  // When it will (its account's known reset; a bundle-placed run: the bundle's first), for one wake-up and its row's
  // "resets about …"; undefined: not known.
  usableAt?(projectId: string, run?: AgentRun): number | undefined
  // Which limit a usage wait waits for, in plain words, and the bundle account with room again first (its row's words):
  // { waitFor: 'the Fable weekly limit', resetsOn: 'Account 3', at }. `at`: when that account has room (to check resetsOn
  // belongs to the wait's own time). Undefined: not known (the row says "usage").
  usageWait?(projectId: string, run: AgentRun): { waitFor?: string; resetsOn?: string; at?: number } | undefined
  // Can another account in the Claude bundle take this saved run now (placement on fresh readings, safe checkpoint)?
  bundleReady?(projectId: string, run: AgentRun): boolean
  // Is its orchestrator mid-turn (a sent try may simply be waiting its turn)?
  busy?(projectId: string): boolean
  // Before a try: can the worker be resumed with its memory? (clears Evani.App-side stop markers) Else a continuation brief.
  prepare(projectId: string, run: AgentRun): { continuation: string | null }
  // An unfinished handover's brief for the fresh worker (stored, or rebuilt from its transcript), and
  // its worker when that isn't the run's own (a worker switch); null: none.
  handoff(projectId: string, run: AgentRun): { prompt: string; worker?: string } | null
  // Can Evani.App build this run's carry-on brief itself (ORCH-31, carryOnRef.ts)? Then a try names it by reference.
  carryOnByRef?(projectId: string, run: AgentRun): boolean
  // Does a later worker already carry this run on (linked, or found and linked now)? Then no try is sent.
  carried?(projectId: string, run: AgentRun): boolean
  // Record that a handed-over run's job was finished without a fresh worker (AgentRun.finishedElsewhere).
  markFinished?(projectId: string, runId: string, f: FinishedElsewhere): void
  // The orchestrator said "Already carried on" (or the like): link the worker it started for this
  // run, if there is one (carrierAfterSaidDone). true: linked, so it isn't "finished it itself".
  adoptCarrier?(projectId: string, run: AgentRun, replies: readonly string[]): boolean
  // Automatic tries for a handover no linked worker carried on. Off unless this says yes: the
  // orchestrator usually carries a handover on with a brief of its own that Evani.App can't
  // always match, so a resend only nags it (and could start the job twice). Off: a delivered
  // handover counts as handed on; only Try again (you) sends it again.
  handoverTries?(): boolean
  // Pick up a worker Claude's safety check stopped (Settings: on unless off; src/shared/safeguardRetry.ts):
  // up to three times, each with a fresh worker and the same task. Unset: on.
  safetyRetry?(): boolean
  // The worker (and the model it runs on) for safety try `tryNo` (safeguardRetry.ts safetyWorkerFor):
  // the same one, then Opus at the same effort, then the next model that's on. null: no try left
  // for it (no other model on, or a "reasoning_extraction" stop). Unset: always the run's own worker.
  safetyWorker?(projectId: string, run: AgentRun, o: { tryNo: number; tried: readonly string[]; category?: string }): { worker: string; model?: string } | null
  send(projectId: string, text: string, shown: string, run?: AgentRun): Promise<void>
  schedule(at: number, fn: () => void): () => void
  gaveUp?(projectId: string, run: AgentRun, quiet: boolean): void // it needs you now ("Couldn't finish"); quiet: an old leftover, no notification
  settled?(projectId: string, runId: string): void // no longer needs you
  // Before an unfinished thread is shown to you, the orchestrator is asked to check it
  // (ORCHESTRATOR_TRIES over the whole thread, src/shared/threadHelp.ts). Unset: never asked.
  // Why Evani.App may not message the orchestrator about it by itself (null: it may).
  consultHold?(projectId: string, run: AgentRun): string | null
  consult?(projectId: string, text: string, shown: string, run: AgentRun): Promise<void>
  noteAsk?(projectId: string, runId: string, asks: number): void // AgentRun.orchestratorAsks
  tickPlan?(projectId: string, runId: string): void // its plain open steps ticked off (workerEnd.ts tickedPlan)
  humanHeld?(projectId: string, run: AgentRun): boolean // a permission or question only you can answer holds it
  // Dependency waits (src/shared/dependencyWait.ts). The other work this ended run only waits
  // for (`held`: its recoveryHold, null: none), or null when it has no such wait. Unset: never waits.
  waitFor?(projectId: string, run: AgentRun, end: WorkerEnd | undefined, held: string | null): WaitingFor | null
  setWaitingFor?(projectId: string, runId: string, w: WaitingFor | undefined): void // AgentRun.waitingFor
  // An active-task wait whose task's work all finished: make this thread's task the active one
  // (false: not now, e.g. the orchestrator is mid-turn; it stays waiting).
  takeTurn?(projectId: string, run: AgentRun): boolean
  liftStep?(projectId: string, runId: string): void // its blocked steps back to active (a lifted step wait)
  // Stage 5 S1 (jobs.waits on): the recorded wait that holds this run (src/shared/jobWaits.ts heldWait), in its own
  // words ("Waiting for you · …"), or null. While it holds, an ended run is held: no tries, no orchestrator asks, no
  // "couldn't finish" (THREADS-067, THREADS-070, DELIVERY-027). Unset: never (today's path).
  heldWait?(projectId: string, run: AgentRun): string | null
  // Stage 5 S1: jobs.waits is on (waits read as waits everywhere, and their ends say "Resumed after …").
  waitsOn?(): boolean
  // Stage 5 S4 (jobs.resume on): Evani.App's resume engine carries each try out itself (send goes to it), so the
  // orchestrator is asked at most this many times over a thread (the design's "the orchestrator once"), and the owner's
  // answer to the orchestrator's card is carried on by the engine (never left for the orchestrator to remember).
  consultLimit?(): number | undefined
  engineCarriesAnswers?(): boolean
  // Stage 5 S4: a finished helper's leftover cards for outward steps (publish, post, mail, a permission …) whose job is
  // done: settled as superseded, never answered for it and never raised again (the Sugarpeak Rally case, 2026-10-28).
  releaseCards?(projectId: string, run: AgentRun): void
  log?(line: string): void
}

const key = (projectId: string, runId: string) => `${projectId}\n${runId}`
export const RESET_GRACE_MS = 60_000 // after a limit's stated reset, before its worker's try
export const CLOSING_RECHECK_MS = 5_000 // its session still closing: when its end is looked at again
// After its end: how long a still-closing session may hold the decision. A minute was too short: a fable-xhigh author that
// handed over at full memory (2026-12-07, Evani.commons column 150) took about two and a half minutes to close and save its
// checkpoint, so its hand-over was decided in that moment as "no confirmed execution end" for good and no fresh worker took
// it. While its own session really is still closing it is waited out, up to this long; after that the hold stands as before.
export const CLOSING_GRACE_MS = 10 * 60_000
export const CLOSING_RECHECK_LATE_MS = 30_000 // still closing after its first minute: looked at again this often
// A drop after its work was done (2026-12-07, columns 234 and 236: "Reconnecting... waiting for network" after the hand-in
// was recorded and every step ticked): these ends are finished, never failed.
const DROP_FAILURES: ReadonlySet<string> = new Set(['error', 'lost', 'crash', 'incomplete', 'blocked'])

export function createResumeRunner(d: ResumeDeps) {
  const timers = new Map<string, () => void>()
  // Handovers sent to an orchestrator, waiting for their fresh worker: whether a turn began since. `noticed`: its notice
  // was really read (shared/handoverNotice.ts); until then no turn counts for it, and it is never "handed on".
  const pendingHandovers = new Map<string, { projectId: string; runId: string; at: number; turnSeen: boolean; noticed: boolean }>()
  // Tries sent to an orchestrator, until a turn after them ends (its reply may say the job is already done).
  const pendingTries = new Map<string, { projectId: string; runId: string; turnSeen: boolean }>()
  const unpend = (projectId: string, runId: string) => {
    pendingHandovers.delete(key(projectId, runId))
    pendingTries.delete(key(projectId, runId))
  }

  const clearTimer = (projectId: string, runId: string) => {
    timers.get(key(projectId, runId))?.()
    timers.delete(key(projectId, runId))
  }
  const wakeAt = (projectId: string, runId: string, at: number) => {
    clearTimer(projectId, runId)
    timers.set(key(projectId, runId), d.schedule(at, () => {
      timers.delete(key(projectId, runId))
      wake(projectId, runId)
    }))
  }

  // Every blocked end is saved with its reason: one the caller didn't name gets a best guess from its text.
  const write = (projectId: string, runId: string, end: WorkerEnd | undefined) =>
    d.setEnd(projectId, runId, end && end.failure === 'blocked' && !end.blocked ? { ...end, blocked: blockedFromHold(end.reason) } : end)
  const label = (run: AgentRun) => `${run.task} (${run.id})`
  // An "incomplete" end (only steps left open) of a run that sent its final report, held only by its own pick-up.
  const finishedPickUpHold = (run: AgentRun, end: WorkerEnd, held: string): boolean =>
    end.failure === 'incomplete' && PICK_UP_HOLDS.has(blockedFromHold(held).kind) && looksLikeClosingReport(run.summary)
  // Automatic handover tries (off unless turned on): see ResumeDeps.handoverTries.
  const autoHandover = () => !!d.handoverTries?.()
  const handover = (end: WorkerEnd | undefined) => end?.kind === 'failed' && end.failure === 'unfinished_handover'
  const undelivered = (end: WorkerEnd | undefined) => !!end?.reason?.startsWith(UNDELIVERED_HANDOVER_WHY)
  const safety = (end: WorkerEnd | undefined) => end?.kind === 'failed' && end.failure === 'safety'
  // The tries a failure gets: a safety-check stop three (a "reasoning_extraction" one only the
  // first: a clean context, no model change), and none when it's turned off.
  const safetyTries = (end: WorkerEnd) => (d.safetyRetry?.() === false ? 0 : end.category && CONTEXT_ONLY_CATEGORIES.includes(end.category) ? 1 : SAFETY_TRIES)
  // A usage end whose limit message named a reset that hasn't come yet, unless another account in
  // the Claude bundle can take it now on fresh readings (bundleReady): then it moves instead of waiting.
  const beforeReset = (end: WorkerEnd, projectId?: string, run?: AgentRun) => end.failure === 'usage' && !!end.until && end.until > d.now()
    && !(projectId && run && d.bundleReady?.(projectId, run))
  // A usage end with no room yet is a usage wait first, whatever holds it only by the order of tasks ("a different task
  // is active"): no needs-help ask, no card while it waits. That hold is looked at again once usage is back (attempt), so
  // it never stands in for the usage wait, and "waiting for usage" and "needs help" are never both said of one thread.
  const usageFirst = (projectId: string, run: AgentRun, end: WorkerEnd, held: string | null | undefined): boolean =>
    end.failure === 'usage' && held === ACTIVE_TASK_HOLD && (beforeReset(end, projectId, run) || !d.usable(projectId, run))
  const triesFor = (end: WorkerEnd) => end.failure === 'blocked' ? 0 : end.failure === 'incomplete' ? 1 : (safety(end) ? safetyTries(end) : MAX_TRIES)
  const recoveryUsed = (projectId: string, run: AgentRun) => {
    try { return !!d.recoveryUsed?.(projectId, run) || (d.runs?.(projectId) ?? [run]).some(r => r.incompleteRecovery?.taskKey === incompleteTaskKey(run) && r.incompleteRecovery.attempts >= 1) }
    catch { return true } // Corrupt/unreadable authority never grants another try.
  }

  // The orchestrator's asks over the whole thread (this run and the ones it carries on).
  const threadAsks = (projectId: string, run: AgentRun): number => {
    let n = 0
    const seen = new Set<string>()
    for (let r: AgentRun | undefined = run; r && !seen.has(r.id) && seen.size < 50; r = r.continues ? d.run(projectId, r.continues) : undefined) {
      seen.add(r.id)
      n += r.orchestratorAsks ?? 0
    }
    return n
  }
  // Asks per project in the last hour: a safety cap, so nothing can flood the orchestrator.
  const consultTimes = new Map<string, number[]>()
  const CONSULTS_PER_HOUR = 6
  const recentConsults = (projectId: string) => (consultTimes.get(projectId) ?? []).filter(t => t > d.now() - 3600_000)

  // ---- Dependency waits (src/shared/dependencyWait.ts) ----
  const waitingNow = (projectId: string, run: AgentRun): boolean => {
    if (!d.runs) return false
    try { return createWaitIndex(d.runs(projectId)).waitOf(d.run(projectId, run.id) ?? run) !== null } catch { return false }
  }
  const waitFor = (projectId: string, run: AgentRun, end: WorkerEnd | undefined, held: string | null): WaitingFor | null => {
    if (!d.waitFor || !d.setWaitingFor) return null
    try { return d.waitFor(projectId, run, end, held) } catch { return null }
  }
  // Hold it until the work it waits for finishes: no tries, no asks, no card (waitsChanged lifts it).
  function hold(projectId: string, run: AgentRun, end: WorkerEnd, w: WaitingFor): void {
    clearTimer(projectId, run.id)
    unpend(projectId, run.id)
    const next: WorkerEnd = { ...unasked(end), phase: 'waiting' }
    delete next.nextAt
    write(projectId, run.id, next)
    d.setWaitingFor!(projectId, run.id, w)
    d.log?.(`${label(run)}: waiting for other work to finish (${w.ids.join(', ') || w.job || 'unknown'})`)
    d.settled?.(projectId, run.id)
  }
  // Its recovery is held: waiting when it only waits for other work, else it needs you.
  function holdOrGiveUp(projectId: string, run: AgentRun, end: WorkerEnd, held: string): void {
    const w = waitFor(projectId, run, end, held)
    if (w) return hold(projectId, run, end, w)
    if (finishedPickUpHold(run, end, held)) return giveUp(projectId, run, end)
    giveUp(projectId, run, { ...end, failure: 'blocked', reason: held, blocked: blockedFromHold(held) })
  }
  const clearWait = (projectId: string, run: AgentRun | undefined) => {
    if (run?.waitingFor) d.setWaitingFor?.(projectId, run.id, undefined)
  }
  // ---- Stage 5 S1: a recorded wait holds it (the wait desk, src/main/jobWaitsCore.ts) ----
  const recordedHold = (projectId: string, run: AgentRun): string | null => {
    try { return d.heldWait?.(projectId, d.run(projectId, run.id) ?? run) ?? null } catch { return null }
  }
  // Held while it waits: no tries, no asks, no card; the wait's end carries it on (waitEnded).
  function holdForWait(projectId: string, run: AgentRun, end: WorkerEnd, words: string): void {
    clearTimer(projectId, run.id)
    unpend(projectId, run.id)
    const next: WorkerEnd = { ...unasked(end), phase: 'waiting', heldFor: words }
    delete next.nextAt
    delete next.afterWait
    write(projectId, run.id, next)
    d.log?.(`${label(run)}: ${words}; it carries on by itself when that arrives`)
    d.settled?.(projectId, run.id)
  }
  // What it waited for arrived: Evani.App carries it on itself (the same worker's session, or a fresh worker for the
  // same thread), "Resumed after …", with no try counted. If it can't be sent, today's path decides (a real problem).
  async function carryOnAfterWait(projectId: string, run: AgentRun, end: WorkerEnd, words: string): Promise<void> {
    if (d.carried?.(projectId, run)) return carriedElsewhere(projectId, run)
    const held = d.recoveryHold?.(projectId, run) ?? null
    if (held) return holdOrGiveUp(projectId, run, { ...end, phase: undefined, heldFor: undefined }, held)
    const { continuation } = d.prepare(projectId, run)
    const nextAt = d.now() + START_WAIT_MS
    const next: WorkerEnd = { ...unasked(end), phase: 'resuming', afterWait: words, nextAt, sentAt: d.now() }
    delete next.heldFor
    write(projectId, run.id, next)
    wakeAt(projectId, run.id, nextAt)
    pendingTries.set(key(projectId, run.id), { projectId, runId: run.id, turnSeen: false })
    d.log?.(`${label(run)}: ${words}; carrying it on`)
    try {
      await d.send(projectId, afterWaitMessage({ agentId: run.id, worker: run.worker, task: run.task, words, continuation: continuation ? withLink(continuation, run.id) : null }), afterWaitShown(run.task, words), run)
    } catch (e) {
      d.log?.(`${label(run)}: couldn't carry it on after its wait: ${(e as Error).message}`)
      const now = d.run(projectId, run.id)
      if (now?.end?.phase === 'resuming' && now.end.afterWait) {
        const back: WorkerEnd = { ...now.end }
        delete back.afterWait
        plan(projectId, now, back)
      }
    }
  }
  const blockedStep = (r: AgentRun) => !!r.plan?.milestones?.some((m) => m.state === 'blocked')
  const sameWait = (a: WaitingFor, b: WaitingFor) => a.by === b.by && a.job === b.job && a.ids.length === b.ids.length && a.ids.every((id) => b.ids.includes(id))

  function canConsult(projectId: string, run: AgentRun, end: WorkerEnd, quiet: boolean): boolean {
    if (!d.consult || !d.consultHold || quiet) return false
    if (end.failure !== 'incomplete' && end.failure !== 'blocked') return false
    // It only waits for other work: nothing to ask about (Waiting, never Needs help).
    if (waitingNow(projectId, run)) return false
    // The Needs help desk is already on it (a blocked step goes there at once: threadRecoveryCore.ts
    // stepBlocked): one count of at most two tries, never a second ask on top.
    const rec = (d.run(projectId, run.id) ?? run).recovery
    if (rec && (rec.state === 'waiting' || rec.state === 'trying' || rec.state === 'escalated')) return false
    if ((end.tries ?? 0) > 0 || recoveryUsed(projectId, run)) return false // its one automatic pass is used
    if (threadAsks(projectId, run) >= (d.consultLimit?.() ?? ORCHESTRATOR_TRIES)) return false
    if (recentConsults(projectId).length >= CONSULTS_PER_HOUR) return false
    try { return !d.consultHold(projectId, run) } catch { return false }
  }
  // Ask the orchestrator to check an unfinished thread (it can tick a done plan off by saying
  // "Already done:", carry the missing step on, or ask you). False: it couldn't be asked.
  function consult(projectId: string, run: AgentRun, end: WorkerEnd): boolean {
    if (!canConsult(projectId, run, end, false)) return false
    const attemptNo = threadAsks(projectId, run) + 1
    const nextAt = d.now() + START_WAIT_MS
    consultTimes.set(projectId, [...recentConsults(projectId), d.now()])
    write(projectId, run.id, { ...end, phase: 'resuming', asking: true, nextAt, sentAt: d.now() })
    d.noteAsk?.(projectId, run.id, (run.orchestratorAsks ?? 0) + 1)
    pendingTries.set(key(projectId, run.id), { projectId, runId: run.id, turnSeen: false })
    wakeAt(projectId, run.id, nextAt)
    d.log?.(`${label(run)}: asking the orchestrator to check it (attempt ${attemptNo} of ${ORCHESTRATOR_TRIES}): ${end.reason}`)
    const text = orchestratorConsultMessage({ agentId: run.id, worker: run.worker, task: run.task, reason: end.reason, open: unfinishedPlan(run.plan), report: run.summary, attempt: attemptNo })
    const shown = `Checking on “${run.task.replace(/\s+/g, ' ').trim()}”: it ended before its plan was finished.`
    d.consult!(projectId, text, shown, d.run(projectId, run.id) ?? run).catch((e) => {
      d.log?.(`${label(run)}: couldn't ask the orchestrator: ${(e as Error)?.message ?? e}`)
      const now = d.run(projectId, run.id)
      if (now?.end?.phase === 'resuming' && now.end.asking) giveUp(projectId, now, unasked(now.end), false, false)
    })
    return true
  }
  // A permission or question only you can answer holds it (never ticked off or asked about for you).
  const heldByHuman = (projectId: string, run: AgentRun): boolean => {
    if (/^(?:Waiting for the existing|Permission was declined)/.test(run.end?.reason ?? '')) return true
    try { return !!d.humanHeld?.(projectId, run) } catch { return true }
  }
  const unasked = (end: WorkerEnd): WorkerEnd => {
    const next = { ...end }
    delete next.asking
    return next
  }
  // It sent its final report (or the orchestrator says the work is done): its plain open steps
  // are ticked off and it is finished, not failed.
  function finishTicked(projectId: string, runId: string): void {
    clearTimer(projectId, runId)
    unpend(projectId, runId)
    d.tickPlan?.(projectId, runId)
    d.log?.(`${runId}: its work is done; its plan is ticked off`)
    // Only an end it had needs settling (a plain finish keeps its "ready to check" card).
    if (!d.run(projectId, runId)?.end) return
    write(projectId, runId, undefined)
    d.settled?.(projectId, runId)
  }

  // Its plan's steps are all done (ticked off with evidence, also after it ended) while an old "unfinished" or "blocked"
  // end still holds it: nothing is left to pick up, so the pick-up is released at once and its leftover outward cards
  // are settled as superseded (the 2026-10-28 case: three publishes confirmed, every step done, yet "picking it back up,
  // try 1 of 3" behind a leftover "Publish a new version of Sugarpeak Rally?" card, and every thread tool refused it).
  function releaseDone(projectId: string, run: AgentRun, end: WorkerEnd | undefined = run.end): boolean {
    if (!run.endedAt || end?.kind !== 'failed' || (end.failure !== 'incomplete' && end.failure !== 'blocked')) return false
    if (!run.plan?.milestones?.length || unfinishedPlan(run.plan).length) return false
    try { d.releaseCards?.(projectId, run) } catch { /* the cards are settled on their next look */ }
    d.log?.(`${label(run)}: every step of its plan is done; nothing to pick up`)
    if (!run.end) { clearTimer(projectId, run.id); unpend(projectId, run.id); return true }
    finishTicked(projectId, run.id)
    return true
  }

  // Its connection dropped (or its pick-up was held) after its work was done: every step of its plan ticked, and its hand-in
  // recorded by its tab or its final report sent. Finished, not failed: nothing to pick up, no help card.
  function doneBeforeDrop(projectId: string, run: AgentRun, end: WorkerEnd | undefined): boolean {
    if (!run.endedAt || end?.kind !== 'failed' || !DROP_FAILURES.has(end.failure ?? '')) return false
    if (!run.plan?.milestones?.length || unfinishedPlan(run.plan).length) return false
    let handedIn = false
    try { handedIn = !!d.handedIn?.(projectId, run) } catch { handedIn = false }
    if (!handedIn && !looksLikeClosingReport(run.summary)) return false
    d.log?.(`${label(run)}: its work was done before its connection dropped (${end.failure}); finished`)
    return true
  }

  function giveUp(projectId: string, run: AgentRun, end: WorkerEnd, quiet = false, ask = true): void {
    clearTimer(projectId, run.id)
    // The orchestrator first: you are asked only when its attempts are used or it may not be asked.
    if (ask && consult(projectId, run, unasked(end))) return
    const next: WorkerEnd = { ...unasked(end), phase: 'gaveUp' }
    delete next.nextAt
    write(projectId, run.id, next)
    d.log?.(`${label(run)}: couldn't finish after ${end.tries ?? 0} tries (${end.reason})`)
    const fresh = d.run(projectId, run.id)
    if (fresh) d.gaveUp?.(projectId, fresh, quiet)
  }

  // A later worker carries it on (linked after the fact): not failed, nothing more to try.
  function carriedElsewhere(projectId: string, run: AgentRun): void {
    clearTimer(projectId, run.id)
    unpend(projectId, run.id)
    if (!run.end || run.end.kind !== 'failed') return
    write(projectId, run.id, undefined)
    d.log?.(`${label(run)}: a later worker carries it on; no try needed`)
    d.settled?.(projectId, run.id)
  }

  // It handed over and the job was finished without a fresh worker (the orchestrator said it
  // did the rest itself, or its work is committed): finished, not failed, nothing to try.
  function finishedElsewhere(projectId: string, run: AgentRun, by: FinishedElsewhere['by']): void {
    if (run.end?.failure === 'incomplete' && unfinishedPlan(run.plan).length) return giveUp(projectId, run, run.end)
    clearTimer(projectId, run.id)
    unpend(projectId, run.id)
    if (run.end?.kind === 'stopped') return
    if (run.end) write(projectId, run.id, undefined)
    d.markFinished?.(projectId, run.id, { by, at: d.now(), why: FINISHED_ELSEWHERE_WHY[by] })
    d.log?.(`${label(run)}: ${FINISHED_ELSEWHERE_WHY[by]}`)
    d.settled?.(projectId, run.id)
  }

  // Its session is still closing: its end is planned again shortly, from the run as it is then (an end
  // planned in that moment read "no confirmed execution end" and gave up for good, 3 s before the end was
  // confirmed: the material viewer, 2026-10-23). Bounded by `closing` itself (a short grace after the
  // end); after that the hold stands as it is: never an automatic replay of an unconfirmed end.
  function closingRecheck(projectId: string, run: AgentRun, end: WorkerEnd): boolean {
    let closing = false
    try { closing = !!d.closing?.(projectId, run) } catch { closing = false }
    if (!closing) return false
    clearTimer(projectId, run.id)
    const since = d.now() - (run.endedAt ?? d.now())
    timers.set(key(projectId, run.id), d.schedule(d.now() + (since < 60_000 ? CLOSING_RECHECK_MS : CLOSING_RECHECK_LATE_MS), () => {
      timers.delete(key(projectId, run.id))
      const cur = d.run(projectId, run.id)
      // Working again, stopped, or settled by something else meanwhile: nothing left to decide here.
      if (!cur?.endedAt || cur.end?.kind === 'stopped' || (cur.end && cur.end.at > end.at)) return
      plan(projectId, cur, end)
    }))
    d.log?.(`${label(run)}: its session is still closing; its end is looked at again shortly`)
    return true
  }

  // Wait for the next try (or for usage), or give up once the tries are used.
  function plan(projectId: string, run: AgentRun, end: WorkerEnd): void {
    if (closingRecheck(projectId, run, end)) return
    if (releaseDone(projectId, run, end)) return
    if (doneBeforeDrop(projectId, run, end)) return finishTicked(projectId, run.id)
    // Stage 5 S1: its session ended while a recorded wait held it: the task stays waiting (design 2.5).
    const waiting = recordedHold(projectId, run)
    if (waiting) return holdForWait(projectId, run, end, waiting)
    let held = d.recoveryHold ? d.recoveryHold(projectId, run) : null
    // Out of usage with no room yet: it waits for usage (below), and the order of tasks is looked at once usage is back.
    if (usageFirst(projectId, run, end, held)) held = null
    // It only waits for other work (another task is the active one, or a blocked step names
    // unfinished work): held under Waiting until that finishes.
    const w = waitFor(projectId, run, end, held)
    if (w) return hold(projectId, run, end, w)
    // It was waiting and the other task's work is all finished: its task takes its turn (once
    // the orchestrator's turn ends, if it is mid-turn), never a Needs help for that alone.
    if (held === ACTIVE_TASK_HOLD && end.phase === 'waiting' && d.setWaitingFor) {
      if (!d.takeTurn?.(projectId, run)) return hold(projectId, run, end, { by: 'active-task', ids: [], since: d.now() })
      held = d.recoveryHold ? d.recoveryHold(projectId, run) : null
    }
    // Finished with its final report and held only by its own pick-up (no verified task binding, another task active): there
    // is nothing to pick up, so it is never "blocked" for you; its open steps go to the orchestrator to confirm, as
    // "unfinished" (2026-10-30: carry-on helpers a305c4bffc0475c38, a934b3801358858c2 raised help for their binding).
    if (held && finishedPickUpHold(run, end, held)) return giveUp(projectId, run, end)
    if (held) return giveUp(projectId, run, { ...end, failure: 'blocked', reason: held, blocked: blockedFromHold(held) })
    if (end.failure === 'incomplete' && recoveryUsed(projectId, run)) return giveUp(projectId, run, end)
    if (end.failure === 'blocked') return giveUp(projectId, run, end)
    // No automatic handover tries: a delivered handover is handed on to the orchestrator
    // (never "Couldn't finish"); one that never reached it waits for you (Try again).
    if (!autoHandover() && handover(end)) return undelivered(end) ? giveUp(projectId, run, end) : finishedElsewhere(projectId, run, 'handedOn')
    const tries = end.tries ?? 0
    // A usage limit alone never makes it "Couldn't finish": it waits for its account's reset (the time
    // its limit message gave) or for an account with room, however many tries it already had.
    if (end.failure === 'usage' && (beforeReset(end, projectId, run) || !d.usable(projectId, run) || tries >= triesFor(end))) {
      const next: WorkerEnd = { ...end, phase: 'waitingUsage' }
      delete next.nextAt
      delete next.resetsAt
      delete next.waitFor
      delete next.resetsOn
      const at = beforeReset(end) ? end.until! + RESET_GRACE_MS : d.usableAt?.(projectId, run)
      // Its row says which limit and until when ("Waiting for the Fable weekly limit (resets Thu 26 Nov, 16:01)"), date
      // included when it isn't today; never a needs-help, and no try is used while it waits, however long that is.
      if (at && at > d.now()) next.resetsAt = at
      let words: ReturnType<NonNullable<ResumeDeps['usageWait']>>
      try { words = d.usageWait?.(projectId, run) } catch { words = undefined }
      if (words?.waitFor) next.waitFor = words.waitFor
      // The account that has room first, only when its time is the wait's own (within a few minutes of it).
      if (words?.resetsOn && next.resetsAt && words.at && Math.abs(words.at - next.resetsAt) <= 5 * 60_000) next.resetsOn = words.resetsOn
      write(projectId, run.id, next)
      if (at && at > d.now()) wakeAt(projectId, run.id, at)
      else clearTimer(projectId, run.id)
      return
    }
    if (tries >= triesFor(end)) return giveUp(projectId, run, end)
    const nextAt = d.now() + (safety(end) ? SAFETY_WAIT_MS : backoffFor(tries))
    write(projectId, run.id, { ...end, phase: 'scheduled', nextAt })
    wakeAt(projectId, run.id, nextAt)
  }

  // One try: the orchestrator is asked to pick it back up (byUser: you pressed Try again).
  async function attempt(projectId: string, runId: string, byUser = false): Promise<void> {
    const run = d.run(projectId, runId)
    const end = run?.end
    if (!run || end?.kind !== 'failed') return
    if (!run.endedAt) return // it's working again by itself
    if (releaseDone(projectId, run)) return
    if (doneBeforeDrop(projectId, run, end)) return finishTicked(projectId, runId)
    if (!byUser) {
      const held = d.recoveryHold?.(projectId, run)
      // Still out of usage: it keeps waiting for usage (plan), never a needs-help for the order of tasks meanwhile.
      if (held && !usageFirst(projectId, run, end, held)) return holdOrGiveUp(projectId, run, end, held)
    }
    if (end.failure === 'incomplete' && !unfinishedPlan(run.plan).length) {
      clearTimer(projectId, runId); write(projectId, runId, undefined); d.settled?.(projectId, runId); return
    }
    if (end.failure === 'incomplete' || end.failure === 'blocked') {
      const held = d.recoveryHold?.(projectId, run)
      if (held) return holdOrGiveUp(projectId, run, end, held)
      if (!byUser && (end.failure === 'blocked' || recoveryUsed(projectId, run))) return giveUp(projectId, run, end)
    }
    // A later worker already took it on (one the orchestrator briefed itself): nothing to send.
    if (d.carried?.(projectId, run)) return carriedElsewhere(projectId, run)
    // A handover is only sent again when you ask (unless automatic handover tries are on).
    if (!byUser && !autoHandover() && handover(end)) return plan(projectId, run, end)
    const tries = end.tries ?? 0
    // A usage end waits for its reset (or room) instead of using up its tries; your Try again goes now.
    if (end.failure === 'usage' && !byUser && (beforeReset(end, projectId, run) || !d.usable(projectId, run))) return plan(projectId, run, end)
    // Stage 5 S1 (jobs.waits on): usage is back for a run that only waited for it: carried on, "Resumed: usage is
    // back", never "try N of 3".
    if (end.failure === 'usage' && end.phase === 'waitingUsage' && !byUser && d.waitsOn?.()) return carryOnAfterWait(projectId, run, end, 'Resumed: usage is back')
    // Your Try again always gets its one try, even with the automatic safety-check try turned off.
    if (end.failure !== 'usage' && tries >= (byUser ? Math.max(1, triesFor(end)) : triesFor(end))) return giveUp(projectId, run, end)
    const tryNo = tries + 1
    let text: string
    let triedNow: string[] | undefined
    if (end.failure === 'unfinished_handover') {
      const h = d.handoff(projectId, run)
      if (!h) return giveUp(projectId, run, { ...end, reason: `${end.reason} (its handoff note is gone)` })
      let byRef = false
      try { byRef = !!d.carryOnByRef?.(projectId, run) } catch { byRef = false }
      text = handoverAgainMessage({ agentId: run.id, worker: h.worker || run.worker, task: run.task, prompt: h.prompt, tryNo, byRef })
    } else {
      const { continuation } = d.prepare(projectId, run)
      // A safety-check stop is never resumed in its own session: a fresh worker with the same task, or nothing.
      if (safety(end) && !continuation) return giveUp(projectId, run, end)
      // Its worker for this try: the same one, then Opus, then the next model that's on.
      let worker = run.worker
      if (safety(end) && d.safetyWorker) {
        let pick: { worker: string; model?: string } | null
        try { pick = d.safetyWorker(projectId, run, { tryNo, tried: end.tried ?? [], ...(end.category ? { category: end.category } : {}) }) }
        catch { pick = null }
        if (!pick) return giveUp(projectId, run, end)
        worker = pick.worker
        if (pick.model) triedNow = [...new Set([...(end.tried ?? []), pick.model])]
        d.log?.(`${label(run)}: safety try ${tryNo} on ${worker}${pick.model ? ` (${pick.model})` : ''}${end.category ? `, category ${end.category}` : ''}`)
      }
      text = resumeMessage({ agentId: run.id, worker, task: run.task, reason: end.reason, tryNo, continuation: continuation ? withLink(continuation, run.id) : null, of: Math.max(tryNo, triesFor(end)) })
    }
    const nextAt = d.now() + START_WAIT_MS
    if (end.failure === 'incomplete' || end.failure === 'blocked') {
      // Claim durable task authority first. The same synchronous critical
      // section also prevents two sibling workers claiming one automatic pass.
      try {
        const claimed = d.claimRecovery?.(projectId, run)
        if (claimed === false && !byUser) return giveUp(projectId, run, end)
      } catch {
        return giveUp(projectId, run, { ...end, failure: 'blocked', reason: 'Automatic recovery could not be saved safely. Nothing was dispatched; resume explicitly after the storage issue is resolved.', blocked: reasonOf('storage') })
      }
      const recovery = { taskKey: incompleteTaskKey(run), attempts: 1 }
      if (d.setRecovery) d.setRecovery(projectId, runId, recovery); else run.incompleteRecovery = recovery
    }
    write(projectId, runId, { ...end, tries: tryNo, phase: 'resuming', nextAt, sentAt: d.now(), ...(triedNow ? { tried: triedNow } : {}) })
    wakeAt(projectId, runId, nextAt)
    d.log?.(`${label(run)}: try ${tryNo} of ${MAX_TRIES} (${end.reason})`)
    pendingTries.set(key(projectId, runId), { projectId, runId, turnSeen: false })
    try {
      await d.send(projectId, text, resumeShown(run.task, tryNo, Math.max(tryNo, triesFor(end))), run)
    } catch (e) {
      d.log?.(`${label(run)}: couldn't send try ${tryNo}: ${(e as Error).message}`)
      const now = d.run(projectId, runId)
      if (now?.end?.phase === 'resuming') {
        // Not sent because its recovery is held now (another task became active): waiting, or you.
        let heldNow: string | null = null
        try { heldNow = d.recoveryHold?.(projectId, now) ?? null } catch { heldNow = null }
        if (heldNow && ['incomplete', 'blocked'].includes(now.end.failure ?? '')) holdOrGiveUp(projectId, now, now.end, heldNow)
        else if (['incomplete', 'blocked'].includes(now.end.failure ?? '')) giveUp(projectId, now, { ...now.end, failure: 'blocked', reason: `Recovery was not dispatched: ${(e as Error).message.slice(0, 400)}`, blocked: reasonOf('dispatch', { text: (e as Error).message.slice(0, 200) }) })
        else plan(projectId, now, now.end)
      }
    }
  }

  function wake(projectId: string, runId: string): void {
    const run = d.run(projectId, runId)
    const end = run?.end
    if (!run || end?.kind !== 'failed') return
    if (end.phase === 'scheduled' || end.phase === 'waitingUsage') return void attempt(projectId, runId)
    if (end.phase === 'resuming') {
      // The try didn't start it, but a worker the orchestrator briefed itself did.
      if (d.carried?.(projectId, run)) return carriedElsewhere(projectId, run)
      // The try didn't start it. Still waiting for a busy orchestrator: give it longer, but never past
      // RESUME_IN_FLIGHT_MS after it was sent (a busy orchestrator used to keep it "resuming" for
      // ever, and Archive refused it all that time).
      const deadline = resumeSentAt(end) + RESUME_IN_FLIGHT_MS
      if (d.busy?.(projectId) && d.now() < deadline) return wakeAt(projectId, runId, Math.min(d.now() + START_WAIT_MS, deadline))
      // The orchestrator was asked and nothing came of it: its next attempt, or you.
      if (end.asking) {
        pendingTries.delete(key(projectId, runId))
        return giveUp(projectId, run, unasked(end))
      }
      // Stage 5 S1: carried on after its wait, and nothing started it: today's path from here (no longer "resumed").
      if (end.afterWait) {
        const back: WorkerEnd = { ...end }
        delete back.afterWait
        return plan(projectId, run, back)
      }
      return plan(projectId, run, end)
    }
  }

  const runner = {
    // A run ended (classified). Completed clears any earlier failure; stopped is final; failed is picked back up.
    ended(projectId: string, runId: string, c: EndClass): void {
      const run = d.run(projectId, runId)
      if (!run || c.kind === 'none') return
      unpend(projectId, runId)
      if (c.kind === 'completed' || c.kind === 'stopped') clearWait(projectId, run)
      if (c.kind === 'completed') {
        // Its final report arrived with its plan unticked: ticked off, finished.
        if (c.tick) return finishTicked(projectId, runId)
        if (run.end) {
          clearTimer(projectId, runId)
          write(projectId, runId, undefined)
          d.settled?.(projectId, runId)
        }
        return
      }
      clearTimer(projectId, runId)
      if (c.kind === 'stopped') {
        // Claude Code reports every stopped task as stopped: Evani.App's own stop (a tab's takeover, a model switched off) was
        // noted first, and is never "You stopped it" (src/shared/stopBy.ts). Your Stop's note keeps it yours.
        const by = c.by === 'user' ? stoppedByFor(runId, 'user', d.now()) : c.by
        write(projectId, runId, { kind: 'stopped', by, reason: stopWhyOf(runId, by, d.now()) ?? stoppedWhy(by), at: d.now() })
        d.settled?.(projectId, runId)
        return
      }
      // A stopped run never comes back by itself.
      if (run.end?.kind === 'stopped' && !run.end.restored) return
      const tries = run.end?.kind === 'failed' ? (run.end.tries ?? 0) : 0
      // A safety stop keeps the models its earlier tries ran on (they move with the thread), and its category.
      const tried = c.failure === 'safety' && run.end?.kind === 'failed' && run.end.tried?.length ? { tried: run.end.tried } : {}
      plan(projectId, run, { kind: 'failed', failure: c.failure !== 'blocked' && recoveryUsed(projectId, run) ? 'incomplete' : c.failure, reason: c.reason, at: d.now(), tries, ...(c.failure === 'blocked' ? { blocked: c.blocked } : {}), ...(c.failure !== 'blocked' && c.category ? { category: c.category } : {}), ...(c.failure === 'usage' && c.until ? { until: c.until } : {}), ...tried })
    },

    // The same worker started again (SendMessage reached it): it's running after a try.
    started(projectId: string, runId: string): void {
      const run = d.run(projectId, runId)
      unpend(projectId, runId)
      // Working again: whatever it waited for no longer holds it.
      if (run?.end) clearWait(projectId, run)
      if (!run?.end) return
      clearTimer(projectId, runId)
      // A Stop holds (stopHold.ts; the review's R8): the user's own stop is lifted only by the user (Restore, a reply in
      // its thread or a card, which mark it restored first), so a start that wasn't his keeps the stopped end.
      if (ownerStopHolds(run)) return d.settled?.(projectId, runId)
      // Someone chose to carry on a stopped one, or something else (an update's resume, the
      // orchestrator itself) picked a failed one up before Evani.App tried: it's live work again.
      if (run.end.kind === 'stopped' || !(run.end.tries ?? 0)) {
        write(projectId, runId, undefined)
        return d.settled?.(projectId, runId)
      }
      const next: WorkerEnd = { ...run.end, phase: 'running' }
      delete next.nextAt
      write(projectId, runId, next)
      d.settled?.(projectId, runId)
    },

    // A fresh worker carries this run on (linked thread): the earlier worker's end is settled, and
    // the fresh worker starts with none of its own. The thread's automatic recovery stays counted
    // where it always is (recoveryUsed: the ledger and incompleteRecovery, by the task's key), so a
    // swap of workers never hands the fresh one a failed end that its first pause would give up on.
    // A safety stop alone moves on with it: its ladder (same model fresh, then Opus, then the next
    // enabled model) counts its tries across the workers it runs on.
    carriedOn(projectId: string, previousId: string, newId: string): void {
      unpend(projectId, previousId)
      const before = d.run(projectId, previousId)
      clearWait(projectId, before)
      if (!before?.end) return
      const end = before.end
      clearTimer(projectId, previousId)
      write(projectId, previousId, undefined)
      d.settled?.(projectId, previousId)
      if (end.kind === 'failed' && end.failure === 'safety' && (end.tries ?? 0) > 0) {
        const next: WorkerEnd = { ...end, phase: 'running' }
        delete next.nextAt
        write(projectId, newId, next)
      }
    },

    // A handover happened. Its notice waits in the orchestrator's outbox (kept on disk) until it is read: only then
    // does a turn count for it (`noticed`). `delivered` is the old guess (the chat was connected), used only when no
    // outbox says anything about this notice (a notice sent another way).
    handoverSent(projectId: string, runId: string, delivered: boolean): void {
      const state = handoverNoticeOf(projectId, runId)
      if (state === 'lost' || (state === undefined && !delivered && !this.handoverNoticed(projectId, runId))) return this.ended(projectId, runId, { kind: 'failed', failure: 'unfinished_handover', reason: UNDELIVERED_HANDOVER_WHY })
      if (state === 'delivered') return this.handoverDelivered(projectId, runId)
      const had = pendingHandovers.get(key(projectId, runId))
      pendingHandovers.set(key(projectId, runId), { projectId, runId, at: had?.at ?? d.now(), turnSeen: had?.turnSeen ?? false, noticed: had?.noticed ?? state === undefined })
      if (state === 'waiting') return void clearTimer(projectId, runId)
      this.handoverWait(projectId, runId)
    },
    // Its notice was really read (or no outbox carries it): the turn that read it is under way.
    handoverDelivered(projectId: string, runId: string): void {
      const had = pendingHandovers.get(key(projectId, runId))
      pendingHandovers.set(key(projectId, runId), { projectId, runId, at: had?.at ?? d.now(), turnSeen: true, noticed: true })
      this.handoverWait(projectId, runId)
    },
    handoverNoticed: (projectId: string, runId: string): boolean => !!pendingHandovers.get(key(projectId, runId))?.noticed,
    // Checked when the orchestrator's next turn ends; this wake-up catches a turn that never comes.
    handoverWait(projectId: string, runId: string): void {
      clearTimer(projectId, runId)
      timers.set(key(projectId, runId), d.schedule(d.now() + START_WAIT_MS, () => {
        timers.delete(key(projectId, runId))
        if (!pendingHandovers.has(key(projectId, runId))) return
        if (d.busy?.(projectId)) return void this.handoverWait(projectId, runId)
        this.ended(projectId, runId, classifyEnd({ via: 'handoverUnfinished' }))
      }))
    },
    pendingHandover: (projectId: string, runId: string): boolean => pendingHandovers.has(key(projectId, runId)),

    // The orchestrator's turns: a handover's turn that ended without a fresh worker is unfinished;
    // a turn you stopped cancels what it was carrying on (never resumed).
    turnStarted(projectId: string): void {
      for (const p of pendingHandovers.values()) if (p.projectId === projectId && p.noticed) p.turnSeen = true
      for (const p of pendingTries.values()) if (p.projectId === projectId) p.turnSeen = true
    },
    // `replies`: what the orchestrator said in that turn (it may say the job is already done).
    turnEnded(projectId: string, outcome: 'ok' | 'error' | 'stopped', hasSuccessor: (runId: string) => boolean, replies: readonly string[] = []): void {
      // Evani.App interrupted that turn itself (thread tidy's time-out, a schedule, compacting): not your Stop, so a hand-over
      // waiting on it is unfinished (picked back up), never stopped by you (src/shared/stopBy.ts; 2026-11-08).
      if (outcome === 'stopped' && takeAppInterrupt(projectId, d.now())) outcome = 'error'
      const saidDone = outcome !== 'stopped' && replies.some(saysAlreadyDone)
      for (const p of [...pendingHandovers.values()]) {
        if (p.projectId !== projectId) continue
        // Its notice still waits to be read: this turn wasn't about it (a Stop of this turn never cancels it).
        if (!p.noticed && !hasSuccessor(p.runId)) continue
        if (hasSuccessor(p.runId)) {
          unpend(projectId, p.runId)
          clearTimer(projectId, p.runId)
          continue
        }
        const run = d.run(projectId, p.runId)
        if (outcome === 'stopped') this.ended(projectId, p.runId, { kind: 'stopped', by: 'user' })
        // "Already carried on": by a worker it started (linked now), else it finished the job itself.
        else if (p.turnSeen && saidDone && run && d.adoptCarrier?.(projectId, run, replies)) carriedElsewhere(projectId, d.run(projectId, p.runId) ?? run)
        else if (p.turnSeen && saidDone && run) finishedElsewhere(projectId, run, 'orchestrator')
        else if (p.turnSeen) this.ended(projectId, p.runId, classifyEnd({ via: 'handoverUnfinished' }))
      }
      // A try's turn: a later worker carries it on, or the orchestrator says it's already done.
      for (const p of [...pendingTries.values()]) {
        if (p.projectId !== projectId || !p.turnSeen) continue
        pendingTries.delete(key(projectId, p.runId))
        const run = d.run(projectId, p.runId)
        if (run?.end?.kind !== 'failed' || run.end.phase !== 'resuming' || outcome === 'stopped') continue
        if (hasSuccessor(p.runId) || (saidDone && d.adoptCarrier?.(projectId, run, replies))) carriedElsewhere(projectId, d.run(projectId, p.runId) ?? run)
        // The turn carrying it failed without starting its worker: the try failed, so it is not
        // "resuming" any more (its next try, or you) instead of waiting for its wake-up.
        else if (outcome === 'error' && !saidDone) {
          clearTimer(projectId, p.runId)
          if (run.end.asking) giveUp(projectId, run, unasked(run.end), false, false)
          else plan(projectId, run, run.end)
        }
        // Asked to check it, the orchestrator says the work is done: its open steps are ticked off, as
        // its notice promises (a release step too: the orchestrator checked it, and it is the one that
        // merges). A blocked step, or anything only you can answer: you are asked. (2026-10-29: a release
        // step "Report verdicts (read-only)" made "Already done:" do nothing, and the thread went to you.)
        else if (saidDone && run.end.asking) {
          if (tickablePlan(run.plan, { releaseProven: true }) && !heldByHuman(projectId, run)) finishTicked(projectId, p.runId)
          else giveUp(projectId, run, unasked(run.end), false, false)
        }
        else if (saidDone) finishedElsewhere(projectId, run, 'orchestrator')
      }
      if (outcome !== 'stopped') return
      // You stopped the turn a try was in: you've cancelled it.
      for (const k of [...timers.keys()]) {
        const [pid, runId] = k.split('\n')
        if (pid !== projectId) continue
        const run = d.run(projectId, runId)
        if (run?.end?.kind === 'failed' && run.end.phase === 'resuming') this.ended(projectId, runId, { kind: 'stopped', by: 'user' })
      }
    },

    // A usage reading, a limit, a move to another account: tries waiting for usage go if they can.
    usageChanged(projectIds: readonly string[], runsOf: (projectId: string) => readonly AgentRun[]): void {
      for (const projectId of projectIds) {
        for (const run of runsOf(projectId)) if (run.end?.kind === 'failed' && run.end.phase === 'waitingUsage' && d.usable(projectId, run)) void attempt(projectId, run.id)
      }
    },

    // The orchestrator's thread_restart or thread_repair on a run waiting for usage: carried on now, by this runner's own
    // try (the same conversation, on an account with room), when it can be: an account has room and nothing else holds
    // it. false: it keeps waiting (nothing was sent). Never a second copy: the one pick-up is this runner's.
    usageReady(projectId: string, runId: string): boolean {
      const run = d.run(projectId, runId)
      const end = run?.end
      if (!run?.endedAt || end?.kind !== 'failed' || end.failure !== 'usage' || end.phase !== 'waitingUsage') return false
      if (beforeReset(end, projectId, run) || !d.usable(projectId, run)) return false
      let held: string | null = null
      try { held = d.recoveryHold?.(projectId, run) ?? null } catch { held = 'unreadable' }
      if (held) return false
      clearTimer(projectId, runId)
      void attempt(projectId, runId)
      return true
    },

    // Something in the project's threads changed (a run started, ended, finished or was archived):
    // waits whose work finished are lifted (the thread carries on through its normal recovery),
    // stale ones cleared. Plain logic over the saved runs: no model calls, no timers.
    waitsChanged(projectId: string): void {
      if (!d.runs || !d.setWaitingFor) return
      const runs = d.runs(projectId)
      if (!runs.some((r) => r.waitingFor)) return
      for (const r of runs) {
        if (!r.waitingFor) continue
        const run = d.run(projectId, r.id) ?? r
        const w = run.waitingFor
        if (!w || run.paused) continue
        const end = run.end
        const endedHolding = !!run.endedAt && end?.kind === 'failed' && end.phase === 'waiting'
        const runningStep = !run.endedAt && !end && w.by === 'step' && blockedStep(run)
        if (!endedHolding && !runningStep) {
          d.setWaitingFor(projectId, run.id, undefined)
          continue
        }
        if (endedHolding && w.by === 'active-task') {
          let held: string | null = null
          try { held = d.recoveryHold?.(projectId, run) ?? null } catch { held = 'unreadable' }
          if (held === ACTIVE_TASK_HOLD) {
            const next = waitFor(projectId, run, end, held)
            if (next) {
              if (!sameWait(next, w)) d.setWaitingFor(projectId, run.id, { ...next, since: w.since })
              continue
            }
            // The active task's work all finished: this thread's task takes its turn (or waits for it).
            if (!d.takeTurn?.(projectId, run)) continue
          }
        } else if (createWaitIndex(d.runs(projectId)).targetsOf(run).length) continue
        // What it waited for finished: it carries on.
        d.setWaitingFor(projectId, run.id, undefined)
        if (w.by === 'step') d.liftStep?.(projectId, run.id)
        d.log?.(`${label(run)}: the work it waited for finished; carrying on`)
        const fresh = d.run(projectId, run.id) ?? run
        if (endedHolding && fresh.end?.kind === 'failed' && fresh.end.phase === 'waiting') plan(projectId, fresh, { ...fresh.end })
      }
    },

    // Stage 5 S1 (jobs.waits on): the recorded wait of a run whose session ended while it waited has ended (the wait
    // desk, src/main/jobWaitsCore.ts). `how`: your answer reaches it by today's paths (own-card: its own card's answer,
    // in its call or as a message to its thread; other-card: the orchestrator who raised the card carries it on), so
    // Evani.App only watches that it starts again; a blocked step's wait that ended (arrived) is carried on by Evani.App
    // itself. Either way "Resumed after …", no try counted; if nothing starts it within START_WAIT_MS, today's path.
    waitEnded(projectId: string, runId: string, how: 'own-card' | 'other-card' | 'arrived' | 'native', words: string): void {
      const run = d.run(projectId, runId)
      const end = run?.end
      // Only a run it held for this wait (a leftover it never held keeps today's path).
      if (!run?.endedAt || end?.kind !== 'failed' || how === 'native' || end.phase !== 'waiting' || !end.heldFor) return
      clearTimer(projectId, runId)
      if (how === 'arrived' || (how === 'other-card' && d.engineCarriesAnswers?.())) return void carryOnAfterWait(projectId, run, end, words)
      const nextAt = d.now() + START_WAIT_MS
      const next: WorkerEnd = { ...unasked(end), phase: 'resuming', afterWait: words, nextAt, sentAt: d.now() }
      delete next.heldFor
      write(projectId, runId, next)
      wakeAt(projectId, runId, nextAt)
      d.log?.(`${label(run)}: ${words}; ${how === 'other-card' ? 'the orchestrator has your answer and carries it on' : 'your answer goes to it'}`)
    },

    // You pressed Try again on a run that couldn't finish: three fresh tries, the first straight away.
    tryAgain(projectId: string, runId: string): boolean {
      const run = d.run(projectId, runId)
      if (!run?.end || run.end.kind !== 'failed' || !run.endedAt) return false
      d.settled?.(projectId, runId)
      const fresh: WorkerEnd = { ...run.end, tries: 0, phase: 'scheduled', at: d.now() }
      delete fresh.tried // a safety stop's ladder starts again from its own worker
      write(projectId, runId, fresh)
      void attempt(projectId, runId, true)
      return true
    },

    // You archived it: never picked back up by itself. A failed run (or a handover no fresh
    // worker took) waits under "Couldn't finish" with Try again if you restore it; no card.
    shelve(projectId: string, runId: string): boolean {
      const run = d.run(projectId, runId)
      if (!run) return false
      clearTimer(projectId, runId)
      unpend(projectId, runId)
      if (run.end?.kind === 'failed') {
        if (run.end.phase === 'gaveUp') return false
        const next: WorkerEnd = { ...run.end, phase: 'gaveUp' }
        delete next.nextAt
        write(projectId, runId, next)
        return true
      }
      if (!run.end && run.handedOver && !run.finishedElsewhere && run.endedAt) {
        write(projectId, runId, { kind: 'failed', failure: 'unfinished_handover', reason: FAIL_WHY.unfinished_handover, at: d.now(), tries: 0, phase: 'gaveUp' })
        return true
      }
      return false
    },

    // Stopped on purpose: back where a finished thread goes (it still isn't resumed).
    restore(projectId: string, runId: string): boolean {
      const run = d.run(projectId, runId)
      if (run?.end?.kind !== 'stopped') return false
      write(projectId, runId, { ...run.end, restored: true })
      return true
    },

    // After a restart: pick up where each run's end stood (see startupDecision).
    startup(projectId: string, runs: readonly AgentRun[], o: StartupOptions): void {
      for (const run of runs) {
        // Saved as unfinished, but it had sent its final report (its plan just wasn't ticked
        // off): finished now, however long ago, unless something only you can answer holds it.
        const cur = d.run(projectId, run.id) ?? run
        // Its steps are all done, whatever its old end says: nothing to pick up (releaseDone).
        if (releaseDone(projectId, cur)) continue
        // Stage 5 S1: it was waiting when Evani.App closed (for you, or for what its blocked step names): it still
        // waits, never "interrupted" or picked up as a failure; its wait's end carries it on.
        // (A run already held keeps waiting however long that takes; a leftover it never held only within today's 24 h.)
        const waiting = cur.endedAt && cur.end?.kind === 'failed' && (cur.end.heldFor || o.anyAge || d.now() - cur.endedAt < RECENT_MS) ? recordedHold(projectId, cur) : null
        if (waiting && cur.end) {
          holdForWait(projectId, cur, cur.end, waiting)
          continue
        }
        if (cur.endedAt && !cur.paused && !cur.resolved && !cur.handedOver && cur.end?.kind === 'failed' && (cur.end.failure === 'incomplete' || cur.end.failure === 'blocked') &&
          deliveredFinish(cur.plan, cur.summary, { readOnly: !cur.files?.length, failingCheck: cur.check?.state === 'failing' }) && !heldByHuman(projectId, cur)) {
          finishTicked(projectId, cur.id)
          continue
        }
        // "A different task is active" never holds a thread under Needs help across a restart: it
        // was only the order of tasks (a handover or another thread's message could move it), not
        // something you must clear. Working, or carried on by a later worker: nothing failed.
        // Otherwise it is judged again as what it was before that hold (lost, unfinished, or a
        // handover no fresh worker took), through the start-up rules below.
        if (cur.end?.kind === 'failed' && cur.end.failure === 'blocked' && cur.end.reason === ACTIVE_TASK_HOLD && !cur.paused) {
          clearWait(projectId, cur)
          if (!cur.endedAt || o.successorOf(cur.id)) {
            carriedElsewhere(projectId, cur)
            continue
          }
          const failure: NonNullable<WorkerEnd['failure']> = cur.handedOver ? 'unfinished_handover' : cur.endedHow === 'interrupted' ? 'lost' : 'incomplete'
          const back: WorkerEnd = { ...cur.end, failure, reason: FAIL_WHY[failure], tries: 0, phase: 'scheduled' }
          delete back.nextAt
          write(projectId, cur.id, back)
          d.settled?.(projectId, cur.id)
        }
        const decision = startupDecision(d.run(projectId, run.id) ?? run, { ...o, now: d.now() })
        // No automatic handover tries: a handover left waiting, being tried, or given up is
        // handed on (its "Couldn't finish" card settles); nothing is sent.
        if (!autoHandover() && decision !== 'relinked' && decision !== 'carried' && (decision === 'leave' || decision.action !== 'finished')) {
          const now = d.run(projectId, run.id) ?? run
          const end = decision === 'leave' ? now.end : decision.end
          if (now.handedOver && !now.finishedElsewhere && handover(end) && !undelivered(end)) {
            // Its notice still waits in the outbox (Evani.App closed before the orchestrator read it): it goes now
            // and the thread waits for it, never "handed on" before it was read.
            const notice = handoverNoticeOf(projectId, now.id)
            if (notice === 'waiting') { this.handoverSent(projectId, now.id, true); continue }
            if (notice === 'lost') { this.ended(projectId, now.id, { kind: 'failed', failure: 'unfinished_handover', reason: UNDELIVERED_HANDOVER_WHY }); continue }
            finishedElsewhere(projectId, now, 'handedOn')
            continue
          }
        }
        if (decision === 'leave' || decision === 'relinked') continue
        if (decision === 'carried') {
          carriedElsewhere(projectId, d.run(projectId, run.id) ?? run)
          continue
        }
        if (decision.action === 'finished') {
          finishedElsewhere(projectId, d.run(projectId, run.id) ?? run, decision.by)
          continue
        }
        write(projectId, run.id, decision.end)
        const current = d.run(projectId, run.id) ?? run
        // Old leftovers don't notify you: they wait in Threads under "Couldn't finish".
        if (decision.action === 'giveUp') giveUp(projectId, current, decision.end, decision.quiet)
        else if (decision.end.phase === 'scheduled' && decision.end.nextAt) {
          // A wait that was running when Evani.App closed carries on (a moment after start-up at the earliest).
          const at = Math.max(decision.end.nextAt, d.now() + 2000)
          write(projectId, run.id, { ...decision.end, nextAt: at })
          wakeAt(projectId, run.id, at)
        } else if (o.immediate && decision.end.kind === 'failed' && decision.end.failure !== 'usage' && decision.end.failure !== 'safety' && decision.end.failure !== 'unfinished_handover' && !(decision.end.tries ?? 0)) {
          // Stage 5 S4 (jobs.resume on): work that was going when Evani.App stopped is picked back up straight away, once
          // (design 5.4), from its checkpoint by the resume engine; the stall time counts from that pick-up.
          const at = d.now() + 2000
          write(projectId, run.id, { ...decision.end, phase: 'scheduled', nextAt: at })
          wakeAt(projectId, run.id, at)
        } else plan(projectId, current, decision.end)
      }
    },

    // A later worker was linked to this one after the fact (thread tidy, or a carrier found late).
    relinked(projectId: string, runId: string): void {
      const run = d.run(projectId, runId)
      if (run) carriedElsewhere(projectId, run)
    },

    // The timers still set (tests).
    pendingTimers: (): number => timers.size,
    stopAll(): void {
      stopNotices()
      for (const cancel of timers.values()) cancel()
      timers.clear()
      pendingHandovers.clear()
      pendingTries.clear()
    }
  }
  // What the outbox says about each hand-over's notice (shared/handoverNotice.ts).
  const stopNotices = onHandoverNotice((projectId, runId, state) => {
    if (state === 'delivered' && pendingHandovers.has(key(projectId, runId))) runner.handoverDelivered(projectId, runId)
    else if (state === 'lost' && pendingHandovers.has(key(projectId, runId))) {
      unpend(projectId, runId)
      clearTimer(projectId, runId)
      runner.ended(projectId, runId, { kind: 'failed', failure: 'unfinished_handover', reason: UNDELIVERED_HANDOVER_WHY })
    }
  })
  return runner
}

export type ResumeRunner = ReturnType<typeof createResumeRunner>

// ---- After a restart ----

export interface StartupOptions {
  successorOf(runId: string): boolean // a later worker carries it on (a linked thread)
  sessionExists(run: AgentRun): boolean // its transcript is still there (so it can be picked up)
  relink?(run: AgentRun): boolean // an unlinked fresh worker carried it on: link it now (true: done)
  // A handover whose job was finished without a fresh worker: the orchestrator said so, or its work is committed.
  finishedBy?(run: AgentRun): FinishedElsewhere['by'] | null
  // Stage 5 S4 (jobs.resume on): no 24 h limit (a job paused for a week resumes as the same row, GOAL-012), no "its
  // session is gone" (a new helper for the same task picks it up from the job's checkpoint), and straight away.
  anyAge?: boolean
  sessionNotNeeded?: boolean
  immediate?: boolean
}

// carried: a later worker carries it on, so a failed end it has is wrong (cleared, its card settles).
// finished: a handover finished without a fresh worker.
export type StartupDecision =
  | 'leave'
  | 'relinked'
  | 'carried'
  | { action: 'finished'; by: FinishedElsewhere['by'] }
  | { action: 'resume' | 'giveUp'; end: WorkerEnd; quiet?: boolean }

// One run as Evani.App starts. Leftovers (still running when it closed, a handover no
// fresh worker took on, a try that was waiting) are picked back up only when they
// ended within the last day and their session is still there; otherwise they
// show as "Couldn't finish" with Try again, so nothing old restarts by surprise.
export function startupDecision(run: AgentRun, o: StartupOptions & { now: number }): StartupDecision {
  if (run.resolved || !run.endedAt || run.paused) return 'leave'
  const end = run.end
  if (end?.kind === 'stopped') return 'leave'
  // A handover (waiting, failed, or given up) carried on after all: by a later worker
  // (linked, or found and linked now), or finished without one. Never "Couldn't finish".
  const openHandover = !!run.handedOver && !run.finishedElsewhere && (!end || end.failure === 'unfinished_handover')
  if (end?.kind === 'failed' || openHandover) {
    if (o.successorOf(run.id)) return end ? 'carried' : 'leave'
    if (openHandover && o.relink?.(run)) return end ? 'carried' : 'relinked'
    const by = openHandover ? o.finishedBy?.(run) : null
    if (by) return { action: 'finished', by }
  }
  if (end?.kind === 'failed' && end.phase === 'gaveUp') return 'leave'
  let current: WorkerEnd | undefined = end
  if (!current && run.handedOver && !run.finishedElsewhere) {
    current = { kind: 'failed', failure: 'unfinished_handover', reason: FAIL_WHY.unfinished_handover, at: run.endedAt, tries: 0 }
  }
  if (current?.kind !== 'failed') return 'leave'
  // A try that was running (or being sent) when Evani.App closed was cut short too: it counts.
  if (current.phase === 'running' || current.phase === 'resuming') current = { ...current, phase: 'scheduled', nextAt: undefined }
  // A thread waiting for other work waits however long that takes (its wait is checked again). So does one waiting for
  // usage: a model's weekly limit lasts days, and a restart a day into it must not give it up as "over a day ago"
  // (2026-11-20, Holy Hell's Fable helpers waiting for 23 Nov).
  const recent = o.anyAge || current.phase === 'waiting' || (current.failure === 'usage' && current.phase === 'waitingUsage') || o.now - (current.at || run.endedAt) <= RECENT_MS
  if (!recent) return { action: 'giveUp', end: { ...current, reason: `${current.reason}, and that was over a day ago` }, quiet: true }
  if (!o.sessionNotNeeded && !o.sessionExists(run)) return { action: 'giveUp', end: { ...current, reason: `${current.reason}, and its session is gone` } }
  return { action: 'resume', end: current }
}

// ---- Linking a fresh worker that carried a handover on without saying so ----

// A distinctive line of a handoff note (its first real sentence), for finding the brief that carried it.
export function noteKey(summary: string | undefined): string | null {
  const body = String(summary ?? '').replace(/^Handed over to [^\n]*\n+/, '')
  for (const raw of body.split('\n')) {
    const line = raw.replace(/[*_#`>]/g, '').replace(/\s+/g, ' ').trim()
    if (line.length < 40 || /^handoff note$/i.test(line) || /^(goal|done|next|state|where it stands)\b:?$/i.test(line)) continue
    return line.slice(0, 120)
  }
  return null
}

const squash = (s: string) => s.replace(/[*_#`>]/g, '').replace(/\s+/g, ' ')
const sameTask = (a: string | undefined, b: string | undefined) => !!a && !!b && a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase()

// A brief that picks up someone else's unfinished work, in the orchestrator's own words
// (it often writes "a short brief of my own" for the fresh worker and drops the link line).
const CARRY_ON_BRIEF =
  /<handoff_note>|taking over (?:a|the|this) (?:task|job)|(?:a|the) previous worker|(?:the )?worker before you|(?:was|were) (?:partway|part-way|halfway) through|finishing (?:a|the|this) (?:nearly[- ]done |half[- ]done )?(?:task|job)|carry(?:ing)? on (?:from|with) (?:where|the work)|keep (?:all |its |the )?uncommitted changes/i
export const looksLikeCarryOn = (brief: string | null | undefined): boolean => !!brief && CARRY_ON_BRIEF.test(brief.slice(0, 1500))

// A carry-on worker starts within this of the one before ending (as thread tidy's relink).
export const CARRIER_WINDOW_MS = 30 * 60_000

// The later run that carries this handed-over (or cut-short) run on, or null. In order:
//   1. its brief names it (the thread link line) or carries its handoff note (6 hours);
//   2. it has the same task title and started within 30 minutes, or within 6 hours with a
//      brief that picks up unfinished work;
//   3. a brief that picks up unfinished work, from the same kind of worker, started within
//      30 minutes (not one that plainly carries on another thread with its own title).
export function findCarrier(o: {
  run: Pick<AgentRun, 'id' | 'endedAt' | 'summary'> & Partial<Pick<AgentRun, 'task' | 'worker'>>
  later: readonly (Pick<AgentRun, 'id' | 'startedAt' | 'continues'> & Partial<Pick<AgentRun, 'task' | 'worker' | 'endedAt' | 'handedOver'>>)[]
  taken: ReadonlySet<string>
  briefOf: (runId: string) => string | null
  windowMs?: number
}): string | null {
  const ended = o.run.endedAt ?? 0
  const keyLine = noteKey(o.run.summary)
  const tag = new RegExp(`previous_id="${o.run.id.replace(/[^\w-]/g, '')}"`)
  const wide = o.windowMs ?? 6 * 3600_000
  const candidates = o.later
    .filter((r) => r.id !== o.run.id && !r.continues && !o.taken.has(r.id) && r.startedAt >= ended - 5_000 && r.startedAt - ended <= wide)
    .sort((a, b) => a.startedAt - b.startedAt)
  const briefs = new Map<string, string | null>()
  const brief = (id: string) => (briefs.has(id) ? briefs.get(id)! : (briefs.set(id, o.briefOf(id)), briefs.get(id)!))
  const near = (c: { startedAt: number }) => c.startedAt - ended <= CARRIER_WINDOW_MS
  for (const c of candidates) {
    const b = brief(c.id)
    if (b && tag.test(b)) return c.id
    if (b && keyLine && squash(b).includes(keyLine)) return c.id
  }
  for (const c of candidates) if (sameTask(c.task, o.run.task) && (near(c) || looksLikeCarryOn(brief(c.id)))) return c.id
  // Another unfinished run with the candidate's own title (it carries that one on).
  const othersTitle = (c: { id: string; task?: string; startedAt: number }) =>
    o.later.some((r) => r.id !== o.run.id && r.id !== c.id && (r.endedAt ?? Infinity) <= c.startedAt && sameTask(r.task, c.task) && !sameTask(r.task, o.run.task))
  for (const c of candidates) {
    if (!near(c) || (o.run.worker && c.worker && o.run.worker !== c.worker) || othersTitle(c)) continue
    if (looksLikeCarryOn(brief(c.id))) return c.id
  }
  return null
}

type LinkRun = Pick<AgentRun, 'id' | 'task' | 'startedAt'> & Partial<Pick<AgentRun, 'endedAt' | 'continues' | 'worker'>>
const AGENT_ID = /\ba[0-9a-f]{16}\b/g

// A worker linked to an older worker of its own thread instead of the one it carries on: its
// brief's own link line (the outermost one) names a later worker of that same thread. Happened
// when a second handover's brief quoted the first one's link line and the first was read.
// Only runs that share their link with another run are checked (the split it causes).
export function misLinkedCarriers(o: { runs: readonly LinkRun[]; briefOf: (runId: string) => string | null }): { id: string; continues: string; was: string }[] {
  const byId = new Map(o.runs.map((r) => [r.id, r]))
  const named = new Map<string, number>()
  for (const r of o.runs) if (r.continues && r.continues !== r.id && byId.has(r.continues)) named.set(r.continues, (named.get(r.continues) ?? 0) + 1)
  const out: { id: string; continues: string; was: string }[] = []
  for (const c of o.runs) {
    if (!c.continues || (named.get(c.continues) ?? 0) < 2) continue
    const x = carryOnInfo(o.briefOf(c.id)).previousId
    const target = x ? byId.get(x) : undefined
    if (!target || target.id === c.id || target.id === c.continues || target.startedAt > c.startedAt) continue
    // The run it names must be a later worker of the same thread (never a jump to another job).
    if (!carriesOnFrom(o.runs, target.id, c.continues) || carriesOnFrom(o.runs, target.id, c.id)) continue
    out.push({ id: c.id, continues: target.id, was: c.continues })
  }
  return out
}

// The orchestrator answered a handover or a try with "Already carried on" (or the like): the
// worker it started for this run, or null when there's none (then it did the rest itself).
// In order: a worker the reply names, then the first one with the same task; either started
// after this run stopped, and not yet linked or linked to an older worker of this same thread
// (`was`: that link, to replace). `before`: it must have started by then (when the reply came).
export function carrierAfterSaidDone(o: { run: LinkRun; runs: readonly LinkRun[]; replies: readonly string[]; before?: number }): { id: string; was?: string } | null {
  const after = (o.run.endedAt ?? o.run.startedAt) - 5_000
  const fits = (c: LinkRun) =>
    c.id !== o.run.id && c.startedAt >= after && c.startedAt <= (o.before ?? Infinity) && !carriesOnFrom(o.runs, o.run.id, c.id) && (!c.continues || c.continues === o.run.id || carriesOnFrom(o.runs, o.run.id, c.continues))
  const pick = (c: LinkRun | undefined) => (c ? (c.continues && c.continues !== o.run.id ? { id: c.id, was: c.continues } : { id: c.id }) : null)
  const ids = new Set(o.replies.flatMap((t) => String(t).match(AGENT_ID) ?? []))
  const namedRun = o.runs.filter((r) => ids.has(r.id) && fits(r)).sort((a, b) => a.startedAt - b.startedAt)[0]
  if (namedRun) return pick(namedRun)
  return pick(o.runs.filter((r) => fits(r) && sameTask(r.task, o.run.task)).sort((a, b) => a.startedAt - b.startedAt)[0])
}

// ---- Reading a transcript ----

// Its last reply in full (a handoff note can be long), up to `max` characters.
export function readLastReply(transcript: string, max = 30_000): string | null {
  let text: string
  try {
    const fd = fs.openSync(transcript, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const length = Math.min(size, 1024 * 1024)
      const buffer = Buffer.alloc(length)
      fs.readSync(fd, buffer, 0, length, size - length)
      text = buffer.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: any
    try {
      e = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (e?.type !== 'assistant') continue
    const c = e.message?.content
    const reply = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : '').trim()
    if (reply) return reply.slice(0, max)
  }
  return null
}
