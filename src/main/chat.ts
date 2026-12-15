// The chat side: each project's one orchestrator conversation, run through the
// Claude Agent SDK. It's the same Claude Code as in a terminal, driven as a
// program so Evani.App can show it as a normal chat. Each conversation stays
// running in the background while you look at other projects.

import { getSessionMessages, type CanUseTool, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import './sdkWarnings' // drops the SDK's once-per-session "canUseTool will not be invoked" line (a known, intended setup)
import { ChatInbox, type ChatRuntime, type ChatTurnOutcome } from './chatRuntime'
import { noteParentPlanSessionStatus } from './planSessionCore'
import { takeDirectThreadNotes } from './threadDirectCore'
import { takeCheckNotes } from './threadStallCore'
import { toolGate } from './toolGate'
import { ClaudeChatRuntime, claudeTurnOutcome } from './claudeChatRuntime'
import { CodexChatRuntime, codexInput } from './codexChatRuntimeCore'
import { codexContextOf, saveCodexThread, type CodexContext } from '../shared/codexConversation'
import { noticeFor } from '../shared/rulebook'
import { startPacketMode } from './startPacketMode'
import { oneStartOn } from './oneStartMode'
import { readEngineHistory, saveEngineHistory } from './chatEngineHistory'
import { noteCodexChatUsage, readCodexUsage } from './providerAccounts'
import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import type { ChatItem, ChatState, ChatStatus, ChatEffort, ClaudeReadiness, Effort, ImageAttachment, PermissionChoice, PermissionModeName, Project, WebChat } from '../shared/types'
import { NEW_TITLE, renameWebChat, setWebChatRemote, setWebChatSession, titleFrom, webChatOptions } from './webChats'
import { parseRelay } from './queue'
import { parseEngineered, classifyMessage } from '../shared/promptEngineer'
import { runChatRestart, type ChatRestartFacts } from '../shared/chatRestart'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { activeOrchestratorAccount, offModelNote, orchestratorKey, resolveOrchestrator } from '../shared/accountOrchestrator'
import { describeTool, getActivity, endRuns, setJobPermissionSource, updateExternalRun } from './activity'
import { plainPermission } from '../shared/plainPermission'
import { gateOf } from '../shared/bypassGate'
import { headless } from './health'
import { orchestratorOptions, setChatNotice, transcriptExists, startingMode } from './orchestrator'
import { executionRoleForHook, orchestratorDenialFor } from './orchestratorExecutionCore'
import { bindDirectWork, ownerProjectWork, type DirectTurn } from './directProjectWorkCore'
import { requestMarkOf } from './completionRequestBridge'
import { researchPicksRefusal } from './researchResolveTool'
import { conceptReviewOn } from './conceptReview'
import { directProject } from '../shared/directProjectWork'
import { DIRECT_TURN_NOTE, MANAGED_TURN_NOTE } from '../shared/bible/orchestration'
import { projectRuleNote } from '../shared/bible/render'
import { getState, setProjectCeo, setProjectPermissionMode, updateState } from './store'
import { noteRateLimitEvent, setLiveUsageSource, usageForEligibility } from './usage'
import { createChatRetry, type ChatRetry } from './chatRetryCore'
import { claudeCrashRetries, codexRetryCause, mergeCarry, stoppedReason, usedUpLimit, withoutReceived, type ChatRetryView } from '../shared/chatRetry'
import { fileHasText } from './transcriptSearchCore'
import { connect as netConnect } from 'node:net'
import { DEFAULT_ACCOUNT, accountOf, historyOptions } from './accountDirs'
import { STARTUP_TIMEOUT_MS, STARTUP_TIMEOUT_REASON, holdsMessages, readinessFromAccount, readinessFromFailure, claudeAuthFailure, CLAUDE_AUTH_RECONNECT } from './launcherCore'
import { chromeChatStarted, chromeChatStopped, chromeInit, chromePermission, chromeToolLabel } from './chrome'
import { SPEND_ASK, spendVerdict } from '../shared/moneyGuard'
import { pushVerdict } from '../shared/pushGuard'
import { ceoCardStopWhy, ceoHoldStepFor, ceoHookAsked, ceoOnForJob, ownerStepFor, spendContextFor } from './moneyGuard'
import { noteOwnerAllowedStep, publishFamilyOf } from './ownerStepAllows'
import { CEO_MODE, CEO_PUSH, CEO_SDK_MODE, ceoOf, keyCardWaitWhy, switchAnswersCard } from '../shared/ceoMode'
import { keepResultImages, toolResultText } from './chatImages'
import { imageBlocks } from '../shared/imageAttach'
import { describeChromeResult, isChromeTool } from '../shared/chrome'
import { noteChatMessage } from './contextInfo'
import { needsReplyStyle, replyDetailOf, stripReplyStyle, withReplyStyle, type ReplyDetail } from '../shared/replyDetail'
import { goalOf, stripGoalNote, takeGoalNote } from '../shared/projectGoal'
import { parseForwarded } from '../shared/handoff'
import { parseWorkerReport, workerReportContext } from '../shared/workerReportFrame'
import { stripMentionNote } from '../shared/mentions'
import { isOwnerHeader, neutraliseOwnerMarks, ownerHeader, type OwnerVia } from '../shared/ownerWord'
import { sentByAi } from '../shared/messageOrigin'
import { isCheckInMessage } from '../shared/threadCheckIn'
import { trimItems } from '../shared/chatWindow'
import { keepsOpenResearchCard } from '../shared/askShow'
import { anchorKeys } from '../shared/cardPlace'
import { stopPlan, taskKind, type TaskKind } from './pausedWorkersCore'
import { lowerNewSessions } from './workPriority'
import { stepCategory, type SafetyStep } from '../shared/safety'
import { SUGGEST_WHY, permissionFactsOf, suggestAskInChat, suggestPermission, type PermissionSuggestion, type SuggestedPermissionItem } from '../shared/cardSuggest'
import { bypassAnswer, bypassAsksOf, bypassHookAnswer, effectiveMode, type BypassAsks } from '../shared/bypass'
import { launchPadReleaseStep, runLaunchPadMacCheck, runLaunchPadReleasePush } from './launchPadGrant'
import { releaseGrantNote, releasePushResultLine } from '../shared/launchPadGrant'
import { safetyLevel } from './safety'
import { sharedReadOk } from './collabReadCore'
import { sweepWorkJob } from './processJob'
import { accountName, admissionHold, ownSession, safetyListAsked, safetyListRule, waitForRoom } from './procOwner'
import { addEditGrant, decideEditStep } from './editGrant'
import { grantAllowed, grantCovers, grantFor, importEarlierOnce, toolReadAllowed } from './permissionRegister'
import { chimpVibeAction } from './codexMcpReadCore'
import { confirmToolPermission, type ToolPermissionOptions } from './toolPermissionCore'
export { codexReadAllowed, toolReadAllowed } from './permissionRegister'
import { TOOL_GRANT_LABELS, type ToolGrantScope } from '../shared/permissionRegister'
import { grantMatchOf, perActionReason, type GrantFacts, type PermissionGrant } from './permissionRegisterCore'
import { grantUsedNote } from '../shared/permissionRegister'
import { folderLabel, grantedEditNote } from '../shared/editGrant'
import { keyCardAnswered, keyDecisionFor, keyDecisionForStepAsync, keysAllGranted, keysFolder, setKeyAsker, wholeFolderAllowed } from './keyFolderGate'
import { maskSecrets } from '../shared/keyFolder'
import { KEY_NOT_BY_USER, KEY_REFUSED, keyCardOf, keySuggestFacts, type FolderKey, type KeyCard, type KeyChoice, type KeyDecision, type KeyRef } from '../shared/keyFolderKeys'
import { createPermissionLedger, joinCard, permissionAskFor, permissionItemId } from './permissionDedupeCore'
import { createRetryGrants, retryKey, RETRY_NOTE } from './retryGrantCore'
import { notePluginInit } from './plugins'
import { noteToolUse } from './mcpShared'
import { shieldLeadingSlashTag } from './slashRegistry'
import { timeSdkMessage } from './timeSplit'
import { queueSdkMessage, setQueueTaskStopper } from './computerQueue'
import { mergeBlocks, notARefusal, refusalSignal, safeguardBlockOf, safeguardItemId, type SafeguardAttempt, type SafeguardBlock } from '../shared/safeguardBlock'
import { attemptsOf, doneStepsOf, retriedNote, turnEndOf, type Pending, type SentMessage } from '../shared/safeguardRetry'
import { NO_ACTION, PICK_ACTION, RESEND_ACTION, stopSource, type NoticeSource } from '../shared/noticeSource'
import { catalogModelName } from '../shared/modelCatalog'
import { track } from './lagWatchCore'
import { planModelSwitch, type ModelSwitch } from '../shared/cacheAware'
import { claudeFallbackFor } from './modelFallbackNow'
import { accountModelToggles, togglesOf, modelAllowed, modelEffortOn, enforceChoice, requireModelAllowed, modelMode } from '../shared/modelToggles'
import { applyOrchestratorDefault } from '../shared/modelDefaults'
import { isAssistant } from '../shared/assistant'
import type { ProviderModelGroup } from '../shared/providerModelSettings'
import { isSideBySide, startsOnOpen } from './sideBySide'
import { startupGate } from './startupGateCore'
import { anotherAppNextToThis, chatOpenElsewhere } from './sessionGuard'
import { addOwnSessionWorker, ownSessionWorkers, stopOwnSessionWorker, stopOwnSessionWorkers } from './ownSessionWorkers'
import { refuseIfShredding } from './shredGate'
import { noteAppInterrupt, noteStopBy, noteUserInterrupt } from '../shared/stopBy'
import type { StoppedBy } from '../shared/workerEnd'
import { adoptCards, cardsToCarry, type Carried } from './chatHandoverCore'
import { ALREADY_DONE, JOB_ALLOWED_NOTE, JOB_DECLINED, jobCardDetail, modeRules, outwardOf, ownRequestSuggestion, type Outward } from './cardDeskCore'
import { REASONS } from '../shared/tessCommand'
import { answeredAfterCall, deskDrives, deskShadows, jobBook, noteDesk, recordAnswer, saveJobBook, scopeOf, setDeskRaiser } from './cardDesk'
import { onOpenCards, ownerWordFor, ownerWordMode } from './ownerGrants'
import { pauseGate, QUEUED_NOTE } from './pauseGateCore'
import { OwnModelUnavailable, checkOwnModel, ownModelDown, ownModelDownReadiness } from '../shared/ownModel'
import { providerSessionFor, providerViews } from './modelProviderTool'
import { evaniCloudConnections } from './evaniCloudConnection'
import type { SentAs } from './queue'
import { enterWorkerModelJob } from './workerModelJobs'
import { requestById, noteSentInput, acknowledgeInputs, noteRuntimeFrame, continueTask, clearTaskContinuation, noteAppOpened, noteOwnerOpened, noteScheduledInput, noteForwardedInput } from './completionRequestBridge'
import { scheduledParts } from '../shared/schedule'
import { messageAbout } from '../shared/startPacket'
import { appMessageJob, helperJob, knownRun, ownerStoppedCaller, OWNER_STOPPED_HELPER } from './startRefusalsCore'
import { sentClosed, sentDelivered, sentFinished, sentCanDeliver, sentLinked, sentUnlinked, type SentBinding } from './sentMessageBridge'
import { observeSentReply, finishSentReply, sentInputContext, revisedSentInput, attachToTurn, takeTurnRequests, type SentInputContext } from './sentReplyCore'
import { enterQQTask } from './qqConsent'
import { watchModelRun, modelOffReason } from './modelRunGuard'
import { helperSessionName } from './workerAccountCore'
import { askFirstMark, askFirstRun } from './askFirstRuns'
import { jobPermissionMark, permissionCarriedBy } from './jobPermissionRuns'
import type { PermissionMark } from '../shared/jobPermission'
import { setPublishModeSource } from './publishSwitch'
import { ASK_FIRST_MODE, isGeminiAskFirst, jobMode } from '../shared/askFirst'
// The project's own work folders (helpers' worktrees, the dev work folder) count as the project for its steps' cards.
import './workFolders'

// Account changes need the chat lifecycle. Supply the four reverse calls
// from the desktop entry so importing chat never starts the account or
// provider controllers. Keep each lookup live across account changes.
interface ChatAccounts {
  groups(): ProviderModelGroup[]
  needsReconnect(id: string): boolean
  authenticated(id: string): void
  rejected(id: string): void
}
let accountSource: ChatAccounts | undefined
export function setChatAccounts(source: ChatAccounts): void { accountSource = source }
function chatAccounts(): ChatAccounts {
  if (!accountSource) throw Error('The chat account service is not ready.')
  return accountSource
}
const getProviderModelGroups = () => chatAccounts().groups()

const MAX_TOOL_TEXT = 4000
const HISTORY_LIMIT = 400
const KEPT_IMAGE_MESSAGES = 12 // your latest messages with pictures, kept for "Send to …" (handoffControl.ts)
const codexCards = new Set<string>()

// Messages you type, handed to the SDK one at a time.
class Inbox extends ChatInbox<SDKUserMessage> {}

interface Chat {
  editRuntime?: string
  editPending?: Set<string>
  editInputs?: Map<string, string>
  editConsumed?: Set<string>
  editStamped?: boolean
  editContexts?: Map<string, SentInputContext>
  editPrimary?: string
  turnAttached?: Set<string> // requests with no message of their own, answered by this turn (sentReplyCore.ts attachToTurn)
  turnRead?: Set<string>
  unwatchModel?: () => void
  workerModels?: Record<string, string | undefined>
  modelHeld?: boolean
  project: Project
  query: Query | null
  runtime?: ChatRuntime<SDKUserMessage, SDKMessage>
  codex?: CodexChatRuntime
  codexStart?: AbortController
  engineHistory?: boolean
  switchContext?: string
  inbox: Inbox | null
  items: ChatItem[]
  status: ChatStatus
  // Permission questions waiting for your answer, by item id (a message replaces "The user declined this.").
  pending: Map<string, (allow: boolean, message?: string) => void>
  // The reply being streamed right now (its API message id).
  streamId?: string
  // Tasks (worker agents, shell steps) still running, by task id, with their
  // kind, so a pause knows which workers to wait for and which steps it may cut off.
  tasks?: Map<string, TaskKind>
  // When its Claude Code process started (Stage 5 S4, chatSessionStartedAt): a helper inside an earlier process of the
  // orchestrator went with it.
  queryAt?: number
  // When it was last in use (a turn began or ended, its session started): idle chats let their session go (chatIdle.ts).
  lastActiveAt?: number
  // You pressed Stop: the turn ending now isn't a cue to send queued messages.
  stopping?: boolean
  // Settles once the running session's message loop has ended (closeChatAndWait).
  ended?: Promise<void>
  // The pictures in your latest few messages, by chat item id (the items only
  // count them), so one can be forwarded to another project (userMessage).
  images?: Map<string, ImageAttachment[]>
  // A web chat (webChats.ts), not an orchestrator: keyed by its own id, with
  // `project` standing for it (its folder and account). It stays out of the
  // orchestrator's listeners (queue, Next steps, attention, Chrome, context).
  web?: WebChat
  // The reply-style note's level as last sent since this run started (or since
  // the conversation was compacted); a message only carries the note when it changes.
  replyStyle?: ReplyDetail
  // The project goal (projectGoal.ts) in the system prompt this run started with, and the
  // goal the orchestrator has last seen (that, or the last one-off update note). When you
  // change the goal mid-run, your next message carries a note once, then this catches up.
  goalAtStart?: string
  goalSeen?: string
  // What the chat says while the compaction Evani.App asked for runs (compactChat).
  compactNotice?: string
  // Waiting for room to start (the PC is busy or 12 sessions run; procOwner.ts):
  // messages wait in `inbox`, and it starts by itself when there's room.
  admitting?: boolean
  // Waiting for room (holdStart): start now anyway. Your own message never waits behind the ceiling.
  roomJump?: () => boolean
  // The running session talks to this model of the user's own (Project.chatProvider; ownModel.ts),
  // and the id of the latest "can't reach your model" card in this chat, if any.
  ownModel?: { id: string; name: string }
  ownModelCard?: string
  // Messages sent while the model was being checked, kept while it can't be reached: they go
  // out with the next start that goes ahead (Try again, or after Switch this project to Claude).
  ownModelHeld?: SDKUserMessage[]
  // The engine didn't answer in time: Evani.App's own tries (REPO-46, chatRetryCore.ts). startSent: the messages handed
  // to this start's engine before it answered; retryCarry: those (minus any it had received) waiting for the next try;
  // retryHeld: the owner pressed Stop on the tries, so nothing starts again by itself until Try again or his own message.
  retryCtl?: ChatRetry
  startSent?: SDKUserMessage[]
  retryCarry?: SDKUserMessage[]
  retryCarryCheck?: Promise<void>
  retryHeld?: boolean
  // A look at a closed chat for a paired phone (peekChat): never started, never shown in the window.
  peek?: boolean
  // A model you picked while a reply was in progress: it takes over when that turn
  // ends, so the reply keeps its prompt cache (shared/cacheAware.ts).
  pendingModel?: string
  userModel?: string
  userModelKey?: string
  // The messages sent since the last turn ended, as sent (text, pictures, options):
  // what goes again, unchanged, if Claude's safety check stops the turn (safeguardRetry.ts).
  turnSent?: SentMessage<SendOptions>[]
  // A worker's notification that started this turn (no message of ours in it): names a
  // safety-check stop's source when nothing was sent (noticeSource.ts).
  turnNotification?: string
  // A safety-check stop seen live in this turn: its card waits for the turn's end,
  // which decides between trying again by itself and the card. `signal`: the API's
  // own refusal signal (stop_reason / stop_details "refusal"), not just its error text.
  safeguardPending?: Pending
  // This turn was refused for a usage limit (a real 429, error "rate_limit"): at the
  // turn's end Automatic accounts may move the session and send it again (onLimitHit).
  limitHit?: boolean
  limitText?: string // the refusal's own words (its reset time), for the usage pause
  // This chat's permission check and card (startChat's canUseTool), for steps that don't come through
  // its own session: a Codex worker's call to one of the project's shared tools (askChatPermission).
  canUseTool?: CanUseTool
}

// Remote Control from the SDK (Query.enableRemoteControl, not in its typings yet).
interface RemoteControl {
  enableRemoteControl(
    enabled: boolean,
    name?: string,
    options?: { reattachSessionId?: string; keepSessionOnExit?: boolean }
  ): Promise<{ session_url?: string; bridge_session_id?: string } | undefined>
  renameSession?(title: string): Promise<void>
}
const remoteOf = (q: Query) => q as unknown as RemoteControl

function keepImages(chat: Chat, itemId: string, images: ImageAttachment[]): void {
  if (!images.length) return
  const kept = (chat.images ??= new Map())
  kept.delete(itemId)
  kept.set(itemId, images)
  while (kept.size > KEPT_IMAGE_MESSAGES) kept.delete(kept.keys().next().value!)
}

const chats = new Map<string, Chat>()

// Only an actual submission in the current chat can opt into this role. An
// automatic wake-up, a mixed turn or an old session cannot inherit the last job.
function directInput(project: Project, options: SendOptions, text: string): boolean {
  if (!options.submissionId || options.owner !== 'chat' || process.env.EVANI_SAFE_MODE === '1') return false
  const request = requestById(project.id, options.submissionId)
  if (!request) return false
  return ownerProjectWork({
    project, settings: getState().settings, options, request,
    current: requestMarkNow(project.id), mark: requestMarkOf(project.id, options.submissionId),
    engineered: !!parseEngineered(text)
  }) && !conceptReviewOn(project.id) && !researchPicksRefusal(project.id, request.request.text)
}

function directTurn(chat: Chat, project: Project): DirectTurn | undefined {
  if (chat.web || chat.stopping || chat.turnNotification || !chat.turnSent?.length ||
      project.path !== chat.project.path || project.chatAccount !== chat.project.chatAccount ||
      !chat.turnSent.every(s => directInput(project, s.options, s.text))) return
  const runs = getActivity(project.id).runs
  return {
    identity: chat.turnSent[chat.turnSent.length - 1],
    busy: runs.some(r => !r.endedAt && !r.archived && !r.copy?.folder),
    readOnly: chat.turnSent.some(s => /\b(?:(?:ideas|advice|suggestions|explanation|analysis) only|do not (?:edit|implement|make changes))\b/i.test(s.text))
  }
}

bindDirectWork(projectId => {
  const chat = chats.get(projectId)
  if (!chat?.status.busy) return
  const project = getState().projects.find(p => p.id === projectId)
  return project && directTurn(chat, project)
})
// The chat a step asks in: the one the window shows for that project now (chatHandoverCore.ts). `owner` is the
// chat a permission check was made for; a worker in a session of its own keeps that check after it is replaced.
function liveChat(owner: Chat): Chat {
  return chats.get(owner.project.id) ?? owner
}
// Cards a replaced chat left waiting for workers still running in a session of their own, by chat id, until the
// chat that replaces it opens and takes them (forgetChat, openChat).
const carriedCards = new Map<string, Carried<(allow: boolean, message?: string) => void, ChatItem>>()
function modelTurnAnswer(chat: Chat, input: any): object {
  const run = input.agent_id ? getActivity(chat.project.id).runs.find((r) => r.id === input.agent_id) : undefined
  const model = input.agent_id ? run?.model || chat.workerModels?.[run?.worker || input.agent_type] : chat.status.model
  return model && modelMode(model) === 'off' ? { continue: false, stopReason: modelOffReason(model) } : {}
}

function watchChatModels(chat: Chat): void {
  chat.unwatchModel?.()
  const workers = () => chat.web ? [] : getActivity(chat.project.id).runs.filter((r) => !r.endedAt && !r.workerSessionId && !r.codexModel && !r.sessionId)
  const modelOf = (r: ReturnType<typeof workers>[number]) => r.model || chat.workerModels?.[r.worker]
  chat.unwatchModel = watchModelRun(
    () => [chat.status.model, ...(chat.query ? workers().map(modelOf) : [])].filter((m): m is string => !!m),
    (model) => {
      const reason = modelOffReason(model)
      // The chat itself moves to a model that is on and carries on, saying so (REPO-24). Held only when
      // no model is on for it (or the switch fails): then picking a model or Start again releases it.
      if (chat.status.model === model && !moveOffModel(chat, model)) {
        // Claude workers share this process. Interrupt the parent only; live hooks hold
        // its notification/tool-result turns while workers on other models carry on.
        if (chat.query) void chat.query.interrupt().catch(() => {})
        else {
          chat.ownModelHeld = [...(chat.ownModelHeld ?? []), ...(chat.inbox?.take() ?? [])]
          stopChat(chat.project.id)
        }
        chat.modelHeld = true // after stopChat (which clears it): the model you pick next starts it again
        notice(chat, reason, 'error')
        sendStatus(chat, { busy: false, busySince: undefined })
        setReadiness(chat, { state: 'error', reason, since: Date.now() })
      }
      for (const run of workers().filter((r) => modelOf(r) === model)) {
        void stopAgentTask(chat.project.id, run.id)
        releasePermissions(reason, [chat.project.id], run.id)
        updateExternalRun(chat.project.id, run.id, { modelNote: reason })
        endRuns(chat.project.id, [run.id], reason, 'stopped')
        notice(chat, reason, 'error')
      }
    }
  )
}
// A chat whose model is switched off moves by itself (the owner's rule, 2026-11-15, REPO-24).
// The running session moves to the model the chat's box now shows (resolveOrchestrator's fallback: the account's
// starting model if it is on, else the usual middle one), mid-turn too, so the work carries on; its conversation is
// kept. The saved choice is left as it is (switching the model back on brings it back). False: nothing to move to.
function moveOffModel(chat: Chat, off: string): boolean {
  if (chat.web || (!chat.query && !chat.codex)) return false
  let route: ReturnType<typeof resolveOrchestrator>
  let groups: ProviderModelGroup[]
  try {
    const p = liveProject(chat.project)
    if (chat.userModel && modelMode(chat.userModel) === 'off') { chat.userModel = undefined; chat.userModelKey = undefined }
    groups = getProviderModelGroups()
    route = resolveOrchestrator(getState().settings, p, groups, { userModel: chatUserModel(p.id) })
  } catch {
    return false
  }
  const to = route.model
  if (!to || to === off || modelMode(to) === 'off') return false
  if (chat.pendingModel && modelMode(chat.pendingModel) === 'off') chat.pendingModel = undefined
  const name = (id: string) => groups.flatMap((g) => g.models).find((m) => m.id === id)?.name || id
  chat.modelHeld = false
  sendStatus(chat, { model: to })
  if (chat.query) {
    const q = chat.query
    Promise.resolve().then(() => q.setModel(to)).then(
      () => { if (route.effort && chat.query === q) q.applyFlagSettings?.({ effortLevel: route.effort as ChatEffort })?.catch?.(() => {}) },
      (e) => {
        if (chat.query !== q) return
        // It couldn't move: stop the turn on the model that is off, as before; picking a model releases it.
        chat.modelHeld = true
        void q.interrupt().catch(() => {})
        notice(chat, `Couldn’t move this chat to ${name(to)}: ${(e as Error).message}. Choose a model in this chat.`, 'error')
        sendStatus(chat, { model: off, busy: false, busySince: undefined })
        setReadiness(chat, { state: 'error', reason: modelOffReason(off), since: Date.now() })
      }
    )
  } else {
    chat.codex!.setModel(to)
    chat.codex!.setEffort(route.effort)
  }
  notice(chat, offModelNote(name(off), name(to)))
  // A chat held earlier (its readiness says the model is off) is ready again: what waits goes now.
  if (chat.status.readiness?.state === 'error' && chat.status.readiness.reason === modelOffReason(off)) setReadiness(chat, { state: 'ready', since: Date.now() })
  return true
}

// A hold put on a chat because its model was switched off ends: it is ready again and what waited goes, in order.
function releaseModelHold(chat: Chat): void {
  if (!chat.modelHeld) return
  chat.modelHeld = false
  if ((chat.query || chat.codex) && chat.status.readiness?.state === 'error') setReadiness(chat, { state: 'ready', since: Date.now() })
}

function requireChatModel(chat: Chat, model = chat.status.model): void {
  const state = getState()
  const p = state.projects.find((p) => p.id === chat.project.id) ?? chat.project
  if (!model) return
  const groups = getProviderModelGroups()
  const route = resolveOrchestrator(state.settings, p, groups, { userModel: chatUserModel(p.id) })
  // No running session: its next start picks the model the box shows (never one that is off; resolveOrchestrator
  // above refuses only when none is on), not the one it last ran on.
  if (!chat.query && !chat.codex && model === chat.status.model) return
  const group = groups.find(g => g.engine === (route.engine === 'own' ? 'custom' : route.engine === 'codex' ? 'openai' : 'claude') && (g.id === route.account || g.aliases?.includes(route.account)))
  const policy = accountModelToggles(togglesOf(state.settings), group?.modelModes, group?.disabledModelEfforts)
  if (!modelAllowed(model, route.model === model && route.userSelected, policy) || route.effort && !modelEffortOn(policy, model, route.effort)) throw new Error(`${model} or its effort is unavailable for this account in Settings > Chat & agents > Models.`)
}
// Running orchestrators can read plan usage through the SDK (see usage.ts).
// Each reads its own project's Claude account.
setLiveUsageSource(() => [...chats.values()].filter((c) => c.query && !c.project.chatProvider).map((c) => ({ query: c.query!, busy: c.status.busy, account: accountOf(c.project) })))
let ui: WebContents | null = null

export function setChatUi(webContents: WebContents): void {
  ui = webContents
}

// Others that want to know when an orchestrator is ready for its next message:
// a turn ended normally with nothing else waiting, or it has just started and
// Claude Code has answered, signed in (see readiness below).
// The queue (queue.ts) sends what you queued then.
type ReadyListener = (projectId: string) => void
const readyListeners: ReadyListener[] = []
export function onChatReady(listener: ReadyListener): void {
  readyListeners.push(listener)
}

// Others that want to know when a live turn has ended normally with nothing
// else to follow (unlike onChatReady, not when it has just started), e.g. to
// see whether its final reply asks you something (attention.ts, with lastReply).
const replyDoneListeners: ((projectId: string) => void)[] = []
export function onReplyDone(listener: (projectId: string) => void): void {
  replyDoneListeners.push(listener)
}

function ready(chat: Chat): void {
  if (chat.web || chat.modelHeld) return
  for (const listener of readyListeners) {
    try {
      listener(chat.project.id)
    } catch {
      // A listener's problem mustn't break the chat.
    }
  }
}

// Others that want to hear what reaches an orchestrator and how its turns end
// (Next steps: a step sent to it leaves the list, and comes back if the turn
// that took it errors or is stopped; see nextStepsCore.ts).
type SentListener = (projectId: string, text: string, options: SendOptions) => void
type TurnEndListener = (projectId: string, outcome: ChatTurnOutcome) => void
const sentListeners: SentListener[] = []
const turnEndListeners: TurnEndListener[] = []
export function onMessageSent(listener: SentListener): void {
  sentListeners.push(listener)
}
export function onTurnEnd(listener: TurnEndListener): void {
  turnEndListeners.push(listener)
}
function tell<A extends unknown[]>(listeners: ((...args: A) => void)[], ...args: A): void {
  for (const listener of listeners) {
    try {
      listener(...args)
    } catch {
      // A listener's problem mustn't break the chat.
    }
  }
}

// Whether a project's orchestrator is running and mid-turn. `starting`: it
// can't take a message yet (starting, or not signed in), so the queue holds them.
// `retryStopped`: the owner stopped the retries of an engine that didn't answer (REPO-46): nothing goes until he acts.
export function chatStatus(projectId: string): { open: boolean; connected: boolean; busy: boolean; starting: boolean; compacting: boolean; retryStopped: boolean } {
  const chat = chats.get(projectId)
  return {
    open: !!chat,
    connected: !!chat?.query || !!chat?.codex || !!chat?.admitting,
    busy: !!chat?.status.busy,
    // Its own model can't be reached (ownModel.ts): messages wait too, until Try again finds it
    // answering, or you switch the project to Claude. Nothing goes to Claude by itself.
    // Retrying an engine that didn't answer (REPO-46): nothing is sent into it until it answers.
    starting: (!!chat?.query && holdsMessages(chat.status.readiness)) || !!chat?.admitting || (!!chat && !chat.query && ownModelDown(chat.status.readiness)) || !!chat?.retryCtl || !!chat?.retryHeld,
    compacting: !!chat?.status.compacting,
    retryStopped: !!chat?.retryHeld
  }
}

// The model a project's running orchestrator uses now (after any switch), if known.
// Keep-warm pings use the same one, so they read the same cache (keepWarm.ts).
export function chatModel(projectId: string): string | undefined {
  const chat = chats.get(projectId)
  return (chat?.query || chat?.codex) && !chat.web ? chat.status.model : undefined
}

export function activeChatDetails(projectId: string) {
  const chat = chats.get(projectId)
  if (!chat || chat.web || !chat.status.busy) return
  return { model: chat.status.model, since: chat.status.busySince, codex: !!chat.codex }
}

// A trusted in-session user switch (for example on the safeguard card), not agent prose.
export function chatUserModel(projectId: string): string | undefined {
  const chat = chats.get(projectId)
  if (!chat?.userModel) return undefined
  const p = getState().projects.find(p => p.id === projectId) ?? chat.project
  const { engine, account } = activeOrchestratorAccount(p)
  return chat.userModelKey === orchestratorKey(engine, account) ? chat.userModel : undefined
}

export function setCodexChatModel(projectId: string, model: string): void {
  const chat = chats.get(projectId)
  if (!chat) return
  chat.codex?.setModel(model)
  const p = getState().projects.find(p => p.id === projectId)
  if (p) chat.codex?.setEffort(resolveOrchestrator(getState().settings, p, getProviderModelGroups()).effort)
  sendStatus(chat, { model })
}

// ---- Is Claude ready? ----
// Each start goes starting -> ready (Claude Code answered and is signed in) or
// error (not signed in, it stopped, or no answer within a minute). The chat
// header, the sidebar and the tray show it (tray.ts). "Try again" restarts it.

const IDLE: ClaudeReadiness = { state: 'idle' }

// On Bypass, what you still want asked (Settings › Chat & agents › Safety), read at each step.
export function bypassAsks(): BypassAsks {
  return bypassAsksOf(getState().settings)
}

// The permission mode the project's chat runs in now (a worker in a session of its own follows it). A chat with no
// running session to say its mode (opened idle, replaced by an account move or a fresh conversation, waiting for room
// to start), or no chat at all, runs in the mode the owner chose for the project: its helpers never lose Bypass in
// that gap (shared/bypass.ts effectiveMode).
export function chatPermissionMode(projectId: string): PermissionModeName | undefined {
  const c = chats.get(projectId)
  if (c) return modeOf(c) as PermissionModeName | undefined
  const p = getState().projects.find((x) => x.id === projectId)
  return p ? startingMode(p) : undefined
}
function modeOf(chat: Chat): string | undefined {
  if (chat.web) return chat.status.permissionMode
  return effectiveMode(chat.status.permissionMode, startingMode(liveProject(chat.project)))
}
// The permission mode one helper's session runs in, and its steps are judged by: ask-first for a job the owner switched
// on its card (SAFE-29, src/shared/askFirst.ts), else the mode its job was requested in (src/shared/jobPermission.ts,
// OWN-13: a later switch of the chat's mode doesn't change it), else (a run with no mark) the chat's mode now.
// `askFirst`: the caller already knows it is one; `carried`: the job's mark its brief carries on (both for a start whose
// run record is not written yet). The orchestrator's own mode is the chat's, live.
export function jobPermissionMode(projectId: string, runId: string | undefined, askFirst = false, carried?: PermissionMark | null): PermissionModeName | undefined {
  const own = jobPermissionMark(projectId, runId)
  const mark = own === undefined ? carried : own
  // A mark that can't be read counts as ask mode (the third review's S5): fail closed, never the chat's mode now.
  const recorded = (mark === null ? 'default' : mark?.mode) as PermissionModeName | undefined
  return jobMode(recorded ?? chatPermissionMode(projectId), askFirst || askFirstRun(projectId, runId)) as PermissionModeName | undefined
}
// The mode a step is judged in on the card check (canUseTool): ask-first for a job the owner switched to it, a helper's
// in the mode its job was requested in (OWN-13; for a helper inside this session too, which the session's first hook
// puts here: src/shared/jobModeAsk.ts), the orchestrator's own and a web chat's in the chat's mode now.
export function stepModeFor(projectId: string, agentID: string | undefined, o: { web: boolean; askFirst: boolean; chatMode: string | undefined }): string | undefined {
  if (o.askFirst) return ASK_FIRST_MODE
  if (o.web || !agentID || agentID === 'orchestrator') return o.chatMode
  return jobPermissionMode(projectId, agentID) ?? o.chatMode
}
// The job's mark a start's brief carries on (workerAccount.ts, threadDirect.ts), before its own record is written.
export const carriedPermission = (projectId: string, prompt: string | null | undefined): PermissionMark | null | undefined => permissionCarriedBy(projectId, prompt)
// A new helper's run is marked with the chat's mode now and whether CEO mode is on (activity.ts, at its start).
setJobPermissionSource((projectId) => {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return null
  return { mode: chatPermissionMode(projectId), ceo: !!ceoOf(project) }
})
// The mode a request is made in, kept on its record when the owner makes it (promptEngineer.ts; OWN-13, the fourth
// review's S2): the chat's mode now and whether CEO mode is on. Null when it can't be read (its helpers then ask first).
export function requestMarkNow(projectId: string): PermissionMark | null {
  try {
    const project = getState().projects.find((p) => p.id === projectId)
    const mode = project ? chatPermissionMode(projectId) : undefined
    return project && mode ? { mode, ceo: !!ceoOf(project), at: Date.now() } : null
  } catch {
    return null
  }
}
// Whether publishing goes ahead without asking (ASK-25, publishSwitch.ts): judged by the job's mode (an ask-first job
// still asks), or the chat's for the orchestrator.
setPublishModeSource((projectId, agentId) => jobPermissionMode(projectId, agentId && agentId !== 'orchestrator' ? agentId : undefined))
// What the helper is told when an answer made for the owner (away, Burn mode, a switch to Bypass) would have allowed a
// step of an ask-first job: only his own click does.
export const ASK_FIRST_NOT_BY_OWNER =
  'This job is in ask-first mode: only the owner’s own Allow lets a step run, and this answer was made for them while they were away. Leave this step for now, do not try another way to do the same thing, carry on with what does not need it, and say in your report that it waits for the owner.'

// A Codex worker's call to one of the project's shared tools that a Claude worker's step would need
// the user's OK for (codexSharedTools.ts): the very check and card a Claude worker's step gets here
// (Bypass, the key card, one card per step), naming the run's thread. Null when the project's chat
// isn't running (not started since Evani.App opened, or stopped): then the call gets the hand-back.
type DeskPermissionOptions = { agentID: string; toolUseID: string; signal: AbortSignal; toolReadBinding?: ToolPermissionOptions['toolReadBinding'] }

export function askChatPermission(projectId: string, toolName: string, input: Record<string, unknown>, o: DeskPermissionOptions): Promise<PermissionResult> | null {
  // Only while the chat's session runs: a stopped chat's card would wait on a session that's gone.
  const c = chats.get(projectId)
  const ask = c && (c.query || c.codex || c.admitting) ? c.canUseTool : undefined
  // (This chat's canUseTool always answers itself: it never hands back null.)
  const options: ToolPermissionOptions = { ...o, requestId: o.toolUseID, mcpServer: { name: toolName.startsWith('mcp__desktop__') ? 'desktop' : 'vibedeck', source: 'sdk' } }
  if (ask) return ask(toolName, input, options) as Promise<PermissionResult>
  // The one card desk (cardDesk.ts, tools.cardDesk on): the card never needs a running chat (no hand-back).
  if (deskDrives() || chimpVibeAction(toolName)) return deskPermission(projectId, toolName, input, o)
  if (deskShadows()) noteDesk('codex', 'helper', toolName, 'hand-back', 'card')
  return null
}

// The card desk's card for a step that doesn't come through the project's chat session (an OpenAI helper's Evani tool
// call or shell step): the same card, in the project's chat, which is opened quietly (no session starts) when it
// isn't open; its sidebar tag, notification and phone card come with it (attention.ts). Answered wherever you answer
// it: the window, the phone or the sidebar, also after the chat is replaced (chatHandoverCore.ts).
export async function deskChatPermission(projectId: string, toolName: string, input: Record<string, unknown>, o: { agentID: string; toolUseID: string; signal: AbortSignal }): Promise<PermissionResult> {
  return deskPermission(projectId, toolName, input, o)
}
// The project's chat for a card, opened quietly (its history, no session) when it isn't open. False: no such project.
async function openForDesk(projectId: string): Promise<boolean> {
  if (chats.get(projectId)) return true
  const p = getState().projects.find((x) => x.id === projectId)
  if (!p) return false
  try {
    await openChat(p, undefined, { idle: true })
  } catch (e) {
    console.warn(`The card desk couldn't open ${p.name}'s chat for a card: ${(e as Error).message}`)
  }
  return !!chats.get(projectId)
}
async function deskPermission(projectId: string, toolName: string, input: Record<string, unknown>, o: DeskPermissionOptions): Promise<PermissionResult> {
  await openForDesk(projectId)
  const c = chats.get(projectId)
  // A chat opened quietly has no session to say its mode: the project's own (Bypass stays Bypass for the mode rules).
  if (c && !c.web && !c.status.permissionMode) sendStatus(c, { permissionMode: startingMode(liveProject(c.project)) })
  if (!c) return { behavior: 'deny', message: 'This project is no longer in Evani.App, so the step was not run.' }
  const live = (c.query || c.codex || c.admitting) && c.canUseTool ? c.canUseTool : (deskAsks.get(c) ?? deskAsks.set(c, makeAskTool(c)).get(c)!)
  const options: ToolPermissionOptions = { ...o, requestId: o.toolUseID, mcpServer: { name: toolName.startsWith('mcp__desktop__') ? 'desktop' : 'vibedeck', source: 'sdk' } }
  return live(toolName, input, options) as Promise<PermissionResult>
}
// A chat with no running session asks through a card check of its own (the same one a session's would be).
const deskAsks = new WeakMap<Chat, CanUseTool>()
setDeskRaiser((projectId, tool, input, o) => deskPermission(projectId, tool, input, o) as Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }>)

export function chatReadiness(projectId: string): ClaudeReadiness {
  return chats.get(projectId)?.status.readiness ?? IDLE
}

const readinessListeners: ((projectId: string, readiness: ClaudeReadiness) => void)[] = []
export function onReadinessChange(listener: (projectId: string, readiness: ClaudeReadiness) => void): void {
  readinessListeners.push(listener)
}

function setReadiness(chat: Chat, readiness: ClaudeReadiness): void {
  if (chat.modelHeld && readiness.state === 'ready') return
  // Retrying (REPO-46): a start while it retries keeps the live line; an answer ends the tries; another end
  // (a sign-in problem, a start refused) ends them quietly, and its own words show instead.
  const ctl = chat.retryCtl
  if (ctl && readiness.state === 'starting' && !readiness.retry) readiness = { ...readiness, ...(ctl.view() ? { retry: ctl.view()! } : {}) }
  else if (ctl && readiness.state !== 'starting') {
    chat.retryCtl = undefined
    retrySettling.add(chat)
    try { if (readiness.state === 'ready') ctl.answered(); else ctl.end() } finally { retrySettling.delete(chat) }
  }
  if (readiness.state === 'ready') { chat.startSent = []; chat.retryCarry = undefined }
  const before = chat.status.readiness
  if (before?.state === readiness.state && before.reason === readiness.reason && JSON.stringify(before.retry) === JSON.stringify(readiness.retry) && !!before.retryStopped === !!readiness.retryStopped) return
  sendStatus(chat, { readiness })
  if (!chat.web) for (const listener of readinessListeners) {
    try {
      listener(chat.project.id, readiness)
    } catch {
      // A listener's problem mustn't break the chat.
    }
  }
  // Ready for messages: send what was queued meanwhile.
  if (readiness.state === 'ready' && !chat.status.busy) ready(chat)
}

function rejectedClaudeAuth(chat: Chat, error: unknown): boolean {
  if (chat.ownModel || !claudeAuthFailure(error)) return false
  chatAccounts().rejected(accountOf(chat.project))
  setReadiness(chat, readinessFromFailure(error, Date.now()))
  return true
}

// Claude Code's first answer says which account it's signed in as.
function checkReady(chat: Chat, q: Query): void {
  // No answer within a minute: it isn't left at an error any more; Evani.App tries again by itself until it answers
  // or the owner presses Stop (REPO-46). A sign-in Evani.App already knows is refused shows the sign-in card instead.
  const timer = setTimeout(() => {
    if (chat.query !== q || chat.status.readiness?.state !== 'starting') return
    if (!chat.ownModel && chatAccounts().needsReconnect(accountOf(chat.project))) {
      setReadiness(chat, { state: 'error', signedOut: true, reason: CLAUDE_AUTH_RECONNECT, since: Date.now() })
      return
    }
    if (chat.retryHeld) return setReadiness(chat, { state: 'error', reason: STARTUP_TIMEOUT_REASON, since: Date.now() })
    retryOf(chat).failed('no-answer')
  }, STARTUP_TIMEOUT_MS)
  q.initializationResult()
    .then((init) => {
      if (chat.query !== q) return
      // On a model of the user's own there is no Claude sign-in to check: it answered, so it's ready.
      if (chat.ownModel) return ownModelReady(chat)
      if (chatAccounts().needsReconnect(accountOf(chat.project))) {
        setReadiness(chat, { state: 'error', signedOut: true, reason: CLAUDE_AUTH_RECONNECT, since: Date.now() })
        return
      }
      setReadiness(chat, readinessFromAccount(init?.account, accountOf(chat.project) === DEFAULT_ACCOUNT, Date.now()))
    })
    .catch((e) => {
      if (chat.query !== q || rejectedClaudeAuth(chat, e)) return
      // It stopped before it answered: started again by itself, unless that can't help (not installed).
      if (!chat.retryHeld && claudeCrashRetries(errorWords(e), false)) return retryOf(chat).failed('crashed')
      setReadiness(chat, readinessFromFailure(e, Date.now(), !chat.ownModel))
    })
    .finally(() => clearTimeout(timer))
}

// ---- The engine didn't answer: Evani.App tries again by itself (REPO-46; chatRetryCore.ts, shared/chatRetry.ts) ----
// Until it answers or the owner presses Stop, with the try count and Stop on the chat's live line. A try is the same
// conversation started again on the same account and model. Never twice: the messages handed to the stalled engine
// (startSent) are carried to the next try, minus any its transcript shows it had received; meanwhile the chat counts
// as starting, so the send queues hold everything else.

const retrySettling = new WeakSet<Chat>()
const errorWords = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : '')

function engineName(chat: Chat): string {
  const p = liveProject(chat.project)
  return p.chatAccount ? 'Codex' : chat.ownModel?.name ?? (p.chatProvider ? 'Your own model' : 'Claude Code')
}

function retryOf(chat: Chat): ChatRetry {
  return (chat.retryCtl ??= createChatRetry({
    engine: engineName(chat),
    online: () => engineOnline(chat),
    usage: () => retryUsage(chat),
    retire: () => retireForRetry(chat),
    start: () => retryStart(chat),
    show: (view) => showRetry(chat, view),
    stopped: () => retryStopped(chat)
  }))
}

function showRetry(chat: Chat, view: ChatRetryView | null): void {
  if (!view) {
    if (chat.retryCtl && !chat.retryCtl.active()) chat.retryCtl = undefined
    const r = chat.status.readiness
    if (!retrySettling.has(chat) && r?.retry) { const { retry: _, ...rest } = r; sendStatus(chat, { readiness: rest }) }
    return
  }
  // Straight to the window (setReadiness would merge the view it already has).
  const r = chat.status.readiness
  sendStatus(chat, { readiness: { state: 'starting', retry: view, since: r?.state === 'starting' ? r.since ?? Date.now() : Date.now() } })
  if (r?.state !== 'starting' && !chat.web) for (const listener of readinessListeners) {
    try { listener(chat.project.id, chat.status.readiness!) } catch { /* a listener's problem mustn't break the chat */ }
  }
}

// The internet, as far as reaching the engine's own service goes: false only when it surely can't be reached.
// A proxy, or a model of the user's own (often on this PC or the local network): can't tell, so it counts as online.
function engineOnline(chat: Chat): Promise<boolean | null> {
  const p = liveProject(chat.project)
  if (chat.ownModel || p.chatProvider || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ANTHROPIC_BASE_URL) return Promise.resolve(null)
  const host = p.chatAccount ? 'chatgpt.com' : 'api.anthropic.com'
  return new Promise((resolve) => {
    const socket = netConnect({ host, port: 443 })
    const done = (v: boolean | null) => { clearTimeout(timer); socket.destroy(); resolve(v) }
    const timer = setTimeout(() => done(false), 8000)
    socket.once('connect', () => done(true))
    socket.once('error', (e: NodeJS.ErrnoException) => done(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ETIMEDOUT', 'ECONNREFUSED'].includes(e.code ?? '') ? false : null))
  })
}

// The account's limit for this chat used up (the usage meter's last reading; no extra read): wait for its reset.
function retryUsage(chat: Chat): { resetsAt?: number; limit?: string } | null {
  const p = liveProject(chat.project)
  if (chat.web || chat.ownModel || p.chatAccount || p.chatProvider) return null
  try { return usedUpLimit(usageForEligibility(accountOf(p)).limits, chat.status.model, Date.now()) } catch { return null }
}

// Stop the stalled engine. Its messages are kept for the next start (never dropped, never sent twice); no turn end is
// told, so the send queues don't send them again themselves, and the chat stays "connecting" (connected) meanwhile.
function retireForRetry(chat: Chat): void {
  const handed = chat.startSent ?? []
  chat.startSent = []
  const unread = chat.inbox?.take() ?? []
  if (chat.codexStart || chat.codex) {
    chat.codexStart?.abort()
    chat.codexStart = undefined
    chat.codex?.close()
    chat.codex = undefined
  } else if (chat.query) {
    const q = chat.query
    chat.query = null
    chat.tasks?.clear()
    chat.turnSent = []
    chat.turnNotification = undefined
    chat.safeguardPending = undefined
    chat.runtime?.close()
    if (!chat.web) chromeChatStopped(chat.project.id, q)
  }
  chat.runtime = undefined
  chat.admitting = false
  chat.roomJump = undefined
  chat.inbox?.close()
  chat.inbox = null
  permissionEventOf(chat, { kind: 'stopped' })
  sendStatus(chat, { busy: false, busySince: undefined, inChatTasks: 0 })
  const carry = mergeCarry(chat.retryCarry, handed, unread)
  chat.retryCarry = carry
  // Received before it stalled (in its transcript under the message's id): kept out of the next start.
  chat.retryCarryCheck = receivedOf(chat, carry).then((received) => {
    if (!received.size) return
    chat.retryCarry = withoutReceived(chat.retryCarry, received)
    notice(chat, `${engineName(chat)} had already received ${received.size === 1 ? 'your message' : `${received.size} of your messages`} before it stopped answering, so ${received.size === 1 ? 'it is' : 'they are'} not sent again. If no answer comes once it is back, ask it to carry on.`)
  })
}

// Which of these messages the conversation's transcript already holds (Claude Code writes each message it took in
// under its id). An OpenAI chat that never said ready was handed nothing (codexChatRuntimeCore.ts sends only once
// initialised); a web chat's transcript isn't read here. Can't be read: counted as received (never twice).
async function receivedOf(chat: Chat, messages: SDKUserMessage[]): Promise<Set<string>> {
  const out = new Set<string>()
  const p = liveProject(chat.project)
  if (!messages.length || chat.web || p.chatAccount || !p.sessionId) return out
  try {
    const { sessionFile } = await import('./transcript')
    const file = sessionFile(p, p.sessionId)
    if (!file) return out
    for (const m of messages) {
      const id = String(m.uuid ?? '')
      if (!id) continue
      try { if (await fileHasText(file, `"${id}"`)) out.add(id) } catch { out.add(id) }
    }
  } catch { /* no transcript to read: nothing was received */ }
  return out
}

async function retryStart(chat: Chat): Promise<void> {
  await chat.retryCarryCheck
  if (!chat.retryCtl?.active() || chats.get(chat.project.id) !== chat) return
  if (chat.query || chat.codex || chat.codexStart || chat.admitting) return // the owner's own message started it already
  start(chat)
}

// The owner's Stop: nothing starts again by itself (retryHeld) until Try again or a message of his own. What wasn't
// answered stays in the chat, marked, and goes with that next start.
function retryStopped(chat: Chat): void {
  chat.retryHeld = true
  for (const m of chat.retryCarry ?? []) {
    const item = findItem(chat, `you-${m.uuid}`)
    if (item?.kind === 'user' && !item.unanswered) sendItem(chat, { ...item, unanswered: true })
  }
  sendStatus(chat, { connected: false, busy: false, busySince: undefined })
  setReadiness(chat, { state: 'error', reason: stoppedReason(engineName(chat)), retryStopped: true, since: Date.now() })
}

// The live line's Stop (ChatRetryLine in ClaudeStatus.tsx). true: it was retrying and now isn't.
export function stopChatRetry(projectId: string): boolean {
  const chat = chats.get(projectId)
  const ctl = chat?.retryCtl
  if (!chat || !ctl) return false
  retrySettling.add(chat)
  try { return ctl.stop() } finally { retrySettling.delete(chat); if (chat.retryCtl === ctl) chat.retryCtl = undefined }
}

// The owner acted (his own message, Try again): a Stop of his no longer holds, and a try that waits starts now.
function ownerWakesRetry(chat: Chat): void {
  chat.retryHeld = false
  chat.retryCtl?.tryNow()
}

// The slash commands each orchestrator's Claude Code offers, by project id:
// from each turn's init message, or asked for once it has started.
const slashCommands = new Map<string, string[]>()

// Command names without the "/", or null while its orchestrator isn't running yet.
export async function chatSlashCommands(projectId: string): Promise<string[] | null> {
  if (chats.get(projectId)?.codex) return []
  const known = slashCommands.get(projectId)
  if (known) return known
  const q = chats.get(projectId)?.query
  if (!q) return null
  const list = await Promise.race([q.supportedCommands().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 5000))])
  if (!list) return null
  const names = list.map((c) => c.name)
  slashCommands.set(projectId, names)
  return names
}

// ---- Sending changes to the window ----

// An item by id, looking from the newest (the one changing is nearly always recent).
function findItem(chat: Chat, id: string): ChatItem | undefined {
  for (let i = chat.items.length - 1; i >= 0; i--) if (chat.items[i].id === id) return chat.items[i]
  return undefined
}

// Others whose chat items must stay while they're still waiting for you, however
// long the chat gets (e.g. a question card, askUserControl.ts).
const keepers: ((item: ChatItem) => boolean)[] = []
export function keepChatItems(keep: (item: ChatItem) => boolean): void {
  keepers.push(keep)
}

// Only the latest few hundred items are kept (src/shared/chatWindow.ts; the
// window trims its copy the same way). The rest are in the Transcript.
function trim(chat: Chat): void {
  // (A Research card still waiting for your pick stays too, so its tag can always find it: shared/askShow.ts.)
  const keep = (x: ChatItem) => (x.kind === 'permission' && chat.pending.has(x.id)) || keepsOpenResearchCard(x) || keepers.some((k) => k(x))
  const kept = trimItems(chat.items, keep)
  if (!kept) return
  chat.items = kept
  if (!chat.status.earlier) sendStatus(chat, { earlier: true })
}

// True while saved history is being laid out: those items have no real time, so none is made up.
let replaying = false

function sendItem(chat: Chat, item: ChatItem): void {
  // A dismissed card is never put back (src/main/cardDismissCore.ts).
  if (cardHidden(chat.project.id, item)) return
  let i = chat.items.length - 1
  while (i >= 0 && chat.items[i].id !== item.id) i--
  // Its time: the one it has, else the one it had before (a reply growing keeps its start), else now.
  if (item.time === undefined) {
    const t = i >= 0 && chat.items[i] !== item ? chat.items[i].time : replaying ? undefined : Date.now()
    if (t) item.time = t
  }
  if (i >= 0) chat.items[i] = item
  else {
    chat.items.push(item)
    trim(chat)
  }
  // A reply being typed grows with every few characters: the window gets it at
  // most every STREAM_SEND_MS (the first piece at once, the latest at the end of
  // each stretch). Anything else sent for this chat goes after it, in order.
  if (item.kind === 'assistant' && item.streaming) {
    const held = streamSends.get(chat)
    if (held) {
      if (held.item && held.item.id !== item.id) flushStream(chat)
      held.item = item
      return
    }
    toUi(chat, item)
    const slot: { item: ChatItem | null; timer: NodeJS.Timeout } = {
      item: null,
      timer: setTimeout(() => {
        streamSends.delete(chat)
        if (slot.item && findItem(chat, slot.item.id) === slot.item) sendItem(chat, slot.item)
      }, STREAM_SEND_MS)
    }
    streamSends.set(chat, slot)
    return
  }
  flushStream(chat)
  toUi(chat, item)
}

const STREAM_SEND_MS = 80
const streamSends = new WeakMap<Chat, { item: ChatItem | null; timer: NodeJS.Timeout }>()

// `before`: a new item that goes ahead of this one rather than at the end (postItemAt).
function toUi(chat: Chat, item: ChatItem, before?: string): void {
  if (chat.peek) return
  if (ui && !ui.isDestroyed()) ui.send('chat:item', chat.project.id, item, ...(before ? [before] : []))
}

// Send a held typing reply now (before anything else for the chat).
function flushStream(chat: Chat): void {
  const held = streamSends.get(chat)
  if (!held?.item) return
  const item = held.item
  held.item = null
  // Only if it's still the chat's latest copy (a finished reply may have replaced it).
  if (findItem(chat, item.id) === item) toUi(chat, item)
}

// An orchestrator started or ended a turn (engineRestart.ts keeps the list of busy ones on disk).
const busyListeners: ((projectId: string, busy: boolean) => void)[] = []
export function onBusyChange(listener: (projectId: string, busy: boolean) => void): void {
  busyListeners.push(listener)
}

function sendStatus(chat: Chat, changes: Partial<ChatStatus>): void {
  flushStream(chat)
  const wasBusy = !!chat.status.busy
  if ('busy' in changes || changes.connected) chat.lastActiveAt = Date.now()
  chat.status = { ...chat.status, ...changes }
  if (!chat.web) noteParentPlanSessionStatus(chat.project.id, wasBusy, changes)
  if (changes.connected === false) { sentClosed(chat.project.id); chat.editRuntime = undefined }
  if (ui && !ui.isDestroyed()) ui.send('chat:status', chat.project.id, chat.status)
  if (wasBusy !== !!chat.status.busy) tell(busyListeners, chat.project.id, !!chat.status.busy)
}

// `extra`: where a safety-check stop or model-switch note came from, and whether you need to act (noticeSource.ts).
export type NoticeExtra = { source?: NoticeSource | null; next?: string }
function notice(chat: Chat, text: string, tone: 'info' | 'error' = 'info', detail?: string, extra?: NoticeExtra): void {
  sendItem(chat, { kind: 'notice', id: `notice-${Date.now()}-${Math.random()}`, text, tone, ...(detail ? { detail } : {}), ...(extra?.source ? { source: extra.source } : {}), ...(extra?.next ? { next: extra.next } : {}) })
}

// Where this chat's current (or just-ended) turn came from (noticeSource.ts).
function turnSource(chat: Chat, sent: readonly SentMessage<SendOptions>[] = chat.turnSent ?? []): NoticeSource | null {
  if (chat.web) return null
  try {
    return stopSource({ sent, notification: chat.turnNotification, runs: getActivity(chat.project.id).runs })
  } catch {
    return null // only a label
  }
}

// The source a safety-check card was given (kept when you switch its model).
export function cardSource(projectId: string, cardId: string): NoticeSource | undefined {
  const chat = chats.get(projectId)
  const item = chat ? findItem(chat, cardId) : undefined
  return item?.kind === 'safeguard' ? item.card.source : undefined
}

// Claude's safety check stopped a message (src/shared/safeguardBlock.ts): one plain
// card per stopped message (the live message, the turn's result and history share
// it). Shown once the automatic try (safeguardRetry.ts) is off, used or can't go
// ahead; then the card's buttons are the only way on.
function safeguardCard(chat: Chat, block: SafeguardBlock, fallback: string, attempts?: SafeguardAttempt[], source?: NoticeSource | null): void {
  let id = safeguardItemId(block, fallback)
  if (!block.messageId && !block.requestId) {
    // No IDs to match on: the turn's result joins a card already made since your last message.
    for (let i = chat.items.length - 1; i >= 0 && chat.items[i].kind !== 'user'; i--) if (chat.items[i].kind === 'safeguard') id = chat.items[i].id
  }
  if (findItem(chat, id)) return
  sendItem(chat, { kind: 'safeguard', id, card: { id, ...block, state: 'offered', ...(attempts?.length ? { attempts } : {}), ...(source ? { source } : {}) } })
}

// Trying again by itself after a safety-check stop (safeguardControl.ts registers it;
// src/shared/safeguardRetry.ts decides). true: it takes over (quietly, the try
// later); false: the card (with the tries so far in its Details).
export type SafeguardStop = { block: SafeguardBlock; fallback: string; sent: SentMessage<SendOptions>[]; queued: number; model?: string; done?: string[]; source?: NoticeSource }
let safeguardStopHandler: ((projectId: string, stop: SafeguardStop) => boolean) | null = null
export function onSafeguardStop(handler: (projectId: string, stop: SafeguardStop) => boolean): void {
  safeguardStopHandler = handler
}
// A turn sent again by itself ended well (its one small note: safeguardControl.ts).
let safeguardRecoveredHandler: ((projectId: string, o: { attempt: number; model?: string }) => void) | null = null
export function onSafeguardRecovered(handler: (projectId: string, o: { attempt: number; model?: string }) => void): void {
  safeguardRecoveredHandler = handler
}

// The card after all (the automatic try couldn't go ahead or couldn't start, or every try was stopped).
export function showSafeguardCard(projectId: string, block: SafeguardBlock, fallback: string, attempts?: SafeguardAttempt[], source?: NoticeSource): void {
  const chat = chats.get(projectId)
  if (chat) safeguardCard(chat, block, fallback, attempts, source)
}

function safeguardRecovered(chat: Chat, sent: SentMessage<SendOptions>[]): void {
  try {
    safeguardRecoveredHandler?.(chat.project.id, { attempt: attemptsOf(sent), model: chat.status.model })
  } catch {
    // only a note
  }
}

// The API's refusal signal on any frame of this chat's own turn (not workers'):
// kept for the turn's end (turnEndOf). Claude Code's own model switch (off for
// Evani.App's sessions: orchestrator.ts switchModelsOnFlag) is said truthfully if it fires.
function noteRefusalFrame(chat: Chat, m: any): void {
  if (chat.web) return
  if (m?.type === 'system' && m.subtype === 'model_refusal_fallback' && m.scope !== 'local' && typeof m.fallback_model === 'string') {
    sendStatus(chat, { model: m.fallback_model })
    const category = typeof m.api_refusal_category === 'string' ? m.api_refusal_category : undefined
    const name = catalogModelName(m.fallback_model)
    notice(chat, retriedNote(name), 'info', `Claude’s safety check stopped your message${category ? ` (category: ${category})` : ''}. Claude Code tried it again by itself on ${name} instead of ${catalogModelName(String(m.original_model ?? '')) || 'the model it was on'}, in the same session.`, { source: turnSource(chat), next: NO_ACTION })
    return
  }
  const signal = refusalSignal(m)
  if (!signal) return
  const was = chat.safeguardPending
  chat.safeguardPending = { block: mergeBlocks(was?.block, signal), fallback: was?.fallback ?? signal.messageId ?? chat.streamId ?? String(m.uuid ?? Date.now()), signal: true }
}

// A turn refused for a usage limit (Automatic accounts, accountAuto.ts registers it):
// `wants` says, at once, whether it will take over (then the error isn't shown);
// `take` moves the session to an account with room and sends the turn's messages
// again there, by itself (and shows the error after all if it can't).
// `refused`: a refusal it won't take over (workers still running on the account, a retry
// chain): the usage pause still hears of it, so the work is parked or moved, never lost.
export type LimitHitHandler = {
  wants: (projectId: string, sent: SentMessage<SendOptions>[]) => boolean
  take: (projectId: string, sent: SentMessage<SendOptions>[]) => void
  refused?: (projectId: string, text: string) => void
}
let limitHitHandler: LimitHitHandler | null = null
export function onLimitHit(handler: LimitHitHandler): void {
  limitHitHandler = handler
}

// App-owned admission, before recording or sending a new Claude turn. A WeakSet
// keeps the one admitted call out of this hook without a model-supplied bypass flag.
let claudeDispatch: ((project: Project, text: string, images: ImageAttachment[], options: SendOptions) => void) | undefined
const admittedClaude = new WeakSet<SendOptions>()
export function onClaudeDispatch(handler: NonNullable<typeof claudeDispatch>): void { claudeDispatch = handler }
export function sendAdmittedClaude(project: Project, text: string, images: ImageAttachment[], options: SendOptions): void {
  const admitted = { ...options }; admittedClaude.add(admitted)
  sendMessage(project, text, images, admitted)
}
// The same for an OpenAI or own-model orchestrator: Evani.App's own messages wait on disk until it has read them
// (orchestratorOutbox.ts). The owner's own messages keep their direct path.
let otherDispatch: ((project: Project, text: string, images: ImageAttachment[], options: SendOptions) => void) | undefined
const admittedOther = new WeakSet<SendOptions>()
export function onOtherDispatch(handler: NonNullable<typeof otherDispatch>): void { otherDispatch = handler }
export function sendAdmittedOther(project: Project, text: string, images: ImageAttachment[], options: SendOptions): void {
  const admitted = { ...options }; admittedOther.add(admitted)
  sendMessage(project, text, images, admitted)
}

function limitTakesOver(chat: Chat, sent: SentMessage<SendOptions>[], take: boolean, text = ''): boolean {
  if (!limitHitHandler || chat.web || chat.stopping || chat.ownModel || chat.codex) return false
  try {
    if (!limitHitHandler.wants(chat.project.id, sent)) {
      // At the turn's end, once: the refusal goes to the usage pause instead.
      if (take) limitHitHandler.refused?.(chat.project.id, text)
      return false
    }
    if (take) limitHitHandler.take(chat.project.id, sent)
    return true
  } catch {
    return false // a problem here mustn't hide the error
  }
}

// The limit hand-over couldn't go ahead after all: the chat is ready for its next message again.
export function limitNotTaken(projectId: string, text: string): void {
  const chat = chats.get(projectId)
  if (!chat) return
  notice(chat, text, 'error')
  if (!chat.status.busy) ready(chat)
}

function safeguardTakesOver(chat: Chat, stop: SafeguardStop): boolean {
  if (!safeguardStopHandler || chat.web || chat.stopping || chat.ownModel || chat.codex) return false
  try {
    return safeguardStopHandler(chat.project.id, stop)
  } catch {
    return false // a problem here mustn't lose the card
  }
}

function safeguardIn(message: any): boolean {
  const content = message?.content
  if (typeof content === 'string') return !!safeguardBlockOf(content)
  return Array.isArray(content) && content.some((b: any) => b?.type === 'text' && !!safeguardBlockOf(b.text))
}

// "Try another model" › Switch on the safety-check card: the running orchestrator
// uses this model from its next message (only when you press it; the chat goes
// back to the usual model when it next starts).
// Mid-reply, the switch waits for the turn to end: switching mid-turn would make the
// rest of the turn re-read everything at full price (shared/cacheAware.ts).
// Returns when it happens; the caller says so in the chat (modelSwitchNote).
export async function setChatModel(projectId: string, asked: string): Promise<ModelSwitch> {
  // A model switched off in Settings > Models (the safeguard card, the picker): the nearest that's on.
  const model = enforceChoice(asked, undefined, true).model
  const chat = chats.get(projectId)
  if (chat) {
    chat.userModel = model
    const p = getState().projects.find(p => p.id === projectId) ?? chat.project
    const { engine, account } = activeOrchestratorAccount(p)
    chat.userModelKey = orchestratorKey(engine, account)
  }
  // A chat held because its model was switched off (REPO-24): the model you pick ends the hold. With no session
  // left it starts now on that model, and what waited goes, in order.
  if (chat?.modelHeld && !chat.query && !chat.codex) {
    chat.modelHeld = false
    if (!chat.web && !pauseGate.blocked('orchestrator', projectId)) start(chat)
    return 'now'
  }
  if (!chat?.query) throw new Error('The chat isn’t running. Open it, then try again.')
  const when = planModelSwitch({ busy: chat.status.busy, current: chat.pendingModel ?? chat.status.model, wanted: model })
  if (when === 'same') { releaseModelHold(chat); return when }
  if (when === 'later') {
    chat.pendingModel = model
    return when
  }
  chat.pendingModel = undefined
  await chat.query.setModel(model)
  sendStatus(chat, { model })
  releaseModelHold(chat)
  return when
}

// The orchestrator is on Fable and Fable's weekly allowance is used up on every Claude account: it carries on on Opus at
// extra-high effort (shared/modelFallback.ts), now when it is idle, or when its turn ends. Never marked as the owner's own
// pick, so it goes back to his chosen model when the chat next opens with Fable room. The model it runs on now, or undefined.
export function chatFableFallback(projectId: string): string | undefined {
  const chat = chats.get(projectId)
  if (!chat?.query || chat.web || chat.ownModel) return undefined
  const fable = claudeFallbackFor(chat.pendingModel ?? chat.status.model, undefined, resolveOrchestrator(getState().settings, chat.project, getProviderModelGroups()).effort)
  if (!fable) return undefined
  const q = chat.query
  if (chat.status.busy) chat.pendingModel = fable.model
  else {
    chat.pendingModel = undefined
    q.setModel(fable.model).catch((e) => notice(chat, `Couldn’t switch the model: ${(e as Error).message}`, 'error'))
    sendStatus(chat, { model: fable.model })
  }
  q.applyFlagSettings({ effortLevel: fable.effort as ChatEffort }).catch(() => {})
  notice(chat, fable.notice)
  return fable.model
}

// The turn has ended: a model picked during it takes over now, before the next message.
function applyPendingModel(chat: Chat): void {
  const model = chat.pendingModel
  const q = chat.query
  chat.pendingModel = undefined
  if (!model || !q) return
  try { requireChatModel(chat, model) }
  catch (e) { notice(chat, (e as Error).message, 'error'); return }
  q.setModel(model).then(
    () => {
      if (chat.query === q) sendStatus(chat, { model })
    },
    (e) => notice(chat, `Couldn’t switch the model: ${(e as Error).message}`, 'error')
  )
}

// A notice in a project's chat from elsewhere in Evani.App (e.g. accounts.ts), if it's open.
export function postNotice(projectId: string, text: string, tone: 'info' | 'error' = 'info', detail?: string, extra?: NoticeExtra): void {
  const chat = chats.get(projectId)
  if (chat) notice(chat, text, tone, detail, extra)
}
setChatNotice((projectId, text) => postNotice(projectId, text))

// A fresh conversation's carry-over (accounts.ts, lostConversationCore.ts freshStartNote): one hidden note that
// goes with the next message to this project's orchestrator, never shown in the chat.
const startNotes = new Map<string, string>()
export function setStartNote(projectId: string, text: string): void {
  startNotes.set(projectId, text)
}

// Any item in a project's chat from elsewhere in Evani.App (e.g. an ask_user card,
// askUserControl.ts), if it's open. The same id replaces the item in place.
// `after`: a new item goes right after that item if it's there (e.g. a "Send
// to …" card after its tool call, handoffControl.ts), else at the end.
export function postItem(projectId: string, item: ChatItem, after?: string): void {
  const chat = chats.get(projectId)
  if (!chat || cardHidden(chat.project.id, item)) return
  const at = after && !findItem(chat, item.id) ? chat.items.findIndex((x) => x.id === after) : -1
  if (at >= 0) chat.items.splice(at + 1, 0, item)
  sendItem(chat, item)
}

// An item that belongs earlier in the chat, not at the end (e.g. a request that was never sent, back
// where it was typed: src/shared/sentPlace.ts). `place` gives the index it goes at; one already in the
// chat is updated where it is. The window is told which item it goes before, so it lands there too.
export function postItemAt(projectId: string, item: ChatItem, place: (items: readonly ChatItem[]) => number): void {
  const chat = chats.get(projectId)
  if (!chat || cardHidden(chat.project.id, item)) return
  const at = findItem(chat, item.id) ? -1 : place(chat.items)
  if (at < 0 || at >= chat.items.length) { sendItem(chat, item); return }
  chat.items.splice(at, 0, item)
  toUi(chat, item, chat.items[at + 1].id)
}

// A notice with a button that switches to another project (e.g. "Sent to Gauntlet ✓").
export function postLinkNotice(projectId: string, text: string, link?: { projectId: string; label: string }): void {
  const chat = chats.get(projectId)
  if (chat) sendItem(chat, { kind: 'notice', id: `notice-${Date.now()}-${Math.random()}`, text, tone: 'info', ...(link ? { link } : {}) })
}

// Whether a project's chat (open in this app session) has an item with this id.
export function chatHasItem(projectId: string, itemId: string): boolean {
  return !!chats.get(projectId)?.items.some((x) => x.id === itemId)
}

// ---- Dismissed cards (src/main/cardDismissCore.ts) ----

// Whether a card was dismissed for good: set by cardDismiss.ts (it imports this file, so this one only holds the hook).
let cardHidden: (projectId: string, item: ChatItem) => boolean = () => false
export function setCardHidden(fn: (projectId: string, item: ChatItem) => boolean): void {
  cardHidden = fn
}

// A project's chat items as they are now, or null when its chat isn't open.
export function chatItemsOf(projectId: string): readonly ChatItem[] | null {
  return chats.get(projectId)?.items ?? null
}

// Take a dismissed card out of the chat and tell every window and the phone (chat:dismissed).
export function removeChatItem(projectId: string, itemId: string): void {
  const chat = chats.get(projectId)
  if (!chat) return
  chat.items = chat.items.filter((x) => x.id !== itemId)
  if (!chat.peek && ui && !ui.isDestroyed()) ui.send('chat:dismissed', chat.project.id, itemId)
}

// An Allow card dismissed: Not now. The step is not allowed and the asker is told in plain words it was dismissed.
export function dismissPermission(projectId: string, itemId: string, text: string): void {
  answerPermission(projectId, itemId, false, text)
}

// The keys of a project's latest chat items that come back the same after a restart,
// newest first (src/shared/cardPlace.ts): a card shown now remembers them, to sit
// in the same place when the chat reopens. Empty when the chat isn't open.
export function chatAnchors(projectId: string): string[] {
  const chat = chats.get(projectId)
  return chat ? anchorKeys(chat.items) : []
}

// Put items into a chat at chosen places while it opens (an onChatOpened listener,
// e.g. research cards back among the messages after a restart): the window gets
// the whole list when the chat opens, so nothing is sent item by item here.
export function arrangeItems(projectId: string, arrange: (items: ChatItem[]) => ChatItem[]): void {
  const chat = chats.get(projectId)
  if (!chat) return
  chat.items = arrange(chat.items).filter((x) => !cardHidden(chat.project.id, x))
  trim(chat)
}

// One of your messages in a project's chat, with its pictures (for "Send to …",
// handoffControl.ts): the latest, or the latest whose text contains `quote`.
// Messages relayed to a thread aren't counted. Pictures are known for your
// latest few messages only.
export function userMessage(projectId: string, quote?: string): { id: string; text: string; images: ImageAttachment[] } | null {
  const chat = chats.get(projectId)
  if (!chat) return null
  const squash = (s: string) => s.toLowerCase().replace(/[“”"'‘’]/g, '').replace(/\s+/g, ' ').trim()
  const wanted = quote ? squash(quote) : ''
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const x = chat.items[i]
    // A worker's report is not the user's message: never offered to another project as theirs.
    if (x.kind !== 'user' || x.thread !== undefined || x.workerReport) continue
    if (wanted && !squash(x.text).includes(wanted)) continue
    return { id: x.id, text: x.text, images: chat.images?.get(x.id) ?? [] }
  }
  return null
}

// Others that add items to a chat when it's first opened (after its history),
// e.g. the cards of questions still waiting for you after a restart.
const openedListeners: ((projectId: string) => void)[] = []
export function onChatOpened(listener: (projectId: string) => void): void {
  openedListeners.push(listener)
}

// Thread tidy (threadTidy.ts): Claude Code's word on how each task started or ended,
// and an orchestrator's session ending (its workers end with it).
export type TaskEvent = { kind: 'started' | 'ended'; taskId: string; status?: string; summary?: string; description?: string; reason?: string }
const taskListeners: ((projectId: string, e: TaskEvent) => void)[] = []
export function onTaskEvent(listener: (projectId: string, e: TaskEvent) => void): void {
  taskListeners.push(listener)
}
const endedListeners: ((projectId: string) => void)[] = []
export function onChatEnded(listener: (projectId: string) => void): void {
  endedListeners.push(listener)
}

// The running orchestrator of a project (null if it isn't running), e.g. to
// tell whether a tool call made through it can still return.
export function chatQuery(projectId: string): Query | null {
  return chats.get(projectId)?.query ?? null
}

// ---- Turning Claude's messages into chat items ----

const clip = (text: string) => (text.length > MAX_TOOL_TEXT ? text.slice(0, MAX_TOOL_TEXT) + '\n…' : text)

// A worker's report as a chat item: its report as the text, marked as that worker's (never a bare line from you).
function workerReportItem(id: string, text: string, images: number, time: number): Extract<ChatItem, { kind: 'user' }> | null {
  const r = parseWorkerReport(text)
  if (!r) return null
  return { kind: 'user', id, text: r.result, images, time, workerReport: { runId: r.runId, worker: r.worker, account: r.account, task: r.task, status: r.status } }
}

// One of your messages from history. A message relayed to a thread shows as
// "To thread …" with just your words (see queue.ts).
// `byOwner`: the saved message carried the owner-message header (typed by the owner), so it is never an AI's.
function historyUser(id: string, raw: string, images: number, time: number, byOwner = false): ChatItem {
  // The reply-style note Evani.App adds to each message (replyDetail.ts) is never shown.
  const text = stripGoalNote(stripReplyStyle(raw))
  // A worker's report (workerAccount.ts): shown as that worker's, with its report.
  const report = workerReportItem(id, text, images, time)
  if (report) return report
  const relay = parseRelay(text)
  if (relay) return { kind: 'user', id, text: relay.text, images, time, thread: relay.thread }
  // Sent here from another project with "Send to …" (handoff.ts): your words, under "Forwarded from …".
  const forwarded = parseForwarded(text)
  if (forwarded) return { kind: 'user', id, text: forwarded.text, images, time, forwardedFrom: forwarded.from }
  // Confirmed with the Vibe prompt engineer: your words, with the brief folded away.
  const engineered = parseEngineered(text)
  // The note naming the projects you mentioned with @ (mentions.ts) is for the agent: the chat shows your words.
  if (engineered) return { kind: 'user', id, text: stripMentionNote(engineered.original), images, time, brief: engineered.brief }
  // Evani.App's notices and agent messages: the pale blue card (src/shared/messageOrigin.ts, by their opening words).
  return { kind: 'user', id, text: stripMentionNote(text), images, time, ...(sentByAi({ text, byOwner }) && { fromAi: true }) }
}

// Apply one API-style message (from the live stream or saved history).
// Your own messages are shown when you send them, so the live stream only
// contributes tool results on the user side.
function applyMessage(chat: Chat, role: string, message: any, id: string, time: number, history = false): void {
  const was = replaying
  replaying = history
  try {
    applyMessageNow(chat, role, message, id, time, history)
  } finally {
    replaying = was
  }
}

function applyMessageNow(chat: Chat, role: string, message: any, id: string, time: number, history: boolean): void {
  const content = message?.content
  if (role === 'assistant' && Array.isArray(content)) {
    content.forEach((block: any, index: number) => {
      // Claude's safety check stopped the message: a plain card, never the raw error.
      const blocked = block.type === 'text' ? safeguardBlockOf(block.text) : null
      // Live (not history): the turn's end decides between trying again and the card.
      if (blocked && !history && !chat.web && safeguardStopHandler) chat.safeguardPending ??= { block: blocked, fallback: `${message.id ?? id}` }
      else if (blocked) safeguardCard(chat, blocked, `${message.id ?? id}`)
      else if (block.type === 'text' && block.text?.trim()) {
        // Claude Code sends one block per message, so this index needn't match
        // the stream's block index; take over the live-typed copy of this text.
        const streamed = chat.items.find(
          (x) => x.kind === 'assistant' && x.streaming && x.id.startsWith(`${message.id}:`) && block.text.startsWith(x.text)
        )
        sendItem(chat, { kind: 'assistant', id: streamed?.id ?? `${message.id ?? id}:${index}`, text: block.text })
      } else if (block.type === 'tool_use') {
        const existing = findItem(chat, block.id)
        sendItem(chat, {
          kind: 'tool',
          id: block.id,
          name: block.name,
          label: isChromeTool(block.name) ? chromeToolLabel(block.name, block.input) : describeTool({ tool_name: block.name, tool_input: block.input }),
          input: clip(JSON.stringify(block.input, null, 2)),
          done: existing?.kind === 'tool' ? existing.done : false,
          output: existing?.kind === 'tool' ? existing.output : undefined,
          images: existing?.kind === 'tool' ? existing.images : undefined
        })
      }
    })
  } else if (role === 'user') {
    if (typeof content === 'string') {
      // Skip the wrappers Claude Code adds around commands and reminders.
      if (history && !content.trimStart().startsWith('<')) sendItem(chat, historyUser(id, content, 0, time))
      return
    }
    if (!Array.isArray(content)) return
    // The owner-message header (src/shared/ownerWord.ts) is for the agent, not the chat.
    const texts = content.filter((b: any) => b.type === 'text' && !String(b.text).trimStart().startsWith('<') && !isOwnerHeader(String(b.text))).map((b: any) => b.text)
    const images = content.filter((b: any) => b.type === 'image').length
    if (history && (texts.length || images)) {
      const byOwner = content.some((b: any) => b.type === 'text' && isOwnerHeader(String(b.text)))
      sendItem(chat, historyUser(id, texts.join('\n'), images, time, byOwner))
      const data = content
        .filter((b: any) => b.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string')
        .map((b: any) => ({ mediaType: String(b.source.media_type ?? 'image/png'), data: b.source.data as string }))
      keepImages(chat, id, data)
    }
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      const tool = findItem(chat, block.tool_use_id)
      if (tool?.kind !== 'tool') continue
      // Pictures (e.g. Chrome screenshots) are kept apart and shown as thumbnails.
      const images = keepResultImages(tool.id, block.content)
      // Chrome calls get a better line once their result is in, e.g. "Read console (3 errors)".
      let label = tool.label
      if (isChromeTool(tool.name)) {
        let input: unknown
        try {
          input = JSON.parse(tool.input)
        } catch {
          // Clipped; describe it without its input.
        }
        label = describeChromeResult(tool.name, input, block.content, tool.label) ?? tool.label
      }
      sendItem(chat, { ...tool, label, output: clip(toolResultText(block.content)), isError: !!block.is_error, done: true, ...(images.length ? { images } : {}) })
    }
  }
}

// A web chat's message typed on claude.ai or in the Claude phone app (Remote
// Control): shown like yours, marked as from the web. Messages sent from here
// are shown when sent (their uuid is the item's), and tool results and Claude
// Code's own wrappers (<…>) aren't messages.
function remoteMessage(chat: Chat, message: any, uuid?: string): void {
  if (uuid && findItem(chat, `you-${uuid}`)) return
  const content = message?.content
  const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  if (blocks.some((b) => b.type === 'tool_result')) return
  const text = blocks
    .filter((b) => b.type === 'text' && !String(b.text).trimStart().startsWith('<'))
    .map((b) => String(b.text))
    .join('\n')
  const images = blocks.filter((b) => b.type === 'image').length
  if (!text.trim() && !images) return
  sendItem(chat, { kind: 'user', id: `you-${uuid ?? randomUUID()}`, text, images, time: Date.now(), remote: true })
  if (!chat.status.busy) sendStatus(chat, { busy: true, busySince: Date.now() })
  if (chat.web?.title === NEW_TITLE && text.trim()) {
    const title = titleFrom(text)
    renameWebChat(chat.web.id, title)
    void retitleWebChat(chat.web.id, title)
  }
}

// Put a web chat on claude.ai (Remote Control), reattaching its claude.ai
// session so the link stays the same; a new one if that session is gone.
async function connectRemote(chat: Chat, q: Query): Promise<void> {
  const web = chat.web!
  sendStatus(chat, { remoteState: 'connecting', remoteUrl: web.remote?.url })
  const attempt = (reattach?: string) => remoteOf(q).enableRemoteControl(true, web.title, { keepSessionOnExit: true, ...(reattach ? { reattachSessionId: reattach } : {}) })
  try {
    let result
    try {
      result = await attempt(web.remote?.bridgeSessionId)
    } catch (e) {
      if (!web.remote) throw e
      result = await attempt()
    }
    if (chat.query !== q) return
    if (result?.session_url && result.bridge_session_id) {
      web.remote = { bridgeSessionId: result.bridge_session_id, url: result.session_url }
      setWebChatRemote(web.id, web.remote)
    }
    sendStatus(chat, { remoteUrl: web.remote?.url })
  } catch (e) {
    if (chat.query !== q) return
    sendStatus(chat, { remoteState: 'failed' })
    notice(chat, `Couldn't put this chat on claude.ai: ${(e as Error).message}. It still works here.`, 'error')
  }
}

function handleSdkMessage(chat: Chat, m: SDKMessage): void {
  // Plan usage from the limit headers of every API response (workers' too).
  if (m.type === 'rate_limit_event') { if (!chat.ownModel) noteRateLimitEvent(m.rate_limit_info, accountOf(chat.project)); return }
  // MCP tools and plugin skills or agents used here, workers' too: "Used here" in the MCP & plugins tab (mcpShared.ts).
  if (m.type === 'assistant' && !chat.web) noteToolUse(chat.project.id, m)
  // "Where time goes" (timeSplit.ts): model requests, first-word times and cache use, workers' too. Numbers only.
  if (!chat.web) timeSdkMessage(chat.project.id, m)
  // The computer queue (computerQueue.ts): a heavy step's background task, and its end, give its slot back.
  if (!chat.web) queueSdkMessage(m)
  // Worker agents' own messages stay out of the chat (they're in Threads).
  if ('parent_tool_use_id' in m && m.parent_tool_use_id) return
  // Context window, prompt cache and compaction (see contextInfo.ts); orchestrators only.
  const context = chat.web ? null : noteChatMessage(chat.project.id, m, chat.query)
  if (context?.status) sendStatus(chat, context.status)
  if (context?.notice) notice(chat, context.notice.text, context.notice.tone)
  // Claude's safety check: the API's own refusal signal, wherever it shows (safeguardBlock.ts refusalSignal).
  noteRefusalFrame(chat, m)

  switch (m.type) {
    case 'system':
      if (m.subtype === 'task_started') (chat.tasks ??= new Map()).set(m.task_id, taskKind(m))
      else if (m.subtype === 'task_notification') chat.tasks?.delete(m.task_id)
      // How many run inside its own session: "Restart chat" waits for them (src/shared/chatRestart.ts).
      if ((m.subtype === 'task_started' || m.subtype === 'task_notification') && !chat.web && (chat.status.inChatTasks ?? 0) !== (chat.tasks?.size ?? 0)) sendStatus(chat, { inChatTasks: chat.tasks?.size ?? 0 })
      if ((m.subtype === 'task_started' || m.subtype === 'task_notification') && !chat.web) {
        const e: TaskEvent =
          m.subtype === 'task_started'
            ? { kind: 'started', taskId: m.task_id, description: m.description }
            : { kind: 'ended', taskId: m.task_id, status: m.status, summary: m.summary, reason: m.reason }
        tell(taskListeners, chat.project.id, e)
      }
      // A web chat's Remote Control: connecting, connected, reconnecting, failed…
      if ((m.subtype as string) === 'bridge_state') sendStatus(chat, { remoteState: String((m as any).state ?? '') })
      // A web chat keeps its conversation's id (it changes after /clear).
      if (m.subtype === 'init' && chat.web && m.session_id && chat.web.sessionId !== m.session_id) {
        chat.web.sessionId = m.session_id
        setWebChatSession(chat.web.id, m.session_id)
      }
      // Each turn's init lists the MCP servers: is Claude in Chrome there (see chrome.ts)?
      if (m.subtype === 'init' && !chat.web) chromeInit(chat.project.id, m.mcp_servers)
      // ...and the slash commands it offers (the Design tab checks for /design-sync).
      if (m.subtype === 'init' && Array.isArray(m.slash_commands)) slashCommands.set(chat.project.id, m.slash_commands)
      // ...and the plugins, skills and agents it loaded, with any plugin errors (the MCP & plugins tab, plugins.ts).
      if (m.subtype === 'init' && !chat.web) notePluginInit(chat.project.id, m)
      if (m.subtype === 'init') sendStatus(chat, { model: m.model, permissionMode: m.permissionMode })
      else if (m.subtype === 'status' && m.status === 'compacting') notice(chat, chat.compactNotice ?? 'Compacting the conversation…')
      if (m.subtype === 'compact_boundary') chat.compactNotice = undefined
      // A compacted conversation may have lost the reply-style note: the next message carries it again.
      if (m.subtype === 'compact_boundary' || (m.subtype === 'status' && m.status === 'compacting')) {
        chat.replyStyle = undefined
        // A goal update note may be gone too; the system prompt (with the goal at start) stays.
        chat.goalSeen = chat.goalAtStart
      } else if (m.subtype === 'status' && m.permissionMode) sendStatus(chat, { permissionMode: m.permissionMode })
      else if (m.subtype === 'api_retry') notice(chat, `The AI is busy; retrying (attempt ${m.attempt} of ${m.max_retries})…`)
      return
    case 'stream_event': {
      if (!chat.web) { sentLinked(chat.project.id, observeSentReply(chat, m)); noteRuntimeFrame(chat.project.id, m); inputsTaken(chat, m) }
      // Live typing: grow the reply as text arrives.
      const e: any = m.event
      if (e.type === 'message_start') chat.streamId = e.message?.id
      // Turns you didn't start (e.g. a worker reporting back) are work too.
      if (e.type === 'message_start' && !chat.status.busy) sendStatus(chat, { busy: true, busySince: Date.now() })
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        const id = `${chat.streamId}:${e.index}`
        const current = findItem(chat, id)
        const text = (current?.kind === 'assistant' ? current.text : '') + e.delta.text
        sendItem(chat, { kind: 'assistant', id, text, streaming: true })
      }
      return
    }
    case 'assistant':
      if (!chat.web) { sentLinked(chat.project.id, observeSentReply(chat, m)); noteRuntimeFrame(chat.project.id, m); inputsTaken(chat, m) }
      if (m.error && rejectedClaudeAuth(chat, m.error)) { notice(chat, CLAUDE_AUTH_RECONNECT, 'error'); return }
      if (m.error === 'rate_limit' && !chat.web && !chat.ownModel && !chat.codex) {
        chat.limitHit = true
        const said = m.message?.content
        chat.limitText = (Array.isArray(said) ? said.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join(' ') : String(said ?? '')).slice(0, 600)
        if (chat.safeguardPending && !chat.safeguardPending.signal) chat.safeguardPending = undefined
        if (limitTakesOver(chat, chat.turnSent ?? [], false)) return
      }
      applyMessage(chat, 'assistant', m.message, m.uuid, Date.now())
      // A rate-limit, overloaded, sign-in, billing or server error is never a safety-check stop, whatever its text.
      if (notARefusal(m.error) && chat.safeguardPending && !chat.safeguardPending.signal) chat.safeguardPending = undefined
      // Refused for a usage limit: Automatic accounts may move the session and send the turn again (no error shown then).
      if (m.error && !(m.error === 'rate_limit' && chat.limitHit) && !safeguardIn(m.message) && !refusalSignal(m)) notice(chat, `${chat.ownModel ? chat.status.model || chat.ownModel.name : 'Claude'} reported an error: ${m.error}`, 'error')
      return
    case 'user':
      if (chat.web && !(m as any).isReplay) remoteMessage(chat, m.message, m.uuid)
      if (!chat.web) noteRuntimeFrame(chat.project.id, m)
      // A worker's notification that started a turn: named if Claude's safety check stops it.
      if (!chat.web) {
        const c = m.message?.content
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n') : ''
        if (text.includes('<task-notification>')) {
          // Stage 5 S3: the helper it says finished (by its task id) opens the orchestrator's turn for the start binding
          // (WORKERS-011); a background command's names none. Mid-turn when this turn already had a message or a notification.
          if (!m.parent_tool_use_id) noteAppOpened(chat.project.id, messageAbout(text, null, (id) => getActivity(chat.project.id).runs.some((r) => r.id === id)), !!chat.turnNotification || !!chat.turnSent?.length)
          if (!chat.turnNotification) chat.turnNotification = text.slice(0, 4000)
        }
      }
      applyMessage(chat, 'user', m.message, m.uuid ?? `u-${Date.now()}`, Date.now())
      return
    case 'result': {
      inputsTaken(chat, m) // before its turn end: the outbox settles what this turn read first
      sendStatus(chat, { busy: false, busySince: undefined, compacting: false })
      chat.compactNotice = undefined
      // Messages you steered with that this turn took in.
      for (const uuid of m.user_message_uuids ?? []) {
        const item = findItem(chat, `you-${uuid}`)
        if (item?.kind === 'user' && item.steer && !item.seen) sendItem(chat, { ...item, seen: true })
      }
      // What this turn was sent, and a safety-check stop seen in it (safeguardRetry.ts).
      const sent = chat.turnSent ?? []
      // Where it came from (the job and the first words of its message), for a stop's card and notes.
      const source = turnSource(chat, sent)
      chat.turnSent = []
      chat.turnNotification = undefined
      const pending = chat.safeguardPending
      chat.safeguardPending = undefined
      let retrying = false
      const resultError = m as { result?: string; errors?: string[] }
      const authRejected = (m.is_error || m.subtype !== 'success') && rejectedClaudeAuth(chat, [resultError.result, ...(resultError.errors ?? [])].filter(Boolean).join('\n'))
      // The refusal signal (stop_reason "refusal") is checked first, before is_error and the subtype.
      const end = turnEndOf({ subtype: m.subtype, isError: m.is_error, result: (m as { result?: string }).result, uuid: m.uuid, pending, stopReason: (m as { stop_reason?: string | null }).stop_reason })
      // Refused for a usage limit: Automatic accounts move the session and send this turn again (once).
      const limitedTurn = !!chat.limitHit
      const limitTaken = limitedTurn && !authRejected && end.kind !== 'safeguard'
        && limitTakesOver(chat, sent, true, [chat.limitText, resultError.result, ...(resultError.errors ?? [])].filter(Boolean).join(' ').slice(0, 1200))
      chat.limitHit = false
      chat.limitText = undefined
      if (authRejected) notice(chat, CLAUDE_AUTH_RECONNECT, 'error')
      else if (limitTaken) {
        // Quiet: the session moves and the turn goes again (accountAuto.ts), or the error shows then.
      } else if (end.kind === 'endedEarly') {
        notice(chat, `The turn ended early (${end.subtype.replace(/_/g, ' ')}).`, 'error', undefined, { source, next: end.pending ? PICK_ACTION : sent.length ? RESEND_ACTION : NO_ACTION })
        if (end.pending) safeguardCard(chat, end.pending.block, end.pending.fallback, undefined, source)
      } else if (end.kind === 'safeguard') {
        // Claude's safety check stopped it: try again by itself, quietly (a fresh start,
        // the same message, maybe another model), or the card with its choices.
        retrying = safeguardTakesOver(chat, { block: end.block, fallback: end.fallback, sent, queued: m.queued_turn_count ?? 0, model: chat.status.model, done: doneStepsOf(chat.items), ...(source ? { source } : {}) })
        if (!retrying) safeguardCard(chat, end.block, end.fallback, undefined, source)
      } else if (end.kind === 'error' && !limitedTurn) notice(chat, end.text, 'error')
      else if (end.kind === 'ok' && sent.some((s) => s.options?.safeguardAttempt)) safeguardRecovered(chat, sent)
      applyPendingModel(chat)
      const usage = (m as { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } }).usage
      const authenticatedResult = !chat.ownModel && m.subtype === 'success' && !m.is_error && !!usage && [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].some(n => typeof n === 'number' && n > 0)
      const stopped = chat.stopping || m.subtype !== 'success' || authRejected || (!!chat.status.readiness?.signedOut && !authenticatedResult)
      const authRestored = authenticatedResult && chat.status.readiness?.signedOut
      if (authenticatedResult) {
        chatAccounts().authenticated(accountOf(chat.project))
      }
      if (!chat.web && !retrying) {
        sentLinked(chat.project.id, observeSentReply(chat, m))
        const outcome = finishSentReply(chat, m)
        for (const id of outcome.finished) chat.editContexts?.delete(id)
        sentFinished(chat.project.id, outcome.finished)
        sentUnlinked(chat.project.id, outcome.unlinked)
      }
      if (!chat.web) tell(turnEndListeners, chat.project.id, claudeTurnOutcome(m, !!chat.stopping))
      const stoppedHere = chat.stopping
      chat.stopping = false
      // More turns follow by themselves while Claude Code still has messages waiting.
      // Trying again after a safety-check stop: not ready yet (the queue waits for the fresh start).
      // Moving after a usage-limit refusal: not ready here (the queue waits for the move).
      if (!stopped && !m.queued_turn_count && !chat.web && !retrying && !limitTaken) {
        // Its reply is final for now: did it end by asking you something? (attention.ts)
        for (const listener of replyDoneListeners) {
          try {
            listener(chat.project.id)
          } catch {
            // A listener's problem mustn't break the chat.
          }
        }
        if (authRestored) setReadiness(chat, { state: 'ready', since: Date.now() })
        else ready(chat)
      } else if (!stoppedHere && !authRejected && !chat.status.readiness?.signedOut && !limitedTurn && !m.queued_turn_count && !chat.web && !retrying && !limitTaken) {
        // It ended with an error (not your Stop, not a sign-in or usage problem): what waits for it (your queued
        // messages, Evani.App's notices) still goes, oldest first, instead of waiting for a turn that never comes.
        ready(chat)
      }
      persistEngineHistory(chat)
      return
    }
  }
}

// ---- Starting, sending, stopping ----

async function loadHistory(chat: Chat, sessionId: string): Promise<void> {
  try {
    // An added Claude account's history is read from its own folder (accountDirs.ts).
    let messages = await getSessionMessages(sessionId, { dir: chat.project.path, ...historyOptions(accountOf(chat.project), chat.project.path) })
    // Work you stopped and removed (stopWork.ts): its turn isn't shown (the next start leaves it out too).
    const rewind = liveProject(chat.project).rewind
    if (rewind?.sessionId === sessionId) {
      const cut = messages.findIndex((m) => m.uuid === rewind.prompt)
      if (cut >= 0) messages = messages.slice(0, cut)
    }
    // Older ones are in the Transcript (the chat says so at the top).
    if (messages.length > HISTORY_LIMIT) chat.status = { ...chat.status, earlier: true }
    for (const m of messages.slice(-HISTORY_LIMIT)) {
      if (m.parent_tool_use_id || m.parent_agent_id || m.type === 'system') continue
      applyMessage(chat, m.type, m.message, m.uuid, 0, true)
    }
    // Anything left "running" in history finished long ago.
    for (const item of chat.items) if (item.kind === 'tool' && !item.done) item.done = true
  } catch (e) {
    notice(chat, `Couldn't load earlier messages: ${(e as Error).message}`, 'error')
  }
}

// The project as saved now (its goal may have changed since the chat opened).
function liveProject(project: Project): Project {
  return getState().projects.find((p) => p.id === project.id) ?? project
}

function persistEngineHistory(chat: Chat): void {
  if (!chat.web && chat.engineHistory) saveEngineHistory(chat.project.id, chat.items)
}

// Preserve the visible history when changing engines. The Claude session and
// each account's Codex thread stay separate; the new engine only gets a short
// quoted context when it does not yet have a session of its own.
export function markEngineSwitch(projectId: string, label: string): void {
  const chat = chats.get(projectId)
  if (!chat) return
  chat.engineHistory = true
  chat.switchContext = recentTurns(projectId, 8).map((m) => `${m.role}: ${m.text.slice(-1600)}`).join('\n\n')
  notice(chat, `Now on ${label}`)
  persistEngineHistory(chat)
}

function startCodex(chat: Chat, inbox: Inbox, canUseTool: CanUseTool): void {
  const controller = new AbortController()
  const project = { ...liveProject(chat.project) }
  chat.project = project
  chat.codexStart = controller
  chat.admitting = true
  chat.engineHistory = true
  chat.inbox = inbox
  persistEngineHistory(chat)
  const hadHistory = chat.items.length > 0
  sendStatus(chat, { connected: true, permissionMode: startingMode(project) })
  setReadiness(chat, { state: 'starting', since: Date.now() })
  const current = () => chat.codexStart === controller && !controller.signal.aborted
  // Codex said ready in this start: from then on its messages may have been handed over, so a hold is never retried.
  let readySeen = false
  // A start-up hold a fresh start can fix: Evani.App tries again by itself (REPO-46). true: it is retrying.
  const retries = (reason: string, o: { signedOut?: boolean; cause?: string }): boolean => {
    const cause = chat.retryHeld ? null : codexRetryCause(reason, { ...o, readySeen })
    if (!cause) return false
    retryOf(chat).failed(cause)
    return true
  }
  chat.ended = (async () => {
    let opened: Awaited<ReturnType<typeof import('./codexChat').openCodexChat>> | undefined
    try {
      const { openCodexChat } = await import('./codexChat')
      if (!current()) return
      const account = project.chatAccount!
      let previous = project.codexSessionIds?.[account]
      opened = await openCodexChat(project, canUseTool, previous ? '' : chat.switchContext ?? '', controller.signal, chat.canUseTool, chat.items, (threadId, createdAt) => {
        if (!current()) throw new Error('Chat stopped before dispatch.')
        updateState((s) => {
          const p = s.projects.find((p) => p.id === project.id)
          if (!p) throw new Error('Chat changed before dispatch.')
          saveCodexThread(p, account, previous, threadId, createdAt)
        })
        previous = threadId
      })
      if (!current()) { opened.runtime.close(); return }
      const runtime = chat.codex = opened.runtime
      sendStatus(chat, { model: opened.model })
      watchChatModels(chat)
      chat.admitting = false
      if (pauseGate.blocked('orchestrator', project.id)) void runtime.pause()
      const events = runtime.start()
      // The inbox also covers messages typed during account checks and startup.
      // There is one consumer; messages and images are never rebuilt or dropped.
      void inbox.forwardTo(runtime, (message) => {
        const content = message.message.content
        const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
        return { id: String(message.uuid ?? randomUUID()), input: codexInput(blocks) }
      }, current).catch(() => {
        if (current() && chat.status.readiness?.state !== 'error') {
          setReadiness(chat, { state: 'error', reason: 'OpenAI chat could not take this message. It remains visible; try again.', since: Date.now() })
        }
      })
      for await (const event of events) {
        if (!current()) break
        if (event.kind === 'ready') {
          readySeen = true
          sendStatus(chat, { model: event.model })
          setReadiness(chat, { state: 'ready', since: Date.now() })
        } else if (event.kind === 'item') {
          if (!event.history || !hadHistory) {
            const item = event.item
            sendItem(chat, event.history && item.kind === 'user' ? { ...item, text: stripGoalNote(stripReplyStyle(item.text)) } : item)
          }
        } else if (event.kind === 'tokens') {
          const codexContext = codexContextOf(event.usage)
          if (codexContext) sendStatus(chat, { codexContext })
        } else if (event.kind === 'busy') sendStatus(chat, { busy: event.busy, busySince: event.busy ? chat.status.busySince ?? Date.now() : undefined })
        else if (event.kind === 'seen') {
          acknowledgeInputs(project.id, [event.id])
          tell(inputsTakenListeners, project.id, [event.id])
          const item = findItem(chat, `you-${event.id}`)
          if (item?.kind === 'user' && item.steer) sendItem(chat, { ...item, seen: true })
        } else if (event.kind === 'done' && event.compacting) {
          sendStatus(chat, { compacting: false })
          notice(chat, event.outcome === 'ok' ? 'Codex compacted the conversation.' : 'Codex did not finish compacting the conversation.',
            event.outcome === 'error' ? 'error' : 'info')
          tell(turnEndListeners, project.id, event.outcome)
          persistEngineHistory(chat)
          ready(chat)
        } else if (event.kind === 'done') {
          if (event.inputIds?.length) tell(inputsTakenListeners, project.id, event.inputIds)
          for (const id of event.inputIds ?? []) chat.editPending?.delete(id)
          for (const id of event.inputIds ?? []) chat.editContexts?.delete(id)
          sentFinished(project.id, [...(event.inputIds ?? []), ...takeTurnRequests(chat, true)])
          chat.turnSent = []
          chat.turnNotification = undefined
          tell(turnEndListeners, project.id, event.outcome)
          persistEngineHistory(chat)
          if (event.outcome === 'ok') { tell(replyDoneListeners, project.id); ready(chat) }
          else if (event.outcome === 'error') ready(chat) // what waits for it still goes (not after your Stop)
        } else if (event.kind === 'usage') noteCodexChatUsage(project.chatAccount!, event.usage)
        else if (event.kind === 'recovering') {
          setReadiness(chat, { state: 'starting', reason: event.reason, since: Date.now() })
          // While the tries run, the chat's one live line says it: no line added to the chat for each try (REPO-46).
          if (!chat.retryCtl) notice(chat, event.reason)
        }
        else if (event.kind === 'held') {
          if (retries(event.reason, { signedOut: event.signedOut, cause: event.cause })) break
          notice(chat, event.reason, 'error')
          setReadiness(chat, { state: 'error', reason: event.reason, ...(event.signedOut?{signedOut:true}:{}), since: Date.now() })
        }
      }
    } catch (e) {
      if (current() && retries((e as Error).message, { signedOut: (e as Error & { signedOut?: boolean }).signedOut })) return
      if (current()) { notice(chat, (e as Error).message, 'error'); setReadiness(chat, { state: 'error', reason: (e as Error).message, ...((e as Error & {signedOut?:boolean}).signedOut===true?{signedOut:true}:{}), since: Date.now() }) }
    } finally {
      if (chat.codex === opened?.runtime) { chat.unwatchModel?.(); chat.unwatchModel = undefined }
      const ours = current()
      controller.abort()
      await opened?.end()
      if (ours) {
        inbox.close()
        chat.codex = undefined
        chat.codexStart = undefined
        chat.admitting = false
        sendStatus(chat, { connected: false, busy: false, busySince: undefined, compacting: false, codexContext: undefined })
        permissionEventOf(chat, { kind: 'stopped' })
        tell(endedListeners, project.id)
        persistEngineHistory(chat)
      }
    }
  })()
}

// The card for one step (Claude Code's canUseTool; the OpenAI paths reach it through askChatPermission or the card
// desk): `owner` is the chat a permission check was made for. Workers in a session of their own keep this check
// (runWorkerTool) and keep running when that chat is replaced (an account move: forgetChat, then openChat), so every
// ask goes to the chat the window shows now (chatHandoverCore.ts). The mode rules are the card desk's one function
// (cardDeskCore.ts modeRules); with the desk on (tools.cardDesk), its job rules run before a card is raised.
function makeAskTool(owner: Chat): CanUseTool {
  return (toolName, input, { title, description, agentID, toolUseID, signal, toolReadBinding }: ToolPermissionOptions) => {
    // Your API keys (src/shared/keyFolderKeys.ts): a step reading keys this project doesn't use freely,
    // a read of the whole folder or a change to it shows its own card in every mode, Bypass included,
    // and no shortcut below (Bypass, folder grants, deploy retries) answers it. Only your click allows it.
    // Worked out with its disk looks off the main thread (a share path can take Windows seconds to give up on).
    const asked = liveChat(owner)
    return keyDecisionForStepAsync(asked.project.id, toolUseID, toolName, input, asked.project.path).then((key) => new Promise((resolve) => {
      if (signal?.aborted) return resolve({ behavior: 'deny', message: 'The turn stopped before this step was approved.' })
      // The project's chat now (chatHandoverCore.ts): its card is the one the window's Allow answers.
      const chat = liveChat(owner)
      const forced = !!toolUseID && codexCards.has(toolUseID)
      const answerWith = (allow: boolean, message?: string) =>
        resolve(allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: message ?? 'The user declined this.' })
      // An edit outside the project in a folder you allowed edits in (src/shared/editGrant.ts): it goes ahead with no
      // card, with a plain line in the chat. File edits only; a safety-list ask counts only when it is the list's own
      // "edit outside the project" rule. A retry of a deploy step you allowed a little earlier in this same thread
      // (retryGrantCore.ts): no second card, with a plain note; only on Bypass, never a step the safety list asks
      // about, and only a few times per Allow.
      let edit: ReturnType<typeof decideEditStep> | null = null
      let retry: string | null = null
      const agent = agentID || 'orchestrator'
      // In CEO mode a step that would publish, deploy or release while the owner holds something in the project (or his
      // holds can't be read) always shows its card (src/shared/ownerSteps.ts ceoHoldStepOf: his holds bind), and so does
      // one the CEO hook itself made ask: Bypass, a standing grant, the permission register and the deploy-retry shortcut
      // never answer it, and CEO mode's own gate leaves the card to the owner (OWN-13). A push waits only with CEO_PUSH
      // 'wait' (not the owner's design). Every other step is CEO mode's, as on Bypass.
      // CEO mode for this step: the project's switch, or the mode its job was requested in (OWN-13; these only tighten).
      const pushWaits = !chat.web && ceoOnForJob(chat.project.id, agentID) && (
        !!ceoHookAsked(toolUseID) ||
        (CEO_PUSH === 'wait' && !!pushVerdict(toolName, input, spendContextFor(chat.project.path, chat.project.id))) ||
        !!ceoHoldStepFor(toolName, input, chat.project.path, chat.project.id)
      )
      // A helper whose job the owner switched to ask-first mode (SAFE-29, src/shared/askFirst.ts): its steps are judged
      // in that mode, whatever the project's chat is on, so Bypass and the deploy-retry shortcut never answer for him.
      const askFirst = !chat.web && askFirstRun(chat.project.id, agentID)
      // A helper's step is judged in the mode its job was requested in (OWN-13: a later switch of the chat's mode doesn't
      // change it; src/shared/jobPermission.ts); the orchestrator's own, and a helper with no mark, in the chat's mode now.
      const stepMode = stepModeFor(chat.project.id, agentID, { web: !!chat.web, askFirst, chatMode: modeOf(chat) })
      // A Launch Pad App update release the owner started with his own click (ASK-26, launchPadGrant.ts): that run's own
      // release publish and deploy commands, for the version he picked, go ahead with no card while the run lasts, with a
      // plain line. Keys, CEO mode's holds, an ask-first job, web chats, the OpenAI chat's own steps and a safety-list ask
      // outside Bypass (where it can be about more than publishing) keep their cards; so does every other step and run.
      if (!chat.web && !forced && !key.ask && !pushWaits && !askFirst && (stepMode === 'bypassPermissions' || !safetyListAsked(toolUseID))) {
        const release = launchPadReleaseStep(chat.project.id, agentID, toolName, input, chat.project.path)
        if (release.allowed) {
          notice(chat, releaseGrantNote(release.version, release.commands))
          // The push: Evani.App makes it itself, from a clean copy that reads no git settings (launchPadGitCore.ts
          // pushReleaseBranch), never in the helper's shell; the helper's step only prints the result.
          const push = release.push
          if (push) {
            return void runLaunchPadReleasePush(push, chat.project.path).then((r) => {
              notice(chat, `Launch Pad release ${release.version}: ${r.ok ? 'Evani.App pushed it itself' : r.tampered ? 'Evani.App’s own push may have gone somewhere else, so it counts as NOT pushed' : 'Evani.App’s own push didn’t go through'}: ${r.detail}.`, r.ok ? undefined : 'error')
              resolve({ behavior: 'allow', updatedInput: { ...(input as Record<string, unknown>), command: releasePushResultLine(r) } })
            })
          }
          // A release command runs as Evani.App's own line (launchPadGrantCore.ts runLine: the trusted node on the
          // release file, no npm, no helper PATH, a clean environment), never the helper's own words.
          const runLine = release.runLine
          const go = () => (runLine ? resolve({ behavior: 'allow', updatedInput: { ...(input as Record<string, unknown>), command: runLine } }) : answerWith(true))
          // The Mac files: Evani.App runs the Mac check itself first (launchPadMacCore.ts); only its own pass lets them go.
          const mac = release.macCheck
          if (mac) {
            return void runLaunchPadMacCheck(mac).then((why) => {
              if (!why) return go()
              notice(chat, `Launch Pad release ${release.version}: ${why}.`, 'error')
              resolve({ behavior: 'deny', message: `${why}. Fix it, run \`npm run release:check-mac -- ${release.version}\` again, then publish the Mac files.` })
            })
          }
          return go()
        }
      }
      const mode = modeRules({
        forced,
        keyAsk: key.ask,
        safetyListAsked: !!safetyListAsked(toolUseID),
        // On Bypass, a step goes ahead without a card unless it publishes live or makes a payment
        // (src/shared/bypass.ts, bypassGate.ts). A step Evani.App's safety list still asks about always shows its card.
        bypass: () => !pushWaits && bypassAnswer({ mode: stepMode, safety: safetyLevel(), tool: toolName, input, projectPath: chat.project.path, asks: bypassAsks() }).answer === 'allow',
        // One card per step (permissionDedupeCore.ts): you answered this very step a moment ago, so that answer
        // stands; or its card is still waiting, so this ask waits on the same card.
        seen: () => {
          const seen = permissionAskFor(permissionLedger, toolUseID, chat.pending)
          return seen.kind === 'answered' ? { kind: 'answered', allow: seen.answer.allow, ...(seen.answer.message !== undefined ? { message: seen.answer.message } : {}) } : seen
        },
        editGrant: () => {
          edit = chat.web || key.ask || forced ? null : decideEditStep(chat.project, toolName, input)
          return edit?.kind === 'granted' && grantAnswers(toolUseID) ? edit.folder : null
        },
        retryGrant: () => {
          retry = !forced && !key.ask && !pushWaits && stepMode === 'bypassPermissions' && !safetyListAsked(toolUseID) ? retryKey(toolName, input, chat.project.path) : null
          return !!retry && retryGrants.use(chat.project.id, agent, retry).ok
        },
        // A read proven to stay inside this project's open collaboration shared folder (TOOL-22): no card, every party, every thread.
        sharedRead: () => !chat.web && sharedReadOk(chat.project.id, toolName, input)
      })
      if (mode.kind === 'allow' && (mode.by === 'bypass' || mode.by === 'shared-read')) return resolve({ behavior: 'allow', updatedInput: input })
      if (mode.kind === 'answered') return answerWith(mode.allow, mode.message)
      if (mode.kind === 'join') return joinCard(chat.pending, mode.itemId, answerWith)
      if (mode.kind === 'allow' && mode.by === 'edit-grant') {
        grantedNote(chat, mode.folder)
        return answerWith(true)
      }
      if (mode.kind === 'allow') {
        const what = typeof (input as Record<string, unknown>)?.description === 'string' ? String((input as Record<string, unknown>).description).trim().slice(0, 140) : ''
        notice(chat, `${RETRY_NOTE}${what ? `: ${what}` : ''}.`)
        return answerWith(true)
      }
      // Ask once (REPO-23, permissionRegister.ts): the owner allowed this very step in this project before (the same
      // tool and the same command, file, address or input), on a card in any thread, session or engine, before or after
      // a restart: it goes ahead with no card, with a plain line. Steps a Bible rule asks about each time (spending,
      // publishing, sending, deleting, the keys' own cards, the safety list's asks) are never covered. This is also how
      // a job in ask-first mode (SAFE-29) asks once: its step that is in the register runs with no new card.
      const grantFacts: GrantFacts | null = chat.web || pushWaits
        ? null
        : { tool: toolName, input, projectPath: chat.project.path, keyAsk: key.ask, safetyAsked: !!safetyListAsked(toolUseID), safetyRule: safetyListRule(toolUseID) }
      if (!chat.web && !key.ask && chimpVibeAction(toolName)) {
        const { id: projectId, path: projectPath } = chat.project
        void confirmToolPermission({
          projectId, projectPath, runId: agent, ask: askOwnerChoiceInChat,
          binding: toolReadBinding, register: toolReadAllowed,
          bindingReason: 'Claude could not verify this connection or the sign-in for this read',
          active: () => getState().projects.some(p => p.id === projectId && p.path === projectPath),
          restriction: () => safetyListAsked(toolUseID)
            ? 'the safety list requires a fresh approval for this request'
            : askFirstRun(projectId, agentID) || pushWaits ? 'this job requires your approval for this request' : null
        }, toolName, input, signal).then(allowed => answerWith(allowed), () => answerWith(false))
        return
      }
      if (grantFacts) {
        importEarlierOnce(chat.project.id, chat.project.path, () => [...(readEngineHistory(chat.project.id) ?? []), ...chat.items])
        const grant = grantFor(chat.project.id, grantFacts)
        if (grant) {
          registerNote(chat, grant)
          return answerWith(true)
        }
      }
      // The owner's word first (Stage 6 T4, ownerGrants.ts; tools.ownerWord): the owner's own typed message named this
      // very step ("publish it", "download the Meadow castle playground"), so it goes ahead with no card, on every engine
      // (every Allow card comes here). It approves only what it named; anything else asks. Key cards keep their own
      // rule (key_get takes the owner's word itself), and the OpenAI chat's own steps their own card. A step the desk has
      // already recorded done for this job is never repeated on the owner's word (T3's rule wins: "already done").
      const doneAlready = (): boolean => {
        if (!deskDrives()) return false
        const s = scopeOf(chat.project.id, agentID, toolName, input, chat.project.path)
        return jobBook.lookup(chat.project.id, s.job, s.action, Date.now()).kind === 'done'
      }
      // An ask-first choice, a per-action safety hold or a payment must
      // never inherit another step's approval. Key cards are handled above.
      const individual = askFirst || pushWaits || !!safetyListAsked(toolUseID) || outwardOf(toolName, input, chat.project.path) === 'money'
      if (!chat.web && !forced && !key.ask && !individual && ownerWordMode() !== 'off' && !doneAlready()) {
        const said = ownerWordFor(chat.project.id, agentID, toolName, input, { projectPath: chat.project.path })
        if (said) {
          notice(chat, `${said.line.replace(/\.$/, '')}: “${said.grant.words.slice(0, 140)}”. It went ahead with no card.`)
          // The desk's job book keeps an outward step (its key is that exact step, never its kind of work, so this widens
          // nothing) as the owner's Allow, so once it has run it is "already done" for this job.
          const s = deskDrives() || deskShadows() ? scopeOf(chat.project.id, agentID, toolName, input, chat.project.path) : null
          if (s?.outward) {
            jobBook.ownerDispatch(chat.project.id, s.job, s.action, typeof title === 'string' && title ? title : toolName, Date.now())
            saveJobBook()
          }
          return answerWith(true)
        }
      }
      const editAsk = edit as ReturnType<typeof decideEditStep> | null
      const id = permissionItemId(Date.now())
      // Chrome: say what it would do, on which site, and for which thread.
      const chrome = isChromeTool(toolName) ? chromePermission(chat.project, toolName, input, agentID) : null
      // A worker's step says which thread asks (the "needs you" item is its tag, not a second card here).
      // The card is a plain question about what will happen, never a tool name; the raw command or file
      // goes in its closed Details (src/shared/plainPermission.ts).
      const plain = plainPermission({
        tool: toolName,
        input,
        projectName: chat.project.name,
        projectPath: chat.project.path,
        ...(agentID ? { thread: threadName(chat.project.id, agentID) } : {}),
        sdkTitle: title,
        sdkDescription: description,
        // What the Bypass gate says about the step, in plain words, when it gated it (bypassGate.ts).
        gate: gateOf(toolName, input, chat.project.path)
      })
      const who = chrome?.who ?? plain.who
      // A key card names keys and files only; its Details mask anything that looks like a key (keyFolderKeys.ts).
      const keyCard = key.ask ? keyCardOf(key, chat.project.name, keysFolder()) : null
      const label = keyCard?.label ?? chrome?.label ?? plain.label
      const baseDetail = keyCard ? keyCard.consequence : chrome ? description || title || '' : plain.consequence ?? ''
      // The one card desk (cardDesk.ts): one job asks once, no duplicate card for a recorded outcome. Key cards keep
      // their own rule (only your click), and the OpenAI chat's own steps their own card.
      // A Gemini helper's step (SAFE-53, src/shared/askFirst.ts) never uses the desk: no job answer (another helper's, or
      // one made for the owner) settles it, it joins no other card and starts no job entry. Each step gets its own card.
      const geminiStep = !chat.web && isGeminiAskFirst(askFirstMark(chat.project.id, agentID))
      const groupable = !chat.web && !forced && !key.ask && !individual && !geminiStep
      const desk = groupable && deskDrives()
      const scope = groupable ? scopeOf(chat.project.id, agentID, toolName, input, chat.project.path) : null
      const prior = scope ? jobBook.lookup(chat.project.id, scope.job, scope.action, Date.now()) : null
      if (scope && prior && !desk && deskShadows()) noteDesk(agentEngine(chat, agentID), agentID ? 'helper' : 'orchestrator', toolName, 'card', prior.kind === 'new' ? 'card' : prior.kind)
      if (desk && scope && prior) {
        if (prior.kind === 'done') return answerWith(false, ALREADY_DONE(prior.label, prior.at))
        if (prior.kind === 'answered') {
          if (!prior.allow) return answerWith(false, JOB_DECLINED(prior.at, prior.message))
          notice(chat, JOB_ALLOWED_NOTE(prior.label, prior.at))
          return answerWith(true)
        }
        if (prior.kind === 'join' && chat.pending.has(prior.itemId)) {
          // One more thing this job will do: a line on its open card, and the one answer settles it too.
          const lines = jobBook.joined(chat.project.id, scope.job, scope.action, prior.itemId, label, Date.now())
          const open = findItem(chat, prior.itemId)
          if (open?.kind === 'permission') sendItem(chat, { ...open, detail: jobCardDetail(deskDetails.get(prior.itemId) ?? open.detail, lines) })
          saveJobBook()
          return joinCard(chat.pending, prior.itemId, answerWith)
        }
        // Its earlier card was saved before a restart and nothing in this chat waits on it: this new card takes over
        // (one card for one thing, never two).
        if (prior.kind === 'join') permissionEventOf(chat, { kind: 'settled', itemId: prior.itemId })
      }
      // The suggested choice (src/shared/cardSuggest.ts): rules over the step itself, no model call. On the desk it
      // never recommends against the job the owner asked for (cardDeskCore.ts deskSuggestion). In the project's own chat,
      // with or without the desk, a routine step of the owner's work recommends Allow (ownRequestSuggestion).
      const facts = permissionFactsOf(toolName, input, chat.project.path, { ...(keyCard && key.ask ? keySuggestFacts(key) : { key: false }), outsideEdit: editAsk?.kind === 'ask', hasOnce: !!keyCard?.onceLabel })
      const suggested = suggestPermission(facts)
      const suggest = chat.web
        ? suggested
        : ownRequestSuggestion(suggested, {
            key: !!keyCard,
            outward: !!(scope?.outward ?? outwardOf(toolName, input, chat.project.path)),
            category: editAsk?.kind === 'ask' ? 'outside' : facts.category,
            installs: !!facts.reasons?.includes(REASONS.installs),
            allowWhy: SUGGEST_WHY.ownRequest
          })
      // Offer a lasting choice only when the register can keep this exact step.
      const restriction = grantFacts && perActionReason(grantFacts)
      const match = grantFacts && !keyCard && !restriction ? grantMatchOf(toolName, input, chat.project.path) : null
      const choices = match ? { allowLabel: 'Always allow', onceLabel: 'Allow once', declineLabel: 'Don’t allow' } : null
      const scopeText = match?.kind === 'domain' ? `pages on ${match.value}` : match?.kind === 'path' ? 'this action on this target' : 'this same step'
      const detail = choices ? [baseDetail, `Always allow covers ${scopeText} in this project. Revoke it in Settings › Things you’ve allowed.`].filter(Boolean).join('\n') : baseDetail
      const cardSuggestion = choices && suggest?.pick === 'allow' ? { ...suggest, pick: 'once' as const } : suggest
      const permissionCard: SuggestedPermissionItem = {
        kind: 'permission',
        id,
        ...(cardSuggestion ? { suggest: cardSuggestion } : {}),
        label,
        detail,
        ...(choices ? { ...choices, primaryOnce: true, allowedLabel: 'Always allowed in this project' } : {}),
        ...(!choices && !keyCard && restriction ? { rememberUnavailable: restriction } : {}),
        ...(keyCard && key.ask
          ? keyCardItem(keyCard, key.kind, plain.raw)
          : chrome
            ? {}
            : { raw: plain.raw, ...(plain.consequence ? { consequence: plain.consequence } : {}) }),
        // "Allow this change" and, when the folder may be granted, "Allow edits in <folder>" (editGrant.ts).
        ...(editAsk?.kind === 'ask' ? { outsideEdit: true, file: editAsk.file, ...(editAsk.offer ? { grantFolder: editAsk.offer, grantLabel: folderLabel(editAsk.offer) } : {}) } : {}),
        ...(chrome?.site ? { site: chrome.site } : !chrome && plain.site ? { site: plain.site } : {}),
        ...(who ? { who } : {}),
        ...(toolUseID ? { toolUseId: toolUseID } : {})
      }
      sendItem(chat, permissionCard)
      if (toolUseID) permissionSteps.set(id, toolUseID)
      permissionLedger.opened(toolUseID, id)
      permissionAgents.set(id, agent)
      permissionTools.set(id, { tool: toolName, input })
      if (retry) permissionRetries.set(id, retry)
      if (editAsk?.kind === 'ask' && editAsk.offer) permissionOffers.set(id, editAsk.offer)
      if (key.ask) permissionKeys.set(id, keyCardEntry(key))
      if (choices && grantFacts) permissionGrants.set(id, grantFacts)
      // The shadow keeps the job's book too (it decides nothing): its notes can say where the desk would have joined a card
      // or used the job's earlier answer instead of asking again.
      if (scope && (desk || deskShadows())) {
        jobBook.opened(chat.project.id, scope.job, scope.action, id, label, Date.now())
        if (desk) deskDetails.set(id, detail)
        saveJobBook()
      }
      chat.pending.set(id, (allow, message) => {
        permissionSteps.delete(id)
        permissionAgents.delete(id)
        permissionTools.delete(id)
        permissionRetries.delete(id)
        permissionOffers.delete(id)
        permissionKeys.delete(id)
        permissionGrants.delete(id)
        deskDetails.delete(id)
        answerWith(allow, message)
      })
      const shown = chat.items.find((x) => x.id === id)
      permissionEventOf(chat, {
        kind: 'asked',
        itemId: id,
        agentId: agent,
        label: shown?.kind === 'permission' ? shown.label : plain.label,
        // The "needs you" line: what it would do (or who asks), never the raw command.
        detail: shown?.kind === 'permission' ? shown.detail || (shown.who ? `From ${shown.who}.` : '') : plain.consequence ?? '',
        // What kind of step it is, for the safety level (src/shared/safety.ts).
        step: stepCategory(toolName, input, chat.project.path),
        ...(keyCard ? { options: keyCardOptions(keyCard) } : choices ? { options: [choices.allowLabel, choices.onceLabel, choices.declineLabel] } : {}),
        // An ask-first job's step waits for the owner's own click, also while he is away (src/shared/away.ts planAuto).
        ...(askFirst ? { ownerOnly: true as const } : {}),
        ...(cardSuggestion ? { suggest: cardSuggestion } : {}),
        // A desk card: while you're away only money and publishing wait for you (src/shared/away.ts planAuto).
        ...(desk && scope ? { desk: { job: scope.job, action: scope.action, outward: scope.outward } } : {}),
        // CEO mode's gate (src/shared/ceoMode.ts): a step that spends money, and a key card's kind and names, stay the owner's.
        ...ceoFactsOf(toolName, input, chat.project.path, key.ask ? keyCardEntry(key) : null, chat.project.id, toolUseID)
      })
      // The turn was stopped meanwhile: Claude Code no longer waits for this answer.
      signal?.addEventListener('abort', () => {
        if (!chat.pending.has(id)) return
        // On the desk, a helper's card is its task's wait: its call ended (a timeout, a pause, its session closing),
        // the card stays up, and your answer carries the task on (cardDesk.ts answeredAfterCall). Never a hand-back.
        if (desk && agentID && !forced) {
          detachedCards.set(id, { agentId: agentID, label })
          return
        }
        permissionEventOf(chat, { kind: 'settled', itemId: id })
        if (forced) {
          const answer = chat.pending.get(id)
          chat.pending.delete(id)
          answer?.(false, 'The turn stopped before this step was approved.')
          const item = findItem(chat, id)
          if (item?.kind === 'permission') sendItem(chat, { ...item, decided: 'deny' })
        }
      }, { once: true })
    }))
  }
}
// Stage 6 T4: an owner message that names a step whose Allow card is already open settles that card as the owner's
// Allow ("by your message at 14:02"), wherever the card waits (ownerGrants.ts settleOpen).
onOpenCards((projectId) => {
  const chat = chats.get(projectId)
  if (!chat || chat.web) return []
  const out: Array<{ agentId: string; tool: string; input: unknown; projectPath: string; settle(line: string): void }> = []
  for (const itemId of chat.pending.keys()) {
    const step = permissionTools.get(itemId)
    if (!step || permissionKeys.has(itemId) || choiceCards.has(itemId)) continue
    const toolUseId = permissionSteps.get(itemId)
    if (toolUseId && codexCards.has(toolUseId)) continue
    out.push({
      agentId: permissionAgents.get(itemId) ?? 'orchestrator',
      tool: step.tool,
      input: step.input,
      projectPath: chat.project.path,
      settle: (line) => {
        answerPermission(projectId, itemId, true, undefined, 'user')
        notice(chat, `${line.replace(/\.$/, '')}: the card was settled by what you typed.`)
      }
    })
  }
  return out
})

// The desk's cards: an open card's own detail (before the job's extra lines), and the cards whose step's call ended
// while they waited (the answer then carries the task on).
const deskDetails = new Map<string, string>()
const detachedCards = new Map<string, { agentId: string; label: string }>()
// Which engine a step's agent runs on, for the desk's shadow line (names only).
function agentEngine(chat: Chat, agentID: string | undefined): string {
  if (!agentID) return chat.project.chatAccount ? 'codex' : chat.project.chatProvider ? 'local' : 'claude-code'
  const run = getActivity(chat.project.id).runs.find((r) => r.id === agentID)
  return run?.codexModel ? 'codex' : 'claude-code'
}

// `waited`: the inbox a start that had to wait for room kept (holdStart).
// `kept`: the inbox a start kept while the start-up gate was shut (holdForStartup).
function start(chat: Chat, waited?: Inbox, kept?: Inbox): void {
  if (chat.admitting && !waited && !kept) return
  // A fresh session is never held for a model switched off earlier: it starts on one that is on (REPO-24).
  chat.modelHeld = false
  const held = !waited && !kept && liveProject(chat.project).chatAccount ? chat.inbox?.take() ?? [] : []
  const inbox = waited ?? kept ?? new Inbox()
  for (const message of held) inbox.push(message)
  // A fresh start: what the engine before it never answered goes first, as it was (same ids), once (REPO-46).
  if (!waited && !kept) {
    const carried = chat.retryCarry ?? []
    chat.retryCarry = undefined
    chat.startSent = [...carried]
    for (const message of carried) {
      inbox.push(message)
      const item = findItem(chat, `you-${message.uuid}`)
      if (item?.kind === 'user' && item.unanswered) { const { unanswered: _, ...rest } = item; sendItem(chat, rest) }
    }
  }
  if (!waited && !kept) chat.replyStyle = undefined
  // At launch, no session starts while the "Update now" notice is up (startupGateCore.ts).
  if (!waited && !kept && !startupGate.isOpen()) return holdForStartup(chat, inbox)
  // Headless test instances never start Claude Code (see health.ts): they skip the checks below and stop
  // after the permission check is made (so a test can ask through the real one: testAsks).
  // On a model of the user's own (ownModel.ts): first check it answers, so a model that isn't
  // running shows a plain "can't reach" state instead of a session that fails (or runs on Claude).
  if (!headless && !waited && !chat.web && liveProject(chat.project).chatProvider && !ownModelProbed.has(inbox)) return ownModelStart(chat, inbox)
  // Messages kept while its own model couldn't be reached go out with this start, in order, first.
  if (chat.ownModelHeld?.length) {
    const held = chat.ownModelHeld
    chat.ownModelHeld = undefined
    const later = inbox.take()
    for (const m of [...held, ...later]) inbox.push(m)
  }
  // The other Evani.App (the Beta next to the main app, or the main app next to
  // the Beta) may be running this very chat: check first (sessionGuard.ts).
  if (!headless && !waited && guardsChats()) return guardStart(chat, inbox)
  // A new session waits while the PC is over 70% or 12 sessions run; nothing
  // running is stopped (procOwner.ts). Only with the process helper running.
  if (!headless && !waited && admissionHold()) return holdStart(chat, inbox)
  chat.admitting = false
  // Messages kept while the start waited (sendMessage shows no "Working" then): the reply starts now.
  if (inbox.size && !chat.status.busy) sendStatus(chat, { busy: true, busySince: Date.now() })
  const askTool = makeAskTool(chat)
  // The orchestrator's delegation guard first (orchestratorExecutionCore.ts), with its one narrow
  // exception for stuck work (stuckWork.ts); then the usual card.
  const canUseTool: CanUseTool = async (toolName, input, options) => {
    // Who is calling decides the role, never its row's state (startRefusalsCore.ts, C22).
    const runs = chat.web ? [] : getActivity(chat.project.id).runs
    if (!chat.web && ownerStoppedCaller(runs, options.agentID)) return { behavior: 'deny', message: OWNER_STOPPED_HELPER }
    if (!chat.web && executionRoleForHook({ agent_id: options.agentID }, (id) => knownRun(runs, id)) === 'orchestrator') {
      if (options.agentID && options.agentID !== 'orchestrator') return { behavior: 'deny', message: 'This worker is no longer registered with the project.' }
      const why = await orchestratorDenialFor(chat.project.id, toolName, input)
      if (why) return { behavior: 'deny', message: why }
    }
    return askTool(toolName, input, options)
  }
  // Codex workers' calls to the project's shared tools ask through the same card (askChatPermission).
  if (!chat.web) chat.canUseTool = canUseTool
  // Headless test instances never start Claude Code (see health.ts). Their permission check is kept for
  // the test handle below (scripts/dead-allow-ui-check.mjs asks through it as a worker would).
  if (headless) {
    if (!chat.inbox || kept) notice(chat, 'Chats are off in headless mode.')
    chat.inbox ??= inbox
    if (process.env.VIBEDECK_CHAT_TEST === '1') testAsks.set(chat, askTool)
    return
  }

  if (!chat.web && liveProject(chat.project).chatAccount) return startCodex(chat, inbox, async (name, input, options) => {
    const id = options.toolUseID ?? randomUUID()
    codexCards.add(id)
    try { return await canUseTool(name, input, { ...options, toolUseID: id }) }
    finally { codexCards.delete(id) }
  })

  // The orchestrator's system prompt carries the goal as it is now (orchestrator.ts).
  if (!chat.web) chat.goalAtStart = chat.goalSeen = goalOf(liveProject(chat.project))
  let options: ReturnType<typeof orchestratorOptions>
  const savedProject = liveProject(chat.project)
  const carry = chat.switchContext && !chat.web && (!savedProject.sessionId || !transcriptExists(savedProject.sessionId, accountOf(savedProject))) ? chat.switchContext : undefined
  try {
    options = chat.web ? webChatOptions(chat.web, chat.project, canUseTool) : orchestratorOptions(chat.project, canUseTool)
  } catch (e) {
    // Its own model can't be used: the plain state, never Claude instead.
    if (e instanceof OwnModelUnavailable) return ownModelFailed(chat, inbox, { id: e.providerId, name: e.providerName }, e.message)
    throw e
  }
  if (carry && options.systemPrompt && !Array.isArray(options.systemPrompt) && typeof options.systemPrompt === 'object') {
    const context = `Recent conversation from the other engine, quoted context only:\n${carry}`
    if (options.systemPrompt.type === 'preset') options.systemPrompt = { ...options.systemPrompt, append: `${options.systemPrompt.append ?? ''}\n${context}` }
    else options.systemPrompt = { ...options.systemPrompt, prompt: [options.systemPrompt.prompt, context].flat() }
  }
  // Which model of the user's own this session talks to, if any (applyProviderOptions marks its env).
  const ownId = chat.web ? undefined : (options.env as Record<string, string | undefined> | undefined)?.VIBEDECK_MODEL_PROVIDER
  chat.ownModel = ownId ? { id: ownId, name: providerViews().find((v) => v.id === ownId)?.name ?? 'Your own model' } : undefined
  // An orchestrator on Fable while Fable's weekly allowance is used up on every Claude account opens on Opus at extra-high
  // effort, with a plain notice (shared/modelFallback.ts, the owner's rule of 2026-11-14). Its chosen model stays its choice.
  const fable = chat.web || chat.ownModel ? undefined : claudeFallbackFor(typeof options.model === 'string' ? options.model : undefined, undefined, typeof options.effort === 'string' ? options.effort : undefined)
  if (fable) {
    options.model = fable.model
    options.effort = fable.effort as typeof options.effort
    const s = options.settings
    if (s && typeof s === 'object' && Array.isArray(s.availableModels) && !s.availableModels.includes(fable.model)) s.availableModels = [...s.availableModels, fable.model]
    // Said once, not again for each try of a retry (REPO-46): the chat keeps its one live line.
    if (!chat.retryCtl) notice(chat, fable.notice)
  }
  if (!chat.web && options.resume && chat.project.activeWorkerModelJob) {
    const ongoing = getActivity(chat.project.id).runs.filter(r => r.workerModelJob === chat.project.activeWorkerModelJob && !r.archived && !r.paused && r.end?.kind !== 'stopped' && (!r.endedAt || r.handedOver || r.end?.kind === 'failed' && r.end.phase !== 'gaveUp'))
    if (ongoing.length) continueTask(chat.project.id, chat.project.activeWorkerModelJob)
  }
  // On Bypass, Claude Code runs every step without asking Evani.App. Publishing live and making
  // a payment must still ask, each one on its own: this hook answers "ask" for them
  // (and nothing for any other step, or in any other mode), so canUseTool above shows one card.
  options.hooks = {
    ...(options.hooks ?? {}),
    PreToolUse: [
      ...(options.hooks?.PreToolUse ?? []),
      {
        hooks: [
          async (input: any) =>
            input?.hook_event_name === 'PreToolUse' ? (bypassHookAnswer(modeOf(chat), String(input.tool_name ?? ''), input.tool_input, chat.project.path, bypassAsks()) as any) : {}
        ]
      }
    ]
  }
  const modelHook = { hooks: [async (input: any) => modelTurnAnswer(chat, input) as any] }
  for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Stop'] as const) {
    options.hooks[event] = [modelHook, ...(options.hooks[event] ?? [])]
  }
  // It, and everything it starts, runs inside Evani.App's own jobs from its
  // first instruction: listed, stoppable and ended with Evani.App (procOwner.ts),
  // and at "below normal" priority from then too (the launcher sets it).
  const owned = ownSession(
    options,
    {
      name: chat.web ? `Chat · ${chat.project.name}` : `${chat.project.name} · orchestrator`,
      account: accountName(accountOf(chat.project)),
      project: chat.project.path,
      projectId: chat.project.id,
      kind: chat.web ? 'chat' : 'orchestrator'
    },
    { belowNormal: true }
  )
  const runtime = new ClaudeChatRuntime(inbox, options)
  const q = runtime.start()
  chat.runtime = runtime
  chat.query = q
  chat.queryAt = Date.now()
  chat.inbox = inbox
  chat.workerModels = Object.fromEntries(Object.entries(options.agents ?? {}).map(([name, a]) => [name, a.model]))
  sendStatus(chat, { model: options.model })
  watchChatModels(chat)
  chat.pendingModel = undefined // a fresh start uses the usual model
  // Waiting for you: between turns, or a permission card is open (never "possibly stuck" then).
  owned.waitingWhen(() => !chat.status.busy || chat.pending.size > 0)
  owned.bypassWhen(() => modeOf(chat) === 'bypassPermissions', bypassAsks)
  // Stop in the processes list closes it the usual way first.
  owned.onStop(() => {
    if (chat.query === q) stopChat(chat.project.id)
  })
  // Everything its orchestrator and workers run gets "below normal" priority,
  // so heavy builds never make the PC stall for you (workPriority.ts; when it
  // started owned, the launcher already did, and this finds nothing to lower).
  lowerNewSessions()
  // ...and it, with everything it starts, ends with Evani.App (processJob.ts).
  sweepWorkJob()
  if (!chat.web) chromeChatStarted(chat.project.id, q, 'chrome' in (options.extraArgs ?? {}))
  // A start that waited keeps the message you sent meanwhile going.
  sendStatus(chat, { connected: true, busy: waited ? chat.status.busy : false, permissionMode: options.permissionMode })
  // Messages queued from before (e.g. across a restart, or typed while it
  // starts) go once Claude Code has answered (checkReady -> setReadiness -> ready).
  setReadiness(chat, { state: 'starting', since: Date.now() })
  checkReady(chat, q)
  // A web chat goes on claude.ai as soon as it runs.
  if (chat.web) void connectRemote(chat, q)

  chat.ended = (async () => {
    let failure: unknown = null
    try {
      for await (const message of q) {
        if (chat.query !== q) break // a switched-away session cannot change the new engine's view or status
        owned.output(message)
        track(`claude ${message.type}`, () => handleSdkMessage(chat, message)) // named in the lag watch's log
      }
    } catch (e) {
      failure = e
      // Stopped before it ever answered: no error line for each try, the retry's live line says it (REPO-46).
      const quiet = chat.query === q && chat.status.readiness?.state === 'starting' && !chat.retryHeld && !claudeAuthFailure(e) && claudeCrashRetries(errorWords(e), false)
      if (chat.query === q && !quiet) notice(chat, rejectedClaudeAuth(chat, e) ? CLAUDE_AUTH_RECONNECT : `${chat.web ? 'The chat' : 'The orchestrator'} stopped: ${(e as Error).message}`, 'error')
    } finally {
      if (chat.query === q) { chat.unwatchModel?.(); chat.unwatchModel = undefined }
      owned.end()
      if (!chat.web) chromeChatStopped(chat.project.id, q)
      if (!chat.web && !chat.codexStart && !chat.codex && (!chat.query || chat.query === q)) tell(endedListeners, chat.project.id)
      // It stopped by itself before it answered: started again (REPO-46), its messages carried, no turn end told
      // (the send queues would send them again too). Not after the owner's Stop, a sign-in refusal or a missing program.
      if (chat.query === q && chat.status.readiness?.state === 'starting' && !chat.retryHeld && !chat.status.readiness.signedOut && !claudeAuthFailure(failure) && claudeCrashRetries(errorWords(failure), false)) {
        chat.query = null
        chat.unwatchModel?.(); chat.unwatchModel = undefined
        retryOf(chat).failed('crashed')
      }
      if (chat.query === q) {
        chat.query = null
        chat.runtime = undefined
        chat.inbox = null
        chat.tasks?.clear()
        permissionEventOf(chat, { kind: 'stopped' })
        if (chat.status.busy && !chat.web) tell(turnEndListeners, chat.project.id, 'error') // it died mid-turn
        sendStatus(chat, { connected: false, busy: false, busySince: undefined, ...(chat.web ? { remoteState: 'off' } : {}) })
        // It stopped by itself (stopChat clears chat.query first).
        if (!chat.status.readiness?.signedOut) setReadiness(chat, readinessFromFailure(failure, Date.now(), !chat.ownModel))
      }
    }
  })()
}

// No room for one more session right now: say why, keep what you send in the
// inbox, and start by itself once there's room (procOwner.waitForRoom). Stop
// (stopChat) cancels the wait.
// The chat waits as if starting while the start-up gate is shut (the "Update now"
// notice, at most a few seconds); what you send meanwhile waits in the inbox, as in
// holdStart. If the update is started instead, the gate never opens and it never starts.
function holdForStartup(chat: Chat, inbox: Inbox): void {
  chat.admitting = true
  chat.inbox = inbox
  setReadiness(chat, { state: 'starting', since: Date.now() })
  const still = () => !!chat.admitting && chat.inbox === inbox && chats.get(chat.project.id) === chat
  startupGate.whenOpen(() => {
    if (!still()) return
    chat.admitting = false
    start(chat, undefined, inbox)
  })
}

function holdStart(chat: Chat, inbox: Inbox): void {
  chat.admitting = true
  chat.inbox = inbox
  setReadiness(chat, { state: 'starting', since: Date.now() })
  let went = false
  const still = () => !went && !!chat.admitting && chat.inbox === inbox && chats.get(chat.project.id) === chat
  const go = (): boolean => {
    if (!still()) return false
    went = true
    if (chat.roomJump === jump) chat.roomJump = undefined
    start(chat, inbox)
    return true
  }
  // You wrote to it (startForYou): it starts now, past the ceiling and a busy PC; nothing running is stopped.
  const jump = (): boolean => {
    if (!still()) return false
    notice(chat, 'Your message goes first: starting now.')
    return go()
  }
  chat.roomJump = jump
  void waitForRoom({ notice: (text) => still() && notice(chat, text), cancelled: () => !still() })
    .catch(() => true)
    .then((ok) => {
      if (ok) go()
      else if (chat.roomJump === jump) chat.roomJump = undefined
    })
}

// Your own message to a chat that waits for room (the ceiling of 12 or a busy PC) starts it at
// once: the limit is for work Evani.App starts by itself, never for you. True: it is starting now.
export function startForYou(projectId: string): boolean {
  return chats.get(projectId)?.roomJump?.() ?? false
}

// Two Evani.Apps on one Claude account (sideBySide.ts): a chat starts only when
// the other one isn't running it. Checked only when there is another one.
let guarded: boolean | null = null
function guardsChats(): boolean {
  if (guarded === null) {
    try {
      guarded = anotherAppNextToThis()
    } catch {
      guarded = isSideBySide()
    }
  }
  return guarded
}

// The check runs before Claude starts, so the chat waits as if starting; what
// you send meanwhile waits in the inbox (as in holdStart). Open elsewhere: it
// doesn't start, and the chat says where to use it.
function guardStart(chat: Chat, inbox: Inbox): void {
  chat.admitting = true
  chat.inbox = inbox
  setReadiness(chat, { state: 'starting', since: Date.now() })
  const still = () => !!chat.admitting && chat.inbox === inbox && chats.get(chat.project.id) === chat
  const sessionId = chat.web ? chat.web.sessionId : liveProject(chat.project).sessionId
  void chatOpenElsewhere(chat.project.id, sessionId)
    .catch(() => null)
    .then((why) => {
      if (!still()) return
      if (why) {
        chat.admitting = false
        inbox.close()
        chat.inbox = null
        notice(chat, why, 'error')
        if (chat.status.busy && !chat.web) tell(turnEndListeners, chat.project.id, 'stopped')
        sendStatus(chat, { connected: false, busy: false, busySince: undefined })
        setReadiness(chat, { state: 'error', reason: why, since: Date.now() })
        return
      }
      if (admissionHold()) return holdStart(chat, inbox)
      start(chat, inbox)
    })
}

// ---- A model of the user's own (src/shared/ownModel.ts) ----
// Before a project on its own model starts, Evani.App asks the model's server for its model list.
// It answers: the session starts. It doesn't (not running, wrong address, key refused, model gone):
// the chat says so plainly with Try again and Switch this project to Claude (OwnModelDownCard.tsx),
// messages wait, and nothing ever runs on Claude by itself.

// Inboxes whose start has already checked the model (so the start goes on past the check).
const ownModelProbed = new WeakSet<Inbox>()

function ownModelStart(chat: Chat, inbox: Inbox): void {
  chat.admitting = true
  chat.inbox = inbox
  setReadiness(chat, { state: 'starting', since: Date.now() })
  const still = () => !!chat.admitting && chat.inbox === inbox && chats.get(chat.project.id) === chat
  const project = liveProject(chat.project)
  const id = project.chatProvider!
  const cloud = evaniCloudConnections()
  if (cloud?.has(id)) {
    void cloud.prepare(id, project.chatProviderModel).then(() => {
      if (!still()) return
      ownModelProbed.add(inbox)
      chat.admitting = false
      start(chat, undefined, inbox)
    }).catch(e => { if (still()) ownModelFailed(chat, inbox, { id, name: 'Evani Cloud' }, e instanceof Error ? e.message : 'Evani Cloud is unavailable.') })
    return
  }
  let model: string
  try { model = resolveOrchestrator(getState().settings, project, getProviderModelGroups()).model }
  catch (e) { ownModelFailed(chat, inbox, { id, name: 'Your own model' }, (e as Error).message); return }
  void checkOwnModel(id, model, { session: providerSessionFor, views: providerViews, fetch: globalThis.fetch })
    .then((r) => {
      if (!still()) return
      if (!r.ok) return ownModelFailed(chat, inbox, { id, name: r.name }, r.reason)
      ownModelProbed.add(inbox)
      chat.admitting = false
      start(chat, undefined, inbox)
    })
}

// It can't be used: no session, the plain state, and the card (one per failure; an earlier card
// still at the end of the chat is updated in place).
function ownModelFailed(chat: Chat, inbox: Inbox, provider: { id: string; name: string }, reason: string): void {
  // Messages sent while it was being checked: kept for the next start, never dropped.
  const held = inbox.take()
  if (held.length) chat.ownModelHeld = [...(chat.ownModelHeld ?? []), ...held]
  chat.admitting = false
  chat.ownModel = undefined
  inbox.close()
  if (chat.inbox === inbox) chat.inbox = null
  if (chat.status.busy && !chat.web) tell(turnEndListeners, chat.project.id, 'stopped')
  sendStatus(chat, { connected: false, busy: false, busySince: undefined })
  setReadiness(chat, ownModelDownReadiness(provider, reason, Date.now()))
  const last = chat.items[chat.items.length - 1]
  const id = last?.kind === 'own-model-down' && last.id === chat.ownModelCard && !last.card.resolved ? last.id : `own-model-down-${chat.project.id}-${Date.now()}`
  chat.ownModelCard = id
  sendItem(chat, { kind: 'own-model-down', id, card: { projectId: chat.project.id, name: provider.name, reason } })
  if (held.length) notice(chat, `Your message is waiting. It goes to ${provider.name} once it answers (press Try again), or to Claude if you switch this project to Claude.`)
}

// It answered: ready, and the latest card says so.
function ownModelReady(chat: Chat): void {
  setReadiness(chat, { state: 'ready', since: Date.now() })
  const card = chat.ownModelCard ? findItem(chat, chat.ownModelCard) : undefined
  if (card?.kind === 'own-model-down' && !card.card.resolved) sendItem(chat, { ...card, card: { ...card.card, resolved: 'ready' } })
}

// Open a project's chat: load its history and start the orchestrator if needed.
// With `web`: that web chat instead (`project` stands for it, webChats.chatProject).
// The Beta (a side-by-side copy, sideBySide.ts) only shows the chat: Claude
// starts there when you send a message, or with `start` (you chose Restart or
// Try again). So opening it, or launching the Beta, never starts or resumes
// a conversation the main app may be running.
// `idle`: open it (history, notes) without starting a session; the next message starts it.
export async function openChat(project: Project, web?: WebChat, how: { start?: boolean; idle?: boolean } = {}): Promise<ChatState> {
  refuseIfShredding(project.id) // Shred project (shredGate.ts): its chat never opens again once the shred starts
  // Model lists are kept in memory. Populate the actual account before startup
  // validates its saved choice, including when opening a paused/restored chat.
  // The reader combines concurrent requests and bounds retries after failures.
  for (let attempt = 0; !web && !headless && project.chatAccount && attempt < 2; attempt++) {
    const account = project.chatAccount
    await readCodexUsage(account, !!how.start)
    const current = getState().projects.find(p => p.id === project.id)
    if (!current) throw new Error('This project is no longer available.')
    project = current
    if (project.chatAccount === account) break
    if (attempt === 1) throw new Error('The chat account changed while its models were refreshing. Open the chat again.')
  }
  // Compatibility/default synchronization resolves the saved model too, so it
  // must run AFTER discovery rather than throwing before the refresh is reached.
  if (!web && !isAssistant(project)) {
    // Saved only when it changes the project. Every switch to a project opens its chat, and a save rewrites the
    // whole settings file on this thread (megabytes, flushed to the disk: up to 217 ms of a switch in
    // scripts/project-switch-bench.mjs, 18 Nov 2026). Tried on a copy first; nearly always it changes nothing.
    const saved = getState().projects.find((p) => p.id === project.id)
    if (saved) {
      const before = JSON.stringify(saved)
      const tried = JSON.parse(before) as Project
      const groups = getProviderModelGroups()
      applyOrchestratorDefault(tried, getState().settings, groups)
      if (JSON.stringify(tried) !== before) updateState((s) => { const p = s.projects.find((p) => p.id === project.id); if (p) applyOrchestratorDefault(p, s.settings, groups) })
    }
    project = liveProject(project)
  }
  let chat = chats.get(project.id)
  if (!chat) {
    // Cards the chat this one replaces left waiting for its workers (forgetChat): they wait here now.
    const carried = carriedCards.get(project.id)
    carriedCards.delete(project.id)
    chat = { project, query: null, inbox: null, items: [], status: { connected: false, busy: false }, pending: carried?.pending ?? new Map(), ...(web ? { web } : {}) }
    chats.set(project.id, chat)
    const saved = !web && readEngineHistory(project.id)
    if (saved) { chat.items = saved; chat.engineHistory = true }
    else if (project.sessionId && transcriptExists(project.sessionId, accountOf(project))) await loadHistory(chat, project.sessionId)
    // Shown after the history (the newest things waiting), those not answered meanwhile.
    if (carried) chat.items = adoptCards(chat.items, carried.items.filter((x) => chat!.pending.has(x.id)))
    if (!web)
      for (const listener of openedListeners) {
        try {
          listener(project.id)
        } catch {
          // A listener's problem mustn't break the chat.
        }
      }
  }
  chat.items = chat.items.filter((x) => !cardHidden(project.id, x)) // dismissed cards stay dismissed (cardDismissCore.ts)
  chat.project = project
  if (web) chat.web = { ...web, remote: chat.web?.remote ?? web.remote, sessionId: chat.web?.sessionId ?? web.sessionId }
  // Idle (nothing to carry on after a restart): shown, but no session until its next message.
  if (how.idle && !how.start) return { ...chat.status, items: chat.items }
  // Retrying an engine that didn't answer (REPO-46): opening the chat never starts one besides the tries; your own
  // start (Try again, Restart) starts the next try now. After your Stop on the tries, only your own start does.
  if (how.start) chat.retryHeld = false
  if (chat.retryCtl) { if (how.start) chat.retryCtl.tryNow(); return { ...chat.status, items: chat.items } }
  if (chat.retryHeld) return { ...chat.status, items: chat.items }
  if (!chat.query && !chat.codex && startsOnOpen(isSideBySide(), !!how.start)) {
    // Restart & update is pending: nothing new starts (it starts with the first message after).
    const why = pauseGate.blocked(web ? 'webChat' : 'orchestrator', web ? web.projectId : project.id)
    if (!why) start(chat)
    else if (how.start) notice(chat, `${why} It starts again once Evani.App is back.`)
  }
  return { ...chat.status, items: chat.items }
}

// What a project's chat shows, for a paired phone (Evani Remote, remote.ts): the
// open chat as it is, or a closed one's history read from its transcript. Never
// starts Claude, never registers the chat, never sends anything to the window.
export async function peekChat(project: Project): Promise<ChatState> {
  const open = chats.get(project.id)
  if (open) return { ...open.status, items: open.items }
  const chat: Chat = { project, query: null, inbox: null, items: [], status: { connected: false, busy: false }, pending: new Map(), peek: true }
  const saved = readEngineHistory(project.id)
  if (saved) return { ...chat.status, items: saved.filter((x) => !cardHidden(project.id, x)) }
  if (project.sessionId && transcriptExists(project.sessionId, accountOf(project))) await loadHistory(chat, project.sessionId)
  return { ...chat.status, items: chat.items.filter((x) => !cardHidden(project.id, x)) }
}

// A web chat's new title, on claude.ai too (best effort).
export async function retitleWebChat(id: string, title: string): Promise<void> {
  const chat = chats.get(id)
  if (!chat?.web) return
  chat.web.title = title
  chat.project = { ...chat.project, name: title }
  const q = chat.query
  if (q) await remoteOf(q).renameSession?.(title)?.catch(() => {})
}

// Remove a web chat: take it off claude.ai, then stop it.
export async function closeWebChat(id: string): Promise<void> {
  const chat = chats.get(id)
  if (chat?.web && chat.query) {
    await Promise.race([remoteOf(chat.query).enableRemoteControl(false).catch(() => {}), new Promise((r) => setTimeout(r, 5000))])
  }
  forgetChat(id)
}

// `thread`: the text asks the orchestrator to relay your words to that thread
// (see queue.ts); the chat shows just your words (`shown`) as "To thread …".
export interface SendOptions {
  submissionId?: string
  revisionUpdate?: boolean // trusted edit steering, not another independent user submission
  revisionOf?: string
  qqTaskId?: string
  continueQQTask?: boolean // internal report/notification; keeps the task currently running
  workerModelJob?: string
  continueWorkerModelJob?: boolean // trusted internal continuation, never a model-supplied field
  recoveryOf?: string // app-owned predecessor worker, not text supplied by a model
  repairThreads?: string[] // helpers named by the pending-action check, never inferred from chat text
  thread?: string
  // The helper this message of Evani.App's is about (a check-in on it), by id: a start in the turn it opens is filed under
  // that helper's job when the turn has no request (Stage 5 S3, WORKERS-011). It never moves the active task.
  about?: string
  shown?: string
  // Evani.App sent it by itself (e.g. resuming after an update), not you: it
  // doesn't count as your answer to a question the orchestrator asked (attention.ts).
  auto?: boolean
  // Sent again by itself after Claude's safety check stopped it (safeguardRetry.ts):
  // the try's number, so there's never more than the cap.
  safeguardAttempt?: number
  // Sent again by itself on another account after a usage-limit refusal (accountAuto.ts):
  // never moved and sent again a second time.
  limitRetry?: boolean
  limitAccounts?: string[] // app-owned accounts already refused for this continuation
  // A note that leads the message, in its own block hidden from the chat (it starts
  // with "<"), e.g. the fresh start's summary; the message's own text is untouched.
  lead?: string
  // The update pause's own message (the resume, the hold's, or one it queued): goes even
  // while the pause gate is closed (pauseGateCore.ts).
  resume?: boolean
  // Your own message (typed in a chat or a thread, from the phone, or Send now): your choice,
  // so no pause holds it back. It goes at once, pictures included, and the update pause
  // copes with the turn it starts (onByYouSent -> pause.ts yourMessage).
  byYou?: boolean
  // The owner typed it in Evani.App (the chat box, a card, the paired phone): it goes with the owner-message
  // header, so it carries the owner's last word (src/shared/ownerWord.ts). Set only where the owner typed.
  owner?: OwnerVia
  // The message's id, chosen by its outbox (claudeDispatchCore.ts): the engine echoes it back once it has read it (onInputsTaken).
  deliveryId?: string
  // A hand-over's notice: which helper handed over (its thread reads "handed on" only once this was read, workerEndCore.ts).
  handoverOf?: string
  // New conversation with handoff's own messages (autoTidy.ts): tried before the others waiting, alone in their turn
  // (claudeDispatchCore.ts goesFirst); pastQuestions: they go even while a question of the orchestrator's is open
  // (its carry-over: the question is listed in them, and its card closes once the new conversation has it).
  goesFirst?: boolean
  pastQuestions?: boolean
  // A thread-check notice (threadCheck.ts): only true for a moment, so its outbox drops it once this time (ms) has passed
  // unsent rather than deliver a stale "stuck" (claudeDispatchCore.ts expiry); `threadCheck` names the threads it is about.
  freshUntil?: number
  threadCheck?: string[]
  // A helper's ask_orchestrator request (askOrchestrator.ts), by its request id: its outbox reports back when it waits,
  // is read or is lost (workerRequestDelivery.ts), so the desk never calls a queued request delivered.
  workerRequest?: string
}

// Messages an orchestrator's turn has taken in, by their ids (Claude's user_message_uuid(s), an OpenAI chat's
// "seen" and "done"): the outbox marks them delivered (claudeDispatchCore.ts).
type InputsTakenListener = (projectId: string, ids: string[]) => void
const inputsTakenListeners: InputsTakenListener[] = []
export function onInputsTaken(listener: InputsTakenListener): void { inputsTakenListeners.push(listener) }
function inputsTaken(chat: Chat, frame: { parent_tool_use_id?: string | null; user_message_uuid?: string; user_message_uuids?: string[] }): void {
  if (chat.web || frame.parent_tool_use_id) return
  const ids = [...(frame.user_message_uuids ?? []), ...(frame.user_message_uuid ? [frame.user_message_uuid] : [])]
  if (ids.length) tell(inputsTakenListeners, chat.project.id, ids)
}

// Your own message went to this project's orchestrator (SendOptions.byYou).
const byYouListeners: Array<(projectId: string) => void> = []
export function onByYouSent(listener: (projectId: string) => void): void {
  byYouListeners.push(listener)
}

// While Restart & update is pending, a message to an orchestrator goes into its saved message
// queue (pauseControl.ts registers it): true if it took it.
let pauseQueue: ((projectId: string, text: string, images: ImageAttachment[], as: SentAs) => boolean) | null = null
export function setPauseQueue(fn: typeof pauseQueue): void {
  pauseQueue = fn
}

// Restart & update (or Pause all and quit) is pending: a message doesn't start a session or
// steer a pausing turn on. It waits (the orchestrator's message queue, or the resume plan for
// a web chat) and goes once Evani.App is back. true: it was held back.
function holdForPause(project: Project, chat: Chat | undefined, text: string, images: ImageAttachment[], options: SendOptions): boolean {
  const web = chat?.web
  if (!chat && project.id.startsWith('web-')) return false // not open: "Chat not open", as always
  const kind = web ? 'webChat' : 'orchestrator'
  const scope = web ? web.projectId : project.id
  const why = pauseGate.blocked(kind, scope)
  if (!why) return false
  // The request it belongs to goes with it (submissionId, workerModelJob): without them it went out
  // later unlinked, and its request stayed saved as queued for good (2026-11-01).
  const as: SentAs = { ...(options.shown !== undefined ? { shown: options.shown } : {}), ...(options.auto ? { auto: true } : {}), ...(options.thread !== undefined ? { thread: options.thread } : {}), ...(options.qqTaskId ? { qqTaskId: options.qqTaskId } : {}), ...(options.continueQQTask ? { continueQQTask: true } : {}),
    ...(options.submissionId ? { submissionId: options.submissionId } : {}), ...(options.workerModelJob ? { workerModelJob: options.workerModelJob } : {}) }
  let held = !web && !!pauseQueue?.(project.id, text, images, as)
  if (!held) {
    // Pictures can't wait in the resume plan: say so plainly rather than lose them.
    if (images.length) throw new Error(`${why} Send this again once Evani.App is back.`)
    const r = pauseGate.ask(kind, {
      projectId: scope,
      label: web ? `a message to the web chat "${web.title}"` : `a message to ${project.name}`,
      queue: { kind, projectId: project.id, text, ...(options.shown !== undefined ? { shown: options.shown } : {}), ...(options.auto ? { auto: true } : {}) }
    })
    if (r.go) return false
    held = !!r.queued
    if (!held) throw new Error(r.why)
  }
  if (chat && !options.auto) notice(chat, QUEUED_NOTE)
  return true
}

// The job and review task of the helper an app-written message is about (by its request's id, else the run's own).
function aboutJob(projectId: string, text: string, options: SendOptions): ReturnType<typeof helperJob> {
  try {
    const runs = getActivity(projectId).runs
    const id = messageAbout(text, options, (x) => runs.some((r) => r.id === x))
    const run = id ? runs.find((r) => r.id === id) : undefined
    return run ? helperJob(run, requestById(projectId, run.submittedRequest?.submissionId)) : undefined
  } catch { return undefined }
}
export function sendMessage(project: Project, text: string, images: ImageAttachment[], options: SendOptions = {}): void {
  refuseIfShredding(project.id) // Shred project (shredGate.ts): nothing is sent to its work once the shred starts
  // His own message while the engine is being retried, or after his Stop on the retries: it is never held back (REPO-46).
  const retrying = chats.get(project.id)
  if (retrying && (options.byYou || options.owner) && (retrying.retryCtl || retrying.retryHeld)) ownerWakesRetry(retrying)
  const live = liveProject(project)
  if (claudeDispatch && !live.chatAccount && !live.chatProvider && !chats.get(project.id)?.web && !admittedClaude.delete(options)) {
    claudeDispatch(live, text, images, options)
    return
  }
  if (otherDispatch && (live.chatAccount || live.chatProvider) && options.auto && !options.resume && !options.revisionUpdate && !chats.get(project.id)?.web && !admittedOther.delete(options)) {
    otherDispatch(live, text, images, options)
    return
  }
  // A safeguard retry is an app-generated replay in a fresh conversation. Its
  // original reply has ended; it cannot reuse the original edit admission ID.
  if (options.safeguardAttempt && options.submissionId) options = { ...options, submissionId: undefined }
  if (options.submissionId && !sentCanDeliver(project.id, options.submissionId)) throw Error('This queued request belongs to an earlier account or conversation. Its wording is kept; it was not sent to another agent.')
  const chat = chats.get(project.id)
  // Still on a model switched off since (a missed or failed switch): it moves now, never refusing your message (REPO-24).
  if (chat?.status.model && (chat.query || chat.codex) && modelMode(chat.status.model) === 'off') moveOffModel(chat, chat.status.model)
  if (chat) requireChatModel(chat)
  if (!options.resume && !options.byYou && holdForPause(project, chat, text, images, options)) {
    // The update's own saved queue has it now and sends it once Evani.App is back: the outbox is done with it.
    if (options.deliveryId) tell(inputsTakenListeners, project.id, [options.deliveryId])
    return
  }
  if (!chat) throw new Error('Chat not open')
  chat.modelHeld = false
  const conversational = !options.auto && !parseEngineered(text) && classifyMessage(text) === 'chat' && !/^(?:yes|yeah|yep|sure|ok|okay|go ahead|do it)[\s.!]*$/i.test(text.trim())
  // An app-written message keeps the job and review task (or takes those of the helper it is about): startRefusalsCore.ts.
  const jobOptions = !chat.web && options.auto ? { ...options, ...appMessageJob(options, aboutJob(project.id, text, options), !!chat.status.busy) } : options
  if (!chat.web && !conversational) enterWorkerModelJob(project.id, jobOptions)
  if (!chat.web && !conversational) enterQQTask(project.id, jobOptions)
  // Stage 5 S3: what opened this turn, for the start binding only (WORKERS-011): the owner's own request message, or the
  // helper a message of Evani.App's is about, by its id (its report, a check-in or recovery about it, its agent message).
  // A card answer or a relay (no request record of its own) leaves it as it is.
  if (!chat.web && !options.revisionUpdate) {
    if (options.auto) noteAppOpened(project.id, messageAbout(text, options, (id) => getActivity(project.id).runs.some((r) => r.id === id)), !!chat.status.busy, options.workerModelJob)
    else if (options.submissionId) noteOwnerOpened(project.id, !!chat.status.busy, conversational)
  }
  if (!chat.web) {
    if (options.continueWorkerModelJob || options.resume) {
      const previous = options.recoveryOf ? getActivity(project.id).runs.find(r => r.id === options.recoveryOf && r.workerModelJob === project.activeWorkerModelJob && r.end?.kind !== 'stopped' && !r.archived && !r.paused) : undefined
      if (options.recoveryOf && !previous) throw Error('That worker is stopped, archived, paused or no longer belongs to this task. No continuation was started.')
      continueTask(project.id, project.activeWorkerModelJob, previous ? { id: previous.id, worker: previous.worker } : undefined)
    } else clearTaskContinuation(project.id)
  }
  const uuid = options.submissionId ?? options.deliveryId ?? randomUUID()
  // Sent mid-turn it waits to be read; it never unbinds the task being worked on (completionRequestBridge.ts).
  if (!chat.web && !options.auto && !options.revisionUpdate) noteSentInput(project.id, options.submissionId, !!chat.status.busy, conversational)
  // A schedule's run (ASK-16): filed at once under the request it names, else as a job of its own, and marked as a
  // scheduled turn, so no helper start is refused and no card asks which request it is for (completionRequestBridge.ts).
  const scheduled = !chat.web && !options.auto && !options.revisionUpdate && !options.submissionId ? scheduledParts(text) : null
  if (scheduled) noteScheduledInput(project.id, scheduled.name, scheduled.prompt)
  // The owner's message forwarded here from another project on his click (handoff.ts): his words open a request here, so
  // the helpers its turn starts are filed under it, never refused as having no request (completionRequestBridge.ts).
  const handedIn = !chat.web && !options.auto && !options.revisionUpdate && !options.submissionId && !scheduled && options.shown === undefined ? parseForwarded(text) : null
  if (handedIn) noteForwardedInput(project.id, handedIn.from, handedIn.text)
  const engineered = options.shown === undefined ? parseEngineered(text) : null
  // Forwarded from another project ("Send to …", handoff.ts): your words, under "Forwarded from …".
  const forwarded = options.shown === undefined && !engineered ? parseForwarded(text) : null
  // A worker's report (workerAccount.ts) shows as that worker's report, whatever its one-line `shown`.
  const item: Extract<ChatItem, { kind: 'user' }> = workerReportItem(`you-${uuid}`, text, images.length, Date.now()) ?? {
    kind: 'user',
    id: `you-${uuid}`,
    text: stripMentionNote(options.shown ?? engineered?.original ?? forwarded?.text ?? text),
    images: images.length,
    time: Date.now(),
    ...(options.thread !== undefined && { thread: options.thread }),
    ...(engineered && { brief: engineered.brief }),
    ...(forwarded && { forwardedFrom: forwarded.from }),
    // Evani.App's notices and agent messages (by their opening words, src/shared/messageOrigin.ts): the pale blue card. Never what the owner typed.
    ...(!engineered && !forwarded && sentByAi({ text, byOwner: !!options.owner || !!options.byYou }) && { fromAi: true })
  }
  keepImages(chat, item.id, images)
  // Yours (typed, Send now, a card you answered): a start waiting for room goes now.
  if (options.byYou) chat.roomJump?.()
  // Not while it retries, or after the owner's Stop on the tries: the message waits for the next start (REPO-46).
  if (!chat.query && !chat.codex && !chat.retryCtl && !chat.retryHeld) start(chat)
  // The pictures as base64 image blocks, then the words (src/shared/imageAttach.ts).
  const content: any[] = imageBlocks(images)
  if (!chat.web && greetingOnly(engineered?.original ?? text)) content.push({ type: 'text', text: GREETING_NO_WORK })
  // Only the owner's own words carry the owner-message header; a look-alike in any other text is taken out.
  // A message that starts with a "/tag" picked from the "/" list (an MCP server or plugin, not one of Claude Code's own commands) would be read as a command line: it gets one bracketed line in front (slashRegistry.ts).
  text = shieldLeadingSlashTag(chat.project, text, slashCommands.get(chat.project.id) ?? [])
  // Stage 6 T7 (tools.startPacket on): Evani.App's own notices name the start an OpenAI orchestrator really has (run_worker,
  // not Claude Code's Agent tool: src/shared/rulebook.ts noticeFor). The owner's own words are never reworded.
  const forEngine = (t: string): string => (!options.auto || chat.web || !(chat.codex || live.chatAccount) || startPacketMode() !== 'on' ? t : noticeFor('codex', t))
  text = forEngine(text)
  // Stage 6 T8 (tools.oneStart on): every orchestrator, on every engine, starts helpers with run_worker, so Evani.App's own
  // notices say run_worker on Claude Code too (no engine branch). Never the owner's own words.
  if (options.auto && !chat.web && oneStartOn()) text = noticeFor('claude-code', text, true)
  if (text.trim()) content.push({ type: 'text', text: chat.web ? text : neutraliseOwnerMarks(text) })
  const editablePayload = [...content]
  if (options.lead && !chat.web) content.unshift({ type: 'text', text: neutraliseOwnerMarks(options.lead) })
  if (options.owner && !chat.web && !text.trimStart().startsWith('/')) content.splice(options.lead ? 1 : 0, 0, { type: 'text', text: ownerHeader(options.owner) })
  // Kept, as sent, in case Claude's safety check stops this turn (safeguardRetry.ts).
  if (!chat.web) (chat.turnSent ??= []).push({ text, images, options, itemId: item.id })
  // Settings > Reply detail, read now so a change applies to the next reply. Its own
  // block, so the chat and history never show it (replyDetail.ts). Only on the
  // first message of each run and when the level changes, not on every message:
  // each copy stays in the conversation, and is resent with it every turn.
  // Not on slash commands, which Claude Code reads as a command line.
  // Web chats skip it: claude.ai would show it as part of your message.
  const detail = replyDetailOf(getState().settings)
  const styled = !text.trimStart().startsWith('/') && !chat.web && needsReplyStyle(chat.replyStyle, detail)
  const message = styled ? withReplyStyle(content, detail) : content
  if (styled) chat.replyStyle = detail
  if (!chat.web && !options.auto && options.owner === 'chat' && !text.trimStart().startsWith('/') &&
      !live.quickChat && !isAssistant(live)) {
    const turn = directTurn(chat, live)
    if (!turn?.readOnly) message.push({ type: 'text', text: turn && !turn.busy ? DIRECT_TURN_NOTE : MANAGED_TURN_NOTE })
    const relevant = directProject(live, getState().settings) ? projectRuleNote(text) : ''
    if (relevant) message.push({ type: 'text', text: relevant })
  }
  // The project goal changed since the orchestrator last saw it: a one-off note
  // with this message (projectGoal.ts), hidden from the chat like the reply style.
  const goalNote = chat.web || text.trimStart().startsWith('/') ? null : takeGoalNote(chat, goalOf(liveProject(project)))
  if (goalNote) message.push({ type: 'text', text: neutraliseOwnerMarks(goalNote) })
  const startNote = chat.web || text.trimStart().startsWith('/') ? undefined : startNotes.get(project.id)
  if (startNote) {
    startNotes.delete(project.id)
    message.push({ type: 'text', text: neutraliseOwnerMarks(startNote) })
  }
  const forOpenAi = (t: string | null): string | null => (t && oneStartOn() ? noticeFor('claude-code', t, true) : t && chat.codex && startPacketMode() === 'on' ? noticeFor('codex', t) : t)
  const helperNotes = !chat.web && !text.trimStart().startsWith('/') ? forOpenAi(takeDirectThreadNotes(project.id)) : null
  if (helperNotes) message.push({ type: 'text', text: neutraliseOwnerMarks(helperNotes) })
  // What Evani.App's progress checks on its helpers found since (threadStallCore.ts check notes).
  const checkNotes = !chat.web && !text.trimStart().startsWith('/') ? forOpenAi(takeCheckNotes(project.id)) : null
  if (checkNotes) message.push({ type: 'text', text: neutraliseOwnerMarks(checkNotes) })
  // An OpenAI orchestrator gets no hook-added context: while Evani.App waits to restart for its update,
  // its messages carry the pause's state (toolGate.ts pauseNote, the source of Claude's refusals too).
  const pauseNote = chat.codex && !chat.web ? toolGate.pauseNote(project.id) : null
  if (pauseNote) message.push({ type: 'text', text: neutraliseOwnerMarks(pauseNote) })
  if (options.submissionId) (chat.editContexts ??= new Map()).set(options.submissionId, sentInputContext(message, editablePayload))
  // Sent while Claude is working, it steers: with priority "next" Claude Code
  // hands it to Claude at its next step (between tool calls) in the same turn,
  // or as the next turn if this one ends first. The uuid tells us when it's read.
  // The magnifier's check-in (threadCheckIn.ts) is silent: no bubble, only the orchestrator's reply shows.
  if (!options.revisionUpdate && !isCheckInMessage(text)) sendItem(chat, chat.status.busy ? { ...item, steer: true } : item)
  if (options.submissionId) {
    ;(chat.editPending ??= new Set()).add(options.submissionId)
    ;(chat.editInputs ??= new Map()).set(uuid, options.submissionId)
    if (!chat.status.busy) chat.editPrimary = options.submissionId
  }
  if (options.revisionOf) (chat.editInputs ??= new Map()).set(uuid, options.revisionOf)
  // A start still waiting (for room, the start-up gate or the other Evani.App's check) runs nothing yet:
  // no "Working" and no timer while it waits; start() shows it when the session really starts.
  // Nor while no engine runs between retries (REPO-46): the live line says what happens.
  if (!chat.admitting && (chat.runtime || chat.inbox)) sendStatus(chat, { busy: true, busySince: chat.status.busySince ?? Date.now() })
  const sent: SDKUserMessage = { type: 'user', message: { role: 'user', content: message }, parent_tool_use_id: null, origin: { kind: 'human' }, priority: 'next', uuid: uuid as SDKUserMessage['uuid'] }
  if (chat.runtime) chat.runtime.send(sent)
  else if (chat.inbox) chat.inbox.push(sent)
  else (chat.retryCarry ??= []).push(sent) // no engine while it retries: it goes with the next try, first in line
  // Handed to an engine that hasn't answered yet: carried to the next try if it never does (REPO-46).
  if (chat.inbox || chat.runtime) { if (chat.status.readiness?.state !== 'ready') (chat.startSent ??= []).push(sent) }
  if (options.submissionId) sentDelivered(project.id, options.submissionId, sentMessageBinding(project.id)!)
  if (chat.codex && (options.resume || options.byYou)) chat.codex.resume()
  persistEngineHistory(chat)
  if (!chat.web) tell(sentListeners, project.id, text, options)
  // A new web chat is named after its first message (here and on claude.ai).
  else if (chat.web.title === NEW_TITLE && text.trim() && !text.trimStart().startsWith('/')) {
    const title = titleFrom(text)
    renameWebChat(chat.web.id, title)
    void retitleWebChat(chat.web.id, title)
  }
  // Your own message during a pause: the pause copes with the turn it starts (pause.ts yourMessage).
  if (options.byYou && !chat.web) {
    for (const listener of byYouListeners) {
      try {
        listener(project.id)
      } catch {
        // A listener's problem mustn't stop your message.
      }
    }
  }
}

// Compact the conversation: Claude Code's own /compact, sent like a message
// (optionally with what to focus the summary on). Only between turns. Claude
// Code then reports compacting, the sizes before and after (contextInfo.ts
// turns those into notices) and ends the turn.
// `quiet`: no "Compact requested" notice; `notice`: what the chat says while it
// compacts, instead of "Compacting the conversation…" (Evani.App's own tidying, autoTidy.ts).
export function compactChat(projectId: string, focus = '', options: { quiet?: boolean; notice?: string } = {}): void | Promise<void> {
  const chat = chats.get(projectId)
  if (chat) requireChatModel(chat)
  if (chat?.codex) {
    const runtime = chat.codex
    const why = pauseGate.blocked('orchestrator', projectId)
    if (why) throw new Error(why)
    if (chat.status.busy || chat.status.compacting || chat.status.readiness?.state !== 'ready') throw new Error('Wait for this conversation to finish its turn first.')
    if (focus.trim() && !options.quiet) throw new Error('Codex chooses the summary automatically. Leave the focus empty.')
    sendStatus(chat, { busy: true, busySince: Date.now(), compacting: true })
    return runtime.compact(!!options.quiet).catch(e => {
      if (chat.codex === runtime && chat.status.compacting) {
        sendStatus(chat, { compacting: false, ...(!runtime.turnActive() && runtime.idle() ? { busy: false, busySince: undefined } : {}) })
        ready(chat)
      }
      throw e
    })
  }
  if (!chat?.query || !chat.inbox) throw new Error('The orchestrator isn’t running.')
  if (chat.status.readiness?.signedOut) throw new Error(chat.status.readiness.reason || CLAUDE_AUTH_RECONNECT)
  if (chat.status.busy) throw new Error('The agent is working; compact once this turn has finished.')
  const text = `/compact ${focus.replace(/\s+/g, ' ').trim()}`.trim()
  if (focus.trim() && !options.quiet) notice(chat, `Compact requested, focused on: ${focus.trim()}`)
  chat.compactNotice = options.notice
  sendStatus(chat, { busy: true, busySince: Date.now(), compacting: true })
  chat.inbox.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'next', uuid: randomUUID() })
}

// `by`: 'app' for Evani.App's own interrupts (thread tidy's time-out, a schedule, compacting), so a hand-over waiting on
// that turn isn't ended as stopped by you (src/shared/stopBy.ts). Your Stop button is the default.
export async function interrupt(projectId: string, by: 'user' | 'app' = 'user'): Promise<void> {
  if (by === 'app') noteAppInterrupt(projectId)
  else noteUserInterrupt(projectId)
  noteStop(projectId)
  const chat = chats.get(projectId)
  if ((chat?.query || chat?.codex) && chat.status.busy) chat.stopping = true
  // Capture the active session before awaiting it. An engine switch in the
  // meantime must not interrupt the replacement conversation.
  await (chat?.runtime ?? chat?.codex)?.interrupt()
}

// `message`: what a refusal tells Claude (unset: "The user declined this."), e.g. one made while you were away.
// `by`: 'user' for your own click; 'app' when Evani.App decided (while away, Burn mode, a switch to Bypass).
// `by`: 'user' is the owner's own click; 'app' an answer Evani.App made for him (away, Burn mode, a switch to Bypass);
// 'ceo' CEO mode's decision (OWN-13, askUserCore.ts ceoDecide), which only ever allows a step "just this once".
export function answerPermission(projectId: string, itemId: string, allow: boolean, message?: string, by: 'user' | 'app' | 'ceo' = 'user'): void {
  const chat = chats.get(projectId)
  const resolve = chat?.pending.get(itemId)
  if (!chat || !resolve) return
  // CEO mode never allows a step that spends money, however it got here (OWN-13).
  if (allow && by === 'ceo') {
    const asked = permissionTools.get(itemId)
    // A plain card (askInChat) has no step on record: its tool and words are read instead (the eighth review's SF4).
    const plain = asked ? undefined : plainAsks.get(itemId)
    // Neither on record: it fails closed (second review S6); choice and key cards have their own checks below.
    const stop = ceoCardStopWhy({ step: asked, plain, ownChecks: choiceCards.has(itemId) || permissionKeys.has(itemId) }, chat.project.path, projectId)
    if (stop) {
      allow = false
      message = stop === 'unread'
        ? `CEO mode couldn’t read what this card would do, so it didn’t allow it (OWN-13: spending fails closed). Nothing was run. If it is truly needed, ${SPEND_ASK}. Then carry on without it.`
        : `CEO mode never spends real money (OWN-13): this step was not allowed. Nothing was bought. If it is truly needed, ${SPEND_ASK}. Then carry on without it.`
    }
  }
  // While CEO mode is on, an Allow made for the owner (CEO mode, Burn mode, a switch, "I'm away") never lets through a
  // step that would publish, deploy or release while he holds something in the project, or while his holds can't be
  // read (OWN-13: his holds bind): only his own click does. The guard at the answer itself, whatever decided it. The
  // permission register's settling of his own earlier Allow of the very same step is his click (byRegister below).
  if (allow && by !== 'user' && !chat.web && !registerSettles.has(itemId)) {
    const asked = permissionTools.get(itemId)
    let his = false
    try {
      his = ceoOnForJob(projectId, permissionAgents.get(itemId)) && (!!ceoHookAsked(permissionSteps.get(itemId)) || (!!asked && ((CEO_PUSH === 'wait' && !!pushVerdict(asked.tool, asked.input, spendContextFor(chat.project.path, projectId))) || !!ceoHoldStepFor(asked.tool, asked.input, chat.project.path, projectId))))
    } catch {
      his = true
    }
    if (his) {
      allow = false
      message = 'CEO mode leaves this step to the owner (OWN-13): it would publish, deploy or release while he holds something in this project, and only his own click on its card allows it. Nothing was run. Carry on with everything that doesn’t need it; run it again only when he says so.'
    }
  }
  // His own click on a library publish step CEO mode held for him (the fourth review's M1): the tool's own Publish card
  // doesn't ask him a second time about it (ownerStepAllows.ts; once, for a few minutes).
  if (allow && by === 'user' && !chat.web) {
    try {
      const asked = permissionTools.get(itemId)
      if (asked && publishFamilyOf(asked.tool) && ceoOnForJob(projectId, permissionAgents.get(itemId))) noteOwnerAllowedStep(projectId, permissionAgents.get(itemId), asked.tool)
    } catch {
      // It only ever spares a second card.
    }
  }
  // A key card (src/shared/keyFolderKeys.ts): only your own click allows it, never an answer made for
  // you (away, Burn mode, EVANI AI, a switch to Bypass). A plain Allow (a phone or a card with two
  // buttons) is "Just this once"; "Use it freely" comes through answerKeyChoice. CEO mode (the owner's own choice of
  // mode) may allow a key's use "just this once" only for a key that can't spend money (CEO_KEYS, keyCardWaitWhy),
  // never a change to the keys folder.
  const keyCard = permissionKeys.get(itemId)
  // key_get's card waits for the owner's own click in every mode, CEO mode too (19bfd0ab, OWN-13): never CEO mode's.
  const ceoKeyOk = by === 'ceo' && !!keyCard && !ownerClickCards.has(itemId) && !keyCardWaitWhy(keyCard.kind, keyCard.keys.map((k) => `${k.field} (${k.file.split(/[\\/]/).pop() ?? k.file})`))
  if (keyCard && allow && by !== 'user' && !ceoKeyOk) {
    allow = false
    message = KEY_NOT_BY_USER
  }
  if (keyCard && !allow && message === undefined && keyCard.kind === 'read') message = KEY_REFUSED
  if (keyCard && keyCard.kind !== 'write') keyCardsAnswered.set(itemId, allow ? (keyCardsAnswered.get(itemId) ?? 'once') : 'no')
  // An ask-first job's step (SAFE-29): an automatic check had refused it and the owner chose to be asked, so only his
  // own click allows it; an answer made for him (away, Burn mode, a switch to Bypass) never does. His own Allow of
  // that very step, kept in the permission register (REPO-23, below), is his click too: a card it settles goes ahead.
  const byRegister = registerSettles.delete(itemId)
  const askFirstStep = !keyCard && !choiceCards.has(itemId) && askFirstRun(projectId, permissionAgents.get(itemId))
  if (askFirstStep && allow && by !== 'user' && !byRegister) {
    allow = false
    message = ASK_FIRST_NOT_BY_OWNER
  }
  // A choice card (askChoiceInChat): who answered goes with the answer; one that only you may allow
  // is refused when the answer was made for you.
  const choiceCard = choiceCards.get(itemId)
  if (choiceCard) {
    choiceCard.by = by === 'user' ? 'user' : 'app'
    if (allow && by !== 'user' && choiceCard.userOnly) {
      allow = false
      message = message ?? 'Only the user’s own click can allow this; an answer made for them doesn’t.'
    }
    if (!allow || by !== 'user') choiceCard.choice = allow ? 'once' : 'no'
    else choiceCard.choice ??= 'once'
    if (choiceCard.threeWay) keyCardsAnswered.set(itemId, choiceCard.choice)
  }
  chat.pending.delete(itemId)
  // Only an explicit Always allow can create a standing grant. A plain yes is single-use.
  const grantFacts = permissionGrants.get(itemId)
  permissionGrants.delete(itemId)
  const kept = grantFacts && allow && by === 'user' && keyCardsAnswered.get(itemId) === 'freely' && !keyCard && !choiceCard
    ? grantAllowed(chat.project.id, grantFacts) : null
  if (grantFacts) keyCardsAnswered.set(itemId, !allow ? 'no' : kept ? 'freely' : 'once')
  // A deploy step: your Allow lets its retries in this thread go ahead for a while; a refusal never does.
  const retry = permissionRetries.get(itemId)
  const agent = permissionAgents.get(itemId) ?? 'orchestrator'
  if (retry && allow && by === 'user') retryGrants.allowed(projectId, agent, retry)
  else if (retry && !allow) retryGrants.refused(projectId, agent, retry)
  resolve(allow, allow ? undefined : message)
  // The card desk (cardDesk.ts): the answer stands for the job's other asks of the same thing; a card whose step's
  // call had ended (a timeout, its session closing) carries its task on with the answer.
  const detached = detachedCards.get(itemId)
  detachedCards.delete(itemId)
  if (deskDrives() || deskShadows()) recordAnswer(itemId, allow, by === 'user' ? 'user' : 'app', allow ? undefined : message)
  if (detached && !answeredAfterCall(projectId, detached.agentId, detached.label, allow, allow ? undefined : message)) notice(chat, CARD_NOT_WAITING)
  // Your answer for this step: asked about it again, it isn't a new card.
  permissionLedger.closed(itemId, { allow, ...(allow || message === undefined ? {} : { message }) }, true)
  const choice = keyCardsAnswered.get(itemId)
  keyCardsAnswered.delete(itemId)
  const item = chat.items.find((x) => x.id === itemId)
  if (item?.kind === 'permission') sendItem(chat, {
    ...item, decided: allow ? 'allow' : 'deny', ...(choice ? { keyChoice: choice } : {}),
    ...(allow && choiceCard?.grantedScope ? { grantedScope: choiceCard.grantedScope } : {})
  })
  permissionEventOf(chat, { kind: 'settled', itemId })
  if (kept) settleCoveredCards(chat.project.id, kept)
  // "Use it freely" / "Allow for this project": the other key cards in this project waiting only on
  // what is now allowed are answered with it (grants are the project's, not the thread's): in this
  // chat and in the project's other chats (its web chats), never another project's.
  if (choice === 'freely') {
    for (const [chatId, c] of sameProjectChats(chat.project.id)) {
      for (const other of [...c.pending.keys()]) {
        const waiting = permissionKeys.get(other)
        const covered =
          waiting?.kind === 'read' ? keysAllGranted(chat.project.id, waiting.keys) : waiting?.kind === 'broad' && waiting.grantable ? wholeFolderAllowed(chat.project.id) : false
        if (!covered) continue
        keyCardsAnswered.set(other, 'freely')
        answerPermission(chatId, other, true, undefined, 'user')
      }
    }
  }
}

// Every open chat of a project (its orchestrator's, with all its threads, and its web chats), by chat id.
function sameProjectChats(projectId: string): [string, Chat][] {
  return [...chats.entries()].filter(([, c]) => c.project.id === projectId)
}

// The window's own click on a card's button (index.ts chat:permission, chat:permission-folder, chat:key-choice).
// A card nothing waits on any more (its step ended or was stopped, or its chat was replaced: chatHandoverCore.ts)
// never takes a click silently: it stops offering buttons, says so on the card and in a plain line. True when the
// card still waits (or isn't a card of an open chat), so the click goes on to its answer as before.
export const CARD_NOT_WAITING = 'That card is no longer waiting for an answer: the step that asked has ended or moved on, so nothing was allowed or refused. If it’s still needed, ask the thread to try that step again.'
export function cardStillWaiting(projectId: string, itemId: string): boolean {
  const chat = chats.get(projectId)
  if (!chat || chat.pending.has(itemId)) return true
  const item = chat.items.find((x) => x.id === itemId)
  if (item && (item.kind !== 'permission' || item.decided)) return true
  // Not in this chat's items either (a card the window still showed from a replaced chat): a plain stand-in.
  const card: ChatItem = item?.kind === 'permission' ? item : { kind: 'permission', id: itemId, label: 'A request for your OK', detail: '' }
  sendItem(chat, { ...card, decided: 'deny', declinedLabel: 'No longer waiting' })
  notice(chat, CARD_NOT_WAITING)
  return false
}

// Your answer on a key card with three buttons (src/shared/keyFolderKeys.ts): "Use it freely in this
// project" keeps those keys for the project, "Just this once" lets this step through and keeps nothing,
// "Don't use it" refuses it. Only your own click (here or a real tap on the phone) can say yes.
export function answerKeyChoice(projectId: string, itemId: string, choice: KeyChoice | 'app-wide', by: 'user' | 'app' | 'ceo' = 'user'): void {
  const chat = chats.get(projectId)
  if (!chat || !chat.pending.has(itemId)) return
  // A choice card (askChoiceInChat): "freely" counts only from your own click.
  const choiceCard = choiceCards.get(itemId)
  if (choice === 'app-wide' || (choice === 'freely' && choiceCard?.toolScope)) {
    if (by !== 'user' || !choiceCard?.toolScope || choiceCard.saving) return
    const scope = choice === 'app-wide' ? 'app' : 'project'
    choiceCard.saving = true
    const waiting = () => choiceCards.get(itemId) === choiceCard && !!chats.get(projectId)?.pending.has(itemId)
    void choiceCard.toolScope.save(scope, waiting).catch(() => false).then(saved => {
      if (!waiting()) return
      if (saved) {
        choiceCard.grantedScope = scope
        choiceCard.choice = 'freely'
      }
      answerPermission(projectId, itemId, saved, saved ? undefined : 'This approval could not be saved. Try the request again.', by)
    })
    return
  }
  if (choiceCard) {
    if (choice === 'no') return answerPermission(projectId, itemId, false, undefined, by)
    choiceCard.choice = by === 'user' && choiceCard.threeWay ? choice : 'once'
    return answerPermission(projectId, itemId, true, undefined, by)
  }
  const card = permissionKeys.get(itemId)
  if (choice === 'no') return answerPermission(projectId, itemId, false, undefined, by)
  if (permissionGrants.has(itemId) && by === 'user') keyCardsAnswered.set(itemId, choice)
  if (!card || card.kind === 'write' || (card.kind === 'broad' && !card.grantable) || by !== 'user') return answerPermission(projectId, itemId, true, undefined, by)
  if (choice === 'freely') keyCardAnswered(chat.project.id, card.keys, 'freely', card.kind)
  keyCardsAnswered.set(itemId, choice)
  answerPermission(projectId, itemId, true, undefined, 'user')
}

// Whether this waiting card is a key card with three choices (the "needs you" list and the phone map
// its three options with it).
export function isKeyChoiceCard(projectId: string, itemId: string): boolean {
  if (choiceCards.get(itemId)?.threeWay || permissionGrants.has(itemId)) return !!chats.get(projectId)?.pending.has(itemId)
  const card = permissionKeys.get(itemId)
  return !!card && (card.kind === 'read' || (card.kind === 'broad' && card.grantable)) && !!chats.get(projectId)?.pending.has(itemId)
}

export function isScopedToolChoiceCard(projectId: string, itemId: string): boolean {
  return !!choiceCards.get(itemId)?.toolScope && permissionWaiting(projectId, itemId)
}

// A key card's own fields on a chat item (its button words), and what it keeps while it waits.
// Its Details: the exact key names and files, then the step itself (`raw`), anything key-like masked.
function keyCardItem(card: KeyCard, kind: 'read' | 'broad' | 'write', raw?: string) {
  const details = [card.details, raw].filter(Boolean).join('\n\n')
  return {
    ...(details ? { raw: maskSecrets(details) } : {}),
    consequence: card.consequence,
    keyUse: kind,
    allowLabel: card.allowLabel,
    declineLabel: card.declineLabel,
    allowedLabel: card.allowedLabel,
    ...(card.onceLabel ? { onceLabel: card.onceLabel } : {}),
    ...(card.onceAllowedLabel ? { onceAllowedLabel: card.onceAllowedLabel } : {}),
    ...(card.declinedLabel ? { declinedLabel: card.declinedLabel } : {})
  }
}
const keyCardEntry = (key: Extract<KeyDecision, { ask: true }>) => ({ kind: key.kind, grantable: key.grantable, keys: key.kind === 'read' ? key.keys.map((k) => ({ file: k.file, field: k.field })) : [] })
// What CEO mode's gate needs to know about a permission card (src/shared/ceoMode.ts ceoPlan): whether its step would
// spend money (src/shared/moneyGuard.ts), and a key card's kind and the keys it names (never their values).
function ceoFactsOf(tool: string, input: unknown, projectPath: string, key: ReturnType<typeof keyCardEntry> | null, projectId?: string, toolUseID?: string): { spendStep?: true; pushStep?: true; ownerStep?: 'send' | 'signin' | 'delete' | 'hold' | 'outside'; keyKind?: 'read' | 'broad' | 'write'; keyNames?: string[]; ceoTool?: string } {
  let spends = true
  try {
    spends = !!spendVerdict(tool, input, spendContextFor(projectPath, projectId))
  } catch {
    // Unreadable: treated as spending, so CEO mode leaves it for the owner.
  }
  // What the CEO hook made this very step ask about, if it did (only ever adds to the readings below).
  const hookAsked = ceoHookAsked(toolUseID)
  // Pushing to GitHub or changing a git remote (src/shared/pushGuard.ts; pushVerdict fails closed on git words).
  const pushes = hookAsked === 'push' || !!pushVerdict(tool, input, spendContextFor(projectPath, projectId))
  // Publishing while he holds something (src/shared/ownerSteps.ts ceoHoldStepOf; fails closed): the one reading besides
  // money that keeps the card his in CEO mode. Always read, CEO mode on or not, so a card raised before the owner
  // switches CEO mode on stays his while he holds something (M3). Otherwise the step's kind (sending, signing in,
  // deleting, another outside step) is only filed in the log.
  let own: 'send' | 'signin' | 'delete' | 'hold' | 'outside' | undefined = hookAsked === 'hold' ? 'hold' : undefined
  try {
    if (!own && ceoHoldStepFor(tool, input, projectPath, projectId)) own = 'hold'
    own ??= ownerStepFor(tool, input, projectPath, projectId)?.kind
  } catch {
    own ??= 'outside' // unreadable: filed as an outside step (the hold reading fails closed by itself)
  }
  return {
    // The tool its step calls, for the log.
    ...(tool ? { ceoTool: tool } : {}),
    ...(spends ? { spendStep: true as const } : {}),
    // A step that pushes to GitHub or changes a git remote, filed as a push in the log (CEO_PUSH 'decide').
    ...(pushes ? { pushStep: true as const } : {}),
    ...(own ? { ownerStep: own } : {}),
    ...(key ? { keyKind: key.kind, ...(key.keys.length ? { keyNames: key.keys.map((k) => `${k.field} (${k.file.split(/[\\/]/).pop() ?? k.file})`).slice(0, 20) } : {}) } : {})
  }
}
const keyCardOptions = (card: KeyCard): string[] => (card.onceLabel ? [card.allowLabel, card.onceLabel, card.declineLabel] : [card.allowLabel, card.declineLabel])

// key_get's card (keyFolderGate.ts): the tool waits for your answer on it, in every mode.
function askKeyUse(projectId: string, keys: FolderKey[], signal?: AbortSignal, reason?: string): Promise<KeyChoice> {
  const chat = chats.get(projectId)
  // A key card never needs a running chat (the chat opens quietly for it), with the card desk on or not: answered "no"
  // unseen, the owner never got to allow it and was asked again on the next try (18 Nov 2026).
  if (!chat && keys.length) return openForDesk(projectId).then((ok) => (ok && chats.get(projectId) ? askKeyUse(projectId, keys, signal, reason) : 'no'))
  if (!chat || !keys.length) return Promise.resolve('no')
  return new Promise((resolve) => {
    const files = [...new Set(keys.map((k) => k.file))]
    // `reason`: the helper's own words from key_get (already checked as usable), shown on the card.
    const key: Extract<KeyDecision, { ask: true }> = { ask: true, kind: 'read', files, keys, why: 'it would use an API key', grantable: true, ...(reason ? { reason: { why: reason } } : {}) }
    const card = keyCardOf(key, chat.project.name, keysFolder())
    const id = permissionItemId(Date.now())
    // Keys: the safe choice is suggested (src/shared/cardSuggest.ts).
    const suggest: PermissionSuggestion = suggestPermission({ category: 'outside', ...keySuggestFacts(key) })
    const keyItem: SuggestedPermissionItem = { kind: 'permission', id, label: card.label, detail: card.consequence, ...keyCardItem(card, 'read'), suggest }
    sendItem(chat, keyItem)
    permissionKeys.set(id, keyCardEntry(key))
    ownerClickCards.add(id)
    chat.pending.set(id, (allow) => {
      const choice = keyCardsAnswered.get(id)
      permissionKeys.delete(id)
      ownerClickCards.delete(id)
      resolve(allow ? (choice === 'freely' ? 'freely' : 'once') : 'no')
    })
    permissionEventOf(chat, {
      kind: 'asked',
      itemId: id,
      agentId: 'orchestrator',
      label: card.label,
      detail: card.consequence,
      step: stepCategory('mcp__vibedeck__key_get', {}, chat.project.path),
      options: keyCardOptions(card),
      // Only the owner's own click answers a key card ("I'm away" never does: an answer made for him never allows a
      // key, so it only took the card down before he could allow it; src/shared/away.ts planAuto).
      ownerOnly: true, // CEO mode leaves it for him too (ceoPlan, OWN-13)
      suggest,
      ...ceoFactsOf('mcp__vibedeck__key_get', {}, chat.project.path, keyCardEntry(key), projectId)
    })
    signal?.addEventListener('abort', () => chat.pending.has(id) && answerPermission(projectId, id, false), { once: true })
  })
}
setKeyAsker(askKeyUse)
/** Tests (the conformance world, chat closed): the chat's own key card, as key_get raises it. */
export const chatAskKeyUse = askKeyUse

// "Allow edits in <folder>" on an edit card (src/shared/editGrant.ts): this edit goes ahead, the folder
// is saved as one this project may edit in, and the other edit cards waiting for that folder are answered
// too (one click, not one per card). The folder is the one this card offered, never one the window sends.
export function answerPermissionFolder(projectId: string, itemId: string): void {
  const chat = chats.get(projectId)
  const folder = permissionOffers.get(itemId)
  if (!chat || !chat.pending.has(itemId)) return
  // Nothing to grant (or it may not be granted): it allows this change only.
  if (!folder || !addEditGrant(chat.project.id, folder)) return answerPermission(projectId, itemId, true)
  answerPermission(projectId, itemId, true)
  const item = chat.items.find((x) => x.id === itemId)
  if (item?.kind === 'permission') sendItem(chat, { ...item, granted: true })
  // The grant is the project's: its edit cards waiting in any of its chats for that folder go ahead too.
  for (const [chatId, c] of sameProjectChats(chat.project.id)) {
    if (c.web) continue // web chats never take folder grants (canUseTool)
    for (const other of [...c.pending.keys()]) {
      const asked = permissionTools.get(other)
      if (!asked) continue
      const d = decideEditStep(c.project, asked.tool, asked.input)
      if (d.kind !== 'granted' || !grantAnswers(permissionSteps.get(other))) continue
      answerPermission(chatId, other, true)
      const card = c.items.find((x) => x.id === other)
      if (card?.kind === 'permission') sendItem(c, { ...card, granted: true })
    }
  }
}

// Whether a folder grant may answer this step: unless Evani.App's safety list asked about it for
// another reason than its "edit outside the project" rule.
function grantAnswers(toolUseId: string | undefined): boolean {
  return !safetyListAsked(toolUseId) || safetyListRule(toolUseId) === 'edit-outside'
}

// "Edited a file in a folder you allowed (<folder>)": edits in a row share one line.
const grantNotes = new WeakMap<Chat, { id: string; count: number; folder: string }>()
function grantedNote(chat: Chat, folder: string): void {
  const prev = grantNotes.get(chat)
  const same = !!prev && prev.folder === folder && chat.items[chat.items.length - 1]?.id === prev.id
  const count = same ? prev!.count + 1 : 1
  const id = same ? prev!.id : `notice-grant-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  grantNotes.set(chat, { id, count, folder })
  sendItem(chat, { kind: 'notice', id, text: grantedEditNote(count, folder), tone: 'info' })
}

// Test instances only (headless; scripts/foldergrant-ui-check.mjs): a file edit asking as canUseTool asks
// it, with no Claude: under a grant, the plain line and true; else its card, answered by the card's buttons.
export function testEditAsk(projectId: string, tool: string, input: unknown): Promise<boolean> | null {
  const chat = chats.get(projectId)
  if (!headless || !chat) return null
  return new Promise((resolve) => {
    const edit = decideEditStep(chat.project, tool, input)
    if (edit.kind === 'granted') {
      grantedNote(chat, edit.folder)
      return resolve(true)
    }
    const id = permissionItemId(Date.now())
    const plain = plainPermission({ tool, input, projectName: chat.project.name, projectPath: chat.project.path })
    const item: SuggestedPermissionItem = {
      kind: 'permission',
      id,
      label: plain.label,
      detail: plain.consequence ?? '',
      raw: plain.raw,
      ...(plain.consequence ? { consequence: plain.consequence } : {}),
      ...(edit.kind === 'ask' ? { outsideEdit: true, file: edit.file, ...(edit.offer ? { grantFolder: edit.offer, grantLabel: folderLabel(edit.offer) } : {}) } : {}),
      suggest: suggestPermission(permissionFactsOf(tool, input, chat.project.path, { outsideEdit: edit.kind === 'ask' }))
    }
    sendItem(chat, item)
    permissionTools.set(id, { tool, input })
    if (edit.kind === 'ask' && edit.offer) permissionOffers.set(id, edit.offer)
    chat.pending.set(id, (allow) => {
      permissionTools.delete(id)
      permissionOffers.delete(id)
      resolve(allow)
    })
  })
}

// Test instances only (headless; scripts/keyfolder-ui-check.mjs): a step asking as canUseTool asks it
// for your keys folder, with no Claude: the key card, or true at once when nothing needs asking.
export function testKeyAsk(projectId: string, tool: string, input: unknown): Promise<boolean> | null {
  const chat = chats.get(projectId)
  if (!headless || !chat) return null
  return new Promise((resolve) => {
    const key = keyDecisionFor(chat.project.id, tool, input, chat.project.path)
    if (!key.ask) return resolve(true)
    const id = permissionItemId(Date.now())
    const plain = plainPermission({ tool, input, projectName: chat.project.name, projectPath: chat.project.path })
    const keyCard = keyCardOf(key, chat.project.name, keysFolder())
    const item: SuggestedPermissionItem = {
      kind: 'permission',
      id,
      label: keyCard.label,
      detail: keyCard.consequence,
      ...keyCardItem(keyCard, key.kind, plain.raw),
      suggest: suggestPermission(permissionFactsOf(tool, input, chat.project.path, { ...keySuggestFacts(key), hasOnce: !!keyCard.onceLabel }))
    }
    sendItem(chat, item)
    permissionTools.set(id, { tool, input })
    permissionKeys.set(id, keyCardEntry(key))
    chat.pending.set(id, (allow) => {
      permissionTools.delete(id)
      permissionKeys.delete(id)
      resolve(allow)
    })
  })
}

// A yes/no card in a project's chat, answered like a permission card (Allow / Deny).
// EVANI AI's orchestrator uses it for her actions that can't be undone (src/main/assistant.ts).
// False when the chat isn't open or the turn ends first.
// `raw`: exact technical detail for the card's closed Details part only.
// In CEO mode its card is decided like any permission card (the owner's design, 2026-11-19), its tool filed in the log.
export function askInChat(projectId: string, label: string, detail: string, tool: string, signal?: AbortSignal, raw?: string): Promise<boolean> {
  const chat = chats.get(projectId)
  if (!chat) return Promise.resolve(false)
  return new Promise((resolve) => {
    const id = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const suggest = suggestAskInChat(tool)
    const item: SuggestedPermissionItem = { kind: 'permission', id, label, detail, ...(raw ? { raw } : {}), suggest }
    sendItem(chat, item)
    notePlainAsk(id, { tool, words: `${label} ${detail} ${raw ?? ''}`, ...(raw ? { raw } : {}) })
    chat.pending.set(id, (allow) => {
      plainAsks.delete(id)
      resolve(allow)
    })
    permissionEventOf(chat, { kind: 'asked', itemId: id, agentId: 'orchestrator', label, detail, step: stepCategory(tool, {}, chat.project.path), suggest, ceoTool: tool })
    signal?.addEventListener('abort', () => chat.pending.has(id) && answerPermission(projectId, id, false), { once: true })
  })
}

// A card with its own button words and, optionally, a third choice (custom tab actions:
// customTabActionsCore.ts): "Allow, don't ask again" (freely), "Allow this time" (once), or no.
// `userOnly`: an answer made for you (away, Burn mode, EVANI AI, a switch to Bypass) never allows it.
// "freely" only ever comes from your own click. `step`: how "I'm away" sees it (src/shared/safety.ts).
export interface ChoiceCardAsk {
  agentId: string
  label: string
  detail: string
  raw?: string
  step: SafetyStep
  allowLabel: string
  onceLabel?: string
  declineLabel: string
  toolScope?: { tool: string; save: (scope: ToolGrantScope, waiting: () => boolean) => Promise<boolean> }
  rememberUnavailable?: string
  // The card's words once answered (left out: "Allowed" / "Not allowed"), for a card that is a choice, not an Allow.
  allowedLabel?: string
  declinedLabel?: string
  userOnly: boolean
  // Nothing answers it for you while you're away: it waits for your own click (away.ts planAuto; SAFE-29's card).
  ownerWaits?: boolean
  // The suggested choice (src/shared/cardSuggest.ts); unset: from the step's kind alone.
  suggest?: PermissionSuggestion
}
// `shown`: told the card's item id once it is up (permissionWaiting tells whether it still waits).
export function askChoiceInChat(projectId: string, ask: ChoiceCardAsk, signal?: AbortSignal, shown?: (itemId: string) => void): Promise<{ choice: KeyChoice; by: 'user' | 'app' }> {
  const chat = chats.get(projectId)
  if (!chat) return Promise.resolve({ choice: 'no', by: 'app' })
  return new Promise((resolve) => {
    const id = permissionItemId(Date.now())
    shown?.(id)
    const who = ask.agentId !== 'orchestrator' ? threadName(chat.project.id, ask.agentId) : undefined
    const suggest = ask.suggest ?? suggestPermission({ category: ask.step.category, hasOnce: !!ask.onceLabel })
    const choiceItem: SuggestedPermissionItem = {
      kind: 'permission',
      id,
      suggest,
      label: ask.label,
      detail: ask.detail,
      consequence: ask.detail,
      allowLabel: ask.allowLabel,
      declineLabel: ask.declineLabel,
      allowedLabel: ask.allowedLabel ?? 'Allowed',
      declinedLabel: ask.declinedLabel ?? 'Not allowed',
      ...(ask.onceLabel ? { onceLabel: ask.onceLabel, onceAllowedLabel: 'Allowed this time', primaryOnce: true } : {}),
      ...(ask.toolScope ? { scopedTool: ask.toolScope.tool } : {}),
      ...(ask.rememberUnavailable ? { rememberUnavailable: ask.rememberUnavailable } : {}),
      ...(ask.raw ? { raw: ask.raw } : {}),
      ...(who ? { who } : {})
    }
    sendItem(chat, choiceItem)
    const card: ChoiceCard = { userOnly: ask.userOnly, threeWay: !!ask.onceLabel, toolScope: ask.toolScope }
    choiceCards.set(id, card)
    permissionAgents.set(id, ask.agentId)
    chat.pending.set(id, (allow) => {
      choiceCards.delete(id)
      permissionAgents.delete(id)
      const by = card.by ?? 'app'
      if (!allow) return resolve({ choice: 'no', by })
      resolve({ choice: card.choice === 'freely' && by === 'user' ? 'freely' : 'once', by })
    })
    permissionEventOf(chat, {
      kind: 'asked',
      itemId: id,
      agentId: ask.agentId,
      label: ask.label,
      detail: ask.detail,
      step: ask.step,
      options: ask.toolScope
        ? [TOOL_GRANT_LABELS.project, 'Allow once', TOOL_GRANT_LABELS.app, ask.declineLabel]
        : ask.onceLabel ? [ask.allowLabel, ask.onceLabel, ask.declineLabel] : [ask.allowLabel, ask.declineLabel],
      ...(ask.ownerWaits ? { ownerOnly: true as const } : {}),
      // Only the owner's own click allows it (below, answerPermission): CEO mode leaves it for him to see and answer,
      // instead of an Allow that is then refused unseen (the second security review's S2).
      ...(ask.userOnly ? { ownerClick: true as const } : {}),
      suggest
    })
    signal?.addEventListener('abort', () => chat.pending.has(id) && answerPermission(projectId, id, false, undefined, 'app'), { once: true })
  })
}

// A choice card only the owner's own click answers, which never needs a running chat: with the project's chat closed,
// it is opened quietly (its history, no session) for the card, instead of the card being answered "no" for him unseen.
// Key cards use it (keyVaultAgent.ts): an approval lost that way was asked for again on the next try (18 Nov 2026).
export async function askOwnerChoiceInChat(projectId: string, ask: ChoiceCardAsk, signal?: AbortSignal, shown?: (itemId: string) => void): Promise<{ choice: KeyChoice; by: 'user' | 'app' }> {
  if (!chats.get(projectId)) await openForDesk(projectId)
  if (signal?.aborted) return { choice: 'no', by: 'app' }
  return askChoiceInChat(projectId, { ...ask, userOnly: true, ownerWaits: true }, signal, shown)
}

// The card desk keeps a helper's card when the orchestrator's session stops or its chat is replaced: the helper (an
// OpenAI or own-session one) still waits on it, or its call ended and the card is its task's wait (cardDesk.ts).
function deskKeeps(projectId: string, itemId: string): boolean {
  if (!deskDrives()) return false
  const agent = permissionAgents.get(itemId)
  if (!agent || agent === 'orchestrator') return false
  if (detachedCards.has(itemId)) return true
  const run = getActivity(projectId).runs.find((r) => r.id === agent)
  return !!run && !run.archived && !run.endedAt
}
/** attention.ts: a "needs you" item the orchestrator's stop leaves open (its card waits for a helper, on the desk). */
export function deskKeepsCard(projectId: string, key: string | undefined): boolean {
  const prefix = `permission:${projectId}:`
  if (!key?.startsWith(prefix)) return false
  const itemId = key.slice(prefix.length)
  return !!chats.get(projectId)?.pending.has(itemId) && deskKeeps(projectId, itemId)
}

// Whether a permission question is still waiting for your answer.
export function permissionWaiting(projectId: string, itemId: string): boolean {
  return !!chats.get(projectId)?.pending.has(itemId)
}

const SDK_MODES: readonly PermissionModeName[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions']

// The owner's pick in a chat's permission menu (index.ts chat:mode; Tess's voice tool can pick only the four Claude
// Code modes). CEO mode (OWN-13, src/shared/ceoMode.ts) is a project orchestrator's only: its session runs on Bypass
// permissions and the project keeps the switch (Project.ceo), so it holds across a restart; any other pick clears it.
// The pick is the orchestrator's own chat's and the jobs requested after it: a job already requested keeps the mode it
// was requested in (OWN-13; src/shared/jobPermission.ts). Since 2026-11-21 the window never sends 'ceo' here: its CEO
// pick is for the next message's job only (ChatPanel.tsx nextJobCeo, promptEngineer.ts requestMarkFor); 'ceo' still
// sets the project's switch for a caller that asks (tests), and any other pick clears a switch saved before.
export async function setPermissionMode(projectId: string, choice: PermissionChoice): Promise<void> {
  const chat = chats.get(projectId)
  const ceo = choice === CEO_MODE
  if (ceo && (chat?.web || !getState().projects.some((p) => p.id === projectId))) throw new Error('CEO mode is for a project’s orchestrator chat.')
  if (!ceo && !SDK_MODES.includes(choice as PermissionModeName)) throw new Error('Unknown permission mode.')
  const mode: PermissionModeName = ceo ? CEO_SDK_MODE : (choice as PermissionModeName)
  await chat?.query?.setPermissionMode(mode)
  if (chat) sendStatus(chat, { permissionMode: mode })
  setProjectPermissionMode(projectId, mode) // remembered for next time
  const ceoChanged = chat?.web ? false : setProjectCeo(projectId, ceo)
  // Claude Code keeps waiting for questions it asked before the switch: on Bypass,
  // the ordinary ones in the project are answered Allow now (src/shared/bypass.ts). A key card keeps waiting for your
  // own answer (src/shared/keyFolder.ts), and so does a step of a job you switched to ask-first mode (SAFE-29): the
  // project's switch to Bypass is not that job's. A switch to CEO mode answers none of them this way (the third review's
  // M3): CEO mode's own gate (onCeoChange, askUserControl.ts) decides each waiting card, so a push, a send, a sign-in or
  // a spend that was already waiting keeps its owner-only status (switchAnswersCard). Only this chat's own cards, and
  // those of helpers with no mark of their own: a helper's job keeps the mode it was requested in (OWN-13), so the
  // switch answers none of its cards (src/shared/jobPermission.ts).
  if (chat && mode === 'bypassPermissions') {
    for (const itemId of [...chat.pending.keys()]) {
      const asked = permissionTools.get(itemId)
      if (!asked) continue
      if (jobPermissionMark(projectId, permissionAgents.get(itemId)) !== undefined) continue
      const allow = switchAnswersCard({
        ceo,
        mode,
        keyCard: permissionKeys.has(itemId),
        askFirst: askFirstRun(projectId, permissionAgents.get(itemId)),
        bypassAllows: () => bypassAnswer({ mode, safety: safetyLevel(), tool: asked.tool, input: asked.input, projectPath: chat.project.path, asks: bypassAsks() }).answer === 'allow'
      })
      if (allow) answerPermission(projectId, itemId, true, undefined, 'app')
    }
  }
  if (ceoChanged) for (const fn of ceoListeners) {
    try {
      fn(projectId, ceo)
    } catch (e) {
      console.warn(`A CEO mode listener failed: ${(e as Error).message}`)
    }
  }
}

// CEO mode switched on or off for a project (askUserControl.ts decides the cards already waiting at once).
const ceoListeners: ((projectId: string, on: boolean) => void)[] = []
export function onCeoChange(fn: (projectId: string, on: boolean) => void): void {
  ceoListeners.push(fn)
}
// One job put in CEO mode on its own (OWN-13, per job: the message box's pick for one message, or a running job's
// switch on its thread), the project's switch unchanged (askUserControl.ts reads his holds in and decides that job's
// waiting cards).
const jobCeoListeners: ((projectId: string) => void)[] = []
export function onJobCeo(fn: (projectId: string) => void): void {
  jobCeoListeners.push(fn)
}
export function jobCeoPicked(projectId: string): void {
  for (const fn of jobCeoListeners) {
    try {
      fn(projectId)
    } catch (e) {
      console.warn(`A per-job CEO mode listener failed: ${(e as Error).message}`)
    }
  }
}

export async function setEffort(projectId: string, effort: ChatEffort): Promise<void> {
  const p = getState().projects.find(p => p.id === projectId)
  const effective = p ? resolveOrchestrator(getState().settings, p, getProviderModelGroups(), { effort }).effort : effort
  if (effective) await chats.get(projectId)?.query?.applyFlagSettings({ effortLevel: effective as ChatEffort })
  chats.get(projectId)?.codex?.setEffort(effective)
}

// How many times each project's chat has been stopped (Stop, or closed) in this app
// session: an automatic try waiting to start (safeguardRetry.ts) gives way to a stop.
const stopCounts = new Map<string, number>()
const noteStop = (projectId: string) => stopCounts.set(projectId, (stopCounts.get(projectId) ?? 0) + 1)
export const chatStops = (projectId: string): number => stopCounts.get(projectId) ?? 0

export function stopChat(projectId: string): void {
  // Any retries end with it (REPO-46); what they carried waits for the next start.
  const retried = chats.get(projectId)
  if (retried?.retryCtl) {
    const ctl = retried.retryCtl
    retried.retryCtl = undefined
    retrySettling.add(retried)
    try { ctl.end() } finally { retrySettling.delete(retried) }
    // Between tries no engine runs: it is simply stopped now.
    if (!retried.query && !retried.codex && !retried.codexStart && !retried.admitting) { sendStatus(retried, { connected: false, busy: false, busySince: undefined }); setReadiness(retried, IDLE) }
  }
  sentClosed(projectId)
  const editing = chats.get(projectId)
  if (editing) editing.editRuntime = undefined
  noteStop(projectId)
  const chat = chats.get(projectId)
  if (chat) { chat.userModel = undefined; chat.userModelKey = undefined; chat.pendingModel = undefined; chat.modelHeld = false }
  chat?.unwatchModel?.()
  if (chat) chat.unwatchModel = undefined
  if (chat) persistEngineHistory(chat)
  if (chat?.codexStart || chat?.codex) {
    persistEngineHistory(chat)
    chat.codexStart?.abort()
    chat.codexStart = undefined
    chat.codex?.close()
    chat.codex = undefined
    chat.admitting = false
    chat.inbox?.close()
    chat.inbox = null
    permissionEventOf(chat, { kind: 'stopped' })
    if (chat.status.busy) tell(turnEndListeners, projectId, 'stopped')
    sendStatus(chat, { connected: false, busy: false, busySince: undefined, compacting: false, codexContext: undefined })
    setReadiness(chat, IDLE)
    return
  }
  // Still waiting for room to start: it never starts.
  if (chat && !chat.query && chat.admitting) {
    chat.admitting = false
    chat.inbox?.close()
    chat.inbox = null
    if (chat.status.busy && !chat.web) tell(turnEndListeners, projectId, 'stopped')
    sendStatus(chat, { connected: false, busy: false, busySince: undefined })
    setReadiness(chat, IDLE)
    return
  }
  if (!chat?.query) return
  const q = chat.query
  chat.query = null
  chat.tasks?.clear() // its workers and commands end with its session (as when it ends by itself)
  chat.turnSent = []
  chat.turnNotification = undefined
  chat.safeguardPending = undefined
  chat.inbox?.close()
  chat.inbox = null
  chat.runtime?.close()
  chat.runtime = undefined
  if (!chat.web) chromeChatStopped(projectId, q)
  permissionEventOf(chat, { kind: 'stopped' })
  if (chat.status.busy && !chat.web) tell(turnEndListeners, projectId, 'stopped')
  sendStatus(chat, { connected: false, busy: false, busySince: undefined, inChatTasks: 0, ...(chat.web ? { remoteState: 'off' } : {}) })
  setReadiness(chat, IDLE)
}

// Compare an app-created runtime identity as well as account/engine. A new busy turn,
// account switch or newly opened chat never revives a finished submission.
// A request saved with no message of its own in this conversation (a card answer or a scheduled run, promptEngineer.ts):
// its reply is marked finished when the turn that reads it ends, as a typed request's is (sentReplyCore.ts attachToTurn).
export function attachRequestToTurn(projectId: string, id: string): boolean {
  const c = chats.get(projectId)
  if (!c || c.web) return false
  attachToTurn(c, id)
  return true
}
export function sentMessageBinding(projectId: string): SentBinding | undefined {
  const c = chats.get(projectId)
  if (!c || c.web) return undefined
  return { runtime: c.editRuntime ??= randomUUID(), account: c.project.chatAccount || c.project.chatProvider || accountOf(c.project), engine: c.project.chatAccount ? 'codex' : c.project.chatProvider ? 'own' : 'claude' }
}
export async function steerSentMessage(projectId: string, id: string, binding: SentBinding, text: string, images: ImageAttachment[], revisionId?: string): Promise<void> {
  const c = chats.get(projectId)
  if (!c || JSON.stringify(sentMessageBinding(projectId)) !== JSON.stringify(binding) || !c.editPending?.has(id)) throw Error('This reply has finished or its account changed. Your edit is kept.')
  requireChatModel(c)
  const content = revisedSentInput(c.editContexts?.get(id), [...imageBlocks(images), { type: 'text', text }])
  // Still waiting for admission/consumption: replace the actual queued input once.
  if (c.inbox?.replace((m) => m.uuid === id, (m) => ({ ...m, message: { ...m.message, content } }))) return
  if (c.codex) return c.codex.reviseBound(id, codexInput(content), revisionId)
  if (!c.query || !c.status.busy) throw Error('The original agent is no longer taking updates. Your edit is kept.')
  // SDK priority-next steering keeps this query and its active workers alive.
  sendMessage(c.project, text, images, { byYou: true, auto: true, revisionUpdate: true, revisionOf: id, continueWorkerModelJob: true, continueQQTask: true })
}

export function codexChatContext(projectId: string): CodexContext | undefined {
  const c = chats.get(projectId)
  return c?.codex ? c.status.codexContext : undefined
}

// Keep the guarded process, account and project. Only a new conversation is requested.
export async function freshCodexChat(projectId: string, account: string, from: string): Promise<string> {
  const chat = chats.get(projectId)
  const runtime = chat?.codex
  if (!chat || !runtime) throw new Error('The previous conversation is no longer running.')
  const current = () => {
    const p = liveProject(chat.project)
    return chat.codex === runtime && p.chatAccount === account && p.codexSessionIds?.[account] === from &&
      !chat.status.busy && !chat.status.compacting && !liveTasks(projectId).length && !pauseGate.blocked('orchestrator', projectId)
  }
  const id = await runtime.freshConversation(from, current)
  sendStatus(chat, { codexContext: undefined })
  return id
}

// Start the orchestrator again, e.g. to switch Chrome on or off: it continues
// the same conversation with the new settings.
export async function restartChat(project: Project): Promise<ChatState> {
  stopChat(project.id)
  return openChat(project, undefined, { start: true })
}

// "Restart chat" (the chat's ⋯ menu, the MCP & plugins tab; src/shared/chatRestart.ts): the same restart, so the
// session starts again with the MCP servers and plugins as they are now (orchestratorOptions re-reads them) and
// resumes the same conversation; only when nothing would be cut off, then a plain line in the chat says so.
// Workers in a session of their own keep running (forgetChat is not called: the chat and its cards stay).
export function chatRestartFacts(projectId: string): ChatRestartFacts | null {
  const c = chats.get(projectId)
  if (!c) return null
  return {
    connected: !!(c.query || c.codex),
    busy: !!c.status.busy,
    starting: !!c.admitting || (!!c.codexStart && !c.codex) || c.status.readiness?.state === 'starting',
    compacting: !!c.status.compacting,
    stopping: !!c.stopping,
    inChatTasks: c.query ? c.tasks?.size ?? 0 : 0,
    openai: !!c.codex || !!c.codexStart || !!liveProject(c.project).chatAccount,
    web: !!c.web
  }
}
export async function restartChatForAddons(project: Project): Promise<ChatState> {
  return runChatRestart({
    facts: () => chatRestartFacts(project.id),
    restart: () => restartChat(project),
    notice: (text) => { const c = chats.get(project.id); if (c) notice(c, text) }
  })
}

export function forgetChat(projectId: string): void {
  stopChat(projectId)
  const old = chats.get(projectId)
  chats.delete(projectId)
  // Its workers in a session of their own keep running (an account move keeps them): the cards they still wait
  // on go to the chat that replaces this one (openChat), so they stay on screen and their Allow still answers them.
  // With the card desk on, every helper's card that still waits goes too (an OpenAI helper's, or one whose call ended).
  const deskHelpers = old ? [...old.pending.keys()].filter((id) => deskKeeps(old.project.id, id)).map((id) => permissionAgents.get(id)!) : []
  const carried = old ? cardsToCarry(old.pending, old.items, (id) => permissionAgents.get(id), new Set([...ownSessionWorkers(old.project.id), ...deskHelpers])) : null
  if (carried) carriedCards.set(projectId, carried)
}

// ---- Idle chats let their session go (chatIdle.ts, chatIdleCore.ts; rule SAFE-20) ----

/** Every chat with a running session, as the idle rule needs it (what waits on it outside chat.ts is added there). */
export function idleChatFacts(): { projectId: string; web: boolean; running: boolean; busy: boolean; waiting: number; lastActiveAt: number }[] {
  return [...chats.values()].map((c) => ({
    projectId: c.project.id,
    web: !!c.web,
    running: !!(c.query || c.codex),
    busy: !!c.status.busy || !!c.admitting || (!!c.codexStart && !c.codex) || !!c.status.compacting || c.status.readiness?.state === 'starting' || !!c.stopping,
    waiting: c.pending.size + (c.tasks?.size ?? 0) + ownSessionWorkers(c.project.id).length,
    lastActiveAt: c.lastActiveAt ?? c.queryAt ?? 0
  }))
}

/**
 * Lets an idle chat's session go (its conversation is saved; the next message starts it again where it left off).
 * Checks again here that nothing waits on it. True: it was let go.
 */
export function closeIdleSession(projectId: string): boolean {
  const c = chats.get(projectId)
  if (!c || c.web || !(c.query || c.codex)) return false
  if (c.status.busy || c.admitting || (c.codexStart && !c.codex) || c.status.compacting || c.stopping) return false
  if (c.pending.size || c.tasks?.size || ownSessionWorkers(projectId).length) return false
  persistEngineHistory(c)
  stopChat(projectId)
  return true
}

export function runningChats(): string[] {
  return [...chats.values()].filter((c) => c.query || c.codex).map((c) => c.project.id)
}

// The orchestrator's latest finished reply (its chat item id and text), e.g. to
// see whether its turn ended by asking you something (attention.ts).
export function lastReply(projectId: string): { id: string; text: string } | null {
  const items = chats.get(projectId)?.items ?? []
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i]
    if (x.kind === 'assistant' && !x.streaming && x.text.trim()) return { id: x.id, text: x.text }
  }
  return null
}

// The orchestrator's replies since the last message sent to it (its latest turn), oldest first:
// workerResume.ts reads whether it said a handed-over job needs no fresh worker.
export function turnReplies(projectId: string): string[] {
  const items = chats.get(projectId)?.items ?? []
  const out: string[] = []
  for (let i = items.length - 1; i >= 0 && items[i].kind !== 'user'; i--) {
    const x = items[i]
    if (x.kind === 'assistant' && !x.streaming && x.text.trim()) out.unshift(x.text)
  }
  return out
}

// The orchestrator's last few replies (newest last), e.g. for the Next steps review.
export function recentReplies(projectId: string, count = 3): string[] {
  const items = chats.get(projectId)?.items ?? []
  return items
    .filter((x): x is Extract<ChatItem, { kind: 'assistant' }> => x.kind === 'assistant' && !x.streaming && !!x.text.trim())
    .slice(-count)
    .map((x) => x.text)
}

// The last few turns, yours and the orchestrator's (oldest first), e.g. as
// context for the Vibe prompt engineer (promptEngineer.ts).
export function recentTurns(projectId: string, count = 6): { role: 'user' | 'assistant'; text: string }[] {
  const items = chats.get(projectId)?.items ?? []
  return items
    .filter((x): x is Extract<ChatItem, { kind: 'user' | 'assistant' }> => (x.kind === 'user' || (x.kind === 'assistant' && !x.streaming)) && !!x.text.trim())
    .slice(-count)
    // A worker's report is named as one, never passed on as the user's words.
    .map((x) => ({ role: x.kind, text: x.kind === 'user' && x.workerReport ? workerReportContext({ ...x.workerReport, result: x.text }) : x.text }))
}

export function stopAllChats(): void {
  for (const id of chats.keys()) stopChat(id)
}

// Restart & update's fast pause (pause.ts): close a project's session (its
// orchestrator and its workers, mid-step or not; closing never marks a worker
// as stopped by you) and wait up to `ms` for it to end. False: it hadn't ended
// by then (the SDK still ends it, and the process job when Evani.App quits).
export async function closeChatAndWait(projectId: string, ms: number): Promise<boolean> {
  const chat = chats.get(projectId)
  if (!chat?.query && !chat?.codex) {
    if (chat?.admitting) stopChat(projectId) // it was still waiting for room to start
    return true
  }
  const ended = chat.ended
  stopChat(projectId)
  if (!ended) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([ended.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

// ---- For Restart & update (pause.ts) ----

// Web chats mid-reply: the update pause waits for them (pause gate refuses their next tool
// call, so each ends its turn at that boundary) instead of cutting them off.
export function webChatsBusy(): number {
  return [...chats.values()].filter((c) => c.web && c.query && c.status.busy && pauseGate.toolsBlocked(c.web.projectId)).length
}

// A project's web chats that are open: whether each is running and mid-reply ("Change path…",
// src/main/projectMove.ts: a busy one holds a move; an idle one is closed so it starts again in the new folder).
export function projectWebChats(projectId: string): { id: string; title: string; connected: boolean; busy: boolean }[] {
  return [...chats.values()]
    .filter((c) => c.web && c.web.projectId === projectId)
    .map((c) => ({ id: c.web!.id, title: c.web!.title, connected: !!c.query, busy: !!c.query && c.status.busy }))
}

// The project's folder changed ("Change path…"): its chat and web chats start in the new one from now on
// (each keeps its own copy of the project, read when it starts).
export function chatFolderChanged(projectId: string, folder: string): void {
  for (const c of chats.values()) {
    if (c.web ? c.web.projectId !== projectId : c.project.id !== projectId) continue
    c.project = c.web ? { ...c.project, path: folder } : { ...liveProject(c.project), path: folder }
  }
}

// Each open orchestrator: whether it's running and mid-reply. (Web chats aren't
// closed by a pause: webChatsBusy.)
export function chatSummaries(): { projectId: string; connected: boolean; busy: boolean; lastActiveAt?: number }[] {
  return [...chats.values()].filter((c) => !c.web).map((c) => {
    const at = c.lastActiveAt ?? c.queryAt
    return { projectId: c.project.id, connected: !!(c.query || c.codex), busy: !!(c.query || c.codex) && c.status.busy, ...(at ? { lastActiveAt: at } : {}) }
  })
}

// The background tasks (agents, by agent id, and shells) a running orchestrator
// has going right now, as Claude Code reports them (Threads may still show a
// stopped worker as working: stopping one sends no SubagentStop).
// Workers on another usage account run in a session of their own (workerAccount.ts): they count too.
export function liveTasks(projectId: string): string[] {
  const chat = chats.get(projectId)
  return [...(chat?.query ? [...(chat.tasks?.keys() ?? [])] : []), ...ownSessionWorkers(projectId)]
}

// When the project's orchestrator process running now started (null: none runs). A worker inside the orchestrator's
// session lives in that process: one that took no step since it started belonged to an earlier one, which is gone
// (Stage 5 S4: src/main/jobResume.ts processAlive).
// undefined: not known (an OpenAI orchestrator's chat, a web chat): nothing is decided from it.
export function chatSessionStartedAt(projectId: string): number | null | undefined {
  const chat = chats.get(projectId)
  if (chat?.codex || chat?.web) return undefined
  return chat?.query ? (chat.queryAt ?? 0) : null
}

// Just the worker agents among them (their task id is the agent id).
export function liveAgentTasks(projectId: string): string[] {
  const chat = chats.get(projectId)
  return [...(chat?.query ? [...(chat.tasks ?? [])].filter(([, kind]) => kind === 'agent').map(([id]) => id) : []), ...ownSessionWorkers(projectId)]
}

// ---- Stop, and removing what the stopped work did (stopWork.ts) ----

// Stop one job for good (its thread only; the orchestrator and the other jobs
// carry on). Claude Code counts it as stopped by you, so who stopped it is noted first (src/shared/stopBy.ts): 'user'
// only from your Stop (stopWork.ts); a tab's takeover or a model switched off is Evani.App's, never "You stopped it".
export async function stopAgentTask(projectId: string, agentId: string, by: StoppedBy = 'app'): Promise<void> {
  noteStopBy(agentId, by)
  if (stopOwnSessionWorker(agentId)) return
  const q = chats.get(projectId)?.query
  if (!q) return
  await Promise.race([q.stopTask(agentId).catch(() => {}), new Promise((r) => setTimeout(r, 5000))])
}

// The computer queue's Stop (computerQueue.ts): a heavy command's own task (a background command), in the project's
// session; a helper in a session of its own keeps running that command, but its slot is free either way.
setQueueTaskStopper(async (projectId, _runId, taskId) => {
  const q = chats.get(projectId)?.query
  if (!q) return false
  await Promise.race([q.stopTask(taskId).catch(() => {}), new Promise((r) => setTimeout(r, 5000))])
  return true
})

// Strict acknowledgement for a user-confirmed replacement. Timeout/errors must
// never be treated as permission to start a second agent.
export async function stopBoundAgentTask(projectId: string, agentId: string): Promise<void> {
  const c = chats.get(projectId)
  if (!c?.query || c.tasks?.get(agentId) !== 'agent') throw Error('The original worker is no longer active in this conversation.')
  const query = c.query, tasks = c.tasks
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([query.stopTask(agentId), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('The original worker did not acknowledge its stop. No replacement was started.')), 15_000) })])
    if (c.tasks === tasks) tasks.delete(agentId)
  } finally { clearTimeout(timer) }
}

// Stop: the turn and every task (threads and shell steps) end for good, as
// Burn mode's "Stop now" does. The turn ending counts as stopped by you.
export async function stopWorkNow(projectId: string): Promise<void> {
  const chat = chats.get(projectId)
  if (chat?.query && chat.status.busy) chat.stopping = true
  await pauseAllChats([projectId])
}

// Your messages in the chat, oldest first (time 0: loaded from before Evani.App started).
export function userMessages(projectId: string): { itemId: string; time: number; text: string }[] {
  const chat = chats.get(projectId)
  if (!chat) return []
  return chat.items.filter((x) => x.kind === 'user').map((x) => ({ itemId: x.id, time: x.kind === 'user' ? x.time : 0, text: x.kind === 'user' ? x.text : '' }))
}

// The chat items from `itemId` on (that message, and everything after it).
export function itemsFrom(projectId: string, itemId: string): ChatItem[] {
  const chat = chats.get(projectId)
  const at = chat ? chat.items.findIndex((x) => x.id === itemId) : -1
  return at >= 0 ? chat!.items.slice(at) : []
}

// Take the chat items from `itemId` on out of the chat. Returns them and where they were.
export function dropItemsFrom(projectId: string, itemId: string): { at: number; items: ChatItem[] } | null {
  const chat = chats.get(projectId)
  const at = chat ? chat.items.findIndex((x) => x.id === itemId) : -1
  if (!chat || at < 0) return null
  const items = chat.items.splice(at)
  for (const x of items) if (x.kind === 'permission' && chat.pending.has(x.id)) answerPermission(projectId, x.id, false)
  return { at, items }
}

// Undo: put them back where they were (before anything added since).
export function restoreItems(projectId: string, at: number, items: ChatItem[]): void {
  const chat = chats.get(projectId)
  if (!chat) return
  const have = new Set(chat.items.map((x) => x.id))
  chat.items.splice(Math.min(at, chat.items.length), 0, ...items.filter((x) => !have.has(x.id)))
}

// The orchestrator's conversation changed underneath it (a removal, or its
// Undo): it closes now, and starts from the saved conversation next time.
export function reloadConversation(projectId: string): void {
  stopChat(projectId)
}

// The step (tool_use id) behind each permission question, by item id.
const permissionSteps = new Map<string, string>()
// Who asked each permission question ('orchestrator' or a worker's agent id), by item id.
const permissionAgents = new Map<string, string>()
// The tool and input behind each permission question, by item id (for a switch to Bypass).
const permissionTools = new Map<string, { tool: string; input: unknown }>()
// The plain in-chat cards waiting (askInChat): their tool and words, for CEO mode's money check at the answer (SF4).
const plainAsks = new Map<string, { tool: string; words: string; raw?: string }>()
function notePlainAsk(id: string, ask: { tool: string; words: string; raw?: string }): void {
  plainAsks.set(id, ask)
  while (plainAsks.size > 200) {
    const first = plainAsks.keys().next().value
    if (first === undefined) break
    plainAsks.delete(first)
  }
}
// One card per step (tool_use id), and your answer to it kept a while (permissionDedupeCore.ts).
const permissionLedger = createPermissionLedger()
// A deploy step's retry key, by item id, and your recent Allows for retries (retryGrantCore.ts; memory only).
const permissionRetries = new Map<string, string>()
const retryGrants = createRetryGrants()
// The folder an edit card offers ("Allow edits in <folder>"), by item id (editGrant.ts).
const permissionOffers = new Map<string, string>()
// What the register would keep for a card's step, if the owner allows it (ask once: REPO-23, permissionRegister.ts).
const permissionGrants = new Map<string, GrantFacts>()

// "You allowed this on 13 Nov, so it went ahead with no card": steps in a row under the same grant share one line.
const registerNotes = new WeakMap<Chat, { id: string; count: number; grant: string }>()
function registerNote(chat: Chat, grant: PermissionGrant): void {
  const prev = registerNotes.get(chat)
  const same = !!prev && prev.grant === grant.id && chat.items[chat.items.length - 1]?.id === prev.id
  const count = same ? prev!.count + 1 : 1
  const id = same ? prev!.id : `notice-register-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  registerNotes.set(chat, { id, count, grant: grant.id })
  sendItem(chat, { kind: 'notice', id, text: grantUsedNote(grant.label, grant.grantedAt, count), tone: 'info' })
}

// Cards the register is settling right now with the owner's own Allow of the same step (settleCoveredCards).
const registerSettles = new Set<string>()
// A new grant: the project's other cards waiting on that same step (in any of its chats) go ahead with it.
function settleCoveredCards(projectId: string, grant: PermissionGrant): void {
  for (const [chatId, c] of sameProjectChats(projectId)) {
    if (c.web) continue
    for (const other of [...c.pending.keys()]) {
      const facts = permissionGrants.get(other)
      if (!facts || !grantCovers(projectId, facts)) continue
      registerSettles.add(other) // the owner's own Allow of this very step: it counts for an ask-first job's card too (SAFE-29)
      answerPermission(chatId, other, true, undefined, 'app')
      registerSettles.delete(other)
      notice(c, grantUsedNote(grant.label, grant.grantedAt))
    }
  }
}
// A key card (src/shared/keyFolderKeys.ts), by item id: what it asks about, and the keys "Use it freely" keeps for this project.
const permissionKeys = new Map<string, { kind: 'read' | 'broad' | 'write'; grantable: boolean; keys: KeyRef[] }>()
// key_get's cards, by item id: only the owner's own click answers them, in every mode (CEO mode never does).
const ownerClickCards = new Set<string>()
// Which of a key card's yes buttons was picked ("freely" or "once"), while its answer goes through.
const keyCardsAnswered = new Map<string, KeyChoice>()
// A choice card (askChoiceInChat), by item id: whether only your own click may allow it, whether it has
// the third button, and the answer and who made it while it goes through.
interface ChoiceCard {
  userOnly: boolean
  threeWay: boolean
  choice?: KeyChoice
  by?: 'user' | 'app'
  toolScope?: ChoiceCardAsk['toolScope']
  grantedScope?: ToolGrantScope
  saving?: boolean
}
const choiceCards = new Map<string, ChoiceCard>()

// The thread asking, as its card says it ("Orchestrator", or the worker's task).
function threadName(projectId: string, agentId: string): string {
  if (agentId === 'orchestrator') return 'Orchestrator'
  return getActivity(projectId).runs.find((r) => r.id === agentId)?.task || helperSessionName(projectId, agentId) || 'A worker'
}

// Decline every permission question still waiting for your answer (in
// `projectIds` only, if given; only `agentId`'s, if given), with `message` as
// the reason. Returns the steps (tool_use ids) they were for.
export function releasePermissions(message: string, projectIds?: string[], agentId?: string): string[] {
  const steps: string[] = []
  for (const chat of chats.values()) {
    if (projectIds && !projectIds.includes(chat.project.id)) continue
    for (const [itemId, resolve] of [...chat.pending]) {
      if (agentId && permissionAgents.get(itemId) !== agentId) continue
      const step = permissionSteps.get(itemId)
      if (step) steps.push(step)
      chat.pending.delete(itemId)
      resolve(false, message)
      // Declined by Evani.App (a pause or a stop), not by you: asked again later, it gets a fresh card.
      permissionLedger.closed(itemId, { allow: false, message }, false)
      detachedCards.delete(itemId)
      jobBook.dropped(itemId)
      const item = chat.items.find((x) => x.id === itemId)
      if (item?.kind === 'permission') sendItem(chat, { ...item, decided: 'deny' })
      permissionEventOf(chat, { kind: 'settled', itemId })
    }
  }
  // ...and the Artifact tool's Publish questions (publishGate.ts), which wait the same way.
  for (const release of extraReleasers) steps.push(...release(projectIds, agentId))
  return steps
}

// Other things that wait on you the way a permission question does (the Artifact tool's Publish card):
// they are refused by the same pauses and stops. Returns the steps (tool_use ids) they were for.
const extraReleasers: ((projectIds?: string[], agentId?: string) => string[])[] = []
export function onReleasePermissions(release: (projectIds?: string[], agentId?: string) => string[]): void {
  extraReleasers.push(release)
}

// Permission questions asked and settled, for the "needs you" items (attention.ts).
//   asked    a new question is waiting for Allow / Don't allow
//   settled  answered, declined for a pause, or the turn was stopped
//   stopped  the orchestrator stopped: none of its questions are waiting any more
export type PermissionEvent =
  | { kind: 'asked'; itemId: string; agentId: string; label: string; detail: string; step: SafetyStep; options?: string[]; suggest?: PermissionSuggestion; desk?: { job: string; action: string; outward: Outward | null }; ownerOnly?: true; ownerClick?: true; spendStep?: true; pushStep?: true; ownerStep?: 'send' | 'signin' | 'delete' | 'hold' | 'outside'; keyKind?: 'read' | 'broad' | 'write'; keyNames?: string[]; ceoTool?: string }
  | { kind: 'settled'; itemId: string }
  | { kind: 'stopped' }
const permissionListeners: ((projectId: string, event: PermissionEvent) => void)[] = []
export function onPermissionEvent(listener: (projectId: string, event: PermissionEvent) => void): void {
  permissionListeners.push(listener)
}
function permissionEvent(projectId: string, event: PermissionEvent): void {
  for (const listener of permissionListeners) {
    try {
      listener(projectId, event)
    } catch {
      // A listener's problem mustn't break the chat.
    }
  }
}
// Orchestrators only: a web chat's questions are answered in its own chat (or on claude.ai).
function permissionEventOf(chat: Chat, event: PermissionEvent): void {
  if (!chat.web) permissionEvent(chat.project.id, event)
}

// Stop work now (in `projectIds` only, if given). Each step gives up after a
// few seconds.
//   default     Burn mode's "Stop now": interrupt every orchestrator's turn and
//               stop all its tasks (workers and shells), as if you had.
//   keepAgents  A pause (Restart & update, Pause all and quit, the usage
//               pause): never stop a worker, or Claude Code marks it as stopped
//               by you and refuses to resume it (pausedWorkersCore.ts). Only
//               the shell steps still running are cut off, and a turn is
//               interrupted only once its workers have ended.
export async function pauseAllChats(projectIds?: string[], options: { keepAgents?: boolean } = {}): Promise<void> {
  const withTimeout = (p: Promise<unknown>) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 5000))])
  await Promise.all(
    [...chats.values()].map(async (chat) => {
      if (chat.codex && (!projectIds || projectIds.includes(chat.project.id))) { await withTimeout(chat.codex.pause()); return }
      const q = chat.query
      if (!q || (projectIds && !projectIds.includes(chat.project.id))) return
      const plan = stopPlan({ busy: chat.status.busy, tasks: chat.tasks ?? [], keepAgents: !!options.keepAgents })
      if (plan.interrupt) await withTimeout(q.interrupt())
      await Promise.all(plan.stop.map((taskId) => withTimeout(q.stopTask(taskId))))
    })
  )
  // Workers in a session of their own (another usage account) stop with the rest; a pause
  // leaves them be, as it does the orchestrator's own workers.
  if (!options.keepAgents) stopOwnSessionWorkers(projectIds)
}

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/chat-perf-live.mjs ----
// It never runs in the real app: headless instances have no Claude (see health.ts).
const perfHooks = new Map<string, unknown>()
// Each test chat's permission check (start() keeps it in headless test instances), the made-up workers holding
// one, and their steps' answers (scripts/dead-allow-ui-check.mjs).
const testAsks = new WeakMap<Chat, CanUseTool>()
const testWorkers = new Map<string, CanUseTool>()
const testAnswers: { toolUseID: string; behavior: string }[] = []
let testAskCount = 0
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckChatTest = {
    syntheticSession(projectId: string, model: string, query: Query, workerModels: Record<string, string> = {}) {
      const chat = chats.get(projectId)!
      chat.query = query
      chat.inbox ??= new Inbox()
      chat.status.model = model
      chat.status.connected = true
      chat.workerModels = workerModels
      watchChatModels(chat)
      return { hook: (input: any) => modelTurnAnswer(chat, input), busy: (busy: boolean) => sendStatus(chat, { busy }) }
    },
    // Every message of the project's transcript, `copies` times over with fresh
    // ids, added as if a long session had run live (each one sent like a live item).
    async loadAll(projectId: string, copies = 1): Promise<number> {
      const chat = chats.get(projectId)
      if (!chat?.project.sessionId) throw new Error('chat not open')
      const messages = await getSessionMessages(chat.project.sessionId, { dir: chat.project.path, ...historyOptions(accountOf(chat.project), chat.project.path) })
      for (let k = 0; k < copies; k++) {
        const tag = (s: unknown) => (typeof s === 'string' && k ? `${s}~${k}` : s)
        for (const m of messages) {
          if (m.parent_tool_use_id || m.parent_agent_id || m.type === 'system') continue
          const message = structuredClone(m.message) as any
          if (message && typeof message === 'object') {
            message.id = tag(message.id)
            if (Array.isArray(message.content))
              for (const b of message.content) {
                if (b.type === 'tool_use') b.id = tag(b.id)
                if (b.type === 'tool_result') b.tool_use_id = tag(b.tool_use_id)
              }
          }
          applyMessage(chat, m.type, message, String(tag(m.uuid)), 0, true)
        }
      }
      for (const item of chat.items) if (item.kind === 'tool' && !item.done) item.done = true
      return chat.items.length
    },
    // A reply typed live, `tokens` deltas `everyMs` apart, while the chat shows "Working".
    async stream(projectId: string, tokens = 100, everyMs = 30): Promise<void> {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      sendStatus(chat, { busy: true, busySince: Date.now() })
      const id = `perf-stream-${Date.now()}:0`
      let text = ''
      for (let i = 0; i < tokens; i++) {
        text += i % 12 === 11 ? ' **word** and `code`.\n\n' : ' word'
        sendItem(chat, { kind: 'assistant', id, text, streaming: true })
        await new Promise((r) => setTimeout(r, everyMs))
      }
      sendItem(chat, { kind: 'assistant', id, text })
      sendStatus(chat, { busy: false, busySince: undefined })
    },
    // `n` notices, one after another (new items arriving).
    notices(projectId: string, n: number): void {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      for (let i = 0; i < n; i++) notice(chat, `Test notice ${i + 1} of ${n}`)
    },
    // A scripted orchestrator turn: its reply (and any tool calls), then a successful end,
    // as if Claude had sent them (scripts/needsyou-ui-check.mjs).
    turn(projectId: string, text: string, tools: { id: string; name: string; input: unknown }[] = []): void {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      const id = `test-turn-${Date.now()}`
      const content = [...tools.map((t) => ({ type: 'tool_use', ...t })), { type: 'text', text }]
      handleSdkMessage(chat, { type: 'assistant', message: { id, role: 'assistant', content }, uuid: id, parent_tool_use_id: null } as unknown as SDKMessage)
      handleSdkMessage(chat, { type: 'result', subtype: 'success', is_error: false, result: text, uuid: `${id}-r` } as unknown as SDKMessage)
    },
    // A turn that ends with an API error, as Claude Code reports one: its error
    // message, then the failed result (scripts/safeguard-ui-check.mjs).
    apiError(projectId: string, text: string, code = 'invalid_request'): void {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      const id = `test-error-${Date.now()}`
      sendStatus(chat, { busy: true, busySince: Date.now() })
      handleSdkMessage(chat, { type: 'assistant', message: { id, role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] }, uuid: id, error: code, parent_tool_use_id: null } as unknown as SDKMessage)
      handleSdkMessage(chat, { type: 'result', subtype: 'success', is_error: true, result: text, uuid: `${id}-r` } as unknown as SDKMessage)
    },
    // A turn that's running until the next turn() ends it (scripts/acctauto-ui-check.mjs).
    begin(projectId: string): void {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      sendStatus(chat, { busy: true, busySince: Date.now() })
    },
    count: (projectId: string) => chats.get(projectId)?.items.length ?? 0,
    // A worker in a session of its own (workerAccount.ts runWorker), for scripts/dead-allow-ui-check.mjs: it keeps
    // the permission check its project's chat has when it starts (runWorkerTool hands it over: asWorkerAsking),
    // and counts as running (ownSessionWorkers.ts). False when the chat has no check yet.
    launchWorker(projectId: string, runId: string): boolean {
      const chat = chats.get(projectId)
      const ask = chat && testAsks.get(chat)
      if (!ask) return false
      addOwnSessionWorker(runId, projectId, () => {})
      testWorkers.set(runId, ask)
      return true
    },
    // A step of that worker asking, as Claude Code asks (its own tool_use id, returned); its answer goes to workerAnswers().
    workerAsk(runId: string, tool: string, input: Record<string, unknown>): string {
      const ask = testWorkers.get(runId)
      if (!ask) throw new Error('no such worker')
      const toolUseID = `toolu_test_${++testAskCount}`
      void ask(tool, input, { signal: new AbortController().signal, agentID: runId, toolUseID } as Parameters<CanUseTool>[2]).then((r) => testAnswers.push({ toolUseID, behavior: r?.behavior ?? 'none' }))
      return toolUseID
    },
    workerAnswers: () => testAnswers.slice(),
    // The project's chat replaced while its workers keep running, as an account move replaces it
    // (accounts.ts switchProjectAccount: forgetChat, then openChat).
    async replaceChat(projectId: string): Promise<boolean> {
      const before = chats.get(projectId)
      if (!before) return false
      forgetChat(projectId)
      await openChat(liveProject(before.project))
      const after = chats.get(projectId)
      return !!after && after !== before
    },
    earlier: (projectId: string) => !!chats.get(projectId)?.status.earlier,
    // A message as Claude Code would send it (stream deltas, a worker's own messages...),
    // handled exactly like a live one (scripts/perf-load-check.mjs).
    sdk(projectId: string, m: unknown): void {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      handleSdkMessage(chat, m as SDKMessage)
    },
    // A hook event, run through every hook the orchestrator registers for it, in
    // order, as Claude Code would call them (scripts/perf-load-check.mjs).
    async hook(projectId: string, input: Record<string, unknown>): Promise<unknown[]> {
      const chat = chats.get(projectId)
      if (!chat) throw new Error('chat not open')
      const hooks = (perfHooks.get(projectId) ?? perfHooks.set(projectId, orchestratorOptions(chat.project, async () => ({ behavior: 'deny', message: 'test' })).hooks ?? {}).get(projectId))!
      const tool = String(input.tool_name ?? '')
      const out: unknown[] = []
      for (const m of (hooks as Record<string, { matcher?: string; hooks: ((i: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>)[] }[]>)[String(input.hook_event_name)] ?? []) {
        if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test(tool)) continue
        for (const h of m.hooks) out.push(await h(input, input.tool_use_id as string | undefined, { signal: new AbortController().signal }))
      }
      return out
    }
  }
}

// When the orchestrator's current reply started (unset: it isn't replying).
export function busySince(projectId: string): number | undefined {
  const chat = chats.get(projectId)
  return chat?.status.busy ? chat.status.busySince : undefined
}
