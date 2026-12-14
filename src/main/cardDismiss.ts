// Wires card dismissal (cardDismissCore.ts; src/shared/cardDismiss.ts) to the real app: the kept ids in cards-dismissed.json,
// the chats, and each card's own "Not now" (a question's dismissal, an Allow card's decline, a Send to <project>
// offer's dismissal, a Prior art card's close). The window's Dismiss and the paired phone's both come here (card:dismiss).
// Loaded once from index.ts (registerCardDismiss).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import * as chat from './chat'
import { writeFileAtomicSync } from './atomicWriteCore'
import { createCardDismissals, type DismissResult } from './cardDismissCore'
import { DISMISSED_PERMISSION_TEXT, dismissWayOf, isFinishedCardId } from '../shared/cardDismiss'
import { cardIsOpen } from '../shared/research'
import { isFinishedModelCardId } from '../shared/finishedModels'
import { findProject } from './store'

const file = () => path.join(app.getPath('userData'), 'cards-dismissed.json')

export const dismissals = createCardDismissals({
  load: () => (fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf8')) : {}),
  save: (all) => writeFileAtomicSync(file(), JSON.stringify(all)),
  items: async (projectId) => {
    const open = chat.chatItemsOf(projectId)
    if (open) return open
    try {
      return (await chat.peekChat(findProject(projectId))).items ?? []
    } catch {
      return null
    }
  },
  remove: (projectId, itemId) => {
    if (isFinishedModelCardId(itemId)) void import('./finishedModels').then((m) => m.announceFinishedModelsChanged(projectId)).catch(() => {})
    else if (isFinishedCardId(itemId)) void import('./finishedCards').then((m) => m.announceFinishedChanged(projectId)).catch(() => {})
    else chat.removeChatItem(projectId, itemId)
  },
  notNow: async (projectId, item) => {
    switch (item.kind) {
      case 'ask': {
        // A question still waiting is dismissed the way its own Dismiss does it: the asker is told it was not answered.
        const { askRequests, dismissAskFromPhone } = await import('./askUserControl')
        const waiting = askRequests().find((r) => r.id === item.askId && r.state === 'pending')
        if (waiting) await dismissAskFromPhone(item.askId)
        return
      }
      case 'permission':
        if (!item.decided) chat.dismissPermission(projectId, item.id, DISMISSED_PERMISSION_TEXT)
        return
      case 'handoff':
        if (item.card.state === 'offered') await (await import('./handoffControl')).phoneHandoff(item.card.id, 'dismiss')
        return
      case 'prior-art':
        if (cardIsOpen(item.card)) (await import('./research')).remoteResearchChoose(projectId, item.card.id, 'dismiss')
        return
      case 'studio-review':
        // Only the card closes (the review stays in App Studio), but it counts as handled: the same changes never get a new card.
        await (await import('./appStudioReview')).markReviewCardHandled(projectId, item.card.reviewId, 'dismissed', item.card.call).catch(() => false)
        return
      default:
        // Every other card only informs or offers to open something: closing it runs nothing (the table says so).
        if (dismissWayOf(item.kind) === 'none') throw new Error('That is not a card.')
    }
  }
})

// A kept dismissed card is never put back (chat.ts checks this for every item it shows).
chat.setCardHidden((projectId, item) => dismissWayOf(item.kind) !== 'none' && dismissals.isDismissed(projectId, item.id))

export const dismissCard = (projectId: string, itemId: string): Promise<DismissResult> => dismissals.dismiss(projectId, itemId)

export function registerCardDismiss(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('card:dismiss', (projectId: string, itemId: string) => dismissCard(String(projectId), String(itemId)))
}
