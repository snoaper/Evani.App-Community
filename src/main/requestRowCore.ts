// Request-only rows in the Threads tab: a request whose helpers never started (or whose history
// is gone) has a row but no thread. list_threads shows it as "request:<submission id>". These pure
// rules let the orchestrator's thread_archive / threads_archive / thread_restore / threads_list_stale
// reach it, through the same record the tab's own archive uses (threadTidy.ts setPromptArchived).
// Archiving only hides the row (project.promptArchives); nothing is deleted. Tests: tests/requestRow.test.mjs.

import { archiveFor } from '../shared/archiveKey'
import { goneWorkers, historyAgedOut, historyKeptFrom, promptGroups, promptProgress, type PromptGroup } from '../shared/promptGroups'
import { openCardFor } from '../shared/waitingOnYou'
import { REQUEST_ROW_PREFIX, type OverviewFacts } from '../shared/threadOverview'
import type { StaleEntry } from './threadTidyCore'
import { endAlreadyHandled } from '../shared/workerEnd'

export const REQUEST_ROW_STALE_MS = 24 * 3600_000 // finished or abandoned this long ago: listed as stale
export const REQUEST_ROW_GRACE_MS = 2 * 60_000 // a request sent a moment ago may still be starting helpers

export interface RequestRowFacts extends Pick<OverviewFacts, 'projectId' | 'folder' | 'now' | 'runs' | 'historyFrom' | 'asks' | 'submissions' | 'archives'> {
  pausedJobs?: ReadonlySet<string>
  pausing?: boolean // this project's work is being paused or resumed
}

// "request:<id>" exactly as list_threads gives it, or the bare id.
export function requestRowIdOf(raw: string): string | null {
  const id = String(raw ?? '').trim()
  const bare = id.startsWith(REQUEST_ROW_PREFIX) ? id.slice(REQUEST_ROW_PREFIX.length).trim() : id
  return bare || null
}

const sentAt = (g: PromptGroup) => g.submission?.sentAt ?? 0

// Rows with a request and no thread on record.
export function requestOnlyGroups(f: RequestRowFacts): PromptGroup[] {
  return promptGroups([...f.runs], [...f.submissions], f.projectId, f.folder).filter((g) => !!g.request && !g.split && !g.threads.length)
}

// Why this request still has work that must stay as it is, or null.
function liveWhy(g: PromptGroup, f: RequestRowFacts): string | null {
  const s = g.submission
  const age = f.now - sentAt(g)
  if (f.pausing) return "This project's work is being paused or resumed."
  for (const id of s?.workerIds ?? []) {
    const r = f.runs.find((x) => x.id === id)
    if (!r || r.archived) continue
    if (f.pausedJobs?.has(id) || (!r.endedAt && r.paused)) return "A helper of it is paused and waits for Resume."
    if (!r.endedAt) return "A helper of it is still working."
  }
  if (g.request && openCardFor(f.asks as any, f.projectId, [], g.request)) return "It's waiting on the user (an open question or card)."
  if (s && ['queued', 'running', 'replacing'].includes(s.state) && !s.replyFinished && age < REQUEST_ROW_STALE_MS) return "The orchestrator is still working on it."
  return null
}

export interface RequestRowDecision {
  archive: { id: string; key: string; title: string }[] // key: the tab row (setPromptArchived)
  refused: { id: string; title?: string; why: string }[]
}

const titleOf = (g: PromptGroup) => (g.submission?.brief?.title || g.submission?.title || g.request?.text || 'Your request').replace(/\s+/g, ' ').trim().slice(0, 160)

// Which of `ids` name a request-only row (the list's "request:<id>" or the bare id) that may be archived now.
// `claimed` ids (real threads) are left to the thread path.
export function decideRequestRowArchive(f: RequestRowFacts, ids: readonly string[]): RequestRowDecision {
  const out: RequestRowDecision = { archive: [], refused: [] }
  const groups = requestOnlyGroups(f)
  const done = new Set<string>()
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    const bare = requestRowIdOf(id)
    const g = bare && groups.find((x) => x.request!.submissionId === bare)
    if (!g) {
      out.refused.push({ id, why: "There's no thread with that id in this project." })
      continue
    }
    if (done.has(g.id)) continue
    done.add(g.id)
    const title = titleOf(g)
    if (archiveFor(f.archives, g.id)) {
      out.refused.push({ id, title, why: "It's already archived (thread_restore brings it back)." })
      continue
    }
    const why = liveWhy(g, f)
    if (why) {
      out.refused.push({ id, title, why: `${why} It stays in the list.` })
      continue
    }
    if (f.now - sentAt(g) < REQUEST_ROW_GRACE_MS) {
      out.refused.push({ id, title, why: 'It was only just sent. Try again in a couple of minutes.' })
      continue
    }
    out.archive.push({ id: `${REQUEST_ROW_PREFIX}${g.request!.submissionId}`, key: g.id, title })
  }
  return out
}

// ---- A whole request row that has threads (a finished or no longer needed job in Pending action) ----
// list_threads gives each thread its row as tabRow (the request's key); "request:<submission id>"
// or that key names the whole row. Archiving it is the Threads tab's own prompt archive
// (threadTidy.ts setPromptArchived, never as the owner's click): every thread of it moves to
// Archived with its history, its escalation and "couldn't finish" cards settle, and the uncommitted
// files stay on disk. Refused only for work that is really live or a question only the user can
// answer; a failed, unfinished or escalated thread is exactly what this tidies.

// Rows with a request and at least one thread.
export function requestGroups(f: RequestRowFacts): PromptGroup[] {
  return promptGroups([...f.runs], [...f.submissions], f.projectId, f.folder).filter((g) => !!g.request && !g.split && g.threads.length > 0)
}

// The request row an id names: "request:<id>", the bare submission id, or the row key (tabRow).
export function requestGroupOf(groups: readonly PromptGroup[], raw: string): PromptGroup | undefined {
  const id = String(raw ?? '').trim()
  if (!id) return undefined
  const bare = requestRowIdOf(id)
  return groups.find((g) => g.id === id || g.request!.submissionId === bare)
}

// Cards that are only "it finished" news, settled by the archive (threadRepairCore.ts CARD_SOURCES).
const NEWS: readonly string[] = ['ready', 'report', 'failed']

function groupLiveWhy(g: PromptGroup, f: RequestRowFacts): string | null {
  if (f.pausing) return "This project's work is being paused or resumed."
  const segs = g.threads.flatMap((t) => t.segments)
  // A helper still working is no block: the row closes (closingArchiveCore.ts), its helpers wrap up and it archives
  // by itself once they stop. One paused and waiting for Resume still is.
  for (const r of segs) {
    if (f.pausedJobs?.has(r.id) || (!r.endedAt && r.paused)) return `“${r.task}” is paused and waits for Resume.`
  }
  const s = g.submission
  const asks = (f.asks as any[]).filter((a) => !NEWS.includes(a.source ?? 'ask'))
  const card: any = openCardFor(asks as any, f.projectId, segs.map((r) => r.id), g.request)
  if (card) return `It's waiting on the user: ${String(card.original?.question ?? card.question ?? 'an open question or card').replace(/\s+/g, ' ').trim().slice(0, 160)}.`
  if (s && ['queued', 'running', 'replacing'].includes(s.state) && !s.replyFinished && f.now - sentAt(g) < REQUEST_ROW_STALE_MS) return 'The orchestrator is still working on it.'
  return null
}

export interface RequestGroupDecision {
  // running: its helpers still working (none: it archives now); the caller closes it instead (closingArchiveCore.ts)
  archive: { id: string; key: string; title: string; threads: number; running: string[] }[]
  refused: { id: string; title?: string; why: string }[]
}

// Which of `ids` name a request row with threads that may be archived now.
export function decideRequestGroupArchive(f: RequestRowFacts, ids: readonly string[]): RequestGroupDecision {
  const out: RequestGroupDecision = { archive: [], refused: [] }
  const groups = requestGroups(f)
  const done = new Set<string>()
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    const g = requestGroupOf(groups, id)
    if (!g) {
      out.refused.push({ id, why: "There's no thread or request row with that id in this project." })
      continue
    }
    if (done.has(g.id)) continue
    done.add(g.id)
    const title = titleOf(g)
    if (archiveFor(f.archives, g.id) || g.threads.every((t) => t.segments.every((s) => s.archived))) {
      out.refused.push({ id, title, why: "It's already archived (thread_restore brings it back)." })
      continue
    }
    const why = groupLiveWhy(g, f)
    if (why) {
      out.refused.push({ id, title, why: `${why} It stays in the list.` })
      continue
    }
    const segs = g.threads.flatMap((t) => t.segments)
    const running = [...new Set([...segs.filter((r) => !r.endedAt).map((r) => r.id), ...(g.submission?.workerIds ?? []).filter((x) => { const r = f.runs.find((y) => y.id === x); return !!r && !r.archived && !r.endedAt })])]
    if (running.length) {
      out.archive.push({ id: `${REQUEST_ROW_PREFIX}${g.request!.submissionId}`, key: g.id, title, threads: g.threads.length, running })
      continue
    }
    // Only threads whose end may still have a card on its way count: one already put to the orchestrator (a help
    // notice) or stopped (src/shared/jobStop.ts) has nothing on its way, so a stopped job archives at once.
    const open = g.submission?.stages?.stopped ? [] : g.threads.filter((t) => !endAlreadyHandled(t.head))
    const last = Math.max(open.length ? sentAt(g) : 0, ...open.flatMap((t) => t.segments.map((s) => Math.max(s.lastAt ?? 0, s.endedAt ?? 0, s.startedAt))))
    if (open.length && f.now - last < REQUEST_ROW_GRACE_MS) {
      out.refused.push({ id, title, why: 'It only just ended (its ready card may still be on its way). Try again in a couple of minutes.' })
      continue
    }
    out.archive.push({ id: `${REQUEST_ROW_PREFIX}${g.request!.submissionId}`, key: g.id, title, threads: g.threads.length, running: [] })
  }
  return out
}

// An archived request-only row that thread_restore may bring back, by its list id.
export function findArchivedRequestRow(f: RequestRowFacts, id: string): { key: string; title: string } | null {
  const bare = requestRowIdOf(id)
  // A whole request row with threads, archived by the orchestrator, comes back the same way.
  const g = bare && (requestOnlyGroups(f).find((x) => x.request!.submissionId === bare) ?? requestGroupOf(requestGroups(f), id))
  return g && archiveFor(f.archives, g.id) ? { key: g.id, title: titleOf(g) } : null
}

// ---- Stale rows that leave Pending action by themselves ----
// A request-only row whose reply finished long ago and whose helpers' history has aged out of the
// saved list (promptGroups.ts historyAgedOut) has nothing left to recover or wait for, yet a shared
// stage still open on paper (a stale QQ review, say) kept it in Pending action with "None of my
// helpers delivered a result" (2026-10-25: "Provider account bundles on Automatic", days old).
// Such a row is archived by Evani.App with this reason (threadTidy.ts archiveAgedOutRows): it keeps
// its record, Retry still works from Archived, and Restore brings it back for good (`restored`).
// Never a row with an open card of any kind (a question, a rescue prompt, a permission or key card),
// a permission prompt of its helpers, live or paused work, or a helper whose history is still kept.
export const AGED_OUT_LABEL = 'Archived by Evani.App'
export const AGED_OUT_REASON = "Its reply finished and its helpers' history is no longer kept, so nothing is left to wait for: it left Pending action by itself. Restore brings it back."

export interface AgedOutFacts extends RequestRowFacts {
  waiting?: OverviewFacts['waiting'] // permission prompts and blocked writes (activity.waiting)
  restored?: Readonly<Record<string, number>> // rows the owner (or the orchestrator) restored: left alone
}

export function agedOutRequestRows(f: AgedOutFacts): { id: string; key: string; title: string }[] {
  // The saved mark too (activity.historyFrom): a list one short of full still knows how far back it is whole.
  const historyFrom = historyKeptFrom(f.runs, f.historyFrom)
  if (f.pausing) return []
  const out: { id: string; key: string; title: string }[] = []
  for (const g of requestOnlyGroups(f)) {
    const s = g.submission
    if (!s || archiveFor(f.archives, g.id) || archiveFor(f.restored, g.id)) continue
    const workers = s.workerIds ?? []
    // Its helpers' history is gone (none of them is anywhere in the saved list) and it is older than all of it.
    if (!workers.length || goneWorkers(g, { elsewhere: (id) => f.runs.some((r) => r.id === id) }).length !== workers.length) continue
    // Older than the history kept, or finished long ago and quiet (promptGroups.ts HISTORY_QUIET_MS).
    if (!historyAgedOut(g, { historyFrom, now: f.now }) || f.now - sentAt(g) < REQUEST_ROW_STALE_MS) continue
    if (liveWhy(g, f)) continue
    // Any open card of the request or of its helpers, a question still being worded included.
    const ids = new Set(workers)
    if ((f.asks as readonly any[]).some((a) => a.projectId === f.projectId && a.state === 'pending' && ids.has(a.agentId))) continue
    if (f.waiting?.some((w) => ids.has(w.agentId))) continue
    // Only a row that would sit in Pending action: anything elsewhere is left where it is.
    const progress = promptProgress(g, {
      archives: f.archives, now: f.now, historyFrom,
      state: () => 'done', paused: () => false, waiting: () => false,
      elsewhere: (id) => f.runs.some((r) => r.id === id),
      card: (group) => {
        const c: any = openCardFor(f.asks as any, f.projectId, [], group.request)
        return c && { id: c.id, question: c.question }
      }
    })
    if (progress.section !== 'failed') continue
    out.push({ id: `${REQUEST_ROW_PREFIX}${g.request!.submissionId}`, key: g.id, title: titleOf(g) })
  }
  return out
}

// Request-only rows that are finished or abandoned (no live work, older than a day), for threads_list_stale.
export function staleRequestRows(f: RequestRowFacts): StaleEntry[] {
  const out: StaleEntry[] = []
  for (const g of requestOnlyGroups(f)) {
    if (!g.submission || archiveFor(f.archives, g.id) || liveWhy(g, f)) continue
    const at = sentAt(g)
    if (f.now - at < REQUEST_ROW_STALE_MS) continue
    out.push({
      id: `${REQUEST_ROW_PREFIX}${g.request!.submissionId}`,
      ids: [`${REQUEST_ROW_PREFIX}${g.request!.submissionId}`],
      title: titleOf(g),
      kind: 'request',
      why: 'A request row with no thread on record (no helper started, or their history is gone), and nothing is working or waiting on it.',
      lastAt: at,
      auto: false
    })
  }
  return out
}
