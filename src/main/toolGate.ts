// The safe point for Restart & update's pause (pause.ts). Every orchestrator
// and every worker agent runs its steps (tool calls) through Claude Code's
// hooks (orchestrator.ts adds this one), so Evani.App knows which steps are
// running right now, and can close the gate:
//
//   closed  Every new step is refused, with a message telling the agent that
//           Evani.App is pausing for an update: stop, and say where you got to.
//           Steps already running finish normally (a file being written is
//           written completely; a build runs to the end). Workers refused a
//           step are remembered: they were paused, not finished (pause.ts).
//   safe    The gate is closed and no step is running anywhere: stopping
//           everything now cuts nothing off half-way.
//   notes   Long workers (src/shared/shrink.ts) get a different refusal:
//           write a short handoff note as your final reply, so a fresh
//           worker can carry on later without reloading everything.
//
// A usage pause (usagePause.ts) closes it for one account's projects only,
// with its own reason. Pausing one job (jobPause.ts) refuses only that
// worker's steps (and SendMessage to it), so everything else carries on.
// An update on hold (pause.ts) keeps it closed but lets one project through
// (Evani.App's own, whose orchestrator fixes the update), except its paused workers.
//
//   waiting  Restart & update's "Wait until finished" (pause.ts): the gate is
//            open, so turns and steps already running finish by themselves,
//            but nothing new starts: starting an agent (Agent, Task,
//            run_worker_on_account), reviving a finished one with SendMessage,
//            and a new turn (any step after its turn ended, or of an
//            orchestrator that was idle when the wait began: a worker's report
//            starts one) are refused with WAIT_DENY_REASON. Your own message's
//            turn runs (letTurn). Refusals are remembered (waitRefused) so the
//            resume plan picks that work up after the restart.
//   held starts  A helper the orchestrator tried to start while waiting (Agent,
//            Task, run_worker_on_account; Claude or Codex) shows in that project's
//            held list ("Helper waiting for the update: <task>"). Left alone, it
//            starts after the restart (the resume plan names it). Send now
//            (startNow) lets exactly that one launch through, once: matched to
//            the project and its description (or, if the orchestrator words it
//            differently, the only one it was told to start); every other new
//            start is still refused, and the plan doesn't start it again.
//
// Plain logic with no Electron imports, so tests/pause.test.mjs runs it in Node.

import { NOTE_REQUEST } from '../shared/shrink'

// Starting another agent returns at once (they run in the background), and
// questions for you (and request_tab's cards) are ended by the pause itself (askUserTool.ts), so neither
// counts as a step still running.
const NOT_A_STEP = new Set(['Agent', 'Task', 'mcp__vibedeck__ask_user', 'mcp__vibedeck__request_tab', 'mcp__vibedeck__restart_and_update', 'mcp__vibedeck__pause_and_quit'])

export const PAUSE_DENY_REASON =
  'Evani.App is pausing all work to restart (for its update) or to close, so this step was not run (helpers with a session of their own keep running through an update; this chat and the helpers inside it wait). ' +
  "Don't start anything else and don't retry it. End your turn now with one short line saying where you got to; " +
  'you will be resumed when Evani.App starts again and can carry on from there.'

// Automatic accounts (usagePause.ts failover): the work moves to another account
// with usage left instead of pausing, and carries on there in a moment.
export const SWITCH_DENY_REASON =
  'Evani.App is moving this project to another account that has usage left, so this step was not run. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line saying where you got to; " +
  'you will be resumed on the other account in a moment, with this conversation, and can carry on from there.'

// The same for a usage pause (usagePause.ts): Evani.App stays open.
export const USAGE_DENY_REASON =
  'Evani.App is pausing all work because the plan usage limit is nearly used up, so this step was not run. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line saying where you got to; " +
  'you will be resumed once the limit has reset and can carry on from there.'

// The same when you pause a project's work yourself (workPause.ts).
export const USER_PAUSE_DENY_REASON =
  'The user paused the work in this project, so this step was not run. Nothing is cancelled. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line saying where you got to; " +
  'you will be resumed when the user presses Resume and can carry on from there.'

// When you pause just one job (jobPause.ts): only that worker's steps are refused.
export const JOB_PAUSE_DENY_REASON =
  'The user paused this job (only this one; the rest of the work carries on), so this step was not run. Nothing is cancelled and nothing failed. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line that starts with \"Paused by the user:\" and says where you got to; " +
  'you will get a message to carry on from there when the user presses Resume.'

// The orchestrator messaging a job you paused (SendMessage would resume it).
export const PAUSED_JOB_SEND_REASON =
  'The user paused that job, so this message was not sent and the job was not resumed. Nothing is cancelled and it has not failed. ' +
  "Don't message it, wait for it or start it again; carry on with anything else. Evani.App will tell you when the user resumes it."

// The same two when the orchestrator paused the job itself (thread_pause, ORCH-36): its words never say the user did it
// (2026-11-18: a thread the orchestrator paused on a load census read "Paused by the user", and the tools then treated
// it as the owner's pause).
export const ORCH_JOB_PAUSE_DENY_REASON =
  'The orchestrator paused this job (only this one; the rest of the work carries on), so this step was not run. Nothing is cancelled and nothing failed. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line that starts with \"Paused by the orchestrator:\" and says where you got to; " +
  'you will get a message to carry on from there when it is resumed.'
export const ORCH_PAUSED_JOB_SEND_REASON =
  'You paused that job (thread_pause), so this message was not sent and the job was not resumed. Nothing is cancelled and it has not failed. ' +
  "Don't message it, wait for it or start it again; thread_resume carries it on from where it was."
// The same two while the owner moves the job to his other PC (docs/job-handoff.md): it stops at the end of its step.
export const HANDOFF_JOB_PAUSE_DENY_REASON =
  'The owner is moving this job to his other PC, so this step was not run. Nothing is cancelled and nothing failed. ' +
  "Don't start anything else and don't retry it. End your turn now with one short line that starts with \"Paused to move:\" and says where you got to; " +
  'you will carry on from exactly there, on the other PC or here.'
export const HANDOFF_PAUSED_JOB_SEND_REASON =
  'The owner is moving that job to his other PC, so this message was not sent. Nothing is cancelled and it has not failed. ' +
  "Don't message it, wait for it or start it again or a replacement; carry on with anything else. Evani.App will tell you where it carries on."

// Restart & update failed and is on hold (pause.ts): only the orchestrator of
// Evani.App's own project runs, to fix it. Its paused workers stay paused.
export const HOLD_WORKER_REASON =
  "Evani.App's update is on hold while a problem with it is fixed, and this worker stays paused until the update has gone through, so this step was not run. " +
  "Don't start anything else and don't retry it. End your turn now with one short line saying where you got to; you will be resumed after the update."
export const HOLD_SEND_REASON =
  "That worker stays paused until Evani.App's update has gone through, so this message was not sent and it was not resumed. " +
  'Fix the update problem yourself or with a new worker, then call restart_and_update again; the paused workers carry on after the update.'

// "Wait until finished" (pause.ts): running work finishes, nothing new starts.
export const WAIT_DENY_REASON =
  'Evani.App is about to restart for its update and is waiting for running work to finish; nothing new starts until after the restart, so this was not run. ' +
  "Don't retry it and don't start anything else. End your turn now with one short line saying what you'll do next; " +
  'you will be resumed after the restart and can carry on from there.'

// The update pause's state, for any engine (the one source: Claude's refusals above, and the
// OpenAI chat's tool results and messages: codexOrchestratorTools.ts, chat.ts). `code` is the
// machine-readable form of the refusal reason; `rule` is the queue's own rule (heldLabels.ts).
export type GateCode = 'update-wait' | 'update-pause' | 'update-hold' | 'usage-pause' | 'account-switch' | 'user-pause' | 'job-pause'
export const YOURS_SEND_NOW_RULE = "The user's own messages still send now; automatic messages (workers' reports, scheduled steps) wait until Evani.App is back."
export interface GatePauseState {
  paused: boolean
  code?: GateCode
  why?: string // the refusal reason, word for word
  blocked?: string // what can't start now
  rule?: string // what still goes
}
const CODE_OF: [string, GateCode][] = [
  [WAIT_DENY_REASON, 'update-wait'],
  [PAUSE_DENY_REASON, 'update-pause'],
  [HOLD_WORKER_REASON, 'update-hold'],
  [HOLD_SEND_REASON, 'update-hold'],
  [USAGE_DENY_REASON, 'usage-pause'],
  [SWITCH_DENY_REASON, 'account-switch'],
  [USER_PAUSE_DENY_REASON, 'user-pause'],
  [JOB_PAUSE_DENY_REASON, 'job-pause'],
  [PAUSED_JOB_SEND_REASON, 'job-pause'],
  [ORCH_JOB_PAUSE_DENY_REASON, 'job-pause'],
  [ORCH_PAUSED_JOB_SEND_REASON, 'job-pause'],
  [HANDOFF_JOB_PAUSE_DENY_REASON, 'job-pause'],
  [HANDOFF_PAUSED_JOB_SEND_REASON, 'job-pause']
]
// A refusal reason's code (null: not one of the gate's own).
export function gateCode(reason: unknown): GateCode | null {
  const text = String(reason ?? '')
  return CODE_OF.find(([r]) => text.includes(r))?.[1] ?? null
}
// The note an OpenAI orchestrator gets with its messages and tool results while Evani.App waits to
// restart for its update (it gets no hook-added context, so this is how it knows): paused, why,
// what's held, the user's-messages rule, and the one held start the user chose to start now.
// A worker (`role` 'worker') gets the short form: finish the task it is on.
export function pauseNoteOf(s: GatePauseState, held: Pick<HeldStart, 'task' | 'sentNow' | 'startedNow'>[] = [], role: 'orchestrator' | 'worker' = 'orchestrator'): string | null {
  if (!s.paused || !s.code?.startsWith('update')) return null
  if (role === 'worker')
    return s.code === 'update-wait'
      ? `[Evani.App update pause: ${s.code}] Evani.App is about to restart for its update and is waiting for running work to finish. Finish the task you are on and report as usual; anything new waits until after the restart.`
      : `[Evani.App update pause: ${s.code}] ${s.why}`
  const waiting = held.filter((h) => !h.sentNow && !h.startedNow).map((h) => `"${h.task}"`)
  const now = held.filter((h) => h.sentNow && !h.startedNow).map((h) => `"${h.task}"`)
  return [
    `[Evani.App update pause: ${s.code}] ${s.why}`,
    s.blocked ? `Held until after the restart: ${s.blocked}` : '',
    waiting.length ? `Helpers already held, started once after the restart (or as soon as the update is cancelled): ${waiting.join(', ')}. Don't start them again now.` : '',
    now.length ? `The user chose to start ${now.join(', ')} now: start that one helper now, once, with the same call as before; Evani.App lets that one launch through.` : '',
    s.rule ?? '',
    "If the user asks you to start or launch something now, tell them plainly it is held until Evani.App has restarted for its update (or the update is cancelled), and that it will start then."
  ]
    .filter(Boolean)
    .join(' ')
}

// Starting another agent: refused while waiting (a new start, not running work).
// Stage 6 T8: run_worker, the one start tool on every engine, is the same launch by its other name.
const STARTS_AN_AGENT = new Set(['Agent', 'Task', 'mcp__vibedeck__run_worker_on_account', 'mcp__vibedeck__run_worker'])
// A launch tool by any of its names (the OpenAI chat's `run_worker` alias is run_worker_on_account).
export const isLaunchTool = (tool: unknown): boolean => STARTS_AN_AGENT.has(String(tool ?? '')) || String(tool ?? '') === 'mcp__vibedeck__run_worker'
// Set on a step by the OpenAI chat's own preToolUse check of a launch that Evani.App's own tool call
// gates again (codexOrchestratorTools.ts call): the wait's launch rules act there, once, so a Send
// now pass isn't used up by the first check and the same launch refused by the second.
export const GATED_IN_CALL = 'evani_gated_in_call'
// The OpenAI chat's preToolUse step (codexChat.ts): a launch through Evani.App's own tool is marked.
export function markGatedInCall<T extends { tool_name?: unknown }>(step: T): T {
  const tool = String(step?.tool_name ?? '')
  return isLaunchTool(tool) && tool.startsWith('mcp__vibedeck__') ? { ...step, [GATED_IN_CALL]: true } : step
}
const ON_ACCOUNT = 'mcp__vibedeck__run_worker_on_account'

// A helper launch the wait held (shown in the held list until it starts or the wait ends).
export interface HeldStart {
  id: string
  projectId: string
  task: string // its description, as the orchestrator wrote it
  worker: string // its subagent_type ('' if none)
  tool: 'agent' | 'account' // the Agent/Task tool, or run_worker_on_account
  at: number
  sentNow?: boolean // the user chose Send now: its launch may go through (until the wait ends)
  startedNow?: boolean // and it did: the launch went through the gate
}

// A launch let through may be retried once with the other tool (account routing redirects it) this soon after.
const FOLLOW_MS = 2 * 60_000

// A launch's task in words: its description; without one, its prompt's first words, or the
// worker's name, so two can be told apart.
function taskOf(input: any): string {
  const described = String(input?.description ?? '').trim()
  if (described) return described
  const words = String(input?.prompt ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length) return `${words.slice(0, 8).join(' ')}${words.length > 8 ? '…' : ''}`
  const worker = String(input?.subagent_type ?? '').trim()
  return worker ? `${worker} helper` : 'a helper'
}

const normTask = (s: unknown) =>
  String(s ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()

// A task's telling words (4 letters or more), to match a launch worded differently.
const wordsOf = (s: unknown): string[] => normTask(s).match(/[\p{L}\p{N}]{4,}/gu) ?? []

// Said to the orchestrator when you click Send now on a held helper: start that one now.
export function startNowMessage(s: Pick<HeldStart, 'task' | 'worker' | 'tool'>): string {
  const how = s.tool === 'account' ? 'run_worker_on_account' : 'the Agent tool'
  return (
    `[Started now by the user] Evani.App is still waiting to restart for its update, but the user chose to start the helper "${s.task}" now. ` +
    `Start it again now, once, with the same call as before (${how}${s.worker ? `, ${s.worker}` : ''}, description "${s.task}"): Evani.App lets that one launch through. ` +
    "Start nothing else: other new helpers still wait until after the restart. The update waits for this helper to finish, and it won't be started again after the restart."
  )
}

// What a long worker's next step is refused with: write the handoff note.
export const NOTE_DENY_REASON = NOTE_REQUEST

// A worker's step whose agent Claude Code no longer runs (stopped with TaskStop, which sends no
// SubagentStop; ended; or cut off with its session) can never finish: no PostToolUse comes for
// it. Such a step is dropped once it's this old (a fresh worker's first steps may reach the
// gate a moment before Claude Code reports its task), so it never holds up a pause.
export const ENDED_AGENT_GRACE_MS = 5_000

export interface GateStep {
  projectId: string
  agentId: string // 'orchestrator' or Claude Code's agent id
  toolUseId: string
  toolName: string
  toolInput: unknown
  since: number
}

// While Restart & update builds Evani.App from its own folder (the build before the pause, or the last check once the
// gate has closed), a hosted helper's git step that would change that folder waits: it is refused with these words, and
// once Evani.App is back it runs it again (during the restart itself every hosted step waits for the guard anyway).
export const UPDATE_BUILD_HOLD =
  "Evani.App is building its update from this folder right now, so this git step (merge, commit, rebase, reset, checkout, pull, stash) waits. Don't change the folder's git state for now: carry on with other work and run this step again in a few minutes, once Evani.App is back."
const GIT_CHANGES = /\bgit\b[^|;&\n]*\b(merge|commit|rebase|cherry-pick|reset|checkout|switch|pull|stash|am|revert|restore|apply)\b/i
export function buildHoldWords(projectId: string, agentId: string, input: any, o: { hosted: (id: string) => boolean; building: () => boolean; folderOf: (projectId: string) => string | undefined; isOwnFolder: (folder: string) => boolean }): string | null {
  if (!o.hosted(agentId) || !o.building()) return null
  const tool = String(input?.tool_name ?? '')
  if (!/^(Bash|PowerShell|shell|exec_command|local_shell)$/i.test(tool) && !/command/i.test(String(input?.tool_input?.type ?? ''))) return null
  const command = String(input?.tool_input?.command ?? input?.tool_input?.cmd ?? '')
  if (!GIT_CHANGES.test(command)) return null
  const folder = o.folderOf(projectId)
  return folder && o.isOwnFolder(folder) ? UPDATE_BUILD_HOLD : null
}

export function createToolGate(now: () => number = Date.now) {
  const running = new Map<string, GateStep>() // by tool_use_id
  let queuedCheck: ((toolUseId: string) => boolean) | null = null // steps still waiting in the computer queue
  const denied = new Set<string>() // projects where the closed gate refused a step
  const deniedAgents = new Set<string>() // workers whose step the closed gate refused (they were paused, not finished)
  let closed = false
  const closedFor = new Map<string, string>() // projects closed on their own (a usage pause), with the reason
  const noteAgents = new Set<string>() // long workers asked for a handoff note
  // Single jobs you paused (jobPause.ts): agent id -> its project. Only their
  // own steps are refused; the orchestrator and every other job carry on.
  const jobs = new Map<string, string>()
  const jobRefused = new Set<string>() // paused jobs the gate refused a step (they're pausing, not finishing)
  const jobsByOrchestrator = new Set<string>() // paused jobs the orchestrator paused (thread_pause), not the user
  const jobsByHandoff = new Set<string>() // paused jobs being moved to the owner's other PC (jobHandoff.ts)
  const jobPauseWords = (agentId: string): string => (jobsByHandoff.has(agentId) ? HANDOFF_JOB_PAUSE_DENY_REASON : jobsByOrchestrator.has(agentId) ? ORCH_JOB_PAUSE_DENY_REASON : JOB_PAUSE_DENY_REASON)
  // Restart & update: helpers on the helper host keep running through the restart (helperHost.ts), so the closed gate
  // lets their own steps through. Null: none (every other pause, or no host).
  let survivors: ((projectId: string, agentId: string) => boolean) | null = null
  // While Restart & update builds or checks Evani.App's own folder, a hosted helper's git step that changes it (a merge, a
  // commit) waits (pauseControl.ts sets it): its words, or null.
  let buildHold: ((projectId: string, agentId: string, input: any) => string | null) | null = null
  // An update on hold: this project runs while the gate is closed, except these paused workers.
  let exempt: string | null = null
  const exemptHeld = new Set<string>()
  // "Wait until finished": running work finishes, nothing new starts.
  let waiting = false
  let waitLive: ((projectId: string, agentId: string) => boolean) | null = null // is this agent still running its turn?
  const ended = new Set<string>() // `${projectId}\n${agentId}`: its turn is over (or was idle when the wait began)
  const waitRefused = new Map<string, { projectId: string; agentId: string }>() // refused while waiting, by key
  // Orchestrators mid-turn when you wrote to them: your message may be their next turn, so the
  // Stop that ends the current one doesn't close it (letTurn).
  const yoursNext = new Set<string>()
  // Held starts (helpers the wait refused to launch), by id, kept until the next wait begins
  // (pause.ts reads them into the plan after the wait ends). Shown only while waiting.
  const held = new Map<string, HeldStart>()
  let heldN = 0
  // Orchestrators refused something other than a launch in a running turn (a new turn, a
  // revival): the plan carries their turn on whatever Send now does.
  const turnRefused = new Set<string>()
  // Send now: one launch each may go through (by held start id), with when it was granted.
  const passes = new Map<string, { s: HeldStart; at: number }>()
  // Launches let through: one retry with the other tool (account routing redirects it) may follow.
  const used = new Map<string, { s: HeldStart; launched: string; tool: 'agent' | 'account'; at: number; followed: boolean }>()
  // run_worker_on_account let through: its own pause check (pauseGateCore.ts) lets it start too.
  const grants: { projectId: string; task: string; at: number }[] = []
  let heldListener: ((projectId: string) => void) | null = null
  // Is this worker still run by Claude Code (pauseControl.ts: its live tasks)? null: not known.
  let liveCheck: ((projectId: string, agentId: string) => boolean) | null = null
  // Drop the steps of workers that aren't running any more (ENDED_AGENT_GRACE_MS).
  function pruneEnded(): void {
    if (!liveCheck) return
    const t = now()
    for (const [id, step] of running) {
      if (step.agentId === 'orchestrator' || t - step.since < ENDED_AGENT_GRACE_MS) continue
      let live = true
      try {
        live = liveCheck(step.projectId, step.agentId)
      } catch {
        // Not known: kept.
      }
      if (!live) running.delete(id)
    }
  }
  const heldChanged = (projectId: string) => {
    try {
      heldListener?.(projectId)
    } catch {
      // The held list's refresh mustn't break the gate.
    }
  }
  const key = (projectId: string, agentId: string) => `${projectId}\n${agentId}`
  const isClosed = (projectId: string) => (closed && projectId !== exempt) || closedFor.has(projectId)
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

  function finish(toolUseId: string | undefined): void {
    if (toolUseId) running.delete(toolUseId)
  }

  // A step the pause declined after it started (its permission question): it's
  // over, and its worker was paused, like one whose step the gate refused.
  function refuse(toolUseId: string): void {
    const step = running.get(toolUseId)
    if (step && step.agentId !== 'orchestrator') deniedAgents.add(step.agentId)
    running.delete(toolUseId)
  }

  // A hook event from a project's orchestrator or one of its agents. Returns
  // the hook's reply ({} or a PreToolUse "deny").
  function hook(projectId: string, input: any): object {
    const event: string = input?.hook_event_name
    const agentId: string = input?.agent_id || 'orchestrator'
    if (event === 'PreToolUse') {
      const held = buildHold?.(projectId, agentId, input)
      if (held) return deny(held)
      // A job you paused: refused before anything else, with its own reason.
      if (jobs.get(agentId) === projectId) {
        jobRefused.add(agentId)
        return deny(jobPauseWords(agentId))
      }
      // SendMessage to a job you paused would resume it: only Resume does that.
      if (input?.tool_name === 'SendMessage') {
        const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '')
        if (to && jobs.get(to) === projectId) return deny(jobsByHandoff.has(to) ? HANDOFF_PAUSED_JOB_SEND_REASON : jobsByOrchestrator.has(to) ? ORCH_PAUSED_JOB_SEND_REASON : PAUSED_JOB_SEND_REASON)
      }
      // On hold: the paused workers stay paused (their own steps, and SendMessage to them).
      if (closed && projectId === exempt) {
        if (exemptHeld.has(agentId)) {
          deniedAgents.add(agentId)
          return deny(HOLD_WORKER_REASON)
        }
        if (input?.tool_name === 'SendMessage') {
          const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '')
          if (to && exemptHeld.has(to)) return deny(HOLD_SEND_REASON)
        }
      }
      if (isClosed(projectId) && !(closed && !closedFor.has(projectId) && agentId !== 'orchestrator' && survivors?.(projectId, agentId))) {
        denied.add(projectId)
        if (agentId !== 'orchestrator') deniedAgents.add(agentId)
        if (noteAgents.has(agentId)) return deny(NOTE_DENY_REASON)
        return deny(closed ? PAUSE_DENY_REASON : (closedFor.get(projectId) ?? PAUSE_DENY_REASON))
      }
      // Waiting for running work to finish: nothing new starts (no agent, no revived
      // agent, no new turn); the steps of turns already running go on.
      if (waiting && startsSomething(projectId, agentId, input)) {
        const tool = String(input?.tool_name ?? '')
        const launch = STARTS_AN_AGENT.has(tool) && agentId === 'orchestrator'
        // The OpenAI chat's first check of a launch its own tool call gates again: decided there, once.
        if (launch && input?.[GATED_IN_CALL] === true) {
          // (Not held, no pass taken: Evani.App's call holds it, or lets the Send now one through.)
        } else if (launch && takePass(projectId, tool, input?.tool_input)) {
          // (Not a running step: Agent returns at once; run_worker_on_account is tracked below.)
        } else {
          if (launch) holdStart(projectId, tool, input?.tool_input)
          noteRefused(projectId, agentId, launch && !ended.has(key(projectId, agentId)))
          return deny(WAIT_DENY_REASON)
        }
      }
      const id = input?.tool_use_id
      if (id && !NOT_A_STEP.has(input?.tool_name)) {
        running.set(id, { projectId, agentId, toolUseId: id, toolName: String(input.tool_name || ''), toolInput: input.tool_input, since: now() })
      }
    } else if (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'PermissionDenied') {
      finish(input?.tool_use_id)
    } else if (event === 'Stop' || event === 'SubagentStop') {
      // That turn (or agent) has ended: nothing of its is still running.
      for (const [id, step] of running) if (step.projectId === projectId && step.agentId === agentId) running.delete(id)
      // While waiting, its next step would belong to a new turn (unless that turn is your message's).
      if (waiting) {
        const k = key(projectId, agentId)
        if (yoursNext.has(k)) yoursNext.delete(k)
        else ended.add(k)
      }
    }
    return {}
  }

  // While waiting: would this step start something new?
  function startsSomething(projectId: string, agentId: string, input: any): boolean {
    const tool = String(input?.tool_name ?? '')
    if (STARTS_AN_AGENT.has(tool)) return true
    if (ended.has(key(projectId, agentId))) return true
    if (tool === 'SendMessage') {
      const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '')
      // A message to an agent still running its turn joins that turn; one that has ended would start again.
      if (to && waitLive && !waitLive(projectId, to)) return true
    }
    return false
  }

  // Refused while waiting (by this gate, or QQloop's round): picked up after the restart.
  // `launchOnly`: only a helper launch in a turn that was running (a held start, which Send now may start).
  function noteRefused(projectId: string, agentId: string, launchOnly = false): void {
    denied.add(projectId)
    if (agentId !== 'orchestrator') deniedAgents.add(agentId)
    const k = key(projectId, agentId)
    waitRefused.set(k, { projectId, agentId })
    if (!launchOnly) turnRefused.add(k)
  }

  const familyOf = (tool: string): 'agent' | 'account' => (tool === ON_ACCOUNT || tool === 'mcp__vibedeck__run_worker' ? 'account' : 'agent')

  function pauseState(projectId: string): GatePauseState {
    const why = !isClosed(projectId) ? (waiting ? WAIT_DENY_REASON : null) : closed && projectId !== exempt ? PAUSE_DENY_REASON : (closedFor.get(projectId) ?? PAUSE_DENY_REASON)
    if (!why) return { paused: false }
    const code = gateCode(why) ?? 'update-pause'
    return {
      paused: true,
      code,
      why,
      blocked:
        code === 'update-wait'
          ? 'starting any helper or worker (run_worker, run_worker_on_account, the Agent tool) and reviving a finished one; work already running finishes.'
          : 'every new step.',
      rule: YOURS_SEND_NOW_RULE
    }
  }

  // The orchestrator's helper launch was refused while waiting: it shows in the held list
  // (once per helper: a retry of the same one updates it).
  function holdStart(projectId: string, tool: string, input: any): void {
    const worker = String(input?.subagent_type ?? '').trim()
    const task = taskOf(input)
    // One you already started with Send now, tried again: it ran, so it isn't held for after the restart.
    const started =
      [...held.values()].some((s) => s.projectId === projectId && s.startedNow && normTask(s.task) === normTask(task)) ||
      [...used.values()].some((u) => u.s.projectId === projectId && u.launched === normTask(task))
    if (started) return
    const same = [...held.values()].find((s) => s.projectId === projectId && !s.sentNow && !s.startedNow && normTask(s.task) === normTask(task))
    if (same) {
      same.worker = worker || same.worker
      same.tool = familyOf(tool)
    } else {
      const id = `held-${(++heldN).toString(36)}-${now().toString(36)}`
      held.set(id, { id, projectId, task, worker, tool: familyOf(tool), at: now() })
    }
    heldChanged(projectId)
  }

  // A launch while waiting: is it the one you chose to start now? Matched to the project and its
  // description, or (worded differently) the only pass this project has, if it's the same worker.
  // A launch let through may be followed once by the other tool (account routing redirects it).
  function takePass(projectId: string, tool: string, input: any): boolean {
    const t = now()
    // (A pass lasts until it's used or the wait ends: the orchestrator may be mid-step when you click.)
    const task = normTask(taskOf(input))
    const worker = String(input?.subagent_type ?? '').trim()
    const fam = familyOf(tool)
    const mine = [...passes.values()].filter((p) => p.s.projectId === projectId)
    // (Never a helper that is itself still waiting: that one waits for its own Send now.)
    const stillHeld = [...held.values()].some((s) => s.projectId === projectId && !s.sentNow && normTask(s.task) === task)
    // Worded differently: only if it shares a word with the chosen helper's task (an unrelated
    // helper of the same worker mustn't use its pass, or the chosen one would never start).
    const words = new Set(wordsOf(`${input?.description ?? ''} ${input?.prompt ?? ''}`))
    const pass =
      mine.find((p) => normTask(p.s.task) === task) ??
      (!stillHeld &&
      mine.length === 1 &&
      (!worker || !mine[0].s.worker || mine[0].s.worker === worker) &&
      wordsOf(mine[0].s.task).some((w) => words.has(w))
        ? mine[0]
        : undefined)
    if (pass) {
      passes.delete(pass.s.id)
      pass.s.startedNow = true
      used.set(pass.s.id, { s: pass.s, launched: task, tool: fam, at: t, followed: false })
      if (fam === 'account') grants.push({ projectId, task, at: t })
      // It started: if that was all the orchestrator was refused, the plan has nothing to carry on
      // for it, so the helper isn't started a second time after the restart.
      const k = key(projectId, 'orchestrator')
      const pending = [...held.values()].some((x) => x.projectId === projectId && !x.startedNow)
      if (!pending && !turnRefused.has(k)) waitRefused.delete(k)
      return true
    }
    const follow = [...used.values()].find(
      (u) => u.s.projectId === projectId && !u.followed && t - u.at <= FOLLOW_MS && u.tool !== fam && (u.launched === task || normTask(u.s.task) === task)
    )
    if (follow) {
      follow.followed = true
      if (fam === 'account') grants.push({ projectId, task, at: t })
      return true
    }
    return false
  }

  return {
    hook,
    finish,
    refuse,
    setClosed(on: boolean): void {
      // Closing after a wait keeps what the wait refused (pause.ts's plan needs it).
      if (on && !closed && !waiting) {
        denied.clear()
        deniedAgents.clear()
      }
      closed = on
    },
    isClosed: () => closed,
    // Restart & update's pause: helpers that keep running through the restart (helperHostLive.ts), or null.
    setSurvivors(fn: ((projectId: string, agentId: string) => boolean) | null): void {
      survivors = fn
    },
    setBuildHold(fn: ((projectId: string, agentId: string, input: any) => string | null) | null): void {
      buildHold = fn
    },
    // A Codex helper's step (its guard asks): held while the update reads Evani.App's folder, or null.
    buildHoldFor: (projectId: string, agentId: string, input: any): string | null => buildHold?.(projectId, agentId, input) ?? null,
    // Whether this helper's steps go on while the gate is closed for Restart & update (a Codex helper's own check asks).
    survives: (projectId: string, agentId: string): boolean => closed && !closedFor.has(projectId) && projectId !== exempt && !!survivors?.(projectId, agentId),
    // "Wait until finished" on (or off). `live`: is an agent still running its turn
    // (SendMessage to one that isn't would start it again)? `idle`: projects whose
    // orchestrator isn't mid-turn now (its next turn would be a new one).
    setWaiting(on: boolean, o: { live?: (projectId: string, agentId: string) => boolean; idle?: string[] } = {}): void {
      if (on) {
        if (!waiting) {
          denied.clear()
          deniedAgents.clear()
          ended.clear()
          yoursNext.clear()
          waitRefused.clear()
          turnRefused.clear()
          const before = new Set([...held.values()].map((s) => s.projectId))
          held.clear()
          passes.clear()
          used.clear()
          grants.length = 0
          for (const id of before) heldChanged(id)
        }
        waitLive = o.live ?? null
        for (const id of o.idle ?? []) ended.add(key(id, 'orchestrator'))
      } else {
        ended.clear()
        yoursNext.clear()
        waitLive = null
        // Nothing more goes through: held starts are the plan's now (they start after the restart).
        passes.clear()
        used.clear()
        grants.length = 0
      }
      const was = waiting
      waiting = on
      // The held list shows held starts only while waiting.
      if (was && !on) for (const id of new Set([...held.values()].map((s) => s.projectId))) heldChanged(id)
    },
    isWaiting: () => waiting,
    // The closed gate's own reason for this project (null: not closed for it).
    closedReason: (projectId: string): string | null => (!isClosed(projectId) ? null : closed && projectId !== exempt ? PAUSE_DENY_REASON : (closedFor.get(projectId) ?? PAUSE_DENY_REASON)),
    // The pause's state for this project, for any engine (GatePauseState).
    pauseState,
    // The note for an OpenAI orchestrator while Evani.App waits to restart (null otherwise).
    pauseNote: (projectId: string, role: 'orchestrator' | 'worker' = 'orchestrator'): string | null =>
      pauseNoteOf(pauseState(projectId), waiting ? [...held.values()].filter((h) => h.projectId === projectId) : [], role),
    // Your own message started (or steered) this orchestrator's turn: it runs while waiting.
    // Idle: its next turn is yours. Mid-turn: your message steers that turn or comes right after it,
    // so the Stop that ends the current turn doesn't close the next one.
    letTurn(projectId: string): void {
      if (!waiting) return
      const k = key(projectId, 'orchestrator')
      if (!ended.delete(k)) yoursNext.add(k)
    },
    noteRefused: (projectId: string, agentId: string): void => noteRefused(projectId, agentId),
    // What the wait refused (kept after it ends, until the next wait begins).
    waitRefused: (): { projectId: string; agentId: string }[] => [...waitRefused.values()],
    // The held list: helpers the wait held in this project, while it waits (not the ones started now).
    heldStarts: (projectId: string): HeldStart[] =>
      waiting ? [...held.values()].filter((s) => s.projectId === projectId && !s.sentNow && !s.startedNow).map((s) => ({ ...s })) : [],
    // Every held start of the last wait, started now or not (pause.ts puts them in the plan).
    heldForPlan: (): HeldStart[] => [...held.values()].map((s) => ({ ...s })),
    // Send now on a held start: let exactly that launch through, once (null if it's gone or
    // the wait is over). It counts as started only when the launch goes through (takePass);
    // if the wait ends first, the plan still starts it after the restart.
    startNow(projectId: string, id: string): HeldStart | null {
      const s = held.get(id)
      if (!waiting || !s || s.projectId !== projectId || s.sentNow || s.startedNow) return null
      s.sentNow = true
      passes.set(id, { s, at: now() })
      heldChanged(projectId)
      return { ...s }
    },
    // Its message couldn't be sent: back in the held list, as before.
    undoStartNow(id: string): void {
      const s = held.get(id)
      if (!s?.sentNow || s.startedNow) return
      s.sentNow = false
      passes.delete(id)
      waitRefused.set(key(s.projectId, 'orchestrator'), { projectId: s.projectId, agentId: 'orchestrator' })
      heldChanged(s.projectId)
    },
    // run_worker_on_account let through by Send now: its own pause check lets it start (once).
    takeGrant(projectId: string, task: string): boolean {
      const t = now()
      for (let i = grants.length - 1; i >= 0; i--) if (t - grants[i].at > FOLLOW_MS) grants.splice(i, 1)
      if (!waiting) return false
      const mine = grants.filter((g) => g.projectId === projectId)
      const g = mine.find((x) => x.task === normTask(task)) ?? (mine.length === 1 ? mine[0] : undefined)
      if (!g) return false
      grants.splice(grants.indexOf(g), 1)
      return true
    },
    // Told when a project's held starts change (the held list refreshes).
    onHeldChange(fn: ((projectId: string) => void) | null): void {
      heldListener = fn
    },
    // An update on hold: let `projectId` run while the gate is closed, except
    // `agents` (its paused workers). null: no project runs while it's closed.
    setHoldExempt(projectId: string | null, agents: string[] = []): void {
      exempt = projectId
      exemptHeld.clear()
      if (projectId) for (const a of agents) exemptHeld.add(a)
    },
    holdExempt: () => exempt,
    // Close (or open) the gate for some projects only (a usage pause), with its own reason.
    setClosedFor(projectIds: string[], on: boolean, reason = USAGE_DENY_REASON): void {
      for (const id of projectIds) {
        if (on) {
          closedFor.set(id, reason)
          denied.delete(id)
        } else closedFor.delete(id)
      }
    },
    isClosedFor: isClosed,
    // While closed, these long workers are refused with the handoff note request instead.
    askNotes(agentIds: string[]): void {
      for (const id of agentIds) noteAgents.add(id)
    },
    stopAskingNotes(agentIds?: string[]): void {
      if (!agentIds) noteAgents.clear()
      else for (const id of agentIds) noteAgents.delete(id)
    },
    // Steps still running (oldest first), in `projectIds` if given. Never a step of a worker
    // that has ended or was stopped (setLiveCheck).
    inFlight: (projectIds?: string[]): GateStep[] => {
      pruneEnded()
      return [...running.values()].filter((s) => (!projectIds || projectIds.includes(s.projectId)) && !queuedCheck?.(s.toolUseId)).sort((a, b) => a.since - b.since)
    },
    // A step that still waits in the computer queue (computerQueue.ts) hasn't started: a pause never waits for it.
    setQueuedCheck(fn: ((toolUseId: string) => boolean) | null): void {
      queuedCheck = fn
    },
    // How to tell a worker is still running (Claude Code's live tasks); its steps are dropped once it isn't.
    setLiveCheck(fn: ((projectId: string, agentId: string) => boolean) | null): void {
      liveCheck = fn
    },
    // Projects where a step was refused since the gate closed.
    denied: (): string[] => [...denied],
    // Workers (agent ids) whose step was refused since the gate closed.
    deniedAgents: (): string[] => [...deniedAgents],
    // A project's orchestrator stopped: its steps aren't running any more.
    clearProject(projectId: string): void {
      for (const [id, step] of running) if (step.projectId === projectId) running.delete(id)
    },
    // One job stopped: its steps aren't running any more. `projectId`: only there.
    clearAgent(agentId: string, projectId?: string): void {
      for (const [id, step] of running) if (step.agentId === agentId && (!projectId || step.projectId === projectId)) running.delete(id)
    },
    // Pause (or let go of) one job: only its own next steps are refused, and
    // SendMessage to it is refused too until it's resumed.
    // `by` 'orchestrator': its own pause (thread_pause), so its refusals say so (ORCH_JOB_PAUSE_DENY_REASON).
    setJobPaused(projectId: string, agentId: string, on: boolean, by?: 'owner' | 'orchestrator' | 'handoff'): void {
      if (on) {
        jobs.set(agentId, projectId)
        if (by === 'orchestrator') jobsByOrchestrator.add(agentId)
        else jobsByOrchestrator.delete(agentId)
        if (by === 'handoff') jobsByHandoff.add(agentId)
        else jobsByHandoff.delete(agentId)
      } else {
        jobs.delete(agentId)
        jobsByOrchestrator.delete(agentId)
        jobsByHandoff.delete(agentId)
        jobRefused.delete(agentId)
      }
    },
    jobPaused: (agentId: string): boolean => jobs.has(agentId),
    // Who paused this job (ORCH-36): 'owner' for his own Pause (unset `by`), null when it isn't paused.
    jobPauseBy: (agentId: string): 'owner' | 'orchestrator' | 'handoff' | null =>
      !jobs.has(agentId) ? null : jobsByHandoff.has(agentId) ? 'handoff' : jobsByOrchestrator.has(agentId) ? 'orchestrator' : 'owner',
    // The words a paused job's refused step gets: who paused it decides them.
    jobPauseReason: (agentId: string): string => jobPauseWords(agentId),
    // A paused job's permission question was declined for the pause: that step
    // is over, and it counts as refused like one the gate turned down.
    refuseJobStep(toolUseId: string | undefined, agentId: string): void {
      if (toolUseId) running.delete(toolUseId)
      if (jobs.has(agentId)) jobRefused.add(agentId)
    },
    // The paused job was refused a step (so it's pausing, not finishing its task).
    jobRefused: (agentId: string): boolean => jobRefused.has(agentId),
    // Stage 6 T9: an OpenAI helper on the long-lived runtime was refused a step by the closed gate in its own guard
    // (codexHelperLive.ts), as hook() records a Claude worker's: it was paused at a safe point, not finished.
    notePausedAgent(projectId: string, agentId: string): void {
      denied.add(projectId)
      if (agentId !== 'orchestrator') deniedAgents.add(agentId)
    },
    // Steps of one worker still running.
    inFlightOf: (agentId: string): GateStep[] => {
      pruneEnded()
      return [...running.values()].filter((s) => s.agentId === agentId && !queuedCheck?.(s.toolUseId))
    }
  }
}

export type ToolGate = ReturnType<typeof createToolGate>

// The one Evani.App uses (orchestrator.ts feeds it; pauseControl.ts reads it).
export const toolGate = createToolGate()
