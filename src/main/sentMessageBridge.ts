// Leaf bridge. Chat/queue/hooks report app-owned identities, never parsed prompt markers.
import { noteCompletionInputs, acknowledgeInputs, clearTaskContinuation } from './completionRequestBridge'
export interface SentBinding { runtime: string; account: string; engine: string }
let claudeMove: ((project: string, from: string, to: string) => void) | undefined
export const onClaudeAccountMove = (fn: NonNullable<typeof claudeMove>): void => { claudeMove = fn }
export const noteClaudeAccountMoved = (project: string, from: string, to: string): void => { claudeMove?.(project, from, to) }
interface Events {
  linked(projectId: string, ids: string[]): void
  unlinked(projectId: string, ids: string[]): void
  cancelReplacement(projectId: string, runId?: string): void
  canDeliver(projectId: string, id: string): boolean
  delivered(projectId: string, id: string, binding: SentBinding): void
  finished(projectId: string, ids: string[]): void
  closed(projectId: string, runtime?: string): void
  workerChanged(projectId: string): void
  removed(projectId: string, id: string): void
}
let events: Events | undefined
export const bindSentMessages = (value: Events): void => { events = value }
export const sentDelivered = (p: string, id: string, binding: SentBinding): void => events?.delivered(p, id, binding)
export const sentFinished = (p: string, ids: string[]): void => events?.finished(p, ids)
export const sentClosed = (p: string, runtime?: string): void => { noteCompletionInputs(p, []); clearTaskContinuation(p); events?.closed(p, runtime) }
export const sentWorkerChanged = (p: string): void => events?.workerChanged(p)
export const sentRemoved = (p: string, id: string): void => events?.removed(p, id)
export const sentCanDeliver = (p: string, id: string): boolean => events?.canDeliver(p, id) ?? false
export const sentReplacementCanceled = (p: string, runId?: string): void => events?.cancelReplacement(p, runId)
export const sentLinked = (p: string, ids: string[]): void => {
  acknowledgeInputs(p, ids)
  events?.linked(p, ids)
}
export const sentUnlinked = (p: string, ids: string[]): void => events?.unlinked(p, ids)

// Trusted revision input, addressed to one worker. Hooks consume it once, at a step.
const updates = new Map<string, Map<string, string>>()
const key = (p: string, run: string) => JSON.stringify([p, run])
export function putSentWorkerUpdate(p: string, run: string, revisionId: string, text: string): void {
  const k = key(p, run)
  const list = updates.get(k) ?? new Map<string, string>()
  list.set(revisionId, text)
  updates.set(k, list)
}
export function takeSentWorkerUpdate(p: string, run: string): string | null {
  const k = key(p, run), list = updates.get(k)
  updates.delete(k)
  return list?.size ? [...list.values()].join('\n\n') : null
}
export function clearSentWorkerUpdate(p: string, run: string): void { updates.delete(key(p, run)) }
export function sentRevisionAtStep(p: string, run: string): { hookSpecificOutput?: { hookEventName: 'PreToolUse'; additionalContext: string } } {
  const text = takeSentWorkerUpdate(p, run)
  return text ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } } : {}
}
export function sentRevisionAtStop(p: string, run: string): { decision: 'block'; reason: string } | null {
  const text = takeSentWorkerUpdate(p, run)
  return text ? { decision: 'block', reason: text } : null
}
