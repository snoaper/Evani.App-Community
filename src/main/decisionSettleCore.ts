// Decisions the user has settled without picking an option, so the orchestrator stops treating them as open:
//
//   - They archived a thread ("Archived by you"). Its open cards are closed (no answer is made for them),
//     its restate loop and waiting report are dropped (attention.ts), and the orchestrator is told once,
//     but only when that thread still had an open decision: a card that was open, a loop or a waiting
//     report, or a last report that asks something or ends with a decision block.
//   - They dismissed a worker's report card: the orchestrator is told that decision is not wanted for now.
//
// decisionRecords: the project's cards (and the threads archived lately) as the chat-choice check
// (src/shared/decisionRule.ts sortChoices) sees them: open, or settled with how.
//
// Pure: no Electron. tests/decisionSettle.test.mjs.

import type { AskRequest } from '../shared/askUser'
import type { DecisionRecord } from '../shared/decisionRule'
import { decisionFromReport, findQuestion } from './attentionCore'

export const SETTLED_PREFIX = '[From Evani.App] Settled by the user.'
export const ARCHIVED_WHY = 'Archived by you: not wanted any more.'
// What a call still waiting on a card of an archived thread gets back (never an answer).
export const ARCHIVED_WAIT_TEXT =
  'The user archived this thread, so this question was closed without an answer. Do not start anything that needed it, ' +
  'and do not ask it again. Stop at a safe point now and say what you did.'
// How long a settled card or an archived thread counts as settled for the chat-choice check.
export const SETTLED_FRESH_MS = 12 * 60 * 60_000

export interface ArchivedThread {
  agentId: string
  title: string
  report?: string // its last report
  closedCards: string[] // the questions of its open cards that archiving just closed
  loop: boolean // it was being asked to restate its decision
  deferred: boolean // its report was waiting for the orchestrator's turn to end
}

// Its last report asks the user something, or ends with a decision block.
export const reportAsks = (report: string | undefined): boolean =>
  !!report?.trim() && (!!findQuestion(report) || decisionFromReport(report).kind === 'block')

export const hadOpenDecision = (t: ArchivedThread): boolean => t.closedCards.length > 0 || t.loop || t.deferred || reportAsks(t.report)

const clip = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// The one message for the orchestrator after the user archived threads, or null when none had an open decision.
export function archivedSettledText(threads: readonly ArchivedThread[]): string | null {
  const open = threads.filter(hadOpenDecision)
  if (!open.length) return null
  const one = open.length === 1
  const names = open
    .map((t) => `"${clip(t.title) || 'Untitled thread'}"${t.closedCards.length ? ` (its card ${t.closedCards.map((q) => `"${clip(q)}"`).join(', ')} was closed)` : ''}`)
    .join('; ')
  return (
    `${SETTLED_PREFIX} The user archived ${one ? 'the thread' : 'these threads'} ${names}. ` +
    `Treat the decision${one ? '' : 's'} from ${one ? 'it' : 'them'} as settled: not wanted. Do not list ${one ? 'it' : 'them'} as waiting, ` +
    `do not ask about ${one ? 'it' : 'them'} again and do not start work that needed ${one ? 'it' : 'them'}, unless the user brings ${one ? 'it' : 'them'} up. ` +
    'No reply is needed beyond one short line.'
  )
}

// The user dismissed a worker's report card without choosing.
export function reportDismissedText(title: string, question: string): string {
  return (
    `${SETTLED_PREFIX} The user dismissed the decision card from "${clip(title) || 'a worker'}" ("${clip(question)}") without choosing. ` +
    'Treat that decision as settled: not wanted for now. Do not list it as waiting or ask it again unless the user brings it up. ' +
    'No reply is needed beyond one short line.'
  )
}

type CardLike = Pick<AskRequest, 'source' | 'state' | 'question' | 'agentId' | 'thread' | 'updatedAt'> &
  Partial<Pick<AskRequest, 'answer' | 'resolvedWhy' | 'fyi' | 'answeredAt'>> & { original?: { question?: string; reason?: string; options?: string[] } }

// Cards an agent's chat choice can be about: its own questions and decisions, and worker report cards.
const DECISION_SOURCES = new Set(['ask', 'report', 'question'])
export const isDecisionCard = (r: Pick<AskRequest, 'source'> & { fyi?: boolean }): boolean => DECISION_SOURCES.has(r.source ?? 'ask') && !r.fyi

function cardText(r: CardLike): string {
  return [r.original?.question ?? r.question, r.original?.reason ?? '', ...(r.original?.options ?? []), r.agentId === 'orchestrator' ? '' : r.thread]
    .filter(Boolean)
    .join(' ')
}

function settledWhy(r: CardLike): string {
  if (r.state === 'answered') return r.answer ? `the user answered "${clip(r.answer, 80)}"` : 'the user answered it'
  if (r.state === 'dismissed') return 'the user dismissed its card'
  return r.resolvedWhy ? clip(r.resolvedWhy, 80).replace(/\.$/, '') : 'it was closed'
}

// The project's cards and recently archived threads, for the chat-choice check.
export function decisionRecords(
  cards: readonly CardLike[],
  archived: readonly { title: string; report?: string; at: number }[],
  now: number
): DecisionRecord[] {
  const out: DecisionRecord[] = []
  for (const r of cards) {
    if (!isDecisionCard(r)) continue
    if (r.state === 'pending') out.push({ text: cardText(r), state: 'open' })
    else if (now - (r.answeredAt ?? r.updatedAt) < SETTLED_FRESH_MS) out.push({ text: cardText(r), state: 'settled', why: settledWhy(r) })
  }
  for (const t of archived) {
    if (now - t.at >= SETTLED_FRESH_MS) continue
    const asked = t.report ? findQuestion(t.report) ?? '' : ''
    out.push({ text: `${t.title} ${asked}`, state: 'settled', why: 'the user archived that thread' })
  }
  return out
}
