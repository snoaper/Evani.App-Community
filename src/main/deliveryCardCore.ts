// The delivery desk (ASK-21, src/shared/deliveryCard.ts): deliver_file posts a delivery card into the project's chat,
// keeps it (a restart rebuilds the chat from the saved conversation, which never had it, so it goes back where it
// first showed: src/shared/cardPlace.ts), answers the card's "where does it stand" and does its "Open folder".
//
// Safety: the window only ever sends a card id. The path comes from the kept card, is checked absolute here, and is
// only ever shown in Explorer (showItemInFolder) or, when it is gone, the nearest folder above it that still exists is
// opened (a folder, checked to be one). Nothing is opened, run, installed, deleted, moved or made again.
// Electron-free: the wiring is deliveryCard.ts; tests: tests/deliveryCard.test.mjs.

import { placeCards } from '../shared/cardPlace'
import type { ChatItem } from '../shared/types'
import { baseName, checkDeliveryInput, isAbsolutePath, type DeliveryCard, type DeliveryReveal, type DeliveryStatus } from '../shared/deliveryCard'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export interface StoredDelivery {
  card: DeliveryCard
  after: string[] // the chat item keys it goes after when the chat reopens, best first (its tool call, then anchors)
}

export interface DeliveryDeps {
  // 'file', 'dir', or null when nothing is there (never throws).
  kind(p: string): 'file' | 'dir' | null
  // shell.showItemInFolder: Explorer at the containing folder with the item selected.
  showItemInFolder(p: string): void
  // shell.openPath for a folder: '' when it opened, else why not.
  openFolder(p: string): Promise<string>
  dirname(p: string): string
  postItem(projectId: string, item: ChatItem, after?: string): void
  load(): StoredDelivery[] | undefined
  save(list: StoredDelivery[]): void
  anchors(projectId: string): string[]
  now(): number
  newId(): string
}

// Kept cards, newest last: enough for months of deliveries.
export const MAX_KEPT = 300

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
export const itemOf = (card: DeliveryCard): ChatItem => ({ kind: 'delivery', id: card.id, card })

export function createDeliveryDesk(d: DeliveryDeps) {
  let kept: StoredDelivery[] | null = null
  const all = (): StoredDelivery[] => {
    if (kept) return kept
    try {
      kept = (d.load() ?? []).filter((s) => s && s.card && typeof s.card.id === 'string' && typeof s.card.path === 'string')
    } catch {
      kept = []
    }
    return kept
  }
  const persist = () => {
    const list = all()
    if (list.length > MAX_KEPT) kept = list.slice(-MAX_KEPT)
    try {
      d.save(all())
    } catch {
      // The card still shows now; it may not come back after a restart.
    }
  }
  const find = (projectId: string, cardId: string): DeliveryCard | undefined =>
    all().find((s) => s.card.id === cardId && s.card.projectId === projectId)?.card

  // The nearest folder above `p` that still exists (never `p` itself), or null.
  function nearestFolder(p: string): string | null {
    let at = p
    for (let i = 0; i < 64; i++) {
      const up = d.dirname(at)
      if (!up || up === at) return null
      if (d.kind(up) === 'dir') return up
      at = up
    }
    return null
  }

  return {
    // The tool call. `toolUseId`: the card sits right after it in the chat.
    deliver(projectId: string, args: unknown, toolUseId?: string): ToolResult {
      const checked = checkDeliveryInput(args)
      if (!checked.ok) return text(checked.why, true)
      const { path, next, note } = checked.value
      const kind = d.kind(path)
      if (!kind) return text(`There is nothing at ${path}. Deliver only a file that exists now: check the path (or finish the build first), then call deliver_file again.`, true)
      const card: DeliveryCard = {
        id: `delivery-${d.newId()}`,
        projectId,
        path,
        name: baseName(path),
        folder: kind === 'dir',
        next,
        ...(note ? { note } : {}),
        at: d.now()
      }
      all().push({ card, after: [...(toolUseId ? [toolUseId] : []), ...d.anchors(projectId)] })
      persist()
      d.postItem(projectId, itemOf(card), toolUseId)
      return text(
        `The delivery card for ${card.name} is in the chat, with your next step and an "Open folder" button. ` +
          'In your reply, don’t repeat the path (it is in the card’s Details); a short plain line around it is enough.'
      )
    },

    status(projectId: string, cardId: string): DeliveryStatus {
      const card = find(String(projectId), String(cardId))
      if (!card || !isAbsolutePath(card.path)) return { state: 'unknown' }
      if (d.kind(card.path)) return { state: 'ready' }
      const up = nearestFolder(card.path)
      return up ? { state: 'missing', nearest: baseName(up) } : { state: 'missing' }
    },

    // "Open folder". Never throws: a problem comes back as words for the card.
    async reveal(projectId: string, cardId: string): Promise<DeliveryReveal> {
      try {
        const card = find(String(projectId), String(cardId))
        if (!card) return { ok: false, why: 'This card is too old to open its folder any more.' }
        if (!isAbsolutePath(card.path)) return { ok: false, why: 'This card’s file has no full path, so its folder can’t be found.' }
        if (d.kind(card.path)) {
          d.showItemInFolder(card.path)
          return { ok: true, shown: 'item' }
        }
        const up = nearestFolder(card.path)
        if (!up) return { ok: false, why: 'The file and its folder aren’t there any more.' }
        const err = await d.openFolder(up)
        return err ? { ok: false, why: `The folder couldn’t be opened: ${err}` } : { ok: true, shown: 'nearest' }
      } catch (e) {
        return { ok: false, why: `The folder couldn’t be opened: ${(e as Error)?.message ?? String(e)}` }
      }
    },

    // A chat (re)opened from its saved conversation: its kept cards go back where they first showed
    // (`arrange`, chat.ts arrangeItems), or at its end when it is already open. `has`: already there.
    restore(projectId: string, has: (itemId: string) => boolean, arrange?: (fn: (items: ChatItem[]) => ChatItem[]) => void): void {
      const mine = all().filter((s) => s.card.projectId === projectId && !has(s.card.id))
      if (!mine.length) return
      if (!arrange) {
        for (const s of mine) d.postItem(projectId, itemOf(s.card))
        return
      }
      arrange((items) => placeCards(items, mine.map((s) => ({ item: itemOf(s.card), after: s.after }))))
    }
  }
}

export type DeliveryDesk = ReturnType<typeof createDeliveryDesk>

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// The window's two calls (src/preload/index.ts deliveryStatus, deliveryReveal): a project and a card id, nothing else.
export function registerDeliveryIpc(handle: Handle, desk: DeliveryDesk): void {
  handle('delivery:status', (projectId: unknown, cardId: unknown) => desk.status(String(projectId ?? ''), String(cardId ?? '')))
  handle('delivery:reveal', (projectId: unknown, cardId: unknown) => desk.reveal(String(projectId ?? ''), String(cardId ?? '')))
}
