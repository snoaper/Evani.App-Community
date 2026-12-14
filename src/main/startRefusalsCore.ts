// Why a helper start is refused, or isn't: the tests behind the start guard's refusals that the 9 to 10 November false
// alarms came from (the code review's C10, C12, C21, C22). Electron-free, so tests load it directly.
//
// - A hand-over's carry-on (C10): after a long job hands over, only a second carry-on of THAT task is refused while the
//   first one runs (or while the handed-over thread is held). Which task a start carries on is decided by its identity, the
//   thread link Evani.App writes into every carry-on prompt (threadChain.ts linkIds) or the same worker with the old task's
//   own description, never by the worker type alone: before, every further start of that worker type was refused, whatever
//   its task, and a helper's own helper and a re-wake were refused too.
// - A finished thread with similar words (C21): never refuses a start; the start gets a note naming it.

import { linkIds } from '../shared/threadChain'
import { stopRefusal, type StartBy } from '../shared/stopHold'

export interface ContinuationFacts {
  previous?: { id: string; worker: string }
  carrier?: string
}
export interface ContinuationRun {
  id: string
  worker: string
  task: string
  endedAt?: number
  archived?: unknown
  paused?: unknown
  end?: { kind: string; by?: string; restored?: unknown; at?: number }
}
export interface StartFacts {
  // The orchestrator's own new start: no agent id (a helper's own helper has one) and not a re-wake (`resume`).
  launching: boolean
  worker: string | undefined
  task: string | undefined
  prompt: string | undefined
  // Who is starting it (stopHold.ts, ORCH-30): the orchestrator's own explicit start (its Agent or run_worker call) may
  // carry on a thread whose stop wasn't the owner's; anything else (unset: Evani.App's own) never carries on a stopped one.
  by?: StartBy
}

const same = (a: string | undefined, b: string | undefined): boolean => {
  const x = String(a ?? '').replace(/\s+/g, ' ').trim().toLowerCase(), y = String(b ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  return !!x && x === y
}
const quote = (t: string): string => {
  const s = t.replace(/\s+/g, ' ').trim()
  return `"${s.length > 80 ? `${s.slice(0, 77)}…` : s}"`
}
// Who stopped it, in plain words: only what its end records. An end with no 'by' was saved before Evani.App recorded who
// stopped it; it counts as the owner's Stop (workerEnd.ts ownerStopHolds) without claiming he made it.
function stoppedWhy(by: string | undefined): { why: string; next: string } {
  const owners = 'Leave it; start that work again only if the owner asks.'
  if (by === 'user') return { why: 'was stopped by the owner', next: owners }
  if (by === 'orchestrator') return { why: 'was stopped by the orchestrator', next: 'The orchestrator can start it again by asking for it by name.' }
  if (by === 'app') return { why: 'was stopped by Evani.App', next: 'The orchestrator can start it again by asking for it by name.' }
  return { why: "was stopped, and its record doesn't say who stopped it, so it counts as the owner's Stop", next: owners }
}
// What holds this thread against this start (null: nothing does). A stop is judged by the one rule (stopHold.ts): the
// owner's Stop holds against everyone but him; another's may be carried on by the orchestrator's explicit start. Archiving
// that came with the stop (the same moment, not the owner's own Archive) is part of that stop, not a hold of its own.
function heldBy(r: ContinuationRun, by: StartBy): { why: string; next: string } | null {
  // A paused thread (thread_pause or the owner's Pause; ORCH-36): thread_resume carries it on, never resume_jobs (that is pause_jobs').
  if (r.paused) return { why: 'is paused', next: `thread_resume ("${r.id}") carries it on from where it was, with its context; one the owner paused needs his own words (owner_words). Don't start a copy.` }
  const archived = r.archived && typeof r.archived === 'object' ? (r.archived as { at?: number; byUser?: unknown }) : r.archived ? {} : null
  const stopped = r.end?.kind === 'stopped' && !r.end.restored
  if (stopped) {
    if (stopRefusal(r as Parameters<typeof stopRefusal>[0], by)) return stoppedWhy(r.end!.by)
    const fromStop = !!archived && !archived.byUser && archived.at !== undefined && archived.at === r.end!.at
    if (!archived || fromStop) return null
  }
  if (archived) return { why: 'is archived', next: 'If the work still needs doing and the owner did not archive it themselves, bring it back with thread_restore first.' }
  return null
}

// Whether this start carries on the handed-over task: its prompt links to that thread (or to the carry-on already running
// it), or it is the same worker type with the old task's own description (the hand-over asks for exactly that).
export function carriesOnTask(c: ContinuationFacts | undefined, runs: readonly ContinuationRun[], start: StartFacts): boolean {
  if (!c?.previous || !start.launching) return false
  const links = linkIds(start.prompt)
  if (links.includes(c.previous.id) || (c.carrier && links.includes(c.carrier))) return true
  const before = runs.find((r) => r.id === c.previous!.id)
  const carrier = c.carrier ? runs.find((r) => r.id === c.carrier) : undefined
  return start.worker === c.previous.worker && (same(start.task, before?.task) || same(start.task, carrier?.task))
}

export type ContinuationRefusal = { kind: 'held' | 'running'; carrier?: string; text: string }
// Null: the start goes ahead (any other task, of any worker type). Otherwise why it was refused, in plain words, with the
// task that is already running by its title and what to do next.
export function continuationRefusal(c: ContinuationFacts | undefined, runs: readonly ContinuationRun[], start: StartFacts): ContinuationRefusal | null {
  if (!carriesOnTask(c, runs, start)) return null
  const before = runs.find((r) => r.id === c!.previous!.id)
  const title = quote(before?.task || 'the handed-over task')
  const hold = before ? heldBy(before, start.by ?? 'auto') : null
  if (hold) return { kind: 'held', text: `Nothing was started: this start carries on ${title}, and that thread ${hold.why}. ${hold.next} Any other task starts as usual, with a description of its own.` }
  const carrier = c!.carrier ? runs.find((r) => r.id === c!.carrier && !r.endedAt) : undefined
  if (!carrier) return null
  return {
    kind: 'running', carrier: carrier.id,
    text: `Nothing was started: ${title} is already being carried on by ${quote(carrier.task)} (${carrier.worker}, thread ${carrier.id}), which is still running. Send it more with SendMessage (to: "${carrier.id}") or wait for its report. Any other task starts as usual, with a description of its own, whatever its worker type.`
  }
}

// A finished thread of the same request whose words look like this start's: a note for the orchestrator, never a refusal
// (C21: a follow-up was refused as "already finished this work" because its title shared words with an older thread).
export function finishedEarlierNote(d: { id: string; worker: string; task: string }): string {
  return `Note: ${quote(d.task)} (${d.worker}, thread ${d.id}) already finished work for this request with similar words. This start went ahead; if it repeats that work, read its result with get_thread ("${d.id}") instead.`
}

// ---- An app-written message and the project's current job (C12) ----
// Evani.App's own messages to the orchestrator (hand-over notices, helper reports, thread checks, help notices) that said
// nothing about the job wiped the project's current job and its review (QQloop) task: a helper started in that turn was
// then refused ("couldn't attach this worker to a request") or filed under the wrong request, and told "QQloop is off for
// this task" although its request had it on (incident 41). Now such a message carries the job and review task of the
// helper it is about when the orchestrator is idle (that request opens the turn), and otherwise keeps the current ones.
// The owner's own messages are never changed here.
export interface JobOptions {
  auto?: boolean
  workerModelJob?: string
  continueWorkerModelJob?: boolean
  resume?: boolean
  thread?: string
  safeguardAttempt?: number
  qqTaskId?: string
  continueQQTask?: boolean
}
// The helper a message is about: its request's own job and review task (by the request's id), else the run's.
export interface AboutJob { workerModelJob?: string; qqTaskId?: string }
export function helperJob(run: { workerModelJob?: string; qqTaskId?: string } | undefined, request: { workerModelJob?: string; qqTaskId?: string } | undefined): AboutJob | undefined {
  if (!run && !request) return undefined
  if (request?.workerModelJob) return { workerModelJob: request.workerModelJob, qqTaskId: request.qqTaskId }
  return run?.workerModelJob ? { workerModelJob: run.workerModelJob, qqTaskId: run.qqTaskId } : undefined
}
// What to add to an app message's options before it enters the job and the review task (workerModelJobs.ts
// enterWorkerModelJob, qqConsent.ts enterQQTask). Empty: the message already says (or it is the owner's).
export function appMessageJob(o: JobOptions, about: AboutJob | undefined, busy: boolean): JobOptions {
  if (!o.auto) return {}
  const marksQQ = Object.hasOwn(o, 'qqTaskId') || o.continueQQTask === true || o.continueWorkerModelJob === true || o.resume === true || !!o.safeguardAttempt
  const marksJob = !!o.workerModelJob || o.continueWorkerModelJob === true || o.resume === true || o.thread !== undefined || !!o.safeguardAttempt
  if (marksJob) {
    if (marksQQ) return {}
    // It names a job: that job's review task when it is the helper's, else the current one.
    return o.workerModelJob && about?.workerModelJob === o.workerModelJob ? { qqTaskId: about.qqTaskId } : { continueQQTask: true }
  }
  if (!busy && about?.workerModelJob) return { workerModelJob: about.workerModelJob, ...(marksQQ ? {} : { qqTaskId: about.qqTaskId }) }
  return { continueWorkerModelJob: true, ...(marksQQ ? {} : { continueQQTask: true }) }
}

// ---- Who is calling: a helper or the orchestrator (C22) ----
// A working helper whose row was ended or paused (a hand-over, a pause, the app's own end) was taken for the orchestrator
// when it worked again, and the delegation rule (ORCH-01) refused every tool it tried. The role comes from who is calling:
// Claude Code's agent id names a helper of this project, whatever its row's state; the orchestrator's own calls carry no
// agent id and stay held to ORCH-01. A helper the owner stopped is refused in its own words (his Stop still binds).
export interface CallerRun { id: string; end?: { kind: string; by?: string; restored?: unknown } }
export const knownRun = (runs: readonly CallerRun[], id: string): boolean => runs.some((r) => r.id === id)
export function ownerStoppedCaller(runs: readonly CallerRun[], agentId: unknown): boolean {
  if (typeof agentId !== 'string' || !agentId || agentId === 'orchestrator') return false
  const r = runs.find((x) => x.id === agentId)
  return !!r && r.end?.kind === 'stopped' && (r.end.by ?? 'user') === 'user' && !r.end.restored
}
export const OWNER_STOPPED_HELPER = 'The owner stopped this work, so nothing more runs for it. End your turn now without more tool calls; it goes on only if the owner starts it again.'
