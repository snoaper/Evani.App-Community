// The owner's own recent words, so the orchestrator can resume or archive one thread the owner paused only when he
// asked for it in his own words (see ORCH-36).
//
// Kept here: only what Evani.App itself marks as the owner's (ownerWordIntake.ts: a message typed in this project's
// chat box or a thread's box, on the PC or his paired phone, and his own answer on a card). An agent's message, the
// orchestrator's words, a relay, a page, a file or a tool result never reach the list, whatever they say. The tools'
// `owner_words` argument is only a pointer: it must be found inside one of these real messages, sent after the thread
// was paused, and that message must ask for the action (resume, or archive). A newer message of his saying to hold it
// (don't resume, keep it paused, don't archive) takes it back. Only his own part of a message is read, for or against:
// a reply's quoted words are somebody else's, and a question of his asks, it doesn't hold (ownPartOf, saysHold).
//
// Pure: no Electron (tests/orchestratorThreadControls.test.mjs). The store: ownerSaid.ts.

export type OwnerSaidVia = 'chat' | 'thread' | 'card' | 'phone'

export interface OwnerSaid {
  projectId: string
  at: number
  via: OwnerSaidVia
  text: string // his own words (a card: his answer)
  agentId?: string // the thread it was typed to, or whose card it answered
  cardId?: string
  question?: string // a card: what it asked (a plain "Yes" answers exactly that)
}

// `submit`: an Evani.commons Submit under Hold all (the orchestrator's Submit on his words counts as his go for that one
// block, tab 1.5.132; src/main/commons/index.ts).
// `go`: an Evani.commons Go of a mechanic column on his words (tab 1.5.138: "please make sure they run", "You could just
// start it again"); the bridge also needs his message to name the mechanics (src/main/commons/index.ts).
export type OwnerIntent = 'resume' | 'archive' | 'submit' | 'tree' | 'go'

export const OWNER_SAID_KEEP_MS = 24 * 3600_000 // a day: older words never count
export const OWNER_SAID_PER_PROJECT = 40
const TEXT_MAX = 2000

// Add one of his messages; older than a day, or beyond the last 40 of a project, drop out.
export function keepOwnerSaid(list: readonly OwnerSaid[], item: OwnerSaid, now: number): OwnerSaid[] {
  const text = String(item.text ?? '').trim().slice(0, TEXT_MAX)
  const fresh = list.filter((s) => now - s.at <= OWNER_SAID_KEEP_MS)
  if (!text || !item.projectId || now - item.at > OWNER_SAID_KEEP_MS) return fresh
  const next = [...fresh, { ...item, text, ...(item.question ? { question: String(item.question).slice(0, TEXT_MAX) } : {}) }]
  const mine = next.filter((s) => s.projectId === item.projectId)
  if (mine.length <= OWNER_SAID_PER_PROJECT) return next
  const drop = new Set(mine.slice(0, mine.length - OWNER_SAID_PER_PROJECT))
  return next.filter((s) => !drop.has(s))
}

const norm = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^a-z0-9'\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

// The verbs of each action. "not needed archive" is an archive ("Ok but if not needed archive", 2026-11-17); only a
// negation straight before the verb ("don't resume", "do not archive") turns it round.
const VERBS: Record<OwnerIntent, RegExp> = {
  resume: /\b(?:resume[ds]?|resuming|unpause[ds]?|un pause|carry (?:it |them |this |that )?on|continue|restart|keep going|pick (?:it |this |that |them )?(?:back )?up|start (?:it |this |that |them )?again|get (?:it |this |that |them )?going|go on with|finish (?:it|this|that|them|the (?:job|work|task)))\b/g,
  archive: /\b(?:archive[ds]?|archiving|tidy (?:it |them |this |that )?(?:away|up)|clear (?:it |them |this |that )?(?:away|out)|close (?:it|them|this|that|the threads?|the job)|put (?:it |them )?away|get rid of)\b/g,
  // "ok i am going to bed resubmit all you can" (2026-11-23), "submit the snow one", "send them all in". A Submit also
  // makes the column's round when it has none, so making or building blocks by name asks for it too: "Ok make all blocks
  // you need to to get the system working" (2026-11-24). Only the verb straight before the blocks or rounds (with words
  // of how many between): "make it work", "build the tree" or "make them smaller" are not a Submit.
  submit: /\b(?:re ?submit(?:s|ted|ting)?|submit(?:s|ted|ting)?|send (?:it|them|this|that|those|these|everything|all(?: of them)?|the \w+)(?: (?:all|one|ones|blocks?|rounds?))?(?: (?:in|off|up|over))?|hand (?:it |them |this |that |everything )?in|(?:make|build|create|finish)(?: (?:all|every|each|any|more|the|these|those|of|new|missing|remaining|other))* (?:blocks?|rounds?))\b/g,
  // An Evani.commons Build tree run: "start Mountain ranges build tree on Photoreal", "run the tree", "tree run".
  go: /\b(?:make sure (?:it|they|them|this|that|these|those|the \w+|all of them|everything) (?:runs?|is running|are running|goes|go|starts?)|run (?:it|them|this|that|these|those)(?: again)?|start (?:it|this|that|them|these|those|the \w+|all of them|everything)(?: (?:again|up|off|running))?|re ?start(?:s|ed)? (?:it|them|this|that|these|those|the \w+)|get (?:it|them|this|that|these|those) (?:going|running)|kick (?:it|them|this|that) off|set (?:it|them) (?:going|running)|keep (?:it|them) (?:going|running))\b/g,
  tree: /\b(?:(?:build(?:ing)?|run(?:ning)?|start(?:ing)?|do|go)(?: [a-z0-9'-]+){0,5} tree|tree (?:run|build))\b/g
}
const NEGATED = /\b(?:don't|dont|do not|never|no need to|not|stop|please don't)\s+(?:to\s+|yet\s+|you\s+)?$/

function verbSaid(intent: OwnerIntent, text: string): 'yes' | 'no' | null {
  const t = norm(text)
  const re = new RegExp(VERBS[intent].source, 'g')
  let any: 'yes' | 'no' | null = null
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (NEGATED.test(t.slice(Math.max(0, m.index - 24), m.index))) any ??= 'no'
    else return 'yes'
  }
  return any
}

const YES = /^(?:yes|yep|yeah|yup|ok|okay|sure|approve[d]?|go ahead|do it|please do)\b/

// Only his own part of a message. A reply carries the words it answers in front of his ("Replying to 1 part of the
// conversation:" and "> " lines, src/shared/replyQuote.ts; "› " as some views show them): those are somebody else's
// words (usually the orchestrator's), never his instruction, for or against. Evani.Dev, 2026-11-24: his reply "dont i
// need to press lift hold", under a quote of the orchestrator's "...with Hold all still on", was read as a hold and
// took back his tree run.
export function ownPartOf(text: string): string {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*[>›]/.test(line) && !/^\s*Replying to \d+ parts? of the conversation:?\s*$/i.test(line))
    .join('\n')
    .trim()
}

// Does this message of his ask for the action? His own words, or a plain yes to a card that asked exactly that.
export function asksFor(intent: OwnerIntent, said: Pick<OwnerSaid, 'text' | 'question'>): boolean {
  const text = ownPartOf(said.text)
  const own = verbSaid(intent, text)
  if (own) return own === 'yes'
  return !!said.question && YES.test(norm(text)) && verbSaid(intent, said.question) === 'yes'
}

// ---- A hold: his instruction, never his question ----

// His clauses, each with whether it asks rather than instructs. A question ("dont i need to press lift hold", "should i
// press hold?", "is the tree on hold?") asks; a polite request ("can you stop the tree?", "could you hold it please")
// instructs. A sentence ending in "?" asks in its last clause ("should i press go, or hold?"); a clause before it that
// instructs still does ("wait, why is the hill building?").
// Only what starts a question: "do it and then stop", "need you to hold it", "don't you build that tree" instruct.
const LEAD = String.raw`(?:(?:ok|okay|so|but|and|also|then|now|well|hmm+|um+|uh+|oh|ah|btw|sorry|right|yes|no)\s+)*`
const POLITE = new RegExp(String.raw`^${LEAD}(?:can|could|would|will|can't|cant|won't|wont)\s+(?:you|u)\b|\bplease\b|\bpls\b`)
const ASKS = new RegExp(
  String.raw`^${LEAD}(?:(?:should|shall|is|isn't|isnt|are|aren't|arent|am|was|wasn't|wasnt|were|weren't|werent|has|hasn't|hasnt|haven't|havent|did|didn't|didnt|does|doesn't|doesnt|what|what's|whats|why|how|how's|hows|which|who|whose|where|where's|wheres|whether)\b|do\s+(?:i|we|they|you)\b|(?:don't|dont)\s+(?:i|we|they)\b|(?:can|can't|cant|could|couldn't|couldnt|would|wouldn't|wouldnt|will|won't|wont|shouldn't|shouldnt)\s+(?:i|we|it|they|he|she|this|that|these|those|the|there|my|our)\b)`
)
function clausesOf(text: string): { words: string; asks: boolean }[] {
  const out: { words: string; asks: boolean }[] = []
  for (const sentence of ownPartOf(text).split(/\n+|(?<=[.!?;])\s+/)) {
    const s = sentence.trim()
    if (!s) continue
    const asked = /\?[\s"'”’)]*$/.test(s)
    const parts = s.split(/[,:;]|\s[-–—]\s/).map(norm).filter(Boolean)
    parts.forEach((words, i) => out.push({ words, asks: !POLITE.test(words) && (ASKS.test(words) || (asked && i === parts.length - 1)) }))
  }
  return out
}

// Asking for Hold all to be set ("press hold all", "click the hold button", "turn on hold all") holds.
const SET_HOLD = /\b(?:press|click|tap|hit|push|set|turn on|switch on|put on)\s+(?:the\s+|on\s+)?hold(?:\s+all)?\b/
// What is never a pause: lifting the hold (his own "lift hold", "remove the hold", "take the hold off", "hold all off")
// and the Hold all control named as a thing ("the hold all button", "hold all is still on", "with hold all"). His own
// click on Hold all is the gate's (treeRun.ts, commons/index.ts), never read from his words.
const NOT_A_PAUSE = [
  /\b(?:lift|lifts|lifted|lifting|remove|removes|removed|removing|release|releases|released|releasing|clear|clears|cleared|clearing|undo|undoes|undid|unset|end|ends|ended|ending|drop|dropped|turn off|turned off|turning off|switch off|switched off|switching off|take off|took off|taking off|take|took|taking)\s+(?:the\s+|that\s+|this\s+|my\s+|your\s+|his\s+)?holds?(?:\s+all)?(?:\s+off)?\b/g,
  // ("hold off" on its own is his "wait": it stays a hold.)
  /\bholds?(?:\s+all)?\s+(?:is|was|are)\s+(?:off|lifted|removed|released|cleared|gone)\b|\bhold all\s+(?:off|lifted|removed|released|cleared|gone)\b/g,
  /\bunhold\b/g,
  /\b(?:the|a|with|under|during|while)\s+hold all\b/g,
  /\bhold all\s+(?:is|was|stays|stayed|still|remains|remained|button|control|switch|toggle|setting|card|tab)\b/g
]
// The words that hold (a Submit, a tree run): hold, stop, pause, wait, cancel. Not when negated: "don't stop", "no need
// to wait".
const HOLD_WORD = /\b(?:hold|holding|stop|stopping|pause|pausing|paused|wait|cancel)\b/g
const NOT_HOLD = /\b(?:don't|dont|do not|never|not|no need to|needn't|neednt|without|(?:don't|dont|do not) (?:have|need) to)\s+(?:to\s+|you\s+|yet\s+|ever\s+)?$/
function saidUnnegated(re: RegExp, t: string): boolean {
  const g = new RegExp(re.source, 'g')
  for (let m = g.exec(t); m; m = g.exec(t)) if (!NOT_HOLD.test(t.slice(Math.max(0, m.index - 24), m.index))) return true
  return false
}
function holdWordIn(words: string): boolean {
  if (saidUnnegated(SET_HOLD, words)) return true
  // A negated one ("don't press hold") is no pause either.
  let t = words.replace(new RegExp(SET_HOLD.source, 'g'), ' ')
  for (const re of NOT_A_PAUSE) t = t.replace(re, ' ')
  return saidUnnegated(HOLD_WORD, t)
}

// A newer message of his that says to hold it: "don't resume", "keep it paused", "leave them paused", "don't archive";
// for a Submit or a tree run, any instruction of his to hold, stop, pause, wait or cancel ("hold everything", "stop the
// tree", "hold all"): under Hold all, holding is the safe side. Only his own words that instruct count: a quoted part is
// not his, a question asks, and lifting the hold or naming Hold all is not a pause (2026-11-24).
export function saysHold(intent: OwnerIntent, said: Pick<OwnerSaid, 'text'>): boolean {
  for (const c of clausesOf(said.text)) {
    if (c.asks) continue
    if (verbSaid(intent, c.words) === 'no') return true
    if ((intent === 'submit' || intent === 'tree' || intent === 'go') && holdWordIn(c.words)) return true
    if (intent === 'resume' && /\b(?:keep|leave)\s+(?:it|them|this|that|everything|all|the \w+)?\s*(?:still\s+)?paused\b/.test(c.words)) return true
  }
  return false
}

// A message of his, newer than `after`, that says to hold `intent` (saysHold): the one that takes a live run's words back.
// A run that is going carries the words it was started on (their quote and time were found when it started), so what it
// asks again is only this, never whether those words are still among the last day's messages (25 Nov 2026: a tree run
// older than a day would otherwise end for "those words aren't in any message in the last day").
export function heldSince(said: readonly OwnerSaid[], o: { projectId: string | readonly string[]; intent: OwnerIntent; after: number; now: number }): { quote: string; at: number } | null {
  const where = new Set(typeof o.projectId === 'string' ? [o.projectId] : o.projectId)
  const held = said
    .filter((s) => where.has(s.projectId) && s.at > o.after && s.at <= o.now && o.now - s.at <= OWNER_SAID_KEEP_MS && saysHold(o.intent, s))
    .sort((a, b) => b.at - a.at)[0]
  return held ? { quote: clip(ownPartOf(held.text).replace(/\s+/g, ' ').trim() || held.text, 200), at: held.at } : null
}

// What a tool was given as his words: quotes and any pasted owner-message header taken off.
export function cleanOwnerWords(words: unknown): string {
  return String(words ?? '')
    .replace(/\[[^\]]*owner[\s_-]*message[^\]]*\]/gi, ' ')
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’.]+$/g, '')
    .trim()
}

export const OWNER_WORDS_NEEDED = "the owner's own words asking for it"

export type OwnerWordsCheck = { ok: true; said: OwnerSaid; quote: string } | { ok: false; why: string }

const verbOf = (intent: OwnerIntent) => (intent === 'tree' ? 'build the tree of' : intent === 'go' ? 'start' : intent)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/**
 * Are these the owner's own words asking for `intent`, in this project, sent after `since` (the thread's pause)? Only
 * a message in `said` (Evani.App's own record of his messages) counts; the words given are looked for inside it.
 * `projectId` may name several projects (Evani.commons: the calling project's chat and the blocks' home's, 2026-11-24):
 * his words count from any of them, and a newer message of his in any of them saying to hold takes them back.
 */
export function checkOwnerWords(said: readonly OwnerSaid[], o: { projectId: string | readonly string[]; words: unknown; intent: OwnerIntent; since?: number; now: number }): OwnerWordsCheck {
  const verb = verbOf(o.intent)
  const words = cleanOwnerWords(o.words)
  const where = new Set(typeof o.projectId === 'string' ? [o.projectId] : o.projectId)
  const here = where.size > 1 ? "this project's chat or the blocks' home's" : 'this project'
  if (!words) return { ok: false, why: o.intent === 'submit' ? `It needs ${OWNER_WORDS_NEEDED}, quoted exactly from his message in ${here} or his answer on a card. An agent's or your own words never count.` : `The owner paused it, so it needs ${OWNER_WORDS_NEEDED}: pass owner_words with his words quoted exactly from his message in ${here} or his answer on a card. An agent's or your own words never count.` }
  const mine = said
    .filter((s) => where.has(s.projectId) && s.at <= o.now && o.now - s.at <= OWNER_SAID_KEEP_MS)
    .sort((a, b) => b.at - a.at)
  const want = norm(words)
  const byCard = mine.filter((s) => !!s.cardId && s.cardId === words)
  const found = byCard.length
    ? byCard
    : mine.filter((s) => {
        // Only his own part of it: a reply's quoted words are not his (ownPartOf).
        const t = norm(ownPartOf(s.text))
        // A part of his message of at least two words, or the whole of it.
        return !!want && (t === want || (want.split(' ').length >= 2 && want.length >= 6 && t.includes(want)))
      })
  if (!found.length) return { ok: false, why: `Those words ("${clip(words, 80)}") aren't in any message the owner typed in ${here} in the last day. It needs ${OWNER_WORDS_NEEDED}, quoted exactly; an agent's or your own words never count.` }
  const after = o.since === undefined ? found : found.filter((s) => s.at >= o.since!)
  if (!after.length) return { ok: false, why: `The owner wrote that before he paused it, so it doesn't lift his pause. It needs ${OWNER_WORDS_NEEDED}, sent after the pause.` }
  const asking = after.find((s) => asksFor(o.intent, s))
  if (!asking) return { ok: false, why: `The owner's message "${clip(ownPartOf(after[0].text) || after[0].text, 80)}" doesn't ask to ${verb} work. It needs ${OWNER_WORDS_NEEDED}; ask him (ask_user) if you think he wants it.` }
  const held = mine.find((s) => s.at > asking.at && saysHold(o.intent, s))
  if (held) return { ok: false, why: o.intent === 'submit' ? `A newer message of the owner's ("${clip(ownPartOf(held.text), 80)}") says to hold, so his earlier words don't count any more.` : `A newer message of the owner's ("${clip(ownPartOf(held.text), 80)}") says not to ${verb} it, so his pause holds.` }
  return { ok: true, said: asking, quote: clip(ownPartOf(asking.text).replace(/\s+/g, ' ').trim(), 200) }
}

// The lines kept on the thread (its log) and shown on its row.
export const pausedByOrchestratorLine = (reason: string): string => `Paused by the orchestrator: ${clip(String(reason ?? '').replace(/\s+/g, ' ').trim(), 200)}`
export const resumedForOwnerLine = (quote: string): string => `Resumed by the orchestrator at the owner's request: '${clip(quote, 200)}'`
export const archivedForOwnerLine = (quote: string): string => `Archived by the orchestrator at the owner's request: '${clip(quote, 200)}'`
