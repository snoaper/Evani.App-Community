// Thread tidy, wired to the app (the rules: threadTidyCore.ts). Runs on close-off
// events only, never on a loop: a worker's stop, the orchestrator's turn ending, Claude
// Code saying a task stopped or failed, an orchestrator's session ending, and once at
// start-up. No model calls. It also serves the orchestrator's threads_list_stale and
// threads_archive tools (threadTidyTool.ts) and the Threads tab's Restore button.
//
// Other jobs can mark threads as live (never tidied) with addTidyHold, and archive or
// restore threads with archiveThread / restoreArchivedThread.

import type { AgentRun, Project, ThreadArchive } from '../shared/types'
import { archiveRuns, endRuns, getActivity, noteTidied, notifyStateChanged, onHookEvent, relinkRun, unarchiveThread, updateExternalRun } from './activity'
import * as chat from './chat'
import { findProject, getState, getThreadMarks, updateState } from './store'
import {promptGroups} from '../shared/promptGroups'
import {aliasKeys,archiveFor} from '../shared/archiveKey'
import {shownPromptGroups} from '../shared/threadTopics'
import type {SentMessageView} from '../shared/sentMessageEdits'
import {promptArchiveIds,shelveIds} from './promptArchiveCore'
import { toolGate } from './toolGate'
import { jobPauses } from './jobPause'
import { isVibeDeckPaused } from './pausedWorkers'
import { askRequests, pendingAsks, settleAttention } from './askUserControl'
import { clearTaskContinuation, noteCompletionInputs, taskContinuation } from './completionRequestBridge'
import { workLogKnown } from './workLog'
import { transcriptLookupKey } from './workerTranscriptCore'
import { getThreadReviews } from './threadReview'
import { setThreadTidyDesk } from './threadTidyTool'
import { factsFor } from './threadOverview'
import { AGED_OUT_LABEL, AGED_OUT_REASON, agedOutRequestRows, decideRequestGroupArchive, decideRequestRowArchive, requestGroupOf, requestGroups, requestOnlyGroups, requestRowIdOf, staleRequestRows, type RequestRowFacts } from './requestRowCore'
import { endNeverStartedRuns, nextGhostCheckAt } from './ghostWorker'
import { closeThreads, runningOf, setRowArchiver } from './closingArchive'
import { closingText } from './closingArchiveCore'
import { archiveResultText, createTidyLogLookups, decideArchive, planTidy, staleListText, type TaskEnd, type TidyFacts, type TidyPlan } from './threadTidyCore'

const DEBOUNCE_MS = 5_000 // after a close-off event: lets the worker's own stop event land first

// Agents once seen among Claude Code's running tasks, and how it said tasks ended.
const seenLive = new Set<string>()
const taskEnds = new Map<string, { status: TaskEnd; summary: string }>()
const transcriptKnown = createTidyLogLookups()

// ---- Holds: things other jobs know are live ----

export interface TidyHold {
  held?: (projectId: string) => Iterable<string> // agent ids that are live (e.g. resuming, waiting for usage)
  pausing?: (projectId: string) => boolean // this project's work is being paused or resumed
}
const holds: TidyHold[] = []
export function addTidyHold(hold: TidyHold): void {
  holds.push(hold)
}

function facts(project: Project, withReviews?: TidyFacts['reviews']): TidyFacts {
  const held = new Set<string>()
  for (const v of jobPauses()) if (v.projectId === project.id) held.add(v.agentId)
  for (const r of getActivity(project.id).runs) if (isVibeDeckPaused(r.id) && !r.endedAt) held.add(r.id)
  let pausing = toolGate.isClosedFor(project.id)
  for (const h of holds) {
    try {
      for (const id of h.held?.(project.id) ?? []) held.add(id)
      pausing ||= !!h.pausing?.(project.id)
    } catch {
      // A hold's problem mustn't break the tidy.
    }
  }
  const status = chat.chatStatus(project.id)
  return {
    now: Date.now(),
    connected: status.connected || status.starting,
    pausing,
    liveTasks: new Set(chat.liveAgentTasks(project.id)),
    seenLive,
    taskEnds: new Map([...taskEnds].map(([id, e]) => [id, e.status])),
    held,
    asks: new Set(pendingAsks(project.id).map((r) => r.agentId).filter((id): id is string => !!id)),
    ...(withReviews ? { reviews: withReviews } : {})
  }
}

// Cheap stand-ins for reviews, for threads that might be "gone": finished, no files,
// and no transcript any more (a full review runs git; this only looks for a file).
type ReviewFacts = Record<string, NonNullable<TidyFacts['reviews']>[string]>

function goneFacts(project: Project, runs: AgentRun[]): NonNullable<TidyFacts['reviews']> {
  const marks = getThreadMarks(project.id)
  const out: ReviewFacts = {}
  for (const r of runs) {
    if (!r.endedAt || r.archived || r.files?.length || r.sessionId || r.worker === 'app-studio') continue
    // A report, or a confirmed delivery for this end, already keeps the thread
    // (planTidy). Other lookups finish off the main thread. A change of session,
    // restart or new end never reuses a stale result.
    const kept = !!r.summary?.trim() || r.deliveryConfirmed?.endedAt === r.endedAt
    const key = transcriptLookupKey(project.id, r.id, r, { sessionId: project.sessionId, account: project.accountId }) + '\n' + r.endedAt
    const found = kept || transcriptKnown(key, () => workLogKnown(project, r), () => schedule(project.id))
    out[r.id] = { state: marks[r.id] === 'verified' ? 'verified' : 'review', uncommitted: [], unknown: found === false }
  }
  return out
}

// ---- Running it ----

export function tidyNow(projectId: string): TidyPlan | null {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return null
  // Helper entries that never started (no process anywhere, no saved conversation) end first, so they hold nothing open.
  const ghosts = endNeverStartedRuns(projectId)
  const runs = getActivity(projectId).runs
  // A thread's review is its latest worker's; segments without a transcript count as gone too.
  const plan = planTidy(runs, facts(project, goneFacts(project, runs)))
  for (const e of plan.end) {
    const summary = taskEnds.get(e.id)?.summary?.trim() ?? ''
    endRuns(projectId, [e.id], e.how ? '' : summary.slice(0, 2000), e.how ?? null)
    taskEnds.delete(e.id)
  }
  for (const l of plan.relink) relinkRun(projectId, l.id, l.continues, l.why)
  let archived = 0
  for (const s of plan.archive) if (archiveRuns(projectId, s.ids, { at: Date.now(), reason: s.why, auto: true }) > 0) archived++
  const count = plan.end.length + plan.relink.length + archived + ghosts.length
  if (count) noteTidied(projectId, count)
  void archiveAgedOutRows(projectId).catch(() => {})
  // An entry too young to judge a ghost yet is looked at again when it comes of age.
  const young = nextGhostCheckAt(projectId)
  const again = Math.min(plan.recheckAt ?? Infinity, young ?? Infinity)
  if (again < Infinity) schedule(projectId, Math.max(DEBOUNCE_MS, again - Date.now() + 500))
  return plan
}

// Stale request rows (requestRowCore.ts agedOutRequestRows): a finished reply whose helpers' history
// has aged out leaves Pending action by itself, archived with its reason (Retry and Restore still work).
// Runs with every tidy, so at start-up too: once archived, the saved archive keeps it out after a restart.
async function archiveAgedOutRows(projectId: string): Promise<number> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return 0
  const f = facts(project)
  const o = await factsFor(projectId)
  // Every card of the project, ones still being worded included: none of them is ever tidied away.
  const asks = askRequests().filter((r) => r.projectId === projectId)
  const rows = agedOutRequestRows({ ...o, asks, now: f.now, pausedJobs: new Set([...o.pausedJobs, ...f.held]), pausing: f.pausing, restored: findProject(projectId).promptRestores })
  let n = 0
  for (const row of rows) {
    try {
      setPromptArchived(projectId, row.key, [...o.submissions], false, false, { reason: AGED_OUT_REASON, label: AGED_OUT_LABEL, auto: true })
      n++
    } catch {
      // Best effort: it stays where it is and is looked at again with the next tidy.
    }
  }
  if (n) noteTidied(projectId, n)
  return n
}

const timers = new Map<string, NodeJS.Timeout>()
function schedule(projectId: string, ms = DEBOUNCE_MS): void {
  const t = timers.get(projectId)
  if (t) clearTimeout(t)
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId)
      try {
        tidyNow(projectId)
      } catch {
        // Tidying is best effort.
      }
    }, ms)
  )
}

// ---- Archive and restore (the tool, the Restore button, other jobs) ----

export function archiveThread(projectId: string, id: string, reason: string, label?: string): { ok: boolean; why?: string } {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return { ok: false, why: 'No such project.' }
  try { endNeverStartedRuns(projectId) } catch { /* best effort */ }
  const d = decideArchive(getActivity(projectId).runs, [id], facts(project))
  const a = d.archive[0]
  if (!a) return { ok: false, why: d.refused[0]?.why ?? 'Nothing to archive.' }
  const archive: ThreadArchive = { at: Date.now(), reason: reason.trim().slice(0, 200) || 'Tidied', ...(label ? { label } : {}) }
  archiveRuns(projectId, a.ids, archive)
  return { ok: true }
}

export function restoreArchivedThread(projectId: string, id: string): number {
  return unarchiveThread(projectId, id)
}

// `owner`: the owner's own click (threads:archivePrompt from the Threads tab, desktop or phone). It
// is never refused and stays archived until the owner restores it (src/shared/ownerArchive.ts). The
// orchestrator's request-row archive (archiveFromTool below) never passes it.
// `by`: the orchestrator closing a whole request row (thread_archive / threads_archive on its
// "request:<id>" or row key): its own reason and label, never "Archived by you", and the owner isn't
// told they archived it.
// `by.auto`: Evani.App's own archive of a stale row (archiveAgedOutRows), marked auto like the thread tidy's.
// `closed`: the close of a row whose helpers were still working has completed (closingArchive.ts): archive it now.
export function setPromptArchived(projectId:string,key:string,submissions:SentMessageView[],restore=false,owner=false,by?:{reason:string;label:string;auto?:boolean},closed=false){
  const tool=!!by&&!owner
  const project=findProject(projectId)
  const runs=getActivity(projectId).runs
  // The group as the Threads tab shows it (by topic, threadTopics.ts), else as filed by request.
  const whole=shownPromptGroups(runs,submissions,project.id,project.path,getState().settings.threadGrouping,Date.now()).find(g=>g.id===key)??promptGroups(runs,submissions,project.id,project.path).find(g=>g.id===key)
  if(!whole)throw Error('This prompt is no longer available in this project.')
  const archive:ThreadArchive&{revision?:number}={at:Date.now(),reason:tool?by!.reason:'Archived by you',...(tool?{label:by!.label}:{}),...(tool&&by!.auto?{auto:true as const}:{}),revision:whole.submission?.revision,...(owner?{byUser:true as const}:{})}
  if(restore){for(const thread of whole.threads)restoreArchivedThread(projectId,thread.head.id)}
  else{
    const ids=promptArchiveIds(whole,facts(project),owner)
    // A helper of it still works: the row closes instead (closingArchive.ts). Each running helper is told to wrap up,
    // its row reads "Closing…", and this archive runs by itself once nothing of it runs (at most 30 s, then it is stopped).
    if(!closed&&runningOf(projectId,ids).length){
      const {revision:_r,...runArchive}=archive
      closeThreads(projectId,ids,{archive:runArchive,by:owner?'owner':by?.auto?'app':'orchestrator',key,row:key,...(owner?{owner:true}:{})})
      try{notifyStateChanged(projectId)}catch{/* the close is saved; the window catches up */}
      return getState()
    }
    const shelve=shelveIds(whole)
    if(ids.length){
      const {revision:_revision,...runArchive}=archive
      // The owner's archive replaces an earlier automatic or orchestrator one, so it is absolute too.
      if(owner)for(const r of runs)if(ids.includes(r.id)&&r.archived&&!r.archived.byUser)delete r.archived
      archiveRuns(projectId,ids,runArchive)
    }
    for(const fn of archivedListeners){try{fn(projectId,shelve)}catch{/* one listener's problem mustn't undo the archive */}}
    // Its open decisions are settled as not wanted, and the orchestrator is told (attention.ts). Before the line below, so it sees which cards were open.
    if(ids.length&&!tool)for(const fn of archivedByYouListeners){try{fn(projectId,ids)}catch{/* as above */}}
    // Its cards (failed, a dead worker's question, a report) are done with too.
    void settleAttention(r=>r.projectId===projectId&&!!r.agentId&&ids.includes(r.agentId)&&r.state==='pending',tool?`${by!.label}: ${by!.reason}`:'Archived by you')
  }
  const archivedIds=new Set(whole.threads.flatMap(t=>t.segments.map(r=>r.id)))
  const state=updateState(()=>{
    // The same request may be filed under an earlier account's key too (src/shared/archiveKey.ts). Looked up in the
    // saved map, and only a fresh copy is changed: archiveKey.ts trusts a map it has indexed for the rest of this run.
    const before=project.promptArchives
    const aliases=aliasKeys(before,key)
    const kept=archiveFor(before,key)
    const next={...before}
    for(const k of aliases)delete next[k]
    if(restore){
      project.promptArchives=next
      // Brought back on purpose: the automatic archive of stale rows leaves it alone from now on.
      project.promptRestores={...project.promptRestores,[key]:Date.now()}
    }
    else{
      // The owner's own archive is final (src/shared/ownerArchive.ts): an automatic or orchestrator archive
      // never replaces it (it would drop byUser, and the row could come back). The owner's replaces any.
      next[key]=kept?.byUser&&!owner?kept:archive
      project.promptArchives=next
      const job=project.activeWorkerModelJob
      // A lone thread whose task's job other (unarchived) threads still use leaves it active.
      // A group set apart from its request (promptGroups.ts split) is no more than its own threads here.
      const request=whole.split?undefined:whole.request
      const othersUseJob=!request&&!!job&&runs.some(r=>!archivedIds.has(r.id)&&!r.archived&&r.workerModelJob===job)
      if(job&&!othersUseJob&&(whole.threads.some(t=>t.segments.some(r=>r.workerModelJob===job))||!!request&&taskContinuation(projectId,job)?.request.submissionId===request.submissionId)){
        delete project.activeWorkerModelJob
        clearTaskContinuation(projectId);noteCompletionInputs(projectId,[])
      }
    }
  })
  // Saved: the window hears it now. Before, only the owner's own click reloaded it, so a row the orchestrator
  // archived (thread_archive on "request:<id>") stayed in Pending action on screen while list_threads said Archived.
  try{notifyStateChanged(projectId)}catch{/* the archive is saved; the window catches up on its next reload */}
  return state
}

// Told which runs the user just archived that Evani.App would still pick back up (workerResume.ts stops that).
const archivedListeners:((projectId:string,ids:string[])=>void)[]=[]
export function onUserArchived(fn:(projectId:string,ids:string[])=>void):void{archivedListeners.push(fn)}
// Told every run the user just archived (a prompt's threads, "Archived by you").
const archivedByYouListeners:((projectId:string,ids:string[])=>void)[]=[]
export function onArchivedByYou(fn:(projectId:string,ids:string[])=>void):void{archivedByYouListeners.push(fn)}

async function listStale(projectId: string): Promise<string> {
  const project = findProject(projectId)
  const runs = getActivity(projectId).runs
  const reviews = await getThreadReviews(project).catch(() => null)
  const gone = goneFacts(project, runs)
  const merged: ReviewFacts = { ...gone }
  for (const [id, r] of Object.entries(reviews?.reviews ?? {})) merged[id] = { state: r.state, uncommitted: r.uncommitted, unknown: r.unknown || gone[id]?.unknown }
  const f = facts(project, merged)
  const rows = staleRequestRows(await requestRowFacts(projectId, f))
  return staleListText([...planTidy(runs, f).stale, ...rows], f.now)
}

// What the request-only rows need (requestRowCore.ts): the Threads tab's own facts, plus this project's pause state.
async function requestRowFacts(projectId: string, f: TidyFacts): Promise<RequestRowFacts> {
  const o = await factsFor(projectId)
  return { ...o, now: f.now, pausedJobs: new Set([...o.pausedJobs, ...f.held]), pausing: f.pausing }
}

async function archiveFromTool(projectId: string, ids: string[], reason: string): Promise<{ text: string; isError: boolean }> {
  const project = findProject(projectId)
  // A helper entry that never started holds its thread "still working" for ever (ghostWorkerCore.ts): ended first, so the
  // archive decides on the thread as it is (2026-11-03: this tool refused Airport Manager's finished thread all day).
  try { endNeverStartedRuns(projectId) } catch { /* best effort: the decision below stays as safe as before */ }
  const reviews = await getThreadReviews(project).catch(() => null)
  const f = facts(project, reviews ? Object.fromEntries(Object.entries(reviews.reviews).map(([id, r]) => [id, { state: r.state, uncommitted: r.uncommitted, unknown: r.unknown }])) : undefined)
  // A request-only row (list_threads' "request:<id>", or its bare id) has no thread: it archives
  // through the Threads tab's own prompt archive (setPromptArchived).
  const runs = getActivity(projectId).runs
  const rf = await requestRowFacts(projectId, f)
  const onlyRows = requestOnlyGroups(rf)
  const rowIds = ids.filter((id) => {
    const t = String(id).trim()
    return !runs.some((r) => r.id === t) && onlyRows.some((g) => g.request!.submissionId === requestRowIdOf(t))
  })
  const rows = decideRequestRowArchive(rf, rowIds)
  // A whole request row with threads ("request:<id>" or its tabRow key): a finished or no longer
  // needed job, closed in one call however its threads read (failed, unfinished, escalated, verified).
  const groups = requestGroups(rf)
  const groupIds = ids.filter((id) => !rowIds.includes(id) && !runs.some((r) => r.id === String(id).trim()) && !!requestGroupOf(groups, id))
  const whole = decideRequestGroupArchive(rf, groupIds)
  const d = decideArchive(runs, ids.filter((id) => !rowIds.includes(id) && !groupIds.includes(id)), f)
  for (const a of d.archive) archiveRuns(projectId, a.ids, { at: Date.now(), reason: reason.trim().slice(0, 200) })
  // A helper still working: told to wrap up, archived by itself once it stops (closingArchive.ts).
  for (const c of d.closing) closeThreads(projectId, c.ids, { archive: { at: Date.now(), reason: reason.trim().slice(0, 200) || 'Tidied' }, by: 'orchestrator', key: c.id })
  const lines: string[] = []
  let closed = 0
  for (const a of whole.archive) {
    try {
      setPromptArchived(projectId, a.key, [...rf.submissions], false, false, { reason: reason.trim().slice(0, 200) || 'Tidied', label: 'Archived by the orchestrator' })
      if (a.running.length) lines.push(`${closingText(a.title, a.id, a.running.length)} Uncommitted files stay on disk, untouched.`)
      else lines.push(`Archived request row "${a.title}" (${a.id}) with its ${a.threads} thread${a.threads === 1 ? '' : 's'}. Uncommitted files stay on disk, untouched. The user can restore it from Archived in the Threads tab; thread_restore brings it back.`)
      closed++
    } catch (e) {
      whole.refused.push({ id: a.id, title: a.title, why: e instanceof Error ? e.message : String(e) })
    }
  }
  for (const r of whole.refused) lines.push(`Not archived ${r.title ? `"${r.title}" ` : ''}(${r.id}): ${r.why}`)
  for (const a of rows.archive) {
    try {
      // The orchestrator's archive, with its reason: never "Archived by you" (see setPromptArchived's `by`).
      setPromptArchived(projectId, a.key, [...rf.submissions], false, false, { reason: reason.trim().slice(0, 200) || 'Tidied', label: 'Archived by the orchestrator' })
      lines.push(`Archived request row "${a.title}" (${a.id}). The user can restore it from Archived in the Threads tab; thread_restore brings it back.`)
    } catch (e) {
      rows.refused.push({ id: a.id, title: a.title, why: e instanceof Error ? e.message : String(e) })
    }
  }
  for (const r of rows.refused) lines.push(`Not archived ${r.title ? `"${r.title}" ` : ''}(${r.id}): ${r.why}`)
  const threadText = ids.length > rowIds.length + groupIds.length ? archiveResultText(d) : ''
  return { text: [threadText, ...lines].filter(Boolean).join('\n') || 'Nothing to archive.', isError: !d.archive.length && !d.closing.length && !rows.archive.length && !closed }
}

// ---- Wiring ----

export function setupThreadTidy(): void {
  setThreadTidyDesk({ list: listStale, archive: archiveFromTool })
  // A row closed while its helpers worked: its own archive, once nothing of it runs (closingArchive.ts).
  setRowArchiver(async (projectId, closing) => {
    if (!closing.row) return
    const o = await factsFor(projectId)
    const a = closing.archive
    setPromptArchived(projectId, closing.row, [...o.submissions], false, !!closing.owner, closing.owner ? undefined : { reason: a.reason, label: a.label ?? 'Archived by the orchestrator', ...(a.auto ? { auto: true } : {}) }, true)
  })

  onHookEvent((project, event, _a, input) => {
    const agentId: string | undefined = input?.agent_id
    if (agentId && (event === 'PreToolUse' || event === 'SubagentStart') && !seenLive.has(agentId) && chat.liveAgentTasks(project.id).includes(agentId)) seenLive.add(agentId)
    if (event === 'SubagentStart' && agentId) taskEnds.delete(agentId) // resumed: working again
    if (event === 'SubagentStop' || event === 'Stop') schedule(project.id)
  })

  chat.onTaskEvent((projectId, e) => {
    const run = getActivity(projectId).runs.find((r) => r.id === e.taskId)
    if (e.kind === 'started') {
      seenLive.add(e.taskId)
      taskEnds.delete(e.taskId)
      // Claude Code's own name for the task beats a guess from an earlier, refused call.
      const description = e.description?.trim()
      if (run && description && !run.endedAt && run.steps === 0 && run.task !== description) updateExternalRun(projectId, run.id, { task: description })
      return
    }
    if (!run) return
    const status: TaskEnd = e.status === 'failed' ? 'failed' : e.status === 'stopped' ? 'stopped' : 'completed'
    taskEnds.set(e.taskId, { status, summary: e.summary ?? '' })
    schedule(projectId)
  })

  chat.onChatEnded((projectId) => schedule(projectId))

  // Once at start-up (threads from before the restart).
  for (const p of getState().projects) schedule(p.id, 20_000)

  // Test instances only (headless, VIBEDECK_CHAT_TEST=1): the tools' own paths, for scripts/threadtidy-ui-check.mjs.
  if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
    ;(globalThis as any).__vibedeckTidyTest = { list: listStale, archive: archiveFromTool, tidyNow, restore: restoreArchivedThread }
  }
}
