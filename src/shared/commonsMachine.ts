// Evani.commons: the column state machine (the clean rebuild's step P-3; the plan's DESIGN 3.1, 3.2 and 8.1 to 8.3).
//
//   next(column, event, gate) -> { column, effects, log }
//
// One pure function says what a column does next. Before the rebuild seventeen timers could each start or wake a helper
// (the fault list's RC-2), so Stop and Hold all could not be enforced in one place and tries were counted three ways.
// Here there is one owner of "what happens next":
//
//   idle ──Go──► check_online ─► build ─► review ─► (verdict) ─┬─ beats ─► fold ─► pack ─► send ─┐
//      ▲                          ▲                            └─ not better ───────────────────┤
//      │                          └──────────── next round (while rounds < round_cap) ◄──────────┘
//      └── done (goal reached, cap reached)     any step ─► wait(reason, until) ─► same step
//           any step ─► stopped (owner)         any step ─► blocked(one reason)     Hold all: no effect leaves
//
// - `effects` are requests to the four modules (the starter, the hand-in, sync, repair). A runner carries them out and
//   feeds what came of them back in as events. Nothing here starts a helper, runs a command, reads a file or a clock:
//   the time is the event's `at`, and a new round's id comes in with the event (`fresh_round`).
// - `log` is the lines the runner appends to the ledger's log, each with the plain words a card shows. It is kept apart
//   from `effects` because proofs are still recorded while nothing may start.
// - Hold all and Stop are inputs (`gate`, and the column's own `stop`). With either on the effect list is empty:
//   working helpers are left alone and what they hand in is recorded, but nothing starts, is woken or is retried.
//   A gate that cannot be read holds everything.
// - A wait is never a try. A failure is: 5 tries of a step with longer waits between them, then one reason, once.
// - The bar for folding and sending is the one in platform/protocol/commonsQuality.ts (trusted and better); a column's
//   goal only ends its rounds.

import { columnProblem, eventProblem, gateProblem, isCodeBlock, isRoundId, isRunId, newColumn, readStepId, roundProblem, settingsProblem, stepId, ASK_ID_RE, BLOCK_RE, COLUMN_ID_RE, EFFORTS, MAX_FIXES, MAX_SEAT_ASKS, MAX_STAY, SEAT_ROLES, STARTED_BY, WAIT_REASONS } from './commonsRecords.ts'
// An own item's block (commonsMine.ts OWN_BLOCK_PREFIX; 5.77): the machine imports only the records, so it reads the prefix here.
const isOwnBlock = (block: unknown): boolean => typeof block === 'string' && block.startsWith('own-')
// An own item's round, kept on this PC (5.77): its result line.
const OWN_KEPT_WORDS = (n: number): string => `Kept (round ${n}): one of your own items; its rounds stay on this computer and are never sent`
import type { ColumnRecord, ColumnRepair, ColumnRun, ColumnSettings, Effort, EventType, GateRecord, OutcomeState, RoundOutcome, RoundRecord, SeatAsk, SeatRole, StepIdParts, WaitReason, WorkStep } from './commonsRecords.ts'
import { goalReached, handInOk, qualityTotal, rebaseOk, rebaseVerdict, scoreTotal, verdict as judge } from '../../platform/protocol/commonsQuality.ts'
import type { QualityBase, TrustedList } from '../../platform/protocol/commonsQuality.ts'
import { starsText100, text100 } from '../../platform/protocol/commonsScore100.ts'
import { MAX_ROOT_REPAIRS, ROOT_CLASSES, ROOT_OUTCOMES } from './commonsRecords.ts'
import type { ColumnRootRepair, RootClass, RootLast } from './commonsRecords.ts'
import { blockKind, classifyFailure, CLASS_WORDS, lastWords, type FailureKind } from './commonsRootRepair.ts'

// After a failed try the step is tried again after 30 s, 2 min, 5 min, 15 min, 30 min; the 5th failure blocks the column.
export const RETRY_AFTER_MS = [30_000, 120_000, 300_000, 900_000, 1_800_000] as const
export const MAX_TRIES = 5
// The code of a try that ended after the author's research was refused: it does not count toward MAX_TRIES.
export const NO_RESEARCH_TRY = 'no-research'
export const MAX_RESUMES = 5
export const MAX_FOLD_WAITS = 5
// Ten idle minutes resume a column from its last proof.
export const IDLE_MS = 600_000
// The "until" of a wait that only the lifting of Hold all ends.
export const HOLD_UNTIL = '9999-12-31T23:59:59.000Z'
// The engine's code for a fold whose round does not merge into the main branch: it goes back to its author.
export const MERGE_CONFLICT = 'merge-conflict'
// A fold's merge conflict that Evani.App's own import (or another of its own folds) caused: the main branch moved under
// the round while it was being built (24 Nov 2026, column 90: the heartbeat folded in a live version of another block
// that changed the same shared shader). It is never a new round and never a try: the same round goes back to its
// author as a new try of its build, to merge the main branch in, check it and re-shoot only if the picture changes.
export const IMPORT_CONFLICT = 'import-conflict'
// The main branch already holds a round's work byte for byte, and that is the version live on Evani.app (2026-11-24,
// column 71: Evani.App's own import of the live version was exactly the round's work). Nothing to fold or send: the run
// ends with one plain line, never a fold failure.
export const ALREADY_LIVE = 'already-live'
export const alreadyLiveWords = (n: number, why: string): string => line(`Already live, nothing to send (round ${n}): ${line(why, 'the main branch holds its work byte for byte, and that is the version live on Evani.app')}`, 'Already live, nothing to send').slice(0, 300)

// The words of a refusal for credit or allowance (3 Dec 2026, Evani.Dev columns 216, 220, 221, 223, 224, 226-230: "The
// worker wasn't started: Codex session allowance is used up. Today's credit limit is reached (1,005.84 of 1,000). Reviews
// and pictures wait for the plan to reset or for tomorrow." was counted as a failed try, and five of them blocked the
// column). Evani.App's own refusals (shared/codexUsage.ts codexCapacity, shared/codexCreditGuard.ts creditGuardStop) and a
// provider's own words for a used-up quota or credit. The starter makes such a refusal a wait (commons/starter.ts).
const CREDIT_TEXT = /allowance is used up|credit limit is reached|credits are at [\d.,]+, at or below|credit use is switched off|refused work on credits|reached its spend control|spendable credits could not be confirmed|insufficient[_ ](?:quota|credits?|balance)|quota (?:is )?(?:exhausted|exceeded)|credits? (?:are |is )?(?:depleted|exhausted|used up)|out of credits?|billing (?:hard )?limit/i
export const isCreditRefusal = (words: unknown): boolean => typeof words === 'string' && CREDIT_TEXT.test(words)

// The automatic fix-and-retry cycle (4 Dec 2026; docs/evani-commons.md 5.66). When a step has used its tries (or a hand-in
// of a build or a review is refused for good), Evani.App fixes what it can and tries again, up to MAX_FIXES times, before the
// round is recorded as failed: a build or a review is briefed again with what went wrong (a fresh helper from the second
// fix on); an online check, a fold, a pack or a send waits 2, 10 and then 30 minutes and is tried again; a fold that does not
// merge goes back to its own author to merge the main branch in (the same round). A wait is never a try and never a fix.
export { MAX_FIXES }
export const FIX_AFTER_MS = [120_000, 600_000, 1_800_000] as const
export const EFFECTS = ['sync.checkOnline', 'starter.ensure', 'handin.fold', 'handin.pack', 'handin.send', 'repair.schedule', 'repair.notify', 'repair.root'] as const
export const MACHINE_EVENTS = ['go', 'submit', 'rebase', 'stop.on', 'step.proof', 'review.recorded', 'review.attested', 'step.wait', 'step.failed', 'seat.started', 'seat.woken', 'seat.ended', 'retry', 'resume', 'lift', 'notice.sent', 'take_live.refused', 'take_live.kept', 'settings.set', 'decide', 'repair.started', 'repair.wait', 'repair.ended'] as const

// A helper's hand-in, as Evani.App's own records name it (the hand-in binding, handInProblem): the helper that made the
// call (Evani.App's record of the caller, never an argument) and the ask its call answered, fixed when the call reached
// Evani.App (commons/index.ts inTime). Every build proof, every review and every "it can't be made" of a helper carries it.
export interface HandInRef {
  agent: string
  ask: string
}
// What the starter said went out with a brief: the step it was for, the ask's own id (made by the runner as the answer
// came), the column's stay and run the brief was made in, and the lock it was made from (the audit chain).
export interface AskedRef {
  ask?: string
  step_id?: string
  stay?: number
  run?: string
  lock?: { reference_sha256: string; prompt_version: number }
  // The brief stated the close-up crop rule (TOOL-45): the ask says so (SeatAsk.closeup).
  closeup?: 1
  // What the helper was told (7 Dec 2026): the SHA-256 of the brief's text as it went out (the whole brief on a start, the
  // wake on a wake), and its notes file when it had one (its path in the project and SHA-256; the brief names both).
  brief?: { sha256: string; notes?: { path: string; sha256: string } }
}

// What comes in. Every event carries its time; a result carries the step id it answers.
export type MachineEvent =
  // The owner's Go (or a tree run's, or an agent's): a new run, with its round cap and goal fixed here.
  // `settings` (Run again's draft, tab 1.5.159): the models, effort, rounds and goal the owner picked on the draft; the
  // column keeps them from this run on, so its helpers start on exactly those models.
  // `owner_note` (tab 1.5.180): the owner's own note on his Run again draft, for this run (DraftRecord.note): kept on the
  // run's run.started line, where the Designer's briefs of this run read it. Only the owner's own Go carries one.
  | { type: 'go'; at: string; run: ColumnRun; owner_words?: { quote: string; at: string }; settings?: ColumnSettings; owner_note?: { text: string; at: string } }
  // The owner's Submit (tab 1.5.131): a run that finishes the column's round, or makes one when it has none of this
  // flow, and makes no other. Its cap and goal are the machine's to fix; `run` gives its id and who started it.
  // `owner_words` (tab 1.5.132): the orchestrator's Submit with the owner's own words, which the bridge found in his
  // own messages: it counts as his Submit for this one column.
  | { type: 'submit'; at: string; run: ColumnRun; owner_words?: { quote: string; at: string } }
  // The owner's "Re-pack on the current engine" (29 Nov 2026, Bible REPO-09): a run of one new round that re-packs the
  // live version `run.rebase.live` on the current engine. Only ever the owner's own click: `run.started_by` is "owner".
  | { type: 'rebase'; at: string; run: ColumnRun }
  // Stop on this column, and who set it.
  | { type: 'stop.on'; at: string; by: string; why: string }
  // A step finished: the online check (its `data` names the locked reference and the certified prompt's version), the
  // build, the fold, the pack or the send. `fresh_round` is the id a new round takes if this result starts one.
  // A build's proof is a helper's hand-in, and carries `hand_in` (handInProblem); no other proof does.
  // `run` (every result of Evani.App's own work, RUN_BOUND_EVENTS): the run it was worked out in (runBoundProblem).
  | { type: 'step.proof'; at: string; step_id: string; fresh_round: string; data: Record<string, unknown>; hand_in?: HandInRef; run?: string }
  // The review arrived: the round as the ledger holds it (its build and review), what it started from, and the trusted list.
  // Always a helper's hand-in: `hand_in` (handInProblem).
  | { type: 'review.recorded'; at: string; step_id: string; fresh_round: string; round: RoundRecord; base: QualityBase; list: TrustedList; hand_in?: HandInRef }
  // A review recorded with no model for its reviewer, read again from Evani.App's own record of that reviewer's session
  // (commons/index.ts reattest): the round with its reviewer now named and attested, what it was judged against, the list.
  | { type: 'review.attested'; at: string; fresh_round: string; round: RoundRecord; base: QualityBase; list: TrustedList; run: string; author?: string }
  // "Not now": busy, usage, the queue, offline, the server, blocks still missing, held, a claim. Never a try.
  // `unblock` (reason 'credit' only): takes back a block that only credit refusals caused (onWait).
  | { type: 'step.wait'; at: string; step_id: string; reason: WaitReason; until: string; words: string; run: string; unblock?: true }
  // A try failed; `final`: the same request can never succeed. `fresh_round`: the id a new round takes when the failure
  // is a fold's merge conflict (the work goes back to the author as a new round). `attempt`: for a conflict that Evani.App's
  // own import caused (IMPORT_CONFLICT), the try number the round's build takes again (one more than its last).
  // `hand_in`: a helper's own answer that its step can't be made, or its hand-in refused after its call (handInProblem).
  // `next`, `files`, `one_time_merge`: the engine's route back to the round's author (AUTHOR_CLEARS; Evani.Dev c3b341226).
  | { type: 'step.failed'; at: string; step_id: string; code: string; words: string; final: boolean; fresh_round?: string; attempt?: number; hand_in?: HandInRef; run?: string; next?: 'author'; files?: string[]; one_time_merge?: boolean }
  // `still` (seat.woken): the seat's helper is still at work on an earlier turn; nothing was woken, the step waits for it.
  // `idle` (seat.ended): the helper's turn is over and it can be woken. `release`: the seat's end was never recorded and is
  // read from the host now: it is no news for the column, so its idle clock (touched) is not started again. `vacate`
  // (seat.ended): the helper runs on another model or effort than the column asks for now, so it is never the seat's again:
  // the seat names nobody (a start under way stays "starting", for nobody yet) and its next helper is a fresh one.
  // `why` (vacate): why the earlier helper is let go, when it is not another model or effort (a fresh helper asked for).
  // `moved` (seat.started): the seat moved to another account of the Claude bundle for room for its model, in plain words.
  // AskedRef (seat.started, seat.woken): the step's brief went to this helper; the seat's open ask from now on (onSeat).
  | ({ type: 'seat.started' | 'seat.woken' | 'seat.ended'; at: string; role: SeatRole; agent: string; still?: boolean; idle?: true; release?: true; vacate?: true; why?: string; moved?: string; replaced?: string } & AskedRef)
  // Repair's timer after a failure, or the owner's Retry on a blocked column.
  | { type: 'retry'; at: string; by: 'repair' | 'owner' }
  // Time has passed. `running`: a command of this column is still running.
  | { type: 'resume'; at: string; running: boolean }
  // Hold all was lifted, and it is this column's turn to carry on.
  | { type: 'lift'; at: string }
  // `code` and `run`: the block it told of, and the column's run then (null: a column that never had one).
  | { type: 'notice.sent'; at: string; code: string; run: string | null }
  // A run built on this PC's own copy over an adopt conflict ended without beating Evani.app's live version, and the live
  // version could not be taken over that copy by itself (files other blocks share, uncommitted changes, an engine that
  // can't yet): the finished column is blocked with the one reason, so it is the owner's decision (24 Nov 2026).
  | { type: 'take_live.refused'; at: string; code: string; words: string; run: string }
  // This PC's copy was kept over the live version (Bible TOOL-39) for a column whose run had ended blocked with one of
  // those refusals before the rule (a block of the owner's decision): the block is lifted, with the kept line.
  | { type: 'take_live.kept'; at: string; words: string; run: string }
  // The owner's change of the column's models or effort in the Workshop's row (tab 1.5.180), while the column is not at
  // work: the column keeps `settings` for its next Go. Nothing starts and nothing is sent by it (onSettingsSet).
  | { type: 'settings.set'; at: string; by: string; settings: ColumnSettings }
  // A round left with no final result (a record from before the result was kept, or a restart in between): the bridge's
  // look when the desk opens (commons/index.ts decideSweep), with the round's record as the ledger holds it. A finished
  // round gets its result from its record; a blocked column whose step can be fixed is taken back into the fix cycle once
  // (fix 1), any other block is recorded as failed with its reason. Nothing is sent from here (onDecide).
  | { type: 'decide'; at: string; round: RoundRecord | null; live: number | null }
  // A root-cause repair (7 Dec 2026; ColumnRecord.root): its helper started (commons/rootRepair.ts), its start waits for room
  // (the real reason, said once, never a counted try), or it ended: fixed (the step runs again), failed, found nothing
  // (empty), the cause is Evani.App's own (app), or its helper could not be started at all (not-started).
  | { type: 'repair.started'; at: string; id: string; agent: string }
  | { type: 'repair.wait'; at: string; id: string; words: string; until: string }
  | { type: 'repair.ended'; at: string; id: string; outcome: 'fixed' | 'failed' | 'empty' | 'app' | 'not-started'; cause: string; words: string; commit?: string; counted?: false }

// What goes out.
export type Effect =
  | { do: 'sync.checkOnline'; step_id: string; column: string; block: string }
  | { do: 'starter.ensure'; step_id: string; column: string; role: SeatRole; round: string }
  | { do: 'handin.fold' | 'handin.pack' | 'handin.send'; step_id: string; column: string; round: string }
  | { do: 'repair.schedule'; step_id: string; column: string; due: string; after_ms: number }
  | { do: 'repair.notify'; column: string; code: string; words: string }
  // A repair helper for the column's deterministic failure (`code`: its class; `id`: the repair, ColumnRecord.root.active).
  | { do: 'repair.root'; column: string; code: string; id: string }
export interface LogLine {
  type: EventType
  words: string
  data: Record<string, unknown>
  step_id?: string
}
export interface Outcome {
  column: ColumnRecord
  effects: Effect[]
  log: LogLine[]
}

type Obj = Record<string, unknown>
interface Turn {
  c: ColumnRecord
  gate: GateRecord | null // null: it could not be read, which holds everything
  at: string
  effects: Effect[]
  log: LogLine[]
  // The verdict's reason in this turn (a Submit run that ends unsent says it).
  why?: string
  // A hand-in the binding refused: why, for the log's line (the helper hears only HANDIN_NOT_EXPECTED_WORDS).
  refusal?: string
}

const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const SHA_RE = /^[0-9a-f]{64}$/
const CODE_RE = /^[a-z][a-z0-9-]{0,39}$/
const AGENT_RE = /^[A-Za-z0-9._:@-]{1,100}$/
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isTime = (v: unknown): v is string => typeof v === 'string' && TIME_RE.test(v) && Number.isFinite(Date.parse(v))
const ms = (iso: string): number => Date.parse(iso)
const plus = (iso: string, add: number): string => new Date(Date.parse(iso) + add).toISOString()
// One plain line out of whatever came in.
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
// One plain line of at most `max` characters that never ends mid-word: a longer one ends on a word with "…" (1.5.180: a
// block's reason was cut at 300 characters in mid-sentence, "… would break the build and 2 other blocks (Hedgerows, Oceans").
export const clipLine = (v: unknown, fallback: string, max = 400): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : ''
  if (!s) return fallback
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:(]+$/, '')}…`
}
const span = (after: number): string => (after < 60_000 ? `${after / 1000} s` : `${after / 60_000} min`)

const STEP_WORDS: Record<WorkStep, string> = { check_online: 'the online check', build: 'the build', review: 'the review', fold: 'the fold', pack: 'the pack', send: 'the send' }
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)
const WHO_WORDS: Record<string, string> = { owner: 'the owner', orchestrator: 'the orchestrator', rule: 'a rule', machine: 'Evani.App', 'tree-run': 'a tree run', agent: 'an agent', default: 'the owner’s default for new columns' }
const who = (by: string): string => WHO_WORDS[by] ?? (by.startsWith('helper:') ? `the helper ${by.slice(7)}` : by)
const isWorkStep = (step: string): step is WorkStep => step !== 'idle' && step !== 'done'
const rounds = (c: ColumnRecord): string => `Round ${c.n} of ${c.run ? c.run.round_cap : c.n}`
const HOLD_WORDS = 'Hold all is on: nothing starts until it is lifted'

// Hold all holds every column but one the owner's own Submit lets go on (the gate's `passes`).
const held = (t: Turn): boolean => t.gate === null || (t.gate.hold.on && !(t.gate.passes !== undefined && Object.hasOwn(t.gate.passes, t.c.column)))
const stopped = (t: Turn): boolean => t.c.stop !== null || (t.gate !== null && Object.hasOwn(t.gate.stops, t.c.column))
// Why nothing may start on this column now, or null.
const closed = (t: Turn): 'hold' | 'stop' | 'blocked' | null => (held(t) ? 'hold' : stopped(t) ? 'stop' : t.c.blocked !== null ? 'blocked' : null)

// The step id of the step the column is on: the run stands in for the round during the online check.
function currentId(c: ColumnRecord): string {
  const step = c.step as WorkStep
  return stepId(c.column, step === 'check_online' ? (c.run as ColumnRun).id : (c.round as string), step, c.attempt)
}
// Is this step id for the step the column is on? Any try of it counts: the helper that started first may finish first.
function isCurrent(c: ColumnRecord, id: StepIdParts): boolean {
  if (id.column !== c.column || id.step !== c.step) return false
  return id.step === 'check_online' ? c.run !== null && id.run === c.run.id : c.round !== null && id.round === c.round
}
// The request the column's current step stands for (what entering the step asks), or null when the column is at rest.
// For a runner that lost its requests in a restart, or wants to know whether a request is still the current one: asking
// again is safe, because every module looks for its own proof first. It says nothing about Hold all, a stop, a wait or
// a block: the caller checks those.
export function effectOf(column: ColumnRecord): Effect | null {
  const step = column.step
  if (!isWorkStep(step) || (step === 'check_online' ? column.run === null : column.round === null)) return null
  const id = currentId(column)
  if (step === 'check_online') return { do: 'sync.checkOnline', step_id: id, column: column.column, block: column.block }
  if (step === 'build' || step === 'review') return { do: 'starter.ensure', step_id: id, column: column.column, role: step === 'build' ? 'author' : 'reviewer', round: column.round as string }
  return { do: `handin.${step}`, step_id: id, column: column.column, round: column.round as string }
}
const bump = (c: ColumnRecord): void => {
  c.attempt = Math.min(99, c.attempt + 1)
}

// ---- The hand-in binding (28 Nov 2026; docs/evani-commons.md, "A hand-in is taken only for the step Evani.App asked for") ----
// Three safety reviews in a row (27 and 28 Nov 2026) each found another way a helper's hand-in was taken for a step, a run or
// an online check it was not asked under: a late review filed against a newer check; a Go that asked a review again under
// the very step id an earlier run had used; the same helper's scores handed in again under the try a refusal had named; a
// Go that landed while a hand-in was still being checked. So the class is closed here, once: every hand-in (a build, a
// re-shoot, a merge again, a code item's build, a review, a code review, a re-score, a helper's "it can't be made", and a
// hand-in refused after its call was answered) is taken only when all of these hold, each read from Evani.App's own records,
// never from anything the helper passes but the step id it claims:
//  (a) the caller is the helper the seat names (Evani.App's own record of who made the call);
//  (b) Evani.App gave that helper that very step's brief: the seat's open ask (onSeat), recorded from the starter's answer
//      that a start or a wake delivered the brief, in this run and this stay;
//  (c) the column is on that step of that round now, with no proof yet, in that run (one run has one online check: the
//      locked reference and certified prompt the brief was made from) and that stay; decided inside the machine's own turn
//      (the runner posts one event at a time), so a Go, a stop, a Submit or a restart that lands while a hand-in is being
//      checked can never let it in afterwards; and the ask is the one its call answered, fixed when the call came in;
//  (d) the model proof is the trust re-check (commons/index.ts whoSeen) as it stands: not decided here, never loosened.
// A stay is one unbroken spell of the column on one step of one round in one run (newStay): an ask lives only in the stay
// it was made in. The refusal tells the helper only that its hand-in is not expected now (no try, step or run is named);
// the log's line says why, for the owner's side.
export const HANDIN_NOT_EXPECTED = 'not-expected'
export const HANDIN_NOT_EXPECTED_WORDS = 'This hand-in is not expected now, so nothing was recorded. End your turn: if Evani.App needs more from you, it sends you a new brief'
const ROLE_STEP: Record<SeatRole, 'build' | 'review'> = { author: 'build', reviewer: 'review' }
export const stayOf = (c: ColumnRecord): number => c.stay ?? 0
// A new stay: every open ask is withdrawn with it.
function newStay(c: ColumnRecord): void {
  c.stay = Math.min(MAX_STAY, stayOf(c) + 1)
  delete c.asks
}
function dropAsk(c: ColumnRecord, role: SeatRole): void {
  if (c.asks === undefined || c.asks[role] === undefined) return
  const rest = { ...c.asks }
  delete rest[role]
  if (Object.keys(rest).length === 0) delete c.asks
  else c.asks = rest
}
// The open ask a hand-in of `agent` under `step_id` answers, or why there is none (for the log's line, never the helper).
// The seat keeps one open ask per try it was briefed for in this stay (a retry, the stuck sweep or an idle resume brief it
// again under the next try): a hand-in under any of those tries answers that try's own ask (the late earlier try the
// failure matrix calls "proof delivered late": asked of this very helper, under this run's one online check, in this
// stay). A try it was never briefed for (a guessed step id) has none.
export function openAskOf(c: ColumnRecord, agent: unknown, step_id: unknown): SeatAsk | string {
  const id = readStepId(step_id)
  if (id === null || id.column !== c.column || (id.step !== 'build' && id.step !== 'review')) return 'it names no build or review step of this column'
  const role: SeatRole = id.step === 'build' ? 'author' : 'reviewer'
  if (typeof agent !== 'string' || agent === '' || c.seats[role].agent !== agent) return 'the caller is not the helper the seat names'
  if (c.run === null) return 'the column has no run'
  if (c.step !== id.step || c.round === null || id.round !== c.round || c.progress === null) return 'the column is not on that step of that round'
  if (id.step === 'build' ? c.progress.built : c.progress.reviewed) return 'that step has its proof already'
  const open = c.asks?.[role] ?? []
  if (open.length === 0) return 'the seat has no open ask (no brief went out in this stay, or it was withdrawn)'
  const a = open.find((x) => x.step_id === step_id)
  if (a === undefined) return 'Evani.App never gave this helper that try’s brief in this stay'
  if (a.agent !== agent) return 'the seat’s open ask is another helper’s'
  if (a.run !== c.run.id) return 'the seat’s open ask is from another run'
  if (a.stay !== stayOf(c)) return 'the seat’s open ask is from another stay'
  return a
}
// The lock a hand-in is recorded against (a review's base lock; a build's reference), when the call names it.
export interface HandInLock {
  reference_sha256?: string
  prompt_version?: number
}
// Why this hand-in is not taken, or null: the binding, the one place every hand-in passes. `lock`: what it is recorded
// against; it must be what the brief was made from when the ask knows that (one run has one online check, so it always is:
// this is the belt to that braces).
export function handInProblem(c: ColumnRecord, step_id: unknown, hand_in: unknown, lock?: HandInLock): string | null {
  if (!isObj(hand_in) || typeof hand_in.agent !== 'string' || typeof hand_in.ask !== 'string' || !ASK_ID_RE.test(hand_in.ask)) return 'it names no ask Evani.App fixed when its call came in'
  const a = openAskOf(c, hand_in.agent, step_id)
  if (typeof a === 'string') return a
  if (a.id !== hand_in.ask) return 'it answers an earlier ask than the seat’s open one for that try'
  if (lock !== undefined && a.reference_sha256 !== undefined && lock.reference_sha256 !== undefined && lock.reference_sha256 !== a.reference_sha256) return 'it would be recorded against another locked reference than its brief was made from'
  if (lock !== undefined && a.prompt_version !== undefined && lock.prompt_version !== undefined && lock.prompt_version !== a.prompt_version) return 'it would be recorded against another certified prompt than its brief was made from'
  return null
}
// ---- The run binding (28 Nov 2026; docs/evani-commons.md, "A result is taken only in the run it was worked out in") ----
// The fourth safety review (N1) found the hand-in binding's mistake in a path that is not a hand-in: the "re-score not
// needed" step read the reviewer's session, which takes a while, and an owner's Stop then Go (or Submit) landing meanwhile
// let that old run's judgement settle the new run's review, with the old run's base and lock. Every result Evani.App
// itself posts after asynchronous work is the same shape (an online check, a fold, a pack, a send, a start's answer, a
// wait, a failure, a re-score settled, a notice told, the live version taken or kept), so the family is closed here, once:
// each names the run it was worked out in (`run`: the runner's request carries it, index.ts the run it read), and it is
// taken only while that is the column's run now (one run has one online check, so the lock it was worked out under is the
// column's too). A result with no run, or another run's, is refused with its line; the step is asked again in the run it
// belongs to, and every module looks for its own proof first, so nothing done is done twice. A helper's hand-in is bound
// tighter still, by its ask (handInProblem, which names the run, the stay and the lock), and is only ever a build, a review
// or a helper's "it can't be made". Clock events (a retry due, a resume, Hold all lifted) are not results: they are judged
// on the column as it stands when they are applied, and only ask a step again; Go, Submit and Stop are the owner's.
export const RUN_BOUND_EVENTS = ['step.proof', 'step.wait', 'step.failed', 'review.attested', 'notice.sent', 'take_live.refused', 'take_live.kept'] as const
const RUN_BOUND: ReadonlySet<string> = new Set(RUN_BOUND_EVENTS)
// A helper's kind of result, bound by its ask (handInProblem, in its handler) whether or not it names one: a build's proof,
// a helper's "it can't be made" of a build (HELPER_ONLY_CODES), and any build's or review's failure that names its hand-in
// (one refused after its call was answered "recorded").
function handInKind(e: Obj): boolean {
  if (e.hand_in !== undefined) return true
  const id = readStepId(e.step_id)
  return id !== null && id.step === 'build' && (e.type === 'step.proof' || (e.type === 'step.failed' && (HELPER_ONLY_CODES as readonly unknown[]).includes(e.code)))
}
// Why this result is not taken in the column's current run, or null. The one place every result of Evani.App's own
// asynchronous work passes (next() asks it before any handler).
export function runBoundProblem(c: ColumnRecord, e: Obj): string | null {
  const type = typeof e.type === 'string' ? e.type : ''
  if (!RUN_BOUND.has(type)) return null
  const id = readStepId(e.step_id)
  if (handInKind(e)) {
    const fits = id !== null && (type === 'step.proof' ? id.step === 'build' : type === 'step.failed' && (id.step === 'build' || id.step === 'review'))
    if (!fits) return 'a helper hands in only a build or a review, so this is no hand-in'
    if (e.run !== undefined && (c.run === null || e.run !== c.run.id)) return 'it was handed in in another run than the column’s current one'
    return null
  }
  // A notice is of the column's block; a column blocked before it ever had a run names none.
  if (type === 'notice.sent') {
    if (c.blocked === null || e.code !== c.blocked.code) return 'it was told of another block than the column’s current one'
    if (!Object.hasOwn(e, 'run') || e.run !== (c.run === null ? null : c.run.id)) return 'it was told in another run than the column’s current one'
    return null
  }
  if (typeof e.run !== 'string' || !isRunId(e.run)) return 'it names no run it was worked out in'
  if (c.run === null || e.run !== c.run.id) return 'it was worked out in another run than the column’s current one'
  return null
}
// The plain line of a result the run binding refused (the log's line says why, for the owner's side).
const RUN_REFUSED_WORDS = 'A result worked out in another run was not taken: nothing was changed, and the step is asked again in the run it belongs to'

// The binding refused it: the helper hears the one plain line, the log's line says why.
function notExpected(t: Turn, why: string): string {
  t.refusal = why
  return HANDIN_NOT_EXPECTED_WORDS
}
// The ask a recorded hand-in answered, on its line (the chain a later reader checks).
const answered = (t: Turn, e: Obj): Obj => (isObj(e.hand_in) && typeof e.hand_in.ask === 'string' ? { answered: { ask: e.hand_in.ask, run: t.c.run?.id ?? '' } } : {})
// What a delivered brief told its helper, as the seat's line keeps it (AskedRef.brief), or null when it is not well formed.
function briefRefOf(v: unknown): NonNullable<AskedRef['brief']> | null {
  if (!isObj(v) || typeof v.sha256 !== 'string' || !SHA_RE.test(v.sha256)) return null
  const n = v.notes
  const notes = isObj(n) && typeof n.path === 'string' && n.path !== '' && n.path.length <= 300 && typeof n.sha256 === 'string' && SHA_RE.test(n.sha256) ? { path: n.path, sha256: n.sha256 } : null
  return { sha256: v.sha256, ...(notes !== null ? { notes } : {}) }
}
// The ask a delivered brief makes, or why it is not one: for this seat's step of the round the column is on now, in its run
// and its stay (a start that took long and came back after the column had moved on makes none).
function askFrom(c: ColumnRecord, role: SeatRole, e: Obj, at: string): SeatAsk | string {
  if (typeof e.ask !== 'string' || !ASK_ID_RE.test(e.ask)) return 'no ask id'
  const id = readStepId(e.step_id)
  if (id === null || id.column !== c.column || id.step !== ROLE_STEP[role]) return 'not this seat’s step'
  if (c.run === null || c.step !== id.step || c.round === null || id.round !== c.round || c.progress === null) return 'the column is not on that step now'
  if (id.step === 'build' ? c.progress.built : c.progress.reviewed) return 'that step has its proof already'
  if (!Number.isInteger(e.stay) || e.stay !== stayOf(c)) return 'the brief was made in another stay'
  if (e.run !== undefined && e.run !== c.run.id) return 'the brief was made in another run'
  const lock = isObj(e.lock) && typeof e.lock.reference_sha256 === 'string' && SHA_RE.test(e.lock.reference_sha256) && Number.isInteger(e.lock.prompt_version) && (e.lock.prompt_version as number) >= 1 ? { reference_sha256: e.lock.reference_sha256, prompt_version: e.lock.prompt_version as number } : null
  return { id: e.ask, agent: e.agent as string, step_id: e.step_id as string, run: c.run.id, stay: stayOf(c), at, ...(lock ?? {}), ...(e.closeup === 1 && role === 'author' ? { closeup: 1 as const } : {}) }
}

// A new step starts its own count of tries, and its own stay.
function moveTo(c: ColumnRecord, step: ColumnRecord['step']): void {
  if (c.step === step) return
  newStay(c)
  c.step = step
  c.attempt = 1
  c.tries.fails = 0
  c.tries.retry_at = null
}
function startRound(c: ColumnRecord, fresh: string): void {
  newStay(c)
  c.n += 1
  c.round = fresh
  c.progress = { built: false, reviewed: false, good: null, goal_met: false, folded: false, packed: false, sent: false }
  c.tries = { fails: 0, resumes: 0, fold_waits: 0, retry_at: null }
}
// The next step of the current round that has no proof yet; null when the round is finished. A fold that has had to wait
// 5 times steps aside for the pack and the send (they depend only on the round's record) and is owed afterwards.
function pendingOf(c: ColumnRecord): WorkStep | null {
  const g = c.progress
  if (g === null) return null
  if (!g.built) return 'build'
  if (!g.reviewed) return 'review'
  if (g.good !== true) return null
  // A code item (tab 1.5.138) is kept on its branch once its trusted code review beats its best round: never packed or
  // sent, and not folded by the engine's fold (it folds catalogue blocks only).
  if (isCodeBlock(c.block)) return null
  // An own item's block (My items' Create draft, 5.77; the owner's confirmed brief, 9 Dec 2026: own items stay on this
  // computer, no upload or hand-in, a finished round needs no website approval): kept on its branch, never folded, packed
  // or sent.
  if (isOwnBlock(c.block)) return null
  // A re-base round (29 Nov 2026) is packed and nothing more here: it is never folded (its version folds in once the owner
  // approves it on Evani.app) and never sent by the machine: only the owner's own Send hands it in (commons/index.ts).
  if (c.run !== null && c.run.rebase !== undefined) return g.packed ? null : 'pack'
  if (!g.folded && c.tries.fold_waits < MAX_FOLD_WAITS) return 'fold'
  if (!g.packed) return 'pack'
  if (!g.sent) return 'send'
  return g.folded ? null : 'fold'
}
function seatIdle(c: ColumnRecord, role: SeatRole): void {
  const seat = c.seats[role]
  if (seat.state === 'starting' || seat.state === 'working') seat.state = 'idle'
}

// Asks for the step the column is on, unless nothing may start now. Under Hold all the column waits for the lift.
function enter(t: Turn, words: string, extra: Obj = {}): void {
  const c = t.c
  const why = closed(t)
  if (why === 'hold') {
    if (c.wait === null || c.wait.until !== HOLD_UNTIL) t.log.push({ type: 'step.wait', words: HOLD_WORDS, data: { step: c.step, reason: 'held' } })
    c.wait = { reason: 'held', until: HOLD_UNTIL, words: HOLD_WORDS }
    return
  }
  if (why !== null) return
  c.wait = null
  const step = c.step as WorkStep
  const id = currentId(c)
  if (step === 'check_online') t.effects.push({ do: 'sync.checkOnline', step_id: id, column: c.column, block: c.block })
  else if (step === 'build' || step === 'review') {
    const role: SeatRole = step === 'build' ? 'author' : 'reviewer'
    if (c.seats[role].state !== 'working') c.seats[role].state = 'starting'
    t.effects.push({ do: 'starter.ensure', step_id: id, column: c.column, role, round: c.round as string })
  } else t.effects.push({ do: `handin.${step}`, step_id: id, column: c.column, round: c.round as string })
  t.log.push({ type: 'step.entered', step_id: id, words, data: { ...extra, step, attempt: c.attempt } })
}
const ENTER_WORDS: Record<WorkStep, (c: ColumnRecord) => string> = {
  check_online: (c) => (isCodeBlock(c.block) ? 'Checking the mechanic’s spec and its best round so far (a code item: it stays in this project)' : 'Checking Evani.app first: the live version, the locked reference and the claim'),
  build: (c) => `${rounds(c)}: the author is ${isCodeBlock(c.block) ? 'writing the code and its automatic run' : 'building'}`,
  review: (c) => `${rounds(c)}: the reviewer is ${isCodeBlock(c.block) ? 'reviewing its code' : 'scoring it'}`,
  fold: (c) => `${rounds(c)}: folding it into the shared working copy`,
  pack: (c) => `${rounds(c)}: packing it`,
  send: (c) => `${rounds(c)}: sending it to Evani.app for Evani.app approval`
}

// The line when a wait ends (27 Nov 2026, the owner on Evani.Dev column 145's card, "what does this even mean 'The wait is
// over: the online check again'"): what it waited for, and what the column does now, in plain words.
function waitedFor(w: ColumnRecord['wait']): string {
  if (w === null) return 'its turn'
  const said = w.words.toLowerCase()
  if (said.includes('reference picture')) return 'its reference picture to be made'
  // A turned-down round still in the shared copy (sync.ts check, the owner's "Wait instead" of 28 Nov 2026).
  if (w.reason === 'blocks' && said.includes('turned down by the owner, is still in the shared copy')) return 'the turned-down change to be taken out, or a new version to be approved'
  if (w.reason === 'blocks') return 'the blocks it is built from'
  if (w.reason === 'queue') return said.includes('helper') ? 'a free helper' : 'a free place'
  if (w.reason === 'usage') return 'room in the Claude bundle'
  if (w.reason === 'credit') return 'its account’s allowance or credit to reset'
  if (w.reason === 'offline') return 'this PC to be back online'
  if (w.reason === 'server') return 'Evani.app to answer'
  if (w.reason === 'claim') return 'another PC to finish with this block'
  if (w.reason === 'research') return 'internet search to be switched on, for its research'
  if (w.reason === 'busy') return 'its helper to finish its last turn'
  return 'its turn'
}
const AGAIN_WORDS: Record<WorkStep, (c: ColumnRecord) => string> = {
  check_online: () => 'checking Evani.app again for a live version and the reference picture before starting',
  build: (c) => `${rounds(c)}, the Designer builds it again`,
  review: (c) => `${rounds(c)}, the Reviewer scores it again`,
  fold: (c) => `${rounds(c)}, adding it to this project again (nothing is sent to Evani.app yet)`,
  pack: (c) => `${rounds(c)}, getting it ready to send again (nothing is sent to Evani.app yet)`,
  send: (c) => `${rounds(c)}, sending it to Evani.app again for approval`
}

// How a Submit run ends, in one plain line with what happens next: the card's line.
export const SUBMIT_NEXT = 'Next: Go makes a new round, and it is sent by itself when it beats Evani.app'
function submitDone(t: Turn): string {
  const c = t.c
  const g = c.progress
  if (isCodeBlock(c.block)) {
    if (g !== null && g.good === true) return `Round ${c.n} passed its trusted code review and is kept: a mechanic stays in this project and is never sent`
    if (g !== null && g.good === false) return line(`Not kept (round ${c.n}): ${t.why || 'it is not a trusted round that beats the mechanic’s best'}. Next: Go makes a new round`, 'Not kept').slice(0, 300)
    return `Round ${c.n} is finished`
  }
  if (isOwnBlock(c.block) && g !== null && g.good === true) return OWN_KEPT_WORDS(c.n)
  if (g !== null && g.sent) return `Round ${c.n} is sent: handed in, waiting for Evani.app approval`
  if (g !== null && g.good === false) return line(`Not sent (round ${c.n}): ${t.why || 'it is not a trusted round that beats Evani.app’s version'}. ${SUBMIT_NEXT}`, 'Not sent').slice(0, 300)
  return `Round ${c.n} is finished`
}

// How a re-base run ends, in one plain line with what happens next: the card's line.
export const REBASE_SEND_WORDS = 'it waits for your Send to Evani.app, where it waits again for your approval'
function rebaseDone(t: Turn): string {
  const c = t.c
  const g = c.progress
  const live = c.run?.rebase?.live ?? ''
  if (g !== null && g.packed) return line(`Re-packed (round ${c.n}): the same look as the live version ${live}, on the current engine; ${REBASE_SEND_WORDS}`, 'Re-packed').slice(0, 300)
  if (g !== null && g.good === false) return line(`Not re-packed (round ${c.n}): ${t.why || 'it is not trusted, or it scores lower than the live version'}. Nothing is sent`, 'Not re-packed').slice(0, 300)
  return `Round ${c.n} is finished`
}

// A round carried on past a new online check (a Go or a Submit on a column stopped or blocked part-way): the next try of
// its build and of its review, one more than the highest the log has ever named for that round (the bridge's `tries` on
// the check's proof: commons/index.ts triesOf). The 27 Nov 2026 second safety review (P4): a Go asked the round's review
// at try 1 again, the very step id the earlier run had asked under its own check, so a late hand-in of that run's
// reviewer was filed against the new check (and its locked reference). With a try the round never had, it never is.
interface CarriedTries {
  round: string
  build: number
  review: number
}
const isTry = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 99
function carriedTriesOf(c: ColumnRecord, data: Obj): CarriedTries | null {
  const x = isObj(data.tries) ? data.tries : null
  if (x === null || c.round === null || x.round !== c.round || !isTry(x.build) || !isTry(x.review)) return null
  return { round: c.round, build: x.build, review: x.review }
}

// After a proof: the round's next step, or the next round, or done. `tries`: the round is carried on past a new online
// check, so its build or review asks a try it never had.
function advance(t: Turn, fresh: string, tries: CarriedTries | null = null): void {
  const c = t.c
  const run = c.run as ColumnRun
  let step = pendingOf(c)
  if (step === null) {
    const met = c.progress !== null && c.progress.goal_met
    if (met || c.n >= run.round_cap) {
      moveTo(c, 'done')
      c.wait = null
      t.log.push({ type: 'step.entered', words: run.rebase !== undefined ? rebaseDone(t) : run.submit === true ? submitDone(t) : met ? `Done after round ${c.n} of ${run.round_cap}: the goal is reached` : `Done: round ${c.n} of ${run.round_cap} was the last of this run`, data: { step: 'done', goal_met: met } })
      return
    }
    startRound(c, fresh)
    step = 'build'
  }
  moveTo(c, step)
  if (tries !== null && tries.round === c.round && (step === 'build' || step === 'review')) c.attempt = Math.max(c.attempt, tries[step])
  enter(t, ENTER_WORDS[step](c))
}

// The column cannot go on: one code, one plain sentence, one notice (kept back while nothing may leave).
// A failure that would come back the same way (commonsRootRepair.ts classifyFailure) first gets a root-cause repair: its
// notice waits for the repair's end (7 Dec 2026, the owner's confirmed brief "Auto root-cause repair for failed builds").
// `kind`: the failure's kind when the caller worked it out (onFailed); else it is read from the block and its causes.
function block(t: Turn, code: string, words: string, kind?: FailureKind): void {
  const open = !held(t) && !stopped(t)
  const said = clipLine(words, 'no reason was given', 400)
  t.c.blocked = { code, words: said, notified: open }
  t.c.wait = null
  t.c.tries.retry_at = null
  t.log.push({ type: 'blocked', words: said, data: { code } })
  if (rootRepair(t, kind ?? blockKind(t.c), 'auto')) t.c.blocked.notified = false
  else if (open) t.effects.push({ do: 'repair.notify', column: t.c.column, code, words: t.c.blocked.words })
  // A block is the round's failed result, with its cause and its 5 Whys (unless the round has its result already: a
  // finished round whose live version can't be taken over this PC's copy is the owner's decision, not a failure of it).
  if (!hasOutcome(t.c)) failedOutcome(t, code, said)
}

// ---- Root-cause repair (7 Dec 2026; docs/evani-commons.md 5.74; src/shared/commonsRootRepair.ts) ----
// The owner's confirmed brief "Auto root-cause repair for failed builds" (see REPO-47). A failure that
// comes back the same way (a deterministic class) is never tried again unchanged: the column stays blocked, a repair helper
// gets the failure chain and fixes the cause in the column's own project, and the failed step runs again (the round then
// goes through its usual checks and its idempotent send). A cause in Evani.App itself is reported, never patched (his
// answer: "we don't want users editing the actual app"). MAX_ROOT_REPAIRS per column and class (his default: 2), then the
// block stays "Needs you" with the cause the repair found, and the notice carries the error report (commons/rootRepair.ts).
const rootOf = (c: ColumnRecord): ColumnRootRepair => (c.root === undefined ? { tries: {}, seen: null, active: null, last: null } : structuredClone(c.root))
const rootId = (cls: RootClass, k: number, n: number): string => `${cls}-${Math.min(999, k)}-${Math.min(999_999, n)}`
// The failure behind a block: a "tries" block's is the newest cause the round's fixes met.
function failureOf(c: ColumnRecord): { code: string; words: string } {
  const b = c.blocked as NonNullable<ColumnRecord['blocked']>
  const newest = c.repair !== undefined && c.repair.round === c.round ? c.repair.causes.at(-1) : undefined
  return b.code === 'tries' && newest !== undefined ? { code: newest.code, words: newest.words } : { code: b.code, words: b.words }
}
// A failed try that was not repaired: the same failure again is deterministic.
function noteSeen(t: Turn, step: WorkStep, code: string, words: string): void {
  const r = rootOf(t.c)
  r.seen = { step, code: CODE_RE.test(code) ? code : 'failed', words: clipLine(words, 'no reason was given', 400), round: t.c.round, at: t.at }
  t.c.root = r
}
// A blocked column's deterministic failure: a repair helper is asked for (true), or the class's repairs are used, or its
// cause is Evani.App's own (false: the block's notice goes now, and with it the error report).
function rootRepair(t: Turn, kind: FailureKind, by: 'auto' | 'owner'): boolean {
  const c = t.c
  if (kind.kind !== 'deterministic' || c.blocked === null || !isWorkStep(c.step) || isCreditRefusal(c.blocked.words)) return false
  const r = rootOf(c)
  if (r.active !== null) return true
  const f = failureOf(c)
  const cls = kind.cls
  const used = r.tries[cls] ?? 0
  const what = CLASS_WORDS[cls]
  r.seen = null
  if (kind.where === 'app') {
    r.last = { id: rootId(cls, used + 1, c.n), cls, outcome: 'app', cause: clipLine(`${cap(what)}: ${f.words}`, cap(what), 400), words: 'A repair helper never edits Evani.App itself, so the cause goes to the owner in an error report', at: t.at }
    c.root = r
    t.log.push({ type: 'repair.ended', words: clipLine(`Not repaired automatically: the cause is in Evani.App itself (${what}), which a repair helper never edits. An error report goes to the owner with the cause`, 'Reported to the owner', 400), data: { id: r.last.id, cls, outcome: 'app', code: f.code } })
    return false
  }
  if (used >= MAX_ROOT_REPAIRS) {
    const before = r.last !== null && r.last.cls === cls ? ` The last repair found: ${r.last.cause}` : ''
    r.last = { id: rootId(cls, used, c.n), cls, outcome: 'capped', cause: clipLine(`Not repaired again: ${MAX_ROOT_REPAIRS} of ${MAX_ROOT_REPAIRS} repairs for “${what}” were tried on this column.${before}`, 'Not repaired again', 400), words: 'It needs you now', at: t.at }
    c.root = r
    t.log.push({ type: 'repair.ended', words: clipLine(r.last.cause, 'Not repaired again', 400), data: { id: r.last.id, cls, outcome: 'capped', code: f.code } })
    return false
  }
  const step = c.step
  const k = used + 1
  r.active = { id: rootId(cls, k, c.n), cls, where: 'engine', step, code: CODE_RE.test(f.code) ? f.code : 'failed', words: clipLine(f.words, 'no reason was given', 400), round: c.round, n: c.n, by, at: t.at, state: 'asked', agent: '' }
  c.root = r
  t.log.push({ type: 'repair.asked', words: clipLine(`Repair ${k} of ${MAX_ROOT_REPAIRS}${by === 'owner' ? ', on the owner’s Resolve' : ''}: ${STEP_WORDS[step]} would fail the same way again (${what}), so it is not tried again as it is. A repair helper gets the failure chain, fixes the cause, and then ${STEP_WORDS[step]} runs again by itself`, 'A repair helper is asked for', 400), data: { id: r.active.id, cls, code: r.active.code, by, try: k } })
  if (!held(t) && !stopped(t)) t.effects.push({ do: 'repair.root', column: c.column, code: cls, id: r.active.id })
  return true
}
// The repair's start is owed again (Hold all lifted, a restart, a wait for room that is over).
function rootDue(t: Turn): boolean {
  const a = t.c.root?.active ?? null
  if (a === null || held(t) || stopped(t)) return false
  return a.state === 'asked' || (a.state === 'waiting' && (a.until === undefined || ms(t.at) >= ms(a.until)))
}
function onRepairStarted(t: Turn, e: Obj): string | null {
  const c = t.c
  const r = rootOf(c)
  const a = r.active
  if (a === null || e.id !== a.id) return 'A repair helper’s start for a repair this column is not waiting for was ignored'
  if (typeof e.agent !== 'string' || !AGENT_RE.test(e.agent)) return 'A repair start that names no helper was ignored'
  if (a.state === 'working' && a.agent === e.agent) return 'This repair helper is at work already'
  const k = Math.min(MAX_ROOT_REPAIRS, (r.tries[a.cls] ?? 0) + 1)
  r.tries[a.cls] = k
  r.active = { ...a, state: 'working', agent: e.agent }
  delete r.active.wait
  delete r.active.until
  c.root = r
  t.log.push({ type: 'repair.started', words: clipLine(`Repair ${k} of ${MAX_ROOT_REPAIRS} started: the repair helper (${e.agent}) looks for the root cause of “${CLASS_WORDS[a.cls]}” and fixes it in the column’s own project`, 'A repair helper started', 400), data: { id: a.id, cls: a.cls, agent: e.agent, try: k } })
  return null
}
function onRepairWait(t: Turn, e: Obj): string | null {
  const c = t.c
  const r = rootOf(c)
  const a = r.active
  if (a === null || e.id !== a.id || a.state === 'working') return 'A wait for a repair this column is not starting was ignored'
  if (!isTime(e.until)) return 'A repair wait with no time was ignored'
  const words = clipLine(e.words, 'no room for its helper yet', 400)
  const again = a.wait === words
  r.active = { ...a, state: 'waiting', wait: words, until: e.until }
  c.root = r
  // The real reason, said once (a wait is never a counted try).
  if (!again) t.log.push({ type: 'repair.asked', words: clipLine(`The repair helper waits to start: ${words}. It starts by itself; this is not a failed try`, 'The repair helper waits to start', 400), data: { id: a.id, cls: a.cls, waiting: true } })
  return null
}
function onRepairEnded(t: Turn, e: Obj): string | null {
  const c = t.c
  const r = rootOf(c)
  const a = r.active
  if (a === null || e.id !== a.id) return 'The end of a repair this column is not waiting for was ignored'
  const outcome = e.outcome
  if (typeof outcome !== 'string' || !(ROOT_OUTCOMES as readonly string[]).includes(outcome) || outcome === 'capped') return 'A repair end with no readable outcome was ignored'
  if (!(ROOT_CLASSES as readonly string[]).includes(a.cls)) return 'A repair of an unknown kind was ignored'
  const commit = typeof e.commit === 'string' && /^[0-9a-f]{7,40}$/.test(e.commit) ? { commit: e.commit } : {}
  const last: RootLast = { id: a.id, cls: a.cls, outcome: outcome as RootLast['outcome'], cause: clipLine(e.cause, outcome === 'fixed' ? 'the cause was fixed' : 'no cause was found', 400), words: clipLine(e.words, 'it did not say', 400), at: t.at, ...commit }
  // A repair whose helper recorded no finding at all, even when asked again (8 Dec 2026, column 150): recorded as such, and
  // not counted as one of the class's repairs (REPO-47's two). It never loops: the column stays blocked for the owner.
  const uncounted = e.counted === false && (outcome === 'empty' || outcome === 'failed') && a.state === 'working'
  if (uncounted) r.tries[a.cls] = Math.max(0, (r.tries[a.cls] ?? 0) - 1)
  r.active = null
  r.last = uncounted ? { ...last, words: clipLine(`${last.words}; not counted as a repair`, 'not counted as a repair', 400) } : last
  r.seen = null
  c.root = r
  const said = lastWords(r.last)
  t.log.push({ type: 'repair.ended', words: clipLine(said, 'The repair ended', 400), data: { id: a.id, cls: a.cls, outcome, ...(a.agent ? { agent: a.agent } : {}), ...commit, ...(uncounted ? { counted: false } : {}) } })
  if (c.blocked === null) return null
  if (outcome === 'fixed' && isWorkStep(c.step)) {
    // The cause is fixed: the failed step runs again, as a fresh chance (its tries and the round's automatic fixes start
    // again from none; its verdict notes stay). The round then goes through its usual checks and its one send.
    c.blocked = null
    c.tries.fails = 0
    c.tries.resumes = 0
    c.tries.retry_at = null
    if (c.repair !== undefined) c.repair = { round: c.round, fixes: 0, causes: [], ...(c.repair.judged !== undefined && c.repair.round === c.round ? { judged: c.repair.judged } : {}) }
    bump(c)
    enter(t, clipLine(`After the repair: ${STEP_WORDS[c.step]} again (${last.cause})`, 'After the repair: the step again', 400), { repaired: a.id })
    return null
  }
  // Not fixed: it stays blocked and needs the owner, with the cause the repair found; the notice (and its error report) go
  // now, once.
  const open = !held(t) && !stopped(t)
  c.blocked = { ...c.blocked, words: clipLine(`${said}. It failed with: ${a.words}`, said, 400), notified: open }
  // A block line of its own: the notice owed is this one, with the cause found (ledger.ts notice).
  t.log.push({ type: 'blocked', words: c.blocked.words, data: { code: c.blocked.code, repair: a.id } })
  if (open) t.effects.push({ do: 'repair.notify', column: c.column, code: c.blocked.code, words: c.blocked.words })
  if (hasOutcome(c) && c.outcome !== undefined && c.outcome.state === 'failed') {
    const whys = [...(c.outcome.whys ?? [])].slice(0, 4)
    whys.push(clipLine(`What did the repair find? ${said}`, 'What did the repair find?', 400))
    c.outcome = { ...c.outcome, whys }
  }
  return null
}

// ---- A round's one final result, and the automatic fixes before it (4 Dec 2026; docs/evani-commons.md 5.66; see REPO-45) ----
// Every round ends in exactly one result on its column (RoundOutcome): submitted,
// withheld (it lost to the version in Evani.app's catalogue: its scores and what lost), failed (a technical check still
// failed after the automatic fixes: its cause and a 5 Whys) or kept (a re-pack or a mechanic). A brand-new item has nothing
// to lose to, so once its checks pass it is submitted; only a technical check that keeps failing holds it back.

// The current round's fixes so far (a new round starts with none).
function repairOf(c: ColumnRecord): ColumnRepair {
  return c.repair !== undefined && c.repair.round === c.round ? c.repair : { round: c.round, fixes: 0, causes: [] }
}
const hasOutcome = (c: ColumnRecord): boolean => c.outcome !== undefined && c.outcome.round === c.round
const total1 = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : Math.max(0, Math.min(100, Math.round(v * 10) / 10)))
const of100 = (n: number | null): string => (n === null ? 'no score' : `${n}/100`)
// The total a result line shows: the very number the one bar compared (commonsQuality.ts qualityTotal), else the stored one.
const shownTotal = (s: Parameters<typeof qualityTotal>[0]): number | null => qualityTotal(s) ?? scoreTotal(s ?? null)
// The one bar's reason cut to 90 characters for a short line: the areas it names in brackets go first ("a lower total: 70
// against 80 (lower in …)" keeps "a lower total: 70 against 80"), and a reason still too long is cut at a word, never mid-word.
function shortWhy(why: string): string {
  if (why.length <= 90) return why
  const bare = why.replace(/ \((?:lower|better) in [^()]*\)$/, '').replace(/, though lower in [^()]*$/, '')
  return bare.length <= 90 ? bare : `${bare.slice(0, 89).replace(/\s+\S*$/, '')}…`
}
function settle(t: Turn, state: OutcomeState, code: string, words: string, more: Partial<RoundOutcome> = {}): void {
  t.c.outcome = { round: t.c.round, n: t.c.n, state, code: CODE_RE.test(code) ? code : 'failed', words: clipLine(words, 'Decided', 400), at: t.at, ...more }
}
// Why a cause keeps happening, in plain words (the 5 Whys' deeper step; Evani.App's own reading of the code, never a guess
// about the helper). A code not listed has no deeper step: the chain ends at the reason itself.
const CAUSE_WHY: Record<string, string> = {
  'no-research': 'Evani.App’s own record of the helper’s session showed no web search or page opened that it could count, so the research rule refused the hand-in each time',
  'no-proof': 'The helper’s turns ended without the done-proof call, so Evani.App had nothing of the step it could check',
  'not-on-base': 'The hand-in was not built on the round’s base commit, so it could not be taken as this round',
  'no-closeup': 'The build came without close-up crops that hold up against the locked reference',
  [MERGE_CONFLICT]: 'The round’s change and the main branch changed the same files in ways that do not merge by themselves',
  'not-trusted': 'Its review was not made in a trusted model’s own session, and only a trusted review can send a round',
  idle: 'No helper was at work and no command ran for ten minutes at a time, so the step never moved',
  'not-started': 'No helper could be started for the step',
  'start-failed': 'No helper could be started for the step',
  'helper-failed': 'The helper stopped with an error before the step was done',
  'seat-ended': 'The helper was stopped or archived before the step was done',
  error: 'The step’s command failed with an error each time'
}
// The round's 5 Whys, from Evani.App's own record of what failed and what the fixes met (at most 5, each one plain line).
function fiveWhys(c: ColumnRecord, step: WorkStep, code: string, words: string, r: ColumnRepair): string[] {
  const out: string[] = []
  const what = c.round === null ? 'this run' : `round ${c.n}`
  out.push(`Why was ${what} not sent to Evani.app? ${cap(STEP_WORDS[step])} could not be finished${r.fixes > 0 ? `, even after ${r.fixes} automatic fix${r.fixes === 1 ? '' : 'es'}` : ''}`)
  out.push(`Why could ${STEP_WORDS[step]} not be finished? ${clipLine(words, 'no reason was given', 300)}`)
  const codes = [...new Set(r.causes.map((x) => x.code))]
  if (r.fixes > 0) out.push(`Why did the automatic fixes not help? ${codes.length <= 1 ? `Every try met the same problem (${codes[0] ?? code}), so it is not a passing hiccup` : `The tries met different problems (${codes.slice(-4).join(', ')})`}`)
  // A start that failed says its own reason (7 Dec 2026, Evani.Dev column 150: the chain ended at "No helper could be started
  // for the step" while the start's own words, "No brief was made: it would be over 9,000 characters", were the cause).
  const last = r.causes.at(-1)
  const startWords = (code === 'start-failed' || code === 'not-started' || code === 'tries') && last !== undefined && (last.code === 'start-failed' || last.code === 'not-started') ? last.words : (code === 'start-failed' || code === 'not-started') ? words : ''
  const deeper = startWords !== '' ? `No helper could be started for the step, because: ${clipLine(startWords, 'no reason was given', 300)}` : (CAUSE_WHY[code] ?? CAUSE_WHY[codes.at(-1) ?? ''])
  if (deeper !== undefined) out.push(`Why does that keep happening? ${deeper}`)
  return out.slice(0, 5).map((x) => clipLine(x, 'Why?', 400))
}
function failedOutcome(t: Turn, code: string, words: string): void {
  const c = t.c
  const step: WorkStep = isWorkStep(c.step) ? c.step : 'check_online'
  const r = repairOf(c)
  const rn = c.round === null ? 'this run' : `round ${c.n}`
  settle(t, 'failed', code, `Failed (${rn}): ${clipLine(words, 'no reason was given', 300)}${r.fixes > 0 ? `. Automatic fixes tried: ${r.fixes} of ${MAX_FIXES}` : ''}`, { fixes: r.fixes, whys: fiveWhys(c, step, code, words, r) })
}
function submittedOutcome(t: Turn, code = 'sent', why = ''): void {
  const c = t.c
  const j = repairOf(c).judged
  if (code === ALREADY_LIVE) {
    settle(t, 'submitted', code, `Submitted (round ${c.n}): Evani.app already has this very version, so there was nothing more to send${why ? `: ${why}` : ''}`)
    return
  }
  const first = j !== undefined && j.live === null
  const sc = j === undefined ? '' : ` (it scores ${of100(j.round)}${first ? '' : `; Evani.app’s version scores ${of100(j.live)}`})`
  // The areas it is lower in than Evani.app's version, as the one bar named them in its verdict ("higher total: 67.8 against
  // 58.5, though lower in colour"): said on the sent line too, so the owner sees where it got worse before he approves.
  const down = j !== undefined && !first ? /, though (lower in [^()]{1,120})$/.exec(j.why) : null
  settle(t, 'submitted', first ? 'first-version' : code, `Submitted (round ${c.n}): sent to Evani.app, where it waits for the owner’s approval${first ? '. A first version: nothing was online to beat, so it went once its checks passed' : ''}${sc}${down ? `, though it is ${down[1]}` : ''}`, j === undefined ? {} : { scores: { round: j.round, live: j.live } })
}
// A trusted round that was not sent (or a mechanic's that did not beat its best): held back, with both scores and what lost.
// The words follow the two numbers (the owner, 2026-12-07: "67.8 is better than 58.5"): lower, the same (a tie never
// replaces it), or higher and held for another reason (the scores can't be compared, or one can't be read), never "not
// better" beside a higher number. `lost-to-live` is only ever a lower or equal score; a higher one is `not-comparable`.
function withheldOutcome(t: Turn, why: string, review: RoundRecord['review'] | null, live: number | null): void {
  const c = t.c
  const mine = review === null ? (repairOf(c).judged?.round ?? null) : total1(shownTotal(review))
  const lost = review !== null && Array.isArray(review.wrong) ? review.wrong.filter((x) => typeof x === 'string' && x.trim() !== '').slice(0, 5).map((x) => clipLine(x, 'not said', 300)) : []
  const reason = clipLine(why, 'it did not score higher than the live version', 200)
  const tail = lost.length ? `. What lost: ${clipLine(lost.slice(0, 2).join('; '), '', 120)}` : ''
  const more = { scores: { round: mine, live }, ...(lost.length ? { lost } : {}) }
  if (isCodeBlock(c.block)) {
    settle(t, 'withheld', 'not-better', `Held back (round ${c.n}): ${mine === null ? 'it is' : `it scores ${of100(mine)},`} not better than the mechanic’s best so far, so it is not sent: ${reason}${tail}`, more)
    return
  }
  const lead = `Held back (round ${c.n}): `
  if (mine === null || live === null) {
    const said = mine !== null ? `it scores ${of100(mine)}, and it is not sent` : live !== null ? `Evani.app’s version scores ${of100(live)}, and this round is not sent` : 'it is not sent'
    settle(t, 'withheld', 'lost-to-live', `${lead}${said}: ${reason}${tail}`, more)
    return
  }
  if (mine < live) settle(t, 'withheld', 'lost-to-live', `${lead}it scores ${of100(mine)}, lower than Evani.app’s version (${of100(live)}), so it is not sent: ${reason}${tail}`, more)
  else if (mine === live) settle(t, 'withheld', 'lost-to-live', `${lead}it scores ${of100(mine)}, the same as Evani.app’s version (${of100(live)}); a tie never replaces it, so it is not sent: ${reason}${tail}`, more)
  else settle(t, 'withheld', 'not-comparable', `${lead}it scores ${of100(mine)}, higher than Evani.app’s version (${of100(live)}), but it is not sent: ${reason}${tail}`, more)
}
// A verdict that is not trusted, once the fixes are used (or where none applies): the round's failed result.
function notTrustedOutcome(t: Turn, why: string): void {
  const c = t.c
  const r = repairOf(c)
  c.repair = { ...r, round: c.round, causes: [...r.causes, { step: 'review' as WorkStep, code: 'not-trusted', words: clipLine(why, 'its review is not a trusted one', 300), at: t.at }].slice(-(MAX_FIXES + 1)) }
  const rr = repairOf(c)
  settle(t, 'failed', 'not-trusted', `Failed (round ${c.n}): its review is not a trusted one, and only a trusted review can send a round: ${clipLine(why, 'not trusted', 200)}. Submit has it scored again by a fresh trusted reviewer`, { fixes: rr.fixes, whys: fiveWhys(c, 'review', 'not-trusted', why, rr) })
}
// The verdict as it was judged (its reason, the round's total and the live version's), kept on the round's notes for its
// result line at the send.
function noteJudged(c: ColumnRecord, why: string, mine: number | null, live: number | null): void {
  const r = repairOf(c)
  c.repair = { ...r, round: c.round, judged: { why: clipLine(why, '', 400), round: total1(mine), live: total1(live) } }
}
// The step has used its tries, or a hand-in of a build or a review was refused for good: the next automatic fix, or (fixes
// used, or a refusal no retry can change) the round's failed result. `failed`: the step's failure line, written first.
function fixOrFail(t: Turn, code: string, words: string, failed: LogLine | null, blockCode: string, blockWords: string, fixable = true, freshFrom = 2): void {
  const c = t.c
  const step = c.step as WorkStep
  const r = repairOf(c)
  const causes = [...r.causes, { step, code: CODE_RE.test(code) ? code : 'failed', words: clipLine(words, 'no reason was given', 300), at: t.at }].slice(-(MAX_FIXES + 1))
  if (!fixable || r.fixes >= MAX_FIXES) {
    if (failed !== null) t.log.push(failed)
    c.repair = { ...r, round: c.round, causes }
    block(t, blockCode, r.fixes > 0 ? `${blockWords}; ${r.fixes} automatic fix${r.fixes === 1 ? '' : 'es'} did not help` : blockWords)
    return
  }
  const k = r.fixes + 1
  c.repair = { ...r, round: c.round, fixes: k, causes }
  c.tries.fails = 0
  c.tries.resumes = 0
  c.tries.retry_at = null
  c.wait = null
  if (step === 'build' || step === 'review') {
    if (failed !== null) t.log.push(failed)
    const role: SeatRole = step === 'build' ? 'author' : 'reviewer'
    const seat = c.seats[role]
    // From the second fix on, a fresh helper: a session that went wrong twice is not asked a third time.
    const fresh = k >= freshFrom && seat.agent !== '' && seat.state !== 'working'
    if (fresh) {
      t.log.push({ type: 'seat.ended', words: line(`The ${role}’s earlier helper (${seat.agent}) is not used again: automatic fix ${k} asks a fresh ${role}`, 'A fresh helper for the fix').slice(0, 400), data: { role, agent: seat.agent, vacate: true, why: 'automatic fix' } })
      c.seats[role] = { agent: '', state: 'none' }
      dropAsk(c, role)
    } else if (seat.state === 'starting' || seat.state === 'working') seat.state = seat.agent === '' ? 'none' : 'idle'
    bump(c)
    enter(t, line(`Automatic fix ${k} of ${MAX_FIXES}: ${STEP_WORDS[step]} again${fresh ? ` with a fresh ${role}` : ''}, briefed with what went wrong (${causes[causes.length - 1].code})`, 'Automatic fix').slice(0, 400), { fix: k, cause: causes[causes.length - 1].code })
    return
  }
  // An online check, a fold, a pack or a send: tried again after a longer wait each fix (2, 10, then 30 minutes).
  const after = FIX_AFTER_MS[k - 1]
  t.log.push({ ...(failed ?? { type: 'step.failed', data: { step, code } }), words: line(`${failed?.words ?? `${cap(STEP_WORDS[step])} failed: ${words}`}; automatic fix ${k} of ${MAX_FIXES}: tried again in ${span(after)}`, 'Automatic fix').slice(0, 400), data: { ...(failed?.data ?? { step, code }), fix: k } })
  const why = closed(t)
  if (why === null) {
    c.tries.retry_at = plus(t.at, after)
    t.effects.push({ do: 'repair.schedule', step_id: currentId(c), column: c.column, due: c.tries.retry_at, after_ms: after })
  } else if (why === 'hold') c.wait = { reason: 'held', until: HOLD_UNTIL, words: HOLD_WORDS }
}
// A new run (a Go, a Submit) is a fresh chance: the round's automatic fixes start again from none (its verdict notes stay).
function freshChance(c: ColumnRecord): void {
  if (c.repair === undefined) return
  const j = c.repair.round === c.round ? c.repair.judged : undefined
  if (j === undefined) delete c.repair
  else c.repair = { round: c.round, fixes: 0, causes: [], judged: j }
}
// Is this step in an automatic fix now (its newest cause is this step's)? Then one failed try is enough for the next fix.
const inFix = (c: ColumnRecord): boolean => {
  const r = repairOf(c)
  return r.fixes > 0 && r.causes.length > 0 && r.causes[r.causes.length - 1].step === c.step
}
// The column has just finished its run (done) with no result for its round: what the round reached decides it. A trusted,
// better round that was not sent has no result yet: Evani.App's own Submit sends it (commons/index.ts autoSubmitSweep).
function doneOutcome(t: Turn): void {
  const c = t.c
  const g = c.progress
  if (c.round === null || g === null) return
  const last = [...t.log].reverse().find((l) => l.type === 'step.entered' && isObj(l.data) && l.data.step === 'done')
  const d = last !== undefined && isObj(last.data) ? last.data : {}
  const words = last?.words ?? `Round ${c.n} is finished`
  if (g.sent) return submittedOutcome(t)
  if (d.already_live === true) return submittedOutcome(t, ALREADY_LIVE)
  if (isOwnBlock(c.block) && g.good === true) return settle(t, 'kept', 'own-item', OWN_KEPT_WORDS(c.n))
  if (isCodeBlock(c.block)) {
    if (g.good === true) return settle(t, 'kept', 'mechanic', `Kept (round ${c.n}): it passed its trusted code review; a mechanic stays in this project and is never sent`)
    if (g.good === false) return withheldOutcome(t, t.why ?? 'not better than the mechanic’s best', null, null)
    return failedOutcome(t, 'unfinished', words)
  }
  if (c.run !== null && c.run.rebase !== undefined) {
    if (g.packed) return settle(t, 'kept', 'rebase', clipLine(words, 'Re-packed', 400))
    if (g.good === false) return withheldOutcome(t, t.why ?? 'it scores lower than the live version', null, repairOf(c).judged?.live ?? null)
    return failedOutcome(t, 'unfinished', words)
  }
  if (d.code === SAME_RESCORE) return withheldOutcome(t, t.why ?? 'it did not score higher than the live version', null, repairOf(c).judged?.live ?? null)
  if (typeof d.reshoot === 'string') return failedOutcome(t, 'reshoot', words)
  if (d.adopt === 'failed') return failedOutcome(t, ADOPT_FAILED, words)
  if (g.good === false && g.reviewed) return withheldOutcome(t, t.why ?? 'it did not score higher than the live version', null, repairOf(c).judged?.live ?? null)
  if (g.good === true) return
  failedOutcome(t, 'unfinished', words)
}

// ---- Each kind of event. A string back: why it was ignored (the column is left exactly as it was). ----

function onGo(t: Turn, e: Obj): string | null {
  const c = t.c
  const run = e.run
  if (!isObj(run) || !isRunId(run.id) || !Number.isInteger(run.round_cap) || (run.round_cap as number) < 1 || (run.round_cap as number) > 100_000 || typeof run.started_by !== 'string' || !(STARTED_BY as readonly string[]).includes(run.started_by)) {
    return 'A Go with no readable run was ignored'
  }
  if (run.goal !== null && !(typeof run.goal === 'number' && run.goal >= 10 && run.goal <= 100)) return 'A Go whose goal is not a total out of 100 was ignored'
  if (e.settings !== undefined && settingsProblem(e.settings) !== null) return `A Go whose settings cannot be read was ignored (${settingsProblem(e.settings)})`
  const cap1 = run.round_cap as number
  const by = run.started_by
  // The owner's note for this run (tab 1.5.180): his own Go's only, and only his own text as his draft kept it.
  const note = isObj(e.owner_note) ? ownerNoteText(e.owner_note.text) : null
  if (e.owner_note !== undefined && (by !== 'owner' || note === null || note === '' || !isObj(e.owner_note) || !isTime(e.owner_note.at))) return 'A Go with a note that is not the owner’s own was ignored'
  // The orchestrator's Go with the owner's own words (tab 1.5.138, a mechanic column), which the bridge found in his own
  // messages: it counts as his Go for this one column.
  const words = ownerWordsOf(e)
  const asOwner = by === 'owner' || words !== null
  const active = isWorkStep(c.step)
  if (active && !stopped(t) && c.blocked === null) return `This column is already running: Go changes nothing, and its run still goes up to round ${(c.run as ColumnRun).round_cap}`
  if ((stopped(t) || c.blocked !== null) && !asOwner) return `This column is ${stopped(t) ? 'stopped' : 'blocked'}: only the owner’s own Go starts it again`
  if (t.gate !== null && Object.hasOwn(t.gate.stops, c.column)) return 'This column is still stopped in the gate: that stop is lifted first'
  // A round that was stopped or blocked part-way is carried on; otherwise the run starts a new one.
  const unfinished = active && c.round !== null && c.progress !== null
  if (cap1 < (unfinished ? c.n : c.n + 1)) return `Max rounds leaves no round to make: this column has made ${c.n} and the run would end at round ${cap1}`
  if (c.stop !== null) {
    c.stop = null
    t.log.push({ type: 'stop.off', words: words ? 'The orchestrator’s Go, on the owner’s own words, lifts this column’s stop' : 'The owner’s Go lifts this column’s stop', data: words ? { owner_words: words } : {} })
  }
  c.blocked = null
  c.wait = null
  freshChance(c)
  // A Go is a fresh chance for the root-cause repairs too (a repair still at work is let go: its answer is not taken).
  if (c.root !== undefined) c.root = { ...structuredClone(c.root), tries: {}, seen: null, active: null }
  c.run = { id: run.id as string, round_cap: cap1, started_by: by as ColumnRun['started_by'], goal: run.goal as number | null }
  c.tries = { fails: 0, resumes: 0, fold_waits: unfinished ? c.tries.fold_waits : 0, retry_at: null }
  if (!unfinished) {
    c.round = null
    c.progress = null
  }
  c.step = 'check_online'
  c.attempt = 1
  // A new run is a new stay: every ask of the run before is withdrawn (a helper still at work on one is refused at its
  // next hand-in, and briefed again when the column asks it).
  newStay(c)
  // Run again's draft: the column runs on the settings picked there from now on.
  const set = e.settings !== undefined ? ({ ...(e.settings as ColumnSettings) } as ColumnSettings) : null
  // A seat whose model or effort the draft changes lets its earlier helper go (27 Nov 2026, Evani.Dev column 143: the
  // author moved from Opus to Fable kept naming the idle Opus author, so the build read "starting" with the Opus id and
  // Evani.App's thread check put that finished Opus thread in Pending action as a round still open). Its next helper is a
  // fresh one on the run's model (index.ts freshSeats does the same for the starter while Evani.App runs; this record
  // keeps it across a restart). A helper at work is never let go here.
  const let_go: { role: SeatRole; agent: string }[] = []
  if (set !== null) {
    const of = (s: ColumnSettings, role: SeatRole): string => `${role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model}|${s.effort}`
    for (const role of SEAT_ROLES) {
      const seat = c.seats[role]
      if (seat.agent === '' || seat.state === 'working' || (c.settings !== undefined && of(c.settings, role) === of(set, role))) continue
      let_go.push({ role, agent: seat.agent })
      c.seats[role] = { agent: '', state: 'none' }
    }
    c.settings = set
    c.settings_by = by
  }
  const whoSaid = words ? `the orchestrator, on the owner’s own words (“${words.quote.slice(0, 120)}”)` : who(by)
  const on = c.settings ? ` on ${set !== null ? settingsModelWords(c.settings) : c.settings.model} at ${c.settings.effort}` : ''
  const noted = note !== null && note !== '' ? { text: note, at: (e.owner_note as Obj).at as string } : null
  const said = `Run started by ${whoSaid}: up to round ${cap1}${run.goal === null ? '' : `, goal ${run.goal} of 100`}${on}${set !== null ? ', as set up on its Run again draft' : ''}`
  t.log.push({ type: 'run.started', words: (noted !== null ? `${line(said, 'Run started').slice(0, 220)}, with the owner’s note for this run: “${clipLine(noted.text, '', 150)}”` : line(said, 'Run started')).slice(0, 400), data: { run: c.run.id, round_cap: cap1, started_by: by, goal: run.goal, ...(words ? { owner_words: words } : {}), ...(set !== null ? { settings: { ...set } } : {}), ...(noted !== null ? { owner_note: noted } : {}) } })
  for (const g of let_go) t.log.push({ type: 'seat.ended', words: line(`The ${g.role}’s earlier helper (${g.agent}) is not used again: this run asks for a fresh ${g.role} on ${g.role === 'reviewer' && c.settings?.reviewer_model !== undefined ? c.settings.reviewer_model : c.settings?.model} at ${c.settings?.effort}`, 'The seat’s earlier helper is not used again').slice(0, 400), data: { role: g.role, agent: g.agent, vacate: true } })
  enter(t, ENTER_WORDS.check_online(c))
  return null
}

// The owner's Submit (tab 1.5.131). The owner's words, relayed 2026-11-23: "I should be able to click Submit, and then if
// it needs re-scoring or if it needs anything, that happens, and then it submits ... as long as it meets the criteria".
// A run that carries the column's round on from the online check (or makes one when the column has none of this flow)
// and makes no other: its cap is that round. After the online check, the round is scored again when its score is not a
// trusted one for the lock found (`data.submit.rescore`, worked out by the bridge from the round's record), or judged
// again against what is live now; then it goes through the same steps as any round (the fold, the pack, the send),
// handed in only when it is trusted and better. A column already at work is left alone: a second click starts nothing.
// The tab 1.5.132 additions:
// - `owner_words` on the event: the orchestrator's Submit carries the owner's own words, which the bridge found in his own
//   messages in the project (ORCH-36). It then counts as his own Submit for this one column: it may lift the column's
//   stop and carry a blocked one on, as his click does. Without them an agent's Submit never does.
// - A round whose picture is gone from Evani.App's store (`data.submit.reshoot` from the online check) is re-shot first:
//   the same round goes back to its build, as a new try, for the column's own author to shoot view 0 again from the
//   round's own commit; the re-score and the hand-in follow as for any round. When it cannot be re-shot
//   (`data.submit.cannot`, or the author's `reshoot-failed`), the run ends there with one plain reason.
const ownerWordsOf = (e: Obj): { quote: string; at: string } | null => (isObj(e.owner_words) && typeof e.owner_words.quote === 'string' && e.owner_words.quote.trim() !== '' && isTime(e.owner_words.at) ? { quote: line(e.owner_words.quote, '').slice(0, 200), at: e.owner_words.at } : null)
// The code of an author's answer that a round's re-shoot cannot be made (round_built with `failed`).
export const RESHOOT_FAILED = 'reshoot-failed'
// The code of an author's answer that a round of the old flow cannot be kept as it was committed (tab 1.5.135).
export const ADOPT_FAILED = 'adopt-failed'
// The codes only a helper gives for its build ("it can't be made"): a hand-in like any other (handInProblem).
export const HELPER_ONLY_CODES = [RESHOOT_FAILED, ADOPT_FAILED, MERGE_CONFLICT, ALREADY_LIVE] as const
// The block of a column whose round would be asked for the same re-shoot again (2026-11-25, column 90).
export const SAME_RESHOOT = 'same-reshoot'
// The block of a Submit whose better old round was scored again already from the same work (2026-11-26, column 78).
export const SAME_RESCORE = 'same-rescore'
function onSubmit(t: Turn, e: Obj): string | null {
  const c = t.c
  const run = e.run
  if (!isObj(run) || !isRunId(run.id) || typeof run.started_by !== 'string' || !(STARTED_BY as readonly string[]).includes(run.started_by)) return 'A Submit with no readable run was ignored'
  const by = run.started_by
  const words = ownerWordsOf(e)
  const asOwner = by === 'owner' || words !== null
  const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')
  const waitsForHold = c.wait !== null && c.wait.until === HOLD_UNTIL
  if (isWorkStep(c.step) && !stopped(t) && c.blocked === null && (working || !waitsForHold)) return `Already at work on round ${Math.max(c.n, 1)}: it is sent by itself when it passes the rules, so Submit changes nothing`
  if ((stopped(t) || c.blocked !== null) && !asOwner) return `This column is ${stopped(t) ? 'stopped' : 'blocked'}: only the owner’s own Submit or Go starts it again`
  if (t.gate !== null && Object.hasOwn(t.gate.stops, c.column)) return 'This column is still stopped in the gate: that stop is lifted first'
  const carry = c.round !== null && c.progress !== null
  if (carry && (c.progress as NonNullable<ColumnRecord['progress']>).sent) return `Round ${c.n} is sent already: handed in, waiting for Evani.app approval`
  const cap1 = carry ? Math.max(c.n, 1) : c.n + 1
  if (cap1 > 100_000) return 'This column has no round number left'
  const whoSaid = words ? `the orchestrator, on the owner’s own words (“${words.quote.slice(0, 120)}”)` : who(by)
  if (c.stop !== null) {
    c.stop = null
    t.log.push({ type: 'stop.off', words: words ? 'The orchestrator’s Submit, on the owner’s own words, lifts this column’s stop' : 'The owner’s Submit lifts this column’s stop', data: words ? { owner_words: words } : {} })
  }
  c.blocked = null
  c.wait = null
  freshChance(c)
  c.run = { id: run.id as string, round_cap: cap1, started_by: by as ColumnRun['started_by'], goal: null, submit: true }
  c.tries = { fails: 0, resumes: 0, fold_waits: carry ? c.tries.fold_waits : 0, retry_at: null }
  if (!carry) {
    c.round = null
    c.progress = null
  }
  c.step = 'check_online'
  c.attempt = 1
  newStay(c)
  t.log.push({ type: 'run.started', words: line(`Submit by ${whoSaid}: ${carry ? `round ${c.n}` : 'a new round'} is checked against Evani.app, scored by a trusted reviewer if it needs it, and sent if it passes the rules`, 'Submit').slice(0, 400), data: { run: c.run.id, round_cap: cap1, started_by: by, goal: null, submit: true, ...(words ? { owner_words: words } : {}) } })
  enter(t, ENTER_WORDS.check_online(c))
  return null
}
// The owner's "Re-pack on the current engine" (29 Nov 2026; the owner's card answer "Yes, go ahead"; Bible REPO-09): one
// new round that re-packs the live version on the current engine with the same look (commonsRebase.ts), scored by a fresh
// trusted reviewer and held to no lower than live (commonsQuality.ts rebaseVerdict). It is never folded and never sent by
// the machine: the run ends packed, and only the owner's own Send hands it in. Only his own click starts it: a run that
// is anyone else's is ignored (never a helper's, a timer's, the heartbeat's or a tree run's).
function onRebase(t: Turn, e: Obj): string | null {
  const c = t.c
  const run = e.run
  if (!isObj(run) || !isRunId(run.id) || !isObj(run.rebase) || typeof run.rebase.live !== 'string' || !/^[0-9a-f]{12}$/.test(run.rebase.live) || !isRoundId(run.rebase.round) || !isTime(run.rebase.at)) return 'A re-pack with no readable run was ignored'
  if (run.started_by !== 'owner') return 'Only the owner’s own click re-packs a live version: nothing was started'
  if (isCodeBlock(c.block)) return 'A code item is never re-packed: it stays in this project'
  const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')
  if (isWorkStep(c.step) && !stopped(t) && c.blocked === null) return `Already at work on round ${Math.max(c.n, 1)}: a re-pack starts once the column is not at work`
  if (working) return 'A helper of this column is still at work: a re-pack starts once its turn is over'
  if (t.gate !== null && Object.hasOwn(t.gate.stops, c.column)) return 'This column is still stopped in the gate: that stop is lifted first'
  if (c.n + 1 > 100_000) return 'This column has no round number left'
  if (c.stop !== null) {
    c.stop = null
    t.log.push({ type: 'stop.off', words: 'The owner’s re-pack lifts this column’s stop', data: {} })
  }
  c.blocked = null
  c.wait = null
  const rb = { live: run.rebase.live as string, round: run.rebase.round as string, at: run.rebase.at as string }
  c.run = { id: run.id as string, round_cap: c.n + 1, started_by: 'owner', goal: null, rebase: rb }
  c.tries = { fails: 0, resumes: 0, fold_waits: 0, retry_at: null }
  c.round = null
  c.progress = null
  c.step = 'check_online'
  c.attempt = 1
  newStay(c)
  t.log.push({ type: 'run.started', words: line(`Re-pack by the owner: the live version ${rb.live} is re-packed on the current engine as round ${c.n + 1}, with the same look; a trusted reviewer scores it, and it is never sent by itself`, 'Re-pack').slice(0, 400), data: { run: c.run.id, round_cap: c.run.round_cap, started_by: 'owner', goal: null, rebase: { ...rb } } })
  enter(t, ENTER_WORDS.check_online(c))
  return null
}
// The verdict of a review on this column's run: the re-base bar on a re-base run, the one bar otherwise.
const judgeOn = (c: ColumnRecord, r: RoundRecord, base: QualityBase | null, list: TrustedList) => (c.run !== null && c.run.rebase !== undefined ? rebaseVerdict(r, base, list) : judge(r, base, list))
const goodOn = (c: ColumnRecord, v: ReturnType<typeof judgeOn>): boolean => (c.run !== null && c.run.rebase !== undefined ? rebaseOk(v) : handInOk(v))

// How a Submit run ends when the round's picture is gone and it cannot be shot again: one plain line.
const notReshot = (c: ColumnRecord, how: 'can’t be' | 'could not be', why: string): string => line(`Not sent (round ${c.n}): its picture is gone and it ${how} re-shot: ${line(why, 'no reason was given')}. ${SUBMIT_NEXT}`, 'Not sent').slice(0, 300)
// A Submit run's online check: what the round still needs, as the bridge worked it out from the round's record and the
// lock and live version the check found. Back: the step the round goes to as a new try of it (the re-shoot is its
// build again, the re-score its review again), 'done' when the run ended here, or null (the round's next step).
function submitChecked(t: Turn, data: Obj): { step: 'build' | 'review'; attempt: number; words: string } | 'done' | null {
  const c = t.c
  const g = c.progress as NonNullable<ColumnRecord['progress']>
  const s = isObj(data.submit) ? data.submit : null
  if (s === null) return null
  if (typeof s.cannot === 'string') {
    // The picture is gone and the round cannot be shot again (its commit is gone, or it was folded in already).
    moveTo(c, 'done')
    c.wait = null
    t.log.push({ type: 'step.entered', words: notReshot(c, 'can’t be', s.cannot), data: { step: 'done', goal_met: false, reshoot: 'cannot' } })
    return 'done'
  }
  if (typeof s.already_live === 'string') {
    // The main branch holds the round's work byte for byte, and that is the version live on Evani.app (ALREADY_LIVE):
    // nothing is folded, packed or sent.
    moveTo(c, 'done')
    c.wait = null
    t.log.push({ type: 'step.entered', words: alreadyLiveWords(c.n, s.already_live), data: { step: 'done', goal_met: false, already_live: true } })
    return 'done'
  }
  if (typeof s.same_reshoot === 'string' && s.same_reshoot.trim() !== '') {
    // 2026-11-25, column 90: the round's last re-shoot already handed in the very picture its record names, and that
    // picture still reads as gone. Asking for it again would only bring back the same bytes (a loop of helpers), so the
    // column is blocked with that one plain line, told once, and nothing is asked of its author.
    block(t, SAME_RESHOOT, line(s.same_reshoot, 'The same re-shoot is not asked for again'))
    return 'done'
  }
  if (typeof s.same_rescore === 'string' && s.same_rescore.trim() !== '') {
    // 2026-11-26, column 78: the round is not handed in, and the old round that scored higher was scored again already by
    // a round of this flow, from the same commit and picture. Scoring that same work again would only bring the same
    // score back (rounds 6 to 9 each scored 64 against 70), so the run ends here with that one plain line, and nothing is
    // asked of a helper. The column's next Go builds a new round from the best base with the reviewer's fixes.
    moveTo(c, 'done')
    c.wait = null
    t.why = line(s.why, 'it did not score higher than the live version')
    t.log.push({ type: 'step.entered', words: line(`Not sent (round ${c.n}): ${shortWhy(line(s.why, 'it did not score higher than the live version'))}. ${line(s.same_rescore, 'The same work is not scored again').slice(0, 150)}. Next: Go builds a new round with the reviewer’s fixes`, 'The same work is not scored again').slice(0, 300), data: { step: 'done', goal_met: false, code: SAME_RESCORE } })
    return 'done'
  }
  if (s.reshoot === true) {
    // The round's picture is gone from the store: it is shot again before anything is scored, and its old score (of a
    // picture nobody can see any more) no longer counts. `attempt`: one more than the round's last try of a build.
    g.built = false
    g.reviewed = false
    g.good = null
    g.goal_met = false
    const attempt = Number.isInteger(s.attempt) && (s.attempt as number) >= 2 && (s.attempt as number) <= 99 ? (s.attempt as number) : 2
    return { step: 'build', attempt, words: line(`${rounds(c)}: its picture is gone, so its author shoots it again from the round’s own commit, on the grey studio set; it is scored again after`, 'Re-shoot').slice(0, 400) }
  }
  if (!g.built) return null
  if (s.rescore === true) {
    // A score that is not a trusted one for this lock: the round is scored again, by a fresh trusted reviewer. (A round
    // never scored yet simply has its review next.) `attempt`: one more than the round's last try of a review.
    const was = g.reviewed
    if (was) {
      g.reviewed = false
      g.good = null
      g.goal_met = false
      t.log.push({ type: 'verdict', words: line(`Round ${t.c.n} is scored again by a trusted reviewer: ${line(s.why, 'its score is not a trusted one for the locked reference')}`, 'Round is scored again').slice(0, 400), data: { rescore: true } })
    }
    // A package made from the old scores, never sent (the bridge cleared it): it is made again after the re-score, so the
    // new scores never go out in a package that names the prompt and reference the old ones were given under.
    if (typeof s.repack === 'string' && s.repack.trim() !== '' && g.packed && !g.sent) g.packed = false
    const attempt = Number.isInteger(s.attempt) && (s.attempt as number) >= 2 && (s.attempt as number) <= 99 ? (s.attempt as number) : was ? 2 : null
    return attempt === null ? null : { step: 'review', attempt, words: ENTER_WORDS.review(c) }
  }
  if (typeof s.good !== 'boolean') return null
  g.reviewed = true
  g.good = s.good
  t.why = line(s.why, '')
  // The round's result when the Submit does not hand it in (4 Dec 2026), with both totals the bridge read.
  noteJudged(c, t.why, typeof s.round_total === 'number' ? s.round_total : null, typeof s.live_total === 'number' ? s.live_total : null)
  if (s.good === false) {
    if (s.trusted === false) notTrustedOutcome(t, t.why)
    else withheldOutcome(t, t.why, null, repairOf(c).judged?.live ?? null)
  }
  t.log.push({ type: 'verdict', words: line(`${s.good ? 'Trusted and better than what is live now, so it is handed in' : 'Not handed in'}: ${line(s.why, 'judged again')}`, 'The verdict is in').slice(0, 400), data: { trusted: s.trusted === true, beats_base: s.good === true || s.beats_base === true, why: line(s.why, '') } })
  // 2026-11-24, column 81: its package was refused for its form (the reference's generator was left out), not the round:
  // the bridge cleared the round's pack and send, so it is packed again and sent again; its fold stands.
  if (s.good === true && typeof s.repack === 'string' && s.repack.trim() !== '' && g.packed && !g.sent) {
    g.packed = false
    t.log.push({ type: 'verdict', words: line(`Round ${c.n} is packed again and sent again: ${line(s.repack, 'its package was refused for its form')}`, 'Packed again').slice(0, 400), data: { repack: line(s.repack, '') } })
  }
  return null
}

function onStop(t: Turn, e: Obj): string | null {
  const c = t.c
  if (c.stop !== null) return null // the first stop stands: a second one never re-stamps it
  const was = c.stop
  c.stop = { by: typeof e.by === 'string' ? e.by : '', why: typeof e.why === 'string' ? line(e.why, '') : '', at: t.at }
  if (columnProblem(c) !== null) {
    c.stop = was
    return 'A stop that does not say who set it was ignored'
  }
  t.log.push({ type: 'stop.on', words: `Stopped by ${who(c.stop.by)}${c.stop.why ? `: ${c.stop.why}` : ''}`, data: { by: c.stop.by } })
  return null
}

const PROOF_FLAG = { build: 'built', fold: 'folded', pack: 'packed', send: 'sent' } as const
const PROOF_LOG: Record<keyof typeof PROOF_FLAG, { type: EventType; words: (c: ColumnRecord) => string }> = {
  build: { type: 'step.proof', words: (c) => (isCodeBlock(c.block) ? `${rounds(c)}: built, with its commit and its automatic run` : `${rounds(c)}: built, with its picture, stats and a passed dry-run pack`) },
  fold: { type: 'folded', words: (c) => `${rounds(c)}: folded into the shared working copy` },
  pack: { type: 'packed', words: (c) => `${rounds(c)}: packed` },
  send: { type: 'sent', words: (c) => `${rounds(c)}: sent to Evani.app, waiting for Evani.app approval` }
}

function onProof(t: Turn, e: Obj): string | null {
  const c = t.c
  const id = readStepId(e.step_id)
  if (id === null) return 'A result with no step id was ignored'
  if (id.column !== c.column) return 'A result for another column was ignored'
  if (!isRoundId(e.fresh_round) || e.fresh_round === c.round) return 'A result that brought no spare round id was ignored'
  const data = isObj(e.data) ? e.data : {}
  if (id.step === 'check_online') {
    if (c.step !== 'check_online' || c.run === null || id.run !== c.run.id) return 'An online check’s answer that is not for this run was ignored'
    if (typeof data.reference_sha256 !== 'string' || !SHA_RE.test(data.reference_sha256) || !Number.isInteger(data.prompt_version) || (data.prompt_version as number) < 1) {
      return 'The online check’s answer names no locked reference picture and certified prompt, so no round can start on it'
    }
    c.last_proof = { step: 'check_online', round: null, at: t.at }
    c.wait = null
    // A re-base starts only from the very live version the owner asked to re-pack: if Evani.app has another live now (or
    // none), nothing is re-packed and the run ends with one plain line.
    const rb = c.run.rebase
    if (rb !== undefined) {
      const base = isObj(data.base) ? data.base : null
      if (base === null || base.kind !== 'live' || base.version !== rb.live) {
        t.log.push({ type: 'step.proof', step_id: e.step_id as string, words: 'Checked Evani.app: the starting version, the locked reference and the certified prompt are known', data })
        moveTo(c, 'done')
        t.log.push({ type: 'step.entered', words: line(`Not re-packed: Evani.app’s live version is ${base !== null && typeof base.version === 'string' && base.kind === 'live' ? base.version : 'none'} now, not ${rb.live}, so there is nothing of it to re-pack. Nothing is sent`, 'Not re-packed').slice(0, 300), data: { step: 'done', goal_met: false, rebase: 'live-moved' } })
        return null
      }
    }
    // The round this run carries on (stopped or blocked part-way), when there is one: its next build or review is a new try.
    const tries = carriedTriesOf(c, data)
    // An adopt conflict (24 Nov 2026): the round is built on this PC's own copy, and the live version is the bar.
    const over = isObj(data.over_live) && typeof data.over_live.version === 'string' ? data.over_live.version : null
    // 2026-11-25, column 90: a Submit's round whose build the bridge found recorded whole (`build_stands`: its commit,
    // its picture and views in the store, a passed dry-run pack) is built, though a merge again that ended left the
    // column's `built` off. It is never sent to its build again for a re-shoot of a picture that was never gone.
    const stands = data.build_stands === true && c.run.submit === true && c.round !== null && c.progress !== null && !c.progress.built
    if (stands) (c.progress as NonNullable<ColumnRecord['progress']>).built = true
    const checked = over !== null ? line(`Checked Evani.app: built on this PC’s own copy; Evani.app’s live version (${over}) is the bar to beat`, 'Checked Evani.app') : 'Checked Evani.app: the starting version, the locked reference and the certified prompt are known'
    t.log.push({ type: 'step.proof', step_id: e.step_id as string, words: stands ? line(`${checked}; round ${c.n}’s build is recorded whole, so it stands and is not built or shot again`, checked).slice(0, 400) : checked, data })
    // The owner's Submit read a review recorded with no model again from Evani.App's own record of the session that handed
    // it in (commons/index.ts checkFor; the 27 Nov 2026 safety review, F2): one line says which model, as the start's does.
    const ra = c.run.submit === true && isObj(data.reattested) ? data.reattested : null
    if (ra !== null && isRoundId(ra.round) && typeof ra.model === 'string' && ra.model !== '') {
      const n = Number.isInteger(ra.n) ? (ra.n as number) : c.n
      // The model that built it, read again from Evani.App's own records of its author's runs (2 Dec 2026, columns 174, 177, 180).
      const words = typeof ra.author === 'string' && ra.author !== '' ? `Round ${n}’s maker, read again at Submit from Evani.App’s own records of its author’s runs (${ra.author}); it is judged against what is live now` : `Round ${n}’s review, read again at Submit from Evani.App’s own record of the session that handed it in (${ra.model}); it is judged against what is live now`
      t.log.push({ type: 'verdict', words: line(words, 'A review read again').slice(0, 400), data: { reattested: true, by: 'submit', round: ra.round, model: ra.model, provider: typeof ra.provider === 'string' ? ra.provider : '', ...(typeof ra.author === 'string' && ra.author !== '' ? { author: ra.author } : {}) } })
    }
    if (c.round === null || c.progress === null) {
      startRound(c, e.fresh_round)
      // Tab 1.5.135: a Submit on a column the migration brought over keeps its best old round when its evidence allows
      // (`data.submit.adopt`, worked out by the bridge: src/main/commons/adopt.ts), or says why a new round is built
      // (`data.submit.fresh`). Either way the new round starts on its build, with the column's author.
      // 2026-11-24: a Build tree run's block keeps its best old round the same way (the bridge offers `adopt` only for a
      // Submit or the tree's own run); the reason a new round is built is a Submit's card line only.
      const s = isObj(data.submit) ? data.submit : null
      const a = s !== null && isObj(s.adopt) && Number.isInteger(s.adopt.n) ? s.adopt : null
      const fresh = c.run.submit === true && s !== null && typeof s.fresh === 'string' && s.fresh.trim() !== '' ? s.fresh : null
      if (a !== null || fresh !== null) {
        moveTo(c, 'build')
        // A missed hand-in (2026-11-24, column 77): the old round's work is in the main branch already and was never sent.
        const missed = a !== null && a.in_main === true ? `Already in this project but never sent. ${rounds(c)} keeps round ${a.n as number} of the old flow as it stands in the main branch, with no fold` : null
        enter(t, line(a !== null ? `${missed ?? `${rounds(c)} keeps round ${a.n as number} of the old flow`}: ${a.path === 'reshoot' ? 'its author re-shoots it from its saved commit' : 'its author measures its saved commit, unchanged'}, then a trusted reviewer scores it` : `${rounds(c)}: the author is building a new one (${fresh})`, ENTER_WORDS.build(c)).slice(0, 400))
        return null
      }
    } else if (c.run.submit === true) {
      // 2026-11-24: the column's round of this flow was judged by a trusted reviewer and is not handed in, and a round of
      // the old flow scored higher (the bridge's `adopt`, for the round after this one): the Submit keeps that old round
      // instead, as one more round built from its commit and scored again by a trusted reviewer, so the better of the two
      // goes on. The run's cap is that one round more.
      const s = isObj(data.submit) ? data.submit : null
      const a = s !== null && isObj(s.adopt) && Number.isInteger(s.adopt.n) && s.adopt.round_n === c.n + 1 ? s.adopt : null
      if (a !== null && c.progress !== null && c.progress.reviewed && c.n + 1 <= 100_000) {
        const was = c.n
        c.run.round_cap = c.n + 1
        startRound(c, e.fresh_round)
        moveTo(c, 'build')
        enter(t, line(`Round ${was} is not handed in, and round ${a.n as number} of the old flow scored higher: ${rounds(c)} keeps it: ${a.path === 'reshoot' ? 'its author re-shoots it from its saved commit' : 'its author measures its saved commit, unchanged'}, then a trusted reviewer scores it`, ENTER_WORDS.build(c)).slice(0, 400))
        return null
      }
      const to = submitChecked(t, data)
      if (to === 'done') return null
      if (to !== null) {
        // The re-shoot and the re-score are steps of their own: a try number the round's earlier builds or reviews never
        // had, so the step id is new.
        moveTo(c, to.step)
        c.attempt = tries !== null && tries.round === c.round ? Math.max(to.attempt, tries[to.step]) : to.attempt
        enter(t, to.words)
        return null
      }
    }
    advance(t, e.fresh_round, tries)
    return null
  }
  if (c.round === null || c.progress === null || id.round !== c.round) return 'A result for another round than the one this column is on was ignored'
  if (id.step === 'review') return 'A review is taken only with its record: this bare result was ignored'
  const g = c.progress
  const flag = PROOF_FLAG[id.step]
  if (g[flag]) return `This round already has ${STEP_WORDS[id.step]}: a second result was ignored`
  // The step this round is on, or a fold that is still owed.
  if (id.step !== pendingOf(c) && !(id.step === 'fold' && g.good === true)) return 'A result for a step this round is not on was ignored'
  // A build's proof is a helper's hand-in: taken only for the step Evani.App asked that helper for, now (handInProblem).
  if (id.step === 'build') {
    const ref = isObj(e.data) && typeof e.data.reference_sha256 === 'string' ? { reference_sha256: e.data.reference_sha256 } : undefined
    const bad = handInProblem(c, e.step_id, e.hand_in, ref)
    if (bad !== null) return notExpected(t, bad)
  }
  g[flag] = true
  c.last_proof = { step: id.step, round: c.round, at: t.at }
  // Sent: the round's result is decided here, before a next round of the run can start (4 Dec 2026).
  if (id.step === 'send') submittedOutcome(t)
  if (id.step === 'build') seatIdle(c, 'author')
  // A re-shoot's proof (tab 1.5.132) says so: the round's own commit, a new picture, the tier the engine drew.
  const reshot = id.step === 'build' && isObj(data.reshot) ? data.reshot : null
  // The build again after a conflict with Evani.App's own import (IMPORT_CONFLICT): merged with the main branch and
  // checked. An unchanged picture keeps the round's review; a changed one is scored again (`review_attempt`: a new try).
  const remerged = id.step === 'build' && reshot === null && isObj(data.remerged) ? data.remerged : null
  if (remerged !== null) {
    const changed = remerged.picture_changed === true
    const again1 = Number.isInteger(remerged.review_attempt) && (remerged.review_attempt as number) >= 2 && (remerged.review_attempt as number) <= 99 ? (remerged.review_attempt as number) : 2
    t.log.push({ type: 'step.proof', step_id: e.step_id as string, words: `${rounds(c)}: merged with the main branch and checked again; ${changed ? 'its picture changed, so it is scored again' : 'its picture is the same, so its trusted review stands'}`, data: { ...data, ...answered(t, e) } })
    if (c.step !== 'build') return null
    c.wait = null
    if (changed || !g.reviewed) {
      g.reviewed = false
      g.good = null
      g.goal_met = false
      moveTo(c, 'review')
      c.attempt = again1
      enter(t, ENTER_WORDS.review(c))
      return null
    }
    advance(t, e.fresh_round)
    return null
  }
  // The same picture byte for byte, while the round's trusted review of it still counts (`review_kept`): it goes on.
  const kept = reshot !== null && reshot.review_kept === true && g.reviewed
  const words = reshot ? line(`${rounds(c)}: re-shot from its own commit${typeof reshot.tier === 'string' ? ` at the ${reshot.tier} tier` : ''}, with a passed dry-run pack; ${kept ? 'the same picture byte for byte, so its trusted review stands' : 'it is scored again next'}`, 'Re-shot').slice(0, 400) : id.step === 'fold' && data.in_main === true ? `${rounds(c)}: already in the main branch, so nothing is folded again` : PROOF_LOG[id.step].words(c)
  t.log.push({ type: PROOF_LOG[id.step].type, step_id: e.step_id as string, words, data: { ...data, ...answered(t, e) } })
  // The re-score of a re-shot picture is a new try of the round's review (`review_attempt`: one more than its last), so
  // its step id is one the round's earlier reviews never had.
  const again = reshot !== null && Number.isInteger(reshot.review_attempt) && (reshot.review_attempt as number) >= 2 && (reshot.review_attempt as number) <= 99 ? (reshot.review_attempt as number) : null
  if (c.step === id.step && again !== null && pendingOf(c) === 'review') {
    c.wait = null
    moveTo(c, 'review')
    c.attempt = again
    enter(t, ENTER_WORDS.review(c))
    return null
  }
  if (c.step === id.step) {
    c.wait = null
    advance(t, e.fresh_round)
  }
  return null
}

function onReview(t: Turn, e: Obj): string | null {
  const c = t.c
  const id = readStepId(e.step_id)
  if (id === null) return 'A review with no step id was ignored'
  if (id.column !== c.column) return 'A review for another column was ignored'
  if (id.step !== 'review' || c.round === null || c.progress === null || id.round !== c.round) return 'A review for another round than the one this column is on was ignored'
  if (!isRoundId(e.fresh_round) || e.fresh_round === c.round) return 'A review that brought no spare round id was ignored'
  const g = c.progress
  if (g.reviewed) return 'This round already has its review: a second one was ignored'
  if (!g.built) return 'A review of a round that is not built yet was ignored'
  const r = e.round as RoundRecord
  if (roundProblem(r) !== null || r.round !== c.round || r.block !== c.block || r.column !== c.column || r.review === null) return 'A review whose record does not fit this round was ignored'
  // A review is always a helper's hand-in: taken only for the step Evani.App asked that helper for, now (handInProblem).
  // This also keeps a review from landing in a run it was not asked in (a Go between its check and this line), and from
  // being recorded against another locked reference or certified prompt than its brief was made from.
  const against = isObj(r.review.against) ? r.review.against : null
  const bad = handInProblem(c, e.step_id, e.hand_in, against === null ? undefined : { reference_sha256: against.reference_sha256, prompt_version: against.prompt_version })
  if (bad !== null) return notExpected(t, bad)
  // The one bar: trusted, and better than what the round started from. A re-base run's: trusted, and no lower than live.
  const base = (isObj(e.base) ? e.base : null) as QualityBase | null
  const rebasing = c.run !== null && c.run.rebase !== undefined
  if (rebasing && r.kind !== 'rebase') return 'A review whose record is not a re-pack’s was ignored on a re-pack run'
  if (!rebasing && r.kind !== undefined) return 'A re-pack’s review was ignored on a run that is not a re-pack'
  const v = judgeOn(c, r, base, e.list as TrustedList)
  t.why = v.why
  const goal = c.run === null ? null : c.run.goal
  g.reviewed = true
  g.good = goodOn(c, v)
  // The goal only ends the column's rounds: it is met by this round once it is handed in, or by what is there already.
  g.goal_met = g.good ? goalReached(r.review, goal) : goalReached(base === null ? null : base.score, goal)
  c.last_proof = { step: 'review', round: c.round, at: t.at }
  seatIdle(c, 'reviewer')
  const total = shownTotal(r.review)
  const code = isCodeBlock(c.block)
  t.log.push({ type: 'review.recorded', step_id: e.step_id as string, words: code ? `${rounds(c)}: its code reviewed${typeof r.review.stars === 'number' ? `, ${starsText100(r.review.stars)}` : ''}` : `${rounds(c)}: reviewed${total === null ? '' : `, ${text100(total)}`}`, data: { total, reviewer: r.review.reviewer.model, ...answered(t, e) } })
  const verdictWords = code ? (g.good ? 'Trusted and better than the mechanic’s best so far, so it is kept (a mechanic stays in this project)' : v.trusted ? 'Not kept' : 'Not trusted, so not kept') : rebasing ? (g.good ? 'Trusted and no lower than the live version, so it is packed; only the owner’s own Send hands it in' : v.trusted ? 'Not re-packed' : 'Not trusted, so not re-packed') : g.good ? 'Trusted and better, so it is handed in' : v.trusted ? 'Not handed in' : 'Not trusted, so not handed in'
  t.log.push({ type: 'verdict', step_id: e.step_id as string, words: line(`${verdictWords}: ${v.why}`, 'The verdict is in').slice(0, 400), data: { ...v } })
  // The round's result when it is not handed in (4 Dec 2026): a trusted round that lost is withheld with both scores and
  // what lost; a review that is not a trusted one is a technical check: it is fixed first (a fresh trusted reviewer scores
  // it again), and only then, with the fixes used, the round failed. A round that is handed in gets its result at its send.
  const live = base === null || !isObj(base) ? null : total1(shownTotal(base.score))
  noteJudged(c, v.why, total, live)
  // (A review that is not a trusted one is scored again by a fresh trusted reviewer through the Submit, the owner's or
  // Evani.App's own: 5.20; the round's line says so.)
  if (c.step === 'review' && !g.good) {
    if (v.trusted) withheldOutcome(t, v.why, r.review, live)
    else notTrustedOutcome(t, v.why)
  }
  if (c.step === 'review') {
    c.wait = null
    advance(t, e.fresh_round)
  }
  return null
}

// A review recorded with no model for its reviewer, read again from Evani.App's own record of that reviewer's session (27
// Nov 2026, Evani.Dev column 143; commons/index.ts reattest; the runner takes it only for the very review on record, its
// reviewer filled in). Only on a column whose run has ended, not stopped or blocked, and only for a round not handed in.
// It only settles who reviewed it (the 27 Nov 2026 safety review, F3): the round is judged by the one bar against what it
// was judged against before, for its verdict line, and nothing is folded, packed or sent from here, since those numbers
// are the run's start's, not what is live now. A round now trusted and better is handed in by the usual send rules: the
// Submit run (Evani.App starts it by itself, once per round: commons/index.ts autoSubmitSweep, REPO-09; or the owner's
// click), which checks Evani.app again first and judges it against what is live then.
// A column at the review of that very round, waiting for it to be scored again (a re-score, or a Go or Retry that came back
// to the review), takes it too (27 Nov 2026, column 143): the re-score was asked for only because the reviewer's model was
// missing, so it is not needed and is cancelled (its own line), and nobody is woken for it. The round is judged by the one
// bar as a review would be, against the base this run checked on Evani.app, and the column goes on from it as from that
// review (the hand-in, the next round, or done). Only a review the runner read again from the very session that handed it
// in, under the trust re-check's own rule (commons/index.ts reattest), ever comes here; anything less keeps the re-score.
function onAttested(t: Turn, e: Obj): string | null {
  const c = t.c
  const r = e.round as RoundRecord
  const pending = c.step === 'review' && c.run !== null && isObj(r) && r.round === c.round && c.progress !== null && c.progress.built && !c.progress.reviewed
  if ((c.step !== 'done' && !pending) || c.run === null) return 'A review read again is taken only on a column whose run has ended, or at the review of that round: nothing was changed'
  if (stopped(t) || c.blocked !== null) return 'This column is stopped or blocked: a review read again changes nothing'
  if (!isRoundId(e.fresh_round)) return 'A review read again that brought no spare round id was ignored'
  if (!isObj(r) || roundProblem(r) !== null || r.block !== c.block || r.column !== c.column || r.review === null || r.fold !== null || r.pack !== null || r.send !== null) return 'A review read again whose record does not fit this column was ignored'
  if (r.review.reviewer.attested !== true) return 'A review read again with no attested reviewer was ignored'
  if (pending) return rescoreCancelled(t, e, r)
  const g = c.progress
  if (r.round === c.round && (g === null || !g.reviewed || g.good === true || g.folded || g.packed || g.sent)) return 'That round is not waiting for its verdict again: nothing was changed'
  const base = (isObj(e.base) ? e.base : null) as QualityBase | null
  const v = judge(r, base, e.list as TrustedList)
  const how = !v.trusted ? 'not trusted, so not handed in' : handInOk(v) ? 'trusted; not handed in from here: Evani.App checks what is live on Evani.app first and sends it by itself if it still passes' : 'trusted, not handed in'
  t.log.push({ type: 'verdict', words: line(`${readAgainWords(r, e)}: ${how}: ${v.why}`, 'The verdict is in').slice(0, 400), data: { ...v, reattested: true, round: r.round } })
  return null
}
// What was read again: the review's reviewer, or (2 Dec 2026, columns 174, 177, 180) the model that built the round.
function readAgainWords(r: RoundRecord, e: Obj): string {
  if (typeof e.author === 'string' && e.author !== '' && r.build !== null && r.build.author.attested) return `Round ${r.n}’s maker, read again from Evani.App’s own records of its author’s runs (${r.build.author.model})`
  return `Round ${r.n}’s review, read again from Evani.App’s own record of its reviewer’s session (${(r.review as NonNullable<RoundRecord['review']>).reviewer.model})`
}
// The review step of the column's round, settled from its review on record (onAttested's `pending`): as onReview, with the
// review read again in place of a new one.
function rescoreCancelled(t: Turn, e: Obj, r: RoundRecord): null {
  const c = t.c
  const g = c.progress as NonNullable<ColumnRecord['progress']>
  const review = r.review as NonNullable<RoundRecord['review']>
  const base = (isObj(e.base) ? e.base : null) as QualityBase | null
  const v = judgeOn(c, r, base, e.list as TrustedList)
  t.why = v.why
  g.reviewed = true
  g.good = goodOn(c, v)
  g.goal_met = g.good ? goalReached(review, (c.run as ColumnRun).goal) : goalReached(base === null ? null : base.score, (c.run as ColumnRun).goal)
  const live = base === null || !isObj(base) ? null : total1(shownTotal(base.score))
  noteJudged(c, v.why, shownTotal(review), live)
  if (!g.good) {
    if (v.trusted) withheldOutcome(t, v.why, review, live)
    else notTrustedOutcome(t, v.why)
  }
  c.last_proof = { step: 'review', round: c.round, at: t.at }
  c.wait = null
  c.tries.retry_at = null
  const seat = c.seats.reviewer
  if (seat.state === 'starting' || seat.state === 'working') seat.state = seat.agent === '' ? 'none' : 'idle'
  t.log.push({ type: 'verdict', words: line(`Round ${r.n}’s re-score is not needed and is cancelled: its review on record was read again from Evani.App’s own record of its reviewer’s session (${review.reviewer.model}), so no reviewer is woken for it`, 'The re-score is not needed').slice(0, 400), data: { rescore_cancelled: true, round: r.round, reviewer: review.reviewer.model, run: (c.run as ColumnRun).id } })
  const how = handInOk(v) ? 'trusted and better, so it is handed in' : v.trusted ? 'trusted, not handed in' : 'not trusted, so not handed in'
  t.log.push({ type: 'verdict', words: line(`${readAgainWords(r, e)}: ${how}: ${v.why}`, 'The verdict is in').slice(0, 400), data: { ...v, reattested: true, round: r.round } })
  advance(t, e.fresh_round as string)
  return null
}

function onWait(t: Turn, e: Obj): string | null {
  const c = t.c
  const id = readStepId(e.step_id)
  if (id === null || !isCurrent(c, id)) return 'A wait for a step this column is not on was ignored'
  if (typeof e.reason !== 'string' || !(WAIT_REASONS as readonly string[]).includes(e.reason) || !isTime(e.until)) return 'A wait with no reason or time the machine knows was ignored'
  // A column blocked only because its starts were refused for credit, before such a refusal was a wait (3 Dec 2026, Evani.Dev
  // columns 216-230: "The build failed 5 times: … Codex session allowance is used up. Today's credit limit is reached"): a
  // wait for credit takes it back (the bridge's one look when the desk opens), its tries counted afresh. Nothing else does.
  // (Since the fix cycle, 4 Dec 2026, the tries a block's fixes followed are its first cause: credit refusals there count too.)
  const creditCause = c.repair !== undefined && c.repair.round === c.round && c.repair.causes.length > 0 && isCreditRefusal(c.repair.causes[0].words)
  if (c.blocked !== null && e.unblock === true && e.reason === 'credit' && c.blocked.code === 'tries' && (isCreditRefusal(c.blocked.words) || creditCause) && !stopped(t)) {
    c.blocked = null
    c.tries.fails = 0
    c.tries.resumes = 0
    freshChance(c)
  }
  if (c.blocked !== null) return 'This column is blocked: a wait changes nothing'
  const words = line(e.words, 'Waiting')
  c.wait = { reason: e.reason as WaitReason, until: e.until, words }
  c.tries.retry_at = null
  // A build or a review whose start was answered "not now" has nobody at work on it: the start is a record, not a
  // helper (the fault F-14's family). The seat is not "starting" while it waits, so a column that is stopped
  // meanwhile can be removed. Entering the step again asks for the start again.
  if (c.step === 'build' || c.step === 'review') {
    const seat = c.seats[c.step === 'build' ? 'author' : 'reviewer']
    if (seat.state === 'starting') seat.state = seat.agent === '' ? 'none' : 'idle'
  }
  t.log.push({ type: 'step.wait', step_id: e.step_id as string, words, data: { step: c.step, reason: e.reason, until: e.until } })
  if (c.step === 'fold') {
    c.tries.fold_waits = Math.min(MAX_FOLD_WAITS, c.tries.fold_waits + 1)
    const next1 = pendingOf(c)
    if (next1 !== null && next1 !== 'fold') {
      // The fold stays queued; the pack and the send depend only on the round's record and go ahead.
      moveTo(c, next1)
      enter(t, ENTER_WORDS[next1](c))
    }
  }
  return null
}

// Refusals for good that no automatic fix can put right, because they wait on the owner: a block the round is built from
// that he turned down (blocks-mismatch: the column waits for his decision, and its author is not briefed again on the same
// base), Evani.App's own record of the helper's web visits that it can't read (his Go), a certified prompt outside the
// package rule, the same re-shoot again. They block at once with their reason, as before the fix cycle; the round's result
// is failed with that reason until his Retry or Go.
// NO_BRIEF (7 Dec 2026, Evani.Dev column 150): Evani.App could not make the step's brief. No helper got anything, so it is
// not a failed build and no try or fix is counted; the same step and the same records would make the same brief, so it
// blocks at once with its reason, and the owner's Retry (after the update that fixes it) asks for the step again.
export const NO_BRIEF = 'no-brief'
export const OWNER_WAITS = ['blocks-mismatch', 'no-research-record', 'prompt-rule', 'same-reshoot', NO_BRIEF] as const
// The refusals the round's own author can clear (the engine says `next: 'author'`), and what each means for the round.
// 'no-free-fly' and 'build-failed' (7 Dec 2026, docs/commons-scene-fly.md): a scene whose package does not open in the engine's
// free-fly camera, or whose fly-around page does not build, goes back to its author like the engine's own pack gate.
export const AUTHOR_CLEARS = [MERGE_CONFLICT, 'check-failed', 'no-closeup', 'no-free-fly', 'build-failed'] as const
const AUTHOR_WHAT: Record<string, string> = {
  [MERGE_CONFLICT]: 'does not merge into the main branch',
  'check-failed': 'does not pass the project’s check with the main branch merged in',
  'no-closeup': 'has no close-up evidence that holds up against the locked reference',
  'no-free-fly': 'does not load into the free-fly camera (every scene must, with no character)',
  'build-failed': 'does not build its fly-around page'
}
const filesOf = (e: Obj, n: number, max: number): string[] => (Array.isArray(e.files) ? e.files.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, n).map((x) => x.trim().slice(0, max)) : [])
// The refusal's words with the files that clash and, when only the shared registration files do, the one-time merge.
function authorWords(words: string, e: Obj): string {
  const files = filesOf(e, 8, 120)
  const once = e.one_time_merge === true ? '. Only the shared registration files clash: do the one-time registration merge of docs/ASSET_STUDIO_GUIDE.md (“Merging <main> into a round made before 2026-12-04”) and nothing else: no new look, no new research, the same reference' : ''
  return clipLine(`${words}${files.length && !files.every((x) => words.includes(x)) ? ` (files: ${files.join(', ')})` : ''}${once}`, words, 380)
}
function authorData(e: Obj): Obj {
  const files = filesOf(e, 30, 300)
  return { ...(e.next === 'author' ? { next: 'author' } : {}), ...(files.length ? { files } : {}), ...(e.one_time_merge === true ? { one_time_merge: true } : {}) }
}
function onFailed(t: Turn, e: Obj): string | null {
  const c = t.c
  const id = readStepId(e.step_id)
  if (id === null || !isCurrent(c, id)) return 'A failure for a step this column is not on was ignored'
  if (c.blocked !== null) return 'This column is already blocked: nothing more is counted'
  // A helper's own answer that its step can't be made (a re-shoot, an old round kept, a merge again, already live), and a
  // hand-in refused after its call was answered "recorded": hand-ins like any other (handInProblem). Only Evani.App's own
  // failures (a start, a turn that ended, a stuck start, a refused command) come without one.
  const said = typeof e.code === 'string' ? e.code : ''
  const helperOnly = id.step === 'build' && (HELPER_ONLY_CODES as readonly string[]).includes(said)
  if (e.hand_in !== undefined || helperOnly) {
    const bad = handInProblem(c, e.step_id, e.hand_in)
    if (bad !== null) return notExpected(t, bad)
  }
  const step = c.step as WorkStep
  const words = clipLine(e.words, 'no reason was given', 380)
  let code = typeof e.code === 'string' && CODE_RE.test(e.code) ? e.code : 'failed'
  // In an automatic fix (4 Dec 2026), a helper's turn that ended without the proof is the fix failing only when that turn
  // had the fix's brief (an open ask of its seat for this very try). The turn the refused hand-in was made in was still
  // under way when the fix asked (the starter's "still at work"), so it never got the fix's brief, and its end is not the
  // fix failing: the step is asked again as a new try (so its brief is delivered), at most MAX_RESUMES times a fix.
  if (e.final !== true && e.hand_in === undefined && (code === 'no-proof' || code === NO_RESEARCH_TRY) && (step === 'build' || step === 'review') && inFix(c)) {
    const role: SeatRole = step === 'build' ? 'author' : 'reviewer'
    const briefed = (c.asks?.[role] ?? []).some((a) => a.step_id === currentId(c))
    if (!briefed && c.tries.resumes < MAX_RESUMES) {
      seatIdle(c, role)
      c.tries.resumes += 1
      c.tries.retry_at = null
      c.wait = null
      bump(c)
      enter(t, line(`Automatic fix ${repairOf(c).fixes} of ${MAX_FIXES}: the ${role}’s earlier turn ended before it got this fix’s brief, so ${STEP_WORDS[step]} is asked again`, 'Asked again').slice(0, 400), { fix: repairOf(c).fixes })
      return null
    }
  }
  // A fold whose conflict Evani.App's own import caused (IMPORT_CONFLICT): not a round and not a try. The round keeps
  // its number, its trusted review and its verdict; it goes back to its build as a new try (`attempt`, the bridge's: one
  // more than the round's last build), for its author to merge the main branch in, check it again, and re-shoot only if
  // the picture changes. The proof of that build says whether it did (`remerged.picture_changed`): an unchanged picture
  // keeps the review and goes straight on to the fold; a changed one is scored again first. With no readable try number
  // it is taken as a plain merge conflict.
  if (step === 'fold' && code === IMPORT_CONFLICT) {
    const g = c.progress
    const attempt = e.attempt
    if (g !== null && g.good === true && Number.isInteger(attempt) && (attempt as number) >= 2 && (attempt as number) <= 99) {
      c.wait = null
      g.built = false
      // The clash's files as the fold named them, for the merge-again brief (4 Dec 2026).
      const files = Array.isArray(e.files) ? (e.files as unknown[]).filter((f): f is string => typeof f === 'string' && f.trim() !== '').slice(0, 30).map((f) => f.trim().slice(0, 300)) : []
      const clash = { ...(files.length > 0 ? { files } : {}), ...(e.one_time_merge === true ? { one_time_merge: true } : {}) }
      t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: line(`${rounds(c)} did not merge into the main branch because Evani.App’s own import changed it while the round was being built; this is not a new round: ${words}`, 'It did not merge').slice(0, 400), data: { ...answered(t, e), step, code, final: false, merge_again: true, ...clash } })
      moveTo(c, 'build')
      c.attempt = attempt as number
      enter(t, `${rounds(c)}: its author merges the main branch in, checks it again and re-shoots it only if the picture changes (the same round, not a new one)`, { remerge: true })
      return null
    }
    code = MERGE_CONFLICT
  }
  // The same round merged again (IMPORT_CONFLICT) changes no file from the main branch, and the main branch's version of
  // the block is the one live on Evani.app (Evani.App's own check, ALREADY_LIVE): nothing to fold or send, not a conflict.
  if (step === 'build' && code === ALREADY_LIVE && c.run !== null) {
    seatIdle(c, 'author')
    c.wait = null
    t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `${rounds(c)} is not folded or sent: ${words}`.slice(0, 400), data: { ...answered(t, e), step, code, final: true } })
    moveTo(c, 'done')
    t.log.push({ type: 'step.entered', words: alreadyLiveWords(c.n, words), data: { step: 'done', goal_met: false, already_live: true } })
    return null
  }
  // A fold that found a merge conflict is not a try and does not block the column. The round stays as it is (the
  // author's own version: scored, never folded or sent) and the work goes back to the author as a new round, built on
  // the main branch as it is now, with the conflict as its fix list. A run that has no round left ends there.
  // The same for the author of a merge again (IMPORT_CONFLICT) who says it cannot be merged without changing the round.
  // 4 Dec 2026 (Evani.Dev columns 165, 198 and 219: first versions, trusted, "Done: round 1 of 1 was the last of this run,
  // and it could not be folded", never sent): a fold that does not merge is an automatic fix at ANY round, the last of a run
  // included. When the bridge names the try its build takes again (`attempt`), the same round goes back to its own author to
  // merge the main branch in and resolve the clash (its trusted review stands if its picture does not change); otherwise
  // (the author of a merge again says it can't be merged without changing the round) the author builds it again as a new
  // round on the main branch as it is now, one more round for the run when it has none left. After MAX_FIXES of them the
  // round has failed, with its cause.
  // S1 (the engine's answer, Evani.Dev c3b341226, 4 Dec 2026): a fold's or a pack's refusal the round's own author can clear
  // says `next: 'author'` (a merge conflict; the project's check not clean with the main branch merged in; close-up evidence
  // missing), with the files that clash and whether only the shared registration files do (`one_time_merge`). It goes back
  // to that author the same way: an automatic fix of the same round (its merge-again brief names what to put right), at any
  // round, a run's last included.
  const toAuthor = (step === 'fold' || step === 'pack') && e.next === 'author' && (AUTHOR_CLEARS as readonly string[]).includes(code)
  if (((step === 'fold' || step === 'build') && code === MERGE_CONFLICT) || toAuthor) {
    if (step === 'build') seatIdle(c, 'author')
    const run = c.run as ColumnRun
    const g = c.progress
    const r = repairOf(c)
    const attempt = e.attempt
    const what = AUTHOR_WHAT[code] ?? AUTHOR_WHAT[MERGE_CONFLICT]
    const clash = authorWords(words, e)
    const remerge = (step === 'fold' || step === 'pack') && g !== null && g.good === true && Number.isInteger(attempt) && (attempt as number) >= 2 && (attempt as number) <= 99
    if (r.fixes < MAX_FIXES && !remerge && (!isRoundId(e.fresh_round) || e.fresh_round === c.round)) return 'A merge conflict that brought no spare round id was ignored'
    c.wait = null
    const causes = [...r.causes, { step, code, words: clipLine(clash, 'it does not merge', 300), at: t.at }].slice(-(MAX_FIXES + 1))
    if (r.fixes >= MAX_FIXES) {
      t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `${rounds(c)} ${what}, so it is not handed in: ${clash}`.slice(0, 400), data: { ...answered(t, e), step, code, final: true, back_to_author: false } })
      c.repair = { ...r, round: c.round, causes }
      block(t, code, `${rounds(c)} still ${what} after ${MAX_FIXES} automatic fixes: ${clash}`)
      return null
    }
    const k = r.fixes + 1
    if (remerge) {
      c.repair = { ...r, round: c.round, fixes: k, causes }
      ;(g as NonNullable<ColumnRecord['progress']>).built = false
      t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: line(`${rounds(c)} ${what} yet: ${clash}`, 'It did not merge').slice(0, 400), data: { ...answered(t, e), step, code, final: false, merge_again: true, fix: k, ...authorData(e) } })
      moveTo(c, 'build')
      c.attempt = attempt as number
      enter(t, code === MERGE_CONFLICT ? `Automatic fix ${k} of ${MAX_FIXES}: ${rounds(c)} goes back to its author, who merges the main branch in, resolves the clash and checks it again (the same round, not a new one)` : `Automatic fix ${k} of ${MAX_FIXES}: ${rounds(c)} goes back to its author, who merges the main branch in, puts right what was refused (${code}) and checks it again (the same round, not a new one)`, { remerge: true, fix: k })
      return null
    }
    t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `${rounds(c)} ${what}, so it is not handed in: ${clash}`.slice(0, 400), data: { ...answered(t, e), step, code, final: true, back_to_author: true, ...authorData(e) } })
    if (c.n >= run.round_cap) run.round_cap = Math.min(100_000, c.n + 1)
    // This round's own result: it could not be handed in as it is, and its work is built again as the next round.
    c.repair = { ...r, round: c.round, causes }
    settle(t, 'failed', code, `Failed (round ${c.n}): it ${what} as it is, so its author builds it again as round ${c.n + 1}: ${clipLine(clash, 'it does not merge', 240)}`, { fixes: r.fixes, whys: fiveWhys(c, step, code, clash, repairOf(c)) })
    startRound(c, e.fresh_round as string)
    // The new round carries the count of fixes on: it is this same piece of work, built again.
    c.repair = { round: c.round, fixes: k, causes }
    moveTo(c, 'build')
    enter(t, `Automatic fix ${k} of ${MAX_FIXES}: ${rounds(c)}: the author builds it again on the main branch as it is now`, { fix: k })
    return null
  }
  c.wait = null
  // A build or a review that failed has no helper at work on it: its turn ended without the proof, or it never
  // started. The record says so too, or a stopped column whose helper went home could never be removed (found while
  // wiring the bridge, step A-12). A seat that ended stays ended.
  if (step === 'build' || step === 'review') {
    const seat = c.seats[step === 'build' ? 'author' : 'reviewer']
    if (seat.state === 'starting' || seat.state === 'working') seat.state = seat.agent === '' ? 'none' : 'idle'
  }
  // A Submit's re-shoot that its author says cannot be made (round_built with `failed`): the run ends with that one
  // reason. Nothing is scored or sent, and the column is not blocked: another Submit asks for the re-shoot again.
  if (step === 'build' && code === RESHOOT_FAILED && c.run !== null && c.run.submit === true) {
    t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `The re-shoot of round ${c.n} could not be made: ${words}`.slice(0, 400), data: { ...answered(t, e), step, code, final: true } })
    moveTo(c, 'done')
    t.log.push({ type: 'step.entered', words: notReshot(c, 'could not be', words), data: { step: 'done', goal_met: false, reshoot: 'failed' } })
    return null
  }
  // The same for a round of the old flow the Submit meant to keep (tab 1.5.135): its author says it cannot be kept as it
  // was committed. The run ends with that one reason; another Submit asks again (or, once its commit is gone, builds anew).
  // A Build tree run's kept round (2026-11-24) ends its run the same way: the tree goes on with its next block.
  if (step === 'build' && code === ADOPT_FAILED && c.run !== null) {
    t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `Round ${c.n} could not keep the old flow’s round: ${words}`.slice(0, 400), data: { ...answered(t, e), step, code, final: true } })
    moveTo(c, 'done')
    t.log.push({ type: 'step.entered', words: line(`Not sent (round ${c.n}): the old flow’s round could not be kept: ${line(words, 'no reason was given')}. ${SUBMIT_NEXT}`, 'Not sent').slice(0, 300), data: { step: 'done', goal_met: false, adopt: 'failed' } })
    return null
  }
  if (e.final === true) {
    const failed: LogLine = { type: 'step.failed', step_id: e.step_id as string, words: `${cap(STEP_WORDS[step])} was refused for good: ${words}`, data: { ...answered(t, e), step, code, final: true } }
    // A build's or a review's hand-in refused for good (its checks, or the same refusal twice: commons/index.ts
    // sameRefusedAgain and handinRefused) goes back to its helper as an automatic fix, with the refusal as what to put right
    // (4 Dec 2026: "if refused later, the author gets it back as its next task"). The online check's, a fold's, a pack's and
    // a send's refusals for good are checks no retry changes (a reference without credentials, a package Evani.app would
    // refuse): the round has failed at once, with that reason.
    fixOrFail(t, code, words, failed, code, words, (step === 'build' || step === 'review') && !(OWNER_WAITS as readonly string[]).includes(code))
    return null
  }
  // A failure that would come back the same way (7 Dec 2026, commonsRootRepair.ts: the brief too long, the engine's
  // blocks-mismatch, or the very same failure as the try before) is not tried again unchanged ("Go just try again. You'll
  // get the same response."): the column blocks with it, and block() asks for a root-cause repair. A passing glitch is
  // tried again as before.
  if (code !== NO_RESEARCH_TRY && !isCreditRefusal(words)) {
    const kind = classifyFailure({ step, code, words, round: c.round, prev: rootOf(c).seen })
    if (kind.kind === 'deterministic') {
      const r = repairOf(c)
      c.repair = { ...r, round: c.round, causes: [...r.causes, { step, code, words: clipLine(words, 'no reason was given', 300), at: t.at }].slice(-(MAX_FIXES + 1)) }
      t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: line(`${cap(STEP_WORDS[step])} failed${kind.repeat ? ' the same way again' : ''}: ${words}; it would fail the same way again, so it is not tried again as it is`, 'It failed').slice(0, 400), data: { ...answered(t, e), step, code, deterministic: kind.cls } })
      block(t, code, `${cap(STEP_WORDS[step])} failed${kind.repeat ? ' the same way twice' : ''}: ${words}`, kind)
      return null
    }
    noteSeen(t, step, code, words)
  }
  // A turn that ended after its research was refused (TOOL-41) is a try again, never one of the five (3 Dec 2026, Evani.Dev
  // columns 214 to 218: Codex seats were blocked "failed 5 times" with their saved rounds). The same refusal twice still holds
  // the column with its reason (commons/index.ts sameRefusedAgain); nothing else about the try changes.
  const free = code === NO_RESEARCH_TRY
  if (!free) c.tries.fails += 1
  const k = free ? Math.max(1, c.tries.fails) : c.tries.fails
  // The step has used its five tries, or one try of an automatic fix failed: the next fix, or the round has failed.
  const fixing = inFix(c)
  if (!free && (k >= MAX_TRIES || fixing)) {
    const failed: LogLine = { type: 'step.failed', step_id: e.step_id as string, words: fixing ? `${cap(STEP_WORDS[step])} failed (automatic fix ${repairOf(c).fixes} of ${MAX_FIXES}): ${words}` : `${cap(STEP_WORDS[step])} failed (try ${k} of ${MAX_TRIES}): ${words}`, data: { ...answered(t, e), step, code, try: k } }
    fixOrFail(t, code, words, failed, 'tries', `${cap(STEP_WORDS[step])} failed ${MAX_TRIES} times: ${words}`)
    return null
  }
  const after = RETRY_AFTER_MS[k - 1]
  t.log.push({ type: 'step.failed', step_id: e.step_id as string, words: `${cap(STEP_WORDS[step])} failed (${free ? 'research refused, not counted' : `try ${k} of ${MAX_TRIES}`}): ${words}; trying again in ${span(after)}`, data: { ...answered(t, e), step, code, try: k } })
  const why = closed(t)
  if (why === null) {
    c.tries.retry_at = plus(t.at, after)
    t.effects.push({ do: 'repair.schedule', step_id: currentId(c), column: c.column, due: c.tries.retry_at, after_ms: after })
  } else if (why === 'hold') c.wait = { reason: 'held', until: HOLD_UNTIL, words: HOLD_WORDS }
  return null
}

function onRetry(t: Turn, e: Obj): string | null {
  const c = t.c
  if (e.by === 'owner') {
    if (stopped(t)) return 'This column is stopped: the owner’s Go on it comes first'
    if (!isWorkStep(c.step)) return c.blocked === null ? 'Retry found no step to try again: this column is not running' : 'Retry found no step to try again'
    if (c.blocked === null) {
      // Not blocked, but not moving either (27 Nov 2026, Evani.Dev column 143: the author's seat sat at "starting" with
      // nobody at work, and Retry answered "nothing is blocked"): a seat still starting, a try due later, or a wait
      // (not Hold all's) is tried now, as a new try with its own step id. A helper at work on the step is left alone.
      const role: SeatRole | null = c.step === 'build' ? 'author' : c.step === 'review' ? 'reviewer' : null
      const seat = role === null ? null : c.seats[role]
      if (seat !== null && seat.state === 'working') return `The ${role}’s helper is at work on this step: there is nothing to try again`
      if (c.wait !== null && c.wait.until === HOLD_UNTIL) return 'Hold all is on: this step carries on once it is lifted'
      // 3 Dec 2026 (Evani.Dev columns 214-230): a seat with nobody at work on the step (idle, ended or never started: its
      // start was lost, or its turn ended with nothing written) is stuck too, never "under way".
      const stuck = seat !== null && seat.state !== 'working'
      if (!stuck && c.wait === null && c.tries.retry_at === null) return `Nothing is blocked or waiting here: ${STEP_WORDS[c.step]} is under way`
      c.wait = null
      c.tries.retry_at = null
      bump(c)
      enter(t, `The owner’s Retry: ${STEP_WORDS[c.step]} again${stuck ? (seat?.state === 'starting' ? `, as the ${role} never started` : `, as no ${role} was at work on it`) : ''}`)
      return null
    }
    // Resolve on a failure that would come back the same way (7 Dec 2026): a repair helper finds and fixes the cause
    // first, then the step runs again by itself. His click is a fresh chance: the class's repairs count again from none.
    // A passing glitch (his confirmed default) is the plain retry below.
    if (c.root?.active) return 'A repair helper is at work on this column: the step runs again by itself once it is done'
    const kind = blockKind(c)
    if (kind.kind === 'deterministic' && kind.where === 'engine') {
      const r = rootOf(c)
      delete r.tries[kind.cls]
      c.root = r
      t.log.push({ type: 'repair.asked', words: 'The owner’s Resolve: a repair helper finds and fixes the cause first, then the step runs again by itself', data: { by: 'owner', cls: kind.cls } })
      // Its notice waits for the repair's end, as for one Evani.App asked for by itself.
      if (rootRepair(t, kind, 'owner')) {
        c.blocked.notified = false
        return null
      }
    }
    c.blocked = null
    c.tries.fails = 0
    c.tries.resumes = 0
    c.tries.retry_at = null
    // The owner's Retry is a fresh chance: the round's automatic fixes start again from none.
    if (c.repair !== undefined) c.repair = { round: c.round, fixes: 0, causes: [], ...(c.repair.judged !== undefined && c.repair.round === c.round ? { judged: c.repair.judged } : {}) }
    bump(c)
    enter(t, `The owner’s Retry: ${STEP_WORDS[c.step]} again`)
    return null
  }
  if (e.by !== 'repair') return 'A retry that does not say who asked was ignored'
  if (c.blocked !== null || c.tries.retry_at === null || !isWorkStep(c.step)) return 'No retry is due on this column'
  if (ms(t.at) < ms(c.tries.retry_at)) return 'A retry that came before its time was ignored'
  if (stopped(t)) return 'This column is stopped: nothing is tried again'
  c.tries.retry_at = null
  bump(c)
  enter(t, inFix(c) && c.tries.fails === 0 ? `Automatic fix ${repairOf(c).fixes} of ${MAX_FIXES}: ${STEP_WORDS[c.step]} again` : `${cap(STEP_WORDS[c.step])} again (try ${c.tries.fails + 1} of ${MAX_TRIES})`)
  return null
}

function onResume(t: Turn, e: Obj): string | null {
  const c = t.c
  if (typeof e.running !== 'boolean') return 'A resume that does not say whether a command is running was ignored'
  if (closed(t) !== null || !isWorkStep(c.step)) return null
  if (c.wait !== null) {
    // A wait ends at its own time (the end of a wait is not an idle resume). Hold all's wait ends only with its lift.
    if (c.wait.until === HOLD_UNTIL || ms(t.at) < ms(c.wait.until)) return null
    const was = c.wait
    c.wait = null
    enter(t, `Done waiting for ${waitedFor(was)}: ${AGAIN_WORDS[c.step](c)}`, { waited: was?.reason ?? 'wait' })
    return null
  }
  // The one idle rule: nothing waiting, nothing due, nobody working, no command running, for ten minutes.
  if (c.tries.retry_at !== null && ms(t.at) < ms(c.tries.retry_at)) return null
  if (e.running || SEAT_ROLES.some((role) => c.seats[role].state === 'working')) return null
  if (ms(t.at) - ms(c.touched) < IDLE_MS) return null
  // Five idle resumes (one in an automatic fix): the next fix, or the round has failed.
  if (c.tries.resumes >= (inFix(c) ? 1 : MAX_RESUMES)) {
    const words = `Nothing moved for 10 minutes, ${MAX_RESUMES} times in this round: ${STEP_WORDS[c.step]} never finished`
    fixOrFail(t, 'idle', words, null, 'idle', words)
    return null
  }
  c.tries.resumes += 1
  c.tries.retry_at = null
  bump(c)
  enter(t, `Nothing moved for 10 minutes: ${STEP_WORDS[c.step]} again, from the last finished step (resume ${c.tries.resumes} of ${MAX_RESUMES})`)
  return null
}

function onLift(t: Turn): string | null {
  const c = t.c
  if (held(t)) return null
  if (c.blocked !== null) {
    // A repair at work keeps the notice back; its start is asked again when it is owed (repair.ts lifts every pass).
    if (c.root?.active) {
      if (rootDue(t)) t.effects.push({ do: 'repair.root', column: c.column, code: c.root.active.cls, id: c.root.active.id })
      return null
    }
    // What blocked while nothing could leave is told now, once.
    if (!c.blocked.notified && !stopped(t)) {
      c.blocked.notified = true
      t.effects.push({ do: 'repair.notify', column: c.column, code: c.blocked.code, words: c.blocked.words })
    }
    return null
  }
  if (c.wait === null || c.wait.until !== HOLD_UNTIL) return null
  c.wait = null
  if (!stopped(t) && isWorkStep(c.step)) enter(t, `Hold all is lifted: ${STEP_WORDS[c.step]} carries on`)
  return null
}

function onSeat(t: Turn, e: Obj): string | null {
  const c = t.c
  if (typeof e.role !== 'string' || !(SEAT_ROLES as readonly string[]).includes(e.role) || typeof e.agent !== 'string' || !AGENT_RE.test(e.agent)) return 'A seat event that names no role or helper was ignored'
  const role = e.role as SeatRole
  const type = e.type as 'seat.started' | 'seat.woken' | 'seat.ended'
  const idle = type === 'seat.ended' && e.idle === true
  if (type === 'seat.ended' && e.vacate === true) {
    // Only the helper the seat still names, and never one at work: it is let go, and the seat names nobody.
    if (c.seats[role].agent !== e.agent) return 'A seat event for a helper this seat does not name was ignored'
    if (c.seats[role].state === 'working') return 'The seat’s helper is at work: it is not let go'
    c.seats[role] = { agent: '', state: c.seats[role].state === 'starting' ? 'starting' : 'none' }
    dropAsk(c, role)
    const why = typeof e.why === 'string' && e.why.trim() !== '' ? line(e.why, '').slice(0, 240) : ''
    t.log.push({ type, words: line(why ? `The ${role}’s earlier helper (${e.agent}) is not used again: ${why}` : `The ${role}’s earlier helper (${e.agent}) runs on another model or effort than this run asks for: it is not used again, and a fresh ${role} starts on the run’s own`, 'The seat’s earlier helper is not used again').slice(0, 400), data: { role, agent: e.agent, vacate: true, ...(why ? { why } : {}) } })
    return null
  }
  // Another helper in the seat: the seat's open ask was the one before's, and goes with it.
  if (c.seats[role].agent !== e.agent) dropAsk(c, role)
  c.seats[role] = { agent: e.agent, state: type === 'seat.ended' ? (idle ? 'idle' : 'ended') : 'working' }
  const still = type === 'seat.woken' && e.still === true
  // The starter says the step's brief went to this helper (a start or a wake that delivered it; never "still at work"):
  // an open ask of the seat from now on, the only kind a hand-in of the seat is taken against (handInProblem). A new brief
  // for the same try replaces that try's ask; one for another try is kept beside it, the newest last. A brief made in
  // another stay or run (a start that took long, and came back after the column moved on) makes none.
  let asked: SeatAsk | null = null
  let notAsked = ''
  if (type !== 'seat.ended' && !still && e.ask !== undefined) {
    const a = askFrom(c, role, e, t.at)
    if (typeof a === 'string') notAsked = a
    else {
      asked = a
      const kept = (c.asks?.[role] ?? []).filter((x) => x.agent === a.agent && x.run === a.run && x.stay === a.stay && x.step_id !== a.step_id && x.id !== a.id)
      c.asks = { ...(c.asks ?? {}), [role]: [...kept, a].slice(-MAX_SEAT_ASKS) }
    }
  }
  const said = type === 'seat.started' ? 'has started' : still ? 'is still at work' : type === 'seat.woken' ? 'is working again' : idle ? 'has finished its turn' : 'has ended'
  const told = asked !== null ? briefRefOf(e.brief) : null
  const askData = asked !== null ? { ask: asked.id, run: asked.run, stay: asked.stay, ...(asked.reference_sha256 !== undefined ? { reference_sha256: asked.reference_sha256, prompt_version: asked.prompt_version } : {}), ...(told !== null ? { brief: told } : {}) } : notAsked ? { ask_not_taken: notAsked } : {}
  // 4 Dec 2026: a seat the starter moved to another account of the Claude bundle for room for its model says so on its line
  // ("moved to Account #2 Claude (Fable 5.2 allowance used up on Account #1 Claude)", starter.ts moveSeat).
  const moved = type === 'seat.started' && typeof e.moved === 'string' && e.moved.trim() !== '' ? line(e.moved, '').slice(0, 200) : ''
  // 8 Dec 2026 (Evani.Dev column 147): a helper started in place of a stale link (the host had no record of the earlier helper's
  // id, so it was dropped and a fresh one started in the same step) says so on its line, and the step counts no try for it.
  const replaced = type === 'seat.started' && typeof e.replaced === 'string' && e.replaced.trim() !== '' ? line(e.replaced, '').slice(0, 300) : ''
  t.log.push({ type, words: line(`The ${role}’s helper ${said} (${e.agent})${still ? ': this step waits for its turn to end' : ''}${moved ? `: ${moved}` : ''}${replaced ? `: ${replaced}` : ''}`, `The ${role}’s helper ${said}`).slice(0, 400), data: { role, agent: e.agent, ...(still ? { still: true } : {}), ...(idle ? { idle: true } : {}), ...(moved ? { moved } : {}), ...(replaced ? { replaced } : {}), ...askData }, ...(asked !== null ? { step_id: asked.step_id } : {}) })
  return null
}

function onNotice(t: Turn): string | null {
  const c = t.c
  if (c.blocked === null) return null
  c.blocked.notified = true
  t.log.push({ type: 'notice.sent', words: `The orchestrator was told once: ${c.blocked.words}`.slice(0, 400), data: { code: c.blocked.code } })
  return null
}

function onTakeLiveRefused(t: Turn, e: Obj): string | null {
  const c = t.c
  if (c.step !== 'done' || c.run === null) return 'Taking the live version over this PC’s copy is for a column whose run has ended: nothing was changed'
  if (c.blocked !== null) return 'This column is blocked already: nothing was changed'
  if (typeof e.code !== 'string' || !CODE_RE.test(e.code)) return 'A refusal with no readable code was ignored'
  block(t, e.code, line(e.words, 'Evani.app’s live version could not be taken over this PC’s own copy'))
  return null
}

// The refusals a take-live block carries, which a kept copy settles (TOOL-39).
export const TAKE_LIVE_BLOCKS = ['shared-file', 'over-local-refused', 'over-local-missing', 'local-uncommitted'] as const
function onTakeLiveKept(t: Turn, e: Obj): string | null {
  const c = t.c
  if (c.step !== 'done' || c.run === null) return 'Keeping this PC’s copy lifts a block only on a column whose run has ended: nothing was changed'
  if (c.blocked === null || !(TAKE_LIVE_BLOCKS as readonly string[]).includes(c.blocked.code)) return 'This column is not blocked on taking the live version: nothing was changed'
  const code = c.blocked.code
  c.blocked = null
  t.log.push({ type: 'imported', words: line(e.words, 'Kept this PC’s copy'), data: { unblocked: code } })
  return null
}

// The owner's change of a column's models or effort in the Workshop's row (tab 1.5.180; his words of 28 Nov 2026: "we need
// to be able to edit the model and model effort in this area"). Only his own click, and only while the column is not at
// work: no helper starting or at its turn, and no run under way (a stopped, blocked, ended or never-started column). The
// column keeps the new settings, one plain line says what changed, and a seat whose model or effort changed lets its
// earlier, idle helper go, as a Run again draft's Go does (onGo), so its next helper is a fresh one on exactly the model
// chosen. Nothing starts and nothing is sent by it: it takes effect at the column's next Go.
const modelWords = (m: string | undefined): string => {
  const s = String(m ?? '').trim()
  if (!s) return ''
  // 2 Dec 2026 (src/main/commons/workshopModels.ts): a ChatGPT account's or a model provider's model, in plain words.
  if (s.startsWith('openai:')) return `${s.slice(7).replace(/^gpt/i, 'GPT')} on ChatGPT`
  if (s.startsWith('provider:')) return `${s.slice(9)} (your model provider)`
  const at = s.indexOf('@')
  const f = at < 0 ? s : s.slice(0, at)
  return f.charAt(0).toUpperCase() + f.slice(1) + (at < 0 ? '' : ` ${s.slice(at + 1)}`)
}
export const SETTINGS_BUSY_WORDS = 'This column is at work: its models and effort can be changed once it is stopped or its run has ended. Nothing was changed'
// What a change of a column's settings changes, in the owner's words ("Designer changed from Opus 5.5 to Fable 5.2"); []
// when it changes none of the models or the effort.
export function settingsChangeParts(was: ColumnSettings | undefined, set: ColumnSettings): string[] {
  const rv = (s: ColumnSettings | undefined): string => (s === undefined ? '' : s.reviewer_model ?? s.model)
  const parts: string[] = []
  const change = (what: string, a: string, b: string): void => {
    if (a === b) return
    parts.push(a === '' ? `${what} set to ${b}` : `${what} changed from ${a} to ${b}`)
  }
  change('Designer', modelWords(was?.model), modelWords(set.model))
  change('Reviewer', modelWords(rv(was)), modelWords(rv(set)))
  change('Effort', was?.effort ?? '', set.effort)
  return parts
}
export const settingsChangeWords = (parts: string[], by: string): string => line(`${parts.length ? parts.join('; ') : 'Settings changed'} by ${who(by)}. It takes effect at the next Go: nothing was started`, 'Settings changed by the owner').slice(0, 400)
function onSettingsSet(t: Turn, e: Obj): string | null {
  const c = t.c
  // Tab 1.5.190 (the owner, 1 Dec 2026: "they don't actually have the model selected. We need to figure out a way to
  // pre-populate the model that I would want"): `default` is the owner's own remembered choice for new columns. It only
  // fills a column that has no models of its own yet: a column's own settings (his pick) are never changed by it.
  if (e.by === 'default') {
    if (c.settings !== undefined) return 'This column has its own models and effort: the default for new columns is not put over them'
  } else if (e.by !== 'owner') return 'Only the owner’s own click changes a column’s models or effort: nothing was changed'
  const bad = settingsProblem(e.settings)
  if (bad !== null) return `Settings that cannot be read were ignored (${bad})`
  if (SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')) return SETTINGS_BUSY_WORDS
  if (isWorkStep(c.step) && !stopped(t) && c.blocked === null) return SETTINGS_BUSY_WORDS
  const set = { ...(e.settings as ColumnSettings) } as ColumnSettings
  const was = c.settings
  const rv = (s: ColumnSettings | undefined): string => (s === undefined ? '' : s.reviewer_model ?? s.model)
  const parts = settingsChangeParts(was, set)
  if (parts.length === 0 && JSON.stringify(was ?? null) === JSON.stringify(set)) {
    // The owner picking the same models again makes them his own pick (settings_by), so Go all may start them.
    if (e.by !== 'owner' || c.settings_by === 'owner') return null
    c.settings_by = 'owner'
    t.log.push({ type: 'settings.changed', words: 'The owner picked the same models and effort again: they are his own pick now', data: { from: { ...(was as ColumnSettings) }, to: { ...set } } })
    return null
  }
  const of = (s: ColumnSettings | undefined, role: SeatRole): string => (s === undefined ? '' : `${role === 'reviewer' ? rv(s) : s.model}|${s.effort}`)
  const let_go: { role: SeatRole; agent: string }[] = []
  for (const role of SEAT_ROLES) {
    const seat = c.seats[role]
    if (seat.agent === '' || of(was, role) === of(set, role)) continue
    let_go.push({ role, agent: seat.agent })
    c.seats[role] = { agent: '', state: 'none' }
  }
  c.settings = set
  c.settings_by = e.by
  t.log.push({ type: 'settings.changed', words: settingsChangeWords(parts, e.by), data: { from: was !== undefined ? { ...was } : null, to: { ...set } } })
  for (const g of let_go) t.log.push({ type: 'seat.ended', words: line(`The ${g.role}’s earlier helper (${g.agent}) is not used again: the next Go asks for a fresh ${g.role} on ${modelWords(g.role === 'reviewer' ? rv(set) : set.model)} at ${set.effort}`, 'The seat’s earlier helper is not used again').slice(0, 400), data: { role: g.role, agent: g.agent, vacate: true } })
  return null
}

// ---- Rounds left with no final result (4 Dec 2026) ----
// What a column whose round has no result needs, or null when it needs nothing (it is at work, stopped, has its result,
// or is a trusted, better round its own Submit sends: commons/index.ts autoSubmitSweep). `redrive`: a blocked step that an
// automatic fix may still put right, never fixed before, taken back into the fix cycle once; `record`: its result is
// recorded from what it reached. The bridge's look when the desk opens (commons/index.ts decideSweep) posts `decide` for
// each column this names, and only for those, so a restart or a record from before always ends in a result.
const REDRIVE_NEVER = new Set<string>([...OWNER_WAITS, ...TAKE_LIVE_BLOCKS])
export function undecidedOf(c: ColumnRecord, gate: GateRecord | null): 'redrive' | 'record' | null {
  if (c.stop !== null || (gate !== null && Object.hasOwn(gate.stops, c.column))) return null
  if (c.outcome !== undefined && c.outcome.round === c.round) return null
  if (c.root?.active) return null
  if (c.blocked !== null) {
    if (!isWorkStep(c.step) || c.round === null) return 'record'
    const r = c.repair !== undefined && c.repair.round === c.round ? c.repair : null
    const fixable = (c.step === 'build' || c.step === 'review' || c.blocked.code === 'tries' || c.blocked.code === 'idle') && !REDRIVE_NEVER.has(c.blocked.code) && !isCreditRefusal(c.blocked.words)
    return fixable && (r === null || (r.fixes === 0 && r.causes.length === 0)) ? 'redrive' : 'record'
  }
  if (c.step !== 'done' || c.round === null || c.progress === null) return null
  if (c.progress.good === true && !c.progress.sent && !isCodeBlock(c.block) && !isOwnBlock(c.block) && (c.run === null || c.run.rebase === undefined)) return null
  return 'record'
}
function onDecide(t: Turn, e: Obj): string | null {
  const c = t.c
  const need = undecidedOf(c, t.gate)
  if (need === null) return 'Nothing to decide on this column: it is at work, stopped, has its result, or its own Submit sends it'
  if (c.blocked !== null) {
    const was = c.blocked
    if (need === 'redrive') {
      // Blocked before the fix cycle (a record from before 4 Dec 2026, or an older build of Evani.App): fix 1 of it now.
      c.blocked = null
      fixOrFail(t, was.code, was.words, null, was.code, was.words)
      return null
    }
    failedOutcome(t, was.code, was.words)
    return null
  }
  const g = c.progress as NonNullable<ColumnRecord['progress']>
  const r = isObj(e.round) && e.round.round === c.round ? (e.round as unknown as RoundRecord) : null
  const live = typeof e.live === 'number' ? total1(e.live) : null
  if (g.sent || (r !== null && r.send !== null)) submittedOutcome(t)
  else if (isOwnBlock(c.block) && g.good === true) settle(t, 'kept', 'own-item', OWN_KEPT_WORDS(c.n))
  else if (isCodeBlock(c.block)) {
    if (g.good === true) settle(t, 'kept', 'mechanic', `Kept (round ${c.n}): it passed its trusted code review; a mechanic stays in this project and is never sent`)
    else if (g.good === false) withheldOutcome(t, r?.verdict?.why ?? 'not better than the mechanic’s best', r?.review ?? null, null)
    else failedOutcome(t, 'unfinished', `Round ${c.n} ended before its review`)
  } else if (c.run !== null && c.run.rebase !== undefined && g.packed) settle(t, 'kept', 'rebase', `Kept (round ${c.n}): re-packed on the current engine; ${REBASE_SEND_WORDS}`)
  else if (g.good === false && r !== null && r.verdict !== null) {
    noteJudged(c, r.verdict.why, r.review === null ? null : shownTotal(r.review), live)
    if (r.verdict.trusted) withheldOutcome(t, r.verdict.why, r.review, live)
    else notTrustedOutcome(t, r.verdict.why)
  } else if (g.good === false) withheldOutcome(t, 'it is not a trusted round that beats Evani.app’s version', null, live)
  else failedOutcome(t, 'unfinished', `Round ${c.n} ended before it was ${g.built ? 'scored' : 'built'}: its run had no round left`)
  return null
}
// Every turn ends with the round's result in order (4 Dec 2026): a round at work again (a Retry, a Go or a Submit that carries
// it on) no longer has its earlier result; a run that has just ended gives its round one, when it reached one.
function decided(t: Turn, before: ColumnRecord): void {
  const c = t.c
  if (c.repair !== undefined && c.repair.round !== c.round) delete c.repair
  // (A round that was sent stays submitted: what went to Evani.app went, whatever its fold here still needs, columns 172-184.)
  const sent = c.outcome?.state === 'submitted' && c.progress !== null && c.progress.sent
  if (!sent && isWorkStep(c.step) && c.blocked === null && c.outcome !== undefined && c.outcome.round === c.round && JSON.stringify(before.outcome ?? null) === JSON.stringify(c.outcome)) delete c.outcome
  if (c.step === 'done' && before.step !== 'done' && !hasOutcome(c)) doneOutcome(t)
}

// The reducer. It never changes what it is handed; the same input always gives the same output.
export function next(column: ColumnRecord, event: MachineEvent, gate: GateRecord): Outcome {
  const bad = columnProblem(column)
  if (bad !== null) throw new Error(`the state machine was handed a column record it cannot read: ${bad}`)
  // A hand-in the binding refused (handInProblem) says so on its line, and why: the owner's side reads it; the helper hears
  // only the plain words.
  // A result the run binding refused (runBoundProblem) the same way, marked `refused: 'run'`.
  const ignored = (why: string, refusal?: string, kind: 'hand-in' | 'run' = 'hand-in'): Outcome => ({ column: structuredClone(column), effects: [], log: [{ type: 'result.ignored', words: why, data: { event: isObj(event) && typeof event.type === 'string' ? event.type.slice(0, 40) : '', ...(refusal !== undefined ? { refused: kind, why: refusal } : {}) } }] })
  const e = event as unknown as Obj
  if (!isObj(e) || !isTime(e.at)) return ignored('An event with no time was ignored')
  // The run binding, before any handler: a result of Evani.App's own asynchronous work is taken only in its own run.
  const stale = runBoundProblem(column, e)
  if (stale !== null) return handInKind(e) ? ignored(HANDIN_NOT_EXPECTED_WORDS, stale, 'hand-in') : ignored(RUN_REFUSED_WORDS, stale, 'run')
  const t: Turn = { c: structuredClone(column), gate: gateProblem(gate) === null ? structuredClone(gate) : null, at: e.at, effects: [], log: [] }
  let why: string | null
  switch (e.type) {
    case 'go': why = onGo(t, e); break
    case 'submit': why = onSubmit(t, e); break
    case 'rebase': why = onRebase(t, e); break
    case 'stop.on': why = onStop(t, e); break
    case 'step.proof': why = onProof(t, e); break
    case 'review.recorded': why = onReview(t, e); break
    case 'review.attested': why = onAttested(t, e); break
    case 'step.wait': why = onWait(t, e); break
    case 'step.failed': why = onFailed(t, e); break
    case 'retry': why = onRetry(t, e); break
    case 'resume': why = onResume(t, e); break
    case 'lift': why = onLift(t); break
    case 'seat.started':
    case 'seat.woken':
    case 'seat.ended': why = onSeat(t, e); break
    case 'notice.sent': why = onNotice(t); break
    case 'take_live.refused': why = onTakeLiveRefused(t, e); break
    case 'take_live.kept': why = onTakeLiveKept(t, e); break
    case 'settings.set': why = onSettingsSet(t, e); break
    case 'decide': why = onDecide(t, e); break
    case 'repair.started': why = onRepairStarted(t, e); break
    case 'repair.wait': why = onRepairWait(t, e); break
    case 'repair.ended': why = onRepairEnded(t, e); break
    default: why = 'An event the machine does not know was ignored'
  }
  if (why !== null) return ignored(why, t.refusal)
  // A repair is only ever for a blocked column: whatever lifted the block (a Go, a Submit, a kept live version) lets it go.
  if (t.c.blocked === null && t.c.root?.active) t.c.root = { ...structuredClone(t.c.root), active: null }
  decided(t, column)
  if (JSON.stringify(t.c) !== JSON.stringify(column) && !(e.type === 'seat.ended' && (e.release === true || e.vacate === true))) t.c.touched = t.at
  // The last line of defence: under Hold all or Stop no request leaves, whatever the code above did.
  if (held(t) || stopped(t)) t.effects.length = 0
  const made = columnProblem(t.c)
  if (made !== null) throw new Error(`the state machine made a column record it cannot read: ${made}`)
  return { column: t.c, effects: t.effects, log: t.log }
}

// ---- Adding and removing a column (the owner's Add column and Remove column; the plan's pick step and DESIGN 5.6) ----
//
// Pure, like the reducer: each hands back the line for the log, and the caller appends it (with the new column's record
// for an added one). Neither starts anything, so both are allowed under Hold all.

export const COLUMN_REFUSALS = ['bad-arguments', 'no-number-left', 'seat-working', 'command-running', 'not-stopped', 'already-canonical'] as const
export interface ColumnRefusal {
  code: (typeof COLUMN_REFUSALS)[number]
  words: string
}
// `already`: this project has a column for the block; it is that one, and there is nothing to log.
export type ColumnAdded = { already: ColumnRecord } | { column: ColumnRecord; log: LogLine } | { refused: ColumnRefusal }
export type ColumnRemoved = { column: string; log: LogLine } | { refused: ColumnRefusal }
export type ColumnRekeyed = { column: ColumnRecord; log: LogLine } | { refused: ColumnRefusal }

const TOP_NUMBER = 999_999
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))
const projectOf = (column: string): string => column.slice(0, column.lastIndexOf(':'))
// Who and when, as the log's own reader takes them (nobody is the default).
const callProblem = (type: 'column.added' | 'column.removed' | 'column.rekeyed', by: unknown, at: unknown): string | null => eventProblem({ at, seq: 1, who: by, type, column: 'p:1', data: {}, words: 'a column' })

// A column for `block` in `project`. `present`: the columns the ledger holds now. `ever`: every column id the project
// ever had (there now, removed, or named by a round): the new column takes the number after the highest of them, so a
// number is never used twice and a late answer can never land on another block's column.
// `settings` (tab 1.5.138): the column's own model, effort and rounds, kept on its record from the start.
export function columnAdd(project: string, block: string, present: Record<string, ColumnRecord>, ever: readonly string[], by: string, at: string, settings?: ColumnSettings): ColumnAdded {
  const no = (words: string): ColumnAdded => ({ refused: { code: 'bad-arguments', words } })
  if (typeof project !== 'string' || !COLUMN_ID_RE.test(`${project}:1`)) return no('A column needs its project: the project’s id')
  if (typeof block !== 'string' || !BLOCK_RE.test(block)) return no('A column needs its block: “<asset>@<style>”, as the website keys it')
  if (settings !== undefined) {
    const bad = settingsProblem(settings)
    if (bad !== null) return no(`The column was not added: ${bad}`)
  }
  const call = callProblem('column.added', by, at)
  if (call !== null) return no(`The column was not added: ${call}`)
  const mine = (id: unknown): id is string => typeof id === 'string' && COLUMN_ID_RE.test(id) && projectOf(id) === project
  const here = isObj(present) ? Object.keys(present).filter(mine).sort((a, b) => numberOf(a) - numberOf(b)) : []
  for (const id of here) if (present[id].block === block) return { already: structuredClone(present[id]) }
  let top = 0
  for (const id of [...(Array.isArray(ever) ? ever : []), ...here]) if (mine(id)) top = Math.max(top, numberOf(id))
  if (top >= TOP_NUMBER) return { refused: { code: 'no-number-left', words: `This project has used every column number up to ${TOP_NUMBER}: no new column can be added` } }
  const column = newColumn(`${project}:${top + 1}`, block, at)
  if (settings !== undefined) {
    column.settings = { ...settings }
    column.settings_by = by
  }
  const on = settings !== undefined ? `, to run on ${settingsModelWords(settings)} at ${settings.effort}, ${settings.max_rounds} round${settings.max_rounds === 1 ? '' : 's'} a Go` : ''
  return { column, log: { type: 'column.added', words: `Column ${top + 1} added for ${block} by ${who(by)}${on}`, data: { block, ...(settings !== undefined ? { settings: { ...settings } } : {}) } } }
}

// Removes a column that is at rest. A helper still at work, or a command still running, is never orphaned: the column
// is stopped first and removed when they are done. Its rounds stay with their block (a round outlives its column).
export function columnRemove(column: ColumnRecord, gate: GateRecord | null, how: { by: string; running: boolean }): ColumnRemoved {
  const no = (code: ColumnRefusal['code'], words: string): ColumnRemoved => ({ refused: { code, words } })
  const bad = columnProblem(column)
  if (bad !== null) return no('bad-arguments', `This is not a column record: ${bad}`)
  if (!isObj(how) || typeof how.running !== 'boolean') return no('bad-arguments', 'Removing a column needs to know whether a command of it is still running')
  const call = callProblem('column.removed', how.by, column.touched)
  if (call !== null) return no('bad-arguments', `The column was not removed: ${call}`)
  const n = numberOf(column.column)
  const busy = SEAT_ROLES.find((role) => column.seats[role].state === 'starting' || column.seats[role].state === 'working')
  if (busy !== undefined) return no('seat-working', `Column ${n}’s ${busy} is still at work: stop the column, and remove it when that helper has finished or ended`)
  if (how.running) return no('command-running', `A command of column ${n} is still running: the column can be removed when it has finished`)
  // A gate that cannot be read holds everything, so nothing of this column can start.
  const g = gate !== null && gateProblem(gate) === null ? gate : null
  const closedNow = g === null || g.hold.on || Object.hasOwn(g.stops, column.column) || column.stop !== null || column.blocked !== null
  if (!closedNow && isWorkStep(column.step)) return no('not-stopped', `Column ${n} is on ${STEP_WORDS[column.step]}: stop it first, then remove it`)
  return { column: column.column, log: { type: 'column.removed', words: `Column ${n} removed by ${who(how.by)}: its rounds stay with ${column.block}`, data: { block: column.block } } }
}

// The code of the hand-in's refusal of a round kept under another id of its block (handin.ts): a column moved to its
// block's canonical id lifts a block of that code, which the move itself clears.
export const ALIAS_ID = 'alias-id'
// Moves a column at rest to its block's canonical id (25 Nov 2026, Evani.Dev columns 96, 102 and 108: kept under the
// engine's short material key, so every round they made is refused at the send for good, and no column under the long
// id can be added beside them). `to`: the canonical id (blockId.ts), worked out by the caller from the checkout's
// catalogue. Pure, like columnRemove: it hands back the column's record from then on and the line for the log.
//
// - It starts and wakes nothing, so it is allowed under Hold all and needs no owner's words: the column is left at
//   rest ('idle'), with no current round, so the owner's next Go or Submit makes a new round under the canonical id. Its
//   number, its run, its count of rounds, its stop, its seats and its settings stay as they are.
// - Its rounds are never touched: each keeps the block it was made for, so a round under the old id stays unsendable
//   (handin.ts `alias-id`) and in the column's history.
// - A helper still at work, or a command still running, is never moved under: the same rules as Remove column.
export function columnRekey(column: ColumnRecord, to: string, gate: GateRecord | null, how: { by: string; running: boolean; at: string }): ColumnRekeyed {
  const no = (code: ColumnRefusal['code'], words: string): ColumnRekeyed => ({ refused: { code, words } })
  const bad = columnProblem(column)
  if (bad !== null) return no('bad-arguments', `This is not a column record: ${bad}`)
  if (!isObj(how) || typeof how.running !== 'boolean') return no('bad-arguments', 'Moving a column needs to know whether a command of it is still running')
  const call = callProblem('column.rekeyed', how.by, how.at)
  if (call !== null) return no('bad-arguments', `The column was not moved: ${call}`)
  const n = numberOf(column.column)
  if (typeof to !== 'string' || !BLOCK_RE.test(to)) return no('bad-arguments', 'A column moves to its block’s canonical id: “<asset>@<style>”')
  if (to === column.block) return no('already-canonical', `Column ${n} is under its block’s canonical id (${column.block}) already: nothing was moved`)
  const busy = SEAT_ROLES.find((role) => column.seats[role].state === 'starting' || column.seats[role].state === 'working')
  if (busy !== undefined) return no('seat-working', `Column ${n}’s ${busy} is still at work: stop the column, and move it when that helper has finished or ended`)
  if (how.running) return no('command-running', `A command of column ${n} is still running: the column can be moved when it has finished`)
  const g = gate !== null && gateProblem(gate) === null ? gate : null
  const closedNow = g === null || g.hold.on || Object.hasOwn(g.stops, column.column) || column.stop !== null || column.blocked !== null
  if (!closedNow && isWorkStep(column.step)) return no('not-stopped', `Column ${n} is on ${STEP_WORDS[column.step]}: stop it first, then move it`)
  const from = column.block
  const next: ColumnRecord = {
    ...structuredClone(column),
    block: to,
    step: 'idle',
    round: null,
    progress: null,
    attempt: 1,
    tries: { fails: 0, resumes: 0, fold_waits: 0, retry_at: null },
    wait: null,
    blocked: column.blocked !== null && column.blocked.code === ALIAS_ID ? null : structuredClone(column.blocked),
    touched: how.at
  }
  const made = columnProblem(next)
  if (made !== null) return no('bad-arguments', `The column was not moved: ${made}`)
  const kept = column.n > 0 ? `; its ${column.n === 1 ? 'round stays' : `${column.n} rounds stay`} under ${from} and ${column.n === 1 ? 'is' : 'are'} never sent, so its next round, on the owner’s Go or Submit, is made under ${to}` : ''
  return { column: next, log: { type: 'column.rekeyed', words: line(`Column ${n} moved to ${to} by ${who(how.by)} (it was under ${from}, another id of the same block)${kept}`, `Column ${n} moved to ${to}`).slice(0, 400), data: { from, to } } }
}

// The model words of a column's own settings: one model, or the Designer's and the Reviewer's when they differ.
export const settingsModelWords = (s: ColumnSettings): string => (s.reviewer_model !== undefined && s.reviewer_model !== s.model ? `${s.model} (Designer) and ${s.reviewer_model} (Reviewer)` : s.model)

// ---- A draft column (tab 1.5.153; the owner, 25 Nov 2026: "just add an empty column, and then we select what we want
// to do, and it doesn't carry on until you select it all the way past. But we need to also make sure that you can select
// the model") ----
//
//   Add column ──► draft (nothing set) ──set──► draft … ──Confirm──┬─ Hold all off: column.add, once; the draft is gone
//                                                                  └─ Hold all on: confirmed, waits; column.add on the lift
//   Close (any time before the column is added): the draft is gone and leaves nothing (no number, no log line, no column)
//
// A draft is the step before a column record: it has no column number (one is given only when column.add runs on
// Confirm), no seats, and nothing ever starts for it. Its one owner is Evani.App's flow (src/main/commons/drafts.ts keeps
// them, per project, so a draft outlives a reload of the page); the page only draws them and sends the owner's picks.
// Pure, like the column functions above: each hands back the draft from then on, or a refusal in plain words.
export interface DraftRecord {
  draft: string
  project: string
  made: string
  by: string
  // The block as picked: an asset key, or a catalogue material's id ("material:bark.oak"); Evani.App resolves it to the
  // block's canonical id (blockId.ts) on Confirm. null: not picked yet.
  asset: string | null
  style: string | null
  // The Designer's and the Reviewer's models ("opus@5.5"), each a model switched on in Settings and on the trusted list.
  model: string | null
  reviewer_model: string | null
  effort: Effort
  max_rounds: number
  goal: number | null
  // Confirmed while Hold all was on: it waits, and column.add runs when Hold all is lifted. null: not confirmed.
  confirmed: { by: string; at: string } | null
  // The card's own line: what the draft waits for, or why its last Confirm added nothing.
  words: string
  // Run again's draft (tab 1.5.159; the owner, 26 Nov 2026: "when we hit run again set that up in the workshop ready for
  // me to press Go then i can change the model etc.."): the column it runs again. Its block and style are that column's
  // and stay so; it is filled from the column's last settings, and its Go (never a Confirm) is that column's own Go with
  // the draft's picks. Left out: a draft for a new column (Add column).
  column?: string
  // Tab 1.5.180 (the owner, 28 Nov 2026, of column 147's card: "I can't get my own input"): his own note for the run this
  // Run again draft starts, typed by him in its box (only his own clicks change a draft: draftCmd). Its Go carries it to
  // the column's run.started line (kept in the column's history) and the Designer's briefs of that run quote it, marked as
  // his. It never changes the certified prompt, the locked reference, the scoring or the trust record, and the Reviewer's
  // brief leaves it out (it scores against the locked reference and prompt only). Left out: no note.
  note?: string
}
// The longest note the owner can give a Run again draft, in characters.
export const DRAFT_NOTE_MAX = 600
// The owner's note as it is kept: his text with control characters gone (line breaks kept, at most two in a row),
// trimmed; null when it is not text or longer than DRAFT_NOTE_MAX. '' means no note.
export function ownerNoteText(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return s.length > DRAFT_NOTE_MAX ? null : s
}
export const DRAFT_ID_RE = /^d-[0-9a-f]{12}$/
// Today's defaults (the Workshop header's Max rounds and Goal; the helpers' effort).
export const DRAFT_DEFAULTS: { effort: Effort; max_rounds: number; goal: number } = { effort: 'high', max_rounds: 6, goal: 90 }
export const DRAFT_FIELDS = ['asset', 'style', 'model', 'reviewer_model', 'effort', 'max_rounds', 'goal'] as const
export type DraftField = (typeof DRAFT_FIELDS)[number]
// What Confirm needs, and the words the card says for each.
export const DRAFT_NEEDS: readonly (readonly [DraftField, string])[] = [['asset', 'the block'], ['style', 'the style'], ['model', 'the Designer’s model'], ['reviewer_model', 'the Reviewer’s model']]
export const DRAFTS_MAX = 20
const DRAFT_ASSET_RE = /^(?:material:[a-z0-9][a-z0-9._-]{0,78}|[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?)$/
const DRAFT_STYLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
// A Claude model, or (2 Dec 2026) a ChatGPT account's or model provider's (commonsRecords.ts SETTINGS_MODEL_RE).
const DRAFT_MODEL_RE = /^(?:[a-z]{2,20}(?:@\d{1,3}\.\d{1,3})?|openai:[A-Za-z0-9][A-Za-z0-9._-]{0,59}|provider:[A-Za-z0-9][A-Za-z0-9._:\/+-]{0,79})$/
type DraftRefusal = { refused: { code: 'bad-arguments' | 'not-ready'; words: string } }
export type DraftAnswer = { draft: DraftRecord } | DraftRefusal
// Confirm: column.add to run now, the draft confirmed to wait for Hold all, or a refusal.
export type DraftConfirmed = { add: { block: string; settings: ColumnSettings } } | { waiting: DraftRecord } | DraftRefusal

const draftNo = (words: string, code: 'bad-arguments' | 'not-ready' = 'bad-arguments'): DraftRefusal => ({ refused: { code, words } })
// Why a field's value cannot be kept on a draft, or null. null clears a pick (not effort or rounds: they always have one).
function draftFieldProblem(k: DraftField, v: unknown): string | null {
  switch (k) {
    case 'asset':
      return v === null || (typeof v === 'string' && DRAFT_ASSET_RE.test(v)) ? null : 'the block is one of the list’s blocks'
    case 'style':
      return v === null || (typeof v === 'string' && DRAFT_STYLE_RE.test(v)) ? null : 'the style is one of the list’s styles'
    case 'model':
    case 'reviewer_model':
      return v === null || (typeof v === 'string' && DRAFT_MODEL_RE.test(v)) ? null : 'a model is one Evani.App names in its lists (“opus@5.5”, “openai:<model>”, “provider:<model>”)'
    case 'effort':
      return (EFFORTS as readonly unknown[]).includes(v) ? null : `the effort is one of ${EFFORTS.join(', ')}`
    case 'max_rounds':
      return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100 ? null : 'Max rounds is a whole number from 1 to 100'
    case 'goal':
      return v === null || (typeof v === 'number' && v >= 10 && v <= 100) ? null : 'the goal is a total from 10 to 100, or none'
  }
}
const DRAFT_KEYS: readonly string[] = ['draft', 'project', 'made', 'by', ...DRAFT_FIELDS, 'confirmed', 'words', 'column', 'note']
// The strict reader of a kept draft (drafts.ts drops one it cannot read).
export function draftProblem(v: unknown): string | null {
  if (!isObj(v)) return 'a draft is a record'
  for (const k of Object.keys(v)) if (!DRAFT_KEYS.includes(k)) return `${k} is not a field of a draft`
  if (typeof v.draft !== 'string' || !DRAFT_ID_RE.test(v.draft)) return 'draft is “d-” and 12 hex digits'
  if (typeof v.project !== 'string' || !COLUMN_ID_RE.test(`${v.project}:1`)) return 'project is a project’s id'
  if (!isTime(v.made)) return 'made is a time'
  if (typeof v.by !== 'string' || v.by === '' || v.by.length > 120) return 'by says who made it'
  for (const k of DRAFT_FIELDS) {
    const bad = draftFieldProblem(k, v[k])
    if (bad !== null) return `${k}: ${bad}`
  }
  const c = v.confirmed
  if (c !== null && !(isObj(c) && typeof c.by === 'string' && c.by !== '' && isTime(c.at) && Object.keys(c).length === 2)) return 'confirmed is null, or who confirmed it and when'
  if (typeof v.words !== 'string' || v.words.length > 400) return 'words is one plain line'
  if (v.column !== undefined) {
    if (typeof v.column !== 'string' || !COLUMN_ID_RE.test(v.column) || projectOf(v.column) !== v.project) return 'column is a column of the draft’s own project (“<project>:<number>”)'
    if (v.confirmed !== null) return 'a Run again draft is never confirmed: its Go runs the column'
  }
  if (v.note !== undefined) {
    if (v.column === undefined) return 'only a Run again draft has a note'
    const n = ownerNoteText(v.note)
    if (n === null || n === '' || n !== v.note) return `note is the owner’s own text, up to ${DRAFT_NOTE_MAX} characters`
  }
  return null
}
// What a draft still needs before Confirm (or a Run again draft's Go), in the card's words ([] when every pick is made).
export const draftMissing = (d: DraftRecord): string[] => DRAFT_NEEDS.filter(([k]) => d[k] === null).map(([, w]) => w)
const draftWaitWords = (d: DraftRecord): string => {
  const need = draftMissing(d)
  if (d.column !== undefined) return need.length ? `Pick ${need.join(', ')}: nothing starts until every pick is made and you press Go` : `Set up to run column ${numberOf(d.column)} again: change anything you like, then press Go. Nothing starts before that`
  return need.length ? `Pick ${need.join(', ')}: nothing is added or started until every pick is made and you press Confirm` : 'Every pick is made: press Confirm to add the column (nothing is added or started before that)'
}
// Run again (tab 1.5.159): a draft that runs an existing column again, filled from that column's last settings
// (`from`: its models, effort, rounds and goal as the caller found them; a model it has none of stays to be picked).
// Its block and style are the column's own block id, split at its "@" (the canonical id, blockId.ts, as the column has it).
export function draftAgain(project: string, id: string, by: string, at: string, column: { column: string; block: string }, from: { model?: string | null; reviewer_model?: string | null; effort?: Effort | null; max_rounds?: number | null; goal?: number | null }): DraftAnswer {
  const r = draftNew(project, id, by, at)
  if ('refused' in r) return r
  if (!isObj(column) || typeof column.column !== 'string' || !COLUMN_ID_RE.test(column.column) || projectOf(column.column) !== project) return draftNo('Run again names a column of this project (“<project>:<number>”)')
  if (typeof column.block !== 'string' || !BLOCK_RE.test(column.block)) return draftNo(`Column ${numberOf(column.column)}’s block “${line(column.block, '?').slice(0, 80)}” is not a block id (“<asset>@<style>”)`)
  const cut = column.block.lastIndexOf('@')
  const d: DraftRecord = { ...r.draft, asset: column.block.slice(0, cut), style: column.block.slice(cut + 1), column: column.column }
  // Each of the column's settings that a draft can hold is kept; anything else is left at the draft's default.
  const f = isObj(from) ? from : ({} as Record<string, unknown>)
  for (const k of ['model', 'reviewer_model', 'effort', 'max_rounds', 'goal'] as const) {
    const v = (f as Record<string, unknown>)[k]
    if (v === undefined || (v === null && (k === 'effort' || k === 'max_rounds'))) continue
    if (draftFieldProblem(k, v) === null) (d as unknown as Record<string, unknown>)[k] = v
  }
  // One model for both seats when the column named only the Designer's (the Reviewer ran on it too).
  if (d.reviewer_model === null && d.model !== null && (f as Record<string, unknown>).reviewer_model == null) d.reviewer_model = d.model
  d.words = draftWaitWords(d)
  const bad = draftProblem(d)
  return bad === null ? { draft: d } : draftNo(`Run again could not set up a draft: ${bad}`)
}
// A Run again draft's Go: the column and the settings its Go runs on, or what is still missing.
export function draftGo(d: DraftRecord): { go: { column: string; settings: ColumnSettings; note?: string } } | DraftRefusal {
  const bad0 = draftProblem(d)
  if (bad0 !== null) return draftNo(`This is not a draft: ${bad0}`)
  if (d.column === undefined) return draftNo('This draft adds a new column: press Confirm on it, then Go on the column’s card')
  const need = draftMissing(d)
  if (need.length) return draftNo(`Nothing started: pick ${need.join(', ')} first`, 'not-ready')
  const settings: ColumnSettings = { model: d.model as string, effort: d.effort, max_rounds: d.max_rounds, goal: d.goal, ...(d.reviewer_model !== null ? { reviewer_model: d.reviewer_model } : {}) }
  const bad = settingsProblem(settings)
  return bad !== null ? draftNo(`Nothing started: ${bad}`) : { go: { column: d.column, settings, ...(d.note !== undefined ? { note: d.note } : {}) } }
}
// A new, empty draft: nothing picked, today's defaults for effort, rounds and goal.
export function draftNew(project: string, id: string, by: string, at: string): DraftAnswer {
  if (typeof project !== 'string' || !COLUMN_ID_RE.test(`${project}:1`)) return draftNo('A draft needs its project: the project’s id')
  if (typeof id !== 'string' || !DRAFT_ID_RE.test(id)) return draftNo('A draft’s id is “d-” and 12 hex digits')
  if (typeof by !== 'string' || by === '' || !isTime(at)) return draftNo('A draft needs who made it and when')
  const d: DraftRecord = { draft: id, project, made: at, by, asset: null, style: null, model: null, reviewer_model: null, ...DRAFT_DEFAULTS, confirmed: null, words: '' }
  d.words = draftWaitWords(d)
  return { draft: d }
}
// The owner's picks on a draft: any of its fields (null clears a pick). A change takes back a Confirm that waits for
// Hold all: the draft is a draft again, and waits for a new Confirm.
export function draftSet(d: DraftRecord, set: unknown): DraftAnswer {
  const bad0 = draftProblem(d)
  if (bad0 !== null) return draftNo(`This is not a draft: ${bad0}`)
  if (!isObj(set) || Object.keys(set).length === 0) return draftNo('Nothing to set')
  const next: DraftRecord = structuredClone(d)
  for (const [k, v] of Object.entries(set)) {
    // The owner's note (tab 1.5.180): a Run again draft's only; '' or null takes it off.
    if (k === 'note') {
      if (d.column === undefined) return draftNo('Not changed: a note is for a Run again draft, the next run of a column')
      const n = v === null ? '' : ownerNoteText(v)
      if (n === null) return draftNo(`Not changed: the note is text, up to ${DRAFT_NOTE_MAX} characters`)
      if (n === '') delete next.note
      else next.note = n
      continue
    }
    if (!(DRAFT_FIELDS as readonly string[]).includes(k)) return draftNo(`“${k.slice(0, 40)}” is not a pick of a draft (${DRAFT_FIELDS.join(', ')})`)
    const bad = draftFieldProblem(k as DraftField, v)
    if (bad !== null) return draftNo(`Not changed: ${bad}`)
    // A Run again draft's block and style are its column's: another block is another column (Add column).
    if (d.column !== undefined && (k === 'asset' || k === 'style') && v !== d[k]) return draftNo(`Not changed: this draft runs column ${numberOf(d.column)} again, so its block and style are that column’s. For another block, close it and use Add column`)
    ;(next as unknown as Record<string, unknown>)[k] = v
  }
  next.confirmed = null
  next.words = draftWaitWords(next)
  return { draft: next }
}
// A draft's line after a Confirm that added nothing (the reason, in the flow's own words); it stays a draft.
export const draftRefusedWords = (d: DraftRecord, why: string): DraftRecord => ({ ...structuredClone(d), confirmed: null, words: line(`Not added: ${why}`, 'Not added').slice(0, 400) })
// The owner's Confirm. `block`: the draft's block as its canonical id ("<asset>@<style>"), worked out by the caller from
// the checkout's catalogue (blockId.ts). Under Hold all nothing is added: the draft is confirmed and waits. Otherwise it
// hands back column.add's block and settings, once; the caller runs it and drops the draft when the column is added.
export function draftConfirm(d: DraftRecord, how: { by: string; at: string; hold: boolean; block: string }): DraftConfirmed {
  const bad0 = draftProblem(d)
  if (bad0 !== null) return draftNo(`This is not a draft: ${bad0}`)
  if (!isObj(how) || typeof how.by !== 'string' || how.by === '' || !isTime(how.at) || typeof how.hold !== 'boolean') return draftNo('Confirm needs who confirmed it, when, and whether Hold all is on')
  if (d.column !== undefined) return draftNo(`This draft runs column ${numberOf(d.column)} again: press its Go. Nothing was added`)
  const need = draftMissing(d)
  if (need.length) return draftNo(`Not added: pick ${need.join(', ')} first`, 'not-ready')
  if (typeof how.block !== 'string' || !BLOCK_RE.test(how.block)) return draftNo(`Not added: “${line(how.block, '?').slice(0, 120)}” is not a block id (“<asset>@<style>”)`)
  const settings: ColumnSettings = { model: d.model as string, effort: d.effort, max_rounds: d.max_rounds, goal: d.goal, ...(d.reviewer_model !== null ? { reviewer_model: d.reviewer_model } : {}) }
  const bad = settingsProblem(settings)
  if (bad !== null) return draftNo(`Not added: ${bad}`)
  if (how.hold) return { waiting: { ...structuredClone(d), confirmed: { by: how.by, at: how.at }, words: `Confirmed by ${who(how.by)}. Hold all is on, so nothing is added yet: the column is added when Hold all is lifted` } }
  return { add: { block: how.block, settings } }
}
