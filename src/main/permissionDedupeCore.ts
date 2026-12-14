// One Allow card per step. Claude Code can ask about the same step (tool_use id)
// more than once: a hook that answers "ask" plus its own rules, or the question
// again after a resume. Each ask must not become a new card, and a step you have
// already answered must not ask you again.
//
//   open      the step already has a card waiting: the new ask waits on that card
//             too, and one click answers both (chat.ts canUseTool)
//   answered  you answered this very step a moment ago: the same answer again,
//             with no new card (your own click, never Evani.App's guess)
//
// Only your own answers are kept (Allow or Don't allow on a card). Steps declined
// by Evani.App itself (a pause, a stop, Restart & update) aren't: asked again
// later, they get a fresh card. Answers are kept for a while, then forgotten.
//
// Pure, so tests/permissionDedupe.test.mjs can check it.

export const ANSWER_KEEP_MS = 10 * 60_000

export interface KeptAnswer {
  allow: boolean
  message?: string
}

export interface PermissionLedger {
  // The waiting card for this step, if it has one.
  openCard(toolUseId: string | undefined): string | undefined
  // Your answer to this step, if you gave one recently.
  answered(toolUseId: string | undefined): KeptAnswer | undefined
  opened(toolUseId: string | undefined, itemId: string): void
  // The card was answered: by you (`byUser`, kept) or by Evani.App (only closed).
  closed(itemId: string, answer: KeptAnswer, byUser: boolean): void
}

export function createPermissionLedger(now: () => number = Date.now, keepMs = ANSWER_KEEP_MS): PermissionLedger {
  const open = new Map<string, string>() // tool_use id -> item id
  const stepOf = new Map<string, string>() // item id -> tool_use id
  const kept = new Map<string, KeptAnswer & { at: number }>() // tool_use id -> your answer
  const tidy = () => {
    const t = now()
    for (const [k, v] of kept) if (t - v.at > keepMs) kept.delete(k)
  }
  return {
    openCard: (toolUseId) => (toolUseId ? open.get(toolUseId) : undefined),
    answered(toolUseId) {
      if (!toolUseId) return undefined
      tidy()
      const a = kept.get(toolUseId)
      return a ? { allow: a.allow, ...(a.message !== undefined ? { message: a.message } : {}) } : undefined
    },
    opened(toolUseId, itemId) {
      if (!toolUseId) return
      open.set(toolUseId, itemId)
      stepOf.set(itemId, toolUseId)
    },
    closed(itemId, answer, byUser) {
      const toolUseId = stepOf.get(itemId)
      stepOf.delete(itemId)
      if (!toolUseId) return
      if (open.get(toolUseId) === itemId) open.delete(toolUseId)
      if (byUser) {
        tidy()
        kept.set(toolUseId, { ...answer, at: now() })
      }
    }
  }
}

// What a new permission question for a step becomes (chat.ts canUseTool).
export type PermissionAsk = { kind: 'answered'; answer: KeptAnswer } | { kind: 'join'; itemId: string } | { kind: 'new' }

export type Waiter = (allow: boolean, message?: string) => void

export function permissionAskFor(ledger: PermissionLedger, toolUseId: string | undefined, pending: Map<string, Waiter>): PermissionAsk {
  const answer = ledger.answered(toolUseId)
  if (answer) return { kind: 'answered', answer }
  const itemId = ledger.openCard(toolUseId)
  if (itemId && pending.has(itemId)) return { kind: 'join', itemId }
  return { kind: 'new' }
}

// Wait on a card that is already open: one answer settles every ask for its step.
export function joinCard(pending: Map<string, Waiter>, itemId: string, also: Waiter): void {
  const first = pending.get(itemId)
  if (!first) return
  pending.set(itemId, (allow, message) => {
    first(allow, message)
    also(allow, message)
  })
}

// A card id no other card shares, even when two agents ask in the same millisecond.
export const permissionItemId = (now: number, rand: () => number = Math.random): string => `perm-${now}-${rand().toString(36).slice(2, 8)}`
