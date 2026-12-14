// The support desk between a project's workers and its orchestrator (docs/ask-orchestrator.md).
//
// A worker's ask_orchestrator request is queued and sent to the orchestrator one at a time, when it
// is free (never mid-turn). The orchestrator answers with answer_worker; the answer goes back into
// the worker's waiting call, or (when it isn't waiting) with its next step, through the PreToolUse
// hook (takeReplies). A wait is a promise and a timer: no model calls, nothing used while it waits.
//
// Who calls is never taken from the tool's arguments: the PreToolUse hook notes each call's
// tool_use_id with its agent_id (callers), and a call the desk can't place is refused.
//
// Electron-free: the wiring (askOrchestrator.ts) gives it the clock, the orchestrator's state, the
// way to send and the thread timeline. Tests: tests/askOrchestrator.test.mjs.

import {
  ANSWER_WORKER_FULL_NAME,
  ASK_ORCHESTRATOR_FULL_NAME,
  CANCELLED,
  GAVE_UP,
  ONLY_ORCHESTRATOR_ANSWERS,
  ORCHESTRATOR_CANNOT_ASK,
  ORCH_LIMITS,
  UNKNOWN_CALLER,
  URGENCIES,
  WAIT_ENDED_EARLY,
  answerText,
  carriedOnReply,
  clipText,
  endedRequestMessage,
  endedRequestShown,
  finishedBeforeReply,
  heldNotice,
  keptForCarrier,
  noAnswerYet,
  requestMessage,
  requestShown,
  sentText,
  type OrchestratorRequestEntry,
  type OrchestratorRequestOutcome,
  type OrchestratorUrgency
} from '../shared/askOrchestrator'
import { APPROVAL_NOT_YOURS, APPROVAL_WITH_USER, NO_OWNER_APPROVAL, UNCLEAR_ALREADY_WITH_USER, approvalReply } from '../shared/unclearQuestion'
import type { CardTie } from './unclearRoute'

export type DeskResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const text = (t: string, isError = false): DeskResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export interface DeskRun {
  title: string
  worker: string
  ended: boolean
  handedOver?: boolean // its job goes on with a fresh worker (memory, a worker switch): its requests wait for that one
}

export interface DeskDeps {
  now(): number
  later(ms: number, fn: () => void): () => void // returns cancel
  idle(projectId: string): boolean // the orchestrator could take a message now
  // `id`: the request's id, for the outbox to report back by (outbox.waiting / read / lost).
  send(projectId: string, runId: string, text: string, shown: string, id: string): Promise<void> | void // may throw: held, kept queued
  // A request whose worker ended before it was sent goes to the orchestrator as a note (no hold of the ended run's own;
  // may throw: held, kept queued). Left out: such a request is dropped, as before (noted on its thread).
  sendEnded?(projectId: string, runId: string, text: string, shown: string, id: string): Promise<void> | void
  run(projectId: string, runId: string): DeskRun | null
  record(projectId: string, runId: string, entries: OrchestratorRequestEntry[]): void
  audit(line: Record<string, unknown>): void
  newId(): string
  // The running worker that carries an ended (or handed-over) worker's job on: its thread's latest
  // worker (threadOf, src/shared/threadChain.ts). Null: none has started. Left out: no hand-ons.
  successor?(projectId: string, runId: string): string | null
  // Something worth saving changed (requests and unread answers survive a restart: snapshot/load). Left out: memory only.
  changed?(): void
  // Where an ended worker's work went, in one plain sentence (its thread, its report), for an answer that came too late.
  afterEnd?(projectId: string, runId: string): string | null
}

// What became of a helper's unclear question that Evani.App passed to the orchestrator (askUnclear).
export type UnclearRoute = { kind: 'answered'; text: string; owner?: boolean } | { kind: 'none'; why: 'ended' | 'timeout' | 'cancelled' | 'released' }
// What survives a restart: every request with all its fields (a field a newer or sister version added is kept), minus
// the live parts (a waiting call, a timer). Unread answers, by worker.
export interface SavedDesk { version: 1; reqs: Array<Record<string, unknown>>; pending: Record<string, string[]> }

interface Req {
  id: string
  projectId: string
  runId: string
  worker: string
  title: string
  urgency: OrchestratorUrgency
  message: string
  key: string
  at: number
  codex: boolean
  sentAt?: number // handed to the orchestrator's outbox
  readAt?: number // the orchestrator's turn took it in (outbox: read)
  answer?: string
  answeredAt?: number
  tries: number
  outcome?: OrchestratorRequestOutcome
  waiters: Set<(t: string) => void>
  held?: string // why the last send was held
  holds?: number
  heldTold?: string // the hold its (live) worker was last told about (heldNotice), once per reason
  afterEnd?: boolean // its worker ended before it was sent: it goes to the orchestrator as a note (sendEnded)
  parked?: () => void // waits for the worker carrying its handed-over worker's job on (cancels the give-up timer)
  unclear?: { approval: boolean } // filed by Evani.App: the helper's question was still unclear after its tries (ASK-17)
  closed?: boolean // no answer in time: it went to the owner's card instead, so a late answer is not sent
  card?: string // the orchestrator's card raised FOR this question (ask_user request_id): only its answer counts
  stopTimer?: () => void // askUnclear's wait: stopped once the question is with the user on that card
  ownerReply?: { text: string; owner: boolean } // what Evani.App passes on from that card, word for word
  // Asked by a worker that handed its job over: who asked, and its question. Its answer reaches the worker carrying the
  // job on labelled as the answer to the previous worker's question (src/shared/carriedOn.ts, done-when 4).
  from?: { worker: string; question: string }
}

const MAX_KEPT = 200 // requests remembered per project (oldest settled ones go first)
const PARK_MS = 2 * 60 * 60_000 // a handed-over worker's request waits this long for the worker carrying it on
const RETRY_MIN_MS = 30_000 // a held send is tried again after this, doubling ...
const RETRY_MAX_MS = 15 * 60_000 // ... up to this (a timer only: no model calls)
export const AFTER_END_MAX_MS = 6 * 60 * 60_000 // a request that outlived its worker is tried this long, then noted on its thread as not sent

const keyOf = (message: string) => message.replace(/\s+/g, ' ').trim().toLowerCase()
const rank: Record<OrchestratorUrgency, number> = { high: 0, normal: 1, low: 2 }

// The agent behind a call, from the PreToolUse hook. Unknown: null (never "the orchestrator").
export function createOrchestratorCallers(max = 200) {
  const tools = [ASK_ORCHESTRATOR_FULL_NAME, ANSWER_WORKER_FULL_NAME]
  const callers = new Map<string, { projectId: string; agentId: string }>()
  return {
    note(projectId: string, input: any): void {
      if (!input?.tool_use_id || !tools.includes(String(input.tool_name))) return
      callers.set(String(input.tool_use_id), { projectId, agentId: input.agent_id ? String(input.agent_id) : 'orchestrator' })
      while (callers.size > max) callers.delete(callers.keys().next().value!)
    },
    who(projectId: string, toolUseId: unknown): string | null {
      if (typeof toolUseId !== 'string') return null
      const c = callers.get(toolUseId)
      if (!c || c.projectId !== projectId) return null
      callers.delete(toolUseId)
      return c.agentId
    }
  }
}

export function createOrchestratorDesk(deps: DeskDeps) {
  const reqs = new Map<string, Req[]>() // project -> its requests, oldest first
  const pending = new Map<string, string[]>() // project:run -> answered request ids not yet read
  const notices = new Map<string, string[]>() // project:run -> plain notes for its next step (a request held: heldNotice)
  const sending = new Set<string>()
  const retries = new Map<string, () => void>() // project -> its timer to try a held send again
  const pk = (projectId: string, runId: string) => `${projectId}:${runId}`

  const listOf = (projectId: string): Req[] => {
    let l = reqs.get(projectId)
    if (!l) reqs.set(projectId, (l = []))
    return l
  }
  const find = (projectId: string, id: string) => reqs.get(projectId)?.find((r) => r.id === id)

  const entryOf = (r: Req): OrchestratorRequestEntry => ({
    id: r.id,
    at: r.at,
    urgency: r.urgency,
    message: clipText(r.message, ORCH_LIMITS.entryTextMax),
    ...(r.sentAt ? { sentAt: r.sentAt } : {}),
    ...(r.waiters.size ? { waiting: true } : {}),
    ...(r.tries ? { tries: r.tries } : {}),
    ...(r.answer !== undefined ? { answer: clipText(r.answer, ORCH_LIMITS.entryTextMax) } : {}),
    ...(r.answeredAt ? { answeredAt: r.answeredAt } : {}),
    ...(r.outcome ? { outcome: r.outcome } : {}),
    // Held before it went, or waiting in the orchestrator's outbox (outbox.waiting) until its turn reads it.
    ...(r.held && !r.readAt && !r.outcome ? { held: clipText(r.held, 120) } : {}),
    ...(r.afterEnd ? { afterEnd: true } : {})
  })

  function record(projectId: string, runId: string): void {
    changed()
    const mine = listOf(projectId).filter((r) => r.runId === runId).slice(-ORCH_LIMITS.entriesKept)
    try {
      deps.record(projectId, runId, mine.map(entryOf))
    } catch {
      // The timeline is a view; the request still goes.
    }
  }

  // Saved soon after every change (the wiring decides when: askOrchestrator.ts).
  function changed(): void {
    try { deps.changed?.() } catch { /* saving is best effort; the request still goes */ }
  }

  function audit(event: string, r: Req, extra: Record<string, unknown> = {}): void {
    changed()
    try {
      // Ids, urgency and lengths only: never the words.
      deps.audit({ at: deps.now(), event, projectId: r.projectId, runId: r.runId, id: r.id, urgency: r.urgency, length: r.message.length, ...extra })
    } catch {
      // Logging never stops a request.
    }
  }

  function trim(projectId: string): void {
    const l = listOf(projectId)
    while (l.length > MAX_KEPT) {
      const i = l.findIndex((r) => r.outcome && !r.waiters.size)
      l.splice(i >= 0 ? i : 0, 1)
    }
  }

  function addPending(r: Req): void {
    const k = pk(r.projectId, r.runId)
    const ids = pending.get(k) ?? []
    if (!ids.includes(r.id)) ids.push(r.id)
    pending.set(k, ids)
  }

  function dropPending(r: Req): void {
    const k = pk(r.projectId, r.runId)
    const ids = (pending.get(k) ?? []).filter((id) => id !== r.id)
    if (ids.length) pending.set(k, ids)
    else pending.delete(k)
  }

  const unread = (r: Req): boolean => r.outcome === 'answered' && (pending.get(pk(r.projectId, r.runId)) ?? []).includes(r.id)
  // Not settled yet: unsent, or answered and not read.
  const open = (r: Req): boolean => (!r.sentAt && !r.outcome) || unread(r)

  // The running worker carrying an ended (or handed-over) worker's job on, or null.
  function carrierOf(projectId: string, runId: string): string | null {
    try {
      const to = deps.successor?.(projectId, runId) ?? null
      if (!to || to === runId) return null
      const run = deps.run(projectId, to)
      return run && !run.ended ? to : null
    } catch {
      return null
    }
  }

  // An ended worker's request that no one carries on: an unsent one goes, an unread answer is noted.
  function settleEnded(r: Req): boolean {
    if (!r.sentAt && !r.outcome) {
      // Never dropped unread (2026-11-19, Holy Hell column 28: a helper's request about a second author was held, then
      // dropped the moment its helper ended): it still goes to the orchestrator, as a note.
      if (keepAfterEnd(r)) return true
      r.outcome = 'dropped'
      audit('dropped', r)
      return true
    }
    if (unread(r)) {
      dropPending(r)
      r.outcome = 'worker-finished'
      audit('worker-finished', r)
      return true
    }
    return false
  }

  // An unsent request of an ended worker that no one carries on goes to the orchestrator as a note (sendEnded), unless
  // the wiring has no such way. True: kept for it.
  function keepAfterEnd(r: Req): boolean {
    if (!deps.sendEnded) return false
    if (!r.afterEnd) {
      r.afterEnd = true
      audit('after-end', r)
    }
    return true
  }

  // A live worker whose request is held is told so plainly with its next step (once per reason), never left believing it
  // reached the orchestrator.
  function tellHeld(r: Req): void {
    if (r.afterEnd || !r.held || r.heldTold === r.held) return
    const run = deps.run(r.projectId, r.runId)
    if (!run || run.ended) return
    r.heldTold = r.held
    const k = pk(r.projectId, r.runId)
    notices.set(k, [...(notices.get(k) ?? []).filter((t) => !t.includes(r.id)), heldNotice(r.id, r.held)].slice(-5))
    audit('held-told', r)
  }

  // The request moves to the worker carrying its worker's job on: that one gets the answer (with its
  // next step, or when it asks about the request), and an unsent one goes to the orchestrator in its name.
  function rehome(r: Req, to: string, codex?: boolean): void {
    const from = r.runId
    const wasUnread = unread(r)
    if (wasUnread) dropPending(r)
    r.parked?.()
    r.parked = undefined
    if (!r.from) r.from = { worker: r.worker, question: r.message }
    r.runId = to
    const run = deps.run(r.projectId, to)
    if (run) {
      r.worker = run.worker
      r.title = run.title
    }
    if (codex !== undefined) r.codex = codex
    if (wasUnread) addPending(r)
    audit('handed-on', r, { from })
    record(r.projectId, from)
    record(r.projectId, to)
  }

  // A handed-over worker's open request waits for the worker that carries the job on (adopt), for
  // PARK_MS at most; then it settles as for any ended worker. A timer only: no model calls.
  function park(r: Req): void {
    if (r.parked) return
    const { projectId, id } = r
    audit('parked', r)
    r.parked = deps.later(PARK_MS, () => {
      const x = find(projectId, id)
      if (!x?.parked) return
      x.parked = undefined
      if (settleEnded(x)) record(projectId, x.runId)
    })
  }

  // A worker carrying an earlier worker's job on takes up that worker's parked requests.
  function adopt(projectId: string, runId: string, codex?: boolean): void {
    const l = reqs.get(projectId)
    if (!l?.some((r) => r.parked && r.runId !== runId)) return
    const carriers = new Map<string, string | null>()
    let unsent = false
    for (const r of l) {
      if (!r.parked || r.runId === runId) continue
      if (!carriers.has(r.runId)) carriers.set(r.runId, carrierOf(projectId, r.runId))
      if (carriers.get(r.runId) !== runId) continue
      rehome(r, runId, codex)
      if (!r.sentAt && !r.outcome) unsent = true
    }
    if (unsent) void pump(projectId)
  }

  // A held send is tried again later (doubling, capped); the orchestrator becoming free also tries.
  function retryLater(projectId: string, holds: number): void {
    if (retries.has(projectId)) return
    const ms = Math.min(RETRY_MIN_MS * 2 ** Math.max(holds - 1, 0), RETRY_MAX_MS)
    retries.set(
      projectId,
      deps.later(ms, () => {
        retries.delete(projectId)
        void pump(projectId)
      })
    )
  }

  // One wait=true call: the answer, "no answer yet", the 3-try limit, Cancelled or released.
  function waitFor(r: Req, signal?: AbortSignal): Promise<DeskResult> {
    return new Promise((resolve) => {
      let done = false
      let cancelTimer = () => {}
      const finish = (t: string) => {
        if (done) return
        done = true
        r.waiters.delete(waiter)
        cancelTimer()
        signal?.removeEventListener('abort', onAbort)
        record(r.projectId, r.runId)
        resolve(text(t))
      }
      const waiter = (t: string) => finish(t)
      const onAbort = () => {
        audit('cancelled', r)
        finish(CANCELLED)
      }
      if (signal?.aborted) return resolve(text(CANCELLED))
      r.waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      cancelTimer = deps.later(ORCH_LIMITS.waitMs, () => {
        if (done) return
        r.tries++
        if (r.tries >= ORCH_LIMITS.tries && !r.answeredAt) r.outcome = 'no-answer'
        audit('no-answer', r, { tries: r.tries })
        finish(r.tries >= ORCH_LIMITS.tries ? GAVE_UP : noAnswerYet(r.id, r.tries))
      })
      record(r.projectId, r.runId)
    })
  }

  // The answer as the worker reads it (it read it: delivered).
  function takeAnswer(r: Req): string {
    dropPending(r)
    r.outcome = 'delivered'
    audit('delivered', r)
    return r.ownerReply ? r.ownerReply.text : answerText(r.id, r.answer ?? '', r.from)
  }

  // An answer is in (r.answer or r.ownerReply set): to the waiting call, the worker carrying its job on, or its next step.
  function deliver(projectId: string, r: Req): DeskResult {
    r.answeredAt = deps.now()
    r.outcome = 'answered'
    if (!r.sentAt) r.sentAt = r.answeredAt
    audit('answered', r, { answerLength: (r.answer ?? '').length, ...(r.ownerReply ? { card: r.card, owner: r.ownerReply.owner } : {}) })
    if (r.waiters.size) {
      const t = takeAnswer(r)
      for (const w of [...r.waiters]) w(t)
      record(projectId, r.runId)
      return text(`Delivered to ${clipText(r.worker, 40) || 'the worker'}; it was waiting for it.`)
    }
    const run = deps.run(projectId, r.runId)
    if (!run || run.ended) {
      // Its job goes on with a fresh worker: the answer goes to that one, or waits for it to start.
      const from = r.worker
      const to = carrierOf(projectId, r.runId)
      if (to) {
        addPending(r)
        rehome(r, to)
        return text(carriedOnReply(from, r.worker, r.id))
      }
      if (run?.handedOver) {
        addPending(r)
        park(r)
        record(projectId, r.runId)
        return text(keptForCarrier(from, r.id))
      }
      r.outcome = 'worker-finished'
      audit('worker-finished', r)
      record(projectId, r.runId)
      let went: string | null = null
      try { went = deps.afterEnd?.(projectId, r.runId) ?? null } catch { went = null }
      return text(went ? `${finishedBeforeReply(r.worker, r.id)} ${went}` : finishedBeforeReply(r.worker, r.id))
    }
    addPending(r)
    record(projectId, r.runId)
    return text(r.codex
      ? `Saved for ${clipText(r.worker, 40) || 'the worker'}; it gets it when it next asks about request ${r.id}.`
      : `Saved for ${clipText(r.worker, 40) || 'the worker'}; it gets the answer with its next step.`)
  }

  // ASK-17: the orchestrator's ask_user card tied to one unclear question by its request_id. Only that card's
  // answer goes back, and it goes as the user's own words (or, for an approval the user didn't answer
  // themselves, as "no approval"); an answer on any other card unlocks nothing.
  const tie: CardTie = {
    check(projectId, id) {
      const r = find(projectId, id)
      if (!r) return undefined
      if (!r.unclear) return 'ask_user’s request_id is only for a helper question Evani.App passed to you as unclear (ASK-17); answer this request with answer_worker.'
      if (r.closed || r.answeredAt || r.outcome) return 'That question is already settled, so no card is needed for it.'
      if (r.card) return 'A card for that question is already with the user; their answer goes to the helper by itself.'
      return null
    },
    opened(projectId, id, cardId) {
      const r = find(projectId, id)
      if (!r || !r.unclear || r.card || r.answeredAt || r.closed) return
      r.card = cardId
      r.stopTimer?.()
      audit('card', r, { card: cardId })
    },
    closed(projectId, id, cardId, reply) {
      const r = find(projectId, id)
      if (!r || r.card !== cardId || r.answeredAt) return
      const approval = !!r.unclear?.approval
      r.ownerReply = approval && !reply.owner ? { text: NO_OWNER_APPROVAL, owner: false } : { text: reply.tool, owner: reply.owner }
      r.answer = r.ownerReply.owner ? '(the user’s own answer on the card)' : '(the card closed without the user’s own answer)'
      deliver(projectId, r)
    }
  }

  async function pump(projectId: string): Promise<void> {
    if (sending.has(projectId)) return
    const l = reqs.get(projectId)
    if (!l) return
    let queued = l.filter((r) => !r.sentAt && !r.outcome)
    // A worker that has ended: its unsent requests go to the worker carrying its job on, wait for
    // that one (handed over, not started yet), or go.
    for (const r of queued) {
      if (r.parked) continue
      if (r.afterEnd) {
        // Tried for hours and never delivered: noted on its thread as not sent (never silently: the thread says so).
        if (deps.now() - r.at > AFTER_END_MAX_MS) {
          r.outcome = 'dropped'
          audit('dropped', r, { why: r.held ?? 'not delivered in time', afterEnd: true })
          record(projectId, r.runId)
        }
        continue
      }
      const run = deps.run(projectId, r.runId)
      if (run && !run.ended) continue
      const to = carrierOf(projectId, r.runId)
      if (to) rehome(r, to)
      else if (run?.handedOver) park(r)
      else if (keepAfterEnd(r)) record(projectId, r.runId)
      else {
        r.outcome = 'dropped'
        audit('dropped', r)
        record(projectId, r.runId)
      }
    }
    queued = queued.filter((r) => !r.outcome && !r.parked).sort((a, b) => rank[a.urgency] - rank[b.urgency] || a.at - b.at)
    if (!queued.length) return
    let free = false
    try {
      free = deps.idle(projectId)
    } catch {
      free = false
    }
    if (!free) return
    sending.add(projectId)
    let holds = 0
    try {
      // One goes; a held one (its worker paused, a usage pause, a question of yours ...) lets the next
      // try, so one paused worker's request never holds up the others'.
      for (const next of queued) {
        try {
          const facts = { id: next.id, worker: next.worker, title: next.title, runId: next.runId, urgency: next.urgency, message: next.message }
          if (next.afterEnd && deps.sendEnded) await deps.sendEnded(projectId, next.runId, endedRequestMessage(facts), endedRequestShown(facts), next.id)
          else await deps.send(projectId, next.runId, requestMessage(facts), requestShown(facts), next.id)
          next.sentAt = deps.now()
          next.held = undefined
          audit('sent', next, next.afterEnd ? { afterEnd: true } : {})
          record(projectId, next.runId)
          break
        } catch (e) {
          // It stays queued, the thread shows why, and it is tried again at the orchestrator's next
          // free moment or on a timer, whichever is first.
          next.held = clipText(String((e as Error)?.message ?? e), 120) || 'held'
          next.holds = (next.holds ?? 0) + 1
          holds = Math.max(holds, next.holds)
          audit('held', next, { why: next.held, holds: next.holds })
          tellHeld(next)
          record(projectId, next.runId)
        }
      }
    } finally {
      sending.delete(projectId)
    }
    if (holds) retryLater(projectId, holds)
  }

  // What the orchestrator's outbox reports about a request it was handed (outboxEvents.ts). Before 2026-11-20 "sent"
  // meant only "queued in the outbox", and req-b1da9edf sat there 3 hours behind the orchestrator's own open question
  // while its helper believed it had arrived.
  const unsettled = (r: Req | undefined): r is Req => !!r && !r.answeredAt && (!r.outcome || r.outcome === 'no-answer')
  const outbox = {
    // It waits in the outbox for a reason the helper can't see: its live helper is told plainly (once per reason).
    waiting(projectId: string, id: string, why: string): void {
      const r = find(projectId, id)
      if (!unsettled(r) || r.readAt) return
      r.held = clipText(why, 120) || 'held'
      audit('waiting', r, { why: r.held })
      tellHeld(r)
      record(projectId, r.runId)
    },
    // The orchestrator's turn really took it in.
    read(projectId: string, id: string): void {
      const r = find(projectId, id)
      if (!r || r.readAt) return
      r.readAt = deps.now()
      if (!r.answeredAt) r.held = undefined
      audit('read', r, { afterSentMs: r.sentAt ? r.readAt - r.sentAt : null })
      record(projectId, r.runId)
    },
    // Lost on the way (the outbox gave up on it, or can't tell whether it was read): never left there. It is queued again
    // (a second copy is better than a lost question) and its live helper is told plainly.
    lost(projectId: string, id: string, why: string): void {
      const r = find(projectId, id)
      if (!unsettled(r) || r.readAt) return
      r.sentAt = undefined
      r.held = clipText(`it may not have reached the orchestrator: ${why}`, 120)
      r.holds = (r.holds ?? 0) + 1
      audit('requeued', r, { why: clipText(why, 120) })
      tellHeld(r)
      record(projectId, r.runId)
      retryLater(projectId, r.holds)
    }
  }

  return {
    outbox,
    // ask_orchestrator. callerId: from the hook (null: unknown). codex: a Codex run, which can't be
    // sent a message while it works, so it always waits.
    async ask(projectId: string, callerId: string | null, args: unknown, o: { codex?: boolean; signal?: AbortSignal } = {}): Promise<DeskResult> {
      if (callerId === null) return text(UNKNOWN_CALLER, true)
      if (callerId === 'orchestrator') return text(ORCHESTRATOR_CANNOT_ASK, true)
      const run = deps.run(projectId, callerId)
      if (!run || run.ended) return text('That worker is no longer running, so the request was not sent.', true)
      const a = (args ?? {}) as { message?: unknown; urgency?: unknown; wait?: unknown; request_id?: unknown }
      const wait = a.wait === true || !!o.codex
      const message = typeof a.message === 'string' ? a.message.trim() : ''
      if (message.length > ORCH_LIMITS.messageMax) return text(`The message is too long; keep it under ${ORCH_LIMITS.messageMax} characters.`, true)
      const urgency: OrchestratorUrgency = URGENCIES.includes(a.urgency as OrchestratorUrgency) ? (a.urgency as OrchestratorUrgency) : 'normal'
      const now = deps.now()
      // A worker carrying an earlier worker's job on takes up its waiting requests first (dedupe sees them).
      adopt(projectId, callerId, !!o.codex)
      let r: Req | undefined
      let reused = false
      if (typeof a.request_id === 'string' && a.request_id.trim()) {
        r = find(projectId, a.request_id.trim())
        // A request of the worker whose job this one carries on (its handoff note named it) is its own now.
        if (r && r.runId !== callerId && carrierOf(projectId, r.runId) === callerId) {
          rehome(r, callerId, !!o.codex)
          if (r.outcome === 'dropped') {
            r.outcome = undefined // never reached the orchestrator: it goes now, in this worker's name
            record(projectId, callerId)
            void pump(projectId)
          }
        }
        if (!r || r.runId !== callerId) return text('No request of yours has that request_id.', true)
        reused = true
      } else {
        if (!message) return text('Say what you need in message.', true)
        const key = keyOf(message)
        // The same open request, or one answered moments ago: no second notice to the orchestrator.
        r = [...listOf(projectId)].reverse().find((x) => x.runId === callerId && x.key === key && (x.answeredAt ? now - x.answeredAt < ORCH_LIMITS.dedupeMs : !x.outcome || x.outcome === 'no-answer'))
        if (r) reused = true
        else {
          r = { id: deps.newId(), projectId, runId: callerId, worker: run.worker, title: run.title, urgency, message, key, at: now, codex: !!o.codex, tries: 0, waiters: new Set() }
          listOf(projectId).push(r)
          trim(projectId)
          audit('asked', r, { wait })
          record(projectId, callerId)
          void pump(projectId)
        }
      }
      if (r.answeredAt) return text(takeAnswer(r))
      if (!wait) {
        // Asked again while it is held: said plainly, never "already with the orchestrator".
        if (reused && r.held && !r.sentAt) {
          r.heldTold = r.held
          return text(heldNotice(r.id, r.held))
        }
        return text(reused ? `Already with the orchestrator as request ${r.id}; its answer will reach you as a message. Keep working on other parts.` : sentText(r.id))
      }
      if (r.tries >= ORCH_LIMITS.tries) return text(GAVE_UP)
      return waitFor(r, o.signal)
    },

    // ASK-17: a helper's ask_user card was still unclear after its tries. Evani.App files the question in the
    // helper's name (high urgency) and its call waits up to waitMs for the orchestrator: the answer (an answer, a
    // "Drop:", or the user's answer to the orchestrator's own card), or 'none' (the helper ended, no answer in
    // time, cancelled, Evani.App pausing), when the owner gets Evani.App's own card instead. A timer only.
    askUnclear(projectId: string, runId: string, message: string, o: { approval: boolean; waitMs: number; signal?: AbortSignal }): Promise<UnclearRoute> {
      const run = deps.run(projectId, runId)
      if (!run || run.ended || runId === 'orchestrator') return Promise.resolve({ kind: 'none', why: 'ended' })
      const r: Req = {
        id: deps.newId(), projectId, runId, worker: run.worker, title: run.title, urgency: 'high',
        message: message.length > ORCH_LIMITS.messageMax ? `${message.slice(0, ORCH_LIMITS.messageMax - 1)}…` : message,
        key: keyOf(message), at: deps.now(), codex: false, tries: 0, waiters: new Set(), unclear: { approval: o.approval }
      }
      listOf(projectId).push(r)
      trim(projectId)
      audit('asked', r, { wait: true, unclear: true, approval: o.approval })
      record(projectId, runId)
      void pump(projectId)
      return new Promise((resolve) => {
        let done = false
        let cancelTimer = () => {}
        const finish = (out: UnclearRoute) => {
          if (done) return
          done = true
          r.waiters.delete(waiter)
          cancelTimer()
          o.signal?.removeEventListener('abort', onAbort)
          if (out.kind === 'none' && !r.answeredAt) {
            r.closed = true
            r.outcome = out.why === 'cancelled' ? 'cancelled' : 'no-answer'
            audit(r.outcome, r)
          }
          record(projectId, r.runId)
          resolve(out)
        }
        const waiter = (t: string) =>
          finish(t === WAIT_ENDED_EARLY ? { kind: 'none', why: 'released' } : { kind: 'answered', text: t, ...(r.ownerReply?.owner ? { owner: true } : {}) })
        const onAbort = () => finish({ kind: 'none', why: 'cancelled' })
        if (o.signal?.aborted) return finish({ kind: 'none', why: 'cancelled' })
        r.waiters.add(waiter)
        o.signal?.addEventListener('abort', onAbort, { once: true })
        cancelTimer = deps.later(o.waitMs, () => finish({ kind: 'none', why: 'timeout' }))
        r.stopTimer = () => cancelTimer()
      })
    },

    // answer_worker. Only the orchestrator answers.
    answer(projectId: string, callerId: string | null, args: unknown): DeskResult {
      if (callerId !== 'orchestrator') return text(ONLY_ORCHESTRATOR_ANSWERS, true)
      const a = (args ?? {}) as { request_id?: unknown; answer?: unknown }
      const id = typeof a.request_id === 'string' ? a.request_id.trim() : ''
      const r = id ? find(projectId, id) : undefined
      if (!r) return text('No worker request has that request_id.', true)
      const answer = typeof a.answer === 'string' ? a.answer.trim() : ''
      if (!answer) return text('Give the answer in answer.', true)
      if (answer.length > ORCH_LIMITS.messageMax) return text(`The answer is too long; keep it under ${ORCH_LIMITS.messageMax} characters.`, true)
      if (r.closed) return text(UNCLEAR_ALREADY_WITH_USER)
      // ASK-17: an unclear approval is never the orchestrator's to answer, whatever cards the user answered: it may only
      // turn it down ("Drop: …", approvalReply: the one decision, shared with cardRestateCore.ts), and the drop the helper gets
      // says it is not the user's approval. The user's own answer reaches the helper only from the card tied to it (tie above).
      const verdict = r.unclear?.approval ? approvalReply(answer) : null
      if (verdict?.kind === 'refused') {
        audit('approval-refused', r)
        return text(r.card ? APPROVAL_WITH_USER : APPROVAL_NOT_YOURS, true)
      }
      r.answer = verdict?.kind === 'drop' ? verdict.text : answer
      return deliver(projectId, r)
    },

    // The answers a worker hasn't read yet, as one message for its next step (null: none). Marks them delivered.
    takeReplies(projectId: string, runId: string): string | null {
      adopt(projectId, runId) // answers kept for it by the worker it carries on
      const ids = pending.get(pk(projectId, runId))
      const told = notices.get(pk(projectId, runId)) ?? []
      notices.delete(pk(projectId, runId))
      if (!ids?.length) return told.length ? told.join('\n\n') : null
      const out: string[] = []
      for (const id of [...ids]) {
        const r = find(projectId, id)
        if (r?.answeredAt) out.push(takeAnswer(r))
      }
      pending.delete(pk(projectId, runId))
      record(projectId, runId)
      out.push(...told)
      return out.length ? out.join('\n\n') : null
    },

    // A worker stopped: its unread answers and unsent requests go to the worker carrying its job on,
    // wait for that one when it handed over (park), or go (each noted on its thread).
    workerEnded(projectId: string, runId: string): void {
      const mine = (reqs.get(projectId)?.filter((r) => r.runId === runId) ?? []).filter(open)
      const to = mine.length ? carrierOf(projectId, runId) : null
      let handedOver = false
      try {
        handedOver = !!deps.run(projectId, runId)?.handedOver
      } catch {
        handedOver = false
      }
      let touched = false
      for (const r of mine) {
        if (to) rehome(r, to)
        else if (handedOver) park(r)
        else if (settleEnded(r)) touched = true
      }
      if (!to && !handedOver) pending.delete(pk(projectId, runId))
      notices.delete(pk(projectId, runId))
      if (touched) record(projectId, runId)
      if ((to && mine.some((r) => !r.sentAt && !r.outcome)) || mine.some((r) => r.afterEnd && !r.sentAt && !r.outcome)) void pump(projectId)
    },

    pump,

    tie,

    // Restart & update, or a usage pause: every waiting call returns now.
    releaseAll(projectIds?: string[]): number {
      let n = 0
      for (const [projectId, l] of reqs) {
        if (projectIds && !projectIds.includes(projectId)) continue
        for (const r of l) for (const w of [...r.waiters]) {
          w(WAIT_ENDED_EARLY)
          n++
        }
      }
      return n
    },

    // What a restart keeps (SavedDesk).
    snapshot(): SavedDesk {
      const out: SavedDesk = { version: 1, reqs: [], pending: Object.fromEntries(pending) }
      for (const l of reqs.values()) for (const r of l) {
        const { waiters: _w, parked, ...rest } = r
        // Plain data only (a callback or a live set never goes on disk).
        const data = Object.fromEntries(Object.entries(rest).filter(([, v]) => typeof v !== 'function' && !(v instanceof Set) && !(v instanceof Map)))
        out.reqs.push({ ...data, ...(parked ? { wasParked: true } : {}) })
      }
      return out
    },

    // Requests and unread answers from before a restart: an answer to one reaches its worker (or the worker carrying
    // its job on), and an unsent one still goes. A damaged copy is ignored, whole or per request.
    load(saved: unknown): void {
      const s = saved as Partial<SavedDesk> | null
      if (!s || s.version !== 1 || !Array.isArray(s.reqs)) return
      for (const [k, ids] of Object.entries(s.pending ?? {})) {
        if (!Array.isArray(ids)) continue
        const mine = [...new Set([...(pending.get(k) ?? []), ...ids.filter((id): id is string => typeof id === 'string')])]
        if (mine.length) pending.set(k, mine)
      }
      for (const raw of s.reqs) {
        if (!raw || typeof raw !== 'object') continue
        const { wasParked, ...rest } = raw as Record<string, unknown>
        const r = { ...rest, waiters: new Set(), tries: typeof rest.tries === 'number' ? rest.tries : 0, codex: !!rest.codex } as unknown as Req
        if (typeof r.id !== 'string' || typeof r.projectId !== 'string' || typeof r.runId !== 'string' || typeof r.message !== 'string') continue
        if (find(r.projectId, r.id)) continue
        r.key ??= keyOf(r.message)
        if (!URGENCIES.includes(r.urgency)) r.urgency = 'normal'
        listOf(r.projectId).push(r)
        if (wasParked) park(r) // waits again for the worker carrying its job on
      }
      for (const projectId of reqs.keys()) trim(projectId)
    },

    // For tests and the thread view: a project's requests as entries.
    entries(projectId: string, runId?: string): OrchestratorRequestEntry[] {
      return (reqs.get(projectId) ?? []).filter((r) => !runId || r.runId === runId).map(entryOf)
    }
  }
}

export type OrchestratorDesk = ReturnType<typeof createOrchestratorDesk>
