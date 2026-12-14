// A decision card's one answer (the ask_user card's radios and its own-answer box, on the PC and the phone): a picked
// choice OR your own words, never both. The owner, 2026-11-22: "If I start writing my own answer, then it is my own
// answer that should go forward only." His confirmed defaults: typing (or dictating) clears the picked choice at once;
// picking a choice afterwards makes it the answer and clears the words; the send button says "Send my answer" while
// the words are the answer. Nothing is picked for you (ASK-03), and emptying the box never brings a choice back.
// AskUser.tsx and PhoneCards.tsx keep their state through these functions; tests/cardAnswer.test.mjs checks them.

export interface CardAnswerState {
  choice: number | null // the picked option's place, or null
  text: string // the own-answer box, as typed
}

// The send button's words while your own words are the answer.
export const SEND_MY_ANSWER = 'Send my answer'

const words = (text: string | undefined): string => (typeof text === 'string' ? text.trim() : '')

// A card opening (or coming back on screen) with what was kept for it: words win over a kept choice, so the two are
// never both live; nothing is picked unless it was picked before.
export function startAnswer(kept: { choice?: number | null; text?: string }): CardAnswerState {
  const text = typeof kept.text === 'string' ? kept.text : ''
  const choice = typeof kept.choice === 'number' && !words(text) ? kept.choice : null
  return { choice, text }
}

// Typing or dictating in the box: words make them the answer and clear the choice at once. Emptying the box leaves
// nothing picked (it never reselects the choice the words replaced).
export function typeAnswer(state: CardAnswerState, text: string): CardAnswerState {
  return { choice: words(text) ? null : state.choice, text }
}

// Picking a choice: it is now the answer, and any words in the box go.
export function pickAnswer(_state: CardAnswerState, choice: number): CardAnswerState {
  return { choice, text: '' }
}

// What goes to Evani.App: your words alone, or the choice alone (the same shape as before for a choice), or nothing
// yet. `optionCount` drops a stale choice that is no longer on the card.
export function answerPayload(state: CardAnswerState, optionCount: number): { text: string } | { option: number } | null {
  const own = words(state.text)
  if (own) return { text: own }
  if (state.choice !== null && Number.isInteger(state.choice) && state.choice >= 0 && state.choice < optionCount) return { option: state.choice }
  return null
}
