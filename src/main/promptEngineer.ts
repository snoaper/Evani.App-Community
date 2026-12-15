// Vibe prompt engineer (Settings > General, and the ✨ toggle by the message box).
//
// When it's on and you send a message that asks for work, the orchestrator
// doesn't get it straight away. First a call on this chat's orchestrator model,
// active account and effort (no tools) reads your words
// with a little project context (recent threads,
// next steps, the top-level files, package.json, the last few chat turns and
// the project's glossary) and returns a plain restatement, an engineering
// brief, its assumptions and a few questions (promptEngineerCore.ts). The chat
// shows that as a "Prompt engineer" card; you answer, tick or cross, edit, and
// then:
//   Confirm & start          the orchestrator gets your words plus the
//                            confirmed brief, answers and rejected assumptions
//                            (queued if Claude is busy)
//   Ask again                re-run with your answers (at most twice)
//   Send my original wording send what you typed, as if it were off
//   Cancel                   drop the card; your words go back in the box
//
// When it's on, nothing you type skips it (owner's rule, 2026-10-24; src/shared/promptEngineerGate.ts):
// steers while Claude works, queued messages, pictures, short replies and questions all get a card, and
// the engineer's own reply never sends your words as they were. Only slash commands (/compact…) go
// straight on. A failed or slow call is tried 3 times (120 s each), then the card shows the error with
// Try again; your words are never sent on their own. Scheduled runs, messages forwarded from another
// project with "Send to …" (handoffControl.ts), agents' messages and card answers go straight to the
// queue and never come through here.
//
// For other code in the main process (e.g. the "Hey Evani" voice listener):
//
//   engineerPrompt(projectId, text, { source: 'voice' })
//     Send `text` the way the composer does: a card when the prompt engineer
//     is on for that project and the text asks for work, otherwise straight to
//     the orchestrator (through the queue, so it waits if Claude is busy).
//     Resolves to { action: 'card', cardId } or { action: 'sent' }. The card
//     shows in that project's chat; nothing else is needed.
//     Options: images, mode ('steer' | 'queue', default 'steer'), force (card
//     even when it's off or the text looks like a question).
//   promptEngineerEnabled(projectId)  whether it's on for that project.
//
// The renderer can do the same with window.api.engineerPrompt(projectId, text, images, mode, source).

import { createHash, randomUUID } from 'node:crypto'
import { restoreBlobs, stringifyWithBlobs } from '../shared/blobRefs'
import fs from 'node:fs'
import { holdMemory } from './memoryGuardCore'
import { createSaveQueue } from './saveQueueCore'
import { QUIT_SAVE_MS, saveThread } from './saveThreadCore'
import path from 'node:path'
import { raiseBrief, settleBrief } from './attentionSpots'
import { app, type WebContents } from 'electron'
import { accountEntries } from '../shared/aiAccounts'
import type { AppState, ImageAttachment, MessageQueue, SendMode } from '../shared/types'
import { chipImages, cleanChips } from '../shared/dropFiles'
import { continuationOnly, greetingOnly } from '../shared/conversationIntent'
import { checkImages, MAX_SENT_IMAGES } from '../shared/imageAttach'
import {
  briefToText,
  composeEngineered,
  extraText,
  mergeGlossary,
  suggestedWorker,
  parseEngineered,
  type EngineerAnswers,
  type EngineerCard,
  type EngineerCost,
  type EngineerResult,
  type EngineerSource,
  type GlossaryEntry,
  type StoredCard
} from '../shared/promptEngineer'
import {
  buildPrompt,
  engineerArgs,
  engineerInput,
  engineerReply,
  engineerRunSettings,
  engineerTimeoutMs,
  estimateUsage,
  readProjectFiles,
  roundStats,
  runEngineer,
  timeoutMessage,
  validateEngineerRun,
  workerEstimates,
  type EngineerContext
} from './promptEngineerCore'
import { ENGINEER_MAX_ROUNDS, ENGINEER_RETRY_DELAY_MS, engineerFailure, engineerGate, shouldRetryEngineer } from '../shared/promptEngineerGate'
import { refreshEngineerModels, savedEngineerModels } from './promptEngineerModels'
import { claudeRunsThroughShell } from './claude'
import { bundleHelperAccount, runModel } from './runModel'
import { pauseGate } from './pauseGateCore'
import { logAppError } from './health'
import { accountOf } from './accountDirs'
import { listAccounts } from './accounts'
import { briefAccountLine } from '../shared/workerAccount'
import { cardCodexModel, openAiAccountOption, pickedOpenAi, workerModelChoices } from '../shared/projectAccounts'
import { chosenCloudModelAccount } from '../shared/cloudModelAccounts'
import { providerViews, providerSessionFor } from './modelProviderTool'
import { isModelProviderId } from '../shared/modelProviders'
import type { ProviderAccountInfo } from '../shared/providers'
import { codexAccountCandidates, codexModelsFor, listProviderAccounts } from './providerAccounts'
import * as chat from './chat'
import { isNotSentNote, placeSentItems, sentItemIds, sentItemPlace } from '../shared/sentPlace'
import { goalOf } from '../shared/projectGoal'
import { queue } from './queueControl'
import { queueForWindow } from './queueViewCore'
import { getActivity, onActivityChange, pendingPromptDelegations, updateExternalRun } from './activity'
import { findProject, getNextSteps, getState, updateState } from './store'
import { usageReference } from './nextsteps'
import { allowedModels, rosterFor, userRoster, workerByName, workerRunOf, workerPolicyOf, workerLabel } from '../shared/workers'
import { accountModelToggles, modelEffortOn, modelAllowed, requireModelAllowed, togglesOf } from '../shared/modelToggles'
import { researchFirstOf } from '../shared/research'
import { qqLoopOf, qqRoundsOf, qqRoundsFromBrief } from '../shared/qqLoop'
import { conceptReviewOf } from '../shared/conceptReview'
import { fiveWhysOf } from '../shared/fiveWhys'
import { tmsAvailableIn, tmsSkillOf, tmsTargetOf, tmsUserWords } from '../shared/tmsSkill'
import { emeshEngineerNote, emeshLineOf, withEmesh, type EmeshPcFacts, type EmeshStatus } from '../shared/emesh'
import { emeshDirCandidates, probeEmesh, thisPc } from './emeshProbeCore'
import { egmOf } from '../shared/egm'
import { hiddenTabsFor } from '../shared/projectTabs'
import { issueQQTask, qqTaskOf } from './qqConsent'
import { qqChoicesFrom, qqPicksOfCard, withQQPicks } from './qqReviewChoices'
import { qqAutoVisualPick, qqMakerName, qqReviewSettingsOf, qqVisualWork } from '../shared/qqReviewKinds'
import { claudeCapacityText } from '../shared/claudeUsage'
import { phoneWorkerOk, type PhoneHelperView } from '../shared/phoneHelper'
import { sideSessionProvider } from '../shared/ownModel'
import { createPromptStagesRuntime, syncStageOwner } from './promptStagesRuntimeCore'
import { safetyGuideFor } from './safety'
import { journal } from './workJournal'
import { bindPromptStages, promptStagesChanged } from './promptStagesBridge'
import { onViewFilesChanged, promptArtifact, promptArtifactForView, warmPromptArtifacts, worktreeFileHome, worktreeFileLost, worktreeFileMerged } from './promptStageFiles'
import { track } from './lagWatchCore'
import { addinsOf } from '../shared/addins'
import { recordHelperUsage } from './projectCosts'
import { issueWorkerModelJob } from './workerModelJobs'
import { lostWorkerPick } from '../shared/chosenWorker'
import { getProviderModelGroups } from './providerModelSettings'
import { resolveEngineerRoute, type EngineerRoute } from '../shared/promptEngineerRoute'
import { accountCandidates } from './accountCandidates'
import { modelReadingIn, usable, whyNotUsable, type AccountReading } from '../shared/accountPolicy'
import { usageWorkerChoice } from '../shared/promptEngineer'
import { jobSubmissionId } from '../shared/projectSync'
import { usagePauses } from './usagePauseControl'
import { bindSentMessages, putSentWorkerUpdate } from './sentMessageBridge'
import { createSentMessageEdits, sameAssignment, UNSENT_GRACE_MS, type SentRecord } from './sentMessageEditsCore'
import { briefSummary, chooseTitle } from '../shared/promptSmartTitle'
import type { EditAssignment, SaveSentEdit, SentEditDraft, SentMessageView } from '../shared/sentMessageEdits'
import { stripMentionNote, withMentionNotes } from '../shared/mentions'
import { mentionThreadsFor, rememberSentViews } from './mentionThreads'
import { userProjects } from '../shared/assistant'
import { answeredRequestFor, approvedByCard, bindAnswerLinker, bindForwardedLinker, bindMovedJobLinker, bindOwnJobLinker, bindScheduledLinker, bindCompletionRequests, ownJobFor, bindLaunchRecovery, bindRequestBriefs, bindRequestIds, bindRequestMarks, completionInputIds, conversationalInput, scheduleMarkFor, submittedRequestForJob, type LaunchRecovery } from './completionRequestBridge'
import { permissionMarkOf, requestMarkWith, switchedJobMark, unreadMark, type PermissionMark } from '../shared/jobPermission'
import { launchOrphan, readInEarlierTurn, recoverRequest, requestForJob, servedRequest, type WorkThread } from './completionRequestCore'
import { promptKey } from '../shared/promptGroups'
import { archiveFor } from '../shared/archiveKey'
import { betterRequest, matchWords, requestMatchText } from '../shared/requestMatch'
import { bindGamePolicyRequests } from './gameEnginePolicyBridge'
import { requestInProject, type SubmittedRequest } from '../shared/submittedRequest'
import { sentEditsWanted } from './sentEditsAudienceCore'

// The model and effort always follow the account/chat orchestrator.
// Resolve each round again; the time limit grows with the effective effort.
export const MAX_ROUNDS = ENGINEER_MAX_ROUNDS // the first call plus two "Ask again"
const MAX_CALLS = 300 // call log kept for Settings
const MAX_CARDS = 20 // per project

let ui: WebContents | null = null

export function setPromptEngineerUi(webContents: WebContents): void {
  ui = webContents
}

// ---- Storage (userData/prompt-engineer.json) ----
// Each project's glossary, the cards still open (so they survive a restart)
// and a log of what each call cost.

export interface EngineerCallLog extends EngineerCost {
  projectId: string
  ok: boolean
}

interface EngineerFile {
  submissions: SentRecord[]
  glossary: Record<string, GlossaryEntry[]> // by project id
  cards: StoredCard[]
  calls: EngineerCallLog[] // newest first
}

let data: EngineerFile | null = null
const dataFile = () => path.join(app.getPath('userData'), 'prompt-engineer.json')

// Big pictures live beside the store, one file each (src/shared/blobRefs.ts): the
// store itself stays small enough to save without holding up the app.
const blobDir = () => path.join(app.getPath('userData'), 'prompt-engineer-images')
const blobIds = new Map<string, string>() // a picture's data -> its file id (no re-hashing)
const blobsOnDisk = new Set<string>()
function readBlob(id: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(blobDir(), `${id}.b64`), 'utf8')
    blobIds.set(text, id)
    blobsOnDisk.add(id)
    return text
  } catch {
    return undefined
  }
}
function encodeData(): string {
  const seen = new Set<string>()
  const json = stringifyWithBlobs(load(), (picture) => {
    seen.add(picture)
    let id = blobIds.get(picture)
    if (!id) blobIds.set(picture, (id = createHash('sha256').update(picture).digest('hex')))
    if (!blobsOnDisk.has(id)) {
      // On the save thread too, so it is on disk before the store that names it (writes there go in order), and a
      // drive that holds it doesn't hold the app. One that fails is written again with the next save.
      const blob = id
      blobsOnDisk.add(blob)
      void saveThread().write(path.join(blobDir(), `${blob}.b64`), picture, { durable: true }).done.then((r) => { if (!r.ok) blobsOnDisk.delete(blob) })
    }
    return id
  })
  // Pictures no longer in the store aren't held in memory for it.
  for (const picture of blobIds.keys()) if (!seen.has(picture)) blobIds.delete(picture)
  return json
}
// Picture files nothing refers to any more (their prompts are gone), tidied once at load.
function pruneBlobs(used: ReadonlySet<string>): void {
  try {
    for (const name of fs.readdirSync(blobDir())) {
      const id = /^([a-f0-9]{16,128})\.b64$/.exec(name)?.[1]
      if ((id && !used.has(id)) || name.endsWith('.tmp')) fs.rmSync(path.join(blobDir(), name), { force: true })
    }
  } catch {
    // No pictures folder yet.
  }
}

function load(): EngineerFile {
  if (!data) {
    try {
      const saved = JSON.parse(fs.readFileSync(dataFile(), 'utf8'))
      pruneBlobs(restoreBlobs(saved, readBlob))
      data ={ glossary: saved.glossary ?? {}, cards: saved.cards ?? [], calls: saved.calls ?? [], submissions: Array.isArray(saved.submissions) ? saved.submissions : [] }
      for (const r of data.submissions) if (r.state === 'running' || r.state === 'replacing') { r.state = 'finished'; r.note = 'Previous app session ended' }
      // A call that was running when Evani.App closed never finished.
      for (const card of data.cards) if (card.state === 'thinking') Object.assign(card, { state: 'error', error: 'Evani.App closed while the prompt engineer was working.' })
    } catch {
      data = { glossary: {}, cards: [], calls: [], submissions: [] }
    }
  }
  return data!
}

// Saves are batched: at most one write a second, and whatever is waiting written straight away when Evani.App quits
// (flushPromptEngineer). A worker's start or end used to rewrite the whole store on the spot, sometimes several
// times, holding up the app (lag fix, 2026-10-22). The write goes through the save queue (saveQueueCore.ts: one write
// under way and, behind it, only "save again") on the app's save thread (saveThreadCore.ts): 16 Nov 2026, this
// file's rename on the main thread was held by the drive for 35 s, freezing Evani.App, and a new write with its own
// copy started every second behind it. Flushed to the disk before the rename: the sent-message records and the
// glossary must survive a power cut (a rename without it can leave a file of zero bytes, 12 Nov 2026).
const SAVE_MS = 1000
let saveTimer: ReturnType<typeof setTimeout> | undefined
// Bumped by every change to the saved records (save) and to a project's activity or stages
// (queueSentEdits): a kept list of sent-message views (sentViewList) is only reused while unchanged.
let viewsGeneration = 0
const projectViewsGeneration = new Map<string, number>()
function viewsChanged(projectId?: string): void {
  if (projectId === undefined) viewsGeneration++
  else projectViewsGeneration.set(projectId, (projectViewsGeneration.get(projectId) ?? 0) + 1)
}
const engineerSaves = createSaveQueue<'store'>({
  snapshot: () => encodeData(),
  write: (_key, json) => saveThread().write(dataFile(), json, { durable: true }).done.then((r) => {
    if (!r.ok) throw new Error(r.error ?? 'not saved')
    return true
  }),
  onError: (_key, e, failures) => {
    if (failures === 1 || failures % 10 === 0) console.warn(`[prompt-engineer] Couldn't save the sent messages (${failures}× so far: ${(e as Error)?.message ?? e}); trying again shortly`)
  }
})
function save(): void {
  viewsChanged()
  if (saveTimer) return
  saveTimer = setTimeout(writeSoon, SAVE_MS)
  saveTimer.unref?.()
}
function writeSoon(): void {
  saveTimer = undefined
  engineerSaves.request('store')
}
// Write now whatever is waiting (quitting, or a test that reads the file), behind any write under way so it lands
// last, and wait for it at most QUIT_SAVE_MS: a drive that holds it can't hold the quit for long.
export function flushPromptEngineer(limitMs = QUIT_SAVE_MS): void {
  if (!data || (!saveTimer && !engineerSaves.busy().length)) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  engineerSaves.settled('store')
  const thread = saveThread()
  const w = thread.write(dataFile(), encodeData(), { durable: true })
  const r = thread.waitSync(w.id, limitMs)
  if (r !== 'written') console.warn(`[prompt-engineer] ${r === 'timeout' ? `Evani.App closed before the drive took the newest save of the sent messages (waited ${Math.round(limitMs / 1000)} s)` : "Evani.App couldn't save the sent messages while closing"}; the copy on disk is the one saved before it.`)
}

// Trusted same-provider conversation move only. Carry the existing authorization
// and request IDs; explicit per-worker accounts/models and approval answers stay intact.
export function prepareClaudeAccountMove(projectId: string, from: string, to: string): (moved?: boolean) => void {
  const p = findProject(projectId)
  const owner = (account: string) => JSON.stringify([p.id, p.path, 'claude', account])
  const oldOwner = owner(from)
  const records = load().submissions.filter(r => r.projectId === projectId && r.owner === oldOwner)
  const states = new Map(records.map(r => [r.id, r.state]))
  return (moved = true) => {
    const nextOwner = owner(moved ? to : from)
    for (const r of records) {
      r.owner = nextOwner
      if (r.submittedRequest?.owner === oldOwner) r.submittedRequest = { ...r.submittedRequest, owner: nextOwner }
      // Its stage record follows (the stage key holds the owner): otherwise every stage lookup throws.
      syncStageOwner(r)
      if (states.get(r.id) === 'running' && r.note === 'Conversation closed or account changed') r.state = 'running'
      r.binding = undefined
    }
    for (const run of getActivity(projectId).runs) if (run.submittedRequest?.owner === oldOwner) {
      const explicit = run.accountChoiceProvenance || run.accountChoice || p.workerAccount || p.workerClaudeAccount
        || p.workerAccountJobs?.[run.workerModelJob || '']?.some(c => !c.worker || c.worker === run.worker)
      const native = !run.workerSessionId && !run.codexThreadId && !run.modelProvider && !explicit && (!run.account || run.account === from)
      updateExternalRun(projectId, run.id, { submittedRequest: { ...run.submittedRequest, owner: nextOwner }, ...(native ? { account: moved ? to : from } : {}) })
    }
    save(); flushPromptEngineer()
  }
}
if (typeof app?.on === 'function') app.on('before-quit', () => { try { flushPromptEngineer() } catch { /* best effort while quitting */ } })
// Exiting without a quit (a test, a crash path): a short wait only.
process.on('exit', () => { try { flushPromptEngineer(2_000) } catch { /* best effort while exiting */ } })

const projectIfPresent = (projectId: string) => getState().projects.find(p => p.id === projectId)
const ownerOfProject = (p: ReturnType<typeof findProject>): string => {
  return JSON.stringify([p.id, p.path, p.chatAccount ? 'codex' : p.chatProvider ? 'own' : 'claude', p.chatAccount || p.chatProvider || accountOf(p)])
}
const submissionOwner = (projectId: string): string => ownerOfProject(findProject(projectId))
// Retained submissions can outlive a project or its account selection. Reading
// that history must not turn a lifecycle notification into an Unknown project
// exception, or attach old work to a newly selected account.
const currentSubmissionProject = (r: SentRecord) => {
  const p = projectIfPresent(r.projectId)
  return p && r.owner === ownerOfProject(p) ? p : undefined
}
// What a request is about, for matching a task to it (src/shared/requestMatch.ts).
const requestWords = (r: SentRecord, request: SubmittedRequest) => matchWords(requestMatchText({ text: request.text, briefTitle: (r.brief ?? briefSummary(r.card?.result?.brief))?.title, title: r.title }))
const RECENT_REQUESTS = 20
// The newest live threads of this account's open requests (`ids`), newest first, for the launch binding.
const workThreads = (projectId: string, owner: string, ids: ReadonlySet<string>): WorkThread[] => {
  const archives = projectIfPresent(projectId)?.promptArchives
  return getActivity(projectId).runs
    .filter(r => !r.archived && r.submittedRequest?.projectId === projectId && r.submittedRequest.owner === owner && ids.has(r.submittedRequest.submissionId) && !archiveFor(archives, promptKey(r.submittedRequest)))
    .slice(0, RECENT_REQUESTS)
    .map(r => ({ task: r.task, request: r.submittedRequest!, startedAt: r.startedAt }))
}
bindCompletionRequests((projectId, job, launching, task) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const records = load().submissions
  const owner = ownerOfProject(project)
  const message = (id: string) => chat.itemsFrom(projectId, id)[0]
  let bound: SentRecord[] = []
  if (launching) {
    const ids = completionInputIds(projectId)
    // What the model read is an earlier turn's (completionRequestCore.ts readInEarlierTurn): the launch
    // is attached by what it is about (launchRecovery), never to that request by default.
    if (readInEarlierTurn(ids, job, project.activeWorkerModelJob)) return undefined
    if (ids) {
      // The inputs the model has read: the one for the active task, else the newest
      // that isn't a question or chat (a mid-turn brief not yet read), else the newest.
      const binding = chat.sentMessageBinding(projectId)
      bound = ids.flatMap((id) => {
        const matches = records.filter((r) => r.projectId === projectId && r.owner === owner && r.id === id && r.binding && JSON.stringify(r.binding) === JSON.stringify(binding) && !r.suspended)
        return matches.length === 1 ? matches : []
      })
      if (!bound.length) return undefined
      job = (bound.find((r) => job !== undefined && r.job === job) ?? bound.findLast((r) => !conversationalInput(r.id)) ?? bound.at(-1)!).job
    }
  }
  const current = requestForJob(records, projectId, owner, job, message)
  if (!launching || !task || !current) return current
  // A new task serves the request it is about (completionRequestCore.ts servedRequest); the turn's
  // request stays when nothing matches better.
  const own = records.filter(r => r.projectId === projectId && r.owner === owner)
  const currentRecord = own.find(r => r.id === current.submissionId)
  const withRequest = (r: SentRecord) => { const request = requestForJob(records, projectId, owner, r.job, message); return request && request.submissionId === r.id ? { request, words: requestWords(r, request) } : undefined }
  const runs = getActivity(projectId).runs
  const served = new Set(runs.map(r => r.submittedRequest?.submissionId).filter(Boolean))
  const inScope = (r: SubmittedRequest | null | undefined): r is SubmittedRequest => !!r && r.projectId === projectId && r.owner === owner
  return servedRequest({
    task, current,
    currentWords: currentRecord ? requestWords(currentRecord, current) : matchWords(current.text),
    inputs: bound.flatMap(r => withRequest(r) ?? []),
    // Runs are kept newest first (activity.ts unshift): the first RECENT_REQUESTS are the newest. The
    // old slice(-N).reverse() took the oldest N, so a helper started a moment ago was never a sibling.
    siblings: runs.filter(r => r.workerModelJob === job && !r.archived && inScope(r.submittedRequest)).slice(0, RECENT_REQUESTS).flatMap(r => {
      const rec = own.find(s => s.id === r.submittedRequest!.submissionId)
      return rec ? [{ task: r.task, request: r.submittedRequest!, words: requestWords(rec, r.submittedRequest!) }] : []
    }),
    // Never one still waiting in the queue (completionRequestCore.ts launchOrphan).
    orphans: own.slice(-RECENT_REQUESTS).reverse().filter(r => launchOrphan(r, served)).flatMap(r => withRequest(r) ?? []),
    threads: workThreads(projectId, owner, new Set(own.filter(r => !r.suspended).map(r => r.id)))
  })
}, request => {
  const matches = load().submissions.filter(r => r.id === request.submissionId && r.projectId === request.projectId && r.owner === request.owner && currentSubmissionProject(r))
  return matches.length === 1 ? checkImages(matches[0].images, MAX_SENT_IMAGES) : undefined
})
// A launch whose turn has no request attached (the conversation closed or restarted, or Evani.App
// started the turn itself): the request the work belongs to, recovered from the submission store
// and the threads (completionRequestCore.ts recoverRequest), never by asking the user to resend.
// Only this account's open requests: never an archived, suspended or other account's one.
// `matchOnly`: only a request the words name (a thread of the same work, or two shared words), no fallback.
const launchRecovery = (projectId: string, job: string | undefined, task?: string, matchOnly = false): LaunchRecovery => {
  const project = projectIfPresent(projectId)
  if (!project) return { blocker: 'none' }
  const records = load().submissions
  const owner = ownerOfProject(project)
  const message = (id: string) => chat.itemsFrom(projectId, id)[0]
  const archived = (r: SubmittedRequest) => !!archiveFor(project.promptArchives, promptKey(r))
  const realTask = (r: SubmittedRequest) => !greetingOnly(r.text) && !continuationOnly(r.text)
  const suspended = new Set(records.filter(r => r.suspended).map(r => r.id))
  const usable = (r: SubmittedRequest | undefined): r is SubmittedRequest => !!r && realTask(r) && !suspended.has(r.submissionId)
  const recent = records.filter(r => r.projectId === projectId && r.owner === owner && !r.suspended).slice(-RECENT_REQUESTS).reverse().flatMap(r => {
    const request = requestForJob(records, projectId, owner, r.job, message)
    return usable(request) && request.submissionId === r.id ? [{ request, words: requestWords(r, request) }] : []
  })
  const open = recent.filter(c => !archived(c.request))
  const byId = new Map(open.map(c => [c.request.submissionId, c.request]))
  // The newest threads (runs are kept newest first; slice(-N).reverse() took the oldest N).
  const threads = workThreads(projectId, owner, new Set(byId.keys())).map(t => ({ ...t, request: byId.get(t.request.submissionId)! }))
  const activeRequest = job ? requestForJob(records, projectId, owner, job, message) : undefined
  const active = !matchOnly && usable(activeRequest) && !archived(activeRequest) ? activeRequest : undefined
  // The request the user's own card answer named or approved (completionRequestBridge.ts noteUserAnswer), while it is
  // still this account's, open and not archived: only for the work the card asked about (answeredRequestFor), and that
  // work goes there first. Other work in that turn is matched as usual, else filed by itself (never under the card).
  const fit = (r: SubmittedRequest | undefined): SubmittedRequest | undefined => r && r.projectId === projectId && r.owner === owner && usable(r) && !archived(r) ? r : undefined
  const approved = matchOnly ? undefined : fit(approvedByCard(projectId, task))
  if (approved) return { request: { ...approved } }
  // A start Evani.App already filed as a job of its own (completionRequestBridge.ts fileOwnJob): the same job again.
  const own = matchOnly ? undefined : fit(ownJobFor(projectId, task))
  if (own) return { request: { ...own } }
  const chosen = matchOnly ? undefined : fit(answeredRequestFor(projectId, task))
  const request = recoverRequest({ task, active, chosen, threads, requests: open })
  if (request) return { request: { ...request } }
  const gone = task ? betterRequest(matchWords(task), new Set<string>(), recent.filter(c => archived(c.request)).map(c => ({ key: c.request, words: c.words }))) : undefined
  return gone ? { blocker: 'archived', archived: gone.text.replace(/\s+/g, ' ').trim().slice(0, 80) } : { blocker: 'none' }
}
bindLaunchRecovery((projectId, job, task) => launchRecovery(projectId, job, task))
// A request by its id (Stage 5 S3, startBinding.ts): its saved record, whatever account it was sent on (a job is
// the project's), with its token (the model and account permissions that follow its helpers) and task id.
bindRequestIds((projectId, submissionId) => {
  if (!projectIfPresent(projectId)) return undefined
  const records = load().submissions
  const r = records.find(x => x.id === submissionId && x.projectId === projectId)
  if (!r) return undefined
  const request = r.submittedRequest ?? requestForJob(records, projectId, r.owner, r.job, (id) => chat.itemsFrom(projectId, id)[0])
  if (!request || request.submissionId !== r.id || request.projectId !== projectId) return undefined
  return { request: { ...request }, ...(r.job ? { workerModelJob: r.job } : {}), ...(r.qqTaskId ? { qqTaskId: r.qqTaskId } : {}), ...(r.suspended ? { suspended: true } : {}) }
})
// The mode a request was made in (OWN-13; the fourth review's S2): its own record's. Undefined: none kept.
bindRequestMarks((projectId, submissionId) => {
  const r = load().submissions.find(x => x.id === submissionId && x.projectId === projectId)
  return r ? permissionMarkOf(r.permission) : undefined
})
// The mark a new request keeps: the chat's mode now, or (a schedule's run) the schedule's. A schedule's mark that can't
// be read is kept as unreadable, so its helpers ask first (activity.ts permissionMarkForStart); a chat mode that can't
// be read keeps none (its helpers take the live mode at their start, as before).
// `jobCeo`: the owner picked "CEO" in the message box for this one request: it alone is marked CEO mode (OWN-13; his
// words, 2026-11-21: "the safety condition is specific to the job"); the project's switch and other jobs are untouched.
const requestMarkFor = (projectId: string, schedule?: string, jobCeo = false): { permission?: PermissionMark } => {
  const kept = schedule ? scheduleMarkFor(projectId, schedule) : undefined
  if (kept === null) return { permission: unreadMark(Date.now()) }
  const mark = requestMarkWith(kept ?? chat.requestMarkNow(projectId), jobCeo, Date.now())
  if (jobCeo) {
    console.log(`[ceo] a request of project ${projectId.slice(0, 8)} is marked CEO mode for its job only (the owner's pick in the message box)`)
    chat.jobCeoPicked(projectId)
  }
  return mark ? { permission: mark } : {}
}
/**
 * The owner switched a running job's CEO mode on its thread (jobCeoSwitch.ts): its request's own mark follows, so a
 * fresh helper the orchestrator starts for it later starts in the same mode. False: no such request here.
 */
export function setRequestCeo(projectId: string, submissionId: string, on: boolean): boolean {
  const r = load().submissions.find(x => x.id === submissionId && x.projectId === projectId)
  if (!r) return false
  const cur = permissionMarkOf(r.permission)
  if (cur === null) return false // unreadable: stays as it is (its helpers ask first)
  r.permission = switchedJobMark(cur, on, Date.now(), chat.chatPermissionMode(projectId))
  save()
  return true
}
// A request's full confirmed message (its saved text is only the owner's words): the 5 Whys switch
// lives there (rootCause.ts). Its own record only: same project, owner and submission.
bindRequestBriefs((request) => load().submissions.find(r => r.id === request.submissionId && r.projectId === request.projectId && r.owner === request.owner)?.text)
// The user answered the orchestrator's card in a turn with no request attached (askUserControl.ts):
// the open request the answer's words name, else the answer becomes a request of its own (the
// user's say-so, saved like a typed one), so the next helper start links to it.
// A message the owner forwarded here from another project on his click (completionRequestBridge.ts noteForwardedInput):
// his words open a request of their own here, saved like a typed one, so the helpers its turn starts are filed under it.
bindForwardedLinker((projectId, from, words) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const owner = ownerOfProject(project)
  const id = randomUUID(), job = issueWorkerModelJob(projectId, [])
  const text = `Forwarded from ${from.replace(/\s+/g, ' ').trim().slice(0, 80)} (the owner's own message, sent here on his click): ${words.trim().slice(0, 4000)}`
  const submittedRequest = { submissionId: id, projectId, owner, text }
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation: { request: submittedRequest, research: 'off', concept: false }, text, images: [], ...requestMarkFor(projectId) })
  try {
    const binding = chat.sentMessageBinding(projectId)
    if (binding) sentEdits().delivered(projectId, id, binding)
    if (binding) chat.attachRequestToTurn(projectId, id)
  } catch { /* the request stands; its reply ages out with the turn */ }
  return { ...submittedRequest }
})
// How a job Evani.App files by itself begins (bindOwnJobLinker): never the owner's words.
const OWN_JOB_TEXT = 'Job of its own, filed by Evani.App'
bindAnswerLinker((projectId, _job, question, answer) => {
  const project = projectIfPresent(projectId)
  if (!project || !answer.trim()) return undefined
  const named = launchRecovery(projectId, undefined, answer, true).request
  // Never a job Evani.App filed by itself: the owner's answer is his word and is kept as a request of its own.
  if (named && !named.text.startsWith(OWN_JOB_TEXT)) return named
  const owner = ownerOfProject(project)
  const id = randomUUID(), job = issueWorkerModelJob(projectId, [])
  const text = `Answer to "${question.replace(/\s+/g, ' ').trim().slice(0, 200)}": ${answer.trim()}`
  const submittedRequest = { submissionId: id, projectId, owner, text }
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation: { request: submittedRequest, research: 'off', concept: false }, text, images: [], ...requestMarkFor(projectId) })
  const binding = chat.sentMessageBinding(projectId)
  if (binding) sentEdits().delivered(projectId, id, binding)
  // No message of its own carries it, so the turn that reads it marks its reply finished (else it never ages out).
  if (binding) chat.attachRequestToTurn(projectId, id)
  return { ...submittedRequest }
})
// A schedule's run (ASK-16, completionRequestBridge.ts noteScheduledInput): the open request its words name (the same
// word match as a card answer, no model call), else a request of its own, saved like a card answer's, so its helpers
// start under it and the run never stops to ask which request it is for.
bindScheduledLinker((projectId, name, prompt) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const words = `${name} ${prompt}`.trim()
  if (!words) return undefined
  const named = launchRecovery(projectId, undefined, words, true).request
  if (named) return named
  const owner = ownerOfProject(project)
  const id = randomUUID(), job = issueWorkerModelJob(projectId, [])
  const text = `Scheduled run "${name.replace(/\s+/g, ' ').trim().slice(0, 120)}": ${prompt.trim().slice(0, 4000)}`
  const submittedRequest = { submissionId: id, projectId, owner, text }
  // The mode the schedule was set up in, not the chat's mode when it fires (OWN-13; the fourth review's S2).
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation: { request: submittedRequest, research: 'off', concept: false }, text, images: [], ...requestMarkFor(projectId, name) })
  const binding = chat.sentMessageBinding(projectId)
  if (binding) sentEdits().delivered(projectId, id, binding)
  // No message of its own carries it, so the turn that reads it marks its reply finished (else it never ages out).
  if (binding) chat.attachRequestToTurn(projectId, id)
  return { ...submittedRequest }
})
// A worker start no request of the owner's can be found for (completionRequestBridge.ts fileOwnJob, ASK-27): a new job of
// its own named from the worker's description, saved like a schedule's run, and one line in the chat saying so. Its text
// says plainly it is Evani.App's filing, not the owner's words, so nothing reads it as his approval; its mode is the
// chat's own now (never wider). `archived`: an archived request its words matched, which stays archived.
bindOwnJobLinker((projectId, task, archived) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const owner = ownerOfProject(project)
  const id = randomUUID(), job = issueWorkerModelJob(projectId, [])
  const name = task.replace(/\s+/g, ' ').trim().slice(0, 200)
  const text = `${OWN_JOB_TEXT} (no request of the owner's was attached to this start; these are not the owner's words): ${name}`
  const submittedRequest = { submissionId: id, projectId, owner, text }
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation: { request: submittedRequest, research: 'off', concept: false }, text, images: [], ...requestMarkFor(projectId) })
  // Saved: the filing stands even if the turn's bookkeeping below can't be done (no conversation open, say).
  try {
    const binding = chat.sentMessageBinding(projectId)
    if (binding) sentEdits().delivered(projectId, id, binding)
    if (binding) chat.attachRequestToTurn(projectId, id)
  } catch { /* its reply then ages out with the turn, as any request's */ }
  const clip = name.length > 80 ? `${name.slice(0, 77)}…` : name
  const gone = archived ? ` It looked like your archived request "${archived.length > 60 ? `${archived.slice(0, 57)}…` : archived}", which stays archived.` : ''
  try { chat.postNotice(projectId, `Evani.App filed "${clip}" as a new job of its own, because no request of yours was attached to it.${gone}`) } catch { /* the line is a courtesy; the filing stands */ }
  return { ...submittedRequest }
})
// A task moved out of the request it was misfiled under (thread_edit move_out): a job of its own, as above, with no chat
// line (the move is logged on the thread) and words saying where it came from.
bindMovedJobLinker((projectId, task, from) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const owner = ownerOfProject(project)
  const id = randomUUID(), job = issueWorkerModelJob(projectId, [])
  const name = task.replace(/\s+/g, ' ').trim().slice(0, 200)
  const text = `${OWN_JOB_TEXT} (the orchestrator moved this task out of ${from ? `request ${from}` : 'the request'} it was filed under by mistake; these are not the owner's words): ${name}`
  const submittedRequest = { submissionId: id, projectId, owner, text }
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation: { request: submittedRequest, research: 'off', concept: false }, text, images: [], ...requestMarkFor(projectId) })
  try {
    const binding = chat.sentMessageBinding(projectId)
    if (binding) sentEdits().delivered(projectId, id, binding)
  } catch { /* the job stands */ }
  return { ...submittedRequest }
})
bindGamePolicyRequests((projectId, job, submissionId) => {
  const project = projectIfPresent(projectId)
  if (!project) return undefined
  const owner = ownerOfProject(project)
  const records = load().submissions.filter(r => r.projectId === projectId && r.owner === owner && r.job === job && r.id === submissionId && !r.suspended)
  if (records.length !== 1) return undefined
  const record = records[0], original = requestForJob(records, projectId, owner, job, id => chat.itemsFrom(projectId, id)[0])
  const revision = record.revisions.at(-1)
  return original ? { ...original, text: revision?.text ?? original.text } : undefined
})
let sentController: ReturnType<typeof createSentMessageEdits> | undefined
// Built off the path of the change (getSentMessageViews: files ready, then a slice at a time); a list
// that finishes after a newer one for the same project isn't sent, so the window never goes back.
const editsSent = new Map<string, number>()
// The list last sent to this window, per project: an unchanged list isn't sent again. Every hook
// event rebuilds it (up to 4 a second per project), and resending ~100 KB each time kept the window's
// thread busy while workers ran (the 1 Nov "mouse feels sluggish over Evani" report).
const editsShown = new Map<string, { to: unknown; text: string }>()
// One list being built per project at a time (PC freezes, 2026-11-18): every activity change made a newer generation,
// so while a slow list was still being built a slice at a time, the next change started another beside it, and on a
// busy PC several builds of the same project ran interleaved, none of them ever finishing first. A change meanwhile
// builds once more when it is done.
const editsBuilding = new Set<string>()
const editsAgain = new Set<string>()
// Connected phones see the window's events too (remote.ts remoteForward): while one is online, every project's list
// is still sent. remote.ts says so through this (it imports this file, so this one can't import it).
let phonesOnline: () => boolean = () => false
export function setPhonesOnline(fn: () => boolean): void { phonesOnline = fn }
// A project on screen in a pop-out window (popoutWindows.ts isProjectShown), handed in by index.ts. Until then (and in
// tests) only the main window's project counts.
let projectShown: (projectId: string) => boolean = () => false
export function setProjectShown(fn: (projectId: string) => boolean): void { projectShown = fn }
function emitSentEdits(projectId: string): void {
  if (!projectIfPresent(projectId) || !ui || ui.isDestroyed() || !sentController) return
  // Only for a project a window shows (CPU in front, 22 Nov 2026: these lists were built and sent for every project a
  // helper worked in, ~0.5 s of the main process each, 659 times in 3 hours). A window asks for a project's list itself
  // when it opens it (sentMessageEditsStore.ts), so a project off screen is caught up then.
  if (!sentEditsWanted(projectId, { selected: getState().selectedProjectId, shown: projectShown(projectId), phones: phonesOnline() })) return
  if (editsBuilding.has(projectId)) { editsAgain.add(projectId); return }
  editsBuilding.add(projectId)
  const seq = (editsSent.get(projectId) ?? 0) + 1
  editsSent.set(projectId, seq)
  void getSentMessageViews(projectId).finally(() => {
    editsBuilding.delete(projectId)
    if (editsAgain.delete(projectId)) queueSentEdits(projectId)
  }).then((list) => {
    if (editsSent.get(projectId) !== seq || !projectIfPresent(projectId) || !ui || ui.isDestroyed()) return
    let text: string | null = null
    try { text = JSON.stringify(list) } catch { /* can't be compared: sent */ }
    const last = editsShown.get(projectId)
    if (text !== null && last && last.to === ui && last.text === text) return
    if (text !== null) editsShown.set(projectId, { to: ui, text })
    ui.send('message:edits', projectId, list)
  }).catch(() => {})
}
// Every file the project's list build fingerprints (promptStagesRuntimeCore.ts work(): its tasks' files, all
// segments of a carried-on thread being tasks of the project too, and each delivery's own files).
function viewFiles(projectId: string): Set<string> {
  const files = new Set<string>()
  for (const r of getActivity(projectId).runs) for (const f of r.files ?? []) files.add(f)
  for (const s of load().submissions) {
    if (s.projectId !== projectId) continue
    for (const e of Object.values(s.stageEvidence ?? {})) for (const f of e?.files ?? []) files.add(f)
    // The combined result's files and those Evani.App's own re-run covered, saved under their checked spelling (a real
    // path, often not the one the runs wrote down): left out, each list's first build after a start checked and read
    // them on the main thread itself (19 Nov 2026: "sent-message views" ~450-660 ms each in the lag summaries).
    for (const f of s.stageIntegration?.files ?? []) files.add(f)
    for (const list of Object.values(s.stageCheckDigests ?? {})) for (const c of list ?? []) if (c?.path) files.add(c.path)
  }
  return files
}
// A project's files checked and fingerprinted before its list is built (promptStageFiles.ts
// warmPromptArtifacts; lag fix, 2026-10-26): the first build after a start used to do it all in one
// blocking go (5-7 s freezes). Cheap once done: the files it already knows are only looked up.
const warmProjects = new Set<string>()
const viewsDirty = new Set<string>()
const viewsWarm = (projectId: string): boolean => warmProjects.has(projectId) && !viewsDirty.has(projectId)
async function viewsReady(projectId: string): Promise<void> {
  if (!projectIfPresent(projectId)) return
  if (viewsWarm(projectId)) return
  viewsDirty.delete(projectId)
  try {
    await warmPromptArtifacts(projectId, viewFiles(projectId))
  } catch {
    // The build checks what it must itself, as before.
  }
  warmProjects.add(projectId)
}
// The kept tasks changed (new files may need a first check): the next list warms up first again.
onActivityChange((p) => { if (warmProjects.has(p)) viewsDirty.add(p) }, 'prompt files')
// After a start, every project's files in the background, one project after another, so the window's
// first Threads list finds them ready instead of waiting for them.
const WARM_AFTER_START_MS = 4000
if (typeof app?.whenReady === 'function') {
  void app.whenReady().then(() => {
    setTimeout(() => {
      void (async () => {
        for (const p of getState().projects) await viewsReady(p.id).catch(() => {})
      })()
    }, WARM_AFTER_START_MS).unref?.()
  })
}
// A project's sent-message views, for the window, the Threads tools (threadOverview.ts, read by the
// thread repair sweep several times a pass), the archive buttons and the remote. One batch: the
// project's prompt groups are worked out once for the whole list; unbatched, they were worked out
// again for every row, and opening a project or each sweep held up the app for seconds (lag fix,
// 2026-10-22). The last list is reused while nothing about the project changed (its activity, its
// stages or the saved records), for at most VIEWS_MS: a file on disk can change without telling us.
const VIEWS_MS = 2000
const viewsKept = new Map<string, { generation: string; at: number; list: SentMessageView[] }>()
// Named near the memory limit and let go there (memoryGuardCore.ts): the next look builds the list again.
holdMemory({ name: 'sent-message views', size: () => ({ items: [...viewsKept.values()].reduce((n, v) => n + v.list.length, 0) }), shed: () => viewsKept.clear() })
const viewsBuilding = new Map<string, { generation: string; list: Promise<SentMessageView[]> }>()
function sentViewList(projectId: string): Promise<SentMessageView[]> {
  const generation = `${viewsGeneration}:${projectViewsGeneration.get(projectId) ?? 0}`, now = Date.now()
  const kept = viewsKept.get(projectId)
  if (kept && kept.generation === generation && now - kept.at < VIEWS_MS) return Promise.resolve(kept.list)
  const building = viewsBuilding.get(projectId)
  if (building && building.generation === generation) return building.list
  const list = sentViewsSliced(projectId)
    .then((views) => { viewsKept.set(projectId, { generation, at: now, list: views }); return views })
    .finally(() => { if (viewsBuilding.get(projectId)?.list === list) viewsBuilding.delete(projectId) })
  viewsBuilding.set(projectId, { generation, list })
  return list
}
// The list a slice at a time, a turn of the event loop between slices (lag fix, 2026-10-26): one view
// costs about a millisecond for a busy project, and its hundreds of saved prompts in one go held up the
// main process 200-350 ms on every rebuild, every few seconds while agents work (the health log's
// "sent-message views" stalls). The project's prompt groups and file fingerprints are worked out once
// for the whole list (batch's carry). A change while it is being built makes a newer list: the views'
// generation moved on, so this one isn't kept as current (sentViewList).
const VIEW_SLICE_MS = 20
async function sentViewsSliced(projectId: string): Promise<SentMessageView[]> {
  // Requests still saved as queued whose send was dropped are settled first, so no view reads them as
  // still being handed out (sentMessageEditsCore.ts NOT_SENT_NOTE). A few records: cheap.
  try { sentEdits().settleUnsent(projectId) } catch { /* the next build tries again */ }
  const records = load().submissions.filter((r) => r.projectId === projectId)
  const carry = parentStages.carry()
  const views: SentMessageView[] = []
  let busyMs = 0
  for (let i = 0; i < records.length;) {
    const from = Date.now()
    track('sent-message views', () => parentStages.batch(() => {
      const edits = sentEdits()
      do views.push(edits.viewOf(records[i++]))
      while (i < records.length && Date.now() - from < VIEW_SLICE_MS)
    }, true, carry))
    busyMs += Date.now() - from
    if (i < records.length) await new Promise<void>((resolve) => setImmediate(resolve))
  }
  noteViewsCost(busyMs)
  return views
}
// The lists' share of the main process (PC freezes, 2026-11-18): a busy project's list is 150-200 ms of work, and it
// was built again up to 4 times a second for each project a helper was working in (every tool call changes the
// activity), so with a few busy projects the lists alone kept the main process behind (the owner's lag summaries:
// p50 1.8-4.4 s). After each list, the window's next one waits at least VIEWS_SHARE times as long as that list took:
// lists then take at most about a fifth of the main process, however busy the PC. The window still gets every change,
// a little later when lists are slow.
const VIEWS_SHARE = 4
const VIEWS_WAIT_MAX_MS = 5000
let editsCooldownUntil = 0
function noteViewsCost(ms: number): void {
  editsCooldownUntil = Math.max(editsCooldownUntil, Date.now() + Math.min(VIEWS_WAIT_MAX_MS, ms * VIEWS_SHARE))
}
// A file a list uses changed (verified off the main thread): its projects' lists are built again.
onViewFilesChanged((ids) => { for (const id of ids) if (projectIfPresent(id)) queueSentEdits(id) })
// The window hears about a project's sent messages at most once every EDITS_MS, off the
// path of the change that caused it: every hook event changes the activity, and building the
// list (each prompt's stages) after each one held up the app on every tool call
// (lag fix, 2026-10-22). The first change in a quiet stretch goes at once.
const EDITS_MS = 250
const editsDue = new Set<string>()
let editsTimer: ReturnType<typeof setTimeout> | undefined
let lastEditsAt = -Infinity
function queueSentEdits(projectId: string): void {
  viewsChanged(projectId)
  editsDue.add(projectId)
  if (editsTimer) return
  editsTimer = setTimeout(sendDueEdits, Math.max(0, lastEditsAt + EDITS_MS - Date.now(), editsCooldownUntil - Date.now()))
}
function sendDueEdits(): void {
  editsTimer = undefined
  lastEditsAt = Date.now()
  const projects = [...editsDue]
  editsDue.clear()
  for (const p of projects) {
    try {
      // Labelled: run from a timer, a slow rebuild here showed in the health log as an unnamed stall.
      track('sent-message views (timer)', () => emitSentEdits(p))
    } catch {
      // The next change sends the list again.
    }
  }
}
const parentStages = createPromptStagesRuntime({
  // currentSubmissionProject per record, with each project's owner worked out once per call:
  // this runs several times per record on every activity change (perf review 2026-10-21).
  records: () => {
    const owners = new Map<string, string | undefined>()
    return load().submissions.filter(r => {
      if (!owners.has(r.projectId)) { const p = projectIfPresent(r.projectId); owners.set(r.projectId, p && ownerOfProject(p)) }
      const owner = owners.get(r.projectId)
      return owner !== undefined && r.owner === owner
    })
  },
  runs: p => projectIfPresent(p) ? getActivity(p).runs : [], historyFrom: p => projectIfPresent(p) ? getActivity(p).historyFrom : undefined, pending: pendingPromptDelegations,
  folder: p => findProject(p).path, persist: save, digest: promptArtifact, viewDigest: promptArtifactForView, writes: p => journal.entries(p),
  // A file of one of its worktrees (there or removed): its copy in the project folder (worktreeHomesCore.ts).
  home: worktreeFileHome,
  // Really gone (its worktree and its merged copy both), and whether a finished task's work is merged (promptStageMergedCore.ts).
  lost: worktreeFileLost,
  merged: worktreeFileMerged,
  checks: (p, id) => load().submissions.find(s => s.workerIds.includes(id) && s.projectId === p)?.stageChecks?.[id] ?? [],
  changed: p => { queueSentEdits(p); promptStagesChanged(p) },
  // Its standing rule not to be asked about concepts approves a request's concept stage (audit-lined).
  safetyGuide: p => safetyGuideFor(p)
})
bindPromptStages(parentStages)
onActivityChange(p => {
  if (!projectIfPresent(p)) return
  parentStages.observeActivity(p)
  queueSentEdits(p)
}, 'prompt stages')
const confirmedEditQQ = new Map<string, string>()
function sentEdits() {
  if (sentController) return sentController
  sentController = createSentMessageEdits({
    records: load().submissions, id: randomUUID, now: Date.now, persist: save,
    stages: r => r.submittedRequest ? parentStages.view(r.submittedRequest) : undefined,
    validOrigin: r => { const p = currentSubmissionProject(r); return !!p && requestInProject(r.submittedRequest, r.projectId, p.path) },
    scope: (r) => {
      try { return !!currentSubmissionProject(r) && (!r.binding || JSON.stringify(chat.sentMessageBinding(r.projectId)) === JSON.stringify(r.binding)) } catch { return false }
    },
    workers: (r) => {
      const p = currentSubmissionProject(r)
      // Its turn's workers (one work number), and any worker serving it that another turn started.
      return p ? getActivity(r.projectId).runs.filter((w) => w.workerModelJob === r.job || (w.submittedRequest?.submissionId === r.id && w.submittedRequest.owner === r.owner)).map((w) => ({ id: w.id, active: !w.endedAt && !w.editReplaced, task: w.task, worker: w.worker, startedAt: w.startedAt, submissionId: w.submittedRequest?.submissionId ?? null, assignment: { worker: w.worker, account: w.account || accountOf(p), model: w.codexModel || w.model || (workerByName(w.worker) ? workerRunOf(workerByName(w.worker)!).model : '') } })) : []
    },
    assignments: (r) => {
      const p = currentSubmissionProject(r)
      if (!p) return []
      const roster = userRoster(workerPolicyOf(p))
      return getProviderModelGroups().filter((g) => g.eligible !== false && (g.engine === 'claude' || g.engine === 'openai')).flatMap((g) => roster.flatMap((w) => g.models.filter((m) => modelAllowed(m.id, true) && (g.engine === 'openai' || m.id === workerRunOf(w).model)).map((m) => ({ worker: w.name, account: g.id, model: m.id, label: `${workerLabel(w)} · ${g.account || g.id} · ${m.name}` }))))
    },
    editableText: (r) => stripMentionNote(r.text),
    deliveryText: (r, text) => withMentionNotes(text, userProjects(getState().projects), mentionThreadsFor(r.projectId), text),
    replaceQueued: (r, text, images, assignment) => {
      const queued = queue.getQueue(r.projectId).chat.some((m) => m.submissionId === r.id)
      if (!queued) return false
      if (assignment) updateState(() => {
        const p = findProject(r.projectId)
        if (!Object.hasOwn(p.workerModelJobs ?? {}, r.job)) throw Error('The queued task’s settings are unavailable.')
        p.workerModelJobs![r.job] = [...p.workerModelJobs![r.job], { worker: assignment.worker, account: assignment.account, model: assignment.model, codexEffort: assignment.codexEffort }]
        p.workerAccountJobs = { ...p.workerAccountJobs, [r.job]: [...(p.workerAccountJobs?.[r.job] ?? []), { worker: assignment.worker, account: assignment.account }] }
      })
      const accountLabel = assignment ? getProviderModelGroups().find((g) => g.id === assignment.account)?.account || assignment.account : ''
      const routed = assignment ? `${text}\n\n[Evani.App: assignment explicitly selected when the user saved this queued task]\nWorker: ${assignment.worker} (chosen by the user). Model: ${assignment.model}.\nUsage account: ${accountLabel} (id ${assignment.account}, chosen by the user). Use this assignment for this task only.` : text
      return queue.replaceSubmission(r.projectId, r.id, routed, images)
    },
    // Its message-queue entry, or its send still waiting for its turn (pending, or going out now). A send
    // marked 'uncertain' is never replayed by itself (claudeDispatchCore.ts), so it holds nothing.
    stillQueued: (r) => {
      const q = queue.getQueue(r.projectId)
      const state = getState()
      const matches = (row: NonNullable<typeof state.claudeDispatches>[number]) =>
        row.state !== 'uncertain' && (row.job.id === `chat:${r.id}` || row.options?.submissionId === r.id)
      return q.chat.some(m => m.submissionId === r.id) ||
        !!q.skipped?.some(m => m.interrupted && !m.restoredAt && m.submissionId === r.id) ||
        !!state.claudeDispatches?.some(matches) || !!state.appOutbox?.some(matches)
    },
    steer: async (r, text, revision, images) => {
      const why = pauseGate.blocked('worker', r.projectId)
      if (why) throw Error(why)
      const workers = getActivity(r.projectId).runs.filter((w) => w.workerModelJob === r.job && !w.endedAt && !w.editReplaced)
      if (workers.length) {
        const paths = images.length ? (await import('./messagePictures')).savePictures(images, { projectId: r.projectId, job: r.job }) : []
        if (paths.length !== images.length) throw Error('The edit’s pictures could not be prepared. Your edit is kept.')
        if (r.state !== 'running' || r.owner !== submissionOwner(r.projectId) || workers.some((w) => w.endedAt || w.editReplaced)) throw Error('The reply or account changed while preparing the edit’s pictures. Your edit is kept.')
        for (const w of workers) {
          const model = w.codexModel || w.model
          if (model && !/^Codex /.test(model)) requireModelAllowed(model, !!w.modelUserSelected)
        }
        const update = paths.length ? `${text}\n\n${paths.map((p) => `Attached picture: ${p}`).join('\n')}` : text
        for (const w of workers) putSentWorkerUpdate(r.projectId, w.id, revision, update)
      } else {
        if (!r.binding) throw Error('The request has not reached its original agent yet. Your edit is kept.')
        await chat.steerSentMessage(r.projectId, r.id, r.binding, text, images, revision)
      }
    },
    validateReplacement: async (r, a) => { const { validateEditAssignment } = await import('./sentMessageWorker'); await validateEditAssignment(r, a) },
    stop: async (r, id) => { const { stopEditWorker } = await import('./sentMessageWorker'); await stopEditWorker(r, id) },
    replace: async (r, id, text, a, images) => {
      const { startEditWorker } = await import('./sentMessageWorker')
      const task = confirmedEditQQ.get(r.id)
      const next = await startEditWorker(r, id, text, a, task ?? r.qqTaskId, images)
      if (task) r.qqTaskId = task
      return next
    },
    changed: (r, view) => {
      if (!currentSubmissionProject(r)) { queueSentEdits(r.projectId); return }
      // Its bubble: live `you-<id>`, or `<id>` once the chat reloaded from saved history (sentPlace.ts).
      const old = sentItemIds(r.id).map((id) => chat.itemsFrom(r.projectId, id)[0]).find((x) => x?.kind === 'user')
      if (old) chat.postItem(r.projectId, { ...old, images: r.images.length, submitted: view })
      else {
        // None in the chat: a request that never went out isn't in the history the chat reloads after a
        // restart. It goes back where and when it was typed, never at the bottom as if just sent
        // (2026-11-01). Without a time to place it by, an old or settled one isn't shown again.
        const item = sentBubble(r, view)
        const live = r.state === 'queued' || r.state === 'running' || r.state === 'replacing'
        // Just typed (its send comes a moment after it is saved): at the end, now, as always.
        if (live && (!r.sentAt || Date.now() - r.sentAt < UNSENT_GRACE_MS)) chat.postItem(r.projectId, { ...item, time: Date.now() })
        else if (r.sentAt) {
          const sentAt = r.sentAt
          const later = new Set(load().submissions.filter((x) => x.projectId === r.projectId && x.id !== r.id && (x.sentAt ?? 0) > sentAt).map((x) => x.id))
          chat.postItemAt(r.projectId, { ...item, time: sentAt }, (items) => sentItemPlace(items, sentAt, later))
        }
      }
      queueSentEdits(r.projectId)
    }
  })
  bindSentMessages(sentController)
  return sentController
}

// A request's own chat bubble, as it was typed (made when the chat has none for it: see `changed` above).
function sentBubble(r: SentRecord, view: SentMessageView) {
  const parsed = parseEngineered(r.original)
  return { kind: 'user' as const, id: `you-${r.id}`, text: stripMentionNote(parsed?.original ?? r.original), images: r.images.length, ...(parsed ? { brief: parsed.brief } : {}), submitted: view }
}

// A chat opened (e.g. after a restart): requests settled as never sent aren't in the history it reloads
// from the orchestrator's conversation, so their bubbles go back where and when they were typed, saying
// "Not sent" (sentPlace.ts). Shown only: nothing here sends them. (Tests that load this file with a
// stand-in chat may have no such hook: nothing to put back there.)
try { chat.onChatOpened(putBackUnsent) } catch { /* a stand-in chat without it */ }
function putBackUnsent(projectId: string): void {
  const records = load().submissions.filter((r) => r.projectId === projectId)
  const adds = records
    .filter((r) => r.sentAt && isNotSentNote(r.note) && !sentItemIds(r.id).some((id) => chat.chatHasItem(projectId, id)))
    .map((r) => ({ item: { ...sentBubble(r, sentEdits().viewOf(r)), time: r.sentAt! }, sentAt: r.sentAt! }))
  if (adds.length) chat.arrangeItems(projectId, (items) => placeSentItems(items, adds, records))
}

export function openSentEdit(projectId: string, id: string): SentEditDraft {
  if (load().cards.some((c) => c.projectId === projectId && c.editOf)) throw Error('Finish or cancel the open prompt-engineering edit first. Your current edit is kept.')
  const draft = sentEdits().open(projectId, id)
  draft.text = stripMentionNote(draft.text)
  if (draft.card) {
    draft.card.original = stripMentionNote(draft.card.original)
    // The archive belongs to this exact submission. The edit card is a draft;
    // opening/re-asking it cannot enqueue a new request or issue task permissions.
    for (const c of load().cards.filter((c) => c.editOf?.submissionId === id && c.projectId === projectId)) removeCard(c)
    const card: StoredCard = { ...draft.card, id: `edit-${draft.token}`, projectId, state: 'ready', editOf: { token: draft.token, submissionId: id, revision: draft.revision }, editAnswers: draft.answers, previous: draft.answers, round: 0, imageData: draft.images, images: draft.images.length }
    load().cards.push(card); changed(card)
    draft.card = card
  }
  return draft
}

// "Relaunch with prompt engineer" on the inline editor of a message sent without a card: the revised
// words and the original pictures go through the same prompt engineer round as a new message, as a card
// that edits this same request (editOf), so Confirm & save edit relaunches its agent from the resulting
// brief exactly like Save edit does, and Cancel leaves the original untouched. The editor's lease token
// becomes the card's, so nothing changes for the record until the card is confirmed.
export async function editWithEngineer(projectId: string, input: SaveSentEdit): Promise<EngineerOutcome> {
  const text = typeof input.text === 'string' ? input.text : ''
  if (!text.trim() || text.length > 1_000_000) throw Error('Enter a message to send through the prompt engineer.')
  if (load().cards.some((c) => c.projectId === projectId && c.editOf)) throw Error('Finish or cancel the open prompt-engineering edit first. Your current edit is kept.')
  const lease = sentEdits().validate(projectId, input)
  const record = lease.record
  if (record.card) throw Error('This message already has a prompt engineer card: reopen it with Edit.')
  const selected = input.assignment
  if (selected && !lease.offered.some((a) => sameAssignment(a, selected))) throw Error('Choose an available agent from this edit’s list.')
  const openai = !!selected && getProviderModelGroups().some((g) => g.id === selected.account && g.engine === 'openai')
  const images = record.images
  const card: StoredCard = {
    id: `edit-${input.token}`,
    projectId,
    original: stripMentionNote(text),
    images: images.length,
    imageData: images,
    source: 'composer',
    mode: 'steer',
    state: 'thinking',
    round: 0,
    maxRounds: MAX_ROUNDS,
    costs: [],
    createdAt: Date.now(),
    editOf: { token: input.token, submissionId: record.id, revision: input.revision },
    // The Agent dropdown's pick shows on the card's own Agent and Account choices (Confirm then replaces the worker).
    editAnswers: { ...emptyEngineerAnswers(), ...(selected ? { worker: selected.worker, account: selected.account, ...(openai ? { codexModel: selected.model } : {}) } : {}) }
  }
  load().cards.push(card)
  changed(card)
  void runRound(card, undefined, true)
  return { action: 'card', cardId: card.id }
}
const emptyEngineerAnswers = (): EngineerAnswers => ({ answers: {}, assumptions: {} })

const confirming = new Set<string>()

// ---- Cards ----

const publicCard = ({ imageData: _images, ...card }: StoredCard): EngineerCard => card

export function getCards(projectId: string): EngineerCard[] {
  return load().cards.filter((c) => c.projectId === projectId).map(publicCard)
}

// ---- The phone's Helper settings (src/shared/phoneHelper.ts) ----

// What a phone's card may offer for this brief, worked out here from the same things the PC's card reads: the project's
// Worker models and Settings > Models (userRoster: Max workers only while Max is on, switched-off models never), the room
// each model has on the account the job would run on, and the QQloop default. A phone never sees an account, a key or an
// OpenAI model. Undefined while there is no brief yet (or on any trouble: the phone then shows no Helper settings).
export function phoneHelperView(card: EngineerCard): PhoneHelperView | undefined {
  const result = card.result
  if (!result || card.state === 'thinking') return undefined
  try {
    const project = findProject(card.projectId)
    const settings = getState().settings
    const roster = userRoster(workerPolicyOf(project))
    // The account Confirm & start would judge it on when the phone leaves the account alone (confirmCardOnce).
    const account = project.workerAccount || project.chatAccount || project.chatProvider || project.accountPin || accountOf(project)
    const candidates = accountCandidates()
    const target = candidates.find((a) => a.id === account)
    const readingFor = (model: string): AccountReading => modelReadingIn(target!, candidates, model, { chosen: false, now: Date.now() })
    const suggested = usageWorkerChoice({}, result, roster, target ? readingFor : undefined).suggested
    const workers = roster.map((w) => {
      const model = workerRunOf(w).model
      const on = target ? readingFor(model) : undefined
      const ok = !on || usable(on, model)
      return { name: w.name, label: workerLabel(w), ok, ...(!ok && on ? { note: claudeCapacityText(on.claudeUsage, model, Date.now()) } : {}) }
    })
    // QQloop's tick as the PC's card shows it before anyone touches it (PromptEngineerCard.tsx): on for a significant visual
    // result when a reviewer is there to look at it.
    const work = !result.intent || result.intent === 'work'
    const visualOffered = work && !sideSessionProvider(project, project.accountPin ?? '')
    const qqInput = { original: card.original, title: result.brief.title, goal: result.brief.goal, intent: result.intent, visualCheck: result.visualCheck }
    const visualChosen = qqReviewSettingsOf(settings).visual
    const visualAuto = visualOffered && qqVisualWork(qqInput) && !visualChosen
      ? qqAutoVisualPick(qqChoicesFrom({ claude: () => listAccounts(false), openai: listProviderAccounts }), { engine: 'claude', account, ...(suggested ? { model: workerRunOf(suggested).model } : {}) })
      : undefined
    return {
      workers,
      ...(suggested ? { suggested: suggested.name } : {}),
      qqloop: visualOffered && qqVisualWork(qqInput) && !!(visualChosen || visualAuto),
      visualOffered,
      tmsAvailable: tmsAvailableIn(hiddenTabsFor(project, settings))
    }
  } catch {
    return undefined
  }
}

// Cards as a phone gets them: each with its Helper settings.
export function withPhoneHelper<T extends EngineerCard>(cards: readonly T[]): T[] {
  return cards.map((c) => {
    const phoneHelper = phoneHelperView(c)
    return phoneHelper ? { ...c, phoneHelper } : c
  })
}

// Answers from a phone, checked again here: a worker the project's roster doesn't list (or a switched-off model) stops
// Confirm in plain words; it is never dropped for the engine's suggestion (OWN-10, src/shared/chosenWorker.ts). The rest
// was cleaned on the way in (remoteApiCore.ts cleanEngineerAnswers).
export function checkPhoneAnswers(projectId: string, answers: EngineerAnswers): EngineerAnswers {
  if (phoneWorkerOk(answers.worker, userRoster(workerPolicyOf(findProject(projectId))))) return answers
  throw new Error(lostWorkerPick(answers.worker, undefined) ?? 'That worker is not available for this project right now.')
}

function emit(projectId: string): void {
  if (ui && !ui.isDestroyed()) ui.send('pe:cards', projectId, getCards(projectId))
}

export function findCard(projectId: string, cardId: string): StoredCard {
  const card = load().cards.find((c) => c.id === cardId && c.projectId === projectId)
  if (!card) throw new Error('That prompt engineer card has gone.')
  return card
}

// Saved plans (savedPlan.ts): a Next steps entry reopens its brief as a ready card, once.
export function cardForStep(projectId: string, stepId: string): StoredCard | undefined {
  return load().cards.find((c) => c.projectId === projectId && c.fromStep === stepId)
}
export function adoptCard(card: StoredCard): void {
  load().cards.push(card)
  changed(card)
}
// Told when a reopened card was confirmed and its message went out (or into the queue).
let planConfirmed: ((projectId: string, card: StoredCard, queued: boolean) => void) | undefined
export function onPlanCardConfirmed(fn: typeof planConfirmed): void { planConfirmed = fn }

export function removeCard(card: StoredCard): void {
  rounds.get(card.id)?.abort()
  rounds.delete(card.id)
  const d = load()
  d.cards = d.cards.filter((c) => c.id !== card.id)
  save()
  emit(card.projectId)
  settleBrief(card.projectId, card.id) // its "needs you" tag goes with it
}

function changed(card: StoredCard): void {
  save()
  emit(card.projectId)
}

// ---- On or off ----

// The project's own choice (the ✨ toggle), else Settings > Vibe prompt engineer.
export function promptEngineerEnabled(projectId: string): boolean {
  const project = getState().projects.find((p) => p.id === projectId)
  return project?.promptEngineer ?? !!getState().settings.promptEngineer
}

// null: follow Settings again.
export function setProjectPromptEngineer(projectId: string, value: boolean | null): AppState {
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (value === null) delete p.promptEngineer
    else p.promptEngineer = value
  })
}

// ---- Sending ----

async function ensureChat(projectId: string): Promise<void> {
  if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
}

// Through the queue: queued if Claude is mid-turn, else sent now. Always your own message
// (typed, or a card you confirmed), so no pause holds it (queue.ts byYou).
// `check`: if it's queued, check it's still needed before it goes (queueCheckCore.ts).
// `byYou` false: a Next step (sendNextStep): still the user's request, but a pause holds it as before.
// The owner's last word (src/shared/ownerWord.ts): what the owner typed (the chat box, Tess for them, the
// phone) or confirmed on its card goes as theirs (`byYou`), so it carries the owner-message header. A Next
// step that starts by itself (`byYou` false) doesn't.
// Project sync (projectSync.ts, docs/sync-with.md): in a project synced with other PCs, the owner's own prompt runs
// on exactly one of them. The hook says where: null (not synced: as always), 'here' (queued below as always, with
// the job's id as its request id) or 'elsewhere' (another PC runs it: nothing is queued here).
// `replyTo`: the synced job whose answer the owner replied to: the prompt goes back to the PC that ran it.
export type SyncPromptHook = (projectId: string, text: string, o: { shown?: string; pictures: number; steer: boolean; continuation: boolean; replyTo?: string; ceo?: boolean }) => Promise<{ where: 'here' | 'elsewhere'; job: string } | null>
let syncPrompt: SyncPromptHook | null = null
export function setSyncPromptHook(fn: SyncPromptHook | null): void { syncPrompt = fn }

// `jobCeo`: CEO mode for this one request's job (the message box's per-job pick; requestMarkFor).
async function deliver(projectId: string, text: string, images: ImageAttachment[], mode: SendMode, check = false, workerModelJob?: string, qqTaskId?: string, archive?: { card: StoredCard; answers: EngineerAnswers }, byYou = true, presetId?: string, replyTo?: string, jobCeo = false): Promise<MessageQueue> {
  const ownerVia = byYou ? ('chat' as const) : undefined
  if (byYou && !presetId && syncPrompt) {
    const continuation = !workerModelJob && !archive && continuationOnly(text)
    // The hook never leaves a prompt half placed: once it has a record of it, it answers 'here' or 'elsewhere' even
    // when something failed inside (syncEngineCore.ts prompt). A rejection therefore means it kept no record: the
    // prompt runs here as always, and nothing else will run it.
    const placed = await syncPrompt(projectId, text, { shown: archive?.card.original, pictures: images.length, steer: mode === 'steer' && chat.chatStatus(projectId).busy, continuation, ...(replyTo ? { replyTo } : {}), ...(jobCeo ? { ceo: true } : {}) }).catch(() => null)
    if (placed?.where === 'elsewhere') return queue.getQueue(projectId)
    if (placed?.where === 'here') presetId = jobSubmissionId(placed.job)
  }
  if (!workerModelJob && !archive && continuationOnly(text)) {
    const p = findProject(projectId), job = p.activeWorkerModelJob
    const original = submittedRequestForJob(projectId, job)
    const runs = getActivity(projectId).runs
    const ongoing = runs.filter(r => r.workerModelJob === job && r.submittedRequest?.submissionId === original?.submissionId && !r.archived && !r.paused && r.end?.kind !== 'stopped' && !runs.some(next=>next.continues===r.id) && (!r.endedAt || r.end?.kind === 'failed' || r.handedOver))
    if (job && original && ongoing.length && !continuationOnly(original.text)) {
      const recoveryOf = ongoing.length === 1 && ongoing[0].endedAt ? ongoing[0].id : undefined
      return await queue.submit(projectId, text, images, mode, { byYou, owner: ownerVia, as: { workerModelJob: job, continueWorkerModelJob: true, recoveryOf, continueQQTask: true, qqTaskId: p.activeQQTaskId } })
    }
    // No unambiguous saved task: keep this as a chat/control message, not a new
    // work submission. The orchestrator can ask which task the user means.
    return await queue.submit(projectId, text, images, mode, { byYou, owner: ownerVia })
  }
  const owner = submissionOwner(projectId)
  await ensureChat(projectId)
  if (owner !== submissionOwner(projectId)) throw Error('The account changed before submission. Your draft is kept.')
  const id = presetId || randomUUID(), job = workerModelJob || issueWorkerModelJob(projectId, [])
  const submittedRequest = { submissionId: id, projectId, owner, text: stripMentionNote(archive?.card.original ?? text) }
  const result = archive?.card.result
  const research = result && researchFirstOf(archive?.answers, { original: archive!.card.original, title: result.brief.title, goal: result.brief.goal, size: result.size, intent: result.intent, decision: result.research })
  const task = qqTaskOf(findProject(projectId), qqTaskId)
  const stageConfirmation = { request: submittedRequest, research: research ? 'requested' as const : archive?.answers.research === false ? 'skipped' as const : 'off' as const, concept: conceptReviewOf(archive?.answers, result?.intent), ...(task && qqTaskId ? { qq: { id: qqTaskId, task: structuredClone(task), defaultCap: qqRoundsOf(getState().settings.qqRounds), briefCap: qqRoundsFromBrief(text) } } : {}) }
  // The confirmed brief's title and goal, and a short title from it (no extra model call). Without a
  // brief the title comes later from the orchestrator's first worker (sentMessageEditsCore.ts refresh).
  const briefSaved = briefSummary(result?.brief), titleSaved = chooseTitle(briefSaved, undefined)
  // The mode he made it in, kept for its helpers whenever they start (OWN-13; the fourth review's S2).
  sentEdits().create({ id, projectId, owner, job, original: text, submittedRequest, stageConfirmation, text, images, ...(titleSaved ? { title: titleSaved } : {}), ...(briefSaved ? { brief: briefSaved } : {}), ...(qqTaskId ? { qqTaskId } : {}), ...(archive ? { card: archive.card, answers: archive.answers } : {}), ...requestMarkFor(projectId, undefined, jobCeo) })
  try {
    return await queue.submit(projectId, text, images, mode, { check, byYou, owner: ownerVia, as: { submissionId: id, workerModelJob: job, ...(qqTaskId ? { qqTaskId } : {}) } })
  } catch (e) { sentEdits().removed(projectId, id); throw e }
}

// A step from the Next steps tab (its Send, or a step that starts by itself): the user's own request,
// saved like a typed one, so the orchestrator's helper starts in its turn link to it. Before, it went
// to the chat with no request record and every start in that turn was refused.
export function sendNextStep(projectId: string, text: string, images: ImageAttachment[], mode: SendMode): Promise<MessageQueue> {
  return deliver(projectId, text, images, mode, false, undefined, undefined, undefined, false)
}

// A Launch Pad press (src/main/launchPad.ts): the area's fixed brief, saved as a request and queued
// exactly like a Next step's Send (not the owner's typed words, so no owner header). Resolves with
// its submission id, which the Launch Pad card follows to the helper it starts.
export async function sendLaunchPadRequest(projectId: string, text: string): Promise<string> {
  const id = randomUUID()
  await deliver(projectId, text, [], 'queue', false, undefined, undefined, undefined, false, id)
  return id
}

// Project sync (projectSync.ts): a prompt of a synced project that this PC runs, handed to the queue under the
// job's id. `own` false: it was typed on another of the owner's PCs: a request under every rule of this PC, saved
// and queued exactly like a Next step's Send, so it never carries the owner-message header here. `own` true: typed
// on this PC and placed here after another PC couldn't take it: the owner's own message, as when it was typed.
// Neither asks the sync hook again (a preset id never does).
export async function sendSyncedPrompt(projectId: string, text: string, submissionId: string, own: boolean): Promise<void> {
  await deliver(projectId, text, [], 'queue', false, undefined, undefined, undefined, own, submissionId)
}

// Trusted legacy chat IPC uses the same saved original-human submission ledger. Your own words, so with the
// prompt engineer on they get a card first like the message box's (src/shared/promptEngineerGate.ts).
export async function sendDirectHumanMessage(projectId: string, text: string, images: ImageAttachment[] = []): Promise<MessageQueue | EngineerOutcome> {
  if (engineerGate({ enabled: promptEngineerEnabled(projectId), ownerTyped: true, text, images: images.length }) === 'engineer') return engineerPrompt(projectId, text, { images, mode: 'steer', source: 'composer' })
  return deliver(projectId, text, images, 'steer')
}

export type EngineerOutcome = { action: 'card'; cardId: string } | { action: 'sent'; queue: MessageQueue }

export function desktopOutcome(result: MessageQueue | EngineerOutcome): MessageQueue | EngineerOutcome {
  if (!('action' in result)) return queueForWindow(result)
  return result.action === 'sent' ? { ...result, queue: queueForWindow(result.queue) } : result
}

export interface EngineerOptions {
  images?: ImageAttachment[]
  mode?: SendMode // 'steer' (default) or 'queue', as the composer's buttons
  source?: EngineerSource
  force?: boolean // a card even when it's off or the text doesn't look like work
  // The message box's two send buttons (src/shared/twoSendButtons.ts): this message goes via the prompt engineer
  // ('engineer') or straight ('straight'), whatever the project's switch says. Unset: the switch decides.
  via?: 'engineer' | 'straight'
  // Your own words from the chat's message box, nothing attached: if it's queued, it's
  // checked just before it goes and held back if no longer needed (queueCheckCore.ts).
  checkIfQueued?: boolean
  // Evani Remote (remoteApiCore.ts): asked just before a Claude call would run for a phone. False: no call is made;
  // the card says so and keeps the words, so the phone can send them as they are or try again later.
  allowCard?: () => boolean
  // Reply on a synced job's answer (SyncJobCard.tsx): that job's id; the prompt goes back to the PC that ran it.
  replyTo?: string
  // The owner picked "CEO" in the message box for this message: the job it makes runs in CEO mode, alone (OWN-13).
  jobCeo?: boolean
}

export const PHONE_LIMIT_TEXT = 'Too many tidy-ups from the phone in a short while. Your message has not been sent; wait a few minutes, then press Try again.'

// See the top of this file.
export async function engineerPrompt(projectId: string, text: string, options: EngineerOptions = {}): Promise<EngineerOutcome> {
  findProject(projectId) // unknown project: throws
  const images = options.images ?? []
  const mode = options.mode ?? 'steer'
  // The one rule (src/shared/promptEngineerGate.ts): on + your own words = a card first, whatever the
  // words, the mode (steer or queue), whether Claude is busy, or pictures. Off: straight on, as before.
  // Every caller of this function sends the owner's own words (the message box, the phone, voice);
  // Evani.App's and agents' messages go to the queue directly and never come here.
  const route = engineerGate({ enabled: promptEngineerEnabled(projectId), ownerTyped: true, text, images: images.length, force: options.force, via: options.via })
  const replyTo = typeof options.replyTo === 'string' && options.replyTo.length <= 200 ? options.replyTo : undefined
  const jobCeo = options.jobCeo === true
  if (route === 'direct') return { action: 'sent', queue: await deliver(projectId, text, images, mode, !!options.checkIfQueued && !images.length, undefined, undefined, undefined, true, undefined, replyTo, jobCeo) }

  const d = load()
  const card: StoredCard = {
    id: randomUUID(),
    projectId,
    original: text,
    images: images.length,
    imageData: images,
    source: options.source ?? 'composer',
    mode,
    state: 'thinking',
    round: 0,
    maxRounds: MAX_ROUNDS,
    costs: [],
    createdAt: Date.now(),
    ...(replyTo ? { replyTo } : {}),
    ...(jobCeo ? { jobCeo: true as const } : {})
  }
  d.cards.push(card)
  const mine = d.cards.filter((c) => c.projectId === projectId)
  if (mine.length > MAX_CARDS) {
    for (const old of mine.slice(0, mine.length - MAX_CARDS)) {
      rounds.get(old.id)?.abort()
      rounds.delete(old.id)
    }
    d.cards = d.cards.filter((c) => c.projectId !== projectId || mine.indexOf(c) >= mine.length - MAX_CARDS)
  }
  changed(card)
  if (options.allowCard && !options.allowCard()) {
    Object.assign(card, { state: 'error', error: PHONE_LIMIT_TEXT })
    changed(card)
    return { action: 'card', cardId: card.id }
  }
  void runRound(card, undefined, !!options.force)
  return { action: 'card', cardId: card.id }
}

// ---- The call ----

// Settings for the call: no extended thinking. A file rather than inline JSON,
// because an npm-installed claude runs through cmd.exe, which mangles quotes.
function callSettings(): string {
  const file = path.join(app.getPath('userData'), 'prompt-engineer-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

function context(projectId: string): EngineerContext {
  const project = findProject(projectId)
  const { files, packageInfo } = readProjectFiles(project.path)
  const steps = getNextSteps(projectId).steps.filter((s) => s.status === 'open')
  return {
    projectName: project.name,
    goal: goalOf(project) || undefined,
    files,
    packageInfo,
    threads: getActivity(projectId).runs.slice(0, 8).map((r) => r.task),
    nextSteps: steps.slice(0, 8).map((s) => (s.detail ? `${s.title}: ${s.detail}` : s.title)),
    turns: chat.recentTurns(projectId, 6),
    glossary: load().glossary[projectId] ?? [],
    models: allowedModels(workerPolicyOf(project))
  }
}

// E.Mesh (TOOL-46, src/shared/emesh.ts): looked at again at most once a minute. The graphics cards come from the GPU guard
// (index.ts sets them); none known (tests, or before the first look): E.Mesh is off and never mentioned.
let emeshGpus: () => EmeshPcFacts['gpus'] = () => []
export function setEmeshGpus(fn: () => EmeshPcFacts['gpus']): void {
  emeshGpus = fn
  emeshSeen = null
}
let emeshSeen: { at: number; status: EmeshStatus } | null = null
function emeshNow(): EmeshStatus {
  if (emeshSeen && Date.now() - emeshSeen.at < 60_000) return emeshSeen.status
  let status: EmeshStatus = { state: 'off', why: 'not looked at' }
  try {
    const gpus = emeshGpus()
    if (gpus.length) status = probeEmesh({ dirs: emeshDirCandidates({ setting: getState().settings.emeshDir, localAppData: process.env.LOCALAPPDATA }), pc: thisPc(gpus), env: process.env })
  } catch {
    // Off, quietly.
  }
  emeshSeen = { at: Date.now(), status }
  return status
}

const rounds = new Map<string, AbortController>()
// The wait between tries (promptEngineerGate.ts). Tests set 0 so a failing call doesn't wait in real time.
let retryDelayMs = ENGINEER_RETRY_DELAY_MS
export function setEngineerRetryDelayForTests(ms: number): void { retryDelayMs = Math.max(0, ms) }

async function runRound(card: StoredCard, answers: EngineerAnswers | undefined, forced: boolean, addedImages: ImageAttachment[] = []): Promise<void> {
  rounds.get(card.id)?.abort()
  const controller = new AbortController()
  rounds.set(card.id, controller)
  const current = () => rounds.get(card.id) === controller && !controller.signal.aborted && load().cards.includes(card)
  const projectId = card.projectId
  const started = Date.now()
  let cost: EngineerCost = { model: '', at: started }
  try {
    const project = findProject(projectId)
    let route = resolveEngineerRoute(getState().settings, project, getProviderModelGroups(), undefined, chat.chatModel(projectId), chat.chatUserModel(projectId))
    const { model, effort } = route
    Object.assign(card, { model, effort })
    changed(card)
    cost = { model, effort, at: started }
    // The add-ins that shape the brief (src/shared/addins.ts): the choices list, and Right-size's suggestion.
    const addins = addinsOf(getState().settings)
    const images = checkImages([...card.imageData, ...chipImages(answers?.files), ...addedImages], MAX_SENT_IMAGES)
    // E.Mesh's categories, only on a PC that can run it (TOOL-46): read from its own capability file now.
    const emesh = emeshNow()
    const emeshNote = emeshEngineerNote(emesh)
    const prompt = buildPrompt({ ...context(projectId), ...(route.engine !== 'claude' ? { runtimeModel: route.model } : {}), ...(emeshNote ? { emesh: emeshNote } : {}) }, card.original, images.length, answers ? { previous: card.result, answers } : undefined, {
      askFirst: addins.askBeforeStart,
      rightSize: addins.rightSize
    })
    // Structured output (--json-schema) when claude runs directly; through cmd.exe the inline schema would be mangled.
    const outs: any[] = []
    const call = async (input: string): Promise<string> => {
      if (!current()) throw new Error('It was stopped.')
      // A parsing retry is another invocation: account/model changes take effect here too.
      route = resolveEngineerRoute(getState().settings, findProject(projectId), getProviderModelGroups(), undefined, chat.chatModel(projectId), chat.chatUserModel(projectId))
      const args = engineerArgs(route.model, route.effort ?? 'low', callSettings(), !claudeRunsThroughShell(), addins.askBeforeStart, images.length > 0)
      if (!route.effort) args.splice(args.indexOf('--effort'), 2)
      const timeout = engineerTimeoutMs(route.effort ?? 'low')
      Object.assign(card, { model: route.model, effort: route.effort })
      cost = { model: route.model, effort: route.effort, at: started }
      const callStarted = Date.now()
      try {
        // Automatic accounts: the chat account out of usage, so another Claude account of the bundle runs it.
        const resolved = route
        const invocation = engineerInvocation(resolved, projectId)
        const stdout = await runModel({ kind: 'Prompt engineer', args, cwd: project.path, timeoutMs: timeout, input: engineerInput(input, images), images: images.length > 0, account: invocation.account, projectId, route: invocation, signal: controller.signal, userModel: invocation.userSelected ? invocation.model : undefined, validate: () => {
          if (!current()) throw new Error('It was stopped.')
          validateEngineerRoute(resolved, projectId, invocation.account)
        } })
        return engineerReply(stdout, images.length > 0)
      } catch (e) {
        // The helper's own error for a killed process is the whole command line: say what happened instead.
        if (Date.now() - callStarted >= timeout - 1000) throw new Error(timeoutMessage(route.model, route.effort ?? 'low'))
        throw e
      }
    }
    let result!: EngineerResult
    try {
      // A failed or slow try is made again, up to ENGINEER_ATTEMPTS in all (src/shared/promptEngineerGate.ts);
      // then the card shows the error. Your message is never sent on its own meanwhile.
      for (let attempt = 1; ; attempt++) {
        if (attempt > 1) {
          card.attempt = attempt
          changed(card)
        }
        try {
          result = await runEngineer(call, prompt, card.original, {
            onOutput: (out) => {
              outs.push(out)
              recordHelperUsage(projectId, 'prompt engineer', out) // the Costs tab counts it (no transcript is left)
            },
            // Kept for diagnosis: the reply (cut short), not your message.
            onBadReply: (reply, error, n) =>
              logAppError(
                'prompt-engineer',
                `unreadable reply (try ${attempt}, attempt ${n}, ${model}, ${effort}, message ${card.original.length} chars): ${error.message}\n${reply.slice(0, 4000)}${reply.length > 4000 ? `… (${reply.length} chars)` : ''}`
              )
          })
          // E.Mesh's pick from the engineer's category call: an assumption (installed) or a plain install question.
          result = withEmesh(result, emesh)
          break
        } catch (e) {
          const message = (e as Error).message
          const paused = pauseGate.blocked('helper', projectId)
          if (!shouldRetryEngineer(attempt, { stopped: !current(), paused: !!paused })) {
            if (!current()) throw e
            // Paused: the pause's own reason (every try would be refused the same way), and that nothing went.
            throw new Error(paused ? `${message.trim().replace(/[.\s]+$/, '')}. Your message has not been sent; press Try again once work resumes.` : engineerFailure(attempt, message))
          }
          logAppError('prompt-engineer', `try ${attempt} failed (${route.model}, ${route.effort ?? 'default'} effort), trying again: ${message.slice(0, 300)}`)
          if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
        }
      }
    } finally {
      const provider = route.engine === 'own' ? providerViews().find(v => v.id === route.account || v.aliases?.includes(route.account)) : undefined
      if (outs.length) cost = { ...roundStats(outs, route.model, route.engine === 'own' ? provider?.managedCloud ? 'cloud' : 'unavailable' : undefined), effort: route.effort, at: started }
    }
    cost.ms ??= Date.now() - started
    logCall(projectId, cost, true)
    if (!current()) return // cancelled, evicted or superseded meanwhile

    // The card stays whatever the engineer thinks of the message (question, chat or work): you confirm
    // it before the orchestrator gets anything (src/shared/promptEngineerGate.ts). It never sends it as it was.
    // For the suggested worker (within the project's Worker models), and for each worker the card can pick.
    const reference = usageReference()
    const suggested = suggestedWorker(result, rosterFor(workerPolicyOf(findProject(projectId))))
    const estimate = estimateUsage(suggested.effort, result.size, reference, suggested.model)
    Object.assign(card, {
      state: 'ready',
      error: undefined,
      attempt: undefined,
      result,
      round: card.round + 1,
      previous: answers,
      costs: [...card.costs, cost],
      estimate: estimate.estimate,
      estimateNote: estimate.note,
      estimates: workerEstimates(result.size, reference)
    })
    if (card.editOf && answers) card.editAnswers = { ...answers, answers: {}, assumptions: {}, brief: undefined }
    changed(card)
    // The brief is ready on a project you aren't looking at: a tag and a notification (a card you started from
    // another project, or by voice or through EVANI AI, would otherwise wait unseen).
    // (Not for a card started from a phone: that phone is waiting for it.)
    try {
      if (card.source !== 'phone') raiseBrief({ projectId, cardId: card.id, round: card.round, source: card.source, text: card.original })
    } catch (err) {
      console.warn(`Raising the brief notice failed: ${(err as Error).message}`)
    }
  } catch (e) {
    cost.ms ??= Date.now() - started
    logCall(projectId, cost, false)
    if (!current()) return
    Object.assign(card, { state: 'error', attempt: undefined, error: (e as Error).message.slice(0, 500), costs:cost.costUsd ? [...card.costs, cost] : card.costs })
    changed(card)
  } finally {
    if (rounds.get(card.id) === controller) rounds.delete(card.id)
  }
}

// Automatic accounts (Settings › Accounts): a prompt engineer on a Claude account that is out of
// usage runs this call on another Claude account of the bundle that offers its model and effort
// (runModel.ts bundleHelperAccount); the project itself stays where it is (accountAuto.ts moves it
// between turns). Manual or a pinned project: its own account, as before. Every account out: a plain error.
function engineerInvocation(route: EngineerRoute, projectId: string): EngineerRoute {
  if (route.engine !== 'claude') return route
  const groups = getProviderModelGroups()
  const offers = (id: string): boolean => {
    const g = groups.find((g) => (g.engine || 'claude') === 'claude' && (g.id === id || g.aliases?.includes(id)) && g.eligible !== false)
    if (!g || !g.models.some((m) => m.id === route.model)) return false
    const policy = accountModelToggles(togglesOf(getState().settings), g.modelModes, g.disabledModelEfforts)
    return (!route.effort || modelEffortOn(policy, route.model, route.effort)) && modelAllowed(route.model, route.userSelected, policy)
  }
  const on = bundleHelperAccount(projectId, route.account, route.model, offers)
  if ('error' in on) throw new Error(`Prompt engineer: ${on.error}`)
  return on.id === route.account ? route : { ...route, account: on.id }
}

// The account check is for `account`: the route's own, or the bundle account engineerInvocation chose.
function validateEngineerRoute(route: EngineerRoute, projectId: string, account = route.account): void {
  const current = resolveEngineerRoute(getState().settings, findProject(projectId), getProviderModelGroups(), undefined, chat.chatModel(projectId), chat.chatUserModel(projectId))
  if (current.account !== route.account || current.engine !== route.engine || current.model !== route.model || current.effort !== route.effort || current.userSelected !== route.userSelected) throw new Error('The chat’s orchestrator changed before this call started. Ask again to use its current choice.')
  const group = getProviderModelGroups().find((g) => (g.id === account || g.aliases?.includes(account)) && (g.engine === 'openai' ? 'codex' : g.engine === 'custom' ? 'own' : 'claude') === route.engine)
  if (!group || group.eligible === false || !group.models.some((m) => m.id === route.model)) throw new Error('The prompt engineer’s selected account or model is no longer available.')
  const policy = accountModelToggles(togglesOf(getState().settings), group.modelModes, group.disabledModelEfforts)
  if (route.effort && !modelEffortOn(policy, route.model, route.effort)) throw new Error('The prompt engineer’s selected effort is disabled for this account.')
  if (!modelAllowed(route.model, route.userSelected, policy)) throw new Error(`${route.model} is unavailable for the prompt engineer in Settings > Chat & agents > Models.`)
  if (route.engine === 'own') return
  const candidates = route.engine === 'codex' ? codexAccountCandidates() : accountCandidates()
  const on = candidates.find((a) => a.id === account)
  if (!on) throw new Error('The prompt engineer’s selected account is no longer available.')
  const reading = { ...on, paused: usagePauses().some((a) => a.account === account) }
  if (!usable(reading, route.model)) throw new Error(`Prompt engineer: ${whyNotUsable(reading, route.model)}.`)
}

function logCall(projectId: string, cost: EngineerCost, ok: boolean): void {
  const d = load()
  d.calls = [{ ...cost, projectId, ok }, ...d.calls].slice(0, MAX_CALLS)
  save()
}

// ---- Your answers ----

// Re-run with your answers so far (or after an error, try the same round again).
export function askAgain(projectId: string, cardId: string, rawAnswers: EngineerAnswers): EngineerCard[] {
  // The card keeps its pictures itself until you confirm: none are stored with a round.
  const { images: extraImages, ...rest } = rawAnswers
  const answers = { ...rest, files: cleanChips(rawAnswers.files) }
  const card = findCard(projectId, cardId)
  if (card.editOf) {
    sentEdits().validate(projectId, card.editOf)
    if (typeof answers.original === 'string') card.original = answers.original
    card.editAnswers = answers
  }
  if (card.state === 'thinking') return getCards(projectId)
  if (card.state === 'ready' && card.round >= card.maxRounds) throw new Error('No more rounds: confirm or edit the brief by hand.')
  card.state = 'thinking'
  card.error = undefined
  card.attempt = undefined
  changed(card)
  // After a failed first call there are no answers yet, only your "Additional info".
  void runRound(card, card.result ? answers : extraText(answers) ? { answers: {}, assumptions: {}, extra: answers.extra, files: answers.files } : undefined, true, checkImages(extraImages))
  return getCards(projectId)
}

// The "Usage account: …" line for the card's Account dropdown (null: left as recommended).
// An OpenAI account (workers only, Codex agents) is named by its id like a Claude one: the Agent-call
// guard (main/workerAccount.ts) starts the worker on it. One that can't run workers adds nothing.
function chosenAccount(projectId: string, answers: EngineerAnswers): { line: string | null; codexModel?: string; codexEffort?: string; cloudModel?: string } {
  const project = findProject(projectId)
  // The card omits the recommended account so automatic rotation stays unpinned.
  const chosen = answers.account || (answers.codexModel ? project.workerAccount || project.chatAccount : undefined)
  if (!chosen) return { line: null }
  const providers = providerViews()
  const pickCloud = chosenCloudModelAccount(providers, chosen)
  if (pickCloud) {
    const p = findProject(projectId)
    return { line: briefAccountLine(chosen, { pin: p.accountPin, assigned: accountOf(p), accounts: [{id:chosen,label:pickCloud.name,status:'signed-in'}] }), cloudModel: pickCloud.models[0] }
  }
  if (chosen.startsWith('mp-') && !providers.some(p => p.id === chosen || p.aliases?.includes(chosen))) throw Error('That model connection is no longer available. Choose an account before starting this job.')
  try {
    const p = findProject(projectId)
    const claude = listAccounts(false).map((a) => ({ id: a.id, label: a.label, status: a.status, isDefault: a.isDefault }))
    let openai: ProviderAccountInfo[] = []
    try {
      openai = listProviderAccounts()
    } catch {
      /* no OpenAI accounts */
    }
    const isOpenAi = openai.some((a) => a.id === chosen)
    const pick = pickedOpenAi(chosen, openai)
    if (isOpenAi && !pick) return { line: null }
    const accounts = accountEntries(claude, openai.map(openAiAccountOption)).map((entry) => entry.account)
    const line = briefAccountLine(answers.account, { project: p.chatAccount || p.chatProvider ? undefined : p.workerClaudeAccount, pin: p.accountPin, assigned: accountOf(p), accounts })
    if (!pick) return { line }
    const latest = codexModelsFor(pick.id)
    const account = { models: latest.length ? latest : pick.models }
    const codexModel = cardCodexModel(account, answers.codexModel, p.workerModel)
    const model = workerModelChoices(account).find((m) => m.id === codexModel)
    const codexEffort = answers.codexModel === codexModel && answers.codexEffort && model?.efforts?.includes(answers.codexEffort) ? answers.codexEffort : undefined
    return { line, codexModel, codexEffort }
  } catch {
    return { line: null }
  }
}

export async function confirmCard(projectId: string, cardId: string, rawAnswers: EngineerAnswers): Promise<MessageQueue> {
  if (confirming.has(cardId)) throw Error('This confirmation is already being saved.')
  confirming.add(cardId)
  try { return await confirmCardOnce(projectId, cardId, rawAnswers) } finally { confirming.delete(cardId) }
}
async function confirmCardOnce(projectId: string, cardId: string, rawAnswers: EngineerAnswers): Promise<MessageQueue> {
  const pictures = checkImages(rawAnswers.images)
  const { images: _images, ...rest } = rawAnswers
  const answers = { ...rest, files: cleanChips(rawAnswers.files) }
  const card = findCard(projectId, cardId)
  const editing = card.editOf
  const record = editing ? sentEdits().validate(projectId, editing).record : undefined
  if (editing && typeof rawAnswers.original === 'string') card.original = rawAnswers.original
  const result = card.result
  if (!result) throw new Error('There is no brief to confirm yet.')
  const brief = answers.brief?.trim() || briefToText(result.brief)
  const addins = addinsOf(getState().settings)
  const research = researchFirstOf(answers, {
    original: card.original,
    title: result.brief.title,
    goal: result.brief.goal,
    size: result.size,
    intent: result.intent,
    decision: result.research
  })
  // Only the QQloop tick on this confirmed card enables QQloop (the card sends it ticked by itself for a significant visual result, QQ-09).
  const qqloop = qqLoopOf(answers, { original: card.original, title: result.brief.title, goal: result.brief.goal, intent: result.intent })
  // QQloop's checks on this confirmed click (src/shared/qqReviewKinds.ts, QQ-13): agreed with the helper, or the owner's choice. Nothing else can issue them.
  const qqProject = findProject(projectId)
  const qqPicks = qqPicksOfCard({ project: qqProject, account: answers.account || qqProject.workerAccount || qqProject.accountPin || accountOf(qqProject), settings: getState().settings, ownModel: !!sideSessionProvider(qqProject, accountOf(qqProject)), world: { claude: () => listAccounts(false), openai: listProviderAccounts } }, answers, { original: card.original, title: result.brief.title, goal: result.brief.goal, intent: result.intent, visualCheck: result.visualCheck }, qqloop)
  const qqAny = !!(qqPicks.negotiate || qqPicks.mode)
  const conceptReview = conceptReviewOf(answers, result.intent)
  // The harness adds the directive to this project's worker prompts while the latest brief has it on (conceptReview.ts).
  const account = chosenAccount(projectId, answers)
  if (answers.codexEffort && !account.codexEffort) throw Error('That effort is no longer available for this model and account. Choose the model and effort again.')
  // This is the trusted Confirm & start IPC boundary. Agent prose never writes grants.
  const targetProject = findProject(projectId)
  const targetAccount = answers.account || targetProject.workerAccount || targetProject.chatAccount || targetProject.chatProvider || targetProject.accountPin || accountOf(targetProject)
  const provider = isModelProviderId(targetAccount) ? providerSessionFor(targetAccount, targetAccount === targetProject.workerAccount ? targetProject.workerModel : targetAccount === targetProject.chatProvider ? targetProject.chatProviderModel : account.cloudModel) : undefined
  if (provider && 'error' in provider) throw new Error(provider.error)
  const targetReading = accountCandidates().find((a) => a.id === targetAccount)
  const openAiReading = codexAccountCandidates().find((a) => a.id === targetAccount)
  if (openAiReading && !usable(openAiReading)) throw new Error(`Cannot start: ${whyNotUsable(openAiReading)}.`)
  // Each model judged on the account that would run it, as the card does (accountPolicy.ts modelReadingIn): an
  // account picked on the card as it is; else the bundle account with room for that model (Fable's own week).
  const claudeReadings = targetReading ? accountCandidates() : []
  const readingFor = (model: string): AccountReading => modelReadingIn(targetReading!, claudeReadings, model, { chosen: !!answers.account, now: Date.now() })
  const roster = userRoster(workerPolicyOf(targetProject))
  const selectedWorker = usageWorkerChoice(answers, result, roster, targetReading ? readingFor : undefined).choice
  // The owner's own worker pick binds (OWN-10, src/shared/chosenWorker.ts): one this confirm can't carry as his choice stops
  // here in plain words. It never turns into the engine's suggestion (which is never Fable) or another model.
  const lostPick = provider || account.cloudModel || account.codexModel ? undefined : lostWorkerPick(answers.worker, selectedWorker)
  if (lostPick) throw new Error(lostPick)
  const chosenWorker = selectedWorker?.by === 'user' ? workerByName(selectedWorker.name) : undefined
  const selectedModel = provider && !('error' in provider) ? provider.model : account.cloudModel || account.codexModel || (chosenWorker ? workerRunOf(chosenWorker).model : undefined)
  // An account's automatic default is not an explicit model choice. An explicit OpenAI
  // model can authorize any worker tier for this brief when the tier is left automatic.
  const explicitModel = provider ? !!account.cloudModel || (targetAccount === targetProject.workerAccount ? targetProject.workerModelUserSelected === true : targetProject.chatModelUserSelected === true) : !!account.cloudModel || (account.codexModel ? answers.codexModel === account.codexModel : !!chosenWorker)
  const project = findProject(projectId)
  const durablePick = !!project.workerModelUserSelected && project.workerAccount === answers.account && project.workerModel === selectedModel
  // Cloud choice was checked against its owner-scoped policy above, not another
  // account's global toggle. Confirming that exact virtual account is user intent.
  if (selectedModel && !provider && !account.cloudModel) requireModelAllowed(selectedModel, explicitModel || durablePick)
  const quotaModel = selectedModel || (selectedWorker ? workerRunOf(workerByName(selectedWorker.name)!).model : undefined)
  if (targetReading && quotaModel && !usable(readingFor(quotaModel), quotaModel)) throw new Error(`Cannot start: ${whyNotUsable(readingFor(quotaModel), quotaModel)}.`)
  const workerModelJob = record?.job || issueWorkerModelJob(projectId, selectedModel && explicitModel ? [{
    ...(chosenWorker && !account.codexModel ? { worker: chosenWorker.name } : {}), model: selectedModel,
    ...(account.codexEffort ? { codexEffort: account.codexEffort } : {}),
    account: targetAccount
  }] : [], account.line && answers.account ? [{ account: answers.account }] : [])
  const text = composeEngineered({
    original: card.original,
    brief,
    title: result.brief.title,
    questions: result.questions,
    assumptions: result.assumptions,
    answers,
    // Your pick on the card (binding), else the suggestion; none for "Let the orchestrator decide".
    worker: selectedWorker,
    // "Research first" (src/shared/research.ts): your toggle or a crossed-out assumption, else the engineer's own call
    // (older cards: the word-based guess).
    research,
    researchWhy: research ? result.research?.why : undefined,
    // "Done means checked" (src/shared/addins.ts): reports end with the acceptance criteria, ticked.
    ticks: addins.doneGate,
    // "Ask before you start": the choices the work will face, with the defaults as you left them.
    choices: addins.askBeforeStart ? result.choices : undefined,
    qqloop: qqAny,
    ...(qqAny ? { qqChecks: { ...(qqPicks.mode ? { mode: qqPicks.mode } : {}), ...(qqPicks.visual ? { maker: qqMakerName(qqPicks.visual.reviewer.engine) } : {}) } } : {}),
    // "Concept review" (src/shared/conceptReview.ts): only when ticked; off adds nothing.
    conceptReview,
    // A problem request (src/shared/fiveWhys.ts): the first worker runs a bounded 5 Whys and posts it, never waiting.
    // The card's "5 Whys" box decides: starts as the problem flag; unticked skips it, ticked forces it.
    rootCause: fiveWhysOf(answers, result),
    // Detailed object building (TOOL-32, src/shared/tmsSkill.ts): the card's tick decides (the engineer's call unless the owner
    // ticked or unticked it); the route is code for Evani.dev unless the user's own words name Blender. Off adds nothing.
    tms: tmsSkillOf(answers, result, { available: tmsAvailableIn(hiddenTabsFor(targetProject, getState().settings)) }) ? tmsTargetOf(tmsUserWords(card.original, answers)) : undefined,
    // EGM — Evani Game Builder (TOOL-36, src/shared/egm.ts): only the customer's own tick, and only where the Evani.dev tab is
    // shown (games launch there). Off adds nothing.
    egm: egmOf(answers, result.intent) && tmsAvailableIn(hiddenTabsFor(targetProject, getState().settings)),
    // E.Mesh (TOOL-46, src/shared/emesh.ts): use it, install it on the user's yes, or ask first; none when crossed out or declined.
    emesh: emeshLineOf(result.emesh, answers),
    // The Account dropdown: an account other than the recommended one binds the job's workers to it
    // (the line describes the trusted job metadata recorded above; it cannot grant access).
    accountLine: account.line,
    // An OpenAI account: its chosen Codex model (Astra by default) replaces the Claude worker line.
    codexModel: account.codexModel, codexEffort: account.codexEffort
  })
  // The translations it used become part of the project's glossary.
  const d = load()
  if (!editing) d.glossary[projectId] = mergeGlossary(d.glossary[projectId] ?? [], result.glossary)
  const qqTaskId = record?.qqTaskId || issueQQTask(projectId, card.id, qqAny, card.original, qqPicks)
  const busy = chat.chatStatus(projectId).busy
  // Pictures added on the card go with the message like chat attachments.
  const images = checkImages([...card.imageData, ...(editing ? [] : chipImages(answers.files)), ...pictures], MAX_SENT_IMAGES)
  if (editing && record) {
    const previous = record.answers
    const choiceChanged = answers.worker !== previous?.worker || answers.account !== previous?.account || answers.codexModel !== previous?.codexModel || answers.codexEffort !== previous?.codexEffort
    let assignment: EditAssignment | undefined
    if (choiceChanged) {
      // An OpenAI card has no Claude worker picker. Keep the bound worker, or
      // use the usual suggestion for a queued task that has no worker yet.
      const worker = account.codexModel
        ? record.assignment?.worker ?? selectedWorker?.name ?? suggestedWorker(result, roster).name
        : selectedWorker?.name ?? record.assignment?.worker
      const accountChanged = answers.account !== previous?.account
      const accountId = account.codexModel ? targetAccount : accountChanged ? answers.account || accountOf(findProject(projectId)) : record.assignment?.account || answers.account || accountOf(findProject(projectId))
      const openai = getProviderModelGroups().some((g) => g.id === accountId && g.engine === 'openai')
      const model = account.cloudModel || (openai ? (account.codexModel || record.assignment?.model || '') : (worker && workerByName(worker) ? workerRunOf(workerByName(worker)!).model : ''))
      if (!worker || !model) throw Error('Pick a specific available agent before replacing this worker.')
      assignment = { worker, account: accountId, model, ...(account.codexEffort ? { codexEffort: account.codexEffort } : {}) }
    }
    const { editOf: _edit, editAnswers: _seed, ...savedCard } = card
    // A message sent without a card gets its archive card here (editWithEngineer).
    const archive = { ...savedCard, id: record.card?.id ?? randomUUID() }
    // Replacement startup receives these confirmed settings from its first
    // step. The original run keeps its own consent if replacement fails.
    if (assignment && (!sameAssignment(assignment, record.assignment) || answers.codexEffort !== previous?.codexEffort)) confirmedEditQQ.set(record.id, issueQQTask(projectId, archive.id, qqAny, card.original, qqPicks))
    try {
      await sentEdits().save(projectId, { token: editing.token, revision: editing.revision, text: card.original, ...(assignment ? { assignment } : {}) }, { text: withMentionNotes(text, userProjects(getState().projects), mentionThreadsFor(projectId), card.original), images, card: archive, answers, display: card.original, brief })
    } finally { confirmedEditQQ.delete(record.id) }
    if (record.stageConfirmation && record.submittedRequest) {
      if (record.promptStages) record.stageHistory = [...(record.stageHistory ?? []), structuredClone(record.promptStages)]
      record.stageConfirmation = { ...record.stageConfirmation, research: research ? 'requested' : answers.research === false ? 'skipped' : 'off', concept: conceptReview }
      const task = qqTaskOf(findProject(projectId), record.qqTaskId)
      if (task && record.qqTaskId) record.stageConfirmation.qq = { id: record.qqTaskId, task: { ...withQQPicks(task, qqPicks), enabled: qqAny }, defaultCap: record.stageConfirmation.qq?.defaultCap ?? qqRoundsOf(getState().settings.qqRounds), briefCap: qqRoundsFromBrief(text) }
      if (record.promptStages) {
        if (record.promptStages.confirmation.research !== record.stageConfirmation.research) delete record.promptStages.research
        if (record.promptStages.confirmation.concept !== record.stageConfirmation.concept) delete record.promptStages.concept
        record.promptStages.confirmation = structuredClone(record.stageConfirmation)
        record.promptStages.revision++
        if (!qqAny) delete record.promptStages.qq
        else if (record.stageConfirmation.qq && record.promptStages.qq?.taskId !== record.stageConfirmation.qq.id) record.promptStages.qq = { taskId: record.stageConfirmation.qq.id }
        delete record.promptStages.qq?.pending
        delete record.promptStages.qq?.reviewedRevision
        delete record.promptStages.qq?.reviewedContent
      }
      save()
    }
    d.glossary[projectId] = mergeGlossary(d.glossary[projectId] ?? [], result.glossary)
    const acceptedQQTask = record.qqTaskId || qqTaskId
    if (acceptedQQTask) updateState(() => { const task = findProject(projectId).qqTasks?.[acceptedQQTask]; if (task && task.cardId === record.card?.id) { delete task.code; delete task.codeReviewer; delete task.visual; delete task.negotiate; delete task.mode; delete task.visualTopic; Object.assign(task, qqPicks); task.enabled = qqAny; task.original = card.original } })
    removeCard(card)
    return queue.getQueue(projectId)
  }
  const resultQueue = await deliver(projectId, text, images, busy ? 'queue' : 'steer', false, workerModelJob, qqTaskId, { card: structuredClone(card), answers }, true, undefined, card.replyTo, card.jobCeo === true)
  removeCard(card)
  if (card.fromStep) planConfirmed?.(projectId, card, busy) // its Next steps entry leaves the list as sent
  return resultQueue
}

// Read-only transport; confirmed records retain their existing owner/submission IDs. Once the project's
// files are checked and fingerprinted (viewsReady): never the first build in one blocking go.
export async function getSentMessageViews(projectId: string): Promise<SentMessageView[]> {
  await viewsReady(projectId)
  const list = await sentViewList(projectId)
  rememberSentViews(projectId, list) // "@" names threads as the tab does, from these requests (mentionThreads.ts)
  return list
}
// Tests only (tests/composerAcceptance.test.mjs renders the window's composer against this module, with the
// window's store read synchronously): the same rows at once. Evani.App itself never builds the list this way.
export function sentMessageViewsForTests(projectId: string): SentMessageView[] {
  const records = load().submissions.filter((r) => r.projectId === projectId)
  return parentStages.batch(() => records.map((r) => sentEdits().viewOf(r)), true)
}

const originalSends = new Map<string, Promise<MessageQueue>>()
export async function sendOriginal(projectId: string, cardId: string): Promise<MessageQueue> {
  const key = JSON.stringify([projectId, cardId])
  const pending = originalSends.get(key)
  if (pending) return pending
  const card = findCard(projectId, cardId)
  if (card.editOf) throw Error('Confirm the revised card to update this same work. Cancel leaves the original running.')
  // Only as your own explicit click on the card (never automatic; promptEngineerGate.ts). Owner's choice: it also works
  // while the brief is still being written (that round is stopped, so no brief arrives later) and after it failed.
  const wasWriting = card.state !== 'ready' && card.state !== 'error'
  if (wasWriting) rounds.get(card.id)?.abort()
  const accepted = deliver(projectId, card.original, card.imageData, card.mode, false, undefined, undefined, undefined, true, undefined, card.replyTo, card.jobCeo === true).then(result => { removeCard(card); return result }).catch((e) => {
    // Not sent: the stopped round can't finish the card, so it shows as failed with Try again.
    if (wasWriting && load().cards.includes(card)) { Object.assign(card, { state: 'error', error: 'Your original wording could not be sent. Press Try again.', attempt: undefined }); changed(card) }
    throw e
  }).finally(() => originalSends.delete(key))
  originalSends.set(key, accepted)
  return accepted
}

// Phone-created pictures return to that composer's draft on Cancel. Desktop cards retain the existing privacy boundary.
export function cancelPhoneCard(projectId: string, cardId: string): { text: string; images: ImageAttachment[] } {
  const card = findCard(projectId, cardId)
  const images = card.source === 'phone' ? card.imageData : []
  return { text: cancelCard(projectId, cardId), images }
}

// Drop the card; returns your words so the window can put them back in the box.
export function cancelCard(projectId: string, cardId: string): string {
  const card = load().cards.find((c) => c.id === cardId && c.projectId === projectId)
  if (!card) return ''
  if (card.editOf) { sentEdits().cancel(projectId, card.editOf.token); removeCard(card); return '' }
  removeCard(card)
  return card.fromStep ? '' : card.original // a reopened saved plan stays in Next steps; its words aren't put back in the box
}

// ---- Glossary (Settings) ----

export function getGlossaries(): Record<string, GlossaryEntry[]> {
  return { ...load().glossary }
}

export function setGlossary(projectId: string, entries: GlossaryEntry[]): Record<string, GlossaryEntry[]> {
  const d = load()
  const clean = entries
    .map((e) => ({ ...e, casual: String(e.casual ?? '').trim(), term: String(e.term ?? '').trim() }))
    .filter((e) => e.casual && e.term)
  if (clean.length) d.glossary[projectId] = clean
  else delete d.glossary[projectId]
  save()
  return getGlossaries()
}

// What the calls have cost (Settings).
export function getCallSummary(): { calls: number; costUsd: number; tokens: number; unpricedCalls: number; last?: EngineerCallLog } {
  const calls = load().calls
  return {
    calls: calls.length,
    costUsd: calls.reduce((sum, c) => sum + (c.costUsd ?? 0), 0),
    tokens: calls.reduce((sum, c) => sum + (c.tokens ?? 0), 0),
    unpricedCalls: calls.filter((c) => c.costUsd === undefined).length,
    last: calls[0]
  }
}

// ---- IPC (registered from index.ts) ----

export function registerPromptEngineerIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  sentEdits() // installs identity validation before queues can deliver after startup
  const id = (projectId: string) => findProject(projectId).id
  handle('message:edits', (projectId: string) => getSentMessageViews(id(projectId)))
  handle('message:editOpen', (projectId: string, submissionId: string) => openSentEdit(id(projectId), String(submissionId)))
  handle('message:editSave', async (projectId: string, input: SaveSentEdit) => {
    // An edit sent through the prompt engineer is saved by confirming its card only (editWithEngineer).
    if (load().cards.some((c) => c.projectId === id(projectId) && c.editOf?.token === input?.token)) throw Error('Reopen and confirm this edit’s prompt engineer card, or cancel it, first.')
    return sentEdits().save(id(projectId), input)
  })
  handle('message:editEngineer', (projectId: string, input: SaveSentEdit) => editWithEngineer(id(projectId), input))
  handle('message:editCancel', (projectId: string, token: string) => sentEdits().cancel(id(projectId), String(token)))
  // `jobCeo`: the message box's per-job CEO pick (only true counts; the window can send it, never an agent).
  handle('pe:engineer', (projectId: string, text: string, images: ImageAttachment[], mode: SendMode, source: EngineerSource, checkIfQueued?: boolean, via?: string | null, replyTo?: string | null, jobCeo?: boolean | null) =>
    engineerPrompt(id(projectId), String(text ?? ''), {
      images: checkImages(images, MAX_SENT_IMAGES),
      mode: mode === 'queue' ? 'queue' : 'steer',
      source,
      checkIfQueued: checkIfQueued === true,
      via: via === 'engineer' || via === 'straight' ? via : undefined,
      replyTo: typeof replyTo === 'string' && replyTo ? replyTo : undefined,
      jobCeo: jobCeo === true
    }).then(desktopOutcome)
  )
  handle('pe:cards', (projectId: string) => getCards(id(projectId)))
  handle('pe:askAgain', (projectId: string, cardId: string, answers: EngineerAnswers) => askAgain(id(projectId), cardId, answers))
  handle('pe:confirm', (projectId: string, cardId: string, answers: EngineerAnswers) => confirmCard(id(projectId), cardId, answers).then(queueForWindow))
  handle('pe:original', (projectId: string, cardId: string) => sendOriginal(id(projectId), cardId).then(queueForWindow))
  handle('pe:cancel', (projectId: string, cardId: string) => cancelCard(id(projectId), cardId))
  handle('pe:setProject', (projectId: string, value: boolean | null) => setProjectPromptEngineer(id(projectId), value))
  handle('pe:glossary', () => getGlossaries())
  handle('pe:setGlossary', (projectId: string, entries: GlossaryEntry[]) => setGlossary(id(projectId), Array.isArray(entries) ? entries : []))
  handle('pe:calls', () => getCallSummary())
  // The model and effort it runs on (Settings > General), and the models to pick from.
  handle('pe:run', () => engineerRunSettings(getState().settings))
  handle('pe:setRun', (change: { model?: string | null; providerId?: string; effort?: string }) => {
    const valid = validateEngineerRun(change)
    updateState((s) => {
      Object.assign(s.settings, valid)
    })
    return engineerRunSettings(getState().settings)
  })
  handle('pe:models', (refresh?: boolean) => (refresh ? refreshEngineerModels() : savedEngineerModels()))
}
