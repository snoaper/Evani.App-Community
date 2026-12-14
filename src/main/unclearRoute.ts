// ASK-17's links, set at start-up so the ask_user gate (askUserControl.ts), the support desk (askOrchestrator.ts)
// and the restate loop (attention.ts) needn't import each other:
//  - the way to pass a helper's still-unclear ask_user question to its orchestrator (setUnclearRoute);
//  - the cards the orchestrator raises FOR one of those questions (setTiedCards): ask_user's request_id ties a card
//    to that one question when the card is made, and the user's own answer on that card (and no other card) goes
//    back to the helper, passed on by Evani.App, never reworded by the orchestrator.
// Unset (tests, a half-started app): no route, so the owner's card shows as before. Electron-free.

import type { UnclearRoute } from './askOrchestratorCore'

export type UnclearRouteFn = (projectId: string, runId: string, message: string, o: { approval: boolean; waitMs: number; signal?: AbortSignal }) => Promise<UnclearRoute>

let route: UnclearRouteFn | null = null
export const setUnclearRoute = (fn: UnclearRouteFn | null): void => void (route = fn)
export const unclearRoute = (): UnclearRouteFn | null => route

// How the orchestrator's tied card closed: `owner` the user's own answer (askUserCore.ts ownerAnswered); `tool` the
// words for a waiting ask_user call (with the owner's header when `owner`); `relay` the words for a thread message
// (sent with the owner flag when `owner`, which adds the header).
export interface TiedReply {
  owner: boolean
  tool: string
  relay: string
}

export interface CardTie {
  // May the orchestrator tie a new card to `id`? undefined: not one of mine; a string: why not; null: yes.
  check(projectId: string, id: string): string | null | undefined
  opened(projectId: string, id: string, cardId: string): void
  closed(projectId: string, id: string, cardId: string, reply: TiedReply): void
}

const ties: CardTie[] = []
export const addCardTie = (t: CardTie): void => void ties.push(t)

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn()
  } catch {
    return fallback
  }
}

// Which question `id` names, and whether a card may be tied to it now (null), why not (a string), or nobody knows it.
export function checkTie(projectId: string, id: string): string | null | undefined {
  for (const t of ties) {
    const v = safe(() => t.check(projectId, id), undefined)
    if (v !== undefined) return v
  }
  return undefined
}

export const tieOpened = (projectId: string, id: string, cardId: string): void => {
  for (const t of ties) safe(() => t.opened(projectId, id, cardId), undefined)
}
export const tieClosed = (projectId: string, id: string, cardId: string, reply: TiedReply): void => {
  for (const t of ties) safe(() => t.closed(projectId, id, cardId, reply), undefined)
}
