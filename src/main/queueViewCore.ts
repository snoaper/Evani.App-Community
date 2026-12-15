// The desktop queue shows counts only. Keep the actual images with their
// immutable saved messages so changing one word doesn't clone every image
// through Electron, the preload bridge and the renderer.
import type { MessageQueue, QueuedMessage } from '../shared/types'

export function queueForWindow(q: MessageQueue): MessageQueue {
  const count = <T extends QueuedMessage>(m: T) => m.images.length
    ? { ...m, pictures: m.images.length, images: [] }
    : m
  return {
    ...q, chat: q.chat.map(count),
    threads: q.threads.map(m => m.images?.length ? { ...m, pictures: m.images.length, images: [] } : m),
    ...(q.skipped ? { skipped: q.skipped.map(count) } : {})
  }
}

export function desktopQueueReply<Args extends unknown[]>(command: (...args: Args) => MessageQueue | Promise<MessageQueue>) {
  return (...args: Args) => {
    const result = command(...args)
    return result instanceof Promise ? result.then(queueForWindow) : queueForWindow(result)
  }
}
