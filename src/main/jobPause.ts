// Wires Pause / Resume for one job (jobPauseCore.ts) to the real chats, Threads,
// tool gate and window. Saved in job-pauses.json in Evani.App's data folder, so
// a paused job stays paused across a restart until you press Resume.
//
//   job:pause / job:resume   one thread, from the Threads tab and EVANI AI
//   jobPause:update          the paused jobs, pushed to the window
// Stop for one job lives in stopWork.ts (it uses drop() here).

import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { JobPauseView } from '../shared/stopWork'
import type { ResumePlan } from '../shared/types'
import { APP_RESUMES, createJobPause, type JobPauseFile } from './jobPauseCore'
import * as chat from './chat'
import { getActivity, setRunPaused } from './activity'
import { findProject, getState } from './store'
import { JOB_PAUSE_DENY_REASON, toolGate } from './toolGate'
import { preparePausedWorkers } from './pausedWorkers'
import type { AgentRun } from '../shared/types'
import { codexRuntimeOn } from './codexRuntimeMode'
import { pausedEndStep } from '../shared/claudePlacement'
import { onCodexRuntime } from './codexHelperLive'

const isCodexRun = (run: AgentRun): boolean => !!run.codexThreadId || !!run.codexModel || /^codex\b/i.test(run.model ?? '')
// Stage 6 T9 (tools.codexRuntime on): an OpenAI helper on the long-lived runtime is paused at a safe step and carried on in
// the same conversation, like a Claude helper in a session of its own. One on `codex exec` still runs to its end: Stop only.
const pausableCodex = (run: AgentRun): boolean => codexRuntimeOn() && (onCodexRuntime(run.id) || !!run.paused)

let ui: WebContents | null = null
export function setJobPauseUi(webContents: WebContents): void {
  ui = webContents
}

const file = () => path.join(app.getPath('userData'), 'job-pauses.json')

function load(): JobPauseFile | null {
  try {
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as JobPauseFile
    return saved?.version === 1 && Array.isArray(saved.jobs) ? saved : null
  } catch {
    return null
  }
}

function save(data: JobPauseFile): void {
  if (!data.jobs.length) {
    fs.rmSync(file(), { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(data, null, 2))
  fs.renameSync(`${file()}.tmp`, file())
}

// A pause of the whole project holds it (set by stopWork.ts, which knows them all).
let blockedBy: (projectId: string) => string | null = () => null
export function setJobBlockedCheck(fn: (projectId: string) => string | null): void {
  blockedBy = fn
}

const log = (line: string) => console.log(`[job pause] ${line}`)

const controller = createJobPause({
  projectName: (projectId) => getState().projects.find((p) => p.id === projectId)?.name,
  // The orchestrator's own workers only (not App Studio's edits, which have their own session).
  job: (projectId, agentId) => {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    // A Codex helper on `codex exec` can't be paused at a step (it runs to its end): Stop only. On the runtime it can (T9).
    return run && !run.sessionId && run.worker !== 'app-studio' && (!isCodexRun(run) || pausableCodex(run)) ? { task: run.task, worker: run.worker } : undefined
  },
  // On another account, in a Claude session of its own (workerAccount.ts): its hooks carry its run id,
  // so the gate pauses it the same way; Resume carries on its saved conversation (threadDirect.ts).
  ownSession: (projectId, agentId) => {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    return (!!run?.workerSessionId && !isCodexRun(run)) || (!!run && isCodexRun(run) && pausableCodex(run))
  },
  resumeOwn: async (projectId, agentId, text) => {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    if (!run) throw new Error('That job isn’t in this project.')
    // Unpaused first: the saved-worker resume refuses a paused run (it then reports to the orchestrator as usual).
    setRunPaused(projectId, agentId, false)
    try {
      // Stage 6 T9: an OpenAI helper carries on in its own Codex conversation (thread/resume), on the runtime.
      if (isCodexRun(run)) {
        const { resumeCodexHelper } = await import('./workerAccount')
        await resumeCodexHelper(findProject(projectId), run, text, [], () => !run.archived && run.end?.kind !== 'stopped')
        return
      }
      // Its earlier session's claim first: after a restart it reads "no confirmed execution end" for ever unless it is
      // released here, once no process of it runs anywhere (shared/claudePlacement.ts pausedEndStep).
      if (!run.modelProvider) {
        const placement = await import('./claudePlacement')
        const { ghostFacts } = await import('./ghostWorker')
        let alive: boolean | null
        try {
          const g = ghostFacts(projectId, run, Date.now())
          alive = g.engineAlive || g.liveTask || g.starting
        } catch {
          alive = null
        }
        const step = pausedEndStep({ alive, hold: placement.claudeContinuationState(run.id) })
        if (step.act === 'wait') throw new Error(step.why)
        if (step.act === 'release' && placement.releasePausedClaudeEnd(run.id)) log(`${agentId}: its earlier session's end was confirmed (no process of it runs) and its claim released for the Resume`)
      }
      const { resumeClaudeHelper } = await import('./threadDirect')
      await resumeClaudeHelper(projectId, run, text, () => !run.archived && run.end?.kind !== 'stopped', true, { afterPause: true })
    } catch (e) {
      setRunPaused(projectId, agentId, true)
      throw e
    }
  },
  live: (projectId) => chat.liveAgentTasks(projectId),
  inFlight: (agentId) => toolGate.inFlightOf(agentId).length,
  gate: (projectId, agentId, on, by) => toolGate.setJobPaused(projectId, agentId, on, by),
  refused: (agentId) => toolGate.jobRefused(agentId),
  releasePermissions: (projectId, agentId) => {
    for (const step of chat.releasePermissions(toolGate.jobPaused(agentId) ? toolGate.jobPauseReason(agentId) : JOB_PAUSE_DENY_REASON, [projectId], agentId)) toolGate.refuseJobStep(step, agentId)
  },
  markRun: (projectId, agentId, paused, end) => {
    setRunPaused(projectId, agentId, paused, end)
    // Paused at its safe point: its share of the account is given back, so held work looks again
    // (claudePlacement.ts; "Pause other work to make room" relies on it).
    if (paused) void import('./claudePlacement').then((m) => m.claudeRoomChanged('release')).catch(() => {})
  },
  blocked: (projectId) => blockedBy(projectId),
  connected: (projectId) => chat.chatStatus(projectId).connected,
  openChat: async (projectId) => {
    await chat.openChat(findProject(projectId))
  },
  sendMessage: (projectId, text, shown, agentId) => chat.sendMessage(findProject(projectId), text, [], { auto: true, shown, continueWorkerModelJob: true, ...(agentId ? { qqTaskId: getActivity(projectId).runs.find((r) => r.id === agentId)?.qqTaskId } : {}) }),
  // Clear Evani.App's own stop marker if one is there; one that still can't be
  // resumed gets a fresh worker carrying on (pausedWorkers.ts).
  prepareResume: async (projectId, job) => {
    await (await import('./accountContinuation')).prepareOrchestratorResume(projectId)
    const project = getState().projects.find((p) => p.id === projectId)
    const plan: ResumePlan = { version: 2, createdAt: Date.now(), mode: 'now', resumeWork: true, source: 'user', projects: [] }
    const p = preparePausedWorkers(plan, { projectId, sessionId: project?.sessionId, orchestratorWasBusy: false, interrupted: [job] }, log)
    // Stage 5 S4 (jobs.resume on): Evani.App picks it back up itself; the orchestrator is only told.
    if (p.appResumed?.some((a) => a.id === job.id)) return APP_RESUMES
    return p.interrupted[0]?.continuation ?? null
  },
  notice: (projectId, text, tone) => chat.postNotice(projectId, text, tone),
  load,
  save,
  emit: (views) => {
    if (ui && !ui.isDestroyed()) ui.send('jobPause:update', views)
  },
  now: Date.now,
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  },
  log
})

// Threads still marked paused from before with no pause saved (the file was
// lost): they aren't waiting for anything, so they've ended.
for (const p of getState().projects) {
  for (const run of getActivity(p.id).runs) if (run.paused && !controller.isPaused(run.id)) setRunPaused(p.id, run.id, false, true)
}

export const jobPauses = (): JobPauseView[] => controller.views()
export const jobPauseOf = (agentId: string): JobPauseView | null => controller.get(agentId)
export const pausedJobsIn = (projectId: string): string[] => controller.pausedIn(projectId)
export const pauseJob = (projectId: string, agentId: string) => controller.pause(String(projectId), String(agentId))
export const resumeJob = (projectId: string, agentId: string) => controller.resume(String(projectId), String(agentId))
// The orchestrator's own (thread_pause, thread_resume; ORCH-36; threadRepair.ts checks who paused it and the owner's words
// first). Never reachable from the window's IPC, which passes only the project and thread.
export const pauseJobByOrchestrator = (projectId: string, agentId: string, reason: string) => controller.pause(String(projectId), String(agentId), { by: 'orchestrator', reason })
export const resumeJobByOrchestrator = (projectId: string, agentId: string, note: string) => controller.resume(String(projectId), String(agentId), { by: 'orchestrator', note })
export const dropJobPause = (projectId: string, agentId: string): boolean => controller.drop(String(projectId), String(agentId))
// Moving a job to the owner's other PC (jobHandoff.ts, docs/job-handoff.md): each helper stops at the end of its step
// (`to`: the other PC's name, in its words); carried on here only when the move doesn't happen.
export const pauseJobForHandoff = (projectId: string, agentId: string, to: string) => controller.pause(projectId, agentId, { by: 'handoff', reason: to })
export const resumeJobAfterHandoff = (projectId: string, agentId: string, note: string) => controller.resume(projectId, agentId, { by: 'handoff', note })
