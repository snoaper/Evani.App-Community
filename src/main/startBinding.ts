// Stage 5 S3 (docs/refactor/stage5-job-core.md 4.1–4.3) wired to the running app: every helper start gets its
// job, task and request by id (the rule: src/shared/startPacket.ts), saved with the helper (AgentRun.start).
//
// Behind Stage 2's switch jobs.binding (src/shared/featureFlags.ts):
//   off     today's binding only (the per-project pointer, the turn's in-memory inputs, word matching, and its
//           refusals); nothing here runs.
//   shadow  (the default until proven) the ids are worked out and saved beside today's request on every start
//           and compared (src/main/jobShadowCore.ts compareBindings): nothing changes for anyone.
//   on      the ids decide: a start is filed by them and never refused for its request; carry-ons keep their
//           task; recoveries go by the helper's own job (workerResume.ts), and the runs are never re-sorted.
//
// Today's word matching stays in the code as the old path until S8 retires it (design 10.3, 10.4).
// Every start path reaches activity.ts (SubagentStart, startOwnSessionRun), which calls bindRun; the Agent
// tool and run_worker_on_account (and its OpenAI run_worker alias) make a start context at the call.

import { createHash, randomBytes } from 'node:crypto'
import type { AgentRun, Project } from '../shared/types'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { jobNumber, namedIn, refOfRun, requestJobKey, resolveStart, startPacketLine, taskNumber, type BoundBy, type StartIds, type StartMode, type StartRef, type StartRequest } from '../shared/startPacket'
import { groupThreads } from '../shared/threadChain'
import { chainLatest } from '../shared/carriedOn'
import { promptKey } from '../shared/promptGroups'
import { archiveFor } from '../shared/archiveKey'
import { launchPadTokenOf } from '../shared/launchPad'
import { continuationOnly, greetingOnly } from '../shared/conversationIntent'
import { derivedId } from './jobBridgeCore'
import { switchMode } from './featureFlags'
import { findProject, getState, updateState } from './store'
import { bindStartBinding, completionInputIds, conversationalInput, fileMovedJob, onTurnRead, requestById, submittedRequestForJob, taskContinuation, turnOpened } from './completionRequestBridge'
import { readInEarlierTurn } from './completionRequestCore'
import { issueWorkerModelJob, userJobOf } from './workerModelJobs'
import { packetOn } from './startPacketMode'
// Stage 6 T8 (tools.oneStart on): the same as T7: one start tool's starts are filed by their ids (a start for work from another
// agent's message, or after a restart, binds to its job), and jobs.binding "off" turns T8 off too.
import { oneStartOn } from './oneStartMode'

export type BindingMode = 'off' | StartMode
let forced: BindingMode | null = null
// Tests only: the switch's mode without its files.
export function setBindingModeForTests(mode: BindingMode | null): void { forced = mode }
// Stage 6 T7 (tools.startPacket on): the packet is this one widened, so its ids decide: a start is filed by them and never
// refused for its request, as jobs.binding "on" does (the 2026-10-28 evidence: starts refused "no request is attached to
// this turn" after a restart or from another agent's message). jobs.binding "off" (the owner's override) turns T7 off too.
export function bindingMode(): BindingMode {
  if (forced) return forced
  let mode: BindingMode
  try { mode = switchMode('jobs.binding') } catch { return 'off' }
  return mode === 'shadow' && (packetOn() || oneStartOn()) ? 'on' : mode
}
export const bindingOn = (): boolean => bindingMode() === 'on'
bindStartBinding(() => bindingOn())

const live = (projectId: string): Project | undefined => getState().projects.find((p) => p.id === projectId)
const archived = (p: Project, r: SubmittedRequest): boolean => !!archiveFor(p.promptArchives, promptKey(r))

// ---- The turn's request, saved (CHAT-102) ----

// Whenever the orchestrator's turn reads requests, the one it works on is saved by id (Project.startTurn), so a
// start after a restart (when the in-memory binding is gone) still knows it.
onTurnRead((projectId) => {
  if (bindingMode() === 'off') return
  const p = live(projectId)
  if (!p) return
  const r = submittedRequestForJob(projectId, p.activeWorkerModelJob, true)
  if (!r || r.projectId !== projectId || p.startTurn?.submissionId === r.submissionId) return
  updateState(() => { findProject(projectId).startTurn = { submissionId: r.submissionId, owner: r.owner, at: Date.now() } })
})

// Where a start's request can come from when it names none, by id only (never by its words). `opener`: the helper whose
// report or message opened the turn (completionRequestBridge.ts turnOpened), whose job a start takes when the turn has
// no request (WORKERS-011: "else the thread's request"; the S3 readiness fix, 2026-10-30).
// `appOpened`: Evani.App's or another agent's message opened the turn (no request read or sent last is offered).
export interface RequestSources { turn?: SubmittedRequest; opener?: string; savedTurn?: SubmittedRequest; owner?: SubmittedRequest; earlierTurn: boolean; appOpened?: true }
export function requestSources(projectId: string): RequestSources {
  const p = live(projectId)
  if (!p) return { earlierTurn: false }
  const ids = completionInputIds(projectId)
  const opened = turnOpened(projectId)
  // The model read only an earlier turn's messages and nothing names a job now: Evani.App (or another agent)
  // started this turn. Its start is a job of its own unless it names one, or a helper's report or message opened the
  // turn: never the earlier request by default (2026-10-25: "sea far too slow on the phone" landed in the finished
  // "sails don't match the wind"). Not when the owner's own message opened it: what it read is this turn's, also a chat
  // message, which enters no task (2026-10-28: a start right after "I am already signed in in the Github Tab" was filed
  // as a job of its own).
  const earlierTurn = readInEarlierTurn(ids, p.activeWorkerModelJob, p.activeWorkerModelJob) && !opened.owner
  const usable = (r: SubmittedRequest | undefined | null): SubmittedRequest | undefined =>
    r && r.projectId === projectId && !archived(p, r) && !requestById(projectId, r.submissionId)?.suspended ? r : undefined
  // A message of Evani.App's or another agent's opened this turn (a tab notice, an app notice, an agent message, a thread
  // check), not the owner's: the inputs still read are the owner's earlier turn's, and the job still active is the one he
  // last worked in, so neither is this turn's request (2026-11-25, Evani.Dev: an engine helper started after an
  // Evani.commons notice was filed under the owner's "Workshop redesign" request and took its QQloop). Only what the
  // message itself carries counts, by id: Evani.App's own carry-on context (a hand-over, a resume, a usage move), the job
  // it names, or the helper it is about (the opener). Otherwise a job of its own; never the request read or sent last.
  if (opened.app && !opened.owner) {
    const own = usable(taskContinuation(projectId, p.activeWorkerModelJob)?.request)
      ?? (opened.job ? usable(submittedRequestForJob(projectId, opened.job)) : undefined)
    const opener = opened.helper
    return { ...(own ? { turn: own } : {}), ...(opener ? { opener } : {}), earlierTurn: false, appOpened: true }
  }
  // The turn's own request: the inputs it read and the job they carry, Evani.App's own carry-on context, or the
  // owner's card answer (completionRequestBridge.ts): no task words are passed, so nothing is matched by words.
  let turn = usable(submittedRequestForJob(projectId, p.activeWorkerModelJob, true))
  // The owner's message opened the turn and entered no task (a chat message): the request it read, by id (the newest
  // that isn't a question or chat, else the newest), as the lookup does when a task is active. Never a bare "carry on"
  // or a greeting (continueTask and the recovery skip those too): the fallback below then goes by the owner's request.
  if (!turn && opened.owner && ids?.length) {
    const read = usable(requestById(projectId, ids.findLast((id) => !conversationalInput(id)) ?? ids.at(-1))?.request)
    if (read && !greetingOnly(read.text) && !continuationOnly(read.text)) turn = read
  }
  const opener = opened.helper && !opened.owner ? opened.helper : undefined
  if (turn || earlierTurn) return { ...(turn ? { turn } : {}), ...(opener ? { opener } : {}), earlierTurn }
  const savedTurn = p.startTurn ? usable(requestById(projectId, p.startTurn.submissionId)?.request) : undefined
  const ownerJob = userJobOf(p)
  const owner = ownerJob ? usable(submittedRequestForJob(projectId, ownerJob)) : undefined
  return { ...(opener ? { opener } : {}), ...(savedTurn ? { savedTurn } : {}), ...(owner ? { owner } : {}), earlierTurn }
}

// ---- The start context, made at the start call ----

export interface StartContext {
  ticket: string
  mode: StartMode
  named: { job?: string; task?: string }
  sources: RequestSources
  // What the start is filed under before its agent exists (a carry-on is known only at its start): the request
  // and its token, for the launch's own checks (model permissions, pictures, the orchestrator's limits).
  request: SubmittedRequest | null
  token?: string
  qqTaskId?: string
  // Filed under the job or task the start named, by id: it decides the helper's request, token and review task in
  // shadow too (activity.ts), over the turn's pointer and the task's words (2026-11-10, the promo film).
  byName?: true
  // Evani.App's or another agent's message opened the turn (an app notice, a helper's report or request, an agent
  // message), not the owner's: the ids decide in shadow too (startDrives), so the start never takes the project's
  // pointers, which still name the owner's last request (11 Dec 2026: the tram-tracks request c0cd7fe9 collected the
  // Gemini reviews, the data folder guard re-reviews and the commons checks, all with its QQloop). Only what the message
  // itself carries counts, by id (requestSources): its carry-on, the job it names, the helper it is about; else a job of its own.
  appTurn?: true
  // An exact match on the current turn's submitted release brief decides filing even in shadow.
  // This is not permission to run a command. Launch Pad still checks its original one-run grant.
  releaseTurn?: true
  // The start named a job that can't be found here: run_worker refuses it (unresolvedJobRefusal), never files it elsewhere.
  unresolvedJob?: string
}

// The refusal for a start whose named job isn't one of this project's, or undefined.
export function unresolvedJobRefusal(ctx: StartContext | undefined): string | undefined {
  if (!ctx?.unresolvedJob) return undefined
  return `Not started: Evani.App can't find the job “${ctx.unresolvedJob.slice(0, 60)}” in this project (a J-number, a request id or the thread id of one of its helpers), so the helper wasn't filed anywhere else. Name a job as the Threads tab shows it, or leave job out to file it under this turn's request.`
}

// A custom tab's helper for one of its columns (src/shared/tabParent.ts, TOOL-26): filed under that column's own request
// by id. Nothing about the orchestrator's turn counts (its request, a helper that opened it, the one read last or the
// owner's last): the tab's Go isn't the orchestrator's turn. A carry-on still keeps its task (resolveStart's order).
export function tabStartContext(projectId: string, request: SubmittedRequest): StartContext | undefined {
  const mode = bindingMode()
  if (mode === 'off') return undefined
  return { ticket: ticketFor(projectId), mode, named: {}, sources: { turn: request, earlierTurn: false }, request }
}

export const ticketFor = (projectId: string, callId?: string): string =>
  `tk-${createHash('sha1').update(`${projectId}\u0000${callId || randomBytes(8).toString('hex')}`).digest('hex').slice(0, 12)}`

const cleanNamed = (n: { job?: unknown; task?: unknown } | undefined): { job?: string; task?: string } => ({
  ...(typeof n?.job === 'string' && n.job.trim() ? { job: n.job.trim() } : {}),
  ...(typeof n?.task === 'string' && n.task.trim() ? { task: n.task.trim() } : {})
})

// `callId`: the start call's tool_use_id (the Agent tool's ticket is the same in every hook that sees the call).
// `mint`: on, a start filed as a job of its own gets a token of its own (empty of choices), so its permissions,
// pick-ups and messages are bound to it like any job's; a look that starts nothing (a duplicate check) mints none.
export function startContext(projectId: string, o: { callId?: string; prompt?: string; named?: { job?: unknown; task?: unknown }; parent?: AgentRun }, runs: readonly AgentRun[], mint = true): StartContext | undefined {
  const mode = bindingMode()
  if (mode === 'off') return undefined
  const named = { ...namedIn(o.prompt), ...cleanNamed(o.named) }
  const sources = requestSources(projectId)
  const ctx: StartContext = { ticket: ticketFor(projectId, o.callId), mode, named, sources, request: null }
  // Filed as the start says before its agent exists (bindRun repeats it with the carry-on link known).
  const fake: AgentRun = { id: `pending-${ctx.ticket}`, worker: '', task: '', steps: 0, startedAt: Date.now() }
  const b = bindRun(projectId, fake, runs, { ctx, ...(o.parent ? { parent: o.parent } : {}), bound: 'app' })
  if (b) { ctx.request = b.request; if (b.token) ctx.token = b.token; if (b.qqTaskId) ctx.qqTaskId = b.qqTaskId }
  // Found by its id: filed there, also a job with no request of the owner's (a job of its own keeps its token). Before
  // 2026-11-28 such a job was refused as one that "can't be found", although it was.
  if (b && (b.ids.by === 'named-job' || b.ids.by === 'named-task') && (b.request || b.token)) ctx.byName = true
  else if (b && named.job && b.ids.by !== 'named-task' && b.ids.by !== 'named-job') ctx.unresolvedJob = named.job
  else if (b && !o.parent && appTurnOf(sources, b.ids.by)) ctx.appTurn = true
  else if (b?.ids.by === 'turn' && !o.parent && !named.task && !named.job && sources.turn && b.request?.submissionId === sources.turn.submissionId) {
    // Similar release titles can otherwise refile this worker under an earlier request.
    const token = launchPadTokenOf(o.prompt)
    if (token && token === launchPadTokenOf(sources.turn.text)) ctx.releaseTurn = true
  }
  if (mint && (mode === 'on' || ctx.appTurn) && b && !b.request && !b.token) ctx.token = issueWorkerModelJob(projectId, [])
  return ctx
}

// Whether the turn a start is made in wasn't opened by the owner: Evani.App's or another agent's message opened it
// (appOpened), it read only an earlier turn's messages (earlierTurn), or a helper's report or message decided its job.
export const appTurnOf = (s: RequestSources, by: StartIds['by']): boolean => !!s.appOpened || s.earlierTurn || by === 'opener'

// Whether a start's ids decide its request, its token and its QQ task, over the project's pointers (activeWorkerModelJob,
// activeQQTaskId): always "on"; in shadow, for a start that named its job or task (byName) or one made in a turn the
// owner didn't open (appTurn), or one carrying this turn's exact release token (releaseTurn).
export const startDrives = (s: StartContext | undefined): s is StartContext => !!s && (s.mode === 'on' || !!s.byName || !!s.appTurn || !!s.releaseTurn)

// The QQ task a start takes when its ids decide: the request's own (its saved QQ task id), never the pointer's, unless
// the start is filed under the very job the pointer names. Before 11 Dec 2026 a start with no token of its own fell
// back to the pointer's QQ task, so a helper of a request without QQ got the last ticked request's review.
export function startQQ(s: StartContext | undefined, activeJob: string | undefined, activeQQ: string | undefined): string | undefined {
  if (!startDrives(s)) return activeQQ
  return s.token && s.token === activeJob ? activeQQ : s.qqTaskId
}

// ---- Job and task numbers from the job store (jobShadow.ts registers them while the store runs) ----

export interface JobNumbers {
  jobByNo(projectId: string, no: number): { key: string; requestId?: string } | undefined
  taskByNo(projectId: string, job: number, task: number): { key: string; root: string; requestId?: string } | undefined
  byId(projectId: string, id: string): { key: string; root?: string; requestId?: string } | undefined
  numbersOf(projectId: string, jobId: string, taskId: string): { job?: number; task?: number } | undefined
  // Stage 6 T7: the task's place in its job's plan (task 2 of 3, after J12·T1), when the record has the task.
  placeOf?(projectId: string, jobId: string, taskId: string): { index: number; of: number; after?: string } | undefined
}
let numbers: JobNumbers | undefined
export function bindJobNumbers(value: JobNumbers | undefined): void { numbers = value }
// Stage 6 T7's start packet: a start's job and task numbers and its place in the plan, when the job store has them.
export function jobNumbersOf(projectId: string, jobId: string, taskId: string): { numbers?: { job?: number; task?: number }; place?: { index: number; of: number; after?: string } } {
  try {
    const n = numbers?.numbersOf(projectId, jobId, taskId)
    const place = numbers?.placeOf?.(projectId, jobId, taskId)
    return { ...(n ? { numbers: n } : {}), ...(place ? { place } : {}) }
  } catch {
    return {}
  }
}

// ---- The binding at the agent's start ----

export interface Bound { ids: StartIds; request: SubmittedRequest | null; token?: string; qqTaskId?: string }

// The ids of a starting (or resumed) agent: `run` carries its carry-on link (continues) when it has one.
export function bindRun(projectId: string, run: AgentRun, runs: readonly AgentRun[], o: { ctx?: StartContext; parent?: AgentRun; bound: BoundBy }): Bound | undefined {
  const mode = o.ctx?.mode ?? bindingMode()
  // A stale event can outlive a removed project. It has no job ledger to
  // update. Do not assign a token or replace its recorded permissions.
  if (mode === 'off' || !live(projectId)) return undefined
  const sources = o.ctx?.sources ?? requestSources(projectId)
  // An app-launched run can already carry its confirmed request. Preserve
  // that link even when there is no active chat turn (e.g. recovery). Never
  // take an id from a worker's text, another project, or a suspended record.
  const own = o.bound === 'app' && !o.ctx?.request && !sources.turn && !sources.opener &&
    run.submittedRequest?.projectId === projectId ? run.submittedRequest : null
  const explicit = own && !requestById(projectId, own.submissionId)?.suspended ? own : null
  const groups = groupThreads([...runs])
  const groupOf = (id: string) => groups.find((g) => g.segments.some((s) => s.id === id))
  const rootOf = (id: string): string => groupOf(id)?.segments[0]?.id ?? id
  const full = new Map<string, SubmittedRequest>()
  const req = (r: SubmittedRequest | null | undefined): StartRequest | undefined => {
    if (!r) return undefined
    full.set(r.submissionId, r)
    const token = requestById(projectId, r.submissionId)?.workerModelJob
    return { submissionId: r.submissionId, owner: r.owner, ...(token ? { workerModelJob: token } : {}) }
  }
  // The token each job's runs carry (a job with no request keeps its own token across carry-ons).
  const tokenOfKey = new Map<string, string>()
  const runRef = (r: AgentRun): StartRef & { root: string } => {
    if (r.submittedRequest && r.submittedRequest.projectId === projectId) full.set(r.submittedRequest.submissionId, r.submittedRequest)
    const ref = currentOwner(refOfRun(r, r.start?.root ?? rootOf(r.id), projectId))
    if (r.workerModelJob && !tokenOfKey.has(ref.jobKey)) tokenOfKey.set(ref.jobKey, r.workerModelJob)
    return ref
  }
  // Saved start ids keep the owner their request had then; an account move changes the request's owner (promptEngineer.ts
  // prepareClaudeAccountMove), so a request is taken by its id as it is saved now (2026-11-10, the promo film's `job`).
  function currentOwner<T extends StartRef>(ref: T): T {
    const rec = ref.request ? requestById(projectId, ref.request.submissionId) : undefined
    return rec && rec.request.owner !== ref.request!.owner ? { ...ref, request: { ...ref.request!, owner: rec.request.owner } } : ref
  }
  // A job named by one of its helpers' threads: the request that thread's row shows (its run's request, kept in step on
  // account moves), unless the orchestrator filed it by id itself (named), else its saved ids (WORKERS-014).
  const jobOfRun = (r: AgentRun): StartRef => {
    const own = runRef(r)
    const named = r.start?.by === 'named-job' || r.start?.by === 'named-task'
    const row = !named && r.submittedRequest?.projectId === projectId ? requestById(projectId, r.submittedRequest.submissionId) : undefined
    return row ? { jobKey: requestJobKey(row.request.submissionId), request: req(row.request) } : { jobKey: own.jobKey, request: own.request }
  }
  const requestRef = (id: string | undefined): StartRef | undefined => {
    const r = requestById(projectId, id)
    return r ? { jobKey: requestJobKey(r.request.submissionId), request: req(r.request) } : undefined
  }
  // A task by its thread: the newest helper of that chain stands for it.
  const chainRef = (id: string): (StartRef & { root: string }) | undefined => {
    const g = groupOf(id)
    return g ? { ...runRef(g.head), root: g.head.start?.root ?? g.segments[0].id } : undefined
  }
  const refs = {
    job: (ref: string): StartRef | undefined => {
      const n = jobNumber(ref)
      if (n !== null) {
        const j = numbers?.jobByNo(projectId, n)
        return j ? { jobKey: j.key, request: requestRef(j.requestId)?.request } : undefined
      }
      const r = runs.find((x) => x.id === ref) ?? runs.find((x) => x.start?.jobId === ref)
      if (r) return jobOfRun(r)
      const byReq = requestRef(ref)
      if (byReq) return byReq
      const j = numbers?.byId(projectId, ref)
      return j ? { jobKey: j.key, request: requestRef(j.requestId)?.request } : undefined
    },
    task: (ref: string): (StartRef & { root: string }) | undefined => {
      const tn = taskNumber(ref)
      if (tn) {
        const t = numbers?.taskByNo(projectId, tn.job, tn.task)
        if (!t) return undefined
        return chainRef(t.root) ?? { jobKey: t.key, root: t.root, request: requestRef(t.requestId)?.request }
      }
      if (runs.some((x) => x.id === ref)) return chainRef(ref)
      const s = runs.find((x) => x.start?.taskId === ref)
      if (s) return chainRef(s.id)
      const t = numbers?.byId(projectId, ref)
      return t?.root ? chainRef(t.root) ?? { jobKey: t.key, root: t.root, request: requestRef(t.requestId)?.request } : undefined
    }
  }
  const before = run.continues ? runs.find((x) => x.id === run.continues) : undefined
  // The helper whose report or message opened the turn: its job, while it isn't archived and its request still counts.
  const p = live(projectId)
  const openerRun = sources.opener && sources.opener !== run.id ? runs.find((x) => x.id === sources.opener && !x.archived) : undefined
  const openerRef = openerRun ? runRef(openerRun) : undefined
  const openerReq = openerRef?.request
  const openerOk = !!openerRef && (!openerReq || (!!p && !archived(p, { submissionId: openerReq.submissionId, projectId, owner: openerReq.owner, text: '' }) && !requestById(projectId, openerReq.submissionId)?.suspended))
  const ids = resolveStart({
    projectId, runId: run.id, now: Date.now(), ticket: o.ctx?.ticket ?? run.start?.ticket ?? ticketFor(projectId), mode, bound: o.bound,
    ...(o.ctx?.named ? { named: o.ctx.named } : {}), refs,
    parent: o.parent ? runRef(o.parent) : null,
    carryOn: before ? runRef(before) : null,
    turn: req(explicit ?? sources.turn), ...(openerOk ? { opener: openerRef } : {}), savedTurn: req(sources.savedTurn), owner: req(sources.owner),
    derive: derivedId
  })
  const rec = ids.request ? requestById(projectId, ids.request.submissionId) : undefined
  const request = ids.request ? full.get(ids.request.submissionId) ?? rec?.request ?? null : null
  const token = ids.request?.workerModelJob ?? rec?.workerModelJob ??
    (explicit && explicit.submissionId === ids.request?.submissionId ? run.workerModelJob : undefined) ?? tokenOfKey.get(ids.jobKey)
  return { ids, request, ...(token ? { token } : {}), ...(rec?.qqTaskId ? { qqTaskId: rec.qqTaskId } : {}) }
}

// The thread a start's named task carries on (its newest helper), for the carry-on link, or undefined.
export function namedTaskHead(projectId: string, runs: readonly AgentRun[], ctx: StartContext | undefined): AgentRun | undefined {
  const ref = ctx?.named.task
  if (!ref) return undefined
  const fake: AgentRun = { id: `named-${ctx.ticket}`, worker: '', task: '', steps: 0, startedAt: Date.now() }
  const b = bindRun(projectId, fake, runs, { ctx, bound: 'app' })
  if (!b || b.ids.by !== 'named-task') return undefined
  // The thread that holds the task: the one it began in, else (its first helper was carried on in a thread that began
  // elsewhere, or folded into a later one: P1-R37) the thread containing its first helper, else the newest thread
  // holding a helper of that task. Then on to whoever carries that one on now (src/shared/carriedOn.ts).
  const root = b.ids.root
  const groups = groupThreads([...runs])
  const g = groups.find((g) => g.segments[0].id === root)
    ?? groups.find((g) => g.segments.some((s) => s.id === root))
    ?? groups.filter((g) => g.segments.some((s) => s.start?.root === root)).sort((x, y) => y.head.startedAt - x.head.startedAt)[0]
  return g ? chainLatest(g.head, runs) : undefined
}

// One copy of a task at a time (WORKERS-013): the named task's helper still running or paused, or undefined.
export function liveCopyFor(projectId: string, runs: readonly AgentRun[], ctx: StartContext | undefined): { id: string; state: 'running' | 'paused' | 'waiting' } | undefined {
  const head = namedTaskHead(projectId, runs, ctx)
  if (!head || head.archived) return undefined
  if (head.paused) return { id: head.id, state: 'paused' }
  // Waiting for usage or moving to another account: its session ended, but it still has the task and carries on by itself.
  if (head.endedAt && head.end?.kind === 'failed' && head.end.failure === 'usage' && head.end.phase !== 'gaveUp') return { id: head.id, state: 'waiting' }
  return head.endedAt ? undefined : { id: head.id, state: 'running' }
}

// The helper's one start line (on): which job it is filed under, with the job store's numbers when known.
export function startLineFor(projectId: string, run: AgentRun | undefined): string {
  if (!run?.start || run.start.mode !== 'on') return ''
  let n: { job?: number; task?: number } | undefined
  try { n = numbers?.numbersOf(projectId, run.start.jobId, run.start.taskId) } catch { n = undefined }
  return startPacketLine(run.start, n)
}

// The orchestrator's one line about naming jobs (on), once per session (orchestrator.ts adds it to a turn).
const toldSessions = new Set<string>()
export function jobsLineFor(projectId: string, sessionId: string): string {
  if (!bindingOn()) return ''
  const key = `${projectId}\u0000${sessionId}`
  if (toldSessions.has(key)) return ''
  toldSessions.add(key)
  // Stage 6 T8 (on): one start tool, so one way to name a job or a task.
  if (oneStartOn()) return 'Evani.App files every helper you start under the request this turn works on, by id, and never refuses a start for its request. To file one under another job, or to carry on an earlier helper\'s task, name it in run_worker: `job` (a J-number or a helper\'s thread id) or `task` (a J·T number or that helper\'s thread id).'
  return 'Evani.App files every helper you start under the request this turn works on, by id, and never refuses a start for its request. To file one under another job, or to carry on an earlier helper\'s task, name it: run_worker_on_account (or run_worker) `job` / `task`, or in an Agent brief\'s first lines "Job: <thread id or J-number>" / "Task: <thread id or J·T number>".'
}

// ---- Recovery by the helper's own job (workerResume.ts) ----

// A helper with ids saved under "on" is tied to its job and request by id: its pick-up is never held for "no
// verified binding", "a different task is active" or "another account" (fault 1 of the Stage 4 audit).
export const boundById = (run: AgentRun | undefined, projectId: string): boolean =>
  !!run?.start && run.start.mode === 'on' && bindingOn() && run.start.jobId === derivedId('j', projectId, run.start.jobKey)

// ---- Moving a misfiled task (thread_edit move_out, threadRepair.ts) ----

// 11 Dec 2026: a task filed under the wrong request moves, all its helpers (`ids`) at once, to the job it belongs to (`to`,
// resolved as run_worker's `job` is) or to a job of its own. Its request, token, QQ task and start ids then name the new job,
// so its row, its review and its permissions go with it; the request it left reviews only what stays. `update` saves a
// run's change (activity.ts updateExternalRun). Never passes or skips a review: each request reviews its own work.
export type MoveResult = { ok: true; to: string; moved: number; line: string } | { ok: false; why: string }
export function moveTask(projectId: string, runs: readonly AgentRun[], o: { ids: readonly string[]; why: string; title: string; from?: string; to?: string }, update: (id: string, change: Partial<AgentRun>) => void): MoveResult {
  let request: SubmittedRequest | null = null
  let token: string | undefined
  let qq: string | undefined
  if (o.to) {
    const ctx = startContext(projectId, { prompt: '', named: { job: o.to } }, runs, false)
    if (!ctx) return { ok: false, why: 'jobs are kept by their ids only while the jobs.binding switch is on or in shadow; it is off.' }
    if (!ctx.byName || !ctx.request) return { ok: false, why: `Evani.App can't find a request for the job “${o.to.slice(0, 60)}” in this project (a J-number, a request id or the thread id of one of its helpers). Leave move_to out to move it into a job of its own.` }
    request = ctx.request
    token = ctx.token
    qq = ctx.qqTaskId
  } else {
    request = fileMovedJob(projectId, o.title, o.from) ?? null
    if (!request) return { ok: false, why: 'Evani.App could not file a job of its own for it.' }
    token = requestById(projectId, request.submissionId)?.workerModelJob
  }
  // Nothing to move: every helper already names that request, its token and its QQ task. A helper filed under its own
  // request but stamped with another request's QQ task (the pointer's) does move: only its QQ task changes.
  const target = request
  const here = o.ids.map((id) => runs.find((x) => x.id === id)).filter((r): r is AgentRun => !!r)
  if (here.length && here.every((r) => r.submittedRequest?.submissionId === target.submissionId && r.qqTaskId === qq && r.workerModelJob === token)) return { ok: false, why: 'it is already filed under that request, with its token and QQ task.' }
  const jobKey = requestJobKey(request.submissionId)
  const startRequest: StartRequest = { submissionId: request.submissionId, owner: request.owner, ...(token ? { workerModelJob: token } : {}) }
  const at = Date.now()
  let moved = 0
  for (const id of o.ids) {
    const r = runs.find((x) => x.id === id)
    if (!r) continue
    update(id, {
      submittedRequest: request,
      workerModelJob: token,
      qqTaskId: qq,
      ...(r.start ? { start: { ...r.start, jobKey, jobId: derivedId('j', projectId, jobKey), request: startRequest, by: 'named-job' as const, filled: false, note: `Moved here by the orchestrator: ${o.why}` } } : {}),
      movedOut: { ...(o.from ? { from: o.from } : {}), to: request.submissionId, at, by: 'orchestrator', why: o.why }
    })
    moved++
  }
  if (!moved) return { ok: false, why: "its helpers are no longer in this project's activity." }
  const where = o.to ? `the job ${o.to} (request ${request.submissionId})` : `a job of its own (request ${request.submissionId})`
  const line = `Moved out of ${o.from ? `request ${o.from}` : 'the request it was filed under'} into ${where}, ${moved} helper${moved === 1 ? '' : 's'}: ${o.why.replace(/[.\s]+$/, '')}. ${qq ? "Its QQloop is now that request's." : 'That job has no QQloop of its own, so the request it left no longer reviews it.'}`
  return { ok: true, to: request.submissionId, moved, line }
}
