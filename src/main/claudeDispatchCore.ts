import type { ClaudeJob, ClaudePlacement, ClaudePendingDispatch } from '../shared/claudePlacement'
import type { AgentRun, ThreadMark } from '../shared/types'
import { HELP_LABEL_TAG } from '../shared/threadHelp'
import type { ChatTurnOutcome } from './chatRuntime'

export type QueuedClaudeDispatch = ClaudePendingDispatch
export type DispatchTurnOutcome = ChatTurnOutcome
export interface DispatchCurrent {
  owner: string; open: boolean; safe: boolean; why?: string; movable?: boolean; moveWhy?: string; model: string; stop?: number; account?: string
  // Held only because it is Evani.App's own message and a card is open (shared/chatSendGate.ts): the owner's own
  // messages behind it still go, in their order (OWN-11).
  autoOnly?: boolean
  // The owner's own message while the orchestrator's turn waits on his card: it goes in now as a steer, read at the
  // orchestrator's next step; no new turn, so no account placement or move.
  steer?: boolean
}
export interface ClaudeDispatchDeps {
  load(): QueuedClaudeDispatch[]
  save(rows: QueuedClaudeDispatch[]): void
  // safe: a turn may start now (shared/chatSendGate.ts); why: plain words when it may not (none for its own reply,
  // which the composer shows). movable: the conversation may also move account now (its threads ended); default safe.
  // account: the account the conversation is on now (a waiting message follows it there).
  // undefined: the project is gone, or no longer on this engine (handOff).
  current(row: QueuedClaudeDispatch): DispatchCurrent | undefined
  refresh(): Promise<void>
  reserve(job: ClaudeJob): ClaudePlacement
  release(id: string, unused?: boolean): void
  started(id: string): void
  move(row: QueuedClaudeDispatch, account: string): Promise<string> // returns new task owner
  // Sends it, as the message with id row.sentAs (Claude echoes that id back once it has read it).
  send(row: QueuedClaudeDispatch): void
  held(row: QueuedClaudeDispatch, reason: string): void
  // It reached the orchestrator: its id came back in a reply, or its conversation has it.
  delivered?(row: QueuedClaudeDispatch): void
  // Sent, but not confirmed read when its turn failed or stopped or Evani.App closed: does the orchestrator's
  // conversation have it (by its id)? undefined: can't tell (then it is never sent again by itself).
  inConversation?(row: QueuedClaudeDispatch): Promise<boolean | undefined>
  // The project now talks to another engine (an OpenAI chat): the message goes there instead. true: taken.
  handOff?(row: QueuedClaudeDispatch): boolean
  // It will not be sent again by itself (gone, refused, or maybe already read when Evani.App closed): `why` in plain words.
  lost?(row: QueuedClaudeDispatch, why: string): void
  // The shared outbox also sends Evani's own messages to provider and Codex chats.
  uncertainReason?: string
  later?(project: string): void // try this project again shortly (it changed while usage was checked)
  // A message that was only true for a moment (options.freshUntil, a thread-check notice) ran out before it could go:
  // taken out unsent, never delivered stale. Its sender looks again and writes a fresh one if still needed.
  expired?(row: QueuedClaudeDispatch): void
  recoveryFacts?(project: string): { runs: readonly AgentRun[]; marks: Record<string, ThreadMark> }
  newId?(): string
  now?(): number
}
// A message Evani.App was sending when it closed, that its conversation can't confirm: it may already have
// reached Claude, so it is never sent again by itself. The owner hears so once, in plain words.
export const UNCERTAIN_DELIVERY = 'Evani.App closed while a message was being sent, so it may already have reached Claude. It was not sent again, so nothing runs twice. Send it again yourself if it is still needed.'
export const UNCERTAIN_KEEP_MS = 24 * 60 * 60_000
export const PROJECT_GONE = 'Its project is gone, so this message was not sent.'
// Evani.App's own notices that may go together in one turn (Claude Code runs messages sent together as one
// turn, each its own message): never the owner's words, never with pictures, only for the same task binding.
// pastQuestions too: a helper's request that goes past the orchestrator's open question never carries notices that the
// question still holds along with it.
const BINDING = ['workerModelJob', 'qqTaskId', 'continueWorkerModelJob', 'continueQQTask', 'thread', 'pastQuestions'] as const
export const BATCH_MAX = 8
const BATCH_CHARS = 60_000
export function appNotice(row: QueuedClaudeDispatch): boolean {
  const o = row.options ?? {}
  return !!o.auto && !o.byYou && !o.owner && !o.submissionId && !o.revisionUpdate && !o.revisionOf && !o.lead && !o.resume && !o.limitRetry && !o.safeguardAttempt && !row.images?.length
}
// New conversation with handoff's own messages (its note request and the new conversation's first message,
// autoTidy.ts): tried before the others waiting, and always alone in their turn.
export const goesFirst = (row: QueuedClaudeDispatch): boolean => row.options?.goesFirst === true
const sameBinding = (a: QueuedClaudeDispatch, b: QueuedClaudeDispatch) => BINDING.every(k => (a.options?.[k] ?? null) === (b.options?.[k] ?? null))
// Messages to send together with `lead`, in order. A carry-on (recoveryOf) binds the turn to one earlier helper,
// so it is always the last of its batch and at most one per batch.
export function batchAfter(lead: QueuedClaudeDispatch, waiting: readonly QueuedClaudeDispatch[]): QueuedClaudeDispatch[] {
  if (!appNotice(lead) || lead.options?.recoveryOf || goesFirst(lead)) return []
  const out: QueuedClaudeDispatch[] = []
  let chars = lead.text.length
  for (const row of waiting) {
    if (out.length + 1 >= BATCH_MAX || !appNotice(row) || !sameBinding(lead, row) || chars + row.text.length > BATCH_CHARS) break
    out.push(row); chars += row.text.length
    if (row.options?.recoveryOf) break
  }
  return out
}

// Unsent and past its freshUntil (ms): a notice whose words would no longer be true (owner's report 2026-11-20: thread
// checks written at 02:00 reached the orchestrator at 05:41, naming as stuck threads that had moved on or finished).
export const expiredAt = (row: QueuedClaudeDispatch, now: number): boolean =>
  row.state === 'pending' && typeof row.options?.freshUntil === 'number' && now > row.options.freshUntil

// A busy chat may take a recovery request hours after another worker has
// already picked it up. Only app-owned, unsent requests with explicit target
// ids can be retired. A mixed group, an absent run or an ambiguous delivery
// must never lose a report, a worker's question or the owner's instruction.
export function recoveryOvertaken(row: QueuedClaudeDispatch, facts: ClaudeDispatchDeps['recoveryFacts']): boolean {
  if (!facts || row.state !== 'pending' || !appNotice(row) || goesFirst(row)) return false
  const o = row.options
  if (o.workerRequest || o.handoverOf || o.threadCheck || o.pastQuestions) return false
  const targets = typeof o.recoveryOf === 'string' ? [o.recoveryOf]
    : !row.text.startsWith(HELP_LABEL_TAG) ? []
    : Array.isArray(o.repairThreads) ? o.repairThreads
    : typeof o.about === 'string' ? [o.about] : []
  if (!targets.length || !targets.every(id => typeof id === 'string' && id.length)) return false
  try {
    const { runs, marks } = facts(row.job.project)
    return targets.every(id => {
      const run = runs.find(r => r.id === id)
      if (!run) return false
      if (run.resolved || run.archived || run.finishedElsewhere) return true
      if (run.endedAt && (marks[id] === 'verified' || marks[id] === 'resolved')) return true
      if (!row.at) return false
      return run.startedAt > row.at || runs.some(next => next.continues === id && next.startedAt > row.at!)
    })
  } catch { return false }
}

export function createClaudeDispatch(d: ClaudeDispatchDeps) {
  const running = new Set<string>()
  const stamped = new Set<string>() // projects whose current turn echoed message ids (a producer that confirms reads)
  const now = () => d.now?.() ?? Date.now()
  const uncertainReason = d.uncertainReason ?? UNCERTAIN_DELIVERY
  let seq = 0
  const newId = () => d.newId?.() ?? `dispatch-${now().toString(36)}-${(seq++).toString(36)}`
  // Sent when Evani.App closed: its conversation is checked for it; without that check it is never replayed.
  // A day later an uncertain row is dropped (pending ones always wait: a weekly reset can be days off).
  const loaded = d.load()
  const inFlight = (s: QueuedClaudeDispatch['state']) => s === 'dispatching' || s === 'active' || s === 'check'
  const rows: QueuedClaudeDispatch[] = loaded.map(r => ({ ...r, at: r.at ?? now(), state: inFlight(r.state) ? (r.sentAs && d.inConversation ? 'check' as const : 'uncertain' as const) : r.state }))
    .filter(r => !(r.state === 'uncertain' && now() - r.at! > UNCERTAIN_KEEP_MS))
  const persist = () => d.save(structuredClone(rows))
  if (rows.length !== loaded.length || loaded.some(r => r.at === undefined || inFlight(r.state) && r.state !== 'check')) persist()
  // Held without sending: told once (a restart doesn't repeat it).
  const lost = (row: QueuedClaudeDispatch, why: string) => { try { d.lost?.(row, why) } catch { /* a listener's problem never loses the queue */ } }
  const uncertain = (row: QueuedClaudeDispatch, reason: string) => { row.state = 'uncertain'; row.reason = reason; row.told = true; persist(); d.held(row, reason); lost(row, reason) }
  // Still pending, for a reason the owner can't see otherwise: said once per reason, never silently.
  const waits = (row: QueuedClaudeDispatch, why: string | undefined) => {
    if (!why || row.reason === why) return
    row.reason = why; persist(); d.held(row, why)
  }
  // A refusal the queue can't get past (a move refused, placement failing): said once per message added to the
  // project's queue, never again on each wake-up (usage readings, room checks and the chat getting ready all drain).
  const refusalTold = new Map<string, string>()
  const refused = (project: string, row: QueuedClaudeDispatch, why: string) => {
    row.reason = why; persist()
    const newest = rows.filter(r => r.job.project === project && r.state === 'pending').at(-1)?.job.id ?? row.job.id
    const key = `${why}\n${newest}`
    if (refusalTold.get(project) === key) return
    refusalTold.set(project, key); d.held(row, why)
  }
  // The conversation moved account, changed model or was stopped since it was queued: the message follows it
  // (it is the same orchestrator; a stop or a move never throws away what waits for it). true: something changed.
  const restamp = (row: QueuedClaudeDispatch, c: DispatchCurrent): boolean => {
    const changed = row.job.owner !== c.owner || row.job.model !== c.model || !!c.account && row.job.current !== c.account || row.stop !== c.stop
    if (!changed) return false
    row.job.owner = c.owner; row.job.model = c.model; if (c.account) row.job.current = c.account; row.stop = c.stop
    persist(); return true
  }
  const remove = (row: QueuedClaudeDispatch) => { const i = rows.indexOf(row); if (i >= 0) rows.splice(i, 1) }
  const deliveredNow = (done: QueuedClaudeDispatch[]) => {
    if (!done.length) return
    for (const row of done) remove(row)
    persist()
    for (const row of done) { try { d.delivered?.(row) } catch { /* a listener's problem never loses the queue */ } }
  }
  // Take out this project's notices that ran out unsent (expiredAt); each sender hears of it once.
  function dropExpired(project: string): void {
    const t = now()
    const gone = rows.filter(r => r.job.project === project && (expiredAt(r, t) || recoveryOvertaken(r, d.recoveryFacts)))
    if (!gone.length) return
    for (const row of gone) remove(row)
    persist()
    for (const row of gone) { try { d.expired?.(row) } catch { /* a listener's problem never loses the queue */ } }
  }
  function enqueue(row: QueuedClaudeDispatch): Promise<void> {
    // The same notice already waiting or on its way is not queued twice (one given up as uncertain may be sent again).
    // An expired one waiting under the same id makes way for the fresh one.
    dropExpired(row.job.project)
    if (rows.some(r => r.job.id === row.job.id && r.state !== 'uncertain')) return Promise.resolve()
    rows.push({ ...row, at: row.at ?? now() }); persist()
    return drain(row.job.project)
  }
  // Its turn took these messages in (Claude's echoed message ids, or an OpenAI chat's "seen"): delivered.
  function taken(project: string, ids: readonly string[]): void {
    if (!ids.length) return
    stamped.add(project)
    const set = new Set(ids)
    deliveredNow(rows.filter(r => r.job.project === project && r.sentAs && set.has(r.sentAs) && (inFlight(r.state) || r.state === 'uncertain')))
  }
  async function check(project: string): Promise<void> {
    for (const row of rows.filter(r => r.job.project === project && r.state === 'check')) {
      const found = d.inConversation ? await d.inConversation(row).catch(() => undefined) : undefined
      if (!rows.includes(row) || row.state !== 'check') continue
      if (found === true) deliveredNow([row])
      else if (found === false) { row.state = 'pending'; delete row.waited; persist() }
      else uncertain(row, uncertainReason)
    }
  }
  // Into the running turn as a steer: Claude Code hands it over at the orchestrator's next step; the turn's end or its
  // echoed id confirms it, as for any message sent (ended, taken).
  function steerNow(row: QueuedClaudeDispatch): void {
    row.sentAs = (typeof row.options?.submissionId === 'string' && row.options.submissionId) || newId()
    delete row.waited
    row.state = 'dispatching'; persist()
    try { d.send(row); row.state = 'active'; persist() }
    catch (e) { uncertain(row, (e as Error).message) }
  }
  async function drain(project: string): Promise<void> {
    if (running.has(project)) return
    running.add(project)
    try {
      if (rows.some(r => r.job.project === project && r.state === 'check')) await check(project)
      dropExpired(project)
      // Crashed mid-send: say so once, while its chat is open (a closed chat would drop the notice).
      for (const row of rows) if (row.job.project === project && row.state === 'uncertain' && !row.told && d.current(row)?.open) {
        row.told = true; row.reason ??= uncertainReason; persist(); d.held(row, uncertainReason)
      }
      // The oldest first, always: a later message never overtakes one still waiting (except a handoff's own, goesFirst),
      // with one exception: Evani.App's own messages held by an open card (autoOnly) let the owner's own go past (OWN-11).
      const waitingRows = rows.filter(r => r.job.project === project && r.state === 'pending')
      for (const row of [...waitingRows.filter(goesFirst), ...waitingRows.filter(r => !goesFirst(r))]) {
        if (row.state !== 'pending' || !rows.includes(row)) continue // sent or withdrawn while waiting
        const before = d.current(row)
        if (!before) {
          let handed = false
          try { handed = !!d.handOff?.(row) } catch (e) { uncertain(row, (e as Error).message); continue }
          if (handed) { remove(row); persist(); continue }
          uncertain(row, PROJECT_GONE); continue
        }
        restamp(row, before)
        // Closed for now (a pause, an update, a move): nothing was sent, so it keeps waiting and goes when the
        // chat is back (its ready drains again). A notice now would be dropped with the closed chat.
        if (!before.open) break
        if (!before.safe) { waits(row, before.why); if (before.autoOnly) continue; break }
        // The owner's own message while the turn waits on his card: in now, as a steer (no new turn to place).
        if (before.steer) { steerNow(row); continue }
        await d.refresh()
        dropExpired(project)
        if (!rows.includes(row) || row.state !== 'pending') continue
        const current = d.current(row)
        // It changed while usage was checked (a Stop, a move, a model change, closed): nothing starts now; the
        // message keeps waiting for the conversation as it is now and is tried again.
        if (!current?.open || restamp(row, current)) { d.later?.(project); break }
        if (!current.safe) { waits(row, current.why); if (current.autoOnly) continue; break }
        if (current.steer) { steerNow(row); continue }
        const placed = d.reserve(row.job)
        if ('hold' in placed) {
          if (placed.duplicate) { row.state = 'uncertain'; row.reason = placed.hold; row.told = true; persist(); lost(row, placed.hold); continue }
          if (row.reason !== placed.hold) { row.reason = placed.hold; persist(); d.held(row, placed.hold) }
          continue
        }
        if (placed.account !== row.job.current && current.movable === false) {
          // Moving waits for its threads; the reservation is given back and the row waits, visibly (a thread's end drains again).
          d.release(row.job.id, true); waits(row, current.moveWhy); break
        }
        if (placed.account !== row.job.current) {
          try {
            const oldOwner = row.job.owner, nextOwner = await d.move(row, placed.account)
            for (const peer of rows) if (peer.job.project === project && peer.job.owner === oldOwner && peer.state === 'pending') {
              peer.job.owner = nextOwner; peer.job.current = placed.account
              peer.stop = d.current(peer)?.stop
            }
            persist()
            refusalTold.delete(project)
          }
          catch (e) { d.release(row.job.id, true); refused(project, row, (e as Error).message); break }
          dropExpired(project)
          if (!rows.includes(row) || row.state !== 'pending') { d.release(row.job.id, true); continue }
        }
        // Evani.App's own notices waiting behind it for the same task go in the same turn, each its own message.
        const after = d.current(row) ?? current
        const batch = [row, ...batchAfter(row, rows.filter(r => r.job.project === project && r.state === 'pending' && r !== row))]
        for (const b of batch) {
          if (b !== row) restamp(b, after)
          b.sentAs = (typeof b.options?.submissionId === 'string' && b.options.submissionId) || newId()
          delete b.waited
        }
        // Save the ambiguity window before sending, never after side effects.
        for (const b of batch) {
          b.state = 'dispatching'; persist()
          try { if (b === row) d.started(row.job.id); d.send(b); b.state = 'active'; persist() }
          catch (e) {
            // It never reached the chat (sendMessage refused it): said once, plainly; the rest of the batch waits.
            if (b === row) uncertain(b, (e as Error).message)
            else { b.state = 'pending'; delete b.sentAs; persist() }
            for (const rest of batch) if (rest.state === 'dispatching') { rest.state = 'pending'; delete rest.sentAs }
            persist()
            break
          }
        }
        break // one turn at a time; its end wakes the next one
      }
    } catch (e) {
      const row = rows.find(r => r.job.project === project && r.state === 'pending')
      if (row) refused(project, row, `Account placement is unavailable: ${(e as Error).message}. The request is kept pending.`)
    } finally { running.delete(project) }
  }
  // Its turn ended. A message it read was delivered already (taken). One it didn't: with a producer that never echoes
  // ids, an ok turn read it; one that still waits inside Claude Code gets one more turn; otherwise (the turn failed,
  // was stopped, or the chat closed for a move) the conversation is checked for it, and it is sent again if missing.
  function ended(project: string, outcome: DispatchTurnOutcome = 'ok'): void {
    const confirms = stamped.delete(project)
    if (!rows.some(row => row.job.project === project && row.state === 'active')) return
    const done: QueuedClaudeDispatch[] = [], gone: QueuedClaudeDispatch[] = []
    let checks = false
    for (const row of rows) {
      if (row.job.project !== project || row.state !== 'active') continue
      if (outcome === 'ok' && !confirms) done.push(row)
      else if (outcome === 'ok' && (row.waited ?? 0) < 1) row.waited = (row.waited ?? 0) + 1
      else if (d.inConversation && row.sentAs) { row.state = 'check'; checks = true }
      else if (outcome === 'ok') done.push(row)
      else { row.state = 'uncertain'; row.reason = uncertainReason; row.told = false; gone.push(row) }
    }
    if (done.length) deliveredNow(done)
    else persist()
    for (const row of gone) lost(row, uncertainReason)
    if (checks) void check(project).then(() => drain(project))
  }
  function moved(project: string, owner: string, nextOwner: string, account: string, stop: number): void {
    for (const row of rows) if (row.job.project === project && row.job.owner === owner && row.state === 'pending') {
      row.job.owner = nextOwner; row.job.current = account; row.stop = stop
    }
    persist()
  }
  // Is a message of this kind still waiting (not yet confirmed read)?
  const waiting = (pick: (row: QueuedClaudeDispatch) => boolean): boolean => rows.some(r => r.state !== 'uncertain' && pick(r))
  // Take back messages that never went (still 'pending': never sent, so nothing can have read them), e.g. a handoff
  // note request whose wait ran out: it must not reach the orchestrator later. Returns copies, with why each waited.
  function withdraw(project: string, pick: (row: QueuedClaudeDispatch) => boolean): QueuedClaudeDispatch[] {
    const gone = rows.filter(r => r.job.project === project && r.state === 'pending' && pick(r))
    if (!gone.length) return []
    for (const row of gone) remove(row)
    persist()
    return structuredClone(gone)
  }
  return { enqueue, drain, ended, moved, taken, check, waiting, withdraw, rows: () => structuredClone(rows) }
}
