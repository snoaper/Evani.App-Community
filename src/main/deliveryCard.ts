// Wires the delivery desk (deliveryCardCore.ts; ASK-21, src/shared/deliveryCard.ts) to the real app: deliver_file's
// handler, the chat the card goes into, Explorer (shell.showItemInFolder, and shell.openPath for the nearest folder
// still there), and the kept cards in delivery-cards.json, which go back into their chat when it reopens.
// Loaded once from index.ts (registerDelivery).

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, shell } from 'electron'
import * as chat from './chat'
import { writeFileAtomicSync } from './atomicWriteCore'
import { setDeliveryHandler } from './deliveryCardTool'
import { createDeliveryDesk, registerDeliveryIpc, type StoredDelivery } from './deliveryCardCore'

const cardsFile = () => path.join(app.getPath('userData'), 'delivery-cards.json')

const desk = createDeliveryDesk({
  kind: (p) => {
    try {
      const s = fs.statSync(p)
      return s.isDirectory() ? 'dir' : 'file'
    } catch {
      return null
    }
  },
  showItemInFolder: (p) => shell.showItemInFolder(p),
  openFolder: (p) => shell.openPath(p),
  dirname: (p) => path.dirname(p),
  postItem: (projectId, item, after) => chat.postItem(projectId, item, after),
  load: () => (fs.existsSync(cardsFile()) ? (JSON.parse(fs.readFileSync(cardsFile(), 'utf8')) as StoredDelivery[]) : undefined),
  save: (list) => writeFileAtomicSync(cardsFile(), JSON.stringify(list)),
  anchors: (projectId) => chat.chatAnchors(projectId),
  now: Date.now,
  newId: () => randomUUID().slice(0, 12)
})

setDeliveryHandler((project, args, extra: any) => {
  const toolUseId = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined
  return desk.deliver(project.id, args, toolUseId)
})

// A chat opened (at start, or after its conversation restarted): its kept cards go back where they showed.
chat.onChatOpened((projectId) => desk.restore(projectId, (itemId) => chat.chatHasItem(projectId, itemId), (fn) => chat.arrangeItems(projectId, fn)))

export function registerDelivery(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  registerDeliveryIpc(handle, desk)
}
