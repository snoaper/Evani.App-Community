// What each project's orchestrator and its worker agents are doing, built from
// Claude Code's hook events. This feeds the Threads tab. It also enforces the
// project folder lock: a file write outside the project folder is blocked
// until you allow that folder.

import fs from 'node:fs'
import path from 'node:path'
import { app, type WebContents } from 'electron'
import type { AgentRun, AppState, EndedHow, Project, ProjectActivity, ThreadArchive, ThreadState } from '../shared/types'
import { nextRememberedReview } from '../shared/rememberedReview'
import { workerPolicyOf, workerSwitchedNote, userRoster, workerRunOf } from '../shared/workers'
import { userWorkerAccount, userWorkerModel } from '../shared/modelDefaults'
import { qqRoundsOf } from '../shared/qqLoop'
import { keepFinalReport } from '../shared/finalReport'
import { formReportOf } from '../shared/reportForm'
import { applyArchive, closeArchivedRuns, restoreThread } from './threadTidyCore'
import { FAIL_WHY, archivesThread, stopMarks, stoppedLabel, stoppedWhy, unfinishedPlan, type StoppedBy, type WorkerEnd } from '../shared/workerEnd'
import { stopWhyOf } from '../shared/stopBy'
import { isTabHelper } from '../shared/tabHelper'
import { getState, logStateEvent, setProjectSession, updateState } from './store'
import { loadActivityFile, olderCopyNote } from './activityFileCore'
import { fullAccessOn } from '../shared/fullAccess'
import { withoutGrant } from '../shared/editGrant'
import { accountOf } from './accountDirs'
import { describeChromeTool, isChromeTool } from '../shared/chrome'
import { toolGate } from './toolGate'
import { cleanPlan, milestonePhase, stampMilestones, type MilestonePlan, type ParentPlanRetirementReason } from '../shared/milestones'
import { planTickNote } from '../shared/planTick'
import { sameHint, type StepHint } from '../shared/stepHint'
import { groupThreads, linkFor, threadOf } from '../shared/threadChain'
import { appHandoverFor, briefNorm, EXPECT_MS, type ExpectedCarryOn, type LinkVia } from '../shared/adminJobChain'
import { randomBytes as handoverIdBytes } from 'node:crypto'
import { TAB_CONTINUES_WHY } from '../shared/tabParent'
import { CARRY_ON_WORDS, namedHandover, unlinkedCarryOnNote, type CarriedOnHow } from '../shared/carriedOn'
import { inheritedArchive, ownerArchived } from '../shared/ownerArchive'
import { liftLine, stopLiftTargets, type LiftCard } from '../shared/ownerStopLift'
import { carryOnStartLiftsStop } from '../shared/stopUndo'
import { archivedKeySet } from '../shared/archiveKey'
import { resortTopics, startTopic } from '../shared/threadTopics'
import { resortSplitSeries } from './requestResortCore'
import { carriedPlan, delegatedPlanChanges, retireParentPlan } from './planCore'
import { handoverPoint, phaseMarkFor } from '../shared/handoverMark'
import { track } from './lagWatchCore'
import { keepUnreadableCopy } from './atomicWriteCore'
import { createSameSave, type SaveMark } from './sameSaveCore'
import { createSaveQueue } from './saveQueueCore'
import { QUIT_SAVE_MS, saveThread } from './saveThreadCore'
import { setThreadChoice } from '../shared/workerAccount'
import { sentWorkerChanged } from './sentMessageBridge'
import { ActivityDiffer } from '../shared/activityDelta'
import { requestMarkOf, scheduledTurn, submittedRequestForJob, takeContinuationPredecessor, turnPartsOf } from './completionRequestBridge'
import { requestInProject } from '../shared/submittedRequest'
import { launchPadTokenOf } from '../shared/launchPad'
import { sameTaskCarryOn } from '../shared/requestMatch'
import { workerPauses } from './workerPause'
import { keptOnHost } from './ownSessionWorkers'
import { applyNeverStarted } from './ghostWorkerCore'
import { noteKeptHelpers } from './helperHostKept'
import { mayPause, WAITING_OWN_WORK } from './workerPauseCore'
import { nextHistoryFrom, RUNS_KEPT } from '../shared/promptGroups'
import { helperWritable } from './workerAccountCore'
import { fileCopyFolderOf } from './fileDeskEntry'
import { countPendingLaunches, launchOrigin, matchLaunch, PENDING_TASK_MS, pruneLaunches, settleLaunches } from '../shared/pendingTasks'
import { ticketIn, type BoundBy } from '../shared/startPacket'
import { bindRun, namedTaskHead, startContext, startDrives, startQQ, type StartContext } from './startBinding'
import { expandHookInput } from './carryOnRef'
import { keepFirstBrief, keepRootBrief } from './taskBriefs'
import { jobPermissionOf, requestCeoStands, startMarkFor, stricterMark, unreadMark } from '../shared/jobPermission'
import { issueWorkerModelJob } from './workerModelJobs'

// The same limit the Threads tab reads to tell aged-out history from lost history (promptGroups.ts).
const MAX_RUNS = RUNS_KEPT
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']

const activity = new Map<string, ProjectActivity>()
// The monitor only inspects loaded jobs. Opening it must never synchronously hydrate every project.
export const loadedActivity = (projectId: string): ProjectActivity | undefined => activity.get(projectId)
// Tasks the orchestrator has handed out but whose agent hasn't started yet (with
// the prompt, to link a fresh worker to the thread it carries on: threadChain.ts).
// `at`: when it was handed out. One whose agent never started (the call was refused) is
// dropped after PENDING_TASK_MS, so it can't give a later worker the wrong title or thread.
// `by`: who handed it out; `settled`: that caller's turn has ended since (src/shared/pendingTasks.ts).
// `start`: the start's context for its ids (Stage 5 S3, startBinding.ts), made at the start call.
// `requestById`: Evani.App's own code gave the start its request by id (a tab's column, a job from the other PC, a
// helper picked back up), never the turn's guess (CEO mode per job: permissionMarkForStart).
const pendingTasks = new Map<string, { worker: string; task: string; prompt: string; at: number; by?: string; settled?: true; workerModelJob?: string; submittedRequest?: AgentRun['submittedRequest']; requestById?: true; qqTaskId?: string; model?: string; modelProvider?: AgentRun['modelProvider']; start?: StartContext; origin?: 'tab' }[]>()

// ---- Evani.App's own hand-over records (SAFE-33, src/shared/adminJobChain.ts; R2-M1 of the second review) ----
// Made only by Evani.App's own hand-over code of one worker (addinHooks.ts: a worker or model switch, a full memory;
// askFirstControl.ts: the owner's ask-first Yes), never from a brief's words; one per worker handed over, used once by
// the start that matches it exactly (it alone may take the job's owner-approved admin yes), dropped after EXPECT_MS.
// In memory only: a carry-on after a restart asks the owner again.
const expectedCarryOns = new Map<string, ExpectedCarryOn>()
const expectKey = (projectId: string, fromId: string): string => `${projectId}\u0000${fromId}`

/**
 * Evani.App hands `fromId` over: the one carry-on that may take its job's admin yes. `brief`: the carry-on brief
 * Evani.App wrote for it; `workers`: the worker types it may start as; `by`: who starts it (the orchestrator from
 * Evani.App's notice, or Evani.App itself, which then passes the returned id to startOwnSessionRun). Undefined: no such
 * run, or a custom tab's helper (its tab restarts it, and a tab never passes a yes on).
 */
export function expectAppCarryOn(projectId: string, fromId: string, o: { how: ExpectedCarryOn['how']; brief: string; workers: readonly (string | null | undefined)[]; by: ExpectedCarryOn['by']; now?: number }): string | undefined {
  const run = getActivity(projectId).runs.find((r) => r.id === fromId)
  const brief = briefNorm(o.brief)
  if (!run || run.tabHelper || !brief) return undefined
  const now = o.now ?? Date.now()
  for (const [k, e] of expectedCarryOns) if (now - e.at > EXPECT_MS) expectedCarryOns.delete(k)
  const id = `ho-${handoverIdBytes(9).toString('hex')}`
  const workers = [...new Set(o.workers.filter((w): w is string => typeof w === 'string' && !!w.trim()))]
  expectedCarryOns.set(expectKey(projectId, fromId), {
    id, from: fromId, how: o.how, task: run.task, workers: workers.length ? workers : [run.worker], brief, by: o.by, at: now,
    ...(run.workerModelJob ? { job: run.workerModelJob } : {}),
    ...(run.submittedRequest?.submissionId ? { request: run.submittedRequest.submissionId } : {})
  })
  return id
}
const expectedCarryOn = (projectId: string, fromId: string | undefined): ExpectedCarryOn | undefined => (fromId ? expectedCarryOns.get(expectKey(projectId, fromId)) : undefined)
const useExpectedCarryOn = (projectId: string, fromId: string): void => void expectedCarryOns.delete(expectKey(projectId, fromId))
/** Whether Evani.App's own hand-over record of `fromId` still waits for its carry-on (src/shared/adminJobChain.ts adminJobEndedRuns). */
export function appCarryOnAwaited(projectId: string, fromId: string, now = Date.now()): boolean {
  const e = expectedCarryOn(projectId, fromId)
  return !!e && now >= e.at && now - e.at <= EXPECT_MS
}
/** For tests: forget every hand-over record. */
export function clearExpectedCarryOnsForTests(): void { expectedCarryOns.clear() }

let workerModelSource: ((project: Project) => Pick<AgentRun, 'model' | 'modelProvider'>) | undefined
export function setWorkerModelSource(source: NonNullable<typeof workerModelSource>): void { workerModelSource = source }
export { PENDING_TASK_MS }
// Launches still on their way for a request: a refused Agent call (or one whose caller's turn has
// ended) no longer reads as "Child launches are still pending".
export function pendingPromptDelegations(request: import('../shared/submittedRequest').SubmittedRequest): number {
  return countPendingLaunches(pendingTasks.get(request.projectId) ?? [], request, Date.now())
}
let ui: WebContents | null = null

export function setActivityUi(webContents: WebContents): void {
  ui = webContents
  differ.forget() // a new window starts from whole records
}

// The window gets what changed (src/shared/activityDelta.ts); the phones still get the whole record.
const differ = new ActivityDiffer()
let mirror: ((projectId: string, activity: ProjectActivity) => void) | null = null
export function setActivityMirror(fn: ((projectId: string, activity: ProjectActivity) => void) | null): void {
  mirror = fn
}
// The window's copy doesn't fit an update (it reloaded, or missed one): the next one goes whole.
export function resyncActivity(projectId: string): void {
  differ.reset(projectId)
  sendToUi(projectId)
}

// Others that want to hear about hook events after they're applied (e.g. Next
// steps, which reviews its list once work has finished).
type HookListener = (project: Project, event: string, activity: ProjectActivity, input: any) => void
const hookListeners: HookListener[] = []
export function onHookEvent(listener: HookListener): void {
  hookListeners.push(listener)
}

// ---- Storage (userData/activity/<project id>.json) ----

const fileFor = (projectId: string) => path.join(app.getPath('userData'), 'activity', `${projectId}.json`)

// Whether a run in an already loaded project is on this account now, or ended within graceMs (never loads a project's
// threads from disk: a project with a live run is loaded). For the OpenAI daily credit count (codexCreditGuard.ts).
export function runOnAccountRecently(account: string, now: number, graceMs: number): boolean {
  for (const a of activity.values()) if (a.runs.some((r) => r.account === account && (!r.endedAt || now - r.endedAt < graceMs))) return true
  return false
}

export function getActivity(projectId: string): ProjectActivity {
  let a = activity.get(projectId)
  if (!a) {
    let retiredParent = false
    try {
      // A damaged file (zero bytes after a power cut, cut short) is set aside and logged, and the last good
      // copy loads instead (activityFileCore.ts); an empty list only when there is no good copy at all.
      const loaded = loadActivityFile<ProjectActivity>(fileFor(projectId), logStateEvent)
      if (!loaded.saved) throw new Error('no saved threads')
      a = loaded.saved
      // Never silently older: when the newest copy couldn't be read and an older one loaded, the owner is told how old.
      const older = olderCopyNote(loaded)
      if (older) tellOlderCopy(projectId, older)
      // Anything still "running" from a previous app session was interrupted
      // (a job you paused on its own still waits for Resume: jobPause.ts). It ended at
      // its last step, and says so (a resume reopens it: SubagentStart below).
      // Not a helper the helper host kept running through the restart: it is working, and is taken back (helperHostKept.ts).
      noteKeptHelpers()
      for (const run of a.runs) {
        if (run.endedAt || run.paused || keptOnHost(run.id)) continue
        run.endedAt = run.lastAt ?? run.startedAt
        run.endedHow = 'interrupted'
        run.now = undefined
        // A worker cut short this way is picked back up (workerResume.ts start-up pass).
        if (!run.sessionId && run.worker !== 'app-studio' && run.end?.kind !== 'stopped') run.end = { ...run.end, kind: 'failed', failure: run.end?.failure ?? 'lost', reason: run.end?.reason ?? FAIL_WHY.lost, at: run.end?.at ?? run.endedAt }
      }
      a.waiting = []
      // Milestone plans that no longer look right are dropped, never a crash (src/shared/milestones.ts).
      for (const run of a.runs) if (run.plan) run.plan = cleanPlan(run.plan)
      // Threads archived before archiving closed their help request and plan steps: close them now (nothing deleted).
      closeArchivedRuns(a.runs)
      if (a.orchestratorPlan) a.orchestratorPlan = cleanPlan(a.orchestratorPlan)
      a.retiredOrchestratorPlans = Array.isArray(a.retiredOrchestratorPlans) ? a.retiredOrchestratorPlans.flatMap((entry) => {
        const plan = cleanPlan(entry?.plan)
        return plan && Number.isFinite(entry.retiredAt) && ['restored', 'delegated', 'turn-ended', 'new-turn', 'session-ended'].includes(entry.reason) ? [{ ...entry, plan }] : []
      }) : []
      // No parent execution survives the process that owned it. independent was
      // a delegation exception, never proof of execution after a restart.
      retiredParent = retireParentPlan(a, 'restored', Date.now())
      // Threads saved before topics: each gets its inferred topic once, saved alongside (threadTopics.ts
      // resortTopics, topicFrom 'resort'). Their request and thread links are left exactly as they were.
      if (resortTopics(groupThreads(a.runs), Date.now()) > 0) retiredParent = true
      // Helpers started together for one piece of work but split across two requests by the old launch
      // binding rejoin one request (requestResortCore.ts; each keeps its old one in requestMovedFrom).
      // Its own try: a fault here must never send the saved list down the unreadable-file path below.
      try {
        if (resortSplitSeries(a.runs, Date.now(), archivedKeySet(getState().projects.find((p) => p.id === projectId)?.promptArchives)).length) retiredParent = true
      } catch { /* left as saved */ }
      // How far back the saved list is whole (promptGroups.ts nextHistoryFrom): a list saved full before the mark
      // existed gets it now, so a later removal can't make older requests' helpers look lost.
      const from = nextHistoryFrom(Number.isFinite(a.historyFrom) ? a.historyFrom : undefined, a.runs)
      if (from !== a.historyFrom) { a.historyFrom = from; if (from === undefined) delete a.historyFrom; else retiredParent = true }
    } catch {
      // There but unreadable: kept aside before an empty list is saved over it.
      keepUnreadableCopy(fileFor(projectId))
      a = { runs: [], waiting: [] }
    }
    activity.set(projectId, a)
    if (retiredParent) changed(projectId) // persist migration even if no later hook arrives
  }
  return a
}

const saveTimers = new Map<string, NodeJS.Timeout>()
// When each waiting save is due (Date.now ms): a change that matters sooner brings it forward.
const saveDue = new Map<string, number>()
// Saved within this long of a change (at most once a second).
const SAVE_MS = 1000
// A worker's step alone (what it is doing now, its step count, the files it touched, its last step's time) waits up to
// this long instead: those change on every tool call, and each save rewrites the whole multi-MB file (disk-writes job,
// 7 Dec 2026: about 8 rewrites of 3.6 MB a minute while helpers worked). Anything else (a thread starting, ending, its
// plan, a Stop) still saves within SAVE_MS and takes the step along. A crash in between loses only those step details:
// the thread itself, its plan and its ending were already on disk.
export const PROGRESS_SAVE_MS = 15_000
function saveSoon(projectId: string, ms: number): void {
  const at = Date.now() + ms
  const t = saveTimers.get(projectId)
  if (t && (saveDue.get(projectId) ?? 0) <= at) return
  if (t) clearTimeout(t)
  saveDue.set(projectId, at)
  saveTimers.set(projectId, setTimeout(() => save(projectId), ms))
}
// `flushed`: quitting has begun (flushActivity): from then on every save is written at once and waited for.
let flushed = false
// What each project's file last held as this process saved it: an unchanged activity isn't written again
// (every rewrite of this multi-MB file is scanned again by Windows Defender: sameSaveCore.ts).
const sameSave = createSameSave()
// The save thread's id of the newest write whose contents sameSave remembers (an older one finishing late mustn't
// replace it).
const markedWrite = new Map<string, number>()
const noteSaved = (projectId: string, id: number, mark: SaveMark): void => {
  if ((markedWrite.get(projectId) ?? 0) > id) return
  markedWrite.set(projectId, id)
  sameSave.savedMark(projectId, mark)
}

const snapshot = (a: ProjectActivity): string =>
  JSON.stringify({ runs: a.runs.slice(0, MAX_RUNS), waiting: [], ...(a.historyFrom !== undefined ? { historyFrom: a.historyFrom } : {}), ...(a.orchestratorPlan ? { orchestratorPlan: a.orchestratorPlan } : {}), ...(a.retiredOrchestratorPlans?.length ? { retiredOrchestratorPlans: a.retiredOrchestratorPlans } : {}), ...(a.orchestratorQQ ? { orchestratorQQ: a.orchestratorQQ } : {}), ...(a.tidied ? { tidied: a.tidied } : {}) })

// A plain note for the owner in a project's chat (index.ts wires it): its thread list fell behind on disk and caught
// up again, or it loaded an older copy at start. Every episode is also logged (logs/settings-recovery.log).
type RecordsNote = (projectId: string, text: string, tone: 'info' | 'error') => void
let recordsNote: RecordsNote | null = null
export function setRecordsNote(fn: RecordsNote | null): void { recordsNote = fn }
// The start-up note that an older copy loaded, kept until the project's chat is there to show it (index.ts takes it
// when the chat opens; shown at once when it is already open).
const olderCopyNotes = new Map<string, string>()
let chatOpen: ((projectId: string) => boolean) | null = null
export function setRecordsChatOpen(fn: ((projectId: string) => boolean) | null): void { chatOpen = fn }
function tellOlderCopy(projectId: string, text: string): void {
  if (chatOpen?.(projectId) && recordsNote) recordsNote(projectId, text, 'error')
  else olderCopyNotes.set(projectId, text)
}
export function takeOlderCopyNote(projectId: string): string | null {
  const text = olderCopyNotes.get(projectId) ?? null
  olderCopyNotes.delete(projectId)
  return text
}
const howLong = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 3_600_000)} hours`)
// Test instances only: a shorter "late".
const lateMsFor = (): number | undefined => {
  const v = Number(process.env.EVANI_RECORDS_SAVE_LATE_MS)
  return process.env.VIBEDECK_HEADLESS === '1' && v > 0 ? v : undefined
}

// Each project's background saves (saveQueueCore.ts), written on the app's save thread (saveThreadCore.ts): one write
// under way at a time and, behind it, only "save again", never a queue of old copies; the JSON is made when its write
// starts, so it is always the newest. Lost records, 16 Nov 2026: each save queued its own 2.2 MB copy behind the one
// before; with the engine freezing 10–20 s at a time the file on disk fell two hours behind and the copies filled the
// memory until the engine crashed. A write the drive holds for minutes now holds nothing but its own thread.
const saves = createSaveQueue<string>({
  snapshot: (projectId) => snapshot(getActivity(projectId)),
  write: (projectId, json) => {
    if (sameSave.same(projectId, json)) return Promise.resolve(false)
    const mark = sameSave.mark(json)
    // Flushed to the disk before the rename (power cut 12 Nov 2026: activityFileCore.ts).
    const w = saveThread().write(fileFor(projectId), json, { durable: true })
    return w.done.then((r) => {
      if (!r.ok) throw Object.assign(new Error(r.error ?? 'not saved'), r.code ? { code: r.code } : {})
      noteSaved(projectId, w.id, mark)
      return true
    })
  },
  onError: (projectId, e, failures) => {
    // Tried again shortly with the newest JSON (a Stop must reach the disk, not wait for the next change: the review's C-R9).
    if (failures === 1 || failures % 10 === 0) logStateEvent('records-save-failed', { projectId, failures, error: String((e as Error)?.message ?? e).slice(0, 200) })
  },
  onLate: (projectId, late) => {
    logStateEvent('records-save-late', { projectId, behindMs: late.ms, failures: late.failures, writing: late.writing, ...(late.error ? { error: late.error } : {}) })
    recordsNote?.(projectId, `Evani.App is behind on saving this project's list of helpers and threads: the copy on disk is ${howLong(late.ms)} old${late.error ? ' (saving keeps failing)' : ' (the drive is slow to take it)'}. If Evani.App closed now, the newest changes would be lost. It keeps trying and says here when it has caught up.`, 'error')
  },
  onCaughtUp: (projectId, { lateMs }) => {
    logStateEvent('records-save-caught-up', { projectId, lateMs })
    recordsNote?.(projectId, "Evani.App has caught up on saving this project's list of helpers and threads.", 'info')
  },
  ...(lateMsFor() ? { lateMs: lateMsFor() } : {})
})
// A frozen or failing save is noticed even when nothing else changes.
const lateCheck = setInterval(() => saves.check(), 10_000)
lateCheck.unref?.()

// How far behind a project's thread list is on disk (null: up to date). For the health log and tests.
export function recordsSaveBehind(projectId: string): { ms: number; failures: number } | null {
  const b = saves.behind(projectId)
  return b ? { ms: b.ms, failures: b.failures } : null
}

function save(projectId: string): void {
  if (flushed) return saveNow(projectId) // quitting: straight to disk
  saveTimers.delete(projectId)
  saveDue.delete(projectId)
  saves.request(projectId)
}

// Quitting: the newest copy is written on the save thread (behind any write still under way, so it lands last) and
// waited for, at most `limitMs` (QUIT_SAVE_MS): a drive that holds the write can't hold the quit for long. If it
// would not take it in time, that is logged in plain words; the file on disk stays whole (an earlier save).
function saveNow(projectId: string, limitMs = QUIT_SAVE_MS): void {
  saveTimers.delete(projectId)
  saveDue.delete(projectId)
  saves.settled(projectId)
  const json = snapshot(getActivity(projectId))
  // Skipped only when nothing is on its way: a write under way may hold other contents and would land last.
  if (!saves.writing(projectId) && sameSave.same(projectId, json)) return
  const mark = sameSave.mark(json)
  const thread = saveThread()
  const w = thread.write(fileFor(projectId), json, { durable: true })
  const started = Date.now()
  const r = thread.waitSync(w.id, limitMs)
  if (r === 'written') return noteSaved(projectId, w.id, mark)
  const waited = Date.now() - started
  logStateEvent(r === 'timeout' ? 'records-save-quit-timeout' : 'records-save-quit-failed', {
    projectId,
    waitedMs: waited,
    note: r === 'timeout'
      ? `Evani.App closed before the drive took the newest save of this project's threads (waited ${howLong(waited)}); the copy on disk is the one saved before it.`
      : "Evani.App couldn't save this project's threads while closing; the copy on disk is the one saved before it."
  })
}

// Others that want to know whenever a project's activity changes (attention.ts:
// each blocked write is a "needs you" item until it's allowed or dismissed).
// Each runs labelled for the lag watch (lagWatchCore.ts), so a slow one is named in the health log.
const changeListeners: { listener: (projectId: string, activity: ProjectActivity) => void; label: string }[] = []
export function onActivityChange(listener: (projectId: string, activity: ProjectActivity) => void, label?: string): void {
  changeListeners.push({ listener, label: `activity change: ${label || listener.name || `listener ${changeListeners.length + 1}`}` })
}

// The window hears about a project's activity at most once every SEND_MS: the
// first change goes at once, later ones in that stretch go together at its end
// (always the latest, whole). A busy project fires many hook events a second,
// and each send copies the whole activity (hundreds of KB) across to the window.
const SEND_MS = 250
const sendTimers = new Map<string, { timer: NodeJS.Timeout; pending: boolean }>()

// Stage 5 S2 (jobReaders.ts, switch jobs.readers): the job record's views ride on every activity update, so the
// window's rows, chips and thread view and the phone get a job's state and its runs in one message, at once.
type JobsFor = (projectId: string, a: ProjectActivity) => ProjectActivity['jobs']
let jobsFor: JobsFor | null = null
let jobsSent: ((projectId: string) => void) | null = null
export function setActivityJobs(fn: JobsFor | null, sent: ((projectId: string) => void) | null = null): void {
  jobsFor = fn
  jobsSent = sent
}
// Stage 5b C6 (fileDesk.ts, switch files.view on): the files each job holds ride along with the job views.
type FilesFor = (projectId: string) => NonNullable<ProjectActivity['jobs']>['files']
let filesFor: FilesFor | null = null
export function setActivityFiles(fn: FilesFor | null): void {
  filesFor = fn
}
// What the window and the phone are given: the activity, with the record's views when they ride along.
export function activityForViews(projectId: string): ProjectActivity {
  const a = getActivity(projectId)
  let jobs: ProjectActivity['jobs']
  try { jobs = jobsFor?.(projectId, a) } catch { jobs = undefined }
  if (jobs && filesFor) {
    try {
      const files = filesFor(projectId)
      if (files) jobs = { ...jobs, files }
    } catch { /* the job rows are drawn without their files */ }
  }
  return jobs ? { ...a, jobs } : a
}
// A job's record changed: the window and the phone hear it now (with the usual SEND_MS coalescing).
export const nudgeActivity = (projectId: string): void => sendToUi(projectId)

function sendToUi(projectId: string): void {
  const held = sendTimers.get(projectId)
  if (held) {
    held.pending = true
    return
  }
  if (ui && !ui.isDestroyed()) {
    const a = activityForViews(projectId)
    // EVANI_ACTIVITY_WHOLE=1: always whole, as before (a comparison run of scripts/pointer-lag-live.mjs).
    if (process.env.EVANI_ACTIVITY_WHOLE === '1') differ.reset(projectId)
    const s = differ.diff(projectId, a)
    if (s.kind === 'full') ui.send('activity:update', projectId, a, s.seq)
    else {
      ui.send('activity:delta', projectId, s.delta)
      mirror?.(projectId, a)
    }
    jobsSent?.(projectId)
  }
  const slot = {
    pending: false,
    timer: setTimeout(() => {
      sendTimers.delete(projectId)
      if (slot.pending) sendToUi(projectId)
    }, SEND_MS)
  }
  sendTimers.set(projectId, slot)
}

// Test instances only (scripts/pointer-lag-live.mjs): a worker reports, as its hooks do: the newest
// threads' last-seen time moves on and the window hears it through the usual path.
if (process.env.VIBEDECK_HEADLESS === '1')
  (globalThis as Record<string, unknown>).__vibedeckActivityTest = {
    touch: (projectId: string): number => {
      const a = getActivity(projectId)
      const now = Date.now()
      for (const r of a.runs.slice(0, 3)) r.lastAt = now
      changed(projectId)
      return a.runs.length
    },
    // scripts/load-stall-check.mjs: a helper's hook event, through the same entry a live session's hooks use. Returns
    // the project (the check hands the same step to the file record too: fileDeskEntry.ts), or null.
    hook: (projectId: string, input: Record<string, unknown>): Project | null => {
      const project = getState().projects.find((p) => p.id === projectId)
      if (!project) return null
      handleHook(project, input)
      return project
    }
  }

// `progress`: only a worker's step changed (PROGRESS_SAVE_MS); the window still hears at once.
function changed(projectId: string, progress = false): void {
  sentWorkerChanged(projectId)
  const a = getActivity(projectId)
  for (const { listener, label } of changeListeners) {
    try {
      track(label, () => listener(projectId, a))
    } catch {
      // A listener's problem mustn't break the activity.
    }
  }
  sendToUi(projectId)
  saveSoon(projectId, progress ? PROGRESS_SAVE_MS : SAVE_MS)
}

// Write any saves still waiting on their timer or still being written, now (before quitting), each waited for and all
// within QUIT_SAVE_MS together. From here on every save is written straight away.
export function flushActivity(): void {
  flushed = true
  const started = Date.now()
  for (const projectId of new Set([...saveTimers.keys(), ...saves.busy()])) {
    clearTimeout(saveTimers.get(projectId))
    try {
      saveNow(projectId, Math.max(0, QUIT_SAVE_MS - (Date.now() - started)))
    } catch {
      // Best effort while quitting.
    }
  }
}

// A fresh check's settled place for each finished thread (Verified, Committed, Done, Resolved), kept on its run so a
// restart shows it there until the session's own check comes in (src/shared/rememberedReview.ts). Saved quietly:
// what the screens show now is the check's own answer, so nothing needs telling. Returns how many runs changed.
export function rememberReviewStates(projectId: string, states: Readonly<Record<string, { state: ThreadState } | undefined>>, now = Date.now()): number {
  let n = 0
  for (const r of getActivity(projectId).runs) {
    const next = nextRememberedReview(r, states[r.id]?.state, now)
    if (next === undefined) continue
    if (next === null) delete r.lastReview
    else r.lastReview = next
    n++
  }
  if (n) saveSoon(projectId, SAVE_MS)
  return n
}

export function setResolved(projectId: string, runId: string, resolved: boolean): ProjectActivity {
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (run) run.resolved = resolved
  changed(projectId)
  return getActivity(projectId)
}

// ---- Folder lock ----
// Writes outside the project folder (and any folders you've allowed) are
// denied. "Deny" is used rather than "ask" because Claude Code skips "ask" in
// bypass-permissions mode. The blocked write shows under "Waiting on you",
// where Allow adds its folder to the project's allowed folders.

function inside(folder: string, file: string): boolean {
  const rel = path.relative(path.resolve(folder), file)
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Stage 6 T2 (gateChain.ts): the orchestrator's own memory folder, which the one chain of checks lets it write in full
// while it drives (null otherwise, and for every worker): never "outside the project" for the folder lock then.
let ownNotesFolder: ((project: Project, agentId: unknown) => string | null) | null = null
export function setOwnNotesFolder(fn: typeof ownNotesFolder): void {
  ownNotesFolder = fn
}

// The Evani.commons Workshop's helpers: their own column's working copy in Evani.App's own copy of the blocks' code
// (commonsFlow.ts commonsHelperWritable, REPO-43). Set by customTabs.ts; empty for everyone else.
let commonsWritable: ((projectId: string, agentId: unknown) => string[]) | null = null
export function setCommonsWritable(fn: typeof commonsWritable): void {
  commonsWritable = fn
}

function outsideProject(project: Project, input: any): string | null {
  if (!WRITE_TOOLS.includes(input.tool_name)) return null
  // Full computer access (Settings > General) turns the lock off.
  if (fullAccessOn(getState().settings)) return null
  const target = input.tool_input?.file_path || input.tool_input?.notebook_path
  if (!target) return null
  const full = path.resolve(input.cwd || project.path, target)
  const notes = ownNotesFolder?.(project, input.agent_id)
  if (notes && inside(notes, full)) return null
  // The project's allowed folders as saved now (a session keeps the project it started with; a
  // folder allowed since, from any thread, counts at once).
  const live = getState().projects.find((p) => p.id === project.id) ?? project
  // A helper session's own extra folders (the Motion AI: another project its motion is about; workerAccountCore.ts), and
  // a helper's own copy of the project made by Evani.App (Stage 5b C5, outside the project: fileDeskEntry.ts).
  const copy = fileCopyFolderOf(project.id, input.agent_id)
  const allowed = [live.path, ...(live.allowedPaths ?? []), ...helperWritable(project.id, input.agent_id), ...(copy ? [copy] : []), ...(commonsWritable?.(project.id, input.agent_id) ?? [])]
  return allowed.some((folder) => inside(folder, full)) ? null : full
}

export function allowWaiting(projectId: string, waitingId: string): AppState {
  const a = getActivity(projectId)
  const item = a.waiting.find((w) => w.id === waitingId)
  a.waiting = a.waiting.filter((w) => w.id !== waitingId)
  changed(projectId)
  return updateState((s) => {
    const project = s.projects.find((p) => p.id === projectId)
    if (!project || !item?.path) return
    const folder = path.dirname(item.path)
    project.allowedPaths = [...new Set([...(project.allowedPaths ?? []), folder])]
  })
}

export function dismissWaiting(projectId: string, waitingId: string): ProjectActivity {
  const a = getActivity(projectId)
  a.waiting = a.waiting.filter((w) => w.id !== waitingId)
  changed(projectId)
  return a
}

// The saved state changed outside the window's own calls (a row archived by the orchestrator or by
// Evani.App itself, threadTidy.ts setPromptArchived): the window reloads it now, with the project's
// activity, so the Threads tab and list_threads agree at once (owner's report 2026-10-31).
export function notifyStateChanged(projectId?: string): void {
  if (ui && !ui.isDestroyed()) ui.send('state:changed')
  if (projectId) sendToUi(projectId)
}

// Also the folders you allowed edits in from an edit card (src/shared/editGrant.ts): the same list.
export function removeAllowedPath(projectId: string, folder: string): AppState {
  const state = updateState((s) => {
    const project = s.projects.find((p) => p.id === projectId)
    if (project) project.allowedPaths = withoutGrant(project.allowedPaths, String(folder ?? ''))
  })
  // Settings and the Threads panel both list them.
  if (ui && !ui.isDestroyed()) ui.send('state:changed')
  return state
}

// ---- A short line describing a tool call, for "what it's doing now" ----

export function describeTool(input: any): string {
  const t = input.tool_input || {}
  const file = (p?: string) => (p ? path.basename(p) : '')
  switch (input.tool_name) {
    case 'Read':
      return `Reading ${file(t.file_path)}`
    case 'Write':
      return `Writing ${file(t.file_path)}`
    case 'Edit':
    case 'MultiEdit':
      return `Editing ${file(t.file_path)}`
    case 'Bash':
    case 'PowerShell':
      return t.description || `Running ${String(t.command || '').slice(0, 80)}`
    case 'Grep':
      return `Searching for ${String(t.pattern || '').slice(0, 60)}`
    case 'Glob':
      return `Finding ${t.pattern || 'files'}`
    case 'WebFetch':
    case 'WebSearch':
      return `Looking up ${String(t.url || t.query || '').slice(0, 60)}`
    case 'Agent':
    case 'Task':
      return `Handed to ${t.subagent_type || 'an agent'}: ${t.description || ''}`
    case 'mcp__vibedeck__ask_user': // a "needs you" request (askUserCore.ts)
      return t.wait ? 'Waiting for your answer' : 'Asked you a question'
    case 'mcp__vibedeck__ask_orchestrator': // support from the orchestrator (askOrchestratorCore.ts)
      return t.wait ? 'I asked the orchestrator for support and am waiting for the answer' : 'Asked the orchestrator for support'
    case 'mcp__vibedeck__answer_worker':
      return "Answered a worker's request"
    case 'mcp__vibedeck__next_steps_list': // the Next steps tools (nextStepsToolCore.ts)
      return 'Reading Next steps'
    case 'mcp__vibedeck__next_steps_update':
      return 'Updating Next steps'
    case 'mcp__vibedeck__next_steps_review':
      return 'Reviewing Next steps'
    case 'mcp__vibedeck__deliver_file': // a finished file's delivery card (deliveryCardCore.ts, ASK-21)
      return `Handed you ${String(t.path || 'a file').split(/[\/]/).filter(Boolean).pop()?.slice(0, 80) ?? 'a file'}`
    case 'mcp__vibedeck__offer_handoff': // "Send to <project>" (handoffCore.ts)
      return `Offered to send your message to ${String(t.target_project || 'another project').slice(0, 60)}`
    case 'mcp__vibedeck__submit_plan': // its milestone plan (src/shared/milestones.ts)
      return 'Made its plan'
    case 'mcp__vibedeck__plan_update':
      return 'Updated its plan'
    case 'mcp__vibedeck__studio_review': // an app's before/after review in App Studio (appStudioReviewCore.ts)
      return `Opened ${t.app ? String(t.app).slice(0, 60) : 'the app'} for review in App Studio`
    default:
      // Claude in Chrome: "Opened localhost:5183", "Took a screenshot"...
      if (isChromeTool(input.tool_name)) return describeChromeTool(input.tool_name, t)
      return String(input.tool_name || '').replace(/^mcp__/, '')
  }
}

// ---- Hook events ----

// Labelled for the lag watch (lagWatchCore.ts): a slow hook event is named in the health log.
export function handleHook(project: Project, input: any): object {
  return track(`hook ${input?.hook_event_name}`, () => applyHook(project, input))
}

function applyHook(project: Project, input: any): object {
  const a = getActivity(project.id)
  const agentId: string = input.agent_id || 'orchestrator'
  const event: string = input.hook_event_name
  let reply: object = {}
  // Only a step's details changed (changed(…, progress)): set false by anything else this hook does.
  let progressOnly = false

  // Keep the orchestrator's conversation id current (it changes after /clear).
  if (!input.agent_id && input.session_id) setProjectSession(project.id, input.session_id)

  // Anything an agent does means it's no longer waiting on you (blocked writes
  // stay until you Allow or Dismiss them).
  if (event !== 'Notification') a.waiting = a.waiting.filter((w) => w.kind === 'blocked' || w.agentId !== agentId)

  if (event === 'PreToolUse') {
    // (A worker that must run on another usage account is refused here and started in a
    // session of its own instead: startOwnSessionRun below hands its task over.)
    if ((input.tool_name === 'Agent' || input.tool_name === 'Task') && !agentCallRefused?.(project, input)) {
      const list = pendingTasks.get(project.id) ?? []
      // Carry on by reference (ORCH-31): its record keeps the stored brief the fresh worker gets, not the one line.
      const ref = expandHookInput(project.id, input)
      const startPrompt = 'error' in ref ? input.tool_input?.prompt : (ref.input.tool_input as { prompt?: unknown } | undefined)?.prompt
      const p = getState().projects.find((p) => p.id === project.id) ?? project
      const w = userRoster(workerPolicyOf(p)).find((w) => w.name === input.tool_input?.subagent_type)
      const runtime = p.chatProvider ? workerModelSource?.(p) : undefined
      // A custom session pins every SDK model slot to its selected endpoint.
      // An Agent tool's legacy "haiku"/"sonnet" argument cannot change that.
      const model = p.chatProvider ? runtime?.model || p.chatProviderModel : input.tool_input?.model || (w ? workerRunOf(w).model : undefined)
      const parent = input.agent_id ? a.runs.find((r) => r.id === input.agent_id) : undefined
      // Stage 5 S3: its ids by the turn's request, a named job or task (a "Job:" / "Task:" line), or its parent;
      // on, they decide its request and permissions here; shadow, they are only recorded (startBinding.ts).
      const start = startContextSafe(project.id, { callId: input.tool_use_id, prompt: startPrompt, ...(parent ? { parent } : {}) }, a.runs)
      // A job or task named by id decides in shadow too (startBinding.ts byName), over the turn's pointer and the words.
      // So do the ids of a start in a turn the owner didn't open (startBinding.ts appTurn): never the pointers' request.
      const drives = startDrives(start) && !parent
      const qqTaskId = input.agent_id ? parent?.qqTaskId : drives ? startQQ(start, p.activeWorkerModelJob, p.activeQQTaskId) : p.activeQQTaskId
      const workerModelJob = parent ? parent.workerModelJob : drives ? start.token : p.activeWorkerModelJob
      const submittedRequest = parent ? parent.submittedRequest : drives ? start.request : submittedRequestForJob(project.id, workerModelJob, true, input.tool_input?.description) ?? null
      list.push({ worker: input.tool_input?.subagent_type || 'agent', task: input.tool_input?.description || 'Task', prompt: String(startPrompt ?? ''), at: Date.now(), by: agentId, workerModelJob, submittedRequest, qqTaskId, model, ...(runtime?.modelProvider ? { modelProvider: { ...runtime.modelProvider } } : {}), ...(start ? { start } : {}) })
      pendingTasks.set(project.id, list)
    }
    let run = a.runs.find((r) => r.id === agentId && !r.endedAt)
    // A worker woken by its own background work takes its next step with no SubagentStart: an end
    // recorded at its stop no longer holds (its thread is working, never blocked or Needs help).
    const ended = !run && input.agent_id ? a.runs.find((r) => r.id === agentId) : undefined
    if (ended && wokeAfterEnd(a.runs, ended)) {
      reopenWoken(ended)
      run = ended
    }
    // One that already handed over (or that a fresh worker carries on), woken the same way: its job
    // is the fresh worker's now, so it takes no more steps (two workers never work one thread at once).
    const handedOn = !run && !!ended && (!!ended.handedOver || a.runs.some((r) => r.continues === ended.id))
    // A step of a worker already running (or of the chat itself): no new worker, none woken, nothing refused.
    progressOnly = input.tool_name !== 'Agent' && input.tool_name !== 'Task' && !(run && run === ended) && !handedOn
    if (run) {
      workerPauses.woke(agentId)
      run.now = describeTool(input)
      run.steps++
      run.lastAt = Date.now()
    }
    // Remember who's editing which files, so the Git tab can tell what's still in progress.
    const written = WRITE_TOOLS.includes(input.tool_name) && (input.tool_input?.file_path || input.tool_input?.notebook_path)
    if (written) {
      const full = path.resolve(input.cwd || project.path, written)
      if (run) run.files = [...new Set([...(run.files ?? []), full])].slice(-200)
      else if (agentId === 'orchestrator') {
        a.orchestrator ??= { busy: true, files: [] }
        a.orchestrator.files = [...new Set([...a.orchestrator.files, full])].slice(-200)
      }
    }
    const outside = outsideProject(project, input)
    if (outside) {
      progressOnly = false
      a.waiting = a.waiting.filter((w) => w.path !== outside)
      a.waiting.unshift({
        id: input.tool_use_id || String(Date.now()),
        kind: 'blocked',
        agentId,
        time: Date.now(),
        text: `Blocked a write outside the project folder: ${outside}`,
        path: outside
      })
      reply = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `Evani.App's folder lock blocked writing ${outside}: it is outside this project's folder (${project.path}). ` +
            `Don't try to write it another way, such as with a shell command. Evani.App has already asked the user whether to allow ` +
            `that folder ("Allow folder"); if they allow it, you'll get a message saying so and can try again. Don't ask them about it ` +
            `again yourself; just mention in your reply or report that this write was blocked.`
        }
      }
    }
    if (handedOn) {
      reply = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: HANDED_ON_REFUSAL
        }
      }
    }
  } else if (event === 'SubagentStart' && a.runs.some((r) => r.id === agentId)) {
    // A finished worker resumed (SendMessage to it): the same thread works again.
    const run = a.runs.find((r) => r.id === agentId)!
    run.endedAt = undefined
    run.now = undefined
    run.resolved = false
    delete run.paused
    delete run.endedHow
    // Working again, but an archive stays (src/shared/ownerArchive.ts, "Every other archive holds too"): a helper woken
    // again (a custom tab's next round, its own turn re-fired, a message from the orchestrator) works on quietly in
    // Archived until someone restores it on purpose (Restore, thread_restore, Try again, your own message to it).
    // Working again itself: an earlier handover (and "finished some other way") no longer
    // describes it, so its own next report decides its delivery (promptGroups.ts childProgress).
    delete run.handedOver
    delete run.handedOverWhy
    delete run.finishedElsewhere
    delete run.carriedOnBy // it carries its own work on again (src/shared/carriedOn.ts)
    delete run.deliveryConfirmed // (deliveryRerun stays: the confirmation pass asks it once)
    delete run.researchReport // a research helper's next report is saved (and recorded) again
    delete run.check // its checks are worked out again when this turn ends
    run.startedAt = Date.now()
    // Stage 5 S3: a resumed helper keeps its job and task (its saved ids); one started before ids were kept
    // gets them now from its own records (its request, else its thread), never from the turn.
    if (!run.start) applyStart(project.id, a.runs, run, { self: true, bound: 'app' })
  } else if (event === 'SubagentStart') {
    // Match the agent to the oldest task handed to that worker (not one whose agent never started).
    const list = pruneLaunches(pendingTasks.get(project.id) ?? [], Date.now())
    pendingTasks.set(project.id, list)
    const i = matchLaunch(list, input.agent_type)
    const handed = i >= 0 ? list.splice(i, 1)[0] : null
    const task = handed ? handed.task : input.agent_type
    const run: AgentRun = { id: agentId, worker: input.agent_type || 'agent', task, steps: 0, startedAt: Date.now(), account: accountOf(project), qqDefaultCap: qqRoundsOf(getState().settings.qqRounds) }
    if (handed?.workerModelJob) run.workerModelJob = handed.workerModelJob
    if (handed && Object.hasOwn(handed, 'submittedRequest')) run.submittedRequest = handed.submittedRequest
    if (handed?.qqTaskId) run.qqTaskId = handed.qqTaskId
    // A Launch Pad release brief's one-time token: the release grant serves only that helper (launchPadGrantCore.ts).
    const releaseToken = launchPadTokenOf(handed?.prompt)
    if (releaseToken) run.launchPadToken = releaseToken
    const p = getState().projects.find((p) => p.id === project.id) ?? project
    const runtime = handed ?? (p.chatProvider ? workerModelSource?.(p) : undefined)
    if (runtime?.modelProvider) run.modelProvider = { ...runtime.modelProvider }
    const selectedWorker = userRoster(workerPolicyOf(p)).find((w) => w.name === run.worker)
    const model = runtime?.model || (p.chatProvider ? p.chatProviderModel : selectedWorker ? workerRunOf(selectedWorker).model : undefined)
    if (model) {
      run.model = model
      run.modelUserSelected = userWorkerModel({ ...p, activeWorkerModelJob: handed?.workerModelJob }, run.worker, model, p.chatProvider || run.account)
        || (!!p.chatProvider && !!p.chatModelUserSelected && p.chatProviderModel === model)
    }
    // Started on a model or effort switched off in Settings > Models: it runs on the nearest that's on; its thread says so.
    const modelNote = p.chatProvider ? undefined : workerSwitchedNote(run.worker, workerPolicyOf(project))
    if (modelNote) run.modelNote = modelNote
    // Automatic accounts moved it to another model or account for usage: the reason (workerRouteCore.ts).
    const routeNote = routeNoteOf?.(project.id, run.worker, task)
    if (routeNote) run.routeNote = routeNote
    // A fresh worker carrying on a thread (a handover, a pause, fresh hands): one thread
    // in Threads, and it starts from the plan of the worker before it.
    // A worker that handed over is carried on by the worker its handover note starts: a brand-new task
    // started meanwhile (nothing in common with it) is a thread of its own and leaves that place free.
    const predecessor = takeContinuationPredecessor(project.id, run.workerModelJob, run.worker, agentId, (id) => {
      const before = a.runs.find((r) => r.id === id)
      return !before?.handedOver || sameTaskCarryOn(task, before.task)
    })
    const previous = predecessor ? a.runs.find(r => r.id === predecessor && r.workerModelJob === run.workerModelJob && r.end?.kind !== 'stopped' && !r.archived && r.submittedRequest?.owner === run.submittedRequest?.owner) : undefined
    // Stage 5 S3 (on): a start that names a task ("Task: J12·T2", run_worker_on_account `task`) carries that task
    // on, by id, whatever its words (WORKERS-014).
    const namedHead = handed?.start?.mode === 'on' && !previous ? namedHeadSafe(project.id, a.runs, handed.start) : undefined
    const found = namedHead ? { continues: namedHead.id, continuesWhy: NAMED_TASK_WHY } : previous ? { continues: previous.id, continuesWhy: 'Continued the same original task' } : handed ? linkFor({ prompt: handed.prompt, task, newId: agentId, runs: a.runs, request: run.submittedRequest }) : {}
    // The orchestrator's carry-on often names the old helper only in its words, with no tag or link line (P1-R37): a
    // brief naming the exact id of a helper that handed over, that nobody carries on yet, carries it on all the same.
    const namedOld = !found.continues && handed ? namedHandover(handed.prompt, a.runs, agentId) : undefined
    const link = namedOld ? { continues: namedOld.id, continuesWhy: NAMED_HANDOVER_WHY } : found
    // A carry-on that links to nothing: its start reply says so (carryOnStartNote), so the orchestrator can link it by hand.
    if (!link.continues && handed && CARRY_ON_WORDS.test(String(handed.prompt ?? ''))) unlinkedStarts.push({ projectId: project.id, runId: agentId, task, at: Date.now() })
    if (link.continues) {
      Object.assign(run, link)
      const before = a.runs.find((r) => r.id === link.continues)
      // Evani.App's own hand-over of the same task (src/shared/adminJobChain.ts): the only link that carries a job's
      // owner-approved admin yes on (SAFE-33). Worked out before this run joins the request of the thread it continues.
      // Only against Evani.App's own record of handing that very worker over, used once (R2-M1); a tab's start never (R2-M2).
      const via: LinkVia = handed?.origin === 'tab' ? 'tab' : namedOld ? 'named-handover' : namedHead ? 'named-task' : previous ? 'continuation' : 'brief'
      const expected = expectedCarryOn(project.id, before?.id)
      const mark = appHandoverFor({ via, run, before, runs: a.runs, now: Date.now(), expected, prompt: handed?.prompt })
      if (mark) {
        run.appHandover = mark
        useExpectedCarryOn(project.id, mark.from)
      }
      // The run it carries on records who carries it on (src/shared/carriedOn.ts): calm, never unfinished or stuck.
      if (before) markCarriedOn(before, run.id, 'start')
      if (before) {
        // A carry-on joins the request of the thread it continues, whichever request was active when it started.
        if (requestInProject(before.submittedRequest, project.id, project.path) || (before.submittedRequest !== undefined && before.workerModelJob && before.workerModelJob === run.workerModelJob)) run.submittedRequest = before.submittedRequest
        run.qqDefaultCap = before.qqDefaultCap ?? before.qq?.cap ?? qqRoundsOf(undefined)
        run.qqRecommendation = before.qqRecommendation
      }
      // A worker switch you asked for is done once the new worker has started (src/shared/workerSwitch.ts).
      if (before?.switchTo) delete before.switchTo
      // Its thread carries on: an archived thread stays archived and the carry-on joins it there (inheritedArchive
      // below), whoever archived it, until someone restores it on purpose (src/shared/ownerArchive.ts).
      const plan = carriedPlan(before?.plan)
      if (plan) run.plan = plan
      // The usage account you chose for the thread goes with it (src/shared/workerAccount.ts).
      if (before?.accountChoiceProvenance && before.workerModelJob === run.workerModelJob) {
        run.accountChoice = before.accountChoice
        run.accountChoiceProvenance = before.accountChoiceProvenance
      }
      // Where the plan stood when it was handed over: the bar marks the spot. Its bar went on
      // from the thread's handshakes before it, so the spot does too (handoverMark.ts).
      const carried = before ? (threadOf(a.runs, before.id)?.segments ?? [before]).map((s) => s.handoverAt) : []
      const point = before && handoverPoint(before.plan, { now: run.startedAt, steps: before.steps, startedAt: before.startedAt, mark: before.phaseMark }, carried)
      if (point) {
        run.handoverAt = point
      }
      // Its own step count starts from 0: the milestone it carries on began at its first step.
      if (run.plan) run.phaseMark = phaseMarkFor(run.plan, 0, undefined)
    }
    // Stage 5 S3: its job, task and request by id, saved with it (startBinding.ts). A helper started by a
    // helper joins its parent's job; a carry-on keeps its task. Claude's Agent tool is known by its launch
    // order until its ticket confirms it; a session Evani.App starts itself is known at once.
    const parentRun = handed?.by && handed.by !== 'orchestrator' ? a.runs.find((r) => r.id === handed.by) : undefined
    if (parentRun && parentRun.id !== run.id) run.launchedBy = parentRun.id
    // How it started, from the launch Evani.App matched it to (never from words): see AgentRun.launchedFrom.
    run.launchedFrom = launchOrigin({ ownSession: !!input.own_session, handed, parentFound: !!run.launchedBy })
    if (handed && !input.own_session && list.some((l) => l.worker === handed.worker && (l.by ?? '') !== (handed.by ?? ''))) run.launchRival = true
    applyStart(project.id, a.runs, run, { ...(handed?.start ? { ctx: handed.start } : {}), ...(parentRun ? { parent: parentRun } : {}), bound: input.own_session ? 'app' : 'order' })
    if (run.start?.mode === 'on' && run.start.bound === 'order') confirmTicket(project, run.id)
    // Stage 6 T7: a task's first helper keeps its brief, for every later start of the task (taskBriefs.ts). A session
    // Evani.App starts keeps it once its carry-on link is known (startOwnSessionRun).
    if (!input.own_session) { keepRootSafe(project.id, run, handed?.prompt, a.runs); keepBriefSafe(project.id, run, handed?.prompt) }
    // Confirmed job metadata, never an account marker copied into model-authored prose.
    // What it's about, for the Threads tab's grouping (threadTopics.ts): the brief's "Topic:" line, the
    // thread it carries on, or the open topic its title fits. Display only: its request is set above.
    const topic = startTopic({ prompt: handed?.prompt, before: link.continues ? a.runs.find((r) => r.id === link.continues) : undefined, threadId: run.id, threads: groupThreads([run, ...a.runs]), now: run.startedAt })
    if (topic) Object.assign(run, topic)
    const jobChoice = userWorkerAccount({ ...p, activeWorkerModelJob: run.workerModelJob }, run.worker)
    if (jobChoice && run.accountChoiceProvenance !== 'user') { run.accountChoice = jobChoice; run.accountChoiceProvenance = 'job' }
    // The orchestrator's own Agent start carrying on a stopped thread lifts that stop first (a session Evani.App starts is
    // decided in startOwnSessionRun; a helper's own helper never lifts one).
    if (link.continues && !input.own_session && !parentRun) liftStopForCarryOnStart(project.id, link.continues, run.id)
    // Work for something archived (a carry-on of its thread, whoever archived it; or a fresh worker for a request or
    // work you archived yourself, e.g. an orchestrator check-in) joins it in Archived (src/shared/ownerArchive.ts).
    const inherited = inheritedArchive(run, link.continues ? threadOf(a.runs, link.continues)?.segments : undefined, p.promptArchives, a.runs)
    if (inherited) run.archived = inherited
    // Started during a scheduled run, or by a helper of one (ASK-16): its questions don't wait on a card.
    const scheduled = parentRun ? parentRun.scheduled : scheduledTurn(project.id)?.name
    if (scheduled) run.scheduled = scheduled
    // The permission mode it was requested in (src/shared/jobPermission.ts, OWN-13): the job's, when it carries one on or
    // a helper of one started it, else the chat's mode now. A later switch of the chat's mode leaves it as it is. A
    // helper's own helper takes the stricter of its parent's job's and a linked job's (the third review's S6).
    // `byId`: its request was given by id (Evani.App's own code, or a job the start named), not the turn's guess.
    const mark = permissionMarkForStart(project.id, a.runs, link.continues, parentRun?.id, run.submittedRequest?.submissionId, !!handed && (handed.requestById === true || handed.start?.byName === true))
    if (mark) run.permission = mark
    // A job in CEO mode (its request's per-job pick, or the job it works for): said where Evani.App's log shows it.
    if (mark?.ceo) console.log(`[ceo] helper ${String(agentId).slice(0, 8)} of project ${project.id.slice(0, 8)} starts in CEO mode (its job's own mode; other jobs keep theirs)`)
    a.runs.unshift(run)
    trimRuns(a)
  } else if (event === 'SubagentStop') {
    const run = a.runs.find((r) => r.id === agentId)
    if (run) {
      const last = String(input.last_assistant_message || '').trim()
      const held = toolGate.isClosedFor(project.id) || toolGate.jobPaused(agentId)
      // Paused for its own background work (workerPauseCore.ts): Claude Code wakes it when that work
      // ends, so this isn't its end. No end time, no unfinished end: its thread stays under Working.
      const ownWork = mayPause(run, last, held) ? workerPauses.stop(agentId, Array.isArray(input.background_tasks) ? input.background_tasks : undefined, Date.now()) : null
      if (!ownWork) workerPauses.release(agentId)
      // A handed-over worker woken by its own work keeps its handover's end and note.
      const keepHandover = !!run.handedOver && !!run.endedAt
      // A job you paused on its own ended its turn at the safe point: it isn't
      // finished, it waits for Resume (no review, no "ready to check" card).
      if (toolGate.jobPaused(agentId) && toolGate.jobRefused(agentId)) run.paused = true
      else if (ownWork) {
        // (An end left from an earlier stop no longer holds either: workerResume.ts clears it.)
        run.endedAt = undefined
        delete run.endedHow
      } else if (!keepHandover) {
        run.endedAt = Date.now()
        delete run.endedHow // its own end, with its report
      }
      run.now = ownWork && !run.paused ? WAITING_OWN_WORK : undefined
      // A short note after its report (woken by its own work) leaves the report as the summary.
      // Stage 6 T10: a report it filed as the one form is that report (a short sign-off after it never replaces it).
      if (!keepHandover) run.summary = keepFinalReport(formReportOf(run)?.text ?? run.summary, last).slice(0, 2000)
      if (!run.paused && run.endedAt && !held) markUnfinished(a.runs, run)
    }
  } else if (event === 'Notification') {
    a.waiting = a.waiting.filter((w) => w.id !== 'notification')
    a.waiting.unshift({ id: 'notification', kind: 'notice', agentId, time: Date.now(), text: input.message || 'The agent needs you' })
  } else if (event === 'UserPromptSubmit') {
    // A new turn: the orchestrator is working until its Stop event.
    a.waiting = a.waiting.filter((w) => w.kind === 'blocked')
    a.orchestrator = { busy: true, files: [] }
  } else if (event === 'Stop') {
    if (a.orchestrator) a.orchestrator.busy = false
  }
  // A turn ended (the orchestrator's, or a worker's): every agent it launched has started by now, so
  // a launch of its left on the list was a refused call and no longer counts as pending.
  if (event === 'Stop' || event === 'SubagentStop') settleLaunches(pendingTasks.get(project.id) ?? [], agentId)

  changed(project.id, progressOnly)
  for (const listener of hookListeners) {
    try {
      listener(project, event, a, input)
    } catch {
      // A listener's problem mustn't break the hook.
    }
  }
  return reply
}

// A step that doesn't come through a Claude session's hooks, told to the listeners only: a Codex
// worker's call to one of the project's shared tools (codexSharedTools.ts), so the tools that look up
// their caller by tool_use_id (ask_user, mail, the Evani library, request_tab ...) know it's that run.
// Nothing above runs for it: the run's Threads row counts its steps from the Codex run itself.
export function tellHookListeners(project: Project, input: any): void {
  const a = getActivity(project.id)
  const event = String(input?.hook_event_name ?? '')
  for (const listener of hookListeners) {
    try {
      listener(project, event, a, input)
    } catch {
      // A listener's problem mustn't break the step.
    }
  }
}

// ---- Threads that don't come from an orchestrator's hooks ----
// e.g. App Studio's design edits (appStudio.ts): each edit is one thread in
// the Threads tab, with its files, so it shows like a worker's run.

export function startExternalRun(projectId: string, run: AgentRun): void {
  const a = getActivity(projectId)
  a.runs.unshift(run)
  trimRuns(a)
  changed(projectId)
}

// Keep the newest MAX_RUNS, noting how far back the list is still whole (promptGroups.ts nextHistoryFrom).
function trimRuns(a: ProjectActivity): void {
  const dropped = a.runs.length > MAX_RUNS ? a.runs.slice(MAX_RUNS) : []
  if (dropped.length) a.runs.length = MAX_RUNS
  const from = nextHistoryFrom(a.historyFrom, a.runs, dropped)
  if (from !== undefined) a.historyFrom = from
}

// ---- The permission mode a job was requested in (src/shared/jobPermission.ts, OWN-13) ----

// The chat's mode now and whether CEO mode is on, from chat.ts (it imports this file, so it hands its reader in).
let permissionNow: ((projectId: string) => { mode?: string; ceo: boolean } | null | undefined) | null = null
export function setJobPermissionSource(fn: typeof permissionNow): void {
  permissionNow = fn
}
// A new run's mark: the job's it carries on (or its parent helper's), else the chat's now. Reading it never stops a start.
// `from`: the job it carries on (its link); `parent`: the helper that started it, whose job it works for. A read that
// throws: an unreadable mark (fail closed, the third review's S5).
// The job's mark (a run it carries on, or its parent helper's), else the mark kept on the owner's request when he made
// it (the fourth review's S2: a request typed before a switch, a schedule's run, a carry-on its brief doesn't link),
// else the chat's mode now (a request from before marks were kept).
// CEO mode per job (the per-job review's M1): a request's per-job CEO mark goes to a helper filed under it only by id
// (`byId`: Evani.App's own code, or a job the start named), or when the turn it starts in carries nothing in another
// mode (requestCeoStands). Otherwise (the turn also carries another job's work, or can't be told) it takes the chat's
// own mode, as a helper of no CEO job: never wider. Its carry-ons and the helpers it starts keep inheriting as before.
function permissionMarkForStart(projectId: string, runs: readonly AgentRun[], from: string | undefined, parent?: string, request?: string | null, byId = false): AgentRun['permission'] | undefined {
  try {
    const linked = from ? jobPermissionOf(runs, from) : undefined
    const inherited = parent ? stricterMark(jobPermissionOf(runs, parent), linked) : linked
    if (inherited !== undefined) return startMarkFor({ inherited, now: Date.now() })
    const asked = requestMarkOf(projectId, request)
    if (asked?.ceo && asked.job && request && !byId) {
      const live = permissionNow?.(projectId)
      const stands = !!live?.ceo || requestCeoStands({
        request,
        parts: turnPartsOf(projectId),
        requestOfHelper: (id) => runs.find((r) => r.id === id)?.submittedRequest?.submissionId,
        ceoOf: (id) => requestMarkOf(projectId, id)?.ceo === true
      })
      if (!stands) {
        console.log(`[ceo] a helper of project ${projectId.slice(0, 8)} was filed under a CEO job's request only by the turn it started in, which also carries other work: it starts in the chat's own mode, not CEO mode`)
        return startMarkFor({ live, now: Date.now() })
      }
    }
    if (asked !== undefined) return startMarkFor({ inherited: asked, now: Date.now() })
    return startMarkFor({ live: permissionNow?.(projectId), now: Date.now() })
  } catch {
    return unreadMark(Date.now())
  }
}

/**
 * A helper's own start in a session of its own (run_worker_on_account from a helper; the third review's S6): its run
 * takes the stricter of its parent's job's mark and the one its link gave it, never the live mode alone. Returns the
 * mark it keeps. `parentMark`: the parent's as the caller read it (an ask-first parent counts as ask mode).
 */
export function keepParentMark(projectId: string, runId: string, parent: string | undefined, parentMark?: AgentRun['permission'] | null): AgentRun['permission'] | undefined {
  if (!parent || parent === 'orchestrator' || parent === runId) return undefined
  const a = getActivity(projectId)
  const run = a.runs.find((r) => r.id === runId)
  if (!run) return undefined
  // Who started it (Evani.App's own record of the calling helper): Evani.commons keeps the two in one line (commons.ts runLineage).
  if (a.runs.some((r) => r.id === parent)) {
    run.launchedBy = parent
    run.launchedFrom = 'helper'
  } else run.launchedFrom = 'unknown' // a caller that isn't a run Evani.App knows
  try {
    const own = run.continues ? jobPermissionOf(a.runs, run.continues) : undefined
    const mark = startMarkFor({ inherited: stricterMark(parentMark !== undefined ? parentMark : jobPermissionOf(a.runs, parent), own), live: null, now: Date.now() })
    if (mark) run.permission = mark
  } catch {
    run.permission = unreadMark(Date.now())
  }
  changed(projectId)
  return run.permission
}

// ---- Workers on another usage account (workerAccount.ts) ----
// They run in a session of their own, so Claude Code sends no SubagentStart for them: the
// run is recorded here the same way (its task, its thread link, the plan it carries on).

let agentCallRefused: ((project: Project, input: any) => boolean) | null = null
export function setAgentCallRefused(fn: (project: Project, input: any) => boolean): void {
  agentCallRefused = fn
}

// The reason automatic accounts gave a worker another model or account (workerAccount.ts), for its row.
let routeNoteOf: ((projectId: string, worker: string, task: string) => string | undefined) | null = null
export function setRouteNote(fn: (projectId: string, worker: string, task: string) => string | undefined): void {
  routeNoteOf = fn
}

// `start`: the start call's context (Stage 5 S3, startBinding.ts); without one (a fresh helper for a thread, a
// repair), one is made here, so every session Evani.App starts carries its ids.
// `handover`: the id of Evani.App's own hand-over record (expectAppCarryOn, `by: 'app'`) when this start is that very
// hand-over's carry-on (the owner's ask-first Yes); no other start passes a job's admin yes on (src/shared/adminJobChain.ts).
// A custom tab's start (its `tabHelper`, or a tab replacement's link) never does, whatever its brief says.
export function startOwnSessionRun(project: Project, o: { agentId: string; worker: string; task: string; prompt: string; delegationPending?: boolean; start?: StartContext; handover?: string }, change: Partial<AgentRun>): AgentRun | undefined {
  const list = pendingTasks.get(project.id) ?? []
  const p = getState().projects.find((p) => p.id === project.id)
  const start = o.start ?? startContextSafe(project.id, { prompt: o.prompt }, getActivity(project.id).runs)
  const drives = startDrives(start)
  const workerModelJob = Object.hasOwn(change, 'workerModelJob') ? change.workerModelJob : drives ? start.token : p?.activeWorkerModelJob
  const submittedRequest = Object.hasOwn(change, 'submittedRequest') ? change.submittedRequest : drives ? start.request : submittedRequestForJob(project.id, workerModelJob, true, o.task) ?? null
  const fromTab = !!change.tabHelper || change.continuesWhy === TAB_CONTINUES_WHY
  list.unshift({ worker: o.worker, task: o.task, prompt: o.prompt, at: Date.now(), workerModelJob, submittedRequest, ...(Object.hasOwn(change, 'submittedRequest') && change.submittedRequest ? { requestById: true as const } : {}), qqTaskId: Object.hasOwn(change, 'qqTaskId') ? change.qqTaskId : startQQ(start, p?.activeWorkerModelJob, p?.activeQQTaskId), ...(start ? { start } : {}), ...(fromTab ? { origin: 'tab' as const } : {}) })
  pendingTasks.set(project.id, list)
  handleHook(project, { hook_event_name: 'SubagentStart', agent_id: o.agentId, agent_type: o.worker, delegation_pending: o.delegationPending === true, own_session: true })
  const a = getActivity(project.id)
  const run = a.runs.find((r) => r.id === o.agentId)
  if (run) {
    const own = Object.hasOwn(change, 'continues')
    Object.assign(run, change)
    // The link Evani.App set here in its own code (a fresh helper for a thread, a job picked back up): its own hand-over
    // of the same task, when the task is the run's before (src/shared/adminJobChain.ts); a tab's replacement never is.
    // The mark worked out from the start's brief above went with the link the caller replaced.
    if (own) {
      delete run.appHandover
      const before = run.continues ? a.runs.find((r) => r.id === run.continues) : undefined
      const via: LinkVia = fromTab || run.tabHelper ? 'tab' : 'app'
      // Only the carry-on of Evani.App's own hand-over record, by its id (a repair, a resume or a fresh helper has none: R2-S1).
      const mark = change.continues ? appHandoverFor({ via, run, before, runs: a.runs, now: Date.now(), expected: expectedCarryOn(project.id, before?.id), prompt: o.prompt, handover: o.handover }) : undefined
      if (mark) {
        run.appHandover = mark
        useExpectedCarryOn(project.id, mark.from)
      }
    }
    // A custom tab's helper never carries a job's yes, however it was linked (belt and braces for R2-M2).
    if (run.tabHelper) delete run.appHandover
    // The thread it carries on (a fresh helper for a thread, a tab's next round, a repair) records who carries it on.
    if (run.continues) {
      const before = a.runs.find((r) => r.id === run.continues)
      if (before) markCarriedOn(before, run.id, change.continues ? 'app' : 'start')
      dropUnlinkedStart(project.id, run.id)
    }
    // What the caller set (the thread it carries on, its request) decides its ids too.
    if (start && (Object.hasOwn(change, 'continues') || Object.hasOwn(change, 'submittedRequest'))) applyStart(project.id, a.runs, run, { ctx: start, bound: 'app' })
    keepRootSafe(project.id, run, o.prompt, a.runs)
    keepBriefSafe(project.id, run, o.prompt)
    // The orchestrator's run_worker_on_account start whose own brief links a stopped thread lifts that stop (the archive
    // it took on from the stop goes with it). A caller that set the link itself is Evani.App's own start (a resume, a
    // fresh helper for a thread, a tab's round): never.
    if (run.continues && !Object.hasOwn(change, 'continues')) liftStopForCarryOnStart(project.id, run.continues, run.id)
    // Its thread or request is only known now: work for something archived (the thread it carries on, whoever
    // archived it, or a request you archived yourself) joins it in Archived (src/shared/ownerArchive.ts), as a start
    // through the hook does.
    if (!ownerArchived(run)) {
      const inherited = inheritedArchive(run, run.continues ? threadOf(a.runs, run.continues)?.segments.filter((s) => s.id !== run.id) : undefined, p?.promptArchives, a.runs)
      if (inherited && (!run.archived || inherited.byUser)) run.archived = inherited
    }
    changed(project.id)
  }
  return run
}

// Own-session launches reserve their row before starting the process. Confirmation
// comes from its first real session event, never from a refused launch or a tool call.
export function confirmWorkerDelegation(projectId: string, runId: string): void {
  for (const change of delegatedPlanChanges(runId, getActivity(projectId))) {
    setPlan(projectId, change.agentId, change.plan)
    setStepHint(projectId, change.agentId, undefined)
  }
}

// A step of a worker that has no hooks (a Codex agent, workerAccount.ts): what it's doing
// now on its Threads row, its step count, and the files it changed.
export function noteOwnSessionStep(projectId: string, runId: string, now?: string, files?: string[]): void {
  const run = getActivity(projectId).runs.find((r) => r.id === runId && !r.endedAt)
  if (!run) return
  if (now) {
    run.now = now
    run.steps++
  }
  if (files?.length) run.files = [...new Set([...(run.files ?? []), ...files])].slice(-200)
  run.lastAt = Date.now()
  changed(projectId, true)
}

// The usage account you chose for a worker's thread (null: automatic), on every worker of it.
export function setRunAccountChoice(projectId: string, runId: string, choice: string | null): ProjectActivity {
  const a = getActivity(projectId)
  if (!a.runs.some((r) => r.id === runId)) throw new Error('That worker isn’t in Threads any more.')
  if (setThreadChoice(a.runs, runId, choice).length) changed(projectId)
  return a
}

// ---- Stop, and removing what the stopped work did (stopWork.ts) ----

// Threads you stopped: they've ended (stopping one sends no SubagentStop). Also
// workers whose agent has gone without a final event (threadTidy.ts): `how` says how
// it ended; an empty `why` leaves its report empty.
const runEndListeners: ((projectId: string, runId: string, how: EndedHow | null, summary: string) => void)[] = []
export function onRunEnded(listener: typeof runEndListeners[number]): void { runEndListeners.push(listener) }
function markUnfinished(runs: AgentRun[], run: AgentRun): void {
  if (run.paused || run.handedOver || run.end?.kind === 'stopped') return
  const remaining = unfinishedPlan(run.plan)
  if (remaining.length) markEnd(runs, run, { kind: 'failed', failure: 'incomplete', reason: `Remaining milestones: ${remaining.join('; ').slice(0, 500)}`, at: Date.now(), tries: run.end?.tries ?? 0, phase: 'scheduled' })
}

// ---- Workers paused on their own background work (workerPauseCore.ts) ----

// It took a step after its recorded end: Claude Code woke it when its own background work ended
// (no SubagentStart comes then). Not one that handed over (a fresh worker has its job), was stopped
// or paused, archived or resolved, or whose thread a later worker carries on.
function wokeAfterEnd(runs: readonly AgentRun[], run: AgentRun): boolean {
  if (!run.endedAt || run.handedOver || run.paused || run.archived || run.resolved || run.end?.kind === 'stopped') return false
  if (run.sessionId || run.worker === 'app-studio') return false
  return !runs.some((r) => r.continues === run.id)
}
// Working again, as a resume makes it (SubagentStart above); its end, if any, is workerResume.ts's.
function reopenWoken(run: AgentRun): void {
  run.endedAt = undefined
  delete run.endedHow
  delete run.finishedElsewhere
  delete run.deliveryConfirmed
  delete run.check
}
export const HANDED_ON_REFUSAL =
  'Evani.App has handed this job over to a fresh worker, which carries it on now. Two workers must never work on the same job at once, ' +
  'so take no more steps: end your turn now with one short line saying the job was handed over.'

// A pause that ran out (nothing woke it): its stop was its end after all, recorded as it would
// have been then (unfinished when its plan is). workerResume.ts then handles that end.
export function endPausedRun(projectId: string, runId: string): boolean {
  const a = getActivity(projectId)
  const run = a.runs.find((r) => r.id === runId)
  workerPauses.release(runId)
  if (!run || run.endedAt || run.paused || keptOnHost(runId)) return false
  run.endedAt = Date.now()
  run.now = undefined
  if (!toolGate.isClosedFor(projectId) && !toolGate.jobPaused(runId)) markUnfinished(a.runs, run)
  changed(projectId)
  return true
}
// `by`: who stopped it, for a 'stopped' end. 'user' only from your own Stop (stopWork.ts) or a request you replaced;
// everything else is Evani.App's ('app'), never "You stopped it" (2026-11-08: a hand-over's session closing read as your Stop).
export function endRuns(projectId: string, runIds: string[], why = 'You stopped it.', how: EndedHow | null = 'stopped', by: StoppedBy = 'app'): void {
  const a = getActivity(projectId)
  let changedAny = false
  let stoppedAny = false
  for (const run of a.runs) {
    if (!runIds.includes(run.id)) continue
    if (how !== 'stopped' && run.paused) continue
    // Its engine still runs on the helper host and this window hasn't taken it back yet (ownSessionWorkers.ts): it is
    // working, so nothing but your Stop ends it now; its real end comes through the take-back (2026-11-03).
    if (how !== 'stopped' && keptOnHost(run.id)) continue
    // You pressed Stop (not thread tidy's clean-up): stopped on purpose, never picked back up (workerEnd.ts). Evani.App's own
    // stop never marks a run that already ended or handed over (stopMarks).
    if (how === 'stopped' && why && stopMarks(run, by)) {
      markEnd(a.runs, run, { kind: 'stopped', by, reason: stopWhyOf(run.id, by) ?? stoppedWhy(by), at: Date.now() })
      changedAny = stoppedAny = true
    }
    if (run.endedAt) continue
    run.endedAt = Date.now()
    delete run.paused
    run.now = undefined
    if (why) run.summary ||= why
    // Stage 6 T10: a report it filed as the one form counts as its final report at this end too (only when there is one).
    const form = how === null ? formReportOf(run) : undefined
    if (form) run.summary = keepFinalReport(form.text, run.summary).slice(0, 2000)
    if (how) run.endedHow = how
    if (how === null && !toolGate.isClosedFor(projectId) && !toolGate.jobPaused(run.id)) markUnfinished(a.runs, run)
    changedAny = true
    // A failure is judged by its own words, not an older report kept as the summary (a resumed helper's limit read as an error).
    const said = how === 'failed' && why ? why : run.summary ?? why
    for (const listener of runEndListeners) { try { listener(projectId, run.id, how, said) } catch { /* preserve the persisted outcome even if a resume observer fails */ } }
  }
  if (changedAny) changed(projectId)
  // A Stop is saved at once (the review's C-R9): a restart or a crash in the next second can't lose it and carry the
  // helper on (a Stop holds, stopHold.ts).
  if (stoppedAny) {
    clearTimeout(saveTimers.get(projectId))
    save(projectId)
  }
}

// A Stop sent to a helper still on the helper host that the host hasn't confirmed yet (hostStopCore.ts): its row says
// so in plain words (workerEnd.ts endRowText) instead of "stopped"; null once confirmed. Only a stopped end carries it.
export function noteStopUnconfirmed(projectId: string, runId: string, words: string | null): void {
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (!run?.end || run.end.kind !== 'stopped' || (run.end.unconfirmed ?? null) === words) return
  if (words) run.end = { ...run.end, unconfirmed: words }
  else {
    const { unconfirmed: _u, ...rest } = run.end
    run.end = rest
  }
  changed(projectId)
}

// A helper entry that never started (ghostWorkerCore.ts): ended and archived, out of the thread it was added to.
export function endNeverStarted(projectId: string, runId: string, why: string): boolean {
  const a = getActivity(projectId)
  if (keptOnHost(runId) || !applyNeverStarted(a.runs, runId, why, Date.now())) return false
  workerPauses.release(runId)
  changed(projectId)
  return true
}

// ---- Thread tidy (threadTidy.ts) ----

// Link a worker to the one whose job it carried on (when its own link didn't match).
// Listeners hear about it (workerResume.ts: a failed handover carried on after all isn't failed).
const relinkListeners: ((projectId: string, runId: string, continues: string) => void)[] = []
export function onRunRelinked(listener: (projectId: string, runId: string, continues: string) => void): void {
  relinkListeners.push(listener)
}
// `replacing`: the link it has now, when that one went to an older worker of the same thread
// (kept in relinkedFrom; any other existing link is never changed).
export function relinkRun(projectId: string, runId: string, continues: string, why: string, replacing?: string, how: CarriedOnHow = 'relink'): boolean {
  const a = getActivity(projectId)
  const run = a.runs.find((r) => r.id === runId)
  if (!run || run.id === continues || !a.runs.some((r) => r.id === continues)) return false
  if (run.continues && (!replacing || run.continues !== replacing)) return false
  if (run.continues) run.relinkedFrom = run.continues
  run.continues = continues
  run.continuesWhy = why
  // A relink (thread tidy, a repair, thread_edit carried_on) is never Evani.App's own hand-over: it passes no admin yes
  // on, and drops one the run's first link had (src/shared/adminJobChain.ts).
  delete run.appHandover
  const before = a.runs.find((r) => r.id === continues)
  if (before) markCarriedOn(before, run.id, how)
  dropUnlinkedStart(projectId, run.id)
  if (before?.switchTo?.phase === 'handedOver') delete before.switchTo
  // Now a carry-on of an archived thread (whoever archived it): it joins it in Archived (src/shared/ownerArchive.ts).
  const inherited = !ownerArchived(run) ? inheritedArchive({}, threadOf(a.runs, continues)?.segments.filter((s) => s.id !== run.id), undefined) : undefined
  if (inherited && (!run.archived || inherited.byUser)) run.archived = inherited
  changed(projectId)
  for (const listener of relinkListeners) {
    try {
      listener(projectId, runId, continues)
    } catch {
      // A listener's problem mustn't break the link.
    }
  }
  return true
}

// ---- Carried on (src/shared/carriedOn.ts) ----

export const NAMED_HANDOVER_WHY = 'Carried on the helper its brief names, which had handed over'

// The old run records who carries its work on: kept with the activity file, so it survives a restart and a move of the
// chat to another account. Never on itself, and never on a run still working (not ended, paused or handed over): that
// one carries itself on, and a "carried on by" there would send its messages to the later run (10 Nov 2026,
// a3396a… → ae7946…).
function markCarriedOn(before: AgentRun, byId: string, how: CarriedOnHow): void {
  if (before.id === byId) return
  if (before.endedAt === undefined && !before.paused && !before.handedOver) return
  before.carriedOnBy = { id: byId, at: Date.now(), how }
}

// Record "carried on by" for a hand-over the app missed (thread_edit carried_on, thread_fix_state): the old run names
// its carrier, and the carrier is linked to it when it has no link of its own yet (so both read as one thread).
export function recordCarriedOn(projectId: string, oldId: string, byId: string, how: CarriedOnHow): boolean {
  const a = getActivity(projectId)
  const before = a.runs.find((r) => r.id === oldId)
  const by = a.runs.find((r) => r.id === byId)
  if (!before || !by || before.id === by.id) return false
  if (!by.continues && relinkRun(projectId, by.id, before.id, 'Carried on its task (recorded by hand)', undefined, how)) return true
  markCarriedOn(before, by.id, how)
  changed(projectId)
  return true
}

// A worker a later one replaced (thread_restart fresh's rung 2, thread_fix_state; src/shared/carriedOn.ts replacedBy) gets
// its end on record when it has none: ended by Evani.App (never "You stopped it"), so it no longer counts as running, never
// raises a stall alarm and is never picked back up by itself; and it names its carrier. True when an end was recorded now.
export const REPLACED_WHY = (byId: string): string => `Replaced: a fresh worker (${byId}) carries its job on.`
export function endReplaced(projectId: string, runId: string, byId: string): boolean {
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (!run || run.id === byId) return false
  const open = !run.endedAt
  if (open) {
    endRuns(projectId, [runId], REPLACED_WHY(byId), 'stopped', 'app')
    // A stop's end is written by markEnd, which leaves endedHow unset: the record says how it ended.
    if (run.endedAt && !run.endedHow) updateExternalRun(projectId, runId, { endedHow: 'stopped' })
  }
  if (run.carriedOnBy?.id !== byId) recordCarriedOn(projectId, runId, byId, 'app')
  return open && !!run.endedAt
}

// Starts that read as a carry-on but linked to nothing, waiting for the orchestrator's start reply (carryOnStartNote).
const unlinkedStarts: { projectId: string; runId: string; task: string; at: number }[] = []
function dropUnlinkedStart(projectId: string, runId: string): void {
  for (let i = unlinkedStarts.length - 1; i >= 0; i--) if (unlinkedStarts[i].projectId === projectId && unlinkedStarts[i].runId === runId) unlinkedStarts.splice(i, 1)
}
// The orchestrator's start step ended (the Agent tool, run_worker): the plain note for each carry-on it started that
// nothing links, once. A start older than 10 minutes is dropped unsaid (its reply has long gone).
export function carryOnStartNote(projectId: string, now = Date.now()): string {
  const notes: string[] = []
  for (let i = unlinkedStarts.length - 1; i >= 0; i--) {
    const s = unlinkedStarts[i]
    if (now - s.at > 10 * 60_000) { unlinkedStarts.splice(i, 1); continue }
    if (s.projectId !== projectId) continue
    unlinkedStarts.splice(i, 1)
    const run = getActivity(projectId).runs.find((r) => r.id === s.runId)
    if (run && !run.continues) notes.unshift(unlinkedCarryOnNote(s.task) + ` (new worker: ${s.runId})`)
  }
  return notes.join('\n')
}

// Take these runs out of the list (Archived); they keep everything. Returns how many changed.
export function archiveRuns(projectId: string, runIds: readonly string[], archive: ThreadArchive): number {
  const n = applyArchive(getActivity(projectId).runs, runIds, archive)
  if (n) changed(projectId)
  return n
}

// Drop the pending close of this run's thread (and of every run closing with it: the same key). How many changed.
function cancelClosing(runs: AgentRun[], runId: string): number {
  const keys = new Set((threadOf(runs, runId)?.segments ?? runs.filter((r) => r.id === runId)).map((r) => r.closing?.key).filter(Boolean))
  let n = 0
  for (const r of runs) if (r.closing && keys.has(r.closing.key)) { delete r.closing; n++ }
  return n
}

// Bring a thread back from Archived. Returns how many of its workers changed. `by`: who brought it back and why, when it
// was not a deliberate restore (a tab's wake: src/shared/tabHelper.ts tabWakeArchive), shown on its timeline and its job.
export function unarchiveThread(projectId: string, runId: string, by?: string): number {
  const runs = getActivity(projectId).runs
  let n = restoreThread(runs, runId, Date.now(), by)
  // A thread stopped on purpose comes back where a finished one goes (still not resumed).
  for (const r of threadOf(runs, runId)?.segments ?? []) if (r.end?.kind === 'stopped') r.end = { ...r.end, restored: true }
  // Restored while it was closing (closingArchiveCore.ts): the close is dropped, it stays in the list.
  n += cancelClosing(runs, runId)
  if (n) changed(projectId)
  return n
}

// The owner wrote to this thread (queue.ts restoreForOwner: a card they answered, or a message): their own step brings
// back a thread archived by anyone but them, as a woken helper used to by itself before every archive held
// (src/shared/ownerArchive.ts). Their own archive stays: only their Restore lifts it. Returns how many changed.
export function restoreForOwnerMessage(projectId: string, runId: string): number {
  const runs = getActivity(projectId).runs
  const thread = threadOf(runs, runId)?.segments ?? runs.filter((r) => r.id === runId)
  // Their message to a thread that is closing (not archived yet) keeps it: the close is dropped (closingArchiveCore.ts).
  if (!thread.some((r) => r.archived) && cancelClosing(runs, runId)) {
    changed(projectId)
    return 1
  }
  if (!thread.some((r) => r.archived) || thread.some(ownerArchived)) return 0
  return unarchiveThread(projectId, runId)
}

// The owner's own answer on a card (askUserControl.ts ownerAnswered: decidedBy 'user', with its card id) that says to carry
// on a stopped thread: its stop is lifted as his Restore would (back from Archived, the stop marked restored), with the
// card id kept on the end and logged, so thread_restart and run_worker_on_account can pick it up (src/shared/ownerStopLift.ts).
// Nothing else calls it: an agent's or the orchestrator's own words never lift a stop. The run ids lifted.
export function liftStopsForOwnerCard(projectId: string, card: LiftCard): string[] {
  const runs = getActivity(projectId).runs
  const ids = stopLiftTargets(runs, card)
  const at = Date.now()
  for (const id of ids) {
    unarchiveThread(projectId, id)
    for (const r of threadOf(runs, id)?.segments ?? runs.filter((x) => x.id === id)) {
      if (r.end?.kind === 'stopped') r.end = { ...r.end, restored: true, lifted: { cardId: card.cardId, at } }
    }
    console.log(`[owner's word] ${liftLine(id, card)}`)
  }
  if (ids.length) changed(projectId)
  return ids
}

// The owner's own words written to a stopped helper (its thread's box, or his phone: threadDirectCore.ts
// createDirectDelivery): his reply lifts the stop as his Restore would (back from Archived, the stop marked restored), so
// it carries on (src/shared/stopHold.ts). Nothing else calls it: Evani.App's own notices, a review's fix request or an
// agent's or the orchestrator's words never lift a stop. Returns whether a stop was lifted.
export function liftStopForOwnerMessage(projectId: string, runId: string, said = `[owner's word] ${runId}: the owner wrote to this stopped helper, so its stop is lifted`): boolean {
  const runs = getActivity(projectId).runs
  const thread = threadOf(runs, runId)?.segments ?? runs.filter((r) => r.id === runId)
  if (!thread.some((r) => r.end?.kind === 'stopped' && !r.end.restored)) return false
  unarchiveThread(projectId, runId)
  for (const r of thread) if (r.end?.kind === 'stopped' && !r.end.restored) r.end = { ...r.end, restored: true }
  console.log(said)
  changed(projectId)
  return true
}

// A fresh helper the orchestrator started to carry on a stopped thread (src/shared/stopUndo.ts carryOnStartLiftsStop): its stop
// is lifted as Carry on lifts it (above, and the listeners: its job's saved stop, stopWork.ts), so the new helper is not
// archived with it and works like any running helper. Only the orchestrator's own start reaches here (handleHook's
// SubagentStart for its Agent call, startOwnSessionRun for its run_worker_on_account call), never Evani.App's own.
const carryOnLiftListeners: ((projectId: string, runId: string) => void)[] = []
export function onCarryOnStartLift(listener: (projectId: string, runId: string) => void): void {
  carryOnLiftListeners.push(listener)
}
function liftStopForCarryOnStart(projectId: string, continues: string, newId: string): boolean {
  const runs = getActivity(projectId).runs
  const thread = (threadOf(runs, continues)?.segments ?? runs.filter((r) => r.id === continues)).filter((s) => s.id !== newId)
  if (!carryOnStartLiftsStop(thread)) return false
  if (!liftStopForOwnerMessage(projectId, continues, `[stop lifted] ${continues}: a fresh helper (${newId}) was started to carry it on, so its stop is lifted`)) return false
  for (const listener of carryOnLiftListeners) {
    try { listener(projectId, continues) } catch { /* a listener's problem never undoes the lift */ }
  }
  return true
}

// ---- Workers that ended early (workerResume.ts; rules: src/shared/workerEnd.ts) ----

// Record how a run ended early. Stopped on purpose also moves its thread to Archived
// ("Stopped on purpose", with Restore); stopped or failed ends it unless it's running again.
function markEnd(runs: AgentRun[], run: AgentRun, end: WorkerEnd): void {
  run.end = end
  // It didn't finish: its plan shows where it stopped, not settled as done (planCore.ts settles it on any SubagentStop).
  if (run.plan?.outcome) run.plan = { ...run.plan, outcome: undefined }
  if (end.phase === 'running') return
  if (!run.endedAt) run.endedAt = Date.now()
  run.now = undefined
  if (archivesThread(end)) {
    const ids = threadOf(runs, run.id)?.segments.map((s) => s.id) ?? [run.id]
    applyArchive(runs, ids, { at: end.at, reason: end.reason, label: stoppedLabel(end.by) })
  }
}

export function setRunEnd(projectId: string, runId: string, end: WorkerEnd | undefined): void {
  const a = getActivity(projectId)
  const run = a.runs.find((r) => r.id === runId)
  if (!run) return
  // A failure for a helper still running on the helper host, not taken back yet: it hasn't failed (endRuns above).
  if (end?.kind === 'failed' && !run.endedAt && keptOnHost(runId)) return
  if (end) markEnd(a.runs, run, end)
  else if (run.end) delete run.end
  else return
  changed(projectId)
}

// The quiet "Tidied N leftover threads" line in Threads.
export function noteTidied(projectId: string, count: number): void {
  if (count <= 0) return
  getActivity(projectId).tidied = { at: Date.now(), count }
  changed(projectId)
}

// A job you paused on its own (jobPause.ts): `paused` keeps it unfinished
// (in Working, shown as Paused) while it waits for Resume; false lets go of
// that (`end`: it has ended, e.g. it finished by itself before it could pause).
export function setRunPaused(projectId: string, runId: string, paused: boolean, end = false): void {
  const run = getActivity(projectId).runs.find((r) => r.id === runId)
  if (!run) return
  if (paused) {
    run.paused = true
    run.endedAt = undefined
    run.now = undefined
  } else {
    delete run.paused
    if (end && !run.endedAt) run.endedAt = Date.now()
  }
  changed(projectId)
}

// Take threads out of the Threads list. Returns them with where they were.
export function removeRuns(projectId: string, runIds: string[]): { index: number; run: AgentRun }[] {
  const a = getActivity(projectId)
  const out: { index: number; run: AgentRun }[] = []
  a.runs.forEach((run, index) => {
    if (runIds.includes(run.id)) out.push({ index, run })
  })
  if (!out.length) return out
  // A full list's oldest start is remembered first: one fewer thread must not make older requests' helpers look lost.
  const from = nextHistoryFrom(a.historyFrom, a.runs)
  if (from !== undefined) a.historyFrom = from
  a.runs = a.runs.filter((r) => !runIds.includes(r.id))
  a.waiting = a.waiting.filter((w) => !runIds.includes(w.agentId))
  changed(projectId)
  return out
}

// Undo: put them back where they were.
export function restoreRuns(projectId: string, runs: { index: number; run: AgentRun }[]): number {
  const a = getActivity(projectId)
  let n = 0
  for (const { index, run } of [...runs].sort((x, y) => x.index - y.index)) {
    if (a.runs.some((r) => r.id === run.id)) continue
    a.runs.splice(Math.min(index, a.runs.length), 0, run)
    n++
  }
  if (n) changed(projectId)
  return n
}

// A milestone plan (planControl.ts): a worker's, or the orchestrator's own. False: no such thread.
export function setPlan(projectId: string, agentId: string, plan: MilestonePlan | undefined, retirementReason: ParentPlanRetirementReason = 'delegated'): boolean {
  const a = getActivity(projectId)
  if (agentId === 'orchestrator') {
    if (plan) a.orchestratorPlan = plan
    else retireParentPlan(a, retirementReason, Date.now())
  } else {
    const run = a.runs.find((r) => r.id === agentId)
    if (!run) return false
    if (plan) {
      // The one place a run's plan is saved: when each step began and closed is recorded here, from the plan
      // saved before (src/shared/milestones.ts stampMilestones), whichever path changed it.
      run.plan = stampMilestones(run.plan, plan, Date.now(), run.steps)
      run.phaseMark = phaseMarkFor(run.plan, run.steps, run.phaseMark)
    } else delete run.plan
  }
  changed(projectId)
  return true
}

// A working helper whose plan still shows the step it began many tool calls ago: one short reminder to tick it off
// (src/shared/planTick.ts), added to its next tool call's context (orchestrator.ts). Counted per step, in memory only.
const planTicksSent = new Map<string, number>()
export function planTickInput(projectId: string, agentId: string): string | null {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  if (!run?.plan || run.endedAt) return null
  const mark = run.phaseMark && run.phaseMark.phase === milestonePhase(run.plan) ? run.phaseMark.steps : undefined
  const base = `${projectId}\u0000${agentId}\u0000`
  const probe = planTickNote({ plan: run.plan, steps: run.steps, markSteps: mark, offset: run.planStepOffset, sent: 0 })
  if (!probe) return null
  const sent = planTicksSent.get(base + probe.key) ?? 0
  const note = sent ? planTickNote({ plan: run.plan, steps: run.steps, markSteps: mark, offset: run.planStepOffset, sent }) : probe
  if (!note) return null
  planTicksSent.set(base + note.key, sent + 1)
  if (planTicksSent.size > 2000) planTicksSent.delete(planTicksSent.keys().next().value!)
  return note.text
}

// The orchestrator's own QQloop (qqLoopControl.ts; a worker's is saved on its run as `qq`).
export function setOrchestratorQQ(projectId: string, qq: ProjectActivity['orchestratorQQ']): void {
  const a = getActivity(projectId)
  if (qq) a.orchestratorQQ = qq
  else delete a.orchestratorQQ
  changed(projectId)
}

// What an agent is on right now, from its task list (planControl.ts, src/shared/stepHint.ts). Not saved;
// nothing is sent when it hasn't changed.
export function setStepHint(projectId: string, agentId: string, hint: StepHint | undefined): void {
  const a = getActivity(projectId)
  if (sameHint(a.stepHints?.[agentId], hint)) return
  if (hint) (a.stepHints ??= {})[agentId] = hint
  else if (a.stepHints) {
    delete a.stepHints[agentId]
    if (!Object.keys(a.stepHints).length) delete a.stepHints
  }
  changed(projectId)
}

export function updateExternalRun(projectId: string, runId: string, change: Partial<AgentRun>): void {
  const a = getActivity(projectId)
  const run = a.runs.find((r) => r.id === runId)
  if (!run) return
  // Evani.App's own hand-over mark is written only where a run is linked (src/shared/adminJobChain.ts), never here.
  const { appHandover: _mark, ...rest } = change
  Object.assign(run, rest)
  // Marked a tab's helper after its start (threadDirect.ts startFresh for a tab): it never carries a job's yes (R2-M2).
  if (run.tabHelper) delete run.appHandover
  // A carry-on link set after the start (a fresh helper for a thread): it keeps that thread's job and task.
  if (run.start && Object.hasOwn(change, 'continues')) applyStart(projectId, a.runs, run, { bound: run.start.bound, ctx: { ticket: run.start.ticket, mode: run.start.mode, named: {}, sources: { earlierTurn: false }, request: null, ...(run.workerModelJob ? { token: run.workerModelJob } : {}) } })
  changed(projectId)
}

// ---- Stage 5 S3: every start's ids (src/shared/startPacket.ts, src/main/startBinding.ts) ----

export const NAMED_TASK_WHY = 'Carried on the task it was started for'
// Never breaks a start or a hook: a problem here leaves today's binding as it is (and is logged).
function startContextSafe(projectId: string, o: Parameters<typeof startContext>[1], runs: readonly AgentRun[]): StartContext | undefined {
  try { return startContext(projectId, o, runs) } catch (e) { bindingProblem('context', e); return undefined }
}
function keepBriefSafe(projectId: string, run: AgentRun, prompt: string | undefined): void {
  try { keepFirstBrief(projectId, run, prompt) } catch (e) { bindingProblem('brief', e) }
}
// Its task's root brief, on its record (src/shared/rootBrief.ts): its own words, or the worker's it carries on.
function keepRootSafe(projectId: string, run: AgentRun, prompt: string | undefined, runs: readonly AgentRun[]): void {
  try {
    const before = run.continues ? runs.find((r) => r.id === run.continues && r.id !== run.id) : undefined
    const key = keepRootBrief(projectId, run, prompt, before)
    if (key) run.briefKey = key
  } catch (e) { bindingProblem('root brief', e) }
}
function namedHeadSafe(projectId: string, runs: readonly AgentRun[], ctx: StartContext): AgentRun | undefined {
  try { return namedTaskHead(projectId, runs, ctx) } catch (e) { bindingProblem('named task', e); return undefined }
}
let bindingLog: ((what: string, error: string) => void) | undefined
export function setBindingLog(fn: (what: string, error: string) => void): void { bindingLog = fn }
const bindingProblem = (what: string, e: unknown): void => { try { bindingLog?.(what, String((e as Error)?.message ?? e).slice(0, 300)) } catch { /* logging never fails a start */ } }

// `self`: a helper resumed under its own id: its ids come from its own records.
function applyStart(projectId: string, runs: readonly AgentRun[], run: AgentRun, o: { ctx?: StartContext; parent?: AgentRun; self?: boolean; bound: BoundBy }): void {
  let b: ReturnType<typeof bindRun>
  try {
    b = bindRun(projectId, o.self ? { ...run, continues: run.id } : run, runs, { ...(o.ctx ? { ctx: o.ctx } : {}), ...(o.parent ? { parent: o.parent } : {}), bound: o.bound })
  } catch (e) { bindingProblem('start', e); return }
  if (!b) return
  run.start = b.ids
  if (b.ids.mode !== 'on' || o.self) return
  // On: the ids decide where it is filed and which permissions (its request's token) follow it.
  run.submittedRequest = b.request ?? null
  if (b.token) run.workerModelJob = b.token
  // A job of its own (no request) gets a token of its own, empty of choices, so its pick-ups and messages are
  // bound to it like any other job's (workerResume.ts send, chat.ts recoveryOf), never to another job's.
  else if (!b.request) run.workerModelJob = o.ctx?.token ?? issueWorkerModelJob(projectId, [])
  if (b.qqTaskId && !run.qqTaskId) run.qqTaskId = b.qqTaskId
}

// Claude's Agent tool: the ticket in the agent's first message confirms which start it is (design 4.2). Until
// then it is held on today's per-type order; a ticket that names another start's launch swaps the two (two
// helpers of one type started together, whose agents came up in the other order). No ticket within about 3 s:
// the order stands, logged, never refused.
let ticketReader: ((project: Project, runId: string) => string | null) | undefined
export function setTicketReader(fn: (project: Project, runId: string) => string | null): void { ticketReader = fn }
const TICKET_TRIES_MS = [250, 1_000, 2_000]
// What a launch gave its agent (swapped with the start when a ticket shows two agents came up the other way round).
const LAUNCH_FIELDS = ['task', 'start', 'submittedRequest', 'workerModelJob', 'qqTaskId', 'topic', 'topicFrom', 'continues', 'continuesWhy', 'plan', 'handoverAt', 'phaseMark', 'model', 'modelProvider', 'modelUserSelected', 'launchedBy', 'launchedFrom'] as const
function confirmTicket(project: Project, runId: string, tries = 0): void {
  const t = setTimeout(() => {
    const a = getActivity(project.id)
    const run = a.runs.find((r) => r.id === runId)
    if (!run?.start || run.start.bound !== 'order') return
    let found: string | undefined
    try { found = ticketIn(ticketReader?.(project, runId)) } catch { found = undefined }
    if (!found) {
      if (tries + 1 < TICKET_TRIES_MS.length) return confirmTicket(project, runId, tries + 1)
      return bindingProblem('ticket', `no ticket in ${runId}'s first message: its launch order stands`)
    }
    if (found !== run.start.ticket) {
      const other = a.runs.find((r) => r.id !== runId && r.start?.ticket === found && r.start.bound === 'order')
      if (!other) return bindingProblem('ticket', `${runId}'s ticket names no start still held on order`)
      const mine = Object.fromEntries(LAUNCH_FIELDS.map((k) => [k, run[k]]))
      for (const k of LAUNCH_FIELDS) { (run as any)[k] = other[k]; (other as any)[k] = mine[k] }
      for (const r of [run, other]) { for (const k of LAUNCH_FIELDS) if ((r as any)[k] === undefined) delete (r as any)[k]; if (r.start) r.start = { ...r.start, bound: 'ticket' } }
      // Its ticket named its own launch: who started it is sure now (AgentRun.launchRival).
      delete run.launchRival
      bindingProblem('ticket', `${runId} and ${other.id} came up in the other order: their starts were swapped by ticket`)
    } else {
      run.start = { ...run.start, bound: 'ticket' }
      delete run.launchRival
    }
    changed(project.id)
  }, TICKET_TRIES_MS[tries])
  t.unref?.()
}
