// The job core in the shadow (docs/refactor/stage5-job-core.md, step S0), wired to the running app.
//
// Behind Stage 2's switch jobs.shadow (src/shared/featureFlags.ts; "shadow" by default, because nothing the
// owner sees reads it: it runs for "shadow" and "on" alike). While it runs, each project's job records in
// <data>/jobs/ follow today's records: a pass reads what list_threads reads (factsFor), the bridge (jobBridgeCore.ts) turns the differences into job events,
// the store (jobStoreCore.ts) saves them, and the comparator (jobShadowCore.ts) puts each job's old answer
// beside the new one. Differences go to logs/job-shadow.jsonl when they change; the latest report per project
// is jobs/<project>/shadow.json (with the importer's balance: runs in = agents out, requests in = jobs out,
// cards in = card entries out).
//
// Old code stays in charge: nothing here writes any other store, sends anything to the window or the phone,
// or changes what any tool answers. Off (or safe mode): no pass runs, nothing is read or written, the folder
// is left as it is. A store that can't write trips it off for this run (health log), never the app.

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { onActivityChange } from './activity'
import { onAskList } from './askUserControl'
import { factsFor } from './threadOverview'
import { jobPauses } from './jobPause'
import { jobJudgements } from '../shared/threadOverview'
import { createJobStore, createReadAhead, type JobChange, type JobStore } from './jobStoreCore'
import { importBalance, reconcile } from './jobBridgeCore'
import { jobView, type Job, type JobEvent, type JobView } from '../shared/jobCore'
import { bindingKey, bindingLine, compareBindings, compareJobs, shadowKey, shadowLine, shadowReport } from './jobShadowCore'
import { bindJobNumbers } from './startBinding'
import { bindWaitRecord } from './jobWaitsHook'
import { compareWaits, waitsKey, waitsLine } from './jobWaitsShadowCore'
import { asOn, asToday, type RunWait } from '../shared/jobWaits'
import { switchMode, tripSwitch } from './featureFlags'
import { getState } from './store'
import { writeFileAtomic } from './atomicWriteCore'
import { healthLog } from './freezeWatch'
import { afterHealthReport } from './health'
import { filesEventText, type FilesEventKind } from '../shared/fileDesk'
import { plansOn } from './jobPlansMode'

const SETTLE_MS = 1_500 // a busy project's passes, at most one per this (Stage 5 S2: shorter while the views read the record)
const SWEEP_MS = 120_000 // every loaded project looked at again (today's answer also moves with reviews and time)
const FIRST_MS = 20_000 // after start-up, before the first import
const STAGGER_MS = 2_000 // between projects on the first import
const SLICE_MS = 25 // the longest the writes of one pass hold the main process before letting other work in

let store: JobStore | null = null
let tripped: string | null = null
const timers = new Map<string, NodeJS.Timeout>()
const busy = new Map<string, Promise<void>>()
const again = new Set<string>()
const logged = new Map<string, string>() // projectId|jobId → the last difference logged
const loggedBinding = new Map<string, string>() // projectId → the last binding counts logged (Stage 5 S3)
const loggedWaits = new Map<string, string>() // projectId → the last wait comparison logged (Stage 5 S1)
const waitsCompared = new Map<string, { sig: string; at: number; report: ReturnType<typeof compareWaits> }>() // the last S1 comparison
const reported = new Set<string>() // projects whose report file was written this run
const reportGen = new Map<string, number>() // projectId → the newest report started (an older one still waiting is dropped)
const stats = { passes: 0, lastMs: 0, maxMs: 0, events: 0 }
let sweep: NodeJS.Timeout | null = null
// Stage 5 S2 (jobReaders.ts): how soon a busy project's pass runs, what runs after each pass (each view's comparison),
// and what joins the project's report file.
let passDelay: () => number = () => SETTLE_MS
type PassHook = (projectId: string, facts: Awaited<ReturnType<typeof factsFor>>, jobs: readonly Job[]) => void
const passHooks: PassHook[] = []
// Each later step's part of the report file (S2's readers, S4's resumes): every one joins it.
const reportExtras: ((projectId: string) => Record<string, unknown> | undefined)[] = []
export const setPassDelay = (fn: () => number): void => { passDelay = fn }
export const onShadowPass = (fn: PassHook): void => { passHooks.push(fn) }
export const setShadowReportExtras = (fn: (projectId: string) => Record<string, unknown> | undefined): void => { reportExtras.push(fn) }

const dataDir = () => app.getPath('userData')
// Runs for "shadow" and "on" (it drives nothing either way); "off", safe mode or tripped off stops it.
export const shadowRuns = (mode: string): boolean => mode !== 'off'
const running = (): boolean => !tripped && shadowRuns(switchMode('jobs.shadow'))

function trip(why: string): void {
  if (tripped) return
  tripped = why
  healthLog('jobs-shadow-off', { why })
  tripSwitch('jobs.shadow', why) // off until the owner turns it on again (Stage 2: a step's own watch fired)
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
}

function storeOf(): JobStore {
  // background: the records and indexes are saved off the main thread, a moment after a job's last change (jobStoreCore.ts).
  store ??= createJobStore(path.join(dataDir(), 'jobs'), { log: (line) => healthLog('jobs-store', { line }), background: {} })
  return store
}

// Writes the differences that changed since they were last logged; returns how many.
function logDifferences(projectId: string, rows: ReturnType<typeof compareJobs>, at: number): number {
  const lines: string[] = []
  for (const r of rows) {
    const k = `${projectId}|${r.jobId}`
    const key = r.verdict === 'agree' ? 'agree' : shadowKey(r)
    if (logged.get(k) === key) continue
    const was = logged.get(k)
    logged.set(k, key)
    if (r.verdict !== 'agree' || (was && was !== 'agree')) lines.push(shadowLine(projectId, r, at))
  }
  return appendShadowLog(lines)
}

// The comparison's log (logs/job-shadow.jsonl): job numbers, fixed labels and counts only.
function appendShadowLog(lines: string[]): number {
  if (!lines.length) return 0
  try {
    const dir = path.join(dataDir(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'job-shadow.jsonl'), lines.join('\n') + '\n')
  } catch {
    // Logging must never be the thing that fails.
  }
  return lines.length
}

// The rest of a pass after whatever else is waiting (timers, the window's requests, I/O).
const nextTurn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

// Only the projects in the list have a pass: activity and asks also come for ids that aren't one (a project removed
// while its helpers still report, a chat's or Tess's job folder, another PC's project). Those passes only failed with
// "Unknown project" in the health log (crash reports 1d4a6c50 and 1853a107: three ids every few minutes, 21 Nov 2026).
const isProject = (projectId: string): boolean => getState().projects.some((p) => p.id === projectId)

async function pass(projectId: string): Promise<void> {
  if (!running()) return
  if (!isProject(projectId)) return
  // The project's jobs read in off the main thread first (19 Nov 2026: a pass before the read-ahead reached the project
  // loaded its every job folder here, on the main thread).
  if (!storeOf().loaded(projectId)) await primeProject(projectId).catch(() => false)
  if (!running() || !storeOf().loaded(projectId)) return
  const facts = await factsFor(projectId)
  if (!running()) return
  const s = storeOf()
  if (s.readOnly(projectId)) return // newer records (a rollback): never written over
  const t0 = performance.now()
  const judged = jobJudgements(facts)
  const judgedMs = performance.now() - t0
  // Each heavy step of the pass in a turn of its own (21 Nov 2026: the owner's main thread stopped 2-4.4 s at a time
  // while helpers worked, inside this pass; scripts/load-stall-check.mjs): other work, the window's answers and the
  // helpers' hooks go in between. A record changed meanwhile is fine: reconcile reads the jobs as they are then.
  await nextTurn()
  if (!running()) return
  const t0b = performance.now()
  const bridgeFacts = { projectId, now: facts.now, runs: facts.runs, submissions: facts.submissions, asks: facts.asks, judged: judged.heads, pausedJobs: facts.pausedJobs, orchestratorPaused: new Map(jobPauses().filter((v) => v.projectId === projectId && v.by === 'orchestrator').map((v) => [v.agentId, v.reason ?? ''])), archives: getState().projects.find((p) => p.id === projectId)?.promptArchives, plansOn: plansOn() }
  const out = reconcile(s.jobs(projectId), bridgeFacts, { nextNo: s.nextNo(projectId) })
  let busyMs = judgedMs + performance.now() - t0b
  if (out.events.length) {
    // One job at a time (one append and one record each), yielding between slices so a first import of a
    // busy project never holds the app (the lag watch logs a tick 250 ms late; a slice stays near SLICE_MS).
    const byJob = new Map<string, JobEvent[]>()
    for (const e of out.events) byJob.set(e.jobId, [...(byJob.get(e.jobId) ?? []), e])
    const cps = new Map<string, typeof out.checkpoints>()
    for (const c of out.checkpoints) cps.set(c.jobId, [...(cps.get(c.jobId) ?? []), c])
    let slice = performance.now()
    for (const [jobId, events] of byJob) {
      if (!running()) return
      const results = s.recordMany(projectId, events)
      const failed = results.filter((r) => !r.ok) as { ok: false; why: string }[]
      if (failed.some((r) => /could not be written/.test(r.why))) return trip(`the job store could not write: ${failed[0].why}`)
      if (failed.length) healthLog('jobs-shadow-refused', { projectId, count: failed.length, first: failed[0].why })
      const warned = results.find((r) => r.ok && r.warning)
      if (warned) healthLog('jobs-store', { projectId, warning: (warned as { warning?: string }).warning })
      for (const cp of cps.get(jobId) ?? []) s.checkpoint(projectId, cp)
      if (performance.now() - slice > SLICE_MS) {
        busyMs += performance.now() - slice
        await new Promise<void>((resolve) => setImmediate(resolve))
        slice = performance.now()
      }
    }
    busyMs += performance.now() - slice
    stats.events += out.events.length
  }
  await nextTurn()
  if (!running()) return
  const t1 = performance.now()
  const jobs = s.jobs(projectId)
  const rows = compareJobs(jobs, { judged: judged.heads, requests: judged.requests, runs: facts.runs })
  busyMs += performance.now() - t1
  stats.passes++
  stats.lastMs = Math.round(busyMs)
  stats.maxMs = Math.max(stats.maxMs, stats.lastMs)
  let differences = logDifferences(projectId, rows, facts.now)
  // Stage 5 S3: each start's saved ids beside today's request and the record's placement (counts in the log
  // when they change, the rows in the report).
  const binding = compareBindings(jobs, facts.runs)
  if (binding.starts && loggedBinding.get(projectId) !== bindingKey(binding)) {
    loggedBinding.set(projectId, bindingKey(binding))
    differences += appendShadowLog([bindingLine(projectId, binding, facts.now)])
    if (binding.unexpected) healthLog('jobs-binding-unexpected', { projectId, count: binding.unexpected })
  }
  // Stage 5 S1: what each recorded wait would show with jobs.waits on, beside today's screens (counts in the log when
  // they change, the rows in the report). Only when some helper has a recorded wait.
  // Recomputed only when the waits (or the runs they sit on) change, or every 30 s: two more readings of the project.
  const sig = facts.runs.filter((r) => r.wait).map((r) => `${r.id}:${r.wait!.for.kind}:${r.wait!.mode}:${r.endedAt ?? ''}:${r.end?.phase ?? ''}`).join(',')
  if (sig) {
    await nextTurn()
    if (!running()) return
  }
  const last = waitsCompared.get(projectId)
  const waits = !sig
    ? null
    : last && last.sig === sig && facts.now - last.at < 30_000
      ? last.report
      : compareWaits(jobs, { projectId, now: facts.now, runs: facts.runs, asks: facts.asks }, facts.runs.some((r) => r.wait?.mode === 'on') ? jobJudgements({ ...facts, runs: facts.runs.map(asToday) }).heads : judged.heads, jobJudgements({ ...facts, runs: facts.runs.map(asOn) }).heads)
  if (waits && waits !== last?.report) waitsCompared.set(projectId, { sig, at: facts.now, report: waits })
  if (waits && loggedWaits.get(projectId) !== waitsKey(waits)) {
    loggedWaits.set(projectId, waitsKey(waits))
    differences += appendShadowLog([waitsLine(projectId, waits, facts.now)])
    if (waits.unexpected) healthLog('jobs-waits-unexpected', { projectId, count: waits.unexpected })
  }
  // Stage 5 S2: each view's answer beside the record's (list_threads, the notices, the phone's data: jobReaders.ts).
  // Each view's comparison in a turn of its own too (the readers' and the plans' each held the thread up to a second).
  for (const hook of passHooks) {
    await nextTurn()
    if (!running()) return
    try { hook(projectId, facts, jobs) } catch (e) { healthLog('jobs-readers-compare', { projectId, error: String(e).slice(0, 300) }) }
  }
  // The report file only when something moved (a busy project makes a pass every couple of seconds).
  if (!out.events.length && !differences && reported.has(projectId)) return
  reported.add(projectId)
  const report = shadowReport(projectId, rows, facts.now, importBalance(jobs, bridgeFacts), binding.starts ? binding : undefined)
  let extras: Record<string, unknown> | undefined
  for (const fn of reportExtras) {
    try { extras = { ...(extras ?? {}), ...(fn(projectId) ?? {}) } } catch { /* that part is rebuilt on the next pass */ }
  }
  try {
    // Written in the background (a pass's report holds every job: its safe write, flushed to the disk, held the main
    // process); a newer report of the same project replaces one still waiting to be renamed.
    const gen = (reportGen.get(projectId) ?? 0) + 1
    reportGen.set(projectId, gen)
    void writeFileAtomic(path.join(path.dirname(s.indexFile(projectId)), 'shadow.json'), JSON.stringify({ ...report, ...(waits ? { waits } : {}), ...(extras ?? {}), pass: { ms: stats.lastMs, maxMs: stats.maxMs, passes: stats.passes, events: out.events.length } }, null, 1), { stillWanted: () => reportGen.get(projectId) === gen }).catch(() => {
      // The report is rebuilt on the next pass.
    })
  } catch {
    // The report is rebuilt on the next pass.
  }
}

// One pass per project at a time; a change while one runs asks for one more after it.
function runPass(projectId: string): void {
  timers.delete(projectId)
  if (!running()) return
  const current = busy.get(projectId)
  if (current) { again.add(projectId); return }
  const p = pass(projectId)
    .catch((e) => healthLog('jobs-shadow-pass', { projectId, error: String(e).slice(0, 300) }))
    .finally(() => {
      busy.delete(projectId)
      if (again.delete(projectId)) schedule(projectId)
    })
  busy.set(projectId, p)
}

function schedule(projectId: string, ms?: number): void {
  if (!running() || timers.has(projectId) || !isProject(projectId)) return
  const t = setTimeout(() => runPass(projectId), ms ?? passDelay())
  t.unref?.()
  timers.set(projectId, t)
}

// The first look at a project's jobs reads every job folder (job.json and its timeline's end); on a busy disk that held
// the main thread 10–41 s at start-up (health logs and the owner's post-restart report, Nov 2026: readLines<loadJob,
// jobShadow via activityForViews and startupPass). So at start every project is loaded ahead, one at a time, with its
// reads off the main thread (jobStoreCore.ts prime): the open project first, then the rest, then any other job folder
// (chats, Tess). A project something needs sooner is loaded then as before, and its fetched bytes are dropped.
let priming: Promise<void> | null = null
// One read-ahead per project at a time, shared with the views that ask first (jobViewsIfLoaded).
let readAhead: ReturnType<typeof createReadAhead> | null = null
const readAheadOf = (): ReturnType<typeof createReadAhead> => (readAhead ??= createReadAhead(storeOf()))
const primeProject = (projectId: string): Promise<boolean> => readAheadOf().prime(projectId)
// Every way in from a timer, a hook or a tool answers from memory only (19 Nov 2026 start-up freeze: the wait desk's
// pass loaded a project's every job folder on the main thread, 10.5 s): a read while the project isn't in yet answers
// as if the record had nothing for it (each caller then does what it does today without the record) and moves its
// read-ahead up; a write waits for the read-ahead and is recorded then, in call order (jobStoreCore.ts createReadAhead).
const held = (projectId: string): boolean => readAheadOf().held(projectId)
const later = (projectId: string, fn: () => void): void => readAheadOf().later(projectId, fn)
export function primeJobRecords(): Promise<void> {
  priming ??= (async () => {
    if (!running()) return
    const s = getState()
    const ids = [...new Set([...(s.selectedProjectId ? [s.selectedProjectId] : []), ...s.projects.map((p) => p.id)])]
    const t0 = performance.now()
    let primed = 0
    for (const id of ids) {
      if (!running()) return
      try { if (await primeProject(id)) primed++ } catch { /* loaded when first needed instead */ }
    }
    // Other job folders (a chat's, Tess's): read only by name, so only folder names that are ids themselves.
    const others = await fs.promises.readdir(storeOf().dir, { withFileTypes: true }).then((d) => d.filter((x) => x.isDirectory() && !ids.includes(x.name)).map((x) => x.name), () => [] as string[])
    for (const id of others) {
      if (!running()) return
      try { if (await primeProject(id)) primed++ } catch { /* loaded when first needed instead */ }
    }
    healthLog('jobs-store', { line: `jobs read ahead off the main thread: ${primed} of ${ids.length + others.length} projects in ${Math.round(performance.now() - t0)} ms` })
  })()
  return priming
}

export function setupJobShadow(): void {
  // Stage 5 S3: a start may name a job or task by its number (J12, J12·T2): looked up in the record while it runs.
  try { bindJobNumbers({
    jobByNo: (projectId, no) => { const j = running() && held(projectId) ? storeOf().jobs(projectId).find((x) => x.no === no) : undefined; return j ? { key: j.legacy?.keys?.[0] ?? '', ...(j.requests[0] ? { requestId: j.requests[0].submissionId } : {}) } : undefined },
    taskByNo: (projectId, job, task) => {
      const j = running() && held(projectId) ? storeOf().jobs(projectId).find((x) => x.no === job) : undefined
      const t = j?.tasks.find((x) => x.no === task)
      return j && t?.legacy?.root ? { key: j.legacy?.keys?.[0] ?? '', root: t.legacy.root, ...(j.requests[0] ? { requestId: j.requests[0].submissionId } : {}) } : undefined
    },
    byId: (projectId, id) => {
      if (!running() || !held(projectId)) return undefined
      for (const j of storeOf().jobs(projectId)) {
        if (j.id === id) return { key: j.legacy?.keys?.[0] ?? '', ...(j.requests[0] ? { requestId: j.requests[0].submissionId } : {}) }
        const t = j.tasks.find((x) => x.id === id)
        if (t) return { key: j.legacy?.keys?.[0] ?? '', ...(t.legacy?.root ? { root: t.legacy.root } : {}), ...(j.requests[0] ? { requestId: j.requests[0].submissionId } : {}) }
      }
      return undefined
    },
    numbersOf: (projectId, jobId, taskId) => {
      const j = running() && held(projectId) ? storeOf().jobs(projectId).find((x) => x.id === jobId) : undefined
      return j ? { job: j.no, ...(j.tasks.find((t) => t.id === taskId) ? { task: j.tasks.find((t) => t.id === taskId)!.no } : {}) } : undefined
    },
    // Stage 6 T7: the task's place in its job (task 2 of 3, after J12·T1), for its start packet.
    placeOf: (projectId, jobId, taskId) => {
      const j = running() && held(projectId) ? storeOf().jobs(projectId).find((x) => x.id === jobId) : undefined
      const tasks = j ? [...j.tasks].sort((a, b) => a.no - b.no) : []
      const at = tasks.findIndex((t) => t.id === taskId)
      if (!j || at < 0) return undefined
      return { index: at + 1, of: tasks.length, ...(at > 0 ? { after: `J${j.no}·T${tasks[at - 1].no}` } : {}) }
    }
  }) } catch { /* the numbers are only a convenience: starts name jobs by thread id too */ }
  onActivityChange((projectId) => schedule(projectId), 'job shadow')
  // Every project's jobs read in ahead of their first use, off the main thread (freeze fix, Nov 2026).
  app.whenReady().then(primeJobRecords, () => {})
  // Stage 5 S1: the wait desk (jobWaits.ts) records each wait's begin and end on its task at once.
  bindWaitRecord(recordJobWait)
  onAskList((list) => { for (const id of new Set(list.map((r) => r.projectId))) schedule(id) })
  // The first import, project by project, once start-up has settled (counted from the healthy report,
  // health.ts afterHealthReport); then a slow sweep.
  afterHealthReport(FIRST_MS, () => {
    if (!running()) return
    getState().projects.forEach((p, i) => schedule(p.id, i * STAGGER_MS))
  })
  sweep = setInterval(() => {
    if (!running()) return
    for (const p of getState().projects) schedule(p.id, Math.random() * 10_000)
  }, SWEEP_MS)
  sweep.unref?.()
}

// Stage 5 S1: a wait began or ended on the helper's task (the wait desk, jobWaits.ts), recorded at once. Skipped when the
// record already says so (the next pass would find nothing to add: no event is recorded twice, design 10.3), or when
// the helper isn't in the record yet (its first pass places it, with its wait).
export function recordJobWait(projectId: string, agentId: string, kind: 'wait.began' | 'wait.ended', w: Pick<RunWait, 'for'>, text: string, at: number): void {
  if (!running()) return
  if (!held(projectId)) return later(projectId, () => recordJobWait(projectId, agentId, kind, w, text, at))
  const s = storeOf()
  if (s.readOnly(projectId)) return
  for (const j of s.jobs(projectId)) {
    const t = j.tasks.find((x) => x.agents.some((a) => a.id === agentId))
    if (!t) continue
    if (kind === 'wait.began' && t.state === 'waiting' && JSON.stringify(t.waitFor) === JSON.stringify(w.for)) return
    if (kind === 'wait.ended' && t.state !== 'waiting') return
    const cardId = w.for.kind === 'you' ? w.for.cardId : undefined
    const r = s.record(projectId, { kind, at, by: 'evani', jobId: j.id, taskId: t.id, text: text.slice(0, 300), data: kind === 'wait.began' ? { waitFor: w.for, ...(cardId ? { cardId } : {}) } : { why: text.slice(0, 300) } })
    if (!r.ok && /could not be written/.test(r.why)) trip(`the job store could not write: ${r.why}`)
    return
  }
}

// Stage 5b (docs/refactor/stage5b-file-coordination.md 9): a shared-file entry on the job's timeline (reserved,
// released, submitted, accepted, sent back), in plain words (src/shared/fileDesk.ts filesEventText), timeline only.
// C1 adds the kinds and this one writer; C2 (reservations) and C4 (acceptance) record them. False when it wasn't
// recorded (the record is off, read only, or doesn't know the job or task).
export function recordFilesEvent(projectId: string, e: { kind: FilesEventKind; jobId: string; taskId?: string; at: number; paths: readonly string[]; why?: string; changeSet?: string; submission?: string; reason?: string }): boolean {
  if (!running()) return false
  // Not read in yet: recorded once it is (true: taken, as when it is recorded at once).
  if (!held(projectId)) { later(projectId, () => { recordFilesEvent(projectId, e) }); return true }
  const s = storeOf()
  if (s.readOnly(projectId)) return false
  const text = filesEventText(e.kind, e)
  const r = s.record(projectId, { kind: e.kind, at: e.at, by: 'evani', jobId: e.jobId, ...(e.taskId ? { taskId: e.taskId } : {}), text, data: { paths: e.paths.slice(0, 50), ...(e.why ? { why: e.why } : {}), ...(e.changeSet ? { changeSet: e.changeSet } : {}), ...(e.submission ? { submission: e.submission } : {}) } })
  if (!r.ok && /could not be written/.test(r.why)) trip(`the job store could not write: ${r.why}`)
  return r.ok
}

// Before quitting: indexes due are saved; nothing else is pending (every event is saved as it is recorded).
export function flushJobShadow(): void {
  if (sweep) clearInterval(sweep)
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
  try { store?.flush() } catch { /* best effort while quitting */ }
}

// For the shared file record (Stage 5b C0, fileDesk.ts): a project's jobs as the record holds them, to name the job
// and task of an agent's step and to see a task's ending (its changes are compacted then). null while it isn't running.
// null too while the project isn't read in yet (its read-ahead is moved up): jobRecordsLater runs a caller's step then.
export const jobRecordsOf = (projectId: string): readonly Job[] | null => (running() && held(projectId) ? storeOf().jobs(projectId) : null)
/** True when `fn` was put off until the project's jobs are read in (the record runs, but they aren't in memory yet). */
export function jobRecordsLater(projectId: string, fn: () => void): boolean {
  if (!running() || storeOf().loaded(projectId)) return false
  later(projectId, () => { if (running()) fn() })
  return true
}

// Stage 5 S2 (jobReaders.ts): the change feed (every saved change, straight after it is written) and a project's views,
// while the record runs; nothing (and no subscription that fires) when it doesn't.
export const onJobChange = (fn: (c: JobChange) => void): (() => void) => storeOf().onChange((c) => { if (running()) fn(c) })
export const jobViewsOf = (projectId: string): JobView[] => (running() && held(projectId) && !storeOf().readOnly(projectId) ? storeOf().jobs(projectId).map(jobView) : [])
// Whether the project's jobs are in memory (its views can be read without loading them here); moves its read-ahead up.
export const jobViewsHeld = (projectId: string): boolean => running() && held(projectId)
// The same, but never loading a project's jobs on the main thread (the activity update, jobReaders.ts): null while they
// aren't read in yet, and onJobsPrimed's listeners hear once they are (jobStoreCore.ts createReadAhead).
export const jobViewsIfLoaded = (projectId: string): JobView[] | null => (running() ? readAheadOf().ifLoaded(projectId, () => jobViewsOf(projectId)) : [])
export const onJobsPrimed = (fn: (projectId: string) => void): void => readAheadOf().onReady((projectId) => { if (running()) fn(projectId) })
export const jobRecordRuns = (): boolean => running()
export const jobTimelineOf = (projectId: string, jobId: string) => (running() && held(projectId) ? storeOf().timeline(projectId, jobId) : [])

// Stage 5 S4 (jobResume.ts): the resume engine records its own events (picking-back-up, carried-on …) on the task at
// once, reads the task's checkpoints, and asks for a pass now when a helper isn't placed yet. Nothing while the record
// doesn't run (the engine then leaves the work to today's path).
export function recordJobEvent(projectId: string, e: JobEvent): boolean {
  if (!running()) return false
  // Not read in yet: recorded once it is (true: taken, as when it is recorded at once).
  if (!held(projectId)) { later(projectId, () => { recordJobEvent(projectId, e) }); return true }
  const s = storeOf()
  if (s.readOnly(projectId)) return false
  const r = s.record(projectId, e)
  if (!r.ok && /could not be written/.test(r.why)) trip(`the job store could not write: ${r.why}`)
  return r.ok
}
export const jobCheckpointsOf = (projectId: string, jobId: string) => (running() && held(projectId) ? storeOf().checkpoints(projectId, jobId) : [])
export function jobCheckpointNow(projectId: string, cp: Parameters<JobStore['checkpoint']>[1]): boolean {
  if (!running()) return false
  if (!held(projectId)) { later(projectId, () => { jobCheckpointNow(projectId, cp) }); return true }
  if (storeOf().readOnly(projectId)) return false
  return storeOf().checkpoint(projectId, cp)
}
export async function jobPassNow(projectId: string): Promise<void> {
  if (!running()) return
  const t = timers.get(projectId)
  if (t) { clearTimeout(t); timers.delete(projectId) }
  runPass(projectId)
  await busy.get(projectId)
}

// For a support look (and tests): where it stands.
export const jobShadowStatus = () => ({ running: running(), tripped, ...stats })
export const jobStoreForTests = (): JobStore => storeOf()
