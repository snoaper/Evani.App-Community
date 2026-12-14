// The message hub between agents (docs/agent-hub.md): any worker, helper or orchestrator, in any
// project, on any account, on Claude or OpenAI, finds any other agent and messages it, both ways.
//
// Registry: every project's orchestrator ("orchestrator@<project id>") and every thread's workers,
// read live from the projects' threads (no copy to go stale). Addresses are stable: a run id, or the
// orchestrator's. A run id stands for its whole thread: a message goes to the thread's latest worker
// (threadOf ... head), so it follows the job through an account failover, a memory handover, a worker
// switch or a restart. Never keyed by account, provider session or the chat that started an agent.
//
// Delivery is zero-token and event-driven (no model in the path, no polling):
//   - to an agent waiting for messages (a wait=true call): straight into that call;
//   - to a running Claude worker or helper (any account): with its next step (the PreToolUse hook,
//     orchestrator.ts directInput -> takeInput), i.e. after its current step;
//   - to a Codex run (it can't be sent a message while it works): with the result of its next
//     Evani.App tool call (takeInput, how 'result'), or its inbox;
//   - to an orchestrator: into its chat when it is free (pump, the same path as the support desk's
//     requests), else with its next step, whichever comes first;
//   - to a paused, handing-over or finished agent: kept, and the sender is told so plainly. Kept
//     until that project's jobs are cleared (prune), in case the job starts again.
// Who sends is never taken from the arguments: the wiring passes the hook's caller (agent_id).
//
// Electron-free: the wiring (agentHub.ts) gives it the clock, the threads, the chats and the sending.
// Tests: tests/agentHub.test.mjs.

import { groupThreads, type ChainRun } from '../shared/threadChain'
import { clipText, neutralize } from '../shared/askOrchestrator'
import {
  HUB_CANCELLED,
  HUB_LIMITS,
  HUB_UNKNOWN_CALLER,
  HUB_WAIT_ENDED,
  NOT_TO_YOURSELF,
  NO_MESSAGES_WAITED,
  NO_NEW_MESSAGES,
  NO_REPLY_GAVE_UP,
  NO_SUCH_MESSAGE,
  NO_SUCH_REPLY,
  ORCHESTRATOR,
  SAY_TO,
  SAY_WHAT,
  TOO_LONG,
  TOO_MANY,
  carriedOnNote,
  dedupedText,
  envelope,
  envelopeShown,
  envelopesShown,
  finishedUnreadNote,
  isMessageId,
  noReplyYet,
  orchestratorAddress,
  parseAddress,
  readNotice,
  sentDelivered,
  sentFinished,
  sentHandingOver,
  sentHeld,
  sentPaused,
  sentQueued,
  sentToBusyOrchestrator,
  unknownAgent,
  unknownProject,
  type AgentMessageEntry,
  type HubAgentStatus,
  type HubProvider,
  type HubRole
} from '../shared/agentHub'

export type HubResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): HubResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })
const err = (t: string): HubResult => text(t, true)

// What the hub reads of a thread's run (AgentRun has all of it).
export interface HubRun extends ChainRun {
  account?: string
  workerSessionId?: string
  codexThreadId?: string
  codexModel?: string
  modelProvider?: { name?: string }
  archived?: unknown
  switchTo?: { phase?: string }
}

export interface HubProject {
  id: string
  name: string
}

// A project's orchestrator chat. Null from deps.chat: no such project.
export interface HubChat {
  provider: HubProvider
  account?: string
  open: boolean
  busy: boolean
}

export interface HubDeps {
  now(): number
  later(ms: number, fn: () => void): () => void // returns cancel
  newId(): string
  projects(): readonly HubProject[]
  runs(projectId: string): readonly HubRun[]
  chat(projectId: string): HubChat | null
  idle(projectId: string): boolean // the orchestrator could take a message now
  sendToOrchestrator(projectId: string, text: string, shown: string): Promise<void> | void // may throw: held, kept queued
  record(projectId: string, runId: string, entries: AgentMessageEntry[]): void
  notice?(projectId: string, text: string): void // a line in the orchestrator's chat
  audit(line: Record<string, unknown>): void
  changed?(): void // something to save (the wiring debounces)
  accountLabel?(account: string): string
}

export interface HubAddr {
  projectId: string
  agent: string // 'orchestrator' or a run id
}

type How = 'step' | 'result' | 'waiting' | 'chat' | 'inbox'

export interface SavedMessage {
  id: string
  at: number
  from: HubAddr
  fromRole: HubRole
  fromLabel: string
  to: HubAddr // as addressed (a run id may be an earlier worker of the thread)
  toLabel: string
  text: string
  replyTo?: string
  state: 'queued' | 'delivered'
  deliveredAt?: number
  deliveredTo?: string // the agent that read it (the thread's worker at the time)
  how?: How
  waits?: number // wait=true calls for its reply that ended with none
  targetFinished?: boolean // it was for an agent that had finished (kept)
}

export interface HubSaved {
  version: 1
  messages: SavedMessage[]
}

interface Msg extends SavedMessage {
  held?: string // why the last push into an orchestrator's chat was held
  holds?: number
  inFlight?: boolean // being pushed into an orchestrator's chat now
}

interface Waiter {
  holderKey: string // the waiting agent
  fn: (t: string) => void
}

interface View {
  addr: HubAddr
  role: HubRole
  provider: HubProvider
  status: HubAgentStatus
  label: string
  account?: string
  holder: string // who reads its messages now: 'orchestrator', or the thread's latest worker
}

const PARK_MS = 2 * 60 * 60_000 // a handed-over worker with no fresh one after this counts as finished
const RETRY_MIN_MS = 30_000
const RETRY_MAX_MS = 15 * 60_000
const NOTES_KEPT = 200

const keyOf = (a: HubAddr): string => `${a.projectId}\n${a.agent}`
const same = (a: HubAddr, b: HubAddr): boolean => a.projectId === b.projectId && a.agent === b.agent
const squash = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase()
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
export const displayAddr = (a: HubAddr): string => (a.agent === ORCHESTRATOR ? orchestratorAddress(a.projectId) : a.agent)

export const roleOf = (run: HubRun): HubRole => (run.workerSessionId || run.codexThreadId ? 'helper' : 'worker')
export const providerOf = (run: HubRun): HubProvider => (run.codexThreadId || run.codexModel ? 'openai' : run.modelProvider ? 'custom' : 'claude')

export function createAgentHub(deps: HubDeps) {
  const msgs = new Map<string, Msg>() // oldest first
  const queuedIn = new Map<string, Set<string>>() // project -> ids of its unread messages
  const replyWaiters = new Map<string, Set<Waiter>>() // message id -> calls waiting for its reply
  const inboxWaiters = new Map<string, Set<(t: string) => void>>() // agent -> calls waiting for any message
  const sends = new Map<string, number[]>() // agent -> when it sent, for the rate limit
  const sending = new Set<string>()
  const retries = new Map<string, () => void>()
  let notes: { to: HubAddr; text: string }[] = []

  // ---- The registry (read live) ----

  const projectName = (projectId: string): string => deps.projects().find((p) => p.id === projectId)?.name ?? projectId

  function findProject(ref: string): HubProject | undefined {
    const all = deps.projects()
    const byId = all.find((p) => p.id === ref)
    if (byId) return byId
    const named = all.filter((p) => p.name.trim().toLowerCase() === ref.trim().toLowerCase())
    return named.length === 1 ? named[0] : undefined
  }

  // Run id -> its thread's latest worker, for one project (one pass over its threads).
  function heads(projectId: string): Map<string, HubRun> {
    const out = new Map<string, HubRun>()
    for (const g of groupThreads(deps.runs(projectId))) for (const s of g.segments) out.set(s.id, g.head)
    // A thread whose last worker handed over and is carried on by another thread (its recorded carrier, AgentRun.carriedOnBy:
    // src/shared/carriedOn.ts): what is sent to it goes to that thread's latest worker, never a wake of the old helper.
    for (const [id, head] of out) {
      let at = head
      for (let n = 0; n < 20; n++) {
        const by = at.endedAt !== undefined ? (at as HubRun & { carriedOnBy?: { id?: string } }).carriedOnBy?.id : undefined
        const next = by ? out.get(by) : undefined
        if (!next || next === at) break
        at = next
      }
      if (at !== head) out.set(id, at)
    }
    // A worker still running keeps its own messages, even when a later run names it (`continues`) and so heads its
    // thread: a duplicate carry-on or a tab's restart linked onto it while it worked (10 Nov 2026, a3396a… → ae7946…).
    // Only once it has ended, paused or handed over do its messages follow the thread on.
    for (const r of deps.runs(projectId)) if (r.endedAt === undefined && !r.paused && !r.handedOver && out.has(r.id)) out.set(r.id, r)
    return out
  }

  function runStatus(run: HubRun): HubAgentStatus {
    if (run.paused) return 'paused'
    if (!run.endedAt) return 'running'
    const handing = run.handedOver || run.switchTo?.phase === 'handedOver'
    return handing && deps.now() - run.endedAt < PARK_MS ? 'handing-over' : 'finished'
  }

  const runLabel = (run: HubRun): string => `${run.worker || 'worker'} "${clipText(run.task, 60)}"`
  const orchestratorLabel = (projectId: string): string => `the orchestrator of "${clipText(projectName(projectId), 60)}"`

  function view(a: HubAddr, hm?: Map<string, HubRun>): View | null {
    if (a.agent === ORCHESTRATOR) {
      const chat = deps.chat(a.projectId)
      if (!chat) return null
      return { addr: a, role: 'orchestrator', provider: chat.provider, status: !chat.open ? 'closed' : chat.busy ? 'busy' : 'idle', label: orchestratorLabel(a.projectId), ...(chat.account ? { account: chat.account } : {}), holder: ORCHESTRATOR }
    }
    const head = (hm ?? heads(a.projectId)).get(a.agent)
    if (!head) return null
    return { addr: a, role: roleOf(head), provider: providerOf(head), status: runStatus(head), label: runLabel(head), ...(head.account ? { account: head.account } : {}), holder: head.id }
  }

  const holderOf = (a: HubAddr, hm?: Map<string, HubRun>): string | null =>
    a.agent === ORCHESTRATOR ? ORCHESTRATOR : ((hm ?? heads(a.projectId)).get(a.agent)?.id ?? null)

  // Is this address the caller (itself, or a worker whose job the caller carries on)?
  const isCaller = (a: HubAddr, caller: HubAddr, hm?: Map<string, HubRun>): boolean =>
    a.projectId === caller.projectId && (a.agent === caller.agent || holderOf(a, hm) === caller.agent)

  // May the caller read (and reply to) this message?
  const mayRead = (m: Msg, caller: HubAddr): boolean => isCaller(m.to, caller) || (m.to.projectId === caller.projectId && m.deliveredTo === caller.agent)

  function resolve(callerProject: string, to: string): { addr: HubAddr } | { error: string } {
    const p = parseAddress(to)
    if (!p) return { error: unknownAgent(to) }
    let ids: string[]
    if (p.project) {
      const pr = findProject(p.project)
      if (!pr) return { error: unknownProject(p.project) }
      ids = [pr.id]
    } else ids = [callerProject, ...deps.projects().map((x) => x.id).filter((id) => id !== callerProject)]
    if (p.agent === ORCHESTRATOR) return deps.chat(ids[0]) ? { addr: { projectId: ids[0], agent: ORCHESTRATOR } } : { error: unknownProject(p.project ?? ids[0]) }
    for (const id of ids) if (deps.runs(id).some((r) => r.id === p.agent)) return { addr: { projectId: id, agent: p.agent } }
    return { error: unknownAgent(to) }
  }

  // ---- Bookkeeping ----

  function audit(event: string, m: Msg | null, extra: Record<string, unknown> = {}): void {
    try {
      // Ids, addresses and lengths only: never the words.
      deps.audit({ at: deps.now(), event, ...(m ? { id: m.id, from: displayAddr(m.from), fromProject: m.from.projectId, to: displayAddr(m.to), toProject: m.to.projectId, length: m.text.length } : {}), ...extra })
    } catch {
      // Logging never stops a message.
    }
  }

  const changed = (): void => {
    try {
      deps.changed?.()
    } catch {
      // Saving is best effort; the message still goes.
    }
  }

  function index(m: Msg): void {
    let s = queuedIn.get(m.to.projectId)
    if (!s) queuedIn.set(m.to.projectId, (s = new Set()))
    if (m.state === 'queued') s.add(m.id)
    else s.delete(m.id)
  }

  function drop(m: Msg, why?: string): void {
    msgs.delete(m.id)
    queuedIn.get(m.to.projectId)?.delete(m.id)
    if (why) audit(why, m)
  }

  function trim(): void {
    while (msgs.size > HUB_LIMITS.kept) {
      const oldest = [...msgs.values()].find((m) => m.state === 'delivered') ?? msgs.values().next().value!
      drop(oldest, 'trimmed')
    }
  }

  function entryOf(m: Msg, dir: 'in' | 'out', replied: Set<string>): AgentMessageEntry {
    const status = dir === 'in'
      ? (m.state === 'delivered' ? 'delivered' : 'queued')
      : m.state === 'delivered' ? (replied.has(m.id) ? 'replied' : 'delivered') : m.held ? 'held' : m.targetFinished ? 'finished' : 'queued'
    return {
      id: m.id,
      at: m.at,
      dir,
      peer: displayAddr(dir === 'in' ? m.from : m.to),
      peerLabel: clipText(dir === 'in' ? m.fromLabel : m.toLabel, 80),
      text: clipText(m.text, HUB_LIMITS.entryTextMax),
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      status,
      ...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
      ...(status === 'held' && m.held ? { held: clipText(m.held, 120) } : {})
    }
  }

  function entriesFor(projectId: string, runId: string): AgentMessageEntry[] {
    const replied = new Set<string>()
    for (const m of msgs.values()) if (m.replyTo) replied.add(m.replyTo)
    const out: AgentMessageEntry[] = []
    let hm: Map<string, HubRun> | undefined
    // A received one shows on the worker that read it, or (unread) on the one that will: the
    // thread's latest worker, so a message to a worker that handed its job on shows where it goes.
    const reader = (m: Msg): string | null | undefined => (m.state === 'delivered' ? m.deliveredTo : m.to.agent === ORCHESTRATOR ? ORCHESTRATOR : holderOf(m.to, (hm ??= heads(projectId))))
    for (const m of msgs.values()) {
      if (m.from.projectId === projectId && m.from.agent === runId) out.push(entryOf(m, 'out', replied))
      else if (m.to.projectId === projectId && reader(m) === runId) out.push(entryOf(m, 'in', replied))
    }
    return out.slice(-HUB_LIMITS.entriesKept)
  }

  function recordRun(projectId: string, runId: string): void {
    try {
      deps.record(projectId, runId, entriesFor(projectId, runId))
    } catch {
      // The timeline is a view; the message still goes.
    }
  }

  // The threads a message shows on: its sender's and its receiver's (the one addressed, and the one that read it).
  function touch(m: Msg | undefined): void {
    if (!m) return
    const seen = new Set<string>()
    const holder = m.state === 'queued' && m.to.agent !== ORCHESTRATOR ? holderOf(m.to) : null
    for (const [projectId, agent] of [[m.from.projectId, m.from.agent], [m.to.projectId, m.to.agent], [m.to.projectId, m.deliveredTo], [m.to.projectId, holder]] as const) {
      if (!agent || agent === ORCHESTRATOR || seen.has(`${projectId}\n${agent}`)) continue
      seen.add(`${projectId}\n${agent}`)
      recordRun(projectId, agent)
    }
  }

  function envelopeOf(m: Msg, holder: string): string {
    return envelope({ id: m.id, from: displayAddr(m.from), fromRole: m.fromRole, fromLabel: m.fromLabel, fromProject: projectName(m.from.projectId), text: m.text, ...(m.replyTo ? { replyTo: m.replyTo } : {}), forOrchestrator: holder === ORCHESTRATOR })
  }

  const alreadyDelivered = (reply: Msg) =>
    `Reply ${reply.id} to message ${reply.replyTo} was already delivered. Check the earlier tool result or inbox before waiting again.`
  const endedWithoutReply = (id: string) =>
    `The worker for message ${id} finished without a reply. Check its final report before deciding what remains.`

  function deliver(m: Msg, holder: string, how: How): void {
    m.state = 'delivered'
    m.deliveredAt = deps.now()
    m.deliveredTo = holder
    m.how = how
    m.inFlight = false
    m.held = undefined
    index(m)
    audit('delivered', m, { how, ...(holder !== m.to.agent ? { carriedOnBy: holder } : {}) })
    touch(m)
    if (m.replyTo) touch(msgs.get(m.replyTo))
    changed()
  }

  // The caller's unread messages (not being pushed into its chat right now), oldest first.
  function queuedFor(caller: HubAddr): Msg[] {
    const ids = queuedIn.get(caller.projectId)
    if (!ids?.size) return []
    const orch = caller.agent === ORCHESTRATOR
    const hm = orch ? undefined : heads(caller.projectId)
    const out: Msg[] = []
    for (const id of ids) {
      const m = msgs.get(id)
      if (!m || m.inFlight) continue
      if (orch ? m.to.agent === ORCHESTRATOR : m.to.agent !== ORCHESTRATOR && holderOf(m.to, hm) === caller.agent) out.push(m)
    }
    return out.sort((a, b) => a.at - b.at)
  }

  function takeNotes(caller: HubAddr): string[] {
    if (!notes.length) return []
    const hm = caller.agent === ORCHESTRATOR ? undefined : heads(caller.projectId)
    const mine = notes.filter((n) => isCaller(n.to, caller, hm))
    if (mine.length) notes = notes.filter((n) => !mine.includes(n))
    return mine.map((n) => n.text)
  }

  // Someone waiting right now (a reply wait, or an inbox wait) takes it straight away.
  function offerToWaiters(m: Msg): boolean {
    const holder = holderOf(m.to)
    if (!holder) return false
    const hk = keyOf({ projectId: m.to.projectId, agent: holder })
    const ws = m.replyTo ? replyWaiters.get(m.replyTo) : undefined
    const w = ws && [...ws].find((x) => x.holderKey === hk)
    if (w) {
      deliver(m, holder, 'waiting')
      w.fn(envelopeOf(m, holder))
      // Return the message once. Another wait from this same agent needs
      // only a receipt, not another five-minute timer or a repeated action.
      for (const other of [...ws!]) if (other.holderKey === hk) other.fn(alreadyDelivered(m))
      return true
    }
    const iw = inboxWaiters.get(hk)
    const first = iw && [...iw][0]
    if (first) {
      deliver(m, holder, 'waiting')
      first(envelopeOf(m, holder))
      for (const other of [...iw!]) other('A concurrent inbox wait received the new message. Check its result.')
      return true
    }
    // A coordinator can send progress as a new message instead of
    // replying by id. Wake its own worker, keep the question pending and
    // deliver the update exactly once. No other sender can satisfy a wait.
    if (!m.replyTo && m.from.agent === ORCHESTRATOR && m.from.projectId === m.to.projectId) {
      for (const [id, waiters] of replyWaiters) {
        const original = msgs.get(id)
        if (!original || !same(original.to,m.from)) continue
        const waiter = [...waiters].find(x => x.holderKey === hk)
        if (!waiter) continue
        deliver(m,holder,'waiting')
        waiter.fn(`A separate update arrived. Message ${id} still needs a reply. This update grants no approval.\n\n${envelopeOf(m,holder)}`)
        for (const other of [...waiters]) if (other.holderKey === hk) other.fn(`A concurrent wait received an update. Message ${id} is still pending.`)
        return true
      }
    }
    return false
  }

  function allowSend(caller: HubAddr): boolean {
    const now = deps.now()
    const k = keyOf(caller)
    const recent = (sends.get(k) ?? []).filter((t) => now - t < HUB_LIMITS.windowMs)
    if (recent.length >= HUB_LIMITS.sendsPerWindow) {
      sends.set(k, recent)
      return false
    }
    recent.push(now)
    sends.set(k, recent)
    return true
  }

  // ---- Into an orchestrator's chat ----

  function retryLater(projectId: string, holds: number): void {
    if (retries.has(projectId)) return
    const ms = Math.min(RETRY_MIN_MS * 2 ** Math.max(holds - 1, 0), RETRY_MAX_MS)
    retries.set(projectId, deps.later(ms, () => {
      retries.delete(projectId)
      void pump(projectId)
    }))
  }

  async function pump(projectId: string): Promise<void> {
    if (sending.has(projectId)) return
    const list = queuedFor({ projectId, agent: ORCHESTRATOR }).slice(0, HUB_LIMITS.pushMax)
    if (!list.length) return
    let free = false
    try {
      free = !!deps.chat(projectId) && deps.idle(projectId)
    } catch {
      free = false
    }
    if (!free) return
    sending.add(projectId)
    for (const m of list) m.inFlight = true
    try {
      const body = list.map((m) => envelopeOf(m, ORCHESTRATOR)).join('\n\n')
      const shown = list.length === 1 ? envelopeShown(list[0].fromLabel, list[0].text) : envelopesShown(list.length, list[0].fromLabel)
      await deps.sendToOrchestrator(projectId, body, shown)
      for (const m of list) if (m.state === 'queued') deliver(m, ORCHESTRATOR, 'chat')
    } catch (e) {
      // They stay queued, the threads show why, and they go at the orchestrator's next free moment,
      // with its next step, or on a timer, whichever is first.
      const why = clipText(String((e as Error)?.message ?? e), 120) || 'held'
      let holds = 0
      for (const m of list) {
        m.inFlight = false
        m.held = why
        m.holds = (m.holds ?? 0) + 1
        holds = Math.max(holds, m.holds)
        touch(m)
      }
      audit('held', null, { projectId, why, holds, count: list.length })
      retryLater(projectId, holds)
    } finally {
      sending.delete(projectId)
    }
  }

  // ---- Waiting (a promise and a timer: no model calls) ----

  function waitForReply(m: Msg, caller: HubAddr, signal: AbortSignal | undefined, prefix = ''): Promise<HubResult> | HubResult {
    // The reply may have arrived with the preceding Codex tool result or a
    // Claude step. Prefer an unread reply, then acknowledge a delivered one.
    let received: Msg | undefined
    for (const reply of msgs.values()) {
      if (reply.replyTo !== m.id || !mayRead(reply, caller)) continue
      if (reply.state === 'delivered') received = reply
      else if (reply.state === 'queued' && !reply.inFlight) {
        deliver(reply, caller.agent, 'waiting')
        return text(envelopeOf(reply, caller.agent))
      }
    }
    if (received) return text(alreadyDelivered(received))
    if (m.to.agent !== ORCHESTRATOR && view(m.to)?.status === 'finished') return text(endedWithoutReply(m.id))
    if ((m.waits ?? 0) >= HUB_LIMITS.tries) return text(`${prefix}${NO_REPLY_GAVE_UP}`)
    if (signal?.aborted) return text(HUB_CANCELLED)
    return new Promise((resolve) => {
      let done = false
      let set = replyWaiters.get(m.id)
      if (!set) replyWaiters.set(m.id, (set = new Set()))
      const waiters = set
      let cancelTimer = () => {}
      const finish = (t: string) => {
        if (done) return
        done = true
        waiters.delete(w)
        if (!waiters.size) replyWaiters.delete(m.id)
        cancelTimer()
        signal?.removeEventListener('abort', onAbort)
        resolve(text(t))
      }
      const w: Waiter = { holderKey: keyOf(caller), fn: finish }
      const onAbort = () => finish(HUB_CANCELLED)
      waiters.add(w)
      signal?.addEventListener('abort', onAbort, { once: true })
      cancelTimer = deps.later(HUB_LIMITS.waitMs, () => {
        if (done) return
        m.waits = (m.waits ?? 0) + 1
        changed()
        finish(`${prefix}${m.waits >= HUB_LIMITS.tries ? NO_REPLY_GAVE_UP : noReplyYet(m.id, m.waits)}`)
      })
    })
  }

  function waitForAny(caller: HubAddr, signal: AbortSignal | undefined): Promise<HubResult> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(text(HUB_CANCELLED))
      const k = keyOf(caller)
      let set = inboxWaiters.get(k)
      if (!set) inboxWaiters.set(k, (set = new Set()))
      const waiters = set
      let done = false
      let cancelTimer = () => {}
      const finish = (t: string) => {
        if (done) return
        done = true
        waiters.delete(finish)
        if (!waiters.size) inboxWaiters.delete(k)
        cancelTimer()
        signal?.removeEventListener('abort', onAbort)
        resolve(text(t))
      }
      const onAbort = () => finish(HUB_CANCELLED)
      waiters.add(finish)
      signal?.addEventListener('abort', onAbort, { once: true })
      cancelTimer = deps.later(HUB_LIMITS.waitMs, () => finish(NO_MESSAGES_WAITED))
    })
  }

  // ---- What the sender is told ----

  function statusLine(m: Msg): string {
    const t = view(m.to)
    const who = `${t?.label ?? m.toLabel} (${displayAddr(m.to)})`
    if (m.state === 'delivered') return sentDelivered(m.id, who, m.how === 'chat' ? 'chat' : m.how === 'waiting' ? 'waiting' : 'read')
    if (!t) return sentFinished(m.id, who)
    if (m.to.agent === ORCHESTRATOR) return m.held ? sentHeld(m.id, who, m.held) : sentToBusyOrchestrator(m.id, who)
    const carried = t.holder !== m.to.agent ? carriedOnNote(displayAddr(m.to), `${t.label} (${t.holder})`) : ''
    switch (t.status) {
      case 'running':
        return sentQueued(m.id, who) + carried
      case 'paused':
        return sentPaused(m.id, who) + carried
      case 'handing-over':
        return sentHandingOver(m.id, who)
      default:
        return sentFinished(m.id, who)
    }
  }

  function sentSummary(caller: HubAddr): string {
    const mine = [...msgs.values()].filter((m) => same(m.from, caller)).slice(-5)
    if (!mine.length) return ''
    const replied = new Set<string>()
    for (const m of msgs.values()) if (m.replyTo) replied.add(m.replyTo)
    const lines = mine.map((m) => {
      const e = entryOf(m, 'out', replied)
      const state = e.status === 'replied' ? 'replied' : e.status === 'delivered' ? 'read' : e.status === 'finished' ? 'not read: it had finished (kept)' : e.status === 'held' ? `held (${e.held ?? 'held'})` : 'not read yet'
      return `- ${m.id} to ${neutralize(m.toLabel)} (${displayAddr(m.to)}): ${state}`
    })
    return `Your recent messages:\n${lines.join('\n')}`
  }

  // ---- The calls ----

  async function send(caller: HubAddr, a: Record<string, unknown>, o: { signal?: AbortSignal }): Promise<HubResult> {
    const wait = a.wait === true
    const message = str(a.message)
    if (!message) return err(SAY_WHAT)
    if (message.length > HUB_LIMITS.messageMax) return err(TOO_LONG)
    const replyTo = str(a.reply_to)
    let original: Msg | undefined
    if (replyTo) {
      original = msgs.get(replyTo)
      if (!original || !mayRead(original, caller)) return err(NO_SUCH_REPLY)
    }
    let to: HubAddr
    const toText = str(a.to)
    if (toText) {
      const r = resolve(caller.projectId, toText)
      if ('error' in r) {
        audit('unknown', null, { fromProject: caller.projectId, from: displayAddr(caller) })
        return err(r.error)
      }
      to = r.addr
    } else if (original) to = original.from
    else return err(SAY_TO)
    const target = view(to)
    if (!target) return err(unknownAgent(toText || displayAddr(to)))
    if (same(to, caller) || (to.projectId === caller.projectId && target.holder === caller.agent)) return err(NOT_TO_YOURSELF)
    const now = deps.now()
    const k = squash(message)
    const dup = [...msgs.values()].reverse().find((m) => same(m.from, caller) && same(m.to, to) && (m.replyTo ?? '') === (original?.id ?? '') && now - m.at < HUB_LIMITS.dedupeMs && squash(m.text) === k)
    if (dup) return wait ? waitForReply(dup, caller, o.signal) : text(dedupedText(dup.id))
    if (!allowSend(caller)) return err(TOO_MANY)
    const me = view(caller)
    const m: Msg = {
      id: deps.newId(),
      at: now,
      from: caller,
      fromRole: me?.role ?? (caller.agent === ORCHESTRATOR ? 'orchestrator' : 'worker'),
      fromLabel: me?.label ?? displayAddr(caller),
      to,
      toLabel: target.label,
      text: message,
      ...(original ? { replyTo: original.id } : {}),
      state: 'queued'
    }
    msgs.set(m.id, m)
    index(m)
    trim()
    audit('sent', m, { wait, ...(original ? { replyTo: original.id } : {}) })
    if (!offerToWaiters(m)) {
      if (to.agent === ORCHESTRATOR) await pump(to.projectId)
      else if (target.status === 'finished') m.targetFinished = true
      touch(m)
      if (original) touch(original)
    }
    changed()
    const status = statusLine(m)
    return wait ? waitForReply(m, caller, o.signal, `${status}\n\n`) : text(status)
  }

  async function inbox(caller: HubAddr, a: Record<string, unknown>, o: { signal?: AbortSignal }): Promise<HubResult> {
    const ns = takeNotes(caller)
    const mine = queuedFor(caller)
    for (const m of mine) deliver(m, caller.agent, 'inbox')
    const summary = sentSummary(caller)
    if (mine.length || ns.length) return text([...ns, ...mine.map((m) => envelopeOf(m, caller.agent)), summary].filter(Boolean).join('\n\n'))
    if (a.wait === true) return waitForAny(caller, o.signal)
    return text([NO_NEW_MESSAGES, summary].filter(Boolean).join('\n\n'))
  }

  function list(caller: HubAddr): HubResult {
    const lines: string[] = []
    const projects = [...deps.projects()].sort((x, y) => (x.id === caller.projectId ? -1 : y.id === caller.projectId ? 1 : 0))
    const acct = (a?: string) => (a ? `, account ${neutralize(clipText(deps.accountLabel?.(a) ?? a, 40))}` : '')
    const you = (a: HubAddr, holder?: string) => (same(a, caller) || (a.projectId === caller.projectId && holder === caller.agent) ? ' (you)' : '')
    for (const p of projects) {
      const name = clipText(neutralize(p.name), 60)
      const o = view({ projectId: p.id, agent: ORCHESTRATOR })
      if (o) lines.push(`- ${orchestratorAddress(p.id)} | orchestrator | project "${name}" | ${o.provider} chat${acct(o.account)} | ${o.status}${you(o.addr)}`)
      const groups = groupThreads(deps.runs(p.id)).map((g) => g.head).filter((h) => !h.archived)
      const live = groups.filter((h) => runStatus(h) !== 'finished')
      const done = groups.filter((h) => runStatus(h) === 'finished').sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0)).slice(0, HUB_LIMITS.finishedListed)
      for (const h of [...live, ...done]) {
        const a = { projectId: p.id, agent: h.id }
        lines.push(`- ${h.id} | ${roleOf(h)} | ${neutralize(runLabel(h))} | project "${name}" | ${providerOf(h)}${acct(h.account)} | ${runStatus(h)}${you(a, h.id)}`)
      }
    }
    const shown = lines.slice(0, HUB_LIMITS.listMax)
    const more = lines.length > shown.length ? `\n(${lines.length - shown.length} more not shown.)` : ''
    return text(
      `Agents you can message (any project, any account, Claude or OpenAI). You are ${displayAddr(caller)}. ID | role | who | project | provider | status:\n` +
      `${shown.join('\n') || '(none)'}${more}\n\n` +
      'Message one with ask_orchestrator: to (the ID; "orchestrator@<project id>" for a project\'s orchestrator) and message. A finished one keeps the message in case its job starts again.'
    )
  }

  // ask_orchestrator with to / reply_to / action / a message_id (askOrchestrator.ts routes it here).
  // callerId: from the hook (null: unknown); 'orchestrator' for a project's own chat.
  async function call(projectId: string, callerId: string | null, args: unknown, o: { signal?: AbortSignal } = {}): Promise<HubResult> {
    if (callerId === null) return err(HUB_UNKNOWN_CALLER)
    const caller = { projectId, agent: callerId }
    if (callerId !== ORCHESTRATOR && !deps.runs(projectId).some((r) => r.id === callerId)) return err(HUB_UNKNOWN_CALLER)
    const a = (args ?? {}) as Record<string, unknown>
    const action = str(a.action).toLowerCase()
    if (action === 'list') return list(caller)
    if (action === 'inbox') return inbox(caller, a, o)
    if (isMessageId(a.request_id) && !str(a.to) && !str(a.reply_to) && !str(a.message)) {
      const m = msgs.get(str(a.request_id))
      if (!m || !isCaller(m.from, caller)) return err(NO_SUCH_MESSAGE)
      return a.wait === true ? waitForReply(m, caller, o.signal) : text(statusLine(m))
    }
    return send(caller, a, o)
  }

  return {
    call,

    // answer_worker with a message_id: the orchestrator's reply to that message.
    answer(projectId: string, callerId: string | null, args: unknown): Promise<HubResult> {
      const a = (args ?? {}) as Record<string, unknown>
      return call(projectId, callerId, { reply_to: a.request_id, message: a.answer })
    },

    // SendMessage (orchestrator.ts): the hub takes it when the target is one Claude Code's own
    // SendMessage can't reach: an orchestrator, a worker in a session of its own (another account,
    // OpenAI, a custom model, or started from the other chat), or an agent in another project.
    // Null: leave it to SendMessage (a worker inside this session).
    async sendMessage(projectId: string, callerId: string, to: unknown, message: unknown): Promise<string | null> {
      const p = parseAddress(to)
      if (!p || typeof message !== 'string' || !message.trim()) return null
      let ours = p.agent === ORCHESTRATOR || !!p.project
      if (!ours) {
        const run = deps.runs(projectId).find((r) => r.id === p.agent)
        if (run) ours = !!(run.workerSessionId || run.codexThreadId || run.modelProvider)
        else ours = deps.projects().some((x) => x.id !== projectId && deps.runs(x.id).some((r) => r.id === p.agent))
      }
      if (!ours) return null
      const out = await call(projectId, callerId, { to: String(to), message })
      const words = out.content.map((c) => c.text).join('\n')
      return out.isError
        ? `Not sent with SendMessage: Evani.App's message hub handles this agent, and it said: ${words}`
        : `Not run as SendMessage: Evani.App's message hub delivered it instead (this agent runs in a session of its own, so SendMessage can't reach it). ${words}`
    },

    // The caller's unread messages (and status notes), as one text for its next step (null: none).
    // how: 'step' (the PreToolUse hook) or 'result' (a Codex run's next tool result).
    takeInput(projectId: string, agentId: string, how: 'step' | 'result' = 'step'): string | null {
      if (!queuedIn.get(projectId)?.size && !notes.length) return null
      const caller = { projectId, agent: agentId }
      const ns = takeNotes(caller)
      const mine = queuedFor(caller)
      if (!mine.length && !ns.length) return null
      for (const m of mine) {
        deliver(m, agentId, how)
        if (agentId === ORCHESTRATOR) {
          try {
            deps.notice?.(projectId, readNotice(m.fromLabel, m.text))
          } catch {
            // The chat line is a view.
          }
        }
      }
      return [...ns, ...mine.map((m) => envelopeOf(m, agentId))].join('\n\n')
    },

    // A worker stopped. Its thread's unread messages stay (in case the job starts again); when no
    // fresh worker is carrying it on, each sender is told plainly with its next step.
    workerEnded(projectId: string, runId: string): void {
      const ids = queuedIn.get(projectId)
      if (!ids?.size && !replyWaiters.size) return
      const hm = heads(projectId)
      const head = hm.get(runId)
      if (!head) return
      if (ids && head.id !== runId) {
        // Carried on by a fresh worker: its unread messages now show on that worker's timeline.
        for (const id of ids) {
          const m = msgs.get(id)
          if (m && holderOf(m.to, hm) === head.id) touch(m)
        }
      }
      if (runStatus(head) !== 'finished') return
      // A worker can read a question and finish before it answers. Its
      // incoming queue may already be empty, but the live waits remain.
      for (const [id, waiters] of replyWaiters) {
        const m = msgs.get(id)
        if (m?.to.projectId !== projectId || holderOf(m.to, hm) !== head.id) continue
        for (const waiter of [...waiters]) waiter.fn(endedWithoutReply(id))
      }
      if (!ids?.size) return
      for (const id of ids) {
        const m = msgs.get(id)
        if (!m || m.targetFinished || holderOf(m.to, hm) !== head.id) continue
        m.targetFinished = true
        notes.push({ to: m.from, text: finishedUnreadNote(m.id, `${m.toLabel} (${displayAddr(m.to)})`) })
        audit('finished-unread', m)
        touch(m)
      }
      if (notes.length > NOTES_KEPT) notes = notes.slice(-NOTES_KEPT)
      changed()
    },

    pump,

    // A worker waiting for the host's own verification must not spend
    // another five minutes in a generic inbox wait after it finishes.
    // Wake only this worker. A specific request still needs its own reply.
    verificationFinished(projectId: string, runId: string, passed: boolean): number {
      const current = inboxWaiters.get(keyOf({ projectId, agent: runId }))
      if (!current?.size) return 0
      const waits = [...current]
      const result = passed ? 'The host check finished. Read the recorded result for this revision before continuing.' :
        'The host check finished without clearance. Read the recorded failure before retrying.'
      for (const finish of waits) finish(result)
      return waits.length
    },

    // Restart & update, or a usage pause: every waiting call returns now.
    releaseAll(projectIds?: string[]): number {
      let n = 0
      for (const set of replyWaiters.values()) for (const w of [...set]) {
        if (projectIds && !projectIds.includes(w.holderKey.split('\n')[0])) continue
        w.fn(HUB_WAIT_ENDED)
        n++
      }
      for (const [k, set] of [...inboxWaiters]) {
        if (projectIds && !projectIds.includes(k.split('\n')[0])) continue
        for (const fn of [...set]) {
          fn(HUB_WAIT_ENDED)
          n++
        }
      }
      return n
    },

    // Messages for agents whose threads were cleared (or whose project is gone) go; the rest stay.
    prune(): number {
      const projects = deps.projects()
      if (!projects.length) return 0 // nothing loaded yet: never clear on an empty list
      const live = new Set(projects.map((p) => p.id))
      const runIds = new Map<string, Set<string>>()
      const gone = (a: HubAddr): boolean => {
        if (!live.has(a.projectId)) return true
        if (a.agent === ORCHESTRATOR) return false
        let s = runIds.get(a.projectId)
        if (!s) runIds.set(a.projectId, (s = new Set(deps.runs(a.projectId).map((r) => r.id))))
        return !s.has(a.agent)
      }
      let n = 0
      for (const m of [...msgs.values()]) {
        if (m.state === 'queued' ? gone(m.to) : gone(m.to) && gone(m.from)) {
          drop(m, 'cleared')
          n++
        }
      }
      notes = notes.filter((x) => !gone(x.to))
      if (n) changed()
      return n
    },

    load(saved: unknown): number {
      const list = Array.isArray((saved as HubSaved | null)?.messages) ? (saved as HubSaved).messages : []
      const okAddr = (a: any): a is HubAddr => !!a && typeof a.projectId === 'string' && typeof a.agent === 'string'
      for (const s of list) {
        if (!s || !isMessageId(s.id) || !okAddr(s.from) || !okAddr(s.to) || typeof s.text !== 'string' || (s.state !== 'queued' && s.state !== 'delivered')) continue
        const m: Msg = { ...s, from: { projectId: s.from.projectId, agent: s.from.agent }, to: { projectId: s.to.projectId, agent: s.to.agent }, text: s.text.slice(0, HUB_LIMITS.messageMax), fromLabel: String(s.fromLabel ?? ''), toLabel: String(s.toLabel ?? '') }
        msgs.set(m.id, m)
        index(m)
      }
      trim()
      return msgs.size
    },

    snapshot(): HubSaved {
      return {
        version: 1,
        messages: [...msgs.values()].map(({ held: _h, holds: _hs, inFlight: _f, ...m }) => m)
      }
    },

    // For tests and the thread view.
    entries: entriesFor,
    message: (id: string): SavedMessage | undefined => msgs.get(id),
    resolve: (callerProject: string, to: string) => resolve(callerProject, to)
  }
}

export type AgentHub = ReturnType<typeof createAgentHub>
