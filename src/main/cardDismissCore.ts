// Dismiss on every card, the main-process half (src/shared/cardDismiss.ts has the words and tables; the owner,
// 2026-11-17: "we need to be able to dimiss all cards"). One call serves the PC window, the paired phone and EVANI AI's
// chat: "dismiss this card of this project's chat".
//
//   1. The card is one of the app's cards (the table: a message or a step is refused).
//   2. Its own "Not now" runs first, if something still waits on it (`notNow`): a question card is dismissed (the asker is
//      told, askUserCore.ts), an Allow card is declined with the plain words, a Send to <project> offer is dismissed
//      (nothing is sent), a Prior art card waiting for a pick is closed with no pick. Dismiss never presses the card's
//      Yes, its Open or its Send: only these Not now paths exist here, so it can't run the card's action.
//   3. The card's id is kept (cards-dismissed.json) and the card leaves the chat and every window, the phone included.
//      A card with a kept id is never put back: not after a restart, not by a kept-card restore, not on the phone.
// Electron-free: the wiring is cardDismiss.ts; tests: tests/cardDismiss.test.mjs.

import { cleanDismissed, dismissWayOf, isDismissedCard, isFinishedCardId, withDismissed, type DismissedCards } from '../shared/cardDismiss'
import type { ChatItem } from '../shared/types'

export interface CardDismissDeps {
  load(): unknown
  save(all: DismissedCards): void
  // The project's chat as it is now (what a phone or window shows), or null when no chat is open for it.
  items(projectId: string): Promise<readonly ChatItem[] | null> | readonly ChatItem[] | null
  // Take the card out of the chat and tell every window and the phone.
  remove(projectId: string, itemId: string): void
  // The card's own "Not now", for one that still waits for an answer. Throws when that can't be done (nothing is closed then).
  notNow(projectId: string, item: ChatItem): Promise<void> | void
}

export type DismissResult = { ok: true; already?: true } | { ok: false; why: string }

export const NOT_A_CARD = 'That is a message, not a card, so there is nothing to dismiss.'
export const CARD_NOT_FOUND = 'That card is not in this chat any more.'

export function createCardDismissals(d: CardDismissDeps) {
  let all: DismissedCards | null = null
  const book = (): DismissedCards => {
    if (all) return all
    try {
      all = cleanDismissed(d.load())
    } catch {
      all = {}
    }
    return all
  }
  const keep = (projectId: string, itemId: string): void => {
    all = withDismissed(book(), projectId, itemId)
    try {
      d.save(all)
    } catch {
      // It stays closed for this run; it may come back after a restart.
    }
  }

  return {
    isDismissed: (projectId: string, itemId: string): boolean => isDismissedCard(book(), projectId, itemId),
    // The items with every dismissed card left out (a chat opening, a kept card put back).
    visible<T extends { id: string; kind: ChatItem['kind'] }>(projectId: string, items: readonly T[]): T[] {
      const kept = book()[projectId]
      if (!kept?.length) return items.slice()
      return items.filter((x) => dismissWayOf(x.kind) === 'none' || !kept.includes(x.id))
    },
    async dismiss(projectId: string, itemId: string): Promise<DismissResult> {
      if (typeof projectId !== 'string' || typeof itemId !== 'string' || !itemId) return { ok: false, why: CARD_NOT_FOUND }
      if (isDismissedCard(book(), projectId, itemId)) return { ok: true, already: true }
      // A finished card of a tab: not a chat item, so there is nothing to ask first; it is simply kept closed.
      const item = isFinishedCardId(itemId) ? ({ kind: 'finished', id: itemId, stack: [] } as ChatItem) : (await d.items(projectId))?.find((x) => x.id === itemId)
      if (!item) return { ok: false, why: CARD_NOT_FOUND }
      if (dismissWayOf(item.kind) === 'none') return { ok: false, why: NOT_A_CARD }
      try {
        if (!isFinishedCardId(itemId)) await d.notNow(projectId, item)
      } catch (e) {
        return { ok: false, why: e instanceof Error ? e.message : String(e) }
      }
      keep(projectId, itemId)
      d.remove(projectId, itemId)
      return { ok: true }
    }
  }
}

export type CardDismissals = ReturnType<typeof createCardDismissals>
