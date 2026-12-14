// "Recall & apply new answer" (OWN-14, src/shared/awayRecall.ts): getting the owner's new answer to the job that asked.
// Electron-free; src/main/askUserControl.ts wires it to the real chat and thread queue.
//
//   the orchestrator   one message to its chat: steered into its turn when it is mid-turn ('running'), else its session
//                      picks up with it as the next prompt ('restarted')
//   a helper           one thread message marked `recall` (src/main/queue.ts): a working helper takes it at its next
//                      step, in its live session ('running'); a finished one is resumed with it as the first prompt
//                      ('restarted'); a finished one whose conversation can't be reached is carried on by a fresh
//                      helper that starts with its task, brief, report and files and the message ('new')
// Nothing here gives the message any authority: it is sent with no owner header (the queue's `owner` stays unset), so
// the job's tool guards, holds and approval cards meet whatever it does next exactly as before.

import type { ImageAttachment, MessageQueue } from '../shared/types'
import type { AwayOverride, RecallHow } from '../shared/askUser'
import { recallStateOf } from '../shared/awayRecall'

export interface RecallTarget {
  projectId: string
  agentId: string // 'orchestrator', or the helper's run id
  text: string
  images?: ImageAttachment[]
}

export interface RecallDeps {
  // Is the job working right now (the orchestrator mid-turn; a helper with a live session)?
  working(projectId: string, agentId: string): boolean
  // One message to the orchestrator's chat, with no owner header. It opens the chat when it is closed.
  toOrchestrator(projectId: string, text: string, images: ImageAttachment[]): Promise<void> | void
  // One `recall` message to a helper's thread, under the given id; resolves to the project's queue after the first try.
  toThread(projectId: string, agentId: string, text: string, images: ImageAttachment[], id: string): Promise<MessageQueue>
  newId(): string
}

export type RecallSent = Pick<AwayOverride, 'how' | 'agentId' | 'waiting' | 'messageId'>

export async function deliverRecall(d: RecallDeps, o: RecallTarget): Promise<RecallSent> {
  const images = o.images ?? []
  // Read before it goes: sending is what starts a finished job again.
  const sent: RecallHow = d.working(o.projectId, o.agentId) ? 'running' : 'restarted'
  if (o.agentId === 'orchestrator') {
    await d.toOrchestrator(o.projectId, o.text, images)
    return { how: sent }
  }
  const messageId = d.newId()
  const queue = await d.toThread(o.projectId, o.agentId, o.text, images, messageId)
  const message = queue.threads.find((m) => m.id === messageId)
  // Not in the queue any more: it went and was tidied away already.
  return { ...(message ? recallStateOf(message, sent) : { how: sent }), messageId }
}

// A recalled answer's record after its message moved in the queue (a restart that failed became a new job, a wait
// cleared): what to write, or null when nothing changed or the message is gone.
export function recallFollowed(override: AwayOverride, queue: Pick<MessageQueue, 'threads'>): AwayOverride | null {
  if (!override.messageId) return null
  const message = queue.threads.find((m) => m.id === override.messageId)
  if (!message) return null
  // Once a new job has it, that stands: it never reads as "restarted" again.
  const now = recallStateOf(message, override.how === 'new' ? 'restarted' : override.how)
  const next: AwayOverride = { answer: override.answer, ...(override.option !== undefined ? { option: override.option } : {}), at: override.at, how: override.how === 'new' ? 'new' : now.how, messageId: override.messageId }
  const agentId = now.agentId ?? override.agentId
  if (next.how === 'new' && agentId) next.agentId = agentId
  if (now.waiting && next.how !== 'new') next.waiting = now.waiting
  const same = next.how === override.how && next.agentId === override.agentId && next.waiting === override.waiting
  return same ? null : next
}
