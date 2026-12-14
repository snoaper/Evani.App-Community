// When may a message to a project's Claude orchestrator go, and what does the
// chat show meanwhile? One rule for the send gate (main/claudeDispatchCore.ts via
// accountAuto.ts) and the composer (ChatPanel.tsx), so the header pill and the
// composer's Send never disagree with what actually happens to a message.
//
//   send   the orchestrator takes a new turn when it is idle: not mid-reply,
//          starting, compacting or moving account. Its threads don't matter: it
//          always took your messages while they ran, and a job you paused on its
//          own runs nothing.
//   card   a question or permission of its own that waits on you holds only
//          Evani.App's own messages (reports, notices). Your own message is never
//          held by an open card (OWN-11: pauses, restarts and open cards may hold
//          automatic messages, never yours): it goes now; while the orchestrator's
//          turn waits on that card it goes in as a steer, taken at its next step.
//          A typed answer on the card itself still answers the card.
//   move   moving the conversation to another account also waits for its threads
//          (and paused jobs) to end: they belong to the session being moved.
//
// Anything that holds a message other than the orchestrator's own reply (which the
// composer already shows) says why in plain words, so a message never waits unseen.
//
// Pure (tests/chatSendGate.test.mjs).

export interface ChatSendInput {
  busy?: boolean // mid-reply
  starting?: boolean
  stopped?: boolean // the owner stopped the retries of an engine that didn't answer (REPO-46)
  compacting?: boolean
  switching?: boolean // moving account, or Burn mode is running it
  usagePausing?: boolean // the usage pause is stopping its work
  askOpen?: boolean // its own question or permission waits on you
  owner?: boolean // the owner's own message (typed, spoken, from his phone, a card he answered): ownerSend()
}

export interface ChatSendWait {
  // Plain words for the chat, or undefined when the composer already shows it (its own reply).
  why?: string
  // Held only because it is Evani.App's own message and a card is open: the owner's own messages behind it still go.
  autoOnly?: true
}

export const WAIT_STARTING = 'Your message waits: the orchestrator isn’t ready yet (it is starting, or its sign-in needs checking). It goes as soon as it is ready.'
// After the owner's Stop on the retries (REPO-46): nothing restarts by itself; his own new message, or Try again, does.
export const WAIT_STOPPED = 'Your message waits: you stopped the retries because the chat didn’t answer. It goes when you press Try again or send a message.'
export const WAIT_COMPACTING = 'Your message waits a moment: the conversation is being compacted. It goes as soon as that is done.'
export const WAIT_SWITCHING = 'Your message waits a moment: this chat is moving to another Claude account. It goes as soon as the move is done.'
export const WAIT_USAGE = 'Your message waits: the work is being paused for the usage limit. It goes once the pause has settled.'
// Only ever about Evani.App's own messages: the owner's are never held by a card (OWN-11).
export const WAIT_ASK = 'Evani.App’s own updates for the orchestrator wait while its question or permission above is open. Your own messages still go straight away.'
export const WAIT_MOVE = 'Your message waits: this chat needs to move to another Claude account with room, and that waits for its threads to finish (or for paused jobs to be resumed or stopped). It goes by itself then.'

// An open card that holds the orchestrator's messages (askOpen): its own question, permission or blocked step.
// The same rule for both send gates (accountAuto.ts, orchestratorOutbox.ts) and New conversation's check (autoTidy.ts).
export const HOLDING_SOURCES: readonly string[] = ['permission', 'blocked', 'ask', 'question']
export const holdsOrchestrator = (r: { agentId: string; fyi?: boolean; source?: string }): boolean =>
  r.agentId === 'orchestrator' && !r.fyi && HOLDING_SOURCES.includes(r.source || 'ask')

// Does the orchestrator's open card hold this message (askOpen for chatSendWait)? Not one marked pastQuestions: New
// conversation with handoff's carry-over (autoTidy.ts), and a helper's ask_orchestrator request (askOrchestrator.ts; owner's
// report 2026-11-20: req-b1da9edf waited 3 hours behind the orchestrator's own open question while its helper finished).
export const cardHolds = (options: { pastQuestions?: unknown } | undefined, asks: readonly { agentId: string; fyi?: boolean; source?: string }[]): boolean =>
  options?.pastQuestions !== true && asks.some(holdsOrchestrator)

// Is this the owner's own message? Typed or spoken in the chat, from his phone, Send now, or his answer on a card
// (SendOptions.byYou / owner, set only where he acted: chat.ts, queue.ts). Never an agent's or Evani.App's own.
export const ownerSend = (o: { byYou?: unknown; owner?: unknown } | undefined): boolean => !!o && (o.byYou === true || !!o.owner)

// null: it may go now. `steer` on the answer for `steerNow`: see chatSendSteers.
export function chatSendWait(i: ChatSendInput): ChatSendWait | null {
  // The owner's message while the orchestrator's turn waits on his card: it goes in now, as a steer (chatSendSteers).
  // Evani.App's own message mid-turn with a card open: held by the card too, so the owner's behind it still go (autoOnly).
  if (i.busy && !(i.owner && i.askOpen)) return i.askOpen ? { autoOnly: true } : {} // the composer shows the reply; the message goes at its end
  if (i.stopped) return { why: WAIT_STOPPED }
  if (i.starting) return { why: WAIT_STARTING }
  if (i.compacting) return { why: WAIT_COMPACTING }
  if (i.switching) return { why: WAIT_SWITCHING }
  if (i.usagePausing) return { why: WAIT_USAGE }
  if (i.askOpen && !i.owner) return { why: WAIT_ASK, autoOnly: true }
  return null
}

// It may go now and the orchestrator is mid-turn (waiting on the owner's card): it goes in as a steer, which Claude Code
// hands over at its next step (chat.ts sendMessage, priority "next"), with no new turn and no account placement.
export const chatSendSteers = (i: ChatSendInput): boolean => !!i.busy && !!i.owner && !!i.askOpen && !chatSendWait(i)

export interface RunLike {
  endedAt?: number
  paused?: boolean
}

// Threads really running now (a job paused on its own waits for Resume and runs nothing).
export const runsWorking = (runs: readonly RunLike[] | undefined): boolean => !!runs?.some((r) => !r.endedAt && !r.paused)

// The composer's round pink button is only ever Send (Steer while the agent works): it never turns into Stop and
// never stops work (owner, 18 Nov 2026; Stop and Pause are in the Threads tab and the project's right-click menu).
// When it can't be used it is greyed out and disabled, and says why; it comes back by itself. `busy`: the
// orchestrator is mid-reply (the header pill's "Working"); `working`: a thread runs.
export const PINK_WHY_BUSY = 'Busy: you can send again when it’s ready (or type a message to steer it)'
export const PINK_WHY_EMPTY = 'Type a message to send'
export const PINK_WHY_SENDING = 'Sending: ready again in a moment'
export function pinkSendWhy(o: { hasDraft: boolean; busy: boolean; working: boolean; sending?: boolean }): string | undefined {
  if (o.sending) return PINK_WHY_SENDING
  if (o.hasDraft) return undefined
  return o.busy || o.working ? PINK_WHY_BUSY : PINK_WHY_EMPTY
}

// The blue twin: while the agent works it shows only with something to send (never a button that does nothing).
export const blueSendShows = (o: { hasDraft: boolean; busy: boolean; working: boolean }): boolean => o.hasDraft || !(o.busy || o.working)
