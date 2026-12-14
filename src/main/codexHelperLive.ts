// Stage 6 T9: the OpenAI helpers running on the long-lived Codex runtime right now (codexHelperRuntimeCore.ts), and what
// their steps get from Evani.App, the same as a Claude helper's:
//   - the pause's words: while Evani.App's gate is closed for the run (the update pause, a usage pause, your pause of
//     the project, of this job), its next step is refused with toolGate.ts's own words ("you will be resumed ... and
//     can carry on from there"), and the gate counts it paused at a safe point, not finished (UPDATE-047, WORKERS-104).
//     A `codex exec` run keeps today's words (PAUSED_REASON: end now with a report), as it can't be resumed at a step;
//   - its messages: at each step its guard checks, what waits for it (the message hub, the owner's thread box, the
//     orchestrator's answers) is steered into its running turn (turn/steer), so it reads them with that step's result
//     (MODELS-044), as a Claude helper reads them in its step's hook context.
// The switch (codexRuntimeMode.ts): off, nothing here acts; shadow, `codex exec` decides and a names-only line notes
// where the runtime would differ; on, a helper registered here gets the runtime's words and its messages.
// A leaf module: the guard (codexGuard.ts), the shared desk (codexSharedTools.ts), the tools endpoint (deviceMcpHttp.ts),
// the job pause (jobPause.ts) and the helper start (workerAccount.ts) read it without importing each other.

import { JOB_PAUSE_DENY_REASON, PAUSE_DENY_REASON, gateCode, toolGate } from './toolGate'
import { PAUSED_REASON } from './codexGuardCore'
import { agentHubInput } from './agentHubTool'
import { directThreadInput } from './threadDirectCore'
import { orchestratorReplyInput } from './askOrchestratorTool'
import { codexRuntimeMode } from './codexRuntimeMode'
import { noteCodexRuntimeDifference } from '../shared/toolsShadow'
import { setWorkerKeepsExceptions } from './deviceMcpHttpCore'

export interface CodexRuntimeHandle {
  // A message into its running turn (true: sent; false: no turn runs now, or it is pausing or stopping).
  steer(text: string): boolean
  canSteer(): boolean
}

interface Live extends CodexRuntimeHandle {
  projectId: string
  refused: boolean // its guard refused it a step for the pause: it is pausing, not finishing
  undelivered: string[] // messages taken for it that no turn could take (they go with its next turn)
}
const live = new Map<string, Live>() // run id -> its runtime run

const carry = new Map<string, string[]>() // run id -> messages taken for it that its last run couldn't be given
export function addCodexRuntimeHelper(runId: string, projectId: string, handle: CodexRuntimeHandle): void {
  const carried = [...(live.get(runId)?.undelivered ?? []), ...(carry.get(runId) ?? [])]
  carry.delete(runId)
  live.set(runId, { projectId, steer: handle.steer, canSteer: handle.canSteer, refused: false, undelivered: carried })
}
// Its run ended (or paused): what it couldn't be given goes with its next run on the runtime (its first step). How many.
export function removeCodexRuntimeHelper(runId: string): number {
  const l = live.get(runId)
  live.delete(runId)
  if (l?.undelivered.length) carry.set(runId, [...(carry.get(runId) ?? []), ...l.undelivered])
  return l?.undelivered.length ?? 0
}
export const onCodexRuntime = (runId: string): boolean => live.has(runId)
export const codexRuntimeHelpers = (projectId?: string): string[] => [...live].filter(([, l]) => !projectId || l.projectId === projectId).map(([id]) => id)
// Its guard refused it a step for the pause (it is pausing at a safe point, not finishing its task).
export const codexPauseRefused = (runId: string): boolean => !!live.get(runId)?.refused

const at = () => new Date().toISOString()

/** Why Evani.App's gate is closed for this run now, in its own words (null: open). Reads only: nothing is counted. */
export function codexGateWhy(projectId: string, runId: string): string | null {
  if (toolGate.jobPaused(runId)) return toolGate.jobPauseReason?.(runId) ?? JOB_PAUSE_DENY_REASON
  // On the helper host through Restart & update: it keeps working (helperHost.ts).
  if (toolGate.survives(projectId, runId)) return null
  return toolGate.isClosedFor(projectId) ? (toolGate.closedReason(projectId) ?? PAUSE_DENY_REASON) : null
}

/**
 * The words a Codex helper's step is refused with while Evani.App's gate is closed for it, or null (open). A helper on the
 * runtime (with the switch on) gets a Claude helper's words and is counted paused; any other gets today's PAUSED_REASON.
 */
export function codexPauseWords(projectId: string, runId: string): string | null {
  const job = toolGate.jobPaused(runId)
  if (!job && (!toolGate.isClosedFor(projectId) || toolGate.survives(projectId, runId))) return null
  const words = job ? (toolGate.jobPauseReason?.(runId) ?? JOB_PAUSE_DENY_REASON) : (toolGate.closedReason(projectId) ?? PAUSE_DENY_REASON)
  const mode = codexRuntimeMode()
  const l = live.get(runId)
  if (l && mode === 'on') {
    l.refused = true
    if (job) toolGate.refuseJobStep(undefined, runId)
    else toolGate.notePausedAgent(projectId, runId)
    return words
  }
  if (mode === 'shadow') noteCodexRuntimeDifference({ at: at(), kind: 'codexRuntime', what: 'pause', today: 'end now with a report', runtime: `${gateCode(words) ?? 'pause'}: paused at a safe step, resumed after` })
  return PAUSED_REASON
}

/**
 * At a runtime helper's step (its guard's PreToolUse): what waits for it, steered into its running turn. The text steered,
 * or null (nothing waits, it isn't on the runtime, or the switch isn't on). Taken only when its turn can take it.
 */
export function codexRuntimeStep(projectId: string, runId: string): string | null {
  const l = live.get(runId)
  if (!l || l.projectId !== projectId || codexRuntimeMode() !== 'on' || !l.canSteer()) return null
  const text = [...l.undelivered.splice(0), directThreadInput(projectId, runId), orchestratorReplyInput(projectId, runId), agentHubInput(projectId, runId, 'step')].filter(Boolean).join('\n\n')
  if (!text) return null
  if (l.steer(text)) return text
  // Its turn ended between the look and the send: it goes with its next turn instead, never lost.
  l.undelivered.push(text)
  return null
}

/** Shadow: a message a `codex exec` helper got only with its Evani tool result would have reached it at its step. */
export function noteCodexMessageShadow(delivered: boolean): void {
  if (!delivered || codexRuntimeMode() !== 'shadow') return
  noteCodexRuntimeDifference({ at: at(), kind: 'codexRuntime', what: 'message', today: 'with its next Evani tool result', runtime: 'steered at its next step' })
}

/** Shadow: anything else that would differ (the start, the resume, the two update tools), as fixed labels. */
export function noteCodexRuntimeShadow(what: 'resume' | 'tools' | 'start', today: string, runtime: string): void {
  if (codexRuntimeMode() !== 'shadow') return
  noteCodexRuntimeDifference({ at: at(), kind: 'codexRuntime', what, today, runtime })
}

// The tools endpoint's list for a worker run (deviceMcpHttpCore.ts): with the switch on, a helper on the runtime is given
// pause_and_quit and restart_and_update (TOOLS-030, UPDATE-047); shadow notes that it would be.
setWorkerKeepsExceptions((caller) => {
  const mode = codexRuntimeMode()
  if (mode === 'shadow') noteCodexRuntimeShadow('tools', 'pause_and_quit and restart_and_update withheld', 'given: it can be paused and resumed')
  return mode === 'on' && !!caller.runId && caller.role !== 'orchestrator' && live.get(caller.runId)?.projectId === caller.projectId
})

// Tests only.
export function resetCodexRuntimeHelpersForTests(): void {
  live.clear()
  carry.clear()
}
