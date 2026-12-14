// Pause and Resume for one project's work (src/shared/stopWork.ts): the chat's
// Pause, the Threads tab's, Burn mode's and EVANI AI's. The same safe pause as
// Restart & update and the usage pause (pause.ts, usagePause.ts), for one
// project, until you press Resume:
//
//   Pause    its queue holds what you send, the tool gate refuses every new
//            step (with a message saying you paused it), questions and
//            permission prompts waiting on you are released, and once no step
//            is running and each thread has ended its turn by itself (never
//            stopped by Evani.App, so Claude Code doesn't mark it "stopped by
//            the user": pausedWorkersCore.ts) the rest of the turn is stopped
//            and the orchestrator closes. Nothing runs while it's paused.
//   Resume   the orchestrator starts again in the same conversation and is
//            told which threads were paused; it resumes each one with
//            SendMessage, context intact (a thread that can't be resumed gets
//            a fresh one carrying on from its brief: pausedWorkers.ts). Held
//            messages follow.
//   Stop     while paused: the pause just ends, nothing carries on (drop).
//
// Saved (work-pause.json), so a restart in the meantime keeps it paused, with
// its messages held, until you press Resume.
//
// Plain logic with everything it touches passed in (tests/workPause.test.mjs).

import type { ProjectActivity, ResumePlan, WorkSummary } from '../shared/types'
import type { WorkPauseView } from '../shared/stopWork'
import { buildPlan, messageFor, onlyLiveAgents, prepareWorkers, resumeNotice, summarizeWork, withoutStopped, type ChatInfo, type PauseDeps, type ProjectInfo } from './pause'

export const STEP_TIMEOUT_MS = 60_000 // steps still running after this are stopped anyway (never a thread)
const POLL_MS = 500

export interface WorkPauseRecord extends WorkPauseView {
  summary?: WorkSummary // what was running when it began
  connected?: boolean // its orchestrator was running
  plan?: ResumePlan // what to pick up again (saved once everything has stopped)
  cancel?: 'resume' | 'drop' // Resume or Stop pressed while it was still pausing
}

export interface WorkPauseFile {
  version: 1
  pauses: WorkPauseRecord[]
}

export interface WorkPauseDeps {
  project(projectId: string): ProjectInfo | undefined
  // Another pause already covers it (an update, the usage pause): why, or null.
  blocked?(projectId: string): string | null
  chats(): ChatInfo[]
  activities(): Record<string, ProjectActivity | undefined>
  held(): Record<string, number | undefined>
  hold(projectId: string, on: boolean): void // the queue holds what you send (your own messages only while it settles)
  // It is (or is no longer) still stopping this project's work at its safe point: your own messages wait
  // meanwhile (they'd steer the turn being stopped), then go (queue.ts setSettling).
  settling?(projectId: string, on: boolean): void
  gate(projectId: string, on: boolean): void // the tool gate refuses new steps
  inFlight(projectId: string): number // steps still running there
  liveAgents(projectId: string): string[] // threads Claude Code still has running
  // Jobs you paused on their own (jobPause.ts): they stay paused when the project resumes.
  jobPaused?(agentId: string): boolean
  // Helpers stopped on purpose (a Stop holds, stopHold.ts): never carried on by Resume.
  stopped?(projectId: string, agentId: string): boolean
  releaseWaits?(projectId: string): void
  releasePermissions?(projectId: string): void
  // Stop what's left of the turn, never a thread (pausedWorkersCore.ts stopPlan).
  interrupt(projectId: string): Promise<void>
  prepareResume?: PauseDeps['prepareResume']
  stopChat(projectId: string): void
  openChat(projectId: string): Promise<void>
  sendMessage(projectId: string, text: string): Promise<void> | void
  notice?(projectId: string, text: string, tone: 'info' | 'error'): void
  load(): WorkPauseFile | null
  save(file: WorkPauseFile): void
  emit(views: WorkPauseView[]): void
  now(): number
  every(ms: number, fn: () => void): () => void
  log?(line: string): void
  stepTimeoutMs?: number
}

export function createWorkPause(d: WorkPauseDeps) {
  const records = new Map<string, WorkPauseRecord>((d.load()?.pauses ?? []).filter((r) => r?.projectId).map((r) => [r.projectId, r]))
  const running = new Set<string>() // a pause or resume under way in this session

  const view = (r: WorkPauseRecord): WorkPauseView => {
    const { summary: _s, connected: _c, plan: _p, cancel: _x, ...v } = r
    const name = d.project(r.projectId)?.name
    // The paused threads' titles, so Resume can say what it carries on (the plan's once paused, else what was running).
    const agents = r.plan?.projects.find((p) => p.projectId === r.projectId)?.interrupted ?? r.summary?.projects.find((p) => p.projectId === r.projectId)?.agents ?? []
    const tasks = agents.map((a) => a.task).filter((t): t is string => typeof t === 'string' && !!t.trim())
    return { ...v, ...(name ? { projectName: name } : {}), ...(tasks.length ? { tasks } : {}) }
  }
  const views = () => [...records.values()].map(view)
  const persist = () => {
    try {
      d.save({ version: 1, pauses: [...records.values()] })
    } catch (e) {
      d.log?.(`couldn't save the pause: ${(e as Error).message}`)
    }
  }
  const changed = () => {
    persist()
    d.emit(views())
  }

  // ---- Started again while paused: it stays paused, its messages held ----
  for (const r of records.values()) {
    if (r.phase !== 'paused') {
      // Cut off half-way: paused, from what was running then.
      r.phase = 'paused'
      r.step = undefined
      r.plan ??= planFor(r)
    }
    d.hold(r.projectId, true)
  }
  if (records.size) changed()

  function planFor(r: WorkPauseRecord, finished: string[] = []): ResumePlan {
    const project = d.project(r.projectId)
    const summary = r.summary ?? { projects: [], busyOrchestrators: 0, workingAgents: 0, heldMessages: 0 }
    const busy = summary.projects.some((p) => p.projectId === r.projectId && p.orchestratorBusy)
    return buildPlan({
      now: d.now(),
      mode: 'now',
      resumeWork: true,
      projects: project ? [project] : [],
      // Started again on Resume if it was running (or has messages held: the queue sends them then).
      chats: r.connected ? [{ projectId: r.projectId, connected: true, busy }] : [],
      summary,
      held: {},
      source: 'user',
      finished,
      jobPaused: d.jobPaused,
      stopped: d.stopped
    })
  }

  // ---- Pause ----

  async function pause(projectId: string): Promise<WorkPauseView> {
    const existing = records.get(projectId)
    if (existing) return view(existing)
    const project = d.project(projectId)
    if (!project) throw new Error('That project isn’t in Evani.App any more.')
    const why = d.blocked?.(projectId)
    if (why) throw new Error(why)
    running.add(projectId)
    const chat = d.chats().find((c) => c.projectId === projectId)
    const counted = summarizeWork([project], d.chats(), d.activities(), d.held())
    const summary = onlyLiveAgents(
      counted,
      d.liveAgents(projectId).map((agentId) => ({ projectId, agentId }))
    )
    const mine = summary.projects.find((p) => p.projectId === projectId)
    const r: WorkPauseRecord = {
      projectId,
      phase: 'pausing',
      step: 'Pausing at a safe point…',
      pausedAt: d.now(),
      workers: mine?.agents.length ?? 0,
      turn: !!mine?.orchestratorBusy,
      summary,
      connected: !!chat?.connected
    }
    records.set(projectId, r)
    changed()
    const before = new Set(mine?.agents.map((a) => a.id) ?? [])
    try {
      d.settling?.(projectId, true)
      d.hold(projectId, true)
      d.releaseWaits?.(projectId)
      d.gate(projectId, true)
      d.releasePermissions?.(projectId)
      await safePoint(r)
      r.step = 'Stopping…'
      d.emit(views())
      await d.interrupt(projectId)
      // Threads that finished their task by themselves meanwhile weren't paused.
      const live = new Set(d.liveAgents(projectId))
      const doneMeanwhile = [...before].filter((id) => !live.has(id) && !wasRefused(id))
      r.plan = planFor(r, doneMeanwhile)
      if (r.connected) d.stopChat(projectId)
    } finally {
      d.gate(projectId, false)
      r.phase = 'paused'
      r.step = undefined
      running.delete(projectId)
      changed()
      d.settling?.(projectId, false) // settled: your own messages go now (and any you sent meanwhile)
    }
    if (r.cancel === 'resume') return resume(projectId)
    if (r.cancel === 'drop') {
      drop(projectId)
      return { ...view(r), phase: 'paused' }
    }
    const p = r.plan?.projects.find((x) => x.projectId === projectId)
    r.workers = p?.interrupted.length ?? 0
    r.turn = !!p?.orchestratorWasBusy
    changed()
    d.notice?.(projectId, 'Paused. Nothing is lost: press Resume to carry on where it left off.', 'info')
    return view(r)
  }

  // Set by the wiring: threads the gate refused a step (they were paused, not finished).
  let refused: (agentId: string) => boolean = () => true
  const wasRefused = (agentId: string) => refused(agentId)

  function safePoint(r: WorkPauseRecord): Promise<void> {
    const started = d.now()
    const timeout = d.stepTimeoutMs ?? STEP_TIMEOUT_MS
    return new Promise((resolve) => {
      let stop: (() => void) | null = null
      const check = () => {
        const steps = d.inFlight(r.projectId)
        const threads = d.liveAgents(r.projectId).length
        if (r.cancel || ((!steps && !threads) || d.now() - started >= timeout)) {
          stop?.()
          stop = null
          resolve()
          return
        }
        const step =
          threads && !steps
            ? `Waiting for ${threads} thread${threads === 1 ? '' : 's'} to stop at a safe point…`
            : `Letting ${steps} step${steps === 1 ? '' : 's'} finish…`
        if (step !== r.step) {
          r.step = step
          d.emit(views())
        }
      }
      stop = d.every(POLL_MS, check)
      check()
    })
  }

  // ---- Resume ----

  async function resume(projectId: string): Promise<WorkPauseView> {
    const r = records.get(projectId)
    if (!r) throw new Error('This project isn’t paused.')
    if (running.has(projectId)) {
      // Still pausing: finish quickly, then carry on.
      r.cancel = 'resume'
      return view(r)
    }
    if (r.phase === 'resuming') return view(r)
    running.add(projectId)
    r.phase = 'resuming'
    r.cancel = undefined
    changed()
    // The plan stays saved until it has been carried out (the review's C-R26): a failure keeps the project paused with
    // its plan, so Resume can try again, instead of losing what was paused.
    let failed = false
    try {
      const plan = r.plan ?? planFor(r)
      r.plan ??= plan
      const listed = plan.projects.find((p) => p.projectId === projectId)
      if (listed) {
        const p = await prepareWorkers(d, plan, listed)
        await d.openChat(projectId)
        // Stop pressed while it was resuming: the pause ends and nothing carries on. A helper stopped meanwhile is
        // left out (a Stop holds, stopHold.ts).
        if (r.cancel !== 'drop') {
          const now = withoutStopped(d, p)
          const message = messageFor(plan, now)
          if (message) await d.sendMessage(projectId, message)
          const note = resumeNotice(plan, now)
          d.notice?.(projectId, note.text, note.tone)
        }
      }
    } catch (e) {
      failed = r.cancel !== 'drop'
      d.log?.(`couldn't resume ${projectId}: ${(e as Error).message}`)
      d.notice?.(
        projectId,
        failed ? `Couldn’t carry on by itself: ${(e as Error).message}. It stays paused: press Resume to try again.` : `Couldn’t carry on by itself: ${(e as Error).message}`,
        'error'
      )
    } finally {
      running.delete(projectId)
      r.cancel = undefined
      if (failed) {
        r.phase = 'paused'
        r.step = undefined
      } else {
        records.delete(projectId)
        d.hold(projectId, false) // held messages go once its orchestrator is ready
      }
      changed()
    }
    return { ...view(r), phase: failed ? 'paused' : 'resuming' }
  }

  // Stop while paused: the pause ends and nothing carries on. Returns the
  // threads it had paused (they're the stopped work).
  function drop(projectId: string): string[] {
    const r = records.get(projectId)
    if (!r) return []
    if (running.has(projectId)) {
      r.cancel = 'drop'
      return r.summary?.projects.find((p) => p.projectId === projectId)?.agents.map((a) => a.id) ?? []
    }
    const ids = (r.plan?.projects.find((p) => p.projectId === projectId)?.interrupted ?? r.summary?.projects.find((p) => p.projectId === projectId)?.agents ?? []).map((a) => a.id)
    records.delete(projectId)
    d.hold(projectId, false)
    changed()
    return ids
  }

  function pausedWhy(projectId: string): string | null {
    return records.has(projectId) ? 'You paused this project’s work; it carries on when you press Resume.' : null
  }

  return {
    pause,
    resume,
    drop,
    pausedWhy,
    views,
    get: (projectId: string) => (records.has(projectId) ? view(records.get(projectId)!) : null),
    isPausing: (projectId: string) => running.has(projectId) && records.get(projectId)?.phase === 'pausing',
    setRefused(fn: (agentId: string) => boolean) {
      refused = fn
    }
  }
}

export type WorkPauseController = ReturnType<typeof createWorkPause>
