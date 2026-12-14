// The owner's own Archive is absolute. An archive the owner starts themselves (the Threads tab's
// Archive on a row or a group: threads:archivePrompt, src/main/threadTidy.ts setPromptArchived with
// byUser) is saved with `byUser`, and from then on nothing automatic brings it back: not a check-in,
// a delivery or QQ gate, a finished follow-up, a commit-state change, a help notice, a stale sweep
// or the topic re-sort. Only the owner's own Restore does. A helper still running when it is archived
// is told to wrap up, and the archive lands once it stops (src/main/closingArchiveCore.ts: "Closing…",
// at most 30 s, then it is stopped); new work started for it later (a carry-on, a fresh worker for the
// same request) joins it in Archived. Nothing is deleted or reverted, and the approved release still
// commits its files.
//
// The orchestrator's own archive tools never set it (threadTidyTool.ts, threadRepair.ts): they keep
// their safety refusals, and they can't restore what the owner archived.
//
// Every other archive holds too (owner's report 2026-11-07: "Every now and again, I see archived and committed Jobs,
// come back. That shouldn't happen."). An archive by the orchestrator (thread_archive), Evani.App's tidy, a stop or the
// aged-out sweep used to be undone by background events: a helper woken again (a custom tab's next round, its own turn
// re-fired, a message from the orchestrator) or a fresh helper carrying its thread on cleared it (activity.ts), and a
// late end of one of its helpers counted as the row picked up again (promptGroups.ts). Now any archive stays until a
// deliberate restore: the owner's Restore, the orchestrator's thread_restore, the owner's Try again (it restores
// first), an edit of the request, or the owner's own message to the thread (queue.ts sendToThread). What runs
// meanwhile works on quietly in Archived, as for the owner's own archive. Only the owner's own keeps its one extra
// rule: only the owner can restore it (OWNER_ARCHIVE_RESTORE_REFUSAL). A brand-new helper for a request someone
// other than the owner archived is new work and shows (the row's own archive doesn't take it in).

import type { AgentRun, Project, ThreadArchive } from './types'
import { promptKey } from './promptGroups'
import { archiveFor } from './archiveKey'

type Archived = Pick<AgentRun, 'archived'>

export const ownerArchived = (run: Archived | undefined): boolean => !!run?.archived?.byUser

// Said when an agent tries to restore what the owner archived (thread_restore).
export const OWNER_ARCHIVE_RESTORE_REFUSAL = 'The owner archived it themselves, so only they can bring it back (Restore in the Threads tab).'

// The archive a newly started run takes on: the owner's archive of the thread it carries on (any of
// its workers), else of its request. Undefined: it isn't owner-archived work.
// `others`: the project's saved runs. A fresh helper that repeats work the owner archived (the same task
// for the same request, or with no request at all, e.g. a check or a 5 Whys started again by the
// orchestrator under a new id) is that work again, not a new incident: it joins it in Archived too.
// A new request of the owner's is new work whatever its words (a different request id).
export function inheritedOwnerArchive(
  run: Pick<AgentRun, 'submittedRequest'> & Partial<Pick<AgentRun, 'task' | 'id'>>,
  thread: readonly Archived[] | undefined,
  promptArchives: Project['promptArchives'],
  others?: readonly Pick<AgentRun, 'id' | 'archived' | 'task' | 'submittedRequest'>[]
): ThreadArchive | undefined {
  const own = thread?.find(ownerArchived)?.archived
  if (own) return { ...own }
  const r = run.submittedRequest
  const group = r ? archiveFor(promptArchives, promptKey(r)) : undefined
  if (group?.byUser) {
    const { revision: _revision, ...archive } = group
    return { ...archive }
  }
  const repeat = repeatOfOwnerArchived(run, others)
  return repeat ? { ...repeat } : undefined
}

// The archive a newly started run takes on, whoever archived what it carries on: the owner's (as above) first, else the
// archive of the thread it carries on as that thread shows (its latest worker's), else the owner's archive of its
// request or of work it repeats. A carry-on of an archived thread is that thread's work: it joins it in Archived.
export function inheritedArchive(
  run: Pick<AgentRun, 'submittedRequest'> & Partial<Pick<AgentRun, 'task' | 'id'>>,
  thread: readonly Archived[] | undefined,
  promptArchives: Project['promptArchives'],
  others?: readonly Pick<AgentRun, 'id' | 'archived' | 'task' | 'submittedRequest'>[]
): ThreadArchive | undefined {
  const own = thread?.find(ownerArchived)?.archived
  if (own) return { ...own }
  const shown = thread?.length ? thread[thread.length - 1].archived : undefined
  if (shown) return { ...shown }
  return inheritedOwnerArchive(run, thread, promptArchives, others)
}

// The same piece of work in plain terms: its task words without case, spacing or end punctuation.
export const sameWork = (a: string | undefined, b: string | undefined): boolean => {
  const n = (s: string | undefined) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?…:;,]+$/, '').trim()
  return !!n(a) && n(a) === n(b)
}

export const REPEAT_WINDOW_MS = 3 * 24 * 3600_000

// The owner's archive of earlier work this run repeats (same task, same request or none), else undefined.
export function repeatOfOwnerArchived(
  run: Pick<AgentRun, 'submittedRequest'> & Partial<Pick<AgentRun, 'task' | 'id'>>,
  others: readonly Pick<AgentRun, 'id' | 'archived' | 'task' | 'submittedRequest'>[] | undefined,
  now = Date.now()
): ThreadArchive | undefined {
  if (!run.task || !others?.length) return undefined
  const sub = run.submittedRequest?.submissionId
  // With no request to tie them, only a repeat soon after your archive is the same incident: a routine job
  // with the same title weeks later (a check before an update) is new work.
  const recent = (o: Pick<AgentRun, 'archived'>) => !!sub || now - (o.archived?.at ?? 0) <= REPEAT_WINDOW_MS
  const hit = others.find((o) => o.id !== run.id && ownerArchived(o) && (o.submittedRequest?.submissionId ?? undefined) === (sub ?? undefined) && sameWork(o.task, run.task) && recent(o))
  return hit?.archived ? { ...hit.archived } : undefined
}
