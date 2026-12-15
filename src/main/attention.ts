// Anything that waits on you becomes one "needs you" item (the same as an
// ask_user question: a sidebar tag, a native notification, a card in the
// project's chat with the question in plain words), and is cleared once it's
// sorted. The rules and words are in attentionCore.ts; this wires them up:
//
//   permission  chat.ts canUseTool waits for Allow / Don't allow
//   publish     an agent called Claude Code's Artifact tool: Publish / Don't publish (publishGate.ts)
//               -> answered on the card or in the chat, or the turn stopped
//   blocked     the folder lock stopped a write (activity.ts "Waiting on you")
//               -> allowed or dismissed, on the card or in Threads
//   report      a thread finished and its report asks you something (the
//               Threads "Waiting on you" rule). Checked once the orchestrator's
//               turn is over: if it then asked you itself (ask_user or its own
//               reply), that's the one item and the report isn't raised too.
//               -> the thread resumed, or you closed it in Threads
//   question    the orchestrator's turn ended by asking you something
//               -> you sent it a message (not one Evani.App sent by itself)
//   schedule    a scheduled run missed while Evani.App was closed
//               -> run or skipped, on the card or in Schedules
//   ready       a thread finished with changes to check (Threads "Ready for
//               review"), or committed web pages of its own (threadScopeCore.ts).
//               Not blocking, so several at once share one notification. Web
//               pages get "Compare before & after" (visualReview.ts), scoped to
//               its own commits or edits, and the card says when another
//               thread's uncommitted edits are in the same pages.
//               -> marked verified, committed, closed in Threads, or it resumed.
//               Answered on its card: Looks good (verified, and the thread is
//               told) or Needs changes (your words go to the thread, resuming it)
//
// Not raised (you're already looking at them, or nothing waits on them): the
// prompt engineer's cards, EVANI AI's confirmations and Viewer items to review.
//
//   restart     the orchestrator asked to Restart & update (or Pause all and close): a plain card,
//               Restart now / Later, that answers the same request as the confirm window
//               (restartConfirmCore.ts). A reply that says it is still waiting for it isn't a question card too.

import net from 'node:net'
import type { AgentRun, ImageAttachment, SchedulesView, ThreadReview } from '../shared/types'
import { browserUrls } from '../shared/cardLinks'
import { askMaxWaitMinutes, sourceOf, type AskRequest } from '../shared/askUser'
import * as chat from './chat'
import { allowWaiting, dismissWaiting, getActivity, onActivityChange, onHookEvent } from './activity'
import { getThreadReviews, markThread, onThreadReviews } from './threadReview'
import { queue } from './queueControl'
import { answerReadyCardsFromStudio, askRequests, changesDone, closeAsks, onAskList, onAttentionAnswer, raiseAttention, remindAttention, settleAttention, withKeptChange } from './askUserControl'
import { onArchivedByYou } from './threadTidy'
import { ARCHIVED_WAIT_TEXT, ARCHIVED_WHY, SETTLED_FRESH_MS, archivedSettledText, decisionRecords, isDecisionCard, reportDismissedText } from './decisionSettleCore'
import { answerMissedRun, onSchedulesChange, schedulesView } from './scheduleControl'
import { findProject, getState } from './store'
import { isVibeDeckFolder } from './update'
import * as core from './attentionCore'
import { restartChoiceOf } from '../shared/restartAsk'
import { leftoverWaitingCards } from './waitingOnYouCore'
import { createApprovalGuard } from './approvalGuardCore'
import { restartConfirm } from './restartConfirmCore'
import { beginQuit, beginUpdate } from './pauseControl'
import { startLiveUpdate } from './liveUpdate'
import { updateWait } from './updateWait'
import { DISMISSED_PERMISSION_TEXT } from '../shared/cardDismiss'
import { isUpdateWaiting } from './updateGate'
import { decide as decideStudio, onReviewCardHandled, onReviewClosed, onReviewRequested, onStudioDecided, recordDecisionFromCard, studioAppForFiles } from './appStudioReview'
import { studioDecisionFromCard } from './approvalLinkCore'
import { workerFileById } from './transcript'
import { appShellCheck, othersUncommitted, visualCardFor } from './threadScopeCore'
import type { VisualCard } from '../shared/visualReview'
import { isUserFacingPath } from '../shared/userPages'
import { autoDenyText, awayOf } from '../shared/away'
import { answeredAfterCall, recordAnswer } from './cardDesk'
import { publishGate, setPublishWiring } from './publishGate'
import { publishGoesAhead } from '../shared/bypass'
import { realInputGate, setRealInputWiring } from './realInputGate'
import { answerDesktopCard, setDesktopCardWiring } from './desktopControl'
import { desktopChoiceAt } from '../shared/desktopControl'
import { setupSpots } from './attentionSpots'
import { setupResetOffers } from './usageResetOffer'
import { setupFileRegister } from './fileRegister'
import { setupFinishedJobs } from './finishedJobs'
import { setupResourceGuard } from './resourceGuard'
import { publishCardOf } from '../shared/publishGuard'
import { addinsOf } from '../shared/addins'
import { briefCriteria, readyDoneCheck } from '../shared/doneCheck'
import { mergedLine } from '../shared/mergeOnGreen'
import { lineMergedLine, readyWaitsForLine } from '../shared/mergeLine'
import { mergedCheck } from './mergedCommitCore'
import { createAcceptanceRestate } from './acceptanceRestateCore'
import { formReportOf } from '../shared/reportForm'
import { noteReportShadow } from './reportDesk'
import { interim } from './workerInterim'
import { INTERIM_CAP_MS, INTERIM_WAKE_MS } from './workerInterimCore'
import { carriedOnIds, threadOf } from '../shared/threadChain'
import { RESEARCHER } from '../shared/research'
import { completionRequest } from './completionRequest'
import { addCardTie } from './unclearRoute'
import { createCardRestate } from './cardRestateCore'
import { afterHealthReport } from './health'
import { WORKER_OPENAI_KEY_PREFIX, workerOpenAiAnswerText } from './openAiWorkerConsentCore'
import { isWorkerCreditsCard, workerCreditsAnswerText } from '../shared/workerSpend'
import { HELD_WORDS_ASK, createHeldWatch, heldAnswerText, heldForOwnerLine, heldItem, heldJobOf, heldNextStep, heldOriginOf, isHeldCard, isHeldKey, openHeld, staleHeld } from './heldForOwnerCore'
import { carryOnBriefOf, rootBriefOf } from './taskBriefs'
import { ownerSaidTexts } from './ownerSaid'
import { ownerHoldsKnown, ownerOldHoldsAnswered, rememberOwnerHold } from './ownerHolds'
import { heldAnswerHold, OLD_HOLDS_KEEP, OLD_HOLDS_KEY_PREFIX, OLD_HOLDS_NONE } from './ownerHoldsCore'
import { ceoHoldsPublishIn } from './publishSwitch'
import { appendCeoLog } from './ceoLog'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { APPROVAL_NUDGE_PREFIX, isHeldNudge } from '../shared/decisionRule'

const REPORT_SETTLE_MS = 10_000 // after a thread finishes, let the orchestrator start on its report first
const READY_RECHECK_MS = 60_000 // while a thread waits to be checked, look for its commit this often
const STARTUP_REVIEW_MS = 20_000 // after start-up, check the threads that finished recently

const of = (source: AskRequest['source'], projectId: string) => (r: AskRequest) => sourceOf(r) === source && r.projectId === projectId

async function toOrchestrator(projectId: string, text: string, images: ImageAttachment[] = []): Promise<void> {
  if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
  await queue.submit(projectId, text, images, 'steer', { as: { auto: true } })
}

// ---- Permission prompts ----

const permissionKey = (projectId: string, itemId: string) => `permission:${projectId}:${itemId}`

chat.onPermissionEvent((projectId, e) => {
  if (e.kind === 'asked') raiseAttention(core.permissionItem({ projectId, ...e }))
  else if (e.kind === 'settled') settleAttention((r) => r.key === permissionKey(projectId, e.itemId), 'It was answered or is no longer waiting.')
  // On the card desk (Stage 6 T3), a helper's card stays: the helper still waits on it, or it is its task's wait.
  else settleAttention((r) => of('permission', projectId)(r) && !chat.deskKeepsCard(projectId, r.key), 'The orchestrator stopped, so it is no longer waiting.')
})

// A card desk card answered after Evani.App restarted (its step's call is gone, its task waits on it): the answer is
// recorded for the job (the same step then goes ahead with no new card, or keeps the owner's No) and the task is
// carried on with a message. Only the owner's own answer, or the away rules' (never for money or publishing).
function answerDeskCardLater(r: AskRequest, itemId: string): boolean {
  if (!r.desk || r.agentId === 'orchestrator') return false
  const allow = r.auto ? r.auto.action === 'continue' && !r.desk.outward : r.state === 'answered' && core.pickedIndex(r) === 0
  const by = r.auto || (r.decidedBy && r.decidedBy !== 'user') ? 'app' : 'user'
  recordAnswer(itemId, allow, by)
  return answeredAfterCall(r.projectId, r.agentId, r.original?.question || r.question || 'the step', allow)
}

onAttentionAnswer('permission', (r) => {
  const itemId = (r.key ?? '').slice(`permission:${r.projectId}:`.length)
  if (!chat.permissionWaiting(r.projectId, itemId)) {
    // A card desk card from before a restart (Stage 6 T3): its task waits on it; the answer stands for the job and
    // carries the task on (cardDesk.ts). Else nothing waits on it any more.
    if (r.desk && answerDeskCardLater(r, itemId)) return 'thread'
    throw new Error('It is no longer waiting for this.')
  }
  // Decided while you were away (src/shared/away.ts): allowed only when your safety level
  // allows that kind of step (src/shared/safety.ts), else refused, with words that say it wasn't you.
  // CEO mode (OWN-13): allowed as CEO mode's own answer, a key card "just this once"; chat.ts still refuses a step that
  // spends money, a change to the keys folder and an ask-first job's step.
  if (r.auto?.ceo && r.auto.action === 'continue') {
    if (chat.isKeyChoiceCard(r.projectId, itemId)) chat.answerKeyChoice(r.projectId, itemId, 'once', 'ceo')
    else chat.answerPermission(r.projectId, itemId, true, undefined, 'ceo')
  } else if (r.auto?.action === 'continue') chat.answerPermission(r.projectId, itemId, true, undefined, 'app')
  else if (r.auto) chat.answerPermission(r.projectId, itemId, false, autoDenyText(r.auto.waitedMinutes), 'app')
  // A key card's three choices (src/shared/keyFolderKeys.ts): freely, just this once, don't. Only your
  // own answer says yes (chat.ts refuses one EVANI AI made).
  else if (chat.isKeyChoiceCard(r.projectId, itemId)) {
    const i = r.state === 'answered' ? core.pickedIndex(r) : -1
    const choice = i === 2 && chat.isScopedToolChoiceCard(r.projectId, itemId)
      ? 'app-wide'
      : i === 0 ? 'freely' : i === 1 ? 'once' : 'no'
    chat.answerKeyChoice(r.projectId, itemId, choice, !r.decidedBy || r.decidedBy === 'user' ? 'user' : 'app')
  } else chat.answerPermission(r.projectId, itemId, r.state === 'answered' && core.pickedIndex(r) === 0, r.state === 'dismissed' ? DISMISSED_PERMISSION_TEXT : undefined, !r.decidedBy || r.decidedBy === 'user' ? 'user' : 'app')
  return 'app'
})

// ---- Claude Code's Artifact tool (publishes a page to claude.ai) ----
// A card with Publish / Don't publish. Only your click on it allows the call (publishGateCore.ts);
// it is never decided while you're away (the "publish" source isn't one of those).

// Paused or stopped work refuses what is still waiting for a click, like a permission question.
chat.onReleasePermissions((projectIds, agentId) => publishGate.release(projectIds, agentId))

setPublishWiring({
  away: () => awayOf(getState().settings).on,
  // On Bypass with "still ask before publishing something live" off: no card (src/shared/bypass.ts).
  bypassSkips: (projectId) => publishGoesAhead(chat.chatPermissionMode(projectId), chat.bypassAsks()),
  // CEO mode while he holds something here, or his holds aren't known: his own click on the step's card (M1).
  ceoHeld: (projectId) => ceoHoldsPublishIn(projectId),
  waitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  raise: (ask) => !!raiseAttention(core.publishItem(ask)),
  close: (key, why) => void settleAttention((r) => r.key === key, why)
})

// Test instances only (headless, VIBEDECK_CHAT_TEST=1): puts a Publish card on screen for
// scripts/artifacts-chat-ui-check.mjs. It raises the card only; nothing is waiting behind it.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckPublishTest = {
    raise: (projectId: string, input: Record<string, unknown>, file?: { bytes?: number; head?: string }) => {
      const card = publishCardOf('Artifact', input, file)
      return card ? (raiseAttention(core.publishItem({ key: `publish-test-${Date.now()}`, projectId, agentId: 'orchestrator', card }))?.id ?? null) : null
    }
  }
}

onAttentionAnswer('publish', (r) => {
  // Allowed only by your own answer, or CEO mode's (OWN-13: you chose to let it publish): never another automatic
  // decision, and only the first option (Publish).
  // CEO mode's answer never publishes while he holds something in the project or his holds aren't known (M1).
  if (!r.key || !publishGate.answered(r.key, r.state === 'answered' && (!r.auto || (!!r.auto.ceo && !ceoHoldsPublishIn(r.projectId))) && core.pickedIndex(r) === 0)) throw new Error('It is no longer waiting for this.')
  return 'app'
})

// ---- The real mouse and keyboard (realInputGate.ts) ----
// Allow for this test / Not now. Only your own answer allows it: never an automatic
// decision (the "realinput" source isn't one of those decided while you're away).

chat.onReleasePermissions((projectIds, agentId) => realInputGate.release(projectIds, agentId))

setRealInputWiring({
  away: () => awayOf(getState().settings).on,
  waitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  raise: (ask) => !!raiseAttention(core.realInputItem({ ...ask, projectName: getState().projects.find((p) => p.id === ask.projectId)?.name ?? 'A project' })),
  close: (key, why) => void settleAttention((r) => r.key === key, why)
})

onAttentionAnswer('realinput', (r) => {
  // Your own answer, or CEO mode's decision (OWN-13: you chose to let it act for you; Esc, blur and the end of the test
  // still release the mouse and keyboard, REPO-08). Never another automatic one.
  if (!r.key || !realInputGate.answered(r.key, r.state === 'answered' && core.pickedIndex(r) === 0, !!r.auto && !byOwnerOrCeo(r))) throw new Error('It is no longer waiting for this.')
  return 'app'
})

// ---- Desktop control's card (desktopControl.ts): in the chat and on the paired phone too ----
// This time / Always / Don't allow, answered here, on the bar or on the owner's phone: whichever comes first. Only the
// owner's own answer allows it (the "desktop" source is never decided while you're away, nor by CEO mode); anything
// else (Dismiss, an automatic decision) is Don't allow.

setDesktopCardWiring({
  raise: (r) => !!raiseAttention(core.desktopItem(r)),
  close: (key, why) => void settleAttention((x) => x.key === key && x.state === 'pending', why)
})

onAttentionAnswer('desktop', (r) => {
  const choice = r.state === 'answered' && !r.auto ? desktopChoiceAt(r.original.options, core.pickedIndex(r)) : 'deny'
  if (!r.key || !answerDesktopCard(r.key, choice)) throw new Error('It is no longer waiting for this.')
  return 'app'
})

// ---- Restart & update (or Pause all and close) waits for your OK ----
// The orchestrator's tool (update.ts) asks; a plain card in its chat (Restart now / Later) and the
// window's confirm dialog answer the same pending request, once (restartConfirmCore.ts). The
// orchestrator is told what you chose, so it carries on (Later) or knows work is pausing (Restart now).

restartConfirm.wire({
  now: Date.now,
  raise: (p) => !!raiseAttention(core.restartItem(p)),
  settle: (p, why) => void settleAttention((r) => r.key === p.key, why),
  begin: (p, choice) => {
    if (p.quit) return beginQuit(true)
    if (p.live) return void startLiveUpdate()
    // Restart now: straight away; helpers on the helper host keep running and only the main chat stops at a safe point
    // (REPO-16). Restart when jobs finish (a disruptive update's card only): the wait-until-finished pause (pause.ts
    // 'idle'): nothing new starts while the running jobs finish, then it restarts (its own backstop applies).
    // (Unfinished work found by the pre-flight check makes either wait instead: updateWait.ts.)
    return beginUpdate(choice === 'finish' ? 'idle' : 'now', true, { projectId: p.projectId, starter: 'card' })
  },
  // Restart now: the queue is already holding, so the note is sent after the restart. Later: it goes straight away.
  tell: async (p, text, o) => {
    if (o.hold) queue.send(p.projectId, text, [], 'steer', { as: { auto: true } })
    else await toOrchestrator(p.projectId, text)
  },
  failed: (p, e) => {
    // Not a failure: the waiting card is up, and the orchestrator hears what it waits for.
    if (isUpdateWaiting(e)) {
      void toOrchestrator(p.projectId, `[From Evani.App] The restart did not start after all. ${e.answer.toolText}`).catch(() => {})
      return
    }
    console.warn(`Restart & update didn't start: ${e.message}`)
    try {
      chat.postNotice(p.projectId, `The restart didn't start: ${e.message}`, 'error')
    } catch {
      // The chat isn't open.
    }
    void toOrchestrator(p.projectId, `[From Evani.App] The restart didn't start: ${e.message} Nothing was restarted.`).catch(() => {})
  }
})

onAttentionAnswer('restart', async (r) => {
  // The pre-flight wait's own cards (updateWait.ts): Update when they're done / Update anyway / Cancel...
  if (r.key?.startsWith('updatewait:')) {
    if (!(await updateWait.answer(r.key, r.state === 'answered' ? (r.answer ?? '') : ''))) throw new Error('It is no longer waiting for this.')
    return 'app' as const
  }
  // CEO mode never starts Restart & update (see OWN-13; the third review's M1 and S5). Only his click starts it: a CEO
  // answer is refused here, at the action, whatever decided it (ceoPlan already leaves the card to him).
  if (r.state === 'answered' && r.auto?.ceo) throw new Error('CEO mode never starts Restart & update: only the owner’s own click does.')
  // Restart now / Later (a disruptive update: Restart when jobs finish / Restart now / Later; a window update and Pause all and close: confirm / Later).
  const choice = r.state === 'answered' ? restartChoiceOf(r.restart ?? {}, core.pickedIndex(r)) : 'later'
  // Throws when it was already answered another way (the window, or a newer ask): nothing is done twice.
  restartConfirm.choose(r.key ?? '', choice)
  return 'app' as const
})

// ---- Writes the folder lock blocked ----
// One item per blocked file, however often it's tried.

const { blockedKey } = core

onActivityChange((projectId, activity) => {
  const blocked = activity.waiting.filter((w) => w.kind === 'blocked' && w.path)
  for (const w of blocked) raiseAttention(core.blockedItem({ projectId, agentId: w.agentId, path: w.path! }))
  const keys = new Set(blocked.map((w) => blockedKey(projectId, w.path!)))
  settleAttention((r) => of('blocked', projectId)(r) && !keys.has(r.key ?? ''), 'It was allowed or dismissed.')
}, 'attention')

onAttentionAnswer('blocked', async (r) => {
  const w = getActivity(r.projectId).waiting.find((x) => x.kind === 'blocked' && x.path && blockedKey(r.projectId, x.path) === r.key)
  if (!w?.path) throw new Error("It's no longer blocked.")
  if (r.state !== 'answered' || core.pickedIndex(r) !== 0) {
    dismissWaiting(r.projectId, w.id)
    return 'app'
  }
  allowWaiting(r.projectId, w.id)
  // Tell whoever was stopped that it can try again.
  if (w.agentId === 'orchestrator') {
    await toOrchestrator(r.projectId, core.allowedText(w.path))
    return 'orchestrator'
  }
  await queue.sendToThread(r.projectId, w.agentId, core.allowedText(w.path), 'steer')
  return 'thread'
})

// ---- Threads whose report asks you something ----

// A report that spells out its decision (a block that passes the card contract) is a card at once;
// one that only mentions a decision is sent back to restate, checked by the orchestrator, and
// shown only once clear, at most two tries (src/main/cardRestateCore.ts).
const restate = createCardRestate({
  sendToThread: async (projectId, agentId, text, owner) => void (await queue.sendToThread(projectId, agentId, text, 'steer', [], false, owner ? 'card' : undefined)),
  sendToOrchestrator: (projectId, text) => toOrchestrator(projectId, text),
  // ASK-22: an update or deploy approval's before and after are kept for the chat's viewer first.
  raise: (item) => void withKeptChange(item).then((kept) => raiseAttention(kept), () => raiseAttention(item)),
  lastReply: chat.lastReply,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
  now: Date.now,
  planOf: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.plan?.milestones,
  // ASK-17: no card for a thread that isn't waiting any more (archived, handed over, stopped or carried on).
  waiting: (projectId, agentId) => {
    const runs = getActivity(projectId).runs
    const run = runs.find((r) => r.id === agentId)
    return !!run && !run.handedOver && !run.archived && !run.end && !carriedOnIds(runs).has(run.id)
  }
})
// ASK-17: the orchestrator's card tied to one of these decisions (ask_user's request_id, askUserControl.ts).
addCardTie(restate.tie)

// A ready card whose Acceptance block is missing, short or without descriptions or evidence:
// the worker is sent back once to restate it in the exact format (acceptanceRestateCore.ts).
const acceptance = createAcceptanceRestate({
  send: async (projectId, agentId, text) => void (await queue.sendToThread(projectId, agentId, text, 'steer')),
  recheck: (projectId, ms) => reviewLater(projectId, ms),
  now: Date.now
})

// CEO mode (OWN-13, M1): who held this work, recorded on its card: a rule only when its sentence names the rule and no
// hold of the owner's is known (in its words, its brief, his messages lately, or his holds kept for good); else the
// owner. Reading it failing leaves it unset: CEO mode then keeps it for him.
function heldOriginFor(projectId: string, run: AgentRun, line: string, report: string): { origin?: 'owner' | 'rule' } {
  try {
    const brief = rootBriefOf(projectId, run) ?? carryOnBriefOf(projectId, run)
    const lasting = ownerHoldsKnown(projectId)
    if (!lasting) return { origin: 'owner' } // his holds can't be read, or aren't known yet (M4): his
    return { origin: heldOriginOf({ line, report, brief, ownerWords: ownerSaidTexts(projectId), lasting, holdsKnown: true }) }
  } catch {
    return {}
  }
}

function raiseReport(projectId: string, run: AgentRun, report: string): void {
  if (!run.endedAt || core.alreadyAsked(askRequests(), projectId, run.id, run.endedAt)) return
  // Stopped only to wait on its own background checks: not a report yet (the finish after them is).
  if (interim.holding(run.id, Date.now())) return
  // A handoff note isn't a report, and a worker carried on by a fresh one doesn't ask you anything.
  if (run.handedOver || run.archived || run.end || carriedOnIds(getActivity(projectId).runs).has(run.id)) return
  // Stage 6 T10: a report that came as the form is read from it (its rendering) and never sent back for its shape.
  const form = formReportOf(run)
  // ORCH-33: finished work held for the owner's yes always gets its lasting card, unless the report's own decision
  // block already makes a clear card. Never sent back to restate or past the orchestrator's "Card not needed".
  const text = form?.text ?? report
  const held = heldForOwnerLine(text)
  const decision = held ? core.decisionFromReport(text) : null
  if (held && !(decision?.kind === 'block' && decision.check.ok)) {
    const waitingCard = askRequests().some((r) => r.projectId === projectId && r.agentId === run.id && r.state === 'pending')
    if (!waitingCard) raiseAttention(heldItem({ ...heldOriginFor(projectId, run, held, text), projectId, agentId: run.id, title: run.task, endedAt: run.endedAt, line: held, report: text }))
    return
  }
  const outcome = restate.onReport({ projectId, agentId: run.id, title: run.task, endedAt: run.endedAt, report: form?.text ?? report, worker: run.worker, ...(form ? { form: true } : {}) })
  if (outcome === 'restate') noteReportShadow(run, 'restate', 'restate: decision', report)
}

// Reports waiting for the orchestrator's turn to end, by project.
const deferred = new Map<string, Map<string, string>>()

function checkReports(projectId: string): void {
  const waiting = deferred.get(projectId)
  if (!waiting?.size || chat.chatStatus(projectId).busy) return
  deferred.delete(projectId)
  for (const [agentId, report] of waiting) {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    if (run?.endedAt) raiseReport(projectId, run, report)
  }
}

// A look at the project's threads later (a card waits for something to settle).
function reviewLater(projectId: string, ms: number): void {
  const timer = setTimeout(() => {
    try {
      void getThreadReviews(findProject(projectId)).catch(() => {})
    } catch {
      // The project was removed meanwhile.
    }
  }, ms)
  timer.unref?.()
}

// A background check a worker waits on has ended: it is woken within a moment; if it isn't (that was
// its end), look again once the wait has run out so its card isn't missed (workerInterimCore.ts).
chat.onTaskEvent((projectId, e) => {
  if (e.kind !== 'ended') return
  if (interim.ended(e.taskId, Date.now()).length) reviewLater(projectId, INTERIM_WAKE_MS + core.READY_SETTLE_MS + 1000)
})

onHookEvent((project, event, activity, input) => {
  const agentId = input?.agent_id
  if (!agentId) return
  if (event === 'SubagentStart') {
    deferred.get(project.id)?.delete(agentId)
    interim.resumed(agentId) // its next stop decides afresh whether it is still waiting on checks
    settleAttention((r) => of('report', project.id)(r) && r.agentId === agentId, 'The thread is working again.')
    settleAttention((r) => of('ready', project.id)(r) && r.agentId === agentId, 'The thread is working again.')
    // A fresh worker carrying on a thread: the workers before it aren't waiting to be checked.
    const before = activity.runs.find((r) => r.id === agentId)?.continues
    if (before) {
      const earlier = new Set((threadOf(activity.runs, agentId)?.segments ?? []).map((s) => s.id).filter((id) => id !== agentId))
      earlier.add(before)
      deferred.get(project.id)?.forEach((_, id) => earlier.has(id) && deferred.get(project.id)?.delete(id))
      settleAttention((r) => (of('report', project.id)(r) || of('ready', project.id)(r)) && earlier.has(r.agentId), 'It carried on in a fresh worker.')
      // Asked to restate its decision: the fresh worker's report is the answer.
      restate.carriedOn(project.id, earlier, agentId)
    }
  } else if (event === 'SubagentStop') {
    // You asked it for changes and it has finished again: that card no longer waits on it.
    changesDone(project.id, agentId)
    // Is it ready to check? Looked at once it's settled (see core.READY_SETTLE_MS).
    setTimeout(() => {
      try {
        void getThreadReviews(findProject(project.id)).catch(() => {})
      } catch {
        // The project was removed meanwhile.
      }
    }, core.READY_SETTLE_MS + 1000)
    // Waiting on its own background checks: one more look when the longest wait runs out, in case nothing wakes it.
    if (interim.holding(agentId, Date.now())) reviewLater(project.id, INTERIM_CAP_MS + 1000)
    const run = activity.runs.find((r) => r.id === agentId)
    // A research helper's report is its Prior art card (research.ts): never a decision to restate.
    if (input?.agent_type === RESEARCHER || run?.worker === RESEARCHER) return
    // Stage 6 T10: a report that came as the form is the report (its rendering), whatever its last message says.
    const report = (formReportOf(run)?.text ?? String(input.last_assistant_message || '')).trim()
    // Asks something, spells out a decision, or answers a restate request ("No decision needed: …").
    // Or says its finished work is held for the owner's yes (ORCH-33).
    const asks = !!report && (!!core.findQuestion(report) || core.decisionFromReport(report).kind === 'block' || restate.isOpen(project.id, agentId) || !!heldForOwnerLine(report))
    if (!run?.endedAt || !asks) return
    const waiting = deferred.get(project.id) ?? new Map<string, string>()
    waiting.set(agentId, report)
    deferred.set(project.id, waiting)
    // The orchestrator usually takes the report up in its turn; if it isn't working, check shortly.
    setTimeout(() => checkReports(project.id), REPORT_SETTLE_MS)
  }
})

// Each Threads review: a thread you closed there (✓) is sorted. (Reports from
// before an item could be raised aren't raised now: by then you've usually
// dealt with them in the chat, so a notification would be stale.)
onThreadReviews((project, { reviews, gitRoot }) => {
  for (const run of getActivity(project.id).runs) {
    if (reviews[run.id]?.state === 'resolved') {
      // A held-work card (ORCH-33) stays: closing the thread doesn't answer whether its work goes ahead.
      settleAttention((r) => of('report', project.id)(r) && r.agentId === run.id && !isHeldCard(r), 'You closed the thread in Threads.')
    }
  }
  syncReady(project.id, project.path, reviews, gitRoot)
})

// ---- Threads ready to check ----
// Raised from each Threads review (the window's, EVANI AI's, or the checks here).

const probing = new Set<string>() // ready cards whose dev-server page is being tried

// Does something answer on that address's port right now?
function answers(url: string, ms = 1500): Promise<boolean> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return Promise.resolve(false)
  }
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, autoSelectFamily: true })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(ms, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

// The first dev-server page in a report that answers now (pages elsewhere on the web aren't opened by themselves).
async function liveDevUrl(report: string): Promise<string | null> {
  for (const url of browserUrls([], [report])) if (await answers(url)) return url
  return null
}

// Helpers merge on green (src/shared/mergeOnGreen.ts): the card's "Merged into …" line once a commit its report names
// (made since it started) is in the project folder's checked-out branch, by git's own look; null otherwise.
// Off the main thread, bounded and remembered (mergedCommitCore.ts createMergedCheck; freeze fix 2026-11-08: the
// synchronous version held the main process for up to 64.8 s). Asked as the card is raised, against HEAD as it is then.
async function mergedLineFor(folder: string, report: string, startedAt: number): Promise<string | null> {
  try {
    const proof = await mergedCheck.proof(folder, report, startedAt)
    return proof ? mergedLine(proof.hash.slice(0, 7), proof.branch) : null
  } catch {
    return null
  }
}

function syncReady(projectId: string, folder: string, reviews: Record<string, ThreadReview>, gitRoot?: string): void {
  const runs = getActivity(projectId).runs
  const now = Date.now()
  const carried = carriedOnIds(runs) // carried on by a fresh worker: the thread's card is the latest worker's
  for (const run of runs) {
    // An archived thread (by you or the orchestrator's thread_archive) never raises a ready card again.
    if (run.archived || carried.has(run.id) || !core.shouldRaiseReady(run, reviews[run.id], now, interim.holding(run.id, now))) continue
    // Its branch still waits its turn in the merge line (MERGE-04): the card comes once, when it can say "Merged".
    if (readyWaitsForLine(run, now)) continue
    const review = reviews[run.id]
    const base = gitRoot ?? folder
    const studioApp = studioAppForFiles(projectId, folder, gitRoot, (review.uncommitted.length ? review.uncommitted : (review.ownFiles ?? [])).filter(isUserFacingPath))
    // Its web pages (or app) to compare before and after, scoped to its own work.
    let visual: VisualCard | null = null
    try {
      visual = visualCardFor({
        uncommitted: review.uncommitted,
        ownFiles: review.ownFiles,
        ownCommits: review.ownCommits,
        others: othersUncommitted(runs, reviews, run.id, base),
        studioApp,
        isAppShell: appShellCheck(base)
      })
    } catch {
      // The card without Compare before & after.
    }
    const key = core.readyKey(projectId, run.id, run.endedAt!)
    if (askRequests().some((r) => r.key === key) || probing.has(key)) continue
    // Stage 6 T10: a report that came as the form is read from it, and never sent back to restate its Acceptance block.
    const form = formReportOf(run)
    const report = form?.text || review.report || run.summary || ''
    const submittedRequest = completionRequest(projectId, run)
    const doneGate = addinsOf(getState().settings).doneGate
    // Its Acceptance block first: sent back once to restate it when it isn't complete enough for the card.
    if (doneGate && run.worker !== RESEARCHER && !form) {
      const criteria = briefCriteria(submittedRequest?.text)
      const sharers = submittedRequest ? runs.filter((x) => !carried.has(x.id) && x.id !== run.id && completionRequest(projectId, x)?.submissionId === submittedRequest.submissionId).length : 0
      if (acceptance.hold({ projectId, agentId: run.id, endedAt: run.endedAt!, continues: run.continues, report, criteria, exactCount: sharers === 0 })) {
        noteReportShadow(run, 'restate', 'restate: acceptance', report)
        continue
      }
    }
    const raise = (previewUrl: string | null, merged: string | null) =>
      raiseAttention(
        core.readyItem({
          projectId,
          agentId: run.id,
          title: run.task,
          endedAt: run.endedAt!,
          report,
          submittedRequest,
          files: review.uncommitted.length,
          paths: review.uncommitted.length ? review.uncommitted : (review.ownFiles ?? []),
          vibedeck: isVibeDeckFolder(folder),
          studioApp,
          visual,
          previewUrl,
          // "Done means checked": Not checked, and the brief's acceptance ticks (only while it's on).
          // Helpers merge on green: "Merged into …" once a commit its report names is in the main working branch.
          doneCheck: doneGate ? readyDoneCheck(run.check, report, submittedRequest?.text, merged) : merged ? { merged } : undefined
        })
      )
    // A page of its own to try (a dev server named in its report): only one that answers now,
    // so the card never opens a dead page by itself. Its merged proof is looked up meanwhile, off the main thread;
    // `probing` keeps a later review from asking again while both are under way.
    probing.add(key)
    void Promise.all([liveDevUrl(report).catch(() => null), mergedLineFor(folder, report, run.startedAt)]).then(([url, merged]) => {
      probing.delete(key)
      // Still the same finished, unarchived thread (it may have started again or been archived while git answered).
      const now = getActivity(projectId).runs.find((r) => r.id === run.id)
      if (!now || now.archived || now.endedAt !== run.endedAt) return
      // A branch the merge line merged: the line's own merge commit is the proof (the report's commits were rebased).
      raise(url, lineMergedLine(now) ?? merged)
    })
  }
  for (const r of askRequests()) {
    if (r.state !== 'pending' || !of('ready', projectId)(r)) continue
    const run = runs.find((x) => x.id === r.agentId)
    const why = !run ? 'The thread is gone.' : carried.has(run.id) ? 'It carried on in a fresh worker.' : core.readyClearWhy(reviews[run.id], !run.endedAt)
    if (why) settleAttention((x) => x.id === r.id, why)
  }
}

// Dismissed on its card: nothing to do beyond closing it. Looks good: mark it
// verified and say so; Needs changes: your words to the thread (resuming it).
onAttentionAnswer('ready', async (r, images) => {
  if (!r.check || r.state !== 'answered') return 'app'
  const project = findProject(r.projectId)
  const how = await core.actOnCheck(r, {
    thread: () => {
      const run = getActivity(r.projectId).runs.find((x) => x.id === r.agentId)
      let transcript = false
      try {
        transcript = !!run && !!workerFileById(project, run.id)
      } catch {
        // Its transcript can't be looked for.
      }
      return { known: !!run, transcript, title: run?.task }
    },
    markVerified: async () => void (await markThread(project, r.agentId, 'verified')),
    sendToThread: async (text, pictures) => void (await queue.sendToThread(r.projectId, r.agentId, text, 'steer', pictures ?? [])),
    sendToOrchestrator: (text, pictures) => toOrchestrator(r.projectId, text, pictures ?? [])
  }, images ?? [])
  // The same answer for the app's App Studio review, if it has one open (recorded there; nothing sent twice).
  try {
    const decision = studioDecisionFromCard(r, askRequests())
    if (decision && r.studioApp && (await recordDecisionFromCard(r.projectId, r.studioApp.id, decision)))
      settleStudio(r.projectId, r.studioApp.id, 'You answered it on the thread’s card.')
  } catch (e) {
    console.warn(`Recording the card's answer in App Studio failed: ${(e as Error).message}`)
  }
  return how
})

// ... and the other way: approving or asking for changes in App Studio answers the app's waiting cards.
onStudioDecided(async (e) => {
  settleStudio(e.projectId, e.appId, 'You decided it in App Studio.')
  await answerReadyCardsFromStudio(e.projectId, e.appId, e.status, e.comment)
})

// ---- An App Studio review waits for your OK: a card in the chat too ----

const isStudio = (projectId: string) => (r: AskRequest) => r.state === 'pending' && sourceOf(r) === 'studio' && r.projectId === projectId
function settleStudio(projectId: string, appId: string, why: string): void {
  settleAttention((r) => isStudio(projectId)(r) && r.studioApp?.id === appId, why)
}

function studioRequested(e: Parameters<typeof core.studioItem>[0] & { decided?: boolean }): void {
  const prefix = core.studioKeyPrefix(e.projectId, e.reviewId)
  const item = core.studioItem(e)
  // Asked again: the new card (at the bottom of the chat) takes over from the old one.
  settleAttention((r) => isStudio(e.projectId)(r) && (r.key ?? '').startsWith(prefix) && r.key !== item.key, 'Your orchestrator asked again (see the newer card).')
  if (!e.decided) raiseAttention(item)
}
onReviewRequested(studioRequested)

// Test instances only (headless, VIBEDECK_CHAT_TEST=1): an App Studio review asking for
// your OK, as after a studio_review call (scripts/needsyou-ui-check.mjs).
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckStudioTest = { request: studioRequested }
}

// You opened its card in the Browser or App Studio, or dismissed it: its "needs you" card goes too (the decision is in
// App Studio now), so it doesn't come back at the bottom of the chat after a restart.
onReviewCardHandled((e) =>
  settleAttention((r) => isStudio(e.projectId)(r) && (r.key ?? '').startsWith(core.studioKeyPrefix(e.projectId, e.reviewId)), e.how === 'dismissed' ? 'You dismissed its card.' : 'You opened it; decide in App Studio.')
)
onReviewClosed((e) => settleAttention((r) => isStudio(e.projectId)(r) && (r.key ?? '').startsWith(core.studioKeyPrefix(e.projectId, e.reviewId)), 'The review was closed.'))

onAttentionAnswer('studio', async (r) => {
  if (r.state !== 'answered') return 'app'
  const decision = core.studioDecisionOf(r)
  const reviewId = (r.key ?? '').slice(`studio:${r.projectId}:`.length).split(':')[0]
  if (!decision || !reviewId) return 'app'
  // Approve: recorded in App Studio (its other cards follow), and the orchestrator is told it's no go-ahead to publish.
  // Request changes: App Studio sends your words to the orchestrator, as from its own Request changes.
  await decideStudio(r.projectId, reviewId, decision)
  if (decision.status === 'approved') await toOrchestrator(r.projectId, core.studioApprovedText(r.studioApp?.name ?? 'the app'))
  return 'orchestrator'
})

// Commits made anywhere: while a thread waits to be checked, look again now and then.
function recheckReady(): void {
  const projects = new Set(askRequests().filter((r) => r.state === 'pending' && sourceOf(r) === 'ready').map((r) => r.projectId))
  for (const id of projects) {
    try {
      void getThreadReviews(findProject(id)).catch(() => {})
    } catch {
      // The project was removed.
    }
  }
}

// Held for the owner (ORCH-33): his answer goes to the orchestrator, which carries the work on (or keeps it held).
// Not yet (or a dismiss from the phone) keeps it on his Next steps list, so it is never dropped.
async function answerHeld(r: AskRequest): Promise<'orchestrator' | undefined> {
  if (r.state !== 'answered' && r.state !== 'dismissed') return
  const yes = r.state === 'answered' && /^yes\b/i.test(String(r.answer ?? '').trim()) && (!r.auto || !!r.auto.ceo)
  // His own "Not yet" (or his dismiss) on held work is a hold of his, kept for good, so CEO mode never releases that work
  // later, however it is raised again (the fourth review's M2). Only his own answer: never one made for him.
  const byOwner = !r.auto && (!r.decidedBy || r.decidedBy === 'user')
  if (!yes && byOwner) {
    try {
      const hold = heldAnswerHold(r, r.answer, r.state === 'dismissed')
      if (hold) rememberOwnerHold({ projectId: r.projectId, at: r.answeredAt ?? r.updatedAt ?? Date.now(), text: hold.text, question: r.original?.question || r.question, force: hold.force })
    } catch (e) {
      console.warn(`The owner's hold on held work couldn't be kept: ${(e as Error).message}`)
    }
  }
  if (!yes) {
    try {
      const { addStep, getNextStepsView } = await import('./nextsteps')
      const { unlistedSteps } = await import('./nextStepsCore')
      const step = heldNextStep(r)
      if (unlistedSteps(getNextStepsView(r.projectId), [step]).length) addStep(r.projectId, step)
    } catch (e) {
      console.warn(`A held item couldn't go on Next steps: ${(e as Error).message}`)
    }
  }
  await toOrchestrator(r.projectId, heldAnswerText(r.state === 'dismissed' ? { ...r, answer: 'Not yet' } : r))
  return 'orchestrator'
}

onAttentionAnswer('report', async (r) => {
  // CEO mode's "old holds" card (M4, ownerHoldsCore.ts ownerOldHoldsCard): only the owner's own click counts. "None still
  // holds" lifts the holds he gave in the project before it was raised (N5); either answer makes them known.
  if (r.key?.startsWith(OLD_HOLDS_KEY_PREFIX)) {
    const byOwner = r.state === 'answered' && !r.auto && (!r.decidedBy || r.decidedBy === 'user')
    if (!byOwner) return 'app'
    const none = (r.answer ?? '').trim() === OLD_HOLDS_NONE || core.pickedIndex(r) === 1
    ownerOldHoldsAnswered(r.projectId, none, r.createdAt ?? Date.now())
    // The CEO log says what he answered (the fourth review's N5).
    try {
      appendCeoLog({
        at: Date.now(), projectId: r.projectId, agentId: 'orchestrator', card: r.key, outcome: 'owner', by: 'owner', cardType: 'report',
        question: r.original?.question || r.question || 'Your earlier holds', options: [...(r.original?.options ?? [])], choice: none ? OLD_HOLDS_NONE : OLD_HOLDS_KEEP,
        reason: none ? 'He lifted the holds he gave here before the card.' : 'His holds here stay in force (a stand-in hold is kept when none was found).',
        risk: 'everyday', facts: [`holds kept now: ${(ownerHoldsKnown(r.projectId) ?? []).length}`], undo: none ? 'Tell the orchestrator a hold again to put it back.' : 'Switch CEO mode off and on again to lift them on the same card.'
      } as Parameters<typeof appendCeoLog>[0])
    } catch {
      // The log line failing changes nothing he answered.
    }
    return 'app'
  }
  if (isHeldKey(r.key)) return answerHeld(r)
  // Dismissed without choosing: that decision is settled as not wanted, so the orchestrator stops listing it.
  if (r.state === 'dismissed') {
    await toOrchestrator(r.projectId, reportDismissedText(r.thread, r.original?.question || r.question))
    return 'orchestrator'
  }
  if (r.state !== 'answered') return
  if (r.key?.startsWith('bundle-fallback:')) {
    await (await import('./bundleFallback')).answerBundleFallback(r)
    return 'thread'
  }
  // A helper start that asked for OpenAI (openAiWorkerConsentCore.ts): the card itself is the owner's choice on record,
  // read by the next start; the orchestrator is told once what he chose (Yes: start it again, it goes; No: keep it on Claude).
  if (r.key?.startsWith(WORKER_OPENAI_KEY_PREFIX)) {
    await toOrchestrator(r.projectId, workerOpenAiAnswerText(r))
    return 'orchestrator'
  }
  // A worker start that would spend OpenAI credits (src/shared/workerSpend.ts): the card is the owner's Yes or No on
  // record, read by the next start; the orchestrator is told once. Never the placement handling below (it moves no chat).
  if (isWorkerCreditsCard(r)) {
    await toOrchestrator(r.projectId, workerCreditsAnswerText(r))
    return 'orchestrator'
  }
  // Leaving the Claude bundle: only the owner's own Yes moves the chat to OpenAI (claudePlacement.ts).
  if (r.key?.startsWith('claude-placement:') && !r.auto && /^yes\b/i.test(String(r.answer ?? '').trim()))
    void import('./claudePlacement').then((m) => m.openAiAllowed(r.projectId, r.key!)).catch(() => {})
  await queue.sendToThread(r.projectId, r.agentId, core.reportAnswerText(r), 'steer')
  return 'thread'
})

// ---- The orchestrator ended its turn asking you something ----

// Worker reports can still need a decision. An orchestrator's own question is
// already visible in its reply and is answered through the normal composer.
// Its verdict on a card check first (Card OK / not needed / unclear), then the reports that waited.
chat.onReplyDone((projectId) => {
  restate.onOrchestratorReply(projectId)
  checkReports(projectId)
})
// The card check counts from when it reaches the orchestrator.
chat.onMessageSent((projectId, text, options) => {
  if (options.thread === undefined) restate.onMessageSent(projectId, text)
})
// An ask_user card from the orchestrator or the restating worker is the one card: the loop ends.
const askSeen = new Set<string>()
onAskList((list) => {
  for (const r of list) {
    if (askSeen.has(r.id)) continue
    askSeen.add(r.id)
    if (r.state === 'pending') restate.onAskRaised(r)
  }
  if (askSeen.size > 2 * list.length + 100) {
    const live = new Set(list.map((r) => r.id))
    for (const id of askSeen) if (!live.has(id)) askSeen.delete(id)
  }
})

// The project's cards (open, or settled lately) and threads he archived lately, for matching a chat line to its card.
const projectRecords = (projectId: string) =>
  decisionRecords(
    askRequests().filter((r) => r.projectId === projectId),
    getActivity(projectId).runs.flatMap((r) => (r.archived && /by you/i.test(r.archived.reason) ? [{ title: r.task, report: r.summary, at: r.archived.at }] : [])),
    Date.now()
  )

// A decision for the user (spending, installing, publishing, anything outward) belongs on a decision card.
// If a reply asked for it in plain text, the orchestrator is sent back once to use a card
// (src/shared/decisionRule.ts, src/main/approvalGuardCore.ts).
const approvalGuard = createApprovalGuard({
  lastReply: chat.lastReply,
  askedSince: (projectId, since) => askRequests().some((r) => r.projectId === projectId && r.agentId === 'orchestrator' && sourceOf(r) === 'ask' && r.createdAt >= since),
  // A choice left in chat ("reply 'go'", "option A or B") is matched against these (src/main/decisionSettleCore.ts).
  cards: (projectId) => projectRecords(projectId),
  heldOpen: (projectId) => openHeld(askRequests(), projectId).length > 0,
  send: (projectId, text) => toOrchestrator(projectId, text),
  now: Date.now
})
// ORCH-33: a reply that holds finished work for the owner's yes in chat only is reminded once (above); if the next
// turn still raised no card, Evani.App raises the held card itself (heldForOwnerCore.ts createHeldWatch).
const orchestratorAskedSince = (projectId: string, since: number) =>
  askRequests().some((r) => r.projectId === projectId && r.agentId === 'orchestrator' && sourceOf(r) === 'ask' && r.createdAt >= since)
const heldWatch = createHeldWatch({
  askedSince: orchestratorAskedSince,
  heldOpen: (projectId) => openHeld(askRequests(), projectId).length > 0,
  raise: (item) => void raiseAttention(item),
  now: Date.now,
  // ASK-23: no held card for a decision a card already stands for; the job named; the orchestrator asked for the words.
  records: projectRecords,
  jobFor: (projectId, line, reply) => heldJobOf(line, getActivity(projectId).runs.map((r) => ({ task: r.task, summary: r.summary, endedAt: r.endedAt })), reply),
  askWords: (projectId, line) => void toOrchestrator(projectId, `${APPROVAL_NUDGE_PREFIX} ${HELD_WORDS_ASK} Your words were: "${line.length > 200 ? `${line.slice(0, 199)}…` : line}".`),
  projectName: (projectId) => getState().projects.find((p) => p.id === projectId)?.name ?? '',
  ownerWords: (projectId) => ownerSaidTexts(projectId),
  // Unreadable or not known yet (M4): null, so the held work counts as his (fail closed).
  ownerHolds: (projectId) => ownerHoldsKnown(projectId)
})
chat.onMessageSent((projectId, text, options) => {
  if (options.thread === undefined) approvalGuard.onMessageSent(projectId, text)
})
chat.onReplyDone((projectId) => {
  const nudge = approvalGuard.onReplyDone(projectId)
  try {
    const reply = chat.lastReply(projectId)
    // The guard's reminder already asked it about this hold: the watch won't ask a second time (24 Nov 2026).
    heldWatch.onReplyDone(projectId, reply, heldForOwnerLine(reply?.text), { reminded: isHeldNudge(nudge) })
  } catch (e) {
    console.warn(`The held-work check failed: ${(e as Error).message}`)
  }
})

// ORCH-33: held work left a day without an answer is put in front of the owner again, once a day while it waits.
// (Its card stays until he answers; the orchestrator sees it listed on its next turn: orchestrator.ts.)
const HELD_CHECK_MS = 60 * 60_000
setInterval(() => {
  try {
    const due = new Set(staleHeld(askRequests(), Date.now()).map((r) => r.id))
    if (due.size) remindAttention((r) => due.has(r.id))
  } catch (e) {
    console.warn(`The held-work reminder failed: ${(e as Error).message}`)
  }
}, HELD_CHECK_MS).unref?.()

// ---- Threads you archived ----
// Their open decisions are not wanted: the cards close with no answer, no restate or waiting report
// raises one later, and the orchestrator is told once so it stops listing them (decisionSettleCore.ts).
onArchivedByYou((projectId, ids) => {
  const gone = new Set(ids)
  const runs = getActivity(projectId).runs
  const carried = carriedOnIds(runs)
  const open = askRequests().filter((r) => r.projectId === projectId && r.state === 'pending' && gone.has(r.agentId) && isDecisionCard(r))
  closeAsks((r) => r.projectId === projectId && gone.has(r.agentId), ARCHIVED_WHY, ARCHIVED_WAIT_TEXT)
  const looped = new Set(restate.drop(projectId, ids).map((t) => t.agentId))
  const waiting = deferred.get(projectId)
  const wasDeferred = new Set(ids.filter((id) => waiting?.delete(id)))
  // Its report's decision was already answered on a card, or it is old news: not open.
  const answered = new Set(askRequests().filter((r) => r.projectId === projectId && r.state === 'answered').map((r) => r.agentId))
  const recent = (run: AgentRun) => !!run.endedAt && Date.now() - run.endedAt < 2 * SETTLED_FRESH_MS
  const text = archivedSettledText(
    runs
      .filter((run) => gone.has(run.id))
      .map((run) => ({
        agentId: run.id,
        title: run.task,
        // A handoff note, or a worker carried on by a fresh one, isn't its thread's last word.
        report: run.handedOver || carried.has(run.id) || answered.has(run.id) || !recent(run) ? undefined : run.summary,
        closedCards: open.filter((r) => r.agentId === run.id).map((r) => r.original?.question || r.question),
        loop: looped.has(run.id),
        deferred: wasDeferred.has(run.id)
      }))
  )
  if (text) void Promise.resolve(toOrchestrator(projectId, text)).catch(() => {})
})

// An older "I'm waiting for your answer on the card" card whose card has been answered since: it
// clears itself (waitingOnYouCore.leftoverWaitingCards). New ones are never raised (needsFallback).
onAskList((list) => {
  const stale = new Set(leftoverWaitingCards(list))
  if (stale.size) settleAttention((r) => stale.has(r.id), 'The card it was waiting on was answered.')
})

// You wrote to the orchestrator: that's your answer (or you moved on).
chat.onMessageSent((projectId, _text, options) => {
  if (!core.answersQuestion(options)) return
  settleAttention(of('question', projectId), 'You wrote to the orchestrator since.')
})

onAttentionAnswer('question', async (r) => {
  if (r.state !== 'answered') return
  await toOrchestrator(r.projectId, core.questionAnswerText(r))
  return 'orchestrator'
})

// ---- Missed scheduled runs ----

function syncSchedules(view: SchedulesView): void {
  const asking = Object.values(view.runs)
    .flat()
    .filter((run) => run.state === 'ask')
  for (const run of asking) {
    const name = view.schedules.find((s) => s.id === run.scheduleId)?.name ?? 'Scheduled task'
    raiseAttention(core.scheduleItem({ projectId: run.projectId, runId: run.id, name, reason: run.reason }))
  }
  const keys = new Set(asking.map((run) => `schedule:${run.id}`))
  settleAttention((r) => sourceOf(r) === 'schedule' && !keys.has(r.key ?? ''), 'It was run or skipped.')
}

onSchedulesChange(syncSchedules)

onAttentionAnswer('schedule', (r) => {
  answerMissedRun((r.key ?? '').slice('schedule:'.length), core.pickedIndex(r) === 0)
  return 'app'
})

// After start-up (schedules are loaded and checked for missed runs by then).
export function setupAttention(): void {
  setupSpots()
  // Waiting cards left over from before whose card was answered: clear them once at start-up.
  const stale = new Set(leftoverWaitingCards(askRequests()))
  if (stale.size) settleAttention((r) => stale.has(r.id), 'The card it was waiting on was answered.')
  // A free usage reset when an account runs out: a card that only opens claude.ai (usageResetOffer.ts).
  setupResetOffers()
  // The file register: what each job made, its end-of-job review, the daily sweep and the weekly card (fileRegister.ts).
  setupFileRegister()
  // Any job that finished with a 3D model shows it in the orchestrator chat (finishedJobs.ts).
  setupFinishedJobs()
  // The computer-use guard: asks you when Evani's own jobs push the PC over its budget (resourceGuard.ts).
  setupResourceGuard()
  try {
    syncSchedules(schedulesView())
  } catch {
    // Schedules aren't available (e.g. a test instance).
  }
  setInterval(recheckReady, READY_RECHECK_MS).unref?.()
  // Threads that finished in the last couple of hours and still wait to be
  // checked get their item (once); older ones don't (core.READY_RECENT_MS). Counted from the
  // healthy report (health.ts afterHealthReport).
  afterHealthReport(STARTUP_REVIEW_MS, () => {
    const now = Date.now()
    for (const project of getState().projects) {
      try {
        if (getActivity(project.id).runs.some((r) => r.endedAt && now - r.endedAt <= core.READY_RECENT_MS)) {
          void getThreadReviews(project).catch(() => {})
        }
      } catch {
        // Its activity can't be read.
      }
    }
  })
}
