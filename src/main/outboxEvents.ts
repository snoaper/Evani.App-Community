// What the orchestrator's outboxes (accountAuto.ts for Claude, orchestratorOutbox.ts for OpenAI or own models; both run
// claudeDispatchCore.ts) tell the senders of Evani.App's own messages about them, so neither side guesses:
//   - a thread-check notice that ran out unsent (its freshUntil passed): the thread check may name its threads again,
//     freshly worked out (threadCheck.ts);
//   - a helper's ask_orchestrator request (askOrchestrator.ts): why it still waits, that the orchestrator really read
//     it, or that it was lost on the way, so the desk never calls a queued request delivered and its helper is told.
// Owner's report 2026-11-20: thread checks written at 02:00 reached the orchestrator at 05:41, and req-b1da9edf was
// logged "sent" at 02:51 but only read at 05:45, both held behind the orchestrator's own open question.
// No Electron: a list of listeners per event.

export interface OutboxRowFacts {
  project: string
  options?: Record<string, unknown>
}

type Expired = (projectId: string, threadIds: string[]) => void
type RequestEvent = (projectId: string, requestId: string, why?: string) => void

const expiredListeners: Expired[] = []
const waitingListeners: RequestEvent[] = []
const readListeners: RequestEvent[] = []
const lostListeners: RequestEvent[] = []

export const onThreadCheckExpired = (fn: Expired): void => void expiredListeners.push(fn)
export const onWorkerRequestWaiting = (fn: RequestEvent): void => void waitingListeners.push(fn)
export const onWorkerRequestRead = (fn: RequestEvent): void => void readListeners.push(fn)
export const onWorkerRequestLost = (fn: RequestEvent): void => void lostListeners.push(fn)

const call = <A extends unknown[]>(list: ((...a: A) => void)[], ...a: A): void => {
  for (const fn of list) {
    try {
      fn(...a)
    } catch {
      // A listener's problem never stops the outbox.
    }
  }
}

const threadIdsOf = (row: OutboxRowFacts): string[] =>
  Array.isArray(row.options?.threadCheck) ? (row.options!.threadCheck as unknown[]).filter((x): x is string => typeof x === 'string') : []
const requestOf = (row: OutboxRowFacts): string | null => (typeof row.options?.workerRequest === 'string' ? row.options.workerRequest : null)

// claudeDispatchCore deps, shared by both outboxes.
export function outboxExpired(row: OutboxRowFacts): void {
  const ids = threadIdsOf(row)
  if (ids.length) call(expiredListeners, row.project, ids)
}
export function outboxHeld(row: OutboxRowFacts, why: string): void {
  const id = requestOf(row)
  if (id) call(waitingListeners, row.project, id, why)
}
export function outboxDelivered(row: OutboxRowFacts): void {
  const id = requestOf(row)
  if (id) call(readListeners, row.project, id)
}
export function outboxLost(row: OutboxRowFacts, why: string): void {
  const id = requestOf(row)
  if (id) call(lostListeners, row.project, id, why)
}
