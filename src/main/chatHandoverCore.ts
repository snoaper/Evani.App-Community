// When a project's chat is replaced (an account move, a new conversation, a model provider change:
// chat.ts forgetChat, then openChat), its workers in a session of their own keep running (accounts.ts
// switchProjectAccount ownSessionKept). Their permission cards must stay answerable:
//   - a card they raise later goes to the chat the window shows now (chat.ts askTool asks liveChat), and
//   - a card still waiting at the moment of the replacement moves to the new chat (cardsToCarry, then
//     adoptCards), so it stays on screen after the chat reloads and its Allow still reaches the step.
// Before this (2026-10-28, "not letting me press allow ?"), such a card stayed in the replaced chat: the
// window's Allow looked in the new one (chat.ts answerPermission), found nothing and did nothing, and the
// card vanished when the chat reloaded. Cards of the orchestrator's own session (and the workers inside it)
// are not carried: that session ended with the old chat, so nothing waits on their answer any more.
// Pure (no Electron): tests/deadAllowCard.test.mjs.

export interface Carried<W, I> {
  pending: Map<string, W> // item id -> what answers the waiting step
  items: I[] // the cards themselves, as the old chat showed them
}

// The cards of `pending` to hand to the next chat: those whose step belongs to a worker that is still
// running in a session of its own (`liveWorkers`, by run id; `agentOf`: the agent a card asks for).
// Null when there are none.
export function cardsToCarry<W, I extends { id: string; kind: string }>(
  pending: ReadonlyMap<string, W>,
  items: readonly I[],
  agentOf: (itemId: string) => string | undefined,
  liveWorkers: ReadonlySet<string>
): Carried<W, I> | null {
  const carried: Carried<W, I> = { pending: new Map(), items: [] }
  for (const [id, answer] of pending) {
    const agent = agentOf(id)
    if (!agent || agent === 'orchestrator' || !liveWorkers.has(agent)) continue
    carried.pending.set(id, answer)
    const item = items.find((x) => x.id === id)
    if (item) carried.items.push(item)
  }
  return carried.pending.size ? carried : null
}

// The new chat's items with the carried cards at the end (the newest things waiting), each once.
export function adoptCards<I extends { id: string }>(items: readonly I[], carried: readonly I[]): I[] {
  const have = new Set(items.map((x) => x.id))
  return [...items, ...carried.filter((x) => !have.has(x.id))]
}
