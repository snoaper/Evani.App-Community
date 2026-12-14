// Who a chat message is from, for its colour (ChatMessages.tsx): the owner's own words
// ('human', the purple bubble), the orchestrator's reply to the owner ('reply'), or a message
// an AI or Evani.App put into the chat with the user role ('ai': the pale blue card, --ai-*).
// Pure; tests/messageOrigin.test.mjs.
//
// Which signal is used:
// - Worker reports: the structured `workerReport` field on the chat item (parsed from the
//   <worker-report> frame, src/shared/workerReportFrame.ts). It is there live and after a reload.
// - Evani.App's notices and agent-hub messages have no structured field that survives: the
//   send option `auto` is not stored with the transcript, and some notices don't set it
//   (attention.ts toOrchestrator). So they fall back to their fixed openings, AI_PREFIXES,
//   checked on the full sent text, the same live (chat.ts sendMessage) and from history
//   (chat.ts historyUser).
// - The owner's own words never count as AI: a live send typed by the owner (`owner` /
//   `byYou`), or a history message carrying the owner-message header, stays 'human'.

export type MessageOrigin = 'human' | 'reply' | 'ai'

// The opening words of messages Evani.App or another agent sends into a chat.
export const AI_PREFIXES = ['[From Evani.App]', '[Agent message]'] as const

export function hasAiPrefix(text: string): boolean {
  const t = String(text ?? '').trimStart()
  return AI_PREFIXES.some((p) => t.startsWith(p))
}

// Whether a user-role message was sent by Evani.App or another AI rather than typed by the owner.
// `byOwner`: the owner typed it (a live send with the owner flag, or a history message with the owner header).
export function sentByAi(o: { text: string; workerReport?: boolean; byOwner?: boolean }): boolean {
  if (o.byOwner) return false
  return !!o.workerReport || hasAiPrefix(o.text)
}

// Evani.App's reminders meant only for the orchestrator (the "Decision card needed" note,
// src/shared/decisionRule.ts). It still receives them in full; the owner's chat folds each into one
// small closed line (ChatMessages.tsx). null for anything else, and never for the owner's own words.
const ORCHESTRATOR_NOTES: readonly { prefix: string; label: string }[] = [
  { prefix: '[From Evani.App] Decision card needed.', label: 'Evani.App reminded the assistant about decision cards' }
]

export function orchestratorNote(o: { kind: string; text?: string; fromAi?: boolean; workerReport?: unknown }): string | null {
  if (o.kind !== 'user' || !o.fromAi || o.workerReport) return null
  const t = String(o.text ?? '').trimStart()
  return ORCHESTRATOR_NOTES.find((n) => t.startsWith(n.prefix))?.label ?? null
}

type OriginItem = { kind: string; workerReport?: unknown; fromAi?: boolean }

// The origin of a chat item; null for anything that isn't a message (cards, tools, notices).
export function messageOrigin(item: OriginItem): MessageOrigin | null {
  if (item.kind === 'assistant') return 'reply'
  if (item.kind !== 'user') return null
  return item.workerReport || item.fromAi ? 'ai' : 'human'
}
