// Pause and Resume for one job (one worker thread), while the orchestrator and
// every other job carry on (src/shared/stopWork.ts JobPauseView). The same safe
// pause as the project's Pause (workPauseCore.ts), narrowed to one worker:
//
//   Pause    the tool gate refuses only that worker's next steps (toolGate.ts
//            JOB_PAUSE_DENY_REASON tells it to end its turn and wait), and a
//            permission question it's waiting on is declined the same way. It
//            ends its turn by itself: Evani.App never stops it (Claude Code would
//            mark it "stopped by the user" and refuse to resume it:
//            pausedWorkersCore.ts), and never interrupts the orchestrator's
//            turn. The orchestrator is told in plain words that the user paused
//            it: don't relaunch it, don't message it or wait for it, it hasn't
//            failed. While paused, its SendMessage to the job is refused too.
//            If the job finishes its task before it reaches a step, it simply
//            finished: the orchestrator is told, and nothing stays paused.
//   Resume   Evani.App checks the worker can be picked up with its context
//            (clearing its own stop marker if one is there; otherwise a fresh
//            worker carries on from where it got to), starts the orchestrator
//            if it isn't running, and asks it to SendMessage that worker: the
//            same worker carries on with everything it knew.
//   Stop     (stopWork.ts) lets go of the pause; the job ends for good.
//
// Saved (job-pauses.json), so a paused job stays paused across a restart until
// you press Resume. The project-wide pauses (yours, Restart & update, the usage
// pause) leave it out of their resume plans (pause.ts buildPlan jobPaused), so
// it is never carried on by them either.
//
// Plain logic with everything it touches passed in (tests/jobPause.test.mjs).

import type { JobPauseView } from '../shared/stopWork'
import { attrText as attr, carryOnBlock } from '../shared/handoffNote'

const POLL_MS = 500

// Who pauses or resumes (ORCH-36): unset is the owner's own Pause or Resume. `note`: how it was resumed, in the
// thread's words ("at the owner's request: '…'").
// 'handoff' (docs/job-handoff.md): stopped at the end of its step so the job can move to the owner's other PC; carried
// on by the handoff only when the move doesn't happen. Its orchestrator hears it in the handoff's own words.
export interface PauseBy {
  by?: 'orchestrator' | 'handoff'
  reason?: string
}
export interface ResumeBy {
  by?: 'orchestrator' | 'handoff'
  note?: string
}

export interface JobPauseRecord extends JobPauseView {
  cancel?: 'resume' | 'drop' // Resume or Stop pressed while it was still pausing
}

export interface JobPauseFile {
  version: 1
  jobs: JobPauseRecord[]
}

export interface JobInfo {
  task: string
  worker: string
}

export interface JobPauseDeps {
  projectName(projectId: string): string | undefined
  job(projectId: string, agentId: string): JobInfo | undefined // the thread, as Threads lists it
  live(projectId: string): string[] // workers Claude Code has running there right now
  inFlight(agentId: string): number // that worker's steps still running
  gate(projectId: string, agentId: string, on: boolean, by?: 'owner' | 'orchestrator' | 'handoff'): void // refuse (or allow) only its steps; `by`: who paused it (its words say so)
  refused(agentId: string): boolean // the gate refused it a step: it's pausing, not finishing
  releasePermissions?(projectId: string, agentId: string): void // its permission questions, declined for the pause
  markRun(projectId: string, agentId: string, paused: boolean, end?: boolean): void // Threads (activity.ts setRunPaused)
  // A pause of the whole project (yours, an update, the usage pause) holds it:
  // why, in plain words. Resume waits for that one first.
  blocked?(projectId: string): string | null
  connected(projectId: string): boolean // its orchestrator is running
  openChat(projectId: string): Promise<void>
  sendMessage(projectId: string, text: string, shown: string, agentId?: string): Promise<void> | void
  // Before the resume message: can it be picked up with its context? Returns a
  // continuation prompt for a fresh worker if it can't, else null.
  prepareResume?(projectId: string, job: { id: string; worker: string; task: string }): Promise<string | null> | string | null
  // A worker in a Claude session of its own (another account, workerAccount.ts): its steps go
  // through the same gate, but the orchestrator can't SendMessage it, and its orchestrator
  // closing doesn't cut it off. Resume carries on its own saved conversation (resumeOwn).
  ownSession?(projectId: string, agentId: string): boolean
  resumeOwn?(projectId: string, agentId: string, text: string): Promise<void>
  notice?(projectId: string, text: string, tone: 'info' | 'error'): void
  load(): JobPauseFile | null
  save(file: JobPauseFile): void
  emit(views: JobPauseView[]): void
  now(): number
  every(ms: number, fn: () => void): () => void
  log?(line: string): void
}

// ---- What the orchestrator is told ----

const named = (task: string) => `“${task.replace(/\s+/g, ' ').trim()}”`

export const JOB_PAUSED_LABEL = '[The user paused one job]'
export const JOB_RESUMED_LABEL = '[The user resumed a paused job]'
export const JOB_STOPPED_LABEL = '[The user stopped one job]'

export function jobPausedMessage(j: { agentId: string; task: string }): string {
  return (
    `${JOB_PAUSED_LABEL} The user paused the job ${named(j.task)} (${j.agentId}). Only that job is paused: nothing is cancelled and it has not failed. ` +
    'It ends its turn at a safe point and waits; its report will say "Paused by the user". ' +
    "Don't start it again or start a replacement, don't send it messages, don't wait for it and don't count it as failed or finished. " +
    'Carry on with anything else and end your turn as you normally would. Evani.App will tell you when the user resumes it.'
  )
}

// It finished its task before it reached a step it could be paused at.
export function jobFinishedMessage(j: { agentId: string; task: string }): string {
  return (
    `${JOB_PAUSED_LABEL} Never mind the pause for ${named(j.task)} (${j.agentId}): it finished its task before it could pause, ` +
    'so its report is its final result. Handle it as usual.'
  )
}

// Resume pressed before it had stopped: it carried straight on.
export function jobUnpausedMessage(j: { agentId: string; task: string }): string {
  return `${JOB_RESUMED_LABEL} The user resumed ${named(j.task)} (${j.agentId}) before it paused, so it carried on without stopping. Treat it as running as normal.`
}

// `continuation`: it can't be picked up with its context, so a fresh worker carries on.
export function jobResumeMessage(j: { agentId: string; task: string; worker: string }, continuation: string | null): string {
  if (!continuation) {
    return (
      `${JOB_RESUMED_LABEL} The user has resumed the job ${named(j.task)} (${j.agentId}) that they paused. ` +
      `Resume it now with SendMessage to ${j.agentId}, telling it to carry on where it left off, then handle its report as usual. Everything else carries on as before.`
    )
  }
  return (
    `${JOB_RESUMED_LABEL} The user has resumed the job ${named(j.task)} (${j.agentId}) that they paused. It can't be picked up with its context, ` +
    `so don't use SendMessage for it. Start a fresh worker with the Agent tool instead: subagent_type "${j.worker}", description "${attr(j.task)}", ` +
    'and the text inside the <continue> tags below, word for word, as its prompt. It carries on from the work already in the folder.\n' +
    carryOnBlock({ worker: j.worker, task: j.task, previousId: j.agentId }, continuation)
  )
}

// A worker in a session of its own is resumed by Evani.App itself (its saved conversation):
// what it is told, and what its orchestrator hears.
export function jobResumeOwnText(): string {
  return 'The user resumed this job, which they had paused. Carry on exactly where you left off, with everything you already know; do not repeat completed steps. Report as usual when the task is done.'
}

// Stage 5 S4 (jobs.resume on): prepareResume's answer when Evani.App picks the job back up itself, as the same job from its
// last checkpoint (src/main/pausedWorkers.ts): its orchestrator is only told, as for a job in a session of its own.
export const APP_RESUMES = '\u0000evani-app-resumes'

export function jobResumedOwnMessage(j: { agentId: string; task: string }): string {
  return (
    `${JOB_RESUMED_LABEL} The user resumed the job ${named(j.task)} (${j.agentId}) that they paused. It runs in a session of its own, ` +
    'so Evani.App carried it on itself: don\'t SendMessage it or start a replacement. Its report comes to you as usual.'
  )
}

export function jobStoppedMessage(j: { agentId: string; task: string }): string {
  return (
    `${JOB_STOPPED_LABEL} The user stopped the job ${named(j.task)} (${j.agentId}) for good. Treat its work as cancelled: ` +
    "don't resume it, start it again or start a replacement unless the user asks. Carry on with anything else."
  )
}

// ---- A job being moved to the owner's other PC (docs/job-handoff.md) ----

export const JOB_MOVING_LABEL = '[The owner is moving one job to his other PC]'
export function jobMovingMessage(j: { agentId: string; task: string }, to: string): string {
  return (
    `${JOB_MOVING_LABEL} The owner asked Evani.App to move the job ${named(j.task)} (${j.agentId}) to his other PC "${to}". It stops at the end of the step it is on and waits; nothing is cancelled and it has not failed. ` +
    "Don't start it again or start a replacement, don't send it messages, don't wait for it and don't count it as failed or finished. " +
    'Carry on with anything else and end your turn as you normally would. Evani.App will tell you whether it moved or carries on here.'
  )
}
export function jobNotMovedMessage(j: { agentId: string; task: string }, note: string): string {
  return `${JOB_MOVING_LABEL} The job ${named(j.task)} (${j.agentId}) was not moved (${note.replace(/[.\s]+$/, '')}). Evani.App carried it on here itself in its own saved conversation: don't SendMessage it or start a replacement. Its report comes to you as usual.`
}
export function jobNotMovedResumeMessage(j: { agentId: string; task: string; worker: string }, note: string, continuation: string | null): string {
  return `${JOB_MOVING_LABEL} The job ${named(j.task)} (${j.agentId}) was not moved (${note.replace(/[.\s]+$/, '')}), so it carries on here. ` + jobResumeTold(j, continuation)
}
export function jobResumeOwnTextHandoff(note?: string): string {
  return `The move of this job to the owner's other PC didn't happen${note ? ` (${note})` : ''}. Carry on exactly where you left off, with everything you already know; do not repeat completed steps. Report as usual when the task is done.`
}

// ---- The orchestrator's own pause and resume (thread_pause, thread_resume; ORCH-36) ----

export function jobPausedByOrchestratorNotice(task: string, reason?: string): string {
  return `Paused the job ${named(task)} (by the orchestrator${reason ? `: ${reason.replace(/[.\s]+$/, '')}` : ''}).`
}
// What its own worker is told when the orchestrator resumes it in its saved conversation.
export function jobResumeOwnTextBy(note?: string): string {
  return `The orchestrator resumed this job${note ? ` (${note})` : ''}. Carry on exactly where you left off, with everything you already know; do not repeat completed steps. Report as usual when the task is done.`
}
// What thread_resume's answer tells the orchestrator to do next (nothing is sent to it: it asked).
export function jobResumedOwnTold(j: { agentId: string; task: string }): string {
  return `Evani.App carried ${named(j.task)} (${j.agentId}) on itself in its own saved conversation: don't SendMessage it or start a replacement. Its report comes to you as usual.`
}
export function jobResumeTold(j: { agentId: string; task: string; worker: string }, continuation: string | null): string {
  if (!continuation) return `Now SendMessage ${j.agentId} telling it to carry on where it left off (its steps are allowed again), then handle its report as usual.`
  return (
    `It can't be picked up with its context, so don't use SendMessage for it. Start a fresh worker with the Agent tool instead: subagent_type "${j.worker}", description "${attr(j.task)}", ` +
    'and the text inside the <continue> tags below, word for word, as its prompt. It carries on from the work already in the folder.\n' +
    carryOnBlock({ worker: j.worker, task: j.task, previousId: j.agentId }, continuation)
  )
}

// What the chat shows for those messages (the orchestrator gets the full text).
export const jobShown = {
  paused: (task: string) => `Paused the job ${named(task)}.`,
  finished: (task: string) => `The job ${named(task)} finished before it could pause.`,
  unpaused: (task: string) => `Resumed the job ${named(task)}.`,
  resumed: (task: string) => `Resumed the job ${named(task)}.`,
  stopped: (task: string) => `Stopped the job ${named(task)}.`
}

// ---- The controller ----

export function createJobPause(d: JobPauseDeps) {
  const records = new Map<string, JobPauseRecord>(
    (d.load()?.jobs ?? []).filter((r) => r?.agentId && r.projectId).map((r) => [r.agentId, { ...r, cancel: undefined }])
  )
  const running = new Set<string>() // a pause under way in this session (agent ids)

  const view = (r: JobPauseRecord): JobPauseView => {
    const { cancel: _c, ...v } = r
    const name = d.projectName(r.projectId)
    return { ...v, ...(name ? { projectName: name } : {}) }
  }
  const views = () => [...records.values()].map(view)
  const persist = () => {
    try {
      d.save({ version: 1, jobs: [...records.values()].map(({ cancel: _c, ...r }) => r) })
    } catch (e) {
      d.log?.(`couldn't save the paused jobs: ${(e as Error).message}`)
    }
  }
  const changed = () => {
    persist()
    d.emit(views())
  }
  const own = (projectId: string, agentId: string) => !!d.ownSession?.(projectId, agentId) && !!d.resumeOwn
  // Running where Evani.App can pause it: in its orchestrator's session (while that runs), or in its own.
  const liveJob = (projectId: string, agentId: string) => (own(projectId, agentId) || d.connected(projectId)) && d.live(projectId).includes(agentId)
  const send = async (projectId: string, text: string, shown: string) => {
    try {
      if (!d.connected(projectId)) return // nothing is running there to tell
      await d.sendMessage(projectId, text, shown)
    } catch (e) {
      d.log?.(`couldn't tell the orchestrator: ${(e as Error).message}`)
    }
  }

  // ---- Started again: each paused job stays paused (cut off half-way: paused) ----
  for (const r of records.values()) {
    if (r.phase !== 'paused') {
      r.phase = 'paused'
      r.step = undefined
    }
    d.gate(r.projectId, r.agentId, true, r.by)
    d.markRun(r.projectId, r.agentId, true)
  }
  if (records.size) changed()

  // ---- Pause ----

  // Resolves once it's paused (or null if it finished its task first).
  // `o.by` 'orchestrator' (thread_pause, ORCH-36): its own pause, with its reason on the row; it isn't told about it (it asked).
  async function pause(projectId: string, agentId: string, o: PauseBy = {}): Promise<JobPauseView | null> {
    const existing = records.get(agentId)
    if (existing) return view(existing)
    const job = d.job(projectId, agentId)
    if (!job) throw new Error('That job isn’t in this project.')
    if (!liveJob(projectId, agentId)) throw new Error('That job isn’t running, so there’s nothing to pause.')
    const byOrchestrator = o.by === 'orchestrator'
    const byHandoff = o.by === 'handoff'
    const r: JobPauseRecord = { projectId, agentId, task: job.task, worker: job.worker, phase: 'pausing', step: 'Pausing at a safe point…', pausedAt: d.now(), ...(byOrchestrator || byHandoff ? { by: o.by, ...(o.reason ? { reason: o.reason } : {}) } : {}) }
    records.set(agentId, r)
    running.add(agentId)
    changed()
    try {
      d.gate(projectId, agentId, true, r.by)
      d.releasePermissions?.(projectId, agentId)
      if (byHandoff) await send(projectId, jobMovingMessage(r, o.reason ?? 'your other PC'), `Moving the job ${named(r.task)} to ${o.reason ?? 'your other PC'}: it stops at the end of its step.`)
      else if (!byOrchestrator) await send(projectId, jobPausedMessage(r), jobShown.paused(r.task))
      await safePoint(r)
    } finally {
      running.delete(agentId)
    }

    if (r.cancel === 'drop') return null // Stop pressed meanwhile: stopWork.ts has it
    const refused = d.refused(agentId)
    // Its orchestrator closed meanwhile: that cut it off, it didn't finish (it's paused).
    // (A worker in a session of its own isn't cut off by that.)
    const closed = !own(projectId, agentId) && !d.connected(projectId)
    if (!refused && !closed && !d.live(projectId).includes(agentId)) {
      // It finished its task before reaching a step: nothing to pause.
      records.delete(agentId)
      d.gate(projectId, agentId, false)
      d.markRun(projectId, agentId, false, true)
      changed()
      if (!byOrchestrator && !byHandoff) await send(projectId, jobFinishedMessage(r), jobShown.finished(r.task))
      if (!byHandoff) d.notice?.(projectId, `${jobShown.finished(r.task)} Nothing is paused.`, 'info')
      return null
    }
    if (r.cancel === 'resume') {
      if (!refused && !closed) {
        // Never refused a step: it carried straight on.
        records.delete(agentId)
        d.gate(projectId, agentId, false)
        changed()
        if (!byOrchestrator && !byHandoff) await send(projectId, jobUnpausedMessage(r), jobShown.unpaused(r.task))
        return { ...view(r), phase: 'resuming' }
      }
      r.cancel = undefined
      r.phase = 'paused'
      return carryOn(r)
    }
    r.phase = 'paused'
    r.step = undefined
    d.markRun(projectId, agentId, true)
    changed()
    if (!byHandoff) d.notice?.(projectId, byOrchestrator ? `${jobPausedByOrchestratorNotice(r.task, r.reason)} Nothing is lost: Resume carries on where it left off.` : `Paused the job ${named(r.task)}. Nothing is lost: press Resume to carry on where it left off.`, 'info')
    return view(r)
  }

  // Its next step was refused and it has ended its turn, with no step of its
  // own still running (or its orchestrator closed, which ends it too).
  function safePoint(r: JobPauseRecord): Promise<void> {
    return new Promise((resolve) => {
      let stop: (() => void) | null = null
      const check = () => {
        const live = liveJob(r.projectId, r.agentId)
        const steps = live ? d.inFlight(r.agentId) : 0
        // Resume pressed before it was refused a step: it just carries on.
        const carriesOn = r.cancel === 'resume' && !d.refused(r.agentId)
        if (r.cancel === 'drop' || carriesOn || (!live && !steps)) {
          stop?.()
          stop = null
          resolve()
          return
        }
        const step = steps ? 'Letting it finish the step it’s on…' : 'Waiting for it to stop at a safe point…'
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

  // `o.by` 'orchestrator' (thread_resume, ORCH-36; Evani.App checked who paused it and, for the owner's pause, his words
  // first): nothing is sent to the orchestrator (it asked); the result's `told` says what it does next.
  async function resume(projectId: string, agentId: string, o: ResumeBy = {}): Promise<JobPauseView & { told?: string }> {
    const r = records.get(agentId)
    if (!r || r.projectId !== projectId) throw new Error('That job isn’t paused.')
    if (running.has(agentId)) {
      // Still pausing: let it carry on (or pick it up once it has stopped).
      r.cancel = 'resume'
      if (!d.refused(agentId)) d.gate(projectId, agentId, false)
      return view(r)
    }
    if (r.phase === 'resuming') return view(r)
    const why = d.blocked?.(projectId)
    if (why) throw new Error(why)
    return carryOn(r, o)
  }

  async function carryOn(r: JobPauseRecord, o: ResumeBy = {}): Promise<JobPauseView & { told?: string }> {
    const byOrchestrator = o.by === 'orchestrator'
    const byHandoff = o.by === 'handoff'
    const resumedLine = byHandoff ? `The job ${named(r.task)} carries on here: ${o.note ?? 'it wasn’t moved'}.` : byOrchestrator ? `Resumed the job ${named(r.task)} (${o.note ?? 'by the orchestrator'}): it carries on where it left off.` : `Resumed the job ${named(r.task)}: it carries on where it left off.`
    let told: string | undefined
    r.phase = 'resuming'
    r.step = undefined
    changed()
    try {
      d.gate(r.projectId, r.agentId, false) // SendMessage to it is allowed again
      if (own(r.projectId, r.agentId)) {
        // Its own session: Evani.App carries on its saved conversation; the orchestrator only hears it.
        await d.resumeOwn!(r.projectId, r.agentId, byHandoff ? jobResumeOwnTextHandoff(o.note) : byOrchestrator ? jobResumeOwnTextBy(o.note) : jobResumeOwnText())
        if (byHandoff) await send(r.projectId, jobNotMovedMessage(r, o.note ?? 'it wasn’t moved'), resumedLine)
        else if (byOrchestrator) told = jobResumedOwnTold(r)
        else await send(r.projectId, jobResumedOwnMessage(r), jobShown.resumed(r.task))
        records.delete(r.agentId)
        d.markRun(r.projectId, r.agentId, false)
        changed()
        d.notice?.(r.projectId, resumedLine, 'info')
        return { ...view(r), phase: 'resuming', ...(told ? { told } : {}) }
      }
      const continuation = (await d.prepareResume?.(r.projectId, { id: r.agentId, worker: r.worker, task: r.task })) ?? null
      if (byHandoff) {
        if (!d.connected(r.projectId)) await d.openChat(r.projectId)
        await d.sendMessage(r.projectId, continuation === APP_RESUMES ? jobNotMovedMessage(r, o.note ?? 'it wasn’t moved') : jobNotMovedResumeMessage(r, o.note ?? 'it wasn’t moved', continuation), resumedLine, r.agentId)
      } else if (byOrchestrator) told = continuation === APP_RESUMES ? jobResumedOwnTold(r) : jobResumeTold(r, continuation)
      else {
        if (!d.connected(r.projectId)) await d.openChat(r.projectId)
        await d.sendMessage(r.projectId, continuation === APP_RESUMES ? jobResumedOwnMessage(r) : jobResumeMessage(r, continuation), jobShown.resumed(r.task), r.agentId)
      }
    } catch (e) {
      d.log?.(`couldn't resume ${r.agentId}: ${(e as Error).message}`)
      r.phase = 'paused'
      d.gate(r.projectId, r.agentId, true, r.by)
      changed()
      throw new Error(`Couldn’t resume it: ${(e as Error).message}`)
    }
    records.delete(r.agentId)
    d.markRun(r.projectId, r.agentId, false)
    changed()
    d.notice?.(r.projectId, resumedLine, 'info')
    return { ...view(r), phase: 'resuming', ...(told ? { told } : {}) }
  }

  // Stop (stopWork.ts): the pause ends; the job is stopped for good. Returns
  // whether it was paused (or pausing).
  function drop(projectId: string, agentId: string): boolean {
    const r = records.get(agentId)
    if (!r || r.projectId !== projectId) return false
    if (running.has(agentId)) r.cancel = 'drop'
    records.delete(agentId)
    d.gate(projectId, agentId, false)
    changed()
    return true
  }

  return {
    pause,
    resume,
    drop,
    views,
    get: (agentId: string) => (records.has(agentId) ? view(records.get(agentId)!) : null),
    isPaused: (agentId: string) => records.has(agentId),
    // A project's paused jobs (agent ids).
    pausedIn: (projectId: string) => [...records.values()].filter((r) => r.projectId === projectId).map((r) => r.agentId)
  }
}

export type JobPauseController = ReturnType<typeof createJobPause>
