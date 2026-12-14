// "New conversation with handoff" (the chat header's menu): the orchestrator
// writes a handoff note, then Evani.App starts a fresh conversation for the
// project seeded with it. The old conversation stays in the Transcript list.
//
//   1. Checks: the orchestrator is running, started and idle, no workers are
//      running (switching would stop them), work isn't paused, nothing else holds
//      its messages, and no question of its own waits on you. An open question
//      holds every message to the orchestrator (shared/chatSendGate.ts), the note
//      request too, so it is caught here, first, with the question named; the
//      dialog offers Answer it now or Carry it over (shared/handoffReasons.ts).
//   2. The note: HANDOFF_NOTE_REQUEST is sent like a message; the reply that
//      ends that turn is the note. Not a note (too short, wrong shape, the turn
//      failed, was stopped or ran out of time): nothing changes, and the
//      dialog says which of those it was.
//   3. The switch: a new session id is saved for the project and its
//      orchestrator starts again on it (an empty conversation).
//   4. The seed: the note is the new conversation's first message.
//
// Carry over: the note request goes past the open question (the question is
// listed in it), the cards close only once the note is in, and the seed lists
// the questions, so the new orchestrator asks them again. A question whose call
// is still waiting is closed first (the call is told to end its turn) and put
// back if the handoff fails; a failed handoff leaves the conversation as it was.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// against a stand-in SDK (tests/autoTidy.test.mjs, tests/handoffReasons.test.mjs).
// autoTidy.ts wires it up.

import { HANDOFF_NOTE_REQUEST, handoffSeed, handoffShown } from '../shared/autoTidy'
import { looksLikeHandoffNote } from '../shared/handoffNote'
import { carryOverRequest, carryOverSeed, handoffFailureText, type HandoffBlock, type HandoffFailure, type HandoffQuestion } from '../shared/handoffReasons'
import { redactSecrets } from './secretRedact'

// How a note request's turn went (askNote). A bare string or null is the reply alone (older stand-ins).
export interface NoteReply {
  text: string | null
  outcome?: 'ok' | 'error' | 'stopped' | 'timeout'
  // It never reached the orchestrator: what held it (the send gate's words), and it was taken back.
  held?: string
}

export interface FreshDeps {
  status(): { connected: boolean; busy: boolean; compacting?: boolean; starting?: boolean }
  workersRunning(): number
  paused(): string | null
  // Something other than its own reply or question holds messages to it now (moving account, the usage pause): the gate's words.
  heldBy?(): string | null
  // Its own questions and permissions that wait on you (they hold its messages).
  openQuestions?(): HandoffQuestion[]
  // Close these cards as carried over (a call still waiting is told to end its turn); returns what to put back on failure.
  closeQuestions?(ids: string[]): unknown[]
  restoreQuestions?(closed: unknown[]): void
  // The end of the turn now running (a waiting call just told to end it), or 'timeout'.
  turnEnd?(timeoutMs: number): Promise<'ok' | 'error' | 'stopped' | 'timeout'>
  sessionId(): string | undefined
  // Send the request like a message; resolves with the reply that ended the turn. pastQuestions: it goes even
  // though a question of the orchestrator's is open (carry over).
  askNote(request: string, o?: { pastQuestions?: boolean }): Promise<string | null | NoteReply>
  newSessionId(): string
  // Save the new session id for the project and start its orchestrator on it.
  switchTo(sessionId: string): Promise<void | string> // Codex allocates the id itself.
  // The new conversation's first message (`shown` is what the chat shows).
  seed(text: string, shown: string): void
}

// The check's view of the chat: a compaction (Compact, or an auto-tidy still
// running) counts as compacting, so the refusal below can trigger.
export function freshStatus(chat: { connected: boolean; starting: boolean; busy: boolean; compacting?: boolean }, tidying: boolean): { connected: boolean; busy: boolean; compacting: boolean; starting: boolean } {
  return { connected: chat.connected && !chat.starting, busy: chat.busy, compacting: !!chat.compacting || tidying, starting: !!chat.connected && !!chat.starting }
}

export type FreshFailure = HandoffBlock
export type FreshResult = { ok: true; note: string; from?: string; to: string; carried?: number } | FreshFailure

const fail = (stage: FreshFailure['stage'], code: HandoffFailure, o: Parameters<typeof handoffFailureText>[1] = {}): FreshFailure => ({
  ok: false,
  stage,
  code,
  error: handoffFailureText(code, o),
  ...(o.questions?.length ? { questions: [...o.questions] } : {})
})

// Why a note request's reply isn't a note: one cause each, the catch-all only when nothing is known.
export function noteFailure(reply: string | null | NoteReply): HandoffFailure | null {
  const r: NoteReply = reply !== null && typeof reply === 'object' ? reply : { text: reply }
  if (looksLikeHandoffNote(r.text)) return null
  if (r.held !== undefined) return 'held'
  if (r.outcome === 'timeout') return 'timeout'
  if (r.outcome === 'stopped') return 'stopped'
  if (r.outcome === 'error') return 'turn-error'
  if (r.outcome === 'ok') return String(r.text ?? '').trim() ? 'not-a-note' : 'no-reply'
  return String(r.text ?? '').trim() ? 'not-a-note' : 'unknown'
}

// The checks before anything is sent (the dialog runs them as it opens, too): the first blocker, or null.
export function freshBlocker(d: Pick<FreshDeps, 'status' | 'workersRunning' | 'paused' | 'heldBy' | 'openQuestions'>, o: { carryOver?: boolean } = {}): FreshFailure | null {
  const status = d.status()
  if (status.starting) return fail('check', 'starting')
  if (!status.connected) return fail('check', 'not-running')
  // Before "busy": a question whose call waits keeps the orchestrator's turn running, and that is the real cause.
  const questions = d.openQuestions?.() ?? []
  if (questions.length && (!o.carryOver || questions.some((q) => !q.carriable))) return fail('check', 'question', { questions })
  const waitingOnly = o.carryOver && questions.some((q) => q.waiting)
  if ((status.busy && !waitingOnly) || status.compacting) return fail('check', 'busy')
  const workers = d.workersRunning()
  if (workers > 0) return fail('check', 'workers', { workers })
  const paused = d.paused()
  if (paused) return fail('check', 'paused', { paused })
  const held = d.heldBy?.()
  if (held) return fail('check', 'held', { held })
  return null
}

export const CARRY_TURN_END_MS = 90_000

export async function startFreshConversation(d: FreshDeps, o: { carryOver?: boolean } = {}): Promise<FreshResult> {
  const blocked = freshBlocker(d, o)
  if (blocked) return blocked
  const carried = o.carryOver ? (d.openQuestions?.() ?? []) : []
  // A question whose call still waits keeps the turn running: closed now (the call is told to end its turn), put back on failure.
  const waiting = carried.filter((q) => q.waiting)
  const closedFirst = waiting.length && d.closeQuestions ? d.closeQuestions(waiting.map((q) => q.id)) : []
  const putBack = () => {
    if (closedFirst.length) d.restoreQuestions?.(closedFirst)
  }
  if (waiting.length && d.status().busy) {
    const ended = d.turnEnd ? await d.turnEnd(CARRY_TURN_END_MS) : 'ok'
    if (ended === 'timeout' || d.status().busy) {
      putBack()
      return fail('check', 'busy')
    }
  }

  let reply: string | null | NoteReply
  try {
    reply = await d.askNote(HANDOFF_NOTE_REQUEST + carryOverRequest(carried), carried.length ? { pastQuestions: true } : undefined)
  } catch (e) {
    putBack()
    return fail('note', 'note-error', { error: (e as Error).message })
  }
  const why = noteFailure(reply)
  if (why) {
    putBack()
    return fail('note', why, { held: reply && typeof reply === 'object' ? reply.held : undefined })
  }
  const note = reply && typeof reply === 'object' ? reply.text : reply
  // Key-vault secrets masked: the session has them as environment variables anyway (secretRedact.ts).
  const text = redactSecrets(note!.trim())

  const from = d.sessionId()
  let to = d.newSessionId()
  try {
    const allocated = await d.switchTo(to)
    if (allocated) to = allocated
  } catch (e) {
    putBack()
    return fail('switch', 'switch', { error: (e as Error).message })
  }
  // The new conversation's first message lists the questions carried over; then their cards close.
  d.seed(handoffSeed(text, from, carryOverSeed(carried)), handoffShown(text))
  const rest = carried.filter((q) => !q.waiting)
  if (rest.length) d.closeQuestions?.(rest.map((q) => q.id))
  return { ok: true, note: text, ...(from ? { from } : {}), to, ...(carried.length ? { carried: carried.length } : {}) }
}
