// "Waiting on you" (Threads tab): only what really still waits on you.
//
// A finished thread whose report asks you something shows there (its Threads review state is
// 'waiting', read from its report). Once that question is dealt with it no longer waits on you:
//   - its "needs you" item for that report (source 'report', same finish) was answered, dismissed
//     or settled, or
//   - no such item was raised because the orchestrator asked you soon after it finished (the app's own
//     rule, attentionCore.alreadyAsked; within RELAY_MS here) and you answered or dismissed that.
// Then it shows where it would without the question: Ready for review (changes to check) or done.
// The Threads tab itself only files a thread under "Waiting on you" while one of its cards is open
// (openCardFor, shownThreadState below). Pure: tests/waitingOnYou.test.mjs, tests/threadsWaitingCard.test.mjs.

export interface AskLike {
  projectId: string
  agentId: string
  source?: string
  state: string
  key?: string
  createdAt: number
}

// Same slack as attentionCore.alreadyAsked: an ask made just before the finish was noted still counts.
const SLACK_MS = 60_000
// How long after a thread finished an answered orchestrator question still counts as its question passed on.
export const RELAY_MS = 6 * 3600_000

export function threadQuestionSettled(run: { id: string; endedAt?: number }, projectId: string, asks: AskLike[]): boolean {
  if (!run.endedAt) return false
  const mine = asks.filter((r) => r.projectId === projectId)
  const report = mine.find((r) => r.source === 'report' && r.agentId === run.id && r.key === `report:${projectId}:${run.id}:${run.endedAt}`)
  if (report) return report.state !== 'pending'
  return mine.some((r) => {
    const source = r.source ?? 'ask'
    const byOrchestrator = source === 'question' || (source === 'ask' && r.agentId === 'orchestrator')
    return byOrchestrator && r.createdAt >= run.endedAt! - SLACK_MS && r.createdAt <= run.endedAt! + RELAY_MS && (r.state === 'answered' || r.state === 'dismissed')
  })
}

interface ReviewLike {
  state: string
  unknown?: boolean
  uncommitted: unknown[]
  committed: unknown[]
}

// ---- A real card: the only thing that puts a thread or a prompt under "Waiting on you" ----
// Wording in a report ("Decisions for you: …") is not enough: without an open card in your list (the
// sidebar's tags, the phone's bell: sidebarTags in askUser.ts) nothing tells you, so it can't wait on
// you. A ready-to-check card is Ready for review, not Waiting on you; one held for its plain words
// isn't shown yet. Pure: tests/threadsWaitingCard.test.mjs.

export interface CardLike extends AskLike {
  id?: string
  question?: string
  holding?: boolean
  submittedRequest?: { submissionId: string; projectId: string; owner: string }
}

export const isOpenCard = (r: CardLike): boolean => r.state === 'pending' && !r.holding && !['failed', 'ready'].includes(r.source ?? 'ask')

const sameRequest = (a: NonNullable<CardLike['submittedRequest']>, b: NonNullable<CardLike['submittedRequest']>): boolean =>
  a.submissionId === b.submissionId && a.projectId === b.projectId && a.owner === b.owner

// The open card a thread (its workers' ids) or a prompt (also cards raised for its request, e.g. the
// orchestrator's) waits on: the oldest, the one asked first.
export function openCardFor<T extends CardLike>(asks: readonly T[], projectId: string, agentIds: Iterable<string>, request?: CardLike['submittedRequest']): T | undefined {
  const ids = new Set(agentIds)
  return asks
    .filter((r) => r.projectId === projectId && isOpenCard(r) && (ids.has(r.agentId) || (!!request && !!r.submittedRequest && sameRequest(r.submittedRequest, request))))
    .sort((a, b) => a.createdAt - b.createdAt)[0]
}

// The state a thread shows in: its review's, except a 'waiting' (its report reads as a question) with
// no open card of its own: that shows as Ready for review when it has changes (or they're unknown) and
// as done when it has none. Once the report's decision is on a card, it waits on you again.
export function shownThreadState<S extends string>(review: (ReviewLike & { state: S }) | undefined, run: { id: string; endedAt?: number }, projectId: string, asks: CardLike[]): S | 'review' | 'done' | undefined {
  if (!review) return undefined
  if (review.state !== 'waiting' || openCardFor(asks, projectId, [run.id])) return review.state
  return review.unknown || review.uncommitted.length || review.committed.length ? 'review' : 'done'
}

// How many items "Waiting on you" lists: open "needs you" items (not ready-to-check, blocked writes or
// thread reports, which have their own rows), things waiting (permission prompts, blocked writes) and
// threads whose question is still open.
export const waitingOnYouCount = (openAsks: { source?: string; state: string }[], waiting: unknown[], askingThreads: unknown[]): number =>
  openAsks.filter((r) => r.state === 'pending' && r.source !== 'blocked' && r.source !== 'report' && r.source !== 'ready').length + waiting.length + askingThreads.length
