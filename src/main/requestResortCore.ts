// The load-time re-sort of helpers one launch split across two requests (activity.ts load). Pure:
// tests/requestResort.test.mjs.
//
// Before the launch-binding fix (completionRequestCore.ts partOfWork, 2026-10-23), helpers the
// orchestrator started together for one piece of work could each be matched to a different request
// by their words alone: "Faster, fail-safe update pipeline: build while the old app keeps running"
// went to an old request whose pasted 7,700-character handover shared six words with it, while its
// sibling "… affected-only tests and Vite 8 trial", started 17 s later, went to the research request
// it came from. The Threads tab then showed the work in two groups, and the old request's finished
// jobs sat under Working with the stray helper.
//
// What moves, and only this: a series (the same "Lead: …" before the colon, so seriesKey) started
// within STARTED_TOGETHER_MS of each other, filed under more than one request. It goes to the
// request of a thread started up to PART_OF_WORK_MS before it whose whole work its lead names (the
// research it was picked from), when that request is one of theirs; else to its first task's request
// (the launch rule servedRequest already had). Never to a third request, never an archived thread or a
// row archived by anyone, and never a run moved once already. Each moved run keeps the request it had
// in requestMovedFrom: putting that back undoes it (and the record stops it being moved again).
import type { AgentRun } from '../shared/types'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { groupThreads, type ThreadGroup } from '../shared/threadChain'
import { promptKey } from '../shared/promptGroups'
import { inKeySet } from '../shared/archiveKey'
import { seriesKey, taskLead } from '../shared/requestMatch'
import { PART_OF_WORK_MS, sameWork } from './completionRequestCore'

export const STARTED_TOGETHER_MS = 15 * 60_000
// Only recent work is looked at: older rows have long been reviewed as they are.
export const RESORT_WINDOW_MS = 7 * 24 * 3600_000
export const RESORT_WHY = 'Started together with the other helpers of this piece of work; rejoined their request.'

const requestOf = (t: ThreadGroup<AgentRun>): SubmittedRequest | undefined => t.segments.find((s) => s.submittedRequest)?.submittedRequest ?? undefined
const sameRequest = (a: SubmittedRequest | null | undefined, b: SubmittedRequest | null | undefined) => !!a && !!b && promptKey(a) === promptKey(b)

export interface ResortMove { runId: string; from: SubmittedRequest; to: SubmittedRequest }

// `archived`: the row keys (promptKey) archived in the Threads tab (project.promptArchives). Changes
// `runs` in place and returns what moved.
export function resortSplitSeries(runs: AgentRun[], now: number, archived: ReadonlySet<string> = new Set()): ResortMove[] {
  const threads = groupThreads(runs).filter((t) => now - t.segments[0].startedAt <= RESORT_WINDOW_MS)
  // A thread whose helper was filed by id (Stage 5 S3, jobs.binding on: AgentRun.start) is never moved by words:
  // a restart never changes a helper's request (WORKERS-106).
  const held = (t: ThreadGroup<AgentRun>) => {
    const r = requestOf(t)
    // (Nor one the orchestrator filed under a job or task by id, in shadow too: activity.ts byName.)
    return !r || t.segments.some((s) => s.archived || s.requestMovedFrom || s.start?.mode === 'on' || s.start?.by === 'named-job' || s.start?.by === 'named-task') || inKeySet(archived, promptKey(r))
  }
  // Each series, oldest first.
  const bySeries = new Map<string, ThreadGroup<AgentRun>[]>()
  for (const t of [...threads].sort((a, b) => a.segments[0].startedAt - b.segments[0].startedAt)) {
    const key = seriesKey(t.segments[0].task)
    if (!key || !requestOf(t)) continue
    bySeries.set(key, [...(bySeries.get(key) ?? []), t])
  }
  const moves: ResortMove[] = []
  for (const list of bySeries.values()) {
    // Started together: each within STARTED_TOGETHER_MS of the one before.
    const batches: ThreadGroup<AgentRun>[][] = []
    for (const t of list) {
      const last = batches.at(-1)
      if (last && t.segments[0].startedAt - last.at(-1)!.segments[0].startedAt <= STARTED_TOGETHER_MS) last.push(t)
      else batches.push([t])
    }
    for (const batch of batches) {
      const requests = batch.map(requestOf)
      if (batch.length < 2 || requests.every((r) => sameRequest(r, requests[0]))) continue
      const start = batch[0].segments[0].startedAt
      const lead = taskLead(batch[0].segments[0].task)
      // The thread whose work the lead names, newest first, in one of the batch's own requests.
      const named = !lead ? undefined : threads
        .filter((t) => !batch.includes(t) && t.segments[0].startedAt <= start && start - t.segments[0].startedAt <= PART_OF_WORK_MS && sameWork(lead, t.segments[0].task))
        .sort((a, b) => b.segments[0].startedAt - a.segments[0].startedAt)
        .map(requestOf)
        .find((r) => requests.some((x) => sameRequest(x, r)))
      const to = named ?? requests[0]!
      if (inKeySet(archived, promptKey(to))) continue
      for (const t of batch) {
        const from = requestOf(t)!
        if (sameRequest(from, to) || held(t)) continue
        for (const s of t.segments) {
          if (!sameRequest(s.submittedRequest, from)) continue
          s.requestMovedFrom = { from: s.submittedRequest ?? null, at: now, why: RESORT_WHY }
          s.submittedRequest = { ...to }
        }
        moves.push({ runId: t.segments[0].id, from, to })
      }
    }
  }
  return moves
}
