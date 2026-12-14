// The readers' desk (docs/refactor/stage5-job-core.md, step S2): the job record's views, kept current from the store's
// change feed, handed to every view, and compared with what each view shows today. Electron-free; wired by
// jobReaders.ts. Tests: tests/jobReaders.test.mjs.
//
//   feed(change)            the store saved a job: its view replaces the old one at once (the change feed, design 3.3)
//   forActivity(pid, runs)  what rides on the activity update to the window and the phone (ProjectActivity.jobs)
//   index(pid)              every view of the project, indexed by agent, request and key (list_threads, the notices)
//   seen(pid, diffs, by)    differences a view found between today's answer and the record's (shadow): logged when
//                           they change, counted in jobs/<project>/shadow.json "readers"
//   watch(pid, shown)       with the switch on, a waiting job showing a forbidden word trips the switch off
//   sent(pid, at)           the activity carrying the newest change went out: the feed's delay is measured (3.3's budget)
//
// What it logs holds job numbers, fixed labels, state names and spec ids only: never a task's words or a card's question.

import { forbiddenShown, jobIndex, type ActivityJobs, type JobIndex, type ReaderView, type ReadersDiff, type ReadersMode, type Shown, diffKey } from '../shared/jobStatus'
import type { JobView } from '../shared/jobCore'

export interface ReadersDeps {
  mode: () => ReadersMode // the switch's mode, already off when the record itself isn't running
  views: (projectId: string) => JobView[] // every view the store holds for the project (read once per project)
  // The same only when the store has the project's jobs in memory already; null (nothing read now) while it hasn't, and
  // the store's read-ahead tells the activity once it has (jobShadow.ts jobViewsIfLoaded). The activity update uses it,
  // so it never loads a project's jobs on the main thread (17 Nov 2026: 10 s at start-up, tests/startHealthStalls.test.mjs).
  viewsIfLoaded?: (projectId: string) => JobView[] | null
  now?: () => number
  log?: (lines: string[]) => void // logs/job-shadow.jsonl
  trip?: (why: string) => void // the switch's own watch fired (design 10.1)
  nudge?: (projectId: string) => void // send the project's activity again (it carries the new views)
}

export interface ReadersReport {
  at: number
  agree: number
  expected: number
  unexpected: number
  byView: Record<string, { agree: number; expected: number; unexpected: number }>
  byWhy: Record<string, number>
  rows: ReadersDiff[] // the differences now (not the agreements), newest view's answer
  feed: { changes: number; maxDelayMs: number; lastDelayMs: number; over: number }
}

// An archive one side has and the other not yet (the record takes it on its next pass, today's row after its 45 s hold):
// counted only when it still differs this long after it was first seen (the 2026-10-31 readiness review: p-app J130, J131,
// J134 "archived" in list_threads 14 s before the record, J408 and J410 in the tab).
export const ARCHIVE_SETTLE_MS = 60_000
const archiveRace = (d: ReadersDiff): boolean => d.verdict === 'unexpected' && (d.today === 'archived') !== /(archived)$/.test(d.record)

export const LATENCY_TRIP_MS = 2_000 // a change that reaches the views later than this, three times running, trips it
export const LATENCY_TRIPS = 3

export function createReaders(deps: ReadersDeps) {
  const now = deps.now ?? Date.now
  const cache = new Map<string, Map<string, JobView>>() // projectId → jobId → view
  const loggedKeys = new Map<string, Map<string, string>>() // projectId → `${view}|${job}|${task}` → the diff key logged
  const current = new Map<string, Map<string, ReadersDiff>>() // projectId → the latest answer per view/job/task
  const racing = new Map<string, Map<string, { key: string; at: number }>>() // projectId → slot → an archive race first seen
  const pending = new Map<string, number>() // projectId → when the oldest change not yet sent was saved
  const feedStats = new Map<string, ReadersReport['feed']>()
  let late = 0

  const viewsOf = (pid: string): Map<string, JobView> => {
    let m = cache.get(pid)
    if (!m) {
      m = new Map()
      for (const v of deps.views(pid)) m.set(v.jobId, v)
      cache.set(pid, m)
    }
    return m
  }
  // Held already, or in the store's memory already; null while the store hasn't read the project in (nothing is read now).
  const viewsHeld = (pid: string): Map<string, JobView> | null => {
    if (cache.has(pid) || !deps.viewsIfLoaded) return viewsOf(pid)
    const list = deps.viewsIfLoaded(pid)
    if (!list) return null
    const m = new Map(list.map((v) => [v.jobId, v] as const))
    cache.set(pid, m)
    return m
  }
  const sorted = (m: Map<string, JobView>): JobView[] => [...m.values()].sort((a, b) => a.updatedAt - b.updatedAt || a.no.localeCompare(b.no))
  const ordered = (pid: string): JobView[] => sorted(viewsOf(pid))

  return {
    /** The store saved a job (the change feed): its view replaces the old one, and the views are sent at once. */
    feed(change: { projectId: string; view: JobView }): void {
      // Off: nothing is kept (what is held would go stale); the views are read from the store again when it comes back.
      if (deps.mode() === 'off') { cache.delete(change.projectId); pending.delete(change.projectId); return }
      const m = viewsOf(change.projectId)
      const old = m.get(change.view.jobId)
      if (old && old.seq > change.view.seq) return // an older view never replaces a newer one
      m.set(change.view.jobId, change.view)
      if (!pending.has(change.projectId)) pending.set(change.projectId, now())
      deps.nudge?.(change.projectId)
    },
    /** What rides on the activity update (window and phone): the views of jobs whose agents are on the list, and jobs
     *  with no agent yet that aren't archived. Undefined when the switch is off. */
    forActivity(projectId: string, runIds: ReadonlySet<string>): ActivityJobs | undefined {
      const mode = deps.mode()
      if (mode === 'off') return undefined
      // Not read in yet: this activity goes out without them (every view computes as today), and the next one, sent
      // when the read-ahead has it, carries them.
      const held = viewsHeld(projectId)
      if (!held) return undefined
      const views = sorted(held).filter((v) => v.tasks.some((t) => t.agentIds.some((id) => runIds.has(id))) || (!v.tasks.some((t) => t.agentIds.length) && !v.archived))
      const at = Math.max(0, ...views.map((v) => v.updatedAt))
      return { mode, views, at }
    },
    /** The activity carrying the project's newest views was sent: how long the change took to reach the views. */
    sent(projectId: string, at = now()): number | null {
      const since = pending.get(projectId)
      if (since === undefined) return null
      pending.delete(projectId)
      const delay = Math.max(0, at - since)
      const s = feedStats.get(projectId) ?? { changes: 0, maxDelayMs: 0, lastDelayMs: 0, over: 0 }
      s.changes++
      s.lastDelayMs = delay
      s.maxDelayMs = Math.max(s.maxDelayMs, delay)
      if (delay > LATENCY_TRIP_MS) s.over++
      feedStats.set(projectId, s)
      late = delay > LATENCY_TRIP_MS ? late + 1 : 0
      if (late >= LATENCY_TRIPS && deps.mode() === 'on') deps.trip?.(`job views reached the screens more than ${LATENCY_TRIP_MS / 1000} s after the change, ${LATENCY_TRIPS} times running`)
      return delay
    },
    index(projectId: string): JobIndex {
      return jobIndex(ordered(projectId))
    },
    views(projectId: string): JobView[] {
      return ordered(projectId)
    },
    /** Differences a view found (shadow and on): logged when they change; the latest answer per view is kept. */
    seen(projectId: string, diffs: readonly ReadersDiff[], views: readonly string[] = [...new Set(diffs.map((d) => d.view))]): number {
      const at = now()
      const logged = loggedKeys.get(projectId) ?? new Map<string, string>()
      loggedKeys.set(projectId, logged)
      const cur = current.get(projectId) ?? new Map<string, ReadersDiff>()
      current.set(projectId, cur)
      // A view that reported: its answers that are no longer reported now agree (forgotten).
      for (const k of [...cur.keys()]) if (views.includes(k.split('|')[0]) && !diffs.some((d) => `${d.view}|${d.job}|${d.task ?? ''}` === k)) cur.delete(k)
      const lines: string[] = []
      const races = racing.get(projectId) ?? new Map<string, { key: string; at: number }>()
      racing.set(projectId, races)
      for (const k of [...races.keys()]) if (views.includes(k.split('|')[0]) && !diffs.some((d) => `${d.view}|${d.job}|${d.task ?? ''}` === k)) races.delete(k)
      for (const d of diffs) {
        const slot = `${d.view}|${d.job}|${d.task ?? ''}`
        const key = diffKey(d)
        if (archiveRace(d)) {
          const r = races.get(slot)
          if (!r || r.key !== key) races.set(slot, { key, at })
          if (!r || r.key !== key || at - r.at < ARCHIVE_SETTLE_MS) continue // not yet: the other side may still take it
        } else races.delete(slot)
        cur.set(slot, d)
        if (logged.get(slot) === key) continue
        const was = logged.get(slot)
        logged.set(slot, key)
        if (d.verdict !== 'agree' || (was && !was.endsWith('|agree'))) lines.push(JSON.stringify({ at: new Date(at).toISOString(), kind: 'readers', project: projectId, view: d.view, job: d.job, ...(d.task ? { task: d.task } : {}), today: d.today, record: d.record, verdict: d.verdict, ...(d.why ? { why: d.why } : {}) }))
      }
      if (lines.length) deps.log?.(lines)
      return lines.length
    },
    /** With the switch on: a job that only waits and shows a forbidden word trips the switch off (its own watch). */
    watch(projectId: string, shown: readonly Shown[]): string[] {
      const bad = shown.flatMap((s) => forbiddenShown(s).map((w) => `${s.job}${s.task ? `·${s.task}` : ''}: ${w}`))
      if (bad.length && deps.mode() === 'on') deps.trip?.(`a waiting job showed "${bad[0].split(': ')[1]}" (${bad[0].split(': ')[0]})`)
      return bad
    },
    report(projectId: string): ReadersReport {
      const rows = [...(current.get(projectId)?.values() ?? [])]
      const byView: ReadersReport['byView'] = {}
      const byWhy: Record<string, number> = {}
      let agree = 0, expected = 0, unexpected = 0
      for (const r of rows) {
        const v = (byView[r.view] ??= { agree: 0, expected: 0, unexpected: 0 })
        v[r.verdict]++
        if (r.verdict === 'agree') agree++
        else if (r.verdict === 'expected') expected++
        else unexpected++
        if (r.why) byWhy[r.why] = (byWhy[r.why] ?? 0) + 1
      }
      return { at: now(), agree, expected, unexpected, byView, byWhy, rows: rows.filter((r) => r.verdict !== 'agree').slice(0, 200), feed: feedStats.get(projectId) ?? { changes: 0, maxDelayMs: 0, lastDelayMs: 0, over: 0 } }
    },
    /** Forgets the views (the switch went off, or a test's restart): read again from the store next time. */
    forget(projectId?: string): void {
      if (projectId) { cache.delete(projectId); pending.delete(projectId) } else { cache.clear(); pending.clear() }
    }
  }
}
export type Readers = ReturnType<typeof createReaders>

// ---- The health log's line, once per change ----
// `jobs-readers-unexpected` is a standing count (the differences the comparison holds now), worked out after every
// comparison (at most every 10 s per project). Until 14 Nov 2026 it was written each time, so three differences that
// stayed put filled the health log every 10-20 s (crash report 5f70ea0c: dozens of identical lines in 10 minutes). Now
// it is written when the set of differences changes, and once ('jobs-readers-cleared') when they are all gone.
export function unexpectedLogger() {
  const last = new Map<string, string>() // projectId → the unexpected differences last written
  return (projectId: string, report: Pick<ReadersReport, 'unexpected' | 'rows'>): { kind: 'jobs-readers-unexpected' | 'jobs-readers-cleared'; data: Record<string, unknown> } | null => {
    const rows = report.rows.filter((r) => r.verdict === 'unexpected').map((r) => `${r.view} ${r.task ?? r.job}`).sort()
    const key = report.unexpected ? `${report.unexpected}|${rows.join(',')}` : ''
    const was = last.get(projectId) ?? ''
    if (key === was) return null
    if (key) last.set(projectId, key)
    else last.delete(projectId)
    if (!key) return { kind: 'jobs-readers-cleared', data: { projectId } }
    return { kind: 'jobs-readers-unexpected', data: { projectId, count: report.unexpected, where: rows.slice(0, 10).join(', ') } }
  }
}

// ---- The window's views report their differences (jobs:seen) ----

const VIEWS: readonly ReaderView[] = ['tab', 'chip', 'thread-view', 'mention']
const VERDICTS = new Set(['agree', 'expected', 'unexpected'])
const short = (v: unknown, n: number): string => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, n)
// What a window may report: its own views only, fixed labels and state names, never a task's words (dropped otherwise).
export function cleanSeen(raw: unknown): { diffs: ReadersDiff[]; views: ReaderView[] } {
  const r = (raw ?? {}) as { diffs?: unknown; views?: unknown }
  const views = (Array.isArray(r.views) ? r.views : []).filter((v): v is ReaderView => VIEWS.includes(v as ReaderView))
  const diffs = (Array.isArray(r.diffs) ? r.diffs : []).slice(0, 500).flatMap((d) => {
    const x = (d ?? {}) as Record<string, unknown>
    if (!VIEWS.includes(x.view as ReaderView) || !VERDICTS.has(String(x.verdict)) || !/^J\d{1,6}$/.test(String(x.job))) return []
    return [{ view: x.view as ReaderView, job: String(x.job), ...(typeof x.task === 'string' && /^J\d{1,6}·T\d{1,4}$/.test(x.task) ? { task: x.task } : {}), today: short(x.today, 60), record: short(x.record, 40), verdict: x.verdict as ReadersDiff['verdict'], ...(typeof x.why === 'string' ? { why: short(x.why, 200) } : {}) }]
  })
  return { diffs, views }
}
