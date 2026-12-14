import type { SubmittedRequest } from '../shared/submittedRequest'
import type { ImageAttachment } from '../shared/types'
import { greetingOnly, continuationOnly } from '../shared/conversationIntent'
import { MIN_SHARED, matchWords, sharedWords } from '../shared/requestMatch'

// Runtime acknowledgements, not the newest input merely enqueued to a busy model.
// `inputs`: the submissions the model has read in its current (or last) turn, in
// the order it read them. A launch binds to the one whose job is the active task,
// else the newest (promptEngineer.ts). A message sent mid-turn waits in `pending`
// and joins `inputs` once the runtime stamps it, or once a tool round has ended
// after it was sent and the model's next call has started (Claude folds queued
// messages in at that boundary). A mid-turn question keeps the task being worked
// on bound. A mid-turn new task unbinds the old one (its workers must not borrow
// the old request) but never refuses launches while it waits to be read (`awaiting`).
const inputs = new Map<string, string[]>()
type Pending = { id: string; at: number; boundary?: boolean }
const pending = new Map<string, Pending[]>()
const awaiting = new Set<string>()
// CEO mode per job (OWN-13; the per-job review's M1, 2026-11-22): what the orchestrator's current turn carries, by id:
// the owner's requests handed to it, the helpers whose messages opened or joined it, and whether something this can't
// tell opened or joined it. A helper filed under a per-job CEO request only by a guess (the turn's request, its words,
// the request read or sent last) takes CEO mode only when the turn carries nothing in another mode
// (src/shared/jobPermission.ts requestCeoStands, activity.ts permissionMarkForStart). In memory only: after a restart
// nothing is known, so such a helper takes the chat's own mode (never wider).
type TurnPartsRec = { requests: string[]; helpers: string[]; unknown: boolean }
const turnParts = new Map<string, TurnPartsRec>()
const turnPartsJoin = (projectId: string, add: { request?: string; helper?: string; unknown?: boolean }): void => {
  const t = turnParts.get(projectId) ?? { requests: [], helpers: [], unknown: true }
  if (add.request && !t.requests.includes(add.request)) t.requests.push(add.request)
  if (add.helper && !t.helpers.includes(add.helper)) t.helpers.push(add.helper)
  if (add.unknown) t.unknown = true
  turnParts.set(projectId, t)
}
export function turnPartsOf(projectId: string): import('../shared/jobPermission').TurnParts | undefined {
  const t = turnParts.get(projectId)
  return t ? { requests: [...t.requests], helpers: [...t.helpers], unknown: t.unknown } : undefined
}
export function clearTurnPartsForTests(): void { turnParts.clear() }
// With no task bound at all (archived, conversation restarted), a message the
// runtime never acknowledges still binds after this long: refusals are bounded.
export const UNBOUND_PENDING_MS = 30_000
// The turn read these: listeners save the turn's request by id (Stage 5 S3, startBinding.ts: CHAT-102), so a
// start after a restart still knows it. A listener's problem never touches the binding itself.
const readListeners: ((projectId: string) => void)[] = []
export function onTurnRead(listener: (projectId: string) => void): void { readListeners.push(listener) }
const turnRead = (projectId: string): void => { for (const l of readListeners) { try { l(projectId) } catch { /* never the binding's problem */ } } }
// Authoritative: exactly these inputs (an idle send, a Codex acknowledgement, or [] on close/archive).
export function noteCompletionInputs(projectId: string, ids: string[]): void { inputs.set(projectId, [...new Set(ids)]); pending.delete(projectId); awaiting.delete(projectId); if (ids.length) turnRead(projectId) }
// Questions and chat (chat.ts `conversational`): read, but never the task a launch serves over a brief.
const conversational = new Set<string>()
export const conversationalInput = (id: string): boolean => conversational.has(id)
// A user message handed to the runtime. Idle: it starts the next turn. Busy: it waits to be read.
export function noteSentInput(projectId: string, id: string | undefined, busy: boolean, chatOnly = false, now = Date.now()): void {
  if (id && chatOnly) {
    conversational.add(id)
    if (conversational.size > 512) conversational.delete(conversational.values().next().value!)
  }
  // A new request of the user's: an earlier card answer, and the jobs Evani.App filed on its own, no longer stand in for one.
  if (id && !chatOnly) { answerLinks.delete(projectId); ownJobs.delete(projectId) }
  // What the turn carries, for CEO mode per job (turnPartsOf): idle, it opens a turn of its own (one with no request
  // record, a schedule's run or a card answer, is one this can't tell); mid-turn, a request joins the turn (a question
  // or chat keeps the task being worked on, as below).
  if (!busy) turnParts.set(projectId, { requests: id ? [id] : [], helpers: [], unknown: !id })
  else if (id && !chatOnly) turnPartsJoin(projectId, { request: id })
  // Not Evani.App's own message: the turn it opens isn't one Evani.App opened (turnOpened, below).
  if (!busy) notAppOpened(projectId)
  if (!busy) return noteCompletionInputs(projectId, id ? [id] : [])
  if (id) pending.set(projectId, [...(pending.get(projectId) ?? []).filter(p => p.id !== id), { id, at: now }])
  // Only a request of the user's waits to be read. A message with no request record (a card
  // answer relayed mid-turn, Evani.App's own) leaves the turn's binding as it is: it never
  // opens the gate for launches with no request attached.
  if (!chatOnly && id) { inputs.set(projectId, []); awaiting.add(projectId) }
}
const settle = (projectId: string): void => { if (!(pending.get(projectId) ?? []).some(p => !conversational.has(p.id))) awaiting.delete(projectId) }
// The runtime says it consumed these (cumulative within a turn, in consumption order).
export function acknowledgeInputs(projectId: string, ids: string[]): void {
  if (!ids.length) return
  inputs.set(projectId, [...new Set(ids)])
  const left = (pending.get(projectId) ?? []).filter(p => !ids.includes(p.id))
  if (left.length) pending.set(projectId, left); else pending.delete(projectId)
  settle(projectId)
  turnRead(projectId)
}
// A main-thread tool round ended: messages already waiting are folded into the next model call.
export function noteToolRoundEnded(projectId: string): void {
  for (const p of pending.get(projectId) ?? []) p.boundary = true
}
// The main thread's next model call started: what was folded in at the boundary has been read.
export function noteModelCallStarted(projectId: string): void {
  const list = pending.get(projectId)
  if (!list?.some(p => p.boundary)) return
  const read = list.filter(p => p.boundary).map(p => p.id)
  const left = list.filter(p => !p.boundary)
  if (left.length) pending.set(projectId, left); else pending.delete(projectId)
  inputs.set(projectId, [...new Set([...(inputs.get(projectId) ?? []).filter(id => !read.includes(id)), ...read])])
  settle(projectId)
  turnRead(projectId)
}
// chat.ts hands every Claude frame here: tool results end a round, a new message starts a model call.
export function noteRuntimeFrame(projectId: string, m: { type: string; parent_tool_use_id?: string | null; event?: { type?: string }; message?: { content?: unknown } }): void {
  if (m.parent_tool_use_id) return
  const content = m.message?.content
  if (m.type === 'user' && Array.isArray(content) && content.some((b) => (b as { type?: string } | null)?.type === 'tool_result')) noteToolRoundEnded(projectId)
  else if ((m.type === 'stream_event' && m.event?.type === 'message_start') || m.type === 'assistant') noteModelCallStarted(projectId)
}
export function completionInputIds(projectId: string, now = Date.now()): string[] | undefined {
  const read = inputs.get(projectId)
  if (read?.length) return read
  const waited = (pending.get(projectId) ?? []).filter(p => now - p.at >= UNBOUND_PENDING_MS)
  return read && waited.length ? [waited.at(-1)!.id] : read
}
// A turn with no request attached (closed, restarted, or started by Evani.App itself): the request
// the work belongs to, recovered from the store (promptEngineer.ts), or why none can be.
export type LaunchRecovery = { request: SubmittedRequest } | { request?: undefined; blocker: 'archived' | 'none'; archived?: string }
let recover: ((projectId: string, job: string | undefined, task?: string) => LaunchRecovery) | undefined
export function bindLaunchRecovery(value: NonNullable<typeof recover>): void { recover = value }
// The user's own answer to the orchestrator's card (a Yes to an approval or a start question) is the request the turn
// it opens carries (2026-11-28, Evani.Dev: after "Yes, publish the engine" every start was refused). Before, the answer
// was linked only when no request was attached, judged on the turn that ASKED the card; the answer's own delivery then
// opened a new turn with nothing attached (chat.ts: no request record, the active job emptied), so nothing was left.
// Now it links to the request the card was asked under (noteCardShown), else the request attached when it is answered,
// else the open request its words name, else it becomes a request of its own (promptEngineer.ts). It covers exactly
// what the card approved (OWN-01, ORCH-33): a start in that turn takes it only when its task is about what the card
// asked (answeredRequestFor); other work is filed by itself. Never an agent's words, an away/automatic answer or a No
// (askUserCore.ts decides which answers count).
let linkAnswer: ((projectId: string, job: string | undefined, question: string, answer: string) => SubmittedRequest | undefined) | undefined
export function bindAnswerLinker(value: NonNullable<typeof linkAnswer>): void { linkAnswer = value }
// `approval`: the card's words (its question and the answer), whose work alone may take the link; unset: a schedule's run.
type AnswerLink = { request: SubmittedRequest; approval?: ReadonlySet<string> }
const answerLinks = new Map<string, AnswerLink>()
// The request the user's last card answer linked this conversation to (until their next request).
export const answeredRequest = (projectId: string): SubmittedRequest | undefined => { const l = answerLinks.get(projectId); return l ? { ...l.request } : undefined }
// Words every approval and start shares, which say nothing about what was approved.
const APPROVAL_FILLER = new Set(['allow', 'approve', 'approv', 'start', 'run', 'worker', 'helper', 'agent', 'card', 'question', 'answer', 'option', 'recommend', 'right', 'today'])
const approvalWords = (text: string): Set<string> => new Set([...matchWords(text)].filter(w => !APPROVAL_FILLER.has(w)))
// A task is the work a card approved: it shares two of the card's distinctive words (all of them when it has only one).
export function fitsApproval(task: string | null | undefined, approval: ReadonlySet<string>): boolean {
  const words = approvalWords(String(task ?? ''))
  if (!words.size || !approval.size) return false
  return sharedWords(words, approval) >= Math.min(MIN_SHARED, words.size)
}
// The card answer's request for a start whose task is `task`: only work the card approved (a start with no task, a
// lookup of the turn's request, gets it as before; a schedule's run has no approval words and stands in for any).
export function answeredRequestFor(projectId: string, task: string | undefined): SubmittedRequest | undefined {
  const l = answerLinks.get(projectId)
  if (!l) return undefined
  // A task with no words of its own ("Start the helper now") can't be other work: the owner's answer is all there is.
  if (!l.approval || !approvalWords(task ?? '').size) return { ...l.request }
  return fitsApproval(task, l.approval) ? { ...l.request } : undefined
}
// The card answer's request when `task` is exactly the work the owner's card approved: it goes there first, before any
// word match with other requests (promptEngineer.ts launchRecovery). Not a schedule's run (no approval words).
export function approvedByCard(projectId: string, task: string | undefined): SubmittedRequest | undefined {
  const l = answerLinks.get(projectId)
  return l?.approval && task?.trim() && fitsApproval(task, l.approval) ? { ...l.request } : undefined
}
// The request each of the orchestrator's cards was asked under, by card id (askUserControl.ts cardShown): the turn's
// request when the card was accepted and shown. Only a card really shown is kept (a refused ask_user never reaches it).
const cardOrigins = new Map<string, { projectId: string; request?: SubmittedRequest }>()
// The request really attached to the turn now: Evani.App's carry-on or the request the turn read. Never a guess from the
// store (the active job's request, a word match) nor an earlier card answer's link (it stays until the owner's next
// request, so it may be about other work): a card asked in a turn with nothing attached keeps no origin, and its answer
// is filed by what it names (a "which request" answer) or as a request of its own.
function boundRequest(projectId: string, job: string | undefined): SubmittedRequest | undefined {
  if (awaiting.has(projectId)) return undefined
  const c = taskContinuation(projectId, job)
  if (c) return { ...c.request }
  return completionInputIds(projectId) === undefined ? undefined : lookup?.(projectId, job, true)
}
export function noteCardShown(projectId: string, cardId: string, job: string | undefined): void {
  let request: SubmittedRequest | undefined
  try { request = boundRequest(projectId, job) } catch { request = undefined }
  cardOrigins.set(cardId, { projectId, ...(request && request.projectId === projectId ? { request: { ...request } } : {}) })
  while (cardOrigins.size > 200) cardOrigins.delete(cardOrigins.keys().next().value!)
}
// The card was answered, withdrawn or expired: its origin is no longer needed.
export function forgetCard(cardId: string): void { cardOrigins.delete(cardId) }
const stillOpen = (projectId: string, r: SubmittedRequest | undefined): r is SubmittedRequest => {
  if (!r || r.projectId !== projectId) return false
  const rec = requestById(projectId, r.submissionId)
  return byId ? !!rec && !rec.suspended : true
}
export function noteUserAnswer(projectId: string, job: string | undefined, question: string, answer: string, cardId?: string): SubmittedRequest | undefined {
  // The owner's newer request is waiting to be read: that is the turn's request, not this answer.
  if (awaiting.has(projectId)) return undefined
  const origin = cardId ? cardOrigins.get(cardId) : undefined
  if (cardId) forgetCard(cardId)
  let request: SubmittedRequest | undefined = origin?.projectId === projectId && stillOpen(projectId, origin.request) ? { ...origin.request } : undefined
  // A card shown before its origin was kept (an earlier run of the app): the request attached when it is answered.
  if (!request && !origin) {
    let now: SubmittedRequest | undefined
    try { now = boundRequest(projectId, job) } catch { now = undefined }
    if (stillOpen(projectId, now)) request = { ...now }
  }
  if (!request) request = linkAnswer?.(projectId, job, question, answer)
  if (!request) return undefined
  answerLinks.set(projectId, { request: { ...request }, approval: approvalWords(`${question}\n${answer}`) })
  return { ...request }
}

// ---- Work the app files by itself (ASK-27: which request a piece of work is filed under spends no money) ----
// A start no request of the owner's can be found for (no request attached, no card answer it fits, no thread or
// request its words name) is never refused into asking the owner which request it is for: that card spends no money,
// so ask_user turns it away (ASK-27), and the old refusal count then said "you already asked" with no card shown
// (2026-11-28, Evani.Dev). Evani.App files it as a new job of its own named from the worker's description
// (promptEngineer.ts) and says so in one line in the chat. Kept by task until the owner's next request.
let linkOwnJob: ((projectId: string, task: string, archived?: string) => SubmittedRequest | undefined) | undefined
export function bindOwnJobLinker(value: NonNullable<typeof linkOwnJob>): void { linkOwnJob = value }
const ownJobs = new Map<string, Map<string, SubmittedRequest>>()
const ownKey = (task: string): string => task.replace(/\s+/g, ' ').trim().toLowerCase()
export function ownJobFor(projectId: string, task: string | undefined): SubmittedRequest | undefined {
  const r = task ? ownJobs.get(projectId)?.get(ownKey(task)) : undefined
  return r ? { ...r } : undefined
}
// Reached only when the recovery found nothing, also not this task's own job (promptEngineer.ts launchRecovery checks
// it is still this account's and open): so a new one is filed.
function fileOwnJob(projectId: string, task: string, archived?: string): SubmittedRequest | undefined {
  let request: SubmittedRequest | undefined
  try { request = linkOwnJob?.(projectId, task, archived) } catch { request = undefined }
  if (!request) return undefined
  const m = ownJobs.get(projectId) ?? new Map<string, SubmittedRequest>()
  m.set(ownKey(task), { ...request })
  while (m.size > 50) m.delete(m.keys().next().value!)
  ownJobs.set(projectId, m)
  return { ...request }
}
// A task the orchestrator moves out of the request it was misfiled under, with nowhere else to go (thread_edit move_out,
// 11 Dec 2026): a new job of its own named from the task, saved like one Evani.App files by itself, with no chat line
// (the move is logged on the thread). Its text says plainly it is Evani.App's filing, never the owner's words.
let linkMovedJob: ((projectId: string, task: string, from?: string) => SubmittedRequest | undefined) | undefined
export function bindMovedJobLinker(value: NonNullable<typeof linkMovedJob>): void { linkMovedJob = value }
export function fileMovedJob(projectId: string, task: string, from?: string): SubmittedRequest | undefined {
  try { return linkMovedJob?.(projectId, task, from) } catch { return undefined }
}
// ---- A run a schedule started (ASK-16, the owner's rule of 2026-11-03) ----
// Evani.App's scheduled message has no request record of its own, so before this its helper starts were refused twice
// and the orchestrator was told to ask the user which request the work was for: a card nobody was there to answer
// (jdholst's "record gameplay clips" report). Now the run is filed the moment it is sent, with no model call: under the
// open request its words name (the same word match as a card answer, promptEngineer.ts), else as a request (a job) of
// its own; it stands in like a card answer until the owner's next request. The turn is marked as a scheduled run until
// the owner's own message or the run's end, so its questions don't wait on a card (askUserCore.ts, scheduledAsk.ts).
let linkScheduled: ((projectId: string, name: string, prompt: string) => SubmittedRequest | undefined) | undefined
export function bindScheduledLinker(value: NonNullable<typeof linkScheduled>): void { linkScheduled = value }
const scheduledTurns = new Map<string, { name: string; at: number }>()
export function noteScheduledInput(projectId: string, name: string, prompt: string, now = Date.now()): SubmittedRequest | undefined {
  scheduledTurns.set(projectId, { name, at: now })
  notAppOpened(projectId)
  let request: SubmittedRequest | undefined
  try { request = linkScheduled?.(projectId, name, prompt) } catch { request = undefined }
  if (request) answerLinks.set(projectId, { request: { ...request } })
  return request ? { ...request } : undefined
}
// ---- A message the owner forwarded here from another project ("Send to …", handoff.ts) ----
// 2026-11-28, this project's own chat: "Forwarded from Evani.Dev: …" (his own words, sent on his click) reached the
// orchestrator with no request record, so the researcher it started was refused "no request is attached to this turn"
// twice. It is his message: it opens a request of its own here, in his words (promptEngineer.ts), which the turn carries
// like a typed request until his next one. Every start in that turn may take it (no approval words: it is a request).
let linkForwarded: ((projectId: string, from: string, words: string) => SubmittedRequest | undefined) | undefined
export function bindForwardedLinker(value: NonNullable<typeof linkForwarded>): void { linkForwarded = value }
export function noteForwardedInput(projectId: string, from: string, words: string): SubmittedRequest | undefined {
  notAppOpened(projectId)
  let request: SubmittedRequest | undefined
  try { request = words.trim() ? linkForwarded?.(projectId, from, words) : undefined } catch { request = undefined }
  if (request) { answerLinks.set(projectId, { request: { ...request } }); ownJobs.delete(projectId) }
  return request ? { ...request } : undefined
}
// The schedule whose run this project's orchestrator is working on, or undefined (an interactive turn).
export const scheduledTurn = (projectId: string): { name: string; at: number } | undefined => scheduledTurns.get(projectId)
// The run ended (the scheduler counted it finished, or it was cancelled): the next turn is the owner's again.
export function endScheduledTurn(projectId: string): void { scheduledTurns.delete(projectId) }

// ---- Fresh workers a usage pause's resume asks for ----
// The resume message (usagePause.ts carryOn) tells the orchestrator to start a fresh worker for each paused task it
// can't resume with its context. That turn is Evani.App's own and the tasks belong to other jobs than the project's
// current one, so on 2026-11-23 all four starts were refused ("no request is attached to this turn") and had to be
// restarted by hand. Those tasks, by their description, go ahead for a while after the resume. The check is asked
// more than once per start (workerAccount.ts's pre-check, then its guard), so it doesn't use the task up: a second
// copy of a running task is refused by the duplicate and one-start checks, as for any start.
const CARRY_ON_FOR_MS = 2 * 60 * 60_000
const carryOnStarts = new Map<string, Map<string, number>>()
const carryKey = (task: string): string => task.replace(/\s+/g, ' ').trim().toLowerCase()
export function noteAppCarryOns(projectId: string, tasks: readonly string[], now = Date.now()): void {
  const m = carryOnStarts.get(projectId) ?? new Map<string, number>()
  for (const t of tasks) if (carryKey(t)) m.set(carryKey(t), now + CARRY_ON_FOR_MS)
  carryOnStarts.set(projectId, m)
}
// True when Evani.App's resume asked for a fresh worker for this start's task.
export function appCarryOn(projectId: string, task: string | undefined, now = Date.now()): boolean {
  const m = carryOnStarts.get(projectId)
  if (!m || !task) return false
  for (const [k, until] of m) if (until <= now) m.delete(k)
  return m.has(carryKey(task))
}

// The request a launch with no bound task is recovered to: set only when the normal binding failed.
export function recoveredLaunchRequest(projectId: string, job: string | undefined, task?: string): SubmittedRequest | undefined {
  if (awaiting.has(projectId) || completionInputIds(projectId) === undefined || taskContinuation(projectId, job) || lookup?.(projectId, job, true, task)) return undefined
  return recover?.(projectId, job, task).request
}
// The worker-start guard (workerAccount.ts, for the Claude hook and run_worker on every engine): null when a launch may
// go ahead, else why not. A start whose request can't be found is filed by Evani.App as a new job of its own (ASK-27:
// which request it goes under spends no money, so the owner is never asked), and it goes ahead. The only refusals left
// are one that clears by itself (the owner's newest message not read yet) and Evani.App being unable to file it at all.
// There is no "already asked" state: nothing here waits on a card. `_attempt`: kept for callers; nothing counts tries.
// A start that names its job (run_worker's `job`, by a helper's thread id, a J-number or a request id) is resolved before
// this is asked (workerAccount.ts bindingRefusal): it attaches there, or is refused saying the job can't be found.
export function launchBindingRefusal(projectId: string, job: string | undefined, task?: string, _attempt?: string): string | null {
  // With jobs.binding on, a start is never refused for its request: Evani.App files it by id (startBinding.ts).
  if (bindingDrives(projectId)) return null
  if (awaiting.has(projectId) || completionInputIds(projectId) === undefined || submittedRequestForJob(projectId, job, true, task)) return null
  if (pending.get(projectId)?.length)
    return 'The task binding for this turn is not ready yet: the user\'s newest message has not reached this turn. Nothing was started. Don\'t tell the user or start a replacement: make one other tool call (for example list_threads), then start this worker again; it binds within 30 seconds.'
  // A scheduled run is never refused, and never told to ask which request it is for (ASK-16): nobody is there to
  // answer. It was filed when it was sent (noteScheduledInput); a start it can't be filed under goes ahead anyway.
  if (scheduledTurns.has(projectId)) return null
  // A fresh worker the usage pause's resume message asked for (noteAppCarryOns): it goes ahead, filed as it can be.
  if (appCarryOn(projectId, task)) return null
  const why = recover?.(projectId, job, task)
  const archived = why && 'blocker' in why && why.blocker === 'archived' ? why.archived : undefined
  if (fileOwnJob(projectId, task?.trim() || 'A worker started without a description', archived)) return null
  return 'Evani.App couldn\'t file this worker anywhere: no request is attached to this turn, none of the owner\'s open requests matches it, and it couldn\'t be filed as a job of its own. Nothing was started, and there is nothing to ask the owner: start it again with run_worker\'s job set to the job it belongs to (a J-number, a request id, or the thread id of one of that job\'s helpers, as the Threads tab shows them).'
}

type Continuation = { job: string; request: SubmittedRequest; previous?: { id: string; worker: string }; carrier?: string }
const continuations = new Map<string, Continuation>()
export function clearTaskContinuation(projectId: string): void { continuations.delete(projectId) }
// The caller is the app's validated resume/handover path, never model prose.
// Reconstruct from the durable submission ledger, independently of edit/runtime IDs.
export function continueTask(projectId: string, job: string | undefined, previous?: { id: string; worker: string }): boolean {
  const request = lookup?.(projectId, job, false)
  if (!job || !request || greetingOnly(request.text) || continuationOnly(request.text)) { clearTaskContinuation(projectId); return false }
  const old = continuations.get(projectId)
  if (!previous && old?.job === job && old.request.owner === request.owner && old.request.submissionId === request.submissionId) return true
  continuations.set(projectId, { job, request: { ...request }, ...(previous ? { previous, ...(old?.previous?.id === previous.id ? { carrier: old.carrier } : {}) } : {}) })
  return true
}
export function taskContinuation(projectId: string, job: string | undefined): Continuation | undefined {
  const context = continuations.get(projectId)
  const current = context && context.job === job ? lookup?.(projectId, job, false) : undefined
  return current && current.owner === context!.request.owner && current.submissionId === context!.request.submissionId ? context : undefined
}
// `fits`: whether this new worker's task is that thread's (activity.ts, requestMatch.ts sameTaskCarryOn). A
// brand-new task started while a thread waits to be carried on doesn't take its place, so the real
// carry-on, started next, still links to it.
export function takeContinuationPredecessor(projectId: string, job: string | undefined, worker: string, carrier: string, fits?: (previousId: string) => boolean): string | undefined {
  const c = taskContinuation(projectId, job)
  if (!c?.previous || c.previous.worker !== worker || c.carrier && c.carrier !== carrier) return undefined
  if (!c.carrier && fits && !fits(c.previous.id)) return undefined
  c.carrier = carrier
  return c.previous.id
}

// ---- Stage 5 S3: what opened the orchestrator's turn, for the start binding (startBinding.ts, WORKERS-011) ----
// The S3 readiness review (2026-10-30): a helper started in a turn that a helper's report opened was filed as a job of
// its own, or under the request the orchestrator read last, because nothing kept whose report it was. Kept here by id:
// `owner`, the owner's own message opened the turn (what it read is this turn's, also a chat message that enters no
// task); `helper`, the helper the latest message of Evani.App's (or Claude Code's note that a helper finished) is about.
// In memory only: a restart begins a new turn. Read by the binding alone; today's word path never reads it.
// `app`: a message of Evani.App's or another agent's opened the turn while the orchestrator was idle (a tab notice, an app
// notice, an agent message, a thread check), not the owner. A start in it never takes the owner's earlier request by
// default (2026-11-25, Evani.Dev: an engine helper started after an Evani.commons notice was filed under the owner's
// "Workshop redesign" request, with its QQloop): only Evani.App's own carry-on context, a job the message names (`job`),
// or the helper it is about count; else it is a job of its own (startBinding.ts requestSources).
type TurnOpened = { owner: boolean; helper?: string; app?: true; job?: string }
const opened = new Map<string, TurnOpened>()
// The owner's own message (typed, Send now, a card answer): idle, it opens the turn; mid-turn, a request (not a question
// or chat, which keeps the task being worked on, as above) takes the turn over.
export function noteOwnerOpened(projectId: string, busy: boolean, chatOnly: boolean): void {
  if (busy && chatOnly) return
  opened.set(projectId, { owner: true })
  // The owner is here and took the turn over: it's an interactive turn again (ASK-16 is for scheduled runs only).
  scheduledTurns.delete(projectId)
}
// A message that isn't Evani.App's own (the owner's, a schedule's run, a relayed card answer) opened the turn while idle:
// it is no longer a turn Evani.App opened. What it is otherwise stays as noted above.
const notAppOpened = (projectId: string): void => {
  const o = opened.get(projectId)
  if (o?.app) opened.set(projectId, { owner: o.owner })
}
// A message of Evani.App's, or Claude Code's note that a helper finished: `helper` is the helper it is about, by id
// (startPacket.ts messageAbout). One about a helper names it (mid-turn too); one about nothing opens a turn of Evani.App's
// when the orchestrator was idle, and leaves a running turn as it is. `job`: the job the message itself names (its
// workerModelJob), whose request a start in the turn it opens may take.
export function noteAppOpened(projectId: string, helper: string | undefined, busy: boolean, job?: string): void {
  if (!busy) opened.set(projectId, { owner: false, app: true, ...(helper ? { helper } : {}), ...(job ? { job } : {}) })
  else if (helper) { const was = opened.get(projectId); opened.set(projectId, { owner: !!was?.owner, helper, ...(was?.app ? { app: true as const } : {}), ...(was?.job ? { job: was.job } : {}) }) }
  // What the turn carries (turnPartsOf): idle, a turn of Evani.App's about that helper (or about nothing: one this can't
  // tell); mid-turn, the helper joins it, and a message about nothing (another project's agent, a notice) makes it one
  // this can't tell.
  if (!busy) turnParts.set(projectId, { requests: [], helpers: helper ? [helper] : [], unknown: !helper })
  else turnPartsJoin(projectId, helper ? { helper } : { unknown: true })
}
export const turnOpened = (projectId: string): TurnOpened => ({ owner: false, ...opened.get(projectId) })
export function clearTurnOpenedForTests(): void { opened.clear() }

// Stage 5 S3 (startBinding.ts registers both): whether jobs.binding drives starts now ("on"), and a request
// looked up by its id (its saved record, its token and task id), so a start can be filed by id, never by words.
let bindingDrives: (projectId: string) => boolean = () => false
export function bindStartBinding(value: (projectId: string) => boolean): void { bindingDrives = value }
export type RequestById = { request: SubmittedRequest; workerModelJob?: string; qqTaskId?: string; suspended?: boolean }
let byId: ((projectId: string, submissionId: string) => RequestById | undefined) | undefined
export function bindRequestIds(value: NonNullable<typeof byId>): void { byId = value }
export function requestById(projectId: string, submissionId: string | undefined): RequestById | undefined {
  if (!submissionId) return undefined
  try { return byId?.(projectId, submissionId) } catch { return undefined }
}

// The mode a request was made in (OWN-13: each job keeps the mode it was requested in; the fourth review's S2): the
// owner's chat's mode when he sent it, or its schedule's (promptEngineer.ts registers it). Undefined: none kept (an
// older request: the live mode). Null: kept but unreadable, or the lookup threw (the start fails closed: unreadMark).
type RequestMark = import('../shared/jobPermission').PermissionMark
let markById: ((projectId: string, submissionId: string) => RequestMark | null | undefined) | undefined
export function bindRequestMarks(value: NonNullable<typeof markById>): void { markById = value }
export function requestMarkOf(projectId: string, submissionId: string | undefined | null): RequestMark | null | undefined {
  if (!submissionId) return undefined
  try { return markById?.(projectId, submissionId) } catch { return null }
}
// The mode a schedule was set up in, by its name in the project (scheduleControl.ts registers it): its run's request
// takes it. Several with the name: the strictest. Undefined: none kept (made before this was kept, or not found).
let scheduleMarks: ((projectId: string, name: string) => RequestMark | null | undefined) | undefined
export function bindScheduleMarks(value: NonNullable<typeof scheduleMarks>): void { scheduleMarks = value }
export function scheduleMarkFor(projectId: string, name: string): RequestMark | null | undefined {
  try { return scheduleMarks?.(projectId, name) } catch { return null }
}

// `task`: a new worker's task description, when a launch asks: it may serve another request this turn read (promptEngineer.ts).
let lookup: ((projectId: string, job: string | undefined, launching: boolean, task?: string) => SubmittedRequest | undefined) | undefined
let imageLookup: ((request: SubmittedRequest) => ImageAttachment[] | undefined) | undefined
// The full message a request was confirmed and sent with (its prompt-engineer brief and stage lines),
// for the request the app saved with only the owner's own words (promptEngineer.ts). undefined: unknown.
let briefLookup: ((request: SubmittedRequest) => string | undefined) | undefined
export function bindRequestBriefs(value: typeof briefLookup): void { briefLookup = value }
export function requestBrief(request: SubmittedRequest | null | undefined): string | undefined {
  if (!request) return undefined
  try { return briefLookup?.(request) } catch { return undefined }
}
export function bindCompletionRequests(value: NonNullable<typeof lookup>, images?: NonNullable<typeof imageLookup>): void { lookup = value; imageLookup = images }
export function submittedRequestForJob(projectId: string, job: string | undefined, launching = false, task?: string): SubmittedRequest | undefined {
  if (launching) {
    const c = taskContinuation(projectId, job)
    if (c) return { ...c.request }
  }
  const found = lookup?.(projectId, job, launching, task)
  if (found || !launching || awaiting.has(projectId) || completionInputIds(projectId) === undefined) return found
  // No request attached to this turn: the one the work belongs to, from the store (or the job Evani.App filed it as).
  return recover?.(projectId, job, task).request
}
// Attachments come only from the same verified app-owned submission as the
// worker's original request, never the newest picture in another conversation.
export function submissionImagesForJob(projectId: string, job: string | undefined, launching = false): ImageAttachment[] {
  const request = submittedRequestForJob(projectId, job, launching)
  return request ? (imageLookup?.(request) ?? []).map(image => ({ ...image })) : []
}
