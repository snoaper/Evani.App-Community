// The bridge and the importer (docs/refactor/stage5-job-core.md 3.4–3.5, step S0): today's records in, job
// events out. Nothing here changes today's files or decides anything the owner sees; the store only ADDS
// jobs/. One function does both jobs (reconcile): it compares what today's records say (the runs, the
// requests, the cards, and list_threads' own reading of them) with what the job store already holds,
// and returns the events (and checkpoints) that bring each job's record up to date.
//
//   - The first pass for a project is the import: every request with work becomes a job, every thread
//     chain a task, every run an agent; plans, ends, reports, cards, pauses, recovery logs, progress
//     checks, support requests and review rounds become timeline entries marked `imported`, in time order.
//   - Every later pass is the bridge: only what changed since (a run started or ended, a milestone done,
//     a card opened or answered, a pause …). After a rollback to a version without the store, the next
//     pass catches up the same way (design 3.4's catch-up).
//   - Ids come from the old ids (the request's submissionId, the chain's first run id), so running it
//     again changes nothing (idempotent).
//
// Each task's state follows the old-label map (src/shared/jobCore.ts legacyTarget, design Appendix B)
// applied to what today's code knows (list_threads' childProgress label and reason); the job's state then
// follows from its tasks by the one rule (jobCore refresh). Waits name what ends them.
//
// Electron-free and pure apart from the clock it is given. Tests: tests/jobBridge.test.mjs.

import { createHash } from 'node:crypto'
import type { AgentRun, Project } from '../shared/types'
import { archiveForRequest } from '../shared/archiveKey'
import type { SentMessageView } from '../shared/sentMessageEdits'
import type { AskRequest } from '../shared/askUser'
import type { OldJudgement } from '../shared/threadOverview'
import { groupThreads, leadHead, type ThreadGroup } from '../shared/threadChain'
import { openCardFor } from '../shared/waitingOnYou'
import { hasGivenUp, unfinishedPlan } from '../shared/workerEnd'
import { unmetTicks } from '../shared/doneCheck'
import { createWaitIndex, waitTitle } from '../shared/dependencyWait'
import { checkText } from '../shared/threadHelp'
import { isEndingCall, recordedEnding, workingDetail } from '../shared/jobEndings'
import { apply, isEnded, legacyTarget, newTask, validWait, type AgentEnd, type AgentRef, type Checkpoint, type Engine, type Job, type JobEvent, type LegacyFacts, type LegacyTarget, type Look, type MilestoneMark, type Task, type TimelineEntry, type WaitFor, type YouAbout } from '../shared/jobCore'

export interface BridgeFacts {
  projectId: string
  now: number
  runs: readonly AgentRun[] // the project's saved runs (activity/<project>.json), newest first
  submissions: readonly SentMessageView[] // the project's requests (prompt-engineer.json)
  asks: readonly AskRequest[] // the project's cards, answered ones too (ask-user.json)
  judged: ReadonlyMap<string, OldJudgement> // today's answer per thread head (list_threads' own computation)
  pausedJobs?: ReadonlySet<string> // agents whose job is paused or resuming (jobPause)
  orchestratorPaused?: ReadonlyMap<string, string> // of those, the orchestrator's own pauses (ORCH-36): its reason
  // The Threads tab's request-row archives (Project.promptArchives), read by request id whatever account filed them
  // (src/shared/archiveKey.ts): a request whose helpers' history is gone is archived only there.
  archives?: Project['promptArchives']
  // Stage 5 S6, jobs.plans on: a start that named a task the orchestrator planned (job_plan) lands on it, and a step its
  // helper still marked blocked reads "Working · orchestrator helping" until the orchestrator answers.
  plansOn?: boolean
}
export type CheckpointInput = Omit<Checkpoint, 'id'>
export interface BridgeOutput { events: JobEvent[]; checkpoints: CheckpointInput[]; jobsOpened: number }

// ---- Ids derived from today's ids (design 3.4: running it again changes nothing) ----

export function derivedId(prefix: 'j' | 't', ...parts: string[]): string {
  const h = createHash('sha1').update(parts.join('\u0000')).digest('hex')
  // UUID-shaped (version 5 style), so a job id looks like any other id the app shows.
  return `${prefix}-${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`
}
export const requestKey = (submissionId: string): string => `req:${submissionId}`
export const threadKey = (rootId: string): string => `thread:${rootId}`

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// ---- What today's records say about one run ----

export function engineOf(r: AgentRun): Engine {
  if (r.codexThreadId) return 'codex'
  if (r.worker === 'app-studio') return 'app'
  if (r.modelProvider?.managedCloud) return 'cloud'
  if (r.workerSessionId) return 'claude-own'
  return 'claude'
}
export function agentOf(r: AgentRun): AgentRef {
  const session = r.workerSessionId ?? r.sessionId
  // Bound by the ids it was started with (Stage 5 S3, on), else copied in from today's records.
  const bound = r.start?.mode === 'on' ? { bound: r.start.bound, ticket: r.start.ticket } : { bound: 'legacy' as const }
  return {
    id: r.id, engine: engineOf(r), worker: r.worker, ...bound, startedAt: r.startedAt,
    ...(session ? { session } : {}), ...(r.codexThreadId ? { codexThread: r.codexThreadId } : {}),
    ...(r.account ? { account: r.account } : {}), ...(r.codexModel || r.model ? { model: r.codexModel || r.model } : {})
  }
}
export function agentEndOf(r: AgentRun): AgentEnd {
  if (r.handedOver) return 'handover'
  if (r.end?.kind === 'stopped' || r.endedHow === 'stopped') return 'stopped'
  if (r.endedHow === 'interrupted') return 'interrupted'
  if (r.endedHow === 'lost') return 'lost'
  if (r.endedHow === 'closed') return 'closed'
  if (r.end?.failure === 'usage') return 'usage'
  if (r.end?.failure === 'crash') return 'crash'
  if (r.endedHow === 'failed' || r.end?.failure === 'error') return 'error'
  if (r.summary?.trim()) return 'report'
  return 'unknown'
}
const END_WORDS: Record<AgentEnd, string> = {
  report: 'finished with its report', crash: 'crashed', error: 'ended with an error', usage: 'hit a usage limit', lost: 'was lost without a final event',
  closed: "ended when its orchestrator's session closed", stopped: 'was stopped', interrupted: 'was cut off when Evani.App closed', handover: 'handed over', unknown: 'ended'
}

// A milestone plan as the record keeps it: no "blocked" step state (design 6: todo, active, done, skipped).
export function milestoneMarks(plan: AgentRun['plan']): MilestoneMark[] | undefined {
  if (!plan?.milestones?.length) return undefined
  return plan.milestones.map((m) => ({ label: clip(m.label, 120), state: m.state === 'blocked' ? 'active' : m.state }))
}

// Stage 5 S6: a step's help request to the orchestrator that it hasn't answered yet.
const openStepHelp = (r: AgentRun): boolean => !!r.stepHelp && !(r.orchestratorRequests ?? []).some((q) => q.at >= r.stepHelp!.at - 5_000 && !!q.answeredAt)

// What a blocked or waiting reason (src/shared/pendingAction.ts) names as waited for.
function waitKindOf(kind: string | undefined): LegacyFacts['waitKind'] {
  switch (kind) {
    case 'answer': case 'permission': case 'blocked-write': case 'declined': case 'decision': case 'access': case 'outward': case 'resume': return 'you'
    case 'usage': return 'usage'
    case 'restart': return 'update'
    case 'dependency': case 'other-task': return 'task'
    case 'review': case 'review-not-run': return 'review'
  }
  return undefined
}

const isCard = (a: AskRequest): boolean => !a.fyi && !a.holding

// What is waited for, in plain words: today's first-person reason lines ("I'm waiting for a decision only you
// can make: Waiting for the owner's decision: approve …") become the thing itself ("approve …").
export function plainWait(s: string | undefined): string {
  let t = clip(s, 300)
  for (let i = 0; i < 3; i++) {
    t = t
      .replace(/^I['’]?m (?:waiting|blocked)(?: on| for)?\s+/i, '')
      .replace(/^(?:a decision only you can make|your (?:answer|decision|OK))\s*[:.,-]?\s*/i, '')
      .replace(/^(?:waiting for|waits for|blocked on|needs?)\s+(?:you(?:r)?|the (?:owner|user)['’]?s?)\s*(?:decision|answer|ok|reply|approval)?\s*[:.,-]?\s*/i, '')
  }
  return t.replace(/\.$/, '').trim()
}

// Whether today's give-up is a real failure (design 2.5 and 5.4: Failed only after the real-failure path). Not when
// the run was cut off by Evani.App closing or its session was lost: an interrupted run is picked back up by the same
// job from its checkpoint, never a failure, and a job is never failed for it (the go-live check of 2026-10-28: four
// jobs read "Failed" for one such run). Not when today's recovery recovered it since (its plan ticked off, the
// orchestrator's check): the give-up no longer holds.
export function realFailure(r: AgentRun): boolean {
  if (!hasGivenUp(r)) return false
  if (r.endedHow === 'interrupted' || r.endedHow === 'lost' || r.endedHow === 'closed' || r.end?.failure === 'lost') return false
  return r.recovery?.state !== 'recovered'
}

// The ending of a task whose thread was archived while the record still held it open: Stopped, by whoever archived it
// (you; the orchestrator, with its reason; or Evani.App's own tidy), with the archive's reason as its note.
export function archivedStop(a: NonNullable<AgentRun['archived']>): Extract<LegacyTarget, { state: 'stopped' }> {
  const by = a.byUser ? 'owner' : a.auto ? 'evani' : 'orchestrator'
  return { state: 'stopped', by, why: a.byUser ? 'You archived it.' : `Archived: ${clip(a.reason || 'tidied away', 180)}` }
}

// A thread's archive today: its own (AgentRun.archived), or its row's when list_threads files it under Archived (the
// owner archives a topic row by its row key alone: 5555afa6 J28's ten threads in the 2026-10-29 review).
export function archiveOf(head: AgentRun, judged: OldJudgement | undefined, now: number): NonNullable<AgentRun['archived']> | undefined {
  if (head.archived) return head.archived
  return judged?.status === 'archived' ? { at: now, reason: 'its row in the Threads tab was archived' } : undefined
}

// The facts the old-label map reads for one thread head.
export function legacyFactsOf(head: AgentRun, judged: OldJudgement, f: Pick<BridgeFacts, 'asks' | 'projectId'>, segments: readonly AgentRun[]): LegacyFacts {
  const card = openCardFor(f.asks.filter(isCard) as AskRequest[], f.projectId, segments.map((s) => s.id))
  const report = head.summary?.trim() ? head.summary : undefined
  // A blocked step's own words say best what it waits for; then its blocked end's, then today's reason line.
  const stepWhy = head.plan?.milestones.find((m) => m.state === 'blocked')?.why ?? head.end?.blocked?.text
  const waitText = plainWait(stepWhy) || plainWait(judged.reason?.text) || undefined
  const notes: string[] = []
  if (judged.label === 'unfinished' || (judged.label === 'failed or interrupted' && report)) for (const step of unfinishedPlan(head.plan)) notes.push(`a step was left open that the report covers: ${clip(step, 120)}`)
  if (judged.label === 'partly delivered') for (const t of unmetTicks(report, head.check)) notes.push(`not done, outside its brief or left for later: ${clip(t.text, 140)}`)
  if (judged.label === 'delivery unconfirmed' && report) notes.push(`not checked: ${clip(head.check?.note || (head.check?.state === 'unchecked' ? 'no passing check was seen after its last change' : 'nothing confirmed it'), 160)}`)
  if (judged.label === 'delivered' && head.check?.state === 'none' && head.check.note) notes.push(`not checked: ${clip(head.check.note, 160)}`)
  const tries = head.end?.tries ?? 0
  return {
    label: judged.label,
    hasReport: !!report,
    ...(card ? { cardOpen: { id: card.id, question: card.question } } : {}),
    // A run whose own wait record names other threads waits for them, whatever reason line today's code gives it.
    ...(head.waitingFor?.ids?.length || head.waitingFor?.by === 'active-task' ? { waitKind: 'task' as const } : judged.reason ? { waitKind: waitKindOf(judged.reason.kind) } : {}),
    ...(waitText ? { waitText } : {}),
    ...(head.help ? { helpTo: head.help.to === 'user' ? 'user' as const : 'orchestrator' as const } : {}),
    gaveUp: realFailure(head),
    ...(head.end?.reason ? { failWhat: head.end.reason } : {}),
    tried: tries ? [`Evani.App picked it back up ${tries} time${tries === 1 ? '' : 's'}`] : [],
    // Evani.App's own end (a tab's takeover, a model switched off) is never "Stopped by you": it reads as a stop with its reason.
    stoppedBy: head.end?.by === 'orchestrator' || head.end?.by === 'app' ? 'orchestrator' : 'owner',
    ...(head.qq ? { qqStage: head.qq.stage } : {}),
    checksRunning: false,
    notes
  }
}

const sameWait = (a: WaitFor | undefined, b: WaitFor): boolean => {
  if (!a || a.kind !== b.kind) return false
  if (a.kind === 'you' && b.kind === 'you') return (a.cardId ?? '') === (b.cardId ?? '') && (a.cardId ? true : a.question === b.question && a.about === b.about)
  if (a.kind === 'task' && b.kind === 'task') return a.taskId === b.taskId && (a.more ?? 0) === (b.more ?? 0)
  return JSON.stringify(a) === JSON.stringify(b)
}

// Details the job core sets by itself (an agent ended, a wait ended …): a plain "working" target leaves them be.
const OWN_DETAILS = new Set(['deciding', 'handing over', 'carrying on', 'picking up where it left off'])
const looks: Record<string, Look> = { review: 'to-check', verified: 'verified', committed: 'committed', resolved: 'resolved', done: 'resolved' }

// ---- One project's pass ----

export function reconcile(existing: readonly Job[], f: BridgeFacts, o: { nextNo: number }): BridgeOutput {
  const importing = existing.length === 0
  const events: JobEvent[] = []
  const checkpoints: CheckpointInput[] = []
  const work = new Map<string, Job>(existing.map((j) => [j.id, j]))
  const byKey = new Map<string, string>()
  const taskOfAgent = new Map<string, { jobId: string; taskId: string }>()
  const taskOfRoot = new Map<string, { jobId: string; taskId: string }>()
  for (const j of existing) {
    for (const k of j.legacy?.keys ?? []) byKey.set(k, j.id)
    for (const t of j.tasks) {
      if (t.legacy?.root) taskOfRoot.set(t.legacy.root, { jobId: j.id, taskId: t.id })
      for (const a of t.agents) taskOfAgent.set(a.id, { jobId: j.id, taskId: t.id })
    }
  }
  let nextNo = o.nextNo
  let opened = 0
  const chainAt = new Map<string, number>() // the last time used on each task's events (kept in order)

  // Records an event: applied to the working copy at once, so every later decision of this pass sees it.
  const emit = (e: Omit<JobEvent, 'by'> & { by?: JobEvent['by'] }): void => {
    const ev: JobEvent = { by: 'evani', ...e, at: Math.round(e.at), ...(importing ? { imported: true as const } : {}) }
    if (ev.kind === 'task.queued' && ev.data?.task?.id) chainAt.set(ev.data.task.id, Math.max(chainAt.get(ev.data.task.id) ?? 0, ev.at))
    if (ev.taskId) {
      const last = chainAt.get(ev.taskId) ?? 0
      if (ev.at < last) ev.at = last
      chainAt.set(ev.taskId, ev.at)
    }
    const job = work.get(ev.jobId)
    work.set(ev.jobId, apply(job, { ...ev, seq: (job?.seq ?? 0) + 1 } as TimelineEntry))
    events.push(ev)
  }
  const jobOf = (id: string): Job => work.get(id)!
  const taskIn = (jobId: string, taskId: string): Task => jobOf(jobId).tasks.find((t) => t.id === taskId)!

  const subById = new Map(f.submissions.map((s) => [s.id, s]))
  const inProject = (r: AgentRun['submittedRequest']): r is NonNullable<AgentRun['submittedRequest']> => !!r && r.projectId === f.projectId && typeof r.submissionId === 'string'

  // ---- A job for a key (opened the first time it is needed) ----
  function ensureJob(key: string, o2: { at: number; title: string; topic?: string; request?: NonNullable<AgentRun['submittedRequest']>; historyGone?: boolean }): string {
    const known = byKey.get(key)
    if (known) return known
    const id = derivedId('j', f.projectId, key)
    byKey.set(key, id)
    if (work.has(id)) return id
    const s = o2.request ? subById.get(o2.request.submissionId) : undefined
    const words = o2.request?.text ?? ''
    const title = clip(o2.request ? s?.brief?.title || s?.title || words || o2.title : o2.title, 160) || 'Job'
    const no = nextNo++
    opened++
    emit({
      kind: 'job.opened', at: s?.sentAt ?? o2.at, by: o2.request ? 'owner' : 'orchestrator', jobId: id,
      text: o2.request ? `You asked: “${clip(words, 200)}”` : `The orchestrator started work: “${clip(title, 160)}”`,
      data: {
        no, projectId: f.projectId, title, ...(o2.topic ? { topic: o2.topic } : {}), createdAt: s?.sentAt ?? o2.at,
        ...(o2.request ? { request: { submissionId: o2.request.submissionId, at: s?.sentAt ?? o2.at, words: clip(words, 4000) } } : {}),
        legacy: { keys: [key], ...(o2.historyGone ? { historyGone: true } : {}) }
      }
    })
    return id
  }

  const cp = (jobId: string, taskId: string, head: AgentRun, kind: Checkpoint['kind'], at: number, notes: string, safe = true): void => {
    const marks = milestoneMarks(head.plan)
    const done = marks?.filter((m) => m.state === 'done')
    checkpoints.push({
      jobId, taskId, at: Math.round(at), kind, safe: head.claudeCheckpoint ? head.claudeCheckpoint.safe && safe : safe,
      ...(marks ? { milestones: marks } : {}), ...(done?.length ? { lastDone: done[done.length - 1].label } : {}),
      files: (head.files ?? []).slice(-200), outward: [], notes: clip(notes, 1200), ...(head.copy ? { copy: { ...head.copy } } : {}),
      conversation: { engine: engineOf(head), agentId: head.id, ...(head.workerSessionId ?? head.sessionId ? { session: head.workerSessionId ?? head.sessionId } : {}), ...(head.codexThreadId ? { codexThread: head.codexThreadId } : {}), ...(head.codexModel || head.model ? { model: head.codexModel || head.model } : {}), ...(head.account ? { account: head.account } : {}) }
    })
  }

  const chains = groupThreads([...f.runs])
  const waits = createWaitIndex([...f.runs])
  const taskOfChain = new Map<string, { jobId: string; taskId: string }>()

  // ---- 1. Every chain has its job and task ----
  // Oldest chains first, so job and task numbers follow time on the first import.
  for (const g of [...chains].sort((a, b) => a.segments[0].startedAt - b.segments[0].startedAt)) {
    let place = g.segments.map((s) => taskOfAgent.get(s.id)).find(Boolean) ?? taskOfRoot.get(g.id)
    if (!place) {
      // Stage 5 S3, jobs.binding on: the ids the start was given (AgentRun.start) place it, by id, whatever
      // today's request says; otherwise today's request, else its thread (S0).
      const bound = g.segments.find((s) => s.start?.mode === 'on')?.start
      const request = g.segments.find((s) => s.submittedRequest)?.submittedRequest
      const key = bound ? bound.jobKey : inProject(request) ? requestKey(request.submissionId) : threadKey(g.id)
      const boundRequest = bound && key.startsWith('req:') ? (inProject(request) && requestKey(request.submissionId) === key ? request : subById.get(key.slice(4))?.submittedRequest) : undefined
      const jobRequest = bound ? boundRequest : request
      const jobId = ensureJob(key, { at: g.segments[0].startedAt, title: g.segments[0].task, topic: g.head.topic, ...(inProject(jobRequest) ? { request: jobRequest } : {}) })
      const root = bound?.root ?? g.id
      // Stage 5 S6 (jobs.plans on): its start named a task the orchestrator planned and nobody has started yet (by its
      // id, whatever the binding switch says): it is that task.
      const named = f.plansOn ? g.segments.find((s) => s.start?.by === 'named-task')?.start : undefined
      const planned = named ? [...work.values()].flatMap((j) => j.tasks.filter((t) => t.id === named.taskId && !t.agents.length && t.legacy?.root?.startsWith('plan:')).map((t) => ({ jobId: j.id, taskId: t.id }))).find(Boolean) : undefined
      if (planned) {
        taskOfChain.set(g.id, planned)
        for (const s of g.segments) taskOfAgent.set(s.id, planned)
        taskOfRoot.set(g.id, planned)
        continue
      }
      const taskId = bound?.taskId ?? derivedId('t', f.projectId, g.id)
      if (!jobOf(jobId).tasks.some((t) => t.id === taskId)) {
        const no = jobOf(jobId).tasks.length + 1
        emit({ kind: 'task.queued', at: g.segments[0].startedAt, by: 'orchestrator', jobId, text: `Task ${no}: “${clip(g.segments[0].task, 160)}”`, data: { task: { id: taskId, no, title: clip(g.segments[0].task, 200), worker: g.segments[0].worker, root, ...(g.head.qqTaskId ? { qqTaskId: g.head.qqTaskId } : {}) } } })
      }
      place = { jobId, taskId }
    }
    taskOfChain.set(g.id, place)
    for (const s of g.segments) taskOfAgent.set(s.id, place)
    taskOfRoot.set(g.id, place)
  }

  // ---- 1b. Tasks no chain is placed on this pass ----
  const runIds = new Set(f.runs.map((r) => r.id))
  const placed = new Set([...taskOfChain.values()].map((p) => p.taskId))
  for (const j of [...work.values()]) {
    for (const t of jobOf(j.id).tasks) {
      if (placed.has(t.id) || t.dropped || isEnded(t.state) || !t.agents.length) continue
      // A handover found only after the fresh helper started: the fresh helper first got a task of its own, then its
      // chain was linked to the earlier helper's task, which now holds all its agents ("carry-ons are written into the
      // same task", stage5-job-core.md). Left alone, the first task keeps a live agent for ever and holds its job open.
      const elsewhere = t.agents.map((a) => taskOfAgent.get(a.id))
      const other = elsewhere[0]
      if (other && other.taskId !== t.id && elsewhere.every((p) => p && p.taskId === other.taskId)) {
        const into = jobOf(other.jobId)
        const why = `the same helper's work as ${into.id === j.id ? '' : `J${into.no} `}Task ${taskIn(other.jobId, other.taskId).no} (a handover found later)`
        emit({ kind: 'plan.changed', at: f.now, jobId: j.id, text: `Dropped Task ${t.no}: ${why}`, data: { dropped: [{ taskId: t.id, why }] } })
        // Its job's only task: the job has nothing left of its own (jobEnding: every task dropped ends Stopped).
        const after = jobOf(j.id)
        if (!after.plan.tasks.length && !after.setEnding) emit({ kind: 'ending.decided', at: f.now, jobId: j.id, text: `Stopped: its work carried on in J${into.no}`, data: { ending: { kind: 'stopped', at: f.now, by: 'evani', notes: [`its work carried on in J${into.no} (a handover found later)`] } } })
        continue
      }
      // Its helpers all ended and aged out of today's list (the 300-run cap): nothing will decide it again, so a
      // task left Working ends Done with notes, as a request whose history is gone does (THREADS-055).
      if (t.state === 'working' && t.agents.every((a) => a.endedAt && !runIds.has(a.id))) {
        const at = Math.max(...t.agents.map((a) => a.endedAt ?? 0))
        emit({ kind: 'ending.decided', at, jobId: j.id, taskId: t.id, text: "Done with notes: its helpers' history is no longer kept", data: { ending: { kind: 'done-with-notes', at, by: 'evani', notes: ["its helpers' history is no longer kept"] } } })
      }
    }
  }

  // ---- 2. Requests whose helpers' history is gone keep a job of their own (THREADS-055) ----
  for (const s of [...f.submissions].sort((a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0))) {
    const r = s.submittedRequest
    if (!r || r.submissionId !== s.id || r.projectId !== f.projectId || byKey.has(requestKey(s.id))) continue
    if (!s.workerIds?.length || s.workerIds.some((id) => runIds.has(id))) continue
    const jobId = ensureJob(requestKey(s.id), { at: s.sentAt ?? f.now, title: s.title ?? r.text, request: r, historyGone: true })
    if (s.state === 'finished' && !jobOf(jobId).setEnding) emit({ kind: 'ending.decided', at: s.sentAt ?? f.now, jobId, text: "Done with notes: its helpers' history is no longer kept", data: { ending: { kind: 'done-with-notes', at: s.sentAt ?? f.now, by: 'evani', notes: ["its helpers' history is no longer kept"] } } })
  }

  // ---- 3. Each chain's agents, plan, history and state ----
  // A task with several chains: every chain's agents and history are its own, but one lead chain (leadHead) decides
  // its plan, its state and its archive, so the chains don't overwrite each other on every pass.
  const headOfTask = new Map<string, AgentRun>()
  for (const g of chains) { const { taskId } = taskOfChain.get(g.id)!; headOfTask.set(taskId, leadHead(headOfTask.get(taskId), g.head)) }
  for (const g of chains) {
    const { jobId, taskId } = taskOfChain.get(g.id)!
    const head = g.head
    const lead = headOfTask.get(taskId) === head
    const by = (r: AgentRun): JobEvent['by'] => `helper:${r.worker || 'helper'}`
    g.segments.forEach((seg, i) => {
      const t = taskIn(jobId, taskId)
      const known = t.agents.find((a) => a.id === seg.id)
      if (!known) {
        const prev = i > 0 ? g.segments[i - 1] : undefined
        if (prev?.handedOver || (prev && seg.continues === prev.id)) emit({ kind: 'handed-over', at: prev.endedAt ?? seg.startedAt, jobId, taskId, text: `Handed over to a fresh ${seg.worker}${seg.continuesWhy || prev.handedOverWhy ? `: ${clip(seg.continuesWhy || prev.handedOverWhy, 140)}` : ''}`, data: { from: prev.id, to: seg.id } })
        if (prev?.account && seg.account && prev.account !== seg.account) emit({ kind: 'account.moved', at: seg.startedAt, jobId, taskId, text: `Moved to account ${clip(seg.account, 60)}`, data: { from: prev.account, to: seg.account } })
        const a = agentOf(seg)
        const waited = taskIn(jobId, taskId).state === 'waiting' ? taskIn(jobId, taskId).waitFor : undefined
        const started = `${seg.worker} started${a.model ? ` on ${clip(a.model, 60)}` : ''}${seg.account ? ` (account ${clip(seg.account, 40)})` : ''}`
        emit({ kind: 'agent.started', at: seg.startedAt, jobId, taskId, text: waited ? `${resumedWords(waited)}: ${started}` : started, data: { agent: a } })
      } else if (known.endedAt && !seg.endedAt && !seg.paused) {
        const waited = t.state === 'waiting' ? t.waitFor : undefined
        emit({ kind: 'agent.started', at: Math.max(seg.startedAt, known.endedAt), jobId, taskId, text: waited ? `${resumedWords(waited)}: ${seg.worker} carries on` : `${seg.worker} is working on it again`, data: { agent: { ...agentOf(seg), startedAt: known.startedAt } } })
      }
      const agent = taskIn(jobId, taskId).agents.find((a) => a.id === seg.id)
      if (seg.endedAt && agent && !agent.endedAt) {
        const end = agentEndOf(seg)
        if (end === 'report' && seg.summary) emit({ kind: 'report.arrived', at: seg.endedAt, by: by(seg), jobId, taskId, text: `Its report arrived: “${clip(seg.summary, 160)}”`, data: { agentId: seg.id, text: clip(seg.summary, 2000) } })
        if (seg.check && seg.check.state !== 'unchecked') {
          const words = `Its checks: ${seg.check.state === 'passed' ? 'passed after its last change' : seg.check.state === 'failing' ? 'still failing' : seg.check.state === 'none' ? 'nothing to check (no files changed)' : 'failed only in files it did not touch'}`
          emit({ kind: 'check.ran', at: seg.endedAt, jobId, taskId, text: words, data: { state: seg.check.state, failed: seg.check.failed } })
          cp(jobId, taskId, seg, 'check', seg.endedAt, words)
        }
        emit({ kind: 'agent.ended', at: seg.endedAt, jobId, taskId, text: `${seg.worker} ${END_WORDS[end]}`, data: { agentId: seg.id, end } })
        if (end === 'interrupted') emit({ kind: 'app.restarted', at: seg.endedAt, jobId, taskId, text: 'Evani.App closed while it was working, and started again' })
        cp(jobId, taskId, seg, end === 'handover' ? 'handover' : 'end', seg.endedAt, end === 'report' ? (seg.summary ?? '') : `${seg.worker} ${END_WORDS[end]}.`, !['interrupted', 'lost', 'crash', 'closed'].includes(end))
      }
    })

    // The task's own plan (its helpers' milestone bar): laid out, changed, steps done.
    const marks = lead ? milestoneMarks(head.plan) : undefined
    const t0 = taskIn(jobId, taskId)
    if (marks) {
      const before = t0.milestones
      const planAt = head.plan!.updatedAt ?? head.plan!.at ?? head.startedAt
      if (!before) {
        emit({ kind: 'plan.laid-out', at: head.plan!.at ?? planAt, by: by(head), jobId, taskId, text: `Laid out its plan: ${marks.length} step${marks.length === 1 ? '' : 's'}`, data: { milestones: marks } })
        cp(jobId, taskId, head, 'plan', head.plan!.at ?? planAt, `Plan: ${marks.map((m) => m.label).join('; ')}`)
      } else if (before.length !== marks.length || before.some((m, i) => m.label !== marks[i].label)) {
        emit({ kind: 'plan.changed', at: planAt, by: by(head), jobId, taskId, text: `Changed its plan: ${marks.length} step${marks.length === 1 ? '' : 's'}`, data: { milestones: marks } })
        cp(jobId, taskId, head, 'plan', planAt, `Plan: ${marks.map((m) => m.label).join('; ')}`)
      } else {
        const newlyDone = marks.map((m, i) => ({ m, i })).filter(({ m, i }) => (m.state === 'done' || m.state === 'skipped') && before[i].state !== m.state)
        for (const { m, i } of newlyDone) {
          if (m.state === 'done') {
            emit({ kind: 'milestone.done', at: planAt, by: by(head), jobId, taskId, text: `Step ${i + 1} of ${marks.length} done: “${m.label}”`, data: { index: i, label: m.label, milestones: marks } })
            cp(jobId, taskId, head, 'milestone', planAt, `Step ${i + 1} done: ${m.label}`)
          } else emit({ kind: 'plan.changed', at: planAt, by: by(head), jobId, taskId, text: `Skipped step ${i + 1}: “${m.label}”`, data: { milestones: marks } })
        }
        if (!newlyDone.length && before.some((m, i) => m.state !== marks[i].state) && marks.filter((m) => m.state === 'done').length < before.filter((m) => m.state === 'done').length) {
          emit({ kind: 'plan.changed', at: planAt, by: by(head), jobId, taskId, text: 'Its plan was opened up again', data: { milestones: marks } })
        }
      }
    }

    // History today's records keep on the runs, copied in once each (data.mark).
    const marksOf = () => taskIn(jobId, taskId).marks ?? {}
    const history: { at: number; kind: JobEvent['kind']; mark: string; text: string; by?: JobEvent['by'] }[] = []
    for (const s of g.segments) {
      for (const l of s.recovery?.log ?? []) history.push({ at: l.at, kind: 'check-in', mark: 'recovery', text: `${l.by === 'orchestrator' ? 'The orchestrator' : 'Evani.App'}: ${clip(l.text, 200)}`, by: l.by === 'orchestrator' ? 'orchestrator' : 'evani' })
      for (const k of s.checks ?? []) history.push({ at: k.at, kind: 'imported', mark: 'checks', text: `Progress check: ${clip(checkText(k), 200)}` })
      if (s.help) history.push({ at: s.help.at, kind: 'check-in', mark: 'help', text: `It asked ${s.help.to === 'user' ? 'you' : 'the orchestrator'} for help: ${clip(s.help.question, 200)}`, by: by(s) })
      for (const q of s.orchestratorRequests ?? []) {
        history.push({ at: q.at, kind: 'imported', mark: 'asks', text: `It asked the orchestrator: ${clip(q.message, 200)}`, by: by(s) })
        if (q.answeredAt) history.push({ at: q.answeredAt, kind: 'imported', mark: 'answers', text: `The orchestrator answered: ${clip(q.answer, 200)}`, by: 'orchestrator' })
      }
      for (const sub of s.qq?.subs ?? []) if (Number.isFinite(sub.at)) history.push({ at: sub.at, kind: 'review.round', mark: 'review', text: `Review ${sub.round ? `round ${sub.round}` : 'request'}: ${sub.verdict === 'pass' ? 'passed' : sub.verdict === 'fix_needed' ? 'fixes needed' : sub.verdict ?? 'asked'}`, by: by(s) })
      if (s.finishedElsewhere) history.push({ at: s.finishedElsewhere.at, kind: 'imported', mark: 'elsewhere', text: clip(s.finishedElsewhere.why, 200) })
    }
    for (const h of history.sort((a, b) => a.at - b.at)) {
      if (h.at <= (marksOf()[h.mark] ?? 0)) continue
      emit({ kind: h.kind, at: h.at, by: h.by ?? 'evani', jobId, taskId, text: h.text, data: { mark: { kind: h.mark, at: h.at } } })
    }
    if (!lead) continue

    // The state: today's label, read by the old-label map.
    const judged = f.judged.get(head.id)
    if (judged) {
      let target = legacyTarget(legacyFactsOf(head, judged, f, g.segments))
      // A run whose own wait record names threads that are still unfinished waits for them, also while today's
      // repair desk is "checking" it with the orchestrator (that check is the old ladder treating a wait as a
      // problem: design 2.8, fault 3 of the Stage 4 audit).
      if (target.state === 'working' && target.detail === 'orchestrator helping' && head.waitingFor && waits.targetsOf(head).length) target = { state: 'waiting', wait: { kind: 'task', taskId: 'unknown', title: 'other work' } }
      if (target.state === 'waiting' && target.wait.kind === 'task') {
        // The task it waits for, by id: the unfinished threads its own wait names (today's code counts the
        // wait only while the run is going; once it ends the same wait reads "blocked").
        const on = waits.targetsOf(head)
        const first = on[0]
        const place = first ? taskOfAgent.get(first.id) : undefined
        target = first
          ? { state: 'waiting', wait: { kind: 'task', taskId: place?.taskId ?? `run:${first.id}`, ...(place ? { jobId: place.jobId } : {}), title: waitTitle(first), ...(on.length > 1 ? { more: on.length - 1 } : {}) } }
          : { state: 'working', detail: head.endedAt ? 'picking back up' : undefined } // what it waited for has finished: it carries on
      }
      // A helper that ended with no report while its task goes on (a handover, a pick-up under way): Evani.App's to carry on.
      if (target.state === 'working' && !target.detail && head.endedAt && !head.paused) target = { state: 'working', detail: head.handedOver ? 'handing over' : 'picking back up' }
      // Stage 5 S6 (jobs.plans on): a step it still marked blocked went to the orchestrator as its own request: the
      // orchestrator is helping until it answers (design 6), never a block.
      if (f.plansOn && target.state === 'working' && !target.detail && !head.endedAt && openStepHelp(head)) target = { state: 'working', detail: 'orchestrator helping' }
      // Stage 5 S5: the ending Evani.App decided from its record (AgentRun.ending, shadow or on) is the task's ending,
      // never a label's guess (a recorded wait and your pause still come first).
      // A question card of its own opened after that ending (still open, not held) makes it wait for your answer: the
      // same rule S5 decides by (jobEndings.ts decideEnding "it waits for your answer"), applied at once rather than after
      // S5's next pass (the 9 Nov readiness review: 5555afa6 J307 read Done for 13 s beside its open card).
      const s5 = recordedEnding(head)
      const ownCard = !!s5 && s5.call !== 'stopped' && !head.archived && !!openCardFor(f.asks.filter(isCard) as AskRequest[], f.projectId, [head.id])
      if (s5 && !ownCard) {
        if (isEndingCall(s5.call)) target = s5.call === 'failed' ? { state: 'failed', what: s5.failed?.what ?? 'it failed', tried: s5.failed?.tried ?? [] } : s5.call === 'stopped' ? { state: 'stopped', by: s5.by === 'owner' ? 'owner' : 'orchestrator' } : { state: s5.call, notes: s5.notes }
        else target = { state: 'working', detail: workingDetail(s5.call) }
      }
      // Stage 5 S1: a wait recorded by the part that made it wait (AgentRun.wait, shadow or on) is the task's state, never
      // a label's guess; its helper's session ending while it waits leaves it waiting (design 2.5, DELIVERY-027).
      if (head.wait?.for && validWait(head.wait.for) && target.state !== 'stopped' && target.state !== 'paused') target = { state: 'waiting', wait: head.wait.for }
      if (f.pausedJobs?.has(head.id) && target.state !== 'paused' && !isEnded(target.state as Task['state'])) target = { state: 'paused' }
      // Its thread archived (by you, or a tidy with its reason): nothing runs for it and nothing picks it back up (the
      // resume engine holds an archived run for every reason; today's tab counts it for nothing), so it can't read
      // Working, Waiting or Paused and hold its job open for ever (the 2026-10-29 readiness review: 77 archived tasks
      // still "orchestrator helping" or "picking back up", their jobs Working). It ends Stopped with the archive's own
      // reason; its earlier ending stands. Restore takes this away: its next pass follows today's answer again.
      const archivedNow = archiveOf(head, judged, f.now)
      if (archivedNow && !isEnded(target.state as Task['state'])) target = archivedStop(archivedNow)
      moveTo(jobId, taskId, head, target)
    }
    // The thread's own archive, on its task (one thread, or a topic row, archived inside a bigger job), and its Restore.
    const t1 = taskIn(jobId, taskId)
    const archivedNow = archiveOf(head, judged, f.now)
    if (archivedNow && !t1.archived) emit({ kind: 'archived', at: archivedNow.at ?? f.now, by: archivedNow.byUser ? 'owner' : 'evani', jobId, taskId, text: archivedNow.byUser ? 'You archived its thread' : `Its thread was archived: ${clip(archivedNow.reason ?? 'tidied away', 160)}`, data: { byOwner: !!archivedNow.byUser, reason: archivedNow.reason ?? 'tidied away' } })
    else if (!archivedNow && t1.archived && judged) emit({ kind: 'restored', at: f.now, by: 'owner', jobId, taskId, text: 'Its thread was brought back from Archived' })
  }

  function moveTo(jobId: string, taskId: string, head: AgentRun, target: LegacyTarget): void {
    const t = taskIn(jobId, taskId)
    const at = Math.max(head.endedAt ?? 0, head.lastAt ?? 0, head.startedAt, t.waitSince ?? 0)
    const now = f.now
    switch (target.state) {
      case 'working': {
        const want = target.detail
        if (t.state === 'paused') emit({ kind: 'resumed', at: now, by: 'owner', jobId, taskId, text: 'Resumed' })
        const cur = taskIn(jobId, taskId)
        if (cur.state === 'waiting') { emit({ kind: 'wait.ended', at: now, jobId, taskId, text: resumedWords(cur.waitFor), data: { why: 'the wait ended', ...(want ? { detail: want } : {}) } }); if (!want) return }
        const c2 = taskIn(jobId, taskId)
        const have = c2.state === 'working' ? c2.detail : undefined
        if (c2.state === 'working' && ((want ?? '') === (have ?? '') || (!want && (!have || OWN_DETAILS.has(have))) || (want && have?.startsWith(want)))) return
        if (want === 'picking back up') emit({ kind: 'picking-back-up', at, jobId, taskId, text: 'Evani.App is picking it back up', data: { why: head.end?.reason ?? head.endedHow ?? 'its helper ended without its report', countsAsTry: false } })
        else if (want === 'orchestrator helping') emit({ kind: 'orchestrator.helping', at: now, by: 'orchestrator', jobId, taskId, text: 'The orchestrator is helping it', data: { why: clip(head.plan?.milestones.find((m) => m.state === 'blocked')?.why ?? head.stepHelp?.why ?? head.help?.question ?? '', 140), countsAsTry: false } })
        else if (want === 'fixing') emit({ kind: 'sent-back', at: now, by: 'owner', jobId, taskId, text: 'Sent back for changes' })
        else emit({ kind: 'carried-on', at: now, jobId, taskId, text: want ? `Working: ${want}` : 'Working on it', data: want ? { detail: want } : {} })
        return
      }
      case 'waiting': {
        const w = target.wait
        if (!validWait(w)) return
        if (t.state === 'waiting' && sameWait(t.waitFor, w)) return
        if (t.state === 'waiting') emit({ kind: 'wait.ended', at: now, jobId, taskId, text: 'It now waits for something else', data: { why: 'its wait changed' } })
        const since = w.kind === 'you' && w.cardId ? f.asks.find((a) => a.id === w.cardId)?.createdAt ?? at : at
        emit({ kind: 'wait.began', at: since, jobId, taskId, text: waitSentence(w), data: { waitFor: w, ...(w.kind === 'you' && w.cardId ? { cardId: w.cardId } : {}) } })
        cp(jobId, taskId, head, 'wait', since, waitSentence(w))
        return
      }
      case 'paused':
        if (t.state === 'paused') return
        if (isEnded(t.state)) emit({ kind: 'carried-on', at: now, jobId, taskId, text: 'Working on it again' })
        {
          // The orchestrator's own pause (thread_pause, ORCH-36) is never "Paused by you".
          const orch = f.orchestratorPaused?.get(head.id)
          if (orch !== undefined) {
            const said = `Paused by the orchestrator${orch ? `: ${clip(orch, 160)}` : ''}`
            emit({ kind: 'paused', at: now, by: 'orchestrator', jobId, taskId, text: `${said}; it picks up where it left off`, data: { by: 'orchestrator', ...(orch ? { reason: clip(orch, 160) } : {}) } })
            cp(jobId, taskId, head, 'pause', now, said)
            return
          }
        }
        emit({ kind: 'paused', at: now, by: 'owner', jobId, taskId, text: 'Paused by you; it picks up where it left off', data: { by: 'owner' } })
        cp(jobId, taskId, head, 'pause', now, 'Paused by you')
        return
      case 'queued':
        return
      case 'done':
      case 'done-with-notes':
      case 'failed':
      case 'stopped': {
        const ending = target.state === 'failed'
          ? { kind: 'failed' as const, at: head.end?.at ?? head.endedAt ?? at, by: 'evani' as const, notes: [], failed: { what: clip(target.what, 200), tried: target.tried } }
          : target.state === 'stopped'
            ? { kind: 'stopped' as const, at: head.end?.at ?? head.endedAt ?? at, by: target.by, notes: [clip(target.why || head.end?.reason || (target.by === 'owner' ? 'You stopped it.' : 'The orchestrator stopped it (a change of plan).'), 200)] }
            : { kind: target.state, at: head.endedAt ?? at, by: 'evani' as const, notes: target.notes }
        const was = t.ending
        if (was && was.kind === ending.kind && JSON.stringify(was.notes) === JSON.stringify(ending.notes)) return
        const words = ending.kind === 'done' ? 'Done' : ending.kind === 'done-with-notes' ? `Done with notes: ${ending.notes.map((n) => clip(n, 100)).join('; ')}` : ending.kind === 'failed' ? `Failed: ${ending.failed!.what}` : ending.by === 'owner' ? 'Stopped by you' : `Stopped: ${ending.notes[0]}`
        emit({ kind: was ? 'ending.corrected' : 'ending.decided', at: ending.at, by: ending.kind === 'stopped' ? ending.by : 'evani', jobId, taskId, text: words, data: { ending } })
        return
      }
    }
  }

  // ---- 4. Job-level facts: the orchestrator's turn, the request's own stages, the look, the archive ----
  for (const job of [...work.values()]) {
    const jobId = job.id
    const req = job.requests[0]
    const s = req ? subById.get(req.submissionId) : undefined
    if (s) {
      const turn = ['queued', 'running', 'replacing'].includes(s.state) && !s.replyFinished
      if (turn && !jobOf(jobId).orchestrator?.working) emit({ kind: 'request.read', at: f.now, by: 'orchestrator', jobId, text: 'The orchestrator is working on it' })
      else if (!turn && jobOf(jobId).orchestrator?.working) emit({ kind: 'request.replied', at: f.now, by: 'orchestrator', jobId, text: "The orchestrator's turn on it ended" })
      const st = s.stages
      const want: Job['plan']['stages'] = st ? {
        ...(st.research !== 'off' ? { research: st.research } : {}),
        ...(st.concept !== 'off' ? { concept: st.concept } : {}),
        ...(st.qq !== 'off' ? { review: st.qq === 'pending' ? 'due' : st.qq } : {})
      } : {}
      const have = jobOf(jobId).plan.stages
      if (JSON.stringify(sortKeys(have)) !== JSON.stringify(sortKeys(want))) emit({ kind: 'plan.changed', at: f.now, jobId, text: `Its stages: ${Object.entries(want).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`, data: { stages: { research: want.research, concept: want.concept, review: want.review } } })
      // A stage waiting for you (the research pick, the concept card) or a shared review that is due.
      const card = (stage: 'research' | 'concept') => f.asks.find((a) => a.state === 'pending' && isCard(a) && a.submittedRequest?.submissionId === s.id && (stage === 'concept' ? a.promptStage?.stage === 'concept' : a.source === 'research'))
      const stageWait: WaitFor | undefined = st?.research === 'pending' ? youStage('research', 'Pick the research direction', card('research'))
        : st?.concept === 'pending' ? youStage('concept', 'Approve the concept, or ask for changes', card('concept'))
        : st?.qq === 'pending' ? { kind: 'review', why: st.qqBlocked ? clip(st.qqBlocked, 200) : 'the shared review is due' }
        : undefined
      const cur = jobOf(jobId).stageWait
      if (stageWait && !sameWait(cur, stageWait)) {
        if (cur) emit({ kind: 'wait.ended', at: f.now, jobId, text: 'Its stage now waits for something else', data: { why: 'its wait changed' } })
        emit({ kind: 'wait.began', at: f.now, jobId, text: waitSentence(stageWait), data: { waitFor: stageWait, ...(stageWait.kind === 'you' && stageWait.cardId ? { cardId: stageWait.cardId } : {}) } })
      } else if (!stageWait && cur) emit({ kind: 'wait.ended', at: f.now, jobId, text: 'Its stage is settled', data: { why: 'the stage was settled' } })
    }
    // The look of a finished job, as today's reviews give it (Ready for review, Verified, Committed, Resolved).
    const j = jobOf(jobId)
    const heads = j.tasks.filter((t) => !t.dropped).map((t) => headOfTask.get(t.id)).filter((h): h is AgentRun => !!h)
    const delivered = heads.map((h) => f.judged.get(h.id)).filter((x): x is OldJudgement => !!x && x.label === 'delivered')
    if (isEnded(j.state) && j.state !== 'failed' && j.state !== 'stopped' && delivered.length) {
      const each = delivered.map((x) => looks[x.own] ?? 'to-check')
      const look: Look = each.every((l) => l === 'committed') ? 'committed' : each.every((l) => l === 'resolved') ? 'resolved' : each.every((l) => l !== 'to-check') ? 'verified' : 'to-check'
      if (j.look !== look) emit({ kind: 'look.changed', at: f.now, jobId, text: { 'to-check': 'Ready for you to check', verified: 'You checked it', committed: 'Its changes are committed', resolved: 'Resolved' }[look], data: { look } })
    }
    // Archived: every one of its rows is archived today (the owner's Archive, or an automatic tidy).
    // The request row's own archive counts too (a request whose helpers' history is gone has no heads to judge),
    // unless you edited the request after archiving it (promptGroups.ts: a new instruction of yours).
    const rowArchive = req ? archiveForRequest(f.archives, f.projectId, req.submissionId) : undefined
    const rowArchived = !!rowArchive && !(s && (s.revision ?? 0) > (rowArchive.revision ?? 0))
    const judgedHeads = heads.map((h) => f.judged.get(h.id)).filter((x): x is OldJudgement => !!x)
    const archived = rowArchived || (judgedHeads.length > 0 && judgedHeads.every((x) => x.status === 'archived'))
    // Your own archive (of the row, or of its tasks) is final (src/shared/ownerArchive.ts): only your Restore, which
    // clears both, brings the job back; nothing that starts, ends or is judged afterwards does.
    const ownerHolds = (rowArchived && !!rowArchive?.byUser) || heads.some((h) => !!h.archived?.byUser)
    if (archived && !j.archived) {
      const byOwner = ownerHolds
      const a = (rowArchived ? rowArchive : undefined) ?? heads.map((h) => h.archived).find(Boolean)
      emit({ kind: 'archived', at: a?.at ?? f.now, by: byOwner ? 'owner' : 'evani', jobId, text: byOwner ? 'You archived it' : `Archived: ${clip(a?.reason ?? 'tidied away', 160)}`, data: { byOwner, reason: a?.reason ?? 'tidied away' } })
    } else if (!archived && j.archived && (judgedHeads.length || (!heads.length && !!j.legacy?.historyGone)) && !(j.archived.byOwner && ownerHolds)) {
      // Brought back by a custom tab's wake (src/shared/tabHelper.ts tabWakeArchive) says so, never "you".
      const by = heads.map((h) => h.restoredBy).find(Boolean)
      emit({ kind: 'restored', at: f.now, by: by ? 'evani' : 'owner', jobId, text: by ? `Brought back from Archived ${clip(by, 200)}` : 'Brought back from Archived' })
    }
  }

  // ---- 5. Cards: each one reaches its job's timeline (opened, then answered) ----
  for (const a of [...f.asks].filter(isCard).sort((x, y) => x.createdAt - y.createdAt)) {
    const place = taskOfAgent.get(a.agentId)
    const jobId = place?.jobId ?? (a.submittedRequest ? byKey.get(requestKey(a.submittedRequest.submissionId)) : undefined)
    if (!jobId || !work.has(jobId)) continue
    const known = jobOf(jobId).cards?.[a.id]
    const asker: JobEvent['by'] = a.agentId === 'orchestrator' ? 'orchestrator' : ['ask', 'question', 'report'].includes(a.source ?? 'ask') && place ? `helper:${taskIn(place.jobId, place.taskId).worker || 'helper'}` : 'evani'
    if (!known) emit({ kind: 'imported', at: a.createdAt, by: asker, jobId, ...(place ? { taskId: place.taskId } : {}), text: `A card was raised: “${clip(a.question, 200)}”`, data: { cardId: a.id, source: a.source ?? 'ask' } })
    if (a.state !== 'pending' && jobOf(jobId).cards?.[a.id] !== 'answered') {
      const words = a.state === 'answered' ? `You answered: “${clip(a.answer, 200)}”` : a.state === 'dismissed' ? 'You dismissed the card' : `The card was settled: ${clip(a.resolvedWhy ?? 'nothing waits on it any more', 160)}`
      emit({ kind: 'owner.answered', at: a.answeredAt ?? a.updatedAt ?? a.createdAt, by: a.state === 'resolved' ? 'evani' : 'owner', jobId, ...(place ? { taskId: place.taskId } : {}), text: words, data: { cardId: a.id, state: a.state } })
    }
  }

  // Each job's entries in time order (design 3.4). A task's own entries are already in order (chainAt), and
  // tasks don't depend on each other, so a stable sort by time keeps every entry after what it needs; a new
  // job's opening entry stays first.
  return { events: inTimeOrder(events), checkpoints, jobsOpened: opened }
}

// Jobs in the order they first appear; within a job, its opening entry first, then by time (ties keep the order made).
export function inTimeOrder(events: readonly JobEvent[]): JobEvent[] {
  const groups = new Map<string, { e: JobEvent; i: number }[]>()
  events.forEach((e, i) => { const g = groups.get(e.jobId) ?? []; g.push({ e, i }); groups.set(e.jobId, g) })
  const rank = (x: { e: JobEvent }) => (x.e.kind === 'job.opened' ? 0 : 1)
  return [...groups.values()].flatMap((g) => g.sort((a, b) => rank(a) - rank(b) || a.e.at - b.e.at || a.i - b.i).map((x) => x.e))
}

// The timeline's line when a wait ends: what arrived, never a restart or a failure.
function resumedWords(w: WaitFor | undefined): string {
  switch (w?.kind) {
    case 'you': return w.about === 'decision' ? 'Resumed after your decision' : 'Resumed after your answer'
    case 'task': return `“${clip(w.title, 120)}” finished; it carries on`
    case 'usage': return 'Usage is back; it carries on'
    case 'update': return 'Evani.App started again; it carries on'
    case 'review': return 'The review is in; it carries on'
    default: return 'The wait is over; it carries on'
  }
}

function youStage(about: YouAbout, question: string, card: AskRequest | undefined): WaitFor {
  return card ? { kind: 'you', about, question: clip(card.question, 300), cardId: card.id } : { kind: 'you', about, question }
}
const sortKeys = (o: object): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)))
const waitSentence = (w: WaitFor): string => {
  switch (w.kind) {
    case 'you': return w.question ? `Waiting for you: ${clip(w.question, 200)}` : 'Waiting for you'
    case 'task': return `Waiting for “${clip(w.title, 120)}”${w.more ? ` and ${w.more} more` : ''} to finish`
    case 'review': return `Waiting for review: ${clip(w.why, 160)}`
    case 'usage': return 'Waiting for usage to come back'
    case 'update': return 'Waiting for the update'
    default: return 'Waiting'
  }
}

// ---- The importer's own check (design 3.4): nothing lost ----

export interface ImportBalance {
  ok: boolean
  runsIn: number
  agentsOut: number
  requestsIn: number
  jobsOut: number
  cardsIn: number
  cardEntriesOut: number
  missing: { runs: string[]; requests: string[]; cards: string[] }
}
export function importBalance(jobs: readonly Job[], f: Pick<BridgeFacts, 'projectId' | 'runs' | 'submissions' | 'asks'>): ImportBalance {
  const agents = new Map<string, string>()
  const keys = new Set<string>()
  for (const j of jobs) {
    for (const k of j.legacy?.keys ?? []) keys.add(k)
    for (const t of j.tasks) for (const a of t.agents) agents.set(a.id, j.id)
  }
  const missingRuns = f.runs.filter((r) => !agents.has(r.id)).map((r) => r.id)
  const runIds = new Set(f.runs.map((r) => r.id))
  const withWork = f.submissions.filter((s) => s.submittedRequest?.submissionId === s.id && s.submittedRequest.projectId === f.projectId && (s.workerIds?.length || f.runs.some((r) => r.submittedRequest?.submissionId === s.id)))
  // A request whose every run is filed in a chain of another request is carried there (its work isn't lost).
  const carried = (s: SentMessageView) => !f.runs.some((r) => r.submittedRequest?.submissionId === s.id) && (s.workerIds ?? []).some((id) => runIds.has(id))
  const missingRequests = withWork.filter((s) => !keys.has(requestKey(s.id)) && !carried(s)).map((s) => s.id)
  const cardJob = (a: AskRequest) => agents.get(a.agentId) ?? (a.submittedRequest && keys.has(requestKey(a.submittedRequest.submissionId)) ? jobs.find((j) => j.legacy?.keys.includes(requestKey(a.submittedRequest!.submissionId)))?.id : undefined)
  const linked = f.asks.filter((a) => isCard(a) && !!cardJob(a))
  const missingCards = linked.filter((a) => !jobs.find((j) => j.id === cardJob(a))?.cards?.[a.id]).map((a) => a.id)
  return {
    ok: !missingRuns.length && !missingRequests.length && !missingCards.length,
    runsIn: f.runs.length,
    agentsOut: f.runs.length - missingRuns.length,
    requestsIn: withWork.length,
    jobsOut: withWork.length - missingRequests.length,
    cardsIn: linked.length,
    cardEntriesOut: linked.length - missingCards.length,
    missing: { runs: missingRuns, requests: missingRequests, cards: missingCards }
  }
}

// For tests and tools: the chain groups the bridge files (the same as the Threads tab's).
export const chainsOf = (runs: readonly AgentRun[]): ThreadGroup<AgentRun>[] => groupThreads([...runs])
export { newTask }
