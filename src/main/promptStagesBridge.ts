import type { createPromptStagesRuntime } from './promptStagesRuntimeCore'
import { FAIL_RE, isCheckCommand } from './doneGateCore'

// Leaf bridge: importing a worker hook must not initialize chat/storage.
let runtime: ReturnType<typeof createPromptStagesRuntime> | undefined
let answers: (() => import('../shared/askUser').AskRequest[]) | undefined
export const bindPromptStages = (value: NonNullable<typeof runtime>): void => { runtime = value; if (answers) runtime.answers(answers()) }
export const bindPromptStageAnswers = (source: NonNullable<typeof answers>): void => { answers = source; runtime?.answers(source()) }
export const promptStagesRuntime = () => runtime

// You or the orchestrator stopped work: each request with one of `runIds` among its tasks (or, `reviews`,
// with its shared review running or about to start) and nothing of it running any more is saved as
// stopped (src/shared/jobStop.ts): its running review saves its work and ends, none starts, its row settles.
export function markJobsStopped(projectId: string, by: import('../shared/jobStop').JobStopBy, o: { runIds?: readonly string[]; reviews?: boolean }): number {
  const rt = runtime
  if (!rt) return 0
  try {
    return rt.markStopped(projectId, (r, ids) => ids.some((id) => o.runIds?.includes(id)) || (!!o.reviews && rt.reviewActive(r)), by).length
  } catch {
    return 0 // a stop never fails for this
  }
}

// The owner carried a stopped helper back on (Undo, Carry on: stopUndoCore.ts): its job's saved stop is lifted, so its
// review and fix rounds run as usual once it ends. His own click only; nothing else calls it.
export function liftJobStopped(projectId: string, runId: string): number {
  const rt = runtime
  if (!rt) return 0
  try {
    return rt.liftStopped(projectId, (_r, ids) => ids.includes(runId)).length
  } catch {
    return 0
  }
}

// A saved prompt's stages changed (QQ switched on mid-run, a delivery, a try's state): listeners look
// again. qqLoopControl.ts starts a shared review that is now due (qqAutoReviewCore.ts, debounced), so QQ
// switched on after the last task ended doesn't wait for some other activity in the project.
const stageListeners: ((projectId: string) => void)[] = []
export const onPromptStagesChanged = (fn: (projectId: string) => void): void => { stageListeners.push(fn) }
export function promptStagesChanged(projectId: string): void {
  for (const fn of stageListeners) { try { fn(projectId) } catch { /* a listener's failure never blocks a save */ } }
}

// CLI events are authenticated by the owning run, not by tool arguments. Codex
// does not send shell results through Claude's PostToolUse listener.
export function promptStageCodexEvent(projectId: string, workerId: string, event: any): void {
  if (event?.type !== 'item.completed') return
  const item = event.item
  if (item?.type === 'file_change') { runtime?.invalidate(projectId, workerId); return }
  if (item?.type !== 'command_execution' || typeof item.command !== 'string' || !isCheckCommand(item.command)) return
  if (typeof item.exit_code !== 'number') return // an unfinished/unknown command is not evidence
  const output = String(item.aggregated_output ?? '').slice(-6000)
  runtime?.observeCheck(projectId, workerId, { command: item.command, ok: item.exit_code === 0 && !FAIL_RE.test(output), output })
}
