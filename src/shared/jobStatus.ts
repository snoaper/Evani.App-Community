// One shared status (docs/refactor/stage5-job-core.md, step S2): every place that shows a job's state (the
// Threads tab's rows and section headings, the status chips, the thread view, the chat's thread chips, list_threads
// and get_thread, the phone's status data, the orchestrator's notices) reads the same job record (the S0 store's
// JobView) through this one file, so they can never disagree, and one change shows everywhere at once.
//
// The record reaches the window and the phone inside the activity update itself (ProjectActivity.jobs), so a row's
// runs and its status always arrive together in one message; list_threads, get_thread and the notices read the same
// views in the main process (src/main/jobReaders.ts).
//
// Behind Stage 2's switch jobs.readers (src/shared/featureFlags.ts):
//   off     nothing rides on the activity; every view computes as today
//   shadow  (the default) the views ride along; each view computes the record's answer beside today's and the
//           differences are logged (logs/job-shadow.jsonl, jobs/<project>/shadow.json "readers"); nothing shown changes
//   on      each view shows the record's answer: the section from the job's state (no 45 s hold: a state changes only
//           on events), the chip, the reason line and the thread view's pill from the same view; "Waiting for you"
//           is the section's name; a job that only waits never shows blocked, Pending action, tried N times or Try again
//
// Pure (no Electron, no files). Tests: tests/jobStatus.test.mjs, tests/jobReaders.test.mjs.

import { isEnded, type JobSection, type JobState, type JobView, type Next, type TaskView, type WaitFor } from './jobCore'
import { forbiddenIn, waitChip, waitLine } from './jobWaits'

export const READERS_SWITCH = 'jobs.readers'
export type ReadersMode = 'off' | 'shadow' | 'on'

// What rides on the activity update (ProjectActivity.jobs): the record's views of the project's jobs.
export interface ActivityJobs {
  mode: 'shadow' | 'on'
  views: JobView[]
  at: number // when the newest view was made (the feed's time)
  // Stage 5b C6 (switch files.view on): the files each job holds now, by job id (jobs holding none left out), from the
  // shared file record (src/main/fileDesk.ts). Absent while the switch is off or shadow.
  files?: Record<string, import('./fileDesk').JobFiles>
}

// ---- The tab's sections, list_threads' status names, the chip's kinds ----

// The Threads tab's section keys (src/shared/promptGroups.ts PromptSection): waiting = Waiting for you; awaiting =
// Waiting (Waiting for …, Queued, Paused); failed = Failed or stopped (the old Pending action).
export type TabSection = 'waiting' | 'working' | 'awaiting' | 'failed' | 'review' | 'verified' | 'committed' | 'resolved' | 'archived'
export const TAB_OF: Record<JobSection, TabSection> = {
  'waiting-for-you': 'waiting', working: 'working', waiting: 'awaiting', 'failed-stopped': 'failed',
  review: 'review', verified: 'verified', committed: 'committed', resolved: 'resolved', archived: 'archived'
}
// list_threads' status words (src/shared/threadOverview.ts ThreadStatus), kept as aliases for one stage (design 12, #10).
export type ListStatus = 'waiting-on-you' | 'working' | 'waiting' | 'needs-help' | 'review' | 'verified' | 'committed' | 'resolved' | 'archived'
export const LIST_OF: Record<JobSection, ListStatus> = {
  'waiting-for-you': 'waiting-on-you', working: 'working', waiting: 'waiting', 'failed-stopped': 'needs-help',
  review: 'review', verified: 'verified', committed: 'committed', resolved: 'resolved', archived: 'archived'
}
// The section headings when the record draws the tab (design 2.6; the owner's word "Waiting for you").
export const RECORD_SECTION_TITLES: Record<TabSection, string> = {
  waiting: 'Waiting for you', working: 'Working', awaiting: 'Waiting', failed: 'Failed or stopped',
  review: 'Ready for review', verified: 'Verified', committed: 'Committed', resolved: 'Resolved', archived: 'Archived'
}
// The tab's order of sections (the most urgent first): a row that holds several jobs sits in the first of theirs.
export const TAB_ORDER: readonly TabSection[] = ['waiting', 'working', 'awaiting', 'failed', 'review', 'verified', 'committed', 'resolved', 'archived']

// The status chip's kinds (src/shared/runStatus.ts RunStatusKind, the CSS's data-kind). Never stuck or quiet.
export type ChipKind = 'running' | 'you' | 'others' | 'paused' | 'stopped' | 'finished'
// The chat's thread chips (src/shared/mentions.ts): the class it is drawn with and its words.
export type MentionKind = 'working' | 'waiting-on-you' | 'waiting' | 'pending' | 'done' | 'archived'

export const QUIET_AFTER_MS = 5 * 60_000 // "Working · quiet N min" after this long without a step (half the stall time)

// ---- Finding the record behind what a view shows ----

export interface JobIndex {
  views: readonly JobView[]
  byAgent: Map<string, { view: JobView; task: TaskView }>
  byRequest: Map<string, JobView>
  byKey: Map<string, JobView>
}

export function jobIndex(views: readonly JobView[] | undefined | null): JobIndex {
  const ix: JobIndex = { views: views ?? [], byAgent: new Map(), byRequest: new Map(), byKey: new Map() }
  for (const view of views ?? []) {
    for (const task of view.tasks) for (const id of task.agentIds ?? []) ix.byAgent.set(id, { view, task })
    for (const id of view.requests ?? []) if (!ix.byRequest.has(id)) ix.byRequest.set(id, view)
    for (const k of view.keys ?? []) ix.byKey.set(k, view)
  }
  return ix
}

// The job and task behind a thread: any of its runs (newest first is the caller's choice; the first found wins).
export function recordOfRuns(ix: JobIndex, runIds: readonly string[]): { view: JobView; task: TaskView } | null {
  for (const id of runIds) {
    const hit = ix.byAgent.get(id)
    if (hit) return hit
  }
  return null
}

// The jobs a tab row shows: its request's job first, then the jobs of its threads (each once).
// A row whose every thread is archived (the owner's Archive of a topic row or of each thread, or a tidy) is archived,
// also when it holds only part of a bigger job that goes on (topic grouping sets a job's tasks apart: THREADS-011): the
// record keeps that archive on each task, and the row's jobs read archived for this row (THREADS-008: nothing brings an
// owner's archive back but Restore).
export function recordsOfRow(ix: JobIndex, row: { requestId?: string; runIds: readonly (readonly string[])[] }): JobView[] {
  const out: JobView[] = []
  const add = (v: JobView | undefined | null) => { if (v && !out.includes(v)) out.push(v) }
  if (row.requestId) add(ix.byRequest.get(row.requestId))
  const hits = row.runIds.map((ids) => recordOfRuns(ix, ids))
  for (const h of hits) add(h?.view)
  const archive = hits.length && hits.every((h) => !!h && (!!h.view.archived || !!h.task.archived)) ? hits.map((h) => h!.view.archived ?? h!.task.archived).find(Boolean) : undefined
  return archive ? out.map((v) => (v.archived ? v : { ...v, archived: archive, section: 'archived' as const })) : out
}

// ---- What every view shows, from one view ----

export interface Shown {
  jobId: string
  job: string // J12
  task?: string // J12·T2
  state: JobState
  section: JobSection // its job's (the row's): a row is one job
  tab: TabSection
  list: ListStatus
  // The task's own place (its job's when no task is given): a task that has ended reads ended, and one that waits reads
  // waiting, whatever its job's other tasks are doing, so a finished helper's thread never reads Working because
  // another task of the same job still runs (the thread's line, list_threads' status, the stall watch).
  own: { section: JobSection; tab: TabSection; list: ListStatus }
  reason: string // the one reason line
  waitingFor: string | null // what it waits for, in plain words (only while it waits)
  next: string // who moves it next, in plain words
  progress: string // "1 of 2 tasks", or a task's step
  chip: { kind: ChipKind; text: string; tip: string }
  pill: { text: string; tone: string } // the thread view's pill
  mention: { kind: MentionKind; label: string } // the chat's thread chip
  seq: number
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// A wait's words, never with a word a waiting job can't show (a card's question that quotes "blocked" or "try
// again" is told in the card itself; here it is "your decision").
function safeWait(w: WaitFor, now?: number): { line: string; chip: { text: string; tip: string } } {
  let wait = w
  if (w.kind === 'you' && forbiddenIn(w.question).length) wait = { ...w, question: w.about === 'decision' || w.about === 'choice' ? 'your decision' : 'your answer' }
  if (w.kind !== 'you' && forbiddenIn(waitLine(w)).length) wait = w.kind === 'task' ? { ...w, title: 'other work' } : w
  const c = waitChip(wait, now)
  return { line: waitLine(wait, now), chip: { text: c.text, tip: c.tip } }
}

function nextWords(n: Next): string {
  if (n === 'owner') return 'you'
  if (n === 'orchestrator') return 'the orchestrator'
  if (n === 'evani') return 'Evani.App'
  if (n === 'usage') return 'usage coming back'
  if (n === 'internet') return 'the connection coming back'
  if (n === 'device') return 'the device coming free'
  if (n === 'model') return 'the model answering'
  if (n === 'slot') return 'a slot coming free'
  if (n === 'service') return 'the service answering'
  if (n === 'none') return 'nobody: it has ended'
  if (n.startsWith('job:')) return 'the other work finishing'
  if (n.startsWith('helper:')) return `its helper (${n.slice(7)})`
  return String(n)
}

const LOOK_PILL: Record<string, { text: string; tone: string }> = {
  review: { text: 'Ready for review', tone: 'review' }, verified: { text: 'Verified', tone: 'verified' },
  committed: { text: 'Committed', tone: 'committed' }, resolved: { text: 'Resolved', tone: 'resolved' }
}

const agoText = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

// The state's own section for a task (a task has no look of its own; its job's look is used once it ended).
const taskSection = (view: JobView, task: TaskView): JobSection => {
  if (view.archived || task.archived) return 'archived'
  switch (task.state) {
    case 'waiting': return task.waitFor?.kind === 'you' ? 'waiting-for-you' : 'waiting'
    case 'working': return 'working'
    case 'queued': case 'paused': return 'waiting'
    case 'failed': case 'stopped': return 'failed-stopped'
    default: return view.look === 'verified' ? 'verified' : view.look === 'committed' ? 'committed' : view.look === 'resolved' ? 'resolved' : 'review'
  }
}

export interface ShownOptions {
  now?: number
  lastAt?: number // the run's last step (its life sign), for "Working · quiet N min"
}

// The quiet clock (design 3.3: clocks are drawn by the client from the timestamps, with one shared formatter): a Working
// task with no step for QUIET_AFTER_MS reads "Working · quiet N min" on its line and chip. The PC applies it inside
// shownOf; the phone applies the same function to the PC's own words (src/shared/jobPhone.ts), so the clock ticks there
// without a message from the PC.
export function quietReason(state: JobState, task: Pick<TaskView, 'detail'> | null | undefined, o: ShownOptions): string | null {
  return state === 'working' && task && !task.detail && o.lastAt && o.now !== undefined && o.now - o.lastAt >= QUIET_AFTER_MS ? `Working · quiet ${agoText(o.now - o.lastAt)}` : null
}
export const workingChip = (reason: string): Shown['chip'] => ({ kind: 'running', text: clip(reason, 64), tip: `${reason}: something is working on it now.` })
// The line takes the clock whatever the chip, as shownOf's does; the chip only while it is the running one (a Working task
// in an archived job keeps its "Archived" chip and still reads "Working · quiet N" on its line: 9 Nov review, J174, J584).
export function withQuietClock(s: Shown, task: Pick<TaskView, 'detail'> | null | undefined, o: ShownOptions): Shown {
  const quiet = quietReason(s.state, task, o)
  if (!quiet) return s
  return s.chip.kind === 'running' ? { ...s, reason: quiet, chip: workingChip(quiet) } : { ...s, reason: quiet }
}

// What a job (or one of its tasks) shows, in every view. `task` given: the thread's own line (its task's state and
// reason); its section is still its job's, since a row is one job and the tab files the whole job (design 2.6).
export function shownOf(view: JobView, task?: TaskView | null, o: ShownOptions = {}): Shown {
  const subject = task ?? view
  const state = subject.state
  const section = view.section
  const ownSection = task ? taskSection(view, task) : section
  const wait = state === 'waiting' && subject.waitFor ? safeWait(subject.waitFor, o.now) : null
  // The reason line: the record's, with the wait's words made safe and a quiet clock for a Working task.
  let reason = wait ? wait.line : subject.reason
  reason = quietReason(state, task, o) ?? reason
  if (!wait && forbiddenIn(reason).length && !isEnded(state)) reason = state === 'paused' ? 'Paused by you' : state === 'queued' ? 'Queued · the orchestrator starts it next' : 'Working'
  const ended = isEnded(state)
  // Archived: the whole job, or (a task's own line) its thread archived on its own.
  const archived = !!view.archived || !!task?.archived
  const chip = ((): Shown['chip'] => {
    if (archived) return { kind: 'finished', text: 'Archived', tip: 'Archived: taken out of the list. Nothing runs for it.' }
    if (wait) return { kind: subject.waitFor?.kind === 'you' ? 'you' : 'others', ...wait.chip }
    switch (state) {
      case 'working': return workingChip(reason)
      case 'queued': return { kind: 'others', text: 'Queued', tip: `${reason}. It starts by itself when its turn comes.` }
      case 'paused': return { kind: 'paused', text: 'Paused', tip: `${reason}. It carries on from where it was when you press Resume.` }
      case 'waiting': return { kind: 'others', text: 'Waiting', tip: 'Waiting: it carries on by itself when what it needs arrives.' }
      case 'done': return { kind: 'finished', text: 'Done', tip: 'Done: finished and checked against its brief.' }
      case 'done-with-notes': return { kind: 'finished', text: clip(reason, 64), tip: `${reason}: finished; each gap is a plain note.` }
      case 'failed': return { kind: 'stopped', text: clip(reason, 64), tip: `${reason}. Nothing runs for it now.` }
      case 'stopped': return { kind: 'stopped', text: clip(reason, 64), tip: `${reason}. Nothing runs for it now.` }
    }
  })()
  const pill = ((): Shown['pill'] => {
    if (archived) return { text: 'Archived', tone: 'resolved' }
    switch (state) {
      case 'working': return { text: 'Working', tone: 'working' }
      case 'waiting': return subject.waitFor?.kind === 'you' ? { text: 'Waiting for you', tone: 'waiting' } : { text: 'Waiting', tone: 'paused' }
      case 'queued': return { text: 'Queued', tone: 'paused' }
      case 'paused': return { text: 'Paused', tone: 'paused' }
      case 'failed': return { text: 'Failed', tone: 'waiting' }
      case 'stopped': return { text: 'Stopped', tone: 'paused' }
      default: return LOOK_PILL[TAB_OF[task ? taskSection(view, task) : section]] ?? LOOK_PILL.review
    }
  })()
  const mention = ((): Shown['mention'] => {
    if (archived) return { kind: 'archived', label: 'Archived' }
    switch (state) {
      case 'working': return { kind: 'working', label: 'Working' }
      case 'waiting': return subject.waitFor?.kind === 'you' ? { kind: 'waiting-on-you', label: 'Waiting for you' } : { kind: 'waiting', label: 'Waiting' }
      case 'queued': return { kind: 'waiting', label: 'Queued' }
      case 'paused': return { kind: 'waiting', label: 'Paused' }
      case 'failed': return { kind: 'pending', label: 'Failed' }
      case 'stopped': return { kind: 'done', label: 'Stopped' }
      default: return { kind: 'done', label: state === 'done-with-notes' ? 'Done with notes' : 'Done' }
    }
  })()
  const step = task?.milestones?.length ? `step ${Math.min(task.milestones.filter((m) => m.state === 'done' || m.state === 'skipped').length + 1, task.milestones.length)} of ${task.milestones.length}` : ''
  return {
    jobId: view.jobId,
    job: view.no,
    ...(task ? { task: task.no } : {}),
    state,
    section,
    tab: TAB_OF[section],
    list: LIST_OF[section],
    own: { section: ownSection, tab: TAB_OF[ownSection], list: LIST_OF[ownSection] },
    reason,
    waitingFor: wait ? wait.line.replace(/^Waiting for /, '') : null,
    next: nextWords(subject.next),
    progress: task ? step || (ended ? 'ended' : '') : view.progress.text,
    chip,
    pill,
    mention,
    seq: view.seq
  }
}

// A row that holds several jobs: the job of the most urgent section (as the tab lists them) decides it.
export function rowShown(views: readonly JobView[], o: ShownOptions = {}): Shown | null {
  if (!views.length) return null
  const lead = [...views].sort((a, b) => TAB_ORDER.indexOf(TAB_OF[a.section]) - TAB_ORDER.indexOf(TAB_OF[b.section]))[0]
  return shownOf(lead, null, o)
}

// The project header's counts (CHAT-020): tasks the record says are working, and paused, in jobs not archived.
export function headerCounts(views: readonly JobView[]): { active: number; paused: number } {
  let active = 0, paused = 0
  for (const v of views) if (!v.archived) for (const t of v.tasks) { if (t.state === 'working') active++; else if (t.state === 'paused') paused++ }
  return { active, paused }
}

// ---- The words a waiting job can never show (done-when 3; design 2.7) ----

const ALL_TEXT = (s: Shown): string[] => [s.reason, s.waitingFor ?? '', s.chip.text, s.chip.tip, s.pill.text, s.mention.label, s.next, s.progress]
// Every forbidden word a view would show for a job that is only waiting (or queued or paused): none, ever.
export function forbiddenShown(s: Shown): string[] {
  if (!['waiting', 'queued', 'paused'].includes(s.state)) return []
  return [...new Set(ALL_TEXT(s).flatMap((t) => forbiddenIn(t)))]
}

// ---- The comparison (shadow): today's answer beside the record's, per view ----

export type ReaderView = 'tab' | 'chip' | 'thread-view' | 'mention' | 'list' | 'phone' | 'notice'
export type StateClass = 'you' | 'working' | 'waiting' | 'paused' | 'failed' | 'stopped' | 'finished' | 'archived' | 'none'

// A thread's class is its own task's (Shown.own), a row's its job's.
export function recordClass(s: Pick<Shown, 'state' | 'section'> & { own?: { section: JobSection } }): StateClass {
  const section = s.own?.section ?? s.section
  if (section === 'archived') return 'archived'
  switch (s.state) {
    case 'waiting': return section === 'waiting-for-you' ? 'you' : 'waiting'
    case 'queued': return 'waiting'
    case 'working': return 'working'
    case 'paused': return 'paused'
    case 'failed': return 'failed'
    case 'stopped': return 'stopped'
    default: return 'finished'
  }
}

// Today's answer in each view, as a class.
export const TAB_CLASS: Record<TabSection, StateClass> = { waiting: 'you', working: 'working', awaiting: 'waiting', failed: 'failed', review: 'finished', verified: 'finished', committed: 'finished', resolved: 'finished', archived: 'archived' }
export const LIST_CLASS: Record<ListStatus, StateClass> = { 'waiting-on-you': 'you', working: 'working', waiting: 'waiting', 'needs-help': 'failed', review: 'finished', verified: 'finished', committed: 'finished', resolved: 'finished', archived: 'archived' }
export const CHIP_CLASS: Record<string, StateClass> = { running: 'working', quiet: 'working', stuck: 'working', you: 'you', others: 'waiting', paused: 'paused', stopped: 'stopped', finished: 'finished' }
export const PILL_CLASS = (text: string): StateClass =>
  /^working$/i.test(text) ? 'working' : /^paused$/i.test(text) ? 'paused' : /^waiting on you$|^waiting for you$/i.test(text) ? 'you' : /^waiting$|^queued$/i.test(text) ? 'waiting' : /pending action|^failed$/i.test(text) ? 'failed' : /^stopped$/i.test(text) ? 'stopped' : /^archived$/i.test(text) ? 'archived' : 'finished'
export const MENTION_CLASS: Record<string, StateClass> = { working: 'working', 'waiting-on-you': 'you', waiting: 'waiting', pending: 'failed', done: 'finished', archived: 'archived' }

// Why today's answer and the record's may differ, with the specification ids that say today's answer is wrong.
export const READERS_WHY = {
  pendingAction: 'Pending action is not a state: each job there is Working, Waiting for …, Done with notes or Failed (THREADS-001, Q-THREADS-01)',
  waitNotBlock: 'a job that only waits reads Waiting for …, never blocked or Pending action (THREADS-003, THREADS-064, THREADS-069)',
  waitsForYou: 'a wait for your decision is Waiting for you (THREADS-003, THREADS-069)',
  helperWaits: 'a job whose helper waits is Waiting for …, not Working (THREADS-067)',
  noStuck: 'no Stuck or Quiet chip: Working · quiet N min from its life signs (THREADS-020, THREADS-062)',
  cutOff: 'work cut off by a close is picked back up, not stopped (THREADS-101, WORKERS-109)',
  doneWithNotes: 'finished work with an honest gap is Done with notes, decided at once (DELIVERY-020, DELIVERY-021)',
  paused: 'Paused (and Queued) sit under Waiting (THREADS-001, design 2.6)',
  bookkeeping: 'the old row (or a thread in it) is held by its request\'s other work or bookkeeping, not by its own work (THREADS-002, THREADS-006, THREADS-009)',
  settle: 'the old row is held in its section for 45 s against flicker; the record changes only on events (THREADS-071)',
  stopped: 'Stopped is its own ending, under Failed or stopped (THREADS-061)',
  noticeWait: 'a job that only waits gets no repair notice to the orchestrator (THREADS-070)',
  // 2026-10-29 readiness review: 21 notices on tasks the record carries on, 9 on finished ones.
  noticeCarried: 'a task Evani.App picks back up itself, sends back once, or the orchestrator is already helping once needs no repair notice (THREADS-062, THREADS-063, WORKERS-101)',
  noticeFinished: 'finished work is decided from its report at once and gets no repair notice from an end-of-turn check (DELIVERY-020, DELIVERY-021)',
  // 2026-11-10 readiness review: 5555afa6 J283 and J304, helpers Evani.App ended when a custom tab took their column over
  // (its carry-on started minutes later), noticed to the orchestrator as "cancelled" while the record holds Stopped.
  noticeStopped: 'Stopped is its own ending, already decided (by you, the orchestrator, or Evani.App handing the work to a tab that carries it on); it gets no repair notice (THREADS-061, WORKERS-014)',
  // 2026-10-29 readiness review: 5555afa6 J4 and J9, archived by the owner, a finished thread of each shown under
  // another request's row by topic grouping (today "review", the record Archived).
  ownerArchive: "the owner archived the whole request; a finished thread of it that topic grouping shows in another request's row is archived too (THREADS-008, THREADS-011)",
  // 2026-10-31 readiness review: p-app J413, archived by the orchestrator with its reason after its helper ended Done with
  // notes, while today's row stayed under Working with its request's bookkeeping.
  archivedEnded: "an archived job whose work has ended reads Archived; today's row is still held by its request's bookkeeping or its 45 s hold (THREADS-008, THREADS-006, THREADS-071)",
  // 2026-10-31 readiness review: 28be8927 J1 and f899d22d J21, finished tasks listed "waiting" because their request's
  // review stage was paused: list_threads gives each thread its row's status, the record each task its own state.
  rowNotTask: "list_threads gives each thread its row's status, held by its request's other work or stage (a paused review sits under Waiting); the thread's own label and the record agree (THREADS-001, THREADS-006, THREADS-009)"
} as const

const EXPECTED: Partial<Record<StateClass, Partial<Record<StateClass, string>>>> = {
  failed: { working: READERS_WHY.pendingAction, waiting: READERS_WHY.waitNotBlock, you: READERS_WHY.waitsForYou, finished: READERS_WHY.doneWithNotes, paused: READERS_WHY.paused, stopped: READERS_WHY.stopped },
  working: { waiting: READERS_WHY.helperWaits, you: READERS_WHY.waitsForYou, paused: READERS_WHY.paused, finished: READERS_WHY.bookkeeping },
  stopped: { working: READERS_WHY.cutOff, waiting: READERS_WHY.waitNotBlock, you: READERS_WHY.waitsForYou, failed: READERS_WHY.stopped, finished: READERS_WHY.doneWithNotes },
  finished: { working: READERS_WHY.cutOff, you: READERS_WHY.waitsForYou, waiting: READERS_WHY.helperWaits, stopped: READERS_WHY.stopped, archived: READERS_WHY.ownerArchive },
  waiting: { you: READERS_WHY.waitsForYou, paused: READERS_WHY.paused, working: READERS_WHY.cutOff },
  paused: { waiting: READERS_WHY.paused, you: READERS_WHY.waitsForYou },
  // A finished thread listed under its row's "Waiting for you" because another task of its request waits on your card
  // (f656f2d5 J9·T1 in the 2026-10-29 review): the record reads its own ending.
  you: { waiting: READERS_WHY.helperWaits, finished: READERS_WHY.bookkeeping }
}

export type ReadersVerdict = 'agree' | 'expected' | 'unexpected'
export interface ReadersDiff { view: ReaderView; job: string; task?: string; today: string; record: string; verdict: ReadersVerdict; why?: string }

// One view's today's answer beside the record's. `raw`: the tab's own section before its 45 s hold (the hold is
// expected to differ). `todayLabel`: the fixed label today shows (never a task's words).
// `own`: list_threads' own label for the thread as a class (its row's status is `today`): where it agrees with the record,
// the difference is the row's (READERS_WHY.rowNotTask).
export function compareView(view: ReaderView, today: StateClass, rec: Shown, o: { raw?: StateClass; todayLabel?: string; own?: StateClass } = {}): ReadersDiff {
  const record = recordClass(rec)
  const section = rec.own?.section ?? rec.section
  // The record's archive is named in the log line (the 2026-10-31 review could not tell an archived "done" from a plain one).
  const base = { view, job: rec.job, ...(rec.task ? { task: rec.task } : {}), today: o.todayLabel ?? today, record: `${rec.state}${section === 'waiting-for-you' ? ' (you)' : section === 'archived' ? ' (archived)' : ''}` }
  if (today === record) return { ...base, verdict: 'agree' }
  if (view === 'tab' && o.raw && o.raw === record) return { ...base, verdict: 'expected', why: READERS_WHY.settle }
  if (view === 'list' && o.own && o.own === record) return { ...base, verdict: 'expected', why: READERS_WHY.rowNotTask }
  // The general reason for an archived ended job, unless the table names a narrower one (a finished thread of an
  // owner-archived request shown in another row: READERS_WHY.ownerArchive).
  if (record === 'archived' && today !== 'archived' && view !== 'notice' && isEnded(rec.state) && !EXPECTED[today]?.archived) return { ...base, verdict: 'expected', why: READERS_WHY.archivedEnded }
  if (view === 'notice') {
    const noticeWhy = record === 'waiting' || record === 'you' || record === 'paused' ? READERS_WHY.noticeWait
      : record === 'working' && /^Working · (picking back up|orchestrator helping|fixing)/.test(rec.reason) ? READERS_WHY.noticeCarried
        : record === 'finished' ? READERS_WHY.noticeFinished
          : record === 'stopped' ? READERS_WHY.noticeStopped : undefined
    return { ...base, verdict: noticeWhy ? 'expected' : 'unexpected', ...(noticeWhy ? { why: noticeWhy } : {}) }
  }
  if (view === 'chip' && today === 'working' && record === 'working') return { ...base, verdict: 'agree' }
  const why = EXPECTED[today]?.[record]
  return { ...base, verdict: why ? 'expected' : 'unexpected', ...(why ? { why } : {}) }
}

// A short, stable key for a difference (so a view reports and the log writes it only when it changes).
export const diffKey = (d: ReadersDiff): string => `${d.view}|${d.job}|${d.task ?? ''}|${d.today}|${d.record}|${d.verdict}`

// ---- The Threads tab with the record on: a row's progress as the record says it ----

// A request row's progress (src/shared/promptGroups.ts promptProgress) with its section and its reason lines from the
// record: a row that only waits has no Pending action reasons (no "blocked", no tries).
export function recordProgress<P extends { section: string; reasons: { text: string }[]; summary: string }>(p: P, s: Shown): P {
  const reasons = s.tab === 'failed' ? [{ ...(p.reasons[0] ?? {}), text: s.reason }] : []
  return { ...p, section: s.tab, reasons }
}
