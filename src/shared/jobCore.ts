// The job core (docs/refactor/stage5-job-core.md, step S0): one saved record per job, its eight states,
// the waits tied to what ends them, and the ONE pure function that applies an event to a job (apply).
// Everything that changes a job is an event (a timeline entry); the record is the snapshot of its
// timeline, so replaying the timeline from the start rebuilds the record exactly (apply is deterministic:
// no clock, no randomness, no I/O). Also here: the job's state from its tasks (jobState, design 2.6), the
// one display record (jobView), today's labels mapped to the new states (Appendix B) and the skeleton of
// the one device-action table (design 8.1).
//
// Pure (no Electron, no fs): the store (src/main/jobStoreCore.ts) writes, the bridge (jobBridgeCore.ts)
// feeds it, the comparator (jobShadowCore.ts) reads it. In S0 nothing the owner sees reads it.
// Tests: tests/jobCore.test.mjs, tests/jobStore.test.mjs.

export const JOB_SCHEMA = 1

// ---- The eight states (design 2.3) ----

export type JobState = 'queued' | 'working' | 'waiting' | 'paused' | 'done' | 'done-with-notes' | 'failed' | 'stopped'
// A paused task's detail when the orchestrator paused it (thread_pause, ORCH-36), not the owner.
export const ORCHESTRATOR_PAUSE_DETAIL = 'paused by the orchestrator'
export const JOB_STATES: readonly JobState[] =['queued', 'working', 'waiting', 'paused', 'done', 'done-with-notes', 'failed', 'stopped']
export const ENDED_STATES: readonly JobState[] = ['done', 'done-with-notes', 'failed', 'stopped']
export const isEnded = (s: JobState): boolean => ENDED_STATES.includes(s)
export const STATE_WORDS: Record<JobState, string> = {
  queued: 'Queued',
  working: 'Working',
  waiting: 'Waiting for',
  paused: 'Paused',
  done: 'Done',
  'done-with-notes': 'Done with notes',
  failed: 'Failed',
  stopped: 'Stopped'
}
// Words that can never be a state, a label or a reason line (design 2.7). Checked by tests over every view.
export const NEVER_WORDS = ['blocked', 'pending action', 'needs help', 'stalled', 'stuck', 'healthy', 'stale', 'expired', 'superseded', 'interrupted', 'stopped before finishing', 'partly delivered', 'delivery unconfirmed', 'unfinished', 'tried ']

export type Actor = 'owner' | 'orchestrator' | `helper:${string}` | 'evani'
const ACTOR = /^(owner|orchestrator|evani|helper:.+)$/
export const isActor = (a: unknown): a is Actor => typeof a === 'string' && ACTOR.test(a)

// ---- Waiting for … (design 2.4): one named thing, and what ends it ----

// What a "Waiting for you" is about.
export type YouAbout = 'choice' | 'question' | 'decision' | 'permission' | 'folder-write' | 'publish' | 'key' | 'sign-in' | 'paid-model' | 'research' | 'concept' | 'ready' | 'restart' | 'outward' | 'access' | 'declined' | 'help'
export type WaitFor =
  | { kind: 'you'; about: YouAbout; question: string; cardId?: string }
  | { kind: 'task'; taskId: string; jobId?: string; title: string; more?: number }
  | { kind: 'review'; why: string; reviewId?: string }
  | { kind: 'usage'; account?: string; resetsAt?: number }
  | { kind: 'update'; why: 'update' | 'quit' }
  | { kind: 'device'; device: string }
  | { kind: 'internet' }
  | { kind: 'model'; name: string; why: string }
  // 'file': a shared file another task has reserved (Stage 5b C2: files_reserve with wait), `by` its holder's label
  // ("J9·T1"); 'main-folder': the main folder busy for an acceptance (C4).
  | { kind: 'slot'; what: 'motion' | 'collab-lease' | 'live-protection' | 'engine' | 'file' | 'main-folder'; name: string; by?: string }
  | { kind: 'service'; name: string }
export type WaitKind = WaitFor['kind']

// The resolver of each kind: what ends the wait by itself. A wait whose kind has none can't be recorded.
export const RESOLVER: Record<WaitKind, string> = {
  you: 'the card is answered on the PC or the phone, or an owner message settles it',
  task: 'that task or job reaches an ending',
  review: 'the review starts or its result arrives',
  usage: 'a usage reading shows room, or the reset time passes and a reading confirms it',
  update: 'Evani.App has started again',
  device: 'the device lease is granted',
  internet: 'the connection is back',
  model: 'the model answers, or credits are topped up',
  slot: 'the subsystem frees the slot',
  service: 'the service answers again'
}

const str = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
// A wait that names one known thing with what it needs to be resolved; anything else is refused.
export function validWait(w: unknown): w is WaitFor {
  const x = w as Record<string, unknown> | null
  if (!x || typeof x !== 'object' || !Object.hasOwn(RESOLVER, String(x.kind))) return false
  switch (x.kind as WaitKind) {
    case 'you': return str(x.about) && typeof x.question === 'string'
    case 'task': return str(x.taskId) && typeof x.title === 'string'
    case 'review': return typeof x.why === 'string'
    case 'usage': return true
    case 'update': return x.why === 'update' || x.why === 'quit'
    case 'device': return str(x.device)
    case 'internet': return true
    case 'model': return str(x.name)
    case 'slot': return str(x.what) && typeof x.name === 'string'
    case 'service': return str(x.name)
  }
  return false
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// "Waiting for …" in plain words (clocks such as a reset time are drawn by the reader from the view's timestamps).
export function waitWords(w: WaitFor): string {
  switch (w.kind) {
    case 'you': return w.question ? `Waiting for you · ${clip(w.question, 160)}` : 'Waiting for you'
    case 'task': return `Waiting for ${clip(w.title, 80) || 'another task'}${w.more ? ` and ${w.more} more` : ''}`
    case 'review': return 'Waiting for review'
    case 'usage': return w.account ? `Waiting for usage · ${clip(w.account, 40)}` : 'Waiting for usage'
    case 'update': return w.why === 'quit' ? 'Waiting for Evani.App to start again' : 'Waiting for the update'
    case 'device': return `Waiting for ${clip(w.device, 40)}`
    case 'internet': return 'Waiting for the internet'
    case 'model': return `Waiting for ${clip(w.name, 60)}`
    case 'slot':
      if (w.what === 'file') return w.by ? `Waiting for ${clip(w.by, 40)} to finish ${clip(w.name, 60)}` : `Waiting for ${clip(w.name, 60)} to be free`
      if (w.what === 'main-folder') return 'Waiting for the main folder'
      return `Waiting for a free ${w.what === 'motion' ? 'Motion render slot' : w.what === 'collab-lease' ? 'Collaborate lease' : w.what === 'live-protection' ? 'live-stream slot' : 'engine'}`
    case 'service': return `Waiting for ${clip(w.name, 60)}`
  }
}

// ---- The record (design Appendix A) ----

export type Next = Actor | 'usage' | 'internet' | 'device' | 'model' | 'slot' | 'service' | `job:${string}` | 'none'
export type Engine = 'claude' | 'claude-own' | 'codex' | 'local' | 'cloud' | 'app'
export type AgentEnd = 'report' | 'crash' | 'error' | 'usage' | 'lost' | 'closed' | 'stopped' | 'interrupted' | 'handover' | 'unknown'

export interface AgentRef {
  id: string
  engine: Engine
  worker: string
  session?: string
  codexThread?: string
  account?: string
  model?: string
  ticket?: string
  bound: 'ticket' | 'order' | 'app' | 'legacy' // legacy: copied in from today's run records (S0)
  startedAt: number
  endedAt?: number
  end?: AgentEnd
}

export interface Ending {
  kind: 'done' | 'done-with-notes' | 'failed' | 'stopped'
  at: number
  by: Actor
  notes: string[]
  failed?: { what: string; tried: string[] }
}

export interface MilestoneMark { label: string; state: string }
export type Look = 'to-check' | 'verified' | 'committed' | 'resolved'

export interface Task {
  id: string
  no: number
  title: string
  state: JobState
  reason: string // one plain line
  next: Next
  detail?: string // a Working detail: 'picking back up', 'orchestrator helping: …', 'fixing', 'being reviewed' …
  waitFor?: WaitFor
  waitSince?: number
  after?: string[]
  worker: string
  agents: AgentRef[]
  milestones?: MilestoneMark[]
  criteria: string[]
  report?: { at: number; agentId: string; text: string }
  ending?: Ending
  tries: { pickUps: number; orchestrator: number } // real failures only
  qqTaskId?: string
  dropped?: string // dropped from the plan, with the reason (it ends Stopped and no longer counts)
  legacy?: { root: string } // the thread chain it was copied in from (its first run's id)
  // The newest time of each kind of history copied in from today's run records (recovery log, progress
  // checks, support requests, review rounds …), so each item reaches the timeline once (data.mark).
  marks?: Record<string, number>
  // The owner (or an automatic tidy) archived this task's thread on its own (the Threads tab archives a row or a
  // thread, and a topic row can hold part of a job: THREADS-008, THREADS-011). Nothing runs for it; only Restore
  // brings it back. The job carries its own mark when the whole job is archived.
  archived?: { at: number; byOwner: boolean; reason: string }
}

export interface JobRequest { submissionId: string; at: number; words: string; workerModelJob?: string }

export interface Job {
  schema: 1
  id: string
  no: number
  projectId: string
  seq: number // the last timeline entry this record holds
  createdAt: number
  updatedAt: number
  requests: JobRequest[]
  title: string
  topic?: string
  state: JobState
  reason: string
  next: Next
  waitFor?: WaitFor
  // by: 'orchestrator' once the orchestrator laid out the plan itself (Stage 5 S6, job_plan); until then the plan is the
  // tasks its starts made.
  plan: { tasks: string[]; stages: { research?: string; concept?: string; review?: string }; updatedAt: number; by?: 'orchestrator' }
  tasks: Task[]
  stageWait?: WaitFor // a stage of the job itself waits (a concept or research card, a shared review)
  orchestrator?: { working: boolean; since: number } // the orchestrator's turn works on this job
  ending?: Ending // the job's ending (set by jobState when every task ended, or recorded for a job with no tasks)
  setEnding?: Ending // an ending recorded for the job itself (a job whose helpers' history is gone)
  look?: Look
  archived?: { at: number; byOwner: boolean; reason: string }
  stepId?: string
  checkIns: number
  legacy?: { keys: string[]; historyGone?: boolean }
  // Every card on its timeline (data.cardId), and whether it is still open: the importer's balance
  // (cards in = card entries out) reads it.
  cards?: Record<string, 'open' | 'answered'>
}

// ---- Events: the timeline (append-only; every entry carries what apply needs to rebuild) ----

export type EventKind =
  | 'job.opened' | 'request.added' | 'request.read' | 'request.replied' | 'request.revised'
  | 'plan.laid-out' | 'plan.changed' | 'task.queued' | 'agent.started' | 'agent.ended' | 'milestone.done'
  | 'wait.began' | 'wait.ended' | 'owner.answered' | 'owner.instruction' | 'paused' | 'resumed' | 'handed-over'
  | 'account.moved' | 'app.restarted' | 'check.ran' | 'review.round' | 'report.arrived' | 'sent-back'
  | 'picking-back-up' | 'orchestrator.helping' | 'carried-on' | 'check-in' | 'ending.decided' | 'ending.corrected'
  | 'archived' | 'restored' | 'look.changed' | 'imported'
  // Stage 5b (docs/refactor/stage5b-file-coordination.md 9): the shared file record's entries, timeline only (C1 adds
  // the kinds and their sentences, src/shared/fileDesk.ts filesEventText; C2 and C4 record them).
  | 'files.reserved' | 'files.released' | 'files.submitted' | 'files.accepted' | 'files.returned'
export const EVENT_KINDS: readonly EventKind[] = ['job.opened', 'request.added', 'request.read', 'request.replied', 'request.revised', 'plan.laid-out', 'plan.changed', 'task.queued', 'agent.started', 'agent.ended', 'milestone.done', 'wait.began', 'wait.ended', 'owner.answered', 'owner.instruction', 'paused', 'resumed', 'handed-over', 'account.moved', 'app.restarted', 'check.ran', 'review.round', 'report.arrived', 'sent-back', 'picking-back-up', 'orchestrator.helping', 'carried-on', 'check-in', 'ending.decided', 'ending.corrected', 'archived', 'restored', 'look.changed', 'imported', 'files.reserved', 'files.released', 'files.submitted', 'files.accepted', 'files.returned']

// What a caller hands the store (the store adds seq and checks it).
export interface JobEvent {
  kind: EventKind
  at: number
  by: Actor
  jobId: string
  taskId?: string
  text: string // one plain sentence
  data?: Record<string, any>
  imported?: true // copied in from today's records (design 3.4)
}
export interface TimelineEntry extends JobEvent { seq: number }

export interface Checkpoint {
  id: string
  jobId: string
  taskId: string
  at: number
  kind: 'milestone' | 'plan' | 'check' | 'wait' | 'pause' | 'handover' | 'update' | 'account' | 'end'
  safe: boolean
  milestones?: MilestoneMark[]
  lastDone?: string
  files: string[]
  outward: { what: string; receipt: string }[]
  notes: string
  conversation?: { engine: Engine; session?: string; codexThread?: string; model?: string; account?: string; agentId?: string }
  // Stage 5b C5: the task's own copy of the project, made by Evani.App (its folder, branch and newest commit), so a
  // picked-up task carries on in the same copy (design 6.2, FILES-044).
  copy?: { folder: string; branch: string; base?: string; head?: string }
}

// Why an event can't be recorded (null: it can). The store refuses what this refuses (design 3.2 step 1).
export function eventProblem(job: Job | undefined, e: JobEvent): string | null {
  if (!EVENT_KINDS.includes(e.kind)) return `unknown event kind "${String(e.kind)}"`
  if (!isActor(e.by)) return `unknown actor "${String(e.by)}"`
  if (!Number.isFinite(e.at)) return 'no time'
  if (!str(e.jobId)) return 'no job id'
  if (typeof e.text !== 'string' || !e.text.trim()) return 'no sentence'
  if (e.kind === 'job.opened') {
    if (job) return `job ${e.jobId} exists already`
    if (!Number.isInteger(e.data?.no) || e.data!.no < 1) return 'a new job needs its number'
    return null
  }
  if (!job) return `no job ${e.jobId}`
  if (e.kind === 'task.queued') {
    const t = e.data?.task
    if (!t || !str(t.id) || !Number.isInteger(t.no)) return 'a new task needs its id and number'
    if (job.tasks.some((x) => x.id === t.id)) return `task ${t.id} exists already`
    return null
  }
  if (e.taskId && !job.tasks.some((t) => t.id === e.taskId)) return `no task ${e.taskId} in job ${job.id}`
  if (e.kind === 'wait.began' && !validWait(e.data?.waitFor)) return 'a wait must name one known thing and what ends it'
  if (e.kind === 'agent.started' && (!e.taskId || !str(e.data?.agent?.id))) return 'an agent starts on a task, with its id'
  if ((e.kind === 'ending.decided' || e.kind === 'ending.corrected') && !['done', 'done-with-notes', 'failed', 'stopped'].includes(e.data?.ending?.kind)) return 'an ending must be Done, Done with notes, Failed or Stopped'
  return null
}

// ---- apply: the only place the rules of design 2.5 live ----

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export function newTask(t: { id: string; no: number; title: string; worker?: string; after?: string[]; root?: string; qqTaskId?: string; criteria?: string[] }): Task {
  return {
    id: t.id, no: t.no, title: clip(t.title, 200) || 'Task', state: 'queued', reason: '', next: 'orchestrator',
    worker: t.worker ?? '', agents: [], criteria: (Array.isArray(t.criteria) ? t.criteria : []).map((c) => clip(c, 300)).filter(Boolean).slice(0, 20), tries: { pickUps: 0, orchestrator: 0 },
    ...(t.after?.length ? { after: [...t.after] } : {}), ...(t.root ? { legacy: { root: t.root } } : {}), ...(t.qqTaskId ? { qqTaskId: t.qqTaskId } : {})
  }
}

function endTask(task: Task, ending: Ending): void {
  task.ending = clone(ending)
  task.state = ending.kind
  delete task.waitFor
  delete task.waitSince
  delete task.detail
}
function reopen(task: Task): void {
  delete task.ending
  delete task.dropped
}

export function apply(job: Job | undefined, e: TimelineEntry): Job {
  const d = e.data ?? {}
  if (e.kind === 'job.opened') {
    const j: Job = {
      schema: JOB_SCHEMA, id: e.jobId, no: d.no, projectId: String(d.projectId ?? ''), seq: e.seq, createdAt: d.createdAt ?? e.at, updatedAt: e.at,
      requests: d.request ? [clone(d.request)] : [], title: clip(d.title, 200) || 'Job', ...(d.topic ? { topic: String(d.topic) } : {}),
      state: 'queued', reason: '', next: 'orchestrator', plan: { tasks: [], stages: {}, updatedAt: e.at }, tasks: [], checkIns: 0,
      ...(d.legacy ? { legacy: clone(d.legacy) } : {}), ...(d.stepId ? { stepId: String(d.stepId) } : {})
    }
    return refresh(j)
  }
  if (!job) throw new Error(`no job ${e.jobId}`)
  const j = clone(job)
  j.seq = e.seq
  j.updatedAt = Math.max(j.updatedAt, e.at)
  const task = e.taskId ? j.tasks.find((t) => t.id === e.taskId) : undefined
  switch (e.kind) {
    case 'request.added':
      if (d.request && !j.requests.some((r) => r.submissionId === d.request.submissionId)) j.requests.push(clone(d.request))
      break
    case 'request.revised':
      if (d.request) j.requests = j.requests.map((r) => (r.submissionId === d.request.submissionId ? clone(d.request) : r))
      if (d.title) j.title = clip(d.title, 200)
      break
    case 'request.read':
      j.orchestrator = { working: true, since: e.at }
      break
    case 'request.replied':
      if (j.orchestrator) j.orchestrator = { working: false, since: e.at }
      break
    case 'task.queued': {
      const t = newTask(d.task)
      j.tasks.push(t)
      if (!j.plan.tasks.includes(t.id)) j.plan.tasks.push(t.id)
      j.plan.updatedAt = e.at
      break
    }
    case 'plan.laid-out':
    case 'plan.changed':
      if (task && Array.isArray(d.milestones)) task.milestones = d.milestones.map((m: MilestoneMark) => ({ label: clip(m.label, 120), state: String(m.state) }))
      if (Array.isArray(d.tasks)) j.plan.tasks = d.tasks.filter((id: string) => j.tasks.some((t) => t.id === id))
      if (d.stages) j.plan.stages = { ...j.plan.stages, ...d.stages }
      if (d.planBy === 'orchestrator') j.plan.by = 'orchestrator'
      // Stage 5 S6 (job_plan): a task's title, criteria or "after" links edited by a plan change.
      for (const ed of (Array.isArray(d.edits) ? d.edits : []) as { taskId: string; title?: string; criteria?: string[]; after?: string[] }[]) {
        const t = j.tasks.find((x) => x.id === ed.taskId)
        if (!t) continue
        if (typeof ed.title === 'string' && ed.title.trim()) t.title = clip(ed.title, 200)
        if (Array.isArray(ed.criteria)) t.criteria = ed.criteria.map((c) => clip(c, 300)).filter(Boolean).slice(0, 20)
        if (Array.isArray(ed.after)) { if (ed.after.length) t.after = ed.after.filter((id) => j.tasks.some((x) => x.id === id)); else delete t.after }
      }
      for (const drop of (Array.isArray(d.dropped) ? d.dropped : []) as { taskId: string; why: string }[]) {
        const t = j.tasks.find((x) => x.id === drop.taskId)
        if (!t) continue
        if (!isEnded(t.state)) endTask(t, { kind: 'stopped', at: e.at, by: e.by, notes: [`dropped: ${clip(drop.why, 200)}`] })
        t.dropped = clip(drop.why, 200) || 'dropped'
        j.plan.tasks = j.plan.tasks.filter((id) => id !== t.id)
      }
      j.plan.updatedAt = e.at
      break
    case 'milestone.done':
      if (task && Array.isArray(d.milestones)) task.milestones = d.milestones.map((m: MilestoneMark) => ({ label: clip(m.label, 120), state: String(m.state) }))
      break
    case 'agent.started':
      if (task) {
        const a: AgentRef = clone(d.agent)
        const same = task.agents.find((x) => x.id === a.id)
        if (same) { delete same.endedAt; delete same.end; Object.assign(same, a) } else task.agents.push(a)
        if (a.worker) task.worker = a.worker
        if (isEnded(task.state)) reopen(task)
        task.state = 'working'
        delete task.waitFor
        delete task.waitSince
        task.detail = d.detail ? String(d.detail) : undefined
        if (!task.detail) delete task.detail
        if (!j.plan.tasks.includes(task.id)) j.plan.tasks.push(task.id)
      }
      break
    case 'agent.ended':
      if (task) {
        const a = task.agents.find((x) => x.id === d.agentId)
        if (a) { a.endedAt = e.at; a.end = d.end ?? 'unknown' }
        // An agent ending is an event on its task, never a state of it: a waiting, paused or ended task stays as it is.
        if (task.state === 'working' && !task.agents.some((x) => !x.endedAt)) task.detail = d.end === 'report' ? 'deciding' : d.end === 'handover' ? 'handing over' : 'picking back up'
      }
      break
    case 'report.arrived':
      if (task) {
        task.report = { at: e.at, agentId: String(d.agentId ?? ''), text: clip(d.text, 2000) }
        if (task.state === 'working') task.detail = 'deciding'
      }
      break
    case 'ending.decided':
    case 'ending.corrected':
      if (task) endTask(task, d.ending)
      else j.setEnding = clone(d.ending)
      if (d.look) j.look = d.look
      break
    case 'wait.began':
      if (task) {
        if (isEnded(task.state)) reopen(task)
        task.waitFor = clone(d.waitFor)
        task.waitSince = e.at
        if (task.state !== 'paused') { task.state = 'waiting'; delete task.detail }
      } else j.stageWait = clone(d.waitFor)
      break
    case 'wait.ended':
      if (task) {
        const was = task.state
        delete task.waitFor
        delete task.waitSince
        if (was === 'waiting') { task.state = 'working'; task.detail = d.detail ? String(d.detail) : 'carrying on' }
      } else delete j.stageWait
      break
    case 'paused':
      if (task && !isEnded(task.state)) {
        task.state = 'paused'
        // The orchestrator's own pause (thread_pause, ORCH-36) says so on the task; the owner's needs no detail.
        if (d.by === 'orchestrator') task.detail = ORCHESTRATOR_PAUSE_DETAIL
        else delete task.detail
      }
      break
    case 'resumed':
      if (task && task.state === 'paused') {
        // Back to the wait that still holds, else Working from its checkpoint.
        task.state = task.waitFor ? 'waiting' : 'working'
        if (!task.waitFor) task.detail = 'picking up where it left off'
      }
      break
    case 'picking-back-up':
      if (task && task.state !== 'paused') {
        if (isEnded(task.state)) reopen(task)
        task.state = 'working'
        delete task.waitFor
        task.detail = 'picking back up'
        if (d.countsAsTry) task.tries.pickUps++
      }
      break
    case 'orchestrator.helping':
      if (task && task.state !== 'paused') {
        if (isEnded(task.state)) reopen(task)
        task.state = 'working'
        delete task.waitFor
        task.detail = d.why ? `orchestrator helping: ${clip(d.why, 140)}` : 'orchestrator helping'
        if (d.countsAsTry) task.tries.orchestrator++
      }
      break
    case 'sent-back':
      if (task) {
        if (isEnded(task.state)) reopen(task)
        task.state = 'working'
        delete task.waitFor
        task.detail = 'fixing'
      }
      break
    case 'check.ran':
      if (task && task.state === 'working' && d.state === 'running') task.detail = 'checks still running'
      break
    case 'review.round':
      if (task && task.state === 'working' && d.stage === 'reviewing') task.detail = 'being reviewed'
      break
    case 'handed-over':
      if (task && task.state === 'working') task.detail = 'handing over'
      break
    case 'check-in':
      j.checkIns++
      break
    case 'archived':
      // With a task: that task's thread alone (the job keeps its own mark); without: the whole job.
      if (task) task.archived = { at: e.at, byOwner: !!d.byOwner, reason: clip(d.reason, 200) }
      else j.archived = { at: e.at, byOwner: !!d.byOwner, reason: clip(d.reason, 200) }
      break
    case 'restored':
      if (task) delete task.archived
      else delete j.archived
      break
    case 'look.changed':
      if (d.look) j.look = d.look
      else delete j.look
      break
    case 'carried-on':
      if (task && task.state !== 'paused') {
        if (isEnded(task.state)) reopen(task)
        task.state = 'working'
        delete task.waitFor
        delete task.waitSince
        if (d.detail) task.detail = String(d.detail)
        else delete task.detail
      }
      break
    case 'owner.answered':
    case 'owner.instruction':
    case 'account.moved':
    case 'app.restarted':
    case 'imported':
    case 'files.reserved':
    case 'files.released':
    case 'files.submitted':
    case 'files.accepted':
    case 'files.returned':
      break // timeline only
  }
  // Bookkeeping any kind can carry: the card it is about, and the history item it copies in.
  if (typeof d.cardId === 'string' && d.cardId) (j.cards ??= {})[d.cardId] = e.kind === 'owner.answered' || d.cardState === 'answered' ? 'answered' : (j.cards?.[d.cardId] ?? 'open')
  if (task && d.mark && typeof d.mark.kind === 'string' && Number.isFinite(d.mark.at)) (task.marks ??= {})[d.mark.kind] = Math.max(task.marks?.[d.mark.kind] ?? 0, d.mark.at)
  return refresh(j)
}

// Replays a whole timeline (oldest first) into a record: what a crash-safe load does.
export function replay(entries: readonly TimelineEntry[]): Job | undefined {
  let j: Job | undefined
  for (const e of entries) j = apply(j, e)
  return j
}

// ---- A task's reason line and who moves it next ----

function stepOf(m: MilestoneMark[] | undefined): string | null {
  if (!m?.length) return null
  const done = m.filter((x) => x.state === 'done' || x.state === 'skipped').length
  return `step ${Math.min(done + 1, m.length)} of ${m.length}`
}

export function taskReason(t: Task): string {
  switch (t.state) {
    case 'queued': return 'Queued · the orchestrator starts it next'
    case 'working': {
      const detail = t.detail ?? stepOf(t.milestones)
      return detail ? `Working · ${detail}` : 'Working'
    }
    case 'waiting': return t.waitFor ? waitWords(t.waitFor) : 'Waiting'
    case 'paused': {
      const step = stepOf(t.milestones)
      const who = t.detail === ORCHESTRATOR_PAUSE_DETAIL ? 'Paused by the orchestrator' : 'Paused by you'
      return step ? `${who} · picks up from ${step}` : who
    }
    case 'done': return 'Done'
    case 'done-with-notes': return `Done · ${t.ending?.notes.length ?? 0} note${t.ending?.notes.length === 1 ? '' : 's'}`
    case 'failed': return t.ending?.failed?.what ? `Failed · ${clip(t.ending.failed.what, 160)}` : 'Failed'
    case 'stopped': return t.dropped ? `Stopped · dropped: ${clip(t.dropped, 140)}` : t.ending?.by === 'owner' ? 'Stopped by you' : `Stopped · ${clip(t.ending?.notes[0] ?? 'the orchestrator stopped it (a change of plan)', 140)}`
  }
}

function waitNext(w: WaitFor): Next {
  switch (w.kind) {
    case 'you': return 'owner'
    case 'task': return `job:${w.jobId ?? w.taskId}`
    case 'usage': return 'usage'
    case 'internet': return 'internet'
    case 'device': return 'device'
    case 'model': return 'model'
    case 'slot': return 'slot'
    case 'service': return 'service'
    case 'review':
    case 'update': return 'evani'
  }
}

export function taskNext(t: Task): Next {
  switch (t.state) {
    case 'queued': return 'orchestrator'
    case 'working':
      if (t.detail?.startsWith('orchestrator helping')) return 'orchestrator'
      if (t.detail === 'picking back up' || t.detail === 'deciding' || t.detail === 'being reviewed') return 'evani'
      return `helper:${t.worker || 'helper'}`
    case 'waiting': return t.waitFor ? waitNext(t.waitFor) : 'evani'
    case 'paused': return 'owner'
    default: return 'none'
  }
}

// ---- The job's state from its tasks (design 2.6) ----

const liveTasks = (j: Job): Task[] => j.tasks.filter((t) => j.plan.tasks.includes(t.id))
const byPlan = (j: Job, list: Task[]): Task[] => [...list].sort((a, b) => j.plan.tasks.indexOf(a.id) - j.plan.tasks.indexOf(b.id))

export function jobEnding(tasks: readonly Task[], at: number): Ending | undefined {
  if (!tasks.length || tasks.some((t) => !isEnded(t.state))) return undefined
  const counted = tasks.filter((t) => !t.dropped)
  const notes = counted.flatMap((t) => t.ending?.notes ?? [])
  const failed = counted.find((t) => t.state === 'failed')
  if (!counted.length || counted.every((t) => t.state === 'stopped')) return { kind: 'stopped', at, by: counted[0]?.ending?.by ?? 'orchestrator', notes }
  if (failed) return { kind: 'failed', at, by: 'evani', notes, ...(failed.ending?.failed ? { failed: clone(failed.ending.failed) } : {}) }
  if (counted.some((t) => t.state === 'done-with-notes') || counted.some((t) => t.state === 'stopped')) return { kind: 'done-with-notes', at, by: 'evani', notes: notes.length ? notes : counted.filter((t) => t.state === 'stopped').map((t) => `${t.title}: stopped`) }
  return { kind: 'done', at, by: 'evani', notes: [] }
}

function refresh(j: Job): Job {
  for (const t of j.tasks) {
    t.reason = taskReason(t)
    t.next = taskNext(t)
  }
  const live = liveTasks(j)
  const lastAt = Math.max(j.createdAt, ...j.tasks.map((t) => t.ending?.at ?? 0))
  // Rule 1: every task of the current plan ended and the job's stages settled → the job's ending. The job's
  // own stages (research pick, concept, shared review) count: one still due holds the ending. A job with
  // no task yet has no ending unless one was recorded for it (setEnding: its helpers' history is gone).
  const st = j.plan.stages
  const reviewing = st.review === 'reviewing'
  const settled = !j.stageWait && st.research !== 'pending' && st.concept !== 'pending' && st.review !== 'due' && !reviewing
  const ending = settled ? (live.length ? jobEnding(live, lastAt) : j.setEnding) : undefined
  delete j.waitFor
  if (ending) {
    j.ending = ending
    j.state = ending.kind
  } else {
    delete j.ending
    const waitingYou = byPlan(j, live.filter((t) => t.state === 'waiting' && t.waitFor?.kind === 'you'))
    const working = live.filter((t) => t.state === 'working')
    const waiting = byPlan(j, live.filter((t) => t.state === 'waiting'))
    const open = live.filter((t) => !isEnded(t.state))
    if (j.stageWait?.kind === 'you' || waitingYou.length) { j.state = 'waiting'; j.waitFor = j.stageWait?.kind === 'you' ? j.stageWait : waitingYou[0].waitFor } // rule 2
    else if (working.length || j.orchestrator?.working || reviewing) j.state = 'working' // rule 3
    else if (j.stageWait || waiting.length) { j.state = 'waiting'; j.waitFor = j.stageWait ?? waiting[0].waitFor } // rule 4
    else if (open.length && open.every((t) => t.state === 'paused')) j.state = 'paused' // rule 5
    else j.state = 'queued' // rule 6
  }
  j.reason = jobReason(j)
  j.next = jobNext(j)
  return j
}

const reviewingJob = (j: Job): boolean => j.plan.stages.review === 'reviewing'

function jobReason(j: Job): string {
  const live = liveTasks(j)
  const lead = (s: JobState) => byPlan(j, live.filter((t) => t.state === s))[0]
  switch (j.state) {
    case 'waiting': {
      const youCount = live.filter((t) => t.state === 'waiting' && t.waitFor?.kind === 'you').length + (j.stageWait?.kind === 'you' ? 1 : 0)
      const base = j.waitFor ? waitWords(j.waitFor) : 'Waiting'
      return youCount > 1 && j.waitFor?.kind === 'you' ? `${base} (and ${youCount - 1} more)` : base
    }
    case 'working': {
      const t = lead('working')
      if (t) return t.reason
      return reviewingJob(j) ? 'Working · being reviewed' : 'Working · the orchestrator is on it'
    }
    case 'paused': return lead('paused')?.reason ?? 'Paused by you'
    case 'queued': return 'Queued · the orchestrator starts it next'
    case 'done': return 'Done'
    case 'done-with-notes': return `Done · ${j.ending?.notes.length ?? 0} note${j.ending?.notes.length === 1 ? '' : 's'}`
    case 'failed': return j.ending?.failed?.what ? `Failed · ${clip(j.ending.failed.what, 160)}` : 'Failed'
    case 'stopped': return j.ending?.by === 'owner' ? 'Stopped by you' : `Stopped · ${clip(j.ending?.notes[0] ?? 'the orchestrator stopped it (a change of plan)', 140)}`
  }
}

function jobNext(j: Job): Next {
  if (isEnded(j.state)) return 'none'
  if (j.state === 'waiting' && j.waitFor) return waitNext(j.waitFor)
  if (j.state === 'paused') return 'owner'
  if (j.state === 'queued') return 'orchestrator'
  const t = byPlan(j, liveTasks(j).filter((x) => x.state === 'working'))[0]
  return t ? t.next : 'orchestrator'
}

// ---- The one display record (design 3.3) ----

// The Threads tab's sections, from the job's state (design 2.6).
export type JobSection = 'waiting-for-you' | 'working' | 'waiting' | 'failed-stopped' | 'review' | 'verified' | 'committed' | 'resolved' | 'archived'
export const JOB_SECTIONS: readonly JobSection[] = ['waiting-for-you', 'working', 'waiting', 'failed-stopped', 'review', 'verified', 'committed', 'resolved', 'archived']
const LOOK_SECTION: Record<Look, JobSection> = { 'to-check': 'review', verified: 'verified', committed: 'committed', resolved: 'resolved' }

export function sectionOf(j: Pick<Job, 'state' | 'waitFor' | 'look' | 'archived'>): JobSection {
  if (j.archived) return 'archived'
  switch (j.state) {
    case 'waiting': return j.waitFor?.kind === 'you' ? 'waiting-for-you' : 'waiting'
    case 'working': return 'working'
    case 'queued':
    case 'paused': return 'waiting'
    case 'failed':
    case 'stopped': return 'failed-stopped'
    case 'done':
    case 'done-with-notes': return LOOK_SECTION[j.look ?? 'to-check']
  }
}

export interface TaskView {
  id: string
  no: string // "J12·T2"
  title: string
  state: JobState
  reason: string
  next: Next
  waitFor?: WaitFor
  waitSince?: number
  milestones?: MilestoneMark[]
  worker: string
  agents: number
  notes: string[]
  // Stage 5 S2: how each screen finds the task of a run it shows (its agents' ids, newest last; its thread chain's first run).
  agentIds: string[]
  root?: string
  detail?: string // a Working detail ('picking back up', 'orchestrator helping', 'fixing' …)
  archived?: Task['archived'] // this task's thread archived on its own (its job's mark is JobView.archived)
}
export interface JobView {
  jobId: string
  no: string // "J12"
  projectId: string
  title: string
  topic?: string
  state: JobState
  section: JobSection
  reason: string
  next: Next
  waitFor?: WaitFor
  progress: { ended: number; total: number; text: string }
  tasks: TaskView[]
  look?: Look
  archived?: Job['archived']
  actions: JobAction[] // for the PC (owner); other devices: actionsFor(view, device)
  createdAt: number
  updatedAt: number
  seq: number
  // Stage 5 S2: the requests it holds (their submission ids) and today's keys it was copied in from, so a
  // request row finds its job by id.
  requests: string[]
  keys: string[]
}

export const jobNo = (n: number): string => `J${n}`
export const taskNo = (job: number, task: number): string => `J${job}·T${task}`

export function jobView(j: Job): JobView {
  const live = liveTasks(j)
  const ended = live.filter((t) => isEnded(t.state)).length
  const view: JobView = {
    jobId: j.id, no: jobNo(j.no), projectId: j.projectId, title: j.title, ...(j.topic ? { topic: j.topic } : {}),
    state: j.state, section: sectionOf(j), reason: j.reason, next: j.next, ...(j.waitFor ? { waitFor: clone(j.waitFor) } : {}),
    progress: { ended, total: live.length, text: `${ended} of ${live.length} task${live.length === 1 ? '' : 's'}` },
    tasks: j.tasks.map((t) => ({
      id: t.id, no: taskNo(j.no, t.no), title: t.title, state: t.state, reason: t.reason, next: t.next,
      ...(t.waitFor ? { waitFor: clone(t.waitFor), waitSince: t.waitSince } : {}), ...(t.milestones ? { milestones: clone(t.milestones) } : {}),
      worker: t.worker, agents: t.agents.length, notes: [...(t.ending?.notes ?? [])],
      agentIds: t.agents.map((a) => a.id), ...(t.legacy?.root ? { root: t.legacy.root } : {}), ...(t.detail ? { detail: t.detail } : {}),
      ...(t.archived ? { archived: clone(t.archived) } : {})
    })),
    ...(j.look ? { look: j.look } : {}), ...(j.archived ? { archived: clone(j.archived) } : {}),
    actions: [], createdAt: j.createdAt, updatedAt: j.updatedAt, seq: j.seq,
    requests: j.requests.map((r) => r.submissionId), keys: [...(j.legacy?.keys ?? [])]
  }
  view.actions = actionsFor(view, 'pc')
  return view
}

// ---- The one device-action table (design 8.1): its skeleton. The PC decides; S7 sends it to the phone. ----

// 'check' and 'nudge' (Stage 5 S7): today's Check now on a row (a read: any paired phone) and its Nudge it / Restart it
// (phones allowed to send), the same as the PC's buttons (src/shared/runStatus.ts, threads.checkNow and threads.nudge).
export type JobAction = 'see' | 'answer' | 'one-tap' | 'ready-check' | 'type' | 'pause' | 'resume' | 'stop' | 'try-again' | 'switch' | 'archive' | 'restore' | 'mark' | 'retry-review' | 'compare' | 'check' | 'nudge'
export type Device = 'pc' | 'phone-full' | 'phone-view' | 'orchestrator' | 'helper'
type Offered = (v: Pick<JobView, 'state' | 'section' | 'look' | 'archived' | 'waitFor'>) => boolean
const live = (v: Pick<JobView, 'state'>) => !isEnded(v.state)
export const JOB_ACTIONS: readonly { action: JobAction; offered: Offered; who: Record<Device, boolean> }[] = [
  { action: 'see', offered: () => true, who: { pc: true, 'phone-full': true, 'phone-view': true, orchestrator: true, helper: true } },
  { action: 'answer', offered: (v) => v.waitFor?.kind === 'you', who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'one-tap', offered: (v) => v.waitFor?.kind === 'you', who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'ready-check', offered: (v) => isEnded(v.state) && v.look === 'to-check', who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'type', offered: (v) => !v.archived, who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: true, helper: true } },
  { action: 'pause', offered: live, who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'resume', offered: (v) => v.state === 'paused', who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'stop', offered: live, who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'try-again', offered: (v) => v.state === 'failed', who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'switch', offered: (v) => v.state === 'working', who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'archive', offered: (v) => !v.archived, who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'restore', offered: (v) => !!v.archived, who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: true, helper: false } },
  { action: 'mark', offered: (v) => isEnded(v.state), who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'retry-review', offered: (v) => v.state === 'done-with-notes', who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'compare', offered: (v) => isEnded(v.state), who: { pc: true, 'phone-full': false, 'phone-view': false, orchestrator: false, helper: false } },
  { action: 'check', offered: live, who: { pc: true, 'phone-full': true, 'phone-view': true, orchestrator: false, helper: false } },
  { action: 'nudge', offered: live, who: { pc: true, 'phone-full': true, 'phone-view': false, orchestrator: false, helper: false } }
]
export function actionsFor(v: Pick<JobView, 'state' | 'section' | 'look' | 'archived' | 'waitFor'>, device: Device): JobAction[] {
  return JOB_ACTIONS.filter((row) => row.who[device] && row.offered(v)).map((row) => row.action)
}

// ---- Today's labels → the new states (design Appendix B) ----

// The facts a label is read with. Every label childProgress can give (src/shared/promptGroups.ts) maps to
// exactly one state for a given set of facts; legacyTarget is total over them (THREADS-061's table test).
export interface LegacyFacts {
  label: string
  hasReport: boolean // a final report is saved
  cardOpen?: { id: string; question: string } // an open card for this task
  waitKind?: 'you' | 'task' | 'usage' | 'update' | 'review' // what a blocked or waiting reason names
  waitText?: string
  helpTo?: 'user' | 'orchestrator' // asked for help: to whom
  gaveUp?: boolean // today's recovery gave up (its tries are spent): the real-failure path
  failWhat?: string
  tried?: string[]
  stoppedBy?: 'owner' | 'orchestrator'
  qqStage?: string // its review loop's stage
  checksRunning?: boolean // checks still to come in (no failing check)
  notes?: string[] // open steps the report covers, unmet ticks …
}
export type LegacyTarget =
  | { state: 'working'; detail?: string }
  | { state: 'waiting'; wait: WaitFor }
  | { state: 'paused' }
  | { state: 'queued' }
  | { state: 'done' | 'done-with-notes'; notes: string[] }
  | { state: 'failed'; what: string; tried: string[] }
  | { state: 'stopped'; by: 'owner' | 'orchestrator' | 'evani'; why?: string }

// Every label today's childProgress can produce, with what it becomes (Appendix B, in words).
export const LEGACY_LABELS: Readonly<Record<string, string>> = {
  delivered: 'Done, or Done with notes',
  'waiting on you': 'Waiting for you (the card)',
  paused: 'Paused (by you)',
  cancelled: 'Stopped',
  'waiting for other work': 'Waiting for the other job or task',
  'orchestrator checking': 'Working · orchestrator helping',
  'being checked': 'Working · orchestrator helping',
  'asked for help': 'Waiting for you (to you, with a card), else Working · orchestrator helping',
  blocked: 'Waiting for you if it waits on a decision of yours; Waiting for … if its reason is a wait; otherwise Working · orchestrator helping',
  working: 'Working',
  'failed or interrupted': 'Working · picking back up (no report), Done or Done with notes (its report arrived); Failed only after the real-failure path',
  unfinished: 'Done with notes (a step left open that the report covers), or Working · picking back up when there is no report',
  'partly delivered': 'Done with notes (a criterion outside its brief)',
  'needs changes': 'Working · fixing',
  'review incomplete': 'Working · being reviewed, Waiting for review, or Done with notes: not reviewed yet',
  'delivery unconfirmed': 'Done with notes: not checked (report there); Working · checks still running; Working · picking back up (no report)',
  'queued for its tab': 'Waiting for its tab (nothing runs for it until its tab wakes it)',
  'waiting for its tab': 'Waiting for its tab (its name before OWN-09)',
  'its tab needs a look': 'Working · orchestrator helping (its tab’s round is open, but nothing has run for its column for a while; the orchestrator is checking)',
  'superseded by rN': 'Done with notes: superseded by a newer round',
  // A hand-over is a state (src/shared/carriedOn.ts): carried on by a later worker, or calm while it waits for one.
  'carried on': 'Done with notes: carried on by a later worker',
  'waiting to be carried on': 'Working · handing over (waiting for a fresh worker to carry it on)'
}

const youWait = (f: LegacyFacts, about: YouAbout, question: string): WaitFor =>
  f.cardOpen ? { kind: 'you', about, question: clip(f.cardOpen.question, 300), cardId: f.cardOpen.id } : { kind: 'you', about, question: clip(question, 300) }

export function legacyTarget(f: LegacyFacts): LegacyTarget {
  const notes = (f.notes ?? []).map((n) => clip(n, 200)).filter(Boolean)
  switch (f.label) {
    case 'delivered': return notes.length ? { state: 'done-with-notes', notes } : { state: 'done', notes: [] }
    case 'waiting on you': return { state: 'waiting', wait: youWait(f, f.cardOpen ? 'choice' : 'question', f.waitText || 'its report asks you something') }
    case 'paused': return { state: 'paused' }
    case 'cancelled': return { state: 'stopped', by: f.stoppedBy ?? 'owner' }
    case 'waiting for other work': return { state: 'waiting', wait: { kind: 'task', taskId: 'unknown', title: f.waitText || 'other work' } }
    case 'orchestrator checking':
    case 'being checked': return { state: 'working', detail: 'orchestrator helping' }
    case 'asked for help': return f.helpTo === 'user' || f.cardOpen ? { state: 'waiting', wait: youWait(f, 'help', f.waitText || 'it asked you for help') } : { state: 'working', detail: 'orchestrator helping' }
    case 'blocked':
      if (f.cardOpen || f.waitKind === 'you') return { state: 'waiting', wait: youWait(f, 'decision', f.waitText || 'a decision only you can make') }
      if (f.waitKind === 'usage') return { state: 'waiting', wait: { kind: 'usage' } }
      if (f.waitKind === 'update') return { state: 'waiting', wait: { kind: 'update', why: 'update' } }
      if (f.waitKind === 'task') return { state: 'waiting', wait: { kind: 'task', taskId: 'unknown', title: f.waitText || 'other work' } }
      if (f.waitKind === 'review') return { state: 'waiting', wait: { kind: 'review', why: f.waitText || 'a review is due' } }
      return { state: 'working', detail: 'orchestrator helping' }
    case 'working': return { state: 'working' }
    // Failed only after the real-failure path (5.4). A run cut off without its report is picked back up by the same
    // task from its checkpoint; one whose final report arrived is decided from the report at once (7.1).
    case 'failed or interrupted':
      if (f.gaveUp) return { state: 'failed', what: clip(f.failWhat || 'it stopped and could not be picked back up', 200), tried: f.tried ?? [] }
      if (f.hasReport) return notes.length ? { state: 'done-with-notes', notes } : { state: 'done', notes: [] }
      return { state: 'working', detail: 'picking back up' }
    case 'unfinished': return f.hasReport ? { state: 'done-with-notes', notes: notes.length ? notes : ['a step was left open that the report covers'] } : { state: 'working', detail: 'picking back up' }
    case 'partly delivered': return { state: 'done-with-notes', notes: notes.length ? notes : ['a criterion outside its brief'] }
    case 'needs changes': return { state: 'working', detail: 'fixing' }
    case 'review incomplete':
      if (f.qqStage === 'reviewing' || f.qqStage === 'rereview') return { state: 'working', detail: 'being reviewed' }
      if (f.qqStage === 'sent') return { state: 'waiting', wait: { kind: 'review', why: 'a review is due' } }
      if (f.qqStage === 'issues' || f.qqStage === 'fixing') return { state: 'working', detail: 'fixing' }
      return { state: 'done-with-notes', notes: ['not reviewed yet'] }
    case 'delivery unconfirmed':
      if (!f.hasReport) return { state: 'working', detail: 'picking back up' }
      if (f.checksRunning) return { state: 'working', detail: 'checks still running' }
      return { state: 'done-with-notes', notes: notes.length ? notes : ['not checked: no passing check was seen after its last change'] }
    // A custom tab's helper idle between rounds (tabHelper.ts TAB_WAIT_LABEL; "waiting for its tab" before OWN-09): nothing
    // runs for it until its tab wakes it, so it waits for its tab, never Working (the 2026-11-08 readiness review: ten
    // 5555afa6 jobs read Working · picking back up from the label this map didn't know).
    case 'queued for its tab':
    case 'waiting for its tab': return { state: 'waiting', wait: { kind: 'service', name: 'its tab' } }
    // Its column needs a look (tabHelper.ts TAB_STALL_LABEL): the orchestrator's thread check looks at the tab.
    case 'its tab needs a look': return { state: 'working', detail: 'orchestrator helping' }
    // A hand-over (src/shared/carriedOn.ts): carried on by a later worker, settled; or waiting, calm, for one.
    case 'carried on': return { state: 'done-with-notes', notes: notes.length ? notes : ['carried on by a later worker'] }
    case 'waiting to be carried on': return { state: 'working', detail: 'handing over' }
  }
  // An older pack round once a newer round's packer exists (workingTruth.ts supersededWords): settled as done.
  if (/^superseded by r\d+$/.test(f.label)) return { state: 'done-with-notes', notes: [f.label] }
  // A label this map doesn't know (a later change to childProgress): Working, so nothing reads as a stop.
  return { state: 'working' }
}
