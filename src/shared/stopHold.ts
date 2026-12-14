// A Stop holds (the Evani Bible's ORCH-30): a helper stopped on purpose is never started,
// resumed, woken, taken back or sent work again by Evani.App itself. The one check every such path asks, so none of them
// can drift apart again.
//
// Why (the owner's "stop all work", 9 November 2026, and the whole-app review's findings C-R1, C-R2, C-R9, C-R26):
// a helper he stopped was put back in the resume plan and carried on after the restart, un-stopped seconds later while
// it was being taken back from the helper host, or shown as stopped while it kept working (and spending) on the host;
// its work was merged after he had said stop.
//
// Who may start it again:
//   owner         his own word: a reply in its thread, Restore, or his answer on a card (ownerStopLift.ts). Always.
//   orchestrator  an explicit restart the orchestrator asked for by name (a thread tool): only for a stop that wasn't
//                 the owner's (its own, or Evani.App's). The owner's own Stop is his to lift (threadRepairCore.ts); a
//                 fresh worker naming a thread he stopped is refused too (startRefusalsCore.ts continuationRefusal).
//                 A fresh helper it does start for his stopped thread (its own Agent or run_worker_on_account call, on his
//                 word to carry on) lifts that stop as his Carry on does (stopUndo.ts carryOnStartLiftsStop), so it
//                 never runs half-stopped.
//   auto          everything Evani.App does by itself: a resume after a pause or a restart, the hand-back from the helper
//                 host, a queued notice, a review's fix round, a wake after the usage pause. Never.
//
// Plain logic (no Electron), so tests/stopHold.test.mjs runs it.

import { ownerStopHolds, stopHolds, type WorkerEnd } from './workerEnd'

export type StartBy = 'owner' | 'orchestrator' | 'auto'

type Run = { end?: Pick<WorkerEnd, 'kind' | 'by' | 'restored'> } | null | undefined

export const OWNER_STOP_HOLDS =
  'The user stopped this helper on purpose, so nothing starts it again by itself: only the user picks it back up (a reply in its thread, Restore, or their answer on a card).'
export const STOP_HOLDS =
  'This helper was stopped on purpose, so nothing starts it again by itself: the user, or the orchestrator by asking for it by name, can start it again.'

// The owner wrote to a stopped helper, but its stop could not be lifted: his message waits (worded as a hold, so it is
// tried again by itself and never sent to a fresh helper instead).
export const STOP_NOT_LIFTED = 'Its stop is still held: Evani.App could not lift it yet. Restore in its thread menu starts it again.'

// Why this start is refused, in plain words, or null when it may go ahead.
export function stopRefusal(run: Run, by: StartBy = 'auto'): string | null {
  if (!run || !stopHolds(run)) return null
  if (by === 'owner') return null
  const owners = ownerStopHolds(run)
  if (by === 'orchestrator' && !owners) return null
  return owners ? OWNER_STOP_HOLDS : STOP_HOLDS
}

// Does a stop hold this run against a start by `by` (Evani.App's own, by default)?
export const heldByStop = (run: Run, by: StartBy = 'auto'): boolean => stopRefusal(run, by) !== null

// The run ids of `ids` that a stop does not hold (what a resume plan may still carry on).
export function notStopped<T extends { id: string }>(items: readonly T[], held: (id: string) => boolean): T[] {
  return items.filter((a) => !held(a.id))
}

// The row's words while a Stop has been sent to a helper still on the helper host and the host hasn't confirmed it
// ended (helperHost.ts stopOnHost). Shown instead of "Stopped on purpose" until it really has.
export const STOP_UNCONFIRMED_SENDING = 'Stopping: Evani.App asked the helper host to end it and is waiting for it to confirm…'
export const STOP_UNCONFIRMED_UNREACHABLE =
  'Stop not confirmed yet: Evani.App could not reach the helper host to end it, so it may still be working. It keeps trying.'
