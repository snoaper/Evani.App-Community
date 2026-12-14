// Orchestrator-first recovery for threads in Needs help (the record and the card's words:
// src/shared/threadRecovery.ts). Pure: no Electron, no files, no model calls; the clock, the
// thread list and the orchestrator are passed in (threadRepair.ts wires them; tests use a fake
// clock and a stub orchestrator: tests/threadRecovery.test.mjs).
//
// What a sweep does, for one project:
//   - a thread that newly shows under Needs help gets attempt 1: the orchestrator is asked to
//     recover it (several threads go in one message, at most BATCH_MAX each);
//   - still there RECOVERY_WAIT_MS later: attempt 2; still there after that: your help card;
//   - a thread that leaves Needs help while the orchestrator is on it is recovered (no card,
//     and its log says so); one that comes back within RECOVERY_RESET_MS carries its count on;
//   - anything only you can sort out (something real pending: a question or permission waiting on
//     you, a held change outside the folder, your own stop or pause; or a hold such as a side-by-side
//     copy), a message that can't be sent, or tries used up elsewhere (the end-of-thread check-ins,
//     AgentRun.orchestratorAsks) goes to the card at once. The card names the pending item;
//   - Evani.App's own pauses (Restart & update, the usage pause) wait without a card: the resume
//     flow carries the work on, and the next activity change sweeps again;
//   - a card that says it waits on you (claimsWaitOnYou) is re-checked every sweep, and once at
//     start-up: when nothing real is pending, Evani.App carries the thread on by itself once
//     (deps.carryOn) and posts one plain note in the orchestrator chat; after that it is the
//     orchestrator's to recover, and a card only ever says it waits on you with a real item.
// A worker marking a plan step blocked doesn't wait for a sweep's debounce (stepBlocked, raised by
// the plan tool before the step is saved): a genuine block (only you can clear it: stepBlock.ts)
// shows its card at once; any other is queued and the sweep runs on the next tick, so attempt 1
// goes straight away. Meanwhile the step shows "being fixed", not blocked.
// Never a loop: at most RECOVERY_TRIES attempts a thread, MAX_PER_HOUR messages a project, and a
// sweep only runs on activity changes and its own one wake-up.

import type { AgentRun, ThreadCommit } from '../shared/types'
import type { MilestonePlan } from '../shared/milestones'
import { blockedStep, othersHold, type BlockKind, type PendingItem } from '../shared/stepBlock'
import { addLog, claimsWaitOnYou, helpCardFor, keepLadder, ladderNext, ladderOf, RECOVERY_DAY_ASKS, RECOVERY_RESET_MS, RECOVERY_TRIES, RECOVERY_WAIT_MS, type RecoveryLogEntry, type RepairLadder, type ThreadRecovery } from '../shared/threadRecovery'
import { groupThreads } from '../shared/threadChain'
import { provenFinish, tickedPlan } from '../shared/workerEnd'
import { looksLikeFinalReport } from './workerEndCore'
import { HELP_LABEL_TAG } from '../shared/threadHelp'
import { deliveryBlocks, recordHolds, recordShownFor, threadDetail, threadOverview, threadStatuses, type DeliveryBlock, type OverviewFacts } from '../shared/threadOverview'
import { replacedTask } from '../shared/promptGroups'
import { carriedFact, settlingHandover } from '../shared/carriedOn'
import { UNDELIVERED_HANDOVER_WHY } from '../shared/workerEnd'
import { DELIVERY_BLOCKED, REVIEW_NOT_RUN } from '../shared/threadRecovery'
import { blockingSiblings, qqNotRunBlocker, siblingFix, type BlockingSibling } from '../shared/promptStages'
import { INTEGRATION_UNVERIFIED, waivableBlocker } from '../shared/promptStages'
import { QQ_NO_SKIP_RULE } from '../shared/qqLoop'
import { isReviewStep, recoveryReview } from '../shared/qqAuto'
import { cardWithEvidence, evidenceCurrent, evidenceGap, evidenceLine, type DeliveryEvidence } from '../shared/deliveryEvidence'
import { confirmedWhy } from './deliveryEvidenceCore'
import { checkStillRunning } from './doneGateCore'
import { heldWait } from '../shared/jobWaits'
import { heldEnding, heldEnded } from '../shared/jobEndings'
import { FRESH_RUNG_NOTE, RETRY_RUNG } from '../shared/bible/orchestration' // words: the Evani Bible

export const BATCH_MAX = 8 // threads in one message to the orchestrator
export const MAX_PER_HOUR = 6 // messages to one project's orchestrator an hour
export const OLD_MS = 24 * 3600_000 // in Needs help this long when first seen: sent only when the orchestrator is free
const HOUR = 3600_000

export interface NeedsHelpItem {
  run: AgentRun // the thread's latest worker
  reason: string // why it is in Needs help (promptGroups.ts childProgress label)
  report?: string // its report (for the card's wording)
  commits?: readonly ThreadCommit[] // commits of its own made while it worked (ThreadReview.ownCommits, from git)
  blockers?: readonly string[] // "delivery blocked": its request's delivery-stage blockers
  qqWhy?: string // "shared review not run": why Evani.App couldn't start it by itself (qqAutoReviewCore.ts)
  // Other tasks of its request that hold its request's combined review back (failed, blocked or cancelled, by
  // Evani.App's own delivery-stage blockers): the repair belongs to them, not to this thread.
  siblings?: readonly BlockingSibling[]
}

// The tasks of a run's request that hold its combined review back, from the request's own stage view
// (promptStages.ts blockingSiblings): never from a worker's words. Only ones still listed and not archived.
export function siblingsFor(f: Pick<OverviewFacts, 'runs' | 'submissions'>, run: AgentRun): BlockingSibling[] {
  const thread = groupThreads([...f.runs]).find((t) => t.segments.some((s) => s.id === run.id))
  const own = thread ? thread.segments.map((s) => s.id) : [run.id]
  const sid = run.submittedRequest?.submissionId
  const sub = f.submissions.find((s) => (!!sid && s.submittedRequest?.submissionId === sid) || own.some((id) => s.workerIds?.includes(id)))
  const view = sub?.stages
  if (!view || view.qq === 'off') return []
  return blockingSiblings(view.blockers, own, view.setAside).filter((s) => {
    const other = f.runs.find((r) => r.id === s.id)
    return !!other && !other.archived
  })
}

// The thread a delivery notice names: one threadDetail (get_thread) and threadsList (list_threads) both find.
export function noticeThreadOf(f: OverviewFacts, b: DeliveryBlock): AgentRun | undefined {
  const listed = threadOverview(f).threads
  const ok = (id: string) => listed.some((t) => t.id === id) && !!threadDetail(f, id)
  if (ok(b.head.id)) return b.head
  // Another task of the same request's row, newest first (list_threads' own order).
  const other = listed.find((t) => t.id !== b.head.id && t.tabRow === b.group && t.status !== 'archived' && ok(t.id))
  return other ? f.runs.find((r) => r.id === other.id) : undefined
}

// The threads the Threads tab lists under Needs help that are in trouble themselves (not only
// filed there with a sibling of the same prompt), from list_threads' own facts.
export function needsHelpFrom(f: OverviewFacts): NeedsHelpItem[] {
  const out: NeedsHelpItem[] = []
  // Stage 5 S2: which threads need the orchestrator is still today's repair path (S4 and S5 replace it); the record
  // only takes out a job it says only waits (below). So the statuses here are today's, without the record's overlay.
  const today: OverviewFacts = f.records ? { ...f, records: null } : f
  for (const [id, s] of threadStatuses(today)) {
    const run = f.runs.find((r) => r.id === id)
    // A plan step marked blocked counts on its own, even while its worker (or a sibling of the same
    // request) still runs and the row sits under Working: the desk is what fixes it (stepBlocked).
    // So does a block the orchestrator is checking ("being checked", under Working: promptGroups.ts).
    const live = s.status !== 'waiting-on-you' && s.status !== 'archived'
    const stepBlocked = !!run && live && ((s.own === 'failed' && s.label === 'blocked' && !!blockedStep(run.plan)) || (s.label === 'being checked' && (s.shownInTab || !!blockedStep(run.plan))))
    if (!stepBlocked && (s.status !== 'needs-help' || s.own !== 'failed' || !s.shownInTab)) continue
    // Stage 5 S1 (jobs.waits on): a recorded wait is never a repair: no tries, no check-ins, no help card (THREADS-070).
    // Stage 5 S2 (jobs.readers on): nor is a job its record says only waits, is queued or paused (no notice at all).
    // Stage 5 S5 (jobs.endings on): nor is a task whose ending Evani.App decided (Done, Failed …) or that it carries on
    // itself (picking back up, sent back once, the orchestrator's one try): no repair, no tries, no help card.
    if (!run || run.archived || heldWait(run) || heldEnding(run) || recordHolds(recordShownFor(f, [run.id]))) continue
    // A later task took this one on: it no longer counts for its request, so there is nothing here to repair.
    if (replacedTask(f.runs, run)) continue
    // A hand-over is a state, not a failure (src/shared/carriedOn.ts): carried on by another thread, or still inside its
    // settle time, it needs no help (no check-in, no tries, no help card). Past it, uncarried, it is asked as before.
    if (carriedFact(run, f.runs) || settlingHandover(run, f.now, UNDELIVERED_HANDOVER_WHY)) continue
    const commits = f.reviews?.[id]?.ownCommits
    const siblings = siblingsFor(f, run)
    out.push({ run, reason: s.label === 'being checked' ? 'blocked' : s.label, report: f.reviews?.[id]?.report || run.summary, ...(commits?.length ? { commits } : {}), ...(siblings.length ? { siblings } : {}) })
  }
  // Every task of a request reads as delivered, yet its delivery stage still shows blocked for
  // delivery evidence: the orchestrator checks whether it was really delivered (its report, the files,
  // a quick check), clears it with thread_edit delivered or fixes it. The user's own stage decisions
  // (research, concept, QQ) never come here: their cards reach the user at once.
  for (const found of deliveryBlocks(today)) {
    // Named only by a thread get_thread and list_threads find in this project, so the orchestrator can repair it: its
    // newest task, else another task of its request; none found, no notice (it would name a thread nobody can open).
    const head = noticeThreadOf(today, found)
    if (!head) continue
    const b = head === found.head ? found : { ...found, head }
    if (out.some((i) => i.run.id === b.head.id) || heldWait(b.head) || recordHolds(recordShownFor(f, [b.head.id]))) continue
    // Stage 5 S5 (jobs.endings on): a request whose tasks' endings Evani.App decided needs no delivery confirmation.
    if (heldEnded(b.head) && !b.blockers.some(qqNotRunBlocker)) continue
    const commits = f.reviews?.[b.head.id]?.ownCommits
    // A shared review the user turned on that never ran gets its own reason: it is run, never confirmed away.
    const reason = b.blockers.some(qqNotRunBlocker) ? REVIEW_NOT_RUN : DELIVERY_BLOCKED
    out.push({ run: b.head, reason, blockers: b.blockers, report: f.reviews?.[b.head.id]?.report || b.head.summary, ...(commits?.length ? { commits } : {}), ...(b.why ? { qqWhy: b.why } : {}) })
  }
  return out
}

// Every ended thread whose own label is "delivery unconfirmed", listed in the tab or not, card up or
// not (the confirmation pass looks at each once per end).
export function unconfirmedFrom(f: OverviewFacts): AgentRun[] {
  const out: AgentRun[] = []
  for (const [id, s] of threadStatuses(f)) {
    const run = f.runs.find((r) => r.id === id)
    // Stage 5 S5 (jobs.endings on): its ending was decided from its record (or Evani.App sent it back, or asked the
    // orchestrator, itself): nothing for the confirmation pass to confirm. One it picks back up (an end with no report)
    // still gets the pass's one "finish and report" ask: Evani.App's own pick-up.
    const decided = run ? heldEnding(run) : undefined
    if (decided) {
      if (decided.call === 'picking-back-up' && run!.endedAt && !run!.archived && s.status !== 'archived') out.push(run!)
      continue
    }
    if (s.label !== 'delivery unconfirmed' || s.status === 'archived') continue
    if (run?.endedAt && !run.archived) out.push(run)
  }
  return out
}

export interface RecoveryDeps {
  now(): number
  needsHelp(projectId: string): NeedsHelpItem[] | Promise<NeedsHelpItem[]>
  runs(projectId: string): readonly AgentRun[]
  setRecovery(projectId: string, runId: string, rec: ThreadRecovery): void
  hold(projectId: string, run: AgentRun): string | null // null: the orchestrator may be asked
  askOrchestrator(projectId: string, text: string, runs: AgentRun[]): Promise<void>
  canSendNow(projectId: string): boolean // the orchestrator is running and free
  schedule(at: number, fn: () => void): () => void
  log?(line: string): void
  // The thread is in Waiting (src/shared/dependencyWait.ts): it waits for another thread, so leaving
  // Needs help is logged as waiting, not as recovered.
  awaiting?(projectId: string, run: AgentRun): boolean
  // The confirmation pass (deliveryConfirmCore.ts): every ended thread whose own label is "delivery
  // unconfirmed" (also ones not listed in the tab, and ones whose card is up), and the pass itself for
  // one of them. It records what it decided (AgentRun.deliveryChecked = its endedAt): once per end.
  unconfirmed?(projectId: string): AgentRun[] | Promise<AgentRun[]>
  confirm?(projectId: string, run: AgentRun): Promise<ConfirmOutcome> | ConfirmOutcome
  // Something real waiting on you for this thread (workerResume.ts pendingFor), or null.
  pending?(projectId: string, run: AgentRun): PendingItem | null
  // Evani.App's own pause holds it (Restart & update, the usage pause): why, or null. It waits, no card.
  transient?(projectId: string, run: AgentRun): string | null
  // Tell its worker to carry on (queue.sendToThread, as thread_repair does), and one plain note
  // in the orchestrator chat that it did.
  carryOn?(projectId: string, run: AgentRun, text: string): Promise<void>
  notice?(projectId: string, text: string, run: AgentRun): void
  // It is done, with proof Evani.App saw itself (provenFinish: its final report, and its own commit
  // for an open release step): save the ticked plan, clear its failed end and its "couldn't finish"
  // cards. `why` is the plain log line.
  finish?(projectId: string, run: AgentRun, plan: MilestonePlan, why: string): void
  // The orchestrator's own zero-token delivery check (deliveryEvidenceCore.ts): its report, git on
  // the files its report lists, and its checks in its transcript. null: nothing could be read.
  verifyDelivery?(projectId: string, item: NeedsHelpItem): Promise<DeliveryEvidence | null> | DeliveryEvidence | null
  // That check matched: record the delivery as confirmed for its latest end (as thread_edit delivered does).
  confirmDelivered?(projectId: string, item: NeedsHelpItem, why: string): void
  // Rung 3 of the repair ladder (shared/threadRecovery.ts): its asks ran out after its own worker retried
  // (rung 1) and a fresh worker took it on (rung 2): an error report, and its work stopped, before the
  // card. Resolves to the report's id (null: none could be kept).
  reportStuck?(projectId: string, run: AgentRun, reason: string): Promise<string | null>
  // Its request's shared review is still due, with Evani.App about to start it, retrying or running it. A thread that
  // only left Pending action for that hasn't recovered: it isn't logged so, and its tries aren't started over.
  reviewWaits?(projectId: string, run: AgentRun): boolean
}

// Delivery reasons the zero-token check looks at before the orchestrator is asked.
const SELF_CHECKED = new Set<string>(['delivery unconfirmed', DELIVERY_BLOCKED])
// The check may confirm it itself: an unconfirmed delivery, or a delivery stage blocked only on
// bookkeeping a confirmed delivery settles (promptStages.ts waivableBlocker). Anything else is only reported.
export const selfConfirmable = (item: Pick<NeedsHelpItem, 'reason' | 'blockers'>): boolean =>
  item.reason === 'delivery unconfirmed' || (item.reason === DELIVERY_BLOCKED && !!item.blockers?.length && item.blockers.every(waivableBlocker))

// Its progress for the recovery count: steps done plus its own commits.
export const progressOf = (item: Pick<NeedsHelpItem, 'run' | 'commits'>): number =>
  (item.run.plan?.milestones ?? []).filter((m) => m.state === 'done').length + (item.commits?.length ?? 0)

// Ended as "stopped part-way", yet its final report arrived and (for an open release step) its own
// commit is in git: the work is done, only its plan wasn't ticked off. Never with something of yours pending.
export function provenDone(item: NeedsHelpItem): boolean {
  const { run } = item
  if (!run.endedAt || run.end?.kind !== 'failed' || run.end.failure !== 'incomplete' || !run.plan) return false
  return provenFinish(run.plan, { finalReport: looksLikeFinalReport(item.report), ...(item.commits ? { ownCommits: item.commits } : {}) })
}

// What its worker is told when Evani.App carries it on by itself (nothing was waiting on you).
export function carryOnText(run: Pick<AgentRun, 'plan'>, why: 'closed' | 'none' = 'none'): string {
  const step = blockedStep(run.plan)
  const which = step ? `your step ${step.index} "${clip(step.label, 60).replace(/"/g, "'")}"` : 'your work'
  const lead = why === 'closed'
    ? `Evani.App: the user's question or request card you were waiting on for ${which} is closed now (answered or withdrawn), and nothing else is pending on the user. If its answer reached you, act on it. `
    : `Evani.App: nothing is waiting on the user for ${which}: no question, permission or resume is pending (an earlier pause or restart had held it). `
  return (
    lead +
    'Check whether what it waited for is sorted now and carry on from where you stopped. If you really need the user, ask with ask_user (one clear question); ' +
    'if you need other work to finish first, say what in plan_update and keep the step open. Do not redo finished work.'
  )
}

// The one note in the orchestrator chat when Evani.App carried a thread on by itself.
export const carriedOnNote = (run: Pick<AgentRun, 'task'>): string =>
  `Carried on “${clip(run.task, 80)}” by itself: it looked like it was waiting on you, but nothing was. Nothing needs doing from you.`

// What the confirmation pass did: confirmed (delivered, it leaves Needs help), rerun (asked once to
// finish or fix its checks: working again), failing (checks still fail: the card at once), judge
// (the orchestrator is asked, with a hint to record the delivery), skip (nothing to do).
export type ConfirmOutcome = 'confirmed' | 'rerun' | 'failing' | 'judge' | 'skip'

export interface StepBlockedInput {
  plan: MilestonePlan // the plan with the step blocked (saved just after this call)
  label: string
  why: string
  // Set for a block only the user can clear (src/shared/stepBlock.ts classifyBlock): its card
  // shows at once and the orchestrator is not asked.
  genuine?: { kind: BlockKind; reason: string; pending?: PendingItem }
}

export interface RecoveryDesk {
  sweep(projectId: string): Promise<void>
  // A worker just marked a plan step blocked (planControl.ts, before it is saved): the
  // orchestrator is asked at once (no debounce), or the card shows at once for a genuine block.
  stepBlocked(projectId: string, runId: string, input: StepBlockedInput): void
  // The orchestrator says it can't fix this thread (thread_edit cant_fix): its help card shows now,
  // with the orchestrator's reason under Details. False: no such thread.
  giveUp(projectId: string, runId: string, reason: string): boolean
  noteAction(projectId: string, runId: string, action: string, text: string): void
  sent(projectId: string): number[] // when messages went (tests)
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`)

// What the orchestrator is told: every thread due an attempt, in one message.
// A task of the request that holds this one's combined review back, as the orchestrator is told about it.
export interface SiblingNote extends BlockingSibling { task?: string; ladder?: RepairLadder }
export function recoveryMessage(items: readonly { run: AgentRun; reason: string; attempt: number; commits?: readonly ThreadCommit[]; blockers?: readonly string[]; qqWhy?: string; evidence?: DeliveryEvidence; ladder?: RepairLadder; siblings?: readonly SiblingNote[] }[], runs: readonly AgentRun[] = []): string {
  const lines = items.map(({ run, reason, attempt, commits, blockers, qqWhy, evidence, ladder, siblings }) => {
    const made = commits?.length ? ` It already made its own commit${commits.length === 1 ? '' : 's'} ${commits.slice(0, 3).map((c) => c.short).join(', ')} (seen in git).` : ''
    const stage = (blockers?.length ? ` Every task of its request reads as delivered, but the delivery stage says: ${clip(blockers.join(' '), 240)}` : '') +
      (qqWhy ? ` Evani.App tried to start the shared review itself and couldn't: ${clip(qqWhy, 240).replace(/[.\s]+$/, '')}.` : '')
    const end = (run.end?.reason ? ` It ended: ${clip(run.end.reason, 160).replace(/[.\s]+$/, '')}.` : '') + made + stage +
      (evidenceCurrent(evidence, run) ? evidenceLine(evidence) : '')
    const step = blockedStep(run.plan)
    const noQQ = step && isReviewStep(run.plan!.milestones[step.index - 1]) && !blockers?.length && !qqWhy && recoveryReview(run, runs).status === 'off'
      ? ' QQloop is off for this task. No QQloop verdict is due. Verify the actual review criteria and the checks for the current revision. Use thread_edit with evidence only when all required work is complete.'
      : ''
    const blocked = step ? ` Its step ${step.index} "${clip(step.label, 60).replace(/"/g, "'")}" is marked blocked${step.why ? `: ${clip(step.why, 200).replace(/[.\s]+$/, '')}` : ' (no reason given)'}.${run.endedAt ? '' : ' It is still running.'}` : ''
    // Stopped by Evani.App or by the orchestrator, not by the user (stepBlock.ts othersHold): nothing waits on the user.
    const stopped = othersHold({ ...(run.end ? { end: run.end } : {}) })
      ? ` It was stopped by ${run.end?.by === 'orchestrator' ? 'you (the orchestrator)' : 'Evani.App'}, not by the user, so nothing waits on the user: if its work is still needed, start it again by name (thread_restart ${run.id}); if not, thread_archive it with one plain reason.`
      : ''
    const last = attempt >= RECOVERY_TRIES ? ` Last attempt (${attempt} of ${RECOVERY_TRIES}) before the user is asked.` : ` Attempt ${attempt} of ${RECOVERY_TRIES}.`
    // Held back by another task of its request: that task is the one to repair (its own ladder), then this one re-runs its step.
    const held = siblings?.length
      ? ` Its block is not its own: its request's combined review waits for ${siblings.map((x) => `${x.id}${x.task ? ` ("${clip(x.task, 80).replace(/"/g, "'")}")` : ''}, which is ${x.state}`).join('; ')}. ` +
        `Repair ${siblings.length === 1 ? 'that task' : 'those tasks'}, not this one: ${siblings.map((x) => siblingFix(x) + (x.ladder ? ` (its repair ladder: ${ladderNext(x.ladder, x.id)})` : '')).join('; ')}. ` +
        `Once ${siblings.length === 1 ? 'it has' : 'they have'} delivered or ${siblings.length === 1 ? 'is' : 'are'} archived, the review runs (Evani.App starts it itself once every remaining task has ended); thread_repair ${run.id}${step ? ` step ${step.index}` : ''} only if it doesn't.`
      : ''
    const rung = ladder && !held ? ` Repair ladder: ${ladderNext(ladder, run.id, step ? { index: step.index, label: step.label } : undefined)}.` : ''
    return `- ${run.id} ("${clip(run.task, 120).replace(/"/g, "'")}", ${run.worker}): ${reason}.${end}${stopped}${blocked}${noQQ}${held}${last}${rung}`
  })
  const anyBlocked = items.some(({ run }) => blockedStep(run.plan))
  const blockedHint = anyBlocked
    ? 'For a blocked step: sort out what it waits for if you can (a missing file, a failed command, a step to re-run, work it is held for that is now done), then tell its worker to carry on (SendMessage while it runs, thread_repair once it has ended). '
    : ''
  // Evani.App's own confirmation pass couldn't decide it (deliveryConfirmCore.ts): the orchestrator's judgement.
  const deliveryHint = items.some(({ reason }) => reason === 'delivery unconfirmed')
    ? 'For delivery unconfirmed: Evani.App could not confirm it by itself. Check the result (its report with get_thread, the files it changed, a check you run); if the work is done and works, record that with thread_edit delivered (one plain sentence on how you checked). If it is not done, thread_repair or thread_restart it. '
    : ''
  // Every task reads as delivered but the delivery stage is blocked (threadOverview.ts deliveryBlocks).
  const stageHint = items.some(({ reason, blockers }) => reason === DELIVERY_BLOCKED || (reason === REVIEW_NOT_RUN && !!blockers?.some((b) => !qqNotRunBlocker(b) && b !== INTEGRATION_UNVERIFIED)))
    ? 'For delivery blocked: is it really blocked, or was it delivered? Check its report (get_thread shows why it is blocked and the evidence), the files it changed and a quick check. If it was delivered, clear the block with thread_edit delivered (one plain sentence on how you checked). If it is really blocked, fix it (thread_repair, thread_restart, or a message to its worker). '
    : ''
  // The shared QQ review the user turned on never ran (threadOverview.ts deliveryBlocks, promptStages.ts qqNotRunBlocker).
  const reviewHint = items.some(({ reason }) => reason === REVIEW_NOT_RUN)
    ? "For shared review not run: the user turned QQloop on for this request, so its combined review must run; don't mark it delivered or skip it. " +
      'Evani.App runs that review itself once every task of the request has ended, with any of its tasks as owner, so no worker of yours has to ask for it (a researcher has no request_review, and a worker attached to another request is answered "QQloop is off"). ' +
      'If a task of the request is still running and is not a researcher, SendMessage it (it keeps its context) to call request_review with the combined summary and the files its request changed, and to put right what a refusal names (a missing or failing check: run it until it passes). ' +
      "If its line names a reason Evani.App couldn't start it, fix that reason if you can (a failing check: thread_repair the task that owns it); otherwise thread_edit cant_fix with one plain reason: for a review that never ran this files no error report and stops nothing, and the user gets one card whose Retry runs the review. " +
      `${QQ_NO_SKIP_RULE} `
    : ''
  return (
    `${HELP_LABEL_TAG} ${items.length === 1 ? 'This thread is' : `These ${items.length} threads are`} blocked or in Pending action in the Threads tab. Try to recover ${items.length === 1 ? 'it' : 'each one'} before the user is asked (meanwhile it shows as being checked):\n${lines.join('\n')}\n` +
    'Look with get_thread first. Then, for each: thread_repair re-runs its next open step; thread_restart carries it on from its last ticked step with its original task and plan; ' +
    'thread_edit ticks off steps that are already done (or renames it); thread_archive (with a reason) if it is finished or no longer needed, which also clears its ready card; or SendMessage to a worker you started. ' +
    blockedHint +
    deliveryHint +
    stageHint +
    reviewHint +
    'Follow the repair ladder for each (its line says the next rung): 1. fix what stopped it, ' + RETRY_RUNG + '; 2. if that fails, thread_restart fresh=true ' + FRESH_RUNG_NOTE + '; 3. if that fails too, thread_edit cant_fix (one plain reason): Evani.App files an error report, stops that task and shows the user one help card. ' +
    'Never skip a quality check to get past a step. Only when the user alone can decide (a choice, a sign-in, a payment, an approval), thread_edit cant_fix with needs_user: true: the help card at once. ' +
    "Don't redo finished work, and never repeat a paid, publish, deploy or install step without checking it first."
  )
}

export function createRecoveryDesk(deps: RecoveryDeps): RecoveryDesk {
  const log = (line: string) => deps.log?.(line)
  const sentAt = new Map<string, number[]>() // project: when messages went (the hourly cap)
  const timers = new Map<string, { at: number; cancel: () => void }>()
  const busy = new Set<string>()
  const again = new Set<string>()

  const entry = (by: RecoveryLogEntry['by'], action: string, text: string): RecoveryLogEntry => ({ at: deps.now(), by, action, text })
  // The repair ladder over every worker of its thread (shared/threadRecovery.ts ladderOf).
  const ladderFor = (projectId: string, run: AgentRun): RepairLadder => {
    const g = groupThreads([...deps.runs(projectId)]).find((t) => t.segments.some((s) => s.id === run.id))
    return ladderOf(g?.segments ?? [run], deps.now())
  }
  const siblingNotes = (projectId: string, list: readonly BlockingSibling[]): SiblingNote[] => list.map((s) => {
    const other = deps.runs(projectId).find((r) => r.id === s.id)
    return { ...s, ...(other ? { task: other.task, ladder: ladderFor(projectId, other) } : {}) }
  })
  // Its asks ran out: after rungs 1 and 2, rung 3 first (an error report, its work stopped), then the card.
  async function outOfAsks(projectId: string, item: NeedsHelpItem, rec: ThreadRecovery, why: string): Promise<void> {
    // Held back by another task of its request: the ladder is that task's, never this one's. Rung 3 (the error
    // report and the stop) goes to the blocking task once its own rungs 1 and 2 were tried; while they weren't,
    // no report at all: the card names the task and what clears it (restart or archive it).
    const siblings = item.siblings?.length ? siblingNotes(projectId, item.siblings) : []
    if (siblings.length) {
      const names = siblings.map((s) => `${s.task ? `"${clip(s.task, 60)}"` : 'another task'} (${s.id}, ${s.state})`).join(', ')
      const ready = siblings.find((s) => s.ladder?.next === 3 && !s.ladder.reported)
      const blocking = ready ? deps.runs(projectId).find((r) => r.id === ready.id) : undefined
      if (blocking && deps.reportStuck) {
        let id: string | null = null
        try {
          id = await deps.reportStuck(projectId, blocking, `${why} It holds back the combined review of ${item.run.id} ("${clip(item.run.task, 80)}").`)
        } catch (e) {
          log(`${blocking.id}: rung 3 report failed (${clip(e instanceof Error ? e.message : String(e), 200)})`)
        }
        escalate(projectId, item, rec, `${why} Its request's combined review waits for ${names}. Rung 3 of the repair ladder went to that task: ${id ? 'an error report was filed' : 'no error report could be kept'} and its work is stopped.`)
        return
      }
      escalate(projectId, item, rec, `${why} Its request's combined review waits for ${names}: restart that task or archive it if it is no longer needed. No error report: that task's own repairs weren't tried yet.`)
      return
    }
    const ladder = ladderFor(projectId, item.run)
    // Only its shared review waits (its work delivered): never rung 3. A review that hasn't passed isn't
    // stuck work (Evani.App re-ran an "issues" one once by itself already: qqAutoReviewCore.ts), so the
    // card offers Retry for the review; no error report, nothing stopped (report 15b51570, 2026-10-25).
    if (item.reason === REVIEW_NOT_RUN) {
      escalate(projectId, item, rec, why)
      return
    }
    if (ladder.next === 3 && !ladder.reported && deps.reportStuck) {
      let id: string | null = null
      try {
        id = await deps.reportStuck(projectId, item.run, why)
      } catch (e) {
        log(`${item.run.id}: rung 3 report failed (${clip(e instanceof Error ? e.message : String(e), 200)})`)
      }
      const fresh = deps.runs(projectId).find((r) => r.id === item.run.id) ?? item.run
      const now = fresh.recovery ?? rec
      escalate(projectId, { ...item, run: fresh }, { ...rec, ...keepLadder(now), reported: now.reported ?? deps.now() }, `${why} Rung 3 of the repair ladder: ${id ? 'an error report was filed' : 'no error report could be kept'} and its work is stopped.`)
      return
    }
    escalate(projectId, item, rec, why)
  }
  const save = (projectId: string, run: AgentRun, rec: ThreadRecovery) => {
    run.recovery = rec
    deps.setRecovery(projectId, run.id, rec)
  }

  function wake(projectId: string, at: number): void {
    const t = timers.get(projectId)
    if (t && t.at <= at) return
    t?.cancel()
    timers.set(projectId, {
      at,
      cancel: deps.schedule(at, () => {
        timers.delete(projectId)
        void desk.sweep(projectId)
      })
    })
  }

  function recent(projectId: string, now: number): number[] {
    const list = (sentAt.get(projectId) ?? []).filter((t) => now - t < HOUR)
    sentAt.set(projectId, list)
    return list
  }

  function escalate(projectId: string, item: NeedsHelpItem, rec: ThreadRecovery, why: string, kind?: BlockKind, failing?: boolean, pending?: PendingItem | null): void {
    // A card says it waits on you only with a real item: a 'human' block without one is the orchestrator's kind.
    const k = kind === 'human' && !pending ? undefined : kind
    const card = helpCardFor(item.reason, item.run, { attempts: rec.attempts, hold: why.startsWith('hold:') ? why : undefined, report: item.report, ...(k ? { kind: k } : {}), ...(failing ? { failing } : {}), ...(pending ? { pending } : {}), ...(item.qqWhy ? { qqWhy: item.qqWhy } : {}), ...(item.blockers ? { blockers: item.blockers } : {}) })
    const text = why.startsWith('hold:') ? `Shown to you: ${why.slice(5).trim()}` : why
    // A delivery card says what Evani.App checked itself and what was missing (deliveryEvidence.ts).
    const ev = rec.evidence
    const shown = !pending && SELF_CHECKED.has(item.reason) && evidenceCurrent(ev, item.run) ? cardWithEvidence(card, ev) : card
    save(projectId, item.run, { ...rec, state: 'escalated', escalatedAt: deps.now(), card: shown, log: addLog(rec.log, entry('evani', 'escalated', text)) })
    log(`${item.run.id}: help card (${text})`)
  }

  // Its card said it waits on you, but nothing real is pending (a stale pause, an old card from
  // before a restart): tell its worker to carry on, once, and say so in one plain note. Returns the
  // record: 'trying' (it was told; the orchestrator's usual wait follows), or 'waiting' when the
  // message couldn't go (the orchestrator is asked instead). Never answers or allows anything.
  // `why` 'closed': the question or request its card named is no longer open (answered or withdrawn).
  async function carryOnByItself(projectId: string, item: NeedsHelpItem, rec: ThreadRecovery, now: number, why: 'closed' | 'none' = 'none'): Promise<ThreadRecovery> {
    const run = item.run
    const said = why === 'closed' ? 'The question it waited on is no longer open, so Evani.App told it to carry on by itself.' : 'Nothing was waiting on you, so Evani.App told it to carry on by itself.'
    const next: ThreadRecovery = { ...rec, state: 'trying', askedAt: now, card: undefined, selfResumed: now, log: addLog(rec.log, entry('evani', 'self-resumed', said)) }
    save(projectId, run, next)
    try {
      await deps.carryOn!(projectId, run, carryOnText(run, why))
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      log(`${run.id}: could not carry it on by itself (${clip(why, 200)})`)
      const back: ThreadRecovery = { ...next, state: 'waiting', askedAt: undefined, log: addLog(next.log, entry('evani', 'self-resume-failed', `Could not tell it to carry on (${clip(why, 160)}): the orchestrator is asked instead.`)) }
      save(projectId, run, back)
      return back
    }
    log(`${run.id}: carried on by itself (nothing was waiting on you)`)
    try {
      deps.notice?.(projectId, carriedOnNote(run), run)
    } catch {
      // The note is best effort; the thread already carries on.
    }
    wake(projectId, now + RECOVERY_WAIT_MS)
    return next
  }

  // Ends the confirmation pass already looked at this run (runId: endedAt), besides the saved mark.
  const looked = new Map<string, number>()

  // The confirmation pass, once per end of each "delivery unconfirmed" thread. Returns the threads
  // it re-ran (not the orchestrator's to recover now) and those whose checks still fail (card at once).
  async function confirmPass(projectId: string): Promise<{ rerun: Set<string>; failing: Set<string> }> {
    const rerun = new Set<string>()
    const failing = new Set<string>()
    if (!deps.confirm || !deps.unconfirmed) return { rerun, failing }
    let checked = 0
    let confirmed = 0
    for (const run of await deps.unconfirmed(projectId)) {
      const end = run.endedAt
      // Once per end; again (once per start of the app) when its saved check only said it was still
      // running in the background: its result may be in its transcript by now (doneGateCore.ts).
      if (!end || run.archived || looked.get(run.id) === end || (run.deliveryChecked === end && !checkStillRunning(run.check))) continue
      looked.set(run.id, end)
      checked++
      let outcome: ConfirmOutcome
      try {
        outcome = await deps.confirm(projectId, run)
      } catch (e) {
        log(`${run.id}: confirmation pass failed (${e instanceof Error ? e.message : String(e)})`)
        continue
      }
      if (outcome === 'confirmed') confirmed++
      else if (outcome === 'rerun') rerun.add(run.id)
      else if (outcome === 'failing') failing.add(run.id)
    }
    if (checked) log(`delivery: re-checked ${checked} unconfirmed, confirmed ${confirmed}`)
    return { rerun, failing }
  }

  async function sweepOnce(projectId: string): Promise<void> {
    const now = deps.now()
    const pass = await confirmPass(projectId)
    const items = (await deps.needsHelp(projectId)).filter((i) => !pass.rerun.has(i.run.id))
    const inHelp = new Set(items.map((i) => i.run.id))

    // Left Needs help: recovered (the orchestrator was on it) or settled (its card is done with).
    for (const run of deps.runs(projectId)) {
      const rec = run.recovery
      if (!rec || inHelp.has(run.id)) continue
      // It left only because Evani.App is starting its review (report 0ad1b492: "recovered", then "shared review not
      // run", twice over, with nothing having moved): it stays as it is until the review has an outcome.
      if ((rec.state === 'trying' || rec.state === 'waiting') && rec.reason === REVIEW_NOT_RUN && deps.reviewWaits?.(projectId, run)) continue
      if ((rec.state === 'trying' || rec.state === 'waiting') && deps.awaiting?.(projectId, run)) {
        save(projectId, run, { ...rec, state: 'recovered', recoveredAt: now, log: addLog(rec.log, entry('evani', 'waiting', 'Waiting for other work: it waits for another thread to finish.')) })
        log(`${run.id}: waiting for other work`)
      } else if (rec.state === 'trying' || rec.state === 'waiting') {
        const text = rec.attempts ? `Recovered: it left Pending action after the orchestrator's attempt ${rec.attempts} of ${RECOVERY_TRIES}.` : 'It left Pending action before the orchestrator was asked.'
        save(projectId, run, { ...rec, state: 'recovered', recoveredAt: now, log: addLog(rec.log, entry('evani', 'recovered', text)) })
        log(`${run.id}: recovered`)
      } else if (rec.state === 'escalated') {
        save(projectId, run, { ...rec, state: 'recovered', recoveredAt: now, card: undefined, log: addLog(rec.log, entry('evani', 'settled', 'It left Pending action: its help card is done with.')) })
      }
    }

    const due: { item: NeedsHelpItem; rec: ThreadRecovery }[] = []
    for (const item of items) {
      const run = item.run
      let rec = run.recovery
      const prior = Math.min(run.orchestratorAsks ?? 0, RECOVERY_TRIES)
      if (!rec || (rec.state === 'recovered' && now - (rec.recoveredAt ?? 0) >= RECOVERY_RESET_MS)) {
        // New to Needs help (or fine for a day since its last recovery): a fresh count, less the check-ins it already had.
        rec = { reason: item.reason, since: now, attempts: prior, state: 'waiting', log: addLog(rec?.log, entry('evani', 'needs-help', `In Pending action: ${item.reason}.${prior ? ` The orchestrator was already asked ${times(prior)} when it ended.` : ''}`)), ...keepLadder(rec) }
        save(projectId, run, rec)
      } else if (rec.state === 'recovered') {
        // Back within a day: its count carries on, unless the last attempt got it moving (more steps
        // done or commits made since that ask): then a fresh count, but at most RECOVERY_DAY_ASKS asks a day.
        const carried = Math.max(rec.attempts, prior)
        const moved = rec.progressAtAsk !== undefined && progressOf(item) > rec.progressAtAsk
        const today = Math.max((rec.asks ?? []).filter((t) => now - t < RECOVERY_RESET_MS).length, rec.attempts)
        const attempts = moved ? Math.min(carried, Math.max(prior, today - (RECOVERY_DAY_ASKS - RECOVERY_TRIES))) : carried
        const said = attempts < carried ? ` It got going again after the last attempt (more done since), so the orchestrator gets ${times(RECOVERY_TRIES - attempts)} more.` : ''
        rec = { ...rec, reason: item.reason, since: now, state: 'waiting', attempts, log: addLog(rec.log, entry('evani', 'needs-help', `Back in Pending action: ${item.reason}.${said}`)) }
        save(projectId, run, rec)
      }
      // Really broken: its checks still fail after it was asked to fix them. The card, at once.
      if (pass.failing.has(run.id)) {
        escalate(projectId, item, rec, 'Shown to you: its checks still fail after it was asked to fix them.', undefined, true)
        continue
      }
      const pending = deps.pending?.(projectId, run) ?? null
      // Its work is done, with proof Evani.App saw itself (its final report, and its own commit for an
      // open release step): its plan is ticked off and it settles as delivered, card or not. Never asked again.
      if (!pending && deps.finish && provenDone(item)) {
        const short = item.commits?.[0]?.short
        const why = short ? `done: final report and its own commit ${short}` : 'done: final report'
        save(projectId, run, { ...rec, state: 'recovered', recoveredAt: now, card: undefined, log: addLog(rec.log, entry('evani', 'done', short ? `Done: its final report arrived and its own commit ${short} is in git, so its open steps were ticked off.` : 'Done: its final report arrived, so its open steps were ticked off.')) })
        deps.finish(projectId, run, tickedPlan(run.plan!, now), why)
        log(`${run.id}: ${why}`)
        continue
      }
      if (rec.state === 'escalated') {
        const card = rec.card
        // Its card names what really waits on you now (a question that came after the card, say).
        if (pending) {
          if (card?.waitsOn !== pending.kind || card?.askId !== pending.askId) escalate(projectId, item, rec, `hold: ${pending.text || pending.kind}`, 'human', false, pending)
          continue
        }
        if (!claimsWaitOnYou(card) || deps.transient?.(projectId, run) || deps.hold(projectId, run)) continue
        // The card says it waits on you, but nothing is (its question was answered or withdrawn, or the stop or pause
        // was never yours): carry it on by itself, once (a question card raised after its last carry-on is a new wait,
        // so answering that carries it on again). A stop or pause of Evani.App's or the orchestrator's is never lifted
        // here (ORCH-30 "auto: never"): that goes straight to the orchestrator, which may restart it by name.
        const mayCarry = !rec.selfResumed || (!!card?.askId && (rec.escalatedAt ?? 0) > rec.selfResumed)
        if (mayCarry && deps.carryOn && !othersHold({ ...(run.end ? { end: run.end } : {}), paused: !!run.paused })) {
          rec = await carryOnByItself(projectId, item, rec, now, card?.askId ? 'closed' : 'none')
          if (rec.state === 'trying') continue
        } else {
          // Already carried on once: still stuck, with nothing of yours pending. The orchestrator's
          // to recover (its tries left), or a plain card that doesn't claim it waits on you.
          rec = { ...rec, state: 'waiting', card: undefined, log: addLog(rec.log, entry('evani', 'reclassified', othersHold({ ...(run.end ? { end: run.end } : {}), paused: !!run.paused }) ? 'Its card said it waited on you, but it was stopped or paused by Evani.App or the orchestrator, not by you: handed to the orchestrator.' : 'Its card said it waited on you, but nothing was pending: back to the orchestrator.')) }
          save(projectId, run, rec)
        }
      }
      if (pending) {
        escalate(projectId, item, rec, `hold: ${pending.text || pending.kind}`, 'human', false, pending)
        continue
      }
      // Evani.App's own pause: its resume flow carries it on (no card meanwhile); the next activity change sweeps again.
      const paused = deps.transient?.(projectId, run)
      if (paused) {
        log(`${run.id}: waits for Evani.App's pause to end (${paused})`)
        continue
      }
      const hold = deps.hold(projectId, run)
      if (hold) {
        escalate(projectId, item, rec, `hold: ${hold}`)
        continue
      }
      const waitUntil = rec.state === 'trying' && rec.askedAt !== undefined ? rec.askedAt + RECOVERY_WAIT_MS : 0
      if (waitUntil > now) {
        wake(projectId, waitUntil)
        continue
      }
      // Its work is done but its delivery is unconfirmed or blocked: checked here first, with no model
      // call, at most once per attempt. All matching: confirmed, with no orchestrator turn and no card.
      // Otherwise what was checked and what was missing goes into the orchestrator's message and the card.
      if (SELF_CHECKED.has(item.reason) && deps.verifyDelivery && !(evidenceCurrent(rec.evidence, run) && now - rec.evidence.at < RECOVERY_WAIT_MS)) {
        let ev: DeliveryEvidence | null = null
        try {
          ev = await deps.verifyDelivery(projectId, item)
        } catch (e) {
          log(`${run.id}: delivery self-check failed (${clip(e instanceof Error ? e.message : String(e), 200)})`)
        }
        if (ev) {
          if (ev.verdict === 'match' && selfConfirmable(item) && deps.confirmDelivered) {
            const why = confirmedWhy(ev)
            deps.confirmDelivered(projectId, item, why)
            save(projectId, run, { ...rec, state: 'recovered', recoveredAt: now, card: undefined, evidence: ev, log: addLog(rec.log, entry('evani', 'confirmed', `Delivery confirmed by the orchestrator's own check (no model call). ${why}`)) })
            log(`${run.id}: delivery confirmed by the self-check`)
            continue
          }
          const said = ev.verdict === 'match' ? 'everything it could check matched, but the delivery stage needs the orchestrator' : evidenceGap(ev)
          rec = { ...rec, evidence: ev, log: addLog(rec.log, entry('evani', 'self-checked', `Checked it itself first (no model call): ${said}.`)) }
          save(projectId, run, rec)
        }
      }
      if (rec.attempts >= RECOVERY_TRIES) {
        await outOfAsks(projectId, item, rec, `Shown to you: the orchestrator was asked ${times(rec.attempts)} and it still can't go on.`)
        continue
      }
      // A leftover from long ago waits until the orchestrator is running anyway (never opened just for it).
      const enteredAt = Math.max(run.endedAt ?? 0, run.lastAt ?? 0) || rec.since
      if (rec.attempts === 0 && now - enteredAt > OLD_MS && !deps.canSendNow(projectId)) continue
      due.push({ item, rec })
    }

    // First attempts go before second ones when the hourly cap bites (stable: list order otherwise).
    due.sort((a, b) => a.rec.attempts - b.rec.attempts)
    while (due.length) {
      const sent = recent(projectId, now)
      if (sent.length >= MAX_PER_HOUR) {
        wake(projectId, sent[0] + HOUR)
        log(`hourly cap reached; ${due.length} thread(s) wait`)
        break
      }
      const batch = due.splice(0, BATCH_MAX)
      const asked = batch.map(({ item, rec }) => {
        const attempt = rec.attempts + 1
        const next: ThreadRecovery = { ...rec, state: 'trying', attempts: attempt, askedAt: now, progressAtAsk: progressOf(item), asks: [...(rec.asks ?? []), now].slice(-RECOVERY_DAY_ASKS), log: addLog(rec.log, entry('evani', 'asked', `Asked the orchestrator to recover it (attempt ${attempt} of ${RECOVERY_TRIES}).`)) }
        save(projectId, item.run, next)
        return { item, rec: next, attempt }
      })
      sent.push(now)
      try {
        await deps.askOrchestrator(projectId, recoveryMessage(asked.map((a) => ({ run: a.item.run, reason: a.item.reason, attempt: a.attempt, ladder: ladderFor(projectId, a.item.run), ...(a.item.siblings?.length ? { siblings: siblingNotes(projectId, a.item.siblings) } : {}), ...(a.item.commits ? { commits: a.item.commits } : {}), ...(a.item.blockers ? { blockers: a.item.blockers } : {}), ...(a.item.qqWhy ? { qqWhy: a.item.qqWhy } : {}), ...(a.rec.evidence ? { evidence: a.rec.evidence } : {}) })), deps.runs(projectId)), asked.map((a) => a.item.run))
        wake(projectId, now + RECOVERY_WAIT_MS)
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e)
        for (const a of asked) escalate(projectId, a.item, a.rec, `Shown to you: Evani.App couldn't ask the orchestrator (${clip(why, 200)}).`)
      }
    }
  }

  const desk: RecoveryDesk = {
    async sweep(projectId) {
      if (busy.has(projectId)) {
        again.add(projectId)
        return
      }
      busy.add(projectId)
      try {
        do {
          again.delete(projectId)
          await sweepOnce(projectId)
        } while (again.has(projectId))
      } catch (e) {
        log(`sweep failed: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        busy.delete(projectId)
      }
    },
    stepBlocked(projectId, runId, input) {
      const run = deps.runs(projectId).find((r) => r.id === runId)
      // Stage 5 S1: a recorded wait holds it (the plan tool doesn't raise a wait here; this guards older paths).
      if (!run || heldWait(run)) return
      const now = deps.now()
      const old = run.recovery
      // Already on it, or its card is already up: one count, nothing on top.
      if (old && (old.state === 'waiting' || old.state === 'trying' || old.state === 'escalated')) {
        save(projectId, run, { ...old, log: addLog(old.log, entry('evani', 'step-blocked', `Step "${clip(input.label, 60)}" was marked blocked again.`)) })
        return
      }
      // The check-ins it already had when it ended count too (AgentRun.orchestratorAsks), and so do the
      // attempts of a recovery less than a day ago: at most RECOVERY_TRIES in all, never a fresh count.
      const prior = Math.min(run.orchestratorAsks ?? 0, RECOVERY_TRIES)
      const fresh = !old || now - (old.recoveredAt ?? 0) >= RECOVERY_RESET_MS
      const attempts = Math.max(fresh ? 0 : (old?.attempts ?? 0), prior)
      const said = `Step "${clip(input.label, 60)}" was marked blocked${input.why ? `: ${clip(input.why, 160)}` : ''}.`
      const rec: ThreadRecovery = { reason: 'blocked', since: now, attempts, state: 'waiting', log: addLog(old?.log, entry('evani', 'step-blocked', said)), ...keepLadder(old) }
      save(projectId, run, rec)
      const item: NeedsHelpItem = { run: { ...run, plan: input.plan }, reason: 'blocked', report: run.summary }
      if (input.genuine) {
        escalate(projectId, item, rec, `hold: ${input.genuine.reason}`, input.genuine.kind, false, input.genuine.pending)
        run.recovery = item.run.recovery
        return
      }
      if (attempts >= RECOVERY_TRIES) {
        // Its card at once, as before; after rungs 1 and 2 the report and the stop come first (rung 3).
        const why = `Shown to you: the orchestrator was asked ${times(attempts)} and it still can't go on.`
        const ladder = ladderFor(projectId, run)
        // Rung 3 goes through the sweep (next tick, once the blocked plan is saved): it knows whether another task of
        // its request holds it back, and then the ladder is that task's, never this one's (outOfAsks).
        if (ladder.next === 3 && !ladder.reported && deps.reportStuck) wake(projectId, now)
        else {
          escalate(projectId, item, rec, why)
          run.recovery = item.run.recovery
        }
        return
      }
      log(`${run.id}: step blocked; asking the orchestrator now`)
      // At once: the sweep runs on the next tick, after the blocked plan is saved (never the debounce).
      wake(projectId, now)
    },
    giveUp(projectId, runId, reason) {
      const run = deps.runs(projectId).find((r) => r.id === runId)
      if (!run) return false
      const now = deps.now()
      const old = run.recovery
      const said = clip(reason, 300)
      const live = old && old.state !== 'recovered'
      const base: ThreadRecovery = live ? old : { reason: blockedStep(run.plan) ? 'blocked' : old?.reason || 'pending action', since: now, attempts: 0, state: 'waiting', log: old?.log ?? [], ...keepLadder(old) }
      const rec: ThreadRecovery = { ...base, attempts: Math.max(base.attempts, 1), log: addLog(base.log, entry('orchestrator', 'cant-fix', `Can't fix it: ${said}`)) }
      const item: NeedsHelpItem = { run, reason: rec.reason, report: run.summary }
      escalate(projectId, item, rec, `Shown to you: the orchestrator can't fix it (${said}).`)
      // The orchestrator's own words go under the card's Details.
      const card = run.recovery?.card
      if (card) save(projectId, run, { ...run.recovery!, card: { ...card, details: [card.details, `The orchestrator: ${said}`].filter(Boolean).join('\n') } })
      return true
    },
    noteAction(projectId, runId, action, text) {
      const run = deps.runs(projectId).find((r) => r.id === runId)
      if (!run) return
      const now = deps.now()
      const rec: ThreadRecovery = run.recovery ?? { reason: '', since: now, attempts: 0, state: 'recovered', recoveredAt: now, log: [] }
      save(projectId, run, { ...rec, log: addLog(rec.log, entry('orchestrator', action, text)) })
    },
    sent: (projectId) => [...(sentAt.get(projectId) ?? [])]
  }
  return desk
}
