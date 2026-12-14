// Stage 5 S4: the resume engine (docs/refactor/stage5-job-core.md 5.3), Electron-free. One function, resumeTask, run by
// Evani.App itself whenever a resume is due (a wait ended, Resume, Try again, an owner message, the orchestrator's
// job_resume, start-up, Restart & update, an agent lost, a wait that can no longer be answered):
//
//   1. the same agent, still there and waiting in a call: the message is delivered there;
//   2. else the same conversation, when it exists, its checkpoint is safe and its engine can continue it: Evani.App
//      continues it in a session of its own, with one short note (what changed, where to carry on);
//   3. else a new helper of the same type for the same task, in a session of its own, with the start packet built from
//      the job's own record (the request's words, the task, the plan with its finished steps, the checkpoint's notes and
//      files, the outward actions already done). The same task, job, row and timeline: never a "fresh worker" message
//      to the orchestrator, never refused because another job is active, never "taking over".
//
// The job and task are found by id in the job record (S0) and the start's own ids (S3), never by words: so a helper
// can never lack "a verified original task binding". One resume at a time per task. Pick-up tries for real failures
// stay with the resume runner (workerEndCore.ts: about 1, 5 and 15 minutes apart), which hands each try to this engine
// instead of messaging the orchestrator; the orchestrator once, then Failed.
//
// Behind jobs.resume: "shadow" decides what it would do and returns that without acting (src/main/jobResume.ts compares
// it with what today's path did); "on" acts. Tests: tests/jobResume.test.mjs.

import type { AgentRun } from '../shared/types'
import type { Checkpoint, Job, JobEvent, Task } from '../shared/jobCore'
import {
  checkpointLabel, isRealFailure, pickCheckpoint, pickingUpText, resumeBrief, resumeNote, resumedText, resumePath, WHY_TEXT,
  type OutwardAction, type PickedCheckpoint, type ResumePath, type ResumeWhy
} from '../shared/jobResume'

export type ResumeMode = 'off' | 'shadow' | 'on'

export const OWNER_ARCHIVED_HELD = 'The owner archived it, so it is never picked back up; only their Restore brings it back.'

export interface ResumeEngineDeps {
  mode(): ResumeMode
  now(): number
  // The job record (S0), null while it isn't running.
  jobs(projectId: string): readonly Job[] | null
  checkpoints(projectId: string, jobId: string): readonly Checkpoint[]
  record(projectId: string, e: JobEvent): boolean
  // A record pass now (a helper the record hasn't placed yet).
  placeNow?(projectId: string): Promise<void>
  runs(projectId: string): readonly AgentRun[]
  // Its agent's process is running (an own session, or a task the orchestrator's session reports).
  alive(projectId: string, runId: string): boolean
  // …and it waits inside a call (a card or question) that can still be answered.
  inCall(projectId: string, runId: string): boolean
  // Its saved conversation is on disk (Claude) or its thread is known (Codex); and where it is.
  conversation(projectId: string, run: AgentRun): { exists: boolean; transcript: string | null }
  // Its engine can continue a saved conversation in a session of its own.
  canContinue(run: AgentRun): boolean
  brief(projectId: string, run: AgentRun): string | null // its task's original brief (the first helper's first message)
  last(projectId: string, run: AgentRun): string | null // what its helper said last
  extra?(projectId: string, run: AgentRun): string | null // its review loop's open issues, for a new helper (QQ-104)
  outward(projectId: string, agentIds: ReadonlySet<string>, cps: readonly Checkpoint[]): OutwardAction[]
  // Why it may not be picked back up by itself now (stopped by you, archived, paused, a usage pause, Evani.App's own
  // pause); null: it may. `why` lets the owner's own Resume through a pause of theirs.
  held(projectId: string, run: AgentRun, why: ResumeWhy): string | null
  // An unconfirmed end after a restart or a lost process: confirmed by that evidence (WORKERS-105), so its saved
  // conversation may continue.
  confirmEnd?(projectId: string, run: AgentRun, why: ResumeWhy): void | Promise<void>
  deliverInCall?(projectId: string, runId: string, text: string): Promise<boolean>
  continueConversation(projectId: string, run: AgentRun, text: string): Promise<void>
  startNewAgent(projectId: string, run: AgentRun, brief: string, why: ResumeWhy): Promise<string | null>
  // A start refused because its account has no room now (a usage hold): it waits for usage, never a new helper elsewhere.
  isHoldError?(message: string): boolean
  log?(line: string): void
}

export interface ResumeOptions {
  answer?: string // the owner's answer, or the orchestrator's note
  forceNew?: boolean // a new helper for the same task (job_resume fresh, thread_restart fresh)
  byOwner?: boolean // the owner's own click (Try again, Resume)
  countsAsTry?: boolean // a real-failure pick-up the runner counts (only for REAL_FAILURES)
}

export interface ResumeDecision {
  projectId: string
  job: Pick<Job, 'id' | 'no'>
  task: Pick<Task, 'id' | 'no' | 'title'>
  run: AgentRun
  why: ResumeWhy
  path: ResumePath | 'working'
  picked: PickedCheckpoint
  text: string // what its path sends: the note (path 1, 2) or the start packet (path 3)
  note: string // the short note to a continued conversation or a call
  brief: string // the start packet for a new helper of the same task (the fallback of path 2 too)
}

export type ResumeOutcome =
  | { ok: true; acted: true; path: ResumePath; agentId: string; decision: ResumeDecision; timeline: string }
  | { ok: true; acted: false; path: 'working'; decision: ResumeDecision } // its helper is working: nothing to pick up
  | { ok: true; acted: false; shadow: true; decision: ResumeDecision } // shadow: what it would do
  | { ok: false; why: string; code: 'off' | 'not-in-record' | 'held' | 'busy' | 'failed' | 'no-route' | 'usage' }

const key = (projectId: string, taskId: string) => `${projectId}\u0000${taskId}`

// The job and task an agent belongs to, by id: the record's own placement (every agent ever bound to the task), else the
// ids its start carries (S3; recorded in shadow too).
export function locate(jobs: readonly Job[], run: Pick<AgentRun, 'id' | 'start'>): { job: Job; task: Task } | null {
  for (const job of jobs) for (const task of job.tasks) if (task.agents.some((a) => a.id === run.id)) return { job, task }
  const s = run.start
  if (s) {
    const job = jobs.find((j) => j.id === s.jobId)
    const task = job?.tasks.find((t) => t.id === s.taskId)
    if (job && task) return { job, task }
  }
  return null
}

// The task's newest helper that today's runs still hold (its worker, account and model start the next one).
export function headOf(task: Task, runs: readonly AgentRun[]): AgentRun | undefined {
  const byId = new Map(runs.map((r) => [r.id, r]))
  return [...task.agents].sort((a, b) => b.startedAt - a.startedAt).map((a) => byId.get(a.id)).find(Boolean)
}

export function createResumeEngine(d: ResumeEngineDeps) {
  const inFlight = new Map<string, Promise<ResumeOutcome>>()
  const log = (line: string) => d.log?.(line)

  async function find(projectId: string, runId: string): Promise<{ job: Job; task: Task; run: AgentRun } | null> {
    const look = () => {
      const jobs = d.jobs(projectId)
      const run = d.runs(projectId).find((r) => r.id === runId)
      if (!jobs || !run) return null
      const at = locate(jobs, run)
      if (!at) return null
      return { ...at, run: headOf(at.task, d.runs(projectId)) ?? run }
    }
    const first = look()
    if (first || !d.placeNow) return first
    try { await d.placeNow(projectId) } catch { /* the next pass places it */ }
    return look()
  }

  function decide(projectId: string, at: { job: Job; task: Task; run: AgentRun }, why: ResumeWhy, o: ResumeOptions): ResumeDecision {
    const { job, task, run } = at
    const cps = d.checkpoints(projectId, job.id)
    const picked = pickCheckpoint(cps, task.id)
    const alive = d.alive(projectId, run.id)
    const inCall = alive && d.inCall(projectId, run.id)
    const conv = d.conversation(projectId, run)
    const crossEngine = false // a switch to another engine is Stage 6's (WORKERS-037: path 3 with the checkpoint)
    const path = resumePath({ alive, inCall, conversation: conv.exists, safe: picked.from ? picked.from.safe && !picked.suspect : !picked.suspect, canContinue: d.canContinue(run), ...(o.forceNew ? { forceNew: true } : {}), crossEngine })
    const agentIds = new Set(task.agents.map((a) => a.id))
    const ctx = {
      job, task, why, picked, outward: d.outward(projectId, agentIds, cps),
      ...(o.answer ? { answer: o.answer } : {})
    }
    const note = resumeNote(ctx)
    const brief = path === 'working' || path === 'call' ? '' : resumeBrief({ ...ctx, brief: d.brief(projectId, run), last: d.last(projectId, run), files: run.files ?? [], transcript: conv.transcript, extra: d.extra?.(projectId, run) ?? null })
    return { projectId, job: { id: job.id, no: job.no }, task: { id: task.id, no: task.no, title: task.title }, run, why, path, picked, text: path === 'new-agent' ? brief : note, note, brief }
  }

  const ev = (projectId: string, dec: ResumeDecision, kind: JobEvent['kind'], text: string, data: Record<string, unknown> = {}): void => {
    try { d.record(projectId, { kind, at: d.now(), by: 'evani', jobId: dec.job.id, taskId: dec.task.id, text, data }) } catch (e) { log(`couldn't record ${kind}: ${(e as Error).message}`) }
  }

  async function act(dec: ResumeDecision, o: ResumeOptions): Promise<ResumeOutcome> {
    const { projectId, run } = dec
    const label = `J${dec.job.no}·T${dec.task.no} (${run.id})`
    ev(projectId, dec, 'picking-back-up', pickingUpText(dec.why), { why: dec.why, from: dec.picked.from?.id ?? null, path: dec.path, ...(o.countsAsTry && isRealFailure(dec.why) ? { countsAsTry: true } : {}) })
    if (['restart', 'update', 'quit', 'lost', 'dead-wait'].includes(dec.why)) {
      try { await d.confirmEnd?.(projectId, run, dec.why) } catch { /* the continuation's own check decides */ }
    }
    const usage = (e: unknown): ResumeOutcome | null => {
      const m = (e as Error)?.message ?? String(e)
      return d.isHoldError?.(m) ? { ok: false, why: m, code: 'usage' } : null
    }
    let path = dec.path as ResumePath
    let agentId = run.id
    let error = ''
    const done = (p: ResumePath, id: string): ResumeOutcome => {
      const timeline = resumedText(dec.why, dec.picked, p)
      ev(projectId, dec, 'carried-on', timeline, { why: dec.why, path: p, agentId: id, from: dec.picked.from?.id ?? null, detail: 'picked back up' })
      log(`${label}: ${timeline}`)
      return { ok: true, acted: true, path: p, agentId: id, decision: dec, timeline }
    }
    if (path === 'call') {
      try { if (d.deliverInCall && (await d.deliverInCall(projectId, run.id, dec.text))) return done('call', run.id) } catch (e) { error = (e as Error).message }
      path = 'conversation'
    }
    if (path === 'conversation') {
      try {
        await d.continueConversation(projectId, run, dec.text)
        return done('conversation', run.id)
      } catch (e) {
        const held = usage(e)
        if (held) { log(`${label}: waits for usage (${(held as { why: string }).why})`); return held }
        error = (e as Error).message
        log(`${label}: its conversation couldn't continue (${error}); a new helper for the same task carries it on`)
        path = 'new-agent'
      }
    }
    // Path 3: a new helper for the same task, with the start packet from the record (built at the decision; a call's
    // fallback builds it now).
    const job = findJob(projectId, dec.job.id)
    const task = findTask(projectId, dec.job.id, dec.task.id)
    const brief = dec.brief || (job && task ? resumeBrief({
      job, task, why: dec.why, picked: dec.picked, outward: d.outward(projectId, new Set(task.agents.map((a) => a.id)), d.checkpoints(projectId, job.id)),
      ...(o.answer ? { answer: o.answer } : {}), brief: d.brief(projectId, run), last: d.last(projectId, run), files: run.files ?? []
    }) : dec.text)
    try {
      const id = await d.startNewAgent(projectId, run, brief, dec.why)
      if (id) { agentId = id; return done('new-agent', agentId) }
      error ||= 'no new helper could start for this kind of helper'
      return { ok: false, why: error, code: 'no-route' }
    } catch (e) {
      const held = usage(e)
      if (held) return held
      error = (e as Error).message
      log(`${label}: couldn't pick it back up: ${error}`)
      return { ok: false, why: error, code: 'failed' }
    }
  }

  const findJob = (projectId: string, jobId: string) => d.jobs(projectId)?.find((j) => j.id === jobId)
  const findTask = (projectId: string, jobId: string, taskId: string) => findJob(projectId, jobId)?.tasks.find((t) => t.id === taskId)

  // Pick a task back up, from any of its helpers' ids. In shadow: what it would do, without acting.
  async function resumeTask(projectId: string, runId: string, why: ResumeWhy, o: ResumeOptions = {}): Promise<ResumeOutcome> {
    const mode = d.mode()
    if (mode === 'off') return { ok: false, why: 'jobs.resume is off', code: 'off' }
    const at = await find(projectId, runId)
    if (!at) return { ok: false, why: 'This helper is not in the job record yet, so there is nothing to pick up from.', code: 'not-in-record' }
    const k = key(projectId, at.task.id)
    const running = inFlight.get(k)
    if (running) return { ok: false, why: `J${at.job.no}·T${at.task.no} is being picked back up already.`, code: 'busy' }
    // A task the owner stopped, or a plan change dropped, is never picked up by itself (design 2.3: Stopped); a task
    // that ended Done is picked up again only on purpose: the owner, their message, or the orchestrator's job_resume.
    const onPurpose = !!o.byOwner || why === 'orchestrator' || why === 'owner' || why === 'try-again'
    // A job the owner archived stays archived: nothing picks it up, not even the orchestrator's job_resume, until the
    // owner's Restore (src/shared/ownerArchive.ts). Any other archived job is held too, unless the owner asks.
    if (at.job.archived?.byOwner) return { ok: false, why: OWNER_ARCHIVED_HELD, code: 'held' }
    if (at.job.archived && !o.byOwner) return { ok: false, why: 'It was archived: restore it first.', code: 'held' }
    if ((at.task.state === 'stopped' || at.task.dropped) && !o.byOwner) return { ok: false, why: 'It was stopped on purpose, so it is not picked up by itself.', code: 'held' }
    if ((at.task.state === 'done' || at.task.state === 'done-with-notes') && !onPurpose) return { ok: false, why: 'It is done, so there is nothing to pick up.', code: 'held' }
    // Every step of its plan is done (ticked off with evidence): nothing is re-run by itself, never a publish, payment or
    // card already recorded (the 2026-10-28 Sugarpeak Rally case); only on purpose (the owner, job_resume).
    const steps = at.run.plan?.milestones ?? at.task.milestones ?? []
    if (!onPurpose && steps.length && steps.every((m) => m.state === 'done' || m.state === 'skipped')) return { ok: false, why: 'Every step of its plan is done, so there is nothing to pick up.', code: 'held' }
    const held = d.held(projectId, at.run, why)
    if (held) return { ok: false, why: held, code: 'held' }
    const dec = decide(projectId, at, why, o)
    if (dec.path === 'working') return { ok: true, acted: false, path: 'working', decision: dec }
    if (mode === 'shadow') return { ok: true, acted: false, shadow: true, decision: dec }
    const p = act(dec, o).finally(() => inFlight.delete(k))
    inFlight.set(k, p)
    return p
  }

  // What resumeTask would do now, without acting, in any mode but off (the shadow comparison and tests).
  async function preview(projectId: string, runId: string, why: ResumeWhy, o: ResumeOptions = {}): Promise<ResumeDecision | null> {
    if (d.mode() === 'off') return null
    const at = await find(projectId, runId)
    return at ? decide(projectId, at, why, o) : null
  }

  // Is this helper's task known to the record (by its own id or its start's ids)? Then it is bound by id: its pick-up is
  // never held for "no verified original task binding", "another account" or "a different task is active".
  function knows(projectId: string, run: Pick<AgentRun, 'id' | 'start'>): boolean {
    const jobs = d.jobs(projectId)
    return !!jobs && !!locate(jobs, run)
  }

  return { resumeTask, preview, knows, busy: (projectId: string, taskId: string) => inFlight.has(key(projectId, taskId)), words: { WHY_TEXT, checkpointLabel } }
}

export type ResumeEngine = ReturnType<typeof createResumeEngine>
