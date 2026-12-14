// What Evani Remote's phone does with every card the desktop chat can show (docs/remote.md, "Every card on the phone").
//
// The owner, 2026-11-17: "Update the phone app, all card ls should ba answerable on the phone no card should push to open
// on pc". So every card the PC can show is answerable from the paired phone, with the same choices, words and
// recommendation, through the PC's own handlers; no card tells him to open it on the PC.
//
// The phone draws the desktop's own chat, so a card is either:
//   full     the card as it is on the PC, with its buttons: they use the phone's remote calls
//   actions  the card, with the buttons the phone's remote calls allow (the "needs you" cards: per source, below)
//   view     only for a kind this phone page doesn't know yet (a newer PC): its words and "Reload this screen to answer
//            it here." (the PC serves the newer page). Never "open on your PC".
// A kind the phone does not know yet gets the generic card (title, plain text, the reload line): never dropped.
//
// Both tables are exhaustive over the app's types, so adding a ChatItem kind or an AskSource without deciding
// what the phone does fails the type check, and tests/remoteCards.test.mjs fails it again from the source text;
// tests/phoneCardsAnswerable.test.mjs fails if any card loses its phone answer or gets an "open on PC" line back.
// Pure: no Electron, no DOM.

import type { AskSource } from './askUser'
import type { ChatItem } from './types'

// A card this page is too old to draw (the PC is newer): reloading fetches the PC's newer page, which can answer it.
export const RELOAD_LINE = 'Reload this screen to answer it here.'
export const VIEW_ONLY_LINE = 'This phone can view only. Pair it again for full access to answer from here.'
// Words no phone card may show (tests/phoneCardsAnswerable.test.mjs): the owner's "no card should push to open on pc".
export const PC_PUSH_WORDS = /open (?:this|it|them) on (?:your|the) (?:pc|computer)|(?:is|are|stays?) on (?:your|the) pc\b|on your pc to (?:answer|see|comment|tick)|answer (?:it|this) on (?:your|the) (?:pc|computer)/i

export type PhoneCardMode = 'full' | 'actions' | 'view'

// Every chat item kind. `ask` is decided per source below.
export const CHAT_KIND_PHONE: Record<ChatItem['kind'], PhoneCardMode> = {
  user: 'full',
  assistant: 'full',
  tool: 'full', // the "Steps" lines
  notice: 'full',
  'prior-art': 'full', // Use this approach / Use selected / Build fresh: research.choose
  'queue-skipped': 'full', // Send it anyway: queue.restore
  ask: 'actions', // per source (ASK_SOURCE_PHONE)
  permission: 'full', // Decline / Allow / Allow edits in <folder> / Just once / Freely: the PC's own handlers (permission.answer)
  handoff: 'full', // Send to <project> / Dismiss (card.act)
  'studio-review': 'full', // Approve / Request changes / Reject: App Studio's own decision (card.act)
  delivery: 'full', // a finished file's name and next step (ASK-21): nothing to answer
  'sync-job': 'full', // a synced job's card: where it runs and how far it is; its questions are answered on the PC
  'x-draft': 'full', // a draft's words; its approval is the X post card
  safeguard: 'full', // Start a new session / Try another model (card.act)
  'disk-reminder': 'full', // an old "time to check" card from before 2 Dec 2026: it draws nothing, here or on the PC (ChatMessages.tsx)
  'disk-all': 'full', // EVANI AI's all-projects Disk clean-up: what it found per project, and Check again (disk.*)
  guide: 'full', // a fixed how-to's words and links: nothing to answer
  'own-model-down': 'full', // Try again / Switch this project to Claude (card.act)
  'root-cause': 'full', // a problem's 5 Whys, and its comment box to the worker (threads.message)
  'generated-image': 'full', // a picture ChatGPT made: the picture itself (artifact.image)
  finished: 'full', // finished cards from a tab (TOOL-29): the phone page adds them itself; pin, comment and re-open work there
  'finished-model': 'full' // a finished column's 3D model (finishedModels.ts): information only, nothing to answer anywhere
}

// Every "needs you" source (AskSource): what a phone may do on its card.
//   answer  an option, ticked options or words (asks.answer), and Dismiss (asks.dismiss)
//   check   a thread's work is ready to check: Looks good / Needs changes with words (asks.check)
//   restart Restart & update (or Pause all and close) waiting for your OK, and the pre-flight wait's cards: the same
//           options (asks.answer, one option only), with the phone's own confirm step before anything starts; full
//           access only, and starts are rate limited (src/main/remoteRestartCore.ts, docs/remote.md "Restart & update")
//   choose  the card's own words with its options as buttons: one tap is the answer (asks.answer, one option only),
//           the same answer path as the PC card's button (publish, permission, folder, device...); full access only
//   view    only a source this page doesn't know (a newer PC): its words and the reload line
export type PhoneAskMode = 'answer' | 'check' | 'restart' | 'choose' | 'view'

export const ASK_SOURCE_PHONE: Record<AskSource, PhoneAskMode> = {
  ask: 'answer',
  question: 'answer',
  report: 'answer',
  ready: 'check',
  permission: 'choose',
  blocked: 'choose',
  schedule: 'choose',
  xpost: 'choose', // Approve / Reject, with the post's text, reply and pictures on the card (asks.picture)
  xlogin: 'choose', // Sign in with the saved login (the X tab's own sign-in: x.signIn) or Dismiss
  publish: 'choose',
  studio: 'choose',
  research: 'choose', // its options are the Prior art card's picks
  device: 'choose',
  build: 'choose',
  brief: 'choose',
  mail: 'choose', // its options; a password or token goes in its own sealed call (mail.finish), never stored on the phone
  realinput: 'choose',
  desktop: 'choose', // desktop control's This time / Always / Don't allow (the owner, 2026-12-08: his keyboard and mouse were dead)
  failed: 'choose',
  reset: 'choose',
  evani: 'choose',
  commons: 'choose', // Share or Not now: the owner's own answer, as on the PC
  resource: 'choose',
  qqloop: 'choose',
  qqreview: 'choose',
  restart: 'restart',
  lookguard: 'choose',
  tabaccess: 'choose',
  browsersite: 'choose',
  modeluse: 'choose', // spending Evani credits: the PC still refuses an Approve the balance doesn't cover
  spend: 'choose', // CEO mode's spend request: the owner says he paid it himself, or not now (nothing is paid from here)
  register: 'choose', // the weekly clean-up card: Launch clean-up reviewer or Skip, one tap
  // A job's admin approval: answered on the phone by its own admin card (admin.decide), with the phone's name for the
  // log (src/shared/adminJobs.ts); the cards' list leaves it out and asks.answer refuses it (remoteApiCore.ts).
  adminjob: 'choose'
}

export const ASK_SOURCES = Object.keys(ASK_SOURCE_PHONE) as AskSource[]

// A source this phone doesn't know (a newer PC) is a view card: its words and "Reload this screen to answer it here."
export function phoneAskMode(source: unknown): PhoneAskMode {
  const key = typeof source === 'string' ? source : 'ask'
  return Object.hasOwn(ASK_SOURCE_PHONE, key) ? ASK_SOURCE_PHONE[key as AskSource] : 'view'
}

// What a phone shows when its tap on a card's option didn't go through: the PC couldn't be reached (the buttons stay,
// try again), or the card was already answered (on the PC or another phone; never applied twice), or the PC's own words.
export const PHONE_OFFLINE_LINE = 'Couldn’t reach your PC, try again.'
export const PHONE_ALREADY_LINE = 'Already answered: nothing was changed.'
export function phoneAnswerError(message: unknown): { text: string; already: boolean } {
  const m = typeof message === 'string' ? message : ''
  if (/already (?:answered|chosen|dismissed|resolved)|no such question|request is gone|question is gone|no longer waiting/i.test(m)) return { text: PHONE_ALREADY_LINE, already: true }
  if (!m || /not connected|didn.t answer in time|reach|offline|network|timed? ?out|connection|closed|lost/i.test(m)) return { text: PHONE_OFFLINE_LINE, already: false }
  return { text: m, already: false }
}

export const knownChatKind = (kind: unknown): kind is ChatItem['kind'] => typeof kind === 'string' && Object.hasOwn(CHAT_KIND_PHONE, kind)

// ---- The generic card ----

export interface GenericCard {
  title: string
  text: string
}

const TITLE_KEYS = ['label', 'title', 'name', 'heading'] as const
const TEXT_KEYS = ['text', 'detail', 'question', 'summary', 'reason', 'message', 'body', 'note', 'description'] as const
const MAX_TEXT = 600

const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const firstString = (o: Record<string, unknown>, keys: readonly string[]): string => {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// Title and plain text for an item the phone has no card for: its own words when it has some (top level, then its
// `card`), else a plain line. Never throws, never empty.
export function genericCardOf(item: unknown): GenericCard {
  const o = asObj(item)
  const inner = asObj(o.card)
  const title = firstString(o, TITLE_KEYS) || firstString(inner, TITLE_KEYS) || 'Something for you to look at'
  let text = firstString(o, TEXT_KEYS) || firstString(inner, TEXT_KEYS)
  if (text === title) text = ''
  return { title: clip(title, 120), text: clip(text, MAX_TEXT) }
}

// Whether the PC card takes the owner's own words (its common layout's "Write your own answer"): never on a choices-only
// card, nor on the cards the PC draws their own way with buttons only (a publish card, the library's publish card, an X
// post, an X sign-in, a paid model's card, a mail card's password field). The phone offers words exactly where the PC
// does, and the PC refuses words anywhere else (remoteApiCore.ts asks.answer).
export function cardTakesWords(r: { source?: unknown; choicesOnly?: unknown; fyi?: unknown; publish?: unknown; evani?: unknown; xpost?: unknown; modelUse?: unknown; mail?: unknown }): boolean {
  if (r.choicesOnly || r.fyi) return false
  const s = typeof r.source === 'string' ? r.source : 'ask'
  if (s === 'xlogin' || s === 'xpost') return false
  if ((s === 'publish' && r.publish) || (s === 'evani' && r.evani) || (s === 'modeluse' && r.modelUse) || (s === 'mail' && r.mail)) return false
  return true
}
