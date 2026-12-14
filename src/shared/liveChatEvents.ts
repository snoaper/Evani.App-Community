// One shape for live chat, whatever the platform (docs/live-interactive-banners.md). Pure types.
//
//   ChatItem: what a platform adapter hands the main process (youtubeLiveCore.ts chatPageOf for
//     YouTube). It still carries the platform's real ids; it never leaves the main process.
//   ChatEvent: what an interactive banner's code gets (src/main/liveChatBannerCore.ts makes it):
//     the same, with every id replaced by a one-way hash, names and words filtered, plain text.
//
// The event-listener contract is StreamElements-style (ideas only, from their public widget docs):
// one "onEventReceived" event carrying { listener, event }, and one "onWidgetLoad" hook.

export type ChatPlatform = 'youtube' | 'test'
export type ChatEventType = 'chat' | 'superchat' | 'member' | 'delete' | 'ban'
export const CHAT_EVENT_TYPES: readonly ChatEventType[] = ['chat', 'superchat', 'member', 'delete', 'ban']
export type ChatRole = 'viewer' | 'mod' | 'owner'

export interface ChatItem {
  platform: ChatPlatform
  type: ChatEventType
  id: string // the platform's own message id
  authorId: string // the platform's own id for the author ('' when there is none)
  name: string
  text: string
  role: ChatRole
  ts: number
  amount?: string // a Super Chat's amount, as the platform words it ("£5.00")
  targetId?: string // delete: the platform's id of the message removed
  bannedId?: string // ban: the platform's id of the viewer banned
  bannedName?: string
}

export interface ChatEvent {
  platform: ChatPlatform
  type: ChatEventType
  id: string // "m_…": a hash, never the platform's id
  userId: string // "u_…": a hash, never the platform's id (a ban's: the banned viewer)
  name: string // filtered
  text: string // filtered, plain text, at most the banner's maxChars
  role: ChatRole
  ts: number
  amount?: string
  targetId?: string // delete: the "m_…" of the message removed
  entry?: boolean // it counts as this viewer's entry in the round (the banner's chat rules)
  command?: string // a moderator command, without its "!" ("newword")
  args?: string // the words after it
}

// What evani.say() answers.
export interface SayAnswer {
  posted: boolean // it went into the live chat
  shown: boolean // it was shown on the banner instead
  why: string // plain words when it wasn't posted
}

// The words the banner AI and the docs use for the contract (one place).
export const BANNER_EVENT_DOC = `Each chat event (e.detail.event, with e.detail.listener = its type):
{ platform: "youtube" | "test",
  type: "chat" | "superchat" | "member" | "delete" | "ban",
  id: "m_…",            // this message (a stand-in id, never YouTube's)
  userId: "u_…",        // the viewer (a stand-in id); for "ban", the banned viewer
  name: "SpaceCat42",   // display name, already filtered
  text: "e",            // the words, already filtered; plain text, never code
  role: "viewer" | "mod" | "owner",
  ts: 1763560000000,    // when (ms)
  amount?: "£5.00",     // superchat only
  targetId?: "m_…",     // delete only: the message that was removed
  entry?: true,         // it counts as this viewer's entry in the round (see interactive.chat.entry)
  command?: "newword",  // a moderator command ("!newword cat"): only the owner and moderators get these
  args?: "cat" }        // the words after the command
"delete" and "ban" mean: take that message's or that viewer's guesses, votes and points out of the game.`

export const BANNER_API_DOC = `The banner's code is plain JavaScript (no imports, no modules). It runs sealed off: no network, no page, no DOM, no storage but evani.store. Available:
- addEventListener("onWidgetLoad", (e) => { e.detail.fields /* the owner's option values */; e.detail.store /* its saved data */; e.detail.drives /* the driven options' current values */ })  // once, at the start
- addEventListener("onEventReceived", (e) => { const { listener, event } = e.detail; /* listener: "chat" | "superchat" | "member" | "delete" | "ban" */ })
  (window.addEventListener works too; nothing else on window exists.)
- evani.set(name, value) or evani.set({ name: value, … }): change one of the options listed in interactive.drives. Text options take words (cut to their max), colour options "#rrggbb" or "#rrggbbaa" ("…00" hides a part), number options a number (clamped to its min and max; a shape's "meter" shows it as a bar).
- evani.newRound(): every viewer may enter again (with interactive.chat.oncePerRound).
- evani.say(words): asks to post in the live chat; returns a promise of { posted, shown, why }. Only if interactive.say is true AND the owner switched posting on; otherwise (or when held back) the words show on the banner for a few seconds. At most one post every 10 s. Use it rarely (a round's start and its winner).
- evani.store.get(key) / evani.store.set(key, value): small saved data (JSON values, 16 KB in all), kept between runs (scores, a leaderboard).
- evani.sanitize(words): the profanity filter (chat words already come filtered).
- evani.fields: the owner's option values (read only).
- setTimeout(fn, ms) and setInterval(fn, ms) with a function; Math, Date, JSON, arrays, strings.`
