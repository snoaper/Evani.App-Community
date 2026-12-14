// The comparator (docs/refactor/stage5-job-core.md 3.5, step S0): each job's old answer (where today's code
// puts it: list_threads' status for its row, and childProgress' label for each of its threads) beside the
// new record's answer (the job's state and section, and each task's state). Every difference is either
// EXPECTED (the specification says today's answer is wrong: an old "blocked" that is a wait, done work in
// Pending action, work cut off by a restart shown as failed …) or UNEXPECTED (a fault to fix before any
// reader switches to the record: S1/S2 switch on only after zero unexpected differences).
//
// What it writes holds job numbers, today's fixed labels and spec ids only: never a task's words, a
// report, a card's question or anything secret. Electron-free. Tests: tests/jobShadow.test.mjs.

import { groupThreads, leadHead } from '../shared/threadChain'
import type { AgentRun } from '../shared/types'
import type { OldJudgement, ThreadStatus } from '../shared/threadOverview'
import { isEnded, JOB_SECTIONS, jobNo, sectionOf, taskNo, type Job, type JobSection, type JobState, type Task } from '../shared/jobCore'
import type { ImportBalance } from './jobBridgeCore'
import { compareBinding, requestJobKey, type BindingVerdict, type BoundBy, type StartBy } from '../shared/startPacket'

export type Verdict = 'agree' | 'expected' | 'unexpected'
export interface ShadowTask { task: string; old: { status: ThreadStatus; own: string; label: string } | null; new: { state: JobState; wait?: string }; verdict: Verdict; why?: string }
export interface ShadowRow { job: string; jobId: string; old: { section: JobSection | null; statuses: ThreadStatus[] }; new: { state: JobState; section: JobSection; wait?: string }; verdict: Verdict; why: string[]; tasks: ShadowTask[] }
export interface ShadowReport {
  at: number
  projectId: string
  jobs: number
  agree: number
  expected: number
  unexpected: number
  byWhy: Record<string, number>
  rows: ShadowRow[]
  balance?: ImportBalance
  binding?: BindingReport // Stage 5 S3: each start's ids beside today's request (compareBindings)
}

const OLD_TO_NEW: Record<ThreadStatus, JobSection> = {
  'waiting-on-you': 'waiting-for-you', working: 'working', waiting: 'waiting', 'needs-help': 'failed-stopped',
  review: 'review', verified: 'verified', committed: 'committed', resolved: 'resolved', archived: 'archived'
}
// childProgress' own sections, in the same words.
const OWN_TO_NEW: Record<string, JobSection> = {
  waiting: 'waiting-for-you', working: 'working', awaiting: 'waiting', failed: 'failed-stopped',
  review: 'review', verified: 'verified', committed: 'committed', resolved: 'resolved', archived: 'archived'
}
const FINISHED = new Set<JobSection>(['review', 'verified', 'committed', 'resolved'])

// The reasons a difference is expected, with the specification ids that say today's answer is wrong.
export const WHY = {
  blockedWait: 'an old "blocked" is a wait or the orchestrator helping, never a stop (THREADS-064, THREADS-069)',
  cutOff: 'work cut off by a close or a restart is picked back up, not failed (THREADS-101, WORKERS-109)',
  reported: 'a task whose final report arrived is decided from the report at once, never failed by an end-of-turn check (DELIVERY-020, DELIVERY-021)',
  rowVsLabel: "the old row's status disagrees with its own thread's label, and the record follows the label (THREADS-063, THREADS-064)",
  doneWithNotes: 'finished work with an honest gap is Done with notes, decided at once (DELIVERY-020, DELIVERY-021)',
  reviewWait: 'a review that is due or could not run is Waiting for review or a note, never a block (QQ-022, QQ-106)',
  fixing: 'sent back for changes is Working · fixing (THREADS-002)',
  paused: 'Paused sits under Waiting (THREADS-001, design 2.6)',
  helpOrchestrator: "asking the orchestrator for help is Working · orchestrator helping (THREADS-063)",
  waitsForYou: 'a wait for your decision is Waiting for you (THREADS-003, THREADS-069)',
  bookkeeping: 'the old row is held by request bookkeeping (its delivery stage, a missing worker), not by its work (THREADS-006, THREADS-009)',
  sharedRow: 'the old row also holds other jobs, so it shows their state (THREADS-011)',
  stageCard: 'a stage card waiting for you makes the job Waiting for you (THREADS-003)',
  agedOut: "a request whose helpers' history aged out keeps its record: Done with notes (THREADS-055)",
  settle: 'the old row is held in its section for 45 s against flicker; the record changes only on events (THREADS-071)',
  recordedWait: 'a wait recorded by the part that made it wait is Waiting for …, never a stop (THREADS-067, THREADS-070, DELIVERY-027)',
  sharedReview: "its shared review is running: the job isn't finished until its stages settle, so it reads Working · being reviewed (QQ-012; Stage 5 design 7.2)",
  // Stage 5 S6 (jobs.plans on): the job's own plan, which today's rows don't know.
  planned: 'a task the orchestrator planned and has not started yet keeps the job open, as its plan says (THREADS-051, DELIVERY-011)',
  dropped: 'a task dropped by a plan change ends Stopped with its reason, never Failed (THREADS-053)',
  // Stage 5 S5: a report whose own criterion is unmet (or whose own check fails) is sent back once by Evani.App, then
  // the orchestrator once; today's code delivers it. Looked at again once its end settles (jobEndingsCore openCalls).
  sentBackOnce: 'a real gap of its own is sent back once by Evani.App (Working · fixing), then the orchestrator once (DELIVERY-023)'
} as const

function taskSection(t: Task, job: Job): JobSection {
  if (isEnded(t.state) && (t.state === 'done' || t.state === 'done-with-notes')) return sectionOf({ state: t.state, look: job.look })
  return sectionOf({ state: t.state, ...(t.waitFor ? { waitFor: t.waitFor } : {}) })
}

// Why a task's old label and its new state may differ (null: not a difference the specification explains).
function expectedFor(label: string, oldOwn: JobSection, t: Task): string | null {
  const s = t.state
  const ended = isEnded(s)
  // Its final report arrived and the record decided from it, while today's ladder still holds the thread (a "blocked"
  // label, the orchestrator's check of it): the same answer S5's ending comparison gives (jobEndings.ts compareEnding).
  const decidedFromReport = (s === 'done' || s === 'done-with-notes') && !!t.report
  switch (label) {
    case 'blocked': return s === 'waiting' || s === 'working' ? WHY.blockedWait : decidedFromReport ? WHY.reported : null
    // A tab whose round stalled: the orchestrator is told and settles it (Working · orchestrator helping), never a stop.
    case 'its tab needs a look': return s === 'working' || s === 'waiting' ? WHY.blockedWait : null
    case 'failed or interrupted': return s === 'working' ? WHY.cutOff : s === 'done' || s === 'done-with-notes' ? WHY.reported : null
    case 'unfinished':
    case 'partly delivered':
    case 'delivery unconfirmed': return s === 'done-with-notes' || s === 'working' ? WHY.doneWithNotes : null
    case 'review incomplete': return s === 'done-with-notes' || s === 'working' || s === 'waiting' ? WHY.reviewWait : null
    case 'needs changes': return s === 'working' ? WHY.fixing : null
    case 'paused': return s === 'paused' ? WHY.paused : null
    case 'asked for help':
    case 'orchestrator checking':
    case 'being checked': return s === 'working' ? WHY.helpOrchestrator : s === 'waiting' && t.waitFor?.kind === 'you' ? WHY.waitsForYou : s === 'waiting' ? WHY.blockedWait : label !== 'asked for help' && decidedFromReport ? WHY.reported : null
    case 'waiting on you': return s === 'waiting' && t.waitFor?.kind === 'you' ? WHY.waitsForYou : null
    case 'delivered': return ended && !FINISHED.has(oldOwn) ? WHY.bookkeeping : s === 'working' && (t.detail === 'fixing' || t.detail === 'orchestrator helping') ? WHY.sentBackOnce : null
  }
  return null
}

const waitWord = (w: Job['waitFor']): string | undefined => (w ? (w.kind === 'you' ? `you:${w.about}` : w.kind) : undefined)

export interface CompareInput {
  judged: ReadonlyMap<string, OldJudgement> // by thread head (list_threads' own answer)
  requests: ReadonlyMap<string, ThreadStatus> // request rows with no thread (list_threads' "request:" rows)
  runs: readonly AgentRun[]
}

export function compareJobs(jobs: readonly Job[], input: CompareInput): ShadowRow[] {
  // Each run's chain head (the thread list_threads judges).
  const headOf = new Map<string, AgentRun>()
  for (const g of groupThreads([...input.runs])) for (const s of g.segments) headOf.set(s.id, g.head)
  // The task's lead chain, as the record picks it (threadChain leadHead): a task can hold several chains.
  const taskHead = (t: Task): AgentRun | undefined => {
    let lead: AgentRun | undefined
    for (const a of t.agents) { const h = headOf.get(a.id); if (h) lead = leadHead(lead, h) }
    return lead
  }
  // Which jobs each old row holds (a row shared with another job shows that job's state too).
  const jobsOfRow = new Map<string, Set<string>>()
  for (const j of jobs) for (const t of j.tasks) {
    const h = taskHead(t)
    const row = h ? input.judged.get(h.id)?.row : null
    if (row) { const set = jobsOfRow.get(row) ?? new Set(); set.add(j.id); jobsOfRow.set(row, set) }
  }

  return jobs.map((j) => {
    const newSection = sectionOf(j)
    const tasks: ShadowTask[] = []
    const statuses: ThreadStatus[] = []
    let shared = false
    for (const t of j.tasks) {
      const h = taskHead(t)
      const old = h ? input.judged.get(h.id) : undefined
      // Stage 5 S6: a task the orchestrator planned (job_plan) that nobody has started yet has no run of today's to compare.
      if (!h && t.legacy?.root?.startsWith('plan:')) { tasks.push({ task: taskNo(j.no, t.no), old: null, new: { state: t.state }, verdict: isEnded(t.state) ? 'agree' : 'expected', why: t.dropped ? WHY.dropped : WHY.planned }); continue }
      if (!old) { tasks.push({ task: taskNo(j.no, t.no), old: null, new: { state: t.state, ...(t.waitFor ? { wait: waitWord(t.waitFor) } : {}) }, verdict: 'agree', why: 'its runs aged out of today\'s list' }); continue }
      statuses.push(old.status)
      if (old.row && (jobsOfRow.get(old.row)?.size ?? 0) > 1) shared = true
      const oldOwn = OWN_TO_NEW[old.own] ?? 'working'
      const mine = taskSection(t, j)
      // Archived today and in the record: the whole job's mark, or this task's own (its thread archived on its own).
      const same = mine === oldOwn || (FINISHED.has(mine) && FINISHED.has(oldOwn)) || (old.status === 'archived' && (!!j.archived || !!t.archived))
      // Stage 5 S1: a wait recorded by the part that made it wait reads Waiting in the record, whatever today's label is.
      // Today's end-of-turn check picking an ended helper back up (its open plan steps, "Remaining milestones") shows it
      // as plain working; the record decides from its report at once (S0–S5 readiness review, 31 Oct: p-app J412, J418).
      // Only an end that reported with steps open (failure incomplete): one cut off by a close or a crash has no report.
      // Also a "blocked" end whose report the record holds: a worker after a handover ends "the previous worker has no
      // confirmed execution end … no automatic replay was started" (marked gaveUp at once, a replay declined, not a
      // failure) with its report, and today picks it back up until the orchestrator settles it (the 9 Nov readiness
      // review, 5555afa6 J288, p-app J606, J608, J614).
      const reportedEnd = h?.end?.kind === 'failed' && ((h.end.failure === 'incomplete' && h.end.phase !== 'gaveUp') || (h.end.failure === 'blocked' && !!t.report))
      const pickedUpAfterEnd = old.label === 'working' && !!h?.endedAt && reportedEnd && (t.state === 'done' || t.state === 'done-with-notes')
      const why = same ? undefined : (t.dropped && t.state === 'stopped' ? WHY.dropped : t.state === 'waiting' && h?.wait?.for ? WHY.recordedWait : pickedUpAfterEnd ? WHY.reported : expectedFor(old.label, oldOwn, t)) ?? undefined
      tasks.push({ task: taskNo(j.no, t.no), old: { status: old.status, own: old.own, label: old.label }, new: { state: t.state, ...(t.waitFor ? { wait: waitWord(t.waitFor) } : {}) }, verdict: same ? 'agree' : why ? 'expected' : 'unexpected', ...(why ? { why } : {}) })
    }
    // The job's old section: its rows' status (the most urgent, as the tab lists sections), or its request row.
    const onRows = statuses.filter((s) => s !== 'archived')
    const pool = onRows.length ? onRows : statuses
    let oldSection: JobSection | null = pool.length ? JOB_SECTIONS.find((sec) => pool.some((s) => OLD_TO_NEW[s] === sec)) ?? null : null
    if (oldSection === null && j.requests[0]) {
      const r = input.requests.get(j.requests[0].submissionId)
      if (r) oldSection = OLD_TO_NEW[r]
    }
    const why = new Set<string>()
    let verdict: Verdict = 'agree'
    const sameSection = oldSection === newSection || (oldSection !== null && FINISHED.has(oldSection) && FINISHED.has(newSection))
    if (oldSection === null) {
      verdict = 'agree' // nothing of today's left to compare (its runs aged out of the list)
    } else if (!sameSection) {
      for (const t of tasks) if (t.verdict === 'expected' && t.why) why.add(t.why)
      const taskUnexpected = tasks.some((t) => t.verdict === 'unexpected')
      if (!why.size && !taskUnexpected) {
        // Every task agrees: the difference is the old row's, not the work's.
        // A row whose own status says another section than its thread's label (a "being checked" thread listed under
        // Ready for review): the record follows the label, for the reason the label's own difference has.
        const rowVsLabel = tasks.some((t) => {
          const task = j.tasks.find((x) => taskNo(j.no, x.no) === t.task)
          return !!t.old && !!task && OLD_TO_NEW[t.old.status] !== (OWN_TO_NEW[t.old.own] ?? 'working') && !!expectedFor(t.old.label, OLD_TO_NEW[t.old.status], task)
        })
        // Every one of its runs aged out of today's list: only the request's own row is left to compare.
        const agedOut = !!j.legacy?.historyGone || (tasks.length > 0 && tasks.every((t) => t.old === null))
        if (rowVsLabel) why.add(WHY.rowVsLabel)
        else if (agedOut && newSection !== 'working') why.add(WHY.agedOut)
        else if (shared) why.add(WHY.sharedRow)
        else if (j.stageWait?.kind === 'you' && newSection === 'waiting-for-you') why.add(WHY.stageCard)
        // Every task finished, and the job's own shared review runs (a first run or a retry of "not reviewed yet"): today's
        // rows know nothing of the job's review and show its finished threads (5555afa6 J287, p-app J611, 9 Nov).
        else if (j.plan?.stages?.review === 'reviewing' && newSection === 'working' && oldSection !== null && FINISHED.has(oldSection)) why.add(WHY.sharedReview)
        else if (oldSection === 'working' || oldSection === 'failed-stopped') why.add(WHY.bookkeeping)
      }
      verdict = why.size && !taskUnexpected ? 'expected' : 'unexpected'
    } else if (tasks.some((t) => t.verdict === 'unexpected')) {
      verdict = 'unexpected'
    } else if (tasks.some((t) => t.verdict === 'expected')) {
      // The row lands in the same section, but a task inside it reads differently (an expected change).
      for (const t of tasks) if (t.why) why.add(t.why)
      verdict = 'expected'
    }
    return { job: jobNo(j.no), jobId: j.id, old: { section: oldSection, statuses }, new: { state: j.state, section: newSection, ...(j.waitFor ? { wait: waitWord(j.waitFor) } : {}) }, verdict, why: [...why], tasks }
  })
}

export function shadowReport(projectId: string, rows: readonly ShadowRow[], at: number, balance?: ImportBalance, binding?: BindingReport): ShadowReport {
  const byWhy: Record<string, number> = {}
  for (const r of rows) for (const w of r.why) byWhy[w] = (byWhy[w] ?? 0) + 1
  return {
    at, projectId, jobs: rows.length,
    agree: rows.filter((r) => r.verdict === 'agree').length,
    expected: rows.filter((r) => r.verdict === 'expected').length,
    unexpected: rows.filter((r) => r.verdict === 'unexpected').length,
    byWhy, rows: [...rows], ...(balance ? { balance } : {}), ...(binding ? { binding } : {})
  }
}

// ---- Stage 5 S3: each start's ids beside today's request and the record's placement ----

// For every helper with saved start ids (AgentRun.start): does today's request agree with the request its ids
// name (compareBinding), and did the job record put its agent on the job and task its ids name? Under "shadow"
// the record follows today's request, so a placement differs exactly where the request does; under "on" every
// placement must agree (an "on" start placed elsewhere is unexpected). Job and task numbers, the fixed verdicts
// and how each was bound only: no words of the work.
export interface BindingRow { job: string | null; task: string | null; mode: 'shadow' | 'on'; by: StartBy; bound: BoundBy; verdict: BindingVerdict; placed: boolean; why?: string }
// `unattached`: started in a turn with nothing attached and no helper named (startPacket.ts BINDING_WHY.unattached):
// expected, counted on its own so the readiness review shows it.
export interface BindingReport { starts: number; agree: number; filled: number; byWords: number; unattached: number; differs: number; placedAgree: number; placedDiffers: number; unexpected: number; byBy: Record<string, number>; rows: BindingRow[] }

// A run's verdict, with the verdict of the helper it carries on when both name the same pair of requests (a carry-on's
// difference is its task's first helper's: compareBinding `inherited`). By the carry-on link only, a few steps at most.
// A start that names a job or task by an earlier helper's id (run_worker_on_account's `job`, a "Job:"/"Task:" line) is
// filed by the binding under that helper's job, and by today's code under that helper's request (taskContinuation): the
// same pair of requests as that helper, so its difference is that helper's (S0–S5 readiness review, 31 Oct: all 8 starts
// "to look at" were such starts). Today's request matching no earlier helper of the job means today's code attached it
// elsewhere by its words, where the binding followed the job the orchestrator named by id (WORKERS-011).
const keyOfRun = (x: AgentRun): string | undefined => x.start?.jobKey ?? (x.submittedRequest ? requestJobKey(x.submittedRequest.submissionId) : undefined)
function namedPeer(r: AgentRun, runs: readonly AgentRun[]): { twin?: AgentRun; peers: number } {
  const s = r.start!
  const peers = runs.filter((x) => x.id !== r.id && x.startedAt <= r.startedAt && keyOfRun(x) === s.jobKey)
  const today = r.submittedRequest?.submissionId
  const twin = peers.filter((x) => x.submittedRequest?.submissionId === today && (!x.start || x.start.request?.submissionId === s.request?.submissionId)).sort((a, b) => b.startedAt - a.startedAt)[0]
  return { ...(twin ? { twin } : {}), peers: peers.length }
}

function verdictOf(r: AgentRun, byId: ReadonlyMap<string, AgentRun>, depth = 0, runs: readonly AgentRun[] = [...byId.values()]): ReturnType<typeof compareBinding> {
  const s = r.start!
  const before = r.continues ? byId.get(r.continues) : undefined
  const same = !!before?.start && before.submittedRequest?.submissionId === r.submittedRequest?.submissionId && before.start.request?.submissionId === s.request?.submissionId
  let inherited = same && depth < 8 ? verdictOf(before!, byId, depth + 1, runs).verdict : undefined
  let wordsMoved = !!r.requestMovedFrom
  if (!inherited && (s.by === 'named-job' || s.by === 'named-task') && r.submittedRequest?.submissionId !== s.request?.submissionId) {
    const { twin, peers } = namedPeer(r, runs)
    if (twin?.start && depth < 8) inherited = verdictOf(twin, byId, depth + 1, runs).verdict
    else if (!twin && peers > 0) wordsMoved = true
  }
  return compareBinding(s, r.submittedRequest ?? null, wordsMoved, inherited)
}

export function compareBindings(jobs: readonly Job[], runs: readonly AgentRun[]): BindingReport {
  const where = new Map<string, { job: Job; task: Task }>()
  for (const j of jobs) for (const t of j.tasks) for (const a of t.agents) where.set(a.id, { job: j, task: t })
  const byId = new Map(runs.map((r) => [r.id, r]))
  const out: BindingReport = { starts: 0, agree: 0, filled: 0, byWords: 0, unattached: 0, differs: 0, placedAgree: 0, placedDiffers: 0, unexpected: 0, byBy: {}, rows: [] }
  for (const r of runs) {
    const s = r.start
    if (!s) continue
    out.starts++
    out.byBy[s.by] = (out.byBy[s.by] ?? 0) + 1
    const c = verdictOf(r, byId, 0, runs)
    if (c.verdict === 'agree') out.agree++
    else if (c.verdict === 'filled') out.filled++
    else if (c.verdict === 'by-words') out.byWords++
    else if (c.verdict === 'unattached') out.unattached++
    else out.differs++
    const at = where.get(r.id)
    // Not in the record yet (its first pass is still to come): neither agreeing nor differing.
    const placed = !!at && at.job.id === s.jobId && at.task.id === s.taskId
    if (at) { if (placed) out.placedAgree++; else out.placedDiffers++ }
    const unexpected = s.mode === 'on' && !!at && !placed
    if (unexpected) out.unexpected++
    if (c.verdict !== 'agree' || (at && !placed)) {
      const holder = jobs.find((j) => j.id === s.jobId)
      const task = holder?.tasks.find((t) => t.id === s.taskId)
      out.rows.push({
        job: holder ? jobNo(holder.no) : null, task: holder && task ? taskNo(holder.no, task.no) : null, mode: s.mode, by: s.by, bound: s.bound, verdict: c.verdict, placed,
        ...(unexpected ? { why: 'an "on" start the record placed elsewhere (to fix before jobs.binding goes on for good)' } : c.why ? { why: c.why } : {})
      })
    }
  }
  return out
}

// One line for logs/job-shadow.jsonl when a project's binding comparison changes: the counts only.
export const bindingLine = (projectId: string, b: BindingReport, at: number): string =>
  JSON.stringify({ at, projectId, kind: 'binding', starts: b.starts, agree: b.agree, filled: b.filled, byWords: b.byWords, unattached: b.unattached, differs: b.differs, placedAgree: b.placedAgree, placedDiffers: b.placedDiffers, unexpected: b.unexpected })
export const bindingKey = (b: BindingReport): string => `${b.starts}|${b.agree}|${b.filled}|${b.byWords}|${b.unattached}|${b.differs}|${b.placedAgree}|${b.placedDiffers}|${b.unexpected}`

// One line for logs/job-shadow.jsonl: job number, both answers, the verdict and why. No words of the work.
export const shadowLine = (projectId: string, r: ShadowRow, at: number): string =>
  JSON.stringify({ at, projectId, job: r.job, old: r.old.section, oldLabels: r.tasks.map((t) => t.old?.label ?? null), new: r.new.section, state: r.new.state, ...(r.new.wait ? { wait: r.new.wait } : {}), verdict: r.verdict, why: r.why })

// The key a logged difference is remembered by: a line is written only when it changes.
export const shadowKey = (r: ShadowRow): string => `${r.old.section}|${r.new.section}|${r.new.state}|${r.verdict}|${r.tasks.map((t) => `${t.old?.label ?? '-'}>${t.new.state}`).join(',')}`
