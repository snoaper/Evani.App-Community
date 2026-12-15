// Engine adapters for user-to-helper messages. Never call chat.sendMessage.
// Not asked of the pause gate: these are the user's own direct messages,
// which may resume work by choice. The resumed session keeps the normal tool guards.
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { query, type CanUseTool, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { AgentRun, Effort, Project, ThreadMessage } from '../shared/types'
import { fileCopyFor, requiredFileCopy } from './fileDeskEntry'
import { projectRuleScopeNote } from './projectRuleScope'
import { getActivity, endNeverStarted, endReplaced, endRuns, handleHook, liftStopForOwnerMessage, startOwnSessionRun, updateExternalRun } from './activity'
import { findProject } from './store'
import { ownSessionWorkers, addOwnSessionWorker, removeOwnSessionWorker, hasOwnSession, markHelperPreparing, stopOwnSessionWorker } from './ownSessionWorkers'
import { isShredding, refuseIfShredding } from './shredGate'
import { stoppedByFor } from '../shared/stopBy'
import { agentFile } from './transcript'
import { accountOf, configDirFor, defaultConfigDir, projectsDirFor, projectSlug, copySession } from './accountDirs'
import { orchestratorOptions } from './orchestrator'
import { ownSessionOptions } from './workerAccountCore'
import { transferRefusal } from './limitTransferCore'
import { MAX_ORPHAN_RESUMES, ORPHAN_RESUME_NOTE, WorkerWait, driveOwnSession, openPrompt, resumeOrphan } from './workerWaitCore'
import { waitingInbox } from './waitingInbox'
import { ownSession } from './procOwner'
import { attachClaude, helperHost, hostClaude, hostableClaude, takeBackLater } from './helperHost'
import { afterTakeBack, pidAlive, type HostConnection, type HostedProcess, type HostedRecord } from './helperHostClientCore'
import { timeWorkerMessage } from './timeSplit'
import { helperBudget } from './helperBudget'
import { queueSdkMessage } from './computerQueue'
import * as chat from './chat'
import { stepCategory } from '../shared/safety'
import { bypassHookAnswer } from '../shared/bypass'
import { permissionFactsOf, suggestPermission } from '../shared/cardSuggest'
import { applyProviderOptions } from '../shared/modelProviders'
import { providerSessionFor, type ProviderSession } from './modelProviderTool'
import { evaniCloudConnections } from './evaniCloudConnection'
import { savePictures } from './messagePictures'
import { readOriginalBrief } from './pausedWorkersCore'
import { carryOnBriefOf, rootBriefOf } from './taskBriefs'
import { sealPacket } from './startPacketMain'
import { redactSecrets } from './secretRedact'
import { DeliveryRefused, type ThreadAttempt } from './threadReceiptCore'
import { FRESH_HELPER_WHY, acknowledgeDirectThread, createDirectDelivery, directResumeOutcome, directStepCard, finishDirectThread, freshHelperPrompt, promoteThreadTranscript } from './threadDirectCore'
import { ClaudeCheckpoint, accountMoveAtRest, pausedEndStep, type ClaudeJob } from '../shared/claudePlacement'
import { limitTextWithReset } from '../shared/limitHit'
import { bundleMoveText, firstBundleReset, usageWaitText } from '../shared/claudeBundle'
// claudePlacement reaches tess -> askUserControl -> chat. Loaded on a resume only, so chat.ts's
// start-up graph (chat -> codexChat -> usagePauseControl -> queueControl -> here) stays acyclic.
const claudePlacementModule = () => import('./claudePlacement')
import { requireModelAllowed } from '../shared/modelToggles'
import { toolGate } from './toolGate'
import { pauseState } from './pauseControl'
import { noteRateLimitEvent } from './usage'
import { workerReportMessage } from './workerAccountCore'
import { tabAgentBackground, tabAgentMessage, tabOwnsAgent } from './tabAgentSink'
import { noteStallStep, registerLife, unregisterLife } from './sessionLife'
import { SessionLife, remedyNote, type LifeSign } from './sessionLifeCore'
import { qqNoteReplayed } from './qqCallWatchCore'
import { heldByStop, stopRefusal } from '../shared/stopHold'
import { replacedBy } from '../shared/carriedOn'
import { askFirstMark, askFirstRun } from './askFirstRuns'
import { jobPermissionMark } from './jobPermissionRuns'
import { ASK_FIRST_MODE, type AskFirstMark } from '../shared/askFirst'

const isCodex = (run: AgentRun): boolean => !!run.codexThreadId || /^codex\b/i.test(run.model ?? '')
const startingClaude = new Set<string>()
// Working now: its own session is running, or it's a helper inside the orchestrator's running session.
const helperWorking = (projectId: string, run: AgentRun): boolean =>
  ownSessionWorkers(projectId).includes(run.id) || (!run.endedAt && !run.workerSessionId && !/^codex\b/i.test(run.model ?? '') && chat.chatStatus(projectId).connected)

// Woken by a late background result after its session was closed (driveOwnSession's cutOff 'orphan'): its steps were cut off
// with nobody's No. It isn't ended: its saved conversation is resumed as thread_restart resumes one (resumeClaudeHelper), with
// a note saying what happened, at most MAX_ORPHAN_RESUMES times a run. If that can't start, it ends as before, with its report.
const orphanResumes = new Map<string, number>()
const orphanResumesOf = (runId: string): number => orphanResumes.get(runId) ?? 0
async function carryOnAfterOrphan(projectId: string, runId: string, ended: { worker: string; task: string; label: string; outcome: string }): Promise<void> {
  orphanResumes.set(runId, orphanResumesOf(runId) + 1)
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  try {
    if (!run) throw Error('its thread is gone')
    console.log(`[helper] ${runId}: woken by a late background result after its session closed; resuming its session (${orphanResumesOf(runId)}/${MAX_ORPHAN_RESUMES})`)
    await resumeClaudeHelper(projectId, run, ORPHAN_RESUME_NOTE, () => true, true, { afterOrphan: true })
  } catch (e) {
    console.warn(`[helper] ${runId}: its session could not be resumed after a late wake: ${(e as Error).message}`)
    if (run && !run.endedAt && !run.paused) endRuns(projectId, [runId], ended.outcome, null)
    if (finishDirectThread(projectId, runId, ended.outcome) || tabOwnsAgent(projectId, runId)) return
    try {
      const { queue } = await import('./queueControl')
      queue.send(projectId, workerReportMessage({ runId, worker: ended.worker, task: ended.task, accountLabel: ended.label, report: ended.outcome, stopped: false }), [], 'queue', { as: { auto: true, workerModelJob: run?.workerModelJob, continueWorkerModelJob: true, qqTaskId: run?.qqTaskId, continueQQTask: true } })
    } catch {
      // Its outcome stays visible in Threads.
    }
  }
}

export const deliverDirectThread = createDirectDelivery({
  run: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId),
  working: helperWorking,
  pictures: (messages, owner) => { const images = messages.flatMap((m) => m.images ?? []); return images.length ? savePictures(images, owner) : [] },
  resumeClaude: (projectId, run, text, current, attempt) => resumeClaudeHelper(projectId, run, text, current, false, { attempt }),
  liftStop: (projectId, agentId) => { liftStopForOwnerMessage(projectId, agentId) },
  releaseEnd: releaseEndForOwner,
  resumeCodex: async (projectId, run, text, images, current, attempt) => {
    // Keep workerAccount -> pauseControl -> queueControl out of this module's
    // initialization graph. Only an actual direct resume loads its runner.
    const { resumeCodexHelper } = await import('./workerAccount')
    await resumeCodexHelper(findProject(projectId), run, text, images, current, attempt)
  }
})

// The owner's own reply to a helper that ended (threadDirectCore.ts releaseEnd): a claim its earlier session left
// unconfirmed (it stopped part-way through a step, or a restart cut it) would refuse the pick-up with "no confirmed
// execution end" for good. As his Try again, Resume (jobPause.ts) and the orchestrator's repair (threadRepair.ts) do, it
// is released once no process of it runs anywhere (shared/claudePlacement.ts pausedEndStep); while one may still run,
// or that can't be looked at, his message waits with the plain reason and is tried again by itself.
async function releaseEndForOwner(projectId: string, run: AgentRun): Promise<void> {
  if (run.modelProvider || isCodex(run)) return
  const { hold, alive } = await claudeEndFacts(projectId, run)
  if (!hold) return
  const step = pausedEndStep({ alive, hold })
  if (step.act === 'wait') throw new Error(step.why)
  if (step.act === 'release' && (await claudePlacementModule()).releasePausedClaudeEnd(run.id)) console.log(`[owner's word] ${run.id}: its earlier session's end was confirmed (no process of it runs) and its claim released for the owner's reply`)
}

// What decides whether a saved Claude helper's conversation may be continued now: the hold its earlier session's claim
// still puts on it (shared/claudePlacement.ts continuationHoldOf), and whether any process of it runs anywhere (its
// engine on a helper host, a live task in the orchestrator's session, a start under way): true, false, or null when that
// couldn't be looked at. The app's own process facts (ghostWorker.ts), never a guess.
export async function claudeEndFacts(projectId: string, run: AgentRun): Promise<{ hold: 'closing' | 'unconfirmed' | null; alive: boolean | null }> {
  if (run.modelProvider || isCodex(run)) return { hold: null, alive: null }
  const hold = (await claudePlacementModule()).claudeContinuationState(run.id)
  let alive: boolean | null
  try {
    const { ghostFacts } = await import('./ghostWorker')
    const g = ghostFacts(projectId, run, Date.now())
    alive = g.engineAlive || g.liveTask || g.starting
  } catch {
    alive = null
  }
  return { hold, alive }
}
/** A saved Claude helper's leftover claims settled, once no process of it runs (the caller has looked): true when any was. */
export const releaseClaudeEnd = async (runId: string): Promise<boolean> => (await claudePlacementModule()).releasePausedClaudeEnd(runId)
/** Is this helper working now (its own session runs, or it is a helper inside the orchestrator's running session)? */
export const helperWorkingNow = (projectId: string, run: AgentRun): boolean => helperWorking(projectId, run)

// A helper on a model of the user's own (run.modelProvider): that provider's session (its address and key,
// for this session only), after its Evani Cloud connection is checked. Unset: a helper on a Claude account.
async function providerOf(run: AgentRun): Promise<ProviderSession | undefined> {
  const id = run.modelProvider?.id
  if (!id) return undefined
  const cloud = evaniCloudConnections()
  if (cloud?.has(id)) {
    try {
      await cloud.prepare(id, run.model)
    } catch {
      throw new Error('Evani Cloud could not verify this helper’s model connection right now (a network or sign-in problem). Your message is still queued.')
    }
  }
  const s = providerSessionFor(id, run.model)
  if ('error' in s) throw new Error(`This helper’s model (${run.modelProvider?.name || 'your own model'}) isn’t available: ${s.error} Your message is still queued.`)
  return s
}

// The permission cards of an agent in a session of its own outside the orchestrator's (a helper driven
// from its thread, the Motion tab's Motion AI): the project chat's own card while its session runs, else
// a card in the chat that only the user can answer.
export function helperStepAsking(project: Project, agentId: string): CanUseTool {
  const projectId = project.id
  return async (tool, input, o) => {
    const normal = chat.askChatPermission(projectId, tool, input, { ...o, agentID: agentId })
    if (normal) return normal
    const card = directStepCard(tool, input, o.description, project.name, project.path)
    const answer = await chat.askChoiceInChat(projectId, {
      agentId, label: card.label, detail: card.detail, raw: card.raw,
      step: stepCategory(tool, input, project.path), allowLabel: 'Allow this time', declineLabel: 'Deny', userOnly: true,
      // The suggested choice from the step itself (src/shared/cardSuggest.ts).
      suggest: suggestPermission(permissionFactsOf(tool, input, project.path))
    }, o.signal)
    return answer.choice === 'no' ? { behavior: 'deny', message: 'The user declined this step.' } : { behavior: 'allow', updatedInput: input }
  }
}

// The session for a helper driven from its thread (picked back up, or a fresh one): its account's folder and
// the permission cards a resumed helper raises. A helper on a model of the user's own runs as it started
// (workerAccount.ts runWorker): in the project's Claude account folder (where its transcript is), pointed at
// that provider's address and model. Null: its kind of helper isn't one this project defines.
async function helperSession(project: Project, run: AgentRun, runId: string, sessionId: string, wait: WorkerWait, holdEnd?: () => boolean): Promise<{ options: Options; account: string; label: string } | null> {
  const provider = await providerOf(run)
  const account = provider ? accountOf(project) : run.account ?? accountOf(project)
  const built = orchestratorOptions(project, helperStepAsking(project, runId), { account, ...(provider ? { providerModel: provider.model } : {}) })
  const base = provider ? applyProviderOptions(built, provider.env, provider.model) : built
  if (!base.agents?.[run.worker]) return null
  let options = ownSessionOptions(base, {
    worker: run.worker, runId, sessionId, env: (base.env ?? {}) as Record<string, string>,
    configDir: configDirFor(account), defaultConfigDir: defaultConfigDir(), holdEnd: (input) => wait.holdEnd(input) || !!holdEnd?.()
  })
  if (provider) options = applyProviderOptions(options, provider.env, provider.model)
  return { options, account, label: provider ? provider.name : account }
}

// `o.checkpointFromRecord` (Stage 5 S4's resume engine, jobs.resume on): the job record's own checkpoint was found safe
// (src/shared/jobResume.ts pickCheckpoint), which stands in for the session's own saved checkpoint; an in-session helper
// has none, and its promoted transcript continues from the record's.
// `o.afterHostLoss` (helperHost.ts): the helper host it ran on has gone, so it carries on from its saved conversation,
// whatever its last checkpoint says (its carry-on text tells it to check a step that may not have finished).
// Said to a paused worker carried on when its last session didn't save a safe checkpoint (a restart closed it mid-step).
export const PAUSED_UNSAFE_NOTE = 'Your last session may have been closed in the middle of a step (Evani.App restarted while you were paused): check the result of the step you were on before going on, and never repeat one that already took effect.'
export async function resumeClaudeHelper(projectId: string, run: AgentRun, text: string, current: () => boolean, automaticResume = false, o: { checkpointFromRecord?: boolean; afterHostLoss?: boolean; afterOrphan?: boolean; afterPause?: boolean; attempt?: ThreadAttempt } = {}): Promise<void> {
  // Shred project (shredGate.ts): nothing new starts for a project being shredded.
  refuseIfShredding(projectId)
  const startKey = `${projectId}:${run.id}`
  if (startingClaude.has(startKey)) throw Error('This saved worker is already preparing a continuation. No duplicate was started.')
  startingClaude.add(startKey)
  try {
  const project = findProject(projectId)
  if (ownSessionWorkers(projectId).includes(run.id)) throw Error('This saved worker already has a running session. No duplicate was started.')
    if (run.routedCheckout) {
      const copy = await requiredFileCopy(project, run.id, undefined, run.routedCheckout)
      if (!copy || 'inPlace' in copy) throw Error('The original working copy is unavailable. The saved thread is held.')
    }
  // A Stop holds (src/shared/stopHold.ts): nothing Evani.App does by itself carries a stopped helper on.
  if (automaticResume) {
    const why = stopRefusal(getActivity(projectId).runs.find((r) => r.id === run.id) ?? run)
    if (why) throw Error(why)
  }
  const { placeClaude, placementJob, placementStarted, placementEnded, placementRefused, refreshClaudePlacement, nextClaudePlacement, runningClaudeMustLeave, explainClaudeHold, claudeContinuationBlocked, claudeReadings, claudeFallbackFor, runFallbackFor } = await claudePlacementModule()
  const accountLabelOf = (id: string) => claudeReadings().find(a => a.id === id)?.label || id
  if (!run.modelProvider && claudeContinuationBlocked(run.id)) throw Error('The previous worker has no confirmed execution end. Its saved conversation remains pending; no replay was started.')
  // `o.afterPause` (jobPause.ts resumeOwn): the owner's Resume or thread_resume of a paused worker, an explicit carry-on whose
  // caller saw no process of it left; a checkpoint its last session never saved safely (a restart cut it) only adds a check.
  const pauseUnsafe = !!o.afterPause && (!run.claudeCheckpoint?.safe || run.claudeCheckpoint.session !== run.workerSessionId || run.claudeCheckpoint.model !== run.model)
  if (pauseUnsafe) text = `${text} ${PAUSED_UNSAFE_NOTE}`
  if (automaticResume && !o.afterHostLoss && !o.afterOrphan && !o.afterPause && !o.checkpointFromRecord && (!run.claudeCheckpoint?.safe || run.claudeCheckpoint.session !== run.workerSessionId || run.claudeCheckpoint.model !== run.model)) throw Error('This saved worker has no confirmed safe checkpoint. No automatic replacement was started.')
  // Its own session saved an unsafe checkpoint (a step was cut off): never continued by itself, whatever the record says.
  if (automaticResume && !o.afterHostLoss && !o.afterOrphan && !o.afterPause && o.checkpointFromRecord && run.claudeCheckpoint && !run.claudeCheckpoint.safe) throw Error('This saved worker stopped in the middle of a step, so its conversation is not continued by itself.')
  const stops = chat.chatStops(projectId), previousStop = run.end?.at, wasPaused = run.paused
  const allowed = () => current() && chat.chatStops(projectId) === stops && !(run.end?.kind === 'stopped' && run.end.at !== previousStop) && !(!wasPaused && run.paused)
    && (!automaticResume || (!run.paused && !run.archived && run.end?.kind !== 'stopped' && !toolGate.jobPaused(run.id) && pauseState().phase === 'none'))
  // A helper on a model of the user's own keeps its transcript in the project's Claude account folder.
  const transcriptAccount = run.modelProvider ? accountOf(project) : run.account ?? accountOf(project)
  // Already finished before this message: if its session can't start again, its work still stands.
  const wasFinished = !!run.endedAt, summaryBefore = run.summary
  let sessionId = run.workerSessionId
  if (!sessionId) {
    const source = agentFile(project, run.id, run.sessionId)
    if (!source) throw new DeliveryRefused('The helper conversation could not be found. Your message is queued; retry when it is available.', true)
    sessionId = randomUUID()
    const history = promoteThreadTranscript(await fs.promises.readFile(source.file, 'utf8'), sessionId)
    const dir = path.join(projectsDirFor(transcriptAccount), projectSlug(project.path))
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(path.join(dir, `${sessionId}.jsonl`), history, { flag: 'wx' })
    updateExternalRun(projectId, run.id, { workerSessionId: sessionId })
  }
  let placement: ClaudeJob | undefined
  let selected = run
  // A saved helper whose model's own weekly allowance is used up on every Claude account (Fable, the main case): it carries on
  // on the best model with room, Fable on Opus at extra-high effort (OWN-10, shared/modelFallback.ts), never waiting for its reset.
  // The owner's own card choice for this task first (shared/ownerModel.ts: a switch, or keep it on its model), else that.
  const fallback = !run.modelProvider && run.model ? (runFallbackFor ? runFallbackFor(run) : claudeFallbackFor?.(run.model, run.task, run.claudeCheckpoint?.effort ?? run.effort)) : undefined
  const runModel = fallback?.model ?? run.model
  const checkpoint = new ClaudeCheckpoint()
  let migrateAtBoundary = false
  try {
  if (!run.modelProvider) {
    await refreshClaudePlacement()
    if (!allowed()) throw Error('The task was stopped, paused or changed while checking accounts. No continuation was started.')
    if (!run.model) throw Error('The original worker model is unknown. The saved conversation remains pending.')
    // The owner's own choice (in Threads, on his card, or the account his message named) is binding: it stays there
    // until Claude itself refuses it (OWN-08).
    // His later pick in Threads (Automatic included) replaces it.
    const ownerAccount = run.accountChoiceProvenance === 'user' ? run.accountChoice : (run.accountChoiceProvenance && run.accountChoice) || run.ownerAccount
    const explicit = ownerAccount || project.workerAccount || project.workerClaudeAccount || project.accountPin
    // A continuation stays where its conversation is unless it must move inside the Claude bundle.
    placement = { ...placementJob(project, `claude-resume:${run.id}:${run.claudeCheckpoint?.at ?? randomUUID()}`, runModel!, run.claudeCheckpoint?.estimate ?? 5, explicit), worker: true, ...(fallback ? { effort: fallback.effort } : run.claudeCheckpoint?.effort ?? run.effort ? { effort: String(run.claudeCheckpoint?.effort ?? run.effort) } : {}), current: run.account || accountOf(project), resumeRun: run.id, ...(ownerAccount ? { ownerChoice: true } : {}) }
    const choice = placeClaude(placement, true, !!run.modelUserSelected)
    if ('hold' in choice) { explainClaudeHold(projectId, placement.id, choice.hold); throw Error(choice.hold) }
    if (choice.account !== transcriptAccount) {
      // Only at rest (shared/claudePlacement.ts accountMoveAtRest): a safe checkpoint, or, carried on explicitly,
      // a worker that has ended with nothing of it running (stopped at rung 3, by the owner or by a restart).
      const atRest = accountMoveAtRest({
        ...(run.claudeCheckpoint ? { checkpoint: { safe: run.claudeCheckpoint.safe } } : {}),
        ...(o.checkpointFromRecord ? { checkpointFromRecord: true } : {}),
        automatic: automaticResume && !o.afterPause,
        ended: !!run.endedAt || !!o.afterPause,
        running: ownSessionWorkers(projectId).includes(run.id),
        endUnconfirmed: claudeContinuationBlocked(run.id)
      })
      if (!atRest) throw Error(run.endedAt
        ? 'An account move needs a confirmed safe checkpoint. This saved worker remains pending.'
        : 'An account move needs a confirmed safe checkpoint, and this worker hasn\'t ended yet (it may still be in the middle of a step). This saved worker remains pending.')
      copySession({ fromConfig: configDirFor(transcriptAccount), toConfig: configDirFor(choice.account), folder: project.path, sessionId })
    }
    selected = { ...run, account: choice.account }
  }
  // Opening the view installs permission cards; it does not start a model.
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  const wait = new WorkerWait()
  const session = await helperSession(project, selected, run.id, sessionId, wait, () => checkpoint.limited || migrateAtBoundary)
  if (!session) throw new DeliveryRefused(`There is no worker called ${run.worker} in this project.`, true)
  const options = session.options
  if (!run.modelProvider && run.model) {
    requireModelAllowed(runModel!, !!run.modelUserSelected && !fallback)
    options.model = runModel
    if (fallback) options.effort = fallback.effort as Options['effort']
    else if (run.claudeCheckpoint?.effort) options.effort = run.claudeCheckpoint.effort as Options['effort']
    options.hooks = { ...options.hooks, PreToolUse: [...(options.hooks?.PreToolUse ?? []), { hooks: [async () => {
      if (!placement) return {}
      // Only a real reason moves a running continuation (claudeMustLeave): "checking" is not "exhausted".
      if (!runningClaudeMustLeave({ ...placement, current: session.account })) return {}
      await refreshClaudePlacement()
      const why = runningClaudeMustLeave({ ...placement, current: session.account })
      if (!why) return {}
      migrateAtBoundary = true
      return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: transferRefusal(why) } }
    }] }] }
  }
  delete options.sessionId
  options.resume = sessionId
  // A job the owner switched to ask-first mode (SAFE-29) is picked back up in that mode; any other keeps what it had.
  if (askFirstRun(projectId, run.id)) options.permissionMode = ASK_FIRST_MODE
  const input = openPrompt(text)
  if (!allowed()) throw new Error('The task changed while delivery was preparing. The saved conversation remains pending.')
  // On the helper host when it's there (it keeps running through Restart & update: helperHost.ts).
  const host = hostableClaude(options) ? await helperHost() : null
  const budget = helperBudget?.admit(projectId, run, run.modelProvider && !run.modelProvider.managedCloud ? 'unpriced' : 'claude')
  if (budget && 'reason' in budget) {
    input.close()
    throw Error(budget.reason)
  }
  const owned = host
    ? hostClaude(options, host, { projectId, runId: run.id, sessionId: sessionId!, worker: run.worker, project: project.path, threadAttempt: o.attempt?.id })
    : ownSession(options, { name: `${project.name} · ${run.worker}`, account: session.label, project: project.path, projectId, kind: 'worker' }, { belowNormal: true, runId: run.id })
  owned.bypassWhen(() => chat.jobPermissionMode(projectId, run.id) === 'bypassPermissions', chat.bypassAsks)
  let q: ReturnType<typeof query>
  try {
    if (!allowed()) throw Error('The task changed before launch. The saved conversation remains pending.')
    if (placement) placementStarted(placement.id, run.id)
    o.attempt?.begin(run.id)
    q = query({ prompt: input.prompt, options })
  }
  catch (e) { owned.end(); input.close(); throw e }
  let stopped = false
  // Its own end (a final report or hand-over note with background work left, or the wait cap) closes the session without
  // stopping it: only a real stop (yours, a tab's, a pause) sets `stopped` (2026-11-08: a hand-over read "You stopped it").
  const close = () => { input.close(); try { q.close() } catch { /* already ended */ } }
  const stop = () => { stopped = true; close() }
  if (budget?.helperMeter) updateExternalRun(projectId, run.id, budget)
  addOwnSessionWorker(run.id, projectId, stop)
  owned.onStop(stop)
  if (!run.modelProvider) updateExternalRun(projectId, run.id, { account: selected.account, endedAt: undefined, endedHow: undefined, end: undefined })
  // It moved off Fable: its record says the model it runs on now, and its thread and chat get the plain notice (no question).
  if (fallback) { updateExternalRun(projectId, run.id, { model: fallback.model, effort: fallback.effort as Effort, routeNote: fallback.notice }); chat.postNotice(projectId, fallback.notice) }
  handleHook(project, { hook_event_name: 'SubagentStart', agent_id: run.id, agent_type: run.worker })
  void (async () => {
    let outcome = ''
    let moving = false
    let orphanAgain = false
    try {
      const result = await driveOwnSession(q, {
        // Its mail while it waits between turns (waitingInbox.ts).
        inbox: waitingInbox(projectId, run.id, (t) => input.push(t), () => !stopped),
        wait, onMessage: (m) => {
          checkpoint.note(m); owned.output(m); timeWorkerMessage(projectId, run.id, m); queueSdkMessage(m); tabAgentMessage(projectId, run.id, m)
          if (!run.modelProvider && m.type === 'rate_limit_event') noteRateLimitEvent(m.rate_limit_info, session.account)
          if (m.type === 'assistant') acknowledgeDirectThread(projectId, run.id, o.attempt?.id)
        },
        onWait: (tasks) => tabAgentBackground(projectId, run.id, tasks.map((t) => t.description || (t.type && t.type !== 'shell' ? `a background ${t.type}` : 'a background command'))),
        onWake: () => tabAgentBackground(projectId, run.id, null),
        finish: () => input.close(), nudge: (t) => !stopped && input.push(t), stopped: () => stopped, abort: close
      })
      if (!run.modelProvider && (checkpoint.limited || migrateAtBoundary) && !stopped) {
        if (checkpoint.limited) placementRefused(session.account)
        updateExternalRun(projectId, run.id, { claudeCheckpoint: { at: Date.now(), session: sessionId!, model: options.model!, safe: checkpoint.safe, effort: options.effort as string | undefined, estimate: placement?.estimate } })
      }
      // Near or at the limit: never "failed". It moves inside the Claude bundle at this checkpoint
      // (workerResume resumes it on the account with room), or waits for the first reset.
      moving = checkpoint.limited || migrateAtBoundary
      const next = moving && placement && !stopped ? nextClaudePlacement({ ...placement, current: session.account, ...(checkpoint.limited ? { avoid: session.account } : {}) }, !!run.modelUserSelected) : undefined
      outcome = !moving ? result.failed || result.report || 'The helper ended without a reply.'
        : next && 'account' in next && next.account !== session.account && checkpoint.safe
          ? bundleMoveText(session.label, accountLabelOf(next.account))
          : result.failed && limitTextWithReset(result.failed, Date.now()) ? result.failed
            : usageWaitText(session.label, firstBundleReset(claudeReadings(), options.model, Date.now()))
      // Its claim ends before its end is recorded, so a move to another bundle account can start at once.
      if (moving && placement) placementEnded(placement.id, false, checkpoint.safe)
      // Woken by a late background result after its session closed: resumed again below, not ended.
      orphanAgain = !moving && resumeOrphan(result, stopped, orphanResumesOf(run.id))
      if (!run.paused && !orphanAgain) endRuns(projectId, [run.id], outcome, stopped ? 'stopped' : result.failed || checkpoint.limited || migrateAtBoundary ? 'failed' : null, stoppedByFor(run.id, 'app'))
    } catch (e) {
      // A finished helper whose session exited at once: a plain notice, its earlier end kept (not failed).
      const r = directResumeOutcome(wasFinished, (e as Error).message)
      outcome = r.outcome
      endRuns(projectId, [run.id], r.failed ? outcome : summaryBefore || outcome, r.failed ? 'failed' : null)
    } finally {
      input.close(); try { q.close() } catch { /* already ended */ }
      owned.end()
      removeOwnSessionWorker(run.id)
      if (placement) placementEnded(placement.id, false, checkpoint.safe)
      if (!run.modelProvider) updateExternalRun(projectId, run.id, { claudeCheckpoint: { at: Date.now(), session: sessionId!, model: options.model!, safe: checkpoint.safe, effort: options.effort as string | undefined, estimate: placement?.estimate } })
      if (orphanAgain) {
        void carryOnAfterOrphan(projectId, run.id, { worker: run.worker, task: run.task, label: session.label, outcome })
        return
      }
      finishDirectThread(projectId, run.id, outcome, o.attempt?.id)
      // Moving or waiting for usage isn't its end: its real report comes when it ends, from the pick-up that carries it on.
      if (automaticResume && !stopped && !moving) {
        // A helper a custom tab started: its result went to the tab (TOOL-26), never to the orchestrator.
        if (!tabOwnsAgent(projectId, run.id)) try {
        const { queue } = await import('./queueControl')
        queue.send(projectId, workerReportMessage({ runId: run.id, worker: run.worker, task: run.task, accountLabel: session.label, report: outcome, stopped: false }), [], 'queue', { as: { auto: true, workerModelJob: run.workerModelJob, continueWorkerModelJob: true, qqTaskId: run.qqTaskId, continueQQTask: true } })
        } catch { /* the saved worker outcome remains visible in Threads */ }
      }
    }
  })().catch(e => console.warn(`[Claude resume] The saved worker remains pending: ${(e as Error).message}`))
  } catch (e) {
    if (placement) placementEnded(placement.id, true)
    throw e
  }
  } finally { startingClaude.delete(startKey) }
}

// ---- A helper that kept running on the helper host through a restart (helperHost.ts) ----

// After a restart: the helper's Claude Code is still running on the host, mid-task. A new SDK session attaches to that
// same process (no new process, no catch-up helper): its events since it started are replayed (marked `_evaniReplay`, so
// its turn's state is rebuilt without counting anything twice), what it asked that nobody answered is asked again, and
// from then on its steps pass this window's guards and cards. Its end reaches its orchestrator as any worker report.
// False: nothing to take back here (no such worker any more, or one is already running). attempt: how many take-backs of
// it broke off before this one (helperHost.ts takeBackLater).
export async function reattachClaudeHelper(projectId: string, run: AgentRun, conn: HostConnection, rec: HostedRecord, attempt = 0): Promise<boolean> {
  // Shred project (shredGate.ts): a helper of a project being shredded is ended on the host, never taken back.
  if (isShredding(projectId)) {
    stopOwnSessionWorker(run.id)
    return false
  }
  const project = findProject(projectId)
  // A session of this window's own already runs it (its own count includes the helpers still waiting on the host to be
  // taken back, this one among them, so it isn't asked here).
  if (hasOwnSession(run.id)) return false
  // Loaded now, so its end below settles its claim in the same moment it stops counting as running.
  const placementLedger = run.modelProvider ? null : await claudePlacementModule()
  const sessionId = String(rec.resumeId || rec.meta?.sessionId || run.workerSessionId || '')
  // Opening the view installs permission cards; it does not start a model.
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  const wait = new WorkerWait()
  const checkpoint = new ClaudeCheckpoint()
  const session = await helperSession(project, run, run.id, sessionId, wait, () => checkpoint.limited)
  if (!session) return false
  const options = session.options
  // Its job's own mode (ask-first for a job the owner switched, SAFE-29; else the one its job was requested in, OWN-13).
  options.permissionMode = chat.jobPermissionMode(projectId, run.id) ?? options.permissionMode
  if (!run.modelProvider && run.model) options.model = run.model
  if (run.claudeCheckpoint?.effort) options.effort = run.claudeCheckpoint.effort as Options['effort']
  // On Bypass, the steps that still ask (publishing, payments), as for every own-session worker.
  options.hooks = {
    ...(options.hooks ?? {}),
    PreToolUse: [
      ...(options.hooks?.PreToolUse ?? []),
      { hooks: [async (input: any) => (input?.hook_event_name === 'PreToolUse' ? (bypassHookAnswer(chat.jobPermissionMode(projectId, run.id), String(input.tool_name ?? ''), input.tool_input, project.path, chat.bypassAsks()) as any) : {})] }
    ]
  }
  // Its own process carries on; the arguments a fresh start would have are never used.
  delete options.sessionId
  if (sessionId) options.resume = sessionId
  // A Stop holds (stopHold.ts; the review's C-R1): stopped while it was being taken back (the awaits above), it is
  // never attached, and its end is never wiped below: its engine is ended on the host instead.
  const runsNow = getActivity(projectId).runs
  const fresh = runsNow.find((r) => r.id === run.id)
  if (!fresh || heldByStop(fresh) || fresh.archived) {
    if (rec.state !== 'exited') void conn.request('kill', { sid: rec.id }).catch(() => {})
    return false
  }
  // A later worker carries its job on (shared/carriedOn.ts replacedBy): this engine is a leftover. It is ended on the
  // host and never taken back, and its run's end stays on record (gets one, if it had none), so the replaced worker
  // never reads as running or raises the stall alarm beside its carrier (2026-11-13, ChimpDuty: the take-back below
  // wiped such a run's end and it alarmed every 10 minutes for hours).
  const carrier = replacedBy(fresh, runsNow)
  if (carrier) {
    if (rec.state !== 'exited') void conn.request('kill', { sid: rec.id }).catch(() => {})
    endReplaced(projectId, run.id, carrier.id)
    return false
  }
  const input = openPrompt(null)
  let hosted: HostedProcess | null = null
  const owned = attachClaude(options, conn, rec, { runId: run.id, projectId, project: project.path }, (p) => (hosted = p))
  owned.bypassWhen(() => chat.jobPermissionMode(projectId, run.id) === 'bypassPermissions', chat.bypassAsks)
  const q = query({ prompt: input.prompt, options })
  let stopped = false
  const stop = () => {
    stopped = true
    input.close()
    try {
      q.close()
    } catch {
      // Already ended.
    }
  }
  addOwnSessionWorker(run.id, projectId, stop)
  owned.onStop(stop)
  // Its live signs for the stall watch's zero-token look, as a freshly started helper has (workerAccount.ts): before, a
  // taken-back helper had none, so an open step read as nothing known. Its remedy: a turn whose reply stopped, or one stuck
  // in a review call the restart lost (sessionLifeCore.ts 'lost-review'), is cancelled and it is told why.
  const life = new SessionLife()
  registerLife(run.id, {
    life,
    waitingOn: () => wait.waitingOn().map((t) => {
      const command = life.commandOf(t.id)?.command
      const since = life.startedAtOf(t.id)
      return { id: t.id, description: t.description, ...(command ? { command } : {}), ...(since !== undefined ? { since } : {}) }
    }),
    remedy: async (sign: LifeSign): Promise<boolean> => {
      if (stopped || (sign.kind !== 'silent' && sign.kind !== 'lost-review')) return false
      wait.carryOn()
      try {
        await q.interrupt()
      } catch (e) {
        wait.carryOn(false)
        throw e
      }
      console.log(`[helper host] ${run.id}: cancelled a turn ${sign.kind === 'lost-review' ? 'stuck in a lost review call' : 'whose reply stopped arriving'} (${sign.what})`)
      return input.push(remedyNote(sign))
    }
  })
  updateExternalRun(projectId, run.id, { endedAt: undefined, endedHow: undefined, end: undefined })
  // Taken back after a restart it sends no start: the stall watch's timer is armed here, or a taken-back helper that then
  // sat idle was never looked at (stuckNoticeCore.ts).
  noteStallStep(projectId, run.id, 'start')
  // The link to its engine broke (the take-back timed out or was refused, or the connection closed) while the engine
  // runs on: not its end. It stays working and is taken back again (2026-11-03, 05:36 UTC: six live helpers were marked
  // failed with "Claude Code process exited with code 1" when their take-backs timed out). Past the tries its engine is
  // ended, so the usual resume carries it on as one copy.
  let again = false
  const brokeOff = (): boolean => {
    const h = hosted as HostedProcess | null
    const what = afterTakeBack({ broke: !!h?.brokeOff && !h.engineExited, stopped, engineAlive: pidAlive(rec.pid), attempt })
    if (what === 'again') return (again = true)
    if (what === 'end-engine') void conn.request('kill', { sid: rec.id }).catch(() => {})
    return false
  }
  void (async () => {
    let outcome = ''
    let failed = false
    let orphanAgain = false
    try {
      const result = await driveOwnSession(q, {
        onMessage: (m) => {
          // What it said before the restart was counted then (replayed messages are marked).
          const fresh = !m?._evaniReplay
          // Its open request_review step, if the restart caught it in one: the helper host asks this window that call
          // again, and this names who made it (qqCallWatchCore.ts), so its review resumes here and answers it.
          if (!fresh) qqNoteReplayed(projectId, run.id, m)
          if (fresh) timeWorkerMessage(projectId, run.id, m)
          checkpoint.note(m)
          owned.output(m)
          // A replay from this very launch can finish the interrupted
          // receipt. Never use an unrelated session's output as evidence.
          if (m.type === 'assistant' && (fresh || rec.meta.threadAttempt)) acknowledgeDirectThread(projectId, run.id, rec.meta.threadAttempt)
          if (!fresh) return
          queueSdkMessage(m)
          if (!run.modelProvider && m.type === 'rate_limit_event') noteRateLimitEvent(m.rate_limit_info, session.account)
        },
        wait,
        life,
        inbox: waitingInbox(projectId, run.id, (t) => input.push(t), () => !stopped),
        finish: () => input.close(), nudge: (t) => !stopped && input.push(t), stopped: () => stopped,
        // Its own end closes the session; it isn't a stop (above).
        abort: () => { input.close(); try { q.close() } catch { /* already ended */ } }
      })
      outcome = result.failed || result.report || 'The helper ended without a reply.'
      failed = !!result.failed
      orphanAgain = resumeOrphan(result, stopped, orphanResumesOf(run.id))
      if (!brokeOff() && !run.paused && !orphanAgain) endRuns(projectId, [run.id], outcome, stopped ? 'stopped' : failed ? 'failed' : null, stoppedByFor(run.id, 'app'))
    } catch (e) {
      outcome = `It could not carry on after the restart: ${(e as Error).message}`
      failed = true
      if (!brokeOff()) endRuns(projectId, [run.id], outcome, 'failed')
    } finally {
      input.close()
      try {
        q.close()
      } catch {
        // Already ended.
      }
      owned.end()
      // Its claim in the Claude ledger was made by the app process before the restart, so this process never held it and
      // nothing settled it when the helper ended: the next look read it as running with no process and marked it
      // "unconfirmed" for good, so every later message to the finished helper was refused "no confirmed execution end"
      // (2026-11-27: three helpers taken back after a Restart & update never woke for the merge line's send-back, one that
      // finished before the restart did). Its end, seen here with nothing left open, settles it as any helper's own end does
      // (placementEnded with a safe checkpoint); a step or background task still open keeps it unconfirmed, as before.
      if (!again && placementLedger && checkpoint.safe) {
        try { if (placementLedger.releasePausedClaudeEnd(run.id)) console.log(`[helper host] ${run.id}: ended cleanly after being taken back; its claim from before the restart is settled`) } catch { /* the ledger keeps it; a later carry-on checks again */ }
      }
      removeOwnSessionWorker(run.id)
      unregisterLife(run.id)
      // Taken back again later: no checkpoint, no end, no report now (it is still working).
      if (again) takeBackLater(projectId, run.id, rec.id, rec.hostPid, attempt, (hosted as HostedProcess | null)?.brokeOff ?? 'its link broke')
      else if (orphanAgain) {
        void carryOnAfterOrphan(projectId, run.id, { worker: run.worker, task: run.task, label: session.label, outcome })
        return
      }
      if (!again && !run.modelProvider && sessionId && options.model) updateExternalRun(projectId, run.id, { claudeCheckpoint: { at: Date.now(), session: sessionId, model: options.model, safe: checkpoint.safe, effort: options.effort as string | undefined } })
      // At a limit the runner carries it on (workerEndCore.ts): its report comes when it really ends.
      if (!again && !finishDirectThread(projectId, run.id, outcome, rec.meta.threadAttempt) && !stopped && !run.paused && !checkpoint.limited) {
        try {
          const { queue } = await import('./queueControl')
          queue.send(projectId, workerReportMessage({ runId: run.id, worker: run.worker, task: run.task, accountLabel: session.label, report: outcome, stopped: false, ...(failed ? { failed: outcome } : {}) }), [], 'queue', { as: { auto: true, workerModelJob: run.workerModelJob, continueWorkerModelJob: true, qqTaskId: run.qqTaskId, continueQQTask: true } })
        } catch {
          // Its outcome stays visible in Threads.
        }
      }
    }
  })().catch((e) => console.warn(`[helper host] ${run.id}: ${(e as Error).message}`))
  return true
}

// ---- A fresh helper for the owner's words (docs/owner-last-word.md) ----

// The owner wrote to a finished helper whose conversation can't be picked back up (its session exits at once,
// its saved conversation is gone, a finished researcher): a fresh helper of the same type, on the same account
// and model and with the same task identity, starts with its notes and the owner's messages, as a thread that
// carries the old one on. Resolves to the run that has the messages now: a new one (`started`), or one already
// carrying it on, or the old one itself when it is working again (they then wait for it as usual). Null: no
// fresh route for this helper (the queue hands the owner's words to the orchestrator). Throws when one can't
// start now (the reason stays on the message, with Retry).
export async function startFresh(projectId: string, oldId: string, messages: ThreadMessage[], why: string, opts: { fromTab?: { lead: string }; attempt?: ThreadAttempt } = {}): Promise<{ agentId: string; started: boolean } | null> {
  if (isShredding(projectId)) return null // Shred project (shredGate.ts): nothing new starts for it
  const project = findProject(projectId)
  const runs = getActivity(projectId).runs
  const old = runs.find((r) => r.id === oldId)
  if (!old) return null
  // Never a second helper on the same task while the first runs or waits to resume.
  if (helperWorking(projectId, old)) return { agentId: old.id, started: false }
  if (old.paused) throw new Error('This helper is paused, so no fresh helper was started; your message goes once it is resumed.')
  // Already carried on by a helper that is still going: the message goes to that one.
  const carrier = runs.find((r) => r.continues === old.id && !r.endedAt)
  if (carrier) return { agentId: carrier.id, started: false }
  const images = messages.flatMap((m) => m.images ?? [])
  const pictures = images.length ? savePictures(images, { projectId, agentId: old.id }) : []
  if (pictures.length !== images.length) throw new Error('Pictures could not be saved. Your message is still queued; retry it.')
  const found = isCodex(old) ? null : agentFile(project, old.id, old.sessionId)
  // A tab's message goes in below as the message itself, so the brief is the root brief alone (no second copy of it).
  const kept = opts.fromTab ? rootBriefOf(projectId, old) : carryOnBriefOf(projectId, old)
  const prompt = freshHelperPrompt({ old, brief: kept ?? (found ? readOriginalBrief(found.file) : null), projectPath: project.path, why, messages, pictures, redact: redactSecrets, ...(opts.fromTab ? { fromTab: opts.fromTab } : {}) })
  if (isCodex(old)) {
    // Loaded only when used (see resumeCodex above).
    const { startFreshCodexHelper } = await import('./workerAccount')
    const codexId = await startFreshCodexHelper(project, old, prompt, pictures, opts.attempt)
    // A tab's replacement helper is the tab's helper too (src/shared/tabHelper.ts); it never carries a job's yes (R2-M2).
    if (opts.fromTab && old.tabHelper) updateExternalRun(projectId, codexId, { tabHelper: { tabId: old.tabHelper.tabId } })
    return { agentId: codexId, started: true }
  }
  // A tab's replacement is marked the tab's helper as it starts, so it is never read as Evani.App's own hand-over (R2-M2).
  const tab = opts.fromTab && old.tabHelper ? { tabHelper: { tabId: old.tabHelper.tabId } } : undefined
  const agentId = await startFreshClaudeHelper(project, old, prompt, FRESH_HELPER_WHY, undefined, { attempt: opts.attempt, ...(tab ? { more: tab } : {}) })
  if (agentId && tab) updateExternalRun(projectId, agentId, tab)
  return agentId ? { agentId, started: true } : null
}

// Rung 2 of the repair ladder (threadRepair.ts, thread_restart fresh): a fresh worker of the same kind takes
// a stuck thread on with the orchestrator's brief (what failed, its note, where to carry on from); the old
// worker's conversation is not continued. Its run carries the thread on (continues: the old run). Null: no
// fresh route for this kind of worker. Throws when the old one still runs or the fresh one can't start.
// `why` (Stage 5 S4's resume engine): the line the new helper's row gives for carrying the task on ("picked back up
// after the update"), instead of the owner-message wording.
// `o.askFirst` (askFirstControl.ts): the owner chose, on its card, to continue this job in ask-first mode (SAFE-29).
// `o.handover`: that choice's own hand-over record (activity.ts expectAppCarryOn): only then does the fresh helper keep the
// job's owner-approved admin yes. A repair (thread_restart fresh) or a job picked back up has none and asks again (R2-S1).
export async function startFreshRepair(projectId: string, oldId: string, prompt: string, why?: string, o: { askFirst?: AskFirstMark; handover?: string } = {}): Promise<string | null> {
  if (isShredding(projectId)) return null // Shred project (shredGate.ts): nothing new starts for it
  const project = findProject(projectId)
  const old = getActivity(projectId).runs.find((r) => r.id === oldId)
  if (!old) throw new Error('That thread is not in this project.')
  if (helperWorking(projectId, old)) throw new Error('Its worker is still running (or its session is still closing), so no fresh worker was started.')
  if (old.paused) throw new Error('It is paused, so no fresh worker was started; it goes once it is resumed.')
  if (isCodex(old)) {
    const { startFreshCodexHelper } = await import('./workerAccount')
    const id = await startFreshCodexHelper(project, old, prompt, [])
    if (why) updateExternalRun(projectId, id, { continuesWhy: why })
    return id
  }
  return startFreshClaudeHelper(project, old, prompt, why, o.askFirst, { ...(o.handover ? { handover: o.handover } : {}) })
}

// A fresh Claude helper in a session of its own, with the same guards as any worker started on its own
// account (workerAccount.ts runWorker): the chat's permission mode, the steps that still ask on Bypass, and
// the permission cards. Its outcome goes back through the direct-thread notes like a picked-back-up helper's.
// `chosen`: the owner just chose ask-first mode for this job (SAFE-29, src/shared/askFirst.ts). A helper that carries
// an ask-first job on is in that mode too, whoever starts it.
// `x.handover`: Evani.App's own hand-over record this start carries on (startFreshRepair); `x.more`: set on its row as it
// starts (a tab's replacement: its tabHelper).
async function startFreshClaudeHelper(project: Project, old: AgentRun, prompt: string, why = FRESH_HELPER_WHY, chosen?: AskFirstMark, x: { handover?: string; more?: Partial<AgentRun>; attempt?: ThreadAttempt } = {}): Promise<string | null> {
  const projectId = project.id
  const askFirst = chosen ?? askFirstMark(projectId, old.id)
  // An Evani Cloud model is paid per start and asks first: the orchestrator's own checks handle that one.
  if (old.modelProvider?.managedCloud) return null
  // Opening the view installs permission cards; it does not start a model.
  if (!chat.chatStatus(projectId).open) await chat.openChat(project)
  const runId = `a${randomBytes(8).toString('hex')}`
  const sessionId = randomUUID()
  const wait = new WorkerWait()
  const session = await helperSession(project, old, runId, sessionId, wait)
  if (!session) return null
  const options = session.options
  // The job's own mode (OWN-13: the one it was requested in), known from the run it carries on before its own record is.
  const carriedMode = jobPermissionMark(projectId, old.id)
  const modeNow = () => chat.jobPermissionMode(projectId, runId, !!askFirst, carriedMode)
  options.permissionMode = modeNow() ?? options.permissionMode
  options.hooks = {
    ...(options.hooks ?? {}),
    PreToolUse: [
      ...(options.hooks?.PreToolUse ?? []),
      { hooks: [async (input: any) => (input?.hook_event_name === 'PreToolUse' ? (bypassHookAnswer(modeNow(), String(input.tool_name ?? ''), input.tool_input, project.path, chat.bypassAsks()) as any) : {})] }
    ]
  }
  // Its row is written before its engine starts. If anything below throws, the row must not stay behind as a helper that
  // never ran (2026-11-03, ghostWorkerCore.ts): it is ended as "never started" and the error goes on.
  markHelperPreparing(projectId, runId, true)
  let input!: ReturnType<typeof openPrompt>
  let owned!: ReturnType<typeof ownSession> | ReturnType<typeof hostClaude>
  let q!: ReturnType<typeof query>
  try {
  const budget = helperBudget?.admit(projectId, { id: runId, continues: old.id }, old.modelProvider ? 'unpriced' : 'claude')
  if (budget && 'reason' in budget) throw Error(budget.reason)
  startOwnSessionRun(project, { agentId: runId, worker: old.worker, task: old.task, prompt, ...(x.handover ? { handover: x.handover } : {}) }, {
    ...budget,
    account: old.modelProvider ? old.account : session.account, workerSessionId: sessionId,
    workerModelJob: old.workerModelJob, submittedRequest: old.submittedRequest ?? null, qqTaskId: old.qqTaskId,
    continues: old.id, continuesWhy: why, model: options.model, modelProvider: old.modelProvider, ...(x.more ?? {})
  })
  // Its own record says it is in ask-first mode (its row's badge, and every later look at its mode).
  if (askFirst) updateExternalRun(projectId, runId, { askFirst: { ...askFirst } })
  // Stage 6 T7 (tools.startPacket on): its start packet, with the task's original brief and the owner's request word for word
  // (a fresh helper for a thread, a repair, Stage 5 S4's new helper for the same task); shadow and off: the prompt as it is.
  const sealed = sealPacket(project, { engine: 'claude-code', worker: old.worker, title: old.task, prompt, runId, carriesOn: old.id, ...(options.model ? { model: options.model } : {}), account: session.label })
  // Stage 5b C5 (files.copies on): its task's own copy, found again with the task's work in it (the packet from the job
  // record names it); the folder lock lets this helper write there.
  const copy = old.routedCheckout
    ? await requiredFileCopy(project, runId, undefined, old.routedCheckout)
    : await fileCopyFor(project, runId)
  if (copy && 'inPlace' in copy && copy.workspaceBlocked) throw Error(copy.inPlace)
  if (old.routedCheckout && (!copy || 'inPlace' in copy)) throw Error('The previous worker’s checkout is unavailable.')
  if (copy && 'folder' in copy) updateExternalRun(projectId, runId, { routedCheckout: { folder: copy.folder, branch: copy.branch } })
  const scope = await projectRuleScopeNote(copy && 'folder' in copy ? copy.folder : project.path, prompt)
  input = openPrompt(scope ? scope + '\n\n' + sealed : sealed)
  const host = hostableClaude(options) ? await helperHost() : null
  owned = host
    ? hostClaude(options, host, { projectId, runId, sessionId, worker: old.worker, project: project.path, threadAttempt: x.attempt?.id })
    : ownSession(options, { name: `${project.name} · ${old.worker}`, account: session.label, project: project.path, projectId, kind: 'worker' }, { belowNormal: true, runId })
  owned.bypassWhen(() => modeNow() === 'bypassPermissions', chat.bypassAsks)
  helperBudget?.beforeLaunch(projectId, budget?.helperMeter)
  x.attempt?.begin(runId)
  q = query({ prompt: input.prompt, options })
  } catch (e) {
    try { input?.close() } catch { /* not opened */ }
    try { owned?.end() } catch { /* not started */ }
    endNeverStarted(projectId, runId, `its helper could not be started: ${(e as Error)?.message ?? e}`)
    throw e
  } finally { markHelperPreparing(projectId, runId, false) }
  let stopped = false
  const stop = () => {
    stopped = true
    input.close()
    try {
      q.close()
    } catch {
      // Already ended.
    }
  }
  addOwnSessionWorker(runId, projectId, stop)
  owned.onStop(stop)
  void (async () => {
    let outcome = ''
    let failed = false
    let orphanAgain = false
    try {
      const result = await driveOwnSession(q, {
        wait, onMessage: (m) => { owned.output(m); timeWorkerMessage(projectId, runId, m); queueSdkMessage(m); if (m.type === 'assistant') acknowledgeDirectThread(projectId, runId, x.attempt?.id) },
        inbox: waitingInbox(projectId, runId, (t) => input.push(t), () => !stopped),
        // Its own end closes the session; it isn't a stop (above).
        finish: () => input.close(), nudge: (t) => !stopped && input.push(t), stopped: () => stopped, abort: () => { input.close(); try { q.close() } catch { /* already ended */ } }
      })
      outcome = result.report || result.failed || 'The helper ended without a reply.'
      failed = !!result.failed
      orphanAgain = resumeOrphan(result, stopped, orphanResumesOf(runId))
    } catch (e) {
      outcome = (e as Error).message
      failed = true
    } finally {
      owned.end()
      removeOwnSessionWorker(runId)
      if (orphanAgain) {
        void carryOnAfterOrphan(projectId, runId, { worker: old.worker, task: old.task, label: session.label, outcome })
        return
      }
      // Its Stop (heard as SubagentStop) ends the run; if it never came, end it here.
      const run = getActivity(projectId).runs.find((r) => r.id === runId)
      if (run && !run.endedAt && !run.paused) endRuns(projectId, [runId], outcome, failed ? 'failed' : null)
      finishDirectThread(projectId, runId, outcome, x.attempt?.id)
    }
  })()
  return runId
}
