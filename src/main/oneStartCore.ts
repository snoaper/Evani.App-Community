// Stage 6 T8 (docs/refactor/stage6-tools.md, T8): one start tool for every engine and role. Pure: no Electron, no SDK.
// tests/oneStart.test.mjs.
//
// Today a start has two tools and many answers: Claude Code's Agent tool (refused "start it with run_worker_on_account"
// when its helper runs in a session of its own), run_worker_on_account (refused "start it with the Agent tool as usual"
// when it would run inside the orchestrator's session; "start <other worker>" when automatic accounts chose another one),
// the OpenAI orchestrator's run_worker alias, and a copy of a task "already running" whose helper's turn had ended. With the
// switch on (oneStartMode.ts) there is one: run_worker, on every orchestrator engine, one input shape, from the one list;
// run_worker_on_account and the Agent tool stay as its aliases. Evani.App decides where each helper runs (the decision
// workerAccount.ts decide makes today) and starts it there; the answer is the same whichever name was used.
//
// Where a helper runs (T8 (2), measured in T8 (5): scripts/one-start-measure.mjs):
//   run_worker (any name)  a session of its own: an MCP tool can't start a helper inside the orchestrator's Claude Code
//                          session, so where today's decision says "inside", it starts in a session of its own on the same
//                          account or model (never refused).
//   the Agent tool         inside the orchestrator's session where today's decision says so (the cheaper path: kept as a
//                          sealed alias, its packet sealed by the PreToolUse hook as T7 does); where its helper runs in a
//                          session of its own, Evani.App starts it there and the call's answer says what started.

import type { StartShadowNote } from '../shared/toolsShadow'

export const ONE_START_TOOL = 'run_worker'
export const ONE_START_FULL_NAME = `mcp__vibedeck__${ONE_START_TOOL}`
export const ONE_START_ALIAS = 'run_worker_on_account'

/** The one tool's description, the same on every engine. */
export const ONE_START_DESCRIPTION =
  'Start a helper (worker) for one task: the one start tool on every engine. Evani.App decides where it runs (your account, ' +
  'another account the user chose, OpenAI, Evani Cloud or a model of the user\'s own) and starts it there; it is never refused ' +
  'for its account or engine. Pass subagent_type (a worker\'s name from the roster), description (the task\'s short title: it ' +
  'becomes its title in Threads) and prompt (its full brief). job and task only to file it under another job or to carry an ' +
  'earlier helper\'s task on. It returns at once; the worker\'s report comes to you later as a message starting with ' +
  '<worker-report>. Acknowledge briefly, then wait for that report without polling or repeating its progress in the chat. ' +
  'On an OpenAI account pass model (any Codex model that account offers) and effort, or leave them out for the defaults.'

/**
 * The Agent alias's answer when Evani.App started its helper in a session of its own (the hook can only answer an Agent call
 * as refused, so it says plainly that it started; worded without "the Agent tool" so the notice rewording leaves it alone).
 */
export const ONE_START_STARTED_FOR_YOU =
  'Evani.App started this worker for you in a session of its own (an Agent call can’t run it inside your session; run_worker starts every worker), with exactly your worker, description, prompt and model. Don’t start it again; its report comes to you as a message. What started:'

/** A helper's start call, refused on every engine in the same words (WORKERS-005). */
export const ONLY_ORCHESTRATOR_STARTS =
  'Only the orchestrator starts workers; finish your own task and report back. For a step your model can\'t do, call hand_off; to ask, call ask_orchestrator.'

/** A name that is no worker of the project: the one thing a start can't guess (what to do instead, TOOLS-017). */
export function notAWorkerText(worker: string, roster: readonly string[]): string {
  return `There is no worker called "${worker}" in this project. Start one of its workers by name (subagent_type): ${roster.join(', ') || 'none are set up'}.`
}

/** Automatic accounts started another worker than the one asked for (it used to be a refusal asking for a second call). */
export const routedLine = (from: string, to: string, reason: string): string => `Automatic accounts started ${to} instead of ${from}: ${reason}`

/** A copy of the task that looked running was a helper whose turn had ended: its end is recorded, and this one starts. */
export const deadCopyLine = (id: string, why: string): string =>
  `The earlier helper for this task (thread ${id}) had stopped (${why}), so Evani.App recorded its end and started this one.`

// ---- What today's two tools say, and what the one tool does (names only: the shadow, the tests) ----

export type StartOutcome =
  | 'in-session' // Claude Code's Agent tool, inside the orchestrator's session
  | 'own-session' // a session of its own
  | 'started-for-you' // an Agent call Evani.App started in a session of its own (T2/T7's redirect)
  | 'refused: start it with run_worker_on_account'
  | 'refused: start it with the Agent tool'
  | 'refused: start another worker'
  | 'refused: already running'
  | 'refused: no such worker'
  | 'refused: only the orchestrator starts workers'
  | 'held' // a usage hold, a model that is off, a pause: a wait, the same answer from every name
  | 'not started: a copy is running' // one copy of a task at a time (WORKERS-013), the same answer from every name

export interface StartFacts {
  tool: 'agent' | 'run_worker' // the name it was called by (run_worker_on_account and the OpenAI alias are run_worker)
  helper: boolean // the caller is a helper, not the orchestrator
  roster: boolean // the worker is one of the project's roster (Claude Code's own agent types run inside, as today)
  ownSession: boolean // today's decision: a session of its own
  otherWorker: boolean // automatic accounts asked for another worker than this one
  assistantOwn: boolean // EVANI AI on a Claude project: her workers run on her own account, inside her session
  held: boolean // a usage hold or a model that may not run: the same wait whichever name
  copy: 'none' | 'running' | 'ended' // the task's copy (by id or today's words): running, or a helper whose turn had ended
  redirectStarts: boolean // today: an Agent call refused for its own session is started for the orchestrator (T2/T7)
}

/** Today's answer for one start call. */
export function todayOutcome(f: StartFacts): StartOutcome {
  if (f.helper) return 'refused: only the orchestrator starts workers'
  if (f.copy !== 'none') return 'refused: already running'
  if (f.held) return 'held'
  if (f.tool === 'agent') {
    if (!f.roster) return 'in-session'
    if (f.otherWorker) return 'refused: start another worker'
    if (!f.ownSession) return 'in-session'
    return f.redirectStarts ? 'started-for-you' : 'refused: start it with run_worker_on_account'
  }
  if (f.assistantOwn) return 'refused: start it with the Agent tool'
  if (!f.roster) return 'refused: no such worker'
  if (f.otherWorker) return 'refused: start another worker'
  return f.ownSession ? 'own-session' : 'refused: start it with the Agent tool'
}

/** What the one start tool does with the same call. */
export function oneStartOutcome(f: StartFacts): StartOutcome {
  if (f.helper) return 'refused: only the orchestrator starts workers'
  if (f.copy === 'running') return 'not started: a copy is running'
  if (f.held) return 'held'
  if (f.tool === 'agent') {
    if (!f.roster) return 'in-session'
    return f.ownSession || f.otherWorker ? 'started-for-you' : 'in-session'
  }
  if (!f.roster) return 'refused: no such worker'
  return 'own-session'
}

/** Whether an outcome is a launch refusal (a start the caller has to make again some other way). */
export const isLaunchRefusal = (o: StartOutcome): boolean => o.startsWith('refused: ') && o !== 'refused: no such worker' && o !== 'refused: only the orchestrator starts workers'

/** A shadow line where the one tool would start the helper differently from today's tools (null when they agree). */
export function startDifference(engine: string, f: StartFacts, at = new Date()): StartShadowNote | null {
  const today = todayOutcome(f)
  const one = oneStartOutcome(f)
  if (today === one || (today === 'refused: already running' && one === 'not started: a copy is running')) return null
  return { at: at.toISOString(), kind: 'start', engine, role: f.helper ? 'helper' : 'orchestrator', tool: f.tool, today, oneStart: one }
}
