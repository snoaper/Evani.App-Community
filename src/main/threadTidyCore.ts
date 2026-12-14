// Thread tidy: keeps leftover entries from piling up in the Threads tab. Pure (no
// Electron, no files, no model calls): src/main/threadTidy.ts feeds it the facts on
// close-off events (a worker finished, stopped, failed or handed over, the
// orchestrator's session ended, Evani.App started) and applies what it says. Tests:
// tests/threadTidy.test.mjs.
//
// What it does, all deterministic:
//   end      a worker still shown as working whose agent has gone (Claude Code said it
//            stopped or failed, it vanished from the running tasks, or its orchestrator's
//            session ended) gets its real end, so it leaves Working
//   relink   a worker that handed over or was cut short, whose job a later worker with
//            the same task carried on without being linked, folds under that thread
//   archive  a finished thread whose worker's record is gone and that changed no files
//            leaves the list (Archived, with Restore)
// It never touches a thread that is live (working, paused, resuming, waiting for usage,
// handing over), nor one with an open "needs you" item, nor one Verified and waiting to
// be committed. Archiving hides, never deletes.

import type { AgentRun, EndedHow, ThreadArchive, ThreadReview } from '../shared/types'
import { carriedOnIds, groupThreads, type ThreadGroup } from '../shared/threadChain'
import { handingOver, HANDED_OVER_STALE_MS } from '../shared/workerSwitch'
import { END_WHY } from '../shared/threadTidy'
import { waitIndex } from '../shared/dependencyWait'
import { endAlreadyHandled } from '../shared/workerEnd'
import { closingText } from './closingArchiveCore'

// Startup can ask about hundreds of old workers at once. Only a completed
// negative lookup is evidence of a missing log. Until then keep the thread,
// including when the file system temporarily fails to answer.
export function createTidyLogLookups(limit = 2, max = 8000, now = Date.now) {
  const known = new Map<string, { found: boolean; expires: number }>()
  const pending = new Set<string>()
  const waiting: Array<() => Promise<void>> = []
  let running = 0
  const pump = () => {
    while (running < limit && waiting.length) {
      running++
      const read = waiting.shift()!
      void read().finally(() => { running--; pump() })
    }
  }
  return (key: string, lookup: () => Promise<boolean>, onMissing: () => void): boolean | undefined => {
    const hit = known.get(key)
    if (hit && now() < hit.expires) return hit.found
    if (pending.has(key)) return undefined
    pending.add(key)
    waiting.push(async () => {
      try {
        const found = await lookup()
        // A log can land after the worker's exit. Verify an early miss again
        // after the grace period instead of archiving from stale evidence.
        known.set(key, { found, expires: found ? Infinity : now() + 30_000 })
        if (known.size > max) known.delete(known.keys().next().value!)
        if (!found) onMissing()
      } catch { /* retry on the next regular tidy, never archive on an error */ }
      finally { pending.delete(key) }
    })
    pump()
    return undefined
  }
}

export const TIDY_GRACE_MS = 2 * 60_000 // a thread that ended less than this ago is left alone
export const LOST_AFTER_MS = 15_000 // gone from the running tasks this long after its last step: lost
export const RELINK_WINDOW_MS = 30 * 60_000 // a carry-on worker starts within this of the one before ending
export const QUIET_AFTER_MS = 3 * 24 * 3600_000 // finished this long ago with nothing waiting: listed as a leftover

export type TaskEnd = 'completed' | 'failed' | 'stopped'

export interface TidyFacts {
  now: number
  connected: boolean // the orchestrator's session is running
  pausing: boolean // Evani.App is pausing or resuming this project's work: leave open threads alone
  liveTasks: ReadonlySet<string> // worker agents Claude Code reports running now
  seenLive: ReadonlySet<string> // agents once seen among them (so a missing one has really gone)
  taskEnds: ReadonlyMap<string, TaskEnd> // how Claude Code said each task ended
  held: ReadonlySet<string> // jobs paused, resuming or waiting for usage: live
  asks: ReadonlySet<string> // agents with an open "needs you" item
  reviews?: Readonly<Record<string, Pick<ThreadReview, 'state' | 'uncommitted'> & { unknown?: boolean }>>
  graceMs?: number
}

export type StaleKind = 'gone' | 'orphan' | 'quiet' | 'ghost' | 'superseded' | 'request'

export interface StaleEntry {
  id: string // the thread's latest worker (its row)
  ids: string[] // every worker of the thread
  title: string
  kind: StaleKind
  why: string // plain words
  lastAt: number // its last activity
  auto: boolean // Evani.App tidies it by itself
}

export interface EndAction {
  id: string
  how?: EndedHow
  why: string
}

export interface RelinkAction {
  id: string // the later worker
  continues: string // the one it carries on
  why: string
}

export interface TidyPlan {
  end: EndAction[]
  relink: RelinkAction[]
  archive: StaleEntry[] // tidied automatically
  stale: StaleEntry[] // everything a person (or the orchestrator) might tidy, auto ones included
  recheckAt?: number // when a thread now inside the grace period could be tidied
}

const isExternal = (r: AgentRun) => !!r.sessionId || r.worker === 'app-studio'
export const lastActivity = (r: AgentRun): number => Math.max(r.lastAt ?? 0, r.endedAt ?? 0, r.startedAt)
// The same for "did it only just end?": an entry ended as "never started" (ghostWorkerCore.ts) sends no card, so its end
// time is no sign of anything on its way.
const movedAt = (r: AgentRun): number => (r.neverStarted ? Math.max(r.lastAt ?? 0, r.startedAt) : lastActivity(r))
const norm = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase()

export { END_WHY }

// ---- Live or awaiting the user: never tidied ----

// Why a thread must stay as it is, or null.
export function protectedWhy(group: ThreadGroup<AgentRun>, f: TidyFacts, waitOf?: (run: AgentRun) => unknown): string | null {
  const segs = group.segments
  if (segs.some((s) => !s.endedAt)) return segs.some((s) => !s.endedAt && s.paused) ? "It's paused and waits for Resume." : "It's still working."
  if (handingOver(group.head, f.now)) return "It's handing over to another worker."
  // In Waiting (src/shared/dependencyWait.ts): it carries on by itself once the work it waits for finishes.
  if (waitOf?.(group.head)) return "It's waiting for other work to finish and carries on by itself after that."
  if (segs.some((s) => f.held.has(s.id))) return "It's waiting to resume (paused, resuming or waiting for usage)."
  if (segs.some((s) => f.asks.has(s.id))) return "It's waiting on the user (an open question or card)."
  if (f.reviews?.[group.head.id]?.state === 'verified') return 'The user verified it and it waits to be committed.'
  return null
}

// ---- The detector ----

export function planTidy(runs: readonly AgentRun[], f: TidyFacts): TidyPlan {
  const grace = f.graceMs ?? TIDY_GRACE_MS
  const plan: TidyPlan = { end: [], relink: [], archive: [], stale: [] }
  const later = (at: number) => (plan.recheckAt = Math.min(plan.recheckAt ?? Infinity, at))

  // 1. Workers still shown as working whose agent has gone.
  const ending = new Set<string>()
  for (const r of runs) {
    // A worker still running in Archived (it was running when archived, or was woken there: every archive holds,
    // src/shared/ownerArchive.ts) finishes there: if its agent goes, it's ended there too.
    if (r.endedAt || r.paused || isExternal(r) || f.pausing || f.held.has(r.id) || f.liveTasks.has(r.id)) continue
    const ended = f.taskEnds.get(r.id)
    let act: EndAction | null = null
    if (ended) act = ended === 'completed' ? { id: r.id, why: 'It finished.' } : { id: r.id, how: ended, why: END_WHY[ended] }
    else if (!f.connected) act = { id: r.id, how: 'closed', why: END_WHY.closed }
    else if (f.seenLive.has(r.id)) {
      if (f.now - lastActivity(r) >= LOST_AFTER_MS) act = { id: r.id, how: 'lost', why: END_WHY.lost }
      else later(lastActivity(r) + LOST_AFTER_MS)
    }
    if (act) {
      plan.end.push(act)
      ending.add(r.id)
    }
  }
  // As they will be once those have ended.
  const view = runs.map((r) => (ending.has(r.id) ? { ...r, endedAt: f.now, endedHow: plan.end.find((e) => e.id === r.id)!.how } : r))

  // 2. A worker that handed over or was cut short, carried on by a later worker with the
  //    same task that isn't linked (the carry-on's link didn't match): fold it in.
  const carried = carriedOnIds(view)
  const groups0 = groupThreads(view)
  const rootOf = new Map<string, string>()
  for (const g of groups0) for (const s of g.segments) rootOf.set(s.id, g.id)
  const taken = new Set<string>()
  for (const a of view) {
    if (!a.endedAt || a.archived || carried.has(a.id) || isExternal(a)) continue
    if (!a.handedOver && !a.endedHow) continue
    const b = view
      .filter(
        (x) =>
          x.id !== a.id &&
          !x.continues &&
          !x.archived &&
          !isExternal(x) &&
          !taken.has(x.id) &&
          x.startedAt >= a.startedAt &&
          x.startedAt - a.endedAt! <= RELINK_WINDOW_MS &&
          x.startedAt >= a.endedAt! - 5_000 &&
          norm(x.task) === norm(a.task) &&
          rootOf.get(x.id) !== rootOf.get(a.id)
      )
      .sort((x, y) => x.startedAt - y.startedAt)[0]
    if (!b) continue
    taken.add(b.id)
    plan.relink.push({ id: b.id, continues: a.id, why: a.handedOverWhy || (a.handedOver ? 'its memory was very long' : a.endedHow === 'interrupted' ? 'Evani.App restarted' : 'it stopped before finishing') })
  }
  const linked = plan.relink.length ? view.map((r) => (taken.has(r.id) ? { ...r, continues: plan.relink.find((l) => l.id === r.id)!.continues } : r)) : view
  for (const l of plan.relink) {
    const a = linked.find((r) => r.id === l.continues)!
    plan.stale.push({ id: a.id, ids: [a.id], title: a.task, kind: 'superseded', why: 'A later worker carried on the same job; it now folds under that thread.', lastAt: lastActivity(a), auto: true })
  }
  for (const e of plan.end) {
    const r = runs.find((x) => x.id === e.id)!
    plan.stale.push({ id: r.id, ids: [r.id], title: r.task, kind: 'ghost', why: `Shown as working, but its worker has gone. ${e.why}`, lastAt: lastActivity(r), auto: true })
  }

  // 3. Finished threads.
  const waitOf = waitIndex(linked)
  for (const g of groupThreads(linked)) {
    const head = g.head
    if (!head.endedAt || g.segments.some((s) => s.archived) || ending.has(head.id)) continue
    if (protectedWhy(g, f, waitOf)) continue
    const last = Math.max(...g.segments.map(movedAt))
    // The user brought it back from Archived and it hasn't done anything since: their call.
    if (g.segments.some((s) => (s.restoredAt ?? 0) >= last)) continue
    const entry = (kind: StaleKind, why: string, auto: boolean): StaleEntry => ({ id: head.id, ids: g.segments.map((s) => s.id), title: head.task, kind, why, lastAt: last, auto })
    const review = f.reviews?.[head.id]
    const noFiles = g.segments.every((s) => !s.files?.length)
    // A record isn't gone while Evani.App holds its final report or a delivery confirmed for its very
    // end: a missed transcript lookup (an own-session worker's <workerSessionId>.jsonl, 2026-10-24)
    // must never archive finished, confirmed work as "gone".
    const kept = g.segments.some((s) => !!s.summary?.trim()) || (!!head.deliveryConfirmed && head.deliveryConfirmed.endedAt === head.endedAt)
    if (!isExternal(head) && review?.unknown && !review.uncommitted.length && noFiles && !kept) {
      const e = entry('gone', "Its worker's record is gone and it changed no files Evani.App saw.", true)
      if (f.now - last >= grace) {
        plan.archive.push(e)
        plan.stale.push(e)
      } else later(last + grace)
      continue
    }
    if (head.handedOver && !head.finishedElsewhere && f.now - head.endedAt >= HANDED_OVER_STALE_MS) {
      plan.stale.push(entry('orphan', 'It handed over, but no worker carried the job on.', false))
      continue
    }
    if (review && (review.state === 'waiting' || review.state === 'review') && f.now - last >= QUIET_AFTER_MS) {
      const days = Math.floor((f.now - last) / (24 * 3600_000))
      plan.stale.push(entry('quiet', `Finished ${days} days ago and nothing is waiting on the user for it.`, false))
    }
  }
  if (plan.recheckAt === Infinity) delete plan.recheckAt
  return plan
}

// ---- Archive and restore (the orchestrator's tools, the Restore button, the other jobs) ----

export interface ArchiveDecision {
  archive: { id: string; ids: string[]; title: string }[]
  // A helper of it still works: it closes (closingArchiveCore.ts): told to wrap up, archived by itself once it stops.
  closing: { id: string; ids: string[]; title: string; running: number }[]
  refused: { id: string; title?: string; why: string }[]
}

// A thread with a helper still running (not paused) that may be closed: the helper is told to wrap up and the thread
// archives once it stops. What only the user can answer, and work verified and waiting to be committed, still refuse.
export function closeBlock(group: ThreadGroup<AgentRun>, f: TidyFacts): { why: string } | { running: number } | null {
  const segs = group.segments
  const live = segs.filter((s) => !s.endedAt && !s.paused)
  if (!live.length || segs.some((s) => !s.endedAt && s.paused)) return null
  if (segs.some((s) => f.held.has(s.id))) return { why: "It's waiting to resume (paused, resuming or waiting for usage)." }
  if (segs.some((s) => f.asks.has(s.id))) return { why: "It's waiting on the user (an open question or card)." }
  if (f.reviews?.[group.head.id]?.state === 'verified') return { why: 'The user verified it and it waits to be committed.' }
  return { running: live.length }
}

// Which of `ids` (any worker of a thread) may be archived now. Refuses anything live or
// awaiting the user, and a thread that ended a moment ago (its ready card may be on its way).
export function decideArchive(runs: readonly AgentRun[], ids: readonly string[], f: TidyFacts): ArchiveDecision {
  const out: ArchiveDecision = { archive: [], closing: [], refused: [] }
  const groups = groupThreads(runs)
  const waitOf = waitIndex(runs)
  const done = new Set<string>()
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    const g = groups.find((x) => x.segments.some((s) => s.id === id))
    if (!g) {
      out.refused.push({ id, why: "There's no thread with that id in this project." })
      continue
    }
    if (done.has(g.id)) continue
    done.add(g.id)
    const title = g.head.task
    if (g.segments.every((s) => s.archived)) {
      out.refused.push({ id, title, why: "It's already archived." })
      continue
    }
    const close = closeBlock(g, f)
    if (close && 'running' in close) {
      out.closing.push({ id: g.head.id, ids: g.segments.map((s) => s.id), title, running: close.running })
      continue
    }
    const why = close?.why ?? protectedWhy(g, f, waitOf)
    if (why) {
      out.refused.push({ id, title, why: `${why} It stays in the list.` })
      continue
    }
    const last = Math.max(...g.segments.map(movedAt))
    if (!endAlreadyHandled(g.head) && f.now - last < (f.graceMs ?? TIDY_GRACE_MS)) {
      out.refused.push({ id, title, why: 'It only just finished (its ready card may still be on its way). Try again in a couple of minutes.' })
      continue
    }
    out.archive.push({ id: g.head.id, ids: g.segments.map((s) => s.id), title })
  }
  return out
}

// Mark these runs archived (mutates). Returns how many changed.
export function applyArchive(runs: AgentRun[], ids: readonly string[], archive: ThreadArchive): number {
  let n = 0
  for (const r of runs) {
    if (!ids.includes(r.id) || r.archived) continue
    r.archived = { ...archive }
    closeArchivedRun(r)
    n++
  }
  return n
}

// An archived thread waits for no one: its open help request moves to helpHistory (resolved with the
// archive reason, old text kept) and its plan's leftover steps close as skipped. Returns whether anything changed.
export function closeArchivedRun(r: AgentRun): boolean {
  const a = r.archived
  if (!a) return false
  let changed = false
  if (r.help) {
    r.helpHistory = [...(r.helpHistory ?? []), { ...r.help, resolvedAt: a.at, resolvedBy: a.reason }]
    delete r.help
    changed = true
  }
  // A thread stopped on purpose keeps its plan where it stopped: Restore and a reply pick it back up from there.
  for (const m of r.end?.kind === 'stopped' ? [] : r.plan?.milestones ?? []) {
    if (m.state === 'active' || m.state === 'todo' || m.state === 'blocked') {
      m.state = 'skipped'
      changed = true
    }
  }
  return changed
}

// Same cleanup for threads archived before this existed (run on load). Returns how many runs changed.
export function closeArchivedRuns(runs: AgentRun[]): number {
  let n = 0
  for (const r of runs) if (r.archived && closeArchivedRun(r)) n++
  return n
}

// Bring a thread (every worker of it) back into the list (mutates). Returns how many changed.
// It's marked restored, so the tidy leaves it alone until it does something new.
// `by`: who brought it back and why, when it was not a deliberate restore (a tab's wake); left out, any older note goes.
export function restoreThread(runs: AgentRun[], id: string, now = Date.now(), by?: string): number {
  const g = groupThreads(runs).find((x) => x.segments.some((s) => s.id === id))
  const ids = new Set(g ? g.segments.map((s) => s.id) : [id])
  let n = 0
  for (const r of runs) {
    if (!ids.has(r.id) || !r.archived) continue
    delete r.archived
    r.restoredAt = now
    if (by) r.restoredBy = by.slice(0, 300)
    else delete r.restoredBy
    n++
  }
  return n
}

// ---- The tools' words ----

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

export function staleListText(entries: readonly StaleEntry[], now: number): string {
  if (!entries.length) return 'No stale threads: everything in the Threads tab is live, waiting on the user, or settled.'
  const lines = entries.map(
    (e) =>
      `- id: ${e.id} | "${e.title.replace(/\s+/g, ' ').trim().slice(0, 120)}" | ${e.kind} | last activity ${ago(now - e.lastAt)} (${new Date(e.lastAt).toISOString()}) | ${e.why}${e.auto ? ' (Evani.App tidies this by itself)' : ''}`
  )
  return `${entries.length} stale thread${entries.length === 1 ? '' : 's'}:\n${lines.join('\n')}\nTo take any out of the list, call threads_archive with their ids and a short reason. Archived threads keep their history and the user can restore them.`
}

export function archiveResultText(d: ArchiveDecision): string {
  const parts: string[] = []
  for (const c of d.closing ?? []) parts.push(closingText(c.title, c.id, c.running))
  if (d.archive.length) parts.push(`Archived ${d.archive.length} thread${d.archive.length === 1 ? '' : 's'}: ${d.archive.map((a) => `"${a.title}" (${a.id})`).join(', ')}. The user can restore them from Archived in the Threads tab.`)
  for (const r of d.refused) parts.push(`Not archived ${r.title ? `"${r.title}" ` : ''}(${r.id}): ${r.why}`)
  return parts.join('\n') || 'Nothing to archive.'
}

export const TIDY_TOOL_NAMES = { list: 'threads_list_stale', archive: 'threads_archive' } as const
export const TIDY_TOOL_FULL_NAMES = Object.values(TIDY_TOOL_NAMES).map((n) => `mcp__vibedeck__${n}`)

export const LIST_STALE_DESCRIPTION =
  "List this project's stale entries in the Threads tab (leftovers that aren't live and aren't waiting on the user): each with its id, title, why it's stale and its last activity. Read-only."
export const ARCHIVE_DESCRIPTION =
  "Take leftover threads out of this project's Threads tab (they move to Archived, keep their history, and the user can restore them; nothing is deleted). Give their ids (from threads_list_stale) and a short plain reason. A request-only row from list_threads (id request:<id>) archives the same way, and so does a whole request row with its threads (request:<submission id>, or the tabRow list_threads gives): a finished or obsolete job in Pending action, help card and all; its uncommitted files stay on disk. A thread whose helper is still working closes: the helper is told to wrap up and the thread archives by itself once it stops (at most 30 seconds, then Evani.App stops it). It refuses any thread that is paused, handing over, waiting on the user or verified and awaiting a commit."

import { TIDY_PROMPT_NOTE } from '../shared/bible/orchestration' // words: the Evani Bible
export { TIDY_PROMPT_NOTE }
