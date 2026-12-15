// Wires the scheduler (scheduler.ts) to the real chats, queue, Threads, plan
// usage, notifications, Restart & update, and (opt-in) Windows Task Scheduler.
//
// For others in the main process:
//   isPaused()  why scheduled runs aren't starting right now (Evani.App is
//               pausing for Restart & update, or messages are on hold), or null

import { app, BrowserWindow, Notification, powerMonitor, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import type { ScheduleInput, SchedulesView, WindowsTaskStatus } from '../shared/types'
import { checkSchedule } from '../shared/schedule'
import { tokenTotal } from '../shared/usageCost'
import * as chat from './chat'
import { getActivity, onHookEvent } from './activity'
import { getProjectUsage } from './agentUsage'
import { headless, separateProfile, whenHealthy } from './health'
import { redactSecrets } from './secretRedact'
import { pauseState } from './pauseControl'
import { pausedWhy } from './pauseFlags'
import { queue } from './queueControl'
import { createScheduler } from './scheduler'
import { findProject, getNextSteps, getState, loadSchedules, saveSchedules } from './store'
import { markSent } from './nextsteps'
import { getUsage, onUsage } from './usage'
import { accountOf } from './accountDirs'
import { accountLabel, switchProjectAccount } from './accounts'
import { accountModeOf } from '../shared/accountPolicy'
import { accountCandidates } from './accountCandidates'
import { pickRunAccount } from './tessAccount'
import { usagePauses } from './usagePauseControl'
import { buildScheduleFromTess, changeScheduleFromTess, scheduleInputOf } from '../shared/tessSchedule'
import { createTessSession } from './tessAgent'
import { createTaskArgs, deleteTaskArgs, launchFor, taskXml, wakeTime, xmlFileBytes } from './winTask'
import { appExe } from './appExe'
import { isSideBySide } from './sideBySide'
import { COMMONS_RETIRE_MARKER_FILE, retireCommonsSchedules } from './commonsSchedulesRetireCore'
import { triggerPending } from '../shared/stepTriggers'
import { createCallerMap } from './planCore'
import { bindScheduleMarks, endScheduledTurn } from './completionRequestBridge'
import { askFirstRun } from './askFirstRuns'
import { jobPermissionMark } from './jobPermissionRuns'
import { permissionMarkOf, stricterMark, type PermissionMark } from '../shared/jobPermission'
import { createScheduleToolHandler, SCHEDULE_TOOL_FULL_NAMES } from './scheduleToolCore'
import { setScheduleToolHandler } from './scheduleTool'
import { DELEGATION_REQUIRED } from './orchestratorExecutionCore'

let ui: WebContents | null = null

export function setScheduleUi(webContents: WebContents): void {
  ui = webContents
}

export function isPaused(projectId?: string): string | null {
  const pause = pauseState()
  if (pause.phase === 'waiting' || pause.phase === 'pausing' || pause.phase === 'stuck') {
    return 'Evani.App is pausing to restart and update; scheduled runs start afterwards.'
  }
  if (pause.phase === 'updating') return 'Evani.App is restarting to update.'
  if (pause.phase === 'held') return "Evani.App's update is on hold while a problem is fixed; scheduled runs start once it has gone through (or work is resumed)."
  // A usage pause (usagePauseControl.ts): that account's projects wait for the limit to reset.
  const why = projectId ? pausedWhy(projectId) : null
  if (why) return why
  if (queue.isHeld(projectId)) return 'Messages are on hold.'
  return null
}

function notify(title: string, body: string): void {
  if (headless || !Notification.isSupported()) return
  const n = new Notification({ title: redactSecrets(title), body: redactSecrets(body) }) // key-vault secrets masked
  n.on('click', () => {
    const win = ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    ui?.send('schedules:show')
  })
  n.show()
}

// ---- The scheduler ----

// Others that want every change (attention.ts: missed runs waiting for you).
const viewListeners: ((view: SchedulesView) => void)[] = []
export function onSchedulesChange(listener: (view: SchedulesView) => void): void {
  viewListeners.push(listener)
}

const scheduler = createScheduler({
  load: loadSchedules,
  save: saveSchedules,
  now: Date.now,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  project: (projectId) => {
    const project = getState().projects.find((p) => p.id === projectId)
    if (!project) return null
    const status = chat.chatStatus(projectId)
    // Agents run inside their orchestrator: without it, a "working" thread is left over.
    const agents = status.connected ? getActivity(projectId).runs.filter((r) => !r.endedAt).length : 0
    return { name: project.name, connected: status.connected, busy: status.busy, agents, queued: queue.getQueue(projectId).chat.length }
  },
  deliver: async (projectId, text, queueIt) => {
    const project = findProject(projectId)
    const status = chat.chatStatus(projectId)
    if (!status.open || !status.connected) await chat.openChat(project)
    const before = new Set(queue.getQueue(projectId).chat.map((m) => m.id))
    const after = queue.send(projectId, text, [], queueIt ? 'queue' : 'steer')
    return { queuedId: after.chat.find((m) => !before.has(m.id))?.id }
  },
  // The mode a new schedule is set up in (OWN-13; the fourth review's S2): a helper's, its job's (ask-first counts as
  // ask mode); the owner's or EVANI AI's, the chat's now. Its runs' requests keep it.
  permissionFor: (projectId, madeBy) => {
    if (madeBy?.runId) {
      if (askFirstRun(projectId, madeBy.runId)) return { mode: 'default', ceo: false, at: Date.now() }
      const job = jobPermissionMark(projectId, madeBy.runId)
      if (job !== undefined) return job
    }
    return chat.requestMarkNow(projectId) ?? undefined
  },
  stillQueued: (projectId, queuedId) => queue.getQueue(projectId).chat.some((m) => m.id === queuedId),
  unqueue: (projectId, queuedId) => void queue.remove(projectId, queuedId),
  sessionId: (projectId) => getState().projects.find((p) => p.id === projectId)?.sessionId,
  paused: isPaused,
  // The account policy (src/shared/accountPolicy.ts): Manual, Account 1 or another account if
  // Account 1 has run out; Automatic, the same choice as between turns; a pinned project, its own.
  // Moving the project there first.
  chooseAccount: async (s) => {
    const paused = new Set(usagePauses().map((v) => v.account))
    const project = getState().projects.find((p) => p.id === s.projectId)
    const choice = pickRunAccount(
      accountCandidates().map((c) => ({ ...c, paused: paused.has(c.id) })),
      { mode: accountModeOf(getState().settings), current: project ? accountOf(project) : undefined, pin: project?.accountPin, now: Date.now() }
    )
    if ('wait' in choice) return choice
    const current = project ? accountOf(project) : choice.id
    if (current === choice.id) return choice
    try {
      await switchProjectAccount(s.projectId, choice.id, 'move', false, `A scheduled run moved it: ${choice.reason}`)
      return choice
    } catch (e) {
      const why = (e as Error).message
      // Work going on in the project (a run queued behind it): it stays where it is.
      if (why.startsWith('Not switched')) {
        return { id: current, label: accountLabel(current), reason: `Ran on ${accountLabel(current)}: the project was busy, so it couldn't move to ${choice.label}.` }
      }
      return { wait: `Waiting: couldn't move the project to ${choice.label} (${why})` }
    }
  },
  refreshUsage: () => void getUsage().catch(() => {}),
  measure: async (projectId) => {
    const project = getState().projects.find((p) => p.id === projectId)
    if (!project || headless) return null
    const usage = await getProjectUsage(project)
    const c = usage.conversation
    return c ? { sessionId: project.sessionId, cost: c.cost, tokens: tokenTotal(c.tokens), session: c.session, week: c.week } : null
  },
  interrupt: (projectId) => chat.interrupt(projectId, 'app'),
  // Not ones with a start trigger still to come (stepTriggers.ts): they start by themselves.
  nextSteps: (projectId) => getNextSteps(projectId).steps.filter((s) => s.status === 'open' && !triggerPending(s)),
  nextStepsSent: (projectId, stepIds, queued) => {
    for (const id of stepIds) markSent(projectId, id, queued)
  },
  // Its turns are the owner's again: questions go on cards as usual (ASK-16, completionRequestBridge.ts).
  ended: (projectId) => endScheduledTurn(projectId),
  // A missed run ("run it now or skip it?") is a "needs you" item with its own
  // notification (attention.ts), so it isn't notified twice.
  notify: (title, body) => {
    if (!title.startsWith('Missed: ')) notify(title, body)
  },
  emit: (view: SchedulesView) => {
    if (ui && !ui.isDestroyed()) ui.send('schedules:update', view)
    queueTaskSync()
    for (const listener of viewListeners) {
      try {
        listener(view)
      } catch {
        // A listener's problem mustn't break the scheduler.
      }
    }
  },
  windowsTask: () => taskStatus,
  newId: randomUUID
})

// A schedule's run makes its request with the mode the schedule was set up in (promptEngineer.ts; OWN-13, the fourth
// review's S2): found by its name in the project; several with that name, the strictest. A damaged mark: null.
bindScheduleMarks((projectId, name) => {
  const marks = scheduler
    .view()
    .schedules.filter((s) => s.projectId === projectId && s.name.replace(/\s+/g, ' ').trim() === name.replace(/\s+/g, ' ').trim())
    .map((s) => permissionMarkOf(s.permission))
  if (!marks.length || marks.every((m) => m === undefined)) return undefined
  let pick: PermissionMark | null | undefined
  for (const m of marks) pick = pick === undefined ? m : stricterMark(pick, m)
  return pick === undefined ? undefined : pick === null ? null : { mode: pick.mode, ceo: pick.ceo, at: pick.at }
})

// Your answer to "missed while Evani.App was closed" (also from its "needs you" card).
export const answerMissedRun = (runId: string, run: boolean): SchedulesView => scheduler.answerMissed(runId, run)

// ---- Windows Task Scheduler (opt-in per schedule) ----
// Only ever runs schtasks when a schedule has "Run even when Evani.App is
// closed" on, or to remove the task Evani.App made earlier (markerFile).

const markerFile = () => path.join(app.getPath('userData'), 'windows-task.json')
const xmlFile = () => path.join(app.getPath('userData'), 'windows-task.xml')
let taskStatus: WindowsTaskStatus = { available: false }
let taskTimer: NodeJS.Timeout | null = null
let taskBusy = false

function taskUnavailable(): string | null {
  if (process.platform !== 'win32') return 'Only on Windows.'
  if (headless) return 'Not in test instances.'
  if (process.env.ELECTRON_RENDERER_URL) return 'Not in `npm run dev` (the task would start the built copy, not the dev server).'
  if (separateProfile) return 'Only with the default profile.'
  if (process.env.VIBEDECK_NO_WINDOWS_TASK === '1') return 'Turned off (VIBEDECK_NO_WINDOWS_TASK=1).'
  return null
}
{
  const why = taskUnavailable()
  taskStatus = why ? { available: false, note: why } : { available: true }
}

function readMarker(): { startAt: number } | null {
  try {
    return JSON.parse(fs.readFileSync(markerFile(), 'utf8'))
  } catch {
    return null
  }
}

const schtasks = (args: string[]) =>
  new Promise<void>((resolve, reject) =>
    execFile('schtasks.exe', args, { windowsHide: true, timeout: 20_000 }, (error, _out, stderr) =>
      error ? reject(new Error(String(stderr || error.message).trim())) : resolve()
    )
  )

function queueTaskSync(): void {
  if (!taskStatus.available || taskTimer) return
  taskTimer = setTimeout(() => {
    taskTimer = null
    void syncTask()
  }, 5000)
}

async function syncTask(): Promise<void> {
  if (!taskStatus.available || taskBusy) return
  taskBusy = true
  try {
    const want = wakeTime(scheduler.view().schedules, Date.now())
    const have = readMarker()
    if (want === null) {
      if (have) {
        await schtasks(deleteTaskArgs()).catch(() => {}) // already gone is fine
        fs.rmSync(markerFile(), { force: true })
      }
      taskStatus = { available: true }
    } else if (!have || Math.abs(have.startAt - want) >= 30_000) {
      const userId = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : undefined
      const launch = launchFor({ isPackaged: app.isPackaged, execPath: appExe(), appPath: app.getAppPath() })
      fs.writeFileSync(xmlFile(), xmlFileBytes(taskXml({ startAt: want, launch, userId })))
      await schtasks(createTaskArgs(xmlFile()))
      fs.writeFileSync(markerFile(), JSON.stringify({ startAt: want }))
      taskStatus = { available: true, startAt: want }
    } else taskStatus = { available: true, startAt: have.startAt }
  } catch (e) {
    taskStatus = { available: true, error: `Couldn't set up the Windows task: ${(e as Error).message}` }
  } finally {
    taskBusy = false
  }
  if (ui && !ui.isDestroyed()) ui.send('schedules:update', scheduler.view())
}

// ---- The retired Evani.commons daily schedules (commonsSchedulesRetireCore.ts; docs/evani-commons.md 8.7, 8.8) ----
// Paused once, never deleted: the server no longer renders or scores (REPO-09), so their runs only got 404s. It uses
// the Schedules window's own enable switch, so he can turn them back on; the marker keeps it from pausing them again.
function retireCommonsSchedulesOnce(): void {
  const marker = path.join(app.getPath('userData'), COMMONS_RETIRE_MARKER_FILE)
  try {
    retireCommonsSchedules({
      schedules: () => scheduler.view().schedules,
      setEnabled: (id, on) => scheduler.setEnabled(id, on),
      readMarker: () => {
        try {
          return JSON.parse(fs.readFileSync(marker, 'utf8'))
        } catch {
          return null
        }
      },
      writeMarker: (m) => fs.writeFileSync(marker, JSON.stringify(m)),
      now: Date.now
    })
  } catch {
    // Not paused this start: tried again at the next one (no marker written).
  }
}

// ---- Start, and the UI's requests ----

// `handle` is index.ts's: it registers the channel for the updater's smoke test too.
export function setupSchedules(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('schedules:get', () => scheduler.view())
  handle('schedules:save', (input: ScheduleInput, id?: string) => {
    findProject(input.projectId)
    const problem = checkSchedule(input)
    // An edited one-off that has already run can keep its time.
    if (problem && !(id && input.trigger.kind === 'once' && problem.includes('future'))) throw new Error(problem)
    return scheduler.upsert(input, id)
  })
  handle('schedules:delete', (id: string) => scheduler.remove(id))
  handle('schedules:enable', (id: string, on: boolean) => scheduler.setEnabled(id, on))
  handle('schedules:runNow', (id: string) => scheduler.runNow(id))
  // EVANI AI's own create_schedule and change_schedule (src/shared/tessSchedule.ts fills in her defaults).
  handle('schedules:tessCreate', (projectId: string, args: Record<string, unknown>) => tessCreate(projectId, args))
  handle('schedules:tessChange', (id: string, args: Record<string, unknown>) => tessChange(id, args))
  handle('schedules:answer', (runId: string, run: boolean) => scheduler.answerMissed(runId, run))
  handle('schedules:cancelRun', (runId: string) => scheduler.cancelRun(runId))

  // Test instances never run schedules (health.ts), and nor does a side-by-side
  // copy (the Beta, sideBySide.ts): the main app runs them.
  if (headless || isSideBySide()) return
  onUsage((limits, at) => scheduler.noteUsage(limits, at))
  onHookEvent((project, event, activity, input) => {
    // A job you paused ending its turn hasn't finished (jobPause.ts): no "after a thread" trigger.
    if (event === 'SubagentStop' && activity.runs.find((r) => r.id === input?.agent_id)?.paused) return
    scheduler.onHook(project.id, event, input)
  })
  chat.onChatReady(() => scheduler.wake())
  app.whenReady().then(() => {
    // Only once this start counts as healthy, so a version about to be rolled back never sends anything.
    whenHealthy(() => {
      retireCommonsSchedulesOnce()
      scheduler.start()
      powerMonitor.on('resume', () => scheduler.wake())
      powerMonitor.on('unlock-screen', () => scheduler.wake())
      queueTaskSync()
    })
  })
}

// ---- A helper's schedule_create (scheduleToolCore.ts): EVANI AI's create_schedule rules, saved by this one scheduler ----

const scheduleCallers = createCallerMap(200, SCHEDULE_TOOL_FULL_NAMES, true)
onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') scheduleCallers.note(project.id, input)
})

const CODEX_RUN = 'evani/codexRun' // deviceMcpHttpCore.ts CODEX_RUN_META: an OpenAI helper's authenticated run id
function scheduleCallerOf(projectId: string, args: unknown, extra: unknown): string | null {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  if (typeof meta?.[CODEX_RUN] === 'string') return meta[CODEX_RUN] as string
  const id = meta?.['claudecode/toolUseId']
  return typeof id === 'string' ? scheduleCallers.who(projectId, id, args) : null
}

const helperSchedule = createScheduleToolHandler({
  now: Date.now,
  caller: (projectId, runId) => {
    const run = runId ? getActivity(projectId).runs.find((r) => r.id === runId) : undefined
    if (!run) return null
    const engine = run.codexModel ? 'codex' : run.modelProvider ? (run.modelProvider.managedCloud ? 'cloud' : 'local') : 'claude'
    return { runId: run.id, title: run.task || run.worker || 'Helper', engine }
  },
  schedules: () => scheduler.view().schedules,
  create: (input, madeBy) => {
    findProject(input.projectId)
    const before = new Set(scheduler.view().schedules.map((s) => s.id))
    return scheduler.upsert(input, undefined, madeBy).schedules.find((s) => !before.has(s.id))
  },
  notice: (projectId, text) => chat.postNotice(projectId, text),
  refusal: DELEGATION_REQUIRED
})
setScheduleToolHandler((projectId, args, extra) => helperSchedule(projectId, scheduleCallerOf(projectId, args, extra), args))

function tessCreate(projectId: string, args: Record<string, unknown>): SchedulesView {
  findProject(projectId)
  const input = buildScheduleFromTess(args ?? {}, projectId, Date.now())
  if ('error' in input) throw new Error(input.error)
  return scheduler.upsert(input)
}

function tessChange(id: string, args: Record<string, unknown>): SchedulesView {
  const existing = scheduler.view().schedules.find((x) => x.id === id)
  if (!existing) throw new Error('That schedule no longer exists.')
  const changed = changeScheduleFromTess(existing, args ?? {}, Date.now())
  if ('error' in changed) throw new Error(changed.error)
  return scheduler.upsert(changed, id)
}

// ---- Test copies only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/tessched-ui-check.mjs ----
// Schedules never run in test copies; this only saves them, as EVANI AI's tools do.
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  // tool(): EVANI AI's real tool handling (checks, defaults, gate) for what she'd call after
  // `utterance`, typed by the user; returns the action the window would carry out.
  const tool = async (name: string, args: Record<string, unknown>, utterance: string) => {
    const state = getState()
    const session = createTessSession(
      {
        utterance,
        origin: 'typed',
        projects: state.projects.map((p, i) => ({ id: p.id, handle: `p${i + 1}`, name: p.name, path: p.path, account: 'Account 1', busy: false, open: false, runningThreads: 0, waiting: 0, queued: 0, cards: 0, promptEngineer: false, chrome: false })),
        selectedProjectId: state.selectedProjectId ?? null,
        ui: { selectedProjectId: state.selectedProjectId ?? null, tab: null, panels: [], listening: 'wake', speak: false },
        accounts: [],
        schedules: scheduler.view().schedules.map((x) => ({ id: x.id, name: x.name, projectId: x.projectId, enabled: x.enabled, input: scheduleInputOf(x) }))
      },
      { query: async () => 'No status in test copies.' }
    )
    const result = await session.handle(name, args)
    return { result, action: session.actions[0] ?? null }
  }
  ;(globalThis as any).__vibedeckSchedulesTest = { tool, tessCreate, tessChange, view: () => scheduler.view() }
}

// The schedules and their runs, for the usage forecast (usageForecast.ts).
export function schedulesView(): SchedulesView {
  return scheduler.view()
}

export function stopSchedules(): void {
  scheduler.stop()
}
