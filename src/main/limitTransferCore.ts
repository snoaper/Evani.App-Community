// A helper leaving an account at its usage limit, in one place (the owner, 2026-11-02: "we should not just stop we
// should transfer"). At a limit Evani.App refuses the helper's next step, the turn ends, and the same saved conversation
// goes on on another account of the owner's Claude bundle: no report, no end, no second helper.
//
// A turn that ends for a limit is never the helper's end, so its last words are never its report:
//   move   the conversation is at rest and an account has room: it carries on there, in this same run
//   wait   it can't move yet (no room, an open step, a question, the app pausing): a usage wait on its thread, and
//          workerEndCore.ts carries the same conversation on when an account has room, plan or no plan
//   end    not a limit's doing (a real end), or it was stopped, paused or archived meanwhile
//
// Before this (2026-11-02) a step's refusal left that step "running" in the tool gate, whose only other way to hear of
// the turn's end is the Stop this file's caller holds back, so the move never ran: the helper's goodbye went out as its
// final report, and it came back only by the pick-up for unfinished plans, which a helper refused at its first step
// hasn't got. See tests/limitTransfer.test.mjs.
//
// Pure: no Electron. workerAccount.ts and threadDirect.ts use it.

export type TransferStep =
  | { do: 'end' }
  | { do: 'wait'; hold?: string }
  | { do: 'move'; account: string }

export interface TurnFacts {
  placed: boolean // a Claude helper placed in the bundle (not another provider's)
  limited: boolean // really refused for a limit (a 429)
  migrate: boolean // Evani.App refused a step because the account is at its move line
  safe: boolean // every step of the turn has its result and no background work is open (ClaudeCheckpoint.safe)
  account: string // where it is now
}

export interface TransferDeps {
  stopped(): boolean // you stopped it
  gone(): boolean // archived, paused by you, stopped or replaced by an edit: it no longer carries on by itself
  appPausing(): boolean // a pause or an update holds all work: it carries on after that
  clearSteps(): void // the turn ended: nothing of it is running (what the held-back Stop would have told the tool gate)
  stepsOpen(): boolean // a step of it still running
  askOpen(): boolean // a question of it still open to you
  leave(limited: boolean): void // its session on this account is over; a real refusal is noted for placement
  refresh(): Promise<unknown> // fresh usage readings
  checkpoint(): void // its claim on this account is given back at this safe point
  place(avoid: string | undefined): { account: string } | { hold: string } // anywhere in the Claude bundle
  tried: Set<string> // accounts this run has already been on
  sameAccountTries: { n: number } // an account that recovered may keep it, a couple of times at most
}

export const NO_ACCOUNT_LEFT = 'Every account in your Claude bundle was tried for this worker. It waits for the first reset and carries on by itself. Moving it to OpenAI needs your OK.'
const MAX_SAME_ACCOUNT = 2

export async function transferAtTurnEnd(t: TurnFacts, d: TransferDeps): Promise<TransferStep> {
  if (!t.placed || d.stopped() || (!t.limited && !t.migrate)) return { do: 'end' }
  // The turn is over and every step has its result: a refused step's record goes (no PostToolUse comes for a step that
  // never ran, and the turn's Stop is held back from the gate because this isn't the helper's end).
  if (t.safe) d.clearSteps()
  if (!t.safe || d.stepsOpen() || d.askOpen()) return { do: 'wait' }
  if (d.gone()) return { do: 'end' }
  if (d.appPausing()) return { do: 'wait' }
  d.leave(t.limited)
  await d.refresh()
  d.checkpoint()
  if (d.stopped() || d.gone()) return { do: 'end' }
  if (d.appPausing()) return { do: 'wait' }
  const next = d.place(t.limited ? t.account : undefined)
  if ('hold' in next) return { do: 'wait', hold: next.hold }
  const stays = next.account === t.account && !t.limited && d.sameAccountTries.n++ < MAX_SAME_ACCOUNT
  if (d.tried.has(next.account) && !stays) return { do: 'wait', hold: NO_ACCOUNT_LEFT }
  return { do: 'move', account: next.account }
}

// ---- The words ----

// What the helper reads when its step is refused: not a stop, so nothing to report. Its one word is all its turn says.
export function transferRefusal(why: string): string {
  return `Evani.App is moving this session to another of the owner's Claude accounts, because this account is near its usage limit (${why}). ` +
    'This step was not run; take it again after the move. Your conversation, task and files are all kept, and you carry on by yourself. ' +
    'This is not a stop and not the end of your task, so write no report, status or goodbye, and say nothing about usage. End this turn now with only the word: Moving'
}

// The first message on the new account.
export function transferPrompt(toLabel: string, fromLabel: string): string {
  return `Continue this same authorized task from its saved conversation: Evani.App moved you inside the owner's Claude bundle to ${toLabel} because ${fromLabel} was near or at its usage limit. ` +
    'Take the step that was refused before the move again if it is still needed. Preserve approvals and completed results. Inspect the checkpoint and continue only unfinished work; never repeat a completed operation or start another worker. The move needs no mention in your report.'
}

// What its thread says while it moves.
export const movingNow = (toLabel?: string): string => (toLabel ? `Moving to ${toLabel}…` : 'Moving to another account…')

// Its thread's end while it can't move yet: read as a usage end (src/shared/limitHit.ts), never "failed".
export function transferHoldText(label: string): string {
  return `Claude usage limit near on ${label}: it waits at this checkpoint and carries on by itself as soon as it can move.`
}
