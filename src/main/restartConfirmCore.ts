// The one pending "Restart Evani.App?" confirmation (restart_and_update, or pause_and_quit).
//
// The orchestrator's tool asks; the user can answer in two places that mean the same thing:
//   - the card in the project's chat (Restart now / Later), and
//   - the confirm window (its Restart button, or its Cancel).
// Both land here. The request is taken out of "pending" before anything runs, so the
// second answer (a double click, or the card and the window one after the other) finds
// nothing waiting and does nothing: the restart starts once, or not at all.
//
//   ask       the tool asked: raises the card (a newer ask replaces the older card)
//   choose    the card's answer: Restart now starts it, Later clears it; both tell the orchestrator
//   started   the window began the update itself: the card is settled, the orchestrator told
//   declined  the window's Cancel: the same as Later
//   pendingFor  is something waiting for this project (the auto "needs you" card then stays away)
//   lastLaterAt when the owner last said Later (an update he didn't start waits a while after it)
//
// Pure: no Electron. src/main/attention.ts wires it to the cards, the pause and the queue.
// Tested in tests/restart-confirm.test.mjs.

import type { RestartRequest } from '../shared/types'
import { restartAnswerNote, restartResolvedWhy, type RestartChoice } from '../shared/restartAsk'

export interface PendingRestart extends RestartRequest {
  key: string
  projectId: string
  at: number
}

export interface RestartDeps {
  // Put the card in the chat. False: no card (the confirm window alone then asks).
  raise(p: PendingRestart): boolean
  // Close its card (answered elsewhere, or asked again).
  settle(p: PendingRestart, why: string): void
  // Really start it (the pause, or the window update). Not called more than once per request.
  // `choice`: Restart now, or Restart when jobs finish (the wait-until-finished pause).
  begin(p: PendingRestart, choice: Exclude<RestartChoice, 'later'>): void | Promise<void>
  // Say it to the orchestrator. `hold`: the work is being paused, so the note waits in the queue until after the restart.
  tell(p: PendingRestart, text: string, o: { hold: boolean }): void | Promise<void>
  // Starting it failed: tell the user and the orchestrator why.
  failed(p: PendingRestart, error: Error): void
  now(): number
}

export type ChooseResult = 'started' | 'later' | 'gone'

export function createRestartConfirm() {
  let deps: RestartDeps | null = null
  let pending: PendingRestart | null = null
  let seq = 0
  // When the owner last answered Later (the card's Later, or the window's Cancel): an update nobody asked for, such as
  // following the other PC (pcSync.ts), holds off for a while after it (pcSyncCore.ts LATER_HOLD_MS). 0: never.
  let laterAt = 0

  const tell = (p: PendingRestart, choice: RestartChoice) => {
    try {
      const done = deps?.tell(p, restartAnswerNote(p, choice), { hold: choice !== 'later' && !p.live })
      if (done) void Promise.resolve(done).catch(() => {})
    } catch {
      // The orchestrator can't be told right now; the answer itself has been acted on.
    }
  }

  function ask(request: RestartRequest): boolean {
    if (!deps || !request.projectId) return false
    if (pending) deps.settle(pending, 'Asked again (see the newer card).')
    const p: PendingRestart = { ...request, projectId: request.projectId, key: `restart:${request.projectId}:${deps.now()}:${++seq}`, at: deps.now() }
    pending = p
    const raised = deps.raise(p)
    if (!raised) pending = null // nothing to answer on a card: the window asks alone
    return raised
  }

  // Takes it out of pending first, so only one answer ever acts.
  function take(key?: string): PendingRestart | null {
    if (!pending || (key !== undefined && pending.key !== key)) return null
    const p = pending
    pending = null
    return p
  }

  function choose(key: string | undefined, choice: RestartChoice, via: 'card' | 'dialog' | 'phone'): ChooseResult {
    const p = take(key)
    if (!p || !deps) return 'gone'
    // The card answered itself; the window's (or the phone's sheet's) answer closes the card.
    if (via !== 'card') deps.settle(p, restartResolvedWhy(via, choice))
    if (choice === 'later') {
      laterAt = deps.now()
      tell(p, 'later')
      return 'later'
    }
    // The window (or the phone's sheet) began it itself: nothing to start again, only the card and the orchestrator to settle.
    if (via !== 'card') {
      tell(p, choice)
      return 'started'
    }
    // Start first (it holds the queue at once), then the note waits behind it.
    let run: void | Promise<void>
    try {
      run = deps.begin(p, choice)
    } catch (e) {
      deps.failed(p, e instanceof Error ? e : new Error(String(e)))
      return 'started'
    }
    tell(p, choice)
    if (run) void Promise.resolve(run).catch((e) => deps?.failed(p, e instanceof Error ? e : new Error(String(e))))
    return 'started'
  }

  // Stage 6 T4: the owner's own typed message asked for it ("restart and update now"): it starts at once, with no card
  // (UPDATE-002), and the orchestrator is told as for the card's Restart now. False when nothing is wired to start it.
  function approved(request: RestartRequest): boolean {
    if (!deps || !request.projectId) return false
    if (pending) deps.settle(pending, 'Started by your message.')
    const p: PendingRestart = { ...request, projectId: request.projectId, key: `restart:${request.projectId}:${deps.now()}:${++seq}`, at: deps.now() }
    pending = p
    return choose(p.key, 'now', 'card') !== 'gone'
  }

  return {
    wire(d: RestartDeps): void {
      deps = d
    },
    ask,
    approved,
    // The card's Restart now / Later. Throws when nothing is waiting any more (answered elsewhere).
    choose(key: string, choice: RestartChoice): ChooseResult {
      const result = choose(key, choice, 'card')
      if (result === 'gone') throw new Error('It is no longer waiting for this.')
      return result
    },
    // The confirm window began the update (or the quit) by itself.
    // `quit`: it was Pause all and close (a restart waiting is a different ask, so it stays).
    // `via: 'phone'`: Evani Remote's phone did it from its own sheet (the card then says so).
    started(quit = false, via: 'dialog' | 'phone' = 'dialog'): boolean {
      if (!pending || !!pending.quit !== quit) return false
      return choose(undefined, 'now', via) !== 'gone'
    },
    // ...or its Cancel button: the same as Later (whichever of the two is waiting).
    declined(via: 'dialog' | 'phone' = 'dialog'): boolean {
      return choose(undefined, 'later', via) !== 'gone'
    },
    pending: (): PendingRestart | null => pending,
    lastLaterAt: (): number => laterAt,
    pendingFor: (projectId: string): boolean => pending?.projectId === projectId
  }
}

export const restartConfirm = createRestartConfirm()
