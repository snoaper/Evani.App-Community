// Evani.commons: the runner (the clean rebuild's step A-6; the plan's DESIGN 3.1 and 8.3). One per project.
//
//   post(column, event)  ->  the state machine says what the column does next  ->  the ledger gets the lines and the
//   column's record in one write  ->  the requests ("effects") go to the modules  ->  what comes of each is posted back
//
// The state machine (src/shared/commonsMachine.ts) is a pure function; this is the only thing that carries out what it
// asks. Nothing else may start a helper, a fold, a pack or a send. Before the rebuild the same work was done by timers
// in the tab, each with its own idea of the state (the fault list's RC-2), so here:
//
// - One event at a time for the whole project. The column is read from the ledger, never from memory, so what the
//   machine sees is what the log says.
// - An event's lines and the records it changes are one write to the ledger. Only after it is on the disk does any
//   request leave.
// - The gate is checked again before each request (Hold all, the column's stop): under either nothing leaves, and
//   what a working helper or a running command hands in is still recorded.
// - A request is carried out only while it is the column's current step and nothing of it is in flight, waiting or
//   due. So a request applied twice changes nothing (the harness's invariant I5), and after a restart `recover` can
//   ask again for every step that was under way: each module looks for its own proof first.
// - The modules answer with an outcome; the runner turns it into the machine's event: a proof, a wait (never a try),
//   or a failure (a try; `final` blocks the column at once). An exception in a module is a failure, never a crash.
// - A blocked column's one notice is sent once: the log's `notice.sent` line is the proof it went.
//
// The runner owns no clock of its own beyond `now` for an event's time, and no timer: repair (repair.ts) posts
// `retry` and `resume`. No Electron here; the bridge wires the real modules.

import type { RootStarted } from './rootRepair.ts'
import crypto from 'node:crypto'
import { effectOf, next, stayOf } from '../../shared/commonsMachine.ts'
import type { Effect, MachineEvent } from '../../shared/commonsMachine.ts'
import { isRoundId, newRoundId, readStepId, COLUMN_ID_RE } from '../../shared/commonsRecords.ts'
import type { BlockRecord, ColumnRecord, EventType, GateRecord, RoundRecord, SeatRole, WaitReason } from '../../shared/commonsRecords.ts'
import { rebaseVerdict, verdict as judge } from '../../../platform/protocol/commonsQuality.ts'
import type { QualityBase, TrustedList } from '../../../platform/protocol/commonsQuality.ts'
import type { Gate } from './gate.ts'
import type { Ledger, LedgerLine, LedgerRecords } from './ledger.ts'
import type { Ensured, TurnEnd } from './starter.ts'

// What a module answers for a step. `done` and `already` carry the proof's data; `records`: the block or round as it
// is from this proof on (it rides on the proof's line in the log).
export type StepOutcome =
  | { done: Record<string, unknown>; records?: CarriedRecords }
  | { already: Record<string, unknown>; records?: CarriedRecords }
  | { wait: WaitReason; until: string; words: string }
  // A refusal may carry the round as it is from then on too (a send the website refused for good).
  // `attempt`: a fold's conflict with Evani.App's own import names the try its round's build takes again.
  // `next`, `files`, `one_time_merge`: the engine's route back to the round's own author (a fold's or a pack's refusal).
  | { refused: { code: string; words: string; final: boolean; attempt?: number; next?: 'author'; files?: string[]; one_time_merge?: boolean }; records?: CarriedRecords }
// How a helper's turn end is to be read (index.ts hostEvent): `answered`, its hand-in's background check ended and its
// outcome was taken on the column.
export interface TurnEndHow {
  answered?: boolean
}
export interface CarriedRecords {
  block?: BlockRecord
  round?: RoundRecord
}
export type CheckEffect = Extract<Effect, { do: 'sync.checkOnline' }>
export type EnsureEffect = Extract<Effect, { do: 'starter.ensure' }>
export type HandinEffect = Extract<Effect, { do: 'handin.fold' | 'handin.pack' | 'handin.send' }>
export type ScheduleEffect = Extract<Effect, { do: 'repair.schedule' }>
export type NotifyEffect = Extract<Effect, { do: 'repair.notify' }>
export type RootEffect = Extract<Effect, { do: 'repair.root' }>
export interface RunnerModules {
  checkOnline(effect: CheckEffect): Promise<StepOutcome>
  // The starter, with the step's brief made for it.
  ensure(effect: EnsureEffect): Promise<Ensured>
  fold(effect: HandinEffect): Promise<StepOutcome>
  pack(effect: HandinEffect): Promise<StepOutcome>
  send(effect: HandinEffect): Promise<StepOutcome>
  // Repair's timer for the next try.
  schedule(effect: ScheduleEffect): void
  // Tells the orchestrator once. True: it was told.
  notify(effect: NotifyEffect): Promise<boolean>
  // Starts a root-cause repair helper (commons/rootRepair.ts start; 7 Dec 2026). Left out: no repair helper ever starts,
  // and the repair ends at once with that reason.
  rootRepair?(effect: RootEffect): Promise<RootStarted>
}
// An event as it is posted: its time is the runner's, and a spare round id is added where the machine needs one.
type Loose<E> = E extends { at: string } ? Omit<E, 'at' | 'fresh_round' | 'running'> & { at?: string; fresh_round?: string; running?: boolean } : never
export type PostEvent = Loose<MachineEvent>
export interface PostOptions {
  // Who did it, as the log names them (owner, orchestrator, sync, handin, helper:<agent>…); left out: by the event's kind.
  who?: string
  records?: CarriedRecords
  // A review's hand-in (commons/index.ts roundReviewedNow): the run that handed it in, and whether a review it recorded with
  // no model may be read again (only its file could not be read then). Kept on the review's own line, never in the round.
  handIn?: { run: string; recheck: boolean }
}
export type Posted =
  // `ignored`: why the machine left the column as it was (the line is in the log), or null.
  | { ok: true; column: ColumnRecord; ignored: string | null; effects: Effect[] }
  | { ok: false; words: string }
export interface RunnerOptions {
  project: string
  ledger: Ledger
  gate: Gate
  now: () => number
  modules: RunnerModules
  freshRound?: () => string
  // A new ask's own id ("ask_" and 32 hex digits), made when a brief went to a helper (the hand-in binding). Left out: random.
  askId?: () => string
  // True while something of this column the runner does not carry out itself is still under way (a helper's hand-in
  // being checked in the background): it counts as a running command.
  busy?: (column: string) => boolean
  // Was the last hand-in for this step refused only for its research (TOOL-41)? The turn's end without a proof is then a try
  // that does not count toward the column's five (3 Dec 2026, Evani.Dev columns 214 to 218).
  researchRefused?: (step_id: string) => boolean
  // The last refusal of a hand-in for this step (its code and one plain line), when its checks refused it (8 Dec 2026,
  // Evani.Dev column 150): a turn that ends after it, without the proof, failed for that reason, not for "no proof", so
  // the automatic root-cause repair (REPO-47) is told the real cause. null: none was refused (then it is no-proof).
  lastRefusal?: (step_id: string) => { code: string; words: string } | null
  // Something of this column changed (the bridge tells the tab).
  onChange?: (column: string) => void
  // Why the seat's helper can't start now for want of room (its model with no allowance in the Claude bundle, its account's
  // allowance or credit used up), as a wait, or null. A start that sat with no helper while this says so is a wait, never
  // a failed try (3 Dec 2026: "the start was asked 5 minutes ago and no helper has started" during a Claude usage limit).
  roomWait?: (column: string, role: SeatRole) => { reason: 'usage' | 'credit'; until: string; words: string } | null
}
export interface Runner {
  readonly project: string
  post(column: string, event: PostEvent, options?: PostOptions): Promise<Posted>
  // Carries out one request of the machine. Safe to call again with the same request.
  apply(effect: Effect): Promise<void>
  // A helper's turn ended (the starter's reading of it): the seat's line, and what it means for the step.
  // `how.answered`: the turn's hand-in was checked in the background and its outcome is on the column (never a failed try).
  turnEnded(end: TurnEnd, how?: TurnEndHow): Promise<void>
  // A seat whose helper's end was never recorded, read from the host (starter.reconcile): the seat's line only, so the
  // column's step and tries stay as they are. Only while the ledger still has that helper in that seat at work.
  seatSettled(column: string, role: SeatRole, agent: string, to: 'idle' | 'ended'): Promise<boolean>
  // After a restart: asks again for every step that was under way, and for a notice that never went.
  recover(): Promise<void>
  // One column as recover would; a column of another project, or none, changes nothing.
  recoverColumn(column: string): Promise<void>
  // Repair's look at a column whose seat is still "starting" (STUCK_START_MS): a start nobody is asking for any more is
  // asked once more; one asked longer ago than that with no helper yet is a failed try with its reason. True: it acted.
  unstick(column: string): Promise<boolean>
  // True while a command of this column (the online check, a fold, a pack, a send) is running.
  running(column: string): boolean
  // Resolves when nothing is being posted or carried out any more.
  settle(): Promise<void>
}

// A start that is still being asked of the helper host counts too: it can wait there (the tab's helper limit, the computer queue)
// for longer than the idle rule's ten minutes, and waiting for a slot is not "nothing moved" (24 Nov 2026, column 94 burned
// all five idle resumes on a review that was only queued).
const COMMANDS = new Set<Effect['do']>(['sync.checkOnline', 'starter.ensure', 'handin.fold', 'handin.pack', 'handin.send'])
// How long a seat may stay "starting" with no helper before repair's clock looks at it (unstick). A real start takes up to
// a few minutes when the PC is busy or the Claude bundle is placing it (27 Nov 2026: 54 s and 2 min 49 s), so this is
// past that, and well inside the idle rule's ten minutes.
export const STUCK_START_MS = 300_000
// A start this process is still asking the helper host for is waiting there (the tab's helper limit, the computer queue,
// room in the Claude bundle, a card for the owner), not lost: it is a queue, never a failed try, until it has waited this
// long (2 Dec 2026, Evani.Dev column 186, Scree slopes: "The review failed 5 times: the reviewer's start was asked 5
// minutes ago and no helper has started yet": each try queued behind the first start in the seat's lane, so all five
// failed at 5 minutes while that one start was still waiting its turn at the host).
export const HOST_QUEUE_MS = 2 * 60 * 60_000
const MACHINE_LINES = new Set<EventType>(['step.entered', 'verdict', 'blocked', 'result.ignored', 'run.started', 'round.outcome'])
const STEP_WHO: Record<string, string> = { check_online: 'sync', build: 'starter', review: 'starter', fold: 'handin', pack: 'handin', send: 'handin' }
const LOG_WHO = new Set(['owner', 'orchestrator', 'machine', 'starter', 'handin', 'sync', 'repair', 'migrate'])
const ROLE_OF: Record<string, SeatRole> = { build: 'author', review: 'reviewer' }
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
// A log line's words as the ledger takes them (commonsRecords.ts eventProblem: one plain line of 1 to 400 characters).
// 4 Dec 2026 (Evani.Dev column 157): "The build was refused for good: <the engine's own reason>" ran past 400 characters
// with a long dry-run refusal, the ledger refused the whole write, the refusal was lost without a word, and the author's
// turn end then counted as a try "without the step's proof". Every line is made to fit here, once, whatever wrote it.
export const LOG_WORDS_MAX = 400
export function logWords(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : ''
  if (s === '') return '(no words were given)'
  return s.length <= LOG_WORDS_MAX ? s : `${s.slice(0, LOG_WORDS_MAX - 1).trimEnd()}…`
}
const codeOf = (v: unknown): string => (typeof v === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(v) ? v : 'failed')
const projectOf = (column: string): string => column.slice(0, column.lastIndexOf(':'))

// Who the log names for an event that came with no name.
function whoOf(event: PostEvent): string {
  switch (event.type) {
    case 'go':
    case 'submit': return event.run?.started_by === 'owner' ? 'owner' : 'machine'
    case 'stop.on': return LOG_WHO.has(event.by) || /^helper:/.test(event.by) ? event.by : 'machine'
    case 'retry': return event.by === 'owner' ? 'owner' : 'repair'
    case 'settings.set': return event.by === 'owner' ? 'owner' : 'machine'
    case 'resume':
    case 'notice.sent': return 'repair'
    case 'seat.started':
    case 'seat.woken':
    case 'seat.ended': return 'starter'
    case 'step.proof':
    case 'review.recorded':
    case 'step.wait':
    case 'step.failed': return STEP_WHO[readStepId(event.step_id)?.step ?? ''] ?? 'machine'
    default: return 'machine'
  }
}

// Why a review read again (review.attested) is not the very review on record with only its reviewer's model filled in, or
// null: the round on record named its reviewer with no model, the seat is the same, and nothing else of the round differs.
const canonOf = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x))
export function attestedProblem(stored: RoundRecord | null, given: unknown): string | null {
  if (stored === null || stored.review === null) return 'that round has no review on record'
  const g = typeof given === 'object' && given !== null ? (given as RoundRecord) : null
  if (g === null || typeof g.review !== 'object' || g.review === null || typeof g.review.reviewer !== 'object' || g.review.reviewer === null) return 'the review read again has no round record'
  const was = stored.review.reviewer
  if (was.attested !== false || was.model !== '') return 'the review on record names its reviewer’s model already'
  if (g.review.reviewer.seat !== was.seat || g.review.reviewer.attested !== true) return 'the review read again names another reviewer than the one on record'
  const strip = (r: RoundRecord) => ({ ...r, verdict: null, review: { ...(r.review as object), reviewer: null } })
  if (canonOf(strip(stored)) !== canonOf(strip(g))) return 'the review read again is not the review on record'
  return null
}

export function openRunner(options: RunnerOptions): Runner {
  const { project, ledger, gate, now, modules } = options
  const fresh = options.freshRound ?? (() => newRoundId(now()))
  const newAsk = options.askId ?? (() => `ask_${crypto.randomBytes(16).toString('hex')}`)
  const iso = (): string => new Date(now()).toISOString()
  // One event at a time.
  let queue: Promise<unknown> = Promise.resolve()
  // Requests being carried out, by what they are for.
  const inFlight = new Map<string, Promise<void>>()
  // When this process began asking for each start still under way (by the request's key), the starts unstick asked once
  // more (step id -> when), and the steps it failed as stuck: a late wait or failure of those is not counted twice.
  const askedAt = new Map<string, number>()
  const relaunched = new Map<string, number>()
  const gaveUp = new Set<string>()
  const busy = new Set<Promise<unknown>>()
  const track = <T>(p: Promise<T>): Promise<T> => {
    busy.add(p)
    void p.then(() => busy.delete(p), () => busy.delete(p))
    return p
  }
  const mine = (column: unknown): column is string => typeof column === 'string' && COLUMN_ID_RE.test(column) && projectOf(column) === project
  const keyOf = (effect: Effect): string => `${effect.do}#${'step_id' in effect ? effect.step_id : `${effect.column}#${effect.code}`}`

  // A step that waits in a queue (the tab's helper limit, a busy PC) is asked again every 30 s, and each ask came back as
  // another "step.wait" and another "Done waiting" line (data.waited; "The wait is over" before 27 Nov 2026): eight queued columns wrote ~30 lines a minute and pushed
  // every real event out of the log (24 Nov 2026). Now the log says it once when the wait starts and once when the step
  // really starts. The repeats are still written (the column's record rides on them) but marked `quiet`, which the
  // ledger keeps out of its log tail (ledger.ts). Memory is per column and in this process: after a restart the first
  // line is written again, which is all it costs.
  const queued = new Map<string, { step_id: string; words: string; over: LedgerLine | null }>()
  function quietQueue(column: string, lines: LedgerLine[]): { lines: LedgerLine[]; commit(): void } {
    let q = queued.get(column) ?? null
    const out: LedgerLine[] = []
    for (const l of lines) {
      if (l.type === 'result.ignored') {
        out.push(l)
        continue
      }
      // A start held for room in the Claude bundle (a model at its weekly limit, 27 Nov 2026) is asked again every few
      // minutes until the reset, so its repeats are quiet too.
      const waiting = l.type === 'step.wait' && l.step_id !== undefined && (l.data?.reason === 'queue' || l.data?.reason === 'busy' || l.data?.reason === 'usage' || l.data?.reason === 'credit')
      if (waiting && q !== null && q.step_id === l.step_id && q.words === l.words) out.push({ ...l, data: { ...(l.data ?? {}), quiet: true } })
      else if (waiting) {
        q = { step_id: l.step_id as string, words: l.words, over: null }
        out.push(l)
      } else if (q !== null && l.type === 'step.entered' && (typeof l.data?.waited === 'string' || /^The wait is over/.test(l.words))) {
        // Held back: written only if the step really starts (no wait follows).
        q = { ...q, over: l }
        out.push({ ...l, data: { ...(l.data ?? {}), quiet: true } })
      } else {
        if (q !== null && q.over !== null) out.push(q.over)
        q = null
        out.push(l)
      }
    }
    return { lines: out, commit: () => void (q === null ? queued.delete(column) : queued.set(column, q)) }
  }

  async function postNow(column: string, event: PostEvent, opts: PostOptions): Promise<Posted> {
    if (!mine(column)) return { ok: false, words: 'This column is not one of this project’s: nothing was changed' }
    const was = ledger.column(column)
    if (was === null) return { ok: false, words: `There is no column ${column}: nothing was changed` }
    const at = typeof event.at === 'string' ? event.at : iso()
    const e = { ...event, at } as Record<string, unknown>
    if ((e.type === 'step.proof' || e.type === 'review.recorded' || e.type === 'review.attested' || e.type === 'step.failed') && !isRoundId(e.fresh_round)) e.fresh_round = fresh()
    if (e.type === 'resume' && typeof e.running !== 'boolean') e.running = running(column)
    const carried: LedgerRecords = { ...(opts.records ?? {}) }
    // A review read again (the machine's review.attested) is only ever the very review on record, which named its reviewer
    // with no model: the same round, the same scores, the same seat, only the reviewer's model filled in.
    if (e.type === 'review.attested') {
      const wrong = attestedProblem(ledger.round(typeof e.round === 'object' && e.round !== null ? String((e.round as RoundRecord).round) : ''), e.round)
      if (wrong !== null) return { ok: false, words: `Nothing was changed: ${wrong}` }
    }
    if ((e.type === 'review.recorded' || e.type === 'review.attested') && typeof e.round === 'object' && e.round !== null) {
      // The verdict is part of the round's record from the moment its review is: the one bar, worked out once. A re-base
      // round (kind "rebase", 29 Nov 2026) has its own bar: trusted and no lower than live, never a win (rebaseVerdict).
      const r0 = e.round as RoundRecord
      const b0 = (e.base ?? null) as QualityBase | null
      const round = { ...r0, verdict: r0.kind === 'rebase' ? rebaseVerdict(r0, b0, e.list as TrustedList) : judge(r0, b0, e.list as TrustedList) }
      e.round = round
      carried.round = round
    }
    // A gate that cannot be read for sure holds everything.
    const out = next(was, e as unknown as MachineEvent, (gate.known() ?? null) as unknown as GateRecord)
    const ignored = out.log.length === 1 && out.log[0].type === 'result.ignored' && out.effects.length === 0 && JSON.stringify(out.column) === JSON.stringify(was)
    // A round that reached its one final result (4 Dec 2026, docs/evani-commons.md 5.66) says so on a line of its own, last,
    // so the log keeps every round's result with its reasons, as the column's record keeps the newest.
    const decided = out.column.outcome
    if (!ignored && decided !== undefined && JSON.stringify(decided) !== JSON.stringify(was.outcome ?? null)) out.log.push({ type: 'round.outcome', words: decided.words, data: { ...decided } })
    if (out.log.length === 0) {
      // Nothing to write (a resume that found nothing to do; a lift that only owes a blocked column its notice).
      for (const effect of out.effects) void apply(effect)
      return { ok: true, column: was, ignored: null, effects: out.effects }
    }
    const who = typeof opts.who === 'string' && opts.who !== '' ? opts.who : whoOf(event)
    const lines: LedgerLine[] = out.log.map((l) => {
      const id = l.step_id === undefined ? null : readStepId(l.step_id)
      // A verdict on an earlier round of the column (a review read again) names that round.
      const round = id !== null ? id.round : (l.type === 'verdict' || l.type === 'round.outcome') && isRoundId(l.data?.round) ? (l.data.round as string) : l.type === 'round.outcome' ? null : out.column.round
      const data = l.type === 'review.recorded' && e.type === 'review.recorded' && opts.handIn !== undefined ? { ...(l.data ?? {}), run: opts.handIn.run, recheck: opts.handIn.recheck === true } : l.data
      // A hand-in the binding refused names the helper whose hand-in it was (the owner's side reads who and why).
      const handInRefused = l.type === 'result.ignored' && l.data?.refused === 'hand-in'
      return { at, who: MACHINE_LINES.has(l.type) && !handInRefused ? 'machine' : who, type: l.type, words: logWords(l.words), data, column, ...(round ? { round } : {}), ...(l.step_id === undefined ? {} : { step_id: l.step_id }) }
    })
    const quiet = quietQueue(column, lines)
    try {
      await ledger.append(quiet.lines, ignored ? undefined : { ...carried, column: out.column })
      quiet.commit()
    } catch (error) {
      return { ok: false, words: `Nothing was changed: ${line((error as Error)?.message, 'the ledger refused the write')}` }
    }
    options.onChange?.(column)
    if (ignored) return { ok: true, column: out.column, ignored: out.log[0].words, effects: [] }
    // Only now, with the event on the disk, do its requests leave.
    for (const effect of out.effects) void apply(effect)
    return { ok: true, column: out.column, ignored: null, effects: out.effects }
  }

  function post(column: string, event: PostEvent, opts: PostOptions = {}): Promise<Posted> {
    const run = queue.then(() => postNow(column, event, opts))
    queue = run.catch(() => {})
    return track(run)
  }

  // Is this request still what its column is asking for? Under Hold all or a stop nothing is.
  function current(effect: Effect): boolean {
    if (!mine(effect.column) || gate.closed(effect.column) !== null) return false
    const c = ledger.column(effect.column)
    if (c === null || c.stop !== null) return false
    if (effect.do === 'repair.notify') return c.blocked !== null && c.blocked.code === effect.code && !noticeSent(effect.column) && !c.root?.active
    // A repair's start: only while its column is blocked and still asks for it (its start owed, or its wait for room over).
    if (effect.do === 'repair.root') {
      const a = c.root?.active ?? null
      return c.blocked !== null && a !== null && a.id === effect.id && (a.state === 'asked' || (a.state === 'waiting' && (a.until === undefined || Date.parse(a.until) <= now())))
    }
    if (c.blocked !== null) return false
    if (effect.do === 'repair.schedule') return c.tries.retry_at === effect.due
    if (c.wait !== null || c.tries.retry_at !== null) return false
    const now1 = effectOf(c)
    return now1 !== null && now1.do === effect.do && 'step_id' in now1 && now1.step_id === effect.step_id
  }
  // Did the notice for the column's block go? The log says: a `notice.sent` after its newest `blocked`, anywhere in it
  // (ledger.ts notice; not only its last 1000 lines, which lost the blocks of the day before after a restart).
  function noticeSent(column: string): boolean {
    return ledger.notice(column)?.sent === true
  }

  // `run`: the column's run when the request was carried out (apply: the run that made it). Every result names it, so one
  // that comes back after a Stop then Go, or a Submit, is never taken in the new run (commonsMachine.ts runBoundProblem).
  async function outcomeOf(effect: CheckEffect | HandinEffect, run: string, ask: () => Promise<StepOutcome>): Promise<void> {
    let o: StepOutcome
    try {
      o = await ask()
    } catch (error) {
      o = { refused: { code: 'error', words: line((error as Error)?.message, 'it gave no reason'), final: false } }
    }
    const { step_id, column } = effect
    if ('done' in o || 'already' in o) await post(column, { type: 'step.proof', step_id, run, data: 'done' in o ? o.done : o.already }, o.records ? { records: o.records } : {})
    else if ('wait' in o) await post(column, { type: 'step.wait', step_id, run, reason: o.wait, until: o.until, words: line(o.words, 'Waiting') })
    else if ('refused' in o) await post(column, { type: 'step.failed', step_id, run, code: codeOf(o.refused.code), words: line(o.refused.words, 'no reason was given'), final: o.refused.final === true, ...(Number.isInteger(o.refused.attempt) ? { attempt: o.refused.attempt } : {}), ...(o.refused.next === 'author' ? { next: 'author' as const } : {}), ...(Array.isArray(o.refused.files) && o.refused.files.length ? { files: o.refused.files.slice(0, 30) } : {}), ...(o.refused.one_time_merge === true ? { one_time_merge: true } : {}) }, o.records ? { records: o.records } : {})
    else await post(column, { type: 'step.failed', step_id, run, code: 'error', words: 'The step gave an answer that is not an outcome', final: false })
  }

  // `stay`: the column's stay when a start was asked for (the hand-in binding: a brief is an ask only in the stay it was
  // asked in). `run`: the column's run then ('' for none), named on every result (the run binding).
  async function carryOut(effect: Effect, stay: number, run: string): Promise<void> {
    switch (effect.do) {
      case 'sync.checkOnline': return outcomeOf(effect, run, () => modules.checkOnline(effect))
      case 'handin.fold': return outcomeOf(effect, run, () => modules.fold(effect))
      case 'handin.pack': return outcomeOf(effect, run, () => modules.pack(effect))
      case 'handin.send': return outcomeOf(effect, run, () => modules.send(effect))
      case 'starter.ensure': {
        let r: Ensured
        try {
          r = await modules.ensure(effect)
        } catch (error) {
          r = { fail: line((error as Error)?.message, 'the starter gave no reason') }
        }
        const { step_id, column, role } = effect
        // A start unstick already failed as stuck: the try is counted. Its helper, if one came after all, is still
        // recorded below (it is the seat's, at work on the round); a late wait, failure or "never got it" is not counted again.
        const late = gaveUp.has(step_id)
        // The seat's earlier helper runs on another model or effort than this step asks for, and the starter let it go: the
        // column's record names it no more either (27 Nov 2026, column 143: the build read "starting" with the old Opus
        // author's id, and a start held for room for Fable left the seat naming it, idle, through the whole wait).
        if (r.released !== undefined) {
          const was = ledger.column(column)?.seats[role]
          if (was !== undefined && was.agent === r.released && was.state !== 'working') await post(column, { type: 'seat.ended', role, agent: r.released, vacate: true, ...(r.releasedWhy ? { why: r.releasedWhy } : {}) }, { who: 'starter' })
        }
        // The step was settled without a helper (a re-score that is no longer needed, cancelled with its own line by the
        // event that settled it): nothing more is written for this request, and nobody was started or woken.
        if ('settled' in r) return
        if ('started' in r) {
          // The same turn again is nothing new: no line. Unless the log never got the line of its start (the app
          // died between the host's start and the write, found by the failure matrix): the helper is at work and
          // the column's record does not name it, so its proof would be refused as not its step. It is written now.
          const seat = ledger.column(column)?.seats[role]
          const unrecorded = r.how === 'same' && r.working === true && seat?.agent !== r.started
          // The seat's helper still at work on an earlier turn (the starter's `still`): the log says so once, and the column's
          // record has the seat working, so the idle rule leaves it alone until the turn ends.
          const still = r.how === 'same' && r.still === true && !unrecorded && seat !== undefined && seat.state !== 'working'
          // A fresh helper that takes the seat over from another one (after a restart the helper before it is
          // never woken: it is replaced on its thread): the log says that the earlier one's seat ended, so it never
          // shows two helpers in one seat (found by the kill-and-restart sweep).
          if ((r.how === 'started' || unrecorded) && seat !== undefined && seat.agent !== '' && seat.agent !== r.started && seat.state !== 'ended') await post(column, { type: 'seat.ended', role, agent: seat.agent })
          // The step's brief went to this helper (a start, or a wake with it): Evani.App's own ask, with its own id, the stay
          // and run the brief was made in and the lock it was made from. The machine records it as the seat's open ask, the
          // only one a hand-in of this seat is taken against (commonsMachine.ts handInProblem). "Still at work" delivered
          // nothing, so it makes no ask; nor does "the same turn" whose line the log already has. The same turn whose line the
          // log never got (the app died between the host's start and the write) did deliver this step's brief (`briefed`: the
          // host's answer to this step's own start request): its ask is written now with its line.
          const asked = r.how === 'started' || r.how === 'woken' || (unrecorded && r.briefed === true) ? { ask: newAsk(), step_id, stay: r.asked !== undefined ? r.asked.stay : stay, ...(r.asked !== undefined ? { run: r.asked.run } : {}), ...(r.asked?.lock !== undefined ? { lock: r.asked.lock } : {}), ...(r.asked?.closeup === true ? { closeup: 1 } : {}), ...(r.asked?.brief !== undefined ? { brief: r.asked.brief } : {}) } : {}
          // A seat moved to another account of the Claude bundle for room for its model: its line says so (starter.ts moveSeat).
          const moved = typeof r.moved === 'string' && r.moved !== '' ? { moved: r.moved } : {}
          // A fresh helper started in place of a stale link (8 Dec 2026, starter.ts startNew): its line says so.
          const replaced = r.how === 'started' && typeof r.replaced === 'string' && r.replaced !== '' ? { replaced: r.replaced } : {}
          if (r.how !== 'same' || unrecorded) await post(column, { type: r.how === 'woken' ? 'seat.woken' : 'seat.started', role, agent: r.started, ...asked, ...moved, ...replaced })
          else if (still) await post(column, { type: 'seat.woken', role, agent: r.started, still: true })
          // (3 Dec 2026, Evani.Dev columns 214-230: the same with the seat already idle, ended or none wrote nothing at all, and
          // the column sat on its step with nobody at work for good. Now that is a failed try too, unless a hand-in of the
          // column is still being checked: that moves it on, or gives the step back, itself.)
          else if (seat !== undefined && seat.state !== 'working' && !(late && !r.working) && (seat.state === 'starting' || (!r.working && options.busy?.(column) !== true))) {
            // "The same turn" while the column's record still has the seat starting (27 Nov 2026, Evani.Dev column 143: it sat
            // at "starting" for good, nobody at work, and the tab's Retry said nothing was blocked). The record says what is
            // true now: the helper at work is the seat's; one whose turn is over never got this step, so the step failed
            // to start (a try, tried again after its wait, and blocked with its reason after the last).
            if (r.working) await post(column, { type: 'seat.started', role, agent: r.started })
            else await post(column, { type: 'step.failed', step_id, run, code: 'not-started', words: `The ${role}’s helper (${r.started}) was handed back with its turn over: it never got this step`, final: false })
          }
        } else if (late) return
        else if ('wait' in r) await post(column, { type: 'step.wait', step_id, run, reason: r.wait, until: r.until, words: line(r.words, 'Waiting') })
        // A failure that is no try (the bridge's code and final: no brief could be made, so nobody got anything) blocks at once
        // with its own code; any other is a start that failed, a try like any other.
        else await post(column, { type: 'step.failed', step_id, run, code: r.final === true && typeof r.code === 'string' ? codeOf(r.code) : 'start-failed', words: line(r.fail, 'the helper did not start'), final: r.final === true })
        return
      }
      case 'repair.schedule':
        modules.schedule(effect)
        return
      // A root-cause repair (7 Dec 2026): its helper started, its wait for room (the real reason, once; never a counted
      // try), or why no repair helper can start at all (the repair ends once with that reason; nothing loops).
      case 'repair.root': {
        let r: RootStarted
        try {
          r = modules.rootRepair ? await modules.rootRepair(effect) : { fail: 'No repair helper can be started from here' }
        } catch (error) {
          r = { fail: line((error as Error)?.message, 'the repair helper did not start') }
        }
        if ('skip' in r) return
        if ('started' in r) await post(effect.column, { type: 'repair.started', id: effect.id, agent: r.started }, { who: 'starter' })
        else if ('wait' in r) await post(effect.column, { type: 'repair.wait', id: effect.id, words: line(r.wait, 'no room for its helper yet'), until: r.until }, { who: 'starter' })
        else await post(effect.column, { type: 'repair.ended', id: effect.id, outcome: 'not-started', cause: line(r.fail, 'the repair helper did not start'), words: 'No repair helper ran, so nothing was changed' }, { who: 'starter' })
        return
      }
      case 'repair.notify': {
        let told = false
        try {
          told = (await modules.notify(effect)) === true
        } catch {
          told = false
        }
        if (told) await post(effect.column, { type: 'notice.sent', code: effect.code, run: run === '' ? null : run })
      }
    }
  }

  function apply(effect: Effect): Promise<void> {
    const was = ledger.column(effect.column)
    // A fold, a pack or a send is the same request only within one run (the fifth safety review, O1): its step id names the
    // round and the try, not the run, and a new run of the same round starts again at try 1. Joined to the old run's request,
    // the new run's answer came with the old run's name, was refused by the run binding, and the step sat until the idle
    // rule's ten minutes asked it again. Now each run asks for itself at once; the module still does the work once (handin.ts
    // `once`, per round), and looks for its own proof first, so nothing is folded, packed or sent twice.
    const key = effect.do.startsWith('handin.') ? `${keyOf(effect)}#${was?.run?.id ?? ''}` : keyOf(effect)
    const going = inFlight.get(key)
    if (going) return going
    if (!current(effect)) return Promise.resolve()
    const run = carryOut(effect, was === null ? 0 : stayOf(was), was?.run?.id ?? '')
      .catch(() => {})
      .finally(() => {
        if (inFlight.get(key) === run) {
          inFlight.delete(key)
          askedAt.delete(key)
        }
      })
    inFlight.set(key, run)
    if (effect.do === 'starter.ensure') askedAt.set(key, now())
    return track(run)
  }

  // A seat still "starting" with nobody at work (27 Nov 2026, Evani.Dev columns 143 and 144: both entered their build just
  // before Evani.App closed for an update; the start the closing app had asked for was lost with it, the one recover asked
  // again sat on the host for minutes, and nothing was written: no seat line, no wait, no failure, until a manual Retry).
  // Repair's clock asks here once the seat has been starting for STUCK_START_MS:
  // - nobody is asking for its start any more (lost in a restart, or an answer that wrote nothing): it is asked once more;
  // - its start has been asked for STUCK_START_MS with no helper (or the one more ask came to nothing): a failed try with its
  //   reason, tried again after its wait and blocked with its reason after the last (the machine's tries).
  // Never a second helper: a try asked while the first is still under way waits behind it in the seat's own lane (the
  // starter's, and the host's column guard), and a helper that comes after all is the seat's, at work on the round.
  async function unstick(column: string): Promise<boolean> {
    if (!mine(column)) return false
    await queue
    if (gate.closed(column) !== null) return false
    const c = ledger.column(column)
    if (c === null || c.stop !== null || c.blocked !== null || c.wait !== null || c.tries.retry_at !== null) return false
    const role = ROLE_OF[c.step]
    // Nobody at work on the step: "starting", or (3 Dec 2026, Evani.Dev columns 214-230) idle, ended or none with the step's
    // start lost or never answered. A helper at work is left alone.
    if (role === undefined || c.seats[role].state === 'working') return false
    if (c.progress !== null && (role === 'author' ? c.progress.built : c.progress.reviewed)) return false
    // A helper's hand-in of this column still being checked: it moves the column on, or gives its step back, itself.
    if (options.busy?.(column) === true) return false
    const asked = effectOf(c)
    if (asked === null || asked.do !== 'starter.ensure') return false
    const t = now()
    const since = askedAt.get(keyOf(asked)) ?? (inFlight.has(keyOf(asked)) ? t : (relaunched.get(asked.step_id) ?? null))
    if (since === null) {
      relaunched.set(asked.step_id, t)
      void apply(asked)
      return true
    }
    // Still being asked of the host by this process: it waits its turn there (HOST_QUEUE_MS), never a failed try before that.
    const inHost = inFlight.has(keyOf(asked))
    if (t - since < (inHost ? HOST_QUEUE_MS : STUCK_START_MS)) return false
    gaveUp.add(asked.step_id)
    // No room for its helper now (a usage limit, an account's allowance or credit used up): the start waits for it, and the
    // step is asked again when it ends. A helper that comes after all is still the seat's (carryOut records it).
    let room: ReturnType<NonNullable<RunnerOptions['roomWait']>> = null
    try {
      room = options.roomWait?.(column, role) ?? null
    } catch {
      room = null
    }
    if (room !== null) {
      const w = await post(column, { type: 'step.wait', step_id: asked.step_id, run: c.run?.id ?? '', reason: room.reason, until: room.until, words: line(room.words, 'Waiting for room') })
      return w.ok && w.ignored === null
    }
    const mins = Math.max(1, Math.round((t - since) / 60_000))
    const p = await post(column, { type: 'step.failed', step_id: asked.step_id, run: c.run?.id ?? '', code: 'not-started', words: inHost ? `The ${role}’s start has waited at the helper host for ${mins} minutes and no helper has started yet` : `The ${role}’s start was asked ${mins} minute${mins === 1 ? '' : 's'} ago and no helper has started yet`, final: false })
    return p.ok && p.ignored === null
  }

  function running(column: string): boolean {
    if (options.busy?.(column) === true) return true
    for (const key of inFlight.keys()) {
      const [what, id] = key.split('#')
      if (COMMANDS.has(what as Effect['do']) && readStepId(id)?.column === column) return true
    }
    return false
  }

  // The step of the column that this helper's turn was for, when the column is still on it and its proof has not come.
  function openStepOf(end: TurnEnd): string | null {
    const c = ledger.column(end.seat.column)
    if (c === null || c.round === null || c.progress === null) return null
    if (ROLE_OF[c.step] !== end.seat.role || (c.step === 'build' ? c.progress.built : c.progress.reviewed)) return null
    const id = end.step_id === null ? null : readStepId(end.step_id)
    if (id !== null && id.round !== c.round) return null
    // A turn of an earlier try of this step (its end handled late, after a hand-in check that ran meanwhile, by which time an
    // automatic fix or a retry had asked the next try): its end says nothing about the try asked now (4 Dec 2026).
    if (id !== null && id.step === c.step && id.attempt < c.attempt) return null
    const now1 = effectOf(c)
    return now1 !== null && 'step_id' in now1 ? now1.step_id : null
  }

  // Is the step this role works on open on the column: its step, no proof yet?
  function openFor(column: string, role: SeatRole): boolean {
    const c = ledger.column(column)
    if (c === null || c.round === null || c.progress === null) return false
    return ROLE_OF[c.step] === role && !(c.step === 'build' ? c.progress.built : c.progress.reviewed)
  }

  async function seatSettled(column: string, role: SeatRole, agent: string, to: 'idle' | 'ended'): Promise<boolean> {
    if (!mine(column)) return false
    const seat = ledger.column(column)?.seats[role]
    if (seat === undefined || seat.agent !== agent || (seat.state !== 'working' && seat.state !== 'starting')) return false
    const p = await post(column, { type: 'seat.ended', role, agent, release: true as const, ...(to === 'idle' ? { idle: true as const } : {}) }, { who: 'starter' })
    return p.ok && p.ignored === null
  }

  async function turnEnded(end: TurnEnd, how: TurnEndHow = {}): Promise<void> {
    const { column, role } = end.seat
    if (!mine(column)) return
    const o = end.outcome
    // A turn whose hand-in was answered "recorded" and checked in the background, its outcome now on the column (its proof,
    // or its refusal with the reason): the turn handed its step in, so its end is never a try without a proof (4 Dec 2026,
    // Evani.Dev column 157). Only the seat's line is settled.
    if (how.answered === true) {
      if ('idle' in o) await seatSettled(column, role, end.agent, 'idle')
      else await post(column, { type: 'seat.ended', role, agent: end.agent })
      return
    }
    const step_id = openStepOf(end)
    // The run the turn's step was open in: its failure or wait is taken only in that run (the run binding).
    const run = ledger.column(column)?.run?.id ?? ''
    if ('idle' in o) {
      // Its turn is over and the proof never came: a failed try (the helper's last words are never read for a result).
      if (step_id !== null) {
        const research = role === 'author' && options.researchRefused?.(step_id) === true
        const refused = research ? null : (options.lastRefusal?.(step_id) ?? null)
        if (refused !== null) await post(column, { type: 'step.failed', step_id, run, code: refused.code, words: line(`The ${role}’s turn ended after its hand-in was refused, without the step’s proof: ${refused.words}`, 'The hand-in was refused'), final: false })
        else await post(column, { type: 'step.failed', step_id, run, code: research ? 'no-research' : 'no-proof', words: research ? `The ${role}’s turn ended after its research was refused, without the step’s proof` : `The ${role}’s turn ended without the step’s proof`, final: false })
      }
      // The step its role works on is not open (the column moved on, or is not on a round): nothing above would say the
      // helper's turn is over, and the column's record would have its seat at work for good (25 Nov 2026, column 96).
      else if (!openFor(column, role)) await seatSettled(column, role, end.agent, 'idle')
      return
    }
    await post(column, { type: 'seat.ended', role, agent: end.agent })
    if (step_id === null) return
    if ('wait' in o) await post(column, { type: 'step.wait', step_id, run, reason: o.wait, until: o.until, words: line(o.words, 'Waiting') })
    else if ('fail' in o) await post(column, { type: 'step.failed', step_id, run, code: 'helper-failed', words: line(o.fail, 'the helper failed'), final: false })
    else await post(column, { type: 'step.failed', step_id, run, code: 'seat-ended', words: `The ${role}’s helper was ${o.ended === 'archived' ? 'archived' : 'stopped'} before the step’s proof came`, final: false })
  }

  function recoverOne(c: ColumnRecord): void {
    if (gate.closed(c.column) !== null || c.stop !== null) return
    if (c.blocked !== null) {
      // A repair at work keeps the notice back; its start is asked again when it is owed (apply checks that it is).
      const a = c.root?.active
      if (a) {
        void apply({ do: 'repair.root', column: c.column, code: a.cls, id: a.id })
        return
      }
      // The gate is open, so the one notice is owed if the log does not show it went.
      void apply({ do: 'repair.notify', column: c.column, code: c.blocked.code, words: c.blocked.words })
      return
    }
    // A helper's hand-in of this column still being checked (one Evani.App took before it closed, checked again now):
    // its step is not asked of the helper again; the hand-in moves the column on, or fails its step, when it ends.
    if (options.busy?.(c.column) === true) return
    const asked = effectOf(c)
    if (asked === null || !('step_id' in asked)) return
    if (c.tries.retry_at !== null) void apply({ do: 'repair.schedule', step_id: asked.step_id, column: c.column, due: c.tries.retry_at, after_ms: Math.max(0, Date.parse(c.tries.retry_at) - now()) })
    else if (c.wait === null) void apply(asked)
  }
  async function recover(): Promise<void> {
    await queue
    for (const c of Object.values(ledger.columns(project))) recoverOne(c)
  }
  // One column, as recover would (a resumed hand-in that ended with nothing recorded gives its step back).
  async function recoverColumn(column: string): Promise<void> {
    await queue
    const c = ledger.column(column)
    if (c !== null && mine(column)) recoverOne(c)
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 10_000; i++) {
      await queue
      if (busy.size === 0) return
      await Promise.allSettled([...busy])
    }
  }

  return { project, post, apply, turnEnded, seatSettled, recover, recoverColumn, unstick, running, settle }
}
