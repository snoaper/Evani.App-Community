// The one rule for whether a message goes to the Vibe prompt engineer first (owner's rule, 2026-10-24:
// "make the prompt engineer the first go-to; it can't be skipped when it's on").
//
//   On + typed (or spoken) by the owner  ->  'engineer': a brief card first, always. Idle, a steer while
//                                             the orchestrator works, a queued message, words with
//                                             pictures, pictures alone, a short reply, "continue",
//                                             a question: no guess from the words, no model call decides.
//   Off, or not the owner's own words     ->  'direct': straight on, exactly as before.
//
// The only exception is a slash command (/compact, /clear…): it is an instruction to the chat itself,
// not a message, and a brief around it would break it. It is recognised by its first character, not guessed.
// AI-to-AI messages (worker reports, "[From Evani.App]" notes, agent messages), away-mode answers, card
// answers and the Threads tab's check-ins never reach the gate: they go to the queue directly.
//
// While the engineer runs, nothing reaches the orchestrator. A failed or slow call is tried again, up to
// ENGINEER_ATTEMPTS times, each allowed ENGINEER_ATTEMPT_MS; then the card shows the error with Try again,
// and the message is never sent on its own (owner's answer: "wait and retry until it works, 3 times").
//
// Pure: tests/promptEngineerGate.test.mjs checks it without Electron or Claude.

export type EngineerRoute = 'engineer' | 'direct'

export interface EngineerGateInput {
  enabled: boolean // the project's ✨ toggle, else Settings
  ownerTyped: boolean // the owner's own words: the message box, the phone, voice
  text: string
  images: number
  force?: boolean // a card even when it's off (a caller that explicitly asks for one)
  // The message box's two send buttons (src/shared/twoSendButtons.ts): the button pressed decides for this one
  // message, whatever the ✨ switch says. Unset: the switch decides, as always.
  via?: 'engineer' | 'straight'
}

const SLASH_COMMAND = /^\/[a-z]/i

export function engineerGate(input: EngineerGateInput): EngineerRoute {
  const text = input.text.trim()
  if (!text && input.images <= 0) return 'direct' // nothing to send
  if (SLASH_COMMAND.test(text)) return 'direct'
  if (input.via === 'straight') return 'direct'
  if (input.via === 'engineer') return 'engineer'
  if (input.force) return 'engineer'
  return input.enabled && input.ownerTyped ? 'engineer' : 'direct'
}

// A card's engineer calls: the first plus two "Ask again" (the main process's cards, and the window's pending card: pendingEngineerCard.ts).
export const ENGINEER_MAX_ROUNDS = 3

// How many times one round is tried before the card shows an error, and how long each try may take.
export const ENGINEER_ATTEMPTS = 3
export const ENGINEER_ATTEMPT_MS = 120_000
// A short wait between tries (a busy account or a blip often clears in a moment).
export const ENGINEER_RETRY_DELAY_MS = 2_000

// The card's error after the last try: plain, and clear that nothing was sent.
export function engineerFailure(attempts: number, why: string): string {
  // Older wordings offer "send your original wording": not after a failure any more.
  const reason = why.replace(/\s*Try again, or send your original wording\.?/gi, '').trim().replace(/\s+/g, ' ').slice(0, 240)
  const tries = attempts === 1 ? 'once' : `${attempts} times`
  return `Tried ${tries} without success, so your message has not been sent. Press Try again to have another go.${reason ? ` Last problem: ${reason}` : ''}`
}

// Whether one more try is worth making now. Not when it was stopped (cancelled, replaced) or while
// Evani.App is paused: the pause refuses every try, so the card says so at once and waits for Try again.
export function shouldRetryEngineer(attempt: number, opts: { stopped: boolean; paused: boolean }): boolean {
  return !opts.stopped && !opts.paused && attempt < ENGINEER_ATTEMPTS
}
