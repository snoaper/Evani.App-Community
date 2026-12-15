// Wires "Send to <project>" (handoffCore.ts) to the real chats, the message
// queue, the saved offers and the window:
//
//   handoff:send     you clicked Send on a card
//   handoff:dismiss  you clicked Dismiss
//   handoff:draft    (to the window) put this in that project's message box and switch to it
//
// The forwarded message goes through the queue (queue.ts), never the Vibe
// prompt engineer: you already chose to send it as it was. It runs on the
// target project's own orchestrator, so on that project's Claude account.

import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { ImageAttachment, Project } from '../shared/types'
import { handoffSendModeOf } from '../shared/handoff'
import { createHandoffController } from './handoffCore'
import { setHandoffHandler } from './handoffTool'
import * as chat from './chat'
import { queue } from './queueControl'
import { findProject, getState, loadHandoffs, saveHandoffs } from './store'

let ui: WebContents | null = null

export function setHandoffUi(webContents: WebContents): void {
  ui = webContents
}

async function openChat(projectId: string): Promise<void> {
  if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
}

const controller = createHandoffController({
  load: loadHandoffs,
  save: saveHandoffs,
  projects: () => getState().projects.map((p) => ({ id: p.id, name: p.name })),
  message: (projectId, quote) => chat.userMessage(projectId, quote),
  sendMode: () => handoffSendModeOf(getState().settings),
  open: openChat,
  deliver: async (projectId: string, text: string, images: ImageAttachment[]) => {
    await openChat(projectId)
    // 'queue': sent now if it's free, otherwise it waits for the current turn (or for it to start).
    const view = await queue.submit(projectId, text, images, 'queue')
    return { queued: view.chat.some((m) => m.text === text) }
  },
  draft: async (projectId: string, text: string, images: ImageAttachment[]) => {
    if (!ui || ui.isDestroyed()) throw new Error('The Evani.App window is closed.')
    ui.send('handoff:draft', projectId, text, images)
  },
  post: (projectId, item, after) => chat.postItem(projectId, item, after),
  notice: (projectId, text, link) => chat.postLinkNotice(projectId, text, link),
  now: Date.now,
  newId: randomUUID
})

setHandoffHandler((project: Project, args: unknown, extra: any) => {
  const toolUseId = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined
  return controller.offer(project.id, args, toolUseId)
})

// A chat opened (e.g. after a restart): its cards, after their tool calls.
chat.onChatOpened((projectId) => controller.reopen(projectId, (itemId) => chat.chatHasItem(projectId, itemId)))

// Send to <project> / Dismiss pressed on the owner's paired phone (remote.ts card.act): the card's own buttons.
export const phoneHandoff = (cardId: string, action: 'send' | 'dismiss') => (action === 'send' ? controller.send(cardId) : controller.dismiss(cardId))

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerHandoff(handle: Handle): void {
  handle('handoff:send', (id: string) => controller.send(String(id)))
  handle('handoff:dismiss', (id: string) => controller.dismiss(String(id)))
}
