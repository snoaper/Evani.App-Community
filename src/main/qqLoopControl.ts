// QQloop in the real app (docs/qqloop.md): the controller (qqLoopCore.ts) with Evani.App's world
// plugged in. Each builder's loop is saved on its run (AgentRun.qq; the orchestrator's own as
// ProjectActivity.orchestratorQQ), the reviewer is an Agent SDK session (qqReviewer.ts), what the
// user must decide goes to a card, what's left at the cap to Next steps, and Pause / Stop come
// from the same places as everywhere else (toolGate.ts, the run's end: src/shared/stopWork.ts).

import type { AskRequest } from '../shared/askUser'
import type { AgentRun, ProjectActivity } from '../shared/types'
import type { QQTask } from '../shared/qqLoop'
import { QQ_LABEL, QQ_OFF_TEXT, QQ_ROUNDS_DEFAULT, QQ_TOOL, QQ_WORSE_CARD_GONE_TEXT, qqWaitsOnWorseCard, qqAnswerText, qqFinal, qqHandedOver, qqHandedOverText, qqNextStep, qqRoundsFromBrief, qqRoundsOf, qqUserCard, type QQIssue, type QQMark, type QQState } from '../shared/qqLoop'
import { workerByName } from '../shared/workers'
import { handoverPoint } from '../shared/handoverMark'
import { QQ_STILL_RUNNING_MARK, createQQController, qqRequestOf, type QQDeps, type QQBuilder, type QQReviewerCard, type QQRunState, type QQSession } from './qqLoopCore'
import { onPromptStagesChanged, promptStagesRuntime } from './promptStagesBridge'
import { createPromptStageReviewer, letGoOfParentCall, promptStageReviewRunning, sharedReviewCheck } from './promptStageReviewCore'
import { QQ_CALL_ANSWER_BY_MS, QQ_CUT_OFF_LIMIT, qqCallBackstop, qqCallCutOffText } from './qqCallWatchCore'
import { PARENT_QQ_NOTHING_TEXT } from '../shared/promptStages'
import { promptKey } from '../shared/promptGroups'
import { qqCaller, qqNotesOf, qqPreToolHook, setQQController } from './qqLoop'
import { qqConsentId, qqTaskOf } from './qqConsent'
import { setQQHandler, setQQRunReviewHandler, type QQToolHandler } from './qqReviewTool'
import type { ToolResult } from './planCore'
import { backupPictures, collectInputs, collectPacket, openReviewer, recaptureView } from './qqReviewer'
import { qqOwnSteps } from './qqOwnChanges'
import { makeSheets } from './qqVisualSheet'
import { QQ_RETIRED_SAME_REFUSAL, qqPickerEntries, qqReviewsOf, reviewerPickKey, samePick, type QQBuilderIdentity, type QQReviewKind, type QQReviewerPick, type QQReviews } from '../shared/qqReviewKinds'
import { QQ_ASK_KEY_PREFIX, qqReviewDetail, qqDetailText } from '../shared/qqReviewDetail'
import { qqDecisionBatch } from '../shared/qqFindings'
import { qqCardAction, qqFixAgainText, qqKeptText, qqKeptVersion, qqOwnerCard, qqUndoText, qqVisualRetakeText, qqWithCallCaptures, type QQOwnerCardWords } from '../shared/qqVisual'
import { qqChoicesFrom } from './qqReviewChoices'
import { accountCandidates } from './accountCandidates'
import { listProviderAccounts } from './providerAccounts'
import { updateState } from './store'
import { qqReviewerRouter } from './qqReviewerRoute'
import { getActivity, onActivityChange, onHookEvent, setOrchestratorQQ, updateExternalRun } from './activity'
import { onToolResult } from './addinHooks'
import { roundTiming } from './workHabitsHook'
import { checksFromEvents, createToolLog, isCheckCommand, isCheckTool } from './doneGateCore'
import { toolGate } from './toolGate'
import { pauseGate } from './pauseGateCore'
import { findProject, getState } from './store'
import { workerFileById } from './transcript'
import { readOriginalBrief } from './pausedWorkersCore'
import { askRequests, onAttentionAnswer, onReviewSend, raiseAttention, settleAttention } from './askUserControl'
import { QQ_VISUAL_OFF_WHY, ownerSaysNoVisualReview, qqHeldBySameRefusal, qqReviewCardIdent, qqReviewCardKey, qqReviewCardKeyOf, qqReviewCardPlan, qqWorseCardStand, qqReviewerCardsToSwitch, qqStateVisualOff, qqTaskWithoutVisual, qqVisualOffText, type QQCardSwitch, type QQReviewCardKey } from './qqReviewCardCore'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { QQ_OUTSIDE_PREFIX, createQQOutsideGrants, qqOutsideCard } from './qqOutsideCore'
import { createQQDecisions, qqAnswerTarget, qqAskParts } from './qqAnswerRouteCore'
import type { QQOutside } from '../shared/qqReviewerRoute'
import { pickedIndex } from './attentionCore'
import { fixRunOf, qqCardRaised, qqFixTextFor, qqReviewTarget } from './qqFixRouteCore'
import { queue } from './queueControl'
import { addStep, archivedTitles, getNextStepsView } from './nextsteps'
import { appendReviewRecord } from './reviewRoundsCore'
import { unlistedSteps } from './nextStepsCore'
import { accountOf } from './accountDirs'
import { providerViews } from './modelProviderTool'
import { sideSessionProvider } from '../shared/ownModel'
import { readFileSync, statSync } from 'node:fs'
import { backgroundResults, type BackgroundResult } from '../shared/qqAuto'
import { QQ_PART_BYTES } from '../shared/qqBatch'
import { createQQAutoReview } from './qqAutoReviewCore'
import { othersEdited } from './qqOwnChangesCore'
import { afterHealthReport } from './health'
import { QQ_CAPTURE_HELP_TRIES, qqCaptureHelpText, type QQCaptureHelp } from '../shared/qqCaptureHelp'
import { qqReviewerHelpText, type QQReviewerHelp } from '../shared/qqReviewerRetry'
import { qqNewStandIn, qqShortLabel, qqStandInCallAgainText, qqStandInPick } from '../shared/qqReviewerSwitch'
import { postNotice } from './chat'
import { cardThreadLabel } from '../shared/cardThreadLabel'
import { QQ_ACCEPTED_CLOSED_TEXT, ownerSaysContinueAsIs, qqAcceptAsIsAllowed, qqIsAcceptedAsIs, qqAcceptedAsIsText, qqStateAcceptedAsIs } from '../shared/qqAcceptAsIs'

const log = (line: string) => console.log(`[qqloop] ${line}`)
const ORCH = 'orchestrator'
const ASK_PREFIX = QQ_ASK_KEY_PREFIX

const runOf = (projectId: string, id: string): AgentRun | undefined => getActivity(projectId).runs.find((r) => r.id === id)
// A helper that belongs to a saved request (by its own ids: promptStagesRuntimeCore.ts requestQQ) has that
// request's QQ: the owner's checkbox on the request decides, on or off, never the helper's own per-task switch
// (which is off for a helper started in any later orchestrator turn, so a QQ-on request's helpers were answered
// "QQloop is off for this task"). The request's QQ task is still checked as an issued, enabled checkbox task.
// A standalone helper (no request) and the orchestrator keep their own switch. So does a helper holding a task of
// its own other than the request's (started while the owner's next card, ticked or not, was the current task):
// its start ids can name an earlier request (saved-turn, shadow), so they never override, on or off, the task
// it was started for (qqOptin.test.mjs: opted-in runs keep their own consent; an unticked one stays off), unless the
// orchestrator filed it under the request by its job or task id (requestQQ `named`): that request decides, on or off.
const consent = (projectId: string, id: string): string | undefined => {
  const own = runOf(projectId, id)?.qqTaskId
  if (id && id !== ORCH) {
    let of: { taskId?: string; qqId?: string; named?: true } | undefined
    try { of = promptStagesRuntime()?.requestQQ(projectId, id) } catch { of = undefined }
    if (of && (of.named || !own || own === of.qqId)) return of.taskId ? qqConsentId(projectId, id, of.taskId) : undefined
  }
  return qqConsentId(projectId, id, own)
}

// A fresh worker carrying on a builder that handed over or died mid-loop: the loop goes on with it.
function carried(projectId: string, run: AgentRun): QQState | undefined {
  const seen = new Set<string>([run.id])
  let prev = run.continues
  while (prev && !seen.has(prev)) {
    seen.add(prev)
    const r = runOf(projectId, prev)
    if (!r) return undefined
    if (!run.qqTaskId || r.qqTaskId !== run.qqTaskId) return undefined
    if (r.qq) return qqFinal(r.qq) ? undefined : r.qq
    prev = r.continues
  }
  return undefined
}

// ---- The builder's checks: its own build and test runs, as the hooks saw them ----

const toolLog = createToolLog()
const SHELL = new Set(['Bash', 'PowerShell'])
const feed = (input: any) => {
  if (!input?.tool_use_id) return
  toolLog.hook(input.agent_id ? input : { ...input, agent_id: ORCH })
}

// A check sent to the background reports back only in the worker's transcript (a <task-notification>
// with its exit code and output file), never in the hooks: read from there, cached per file size and time.
const backgroundCache = new Map<string, { size: number; mtime: number; results: Map<string, BackgroundResult> }>()
function backgroundOf(projectId: string | undefined, builderId: string): Map<string, BackgroundResult> {
  if (!projectId) return new Map()
  try {
    const file = workerFileById(findProject(projectId), builderId)?.file
    if (!file) return new Map()
    const st = statSync(file)
    const cached = backgroundCache.get(file)
    if (cached && cached.size === st.size && cached.mtime === st.mtimeMs) return cached.results
    const results = backgroundResults(readFileSync(file, 'utf8'))
    if (backgroundCache.size > 100) backgroundCache.clear()
    backgroundCache.set(file, { size: st.size, mtime: st.mtimeMs, results })
    return results
  } catch {
    return new Map()
  }
}

// Its checks since its last change (doneGateCore.ts checksFromEvents: check commands and the project's
// check tools, one rule with the done gate). Background checks resolved from its transcript.
function checksOf(builderId: string, changed: string[], projectId?: string): { command: string; ok: boolean; output: string }[] {
  return checksFromEvents(toolLog.events(builderId), changed, () => backgroundOf(projectId, builderId), undefined, projectId ? findProject(projectId)?.path : undefined)
}

onHookEvent((project, event, activity, input) => {
  if (event === 'PreToolUse') feed(input)
  if (event === 'SubagentStop' && input?.agent_id && typeof input.last_assistant_message === 'string') promptStagesRuntime()?.finalReport(project.id, input.agent_id, input.last_assistant_message)
  if (input?.agent_id) return
  if (event === 'UserPromptSubmit') ctl.syncConsent(project.id, ORCH)
  if (!consent(project.id, ORCH)) return
  // The orchestrator's own loop belongs to the accepted task across turns.
  try {
    if (event === 'Stop' && activity.orchestratorQQ && !qqFinal(activity.orchestratorQQ) && !toolGate.isClosedFor(project.id)) ctl.builderEnded(project.id, ORCH, 'finished')
    // State is created lazily by request_review and belongs to that task.
  } catch (e) {
    log(`orchestrator loop: ${(e as Error).message}`)
  }
})
onToolResult((project, input) => {
  feed(input)
  const runtime = promptStagesRuntime()
  if (runtime) {
    runtime.setChecks((p, id, files) => checksOf(id, files, p))
    if (input?.agent_id && input.hook_event_name === 'PostToolUse' && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(input.tool_name)) runtime.invalidate(project.id, input.agent_id)
    if (input?.agent_id && ((SHELL.has(input.tool_name) && isCheckCommand(String(input.tool_input?.command ?? ''), runOf(project.id, input.agent_id)?.files ?? [])) || isCheckTool(String(input.tool_name ?? '')))) runtime.captureChecks(project.id, input.agent_id)
  }
})

// ---- The controller ----

function markOf(run: AgentRun): QQMark | undefined {
  const at = handoverPoint(run.plan, { now: Date.now(), steps: run.steps, startedAt: run.startedAt, mark: run.phaseMark })
  return at ? { milestone: at.milestone, fraction: at.fraction } : undefined
}

function builderOf(projectId: string, builderId: string): QQBuilder {
  const project = findProject(projectId)
  const task = qqTaskOf(project, consent(projectId, builderId))
  const reviews = qqReviewsOf(task)
  const raised = task ? { original: task.original, raised: true, ...(reviews ? { reviews } : {}) } : {}
  if (builderId === ORCH) return { files: getActivity(projectId).orchestrator?.files ?? [], cwd: project.path, ...raised }
  const run = runOf(projectId, builderId)
  const worker = workerByName(run?.worker)
  let brief: string | null = null
  try {
    const file = run ? workerFileById(project, builderId)?.file : null
    brief = file ? readOriginalBrief(file) : null
  } catch {
    brief = null
  }
  const mark = run ? markOf(run) : undefined
  return {
    ...(worker ? { model: worker.model, effort: worker.effort } : run?.effort ? { effort: run.effort } : {}),
    ...(run?.codexModel || run?.codexThreadId ? { engine: 'codex' as const } : run ? { engine: 'claude' as const } : {}),
    ...(run?.task ? { task: run.task } : {}),
    builderRun: builderId,
    files: run?.files ?? [],
    briefCap: qqRoundsFromBrief(brief),
    defaultCap: run ? run.qqDefaultCap ?? QQ_ROUNDS_DEFAULT : undefined,
    account: run?.account,
    recommendation: run?.qqRecommendation,
    ...(mark ? { mark } : {}),
    cwd: project.path,
    ...raised
  }
}

// Who built it, for "second means different": a run's own model when it has one, else its worker's. Unknown stays unknown.
function identityOf(b: QQBuilder, projectId: string, builderId: string): QQBuilderIdentity {
  const run = builderId === ORCH ? undefined : runOf(projectId, builderId)
  return { ...(b.engine ? { engine: b.engine } : {}), ...(b.account ? { account: b.account } : {}), ...(run?.codexModel || run?.model || b.model ? { model: (run?.codexModel || run?.model || b.model) as string } : {}) }
}

// A request's reviews, from its task as saved now (a card's "use this one instead" lands there), else the copy made at Confirm.
function reviewsOfRecord(projectId: string, record: { confirmation: { qq?: { id: string; task: QQTask } } }): QQReviews | undefined {
  const qq = record.confirmation.qq
  return qqReviewsOf(qq ? qqTaskOf(findProject(projectId), qq.id) ?? qq.task : undefined)
}

function runState(projectId: string, builderId: string): QQRunState {
  if (toolGate.isClosedFor(projectId)) return 'paused'
  if (builderId === ORCH) return 'running'
  if (toolGate.jobPaused(builderId)) return 'paused'
  const run = runOf(projectId, builderId)
  if (!run) return 'running'
  if (run.paused) return 'paused'
  if (run.endedAt && (run.endedHow === 'stopped' || run.end?.kind === 'stopped')) return 'stopped'
  return 'running'
}

// Test instances only (below): a scripted reviewer in place of a real Claude session.
let testReviewer: (() => QQSession) | null = null

// A shared review's card also carries the worker that asked for it (qqAnswerRouteCore.ts qqAskParts):
// its answer goes there only. Its other parts are as before, so cards raised before still read.
const askKey = (projectId: string, builderId: string, sub: number, id: string, asker?: string) =>
  `${ASK_PREFIX}v2:${Buffer.from(JSON.stringify([projectId, builderId, sub, id.replace(/[^\w.-]+/g, '-'), ...(asker ? [asker] : [])])).toString('base64url')}`
// The answers already sent, one per question (in memory; QQState.asked stops a second card across restarts).
const decisions = createQQDecisions()

const outsideGrants = createQQOutsideGrants(randomUUID())

const qqDeps: QQDeps = {
  consent,
  load(projectId, builderId) {
    if (builderId === ORCH) {
      const state = getActivity(projectId).orchestratorQQ
      return state?.taskId === consent(projectId, builderId) ? state : undefined
    }
    const run = runOf(projectId, builderId)
    if (!run) return undefined
    const state = run.qq ?? carried(projectId, run)
    return state?.taskId === consent(projectId, builderId) ? state : undefined
  },
  save(projectId, builderId, state) {
    if (builderId === ORCH) setOrchestratorQQ(projectId, { ...state, taskId: consent(projectId, builderId) })
    else updateExternalRun(projectId, builderId, { qq: state })
  },
  builder: builderOf,
  settingsCap: () => qqRoundsOf(getState().settings.qqRounds),
  async reviewer(projectId, builder, profile, ctx) {
    // A project on a model of its own reviews on it (qqReviewer.ts): the label says which.
    const own = sideSessionProvider(findProject(projectId), builder.account || '')
    if (own) {
      const view = providerViews().find((v) => v.id === own.id)
      return { model: own.model || view?.models[0] || '', account: own.id, label: view?.name ?? 'your own model' }
    }
    // The owner's own choice for this kind of review: that one, or a plain reason (a card, never a swap).
    const pick = builder.reviewKind === 'visual' ? builder.reviews?.visual : builder.reviews?.codeReviewer
    if (pick) return { ...(await qqReviewerRouter.picked(pick, identityOf(builder, projectId, builderIdOf(builder)), builder.effort === 'low' || builder.effort === 'medium' ? builder.effort : 'high')), picked: true }
    // Claude, freely inside the bundle. OpenAI only where the owner already put this work (their project's
    // OpenAI account, or the builder's own) or said Yes on this review's card; credits that account holds count there (QQ-07).
    const p = findProject(projectId)
    const grant = ctx ? outsideGrants.get(projectId, ctx.builderId, ctx.sub) : undefined
    const outside: QQOutside = { accounts: new Set([builder.account, p.workerAccount, p.chatAccount].filter((x): x is string => !!x)), ...(grant?.answer === 'yes' ? { yes: true, credits: grant.credits } : {}) }
    // An agent's ask for an OpenAI reviewer is never the owner's Yes: it gets him one card (until he answers it), never a
    // silent switch to Claude; his No lets Claude check it.
    const route = await qqReviewerRouter.choose(builder.recommendation, profile !== 'code', builder.effort === 'low' || builder.effort === 'medium' ? builder.effort : 'high', outside, !!ctx && grant?.answer !== 'no')
    const open = ctx ? outsideGrants.forget(projectId, ctx.builderId, ctx.sub) : undefined
    if (open) void settleAttention((r) => r.key === open.card, 'Claude has room again, so OpenAI is not needed for this check.')
    return route
  },
  // The owner is asked once per review, in plain words; the review waits meanwhile (qqLoopCore.ts select()).
  outsideOffer(projectId, builderId, sub, offer) {
    if (outsideGrants.open(projectId, builderId, sub, offer.credits)) {
      const card = qqOutsideCard(offer)
      const thread = builderId === ORCH ? `${QQ_LABEL} review` : runOf(projectId, builderId)?.task
      raiseAttention({
        source: 'qqloop',
        key: outsideGrants.cardKey(projectId, builderId, sub),
        projectId,
        agentId: builderId,
        ...(thread ? { thread } : {}),
        original: { question: card.question, reason: card.reason, impact: card.impact, options: card.options },
        choicesOnly: true,
        recommended: card.recommended,
        recommendedWhy: card.why
      })
    }
    return outsideGrants.get(projectId, builderId, sub)?.answer === 'no' ? 'declined' : 'asked'
  },
  reviewerFailed(spec, why) {
    return !!spec.engine && !!spec.account && qqReviewerRouter.failed({ ...spec, engine: spec.engine, account: spec.account }, why)
  },
  open(o) {
    if (testReviewer) return testReviewer()
    const project = findProject(o.projectId)
    const account = o.spec.account || (o.builderId !== ORCH && runOf(o.projectId, o.builderId)?.account) || accountOf(project)
    return openReviewer({ project, builderId: o.builderId, account, spec: o.spec, system: o.system, cwd: o.cwd, ...(o.visual ? { visual: true } : {}) })
  },
  pictureExists: (file) => {
    try { return statSync(file).isFile() } catch { return false }
  },
  // The packet, then the owner's KPI sheets made from it (qqVisualSheet.ts); a sheet that can't be made holds nothing up.
  packet: async (o) => {
    const project = findProject(o.projectId)
    const run = o.builder.builderRun ? runOf(o.projectId, o.builder.builderRun) : undefined
    const own = await qqOwnSteps(project, run, o.builder)
    // Its run is over (a resumed run clears endedAt): saves since then are other helpers' (Evani.Dev, 9 Nov).
    const endedAt = run?.endedAt
    // The files other helpers edited while it ran: their saves are never its change (11 Dec 2026, qqOwnChangesCore.ts).
    const others = run ? othersEdited(getActivity(o.projectId).runs, run) : []
    const got = await collectPacket({ project, ...(own ? { own } : {}), ...(endedAt ? { endedAt } : {}), ...(others.length ? { others } : {}), builderId: o.builderId, request: o.request, submission: o.submission, builder: o.builder, ...(o.shared ? { shared: true } : {}), ...(o.expected?.length ? { expected: o.expected } : {}) })
    if (!got.ok) return got
    const dir = path.dirname(got.packet.views[0].parts[0].file)
    const sheets = await makeSheets(got.packet, dir, (line) => log(`${o.projectId}/${o.builderId}: ${line}`)).catch(() => [] as string[])
    return sheets.length ? { ok: true, packet: { ...got.packet, sheets } } : got
  },
  recapture: (o) => recaptureView({ ...o, project: findProject(o.projectId) }),
  backupCapture: (o) => backupPictures({ ...o, project: findProject(o.projectId) }),
  toCard: raiseReviewCard,
  toHelp: askOrchestratorForPictures,
  toReviewerHelp: askOrchestratorForReviewer,
  waitCard,
  // The chosen reviewer can't do this review: the one that stands in, by itself (OWN-10).
  standIn: (projectId, _builderId, o) => standInFor(o.kind, o.pick, identityOf(o.builder, projectId, builderIdOf(o.builder)), { ...(o.from ? { from: o.from } : {}), tried: o.tried, auto: true, accounts: projectAccounts(projectId, o.builder) }),
  standInNotice: (projectId, builderId, o) => standInNotice(projectId, builderId, o),
  // QQ-20: it went back to its best version by itself; the same plain notice, nothing to answer.
  notice: (projectId, builderId, text) => standInNotice(projectId, builderId, { text }),
  collect: (o) =>
    collectInputs({ project: findProject(o.projectId), builderId: o.builderId, request: o.request, submission: o.submission, builder: o.builder, checks: checksOf(o.builderId, o.builder.files, o.projectId), ...(o.part ? { part: o.part } : {}) }),
  // A big review's parts are packed by size (qqBatch.ts): lines are counted only for a file too big for one part.
  size(file) {
    try {
      const st = statSync(file)
      if (!st.isFile()) return undefined
      if (st.size <= QQ_PART_BYTES || st.size > 64 * 1024 * 1024) return { bytes: st.size, lines: Math.max(1, Math.round(st.size / 40)) }
      const text = readFileSync(file, 'utf8')
      let lines = 1
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++
      return { bytes: st.size, lines }
    } catch {
      return undefined
    }
  },
  runState,
  // Restart & update is pausing every session: a reviewer mid-turn stops at its next step by itself.
  updatePending: (projectId) => pauseGate.toolsBlocked(projectId),
  // "Wait until finished": running rounds finish, no new one starts (pauseGateCore.ts level 'starts').
  startBlocked: (projectId) => !!pauseGate.blocked('reviewer', projectId),
  toUser(projectId, builderId, issues, asker) {
    const sub = lastSub(projectId, builderId) // saved just before (the controller's end)
    const thread = builderId === ORCH ? `${QQ_LABEL} review` : runOf(projectId, asker ?? builderId)?.task
    for (const i of issues) {
      const card = qqUserCard(i)
      // The full finding (and, for Visual review, the round's pictures) behind the short card: its "See" button opens it.
      let detail: ReturnType<typeof qqReviewDetail> | undefined
      // Every card of this round shares its key, so a decision made in one card's dialog shows in the others (QQ-19).
      try { detail = qqReviewDetail({ kind: i.visual ? 'visual' : 'code', title: i.visual ? 'QQloop visual review: a change to what you saw' : 'QQloop code review: a change to what you saw', issues, lead: i, state: reviewStateOf(projectId, builderId), reviewKey: JSON.stringify([projectId, builderId, sub, asker ?? '']) }) } catch { detail = undefined }
      raiseAttention({
        source: 'qqloop',
        key: askKey(projectId, builderId, sub, i.id, asker),
        projectId,
        agentId: builderId,
        ...(thread ? { thread } : {}),
        original: { question: card.question, reason: card.reason, impact: card.impact, options: card.options, ...(detail?.findings.length ? { context: qqDetailText(detail) } : {}) },
        ...(detail ? { reviewDetail: detail } : {}),
        choicesOnly: true,
        recommended: card.recommended,
        recommendedWhy: card.why
      })
    }
  },
  toSteps(projectId, _builderId, issues) {
    // A re-check (or a review run again) often finds what an earlier round already listed: once only.
    let listed: ReturnType<typeof getNextStepsView> | undefined
    try { listed = getNextStepsView(projectId) } catch { listed = undefined }
    // Dismissed and sent steps in the archive (N1) count as listed too; no archive: just the list.
    let archived: string[] = []
    try { archived = archivedTitles(projectId, ['dismissed', 'sent']) } catch { archived = [] }
    for (const step of unlistedSteps(listed, issues.map(qqNextStep), archived)) addStep(projectId, step)
  },
  notes: qqNotesOf,
  // Visual review's steps go to the helper's own chat (reviewRoundsCore.ts; its transcript reads them back).
  record(projectId, runId, rec) {
    if (runId !== ORCH) void appendReviewRecord(projectId, runId, rec)
  },
  // The builder's slowest steps this round, from the work habits hook (a builder is its worker run's agent id).
  timing: (_projectId, builderId) => roundTiming(builderId),
  now: () => Date.now(),
  log
}
const ctl = createQQController(qqDeps)
setQQController(ctl)

const builderIdOf = (b: QQBuilder): string => b.builderRun ?? ORCH
const sharedReviews = (projectId: string, record: { confirmation: { qq?: { id: string; task: QQTask } } }) => {
  const reviews = reviewsOfRecord(projectId, record)
  return reviews ? { reviews } : {}
}

// ---- The owner's cards from QQ review: Visual review stopped, or the reviewer they chose can't run ----
// Its own source, which "I'm away" never answers (src/shared/away.ts): moving a review to another maker takes the owner.

// Which card is which is saved in its key (qqReviewCardCore.ts): the job, its review round, the reviewer and the reason.
// A card the owner dismissed (or answered) isn't raised again for that same failure, after a restart or a refresh too;
// a new round, a different reason or another reviewer brings a new one, and it replaces the job's older open one.
const cardKeyOf = qqReviewCardKeyOf

// The reviewer that stands in for a chosen one that can't run (OWN-10), and the one a card offers: one computation
// (qqStandInPick: the same model on another account first, then another Claude one), only with real room (its plan's
// allowance, its model's limits under the bundle's move line: qqReviewerRouter.standInRoom). `auto`: Evani.App switches by itself, so
// OpenAI only where the owner's Yes already exists (his own pick was OpenAI, or the project already runs on that OpenAI
// account: SAFE-14); on a card his click is the Yes.
function standInFor(kind: QQReviewKind, pick: QQReviewerPick, b: QQBuilderIdentity, o: { from?: QQReviewerPick; tried?: readonly string[]; auto: boolean; accounts?: ReadonlySet<string> }): (QQReviewerPick & { label: string }) | undefined {
  const entries = qqPickerEntries(qqChoicesFrom({ claude: accountCandidates, openai: listProviderAccounts }), b, kind)
    .filter((e) => !e.blocked && !samePick(e, pick) && qqReviewerRouter.standInRoom(e, b))
    .map((e) => ({ engine: e.engine, account: e.account, model: e.model, label: `${e.modelName} on ${e.accountLabel}` }))
  const ownYes = (o.from ?? pick).engine === 'codex'
  return qqStandInPick(entries, { pick, ...(o.from ? { from: o.from } : {}), tried: o.tried ?? [], outside: (e) => !o.auto || ownYes || !!o.accounts?.has(e.account) })
}
const alternativeFor = (kind: QQReviewKind, pick: QQReviewerPick, b: QQBuilderIdentity) => standInFor(kind, pick, b, { auto: false })
// The OpenAI accounts this project's work already runs on (the builder's own, the project's): the owner's Yes for them.
function projectAccounts(projectId: string, builder?: QQBuilder): Set<string> {
  let p: { workerAccount?: string; chatAccount?: string } = {}
  try { p = findProject(projectId) } catch { p = {} }
  return new Set([builder?.account, p.workerAccount, p.chatAccount].filter((x): x is string => !!x))
}

// The thread a review's card (and now its notice) belongs to, and the run whose thread opens from it.
// Its name on the card's head line: the helper holding the work by its own name, else the request's own words, one
// clean line cut at a whole word (a reply quote at its start is never shown raw: src/shared/cardThreadLabel.ts).
function reviewThread(projectId: string, builderId: string): { thread?: string; threadId?: string } {
  const parent = parentRecord(projectId, builderId)
  const workerId = parent ? promptStagesRuntime()?.autoOwner(parent.request) : builderId
  const named = workerId && workerId !== ORCH ? runOf(projectId, workerId)?.task : undefined
  const raw = builderId === ORCH ? 'QQloop' : parent ? named || parent.request.text : runOf(projectId, builderId)?.task
  const thread = raw ? cardThreadLabel(raw, 80) : undefined
  return { ...(thread ? { thread } : {}), ...(workerId && workerId !== ORCH ? { threadId: workerId } : {}) }
}

// The stand-in's review finished (OWN-10): one plain notice where the card would have been, with no buttons and nothing
// to answer. A long thread name is shortened with "…"; the whole notice and name are its tooltip.
function standInNotice(projectId: string, builderId: string, o: { text: string }): void {
  const { thread, threadId } = reviewThread(projectId, builderId)
  const label = thread ? qqShortLabel(thread) : undefined
  log(`${projectId}/${builderId}: ${o.text}`)
  try { postNotice(projectId, o.text, 'info', thread ? `${o.text}\nThread: ${thread}` : o.text, label ? { source: { label, ...(threadId ? { threadId } : {}) } } : undefined) }
  catch (e) { log(`${projectId}/${builderId}: its reviewer-switch notice couldn't be shown: ${(e as Error).message}`) }
}

// Cards "the chosen reviewer can't do it" still open (one was open when this rule landed, 14 Nov 2026), settled by the
// rule (OWN-10): when another reviewer has allowance left, the review switches to it and runs again, the card closes, and
// the notice comes once it has finished. Only this card kind; a review running now is left to its own run.
function switchOpenReviewerCards(): void {
  let switches: QQCardSwitch<QQReviewerPick & { label: string }>[] = []
  const workerOf = (projectId: string, builderId: string) => {
    const parent = parentRecord(projectId, builderId)
    return { parent, workerId: parent ? promptStagesRuntime()?.autoOwner(parent.request) : builderId }
  }
  try {
    switches = qqReviewerCardsToSwitch(askRequests(), {
      busy: (projectId, builderId) => { const { parent } = workerOf(projectId, builderId); return ctl.reviewing(projectId, builderId) || (!!parent && !!promptStageReviewRunning(parent.request)) },
      state: reviewStateOf,
      final: qqFinal,
      standIn: (projectId, builderId, kind, pick) => {
        const { workerId } = workerOf(projectId, builderId)
        const b = workerId && runOf(projectId, workerId) ? builderOf(projectId, workerId) : undefined
        return standInFor(kind, pick, b && workerId ? identityOf(b, projectId, workerId) : {}, { auto: true, accounts: projectAccounts(projectId, b) })
      }
    })
  } catch (e) { log(`open reviewer cards couldn't be looked at: ${(e as Error).message}`); return }
  for (const s of switches) {
    const { projectId, builderId, next } = s
    try {
      const standIn = qqNewStandIn({ kind: s.kind, failed: s.pick, failedLabel: s.pick.model, next, why: s.why, now: Date.now() })
      changeReviewState(projectId, builderId, (x) => ({ ...x, standIn }))
      void settleAttention((x) => x.id === s.cardId, `Evani.App switched this review to ${next.label} by itself, so it carries on; you'll get a note once it has finished.`)
      log(`${projectId}/${builderId}: its open "couldn't do the review" card was settled by the rule (OWN-10): ${next.label} stands in`)
      if (parentRecord(projectId, builderId)) auto.retry(projectId, builderId)
      else void tellBuilder(projectId, builderId, qqStandInCallAgainText(standIn, QQ_TOOL)).catch(() => {})
    } catch (e) {
      log(`${projectId}/${builderId}: its open reviewer card couldn't be switched: ${(e as Error).message}`)
    }
  }
}

// The open "every Claude account is full" card of each waiting review (QQ-07), closed once it carries on by itself.
const fullCards = new Map<string, string>()
function waitCard(projectId: string, builderId: string, card: QQReviewerCard | undefined): void {
  const id = `${projectId}\n${builderId}`
  if (card) {
    const key = raiseReviewCard(projectId, builderId, card)
    if (key) fullCards.set(id, key)
    return
  }
  const key = fullCards.get(id)
  if (!key) return
  fullCards.delete(id)
  void settleAttention((r) => r.key === key && r.state === 'pending', 'One of your Claude accounts has room again, so the review carries on by itself.')
}

// `again`: thread_fix_state bringing back a looked-worse card that is no longer open while its review still waits on it
// (repairWorseStop): raised afresh even though this very card was closed before. Nothing else passes it.
function raiseReviewCard(projectId: string, builderId: string, card: QQReviewerCard, o: { again?: boolean } = {}): string | undefined {
  const parent = parentRecord(projectId, builderId)
  // A request's review belongs to the finished task that owns it (its alternative must differ from that one too).
  const workerId = parent ? promptStagesRuntime()?.autoOwner(parent.request) : builderId
  // No "couldn't take pictures" card while nobody holds the work (qqFixRouteCore.ts qqCardRaised): its Try again would
  // reach only a helper that handed over.
  if (!qqCardRaised(card.type, builderId === ORCH ? builderId : sendTarget(projectId, builderId), card.type === 'no-pictures' ? card.helped : 0)) {
    log(`${projectId}/${builderId}: its ${card.type} card was not raised: the helper handed its work on and no run that holds it now is known`)
    return
  }
  const { thread } = reviewThread(projectId, builderId)
  const b = card.type === 'reviewer-down' && workerId && runOf(projectId, workerId) ? identityOf(builderOf(projectId, workerId), projectId, workerId) : {}
  const alt = card.type === 'reviewer-down' ? alternativeFor(card.kind, card.pick, b) : undefined
  const words: QQOwnerCardWords = qqOwnerCard(card, alt ? { label: alt.label } : undefined)
  const sub = lastSub(projectId, builderId)
  const why = card.type === 'rounds' ? card.problem : card.why
  const ident = qqReviewCardIdent({ projectId, builderId, type: card.type, sub, why, ...(card.type === 'reviewer-down' ? { kind: card.kind, pick: card.pick, ...(card.missed?.length ? { missed: card.missed } : {}) } : {}) })
  const shape: QQReviewCardKey & { ident: string } = { projectId, builderId, type: card.type, sub, ident, ...(card.type === 'reviewer-down' ? { kind: card.kind, pick: card.pick, ...(alt ? { alt: { engine: alt.engine, account: alt.account, model: alt.model } } : {}) } : {}) }
  // Visual review's stop cards: the full findings and pictures behind them, opened by the card's button (qqReviewDetail.ts).
  const detail = card.type === 'rounds' || card.type === 'worse'
    ? qqReviewDetail({ kind: 'visual', title: card.type === 'rounds' ? 'QQloop visual review: what it still sees' : 'QQloop visual review: the last fix looked worse', issues: card.issues, state: reviewStateOf(projectId, builderId) })
    : undefined
  const context = [words.details, detail && detail.findings.length ? qqDetailText(detail) : ''].filter(Boolean).join('\n\n') || undefined
  const plan = qqReviewCardPlan(askRequests(), shape)
  if (plan.skip && !o.again) { log(`${projectId}/${builderId}: its ${card.type} card for round ${sub} was dismissed or answered already; not raised again`); return }
  const key = plan.skip ? qqReviewCardKey({ ...shape, ident: `${ident}:again:${Date.now()}` }) : plan.key
  if (!plan.skip && plan.replaces.length) void settleAttention((r) => plan.replaces.includes(r.id), 'A newer card for this review replaced this one.')
  raiseAttention({
    source: 'qqreview',
    key,
    projectId,
    agentId: builderId,
    ...(thread ? { thread } : {}),
    // `context` is the card's closed Details section (e.g. each view the reviewer didn't look at, named whole).
    original: { question: words.question, reason: words.reason, impact: words.impact, options: words.options, ...(words.optionDescriptions ? { optionDescriptions: words.optionDescriptions } : {}), ...(context ? { context } : {}) },
    ...(detail ? { reviewDetail: detail } : {}),
    choicesOnly: true,
    recommended: words.recommended,
    recommendedWhy: words.why
  })
  return key
}

// ---- No usable pictures: the orchestrator is asked for help, never the owner first (QQ-15) ----
// The owner's rule of 10 Nov 2026 (his words are in the Bible). The notice goes into
// the orchestrator's chat as Evani.App's own (never "you wrote"), with what failed, the work, who holds it and the capture
// method tried (src/shared/qqCaptureHelp.ts); it fixes it with a fresh helper and the review runs again by itself. Once
// per review, try and project: a restart or a second path never sends the same one twice. The owner's card comes only
// after QQ_CAPTURE_HELP_TRIES of these (qqVisual.ts qqVisualNoPacket).
const helpSent = new Set<string>()
function askOrchestratorForPictures(projectId: string, builderId: string, help: QQCaptureHelp): void {
  const parent = parentRecord(projectId, builderId)
  const holder = builderId === ORCH ? undefined : sendTarget(projectId, builderId, true)
  const run = holder ? runOf(projectId, holder) : undefined
  const work = parent ? parent.request.text : builderId === ORCH ? 'the orchestrator’s own work' : runOf(projectId, builderId)?.task ?? builderId
  const job = parent ? `request ${parent.request.submissionId}` : run?.start?.taskId
  const key = `${projectId}
${builderId}
${lastSub(projectId, builderId)}
${help.n}`
  if (helpSent.has(key)) return
  if (helpSent.size > 2000) helpSent.clear()
  helpSent.add(key)
  const text = qqCaptureHelpText(help, { work, ...(holder ? { holder } : {}), ...(run?.endedAt ? { ended: true } : {}), ...(job ? { job } : {}) })
  log(`${projectId}/${builderId}: no usable pictures; asked the orchestrator for help (${help.n} of ${help.of}): ${help.why.slice(0, 200)}`)
  try { queue.send(projectId, text, [], 'queue', { as: { auto: true } }) }
  catch (e) { log(`${projectId}/${builderId}: the orchestrator couldn't be asked about the pictures: ${(e as Error).message}`) }
}

// ---- The chosen reviewer failed to run: the orchestrator is asked, never the owner first (QQ-16) ----
// The owner's rule of 11 Nov 2026 (his words are in the Bible). After Evani.App's own retries of the same reviewer
// (qqLoopCore.ts retryRun), the notice goes into the orchestrator's chat as Evani.App's own, with what failed, the work,
// the reviewer and who holds the work (src/shared/qqReviewerRetry.ts). Once per review, try and project. The owner's card
// comes only after QQ_REVIEWER_HELP_TRIES of these (qqLoopCore.ts skip).
const reviewerHelpSent = new Set<string>()
function askOrchestratorForReviewer(projectId: string, builderId: string, help: QQReviewerHelp): void {
  const parent = parentRecord(projectId, builderId)
  const holder = builderId === ORCH ? undefined : sendTarget(projectId, builderId)
  const run = holder ? runOf(projectId, holder) : undefined
  const work = parent ? parent.request.text : builderId === ORCH ? 'the orchestrator’s own work' : runOf(projectId, builderId)?.task ?? builderId
  const job = parent ? `request ${parent.request.submissionId}` : run?.start?.taskId
  const key = `${projectId}\n${builderId}\n${lastSub(projectId, builderId)}\n${help.kind}\n${help.n}`
  if (reviewerHelpSent.has(key)) return
  if (reviewerHelpSent.size > 2000) reviewerHelpSent.clear()
  reviewerHelpSent.add(key)
  const text = qqReviewerHelpText(help, { work, ...(holder ? { holder } : {}), ...(run?.endedAt ? { ended: true } : {}), ...(job ? { job } : {}), ...(parent ? { shared: true } : {}) })
  log(`${projectId}/${builderId}: the chosen reviewer couldn't run; asked the orchestrator (${help.n} of ${help.of}): ${help.why.slice(0, 200)}`)
  try { queue.send(projectId, text, [], 'queue', { as: { auto: true } }) }
  catch (e) { log(`${projectId}/${builderId}: the orchestrator couldn't be asked about the reviewer: ${(e as Error).message}`) }
}

// What the review's saved state is now, for a card's answer; and moved on when it says so.
function reviewStateOf(projectId: string, builderId: string): QQState | undefined {
  const parent = parentRecord(projectId, builderId)
  return parent ? parent.qq?.state : builderId === ORCH ? getActivity(projectId).orchestratorQQ : runOf(projectId, builderId)?.qq
}
function changeReviewState(projectId: string, builderId: string, change: (s: QQState) => QQState): void {
  const parent = parentRecord(projectId, builderId)
  const runtime = promptStagesRuntime()
  if (parent && runtime) { runtime.updateReviewState(parent.request, change); return }
  const s = reviewStateOf(projectId, builderId)
  if (s) qqDeps.save(projectId, builderId, change(s))
}
// Tell the task that does the fixing. A request's: the finished task that can make its fixes, never a
// read-only scorer or reviewer filed under the same job (qqFixRouteCore.ts).
// Never a helper that handed its work on: the run that holds it now (qqFixRouteCore.ts qqReviewTarget).
async function tellBuilder(projectId: string, builderId: string, text: string, pictures = false): Promise<void> {
  const owner = builderId === ORCH ? builderId : sendTarget(projectId, builderId, pictures)
  if (owner) await queue.sendToThread(projectId, owner, text, 'queue')
  else log(`${projectId}/${builderId}: nothing sent: the helper handed its work on and no run that holds it now is known`)
}
function sendTarget(projectId: string, builderId: string, pictures = false): string | undefined {
  const parent = parentRecord(projectId, builderId)
  const runtime = promptStagesRuntime()
  if (parent && !runtime) return undefined
  if (parent && pictures) return runtime!.fixTargets(parent.request, [])[0]?.to
  return qqReviewTarget({ builderId, request: !!parent, requestOwner: parent ? runtime!.fixOwner(parent.request) : undefined, runs: (getActivity(projectId).runs ?? []).map(fixRunOf) })
}
// Run the review again now: a request's by its own Retry; a lone worker's by asking it to call again.
function retryReview(projectId: string, builderId: string): void {
  if (parentRecord(projectId, builderId)) { auto.retry(projectId, builderId); return }
  void queue.sendToThread(projectId, builderId, `The owner asked for the review to run again. Call ${QQ_TOOL} again.`, 'queue').catch(() => {})
}

// ---- "Keep this version" on the looked-worse card ----

// The review's saved state when it is stopped because its last fix looked worse; else undefined.
function worseStopOf(projectId: string, builderId: string): QQState | undefined {
  const s = reviewStateOf(projectId, builderId)
  return s && s.stage === 'capped' && s.visual?.stop === 'worse' ? s : undefined
}

// The owner's "Keep this version" for the looked-worse stop of round `sub`, kept on the review (qqKeptVersion). Only
// while that very stop is what the review waits on: a late answer to an older round's card changes nothing. True when
// it did.
function keepVersion(projectId: string, builderId: string, sub: number, how: string): boolean {
  const s = worseStopOf(projectId, builderId)
  const last = s?.subs.at(-1)?.n ?? 0
  if (!s || last !== sub) { log(`${projectId}/${builderId}: "Keep this version" (${how}) had no looked-worse stop of round ${sub} to release (${s ? `its stop is round ${last}` : reviewStateOf(projectId, builderId)?.stage ?? 'no review'})`); return false }
  changeReviewState(projectId, builderId, (x) => qqKeptVersion(x, { now: Date.now() }))
  const after = reviewStateOf(projectId, builderId)
  log(`${projectId}/${builderId}: the owner kept this version (${how}); the review carries on from it (${after?.stage ?? 'unknown'}, ${after?.full ?? 0} of ${after?.cap ?? 0} rounds used)`)
  return true
}

// A looked-worse stop whose card the owner already answered "Keep this version" (answered before 19 Nov 2026, when the
// answer didn't reach the review): released from that saved answer, as his click would have. Looked at on each
// request_review, before Evani.App's own review, once after start, and by thread_fix_state. Null: not stopped so.
function releaseKept(projectId: string, builderId: string, how: string): ReturnType<typeof qqWorseCardStand> | null {
  const s = worseStopOf(projectId, builderId)
  if (!s) return null
  const sub = s.subs.at(-1)?.n ?? 0
  const stand = qqWorseCardStand(askRequests(), { projectId, builderId, sub })
  if (stand.stand === 'keep' && !keepVersion(projectId, builderId, sub, `from its card's saved answer, ${how}`)) return null
  return stand
}

// Where the review of a builder's call is saved: a request's under its prompt, a lone helper's under its own id.
function reviewKeyOf(projectId: string, builderId: string): string {
  const origin = builderId === ORCH ? undefined : promptStagesRuntime()?.origin(projectId, builderId)
  return origin ? promptKey(origin) : builderId
}

// Before a review of a stopped-as-worse job is asked for: an answered Keep releases it; with no open card for it, the
// refusal says so (QQ_WORSE_CARD_GONE_TEXT) instead of "the owner has not yet answered". Null: carry on as usual.
function worseStopRefusal(projectId: string, builderId: string, how: string): string | null {
  const key = reviewKeyOf(projectId, builderId)
  const stand = releaseKept(projectId, key, how)
  if (!stand || stand.stand === 'keep' || stand.stand === 'pending') return null
  return qqWaitsOnWorseCard(reviewStateOf(projectId, key)) ? QQ_WORSE_CARD_GONE_TEXT : null
}

// thread_fix_state (threadRepair.ts): a thread's review stopped because its last fix looked worse. Its card answered
// "Keep this version": released from that answer and the helper told. No card open for it any more: the card is shown to
// the owner again (raiseReviewCard again); his answer decides, as always. Never a choice of its own: only the owner's
// saved answer or his new one moves it. One plain line per review it looked at; empty when none was stopped so.
export function repairWorseStop(projectId: string, threadIds: readonly string[]): { repaired: boolean; lines: string[] } {
  const keys = [...new Set(threadIds.map((id) => reviewKeyOf(projectId, id)))]
  const lines: string[] = []
  let repaired = false
  for (const key of keys) {
    const s = worseStopOf(projectId, key)
    if (!s) continue
    const stand = releaseKept(projectId, key, 'asked by thread_fix_state')
    if (!stand) continue
    if (stand.stand === 'keep') {
      repaired = true
      lines.push('its QQloop visual review was held on its "go back or keep this version?" card, which the owner had already answered "Keep this version": released, so its next request_review reviews the kept version')
      void tellBuilder(projectId, key, qqKeptText(reviewStateOf(projectId, key) ?? s)).catch((e) => log(`${projectId}/${key}: the helper couldn't be told: ${(e as Error).message}`))
      continue
    }
    if (stand.stand === 'pending') { lines.push('its QQloop visual review waits on the owner\'s open "go back or keep this version?" card; left as it is'); continue }
    const sub = s.subs.at(-1)?.n ?? 0
    const old = askRequests().find((r) => { const k = qqReviewCardKeyOf(r.key); return k?.type === 'worse' && k.projectId === projectId && k.builderId === key && k.sub === sub })
    const why = old?.original?.question?.replace(/^The last fix looked worse than the one before:\s*/, '').replace(/\.?\s*Go back, or keep this version\?$/, '').trim() || s.subs.at(-1)?.why?.split('\n')[0] || 'the reviewer said a view looks worse than last round'
    const raised = raiseReviewCard(projectId, key, { type: 'worse', why: why.slice(0, 300), ...(s.visual?.build ? { build: s.visual.build } : {}), issues: s.open }, { again: true })
    if (raised) { repaired = true; lines.push('its QQloop visual review was held on a "go back or keep this version?" card that is no longer open: shown to the owner again; his answer releases it') }
    else lines.push('its QQloop visual review is held on a "go back or keep this version?" card that is no longer open, and the card couldn\'t be shown again')
  }
  return { repaired, lines }
}

// thread_fix_state (threadRepair.ts): the shared review of the request the thread's latest worker belongs to, read again
// against the project as it is now (promptStageReviewCore.ts sharedReviewCheck): a leftover in-progress mark taken off,
// Evani.App's own spent start tries dropped when it could start now, and what that worker's next request_review would do.
// Never a pass, a skip or a round. Empty when the thread's worker has no request with stages.
export function checkSharedReview(projectId: string, threadIds: readonly string[]): { repaired: boolean; lines: string[] } {
  const head = threadIds[0]
  const runtime = promptStagesRuntime()
  const origin = head && head !== ORCH ? runtime?.origin(projectId, head) : undefined
  if (!runtime || !origin) return { repaired: false, lines: [] }
  return sharedReviewCheck(runtime.stages, origin, head, {
    view: (r) => runtime.view(r),
    reviewAs: (r, id) => runtime.reviewAs(r, id),
    checkOf: (p, id) => runtime.checkOf(p, id),
    clearAuto: (r) => {
      if (!runtime.autoState(r)) return false
      runtime.setAutoState(r, undefined)
      return true
    },
    now: Date.now
  })
}

onAttentionAnswer('qqreview', async (r: AskRequest) => {
  const k = cardKeyOf(r.key)
  if (!k || r.state !== 'answered') return 'app'
  const picked = pickedIndex(r)
  const { projectId, builderId } = k
  const state = reviewStateOf(projectId, builderId)
  try {
    switch (qqCardAction(k.type, picked ?? -1, { options: r.original.options?.length ?? 1, hasOther: !!k.alt })) {
      case 'leave':
        return 'app'
      case 'use-other':
        // The owner's click on a card that names the reviewer: their new Yes, for this task's review only.
        useReviewer(projectId, builderId, k.kind ?? 'visual', k.alt!)
        retryReview(projectId, builderId)
        return 'thread'
      case 'retry':
        retryReview(projectId, builderId)
        return 'thread'
      case 'take-pictures': {
        // The owner's Try again starts the whole ladder afresh (QQ-15): the helper's asks, then the orchestrator's tries.
        changeReviewState(projectId, builderId, (s) => ({ ...s, stage: 'fixing', visual: { ...(s.visual ?? { views: [] }), noPacket: 0, stop: undefined, autoRetakes: 0, help: undefined, refusedSig: undefined, refusedAt: undefined } }))
        await tellBuilder(projectId, builderId, qqVisualRetakeText(state), true)
        // Nobody running holds the work: the orchestrator takes it from here, as its first try.
        const holder = builderId === ORCH ? builderId : sendTarget(projectId, builderId, true)
        const refused = state?.visual?.refused
        if (builderId !== ORCH && (!holder || runOf(projectId, holder)?.endedAt) && refused) askOrchestratorForPictures(projectId, builderId, { n: 1, of: QQ_CAPTURE_HELP_TRIES, why: `${refused.why} (the owner pressed Try again)`, asked: 0, ...(refused.detail ? { detail: refused.detail } : {}), ...(refused.retake?.length ? { retake: refused.retake } : {}) })
        return 'thread'
      }
      case 'undo':
        // Back to the earlier version: the helper does the undo, and it counts on a round of its own.
        if (!state) return 'app'
        changeReviewState(projectId, builderId, (s) => ({ ...s, stage: 'fixing', cap: Math.max(s.cap, Math.min(10, s.full + 1)), visual: { ...(s.visual ?? { views: [], noPacket: 0 }), stop: undefined } }))
        await tellBuilder(projectId, builderId, qqUndoText(state.visual?.lastBuild))
        return 'thread'
      case 'one-more-round':
        if (!state) return 'app'
        setQQRounds(projectId, builderId, Math.min(10, state.full + 1))
        {
          const text = qqFixAgainText(state.open, state.visual?.brief, state.visual?.deadEnds)
          const parent = parentRecord(projectId, builderId)
          if (!parent) await tellBuilder(projectId, builderId, text)
          else {
            const targets = promptStagesRuntime()?.fixTargets(parent.request, state.open) ?? []
            if (!targets.length) {
              qqDeps.toSteps(projectId, builderId, state.open)
              return 'app'
            }
            for (const t of targets) {
              const others = targets.filter(x => t.to !== x.to)
              await queue.sendToThread(projectId, t.to, qqFixTextFor(text, t.ids, others), 'queue')
            }
          }
        }
        return 'thread'
      case 'accept-as-is':
        // The owner's own acceptance (QQ-04's exception): his click on the PC or his paired phone, never "I'm away", EVANI
        // AI, an agent or a timer. Anything else changes nothing and the work stays as it was (capped, not passed).
        if (!qqAcceptAsIsAllowed(r)) { log(`${projectId}/${builderId}: "Continue as is" refused: not the owner's own answer (${r.decidedBy ?? 'unknown'})`); return 'app' }
        return (await acceptAsIs(projectId, builderId, r.answeredOn === 'phone' ? 'phone' : 'card')) ? 'thread' : 'app'
      case 'keep':
        // Keep this version: what's open goes to Next steps (as before), and the owner's choice is kept on the review, so
        // it carries on from this version (qqKeptVersion). Before 19 Nov 2026 it stopped at the first part and the review
        // stayed stopped, every later request_review refused as "the owner has not yet answered" (Holy Hell).
        if (state?.open.length) qqDeps.toSteps(projectId, builderId, state.open)
        if (!keepVersion(projectId, builderId, k.sub, 'on its card')) return 'app'
        await tellBuilder(projectId, builderId, qqKeptText(reviewStateOf(projectId, builderId) ?? state!))
        return 'thread'
      default: // List the rest: what's open goes to Next steps.
        if (state?.open.length) qqDeps.toSteps(projectId, builderId, state.open)
        return 'app'
    }
  } catch {
    return 'app'
  }
})

// The owner's comment on a review card (CardComment, the window only: an agent can't send one) saying the job needs no
// Visual review: it's off for that job only. Its task loses Visual review, its saved review ends (never "passed"), the
// helper is told in its thread, and the card closes. True when it did; anything else stays a comment, as always.
export async function ownerCommentOnReviewCard(cardId: string, words: string): Promise<boolean> {
  const r = askRequests().find((x) => x.id === cardId)
  const k = r?.source === 'qqreview' && r.state === 'pending' ? cardKeyOf(r.key) : undefined
  // His typed answer to the round-limit card ("continue as is", "accept it as it is"): the same as his click on it.
  if (r && k && k.type === 'rounds' && ownerSaysContinueAsIs(words)) {
    if (!(await acceptAsIs(k.projectId, k.builderId, 'comment'))) return false
    void settleAttention((x) => x.id === r.id, 'You chose to continue as is: the helper finishes without another review, and what was still open is recorded on the task and in its report.')
    return true
  }
  if (!r || !k || (k.kind ?? 'visual') !== 'visual' || !ownerSaysNoVisualReview(words)) return false
  const { projectId, builderId } = k
  const parent = parentRecord(projectId, builderId)
  const taskId = parent ? parent.confirmation.qq?.id : consent(projectId, builderId)
  if (taskId) updateState(() => {
    const project = findProject(projectId)
    const task = project.qqTasks?.[taskId]
    if (task?.visual) project.qqTasks = { ...project.qqTasks, [taskId]: qqTaskWithoutVisual(task) }
  })
  // The saved review itself, written directly (a lone helper whose task is now off has no consent to read it under).
  const now = Date.now()
  const parentRun = parent ? undefined : runOf(projectId, builderId)
  if (parentRun?.qq) updateExternalRun(projectId, builderId, { qq: qqStateVisualOff(parentRun.qq, { now, words }) })
  else changeReviewState(projectId, builderId, (s) => qqStateVisualOff(s, { now, words }))
  log(`${projectId}/${builderId}: the owner turned QQloop visual review off for this job on its card`)
  void settleAttention((x) => x.id === r.id || (x.source === 'qqreview' && x.state === 'pending' && cardKeyOf(x.key)?.builderId === builderId && cardKeyOf(x.key)?.projectId === projectId), `You turned QQloop visual review off for this job. ${QQ_VISUAL_OFF_WHY.replace(/^The owner turned QQloop visual review off for this job on its card. /, '')}`)
  await tellBuilder(projectId, builderId, qqVisualOffText(words)).catch(() => {})
  return true
}

// "Continue as is" (src/shared/qqAcceptAsIs.ts): called only from the owner's own answer on the round-limit card or his
// own words in its Comment box. The saved review stays capped (never passed) with his acceptance and what was still open;
// the helper holding the work is told to finish without another round and to report it as accepted as is.
async function acceptAsIs(projectId: string, builderId: string, via: 'card' | 'phone' | 'comment'): Promise<boolean> {
  const state = reviewStateOf(projectId, builderId)
  if (!state || state.stage !== 'capped' || qqIsAcceptedAsIs(state)) { log(`${projectId}/${builderId}: "Continue as is" had nothing to accept (${state?.stage ?? 'no review'})`); return false }
  const next = qqStateAcceptedAsIs(state, { now: Date.now(), via })
  changeReviewState(projectId, builderId, () => next)
  log(`${projectId}/${builderId}: the owner chose "Continue as is" at the round limit (${via}); ${next.acceptedAsIs!.findings.length} finding(s) recorded as still open`)
  await tellBuilder(projectId, builderId, qqAcceptedAsIsText(next.acceptedAsIs!)).catch((e) => log(`${projectId}/${builderId}: the helper couldn't be told: ${(e as Error).message}`))
  return true
}

// "Use this one instead": the task's saved pick changes, so the next round uses it.
function useReviewer(projectId: string, builderId: string, kind: QQReviewKind, pick: QQReviewerPick): void {
  const parent = parentRecord(projectId, builderId)
  const taskId = parent ? parent.confirmation.qq?.id : consent(projectId, builderId)
  if (!taskId) return
  updateState(() => {
    const task = findProject(projectId).qqTasks?.[taskId]
    if (!task) return
    if (kind === 'visual') task.visual = { reviewer: pick }
    else task.codeReviewer = pick
  })
  log(`${projectId}/${builderId}: the owner chose another ${kind} reviewer on its card (${reviewerPickKey(pick)})`)
}

function lastSub(projectId: string, builderId: string): number {
  const parent = parentRecord(projectId, builderId)
  if (parent) return parent.qq?.state?.subs.at(-1)?.n ?? 0
  const s = builderId === ORCH ? getActivity(projectId).orchestratorQQ : runOf(projectId, builderId)?.qq
  return s?.subs[s.subs.length - 1]?.n ?? 0
}

// ---- The request_review tool ----

// One builder's call, from either server: its Threads row says it's waiting, the controller answers.
async function requestReview(
  projectId: string,
  builderId: string,
  args: unknown,
  o: { signal?: AbortSignal; progress?: (p: { elapsedMs: number; message: string }) => void } = {}
): Promise<ToolResult> {
  if (!builderId || builderId === ORCH) return { content: [{ type: 'text', text: 'Combined reviews must be requested by an attributed worker.' }] }
  // Its job is a later worker's now (handed over, or its worker switched): that one asks for the
  // review. Not "QQloop is off" (only a thread's latest worker has the prompt's stages), and no
  // second review started for the same work.
  const handed = qqHandedOver(getActivity(projectId).runs, builderId)
  if (handed) return { content: [{ type: 'text', text: qqHandedOverText(handed.to) }] }
  // Its row says what the review is doing now ("reviewing part 3 of 12"), and that it's still running
  // when the call returned before the review ended (QQ_CALL_LIMIT_MS).
  const row = (now: string) => { if (runState(projectId, builderId) === 'running') updateExternalRun(projectId, builderId, { now }) }
  const status = (phase: string) => row(`Waiting for its ${QQ_LABEL} review: ${phase}`)
  const settled = (text: string) => row(text.includes(QQ_STILL_RUNNING_MARK) ? `Its ${QQ_LABEL} review is still running; it asks for the result again` : `Got its ${QQ_LABEL} review back`)
  const runtime = promptStagesRuntime(), origin = runtime?.origin(projectId, builderId)
  if (runtime && origin) {
    const record = runtime.stages.get(origin)
    // The prompt's own consent decides (promptStagesCore.ts qqOn), not the calling worker's run-level task id.
    if (!record.confirmation.qq?.task.enabled || !runtime.stages.qqOn(origin)) return { content: [{ type: 'text', text: QQ_OFF_TEXT }] }
    // Its own combined review is still running and its last call returned "still running": this call
    // waits for that same review. Its delivery isn't recorded again (that would make the review stale).
    const running = promptStageReviewRunning(origin)
    if (running?.workerId === builderId && !running.waiting) {
      const r = await createPromptStageReviewer(runtime.stages, { ...qqDeps, toUser: qqDeps.toUser, toSteps: qqDeps.toSteps, stopped: (r) => runtime.jobStop(r) }).request(origin, builderId, false, { ...o, status })
      settled(r.text)
      return { content: [{ type: 'text', text: r.text }] }
    }
    if (record.qq?.pending) return { content: [{ type: 'text', text: 'A combined parent review is already in progress.' }] }
    runtime.setChecks((p, id, files) => checksOf(id, files, p))
    const request = qqRequestOf(args)
    if (!request.partial && runtime.view(origin)?.qq === 'accepted') return { content: [{ type: 'text', text: QQ_ACCEPTED_CLOSED_TEXT }] }
    if (!request.partial && runtime.view(origin)?.qq === 'passed') return { content: [{ type: 'text', text: 'The current combined parent result already passed QQ. No duplicate child review was started.' }] }
    // Stopped because its last fix looked worse: the owner's answered Keep releases it; no open card, the true reason
    // (after its delivery is recorded, as the review engine's own refusal was).
    const worse = worseStopRefusal(projectId, builderId, 'its helper asked for a review')
    const scopeFiles = [...(request.scope.files ?? []), ...(request.scope.captures ?? [])]
    try { runtime.delivery(projectId, builderId, request.summary, scopeFiles, true, !request.partial) }
    catch (e) {
      // A prompt whose tasks changed no file at all: not a failure to report as pending. Its shared
      // review ends as skipped by itself once every task has delivered its report (promptStagesCore.ts nothingToReview).
      const work = runtime.work(origin)
      if (!scopeFiles.length && !(runOf(projectId, builderId)?.files ?? []).length && !work.integration.artifacts.length && work.children.every((c) => !c.sources.length && !c.artifacts.length)) return { content: [{ type: 'text', text: PARENT_QQ_NOTHING_TEXT }] }
      return { content: [{ type: 'text', text: (e as Error).message }], isError: true }
    }
    if (worse) return { content: [{ type: 'text', text: worse }] }
    const reviewer = createPromptStageReviewer(runtime.stages, {
      ...qqDeps,
      packet: (o) => qqDeps.packet!({ ...o, request: qqWithCallCaptures(o.request, request.scope.captures) }),
      builder: (p, id) => ({ ...builderOf(p, id), defaultCap: record.confirmation.qq?.defaultCap, briefCap: record.confirmation.qq?.briefCap, ...sharedReviews(p, record) }),
      toUser: qqDeps.toUser,
      toSteps: qqDeps.toSteps,
      resolve: (r) => runtime.moved(r),
      stopped: (r) => runtime.jobStop(r)
    })
    const r = await reviewer.request(origin, builderId, request.partial, { ...o, status })
    settled(r.text)
    return { content: [{ type: 'text', text: r.text }] }
  }
  if (!consent(projectId, builderId)) return { content: [{ type: 'text', text: QQ_OFF_TEXT }] }
  const worse = worseStopRefusal(projectId, builderId, 'its helper asked for a review')
  if (worse) return { content: [{ type: 'text', text: worse }] }
  if (builderId !== ORCH) updateExternalRun(projectId, builderId, { now: `Waiting for its ${QQ_LABEL} review` })
  const r = await ctl.request(projectId, builderId, args, { ...(o.signal ? { signal: o.signal } : {}), ...(o.progress ? { progress: o.progress } : {}), ...(builderId !== ORCH ? { status } : {}) })
  // The wait for running work refused this round: the builder is paused, not finished (resumed after the restart).
  if (r.outcome?.kind === 'paused' && toolGate.isWaiting() && pauseGate.blocked('reviewer', projectId)) toolGate.noteRefused(projectId, builderId)
  // Its row stops saying it's waiting (its next step says what it's doing).
  if (builderId !== ORCH) settled(r.text)
  return { content: [{ type: 'text', text: r.text }] }
}

const handleTool: QQToolHandler = async (project, args, extra: any) => {
  const meta = (extra?._meta ?? {}) as Record<string, unknown>
  const toolUseId = typeof meta['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  const builderId = qqCaller(project.id, toolUseId, args)
  const token = meta.progressToken as string | number | undefined
  let n = 0
  const progress =
    token !== undefined && typeof extra?.sendNotification === 'function'
      ? (p: { elapsedMs: number; message: string }) => {
          n++
          Promise.resolve(extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: n, message: p.message } })).catch(() => {})
        }
      : undefined
  const call = requestReview(project.id, builderId, args, { ...(extra?.signal ? { signal: extra.signal } : {}), ...(progress ? { progress } : {}) })
  // Never a wait with no end (qqCallWatchCore.ts): past QQ_CALL_ANSWER_BY_MS the call is answered whatever holds it inside.
  return qqCallBackstop(call, QQ_CALL_ANSWER_BY_MS, () => answerLateCall(project.id, builderId))
}
setQQHandler(handleTool)

// A call that outlived every limit inside the review (the backstop above): a review still running for it keeps going with
// no call waiting (the builder's next call waits for it); none running, the call was lost and the builder asks again.
// Neither counts a round. Logged, so a hang the controller's own limit missed is seen.
function answerLateCall(projectId: string, builderId: string): ToolResult {
  let still: string | null = null
  try {
    const origin = builderId && builderId !== ORCH ? promptStagesRuntime()?.origin(projectId, builderId) : undefined
    still = origin ? letGoOfParentCall(origin, builderId, Date.now()) : builderId ? ctl.letGoOfCall(projectId, builderId) : null
  } catch {
    still = null
  }
  log(`${projectId}/${builderId || '(unknown caller)'}: its ${QQ_TOOL} call had no answer after ${Math.round(QQ_CALL_ANSWER_BY_MS / 60_000)} min; answered by the backstop (${still ? 'its review still runs' : 'no review runs for it: told to ask again'})`)
  try {
    if (builderId && builderId !== ORCH && runState(projectId, builderId) === 'running') updateExternalRun(projectId, builderId, { now: still ? `Its ${QQ_LABEL} review is still running; it asks for the result again` : `Its ${QQ_LABEL} review call was lost; it asks again` })
  } catch { /* a row that can't be updated never holds the answer */ }
  return { content: [{ type: 'text', text: still ?? qqCallCutOffText(QQ_CUT_OFF_LIMIT(QQ_CALL_ANSWER_BY_MS)) }] }
}

// A Codex worker's call (deviceMcpHttp.ts): the builder is the run its token belongs to (an HTTP
// call carries no Claude tool-use id), and there's no progress channel. Only a worker run of that
// project is a builder here; anything else gets the "not available" answer.
export async function requestReviewFor(projectId: string, builderId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
  if (!builderId || builderId === ORCH || !runOf(projectId, builderId)) return { content: [{ type: 'text', text: QQ_OFF_TEXT }] }
  return qqCallBackstop(requestReview(projectId, builderId, args, signal ? { signal } : {}), QQ_CALL_ANSWER_BY_MS, () => answerLateCall(projectId, builderId))
}
setQQRunReviewHandler(requestReviewFor)

// ---- The user's answer on a review's question ----

function issueOf(projectId: string, builderId: string, sub: number, id: string): QQIssue | undefined {
  const parent = parentRecord(projectId, builderId)
  const s = parent?.qq?.state ?? (builderId === ORCH ? getActivity(projectId).orchestratorQQ : runOf(projectId, builderId)?.qq)
  const clean = (x: string) => x.replace(/[^\w.-]+/g, '-')
  const taskId = parent ? parent.confirmation.qq?.task.enabled && parent.qq?.taskId : consent(projectId, builderId)
  return taskId && s?.taskId === taskId ? s.subs.find((x) => x.n === sub)?.issues.find((i) => clean(i.id) === id) : undefined
}

onAttentionAnswer('qqloop', async (r: AskRequest) => {
  // The Yes/No to use OpenAI for one review (qqOutsideCore.ts): the review itself carries on from its wait.
  if (r.key?.startsWith(QQ_OUTSIDE_PREFIX)) { outsideGrants.answer(r.key, pickedIndex(r), r.state, r.decidedBy === 'auto'); return 'app' }
  // Kit review heads-ups (kitReview.ts) and anything else: nothing more to do.
  if (r.kitReview || !r.key?.startsWith(ASK_PREFIX) || r.state !== 'answered') return 'app'
  const tail = r.key.slice(ASK_PREFIX.length)
  let parsed: ReturnType<typeof qqAskParts>
  try { parsed = qqAskParts(tail.startsWith('v2:') ? JSON.parse(Buffer.from(tail.slice(3), 'base64url').toString()) : tail.split(':')) } catch { return 'app' }
  if (!parsed) return 'app'
  const { projectId, builderId, sub, id, asker } = parsed
  const issue = issueOf(projectId, builderId, sub, id)
  if (!issue) return 'app'
  const parent = parentRecord(projectId, builderId)
  if (!parent && !consent(projectId, builderId)) return 'app'
  const yes = pickedIndex(r) === 0
  const away = r.decidedBy === 'auto' && !!r.auto && !r.auto.followUp
  // One question, one answer: a second card on it (worded afresh) can't send the opposite.
  const decided = decisions.decide(`${projectId}\n${builderId}`, issue, yes, !away)
  if (!decided.send) { log(`${projectId}/${builderId}: answer on "${issue.problem.slice(0, 80)}" not sent: ${decided.why}`); return 'app' }
  // Only the thread that asked (a shared review: the worker that asked for it), never an archived one.
  const target = qqAnswerTarget({ builderId, shared: !!parent, ...(asker ? { asker } : {}), orchestrator: ORCH, runs: getActivity(projectId).runs })
  const text = qqAnswerText(issue, yes, away)
  try {
    if (!target.to) throw new Error(target.why)
    if (target.to === ORCH) queue.send(projectId, text, [], 'queue', { as: { auto: true, qqTaskId: consent(projectId, builderId) } })
    else await queue.sendToThread(projectId, target.to, text, 'queue')
    return target.to === ORCH ? 'orchestrator' : 'thread'
  } catch (e) {
    // No thread to take it (archived, gone, or an older shared card naming none): a yes waits in Next steps.
    log(`${projectId}/${builderId}: answer not sent to a thread: ${(e as Error).message}`)
    if (yes) addStep(projectId, qqNextStep(issue))
    return 'app'
  }
})

// ---- The review dialog's one final send (QQ-19) ----
// Every decision made: the applied findings' agent parts go to the thread that asked, together, by the same route as a
// card's own Yes (one answer per question: a change already sent isn't sent again); nothing of a kept one. No thread can
// take it (archived, gone, or the review switched off): the approved changes wait in Next steps instead.
onReviewSend(async (r, view, picks) => {
  const parsed = (() => {
    const tail = r.key?.startsWith(ASK_PREFIX) ? r.key.slice(ASK_PREFIX.length) : ''
    try { return tail ? qqAskParts(tail.startsWith('v2:') ? JSON.parse(Buffer.from(tail.slice(3), 'base64url').toString()) : tail.split(':')) : null } catch { return null }
  })()
  if (!parsed) throw new Error("This card can't send changes.")
  const { projectId, builderId, sub, asker } = parsed
  const clean = (x: string) => x.replace(/[^\w.-]+/g, '-')
  const applied = view.findings.filter((f) => view.batch.applied.includes(f.key))
  const issueFor = (f: (typeof applied)[number]) => issueOf(projectId, builderId, sub, clean(f.id)) ?? { problem: f.evidence.observed, expected: f.evidence.expected }
  const fresh = applied.filter((f) => decisions.decide(`${projectId}\n${builderId}`, issueFor(f), true, true).send)
  if (!fresh.length) {
    log(`${projectId}/${builderId}: the review's ${applied.length} approved change(s) were already sent; nothing sent again`)
    return { to: 'none' }
  }
  const toSteps = (why: string) => {
    log(`${projectId}/${builderId}: approved changes not sent to a thread: ${why}`)
    for (const f of fresh) {
      const issue = issueOf(projectId, builderId, sub, clean(f.id))
      addStep(projectId, issue ? qqNextStep(issue) : { title: f.title, detail: `${f.levelWords} (${QQ_LABEL} review). ${f.change ?? f.explanation}`.slice(0, 400), size: 'S', effort: 'medium' })
    }
    return { to: 'steps' as const }
  }
  const parent = parentRecord(projectId, builderId)
  if (!parent && !consent(projectId, builderId)) return toSteps('the review is no longer running')
  const skipped = new Set(applied.filter((f) => !fresh.includes(f)).map((f) => f.key))
  const text = qqDecisionBatch(view.findings.filter((f) => !skipped.has(f.key)), picks, QQ_TOOL).text
  if (!text) return { to: 'none' }
  const target = qqAnswerTarget({ builderId, shared: !!parent, ...(asker ? { asker } : {}), orchestrator: ORCH, runs: getActivity(projectId).runs })
  try {
    if (!target.to) throw new Error(target.why)
    if (target.to === ORCH) queue.send(projectId, text, [], 'queue', { as: { auto: true, qqTaskId: consent(projectId, builderId) } })
    else await queue.sendToThread(projectId, target.to, text, 'queue')
    return { to: target.to === ORCH ? 'orchestrator' : 'thread' }
  } catch (e) {
    return toSteps((e as Error).message)
  }
})

// ---- A builder's run ended: the loop ends with it (or carries on with a fresh worker) ----

const handled = new Set<string>()

// A builder Restart & update paused (its step refused, its session closed at a safe point) isn't
// finished: its loop stays open, and it calls request_review again once it resumes. So is one
// "Wait until finished" refused a step or a round (toolGate.ts setWaiting).
const pausedForUpdate = (id: string): boolean =>
  pauseGate.isPausedAgent(id) || ((toolGate.isClosed() || toolGate.isWaiting()) && toolGate.deniedAgents().includes(id))

function howEnded(run: AgentRun): 'finished' | 'stopped' | 'died' | 'handedOver' {
  if (run.handedOver) return 'handedOver'
  if (run.endedHow === 'stopped' || run.end?.kind === 'stopped') return 'stopped'
  if (run.end?.kind === 'failed' || (run.endedHow && ['failed', 'lost', 'closed', 'interrupted'].includes(run.endedHow))) return 'died'
  return 'finished'
}

// ---- The shared review Evani.App starts by itself once every task of a QQ prompt has ended ----
// (qqAutoReviewCore.ts): the very review request_review starts, with the same criteria and caps.
const auto = createQQAutoReview({
  runtime: () => promptStagesRuntime(),
  review: (r, workerId) => {
    const runtime = promptStagesRuntime()
    if (!runtime) return Promise.resolve({ text: 'The shared review is unavailable right now.' })
    runtime.setChecks((p, id, files) => checksOf(id, files, p))
    const record = runtime.stages.get(r)
    // A looked-worse stop the owner already answered "Keep this version": released from that answer first.
    releaseKept(r.projectId, promptKey(r), 'before Evani.App started its review')
    return createPromptStageReviewer(runtime.stages, {
      ...qqDeps,
      builder: (p, id) => ({ ...builderOf(p, id), defaultCap: record.confirmation.qq?.defaultCap, briefCap: record.confirmation.qq?.briefCap, ...sharedReviews(p, record) }),
      toUser: qqDeps.toUser,
      toSteps: qqDeps.toSteps,
      resolve: (origin) => runtime.moved(origin),
      // The holder of a delivered task's work begins the review as that task (promptStagesRuntimeCore.ts reviewAs).
      memberOf: (origin, id) => runtime.reviewAs(origin, id),
      // Its job stopped (you or its orchestrator): it saves its work for 2 minutes at most, then ends (src/shared/jobStop.ts).
      stopped: (origin) => runtime.jobStop(origin),
      // No tool call waits on it: it runs to its result (each reviewer call is still bounded).
      callLimitMs: Infinity,
      // Started by Evani.App itself: the same pictures found again unchanged count nothing new (QQ-15).
      auto: true
    }).request(r, workerId)
  },
  // To the task it belongs to (or the helper carrying it on), never an archived one: that refusal shows on its help card.
  sendFix: async (projectId, workerId, text) => {
    const target = qqAnswerTarget({ builderId: workerId, shared: false, orchestrator: ORCH, runs: getActivity(projectId).runs })
    if (!target.to || target.to === ORCH) throw new Error(target.to ? 'its task is not a thread' : target.why)
    await queue.sendToThread(projectId, target.to, text, 'queue')
  },
  now: () => Date.now(),
  schedule: (at, fn) => {
    const t = setTimeout(fn, Math.max(0, at - Date.now()))
    t.unref?.()
    return () => clearTimeout(t)
  },
  log,
  paused: (projectId) => toolGate.isClosedFor(projectId) || toolGate.isWaiting(),
  bootAt: Date.now()
})
// A saved prompt's stages changed (QQ switched on after its last task ended, a delivery): look again.
onPromptStagesChanged((projectId) => auto.changed(projectId))
// Evani.App started: retry timers didn't survive the restart, and a project with nothing going on
// sees no activity change, so one look at every project a moment after start (no model call), counted
// from the healthy report (health.ts afterHealthReport): a look reads every request's files.
afterHealthReport(0, () => auto.sweep(() => getState().projects.map((p) => p.id)))
// Reviews held before 5 Nov 2026 by the retired "same AI on the same account" refusal: a fresh conversation of the
// same AI is a second opinion now (QQ-10), so each runs again by itself and its card closes.
afterHealthReport(0, () => {
  try {
    const held = qqHeldBySameRefusal(askRequests(), QQ_RETIRED_SAME_REFUSAL)
    if (!held.cards.length) return
    void settleAttention((r) => held.cards.includes(r.id), 'A fresh reviewer can do this review now, so it runs again by itself.')
    for (const j of held.jobs) {
      log(`${j.projectId}/${j.builderId}: its review was held by the retired same-account refusal; running it again`)
      retryReview(j.projectId, j.builderId)
    }
  } catch (e) {
    log(`held reviews: ${(e as Error).message}`)
  }
})
// Reviews stopped because a fix looked worse whose card the owner answered "Keep this version" before 19 Nov 2026, when
// that answer didn't reach the review: released from the saved answer once after start, and the helper told.
afterHealthReport(0, () => {
  try {
    const jobs = new Map<string, { projectId: string; builderId: string }>()
    for (const r of askRequests()) {
      const k = r.source === 'qqreview' && r.state === 'answered' ? qqReviewCardKeyOf(r.key) : undefined
      if (k?.type === 'worse') jobs.set(JSON.stringify([k.projectId, k.builderId]), { projectId: k.projectId, builderId: k.builderId })
    }
    for (const j of jobs.values()) {
      const before = worseStopOf(j.projectId, j.builderId)
      if (before && releaseKept(j.projectId, j.builderId, 'after Evani.App started')?.stand === 'keep')
        void tellBuilder(j.projectId, j.builderId, qqKeptText(reviewStateOf(j.projectId, j.builderId) ?? before)).catch((e) => log(`${j.projectId}/${j.builderId}: the helper couldn't be told: ${(e as Error).message}`))
    }
  } catch (e) {
    log(`kept versions: ${(e as Error).message}`)
  }
})
// Open "the chosen reviewer can't do it" cards (OWN-10): settled by the rule once usage readings are in after a start,
// and looked at again every few minutes (a reviewer can get room later), while one is open.
const STANDIN_LOOK_MS = 5 * 60_000
let standInLook: ReturnType<typeof setInterval> | undefined
afterHealthReport(90_000, () => {
  switchOpenReviewerCards()
  standInLook = setInterval(switchOpenReviewerCards, STANDIN_LOOK_MS)
  standInLook.unref?.()
})
// Evani.App quitting (index.ts before-quit): no retry or look timer is left behind.
export function stopQQAutoReview(): void {
  auto.stop()
  if (standInLook) clearInterval(standInLook)
  standInLook = undefined
}
// The Retry on a prompt's blocked shared review (Threads, Pending action): its tries start again.
export function retryQQReview(projectId: unknown, key: unknown): { started: boolean; text: string } {
  if (typeof projectId !== 'string' || !projectId || typeof key !== 'string' || !key) return { started: false, text: 'This request has no shared review to run.' }
  return auto.retry(projectId, key)
}

onActivityChange((projectId, a) => {
  // One batch: the project's prompt groups are worked out once for all its runs, not once per
  // run (origin() needs them): this runs after every hook event (lag fix, 2026-10-22).
  const stages = promptStagesRuntime()
  if (stages) stages.batch(() => endedBuilders(projectId, a))
  else endedBuilders(projectId, a)
  // A task ended or a stage moved: look whether a QQ prompt's shared review is due (debounced).
  if (stages) auto.changed(projectId)
}, 'QQ builder ends')
function endedBuilders(projectId: string, a: ProjectActivity): void {
  for (const run of a.runs) {
    // The run's own marks first: they rule most runs out without working anything out.
    if (!run.endedAt || run.paused || !run.qq || qqFinal(run.qq)) continue
    if (promptStagesRuntime()?.origin(projectId, run.id)) continue
    if (!consent(projectId, run.id)) continue
    if (pausedForUpdate(run.id)) continue
    const k = `${projectId}:${run.id}:${run.endedAt}`
    if (handled.has(k)) continue
    if (handled.size > 5000) handled.clear()
    handled.add(k)
    const endedAt = run.endedAt
    // A moment later, so the end's other marks (handed over, stopped) are on the run.
    setTimeout(() => {
      try {
        const now = runOf(projectId, run.id)
        if (!now || now.endedAt !== endedAt || now.paused) return
        if (pausedForUpdate(run.id)) {
          handled.delete(k) // looked at again once the pause is over
          return
        }
        const how = howEnded(now)
        log(`${projectId}/${run.id}: builder ${how}`)
        ctl.builderEnded(projectId, run.id, how)
      } catch (e) {
        log(`run end: ${(e as Error).message}`)
      }
    }, 2000).unref?.()
  }
}

// ---- The − / + on the thread's QQloop stage ----

export function setQQRounds(projectId: string, builderId: string, cap: unknown): QQState | undefined {
  const n = typeof cap === 'number' && Number.isFinite(cap) ? cap : Number(cap)
  if (typeof builderId !== 'string' || !builderId || !Number.isFinite(n)) return undefined
  const runtime = promptStagesRuntime(), origin = parentRecord(projectId, builderId)?.request ?? runtime?.origin(projectId, builderId)
  if (runtime && origin) return runtime.setRounds(origin, n)
  return ctl.setRounds(projectId, builderId, n)
}

function parentRecord(projectId: string, key: string) {
  try {
    const parsed = JSON.parse(key)
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== projectId) return
    const runtime = promptStagesRuntime()
    const run = getActivity(projectId).runs.find(r => r.submittedRequest && JSON.stringify([r.submittedRequest.projectId, r.submittedRequest.owner, r.submittedRequest.submissionId]) === key)
    return run?.submittedRequest && runtime ? runtime.stages.get(run.submittedRequest) : undefined
  } catch { return undefined }
}

// Tests and the headless check: the live controller.
export const qqLoopController = () => ctl

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/qqloop-ui-check.mjs ----
// The real path minus Claude: the builder's request_review call as Claude Code makes it (after the
// PreToolUse hook that names the caller), answered by a scripted reviewer.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckQQTest = {
    // Each review gets the next reply (JSON text, as a reviewer would send it); `delayMs` makes it take a while.
    reviewer(replies: string[], delayMs = 0) {
      const left = [...replies]
      testReviewer = () => {
        let closed = false
        return {
          get closed() {
            return closed
          },
          async ask() {
            if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
            const next = left.shift()
            if (next === undefined) throw new Error('the scripted reviewer has no more replies')
            return next
          },
          close() {
            closed = true
          }
        }
      }
    },
    // The PreToolUse hook orchestrator.ts runs on every step (names the caller, the edit guard, issues -> fixing).
    pre: (projectId: string, input: Record<string, unknown>) => qqPreToolHook(findProject(projectId), input),
    call: (projectId: string, args: unknown, toolUseId: string) => handleTool(findProject(projectId), args, { _meta: { 'claudecode/toolUseId': toolUseId } }),
    state: (projectId: string, builderId: string) => (builderId === ORCH ? getActivity(projectId).orchestratorQQ : runOf(projectId, builderId)?.qq) ?? null,
    reviewing: (projectId: string, builderId: string) => ctl.reviewing(projectId, builderId),
    sessions: () => ctl.openSessions(),
    // A Visual review step, recorded as the review loop does (scripts/review-rounds-check.mjs).
    record: (projectId: string, runId: string, rec: Parameters<typeof appendReviewRecord>[2]) => appendReviewRecord(projectId, runId, rec)
  }
}
