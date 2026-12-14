// One shared status (docs/refactor/stage5-job-core.md, step S2), wired to the running app.
//
// Behind Stage 2's switch jobs.readers (src/shared/featureFlags.ts; "shadow" by default). It runs only while the job
// record itself runs (jobs.shadow: S0). Then:
//   - the store's change feed (jobShadow.ts onJobChange) keeps the readers' views current the moment a job is saved,
//     and sends the project's activity again at once (activity.ts nudgeActivity);
//   - every activity update to the window and the phone carries the views (ProjectActivity.jobs), so the Threads tab's
//     rows and sections, the chips, the thread view, the chat's thread chips and the phone's data read the same record
//     in the same message (src/shared/jobStatus.ts);
//   - list_threads, get_thread and the orchestrator's repair notices read the same views here (viewFactsFor);
//   - shadow: each view computes the record's answer beside today's and the differences are logged
//     (logs/job-shadow.jsonl "readers" lines, jobs/<project>/shadow.json "readers"): the window's views report theirs
//     (jobs:seen), list_threads, the notices and the phone's data are compared after each pass of the record;
//   - on: the views show the record's answer; a waiting job showing a forbidden word, or views reaching the screens
//     more than 2 s late three times running, trips the switch off (Stage 2: a step's own watch).
// Off (or the record not running): nothing rides along and every view computes as today.

import { app, ipcMain } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { cleanSeen, createReaders, unexpectedLogger, type Readers } from './jobReadersCore'
import { jobRecordRuns, jobTimelineOf, jobViewsHeld, jobViewsIfLoaded, jobViewsOf, onJobChange, onJobsPrimed, onShadowPass, setPassDelay, setShadowReportExtras } from './jobShadow'
import { activityForViews, nudgeActivity, setActivityJobs } from './activity'
import { switchMode, tripSwitch } from './featureFlags'
import { healthLog } from './freezeWatch'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import { compareView, jobIndex, LIST_CLASS, READERS_SWITCH, recordOfRuns, shownOf, TAB_CLASS, type ActivityJobs, type ReadersDiff, type ReadersMode, type StateClass } from '../shared/jobStatus'
import { jobJudgements, type OverviewFacts } from '../shared/threadOverview'
import { needsHelpFrom } from './threadRecoveryCore'
import { groupThreads } from '../shared/threadChain'
import { bindRecordOn, bindRecordWaits } from './jobReadersHook'

const PASS_ON_MS = 300 // a busy project's record pass while the views read it (on screen within 1 s: design 3.3)
const MAIN_COMPARE_MS = 10_000 // list_threads, the notices and the phone's data compared at most this often per project

let tripped: string | null = null
let readers: Readers | null = null
const logUnexpected = unexpectedLogger()
const lastCompared = new Map<string, number>()

// The switch's mode, off while the record itself doesn't run (or the switch tripped this run).
export function readersMode(): ReadersMode {
  if (tripped || !jobRecordRuns()) return 'off'
  const m = switchMode(READERS_SWITCH)
  return m === 'on' || m === 'shadow' ? m : 'off'
}
export const readersOn = (): boolean => readersMode() === 'on'

function appendLog(lines: string[]): void {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), lines.join('\n') + '\n')
  } catch {
    // Logging must never be the thing that fails.
  }
}

function trip(why: string): void {
  if (tripped) return
  tripped = why
  healthLog('jobs-readers-off', { why })
  tripSwitch(READERS_SWITCH, why)
  readers?.forget()
}

function readersOf(): Readers {
  readers ??= createReaders({ mode: readersMode, views: jobViewsOf, viewsIfLoaded: jobViewsIfLoaded, log: appendLog, trip, nudge: nudgeActivity })
  return readers
}

// The record's views for list_threads, get_thread and the notices (every job of the project, not only those on the
// activity list), or null while the record doesn't ride along.
export function recordsFor(projectId: string): ActivityJobs | null {
  const mode = readersMode()
  if (mode === 'off') return null
  // Not read in yet (start-up): today's answers stand until it is, as with the record off; nothing is loaded here.
  if (!jobViewsHeld(projectId)) return null
  const views = readersOf().views(projectId)
  return { mode, views, at: Math.max(0, ...views.map((v) => v.updatedAt)) }
}

// The facts list_threads, get_thread and the repair notices read: today's, with the record's views and its timeline.
export function withRecords(f: OverviewFacts): OverviewFacts {
  const records = recordsFor(f.projectId)
  return records ? { ...f, records, timeline: (jobId) => jobTimelineOf(f.projectId, jobId).map((e) => ({ at: e.at, by: e.by, kind: e.kind, text: e.text })) } : f
}

// The stall watch's question (workerResume.ts): does the record say this helper's job only waits for you, or for other
// work? With the switch on only; otherwise today's answers stand.
export function recordWaitsFor(projectId: string, runId: string): 'you' | 'others' | null {
  if (!readersOn() || !jobViewsHeld(projectId)) return null
  const hit = recordOfRuns(jobIndex(readersOf().views(projectId)), [runId])
  if (!hit) return null
  const s = shownOf(hit.view, hit.task)
  // Its own task's wait (another task of the same job may wait for something else).
  if (s.state === 'waiting') return s.own.section === 'waiting-for-you' ? 'you' : 'others'
  if (s.state === 'paused' || s.state === 'queued') return 'others'
  return null
}

// ---- The main-process views compared after each pass of the record (shadow and on) ----

function compareMain(projectId: string, facts: OverviewFacts): void {
  if (readersMode() === 'off') return
  const now = Date.now()
  if (now - (lastCompared.get(projectId) ?? 0) < MAIN_COMPARE_MS) return
  lastCompared.set(projectId, now)
  const r = readersOf()
  const ix = r.index(projectId)
  if (!ix.views.length) return
  const diffs: ReadersDiff[] = []
  const groups = groupThreads([...facts.runs])
  const segmentsOf = new Map(groups.map((g) => [g.head.id, [...g.segments].reverse().map((s) => s.id)]))
  // list_threads (today's answer: its own compute, the same the tab mirrors).
  const judged = jobJudgements(facts)
  for (const [headId, old] of judged.heads) {
    const hit = recordOfRuns(ix, segmentsOf.get(headId) ?? [headId])
    if (!hit) continue
    // Its own label beside the record too: list_threads' status is its row's (held by the request's other work or stage).
    diffs.push(compareView('list', LIST_CLASS[old.status], shownOf(hit.view, hit.task, { now }), { todayLabel: old.status, ...(TAB_CLASS[old.own] ? { own: TAB_CLASS[old.own] } : {}) }))
  }
  // The orchestrator's repair notices (today: the recovery desk's list).
  for (const item of needsHelpFrom(facts)) {
    const hit = recordOfRuns(ix, segmentsOf.get(item.run.id) ?? [item.run.id])
    if (hit) diffs.push(compareView('notice', 'failed', shownOf(hit.view, hit.task, { now }), { todayLabel: `notice: ${item.reason}` }))
  }
  // The phone's data: the views the activity carries must be the record's own, for every thread that has one.
  const carried = activityForViews(projectId).jobs
  const carriedIds = new Set((carried?.views ?? []).map((v) => `${v.jobId}:${v.seq}`))
  for (const view of ix.views) {
    if (!view.tasks.some((t) => t.agentIds.some((id) => facts.runs.some((run) => run.id === id)))) continue
    const ok = carriedIds.has(`${view.jobId}:${view.seq}`)
    const s = shownOf(view)
    diffs.push(ok ? compareView('phone', classOf(s), s) : { view: 'phone', job: view.no, today: 'missing', record: s.state, verdict: 'unexpected', why: 'the phone data lacks the record of a job on its list' })
  }
  r.seen(projectId, diffs, ['list', 'notice', 'phone'])
  // Written when the differences change, not after every comparison (jobReadersCore.ts unexpectedLogger).
  const line = logUnexpected(projectId, r.report(projectId))
  if (line) healthLog(line.kind, line.data)
}
const classOf = (s: { state: string; section: string }): StateClass => (s.section === 'archived' ? 'archived' : s.state === 'waiting' ? (s.section === 'waiting-for-you' ? 'you' : 'waiting') : s.state === 'queued' ? 'waiting' : s.state === 'working' ? 'working' : s.state === 'paused' ? 'paused' : s.state === 'failed' ? 'failed' : s.state === 'stopped' ? 'stopped' : 'finished')

export function setupJobReaders(): void {
  bindRecordWaits(recordWaitsFor)
  bindRecordOn(readersOn)
  setPassDelay(() => (readersMode() === 'on' ? PASS_ON_MS : 1_500))
  onJobChange((c) => readersOf().feed({ projectId: c.projectId, view: c.view }))
  // A project the activity went out without (its jobs weren't read in yet): sent again once they are.
  onJobsPrimed((projectId) => { if (readersMode() !== 'off') nudgeActivity(projectId) })
  setActivityJobs(
    (projectId, a) => (readersMode() === 'off' ? undefined : readersOf().forActivity(projectId, new Set(a.runs.map((run) => run.id)))),
    (projectId) => { if (readersMode() !== 'off') readersOf().sent(projectId) }
  )
  onShadowPass((projectId, facts) => compareMain(projectId, facts))
  setShadowReportExtras((projectId) => (readersMode() === 'off' || !readers ? undefined : { readers: { mode: readersMode(), ...readers.report(projectId) } }))
  // Registered on every start, whatever the switch says (off, shadow or on): the preload always has these calls, so
  // the updater's smoke test needs them in its list (health.ts registeredChannels), and off they just answer false.
  // Evani.App's own window only, like every request handler (index.ts handle).
  ipcMain.handle('jobs:seen', (e, projectId: unknown, raw: unknown) => {
    if (!fromOwnWindow(e.sender)) throw new Error(NOT_OWN_WINDOW)
    if (typeof projectId !== 'string' || readersMode() === 'off') return false
    const { diffs, views } = cleanSeen(raw)
    readersOf().seen(projectId, diffs, views)
    return true
  })
  ipcMain.handle('jobs:watch', (e, projectId: unknown, words: unknown) => {
    if (!fromOwnWindow(e.sender)) throw new Error(NOT_OWN_WINDOW)
    // The window found a waiting job showing a forbidden word (switch on): the switch trips off.
    if (typeof projectId === 'string' && Array.isArray(words) && words.length && readersOn()) trip(`a waiting job showed "${String(words[0] ?? '').replace(/\s+/g, ' ').slice(0, 40)}" on the Threads tab`)
    return true
  })
  for (const channel of ['jobs:seen', 'jobs:watch']) registeredChannels.add(channel) // checked by the updater's smoke test
}

// For a support look (and tests).
export const jobReadersStatus = () => ({ mode: readersMode(), tripped })
