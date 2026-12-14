// A project's saved orchestrator conversation that can't be found when it moves to another Claude account
// (accounts.ts switchProjectAccount, with the account-move continuation's `preserveModel`). Plain logic, so the
// tests (tests/lostConversation.test.mjs) need no Electron.
//
// A project gets its conversation id when its chat first opens (orchestrator.ts conversationOptions); Claude Code
// writes the conversation's file only once it takes a first message. So an id with no file is one of two things:
// - never started: nothing was ever answered (the owner's first message may still wait to go). Nothing is lost:
//   the move goes ahead and the waiting message starts the conversation on the new account.
// - lost: the orchestrator had answered, but its file is gone (deleted, or never copied to this account). Only the
//   owner's own message starts ONE fresh conversation, seeded with the chat's recent history; anything automatic
//   (balancing, a limit failover, a resume) refuses, so no conversation or task ever starts by itself.

export const LOST_CONVERSATION = 'The saved conversation is unavailable. No new conversation or duplicate task was started.'

export type ConversationState = 'none' | 'saved' | 'never-started' | 'lost'
export type LostMoveAction = 'move' | 'fresh' | 'refuse'

export function conversationState(f: { sessionId?: string; transcript: boolean; replies: number }): ConversationState {
  if (!f.sessionId) return 'none'
  if (f.transcript) return 'saved'
  return f.replies > 0 ? 'lost' : 'never-started'
}

/** What a continuation move does with the project's conversation. `ownerSend`: the move is for the owner's own message. */
export function lostMoveAction(state: ConversationState, ownerSend: boolean): LostMoveAction {
  if (state !== 'lost') return 'move'
  return ownerSend ? 'fresh' : 'refuse'
}

type Turn = { role: 'user' | 'assistant'; text: string }
const MAX_TURNS = 12
const MAX_CHARS = 1500

/**
 * The hidden note that goes with the first message of the fresh conversation: the chat's history up to the
 * orchestrator's last reply (the messages after it still wait and go as themselves), newest `MAX_TURNS`.
 */
export function freshStartNote(turns: readonly Turn[], to: string): string {
  let last = -1
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'assistant') { last = i; break }
  const kept = turns.slice(0, last + 1).slice(-MAX_TURNS)
  const clip = (t: string) => (t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}…` : t)
  return [
    `[Evani.App: this project's saved orchestrator conversation could not be found, so this is a new conversation on ${to}. The owner's earlier messages are still in the chat.]`,
    kept.length ? 'Where the previous conversation left off (oldest first):' : 'There is no earlier history to carry over.',
    ...kept.map((m) => `${m.role === 'user' ? 'User' : 'You (orchestrator)'}: ${clip(m.text)}`),
    'Read the project folder for its current state before acting. Do not repeat finished work or start duplicate workers.'
  ].join('\n')
}
