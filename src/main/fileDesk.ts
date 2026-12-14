// The shared file record (Stage 5b, step C0: docs/refactor/stage5b-file-coordination.md 12.2), wired to the running app.
//
// Behind Stage 2's switches files.coordination (the stage's own) and files.shadow (src/shared/featureFlags.ts; both
// "shadow" by default: it only records, like jobs.shadow). While they aren't off, every Claude Code session's steps
// (orchestrator.ts) and every OpenAI helper's (codexGuard.ts) feed the record in <data>/files/registry.sqlite
// (fileDeskCore.ts) through fileDeskHookCore.ts; the Files tab's folder watch, a slow sweep and the start-up look find
// changes made outside Evani.App; tasks that ended in the job record (S0) have their changes compacted; old entries
// are tidied once a day.
//
// C2's reservations ride on the same hooks behind files.reserve: "shadow" by default (each edit's reservation is kept in
// the record as "on" would, and a would-be refusal logged to logs/files-shadow.jsonl as a path and a reason; nothing is
// refused, told or offered); "on" refuses an edit of a file someone else holds, on every engine, tells holders and
// waiters at their next step, and offers files_reserve and files_release.
//
// C3's check rides on the same edit step behind files.staleEdits: "shadow" by default (each in-place edit checked
// against the version its agent has, and a would-be refusal logged as a path, a reason and counts); "on" refuses an edit
// from a stale copy with every change since, on every engine, and the agent reads again and carries on.
//
// C4's acceptance desk behind files.accept: "shadow" by default (each merge made by hand into the main branch is
// compared with what the desk would have decided, and the difference logged as names and counts; files_submit is not
// offered); "on" offers files_submit: a helper's copy joins the main version only through the checks, as one change set,
// and a late submission is refused with every change since; "off" compares and offers nothing. A crash in the middle of
// an acceptance is finished or undone when the record opens (always, whatever the switch: the main version is never
// left half moved).
//
// C5's copies behind files.copies (and only with files.accept on, since a copy's work joins only through the desk):
// "shadow" by default (each helper start decided and logged, "would make a copy here"; nothing made); "on": every helper
// task that changes files in a git folder gets its own copy in Evani.App's work folder (scripts/devWork.mjs), keyed by its
// task so a helper picked back up after a pause, a restart or a crash works on in the same copy; its work is submitted
// by Evani.App when its task ends with a report; a copy is tidied once its task ended and its work is in the main
// version, and never while it holds work that isn't. The tidying of such copies runs whatever the switch says.
//
// C6's view behind files.view: "shadow" by default (the view of every open Files tab and each job's files worked out
// as "on" would, and logged as counts when they change; nothing shown); "on": the Files tab marks who has each file
// reserved, who is changing it and its revision, and lists the helpers' copies; each job's row names the files it
// holds. Read only, never on a step's path (fileDeskViewCore.ts).
//
// Until then nothing is refused. C1's change notes, start digest and three look-ups (files_status, files_changes, files_diff) ride
// on the same hooks behind files.notices: "shadow" by default (each note worked out and logged to
// logs/files-shadow.jsonl as paths and counts, never given; no tool offered), "on" gives them. Nothing is shown to the
// owner. Off, safe mode or tripped off: no hook does anything, nothing is opened, read or written; the database is left
// as it is. A record that can't be opened or written trips files.shadow off (FILES-101), never the app.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { Numbers, Who } from '../shared/fileDesk'
import { savePoint } from './commons/engine'
import { checkRecordOffThread, checkVerdict, createFileDesk, type FileDesk } from './fileDeskCore'
import { createWalCheckpointer } from './walCheckpointCore'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { reserveManagedWorkspace } from './workspaceRouter'
import { findWorkspaceOwner } from './workspaceOwnerCore'
import { diskKeptPaths } from './diskClean'
import { touchesKeep } from './storageInventoryCore'
import { sizeKey } from './diskFastScanCore'
import type { CopyEvent, CopyRow, TaskEnding } from './fileDeskCopiesCore'
import { copiesModeOf, fileDeskRuns, noticeMode, type NoticeMode } from './fileDeskHookCore'
import { wireFileDesk } from './fileDeskEntry'
import { setFileToolsDesk } from './fileDeskTool'
import { switchMode, tripSwitch } from './featureFlags'
import { jobRecordsOf } from './jobShadow'
import { chainsOf, derivedId, engineOf, requestKey, threadKey } from './jobBridgeCore'
import { getActivity, nudgeActivity, setActivityFiles, updateExternalRun } from './activity'
import { threadHeld } from './diskJobsCore'
import { jobPauses } from './jobPause'
import { createDeskViews, type DeskViews } from './fileDeskViewCore'
import type { FileDeskView } from '../shared/fileDesk'
import { getState } from './store'
import { onWatchedFilesChanged } from './files'
import { healthLog } from './freezeWatch'
import { saveThread } from './saveThreadCore'
import { afterHealthReport } from './health'
import { recordFilesEvent } from './jobShadow'
import { waitsChangedSoon } from './jobWaitsHook'
import type { ReserveEvent } from './fileDeskReserveCore'
import type { AcceptEvent } from './fileDeskAcceptCore'

const ENDED = new Set(['done', 'done-with-notes', 'failed', 'stopped'])
const SETTLE_MS = 60_000 // compaction of ended tasks, idle closes
const SWEEP_MS = 5 * 60_000 // every known scope looked at (changes made while nothing watched)
const TIDY_MS = 24 * 3600_000
const FIRST_MS = 30_000 // after start-up: the start-up look at every known scope
const NO_RECORD_END_MS = 10 * 60_000 // without the job record: a task whose last run ended this long ago counts as ended
const VIEW_TICK_MS = 5_000 // C6: the owner's view's slow look (the switch turning, a view gone stale)

let desk: FileDesk | null = null
let tripped: string | null = null
let opened = false

const running = (): boolean => !tripped && fileDeskRuns(switchMode('files.coordination'), switchMode('files.shadow'))

function trip(why: string): void {
  if (tripped) return
  tripped = why
  healthLog('files-desk-off', { why })
  tripSwitch('files.shadow', why) // off until the owner turns it on again (Stage 2: the step's own watch fired)
  try { desk?.close() } catch { /* already closed */ }
  desk = null
}

// ---- Who a step belongs to: the agent, orchestrator or helper, its engine, and its job and task (S0 ids) ----

const whoCache = new Map<string, { who: Who; at: number }>()
const taskProject = new Map<string, { projectId: string; root: string }>()
const jobProject = new Map<string, string>()

function who(projectId: string, agentId: string, engine?: string): Who {
  const k = `${projectId}/${agentId}`
  const hit = whoCache.get(k)
  if (hit && Date.now() - hit.at < (hit.who.task ? 60_000 : 5_000)) return hit.who
  const role = agentId === 'orchestrator' ? 'orchestrator' : 'helper'
  const runs = role === 'helper' ? getActivity(projectId).runs : []
  const run = runs.find((r) => r.id === agentId)
  const w: Who = { agent: k, project: projectId, role, engine: engine ?? (run ? engineOf(run) : 'claude') }
  if (role === 'helper') {
    // The job record first; until its next pass knows the agent, the same ids it will give (jobBridgeCore.ts).
    const jobs = jobRecordsOf(projectId)
    const found = jobs?.flatMap((j) => j.tasks.map((t) => ({ j, t }))).find(({ t }) => t.agents.some((a) => a.id === agentId))
    const chain = chainsOf(runs).find((g) => g.segments.some((s) => s.id === agentId))
    if (found) Object.assign(w, { job: found.j.id, task: found.t.id, taskTitle: found.t.title })
    else if (chain) {
      const req = chain.segments.find((s) => s.submittedRequest)?.submittedRequest
      const key = req && req.projectId === projectId && typeof req.submissionId === 'string' ? requestKey(req.submissionId) : threadKey(chain.id)
      Object.assign(w, { job: derivedId('j', projectId, key), task: derivedId('t', projectId, chain.id), taskTitle: chain.segments[0]?.task })
    }
    if (w.task) taskProject.set(w.task, { projectId, root: chain?.id ?? '' })
    if (w.job) jobProject.set(w.job, projectId)
  }
  if (whoCache.size > 2000) whoCache.clear()
  whoCache.set(k, { who: w, at: Date.now() })
  return w
}

function taskEnded(taskId: string): boolean | null {
  const place = taskProject.get(taskId)
  if (!place) return null
  const jobs = jobRecordsOf(place.projectId)
  const t = jobs?.flatMap((j) => j.tasks).find((x) => x.id === taskId)
  if (t) return ENDED.has(t.state)
  // The record is off or hasn't seen it: the task's thread chain, read the plain way.
  const chain = place.root ? chainsOf(getActivity(place.projectId).runs).find((g) => g.id === place.root) : undefined
  if (!chain) return null
  const head = chain.head
  return !!head.endedAt && !head.paused && Date.now() - head.endedAt > NO_RECORD_END_MS
}

function jobEnded(jobId: string): boolean | null {
  const pid = jobProject.get(jobId)
  if (!pid) return null
  const j = jobRecordsOf(pid)?.find((x) => x.id === jobId)
  return j ? ENDED.has(j.state) : null
}

// Collaborate's shared folders stay under Collaborate's own desk (FILES-062).
let collabCache: { at: number; dirs: string[] } | null = null
const safeId = (id: string) => String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'project'
function excluded(abs: string): boolean {
  if (!collabCache || Date.now() - collabCache.at > 60_000) {
    const share = path.join(app.getPath('userData'), 'collab', 'share')
    collabCache = { at: Date.now(), dirs: getState().projects.filter((p) => fs.existsSync(path.join(share, safeId(p.id)))).map((p) => path.resolve(p.path, 'shared')) }
  }
  const a = path.resolve(abs).toLowerCase()
  return collabCache.dirs.some((d) => a === d.toLowerCase() || a.startsWith(d.toLowerCase() + path.sep))
}

const homes = (p: { id: string; path: string }): string[] => {
  const live = getState().projects.find((x) => x.id === p.id)
  return [live?.path ?? p.path, ...(live?.allowedPaths ?? [])]
}

// ---- C1: change notes (files.notices; "shadow" by default: worked out and logged, never given) ----

// As far as files.coordination allows, and only while the record itself runs (the notes are read from it).
const notices = (): NoticeMode => (running() ? noticeMode(switchMode('files.coordination'), switchMode('files.notices')) : 'off')
// C2: reservations, as far as files.coordination allows (the same rule as the notes).
const reserveMode = (): NoticeMode => (running() ? noticeMode(switchMode('files.coordination'), switchMode('files.reserve')) : 'off')
// C3: every in-place edit checked against the version its agent has, as far as files.coordination allows.
const staleMode = (): NoticeMode => (running() ? noticeMode(switchMode('files.coordination'), switchMode('files.staleEdits')) : 'off')
// C4: guarded acceptance, as far as files.coordination allows. "shadow": hand merges compared with what the desk would
// have decided (logged); "on": files_submit offered and copies' work joins the main version through the desk.
const acceptMode = (): NoticeMode => (running() ? noticeMode(switchMode('files.coordination'), switchMode('files.accept')) : 'off')
// C5: copies made by Evani.App, as far as files.coordination allows, and "on" only while files.accept is on too (a copy's
// work joins the main version only through the acceptance desk; without it a copy would have no way back).
const copyMode = (): NoticeMode => (running() ? copiesModeOf(switchMode('files.coordination'), switchMode('files.copies'), acceptMode()) : 'off')
export const workspaceCopiesAvailable = (): boolean => copyMode() === 'on'
// C6: the owner's view, as far as files.coordination allows (read from the record, so only while it runs).
const viewMode = (): NoticeMode => (running() ? noticeMode(switchMode('files.coordination'), switchMode('files.view')) : 'off')

// The Files tab's side (fileActivity.ts, linked from index.ts): its update now, and which tabs are open.
let filesTab: { nudge: (projectId: string) => void; watched: () => Iterable<string> } | null = null
const views: DeskViews = createDeskViews({
  mode: viewMode,
  view: async (projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    const d = p ? deskNow() : null
    return p && d ? d.viewOf(p.path, homes(p), { reserve: reserveMode() === 'on', numbers: numbers(projectId), project: projectId }) : null
  },
  jobFiles: (projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    const d = p && opened ? deskNow() : null
    return p && d ? d.jobFilesOf(projectId, p.path, { numbers: numbers(projectId) }) : null
  },
  watched: () => filesTab?.watched() ?? [],
  nudgeTab: (projectId) => filesTab?.nudge(projectId),
  nudgeRows: (projectId) => nudgeActivity(projectId),
  log: (line) => shadowLog(line)
})

// Use the saved copy owner. There may have been no steps since a restart to populate the in-memory maps.
function copyOwner(row: CopyRow) {
  const projectId = row.project
  if (!projectId || !row.agent?.startsWith(projectId + '/')) return null
  return findWorkspaceOwner(row, projectId, getActivity(projectId).runs, jobRecordsOf(projectId))
}

function taskEnding(_taskId: string, row: CopyRow): TaskEnding | null {
  const owner = copyOwner(row)
  if (!owner || owner.running) return null
  if (owner.task) return ENDED.has(owner.task.state) ? (owner.task.state as TaskEnding) : null
  const { head } = owner.chain
  if (!head.endedAt || head.paused || Date.now() - head.endedAt <= NO_RECORD_END_MS) return null
  const kind = head.end?.kind
  return kind === 'stopped' ? 'stopped' : kind === 'failed' ? 'failed' : 'done'
}
function jobArchived(jobId: string): boolean | null {
  const pid = jobProject.get(jobId)
  if (!pid) return null
  const j = jobRecordsOf(pid)?.find((x) => x.id === jobId)
  return j ? !!j.archived : null
}
// Has the owner let go of a stopped or failed task's work: he archived its thread himself, or marked it resolved?
// (The same word that ends a job for Disk clean-up: diskJobsCore.ts threadNeed.) Null: its thread isn't known.
function copyLetGo(_taskId: string, row: CopyRow): boolean | null {
  const chain = copyOwner(row)?.chain
  return chain ? !!(chain.head.archived?.byUser || chain.head.resolved) : null
}
// Is the task's thread paused or on hold, by Disk clean-up's own reading (diskJobsCore.ts threadHeld: paused, stopped
// and not restored, titled or marked "on hold", put away before it finished)? Its copy then stays even when its task
// ended with a report. Null: its thread isn't known (the copy stays too).
function copyOnHold(_taskId: string, row: CopyRow): boolean | null {
  const chain = copyOwner(row)?.chain
  if (!chain) return null
  const paused = new Set(jobPauses().filter((v) => v.projectId === row.project && (v.phase === 'paused' || v.phase === 'resuming')).map((v) => v.agentId))
  return threadHeld(chain, (id) => paused.has(id))
}

function copyProtection(row: CopyRow, root: string): string | null {
  const projects = getState().projects
  const project = projects.find(p => p.id === row.project)
  if (!project || sizeKey(root) !== sizeKey(project.path)) return 'its registered project could not be verified'
  const copy = sizeKey(row.folder)
  if (projects.some(p => p.path && (sizeKey(p.path) === copy || sizeKey(p.path).startsWith(copy + path.sep)))) {
    return 'it contains a registered project'
  }
  const kept = diskKeptPaths(project.id)
  if (!kept) return 'Disk Clean Up could not confirm what you chose to keep'
  return touchesKeep(root, row.folder, kept) ? 'you kept it or a folder inside it in Disk Clean Up' : null
}
// The task's report, for its automatic submission (design 7.1): the job record's, else its last helper's summary.
function copyReport(row: CopyRow): { summary: string; effects?: string } | null {
  const pid = row.project ?? (row.job ? jobProject.get(row.job) : undefined)
  if (!pid) return null
  const t = jobRecordsOf(pid)?.flatMap((j) => j.tasks).find((x) => x.id === row.task)
  const runId = row.agent && row.agent.startsWith(`${pid}/`) ? row.agent.slice(pid.length + 1) : null
  const text = t?.report?.text || (runId ? getActivity(pid).runs.find((r) => r.id === runId)?.summary : '') || ''
  const line = text.replace(/\s+/g, ' ').trim()
  return line ? { summary: line.slice(0, 200) } : null
}
// A sent-back automatic submission is told to the task's helper once (it carries the same task on in the same copy).
function copySendBack(row: CopyRow, text: string): void {
  if (copyMode() !== 'on' || !row.project || !row.agent?.startsWith(`${row.project}/`)) return
  const runId = row.agent.slice(row.project.length + 1)
  void import('./queueControl').then((m) => m.queue.sendToThread(row.project!, runId, text, 'steer')).catch((e) => healthLog('files-desk', { line: `a copy's sent-back submission not told (${String(e).slice(0, 120)})` }))
}
function copyEvent(e: CopyEvent): void {
  // The run that has the copy now keeps it on its record, so its checkpoints carry it (S0: jobBridgeCore.ts) and a
  // task picked back up carries on in the same copy (S4).
  if ((e.kind === 'copy.made' || e.kind === 'copy.found' || e.kind === 'copy.submitted') && e.row.project && e.row.agent?.startsWith(`${e.row.project}/`)) {
    const runId = e.row.agent.slice(e.row.project.length + 1)
    if (getActivity(e.row.project).runs.some((r) => r.id === runId)) {
      try { updateExternalRun(e.row.project, runId, { copy: { folder: e.row.folder, branch: e.row.branch, ...(e.row.base ? { base: e.row.base } : {}), ...(e.row.head ? { head: e.row.head } : {}) } }) } catch { /* the record never gets in the way */ }
    }
  }
  if (e.kind === 'copy.held' || e.kind === 'copy.gone') healthLog('files-desk', { line: `copy ${e.row.label} ${e.kind === 'copy.held' ? `kept: ${e.why ?? e.row.why ?? ''}` : 'gone'}` })
}

// A submission received, accepted or sent back goes on its job's timeline (files.accept on only).
function acceptEvent(e: AcceptEvent): void {
  try {
    if (acceptMode() !== 'on' || !e.who.job || !e.who.project) return
    recordFilesEvent(e.who.project, { kind: e.kind, jobId: e.who.job, ...(e.who.task ? { taskId: e.who.task } : {}), at: e.at, paths: e.paths, submission: e.submission, ...(e.changeSet ? { changeSet: e.changeSet } : {}), ...(e.reason ? { reason: e.reason } : {}) })
  } catch { /* the timeline never gets in the way */ }
}

// Whether an agent ("<project>/<agent id>") still runs: the orchestrator always (its reservations end by idle time); a
// helper while its run hasn't ended; null when its run isn't known (no decision on a guess).
function agentRunning(agentKey: string): boolean | null {
  const i = agentKey.indexOf('/')
  if (i <= 0) return null
  const projectId = agentKey.slice(0, i)
  const runId = agentKey.slice(i + 1)
  if (runId === 'orchestrator') return true
  const run = getActivity(projectId)?.runs?.find((r) => r.id === runId)
  return run ? !run.endedAt : null
}

// A reservation granted or ended goes on its job's timeline (files.reserve on only: in the shadow it is hypothetical).
function reserveEvent(e: ReserveEvent): void {
  try {
    if (reserveMode() !== 'on' || !e.holder.job || !e.holder.project) return
    recordFilesEvent(e.holder.project, { kind: e.kind, jobId: e.holder.job, ...(e.holder.task ? { taskId: e.holder.task } : {}), at: e.at, paths: e.paths, ...(e.why ? { why: e.why } : {}) })
  } catch { /* the timeline never gets in the way */ }
}
// A helper's wait for a file began or ended: S1's wait desk looks at its project again.
function waitChanged(agents: readonly string[]): void {
  const projects = new Set(agents.map((a) => (a.indexOf('/') > 0 ? a.slice(0, a.indexOf('/')) : '')).filter(Boolean))
  for (const p of projects) waitsChangedSoon(p)
}

// J9·T1 for the job record's ids, across projects (another project's job is named with its project: "Evani.Dev's J4·T1").
let labels: { at: number; jobs: Map<string, { label: string; projectId: string }>; tasks: Map<string, { label: string; projectId: string }> } | null = null
function labelsNow() {
  if (labels && Date.now() - labels.at < 10_000) return labels
  const jobs = new Map<string, { label: string; projectId: string }>()
  const tasks = new Map<string, { label: string; projectId: string }>()
  for (const p of getState().projects) {
    for (const j of jobRecordsOf(p.id) ?? []) {
      jobs.set(j.id, { label: `J${j.no}`, projectId: p.id })
      for (const t of j.tasks) tasks.set(t.id, { label: `J${j.no}·T${t.no}`, projectId: p.id })
    }
  }
  labels = { at: Date.now(), jobs, tasks }
  return labels
}
function numbers(projectId: string): Numbers {
  const named = (hit: { label: string; projectId: string } | undefined): string | null => {
    if (!hit) return null
    if (hit.projectId === projectId) return hit.label
    const other = getState().projects.find((p) => p.id === hit.projectId)?.name
    return other ? `${other}'s ${hit.label}` : hit.label
  }
  return { job: (id) => named(labelsNow().jobs.get(id)), task: (id) => named(labelsNow().tasks.get(id)), project: (id) => getState().projects.find((p) => p.id === id)?.name ?? null }
}

// logs/files-shadow.jsonl (design 12.1): what a note or digest WOULD have been, as paths and counts only (never a
// task's words, a summary or any file's text), once per note.
function shadowLog(line: Record<string, unknown>): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'files-shadow.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`)
  } catch { /* the log never gets in the way */ }
}

const liveRun = (projectId: string, runId: string): boolean => getActivity(projectId).runs.some((r) => r.id === runId && !r.endedAt)

// Opened only once the app has started it (setupFileDesk, at start-up): code that merely builds the step hooks (the
// conformance run, other tests) never opens or writes a record.
let started = false

// The record's check (freeze fix, Nov 2026): its quick_check reads the whole file (~420 MB on the owner's PC, 10–15 s
// from a cold disk), so it runs once a run off the main thread and the record opens without it ('later'). If the
// check finds damage, the record is closed and opened again with the check on opening ('open'): it is set aside and
// rebuilt from git exactly as before. 'unknown' (it couldn't look) concludes nothing, as an open that can't check.
const dbFile = (): string => path.join(app.getPath('userData'), 'files', 'registry.sqlite')
let checkOnOpen = false
let checking: Promise<void> | null = null
function checkOffThread(): Promise<void> {
  checking ??= checkRecordOffThread(dbFile()).then((v) => {
    const verdict = checkVerdict(v)
    if (verdict === 'unknown') healthLog('files-desk', { line: `the record's check couldn't run (${v.slice(0, 160)})` })
    if (verdict !== 'damaged') return
    healthLog('files-desk', { line: `the record's check found damage (${v.slice(0, 120)}); opened again to set it aside and rebuild` })
    checkOnOpen = true
    try { desk?.close() } catch { /* already closed */ }
    desk = null
  })
  return checking
}
// Tests and a support look: the off-thread check's own promise (null before setupFileDesk).
export const fileDeskChecked = (): Promise<void> | null => checking

function deskNow(): FileDesk | null {
  if (!started || !running()) return null
  if (desk) return desk
  try {
    desk = createFileDesk({
      dbFile: dbFile(),
      looksWriter: saveThread(),
      check: checkOnOpen ? 'open' : 'later',
      log: (line) => healthLog('files-desk', { line }),
      taskEnded,
      jobEnded,
      excluded,
      onFault: trip,
      // A close of Evani.App waits briefly for a join's git move in flight, and none begins while it closes (REPO-16).
      moving: (root) => savePoint.begin({ cwd: root, what: 'file-join' }),
      keepContent: () => notices() !== 'off', // files_diff's texts, kept privately (C1)
      agentRunning,
      reserveEvent,
      waitChanged,
      // C4: the timeline, the shadow's comparison of hand merges (names and counts only), J9·T1 for words said later.
      acceptEvent,
      acceptShadow: (line) => { if (acceptMode() !== 'off') shadowLog(line) },
      judgeMerges: () => acceptMode() !== 'off',
      numbers,
      // C5: copies in Evani.App's own work folder outside the project (scripts/devWork.mjs's rule), how tasks ended, the
      // job's archive (a merged copy branch goes then), the report for an automatic submission, and the shadow's log.
      workRoot: (root) => devWorkRoot(root),
      reserveWorkspace: reserveManagedWorkspace,
      taskEnding,
      jobArchived,
      copyLetGo,
      copyOnHold,
      copyProtection,
      copyReport,
      copySendBack,
      copyEvent,
      copyShadow: (line) => { if (copyMode() !== 'off') shadowLog(line) },
      // C6: the owner's view looks again a moment after the record changed (never in the step).
      changed: () => views.changed(),
      // The write-ahead log's checkpoints on a thread of their own, never on the main one (walCheckpointCore.ts).
      checkpointer: createWalCheckpointer(dbFile(), { onError: (why) => healthLog('files-desk', { line: `checkpoint: ${why}` }) })
    })
    opened = true
    // Opened without its check: the check runs now, off the main thread (once a run; started at setup already).
    if (!checkOnOpen) void checkOffThread()
    if (desk.readOnly) healthLog('files-desk', { line: desk.status().why ?? 'read only' })
  } catch (e) {
    trip(`the file record could not be opened (${String((e as Error)?.message ?? e).slice(0, 200)})`)
    return null
  }
  return desk
}


let timers: NodeJS.Timeout[] = []
let copySweeping = false
export function setupFileDesk(): void {
  started = true
  if (running()) void checkOffThread()
  // The step hooks (orchestrator.ts, codexGuard.ts) reach the record through fileDeskEntry.ts from now on; C1's notes
  // and digest ride on the same hooks, and its three look-ups are offered only while files.notices is "on".
  wireFileDesk({ desk: deskNow, who, homes, notices, numbers, shadowLog, reserve: reserveMode, stale: staleMode, accept: acceptMode, copies: copyMode, platform: process.platform })
  setFileToolsDesk({ offered: () => notices() === 'on', reserveOffered: () => reserveMode() === 'on', acceptOffered: () => acceptMode() === 'on', copiesOffered: () => copyMode() === 'on', desk: deskNow, who, homes, numbers, liveRun })
  // The Files tab's watch on the open project's folder: one coalesced look (fileDeskCore.ts requestScan).
  onWatchedFilesChanged((projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    if (p && running() && opened) deskNow()?.noteFolderChanged(p.path, homes(p))
  })
  const every = (ms: number, fn: () => void) => {
    const t = setInterval(() => {
      if (running() && opened) fn()
    }, ms)
    t.unref?.()
    timers.push(t)
  }
  // At start-up, every scope already in the record: the branch against its snapshot, the folder's status (design 8.1).
  // Counted from the healthy report (health.ts afterHealthReport); running() covers a stop before it.
  afterHealthReport(FIRST_MS, () => {
    if (running() && fs.existsSync(path.join(app.getPath('userData'), 'files', 'registry.sqlite'))) void deskNow()?.scanAll()
  })
  every(SETTLE_MS, () => desk?.settle())
  // C5: every copy looked at once a minute (cheap for a copy in use: its task hasn't ended): an ended task's work
  // submitted (switch on), a copy whose work is all in the main version tidied (whatever the switch), one with work that
  // isn't kept and said so.
  every(SETTLE_MS, () => { if (desk && !copySweeping) { copySweeping = true; void desk.copies.sweep(copyMode()).catch(() => undefined).finally(() => { copySweeping = false }) } })
  every(SWEEP_MS, () => void desk?.scanAll())
  // C6: the job rows' files ride on the activity's job views; a slow look notices the switch turning and a view gone
  // stale (a reservation's time running out writes nothing).
  setActivityFiles((projectId) => (opened ? views.rows(projectId) : undefined))
  // Not gated on the record running: when it stops (switched off, tripped) the marks go from the open tabs at once.
  const viewTick = setInterval(() => views.tick(), VIEW_TICK_MS)
  viewTick.unref?.()
  timers.push(viewTick)
  every(TIDY_MS, () => {
    const r = desk?.tidy()
    if (r && (r.steps || r.entries || r.changeSets)) healthLog('files-desk', { line: `tidied ${r.entries} entries, ${r.steps} steps, ${r.changeSets} change sets` })
  })
}

// C6: the Files tab's side, linked at start-up (index.ts): the record's view rides on its update (files.view on).
export function linkFileDeskTab(link: { show: (view: ((projectId: string) => FileDeskView | undefined) | null, closed?: ((projectId: string) => void) | null) => void; nudge: (projectId: string) => void; watched: () => Iterable<string> }): void {
  filesTab = { nudge: link.nudge, watched: link.watched }
  link.show((projectId) => (running() && opened ? views.tab(projectId) : undefined), (projectId) => views.forget(projectId))
}

// Before quitting: the database closed (every change is already saved in its own transaction).
export function flushFileDesk(): void {
  started = false
  wireFileDesk(null)
  setFileToolsDesk(null)
  setActivityFiles(null)
  for (const t of timers) clearInterval(t)
  timers = []
  try { desk?.close(true) } catch { /* best effort while quitting */ }
  desk = null
}

// For a support look (and tests): where it stands.
export const fileDeskStatus = () => ({ running: running(), tripped, opened, ...(desk ? desk.status() : {}) })
