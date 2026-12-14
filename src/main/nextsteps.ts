// Next steps: a short, ranked list of what to do next in each project.
//
// The list is only reviewed when work has finished: the orchestrator's turn
// has ended and none of its worker agents are still running (then, after a
// quiet 30 seconds, so a quick follow-up doesn't review twice). A review is
// one cheap Claude call (Haiku, no tools) that gets the current list, the work
// just finished and the git state, and returns the updated list as JSON. Your
// own steps, edits and dismissals always win over the review.
//
// Each step carries a usage estimate (% of the 5-hour session limit), grounded
// in what past agent runs of the same effort and size actually used. When a
// step you sent to the orchestrator is done, what its agents used is recorded
// next to the estimate, so later estimates improve.
//
// A step sent to the orchestrator leaves the open list at once and comes back
// only if the send is cancelled or its work fails (see nextStepsCore.ts).

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, type WebContents } from 'electron'
import { z } from 'zod'
import type { AgentRun, Effort, ImageAttachment, NextStep, NextStepsReview, NextStepsState, Project, ProjectActivity, StepSize, UpdateResult, UsageReference } from '../shared/types'
import { EFFORT_GUIDE, SUGGEST_MODELS, WORKER_MODELS, haikuEffortNote, modelGuide, workerByName, workerLabel, type WorkerModel } from '../shared/workers'
import { estimateRun, modelRatio, ROUGH } from '../shared/workerEstimate'
import { runModel } from './runModel'
import { engineModelOf } from './runModelCore'
import { getActivity } from './activity'
import { chatStatus, postNotice, recentReplies } from './chat'
import { repo } from './git'
import { findProject, getNextSteps, getState, updateNextSteps as storeUpdateNextSteps } from './store'
import { getProjectUsage } from './agentUsage'
import type { ProjectUsage } from '../shared/usageCost'
import {
  addStepIn,
  closedLast as closedLastCore,
  keepClosed,
  type ClosedKind,
  editStepIn,
  markStepSent,
  mergeReview,
  noteFallback,
  REVIEW_MODEL,
  noteMessage,
  noteTurnEnd,
  noteUnqueued,
  reorderIn,
  restoreStep,
  runsForStep,
  autoReviewWait,
  setStatusIn,
  settleSent,
  type NewStep,
  type ReviewStep,
  type TurnOutcome
} from './nextStepsCore'
import { isVibeDeckFolder } from './update'
import { createNextStepsToolHandlers } from './nextStepsToolCore'
import { setNextStepsToolHandlers } from './nextStepsTool'
import { pausedWhy } from './pauseFlags'
import { recordHelperUsage } from './projectCosts'
import { goalOf, nextStepsGoalLines } from '../shared/projectGoal'
import { saveStepPictures } from './stepPictures'
import { resavePlan, type PlanStepInput } from '../shared/savedPlan'
import { earlySwitchOn } from './earlySwitches'
import { appendToArchive, archiveCounts, archiveFile, archiveTitles, archivedOnly, readArchive } from './nextStepsArchiveCore'

const QUIET_MS = 30_000 // wait this long after work finishes before reviewing
const MAX_OPEN = 10
// The old path (switch next.keepCounts off): every closed step together, newest 60 kept, the rest dropped.
const MAX_CLOSED = 60
// N1 (switch next.keepCounts, on by default, src/shared/earlySwitches.ts): nothing is dropped. Each kind
// keeps its newest 200 in the list (nextStepsCore.ts keepClosed); older ones go to the project's archive
// (nextStepsArchiveCore.ts), still counted, still seen by the review's duplicate check, reopened by id.
const keepCounts = () => earlySwitchOn('next.keepCounts')
const maxClosed = () => (keepCounts() ? Infinity : MAX_CLOSED)

// ---- The archive (N1) ----

const archiveCache = new Map<string, NextStep[]>() // project id -> its archived steps (newest line per id)
const archivePath = (projectId: string) => archiveFile(app.getPath('userData'), projectId)

function archiveOf(projectId: string): NextStep[] {
  let a = archiveCache.get(projectId)
  if (!a) archiveCache.set(projectId, (a = readArchive(archivePath(projectId))))
  return a
}

function toArchive(projectId: string, steps: NextStep[]): void {
  const before = archiveOf(projectId)
  appendToArchive(archivePath(projectId), steps, Date.now())
  const ids = new Set(steps.map((s) => s.id))
  archiveCache.set(projectId, [...before.filter((s) => !ids.has(s.id)), ...steps.map((s) => structuredClone(s))])
}

const liveIds = (state: NextStepsState) => new Set(state.steps.map((s) => s.id))

// Archived steps not back in the list.
export function archivedSteps(projectId: string): NextStep[] {
  return keepCounts() ? archivedOnly(archiveOf(projectId), liveIds(getNextSteps(projectId))) : []
}

// Titles of archived steps of these kinds (QQ follow-ups: dismissed and sent ones are never added again).
export function archivedTitles(projectId: string, kinds?: ClosedKind[]): string[] {
  return keepCounts() ? archiveTitles(archiveOf(projectId), liveIds(getNextSteps(projectId)), kinds) : []
}

const archivedView = (projectId: string, state: NextStepsState): Pick<NextStepsState, 'archived'> =>
  keepCounts() ? { archived: archiveCounts(archiveOf(projectId), liveIds(state)) } : {}

// Every change to a list goes through here: with the switch on, closed steps past each kind's 200 move
// to the archive first (written before the list that drops them, so a crash can only archive a step
// twice, never lose it). If the archive can't be written, they simply stay in the list.
function updateNextSteps(projectId: string, change: (state: NextStepsState) => void): NextStepsState {
  return storeUpdateNextSteps(projectId, (s) => {
    change(s)
    if (!keepCounts()) return
    const { keep, overflow } = keepClosed(s.steps)
    if (!overflow.length) return
    try {
      toArchive(projectId, overflow)
      s.steps = keep
    } catch (e) {
      console.warn(`Next steps: the archive could not be written, so old steps stay in the list: ${(e as Error).message}`)
    }
  })
}
const MAX_REVIEWS = 20
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh']
const SIZES: StepSize[] = ['S', 'M', 'L', 'XL']

let ui: WebContents | null = null

export function setNextStepsUi(webContents: WebContents): void {
  ui = webContents
}

const reviewing = new Set<string>()

// What the Next steps tab shows: the stored list plus live extras.
export function getNextStepsView(projectId: string): NextStepsState {
  if (!settleTimers.has(projectId)) settleSoon(projectId) // e.g. sent before a restart
  const state = getNextSteps(projectId)
  return {
    ...state,
    ...archivedView(projectId, state),
    reviewing: reviewing.has(projectId),
    reference: usageReference(),
    sendQueue: sendQueueSource(projectId),
    ...(sendErrors.has(projectId) ? { sendError: sendErrors.get(projectId) } : {})
  }
}

// The Send line (stepSendQueueCore.ts, wired in stepSendQueue.ts): memory only, shown in the tab.
let sendQueueSource: (projectId: string) => string[] = () => []
const sendErrors = new Map<string, string>() // the last hand-over that failed (the step is back to unsent)
export function setSendQueueSource(fn: (projectId: string) => string[]): void {
  sendQueueSource = fn
}
export function sendQueueChanged(projectId: string): void {
  changed(projectId)
}
export function sendQueueFailed(projectId: string, message: string): void {
  sendErrors.set(projectId, message)
  changed(projectId)
}
export function clearSendError(projectId: string): void {
  sendErrors.delete(projectId)
}

// Others that want to know whenever a project's list changed (stepTriggers.ts:
// a step a chain waits for is done, came back or was dismissed).
const changeListeners: ((projectId: string) => void)[] = []
export function onNextStepsChanged(listener: (projectId: string) => void): void {
  changeListeners.push(listener)
}

function changed(projectId: string): NextStepsState {
  const view = getNextStepsView(projectId)
  if (ui && !ui.isDestroyed()) ui.send('nextsteps:update', projectId, view)
  for (const listener of changeListeners) {
    try {
      listener(projectId)
    } catch {
      // A listener's problem mustn't break the list.
    }
  }
  return view
}

// Change the stored list, then tell the window, the phones and the listeners
// (the step triggers' scheduler, stepTriggers.ts).
export function updateAndTell(projectId: string, change: (state: NextStepsState) => void): NextStepsState {
  updateNextSteps(projectId, change)
  return changed(projectId)
}

const round2 = (n: number) => Math.round(n * 100) / 100

// ---- What agent runs used ----
// From Evani.App's per-agent usage tracking (agentUsage.ts): each run's cost
// at API prices, read from its transcript, turned into a share of the 5-hour
// session limit by calibrating against your plan usage readings. Until that
// calibration has enough data, estimates show as "calibrating".

const usageByProject = new Map<string, ProjectUsage>()
let perDollar: number | undefined // % of the session limit per $1 of API-price usage
let calibrationNote = ''

async function refreshUsage(project: Project): Promise<void> {
  try {
    const u = await getProjectUsage(project)
    usageByProject.set(project.id, u)
    perDollar = u.calibration.session?.perDollar
    calibrationNote = u.calibration.note
  } catch {
    // Keep what we had.
  }
}

const runPercent = (project: Project, run: AgentRun): number | undefined => usageByProject.get(project.id)?.agents[run.id]?.session

const costPercent = (costUsd: number): number | undefined => (perDollar === undefined ? undefined : costUsd * perDollar)

// A run's size, from how many tool calls it took.
export function sizeOfRun(run: AgentRun): StepSize {
  if (run.steps <= 15) return 'S'
  if (run.steps <= 50) return 'M'
  if (run.steps <= 150) return 'L'
  return 'XL'
}

// The worker's label for the review prompt: "sonnet-medium (Sonnet 5.5 · medium)", else its effort.
const workerText = (worker: string): string => {
  const w = workerByName(worker)
  return w ? `${w.name}, ${workerLabel(w)}` : `${worker}`
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Median usage of finished agent runs in every project, by effort and by
// effort + size. Worked out in the background (it reads transcripts) and kept
// for a few minutes; the tab is updated when fresh figures arrive.
const REFERENCE_MS = 5 * 60_000
let referenceCache: { at: number; value: UsageReference } | null = null
let referenceRun: Promise<UsageReference> | null = null

export function usageReference(): UsageReference {
  if (!referenceCache || Date.now() - referenceCache.at > REFERENCE_MS) refreshReference().catch(() => {})
  return referenceCache?.value ?? { calibrating: true, samples: 0, byEffort: {}, bySize: {}, note: 'Measuring past agent runs…' }
}

function refreshReference(): Promise<UsageReference> {
  referenceRun ??= (async () => {
    for (const project of getState().projects) await refreshUsage(project)
    const value = computeReference()
    referenceCache = { at: Date.now(), value }
    for (const p of getState().projects) changed(p.id) // let open tabs show the new figures
    return value
  })().finally(() => (referenceRun = null))
  return referenceRun
}

// byEffort/bySize: Opus runs (all runs before workers could use other models);
// byWorker/byWorkerSize: every model, keyed "sonnet/medium" and "sonnet/medium/M".
function computeReference(): UsageReference {
  const byEffort: Record<string, number[]> = {}
  const bySize: Record<string, number[]> = {}
  const byWorker: Record<string, number[]> = {}
  const byWorkerSize: Record<string, number[]> = {}
  let samples = 0
  for (const project of getState().projects) {
    for (const run of getActivity(project.id).runs) {
      const worker = workerByName(run.worker)
      if (!run.endedAt || !worker) continue
      const percent = runPercent(project, run)
      if (percent === undefined || !(percent >= 0)) continue
      samples++
      const { effort, model } = worker
      const size = sizeOfRun(run)
      if (model === 'opus') {
        ;(byEffort[effort] ??= []).push(percent)
        ;(bySize[`${effort}/${size}`] ??= []).push(percent)
      }
      ;(byWorker[`${model}/${effort}`] ??= []).push(percent)
      ;(byWorkerSize[`${model}/${effort}/${size}`] ??= []).push(percent)
    }
  }
  const summarise = (groups: Record<string, number[]>) =>
    Object.fromEntries(Object.entries(groups).map(([key, list]) => [key, { median: round2(median(list)), count: list.length }]))
  return {
    calibrating: samples === 0,
    samples,
    byEffort: summarise(byEffort),
    bySize: summarise(bySize),
    byWorker: summarise(byWorker),
    byWorkerSize: summarise(byWorkerSize),
    note: samples ? undefined : calibrationNote || 'No measured agent runs yet'
  }
}

// What the agents that did a step used: runs started after you sent it (once it
// reached the orchestrator), up to the next step you sent (or when it was done).
function recordActual(project: Project, state: NextStepsState, step: NextStep): void {
  if (!step.sentAt) return
  const runs = runsForStep(state, step, getActivity(project.id).runs, step.doneAt ?? step.settledAt ?? Date.now()).filter((r) => r.endedAt)
  if (!runs.length) return
  const percents = runs.map((r) => runPercent(project, r))
  step.actualRuns = runs.length
  if (percents.every((p) => p !== undefined)) step.actual = round2(percents.reduce((sum, p) => sum + p!, 0))
}

// ---- Changes you make ----

const closedLast = (steps: NextStep[]) => closedLastCore(steps, maxClosed())

// `images`: pictures for the step (saved beside the list, stepPictures.ts); they go with it when it's sent.
export function addStep(projectId: string, input: NewStep, images: ImageAttachment[] = []): NextStepsState {
  if (!input.title.trim()) throw new Error('Give the step a title.')
  const id = randomUUID()
  const count = saveStepPictures(projectId, id, images)
  updateNextSteps(projectId, (s) => {
    const step = addStepIn(s, input, { now: Date.now(), id, estimate: estimateFor })
    if (count) step.images = count
  })
  return changed(projectId)
}

// A saved plan saved again from its reopened card (savedPlanCore.ts): the same entry, new wording and answers.
export function resavePlanStep(projectId: string, stepId: string, input: PlanStepInput, images: ImageAttachment[] = []): NextStepsState {
  const count = saveStepPictures(projectId, stepId, images)
  updateNextSteps(projectId, (s) => {
    const step = s.steps.find((x) => x.id === stepId)
    if (!step) return
    resavePlan(step, input)
    step.estimate = estimateFor(step.effort, step.size, step.model) ?? step.estimate
    if (count) step.images = count
    else delete step.images
  })
  return changed(projectId)
}

// `images`: the step's pictures as they are now (undefined: unchanged).
export function editStep(projectId: string, stepId: string, changes: Partial<Pick<NextStep, 'title' | 'detail' | 'size' | 'effort' | 'model'>>, images?: ImageAttachment[]): NextStepsState {
  const count = images === undefined ? undefined : saveStepPictures(projectId, stepId, images)
  updateNextSteps(projectId, (s) => {
    editStepIn(s, stepId, changes, estimateFor)
    const step = s.steps.find((x) => x.id === stepId)
    if (step && count !== undefined) {
      if (count) step.images = count
      else delete step.images
    }
  })
  return changed(projectId)
}

// Done, dismissed, or back to open.
export async function setStepStatus(projectId: string, stepId: string, status: NextStep['status']): Promise<NextStepsState> {
  const project = findProject(projectId)
  if (status === 'done' && getNextSteps(projectId).steps.find((x) => x.id === stepId)?.sentAt) await refreshUsage(project)
  updateNextSteps(projectId, (s) => {
    setStatusIn(s, stepId, status, { now: Date.now(), by: 'you', recordActual: (step) => recordActual(project, s, step), maxClosed: maxClosed() })
  })
  return changed(projectId)
}

// You dragged steps into a new order (the ids of the open steps, top first).
export function reorderSteps(projectId: string, ids: string[]): NextStepsState {
  updateNextSteps(projectId, (s) => reorderIn(s, ids, Date.now()))
  return changed(projectId)
}

// ---- Stop, and removing what the stopped work did (stopWork.ts) ----

// The orchestrator's own steps added since `since` that are still open.
export function stepsAddedSince(projectId: string, since: number): NextStep[] {
  return getNextSteps(projectId).steps.filter((s) => s.addedBy === 'claude' && s.createdAt >= since && s.status === 'open')
}

// Take steps out of the list (no trace kept). Returns them with where they were.
export function removeSteps(projectId: string, ids: string[]): { index: number; step: NextStep }[] {
  const out: { index: number; step: NextStep }[] = []
  updateNextSteps(projectId, (s) => {
    s.steps.forEach((step, index) => {
      if (ids.includes(step.id)) out.push({ index, step: { ...step } })
    })
    s.steps = s.steps.filter((x) => !ids.includes(x.id))
  })
  changed(projectId)
  return out
}

// Undo: put them back where they were.
export function restoreSteps(projectId: string, steps: { index: number; step: NextStep }[]): number {
  let n = 0
  updateNextSteps(projectId, (s) => {
    for (const { index, step } of [...steps].sort((a, b) => a.index - b.index)) {
      if (s.steps.some((x) => x.id === step.id)) continue
      s.steps.splice(Math.min(index, s.steps.length), 0, step)
      n++
    }
  })
  changed(projectId)
  return n
}

// ---- Sent to the orchestrator (see nextStepsCore.ts) ----

// You sent the step to the orchestrator: it leaves the open list, and agents
// started from now count towards it. `queued`: it waits in the message queue.
// Sending one that's already out (or done) changes nothing.
export function markSent(projectId: string, stepId: string, queued = false): NextStepsState {
  updateNextSteps(projectId, (s) => {
    const step = s.steps.find((x) => x.id === stepId)
    // A message that named it may already have marked it (queued or delivered).
    if (step) markStepSent(s, stepId, Date.now(), !queued)
  })
  return changed(projectId)
}

// The send failed: put the step back where it was.
export function unmarkSent(projectId: string, stepId: string): NextStepsState {
  updateNextSteps(projectId, (s) => void restoreStep(s, stepId, Date.now()))
  return changed(projectId)
}

// Burn mode (burn.ts): a step it couldn't finish (it needs you, or the work
// failed or was stopped) goes back where it was, with the "didn't finish" note,
// even if the usual check already judged it done.
export function returnToList(projectId: string, stepId: string): NextStepsState {
  updateNextSteps(projectId, (s) => {
    const step = s.steps.find((x) => x.id === stepId)
    if (step?.status !== 'sent') return
    step.settledAt = undefined
    restoreStep(s, stepId, Date.now())
  })
  return changed(projectId)
}

const hasSent = (projectId: string) => getNextSteps(projectId).steps.some((s) => s.status === 'sent' && !s.settledAt)

// A message reached the orchestrator (`delivered`) or went into its queue.
export function noteSentMessage(projectId: string, text: string, delivered: boolean): void {
  if (!getNextSteps(projectId).steps.some((s) => s.status === 'open' || (s.status === 'sent' && !s.deliveredAt))) return
  let any = false
  updateNextSteps(projectId, (s) => void (any = noteMessage(s, text, Date.now(), delivered)))
  if (any) changed(projectId)
}

// A queued message was removed before it went.
export function noteQueuedRemoved(projectId: string, text: string): void {
  if (!hasSent(projectId)) return
  let any = false
  updateNextSteps(projectId, (s) => void (any = noteUnqueued(s, text, Date.now())))
  if (any) changed(projectId)
}

// An orchestrator turn ended.
export function noteTurn(projectId: string, outcome: TurnOutcome): void {
  if (!hasSent(projectId)) return
  updateNextSteps(projectId, (s) => void noteTurnEnd(s, outcome, Date.now()))
  settleSoon(projectId)
}

// Once the project is quiet, judge the sent steps whose work may have finished.
const SETTLE_MS = 5_000
const settleTimers = new Map<string, NodeJS.Timeout>()

function settleSoon(projectId: string): void {
  if (!hasSent(projectId)) return
  clearTimeout(settleTimers.get(projectId))
  settleTimers.set(
    projectId,
    setTimeout(() => {
      settleTimers.delete(projectId)
      settle(projectId).catch(() => {})
    }, SETTLE_MS)
  )
}

async function settle(projectId: string): Promise<void> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project || !hasSent(projectId)) return
  const status = chatStatus(projectId)
  const runs = getActivity(projectId).runs
  // Threads left "running" while the orchestrator isn't running count as running (unsure: wait).
  const idle = !status.busy && !runs.some((r) => !r.endedAt)
  if (!idle) return
  await refreshUsage(project) // what its agents used, for the actuals
  let result: ReturnType<typeof settleSent> = { done: [], restored: [] }
  updateNextSteps(projectId, (s) => {
    result = settleSent(s, getActivity(projectId).runs, true, Date.now())
    for (const step of result.done) recordActual(project, s, step)
    s.steps = closedLast(s.steps)
  })
  if (result.done.length || result.restored.length) changed(projectId)
}

// The estimate the reference figures give for a model, effort and size (rough
// defaults while calibrating; nothing if this effort hasn't been measured).
// No model: Opus, as for steps from before workers could use other models.
function estimateFor(effort: Effort, size: StepSize, model?: WorkerModel): number | undefined {
  return estimateRun(usageReference(), effort, size, model ?? 'opus', 'calibrating').estimate
}

// ---- When to review: only once work has finished ----

const timers = new Map<string, NodeJS.Timeout>()
const workDone = new Set<string>() // projects with finished work since their last review

const idle = (a: ProjectActivity) => !a.orchestrator?.busy && !a.runs.some((r) => !r.endedAt)

export function onWorkEvent(project: Project, event: string, a: ProjectActivity): void {
  if (event === 'Notification') return
  if (event === 'Stop' || event === 'SubagentStop') settleSoon(project.id)
  if (event === 'SubagentStop' || (event === 'Stop' && a.orchestrator?.files.length)) workDone.add(project.id)
  // Anything else means work is (still) going on: wait for it to finish.
  clearTimeout(timers.get(project.id))
  timers.delete(project.id)
  if ((event === 'Stop' || event === 'SubagentStop') && idle(a) && workDone.has(project.id)) {
    timers.set(
      project.id,
      setTimeout(() => {
        timers.delete(project.id)
        if (!idle(getActivity(project.id)) || !workDone.has(project.id)) return
        // Paused (Restart & update, or near the plan limit): review once work carries on.
        if (pausedWhy(project.id)) return
        workDone.delete(project.id)
        reviewNextSteps(project.id, 'auto').catch(() => {})
      }, autoReviewWait(lastReviewAt(getNextSteps(project.id)), Date.now(), QUIET_MS))
    )
  }
}

// ---- The review ----

const SYSTEM =
  'You keep a short ranked list of suggested next steps for a software project up to date. ' +
  'You are given the current list and the work that just finished. Reply with JSON only.'

const StepOut = z.object({
  id: z.string().nullish(),
  title: z.string().trim().min(1).max(120),
  detail: z.string().trim().max(400).catch(''),
  size: z.enum(SIZES).catch('M'),
  effort: z.enum(EFFORTS).catch('medium'),
  model: z.enum(WORKER_MODELS as [WorkerModel, ...WorkerModel[]]).optional().catch(undefined),
  estimate: z.coerce.number().min(0).max(100).nullish().catch(null),
  status: z.enum(['open', 'done']).catch('open')
})
const ReviewOut = z.object({ steps: z.array(StepOut).max(40) })

// When the list was last reviewed successfully (work after that is "new").
const lastReviewAt = (state: NextStepsState) => state.reviews.find((r) => r.ok)?.at ?? 0

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}
const fmt = (n?: number) => (n === undefined ? '?' : `${n.toFixed(2)}%`)

async function gitSummary(folder: string, since: number): Promise<string> {
  try {
    const { git, prefix } = await repo(folder)
    const status = await git.status(prefix ? ['--', prefix] : [])
    const created = status.not_added.length + status.created.length
    const lines = [`Branch ${status.current ?? '?'}; ${status.files.length} uncommitted files (${status.modified.length} modified, ${created} new, ${status.deleted.length} deleted).`]
    const sample = status.files.slice(0, 12).map((f) => f.path)
    if (sample.length) lines.push(`Changed: ${sample.join(', ')}${status.files.length > sample.length ? ', …' : ''}`)
    // The last 15 commits, newest first (like git log --oneline -15), whenever they were
    // made: steps they finished are done, even if that work wasn't in this review's window.
    const log = await git.log({ maxCount: 15 }).catch(() => null)
    const recent = log?.all ?? []
    const isNew = (date: string) => (new Date(date).getTime() >= since ? ' (new since the last review)' : '')
    if (recent.length) lines.push('Recent commits, newest first:', ...recent.map((c) => `- ${c.hash.slice(0, 7)} ${clip(c.message.replace(/^﻿/, ''), 120)}${isNew(c.date)}`))
    return lines.join('\n')
  } catch {
    return 'Not a git repository.'
  }
}

// Evani.App's own project: the last Restart & update (read-only). A success
// means the updater's typecheck, build into out/ and smoke test all passed.
function updateFacts(project: Project): string | null {
  if (!isVibeDeckFolder(project.path)) return null
  try {
    const r = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update', 'last-result.json'), 'utf8')) as UpdateResult
    const when = new Date(r.time).toLocaleString()
    if (r.result === 'success') {
      const b = r.build
      const built = b ? `commit ${b.short} "${clip(b.subject, 100)}"${b.dirty ? ` plus ${b.changedFiles} uncommitted files` : ''}` : 'the current code'
      return `Last Restart & update: succeeded ${when}. It built ${built}: typecheck passed, built into out/, smoke test passed, now running.`
    }
    return `Last Restart & update: FAILED ${when}${r.step ? ` at "${r.step}"` : ''}${r.reason ? `: ${clip(r.reason, 200)}` : ''}.`
  } catch {
    return null
  }
}

// What a Sonnet or Haiku run costs next to an Opus one (workerEstimate.ts), for the review.
// A function: Haiku's price changes when the roster moves to Haiku 5.5.
const modelCostNote = (): string => `A Sonnet run costs about ${modelRatio('sonnet').toFixed(2)}x an Opus run at the same effort, a Haiku run about ${modelRatio('haiku').toFixed(2)}x.`

function referenceText(ref: UsageReference): string {
  if (ref.calibrating) {
    return (
      'No measured agent runs yet, so these are rough defaults (median % of the 5-hour session limit per agent run): ' +
      EFFORTS.map((e) => `${e} ${fmt(ROUGH[e])}`).join(', ') +
      '. Size S is about half, L about 2.5x, XL about 5x. These are Opus runs. ' +
      modelCostNote()
    )
  }
  const effort = EFFORTS.filter((e) => ref.byEffort[e]).map((e) => `${e} ${fmt(ref.byEffort[e]!.median)} (n=${ref.byEffort[e]!.count})`)
  const size = Object.entries(ref.bySize).map(([k, v]) => `${k} ${fmt(v!.median)} (n=${v!.count})`)
  const others = Object.entries(ref.byWorker ?? {})
    .filter(([k]) => !k.startsWith('opus/'))
    .map(([k, v]) => `${k} ${fmt(v!.median)} (n=${v!.count})`)
  return (
    `Measured median % of the 5-hour session limit per Opus agent run, by effort: ${effort.join(', ')}.\n` +
    `By effort/size (S up to 15 tool calls, M up to 50, L up to 150, XL more): ${size.join(', ')}.\n` +
    (others.length ? `Other models, by model/effort: ${others.join(', ')}.\n` : '') +
    modelCostNote()
  )
}

function buildPrompt(project: Project, state: NextStepsState, a: ProjectActivity, since: number, git: string): string {
  const open = state.steps.filter((s) => s.status === 'open')
  const dismissed = state.steps.filter((s) => s.status === 'dismissed').slice(0, 20)
  const done = state.steps.filter((s) => s.status === 'done').slice(0, 10)
  const sent = state.steps.filter((s) => s.status === 'sent').slice(0, 15)
  const runs = a.runs.filter((r) => r.endedAt && r.endedAt > since).slice(0, 12)
  const replies = recentReplies(project.id, 2)
  const measured = state.steps.filter((s) => s.actual !== undefined && s.estimate !== undefined).slice(0, 6)
  const reordered = state.reorderedAt && state.reorderedAt > lastReviewAt(state)

  // The project's goal, when you've set one: rank toward it (projectGoal.ts).
  const parts: (string | null)[] = [`Project: ${project.name}`, ...nextStepsGoalLines(goalOf(project)), '']
  parts.push('Current next steps, in order (id in brackets):')
  if (open.length) {
    for (const s of open) {
      parts.push(`[${s.id}] ${s.title} | ${s.plan ? `${clip(s.detail, 240)} (saved plan)` : s.detail} | size ${s.size}, ${s.model ?? 'opus'} ${s.effort}, ~${fmt(s.estimate)}${s.edited || s.source === 'you' ? ' | written by the user' : ''}${s.sentAt ? ' | already sent to the orchestrator' : ''}`)
    }
  } else parts.push('(none yet)')
  if (dismissed.length) parts.push('', 'Dismissed by the user, never suggest again:', ...dismissed.map((s) => `- ${s.title}`))
  if (done.length) parts.push('', 'Already done:', ...done.map((s) => `- ${s.title}`))
  if (sent.length) parts.push('', 'Already sent to the orchestrator (being worked on or finished), never suggest again:', ...sent.map((s) => `- ${s.title}`))

  parts.push('', 'Work that just finished:')
  for (const r of runs) parts.push(`- Agent task "${r.task}" (${workerText(r.worker)}, ${r.steps} tool calls): ${clip(r.summary || 'no report', 500)}`)
  if (!runs.length) parts.push('- No agent tasks; the orchestrator worked directly.')
  for (const text of replies) parts.push(`- Orchestrator said: ${clip(text, 700)}`)
  parts.push('', `Git: ${git}`)
  const update = updateFacts(project)
  if (update) parts.push(update)

  parts.push('', 'Usage reference: ' + referenceText(usageReference()))
  if (measured.length) parts.push('Past steps, estimate vs actual: ' + measured.map((s) => `${s.title}: ${fmt(s.estimate)} vs ${fmt(s.actual)}`).join('; '))

  parts.push(
    '',
    'Update the list:',
    '- Mark a step done (status "done") if the finished work, the recent commits or the last update show it is complete (e.g. a commit that did it, or a successful update that typechecked and built).',
    '- Add new steps the work points to: follow-ups, loose ends, bugs, tests, docs. Never add something done or dismissed.',
    '- Steps written by the user: keep their title and detail exactly; you may only change rank, size, effort and estimate.',
    `- Rank the most valuable first${goalOf(project) ? ' (toward the project goal)' : ''}. At most ${MAX_OPEN} open steps; drop weak ones you added earlier.`,
    reordered ? '- The user put the current steps in this order by hand: keep their order, and put new steps after them unless clearly more urgent.' : null,
    '- title: a short header, at most 7 words. detail: one line, at most 20 words.',
    '- size: S, M, L or XL. effort: low, medium, high or xhigh (the worker effort that suits it).',
    `- model: the cheapest worker model that will still do it well: "opus", "sonnet" or "haiku" (${haikuEffortNote()}). ${modelGuide(SUGGEST_MODELS)} ${EFFORT_GUIDE}`,
    '- estimate: % of the 5-hour session limit the whole step will use, a number with 2 decimals, based on the usage reference (a step may need several agent runs, plus about 20% for the orchestrator).',
    '',
    'Reply with only this JSON, listing every open or newly done step:',
    '{"steps":[{"id":"existing id, or null for a new step","title":"...","detail":"...","size":"M","model":"sonnet","effort":"high","estimate":1.25,"status":"open"}]}'
  )
  return parts.filter((line) => line !== null).join('\n')
}

// Apply the review's answer (see mergeReview). Returns a short description of what changed.
function merge(project: Project, state: NextStepsState, out: ReviewStep[]): string {
  const changes = mergeReview(state, out, {
    now: Date.now(),
    newId: randomUUID,
    estimate: (o) => (o.estimate === null || o.estimate === undefined ? estimateFor(o.effort, o.size, o.model) : round2(o.estimate)),
    recordActual: (step) => recordActual(project, state, step),
    maxOpen: MAX_OPEN,
    known: archivedTitles(project.id)
  })
  state.steps = closedLast(state.steps)
  return changes
}

// Settings for the review call: no extended thinking, which would otherwise
// be most of its cost. A file rather than inline JSON, because an npm-installed
// claude runs through cmd.exe, which mangles quotes.
function reviewSettings(): string {
  const file = path.join(app.getPath('userData'), 'next-steps-review-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

let queue: Promise<unknown> = Promise.resolve() // one review at a time across projects
const again = new Set<string>() // asked to review again while one was running

export async function reviewNextSteps(projectId: string, trigger: 'auto' | 'manual'): Promise<NextStepsState> {
  if (reviewing.has(projectId)) {
    again.add(projectId)
    return getNextStepsView(projectId)
  }
  const project = findProject(projectId)
  reviewing.add(projectId)
  changed(projectId)
  const run = queue.then(() => runReview(project, trigger))
  queue = run.catch(() => {})
  try {
    await run
  } finally {
    reviewing.delete(projectId)
    changed(projectId)
    if (again.delete(projectId)) reviewNextSteps(projectId, 'auto').catch(() => {})
  }
  return getNextStepsView(projectId)
}

async function runReview(project: Project, trigger: 'auto' | 'manual'): Promise<void> {
  await refreshReference().catch(() => {}) // fresh usage figures for estimates and actuals
  const state = getNextSteps(project.id)
  const since = lastReviewAt(state)
  const a = getActivity(project.id)
  const prompt = buildPrompt(project, state, a, since, await gitSummary(project.path, since))
  const review: NextStepsReview = { at: Date.now(), trigger, ok: false, model: REVIEW_MODEL }
  try {
    const raw = await runModel({
      kind: 'Next steps review',
      projectId: project.id,
      cwd: project.path,
      timeoutMs: 120_000,
      input: prompt,
      // Haiku off or out of reach: the next dearer switched-on Claude model, and the tab says so (REPO-30).
      onModelChoice: noteFallback(review),
      args: [
        '-p',
        '--safe-mode',
        '--model',
        REVIEW_MODEL,
        '--settings',
        reviewSettings(),
        '--system-prompt',
        SYSTEM,
        '--tools',
        '',
        '--no-session-persistence',
        '--output-format',
        'json'
      ]
    })
    const result = JSON.parse(raw)
    recordHelperUsage(project.id, 'next steps review', result) // the Costs tab counts it (no transcript is left)
    review.costUsd = typeof result.total_cost_usd === 'number' ? result.total_cost_usd : undefined
    const models = Object.entries(result.modelUsage ?? {}) as [string, any][]
    // On a ChatGPT sign-in (runModel.ts): its Codex model, and no Claude figures.
    const onCodex = engineModelOf(result)
    if (onCodex) review.model = onCodex
    if (models.length) {
      review.model = models.map(([name]) => name).join(', ')
      review.tokens = models.reduce(
        (sum, [, m]) => sum + (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0),
        0
      )
    }
    if (review.costUsd !== undefined) {
      const percent = costPercent(review.costUsd)
      if (percent !== undefined) review.percent = Math.round(percent * 10000) / 10000
    }
    if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
    const text: string = String(result.result ?? '')
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
    const parsed = ReviewOut.safeParse(JSON.parse(json))
    if (!parsed.success) throw new Error('The review returned steps in the wrong shape.')
    updateNextSteps(project.id, (s) => {
      review.changes = merge(project, s, parsed.data.steps)
      review.ok = true
      s.reviews = [review, ...s.reviews].slice(0, MAX_REVIEWS)
    })
  } catch (e) {
    review.error = (e as Error).message.slice(0, 300)
    updateNextSteps(project.id, (s) => {
      s.reviews = [review, ...s.reviews].slice(0, MAX_REVIEWS)
    })
    if (trigger === 'manual') throw new Error(`Review failed: ${review.error}`)
  }
}

// ---- The orchestrator's Next steps tools (nextStepsToolCore.ts) ----
// The same store and list changes as the tab; each change is pushed to the
// tab and noted in the project's chat.

setNextStepsToolHandlers(
  createNextStepsToolHandlers({
    get: (projectId) => {
      const state = getNextSteps(projectId)
      return { ...state, ...archivedView(projectId, state) }
    },
    update: (projectId, change) => void updateNextSteps(projectId, change),
    changed: (projectId) => void changed(projectId),
    notice: (projectId, text) => postNotice(projectId, text),
    review: (projectId) => reviewNextSteps(projectId, 'manual'),
    estimate: estimateFor,
    recordActual: (projectId, state, step) => recordActual(findProject(projectId), state, step),
    now: Date.now,
    newId: randomUUID,
    get maxClosed() {
      return maxClosed()
    },
    archived: archivedSteps
  })
)
