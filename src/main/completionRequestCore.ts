import type { ChatItem } from '../shared/types'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { parseEngineered } from '../shared/promptEngineer'
import { stripMentionNote } from '../shared/mentions'
import type { SentRecord } from './sentMessageEditsCore'
import { betterRequest, matchWords, relatedTasks, seriesKey, sharedWords, taskLead } from '../shared/requestMatch'

// The job is issued locally and matched exactly, within its submitting scope.
// Legacy payloads alone are insufficient: require the corresponding user bubble
// with the exact submission ID AND matching original text. Never search by title.
export function requestForJob(records: SentRecord[], projectId: string, owner: string, job: string | undefined, message: (id: string) => ChatItem | undefined): SubmittedRequest | undefined {
  if (!job) return undefined
  const matches = records.filter((r) => r.projectId === projectId && r.owner === owner && r.job === job)
  if (matches.length !== 1) return undefined
  const r = matches[0]
  if (r.submittedRequest) return r.submittedRequest.submissionId === r.id && r.submittedRequest.projectId === projectId && r.submittedRequest.owner === owner ? r.submittedRequest : undefined
  const user = message(`you-${r.id}`)
  const expected = stripMentionNote(r.card ? parseEngineered(r.original)?.original ?? '' : r.original)
  if (user?.kind !== 'user' || user.thread !== undefined || user.id !== `you-${r.id}` || !expected || user.text !== expected) return undefined
  return { submissionId: r.id, projectId, owner, text: user.text }
}

// A launch in a turn that read several requests serves the one its task is about, not merely the
// active job's (src/shared/requestMatch.ts). In order: a series started together ("Cloud model tool
// test: …") stays with the request of its first task; else the request its words match better than
// `current` (two shared words and strictly more): one this turn read, one a related task started this
// turn serves, or a recent request with no work of its own; else `current`, the turn's request.
export interface ServedRequestInput {
  task: string | undefined
  current: SubmittedRequest | undefined
  currentWords: ReadonlySet<string>
  inputs: { request: SubmittedRequest; words: ReadonlySet<string> }[] // what this turn read, oldest first
  siblings: { task: string; request: SubmittedRequest; words: ReadonlySet<string> }[] // runs started this turn, newest first
  orphans: { request: SubmittedRequest; words: ReadonlySet<string> }[] // recent requests with no workers, newest first
  threads?: readonly WorkThread[] // recent live threads of open requests, newest first (partOfWork)
  now?: number
}

// A thread as the launch binding sees it: its task, its request, when it started (absent: unknown).
export interface WorkThread { task: string; request: SubmittedRequest; startedAt?: number }
// A new task joins the work of a thread started this recently before it, at most.
export const PART_OF_WORK_MS = 24 * 3600_000

// The thread whose piece of work a new task is part of, newest first: a task of the same series
// ("Faster, fail-safe update pipeline: build …" after "Faster, fail-safe update pipeline: tests …"),
// or a thread whose whole work the task's lead names ("Faster, fail-safe update pipeline: …" after
// the research "Research faster, fail-safe update pipeline"). Every distinctive word of the lead (two
// at least) or of that thread's task must be in the other: a word or two in common is never enough,
// so an unrelated helper doesn't join an old request because a few of its words look alike.
export function partOfWork<T extends WorkThread>(task: string | null | undefined, threads: readonly T[], now = Date.now()): T | undefined {
  const t = String(task ?? '').trim()
  if (!t) return undefined
  const recent = threads.filter(x => x.startedAt === undefined || now - x.startedAt <= PART_OF_WORK_MS)
  const series = seriesKey(t)
  const together = series && recent.find(x => seriesKey(x.task) === series)
  if (together) return together
  const lead = taskLead(t)
  return lead ? recent.find(x => sameWork(lead, x.task)) : undefined
}
// The messages the model read (`ids`) belong to an earlier turn: no task is active (Evani.App's own
// message, a notification or another agent's, started this turn and left none: workerModelJobs.ts
// enterWorkerModelJob) and the launch names none. Evani.App's own messages never reset what was read,
// so it is still the last request of the owner's from before, and a job launched now took that request
// by default (2026-10-25: "sea far too slow on the phone" landed in the finished "sails don't match the
// wind" request and held it under Working). Such a launch is attached by what it is about instead
// (recoverRequest: a thread of the same work, the request its words name, the owner's card answer),
// or refused with a hint (completionRequestBridge.ts launchBindingRefusal).
export const readInEarlierTurn = (ids: readonly string[] | undefined, job: string | undefined, activeJob: string | undefined): boolean =>
  !!ids?.length && job === undefined && !activeJob

// A recent request with no work of its own that a launch may serve (servedRequest's `orphans`). Only one
// already handed to the conversation: one still waiting in the queue hasn't been read, so nothing
// launched now is for it (2026-10-26: "Release 0.3.0 for Windows and Mac" went to the queued reply about
// the iPhone app, whose quote named "a desktop release" and the Mac).
export const launchOrphan = (r: Pick<SentRecord, 'id' | 'state' | 'suspended' | 'workerIds'>, served: ReadonlySet<string | undefined>): boolean =>
  !r.suspended && r.state !== 'queued' && !r.workerIds.length && !served.has(r.id)

export function servedRequest(o: ServedRequestInput): SubmittedRequest | undefined {
  if (!o.current || !o.task?.trim()) return o.current
  const series = seriesKey(o.task)
  const together = series && o.siblings.find(s => seriesKey(s.task) === series)
  if (together) return together.request
  // Its lead names the whole work of a thread doing it (the research the user just picked from).
  const part = o.threads && partOfWork(o.task, o.threads, o.now)
  if (part) return part.request
  const words = matchWords(o.task)
  const related = o.siblings.filter(s => relatedTasks(o.task, s.task)).map(s => ({ key: s.request, words: new Set([...matchWords(s.task), ...s.words]) }))
  const candidates = [...o.inputs.map(i => ({ key: i.request, words: i.words })).reverse(), ...related, ...o.orphans.map(i => ({ key: i.request, words: i.words }))]
    .filter(c => c.key.submissionId !== o.current!.submissionId)
  return betterRequest(words, o.currentWords, candidates) ?? o.current
}

// A launch in a turn with no request attached: the conversation closed or restarted, or the turn
// was started by Evani.App itself (a handover, a pick-up, a helper asking for help, a card answer,
// a notification). The request the work belongs to comes from the store, never from the user
// again. In order: the request a thread doing this same work serves; else the request (or thread)
// its words match best (two shared words at least); else the request the user's own card answer
// named or approved (`chosen`); else the active job's request. The caller leaves out archived,
// suspended and other accounts' requests, and greetings or bare "carry on"s.
export interface RecoverRequestInput {
  task: string | undefined
  active: SubmittedRequest | undefined
  chosen?: SubmittedRequest
  threads: readonly WorkThread[] // live threads, newest first
  requests: readonly { request: SubmittedRequest; words: ReadonlySet<string> }[] // recent requests, newest first
  now?: number
}
export function recoverRequest(o: RecoverRequestInput): SubmittedRequest | undefined {
  const task = o.task?.trim()
  if (task) {
    const same = o.threads.find(t => sameWork(task, t.task))
    if (same) return same.request
    // Helpers started together for one piece of work stay together (2026-10-23: two "Faster,
    // fail-safe update pipeline: …" helpers started 17 s apart landed in two rows).
    const part = partOfWork(task, o.threads, o.now)
    if (part) return part.request
    const better = betterRequest(matchWords(task), new Set<string>(), [
      ...o.threads.map(t => ({ key: t.request, words: matchWords(t.task) })),
      ...o.requests.map(r => ({ key: r.request, words: r.words }))
    ])
    if (better) return better
  }
  return o.chosen ?? o.active
}

// Two descriptions of one piece of work: the same words, or every distinctive word of the shorter
// (at least two) in the longer ("Arm and leg muscles" and "Arm and leg muscle work").
export function sameWork(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = String(a ?? '').trim().toLowerCase(), y = String(b ?? '').trim().toLowerCase()
  if (!x || !y) return false
  if (x === y) return true
  const wa = matchWords(x), wb = matchWords(y)
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa]
  return small.size >= 2 && sharedWords(small, big) === small.size
}

// Recovery never starts work twice: a thread of the same request already doing, holding or done
// with the same work is reported instead (running first). Stopped and given-up threads are not.
export interface LaunchRunFacts {
  id: string
  worker: string
  task: string
  endedAt?: number
  archived?: unknown
  paused?: unknown
  end?: { kind: string; phase?: string; failure?: string; resetsAt?: number; until?: number; nextAt?: number }
  submittedRequest?: SubmittedRequest | null
}
// resuming: its helper's session has ended (the agent hub says "finished") and Evani.App is picking the same task back
// up itself (`why`: what that pick-up is doing now). Still one copy at a time, but never called "running".
export type DuplicateLaunch = { id: string; worker: string; task: string; state: 'running' | 'resuming' | 'paused' | 'finished'; why?: string }
const hhmm = (ms: number): string => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
function pickUpWhy(end: NonNullable<LaunchRunFacts['end']>, now: number): string {
  if (end.phase === 'waitingUsage') {
    const at = [end.until, end.resetsAt].find((t): t is number => typeof t === 'number' && t > now)
    return `it waits for usage and carries on by itself in its own conversation as soon as an account in the Claude bundle has room${at ? ` (the first should at about ${hhmm(at)})` : ''}`
  }
  if (end.phase === 'scheduled') return `its next try is due ${end.nextAt && end.nextAt > now ? `at ${hhmm(end.nextAt)}` : 'shortly'}`
  if (end.phase === 'waiting') return 'it waits for other work to finish, then carries on by itself'
  return 'a try to carry it on is under way'
}
export function duplicateLaunch(runs: readonly LaunchRunFacts[], request: SubmittedRequest, task: string | undefined, now = Date.now()): DuplicateLaunch | undefined {
  const same = runs.filter(r => !r.archived && r.submittedRequest?.submissionId === request.submissionId && r.submittedRequest.owner === request.owner && sameWork(task, r.task))
  const state = (r: LaunchRunFacts): DuplicateLaunch['state'] | undefined =>
    r.paused ? 'paused'
      : !r.endedAt ? 'running'
        : r.end?.kind === 'failed' && r.end.phase !== 'gaveUp' ? 'resuming'
          : !r.end ? 'finished' : undefined
  const order: DuplicateLaunch['state'][] = ['running', 'resuming', 'paused', 'finished']
  for (const want of order) {
    const r = [...same].reverse().find(r => state(r) === want)
    if (r) return { id: r.id, worker: r.worker, task: r.task, state: want, ...(want === 'resuming' && r.end ? { why: pickUpWhy(r.end, now) } : {}) }
  }
  return undefined
}

export function duplicateLaunchText(d: DuplicateLaunch): string {
  const what = `"${d.task}" (${d.worker}, thread ${d.id})`
  if (d.state === 'running') return `Nothing new was started: ${what} is already running for this request. Don't start it again or tell the user; wait for its report, or send it more with SendMessage (to: "${d.id}").`
  if (d.state === 'resuming') return `Nothing new was started: ${what} ended, and Evani.App is picking the same task back up itself: ${d.why ?? 'a try to carry it on is under way'}. Don't start a copy or tell the user; its report comes to you. To carry it on now, use thread_restart ("${d.id}"), which moves a usage wait to an account with room when there is one.`
  if (d.state === 'paused') return `Nothing new was started: ${what} is paused for this request (its thread was paused with thread_pause or the owner's Pause). Don't start a copy; thread_resume ("${d.id}") carries it on from where it was, with its context (one the owner paused needs his own words: owner_words).`
  return `Nothing new was started: ${what} already finished this work for this request. Read its result with get_thread ("${d.id}"); start a new worker only for work it didn't do, with a description that says what is new.`
}
