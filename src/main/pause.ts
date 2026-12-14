// Pausing work for Restart & update, and picking it up again afterwards.
//
//   The fast pause (mode 'now': Restart & update, Pause all and quit)
//                     Every project in parallel. At once: the queue holds
//                     what you send, the tool gate refuses new steps (and the
//                     pause gate, pauseGateCore.ts, every new start and every
//                     side session's next step), ask_user waits are released,
//                     and a checkpoint (the resume plan) is written BEFORE
//                     anything stops. Then each project's Claude Code session
//                     (its orchestrator and its workers) is closed at its
//                     nearest safe point: no step of its running, its
//                     orchestrator's turn over and none of its workers still
//                     replying (atRest), so no reply is cut off and no tokens
//                     are lost. Every agent's next step is refused, so that
//                     comes at its next tool call, even halfway through a job.
//                     Side sessions working (a reviewer's turn, a helper run,
//                     a web chat's turn: sideBusy) are waited for the same way.
//                     A project not at its safe point after CUT_MS (20 s) is
//                     cut off cleanly (src/shared/pauseSteps.ts): its session
//                     closes, and the step it was on is named, to be run again
//                     after the restart. A heavy step (a test run, a build: the
//                     computer queue's rules) doesn't wait even that: its
//                     process tree is stopped (stopStep) and its project cut
//                     at once. Only short critical steps are waited for: a git
//                     step that changes the repo and a file being written (up
//                     to CRITICAL_MS, 2 minutes), and an outward one (a
//                     publish, an upload, a push), which is never cut off
//                     half-way by the pause, up to the backstop. Stop now
//                     (stopNow) cuts one project without its 20 s (still
//                     after its git step or file write; never an outward one).
//                     The window lists who it still waits for and why
//                     (waitingFor). The backstop: GRACE_MS (10 minutes) or
//                     your Force. Closing
//                     never counts as you stopping a worker, and Claude Code
//                     has already saved every finished step in its transcript,
//                     so nothing has to be written by the model: no handoff
//                     notes, no compaction, no extra turns. The checkpoint is
//                     rewritten as each session ends (clean, cut, or forced: a
//                     session not closed by HARD_MS is left to end with
//                     Evani.App, whose process job ends it). By LIMIT_MS the
//                     plan is final and the update starts, whatever happens.
//                     EVANI AI's conversation is closed alongside (closeTess).
//                     Permission questions are never answered: their step is
//                     cut off and asks again after the restart. After the
//                     restart each orchestrator resumes its own conversation
//                     and resumes each worker with a short SendMessage; a
//                     step that was cut off is named, to be checked and run
//                     again (Claude Code gives a cut-off orchestrator step an
//                     "interrupted" result, and drops a worker's, so the
//                     worker carries on from its last finished step).
//                     scripts/pause-resume-check.mjs --only=hard checks this
//                     against the real Claude Code.
//   Wait until finished (mode 'idle')
//                     The queue holds new messages while turns and agents
//                     finish by themselves, and nothing new starts: the tool
//                     gate (toolGate.ts setWaiting) refuses starting an agent
//                     (Agent, run_worker_on_account), reviving a finished one
//                     (SendMessage) and any new turn (a worker's report, a
//                     QQloop round); the pause gate refuses new sessions of
//                     every kind but helpers. What it refused is in the plan
//                     (withWaitRefusals), so it carries on after the restart.
//                     Once nothing is running, the update starts. The
//                     backstop: still running after WAIT_LIMIT_MS (10
//                     minutes), it switches to the fast pause, as Force does
//                     (and Restart now). Cancel lifts the hold and tells
//                     what it refused to carry on.
//
// Either way a resume plan is saved before the updater starts: which
// orchestrators to start again (continuing their conversations), whether each
// was mid-turn, and the workers that were paused (not the ones that finished
// by themselves meanwhile). The next healthy start (the new version, or the
// previous one after a rollback) carries it out once: it starts those
// orchestrators, checks each paused worker can be resumed (prepareResume:
// pausedWorkers.ts; one that can't gets a fresh worker that carries on from
// where it got to), sends each one whose work was paused a clearly labelled
// "[Resumed after the update]" message (if you left "Carry on with paused
// work" ticked), and shows a note in each chat. Only then is the
// queue's hold lifted, so held messages follow (by RESUME_HOLD_MS at the latest,
// and also when carrying it out fails). The updater can add a custom
// message (its bootstrap --resume-plan) and the update's outcome (a rollback
// names the error report).
//
// Handoff notes and compactions (src/shared/shrink.ts, shrinkRun.ts) are only
// made by the usage pause now (usagePause.ts, which shares buildPlan and the
// resume message). Plans written before the fast pause (no `stopped`), or by
// an older build's model-paced pause, can still carry handoff notes: the
// resume message starts a fresh worker from each, so they still load.
//
// Your own messages are your choice: no pause holds them (queue.ts byYou). While
// it waits, pauses or is on hold, a message you send goes at once and starts (or
// steers) its orchestrator's turn; yourMessage() makes the pause cope with it:
//   waiting           that turn is running work like any other: the update waits for it
//   pausing, stuck    the project's session counts as running again: it is closed at
//                     its turn's safe point like the rest (the same GRACE/LIMIT backstop)
//   updating, held    the plan (or the held plan) is rewritten
// and in each the plan marks the project (yourMessage), so after the restart its
// orchestrator is told to answer and carry out your message, whose steps the
// closed gate refused (even with "Carry on with paused work" off). Only the restart
// itself (updating) and the launch hold queue your messages; they go once it's back.
//
// "Pause all and quit" (purpose 'shutdown') is the same pause, minus the
// updater: the plan is saved with source 'shutdown', then Evani.App really
// quits. The next normal start carries it out the same way, labelled
// "[Resumed after Evani.App was closed]". If Evani.App quits some other way
// mid-pause (Windows shutting down), saveOnExit() saves what's known.
//
// This file is plain logic with everything it touches passed in, so it runs
// in Node tests without Electron (tests/pause.test.mjs, tests/fastPause.test.mjs).
// pauseControl.ts wires it to the real chats, Threads, queue, tool gate and
// updater. Its only runtime imports are src/shared/shrink.ts, handoffNote.ts, restartDialog.ts (the texts) and pauseSteps.ts.

import { freshWorkerBrief, summaryText, type ShrinkProgress, type ShrinkSummary } from '../shared/shrink'
import { CRITICAL_MS, CUT_MS, MAIN_CHAT, cutStepAdvice, waitEta, waitName, type PauseWaitRow, type WaitWhy } from '../shared/pauseSteps'
import { attrText as attr, carryOnBlock } from '../shared/handoffNote'
import { appResumedLine, appResumedNotice } from '../shared/jobResume'
import { PAUSE_GRACE_MINUTES } from '../shared/restartDialog'
import type {
  InFlightStep,
  PauseMode,
  PausePurpose,
  PauseState,
  ProjectActivity,
  ResumePlan,
  ResumePlanProject,
  ResumeStart,
  UpdateHold,
  WorkSummary
} from '../shared/types'

// The fast pause: one limit for the whole pause, all projects in parallel. Sessions close at
// their safe point (a turn's end, a step's end) long before these: they're only a backstop.
export const GRACE_MS = PAUSE_GRACE_MINUTES * 60_000 // a step (or a turn) still running by then is cut off (the card says so: restartPausingNote)
export const HARD_MS = GRACE_MS + 4_000 // a session not closed by then is left to end with Evani.App
export const LIMIT_MS = GRACE_MS + 7_000 // the plan is final and the update starts by then, whatever happens
const FAST_POLL_MS = 200
// "Wait until finished": work still running by then is paused safely (the fast pause) instead.
export const WAIT_LIMIT_MS = 10 * 60_000
// After a restart the queue holds what you send until the plan has been carried out (the resume
// messages go first). That is lifted by then even if carrying it out hasn't finished (a chat that
// never opens, a message that never goes): the rest carries on behind it, and nothing you send
// stays held once Evani.App is back.
export const RESUME_HOLD_MS = 2 * 60_000

export interface ProjectInfo {
  id: string
  name: string
  sessionId?: string
}

export interface ChatInfo {
  projectId: string
  connected: boolean // the orchestrator is running
  busy: boolean // mid-turn (including turns a worker's report started)
  lastActiveAt?: number // when it was last in use (only the most recent idle ones open again after a restart)
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// ---- What's running ----

export function summarizeWork(
  projects: ProjectInfo[],
  chats: ChatInfo[],
  activities: Record<string, ProjectActivity | undefined>,
  held: Record<string, number | undefined> // messages the queue is holding, by project
): WorkSummary {
  const all = projects.map((p) => {
    const chat = chats.find((c) => c.projectId === p.id)
    // Agents run inside their orchestrator's process: if that isn't running,
    // a thread still marked "working" is left over, not real work.
    const agents = chat?.connected
      ? (activities[p.id]?.runs ?? []).filter((r) => !r.endedAt).map((r) => ({ id: r.id, worker: r.worker, task: r.task }))
      : []
    return { projectId: p.id, name: p.name, orchestratorBusy: !!chat?.busy, agents, held: held[p.id] ?? 0 }
  })
  const projectsWithWork = all.filter((p) => p.orchestratorBusy || p.agents.length || p.held)
  return {
    projects: projectsWithWork,
    busyOrchestrators: projectsWithWork.filter((p) => p.orchestratorBusy).length,
    workingAgents: projectsWithWork.reduce((n, p) => n + p.agents.length, 0),
    heldMessages: projectsWithWork.reduce((n, p) => n + p.held, 0)
  }
}

export const isIdle = (s: WorkSummary) => s.busyOrchestrators === 0 && s.workingAgents === 0

// Only the workers Claude Code really has running: Threads can still show a
// worker as working after it was stopped (stopping one sends no SubagentStop).
export function onlyLiveAgents(s: WorkSummary, live: { projectId: string; agentId: string }[]): WorkSummary {
  const ids = new Set(live.map((a) => `${a.projectId}\n${a.agentId}`))
  const projects = s.projects
    .map((p) => ({ ...p, agents: p.agents.filter((a) => ids.has(`${p.projectId}\n${a.id}`)) }))
    .filter((p) => p.orchestratorBusy || p.agents.length || p.held)
  return {
    projects,
    busyOrchestrators: projects.filter((p) => p.orchestratorBusy).length,
    workingAgents: projects.reduce((n, p) => n + p.agents.length, 0),
    heldMessages: projects.reduce((n, p) => n + p.held, 0)
  }
}

// ---- The plan ----

// What shrinking long sessions produced (see ShrinkHandle).
export interface Shrunk {
  notes: Record<string, string> // handoff notes, by worker agent id
  compacted: Record<string, { pre: number; post?: number }> // by project id
  summary?: ShrinkSummary
}

export function buildPlan(o: {
  now: number
  mode: PauseMode
  resumeWork: boolean
  projects: ProjectInfo[]
  chats: ChatInfo[]
  summary: WorkSummary // taken when the pause began, before anything was stopped
  held: Record<string, number | undefined>
  source?: PausePurpose // default 'update'
  shrunk?: Shrunk | null
  // Workers that finished their task by themselves during the pause (their
  // result reached the orchestrator): nothing of theirs was paused.
  finished?: Iterable<string>
  // Jobs you paused on their own (jobPause.ts): they stay paused until you
  // resume them, so this plan never carries them on.
  jobPaused?: (agentId: string) => boolean
  // Helpers stopped on purpose (a Stop holds, stopHold.ts; the Bible's JOBS rule): never part of a resume plan.
  stopped?: (projectId: string, agentId: string) => boolean
}): ResumePlan {
  const finished = new Set(o.finished ?? [])
  const jobPaused = o.jobPaused ?? (() => false)
  const stopped = o.stopped ?? (() => false)
  // Orchestrators that were running, and projects with held messages (their
  // orchestrator must run for the queue to send them).
  const ids = new Set<string>()
  for (const c of o.chats) if (c.connected) ids.add(c.projectId)
  for (const [id, n] of Object.entries(o.held)) if (n) ids.add(id)
  // When each was last in use: after the restart only the chats with work and the KEEP_WARM_IDLE idle ones used most
  // recently start a session at once (update.ts reopenChats, chatIdleCore.ts; SAFE-20); the others open without one.
  const lastActive = new Map(o.chats.map((c) => [c.projectId, c.lastActiveAt] as const))
  const projects: ResumePlanProject[] = []
  for (const id of ids) {
    const project = o.projects.find((p) => p.id === id)
    if (!project) continue
    const work = o.summary.projects.find((p) => p.projectId === id)
    const interrupted = o.mode === 'now'
    const notes = o.shrunk?.notes ?? {}
    const compacted = o.shrunk?.compacted[id]
    projects.push({
      projectId: id,
      sessionId: project.sessionId,
      orchestratorWasBusy: interrupted && !!work?.orchestratorBusy,
      interrupted: interrupted
        ? (work?.agents ?? []).filter((a) => !finished.has(a.id) && !jobPaused(a.id) && !stopped(id, a.id)).map((a) => (notes[a.id] ? { ...a, note: notes[a.id] } : a))
        : [],
      ...(compacted ? { compacted } : {}),
      ...(lastActive.get(id) ? { lastActiveAt: lastActive.get(id) } : {})
    })
  }
  return {
    version: 2,
    createdAt: o.now,
    mode: o.mode,
    resumeWork: o.resumeWork,
    source: o.source ?? 'update',
    projects,
    ...(o.shrunk?.summary ? { shrink: o.shrunk.summary } : {})
  }
}

export const RESUMED_LABEL = '[Resumed after the update]'
const CANCELLED_LABEL = '[Update cancelled]'
// "Pause all and quit" (source 'shutdown').
export const RESUMED_AFTER_QUIT_LABEL = '[Resumed after Evani.App was closed]'
const QUIT_CANCELLED_LABEL = '[Quit cancelled]'
// The usage pause (usagePause.ts), once the plan limit has reset or you resumed it.
export const RESUMED_AFTER_USAGE_LABEL = '[Resumed after the usage pause]'
// Automatic accounts: the work moved to another account instead of pausing (usagePause.ts failover).
export const switchedLabel = (to: string): string => `[Moved to ${to}]`
// You pressed Pause, then Resume (workPause.ts).
export const RESUMED_AFTER_USER_PAUSE_LABEL = '[Resumed: the user paused this work and has now resumed it]'
// The update was on hold and you chose "Resume work anyway" (the update isn't installed).
export const RESUMED_FROM_HOLD_LABEL = '[Resumed without the update: the user chose to carry on]'
// Told to the orchestrator that fixes an update on hold.
export const HOLD_LABEL = '[Update on hold]'
// The orchestrator is told part of the resume plan didn't carry on by itself (pause.ts tellNotResumed).
export const NOT_RESUMED_LABEL = '[Not resumed after the restart]'
// The plain line you see while the update is on hold.
export const HOLD_LINE = 'Update on hold: fixing a problem before restarting. Work stays paused until then.'

// ---- An update on hold ----
// Restart & update failed (its last check after the pause, starting the updater,
// or the build, which rolled back): nothing is unpaused. Only the orchestrator of
// Evani.App's own project runs, told what failed, to fix it and call
// restart_and_update again; the paused workers and every other project stay
// paused until the update succeeds or you choose "Resume work anyway".

const HOLD_WHAT: Record<UpdateHold['stage'], string> = {
  check: "the check after pausing all work (right before Evani.App would close) found that this folder doesn't build, so Evani.App did NOT close or build",
  start: "the updater couldn't be started, so Evani.App did not close",
  build: 'the update failed after Evani.App closed (its build, install or start), so the previous version was put back and is the one running now'
}

// Every paused worker in a plan (agent ids): they stay paused while on hold.
export const heldAgents = (plan: ResumePlan): string[] => [...new Set(plan.projects.flatMap((p) => p.interrupted.map((a) => a.id)))]

// The message for the orchestrator that fixes it.
export function holdMessage(plan: ResumePlan, hold: UpdateHold, names: Record<string, string> = {}): string {
  const paused = plan.projects.filter((p) => p.interrupted.length || p.orchestratorWasBusy)
  const list = paused.map((p) => {
    const who = p.interrupted.map((a) => `${a.task} (${a.id})`).join(', ')
    return `${names[p.projectId] ?? p.projectId}: ${who || 'its orchestrator'}`
  })
  return [
    `${HOLD_LABEL} Restart & update did not go through: ${HOLD_WHAT[hold.stage]}.`,
    `What failed:\n${hold.error.trim().slice(0, 4000)}`,
    hold.report ? `Error report: ${hold.report}` : '',
    'All work stays paused until the update has gone through' +
      (list.length ? ` (paused: ${list.join('; ')})` : '') +
      ". Don't resume the paused workers: SendMessage to them is refused, and they carry on by themselves after the update.",
    'Fix the problem in this folder yourself or with a new worker (for example finish or set aside a half-finished change), ' +
      'check it with `npm run test:quick` (the type-check, the nearest tests and the core smoke set), then call restart_and_update again: the user already confirmed this update, ' +
      'so once its check passes Evani.App restarts without asking again, and the paused work resumes after the update. ' +
      'The user sees "Update on hold" and can choose to resume the work without the update.'
  ]
    .filter(Boolean)
    .join('\n\n')
}

// After a restart: should the plan go (back) on hold instead of being carried
// out? Yes when the update failed (rolled back, or didn't finish) or the plan was
// on hold when Evani.App closed, unless the update has since succeeded.
export function holdOnStart(plan: ResumePlan, lastFailure?: string): Pick<UpdateHold, 'stage' | 'error' | 'report'> | null {
  const result = plan.outcome?.result
  if (result === 'success' || result === 'cancelled') return null
  if (result === 'failed' && (plan.source ?? 'update') === 'update') {
    const error = lastFailure?.trim() || plan.outcome?.reason || 'The update failed, so the previous version was put back.'
    return { stage: 'build', error, ...(plan.outcome?.report ? { report: plan.outcome.report } : {}) }
  }
  if (plan.hold) return { stage: plan.hold.stage, error: plan.hold.error, ...(plan.hold.report ? { report: plan.hold.report } : {}) }
  return null
}

// A new pause while on hold: its plan carries the held plan's paused work too,
// so a successful update resumes all of it (and a crash keeps the hold).
export function withHeld(plan: ResumePlan, held: ResumePlan | null): ResumePlan {
  if (!held) return plan
  const projects = held.projects.map((h) => {
    const now = plan.projects.find((p) => p.projectId === h.projectId)
    if (!now) return h
    const ids = new Set(now.interrupted.map((a) => a.id))
    return {
      ...h,
      ...now,
      sessionId: now.sessionId ?? h.sessionId,
      orchestratorWasBusy: now.orchestratorWasBusy || h.orchestratorWasBusy,
      interrupted: [...h.interrupted.filter((a) => !ids.has(a.id)), ...now.interrupted],
      ...(now.ownStep ?? h.ownStep ? { ownStep: now.ownStep ?? h.ownStep } : {})
    }
  })
  for (const p of plan.projects) if (!projects.some((x) => x.projectId === p.projectId)) projects.push(p)
  return { ...plan, projects, ...(held.hold ? { hold: held.hold } : {}) }
}

const list = (agents: { task: string; id: string }[]) => agents.map((a) => `${a.task} (${a.id})`).join(', ')

// The labelled message telling an orchestrator what the pause stopped (null
// if nothing was). Workers that wrote a handoff note get a fresh worker each,
// started from the note; so do workers that couldn't be resumed after the
// restart (prepareResume gave them a continuation); the rest are resumed with
// SendMessage, their context intact.
export function resumeMessage(p: ResumePlanProject, label = RESUMED_LABEL, source: PausePurpose = 'update', switchedTo?: string): string | null {
  if (!p.orchestratorWasBusy && !p.interrupted.length && !p.ownStep && !p.appResumed?.length) return null
  const parts = [label]
  // Stage 5 S4 (jobs.resume on): the workers Evani.App picks back up itself, as information (never a fresh worker to start).
  if (p.appResumed?.length) parts.push(appResumedLine(p.appResumed))
  if (!p.interrupted.length && !p.orchestratorWasBusy && !p.ownStep) {
    parts.push(...heldStartsNote(p))
    return parts.join(' ')
  }
  // The fast pause (p.stopped set): workers kept their context, so a short
  // SendMessage is all they need; steps cut off part-way are named.
  const why0 = source === 'shutdown' ? 'Evani.App was closed' : 'Evani.App restarted for its update'
  const cutNote = (): string[] => {
    const out: string[] = []
    const cut = p.interrupted.filter((a) => a.step && !a.note && !a.continuation)
    if (p.stopped && p.interrupted.some((a) => !a.note && !a.continuation)) {
      out.push(`Keep each SendMessage short, e.g. "${why0}. Carry on from where you were." (their context is intact).`)
    }
    if (cut.length && cut.some((a) => a.stepHold || a.stepHeavy)) {
      // What each step was decides what to say (src/shared/pauseSteps.ts): a publish is checked, never repeated blindly.
      out.push(
        `Stopped part-way through a step: ${cut.map((a) => `${a.task} (${a.id}) was in the middle of "${attr(a.step!)}" (${cutStepAdvice(a.stepHold, !!a.stepHeavy)})`).join('; ')}. ` +
          `Tell ${cut.length === 1 ? 'it' : 'each'} so when you resume ${cut.length === 1 ? 'it' : 'them'}.`
      )
    } else if (cut.length) {
      out.push(
        `Stopped part-way through a step: ${cut.map((a) => `${a.task} (${a.id}) was in the middle of "${attr(a.step!)}"`).join('; ')}. ` +
          `Tell ${cut.length === 1 ? 'it' : 'each'} that step may not have finished: check whether it took effect, then run it again if needed.`
      )
    }
    if (p.ownStep && (p.ownStepHold || p.ownStepHeavy)) out.push(`Your own step "${attr(p.ownStep)}" was cut off: ${cutStepAdvice(p.ownStepHold, !!p.ownStepHeavy)}.`)
    else if (p.ownStep) out.push(`Your own step "${attr(p.ownStep)}" was cut off: check whether it took effect before relying on it, and run it again if needed.`)
    return out
  }
  const noted = p.interrupted.filter((a) => a.note)
  const fresh = p.interrupted.filter((a) => !a.note && a.continuation)
  const plain = p.interrupted.filter((a) => !a.note && !a.continuation)
  if (p.interrupted.length) {
    const why =
      source === 'shutdown'
        ? 'These workers were paused'
        : switchedTo
          ? `Evani.App moved this project to ${switchedTo} because its previous account was nearly at its plan usage limit, and paused these workers for the move (their conversations came with it)`
        : source === 'usage'
          ? 'Evani.App paused these workers because the plan usage limit was nearly used up'
          : source === 'user'
            ? 'The user paused these workers (their work is not cancelled)'
            : 'Evani.App paused these workers for its update'
    if (plain.length === p.interrupted.length) {
      parts.push(`${why}: ${list(plain)}. Resume them with SendMessage and continue where you left off.`)
    } else {
      parts.push(`${why}: ${list(p.interrupted)}.`)
      if (plain.length) parts.push(`Resume ${list(plain)} with SendMessage and continue where you left off.`)
      if (noted.length) {
        const one = noted.length === 1
        parts.push(
          `${one ? 'This one had a long conversation' : 'These had long conversations'}, so before the pause ${one ? 'it' : 'each'} wrote a handoff note: ${list(noted)}. ` +
            `Don't resume ${one ? 'it' : 'them'} with SendMessage (that would reload ${one ? 'its' : 'their'} whole conversation). ` +
            `Instead start a fresh worker for ${one ? 'it' : 'each'} with the Agent tool: the same subagent_type (worker below), the same task as its description, ` +
            'and the text inside its <continue> tags, word for word, as its prompt. Then carry on as usual.'
        )
      }
      if (fresh.length) {
        const one = fresh.length === 1
        parts.push(
          `${one ? 'This one' : 'These'} can't be resumed with ${one ? 'its' : 'their'} context: ${list(fresh)}. ` +
            `Don't use SendMessage for ${one ? 'it' : 'them'}. Instead start a fresh worker for ${one ? 'it' : 'each'} with the Agent tool: ` +
            'the same subagent_type (worker below), the same task as its description, and the text inside its <continue> tags, word for word, as its prompt. ' +
            `${one ? 'It carries' : 'Each carries'} on from the work already in the folder.`
        )
      }
    }
    if (p.orchestratorWasBusy) parts.push('Your own turn was paused too.')
    parts.push(...cutNote())
    for (const a of noted) {
      parts.push(`\n${carryOnBlock({ worker: a.worker, task: a.task, previousId: a.id }, freshWorkerBrief(a.note!, source))}`)
    }
    for (const a of fresh) {
      parts.push(`\n${carryOnBlock({ worker: a.worker, task: a.task, previousId: a.id }, a.continuation!)}`)
    }
  } else {
    parts.push(
      source === 'shutdown'
        ? 'Your previous turn was paused when Evani.App was closed. Continue where you left off.'
        : switchedTo
          ? `Your previous turn was paused while Evani.App moved this project to ${switchedTo} (its previous account was nearly at its plan usage limit). Your conversation came with it. Continue where you left off.`
        : source === 'usage'
          ? 'Your previous turn was paused because the plan usage limit was nearly used up; it has reset now. Continue where you left off.'
          : source === 'user'
            ? 'The user paused your previous turn and has now resumed it. Continue where you left off.'
            : 'Your previous turn was paused for the update. Continue where you left off.'
    )
    parts.push(...cutNote())
  }
  parts.push(...heldStartsNote(p))
  return parts.join(' ')
}

// Helpers the update's wait held (toolGate.ts held starts): start each once now; the ones the
// user started with Send now during the wait already ran, so they aren't started again.
const quoted = (tasks: string[]) => tasks.map((t) => `"${t}"`).join(', ')
function heldStartsNote(p: ResumePlanProject): string[] {
  const out: string[] = []
  const waiting = (p.heldStarts ?? []).filter((t) => !(p.startedNow ?? []).includes(t))
  if (waiting.length) out.push(`Starting ${waiting.length === 1 ? 'this helper was' : 'these helpers was'} held until after the restart: ${quoted(waiting)}. Start ${waiting.length === 1 ? 'it' : 'each of them'} now, once.`)
  if (p.startedNow?.length) out.push(`Already started during the wait because the user chose to start ${p.startedNow.length === 1 ? 'it' : 'them'} straight away (don't start ${p.startedNow.length === 1 ? 'it' : 'them'} again): ${quoted(p.startedNow)}.`)
  return out
}

// Told to an orchestrator the user wrote to while the pause refused its steps (ResumePlanProject.yourMessage).
export const YOUR_MESSAGE_NOTE =
  "While the work was paused the user sent you a message (above in this conversation), and its steps couldn't run then: " +
  "carry it out now (if you already answered it fully, there's nothing more to do). If you can't see it, find it yourself (list_threads, get_thread, the threads' requests); " +
  "only if it is truly gone, ask the user once, in plain words, what they wanted done, never to send it again."

// The message (if any) to send one project after the restart.
export function messageFor(plan: ResumePlan, p: ResumePlanProject): string | null {
  const quit = plan.source === 'shutdown'
  const cancelled = plan.outcome?.result === 'cancelled'
  const fromHold = cancelled && !!plan.hold
  const switchedTo = plan.source === 'usage' ? plan.switchedTo : undefined
  const label = fromHold
    ? RESUMED_FROM_HOLD_LABEL
    : switchedTo
      ? switchedLabel(switchedTo)
    : plan.source === 'usage'
      ? RESUMED_AFTER_USAGE_LABEL
      : plan.source === 'user'
        ? RESUMED_AFTER_USER_PAUSE_LABEL
        : quit
        ? cancelled
          ? QUIT_CANCELLED_LABEL
          : RESUMED_AFTER_QUIT_LABEL
        : cancelled
          ? CANCELLED_LABEL
          : RESUMED_LABEL
  const resumed = p.message ?? (plan.resumeWork ? resumeMessage(p, label, plan.source ?? 'update', switchedTo) : null)
  // Your message during the pause is carried out whatever "Carry on with paused work" says: you asked for it.
  const base = p.yourMessage ? (resumed ? `${resumed}\n\n${YOUR_MESSAGE_NOTE}` : `${label} ${YOUR_MESSAGE_NOTE}`) : resumed
  if (!base) return null
  if (fromHold) {
    return `${base} Note: Evani.App's update was on hold (it failed) and is NOT installed; the user chose to carry on without it, so changes since the running version are not live.`
  }
  if (plan.outcome?.result === 'failed') {
    // `reason`: the update didn't finish at all (src/main/updateRecoveryCore.ts).
    return `${base} Note: ${plan.outcome.reason ?? 'the update failed and Evani.App was rolled back to the previous version.'} Error report: ${plan.outcome.report ?? '(none)'}`
  }
  return base
}

// The note shown in a resumed project's chat (for you, not the orchestrator).
export function resumeNotice(plan: ResumePlan, p: ResumePlanProject): { text: string; tone: 'info' | 'error' } {
  const cancelled = plan.outcome?.result === 'cancelled'
  const failed = plan.outcome?.result === 'failed'
  const quit = plan.source === 'shutdown'
  const lines = [
    cancelled && plan.hold
      ? 'Work resumed without the update (you chose to carry on).'
      : plan.source === 'usage'
      ? 'Resumed after the usage pause.'
      : plan.source === 'user'
        ? 'Resumed.'
        : quit
      ? cancelled
        ? 'Quit cancelled: carrying on.'
        : 'Resumed after Evani.App was closed.'
      : cancelled
        ? 'Update cancelled: carrying on.'
        : failed
          ? plan.outcome?.reason
            ? "Resumed, but the update didn't finish: you're still on the previous version. Try Restart & update again."
            : 'Resumed after the update, which failed: the previous version is back.'
          : 'Resumed after the update.'
  ]
  const appTasks = (p.appResumed ?? []).map((a) => a.task)
  if (p.interrupted.length || appTasks.length) lines.push(`Paused threads: ${[...p.interrupted.map((a) => a.task), ...appTasks].join(', ')}.`)
  else if (p.orchestratorWasBusy) lines.push('Its reply was paused part-way.')
  // Stage 5 S4 (jobs.resume on): the ones Evani.App picks back up itself.
  if (appTasks.length) lines.push(appResumedNotice(appTasks.length))
  const carriesOn = !!messageFor(plan, { ...p, yourMessage: false }) // the paused work itself (your message always goes)
  const noted = p.interrupted.filter((a) => a.note).length
  if (p.interrupted.length || p.orchestratorWasBusy) {
    lines.push(
      carriesOn
        ? noted
          ? `The orchestrator has been asked to carry on with them (${noted === p.interrupted.length ? 'each' : `${noted} of them`} as a fresh thread from a short handoff note, so ${noted === 1 ? 'it restarts' : 'they restart'} cheaply).`
          : 'The orchestrator has been asked to carry on with them.'
        : quit
          ? 'They were not restarted ("Resume this work next time Evani.App starts" was off).'
          : 'They were not restarted ("Carry on with paused work" was off).'
    )
    const fresh = p.interrupted.filter((a) => !a.note && a.continuation).length
    if (carriesOn && fresh) {
      lines.push(
        fresh === 1
          ? "One couldn't be picked up as it was, so a fresh thread carries on from where it got to."
          : `${fresh} couldn't be picked up as they were, so a fresh thread carries on from where each got to.`
      )
    }
  }
  // The fast pause: how this project's session was closed.
  if (p.stopped === 'forced') lines.push("It didn't stop in time, so it was closed; it picks up from its last finished step.")
  else if (carriesOn && (p.ownStep || p.interrupted.some((a) => a.step))) lines.push('A step that was cut off part-way is checked and run again.')
  if (p.yourMessage) lines.push('It carries on with the message you sent during the pause.')
  const waitedHelpers = (p.heldStarts ?? []).filter((t) => !(p.startedNow ?? []).includes(t))
  if (carriesOn && waitedHelpers.length) lines.push(`${waitedHelpers.length === 1 ? 'The helper that waited for the update starts' : `The ${waitedHelpers.length} helpers that waited for the update start`} now: ${waitedHelpers.join(', ')}.`)
  if (p.compacted) lines.push('This conversation was compacted before the pause, so it picks up cheaply.')
  // What the notes and compactions saved, across every project: in the first one that had some.
  const first = plan.projects.find((x) => x.compacted || x.interrupted.some((a) => a.note))
  const saved = plan.shrink ? summaryText(plan.shrink) : ''
  if (saved && first?.projectId === p.projectId) lines.push(saved)
  if (failed) lines.push(`Error report: ${plan.outcome?.report ?? '(none)'}`)
  return { text: lines.join(' '), tone: failed ? 'error' : 'info' }
}

// After the restart: check a project's paused workers can be resumed (and give
// the ones that can't a continuation). Its workers that wrote a handoff note
// start fresh anyway. A failed check leaves the project as it was.
export async function prepareWorkers(
  d: Pick<PauseDeps, 'prepareResume' | 'stopped'>,
  plan: ResumePlan,
  p: ResumePlanProject
): Promise<ResumePlanProject> {
  // A Stop holds (stopHold.ts): a helper stopped after this plan was written (during the pause, or while it was being
  // taken back) is dropped here, the one place every resume path passes through, so nothing carries it on.
  p = withoutStopped(d, p)
  // (Workers with a handoff note are looked at too: with Stage 5 S4's jobs.resume on, Evani.App picks them back up itself;
  // off, pausedWorkers.ts leaves them as they are.)
  if (!d.prepareResume || !p.interrupted.length) return p
  try {
    return withoutStopped(d, (await d.prepareResume(plan, p)) ?? p)
  } catch {
    return p
  }
}

// The project's plan entry without the helpers a Stop holds (asked again right before the resume message goes, since
// the owner can press Stop while the orchestrator is being opened).
export function withoutStopped(d: Pick<PauseDeps, 'stopped'>, p: ResumePlanProject): ResumePlanProject {
  if (!d.stopped || !p.interrupted.length) return p
  const kept = p.interrupted.filter((a) => !d.stopped!(p.projectId, a.id))
  return kept.length === p.interrupted.length ? p : { ...p, interrupted: kept }
}

// A one-off timer that never keeps Node running by itself (PauseDeps.after's default).
const later = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms)
  ;(t as { unref?: () => void }).unref?.()
  return () => clearTimeout(t)
}

// ---- The controller ----

export interface PauseDeps {
  projects(): ProjectInfo[]
  chats(): ChatInfo[]
  activities(): Record<string, ProjectActivity | undefined>
  held(): Record<string, number | undefined> // messages the queue is holding, by project
  setHold(on: boolean): void // the queue holds everything you send while on
  // Close (or open) the tool gate: while closed, every new step is refused.
  setGate?(on: boolean): void
  // Steps still running right now. Absent: there's no gate, so the pause
  // stops everything straight away.
  inFlight?(): InFlightStep[]
  // Projects where the closed gate refused a step.
  denied?(): string[]
  // Workers Claude Code still has running (it reports each as a task), by
  // project. Given: the work list leaves out threads that only look like
  // they're working, and the plan leaves out workers that finished by themselves.
  liveAgents?(): { projectId: string; agentId: string }[]
  // Workers whose step the closed gate refused (they were paused).
  refusedAgents?(): string[]
  // Jobs you paused on their own (jobPause.ts): never part of this pause's plan.
  jobPaused?(agentId: string): boolean
  // Helpers stopped on purpose (a Stop holds, stopHold.ts heldByStop): never part of a plan, and dropped from a saved
  // one before it is carried out. Absent: none are.
  stopped?(projectId: string, agentId: string): boolean
  // After the restart, before the resume message: can each paused worker be
  // resumed with its context (pausedWorkers.ts)? Returns the project with a
  // continuation on each worker that can't. Absent: all are resumed as listed.
  prepareResume?(plan: ResumePlan, p: ResumePlanProject): Promise<ResumePlanProject> | ResumePlanProject
  // End every ask_user call waiting for your answer (askUserCore.ts), so its
  // agent can finish instead of holding the update up; the answers are sent as
  // messages after the restart. Returns how many were waiting.
  releaseWaits?(): number
  // Start the orchestrator if needed (continuing its conversation). `idle`: it has nothing to
  // carry on, so it is only reopened (its note shows) and starts with its next message; an idle
  // chat never holds one of the session slots (procOwner.ts, the ceiling of 12).
  openChat(projectId: string, o?: { idle?: boolean }): Promise<void>
  sendMessage(projectId: string, text: string): Promise<void> | void
  // A note in a project's chat, for you.
  notice?(projectId: string, text: string, tone: 'info' | 'error'): void
  readPlan(): ResumePlan | null
  writePlan(plan: ResumePlan | null): void // null removes it
  // Restart & update's last check, once every session is closed (nothing runs a
  // step or writes files) and right before the updater starts and Evani.App
  // closes: does the folder still build (src/main/updateFinalCheck.ts)? Not ok:
  // nothing closes and the update goes on hold. Absent, or throwing: no check.
  preCheck?(): Promise<{ ok: true } | { ok: false; error: string; report?: string }>
  // The project whose orchestrator fixes an update that failed (Evani.App's own
  // project). Null or absent: no hold here, so a failure carries on as before.
  holdOwner?(): { id: string; name: string } | null
  // On hold: only this project runs (its orchestrator, and new workers it starts);
  // `agents` (the paused workers) stay refused, and SendMessage to them too.
  // null lifts it (the gate and the queue's hold stay as setGate/setHold say).
  holdFor?(projectId: string | null, agents: string[]): void
  // After a restart: what the last update's failure said (its result's reason), if it failed.
  lastFailure?(): string | undefined
  // Saves into a project's repository (an Evani.commons fold, keep or pack: commons/engine.ts savePoint), REPO-16's one
  // brief wait: `hold` is on while the pause closes things (pausing, stuck, updating), so no new save starts, and off
  // again when it is called off or goes on hold; `finish` waits, bounded, for the save in flight before anything closes,
  // with `say` giving the window its one line. Nothing else waits on it: helpers and rounds keep running as before.
  saves?: { hold(on: boolean): void; finish(say: (words: string) => void): Promise<void> }
  // Start the updater; Evani.App quits shortly after. Throws if it couldn't.
  startUpdate(): Promise<void>
  // "Pause all and quit": really quit Evani.App (not hide to the tray). Throws
  // if it couldn't.
  quit?(): Promise<void> | void
  emit(state: PauseState): void
  now(): number
  every(ms: number, fn: () => void): () => void // returns a function that stops it
  // Run fn once after ms; returns a function that cancels it. Absent: setTimeout (unref'd).
  after?(ms: number, fn: () => void): () => void
  // A line for the update log (why the launch hold was lifted early). Absent: nothing logged.
  log?(line: string): void
  resumeHoldMs?: number // default RESUME_HOLD_MS
  // ---- The fast pause ----
  // Close a project's Claude Code session (its orchestrator and every worker
  // in it), mid-step or not. Never interrupt it or stop a task (that marks a
  // worker as stopped by you). Resolves once it has ended. 'now' pauses close
  // every session this way (no waiting for the model, no notes, no compaction).
  closeSession(projectId: string): Promise<void>
  // At the hard deadline: whatever else can end a session that hasn't closed.
  killSession?(projectId: string): void
  // A heavy step (a test run, a build: InFlightStep.heavy) of a project being cut off: stop its
  // process tree now, by PID, so the session closes at once; it runs again after the restart.
  stopStep?(step: InFlightStep): void
  cutMs?: number // default CUT_MS: a project not at its safe point by then is cut off cleanly
  criticalMs?: number // default CRITICAL_MS: how long a git step or a file write is waited for
  // Close EVANI AI's own conversation; whether she was working on a request, and which.
  closeTess?(purpose: PausePurpose): Promise<TessCut | null> | TessCut | null
  // Is this project's session at a safe point to close: its orchestrator's turn has
  // ended and none of its workers is still replying? (Steps running are checked too,
  // through inFlight.) Absent: no step running is enough.
  atRest?(projectId: string): boolean
  // What a project not yet at rest (with no step running) is still waiting on, for the window's row: the helper
  // inside its chat that is still replying (its task), or undefined for the main chat itself.
  waitingOn?(projectId: string): string | undefined
  // Side sessions working right now (a reviewer's turn, a one-shot helper run, a web
  // chat's turn, pauseGateCore.ts): the pause waits for them, up to the backstop.
  sideBusy?(): number
  // After the restart (or a cancelled pause): run one start the pause queued
  // (ResumePlan.starts), once.
  runStart?(start: ResumeStart): Promise<void> | void
  // ---- Wait until finished ----
  // Turn "nothing new starts" on or off in the tool gate (toolGate.ts setWaiting):
  // no agent starts, no finished agent is revived, no new turn begins.
  setWaiting?(on: boolean): void
  // What the wait refused (an orchestrator's new turn, a worker's): picked up after the restart.
  waitRefused?(): { projectId: string; agentId: string }[]
  // Helpers an orchestrator tried to start while waiting (toolGate.ts held starts); `startedNow`:
  // you chose Send now on it, so it already ran during the wait.
  heldStarts?(): { projectId: string; task: string; startedNow?: boolean }[]
  graceMs?: number // default GRACE_MS
  hardMs?: number // default HARD_MS
  limitMs?: number // default LIMIT_MS
  waitLimitMs?: number // default WAIT_LIMIT_MS
}

export interface TessCut {
  busy: boolean
  request?: string
}

type UnitState = 'running' | 'closing' | 'clean' | 'cut' | 'forced'
interface Unit {
  state: UnitState
  steps: InFlightStep[] // the steps cut off when it was closed
  finished: string[] // workers that finished their task by themselves before it closed
  stopNow?: boolean // Stop now: cut it without its CUT_MS (still after a git step or file write)
}
interface FastPause {
  t0: number
  chats: ChatInfo[]
  units: Map<string, Unit> // by project id
  tess: { state: UnitState; cut?: TessCut } | null
  done: boolean
  stoppedSteps: Set<string> // heavy steps whose process tree was asked to stop (by tool call)
}
const settled = (s: UnitState) => s === 'clean' || s === 'cut' || s === 'forced'

// "Saving 3 projects… 2 saved" (EVANI AI counts as one more).
export function savingStep(projects: number, tess: boolean, saved: number): string {
  const what = projects ? `${plural(projects, 'project')}${tess ? ' and EVANI AI' : ''}` : tess ? 'EVANI AI’s conversation' : 'your work'
  return projects + (tess ? 1 : 0) > 1 ? `Saving ${what}… ${saved} saved` : `Saving ${what}…`
}

// Said once everything is saved, if a session didn't close in time.
export function forcedNote(forced: number, tess: boolean): string {
  const parts: string[] = []
  if (forced) parts.push(`${forced === 1 ? '1 project' : `${forced} projects`} couldn't be saved cleanly; ${forced === 1 ? 'it' : 'each'} will be picked up from its last finished step.`)
  if (tess) parts.push("EVANI AI couldn't be saved cleanly; ask it again afterwards if it was doing something.")
  return parts.join(' ')
}

export interface PauseShrinker {
  // A safe pause is starting (before the gate closes): ask each long running
  // worker for a handoff note as its next step is refused.
  prepare(summary: WorkSummary, purpose: PausePurpose): Promise<void>
  // Notes still being written (the safe point waits for them, up to their deadline).
  writing(): number
  progress(): ShrinkProgress
  // Everything has stopped: compact the long orchestrators. Resolves with the
  // notes, the compactions and what they saved. `onProgress` as they finish.
  finish(purpose: PausePurpose, onProgress: (p: ShrinkProgress) => void): { done: Promise<Shrunk | null>; skip(): void }
  // "Skip the notes": stop waiting for notes and compactions.
  skip(): void
  // The pause was cancelled: forget the notes asked for.
  reset(): void
}

export function createPauseController(d: PauseDeps) {
  let state: PauseState = { phase: 'none' }
  let mode: PauseMode = 'idle'
  let resumeWork = true
  let stopPolling: (() => void) | null = null
  let pausedSummary: WorkSummary | null = null // what was running when the fast pause began
  let purpose: PausePurpose = 'update' // Restart & update, or Pause all and quit
  let planSaved = false // this pause's plan is written
  const graceMs = d.graceMs ?? GRACE_MS
  const cutMs = d.cutMs ?? CUT_MS
  const criticalMs = d.criticalMs ?? CRITICAL_MS
  const hardMs = d.hardMs ?? HARD_MS
  const limitMs = d.limitMs ?? LIMIT_MS
  let fast: FastPause | null = null // the fast pause under way
  // The update failed and everything is on hold (its plan, with .hold): carried out only after a successful update or Resume anyway.
  let held: ResumePlan | null = null
  // Projects you sent a message to during this pause (yourMessage): their plan entry says so.
  const yours = new Set<string>()
  // The plan written as the update starts (commit, finishFast): rewritten if you send a message meanwhile.
  let lastPlan: ResumePlan | null = null
  const waitLimitMs = d.waitLimitMs ?? WAIT_LIMIT_MS
  let waiting = false // "nothing new starts" is on in the tool gate
  // What the wait refused, kept once it ends (commit, the fast pause, Cancel).
  let waitRefusals: { projectId: string; agentId: string }[] = []
  let waitHeldStarts: { projectId: string; task: string; startedNow?: boolean }[] = []
  const refusals = () => (waiting ? (d.waitRefused?.() ?? []) : waitRefusals)
  const heldStarts = () => (waiting ? (d.heldStarts?.() ?? []) : waitHeldStarts)
  function startWaiting(): void {
    waitRefusals = []
    waitHeldStarts = []
    waiting = true
    d.setWaiting?.(true)
  }
  // Called after the gate closes (if it does), so what the wait refused is kept.
  function endWaiting(): void {
    if (!waiting) return
    waitRefusals = d.waitRefused?.() ?? []
    waitHeldStarts = d.heldStarts?.() ?? []
    waiting = false
    d.setWaiting?.(false)
  }

  // What the wait refused, in the plan: an orchestrator whose new turn was refused
  // is told to carry on; a worker refused a step is resumed with SendMessage.
  function withWaitRefusals(plan: ResumePlan): ResumePlan {
    const list = refusals()
    if (!list.length && !heldStarts().length) return plan
    const projects = plan.projects.map((p) => ({ ...p, interrupted: [...p.interrupted] }))
    const known = d.projects()
    const acts = d.activities()
    for (const r of list) {
      const project = known.find((p) => p.id === r.projectId)
      if (!project) continue
      let entry = projects.find((p) => p.projectId === r.projectId)
      if (!entry) {
        entry = { projectId: r.projectId, ...(project.sessionId ? { sessionId: project.sessionId } : {}), orchestratorWasBusy: false, interrupted: [] }
        projects.push(entry)
      }
      if (r.agentId === 'orchestrator') {
        entry.orchestratorWasBusy = true
        continue
      }
      if (entry.interrupted.some((a) => a.id === r.agentId) || d.jobPaused?.(r.agentId) || d.stopped?.(r.projectId, r.agentId)) continue
      const run = acts[r.projectId]?.runs.find((x) => x.id === r.agentId)
      if (run) entry.interrupted.push({ id: run.id, worker: run.worker, task: run.task })
    }
    // Helpers the wait held: named, so each starts once after the restart; the ones you
    // started with Send now are named too, so they aren't started again.
    for (const s of heldStarts()) {
      const entry = projects.find((p) => p.projectId === s.projectId)
      if (!entry) continue // (Send now started the only thing it was refused: nothing to carry on)
      const field = s.startedNow ? 'startedNow' : 'heldStarts'
      const list = entry[field] ?? []
      if (!list.includes(s.task)) entry[field] = [...list, s.task]
    }
    return { ...plan, projects }
  }

  // The plan, with each project you wrote to marked (and listed, so its orchestrator starts again).
  function withYours(plan: ResumePlan): ResumePlan {
    if (!yours.size) return plan
    const projects = plan.projects.map((p) => (yours.has(p.projectId) ? { ...p, yourMessage: true } : p))
    const known = new Set(d.projects().map((p) => p.id))
    for (const id of yours) {
      if (projects.some((p) => p.projectId === id) || !known.has(id)) continue
      const sessionId = d.projects().find((p) => p.id === id)?.sessionId
      projects.push({ projectId: id, ...(sessionId ? { sessionId } : {}), orchestratorWasBusy: false, interrupted: [], yourMessage: true })
    }
    return { ...plan, projects }
  }

  const summary = () => {
    const s = summarizeWork(d.projects(), d.chats(), d.activities(), d.held())
    return d.liveAgents ? onlyLiveAgents(s, d.liveAgents()) : s
  }
  const set = (next: PauseState) => {
    state = next.phase === 'none' ? next : { ...next, purpose }
    try {
      d.saves?.hold(next.phase === 'pausing' || next.phase === 'stuck' || next.phase === 'updating')
    } catch {
      // The hold only keeps a new save from starting while Evani.App closes.
    }
    d.emit(state)
  }
  const stop = () => {
    stopPolling?.()
    stopPolling = null
  }
  // Steps still running in orchestrators that are still running.
  const running = () => d.inFlight?.() ?? []
  const sideBusy = (): number => {
    try {
      return d.sideBusy?.() ?? 0
    } catch {
      return 0
    }
  }
  const atRest = (projectId: string): boolean => {
    try {
      return d.atRest?.(projectId) ?? true
    } catch {
      return true
    }
  }
  const safeWaitingOn = (projectId: string): string | undefined => {
    try {
      return d.waitingOn?.(projectId)?.trim() || undefined
    } catch {
      return undefined
    }
  }

  // "Wait until finished": nothing is running any more, so save the plan and update.
  async function commit(): Promise<void> {
    if (state.phase === 'updating') return
    stop()
    const before = summary()
    set({ phase: 'updating', mode, resumeWork, summary: before, step: 'Saving your work…' })
    // From here nothing runs a step: a turn your Send now starts while it closes can't change files the last check reads.
    d.setGate?.(true)
    endWaiting()
    const plan = withYours(withHeld(withWaitRefusals(buildPlan({ now: d.now(), mode, resumeWork, projects: d.projects(), chats: d.chats(), summary: before, held: d.held(), source: purpose, jobPaused: d.jobPaused, stopped: d.stopped })), held))
    d.writePlan(plan)
    lastPlan = plan
    planSaved = true
    await handOver(plan)
  }

  // The plan is saved: check the folder still builds (Restart & update), then
  // start the updater (or quit). `extra`: said after "Closing…".
  async function handOver(plan: ResumePlan, extra = ''): Promise<void> {
    const closing = `${purpose === 'shutdown' ? 'Closing Evani.App…' : 'Closing for the update…'}${extra ? ` ${extra}` : ''}`
    // A save into a project's repository still running (an Evani.commons fold) finishes first, briefly and bounded: cut
    // off mid-git it leaves a locked worktree that blocks every later save (28 Nov 2026). No new one starts meanwhile.
    if (d.saves) {
      try {
        await d.saves.finish((words) => set({ ...state, phase: 'updating', step: words }))
      } catch {
        // Waiting is only for the save's sake: the close goes on.
      }
    }
    // Every session is closed by now (no step running, nothing writing files):
    // a half-finished edit would break the build, so check before anything closes.
    if (purpose !== 'shutdown' && d.preCheck) {
      set({ ...state, phase: 'updating', step: `Checking the new version builds…${extra ? ` ${extra}` : ''}` })
      let r: Awaited<ReturnType<NonNullable<PauseDeps['preCheck']>>>
      try {
        r = await d.preCheck()
      } catch {
        r = { ok: true } // the check couldn't run: the updater's build and rollback stay the safety net
      }
      if (!r.ok) {
        const owner = d.holdOwner?.() ?? null
        if (owner) return enterHold(plan, { stage: 'check', error: r.error, ...(r.report ? { report: r.report } : {}) }, owner)
        return couldNotStart(`The update didn't start: the folder doesn't build. ${r.error.split(/\r?\n/)[0]}`)
      }
    }
    set({ ...state, phase: 'updating', step: closing })
    try {
      if (purpose === 'shutdown') {
        if (!d.quit) throw new Error('Evani.App can’t close itself here.')
        await d.quit()
      } else {
        await d.startUpdate()
      }
    } catch (e) {
      const owner = purpose === 'update' ? (d.holdOwner?.() ?? null) : null
      if (owner) return enterHold(plan, { stage: 'start', error: (e as Error).message }, owner)
      await couldNotStart((e as Error).message)
    }
  }

  // The update (or the quit) didn't start and there is no hold here: carry on, and pick up what was paused.
  async function couldNotStart(error: string): Promise<void> {
    planSaved = false
    fast = null
    d.setGate?.(false)
    pausedSummary = null
    set({ phase: 'none', error })
    await resume()
  }

  // ---- On hold ----

  // The update failed: keep everything paused; start the owner's orchestrator
  // (continuing its conversation) and tell it what failed, so it can fix it.
  async function enterHold(plan: ResumePlan, what: Pick<UpdateHold, 'stage' | 'error' | 'report'>, owner: { id: string; name: string }): Promise<void> {
    stop()
    fast = null
    pausedSummary = null
    planSaved = false
    const { outcome: _outcome, ...rest } = plan
    const hold: UpdateHold = { since: d.now(), stage: what.stage, error: what.error, ...(what.report ? { report: what.report } : {}), ownerProjectId: owner.id, ownerName: owner.name }
    held = withYours({ ...rest, hold })
    applyHold()
    const names = Object.fromEntries(d.projects().map((p) => [p.id, p.name]))
    try {
      await d.openChat(owner.id)
      await d.sendMessage(owner.id, holdMessage(held, hold, names))
    } catch {
      // The line in the window still says it, with "Resume work anyway".
    }
    try {
      d.notice?.(owner.id, `${HOLD_LINE}${hold.report ? ` Error report: ${hold.report}` : ''}`, 'error')
    } catch {
      // Only a note.
    }
  }

  // The held plan on disk, every project paused but the owner's, and the state.
  function applyHold(): void {
    if (!held?.hold) return
    purpose = 'update'
    try {
      d.writePlan(held)
    } catch {
      // Kept here; a quit mid-hold saves nothing new, and the last plan on disk stays.
    }
    d.setHold(true)
    d.setGate?.(true)
    d.holdFor?.(held.hold.ownerProjectId, heldAgents(held))
    set({ phase: 'held', resumeWork: held.resumeWork, hold: held.hold, step: HOLD_LINE, error: HOLD_LINE })
  }

  // "Resume work anyway": carry out the held plan without the update.
  async function resumeHeld(): Promise<number> {
    if (state.phase !== 'held' || !held?.hold) return 0
    const plan: ResumePlan = { ...held, outcome: { result: 'cancelled' } }
    const owner = held.hold.ownerProjectId
    held = null
    d.holdFor?.(null, [])
    d.setGate?.(false)
    set({ phase: 'none' })
    // The held plan stays on disk, marked as no longer on hold, until each project is carried on (carryOut `saved`):
    // a failure or a crash part-way keeps the rest (the review's C-R11). The hold on messages is lifted however it ends.
    try {
      d.writePlan(plan)
    } catch {
      // The plan on disk is still the held one: carried out (or held again) on the next start.
    }
    try {
      const ownerTold = plan.projects.some((p) => p.projectId === owner && messageFor(plan, p))
      const sent = await carryOut(plan, { saved: true })
      if (!ownerTold && d.projects().some((p) => p.id === owner)) {
        try {
          await d.sendMessage(owner, `${RESUMED_FROM_HOLD_LABEL} The paused work has resumed without the update, which is still NOT installed. You can still fix it and call restart_and_update when it is ready.`)
        } catch {
          // Only a note.
        }
      }
      return sent
    } finally {
      d.setHold(false)
    }
  }

  // ---- The fast pause ----

  // The checkpoint as things stand: the usual plan, plus how each session was
  // closed and the steps cut off (a session not closed yet counts as forced,
  // with the steps running now, so a checkpoint is usable whenever Evani.App ends).
  // `merge`: with the held plan's paused work too (a pause while on hold).
  function checkpoint(f: FastPause, merge = true): ResumePlan {
    const finished = [...f.units.values()].flatMap((u) => u.finished)
    const plan = buildPlan({ now: d.now(), mode: 'now', resumeWork, projects: d.projects(), chats: f.chats, summary: pausedSummary ?? summary(), held: d.held(), source: purpose, finished, jobPaused: d.jobPaused, stopped: d.stopped })
    const now = running()
    for (const p of plan.projects) {
      const u = f.units.get(p.projectId)
      if (!u) continue
      const steps = settled(u.state) ? u.steps : [...u.steps, ...now.filter((s) => s.projectId === p.projectId)] // u.steps: cut off before it was opened again (yourMessage)
      const stepOf = (agentId: string) => steps.find((s) => s.agentId === agentId)
      p.stopped = u.state === 'clean' || u.state === 'cut' ? u.state : 'forced'
      const own = stepOf('orchestrator')
      if (own) {
        p.ownStep = own.what
        if (own.hold) p.ownStepHold = own.hold
        if (own.heavy) p.ownStepHeavy = true
      }
      p.interrupted = p.interrupted.map((a) => {
        const s = stepOf(a.id)
        return s ? { ...a, step: s.what, ...(s.hold ? { stepHold: s.hold } : {}), ...(s.heavy ? { stepHeavy: true } : {}) } : a
      })
    }
    if (f.tess?.cut) plan.tess = f.tess.cut
    plan.savedInMs = d.now() - f.t0
    const all = withWaitRefusals(plan) // a wait before this pause (Force, its backstop) refused these
    return withYours(merge ? withHeld(all, held) : all)
  }

  const saveCheckpoint = (f: FastPause): void => {
    try {
      d.writePlan(checkpoint(f))
    } catch {
      // The next write (or the final one) tries again.
    }
  }

  const fastStep = (f: FastPause): string => {
    const units = [...f.units.values()]
    const saved = units.filter((u) => settled(u.state)).length + (f.tess && settled(f.tess.state) ? 1 : 0)
    return savingStep(units.length, !!f.tess, saved)
  }

  // Close one project's session now; `cut`: the steps of its still running.
  function closeUnit(f: FastPause, projectId: string, u: Unit, cut: InFlightStep[]): void {
    u.state = 'closing'
    u.steps = [...u.steps, ...cut] // none, unless your message opened it again after an earlier close
    // Workers that finished their task by themselves since the pause began
    // (not running, and never refused a step): nothing of theirs was paused.
    if (d.liveAgents && d.refusedAgents) {
      const live = new Set(d.liveAgents().filter((a) => a.projectId === projectId).map((a) => a.agentId))
      const refused = new Set(d.refusedAgents())
      const agents = pausedSummary?.projects.find((p) => p.projectId === projectId)?.agents ?? []
      u.finished = agents.map((a) => a.id).filter((id) => !live.has(id) && !refused.has(id) && !cut.some((s) => s.agentId === id))
    }
    let closing: Promise<void>
    try {
      closing = Promise.resolve(d.closeSession(projectId))
    } catch (e) {
      closing = Promise.reject(e)
    }
    closing
      .then(
        () => {
          if (u.state === 'closing') u.state = u.steps.length ? 'cut' : 'clean'
        },
        () => {
          if (u.state === 'closing') forceUnit(projectId, u)
        }
      )
      .finally(() => {
        if (fast !== f || f.done) return
        saveCheckpoint(f)
        fastProgress(f)
      })
  }

  // The steps a project is still waited for: a git step or a file write (up to CRITICAL_MS), an outward one (up to the backstop).
  const holding = (mine: InFlightStep[], elapsed: number): InFlightStep[] =>
    mine.filter((s) => s.hold === 'outward' || ((s.hold === 'git' || s.hold === 'write') && elapsed < criticalMs))

  // Its heavy steps' process trees, stopped once each (the session closing alone can leave them running).
  function stopHeavy(f: FastPause, mine: InFlightStep[]): void {
    for (const s of mine) {
      if (!s.heavy || !s.toolUseId || f.stoppedSteps.has(s.toolUseId)) continue
      f.stoppedSteps.add(s.toolUseId)
      try {
        d.stopStep?.(s)
      } catch {
        // Closing the session (and Evani.App's process job) ends it anyway.
      }
    }
  }

  // Who the pause still waits for, and why, for the window (src/shared/pauseSteps.ts).
  function waitRows(f: FastPause): PauseWaitRow[] {
    const elapsed = d.now() - f.t0
    const steps = running()
    const names = new Map(d.projects().map((p) => [p.id, p.name]))
    const rows: PauseWaitRow[] = []
    for (const [id, u] of f.units) {
      if (settled(u.state)) continue
      const project = names.get(id) ?? id
      if (u.state === 'closing') {
        rows.push({ projectId: id, name: waitName(project, MAIN_CHAT), who: MAIN_CHAT, why: 'closing', doing: 'saving its conversation', eta: waitEta('closing', 0), canStopNow: false })
        continue
      }
      const mine = steps.filter((s) => s.projectId === id)
      // At its safe point already: it closes on this tick, so there is nothing to wait for.
      if (u.state === 'running' && !mine.length && atRest(id)) continue
      const held = holding(mine, elapsed)
      const out = held.find((s) => s.hold === 'outward')
      const crit = held.find((s) => s.hold !== 'outward')
      const heavy = mine.find((s) => s.heavy)
      const lead = out ?? crit ?? heavy
      const why: WaitWhy = out ? 'outward' : crit ? (crit.hold as WaitWhy) : heavy ? 'heavy' : 'safePoint'
      const doing = lead?.doing ?? (mine.length ? 'finishing a step' : 'stopping at a safe point')
      // Which thread it is: the step's own (a helper's task, or the orchestrator: the main chat), else what the
      // project's session is still waiting on.
      const stepWho = (lead ?? mine[0])?.who
      const who = stepWho ? (/^orchestrator$/i.test(stepWho) || (lead ?? mine[0])?.agentId === 'orchestrator' ? MAIN_CHAT : stepWho) : (safeWaitingOn(id) ?? MAIN_CHAT)
      rows.push({
        projectId: id,
        name: waitName(project, who),
        who,
        why,
        doing,
        eta: waitEta(why, u.stopNow ? 0 : cutMs - elapsed),
        canStopNow: !out && !u.stopNow,
        ...(u.stopNow ? { stopping: true } : {})
      })
    }
    return rows
  }

  function forceUnit(projectId: string, u: Unit): void {
    const mine = running().filter((s) => s.projectId === projectId)
    if (u.state === 'running') u.steps = [...u.steps, ...mine]
    if (fast) stopHeavy(fast, mine)
    u.state = 'forced'
    try {
      d.killSession?.(projectId)
    } catch {
      // It ends with Evani.App anyway.
    }
  }

  function fastTick(): void {
    const f = fast
    if (!f || f.done) return
    const elapsed = d.now() - f.t0
    const steps = running()
    for (const [id, u] of f.units) {
      if (u.state !== 'running') continue
      const mine = steps.filter((s) => s.projectId === id)
      // At its safe point (no step running, its turn over, no worker mid-reply): close it now,
      // nothing is lost. Past the grace (the backstop): cut off what is still going.
      if ((!mine.length && atRest(id)) || elapsed >= graceMs) {
        closeUnit(f, id, u, mine)
        stopHeavy(f, mine)
        continue
      }
      // A git step, a file write (until CRITICAL_MS) or an outward step (until the backstop) still
      // running: it finishes first, so no repo is left half-merged and nothing goes out twice.
      if (holding(mine, elapsed).length) continue
      // A heavy step (tests, a build) doesn't wait: its process tree is stopped and it runs again
      // after the restart. Anything else gets CUT_MS (or Stop now) to reach its safe point by itself.
      if (mine.some((s) => s.heavy) || u.stopNow || elapsed >= cutMs) {
        closeUnit(f, id, u, mine)
        stopHeavy(f, mine)
      }
    }
    if (elapsed >= hardMs) {
      let changed = false
      for (const [id, u] of f.units) {
        if (settled(u.state)) continue
        forceUnit(id, u)
        changed = true
      }
      if (f.tess && !settled(f.tess.state)) {
        f.tess.state = 'forced'
        changed = true
      }
      if (changed) saveCheckpoint(f)
    }
    fastProgress(f)
  }

  function fastProgress(f: FastPause): void {
    if (fast !== f || f.done) return
    // Side sessions still working (a reviewer's turn, a helper run) are waited for, up to the backstop.
    const pending =
      [...f.units.values()].some((u) => !settled(u.state)) || (f.tess && !settled(f.tess.state)) || (d.now() - f.t0 < graceMs && sideBusy() > 0)
    if (!pending || d.now() - f.t0 >= limitMs) {
      void finishFast(f)
      return
    }
    const step = fastStep(f)
    const inFlight = running()
    const waitingFor = waitRows(f)
    if (step !== state.step || JSON.stringify(inFlight) !== JSON.stringify(state.inFlight) || JSON.stringify(waitingFor) !== JSON.stringify(state.waitingFor ?? [])) {
      set({ ...state, step, inFlight, waitingFor })
    }
  }

  // Stop now on one project (the window's row): cut it off cleanly without waiting for its safe
  // point, its step run again after the restart. A git step or file write still finishes first;
  // an outward step (a publish, an upload) is never cut off this way (Force update is for that).
  function stopNow(projectId: string): boolean {
    const f = fast
    const u = f?.units.get(projectId)
    if (!f || f.done || !u || u.state !== 'running') return false
    if (running().some((s) => s.projectId === projectId && s.hold === 'outward')) return false
    u.stopNow = true
    d.log?.(`Stop now: ${d.projects().find((p) => p.id === projectId)?.name ?? projectId} is cut off without waiting for its safe point.`)
    fastTick()
    return true
  }

  // Every session is saved (or the limit is up): the final plan, then the update.
  async function finishFast(f: FastPause): Promise<void> {
    if (f.done) return
    f.done = true
    stop()
    for (const [id, u] of f.units) if (!settled(u.state)) forceUnit(id, u)
    if (f.tess && !settled(f.tess.state)) f.tess.state = 'forced'
    const plan = checkpoint(f)
    const forced = [...f.units.values()].filter((u) => u.state === 'forced').length
    set({ ...state, phase: 'updating', inFlight: [], waitingFor: [], step: fastStep(f) })
    try {
      d.writePlan(plan)
      lastPlan = plan
      planSaved = true
    } catch (e) {
      // Without a plan nothing would carry on afterwards: stay here instead.
      fast = null
      if (held) {
        // On hold before this pause: back on hold; only this pause's own sessions carry on.
        pausedSummary = null
        applyHold()
        await carryOut({ ...checkpoint(f, false), outcome: { result: 'cancelled' } }).catch(() => 0)
        return
      }
      d.setGate?.(false)
      pausedSummary = null
      set({ phase: 'none', error: `Couldn't save where the work got to: ${(e as Error).message}` })
      await carryOut({ ...plan, outcome: { result: 'cancelled' } }).catch(() => 0)
      d.setHold(false)
      return
    }
    await handOver(plan, forcedNote(forced, f.tess?.state === 'forced'))
  }

  // The fast pause: checkpoint first, then close every session within the limit.
  function fastPause(): void {
    stop()
    mode = 'now'
    const t0 = d.now()
    pausedSummary = summary()
    d.setGate?.(true)
    endWaiting() // Force, or the wait's backstop: what the wait refused is kept for the plan
    const chats = d.chats().map((c) => ({ ...c })) // as they were when the pause began
    const units = new Map<string, Unit>(chats.filter((c) => c.connected).map((c) => [c.projectId, { state: 'running', steps: [], finished: [] }]))
    const f: FastPause = { t0, chats, units, tess: d.closeTess ? { state: 'running' } : null, done: false, stoppedSteps: new Set() }
    fast = f
    // The checkpoint, before anything is stopped.
    saveCheckpoint(f)
    // EVANI AI: closeTess gives null when her conversation isn't running (nothing to save).
    let tessClosing: Promise<TessCut | null> | TessCut | null = null
    try {
      tessClosing = d.closeTess?.(purpose) ?? null
    } catch (e) {
      tessClosing = Promise.reject(e)
    }
    if (!tessClosing) f.tess = null
    set({ phase: 'pausing', mode, resumeWork, summary: pausedSummary, step: fastStep(f), inFlight: running(), waitingFor: waitRows(f), startedAt: t0, timeoutMs: limitMs })
    if (tessClosing) {
      Promise.resolve(tessClosing)
        .then(
          (cut) => {
            if (f.tess!.state !== 'running') return
            f.tess!.state = 'clean'
            if (cut) f.tess!.cut = cut
          },
          () => {
            if (f.tess!.state === 'running') f.tess!.state = 'forced'
          }
        )
        .finally(() => {
          if (fast !== f || f.done) return
          saveCheckpoint(f)
          fastProgress(f)
        })
    }
    stopPolling = d.every(FAST_POLL_MS, fastTick)
    fastTick()
  }

  // Cancel during the fast pause: the checkpoint goes, the gate opens, and the
  // sessions already closed start again and carry on (as "[Update cancelled]").
  async function cancelFast(f: FastPause): Promise<void> {
    f.done = true
    fast = null
    stop()
    planSaved = false
    // On hold before this pause: back on hold (its plan back on disk); only this pause's own sessions carry on.
    if (held) applyHold()
    else {
      d.setGate?.(false)
      set({ phase: 'none' })
      try {
        d.writePlan(null)
      } catch {
        // A plan left behind is carried out on the next start (and says so).
      }
    }
    const closed = new Set([...f.units].filter(([, u]) => u.state !== 'running').map(([id]) => id))
    const refused = d.denied ? new Set(d.denied()) : null
    const plan = checkpoint(f, false)
    plan.outcome = { result: 'cancelled' }
    plan.projects = plan.projects
      .filter((p) => closed.has(p.projectId) || ((!refused || refused.has(p.projectId)) && (p.orchestratorWasBusy || p.interrupted.length || p.yourMessage)))
      .map((p) => {
        if (closed.has(p.projectId)) return p
        // Still running: nothing of it was cut off.
        const { stopped: _s, ownStep: _o, ...rest } = p
        return { ...rest, interrupted: p.interrupted.map(({ step: _st, ...a }) => a) }
      })
    // However carrying on ends, the hold on messages is lifted (the review's C-R11: a throw left every chat held).
    try {
      await carryOut(plan)
    } finally {
      pausedSummary = null
      if (!held) d.setHold(false)
    }
  }

  // `p`: 'shutdown' for "Pause all and quit" (Evani.App closes instead of
  // updating). Asking for the other one mid-pause switches to it.
  async function begin(m: PauseMode, resume: boolean, p: PausePurpose = 'update'): Promise<void> {
    if (state.phase === 'updating') throw new Error(purpose === 'shutdown' ? 'Evani.App is already closing.' : 'The update is already starting.')
    // On hold: a new pause (Restart & update again, or Pause all and quit). Its plan
    // carries the held work too (withHeld); cancelling it goes back on hold.
    if (state.phase === 'held') {
      d.holdFor?.(null, [])
      state = { phase: 'none' }
    }
    resumeWork = resume
    if (state.phase === 'none') {
      planSaved = false
      lastPlan = null
      waitRefusals = []
      waitHeldStarts = []
      if (!held) yours.clear() // a pause from scratch (on hold, the held plan still carries yours)
    }
    if (p !== purpose) {
      purpose = p
      if (state.phase !== 'none') set({ ...state, resumeWork })
    }
    if (state.phase === 'pausing' || state.phase === 'stuck') return // already on its way
    if (state.phase === 'waiting') {
      // "Pause now" while waiting for work to finish.
      if (m !== 'now') return
      return fastPause()
    }
    mode = m
    // Nothing new starts from here on: the queue holds what you send.
    d.setHold(true)
    // Agents waiting on an answer from you would never count as idle.
    d.releaseWaits?.()
    if (m === 'now') return fastPause()
    // Running turns and steps finish; nothing new starts (no agent, no revived agent, no new turn).
    startWaiting()
    const s = summary()
    if (isIdle(s) && !sideBusy()) return commit()
    const startedAt = d.now()
    const waitStep = (w: WorkSummary) => `Waiting for ${plural(w.busyOrchestrators + w.workingAgents, 'agent')} to finish…`
    set({ phase: 'waiting', mode, resumeWork, summary: s, step: waitStep(s), startedAt, timeoutMs: waitLimitMs })
    stopPolling = d.every(1000, () => {
      if (state.phase !== 'waiting') return
      // The backstop: work that never finishes (a build that never ends) is paused safely instead.
      if (d.now() - startedAt >= waitLimitMs) return fastPause()
      const now = summary()
      if (isIdle(now) && !sideBusy()) void commit()
      else set({ ...state, summary: now, step: waitStep(now) })
    })
  }

  // Force: stop waiting and save now, even steps that are still running.
  async function force(): Promise<void> {
    if (state.phase !== 'pausing' && state.phase !== 'stuck' && state.phase !== 'waiting') return
    // The fast pause: stop waiting for the sessions still closing.
    if (fast) return finishFast(fast)
    if (state.phase === 'waiting') return fastPause()
  }

  // The fast pause has one fixed limit: nothing to wait longer for.
  function keepWaiting(): void {}

  // Stop waiting or pausing and carry on. Sessions the fast pause closed are
  // started again straight away; then the queue sends what it held.
  async function cancel(): Promise<void> {
    if (state.phase !== 'waiting' && state.phase !== 'pausing' && state.phase !== 'stuck') return
    if (fast) return cancelFast(fast)
    stop()
    pausedSummary = null
    endWaiting()
    if (held) return applyHold()
    d.setGate?.(false)
    set({ phase: 'none' })
    // Work the wait refused (a new turn, a worker's step) was told it would carry on after
    // the restart: tell it to carry on now instead (as "[Update cancelled]").
    const plan = withWaitRefusals({ version: 2, createdAt: d.now(), mode, resumeWork, source: purpose, projects: [], outcome: { result: 'cancelled' } })
    waitRefusals = []
    waitHeldStarts = []
    if (plan.projects.length) await carryOut(plan).catch(() => 0)
    d.setHold(false)
  }

  // A project of the plan that didn't carry on: said in its chat, and its orchestrator is told which paused work it
  // has to check (it carries it on, or tells the user). Never throws: one that can't be told doesn't stop the rest.
  async function tellNotResumed(listed: ResumePlanProject, why: string): Promise<void> {
    const left = withoutStopped(d, listed)
    const tasks = left.interrupted.map((a) => a.task?.trim()).filter((t): t is string => !!t)
    const what = tasks.length ? ` Paused helpers that may not have carried on: ${tasks.map((t) => `“${t}”`).join(', ')}.` : ''
    try {
      d.notice?.(listed.projectId, `${why}${what}`, 'error')
    } catch {
      // Only a note.
    }
    if (!left.orchestratorWasBusy && !tasks.length && !left.yourMessage) return
    try {
      await d.openChat(listed.projectId)
      await d.sendMessage(
        listed.projectId,
        `${NOT_RESUMED_LABEL} ${why}${what} Check where this project's paused work stands (list_threads) and carry on what still needs doing; a helper the user stopped stays stopped.`
      )
    } catch (e) {
      d.log?.(`[pause] Couldn't tell ${listed.projectId}'s orchestrator what didn't carry on: ${(e as Error)?.message ?? e}`)
    }
  }

  // Start each orchestrator in the plan, send its message, show the note.
  // `saved`: the plan is the one on disk (after a restart, or the held one). It stays there until it has been carried
  // out, one project at a time (the review's C-R4): each entry is marked as tried before it starts and removed once it
  // is done, so a crash part-way loses nothing and never runs an entry twice: one already tried by an earlier start is
  // listed for its orchestrator instead. One project that fails doesn't stop the rest (C-R11); each failure is told
  // to its project in plain words.
  async function carryOut(plan: ResumePlan, o: { saved?: boolean } = {}): Promise<number> {
    let sent = 0
    const known = new Set(d.projects().map((p) => p.id))
    // What is still to do, written back as each entry is done (only while no new pause has begun: its own plan wins).
    let remaining = plan.projects
    let cleared = false
    const persist = (starts = plan.starts) => {
      if (!o.saved || cleared || state.phase !== 'none' || fast) return
      const left = { ...plan, projects: remaining, starts: starts?.length ? starts : undefined }
      const done = !left.projects.length && !left.starts?.length
      try {
        d.writePlan(done ? null : left)
        cleared = done
      } catch (e) {
        d.log?.(`[pause] Couldn't save what is left of the resume plan: ${(e as Error)?.message ?? e}`)
      }
    }
    const drop = (projectId: string) => {
      remaining = remaining.filter((p) => p.projectId !== projectId)
      persist()
    }
    for (const listed of plan.projects) {
      if (!known.has(listed.projectId)) {
        drop(listed.projectId)
        continue
      }
      // Tried by an earlier start that didn't finish it (Evani.App closed part-way): not started again, which could
      // start its helpers twice; its orchestrator is told what may not have carried on.
      if (o.saved && listed.attemptedAt) {
        drop(listed.projectId)
        await tellNotResumed(listed, 'Evani.App closed while it was carrying this project’s paused work on, so it didn’t start it a second time.')
        continue
      }
      if (o.saved) {
        remaining = remaining.map((p) => (p.projectId === listed.projectId ? { ...p, attemptedAt: d.now() } : p))
        persist()
      }
      try {
        // Each paused worker: resumed with its context, or carried on by a fresh one (never one a Stop holds).
        const p = await prepareWorkers(d, plan, listed)
        const message = messageFor(plan, p)
        // Nothing to carry on: reopened without starting a session (it starts with its next message).
        await d.openChat(p.projectId, message ? undefined : { idle: true })
        // A helper stopped while its orchestrator was being opened is left out too.
        const now = withoutStopped(d, p)
        const final = now === p ? message : messageFor(plan, now)
        if (final) {
          await d.sendMessage(now.projectId, final)
          sent++
        }
        if (d.notice) {
          const note = resumeNotice(plan, now)
          d.notice(now.projectId, note.text, note.tone)
        }
      } catch (e) {
        const why = (e as Error)?.message ?? String(e)
        d.log?.(`[pause] Couldn't carry on ${listed.projectId} after the restart: ${why}`)
        await tellNotResumed(listed, `Evani.App couldn’t carry it on by itself: ${why}.`)
      } finally {
        drop(listed.projectId)
      }
    }
    // What was asked for while the pause was pending (ResumePlan.starts): each once, after the resumes. Taken off the
    // saved plan first, so a crash part-way never starts one twice.
    persist([])
    for (const s of plan.starts ?? []) {
      try {
        await d.runStart?.(s)
      } catch {
        // One that couldn't go doesn't stop the rest.
      }
    }
    return sent
  }

  // After a restart: carry out the saved plan, once, then lift the queue's
  // hold so held messages follow. Returns how many messages were sent.
  // The hold is lifted however that ends: a step that throws (a chat that can't open)
  // still lifts it, and one that never finishes lifts it after resumeHoldMs, the rest
  // carrying on behind it. Before, either left "Evani.App is restarting" in every chat,
  // holding your own messages, until the next restart.
  let carrying = false // the saved plan is being carried out (resume)
  async function resume(): Promise<number> {
    // The plan on disk now is this fast pause's own checkpoint: not for now.
    if (fast || state.phase === 'held') return 0
    // (Not while a new update is already waiting or starting, or on hold.)
    const lift = () => {
      if (state.phase === 'none') d.setHold(false)
    }
    let cancelLimit: (() => void) | null = null
    let mine = false
    try {
      const saved = d.readPlan()
      if (!saved) return 0
      // The update failed (rolled back, or didn't finish), or was on hold when Evani.App
      // closed: nothing unpauses; the owner's orchestrator is told, to fix it.
      const owner = d.holdOwner?.() ?? null
      const hold = owner ? holdOnStart(saved, d.lastFailure?.()) : null
      if (owner && hold) {
        await enterHold(saved, hold, owner)
        return 0
      }
      // Carried out once: the saved plan loses each entry as it is done (carryOut `saved`), so a failure or a crash
      // part-way keeps the rest (the review's C-R4); within this run it is never started twice.
      if (carrying) return 0
      carrying = mine = true
      const limitMs = d.resumeHoldMs ?? RESUME_HOLD_MS
      cancelLimit = (d.after ?? later)(limitMs, () => {
        cancelLimit = null
        if (state.phase !== 'none') return
        d.log?.(`[pause] Carrying out the resume plan is taking over ${Math.round(limitMs / 1000)} s: held messages go now; the rest of the plan carries on.`)
        lift()
      })
      return await carryOut(saved, { saved: true })
    } catch (e) {
      d.log?.(`[pause] Carrying out the resume plan stopped: ${(e as Error)?.message ?? e}. Held messages go now.`)
      throw e
    } finally {
      if (mine) carrying = false
      cancelLimit?.()
      lift()
    }
  }

  // The launch hold with nothing lifting it (resume never ran: the start never counted as healthy):
  // lifted, unless a pause is under way or on hold. True if it was lifted.
  function releaseLaunchHold(): boolean {
    if (fast || state.phase !== 'none') return false
    d.log?.('[pause] The hold from the restart was still on with no resume running: lifted, so messages go.')
    d.setHold(false)
    return true
  }

  // Evani.App is quitting some other way in the middle of a pause (Windows
  // shutting down or signing out, Quit in the tray): save a plan from what's
  // known, so the next start picks the work up. Synchronous, as the process
  // may not get another chance. Returns whether it saved one.
  function saveOnExit(): boolean {
    const pausing = state.phase === 'waiting' || state.phase === 'pausing' || state.phase === 'stuck'
    if (!pausing && !(state.phase === 'updating' && !planSaved)) return false
    stop()
    if (fast) {
      // The fast pause's checkpoint, as things stand (sessions not closed yet count as forced).
      const f = fast
      f.done = true
      try {
        d.writePlan({ ...checkpoint(f), source: 'shutdown' })
        planSaved = true
        return true
      } catch {
        return false
      }
    }
    const before = state.summary ?? pausedSummary ?? summary()
    try {
      d.writePlan(withYours(withHeld(withWaitRefusals(buildPlan({ now: d.now(), mode: 'now', resumeWork, projects: d.projects(), chats: d.chats(), summary: before, held: d.held(), source: 'shutdown', jobPaused: d.jobPaused, stopped: d.stopped })), held)))
      planSaved = true
      return true
    } catch {
      return false
    }
  }

  // You sent this project's orchestrator a message during the pause (your choice: nothing held it).
  // Its turn is waited for like any other, and the plan says to carry it out after the restart.
  function yourMessage(projectId: string): void {
    const phase = state.phase
    // Not paused, or waiting for work to finish (its steps run, and the update waits for that turn).
    if (phase === 'none' || phase === 'waiting') return
    if (phase === 'held') {
      if (!held || held.hold?.ownerProjectId === projectId) return // the project fixing the update runs as usual
      yours.add(projectId)
      held = withYours(held)
      try {
        d.writePlan(held)
      } catch {
        // Kept here: the next write carries it.
      }
      return
    }
    yours.add(projectId)
    const f = fast
    if (f && !f.done) {
      // Its session counts as running again (your message opened it, or steered it on): closed at its turn's safe point like the rest.
      if (!f.chats.some((c) => c.projectId === projectId && c.connected)) {
        f.chats = [...f.chats.filter((c) => c.projectId !== projectId), { projectId, connected: true, busy: true }]
      }
      const u = f.units.get(projectId)
      if (!u) f.units.set(projectId, { state: 'running', steps: [], finished: [] })
      else u.state = 'running' // a close under way finishes without settling it; steps already cut off are kept
      saveCheckpoint(f)
      return
    }
    // The plan is final and Evani.App is closing (Send now): the plan says so.
    if (lastPlan) {
      lastPlan = withYours(lastPlan)
      try {
        d.writePlan(lastPlan)
      } catch {
        // The plan already written still resumes the project's work.
      }
    }
  }

  return { begin, cancel, force, keepWaiting, stopNow, resume, resumeHeld, releaseLaunchHold, saveOnExit, yourMessage, state: () => state, summary, held: () => held }
}

export type PauseController = ReturnType<typeof createPauseController>
