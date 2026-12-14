// "Where time goes", the main side: one recorder (src/shared/timeSplit.ts createTimeBook) for every
// project, fed by
//   - the step hooks (workHabitsHook.ts, the same Pre/PostToolUse timing as the clock line),
//   - the SDK's messages of each orchestrator and its workers (chat.ts handleSdkMessage): model
//     requests, time to first token, cache use, conversation tidying, API retries,
//   - helper calls and QQloop reviews (their result: duration, model time, usage),
//   - Evani.App's own cards and pauses (timeSplitWire.ts: permission cards, paused jobs, start-up),
//   - any other AI's engine-neutral events (src/shared/engineTiming.ts): Codex workers' and helpers'
//     `codex exec --json` stream, the OpenAI chat's app-server notifications.
// Old jobs on another AI recorded before that (no AI time, no steps) are recounted when shown, from
// that AI's own saved log when it has the detail (setOldJobReader, timeSplitWire.ts); the saved
// records stay as they are.
// Finished jobs go to <userData>/time-split (timeSplitCore.ts), kept 30 days. Settings > Chat & agents >
// "Where time goes" turns recording off (nothing new is kept). Nothing here throws into its callers.

import type { WebContents } from 'electron'
import { addSplits, createTimeBook, emptySplit, recountJob, runSplits, splitJob, summaryOf, timeReport, timeSplitOn, type JobRecord, type JobSummary, type Split, type TimeReport } from '../shared/timeSplit'
import { codexAppServerEvents, codexExecEvents, type EngineEvent, type EngineUsage } from '../shared/engineTiming'
import { createTimeStore, type TimeStore } from './timeSplitCore'
import { getState } from './store'
import { helperBudget } from './helperBudget'

let store: TimeStore | null = null
let ui: WebContents | null = null
let dirty = false
const changedProjects = new Set<string>()
let tellTimer: ReturnType<typeof setTimeout> | null = null
const PRIME_AFTER_MS = 3000 // after start: the day files are read into the index (timeSplitCore.ts prime)

const book = createTimeBook({
  now: () => Date.now(),
  enabled: () => {
    try {
      return !!store && timeSplitOn(getState().settings)
    } catch {
      return false
    }
  },
  onClose: (job) => store?.append(job),
  onChange: (projectId) => {
    dirty = true
    tellSoon(projectId)
  }
})

// The open Threads list and page are told at most every 2 s.
function tellSoon(projectId: string): void {
  changedProjects.add(projectId)
  tellTimer ??= setTimeout(() => {
    tellTimer = null
    const ids = [...changedProjects]
    changedProjects.clear()
    if (ui && !ui.isDestroyed()) for (const id of ids) ui.send('timeSplit:update', id)
  }, 2000)
}

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn()
  } catch {
    return fallback
  }
}

// Start recording (dir: <userData>). Restores the jobs running when Evani.App last closed, prunes
// days past 30, then keeps the running jobs saved every minute.
export function startTimeSplit(userData: string, join: (...p: string[]) => string): void {
  if (store) return
  safe(() => {
    // Lazy: the last 30 days' day files are never read on a request (the first thread-times read held the main thread
    // for the whole read). They are read in slices off the main thread a moment after start, and the screens are told
    // to look again when they are in (a request before that gets what is in so far).
    store = createTimeStore({ dir: join(userData, 'time-split'), now: () => Date.now(), lazy: true })
    book.restore(store.loadOpen())
    store.prune()
    const primed = store
    primed.onReady(() => {
      for (const p of safe(() => getState().projects, [] as { id: string }[])) tellSoon(p.id)
    })
    const primeTimer = setTimeout(() => void primed.prime(), PRIME_AFTER_MS)
    primeTimer.unref?.()
    let lastPrune = Date.now()
    const timer = setInterval(() => {
      safe(() => {
        book.sweep()
        if (dirty || book.open().length) flushTimeSplit()
        if (Date.now() - lastPrune > 6 * 3600_000) {
          lastPrune = Date.now()
          store?.prune()
        }
      }, undefined)
    }, 60_000)
    timer.unref?.()
  }, undefined)
}

export function flushTimeSplit(): void {
  safe(() => {
    if (!store) return
    store.saveOpen(book.snapshot())
    dirty = false
    store.saveNames(Object.fromEntries(getState().projects.map((p) => [p.id, p.name])))
  }, undefined)
}

export function setTimeSplitUi(webContents: WebContents): void {
  ui = webContents
}

// The recorder, for the listeners (timeSplitWire.ts) and the step hook.
export const timeBook = book

// A step's start or end (workHabitsHook.ts). run: the worker's agent id, or null for the orchestrator.
export function timeStep(phase: 'pre' | 'post', projectId: string | undefined, input: any): void {
  if (!projectId) return
  safe(() => {
    const run = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : null
    const id = String(input?.tool_use_id ?? '')
    if (phase === 'pre') book.stepStart(projectId, run, id, String(input?.tool_name ?? ''), input?.tool_input)
    else book.stepEnd(projectId, run, id, { background: !!input?.tool_response?.backgroundTaskId || input?.tool_input?.run_in_background === true })
  }, undefined)
}

// Every SDK message of an orchestrator session, its workers' too (chat.ts).
export function timeSdkMessage(projectId: string, m: unknown): void {
  safe(() => book.sdkMessage(projectId, m), undefined)
}

// Every SDK message of a worker running in a session of its own (workerAccount.ts, threadDirect.ts):
// its top-level messages are the worker's, so its model requests are counted for its run, not lost.
export function timeWorkerMessage(projectId: string, runId: string, m: unknown): void {
  if (!runId) return
  helperBudget?.claudeMessage(runId, m)
  safe(() => book.sdkMessage(projectId, m, runId), undefined)
}

// A helper call or QQloop review that finished, from its result message.
export function timeHelperRun(projectId: string, kind: string, result: unknown, o: { reviewer?: boolean } = {}): void {
  safe(() => book.helperRun(projectId, kind, result, o), undefined)
}

// The AI a job runs on, when not Claude (run null: the orchestrator's turn).
export function timeRunEngine(projectId: string, run: string | null, engine: string, model?: string): void {
  safe(() => book.engine(projectId, run, engine, model), undefined)
}

// Engine-neutral events of a running job (engineTiming.ts).
export function timeEngineEvents(projectId: string, run: string | null, events: readonly EngineEvent[], o: { steps?: boolean; engine?: string } = {}): void {
  if (!projectId || !events.length) return
  safe(() => {
    for (const ev of events) book.engineEvent(projectId, run, ev, o)
  }, undefined)
}

// One `codex exec --json` event of a Codex worker (workerAccount.ts).
export function timeCodexEvent(projectId: string, runId: string, ev: unknown): void {
  if (!runId) return
  timeEngineEvents(projectId, runId, safe(() => codexExecEvents(ev), []), { engine: 'codex' })
}

// One app-server notification of the OpenAI chat (codexChat.ts): its turns and AI stretches. Its
// steps are timed by the chat's step hooks already, so here they only end and restart the AI's time.
export function timeCodexChatEvent(projectId: string, method: string, params: unknown): void {
  timeEngineEvents(projectId, null, safe(() => codexAppServerEvents(method, params), []), { steps: false, engine: 'codex' })
}

// ---- Old jobs on another AI, recounted from its own saved log ----

export interface OldJobLog {
  events: EngineEvent[]
  usage?: EngineUsage
  model?: string
  engine: string
  steps: boolean // false: its steps were timed already (the chat's step hooks)
}
let oldJobReader: ((job: JobRecord | JobSummary) => OldJobLog | null) | null = null
const recounted = new Map<string, JobRecord | null>()

export function setOldJobReader(read: (job: JobRecord | JobSummary) => OldJobLog | null): void {
  oldJobReader = read
  recounted.clear()
  recountedSplits.clear()
  recountWaiting.clear()
}

// Recorded before its AI's events were read: no AI time and no steps of its own.
const needsRecount = (j: JobRecord | JobSummary): boolean =>
  j.end !== undefined && !j.untimed && (j.kind === 'worker' || j.kind === 'orchestrator') && !j.usage.requests && (j.split?.model ?? 0) === 0 && (j.kind === 'orchestrator' || (j.split?.tools ?? 0) === 0)

// The job as recounted (spans and split), or null when it needs none or its log can't tell.
function recountOf(job: JobRecord | JobSummary, full?: () => JobRecord | null): JobRecord | null {
  if (!oldJobReader || !needsRecount(job)) return null
  if (recounted.has(job.id)) return recounted.get(job.id)!
  let out: JobRecord | null = null
  try {
    const log = oldJobReader(job)
    const base = log ? ('spans' in job ? job : full?.()) : null
    if (log && base) out = recountJob(base, log.events, { usage: log.usage, model: log.model, engine: log.engine, steps: log.steps })
  } catch {
    out = null
  }
  recounted.set(job.id, out)
  if (recounted.size > 1000) recounted.delete(recounted.keys().next().value!)
  return out
}

// ---- What the screens ask for ----

// The Threads list's recounts, off its request. A recount reads the other AI's saved log and the job's day file
// from the disk; the list asks for its lines on every switch to a project and every few seconds while shown, so
// it never waits for one. It gets a job's time as recorded, the recount is done a moment later (one job at a
// time, a pause between), and the list is told to look again. Only the split is kept here (small), for many jobs.
export const RECOUNT_PAUSE_MS = 50
const RECOUNTED_SPLITS_MAX = 20_000
const recountedSplits = new Map<string, Split | null>()
const recountWaiting = new Map<string, JobSummary>()
let recountTimer: ReturnType<typeof setTimeout> | null = null

function recountNext(): void {
  recountTimer = null
  const job = recountWaiting.values().next().value
  if (!job) return
  recountWaiting.delete(job.id)
  const split = safe(() => recountOf(job, () => store?.job(job.id, job.end) ?? null)?.split ?? null, null)
  recountedSplits.set(job.id, split)
  if (recountedSplits.size > RECOUNTED_SPLITS_MAX) recountedSplits.delete(recountedSplits.keys().next().value!)
  if (split) tellSoon(job.project)
  if (recountWaiting.size) {
    recountTimer = setTimeout(recountNext, RECOUNT_PAUSE_MS)
    recountTimer.unref?.()
  }
}

// A finished job's split for the Threads list: recounted when that is known already, as recorded until then.
function listSplit(j: JobSummary): Split {
  if (!oldJobReader || !needsRecount(j)) return j.split
  if (recountedSplits.has(j.id)) return recountedSplits.get(j.id) ?? j.split
  if (!recountWaiting.has(j.id)) {
    recountWaiting.set(j.id, j)
    if (!recountTimer) {
      recountTimer = setTimeout(recountNext, RECOUNT_PAUSE_MS)
      recountTimer.unref?.()
    }
  }
  return j.split
}

// Each run's time so far (finished jobs and the one running), for the line on each thread.
export function threadSplits(projectId: string): Record<string, Split> {
  return safe(() => {
    const now = Date.now()
    // The orchestrator's line is its latest turn only (all turns would grow forever): runSplits leaves its turns out.
    const { byRun, lastTurn } = runSplits(store?.summaries() ?? [], projectId, listSplit)
    const add = (run: string, split: Split): void => {
      if (run === 'orchestrator') return
      const list = byRun.get(run)
      if (list) list.push(split)
      else byRun.set(run, [split])
    }
    const running = book.view(projectId)
    for (const j of running) add(j.run, splitJob(j, now))
    for (const { job, until } of book.waitingToResume(projectId)) add(job.run, splitJob({ ...job, end: until }, until))
    const out: Record<string, Split> = {}
    for (const [run, xs] of byRun) out[run] = addSplits(xs)
    const live = running.find((j) => j.run === 'orchestrator')
    if (live) out.orchestrator = splitJob(live, now)
    else if (lastTurn) out.orchestrator = listSplit(lastTurn)
    return out
  }, {})
}

// One thread's jobs with their spans (the timeline), oldest first.
export function threadJobs(projectId: string, runIds: string[]): JobRecord[] {
  return safe(() => {
    const ids = runIds.filter((r) => typeof r === 'string' && r).slice(0, 50)
    if (!ids.length) return []
    const now = Date.now()
    let closed = store?.jobsOf(projectId, ids) ?? []
    // The orchestrator's timeline: its latest turn only.
    if (ids.includes('orchestrator')) closed = closed.filter((j) => j.run !== 'orchestrator').concat(closed.filter((j) => j.run === 'orchestrator').slice(-1))
    const open = [
      ...book.view(projectId).map((j) => ({ ...j, split: splitJob(j, now) })),
      ...book.waitingToResume(projectId).map(({ job, until }) => ({ ...job, end: until, how: 'cut-off' as const, spans: job.spans.map((s) => ({ ...s })), split: splitJob({ ...job, end: until }, until) }))
    ].filter((j) => ids.includes(j.run))
    if (open.some((j) => j.run === 'orchestrator')) closed = closed.filter((j) => j.run !== 'orchestrator')
    closed = closed.map((j) => recountOf(j) ?? j)
    return [...closed, ...open].sort((a, b) => a.start - b.start)
  }, [])
}

// The 7/30-day page: one project, or every project (projectId null).
export function timeSplitReport(projectId: string | null, days: number): TimeReport & { on: boolean; names: Record<string, string> } {
  const now = Date.now()
  const d = days === 7 ? 7 : 30
  const from = new Date(now)
  from.setHours(0, 0, 0, 0)
  const start = from.getTime() - (d - 1) * 86400_000
  const names: Record<string, string> = {}
  const on = safe(() => timeSplitOn(getState().settings), true)
  for (const p of safe(() => getState().projects, [] as { id: string; name: string }[])) names[p.id] = p.name
  return safe(
    () => {
      const running = book.view().map((j) => summaryOf({ ...j, end: now, split: splitJob(j, now) }))
      const r = timeReport([...(store?.summaries() ?? []), ...running], { from: start, to: now + 1, ...(projectId ? { project: projectId } : {}) })
      return { ...r, on, names }
    },
    { ...timeReport([], { from: start, to: now + 1 }), split: emptySplit(), on, names }
  )
}
