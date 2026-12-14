// The orchestrator's decisions go to the user on a decision card, never as a plain-text question in chat.
// Spending, installing, publishing or anything outward or irreversible gets one card per decision, each
// with an explicit Yes and No, and each option says what it does; the No says what will not happen.
//
//   isApprovalQuestion        the narrow rule for a chat message: a QUESTION put to the user that asks for
//                             permission to do a costly or outward action (see LEAD and ACTION below)
//   isApprovalCard            an ask_user call that is such a decision (Yes/No options, or an approval question)
//   decisionCardProblem       what an orchestrator's ask_user call is missing, in words for the agent (or null)
//   decisionAnswerNote        what the answer means for the action, added to the answer the agent reads
//   choiceRequests            lines that ask the user to choose by typing in chat ("reply 'go'", "yes or not
//                             now", "option A or B"); sortChoices matches them to open and settled cards
//   planApprovalNudge         the guard that watches a finished reply (src/main/approvalGuardCore.ts): a plain-
//                             text approval or a choice with no card sends it back once to raise the card, and a
//                             choice the user already settled is named as settled so it stops asking; work it
//                             says is held for the user's yes, with no card, too (ORCH-33, src/shared/heldForOwner.ts)
//
// Pure: no Electron; its imports are the Evani Bible's card words and the held-work rule. tests/decisionCards.test.mjs loads it directly.

// Marks a question the OpenAI orchestrator's own runtime asks (codexChat.ts), which already carries its choices.
export const NATIVE_QUESTION_META = 'evani/nativeQuestion'

export const APPROVAL_NUDGE_PREFIX = '[From Evani.App] Decision card needed.'
// The held-work part of that reminder (ORCH-33): the held watch reads it to know the orchestrator was already asked once.
export const HELD_NUDGE_LEAD = "Your last message says finished work is held for the user's yes, with no card"
export const isHeldNudge = (text: string | null | undefined): boolean => !!text?.startsWith(APPROVAL_NUDGE_PREFIX) && text.includes(HELD_NUDGE_LEAD)

// The words: the Evani Bible's ASK-02 (src/shared/bible/cards.ts).
import { DECISION_CARD } from './bible/cards'
import { NOT_HELD_REPLY, heldForOwnerLine } from './heldForOwner'
export const DECISION_CARD_NOTE = DECISION_CARD

// ---- Words ----

// Asking permission: "Should I install ...?", "Do you want me to spend ...?", "Is it OK to publish ...?"
const LEAD =
  /\b(?:should I|shall I|may I|can I|could I|do you want me to|would you like me to|want me to|are you (?:ok|okay|happy)(?: for me)? (?:to|with me)|is it (?:ok|okay)(?: for me)? to|do I have your (?:ok|okay|approval|go-ahead|permission)(?: to)?|(?:ok|okay)(?: for me)? to|go ahead and)\b/gi
// Something costly, outward or hard to undo. Deleting is only that when it is the user's own data, projects,
// threads or settings (or says "permanently"); deleting files that are part of the work needs no card.
const ACTION =
  /\b(?:(?:permanently )?(?:delete|remove|erase|wipe|overwrite)(?= [^.?!]{0,40}\b(?:your|the user'?s|the owner'?s) (?:own )?(?:data|projects?|threads?|chats?|settings|accounts?|history|memor(?:y|ies)|keys?|passwords?)\b)|permanently (?:delete|remove|erase)|install|uninstall|download|spend|pay|purchase|buy|subscribe|top[- ]up|publish|deploy|upload|push|send|post|email|charge|(?:run|start|launch) (?:the )?(?:paid|live)|use (?:your |the )?(?:credit|balance|money|budget))\b/i
// "Should I explain how to install it?" is ordinary conversation, not a request to install.
const TALKING = /\b(?:explain|show|describe|tell|walk|summari[sz]e|list|compare|clarify|check|look|read|find out|say)\b/i
// "I need your approval before I spend ...": the same ask as a statement.
const NEEDS_OK = /\b(?:need|needs|require|requires|awaiting|waiting (?:on|for)) your (?:ok|okay|approval|go-ahead|permission|sign-off|say-so)\b/i

const QUOTED = /"[^"\n]{0,300}"|“[^”\n]{0,300}”/g

function lines(text: string): string[] {
  const out: string[] = []
  let fenced = false
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const line = raw
      .trim()
      .replace(/^([-*+]|\d+[.)])\s+/, '')
      .replace(/^#+\s*/, '')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[*_]+/g, '')
      .trim()
    if (line && !line.startsWith('>') && !line.startsWith('|')) out.push(line.replace(QUOTED, '“…”'))
  }
  return out
}

// A sentence that asks the user for permission for a costly or outward action. Narrow on purpose:
// it needs both an asking phrase ("should I", "do you want me to") and, right after it, an action word
// (install, spend, pay, publish...), in a sentence that ends in a question mark (or, as a statement,
// "I need your approval ... spend"). Explaining or showing something is never an approval question.
export function isApprovalQuestion(text: string | undefined): boolean {
  if (!text?.trim()) return false
  for (const line of lines(text)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const s = sentence.trim()
      if (NEEDS_OK.test(s) && ACTION.test(s)) return true
      if (!/\?["”')]*$/.test(s)) continue
      LEAD.lastIndex = 0
      for (let m = LEAD.exec(s); m; m = LEAD.exec(s)) {
        const after = s.slice(m.index + m[0].length)
        const found = ACTION.exec(after)
        if (!found || found.index > 60) continue
        const gap = after.slice(0, found.index)
        if (!TALKING.test(gap) && !gap.includes('?')) return true
      }
    }
  }
  return false
}

// ---- The card an orchestrator sends ----

export interface DecisionInput {
  question?: unknown
  reason?: unknown
  options?: unknown
  option_descriptions?: unknown
}

const words = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(words) : [])

export const isYesOption = (label: string): boolean => /^(?:yes|yep|yeah|ok|okay|approve|go ahead|allow)\b/i.test(words(label))
export const isNoOption = (label: string): boolean => /^(?:no|nope|don'?t|do not|not now|decline|deny|skip|cancel)\b/i.test(words(label))
// What a No has to say: the thing that will not happen.
const SAYS_WHAT_WONT_HAPPEN = /\b(?:not|no|nothing|won'?t|never|without|skip(?:s|ped)?|stays?|stop(?:s)?|only)\b/i

// A decision the user must answer before something costly or outward happens: Yes/No options, or an
// approval question. "Which colour?" with its choices is a card too, but not this kind.
export function isApprovalCard(input: DecisionInput): boolean {
  const options = list(input.options)
  if (options.some(isYesOption) && options.some(isNoOption)) return true
  const question = words(input.question)
  if (isApprovalQuestion(`${question} ${words(input.reason)}`)) return true
  return ACTION.test(question) && !/^(?:which|what|how|where|when|who)\b/i.test(question) && options.length < 3
}

// What an orchestrator's ask_user call is missing, to hand back to it as a tool error; null when it is a good card.
// `conversational` is true when it is not a decision at all (no choices): the caller keeps that in chat.
export function decisionCardProblem(input: DecisionInput): { problem: string | null; conversational: boolean } {
  const options = list(input.options)
  const approval = isApprovalCard(input)
  if (options.length < 2 && !approval) return { problem: null, conversational: true }
  if (options.length < 2) {
    return { problem: 'This is an approval, so it needs a Yes option and a No option (options), each with a plain explanation (option_descriptions).', conversational: false }
  }
  const descriptions = list(input.option_descriptions)
  if (descriptions.length !== options.length || descriptions.some((d) => !d)) {
    return { problem: 'Give every option an option_descriptions entry, in the same order, saying in plain words what happens if the user picks it.', conversational: false }
  }
  if (!approval) return { problem: null, conversational: false }
  const yes = options.findIndex(isYesOption)
  const no = options.findIndex(isNoOption)
  if (yes < 0 || no < 0) {
    return { problem: 'An approval card needs an explicit Yes option and an explicit No option (for example "Yes, install it" and "No, skip it"). Ask again with both.', conversational: false }
  }
  if (!SAYS_WHAT_WONT_HAPPEN.test(descriptions[no]) || descriptions[no].length < 15) {
    return { problem: 'The No option must say what will not happen if the user picks it (for example "Nothing is installed, and the local tests are skipped").', conversational: false }
  }
  return { problem: null, conversational: false }
}

// What the answer means, in the agent's hands: Yes starts only that action, anything else does not.
// Empty unless the card was an approval (it has a Yes and a No).
export function decisionAnswerNote(r: {
  answer?: string
  original: { options?: string[]; optionDescriptions?: string[] }
}): string {
  const options = r.original.options ?? []
  if (!options.some(isYesOption) || !options.some(isNoOption)) return ''
  const answer = words(r.answer)
  const place = options.findIndex((o) => answer === words(o) || answer.startsWith(`${words(o)} (`))
  if (place >= 0 && isYesOption(options[place])) return ' The user approved: start only this action, nothing more.'
  if (place >= 0 && isNoOption(options[place])) {
    const wont = r.original.optionDescriptions?.[place]
    return ` The user said No: do not start this action.${wont ? ` What will not happen: ${wont}` : ''} Carry on with anything that does not need it, and tell the user what was skipped.`
  }
  return ' That was not a clear Yes: do not start this action. Ask again if you still need approval.'
}

// ---- A choice left in chat ----

// "reply 'go'", "say yes", "send me any message, even 'go'": the user is told to answer by typing a word.
// Not when someone else does it ("I'll reply 'done'", "asked the worker to say 'ok'").
// Not when something else says it ("made Anthropic say 'slow down'"), and a quoted reply has letters in it
// ("type '/'" shows how to use the message box, it isn't a reply word).
const REPLY_WITH =
  /(?<!\b(?:I|we|it|they|he|she|I'll|we'll|it'll|will|would|as you)\s)(?<!\b(?:made|make|makes|making|let|lets|have|has|had|hear|heard|saw|see)\s+[\w'.-]+\s)\b(?:reply|reply with|say|type|send(?: me)?|answer|write back|tell me)\b[^.?!\n]{0,40}?(?:["“'‘](?=[^"”'’\n]{0,59}[A-Za-z])[^"”'’\n]{1,60}["”'’]|\b(?:yes|go|ok|okay)\b)/i
// A reply word is only a choice when something waits on it: a question, an ask ("should I", "do you want",
// "pick", "choose", "let me know if"), or what I'll do once it comes ("and I'll begin"). "Just say 'restart'
// when the time suits you" with nothing waiting is an offer, not a decision.
const ASKS =
  /\b(?:should I|shall I|do you want|would you like|want me to|which (?:one|option|would|do you|should)|pick|choose|let me know (?:if|whether|which|when)|your call|up to you|if you(?:'d)? (?:want|like|prefer|agree))\b/i
const WAITS_ON_IT = /\b(?:and|then|so) I(?:'ll| will| can)\b|\bI'll (?:begin|start|go|launch|run|do it)\b/i
// "To try after the restart: type '/' ..." is how to use something, not a choice.
const TRY_TIP = /^(?:to (?:try|test|see|use|open)|try (?:it|this)|tip)\b/i

// The sentence with the reply word asks for it (or follows a question put to the user).
function replyIsAsked(line: string): boolean {
  if (TRY_TIP.test(line)) return false
  const sentences = line.split(/(?<=[.!?…])\s+/)
  return sentences.some((s, i) => {
    if (!REPLY_WITH.test(s)) return false
    if (s.includes('?') || ASKS.test(s) || WAITS_ON_IT.test(s)) return true
    return /\?["”')]*$/.test(sentences[i - 1]?.trim() ?? '')
  })
}
// "asked the worker to reply 'done'": an instruction to someone else.
const SOMEONE_ELSE = /\b(?:worker|thread|agent|helper|orchestrator|reviewer)s?\b[^.?!\n]{0,30}\bto\s+["“'‘]?(?:reply|say|type|send|answer|write)\b/i
// "ask that project's orchestrator to ...", "tell the worker ...", "send it to another project": a tip about
// what the user can say to someone else, not a choice put to the user ("tell me", "ask me" stay choices).
const TIP_FOR_OTHERS =
  /\b(?:ask|asks|tell|tells|instruct)\s+(?!me\b|us\b)(?:that|the|this|your|another|each|an?|its|their|[a-z]+'s)?\s*[^.?!\n]{0,40}?\b(?:orchestrators?|projects?|workers?|threads?|agents?|helpers?|reviewers?|team|colleague|person|someone|them|him|her)\b|\bsend\b[^.?!\n]{0,60}\bto\s+(?!me\b|us\b)(?:that|the|this|your|another|each|an?|its|their)\b/i
// "yes or not now", "yes or no", "go or stop", "yes/no".
const YES_OR_NO = /\b(?:yes|go)\s*(?:or|\/)\s*(?:no|not now|not yet|stop|wait|later|skip)\b/i
// "option A or B", "A or B?", "pick 1 or 2".
const LETTER_CHOICE = /\boption\s+[A-D1-4]\s*(?:or|\/)\s*(?:option\s+)?[A-D1-4]\b|\b[A-D]\s+or\s+[A-D]\s*[?.]|\b(?:[Pp]ick|[Cc]hoose)\s+(?:[Oo]ption\s+)?[A-D1-4]\s+or\s+[A-D1-4]\b/

// The reply's lines, as lines() makes them, but with quoted words kept (a quoted "go" is the point here).
function plainLines(text: string): string[] {
  const out: string[] = []
  let fenced = false
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const line = raw.trim().replace(/^([-*+]|\d+[.)])\s+/, '').replace(/^#+\s*/, '').replace(/`([^`]*)`/g, '$1').replace(/[*_]+/g, '').trim()
    if (line && !line.startsWith('>') && !line.startsWith('|')) out.push(line)
  }
  return out
}

// The lines of a reply that ask the user to choose by typing in chat ([] when none). Narrow: a reply
// word they are told to send for something that waits on it, "yes or not now", or "option A or B".
// A question with no choice is conversation, and a statement or status line ("not yet proven", "goes
// live after the restart", "just say 'restart' when the time suits you") is never a choice.
export function choiceRequests(text: string | undefined): string[] {
  if (!text?.trim()) return []
  return plainLines(text).filter((line) => (REPLY_WITH.test(line) && !SOMEONE_ELSE.test(line) && !TIP_FOR_OTHERS.test(line) && replyIsAsked(line)) || YES_OR_NO.test(line) || LETTER_CHOICE.test(line))
}

// A card or thread a choice line may already be about. `open`: a card waits on the user for it;
// `settled`: they answered, dismissed or archived it (`why` says how, in plain words).
export interface DecisionRecord {
  text: string // its question, reason, options and thread title
  state: 'open' | 'settled'
  why?: string
}

// Words every orchestrator reply and card shares; they say nothing about which decision a line is about.
const STOP = new Set(
  ('about after again also answer before card choose could decision does each even from have here just like list message more need needed next none only open option options pick please reply said send should still than that their them then there these they this those type want what when where which will with would your yours ' +
    'update updated updates wait waiting orchestrator orchestrators project projects start started starts today tonight now once proper properly automatically ask asks asked tell tells thread threads worker workers agent agents').split(' ')
)
// The words of a text in order; null where a generic or short word stood (so only really adjacent words pair up).
function wordSeq(text: string): (string | null)[] {
  const out: (string | null)[] = []
  for (const raw of text.toLowerCase().match(/[a-z][a-z'-]{2,}/g) ?? []) {
    const w = raw.replace(/'s$/, '').replace(/(?<=[a-z]{3})s$/, '')
    out.push(w.length >= 4 && !STOP.has(w) && !STOP.has(raw) ? w : null)
  }
  return out
}
function contentWords(text: string): Set<string> {
  return new Set(wordSeq(text).filter((w): w is string => !!w))
}
function pairs(text: string): Set<string> {
  const seq = wordSeq(text)
  const out = new Set<string>()
  for (let i = 1; i < seq.length; i++) if (seq[i - 1] && seq[i]) out.add([seq[i - 1], seq[i]].sort().join(' '))
  return out
}
// Is this choice line really about that card or thread? Three shared specific words, or two that sit
// side by side in the line or the card (a key phrase). Generic words (update, wait, cards, orchestrator...) never count.
export function coversChoice(line: string, record: Pick<DecisionRecord, 'text'>): boolean {
  const mine = contentWords(line)
  let shared = 0
  for (const w of contentWords(record.text)) if (mine.has(w)) shared++
  if (shared >= 3) return true
  if (shared < 2) return false
  const theirs = contentWords(record.text)
  const both = (p: string) => p.split(' ').every((w) => mine.has(w) && theirs.has(w))
  for (const p of pairs(line)) if (both(p)) return true
  for (const p of pairs(record.text)) if (both(p)) return true
  return false
}

// Each choice line sorted: already on an open card, already settled by the user, or with no card at all.
export function sortChoices(lines: readonly string[], records: readonly DecisionRecord[]): { uncovered: string[]; settled: { line: string; why: string }[] } {
  const uncovered: string[] = []
  const settled: { line: string; why: string }[] = []
  for (const line of lines) {
    if (records.some((r) => r.state === 'open' && coversChoice(line, r))) continue
    const done = records.find((r) => r.state === 'settled' && coversChoice(line, r))
    if (done) settled.push({ line, why: done.why || 'the user already settled it' })
    else uncovered.push(line)
  }
  return { uncovered, settled }
}

const quote = (line: string) => `"${line.length > 160 ? `${line.slice(0, 159)}…` : line}"`

// ---- Watching a finished reply ----

// The message that sends the orchestrator back to do it properly, or null when the reply is fine.
// `askedSince`: it already raised a decision card since the user's last message. `nudged`: it was already
// reminded once since then (never a loop). `cards`: the project's cards (and archived threads) to match
// "reply 'go'" / "option A or B" lines against; without it, a card raised since the last message covers them.
export function planApprovalNudge(input: { replyText: string | undefined; askedSince: boolean; nudged: boolean; cards?: readonly DecisionRecord[]; heldOpen?: boolean }): string | null {
  if (input.nudged) return null
  const approval = !input.askedSince && isApprovalQuestion(input.replyText)
  // ORCH-33: finished work held for the owner's yes, said in chat with no card (Shred project, 12 Nov 2026).
  const heldLine = !approval && !input.askedSince && !input.heldOpen ? heldForOwnerLine(input.replyText) : null
  // ASK-23: a hold a card already stands for (open, or answered lately) needs no new card.
  const held = heldLine && !input.cards?.some((r) => coversChoice(heldLine, r)) ? heldLine : null
  const lines = choiceRequests(input.replyText)
  const { uncovered, settled } = input.cards ? sortChoices(lines, input.cards) : { uncovered: input.askedSince ? [] : lines, settled: [] }
  if (!approval && !held && !uncovered.length && !settled.length) return null
  const parts = [APPROVAL_NUDGE_PREFIX]
  if (held && !uncovered.length) {
    parts.push(
      `${HELD_NUDGE_LEAD}: ${quote(held)}. ` +
        'Held work always gets a card (ORCH-33): send it now with ask_user (what goes ahead if they say yes, and that nothing changes if they say not yet). ' +
        'If you don’t, Evani.App raises its own held card after your next turn. ' +
        `If nothing actually waits for their yes (it was only a status line, or it describes an approval step that already exists, like the website's approval queue), reply only "${NOT_HELD_REPLY}" and Evani.App raises nothing.`
    )
  } else if (approval || uncovered.length) {
    parts.push(
      approval ? 'Your last message asked the user for approval in plain text.' : 'Your last message asked the user to choose in chat, with no card to answer.',
      ...(uncovered.length ? [`Waiting in chat only: ${uncovered.map(quote).join('; ')}.`] : []),
      DECISION_CARD_NOTE,
      'Send the card now for each decision in that message that is still open.'
    )
  }
  if (settled.length) {
    parts.push(
      `These look already settled, so do not list them as waiting or ask them again: ${settled.map((s) => `${quote(s.line)} (${s.why})`).join('; ')}. ` +
        'If one is really a new decision, send a card for it instead.'
    )
  }
  parts.push('If it was only conversation, say nothing more.')
  return parts.join(' ')
}
