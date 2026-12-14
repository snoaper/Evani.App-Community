// Claude's wrapper-level user_message_uuid(s) identify consumed inputs. Queue
// depth alone cannot: input sent just before a result may not have reached the
// CLI when it emitted that result. Never expire all pending messages at idle.
export interface SentReplyState {
  editInputs?: Map<string, string>
  editPending?: Set<string>
  editPrimary?: string
  editConsumed?: Set<string>
  editStamped?: boolean
  // Requests with no message of their own in the conversation (a card answer or a scheduled run saved as a request,
  // promptEngineer.ts): attached to the turn, read once the orchestrator's next model call starts, finished when that
  // turn ends (attachToTurn). Before this they never got their "reply finished" mark, so once their helpers' records
  // aged out of the saved list they sat in Pending action as "worker history unavailable" (owner's report 2026-11-11).
  turnAttached?: Set<string>
  turnRead?: Set<string>
}
// type/event: the SDK frame's own (an 'assistant' frame, or a 'stream_event' message_start, is a model call starting).
export interface ReplyFrame { parent_tool_use_id?: string | null; user_message_uuid?: string; user_message_uuids?: string[]; type?: string; event?: { type?: string } }
export interface SentInputContext { before: any[]; after: any[] }
export function sentInputContext(message: any[], payload: any[]): SentInputContext {
  const owned = new Set(payload)
  const first = message.findIndex((b) => owned.has(b))
  return { before: first < 0 ? [] : message.slice(0, first), after: message.slice(Math.max(0, first)).filter((b) => !owned.has(b)) }
}
export function revisedSentInput(context: SentInputContext | undefined, payload: any[]): any[] {
  return [...(context?.before ?? []), ...payload, ...(context?.after ?? [])]
}
export function observeSentReply(state: SentReplyState, frame: ReplyFrame): string[] {
  if (frame.parent_tool_use_id) return []
  // The orchestrator's own model call started: what was attached to the turn before it is now read by it.
  if (frame.type === 'assistant' || (frame.type === 'stream_event' && frame.event?.type === 'message_start')) noteTurnModelCall(state)
  const ids = [...(frame.user_message_uuids ?? []), ...(frame.user_message_uuid ? [frame.user_message_uuid] : [])]
  if (!ids.length) return []
  state.editStamped = true
  const originals = new Set<string>()
  for (const id of ids) {
    const original = state.editInputs?.get(id)
    if (original) { (state.editConsumed ??= new Set()).add(id); originals.add(original) }
  }
  return [...originals]
}
// A request made while the orchestrator works (or between its turns) that has no message of its own: it is
// answered by the first turn that ends after the orchestrator has read it (noteTurnModelCall).
export function attachToTurn(state: SentReplyState, id: string): void {
  if (!state.turnRead?.has(id)) (state.turnAttached ??= new Set()).add(id)
}
// A model call of the orchestrator's started: what was attached before it is now read by this turn.
export function noteTurnModelCall(state: SentReplyState): void {
  if (!state.turnAttached?.size) return
  for (const id of state.turnAttached) (state.turnRead ??= new Set()).add(id)
  state.turnAttached = undefined
}
// The attached requests this turn's end answers. `all`: a runtime that reports no model calls (an OpenAI or own-model
// conversation's turn end) answers the ones still waiting too.
export function takeTurnRequests(state: SentReplyState, all = false): string[] {
  const out = [...(state.turnRead ?? []), ...(all ? state.turnAttached ?? [] : [])]
  state.turnRead = undefined
  if (all) state.turnAttached = undefined
  return [...new Set(out)]
}
export function finishSentReply(state: SentReplyState, frame: ReplyFrame): { finished: string[]; unlinked: string[] } {
  observeSentReply(state, frame)
  const consumed = state.editConsumed ?? new Set<string>()
  // Older producers can still identify the first idle send locally. Later
  // ambiguous sends wait for a stamped reply; they never borrow another turn.
  if (!state.editStamped && state.editPrimary && state.editInputs?.has(state.editPrimary)) consumed.add(state.editPrimary)
  const finished = new Set<string>()
  for (const id of consumed) {
    const original = state.editInputs?.get(id)
    if (original) finished.add(original)
    state.editInputs?.delete(id)
  }
  const remaining = new Set(state.editInputs?.values() ?? [])
  for (const id of remaining) finished.delete(id)
  for (const id of finished) state.editPending?.delete(id)
  for (const id of takeTurnRequests(state)) finished.add(id)
  const unlinked = !state.editStamped ? [...remaining] : []
  state.editPrimary = undefined; state.editConsumed = undefined; state.editStamped = false
  return { finished: [...finished], unlinked }
}
