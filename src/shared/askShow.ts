// The Threads tab's "Waiting on you" rows and their Answer button: which rows there are, and which
// chat card an Answer click goes to. Plain functions (no Electron, no React) so a test can run them.
//
// A row is one pending request, found by its id (never by its words). The card is the one the chat shows
// for that request: an ordinary card (`ask-<id>`, askUserControl.ts postCards), or, for a permission
// request, the Allow card the chat already holds (its item id is inside the request's key,
// attentionCore.ts permissionItem). Answering the request (from the card, a notification or a phone)
// settles it in the list, so the row leaves with the next list: nothing here keeps its own copy.

import { sourceOf, type AskRequest } from './askUser'
import { cardIsOpen, priorArtItemId } from './research'
import type { ChatItem } from './types'

// The rows of Waiting on you for one project: pending requests, except the kinds that have their own
// rows (blocked writes, threads' reports) or their own section (ready to check).
export function waitingAskRows(list: AskRequest[], projectId: string): AskRequest[] {
  return list.filter(
    (r) => r.state === 'pending' && sourceOf(r) !== 'failed' && r.projectId === projectId && r.source !== 'blocked' && r.source !== 'report' && r.source !== 'ready'
  )
}

// The chat item id of a permission request's Allow card (null for any other kind).
export function permissionCardId(r: Pick<AskRequest, 'source' | 'key' | 'projectId'>): string | null {
  if (sourceOf(r) !== 'permission' || !r.key) return null
  const prefix = `permission:${r.projectId}:`
  return r.key.startsWith(prefix) ? r.key.slice(prefix.length) || null : null
}

// A Research pick (attentionCore.ts researchItem, key `research:<card id>`) has no card of its own in the
// chat: its card is the Prior art card (`prior-art-<card id>`, researchCore.ts). Null for any other kind.
const RESEARCH_KEY_PREFIX = 'research:' // attentionCore.ts researchKey
export function researchCardId(r: Pick<AskRequest, 'source' | 'key'>): string | null {
  if (sourceOf(r) !== 'research' || !r.key?.startsWith(RESEARCH_KEY_PREFIX)) return null
  return r.key.slice(RESEARCH_KEY_PREFIX.length) || null
}

// The chat's own item that carries a request's card (a permission's Allow card, a Research pick's Prior art
// card), or null when the request's card is an ordinary `ask-<id>` card.
export function ownCardItemId(r: Pick<AskRequest, 'source' | 'key' | 'projectId'>): string | null {
  const permission = permissionCardId(r)
  if (permission) return permission
  const card = researchCardId(r)
  return card ? priorArtItemId(card) : null
}

export type ShowPlan =
  | { kind: 'gone'; research: boolean } // the request no longer exists: settle the list, say so plainly, show nothing
  | { kind: 'card'; projectId: string; askId: string; permissionItemId: string | null; cardItemId: string | null; research: boolean; ensureInChat: boolean }

// Where an Answer click (or a notification click) goes. `ensureInChat`: an ordinary card the chat may
// have lost (posted while the chat was closed, or trimmed away) is posted again before it is shown.
// `cardItemId`: the chat's own item that is the card (no second card is posted for it).
// `was`: the request as the window last knew it, so a gone one still says what it was.
export function planShow(list: AskRequest[], id: string, was?: Pick<AskRequest, 'source' | 'key'>): ShowPlan {
  const r = list.find((x) => x.id === id)
  if (!r) return { kind: 'gone', research: !!was && sourceOf(was) === 'research' }
  const permissionItemId = permissionCardId(r)
  const cardItemId = ownCardItemId(r)
  const research = sourceOf(r) === 'research'
  return { kind: 'card', projectId: r.projectId, askId: r.id, permissionItemId, cardItemId, research, ensureInChat: r.state === 'pending' && cardItemId === null && !research }
}

// Does this chat item carry the card for the focused request? (ChatMessages scrolls to it.)
// `ownItemId`: the chat's own item for it (ownCardItemId: an Allow card or a Prior art card).
export function itemIsFocusedCard(item: { kind: string; id: string; askId?: string }, focus: string, ownItemId: string | null): boolean {
  if (item.kind === 'ask') return item.askId === focus
  return (item.kind === 'permission' || item.kind === 'prior-art') && ownItemId !== null && item.id === ownItemId
}

// The request in focus is the Research pick of this Prior art card: the card scrolls itself into view
// and lights up (PriorArtCard.tsx). Returns the request id to let go of, or null.
export function focusedResearchAsk(list: readonly Pick<AskRequest, 'id' | 'source' | 'key'>[], focus: string | null, cardId: string): string | null {
  if (!focus) return null
  const r = list.find((x) => x.id === focus)
  return r && researchCardId(r) === cardId ? r.id : null
}

// How long a card shown from a tag or notification stays lit up.
export const FOCUS_FLASH_MS = 2000

// A Research card still waiting for your pick stays in a long chat when it is trimmed (chat.ts,
// chatStore.ts), like a waiting question card, so its tag can always bring it on screen.
export const keepsOpenResearchCard = (item: Pick<ChatItem, 'kind'> & { card?: unknown }): boolean =>
  item.kind === 'prior-art' && !!item.card && cardIsOpen(item.card as Parameters<typeof cardIsOpen>[0])

// The short plain line shown where you clicked when there is nothing to show any more.
export function goneNote(research: boolean): string {
  return research ? 'That research item no longer exists.' : 'That question is no longer waiting.'
}

// Pressing Answer again for a card that is already the focus must still do something: the focus is let go first.
export const needsRefocus = (current: string | null, id: string): boolean => current === id
