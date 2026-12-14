// Comment on a card: every card in the chat can carry a comment to the project's orchestrator
// ("ask for changes"). This builds that message and holds the decision rule. Pure, so the tests
// can load it (tests/cardComment.test.mjs); the box itself is components/CardComment.tsx.
//
// The message goes the way every message you type goes (api.sendChat, the same queue as the
// message box), as a quote of the card followed by your words, so the chat shows it as your own
// message with the card quoted above it (shared/replyQuote.ts reads it back).
//
//   Replying to 1 part of the conversation:
//   > Card "Publish Crystal Cavern to the Evani library?" (Evani library publish), from thread "Go live…". Still open: not approved.
//
//   Change request: <your words>

import { sentText, snippetOf, withQuotes } from './replyQuote'

// What a comment is about.
export interface CardRef {
  kind: string // "Evani library publish", "Permission", "Question", "Ready to check", ...
  title: string // the card's own question or heading
  worker?: string // the thread it came from, when it has one
}

export const COMMENT_LIMIT = 2000
const TITLE_CHARS = 140

// Your words: line endings made plain, trailing spaces dropped, trimmed, and cut (with a mark) when very long.
export function cleanComment(text: string, max = COMMENT_LIMIT): string {
  return sentText(text, max)
}

// 'send': the card stays as it is. 'send-and-decline': the card's own decline action is done as well.
export type CommentAction = 'send' | 'send-and-decline'

export interface CommentDecision {
  sends: boolean // the comment goes to the orchestrator
  approves: false // a comment never approves, allows or publishes anything
  declines: boolean // the card's existing decline action runs too
  cardStaysOpen: boolean
}

// The one rule: a comment is never an approval. Only "Send and decline" does anything to the card,
// and only when the card has a decline action; on a card without one it is just a send.
export function commentDecision(action: CommentAction, hasDecline: boolean, comment: string): CommentDecision {
  const sends = cleanComment(comment) !== ''
  const declines = sends && action === 'send-and-decline' && hasDecline
  return { sends, approves: false, declines, cardStaysOpen: !declines }
}

export function cardLine(ref: CardRef, declined: boolean): string {
  const title = snippetOf(ref.title, TITLE_CHARS) || ref.kind
  const kind = ref.kind && ref.kind !== title ? ` (${ref.kind})` : ''
  const from = ref.worker ? `, from thread "${snippetOf(ref.worker, 80).replace(/"/g, "'")}"` : ''
  return `Card "${title.replace(/"/g, "'")}"${kind}${from}. ${declined ? 'You declined it with this comment.' : 'Still open: not approved.'}`
}

// The text sent to the orchestrator, or null when the comment is empty.
export function cardCommentMessage(ref: CardRef, comment: string, declined = false): string | null {
  const words = cleanComment(comment)
  if (!words) return null
  return withQuotes([{ text: cardLine(ref, declined) }], `${CHANGE_REQUEST} ${words}`)
}

export const CHANGE_REQUEST = 'Change request:'

// A sent message that is a change request on a card, for showing it: the card line and your words.
export function isChangeRequest(body: string): boolean {
  return body.startsWith(`${CHANGE_REQUEST} `)
}

// The plain name of a needs-you card, by its source (src/shared/askUser.ts AskSource).
const ASK_KIND: Record<string, string> = {
  ask: 'Question',
  question: 'Question',
  permission: 'Permission',
  blocked: 'Blocked step',
  report: 'Thread report',
  schedule: 'Schedule',
  ready: 'Ready to check',
  xpost: 'X post draft',
  xlogin: 'X sign-in',
  publish: 'Publish a page',
  studio: 'App Studio review',
  research: 'Research',
  device: 'Test device',
  build: 'App build',
  brief: 'Brief',
  mail: 'Evani.Mail',
  realinput: 'Real mouse and keyboard',
  desktop: 'Desktop app',
  failed: 'Failed step',
  reset: 'Usage reset',
  evani: 'Evani library publish',
  resource: 'Computer load',
  restart: 'Restart Evani.App',
  tabaccess: 'Hidden tab',
  browsersite: 'Browser tab',
  modeluse: 'Paid model use'
}
export const askKindLabel = (source: string): string => ASK_KIND[source] ?? 'Question'
