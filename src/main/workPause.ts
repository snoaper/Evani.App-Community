// Wires Pause / Resume for one project's work (workPauseCore.ts) to the real
// chats, Threads, message queue, tool gate and window. Saved in
// work-pause.json in Evani.App's data folder, so a paused project stays paused
// across a restart until you press Resume.

import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { WorkPauseView } from '../shared/stopWork'
import { createWorkPause, type WorkPauseFile } from './workPauseCore'
import * as chat from './chat'
import { getActivity } from './activity'
import { releaseAskWaits } from './askUserTool'
import { addPauseLookup } from './pauseFlags'
import { getQueues, queue, setPausedProject } from './queueControl'
import { findProject, getState } from './store'
import { USER_PAUSE_DENY_REASON, toolGate } from './toolGate'
import { preparePausedWorkers } from './pausedWorkers'
import { osTaskHolder } from './projectOsTasks'
import { fullName } from './projectOsTasksCore'
import { heldByStop } from '../shared/stopHold'

let ui: WebContents | null = null
export function setWorkPauseUi(webContents: WebContents): void {
  ui = webContents
}

const file = () => path.join(app.getPath('userData'), 'work-pause.json')

function load(): WorkPauseFile | null {
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as WorkPauseFile
    return saved?.version === 1 && Array.isArray(saved.pauses) ? saved : null
  } catch {
    return null
  }
}

function save(data: WorkPauseFile): void {
  if (!data.pauses.length) {
    fs.rmSync(file(), { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(data, null, 2))
  fs.renameSync(`${file()}.tmp`, file())
}

function heldCounts(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [projectId, q] of Object.entries(getQueues())) counts[projectId] = q.chat.length + q.threads.filter((m) => m.state === 'queued').length
  return counts
}

// Another pause already holds this project (Restart & update, the usage pause).
let otherPause: (projectId: string) => string | null = () => null
export function setOtherPauseCheck(fn: (projectId: string) => string | null): void {
  otherPause = fn
}

const controller = createWorkPause({
  project: (projectId) => {
    const p = getState().projects.find((x) => x.id === projectId)
    return p ? { id: p.id, name: p.name, sessionId: p.sessionId } : undefined
  },
  blocked: (projectId) => otherPause(projectId),
  chats: () => chat.chatSummaries(),
  activities: () => Object.fromEntries(getState().projects.map((p) => [p.id, getActivity(p.id)])),
  held: heldCounts,
  hold: (projectId, on) => setPausedProject(projectId, on),
  settling: (projectId, on) => queue.setSettling([projectId], on),
  gate: (projectId, on) => toolGate.setClosedFor([projectId], on, USER_PAUSE_DENY_REASON),
  inFlight: (projectId) => toolGate.inFlight([projectId]).filter(() => chat.chatStatus(projectId).connected).length,
  liveAgents: (projectId) => chat.liveAgentTasks(projectId),
  jobPaused: (agentId) => toolGate.jobPaused(agentId),
  // A Stop holds (stopHold.ts): a helper stopped on purpose is never part of a resume plan.
  // A helper being closed (closingArchiveCore.ts) is left out too: it archives once it stops, never picked back up.
  stopped: (projectId, agentId) => { const run = getActivity(projectId).runs.find((r) => r.id === agentId); return heldByStop(run) || !!run?.closing },
  releaseWaits: (projectId) => void releaseAskWaits([projectId], 'user'),
  releasePermissions: (projectId) => {
    for (const id of chat.releasePermissions(USER_PAUSE_DENY_REASON, [projectId])) toolGate.refuse(id)
  },
  // Never stops a thread (it would count as you stopping it for good, and couldn't be resumed).
  interrupt: (projectId) => chat.pauseAllChats([projectId], { keepAgents: true }),
  prepareResume: (plan, p) => preparePausedWorkers(plan, p, (line) => console.log(`[pause] ${line}`)),
  stopChat: (projectId) => chat.stopChat(projectId),
  openChat: async (projectId) => {
    await (await import('./accountContinuation')).prepareOrchestratorResume(projectId)
    await chat.openChat(findProject(projectId))
  },
  sendMessage: (projectId, text) => chat.sendMessage(findProject(projectId), text, [], { auto: true, continueWorkerModelJob: true }),
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  load,
  save,
  emit: (views) => {
    if (ui && !ui.isDestroyed()) ui.send('workPause:update', views.map(withOsTasks))
  },
  now: Date.now,
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  },
  log: (line) => console.log(`[pause] ${line}`)
})
// Threads the closed gate refused a step: they were paused, not finished.
controller.setRefused((agentId) => toolGate.deniedAgents().includes(agentId))

// The scheduler, Next steps and Burn mode don't start anything in a paused project.
addPauseLookup((projectId) => (projectId ? controller.pausedWhy(projectId) : null))

// ---- The project's Windows background jobs (projectOsTasksCore.ts) ----
// A paused project's scheduled tasks are disabled, their servers stopped when
// provably its own, and exactly those come back on Resume (or Stop while paused).

const osTasks = osTaskHolder(app.getPath('userData'))
const heldNames = new Map<string, string[]>() // projectId -> tasks the pause holds (for the badge)
function noteHolds(): void {
  heldNames.clear()
  for (const h of osTasks.holds()) if (h.tasks.length) heldNames.set(h.projectId, h.tasks.map(fullName))
}
noteHolds()
function withOsTasks(v: WorkPauseView): WorkPauseView {
  const names = heldNames.get(v.projectId)
  return names?.length ? { ...v, osTasks: names } : v
}
function sendViews(): void {
  if (ui && !ui.isDestroyed()) ui.send('workPause:update', workPauses())
}
async function holdOsTasks(projectId: string): Promise<void> {
  const p = getState().projects.find((x) => x.id === projectId)
  if (!p?.path) return
  try {
    await osTasks.hold({ id: p.id, name: p.name, path: p.path })
  } catch (e) {
    console.log(`[pause] couldn't hold ${p.name}'s background tasks: ${(e as Error).message}`)
  }
  noteHolds()
  sendViews()
}
async function releaseOsTasks(projectId: string): Promise<void> {
  try {
    await osTasks.release(projectId)
  } catch (e) {
    console.log(`[pause] couldn't release ${projectId}'s background tasks: ${(e as Error).message}`)
  }
  noteHolds()
  sendViews()
}
// After a start: projects still paused hold theirs (also ones paused before
// this existed); holds whose project isn't paused any more are released.
void app.whenReady?.().then(() => {
  const timer = setTimeout(async () => {
    for (const v of controller.views()) if (v.phase === 'paused') await holdOsTasks(v.projectId)
    for (const h of osTasks.holds()) if (!controller.get(h.projectId)) await releaseOsTasks(h.projectId)
  }, 30_000)
  timer.unref?.()
})

export const workPauses = (): WorkPauseView[] => controller.views().map(withOsTasks)
export const workPauseOf = (projectId: string): WorkPauseView | null => {
  const v = controller.get(projectId)
  return v ? withOsTasks(v) : null
}
// Others that follow the project's pause (Burn mode pauses and resumes its run with it).
type PauseEvent = 'paused' | 'resumed' | 'dropped'
const listeners: ((projectId: string, event: PauseEvent) => void)[] = []
export function onWorkPause(listener: (projectId: string, event: PauseEvent) => void): void {
  listeners.push(listener)
}
function tell(projectId: string, event: PauseEvent): void {
  for (const l of listeners) {
    try {
      l(projectId, event)
    } catch {
      // A listener's problem isn't the pause's.
    }
  }
}

export async function pauseWork(projectId: string): Promise<WorkPauseView> {
  const id = String(projectId)
  const already = !!controller.get(id)
  if (!already && otherPause(id)) throw new Error(otherPause(id)!)
  if (!already) tell(id, 'paused')
  try {
    const view = await controller.pause(id)
    if (controller.get(id)?.phase === 'paused') void holdOsTasks(id)
    // Resumed (or stopped) while it was still pausing.
    if (!already && !controller.get(id)) tell(id, view.phase === 'resuming' ? 'resumed' : 'dropped')
    return view
  } catch (e) {
    if (!already && !controller.get(id)) tell(id, 'resumed')
    throw e
  }
}

export async function resumeWork(projectId: string): Promise<WorkPauseView> {
  void releaseOsTasks(String(projectId)) // after any hold still under way (they queue); nothing held: nothing to do
  const view = await controller.resume(String(projectId))
  if (!controller.get(String(projectId))) tell(String(projectId), 'resumed')
  return view
}

export function dropPause(projectId: string): string[] {
  const ids = controller.drop(String(projectId))
  void releaseOsTasks(String(projectId))
  tell(String(projectId), 'dropped')
  return ids
}
