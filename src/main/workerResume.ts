// Workers that ended early, wired to the app (the rules: workerEndCore.ts and
// src/shared/workerEnd.ts). Driven by what Evani.App already sees, never a loop:
//   - a worker's SubagentStop (its last words: a usage limit or an API error is a failure),
//   - Claude Code's task notifications (failed; stopped by you, by the orchestrator's
//     TaskStop, or by a restart),
//   - an orchestrator stopping by itself mid-run (its open workers failed with it),
//   - a handover whose fresh worker never started (checked when the orchestrator's next
//     turn ends, or after a wake-up),
//   - usage readings and limits (a try waiting for usage goes once the project's account
//     can take work again; the account policy moves it in Automatic, a pin or Manual waits),
//   - once at start-up, for leftovers from before Evani.App closed.
// Stopped on purpose goes to Archived ("Stopped on purpose", Restore); failed is picked back
// up (3 tries, about 1, 5 and 15 minutes apart), then shows under "Couldn't finish" with
// Try again, and one "needs you" card.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { createWorkerRecoveryLedger, declinedRecoveryAction } from './workerRecoveryCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import type { AgentRun, Project } from '../shared/types'
import { HEALTHY_WHY_MAX, endKind, type HealthyMark, type RunEvidence } from '../shared/runStatus'
import { freshReading, usable, usedPercent, headroom, type AccountReading } from '../shared/accountPolicy'
import { FAIL_WHY, gaveUpText, isBeingResumed, stillGoing, tickedPlan } from '../shared/workerEnd'
import { tabMayWake } from '../shared/tabHelper'
import { handInRecorded } from './handInCheck'
import { carriedOnIds, chainBinding, MEMORY_WHY } from '../shared/threadChain'
import { markJobsStopped, promptStagesRuntime } from './promptStagesBridge'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { ownRequest } from '../shared/tabParent'
import { sourceOf } from '../shared/askUser'
import { endPausedRun, getActivity, handleHook, onHookEvent, onRunEnded, onRunRelinked, relinkRun, setPlan, setRunEnd, updateExternalRun } from './activity'
import { workerPauses } from './workerPause'
import * as chat from './chat'
import { findProject, getState, updateState } from './store'
import { asyncGit, mergedCheck } from './mergedCommitCore'
import { chooseUserJob, userJobOf } from './workerModelJobs'
import { boundById } from './startBinding'
import { accountOf } from './accountDirs'
import { accountCandidates } from './accountCandidates'
import { codexAccountCandidates, codexModelsFor, onCodexUsage, refreshCodexUsage } from './providerAccounts'
import { codexCapacity } from '../shared/codexUsage'
import { autoPauseOf } from '../shared/shrink'
import { usagePauseOf, usagePauses } from './usagePauseControl'
import { onRateLimited, onUsage } from './usage'
import { toolGate } from './toolGate'
import { isVibeDeckPaused } from './pausedWorkers'
import { checkWorker, continuationPrompt, readLastWords, readOriginalBrief } from './pausedWorkersCore'
import { safeguardRetryOn, safetyWorkerFor } from '../shared/safeguardRetry'
import { researchDelivered } from '../shared/researchDelivered'
import { rosterFor, workerPolicyOf, workerRunOf } from '../shared/workers'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { agentFile, sessionFile } from './transcript'
import { onAddinEvent } from './addinHooks'
import { setCarryOnStore, storedCarryOnText } from './carryOnRef'
import { carriedPlanNote } from '../shared/planCarry'
import { briefWithPlan } from '../shared/carryOnRef'
import { handedOverRun, handoverLeftover, replacedBy } from '../shared/carriedOn'
import { tryAgainTarget } from './carriedOnRouteCore'
import { carryProgress, handoverBrief } from './leanCore'
import { redactSecrets } from './secretRedact'
import { carryOnBriefOf } from './taskBriefs'
import { addTidyHold, onUserArchived } from './threadTidy'
import { endNeverStartedRuns } from './ghostWorker'
import { resumePlanFile } from './update'
import { askRequests, onAttentionAnswer, pendingAsks, raiseAttention, settleAttention } from './askUserControl'
import { blockedKey, pickedIndex } from './attentionCore'
import { afterHealthReport, headless } from './health'
import { getThreadReviews } from './threadReview'
import { isSideBySide } from './sideBySide'
import { withQQSeed } from './qqLoopCore'
import { qqConsentId } from './qqConsent'
import {
  carrierAfterSaidDone,
  CLOSING_GRACE_MS,
  classifyEnd,
  incompleteTaskKey,
  createResumeRunner,
  findCarrier,
  misLinkedCarriers,
  readLastReply,
  saidAlreadyDoneFor,
  withLink,
  type EndClass,
  type EndEvidence,
  type ResumeRunner
} from './workerEndCore'
import { createStallWatch, orchestratorCheckNotes, type StallWatch } from './threadStallCore'
import { computerRunSinceOf, queue } from './computerQueue'
import { stallCheckLine } from '../shared/computerQueue'
import { addCheck, checkText } from '../shared/threadHelp'
import { ACTIVE_TASK_HOLD, activeTaskHolds, continuesOwnConversation, createWaitIndex, matchWaitTarget, unfinishedHead, waitIndex, type WaitingFor } from '../shared/dependencyWait'
import { groupThreads } from '../shared/threadChain'
import { blockedStep, classifyBlock, othersHold, ownerResumeDue, pendingFromRequest, type PendingItem } from '../shared/stepBlock'
import { onActivityChange } from './activity'
import { unarchiveThread } from './activity'
import { carrierOf, tryAgainArchivedNote } from '../shared/archivedThread'
import { runFallbackFor } from './modelFallbackNow'
import { placeClaude, placementJob, refreshClaudePlacement, claudeContinuationBlocked, claudeContinuationState, claudeReadings, confirmClaudeContinuation } from './claudePlacement'
import { bundleWaitWords, firstBundleReset } from '../shared/claudeBundle'
import { hasSessionOfItsOwn, ownSessionWorkers } from './ownSessionWorkers'
import { lifeOf, remedyFor, setStallSink } from './sessionLife'
import { heldWait, lastMove } from '../shared/jobWaits'
import { lineVouches, mergeLineEvidence } from '../shared/mergeLine'
import { runnerHoldWords } from './jobWaitsCore'
import { waitsOn } from './jobWaitsMode'
import { recordWaitsFor } from './jobReadersHook'
import { bindWaitResume, waitsNow } from './jobWaitsHook'
import { bindCarried, engineKnows, noteTodayResume, resumeViaEngine } from './jobResumeHook'
import { resumeMode, resumeOn } from './jobResumeMode'
import type { ResumeWhy } from '../shared/jobResume'
import { runTranscriptFile } from './transcript'

const log = (line: string) => console.log(`[resume] ${line}`)
const TEST = headless && process.env.VIBEDECK_CHAT_TEST === '1'
// Test instances can shorten every wait (the UI check): VIBEDECK_RESUME_FAST=60 makes a minute a second.
const FAST = Math.max(1, Number(process.env.VIBEDECK_RESUME_FAST) || 1)
const STARTUP_MS = TEST ? 1500 : 30_000 // after thread tidy's own start-up pass (20 s)
const ACCEPT = ['Try again', 'Leave it']
const recoveryLedger = createWorkerRecoveryLedger(path.join(app.getPath('userData'), 'evani-platform', 'worker-recovery.json'))

const key = (projectId: string, runId: string) => `${projectId}\n${runId}`
const projectOf = (projectId: string): Project | undefined => getState().projects.find((p) => p.id === projectId)
const runOf = (projectId: string, runId: string): AgentRun | undefined => getActivity(projectId).runs.find((r) => r.id === runId)

// ---- Handoffs: the fresh worker's brief, kept until a fresh worker carries it on ----

type Handoff = { prompt: string; worker?: string; at: number }
const handoffFile = () => path.join(app.getPath('userData'), 'worker-resume.json')
let handoffs: Record<string, Handoff> | null = null
function loadHandoffs(): Record<string, Handoff> {
  if (handoffs) return handoffs
  try {
    handoffs = JSON.parse(fs.readFileSync(handoffFile(), 'utf8')) as Record<string, Handoff>
  } catch {
    handoffs = {}
  }
  // A week is plenty: older ones are no longer picked back up.
  for (const [k, h] of Object.entries(handoffs)) if (!h || Date.now() - h.at > 7 * 86_400_000) delete handoffs[k]
  return handoffs
}
function saveHandoff(projectId: string, runId: string, h: Handoff | null): void {
  const all = loadHandoffs()
  if (h) all[key(projectId, runId)] = h
  else if (all[key(projectId, runId)]) delete all[key(projectId, runId)]
  else return
  try {
    writeFileAtomicSync(handoffFile(), JSON.stringify(all)) // never cut short by a crash (code audit 2026-10-22)
  } catch (e) {
    log(`couldn't save handoffs: ${(e as Error).message}`)
  }
}

function rebuildHandoff(project: Project, run: AgentRun): { prompt: string; worker?: string } | null {
  const stored = loadHandoffs()[key(project.id, run.id)]
  if (stored) return { prompt: stored.prompt, ...(stored.worker ? { worker: stored.worker } : {}) }
  const transcript = agentFile(project, run.id)?.file ?? null
  const note = (transcript && readLastReply(transcript)) || String(run.summary ?? '').replace(/^[^\n]*\n+/, '').trim()
  if (!note) return null
  return { prompt: handoverBrief({ task: run.task, worker: run.worker, note, brief: carryOnBriefOf(project.id, run) ?? (transcript ? readOriginalBrief(transcript) : null), previousId: run.id, run }) }
}

// ---- Can the project's account take work (the account policy's "usable" signal) ----

const testUsable = new Map<string, boolean>() // test instances: a made-up signal per project ('*': all)

function readingOf(projectId: string): AccountReading | null {
  const project = projectOf(projectId)
  if (!project) return null
  const account = project.chatAccount || accountOf(project)
  const paused = new Set(usagePauses().map((v) => v.account))
  const c = (project.chatAccount ? codexAccountCandidates() : accountCandidates()).find((x) => x.id === account)
  if (project.chatAccount && !c) return { id: account, status: 'signed-out' }
  return c ? freshReading({ ...c, paused: paused.has(c.id) }, Date.now()) : null
}

// Runs the owner released with Try again: an unconfirmed or open-step checkpoint no longer holds them (once).
const ownerConfirmed = new Set<string>()
function ownerReleases(runId: string): void {
  ownerConfirmed.add(runId)
  try { confirmClaudeContinuation(runId) } catch { /* the ledger is unavailable: the hold stays */ }
}

// Any Claude run with a known model is placed across the whole Claude bundle (its own account and model);
// undefined: not a bundle-placed run (OpenAI, another provider, or no model known).
function bundlePlacement(projectId: string, run?: AgentRun): boolean | undefined {
  const p = projectOf(projectId)
  // Own-session runs only: a worker inside the orchestrator's chat resumes on the chat's account.
  if (!p || !run?.workerSessionId || run.modelProvider || run.codexThreadId || !run.model || p.chatAccount || p.chatProvider) return undefined
  if (!ownerConfirmed.has(run.id)) {
    if (claudeContinuationBlocked(run.id)) return false
    if (run.claudeCheckpoint && !run.claudeCheckpoint.safe) return false
  }
  // The owner's own choice is binding until Claude itself refuses it (OWN-08).
  // His later pick in Threads (Automatic included) replaces it.
  const ownerAccount = run.accountChoiceProvenance === 'user' ? run.accountChoice : (run.accountChoiceProvenance && run.accountChoice) || run.ownerAccount
  const explicit = ownerAccount || p.workerAccount || p.workerClaudeAccount || p.accountPin
  // A saved Fable helper with no Fable room anywhere is ready once Opus has room: it carries on on Opus extra-high (threadDirect.ts).
  // The owner's own card choice for it first (a switch now, or keep it waiting), else OWN-10's fallback.
  const fallback = runFallbackFor(run)
  return 'account' in placeClaude({ ...placementJob(p, `usage-ready:${run.id}`, fallback?.model ?? run.model, run.claudeCheckpoint?.estimate ?? 5, explicit), worker: true, ...(fallback ? { effort: fallback.effort } : run.claudeCheckpoint?.effort ?? run.effort ? { effort: String(run.claudeCheckpoint?.effort ?? run.effort) } : {}), current: run.account || accountOf(p), resumeRun: run.id, ...(ownerAccount ? { ownerChoice: true } : {}) }, false, !!run.modelUserSelected)
}

function usableNow(projectId: string, run?: AgentRun): boolean {
  const forced = testUsable.get(projectId) ?? testUsable.get('*')
  if (forced !== undefined) return forced
  if (run?.account && (run.codexThreadId || run.codexModel)) {
    const pause = autoPauseOf(getState().settings), limit = pause.enabled ? pause.percent : 100
    // Credits the account holds count as room (the owner, 2026-11-14, QQ-07); they have no plan percentage to compare.
    return codexAccountCandidates().some(a => (a.id === run.account || getState().settings.accountMode === 'automatic')
      && !!a.codex && usable(a)
      && (codexCapacity(a.codex.usage, Date.now()).state === 'credits' || (codexCapacity(a.codex.usage, Date.now()).state === 'plan' && (usedPercent(a) ?? 100) + 3 <= limit && (headroom(a) ?? 0) >= 3))
      && (!run.codexModel || codexModelsFor(a.id).some(m => m.id === run.codexModel)))
  }
  const placed = bundlePlacement(projectId, run)
  if (placed !== undefined) return placed
  const r = readingOf(projectId)
  return !r || usable(r)
}

// When it should be able to again (its known reset), for one wake-up and its row's "resets about …". A run placed across
// the Claude bundle can carry on on any of its accounts: the first account to have room again (claudeBundle.ts).
function usableAt(projectId: string, run?: AgentRun): number | undefined {
  if (testUsable.size) return undefined
  if (run && bundlePlacement(projectId, run) !== undefined) {
    const first = firstBundleReset(claudeReadings(), run.model, Date.now())
    if (first !== undefined) return first + 30_000
  }
  const r = readingOf(projectId)
  if (!r) return undefined
  const at = [r.limited ? r.limitedUntil : undefined, (r.sessionPercent ?? 0) >= 100 ? r.sessionResetsAt : undefined, (r.weeklyPercent ?? 0) >= 100 ? r.weeklyResetsAt : undefined].filter(
    (t): t is number => typeof t === 'number'
  )
  return at.length ? Math.max(...at) + 30_000 : undefined
}

// ---- Sending a try ----

// Test instances never reach Claude: a try is recorded and its worker's events are made up.
type Outcome = 'finish' | 'error' | 'usage' | 'hang'
const testOutcomes = new Map<string, Outcome[]>()
const testSent: { projectId: string; text: string; shown: string; at: number }[] = []
let testSeq = 0

// Test copies: each message to the orchestrator is also written to logs/resume-test.jsonl (scripts/resume-crash-check.mjs).
function testFileLog(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'resume-test.jsonl'), JSON.stringify({ at: Date.now(), ...line }) + '\n')
  } catch { /* the check reads what is there */ }
}

function simulateTry(project: Project, text: string): void {
  const id = /The worker (\S+) \(/.exec(text)?.[1]
  if (!id) return
  const run = runOf(project.id, id)
  if (!run) return
  const outcome = testOutcomes.get(key(project.id, id))?.shift() ?? 'finish'
  if (outcome === 'hang') return
  const fresh = /call the Agent tool|Start a fresh worker/.test(text)
  const prompt = /<continue[^>]*>([\s\S]*?)<\/continue>/.exec(text)?.[0] ?? text
  const agentId = fresh ? `${id.slice(0, 6)}r${++testSeq}` : id
  setTimeout(() => {
    if (fresh) handleHook(project, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: run.worker, description: run.task, prompt } })
    handleHook(project, { hook_event_name: 'SubagentStart', agent_id: agentId, agent_type: run.worker })
    handleHook(project, { hook_event_name: 'PreToolUse', agent_id: agentId, tool_name: 'Read', tool_input: { file_path: path.join(project.path, 'README.md') } })
    const last =
      outcome === 'error' ? 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}' : outcome === 'usage' ? "You've hit your usage limit · resets 5pm" : 'Done: carried on from where it left off and finished.'
    setTimeout(() => handleHook(project, { hook_event_name: 'SubagentStop', agent_id: agentId, agent_type: run.worker, last_assistant_message: last }), 1200)
  }, 600)
}

// ---- Stage 5 S4: the try goes to Evani.App's resume engine (jobs.resume on) ----

// Why this try picks the job up (the engine's words and whether it counts as a real-failure try).
export function whyOfEnd(run: AgentRun, byOwner: boolean): ResumeWhy {
  if (byOwner) return 'try-again'
  const e = run.end
  if (e?.afterWait) return /answer|decision|you\b/i.test(e.afterWait) ? 'answer' : /usage/i.test(e.afterWait) ? 'usage' : /device/i.test(e.afterWait) ? 'device' : 'wait'
  if (e?.failure === 'usage') return 'usage'
  if (run.endedHow === 'interrupted') return 'restart'
  if (e?.failure === 'error' || e?.failure === 'crash') return 'error'
  return 'lost'
}
// The engine carries out every try but a safety-check stop's (its own ladder picks another model) and a handover's
// (its brief is the handoff note).
const engineRoutes = (run: AgentRun): boolean => run.end?.kind === 'failed' && run.end.failure !== 'safety' && run.end.failure !== 'unfinished_handover'
// The owner's answer it waited on: its own card's, or the orchestrator's card for its request.
function answerFor(projectId: string, run: AgentRun): string | undefined {
  const sid = run.start?.request?.submissionId ?? run.submittedRequest?.submissionId
  return askRequests()
    .filter((a) => a.projectId === projectId && a.state === 'answered' && !!a.answer && (a.agentId === run.id || (a.agentId === 'orchestrator' && !!sid && a.submittedRequest?.submissionId === sid)))
    .sort((x, y) => (y.answeredAt ?? 0) - (x.answeredAt ?? 0))[0]?.answer
}
// true: the engine took the try (done, waiting for usage, or already in hand); false: today's path below.
async function sendViaEngine(projectId: string, run: AgentRun): Promise<boolean> {
  const byOwner = ownerConfirmed.delete(run.id)
  const why = whyOfEnd(run, byOwner)
  const answer = why === 'answer' ? answerFor(projectId, run) : undefined
  const out = await resumeViaEngine(projectId, run.id, why, { byOwner, countsAsTry: !byOwner, ...(answer ? { answer } : {}) })
  if (!out) return false
  if (out.ok || out.code === 'busy') return true
  if (out.code === 'usage') {
    // Its account has no room now: it waits for usage (never a try, never a new helper on another account by itself).
    const cur = runOf(projectId, run.id)
    if (cur?.end?.kind === 'failed') setRunEnd(projectId, run.id, { ...cur.end, failure: 'usage', reason: FAIL_WHY.usage, phase: 'waitingUsage' })
    return true
  }
  if (out.code === 'held' || out.code === 'failed') throw Error(out.why)
  log(`${run.task} (${run.id}): the resume engine can't take it (${out.why}); today's path carries it on`)
  return false
}

async function send(projectId: string, text: string, shown: string, run?: AgentRun): Promise<void> {
  const project = findProject(projectId)
  if (run && engineRoutes(run)) {
    // Stage 5 S4 (jobs.resume on): Evani.App picks it back up itself (test copies too: the engine's sessions are made up there).
    if (resumeOn()) { if (await sendViaEngine(projectId, run)) return }
    // Shadow: what the engine would do beside today's message to the orchestrator (nothing it decides is acted on).
    else if (resumeMode() === 'shadow') noteTodayResume(projectId, run.id, whyOfEnd(run, ownerConfirmed.has(run.id)), run.workerSessionId && run.claudeCheckpoint ? 'own-session' : /<continue/.test(text) ? 'fresh-worker' : 'send-message')
  }
  if (TEST) {
    testSent.push({ projectId, text, shown, at: Date.now() })
    testFileLog({ kind: 'orchestrator-message', projectId, runId: run?.id ?? null, head: text.slice(0, 160) })
    simulateTry(project, text)
    return
  }
  const recovery = !!run
  if (recovery) { const reason = recoveryHold(projectId, run!); if (reason) throw Error(reason) }
  if (run && run.claudeCheckpoint && continuesOwnConversation(run)) {
    if (!run.claudeCheckpoint.safe && !ownerConfirmed.delete(run.id)) throw Error('The saved worker has an unresolved step. Its existing checkpoint is kept pending; no replacement was started. Press Try again to let it continue from there.')
    const { resumeClaudeHelper } = await import('./threadDirect')
    await resumeClaudeHelper(projectId, run, 'Continue the same authorized task from this saved conversation. Inspect completed results and continue unfinished work without repeating completed operations.', () => !recoveryHold(projectId, run), true)
    return
  }
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  if (recovery) { const reason = recoveryHold(projectId, run!); if (reason) throw Error(reason) }
  chat.sendMessage(project, text, [], { auto: true, shown, workerModelJob: run ? boundOf(projectId, run).job : undefined, continueWorkerModelJob: true, recoveryOf: run?.id, qqTaskId: run?.qqTaskId })
}

// The account that owns a project's work (AgentRun.submittedRequest.owner).
const ownerOf = (p: Project): string => JSON.stringify([p.id, p.path, p.chatAccount ? 'codex' : p.chatProvider ? 'own' : 'claude', p.chatAccount || p.chatProvider || accountOf(p)])

// What this worker's thread is bound to (threadChain.ts chainBinding), its own record first.
function boundOf(projectId: string, run: AgentRun): ReturnType<typeof chainBinding<AgentRun>> {
  return chainBinding<AgentRun>(run, getActivity(projectId).runs, (request) => promptStagesRuntime()?.recordOf(request as SubmittedRequest)?.job)
}

// Being closed (closingArchiveCore.ts): it archives once it stops, so nothing picks it back up meanwhile.
const CLOSING_HOLD = 'This task is being closed (archived once its helper stops). Restore it explicitly before continuing.'

function recoveryHold(projectId: string, run: AgentRun): string | null {
  if (run.workerSessionId && !run.modelProvider && !run.codexThreadId && claudeContinuationBlocked(run.id)) return 'The previous worker has no confirmed execution end. Its saved task is kept pending; no automatic replay was started.'
  try { recoveryLedger.used(incompleteTaskKey(run)) } catch { return 'Automatic recovery storage is unavailable. Nothing will be retried until it is repaired.' }
  const p = projectOf(projectId), bound = boundOf(projectId, run), original = bound.request
  if (run.archived) return 'This task was archived. Restore it explicitly before continuing.'
  if (run.closing) return CLOSING_HOLD
  // Stage 5 S3, jobs.binding on: a helper started with its ids is tied to its job and request by id
  // (startBinding.ts). Its pick-up goes by them: never "no verified binding", "another account" or "a different
  // task is active" (fault 1 of the Stage 4 audit); its pick-up message carries its own job (send).
  let byId = false
  try { byId = !!p && boundById(run, projectId) } catch { byId = false }
  // Stage 5 S4, jobs.resume on: the job record knows its task (by its own id, or the ids its start carried, shadow too),
  // so it is bound by id: never "no verified original task binding" (a finished helper landed in needs help for that).
  // Its own start ids (S3 records them on every new start, in the shadow too) bind it even while the record is off.
  if (!byId && p && resumeOn()) byId = engineKnows(projectId, run) || !!run.start?.jobId
  if (p && byId) {
    if (original && greetingOnly(original.text)) return GREETING_NO_WORK
    if (run.end?.kind === 'stopped' || run.paused || pausing(projectId, run.id)) return 'This task is stopped or paused; use its existing Resume control.'
    return humanPrerequisite(projectId, run.id)
  }
  if (!original || !bound.job) return 'This saved worker has no verified original task binding. Resume the original task explicitly; this worker cannot be safely restarted by itself.'
  if (!p || original.owner !== ownerOf(p) || original.projectId !== projectId) return 'The original task belongs to a different account or project. Resume it explicitly on its intended account.'
  if (greetingOnly(original.text)) return GREETING_NO_WORK
  if (run.end?.kind === 'stopped' || run.paused || pausing(projectId, run.id)) return 'This task is stopped or paused; use its existing Resume control.'
  // Against the task you chose, not the one Evani.App's own message (another thread's check-in,
  // recovery or handover) last moved the orchestrator to (workerModelJobs.ts userJobOf). Only a pick-up through the
  // orchestrator's chat can be filed under the wrong task; one that carries on in its own saved conversation (send
  // below) can't, so it is never held for this (dependencyWait.ts activeTaskHolds).
  if (activeTaskHolds({ ...run, workerModelJob: bound.job }, userJobOf(p))) return ACTIVE_TASK_HOLD
  return humanPrerequisite(projectId, run.id)
}

// ---- Waiting for other work (src/shared/dependencyWait.ts) ----

// The other work this ended thread only waits for, or null (then its recovery goes on as before).
//   held is the active-task hold: another task is the active one, and that task still has
//     unfinished threads: it waits for them (then its own task takes its turn).
//   no hold: its plan has a blocked step whose reason (or its report) names one unfinished
//     thread, and the reason isn't something only you can clear (stepBlock.ts classifyBlock).
// Anything only you can answer (a question, a permission, a stop, a pause, an archive) never waits.
function dependencyWaitOf(projectId: string, run: AgentRun, held: string | null): WaitingFor | null {
  const cur = runOf(projectId, run.id) ?? run
  if (cur.archived || cur.closing || cur.paused || cur.resolved || cur.end?.kind === 'stopped' || pausing(projectId, cur.id) || humanPrerequisite(projectId, cur.id)) return null
  const runs = getActivity(projectId).runs
  const since = cur.waitingFor?.since ?? Date.now()
  if (held === ACTIVE_TASK_HOLD) {
    const p = projectOf(projectId), job = p ? userJobOf(p) : undefined
    if (!job || job === cur.workerModelJob) return null
    const groups = groupThreads(runs)
    const own = groups.find((g) => g.segments.some((s) => s.id === cur.id))
    const ids = groups.filter((g) => g !== own && g.head.workerModelJob === job && unfinishedHead(g.head)).map((g) => g.head.id)
    return ids.length ? { by: 'active-task', ids, job, since } : null
  }
  if (held) return null
  const step = blockedStep(cur.plan)
  if (!step) return null
  // A wait it already has holds while what it names is unfinished.
  if (cur.waitingFor?.by === 'step' && createWaitIndex(runs).targetsOf(cur).length) return cur.waitingFor
  if (classifyBlock(step.why).genuine) return null
  const m = matchWaitTarget({ text: [step.why, cur.summary].filter(Boolean).join('\n'), self: cur.id, runs })
  return m ? { by: 'step', ids: [m.head.id], since, ...(step.why ? { why: step.why.slice(0, 300) } : {}) } : null
}

// Its task becomes the active one again, as Try again does (only its own job, on the same owner).
// False while the orchestrator is mid-turn: it stays waiting until the turn ends.
function takeTurnFor(projectId: string, run: AgentRun): boolean {
  const project = projectOf(projectId)
  if (!project || !run.workerModelJob || chat.chatStatus(projectId).busy) return false
  if (!run.submittedRequest || !project.workerModelJobs?.[run.workerModelJob] || run.submittedRequest.owner !== ownerOf(project)) return false
  chooseUserJob(projectId, run.workerModelJob)
  if (project.activeWorkerModelJob !== run.workerModelJob) updateState(() => { project.activeWorkerModelJob = run.workerModelJob })
  return true
}

// May Evani.App ask the orchestrator to check on this thread by itself (null: it may)? A
// check-in is a message to the orchestrator, not a restart: the orchestrator decides what to
// do (and asks you when only you can). So unlike recoveryHold it needs no task binding, but it
// still never goes for a stopped, paused or archived thread, another account's or project's
// work, a greeting, a side-by-side copy, or anything a permission or question of yours holds.
// `handOff` (the recovery desk's hand-off of a thread in Pending action, threadRecoveryCore.ts): a stop or pause that
// is not the owner's (Evani.App's own, a tab taking its helper over, the orchestrator's thread_pause) doesn't hold it:
// it is the orchestrator's to restart or archive, never a box for the owner (2026-11-22). The owner's own Stop or
// Pause (ORCH-30, ORCH-36) and Evani.App's update or usage pause still hold it.
export function checkInHold(projectId: string, run: AgentRun, o: { handOff?: boolean } = {}): string | null {
  if (isSideBySide()) return 'a side-by-side copy never messages the orchestrator'
  const p = projectOf(projectId), original = run.submittedRequest
  if (!p) return 'its project is gone'
  if (run.archived) return 'This task was archived. Restore it explicitly before continuing.'
  if (run.closing) return CLOSING_HOLD
  const handedOff = !!o.handOff && othersHold(holdFacts(run)) && !appPausing(projectId, run.id)
  if (!handedOff && (run.end?.kind === 'stopped' || run.paused || pausing(projectId, run.id))) return 'This task is stopped or paused; use its existing Resume control.'
  if (usagePauseOf(projectId)) return 'a usage pause holds this project'
  // A tab's helper (its original request is its column's parent row, owned by the tab in this project) is this project's.
  if (original && !ownRequest(original, ownerOf(p), projectId, p.path)) return 'The original task belongs to a different account or project. Resume it explicitly on its intended account.'
  if (original && greetingOnly(original.text)) return GREETING_NO_WORK
  return humanPrerequisite(projectId, run.id)
}

// A worker's request that outlived it (askOrchestratorCore.ts sendEnded): the orchestrator still gets it, as Evani.App's
// own note. Only the project's holds apply (its ended run's own stop or end never holds a note about it).
// `extra`: outbox facts for it (a helper's request: pastQuestions and its request id, outboxEvents.ts).
export async function noteToOrchestrator(projectId: string, text: string, shown: string, extra: CheckInExtra = {}): Promise<void> {
  if (TEST) {
    testSent.push({ projectId, text, shown, at: Date.now() })
    return
  }
  if (isSideBySide()) throw Error('a side-by-side copy never messages the orchestrator')
  const project = findProject(projectId)
  if (usagePauseOf(projectId)) throw Error('a usage pause holds this project')
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  if (usagePauseOf(projectId)) throw Error('a usage pause holds this project')
  chat.sendMessage(project, text, [], { auto: true, shown, ...extra })
}

// What a check-in may add for its outbox: a helper's request goes past the orchestrator's own open question and reports
// back (pastQuestions, workerRequest); a thread-check notice runs out unsent rather than arrive stale (freshUntil, threadCheck).
export type CheckInExtra = Pick<chat.SendOptions, 'pastQuestions' | 'workerRequest' | 'freshUntil' | 'threadCheck' | 'repairThreads'>

// A check-in goes to the orchestrator with the thread's task only when that task is the active
// one (a check-in never switches the active task).
// `about`: the helper the check-in is about, by id, for the start binding (Stage 5 S3); null for one about several.
export async function checkIn(projectId: string, run: AgentRun, text: string, shown: string, about: string | null = run.id, extra: CheckInExtra = {}, o: { handOff?: boolean } = {}): Promise<void> {
  if (TEST) {
    testSent.push({ projectId, text, shown, at: Date.now() })
    return
  }
  const project = findProject(projectId)
  const hold = () => { const reason = checkInHold(projectId, runOf(projectId, run.id) ?? run, o); if (reason) throw Error(reason) }
  hold()
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  hold()
  const job = run.workerModelJob && project.activeWorkerModelJob === run.workerModelJob ? run.workerModelJob : undefined
  chat.sendMessage(project, text, [], { auto: true, shown, workerModelJob: job, continueWorkerModelJob: true, ...(job ? { qqTaskId: run.qqTaskId } : {}), ...(about ? { about } : {}), ...extra })
}

// The Threads row's own evidence for a thread, as ThreadsPanel.tsx statusJob builds it (what runStatus reads), for the main
// process to judge Stuck with no window open (stuckNoticeCore.ts). Left out: alive (a worker whose orchestrator process is
// gone can't be told anything). The waits are read the way the stall watch reads them.
export function stuckEvidence(projectId: string, run: AgentRun): Omit<RunEvidence, 'now'> {
  // An old hand-over (carried on, replaced, its job stopped, or long ago) is history, not working (ORCH-32).
  const working = !run.endedAt || (stillGoing(run) && !handoverLeftover(run, getActivity(projectId).runs, Date.now()))
  const ended = endKind(run)
  const held = heldWait(run)
  return {
    startedAt: run.startedAt,
    ...(lastMove(run) ? { lastAt: lastMove(run) } : {}),
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.now ? { step: run.now } : {}),
    working,
    paused: working && !!run.paused,
    waitingOnYou: pendingAsks(projectId).some((q) => q.agentId === run.id && !q.fyi) || getActivity(projectId).waiting.some((w) => w.agentId === run.id) || recordWaitsFor(projectId, run.id) === 'you',
    waitingOnOthers: waitIndex(getActivity(projectId).runs)(run) !== null || recordWaitsFor(projectId, run.id) === 'others',
    waitingOnComputer: queue.isWaiting(projectId, run.id),
    ...(computerRunSinceOf(projectId, run.id) !== null ? { computerRunSince: computerRunSinceOf(projectId, run.id)! } : {}),
    ...(queue.isWaiting(projectId, run.id) && queue.entryOf(projectId, run.id)?.position ? { computerPlace: queue.entryOf(projectId, run.id)!.position } : {}),
    archived: !!run.archived,
    ...(ended ? { ended } : {}),
    stalled: run.help?.why === 'stalled',
    ...(run.life ? { life: run.life } : {}),
    ...(run.healthy ? { healthy: run.healthy } : {}),
    ...(held ? { wait: held.for } : {}),
    ...mergeLineEvidence(run)
  }
}

// ---- Running threads that stop moving ask for help (threadStallCore.ts) ----

let stall: StallWatch | null = null

function makeStallWatch(): StallWatch {
  return createStallWatch({
    now: () => Date.now(),
    run: runOf,
    setHelp: (projectId, runId, help) => updateExternalRun(projectId, runId, { help }),
    // Workers with hooks, and workers in a session of their own (another account: their hooks are
    // heard as the worker; Codex: its steps are passed on by noteStallStep). Before 2026-10-25 own
    // sessions weren't watched, so one asleep on a frozen background command just sat until you looked.
    watched: (run) => ours(run) && !run.handedOver,
    // A later worker carries its job on: the thread is judged by that one (shared/carriedOn.ts replacedBy).
    superseded: (projectId, run) => !!replacedBy(run, getActivity(projectId).runs),
    // The owner's 10-minute rule: a zero-token look before it counts as stalled (sessionLifeCore.ts).
    life: (projectId, run) => lifeOf(run.id, Date.now(), run.workerSessionId || run.codexThreadId ? ownSessionWorkers(projectId).includes(run.id) : undefined),
    setLife: (projectId, runId, life) => updateExternalRun(projectId, runId, { life }),
    // A helper entry that never started is ended, not asked about again and again (ghostWorkerCore.ts).
    neverStarted: (projectId, run) => endNeverStartedRuns(projectId, [run.id]).length > 0,
    clearHealthy: (projectId, runId) => updateExternalRun(projectId, runId, { healthy: undefined }),
    remedy: (_projectId, run, sign) => remedyFor(run.id, sign),
    // Stage 5 S2 (jobs.readers on): the job record's own answer counts too (recordWaitsFor), so the stall watch and the
    // views agree that a job only waits.
    waitingOnHuman: (projectId, runId) => pendingAsks(projectId).some((q) => q.agentId === runId && !q.fyi) || getActivity(projectId).waiting.some((w) => w.agentId === runId) || heldWait(runOf(projectId, runId))?.for.kind === 'you' || recordWaitsFor(projectId, runId) === 'you',
    held: (projectId, runId) => !!runOf(projectId, runId)?.paused || pausing(projectId, runId),
    // It only waits for other work (dependencyWait.ts), or a recorded wait holds it (Stage 5 S1): no help request, no check-in.
    waitingOnOthers: (projectId, runId) => {
      const run = runOf(projectId, runId)
      return !!heldWait(run) || (!!run?.waitingFor && waitIndex(getActivity(projectId).runs)(run) !== null) || recordWaitsFor(projectId, runId) === 'others'
    },
    // Its heavy step waits for a slot in the computer queue (computerQueue.ts): Waiting, never stuck.
    // Its own heavy job running on in the background in the queue (a test run it waits on) is the same: not stuck.
    waitingOnComputer: (projectId, runId) =>
      queue.isWaiting(projectId, runId)
        ? stallCheckLine(queue.entryOf(projectId, runId), queue.paused)
        : queue.runsInQueue(projectId, runId)
          ? 'Its own heavy job runs in the computer queue: not stuck'
          : null,
    // A check-in (never a restart): see checkInHold.
    orchestratorHold: checkInHold,
    // What you see in the chat says which check asked, when and what it found (the orchestrator's text carries it too).
    askOrchestrator: (projectId, run, text, check) =>
      checkIn(projectId, run, text, `Checking on “${run.task.replace(/\s+/g, ' ').trim()}”: ${check ? checkText(check) : "it hasn't moved for a while."}`),
    // Each check's entry shows in the thread; the orchestrator gets it in the check-in, or with its next message.
    recordCheck(projectId, run, check, how) {
      updateExternalRun(projectId, run.id, { checks: addCheck(runOf(projectId, run.id)?.checks, check) })
      if (how.toldOrchestrator) orchestratorCheckNotes.drop(projectId, run.id)
      else orchestratorCheckNotes.add(projectId, { agentId: run.id, task: run.task, check })
    },
    schedule(at, fn) {
      const t = setTimeout(fn, Math.max(0, (at - Date.now()) / FAST))
      t.unref?.()
      return () => clearTimeout(t)
    },
    log
  })
}

// ---- The runner ----

let runner: ResumeRunner | null = null

function settleFor(projectId: string, runId: string, why: string): void {
  void settleAttention((r) => r.projectId === projectId && r.agentId === runId && r.state === 'pending' && ['failed', 'ready', 'report'].includes(sourceOf(r)), why)
}

function makeRunner(): ResumeRunner {
  return createResumeRunner({
    runs: projectId => getActivity(projectId).runs,
    recoveryUsed: (_projectId, run) => recoveryLedger.used(incompleteTaskKey(run)),
    claimRecovery: (projectId, run) => recoveryLedger.claim(projectId, incompleteTaskKey(run), Date.now()),
    setRecovery: (projectId, runId, incompleteRecovery) => updateExternalRun(projectId, runId, { incompleteRecovery }),
    recoveryHold,
    // Ended moments ago with its own session still closing (its claim still active): decided again shortly.
    closing: (projectId, run) => !run.modelProvider && !run.codexThreadId && !!run.endedAt && Date.now() - run.endedAt < CLOSING_GRACE_MS &&
      (ownSessionWorkers(projectId).includes(run.id) || claudeContinuationState(run.id) === 'closing'),
    // Its hand-in recorded by the tab that seats it (an Evani.commons Workshop round built and recorded): a drop after it is no failure.
    handedIn: (projectId, run) => handInRecorded(projectId, run.id),
    now: () => Date.now(),
    run: runOf,
    setEnd: setRunEnd,
    usable: usableNow,
    usableAt: (projectId, run) => usableAt(projectId, run),
    // Which limit it waits for and the bundle account with room first (its row's words); test copies: none.
    usageWait: (projectId, run) => (testUsable.size || !run.model || run.modelProvider || run.codexThreadId ? undefined : bundleWaitWords(claudeReadings(), run.model, run.account || accountOf(projectOf(projectId)!), Date.now())),
    bundleReady: (projectId, run) => (testUsable.size ? false : bundlePlacement(projectId, run) === true),
    busy: (projectId) => chat.chatStatus(projectId).busy,
    prepare(projectId, run) {
      // The worker's own session when it can be resumed (clears Claude Code's stop marker); else a fresh worker's brief.
      const project = projectOf(projectId)
      // Its own transcript, whichever kind it is (an own session's <session>.jsonl too: the go-live check of 2026-10-28
      // found "no transcript found" for workers whose transcripts were on disk).
      // A worker in a session of its own is never reached by SendMessage: its brief and last words from its own file.
      const file = !TEST && project ? (runTranscriptFile(project, run)?.file ?? null) : null
      const check = TEST
        ? { resumable: process.env.VIBEDECK_RESUME_SESSIONS === 'all', brief: null, last: null, transcript: null }
        : run.workerSessionId
          ? { resumable: false, brief: file ? readOriginalBrief(file) : null, last: file ? readLastWords(file) : null, transcript: file }
          : checkWorker(file)
      // Claude's safety check stopped it: never its own session again (the same context would meet the
      // same check), but a fresh worker with the same task, word for word (src/shared/safeguardRetry.ts).
      const stoppedBySafety = run.end?.kind === 'failed' && run.end.failure === 'safety'
      if (check.resumable && !stoppedBySafety) return { continuation: null }
      const transcript = check.transcript ?? (project ? (runTranscriptFile(project, run)?.file ?? null) : null)
      const brief = continuationPrompt({
        task: run.task,
        brief: carryOnBriefOf(projectId, run) ?? check.brief ?? (stoppedBySafety && transcript ? readOriginalBrief(transcript) : null),
        last: stoppedBySafety || !check.last ? null : redactSecrets(check.last),
        progress: carryProgress(run),
        transcript: check.transcript
      })
      const continuation = brief.replace(/(?:VibeDeck|Evani\.App) stopped that worker part-way when it [^,]*/, `That worker was interrupted part-way (${run.end?.reason ?? 'it stopped early'})`)
      // A builder that died mid-QQloop: the fresh worker gets the loop's open issues and its last summary (the only fix run).
      const seeded = withQQSeed(continuation, qqConsentId(projectId, run.id, run.qqTaskId) ? run.qq : undefined, check.last ?? run.summary)
      return { continuation: seeded && redactSecrets(seeded) }
    },
    handoff(projectId, run) {
      const project = projectOf(projectId)
      return project ? rebuildHandoff(project, run) : null
    },
    carryOnByRef: (projectId, run) => storedCarryOnText(projectId, run.id) !== null,
    carried: (projectId, run) => hasSuccessor(projectId, run.id),
    adoptCarrier: (projectId, run, replies) => adoptCarrier(projectId, run.id, replies),
    markFinished: (projectId, runId, f) => updateExternalRun(projectId, runId, { finishedElsewhere: f }),
    // Off unless VIBEDECK_HANDOVER_TRIES=1: handovers are never resent by themselves (the Hexagon resend loop).
    handoverTries: () => process.env.VIBEDECK_HANDOVER_TRIES === '1',
    // Settings > Chat & agents > Replies (src/shared/safeguardRetry.ts): on unless turned off.
    safetyRetry: () => safeguardRetryOn(getState().settings),
    // The worker for each safety try, among the worker types that are on (automatic picks only:
    // a model you turned off, or keep for your own picks, is never used).
    safetyWorker(projectId, run, o) {
      const roster = rosterFor(workerPolicyOf(projectOf(projectId))).map((w) => ({ name: w.name, model: workerRunOf(w).model, effort: w.effort }))
      const pick = safetyWorkerFor({ tryNo: o.tryNo, current: run.worker, roster, tried: o.tried, category: o.category })
      return pick ? { worker: pick.name, ...(pick.model ? { model: pick.model } : {}) } : null
    },
    send,
    schedule(at, fn) {
      const t = setTimeout(fn, Math.max(0, (at - Date.now()) / FAST))
      t.unref?.()
      return () => clearTimeout(t)
    },
    gaveUp(projectId, run, quiet) {
      // Failure is a Threads status with Archive/Try again, not a user question.
      // Also retire old cards left by earlier recovery attempts.
      if (!quiet) settleFor(projectId, run.id, 'This failed task is listed in Couldn’t finish.')
    },
    settled: (projectId, runId) => settleFor(projectId, runId, 'It carried on, or it no longer needs you.'),
    // An unfinished thread goes to the orchestrator before you (threadHelp.ts ORCHESTRATOR_TRIES).
    consultHold: checkInHold,
    consult: (projectId, text, shown, run) => checkIn(projectId, run, text, shown),
    noteAsk: (projectId, runId, orchestratorAsks) => updateExternalRun(projectId, runId, { orchestratorAsks }),
    tickPlan(projectId, runId) {
      const run = runOf(projectId, runId)
      if (run?.plan) setPlan(projectId, runId, tickedPlan(run.plan, Date.now()))
    },
    humanHeld: (projectId, run) => humanPrerequisite(projectId, run.id) !== null,
    // Stage 5 S1 (jobs.waits on): a recorded wait for you, or for what its blocked step names, holds it with no tries
    // (src/main/jobWaits.ts). Other waits have their own paths here (usage, other work) or elsewhere (the update).
    heldWait: (projectId, run) => { waitsNow(projectId); return runnerHoldWords(runOf(projectId, run.id) ?? run) },
    waitsOn: () => waitsOn(),
    // Stage 5 S4 (jobs.resume on): the orchestrator once; your answer to its card carried on by Evani.App.
    consultLimit: () => (resumeOn() ? 1 : undefined),
    engineCarriesAnswers: () => resumeOn(),
    // Its job is done: a leftover card for an outward step of this ended helper has nowhere to go (its step ended with it)
    // and its outcome is already recorded, so it is settled as superseded, never answered for it or raised again.
    releaseCards(projectId, run) {
      const outward = new Set(['publish', 'permission', 'xpost', 'mail', 'evani', 'build', 'restart', 'modeluse', 'blocked'])
      const why = 'Its job is done (every step is ticked off), so this card was left over and is no longer needed.'
      if (!pendingAsks(projectId).some((q) => q.agentId === run.id && outward.has(q.source ?? 'ask'))) return
      void settleAttention((r) => r.projectId === projectId && r.agentId === run.id && r.state === 'pending' && outward.has(sourceOf(r)), why)
      try { chat.releasePermissions(why, [projectId], run.id) } catch { /* nothing waits on them any more */ }
      log(`${run.task} (${run.id}): its leftover cards are settled; its job is done`)
    },
    waitFor: (projectId, run, _end, held) => dependencyWaitOf(projectId, run, held),
    setWaitingFor: (projectId, runId, waitingFor) => updateExternalRun(projectId, runId, { waitingFor }),
    takeTurn: takeTurnFor,
    liftStep(projectId, runId) {
      const run = runOf(projectId, runId)
      if (!run?.plan?.milestones?.some((m) => m.state === 'blocked')) return
      setPlan(projectId, runId, {
        ...run.plan,
        milestones: run.plan.milestones.map((m) => {
          if (m.state !== 'blocked') return m
          const { why: _why, ...rest } = m
          return { ...rest, state: 'active' as const }
        }),
        updatedAt: Date.now()
      })
    },
    log
  })
}

export function resumeTryAgain(projectId: string, runId: string, passed: readonly string[] = []): boolean {
  if (getActivity(projectId).runs.some(r => r.id === runId && (r.codexThreadId || r.codexModel)))
    void refreshCodexUsage().then(() => workersUsageChanged()).catch(() => {})
  // This UI action explicitly resumes this saved task, unlike an automatic
  // timer or a greeting. Restore only its existing job scope on the same owner.
  const run = runOf(projectId, runId), project = projectOf(projectId)
  if (!runner || !run || run.end?.kind !== 'failed') return false
  if (run?.submittedRequest && greetingOnly(run.submittedRequest.text)) return false
  // Handed over: Try again goes to the thread that holds the work now, never the old helper (carriedOnRouteCore.ts
  // tryAgainTarget); a stopped holder is never woken here (ORCH-30).
  const target = tryAgainTarget(run, getActivity(projectId).runs)
  if (target && 'say' in target) throw Error(target.say)
  if (target) return !passed.includes(target.go) && resumeTryAgain(projectId, target.go, [...passed, runId])
  // Archived: a later thread carrying it on means it isn't started twice (said, not silent); with
  // none, your Try again restores it first, since an archived run's restart is always refused (recoveryHold).
  if (run.archived) {
    const carrier = carrierOf(run, getActivity(projectId).runs)
    if (carrier) throw Error(tryAgainArchivedNote(carrier.task))
    unarchiveThread(projectId, runId)
  }
  if (run?.workerModelJob && project && run.submittedRequest && project.workerModelJobs?.[run.workerModelJob] && run.submittedRequest.owner === JSON.stringify([project.id, project.path, project.chatAccount ? 'codex' : project.chatProvider ? 'own' : 'claude', project.chatAccount || project.chatProvider || accountOf(project)])) {
    chooseUserJob(projectId, run.workerModelJob)
    updateState(() => { project.activeWorkerModelJob = run.workerModelJob })
  }
  // The owner's own Try again releases a run held after a restart or at an open step (never automatic).
  ownerReleases(runId)
  return !!runner?.tryAgain(projectId, runId)
}

// Stage 5 S1: a recorded wait of a run whose session ended while it waited has ended (src/main/jobWaits.ts): carry it on
// by the path its kind has (workerEndCore.ts waitEnded). Nothing when the runner isn't set up.
export function resumeAfterWait(projectId: string, runId: string, how: 'own-card' | 'other-card' | 'arrived' | 'native', words: string): void {
  runner?.waitEnded(projectId, runId, how, words)
}

// Stop on a row Evani.App is picking back up: stopped on purpose (Archived), never picked up again.
export function resumeStop(projectId: string, runId: string): boolean {
  const run = runOf(projectId, runId)
  if (!runner || !run?.end || run.end.kind !== 'failed') return false
  runner.ended(projectId, runId, { kind: 'stopped', by: 'user' })
  return true
}

// ---- Events ----

const taskStops = new Map<string, number>() // the orchestrator's TaskStop calls, by task (= agent) id

// An Evani.App pause (update, usage, a job pause) is ending it: that flow carries it on. So is
// Restart & update's wait refusing it a step (toolGate.ts setWaiting): resumed after the restart.
const pausing = (projectId: string, runId: string) => toolGate.jobPaused(runId) || appPausing(projectId, runId)
// Evani.App's own pause only (an update, Pause all and quit, a step refused while an update waits): never a job pause.
const appPausing = (projectId: string, runId: string) =>
  isVibeDeckPaused(runId) || toolGate.isClosedFor(projectId) || (toolGate.isWaiting() && toolGate.deniedAgents().includes(runId))
// Its stop and pause with who made them (stepBlock.ts ownerResumeDue, othersHold). A pause of unknown owner (run.paused
// with no live job pause, say after a restart) counts as the owner's: his pause is never lifted by Evani.App.
const holdFacts = (run: AgentRun) => {
  const by = toolGate.jobPauseBy(run.id)
  return { ...(run.end ? { end: run.end } : {}), paused: !!run.paused || by !== null, pauseBy: by }
}

// Whose end this job looks after: an orchestrator's workers (not App Studio's own sessions).
const ours = (run: AgentRun | undefined): run is AgentRun => !!run && !run.sessionId && run.worker !== 'app-studio' && !run.paused
// What of yours this thread waits on (a pending question or permission card, a permission you
// declined, a write outside the folder held for your OK), with the hold's words, or null.
function pendingItemOf(projectId: string, runId: string): { item: PendingItem; hold: string } | null {
  const pending = pendingAsks(projectId).find(q => q.agentId === runId && !q.fyi && !['ready', 'report', 'failed'].includes(q.source ?? 'ask'))
  if (pending) return { item: pendingFromRequest(pending), hold: `Waiting for the existing action: ${pending.original.question.slice(0, 400)}` }
  const run = runOf(projectId, runId)
  const denied = askRequests().find(q => declinedRecoveryAction(q, projectId, runId, run?.startedAt ?? Infinity))
  if (denied) return { item: { kind: 'declined', text: denied.original.question.slice(0, 400) }, hold: `Permission was declined: ${denied.original.question.slice(0, 400)}. This operation will not be retried automatically.` }
  const blocked = getActivity(projectId).waiting.find(w => w.agentId === runId && w.kind === 'blocked')
  if (!blocked) return null
  // Its card in the chat (attention.ts raises one per held file), when there is one.
  const card = blocked.path ? pendingAsks(projectId).find(q => sourceOf(q) === 'blocked' && q.key === blockedKey(projectId, blocked.path!)) : undefined
  return { item: { kind: 'blocked-write', text: blocked.text.slice(0, 400), ...(card ? { askId: card.id } : {}) }, hold: `Waiting for the existing permission: ${blocked.text.slice(0, 400)}` }
}
const humanPrerequisite = (projectId: string, runId: string): string | null => pendingItemOf(projectId, runId)?.hold ?? null

// Something real waiting on you for this thread (src/shared/stepBlock.ts PendingItem): a question,
// a permission, a held write, a permission you declined, or your own stop or job pause (a resume).
// Never Evani.App's own pauses (transientHold). The help card names it; the recovery desk only says
// a thread waits on you when this finds something (threadRecoveryCore.ts).
// A stop or pause by Evani.App or the orchestrator is nothing of yours (stepBlock.ts othersHold): the recovery desk
// hands it to the orchestrator instead (checkInHold handOff). Before 2026-11-22 any stop or pause read as "needs your
// resume", so a helper a tab had taken over showed the owner a "Pending action ... needs a resume" box with nothing to do.
export function pendingFor(projectId: string, run: AgentRun): PendingItem | null {
  const found = pendingItemOf(projectId, run.id)
  if (found) return found.item
  const facts = holdFacts(run)
  if (ownerResumeDue(facts)) {
    const stop = run.end?.kind === 'stopped' && !run.end.restored
    return { kind: 'resume', text: stop ? 'You stopped it.' : 'You paused it.', how: stop ? 'stop' : 'pause' }
  }
  return null
}

// Evani.App's own pause holds this thread (Restart & update, Pause all and quit, the usage pause, a
// step refused while an update waits): it carries on by itself when that ends, so nothing waits on you.
export function transientHold(projectId: string, run: AgentRun): string | null {
  if (usagePauseOf(projectId)) return 'a usage pause holds this project'
  if (isVibeDeckPaused(run.id) || toolGate.isClosedFor(projectId) || (toolGate.isWaiting() && toolGate.deniedAgents().includes(run.id))) return "Evani.App's own pause holds it"
  return null
}

// A thread's end waiting on its merged proof (git, off the main thread): later ends of the same thread queue behind it,
// so they are still applied in the order they came.
const ending = new Map<string, Promise<void>>()

function apply(projectId: string, runId: string, e: EndEvidence): void {
  const k = key(projectId, runId)
  const before = ending.get(k)
  if (before) {
    const next = before.then(() => applyNow(projectId, runId, e))
    ending.set(k, next)
    void next.finally(() => { if (ending.get(k) === next) ending.delete(k) })
    return
  }
  const later = applyNow(projectId, runId, e)
  if (!later) return
  ending.set(k, later)
  void later.finally(() => { if (ending.get(k) === later) ending.delete(k) })
}

// Applies the end at once, or (only when its merged proof decides it) returns the promise that applies it once git has
// answered (mergedCommitCore.ts: off the main thread, bounded; freeze fix 2026-11-08). Same classification either way.
function applyNow(projectId: string, runId: string, e: EndEvidence): Promise<void> | undefined {
  const run = runOf(projectId, runId)
  if (!runner || !ours(run) || run.handedOver) return
  // Stopped on purpose stays stopped (until you restore it).
  if (run.end?.kind === 'stopped' && !run.end.restored) return
  const stoppedAt = taskStops.get(key(projectId, runId))
  const settle = (c: EndClass) => {
    if (stoppedAt !== undefined && c.kind !== 'none') taskStops.delete(key(projectId, runId))
    runner?.ended(projectId, runId, c)
  }
  const folder = projectOf(projectId)?.path
  // Still the same thread to end, once git has answered: it may have been stopped or restored meanwhile.
  const stillOurs = (): boolean => {
    const now = runOf(projectId, runId)
    return !!runner && ours(now) && !now.handedOver && !(now.end?.kind === 'stopped' && !now.end.restored)
  }
  // inLine: the merge line's record stands for its work as it is now (lineVouches, below).
  const decide = (inLine: boolean): Promise<void> | undefined => {
    let asked: string | null = null
    const ctx = (mergedCommit: (report: string) => boolean): Parameters<typeof classifyEnd>[1] => ({ tabHelper: tabMayWake(run), plan: run.plan, readOnly: !run.files?.length, failingCheck: run.check?.state === 'failing', pendingHumanAction: humanPrerequisite(projectId, runId) ?? undefined, vibedeckPausing: pausing(projectId, runId), orchestratorStopped: stoppedAt !== undefined, researchSaved: researchDelivered(run), inMergeLine: inLine, mergedCommit })
    const first = classifyEnd(e, ctx((report) => { asked = report; return false }))
    if (asked === null || !folder) return void settle(first)
    const report: string = asked
    return mergedCheck.proof(folder, report, run.startedAt).catch(() => null).then((proof) => {
      // Classified again with git's answer (and the thread as it is now).
      if (!stillOurs()) return
      settle(proof ? classifyEnd(e, ctx(() => true)) : first)
    })
  }
  // Its branch was handed in to the merge line (MERGE-04). That finishes the thread only while the commit that was
  // handed in is still the branch's newest: a helper that committed more afterwards (or was asked for more after the
  // merge) has work the line never saw, and ends by the ordinary rules (its merged proof, or unfinished). Git says
  // where the branch is, off the main thread; a sent-back branch never counts (its state alone decides that).
  const handed = run.mergeLine
  if (!handed || !folder || !lineVouches(handed, handed.head)) return decide(false)
  return asyncGit(folder)(['rev-parse', '--verify', '--quiet', `refs/heads/${handed.branch}`]).then((r) => {
    if (!stillOurs()) return
    return decide(lineVouches(runOf(projectId, runId)?.mergeLine, r.final && r.code === 0 ? r.out.trim() : null))
  })
}

// Is this handed-over run carried on by a later worker? Relinks one that took it on without saying so.
function hasSuccessor(projectId: string, runId: string): boolean {
  const runs = getActivity(projectId).runs
  if (carriedOnIds(runs).has(runId)) return true
  const run = runs.find((r) => r.id === runId)
  const project = projectOf(projectId)
  if (!run || !project) return false
  const carrier = findCarrier({
    run,
    later: runs,
    taken: new Set(runs.filter((r) => r.continues).map((r) => r.id)),
    briefOf: (id) => {
      const file = agentFile(project, id)?.file
      return file ? readOriginalBrief(file) : null
    }
  })
  return !!carrier && relinkRun(projectId, carrier, runId, MEMORY_WHY)
}

// The orchestrator said this handed-over run was "Already carried on": link the worker it
// started for it (named in the reply, or the first later one with the same task), moving a
// link that went to an older worker of the same thread. false: there's none.
function adoptCarrier(projectId: string, runId: string, replies: readonly string[], before?: number): boolean {
  if (hasSuccessor(projectId, runId)) return true
  const runs = getActivity(projectId).runs
  const run = runs.find((r) => r.id === runId)
  if (!run) return false
  const c = carrierAfterSaidDone({ run, runs, replies, before })
  if (!c) return false
  if (runs.find((r) => r.id === c.id)?.continues === runId) return true
  const ok = relinkRun(projectId, c.id, runId, run.handedOverWhy || MEMORY_WHY, c.was)
  if (ok) log(`${run.task} (${runId}): carried on by ${c.id}${c.was ? ` (its link moved from ${c.was})` : ''}`)
  return ok
}

// Once at start-up: threads split in two by a link that went to the wrong worker (the second
// handover's brief quoted the first one's link line), or by an "Already carried on" reply read
// as "finished it itself", are joined again. Only the carrier's link moves (the old one is kept
// in relinkedFrom); nothing is deleted.
function repairSplitThreads(project: Project): void {
  const brief = (id: string) => {
    const file = agentFile(project, id)?.file
    return file ? readOriginalBrief(file) : null
  }
  for (const m of misLinkedCarriers({ runs: getActivity(project.id).runs, briefOf: brief })) {
    const run = runOf(project.id, m.continues)
    if (relinkRun(project.id, m.id, m.continues, run?.handedOverWhy || MEMORY_WHY, m.was)) log(`repair: ${m.id} carries on ${m.continues} (was linked to ${m.was})`)
  }
  const carried = carriedOnIds(getActivity(project.id).runs)
  for (const run of getActivity(project.id).runs) {
    if (!run.handedOver || run.finishedElsewhere?.by !== 'orchestrator' || run.archived || carried.has(run.id)) continue
    if (adoptCarrier(project.id, run.id, [], run.finishedElsewhere.at)) log(`repair: ${run.task} (${run.id}) was carried on, not finished by the orchestrator`)
  }
}

// Agent ids an update's resume plan carries on itself (read before that flow removes the plan).
function updatePlanIds(): Set<string> {
  try {
    const plan = JSON.parse(fs.readFileSync(resumePlanFile(), 'utf8')) as { projects?: { interrupted?: { id?: string }[] }[] }
    return new Set((plan.projects ?? []).flatMap((p) => (p.interrupted ?? []).map((a) => String(a.id ?? ''))).filter(Boolean))
  } catch {
    return new Set()
  }
}

// The orchestrator's transcript text (its tail when very long), read once per start-up pass.
const TRANSCRIPT_MAX = 40 * 1024 * 1024
function readTail(file: string): string {
  try {
    const size = fs.statSync(file).size
    if (size <= TRANSCRIPT_MAX) return fs.readFileSync(file, 'utf8')
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(TRANSCRIPT_MAX)
      fs.readSync(fd, buffer, 0, TRANSCRIPT_MAX, size - TRANSCRIPT_MAX)
      return buffer.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

// A handover whose job was finished without a fresh worker: the orchestrator said so right
// after the handover (or a try), or every file it changed is committed since.
function finishedByOf(project: Project, committed: ReadonlySet<string>): (run: AgentRun) => 'orchestrator' | 'commit' | null {
  const texts = new Map<string, string>()
  return (run) => {
    const session = agentFile(project, run.id)?.sessionId || project.sessionId
    const file = session ? sessionFile(project, session) : null
    if (file) {
      if (!texts.has(file)) texts.set(file, readTail(file))
      if (saidAlreadyDoneFor(texts.get(file)!, run.id)) return 'orchestrator'
    }
    return committed.has(run.id) ? 'commit' : null
  }
}

async function startupPass(projectId: string, skip: Set<string>): Promise<void> {
  const project = projectOf(projectId)
  if (!runner || !project) return
  // A usage pause carries its project's work on itself.
  if (usagePauseOf(projectId)) return
  try {
    repairSplitThreads(project)
  } catch (e) {
    log(`repair of split threads for ${project.name}: ${(e as Error).message}`)
  }
  const runs = getActivity(projectId).runs
  const mine: AgentRun[] = []
  for (const run of runs) {
    if (!ours(run) || run.archived) continue
    if (skip.has(run.id) || isVibeDeckPaused(run.id) || toolGate.jobPaused(run.id)) {
      // Its own resume flow picks it up: no "Interrupted" line meanwhile.
      if (run.end?.kind === 'failed' && !run.end.tries && !run.end.phase) setRunEnd(projectId, run.id, undefined)
      continue
    }
    mine.push(run)
  }
  // Oldest first, so each handover is matched with the worker that started after it.
  mine.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
  // Handovers still open or failed: is their work committed (Threads' own check)?
  const open = mine.some((r) => r.handedOver && !r.finishedElsewhere && (!r.end || r.end.failure === 'unfinished_handover'))
  const reviews = open && !TEST ? await getThreadReviews(project).catch(() => null) : null
  const committed = new Set(Object.entries(reviews?.reviews ?? {}).filter(([, v]) => v.state === 'committed').map(([id]) => id))
  if (!runner) return
  const successors = carriedOnIds(getActivity(projectId).runs)
  runner.startup(projectId, mine, {
    successorOf: (id) => successors.has(id),
    sessionExists: (run) => (TEST && process.env.VIBEDECK_RESUME_SESSIONS === 'all') || !!runTranscriptFile(project, run),
    relink: (run) => hasSuccessor(projectId, run.id),
    finishedBy: TEST ? undefined : finishedByOf(project, committed),
    // Stage 5 S4 (jobs.resume on): every task that was working is picked back up once, straight away, however long ago
    // it stopped, from the job's checkpoint (a new helper for the same task when its conversation is gone).
    ...(resumeOn() ? { anyAge: true, sessionNotNeeded: true, immediate: true } : {})
  })
}

// The stall watch's read-only view of one running thread (the Threads row's Check now, threadCheckNow.ts).
export const stallLook = (projectId: string, runId: string): { at: number; open: number } | undefined => stall?.look(projectId, runId)

// A check found this quiet running job healthy (the orchestrator's thread_edit healthy, or Check now's
// own look): saved on it (AgentRun.healthy), its stall help request settled, and the stall watch looks
// again a full stall time after this check. The row and the header's stuck count read the same mark.
// false: it isn't running here (nothing saved).
export function markHealthy(projectId: string, runId: string, why: string, by: HealthyMark['by'], at = Date.now()): boolean {
  const run = runOf(projectId, runId)
  if (!run || run.endedAt) return false
  const healthy: HealthyMark = { at, why: why.replace(/\s+/g, ' ').trim().slice(0, HEALTHY_WHY_MAX), by }
  updateExternalRun(projectId, runId, { healthy, ...(run.help?.why === 'stalled' ? { help: undefined } : {}) })
  stall?.check(projectId, runId)
  return true
}

// ---- Usage waits, for the orchestrator's thread tools (threadRepair.ts) ----

// Each ended run of these that waits for usage: whether it could carry on now (an account it can run on has room, by the
// runner's own rule: its limit's reset has come, or another bundle account can take it on fresh readings) and, when it
// can't, when it should (its limit's reset, else the bundle's or its account's first). A usage wait is never a pause.
export interface UsageWaitFact { room: boolean; at?: number }
export async function usageWaitsOf(projectId: string, runs: readonly AgentRun[]): Promise<Map<string, UsageWaitFact>> {
  const out = new Map<string, UsageWaitFact>()
  const waiting = runs.filter((r) => !!r.endedAt && r.end?.kind === 'failed' && r.end.failure === 'usage' && r.end.phase === 'waitingUsage')
  if (!waiting.length) return out
  if (!TEST) { try { await refreshClaudePlacement() } catch { /* the readings Evani.App already has */ } }
  const now = Date.now()
  for (const r of waiting) {
    const until = r.end!.until && r.end!.until > now ? r.end!.until : undefined
    const room = (!until || bundlePlacement(projectId, r) === true) && usableNow(projectId, r)
    const at = until ?? usableAt(projectId, r) ?? r.end!.resetsAt
    out.set(r.id, { room, ...(at && at > now ? { at } : {}) })
  }
  return out
}

// The orchestrator's thread_restart or thread_repair on a run waiting for usage that could carry on now: this runner's
// own try carries it on (its own conversation, moved inside the Claude bundle to an account with room). false: nothing
// was sent (no room after all, or something else holds it); the tool then answers as it would without this.
export function carryOnUsageNow(projectId: string, runId: string): boolean {
  return !!runner?.usageReady(projectId, runId)
}

// Workers waiting for usage look again now (a project just moved to an account with room).
let usageNudge: (() => void) | null = null
export function workersUsageChanged(): void {
  usageNudge?.()
}

export function setupWorkerResume(): void {
  runner = makeRunner()
  const r = runner
  // Stage 5 S1: a recorded wait that ended carries its task on by the path its kind has (jobWaits.ts).
  bindWaitResume(resumeAfterWait)
  // Stage 5 S4: a new helper the resume engine started for the same task carries this run on: settled at once.
  bindCarried((projectId, runId) => { if (hasSuccessor(projectId, runId)) r.relinked(projectId, runId) })
  stall = makeStallWatch()
  const s = stall
  // Steps of a worker the hooks don't hear (a Codex worker's, from its event stream) count too.
  setStallSink((projectId, runId, e) => s.step(projectId, runId, e))
  const skip = updatePlanIds()

  // Workers paused for their own background work (workerPauseCore.ts): one wake-up per pause, at
  // the moment it would run out. Its stop becomes its end then only if nothing woke it.
  const pauseTimers = new Map<string, () => void>()
  const cancelPauseCheck = (projectId: string, runId: string) => {
    pauseTimers.get(key(projectId, runId))?.()
    pauseTimers.delete(key(projectId, runId))
  }
  const clearPause = (projectId: string, runId: string) => {
    cancelPauseCheck(projectId, runId)
    workerPauses.release(runId)
  }
  const checkPause = (projectId: string, runId: string): void => {
    cancelPauseCheck(projectId, runId)
    const now = Date.now()
    const run = runOf(projectId, runId)
    if (!run || run.endedAt || !workerPauses.paused(runId)) return
    if (workerPauses.due(runId, now)) {
      log(`${run.task} (${runId}): nothing woke it after its own background work, so that stop was its end`)
      if (endPausedRun(projectId, runId)) apply(projectId, runId, { via: 'subagentStop', lastMessage: runOf(projectId, runId)?.summary ?? '' })
      return
    }
    const at = workerPauses.nextCheck(runId, now)
    if (at === null) return
    const t = setTimeout(() => {
      pauseTimers.delete(key(projectId, runId))
      checkPause(projectId, runId)
    }, Math.max(0, (at - now) / FAST) + 1000)
    t.unref?.()
    pauseTimers.set(key(projectId, runId), () => clearTimeout(t))
  }

  onRunEnded((projectId, runId, how, summary) => {
    s.step(projectId, runId, 'end')
    clearPause(projectId, runId) // (a pause you stopped, or thread tidy closed off, is over)
    apply(projectId, runId, { via: 'task', status: how === 'stopped' ? 'stopped' : how ? 'failed' : 'completed', summary })
  })

  onHookEvent((project, event, a, input) => {
    const id: string | undefined = input?.agent_id
    if (!id) {
      if (event === 'PreToolUse' && input?.tool_name === 'TaskStop') {
        const task = String(input.tool_input?.task_id ?? input.tool_input?.shell_id ?? '')
        if (task) {
          taskStops.set(key(project.id, task), Date.now())
          // The orchestrator stopped a task of a job whose tasks had all ended (its shared review was
          // running): the job is stopped, as your Stop would (src/shared/jobStop.ts). A running task's own end decides otherwise.
          markJobsStopped(project.id, 'orchestrator', { runIds: [task] })
        }
      }
      if (event === 'UserPromptSubmit') r.turnStarted(project.id)
      return
    }
    const run = a.runs.find((x) => x.id === id)
    if (!run) return
    // Every step it takes resets its stall wake-up (and settles a help request it had).
    const step = event === 'PreToolUse' ? 'pre' : event === 'PostToolUse' || event === 'PostToolUseFailure' ? 'post' : event === 'SubagentStart' ? 'start' : event === 'SubagentStop' ? 'end' : null
    if (step) s.step(project.id, id, step)
    // Working again with an end left from an earlier stop (woken by its own background work, which
    // sends no SubagentStart, or paused for it): that end no longer holds. Its tries stay counted.
    const stale = !run.endedAt && run.end?.kind === 'failed' && run.end.phase !== 'running'
    if (event === 'SubagentStart') {
      if (run.end) r.started(project.id, id)
      else if (run.continues) {
        r.carriedOn(project.id, run.continues, id)
        saveHandoff(project.id, run.continues, null)
      }
    } else if (event === 'PreToolUse') {
      if (stale) r.started(project.id, id)
      cancelPauseCheck(project.id, id) // woke: working (the pause's cap still counts from its first stop)
    } else if (event === 'SubagentStop' && run.endedAt) {
      clearPause(project.id, id)
      apply(project.id, id, { via: 'subagentStop', lastMessage: String(input.last_assistant_message ?? '') })
    } else if (event === 'SubagentStop' && workerPauses.paused(id)) {
      // Paused for its own background work (activity.ts): not its end, unless nothing wakes it.
      if (stale) r.started(project.id, id)
      checkPause(project.id, id)
    }
  })

  // Claude Code's word: failed, or stopped (by you, the orchestrator's TaskStop, or a restart). Completed is SubagentStop's.
  chat.onTaskEvent((projectId, e) => {
    if (e.kind !== 'ended') return
    // A background command a paused worker waits on ended: it is woken within a moment, or that was its end.
    for (const agentId of workerPauses.ended(e.taskId, Date.now())) checkPause(projectId, agentId)
    if (e.status !== 'failed' && e.status !== 'stopped') return
    clearPause(projectId, e.taskId)
    apply(projectId, e.taskId, { via: 'task', status: e.status, summary: e.summary, reason: e.reason })
  })

  // An orchestrator that stopped by itself (not closed: stopChat clears it first) takes its open workers with it.
  chat.onChatEnded((projectId) => {
    if (!chat.chatStatus(projectId).connected || toolGate.isClosedFor(projectId)) return
    const usageOut = !usableNow(projectId)
    for (const run of getActivity(projectId).runs) {
      if (run.endedAt || !ours(run) || run.handedOver || pausing(projectId, run.id)) continue
      // One working in a session of its own carries on without the orchestrator's (the review's P1-R6).
      if (hasSessionOfItsOwn(projectId, run)) continue
      clearPause(projectId, run.id) // (paused for its own work: nothing wakes it now)
      r.ended(projectId, run.id, usageOut ? { kind: 'failed', failure: 'usage', reason: FAIL_WHY.usage } : classifyEnd({ via: 'orchestratorDied' }))
    }
  })

  // The orchestrator's turns: a handover's turn that ended without a fresh worker is unfinished;
  // a turn you stopped (Stop in the chat: the orchestrator is still running) cancels its try.
  chat.onTurnEnd((projectId, outcome) => {
    const yours = outcome === 'stopped' && chat.chatStatus(projectId).connected && !toolGate.isClosedFor(projectId)
    r.turnEnded(projectId, outcome === 'stopped' && !yours ? 'error' : outcome, (runId) => hasSuccessor(projectId, runId), chat.turnReplies(projectId))
    // A turn that went through: its account can take work.
    if (outcome === 'ok') r.usageChanged([projectId], (pid) => getActivity(pid).runs)
    // A thread waiting for its task's turn may take it now the orchestrator is free.
    if (!isSideBySide()) r.waitsChanged(projectId)
  })

  // Threads waiting for other work (dependencyWait.ts): checked again whenever a project's threads
  // change (a start, an end, a finish, an archive), once per burst of changes. Never a timer loop.
  const waitChecks = new Set<string>()
  onActivityChange((projectId, a) => {
    if (waitChecks.has(projectId) || isSideBySide() || !a.runs.some((x) => x.waitingFor)) return
    waitChecks.add(projectId)
    setTimeout(() => {
      waitChecks.delete(projectId)
      try { r.waitsChanged(projectId) } catch (e) { log(`wait check for ${projectId}: ${(e as Error).message}`) }
    }, 0)
  }, 'worker waits')

  // A handover was handed to the orchestrator (addinsControl.ts / workerSwitch.ts send it when it's running).
  onAddinEvent((e) => {
    if (e.kind !== 'handover' && e.kind !== 'switch') return
    saveHandoff(e.project.id, e.agentId, { prompt: e.prompt, ...(e.kind === 'switch' ? { worker: e.to } : {}), at: Date.now() })
    r.handoverSent(e.project.id, e.agentId, chat.chatStatus(e.project.id).connected)
  })

  // Carry on by reference (ORCH-31, carryOnRef.ts): a handed-over helper's stored brief with its plan note, the same
  // words the full notice's <continue> block carries (addinsControl.ts); rebuilt from its transcript when none is kept.
  setCarryOnStore({
    text(projectId, runId) {
      const project = projectOf(projectId)
      const run = runOf(projectId, runId)
      const stored = loadHandoffs()[key(projectId, runId)]
      const handedOn = !!run && (handedOverRun(run) || run.switchTo?.phase === 'handedOver')
      const h = stored ? { prompt: stored.prompt } : project && run && handedOn ? rebuildHandoff(project, run) : null
      if (!h?.prompt) return null
      return briefWithPlan(withLink(h.prompt, runId), carriedPlanNote(run?.plan))
    },
    keep(projectId, runId, prompt) {
      saveHandoff(projectId, runId, { prompt, at: Date.now() })
      return loadHandoffs()[key(projectId, runId)]?.prompt === prompt
    }
  })

  // Usage: a reading, a limit, a move to another account.
  let usageRefreshing = false
  const usageNow = (provider: 'claude' | 'openai' = 'claude') => {
    const apply = () => r.usageChanged(getState().projects.map((p) => p.id), (pid) => getActivity(pid).runs)
    if (TEST) { apply(); return }
    if (usageRefreshing) return
    usageRefreshing = true
    void (provider === 'openai' ? refreshCodexUsage() : refreshClaudePlacement()).then(apply).catch(e => log(`usage recovery is pending: ${(e as Error).message}`)).finally(() => { usageRefreshing = false })
  }
  // "Move as soon as it's free" moved a project off an account that ran out (pendingSwitch.ts).
  usageNudge = () => { if (!isSideBySide()) usageNow() }
  // A side-by-side copy (the Beta, sideBySide.ts) never picks up the main app's
  // workers by itself: not when usage frees up, not at start-up (below).
  const sideBySide = isSideBySide()
  if (!sideBySide) {
    onUsage(() => usageNow(), { allAccounts: true })
    onRateLimited(() => usageNow(), { models: true })
    onCodexUsage(() => usageNow('openai'))
  }

  // "Couldn't finish" card: Try again (three more tries) or Leave it.
  onAttentionAnswer('failed', (q) => {
    if (q.state === 'answered' && pickedIndex(q) === 0 && !q.auto) ownerReleases(q.agentId ?? '')
    if (q.state === 'answered' && pickedIndex(q) === 0 && !r.tryAgain(q.projectId, q.agentId ?? '')) throw new Error('It is no longer waiting for this.')
    return 'app'
  })

  // A later worker linked after the fact (thread tidy, or a carrier found late): the run it carries on isn't failed.
  onRunRelinked((projectId, _runId, continues) => r.relinked(projectId, continues))

  // Thread tidy leaves threads Evani.App is picking back up alone.
  // So are workers paused for their own background work (Claude Code wakes them when it ends).
  addTidyHold({ held: (projectId) => getActivity(projectId).runs.filter((x) => isBeingResumed(x) || (!x.endedAt && workerPauses.paused(x.id))).map((x) => x.id) })
  // You archived a thread that couldn't finish: it's never picked back up by itself (Restore, then Try again).
  onUserArchived((projectId, ids) => {
    for (const id of ids) r.shelve(projectId, id)
  })

  // Once at start-up: leftovers from before Evani.App closed (a test instance can start it itself: t.startup).
  // Counted from the healthy report (health.ts afterHealthReport): its repair reads every thread's brief.
  afterHealthReport(STARTUP_MS, () => {
    if (TEST && process.env.VIBEDECK_RESUME_STARTUP === 'manual') return
    if (sideBySide) return
    for (const p of getState().projects) {
      startupPass(p.id, skip).catch((e) => log(`start-up pass for ${p.name}: ${(e as Error).message}`))
    }
  })

  // Test instances only (headless, VIBEDECK_CHAT_TEST=1): scripts/resume-ui-check.mjs.
  if (TEST) {
    ;(globalThis as any).__vibedeckResumeTest = {
      script: (projectId: string, runId: string, outcomes: Outcome[]) => testOutcomes.set(key(projectId, runId), [...outcomes]),
      setUsable: (projectId: string, value: boolean | null) => (value === null ? testUsable.delete(projectId) : testUsable.set(projectId, value)),
      usageChanged: usageNow,
      ended: (projectId: string, runId: string, e: EndEvidence) => apply(projectId, runId, e),
      startup: (projectId: string) => void startupPass(projectId, skip),
      tryAgain: resumeTryAgain,
      stop: resumeStop,
      sent: () => testSent.map((s) => ({ ...s })),
      timers: () => r.pendingTimers()
    }
  }
}
