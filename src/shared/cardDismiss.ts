// Dismiss on every card (rule ASK-24, the Evani Bible: src/shared/bible/cards.ts). One control, the same look and place on
// every card, on the PC and on the paired phone (CardDismiss.tsx, DismissableCard in ChatMessages.tsx).
//
// What Dismiss means, by what the card is:
//   close       a card that only informs or offers to open something (App Studio review, delivery, research, disk
//               reminder...): it just closes. Nothing is run, sent or answered; the card's own button is never pressed.
//   decision    a card that asks you something (ask_user, approvals, Allow cards, Publish, Restart...): Dismiss is "Not
//               now". It is never a Yes or an approval and never runs the card's action. The asker is told plainly that
//               you dismissed it without answering, and work held for your answer stays held (askUserCore.ts dismiss).
//   permission  an Allow card inside the chat: Not now, the step is not allowed (a No the asker is told about).
//   none        not a card at all (your messages, replies, steps, one-line notices): there is nothing to dismiss.
//
// A dismissed card stays dismissed: the PC keeps the card's id in cards-dismissed.json (src/main/cardDismiss.ts) and a card
// with that id is never put back, after a restart or on the phone. Both tables below are exhaustive over the app's
// types, so a new ChatItem kind or AskSource added without deciding its Dismiss fails the type check, and
// tests/cardDismiss.test.mjs fails it again from the source text.
// Pure: no Electron, no DOM.

import type { AskSource } from './askUser'
import type { ChatItem } from './types'

export type CardDismissWay = 'close' | 'decision' | 'permission' | 'none'

export const DISMISS_LABEL = 'Dismiss'
// The tooltip each way shows: the same words on every card of that way.
export const DISMISS_TIPS: Record<Exclude<CardDismissWay, 'none'>, string> = {
  close: 'Close this card. Nothing is done and nothing is sent.',
  decision: 'Not now: close this without answering. It is never a Yes, and anything waiting for your answer stays on hold.',
  permission: 'Not now: this step is not allowed. It is never a Yes, and whoever asked is told you dismissed it.'
}

// Every chat item kind: what its Dismiss is.
export const CHAT_KIND_DISMISS: Record<ChatItem['kind'], CardDismissWay> = {
  user: 'none',
  assistant: 'none',
  tool: 'none',
  notice: 'none', // a one-line note, not a card
  ask: 'decision', // pending: Not now (asks.dismiss); answered or dismissed already: the card closes
  permission: 'permission',
  handoff: 'close', // offered: the card's own Dismiss (nothing is sent); after that it just closes
  'studio-review': 'close', // the review itself stays in App Studio; only the card closes
  delivery: 'close',
  'sync-job': 'close', // a synced job's card (docs/sync-with.md): closing it only hides it here; the job carries on
  'x-draft': 'close', // the draft stays in the X tab's Drafts
  'prior-art': 'close', // research:dismiss for one still waiting for a pick (nothing is built from it), else it closes
  'queue-skipped': 'close', // the held message stays where it was; only the note closes
  safeguard: 'close',
  'disk-reminder': 'close',
  'disk-all': 'close',
  guide: 'close',
  'own-model-down': 'close',
  'root-cause': 'close',
  'generated-image': 'close', // the picture file stays in the project
  finished: 'close',
  'finished-model': 'close' // only the card closes: the column, its model file and the chat's kept copy stay
}

// Every "needs you" card (AskSource): all of them are decisions, so Dismiss is Not now on each of them.
// 'closes' marks a card that waits on nothing once it is closed; 'holds' one whose work waits for your answer.
export const ASK_SOURCE_DISMISS: Record<AskSource, 'holds' | 'closes'> = {
  ask: 'holds',
  question: 'holds',
  report: 'holds',
  ready: 'closes', // a thread's work to check: closed, not verified, not sent back
  permission: 'holds',
  blocked: 'holds',
  schedule: 'holds',
  xpost: 'holds',
  xlogin: 'closes',
  publish: 'holds',
  studio: 'closes',
  research: 'closes',
  device: 'holds',
  build: 'closes',
  brief: 'closes',
  mail: 'closes',
  realinput: 'holds',
  desktop: 'holds', // Dismiss is Don't allow: the agent is told and carries on without that app
  failed: 'closes',
  reset: 'closes',
  evani: 'holds',
  commons: 'holds',
  resource: 'closes',
  qqloop: 'holds',
  qqreview: 'holds',
  restart: 'holds',
  lookguard: 'holds',
  tabaccess: 'holds',
  browsersite: 'holds',
  modeluse: 'holds',
  adminjob: 'holds', // the job waits for the owner's answer (here or on his phone); Not now leaves it on the phone
  register: 'closes',
  spend: 'holds' // CEO mode's spend request (OWN-13): Not now; nothing is bought and the stopped step stays stopped
}

// A finished card from a tab (TOOL-29) is not in the chat's own items (the window mixes it in by time): each card of a
// stack is dismissed by this id, kept like any other, and left out of the finished view (src/main/finishedCards.ts).
export const FINISHED_CARD_PREFIX = 'finished-card:'
export const finishedCardId = (tab: string, ref: string): string => `${FINISHED_CARD_PREFIX}${tab}:${ref}`
export const isFinishedCardId = (id: string): boolean => id.startsWith(FINISHED_CARD_PREFIX)

export const dismissWayOf = (kind: ChatItem['kind']): CardDismissWay => CHAT_KIND_DISMISS[kind] ?? 'none'
export const isCardKind = (kind: ChatItem['kind']): boolean => dismissWayOf(kind) !== 'none'
// The kinds Dismiss closes by itself (the card is dropped from the chat and its id kept).
export const closesByItself = (kind: ChatItem['kind']): boolean => dismissWayOf(kind) === 'close'

// What the asker hears when its card is dismissed (askUserCore.ts): plain, never a Yes, never "ask again".
export const DISMISSED_FOR_ASKER = 'The user dismissed this without answering. That is Not now, not a Yes.'

// Whether a card's saved state means Dismiss would only close it (nothing is waiting on it any more).
export function dismissOnlyCloses(item: ChatItem, askPending?: boolean): boolean {
  if (item.kind === 'ask') return !askPending
  if (item.kind === 'permission') return !!item.decided
  return true
}

// The ids kept (per project) so a dismissed card is never shown again: newest last, bounded.
export const MAX_DISMISSED_KEPT = 600
export type DismissedCards = Record<string, string[]>
export function withDismissed(all: DismissedCards, projectId: string, itemId: string): DismissedCards {
  const kept = (all[projectId] ?? []).filter((x) => x !== itemId)
  kept.push(itemId)
  return { ...all, [projectId]: kept.slice(-MAX_DISMISSED_KEPT) }
}
export const isDismissedCard = (all: DismissedCards, projectId: string, itemId: string): boolean => !!all[projectId]?.includes(itemId)
export function cleanDismissed(raw: unknown): DismissedCards {
  const out: DismissedCards = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [project, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(ids)) continue
    const list = ids.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200)
    if (list.length) out[project.slice(0, 200)] = list.slice(-MAX_DISMISSED_KEPT)
  }
  return out
}

// What an agent hears when its Allow card (a permission question) is dismissed: a No for now, in plain words.
export const DISMISSED_PERMISSION_TEXT =
  'The user dismissed this question without answering. That is Not now, not a Yes: do not run this step. Carry on with what does not depend on it, and mention it in your report.'

// What an agent hears when a card that asks to choose (two or more options, an approval) is dismissed: never a Yes,
// the action it asked about is not started, and held work stays held. Free-text questions keep the plain wording.
export const DISMISSED_DECISION_TEXT =
  ' That is Not now, not a Yes: do not go ahead with what it asked about, and do not ask it again straight away. Carry on with what does not depend on it, and mention it in your report.'
