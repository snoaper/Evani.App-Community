// The process manager: the heavy things your projects started (emulators, VMs,
// dev servers, build daemons, Docker) and are still running, in the top bar,
// with Close. The logic is in procManagerCore.ts; the facts come from the
// process helper (processJobCore.ts), which hears about each process the moment
// it starts or ends. Nothing here polls: a runtime is looked at for a port at
// most three times after it starts, and anything left running from before a
// restart is checked when you open the list. Heavy programs outside the jobs
// come from the helper's own look at the whole PC every few seconds (and when
// you open the list): one system call there, nothing on this thread but reading
// its line. The window hears only when what it shows changes.
//
// Above the projects: each provider session Evani.App owns (procOwner.ts), with
// its account, Bypass, the "possibly stuck" flag, Stop, Log and Stop all. Asked
// of evani-owner when a session starts, ends or is stopped, and every 5 s for
// two minutes after you open the list (never while nobody looks).
//
// Closing is always yours: one process (with what it started), or a whole
// project's after you confirm. Politely first (the program's own stop command,
// its windows asked to close), then for good after a few seconds. Only
// processes a project's session started (in its job), checked by id and start
// time; never Windows' own processes, never anything you started yourself.
// A program outside the jobs is closed only when Evani.App tied it to that
// project; your own browser and apps, and anything it can't tie to a project,
// are shown under "Other heavy programs" and never closed from here.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, ipcMain, shell, type WebContents } from 'electron'
import type { ProcCloseResult, ProcJob, ProcSession, ProcView } from '../shared/procs'
import type { PausedJobView } from '../shared/jobFreeze'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import { findProject, getState } from './store'
import { onWorkJobLine, ownerOn, sendWorkJob, workJobStatus } from './processJob'
import { ownedSessionLog, ownedSessions, ownerDataDir, ownerSafety, stopAllOwned, stopOwnedSession } from './procOwner'
import { endedSessions, parseRecent, recentText, sessionLogText } from './procOwnerCore'
import { desktopStepsFor } from './desktopControl'
import { killCommand, killOrphanCommand, killOutsideCommand, listeners, verifyCommand } from './processJobCore'
import { aliveOf, parseItemId, sweepDead, parseStarts, startsScript, type PidAt, type LiveDeps } from './procLiveCore'
import { ENDED_REASON, PORT_CHECKS_MS, SERVER_RECHECK_MS, ProcRegistry, killOutcome, ledgerText, parseLedger, survivors, type GracefulStep, type KillPlan } from './procManagerCore'
import { taskIdOf } from './procAttrCore'
import { getActivity, handleHook, loadedActivity, onHookEvent } from './activity'
import { workerSnapshots } from './workerMonitorCore'
import { redactDeep } from './secretRedact'
import { onToolResult } from './addinHooks'
import { threadOf } from '../shared/threadChain'
import { appExe } from './appExe'

const GRACE_MS = 4000 // the polite step's time before Windows ends what's left
const KILL_TIMEOUT_MS = 30_000
const PUSH_GAP_MS = 150
const LEDGER_GAP_MS = 1500
const SCAN_ASK_GAP_MS = 1000 // opening the list asks for a fresh look at most this often
const LIVE_EVERY_MS = 30_000 // while anything is listed: is it all still running? (nothing runs when the list is empty)
const LIVE_ASK_MS = 4000 // the helper's time to answer that
const OPEN_WAIT_MS = 1500 // opening the list waits this long for the check before showing what it has

const registry = new ProcRegistry()

// ---- Which job started each process (procAttrCore.ts) ----

// Every Bash and PowerShell step, the orchestrator's and each worker's, as it starts...
onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || (input?.tool_name !== 'Bash' && input?.tool_name !== 'PowerShell')) return
  const command = String(input?.tool_input?.command ?? '')
  if (!command.trim()) return
  registry.noteCall({ project: project.id, agent: input?.agent_id || 'orchestrator', command, at: Date.now(), ...(input?.tool_use_id ? { toolUseId: String(input.tool_use_id) } : {}) })
})
// ...and its background task's id when it returns (the PowerShell tool's shell names that task's output file).
onToolResult((project, input) => {
  if (input?.tool_name !== 'Bash' && input?.tool_name !== 'PowerShell') return
  const task = input?.tool_use_id ? taskIdOf(input?.tool_response) : null
  if (task) registry.noteTask(project.id, String(input.tool_use_id), task)
})
// Its name in Threads: the thread's first title, still working or not.
registry.setJobNamer((projectId, agent) => {
  const a = getActivity(projectId)
  if (agent === 'orchestrator') return { agentId: agent, key: agent, title: 'Orchestrator', running: !!a.orchestrator?.busy }
  const thread = threadOf(a.runs, agent)
  if (!thread) return null
  return { agentId: agent, key: thread.id, title: thread.segments[0]?.task || thread.head.task || 'A worker', running: !thread.head.endedAt || !!thread.head.paused }
})
// Test copies only (headless, VIBEDECK_CHAT_TEST=1): scripts/procattr-check.mjs plays a thread's
// hook events (a worker starting, its Bash step) as Claude Code would send them.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckProcsTest = { hook: (projectId: string, input: Record<string, unknown>) => handleHook(findProject(projectId), input) }
}
let ui: WebContents | null = null
let seq = 0
const pending = new Map<string, (r: { ended: number; forced: number; failed: number; refused: number } | null) => void>()
const verifying = new Map<string, (alive: { pid: number; created: string }[]) => void>()
const viewListeners = new Set<(view: ProcView) => void>()

const ledgerFile = () => path.join(app.getPath('userData'), 'process-ledger.json')
let ledgerReady = false // not written until what was in it has been checked
let lastLedger = ''

// Where projects live (a program running there, or pointing there, is theirs), the temp folders, Evani.App itself.
function syncContext(): void {
  const temps = [process.env.TEMP, process.env.TMP, os.tmpdir()].filter((t): t is string => !!t)
  registry.setContext({
    places: getState().projects.map((p) => ({ id: p.id, path: p.path })),
    temps: [...new Set(temps)],
    selfExe: appExe(),
    systemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
    cores: Math.max(1, os.cpus().length)
  })
}

// Jobs frozen to bring the load down (jobFreeze.ts registers itself, so this file never imports it).
let pausedJobs: () => PausedJobView[] = () => []
export function setPausedJobs(fn: () => PausedJobView[]): void {
  pausedJobs = fn
}

// With each project's name (one that's been removed from Evani.App still shows what it left running).
export function procView(): ProcView {
  syncContext()
  const view = registry.view(workJobStatus().state === 'on')
  const names = new Map(getState().projects.map((p) => [p.id, p.name]))
  const paused = pausedJobs()
  return {
    ...view,
    projects: view.projects.map((p) => ({ ...p, name: names.get(p.projectId) ?? 'A removed project' })),
    ...(paused.length ? { paused } : {}),
    ...(sessions.length ? { sessions } : {}),
    ...(recent.length ? { ended: recent } : {}),
    safety: ownerSafety()
  }
}

// ---- Provider sessions (procOwner.ts): asked of the owner when one starts, ends
// or is stopped, and every 5 s while the list was opened in the last 2 minutes ----

const SESSIONS_EVERY_MS = 5000
const SESSIONS_WATCH_MS = 2 * 60_000

let sessions: ProcSession[] = []
let recent: ProcSession[] = [] // ended ones (this run and earlier), newest first, for their Log
let recentLoaded: Promise<void> | null = null
let lastRecent = ''
let sessionsAsk: Promise<void> | null = null
let sessionsAgain = false
let watchedAt = 0
let watching = false
let settleTimer: NodeJS.Timeout | null = null

const recentFile = () => path.join(ownerDataDir() || path.join(app.getPath('userData'), 'process-owner'), 'recent-sessions.json')

// The ended sessions from earlier runs (once; before the first look).
function loadRecent(): Promise<void> {
  recentLoaded ??= fs.promises
    .readFile(recentFile(), 'utf8')
    .then((text) => {
      const known = new Set(sessions.map((s) => s.id))
      recent = endedSessions([], sessions, [...parseRecent(text, Date.now()).filter((r) => !known.has(r.id)), ...recent], Date.now())
    })
    .catch(() => {})
  return recentLoaded
}

async function saveRecent(): Promise<void> {
  const text = recentText(sessions, recent, 0) // without the time: written only when who ran changed
  if (text === lastRecent) return
  lastRecent = text
  try {
    const file = recentFile()
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(`${file}.tmp`, recentText(sessions, recent, Date.now()), 'utf8')
    await fs.promises.rename(`${file}.tmp`, file)
  } catch {
    lastRecent = '' // the next change tries again
  }
}

// Ask the owner for the rows now (one question at a time; a request meanwhile asks again after).
function refreshSessions(): Promise<void> {
  if (sessionsAsk) {
    sessionsAgain = true
    return sessionsAsk
  }
  sessionsAsk = loadRecent()
    .then(() => ownedSessions())
    .then((rows) => {
      if (!rows) return // no answer in time: keep the last rows
      const before = recent.length
      recent = endedSessions(sessions, rows, recent, Date.now())
      const same = recent.length === before && JSON.stringify(rows) === JSON.stringify(sessions)
      sessions = rows
      if (!same) changed()
      void saveRecent()
      // Starting, stopping, or ended with something still running: look again shortly.
      if (rows.some((s) => s.state === 'starting' || s.state === 'stopping' || s.state === 'exited')) settleSoon()
    })
    .catch(() => {})
    .finally(() => {
      sessionsAsk = null
      if (sessionsAgain) {
        sessionsAgain = false
        void refreshSessions()
      }
    })
  return sessionsAsk
}

function settleSoon(): void {
  if (settleTimer) return
  settleTimer = setTimeout(() => {
    settleTimer = null
    void refreshSessions()
  }, SESSIONS_EVERY_MS)
  settleTimer.unref?.()
}

// The list was opened: CPU, memory and state every 5 s for the next 2 minutes.
function watchSessions(): void {
  watchedAt = Date.now()
  if (watching) return
  watching = true
  const tick = () => {
    if (Date.now() - watchedAt > SESSIONS_WATCH_MS || !ownerOn()) {
      watching = false
      return
    }
    void refreshSessions().finally(() => {
      const t = setTimeout(tick, SESSIONS_EVERY_MS)
      t.unref?.()
    })
  }
  const t = setTimeout(tick, SESSIONS_EVERY_MS)
  t.unref?.()
}

const sessionHead = (id: string): ProcSession | undefined => sessions.find((s) => s.id === id) ?? recent.find((s) => s.id === id)

async function stopSession(id: string): Promise<ProcCloseResult> {
  const s = sessionHead(String(id))
  const r = await stopOwnedSession(String(id))
  await refreshSessions()
  if (r.ok) return { ok: true }
  return { ok: false, error: `${s ? `Couldn't fully stop ${s.name}` : "Couldn't fully stop that session"}: ${r.error ?? 'no answer'}` }
}

async function stopAll(): Promise<ProcCloseResult> {
  const r = await stopAllOwned()
  await refreshSessions()
  return r.ok ? { ok: true } : { ok: false, error: `Stop all didn't end everything: ${r.error ?? 'no answer'}` }
}

// The log as plain text, opened in the PC's text viewer (written next to the
// owner's own log, which stays as it is).
async function openSessionLog(id: string): Promise<ProcCloseResult> {
  const s = sessionHead(String(id))
  const file = await ownedSessionLog(String(id))
  if (!file) return { ok: false, error: 'No log was kept for this session (it started before process safety was on, or ran nothing yet).' }
  try {
    const text = sessionLogText(await fs.promises.readFile(file, 'utf8'), {
      name: s?.name ?? 'A session',
      provider: s?.provider ?? 'claude',
      account: s?.account ?? '',
      project: s?.projectId ? getState().projects.find((p) => p.id === s.projectId)?.path : undefined,
      // Its steps in desktop apps (desktopControl.ts keeps its own append-only log).
      extra: s?.projectId ? await desktopStepsFor(s.projectId, s.startedAt, s.endedAt ?? Date.now()).catch(() => []) : []
    })
    const readable = file.replace(/\.jsonl$/i, '') + '.txt'
    await fs.promises.writeFile(readable, text, 'utf8')
    if (process.env.VIBEDECK_HEADLESS === '1') return { ok: true } // test copies never open a window
    const err = await shell.openPath(readable)
    return err ? { ok: false, error: `Couldn't open the log: ${err}` } : { ok: true }
  } catch (e) {
    return { ok: false, error: `Couldn't read the log: ${(e as Error).message}` }
  }
}

// Pausing jobs (jobFreeze.ts): the project a Claude session works for, and which job started a process.
export const projectOfSession = (pid: number): string | null => registry.projectOf(pid)
export const jobOfProcess = (projectId: string, own: string, chain: string[], startedAt: number): ProcJob | undefined =>
  registry.jobOfCommand(projectId, own, chain, startedAt)
// Something the list shows changed outside the registry (a job paused or resumed).
export const procViewChanged = (): void => changed()

// Others in the main process (EVANI AI, the tray) can follow it too.
export function onProcView(listener: (view: ProcView) => void): () => void {
  viewListeners.add(listener)
  return () => viewListeners.delete(listener)
}

// ---- Telling the window (at most every 150 ms) and remembering (every 1.5 s) ----

let pushTimer: NodeJS.Timeout | null = null
let ledgerTimer: NodeJS.Timeout | null = null
let lastPushed = ''

function changed(): void {
  scheduleLive()
  if (!pushTimer) {
    pushTimer = setTimeout(() => {
      pushTimer = null
      const view = procView()
      // Only when what the window shows changed (sizes are rounded, so a look every few seconds is usually silent).
      const text = JSON.stringify(view)
      if (text === lastPushed) return
      lastPushed = text
      if (ui && !ui.isDestroyed()) ui.send('procs:update', view)
      for (const l of viewListeners) l(view)
    }, PUSH_GAP_MS)
  }
  if (ledgerReady && !ledgerTimer) {
    ledgerTimer = setTimeout(() => {
      ledgerTimer = null
      void saveLedger()
    }, LEDGER_GAP_MS)
  }
}

async function saveLedger(): Promise<void> {
  const text = ledgerText(registry.ledger())
  if (text === lastLedger) return
  lastLedger = text
  try {
    await fs.promises.writeFile(`${ledgerFile()}.tmp`, text, 'utf8')
    await fs.promises.rename(`${ledgerFile()}.tmp`, ledgerFile())
  } catch {
    // Next change tries again.
    lastLedger = ''
  }
}

function verify(list: { pid: number; created: string }[]): Promise<{ pid: number; created: string }[]> {
  if (!list.length) return Promise.resolve([])
  const id = `v${++seq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      verifying.delete(id)
      resolve(list) // no answer: keep them as they were
    }, 10_000)
    timer.unref?.()
    verifying.set(id, (alive) => {
      clearTimeout(timer)
      resolve(alive)
    })
    if (!sendWorkJob(verifyCommand(id, list))) {
      clearTimeout(timer)
      verifying.delete(id)
      resolve(list)
    }
  })
}

// After a start: what was running last time and still is (same id, same start time).
async function loadLedger(): Promise<void> {
  try {
    const entries = parseLedger(await fs.promises.readFile(ledgerFile(), 'utf8'))
    if (entries.length) registry.addOrphans(survivors(entries, await verify(entries)))
  } catch {
    // No ledger yet.
  }
  ledgerReady = true
  changed()
}

// ---- Is it all still running? (opening the list, and every half minute while anything is listed) ----

// The helper's answer for these (the ones alive), or null when it isn't running or doesn't answer in time.
function verifyHelper(list: PidAt[]): Promise<PidAt[] | null> {
  if (!list.length) return Promise.resolve([])
  if (workJobStatus().state !== 'on') return Promise.resolve(null)
  const id = `v${++seq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      verifying.delete(id)
      resolve(null)
    }, LIVE_ASK_MS)
    timer.unref?.()
    verifying.set(id, (alive) => {
      clearTimeout(timer)
      resolve(alive)
    })
    if (!sendWorkJob(verifyCommand(id, list))) {
      clearTimeout(timer)
      verifying.delete(id)
      resolve(null)
    }
  })
}

// Start times straight from Windows (one PowerShell look; only used when the helper can't answer).
function windowsStarts(pids: number[]): Promise<Map<number, string> | null> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null) // no Windows PowerShell on a Mac: the id alone decides (procLiveCore.ts)
    const ps = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', startsScript(pids)], { windowsHide: true, timeout: 8000 }, (err, stdout) => resolve(err ? null : parseStarts(String(stdout))))
  })
}

const liveDeps: LiveDeps = {
  helper: verifyHelper,
  exists: (pid) => {
    try {
      process.kill(pid, 0) // signal 0 sends nothing: it only says whether the id exists
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH' // no permission still means it exists
    }
  },
  starts: windowsStarts
}

let sweeping: Promise<void> | null = null
let liveTimer: NodeJS.Timeout | null = null

// Drops what is no longer running, and tells the window. One check at a time.
function sweep(deep: boolean): Promise<void> {
  sweeping ??= sweepDead(registry, liveDeps, deep)
    .then((dead) => {
      for (const d of dead) portChecks.delete(d.pid)
      if (dead.length) changed()
    })
    .catch(() => {})
    .finally(() => {
      sweeping = null
    })
  return sweeping
}

// While anything is listed, look again in half a minute (and again, as long as something is listed).
function scheduleLive(): void {
  if (liveTimer || !registry.trackedIds().length) return
  liveTimer = setTimeout(() => {
    liveTimer = null
    void sweep(false).finally(scheduleLive)
  }, LIVE_EVERY_MS)
  liveTimer.unref?.()
}

// ---- Ports: is a runtime a server? (three looks after it starts, no more) ----

const portChecks = new Map<number, number>() // pid -> looks so far
let netstatRunning: Promise<Map<number, number[]> | null> | null = null

// null = netstat itself failed (never read as "nothing is listening").
function netstat(): Promise<Map<number, number[]> | null> {
  netstatRunning ??= new Promise<Map<number, number[]> | null>((resolve) => {
    execFile('netstat', ['-ano'], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : listeners(String(stdout))))
  }).finally(() => {
    netstatRunning = null
  })
  return netstatRunning
}

function lookForPort(pid: number): void {
  const n = portChecks.get(pid) ?? 0
  if (n >= PORT_CHECKS_MS.length) {
    portChecks.delete(pid)
    registry.settle(pid)
    // A runtime wearing a "server" label is looked at again now and then: the label goes when the listener does.
    if (registry.isListeningServer(pid)) recheckServer(pid)
    return
  }
  portChecks.set(pid, n + 1)
  const timer = setTimeout(async () => {
    if (!registry.has(pid)) return void portChecks.delete(pid)
    const owners = await netstat()
    if (!owners) return void (registry.has(pid) && lookForPort(pid)) // netstat failed: not a look
    const ports: number[] = []
    for (const [port, pids] of owners) if (pids.includes(pid)) ports.push(port)
    if (registry.lookPorts(pid, ports)) changed()
    if (registry.has(pid)) lookForPort(pid)
  }, PORT_CHECKS_MS[n] - (n ? PORT_CHECKS_MS[n - 1] : 0))
  timer.unref?.()
}

function recheckServer(pid: number): void {
  const timer = setTimeout(async () => {
    if (!registry.has(pid) || !registry.isListeningServer(pid)) return
    const owners = await netstat()
    if (!owners) return recheckServer(pid) // netstat failed: keep the label, look again later
    const ports: number[] = []
    for (const [port, pids] of owners) if (pids.includes(pid)) ports.push(port)
    // Still listening: keep it. Gone quiet: setPorts([]) drops the label (no longer a server).
    if (registry.setPorts(pid, ports)) changed()
    recheckServer(pid)
  }, SERVER_RECHECK_MS)
  timer.unref?.()
}

// ---- What the helper says ----

onWorkJobLine((line) => {
  switch (line.kind) {
    case 'ready':
      // The helper is "on" once this line has been handled.
      setImmediate(() => {
        void loadLedger()
        void refreshSessions() // a restarted owner took its sessions back
      })
      break
    // A session's CLI started or ended, or a finished one's leftovers were dealt with.
    case 'root':
    case 'ended':
    case 'closed':
    case 'reaped':
      void refreshSessions()
      break
    case 'owner':
      registry.owner(line.session, line.project)
      break
    case 'proc': {
      const r = registry.add(line)
      if (r.heavy || r.waitForPort) lookForPort(line.pid)
      if (r.heavy) changed()
      break
    }
    case 'gone':
      portChecks.delete(line.pid)
      if (registry.gone(line.pid, line.created || undefined)) changed()
      break
    case 'killed':
      pending.get(line.id)?.(line)
      pending.delete(line.id)
      break
    case 'verified':
      verifying.get(line.id)?.(line.alive)
      verifying.delete(line.id)
      break
    case 'xp':
      registry.outsideFacts(line)
      break
    case 'xs':
      syncContext()
      registry.scan(line.items)
      changed()
      break
  }
})

// A fresh look at the whole PC (when you open the list, after a close), not more than once a second.
let lastScanAsk = 0
function askScan(force = false): void {
  const now = Date.now()
  if (!force && now - lastScanAsk < SCAN_ASK_GAP_MS) return
  lastScanAsk = now
  sendWorkJob('scan')
}

// ---- Closing ----

// The program's own stop command (adb emu kill, docker stop, VBoxManage), with a time limit.
function politeStop(step: GracefulStep): void {
  if (!fs.existsSync(step.file)) return
  execFile(step.file, step.args, { windowsHide: true, timeout: GRACE_MS }, () => {})
}

type KillCount = { ended: number; forced: number; failed: number; refused: number }

// Send one close to the helper and wait for its "killed" line (null: no answer in time).
function runKill(id: string, command: string): Promise<KillCount | null> {
  return new Promise<KillCount | null>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, KILL_TIMEOUT_MS)
    pending.set(id, (r) => {
      clearTimeout(timer)
      resolve(r)
    })
    if (!sendWorkJob(command)) {
      clearTimeout(timer)
      pending.delete(id)
      resolve(null)
    }
  })
}

// Close on a row whose process has already ended just removes the row (no error: it is what you wanted).
async function endedAlready(itemId: string): Promise<boolean> {
  const me = parseItemId(itemId)
  if (!me) return false
  const alive = await aliveOf([me], liveDeps, true)
  if (!alive || alive.length) return false
  registry.dropDead([me], [])
  portChecks.delete(me.pid)
  changed()
  return true
}

async function close(projectId: string, itemId: string): Promise<ProcCloseResult> {
  if (await endedAlready(itemId)) return { ok: true }
  const plan: KillPlan = registry.planKill(String(projectId), String(itemId))
  if (plan.kind === 'refused') return plan.reason === ENDED_REASON ? { ok: true } : { ok: false, error: plan.reason }
  if (workJobStatus().state !== 'on') return { ok: false, error: "Evani.App's process helper isn't running, so it can't close this safely. Try again after restarting Evani.App." }
  const id = `k${++seq}`
  const command = plan.kind === 'job' ? killCommand(id, plan.session, GRACE_MS, plan.targets) : plan.kind === 'outside' ? killOutsideCommand(id, GRACE_MS, plan.roots) : killOrphanCommand(id, GRACE_MS, plan)
  if (!command) return { ok: false, error: `Couldn't close ${plan.label}: nothing to close.` }
  registry.setClosing(itemId, true)
  changed()
  if (plan.kind === 'job') plan.graceful.forEach(politeStop)
  let result = await runKill(id, command)
  // What it started that left the job (a test browser's pages): after it, if still running.
  const after = plan.kind === 'job' && plan.outside?.length ? killOutsideCommand(`k${++seq}`, 0, plan.outside) : null
  if (result && after) {
    const more = await runKill(after.split(' ')[1], after)
    if (more) result = { ended: result.ended + more.ended, forced: result.forced + more.forced, failed: result.failed + more.failed, refused: result.refused }
  }
  registry.setClosing(itemId, false)
  // Nothing left to close because it ended meanwhile: not an error.
  if (result && result.ended + result.forced === 0 && result.failed === 0 && result.refused > 0 && (await endedAlready(itemId))) {
    registry.setClosing(itemId, false)
    changed()
    return { ok: true }
  }
  const outcome = result ? killOutcome(plan.label, result) : { ok: false, error: `Closing ${plan.label} took too long. It may still be ending; check again in a moment.` }
  // One from before has no job to say it's gone; one outside the jobs goes now (the next look confirms).
  if (outcome.ok && plan.kind === 'orphan') registry.gone(plan.pid, plan.created)
  if (outcome.ok && plan.kind === 'outside') registry.dropOutside(plan.roots)
  if (plan.kind === 'outside' || (plan.kind === 'job' && plan.outside?.length)) askScan(true)
  changed()
  return outcome
}

async function closeProject(projectId: string): Promise<ProcCloseResult> {
  const ids = registry.itemsOf(String(projectId))
  if (!ids.length) return { ok: true }
  const results = await Promise.all(ids.map((id) => close(projectId, id)))
  const errors = results.filter((r) => !r.ok).map((r) => r.error)
  return errors.length ? { ok: false, error: errors.join(' ') } : { ok: true }
}

// ---- The window's requests ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(event, ...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

// The list now, and updates from here on. Ones from before are checked again (they have no job to tell us).
handle('procs:workers', async () => {
  const { activeChatDetails } = await import('./chat')
  const now = Date.now()
  const { projects, settings } = getState()
  return redactDeep(projects.flatMap(project => {
    const activity = loadedActivity(project.id)
    return activity ? workerSnapshots(project, activity, now, settings.helperLimits, activeChatDetails(project.id)) : []
  }))
})

handle('procs:list', async (event): Promise<ProcView> => {
  ui = event.sender
  if (workJobStatus().state === 'on') askScan()
  watchSessions()
  // Everything listed is checked against the PC now (a row for a process that has ended must not show);
  // if the check is slow, what it finds reaches the window as an update.
  const wait = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, OPEN_WAIT_MS)
    t.unref?.()
  })
  await Promise.race([Promise.all([sweep(true), refreshSessions()]), wait])
  const view = procView()
  lastPushed = JSON.stringify(view)
  return view
})

handle('procs:close', (_event, projectId: string, itemId: string) => close(projectId, itemId))

handle('procs:closeProject', (_event, projectId: string) => closeProject(projectId))

// A provider session: Stop (its chat closed the usual way first, then its job
// ended and checked), Stop all, and its log.
handle('procs:stopSession', (_event, id: string) => stopSession(id))
handle('procs:stopAll', () => stopAll())
handle('procs:sessionLog', (_event, id: string) => openSessionLog(id))

// One row, closed from elsewhere in the main process (as its Close button does).
export const closeProcItem = (projectId: string, itemId: string): Promise<ProcCloseResult> => close(projectId, itemId)

// Restart & update's fast pause (pause.ts stopStep): a heavy step (a test run, a build) is stopped
// by its process tree, by PID and start time, so its project's session closes at once. Only that
// step's own shell and what it started, in that project's job; it runs again after the restart.
const STEP_STOP_GRACE_MS = 1500
export async function stopStepProcesses(projectId: string, command: string, since: number): Promise<ProcCloseResult> {
  const plan = registry.planStepKill(String(projectId), String(command), since)
  if (plan.kind !== 'job') return plan.kind === 'refused' && plan.reason === ENDED_REASON ? { ok: true } : { ok: false, error: plan.kind === 'refused' ? plan.reason : 'nothing to stop' }
  if (workJobStatus().state !== 'on') return { ok: false, error: "Evani.App's process helper isn't running." }
  const id = `k${++seq}`
  const cmd = killCommand(id, plan.session, STEP_STOP_GRACE_MS, plan.targets)
  if (!cmd) return { ok: false, error: 'nothing to stop' }
  const result = await runKill(id, cmd)
  changed()
  return result ? killOutcome('the step', result) : { ok: false, error: 'stopping it took too long' }
}
