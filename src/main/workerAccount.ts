// Workers on a usage account of their own (src/shared/workerAccount.ts decides which).
//
// A worker on its orchestrator's account runs inside the orchestrator's session, as
// always. One you put on another account can't (one Claude Code process, one sign-in):
//   1. its Agent call is refused, with a note to use run_worker_on_account instead
//      (the guard below; activity.ts then doesn't wait for it to start)
//   2. run_worker_on_account starts it in a session of its own, built from the
//      orchestrator's own options for that account (workerAccountCore.ts ownSessionOptions):
//      only that account's sign-in folder, every guard, its hooks heard as that worker
//   3. it shows in Threads as the orchestrator's other workers do, and Stop stops it
//   4. when it ends, its report goes to the orchestrator as a <worker-report> message.
// The choice itself: the worker's account control in Threads (worker:setAccount), kept on
// its runs (AgentRun.accountChoice with user provenance), or confirmed job metadata.
//
// An OpenAI account works the same way, but the worker runs as a Codex agent: OpenAI's
// Codex CLI (`codex exec --json`) in the project folder, on that account's own sign-in,
// with the model always passed explicitly: any model the account's Codex offers, Astra by
// default (codexRunCore.ts). Its steps show on its Threads row; Stop ends it; its report comes back
// as the same <worker-report> message.

import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { accountEntries, accountOption, aiAccounts } from '../shared/aiAccounts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AgentRun, AppState, Project, ImageAttachment } from '../shared/types'
import { formReportOf } from '../shared/reportForm'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { REPORT_LIMIT } from '../shared/workerReportFrame'
import type { CodexModel } from '../shared/providers'
import { codexWorkerModels } from '../shared/providers'
import { isClaudeKeyAccount } from '../shared/claudeKeys'
import { openAiUnusable, workerModelProblem, workerSettingFor } from '../shared/projectAccounts'
import * as chat from './chat'
import { confirmWorkerDelegation, endRuns, getActivity, handleHook, keepParentMark, updateExternalRun, setAgentCallRefused, setBindingLog, setWorkerModelSource, setRouteNote, setRunAccountChoice, startOwnSessionRun } from './activity'
import { bindingOn, liveCopyFor, startContext, startDrives, startLineFor, startQQ, tabStartContext, unresolvedJobRefusal, type StartContext } from './startBinding'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { TAB_CONTINUES_WHY } from '../shared/tabParent'
import { fileDigest, fileCopyFor, requiredFileCopy } from './fileDeskEntry'
import { evaniMapStartNote } from './evaniMapTool'
import { lessonStartNote, lessonsAtEnd } from './lessonMemory'
import { liveCopyText, namedIn } from '../shared/startPacket'
import { gamePolicyCodexEvent, gamePolicyCompletion, gamePolicyNote } from './gameEnginePolicyRuntime'
import { accountOf, configDirFor, defaultConfigDir, copySession } from './accountDirs'
import { listAccounts } from './accounts'
import { accountName as procAccountName, ownSession } from './procOwner'
import { attachCodex, helperHost, hostClaude, hostCodex, hostableClaude, isHosted, takeUnavailableNotice, type HostedCodex } from './helperHost'
import type { HostConnection, HostedRecord } from './helperHostClientCore'
import { lastUsage, noteRateLimitEvent } from './usage'
import { findProject, getState, updateState } from './store'
import { pauseState } from './pauseControl'
import { addOwnSessionWorker, removeOwnSessionWorker, stopOwnSessionWorker } from './ownSessionWorkers'
import { helperBudget, registerHelperBudget } from './helperBudget'
import { isShredding, refuseIfShredding, shredRefusal } from './shredGate'
import { stoppedByFor } from '../shared/stopBy'
import { heldByStop } from '../shared/stopHold'
import { ownSessionOptionsFor, setWorkerAccountHandlers, type OwnSessionOptionsFor, type RunWorkerArgs } from './workerAccountTool'
import { askFirstCarriedBy, askFirstRun } from './askFirstRuns'
import { jobPermissionMark } from './jobPermissionRuns'
import { stricterMark } from '../shared/jobPermission'
import { chainDrives } from './gateChain'
import { startForRedirect } from './gateChainCore'
import { RUN_WORKER_TOOL_FULL_NAME, ownSessionOptions, redirectReason, workerReportMessage } from './workerAccountCore'
import { REPAIR_TOOL_FULL_NAMES } from './threadRepairCore'
import { PAUSED_THREAD_RETRY_MS, threadStartHold } from './threadPauseGate'
import { UNSTICK_TOOL_FULL_NAMES } from './orchestratorUnstickCore'
import { MAX_ORPHAN_RESUMES, ORPHAN_RESUME_NOTE, WorkerWait, driveOwnSession, openPrompt, resumeOrphan } from './workerWaitCore'
import { BgProbe, PROBE_EVERY_MS, SessionLife, remedyNote, type LifeSign } from './sessionLifeCore'
import { noteStallStep, registerLife, unregisterLife } from './sessionLife'
import { registerStopPush, unregisterStopPush } from './runStopNotices'
import { waitingInbox } from './waitingInbox'
import { forgetCommand, sampleCommands } from './bgProbe'
import { pauseGate } from './pauseGateCore'
import { gateCode, toolGate } from './toolGate'
import { accountName, claudeFromOpenAiChatLine, claudeHomeOf, claudeWorkerFromOpenAiChat, decideWorkerStart, fallbackNotice, outsideBundleNotice, ownerChoseAccount, readAccountChoice, readStartLine, unknownAccountNotice, type OwnerAccountBy, type WorkerAccountOption, type WorkerStartDecision } from '../shared/workerAccount'
import { bypassHookAnswer } from '../shared/bypass'
import { groupThreads, linkFor } from '../shared/threadChain'
import { carryTargets, secondStartRefusal } from '../shared/carriedOn'
import { maxWorkerOff, policyRoster, rosterFor, tabHelperTypes, workerPolicyOf, workerByName, workerRunOf, type TabHelperType } from '../shared/workers'
import { modelIdentity } from '../../platform/protocol/commons'
import { isAssistant } from '../shared/assistant'
import type { ChildProcess } from 'node:child_process'
import { noteOwnSessionStep } from './activity'
import { runGeminiWorker } from './geminiWorker'
import { createImageCapture } from './generatedImagesCore'
import { imageFailureText } from '../shared/generatedImages'
import { timeCodexEvent, timeRunEngine, timeWorkerMessage } from './timeSplit'
import { queueSdkMessage } from './computerQueue'
import { promptStageCodexEvent, promptStagesRuntime } from './promptStagesBridge'
import { ownedSpawn } from './procOwner'
import { killTree } from './killTree'
import { codexAccountCandidates, codexModelsFor, getProviderCredential, listProviderAccounts, readCodexUsage, noteCodexCapacityFailure } from './providerAccounts'
import { CODEX_CREDITS_WORDS, codexCapacity, codexCapacityFailure, codexRoomAgainAt } from '../shared/codexUsage'
import { codexEffort, codexExecArgs, newCodexRunState, pickCodexModel, runCodexExec, type CodexRunResult } from './codexRunCore'
import { runCodexHelper, type CodexHelperResult, type CodexHelperRun } from './codexHelperRuntimeCore'
import { CODEX_CHAT_CLI_VERSIONS } from './codexChatRuntimeCore'
import { observeRuntime } from './workerMonitorCore'
import { codexRuntimeMode, tripCodexRuntime } from './codexRuntimeMode'
import { addCodexRuntimeHelper, codexGateWhy, codexPauseRefused, noteCodexRuntimeShadow, onCodexRuntime, removeCodexRuntimeHelper } from './codexHelperLive'
import { queueEngineResume } from './jobResumeHook'
import { resumeOn } from './jobResumeMode'
import { codexWorkerDesk } from './codexWorkerDesk'
import { codexWorkerModelsLine } from '../shared/codexWorkerChoices'
import { tabModelChoices, type TabModelChoice } from '../shared/tabModelChoices'
import { codexThreadFor, findCodexRollout, parseRolloutName, rememberCodexThread } from './codexTranscriptCore'
import { DeliveryRefused, type ThreadAttempt } from './threadReceiptCore'
import { FRESH_HELPER_WHY, acknowledgeDirectThread, finishDirectThread } from './threadDirectCore'
import { tabAgentBackground, tabAgentMessage } from './tabAgentSink'
import { CODEX_GUARD_MIN_VERSION, codexUntrustArgs, versionAtLeast } from './codexGuardCore'
import { codexVersion, prepareCodexHome, setUpCodexGuard, prepareCodexTemp } from './codexGuard'
import { codexDeviceTools } from './deviceMcpHttp'
import { codexStdioServerConfig, setHelperStartAnswer, sharedToolDesk } from './deviceMcpHttpCore'
import { confirmCodexMcp, prepareCodexProjectMcp } from './codexProjectMcp'
import { sharedProjectMcp } from './mcpShared'
import { xShareMcpServers } from './xShare'
import { codexBrief, codexCoreRulesText, codexReleaseBash, codexRuleSession, workerVibedeckTools } from './codexSharedTools'
import { launchPadTokenOf } from '../shared/launchPad'
import { launchPadReleaseGrantState } from './launchPadGrant'
// Stage 6 T7: the start packet (startPacketMain.ts), its switch, and the project's key names and variables.
import { sealPacket } from './startPacketMain'
import { packetOn, startPacketMode } from './startPacketMode'
import { projectKeyEnv, projectKeyNames } from './keyVault'
import type { Effort } from '../shared/types'
import type { ModelFallback } from '../shared/modelFallback'
import { accountModeOf, claudeStartRefusal, labelOf, usable } from '../shared/accountPolicy'
import { briefSize, chooseWorkerRoute, routeWindows, type RouteAccount, type WorkerRoute } from '../shared/workerRoute'
import { RouteBook, routeForCall, routeRedirect } from './workerRouteCore'
import { estimateRun } from '../shared/workerEstimate'
import { accountModelToggles, currentToggles, modelAllowed, requireModelAllowed } from '../shared/modelToggles'
import { raisedNotice, raisedReason, requestRefOf, rootCauseDesk } from './rootCauseCore'
import { confirmedCodexChoice, userWorkerAccount, userWorkerModel } from '../shared/modelDefaults'
import { chosenModelNoRoom, chosenWorkerRefusal, ownerChosenWorker, startedOnLine, workerModelId } from '../shared/chosenWorker'
import { chosenByUser } from '../shared/rightSize'
import { accountCandidates } from './accountCandidates'
import { usagePauses } from './usagePauseControl'
import { usageReference } from './nextsteps'
import { providerSessionFor, providerViews, type ProviderSession } from './modelProviderTool'
import { cloudWorkerChoice } from '../shared/cloudWorkerChoice'
import { callerOf, currentCaller, paidGate, withCaller } from './modelUseCaller'
import { approvalRequiredText } from './modelUseCore'
import { cloudModelAccountViews } from '../shared/cloudModelAccounts'
import { savePictures } from './messagePictures'
import { applyProviderOptions, isModelProviderId, providerModelFor, providerUnusable, providerCapabilities } from '../shared/modelProviders'
import { openAiAccountKind, providerAccountKind } from '../shared/tabAbilities'
import { providerUseGate } from './localGenerators'
import { watchModelRun, modelOffReason } from './modelRunGuard'
import type { EditAssignment } from '../shared/sentMessageEdits'
import type { SentRecord } from './sentMessageEditsCore'
import { takeSentWorkerUpdate, clearSentWorkerUpdate } from './sentMessageBridge'
import { tmsLaunchPrompt } from '../shared/tmsSkill'
import { egmLaunchPrompt } from '../shared/egm'
import { workflowDispatchBrief } from './workflowTool'
import { requestBrief, submissionImagesForJob, submittedRequestForJob, launchBindingRefusal, ownJobFor, recoveredLaunchRequest, taskContinuation } from './completionRequestBridge'
import { duplicateLaunch, duplicateLaunchText } from './completionRequestCore'
import { continuationRefusal, finishedEarlierNote } from './startRefusalsCore'
import { expandHookInput, expandStartInput } from './carryOnRef'
import { parseCarryOnRef } from '../shared/carryOnRef'
import { taskNeedsImages, workerStartImages } from './workerImagesCore'
import { taskNeeds, type Candidate, type Capabilities } from '../shared/capabilities'
// Stage 6 T11: the start check's records read the conformance records as tools.conformanceGate says (conformanceRouting.ts).
import { routedCapabilities as capabilitiesOf } from './conformanceRouting'
import { setEnginesInUseFinder } from './conformanceEngines'
import type { Engine } from '../shared/capabilities'
import { sizedHas, type ToolDef } from '../shared/toolSizing'
import { servedTools } from '../shared/toolRegistry'
import { askOrchestratorFor, capabilityTimeline, handOffCallerOf, setCapabilitySources, setHandOffDesk, startCheck } from './capabilityStart'
import { claudeLabel, providerRecord, runRecord } from './capabilitySessions'
import { capabilityMode } from './capabilityMode'
import { chromeEnabled } from './chrome'
import { orchestratorExecutionDenial } from './orchestratorExecutionCore'
import { evaniCloudConnections } from './evaniCloudConnection'
import { evaniDailyStop } from './evaniDailyCredits'
import { askRequests, pendingAsks, raiseAttention } from './askUserControl'
import { answeredByOwner, consentRefusal, isOpenAiModelId, namedOpenAiAccount, openAiStartConsent, workerOpenAiCard, workerOpenAiKey, type ConsentBy } from './openAiWorkerConsentCore'
import { openAiCreditsCheck } from './workerSpendGate'
import { paidKeyRefusal, workerSpendRoute } from '../shared/workerSpend'
import { ClaudeCheckpoint, workerPlacementId as placementIdOf, type ClaudeJob } from '../shared/claudePlacement'
import { claudeDecisionLimits } from '../shared/claudeUsage'
import { mcpNeededBy } from './mcpSignInHook'
import { placeClaude, placementJob, placementStarted, placementEnded, placementRefused, placementCheckpoint, refreshClaudePlacement, runningClaudeMustLeave, explainClaudeHold, claudeReadings, claudeFitContext, claudeHoldRetryMs } from './claudePlacement'
import { claudeFallbackFor } from './modelFallbackNow'
import { heldLaunchKey, heldPlacementOf } from './bundleFallbackCore'
import { limitTextWithReset } from '../shared/limitHit'
import { bundleLine, firstBundleReset, usageWaitText } from '../shared/claudeBundle'
import { movingNow, transferAtTurnEnd, transferHoldText, transferPrompt, transferRefusal } from './limitTransferCore'
import { withTopicLine } from '../shared/threadTopics'
// Stage 6 T8: the one start tool (oneStartCore.ts) and its switch (oneStartMode.ts).
import { ONE_START_TOOL_FULL_NAME } from './workerAccountCore'
import { oneStartMode, oneStartOn } from './oneStartMode'
import { ONE_START_STARTED_FOR_YOU, ONLY_ORCHESTRATOR_STARTS, deadCopyLine, notAWorkerText, startDifference, type StartFacts } from './oneStartCore'
import { noteStartDifference } from '../shared/toolsShadow'
import { AGENT_STARTED_FOR_YOU } from './gateChainCore'
import { researchPicksRefusal } from './researchResolveTool'
import { RESEARCHER } from '../shared/research'

const log = (line: string) => console.log(`[worker account] ${line}`)
// One chat notice per piece of news: the Agent call's guard and activity.ts decide the same call at the same moment.
const noticed = new Map<string, number>()
function noticeOnce(projectId: string, words: string): void {
  const key = `${projectId}
${words}`, now = Date.now()
  for (const [k, at] of noticed) if (now - at > 60_000) noticed.delete(k)
  if (noticed.has(key)) return
  noticed.set(key, now)
  chat.postNotice(projectId, words)
}

// The Claude bundle's placement at a start (claudePlacement.ts). Tests only replace it (setClaudeSlotsForTests): a stand-in
// world has no signed-in account, and the real refresh would run Claude Code to check one.
// `problem`: why the account can't take a Claude worker now (its usage, its sign-in), or undefined.
interface ClaudeSlots { refresh: () => Promise<void>; place: typeof placeClaude; problem: (account: string, model?: string) => string | undefined; fallback?: (model: string | undefined, task?: string, effort?: string) => ModelFallback | undefined }
const REAL_SLOTS: ClaudeSlots = { refresh: refreshClaudePlacement, place: placeClaude, problem: (account, model) => claudeWorkerProblem(account, model), fallback: claudeFallbackFor }
let claudeSlots: ClaudeSlots = REAL_SLOTS
export function setClaudeSlotsForTests(fake: ClaudeSlots | null): void {
  claudeSlots = fake ?? REAL_SLOTS
}

// A start tool by either of its names: run_worker_on_account, or run_worker (Stage 6 T8's one start tool).
const isStartTool = (name: unknown): boolean => name === RUN_WORKER_TOOL_FULL_NAME || name === ONE_START_TOOL_FULL_NAME
const LAUNCH_TOOLS: readonly string[] = ['Agent', 'Task', RUN_WORKER_TOOL_FULL_NAME, ONE_START_TOOL_FULL_NAME]

// A report longer than the message carries (src/shared/workerReportFrame.ts REPORT_LIMIT) is saved
// whole, like Claude Code's task output files, so the orchestrator can read the rest.
function keepFullReport(runId: string, report: string): string | null {
  if (report.trim().length <= REPORT_LIMIT) return null
  try {
    const dir = path.join(os.tmpdir(), 'evani-worker-reports')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${runId.replace(/[^A-Za-z0-9_-]/g, '_')}.md`)
    fs.writeFileSync(file, report, 'utf8')
    return file
  } catch (e) {
    log(`couldn't save ${runId}'s full report: ${(e as Error).message}`)
    return null
  }
}

// The job a helper's report carries to its orchestrator (the S3 readiness fix, 2026-10-30): the turn it opens continues
// that helper's own job, as a direct thread's report already does (threadDirect.ts), so a helper the orchestrator starts
// next is attached to that job's request (WORKERS-011: else the thread's request). Before, the report carried none: with
// no task active (an earlier notice of Evani.App's had cleared it), the next start was "not attached to a request" and
// was refused unless its description reused the request's own words. A job token the project no longer knows changes
// nothing (workerModelJobs.ts enterWorkerModelJob).
function reportJob(projectId: string, runId: string): { workerModelJob?: string } {
  const job = getActivity(projectId).runs.find((r) => r.id === runId)?.workerModelJob
  return job ? { workerModelJob: job } : {}
}

// A helper that handed over (and wasn't stopped and didn't fail) sends no report: its hand-over notice says it all.
function handedOverOnly(projectId: string, runId: string, stopped: boolean, failed: string | undefined): boolean {
  return !stopped && !failed && !!getActivity(projectId).runs.find((r) => r.id === runId)?.handedOver
}

// The report its orchestrator gets, whole (or cut with the saved file named).
function reportFor(o: { projectId?: string; runId: string; worker: string; task: string; accountLabel: string; report: string; failed?: string; stopped: boolean }): string {
  // Stage 6 T10: a report that came as the one form (submit_report) is the orchestrator's copy, rendered, whatever its last words were.
  const form = o.projectId ? formReportOf(getActivity(o.projectId).runs.find((r) => r.id === o.runId)) : undefined
  const report = o.stopped ? '' : (form?.text ?? o.report)
  return workerReportMessage({ runId: o.runId, worker: o.worker, task: o.task, accountLabel: o.accountLabel, report, failed: o.stopped ? undefined : o.failed, stopped: o.stopped, fullReportPath: keepFullReport(o.runId, report) })
}

// Every account, as the decision needs it (no status refresh: the last one known). The
// OpenAI accounts come after the Claude ones: only a manual choice ever puts a worker there.
// The remote MCP servers a worker's brief names (TOOL-37): placement keeps it to accounts where they are signed in.
function mcpNeedOf(projectId: string, prompt: string | null | undefined): { mcpNeed?: string[] } {
  const need = mcpNeededBy(projectId, prompt)
  return need.length ? { mcpNeed: need } : {}
}

function accountOptions(): WorkerAccountOption[] {
  let claude: WorkerAccountOption[]
  try {
    claude = listAccounts(false).map((a) => ({ id: a.id, label: a.label, status: a.status, isDefault: a.isDefault, ...(a.email ? { email: a.email } : {}) }))
  } catch {
    claude = [{ id: 'default', isDefault: true }]
  }
  // Each tagged with its provider, so "Claude 2" only ever names a Claude account.
  return [...accountEntries(claude, openAiOptions()).map((entry) => ({ ...entry.account, provider: entry.provider })), ...providerOptions().map((o) => ({ ...o, provider: 'own' }))]
}

// Your own model providers (src/shared/modelProviders.ts): only a manual choice puts a worker there.
// A chat-only model (no tool calls) counts as signed out: nothing starts there.
function providerOptions(): WorkerAccountOption[] {
  const views = providerViews()
  return [...views, ...cloudModelAccountViews(views).filter(v => v.cloudParentId)].map((v) => ({ id: v.id, label: v.name, status: v.chatOnly ? 'signed-out' : 'signed-in' }))
}

const OPENAI_STATUS: Record<string, string> = { connected: 'signed-in', 'signing-in': 'signing-in', checking: 'checking', 'signed-out': 'signed-out', 'bad-key': 'signed-out' }

function openAiOptions(): WorkerAccountOption[] {
  try {
    return aiAccounts([], listProviderAccounts()).map(accountOption)
  } catch {
    return []
  }
}

const isOpenAiAccount = (id: string): boolean => openAiOptions().some((a) => a.id === id)

// The Claude accounts that use an API key (pay per use).
function claudeKeyAccountIds(): string[] {
  try {
    return listAccounts(false).filter((a) => isClaudeKeyAccount(a)).map((a) => a.id)
  } catch {
    return []
  }
}

// The last check before a Claude worker starts or resumes, on the account placement chose. It reads the bundle
// as placement does (claudePlacement.ts claudeReadings: a recent usage reading proves a sign-in whose check
// hasn't answered) and refuses only what Claude itself would (accountPolicy.ts claudeStartRefusal). A pending
// sign-in check or usage that can't be re-read just now never refuses here: on 2026-11-07 that turned every
// start into "Account #1 Claude's usage is unavailable", on each account, and the owner was asked to switch.
function claudeWorkerProblem(account: string, model?: string): string | undefined {
  if (isOpenAiAccount(account) || isModelProviderId(account)) return undefined
  const c = claudeReadings().find((a) => a.id === account) ?? accountCandidates().find((a) => a.id === account)
  if (!c) return 'The selected Claude account is no longer available.'
  return claudeStartRefusal({ ...c, paused: c.paused || usagePauses().some((p) => p.account === account && p.phase !== 'resuming') }, model)
}

const liveProject = (project: Project): Project => getState().projects.find((p) => p.id === project.id) ?? project

// The Claude account the project's workers run on apart from its orchestrator (the Move popover's
// "Workers only", or "Orchestrator only" keeping them behind: src/shared/pendingAccountSwitch.ts).
// Only while the chat is on Claude: a chat on OpenAI or a model of your own decides for itself.
const workersClaudeAccount = (p: Project): string | undefined => (p.chatAccount || p.chatProvider ? undefined : p.workerClaudeAccount || undefined)

// Only a project's roster workers, including EVANI AI's own-account workers
// (not the research worker or the QQloop reviewer).
function isRosterWorker(project: Project, worker: string): boolean {
  // policyRoster: a worker type Settings > Models switched off still starts (as the one it maps to), on the account chosen for it.
  return policyRoster(workerPolicyOf(project)).some((w) => w.name === worker)
}

// ---- Automatic routing (src/shared/workerRoute.ts, workerRouteCore.ts) ----
// In Automatic account mode the orchestrator's pick is a request: the chooser may move it to
// another model or account (Claude, or a Codex agent on OpenAI) so it can finish.

const routes = new RouteBook()

// Every account with its latest usage, as the chooser reads them (no secrets).
function routeAccounts(): RouteAccount[] {
  const now = Date.now()
  const paused = new Set(usagePauses().map((v) => v.account))
  let claude: RouteAccount[] = []
  try {
    // The bundle exactly as placement reads it (sign-in verdicts, usage pauses), for the shared decision.
    claude = claudeReadings().map((c) => ({
      id: c.id,
      label: labelOf(c),
      provider: 'claude',
      status: c.status,
      claudeUsage: c.claudeUsage,
      ...(c.signIn ? { signIn: c.signIn } : {}),
      ...(c.isDefault ? { isDefault: true } : {}),
      ...(c.limited ? { limited: true } : {}),
      ...(c.limitedUntil ? { limitedUntil: c.limitedUntil } : {}),
      ...(c.paused ? { paused: true } : {}),
      ...(c.paidKey ? { paidKey: true } : {}),
      // Never the old 5-hour session (shared/claudeUsage.ts): routing decides on the weeks alone.
      ...routeWindows(claudeDecisionLimits(lastUsage(c.id)?.limits), now)
    }))
  } catch {
    // No readings: no Claude account is known to fit, and the worker runs as asked (placement decides).
  }
  let openai: RouteAccount[] = []
  try {
    openai = codexAccountCandidates().map((c) => ({
      id: c.id,
      label: labelOf(c),
      provider: 'openai',
      status: c.status,
      codex: c.codex,
      ...(paused.has(c.id) ? { paused: true } : {}),
      ...(c.limited ? { limited: true } : {}),
      ...(c.limitedUntil ? { limitedUntil: c.limitedUntil } : {}),
      ...(c.sessionPercent !== undefined ? { session: { percent: c.sessionPercent, ...(c.sessionResetsAt ? { resetsAt: c.sessionResetsAt } : {}) } } : {}),
      ...(c.weeklyPercent !== undefined ? { week: { percent: c.weeklyPercent, ...(c.weeklyResetsAt ? { resetsAt: c.weeklyResetsAt } : {}) } } : {}),
      codexModels: c.workerModels,
      runsWorkers: c.method === 'subscription'
    }))
  } catch {
    // No OpenAI accounts.
  }
  return [...claude, ...openai]
}

function chooseRoute(p: Project, requested: string, prompt: string, current: string): WorkerRoute | null {
  const ref = usageReference()
  return chooseWorkerRoute({
    mode: 'automatic',
    worker: requested,
    size: briefSize(prompt),
    current,
    // A paid Claude API-key account is never a route's own choice: only where the orchestrator already runs (the
    // owner put the project there) or the owner's own pick (that start keeps its account and isn't routed).
    accounts: routeAccounts().filter((a) => !a.paidKey || a.id === current),
    roster: rosterFor(workerPolicyOf(p)),
    toggles: currentToggles(),
    // A problem request's 5 Whys worker keeps its model too (src/shared/fiveWhys.ts): no step down below Opus high.
    userWorker: chosenByUser(prompt, requested) || !!rootCauseDesk()?.keepsTier(p.id, requested, prompt),
    pin: p.accountPin,
    estimate: (model, effort, size) => estimateRun(ref, effort, size, model).estimate,
    // Account bundles: never from Claude to Codex (or back) by itself.
    sameProvider: true,
    // The same "may this account take it" answer placement gives (shared/claudeAccountFit.ts).
    claude: (() => { try { return claudeFitContext() } catch { return undefined } })(),
    now: Date.now()
  })
}

type Decision = WorkerStartDecision & {
  route?: WorkerRoute // automatic routing changed the request
  routeDeny?: string // and the Agent call is refused with this note (start it as the route says)
  placementHold?: string
  placementModel?: string // the model the held start needs room for (bundleFallback.ts heldFits)
  placementJob?: ClaudeJob // the job it was held on: its "room again" check places the same one (heldPlacementOf)
  placementNote?: string
  briefStart?: string // the account a brief's "Usage account" line names: only where placement tries first
  // The owner's own choice of Claude account (his pick on a card or in Threads, or a brief's line his own message for
  // this work names): binding until Claude itself refuses it (OWN-08, ORCH-12).
  ownerChoice?: boolean
  ownerAccount?: string // that account (d.account may already be another, when Claude refused it)
  outsideBundle?: string // its brief names an OpenAI or own-model account: not used (outsideBundleNotice)
  modelSelected?: boolean
  modelRefused?: string // its model is Off, or Manual and not chosen: refused plainly, never held for a reset
  // It asks for OpenAI and the owner's own choice isn't on record: refused plainly (his one card is up), never held for a reset.
  openAiRefused?: string
  ownerOpenAi?: ConsentBy // it starts on OpenAI because the owner chose it (openAiWorkerConsentCore.ts)
  // A Claude worker name from an orchestrator on OpenAI: routed into the Claude bundle (the OpenAI account's label).
  fromOpenAiChat?: string
}
// The id a start is placed under (src/shared/claudePlacement.ts workerPlacementId): a tab's start that names its own
// (`tab.placement`, e.g. Evani.commons' step id) is keyed by that; every other start by its brief, as before (F-21).
const workerPlacementId = (p: Project, worker: string, task: string, prompt: string, tab?: Pick<TabStart, 'tabId' | 'placement'>) =>
  placementIdOf({ project: p.id, job: p.activeWorkerModelJob, worker, task, promptHash: createHash('sha256').update(prompt).digest('hex'), ...(tab?.placement ? { tab: tab.tabId, placement: tab.placement } : {}) })
function workerEstimate(worker: string, prompt: string): number {
  const w = workerByName(worker)
  return w ? estimateRun(usageReference(), w.effort, briefSize(prompt) ?? 'M', w.model).estimate ?? 5 : 5
}

// A start that asks for OpenAI (an OpenAI model, or `named`: the OpenAI account a brief's line names), from a project on
// Claude: where it would run, and whether the owner's own choice is on record (openAiWorkerConsentCore.ts). On record: it
// starts there. Not on record: his one card is raised (once per piece of work) and the start is refused plainly, never
// held for a reset. Null: not an OpenAI request, or he said No and the worker can run on Claude (it does, as before).
function openAiRequest(p: Project, task: string, named: string | undefined, model: string): Partial<Decision> | null {
  let candidates: ReturnType<typeof codexAccountCandidates> = []
  try { candidates = codexAccountCandidates() } catch { candidates = [] }
  const ids = (c: (typeof candidates)[number]) => (c.workerModels ?? []).map((m) => m.id.toLowerCase())
  const openAiModel = isOpenAiModelId(model, candidates.flatMap(ids))
  if (!named && !openAiModel) return null
  const paused = new Set(usagePauses().map((v) => v.account))
  const usable = candidates.filter((c) => c.method === 'subscription' && c.status === 'signed-in' && !paused.has(c.id))
  const offers = (c: (typeof candidates)[number]) => !openAiModel || !ids(c).length || ids(c).includes(model.toLowerCase())
  const fallback = (named ? candidates.find((c) => c.id === named) : undefined) ?? usable.find((c) => !c.limited && offers(c)) ?? usable.find(offers) ?? usable[0]
  if (!fallback)
    return openAiModel ? { modelRefused: `${model} runs only on an OpenAI account signed in with ChatGPT, and none is signed in to Evani.App. Start this worker with a Claude model instead (leave the model out).` } : null
  const options = accountOptions()
  const label = accountName(options, fallback.id)
  const key = workerOpenAiKey(p.id, p.activeWorkerModelJob, task)
  let asks: ReturnType<typeof askRequests> = []
  try { asks = askRequests() } catch { asks = [] }
  const card = asks.find((r) => r.key === key)
  // The owner's own answers on agents' questions (ask_user cards have no key); never an away or EVANI AI decision.
  const ownerAnswers = asks.filter((r) => r.projectId === p.id && !r.key && answeredByOwner(r)).map((r) => ({ question: r.original?.question || r.question, answer: String(r.answer ?? ''), at: r.answeredAt ?? r.updatedAt }))
  let ownerRequest: string | undefined
  try { ownerRequest = submittedRequestForJob(p.id, p.activeWorkerModelJob, true)?.text } catch { ownerRequest = undefined }
  const consent = openAiStartConsent({ ...(card ? { card } : {}), ownerAnswers, ...(ownerRequest ? { ownerRequest } : {}), now: Date.now() })
  if (consent.go) {
    // The account his words name ("Account #3 OpenAI this account", "Yes, use Account #3 OpenAI"), else the brief's, else the roomiest.
    const picked = namedOpenAiAccount(consent.words, candidates.map((c) => ({ id: c.id, label: accountName(options, c.id) })))
    const target = picked ?? fallback.id
    log(`"${task}" starts on ${target} (OpenAI): the owner's own choice (${consent.by})`)
    return { account: target, source: 'manual', choice: target, choiceProvenance: 'user', ownSession: true, ownerOpenAi: consent.by, outsideBundle: undefined, fellBack: undefined }
  }
  if (consent.state === 'declined' && !openAiModel) return null
  if (consent.state === 'ask') {
    // The OpenAI model it will run with, never a Claude worker's label: the one asked for, else the account's default.
    const pick = openAiModel ? null : pickCodexModel(codexModelsFor(fallback.id), undefined, label)
    const shown = openAiModel ? model : pick && 'model' in pick && pick.model ? pick.model.name : undefined
    const others = usable.filter((c) => c.id !== fallback.id && offers(c)).map((c) => accountName(options, c.id))
    raiseAttention(workerOpenAiCard({ key, projectId: p.id, task, accountLabel: label, accounts: others, ...(shown ? { model: shown } : {}) }))
  }
  return { openAiRefused: consentRefusal(consent.state, task, label), outsideBundle: undefined }
}

// Did the owner himself choose this Claude account for the work in hand? His own typed request naming it as where to run it,
// or his own recent answer on an agent's card in this project that chose it ("Yes, use Account 1": ownerChoseAccount).
// Never the brief, an agent's words, a card from EVANI AI or an away answer (completionRequestBridge.ts, answeredByOwner).
// `work`: the start's description; a choice that names other work ("Run the ChimpVibe steps on Account 1") doesn't cover it.
function ownerNamesAccount(p: Project, account: string | undefined, options: readonly WorkerAccountOption[], work: string): OwnerAccountBy | undefined {
  if (!account) return undefined
  let words: string | undefined
  try { words = submittedRequestForJob(p.id, p.activeWorkerModelJob, true)?.text } catch { words = undefined }
  let asks: ReturnType<typeof askRequests> = []
  try { asks = askRequests() } catch { asks = [] }
  const ownerAnswers = asks
    .filter((r) => r.projectId === p.id && !r.key && answeredByOwner(r))
    .map((r) => ({ question: r.original?.question || r.question || '', answer: String(r.answer ?? ''), at: r.answeredAt ?? r.updatedAt ?? 0 }))
  const by = ownerChoseAccount({ id: account, ownerRequest: words, ownerAnswers, accounts: options, now: Date.now(), work })
  if (by) log(`${account} is the owner's own choice for this start (${by === 'card' ? 'his answer on a card' : 'his message'})`)
  return by
}

// The brief's "Usage account" line names no account Evani.App has, or one outside the Claude bundle: the chat says so,
// once per piece of work (the Agent hook and run_worker both decide; a redirected Agent call reaches both).
const briefNoticed = new Map<string, number>()
function briefNotices(projectId: string, d: Decision | null, task: string): void {
  if (!d || d.placementHold) return
  const now = Date.now()
  for (const [k, at] of briefNoticed) if (now - at > KEEP_MS) briefNoticed.delete(k)
  const say = (kind: string, named: string, text: () => string) => {
    const key = JSON.stringify([projectId, kind, named, task.replace(/\s+/g, ' ').trim().toLowerCase()])
    if (briefNoticed.has(key)) return
    briefNoticed.set(key, now)
    chat.postNotice(projectId, text())
  }
  if (d.unknownName) say('unknown', d.unknownName, () => unknownAccountNotice(d.unknownName!, accountOptions(), d.account, task))
  if (d.outsideBundle) say('outside', d.outsideBundle, () => outsideBundleNotice(d.outsideBundle!, accountName(accountOptions(), d.account), task))
}

// The decision for one worker about to start (null: not one this applies to).
function decide(project: Project, worker: string, task: string, prompt: string, exactModel?: string, tab?: Pick<TabStart, 'tabId' | 'placement'>): Decision | null {
  if (!isRosterWorker(project, worker)) return null
  const p = liveProject(project)
  // EVANI AI keeps its own-account restriction on every engine. OpenAI uses
  // an app-owned session so the worker receives its own identity and guards.
  if (isAssistant(p)) return { account: p.chatAccount || p.chatProvider || accountOf(p), ownSession: !!p.chatAccount, source: 'automatic' }
  const runs = getActivity(p.id).runs
  const link = linkFor({ prompt, task, newId: '', runs })
  const previous = link.continues ? runs.find((r) => r.id === link.continues) : undefined
  const assigned = p.chatAccount || p.chatProvider || accountOf(p)
  const options = accountOptions()
  let d: Decision = decideWorkerStart({ prompt, trustedChoice: userWorkerAccount(p, worker), previous: previous?.workerModelJob === p.activeWorkerModelJob ? previous : undefined, project: p.workerAccount || workersClaudeAccount(p), pin: p.accountPin, assigned, accounts: options })
  // Inside the Claude bundle a chosen account that can't run is only a start preference: it starts on
  // another bundle account (the chat gets the plain fallback notice). Crossing providers never happens silently.
  const otherProvider = (id: string) => isOpenAiAccount(id) || isModelProviderId(id)
  if (d.fellBack && (otherProvider(d.fellBack.choice) || otherProvider(d.account)))
    return { ...d, placementHold: `The chosen account cannot run this job: ${d.fellBack.why}. The job stays pending; moving it between Claude and another provider needs your OK.` }
  // A brief's "Usage account: … (chosen by the user)" line ("Claude 2" too): inside the Claude bundle only
  // where placement tries first; an unknown name or one outside the bundle is not used, and the chat says so.
  const brief = readAccountChoice(prompt, options)
  // A line in other words ("Usage account: #3 Claude (it has the most room now)") is the same start preference, nothing more.
  const line = brief.named ? brief : readStartLine(prompt, options)
  if (line.named && !line.id) d.unknownName = line.named
  if (brief.id && otherProvider(brief.id)) d.outsideBundle = brief.named
  const named = line.id
  const briefStart = named && !otherProvider(named) ? named : undefined
  // A Claude worker name from an orchestrator on OpenAI starts in the owner's Claude bundle, never silently as an OpenAI
  // model on the chat's account (shared/workerAccount.ts claudeWorkerFromOpenAiChat; the 2026-12-05 "Ivy & Soot" defect).
  if (!p.chatProvider && isOpenAiAccount(d.account)) {
    let offered: string[] = []
    try { offered = codexModelsFor(d.account).map((m) => m.id.toLowerCase()) } catch { offered = [] }
    if (claudeWorkerFromOpenAiChat({ account: d.account, source: d.source, onOpenAi: true, openAiModel: isOpenAiModelId(exactModel, offered), ...(named ? { namedAccount: named } : {}) })) {
      const openAiLabel = accountName(options, d.account)
      log(`"${task}": ${worker} from the orchestrator on ${openAiLabel} starts in the Claude bundle (no OpenAI model asked)`)
      d = { ...d, account: claudeHomeOf(options, briefStart, claudeKeyAccountIds()), source: 'automatic', ownSession: true, fromOpenAiChat: openAiLabel }
    }
  }
  if (!p.chatProvider && !isOpenAiAccount(d.account) && !isModelProviderId(d.account)) {
    const w = workerByName(worker)
    const askedModel = exactModel || (w ? workerRunOf(w).model : '')
    // The worker the owner chose for this task (his request card's pick, his edit) binds every Claude start of it: a start
    // on another model is turned back, naming his choice (OWN-10, shared/chosenWorker.ts). Never a quiet swap.
    // A custom tab's own helper isn't the orchestrator's task: the tab's pick decides there.
    const ownerPick = tab ? undefined : ownerChosenWorker(p.activeWorkerModelJob ? p.workerModelJobs?.[p.activeWorkerModelJob] : undefined)
    const wrongModel = ownerPick ? chosenWorkerRefusal(ownerPick, { worker, model: exactModel }) : undefined
    if (wrongModel) { log(`owner's pick: "${task}" asked for ${worker}${exactModel ? ` (${exactModel})` : ''}, the owner chose ${ownerPick!.worker}: refused`); return { ...d, modelRefused: wrongModel } }
    // Fable with no weekly room on any Claude account: placement checks the Opus extra-high it will run on (shared/modelFallback.ts).
    const ownEffort = w ? workerRunOf(w).effort ?? w.effort : undefined
    const fallback = claudeSlots.fallback?.(askedModel, task, ownEffort ? String(ownEffort) : undefined)
    // ... unless the owner chose that model himself: then it stops and he is told plainly; it never moves to another (OWN-10).
    if (fallback && (ownerPick?.model === askedModel || userWorkerModel(p, worker, askedModel, d.account) || userWorkerModel(p, worker, askedModel, assigned))) {
      const words = chosenModelNoRoom(askedModel, task)
      noticeOnce(p.id, words)
      return { ...d, modelRefused: `${words} Tell the owner this plainly in your reply; do not start the work on another model.` }
    }
    const model = fallback?.model ?? askedModel
    // An OpenAI model, or a brief naming an OpenAI account: the owner's own choice decides, never the Claude bundle's room
    // (openAiWorkerConsentCore.ts). A Claude account the owner picked for this worker in Threads stays his choice.
    const openAi = d.source !== 'manual' ? openAiRequest(p, task, brief.id && isOpenAiAccount(brief.id) ? brief.id : undefined, model) : null
    if (openAi) return { ...d, ...openAi }
    // Your own choice first, then a brief's named account, then the project's pin. Your own choice is binding (it stays
    // there until Claude itself refuses it); a brief's line is too when your own message for this work names that
    // account ("use #3 Claude"); otherwise the line and the pin are only where placement tries first.
    const explicit = (d.source === 'manual' || d.source === 'project' ? d.account : undefined) ?? briefStart ?? (d.source === 'pinned' ? d.account : undefined)
    const ownerChoice = d.source === 'manual' || (!!explicit && explicit === briefStart && !!ownerNamesAccount(p, briefStart, options, task))
    const modelSelected = userWorkerModel(p, worker, model, d.account) || userWorkerModel(p, worker, model, assigned)
    // A model that is Off, or Manual and not the user's own choice, gets the model gate's plain refusal
    // (guard, runWorker), never a placement hold that "waits for the reset": no reset would ever start it.
    if (model && !modelAllowed(model, modelSelected)) return { ...d, modelSelected, modelRefused: `${model} cannot be used by this worker. Choose an Auto model, or select the Manual model yourself.` }
    // A worker of any size may use an account's last stretch before its weekly reset (claudeLastStretch.ts, SAFE-08).
    const effort = fallback?.effort ?? ownEffort
    const job: ClaudeJob = { ...placementJob(p, workerPlacementId(p, worker, task, prompt, tab), model, workerEstimate(worker, prompt), explicit), worker: true, ...mcpNeedOf(p.id, prompt), ...(effort ? { effort: String(effort) } : {}), ...(explicit && explicit === briefStart ? { named: true } : {}), ...(ownerChoice ? { ownerChoice: true } : {}) }
    const choice = claudeSlots.place(job, false, modelSelected)
    if ('hold' in choice) return { ...d, placementHold: choice.hold, placementJob: job, ...(model ? { placementModel: model } : {}) }
    // Independent sessions let the orchestrator and workers move at their own checkpoints.
    return { ...d, account: choice.account, ownSession: true, modelSelected, ...(explicit && explicit === briefStart ? { briefStart } : {}), ...(ownerChoice && explicit ? { ownerChoice: true, ownerAccount: explicit } : {}), placementNote: choice.reason || 'Account placement checked room for this exact worker model.' }
  }
  // Automatic mode only, and never over an account you chose (for this worker, or for the project's workers).
  const route = routeForCall({
    automatic: accountModeOf(getState().settings) === 'automatic' && d.source !== 'manual' && d.source !== 'project',
    projectId: p.id,
    task,
    worker,
    book: routes,
    choose: (requested) => chooseRoute(p, requested, prompt, assigned),
    now: Date.now(),
    ownModel: !!p.chatProvider,
    available: (route) => {
      const c = [...accountCandidates(), ...codexAccountCandidates()].find((a) => a.id === route.account)
      const w = workerByName(route.worker)
      return !!c && usable({ ...c, paused: usagePauses().some((p) => p.account === c.id) }, route.codexModel || (w ? workerRunOf(w).model : undefined))
    }
  })
  if (!route?.changed) return d
  return { ...d, account: route.account, ownSession: route.account !== assigned && route.account !== d.account, route }
}

// One decision per Agent call: the guard and activity.ts ask at the same moment (hooks run
// in parallel), and must agree. The fallback notice goes in the chat once.
const decisions = new Map<string, { at: number; d: Decision | null }>()
const KEEP_MS = 10 * 60_000

function decisionForCall(project: Project, input: any): Decision | null {
  if (input?.agent_id) return null // workers start no workers
  if (input?.tool_name !== 'Agent' && input?.tool_name !== 'Task') return null
  // Kept per call and job: a user's model choice is a grant of that job only (a new job decides afresh).
  const id = input.tool_use_id ? JSON.stringify([String(input.tool_use_id), liveProject(project).activeWorkerModelJob ?? '']) : ''
  const hit = id ? decisions.get(id) : undefined
  if (hit) return hit.d
  const ti = input.tool_input ?? {}
  const d = decide(project, String(ti.subagent_type ?? ''), String(ti.description ?? 'Task'), String(ti.prompt ?? ''), ti.model)
  const now = Date.now()
  // Automatic routing changed it: refused once per call, with what to start instead and why.
  const routeDeny = d?.route ? routeRedirect(String(ti.subagent_type ?? ''), d.route, d.ownSession) : null
  if (d && routeDeny) {
    d.routeDeny = routeDeny
    routes.noteDenied(liveProject(project).id, String(ti.description ?? 'Task'), now)
    log(`automatic route for ${ti.subagent_type} "${ti.description}": ${d.route!.reason}`)
  }
  for (const [k, v] of decisions) if (now - v.at > KEEP_MS) decisions.delete(k)
  // A model refusal is never kept: the user may switch the model on, or choose it, before the next try.
  if (id && !d?.modelRefused && !d?.openAiRefused) decisions.set(id, { at: now, d })
  if (d?.fellBack && !d.placementHold) {
    const text = fallbackNotice(accountOptions(), d, String(ti.description ?? ''))
    if (text) chat.postNotice(project.id, text)
  }
  // "Usage account: <a name no account has>": ignored, and the chat says so (once per piece of work).
  briefNotices(project.id, d, String(ti.description ?? ''))
  return d
}

function deny(reason: string): object {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

// A launch's task, as the binding recovery matches it (completionRequestBridge.ts).
function launchTask(ti: any): string | undefined { return String(ti?.description ?? '').trim() || undefined }
// The request check for a new start (completionRequestBridge.ts launchBindingRefusal), with the job or task the start
// names resolved first (2026-11-28, Evani.Dev: run_worker with job=<a helper's thread id> was refused "no request is
// attached to this turn", because the check never read `job`; the id was only looked at after it). A named job or task
// Evani.App finds here attaches there by its id (startBinding.ts byName, in shadow too); one it can't find is refused
// saying exactly that. Only when jobs.binding is off (the owner's override) is `job` left to today's path.
function bindingRefusal(project: Project, ti: any, attempt?: string): string | null {
  const named = { ...namedIn(String(ti?.prompt ?? '')), ...namedOf(ti) }
  if (named.job || named.task) {
    let ctx: StartContext | undefined
    try { ctx = startContext(project.id, { prompt: String(ti?.prompt ?? ''), named, ...(attempt ? { callId: attempt } : {}) }, getActivity(project.id).runs, false) } catch { ctx = undefined }
    if (ctx?.byName) return null
    const missing = unresolvedJobRefusal(ctx)
    if (missing) return missing
  }
  return launchBindingRefusal(project.id, liveProject(project).activeWorkerModelJob, launchTask(ti), attempt)
}
// A hand-over's carry-on (startRefusalsCore.ts, C10): refused only when this start carries on THAT task while its carry-on
// runs or its thread is held; any other task, of any worker type, starts. `launching`: the orchestrator's own new start.
// Every caller is the orchestrator's own explicit start (its Agent or run_worker call, or that call moved to another
// model), so it may carry on a thread stopped by someone other than the owner (stopHold.ts, ORCH-30); his Stop still holds.
function continuationRefused(project: Project, ti: any, launching: boolean): string | undefined {
  const c = taskContinuation(project.id, liveProject(project).activeWorkerModelJob)
  if (!c) return undefined
  return continuationRefusal(c, getActivity(project.id).runs, { launching, worker: ti?.subagent_type ? String(ti.subagent_type) : undefined, task: launchTask(ti), prompt: String(ti?.prompt ?? ''), by: 'orchestrator' })?.text
}
// A finished thread of this request with similar words (C21): a note for the orchestrator, never a refusal.
function finishedEarlier(project: Project, ti: any): string | undefined {
  try {
    const task = launchTask(ti)
    const request = recoveredLaunchRequest(project.id, liveProject(project).activeWorkerModelJob, task)
    const d = request && duplicateLaunch(getActivity(project.id).runs, request, task)
    return d && d.state === 'finished' ? finishedEarlierNote(d) : undefined
  } catch { return undefined }
}
// A launch whose turn had no request attached was recovered to one from the store: never twice the same work.
// Stage 5 S3, jobs.binding on: one copy of a task by its id only (a start that names a task whose helper is still
// running or paused); a start that names none is new work, whatever its words (the "glm-5-3" after
// "glm-5-3-flash" case: today's words call them the same work and refuse the second).
function recoveredDuplicate(project: Project, ti: any, named?: { job?: string; task?: string }): string | undefined {
  // (Inside one try: a problem reading the switch, or a stand-in without it, keeps today's path.)
  let byId: string | undefined | null = null
  try {
    if (bindingOn()) {
      const runs = getActivity(project.id).runs
      const copy = liveCopyFor(project.id, runs, startContext(project.id, { prompt: String(ti?.prompt ?? ''), ...(named ? { named } : {}) }, runs, false))
      byId = copy ? liveCopyText(copy) : undefined
    }
  } catch { byId = null }
  if (byId !== null) return byId
  const task = launchTask(ti)
  const request = recoveredLaunchRequest(project.id, liveProject(project).activeWorkerModelJob, task)
  const d = request && duplicateLaunch(getActivity(project.id).runs, request, task)
  // A finished one never refuses (C21: its words matched, not its task): finishedEarlier's note says so instead.
  return d && d.state !== 'finished' ? duplicateLaunchText(d) : undefined
}
// It mended the start by itself: one short line in the chat, no card (once per request a while).
const recoveredNoted = new Map<string, number>()
function noteRecoveredStart(project: Project, ti: any): void {
  // With jobs.binding on, the start is filed by id and its ids say so (startBinding.ts): no chat line.
  try { if (bindingOn()) return } catch { /* the switch can't be read: today's path */ }
  const task = launchTask(ti)
  const request = recoveredLaunchRequest(project.id, liveProject(project).activeWorkerModelJob, task)
  // A job Evani.App filed by itself said so in its own line when it was filed (promptEngineer.ts bindOwnJobLinker).
  if (!request || ownJobFor(project.id, task)?.submissionId === request.submissionId) return
  const key = JSON.stringify([project.id, request.submissionId]), now = Date.now()
  for (const [k, at] of recoveredNoted) if (now - at > 10 * 60_000) recoveredNoted.delete(k)
  if (recoveredNoted.has(key)) return
  recoveredNoted.set(key, now)
  const words = request.text.replace(/\s+/g, ' ').trim()
  chat.postNotice(project.id, `Evani.App linked "${task ?? 'the new worker'}" to your earlier request "${words.length > 60 ? `${words.slice(0, 57)}…` : words}" by itself, and started it.`)
}

// A build whose research card still waits for the owner's own picks (ORCH-39): refused for every engine (Claude's Agent
// and run_worker, a Codex orchestrator's run_worker), with the plain reason; unrelated work, and the researcher itself, start.
function picksRefused(project: Project, ti: any): string | undefined {
  if (String(ti?.subagent_type ?? '') === RESEARCHER) return undefined
  return researchPicksRefusal(project.id, [ti?.description, ti?.topic, ti?.prompt].map((x) => String(x ?? '')).join('\n'))
}

function guard(project: Project, input: any): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const original = submittedRequestForJob(project.id, liveProject(project).activeWorkerModelJob, true)
  const launching = LAUNCH_TOOLS.includes(input.tool_name) && !input.agent_id && !input.tool_input?.resume
  const unbound = launching ? bindingRefusal(project, input.tool_input, String(input.tool_use_id ?? randomBytes(6).toString('hex'))) : null
  if (unbound) return deny(unbound)
  const duplicate = launching ? recoveredDuplicate(project, input.tool_input) : undefined
  if (duplicate) return deny(duplicate)
  const carryOn = launching ? continuationRefused(project, input.tool_input, true) : undefined
  if (carryOn) return deny(carryOn)
  const picks = launching ? picksRefused(project, input.tool_input) : undefined
  if (picks) return deny(picks)
  // One carrier at a time (carriedOn.ts secondStartRefusal), for the in-session Agent launch too.
  const second = launching ? carryRefusal(project, input.tool_input ?? {}) : undefined
  if (second && 'refusal' in second) return deny(second.refusal)
  const conversation = orchestratorExecutionDenial(String(input.tool_name ?? ''), original?.text)
  if (original && conversation && /^(?:Agent|Task|SendMessage|mcp__vibedeck__run_worker_on_account|mcp__vibedeck__run_worker)$/.test(String(input.tool_name))) return deny(conversation)
  const target = input.tool_name === 'SendMessage' ? input.tool_input?.to || input.tool_input?.recipient : input.tool_input?.resume
  if (target) {
    const run = getActivity(project.id).runs.find((r) => r.id === target)
    const w = run && workerByName(run.worker)
    const model = run?.codexModel || run?.model || (w ? workerRunOf(w).model : undefined)
    if (run && model && !modelAllowed(model, !!run.modelUserSelected)) return deny(`${model} cannot resume this worker. Choose an available model in Settings > Chat & agents > Models.`)
    const quota = run && claudeSlots.problem((!run.workerSessionId ? liveProject(project).chatProvider : undefined) || run.account || accountOf(liveProject(project)), model)
    if (quota) return deny(quota)
    if (run && !run.workerSessionId && !run.codexThreadId && !run.modelProvider && run.account && run.account !== accountOf(liveProject(project))) return deny('This saved worker belongs to its original account. Resume its existing thread so its account and history are kept; it cannot run inside this different account’s session.')
    const asked = input.tool_input?.model
    if (run && asked && !modelAllowed(asked, !!run.modelUserSelected && asked === model)) return deny(`${asked} cannot be used to resume this worker.`)
    if (run && (input.tool_name === 'Agent' || input.tool_name === 'Task')) {
      if (helperBudget?.enabled()) return deny('Resume the saved helper directly in Threads so its request limits apply.')
      return {}
    }
  }
  if (isStartTool(input.tool_name)) {
    // Stage 6 T8 (on): the same answer on every engine, with what a helper can do instead (hand_off, ask_orchestrator).
    return input.agent_id ? deny(oneStartOn() ? ONLY_ORCHESTRATOR_STARTS : 'Only the orchestrator starts workers; finish your own task and report back.') : {}
  }
  // The thread repair tools (threadRepairTool.ts) are the orchestrator's: workers inherit the server, not the job.
  if (input.agent_id && (REPAIR_TOOL_FULL_NAMES.includes(String(input.tool_name)) || UNSTICK_TOOL_FULL_NAMES.includes(String(input.tool_name)))) return deny('Only the orchestrator archives, edits, restarts or repairs threads; finish your own task and report back.')
  // A Max worker whose Max is off in Settings: refused plainly, never run at another effort (workers.ts maxWorkerOff).
  if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
    const maxOff = maxWorkerOff(String(input.tool_input?.subagent_type ?? ''), workerPolicyOf(liveProject(project)))
    if (maxOff) return deny(maxOff)
  }
  const d = decisionForCall(project, input)
  if (d?.modelRefused) return deny(d.modelRefused)
  if (d?.openAiRefused) return deny(d.openAiRefused)
  if (d?.placementHold) return deny(d.placementHold)
  if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
    const p = liveProject(project)
    const ti = input.tool_input ?? {}
    const worker = workerByName(String(ti.subagent_type ?? ''))
    const chosen = ti.model || (p.chatProvider ? p.chatProviderModel : worker ? workerRunOf(worker).model : undefined)
    // A Fable start with no Fable room anywhere runs on Opus extra-high (runWorker): its room is what counts here.
    const model = p.chatProvider ? chosen : claudeSlots.fallback?.(chosen)?.model ?? chosen
    const selected = userWorkerModel(p, worker?.name ?? String(ti.subagent_type), model, p.chatProvider || d?.account)
      || !!d?.modelSelected || (!!p.chatProvider && !!p.chatModelUserSelected && p.chatProviderModel === model)
    if (model && !modelAllowed(model, selected)) return deny(`${model} cannot be used by this worker. Choose an Auto model, or select the Manual model yourself.`)
    const quota = claudeSlots.problem(!d?.ownSession && p.chatProvider ? p.chatProvider : d?.account || accountOf(p), model)
    if (quota && !d?.routeDeny) return deny(quota)
  }
  // Stage 6 T8 (on): automatic accounts chose another worker or account: Evani.App starts that one (startRedirected), never
  // asking for a second call.
  if (d?.routeDeny) return oneStartOn() ? redirectDeny(d.routeDeny) : deny(d.routeDeny)
  if (!d?.ownSession) {
    if ((input.tool_name === 'Agent' || input.tool_name === 'Task') && helperBudget?.enabled()) {
      return redirectDeny('Use the managed worker tool for this request so the helper limits apply.')
    }
    return {}
  }
  const accounts = accountOptions()
  if (d.placementNote) return redirectDeny(`Start this worker in its own session on ${accountName(accounts, d.account)} with ${RUN_WORKER_TOOL_FULL_NAME}, keeping exactly the same worker, description, prompt and model. ${d.placementNote}`)
  return redirectDeny(
    redirectReason({
      worker: String(input.tool_input?.subagent_type ?? ''),
      accountLabel: accountName(accounts, d.account),
      ownLabel: accountName(accounts, accountOf(liveProject(project))),
      forProject: d.source === 'project',
      ...(isModelProviderId(d.account) ? { how: 'each in a Claude Code session of its own, on that model' } : {})
    })
  )
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })

// The guard's refusals that only say "this worker runs in a session of its own: start it with run_worker_on_account".
const ownSessionRedirects = new WeakSet<object>()
function redirectDeny(reason: string): object {
  const out = deny(reason)
  ownSessionRedirects.add(out)
  return out
}

// Stage 6 T2 (gateChainCore.ts startForRedirect): one answer for one call. While the one chain of checks drives, an
// Agent call the guard refuses only because its worker runs in a session of its own is started that way by Evani.App
// itself, exactly as run_worker_on_account starts it (the 2026-10-28 evidence: a resume notice said "the Agent tool",
// the guard said "run_worker_on_account").
async function startRedirected(project: Project, input: any, out: object): Promise<object | null> {
  const optionsFor = ownSessionOptionsFor(project.id)
  const why = await startForRedirect({
    // Stage 6 T7: with the start packet on too, so every notice's "the Agent tool" is a start that really happens (one start
    // path until T8's one start tool), whatever the chain's own switch says.
    // Stage 6 T8: and with the one start tool on (the Agent tool is its alias: never refused for where its helper runs).
    redirected: ownSessionRedirects.has(out), drives: chainDrives() || packetOn() || oneStartOn() || !!helperBudget?.enabled(), tool: String(input?.tool_name ?? ''), agentId: input?.agent_id, input: input?.tool_input ?? {},
    start: optionsFor ? (args) => withCaller(callerOf(project.id, undefined), () => runWorker(project, args, optionsFor)) : null
  })
  if (!why) return null
  // T8 (on): the answer in the one start tool's words.
  return deny(oneStartOn() && why.startsWith(AGENT_STARTED_FOR_YOU) ? ONE_START_STARTED_FOR_YOU + why.slice(AGENT_STARTED_FOR_YOU.length) : why)
}

// ---- Stage 6 T8: one start tool (oneStartCore.ts) ----

// The runs today's checks count as a running copy of this start's task (one copy at a time, WORKERS-013): by its ids
// (jobs.binding on), by today's words, and the continuation that already carries a recovery.
function blockingRuns(project: Project, ti: any, named?: { job?: string; task?: string }): string[] {
  const out = new Set<string>()
  const runs = getActivity(project.id).runs
  try {
    if (bindingOn()) {
      const copy = liveCopyFor(project.id, runs, startContext(project.id, { prompt: String(ti?.prompt ?? ''), ...(named ? { named } : {}) }, runs, false))
      if (copy?.state === 'running' || copy?.state === 'waiting') out.add(copy.id)
    }
  } catch { /* the switch can't be read: today's words below */ }
  try {
    const task = launchTask(ti)
    const request = recoveredLaunchRequest(project.id, liveProject(project).activeWorkerModelJob, task)
    const d = request && duplicateLaunch(runs, request, task)
    // One being picked back up (its session ended) is still the one copy (T8's rule); its own words say it ended.
    if (d && (d.state === 'running' || d.state === 'resuming')) out.add(d.id)
  } catch { /* nothing to compare with */ }
  try {
    const c = taskContinuation(project.id, liveProject(project).activeWorkerModelJob)
    const r = continuationRefusal(c, runs, { launching: true, worker: ti?.subagent_type ? String(ti.subagent_type) : undefined, task: launchTask(ti), prompt: String(ti?.prompt ?? ''), by: 'orchestrator' })
    if (r?.kind === 'running' && r.carrier) out.add(r.carrier)
  } catch { /* no continuation */ }
  return [...out]
}

/**
 * A copy of the task that looks running but whose helper's turn has ended (its process gone, Claude Code's word that its
 * task finished, a wake-up that never came: T5's facts, orchestratorDirect.ts repairTruth) never blocks a fresh start (the
 * live evidence: "already running for this request" for a helper that would never move again). With the switch on its end
 * is recorded, as the orchestrator's thread tools record it, so today's checks no longer count it and the start goes ahead;
 * in the shadow it is only worked out. A copy really running (or one a pause of yours, usage or the update holds) still
 * means one copy at a time.
 */
// T5's job-record facts (orchestratorDirect.ts) and the pauses, loaded once after start-up (never at import time, so their
// imports stay out of start-up), then used within the step: activity.ts asks about an Agent call before the guard does.
let deadChecks: { direct: typeof import('./orchestratorDirect'); pauses: typeof import('./jobPause'); paused: typeof import('./pausedWorkers') } | null = null
let deadChecksLoading: Promise<void> | null = null
export function deadCopyChecksReady(): Promise<void> {
  deadChecksLoading ??= Promise.all([import('./orchestratorDirect'), import('./jobPause'), import('./pausedWorkers')])
    .then(([direct, pauses, paused]) => { deadChecks = { direct, pauses, paused } })
    .catch((e) => { deadChecksLoading = null; log(`one start: the stopped-copy check couldn't load (${(e as Error).message})`) })
  return deadChecksLoading
}
function settleDeadCopies(project: Project, ti: any, named?: { job?: string; task?: string }): { lines: string[]; copy: StartFacts['copy'] } {
  const mode = oneStartMode()
  if (mode === 'off') return { lines: [], copy: 'none' }
  const ids = blockingRuns(project, ti, named)
  if (!ids.length) return { lines: [], copy: 'none' }
  if (!deadChecks) { void deadCopyChecksReady(); return { lines: [], copy: 'running' } }
  const lines: string[] = []
  let running = 0
  try {
    const { direct: { repairTruth, settleTruth }, pauses: { jobPauses }, paused: { isVibeDeckPaused } } = deadChecks
    const runs = getActivity(project.id).runs.filter((r) => ids.includes(r.id))
    const held = new Set<string>()
    for (const v of jobPauses()) if (v.projectId === project.id) held.add(v.agentId)
    for (const r of runs) if (isVibeDeckPaused(r.id)) held.add(r.id)
    const truth = repairTruth(project.id, runs, held)
    for (const id of ids) {
      const why = truth.turnEnded.get(id)
      if (!why) { running++; continue }
      if (mode !== 'on') continue
      settleTruth(project.id, [id], { turnEnded: new Map([[id, why]]), pickUp: new Map() })
      lines.push(deadCopyLine(id, why))
      log(`one start: ${id}'s turn had ended (${why}); its end is recorded and the fresh start goes ahead`)
    }
  } catch (e) {
    log(`one start: the running copy couldn't be checked (${(e as Error).message}); today's answer stands`)
    return { lines: [], copy: 'running' }
  }
  return { lines, copy: running ? 'running' : 'ended' }
}

// The shadow (tools.oneStart shadow): where the one tool would start this helper beside where today's tools did, names only.
function noteStartShadow(engine: string, f: StartFacts): void {
  if (oneStartMode() !== 'shadow') return
  try {
    const line = startDifference(engine, f)
    if (line) noteStartDifference(line)
  } catch { /* the shadow never gets in the way of a start */ }
}
const rosterNames = (project: Project): string[] => rosterFor(workerPolicyOf(liveProject(project))).map((w) => w.name)

// The facts of an Agent call at the guard (the same call's decision the guard used), for the shadow.
function agentFacts(project: Project, input: any, copy: StartFacts['copy']): StartFacts {
  const ti = input?.tool_input ?? {}
  const worker = String(ti.subagent_type ?? '')
  const d = isRosterWorker(project, worker) ? decisionForCall(project, input) : null
  return {
    tool: 'agent', helper: !!input?.agent_id, roster: isRosterWorker(project, worker), ownSession: !!d?.ownSession,
    otherWorker: !!d?.route?.changed && d.route.worker !== worker, assistantOwn: false, held: !!(d?.modelRefused || d?.placementHold), copy,
    redirectStarts: chainDrives() || packetOn()
  }
}

// The model an in-session helper would run on when it is the orchestrator session's own model of the owner's or Evani Cloud
// (a project run on one), or null. A Claude helper is not checked: Claude has every capability but Claude in Chrome, and
// when that is off for the project no model has it, so the check could only refuse a brief that names it, never move it.
function inSessionTarget(project: Project, ti: any): Capabilities | null {
  if (!isRosterWorker(project, String(ti?.subagent_type ?? ''))) return null
  const p = liveProject(project)
  if (!p.chatProvider) return null
  const s = providerSessionFor(p.chatProvider, p.chatProviderModel)
  return 'error' in s ? null : providerRecord(s.id, s.model, providerViews().find((v) => v.id === s.id)?.managedCloud === true)
}

// Whether T6's start check (on) would move this in-session start or start nothing: activity.ts asks before the guard. With
// the switch on the check notes nothing, so asking twice changes nothing.
function inSessionWouldMove(project: Project, input: any): boolean {
  if (capabilityMode() !== 'on' || !ownSessionOptionsFor(project.id)) return false
  try {
    const ti = input?.tool_input ?? {}
    const target = inSessionTarget(project, ti)
    if (!target) return false
    const p = liveProject(project)
    let pictures = false
    try { pictures = submissionImagesForJob(p.id, p.activeWorkerModelJob, true).length > 0 && taskNeedsImages(String(ti.description ?? ''), String(ti.prompt ?? '')) } catch { pictures = false }
    let tools: ToolDef[] | null = null
    const sized = target.engine === 'local' ? { sized: (n: string) => sizedHas((tools ??= workerVibedeckTools(p) as unknown as ToolDef[]), target, n) } : {}
    return startCheck(p.id, String(ti.subagent_type ?? ''), { role: 'helper', task: String(ti.description ?? ''), prompt: String(ti.prompt ?? ''), pictures }, { caps: target, ...sized }).kind !== 'go'
  } catch {
    return false
  }
}

/**
 * T8 (3): T6's start check for a helper that starts inside the orchestrator's session (an Agent call the guard let through):
 * what its task needs against the model it would run on there (the orchestrator session's own model of the owner's or Evani
 * Cloud: inSessionTarget). Moved: Evani.App starts it on the nearest model that can, in a session of its own,
 * and the Agent call's answer says so; none can: nothing starts, with the line. null: it starts as asked.
 */
async function inSessionStartCheck(project: Project, input: any): Promise<object | null> {
  const optionsFor = ownSessionOptionsFor(project.id)
  if (!optionsFor || capabilityMode() === 'off') return null
  const ti = input?.tool_input ?? {}
  const worker = String(ti.subagent_type ?? '')
  const p = liveProject(project)
  const target = inSessionTarget(project, ti)
  if (!target) return null
  const args: RunWorkerArgs = { subagent_type: worker, description: String(ti.description ?? ''), prompt: String(ti.prompt ?? ''), ...(typeof ti.model === 'string' && ti.model && !p.chatProvider ? { model: ti.model } : {}) }
  const r = await withCaller(callerOf(project.id, undefined), () => capabilityMove(project, p, args, optionsFor, worker, args.description || 'Task', args.prompt, target!))
  if (!r) return null
  const said = r.content.map((c) => c.text).join(' ').trim()
  return deny(r.isError ? said : `${ONE_START_STARTED_FOR_YOU} ${said}`)
}

// Stage 6 T8: a start's answer with the lines saying what Evani.App settled first (a stopped copy's end), refusals as they are.
const lead = (lines: readonly string[]): string => (lines.length ? `${lines.join(' ')} ` : '')
function withLeadLines<R extends { content: { type: 'text'; text: string }[]; isError?: boolean }>(r: R, lines: readonly string[]): R {
  if (r.isError || !lines.length) return r
  const [first, ...rest] = r.content
  return { ...r, content: first ? [{ ...first, text: lead(lines) + first.text }, ...rest] : [{ type: 'text', text: lines.join(' ') }] }
}
// The guard's settled copies, for the start that follows it in the same call (run_worker's own answer says so).
const deadLinesByTask = new Map<string, { lines: string[]; at: number }>()
const deadKey = (projectId: string, task: string | undefined) => JSON.stringify([projectId, task ?? ''])
// Copies activity.ts settled for an Agent call this moment (so the guard's shadow still reads it as a stopped copy).
const settledNow = new Set<string>()
const namedOf = (ti: any): { job?: string; task?: string } => ({ ...(typeof ti?.job === 'string' && ti.job ? { job: ti.job } : {}), ...(typeof ti?.task === 'string' && ti.task ? { task: ti.task } : {}) })
function keepDeadLines(projectId: string, task: string | undefined, lines: readonly string[]): void {
  const now = Date.now()
  for (const [k, v] of deadLinesByTask) if (now - v.at > 60_000) deadLinesByTask.delete(k)
  if (lines.length) deadLinesByTask.set(deadKey(projectId, task), { lines: [...lines], at: now })
}
function takeDeadLines(projectId: string, task: string | undefined): string[] {
  const k = deadKey(projectId, task)
  const v = deadLinesByTask.get(k)
  deadLinesByTask.delete(k)
  return v && Date.now() - v.at <= 60_000 ? v.lines : []
}

// Automatic routing's reason, for the orchestrator (its Threads row shows it too).
const routeLine = (d: WorkerStartDecision & { route?: WorkerRoute }): string => (d.route?.changed ? ` Automatic accounts: ${d.route.reason}` : '')

// A run id like Claude Code's agent ids (17 hex characters), so Threads treats it alike.
const newRunId = () => `a${randomBytes(8).toString('hex')}`

// Stage 6 T6 (capabilityStart.ts): a start Evani.App moved to the nearest model that can do the task (or a hand_off's
// step): the account it runs on (never the orchestrator's pick), and that the start check already ran (no second move).
interface CapabilityStart { force?: { account: string }; checked: true }

// A start a custom tab asked for (tabAbilitiesCore.ts, TOOL-26): no orchestrator turn behind it, so it is filed under no
// request or job of the orchestrator's; it runs on the account the owner allowed on the tab's card (or Evani.App's pick in
// the Claude bundle), and its run id is claimed by the tab before its first message, so its turn's end goes to the tab.
// With `request` (the tab's own parent row for a column, src/shared/tabParent.ts) it is filed there instead, by id; with
// `continues` (a Threads run of a helper the tab started) it carries that helper's thread on.
// Where a tab's helper is filed in Threads (TabStart): its column's own row, and the thread it carries on. A column
// helper that carries nothing on is a thread of its own (no carry-on guessed from its words).
// Every tab helper is marked (src/shared/tabHelper.ts): its turns end by design, so the Threads watchers read a normal end
// as "waiting for its tab", never as unfinished.
// `plain`: a helper Evani.App itself starts from a screen (Evani.Map's "Look into it"): one ordinary job that ends when it
// reports, so it is never marked as a tab's (nothing would ever wake or settle it).
const tabFiling = (tab: TabStart | undefined): Partial<AgentRun> =>
  !tab ? {} : {
    ...(tab.plain ? {} : { tabHelper: { tabId: tab.tabId } }),
    ...(!tab.request && !tab.continues ? {} : {
      ...(tab.request ? { submittedRequest: tab.request } : {}),
      ...(tab.continues ? { continues: tab.continues, continuesWhy: TAB_CONTINUES_WHY } : { continues: undefined, continuesWhy: undefined })
    })
  }
// held: the start was held for room in the Claude bundle (its reason): the tab is told to try again, never the orchestrator.
// paused: the thread it would carry on is paused (threadPauseGate.ts): the tab is told to wait, never that a try failed.
// placement: this start's own id in the Claude bundle's placement (workerPlacementId), instead of one made from its brief.
export interface TabStart { tabId: string; plain?: boolean; account?: string; openAiByOwner?: boolean; request?: SubmittedRequest; continues?: string; placement?: string; requireWorkspace?: boolean; signal?: AbortSignal; claim(runId: string): void; held?(reason: string): void; paused?(reason: string): void }

// A worker launch held for room. The orchestrator's own start is noted once per worker and task, with the model it
// needs room for, so "room again" names it once and only when that model has room (bundleFallback.ts). A custom tab's
// start is the tab's to try again (startTabWorker answers it busy, reason 'room'): never noted for the orchestrator.
// `job`: the placement it was held on; its "room again" check places the same job (its MCP servers, its account and
// whether the owner chose it), so "room again" never leads to the same refusal (bundleFallback.ts heldFits).
function heldLaunch(projectId: string, id: string, reason: string, estimate: number | undefined, worker: string, task: string, model: string | undefined, tab?: TabStart, job?: ClaudeJob): void {
  const key = heldLaunchKey(worker, task)
  if (tab) {
    tab.held?.(reason)
    explainClaudeHold(projectId, id, reason, undefined, estimate, { key, tab: tab.tabId })
  } else explainClaudeHold(projectId, id, reason, 'launch', estimate, { key, ...(model ? { model } : {}), ...(job ? { placement: heldPlacementOf(job) } : {}) })
}

// One carrier at a time (src/shared/carriedOn.ts secondStartRefusal; 10 Nov 2026, Evani.Dev columns 68, 69, 71): a start
// that carries a run on is refused while another worker already carries it on, or while a tab restarts its own helper.
// Two starts for one run that arrive together: the first holds it (`carrying`) until its run is on record.
const carrying = new Set<string>()
function carryRefusal(project: Project, args: RunWorkerArgs, tab?: TabStart): { refusal: string; paused?: true } | { holds: string[] } {
  if ((args as { resume?: unknown }).resume) return { holds: [] }
  let prompt = String(args.prompt ?? '')
  // Only an explicit carry-on is one (carriedOn.ts carryTargets): the `<continue previous_id>` reference names its run.
  const previousId = tab ? null : parseCarryOnRef(prompt)?.previousId ?? null
  if (!tab) {
    const ref = expandStartInput(project.id, args)
    if (!('error' in ref)) prompt = String(ref.input.prompt ?? '')
  }
  const runs = getActivity(project.id).runs
  const o = { prompt, task: args.task ? String(args.task) : null, continues: tab?.continues ?? null, previousId }
  // A paused thread first (F-61): a pause is a state of the thread, so nothing starts on it. A wait, never a failure,
  // and never "is still running" (a paused worker has not ended).
  const paused = threadStartHold(project.id, o)
  if (paused) return { refusal: paused.words, paused: true }
  const refusal = secondStartRefusal(o, runs, Date.now())
  if (refusal) return { refusal }
  const holds = carryTargets(o, runs).map((id) => `${project.id}|${id}`)
  const held = holds.find((k) => carrying.has(k))
  if (held) return { refusal: `Nothing was started: another worker is starting right now to carry on ${held.slice(project.id.length + 1)}'s work. One worker carries a thread on at a time.` }
  return { holds }
}

async function runWorker(project: Project, args: RunWorkerArgs, optionsFor: OwnSessionOptionsFor, edited?: { record: SentRecord; assignment: EditAssignment; qqTaskId?: string; images?: ImageAttachment[]; started(id: string): void; current(): boolean }, capability?: CapabilityStart, tab?: TabStart) {
  refuseIfShredding(project.id) // Shred project (shredGate.ts): nothing new starts for it
  if (edited) return runWorkerNow(project, args, optionsFor, edited, capability, tab)
  const c = carryRefusal(project, args, tab)
  if ('refusal' in c) {
    log(`second start refused for "${String(args.description ?? 'Task').slice(0, 80)}": ${c.refusal}`)
    if (c.paused) tab?.paused?.(c.refusal)
    return text(c.refusal, true)
  }
  // A start moved to another account (capability) is the same start again: its first call holds the run already.
  const holds = capability && !tab ? [] : c.holds
  for (const k of holds) carrying.add(k)
  try {
    return await runWorkerNow(project, args, optionsFor, edited, capability, tab)
  } finally {
    for (const k of holds) carrying.delete(k)
  }
}

async function runWorkerNow(project: Project, args: RunWorkerArgs, optionsFor: OwnSessionOptionsFor, edited?: { record: SentRecord; assignment: EditAssignment; qqTaskId?: string; images?: ImageAttachment[]; started(id: string): void; current(): boolean }, capability?: CapabilityStart, tab?: TabStart) {
  const stopAtEntry = chat.chatStops(project.id)
  // Carry on by reference (ORCH-31): the orchestrator's one line becomes the stored brief before anything reads it.
  if (!edited && !tab) {
    const ref = expandStartInput(project.id, args)
    if ('error' in ref) return text(ref.error, true)
    args = ref.input
  }
  // A tab's start checks nothing about the orchestrator's turn (its request, a recovered copy, its continuation): there is none.
  if (tab) capability = { ...(capability ?? {}), checked: true }
  const original = submittedRequestForJob(project.id, liveProject(project).activeWorkerModelJob, true)
  const named = { ...(args.job ? { job: String(args.job) } : {}), ...(args.task ? { task: String(args.task) } : {}) }
  // Stage 6 T8: a copy of this task whose helper's turn has ended never blocks it (on: its end is recorded first; the guard
  // may have done it already for this call, and its lines wait here).
  if (!edited && !capability && oneStartMode() !== 'off') await deadCopyChecksReady()
  const dead = edited || capability ? { lines: [] as string[], copy: 'none' as StartFacts['copy'] } : settleDeadCopies(project, args, named)
  const deadLines = [...(edited || capability ? [] : takeDeadLines(project.id, launchTask(args))), ...dead.lines]
  const one = !!tab || (!edited && !capability && oneStartOn())
  // The shadow's facts for this call (filled in as today's checks decide; noted once, where it starts or is refused).
  const facts: StartFacts = { tool: 'run_worker', helper: false, roster: true, ownSession: true, otherWorker: false, assistantOwn: false, held: false, copy: dead.copy, redirectStarts: false }
  const shadowed = (r: ReturnType<typeof text>, f: Partial<StartFacts> = {}) => { if (!edited && !capability) noteStartShadow('claude-code', { ...facts, ...f }); return r }
  const unbound = edited || tab ? null : bindingRefusal(project, args)
  if (unbound) return text(unbound, true)
  const duplicate = edited || tab ? undefined : recoveredDuplicate(project, args, named)
  if (duplicate) return shadowed(text(duplicate, true), { copy: dead.copy === 'none' ? 'running' : dead.copy })
  // Stage 5 S3: its ids, by the turn's request or the job or task it names (startBinding.ts; shadow: recorded only).
  let start: StartContext | undefined
  // A confirmed edit's replacement is filed under that edit's own request, by its id.
  if (!tab) try { start = startContext(project.id, { prompt: String(args.prompt ?? ''), named: edited ? { job: edited.record.id } : named }, getActivity(project.id).runs) } catch { start = undefined }
  // A tab's column helper: filed under that column's own row by id, never the orchestrator's turn (tabStartContext).
  else if (tab.request) try { start = tabStartContext(project.id, tab.request) } catch { start = undefined }
  // A `job` that isn't one of this project's is refused, never filed under the turn's request instead (startBinding.ts).
  const noJob = edited || tab ? undefined : unresolvedJobRefusal(start)
  if (noJob) return shadowed(text(noJob, true))
  if (!edited && !tab) noteRecoveredStart(project, args)
  const carryOn = edited || tab ? undefined : continuationRefused(project, args, true)
  if (carryOn) return text(carryOn, true)
  const picks = edited || tab ? undefined : picksRefused(project, args)
  if (picks) return shadowed(text(picks, true))
  const earlier = edited || tab ? undefined : finishedEarlier(project, args)
  if (earlier) deadLines.push(earlier)
  const conversation = tab ? null : orchestratorExecutionDenial(RUN_WORKER_TOOL_FULL_NAME, original?.text)
  if (conversation) return text(conversation, true)
  let worker = String(args.subagent_type ?? '').trim()
  const task = String(args.description ?? '').trim() || 'Task'
  // Its topic input is the brief's "Topic:" line, read where the job starts (threadTopics.ts).
  let prompt = withTopicLine(String(args.prompt ?? ''), args.topic)
  // A problem request's first worker (src/shared/fiveWhys.ts): at least opus-high, with the 5 Whys directive
  // (on an OpenAI account runCodexWorker then picks the Sol model at high effort).
  // A start that names its job is checked against that job's own request, not the turn's (startBinding.ts byName).
  const namedRequest = start?.byName && start.request ? requestRefOf(start.request, requestBrief(start.request)) : undefined
  const rootCause = edited || tab ? null : rootCauseDesk()?.forWorker(project.id, worker, prompt, namedRequest) ?? null
  if (rootCause) {
    prompt = rootCause.prompt
    if (rootCause.worker && rootCause.worker !== worker) {
      // Never a silent swap: the start reply says why, and the owner is told when he chose the weaker worker himself.
      deadLines.push(raisedReason(worker, rootCause.worker))
      if (chosenByUser(String(args.prompt ?? ''), worker)) chat.postNotice(project.id, raisedNotice(task, worker, rootCause.worker))
      log(`5 Whys floor: "${task}" starts as ${rootCause.worker} instead of ${worker}`)
      worker = rootCause.worker
    }
  }
  // Detailed object building (TOOL-32, src/shared/tmsSkill.ts): a job confirmed with the tick on starts its workers with
  // the skill's directive and route, read from that job's own confirmed brief (the named job, else the turn's).
  if (!edited && !tab) try { prompt = tmsLaunchPrompt(prompt, requestBrief(start?.request ?? original), worker) } catch { /* the brief as it is */ }
  // EGM — Evani Game Builder (TOOL-36, src/shared/egm.ts): the same, from the job's own confirmed brief; off: nothing.
  if (!edited && !tab) try { prompt = egmLaunchPrompt(prompt, requestBrief(start?.request ?? original), worker) } catch { /* the brief as it is */ }
  // Evani Workflows (WORK-24, the owner 2026-11-29): a fresh job that clearly matches one workflow gets its "Workflow:"
  // line, so its helper (Claude or Codex) runs it straight away; no clear match, a tie or a brief ruling them out: unchanged.
  if (!edited && !tab && !args.task) {
    let owner: string | undefined
    try { owner = String(requestBrief(start?.request ?? original) ?? '') || undefined } catch { owner = undefined }
    const wf = workflowDispatchBrief(project.id, task, prompt, owner)
    prompt = wf.brief
    if (wf.note) deadLines.push(wf.note)
  }
  let cloudChoice: { account: string; model: string } | undefined
  let paidModel: string | undefined // an Evani Cloud model this start needs a paid-model grant for
  if (args.cloud_model) {
    try {
      if (edited || args.model && args.model !== args.cloud_model) throw Error('Conflicting worker model choices.')
      const cloud = evaniCloudConnections()
      if (!cloud) throw Error('Evani Cloud is not connected.')
      const state = await cloud.management()
      // Auto: the user's own setting already allows automatic use. Manual: it spends Evani credits on a
      // model the user keeps for their own choice, so it needs their Approve on the paid-model card
      // (request_model_use), used up just before the worker starts. Off: never.
      const manual = state.models.find((m) => m.id === args.cloud_model)?.mode === 'manual'
      if (manual && !paidGate()?.hasGrant(project.id, currentCaller()?.agentId ?? '', args.cloud_model)) throw Error(approvalRequiredText(args.cloud_model))
      cloudChoice = cloudWorkerChoice(args.cloud_model, state, cloud.views(), manual)
      if (manual) paidModel = cloudChoice.model
      args = { ...args, model: cloudChoice.model }
    } catch (e) { return text((e as Error).message, true) }
  }
  // EVANI AI's workers run on her own account: today only through the Agent tool; with the one start tool (on) in a session
  // of their own on that account (decide keeps the account).
  const assistantOwn = !cloudChoice && isAssistant(liveProject(project)) && !liveProject(project).chatAccount
  if (assistantOwn && !one && !helperBudget?.enabled()) return shadowed(text('Your workers run on your own account: start them with the Agent tool.', true), { assistantOwn: true, ownSession: false })
  // Restart & update is pausing: no new worker starts (a Claude or a Codex one), except the
  // one you chose to start now from the held list (toolGate.ts held starts: Send now).
  const granted = toolGate.takeGrant(project.id, task)
  const gate = granted ? ({ go: true } as const) : pauseGate.ask('worker', { projectId: project.id })
  if (!gate.go) return text(`${gate.why} The worker wasn't started; start it again once Evani.App is back.`, true)
  if (!isRosterWorker(project, worker)) return shadowed(text(one ? notAWorkerText(worker, rosterNames(project)) : `There is no worker called "${worker}" in this project's roster. Use the Agent tool as usual.`, true), { roster: false })
  // A Max worker (fable-max ...) starts only while Max is on for its model in Settings; off, a plain refusal (never another effort).
  const maxOff = maxWorkerOff(worker, workerPolicyOf(liveProject(project)))
  if (maxOff) return text(maxOff, true)
  if (!cloudChoice && !edited) await claudeSlots.refresh()
  if (chat.chatStops(project.id) !== stopAtEntry) return text('The orchestrator stopped or changed while checking accounts. No worker was started.', true)
  const d: Decision | null = capability?.force ? { account: capability.force.account, ownSession: true, source: 'automatic' }
    // The account the owner allowed on the tab's card: a start preference inside the Claude bundle, and on OpenAI his own choice.
    : tab?.account ? { account: tab.account, choice: tab.account, choiceProvenance: 'job', ownSession: true, source: 'manual', ...(tab.openAiByOwner && isOpenAiAccount(tab.account) ? { ownerOpenAi: 'card' as const } : {}) }
    : cloudChoice ? { account: cloudChoice.account, ownSession: true, source: 'automatic' } : edited ? { account: edited.assignment.account, choice: edited.assignment.account, choiceProvenance: 'job', ownSession: true, source: 'manual' } : decide(project, worker, task, prompt, args.model, tab)
  // A Claude worker name from an orchestrator on OpenAI (decide: claudeWorkerFromOpenAiChat): its start or its hold says why
  // it runs in the Claude bundle and how to ask for a Codex worker instead.
  const fromOpenAiChat = d?.fromOpenAiChat ? claudeFromOpenAiChatLine(worker, d.fromOpenAiChat) : undefined
  if (d?.modelRefused) return shadowed(text(d.modelRefused, true), { held: true })
  // OpenAI without the owner's choice on record: refused plainly (his one card is up). Never a held start, so no "room again".
  if (d?.openAiRefused) return shadowed(text(d.openAiRefused, true), { held: true })
  if (d?.placementHold) { heldLaunch(project.id, workerPlacementId(liveProject(project), worker, task, prompt, tab), d.placementHold, workerEstimate(worker, prompt), worker, task, d.placementModel, tab, d.placementJob); return shadowed(text(fromOpenAiChat ? `${d.placementHold} ${fromOpenAiChat}` : d.placementHold, true), { held: true }) }
  if (fromOpenAiChat) deadLines.push(fromOpenAiChat)
  // The run_worker start's own notices: a "Usage account" line naming no account (or one outside the bundle) is said in
  // the chat here too (decisionForCall only sees Agent calls, so until now a run_worker start said nothing).
  briefNotices(project.id, d, task)
  // Native Codex collaboration exists, but app-managed workers need their own
  // registered run identity, permission checks, account routing and Threads row.
  if (liveProject(project).chatAccount && d) d.ownSession = true
  // Automatic routing asks for another worker than this one: say which, and why.
  const redirect = d?.route ? routeRedirect(worker, d.route, d.ownSession) : null
  const otherWorker = !!(d?.route && d.route.worker !== worker && redirect)
  // Stage 6 T8 (on): automatic accounts chose another worker: Evani.App starts that one (its answer names it, with the reason).
  if (otherWorker && !one) return shadowed(text(redirect!, true), { otherWorker: true, ownSession: !!d?.ownSession })
  if (otherWorker) { log(`one start: automatic accounts start ${d!.route!.worker} for "${task}" instead of ${worker}`); worker = d!.route!.worker }
  if (!d?.ownSession && !one && !helperBudget?.enabled()) {
    return shadowed(text(`This worker runs on your own account (${accountName(accountOptions(), d?.account ?? accountOf(liveProject(project)))}), so start it with the Agent tool as usual.`, true), { ownSession: false, assistantOwn })
  }
  // Stage 6 T8 (on): where today's decision says "inside the orchestrator's session" (a project on a model of the owner's own
  // or Evani Cloud, EVANI AI on Claude), run_worker can't start it there (a tool can't start Claude Code's in-session agent):
  // it starts in a session of its own on the same account or model, never refused.
  if (!d) return text(notAWorkerText(worker, rosterNames(project)), true)
  if (!d.ownSession) { d.ownSession = true; log(`one start: ${worker} "${task}" starts in a session of its own on ${d.account} (today: inside the orchestrator's session through the Agent tool)`) }
  noteStartShadow('claude-code', { ...facts, ownSession: true, otherWorker, assistantOwn })
  // On (Stage 5 S3): the request its ids name decides its permissions (that request's token), not the pointer.
  // Shadow too, for a start that named its job (a J-number, a request id or a helper's thread id) or one made in a turn
  // the owner didn't open (startBinding.ts startDrives): its request's token and QQ task, never the pointers' (11 Dec 2026:
  // a helper named into the tram-tracks request by a helper's thread id was told "QQloop is off for this task").
  const byIds = startDrives(start) ? { activeWorkerModelJob: start.token, activeQQTaskId: startQQ(start, liveProject(project).activeWorkerModelJob, liveProject(project).activeQQTaskId) } : {}
  const p = { ...liveProject(project), ...byIds, ...(tab ? { activeWorkerModelJob: undefined, activeQQTaskId: undefined } : {}), ...(edited ? { activeWorkerModelJob: edited.record.job, activeQQTaskId: edited.qqTaskId, workerAccount: edited.assignment.account, workerModel: edited.assignment.model, workerModelUserSelected: true } : {}) }
  let account = d.account
  let accountLabel = accountName(accountOptions(), account)
  // Automatic routing to a Codex agent: its model (Astra by default) and effort, unless the call names a model.
  const codexRoute = d.route?.provider === 'openai' ? d.route : undefined
  // The project's workers account ("Run this project on" an OpenAI account): the model chosen in
  // the chat box comes first; an orchestrator's own pick counts there only when the account offers it
  // (a Claude name such as "opus" is ignored and the default is used).
  const offered = (m?: string) => !!m && codexWorkerModels(isOpenAiAccount(account) ? codexModelsFor(account) : []).some((x) => x.id.toLowerCase() === m.toLowerCase())
  // The model the user picked for this very job (its Threads row's model menu, the prompt engineer's card) wins;
  // then the project's worker model when you chose it yourself; then a model the orchestrator names that the
  // account offers (e.g. the owner asked for GPT-6.1 Terra in the chat); then the project's default.
  const jobPick = !!args.model && offered(args.model) && userWorkerModel(p, worker, args.model, account)
  const cardPick = isOpenAiAccount(account) ? confirmedCodexChoice(p, worker, account) : undefined
  const asked = cardPick?.model || (d.source === 'project' ? (jobPick ? args.model : (p.workerModelUserSelected && p.workerModel) || (offered(args.model) ? args.model : undefined) || p.workerModel) : args.model)
  // Gemini (Google's agy, SAFE-53): only in a project whose "Helpers in this project use Gemini" switch the person turned
  // on in Settings; never for a tab's, an edited or a moved start, never as a stand-in for another provider, and the
  // switch alone decides (an agent's model pick never does). One at a time, never scheduled or unattended (geminiWorker.ts).
  if (p.geminiWorkers?.on && !edited && !tab && !capability) return withLeadLines(await runGeminiWorker(p, { worker, task, prompt, request: start?.request, ...(start?.request?.text ? { requestText: start.request.text } : {}), ...((() => { try { const c = currentCaller()?.agentId; return c && c !== 'orchestrator' ? { callerRunId: c } : {} } catch { return {} } })()) }, { newRunId, liveProject, reportFor, reportJob }), deadLines)
  if (p.geminiWorkers?.on && tab?.requireWorkspace) {
    return withLeadLines(await runGeminiWorker(p, { worker, task, prompt, workspace: { claim: tab.claim, current: () => !tab.signal?.aborted } }, { newRunId, liveProject, reportFor, reportJob }), deadLines)
  }
  if (paidModel && !isModelProviderId(account)) return text('The Evani Cloud model account could not be confirmed. Refresh Models and try again.', true)
  // Stage 6 T6: an OpenAI model can't do everything (Claude in Chrome is Claude's own): the start check first.
  if (isOpenAiAccount(account) && !edited && !capability?.checked) {
    const model = asked || codexRoute?.codexModel || ''
    const moved = await capabilityMove(project, p, args, optionsFor, worker, task, prompt, capabilitiesOf({ engine: 'codex', model: model || 'OpenAI', label: model || 'the OpenAI model' }))
    if (moved) return moved
  }
  // The owner chose OpenAI for this work (his Yes on the card, his answer, his message): the chat says so once.
  if (d.ownerOpenAi && isOpenAiAccount(account)) chat.postNotice(project.id, `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}" starts on ${accountLabel}, as you chose (${d.ownerOpenAi === 'card' ? 'your Yes on the card' : d.ownerOpenAi === 'answer' ? 'your answer on the card' : 'your message'}).`)
  if (isOpenAiAccount(account)) return withLeadLines(await runCodexWorker(p, { worker, task, prompt, model: edited?.assignment.model || asked || codexRoute?.codexModel, effort: cardPick?.effort || args.effort || codexRoute?.effort, reviewer: args.reviewer, images: edited?.images, ...(start ? { start } : {}), ...(tab?.request ? { request: tab.request } : {}), ...(tab?.continues ? { carriesOn: tab.continues } : {}), ...(tab ? { tabId: tab.tabId, requireWorkspace: tab.requireWorkspace } : {}) }, d, accountLabel, granted, undefined, edited?.started, edited?.current, tab?.claim), deadLines)
  // A model provider of your own (src/shared/modelProviders.ts): a Claude Code session in the project's
  // Claude account's folder (where its transcript goes), pointed at the provider's address, on its model.
  let provider: ProviderSession | undefined
  if (isModelProviderId(account)) {
    const cloud = evaniCloudConnections()
    if (cloud?.has(account)) {
      // The owner's optional daily limit on Evani credits (evaniDailyCredits.ts): reached and switched on, no new start.
      const daily = evaniDailyStop()
      if (daily) return text(`The worker wasn't started on ${accountLabel}. ${daily}`, true)
      try { await cloud.prepare(account, d.source === 'project' ? p.workerModel || args.model : args.model) }
      catch { return text(`The worker wasn't started on ${accountLabel}: Evani Cloud could not verify this connection. Try again when it is available.`, true) }
    }
    const s = providerSessionFor(account, d.source === 'project' ? p.workerModel || args.model : args.model)
    if ('error' in s) return text(`The worker wasn't started on ${accountLabel}: ${s.error}`, true)
    const providerView = providerViews().find(v => v.id === s.id)
    // Stage 6 T6: what this model can do (its admission, its live test, its sized tools) against what the task needs,
    // before anything is spent or started.
    if (!edited && !capability?.checked) {
      const moved = await capabilityMove(project, p, args, optionsFor, worker, task, prompt, providerRecord(s.id, s.model, !!cloud?.has(account)))
      if (moved) return moved
    }
    const providerToggles = accountModelToggles(currentToggles(), providerView?.modelModes, providerView?.disabledModelEfforts)
    const userChose = (p.workerModelUserSelected && p.workerAccount === account && p.workerModel === s.model) || userWorkerModel(p, worker, s.model, account)
    // An Evani Cloud Manual model the user didn't pick themselves: their Approve on the paid-model card counts
    // for this one start (modelUseCore.ts); Off stays Off.
    const caller = currentCaller()?.agentId ?? ''
    const approvedUse = !userChose && !modelAllowed(s.model, false, providerToggles) && !!cloud?.has(account) && !!paidGate()?.hasGrant(p.id, caller, s.model)
    if (approvedUse) paidModel = s.model
    if (!modelAllowed(s.model, userChose || approvedUse, providerToggles)) return text(cloud?.has(account) ? `Choose this Manual model yourself, or ask the user first with request_model_use, before starting a worker on it.` : 'Choose this Manual model yourself before starting a worker on it.', true)
    // Its usage policy, checked by Evani.App (allow / refuse with what to use instead / ask on a card).
    const g = await providerUseGate(p.id, account, { description: task, prompt })
    if (!g.ok) return text(g.text, true)
    // The grant is used up now, just before the worker starts (it also checks the credits cover the estimate).
    if (paidModel) {
      try { await paidGate()!.takeGrant(p.id, caller, paidModel) }
      catch (e) { return text((e as Error).message, true) }
    }
    provider = s
  }
  let sessionAccount = provider ? accountOf(p) : account
  const runId = newRunId()
  const sessionId = randomUUID()
  // A turn that ends while its background commands run isn't its end (workerWaitCore.ts).
  const wait = new WorkerWait()
  let checkpoint = new ClaudeCheckpoint()
  let migrateAtBoundary = false
  let placement: ClaudeJob | undefined
  let modelFallback: ModelFallback | undefined
  if (!provider) {
    const def = workerByName(worker)
    const wanted = edited?.assignment.model || args.model || (def ? workerRunOf(def).model : '')
    // Its model's own weekly allowance used up on every Claude account: it runs on the best model with room instead (Fable on
    // Opus at extra-high effort), with a plain notice (OWN-10, shared/modelFallback.ts), whoever chose it: him, a tab or the orchestrator.
    const ownEffort = args.effort || (def ? workerRunOf(def).effort ?? def.effort : undefined)
    modelFallback = claudeSlots.fallback?.(wanted, task, ownEffort ? String(ownEffort) : undefined)
    // A model the owner chose himself (his edit's assignment, his card pick) is never moved: the start stops, he is told (OWN-10).
    if (modelFallback && (edited || userWorkerModel(p, worker, wanted, account))) {
      const words = chosenModelNoRoom(wanted, task)
      noticeOnce(p.id, words)
      return text(`${words} Tell the owner this plainly in your reply; do not start the work on another model.`, true)
    }
    const model = modelFallback?.model ?? wanted
    // The model gate's plain refusal first: an Off or unchosen Manual model is never held "until the reset".
    if (model && !modelAllowed(model, !!d.modelSelected || userWorkerModel(p, worker, model, account))) return text(`${model} cannot be used by this worker. Choose an Auto model, or select the Manual model yourself.`, true)
    // The owner's own pick (a card, Threads, his tab's Go, his edit) or the line his own message names: binding (OWN-08).
    const ownerAccount = d.ownerAccount ?? (d.source === 'manual' ? account : undefined)
    const ownerChoice = !!ownerAccount
    const effort = modelFallback?.effort ?? ownEffort
    placement = { ...placementJob(p, workerPlacementId(p, worker, task, prompt, tab), model, workerEstimate(worker, prompt),
      ownerAccount ?? (d.source === 'manual' || d.source === 'project' || d.source === 'pinned' ? account : d.briefStart)), worker: true, ...mcpNeedOf(p.id, prompt), ...(effort ? { effort: String(effort) } : {}), ...(d.briefStart ? { named: true } : {}), ...(ownerChoice ? { ownerChoice: true } : {}) }
    const choice = claudeSlots.place(placement, true, !!d.modelSelected || userWorkerModel(p, worker, model, account))
    if ('hold' in choice) { heldLaunch(p.id, placement.id, choice.hold, placement.estimate, worker, task, placement.model, tab, placement); return text(choice.hold, true) }
    // Claude itself refused the account he chose, or the accounts signed in to an MCP server it needs have no room (it
    // moved inside the bundle all the same): he is told plainly where it runs instead, and why, in one line (OWN-08).
    if (choice.reason && (choice.mcpMissing?.length || ownerChoice && placement.account && choice.account !== placement.account)) chat.postNotice(p.id, `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}": ${choice.reason}`)
    account = choice.account; sessionAccount = account; accountLabel = accountName(accountOptions(), account)
    // The same money check (shared/workerSpend.ts): a Claude API-key account is pay per use, so a worker runs there only on
    // the owner's own pick (his card, Threads or tab pick, the project's workers account, or the account he put the chat on).
    const ownerPut = ownerChoice && ownerAccount === account || d.source === 'manual' || d.source === 'project' || account === accountOf(liveProject(project))
    if (!ownerPut && workerSpendRoute({ provider: 'claude', paidKey: claudeKeyAccountIds().includes(account) })) {
      placementEnded(placement.id, true)
      log(`"${task}" refused on ${accountLabel}: a paid Claude API key the owner didn't pick`)
      return text(paidKeyRefusal(task, accountLabel), true)
    }
  }

  let options: Options
  try {
    const built = optionsFor(sessionAccount, runId, provider?.model)
    // Stage 6 T6: a model whose tools are sized keeps the ones its brief names first (the start check counted on it).
    const brief = provider ? taskNeeds({ task, prompt, toolNames: servedTools().map((t) => t.name) }).tools : []
    const base = provider ? applyProviderOptions(built, provider.env, provider.model, { brief }) : built
    options = ownSessionOptions(base, {
      worker,
      runId,
      sessionId,
      env: (base.env ?? {}) as Record<string, string>,
      configDir: configDirFor(sessionAccount),
      defaultConfigDir: defaultConfigDir(),
      holdEnd: (input) => wait.holdEnd(input) || checkpoint.limited || migrateAtBoundary
    })
    if (edited) options.model = edited.assignment.model
    else if (!provider && args.model) options.model = args.model
    // Moved off a model with no weekly room of its own left anywhere (Fable: Opus at extra-high effort; OWN-10).
    if (modelFallback) { options.model = modelFallback.model; options.effort = modelFallback.effort as Options['effort'] }
    if (provider) options = applyProviderOptions(options, provider.env, provider.model, { brief })
    if (options.model && !provider) requireModelAllowed(options.model, !!d.modelSelected || userWorkerModel(p, worker, options.model, account))
    const quota = claudeSlots.problem(account, options.model)
    if (quota) throw new Error(quota)
  } catch (e) {
    if (placement) placementEnded(placement.id, true)
    return text(`The worker couldn't be started on ${accountLabel}: ${(e as Error).message}`, true)
  }
  // The chat's permission mode now, and on Bypass the steps that still ask (publishing, payments), as in chat.ts.
  // A job the owner switched to ask-first mode (SAFE-29, src/shared/askFirst.ts) runs in that mode instead, here and
  // in every later session of this run (a late-wake resume, a move inside the Claude bundle): `carriedAskFirst` is
  // its brief carrying such a job on, known before its run record is written.
  const carriedAskFirst = askFirstCarriedBy(p.id, prompt)
  // The mode its job was requested in (OWN-13), when its brief carries a job on: known before its run record is written.
  // A helper's own start (run_worker from a helper) works for its parent's job: the stricter of the two marks, so a link
  // in its brief to another job never loosens it (the third review's S6). An ask-first parent counts as ask mode.
  const parentId = (() => { try { return currentCaller()?.agentId } catch { return undefined } })()
  const parentHelper = parentId && parentId !== 'orchestrator' ? parentId : undefined
  const parentMark = parentHelper ? (askFirstRun(p.id, parentHelper) ? { mode: 'default', ceo: false, at: Date.now() } : jobPermissionMark(p.id, parentHelper)) : undefined
  const carriedMode = parentHelper ? stricterMark(parentMark, chat.carriedPermission(p.id, prompt)) : chat.carriedPermission(p.id, prompt)
  const jobModeNow = () => chat.jobPermissionMode(p.id, runId, !!carriedAskFirst, carriedMode)
  const sessionPolicy = (o: Options): Options => {
  o.permissionMode = jobModeNow() ?? o.permissionMode
  o.hooks = {
    ...(o.hooks ?? {}),
    PreToolUse: [
      ...(o.hooks?.PreToolUse ?? []),
      { hooks: [async (input: any) => {
        if (input?.hook_event_name !== 'PreToolUse') return {}
        // In both account modes: only when its own account really reached the safe-pause point (or is
        // out) does it end its turn here and move inside the Claude bundle. A reading still being
        // checked, or other jobs' reservations, never stop a running worker.
        if (placement) {
          let why = runningClaudeMustLeave({ ...placement, current: account })
          if (why) { await refreshClaudePlacement(); why = runningClaudeMustLeave({ ...placement, current: account }) }
          if (why) {
            // It leaves the account the owner chose only because Claude itself refused it: he is told so, once.
            if (placement.ownerChoice && placement.account === account && !migrateAtBoundary)
              chat.postNotice(p.id, `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}" was on ${accountLabel}, the account you chose, until Claude refused it (${why}). It moves to another account in your Claude bundle at this safe point and carries on.`)
            migrateAtBoundary = true
            return deny(transferRefusal(why))
          }
        }
        return bypassHookAnswer(jobModeNow(), String(input.tool_name ?? ''), input.tool_input, p.path, chat.bypassAsks()) as any
      }] }
    ]
  }
  return o
  }
  options = sessionPolicy(options)

  if (edited && !edited.current()) { if (placement) placementEnded(placement.id, true); return text('The conversation changed before replacement startup. No replacement was started.', true) }
  // The pictures of the request this launch is bound to (the same one as `original`), not
  // whatever the job's first message had. A text-only model starts without them unless the
  // task is about a picture (workerImagesCore.ts).
  const providerView = provider ? providerViews().find(v => v.id === provider.id || v.aliases?.includes(provider.id)) : undefined
  const pictures = workerStartImages({
    images: edited?.images ?? (tab ? [] : submissionImagesForJob(p.id, p.activeWorkerModelJob, true)),
    acceptsImages: !provider || (!!providerView && providerCapabilities(providerView, provider.model).images),
    task, prompt, model: provider?.model
  })
  if (!pictures.ok) { if (placement) placementEnded(placement.id, true); return text(pictures.refusal, true) }
  const images = pictures.images
  // A worker in a session of its own gets no SubagentStart hook: the Claude bundle's usage now (claudeBundle.ts) goes with its prompt.
  const bundleNow = provider ? '' : (() => { try { return bundleLine(claudeReadings(), Date.now()) } catch { return '' } })()
  let workerPrompt = [prompt, pictures.note, bundleNow].filter(Boolean).join('\n\n')
  if (chat.chatStops(project.id) !== stopAtEntry) { if (placement) placementEnded(placement.id, true); return text('The orchestrator stopped while preparing this worker. No worker was started.', true) }
  const budget = helperBudget?.admit(p.id, {
    id: runId, workerModelJob: p.activeWorkerModelJob, launchedBy: parentHelper, continues: tab?.continues,
    submittedRequest: edited?.record.submittedRequest ?? tab?.request ?? start?.request
  }, provider && !providerView?.managedCloud ? 'unpriced' : 'claude')
  if (budget && 'reason' in budget) {
    if (placement) placementEnded(placement.id, true)
    return text(budget.reason, true)
  }
  tab?.claim(runId)
  const started = startOwnSessionRun(p, { agentId: runId, worker, task, prompt, delegationPending: true, ...(start ? { start } : {}) }, { ...tabFiling(tab), account, ...(placement?.ownerChoice && placement.account ? { ownerAccount: placement.account } : {}), workerModelJob: p.activeWorkerModelJob, qqTaskId: p.activeQQTaskId, ...(args.reviewer ? { qqRecommendation: args.reviewer } : {}), workerSessionId: sessionId, model: options.model, modelProvider: provider ? { id: provider.id, name: provider.name, managedCloud: providerView?.managedCloud === true } : undefined, modelUserSelected: !!options.model && ((!!p.workerModelUserSelected && p.workerAccount === account && p.workerModel === options.model) || userWorkerModel(p, worker, options.model, account)), ...(d.choiceProvenance ? { accountChoice: d.choice, accountChoiceProvenance: d.choiceProvenance } : {}) })
  if (budget?.helperMeter) updateExternalRun(p.id, runId, budget)
  // A helper's own start keeps its parent's job's mode on its record too (the third review's S6).
  if (started && parentHelper) keepParentMark(p.id, runId, parentHelper, parentMark)
  // Started by the orchestrator's call, or by a caller Evani.App couldn't read (Evani.commons never takes a review from it).
  else if (started && started.launchedFrom !== 'tab') updateExternalRun(p.id, runId, { launchedFrom: parentId === 'orchestrator' ? 'orchestrator' : 'unknown' })
  log(`${worker} "${task}" starts on ${account}${provider ? ` (model ${provider.model})` : ''} in a session of its own (${runId})`)
  // The plain, button-free notice in the job's thread and the project's chat: it moved models (no question is asked).
  if (modelFallback) {
    log(`${worker} "${task}" asked for ${modelFallback.from}, whose own weekly allowance is used up on every Claude account, so it runs on ${modelFallback.model} at ${modelFallback.effort} effort (${runId})`)
    updateExternalRun(p.id, runId, { effort: modelFallback.effort as Effort, routeNote: modelFallback.notice })
    chat.postNotice(p.id, modelFallback.notice)
  }
  if (d.modelSelected) updateExternalRun(p.id, runId, { modelUserSelected: true })

  updateExternalRun(p.id, runId, { workerModelJob: p.activeWorkerModelJob, qqTaskId: p.activeQQTaskId })
  // It carries an ask-first job on: its own record says so too (its row's badge, and every later look at its mode).
  if (carriedAskFirst) updateExternalRun(p.id, runId, { askFirst: { ...carriedAskFirst } })
  // On the helper host when it's there, so it keeps running through Restart & update (helperHost.ts); an Evani Cloud model
  // talks to Evani.App's own proxy, so it runs here as before.
  const host = hostableClaude(options) ? await helperHost() : null
  const hostNote = takeUnavailableNotice()
  if (hostNote) chat.postNotice(p.id, hostNote, 'info')
  const own = () => host && !host.closed
    ? hostClaude(options, host, { projectId: p.id, runId, sessionId, worker, project: p.path })
    : ownSession(options, { name: `${p.name} · ${worker}`, account: provider ? accountLabel : procAccountName(account), project: p.path, projectId: p.id, kind: 'worker' }, { belowNormal: true, runId })
  let owned = own()
  // It follows the chat's mode as it is at each step: on Bypass, the safety list's asks give way
  // (procOwnerCore.ts denyDecisionStands), so a worker on another account gets no card a worker on
  // your own account wouldn't (listing folders, reading other projects, edits outside the folder).
  owned.bypassWhen(() => jobModeNow() === 'bypassPermissions', chat.bypassAsks)
  let stoppedHere = false
  // Its prompt stays open after its first turn: a single-string prompt makes the Agent SDK close
  // Claude Code's input at the first result, and Claude Code then winds the session down and kills
  // its background commands (their "stopped" notices even woke it once more to say "I'm stopped,
  // as you asked"). Open, a command's end starts its next turn, as for a worker in the
  // orchestrator's session; it's closed once a turn ends with nothing in the background.
  // On (Stage 5 S3): its first message says which job it is filed under (startBinding.ts startLineFor).
  // Stage 6 T7 (tools.startPacket on): the start packet after its brief, with its ids, criteria, pictures and usage line in it
  // (the ids line replaces S3's start line); shadow: today's prompt, the packet's parts noted (startPacketMain.ts).
  const sealed = sealPacket(p, { engine: 'claude-code', worker, title: task, prompt, runId, ...(options.model ? { model: options.model } : {}), account: accountLabel, usage: bundleNow, pictures: pictures.note, keys: projectKeyNames(p.id).filter((k) => Object.hasOwn(options.env ?? {}, k)) })
  if (packetOn()) workerPrompt = sealed
  else try { const line = startLineFor(p.id, started); if (line) workerPrompt = `${line}\n\n${workerPrompt}` } catch { /* no start line: the prompt as it was */ }
  // Stage 5b C1 (files.notices on): the current picture of the folder's shared file record (fileDeskEntry.ts).
  // Stage 5b C5 (files.copies on): its task's own copy, found again or made now (design 6). Its starting folder stays the
  // project's (Claude Code files a conversation under its starting folder, where Evani.App finds and resumes it); the
  // folder lock steers its edits into the copy and its packet says where it is.
  // Evani.Map: the project's most important files and symbols, ranked around the files its brief names, with one line
  // on the evani_map tool (TOOL-40). What the map has now, within two seconds, or nothing: it never holds up a start.
  try { const map = edited ? '' : await evaniMapStartNote(p.id, prompt); if (map) workerPrompt = `${map}\n\n${workerPrompt}` } catch { /* no summary: the prompt as it was */ }
  // Per-project lessons (lessonMemory.ts, REP-08; off unless switched on): hints in its brief, never its system prompt.
  try { const lessons = edited || tab ? '' : lessonStartNote(p.id, runId, `${task}\n${prompt}`); if (lessons) workerPrompt = `${workerPrompt}\n\n${lessons}` } catch { /* none: the prompt as it was */ }
  let copy: Awaited<ReturnType<typeof fileCopyFor>> = null
  try { copy = tab?.requireWorkspace ? await requiredFileCopy(p, runId) : await fileCopyFor(p, runId) }
  catch { copy = { inPlace: 'Evani could not verify the checkout for this task.', workspaceBlocked: true } }
  if ((copy && 'inPlace' in copy && copy.workspaceBlocked) || (tab?.requireWorkspace && (!copy || 'inPlace' in copy || tab.signal?.aborted))) {
    const why = tab?.signal?.aborted ? 'The routed job was cancelled before launch.' : copy && 'inPlace' in copy ? copy.inPlace : 'Evani could not acquire an isolated checkout for this task.'
    owned.end()
    if (placement) placementEnded(placement.id)
    endRuns(p.id, [runId], why, 'failed')
    return text(why, true)
  }
  if (copy && 'folder' in copy) updateExternalRun(p.id, runId, { routedCheckout: { folder: copy.folder, branch: copy.branch } })
  try { const files = edited ? null : await fileDigest(p, runId, { brief: prompt, ...(copy && 'inPlace' in copy ? { inPlaceWhy: copy.inPlace } : copy ? { resumed: copy.resumed } : {}) }); if (files) workerPrompt = `${files}\n\n${workerPrompt}` } catch { /* no digest: the prompt as it was */ }
  // The model it really runs on, named in the reply, so the hand-off message to the owner says it (not the type asked for).
  const runsOn = startedOnLine(provider?.model || options.model || workerModelId(worker), options.effort ? String(options.effort) : undefined)
  const startedText = (): string => lead(deadLines) + `Started ${worker} on ${accountLabel} in a session of its own (worker id ${runId}). ${runsOn ? `${runsOn} ` : ''}It shows in Threads like your other workers. ` +
    `Its report comes to you later as a message starting with <worker-report run_id="${runId}">; carry on meanwhile.` + routeLine(d)
  // Tests only (the conformance stand-in world has no Claude Code to start): what would start, with its Threads row already made.
  if (sessionStartForTests) {
    if (placement) placementStarted(placement.id, runId)
    sessionStartForTests({ projectId: p.id, runId, worker, task, prompt: workerPrompt, account, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: String(options.effort) } : {}), ...(provider ? { provider: provider.id } : {}) })
    return text(startedText())
  }
  let input = openPrompt(workerPrompt, images)
  let acknowledgeStart: (() => void) | undefined
  let rejectStart: ((e: Error) => void) | undefined
  let startConfirmed = false
  const startAcknowledged = edited ? new Promise<void>((resolve, reject) => { acknowledgeStart = resolve; rejectStart = reject }) : undefined
  let q: ReturnType<typeof query>
  try {
    helperBudget?.beforeLaunch(p.id, budget?.helperMeter)
    if (placement) placementStarted(placement.id, runId)
    q = query({ prompt: input.prompt, options })
  } catch (e) {
    owned.end(); if (placement) placementEnded(placement.id)
    endRuns(p.id, [runId], `Session startup failed: ${(e as Error).message}`, 'failed')
    return text(`The worker session could not start: ${(e as Error).message}`, true)
  }
  const stopNow = () => {
    stoppedHere = true
    input.close()
    try {
      q.close()
    } catch {
      // Already ended.
    }
  }
  addOwnSessionWorker(runId, p.id, stopNow)
  owned.onStop(stopNow)
  // Its live signs for the stall watch's zero-token look (sessionLifeCore.ts): its stream, its open
  // steps, and while its turn waits on background commands, whether their programs still work (one
  // process listing every few minutes while it waits, none otherwise).
  const life = new SessionLife()
  const probe = new BgProbe()
  let probing = false
  const sampleNow = () => {
    if (probing || !wait.isWaiting) return
    const list = wait.waitingOn().flatMap((t) => { const c = life.commandOf(t.id); return c ? [{ id: t.id, ...c, cwd: p.path }] : [] })
    if (!list.length) return
    probing = true
    // A look that fails concludes nothing (the command counts as "not known", never as frozen).
    void Promise.resolve().then(() => sampleCommands(list)).then((r) => { for (const x of r ?? []) probe.add(x.id, x.sample) }, () => undefined).finally(() => { probing = false })
  }
  const probeTimer = setInterval(sampleNow, PROBE_EVERY_MS)
  probeTimer.unref?.()
  // The fix at the source, when the stall watch's look finds one (at most once per kind; sessionLife.ts).
  const remedy = async (sign: LifeSign): Promise<boolean> => {
    if (stoppedHere) return false
    if ((sign.kind === 'hung' || sign.kind === 'overdue') && sign.task) {
      // Claude Code stops that one command (its "stopped" notice wakes the worker), and the note says why.
      await q.stopTask(sign.task.id)
      probe.forget(sign.task.id)
      forgetCommand(sign.task.id)
      log(`${worker} (${runId}): stopped its ${sign.kind === 'hung' ? 'frozen' : 'far overdue'} background command ${sign.task.id} (${sign.what})`)
      return input.push(remedyNote(sign))
    }
    if (sign.kind === 'silent' || sign.kind === 'lost-review') {
      // That turn is cancelled; its result isn't the worker's end, and the note starts its next turn (a lost review call:
      // it asks for its review again, qqCallWatchCore.ts).
      wait.carryOn()
      try {
        await q.interrupt()
      } catch (e) {
        wait.carryOn(false)
        throw e
      }
      log(`${worker} (${runId}): cancelled a turn ${sign.kind === 'lost-review' ? 'stuck in a lost review call' : 'whose reply stopped arriving'} (${sign.what})`)
      return input.push(remedyNote(sign))
    }
    return false
  }
  registerLife(runId, {
    life,
    probe,
    // With its command and start, so a run far past its time is noticed (sessionLifeCore.ts overdue).
    waitingOn: () => wait.waitingOn().map((t) => {
      const command = life.commandOf(t.id)?.command
      const since = life.startedAtOf(t.id)
      return { id: t.id, description: t.description, ...(command ? { command } : {}), ...(since !== undefined ? { since } : {}) }
    }),
    remedy
  })
  // A command or program of its that someone else stops: the notice goes straight into its session (runStopNotices.ts),
  // which wakes it if it was waiting on that work.
  registerStopPush(runId, (text) => !stoppedHere && input.push(text))
  // Watched from its start (it gets no SubagentStart), so a session that never takes a step is looked at too.
  noteStallStep(p.id, runId, 'start')
  const unwatch = watchModelRun(() => options.model ? [options.model] : [], (model) => {
    stopNow()
    updateExternalRun(p.id, runId, { modelNote: modelOffReason(model) })
    endRuns(p.id, [runId], modelOffReason(model), 'stopped')
    chat.postNotice(p.id, modelOffReason(model), 'error')
  })

  void (async () => {
    let report = ''
    let failed: string | undefined
    // It stays saved and carries on by itself when it can move (limitTransferCore.ts): not its end, so no report goes yet.
    let waitsForUsage = false
    try {
      const tried = new Set<string>()
      const sameAccountTries = { n: 0 }
      let orphanResumes = 0
      for (;;) {
      tried.add(account)
      const r = await driveOwnSession(q as AsyncIterable<SDKMessage>, {
        wait,
        life,
        // Its mail while it waits between turns: the orchestrator's answers, direct and agent messages (waitingInbox.ts).
        inbox: waitingInbox(p.id, runId, (t) => input.push(t), () => !stoppedHere),
        onWait: (tasks) => {
          sampleNow()
          // A custom tab's helper waiting on its own background job: its tab is told, and agents.send queues for it.
          tabAgentBackground(p.id, runId, tasks.map((t) => t.description || (t.type && t.type !== 'shell' ? `a background ${t.type}` : 'a background command')))
        },
        onWake: () => tabAgentBackground(p.id, runId, null),
        onMessage: (m) => {
          checkpoint.note(m)
          owned.output(m)
          // "Where time goes": this worker's model requests (its own session's messages are its own).
          timeWorkerMessage(p.id, runId, m)
          // The computer queue: its heavy step's background task, and that task's end (computerQueue.ts).
          queueSdkMessage(m)
          // A custom tab's helper: its progress and usage for the tab (tabAgentSink.ts).
          tabAgentMessage(p.id, runId, m)
          if (m.type === 'system' && m.subtype === 'init') {
            confirmWorkerDelegation(p.id, runId)
            if (!startConfirmed) { startConfirmed = true; edited?.started(runId); acknowledgeStart?.() }
          }
          if (m?.type === 'rate_limit_event' && !provider) noteRateLimitEvent(m.rate_limit_info, account)
        },
        finish: () => input.close(),
        nudge: (t) => !stoppedHere && input.push(t),
        stopped: () => stoppedHere,
        abort: () => {
          input.close()
          try {
            q.close()
          } catch {
            // Already ended.
          }
        }
      })
      report = r.report
      failed = r.failed
      if (r.ended) log(`${worker} (${runId}) ended by Evani.App while waiting (${r.ended.end})`)
      if (r.leftover?.length) log(`${worker} (${runId}) sent its final report with ${r.leftover.length} wait(s) still armed; its session was closed, which stopped them`)
      // driveOwnSession consumed the old stream to its end. No process is
      // reused with new credentials, and unresolved writes/approvals never migrate.
      const job = placement
      const runNow = () => getActivity(p.id).runs.find(r => r.id === runId)
      // Woken by a late background result after its session was closed (its steps were cut off): not its end. Its saved
      // conversation goes on in a new session on the same account, as thread_restart resumes one (workerWaitCore.ts).
      const nowRun = runNow()
      const orphanAgain = resumeOrphan(r, stoppedHere, orphanResumes) && !!nowRun && !nowRun.archived && !nowRun.paused && nowRun.end?.kind !== 'stopped' && !toolGate.jobPaused(runId) && pauseState().phase === 'none'
      if (orphanAgain) {
        orphanResumes++
        log(`${worker} (${runId}) was woken by a late background result after its session closed; resuming its session (${orphanResumes}/${MAX_ORPHAN_RESUMES})`)
        owned.end()
        const exact = options.model
        const exactEffort = options.effort
        const where = provider ? sessionAccount : account
        const built = optionsFor(where, runId, provider?.model)
        const brief = provider ? taskNeeds({ task, prompt, toolNames: servedTools().map((t) => t.name) }).tools : []
        const base = provider ? applyProviderOptions(built, provider.env, provider.model, { brief }) : built
        options = ownSessionOptions(base, { worker, runId, sessionId, env: (base.env ?? {}) as Record<string, string>, configDir: configDirFor(where), defaultConfigDir: defaultConfigDir(), holdEnd: i => wait.holdEnd(i) || checkpoint.limited || migrateAtBoundary })
        if (provider) options = applyProviderOptions(options, provider.env, provider.model, { brief })
        if (exact) options.model = exact
        options.effort = exactEffort
        options = sessionPolicy(options)
        delete options.sessionId; options.resume = sessionId
        checkpoint = new ClaudeCheckpoint(); migrateAtBoundary = false; wait.newSession()
        input = openPrompt(ORPHAN_RESUME_NOTE)
        owned = own(); owned.bypassWhen(() => jobModeNow() === 'bypassPermissions', chat.bypassAsks); owned.onStop(stopNow)
        updateExternalRun(p.id, runId, { endedAt: undefined, endedHow: undefined, end: undefined, routeNote: 'A late background result woke it after its session had closed: its saved conversation carried on in a new session.' })
        q = query({ prompt: input.prompt, options })
        failed = undefined; report = ''
        continue
      }
      const step = await transferAtTurnEnd({ placed: !!job, limited: checkpoint.limited, migrate: migrateAtBoundary, safe: checkpoint.safe, account }, {
        stopped: () => stoppedHere,
        gone: () => { const r = runNow(); return !r || !!r.archived || !!r.paused || !!r.editReplaced || r.end?.kind === 'stopped' || toolGate.jobPaused(runId) },
        appPausing: () => pauseState().phase !== 'none',
        clearSteps: () => toolGate.clearAgent(runId, p.id),
        stepsOpen: () => toolGate.inFlight([p.id]).some(s => s.agentId === runId),
        askOpen: () => pendingAsks(p.id).some(r => r.agentId === runId && !r.fyi),
        leave: (limited) => { updateExternalRun(p.id, runId, { now: movingNow() }); owned.end(); if (limited) placementRefused(account) },
        refresh: refreshClaudePlacement,
        checkpoint: () => placementCheckpoint(job!.id),
        // Anywhere in the Claude bundle: the pin or chosen account was only where it started.
        place: (avoid) => placeClaude({ ...job!, current: account, resumeRun: runId, ...(avoid ? { avoid } : {}) }, true, !!runNow()?.modelUserSelected),
        tried,
        sameAccountTries
      })
      if (step.do === 'end') {
        // You paused just this job as it was leaving: paused at this safe point, as its Stop would have recorded (that Stop is held back here).
        if (!stoppedHere && toolGate.jobPaused(runId)) updateExternalRun(p.id, runId, { paused: true })
        break
      }
      if (step.do === 'wait') {
        // Never "failed" at a limit: a usage wait on its thread, and it carries on by itself (a real refusal's own words keep its reset).
        if (step.hold) explainClaudeHold(p.id, job!.id, step.hold)
        waitsForUsage = true
        failed = failed && limitTextWithReset(failed, Date.now()) ? failed
          : step.hold || checkpoint.limited ? usageWaitText(accountLabel, firstBundleReset(claudeReadings(), options.model, Date.now()))
            : transferHoldText(accountLabel)
        break
      }
      const next = step
      const from = account
      if (next.account !== from) copySession({ fromConfig: configDirFor(from), toConfig: configDirFor(next.account), folder: p.path, sessionId })
      const exact = options.model!
      const exactEffort = options.effort
      account = next.account; accountLabel = accountName(accountOptions(), account)
      const base = optionsFor(account, runId)
      options = ownSessionOptions(base, { worker, runId, sessionId, env: (base.env ?? {}) as Record<string, string>, configDir: configDirFor(account), defaultConfigDir: defaultConfigDir(), holdEnd: i => wait.holdEnd(i) || checkpoint.limited || migrateAtBoundary })
      options.model = exact; options.permissionMode = jobModeNow() ?? options.permissionMode
      options.effort = exactEffort
      options = sessionPolicy(options)
      delete options.sessionId; options.resume = sessionId
      checkpoint = new ClaudeCheckpoint(); migrateAtBoundary = false; wait.newSession()
      input = openPrompt(transferPrompt(accountLabel, accountName(accountOptions(), from)))
      owned = own(); owned.bypassWhen(() => jobModeNow() === 'bypassPermissions', chat.bypassAsks); owned.onStop(stopNow)
      updateExternalRun(p.id, runId, { account, endedAt: undefined, endedHow: undefined, end: undefined, now: from === account ? undefined : movingNow(accountLabel), routeNote: from === account
        ? `Continued the saved conversation on ${accountLabel}.`
        : `Moved inside your Claude bundle: continued the saved conversation on ${accountLabel} because ${accountName(accountOptions(), from)} was near or at its limit.` })
      placementStarted(job!.id, runId)
      q = query({ prompt: input.prompt, options })
      failed = undefined; report = ''
      }
    } catch (e) {
      failed = `The saved worker could not continue safely: ${(e as Error).message}`
    } finally {
      input.close()
      try { q.close() } catch { /* old stream already ended */ }
      if (!startConfirmed) rejectStart?.(Error('The replacement Claude session ended before acknowledging startup.'))
      unwatch()
      clearInterval(probeTimer)
      unregisterLife(runId)
      unregisterStopPush(runId)
      owned.end()
      removeOwnSessionWorker(runId)
      if (placement) placementEnded(placement.id, false, checkpoint.safe)
      if (!provider) updateExternalRun(p.id, runId, {
        claudeCheckpoint: { at: Date.now(), session: sessionId, model: options.model!, safe: checkpoint.safe, effort: options.effort as string | undefined, estimate: placement?.estimate }
      })
    }
    // A provider ending without a Stop hook still cannot certify an alternate game engine.
    if (!stoppedHere && !failed) failed = gamePolicyCompletion(p.id, runId) ?? undefined
    // Per-project lessons (lessonMemory.ts; off unless switched on): its full final report, before any end trims it.
    if (!stoppedHere && !failed && report && !tab) lessonsAtEnd(p.id, runId, report, 'claude')
    // Its Stop (heard as SubagentStop) ends the run; if it never came, end it here.
    const run = getActivity(p.id).runs.find((r) => r.id === runId)
    if (run && !run.endedAt && !run.paused) {
      if (stoppedHere) endRuns(p.id, [runId], 'It was stopped.', 'stopped', stoppedByFor(runId, 'app'))
      else endRuns(p.id, [runId], failed || report.slice(0, 2000) || '', failed ? 'failed' : null)
    }
    log(`${worker} (${runId}) ended${failed ? `: ${failed}` : ''}`)
    if (getActivity(p.id).runs.find((r) => r.id === runId)?.editReplaced) return
    // The owner chose ask-first mode for its job (SAFE-29, askFirstControl.ts): it was stopped so a fresh helper can
    // carry the job on in that mode. No "stopped" report: a report here is what gets a second replacement started.
    if (stoppedHere && getActivity(p.id).runs.find((r) => r.id === runId)?.askFirstOffer === 'accepted') return
    // You paused just this job (jobPause.ts): its orchestrator was told; its report comes once it's resumed.
    if (!stoppedHere && getActivity(p.id).runs.find((r) => r.id === runId)?.paused) return
    if (finishDirectThread(p.id, runId, report || failed || (stoppedHere ? 'It was stopped.' : 'It ended without a report.'))) return
    // It handed over (its memory was long): the hand-over notice is the one message its orchestrator gets
    // (addinHooks.ts handover), never a second "report" with the same note.
    if (handedOverOnly(p.id, runId, stoppedHere, failed)) return
    // It isn't finished: no report (a report here is what got a replacement started beside it). Its real one comes when it ends.
    if (waitsForUsage && !stoppedHere) return
    // Stopped with the rest (a pause, an update, closing, Stop on the whole project): the
    // orchestrator hears nothing now, and is never started just to hear it.
    if (stoppedHere && (pauseState().phase !== 'none' || !chat.chatStatus(p.id).connected)) return
    try {
      const live = liveProject(p)
      if (!chat.chatStatus(live.id).open) await chat.openChat(live)
      chat.sendMessage(live, reportFor({ projectId: p.id, runId, worker, task, accountLabel, report, failed, stopped: stoppedHere }), [], {
        auto: true,
        ...reportJob(p.id, runId),
        continueWorkerModelJob: true,
        continueQQTask: true,
        shown: `Report from ${worker} on ${accountLabel}: ${task}`
      })
    } catch (e) {
      log(`couldn't hand ${runId}'s report to the orchestrator: ${(e as Error).message}`)
    }
  })().catch(e => log(`The saved worker remains pending after a recovery storage error: ${(e as Error).message}`))

  if (startAcknowledged) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([startAcknowledged, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('The replacement Claude session did not acknowledge startup.')), 15_000) })])
    } catch (e) {
      stopNow()
      return text((e as Error).message, true)
    } finally { clearTimeout(timer) }
  }

  return text(startedText())
}

// ---- A worker on an OpenAI account: a Codex agent ----

// `pictures`: pictures already saved as files (a fresh helper's owner message), added to the job's own.
// `registered`: its run id, as soon as its Threads row exists (a fresh helper, startFreshCodexHelper).
async function runCodexWorker(p: Project, w: { worker: string; task: string; prompt: string; model?: string; effort?: string; images?: ImageAttachment[]; pictures?: string[]; reviewer?: RunWorkerArgs['reviewer']; start?: StartContext; carriesOn?: string; request?: SubmittedRequest; tabId?: string; requireWorkspace?: boolean; attempt?: ThreadAttempt }, d: Decision, accountLabel: string, granted = false, resume?: { run: AgentRun; threadId: string; images: string[]; current: () => boolean; attach?: { conn: HostConnection; rec: HostedRecord } }, onStarted?: (id: string) => void, current?: () => boolean, registered?: (runId: string) => void) {
  const account = d.account
  // After a restart (helperHost.ts): its Codex still runs on the helper host; this window takes it back (no new start).
  const attach = resume?.attach
  const threadAttempt = attach?.rec.meta.threadAttempt ?? w.attempt?.id
  // A Codex run can't be paused at a step: it runs to its end. So none starts while Restart & update is pending,
  // except one you chose to start now from the held list (`granted`): the update waits for it (or its backstop).
  const gate = granted ? ({ go: true } as const) : pauseGate.ask('codex', { projectId: p.id })
  if (!gate.go) return text(`${gate.why} The Codex worker wasn't started; start it again once Evani.App is back.`, true)
  let cred: ReturnType<typeof getProviderCredential>
  try {
    cred = getProviderCredential(account)
  } catch (e) {
    return text(`The worker couldn't be started on ${accountLabel}: ${(e as Error).message}`, true)
  }
  // Codex workers run on a ChatGPT sign-in (its plan's limits); an API-key account can't run them yet.
  if (cred.method !== 'subscription')
    return text(`The worker wasn't started: ${accountLabel} uses an API key, and workers on OpenAI run only on a ChatGPT sign-in for now. Put it on an OpenAI account signed in with ChatGPT.`, true)
  const exe = cred.codexPath
  // Its Codex models (one short read, no quota) when they aren't known yet.
  await readCodexUsage(account, true)
  const available = () => {
    const current = listProviderAccounts().find((a) => a.id === account)
    return !current ? 'That OpenAI account is no longer available.' : usagePauses().some((v) => v.account === account && v.phase !== 'resuming') ? 'That account is paused.' : openAiUnusable(current, true)
  }
  const capacityProblem = attach ? null : available()
  if (capacityProblem) return text(`The worker wasn't started: ${capacityProblem}`, true)
  // Credits the account holds count as room (the owner, 2026-11-14, QQ-07); the start line says when they are used.
  const onCredits = codexCapacity(listProviderAccounts().find((a) => a.id === account)?.usage, Date.now()).state === 'credits'
  // Credits are money: a worker (a new start, a carry-on or a resumed helper) runs on them only with the owner's own Yes
  // for this work and account (workerSpendGate.ts, shared/workerSpend.ts; ASK-27, TOOL-24). One that is already running
  // on the helper host and is only taken back after a restart (attach) spends nothing new by being taken back.
  if (onCredits && !attach && workerSpendRoute({ provider: 'openai', capacity: 'credits' })) {
    const spend = openAiCreditsCheck({ projectId: p.id, job: resume?.run.workerModelJob ?? p.activeWorkerModelJob, task: w.task, account, accountLabel, ...(w.model ? { model: w.model } : {}) })
    if (!spend.go) return text(spend.text, true)
  }
  // A problem request's 5 Whys (src/shared/fiveWhys.ts): the Sol model at high effort or more, never Astra.
  // None of it switched on: as asked (a turned-off model is never used).
  const floor = resume ? null : rootCauseDesk()?.codexFloor(w.prompt, codexModelsFor(account), w.model, w.effort) ?? null
  if (floor) w = { ...w, ...floor }
  const keepModel = !!resume?.run.modelUserSelected || (!!p.workerModelUserSelected && p.workerAccount === account && !!w.model && p.workerModel === w.model) || (!!w.model && userWorkerModel(p, w.worker, w.model, account))
  const pick = pickCodexModel(codexModelsFor(account), w.model, accountLabel, keepModel)
  if ('error' in pick) return text(`The worker wasn't started: ${pick.error}`, true)
  const model = pick.model
  // The routed effort when the model takes it, else the worker's own (opus-high -> high).
  // An effort switched off in Settings is never used (the nearest that's on instead).
  const effort = codexEffort(w.worker, model, w.effort)

  // The sign-in's own Codex folder: its login stays there only.
  // Its config, and Codex's own rule against stopping processes by name (codexGuard.ts prepareCodexHome).
  const home = cred.codexHome
  const homeProblem = prepareCodexHome(home)
  if (homeProblem) return text(`The worker couldn't be started on ${accountLabel}: its Codex folder couldn't be made (${homeProblem}).`, true)
  // Evani.App's checks on every step, the same as a Claude worker's (codexGuard.ts): a Codex old
  // enough to skip them, or checks that don't answer when tried, and it isn't started at all.
  const version = await codexVersion(exe)
  if (!versionAtLeast(version, CODEX_GUARD_MIN_VERSION))
    return text(
      `The worker wasn't started: Evani.App's safety checks need Codex ${CODEX_GUARD_MIN_VERSION} or newer, and ${version ? `this PC has ${version.join('.')}` : 'the Codex version on this PC couldn’t be read'}. Update Codex (OpenAI’s own installer does it), then start it again, or start the worker on a Claude account.`,
      true
    )
  const runId = resume?.run.id ?? newRunId()
  // The test-device tools and QQloop's request_review, with this run as the builder (deviceMcpHttp.ts):
  // this run's token goes in its environment only.
  const deviceTools = await codexDeviceTools(p.id, runId)
  // Its environment: only what programs need from Evani.App's own (no keys, tokens or sign-ins), plus its Codex folder.
  // Where this PC and its Codex have it, its commands also run in Codex's own Windows sandbox (MXC).
  // Stage 5b C5 (files.copies on): the run starts in its task's own copy (found again on a resume, or made now), worked
  // out once the run is registered, so its task is known the usual way; the guard's folder lock reads it live.
  let copy: Awaited<ReturnType<typeof fileCopyFor>> = null
  let workIn: string | null = null
  // Stage 6 T7 (tools.startPacket on): the project's granted keys reach its commands by name, as every Claude session's do
  // (KEYS-015, MODELS-046): in its environment, kept for its commands (codexGuardCore.ts codexGuardArgs keys), Evani.App's own
  // tokens still kept out; never on a command line.
  const keyEnv: Record<string, string> = packetOn() ? projectKeyEnv(p.id) : {}
  // Stage 6 T9 (tools.codexRuntime, codexRuntimeMode.ts): on, it runs on the long-lived runtime (`codex app-server`, the
  // OpenAI chat's runtime: codexHelperRuntimeCore.ts): messages steered mid-run, paused at a safe step with Claude's
  // words, carried on in the same conversation. Off or shadow: `codex exec` as today (shadow notes the difference).
  const runtimeMode = codexRuntimeMode()
  // Taken back: the runtime it was started on, whatever the switch says now.
  const cliVersion = version?.join('.') ?? ''
  const onRuntime = attach ? attach.rec.meta?.runtime === true : runtimeMode === 'on' && CODEX_CHAT_CLI_VERSIONS.includes(cliVersion)
  if (runtimeMode === 'shadow') noteCodexRuntimeShadow(resume ? 'resume' : 'start', resume ? 'codex exec resume' : 'codex exec', resume ? 'thread/resume on codex app-server' : 'codex app-server')
  let launch: ReturnType<typeof sharedProjectMcp>
  let connectors: Awaited<ReturnType<typeof prepareCodexProjectMcp>> | undefined
  try {
    launch = sharedProjectMcp(p)
    connectors = await prepareCodexProjectMcp(launch, exe, home, p.path, attach ? attach.rec.meta?.mcpFingerprint ?? null : undefined)
  } catch (e) {
    deviceTools?.end()
    return text(`The worker wasn't started: ${(e as Error).message}`, true)
  }
  const permissions = new AbortController()
  const approvalServers = connectors?.approvalServers ?? []
  const set = await setUpCodexGuard(p, runId, { CODEX_HOME: home, ...(deviceTools?.env ?? {}), ...keyEnv }, { exe, version }, {
    workIn: () => workIn, keys: Object.keys(keyEnv).length > 0, ...(onRuntime ? { runtime: true } : {}),
    external: approvalServers.length ? {
      servers: approvalServers,
      ask: (tool, input, signal) => confirmCodexMcp({
        projectId: p.id, projectPath: p.path, runId, servers: approvalServers, launch, ask: chat.askOwnerChoiceInChat,
        binding: connectors?.binding, register: chat.toolReadAllowed, legacyRead: chat.codexReadAllowed,
        bypass: () => chat.jobPermissionMode(p.id, runId) === 'bypassPermissions' ? chat.bypassAsks() : undefined,
        restriction: () => askFirstRun(p.id, runId) ? 'this job is in ask-first mode' : null,
        live: () => {
          const project = getState().projects.find(x => x.id === p.id)
          return project && project.path === p.path && !codexGateWhy(p.id, runId) ? sharedProjectMcp(project) : null
        }
      }, tool, input, AbortSignal.any([signal, permissions.signal]))
    } : undefined
  })
  if ('error' in set) {
    deviceTools?.end()
    return text(`The worker wasn't started: ${set.error} A Codex worker never runs without them. Try again, or start the worker on a Claude account.`, true)
  }
  const guard = set.guard
  const env = { ...guard.env }

  let args: string[]
  let execArgs: (() => string[]) | null = null
  let toolArgs: string[] = []
  let imageFiles: string[] = []
  try {
    // x-share (drafting X posts, never posting): the same server Claude workers get, under the same name (xShare.ts).
    const xShare = xShareMcpServers(p)['x-share']
    const servers = xShare && 'command' in xShare ? codexStdioServerConfig('x-share', xShare) : []
    Object.assign(env, connectors?.env)
    const tools = [...(deviceTools?.args ?? []), ...servers, ...(connectors?.args ?? [])]
    const images = resume?.images ?? [...savePictures(w.images ?? submissionImagesForJob(p.id, p.activeWorkerModelJob), { projectId: p.id, agentId: runId, ...(p.activeWorkerModelJob ? { job: p.activeWorkerModelJob } : {}) }), ...(w.pictures ?? [])]
    toolArgs = tools
    imageFiles = images
    // Its folder: the stored project's, or (Stage 5b C5) the copy Evani.App made of it for this task, nowhere else.
    execArgs = () => codexExecArgs({ cwd: workIn ?? p.path, model: model.id, images, ...(resume ? { resumeThread: resume.threadId } : {}), ...(effort ? { effort } : {}), ...(tools.length ? { tools } : {}), guard: workIn ? [...guard.args, ...codexUntrustArgs([workIn])] : guard.args, sandbox: guard.sandbox })
    args = execArgs()
  } catch (e) {
    deviceTools?.end()
    await guard.end()
    return text(`The worker wasn't started: ${(e as Error).message}`, true)
  }
  if (resume && !resume.current()) {
    deviceTools?.end()
    await guard.end()
    return text('The messages changed while delivery was preparing. Retry the remaining messages.', true)
  }
  try { requireModelAllowed(model.id, keepModel); const why = attach ? null : available(); if (why) throw new Error(why) }
  catch (e) { deviceTools?.end(); await guard.end(); return text((e as Error).message, true) }
  const budget = attach ? undefined : helperBudget?.admit(p.id, resume?.run ?? {
    id: runId, workerModelJob: p.activeWorkerModelJob, submittedRequest: w.request ?? w.start?.request, continues: w.carriesOn
  }, 'unpriced')
  if (budget && 'reason' in budget) {
    deviceTools?.end()
    await guard.end()
    return text(budget.reason, true)
  }
  // Everything above can still refuse a launch. Below, a registered
  // worker can continue independently of the promise returned to the queue.
  try { w.attempt?.begin(runId) } catch (error) {
    deviceTools?.end()
    await guard.end()
    throw error
  }
  if (resume) handleHook(p, { hook_event_name: 'SubagentStart', agent_id: runId, agent_type: w.worker, delegation_pending: true })
  else startOwnSessionRun(
    p,
    { agentId: runId, worker: w.worker, task: w.task, prompt: w.prompt, delegationPending: true, ...(w.start ? { start: w.start } : {}) },
    { ...(w.carriesOn ? { continues: w.carriesOn, ...(w.request ? { continuesWhy: TAB_CONTINUES_WHY } : {}) } : w.request ? { continues: undefined, continuesWhy: undefined } : {}), ...(w.request ? { submittedRequest: w.request } : {}), ...(w.tabId ? { tabHelper: { tabId: w.tabId } } : {}), account, workerModelJob: p.activeWorkerModelJob, qqTaskId: p.activeQQTaskId, ...(w.reviewer ? { qqRecommendation: w.reviewer } : {}), modelProvider: undefined, model: `Codex ${model.name}`, codexModel: model.id, modelUserSelected: keepModel, ...(effort && effort !== 'max' ? { effort: effort as Effort } : {}), ...(d.choiceProvenance ? { accountChoice: d.choice, accountChoiceProvenance: d.choiceProvenance } : {}) }
  )
  if (resume) updateExternalRun(p.id, runId, { account, codexThreadId: resume.threadId, codexEffort: effort })
  else if (effort) updateExternalRun(p.id, runId, { codexEffort: effort })
  if (budget?.helperMeter) updateExternalRun(p.id, runId, budget)
  if (!resume) registered?.(runId)
  // "Where time goes": this job runs on Codex, timed from its own events (engineTiming.ts).
  timeRunEngine(p.id, runId, 'codex', model.id)
  log(`${w.worker} "${w.task}" starts as a Codex agent on ${account} (${onRuntime ? 'codex app-server, the long-lived runtime' : 'codex exec --json'}, model ${model.id}${effort ? `, effort ${effort}` : ''}; ${guard.mode}) (${runId})`)

  let stoppedHere = false
  let child: ChildProcess | null = null
  let runtimeRun: CodexHelperRun | null = null
  if (!resume) updateExternalRun(p.id, runId, { workerModelJob: p.activeWorkerModelJob, qqTaskId: p.activeQQTaskId })
  const stopCodex = () => {
    stoppedHere = true
    permissions.abort()
    runtimeRun?.stop()
    if (child && isHosted(child)) child.kill()
    else if (child?.pid && child.exitCode === null) void killTree(child.pid)
  }
  addOwnSessionWorker(runId, p.id, stopCodex)
  // Its live signs for the stall watch's zero-token look (sessionLifeCore.ts): its event stream and
  // open steps. No remedy of its own: a Codex worker found stuck gets the help request as before.
  const codexLife = new SessionLife()
  registerLife(runId, { life: codexLife })
  noteStallStep(p.id, runId, 'start')
  const unwatch = watchModelRun(() => [model.id], (id) => {
    stopCodex()
    updateExternalRun(p.id, runId, { modelNote: modelOffReason(id) })
    endRuns(p.id, [runId], modelOffReason(id), 'stopped')
    chat.postNotice(p.id, modelOffReason(id), 'error')
  })

  // A command or edit that ran without Evani.App's check (its hook didn't run): the run is ended there.
  let breach: string | null = null
  void (async () => {
    // Stage 5b C1 (files.notices on): the current picture of the folder's shared file record (fileDeskEntry.ts).
    let filesDigest: string | null = null
    // Stage 5b C5 (files.copies on): its task's own copy; the run starts there, so Codex's own sandbox (MXC) keeps its
    // writes in the copy and away from the main folder (design 6.2). Its temp folder is the copy's own .evani/tmp.
    const expected = resume?.run.routedCheckout
    const routed = w.requireWorkspace || expected || resume?.run.tabHelper?.tabId === 'evani-runner'
    try { copy = routed ? await requiredFileCopy(p, runId, 'codex', expected) : await fileCopyFor(p, runId, { engine: 'codex' }) }
    catch { copy = { inPlace: 'Evani could not verify the checkout for this task.', workspaceBlocked: true } }
    if ((copy && 'inPlace' in copy && copy.workspaceBlocked) || (routed && (!copy || 'inPlace' in copy || !execArgs))) {
      const why = copy && 'inPlace' in copy ? copy.inPlace : 'Evani could not acquire an isolated checkout for this task.'
      deviceTools?.end()
      await guard.end()
      unwatch()
      unregisterLife(runId)
      removeOwnSessionWorker(runId)
      endRuns(p.id, [runId], why, 'failed')
      return
    }
    if (copy && !('inPlace' in copy) && execArgs) {
      workIn = copy.folder
      if (!expected) updateExternalRun(p.id, runId, { routedCheckout: { folder: copy.folder, branch: copy.branch } })
      args = execArgs()
      if (guard.sandbox) try { prepareCodexTemp(workIn) } catch { /* its commands' own temp folder */ }
    }
    try { filesDigest = resume ? null : await fileDigest(p, runId, { engine: 'codex', brief: w.prompt, ...(copy && 'inPlace' in copy ? { inPlaceWhy: copy.inPlace } : copy ? { resumed: copy.resumed } : {}) }) } catch { /* no digest */ }
    // Evani.Map's ranked summary for its brief, as a Claude helper's start gets (TOOL-40), when it has Evani.App's own
    // tools to ask the map with. What the map has now, within two seconds, or nothing: it never holds up a start.
    let mapNote = ''
    try { mapNote = resume || !deviceTools || !sharedToolDesk() ? '' : await evaniMapStartNote(p.id, w.prompt) } catch { /* no summary */ }
    // Stage 6 T7: its rules from the one rulebook and its start packet (on), or today's brief with both worked out beside it
    // and compared rule by rule (shadow). A resumed conversation already has its packet.
    // Both exec and app-server start below, after the run and its original request are on record.
    const release = !resume && !w.tabId && !w.carriesOn && deviceTools && guard.sandbox?.length
      ? codexReleaseBash(p, runId, account, model.id, guard.env, permissions.signal) : null
    // Both Codex dispatch modes need a live binding for the worker designated by the owner's Start.
    if (!release?.live() && !resume && launchPadTokenOf(w.prompt) && launchPadReleaseGrantState(p.id)?.runId === runId) {
      const why = `Launch Pad stopped before launching ${model.name} because protected release Bash was unavailable.`
      permissions.abort()
      deviceTools?.end()
      await guard.end()
      unwatch()
      unregisterLife(runId)
      removeOwnSessionWorker(runId)
      endRuns(p.id, [runId], why, 'failed')
      return
    }
    if (release) deviceTools?.bindReleaseBash(release)
    const prompt = release ? w.prompt + '\nThe protected Bash tool for this release is mcp__evani__launch_pad_release_bash (ASK-26).' : w.prompt
    const packetText = resume ? null : codexPacket(p, { runId, worker: w.worker, task: w.task, prompt, model: model.id, effort, account: accountLabel, carriesOn: w.carriesOn, keys: Object.keys(keyEnv), tools: !!deviceTools && !!sharedToolDesk(), review: !!deviceTools, sandboxed: !!guard.sandbox, folder: workIn ?? p.path, runtime: onRuntime })
    const owner = { name: `${p.name} · ${w.worker} (Codex)`, provider: 'codex' as const, account: accountLabel, project: p.path, projectId: p.id, kind: 'worker' as const }
    // Per-project lessons (lessonMemory.ts, REP-08; off unless switched on): the same hints a Claude helper gets, after its brief.
    let lessonNote = ''
    try { lessonNote = resume ? '' : lessonStartNote(p.id, runId, `${w.task}\n${w.prompt}`) } catch { /* none */ }
    const input = [(() => { try { return gamePolicyNote(p.id, runId) } catch { return '' } })(), resume || packetText?.sealed ? '' : (() => { try { return startLineFor(p.id, getActivity(p.id).runs.find((r) => r.id === runId)) } catch { return '' } })(), filesDigest ?? '', mapNote, resume ? w.prompt : packetText?.text ?? '', lessonNote].filter(Boolean).join('\n\n')
    const onStep =(s: { now?: string; files?: string[] }) => {
      noteOwnSessionStep(p.id, runId, s.now, s.files)
      noteStallStep(p.id, runId, 'post')
    }
    // Pictures ChatGPT makes in this thread (src/main/generatedImagesCore.ts): copied into the project's generated-images/
    // and kept on the thread by path. app-server reports each (image_generation items); `codex exec` reports none, so its
    // Codex picture folder is compared with how it was before the run at each turn's end and when the run ends.
    let pictureThread: string | undefined = resume?.threadId
    const pictures = createImageCapture({
      projectPath: p.path,
      codexHome: home,
      cwd: workIn ?? p.path,
      words: w.task,
      onSaved: (image) => {
        const had = getActivity(p.id).runs.find((x) => x.id === runId)?.generatedImages ?? []
        updateExternalRun(p.id, runId, { generatedImages: [...had, image].slice(-50) })
        noteOwnSessionStep(p.id, runId, `Made a picture: ${image.path}`)
      },
      onFailed: (info, why) => {
        const text = info ? imageFailureText(info) : `ChatGPT made a picture, but it couldn’t be saved in the project: ${why}`
        log(`${runId}: ${text}`)
        noteOwnSessionStep(p.id, runId, text)
      }
    })
    const scanPictures = () => {
      try { pictures.scan(pictureThread) } catch { /* the run carries on without them */ }
    }
    // Every event, in `codex exec`'s shape on either runtime (codexHelperRuntimeCore.ts execEventOf).
    const seen = (ev: any) => {
      codexLife.noteCodexEvent(ev, Date.now())
      // Taken back after a restart: what it did before was timed then (its replayed events aren't counted twice).
      if (!(attach && child && isHosted(child) && !child.replayDone)) {
        timeCodexEvent(p.id, runId, ev)
        if (!onRuntime && ev?.type === 'turn.completed' && ev.usage) {
          helperBudget?.codexUsage(runId, Number(ev.usage.input_tokens ?? 0) + Number(ev.usage.output_tokens ?? 0), false)
        }
      }
      promptStageCodexEvent(p.id, runId, ev)
      gamePolicyCodexEvent(p.id, runId, ev)
      if (ev?.type === 'item.completed' && ev.item?.type === 'image_generation') {
        try { pictures.fromItem(ev.item) } catch { /* shown without it */ }
      }
      if (ev?.type === 'turn.completed') scanPictures()
      if (ev?.type === 'thread.started' && typeof ev.thread_id === 'string') pictureThread = ev.thread_id
      if (ev?.type === 'thread.started' && typeof ev.thread_id === 'string') {
        confirmWorkerDelegation(p.id, runId)
        rememberCodexThread(runId, ev.thread_id)
        updateExternalRun(p.id, runId, { codexThreadId: ev.thread_id, codexModel: model.id })
      }
      if (ev?.type === 'turn.started') acknowledgeDirectThread(p.id, runId, threadAttempt)
    }
    const watch = (ev: any) => {
      const why = child && isHosted(child) ? guard.watch(ev, child.guardFrame()) : guard.watch(ev)
      if (why) log(`${runId}: ${why}`)
      return why
    }
    let r: CodexRunResult & Partial<CodexHelperResult>
    const spawnArgs = [...guard.args, ...(workIn ? codexUntrustArgs([workIn]) : []), ...toolArgs, ...(guard.sandbox ?? []), '-c', 'cli_auth_credentials_store="file"', ...(process.platform === 'win32' ? ['-c', 'shell_environment_policy.set.PSExecutionPolicyPreference="RemoteSigned"'] : []), 'app-server']
    // On the helper host when it's there, so it keeps running through Restart & update (helperHost.ts): its guard and
    // tools addresses go through relays. Taken back after a restart: attached to the Codex still running there.
    let hosted: HostedCodex | null = null
    try {
      if (attach) hosted = await attachCodex(attach.conn, attach.rec, { env, args: onRuntime ? spawnArgs : args, meta: { projectId: p.id, runId } })
      else {
        const host = await helperHost()
        if (host) hosted = await hostCodex(host, { exe, args: onRuntime ? spawnArgs : args, env, cwd: workIn ?? p.path, runtime: onRuntime, meta: { projectId: p.id, runId, worker: w.worker, mcpFingerprint: connectors.fingerprint, threadAttempt, ...(resume ? { threadId: resume.threadId } : {}) } })
      }
    } catch (e) {
      if (attach) log(`${runId}: couldn't take it back from the helper host: ${(e as Error).message}`)
      else log(`${runId}: the helper host couldn't take it (${(e as Error).message}); it runs here`)
    }
    const spawnCodex = (a: string[]): ChildProcess => {
      if (stoppedHere) throw Error('This helper was stopped before launch.')
      helperBudget?.beforeLaunch(p.id, budget?.helperMeter)
      return hosted ? (hosted.start() as unknown as ChildProcess) : ownedSpawn(exe, a, { env, cwd: workIn ?? p.path, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, owner, { belowNormal: true })
    }
    if (attach && !hosted) r = { ...newCodexRunState(), failed: 'It could not be taken back after the restart.', exitCode: null, stopped: false }
    else if (onRuntime) {
      // Stage 6 T9: the long-lived runtime. Its guard's watch is the runtime's own check of each event (a breach holds it).
      const helperRun = runCodexHelper({
        cliVersion,
        observe: observeRuntime(p.id, runId),
        start: () => {
          if (current && !current()) throw Error('The conversation changed before replacement startup. No replacement was started.')
          return spawnCodex(spawnArgs)
        },
        stop: (c) => { if (isHosted(c)) c.kill(); else if (c.pid && c.exitCode === null) void killTree(c.pid) },
        cwd: workIn ?? p.path,
        model: model.id,
        ...(effort ? { effort } : {}),
        instructions: 'You are a Codex worker agent run by Evani.App. Your brief is your first message: follow it, and its rules, to the end of the task.',
        input,
        images: imageFiles,
        ...(resume && !attach ? { threadId: resume.threadId } : {}),
        ...(attach ? { attach: { threadId: resume!.threadId } } : {}),
        ...(guard.hookCommand ? { hookCommand: guard.hookCommand } : {}),
        mcpPermissionHook: approvalServers.length > 0,
        ...(guard.sandbox?.length ? { protectedProfile: true } : {}),
        // approval "never": Codex asks nothing itself (Evani.App's hook asks on its cards); its own question tool is
        // answered with where to ask instead.
        approve: async () => false,
        ask: async (questions) => Object.fromEntries((questions as { id?: string }[]).filter((q) => q?.id).map((q) => [q.id!, { answers: ['Evani.App: ask the user with the evani ask_user tool instead.'] }])),
        log: (line) => log(`${runId} runtime: ${line}`),
        pausedWhy: () => codexGateWhy(p.id, runId),
        onTokenTotal: tokens => helperBudget?.codexUsage(runId, tokens, true),
        refusedByPause: () => codexPauseRefused(runId),
        watch,
        onStarted: (c) => {
          child = c
          onStarted?.(runId)
        },
        onEvent: seen,
        onStep
      })
      runtimeRun = helperRun
      addCodexRuntimeHelper(runId, p.id, { steer: (t) => helperRun.steer(t), canSteer: () => helperRun.canSteer() })
      r = await helperRun.done
      const left = removeCodexRuntimeHelper(runId)
      if (left) log(`${runId}: ${left} message${left === 1 ? '' : 's'} it couldn't be given now go with its next turn`)
      if (r.breach) breach = r.breach
    } else {
      r = await runCodexExec({
        stopOversized: () => {
          if (child && isHosted(child)) child.kill()
          else if (child?.pid && child.exitCode === null) void killTree(child.pid)
        },
        start: () => {
          if (current && !current()) throw Error('The conversation changed before replacement startup. No replacement was started.')
          return spawnCodex(args) // work: below normal (here, in the shared work job: smoothDesktop.ts; on the helper host, its own)
        },
        onStarted: (c) => {
          child = c
          onStarted?.(runId)
        },
        // Taken back: it read its brief when it started.
        input: attach ? '' : input,
        onStep,
        onEvent: (ev) => {
          const why = breach ? null : watch(ev)
          if (!why) return seen(ev)
          breach = why
          if (child && isHosted(child)) child.kill()
          else if (child?.pid && child.exitCode === null) void killTree(child.pid)
        }
      })
    }
    // The last turn's pictures (a run that ended before its turn.completed, or the thread id only now known).
    if (r.threadId) pictureThread = r.threadId
    scanPictures()
    deviceTools?.end()
    await guard.end()
    unwatch()
    unregisterLife(runId)
    removeOwnSessionWorker(runId)
    // Stage 6 T9: on the runtime, a run that stopped at a safe step for a pause (or was cut by the pause's own close), was
    // held for usage, or lost its process, is not finished: the same job carries on in the same conversation.
    if (onRuntime && !breach && (await codexRuntimeOutcome(p, runId, w, r, stoppedHere, account, accountLabel))) return
    const stopped = !breach && (stoppedHere || r.stopped)
    const failed = stopped ? undefined : (breach ?? r.failed ?? gamePolicyCompletion(p.id, runId) ?? undefined)
    const report = r.lastMessage
    promptStagesRuntime()?.finalReport(p.id, runId, report)
    const localCheck = promptStagesRuntime()?.checkOf(p.id, runId)
    if (localCheck) updateExternalRun(p.id, runId, { check: localCheck })
    const run = getActivity(p.id).runs.find((x) => x.id === runId)
    // exec has no live stdin. Its authenticated step hook takes updates while
    // running; an accepted update racing the last step continues this saved
    // thread once, after the old process exits, on the same worker/account/model.
    const pendingRevision = !stopped && !failed && run && !run.editReplaced ? takeSentWorkerUpdate(p.id, runId) : null
    if (pendingRevision && run) {
      try {
        const why = pauseGate.blocked('codex', p.id)
        if (why) throw Error(why)
        await resumeCodexHelper(p, run, pendingRevision, [], () => !run.editReplaced && !run.endedAt)
      } catch (e) {
        endRuns(p.id, [runId], `The saved edit could not be delivered: ${(e as Error).message}`, 'failed')
        chat.postNotice(p.id, `The saved edit could not be delivered to its original worker: ${(e as Error).message}`, 'error')
      }
      return
    }
    if (stopped || failed || run?.editReplaced) clearSentWorkerUpdate(p.id, runId)
    // Per-project lessons (lessonMemory.ts; off unless switched on): its full final report, before any end trims it.
    if (!stopped && !failed && report && !run?.editReplaced) lessonsAtEnd(p.id, runId, report, 'codex')
    // You switched its model in Threads and it handed over: the orchestrator carries the job on with the
    // model you chose (addinHooks.ts codexSwitchEnd), so its reply is a handoff note, not a final report.
    const switched = !resume && !stopped && !failed && !!run && !run.endedAt && !run.paused && !!run.switchTo && !!codexWorkerDesk.switchEnd?.(p, runId, report, w.prompt, () => endRuns(p.id, [runId], report.slice(0, 2000) || '', null))
    if (!switched && run && !run.endedAt && !run.paused) {
      if (stopped) endRuns(p.id, [runId], 'It was stopped.', 'stopped', stoppedByFor(runId, 'app'))
      else if (breach) endRuns(p.id, [runId], breach, 'failed')
      else endRuns(p.id, [runId], failed || report.slice(0, 2000) || '', failed ? 'failed' : null)
    }
    log(
      `${w.worker} (${runId}) Codex run ended${r.threadId ? ` (Codex thread ${r.threadId})` : ''}, model ${model.id}` +
        `${r.usage ? `, tokens in ${r.usage.input} (cached ${r.usage.cached}) out ${r.usage.output}` : ''}${failed ? `: ${failed}` : ''}`
    )
    if (failed && codexCapacityFailure(failed)) noteCodexCapacityFailure(account)
    // Its plan's usage moved: read it again (no quota used).
    void readCodexUsage(account, true)
    if (switched || getActivity(p.id).runs.find((r) => r.id === runId)?.editReplaced) return
    if (finishDirectThread(p.id, runId, report || failed || (stopped ? 'It was stopped.' : 'It ended without a report.'), threadAttempt)) return
    if (handedOverOnly(p.id, runId, !!stopped, failed)) return
    if (stopped && (pauseState().phase !== 'none' || !chat.chatStatus(p.id).connected)) return
    try {
      const live = liveProject(p)
      if (!chat.chatStatus(live.id).open) await chat.openChat(live)
      chat.sendMessage(
        live,
        reportFor({ projectId: p.id, runId, worker: w.worker, task: w.task, accountLabel: `${accountLabel} (Codex ${model.name})`, report, failed, stopped: !!stopped }),
        [],
        { auto: true, ...reportJob(p.id, runId), continueWorkerModelJob: true, continueQQTask: true, shown: `Report from ${w.worker} on ${accountLabel} (Codex): ${w.task}` }
      )
    } catch (e) {
      log(`couldn't hand ${runId}'s report to the orchestrator: ${(e as Error).message}`)
    }
  })()

  return text(
    `Started ${w.worker} on ${accountLabel}${onCredits ? `, ${CODEX_CREDITS_WORDS} (its plan allowance is used up)` : ''} as a Codex agent (OpenAI's Codex CLI, model ${model.id}${effort ? `, ${effort} effort` : ''}; worker id ${runId}). ` +
      `It shows in Threads like your other workers. Its report comes to you later as a message starting with <worker-report run_id="${runId}">; carry on meanwhile.` + routeLine(d)
  )
}

// An OpenAI helper's first input: its rules always from the Evani Bible's renderer (piece 6), then, with Stage 6 T7's start
// packet on, the sealed packet; off or shadow, its brief (who it is, what it runs on, its task). `sealed`: the packet is in it.
function codexPacket(p: Project, o: { runId: string; worker: string; task: string; prompt: string; model: string; effort?: string; account: string; carriesOn?: string; keys: string[]; tools: boolean; review: boolean; sandboxed: boolean; folder: string; runtime?: boolean }): { text: string; sealed: boolean } {
  // Stage 6 T9 (`runtime`): on the long-lived runtime messages reach it mid-run, so it gets the rules for that.
  const session = codexRuleSession({ tools: o.tools, review: o.review, sandboxed: o.sandboxed, runtime: !!o.runtime })
  const start = { engine: 'codex' as const, worker: o.worker, title: o.task, prompt: o.prompt, runId: o.runId, model: o.model, ...(o.effort ? { effort: o.effort } : {}), account: o.account, ...(o.carriesOn ? { carriesOn: o.carriesOn } : {}), keys: o.keys }
  const mode = startPacketMode()
  if (mode === 'on') {
    try {
      return { text: `${codexCoreRulesText(p, session, o.folder)}\n\n${sealPacket(p, start)}`, sealed: true }
    } catch {
      // The packet never gets in the way of a start: the brief stands.
    }
  }
  if (mode === 'shadow') try { sealPacket(p, start) } catch { /* noted only */ }
  return { text: codexBrief(p, session, { worker: o.worker, task: o.task, prompt: o.prompt, folder: o.folder, model: o.model, ...(o.effort ? { effort: o.effort } : {}), account: o.account }), sealed: false }
}

// Stage 6 T9: what a helper's run on the long-lived Codex runtime does next when it didn't finish its task. true: it was
// handled here (it carries on; nothing is ended or reported now); false: today's ending (finished, failed or stopped).
//   paused   its guard refused it a step for a pause and it ended its turn with one line, or its turn was interrupted at
//            rest, or the pause's own close cut it: paused, not finished. Its thread is saved, and the pause that holds it
//            carries it on in the same conversation, as for a Claude helper in a session of its own: the job pause's Resume
//            (jobPause.ts resumeOwn), the update's or the usage pause's resume plan (pausedWorkers.ts: Stage 5 S4's engine,
//            or the orchestrator while jobs.resume is off).
//   protocol an unknown message from this Codex version held it (MODELS-105): the switch trips off and this job carries
//            on on `codex exec`, in the same conversation (exec resume).
//   usage / crashed   with Stage 5 S4 on (jobs.resume), the same job is picked back up from its checkpoint, in the same
//            conversation, when usage is back or now (its process went away); otherwise today's ending, in plain words.
async function codexRuntimeOutcome(p: Project, runId: string, w: { worker: string; task: string }, r: CodexRunResult & Partial<CodexHelperResult>, stoppedHere: boolean, account: string, accountLabel: string): Promise<boolean> {
  const runOf = () => getActivity(p.id).runs.find((x) => x.id === runId)
  const cutByPause = r.stopped && stoppedHere && pauseState().phase !== 'none'
  if (r.paused || cutByPause) {
    log(`${w.worker} (${runId}) paused at a safe step on the Codex runtime${r.threadId ? ` (Codex thread ${r.threadId})` : ''} on ${accountLabel}: ${r.paused ? (gateCode(r.paused) ?? 'paused') : 'cut by the pause'}; it carries on in the same conversation`)
    void readCodexUsage(account, true)
    return true
  }
  if (r.held?.cause === 'protocol') {
    tripCodexRuntime(`an OpenAI helper's runtime was held by a message this Codex version sent (${runId})`)
    chat.postNotice(p.id, `${w.task}: ${r.held.reason} Evani.App went back to running OpenAI helpers the earlier way; this one carries on there, in the same conversation.`, 'info')
    const live = runOf()
    if (live && r.threadId && !live.endedAt) {
      try {
        await resumeCodexHelper(p, live, 'Evani.App moved you to its other way of running Codex. Carry on from where you got to; don’t redo steps you finished.', [], () => !live.endedAt && !live.archived)
        return true
      } catch (e) {
        log(`${runId}: couldn't carry on on codex exec: ${(e as Error).message}`)
      }
    }
    return false
  }
  if (r.held?.cause === 'usage' || r.crashed) {
    const why = r.held?.cause === 'usage' ? 'usage' : 'restart'
    if (why === 'usage') noteCodexCapacityFailure(account)
    if (resumeOn() && r.threadId && queueEngineResume(p.id, runId, why, { fallback: { worker: w.worker, task: w.task, continuation: null } })) {
      log(`${w.worker} (${runId}) ${why === 'usage' ? 'waits for usage' : 'lost its Codex process'}; the same job is picked back up from its checkpoint, in the same conversation`)
      void readCodexUsage(account, true)
      return true
    }
  }
  return false
}

// The orchestrator's line about OpenAI worker models (orchestrator.ts), when this project's workers run
// on an OpenAI account (its workers account, or an OpenAI orchestrator's own): the models that account's
// Codex offers, read live, so a new one (GPT-6.1 Terra) is a worker choice as soon as the account offers
// it. Switched-off models are left out (codexWorkerChoices.ts). '' when none.
export function openAiWorkersNote(project: Project): string {
  try {
    const accounts = listProviderAccounts()
    const id = project.workerAccount || project.chatAccount
    if (!id || !accounts.some((x) => x.id === id)) return ''
    // Only the chat's own account (not the project's workers account): a Claude worker name goes to the Claude bundle.
    const line = codexWorkerModelsLine(codexModelsFor(id), accounts.find((x) => x.id === id)?.label || 'the OpenAI account', undefined, { chatOnly: !project.workerAccount })
    return line ? `
${line}` : ''
  } catch {
    return ''
  }
}
codexWorkerDesk.openAiWorkersNote = openAiWorkersNote

// A user's continuation keeps the original account, model and Codex conversation.
// It bypasses automatic pause holds, like the thread composer's other user input.
// Main-process edit controller only. Neither agent arguments nor prompt prose
// can enter this path or change its task/account authorization.
export async function startEditedWorker(record: SentRecord, oldId: string, revised: string, assignment: EditAssignment, qqTaskId = record.qqTaskId, images = record.images): Promise<string> {
  const project = findProject(record.projectId)
  const old = getActivity(project.id).runs.find((r) => r.id === oldId && r.workerModelJob === record.job && r.editReplaced && r.endedAt)
  if (!old) throw Error('The original bound worker has not stopped. No replacement was started.')
  const { validateEditAssignment } = await import('./sentMessageWorker')
  await validateEditAssignment(record, assignment)
  updateState(() => {
    const p = findProject(project.id)
    if (!Object.hasOwn(p.workerModelJobs ?? {}, record.job)) throw Error('The task’s saved model permission is unavailable.')
    p.workerModelJobs![record.job] = [...p.workerModelJobs![record.job], { worker: assignment.worker, account: assignment.account, model: assignment.model, codexEffort: assignment.codexEffort }]
    p.workerAccountJobs = { ...p.workerAccountJobs, [record.job]: [...(p.workerAccountJobs?.[record.job] ?? []), { worker: assignment.worker, account: assignment.account }] }
  })
  const { orchestratorOptions } = await import('./orchestrator')
  const pictures = images.length ? savePictures(images, { projectId: project.id, job: record.job, agentId: old.id }) : []
  if (pictures.length !== images.length) throw Error('The replacement’s pictures could not be prepared. No replacement was started.')
  const prompt = `Continue the same task after the user saved an edit and explicitly selected this replacement. The original worker ${old.id} has stopped. Preserve existing artifacts and inspect current files before continuing. Do not redo completed work or launch a duplicate.\n\nRevised request:\n${revised}\n\nPrevious work context:\n${record.original}\nLast activity: ${record.checkpoint || old.now || ''}\nExisting files: ${(old.files ?? []).join(', ')}\n${old.plan ? `Existing plan: ${JSON.stringify(old.plan)}\n` : ''}${pictures.map((p) => `Attached picture: ${p}`).join('\n')}`
  let next: string | undefined
  const result = await runWorker(project, { subagent_type: assignment.worker, description: old.task, prompt, model: assignment.model }, (account, runId) => orchestratorOptions(project, async (tool, input, o) => {
    return chat.askChatPermission(project.id, tool, input, { ...o, agentID: runId }) ?? { behavior: 'deny', message: 'This worker needs an explicit permission answer.' }
  }, { account }), { record, assignment, qqTaskId, images, started: (id) => { next = id }, current: () => {
    const p = findProject(record.projectId)
    return (!record.state || record.state === 'replacing') && record.owner === JSON.stringify([p.id, p.path, p.chatAccount ? 'codex' : p.chatProvider ? 'own' : 'claude', p.chatAccount || p.chatProvider || accountOf(p)]) && (!record.binding || JSON.stringify(chat.sentMessageBinding(record.projectId)) === JSON.stringify(record.binding))
  } })
  if (result.isError) throw Error(result.content.map((c) => c.text).join('\n') || 'The replacement did not start.')
  if (!next) throw Error('The replacement did not acknowledge startup. The original worker remains stopped.')
  updateExternalRun(project.id, next, { workerModelJob: record.job, qqTaskId, submittedRequest: record.submittedRequest ?? old.submittedRequest ?? null })
  return next
}

export async function resumeCodexHelper(project: Project, run: AgentRun, prompt: string, images: string[], current: () => boolean, attempt?: ThreadAttempt): Promise<void> {
  refuseIfShredding(project.id) // Shred project (shredGate.ts): nothing new starts for it
  if (!run.account) throw new Error('This Codex helper has no saved account. Your message is still queued.')
  const credential = getProviderCredential(run.account)
  if (credential.method !== 'subscription') throw new Error('This helper needs its original ChatGPT account. Your message is still queued.')
  let threadId = run.codexThreadId ?? codexThreadFor(run.id)
  if (!threadId) {
    const file = findCodexRollout({ home: credential.codexHome, startedAt: run.startedAt, projectPath: project.path, task: run.task })
    threadId = file ? parseRolloutName(path.basename(file))?.threadId : undefined
  }
  if (!threadId) throw new DeliveryRefused('The saved Codex conversation could not be found. Your message is still queued; retry when it is available.', true)
  const model = run.codexModel ?? codexModelsFor(run.account).find((m) => `Codex ${m.name}` === run.model)?.id
  if (!model) throw new Error('The original Codex model could not be identified. Your message is still queued.')
  const account = await (await import('./accountContinuation')).codexContinuationAccount(run.account, model)
  if (!current()) throw new Error('The queued continuation changed; no account was moved.')
  if (account !== run.account) {
    const target = getProviderCredential(account)
    if (target.method !== 'subscription') throw new Error('The next account cannot resume this conversation.')
    const { copyCodexConversation } = await import('./codexAccountContinuationCore')
    await copyCodexConversation({ fromHome: credential.codexHome, toHome: target.codexHome, projectPath: project.path, threadId, startedAt: run.startedAt, current })
    if (!current()) throw new Error('The queued continuation changed. No second worker was started.')
  }
  const result = await runCodexWorker(project, { worker: run.worker, task: run.task, prompt, attempt, model, effort: run.codexEffort ?? run.effort },
    { account, source: 'manual', ownSession: true }, accountName(accountOptions(), account), true, { run, threadId, images, current })
  if (result.isError) throw new Error(result.content.map((c) => c.text).join('\n'))
}

// After a restart (helperHost.ts): an OpenAI helper whose Codex kept running on the helper host is taken back by this
// window, on the same account, model and conversation: its guard and tools are set up afresh and its relays point at
// them, and its runner attaches to the running Codex (no new process, no new turn, no catch-up helper). False: nothing
// to take back (no saved account or model).
export async function reattachCodexHelper(project: Project, run: AgentRun, conn: HostConnection, rec: HostedRecord): Promise<boolean> {
  // Shred project (shredGate.ts): a helper of a project being shredded is ended on the host, never taken back.
  if (isShredding(project.id)) {
    stopOwnSessionWorker(run.id)
    return false
  }
  if (!run.account) return false
  const model = run.codexModel ?? codexModelsFor(run.account).find((m) => `Codex ${m.name}` === run.model)?.id
  if (!model) return false
  const threadId = String(rec.resumeId || rec.meta?.threadId || run.codexThreadId || codexThreadFor(run.id) || '')
  // A Stop holds (stopHold.ts; the review's C-R1): stopped before or while it is taken back, it is never attached; its
  // engine is ended on the host and the run keeps its stopped end.
  const held = () => {
    const fresh = getActivity(project.id).runs.find((r) => r.id === run.id)
    return !fresh || heldByStop(fresh) || !!fresh.archived
  }
  const endOnHost = () => {
    if (rec.state !== 'exited') void conn.request('kill', { sid: rec.id }).catch(() => {})
    return false
  }
  if (held()) return endOnHost()
  const result = await runCodexWorker(project, { worker: run.worker, task: run.task, prompt: '', model, effort: run.codexEffort ?? run.effort },
    { account: run.account, source: 'manual', ownSession: true }, accountName(accountOptions(), run.account), true, { run, threadId, images: [], current: () => !held(), attach: { conn, rec } })
  if (result.isError) {
    if (held()) return endOnHost()
    throw new Error(result.content.map((c) => c.text).join(' '))
  }
  return true
}

// The owner wrote to a finished Codex helper whose conversation can't be reached (threadDirect.ts startFresh,
// docs/owner-last-word.md): a fresh Codex helper of the same type, on the same account, model and effort, with
// the same task identity, starts with its notes and the owner's message. Its new run id, linked to the old run.
export async function startFreshCodexHelper(project: Project, old: AgentRun, prompt: string, pictures: string[] = [], attempt?: ThreadAttempt): Promise<string> {
  refuseIfShredding(project.id) // Shred project (shredGate.ts): nothing new starts for it
  if (!old.account) throw new Error('This Codex helper has no saved account.')
  const p = { ...liveProject(project), activeWorkerModelJob: old.workerModelJob, activeQQTaskId: old.qqTaskId }
  const model = old.codexModel ?? codexModelsFor(old.account).find((m) => `Codex ${m.name}` === old.model)?.id
  let newId: string | undefined
  // It carries the old run's task on from its start (its thread, and Stage 5b C5's copy of the project, are the task's).
  const result = await runCodexWorker(p, { worker: old.worker, task: old.task, prompt, pictures, attempt, carriesOn: old.id, ...(model ? { model } : {}), ...(old.effort ? { effort: old.effort } : {}) },
    { account: old.account, source: 'manual', ownSession: true }, accountName(accountOptions(), old.account), true, undefined, undefined, undefined, (id) => { newId = id })
  if (result.isError) throw new Error(result.content.map((c) => c.text).join('\n'))
  if (!newId) throw new Error('The fresh helper did not start.')
  updateExternalRun(p.id, newId, { continues: old.id, continuesWhy: FRESH_HELPER_WHY, submittedRequest: old.submittedRequest ?? null })
  return newId
}

// ---- A custom tab's helpers (tabAbilitiesCore.ts; the rule: TOOL-26) ----

// The helper types a tab may start in this project: exactly the ones it is handed (tabHelperTypes), so a listed Fable
// reviewer can always start.
export const tabWorkerNames = (project: Project): string[] => tabHelperTypes(workerPolicyOf(liveProject(project))).map((w) => w.name)

// Every account by name and kind, and whether it can take a helper now. Names only reach the tab; the id stays here.
// provider "credit": Evani Cloud credit or a paid API key, where money is spent (src/shared/tabAbilities.ts providerAccountKind).
export function tabAccountChoices(): { id: string; name: string; provider: 'claude' | 'openai' | 'credit' | 'own'; usable: boolean }[] {
  const options = accountOptions()
  const kind = tabAccountKindOf()
  return options.map((a) => ({
    id: a.id,
    name: accountName(options, a.id),
    provider: kind(a.id),
    usable: a.status !== 'signed-out'
  }))
}

// Each account's kind for a tab: a subscription (claude, openai), money spent (credit), or your own server (own).
function tabAccountKindOf(): (id: string) => 'claude' | 'openai' | 'credit' | 'own' {
  const openai = new Map(listProviderAccounts().map((a) => [a.id, a.method]))
  // A Claude API-key account is paid per use (src/shared/claudeKeys.ts): money spent.
  const claudeKeys = new Set(claudeKeyAccountIds())
  const views = providerViews()
  const provider = new Map([...views, ...cloudModelAccountViews(views).filter((v) => v.cloudParentId)].map((v) => [v.id, providerAccountKind(v)]))
  return (id) => (claudeKeys.has(id) ? 'credit' : openai.has(id) ? openAiAccountKind(String(openai.get(id))) : provider.has(id) ? provider.get(id)! : isOpenAiAccount(id) ? 'openai' : isModelProviderId(id) ? 'own' : 'claude')
}

// Did this helper's Threads run use an account that costs money? Its turns' usage then counts against the tab's money cap.
export function tabRunCredit(projectId: string, agentId: string): boolean {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  return !!run?.account && tabAccountKindOf()(run.account) === 'credit'
}

// What a tab's `accounts` ability lists: account and model names, whether each is signed in, and the helper types.
// Never an id, an email, a folder, a key or a token.
export function tabAccountList(project: Project): { accounts: { name: string; kind: 'claude' | 'openai' | 'credit'; signedIn: boolean; models: string[]; choices?: TabModelChoice[] }[]; workers: TabHelperType[] } {
  const options = accountOptions()
  const roster = rosterFor(workerPolicyOf(liveProject(project)))
  const claudeModels = [...new Set(roster.map((w) => workerRunOf(w).label || String(w.model)))]
  const kind = tabAccountKindOf()
  const providers = new Map([...providerViews(), ...cloudModelAccountViews(providerViews()).filter((v) => v.cloudParentId)].map((v) => [v.id, v]))
  const accounts = options
    .filter((a) => kind(a.id) !== 'own')
    .map((a) => {
      const k = kind(a.id) as 'claude' | 'openai' | 'credit'
      const openai = isOpenAiAccount(a.id)
      let models: string[] = claudeModels
      let choices: TabModelChoice[] | undefined
      if (providers.has(a.id)) models = providers.get(a.id)!.models.map((m) => providers.get(a.id)!.modelLabels?.[m] || m)
      else if (openai) {
        try {
          models = codexWorkerModels(codexModelsFor(a.id)).map((m) => m.name || m.id)
          // What a tab start can run on this account: Auto-mode models that are on, with the efforts that are on.
          if (k === 'openai') choices = tabModelChoices(codexModelsFor(a.id))
        } catch {
          models = []
        }
      }
      return { name: accountName(options, a.id), kind: k, signedIn: a.status !== 'signed-out', models, ...(choices ? { choices } : {}) }
    })
  // The helper types from the registry (tabHelperTypes): Fable is among them while a Fable is on in Settings. Each carries
  // model_identity, its model as family@major.minor read from the exact model id it starts on (the label only when that
  // id can't be read), so a tab knows the version of every type (Evani.commons signs no guess: docs/custom-tabs.md).
  return { accounts, workers: tabHelperTypes(workerPolicyOf(liveProject(project)), (modelId, label) => modelIdentity(modelId) ?? modelIdentity(label)) }
}

// The newest helper of the thread a tab's replacement carries on (a carry-on joins its thread's head).
function continuesHead(projectId: string, runId: string): string {
  const g = groupThreads([...getActivity(projectId).runs]).find((t) => t.segments.some((s) => s.id === runId))
  return g?.head.id ?? runId
}

// Start a helper for a custom tab: the normal worker start (its Threads row, the computer queue, placement in the Claude
// bundle, the model gate, its rules), with no orchestrator turn behind it. Its permission cards are the ones a helper
// driven from its thread raises; its turn's end goes to the tab (tabAgentSink.ts), not to the orchestrator.
// A start held for room in the Claude bundle answers with retryAfterMs: the tab tries it again then (its busy answer,
// reason 'room'); nothing is handed to the orchestrator.
export async function startTabWorker(project: Project, o: { tabId: string; plain?: boolean; worker: string; title: string; prompt: string; topic?: string; model?: string; effort?: string; account?: string; openAiByOwner?: boolean; creditByOwner?: boolean; request?: SubmittedRequest; continues?: string; placement?: string; requireWorkspace?: boolean; signal?: AbortSignal; claim(runId: string): void }): Promise<{ ok: true; agentId: string } | { ok: false; error: string; retryAfterMs?: number; paused?: true }> {
  const shredWhy = shredRefusal(project.id) // Shred project (shredGate.ts): nothing new starts for it
  if (shredWhy) return { ok: false, error: shredWhy }
  if (o.account && isOpenAiAccount(o.account) && !o.openAiByOwner) return { ok: false, error: 'Work on an OpenAI account needs the owner’s own Yes on the tab’s card.' }
  if (o.account && (isModelProviderId(o.account) || claudeKeyAccountIds().includes(o.account)) && !o.creditByOwner) return { ok: false, error: 'Work on an Evani Cloud or paid-key account spends money and needs the owner’s own Yes on the tab’s card.' }
  const { orchestratorOptions } = await import('./orchestrator')
  const { helperStepAsking } = await import('./threadDirect')
  let agentId = ''
  let held = false
  let paused = false
  const r = await runWorker(
    liveProject(project),
    { subagent_type: o.worker, description: o.title, prompt: o.prompt, ...(o.topic ? { topic: o.topic } : {}), ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) },
    (account, runId, providerModel) => orchestratorOptions(liveProject(project), helperStepAsking(liveProject(project), runId), { account, ...(providerModel ? { providerModel } : {}) }),
    undefined,
    undefined,
    { tabId: o.tabId, requireWorkspace: o.requireWorkspace, signal: o.signal, ...(o.plain ? { plain: true } : {}), ...(o.account ? { account: o.account } : {}), ...(o.openAiByOwner ? { openAiByOwner: true } : {}), ...(o.request ? { request: o.request } : {}), ...(o.continues ? { continues: continuesHead(project.id, o.continues) } : {}), ...(o.placement ? { placement: o.placement } : {}), claim: (id) => { agentId = id; o.claim(id) }, held: () => { held = true }, paused: () => { paused = true } }
  )
  const words = r.content.map((c) => c.text).join('\n')
  // The thread it would carry on is paused (F-61): a wait, like a start held for room, never a failed try.
  if (paused && !agentId) return { ok: false, error: words, retryAfterMs: PAUSED_THREAD_RETRY_MS, paused: true }
  if (held && !agentId) return { ok: false, error: words || 'There is no room in your Claude bundle for it yet.', retryAfterMs: claudeHoldRetryMs() }
  if (r.isError || !agentId) return { ok: false, error: words || 'It did not start.' }
  return { ok: true, agentId }
}

// ---- Stage 6 T11: the engines the owner uses, for the post-update conformance smoke (conformanceEngines.ts) ----
// Claude when a Claude account is signed in, OpenAI when an OpenAI account is, a model of the owner's own when one is added,
// Evani Cloud when its models are listed.
setEnginesInUseFinder(() => {
  const out: Engine[] = []
  const claude = accountOptions().filter((a) => !isOpenAiAccount(a.id) && !isModelProviderId(a.id))
  if (claude.some((a) => a.status !== 'signed-out')) out.push('claude')
  if (openAiOptions().some((a) => a.status === 'signed-in')) out.push('codex')
  const views = providerViews()
  if (views.some((v) => !v.managedCloud && v.models.length)) out.push('local')
  if (views.some((v) => v.managedCloud && v.models.length)) out.push('cloud')
  return out
})

// ---- Stage 6 T6: the start check and hand_off (capabilityStart.ts) ----

// Every model the owner allows for this worker type, each with its capability record and where it runs: the worker's own
// Claude model (the Claude bundle places it), each OpenAI account's first allowed model, and each model of the owner's own
// and Evani Cloud model set to Auto (a Manual one needs the owner's own pick; Off never). A model of the owner's own
// carries what its sized tool set holds.
function capabilityCandidates(project: Project, worker: string): Candidate[] {
  const p = liveProject(project)
  const out: Candidate[] = []
  const def = workerByName(worker)
  const claudeModel = def ? workerRunOf(def).model : ''
  const options = accountOptions()
  const claude = options.filter((a) => !isOpenAiAccount(a.id) && !isModelProviderId(a.id))
  if (claudeModel && claude.length) {
    out.push({ caps: capabilitiesOf({ engine: 'claude', model: claudeModel, label: claudeLabel(claudeModel), chromeOn: chromeEnabled(p) }), ref: { kind: 'claude', account: accountOf(p) }, allowed: modelAllowed(claudeModel, false) && claude.some((a) => a.status !== 'signed-out') })
  }
  for (const a of openAiOptions()) {
    let models: CodexModel[] = []
    try { models = codexWorkerModels(codexModelsFor(a.id)) } catch { models = [] }
    const m = models.find((x) => modelAllowed(x.id, false))
    if (m) out.push({ caps: capabilitiesOf({ engine: 'codex', model: m.id, label: m.name || m.id }), ref: { kind: 'codex', account: a.id, model: m.id }, allowed: a.status === 'signed-in' })
  }
  let tools: ToolDef[] | null = null
  const helperTools = (): ToolDef[] => (tools ??= workerVibedeckTools(p) as unknown as ToolDef[])
  for (const v of providerViews()) {
    for (const model of v.models) {
      const caps = providerRecord(v.id, model, v.managedCloud === true)
      const mode = v.modelModes?.[model] ?? 'auto'
      out.push({
        caps, ref: v.managedCloud ? { kind: 'cloud', cloudModel: model } : { kind: 'local', account: v.id, model },
        allowed: mode === 'auto' && !v.inactiveModels?.includes(model) && caps.tools,
        ...(caps.engine === 'local' ? { sized: (tool: string) => sizedHas(helperTools(), caps, tool) } : {})
      })
    }
  }
  return out
}

// A start result with the start check's line first (a refusal stays as it is).
type ToolResultLike = { content: { type: 'text'; text: string }[]; isError?: boolean }
function withStartLine(r: ToolResultLike, line: string): ToolResultLike {
  if (r.isError) return r
  const [first, ...rest] = r.content
  return { ...r, content: first ? [{ ...first, text: `${line}\n\n${first.text}` }, ...rest] : [{ type: 'text', text: line }] }
}
const startedRunId = (r: ToolResultLike): string | undefined => r.content.map((c) => c.text ?? '').join('\n').match(/worker id (\S+?)\)/)?.[1]

// Tests only: a helper's own Claude Code session is not started; `fn` is told what would start (its run, worker, task, the
// whole first message it would get, account and model). null: the real start.
export interface SessionStartSeen { projectId: string; runId: string; worker: string; task: string; prompt: string; account: string; model?: string; effort?: string; provider?: string }
let sessionStartForTests: ((s: SessionStartSeen) => void) | null = null
export function setSessionStartForTests(fn: ((s: SessionStartSeen) => void) | null): void {
  sessionStartForTests = fn
}

// Tests only: the moved start itself (a stand-in world has no Claude Code to start), with the arguments and account it got.
let movedStart: ((args: RunWorkerArgs, how: CapabilityStart) => Promise<ToolResultLike>) | null = null
export function setMovedStartForTests(fn: ((args: RunWorkerArgs, how: { force?: { account: string } }) => Promise<ToolResultLike>) | null): void {
  movedStart = fn
}

// The start check at a start (MODELS-047, WORKERS-031): null when the model can do the task (or the switch isn't on);
// else the start on the nearest model that can, with its line, or, when no allowed model can, the plain line before
// anything starts.
async function capabilityMove(project: Project, p: Project, args: RunWorkerArgs, optionsFor: OwnSessionOptionsFor, worker: string, task: string, prompt: string, target: Capabilities): Promise<ToolResultLike | null> {
  // Off: nothing is worked out (today's start, exactly).
  if (capabilityMode() === 'off') return null
  let pictures = false
  try { pictures = submissionImagesForJob(p.id, p.activeWorkerModelJob, true).length > 0 && taskNeedsImages(task, prompt) } catch { pictures = false }
  // The helper's whole list, built only when a tool the brief names has to be weighed for a model of the owner's own.
  let tools: ToolDef[] | null = null
  const decision = startCheck(p.id, worker, { role: 'helper', task, prompt, pictures }, { caps: target, ...(target.engine === 'local' ? { sized: (n: string) => sizedHas((tools ??= workerVibedeckTools(p) as unknown as ToolDef[]), target, n) } : {}) })
  if (decision.kind === 'go') return null
  if (decision.kind === 'none') {
    log(`start check: nothing started for "${task}" (${decision.missing.map((m) => m.need).join(', ')})`)
    return text(decision.line, true)
  }
  const ref = decision.to.ref
  const next: RunWorkerArgs = { ...args }
  delete next.cloud_model
  delete next.model
  if (ref.kind === 'cloud') next.cloud_model = ref.cloudModel
  else if (ref.model) next.model = ref.model
  const how: CapabilityStart = { ...(ref.kind === 'cloud' ? {} : { force: { account: ref.account } }), checked: true }
  const r = (movedStart ? await movedStart(next, how) : await runWorker(project, next, optionsFor, undefined, how)) as ToolResultLike
  if (!r.isError) {
    const runId = startedRunId(r)
    log(`start check: "${task}" started on ${decision.to.caps.label} instead of ${target.label}`)
    if (runId) capabilityTimeline(p.id, runId, 'account.moved', decision.line, { capability: { from: target.label, to: decision.to.caps.label, missing: decision.missing.map((m) => m.need) } })
    chat.postNotice(p.id, decision.line)
  }
  return withStartLine(r, decision.line)
}

// The start check's and hand_off's sources (capabilityStart.ts): every model the owner allows, and how a handed-over step
// starts (the same start run_worker_on_account makes, as the orchestrator, in the caller's job). Exported for the tests.
export function registerCapabilities(): void {
  setCapabilitySources({ candidates: (projectId, worker) => { const p = getState().projects.find((x) => x.id === projectId); return p ? capabilityCandidates(p, worker) : [] }, toolNames: () => servedTools().map((t) => t.name) })
  setHandOffDesk({
    caller: (projectId, extra) => {
      const runId = handOffCallerOf(projectId, extra)
      if (!runId || runId === 'orchestrator') return null
      const run = getActivity(projectId).runs.find((r) => r.id === runId)
      if (!run) return null
      const project = getState().projects.find((x) => x.id === projectId)
      const caps = runRecord(run, {
        chromeOn: !!project && chromeEnabled(project),
        openAi: isOpenAiAccount,
        codexRuntime: onCodexRuntime(runId) && codexRuntimeMode() === 'on'
      })
      return { runId, worker: run.worker, task: run.task, caps }
    },
    start: async (projectId, o) => {
      const project = getState().projects.find((x) => x.id === projectId)
      const optionsFor = ownSessionOptionsFor(projectId)
      if (!project || !optionsFor) return { ok: false, why: 'this project’s orchestrator isn’t running, so no helper can start now.' }
      const ref = o.to.ref
      const args: RunWorkerArgs = {
        subagent_type: o.from.worker,
        description: `Handed over: ${o.step.length > 60 ? `${o.step.slice(0, 59)}…` : o.step}`,
        prompt: [`This step was handed over from the task “${o.from.task}” because ${o.from.caps.label} ${o.needs.replace(/^needs /, 'needed ')}.`, '', `Your step: ${o.step}`, ...(o.details ? ['', `What you need to know: ${o.details}`] : []), '', 'Do only this step, then report as usual.'].join('\n'),
        job: o.from.runId,
        ...(ref.kind === 'cloud' ? { cloud_model: ref.cloudModel } : ref.model ? { model: ref.model } : {})
      }
      const r = (await withCaller(callerOf(projectId, undefined), () => runWorker(project, args, optionsFor, undefined, { ...(ref.kind === 'cloud' ? {} : { force: { account: ref.account } }), checked: true }))) as ToolResultLike
      if (r.isError) return { ok: false, why: r.content.map((c) => c.text ?? '').join(' ').trim() || 'the start was refused.' }
      const runId = startedRunId(r)
      return { ok: true, ...(runId ? { runId } : {}) }
    },
    timeline: (projectId, runId, line, data) => capabilityTimeline(projectId, runId, 'plan.changed', line, data),
    tell: (projectId, runId, line, ask) => {
      if (!ask) { chat.postNotice(projectId, line); return }
      // Once, as the helper's own request to its orchestrator (askOrchestrator.ts): it may ask the owner one decision.
      void askOrchestratorFor(projectId, runId, line).catch((e) => log(`couldn't tell the orchestrator about a hand-off: ${(e as Error).message}`))
    }
  })
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerWorkerAccount(handle: Handle): void {
  registerHelperBudget({
    now: Date.now,
    limits: () => getState().settings.helperLimits,
    runs: projectId => getActivity(projectId).runs,
    save: updateExternalRun,
    stop: (projectId, id, reason) => {
      if (!stopOwnSessionWorker(id)) return
      updateExternalRun(projectId, id, { routeNote: reason })
      noticeOnce(projectId, reason)
    }
  })
  registerCapabilities()
  // Stage 6 T8 (on): an OpenAI helper's start call gets the same answer a Claude helper's does.
  setHelperStartAnswer(() => (oneStartOn() ? ONLY_ORCHESTRATOR_STARTS : null))
  // Stage 6 T8: the stopped-copy check's modules, loaded a little after start-up (not on its path) while the switch runs.
  setTimeout(() => { if (oneStartMode() !== 'off') void deadCopyChecksReady() }, 5_000).unref?.()
  // Stage 5 S3: what the start ids could not settle by themselves (a missing ticket, a swapped pair), for a support look.
  try { setBindingLog((what, error) => log(`start ids (${what}): ${error}`)) } catch { /* a stand-in activity (tests) */ }
  setWorkerModelSource(project => {
    if (!project.chatProvider) return {}
    const view = providerViews().find(v => v.id === project.chatProvider || v.aliases?.includes(project.chatProvider!))
    const session = providerSessionFor(project.chatProvider, project.chatProviderModel)
    return { model: 'error' in session ? project.chatProviderModel : session.model,
      modelProvider: { id: project.chatProvider, name: view?.name || 'Custom model', managedCloud: view?.managedCloud === true } }
  })
  setWorkerAccountHandlers({ run: runWorker, guard: async (project, asked) => {
    // Carry on by reference (ORCH-31, carryOnRef.ts): every check below reads the start as the stored brief it stands for,
    // exactly as a typed carry-on (the owner's Stop, a second start of the same task, the link to the old thread).
    const expanded = asked?.hook_event_name === 'PreToolUse' ? expandHookInput(project.id, asked) : { input: asked }
    if ('error' in expanded) return deny(expanded.error)
    const input = expanded.input
    // The owner's card choice of model for a waiting task (run_worker_on_account owner_card + task): the tool itself starts
    // nothing (ownerModelSwitch.ts checks the card and the task's own pick-up carries it), so no start check applies.
    if (input?.hook_event_name === 'PreToolUse' && /(?:^|__)run_worker(?:_on_account)?$/.test(String(input.tool_name ?? '')) && input.tool_input?.owner_card && input.tool_input?.task && !input.agent_id) return {}
    // Stage 6 T8: an orchestrator's start, by any name. A copy of its task whose helper's turn has ended never blocks it
    // (on: its end is recorded before today's checks look; shadow: only worked out), and the shadow notes where the one tool
    // would start an Agent call's helper beside where today's tools do.
    const launch = input?.hook_event_name === 'PreToolUse' && LAUNCH_TOOLS.includes(input?.tool_name) && !input.agent_id && !input.tool_input?.resume
    const agentCall = launch && (input.tool_name === 'Agent' || input.tool_name === 'Task')
    let dead: Awaited<ReturnType<typeof settleDeadCopies>> = { lines: [], copy: 'none' }
    if (launch && oneStartMode() !== 'off') {
      const ti = input.tool_input ?? {}
      await deadCopyChecksReady()
      const key = deadKey(project.id, launchTask(ti))
      const now = settleDeadCopies(project, ti, namedOf(ti))
      // activity.ts may have settled an Agent call's copy a moment ago (agentCallRefused): its lines wait for this answer.
      dead = { lines: [...(agentCall ? takeDeadLines(project.id, launchTask(ti)) : []), ...now.lines], copy: now.copy === 'none' && settledNow.has(key) ? 'ended' : now.copy }
      if (!agentCall) keepDeadLines(project.id, launchTask(ti), dead.lines)
    }
    const out = guard(project, input)
    if (agentCall) noteStartShadow('claude-code', agentFacts(project, input, dead.copy))
    const started = await startRedirected(project, input, out)
    if (started) return started
    // T8 (3), on: an Agent call the guard lets through starts inside the orchestrator's session: T6's start check first.
    const refused = (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision === 'deny'
    // A start the guard let through while a finished thread of this request has similar words (C21): a note, as context.
    const earlier = agentCall && !refused ? finishedEarlier(project, input.tool_input) : undefined
    const withContext = (o: object, lines: string[]): object => {
      if (!lines.length) return o
      const h = (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput
      return { ...o, hookSpecificOutput: { hookEventName: 'PreToolUse', ...(h ?? {}), additionalContext: [h?.additionalContext, ...lines].filter(Boolean).join(' ') } }
    }
    if (agentCall && !refused && oneStartOn()) {
      const moved = await inSessionStartCheck(project, input)
      if (moved) return moved
      if (dead.lines.length && !Object.keys(out).length) return withContext(out, [...dead.lines, ...(earlier ? [earlier] : [])])
    }
    // An Agent start the guard let through, on a request recovered from the store: one line in the chat.
    if (agentCall && !refused) noteRecoveredStart(project, input.tool_input)
    return withContext(out, earlier ? [earlier] : [])
  } })
  setAgentCallRefused((project, asked) => {
    // A reference is read as the brief it stands for (ORCH-31); one with nothing stored is refused (the guard says why).
    const expanded = expandHookInput(project.id, asked)
    if ('error' in expanded) return true
    const input = expanded.input
    // Stage 6 T8: this runs before the guard (the chain's bookkeeping comes first), so a stopped copy is settled here too.
    if (oneStartMode() !== 'off' && !input.agent_id && !input.tool_input?.resume) {
      const settled = settleDeadCopies(project, input.tool_input ?? {}, namedOf(input.tool_input))
      if (settled.lines.length) {
        const key = deadKey(project.id, launchTask(input.tool_input))
        keepDeadLines(project.id, launchTask(input.tool_input), settled.lines)
        settledNow.add(key)
        setTimeout(() => settledNow.delete(key), 60_000).unref?.()
      }
    }
    const original = submittedRequestForJob(project.id, liveProject(project).activeWorkerModelJob, true)
    // The same launches the guard checks (a worker's own helper or a resume keeps its parent's request).
    const launching = !input.agent_id && !input.tool_input?.resume
    if (launching && bindingRefusal(project, input.tool_input, input.tool_use_id ? String(input.tool_use_id) : undefined)) return true
    if (launching && recoveredDuplicate(project, input.tool_input)) return true
    if (launching && continuationRefused(project, input.tool_input, true)) return true
    if (launching && picksRefused(project, input.tool_input)) return true
    if (original && orchestratorExecutionDenial(String(input.tool_name ?? ''), original.text)) return true
    const d = decisionForCall(project, input)
    if (d?.openAiRefused) return true
    if (d?.modelRefused || d?.placementHold || d?.routeDeny || d?.ownSession) return true
    if (helperBudget?.enabled()) return true
    // T8 (3), on: T6's start check moves it to another model (a session of its own) or starts nothing: refused here too.
    return oneStartOn() && inSessionWouldMove(project, input)
  })
  // A worker automatic routing moved: the reason on its Threads row.
  setRouteNote((projectId, worker, task) => routes.noteFor(projectId, task, worker, Date.now()))
  // The worker's account control in Threads: an account id, or null for automatic.
  handle('worker:setAccount', (projectId: string, runId: string, choice: string | null) => {
    const id = choice ? String(choice) : null
    if (id && !accountOptions().some((a) => a.id === id)) throw new Error('That account isn’t in Evani.App any more.')
    return setRunAccountChoice(String(projectId), String(runId), id)
  })
  // "Run this project on <an OpenAI account>" (the chat header): its workers run there as Codex
  // agents, the chat stays on Claude (src/shared/projectAccounts.ts). null: back on its Claude account.
  handle('project:setWorkerAccount', (projectId: string, accountId: string | null) => setProjectWorkerAccount(String(projectId), accountId ? String(accountId) : null))
  // The Codex model those workers use (the chat box's Workers menu). null: the account's default (its newest Astra).
  handle('project:setWorkerModel', (projectId: string, model: string | null) => setProjectWorkerModel(String(projectId), model ? String(model) : null))
}

export function setProjectWorkerAccount(projectId: string, accountId: string | null): AppState {
  const project = findProject(projectId)
  if ((project.workerAccount || null) === accountId) return getState()
  // A model provider of your own: workers only, each in a Claude Code session of its own pointed at it.
  if (accountId && isModelProviderId(accountId)) {
    const v = [...providerViews(), ...cloudModelAccountViews(providerViews())].find((x) => x.id === accountId)
    if (!v) throw new Error('That model of your own isn’t saved in Evani.App any more.')
    const why = providerUnusable(v)
    if (why) throw new Error(`${v.name} can’t run this project’s workers: ${why}`)
    const keep = providerModelFor(v, v.cloudParentId ? v.models[0] : undefined)
    if (!keep) throw new Error('No models are enabled for this connection. Enable one in Settings > Chat & agents > Models.')
    const state = updateState((s) => {
      const p = s.projects.find((x) => x.id === project.id)
      if (!p) return
      p.workerAccount = accountId
      p.workerModel = keep
      p.workerModelUserSelected = !!v.cloudParentId
    })
    log(`${project.name}: workers run on ${accountId} (your own model)`)
    return state
  }
  let models: CodexModel[] = []
  if (accountId) {
    const a = listProviderAccounts().find((x) => x.id === accountId)
    if (!a) throw new Error('That account isn’t in Evani.App any more.')
    const why = openAiUnusable(a)
    if (why) throw new Error(`${a.label} can’t run this project’s workers: ${why}`)
    models = codexModelsFor(accountId)
  }
  const next = workerSettingFor(accountId, project.workerModel, models)
  const state = updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (!p) return
    delete p.workerAccount
    delete p.workerModel
    delete p.workerModelUserSelected
    Object.assign(p, next)
  })
  log(`${project.name}: workers ${accountId ? `run on ${accountId} (Codex)` : 'back on its Claude account'}`)
  // Its models when they aren't known yet (one short read, no quota), so the chat box can list them.
  if (accountId && !models.length) void readCodexUsage(accountId, true).catch(() => {})
  return state
}

export function setProjectWorkerModel(projectId: string, model: string | null): AppState {
  const project = findProject(projectId)
  // Workers on a model provider of your own: one of its models (null: its first).
  if (isModelProviderId(project.workerAccount)) {
    const v = [...providerViews(), ...cloudModelAccountViews(providerViews())].find((x) => x.id === project.workerAccount)
    if (!v) throw new Error('That model of your own isn’t saved in Evani.App any more.')
    if (model && !v.models.includes(model)) throw new Error(`${v.name} doesn’t have ${model}. Add it with model_provider_add first.`)
    if (model && !modelAllowed(model, true, accountModelToggles(currentToggles(), v.modelModes, v.disabledModelEfforts))) throw new Error('That model is Off for this account.')
    const selected = providerModelFor(v, model)
    if (!selected) throw new Error('No models are enabled for this connection.')
    return updateState((s) => {
      const p = s.projects.find((x) => x.id === project.id)
      if (!p) return
      p.workerModel = selected
      p.workerModelUserSelected = !!model
    })
  }
  const account = project.workerAccount ? listProviderAccounts().find((x) => x.id === project.workerAccount) : undefined
  if (model && model !== project.workerModel) {
    if (!account) throw new Error('This project’s workers run on Claude: choose an OpenAI account for them first.')
    const why = workerModelProblem(model, codexModelsFor(account.id), account.label)
    if (why) throw new Error(why)
  }
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === project.id)
    if (!p) return
    p.workerModelUserSelected = !!model
    if (model) p.workerModel = model
    else delete p.workerModel
  })
}

// An Evani.commons seat's account (by the name its route gives) that can't take work now (3 Dec 2026, Evani.Dev columns
// 216-230): why, in the words a start would be refused with (shared/codexUsage.ts codexCapacity), and when its plan is
// expected to have room again (codexRoomAgainAt; null when nothing says). null while it has room, or when nothing fresh says
// (the start reads its usage again itself), or for anything but a signed-in ChatGPT account. Read only: nothing is spent.
export function workshopAccountRoom(name: string): { why: string; until: number | null } | null {
  const a = tabAccountChoices().find((x) => x.name === name)
  if (!a || a.provider !== 'openai' || !isOpenAiAccount(a.id)) return null
  const usage = listProviderAccounts().find((x) => x.id === a.id)?.usage
  const now = Date.now()
  const capacity = codexCapacity(usage, now)
  if (capacity.state !== 'unavailable') return null
  return { why: capacity.reason ?? 'Its Codex allowance is used up', until: codexRoomAgainAt(usage, now) }
}

// The Evani.commons Workshop's other models (2 Dec 2026, src/main/commons/workshopModels.ts): each signed-in ChatGPT
// account's models a tab may start (the ones on in Settings, as tabAccountList's choices), and each model provider's or
// Evani Cloud model a tab may start ('credit' only: a local "own" server can't be started by a tab), with whether it can
// do agent work and see pictures (its capability record, never the model's own word) and whether it spends money. Names
// only: the start finds the account by that name (tabAbilitiesCore startNow). Picking one spends nothing.
export function workshopModelSources(): { openai: { account: string; models: { id: string; name: string; efforts: string[]; images: boolean }[] }[]; providers: { account: string; model: string; label: string; spends: boolean; tools: boolean; images: boolean }[] } {
  const choices = tabAccountChoices()
  const nameOf = new Map(choices.map((a) => [a.id, a]))
  const openai: { account: string; models: { id: string; name: string; efforts: string[]; images: boolean }[] }[] = []
  for (const a of choices) {
    if (a.provider !== 'openai' || !a.usable || !isOpenAiAccount(a.id)) continue
    try {
      const models = tabModelChoices(codexModelsFor(a.id)).map((m) => ({ id: m.id, name: m.name, efforts: [...m.efforts], images: capabilitiesOf({ engine: 'codex', model: m.id, label: m.name }).imagesIn === true }))
      if (models.length) openai.push({ account: a.name, models })
    } catch {
      /* this account's models can't be read now */
    }
  }
  const providers: { account: string; model: string; label: string; spends: boolean; tools: boolean; images: boolean }[] = []
  const views = providerViews()
  for (const v of [...views.filter((x) => !x.managedCloud), ...cloudModelAccountViews(views).filter((x) => x.cloudParentId)]) {
    const a = nameOf.get(v.id)
    if (!a || !a.usable || a.provider !== 'credit' || v.chatOnly) continue
    const model = providerModelFor(v, v.cloudParentId ? v.models[0] : undefined)
    if (!model) continue
    const caps = capabilitiesOf({ engine: v.managedCloud || v.cloudParentId ? 'cloud' : 'local', model, label: v.modelLabels?.[model] || model, caps: providerCapabilities(v, model) })
    providers.push({ account: a.name, model, label: v.modelLabels?.[model] || (v.cloudParentId ? v.name : model), spends: true, tools: caps.tools === true, images: caps.imagesIn === true })
  }
  return { openai, providers }
}
