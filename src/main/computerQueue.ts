// The computer queue, wired to the running app (the scheduler: computerQueueCore.ts; rules and words:
// src/shared/computerQueue.ts). Heavy jobs only: a helper's Bash or PowerShell test run, build, type check, spec check
// or dev server waits here for a slot before it runs. Nothing else ever waits: the orchestrator's own steps, question
// cards, orchestrator replies and the owner's own messages are never held.
//
//   Claude helpers   the PreToolUse step check (orchestrator.ts, gateChain.ts 'computerQueue') waits on the slot's
//                    promise: zero tokens, no polling. Its end (PostToolUse / PostToolUseFailure / PermissionDenied:
//                    computerQueueStepEnd, its own hook in orchestrator.ts; activity.ts's hook listeners never hear
//                    those for helpers) gives the slot back, and so does the helper's next shell step. A step that went
//                    on in the background keeps it until Claude Code says that task ended (task_notification, the
//                    <task-notification> turn, background_tasks_changed: chat.ts / workerAccount.ts / threadDirect.ts
//                    feed queueSdkMessage), or its programs are gone (a look every LOOK_EVERY_MS while one runs).
//   OpenAI helpers   their guard can't hold a step for long (codexGuardCore.ts CODEX_HOOK_WAIT_MS): a heavy step that
//                    can't start yet is refused with its place in line, kept for its retry (KEEP_PLACE_MS); the slot
//                    comes back at its next step.
// A helper that ends, is stopped or paused, or whose project is paused, gives its slots back and never starts one
// (held(), asked at every start, on activity changes and every SWEEP_EVERY_MS). Nothing is held across a restart.
// The owner's controls (limit, pause, order, priority, Stop) come from the panel and Settings over IPC (index.ts) and
// persist in <userData>/computer-queue.json; every change is sent to the window as computerQueue:update.

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, type WebContents } from 'electron'
import { GONE_MIN_AGE_MS, HOLD_CAP_MS, appRunJob, cappedTestCommand, arrivesPaused, createComputerQueue, gateHeldWhy, runHeldWhy, takenOutWords, type Admission, type GateView, type SavedQueue } from './computerQueueCore'
import { createQueueLog, formatAuditLine, LOG_FILE_NAME } from './computerQueueLog'
import { backgroundEnds } from './backgroundEndsCore'
import { cpuForced, gpuHeavyText } from '../shared/gpuBrowserFlags'
import { COMPUTER_QUEUE_WAITING, MOTION_EXPORT_PREFIX, MOTION_SOUND_PREFIX, isMotionSoundJob, QUEUE_TOOLS, heavyCommand, heavyOfKind, heavyStepOf, heavyWithScripts, isMotionExportJob, ordinal, priorityFor, scriptFilesIn, startedAfterWait, taskEndsIn, type HeavyCommand, type QueuePriority, type QueueView } from '../shared/computerQueue'
import type { AgentComputerQueue } from '../shared/tabAbilities'
import { createOutsideLoad, gpuHolders, outsidePrograms } from './computerQueueOutsideCore'
import { gpuCardBusy } from './gpuReading'
import type { ProcView } from '../shared/procs'
import { commandsCpu } from './bgProbe'
import { hostedEnginePid } from './helperHostRoots'
import { setQueueRoots, tellRunStopped } from './runStopNotices'

// The id of a helper's watch by ancestry (its PowerShell and cmd shells; computerQueueCore.ts WatchInput.under).
const SHELL_TREE_ID = 'shells:'
import { cpuReading } from './cpuReading'
import { budgetPercentOf } from '../shared/resourceBudget'
import { killTree } from './killTree'
import { closeJobLeftovers } from './procRegistry'
import { getActivity, onActivityChange, onHookEvent } from './activity'
import { getState } from './store'
import { toolGate } from './toolGate'
import { timeBook } from './timeSplit'
import { boostRows, type BoostRow } from '../shared/requestBoost'
import { shownPromptGroups } from '../shared/threadTopics'
import { memoryNow, oneAtATimeWhy } from './systemMemory'
import { usedPercentOf } from './systemMemoryCore'

const log = (line: string) => console.log(`[computer queue] ${line}`)

let file: string | null = null
const fileOf = (): string | null => {
  if (file) return file
  try { file = path.join(app.getPath('userData'), 'computer-queue.json') } catch { return null }
  return file
}

// The admission log: <userData>/logs/computer-queue.log, the last 500 lines (computerQueueLog.ts).
let admissionLog: ReturnType<typeof createQueueLog> | null = null
const admissionLogFile = (): string | null => {
  try { return path.join(app.getPath('userData'), 'logs', LOG_FILE_NAME) } catch { return null }
}
export const admissionLogPath = (): string | null => admissionLogFile()

let ui: WebContents | null = null
let tellTimer: ReturnType<typeof setTimeout> | null = null
const listeners: ((view: QueueView) => void)[] = []
// While heavy jobs run, the process register watches closely (procRegistry.ts, the 2-second sampler in queueUsage.ts),
// so what a job's scripts start is traced to it even if the script ends at once (2026-11-08).
const REGISTER_LEASE_MS = 90_000
function watchJobsClosely(): void {
  if (process.platform !== 'win32' || !queue.runningJobs().length) return
  void import('./queueUsage').then((m) => m.leaseSamplerFor(REGISTER_LEASE_MS)).catch(() => undefined)
}
function tell(): void {
  watchJobsClosely()
  // A burst of changes: one update.
  tellTimer ??= setTimeout(() => {
    tellTimer = null
    const v = queue.view()
    if (ui && !ui.isDestroyed()) ui.send('computerQueue:update', v)
    for (const l of listeners) try { l(v) } catch { /* never breaks the queue */ }
  }, 120)
  tellTimer.unref?.()
}

let stopper: ((projectId: string, runId: string, taskId: string) => Promise<boolean> | boolean) | null = null

export const queue = createComputerQueue({
  now: () => Date.now(),
  cores: Math.max(1, os.cpus()?.length || 4),
  memBytes: os.totalmem(),
  // Memory short, or a careful start after closing unexpectedly twice: one heavy job at a time (systemMemory.ts).
  oneAtATime: oneAtATimeWhy,
  load() {
    const f = fileOf()
    if (!f || !fs.existsSync(f)) return null
    return JSON.parse(fs.readFileSync(f, 'utf8')) as SavedQueue
  },
  save(s) {
    const f = fileOf()
    if (!f) return
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const tmp = `${f}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
    fs.renameSync(tmp, f)
  },
  changed: tell,
  schedule(at, fn) {
    const t = setTimeout(fn, Math.max(0, at - Date.now()))
    t.unref?.()
    return () => clearTimeout(t)
  },
  stopCommand(job) {
    // A Motion export: Stop in the queue stops the export itself (motion.ts), as its own Stop export button does.
    if (isMotionExportJob(job.id)) {
      try { motionStopper?.(job.id.slice(MOTION_EXPORT_PREFIX.length)) } catch { /* the export ends by itself */ }
      return
    }
    // A Motion sound for Play: a few seconds of work in the window's background worker; its place is given back now.
    if (isMotionSoundJob(job.id)) return
    // Evani.App's own re-run of a worker's check (gate_recheck): Stop on its row ends that run (orchestratorUnstick.ts).
    if (job.id.startsWith(APP_CHECK_PREFIX)) {
      try { appCheckStopper?.(job.id) } catch { /* it ends by itself */ }
      return
    }
    // The merge line's check of a candidate (mergeLine.ts): Stop on its row ends that run; its branch is sent back.
    if (job.id.startsWith(MERGE_LINE_PREFIX)) {
      try { mergeLineStopper?.(job.id) } catch { /* it ends by itself */ }
      return
    }
    // Evani.commons check (the worker script's drain): Stop on its row ends it by its PID (commons.ts).
    if (job.id.startsWith(COMMONS_CHECK_PREFIX)) {
      try { commonsCheckStopper?.(job.id.slice(COMMONS_CHECK_PREFIX.length)) } catch { /* it ends by itself */ }
      return
    }
    // The helper that owns it is told what was stopped, why, and what to do next (runStopNotices.ts); not a leftover's
    // (its helper has ended).
    if (!job.leftover) tellRunStopped(job.projectId, job.runId, {
      what: `your command \`${String(job.command ?? '').replace(/\s+/g, ' ').slice(0, 160)}\``,
      why: 'the owner stopped it in the computer queue',
      next: "Run it again only if your task still needs it, narrower if you can; otherwise carry on with the rest. Don't wait on it."
    })
    // Its task through its session while the helper lives; an adopted program or an ended helper's leftover by its
    // programs' ids (the ones the queue's own look found for this job; never by name).
    if (job.taskId && stopper && !job.leftover) {
      void Promise.resolve(stopper(job.projectId, job.runId, job.taskId)).catch(() => undefined)
      return
    }
    for (const pid of job.pids ?? []) endTree(pid)
  },
  log,
  audit(r) {
    if (!admissionLog) {
      const f = admissionLogFile()
      if (!f) return
      admissionLog = createQueueLog(f)
    }
    admissionLog.append(formatAuditLine(r))
  },
  held: ({ projectId, runId }) => heldReason(projectId, runId),
  cpu: () => cpuReading(),
  budget: () => budgetPercentOf(getState().settings),
  // Memory in use now (0-100): over the budget, new heavy jobs wait (one always runs).
  // On a Mac macOS's own "available" figure, not os.freemem() (always ~1-2%: systemMemoryCore.ts usedPercentOf); Windows and Linux as before.
  ram: () => usedPercentOf(memoryNow()),
  memory: () => {
    const m = memoryNow()
    return { totalBytes: m.totalBytes, availBytes: m.availBytes }
  },
  // A job's end: what its programs left running is closed (procRegistry.ts: only what Evani.App recorded, by id).
  ended: (job, why) => {
    void closeJobLeftovers({ pids: job.pids, sessionPid: hostedEnginePid(job.runId), since: job.startedAt, queuedAt: job.queuedAt, why }).catch(() => 0)
  },
  // The open projects, for the By project list (chats are not projects), and their recent work (24 hours: recentWork).
  projects: () => getState().projects.filter((p) => !p.quickChat).map((p) => ({ id: p.id, name: p.name })),
  recent: () => recentWork(),
  // The lightning's rows: the last look at each boosted project's Threads tab (refreshRows below).
  rows: (projectId) => rowCache.get(projectId)?.rows ?? null,
  // Heavy programs helpers started outside the queue: the processes panel's last look (setQueueOutsideSource below).
  outside: (running) => outsidePrograms(procLook, running, os.totalmem(), outsideLoad),
  // Rendering browsers that list leaves out still hold the graphics card's place (SAFE-17): by the card's own reading.
  gpuHolders: (running) => gpuHolders(procLook, running, outsideLoad, gpuCardBusy())
})

// ---- Heavy programs started outside the queue (computerQueueOutsideCore.ts) ----
// The processes panel (procManager.ts) looks at the whole PC every 5 seconds and ties each heavy program to its project
// and helper; its view is kept here as it changes (no look of the queue's own). index.ts wires it, so this file never
// imports the process manager.
let procLook: ProcView | null = null
const outsideLoad = createOutsideLoad()
export function setQueueOutsideSource(first: () => ProcView | null, onChange: (fn: (v: ProcView) => void) => unknown): void {
  try { procLook = first() } catch { procLook = null }
  outsideLoad.record(procLook, Date.now())
  onChange((v) => {
    procLook = v
    outsideLoad.record(v, Date.now())
    try { queue.outsideChanged() } catch { /* never breaks the process list */ }
  })
  try { queue.outsideChanged() } catch { /* as above */ }
}

// A script a helper runs or sources (bash part.sh a1, source env.sh), read for the step check: its own wrappers and the
// heavy commands inside it. Git Bash's /e/… is E:/…; a relative path is from the step's folder. Small files only.
const SCRIPT_MAX_BYTES = 64 * 1024
function scriptReader(cwd: unknown): (file: string) => string | null {
  const base = typeof cwd === 'string' && cwd ? cwd : process.cwd()
  return (file) => {
    let f = file.trim()
    if (!f || /[$`*?]/.test(f)) return null
    const drive = (p: string) => p.replace(/^\/([a-zA-Z])\//, (_m, d: string) => `${d.toUpperCase()}:/`)
    f = drive(f).replace(/^~(?=[\\/])/, os.homedir())
    const full = path.isAbsolute(f) ? f : path.resolve(drive(base), f)
    try {
      const st = fs.statSync(full)
      if (!st.isFile() || st.size > SCRIPT_MAX_BYTES) return null
      return fs.readFileSync(full, 'utf8')
    } catch {
      return null
    }
  }
}
/** A heavy step that uses the graphics card: its command, or the small scripts it runs (src/shared/gpuBrowserFlags.ts). */
function gpuJobOfStep(input: any, heavy: HeavyCommand): boolean {
  const command = String(input?.tool_input?.command ?? '')
  if (cpuForced(command)) return false
  if (heavy.kind === 'render' || gpuHeavyText(command)) return true
  try {
    const read = scriptReader(input?.cwd)
    return scriptFilesIn(command).runs.some((f) => gpuHeavyText(read(f) ?? ''))
  } catch {
    return false
  }
}

/** A helper's step as a heavy job: its command, or a script it runs (null: light). */
function heavyOfStep(input: any): HeavyCommand | null {
  const direct = heavyStepOf(input)
  if (direct) return direct
  if (typeof input?.agent_id !== 'string' || !input.agent_id || !QUEUE_TOOLS.has(String(input.tool_name ?? ''))) return null
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !/\.(?:sh|ps1|bash)\b|\bsource\s|(?:^|[;&|(]\s*)\.\s+\S/.test(command)) return null
  try { return heavyWithScripts(command, scriptReader(input.cwd)) } catch { return null }
}

// ---- The lightning (src/shared/requestBoost.ts): which helpers sit under each request row of the Threads tab ----
// The rows are worked out exactly as the tab groups them (shownPromptGroups) and kept per project that has a boost: the
// scheduler reads them without any work of its own. Looked at again when a boost is switched on, when a helper of a boosted
// project asks for a place it doesn't know yet, when its activity changes (a task ending finishes a request) and every sweep.
const rowCache = new Map<string, { at: number; rows: BoostRow[] }>()
const rowLooks = new Map<string, Promise<void>>()
const ROWS_FRESH_MS = 3_000
async function lookAtRows(projectId: string): Promise<void> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return
  let submissions: Awaited<ReturnType<(typeof import('./promptEngineer'))['getSentMessageViews']>> = []
  try { submissions = await (await import('./promptEngineer')).getSentMessageViews(projectId) } catch { /* the groups below still show every thread */ }
  const now = Date.now()
  const groups = shownPromptGroups(getActivity(projectId).runs, submissions, projectId, project.path, getState().settings.threadGrouping, now)
  rowCache.set(projectId, { at: now, rows: boostRows(groups, now) })
}
/** Read a boosted project's rows again (at most once at a time, and not more than every few seconds unless `force`), then let the queue act on them. */
export function refreshRows(projectId: string, force = false): Promise<void> {
  const going = rowLooks.get(projectId)
  if (going) return going
  if (!force && Date.now() - (rowCache.get(projectId)?.at ?? 0) < ROWS_FRESH_MS) return Promise.resolve()
  const p = lookAtRows(projectId)
    .catch(() => { /* never breaks the queue: the rows stay as they were */ })
    .then(() => { try { queue.rowsChanged() } catch { /* as above */ } })
    .finally(() => { rowLooks.delete(projectId) })
  rowLooks.set(projectId, p)
  return p
}
const boostedProjects = (): string[] => [...new Set(queue.boosted.map((b) => b.projectId))]

// When a helper or thread last worked in each open project, from the app's own run records (the activity files every
// project keeps: each run's start, last step and end; a run still going counts as now; the orchestrator mid-turn too).
// One read of every project's activity, kept for 20 seconds (the By project list asks on every update).
let recentCache: { at: number; value: Record<string, { at: number; startedAt: number }> } | null = null
function recentWork(): Record<string, { at: number; startedAt: number }> {
  const now = Date.now()
  if (recentCache && now - recentCache.at < 20_000) return recentCache.value
  const value: Record<string, { at: number; startedAt: number }> = {}
  for (const p of getState().projects) {
    if (p.quickChat) continue
    let at = 0
    let startedAt = 0
    try {
      const a = getActivity(p.id)
      if (a.orchestrator?.busy) at = now
      for (const r of a.runs) {
        startedAt = Math.max(startedAt, r.startedAt || 0)
        // Going now counts as now; one you paused, or one that ended, counts from its last step.
        const going = !r.endedAt && !r.paused
        at = Math.max(at, going ? now : Math.max(r.endedAt ?? 0, r.lastAt ?? 0), r.startedAt || 0)
      }
    } catch { /* a project whose record can't be read just has no recent work */ }
    if (at) value[p.id] = { at, startedAt }
  }
  recentCache = { at: now, value }
  return value
}

// Ends one program and what it started, by its id.
function endTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  void killTree(pid) // killTree.ts: time-limited, by id, the whole tree or group (never throws)
}

/** The pause gate as this helper's heavy step sees it (computerQueueCore.ts gateHeldWhy). */
function gateViewOf(projectId: string, runId: string): GateView {
  return { closed: toolGate.isClosedFor(projectId), survives: toolGate.survives(projectId, runId), jobPaused: toolGate.jobPaused(runId) }
}

/**
 * Why a helper's job may not use a slot now: its helper ended, was archived or paused (the owner's Pause on it, a usage
 * or update pause of its job), or its whole project is paused (Pause, Restart & update's safe pause). null: it may.
 */
function heldReason(projectId: string, runId: string): string | null {
  // The owner's own Motion export has no helper whose state could hold it.
  if (isMotionExportJob(runId)) return null
  // The merge line's check keeps running through Restart & update's safe pause (it runs outside Evani.App's process group,
  // mergeLine.ts): its place stays counted. Until 8 Dec 2026 the pause took it ("its project is paused") while the check
  // ran on, and a restart then threw the check away. The line itself holds before a new branch or a merge while paused.
  if (runId.startsWith(MERGE_LINE_PREFIX)) return null
  try {
    const gateWhy = gateHeldWhy(gateViewOf(projectId, runId))
    if (gateWhy) return gateWhy
    // Not one of the Threads list's helpers: null (its own session ends it).
    const why = runHeldWhy(runOf(projectId, runId))
    if (why) return why
  } catch { /* unknown: it may */ }
  return null
}

/** The window that shows the queue (index.ts). */
export function setComputerQueueUi(webContents: WebContents): void {
  ui = webContents
}
// ---- Evani.Motion exports (src/main/motion.ts): the owner's own heavy job, made in the app's window ----

let motionStopper: ((jobId: string) => void) | null = null
/** How Stop in the queue stops a Motion export (motion.ts: its cancel). */
export function setMotionExportStopper(fn: (jobId: string) => void): void {
  motionStopper = fn
}
/**
 * A Motion export asks for a place: it shows in the queue under its project as "Evani.Motion export: <name>" with its
 * sections, counts one core per section against the budget and the limit, and waits its turn like any job (in the
 * project order and behind a request with the lightning); the owner can start it at once from its row. 'cancelled':
 * it was stopped while it waited (signal, or Stop on its row).
 */
export function queueMotionExport(o: { jobId: string; projectId: string; projectName?: string; title: string; sections: number; memNeedBytes?: number }, signal?: AbortSignal): Promise<Admission> {
  const id = MOTION_EXPORT_PREFIX + o.jobId
  const sections = Math.max(1, Math.floor(o.sections) || 1)
  return queue.request(
    {
      id,
      projectId: o.projectId,
      projectName: o.projectName,
      runId: id,
      thread: o.title,
      command: o.title,
      heavy: heavyOfKind('export'),
      priority: 'owner',
      traceable: false,
      cores: sections,
      sections,
      // Its expected memory: it starts only with that much room within the budget, always (computerQueueCore.ts memShortFor).
      ...(o.memNeedBytes && o.memNeedBytes > 0 ? { memNeedBytes: o.memNeedBytes } : {})
    },
    signal
  )
}
/**
 * A Motion motion's sound for Play (the window's background worker): one core for a few seconds. It waits for a place
 * like any heavy job; the window gives it back with endMotionSound when the sound is made (or failed).
 */
export function queueMotionSound(o: { jobId: string; projectId: string; projectName?: string; title: string }, signal?: AbortSignal): Promise<Admission> {
  const id = MOTION_SOUND_PREFIX + o.jobId
  return queue.request(
    { id, projectId: o.projectId, projectName: o.projectName, runId: id, thread: o.title, command: o.title, heavy: heavyOfKind('sound'), priority: 'owner', traceable: false, cores: 1 },
    signal
  )
}
export function endMotionSound(jobId: string, why: string): void {
  queue.release(MOTION_SOUND_PREFIX + jobId, why)
}

// Evani.App's own check run for a worker (gate_recheck, ORCH-29): it waits its turn like a helper's test run, at the
// same place in line as the underlying work, shown as "Evani.App re-check: <thread>". Stop on its row ends it.
export const APP_CHECK_PREFIX = 'gate-recheck:'
let appCheckStopper: ((id: string) => void) | null = null
export function setAppCheckStopper(fn: ((id: string) => void) | null): void {
  appCheckStopper = fn
}
export function queueAppCheck(o: { id: string; projectId: string; projectName?: string; title: string; command: string; priority: QueuePriority }, signal?: AbortSignal): Promise<Admission> {
  const id = o.id.startsWith(APP_CHECK_PREFIX) ? o.id : APP_CHECK_PREFIX + o.id
  // Evani.App runs it and releases it (endAppCheck): its place is kept until then (appRunJob), never 4 minutes.
  return queue.request(appRunJob({ id, projectId: o.projectId, projectName: o.projectName, thread: `Evani.App re-check: ${o.title}`, command: o.command, heavy: heavyCommand(o.command) ?? heavyOfKind('tests'), priority: o.priority, holdMs: HOLD_CAP_MS }), signal)
}
export function endAppCheck(id: string, why: string): void {
  queue.release(id.startsWith(APP_CHECK_PREFIX) ? id : APP_CHECK_PREFIX + id, why)
}

// The merge line's check of one candidate (MERGE-04; mergeLineCore.ts runParts): the type-check, a small set of tests or
// the whole quick check, with the queue's own labels and cost (heavyOfKind, KIND_CORES; a light part is one core). It
// has its helper's own priority (the owner's job first; follow-up work otherwise): a finished helper's branch waits on
// it. Shown as "Merge line: <branch>". It keeps its place until the line releases it (endMergeLine), up to `holdMs`
// (mergeLineCore.ts LINE_QUEUE_HOLD_MS: longer than the part's own limit), never the 4 minutes of a helper's shell step.
// It goes before every other waiting job but the lightning's, in both modes (`lineGate`; computerQueueCore.ts "the merge
// line first"): one merge unblocks many helpers, and By project it waited 96 minutes behind a higher project's stream of jobs.
export const MERGE_LINE_PREFIX = 'merge-line:'
let mergeLineStopper: ((id: string) => void) | null = null
export function setMergeLineStopper(fn: ((id: string) => void) | null): void {
  mergeLineStopper = fn
}
// `running`: a part that already runs (it kept running through a Restart & update and the restarted line took it back):
// it takes its place at once and counts toward the limit, so nothing heavy starts beside it on a slot it already holds.
export function queueMergeLine(o: { id: string; projectId: string; projectName?: string; title: string; command: string; kind: 'tests' | 'typecheck'; cores?: number; priority?: QueuePriority; holdMs: number; running?: boolean }, signal?: AbortSignal): Promise<Admission> {
  const id = o.id.startsWith(MERGE_LINE_PREFIX) ? o.id : MERGE_LINE_PREFIX + o.id
  return queue.request({ ...appRunJob({ id, projectId: o.projectId, projectName: o.projectName, thread: `Merge line: ${o.title}`, command: o.command, heavy: heavyOfKind(o.kind), priority: o.priority === 'owner' ? 'owner' : 'followup', holdMs: o.holdMs, lineGate: true, ...(o.cores ? { cores: o.cores } : {}) }), ...(o.running ? { alreadyRunning: true } : {}) }, signal)
}
export function endMergeLine(id: string, why: string): void {
  queue.release(id.startsWith(MERGE_LINE_PREFIX) ? id : MERGE_LINE_PREFIX + id, why)
}

// Evani.commons' Load in Evani.dev (commonsLoadCore.ts): the owner's own click builds an item for the web, so it waits its
// turn like a build, at the owner's priority, shown as "Evani.commons: load … in Evani.dev".
export const COMMONS_LOAD_PREFIX = 'commons-load:'
export function queueCommonsLoad(o: { id: string; projectId: string; projectName?: string; title: string; cores: number }, signal?: AbortSignal): Promise<Admission> {
  const id = COMMONS_LOAD_PREFIX + o.id
  // Released when the load ends (endCommonsLoad): its place is kept until then (appRunJob), never 4 minutes.
  return queue.request(appRunJob({ id, projectId: o.projectId, projectName: o.projectName, thread: o.title, command: o.title, heavy: heavyOfKind('build'), priority: 'owner', holdMs: HOLD_CAP_MS, cores: Math.max(1, Math.floor(o.cores) || 1) }), signal)
}
export function endCommonsLoad(id: string, why: string): void {
  queue.release(COMMONS_LOAD_PREFIX + id, why)
}

// Evani.commons sent designs checked on this PC (commonsDrainCore.ts, commons.ts): the worker script's drain, which builds
// and shoots (a heavy graphics-card job, one at a time: SAFE-17). Shown as "Evani.commons check"; it holds its place
// until it ends (up to its 2-hour cap: HOLD_CAP_MS), and Stop on its row ends it by its PID (setCommonsCheckStopper).
export const COMMONS_CHECK_PREFIX = 'commons-check:'
let commonsCheckStopper: ((id: string) => void) | null = null
export function setCommonsCheckStopper(fn: ((id: string) => void) | null): void {
  commonsCheckStopper = fn
}
export async function queueCommonsCheck(o: { id: string; projectId: string; projectName?: string; command: string }, signal?: AbortSignal): Promise<Admission> {
  const id = COMMONS_CHECK_PREFIX + o.id
  const a = await queue.request(
    { id, projectId: o.projectId, projectName: o.projectName, runId: id, thread: 'Evani.commons check', command: o.command, heavy: heavyOfKind('render'), priority: 'tidy', traceable: false, gpu: true },
    signal
  )
  // It runs on after this call by itself, like a step that went on in the background: its place stays until it ends.
  if (a === 'admitted') queue.stepEnded(id, { background: true })
  return a
}
export function endCommonsCheck(id: string, why: string): void {
  queue.release(COMMONS_CHECK_PREFIX + id, why)
}

/** The export ended (saved, failed or stopped): its place is given back, or it leaves the line. */
export function endMotionExport(jobId: string, why: string): void {
  queue.release(MOTION_EXPORT_PREFIX + jobId, why)
}

/** How a running job's command is stopped by its background task id (chat.ts: the session's stopTask). */
export function setQueueTaskStopper(fn: typeof stopper): void {
  stopper = fn
}
/** Tests and other parts: told of every change. */
export function onComputerQueue(fn: (view: QueueView) => void): void {
  listeners.push(fn)
}

// ---- What others read ----

/** A helper waits in the computer queue now (never stuck: the stall watch, thread checks and repair leave it alone). */
export const waitingOnComputer = (projectId: string, runId: string): boolean => queue.isWaiting(projectId, runId)
/** The thread check's question: waiting in line, or its own heavy job runs in the queue (foreground or background). */
export const busyInComputerQueue = (projectId: string, runId: string): boolean => queue.isWaiting(projectId, runId) || queue.runsInQueue(projectId, runId)
/** When its own queued job started running (the queue's own record), else null: for the Threads row and the stuck notice. */
export const computerRunSinceOf = (projectId: string, runId: string): number | null => {
  if (!queue.runsInQueue(projectId, runId)) return null
  const e = queue.entryOf(projectId, runId)
  return e && e.state === 'running' && !e.leftover ? (e.startedAt ?? Date.now()) : null
}
// Its place in the computer queue's line while its heavy step waits (1: next; 0: waiting, place not known), else null.
export const computerPlaceOf = (projectId: string, runId: string): number | null => (queue.isWaiting(projectId, runId) ? queue.entryOf(projectId, runId)?.position ?? 0 : null)
// A custom tab's read of its helper (tabAbilitiesCore.ts computer, agents.options "computer-queue"): waiting in line since it
// asked, or its own heavy job running in the queue since it started; null when it holds no place. Read only.
export const computerQueueStateOf = (projectId: string, runId: string): AgentComputerQueue | null => {
  if (queue.isWaiting(projectId, runId)) {
    const e = queue.entryOf(projectId, runId)
    return { state: 'waiting', place: e?.position ?? 0, since: e?.queuedAt ?? Date.now() }
  }
  const since = computerRunSinceOf(projectId, runId)
  return since === null ? null : { state: 'running', since }
}
export const computerQueueView = (): QueueView => queue.view()
export const computerQueueRecent = () => queue.recentDecisions()

// ---- Claude helpers' steps ----

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
const context = (text: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } })
export const TAKEN_OUT =
  'Evani.App took this heavy step out of the computer queue before it started (it was stopped, or its job ended or paused), so it was not run. If your task still needs it, run it again.'
export const PAUSED_BEFORE_START = 'Evani.App paused before this heavy step could start, so it was not run. Run it again once work carries on.'

const projectName = (projectId: string): string => getState().projects.find((p) => p.id === projectId)?.name ?? ''
const runOf = (projectId: string, runId: string) => getActivity(projectId).runs.find((r) => r.id === runId)

/**
 * The step check (PreToolUse): a helper's heavy Bash or PowerShell command waits here for a slot. Light commands, other
 * tools and the orchestrator's own steps pass straight through. The answer: {} (it runs), a note when it waited, or a
 * refusal when it was taken out of the line before it started.
 */
export async function computerQueueHook(projectId: string, input: any, signal?: AbortSignal): Promise<object> {
  // Waiting switched off (COMPUTER_QUEUE_WAITING, src/shared/computerQueue.ts): every step runs at once.
  if (!COMPUTER_QUEUE_WAITING) return {}
  if (input?.hook_event_name !== 'PreToolUse') return {}
  // A helper's next shell step: its earlier foreground heavy step has returned (they run one at a time), so that slot
  // is back even if its end was never heard.
  const shell = typeof input.agent_id === 'string' && !!input.agent_id && QUEUE_TOOLS.has(String(input.tool_name ?? ''))
  if (shell) try { queue.nextShellStepOf(projectId, String(input.agent_id), String(input.tool_use_id ?? '')) } catch { /* never holds a step */ }
  // Only a helper's heavy shell command; the orchestrator's own steps (owner-facing) and every other tool: never held.
  const heavy = heavyOfStep(input)
  if (!heavy) {
    // Any other shell command a helper runs is watched: if it turns out heavy (a render, python, a script the heavy list
    // doesn't name), it joins the helper's row and counts (computerQueueCore.ts noteCommand). Bash only: its programs
    // can be found by its command line.
    if (shell && input.tool_name === 'Bash' && typeof input.tool_input?.command === 'string') {
      const runId = String(input.agent_id)
      try {
        queue.noteCommand({ id: String(input.tool_use_id || randomUUID()), projectId, projectName: projectName(projectId), runId, thread: runOf(projectId, runId)?.task ?? '', command: input.tool_input.command, engine: 'claude' })
      } catch { /* never holds a step */ }
    }
    // PowerShell's command line doesn't carry its command, so its programs are found by ancestry instead: every PowerShell
    // or cmd shell the helper's own engine started (a helper on the helper host), one watch per helper (2026-10-31).
    if (shell && input.tool_name === 'PowerShell' && typeof input.tool_input?.command === 'string') {
      const runId = String(input.agent_id)
      try {
        const under = hostedEnginePid(runId)
        if (under) queue.noteCommand({ id: `${SHELL_TREE_ID}${runId}`, projectId, projectName: projectName(projectId), runId, thread: runOf(projectId, runId)?.task ?? '', command: input.tool_input.command, engine: 'claude', under })
      } catch { /* never holds a step */ }
    }
    return {}
  }
  const runId = String(input.agent_id)
  const id = String(input.tool_use_id || randomUUID())
  // Its work is paused now (and it is not a helper that keeps running through Restart & update): the pause gate refuses
  // this step with its own words, so it never joins the line only to leave it at once with the restart's words.
  let pausedWhy: string | null = null
  try {
    if (arrivesPaused(gateViewOf(projectId, runId))) pausedWhy = toolGate.pauseState(projectId).why ?? PAUSED_BEFORE_START
  } catch { /* not known: it asks for its place as usual */ }
  if (pausedWhy) return deny(pausedWhy)
  // A project with the lightning on: a helper started since the last look is placed in its row before it asks for a place.
  if (boostedProjects().includes(projectId)) {
    const known = rowCache.get(projectId)?.rows.some((r) => r.runs.includes(runId))
    try { await (known ? refreshRows(projectId) : Promise.race([refreshRows(projectId, true), new Promise((r) => setTimeout(r, 4_000))])) } catch { /* never holds a step */ }
  }
  const run = runOf(projectId, runId)
  const at = Date.now()
  const limit = Number(input.tool_input?.timeout)
  const asked = queue.request({
    id, projectId, projectName: projectName(projectId), runId, thread: run?.task ?? '', command: String(input.tool_input.command), heavy, priority: priorityFor(run), engine: 'claude',
    ...(typeof input.session_id === 'string' && input.session_id ? { sessionId: input.session_id } : {}),
    ...(Number.isFinite(limit) && limit > 0 ? { stepLimitMs: limit } : {}),
    // Git Bash runs it as "eval '<command>'", so its programs can be found by its command line (bgTreeCore.ts).
    traceable: input.tool_name === 'Bash',
    // A heavy graphics-card job (a test browser that renders, a GPU render): one at a time (SAFE-17).
    ...(gpuJobOfStep(input, heavy) ? { gpu: true } : {})
  }, signal)
  const queued = queue.isQueuedStep(id)
  if (queued) {
    try { timeBook.waitStart(projectId, runId, `cq:${id}`, 'app', 'computer queue') } catch { /* timing never holds a step */ }
    log(`${run?.task ?? runId}: ${heavy.label.toLowerCase()} waits (${ordinal(queue.entryOf(projectId, runId)?.position ?? 1)} in line)`)
  }
  const r = await asked
  if (queued) try { timeBook.waitEnd(`cq:${id}`) } catch { /* as above */ }
  // Taken out before it started: the words say why (an update's restart is not a pause: run it again).
  if (r === 'cancelled') {
    let gate: string | null = null
    try { gate = toolGate.pauseState(projectId).code ?? null } catch { gate = null }
    return deny(takenOutWords(queue.leftReason(id), gate) ?? TAKEN_OUT)
  }
  if (arrivesPaused(gateViewOf(projectId, runId))) {
    queue.release(id, 'Evani.App paused before it started')
    return deny(PAUSED_BEFORE_START)
  }
  const waited = Date.now() - at
  // Let in over the budget ("always one running"): the test runner gets a parallelism cap (EVANI_TEST_CONCURRENCY).
  const cap = queue.parallelCapOf(id)
  const capped = cappedTestCommand(String(input.tool_name), String(input.tool_input?.command ?? ''), cap)
  if (capped !== null) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: capped }, additionalContext: `The PC was busy, so this test run was let in with at most ${cap} test file(s) at a time.` } }
  }
  return queued && waited >= 5_000 ? context(startedAfterWait(waited)) : {}
}

/**
 * A step's end (PostToolUse / PostToolUseFailure / PermissionDenied of a Bash or PowerShell step): its slot comes back,
 * or, for one that went on in the background, it keeps it until that task ends. Its own hook (orchestrator.ts), so it
 * never depends on the Threads bookkeeping hearing those events. Always {}.
 */
export function computerQueueStepEnd(input: any): object {
  try {
    const event = input?.hook_event_name
    if (event !== 'PostToolUse' && event !== 'PostToolUseFailure' && event !== 'PermissionDenied') return {}
    const id = typeof input?.tool_use_id === 'string' ? input.tool_use_id : ''
    if (!id) return {}
    const res = input.tool_response
    const bgId = res && typeof res === 'object' && res.backgroundTaskId != null ? String(res.backgroundTaskId) : undefined
    const background = event === 'PostToolUse' && (input.tool_input?.run_in_background === true || !!bgId)
    // PostToolUse: it ran to its end (exit 0); PostToolUseFailure: it failed. An exit code the response carries wins.
    const code = Number(res?.exitCode ?? res?.exit_code ?? res?.returnCode)
    const exitCode = Number.isFinite(code) ? code : background ? undefined : event === 'PostToolUse' ? 0 : event === 'PostToolUseFailure' ? 1 : undefined
    queue.stepEnded(id, { background, ...(bgId ? { taskId: bgId } : {}), ...(exitCode !== undefined ? { exitCode } : {}) })
  } catch { /* never breaks a step */ }
  return {}
}

// The text of a stream message's content (a string, or its text blocks).
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: any) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : typeof b?.content === 'string' ? b.content : '')).join('\n')
}

/** Claude Code's stream messages (an orchestrator's and its helpers', and own-session helpers'): background task ids and ends. */
export function queueSdkMessage(m: any): void {
  if (!m) return
  backgroundEnds.note(m) // how it ended (exit code), for the merge and done gates: backgroundEndsCore.ts
  try {
    // A background command's end as the turn its session is given (<task-notification>): how a helper hears of it.
    if (m.type === 'user') {
      for (const e of taskEndsIn(textOf(m.message?.content))) queue.taskEnded(e.taskId, e.toolUseId)
      return
    }
    if (m.type !== 'system') return
    // The session's live background tasks (a level signal): one that left the list has ended.
    if (m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks) && typeof m.session_id === 'string') {
      queue.backgroundTasks(m.session_id, m.tasks.map((t: any) => String(t?.task_id ?? '')).filter(Boolean))
      return
    }
    const taskId = m.task_id != null ? String(m.task_id) : ''
    if (!taskId) return
    if (m.subtype === 'task_started' && typeof m.tool_use_id === 'string') queue.taskStarted(m.tool_use_id, taskId, m.is_backgrounded === true)
    else if (m.subtype === 'task_updated') {
      const patch = m.patch ?? {}
      if (patch.is_backgrounded === true) queue.taskBackgrounded(taskId)
      if (typeof patch.status === 'string' && ['completed', 'failed', 'killed', 'stopped'].includes(patch.status)) queue.taskEnded(taskId)
    } else if (m.subtype === 'task_notification') queue.taskEnded(taskId, typeof m.tool_use_id === 'string' ? m.tool_use_id : undefined)
  } catch { /* never breaks the stream */ }
}

// ---- OpenAI helpers' steps (codexGuard.ts, gateChain.ts) ----

export const codexWaitText = (position: number): string =>
  `Waiting for computer: other helpers are running tests or builds, and this heavy step is ${ordinal(position)} in line. It was not run yet, and your place is kept for 5 minutes. ` +
  'Do other parts of your task meanwhile (reading, editing), then run exactly the same command again: it starts as soon as a place is free. Nothing is wrong.'

/** An OpenAI helper's step: a heavy command starts now or is told its place in line; any step ends its last heavy one. */
export function computerQueueCodexStep(projectId: string, runId: string, step: any): object {
  // Waiting switched off (as computerQueueHook): every step runs at once.
  if (!COMPUTER_QUEUE_WAITING) return {}
  try {
    const heavy = QUEUE_TOOLS.has(String(step?.tool_name ?? '')) ? heavyCommand(step?.tool_input?.command) : null
    if (!heavy) {
      queue.nextStepOf(projectId, runId)
      const cmd = QUEUE_TOOLS.has(String(step?.tool_name ?? '')) ? step?.tool_input?.command : null
      if (cmd) queue.noteCommand({ id: String(step.tool_use_id || randomUUID()), projectId, projectName: projectName(projectId), runId, thread: runOf(projectId, runId)?.task ?? '', command: Array.isArray(cmd) ? cmd.join(' ') : String(cmd), engine: 'codex' })
      return {}
    }
    const id = String(step.tool_use_id || randomUUID())
    const command = Array.isArray(step.tool_input.command) ? step.tool_input.command.join(' ') : String(step.tool_input.command)
    const run = runOf(projectId, runId)
    const r = queue.tryAcquire({ id, projectId, projectName: projectName(projectId), runId, thread: run?.task ?? '', command, heavy, priority: priorityFor(run), engine: 'codex' }, `${projectId}\n${runId}\n${command}`)
    queue.nextStepOf(projectId, runId, r.admitted ? id : undefined)
    return r.admitted ? {} : deny(codexWaitText(r.position))
  } catch {
    return {}
  }
}

// ---- The owner's controls (index.ts IPC) ----

export const queueControls = {
  view: (): QueueView => queue.view(),
  setLimit: (n: unknown): QueueView => { queue.setLimit(Number(n)); return queue.view() },
  resetLimit: (): QueueView => { queue.resetLimit(); return queue.view() },
  setPaused: (on: unknown): QueueView => { queue.setPaused(on === true); return queue.view() },
  setHolding: (on: unknown): QueueView => { queue.setHolding(on !== false); return queue.view() },
  setMode: (m: unknown): QueueView => { queue.setMode(m); return queue.view() },
  removeProject: (id: unknown): QueueView => { queue.removeProject(String(id)); return queue.view() },
  moveProject: (id: unknown, dir: unknown): QueueView => { queue.moveProject(String(id), dir === -1 || dir === 'up' ? -1 : 1); return queue.view() },
  move: (id: unknown, dir: unknown): QueueView => { queue.move(String(id), dir === -1 || dir === 'up' ? -1 : 1); return queue.view() },
  moveTo: (id: unknown, beforeId: unknown): QueueView => { queue.moveTo(String(id), typeof beforeId === 'string' && beforeId ? beforeId : null); return queue.view() },
  setPriority: (id: unknown, p: unknown): QueueView => { queue.setPriority(String(id), String(p) as QueuePriority); return queue.view() },
  stop: (id: unknown): QueueView => { queue.stop(String(id)); return queue.view() },
  /** "Start now" on a waiting Motion export: it starts at once (the owner's own job). */
  startNow: (id: unknown): QueueView => { queue.startNow(String(id)); return queue.view() },
  /** The lightning on a request row (Threads tab): its rows are read first, so its jobs are the ones shown under the row. */
  setBoost: async (projectId: unknown, row: unknown, on: unknown, noCard?: unknown): Promise<QueueView> => {
    const pid = String(projectId ?? '')
    if (on === true && noCard === true) queue.setBoostNoCard(true) // "Don't show this again" on the card
    if (on === true) await refreshRows(pid, true)
    queue.setBoost(pid, String(row ?? ''), on === true)
    return queue.view()
  }
}

// ---- Listening ----

let wired = false
export function setupComputerQueue(): void {
  if (wired) return
  wired = true
  // Who owns a program another helper stops by its id (runStopNotices.ts): the programs the queue counts per helper.
  setQueueRoots(() => queue.jobPids())
  // Restart & update and Pause never wait for a step that is still waiting in the line (it hasn't started).
  toolGate.setQueuedCheck((toolUseId) => queue.isQueuedStep(toolUseId))
  // A step's end gives its slot back (one that went on in the background keeps it until that task ends). The step's own
  // end hook (orchestrator.ts) is the main way; this hears the sessions whose hooks reach activity.ts's listeners.
  onHookEvent((_project, _event, _a, input) => { computerQueueStepEnd(input) })
  // A helper that ended, was stopped or paused, or whose project paused, gives its slots back.
  // Every helper report lands here (several a second while helpers work), so only a cheap look: building the whole view
  // (By project: the ranked list, the 24-hour activity, the step-aside marks) on each one was wasted work.
  onActivityChange((projectId) => {
    if (queue.hasJobsOf(projectId)) queue.sweep()
    // A task of a boosted request may have ended: look at its rows again (a finished request's lightning goes off). Cheap
    // when the project has no boost, and at most one look every few seconds when it has (refreshRows).
    if (queue.hasBoostIn(projectId)) void refreshRows(projectId)
  }, 'computer queue')
  // The same, every SWEEP_EVERY_MS (a pause or an end the activity didn't announce), and a look at the programs of
  // jobs that have run a while (LOOK_EVERY_MS): one whose programs are gone gives its slot back.
  const sweep = setInterval(() => {
    try {
      for (const id of boostedProjects()) void refreshRows(id)
      queue.sweep()
    } catch { /* never breaks the app */ }
  }, SWEEP_EVERY_MS)
  sweep.unref?.()
  // Boosts saved before a restart: their rows are read once the app is up, so a finished request's lightning goes off.
  for (const id of boostedProjects()) void refreshRows(id, true)
  const look = setInterval(() => { void lookAtPrograms() }, LOOK_EVERY_MS)
  look.unref?.()
}

const SWEEP_EVERY_MS = 30_000
const LOOK_EVERY_MS = 60_000
let looking = false
// One process listing (about half a second of one core) while a job has run GONE_MIN_AGE_MS or a helper's unqueued
// command is watched; none while nothing runs or is watched.
async function lookAtPrograms(): Promise<void> {
  watchJobsClosely()
  if (looking) return
  const now = Date.now()
  const list = queue.runningJobs().filter((j) => now - j.startedAt >= GONE_MIN_AGE_MS)
  const watchedList = queue.watchedCommands()
  if (!list.length && !watchedList.length) return
  looking = true
  try {
    const seen = await commandsCpu([...list, ...watchedList])
    if (seen) {
      if (list.length) queue.processSeen(new Map(list.map((j) => [j.id, seen.get(j.id) ?? null] as const)))
      if (watchedList.length) queue.commandsSeen(new Map(watchedList.map((c) => [c.id, seen.get(c.id) ?? null] as const)))
    }
  } catch {
    // Nothing concluded from a look that failed.
  } finally {
    looking = false
  }
}
