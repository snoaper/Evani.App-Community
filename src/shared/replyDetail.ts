// Reply detail (Settings > General): how long and detailed the orchestrator's
// replies in the chat are, and EVANI AI's spoken replies with them. Brief by default.
//
// The orchestrator's system prompt is fixed when its chat starts, so the level
// is set there (for the first turn) and also added to the first message Evani.App
// sends it in each run (and after compacting), and to the next message whenever
// the level changes (chat.ts sendMessage, needsReplyStyle), as its own small text block:
//   <evani-reply-style>Brief: …</evani-reply-style>
// The chat never shows that block: history and transcripts strip it
// (stripReplyStyle). Plain logic shared by main, the UI and the tests
// (tests/replyDetail.test.mjs).

import { z } from 'zod'

export const REPLY_DETAILS = ['detailed', 'balanced', 'brief'] as const
export type ReplyDetail = (typeof REPLY_DETAILS)[number]
export const DEFAULT_REPLY_DETAIL: ReplyDetail = 'brief'

// Anything saved that isn't a level (missing, from before this setting, or broken) is the default.
export const replyDetailSchema = z.enum(REPLY_DETAILS).catch(DEFAULT_REPLY_DETAIL)

export function replyDetailOf(settings: { replyDetail?: unknown } | null | undefined): ReplyDetail {
  return replyDetailSchema.parse(settings?.replyDetail)
}

// For Settings: plain words for a non-technical reader.
export const REPLY_DETAIL_OPTIONS: { value: ReplyDetail; label: string; description: string }[] = [
  { value: 'detailed', label: 'Detailed (for learning)', description: 'Explains what was done, why and how, in plain language.' },
  { value: 'balanced', label: 'Balanced (keep me informed)', description: 'The outcome plus the key points.' },
  { value: 'brief', label: 'Brief (short and sweet)', description: 'A few sentences. No step-by-step breakdowns, long lists or tables unless you ask.' }
]

// ---- The orchestrator ----

import { STYLE, KEEP, replyStylePromptNote } from './bible/orchestration' // words: the Evani Bible
export { replyStylePromptNote }

// Never at the cost of what the user must know.

import { REPLY_STYLE_TAG } from './bible/names' // words: the Evani Bible
export { REPLY_STYLE_TAG }
// Its name before the rename (docs/rename-to-evani.md): still read in older conversations.
export const LEGACY_REPLY_STYLE_TAG = 'vibedeck-reply-style'
// Both kinds of app-added guidance stay out of chat history and transcripts.
const STYLE_TAGS = [REPLY_STYLE_TAG, LEGACY_REPLY_STYLE_TAG, 'evani-work-route']

// The block added to each message to the orchestrator.
export function replyStyleBlock(detail: ReplyDetail): string {
  return `<${REPLY_STYLE_TAG}>Reply style: ${STYLE[detail]} ${KEEP}</${REPLY_STYLE_TAG}>`
}

// A message's content blocks for the orchestrator, with the note as the last block.
export function withReplyStyle<T>(content: T[], detail: ReplyDetail): (T | { type: 'text'; text: string })[] {
  return [...content, { type: 'text', text: replyStyleBlock(detail) }]
}

// Whether a message carries the note: the first one since the orchestrator
// started or its conversation was compacted (`last` unset), and whenever the
// level has changed since the last note. Each note stays in the conversation
// (and is resent with it every turn), so it isn't added to every message.
export function needsReplyStyle(last: ReplyDetail | undefined, now: ReplyDetail): boolean {
  return last !== now
}

// The line in the orchestrator's system prompt (read at chat start).

const STYLE_RE = new RegExp(`\\s*<(${STYLE_TAGS.join('|')})>[\\s\\S]*?</\\1>\\s*`, 'g')

// Text without the reply-style block (e.g. a message read back from history).
export function stripReplyStyle(text: string): string {
  return STYLE_TAGS.some((tag) => text.includes(`<${tag}>`)) ? text.replace(STYLE_RE, '\n').trim() : text
}

export function isReplyStyleBlock(text: string): boolean {
  const t = text.trimStart()
  return STYLE_TAGS.some((tag) => t.startsWith(`<${tag}>`))
}

// EVANI AI's spoken replies follow the same level: TESS_REPLY_LENGTH in src/shared/tessTools.ts.
