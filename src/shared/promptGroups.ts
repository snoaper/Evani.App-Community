import type { AgentRun, ThreadState } from './types'
import type { SentMessageView } from './sentMessageEdits'
import { requestInProject, type SubmittedRequest } from './submittedRequest'
import { groupThreads, type ThreadGroup } from './threadChain'
import { awaitingCarryOn, endNoLongerHolds, stillGoing, UNDELIVERED_HANDOVER_WHY, unfinishedPlan } from './workerEnd'
import { CARRIED_ON_LABEL, carriedOnWords, settlingHandover, WAITING_CARRY_LABEL, WAITING_CARRY_WORDS, type CarriedFact } from './carriedOn'
import { looksLikeClosingReport } from './finalReport'
import { handingOver } from './workerSwitch'
import { unmetTicks } from './doneCheck'
import { IN_LINE_LABEL, SENT_BACK_LABEL, inLineReason, lineMergedNote, lineWaits, sentBackAfterEnd, sentBackReason, unmetBeyondLine } from './mergeLine'
import { betterRequest, cachedWords, MIN_SHARED, relatedTasks, requestMatchText, seriesKey, sharedWords } from './requestMatch'
import { groupSection } from './groupSection'
import { deliveryCheckOpen } from './threadRecovery'
import { distinctReasons, groupReasons, pendingReasonFor, type BlockedReason } from './pendingAction'
import { qqNotRunBlocker, stageBlockerKind, type PromptStageView } from './promptStages'
import { researchFinished } from './researchDelivered'
import { heldWait, waitLine, waitSection } from './jobWaits'
import { coveredLater, heldEnding, heldEnded } from './jobEndings'
import { TAB_STALL_LABEL, TAB_STALL_WHY, TAB_WAIT_LABEL, TAB_WAIT_WHY, isTabHelper, realFailureEnd, tabStalled, tabWaiting } from './tabHelper'
import { liveWork } from './workingTruth'
import type { WaitFor } from './jobCore'
import { archiveFor } from './archiveKey'
import { capWordShown } from './cappedReview'
import { jobStopWords } from './jobStop'

export type PromptSection = 'waiting' | 'working' | 'awaiting' | 'failed' | 'review' | 'verified' | 'committed' | 'resolved' | 'archived'
export interface PromptGroup {
  id: string
  request?: SubmittedRequest // absent: legacy/unattributed thread, never a guessed prompt
  submission?: SentMessageView
  threads: ThreadGroup<AgentRun>[]
  // Tasks filed under `request` that don't belong with its own work (see regroup below): shown as a
  // group of their own, right after it. No submission: its lifecycle, cards and stages stay the request's.
  split?: true
  // The Threads tab's topic grouping (threadTopics.ts topicGroups): the subject its jobs share, shown as its heading.
  topic?: string
  // Threads (their ids) another request's jobs brought in when topicGroups joined them here. They are
  // shown with this group, but this request's own stages and checks are never theirs (ownSubmission).
  guests?: string[]
  // This request's own jobs (every worker id of their threads) that topicGroups set apart into rows of
  // their own. Their row shows where they stand; this row's stages don't wait on them (rowStages).
  apart?: string[]
}
export const promptKey = (r: SubmittedRequest): string => JSON.stringify([r.projectId, r.owner, r.submissionId])
export const promptTitle = (text: string): string => {
  const line = text.trim().replace(/\s+/g, ' ')
  return line.length > 130 ? `${line.slice(0, 129).trimEnd()}…` : line || 'Submitted prompt'
}

export function promptGroups(runs: AgentRun[], submissions: SentMessageView[], projectId: string, folder: string): PromptGroup[] {
  const groups = recordedPromptGroups(runs, submissions, projectId, folder)
  return submissions.length ? regroup(groups, submissions) : groups
}

// Only the saved project, owner and submission, plus explicit continuation links, can own a
// delivery. Topic, timing and wording heuristics are useful for display only.
export function recordedPromptGroups(runs: AgentRun[], submissions: readonly SentMessageView[], projectId: string, folder: string, threads = groupThreads(runs)): PromptGroup[] {
  const result = new Map<string, PromptGroup>()
  const remoteKeys = new Set(submissions.filter(s => s.scopeVerified && s.submittedRequest?.projectId === projectId && s.submittedRequest.submissionId === s.id).map(s => promptKey(s.submittedRequest!)))
  const inProject = (r: SubmittedRequest | null | undefined): r is SubmittedRequest => requestInProject(r, projectId, folder) || !!r && remoteKeys.has(promptKey(r))
  const ensure = (r: SubmittedRequest) => {
    const id = promptKey(r)
    if (!result.has(id)) result.set(id, { id, request: r, threads: [] })
    return result.get(id)!
  }
  // The request each worker serves, from its own run (its submittedRequest, chosen at launch).
  const serves = new Map<string, string>()
  for (const run of runs) if (run.submittedRequest?.submissionId) serves.set(run.id, run.submittedRequest.submissionId)
  for (const s of [...submissions].reverse()) {
    const r = s.submittedRequest
    if (inProject(r) && r.submissionId === s.id) {
      const group = ensure(r)
      group.submission = ownWorkers(s, serves)
    }
  }
  const jobOf = carriedJobs(threads, runs)
  for (const thread of threads) {
    const own = thread.segments.find(s => s.submittedRequest)?.submittedRequest
    const foreign = thread.segments.some(s => s.submittedRequest && !inProject(s.submittedRequest))
    // A thread that carries on another thread's task belongs to that task's request (carriedJobs below).
    const job = jobOf(thread)
    const r = inProject(job) ? job : own
    if (inProject(r) && !foreign) ensure(r).threads.push(thread)
    else result.set(`thread:${thread.id}`, { id: `thread:${thread.id}`, threads: [thread] })
  }
  return [...result.values()]
}

// The request a carry-on's thread belongs to: the request of the thread whose task it carries on. A fresh worker that
// carries on a helper which handed over is a run of its own (its own thread, unless it `continues` the old run), and its
// start is filed under the request the orchestrator's turn works on then (startPacket.ts: "a start that names no job is
// filed under the request this turn works on"). That put another job's carry-on into the request being worked on, and
// its delivery stage waited on it (10 Nov 2026: the 0.5.1 release's and the website redesign's helpers held the promo
// video's delivery as "Child … is failed"). Facts only, never words: the old run's recorded carrier (carriedOnBy, written
// whenever a hand-over is linked, also by thread_edit carried_on), or an earlier run of the very same task (its start's
// task id, which a carry-on, resume or restart keeps). Followed back to the first thread of the task. Undefined: none.
function carriedJobs(threads: readonly ThreadGroup<AgentRun>[], runs: readonly AgentRun[]): (t: ThreadGroup<AgentRun>) => SubmittedRequest | null | undefined {
  const threadOf = new Map<string, ThreadGroup<AgentRun>>()
  for (const t of threads) for (const s of t.segments) threadOf.set(s.id, t)
  const carriedFrom = new Map<string, string>() // carrier run id -> the run it carries on
  for (const r of runs) if (r.carriedOnBy?.id && r.carriedOnBy.id !== r.id && !carriedFrom.has(r.carriedOnBy.id)) carriedFrom.set(r.carriedOnBy.id, r.id)
  const firstOfTask = new Map<string, ThreadGroup<AgentRun>>() // task id -> the thread with its earliest run
  for (const t of threads) for (const s of t.segments) {
    const k = s.start?.taskId
    if (!k) continue
    const at = firstOfTask.get(k)
    if (!at || at.segments[0].startedAt > t.segments[0].startedAt) firstOfTask.set(k, t)
  }
  const before = (t: ThreadGroup<AgentRun>): ThreadGroup<AgentRun> | undefined => {
    const root = t.segments[0]
    const from = carriedFrom.get(root.id)
    const byLink = from ? threadOf.get(from) : undefined
    if (byLink && byLink !== t) return byLink
    const byTask = root.start?.taskId ? firstOfTask.get(root.start.taskId) : undefined
    return byTask && byTask !== t && byTask.segments[0].startedAt < root.startedAt ? byTask : undefined
  }
  return (t) => {
    let at = before(t)
    if (!at) return undefined
    const seen = new Set([t])
    for (let next = before(at); next && !seen.has(next) && seen.size < 50; next = before(at)) { seen.add(at); at = next }
    return at.segments.find(s => s.submittedRequest)?.submittedRequest
  }
}

// A request's own workers. Its saved list (workerIds) was filled with every worker started under the
// orchestrator turn's work number (sentMessageEditsCore.ts refresh), and one turn starts jobs for
// several requests under one number: a job serving another request landed in this one's list, and its
// row waited on it (2026-10-26: the 0.3.0 release job in the iPhone request's list, a paused Broadside3D
// job holding the finished "sails" request open). Its run says which request it serves; a worker whose
// run names another request is that request's, never this one's. One with no request on record (none,
// or a run saved before requests) or whose run is gone stays listed. Read-only: the saved list is never
// rewritten, so old mixed records read right as they are.
export function ownWorkers(s: SentMessageView, serves: ReadonlyMap<string, string>): SentMessageView {
  const ids = s.workerIds
  if (!ids?.length) return s
  const own = ids.filter(id => { const to = serves.get(id); return to === undefined || to === s.id })
  return own.length === ids.length ? s : { ...s, workerIds: own }
}

// One orchestrator turn can start tasks for several requests at once, and they were all filed under
// the request active then. Within a request, tasks about the same thing stay together (src/shared/
// requestMatch.ts: a series, or two distinctive words in common); the set that matches the request
// best stays. Another set moves to a nearby request it matches better that has no work of its own
// (a brief or a "yes do it" answered in that same turn). When any set moved, the request was a mixed
// batch, so each set left over becomes a group of its own. Display only: saved data is never edited.
const NEARBY = 20
// A task started again in a fresh worker goes back to the request that ran it this recently before.
export const SAME_TASK_WINDOW_MS = 6 * 3600_000
const rootTask = (t: ThreadGroup<AgentRun>) => t.segments[0].task
function clusters(threads: ThreadGroup<AgentRun>[]): ThreadGroup<AgentRun>[][] {
  const parent = threads.map((_, i) => i)
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]))
  for (let i = 0; i < threads.length; i++) for (let j = i + 1; j < threads.length; j++) {
    if (relatedTasks(rootTask(threads[i]), rootTask(threads[j]))) parent[find(j)] = find(i)
  }
  const out = new Map<number, ThreadGroup<AgentRun>[]>()
  threads.forEach((t, i) => { const k = find(i); out.set(k, [...(out.get(k) ?? []), t]) })
  return [...out.values()]
}
function regroup(groups: PromptGroup[], submissions: SentMessageView[]): PromptGroup[] {
  const place = new Map(submissions.map((s, i) => [s.id, i]))
  const wordsOf = (g: PromptGroup) => cachedWords(requestMatchText({ text: g.request?.text, briefTitle: g.submission?.brief?.title, title: g.submission?.title }))
  const started = (c: ThreadGroup<AgentRun>[]) => Math.min(...c.map(t => t.segments[0].startedAt))
  // A task started again in a fresh worker under a later request (not linked as a carry-on, so it was
  // filed under the request active then): with others there, it goes back to the request whose work
  // has that very task. Otherwise an unrelated job sat inside another request's row, and that
  // request's shared review waited on it ("Child … is running"). A request holding nothing else keeps it.
  // Only a recent run of that task (within SAME_TASK_WINDOW_MS before it) counts, so a common name
  // ("Fix failing tests") never pulls new work into a request from long ago; and never into a request
  // with a laxer review setting (QQ off when its own request has QQ on): the move would skip its review.
  const sameTask = (t: string | undefined) => (t ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  // Every worker of every group by its task, worked out once (each thread's group kept up to date as
  // threads move): scanning every group's workers again for each thread was O(threads²) and held up
  // the app for seconds on a busy day (lag fix, 2026-10-22). Same result as that scan.
  const ownerOf = new Map<ThreadGroup<AgentRun>, PromptGroup>()
  const byTask = new Map<string, { thread: ThreadGroup<AgentRun>; startedAt: number }[]>()
  for (const g of groups) for (const o of g.threads) {
    ownerOf.set(o, g)
    for (const s of o.segments) {
      const k = sameTask(s.task)
      if (!k) continue
      const list = byTask.get(k)
      if (list) list.push({ thread: o, startedAt: s.startedAt })
      else byTask.set(k, [{ thread: o, startedAt: s.startedAt }])
    }
  }
  for (const group of groups) {
    if (!group.request || !group.submission || !place.has(group.submission.id)) continue
    for (const t of [...group.threads]) {
      const task = sameTask(rootTask(t))
      const same = byTask.get(task) ?? []
      // A real task title, not a worker type ("opus-high") or a two-word name many tasks could share.
      if (group.threads.length < 2 || !/\s/.test(task) || cachedWords(task).size < 3 || same.some(e => e.thread !== t && ownerOf.get(e.thread) === group)) continue
      const start = t.segments[0].startedAt
      // Each group's latest earlier run of this very task within the window (0: none).
      const earlier = new Map<PromptGroup, number>()
      for (const e of same) {
        if (!(e.startedAt < start && start - e.startedAt <= SAME_TASK_WINDOW_MS)) continue
        const h = ownerOf.get(e.thread)!
        earlier.set(h, Math.max(earlier.get(h) ?? 0, e.startedAt))
      }
      if (!earlier.size) continue
      const strictEnough = (h: PromptGroup) => !group.submission!.qq || !!h.submission!.qq
      // The latest one wins; a tie goes to the first listed.
      let home: PromptGroup | undefined
      let homeAt = 0
      for (const h of groups) {
        const at = earlier.get(h) ?? 0
        if (at > homeAt && h !== group && h.request && h.submission && place.has(h.submission.id) && strictEnough(h)) { home = h; homeAt = at }
      }
      if (!home) continue
      group.threads = group.threads.filter(x => x !== t)
      home.threads.push(t)
      ownerOf.set(t, home)
    }
  }
  // Requests with no work of their own: no threads filed under them and no workers on record.
  const orphans =groups.filter(g => g.request && g.submission && !g.threads.length && !g.submission.workerIds?.length && place.has(g.submission.id))
  const splits = new Map<string, PromptGroup[]>()
  for (const group of groups) {
    if (!group.request || group.threads.length < 2 || !group.submission || !place.has(group.submission.id) || orphans.includes(group)) continue
    const sets = clusters(group.threads)
    if (sets.length < 2) continue
    const own = wordsOf(group)
    const taskWords = (c: ThreadGroup<AgentRun>[]) => c.map(t => cachedWords(rootTask(t)))
    const score = (c: ThreadGroup<AgentRun>[]) => Math.max(0, ...taskWords(c).map(w => sharedWords(w, own)))
    // The set that stays: most in common with the request; a tie goes to the earliest started.
    const keep = sets.reduce((best, c) => score(c) > score(best) || (score(c) === score(best) && started(c) < started(best)) ? c : best)
    const at = place.get(group.submission.id)!
    const near = orphans.filter(o => Math.abs(place.get(o.submission!.id)! - at) <= NEARBY)
      .sort((a, b) => Math.abs(place.get(a.submission!.id)! - at) - Math.abs(place.get(b.submission!.id)! - at))
    let moved = false
    const left: ThreadGroup<AgentRun>[][] = []
    for (const c of sets) {
      if (c === keep) continue
      const fits = near.filter(o => o.submission!.sentAt === undefined || o.submission!.sentAt <= started(c))
      const to = betterRequest(taskWords(c), own, fits.map(o => ({ key: o, words: wordsOf(o) })))
      if (to) { to.threads.push(...c); moved = true } else left.push(c)
    }
    if (!moved) continue
    group.threads = group.threads.filter(t => keep.includes(t))
    const first = (c: ThreadGroup<AgentRun>[]) => c.reduce((a, b) => b.segments[0].startedAt < a.segments[0].startedAt ? b : a)
    splits.set(group.id, left.map(c => ({ id: `split:${first(c).id}`, request: group.request, threads: c, split: true as const })))
  }
  // A later follow-up ("tidy those threads", "fix them and retest") sent as a message of its own joins
  // an earlier batch of work: a group holding a series (two or more tasks started with the same
  // "Lead: …" description). Every follow-up task must be about that series' work (the series tasks
  // and the tasks related to them); among nearby batches the one with the most related pairs wins.
  // A confirmed brief is a separate piece of work by choice, so it keeps its own group.
  const ordered = groups.filter(g => g.request && !g.split && g.submission && place.has(g.submission.id) && g.threads.length)
    .sort((a, b) => place.get(a.submission!.id)! - place.get(b.submission!.id)!)
  const seriesWork = new Map<PromptGroup, string[]>()
  const workOf = (h: PromptGroup): string[] => {
    const known = seriesWork.get(h)
    if (known) return known
    const tasks = h.threads.map(rootTask).filter((t): t is string => !!t)
    const count = new Map<string, number>()
    for (const t of tasks) { const k = seriesKey(t); if (k) count.set(k, (count.get(k) ?? 0) + 1) }
    const series = tasks.filter(t => (count.get(seriesKey(t) ?? '') ?? 0) >= 2)
    const work = series.length ? tasks.filter(t => series.includes(t) || series.some(s => relatedTasks(s, t))) : []
    seriesWork.set(h, work)
    return work
  }
  const merged = new Set<PromptGroup>()
  ordered.forEach((g, i) => {
    if (g.submission!.brief || splits.has(g.id)) return
    const at = place.get(g.submission!.id)!
    let best: PromptGroup | undefined
    let bestPairs = 0
    for (let j = i - 1; j >= 0 && at - place.get(ordered[j].submission!.id)! <= NEARBY; j--) {
      const h = ordered[j]
      if (merged.has(h)) continue
      const work = workOf(h)
      if (!work.length) continue
      const hits = g.threads.map(t => work.filter(w => relatedTasks(rootTask(t), w)).length)
      if (hits.some(n => n === 0)) continue
      const pairs = hits.reduce((a, b) => a + b, 0)
      if (pairs > bestPairs) { best = h; bestPairs = pairs }
    }
    if (!best) return
    best.threads.push(...g.threads)
    merged.add(g)
  })
  qqFollowUps(groups, ordered, place, merged, splits)
  return groups.filter(g => !merged.has(g)).flatMap(g => [g, ...(splits.get(g.id) ?? [])])
}

// A follow-up's work joins a recent request with QQ on when it is about that request's work.
export const QQ_FOLLOW_UP_MS = 24 * 3600_000
// ...and starts while that request's own jobs still run, or at most this long after the last one ended.
export const QQ_FOLLOW_UP_GAP_MS = 2 * 3600_000
// Two names of nearly the same work: every distinctive word of the shorter but at most one is in the
// other, two at least ("Build procedural Paris scene" and "Research procedural Paris scene", or the
// title "Procedural Paris at dusk"). Two words in common out of many is too weak a sign here.
export const nearlySame = (a: string | undefined, b: string | undefined): boolean => {
  const wa = cachedWords(a), wb = cachedWords(b)
  return sharedWords(wa, wb) >= Math.max(MIN_SHARED, Math.min(wa.size, wb.size) - 1)
}
// The owner turned QQ on for a job: one shared review at the end must cover everything started for
// it (owner's report 2026-10-26). Each message typed in the chat is saved as a request of its own,
// with no QQ choice (no confirmed brief), and a job the orchestrator then starts is filed under one of
// them by its words: in Paris Evani.Dev, "Build procedural Paris scene" went to the chat question
// "what model is running @Research procedural Paris scene" and ran with QQ off, outside "Procedural
// Paris at dusk", whose review would never have seen it. Such a follow-up's tasks join the nearest
// earlier request with QQ on whose work they are all about (two distinctive words in common with that
// request, or a task related to one of its own): that request's row, its delivery roster and its one
// review then cover them (promptStagesRuntimeCore.ts work reads these groups). Never a confirmed
// brief (a separate job by the owner's choice, QQ left as they set it), never a request with QQ on
// of its own, never one sent before that request or more than QQ_FOLLOW_UP_MS after it. Display and
// roster only: saved records are never edited, so rows saved before this read right as they are.
function qqFollowUps(groups: PromptGroup[], ordered: PromptGroup[], place: ReadonlyMap<string, number>, merged: Set<PromptGroup>,
  splits: ReadonlyMap<string, PromptGroup[]>): void {
  const homes = groups.filter(h => h.request && !h.split && !!h.submission?.qq && place.has(h.submission.id) && !merged.has(h))
  if (!homes.length) return
  for (const g of ordered) {
    const s = g.submission!
    if (merged.has(g) || s.qq || s.brief || splits.has(g.id)) continue
    const at = place.get(s.id)!
    const begun = Math.min(...g.threads.map(t => t.segments[0].startedAt))
    const tasks = g.threads.map(rootTask)
    let home: PromptGroup | undefined
    let homeAt = -1
    for (const h of homes) {
      const hs = h.submission!, hp = place.get(hs.id)!
      if (h === g || hp >= at || at - hp > NEARBY || hp <= homeAt) continue
      // Its work begins after that request was sent (saved before sentAt: after its first job began).
      const own = hostThreads(h)
      const from = hs.sentAt ?? (own.length ? Math.min(...own.map(t => t.segments[0].startedAt)) : undefined)
      if (from === undefined || begun < from || begun - from > QQ_FOLLOW_UP_MS) continue
      // ...while that request's own work is still going, or soon after its last job ended.
      if (own.length && own.every(t => t.head.endedAt !== undefined) && begun - Math.max(...own.map(t => t.head.endedAt!)) > QQ_FOLLOW_UP_GAP_MS) continue
      // About its work: one of its own tasks, or its short title, names nearly the same thing (never the
      // whole brief, whose many words match almost any task).
      const titles = [hs.brief?.title, hs.title].filter((x): x is string => !!x)
      const work = own.map(rootTask).filter((x): x is string => !!x)
      if (tasks.every(t => [...work, ...titles].some(w => nearlySame(t, w)))) { home = h; homeAt = hp }
    }
    if (!home) continue
    home.threads.push(...g.threads)
    merged.add(g)
  }
}

export interface PromptFacts {
  archives?: import('./types').Project['promptArchives']
  state(run: AgentRun): ThreadState
  paused(run: AgentRun): boolean
  waiting(run: AgentRun): boolean
  report?(run: AgentRun): string | undefined
  // It only waits for other running or unfinished work (src/shared/dependencyWait.ts): Waiting.
  dependency?(run: AgentRun): boolean
  // The worker's run is in the project (carried on under another request), so it isn't missing.
  elsewhere?(id: string): boolean
  // A run in the project carries this worker's thread on (its `continues` names it): a worker that
  // handed over and has since left the saved list was superseded, not lost (missingWorkers).
  // Without it only this group's own threads are looked at.
  continued?(id: string): boolean
  // The open card in your list this prompt waits on (src/shared/waitingOnYou.ts openCardFor): with it
  // given, a prompt sits under "Waiting on you" only while such a card is open, and its row names it.
  card?(group: PromptGroup): { id: string; question: string } | undefined
  // A handover handed on to the orchestrator whose carry-on is starting or running (its turn for
  // this request is still going): working, never "unfinished".
  carryOnLive?(run: AgentRun): boolean
  // The titles of Next steps sent since this run started (the Next steps list, status "sent"): a criterion its report
  // leaves for later that one of them covers is already on its way, so it is a note, not "partly delivered" (as Stage 5
  // S5's endings read it, src/shared/jobEndings.ts coveredLater). Left out: none.
  nextStepsSent?(run: AgentRun): readonly string[]
  // Pending action reasons (src/shared/pendingAction.ts): the titles of the threads it waits on, and
  // whether Restart & update (or Evani.App's own pause) holds it. Optional: without them the reason
  // still reads "I'm waiting for another thread to finish." / comes from how it ended.
  waitTitles?(run: AgentRun): readonly string[]
  restart?(run: AgentRun): boolean
  // historyKeptFrom(runs, activity.historyFrom): with it, a finished request older than every thread
  // still kept isn't "worker history unavailable" (historyAgedOut). A finished request older than
  // HISTORY_QUIET_MS never is, with or without it.
  historyFrom?: number
  // An older Evani.commons pack round a newer round's packer superseded (workingTruth.ts supersededPackers): its words
  // ("superseded by r11"). It settles as done, out of Working and Waiting. Left out: none.
  superseded?(run: AgentRun): string | undefined
  // Who carries a run's work on after it handed over (src/shared/carriedOn.ts carriedFact, from the project's runs):
  // it reads "carried on by …", settled, never stuck or unfinished. Left out: none known.
  carrier?(run: AgentRun): CarriedFact | undefined
  now: number
}

const capFirst = (s: string): string => (s ? `${s[0].toUpperCase()}${s.slice(1)}` : s)

// Ordinary chat and short helpers stay in the conversation. Keep their saved
// history, but promote only sustained multi-tool work or actionable exceptions.
export function promptNeedsThread(group: PromptGroup, facts: PromptFacts): boolean {
  if (!group.threads.length) return !!group.submission?.workerIds?.length
  return group.threads.some(thread => {
    const run = thread.head
    if (facts.waiting(run) || facts.paused(run) || run.end?.kind === 'failed' || run.plan?.milestones.some(m => m.state === 'blocked') || !!heldWait(run)) return true
    if (run.archived || run.restoredAt) return true
    const steps = thread.segments.reduce((sum, segment) => sum + (segment.steps || 0), 0)
    const started = Math.min(...thread.segments.map(segment => segment.startedAt))
    const ended = run.endedAt ?? facts.now
    return steps >= 2 && ended - started > 30_000
  })
}
// A finished task whose delivery isn't confirmed yet only because its checks haven't come in: it wrote
// its final report, its last check didn't fail, and nobody has given up on it (Evani.App's own
// confirmation pass, src/main/deliveryConfirmCore.ts, and then the orchestrator's check, recovery
// "waiting"/"trying", still decide it). It keeps the "delivery unconfirmed" label (that label is what
// starts those checks), but the request's Delivery stage reads it as waiting for checks, not blocked
// (owner's report 2026-10-26: "why does this show as an error looks like validation is last step").
// A failing check, a card shown to you (recovery escalated) or no final report stays a real block.
export const awaitingChecks = (run: Pick<AgentRun, 'check' | 'recovery'>): boolean =>
  run.check?.state !== 'failing' && run.recovery?.state !== 'escalated'

export function childProgress(run: AgentRun, f: PromptFacts): { section: PromptSection; label: string; delivered: boolean; reason?: BlockedReason; awaitingChecks?: true; wait?: WaitFor; note?: string } {
  // A thread in Pending action (or Waiting for other work) always says exactly what it waits for.
  const result = (section: PromptSection, label: string, delivered = false) => ({
    section, label, delivered,
    // Delivered through the merge line: the line's own merge commit, "Merged as <hash>" (mergeLine.ts lineMergedNote).
    ...(delivered && lineMergedNote(run) ? { note: lineMergedNote(run)! } : {}),
    ...(section === 'failed' || section === 'awaiting'
      ? { reason: pendingReasonFor(run, { label, titles: f.waitTitles?.(run), restart: f.restart?.(run), report: f.report?.(run) }) }
      : {})
  })
  // A research helper whose report was saved has delivered: nothing to check, confirm or commit.
  if (researchFinished(run)) return result('resolved', 'delivered', true)
  // An older pack round a newer round's packer superseded (workingTruth.ts): done, never Working or Queued.
  const superseded = !liveWork(run, f.now) ? f.superseded?.(run) : undefined
  if (superseded) return result('resolved', superseded, true)
  // A hand-over is a state, not an ending (src/shared/carriedOn.ts): a later worker carries its work on, so it reads
  // "Carried on by …" (and "finished" once the chain's last worker finished). Settled for its request: the carrier's own
  // thread holds the work. Never stuck, unfinished, failed or needing help: no notice, no help card, no resume.
  // Its own hand-over is all that keeps it "live" (awaiting a carry-on, or a switch's hand-over): with a carrier it is
  // carried on, never "working, waiting on: a fresh worker to carry it on" for hours (10 Nov sighting).
  const handOnly = run.endedAt !== undefined && (awaitingCarryOn(run) || handingOver(run, f.now))
  const carried = !liveWork(run, f.now) || handOnly ? f.carrier?.(run) : undefined
  if (carried) return { section: 'resolved', label: CARRIED_ON_LABEL, delivered: true, reason: { kind: 'other', text: `${capFirst(carriedOnWords(carried))}.` } }
  // Stage 5 S1 (jobs.waits on): a recorded wait is a wait, whatever else its run says (a blocked step, an end, its
  // helper's session ending while it waited): "Waiting for you" (linked to the card) or "Waiting for <what>"; never
  // blocked, Pending action or "Stopped before finishing" (THREADS-003, THREADS-005, THREADS-069, DELIVERY-027).
  const held = heldWait(run)
  if (held) {
    if (f.paused(run)) return result('working', 'paused')
    const w = waitSection(held.for)
    return { section: w.section, label: w.label, delivered: false, reason: { kind: 'wait', text: `${waitLine(held.for, f.now)}.` }, wait: held.for }
  }
  if (f.waiting(run) || f.state(run) === 'waiting') return result('waiting', 'waiting on you')
  if (f.paused(run)) return result('working', 'paused')
  // A hand-over nobody carries on yet: calm, "waiting to be carried on", for its settle time (HANDOVER_SETTLE_MS: the
  // hand-over notice reaches the orchestrator late). Only after that is it judged below (and the orchestrator asked).
  // One still being handled (awaiting its carry-on, a try under way, a switch's hand-over) keeps its plain Working below:
  // a helper swap shows nowhere in the list (tests/handoverStaysWorking.test.mjs). This replaces only "Unfinished".
  if (!stillGoing(run) && !handingOver(run, f.now) && settlingHandover(run, f.now, UNDELIVERED_HANDOVER_WHY)) return { section: 'working', label: WAITING_CARRY_LABEL, delivered: false, reason: { kind: 'wait', text: WAITING_CARRY_WORDS } }
  // A helper a custom tab started (tabHelper.ts): its turns end by design and the tab wakes it for the next round, so a
  // turn that ended normally is queued for its tab (under Waiting: nothing runs for it, nothing for you to do; owner's
  // rule 2026-11-08, workingTruth.ts: an open column is a queue, not work), never unfinished, partly delivered or Pending
  // action. Once its tab's run ended (or the tab can't wake it) it is done. A real failure, and one stopped on purpose,
  // are judged below as for any helper.
  // A column that stalled (tabAbilitiesCore.ts roundOf: its round is open, nothing of it has run for the stall time) needs a
  // look: Pending action, and the orchestrator's thread check is told (stuckNoticeCore.ts sweepTabs), never silently Waiting.
  if (isTabHelper(run) && run.endedAt && run.end?.kind !== 'stopped' && run.endedHow !== 'stopped' && !realFailureEnd(run)) {
    if (tabStalled(run)) return { section: 'failed', label: TAB_STALL_LABEL, delivered: false, reason: { kind: 'other', text: TAB_STALL_WHY } }
    return tabWaiting(run) ? { section: 'awaiting', label: TAB_WAIT_LABEL, delivered: false, reason: { kind: 'wait', text: TAB_WAIT_WHY } } : result('resolved', 'delivered', true)
  }
  // Stage 5 S5 (jobs.endings on): the ending Evani.App decided from its record when its turn ended (src/shared/jobEndings.ts).
  // Done, with or without notes, is delivered (each gap a note, never one of today's not-delivered labels); Failed and
  // Stopped say so; a task picked back up, sent back once or helped by the orchestrator is working.
  // The merge line (MERGE-04): "done" is "merged". A finished thread whose branch the line still holds waits for it (never
  // delivered yet, never Pending action for its honest "handed in, merge pending"); it is delivered by itself once the
  // line's merged note is on it (below). A branch sent back after its helper ended reads "Sent back: <reason>" in Pending
  // action until it is handed in again (mergeLine.ts; the line wakes its helper or tells the orchestrator).
  if (run.endedAt && !run.archived && run.end?.kind !== 'stopped' && run.mergeLine) {
    if (lineWaits(run.mergeLine)) return { section: 'awaiting', label: IN_LINE_LABEL, delivered: false, reason: { kind: 'wait', text: inLineReason(run.mergeLine) } }
    if (sentBackAfterEnd(run)) return { section: 'failed', label: SENT_BACK_LABEL, delivered: false, reason: { kind: 'other', text: sentBackReason(run.mergeLine) } }
  }
  const decided = heldEnding(run)
  if (decided) {
    if (decided.call === 'stopped') return result('failed', 'cancelled')
    if (decided.call === 'failed') return { section: 'failed', label: 'failed', delivered: false, reason: { kind: 'failed', text: `${decided.words}${decided.failed?.tried.length ? `. Tried: ${decided.failed.tried.join('; ')}` : ''}.` } }
    if (decided.call === 'done' || decided.call === 'done-with-notes') {
      const state = f.state(run)
      const reviewable = state === 'done' && (run.check?.state === 'passed' || run.check?.state === 'others' || decided.call === 'done-with-notes' || !!run.files?.length)
      return result(state === 'done' ? (reviewable ? 'review' : 'resolved') : state, 'delivered', true)
    }
    return result('working', decided.call === 'orchestrator-helping' ? 'orchestrator checking' : 'working')
  }
  if (run.end?.kind === 'stopped') return result('failed', 'cancelled')
  // The orchestrator checked its work after it ended and confirmed it (thread_edit delivered, for this
  // very end): what it waited for or left unticked no longer holds. Its final report still decides below.
  const vouched = !!run.endedAt && run.deliveryConfirmed?.by === 'orchestrator' && deliveryConfirmedFor(run)
  const report = f.report?.(run) ?? run.summary
  // Its saved end no longer holds anything (workerEnd.ts endNoLongerHolds): an "incomplete" end (its plan says what is
  // open), or a pick-up hold on a run that sent its final report. Its plan, report and checks decide below.
  const staleEnd = endNoLongerHolds(run, looksLikeClosingReport(report))
  if (!vouched && f.dependency?.(run)) return result('awaiting', 'waiting for other work')
  // The orchestrator was asked to check an unfinished thread (workerEndCore.ts): not yours yet.
  if (run.end?.kind === 'failed' && run.end.phase === 'resuming' && run.end.asking) return result('working', 'orchestrator checking')
  // Waiting for usage (no account it can run on has room yet): it carries on by itself as soon as one has, so it is never
  // blocked or Needs help (no help ask, no card), even with a step it marked blocked before it stopped. Its row says
  // until when (workerEnd.ts endRowText).
  if (run.endedAt && run.end?.kind === 'failed' && run.end.phase === 'waitingUsage') return result('working', 'working')
  // A blocked end of a worker that is working again (woken by its own background work) no longer holds.
  if (run.plan?.milestones.some(m => m.state === 'blocked') || (run.end?.failure === 'blocked' && !!run.endedAt && !staleEnd)) {
    // The orchestrator is on it (src/main/threadRecoveryCore.ts: asked, at most twice): "being
    // checked", under Working, never Needs help. Only its "can't fix", its tries running out or a
    // block only you can clear (escalated at once) shows it blocked, with its help card.
    const checking = run.recovery?.state === 'waiting' || run.recovery?.state === 'trying'
    return checking ? result('working', 'being checked') : result('failed', 'blocked')
  }
  // A swap of workers (a handover, or Evani.App picking it back up) shows nowhere: plain working.
  if (handingOver(run, f.now) || stillGoing(run) ||(run.finishedElsewhere?.by === 'handedOn' && f.carryOnLive?.(run))) return result('working', 'working')
  if (!run.endedAt && run.help) return result(run.help.to === 'user' ? 'waiting' : 'working', 'asked for help')
  if (!run.endedAt) return result('working', 'working')
  if ((run.end && !staleEnd) || run.endedHow) return result('failed', 'failed or interrupted')
  // Open steps as the end-of-turn check counts them (workerEnd.ts unfinishedPlan: todo, active or
  // blocked). A step the worker marked skipped is its own decision (not needed, or left to a follow-up
  // after an update), as the plan bar, the help card and the delivery stage read it too: counting it
  // here put finished work in Pending action with "some plan steps still open" and none to name, which
  // no orchestrator try could clear. The passing check below still guards a skipped test step.
  if (unfinishedPlan(run.plan).length) return result('failed', 'unfinished')
  const sent = f.nextStepsSent?.(run) ?? []
  // A ✗ about the merge itself is the merge line's work while it holds the branch (mergeLine.ts unmetBeyondLine).
  if (!vouched && unmetBeyondLine(unmetTicks(report, run.check), run.mergeLine).some(t => !sent.length || !coveredLater(t, sent))) return result('failed', 'partly delivered')
  if (run.sentBack) return result('failed', 'needs changes')
  if (run.qq && (run.qq.stage !== 'passed' || run.qq.open.length > 0)) return result('failed', 'review incomplete')
  // Nothing is delivered without its final report. A confirmation for this very end
  // (src/main/deliveryConfirmCore.ts, or the orchestrator's thread_edit delivered) stands in for a
  // passing check, never for the report or anything above. The parent's delivery stage uses this
  // very rule (src/main/promptStagesRuntimeCore.ts), so the card and the stage always agree.
  if (!report?.trim()) return result('failed', 'delivery unconfirmed')
  const confirmed = deliveryConfirmedFor(run)
  if (!confirmed && (!run.check || !['passed', 'none'].includes(run.check.state) || (run.finishedElsewhere && run.finishedElsewhere.by !== 'commit'))) {
    const unconfirmed = result('failed', 'delivery unconfirmed')
    return awaitingChecks(run) ? { ...unconfirmed, awaitingChecks: true as const } : unconfirmed
  }
  const state = f.state(run)
  // Its work is checked but changed nothing in this project's own history (it worked in another
  // folder or copy, e.g. a separate worktree): still yours to review, not tidied away as "no changes".
  const reviewable = state === 'done' && (run.check?.state === 'passed' || run.check?.state === 'others' || (confirmed && !!run.deliveryConfirmed?.outside))
  return result(state === 'done' ? (reviewable ? 'review' : 'resolved') : state, 'delivered', true)
}

// Its delivery confirmed for its latest end (a confirmation made for an earlier end doesn't count).
export const deliveryConfirmedFor = (run: Pick<AgentRun, 'deliveryConfirmed' | 'endedAt'>): boolean =>
  !!run.deliveryConfirmed && !!run.endedAt && run.deliveryConfirmed.endedAt === run.endedAt

// Workers the prompt's record lists with no run anywhere in the project's saved list (it keeps only
// the newest RUNS_KEPT, while a prompt's workerIds only ever grow). One whose run is in the project
// but filed on another row (a continuation of a task begun under another prompt, so its thread mixes
// two prompts and gets a row of its own) is accounted for there, not gone.
export function goneWorkers(group: PromptGroup, f: Pick<PromptFacts, 'elsewhere'>): string[] {
  const seen = new Set(group.threads.flatMap(t => t.segments.map(r => r.id)))
  return group.submission?.workerIds?.filter(id => !seen.has(id) && !f.elsewhere?.(id)) ?? []
}

// Workers whose part of the request is really unaccounted for: the one rule the Threads card
// (promptProgress), the request's delivery stage (src/main/promptStagesRuntimeCore.ts) and the
// timeline all read, so they can't disagree about "Child <id> is missing". A gone worker is accounted
// for when a later worker carries its thread on (it handed over: the carry-on's own delivery decides),
// or when the whole finished request is older than the history still kept (historyAgedOut). One gone
// with nothing carrying its work on still counts as missing.
export function missingWorkers(group: PromptGroup, f: Pick<PromptFacts, 'elsewhere' | 'continued' | 'historyFrom'> & { now?: number }): string[] {
  const gone = goneWorkers(group, f)
  if (!gone.length || historyAgedOut(group, f)) return []
  const carried = new Set(group.threads.flatMap(t => t.segments.flatMap(r => (r.continues ? [r.continues] : []))))
  return gone.filter(id => !carried.has(id) && !f.continued?.(id))
}

// Why a request's listed helpers have no thread on its row, for Pending action's words (pendingAction.ts groupReasons):
// gone ones from a request older than the history still kept were cleared out with it (and which of them left a report
// on the request's own record); ones filed under another request's row (a carry-on of a thread started there); and
// whether the conversation closed before the orchestrator's reply finished. The owner's report (2026-11-11): twelve
// rows said only "I can't find the history of some of my helpers… None of my helpers delivered a result", though most
// of those helpers had reported and their records were simply older than the 300 the project keeps.
export function goneWhy(group: PromptGroup, f: Pick<PromptFacts, 'elsewhere' | 'continued' | 'historyFrom'> & { now?: number }): { cleared?: { total: number; reported: number }; elsewhere?: number; closed?: boolean } {
  const s = group.submission
  if (!s) return {}
  const seen = new Set(group.threads.flatMap(t => t.segments.map(r => r.id)))
  const gone = goneWorkers(group, f)
  const sent = s.sentAt ?? group.threads.reduce((min, t) => Math.min(min, ...t.segments.map(r => r.startedAt)), Infinity)
  const older = historyAgedOut(group, f) || (f.historyFrom !== undefined && (sent === Infinity || sent <= f.historyFrom))
  const cleared = older ? (historyAgedOut(group, f) ? gone : missingWorkers(group, f)) : []
  const reported = new Set(s.reportedWorkers ?? [])
  const elsewhere = (s.workerIds ?? []).filter(id => !seen.has(id) && !!f.elsewhere?.(id)).length
  return {
    ...(cleared.length ? { cleared: { total: cleared.length, reported: cleared.filter(id => reported.has(id)).length } } : {}),
    ...(elsewhere ? { elsewhere } : {}),
    ...(s.state === 'finished' && !s.replyFinished ? { closed: true } : {})
  }
}

// A project keeps only its newest RUNS_KEPT threads (src/main/activity.ts); older ones are dropped.
export const RUNS_KEPT = 300
// From when the saved list still holds every thread: the project's saved mark (ProjectActivity.historyFrom,
// nextHistoryFrom below), and, while the list is full, the start of the oldest thread still on it (anything
// older was dropped). The later of the two. Before the mark (owner's report 2026-10-31) this needed the list to
// be exactly full: a Stop that removed one thread left 299, every gone helper of an older request counted as
// lost again, and 129 long-finished requests came back to Pending action with "Worker history unavailable".
export function historyKeptFrom(runs: readonly Pick<AgentRun, 'startedAt'>[], saved?: number): number | undefined {
  const full = runs.length >= RUNS_KEPT ? runs.reduce((min, r) => Math.min(min, r.startedAt), Infinity) : undefined
  const marks = [saved, full].filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
  return marks.length ? Math.max(...marks) : undefined
}
// The saved mark after the list changed: it only moves forward. `kept`: the list as it is now (before a
// removal, so a full list's oldest start is remembered); `dropped`: threads just cut off its end (the
// newest start among them: a request sent before it may have lost a helper there).
export function nextHistoryFrom(saved: number | undefined, kept: readonly Pick<AgentRun, 'startedAt'>[], dropped: readonly Pick<AgentRun, 'startedAt'>[] = []): number | undefined {
  const marks = [saved, ...dropped.map(r => r.startedAt)].filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
  return historyKeptFrom(kept, marks.length ? Math.max(...marks) : undefined)
}
// Old and quiet: a finished request sent this long ago with no thread of it left on record (a request-only
// row) has nothing to look at and nothing waiting on it (the same day the orchestrator's stale list uses,
// requestRowCore.ts REQUEST_ROW_STALE_MS). It reads as history no longer kept, never as a help request.
// A request with some of its work still on record and a helper lost keeps showing it (supersededHelpers).
export const HISTORY_QUIET_MS = 24 * 3600_000
// A finished request from before the oldest thread still kept: its workers' history aged out of the
// saved list, it isn't lost. So is an old and quiet one (HISTORY_QUIET_MS), whatever the list holds.
// Nothing waits on it, so it never sits in Pending action for that (a worker gone from a newer request
// still does: missingWorkers above).
export function historyAgedOut(group: PromptGroup, f: Pick<PromptFacts, 'historyFrom'> & { now?: number }): boolean {
  const s = group.submission
  if (!s || s.state !== 'finished' || !s.replyFinished) return false
  // Older records have no sentAt: their oldest kept worker stands in (none kept: older than them all).
  const sent = s.sentAt ?? group.threads.reduce((min, t) => Math.min(min, ...t.segments.map(r => r.startedAt)), Infinity)
  if (f.now !== undefined && !group.threads.length && (sent === Infinity || f.now - sent >= HISTORY_QUIET_MS)) return true
  if (f.historyFrom === undefined) return false
  return sent === Infinity || sent <= f.historyFrom
}

// Tasks archived while others in the group are still on: tidied away, so they no longer count
// (not blocked, not needing action, not holding Delivery). A group of archived tasks only counts them all.
// Only threads still on count; so do ones a later task hasn't replaced (replacedThreads).
export const countedThreads = (group: PromptGroup): ThreadGroup<AgentRun>[] => {
  const on = group.threads.filter(t => !t.head.archived)
  const replaced = replacedThreads(on)
  const left = replaced.size ? on.filter(t => !replaced.has(t.head.id)) : on
  return left.length ? left : group.threads
}

// Tasks of one request that ended without delivering and that a later task took on: the same task, started after that
// one ended, by a worker not linked as its carry-on (the orchestrator started the task again by hand). The later one's
// outcome is that task's outcome, so the failed one no longer holds the request's shared review or its row, as a
// carry-on's first worker doesn't. Report 0ad1b492: "Child <id> is failed" on a worker nothing would ever finish.
// A failed end that no longer holds (its work was delivered: workerEnd.ts endNoLongerHolds) isn't replaced by anything;
// an "unfinished" end with steps still open is no delivery, so a later run of the task does replace it.
// By id first: a later run with the same task id (StartIds.taskId, which a carry-on, a resume, a restart and a start
// naming the task all keep) started after this one is that task's run now, whatever its words and however this one
// ended (report 2026-11-04, Evani.Dev "Procedural realism pass": request_review answered "Child <id> is failed" with the
// id of the task's own earlier run, cut off part-way and started again, so the review could never start). Only one
// copy of a task runs at a time (startPacket.ts liveCopyOf), so the earlier one has ended; one still running isn't replaced.
// Head id: the id of the later thread's head.
export function replacedThreads(threads: readonly ThreadGroup<AgentRun>[]): Map<string, string> {
  const out = new Map<string, string>()
  if (threads.length < 2) return out
  const wording = (t: string | undefined) => (t ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  const taskIds = (t: ThreadGroup<AgentRun>) => new Set(t.segments.flatMap(s => s.start?.taskId ? [s.start.taskId] : []))
  for (const t of threads) {
    const r = t.head
    if (!r.endedAt || r.paused) continue
    // Its recorded carrier (src/shared/carriedOn.ts) took it on: the carrier's thread speaks for its work.
    const by = r.carriedOnBy?.id
    const carrier = by ? threads.find(o => o !== t && o.segments.some(s => s.id === by)) : undefined
    if (carrier) { out.set(r.id, carrier.head.id); continue }
    const ids = taskIds(t)
    const sameTask = ids.size ? threads.find(o => o !== t && !o.head.archived && o.segments[0].startedAt > r.startedAt && [...taskIds(o)].some(id => ids.has(id))) : undefined
    if (sameTask) { out.set(r.id, sameTask.head.id); continue }
    const ended = r.end?.kind === 'failed' || r.end?.kind === 'stopped' || (!r.end && !!r.endedHow)
    const holdsNothing = endNoLongerHolds(r, looksLikeClosingReport(r.summary)) && !(r.end?.failure === 'incomplete' && unfinishedPlan(r.plan).length)
    if (!ended || holdsNothing || !wording(r.task)) continue
    const later = threads.find(o => o !== t && !o.head.archived && wording(o.segments[0].task) === wording(r.task) && o.segments[0].startedAt >= r.endedAt!)
    if (later) out.set(r.id, later.head.id)
  }
  return out
}
// The same for one thread's latest worker, from the project's runs (the help desk: Needs help is by thread).
export function replacedTask(runs: readonly AgentRun[], run: AgentRun): boolean {
  const sid = run.submittedRequest?.submissionId
  if (!sid || !run.endedAt) return false
  return replacedThreads(groupThreads([...runs]).filter(t => t.segments.some(s => s.submittedRequest?.submissionId === sid))).has(run.id)
}

// One rule with the request's review (promptStagesRuntimeCore.ts): a task that ended and only waits on that review has
// delivered. Its open review step or its "blocked" end is the review's wait, so it isn't Pending action of its own, and
// nobody is asked to repair a thread whose work is done (report 0ad1b492: the ladder ran to rung 3 and stopped one).
export function childProgressIn(stages: Pick<PromptStageView, 'onReview'> | undefined, run: AgentRun, f: PromptFacts): ReturnType<typeof childProgress> {
  if (!run.endedAt || !stages?.onReview?.includes(run.id) || f.paused(run)) return childProgress(run, f)
  const state = f.state(run)
  return { section: state === 'done' ? 'review' : state, label: 'delivered', delivered: true }
}

// The group's own request's threads: all of them, except jobs of other requests the topic grouping
// joined in (guests).
export const hostThreads = (group: PromptGroup): ThreadGroup<AgentRun>[] =>
  group.guests?.length ? group.threads.filter(t => !group.guests!.includes(t.id)) : group.threads

// The request record whose stages, state and workers decide the group. A topic group whose own
// request's jobs are all archived holds only other requests' jobs that are still on: that request is
// archived, as the orchestrator's own check (by request, threadOverview.ts) sees it, so its open
// stages, its state and its listed workers no longer hold anyone. Before this, a finished job joined
// to such a group sat under Working with "Delivery being checked" that nothing ever checked (owner's
// report 2026-10-25: "Full check before next update").
export function ownSubmission(group: PromptGroup): SentMessageView | undefined {
  if (!group.submission) return undefined
  if (group.guests?.length && !hostThreads(group).some(t => !t.head.archived)) return undefined
  const stages = rowStages(group.submission.stages, group.apart)
  return stages === group.submission.stages ? group.submission : { ...group.submission, stages }
}

// The request's delivery stage as one row of the Threads tab sees it. The stage is worked out for the
// whole request (src/main/promptStagesCore.ts); when topicGroups set one of its jobs apart into a row
// of its own, a job that isn't delivered (its stage says "Child <id> is paused." / running / blocked /
// failed / cancelled) shows that in its own row, so its lines don't hold this row open. Before this, a
// finished, committed job sat under Working at "6 of 7" with "Delivery — being checked by the
// orchestrator (Child … is paused.)" that nothing ever checked: the orchestrator checks a request only
// once every job of it has delivered (owner's report 2026-10-26, Broadside3D "sails don't match the
// wind direction", whose request also held an unrelated job cut off by an app close).
// A delivered job set apart keeps its lines here (the orchestrator's check of the request covers them),
// and so does every line about the request as a whole, a missing worker or a decision of yours.
// Display only: the saved stage record is never changed, so rows already stuck read right on load.
const CHILD_LINE = /^Child (\S+) /
const CHILD_UNDELIVERED = /^Child (\S+) is (?:queued|running|paused|blocked|failed|cancelled)\.$/
export function rowStages(stages: PromptStageView | undefined, apart: readonly string[] | undefined): PromptStageView | undefined {
  if (!stages || stages.complete || !apart?.length) return stages
  const elsewhere = new Set(stages.blockers.flatMap(b => {
    const id = CHILD_UNDELIVERED.exec(b)?.[1]
    return id && apart.includes(id) ? [id] : []
  }))
  if (!elsewhere.size) return stages
  const blockers = stages.blockers.filter(b => !elsewhere.has(CHILD_LINE.exec(b)?.[1] ?? ''))
  return { ...stages, blockers, complete: blockers.length === 0, total: Math.max(stages.delivered, stages.total - elsewhere.size) }
}
// The group as its own request's record decides it (ownSubmission): the same group otherwise.
export const asDecided = (group: PromptGroup): PromptGroup => {
  const s = ownSubmission(group)
  return s === group.submission ? group : { ...group, submission: s }
}
// "Being checked" counts only the request's own jobs (threadRecovery.ts deliveryCheckOpen): the
// orchestrator's check looks at a request's own jobs, never at another request's job shown with it.
export const ownDeliveryCheckOpen = (group: PromptGroup): boolean => deliveryCheckOpen(hostThreads(group).map(t => t.head))

// The orchestrator may still hand out tasks for this request: its turn hasn't ended (queued,
// running or replacing, no "reply finished" mark) and not every task it started has ended. One
// rule with the delivery stage (promptStagesRuntimeCore.ts work, dispatch): a closed or moved
// conversation, a removed request, a card answer saved as its own request or a forwarded message
// can end without the mark, and every task having ended then closes it (2026-10-24).
export function dispatchOpen(group: PromptGroup, f: Pick<PromptFacts, 'paused' | 'elsewhere' | 'continued' | 'historyFrom'> & { now?: number }): boolean {
  const s = group.submission
  if (!s || !['queued', 'running', 'replacing'].includes(s.state) || s.replyFinished) return false
  if (s.state === 'queued' || s.stages?.blockers.includes('Child launches are still pending.')) return true
  const heads = countedThreads(group).map(t => t.head)
  return !(heads.length && !missingWorkers(group, f).length && heads.every(r => !!r.endedAt && !r.paused && !f.paused(r)))
}

// The group's ✓ on Ready for review: each delivered child still waiting for your look is marked
// Verified when it changed files, Resolved when it didn't. Undelivered, already marked or
// already settled children are left alone, so the ✓ never stands in for the delivery gate.
export function groupReviewMarks(group: PromptGroup, f: PromptFacts, hasFiles: (run: AgentRun) => boolean, marked: (run: AgentRun) => boolean): { run: AgentRun; mark: 'verified' | 'resolved' }[] {
  const stages = !!ownSubmission(group)?.stages
  return countedThreads(group).flatMap(t => {
    const run = t.head
    const p = childProgressIn(ownSubmission(group)?.stages, stages ? { ...run, qq: undefined } : run, f)
    if (!p.delivered || p.section !== 'review' || marked(run)) return []
    return [{ run, mark: hasFiles(run) ? 'verified' as const : 'resolved' as const }]
  })
}

export function promptProgress(shown: PromptGroup, f: PromptFacts) {
  // Another request's jobs shown here are judged without this request's stages once its own are archived (ownSubmission).
  const group = asDecided(shown)
  const stages = group.submission?.stages
  const children = countedThreads(group).map(t => childProgressIn(stages, stages ? { ...t.head, qq: undefined } : t.head, f))
  const counts = new Map<string, number>()
  for (const child of children) counts.set(child.label, (counts.get(child.label) ?? 0) + 1)
  const delivered = children.filter(c => c.delivered).length
  const s = group.submission
  // Workers that aged out of the saved list (historyAgedOut) aren't missing: nothing waits on them.
  const agedOut = historyAgedOut(group, f) && goneWorkers(group, f).length > 0
  // Gone workers whose thread a later worker carries on aren't missing either (missingWorkers).
  const missing = missingWorkers(group, f).length
  const why = goneWhy(group, f)
  const coordinating = dispatchOpen(group, f)
  // With cards known, only an open one puts the prompt under "Waiting on you"; a child that reads as
  // waiting without one (a running worker's help line) is still working.
  // Stage 5 S1: a task whose recorded wait is for you puts the request under Waiting for you, linked to the card that
  // wait names (an orchestrator's decision card for this request), or to the question itself when there is no card.
  const youWait = children.map(c => c.wait).find((w): w is Extract<WaitFor, { kind: 'you' }> => w?.kind === 'you')
  const card = (f.card ? f.card(group) : undefined) ?? (youWait?.cardId ? { id: youWait.cardId, question: youWait.question } : undefined)
  const waitingChild = children.some(c => c.section === 'waiting')
  let section: PromptSection
  if (f.card ? !!card || !!youWait : waitingChild) section = 'waiting'
  else if (children.some(c => c.section === 'working') || coordinating || waitingChild) section = 'working'
  else if (children.some(c => c.section === 'failed') || s?.state === 'failed') section = 'failed'
  // Only waiting for other work (the rest delivered): Waiting, not Needs help.
  else if (children.some(c => c.section === 'awaiting') && !missing && children.every(c => c.section === 'awaiting' || c.delivered)) section = 'awaiting'
  else if (!children.length) section = s?.replyFinished && !missing ? 'resolved' : 'failed'
  else if (missing || children.some(c => !c.delivered)) section = 'failed'
  else if (children.every(c => c.section === 'committed')) section = 'committed'
  else if (children.every(c => c.section === 'resolved')) section = 'resolved'
  else if (children.every(c => ['verified', 'committed', 'resolved'].includes(c.section))) section = 'verified'
  else section = 'review'
  // Stage 5 S5 (jobs.endings on): every task's ending decided by Evani.App from its record: delivery evidence needs no
  // orchestrator's check (DELIVERY-021), so only the request's own stages of yours or its review hold the row.
  const allDecided = children.length > 0 && countedThreads(group).every(t => !!heldEnded(t.head))
  const stagesHeld = allDecided && stages && !stages.complete ? { ...stages, blockers: stages.blockers.filter(b => stageBlockerKind(b) !== 'evidence') } : stages
  const sharedPending = stages && !stages.complete && (children.length || stages.qq !== 'off' || stages.concept === 'pending' || stages.concept === 'rejected' || stages.research === 'pending')
  // The whole group decides: a finished-looking group with a parent step still open isn't Ready for review (src/shared/groupSection.ts).
  const childSection = section
  // "Being checked" from the moment a delivery block appears, until the orchestrator gives up (threadRecovery.ts deliveryCheckOpen).
  section = groupSection(section, stagesHeld, children.length > 0, !allDecided && ownDeliveryCheckOpen(group))
  // Under its own key, or the same request's key from another account (archiveKey.ts: an account move renames it).
  const archive=archiveFor(f.archives,group.id)
  // You edited the prompt after archiving it: a new instruction of yours, so it's back.
  const revised=!!archive&&s!==undefined&&s.revision>(archive.revision??0)
  // New work for it since: a task of its own request, not archived itself, that began after the archive (a brand-new
  // helper the orchestrator started for it) or was brought back on purpose since (Restore, thread_restore, your own
  // message to it: threadTidyCore.ts restoreThread marks restoredAt). Never a late end or report, a helper woken again
  // in Archived or a carry-on of an archived thread (they keep their archive: src/shared/ownerArchive.ts), nor another
  // request's job the topic grouping shows here (owner's report 2026-11-07: archived jobs came back "every now and again").
  const at=archive?.at??Infinity
  const resumed=hostThreads(group).some(t=>!t.head.archived&&(t.segments[0].startedAt>at||(t.head.restoredAt??0)>at)) || revised
  // Your own Archive click is absolute (src/shared/ownerArchive.ts): nothing that starts, ends or
  // works on afterwards brings it back, only your Restore. So is a group whose every task you archived
  // (its key can change when the topic re-sort regroups it).
  const byYou=!revised&&(!!archive?.byUser||group.threads.length>0&&group.threads.every(t=>!!t.head.archived?.byUser))
  // Every one of its threads archived: what an archived thread does meanwhile (woken again, waiting, ending) happens
  // quietly in Archived, so it never brings the row back; only work outside the archive (a thread that isn't) does.
  const allArchived=group.threads.length>0&&group.threads.every(t=>!!t.head.archived)
  const liveWork=!allArchived&&children.some(c=>c.section==='working'||c.section==='waiting'||c.section==='awaiting')
  // Your Archive wins over a "coordinating" left over from an orchestrator that has gone (the
  // archive refuses while one is running, src/main/promptArchiveCore.ts).
  if (byYou||!resumed&&!liveWork&&(archive||!coordinating&&children.length&&allArchived)) section = 'archived'
  // Pending action: exactly what the request waits for (each helper's own reason, then the request's own).
  const reasons = section === 'failed'
    ? distinctReasons([
        ...children.flatMap(c => (c.reason && (c.section === 'failed' || c.section === 'awaiting') ? [c.reason] : [])),
        ...groupReasons({ failed: s?.state === 'failed', missing, ...why, childCount: children.length, childReasons: children.flatMap(c => (c.reason ? [c.reason] : [])), blockers: stages?.blockers, reviewNotRun: !!stages?.blockers.some(qqNotRunBlocker), qq: stages?.qq, qqBlocked: stages?.qqBlocked })
      ])
    : []
  const lifecycle = s?.state === 'queued' ? 'queued' : coordinating ? 'coordinating' : s?.state === 'failed' ? 'request failed' : ''
  const details = [...counts].filter(([label]) => label !== 'delivered').map(([label, n]) => `${n} ${label}`)
  if (lifecycle) details.push(lifecycle)
  // Stopped by you or its orchestrator, nothing of it running (src/shared/jobStop.ts): said on the row.
  if (stages?.stopped) details.push(jobStopWords(stages.stopped.by))
  if (missing) details.push(why.cleared?.total ? 'helper records cleared with older history' : 'worker history unavailable')
  if (agedOut && children.length) details.push('older worker history no longer kept')
  // Per-child diagnostics belong in the thread; the compact parent already
  // shows delivered/blocked counts. Keep shared-stage blockers visible.
  // "Parent QQ is capped." only once every task has finished (src/shared/cappedReview.ts).
  const heads = countedThreads(group).map(t => t.head)
  if (stages && !stages.complete && children.length) details.push(...stages.blockers.filter(reason => !reason.startsWith('Child ') && capWordShown(reason, heads, f.paused)))
  const summary = children.length
    ? [`${delivered} of ${children.length}${missing ? ' known' : ''} tasks delivered`, ...details].join(' · ')
    : missing ? (why.cleared?.total ? 'Helper records cleared with older history' : 'Worker history unavailable') : why.elsewhere && !agedOut ? "Helper's work shown under another request" : agedOut ? 'Reply finished · worker history no longer kept' : lifecycle || (sharedPending ? stages!.blockers.join(' · ') : s?.replyFinished ? 'Reply finished · no child agents' : 'Closed · delivery unconfirmed')
  // An unavailable history or an open delegation turn leaves the overall scope
  // unknown. Never paint a full parent bar merely because the visible children ended.
  const indeterminate = !!missing || (!!coordinating && delivered === children.length) || !!(stages && !stages.complete && delivered === children.length && children.length)
  // childSection: where its tasks alone would put it (the delivery-block check reads it).
  // Every one of its jobs is paused on its own: the group header gets the same "on hold" look as the rows.
  const paused = children.length > 0 && children.every(c => c.label === 'paused')
  // Moved out of Pending action by Evani.App itself (src/main/requestRowCore.ts agedOutRequestRows):
  // under Archived its Retry stays, as it was in Pending action.
  const autoArchived = section === 'archived' && !byYou && !!archive?.auto
  // Under Pending action only because tasks still wait for their checks (childProgress awaitingChecks),
  // with nothing really wrong: no missing worker, no failed request, and every other task delivered or
  // only waiting for other work. The Delivery stage reads it as waiting for checks (promptTimeline.ts).
  const checksPending = section === 'failed' && !missing && s?.state !== 'failed' && children.some(c => c.awaitingChecks)
    && children.every(c => c.delivered || c.awaitingChecks || c.section === 'awaiting')
  return { section, childSection, delivered, total: children.length, summary, indeterminate, paused, reasons, ...(section === 'waiting' && card ? { card } : {}), ...(autoArchived ? { autoArchived } : {}), ...(checksPending ? { awaitingChecks: true as const } : {}) }
}
