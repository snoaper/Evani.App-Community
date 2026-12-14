// Has a hand-over's notice really reached its orchestrator? Its thread reads "handed on to the orchestrator" only
// once it has (main/workerEndCore.ts); the outboxes that carry it say so (main/claudeDispatchCore.ts, used for
// Claude and OpenAI orchestrators alike). 'waiting': kept on disk until it is read, through a stop, a restart or
// a move. 'lost': it can't be sent (its project is gone, or Evani.App can't tell whether it arrived).
export type HandoverNoticeState = 'waiting' | 'delivered' | 'lost'
export type HandoverNoticeListener = (projectId: string, runId: string, state: HandoverNoticeState, why?: string) => void

const states = new Map<string, HandoverNoticeState>()
const listeners = new Set<HandoverNoticeListener>()
const key = (projectId: string, runId: string) => `${projectId}\n${runId}`

// The outboxes' saved rows, read once on first use (after a restart a notice still on disk is 'waiting' before the
// start-up pass asks; reading settings at import time would be too early).
const seeds: Array<() => Array<{ projectId: string; runId: string }>> = []
export function setHandoverNoticeSeed(fn: () => Array<{ projectId: string; runId: string }>): void { seeds.push(fn) }
function seeded(): void {
  for (const fn of seeds.splice(0)) {
    try { for (const n of fn()) if (!states.has(key(n.projectId, n.runId))) states.set(key(n.projectId, n.runId), 'waiting') } catch { /* no saved rows */ }
  }
}
export function handoverNoticeOf(projectId: string, runId: string): HandoverNoticeState | undefined {
  seeded()
  return states.get(key(projectId, runId))
}
export function noteHandoverNotice(projectId: string, runId: string, state: HandoverNoticeState, why?: string): void {
  seeded()
  if (states.get(key(projectId, runId)) === state) return
  states.set(key(projectId, runId), state)
  for (const listener of [...listeners]) {
    try { listener(projectId, runId, state, why) } catch { /* a listener's problem never loses the notice */ }
  }
}
export function onHandoverNotice(listener: HandoverNoticeListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
// Tests only: a clean slate.
export function resetHandoverNotices(): void { states.clear(); listeners.clear(); seeds.length = 0 }
