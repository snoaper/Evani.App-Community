// Why "Start a new conversation?" (New conversation with handoff) couldn't go
// ahead, in plain words, one cause each (src/main/freshConversationCore.ts).
// The dialog shows the text in place of its red line; the catch-all
// NOTE_UNUSABLE is only for when nothing more specific is known.
//
// The commonest cause (owner's report, 11 Nov 2026): the orchestrator's own
// question was still waiting for him. Every message to the orchestrator waits
// for that answer (shared/chatSendGate.ts WAIT_ASK), the note request too, so it
// never arrived and the wait ran out. Now that is caught before anything is
// sent: the dialog names the question and offers Answer it now or Carry it over
// (the new conversation starts and its first message lists the question, so the
// new orchestrator asks it again).
//
// Type-only imports: tests load it directly (tests/handoffReasons.test.mjs).

import type { AppState, ChatState } from './types'

export type HandoffFailure =
  | 'not-running'
  | 'starting'
  | 'busy'
  | 'workers'
  | 'paused'
  | 'question'
  | 'held'
  | 'timeout'
  | 'stopped'
  | 'turn-error'
  | 'no-reply'
  | 'not-a-note'
  | 'note-error'
  | 'switch'
  | 'unknown'

// An open question or permission of the orchestrator's that holds its messages.
export interface HandoffQuestion {
  id: string
  question: string // its plain words, as the card shows them
  // It can be carried over to the new conversation (an ask_user question). A permission
  // prompt or a blocked step can't: the orchestrator is stopped mid-step until you answer.
  carriable: boolean
  // Its call is still waiting (the orchestrator's turn is paused on it).
  waiting?: boolean
}

// Why it didn't go ahead (main's startFreshConversation, the dialog's check), and the call's whole answer.
export interface HandoffBlock {
  ok: false
  stage: 'check' | 'note' | 'switch'
  code: HandoffFailure
  error: string
  questions?: HandoffQuestion[]
}
export type FreshHandoffResult = { ok: true; chat: ChatState; state: AppState } | HandoffBlock

export const NOTE_UNUSABLE = 'The orchestrator didn’t write a usable handoff note, so the conversation was left as it was.'
export const NOTE_WAIT_MINUTES = 4

const quote = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim()
  return `“${t.length > 120 ? `${t.slice(0, 119).trimEnd()}…` : t}”`
}

// The dialog's words for open questions. Carriable ones offer both buttons; a permission only "Answer it now".
export function questionBlockText(questions: readonly HandoffQuestion[]): string {
  if (!questions.length) return ''
  const one = questions.length === 1
  const what = one ? `its question ${quote(questions[0].question)}` : `${questions.length} of its questions (the first: ${quote(questions[0].question)})`
  const head = `The orchestrator is still waiting for your answer to ${what}. Messages to it wait until you answer, so it can’t write the handoff note yet.`
  if (questions.every((q) => q.carriable))
    return `${head} Answer ${one ? 'it' : 'them'} now, or carry ${one ? 'it' : 'them'} over: the new conversation starts and lists ${one ? 'the question' : 'the questions'}, so ${one ? 'it is' : 'they are'} asked again there.`
  return `${head} ${one ? 'It is a permission the orchestrator is stopped on, so it' : 'One is a permission the orchestrator is stopped on, so they'} can’t be carried over: answer ${one ? 'it' : 'them'} first, then try again.`
}

// What a message held by the send gate is waiting for (its WAIT_* words, shared/chatSendGate.ts), in the dialog's words.
export function heldText(why: string | undefined): string {
  const w = String(why ?? '')
  const reason = /isn’t ready yet|isn't ready yet/.test(w)
    ? 'the orchestrator isn’t ready yet (it is starting, or its sign-in needs checking)'
    : /being compacted/.test(w)
      ? 'the conversation is being compacted'
      : /moving to another Claude account|move to another Claude account/.test(w)
        ? 'the chat is moving to another Claude account'
        : /usage limit/.test(w)
          ? 'work is being paused for the usage limit'
          : /open question or permission|question or permission above is open/.test(w)
            ? 'the orchestrator is waiting for your answer to its question'
            : w.replace(/^Your message waits[^:]*:\s*/i, '').replace(/[.\s]+$/, '')
  return `The request for the handoff note couldn’t reach the orchestrator${reason ? `: ${reason}` : ''}. Nothing was changed; try again once that’s done.`
}

export function handoffFailureText(code: HandoffFailure, o: { workers?: number; paused?: string; held?: string; error?: string; questions?: readonly HandoffQuestion[] } = {}): string {
  const n = o.workers ?? 1
  switch (code) {
    case 'not-running':
      return 'The orchestrator isn’t running. Start it, then try again.'
    case 'starting':
      return 'The orchestrator is still starting. Try again in a moment.'
    case 'busy':
      return 'The agent is working; try again once this turn has finished.'
    case 'workers':
      return `${n === 1 ? 'An agent is' : `${n} agents are`} still working; starting a new conversation now would stop ${n === 1 ? 'it' : 'them'}. Try again once ${n === 1 ? 'it has' : 'they have'} finished.`
    case 'paused':
      return `Work is paused (${o.paused ?? 'paused'}).`
    case 'question':
      return questionBlockText(o.questions ?? [])
    case 'held':
      return heldText(o.held)
    case 'timeout':
      return `The orchestrator didn’t finish the handoff note within ${NOTE_WAIT_MINUTES} minutes, so it was stopped and the conversation was left as it was. Try again in a moment.`
    case 'stopped':
      return 'The handoff note was stopped before it was finished, so the conversation was left as it was.'
    case 'turn-error':
      return 'The orchestrator ran into a problem while writing the handoff note, so the conversation was left as it was. Try again in a moment.'
    case 'no-reply':
      return 'The orchestrator finished without writing anything, so there was no handoff note. The conversation was left as it was; try again.'
    case 'not-a-note':
      return 'The orchestrator replied, but not with a handoff note (it needs the goal, the open work and the plan), so the conversation was left as it was. Try again.'
    case 'note-error':
      return `Couldn’t get the handoff note${o.error ? `: ${o.error}` : ''}.`
    case 'switch':
      return `Couldn’t start the new conversation${o.error ? `: ${o.error}` : ''}.`
    default:
      return NOTE_UNUSABLE
  }
}

// ---- Carrying questions over ----

// The card's closing line, and what a call still waiting on it is told.
export const CARRIED_WHY = 'Carried over to the new conversation.'
export const CARRIED_WAIT_TEXT =
  'Not answered: the owner is starting a new conversation, and this question is carried over to it. ' +
  "Don't act on it and don't ask it again here; end your turn now with a one-line reply."

// Added to the note request: the questions it must list.
export function carryOverRequest(questions: readonly HandoffQuestion[]): string {
  if (!questions.length) return ''
  return (
    '\n\nThese questions to the user are still open and carry over to the new conversation; list each one, word for word, under pending decisions in "Still to do":\n' +
    questions.map((q) => `- ${q.question.replace(/\s+/g, ' ').trim()}`).join('\n')
  )
}

// Added to the new conversation's first message, so the questions are never lost even if the note left one out.
export function carryOverSeed(questions: readonly HandoffQuestion[]): string {
  if (!questions.length) return ''
  return (
    '\n\nCarried over: these questions to the user were still open when the conversation was switched, and their cards were closed. ' +
    'Ask each one again (ask_user), or keep it listed as a pending decision if it is no longer needed now:\n' +
    questions.map((q) => `- ${q.question.replace(/\s+/g, ' ').trim()}`).join('\n')
  )
}
