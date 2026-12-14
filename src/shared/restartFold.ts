// Ready cards waiting for Restart & update, folded into one line in the chat.
//
// You chose "Check after restart" on a card (askUser.ts: `later`). It stops waiting on you, so
// it doesn't sit open in the chat: all such cards in a chat become ONE compact line ("3 changes
// are ready to try after Restart & update", with Restart & update now and a Show toggle that
// lists their titles). Nothing is lost: each title opens its thread, Dismiss works per item.
//
// After a start that has the change (a build made after the card: askUserCore.backAfterRestart),
// the card is a normal "ready to try" card again, in the place it had in the chat, so folding
// only removes the card from the list while it waits. After a start that did NOT bring the
// change in (a rollback, a plain relaunch of the old build) it stays folded and the line says so.
//
// Pure: the chat (ChatMessages.tsx, also the phone's chat), the Restart & update flow and
// tests/restartFold.test.mjs use it.

import { runningHasIt } from './readyState'

export interface FoldCard {
  id: string
  thread: string
  state: string
  source?: string
  createdAt: number
  later?: { at: number }
}

// What the window knows about the running Evani.App (src/shared/updatePending.ts).
export interface FoldContext {
  updatePending?: boolean | null
  runningBuiltAt?: number
  startedAt?: number
}

// Is this card waiting for Restart & update? Set to wait, still open, and the running Evani.App
// doesn't have its change yet (when it does, the card is a ready-to-try card again: readyState.ts).
export function isWaitingForRestart(r: FoldCard, ctx: FoldContext = {}): boolean {
  if ((r.source ?? 'ask') !== 'ready' || r.state !== 'pending' || !r.later) return false
  return !runningHasIt({ updatePending: ctx.updatePending, runningBuiltAt: ctx.runningBuiltAt, createdAt: r.createdAt })
}

// Evani.App started after you chose to wait, and the change still isn't in the running build.
export const restartedWithoutIt = (r: FoldCard, ctx: FoldContext = {}): boolean =>
  isWaitingForRestart(r, ctx) && !!r.later && !!ctx.startedAt && ctx.startedAt > r.later.at

export interface FoldSplit<T> {
  rows: T[] // the chat's rows, the waiting cards left out, the rest in order
  waiting: FoldCard[] // the waiting cards, in the order they have in the chat
}

// The chat's rows with the waiting cards taken out. `cardOf` gives a row's card (undefined for
// anything else); a row whose card isn't known yet stays out of the way as before. `only`: just
// these cards fold (the ones the chat's list shows, pendingWork.ts); any other waiting card stays
// a card of its own rather than vanishing.
export function foldWaiting<T>(rows: readonly T[], cardOf: (row: T) => FoldCard | undefined, ctx: FoldContext = {}, only?: ReadonlySet<string>): FoldSplit<T> {
  const out: T[] = []
  const waiting: FoldCard[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const card = cardOf(row)
    if (card && isWaitingForRestart(card, ctx) && (!only || only.has(card.id))) {
      if (!seen.has(card.id)) waiting.push(card)
      seen.add(card.id)
      continue
    }
    out.push(row)
  }
  return { rows: out, waiting }
}

// A finished piece of work that isn't in the running build (pendingWork.ts), as the line sees it.
export interface FoldWork {
  id: string
  title: string
  endedAt: number
}

const isWork = (r: FoldCard | FoldWork): r is FoldWork => 'endedAt' in r

// Evani.App started after the work finished, and the work still isn't in the running build (a
// failed or rolled-back update leaves the old build running, so a start doesn't bring it in).
export const workRestartedWithoutIt = (w: FoldWork, ctx: FoldContext = {}): boolean => !!ctx.startedAt && ctx.startedAt > w.endedAt

export interface FoldSummary {
  count: number
  line: string // the compact line
  note: string // under the line when shown, or '' when there's nothing to add
  restarted: boolean // some of them waited through a start that didn't bring the change in
}

export function foldSummary(waiting: readonly (FoldCard | FoldWork)[], ctx: FoldContext = {}): FoldSummary {
  const count = waiting.length
  const without = (r: FoldCard | FoldWork) => (isWork(r) ? workRestartedWithoutIt(r, ctx) : restartedWithoutIt(r, ctx))
  const restarted = waiting.some(without)
  const many = count === 1 ? '1 change is' : `${count} changes are`
  if (restarted) {
    const only = waiting.filter(without).length
    return {
      count,
      restarted,
      line: `${many} still waiting for Restart & update`,
      note:
        only === count
          ? count === 1
            ? 'Evani.App restarted, but not with this change built in. It stays here until a Restart & update brings it in.'
            : 'Evani.App restarted, but not with these changes built in. They stay here until a Restart & update brings them in.'
          : `Evani.App restarted, but not with ${only === 1 ? 'one of them' : `${only} of them`} built in. They stay here until a Restart & update brings them in.`
    }
  }
  if (waiting.every(isWork)) return { count, restarted, line: `${many} finished and waiting for Restart & update`, note: 'They go in with the next Restart & update.' }
  return { count, restarted, line: `${many} ready to try after Restart & update`, note: 'Each one comes back here as a card to check once the new Evani.App is running.' }
}
