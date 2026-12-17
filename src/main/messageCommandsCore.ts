// User-facing queue operations, downstream of desktop sender checks or the
// paired device's scope and project checks. Internal notices use queue.ts directly.
import { checkImages, MAX_SENT_IMAGES } from '../shared/imageAttach'
import { investigationOnly } from '../shared/workspaceQuestion'
import type { ImageAttachment, SendMode } from '../shared/types'
import type { MessageQueueController } from './queue'
import type { RemoteBackend } from './remoteApiCore'
import { desktopQueueReply } from './queueViewCore'

interface QueueCommandDeps {
  queue: Pick<MessageQueueController, 'getQueue' | 'submit' | 'edit' | 'removeQueued' | 'reorder' | 'sendNow' | 'startHeldNow' |
    'restoreSkipped' | 'sendToThread' | 'removeThreadMessage' | 'retryThreadMessage'>
  projectId(id: string): string
  restoreIfArchived(project: string, agent: string): void
  ownerMessage(project: string, agent: string, text: string, via: 'thread' | 'phone'): void
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) throw Error('Invalid project, thread or message ID.')
  return value
}

function words(value: unknown): string {
  if (typeof value !== 'string') throw Error('The message must be text.')
  return value // Picture-only messages are valid.
}

function sendMode(value: unknown): SendMode {
  if (value !== 'queue' && value !== 'steer') throw Error('Choose Queue or Steer.')
  return value
}

function flag(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') throw Error('Expected a yes or no choice.')
  return value === true
}

// Window-only decisions. A key card's unknown choice keeps the existing
// safe refusal. Never coerce an arbitrary value to a positive answer.
export function createChatCommands(
  chat: Pick<typeof import('./chat'), 'cardStillWaiting' | 'answerPermission' | 'answerPermissionFolder' | 'answerKeyChoice'>,
  send: (project: string, text: string, images: ImageAttachment[]) => unknown
) {
  function waiting(id: unknown, item: unknown, reply: (project: string, card: string) => void) {
    const project = identifier(id)
    const card = identifier(item)
    if (chat.cardStillWaiting(project, card)) reply(project, card)
  }
  return {
    'chat:send': (id: unknown, text: unknown, images: unknown) =>
      send(identifier(id), words(text), checkImages(images, MAX_SENT_IMAGES)),
    'chat:permission': (id: unknown, item: unknown, allow: unknown) => {
      if (typeof allow !== 'boolean') throw Error('Choose Allow or Decline.')
      waiting(id, item, (project, card) => chat.answerPermission(project, card, allow))
    },
    'chat:permission-folder': (id: unknown, item: unknown) => waiting(id, item, chat.answerPermissionFolder),
    'chat:key-choice': (id: unknown, item: unknown, choice: unknown) => waiting(id, item, (project, card) => {
      chat.answerKeyChoice(project, card, choice === 'freely' || choice === 'once' || choice === 'app-wide' ? choice : 'no')
    })
  }
}

export function createQueueCommands(d: QueueCommandDeps) {
  const q = d.queue
  const project = (raw: unknown) => d.projectId(identifier(raw))
  const get = (id: unknown) => q.getQueue(project(id))
  const restore = (id: unknown, item: unknown) => q.restoreSkipped(project(id), identifier(item))
  const start = (id: unknown, item: unknown) => q.startHeldNow(project(id), identifier(item))
  const removeThread = (id: unknown, item: unknown) => q.removeThreadMessage(project(id), identifier(item))

  function send(id: unknown, text: unknown, images: ImageAttachment[], mode: unknown, owner?: 'chat' | 'phone') {
    return q.submit(project(id), words(text), images, sendMode(mode), { byYou: true, ...(owner ? { owner } : {}) })
  }

  function thread(id: unknown, agent: unknown, text: unknown, mode: unknown, images: ImageAttachment[], owner?: 'thread' | 'phone') {
    const projectId = project(id)
    const agentId = identifier(agent)
    const message = words(text)
    const action = sendMode(mode)
    // All checks, including attachment validation, precede restoring a thread
    // or recording anything the owner said as a permission.
    if (owner && investigationOnly(message)) {
      throw Error('Open Investigate only from the project chat to run this separately from a worker with write access.')
    }
    d.restoreIfArchived(projectId, agentId)
    if (owner) d.ownerMessage(projectId, agentId, message, owner)
    return q.sendToThread(projectId, agentId, message, action, images, true, owner)
  }

  // The host chooses the origin. A remote caller cannot set the desktop's
  // owner flag, attach IPC images or request the desktop-only follow-up action.
  const phone = {
    chatQueue: get,
    chatSend: (id, text, mode) => send(id, text, [], mode, 'phone'),
    sendToThread: (id, agent, text, mode) => thread(id, agent, text, mode, [], 'phone'),
    removeThreadMessage: removeThread,
    retryThreadMessage: (id, item) => q.retryThreadMessage(project(id), identifier(item)),
    startHeldNow: start,
    restoreSkipped: restore
  } satisfies Pick<RemoteBackend, 'chatQueue' | 'chatSend' | 'sendToThread' | 'removeThreadMessage' |
    'retryThreadMessage' | 'startHeldNow' | 'restoreSkipped'>

  const desktop = {
    'queue:get': desktopQueueReply(get),
    'queue:send': desktopQueueReply((id: unknown, text: unknown, images: unknown, mode: unknown, owner?: unknown) =>
      send(id, text, checkImages(images, MAX_SENT_IMAGES), mode, flag(owner) ? 'chat' : undefined)),
    'queue:edit': desktopQueueReply((id: unknown, item: unknown, text: unknown) => q.edit(project(id), identifier(item), words(text))),
    'queue:remove': desktopQueueReply((id: unknown, item: unknown) => q.removeQueued(project(id), identifier(item))),
    'queue:reorder': desktopQueueReply((id: unknown, ids: unknown) => {
      if (!Array.isArray(ids)) throw Error('Expected a list of message IDs.')
      return q.reorder(project(id), ids.map(identifier))
    }),
    'queue:sendNow': desktopQueueReply((id: unknown, item: unknown) => q.sendNow(project(id), identifier(item))),
    'queue:startHeldNow': desktopQueueReply(start),
    'queue:restoreSkipped': desktopQueueReply(restore),
    'queue:thread': desktopQueueReply((id: unknown, agent: unknown, text: unknown, mode: unknown, images?: unknown, owner?: unknown) =>
      thread(id, agent, text, mode, checkImages(images), flag(owner) ? 'thread' : undefined)),
    'queue:threadRemove': desktopQueueReply(removeThread),
    'queue:threadRetry': desktopQueueReply((id: unknown, item: unknown, followUp?: unknown) =>
      q.retryThreadMessage(project(id), identifier(item), flag(followUp)))
  }
  return { desktop, phone }
}
