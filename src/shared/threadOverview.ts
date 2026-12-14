// A read-only list of every thread in a project, and one thread's details, for the orchestrator's
// list_threads and get_thread tools (src/main/threadOverviewTool.ts; wired by threadOverview.ts).
// Pure: no Electron, no files, no writes, no model calls. Tests: tests/threadOverview.test.mjs.
//
// It answers the question the Threads tab answers, with the same rules: which section of the tab a
// thread sits in. ThreadsPanel.tsx works that out inside the window from its own copies of the
// data (runs, reviews, asks, sent messages, paused jobs); this file repeats the same steps on the
// same shared helpers (groupThreads, promptGroups, promptProgress, shownThreadState, openCardFor,
// hasGivenUp, stillGoing, handingOver) so the sets match. tests/threadOverview.test.mjs reads
// ThreadsPanel.tsx and fails if one of those steps there changes, so the two can't drift unseen.
//
// Unlike the tab, nothing is hidden: threads the tab leaves out (short chat helpers, `shownInTab:
// false`) and archived ones are listed too.

import { pendingReasonFor, type BlockedReason } from './pendingAction'
import type { AgentRun, ThreadReview, ThreadState } from './types'
import type { AskRequest } from './askUser'
import type { SentMessageView } from './sentMessageEdits'
import { groupThreads, type ThreadGroup } from './threadChain'
import { asDecided, childProgressIn, countedThreads, historyKeptFrom, promptGroups, promptKey, promptNeedsThread, promptProgress, recordedPromptGroups, type PromptFacts, type PromptGroup, type PromptSection } from './promptGroups'
import { topicGroups } from './threadTopics'
import { rowThreadTitle } from './threadTitle'
import { endNoLongerHolds, endRowText, hasGivenUp, isBeingResumed, MAX_TRIES, stillGoing, unfinishedPlan, usageWaitWords } from './workerEnd'
import { handingOver } from './workerSwitch'
import { openCardFor, shownThreadState } from './waitingOnYou'
import type { MilestonePlan } from './milestones'
import { checkText, helpOf, ORCHESTRATOR_TRIES, type HelpRequest } from './threadHelp'
import { END_WHY } from './threadTidy'
import { waitIndex, waitLine, type WaitInfo } from './dependencyWait'
import { qqNotRunBlocker, stageBlockerKind } from './promptStages'
import { isReviewStep, recoveryReview, type RecoveryReview } from './qqAuto'
import { recoveryPending } from './threadRecovery'
import { hasFinalReport, looksLikeClosingReport } from './finalReport'
import { heldWait, waitChip, waitLine as recordedWaitLine, waitsForYou } from './jobWaits'
import { heldEnded } from './jobEndings'
import { jobIndex, recordOfRuns, recordsOfRow, rowShown, shownOf, type ActivityJobs, type JobIndex, type Shown } from './jobStatus'
import { heldOpenAiDetail, heldOpenAiStarts, KEEP_ON_CLAUDE, type HeldOpenAiStart } from './openAiHeldStart'
import { rememberedReviewState } from './rememberedReview'
import { computerSlotWords, liveWork, supersededPackers } from './workingTruth'
import { TAB_STALL_WHY, TAB_WAIT_WHY, tabStalled, tabWaiting } from './tabHelper'
import { CARRIED_ON_LABEL, carriedFact, carryIndex, titleOf, WAITING_CARRY_LABEL } from './carriedOn'

// The Threads tab's sections, as the words the tools use.
// waiting: it only waits for other running or unfinished work (src/shared/dependencyWait.ts).
export type ThreadStatus = 'waiting-on-you' | 'working' | 'waiting' | 'needs-help' | 'review' | 'verified' | 'committed' | 'resolved' | 'archived'
export const THREAD_STATUSES: readonly ThreadStatus[] = ['waiting-on-you', 'working', 'waiting', 'needs-help', 'review', 'verified', 'committed', 'resolved', 'archived']
const STATUS_OF: Record<PromptSection, ThreadStatus> = {
  waiting: 'waiting-on-you',
  working: 'working',
  awaiting: 'waiting',
  failed: 'needs-help',
  review: 'review',
  verified: 'verified',
  committed: 'committed',
  resolved: 'resolved',
  archived: 'archived'
}
// The order the tab lists its sections in (also how a thread that fits two legacy lists is placed).
// Where a delivered thread sits on its own (promptGroups.ts childProgress), and the note for one kept in a Pending action row.
const FINISHED_SECTIONS: readonly PromptSection[] = ['review', 'verified', 'committed', 'resolved']
const SETTLED_NOTE = 'Delivered; nothing is needed from you for this thread.'

// Filters: every status, "stalled" (running, and Evani.App's progress check found no movement), "all".
export const THREAD_FILTERS = ['all', ...THREAD_STATUSES, 'help-needed', 'stalled'] as const
export type ThreadFilter = (typeof THREAD_FILTERS)[number]

export interface OverviewFacts {
  projectId: string
  folder: string // the project's folder (a prompt's origin is checked against it)
  now: number
  runs: readonly AgentRun[]
  historyFrom?: number // activity.historyFrom: how far back `runs` is whole (promptGroups.ts historyKeptFrom)
  waiting: readonly { agentId: string; text?: string }[] // activity.waiting: blocked writes, permission prompts
  asks: readonly AskRequest[] // every "needs you" item, answered ones too (the tab's `everyAsk`)
  reviews: Readonly<Record<string, Pick<ThreadReview, 'state' | 'uncommitted' | 'committed' | 'unknown' | 'report' | 'question' | 'ownCommits'>>> | null // null: not checked yet this session
  reviewsCheckedAt?: number
  pausedJobs: ReadonlySet<string> // agents whose job is paused or resuming (jobPause)
  submissions: readonly SentMessageView[]
  archives?: Parameters<typeof promptProgress>[1]['archives']
  marks?: Readonly<Record<string, string>> // thread marks (verified / resolved), shown in get_thread only
  // How the Threads tab groups its rows (Settings > App > Look, threadGrouping; the app's default is
  // 'topic'). list_threads, get_thread and threadStatuses file each thread in the row the tab shows it
  // in and judge that row as the tab does (threadTopics.ts topicGroups, promptGroups.ts rowStages): a
  // finished job whose request also holds an unrelated job set apart into a row of its own is no
  // longer "working" because of that other job (owner's report 2026-10-26, Broadside3D sails).
  // Left out: by request, as before topics. The orchestrator's delivery checks (deliveryBlocks,
  // groupDeliveries) always look at a whole request: it checks one once every job of it has delivered.
  tabGrouping?: 'topic' | 'request'
  // Stage 5 S2 (switch jobs.readers): the job record's views, the same ones the Threads tab, the chips and the phone get
  // (src/shared/jobStatus.ts). With mode "on" each thread's status, detail and what it waits on come from its job's
  // record, with the record's own fields (state, job and task numbers, what it waits for, who moves it next, progress);
  // the old status names stay as aliases. Left out, or "shadow": today's answer, unchanged.
  records?: ActivityJobs | null
  // The job's timeline (get_thread with the record on): the record's own entries, oldest first.
  timeline?: (jobId: string) => readonly { at: number; by: string; kind: string; text: string }[]
  // The titles of Next steps sent since a time (promptGroups.ts PromptFacts.nextStepsSent). Left out: none.
  nextStepsSent?: (since: number) => readonly string[]
  // A live helper whose heavy step waits for a computer-queue slot: its place in line (0: place not known), else null.
  computerPlace?: (runId: string) => number | null | undefined
}

// The record's index for these facts (made once per records object), or null while the record doesn't drive the views.
const indexes = new WeakMap<ActivityJobs, JobIndex>()
export function recordIndex(f: Pick<OverviewFacts, 'records'>): JobIndex | null {
  const r = f.records
  if (!r || r.mode !== 'on') return null
  let ix = indexes.get(r)
  if (!ix) indexes.set(r, (ix = jobIndex(r.views)))
  return ix
}
// What the record shows for one thread (any of its runs), or null (no record, or it doesn't drive the views).
export function recordShownFor(f: Pick<OverviewFacts, 'records' | 'now'>, runIds: readonly string[], lastAt?: number): Shown | null {
  const ix = recordIndex(f)
  const rec = ix ? recordOfRuns(ix, runIds) : null
  return rec ? shownOf(rec.view, rec.task, { now: f.now, ...(lastAt ? { lastAt } : {}) }) : null
}
// A job that only waits (for you, other work, usage, the update …), is queued or paused: no repair, no notice to the
// orchestrator, no help card (THREADS-070), when the record drives the views.
export const recordHolds = (s: Shown | null): boolean => !!s && (s.state === 'waiting' || s.state === 'queued' || s.state === 'paused')

// What a thread waits on, in the record's words.
function recordWaitingOn(s: Shown): string | null {
  switch (s.state) {
    case 'waiting': return s.waitingFor ? s.waitingFor.replace(/^you · /, 'you: ').replace(/^you$/, 'you') : null
    case 'paused': return 'you: press Resume'
    case 'queued': return 'the orchestrator'
    case 'working': return s.next.startsWith('its helper') ? null : s.next
    case 'failed': return 'you: reply to pick it back up, or press Try again'
    default: return null
  }
}

export interface ThreadEntry {
  id: string // the thread's latest worker; use it with get_thread
  title: string
  status: ThreadStatus // the Threads tab section it sits in (or would, when shownInTab is false)
  lastActivity: string // ISO time
  waitingOn: string | null // who or what it waits on, in plain words
  detail: string // why it is in that status
  worker: string
  workers: number // how many workers the thread has had (a handover starts a fresh one)
  shownInTab: boolean
  tabRow: string | null // the tab row it is part of (several threads of one prompt share a row)
  help: { why: string; to: string; question: string } | null
  endedAt: string | null
  note?: string
  // Stage 5 S2, with the record on (jobs.readers): the job record's own fields for this thread.
  state?: string // its task's state: queued, working, waiting, paused, done, done-with-notes, failed, stopped
  job?: string // J12
  task?: string // J12·T2
  waitingFor?: string | null // what it waits for, in plain words (only while it waits)
  next?: string // who moves it next
  progress?: string // its step, or its job's tasks ("1 of 2 tasks")
  reason?: string // the one reason line every view shows
  // A hand-over's link, both ways (src/shared/carriedOn.ts): the thread that carries this one's work on (and whether
  // the chain's last worker finished), and the worker this thread's latest worker carries on.
  carriedOnBy?: { id: string; title: string; finished: boolean }
  carriesOn?: { id: string; title: string }
}

// The hand-over links of a thread's latest worker, both ways, for list_threads and get_thread.
export function carryLinks(head: AgentRun, runs: readonly AgentRun[], index = carryIndex(runs)): Pick<ThreadEntry, 'carriedOnBy' | 'carriesOn'> {
  const by = carriedFact(head, runs, index)
  const from = (head.continues ? index.byId.get(head.continues) : undefined) ?? index.prior.get(head.id)
  return {
    ...(by ? { carriedOnBy: { id: by.id, title: by.title, finished: by.done } } : {}),
    ...(from ? { carriesOn: { id: from.id, title: titleOf(from) } } : {})
  }
}

export interface OverviewResult {
  threads: ThreadEntry[] // newest activity first
  rows: Record<ThreadStatus, number> // what the tab's section headers count (one per prompt row)
  reviewsKnown: boolean
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const iso = (ms: number): string => new Date(ms).toISOString()
export const lastActivityOf = (r: AgentRun): number => Math.max(r.lastAt ?? 0, r.endedAt ?? 0, r.startedAt ?? 0)

interface Computed {
  groups: ThreadGroup<AgentRun>[]
  entries: Map<string, ThreadEntry> // by head id
  rows: Record<ThreadStatus, number>
  stateOf: (run: AgentRun) => ThreadState
  reviewsKnown: boolean
  own: Map<string, { section: PromptSection; label: string; reason?: BlockedReason }> // by head id: where it would sit on its own, and why
  prompts: { group: PromptGroup; progress: ReturnType<typeof promptProgress> }[] // displayed requests (deliveryBlocks)
  requestRows: ThreadEntry[] // request rows the tab counts that have no thread (list_threads only)
}

// One overview per facts object, for a moment (10 Dec 2026, the owner's window froze while helpers worked): the
// repair notices (threadRecoveryCore.ts: the overview, then threadDetail once per listed thread; threadStatuses then
// deliveryBlocks), the jobs readers' comparison and the repair desk each built the same facts' overview again and
// again, a full pass each (about a second on a big project), on the main thread. Facts are read-only (OverviewFacts),
// and a facts object read again a little later is computed afresh, so nothing older than COMPUTE_KEEP_MS is reused.
export const COMPUTE_KEEP_MS = 2000
const computed = new WeakMap<OverviewFacts, { at: number; c: Computed }>()
let computedPasses = 0
// How many full passes ran (tests).
export const overviewPasses = (): number => computedPasses

function compute(f: OverviewFacts): Computed {
  const now = Date.now()
  const hit = computed.get(f)
  if (hit && now - hit.at >= 0 && now - hit.at < COMPUTE_KEEP_MS) return hit.c
  const c = computeFresh(f)
  computedPasses++
  computed.set(f, { at: now, c })
  return c
}

// Completion checks need the same facts, without paying for the tab's topic and row layout.
function threadFacts(f: OverviewFacts) {
  const runs = [...f.runs]
  const groups = groupThreads(runs)
  const groupOf = new Map(groups.map((g) => [g.head.id, g]))
  const links = carryIndex(runs)

  // ---- The tab's lists (ThreadsPanel.tsx) ----
  const reviewOf = (run: AgentRun) => f.reviews?.[run.id]
  // Not checked yet this session: where its last check put it (rememberedReview.ts), else Ready for review.
  const states = new Map<AgentRun, ThreadState>()
  const stateOf = (run: AgentRun): ThreadState => {
    const known = states.get(run)
    if (known) return known
    const state = (shownThreadState(reviewOf(run) as any, run, f.projectId, f.asks as AskRequest[]) as ThreadState | undefined) ?? rememberedReviewState(run) ?? (run.resolved ? 'resolved' : 'review')
    states.set(run, state)
    return state
  }
  const waitOf = waitIndex(runs)
  // A given-up end that no longer holds anything, with every step done (workerEnd.ts endNoLongerHolds: an "incomplete"
  // end whose steps were ticked off, a pick-up hold on a finished run): finished, as childProgress reads it.
  const gaveUp = (r: AgentRun) => hasGivenUp(r) && !(endNoLongerHolds(r, looksLikeClosingReport(reviewOf(r)?.report || r.summary)) && !unfinishedPlan(r.plan).length)
  // Only ungrouped rows need the legacy classification. Avoid building nine
  // lists of every worker and searching them again for each standalone row.
  const legacySection = (r: AgentRun): PromptSection | undefined => {
    if (r.archived) return 'archived'
    const failed = gaveUp(r)
    const finished = r.endedAt && !handingOver(r, f.now) && !stillGoing(r) && !failed
    if (waitsForYou(r) || (finished && stateOf(r) === 'waiting')) return 'waiting'
    if (waitOf(r) !== null) return 'awaiting'
    if (liveWork(r, f.now)) return 'working'
    if (failed) return 'failed'
    if (!finished) return undefined
    const state = stateOf(r)
    return state === 'done' ? 'resolved' : state
  }

  const allAsks = f.asks.filter((r) => r.projectId === f.projectId && r.state === 'pending' && r.source !== 'failed')
  const isPaused = (run: AgentRun) => !!run.paused || f.pausedJobs.has(run.id)
  const runIds = new Set(runs.map((r) => r.id))
  // Workers whose thread a later worker carries on (promptGroups.ts missingWorkers: superseded, not missing).
  const continuedIds = new Set(runs.flatMap((r) => (r.continues ? [r.continues] : [])))
  // Older pack rounds a newer round's packer superseded (workingTruth.ts), as the tab reads them.
  const superseded = supersededPackers(runs, f.now)
  const promptFacts: PromptFacts = {
    superseded: (run) => superseded.get(run.id),
    archives: f.archives,
    state: stateOf,
    paused: isPaused,
    now: f.now,
    report: (run) => reviewOf(run)?.report || run.summary,
    dependency: (run) => waitOf(run) !== null,
    elsewhere: (id) => runIds.has(id),
    continued: (id) => continuedIds.has(id),
    // Only an open card waits on you (src/shared/waitingOnYou.ts), as in the tab.
    waiting: (run) => !!openCardFor(allAsks, f.projectId, (groupOf.get(run.id)?.segments ?? [run]).map((s) => s.id)),
    card: (group) => {
      const c = openCardFor(allAsks, f.projectId, group.threads.flatMap((t) => t.segments.map((s) => s.id)), group.split ? undefined : group.request)
      return c && { id: c.id, question: c.question }
    },
    // Handed on to the orchestrator: carried on while its turn for this request is still going.
    carryOnLive: (run) => {
      const own = run.submittedRequest && f.submissions.find((s) => s.submittedRequest && promptKey(s.submittedRequest) === promptKey(run.submittedRequest!))
      return !!own && ['queued', 'running', 'replacing'].includes(own.state) && !own.replyFinished
    },
    historyFrom: historyKeptFrom(runs, f.historyFrom),
    // Who carries a hand-over on (src/shared/carriedOn.ts): it reads "carried on by …", never unfinished.
    carrier: (run) => carriedFact(run, runs, links),
    ...(f.nextStepsSent ? { nextStepsSent: (run: AgentRun) => f.nextStepsSent!(run.startedAt) } : {})
  }

  return { runs, groups, links, stateOf, reviewOf, waitOf, legacySection, allAsks, isPaused, promptFacts }
}

function computeFresh(f: OverviewFacts): Computed {
  const { runs, groups, links, stateOf, reviewOf, waitOf, legacySection, allAsks, isPaused, promptFacts } = threadFacts(f)
  const rows = Object.fromEntries(THREAD_STATUSES.map((s) => [s, 0])) as Record<ThreadStatus, number>
  const entries = new Map<string, ThreadEntry>()
  const owns = new Map<string, { section: PromptSection; label: string; reason?: BlockedReason }>()
  const prompts: Computed['prompts'] = []
  const requestRows: ThreadEntry[] = []
  const byRequest = promptGroups(runs, [...f.submissions], f.projectId, f.folder)
  // The rows as the tab shows them (ThreadsPanel.tsx shownPromptGroups). topicGroups makes new group
  // objects and leaves the request groups as they were, so both lists come from one promptGroups.
  const byTopic = f.tabGrouping === 'topic'
  const tabRows = byTopic ? topicGroups(byRequest, f.now) : byRequest
  // Stage 5 S2 (jobs.readers on): each row's section and each thread's status, detail and wait from the job record.
  const ix = recordIndex(f)
  const runIdsOf = (t: ThreadGroup<AgentRun>): string[] => [...t.segments].reverse().map((s) => s.id)
  for (const group of tabRows) {
    const shown = promptNeedsThread(group, promptFacts)
    const first = group.threads[0]
    const progress = group.request ? promptProgress(group, promptFacts) : undefined
    if (progress && !byTopic) prompts.push({ group, progress })
    const recRow = ix ? rowShown(recordsOfRow(ix, { ...(group.request ? { requestId: group.request.submissionId } : {}), runIds: group.threads.map(runIdsOf) }), { now: f.now }) : null
    const section: PromptSection | undefined = recRow ? recRow.tab : progress ? progress.section : first ? legacySection(first.head) : undefined
    if (shown && section) rows[STATUS_OF[section]]++
    // A request row with no thread on record still counts in the tab: list it too, so a filter
    // (help-needed above all) names every row the tab counts.
    if (shown && section && progress && !group.threads.length) requestRows.push(recRow ? recordRowEntry(requestRowEntry(group, STATUS_OF[section], progress), recRow) : requestRowEntry(group, STATUS_OF[section], progress))
    // The row's own stage lines, as its timeline reads them (promptGroups.ts ownSubmission): a job set
    // apart into a row of its own is not named here as what this row still waits on.
    const stages = asDecided(group).submission?.stages
    const stageBlockers = stages?.complete ? [] : (stages?.blockers ?? [])
    const ownBy = new Map(group.threads.map((t) => [t, childProgressIn(stages, t.head, promptFacts)] as const))
    // Another thread of the row that is itself not delivered (on hold, given up on …): what keeps the row under Pending action.
    const rowOpen = [...ownBy].some(([t, o]) => !o.delivered && !t.head.archived)
    for (const thread of group.threads) {
      const head = thread.head
      const own = ownBy.get(thread)!
      owns.set(head.id, { section: own.section, label: own.label, ...(own.reason ? { reason: own.reason } : {}) })
      const place = section ?? own.section
      // Stage 5 S5 (jobs.endings on): a task whose ending Evani.App decided has its own status (Done, Failed, Stopped …),
      // never "working" because another task of its request still runs; its row (tabRow) stays with its job.
      const ownEnded = !!heldEnded(head)
      // Working only with a live worker (workingTruth.ts, owner's rule 2026-11-08): a finished thread in a row that is
      // still working (a custom tab's open column, another job of its request) has its own place, never "working".
      // So is a finished thread in a row that only waits (a column queued for its tab): a superseded round is done.
      const notLive = (place === 'working' || place === 'awaiting') && !liveWork(head, f.now) && own.section !== place && own.section !== 'working'
      // A thread that delivered (its own place is Ready for review … Resolved) in a row that sits under Pending action only
      // because of another thread in it (an on-hold one, a stalled one) needs nothing itself: it keeps its own status and the
      // row stays where it is (owner's report 2026-11-11: delivered helpers read "I can't carry on by myself: delivered").
      const settled = own.delivered && place === 'failed' && rowOpen && FINISHED_SECTIONS.includes(own.section)
      const status = head.archived ? 'archived' : ownEnded || notLive || settled ? STATUS_OF[own.section] : STATUS_OF[place]
      const help = helpOf(head)
      const rowStatus = section ? STATUS_OF[section] : status
      const note = ownEnded && rowStatus !== status && !head.archived
        ? `Its row sits under ${rowStatus} with the rest of its request; this task itself ended: ${heldEnded(head)!.words}.`
        : settled && !head.archived
          ? `${SETTLED_NOTE} Its row sits under ${STATUS_OF[place]} because of another thread in it.`
        : notLive && !head.archived
          ? `Its row sits under ${STATUS_OF[place]} with the rest of its ${byTopic ? 'row' : 'request'}; nothing runs for this thread itself (${own.label}).`
          : noteFor(head, status, shown, own.section, !!f.reviews, byTopic)
      const entry: ThreadEntry = {
        id: head.id,
        // The name its row in the tab shows (threadTitle.ts): the same as the "@" picker, the phone and the other PC's list.
        title: clip(rowThreadTitle(group, thread), 160) || 'Untitled thread',
        status,
        lastActivity: iso(Math.max(...thread.segments.map(lastActivityOf))),
        waitingOn: status === 'waiting' ? (tabWaiting(head) && !waitOf(head) ? 'its tab (it is queued for its next round)' : waitingOnOthers(waitOf(head))) : waitingOnText(head, thread, status, { allAsks, waiting: f.waiting, review: reviewOf(head), isPaused, now: f.now, blockers: stageBlockers }),
        detail: status === 'waiting' ? (tabWaiting(head) && !waitOf(head) ? TAB_WAIT_WHY : waitLine(waitOf(head))) : tabStalled(head) ? TAB_STALL_WHY : (status === 'working' && onlyWaiting(head, f)) || detailText(head, status, own.label, help, f.now, stageBlockers),
        worker: head.worker,
        workers: thread.segments.length,
        shownInTab: shown,
        tabRow: shown ? group.id : null,
        help: help ? { why: help.why, to: help.to, question: clip(help.question, 400) } : null,
        endedAt: head.endedAt ? iso(head.endedAt) : null,
        ...(note ? { note } : {}),
        ...carryLinks(head, runs, links)
      }
      // A hand-over's own words: "Carried on by …" or "waiting to be carried on" (src/shared/carriedOn.ts).
      if ((own.label === CARRIED_ON_LABEL || own.label === WAITING_CARRY_LABEL) && own.reason && !head.archived) entry.detail = own.reason.text
      // Stage 5 S2 (jobs.readers on): the thread's own words and its status from its own task's record; its row (tabRow)
      // stays where its job is. A finished helper never reads "working" because another task of its job still runs.
      const rec = ix ? recordOfRuns(ix, runIdsOf(thread)) : null
      entries.set(head.id, rec ? recordEntry(entry, shownOf(rec.view, rec.task, { now: f.now, lastAt: head.lastAt }), STATUS_OF[own.section], head.archived ? undefined : STATUS_OF[place]) : entry)
    }
  }
  // Whole requests for the orchestrator's delivery checks, when the rows above are grouped by topic.
  if (byTopic) for (const group of byRequest) if (group.request) prompts.push({ group, progress: promptProgress(group, promptFacts) })
  return { groups, entries, rows, stateOf, reviewsKnown: !!f.reviews, own: owns, prompts, requestRows }
}

// The list entry for a request row with no thread on record (its id starts "request:"; get_thread has nothing more).
export const REQUEST_ROW_PREFIX = 'request:'
function requestRowEntry(group: PromptGroup, status: ThreadStatus, progress: ReturnType<typeof promptProgress>): ThreadEntry {
  const s = group.submission
  const reasons = progress.reasons.map((r) => r.text).join(' ')
  return {
    id: `${REQUEST_ROW_PREFIX}${group.request?.submissionId ?? group.id}`,
    title: clip(s?.brief?.title || s?.title || group.request?.text, 160) || 'Your request',
    status,
    lastActivity: iso(s?.sentAt ?? 0),
    waitingOn: status === 'needs-help' ? 'you: look at the request, or archive its row' : null,
    detail: clip(reasons || progress.summary, 240),
    worker: '',
    workers: 0,
    shownInTab: true,
    tabRow: group.id,
    help: null,
    endedAt: null,
    note: 'A request row with no thread on record (no helper started, or their history is gone). get_thread has nothing more for it; the user can archive the row in the Threads tab.'
  }
}

// Stage 5 S2 (jobs.readers on): a thread's entry as its job's record says it: the record's reason line, what it waits
// on and its fields; a job that only waits (or is queued or paused) carries no help request (no "stalled", no tries).
const FINISHED_STATUS: readonly ThreadStatus[] = ['review', 'verified', 'committed', 'resolved']
// rowStatus: where its row sits (e.status is its own status when it isn't live work: workingTruth.ts, OWN-09).
function recordEntry(e: ThreadEntry, s: Shown, todayOwn?: ThreadStatus, rowStatus?: ThreadStatus): ThreadEntry {
  const holds = recordHolds(s)
  // Its status is its own task's (the row's is e.status). A task that has ended keeps today's look for it (Ready for
  // review … Resolved, worked out per thread; the look moves to the main process in S5, THREADS-101).
  const ownList = s.own.list
  const status: ThreadStatus = e.status === 'archived' ? 'archived' : FINISHED_STATUS.includes(ownList) && todayOwn && FINISHED_STATUS.includes(todayOwn) ? todayOwn : ownList
  // Today's "on its own it would count as …" note compares today's own sections; the record says it plainly.
  // The record says where its row sits itself, so today's not-live note (compute above) gives way to it.
  const row = e.status === 'archived' ? e.status : rowStatus ?? e.status
  let note = e.note?.replace(/On its own it would count as [^;]+; the tab files it under [^.]+\.\s*/, '').replace(/Its row sits under [^;]+; nothing runs for this thread itself \([^)]*\)\.\s*/, '').replace(/Delivered; nothing is needed from you for this thread\. Its row sits under [^.]+\.\s*/, '').trim()
  if (status !== row && row !== 'archived') note = [`Its row sits under ${row} with the rest of its job (${s.job}); this task itself is ${s.state.replace(/-/g, ' ')}.`, note].filter(Boolean).join(' ')
  const { note: _old, ...rest } = e
  return {
    ...rest,
    status,
    ...(note ? { note } : {}),
    ...(e.status === 'archived' ? {} : { detail: clip(s.reason, 240), waitingOn: recordWaitingOn(s) }),
    ...(holds ? { help: null } : {}),
    state: s.state,
    job: s.job,
    ...(s.task ? { task: s.task } : {}),
    waitingFor: s.waitingFor,
    next: s.next,
    progress: s.progress,
    reason: s.reason
  }
}
function recordRowEntry(e: ThreadEntry, s: Shown): ThreadEntry {
  return { ...e, status: e.status, detail: clip(s.reason, 240), waitingOn: recordWaitingOn(s), state: s.state, job: s.job, waitingFor: s.waitingFor, next: s.next, progress: s.progress, reason: s.reason }
}

// Each request's group as the tab files it, with every job's own progress, for the completion
// report (src/main/deliveryReportCore.ts). Read-only.
export interface GroupDelivery {
  id: string // the group (its row) id: the report's key
  title: string
  section: PromptSection
  delivered: number
  total: number
  indeterminate: boolean
  coordinating: boolean // its orchestrator turn is still going
  jobs: { head: AgentRun; label: string; section: PromptSection; delivered: boolean }[]
}
export function groupDeliveries(f: OverviewFacts): GroupDelivery[] {
  const { runs, groups, promptFacts } = threadFacts(f)
  const recorded = recordedPromptGroups(runs, f.submissions, f.projectId, f.folder, groups)
  return recorded.filter(group => group.request && group.threads.length).map(group => {
    const progress = promptProgress(group, promptFacts)
    const s = group.submission
    const counted = countedThreads(group)
    return {
      id: group.id,
      title: clip(s?.brief?.title || s?.title || counted[0]?.head.task || 'Your request', 120),
      section: progress.section,
      delivered: progress.delivered,
      total: progress.total,
      indeterminate: progress.indeterminate,
      coordinating: !!s && ['queued', 'running', 'replacing'].includes(s.state) && !s.replyFinished,
      jobs: counted.map((t) => {
        const own = childProgressIn(s?.stages, t.head, promptFacts)
        const start = t.head.start
        const bound = start?.mode === 'on' && start.request
        const conflict = bound && (bound.submissionId !== group.request?.submissionId || bound.owner !== group.request?.owner)
        return { head: t.head, label: own.label, section: own.section, delivered: own.delivered && !conflict }
      })
    }
  })
}

// A request whose tasks all read as delivered (the card's own rule) while its shared delivery stage
// still shows blocked for delivery evidence (src/shared/promptStages.ts stageBlockerKind): the
// orchestrator checks it first (src/main/threadRecoveryCore.ts, "delivery blocked"). The user's own
// stage decisions (research, concept, QQ) are left out: their cards reach the user at once.
// `head`: the request's most recent task (its thread carries the check). Read-only.
export interface DeliveryBlock {
  group: string
  head: AgentRun
  blockers: string[]
  // Why Evani.App couldn't start its shared review by itself, in plain words (qqAutoReviewCore.ts).
  why?: string
}
export const deliveryBlocks =(f: OverviewFacts): DeliveryBlock[] => deliveryBlocksOf(f, compute(f))
function deliveryBlocksOf(_f: OverviewFacts, c: Computed): DeliveryBlock[] {
  const out: DeliveryBlock[] = []
  for (const { group, progress } of c.prompts) {
    const stages = group.submission?.stages
    if (!stages || stages.complete || !progress.total || progress.delivered !== progress.total) continue
    // Its tasks alone read as finished (the whole group shows under Working or Waiting while this block is open).
    if (progress.section === 'archived' || !['review', 'verified', 'committed', 'resolved'].includes(progress.childSection)) continue
    const heads = countedThreads(group).map((t) => t.head).filter((h) => !h.archived)
    const head = [...heads].sort((a, b) => lastActivityOf(b) - lastActivityOf(a))[0]
    // A shared QQ review the user turned on that nothing runs by itself (promptStages.ts qqNotRunBlocker)
    // is the orchestrator's to get going too, unless a decision of the user's is still open before it.
    const userOpen = stages.blockers.some((b) => stageBlockerKind(b) === 'user' && !b.startsWith('Parent QQ '))
    // Evani.App is starting it by itself, or retrying (qqAutoReviewCore.ts): not the orchestrator's yet.
    const retrying = stages.qqAuto === 'retrying'
    const blockers = stages.blockers.filter((b) => stageBlockerKind(b) === 'evidence' || (!userOpen && !retrying && qqNotRunBlocker(b)))
    const why = stages.qqBlocked && blockers.some(qqNotRunBlocker) ? stages.qqBlocked : undefined
    if (head && blockers.length) out.push({ group: group.id, head, blockers, ...(why ? { why } : {}) })
  }
  return out
}

// Each thread's status (the same as list_threads) with why it would sit where it does on its own
// (promptGroups.ts childProgress), for the orchestrator-first recovery and the repair tools
// (src/main/threadRepair.ts). Read-only; list_threads' own output is unchanged.
export function threadStatuses(f: OverviewFacts): Map<string, { status: ThreadStatus; own: PromptSection; label: string; shownInTab: boolean }> {
  const c = compute(f)
  const out = new Map<string, { status: ThreadStatus; own: PromptSection; label: string; shownInTab: boolean }>()
  for (const [id, e] of c.entries) {
    const own = c.own.get(id)
    out.set(id, { status: e.status, own: own?.section ?? 'review', label: own?.label ?? '', shownInTab: e.shownInTab })
  }
  return out
}

// Today's answer for every thread and request row, as list_threads gives it, with the reason behind each
// thread's own place (childProgress), for the job core's shadow (src/main/jobShadow.ts, Stage 5 S0): the
// bridge reads today's answers from here and the comparator puts them beside the job record. Read-only:
// one compute(), the same one list_threads makes; nothing it returns changes what any tool shows.
export interface OldJudgement { status: ThreadStatus; own: PromptSection; label: string; reason?: BlockedReason; shownInTab: boolean; row: string | null }
export function jobJudgements(f: OverviewFacts): { heads: Map<string, OldJudgement>; requests: Map<string, ThreadStatus> } {
  const c = compute(f)
  const heads = new Map<string, OldJudgement>()
  for (const [id, e] of c.entries) {
    const own = c.own.get(id)
    heads.set(id, { status: e.status, own: own?.section ?? 'review', label: own?.label ?? '', ...(own?.reason ? { reason: own.reason } : {}), shownInTab: e.shownInTab, row: e.tabRow })
  }
  const requests = new Map<string, ThreadStatus>()
  for (const r of c.requestRows) requests.set(r.id.slice(REQUEST_ROW_PREFIX.length), r.status)
  return { heads, requests }
}

function noteFor(head: AgentRun, status: ThreadStatus, shown: boolean, ownSection: PromptSection, reviewsKnown: boolean, byTopic = false): string | null {
  const parts: string[] = []
  if (!shown) parts.push('The Threads tab does not list this one (a short helper that stays in the conversation).')
  else if (STATUS_OF[ownSection] !== status && status !== 'archived') parts.push(`On its own it would count as ${STATUS_OF[ownSection]}; the tab files it under ${status} with the rest of its ${byTopic ? 'row' : 'prompt'}.`)
  if (!reviewsKnown && head.endedAt && !hasGivenUp(head) && !head.archived) parts.push(rememberedReviewState(head) ? "Its review state hasn't been checked again yet this session, so it is shown where its last check put it." : "Its review state (changes waiting, a question in its report) isn't known yet this session, so it is shown as the tab shows it before the first check.")
  return parts.length ? parts.join(' ') : null
}

// A live helper that only waits (its heavy step for a computer slot, or its own background run that still works): what it
// waits for, in the words its row's chip uses (runStatus.ts), never stalled. null: it doesn't only wait.
function onlyWaiting(head: AgentRun, f: Pick<OverviewFacts, 'computerPlace'>): string | null {
  if (head.endedAt || head.paused) return null
  const place = f.computerPlace?.(head.id)
  if (place !== null && place !== undefined) return `${computerSlotWords(place)}; it starts by itself when a place frees up (not stuck).`
  const life = head.life
  if (life?.busy && life.waitsFor && life.at >= Math.max(head.lastAt ?? 0, head.startedAt ?? 0)) return `Waiting for ${life.waitsFor}: ${clip(life.what, 160)} (not stuck).`
  return null
}

function detailText(head: AgentRun, status: ThreadStatus, label: string, help: HelpRequest | null, now: number, blockers: readonly string[]): string {
  if (status === 'archived') return head.archived ? `Archived: ${clip(head.archived.reason, 160)}` : 'Archived with its prompt.'
  // Stage 5 S1: a recorded wait says what it waits for and that it carries on by itself (never blocked or tried).
  const held = heldWait(head)
  if (held && !head.paused) return clip(waitChip(held.for, now).tip, 240)
  if (status === 'needs-help') {
    if (hasGivenUp(head)) return clip(endRowText(head.end), 240)
    if (head.end?.kind === 'stopped') return 'Stopped on purpose.'
    return clip(pendingReasonFor(head, { label }).text, 240)
  }
  if (status === 'working') {
    if (head.paused) return 'Paused; waits for Resume.'
    if (label === 'being checked') return 'A blocked step is being checked by the orchestrator before the user is asked.'
    if (help) return `Running but stalled: ${clip(help.question, 200)}`
    if (head.end && isBeingResumed(head)) return clip(endRowText(head.end), 200)
    // Only a real hand-over (a carry-on still due, or a worker switch under way) hands over. A head
    // that simply finished sits here because the rest of its request is still open (its shared
    // stages, src/shared/groupSection.ts): say so, not "handing over".
    if (head.endedAt && (stillGoing(head) || handingOver(head, now))) return 'Handing over to a fresh worker.'
    if (head.endedAt) return blockers.length ? clip(`Finished; its request is still open: ${blockers.join(' ')}`, 240) : 'Finished; the rest of its request is still going.'
    return head.now ? `Working: ${clip(head.now, 120)}` : 'Working.'
  }
  if (status === 'waiting-on-you') return help ? clip(help.question, 200) : 'Something waits on you.'
  return label
}

const waitingOnOthers = (info: WaitInfo | null): string => (info?.wait ? recordedWaitLine(info.wait).replace(/^Waiting for /, '') : info?.titles.length ? `other work: ${clip(info.titles.join('; '), 240)}` : 'other work to finish')

function waitingOnText(
  head: AgentRun,
  thread: ThreadGroup<AgentRun>,
  status: ThreadStatus,
  c: { allAsks: readonly AskRequest[]; waiting: OverviewFacts['waiting']; review?: { question?: string }; isPaused: (r: AgentRun) => boolean; now: number; blockers: readonly string[] }
): string | null {
  const ids = new Set(thread.segments.map((s) => s.id))
  const ask = c.allAsks.find((a) => ids.has(a.agentId))
  const block = c.waiting.find((w) => ids.has(w.agentId))
  const help = helpOf(head)
  // Stage 5 S1: a recorded wait names what it waits for (for you: the card or the decision itself).
  const held = heldWait(head)
  if (held && status === 'waiting-on-you' && held.for.kind === 'you') return `you: ${clip(held.for.question || 'your answer', 200)}`
  if (status === 'waiting-on-you') {
    if (ask) return `you: ${clip(ask.question, 200)}`
    if (block) return `you: ${clip(block.text || 'a blocked action', 200)}`
    if (help?.to === 'user') return 'you: it asked for help'
    return `you: ${clip(c.review?.question || 'its report asks something', 200)}`
  }
  if (status === 'working') {
    if (c.isPaused(head)) return 'you: press Resume'
    if (help) return help.to === 'orchestrator' ? `the orchestrator (asked ${help.tries ?? 1} of ${ORCHESTRATOR_TRIES})` : 'you: reply, nudge or stop it'
    if ((head.end?.phase === 'resuming' && head.end.asking) || recoveryPending(head.recovery)) return 'the orchestrator (checking on it)'
    // Stage 5 S1: carried on after its wait (your answer, usage back …): never a try.
    if (head.end?.afterWait && isBeingResumed(head)) return `its own path carries it on (${head.end.afterWait.charAt(0).toLowerCase()}${head.end.afterWait.slice(1)})`
    // A usage wait is no try: it carries on by itself once its limit resets (or an account has room), however long that is.
    if (head.end && isBeingResumed(head) && head.end.phase === 'waitingUsage') return `Evani.App (${usageWaitWords(head.end, c.now).replace(/^Waiting/, 'waiting')}; no try is used)`
    if (head.end && isBeingResumed(head)) return `Evani.App (picking it back up, try ${Math.max(head.end.tries ?? 1, 1)} of ${MAX_TRIES})`
    if (head.endedAt && (stillGoing(head) || handingOver(head, c.now))) return 'a fresh worker to carry it on'
    if (head.endedAt) return c.blockers.length ? `the rest of its request: ${clip(c.blockers.join(' '), 200)}` : 'the rest of its request to finish'
    // Its own support request (ask_orchestrator, src/shared/askOrchestrator.ts), while a call waits on it.
    if (head.orchestratorRequests?.some((q) => q.waiting)) return 'the orchestrator (it asked for support and is waiting for the answer)'
    return null
  }
  if (status === 'needs-help') {
    if (head.end?.failure === 'blocked') return `you: ${clip(head.end.reason, 200)}`
    return 'you: reply to pick it back up, or try again'
  }
  return null
}

// A helper start parked for the owner's OK to run on OpenAI (src/shared/openAiHeldStart.ts): it has no thread yet, but the
// Threads tab shows it as a row in Waiting, so list_threads lists it too (id "held-openai:<card id>", status waiting-on-you).
export const HELD_OPENAI_PREFIX = 'held-openai:'
function heldOpenAiEntry(h: HeldOpenAiStart): ThreadEntry {
  return {
    id: `${HELD_OPENAI_PREFIX}${h.askId}`,
    title: clip(h.task, 160),
    status: 'waiting-on-you',
    lastActivity: iso(h.since),
    waitingOn: `you: pick a ChatGPT account (${h.accounts.map((a) => a.label).join(', ')}) or "${KEEP_ON_CLAUDE}"`,
    detail: clip(heldOpenAiDetail(h), 400),
    worker: '',
    workers: 0,
    shownInTab: true,
    tabRow: null,
    help: null,
    endedAt: null,
    note: 'A helper start parked for the owner’s OK (no thread yet). Only his pick starts it; get_thread has nothing more for it.'
  }
}

export function threadOverview(f: OverviewFacts): OverviewResult {
  const c = compute(f)
  const held = heldOpenAiStarts(f.asks as AskRequest[], f.projectId).map(heldOpenAiEntry)
  const rows = held.length ? { ...c.rows, 'waiting-on-you': c.rows['waiting-on-you'] + held.length } : c.rows
  const threads = [...c.entries.values(), ...c.requestRows, ...held].sort((a, b) => (a.lastActivity < b.lastActivity ? 1 : a.lastActivity > b.lastActivity ? -1 : a.id.localeCompare(b.id)))
  return { threads, rows, reviewsKnown: c.reviewsKnown }
}

export function filterThreads(threads: readonly ThreadEntry[], filter: ThreadFilter | undefined): ThreadEntry[] {
  if (!filter || filter === 'all') return [...threads]
  if (filter === 'stalled') return threads.filter((t) => t.status === 'working' && t.help?.why === 'stalled')
  const status = filter === 'help-needed' ? 'needs-help' : filter
  return threads.filter((t) => t.status === status)
}

// ---- One thread ----

export interface RecentEntry {
  at: string
  kind: string
  text: string
}

export interface ThreadDetail extends ThreadEntry {
  task: string
  summary: string | null // its final report, cut short
  workerList: { id: string; worker: string; startedAt: string; endedAt: string | null; steps: number; endedHow: string | null }[]
  now: string | null // what it is doing right now
  steps: number
  files: { count: number; sample: string[] }
  plan: { outcome?: string; milestones: { type: string; label: string; state: string }[] } | null
  review: { state: string; uncommittedFiles: number; question: string | null; checkedAt: string | null } | null
  qqReview?: RecoveryReview
  mark: string | null
  openAsks: { source: string; question: string; since: string }[]
  recent: RecentEntry[] // status entries, oldest first (the last 15); empty when the job's timeline is given
  timeline?: { at: string; by: string; kind: string; text: string }[] // Stage 5 S2, record on: the job's timeline (the last 30)
  // Only when a milestone is blocked (a plan step, or its request's delivery stage): why, and the
  // evidence there is, for thread_edit (done/skipped with evidence, delivered, cant_fix) and thread_repair.
  blocked?: {
    steps: { step: number; label: string; why: string }[]
    delivery: string[] | null // its request's delivery-stage blockers (delivery evidence), or null
    checking: string | null // the orchestrator check under way ("asked 1 of 2"), or null
    evidence: { finalReport: boolean; changedFiles: number; uncommittedFiles: number; commits: string[]; check: string | null; deliveryConfirmed: string | null }
  }
}

export const RECENT_KEPT = 15

// ---- What the tools answer (text for the model; `clean` strips anything secret, see threadOverview.ts) ----

type Answer = { text: string; isError: boolean }

export function listThreadsAnswer(f: OverviewFacts, filter: string | undefined, clean: <T>(v: T) => T = (v) => v): Answer {
  const want = String(filter ?? 'all').trim().toLowerCase() as ThreadFilter
  if (!THREAD_FILTERS.includes(want)) return { text: `Unknown status "${clip(filter, 40)}". Use one of: ${THREAD_FILTERS.join(', ')}.`, isError: true }
  const result = threadOverview(f)
  return { text: JSON.stringify(clean(filterThreads(result.threads, want)), null, 1), isError: false }
}

export function getThreadAnswer(f: OverviewFacts, id: string, clean: <T>(v: T) => T = (v) => v): Answer {
  if (id.startsWith(HELD_OPENAI_PREFIX)) {
    const h = heldOpenAiStarts(f.asks as AskRequest[], f.projectId).find((x) => `${HELD_OPENAI_PREFIX}${x.askId}` === id)
    return { text: h ? clean(heldOpenAiDetail(h)) : 'That parked OpenAI start is no longer waiting: the owner has picked. Call list_threads for what is there now.', isError: !h }
  }
  if (id.startsWith(REQUEST_ROW_PREFIX)) return { text: `"${clip(id, 80)}" is a request row with no thread on record: list_threads already shows all there is about it.`, isError: true }
  const detail = threadDetail(f, id)
  if (!detail) return { text: `There is no thread with the id "${clip(id, 80)}" in this project. Call list_threads for the ids that exist.`, isError: true }
  return { text: JSON.stringify(clean(detail), null, 1), isError: false }
}

// ---- The tools' names and words ----

export const OVERVIEW_TOOL_NAMES = { list: 'list_threads', get: 'get_thread' } as const
export const OVERVIEW_TOOL_FULL_NAMES = Object.values(OVERVIEW_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

export const LIST_THREADS_DESCRIPTION =
  "List every thread in this project, finished, failed, running, archived or waiting on someone, newest activity first, as a JSON array. Each entry has id, title, status, lastActivity and waitingOn (and detail, worker, shownInTab, help and a note when something needs explaining). status is the Threads tab section it sits in: waiting-on-you, working, waiting (it only waits for other running work to finish; it carries on by itself and needs no help), needs-help, review, verified, committed, resolved or archived. " +
  "Optional status filter: one of those, \"help-needed\" (the same threads the Threads tab lists under Pending action), \"stalled\" (running but not moving) or \"all\". Use it to find stalled or help-needed threads without the Threads tab. Read-only; use get_thread for one thread's details. " +
  'When Evani.App\'s one job record draws the views, each entry also has state (queued, working, waiting, paused, done, done-with-notes, failed, stopped), job and task numbers (J12, J12·T2), waitingFor, next (who moves it next), progress and reason: the same words the Threads tab and the phone show; status keeps its old names.'
export const GET_THREAD_DESCRIPTION =
  "Show one thread's full details as JSON: its status, what it waits on, its workers, plan, files, final report (cut short), open questions and its recent status entries (progress checks, help requests, how it ended). Give a thread id from list_threads (any worker of the thread works). Read-only. " +
  'With part "handover" and the id of a helper that handed over: the full brief Evani.App keeps for its fresh worker (its handoff note and original task).'
import { THREADS_PROMPT_NOTE } from './bible/orchestration' // words: the Evani Bible
export { THREADS_PROMPT_NOTE }

export function threadDetail(f: OverviewFacts, id: string): ThreadDetail | null {
  const c = compute(f)
  const wanted = String(id ?? '').trim()
  const group = c.groups.find((g) => g.segments.some((s) => s.id === wanted)) ?? c.groups.find((g) => g.id === wanted)
  // Its entry sits under the thread head its request (or topic) grouped it by, which can be another worker of the same
  // chain than this group's head: a notice that names that one (needsHelpFrom) is still found here.
  const entry = group && (c.entries.get(group.head.id) ?? c.entries.get(wanted) ?? group.segments.map((s) => c.entries.get(s.id)).find((e) => !!e))
  if (!group || !entry) return null
  const head = group.head
  const ids = new Set(group.segments.map((s) => s.id))
  const files = [...new Set(group.segments.flatMap((s) => s.files ?? []))]
  const review = f.reviews?.[head.id]
  const recent: (RecentEntry & { ms: number })[] = []
  const add = (ms: number | undefined, kind: string, text: string) => {
    if (ms) recent.push({ ms, at: iso(ms), kind, text: clip(text, 400) })
  }
  for (const s of group.segments) {
    add(s.startedAt, 'started', `${s.worker} started: ${clip(s.task, 160)}`)
    if (s.endedAt) add(s.endedAt, 'ended', s.endedHow ? END_WHY[s.endedHow] : s.handedOver ? `Handed over${s.handedOverWhy ? `: ${s.handedOverWhy}` : ''}.` : 'Finished.')
    for (const k of s.checks ?? []) add(k.at, `check:${k.outcome}`, checkText(k))
    if (s.help) add(s.help.at, `help:${s.help.why}`, s.help.question)
    for (const q of s.orchestratorRequests ?? []) {
      add(q.at, `orchestrator-request:${q.urgency}`, `Asked the orchestrator (${q.id}): ${q.message}`)
      if (q.answeredAt) add(q.answeredAt, `orchestrator-answer:${q.outcome ?? 'answered'}`, `The orchestrator answered (${q.id}): ${q.answer ?? ''}`)
      else if (q.outcome) add(q.at, `orchestrator-request:${q.outcome}`, `Request ${q.id}: ${q.outcome === 'no-answer' ? 'no answer after 3 tries' : q.outcome.replace('-', ' ')}.`)
    }
    if (s.end) add(s.end.at, `end:${s.end.kind}`, endRowText(s.end))
    if (s.archived) add(s.archived.at, 'archived', s.archived.reason)
    if (s.restoredAt) add(s.restoredAt, 'restored', s.restoredBy ? `Brought back from Archived ${s.restoredBy}.` : 'Brought back from Archived.')
    if (s.finishedElsewhere) add(s.finishedElsewhere.at, 'finished-elsewhere', s.finishedElsewhere.why)
  }
  recent.sort((a, b) => a.ms - b.ms)
  const plan: MilestonePlan | undefined = head.plan ?? [...group.segments].reverse().find((s) => s.plan?.milestones?.length)?.plan
  const requestId = head.submittedRequest?.submissionId ?? head.start?.request?.submissionId
  const qqReview = plan?.milestones.some(isReviewStep)
    ? recoveryReview(head, f.runs, requestId ? f.submissions.find(s => s.submittedRequest?.submissionId === requestId)?.stages?.qq : undefined)
    : undefined
  const blockedSteps = (head.plan?.milestones ?? []).flatMap((m, i) => (m.state === 'blocked' ? [{ step: i + 1, label: clip(m.label, 120), why: clip(m.why, 300) }] : []))
  const delivery = deliveryBlocksOf(f, c).find((b) => b.head.id === head.id)?.blockers ?? null
  const rec = head.recovery
  // Stage 5 S2 (jobs.readers on): the job's record decides: a job that only waits has no "blocked" details (it carries
  // on by itself), and its history is the job's own timeline.
  const ix = recordIndex(f)
  const record = ix ? recordOfRuns(ix, [...group.segments].reverse().map((s) => s.id)) : null
  const holds = recordHolds(record ? shownOf(record.view, record.task, { now: f.now }) : null)
  const blocked: ThreadDetail['blocked'] =
    !holds && (blockedSteps.length || delivery || head.end?.failure === 'blocked')
      ? {
          steps: blockedSteps,
          delivery,
          checking: recoveryPending(rec) ? `the orchestrator is asked (${Math.max(1, rec!.attempts)} of ${ORCHESTRATOR_TRIES})` : null,
          evidence: {
            // The same rule thread_edit delivered applies (src/shared/finalReport.ts), so the two agree.
            finalReport: hasFinalReport(head, review),
            changedFiles: files.length,
            uncommittedFiles: review?.uncommitted?.length ?? 0,
            commits: (review?.ownCommits ?? []).slice(0, 5).map((k) => k.short),
            check: head.check?.state ?? null,
            deliveryConfirmed: head.deliveryConfirmed && head.deliveryConfirmed.endedAt === head.endedAt ? clip(head.deliveryConfirmed.why, 200) : null
          }
        }
      : undefined
  return {
    ...(blocked ? { blocked } : {}),
    ...(qqReview ? { qqReview } : {}),
    ...entry,
    task: clip(head.task, 600),
    summary: head.summary?.trim() ? clip(review?.report || head.summary, 1500) : null,
    workerList: group.segments.map((s) => ({ id: s.id, worker: s.worker, startedAt: iso(s.startedAt), endedAt: s.endedAt ? iso(s.endedAt) : null, steps: s.steps ?? 0, endedHow: s.endedHow ?? null })),
    now: head.now ? clip(head.now, 200) : null,
    steps: group.segments.reduce((n, s) => n + (s.steps || 0), 0),
    files: { count: files.length, sample: files.slice(0, 10) },
    // A job its record says only waits: its held step reads "waiting" (it carries on by itself), never "blocked".
    plan: plan ? { ...(plan.outcome ? { outcome: String(plan.outcome) } : {}), milestones: plan.milestones.map((m) => ({ type: String(m.type), label: clip(m.label, 120), state: holds && m.state === 'blocked' ? 'waiting' : String(m.state) })) } : null,
    review: review ? { state: String(review.state), uncommittedFiles: review.uncommitted?.length ?? 0, question: review.question ? clip(review.question, 300) : null, checkedAt: f.reviewsCheckedAt ? iso(f.reviewsCheckedAt) : null } : null,
    mark: f.marks?.[head.id] ?? null,
    openAsks: f.asks
      .filter((a) => a.projectId === f.projectId && a.state === 'pending' && ids.has(a.agentId))
      .map((a) => ({ source: String(a.source ?? 'ask'), question: clip(a.question, 300), since: iso(a.createdAt) })),
    // With the record on: the job's own timeline (design 2.1) in place of the old status entries.
    recent: record && f.timeline ? [] : recent.slice(-RECENT_KEPT).map(({ ms: _ms, ...r }) => r),
    ...(record && f.timeline ? { timeline: f.timeline(record.view.jobId).slice(-TIMELINE_KEPT).map((t) => ({ at: iso(t.at), by: t.by, kind: t.kind, text: clip(t.text, 400) })) } : {})
  }
}
export const TIMELINE_KEPT = 30
