// Shortening an expired chat before its next message is sent.
//
// When a chat's saved context (the prompt cache) has expired, the message box says so (cacheWarmth.ts,
// coldSendNote). The owner's choice (chat, 2026-11-16): a message sent then can first shorten the chat into a
// summary (Claude Code's /compact) and be sent only afterwards, rather than re-reading the whole conversation.
//   "the next prompt will cause a compaction and then the prompt will be sent."
// And, later the same day: keep the old notification; add a setting (Settings > Replies > "When the saved context
// has expired") with three ways, default ask:
//   ask      - Send shows a pop-up from behind the chat: shorten first (yes), send as it is (no), always
//              shorten automatically from now on, or never ask again.
//   compact  - shorten first, always, with no question; the notice says so (COLD_COMPACT_NOTE).
//   send     - never ask, never shorten: today's behaviour and today's notice.
// It respects the chat's own saved-context lifetime: coldSendNote uses the chat's own ttl (a 1-hour window on
// accounts that have one, 5 minutes on those that don't), so a chat is "expired" by its own clock, and no wording
// here assumes an hour.
//
// What it really costs (checked, not guessed): compaction is itself one model call over the whole conversation
// (the Agent SDK counts "internal calls such as compaction" in modelUsage), so on a cold cache it reads the
// full conversation once at the cold write price, like the message would have (src/shared/shrink.ts reloadCost:
// "Reading its context once more (warm: a cache read; cold: a write)"), plus the short summary it writes. The
// first message after expiry is therefore NOT much cheaper; the saving is every message after it, which reads
// a short summary instead of the whole conversation. So no wording here promises a saving.
//
// Pure and Electron-free: the message box (renderer) and the main process share it.
// Tests: tests/coldCompact.test.mjs.

import { coldSendNote, type ColdNote } from './cacheWarmth'
import type { ContextInfo } from './context'
import { FIVE_MIN_MS, shortTokens } from './context'

type CacheInfo = Pick<ContextInfo, 'model' | 'used' | 'ttl' | 'lastAt' | 'compacted'>

// ---- The setting ----

export type ColdSendAction = 'ask' | 'compact' | 'send'
export const DEFAULT_COLD_SEND_ACTION: ColdSendAction = 'ask'
export function coldSendActionOf(settings: { coldSendAction?: string } | null | undefined): ColdSendAction {
  const v = settings?.coldSendAction
  return v === 'compact' || v === 'send' || v === 'ask' ? v : DEFAULT_COLD_SEND_ACTION
}
export const COLD_SEND_OPTIONS: { value: ColdSendAction; label: string; description: string }[] = [
  { value: 'ask', label: 'Ask me', description: 'Coming back to a chat after a while, Send asks first: compact the chat, or send your message as it is.' },
  { value: 'compact', label: 'Compact automatically', description: 'Your next message first compacts the chat, then is sent.' },
  { value: 'send', label: 'Just send', description: 'Never ask and never compact: your message is sent as it is, and the chat only tells you you’ve been away.' }
]

// ---- Words ----

// The notice above the message box when shortening is automatic (the owner's own wording, confirmed in the brief).
export const COLD_COMPACT_NOTE = 'You’ve been away a while. Your next message will first compact the chat (sum up the earlier conversation), then be sent.'

// In the chat itself, in order: while it runs, then when it has finished (before the reply starts).
export const COLD_SHORTENING_NOTICE = 'Compacting the chat before sending your message…'
export function coldShortenedNotice(pre: number, post?: number): string {
  return post !== undefined
    ? `Compacted the chat: ${shortTokens(pre)} → ${shortTokens(post)} tokens. Sending your message now.`
    : `Compacted the chat (${shortTokens(pre)} tokens before). Sending your message now.`
}

// The message box, while it runs.
export const COLD_SHORTENING_STATUS = 'Compacting the chat… your message is sent as soon as it’s done.'

// The pop-up (ask mode).
export const COLD_ASK_TITLE = 'Compact chat'
export const COLD_ASK_BODY =
  'You’ve been away a while, so this chat has to be read through again in full. Compacting sums up the earlier conversation so the chat carries on with less to resend; your message is sent right after, exactly as you wrote it.'
export const COLD_ASK_SHORT_WINDOW = 'On this account a chat only stays ready for 5 minutes, so this will come up whenever you pause for longer.'
export const COLD_ASK_YES = 'Compact chat'
export const COLD_ASK_NO = 'Send as it is'
export const COLD_ASK_ALWAYS = 'Always compact automatically'
export const COLD_ASK_NEVER = 'Never ask again'
export const COLD_ASK_CANCEL = 'Keep writing'

export const coldAskBody = (info: Pick<ContextInfo, 'ttl'> | null): string =>
  info && info.ttl <= FIVE_MIN_MS ? `${COLD_ASK_BODY} ${COLD_ASK_SHORT_WINDOW}` : COLD_ASK_BODY

// What the pop-up's buttons do. 'cancel': nothing is sent; the words stay in the box.
export type ColdAnswer = 'compact' | 'send' | 'always' | 'never' | 'cancel'
export function applyColdAnswer(answer: ColdAnswer): { shorten: boolean; send: boolean; save?: ColdSendAction } {
  switch (answer) {
    case 'compact': return { shorten: true, send: true }
    case 'send': return { shorten: false, send: true }
    case 'always': return { shorten: true, send: true, save: 'compact' }
    case 'never': return { shorten: false, send: true, save: 'send' }
    case 'cancel': return { shorten: false, send: false }
  }
}

// How it can end. Only 'done' and 'not-needed' let the message go.
export type ColdCompactResult =
  | { status: 'done'; pre: number; post?: number }
  | { status: 'not-needed' } // no longer expired (a message or a compaction came first): send as usual
  | { status: 'unavailable' } // this chat can't be shortened (another provider, a web chat, busy): send as before
  | { status: 'failed' }
  | { status: 'cancelled' }

export const COLD_FAILED_TEXT =
  'Couldn’t compact the chat, so your message was not sent. It’s still in the box. Press Send again to send it without compacting (the whole conversation is read again).'
export const COLD_CANCELLED_TEXT = 'Compacting the chat was stopped, so your message was not sent. It’s still in the box.'

// ---- Which chats, and when ----

// Which chats can be shortened: a Claude chat (not an OpenAI/Codex one, not another provider, not a web chat),
// between turns, in the window itself (not the phone). Everything else keeps today's notice and today's sending.
export interface ColdCompactChat {
  chatAccount?: string
  chatProvider?: string
  web?: boolean
  busy?: boolean
  phone?: boolean
}
export function canShortenFirst(chat: ColdCompactChat): boolean {
  return !chat.chatAccount && !chat.chatProvider && !chat.web && !chat.busy && !chat.phone
}

// The expired state that shows the note (never mind whether you already dismissed it: you were told).
export function expiredNote(info: CacheInfo | null, now: number): ColdNote | null {
  return coldSendNote(info, now)
}

// What sending does now: nothing special, ask first (the pop-up), or shorten first.
// `skipped`: you pressed Send again after a failed try, in this same expired period: it goes as it is.
export type ColdPlan = 'none' | 'ask' | 'compact'
export function coldPlan(o: { info: CacheInfo | null; now: number; chat: ColdCompactChat; action: ColdSendAction; skipped?: boolean }): ColdPlan {
  if (o.skipped || o.action === 'send' || !canShortenFirst(o.chat) || !expiredNote(o.info, o.now)) return 'none'
  return o.action === 'compact' ? 'compact' : 'ask'
}

// The notice's words: the shortening sentence only where the next message shortens by itself; else today's note.
export const noticeShortens = (plan: ColdPlan): boolean => plan === 'compact'

// The order of a send into an expired chat, in one place (the message box calls it just before it delivers):
// ask first if the plan says so, shorten if asked to, and only then say "go". The caller delivers the typed prompt,
// once, unchanged, only on { send: true }; on { send: false } it stays in the box, with `notice` if there is one.
export async function coldSend(o: {
  plan: ColdPlan
  ask: () => Promise<ColdAnswer>
  shorten: () => Promise<ColdCompactResult>
  saveAction: (action: ColdSendAction) => void // "Always" / "Never ask again": Settings > Replies
  failed: () => void // a shortening failed: Send again then goes as it is
}): Promise<{ send: true } | { send: false; notice?: string }> {
  if (o.plan === 'none') return { send: true }
  const todo = o.plan === 'ask' ? applyColdAnswer(await o.ask()) : { shorten: true, send: true, save: undefined }
  if (!todo.send) return { send: false }
  if (todo.save) o.saveAction(todo.save)
  if (!todo.shorten) return { send: true }
  const after = afterShortening(await o.shorten())
  if (after.send) return { send: true }
  if (after.skipNext) o.failed()
  return { send: false, notice: after.notice }
}

// What each result means for the message: send it, or keep it in the box with this plain notice.
export function afterShortening(result: ColdCompactResult): { send: true } | { send: false; notice: string; skipNext: boolean } {
  switch (result.status) {
    case 'done':
    case 'not-needed':
    case 'unavailable':
      return { send: true }
    case 'cancelled':
      return { send: false, notice: COLD_CANCELLED_TEXT, skipNext: false }
    case 'failed':
      return { send: false, notice: COLD_FAILED_TEXT, skipNext: true }
  }
}
