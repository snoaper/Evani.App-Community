// A thread in Pending action goes to the orchestrator first: it gets at most RECOVERY_TRIES bounded
// attempts to get the thread going (src/main/threadRecoveryCore.ts sends them). Only when those
// fail, or when only you can sort it out, does the thread show its help card: one sentence on what
// is stuck, one on the help it needs, and one button (the Threads tab's Pending action section and the
// thread's own view). Saved on the run as AgentRun.recovery (optional; older threads have none),
// with a short log of what Evani.App and the orchestrator did.
//
// Pure: no Electron (tests/threadRecovery.test.mjs). The renderer uses it too.

import type { AgentRun } from './types'
import type { DeliveryEvidence } from './deliveryEvidence'
import { unmetTicks } from './doneCheck'
import { unfinishedPlan } from './workerEnd'
import { ORCHESTRATOR_TRIES } from './threadHelp'
import { blockedStep, blockWords, classifyBlock, ownerResumeDue, pendingWords, type BlockKind, type PendingItem, type PendingKind } from './stepBlock'
import { FRESH_RUNG_NOTE } from './bible/orchestration' // words: the Evani Bible

// The same bound as the other orchestrator check-ins: two, then you.
export const RECOVERY_TRIES = ORCHESTRATOR_TRIES
// How long the orchestrator has after each attempt before the next one (or your card).
export const RECOVERY_WAIT_MS = 10 * 60_000
// After a recovery, attempts start again from zero only once it has stayed fine this long.
export const RECOVERY_RESET_MS = 24 * 3600_000
export const RECOVERY_LOG_KEPT = 12

// Its tasks all read as delivered, but its request's shared delivery stage is still blocked for
// delivery evidence (src/shared/threadOverview.ts deliveryBlocks): the orchestrator checks it first.
export const DELIVERY_BLOCKED = 'delivery blocked'
// Its tasks all read as delivered, but the shared QQ review the user turned on for its request never
// ran (or went stale, or its issues are still open): nothing runs it by itself, so the orchestrator
// gets its worker to call request_review (src/shared/promptStages.ts qqNotRunBlocker).
export const REVIEW_NOT_RUN = 'shared review not run'

// Why a thread is in Pending action: promptGroups.ts childProgress's label for it (or DELIVERY_BLOCKED, REVIEW_NOT_RUN).
export type RecoveryReason =
  | 'cancelled'
  | 'blocked'
  | 'failed or interrupted'
  | 'unfinished'
  | 'partly delivered'
  | 'needs changes'
  | 'review incomplete'
  | 'delivery unconfirmed'
  | string

// resume: the owner's own Pause (stepBlock.ts ownerResumeDue): its button resumes the job (jobPause.ts), as his Resume does.
export type RecoveryAction = 'reply' | 'tryAgain' | 'review' | 'answer' | 'resume'

export interface HelpCard {
  stuck: string // one sentence: what is stuck
  help: string // one sentence: the help it needs
  action: RecoveryAction // the one button
  details?: string // technical detail (the worker's own words), shown only in a closed Details section
  // It waits on something real of yours (src/shared/stepBlock.ts PendingItem): which kind, and the
  // question or request card its Answer button opens. Unset on cards that don't claim to wait on you.
  waitsOn?: PendingKind
  askId?: string
}

export interface RecoveryLogEntry {
  at: number
  by: 'evani' | 'orchestrator'
  action: string // e.g. "asked", "recovered", "escalated", "thread_repair"
  text: string // plain words
}

export interface ThreadRecovery {
  reason: RecoveryReason
  since: number // when it was first seen in Needs help (this time round)
  attempts: number // orchestrator attempts so far (0..RECOVERY_TRIES)
  askedAt?: number // when the orchestrator was last asked
  state: 'waiting' | 'trying' | 'recovered' | 'escalated' // waiting: queued for the orchestrator
  recoveredAt?: number
  escalatedAt?: number
  card?: HelpCard // only once escalated
  log: RecoveryLogEntry[] // newest last, at most RECOVERY_LOG_KEPT
  restarts?: number[] // when thread_restart / thread_repair ran (the 24 h cap; rung 1 of the repair ladder)
  // The repair ladder's later rungs (src/main/threadRepairCore.ts ladderOf), counted over every worker
  // of the thread. Older records have neither: their ladder starts from rung 1 (no migration needed).
  fresh?: number[] // when thread_restart fresh closed it and started a fresh worker with a note (rung 2)
  reported?: number // when the error report was filed and its work stopped (rung 3)
  // A new ladder from this time: a thread stopped at rung 3 and picked back up on purpose (thread_restore, or
  // thread_repair / thread_restart once its cause was fixed) starts again from rung 1. Earlier tries stay in
  // `restarts`, `fresh` and `reported` for the record, but no longer count (ladderOf), so rung 3 doesn't fire
  // again at the next stall.
  ladderFrom?: number
  originalTask?: string // its task before thread_edit renamed it (a restart keeps the original)
  // When Evani.App carried it on by itself because its card said it waited on you but nothing
  // was (threadRecoveryCore.ts): once only; after that it is the orchestrator's, then a plain card.
  selfResumed?: number
  // Its progress (steps done plus its own commits) when the orchestrator was last asked, and when
  // each ask went (newest last, at most RECOVERY_DAY_ASKS). Back in Needs help with more progress
  // than at the last ask, the attempt worked: a fresh count, at most RECOVERY_DAY_ASKS asks a day.
  // Older records have neither: their count carries on, as before.
  progressAtAsk?: number
  asks?: number[]
  // Its work is done but its delivery unconfirmed or blocked: what Evani.App checked itself, with no
  // model call, and what was missing (src/shared/deliveryEvidence.ts). The orchestrator's message
  // and the help card say it.
  evidence?: DeliveryEvidence
}

// At most this many orchestrator asks a thread in a day, however often it gets moving again.
export const RECOVERY_DAY_ASKS = 2 * RECOVERY_TRIES

export const addLog = (log: readonly RecoveryLogEntry[] | undefined, e: RecoveryLogEntry): RecoveryLogEntry[] => [...(log ?? []), e].slice(-RECOVERY_LOG_KEPT)

// ---- The repair ladder (the owner's order for a stuck step, 2026-10-24) ----
// 1. fix it and retry: its own worker re-runs the step (thread_repair, or thread_restart);
// 2. if that doesn't work, close it and start a fresh worker with notes (thread_restart fresh; ORCH-22);
// 3. if that fails too, file an error report and stop the work for that task (thread_edit cant_fix;
//    the help desk does it itself when its asks run out after rungs 1 and 2).
// A quality check is never skipped to get past a step. Counted over every worker of the thread (a
// fresh worker carries the thread on), within a day, like the restart cap.
export const LADDER_WINDOW_MS = 24 * 3600_000
export interface RepairLadder {
  retried: number // rung 1 tries in the window
  fresh: number // rung 2 fresh workers in the window
  reported: boolean // rung 3 done
  next: 1 | 2 | 3
}
// A rung-2 mark counts only when a fresh worker really started for it: a worker of the thread whose start is at or after
// the mark (less this much for clocks). 2026-12-07, Evani.commons column 150: a fresh start refused because the old session
// was still closing was marked anyway, and every later fresh start was refused "a fresh worker already took it on" while
// the thread had only its one worker, a dead end. The worker list decides, never the counter alone.
export const FRESH_MARK_SLACK_MS = 60_000
// `segments`: every worker of the thread (shared/threadChain.ts groupThreads). With their starts known (startedAt), a
// rung-2 mark no worker started for is not counted; records without starts count every mark, as before.
export function ladderOf(segments: readonly (Pick<AgentRun, 'recovery'> & Partial<Pick<AgentRun, 'startedAt'>>)[], now: number): RepairLadder {
  // The newest new-ladder mark over every worker of the thread (ladderFrom): only tries since then count.
  const from = segments.reduce((m, s) => Math.max(m, s.recovery?.ladderFrom ?? 0), 0)
  const counts = (t: number) => now - t < LADDER_WINDOW_MS && t >= from
  const within = (list: readonly number[] | undefined) => (list ?? []).filter(counts).length
  const retried = segments.reduce((n, s) => n + within(s.recovery?.restarts), 0)
  const starts = segments.map((s) => s.startedAt).filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
  const started = (t: number) => !starts.length || starts.some((s) => s >= t - FRESH_MARK_SLACK_MS)
  const fresh = segments.reduce((n, s) => n + (s.recovery?.fresh ?? []).filter((t) => counts(t) && started(t)).length, 0)
  const reported = segments.some((s) => !!s.recovery?.reported && counts(s.recovery.reported))
  return { retried, fresh, reported, next: !retried ? 1 : !fresh ? 2 : 3 }
}
// The next rung in plain words for the orchestrator (`id`: the thread's latest worker).
import { ladderNext } from './bible/orchestration' // words: the Evani Bible
export { ladderNext }
// The ladder's fields a recovery record keeps when it is started afresh.
export const keepLadder = (rec: ThreadRecovery | undefined): Pick<ThreadRecovery, 'restarts' | 'fresh' | 'reported' | 'ladderFrom' | 'originalTask'> => ({
  ...(rec?.restarts ? { restarts: rec.restarts } : {}),
  ...(rec?.fresh ? { fresh: rec.fresh } : {}),
  ...(rec?.reported ? { reported: rec.reported } : {}),
  ...(rec?.ladderFrom ? { ladderFrom: rec.ladderFrom } : {}),
  ...(rec?.originalTask ? { originalTask: rec.originalTask } : {})
})

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const sentence = (s: string): string => s.replace(/[.\s]+$/, '') + '.'

type CardRun = Pick<AgentRun, 'plan' | 'summary' | 'check' | 'end'>

// The help card for a thread in Pending action: plain words, one sentence each, one button.
// `pending`: something real waits on you for it (a question, a permission, a held change, a resume):
// the card names that item, and its button opens the item's own card when it has one.
export function helpCardFor(reason: RecoveryReason, run: CardRun, o: { attempts: number; hold?: string; report?: string; kind?: BlockKind; failing?: boolean; pending?: PendingItem | null; qqWhy?: string; blockers?: readonly string[] } = { attempts: 0 }): HelpCard {
  const tried = o.hold ? '' : o.attempts >= RECOVERY_TRIES ? ` and the orchestrator couldn't sort it out after ${RECOVERY_TRIES} tries` : o.attempts ? " and the orchestrator couldn't sort it out" : ''
  const why = clip(run.end?.reason, 160).replace(/[.\s]+$/, '')
  if (o.pending) {
    const p = o.pending
    const step = blockedStep(run.plan)
    const words = pendingWords(p)
    const raw = step?.why || run.end?.reason || ''
    const details = [step ? `Step ${step.index}: ${step.label}` : '', raw ? `Its words: ${clip(raw, 400)}` : '', p.text ? `Waiting on: ${clip(p.text, 400)}` : ''].filter(Boolean).join('\n')
    return {
      stuck: step ? words.stuck.replace(/^It /, `Its step "${clip(step.label, 48)}" `).replace(/^You said no /, `For its step "${clip(step.label, 48)}", you said no `) : words.stuck,
      help: words.help,
      action: p.askId ? 'answer' : p.kind === 'resume' && p.how === 'pause' ? 'resume' : 'reply',
      waitsOn: p.kind,
      ...(p.askId ? { askId: p.askId } : {}),
      ...(details ? { details } : {})
    }
  }
  switch (reason) {
    case 'cancelled':
      return { stuck: sentence(`It was stopped before it finished${tried}`), help: 'Reply to pick it back up where it left off, or archive it if it is no longer needed.', action: 'reply' }
    case 'blocked': {
      // A blocked plan step (src/shared/stepBlock.ts): plain words by kind; its own words under Details.
      const step = blockedStep(run.plan)
      if (!step) return { stuck: sentence(`It can't carry on by itself${why ? `: ${why}` : ''}${tried}`), help: 'Tell it how to go on, or make the decision it is waiting for.', action: 'reply' }
      const raw = step.why || run.end?.reason || ''
      const words = blockWords(o.kind ?? classifyBlock(raw).kind, raw, tried)
      const stuck = words.stuck.replace(/^It /, `Its step "${clip(step.label, 48)}" `)
      const details = [`Step ${step.index}: ${step.label}`, raw ? `Its words: ${clip(raw, 400)}` : '', o.hold ? `Held: ${clip(o.hold.replace(/^hold:\s*/, ''), 200)}` : ''].filter(Boolean).join('\n')
      return { stuck, help: words.help, action: 'reply', details }
    }
    case 'failed or interrupted': {
      const failed = run.end?.kind === 'failed'
      return {
        stuck: sentence(`It stopped part-way${why ? ` (${why})` : ''}${tried}`),
        help: failed ? 'Press Try again to pick it back up where it left off, or reply with what to do instead.' : 'Reply to pick it back up where it left off, or archive it if it is no longer needed.',
        action: failed ? 'tryAgain' : 'reply'
      }
    }
    case 'unfinished': {
      const open = unfinishedPlan(run.plan)
      const list = open.length ? `: ${clip(open.join('; '), 120)}` : ''
      return { stuck: sentence(`It ended with ${open.length || 'some'} plan step${open.length === 1 ? '' : 's'} still open${list}${tried}`), help: 'Reply to tell it to finish them, or archive it if the work is already done.', action: 'reply' }
    }
    case 'partly delivered': {
      const miss = unmetTicks(o.report ?? run.summary, run.check)[0]
      return { stuck: sentence(`Its report says part of the work isn't done${miss ? `: ${clip(miss.text, 120)}` : ''}${tried}`), help: 'Open it, read what is missing, and reply with what to do, or accept it as it is.', action: 'review' }
    }
    case 'needs changes':
      return { stuck: sentence(`It was sent back for changes that aren't made yet${tried}`), help: 'Reply with the changes you want, or accept it as it is.', action: 'reply' }
    case 'review incomplete':
      return { stuck: sentence(`Its review didn't pass${tried}`), help: 'Open it and look at the open review points, then reply with what to fix or accept it.', action: 'review' }
    case 'delivery unconfirmed':
      // Its checks still fail after the confirmation pass asked it to fix them (deliveryConfirmCore.ts).
      if (o.failing) return { stuck: "It finished, but its checks still fail after it was asked to fix them.", help: 'Open it and read what still fails, then reply with what to do, or accept it as it is.', action: 'review' }
      return { stuck: sentence(`It finished, but nothing confirmed that its work is done (no final report or no passing check)${tried}`), help: 'Open it and check the result works, then mark it done, or reply to ask it to run its checks.', action: 'review' }
    case DELIVERY_BLOCKED:
      // Every task reads as delivered, but the request's delivery stage stays blocked (threadOverview.ts deliveryBlocks).
      return { stuck: sentence(`Its work reads as delivered, but its delivery could not be confirmed${tried}`), help: 'Open it and check the result works, then reply with what to do, or accept it as it is.', action: 'review' }
    case REVIEW_NOT_RUN:
      // Its review ran and found things that are still open: not a review that never ran.
      // Evani.App has already re-run it once by itself (qqAutoReviewCore.ts issuesRerunDue): Retry runs it again.
      if (o.blockers?.includes('Parent QQ is issues.')) return { stuck: sentence(`Its work is done, but its review still finds things that aren't fixed${tried}`), help: 'Open it and look at the open review points, then reply with what to fix, press Retry on its request in Threads to run the review again, or accept it.', action: 'review' }
      // It ran, then what it read changed; the re-check Evani.App starts by itself couldn't run (never "never ran").
      if (o.blockers?.includes('Parent QQ is stale.')) return { stuck: sentence(`Its work changed after its review, and its re-check couldn't run${o.qqWhy ? `: ${clip(o.qqWhy, 160).replace(/[.\s]+$/, '')}` : ''}${tried}`), help: 'Press Retry on its request in Threads to run the re-check now.', action: 'reply', ...(o.qqWhy ? { details: `Last reason: ${clip(o.qqWhy, 400)}` } : {}) }
      // Evani.App tried to start it by itself and couldn't (qqAutoReviewCore.ts): the reason, in plain words.
      if (o.qqWhy) return { stuck: sentence(`Its work is done, but its review couldn't start: ${clip(o.qqWhy, 160).replace(/[.\s]+$/, '')}${tried}`), help: 'Press Retry on its request in Threads to start the review again.', action: 'reply', details: `Evani.App tried to start the review itself and stopped after its retries. Last reason: ${clip(o.qqWhy, 400)}` }
      return { stuck: sentence(`Its work is done, but the review you turned on for it never ran${tried}`), help: 'Press Retry on its request in Threads to run its review now.', action: 'reply' }
    default:
      return { stuck: sentence(`It is waiting for action (${clip(reason, 60)})${tried}`), help: 'Open it and reply with what it should do next.', action: 'reply' }
  }
}

export const ACTION_LABEL: Record<RecoveryAction, string> = { reply: 'Reply', tryAgain: 'Try again', review: 'Open and check', answer: 'Answer question', resume: 'Resume' }
// The card's one button, named for what it does (ASK-03): "Answer question" opens the exact question it waits on; a
// permission or a held change is a request, so "Open request".
export function actionLabel(card: Pick<HelpCard, 'action' | 'waitsOn'>): string {
  if (card.action === 'answer' && card.waitsOn && card.waitsOn !== 'question') return 'Open request'
  return ACTION_LABEL[card.action] ?? ACTION_LABEL.reply
}

const ASK_KINDS: ReadonlySet<string> = new Set(['question', 'permission', 'blocked-write'])
// A project's open question and request cards as one string: when it changes, its threads are re-checked (threadRepair.ts).
export const openAsksKey = (list: readonly { id: string; projectId: string; state?: string }[], projectId: string): string =>
  list.filter((r) => r.projectId === projectId && r.state === 'pending').map((r) => r.id).sort().join(',')

// Does a saved help card still stand, by what is open now? The owner's words (2026-11-22): "If there's a question for me,
// it needs to remain for me. If the question disappears, then this should disappear." So:
//   - a card that names a question or request stands only while that exact card is open (`open(askId)`); one that
//     claims a question with no card to open never stands;
//   - a card that says it waits for a resume (also older saved ones, known by their words) stands only while the
//     owner's own Stop or Pause holds it (stepBlock.ts ownerResumeDue): one stopped or paused by Evani.App or the
//     orchestrator is the orchestrator's;
//   - any other card (a failure, a review, a delivery) stands.
// The views hide a card that doesn't stand at once (also one saved before a restart); the recovery desk re-checks it on
// its next sweep and carries the thread on or hands it to the orchestrator (threadRecoveryCore.ts).
export function cardStands(
  card: Pick<HelpCard, 'action' | 'waitsOn' | 'askId' | 'stuck' | 'details'>,
  run: { end?: { kind: 'stopped' | 'failed'; by?: 'user' | 'orchestrator' | 'app'; restored?: boolean }; paused?: boolean },
  open: (askId: string) => boolean
): boolean {
  const asks = (!!card.waitsOn && ASK_KINDS.has(card.waitsOn)) || card.action === 'answer'
  if (asks) return card.askId ? open(card.askId) : card.waitsOn === 'blocked-write'
  if (card.waitsOn === 'resume' || (!card.waitsOn && claimsWaitOnYou(card as HelpCard))) return ownerResumeDue({ ...(run.end ? { end: run.end } : {}), paused: !!run.paused })
  return true
}

// A card that says the thread waits on you (an answer, a permission, a resume). Older saved cards
// have no `waitsOn`: they are known by their words, or by being held by "stopped or paused".
// threadRecoveryCore.ts re-checks these: with nothing real pending, the thread carries on by itself.
export function claimsWaitOnYou(card: HelpCard | undefined): boolean {
  if (!card) return false
  if (card.waitsOn) return true
  return /waiting on something only you can give/i.test(card.stuck) || /needs a resume/i.test(card.stuck) || /^Held: This task is stopped or paused/m.test(card.details ?? '')
}

// What the thread's row shows while the orchestrator is on it (null: nothing to show).
export function recoveryLine(rec: ThreadRecovery | undefined): string | null {
  if (!rec) return null
  if (rec.state === 'waiting') return 'Waiting for the orchestrator to check on it.'
  if (rec.state === 'trying') return `The orchestrator is checking on it (${Math.max(1, rec.attempts)} of ${RECOVERY_TRIES}).`
  return null
}

// The card to show now, or null: only once recovery has failed (escalated).
export const recoveryCard = (rec: ThreadRecovery | undefined): HelpCard | null => (rec?.state === 'escalated' && rec.card ? rec.card : null)

// Recovery is still under way: the old help text stays hidden until the card comes.
export const recoveryPending = (rec: ThreadRecovery | undefined): boolean => rec?.state === 'waiting' || rec?.state === 'trying'

// A request's delivery block (every task delivered, only delivery evidence open) is the orchestrator's
// to check (src/main/threadRecoveryCore.ts "delivery blocked"): "being checked" from the moment it
// appears, before the desk's next sweep (≤5 s, 60 s after a start) has taken it on, so it never
// flashes blocked. Blocked only once the orchestrator gave up on it ("can't fix", or its two tries
// ran out: an escalated recovery, kept over a restart), or when every task is archived (the desk
// never looks at those). Callers check the stage's blockers are delivery evidence only.
export const deliveryCheckOpen = (heads: Pick<AgentRun, 'recovery' | 'archived'>[]): boolean => {
  const live = heads.filter((h) => !h.archived)
  return live.length > 0 && !live.some((h) => h.recovery?.state === 'escalated')
}
