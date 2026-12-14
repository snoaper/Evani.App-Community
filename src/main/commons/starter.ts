// Evani.commons: the starter (the clean rebuild's step A-4; the plan's DESIGN 5.1). The one place that starts, wakes
// or stops a commons helper.
//
//   ensure(seat, step_id, brief) -> { started, how } | { wait, until, words } | { fail }
//   stop(seat, why)              ends the seat; it is never woken again
//   status(seat)                 the seat, from the starter's own record
//   turnEnded(agent, end)        the host says a helper's turn ended: what that means for its seat
//
// Before the rebuild seventeen timers in the tab could each start or wake a helper (the fault list's RC-2, RC-3): a
// start was de-duplicated by its title (F-25), a helper the owner had archived was woken again (F-13), a start still
// waiting for a place could not be cancelled (F-14), a refused read of the helper list stopped authors starting
// (F-20), a paused thread or a turn cut by the usage limit counted as a failed try (F-16, F-22), and a replacement was
// reported archived because the helper before it was (F-23). So here:
//
// - One seat per (column, role), and one request at a time per seat. A seat has at most one helper; a request that
//   comes while it works on another step is a wait, never a second helper.
// - Idempotency is by step id only. A step id the seat is serving, or served last, is the same turn. A new step id
//   on an idle seat wakes its helper; on an ended seat it starts a fresh helper.
// - A seat that was archived or stopped is ended in this record and no path wakes it: only a new request opens a new
//   helper, on a new thread. A helper that ended any other way (a failure, the usage limit, a restart) is replaced by
//   one that carries its thread on.
// - A seat's state is this record. What the host later says about a helper that is no longer the seat's is ignored.
//   After a restart the record is seeded from the column's record in the ledger, which cannot say what happened to
//   the helper while the app was closed: such a helper is never woken, it is replaced on its thread, and the host
//   refuses that while the old one still works.
// - Every refusal of the host is mapped to a wait (busy, queue, usage, held) with its own time, or to one real
//   failure. Only a failure counts as a try. A start that waits is a record here (`queued`), not a thread, so it can
//   be cancelled.
// - Each start names its own request id and, as its placement id, the step id and the number of this start (A-5): a
//   start tried again is a new request, so the Claude bundle picks the account that has room now.
// - The gate is checked again before anything is asked of the host: under Hold all or a stop nothing starts or wakes.
// - The starter reads no list of helpers and keeps no timer: it acts only when the runner asks.
//
// It calls the helper host through `StarterHost` (in the app: src/main/tabAbilitiesCore.ts start, send and stop, wired
// by the bridge); nothing else calls those for commons. It writes nothing itself: the runner records what it answers
// (seat.started, seat.woken, seat.ended, step.wait, step.failed) through the state machine. No Electron here.

import crypto from 'node:crypto'
import { readStepId, COLUMN_ID_RE, SEAT_ROLES } from '../../shared/commonsRecords.ts'
import type { ColumnSeat, SeatRole, SeatState, WaitReason } from '../../shared/commonsRecords.ts'
import { HOLD_UNTIL, isCreditRefusal } from '../../shared/commonsMachine.ts'
import { isLimitHit, limitResetAt, limitTextWithReset } from '../../shared/limitHit.ts'
import { ownerWords, plainWaitWords } from '../../shared/commonsOwnerWords.ts'
import type { SeatMove } from '../../shared/commonsSeatMove.ts'
import { CONTINUES_UNKNOWN } from '../../shared/continuesUnknown.ts'
import type { Gate } from './gate.ts'

// The host's answer codes the starter reads (src/shared/rpc.ts and tabAbilities.ts ABILITY_RPC).
export const HOST_BUSY = -32009
export const HOST_RATE = -32005
export const HOST_FAILED = -32000
// The host's invalid-params answer (src/shared/rpc.ts), and the words it gave a carry-on of an unknown helper before the answer
// had a reason of its own (tabAbilitiesCore.ts start).
export const HOST_INVALID = -32602
const STALE_LINK_WORDS = /continues names a helper this tab didn[’']t start in this project/i
// How long a wait lasts when the host names no time.
export const DEFAULT_WAIT_MS = 15_000
// How long a step waits for another worker that carries its helper's thread on (not the seat's own helper).
export const CARRIED_WAIT_MS = 600_000
export const USAGE_WAIT_MS = 300_000
// A start refused for credit (an account's allowance used up, a credit or provider limit reached) whose reset nobody can
// name is looked at again after this long: quietly, from Evani.App's own reading first (StarterOptions.room), so the host
// is never asked to start past the limit.
export const CREDIT_WAIT_MS = 30 * 60_000
// A turn cut by the network (ENOTFOUND, ECONNREFUSED: 3 Dec 2026 ~00:54, Evani.Dev columns 178, 187, 199, 204, 205, 207
// "Its turn failed") or by a limit its own words name waits, a longer pause each time, never a failed try; after this many
// in a row on one seat it counts as a failed try after all, so a turn that can never end well still ends in one reason.
export const TEMP_END_WAITS = 8
export const tempEndAfterMs = (n: number): number => Math.min(15 * 60_000, 60_000 * 2 ** Math.max(0, n - 1))
// An account a seat moved away from for want of room for its model is not moved back to for this long (its reading can lag
// behind the refusal; after this a fresh reading decides again).
export const MOVE_AVOID_MS = 30 * 60_000
// A start is asked again under a new request id at most this often in one request (each earlier one ended).
const MAX_STARTS_PER_CALL = 6

export interface SeatRef {
  column: string
  role: SeatRole
}
// What a helper is asked to do: made from the step (briefs.ts). `wake`: the words for a helper that is woken (it has
// its first brief already); the whole brief when left out.
export interface BriefSpec {
  title: string
  brief: string
  wake?: string
  worker?: string
  topic?: string
  // A fresh helper on `worker` (the owner's Submit's trusted re-score, tab 1.5.131): the seat's helper is not woken for
  // it, nor carried on, unless it is one started for such a brief on that same worker.
  fresh?: boolean
  // The request a fresh start is for (the owner's Submit: its run id). A helper an earlier fresh start made for another
  // request, even on the same worker, is never woken or carried on for this one (27 Nov 2026, column 143).
  freshFor?: string
  // The model the step asks for, as the owner reads it ("Fable 5.2"): a start held for room names it in its wait.
  model?: string
  // 2 Dec 2026 (workshopModels.ts): a seat on a ChatGPT or model provider's model: the account it starts on (by name) and,
  // on ChatGPT, the model id and effort. Left out: a Claude helper type (its worker sets the model).
  route?: { account: string; model?: string; effort?: string }
}
// A start as the host gets it. `continues`: the helper whose thread the new one carries on.
export interface HostStart {
  title: string
  brief: string
  // A seat's role, or a root-cause repair helper's own lane (commons/rootRepair.ts: never a seat's).
  role: SeatRole | 'repair'
  column: string
  requestId: string
  placement: string
  continues?: string
  // The host's name for the helper (one per kind: tabAbilities.ts helperKeyOf). Left out: its role and title. A fresh start
  // names its own (freshKeyName), so the host never wakes the seat's kept helper for it.
  key?: string
  worker?: string
  topic?: string
  route?: { account: string; model?: string; effort?: string }
  // 4 Dec 2026: a Claude seat moved to another account of the owner's Claude bundle that has room for its model (its id):
  // the helper host starts it there (moveSeat). Never with `route`, never outside the bundle.
  account?: string
}
export interface HostRefusal {
  ok: false
  code: number
  words: string
  // A busy answer's reason (BusyData): paused, room, parallel, packers, helper-busy, notice-rate.
  reason?: string
  // helper-busy: the helper that is still at work, and the other worker carrying its thread on when that is who works.
  agentId?: string
  carrier?: string
  retryAfterMs?: number
  // The usage limit stopped it.
  usage?: boolean
}
// A refusal for credit or allowance is a wait, never a try (the words: commonsMachine.ts isCreditRefusal).
export { isCreditRefusal }
// A turn that ended on the network, not on its work: the address could not be looked up, or the connection was refused or cut.
const NETWORK_TEXT = /\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b|getaddrinfo|unable to connect to (?:the )?api|network (?:error|is unreachable)|fetch failed|socket hang up/i
export const isNetworkEnd = (words: unknown): boolean => typeof words === 'string' && NETWORK_TEXT.test(words)
// The account's own state, for a seat that runs on one (a ChatGPT or provider account, by its name): why it can't take work
// now and when it is expected to have room again (ms; null when nothing says), or null when it has room or nobody can say.
export type AccountRoom = (account: string) => { why: string; until: number | null } | null
// `state` as the host names it (AgentState); `duplicate`: this request id was answered before, with this helper.
// `columnLive`: nothing was started: the host handed back the column's own live helper of this role instead
// (tabAbilitiesCore.ts columnGuard), and no brief went to it.
// `reused`: nothing was started either: the host woke the tab's kept helper of that kind with the brief instead
// (tabAbilitiesCore.ts startKept, one helper per kind), which a fresh start never takes.
export type HostStarted = { ok: true; agentId: string; state?: string; duplicate?: boolean; columnLive?: true; reused?: true }
// How a helper stands on the host, for a seat whose end was never recorded (25 Nov 2026, Evani.Dev column 96): `working`
// is at work (or waiting on a job of its own: not ended); `idle` finished its turn and can be woken; `ended` is closed,
// archived, stopped or gone (`cause` as the host gives it); `unknown` is anything the host could not say, and is never
// read as an end.
export interface HostState {
  state: 'working' | 'idle' | 'ended' | 'unknown'
  cause?: string
  // The helper type it runs on (its worker), when the host names it.
  worker?: string
}
export interface StarterHost {
  start(spec: HostStart): Promise<HostStarted | HostRefusal>
  wake(agentId: string, text: string, requestId: string): Promise<HostStarted | HostRefusal>
  stop(agentId: string, why: string): Promise<{ ok: true } | HostRefusal>
  // Left out: nothing is ever released on the host's word.
  state?(agentId: string): Promise<HostState>
}

export type Waiting = { wait: WaitReason; until: string; words: string }
// `working`: the helper is at work on the step now (false: its turn is over and it waits to be woken).
// `still`: the seat's helper is still at work on an earlier turn (after a restart, or on a step before this one): nothing
// was started or woken, and this step waits, quietly, for that turn to end.
// `released`: the seat's earlier helper, which runs on another helper type than this step asks for (another model or
// effort: a Run again draft moved the seat), was let go here and is never the seat's again (the runner lets the column's
// record go of it too). The step's helper is a fresh one on the type it asks for, whatever came of its start. A fresh
// helper asked for on the same type (the owner's Submit's re-score) lets the earlier one go the same way (`releasedWhy`:
// why, for the column's log).
// `settled`: the step needed no helper (the bridge settled it another way, with its own line): nothing was started or woken.
// `asked` (the bridge's, commons/index.ts ensure): the column's stay and run the step's brief was made in, and the locked
// reference and certified prompt version it was made from. The runner puts them on the seat's line with the ask's own id
// when the brief was delivered (a start or a wake), so the machine can record what Evani.App asked (the hand-in binding).
// `briefed` (with "same"): this very step's brief did go to that helper (the host's answer to this step's own start request,
// or a start or wake of it this starter made): the same turn, whose seat line the log may never have got (the app died in
// between). Left out: nothing says the brief went out (the helper is at work on an earlier turn, `still`).
// `released` with `replaced` and `sentBrief` (8 Dec 2026, Evani.Dev column 147): the host refused to carry on the seat's earlier helper
// because it has no record of it (a stale link: its id was left in the seat's record by a hand-over that never made
// it). Nothing was ever started on that refusal: a fresh helper was asked for in the same step instead, on the same brief
// with one paragraph added that tells it to carry on from the round's files (`sentBrief`: the text that went out, for the
// record of what Evani.App asked), and the seat's stale id is let go (`released`). `replaced`: the line the seat's
// start puts in the column's log. It is never a try of the step.
// `fail` with `code` and `final` (the bridge's, 7 Dec 2026): a failure that is no try of the step (NO_BRIEF: no brief could
// be made, so no helper got anything): the column blocks at once with it, and nothing is counted.
export type Ensured = ({ started: string; how: 'started' | 'woken' | 'same'; working: boolean; words: string; still?: true; briefed?: true } | Waiting | { fail: string; code?: string; final?: true } | { settled: string }) & { released?: string; releasedWhy?: string; asked?: BriefMade; moved?: string; replaced?: string; sentBrief?: string }
export interface BriefMade {
  stay: number
  run: string
  lock?: { reference_sha256: string; prompt_version: number }
  // The author's brief stated the close-up crop rule (TOOL-45): its ask is marked, and its build must hand the crops in.
  closeup?: true
  // What the helper was told: the SHA-256 of the text that went out, and the brief's notes file when it had one (the
  // seat's line keeps both: commonsMachine.ts AskedRef.brief).
  brief?: { sha256: string; notes?: { path: string; sha256: string } }
}
// Why a seat ended: `archived` and `stopped` are never carried on.
export interface SeatStatus {
  column: string
  role: SeatRole
  agent: string
  state: SeatState
  step_id: string | null
  queued: { step_id: string; reason: WaitReason; until: string } | null
  ended: string | null
}
// The end of a helper's turn, as the host reports it (the tab's `result` event: AgentResult.how, AgentEndCause).
export interface TurnEndIn {
  how: string
  cause: string
  words?: string
  retryAfterMs?: number
  // The helper's own last words (the result's text), read only for a limit or a network error that ended its turn.
  output?: string
}
// What it means for the seat. `idle`: its turn ended and it can be woken (whether its proof came is the runner's to
// say). `ended`: the seat is over (archived or stopped). A wait or a failure is for the step the helper was on.
export interface TurnEnd {
  seat: SeatRef
  agent: string
  step_id: string | null
  outcome: { idle: true } | { ended: string } | Waiting | { fail: string }
}
export interface Starter {
  ensure(seat: SeatRef, step_id: string, brief: BriefSpec): Promise<Ensured>
  stop(seat: SeatRef, why: string): Promise<{ ended: string | null; cancelled: boolean; words: string }>
  status(seat: SeatRef): SeatStatus
  seats(): SeatStatus[]
  turnEnded(agentId: string, end: TurnEndIn): TurnEnd | null
  // Asks the host how the seat's helper stands, when the record says it is at work: an end that was never recorded (a
  // restart in between, a thread closed by hand) is read here. A helper at work, or one the host cannot speak for, is never
  // touched. Gives what the seat is now, or null when it stays as it is.
  reconcile(seat: SeatRef): Promise<{ agent: string; to: 'idle' | 'ended' } | null>
}
export interface StarterOptions {
  gate: Pick<Gate, 'closed'>
  host: StarterHost
  now: () => number
  // The seat as the column's record in the ledger holds it (after a restart), or null.
  seated?: (column: string, role: SeatRole) => ColumnSeat | null
  // Left out: a seat's account is never looked at before a start, and a credit refusal waits CREDIT_WAIT_MS.
  room?: AccountRoom
  // 4 Dec 2026 (the owner: "if Evani Commons runs out of usage, it can switch to another account that has usage
  // automatically"): a Claude seat whose helper was cut because its account had no room left for its model. Where it moves:
  // an account in the Claude bundle with room for the same model now, or why none has (it waits for credit then), or null
  // when nothing can say (the start goes on as before, placed by the bundle). `avoid`: accounts it moved away from lately.
  // Left out: a seat never moves by itself.
  move?: (seat: SeatRef, brief: BriefSpec, cut: { agent: string; avoid: readonly string[] }) => SeatMove | null
  // Did this helper's last turn end on a usage or model allowance limit, by Evani.App's own record of its run? Read when a
  // carry-on is refused because that helper is "still working" (after a restart, or a turn whose end never came here).
  cut?: (agent: string) => boolean
}

interface Seat {
  column: string
  role: SeatRole
  agent: string
  state: SeatState
  // The step id the seat's helper serves, or served last.
  turn: string | null
  // The step id whose brief this starter saw go to the seat's helper (a start, a wake, or the host's answer to that step's
  // own start request); never set by "still at work", which delivers nothing (the hand-in binding: `Ensured.briefed`).
  briefed: string | null
  queued: SeatStatus['queued']
  ended: string | null
  // Known only from the ledger's record: its helper is never woken on that word alone.
  unsure: boolean
  // Starts asked for each step id, so each has its own request and placement id.
  starts: Map<string, number>
  wakes: number
  // The worker of a fresh start (`BriefSpec.fresh`) this seat's helper was started on; '' for any other start.
  fresh: string
  // The helper type the seat's helper was started on here; '' when not known (seeded from the ledger, or a start that named
  // none): the host is asked when it matters.
  worker: string
  // The account (by name) the seat's helper was started or woken on ('' for a Claude helper type), and how many turn ends
  // in a row waited for the network or for a limit their own words named (TEMP_END_WAITS).
  account: string
  tempEnds: number
  // The seat's Claude helper whose turn was cut because its account had no room left for its model (a usage-limit end, a
  // limit its own words named, a wake refused for usage): the seat's next step moves it (moveSeat). null: nothing was cut.
  cut: string | null
  // The accounts (by id) the seat moved away from, and when (MOVE_AVOID_MS).
  left: Map<string, number>
}

// What a fresh start is keyed by: its worker ('' for the host's default), never empty.
const freshKey = (brief: BriefSpec): string => `fresh:${brief.worker ?? ''}${brief.freshFor ? `#${brief.freshFor}` : ''}`
// The host's name for a fresh start's helper (HostStart.key; tabAbilities.ts helperKeyOf): its own, one per seat and request.
const freshKeyName = (s: { column: string; role: SeatRole }, brief: BriefSpec): string => `cf-${crypto.createHash('sha256').update(`${s.column}\u0000${s.role}\u0000${freshKey(brief)}`).digest('hex').slice(0, 24)}`
// The host's name for the fresh helper that replaced a stale link (HostStart.key): one per seat and stale id, so no kept helper of
// the seat's title is woken for it, and a start asked again for the same stale id is the same helper.
const staleKeyName = (s: { column: string; role: SeatRole }, stale: string): string => `cl-${crypto.createHash('sha256').update(`${s.column}\u0000${s.role}\u0000stale:${stale}`).digest('hex').slice(0, 24)}`
// One paragraph added to the brief of a fresh helper that replaced a stale link: what it is told about the round's files. The
// brief itself (and its notes file, written again on every try) is unchanged and comes first.
export const STALE_LINK_NOTE = (role: SeatRole): string =>
  `EVANI.APP: You are a new session. The ${role} session that worked on this round before you could not be carried on (Evani.App's record of it was stale), so nothing of its conversation reaches you. Its work is in the files: before you start, read the brief's notes file if the brief names one, any hand-over file in your worktree and in the round's work folder, and your worktree's git log and status, and carry on from there instead of starting over. Take your own step id from this brief.`
const ROLE_STEP: Record<SeatRole, string> = { author: 'build', reviewer: 'review' }
const NEVER_CARRIED_ON = new Set(['archived', 'stopped'])
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
const live = (state: SeatState): boolean => state === 'starting' || state === 'working'
const hostWorking = (state: unknown): boolean => state === undefined || state === 'starting' || state === 'working'
// A request id the host takes (up to 100 letters, digits or . _ : -): one per start or wake, the same for the same one.
export const requestIdOf = (step_id: string, kind: 'start' | 'wake', n: number): string => `cs-${crypto.createHash('sha256').update(`${step_id}\0${kind}\0${n}`).digest('hex').slice(0, 32)}`
// A start's placement id: the step id and which start of it this is ("…/build/2/s1").
export const placementOf = (step_id: string, n: number): string => `${step_id}/s${n}`

// The first reset the Claude bundle names for a held start ("#3 Claude resets Nov 30, 2:01am (Europe/Copenhagen)",
// claudePlacement.ts firstBundleFree and resetPhrase), or null.
const RESET_RE = /\(([^()]*?\bresets [^()]*?(?:\([^()]*\))?)\)/
export function resetOf(words: unknown): string | null {
  const m = typeof words === 'string' ? RESET_RE.exec(words) : null
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 120) : null
}
// A start held for room in the Claude bundle (a model at its weekly limit on every account that has it, say): one plain
// line that keeps the reset time, which the bundle's own words put last, past where a line is cut. The model is never
// changed for it and nothing moves to OpenAI or a paid key: the start is asked again, and placed where there is room.
// `model`: the model as the owner reads it ("Fable 5.2"), when the step names it: the wait then says plainly what it waits
// for and until when ("Waiting for Fable 5.2 until Nov 30, 2:00am (Europe/Copenhagen) …", 27 Nov 2026, column 143).
export function usageWords(raw: unknown, model?: string): string {
  const reset = resetOf(raw)
  const name = typeof model === 'string' ? line(model, '').slice(0, 60) : ''
  if (name !== '') {
    const when = reset === null ? '' : reset.replace(/^.*?resets\s+/, '')
    return line(`Waiting for ${name}${when ? ` until ${when}` : ''}: no account in the Claude bundle has room for it now. It starts by itself as soon as one has, on ${name} as chosen`, `Waiting for ${name}`)
  }
  if (reset === null) return line(raw, 'Waiting for room in the Claude bundle')
  return line(`Waiting for room in the Claude bundle for this helper’s model (kept as chosen): it starts by itself once there is room, at the latest when ${reset}`, 'Waiting for room in the Claude bundle')
}

// A refusal of the host as a wait, or null when it is a real failure.
// The wait's words are the owner's (the Workshop shows them as its reason): the host's own words when they are plain, else
// plain words for the wait (27 Nov 2026, Evani.Dev column 143: "It is working. Send again when its result comes
// (evani.on("agent"))." was written for the tab's code, and the board showed it). A helper still at work says so plainly.
export function waitOf(r: HostRefusal, now: number, model?: string): Waiting | null {
  const after = typeof r.retryAfterMs === 'number' && r.retryAfterMs > 0 ? Math.round(r.retryAfterMs) : null
  const until = (fallback: number): string => new Date(now + (after ?? fallback)).toISOString()
  const plain = (wait: WaitReason): string => (r.reason === 'helper-busy' ? plainWaitWords('busy') : ownerWords(line(r.words, ''), plainWaitWords(wait)))
  if (r.usage === true || (r.code !== HOST_BUSY && r.code !== HOST_RATE && isLimitHit(r.words))) return { wait: 'usage', until: until(USAGE_WAIT_MS), words: usageWords(ownerWords(r.words, ''), model) }
  if (r.code === HOST_RATE) return { wait: 'busy', until: until(DEFAULT_WAIT_MS), words: plain('busy') }
  if (isCreditRefusal(r.words)) return creditWait(r.words, null, now)
  if (r.code !== HOST_BUSY) return null
  if (r.reason === 'paused') return { wait: 'held', until: until(DEFAULT_WAIT_MS), words: plain('held') }
  if (r.reason === 'room') return { wait: 'usage', until: until(USAGE_WAIT_MS), words: usageWords(ownerWords(r.words, ''), model) }
  if (r.reason === 'parallel' || r.reason === 'packers') return { wait: 'queue', until: until(DEFAULT_WAIT_MS), words: plain('queue') }
  return { wait: 'busy', until: until(DEFAULT_WAIT_MS), words: plain('busy') }
}

// A start (or a wake) refused for credit or allowance, as a wait: the Workshop shows it waiting for credit, never in Needs
// you, and it is never one of the step's tries. It ends at `until` (the account's reset, when known) and the step asks
// again then; before that the seat's account is looked at first, so nothing is asked of the host past the limit.
export function creditWait(why: unknown, until: number | null, now: number): Waiting {
  const bare = typeof why === 'string' ? why.replace(/^(?:\s*(?:the helper didn[’']t start(?: yet)?|it wasn[’']t woken|the worker wasn[’']t started|the (?:author|reviewer) was not started):)+\s*/i, '') : ''
  const said = ownerWords(line(bare, ''), '').replace(/[.\s]+$/, '')
  const at = until !== null && until > now ? until : now + CREDIT_WAIT_MS
  return { wait: 'credit', until: new Date(at).toISOString(), words: line(`Waiting for credit: ${said || 'its account’s allowance is used up'}. It starts by itself once that resets, never past the limit; this is not a failed try`, 'Waiting for credit') }
}

export function openStarter(options: StarterOptions): Starter {
  const { gate, host, now } = options
  const seats = new Map<string, Seat>()
  const lanes = new Map<string, Promise<unknown>>()
  const key = (seat: SeatRef): string => `${seat.column}#${seat.role}`
  const okSeat = (seat: unknown): seat is SeatRef =>
    typeof seat === 'object' && seat !== null && typeof (seat as SeatRef).column === 'string' && COLUMN_ID_RE.test((seat as SeatRef).column) && (SEAT_ROLES as readonly string[]).includes((seat as SeatRef).role)

  function seatOf(ref: SeatRef): Seat {
    const k = key(ref)
    let s = seats.get(k)
    if (!s) {
      const was = options.seated?.(ref.column, ref.role) ?? null
      const known = was !== null && was.agent !== '' && was.state !== 'none'
      s = { column: ref.column, role: ref.role, agent: known ? was.agent : '', state: known ? was.state : 'none', turn: null, briefed: null, queued: null, ended: null, unsure: known, starts: new Map(), wakes: 0, fresh: '', worker: '', account: '', tempEnds: 0, cut: null, left: new Map() }
      seats.set(k, s)
    }
    return s
  }
  const shown = (s: Seat): SeatStatus => ({ column: s.column, role: s.role, agent: s.agent, state: s.state, step_id: s.turn, queued: s.queued === null ? null : { ...s.queued }, ended: s.ended })
  // One request at a time per seat, so two at the same moment cannot both find it free.
  function inTurn<T>(k: string, act: () => Promise<T>): Promise<T> {
    const run = (lanes.get(k) ?? Promise.resolve()).then(act, act)
    const kept = run.catch(() => {})
    lanes.set(k, kept)
    void kept.then(() => {
      if (lanes.get(k) === kept) lanes.delete(k)
    })
    return run
  }
  const waiting = (s: Seat, step_id: string, w: Waiting): Waiting => {
    s.queued = { step_id, reason: w.wait, until: w.until }
    return w
  }
  const fail = (s: Seat, words: string): Ensured => {
    s.queued = null
    return { fail: words }
  }
  // The seat's helper is still at work (24 Nov 2026, column 81: after a restart the start of a step that carries it on
  // was refused "still working" every 30 s, and each refusal became a wait and a fresh try). It is the seat's helper at
  // work, not a refusal: the step is its turn from now on, and when that turn ends the machine asks again.
  const stillAtWork = (s: Seat, step_id: string, agent: string): Ensured => {
    s.agent = agent
    s.state = 'working'
    s.turn = step_id
    s.queued = null
    s.ended = null
    s.unsure = false
    return { started: agent, how: 'same', working: true, still: true, words: `The ${s.role}’s helper is still at work (${agent}): this step waits for its turn to end` }
  }
  const heldWords = (column: string): Waiting | null => {
    const closed = gate.closed(column)
    return closed === null ? null : { wait: 'held', until: HOLD_UNTIL, words: closed.words }
  }
  // The seat's account as Evani.App reads it now: why it can't take work and until when, or null (room, or nobody can say).
  const roomOf = (account: string | undefined): { why: string; until: number | null } | null => {
    if (!account || options.room === undefined) return null
    try {
      // Only a want of allowance or credit waits; any other reason (signed out, a refused key) is the start's to say.
      const r = options.room(account)
      return r !== null && isCreditRefusal(r.why) ? r : null
    } catch {
      return null
    }
  }
  // A credit wait ends at the account's own reset when Evani.App can read it.
  const roomed = (w: Waiting, brief: BriefSpec): Waiting => {
    if (w.wait !== 'credit') return w
    const r = roomOf(brief.route?.account)
    return r !== null && r.until !== null && r.until > now() ? { ...w, until: new Date(r.until).toISOString() } : w
  }

  // Evani.App's own record says this helper's last turn was cut by a usage or model allowance limit.
  const cutBefore = (agent: string): boolean => {
    if (options.cut === undefined || options.move === undefined || agent === '') return false
    try {
      return options.cut(agent) === true
    } catch {
      return false
    }
  }
  // 4 Dec 2026 (the owner: "if Evani Commons runs out of usage, it can switch to another account that has usage
  // automatically"): a Claude seat whose helper was cut because its account had no room left for its model moves to an
  // account of the owner's Claude bundle that has room for the same model now (StarterOptions.move, shared/commonsSeatMove.ts):
  // the cut helper is let go (its turn is over; it may still hold the column "working" on a background job) and a fresh one
  // carries its thread on there, on the same model, so the maker and reviewer records stay one model. None has room: the
  // step waits for credit until the first reset. Never an OpenAI account, a model provider or a paid key, and nothing under
  // Hold all (the gate is read first, in ensureNow). null: nothing can say; the start goes on as before.
  async function moveSeat(s: Seat, step_id: string, brief: BriefSpec): Promise<Ensured | null> {
    const cut = s.cut
    if (cut === null || options.move === undefined || brief.route !== undefined) return null
    const t = now()
    for (const [id, at] of s.left) if (t - at >= MOVE_AVOID_MS) s.left.delete(id)
    let m: SeatMove | null
    try {
      m = options.move({ column: s.column, role: s.role }, brief, { agent: cut, avoid: [...s.left.keys()] })
    } catch {
      m = null
    }
    if (m === null) return null
    if ('none' in m) return waiting(s, step_id, creditWait(m.none, m.until, t))
    // The cut helper's turn is over: it is ended in this record before it is stopped, so its stop's end changes nothing here.
    s.state = 'ended'
    if (s.ended === null || !NEVER_CARRIED_ON.has(s.ended)) s.ended = 'usage'
    s.unsure = false
    if (m.from !== '') s.left.set(m.from, t)
    const from = m.fromName !== '' ? m.fromName : 'its account'
    try {
      await host.stop(cut, `Its account (${from}) has no ${m.model} allowance left: the ${s.role} carries on on ${m.name}, on ${m.model}`)
    } catch {
      // The start below says whether it is still in the way.
    }
    const out = await startNew(s, step_id, brief, false, null, new Set<string>(), m.account)
    if (!('started' in out)) return out
    s.cut = null
    return { ...out, moved: line(`moved to ${m.name} (${m.model} allowance used up on ${from})`, 'moved to another account of the Claude bundle') }
  }

  // A fresh helper asked for (the owner's Submit's re-score) on a seat whose helper is not the one made for that request
  // (27 Nov 2026, Evani.Dev column 143: the Submit's start named no helper to carry on, the host read that as "the tab's one
  // reviewer" (startKept: one helper per kind, keyed by role and title, and a seat's title is the same every round), woke
  // the old one with the brief, and the starter wrote it down as started). So a fresh start goes to the host under a name
  // of its own (`key`, freshKeyName): no kept helper of the seat's title is woken for it, while the host's own guards (a
  // helper of the column at work, or one whose thread another worker carries on) still answer first. An answer that hands
  // an earlier helper back anyway is refused (startNew). Only once a new session has started is the seat's earlier helper
  // let go: stopped on the host (the host started one, so none of this column and role was at work beside it) and named
  // with the reason, for the column's record. Never before: a start held for room leaves it as it is, and never wakes it.
  async function startFresh(s: Seat, step_id: string, brief: BriefSpec): Promise<Ensured> {
    const renew = brief.fresh === true && s.fresh !== freshKey(brief)
    if (!renew) return startNew(s, step_id, brief, false, null)
    const prior = s.agent !== '' ? s.agent : null
    const closed = new Set<string>()
    const out = await startNew(s, step_id, brief, true, prior, closed)
    if (prior === null || !('started' in out) || out.how !== 'started' || out.started === prior) return out
    // Closed already while the start went ahead (the host handed it back as the column's idle one): not stopped twice.
    if (!closed.has(prior)) try {
      await host.stop(prior, `A fresh ${s.role}${brief.model ? ` on ${line(brief.model, '').slice(0, 60)}` : ''} took its step: this one is not used again`)
    } catch {
      // It is let go in this record whatever the host says; it is never the seat's again.
    }
    return { ...out, released: prior, releasedWhy: `a fresh ${s.role}${brief.model ? ` on ${line(brief.model, '').slice(0, 60)}` : ' on the same model'} was asked for (the owner’s Submit’s trusted re-score), so a new session takes the step` }
  }
  // A stale link (8 Dec 2026, Evani.Dev column 147, mix-stony-scar@photoreal: "The build failed 5 times: The author was not
  // started: continues names a helper this tab didn't start in this project. Nothing was started.; 3 automatic fixes did
  // not help"). The seat's stored helper id was left behind by a hand-over that never made it to the host, so the host has no
  // record of it and refuses every carry-on of it, for good: asking again can never work. Only that refusal (the host's own
  // reason, or its words from before it had one) is read so; every other refusal, a stop, Hold all, a research hold, no room
  // for the model, the money gate, keeps its own meaning and reason (a wait or a failure, as before).
  const isStaleLink = (r: HostRefusal): boolean => r.reason === CONTINUES_UNKNOWN || (r.code === HOST_INVALID && STALE_LINK_WORDS.test(line(r.words, '')))
  // What a start that replaced a stale link did, for the one caller that must tell the runner (startNew's wrapper).
  interface Stale {
    id: string | null
    text: string | null
  }
  // `pin`: the Claude bundle account a moved seat starts on (moveSeat); left out, the bundle places it.
  async function startNew(s: Seat, step_id: string, brief: BriefSpec, renew: boolean, prior: string | null, closedForStart = new Set<string>(), pin?: string): Promise<Ensured> {
    const stale: Stale = { id: null, text: null }
    const out = await startOnce(s, step_id, brief, renew, prior, closedForStart, pin, stale)
    if (stale.id === null) return out
    // Whatever came of the fresh start (a helper, a wait, a failure of its own), the seat's stale id is let go in the column's
    // record too, so it is never tried again. The refusal itself is no try: it never reaches the runner as a failure.
    const gone = `its link to the earlier ${s.role}’s helper (${stale.id}) was stale: the helper host has no record of it`
    return {
      ...out,
      ...(out.released === undefined ? { released: stale.id, releasedWhy: `${gone}, so a new session takes the step` } : {}),
      ...('started' in out && out.how === 'started' ? { replaced: `${gone}; a new ${s.role} was started in its place`, ...(stale.text !== null ? { sentBrief: stale.text } : {}) } : {})
    }
  }
  async function startOnce(s: Seat, step_id: string, brief: BriefSpec, renew: boolean, prior: string | null, closedForStart: Set<string>, pin: string | undefined, stale: Stale): Promise<Ensured> {
    let continues = !renew && s.agent !== '' && !(s.ended !== null && NEVER_CARRIED_ON.has(s.ended)) ? s.agent : undefined
    // The text that goes out: the step's brief, with the stale-link paragraph once a link was replaced.
    let text = brief.brief
    // (closedForStart: the column's idle helpers this call closed so the start could go ahead, each once.)
    for (let tries = 0; tries < MAX_STARTS_PER_CALL; tries++) {
      const n = (s.starts.get(step_id) ?? 0) + 1
      const spec: HostStart = { title: brief.title, brief: text, role: s.role, column: s.column, requestId: requestIdOf(step_id, 'start', n), placement: placementOf(step_id, n), ...(continues ? { continues } : {}), ...(renew ? { key: freshKeyName(s, brief) } : stale.id !== null ? { key: staleKeyName(s, stale.id) } : {}), ...(brief.worker ? { worker: brief.worker } : {}), ...(brief.topic ? { topic: brief.topic } : {}), ...(brief.route ? { route: brief.route } : {}), ...(pin !== undefined && brief.route === undefined ? { account: pin } : {}) }
      let r: HostStarted | HostRefusal
      try {
        r = await host.start(spec)
      } catch (error) {
        return fail(s, `The helper host could not start the ${s.role}: ${line((error as Error)?.message, 'it gave no reason')}`)
      }
      if (!r.ok) {
        // The host has no record of the helper this start carries on (a stale link): it is dropped from the seat, and a fresh
        // helper of its own starts in the same step, on the same brief and the round's files. Once per stale link: the id is
        // gone from the seat after this, so `continues` is never named again, and a second refusal could only be another kind.
        if (continues !== undefined && stale.id === null && isStaleLink(r)) {
          stale.id = continues
          continues = undefined
          text = `${brief.brief}\n\n${STALE_LINK_NOTE(s.role)}`
          stale.text = text
          s.agent = ''
          s.state = 'none'
          s.turn = null
          s.briefed = null
          s.ended = null
          s.unsure = false
          s.worker = ''
          s.account = ''
          if (s.cut === stale.id) s.cut = null
          // The refused request is spent: the fresh start is a request of its own.
          s.starts.set(step_id, n)
          continue
        }
        // The helper this start carries on is still at work: it is the seat's own helper, at work (never a second one).
        // Another worker carrying its thread on is not the seat's: that is a long, quiet wait.
        if (continues !== undefined && r.code === HOST_BUSY && r.reason === 'helper-busy') {
          if (typeof r.carrier === 'string' && r.carrier !== '') return waiting(s, step_id, { wait: 'busy', until: new Date(now() + CARRIED_WAIT_MS).toISOString(), words: `The ${s.role}’s helper is carried on by another worker that is still at work (${line(r.carrier, 'another worker')}): this step waits for it` })
          const busyOne = typeof r.agentId === 'string' && r.agentId !== '' ? r.agentId : continues
          // "Still working", but Evani.App's own record says its last turn was cut by a usage or model allowance limit (4 Dec
          // 2026, Evani.Dev column 180: a Fable author carried on to an account with no Fable left was refused at once and
          // then sat "waiting on a background job", so every carry-on was refused and the column stood still): it moves.
          if (pin === undefined && !renew && brief.route === undefined && cutBefore(busyOne)) {
            s.cut = continues
            const moved = await moveSeat(s, step_id, brief)
            if (moved !== null) return moved
          }
          return stillAtWork(s, step_id, busyOne)
        }
        const w = waitOf(r, now(), brief.model)
        return w ? waiting(s, step_id, roomed(w, brief)) : fail(s, `The ${s.role} was not started: ${line(r.words, 'the helper host gave no reason')}`)
      }
      s.starts.set(step_id, n)
      // The host handed back the column's live helper of this role instead of starting one, and no brief went to it
      // (27 Nov 2026, Evani.Dev column 143: a Run again draft that moved the author to a new model asked for a fresh
      // author; the host answered with the old one, idle since its last turn but with its thread still open, and the
      // seat sat at "starting" with nobody at work, the tab's Retry answering "nothing is blocked"). Never read as a start.
      if (r.columnLive === true) {
        const got = line(r.agentId, 'another helper')
        if (hostWorking(r.state)) {
          // At work on a turn of its own: the seat's own helper is that step's from now on (unless a fresh helper on
          // another worker was asked for); any other waits for its turn to end. Never a second helper beside it.
          if (r.agentId === s.agent && brief.fresh !== true) return stillAtWork(s, step_id, r.agentId)
          return waiting(s, step_id, { wait: 'busy', until: new Date(now() + DEFAULT_WAIT_MS).toISOString(), words: `The column’s earlier ${s.role} (${got}) is still at work on its last turn: this step starts when it ends` })
        }
        // Its turn is over: it holds the column's place only because its thread is still open. It is closed (nothing
        // of its own is cut: it is idle) and the start is asked once more, so the step gets a helper on the worker it
        // asks for. Once only: if the host hands it back again, the step fails plainly and is tried again later.
        if (!closedForStart.has(r.agentId)) {
          closedForStart.add(r.agentId)
          try {
            await host.stop(r.agentId, `Its turn is over: a fresh ${s.role} takes the column’s next step`)
          } catch {
            // The next start says whether it is still in the way.
          }
          continue
        }
        return fail(s, `The ${s.role} was not started: the column’s earlier ${s.role} (${got}) still holds its place after it was closed`)
      }
      // A fresh start the host answered with a helper it already had (its kept helper of that kind woken with the brief, or
      // the seat's earlier one): never the fresh helper asked for. It is let go and the start asked once more; if the
      // host hands one back again, the step fails plainly and is tried again later.
      if (renew && r.duplicate !== true && (r.reused === true || (prior !== null && r.agentId === prior))) {
        const got = line(r.agentId, 'another helper')
        if (!closedForStart.has(r.agentId)) {
          closedForStart.add(r.agentId)
          try {
            await host.stop(r.agentId, `A fresh ${s.role} was asked for: the earlier one is not used again`)
          } catch {
            // The next start says whether it is still in the way.
          }
          continue
        }
        return fail(s, `The fresh ${s.role} was not started: the helper host handed back its earlier ${s.role} (${got}) instead of a new session`)
      }
      // This request was answered before (the app restarted in between) and that helper has ended: ask anew.
      if (r.duplicate === true && !hostWorking(r.state) && r.state !== 'done') continue
      s.agent = r.agentId
      s.state = r.state === 'done' ? 'idle' : 'working'
      s.turn = step_id
      // A new helper started with this step's brief, or the host's answer to this step's own start request: the brief went to it.
      s.briefed = step_id
      s.queued = null
      s.ended = null
      s.unsure = false
      s.fresh = brief.fresh === true ? freshKey(brief) : ''
      if (r.duplicate !== true) s.worker = brief.worker ?? ''
      s.account = brief.route?.account ?? ''
      return { started: r.agentId, how: r.duplicate === true ? 'same' : 'started', working: s.state === 'working', words: `The ${s.role}’s helper ${r.duplicate === true ? 'is the one already started for this step' : 'has started'} (${r.agentId})`, ...(r.duplicate === true ? { briefed: true as const } : {}) }
    }
    return fail(s, `The ${s.role} was not started: every earlier start of this step has ended, ${MAX_STARTS_PER_CALL} times over`)
  }

  // The seat's helper, when it runs on another helper type than `brief.worker` and is not at work; null otherwise (no type
  // asked for, no helper, one at work, the one a fresh start on this type made, or a type nobody can say).
  async function otherWorker(s: Seat, brief: BriefSpec): Promise<string | null> {
    if (brief.worker === undefined || brief.worker === '' || s.agent === '' || s.state === 'none') return null
    if (!s.unsure && live(s.state)) return null
    if (brief.fresh === true && s.fresh === freshKey(brief)) return null
    let worker = s.unsure ? '' : s.worker
    if (worker === '' && host.state !== undefined) {
      try {
        const h = await host.state(s.agent)
        // A helper still at work is never let go: the seat's own lane and the host's guards keep the step waiting for it.
        if (h.state === 'working') return null
        worker = typeof h.worker === 'string' ? h.worker : ''
      } catch {
        return null
      }
    }
    return worker !== '' && worker !== brief.worker ? s.agent : null
  }

  async function ensureNow(ref: SeatRef, step_id: string, brief: BriefSpec): Promise<Ensured> {
    const s = seatOf(ref)
    // The gate again, last thing before the host is asked: under Hold all or a stop nothing starts or is woken.
    const held = heldWords(ref.column)
    if (held) return held
    if (s.turn === step_id && !s.unsure && (live(s.state) || s.state === 'idle')) return { started: s.agent, how: 'same', working: live(s.state), words: `The ${s.role}’s helper already has this step (${s.agent})`, ...(s.briefed === step_id ? { briefed: true as const } : {}) }
    // Still at work on another step: that turn is this step's from now on (the machine asks again when it ends). A fresh
    // start on another worker (the owner's Submit's re-score) never takes it over: it waits for it.
    if (!s.unsure && live(s.state) && !(brief.fresh === true && s.fresh !== freshKey(brief))) return stillAtWork(s, step_id, s.agent)
    if (!s.unsure && live(s.state)) return { wait: 'busy', until: new Date(now() + DEFAULT_WAIT_MS).toISOString(), words: `The ${s.role}’s helper is still at work on its last step (${s.agent}): this step waits for it` }
    // The seat's account has no room now (its allowance used up, a credit or provider limit reached): nothing is asked of the
    // host, neither a start nor a wake. The step waits for credit until the account's reset (3 Dec 2026, columns 216-230).
    const noRoom = roomOf(brief.route?.account)
    if (noRoom !== null) return waiting(s, step_id, creditWait(noRoom.why, noRoom.until, now()))
    // The seat's helper runs on another helper type than this step asks for (a Run again draft moved the seat to another
    // model or effort; after a restart only the ledger and the host remember which): it is never woken for it, nor carried
    // on (27 Nov 2026, Evani.Dev column 143: an Opus author's seat moved to Fable). It is let go, and the step gets a fresh
    // helper on its own type, now or, when that model has no room, once it has (a plain wait meanwhile).
    const other = await otherWorker(s, brief)
    if (other !== null) {
      s.agent = ''
      s.state = 'none'
      s.turn = null
      s.briefed = null
      s.ended = null
      s.unsure = false
      s.fresh = ''
      s.worker = ''
      return { ...(await startFresh(s, step_id, brief)), released: other }
    }
    // The seat's Claude helper was cut because its account had no room left for its model: it moves to an account of the
    // Claude bundle that has room for the same model, or waits for credit when none has (moveSeat).
    if (s.cut !== null && brief.route === undefined && brief.fresh !== true) {
      const moved = await moveSeat(s, step_id, brief)
      if (moved !== null) return moved
    }
    // A fresh start (the owner's Submit's trusted re-score): the seat's idle helper is not woken for it, unless it is
    // the one a fresh start on that worker made. The idle one is left as it is: its turn is over.
    if (!s.unsure && s.state === 'idle' && brief.fresh === true && s.fresh !== freshKey(brief)) return startFresh(s, step_id, brief)
    if (!s.unsure && s.state === 'idle') {
      const n = s.wakes + 1
      let r: HostStarted | HostRefusal
      try {
        r = await host.wake(s.agent, brief.wake ?? brief.brief, requestIdOf(step_id, 'wake', n))
      } catch (error) {
        return fail(s, `The helper host could not wake the ${s.role}: ${line((error as Error)?.message, 'it gave no reason')}`)
      }
      if (r.ok) {
        s.wakes = n
        s.state = 'working'
        s.turn = step_id
        s.briefed = step_id
        s.queued = null
        s.account = brief.route?.account ?? ''
        return { started: s.agent, how: 'woken', working: true, words: `The ${s.role}’s helper is working again (${s.agent})` }
      }
      // The host says the seat's own helper is at work (27 Nov 2026, Evani.Dev column 143: its thread was carried on by a
      // fresh worker, which the host counts as the same helper, at work on the round, while this record only saw the earlier
      // turn end). That is the seat's helper at work, never a wait: every wake 30 s apart was refused, each refusal became
      // "Waiting: helpers are busy" with the host's words for the tab's code, and the Workshop showed a working column as
      // waiting. Its turn's end (the tab's result, under the helper's own id) asks again. Another worker that carries its
      // thread on is not the seat's (as in startFresh): a long, quiet wait.
      if (r.code === HOST_BUSY && r.reason === 'helper-busy') {
        if (typeof r.carrier === 'string' && r.carrier !== '') return waiting(s, step_id, { wait: 'busy', until: new Date(now() + CARRIED_WAIT_MS).toISOString(), words: `The ${s.role}’s helper is carried on by another worker that is still at work: this step waits for it` })
        if (r.agentId === undefined || r.agentId === s.agent) return stillAtWork(s, step_id, s.agent)
      }
      const w = waitOf(r, now(), brief.model)
      // Its account has no room left for its model: the seat moves to one that has, as after a turn cut by the limit.
      if (w !== null && w.wait === 'usage' && brief.route === undefined && options.move !== undefined) {
        s.cut = s.agent
        const moved = await moveSeat(s, step_id, brief)
        if (moved !== null) return moved
      }
      if (w) return waiting(s, step_id, roomed(w, brief))
      // It cannot be woken any more (its session is gone): a fresh helper carries its thread on.
      s.wakes = n
      s.state = 'ended'
      s.ended = 'gone'
    }
    return startFresh(s, step_id, brief)
  }

  // Why a turn's end is a wait and not the helper's failure, or null. `done`: it ended as a normal turn (a missing proof is
  // a failure only when nothing else explains it). The seat's account at its limit is Evani.App's own reading; a limit or a
  // network error read from the turn's words counts at most TEMP_END_WAITS times in a row on the seat.
  function tempEnd(s: Seat, done: boolean, said: string): Waiting | null {
    const room = roomOf(s.account)
    if (room !== null) return creditWait(room.why, room.until, now())
    const tail = said.trim().slice(-600)
    const limited = limitTextWithReset(tail, now()) || (!done && isLimitHit(said))
    const credit = !done && isCreditRefusal(said)
    const network = !done && isNetworkEnd(said)
    if (!limited && !credit && !network) {
      s.tempEnds = 0
      return null
    }
    s.tempEnds += 1
    if (s.tempEnds > TEMP_END_WAITS) {
      s.tempEnds = 0
      return null
    }
    const after = tempEndAfterMs(s.tempEnds)
    if (credit) return creditWait(said.split('\n').find((l) => isCreditRefusal(l)) ?? said, null, now())
    if (limited) {
      const reset = limitResetAt(said, now())
      return { wait: 'usage', until: new Date(reset !== undefined && reset > now() ? reset : now() + Math.max(after, USAGE_WAIT_MS)).toISOString(), words: 'Its turn was cut by a usage limit before it finished: it carries on by itself after the reset; this is not a failed try' }
    }
    const what = (NETWORK_TEXT.exec(said)?.[0] ?? 'no connection').slice(0, 40)
    return { wait: 'offline', until: new Date(now() + after).toISOString(), words: line(`Its turn was cut by the network (${what}): it is tried again by itself in ${after < 60_000 ? `${Math.round(after / 1000)} s` : `${Math.round(after / 60_000)} min`}; this is not a failed try`, 'Its turn was cut by the network') }
  }

  return {
    ensure(seat, step_id, brief) {
      if (!okSeat(seat)) return Promise.resolve({ fail: 'A helper is started for a seat: a column and a role (author or reviewer)' })
      const id = readStepId(step_id)
      if (id === null || id.column !== seat.column || id.step !== ROLE_STEP[seat.role]) return Promise.resolve({ fail: `This step id is not ${seat.role === 'author' ? 'a build' : 'a review'} of this column, so no ${seat.role} was started for it` })
      if (typeof brief !== 'object' || brief === null || typeof brief.title !== 'string' || brief.title.trim() === '' || typeof brief.brief !== 'string' || brief.brief.trim() === '') return Promise.resolve({ fail: `The ${seat.role} was not started: the step has no brief` })
      return inTurn(key(seat), () => ensureNow(seat, step_id, brief))
    },

    stop(seat, why) {
      if (!okSeat(seat)) return Promise.resolve({ ended: null, cancelled: false, words: 'No seat was named: nothing was stopped' })
      return inTurn(key(seat), async () => {
        const s = seatOf(seat)
        const cancelled = s.queued !== null
        const was = s.agent !== '' && s.state !== 'ended' && s.state !== 'none' ? s.agent : null
        s.queued = null
        s.unsure = false
        // A start that was still waiting is only this record: there is no thread to stop.
        if (was !== null) {
          try {
            await host.stop(was, line(why, 'stopped'))
          } catch {
            // The seat is ended in this record whatever the host says: nothing wakes it again.
          }
        }
        s.state = 'ended'
        s.ended = 'stopped'
        return { ended: was, cancelled, words: was !== null ? `The ${s.role}’s helper was stopped (${was}): ${line(why, 'no reason was given')}` : cancelled ? `The ${s.role}’s start was cancelled before it began: ${line(why, 'no reason was given')}` : `The ${s.role} had no helper to stop` }
      })
    },

    reconcile(seat) {
      if (!okSeat(seat) || host.state === undefined) return Promise.resolve(null)
      // A start, wake or stop of this seat is under way: its answer says how the seat stands. This look never waits
      // behind it (27 Nov 2026: a start that sat on the host for minutes after an update held the idle rule's look, and
      // with it repair's whole pass, behind it in the seat's lane).
      if (lanes.has(key(seat))) return Promise.resolve(null)
      const ask = host.state.bind(host)
      return inTurn(key(seat), async () => {
        const s = seatOf(seat)
        if (s.agent === '' || !live(s.state)) return null
        const agent = s.agent
        let h: HostState
        try {
          h = await ask(agent)
        } catch {
          return null
        }
        // Another request took the seat while the host was asked: it is that one's now.
        if (s.agent !== agent || !live(s.state)) return null
        if (h.state === 'idle') {
          s.state = 'idle'
          s.unsure = false
          return { agent, to: 'idle' as const }
        }
        if (h.state !== 'ended') return null
        s.state = 'ended'
        s.ended = h.cause === 'archived' || h.cause === 'stopped' || h.cause === 'closed' || h.cause === 'replaced' || h.cause === 'gone' ? 'stopped' : 'gone'
        s.unsure = false
        return { agent, to: 'ended' as const }
      })
    },

    status: (seat) => (okSeat(seat) ? shown(seatOf(seat)) : { column: '', role: 'author', agent: '', state: 'none', step_id: null, queued: null, ended: null }),
    seats: () => [...seats.values()].map(shown),

    turnEnded(agentId, end) {
      const s = [...seats.values()].find((x) => x.agent === agentId && x.agent !== '')
      // Not a seat's helper (any more): what the host says about it changes nothing here.
      if (!s || s.state === 'ended' || s.state === 'none') return null
      const seat: SeatRef = { column: s.column, role: s.role }
      const cause = typeof end?.cause === 'string' ? end.cause : ''
      const how = typeof end?.how === 'string' ? end.how : ''
      const words = line(end?.words, 'The helper’s turn ended')
      // The helper's own last words (the tab's result text), read only for a limit or a network error that ended its turn.
      const output = typeof end?.output === 'string' ? end.output.slice(0, 2000) : ''
      s.unsure = false
      if (cause === 'usage') {
        // Cut by the usage limit: a wait. The next request replaces it on its thread, placed where there is room: a Claude
        // seat moves to an account of the bundle with room for its model (moveSeat).
        s.state = 'ended'
        s.ended = 'usage'
        if (s.account === '') s.cut = agentId
        const after = typeof end.retryAfterMs === 'number' && end.retryAfterMs > 0 ? Math.round(end.retryAfterMs) : USAGE_WAIT_MS
        return { seat, agent: agentId, step_id: s.turn, outcome: { wait: 'usage', until: new Date(now() + after).toISOString(), words } }
      }
      if (cause === 'archived' || cause === 'stopped' || cause === 'replaced' || cause === 'closed') {
        s.state = 'ended'
        s.ended = cause === 'archived' ? 'archived' : 'stopped'
        return { seat, agent: agentId, step_id: s.turn, outcome: { ended: s.ended } }
      }
      // A turn that ended while the seat's account had no room (its allowance used up, a credit limit reached: 3 Dec 2026,
      // column 216, "The author's turn ended without the step's proof" while #3 OpenAI was at its limit), or that its own
      // words say a limit cut (naming its reset), or the network (ENOTFOUND, ECONNREFUSED): a wait, never a failed try.
      const temp = tempEnd(s, cause === 'turn' && how === 'done', `${words}\n${output}`)
      if (temp !== null) {
        s.state = 'ended'
        s.ended = 'usage'
        // A Claude seat's turn its own words say a limit cut: it moves too.
        if (temp.wait === 'usage' && s.account === '') s.cut = agentId
        return { seat, agent: agentId, step_id: s.turn, outcome: temp }
      }
      if (cause === 'turn' && how === 'done') {
        s.state = 'idle'
        s.cut = null
        s.left.clear()
        return { seat, agent: agentId, step_id: s.turn, outcome: { idle: true } }
      }
      s.state = 'ended'
      s.ended = cause || 'failed'
      return { seat, agent: agentId, step_id: s.turn, outcome: { fail: words } }
    }
  }
}
