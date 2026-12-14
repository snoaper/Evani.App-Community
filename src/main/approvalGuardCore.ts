// The plain-text approval check. When an orchestrator's turn ends, its last reply is read with the narrow
// rule in src/shared/decisionRule.ts (isApprovalQuestion). If it asked the user for permission to spend,
// install, publish or do something outward in plain text, and it raised no decision card since the user's
// last message, it is sent back once to send the decision as a card instead. Never more than one reminder per
// user message, so it can't loop, and a reply that is only conversation is left alone.
//
// Electron-free: attention.ts wires it to the chat. tests/decisionCards.test.mjs drives it directly.

// It also catches a choice left in chat ("reply 'go'", "yes or not now", "option A or B") with no open card
// for it, and names the ones the user already settled (answered, dismissed or archived) so it stops asking.
// It only ever sends the orchestrator a reminder: it never raises, answers or closes a card itself.

import { APPROVAL_NUDGE_PREFIX, planApprovalNudge, type DecisionRecord } from '../shared/decisionRule'

export interface ApprovalGuardDeps {
  lastReply(projectId: string): { id: string; text: string } | null
  // Has the orchestrator raised a decision card in this project since `since` (ms)?
  askedSince(projectId: string, since: number): boolean
  // The project's cards and archived threads, to match a chat choice against (optional).
  cards?(projectId: string): DecisionRecord[]
  // A held-work card (ORCH-33) is already open in the project: a reply about held work needs no reminder (optional).
  heldOpen?(projectId: string): boolean
  send(projectId: string, text: string): void | Promise<void>
  now(): number
}

const FRESH_MS = 10 * 60_000 // with no message seen yet (after a start), only cards this recent count

export function createApprovalGuard(d: ApprovalGuardDeps) {
  const since = new Map<string, number>() // the user's last message, by project
  const nudged = new Set<string>() // reminded since that message
  const checked = new Map<string, string>() // the last reply looked at, so one reply is read once

  return {
    // A message reached the orchestrator. Our own reminder doesn't count as the user's.
    onMessageSent(projectId: string, text: string): void {
      if (text.startsWith(APPROVAL_NUDGE_PREFIX)) return
      since.set(projectId, d.now())
      nudged.delete(projectId)
    },
    // Its turn ended. Returns what was sent, or null.
    onReplyDone(projectId: string): string | null {
      const reply = d.lastReply(projectId)
      if (!reply || checked.get(projectId) === reply.id) return null
      checked.set(projectId, reply.id)
      const text = planApprovalNudge({
        replyText: reply.text,
        askedSince: d.askedSince(projectId, since.get(projectId) ?? d.now() - FRESH_MS),
        nudged: nudged.has(projectId),
        ...(d.cards ? { cards: d.cards(projectId) } : {}),
        ...(d.heldOpen ? { heldOpen: d.heldOpen(projectId) } : {})
      })
      if (!text) return null
      nudged.add(projectId)
      void Promise.resolve(d.send(projectId, text)).catch(() => {})
      return text
    }
  }
}
