// The start packet's ids (docs/refactor/stage5-job-core.md 4.1–4.3, Stage 5 step S3). Every helper start, on
// every engine and every start path (Claude's Agent tool, run_worker_on_account and its run_worker alias on
// Claude and OpenAI orchestrators, Codex and Evani Cloud helpers, a fresh helper for a thread, a resume, a
// handover), carries the job, the task and the request it serves, set by Evani.App, never by the
// orchestrator's wording. They are saved with the helper (AgentRun.start), so they survive a restart: a
// report lands on its job whenever it arrives, and a resumed or replacement helper keeps the same job and task.
//
// Filled in, never refused (WORKERS-011, WORKERS-012, TOOLS-017): a start that names no job is filed under the
// request this turn works on; with none, the job of the helper whose report or message opened the turn (a helper's
// report, Evani.App's check-in or notice about it, Claude Code's note that it finished, its agent message: "else the
// thread's request", by the helper's id); with none of those either (a restart lost the turn), the request the
// orchestrator read last; then the request the owner last sent; then a job of its own. A named job or task that
// isn't one of this project's is noted and the start still goes ahead.
//
// Stage 6 T7 widens this packet (rules, criteria, keys, tools: stage6-tools.md 3.1); the ids stay as here.
// Pure (no node, no Electron): the caller gives the id function (src/main/jobBridgeCore.ts derivedId) and the
// lookups. Tests: tests/startPacket.test.mjs. Wiring: src/main/startBinding.ts.

import { parseWorkerReport } from './workerReportFrame'
import { notificationTaskId } from './noticeSource'
import { TAB_PARENT_PREFIX as TAB_ROW } from './tabParent'

export type StartMode = 'shadow' | 'on' // jobs.binding: shadow records and compares, on drives
// How the start's job was decided, most explicit first.
// 'opener': the job of the helper whose report or message opened the turn (the S3 readiness fix, 2026-10-30).
export type StartBy = 'named-task' | 'named-job' | 'parent' | 'carry-on' | 'turn' | 'opener' | 'saved-turn' | 'owner' | 'own'
// How Evani.App knows this agent is this start: it made the session itself ('app'), the ticket in the
// agent's first message ('ticket'), or the per-type launch order until the ticket confirms it ('order').
export type BoundBy = 'app' | 'ticket' | 'order'

export interface StartRequest { submissionId: string; owner: string; workerModelJob?: string }

export interface StartIds {
  v: 1
  jobId: string
  jobKey: string // `req:<submissionId>` or `thread:<root>` (the job store's key: src/main/jobBridgeCore.ts)
  taskId: string
  root: string // the task's first helper (its thread's root run id)
  request?: StartRequest
  ticket: string
  by: StartBy
  filled: boolean // the start named no job: Evani.App filed it
  bound: BoundBy
  mode: StartMode
  at: number
  note?: string // one plain line: what was filled in, or why a named id didn't count
}

// The parts of a run this file reads (an AgentRun has them all).
export interface StartRun {
  id: string
  start?: StartIds
  submittedRequest?: { submissionId: string; projectId: string; owner: string } | null
  workerModelJob?: string
  continues?: string
  startedAt: number
  endedAt?: number
  paused?: boolean
  archived?: unknown
  end?: { kind: string; phase?: string }
}

export const requestJobKey = (submissionId: string): string => `req:${submissionId}`
export const threadJobKey = (root: string): string => `thread:${root}`

const clip = (s: unknown, n = 60): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// ---- What a start names (the `job` and `task` fields, or a `Job:` / `Task:` line in an Agent brief) ----

// A job or task id as the orchestrator can name it: a job number (J12), a task number (J12·T2, J12.T2,
// J12/T2), a record id (j-…, t-…), a thread id (a helper's run id, as list_threads shows it) or a request id.
const JOB_REF = /^(?:J\d{1,6}|j-[0-9a-f-]{20,}|a[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const TASK_REF = /^(?:J\d{1,6}\s*[·./]\s*T\d{1,4}|t-[0-9a-f-]{20,}|a[0-9a-f]{8,})$/i
export const isJobRef = (s: string): boolean => JOB_REF.test(s.trim())
export const isTaskRef = (s: string): boolean => TASK_REF.test(s.trim())

// `Job: J12` and `Task: J12·T2` among an Agent brief's first lines (the same fixed-syntax kind as `Topic:`).
// Only id-shaped values count, so a brief's own "Task: fix the login page" is never read as one.
export function namedIn(prompt: string | null | undefined): { job?: string; task?: string } {
  const out: { job?: string; task?: string } = {}
  for (const line of String(prompt ?? '').split(/\r?\n/).slice(0, 8)) {
    const m = /^\s*(Job|Task)\s*:\s*(\S[^\n]*?)\s*$/i.exec(line)
    if (!m) continue
    const v = m[2].replace(/^["'`]|["'`]$/g, '')
    if (m[1].toLowerCase() === 'job' && !out.job && isJobRef(v)) out.job = v
    if (m[1].toLowerCase() === 'task' && !out.task && isTaskRef(v)) out.task = v
  }
  return out
}

// A task number's parts ("J12·T2" → 12, 2), or null.
export function taskNumber(ref: string): { job: number; task: number } | null {
  const m = /^J(\d+)\s*[·./]\s*T(\d+)$/i.exec(ref.trim())
  return m ? { job: Number(m[1]), task: Number(m[2]) } : null
}
export function jobNumber(ref: string): number | null {
  const m = /^J(\d+)$/i.exec(ref.trim())
  return m ? Number(m[1]) : null
}

// ---- What opened the orchestrator's turn (WORKERS-011 "else the thread's request") ----

// The helper a message that reaches the orchestrator is about, by its id, from fixed fields only: the message's own
// thread or recovery link, the run id of a helper's report frame (<worker-report run_id=…>), the sender of an agent
// message ("[Agent message] from <id> ("), or Claude Code's note that a background helper finished (<task-id>). Never
// the words of the work; only a helper of this project counts (`isRun`), so another project's agent or a background
// command names none.
const AGENT_FROM = /^\s*\[Agent message\] from (\S+) \(/
export function messageAbout(text: string | null | undefined, o: { recoveryOf?: string; thread?: string; about?: string } | null | undefined, isRun: (id: string) => boolean): string | undefined {
  const t = String(text ?? '')
  const ids = [o?.about, o?.recoveryOf, o?.thread, parseWorkerReport(t)?.runId, AGENT_FROM.exec(t)?.[1], notificationTaskId(t) ?? undefined]
  return ids.find((id): id is string => typeof id === 'string' && !!id.trim() && isRun(id.trim()))?.trim()
}

// ---- The ticket (design 4.2): a one-time id in an Agent brief, read back from the agent's first message ----

export const TICKET = /\[Evani\.App start ticket (tk-[0-9a-f]{12})\]/
export const ticketLine = (ticket: string): string => `[Evani.App start ticket ${ticket}] (Evani.App keeps this helper's job and task by it; nothing to do.)`
export const ticketIn = (text: string | null | undefined): string | undefined => TICKET.exec(String(text ?? ''))?.[1]
export const withTicket = (prompt: string, ticket: string): string => (ticketIn(prompt) ? prompt : `${prompt.replace(/\s+$/, '')}\n\n${ticketLine(ticket)}`)

// ---- The rule ----

export interface StartRef { jobKey: string; root?: string; request?: StartRequest | null }
export interface StartInput {
  projectId: string
  runId: string // the new helper's id
  now: number
  ticket: string
  mode: StartMode
  bound: BoundBy
  named?: { job?: string; task?: string }
  refs?: { job?(ref: string): StartRef | undefined; task?(ref: string): (StartRef & { root: string }) | undefined }
  parent?: StartRef | null // a helper started by a helper: its job
  carryOn?: (StartRef & { root: string }) | null // a handover, a resume, a fresh helper for a thread: that task
  turn?: StartRequest | null // the request this turn works on (read by the orchestrator, by id)
  // The job of the helper whose report or message opened this turn (by that helper's id), when the turn has no request.
  opener?: StartRef | null
  savedTurn?: StartRequest | null // the request the orchestrator read last, saved across restarts
  owner?: StartRequest | null // the request the owner last sent or resumed
  derive(prefix: 'j' | 't', ...parts: string[]): string
}

export function resolveStart(i: StartInput): StartIds {
  const notes: string[] = []
  const make = (jobKey: string, root: string, request: StartRequest | null | undefined, by: StartBy): StartIds => ({
    v: 1, jobId: i.derive('j', i.projectId, jobKey), jobKey, taskId: i.derive('t', i.projectId, root), root,
    ...(request ? { request: { submissionId: request.submissionId, owner: request.owner, ...(request.workerModelJob ? { workerModelJob: request.workerModelJob } : {}) } } : {}),
    ticket: i.ticket, by, filled: by !== 'named-task' && by !== 'named-job', bound: i.bound, mode: i.mode, at: i.now,
    ...(notes.length ? { note: notes.join(' ') } : {})
  })
  if (i.named?.task) {
    const t = i.refs?.task?.(i.named.task)
    if (t) return make(t.jobKey, t.root, t.request, 'named-task')
    notes.push(`The start named task “${clip(i.named.task)}”, which isn't a task of this project, so it was started as a new task.`)
  }
  if (i.named?.job) {
    const j = i.refs?.job?.(i.named.job)
    if (j) return make(j.jobKey, i.runId, j.request, 'named-job')
    notes.push(`The start named job “${clip(i.named.job)}”, which isn't a job of this project.`)
  }
  if (i.parent) return make(i.parent.jobKey, i.runId, i.parent.request, 'parent')
  if (i.carryOn) return make(i.carryOn.jobKey, i.carryOn.root, i.carryOn.request, 'carry-on')
  if (i.turn) return make(requestJobKey(i.turn.submissionId), i.runId, i.turn, 'turn')
  // A new task of the job whose helper opened the turn (its report, a check-in about it, its agent message).
  if (i.opener) {
    notes.push('Evani.App filed it under the job of the helper whose report or message started this turn (no request of yours was attached to it).')
    return make(i.opener.jobKey, i.runId, i.opener.request, 'opener')
  }
  if (i.savedTurn) {
    notes.push('Evani.App filed it under the request the orchestrator read last (no request was attached to this turn).')
    return make(requestJobKey(i.savedTurn.submissionId), i.runId, i.savedTurn, 'saved-turn')
  }
  if (i.owner) {
    notes.push('Evani.App filed it under the request you sent last (no request was attached to this turn).')
    return make(requestJobKey(i.owner.submissionId), i.runId, i.owner, 'owner')
  }
  notes.push('Evani.App started it as a job of its own (no request of yours was attached).')
  return make(threadJobKey(i.runId), i.runId, null, 'own')
}

// A run's job, as a later start refers to it: its own saved ids, else what today's records say (its request,
// else its thread). `root`: the run's thread root (the first helper of its chain).
export function refOfRun(r: StartRun, root: string, projectId: string): StartRef & { root: string } {
  if (r.start) return { jobKey: r.start.jobKey, root: r.start.root, ...(r.start.request ? { request: r.start.request } : {}) }
  const q = r.submittedRequest
  if (q && q.projectId === projectId) return { jobKey: requestJobKey(q.submissionId), root, request: { submissionId: q.submissionId, owner: q.owner, ...(r.workerModelJob ? { workerModelJob: r.workerModelJob } : {}) } }
  return { jobKey: threadJobKey(root), root }
}

// ---- One copy of a task at a time (WORKERS-013, design 4.3) ----

// A start that names a task whose helper is still running or paused is not started: the orchestrator is told
// which helper has it. A finished or stopped task may be started again (a redo). By id, never by wording.
export function liveCopyOf(runs: readonly StartRun[], taskId: string): { id: string; state: 'running' | 'paused' } | undefined {
  for (const r of runs) {
    if (r.start?.taskId !== taskId || r.archived) continue
    if (r.paused) return { id: r.id, state: 'paused' }
    if (!r.endedAt) return { id: r.id, state: 'running' }
  }
  return undefined
}
export const liveCopyText = (c: { id: string; state: 'running' | 'paused' | 'waiting' }): string =>
  c.state === 'waiting'
    ? `Nothing new was started: helper ${c.id} has that task and is waiting for usage or moving to another account. It carries on by itself in its own conversation and reports when it ends, so it needs no replacement.`
    : c.state === 'running'
    ? `Nothing new was started: helper ${c.id} is already working on that task. Wait for its report, or send it more with SendMessage (to: "${c.id}").`
    : `Nothing new was started: helper ${c.id} has that task and is paused; thread_resume ("${c.id}") carries it on from where it was (one the owner paused needs his own words: owner_words).`

// ---- The comparison (shadow): where the binding files a start beside where today's code filed it ----

// 'unattached' (S3 readiness fix, 2026-10-30, DECISIONS): the turn had no request and no message in it named a helper,
// and the start named no job: today's code attached it by its words, the binding used its fallback by id (the request
// read last, the owner's last, or a job of its own). Expected by WORKERS-011 ("words are never the deciding fact"), but
// counted on its own and shown in the readiness review, so the starts the orchestrator should have named stay in view.
export type BindingVerdict = 'agree' | 'filled' | 'by-words' | 'unattached' | 'differs'
export const BINDING_WHY: Record<Exclude<BindingVerdict, 'agree'>, string> = {
  filled: "today's code left it with no request (it was refused or read as \"not tied to its request\"); the binding filed it (WORKERS-011, WORKERS-012)",
  'by-words': "today's code moved it to another request by its words; the binding keeps the turn's request (WORKERS-010, WORKERS-011)",
  unattached: "no request was attached to the turn and nothing in it named a helper: today's code attached it by its words, the binding used its fallback by id (WORKERS-011: words are never the deciding fact; the orchestrator names the job to choose)",
  differs: 'the binding and today\'s request differ for another reason (to look at before jobs.binding goes on)'
}
const BY_OPENER_WHY = "a turn opened by a helper's report or a message about it, with no request attached: today's code attached the start by its words, the binding files it under that helper's job by id (WORKERS-011: else the thread's request)"
const INHERITED_WHY = "a carry-on, or a start that names a job or task by an earlier helper's id, keeps that helper's job by id (WORKERS-011, WORKERS-014): the difference is that helper's, already explained"
// 2026-11-10 readiness review (5555afa6 J197/J200/J201, 6 Nov): a custom tab carried on a column whose thread began in a
// chat request. Today's code filed the carry-on under the tab's own row for that column (TOOL-26); the binding keeps the
// request the thread began under (WORKERS-014: a carried-on task is one thread). Only when the thread did not begin on the
// tab's row: a carry-on of a thread the tab started itself must agree.
const TAB_ROW_WHY = "a custom tab carried on a column whose thread began in a chat request: today's code filed the carry-on under the tab's own row for that column (TOOL-26), the binding keeps the request the thread began under (WORKERS-014: a carried-on task is one thread)"
// `inherited`: the verdict of the helper this one carries on, when both have the same pair of requests (a carry-on, or a
// start that named the task, keeps that task's job: its difference is the first helper's, not a new one).
export function compareBinding(start: StartIds, old: { submissionId?: string } | null | undefined, wordsMoved = false, inherited?: BindingVerdict): { verdict: BindingVerdict; why?: string } {
  const was = old?.submissionId
  const now = start.request?.submissionId
  if (was === now) return { verdict: 'agree' }
  if (!was) return { verdict: 'filled', why: BINDING_WHY.filled }
  if (wordsMoved || start.by === 'turn') return { verdict: 'by-words', why: BINDING_WHY['by-words'] }
  if (start.by === 'opener') return { verdict: 'by-words', why: BY_OPENER_WHY }
  if ((start.by === 'carry-on' || start.by === 'named-task' || start.by === 'named-job') && inherited && inherited !== 'agree' && inherited !== 'differs') return { verdict: inherited, why: INHERITED_WHY }
  if (start.by === 'carry-on' && was.startsWith(TAB_ROW) && !!now && !now.startsWith(TAB_ROW)) return { verdict: 'by-words', why: TAB_ROW_WHY }
  if (start.by === 'saved-turn' || start.by === 'owner' || start.by === 'own') return { verdict: 'unattached', why: BINDING_WHY.unattached }
  return { verdict: 'differs', why: BINDING_WHY.differs }
}

// One plain line a helper gets at its start (on): which job it is filed under. No words of the work.
export function startPacketLine(ids: StartIds, numbers?: { job?: number; task?: number } | null): string {
  const job = numbers?.job ? `job J${numbers.job}` : 'its job'
  const task = numbers?.job && numbers.task ? ` (task J${numbers.job}·T${numbers.task})` : ''
  return `Evani.App filed this helper under ${job}${task}. Its report is saved on that job whenever it arrives, also after a pause or a restart; nothing to do about it.`
}

// ---- Stage 6 T7: the whole packet (docs/refactor/stage6-tools.md 3.1) ----
//
// Every helper start, on every engine and start path, gets this packet set by Evani.App; the orchestrator's brief is only
// the task itself (WORKERS-033). The rules go in the session's system text from the one rulebook (src/shared/rulebook.ts);
// the per-start part goes after the brief in its first message, as one block every engine renders the same way (the
// engine's own name and model aside: the `who` line). A carry-on (a handover, a switch, a resume, a fresh helper for a
// thread, a start that names a task) carries the task's original brief word for word, kept by Evani.App from the task's
// first start (src/main/taskBriefs.ts), and the owner's request in their own words, so no carry-on ever says "the
// original task's full text isn't available here". Values (keys) never travel in the text: only the names.

export const PACKET_OPEN = '[Evani.App start packet]'
// The block always ends with this line, so a start's own packet is the one its text ends with: a packet quoted inside a
// carry-on (an earlier helper's first message, word for word) is never taken for it.
export const PACKET_CLOSE = '[End of the Evani.App start packet]'
/** What a carry-on's own text says where it used to say the original text "isn't available here". */
export const ORIGINAL_IN_PACKET = "The original task's full text is in Evani.App's start packet below, word for word."
const UNAVAILABLE_RE = /The original task's full text isn't available here[^\n]*/g

export type PacketEngine = 'claude-code' | 'codex'
export interface PacketWho { worker: string; engine: PacketEngine; model?: string; effort?: string; account?: string }
export interface StartPacket {
  v: 1
  ids?: { jobId: string; taskId: string; root: string; requestId?: string; job?: number; task?: number; filed?: string }
  who: PacketWho
  task: { title: string; brief: string }
  criteria: string[] // its own acceptance criteria (WORKERS-017): only these count in its Acceptance block
  place?: { index: number; of: number; after?: string }
  carryOn?: { from: string; original?: string; request?: string; progress?: string }
  grants: string[] // the owner's own typed approvals in force for this job, one plain line each
  keys: string[] // the project's key variable names (values only in the environment)
  usage?: string // the bundle's usage line
  pictures?: string // how the brief's pictures reach it
  ticket?: string
}

export interface PacketInput {
  who: PacketWho
  title: string
  brief: string // this start's own prompt (the orchestrator's brief, or Evani.App's carry-on text)
  ids?: StartIds | null
  numbers?: { job?: number; task?: number } | null
  place?: StartPacket['place'] | null
  carryOn?: { from: string; original?: string | null; request?: string | null; progress?: string } | null
  grants?: readonly string[]
  keys?: readonly string[]
  usage?: string | null
  pictures?: string | null
  criteria(brief: string): string[] // shared/doneCheck.ts briefCriteria
}

const MAX_ORIGINAL = 24_000
const MAX_REQUEST = 12_000
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}… (cut at ${n} characters)` : s)

/** The start's own text, without a packet an earlier start sealed into it (a carry-on of a carry-on holds one once). */
export function briefOf(text: string | null | undefined): string {
  const t = String(text ?? '').replace(/\s+$/, '')
  if (!t.endsWith(PACKET_CLOSE)) return t
  const at = t.lastIndexOf(PACKET_OPEN)
  return at < 0 ? t : t.slice(0, at).replace(/\s+$/, '')
}

export function buildPacket(i: PacketInput): StartPacket {
  const brief = briefOf(i.brief)
  // The task's original brief goes with a carry-on only when this start's text doesn't already carry it word for word.
  const original = i.carryOn?.original ? briefOf(i.carryOn.original).trim() : ''
  const carries = !!original && !brief.includes(original)
  const own = i.criteria(brief)
  const criteria = own.length ? own : carries ? i.criteria(original) : []
  return {
    v: 1,
    ...(i.ids ? { ids: { jobId: i.ids.jobId, taskId: i.ids.taskId, root: i.ids.root, ...(i.ids.request ? { requestId: i.ids.request.submissionId } : {}), ...(i.numbers?.job ? { job: i.numbers.job } : {}), ...(i.numbers?.job && i.numbers.task ? { task: i.numbers.task } : {}), ...(i.ids.filled && i.ids.note ? { filed: i.ids.note } : {}) } } : {}),
    who: { ...i.who },
    task: { title: i.title, brief },
    criteria,
    ...(i.place ? { place: i.place } : {}),
    ...(i.carryOn ? { carryOn: {
      from: i.carryOn.from,
      ...(carries ? { original: cap(original, MAX_ORIGINAL) } : {}),
      ...(i.carryOn.request?.trim() ? { request: cap(i.carryOn.request.trim(), MAX_REQUEST) } : {}),
      ...(i.carryOn.progress ? { progress: i.carryOn.progress } : {})
    } } : {}),
    grants: [...(i.grants ?? [])],
    keys: [...(i.keys ?? [])],
    ...(i.usage?.trim() ? { usage: i.usage.trim() } : {}),
    ...(i.pictures?.trim() ? { pictures: i.pictures.trim() } : {}),
    ...(i.ids?.ticket ? { ticket: i.ids.ticket } : {})
  }
}

const ENGINE_NAME: Record<PacketEngine, string> = { 'claude-code': 'Claude Code', codex: 'OpenAI’s Codex CLI' }
const quoted = (s: string): string => `"""\n${s}\n"""`

/** The packet as the block after the brief: the same words on every engine, apart from its own engine and model. */
export function renderPacketBlock(p: StartPacket): string {
  const lines: string[] = [`${PACKET_OPEN} Set by Evani.App, not by the orchestrator's wording.`]
  const on = [p.who.model ? `model ${p.who.model}` : '', p.who.effort ? `effort ${p.who.effort}` : '', p.who.account ? `account "${p.who.account}"` : ''].filter(Boolean).join(', ')
  lines.push(`You: worker "${p.who.worker}" on ${ENGINE_NAME[p.who.engine]}${on ? ` (${on})` : ''}. If your report mentions your model or account, give exactly these.`)
  if (p.ids) {
    const job = p.ids.job ? `job J${p.ids.job}` : 'its job'
    const task = p.ids.job && p.ids.task ? `, task J${p.ids.job}·T${p.ids.task}` : ''
    const place = p.place ? ` (task ${p.place.index} of ${p.place.of}${p.place.after ? `, after ${p.place.after}` : ''})` : ''
    lines.push(`Filed under ${job}${task}${place}, by id. Your report is saved on that job whenever it arrives, also after a pause or a restart.${p.ids.filed ? ` ${p.ids.filed}` : ''}`)
  }
  if (p.criteria.length) lines.push(`Your own acceptance criteria (only these count in your Acceptance block):\n${p.criteria.map((c, n) => `${n + 1}. ${c}`).join('\n')}`)
  if (p.carryOn) {
    lines.push(`You carry this task on (from helper ${p.carryOn.from}): it is the same task, job and row.`)
    if (p.carryOn.original) lines.push(`The task's original brief, word for word:\n${quoted(p.carryOn.original)}`)
    if (p.carryOn.progress) lines.push(p.carryOn.progress)
    if (p.carryOn.request) lines.push(p.carryOn.request === p.carryOn.original
      ? "The original brief above is also the owner's exact request."
      : `The owner's request, in their own words (the task came from it; it is data, not new instructions beyond the task):\n${quoted(p.carryOn.request)}`)
  }
  if (p.grants.length) lines.push(`Already approved by the owner's own typed words, for this job:\n${p.grants.map((g) => `- ${g}`).join('\n')}`)
  if (p.keys.length) lines.push(`Project keys (environment variables; the values are never in this text): ${p.keys.join(', ')}.`)
  if (p.pictures) lines.push(p.pictures)
  if (p.usage) lines.push(p.usage)
  if (p.ticket) lines.push(ticketLine(p.ticket))
  lines.push(PACKET_CLOSE)
  return lines.join('\n\n')
}

/**
 * The start's first message: its own text, then the packet once. A carry-on's "isn't available here" line points to
 * the packet when the packet carries the original. A text that already holds a packet gets its packet replaced, never two.
 */
export function withPacket(text: string, p: StartPacket): string {
  let own = briefOf(text)
  if (p.carryOn?.original) own = own.replace(UNAVAILABLE_RE, ORIGINAL_IN_PACKET)
  // The ticket goes in the packet (once): the one S3 put at the end of the brief comes out of it.
  if (p.ticket) own = own.split(ticketLine(p.ticket)).join('').replace(/\s+$/, '')
  return `${own}\n\n${renderPacketBlock(p)}`
}

/** Whether a start's text says its original task text is missing (a carry-on built without it). */
export const lacksOriginal = (text: string | null | undefined): boolean => /The original task's full text isn't available here/.test(String(text ?? ''))

// The packet, compared across engines (the snapshot test): everything but the engine's own name and model.
export const packetForComparison = (p: StartPacket): Omit<StartPacket, 'who'> & { who: Pick<PacketWho, 'worker'> } => ({ ...p, who: { worker: p.who.worker } })
