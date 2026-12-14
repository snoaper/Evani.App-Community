// One chat's automatic retries when its engine doesn't answer (REPO-46; the words and timings: shared/chatRetry.ts).
// Everything it touches is passed in, so tests run it with fake engines (tests/chatRetry.test.mjs); chat.ts wires it
// to Claude Code and to Codex.
//
//   failed(cause)  the engine didn't answer in time, or stopped before it answered: the stalled engine is retired
//                  (messages kept, see below), and the next try is scheduled. Tries never stop by themselves.
//   answered()     it answered: the line clears and the turn carries on.
//   stop()         the owner's Stop: no more tries, the stalled engine is retired, and nothing starts again by itself.
//   tryNow()       the owner sent something while it waited: the next try starts now (his sends are never held back).
//
// Never twice: a retry never re-sends a message itself. Retiring the stalled engine hands its messages back to where
// they wait: the send queue (claudeDispatchCore.ts) checks the conversation's transcript for each one it had sent
// and sends again only what the engine never received; messages that never left Evani.App are carried to the next
// start. While a retry is on, the chat counts as starting, so nothing is sent into an engine that isn't answering.
// Never a move to another account, model or provider, and never a usage-accounting or repair-ladder step: a try is
// the same conversation started again on the same account.

import { OFFLINE_RECHECK_MS, retryDelay, usageWait, type ChatRetryCause, type ChatRetryView } from '../shared/chatRetry'

export interface ChatRetryDeps {
  engine: string // 'Claude Code' or 'Codex'
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  // false: this PC has no internet; null: can't tell (counts as online).
  online: () => Promise<boolean | null>
  // The account's limit for this chat is used up: when it resets, and which limit; null: it has room (or unknown).
  usage: () => { resetsAt?: number; limit?: string } | null
  retire: () => void // stop the stalled engine; its messages wait (never dropped, never sent twice)
  start: () => void | Promise<void> // start it again: the same conversation, on the same account and model
  show: (view: ChatRetryView | null) => void
  stopped?: () => void // after the owner's Stop
  log?: (line: string) => void
}

export interface ChatRetry {
  failed(cause: Extract<ChatRetryCause, 'no-answer' | 'crashed'>): void
  answered(): void
  end(): void // ended for another reason (a sign-in problem, the chat stopped or closed): no more tries, nothing retired
  stop(): boolean
  tryNow(): boolean
  active(): boolean
  view(): ChatRetryView | null
}

export function createChatRetry(d: ChatRetryDeps): ChatRetry {
  const now = d.now ?? Date.now
  const setTimer = d.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); (t as { unref?: () => void }).unref?.(); return t })
  const clearTimer = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  let state: (ChatRetryView & { timer?: unknown; lastCause: Extract<ChatRetryCause, 'no-answer' | 'crashed'> }) | null = null
  let epoch = 0 // bumps on answered/stop, so a check still running from before does nothing
  const publish = () => d.show(state ? view()! : null)
  function view(): ChatRetryView | null {
    if (!state) return null
    const { timer: _t, lastCause: _c, ...v } = state
    return { ...v }
  }
  function schedule(delay: number): void {
    if (!state) return
    if (state.timer !== undefined) clearTimer(state.timer)
    state.phase = 'waiting'
    state.nextAt = now() + delay
    const mine = epoch
    state.timer = setTimer(() => { if (mine === epoch) void attempt() }, delay)
    publish()
  }
  // `owner`: the owner sent something: this try goes ahead even past a used-up limit (his sends are never held back).
  async function attempt(owner = false): Promise<void> {
    if (!state) return
    const mine = epoch
    state.timer = undefined
    state.count += 1
    state.phase = 'trying'
    state.nextAt = undefined
    // A used-up account: wait for its reset, starting nothing (never hammering the limit).
    const used = owner ? null : d.usage()
    if (used) {
      Object.assign(state, { cause: 'usage' as const, resetsAt: used.resetsAt, limit: used.limit })
      d.log?.(`try ${state.count}: usage limit used up; waiting for its reset`)
      return schedule(usageWait(used.resetsAt, now()))
    }
    publish()
    const online = await d.online().catch(() => null)
    if (mine !== epoch || !state) return
    if (online === false) {
      state.cause = 'offline'
      d.log?.(`try ${state.count}: no internet; checking again`)
      return schedule(OFFLINE_RECHECK_MS)
    }
    state.cause = state.lastCause
    delete state.resetsAt
    delete state.limit
    publish()
    d.log?.(`try ${state.count}: starting ${d.engine} again`)
    try { await d.start() } catch (e) {
      d.log?.(`try ${state.count}: the start failed: ${(e as Error).message}`)
      if (mine === epoch && state) schedule(retryDelay(state.count))
    }
  }
  return {
    failed(cause) {
      if (!state) state = { count: 0, phase: 'waiting', cause, lastCause: cause, engine: d.engine }
      else if (state.phase === 'waiting' && state.timer !== undefined) return // already waiting: one schedule at a time
      state.cause = cause
      state.lastCause = cause
      d.log?.(`${d.engine} ${cause === 'crashed' ? 'stopped before it answered' : 'didn’t answer in time'} (tries so far: ${state.count})`)
      d.retire()
      schedule(retryDelay(state.count))
    },
    answered() {
      if (!state) return
      epoch++
      if (state.timer !== undefined) clearTimer(state.timer)
      d.log?.(`${d.engine} answered after ${state.count} ${state.count === 1 ? 'try' : 'tries'}`)
      state = null
      publish()
    },
    end() {
      if (!state) return
      epoch++
      if (state.timer !== undefined) clearTimer(state.timer)
      state = null
      publish()
    },
    stop() {
      if (!state) return false
      epoch++
      if (state.timer !== undefined) clearTimer(state.timer)
      d.log?.(`the owner stopped the retries after ${state.count} ${state.count === 1 ? 'try' : 'tries'}`)
      state = null
      d.retire()
      publish()
      d.stopped?.()
      return true
    },
    tryNow() {
      if (!state || state.phase !== 'waiting') return false
      if (state.timer !== undefined) clearTimer(state.timer)
      state.timer = undefined
      void attempt(true)
      return true
    },
    active: () => !!state,
    view
  }
}
