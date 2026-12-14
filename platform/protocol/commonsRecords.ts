// Evani.commons: the records of the clean rebuild and their strict readers (step P-2; the plan's DESIGN 2.2 to 2.5).
//
// One block record, one round record, one column record, the gate (Hold all and the stops) and the events of the log.
// Before the rebuild the same facts were kept in a dozen places that disagreed (the fault list's RC-1); from here on a
// record is read in exactly one way. Every reader is strict: an unknown field, a missing field, a wrong type or a field
// written twice is refused with one plain reason and nothing is ever guessed or repaired.
//
// Pure, with no imports and only plain (erasable) TypeScript, so Evani.App, the website's server and the tests all read
// this same file. It lives here, in the website's package, because the server's plain TypeScript reading takes a shared
// file only from its own package; Evani.App imports it through src/shared/commonsRecords.ts (a one-line re-export).
// It writes nothing and reads no clock on its own: `newRoundId` and `newRunId` take the time and the
// random bytes as arguments (with the real ones as defaults).
//
// Fields the plan's sketch did not spell out, added here because the state machine (commonsMachine.ts) is a pure function
// of the column record and needs them there: `run.goal` (fixed when the run starts, like `round_cap`), `n` (the current
// round's number), `tries` (failed tries of the step, idle resumes of the round, fold waits, a pending retry) and
// `progress` (what the current round has proven so far), `touched` (when the column last changed), and `v` on the gate.
// A step id's middle part is the round id, or the RUN id for the online check that runs before a round exists, so a late
// answer from an earlier run can never be taken for this one.

// ---- The words a record may use ----

export const BLOCK_KINDS = ['model', 'material', 'mix', 'scene'] as const
export const BLOCK_FLAGS = ['missing-online', 'missing-local', 'local-ahead-unsent', 'live-ahead', 'built-from-older-blocks'] as const
export const SCORE_CATS = ['silhouette', 'structure', 'material', 'colour', 'lighting'] as const
export const TIERS = ['low', 'medium', 'high', 'ultra'] as const
// A column's step. `WORK_STEPS` are the ones that do work and leave a proof (the ones a step id can name).
export const STEPS = ['idle', 'check_online', 'build', 'review', 'fold', 'pack', 'send', 'done'] as const
export const WORK_STEPS = ['check_online', 'build', 'review', 'fold', 'pack', 'send'] as const
// 'research': a round that must research (TOOL-41) waits while the owner's Allow internet search switch is off.
// 'credit' (3 Dec 2026, Evani.Dev columns 216-230): a helper's start refused because its account's allowance is used up or a
// credit or provider limit is reached. Shown in the Workshop as waiting for credit, never a failed try; it starts again by
// itself once that allowance resets (commons/starter.ts creditWait), never past the provider's own limit.
export const WAIT_REASONS = ['busy', 'usage', 'queue', 'offline', 'server', 'blocks', 'held', 'claim', 'research', 'credit'] as const
export const SEAT_ROLES = ['author', 'reviewer'] as const
export const SEAT_STATES = ['none', 'starting', 'working', 'idle', 'ended'] as const
export const STARTED_BY = ['owner', 'tree-run', 'agent'] as const
// A column's own run settings (tab 1.5.138): the effort its helpers run at.
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
// A code item's review: how bad each finding is.
export const FINDING_SEVERITIES = ['blocker', 'major', 'minor'] as const
export const BASE_KINDS = ['live', 'local', 'none'] as const
export const SEND_STATES = ['held', 'live', 'refused'] as const
// The owner's Reject on Evani.app's approval page (2026-11-26): the server turns the held send into a refused one whose
// reason starts with these words, followed by his "Why not". The one place both sides read it: the server writes it
// (commons.ts rejectHeld), Evani.App reads it back from the send it keeps (ownerRejection), so a round the owner turned
// down is told apart from one the website's own checks refused.
export const OWNER_REJECT_LEAD = 'The owner didn’t approve it: '
const OWNER_REJECT_RE = /^The owner didn[’']t approve it:\s*/
// The owner's own reason when this send is one he turned down ('' when he gave none); null for every other send.
export function ownerRejection(send: { state: string; reason?: unknown } | null | undefined): string | null {
  if (!send || send.state !== 'refused' || typeof send.reason !== 'string' || !OWNER_REJECT_RE.test(send.reason)) return null
  return send.reason.replace(OWNER_REJECT_RE, '').trim()
}
export const EVENT_TYPES = [
  'run.started', 'step.entered', 'step.proof', 'step.wait', 'step.failed', 'seat.started', 'seat.woken', 'seat.ended', 'result.ignored',
  'review.recorded', 'verdict', 'folded', 'packed', 'sent', 'site.state', 'imported', 'claim.taken', 'claim.lost', 'hold.on', 'hold.off',
  'stop.on', 'stop.off', 'blocked', 'notice.sent', 'migrated', 'heartbeat.done',
  // A column comes and goes by events of its own (the owner's Add column and Remove column).
  'column.added', 'column.removed',
  // A column moved to its block's canonical id (25 Nov 2026, Evani.Dev columns 96, 102 and 108: kept under the engine's
  // short material key). Its number, rounds and history stay; only its block changes, by this event alone.
  'column.rekeyed',
  // A first version's own lock put back to its earlier picture with content credentials (25 Nov 2026, column 84): its
  // reason, the picture it replaced (kept as a backup) and the one put back. Nothing else changes by it.
  'lock.restored',
  // The owner's Make new reference on a first version's own lock (tab 1.5.211, src/main/commons/renewReference.ts): written
  // only after his own click and his two answers; it names the picture replaced (kept in replaced/<sha12>/) and the new lock.
  'lock.renewed',
  // The owner's Submit under Hold all lets that one column go on (tab 1.5.131): the pass and its end.
  'pass.on', 'pass.off',
  // The owner's Dismiss on a rejected column in the Workshop's Blocked section (tab 1.5.172, his words of 27 Nov 2026:
  // "if something is rejected it's fine thta we have the ability to rerun, but also be good to allow it to be
  // dismissed"): it names the column and the rejected round. Only that rejection leaves Blocked; nothing else changes by
  // it (the round, its pictures, scores and threads stay; nothing is sent; Run again still works).
  'rejection.dismissed',
  // A round reached its one final result (4 Dec 2026, the owner: "it is not acceptable that it doesn't follow through the
  // processes of whether it should submit or not and give the reasons"): submitted, withheld (it lost to the online
  // version), failed (a technical check still failed after the automatic fixes) or kept (a re-pack or a mechanic, never
  // sent by itself). Its data is the column's `outcome` (RoundOutcome) as it was decided.
  'round.outcome',
  // The owner changed a column's Designer or Reviewer model, or its effort, in the Workshop's row while it was not at work
  // (tab 1.5.180, his words of 28 Nov 2026: "we need to be able to edit the model and model effort in this area"). The
  // column keeps the new settings; nothing starts or is sent by it: they take effect at its next Go.
  'settings.changed',
  // A root-cause repair of a column's failed step (7 Dec 2026, the owner's confirmed brief "Auto root-cause repair for
  // failed builds"; ColumnRecord.root): asked (the failure chain goes to a repair helper), started (its helper), ended
  // (fixed, so the step runs again; or failed, found nothing, could not start, or the cause is in Evani.App itself).
  'repair.asked', 'repair.started', 'repair.ended',
  // Start again for one block, one style (10 Dec 2026, the owner in Evani.Dev's chat: "they need to be completely deleted
  // so that I can start again"; src/main/commons/startAgain.ts): `block.retired` hides the block's rounds, takes its local
  // record away (local, held and claim) and names the holding folder its own lock and packages moved to, and the reference
  // store entries it moved; `block.restored` is its undo and puts all of it back exactly as it was. Nothing is deleted.
  'block.retired', 'block.restored'
] as const

export type BlockKind = (typeof BLOCK_KINDS)[number]
export type BlockFlag = (typeof BLOCK_FLAGS)[number]
export type ScoreCat = (typeof SCORE_CATS)[number]
export type Tier = (typeof TIERS)[number]
export type Step = (typeof STEPS)[number]
export type WorkStep = (typeof WORK_STEPS)[number]
export type WaitReason = (typeof WAIT_REASONS)[number]
export type SeatRole = (typeof SEAT_ROLES)[number]
export type SeatState = (typeof SEAT_STATES)[number]
export type StartedBy = (typeof STARTED_BY)[number]
export type EventType = (typeof EVENT_TYPES)[number]
export type Effort = (typeof EFFORTS)[number]
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number]

// ---- Code items (tab 1.5.138): Evani.Dev's starter mechanics ----
// A mechanic is code, not a picture (the old tab's mechanics.js, docs/MECHANICS.md): its block is
// "mechanic-<id>@code", reviewed on its code against the catalogue's spec lines and five checks, with an automatic run in
// the 3D viewport. It stays in its project: it is never packed, sent or shared to Evani.app, and Evani.app keeps no
// record of it (no block record, no receipt).
export const CODE_STYLE = 'code'
export const isCodeBlock = (block: unknown): boolean => typeof block === 'string' && block.endsWith(`@${CODE_STYLE}`)
export const mechanicBlockOf = (id: string): string => `mechanic-${id}@${CODE_STYLE}`
export const mechanicIdOf = (block: unknown): string | null => {
  const m = typeof block === 'string' ? /^mechanic-([a-z0-9](?:[a-z0-9-]{0,68}[a-z0-9])?)@code$/.exec(block) : null
  return m ? m[1] : null
}
// The highest score (stars) of a code round with a failed check, a blocker finding or a failed automatic run: below every
// goal, as the old flow capped it (mechanics.js MECH_CAP).
export const CODE_CAP = 2.5

// ---- The records ----

// A score: a total out of 100, stars out of 5 (an older review has only these), and the five categories, each out of 20.
export interface ScoreRecord {
  total?: number
  stars?: number
  cats?: Record<ScoreCat, number>
}
// A helper as Evani.App's own record of its session names it. `model` is "family@major.minor", or "" when Evani.App could
// not read it (then it is never attested). A typed model name is not a value this field takes.
export interface WhoRecord {
  seat: string
  model: string
  provider: string
  attested: boolean
}
export interface BlockVersionRef {
  block: string
  version: string
}

// DESIGN 2.2: one asset in one art style, key "<asset>@<style>".
export interface BlockRecord {
  v: 1
  block: string
  kind: BlockKind
  composite_of: string[]
  live: { version: string; score: ScoreRecord; reference_sha256: string; prompt: { id: string; version: number; sha256: string }; checked_at: string } | null
  local: { version: string; score: ScoreRecord; commit: string; round: string | null } | null
  held: { submission: string; version: string; round: string | null } | null
  claim: { install: string; project: string; column: string; until: string } | null
  flags: BlockFlag[]
}

// DESIGN 2.3: one build of a block, with its picture, stats and review. The record is also the receipt sent online: it
// holds no code and no path on this PC (the files the engine reads are named in the bundle, which is its own shape:
// src/main/commons/artefacts.ts).
//
// `preflight` is the answer of the engine's dry-run pack at the end of the build (Evani.Dev docs/EVANI_COMMONS.md
// "Pack a round"): `code_sha256` is the hash of the round's code. It is not the package's content hash: the package
// also holds the score and the reviewer, which do not exist when the build ends. A dry run that was refused names no
// hash (null). The pack of the reviewed round answers the same `code_sha256`, which is how the two are tied.
export interface RoundBuild {
  commit: string
  merge_base: string
  files: Record<string, string>
  picture_sha256: string
  views_sha256: string[]
  stats: { triangles: number; tier: Tier; linked?: BlockVersionRef[]; left_out?: string[] }
  preflight: { ok: boolean; code_sha256: string | null }
  author: WhoRecord
  // A code item's build (tab 1.5.138): the spec it was built to and its automatic run, as Evani.App held the run's
  // report to the catalogue's marks itself. Such a build draws nothing: `picture_sha256` is the SHA-256 of the run's
  // report (the evidence the review is tied to), there are no views and no triangles, and `preflight.code_sha256` is
  // the hash of the commit's changed files.
  code?: CodeBuild
}
export interface CodeRun {
  pass: boolean
  why: string
  moved_m: number
  boxes_knocked: number
  landed_on_box: boolean
  same_every_time: boolean
}
export interface CodeBuild {
  spec_sha256: string
  run: CodeRun
}
export interface CodeFinding {
  severity: FindingSeverity
  file: string
  line: number
  problem: string
  fix: string
}
export interface CodeCheck {
  id: string
  pass: boolean
  note: string
}
// A code item's review: the findings by file and line, the catalogue's five checks, one line of summary, and whether
// the score was capped (a failed check, a blocker or a failed run).
export interface CodeReview {
  findings: CodeFinding[]
  checks: CodeCheck[]
  summary: string
  capped: boolean
}
export interface RoundReview extends ScoreRecord {
  wrong: string[]
  fixes: string[]
  style_fidelity?: Record<string, unknown> | null
  against: { reference_sha256: string; prompt_id: string; prompt_version: number; picture_sha256: string }
  reviewer: WhoRecord
  at: string
  code?: CodeReview
}
export interface RoundVerdict {
  trusted: boolean
  beats_base: boolean
  why: string
  // Only on a re-base round (kind "rebase"): its score is no lower than the live version's (commonsQuality.ts rebaseVerdict).
  not_lower?: boolean
}
// A re-base round (the owner's card answer, 29 Nov 2026: "Yes, go ahead"; Bible REPO-09; platform/protocol/commonsRebase.ts):
// the same approved look re-packed on the current engine. `live`: the version it re-packs (its id and content hash) and
// that version's round, as its receipt was handed in. `by`: only ever the owner, on his own click in the visible tab.
export const ROUND_KINDS = ['rebase'] as const
export interface RoundRebase {
  live: { version: string; content_hash: string; receipt: RoundRecord }
  by: 'owner'
  at: string
}
// How deep a re-base's carried receipts may go (a re-base of a re-base…), so a record stays bounded.
export const MAX_REBASE_DEPTH = 4
export interface RoundRecord {
  v: 1
  round: string
  block: string
  n: number
  column: string
  install: string
  base: { kind: (typeof BASE_KINDS)[number]; version: string | null; commit: string }
  built_from: BlockVersionRef[]
  build: RoundBuild | null
  review: RoundReview | null
  verdict: RoundVerdict | null
  fold: { commit: string; at: string } | null
  pack: { version: string; content_hash: string; bytes: number; code_sha256: string } | null
  send: { submission: string; state: (typeof SEND_STATES)[number]; reason: string; at: string } | null
  // Only on a round from before the rebuild (the importer's, DESIGN 10): see RoundLegacy.
  legacy?: RoundLegacy
  // Only on a re-base round: its kind, and the live version it re-packs (RoundRebase). Left out: an ordinary round.
  kind?: (typeof ROUND_KINDS)[number]
  rebase?: RoundRebase
}
// A round the old flow made, kept as the old stores had it. Such a round has no build, review or verdict of the new
// kind (the old flow kept no commit, no code hash and no attested reviewer), so it is never folded, packed or sent as
// it is, and it is never a receipt: it is history its block keeps. What the old flow did fold is said in `fold`.
export interface LegacyReview {
  score: ScoreRecord
  model: string
  account: string
  at: string
  note: string
}
export interface RoundLegacy {
  // The old store's own name for it: "<board>|<column>|<round>", or "fold|…" for a fold no board round was found for.
  from: string
  at: string
  // What the old board showed: stars out of 5, and the total and categories when it had them. null: never scored.
  score: ScoreRecord | null
  // The author's own score (the old flow never trusted one).
  self: boolean
  reviewer: { model: string; account: string }
  note: string
  wrong: string[]
  fixes: string[]
  // Every review the old flow had sent back for it, newest first.
  reviews: LegacyReview[]
  // The round's picture in the artefact store, by its SHA-256; null: the picture is missing (the round is kept).
  picture: string | null
  // The reference it was scored against, as the old store named it (a SHA-256 or a path), or empty.
  reference: string
  fold: { commit: string | null; at: string; words: string } | null
  // Tab 1.5.135: what the old board kept of the round's build, when it kept it (as1.js ROUND_POST), so that the owner's
  // Submit can keep a good old round instead of building it again. `commit`: the round's commit, a full id, as the board
  // had it. `author`: the old tab's own record of the helper that made it (authorsend.js authorRec: how it knew, the
  // helper's thread, the helper type it started, and the model it read for it), each "" when the board did not say.
  // Neither is ever guessed: a round whose board kept neither has neither.
  commit?: string
  author?: LegacyAuthor
}
export interface LegacyAuthor {
  src: string
  thread: string
  spec: string
  model: string
}
// The commit a legacy round names as its base: none.
export const NO_COMMIT = '0'.repeat(40)

// DESIGN 2.4: one work slot of a project's Workshop, for one block: the state the machine runs on.
export interface ColumnRun {
  id: string
  round_cap: number // fixed when the run starts: the rounds finished then plus Max rounds
  started_by: StartedBy
  goal: number | null // a total out of 100, fixed when the run starts; null: no goal
  // A Submit run (the owner's Submit, tab 1.5.131): it finishes the column's round, or makes one, and makes no other.
  submit?: true
  // A re-base run (the owner's "Re-pack on the current engine", 29 Nov 2026): one new round that re-packs the live version
  // `live` (its round `round`) on the current engine, never folded, and sent only on the owner's own Send. `at`: his click.
  rebase?: { live: string; round: string; at: string }
}
export interface ColumnTries {
  fails: number // failed tries of the current step (never more than 5)
  resumes: number // idle resumes of the current round (never more than 5)
  fold_waits: number // times the fold had to wait this round
  retry_at: string | null // when the next try after a failure is due
}
export interface ColumnProgress {
  built: boolean
  reviewed: boolean
  good: boolean | null // the verdict: trusted and better; null before the review
  goal_met: boolean
  folded: boolean
  packed: boolean
  sent: boolean
}
export interface ColumnSeat {
  agent: string
  state: SeatState
}
// Evani.App's own record of a brief it gave a seat's helper for one step: the ask a hand-in answers (the hand-in binding,
// 28 Nov 2026; docs/evani-commons.md "A hand-in is taken only for the step Evani.App asked for"). Its own id, made by
// Evani.App when the brief went out (never by a helper); the helper; the step; the column's run and stay then; when; and the
// locked reference and certified prompt version the brief was built from, when known. Only the state machine writes it,
// from the starter's answer that the brief really went to that helper (a start or a wake, never "still at work"); a new
// stay, a new run or another helper in the seat drops it. Local to Evani.App's ledger: never part of a round's receipt.
export interface SeatAsk {
  id: string
  agent: string
  step_id: string
  run: string
  stay: number
  at: string
  reference_sha256?: string
  prompt_version?: number
  // The brief this ask answers stated the close-up crop rule (TOOL-45, 3 Dec 2026): its build hands in close-up evidence.
  // Left out (an ask made before): it need not, so rounds briefed before the rule stay valid.
  closeup?: 1
}
export const ASK_ID_RE = /^ask_[0-9a-f]{32}$/
export const MAX_STAY = 1_000_000_000
// The asks a seat keeps open in one stay: one per try of its step it was briefed for (a retry, the stuck sweep or an idle
// resume briefs it again under the next try), the newest last; the oldest goes when there are more.
export const MAX_SEAT_ASKS = 8
// A round's one final result (4 Dec 2026; docs/evani-commons.md 5.66). Every started round ends in exactly one:
//   submitted  sent to Evani.app (or Evani.app already has this very version), waiting there for the owner's approval
//   withheld   trusted, but it lost to the version in Evani.app's catalogue: the scores and what lost are kept
//   failed     a technical check still failed after the automatic fix-and-retry cycle (MAX_FIXES): the cause and a 5 Whys
//   kept       a re-pack (only the owner's Send hands it in) or a mechanic (it stays in its project)
export const OUTCOME_STATES = ['submitted', 'withheld', 'failed', 'kept'] as const
export type OutcomeState = (typeof OUTCOME_STATES)[number]
// The automatic fixes a round gets after a step has used its tries, before it is recorded as failed (the owner, 4 Dec
// 2026: "Fix it. And then retry. Now, if that was a work, fix it again, and then retry. And if that doesn't work, then do
// 5 why"; the default he confirmed: 3). Waits (credit, limits, a busy engine, the network) never count.
export const MAX_FIXES = 3
export interface RoundOutcome {
  // The round it decides (null: the run ended before any round was made, such as an online check that failed).
  round: string | null
  n: number
  state: OutcomeState
  // A short code: sent, already-live, lost-to-live, not-trusted, tries, idle, merge-conflict, …
  code: string
  // The plain line the column shows.
  words: string
  at: string
  // The round's score and the online version's (null: none), out of 100, when they are known.
  scores?: { round: number | null; live: number | null }
  // What lost (withheld): the reviewer's own words, at most 5.
  lost?: string[]
  // The automatic fixes tried (failed), and the 5 Whys (each "Why …? …", at most 5).
  fixes?: number
  whys?: string[]
}
// The automatic fixes of the column's current round so far, and what each was for (at most MAX_FIXES + 1 causes kept).
export interface ColumnRepair {
  round: string | null
  fixes: number
  causes: { step: WorkStep; code: string; words: string; at: string }[]
  // The round's verdict as it was judged (its reason and both totals out of 100), for its result line at the send.
  judged?: { why: string; round: number | null; live: number | null }
}
export interface ColumnRecord {
  v: 1
  column: string
  block: string
  run: ColumnRun | null
  step: Step
  round: string | null
  n: number
  attempt: number
  tries: ColumnTries
  progress: ColumnProgress | null
  wait: { reason: WaitReason; until: string; words: string } | null
  stop: { by: string; why: string; at: string } | null
  blocked: { code: string; words: string; notified: boolean } | null
  seats: Record<SeatRole, ColumnSeat>
  last_proof: { step: WorkStep; round: string | null; at: string } | null
  touched: string
  // The column's own run settings (tab 1.5.138), set when it is added: the trusted Claude model ("opus", or "opus@5.5")
  // and effort its helpers run on, and the rounds (and goal) each Go runs. Go, Go all and Submit use them.
  settings?: ColumnSettings
  // Who picked `settings` (3 Dec 2026, the review of the Workshop's every-capable-model change): "owner" (his own pick in
  // the tab), "default" (his kept default for new columns), or the agent who added the column. Go all starts a column on
  // a ChatGPT account's or a model provider's model only when the owner picked it himself. Left out (a record from
  // before): not known to be his.
  settings_by?: string
  // The column's stay (the hand-in binding, 28 Nov 2026): a count that goes up whenever its step, its round or its run
  // changes, so an ask made in one stay is never answered in another. Left out (a record from before): 0.
  stay?: number
  // Each seat's open asks in this stay (SeatAsk; all for the helper the seat names, one per step id, the newest last, at most
  // MAX_SEAT_ASKS). Left out: none, so no hand-in can be taken until a brief goes out.
  asks?: Partial<Record<SeatRole, SeatAsk[]>>
  // The newest round's one final result (RoundOutcome). Left out: not decided yet (a record from before, or a round at work).
  outcome?: RoundOutcome
  // The current round's automatic fixes (ColumnRepair). Left out: none yet.
  repair?: ColumnRepair
  // The column's root-cause repairs (ColumnRootRepair, 7 Dec 2026). Left out: none yet.
  root?: ColumnRootRepair
}
// ---- Root-cause repair (7 Dec 2026; the owner's confirmed brief "Auto root-cause repair for failed builds") ----
// His words: "if a build fails start an automatic helper to repair ... if it fails, then fix the reason it fails. Like,
// actually fix that. Fix the root-cause. Go just try again. You'll get the same response." A step that fails the same way
// every time (a deterministic class) is not tried again unchanged: a repair helper gets the failure chain, fixes the cause
// in the column's own project, and the step runs again. MAX_ROOT_REPAIRS per column and class (his default: 2), then
// "Needs you" with the cause it found and an error report.
export const MAX_ROOT_REPAIRS = 2
// The deterministic failure classes (src/shared/commonsRootRepair.ts classifyFailure says which failure is which).
export const ROOT_CLASSES = ['brief-too-long', 'blocks-mismatch', 'no-proof', 'start-failed', 'check-failed', 'command-failed', 'helper-failed'] as const
export type RootClass = (typeof ROOT_CLASSES)[number]
// engine: the cause is in the column's own project (the blocks' code), where the repair helper works (branch, test, merge);
// app: the cause is in Evani.App itself, which a repair helper never edits: it is reported, not repaired.
export const ROOT_WHERE = ['engine', 'app'] as const
export type RootWhere = (typeof ROOT_WHERE)[number]
export const ROOT_OUTCOMES = ['fixed', 'failed', 'empty', 'app', 'not-started', 'capped'] as const
export type RootOutcome = (typeof ROOT_OUTCOMES)[number]
export interface RootFailure {
  step: WorkStep
  code: string
  words: string
  round: string | null
  at: string
}
export interface RootActive {
  // The repair's own id ("<class>-<k>-<n>"), one per repair.
  id: string
  cls: RootClass
  where: RootWhere
  // The failure it is for: the step, its code and words, the round (and its number) it failed in.
  step: WorkStep
  code: string
  words: string
  round: string | null
  n: number
  // Who asked: Evani.App by itself (auto) or the owner's Resolve (owner).
  by: 'auto' | 'owner'
  at: string
  // asked: its start is owed (Hold all, a restart); waiting: no room for its helper yet (`wait`, `until`: the real reason,
  // said once, never a counted try); working: its helper (`agent`) is at work.
  state: 'asked' | 'waiting' | 'working'
  agent: string
  wait?: string
  until?: string
}
export interface RootLast {
  id: string
  cls: RootClass
  outcome: RootOutcome
  // The cause it found (or why there is none), and what it did, in plain lines.
  cause: string
  words: string
  at: string
  // The fix's commit in the column's project, when it made one.
  commit?: string
}
export interface ColumnRootRepair {
  // Repairs started per class on this column (never above MAX_ROOT_REPAIRS; the owner's Go or Resolve starts it again).
  tries: Partial<Record<RootClass, number>>
  // The newest failed try that was not repaired: the same failure again is deterministic ("You'll get the same response").
  seen: RootFailure | null
  active: RootActive | null
  last: RootLast | null
}
export interface ColumnSettings {
  model: string
  // The Reviewer's own model (tab 1.5.152, the draft column's card: the owner picks the Designer and the Reviewer
  // separately). Left out: the Reviewer runs on `model`, as before.
  reviewer_model?: string
  effort: Effort
  max_rounds: number
  // Left out: the Go's own goal; null: no goal.
  goal?: number | null
}

// DESIGN 8.3: Hold all and the stops. Only the owner's own lift clears a hold; nothing here expires by itself.
export interface GateRecord {
  v: 1
  hold: { on: boolean; by: string; why: string; at: string }
  stops: Record<string, { by: string; why: string; at: string }>
  // The columns the owner's own Submit lets go on while Hold all is on, each until its round is finished. Hold all stays
  // on for every other column; setting Hold all again, lifting it or stopping the column ends a pass.
  // The orchestrator's Submit with the owner's own words, verified against his messages (tab 1.5.132), is such a go too:
  // its entry names the orchestrator and carries his words (`owner_words`).
  passes?: Record<string, { by: string; why: string; at: string; owner_words?: { quote: string; at: string } }>
}

// DESIGN 2.5: one line of the log. `words` is the plain sentence a card shows.
export interface EventRecord {
  at: string
  seq: number
  who: string
  column?: string
  round?: string
  step_id?: string
  type: EventType
  data: Record<string, unknown>
  words: string
}

// ---- Formats ----

// "<asset>@<style>": the website's item key (platform/protocol/commons.ts ASSET_KEY_RE and STYLE_RE).
export const BLOCK_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?@[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
export const ROUND_ID_RE = /^r_[0-9A-HJKMNP-TV-Z]{26}$/
export const RUN_ID_RE = /^run_[0-9A-HJKMNP-TV-Z]{26}$/
// "<project id>:<n>".
export const COLUMN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}:[1-9][0-9]{0,5}$/
const SHA_RE = /^[0-9a-f]{64}$/
const HASH12_RE = /^[0-9a-f]{12}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/
const SUBMISSION_RE = /^cs_[A-Za-z0-9_-]{8,40}$/
const ID_RE = /^[A-Za-z0-9._:-]{1,100}$/
const SEAT_RE = /^[A-Za-z0-9._:@-]{0,100}$/
const MODEL_RE = /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/
const PROVIDER_RE = /^[a-z0-9-]{0,30}$/
const CODE_RE = /^[a-z][a-z0-9-]{0,39}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
// Who did something. In the log: the DESIGN's list plus the orchestrator (its `cmd lift` naming the owner's words) and
// the migration. On a hold or a stop: the owner, the orchestrator, a rule, the machine or a named helper, so a card can
// always say who it really was (the fault F-01: "stopped by Chris" on columns he never stopped).
const HELPER_RE = /^helper:[A-Za-z0-9._:@-]{1,100}$/
const EVENT_WHO = ['owner', 'orchestrator', 'machine', 'starter', 'handin', 'sync', 'repair', 'migrate']
const GATE_WHO = ['owner', 'orchestrator', 'rule', 'machine']
const CONTROL_RE = /[\u0000-\u001f\u007f]/

type Problem = string | null
type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi
const isNum = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
const isStr = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v)
const oneOf = (v: unknown, words: readonly string[]): boolean => typeof v === 'string' && words.includes(v)
// One plain line: some text, no line breaks or control characters.
const isLine = (v: unknown, max: number, min = 1): v is string => typeof v === 'string' && v.length >= min && v.length <= max && !CONTROL_RE.test(v)
const isIso = (v: unknown): v is string => {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return false
  const t = new Date(v)
  return Number.isFinite(t.getTime()) && t.toISOString().slice(0, 19) === v.slice(0, 19)
}
const isWho = (v: unknown, plain: readonly string[]): v is string => typeof v === 'string' && (plain.includes(v) || HELPER_RE.test(v))
const p = (at: string, key: string): string => (at ? `${at}.${key}` : key)
const quote = (s: string): string => `“${s.slice(0, 60)}”`

// The fields an object may have: every `need` one, and any `may` one. An unknown or a missing field is named with its path.
function fields(o: Obj, at: string, need: readonly string[], may: readonly string[] = []): Problem {
  for (const k of Object.keys(o)) if (!need.includes(k) && !may.includes(k)) return `${p(at, k)} is a field this record cannot have`
  for (const k of need) if (o[k] === undefined) return `${p(at, k)} is missing`
  return null
}

// The score fields of an object (a score, or a review, which carries them beside its other fields).
function scoreFieldsProblem(o: Obj, at: string): Problem {
  if (o.total === undefined && o.stars === undefined) return `${at} needs a total or stars`
  if (o.total !== undefined && !isNum(o.total, 0, 100)) return `${p(at, 'total')} must be a number from 0 to 100`
  if (o.stars !== undefined && !isNum(o.stars, 0, 5)) return `${p(at, 'stars')} must be a number from 0 to 5`
  if (o.cats !== undefined) {
    const c = p(at, 'cats')
    if (!isObj(o.cats)) return `${c} must hold the five category scores`
    const bad = fields(o.cats, c, SCORE_CATS)
    if (bad) return bad
    for (const k of SCORE_CATS) if (!isNum(o.cats[k], 0, 20)) return `${p(c, k)} must be a number from 0 to 20`
  }
  return null
}
function scoreProblem(v: unknown, at: string): Problem {
  if (!isObj(v)) return `${at} must be a score`
  return fields(v, at, [], ['total', 'stars', 'cats']) ?? scoreFieldsProblem(v, at)
}
function whoProblem(v: unknown, at: string): Problem {
  if (!isObj(v)) return `${at} must say who it was (seat, model, provider, attested)`
  const bad = fields(v, at, ['seat', 'model', 'provider', 'attested'])
  if (bad) return bad
  if (!isStr(v.seat, SEAT_RE)) return `${p(at, 'seat')} must be a helper id`
  if (v.model !== '' && !isStr(v.model, MODEL_RE)) return `${p(at, 'model')} must be Evani.App’s own reading of the session, “family@major.minor” (or empty when it is not known)`
  if (!isStr(v.provider, PROVIDER_RE)) return `${p(at, 'provider')} must be a provider’s short name`
  if (typeof v.attested !== 'boolean') return `${p(at, 'attested')} must be true or false`
  if (v.attested && v.model === '') return `${p(at, 'attested')} cannot be true without a model`
  return null
}
// A list of { block, version }, each block once.
function refsProblem(v: unknown, at: string, self: string | null): Problem {
  if (!Array.isArray(v) || v.length > 500) return `${at} must be a list of blocks and their versions`
  const seen = new Set<string>()
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i]
    const here = p(at, String(i))
    if (!isObj(e)) return `${here} must be a block and its version`
    const bad = fields(e, here, ['block', 'version'])
    if (bad) return bad
    if (!isStr(e.block, BLOCK_RE)) return `${p(here, 'block')} must be a block key (“<asset>@<style>”)`
    if (!isStr(e.version, HASH12_RE)) return `${p(here, 'version')} must be a version id (12 hex digits)`
    if (e.block === self) return `${at} names the block itself`
    if (seen.has(e.block)) return `${at} names ${quote(e.block)} twice`
    seen.add(e.block)
  }
  return null
}
// A list of block keys, each once.
function blocksProblem(v: unknown, at: string, self: string | null): Problem {
  if (!Array.isArray(v) || v.length > 500 || !v.every((b) => isStr(b, BLOCK_RE))) return `${at} must list block keys (“<asset>@<style>”)`
  if (self !== null && v.includes(self)) return `${at} names the block itself`
  const twice = v.find((b, i) => v.indexOf(b) !== i)
  return twice === undefined ? null : `${at} names ${quote(String(twice))} twice`
}
function linesProblem(v: unknown, at: string): Problem {
  return Array.isArray(v) && v.length <= 100 && v.every((s) => typeof s === 'string' && s.length >= 1 && s.length <= 2000) ? null : `${at} must be a list of text lines`
}
const VERSION_WORDS = 'must be a version id (12 hex digits)'
const COMMIT_WORDS = 'must be a commit id (40 hex digits)'
const SHA_WORDS = 'must be a SHA-256 (64 hex digits)'
const TIME_WORDS = 'must be a time (ISO, UTC)'
const ROUND_WORDS = 'must be a round id'
const BLOCK_WORDS = 'must be a block key (“<asset>@<style>”)'
const COLUMN_WORDS = 'must be a column id (“<project id>:<number>”)'

// ---- A block ----

// Who holds a block (a block record's `claim`, and the lease the website keeps: its step W-3): the install, the project
// and its column, and until when.
export function claimProblem(c: unknown): Problem {
  if (!isObj(c)) return 'claim must say who holds the block or be null'
  const f = fields(c, 'claim', ['install', 'project', 'column', 'until'])
  if (f) return f
  if (!isStr(c.install, ID_RE)) return 'claim.install must be an install id'
  if (!isStr(c.project, ID_RE)) return 'claim.project must be a project id'
  if (!isStr(c.column, COLUMN_ID_RE)) return `claim.column ${COLUMN_WORDS}`
  if (!isIso(c.until)) return `claim.until ${TIME_WORDS}`
  return null
}

export function blockProblem(v: unknown): Problem {
  if (!isObj(v)) return 'this is not a block record (an object is needed)'
  const bad = fields(v, '', ['v', 'block', 'kind', 'composite_of', 'live', 'local', 'held', 'claim', 'flags'])
  if (bad) return bad
  if (v.v !== 1) return 'v must be 1'
  if (!isStr(v.block, BLOCK_RE)) return `block ${BLOCK_WORDS}`
  if (!oneOf(v.kind, BLOCK_KINDS)) return `kind must be one of ${BLOCK_KINDS.join(', ')}`
  const parts = blocksProblem(v.composite_of, 'composite_of', v.block)
  if (parts) return parts
  if (v.live !== null) {
    const l = v.live
    if (!isObj(l)) return 'live must be the live version or null'
    const f = fields(l, 'live', ['version', 'score', 'reference_sha256', 'prompt', 'checked_at'])
    if (f) return f
    if (!isStr(l.version, HASH12_RE)) return `live.version ${VERSION_WORDS}`
    const s = scoreProblem(l.score, 'live.score')
    if (s) return s
    if (!isStr(l.reference_sha256, SHA_RE)) return `live.reference_sha256 ${SHA_WORDS}`
    if (!isObj(l.prompt)) return 'live.prompt must be the certified prompt (id, version, sha256)'
    const pf = fields(l.prompt, 'live.prompt', ['id', 'version', 'sha256'])
    if (pf) return pf
    if (l.prompt.id !== `${v.block}/prompt`) return `live.prompt.id must be this block’s own (${quote(`${v.block}/prompt`)})`
    if (!isInt(l.prompt.version, 1, 1_000_000)) return 'live.prompt.version must be a whole number, 1 or more'
    if (!isStr(l.prompt.sha256, SHA_RE)) return `live.prompt.sha256 ${SHA_WORDS}`
    if (!isIso(l.checked_at)) return `live.checked_at ${TIME_WORDS}`
  }
  if (v.local !== null) {
    const l = v.local
    if (!isObj(l)) return 'local must be the local version or null'
    const f = fields(l, 'local', ['version', 'score', 'commit', 'round'])
    if (f) return f
    if (!isStr(l.version, HASH12_RE)) return `local.version ${VERSION_WORDS}`
    const s = scoreProblem(l.score, 'local.score')
    if (s) return s
    if (!isStr(l.commit, COMMIT_RE)) return `local.commit ${COMMIT_WORDS}`
    if (l.round !== null && !isStr(l.round, ROUND_ID_RE)) return `local.round ${ROUND_WORDS} or null`
  }
  if (v.held !== null) {
    const h = v.held
    if (!isObj(h)) return 'held must be the version waiting for approval or null'
    const f = fields(h, 'held', ['submission', 'version', 'round'])
    if (f) return f
    if (!isStr(h.submission, SUBMISSION_RE)) return 'held.submission must be a submission id (cs_…)'
    if (!isStr(h.version, HASH12_RE)) return `held.version ${VERSION_WORDS}`
    if (h.round !== null && !isStr(h.round, ROUND_ID_RE)) return `held.round ${ROUND_WORDS} or null`
  }
  if (v.claim !== null) {
    const c = claimProblem(v.claim)
    if (c) return c
  }
  if (!Array.isArray(v.flags)) return 'flags must be a list'
  for (const f of v.flags as unknown[]) if (!oneOf(f, BLOCK_FLAGS)) return `flags has a flag it cannot have (${quote(String(f))})`
  const twice = (v.flags as string[]).find((f, i, all) => all.indexOf(f) !== i)
  if (twice !== undefined) return `flags names ${quote(twice)} twice`
  return null
}

// ---- A round ----

// A code item's build: the spec it was built to, and its automatic run as Evani.App read it.
function codeBuildProblem(v: unknown): Problem {
  if (!isObj(v)) return 'build.code must be the spec and the automatic run'
  const f = fields(v, 'build.code', ['spec_sha256', 'run'])
  if (f) return f
  if (!isStr(v.spec_sha256, SHA_RE)) return `build.code.spec_sha256 ${SHA_WORDS}`
  const r = v.run
  if (!isObj(r)) return 'build.code.run must be the automatic run'
  const rf = fields(r, 'build.code.run', ['pass', 'why', 'moved_m', 'boxes_knocked', 'landed_on_box', 'same_every_time'])
  if (rf) return rf
  for (const k of ['pass', 'landed_on_box', 'same_every_time']) if (typeof r[k] !== 'boolean') return `build.code.run.${k} must be true or false`
  if (!isLine(r.why, 600, 0)) return 'build.code.run.why must be one plain line (or empty)'
  if (!isNum(r.moved_m, 0, 1_000_000)) return 'build.code.run.moved_m must be a distance in metres, 0 or more'
  if (!isInt(r.boxes_knocked, 0, 100_000)) return 'build.code.run.boxes_knocked must be a whole number, 0 or more'
  if (r.pass === true && r.why !== '') return 'build.code.run.why must be empty when the run passed'
  return null
}
// A code item's review: findings, checks, a summary and the cap.
function codeReviewProblem(v: unknown): Problem {
  if (!isObj(v)) return 'review.code must be the code review (findings, checks, summary, capped)'
  const f = fields(v, 'review.code', ['findings', 'checks', 'summary', 'capped'])
  if (f) return f
  if (!Array.isArray(v.findings) || v.findings.length > 30) return 'review.code.findings must be a list of up to 30 findings'
  for (let i = 0; i < v.findings.length; i++) {
    const x: unknown = v.findings[i]
    const at = `review.code.findings.${i}`
    if (!isObj(x)) return `${at} must be a finding`
    const ff = fields(x, at, ['severity', 'file', 'line', 'problem', 'fix'])
    if (ff) return ff
    if (!oneOf(x.severity, FINDING_SEVERITIES)) return `${at}.severity must be one of ${FINDING_SEVERITIES.join(', ')}`
    if (!isLine(x.file, 160) || x.file.includes('\\') || x.file.startsWith('/') || /^[A-Za-z]:/.test(x.file)) return `${at}.file must be the file’s path in the repository`
    if (!isInt(x.line, 0, 10_000_000)) return `${at}.line must be a whole number (0: the whole file)`
    if (!isLine(x.problem, 300)) return `${at}.problem must be one plain line`
    if (!isLine(x.fix, 300, 0)) return `${at}.fix must be one plain line (or empty)`
  }
  if (!Array.isArray(v.checks) || v.checks.length < 1 || v.checks.length > 20) return 'review.code.checks must list the catalogue’s checks'
  const seen = new Set<string>()
  for (let i = 0; i < v.checks.length; i++) {
    const x: unknown = v.checks[i]
    const at = `review.code.checks.${i}`
    if (!isObj(x)) return `${at} must be a check`
    const cf = fields(x, at, ['id', 'pass', 'note'])
    if (cf) return cf
    if (!isStr(x.id, CODE_RE)) return `${at}.id must be the check’s id`
    if (seen.has(x.id)) return `review.code.checks names ${quote(x.id)} twice`
    seen.add(x.id)
    if (typeof x.pass !== 'boolean') return `${at}.pass must be true or false`
    if (!isLine(x.note, 240, 0)) return `${at}.note must be one plain line (or empty)`
  }
  if (!isLine(v.summary, 300, 0)) return 'review.code.summary must be one plain line (or empty)'
  if (typeof v.capped !== 'boolean') return 'review.code.capped must be true or false'
  return null
}

function buildProblem(b: unknown): Problem {
  if (!isObj(b)) return 'build must be the build or null'
  const f = fields(b, 'build', ['commit', 'merge_base', 'files', 'picture_sha256', 'views_sha256', 'stats', 'preflight', 'author'], ['code'])
  if (f) return f
  if (b.code !== undefined) {
    const c = codeBuildProblem(b.code)
    if (c) return c
  }
  if (!isStr(b.commit, COMMIT_RE)) return `build.commit ${COMMIT_WORDS}`
  if (!isStr(b.merge_base, COMMIT_RE)) return `build.merge_base ${COMMIT_WORDS}`
  if (!isObj(b.files) || Object.keys(b.files).length > 5000) return 'build.files must map each changed path to its git blob id'
  for (const [path, blob] of Object.entries(b.files)) {
    if (!path || path.length > 300 || CONTROL_RE.test(path) || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').some((s) => s === '' || s === '.' || s === '..')) return `build.files has a path it cannot have (${quote(path)})`
    if (!isStr(blob, COMMIT_RE)) return `build.files: ${quote(path)} must name a git blob id (40 hex digits)`
  }
  if (!isStr(b.picture_sha256, SHA_RE)) return `build.picture_sha256 ${SHA_WORDS}`
  if (!Array.isArray(b.views_sha256) || b.views_sha256.length > 16 || !b.views_sha256.every((s) => isStr(s, SHA_RE))) return 'build.views_sha256 must be a list of SHA-256s (64 hex digits each)'
  const s = b.stats
  if (!isObj(s)) return 'build.stats must be the build’s stats'
  const sf = fields(s, 'build.stats', ['triangles', 'tier'], ['linked', 'left_out'])
  if (sf) return sf
  if (!isInt(s.triangles, 0, 1_000_000_000)) return 'build.stats.triangles must be a whole number, 0 or more'
  if (!oneOf(s.tier, TIERS)) return `build.stats.tier must be one of ${TIERS.join(', ')}`
  if (s.linked !== undefined) {
    const l = refsProblem(s.linked, 'build.stats.linked', null)
    if (l) return l
  }
  if (s.left_out !== undefined) {
    const l = blocksProblem(s.left_out, 'build.stats.left_out', null)
    if (l) return l
  }
  const pre = b.preflight
  if (!isObj(pre)) return 'build.preflight must be the dry-run pack’s answer'
  const pf = fields(pre, 'build.preflight', ['ok', 'code_sha256'])
  if (pf) return pf
  if (typeof pre.ok !== 'boolean') return 'build.preflight.ok must be true or false'
  if (pre.ok ? !isStr(pre.code_sha256, SHA_RE) : pre.code_sha256 !== null) return pre.ok ? `build.preflight.code_sha256 ${SHA_WORDS}: the dry run’s hash of the round’s code` : 'build.preflight.code_sha256 must be null when the dry run was refused (it names no code hash)'
  return whoProblem(b.author, 'build.author')
}

function reviewProblem(r: unknown, block: string): Problem {
  if (!isObj(r)) return 'review must be the review or null'
  const f = fields(r, 'review', ['wrong', 'fixes', 'against', 'reviewer', 'at'], ['total', 'stars', 'cats', 'style_fidelity', 'code'])
  if (f) return f
  if (r.code !== undefined) {
    const c = codeReviewProblem(r.code)
    if (c) return c
  }
  const s = scoreFieldsProblem(r, 'review')
  if (s) return s
  const w = linesProblem(r.wrong, 'review.wrong') ?? linesProblem(r.fixes, 'review.fixes')
  if (w) return w
  if (r.style_fidelity !== undefined && r.style_fidelity !== null && !isObj(r.style_fidelity)) return 'review.style_fidelity must be an object or null'
  const a = r.against
  if (!isObj(a)) return 'review.against must say what the round was scored against'
  const af = fields(a, 'review.against', ['reference_sha256', 'prompt_id', 'prompt_version', 'picture_sha256'])
  if (af) return af
  if (!isStr(a.reference_sha256, SHA_RE)) return `review.against.reference_sha256 ${SHA_WORDS}`
  if (a.prompt_id !== `${block}/prompt`) return `review.against.prompt_id must be this block’s own (${quote(`${block}/prompt`)})`
  if (!isInt(a.prompt_version, 1, 1_000_000)) return 'review.against.prompt_version must be a whole number, 1 or more'
  if (!isStr(a.picture_sha256, SHA_RE)) return `review.against.picture_sha256 ${SHA_WORDS}`
  const who = whoProblem(r.reviewer, 'review.reviewer')
  if (who) return who
  return isIso(r.at) ? null : `review.at ${TIME_WORDS}`
}

const LEGACY_FROM_RE = /^[A-Za-z0-9][A-Za-z0-9._:|-]{0,199}$/
const NAME_RE = /^[A-Za-z0-9._:@ -]{0,80}$/
// How the old tab knew a round's author (authorsend.js amClean).
export const LEGACY_AUTHOR_SRCS: readonly string[] = ['tab', 'app', 'outside', 'older']
function legacyProblem(l: unknown): Problem {
  if (!isObj(l)) return 'legacy must be what the old flow knew of the round'
  const f = fields(l, 'legacy', ['from', 'at', 'score', 'self', 'reviewer', 'note', 'wrong', 'fixes', 'reviews', 'picture', 'reference', 'fold'], ['commit', 'author'])
  if (f) return f
  if (l.commit !== undefined && !isStr(l.commit, COMMIT_RE)) return `legacy.commit ${COMMIT_WORDS}, or left out when the old board kept none`
  if (l.author !== undefined) {
    const a = l.author
    if (!isObj(a)) return 'legacy.author must be the old tab’s record of the round’s author, or left out'
    const bad = fields(a, 'legacy.author', ['src', 'thread', 'spec', 'model'])
    if (bad) return bad
    if (!LEGACY_AUTHOR_SRCS.includes(a.src as string)) return `legacy.author.src must be one of ${LEGACY_AUTHOR_SRCS.join(', ')}`
    if (!isStr(a.thread, SEAT_RE)) return 'legacy.author.thread must be a helper id (or empty)'
    if (!isLine(a.spec, 160, 0)) return 'legacy.author.spec must be one plain line (or empty)'
    if (!isStr(a.model, NAME_RE)) return 'legacy.author.model must be the model the old tab read, as it wrote it (or empty)'
  }
  if (!isStr(l.from, LEGACY_FROM_RE)) return 'legacy.from must be the old store’s own name for the round'
  if (!isIso(l.at)) return `legacy.at ${TIME_WORDS}`
  if (l.score !== null) {
    const s = scoreProblem(l.score, 'legacy.score')
    if (s) return s
  }
  if (typeof l.self !== 'boolean') return 'legacy.self must be true or false'
  const who = (v: unknown, at: string): Problem => {
    if (!isObj(v)) return `${at} must name a model and an account (each may be empty)`
    return isStr(v.model, NAME_RE) && isStr(v.account, NAME_RE) ? null : `${at} must name a model and an account (each may be empty)`
  }
  if (!isObj(l.reviewer)) return 'legacy.reviewer must name a model and an account (each may be empty)'
  const rf = fields(l.reviewer, 'legacy.reviewer', ['model', 'account']) ?? who(l.reviewer, 'legacy.reviewer')
  if (rf) return rf
  if (!isLine(l.note, 4000, 0)) return 'legacy.note must be one plain line (or empty)'
  const w = linesProblem(l.wrong, 'legacy.wrong') ?? linesProblem(l.fixes, 'legacy.fixes')
  if (w) return w
  if (!Array.isArray(l.reviews) || l.reviews.length > 50) return 'legacy.reviews must be a list of the reviews sent back'
  for (let i = 0; i < l.reviews.length; i++) {
    const r: unknown = l.reviews[i]
    const here = `legacy.reviews.${i}`
    if (!isObj(r)) return `${here} must be a review`
    const bad = fields(r, here, ['score', 'model', 'account', 'at', 'note']) ?? scoreProblem(r.score, `${here}.score`) ?? who(r, here)
    if (bad) return bad
    if (!isIso(r.at)) return `${here}.at ${TIME_WORDS}`
    if (!isLine(r.note, 4000, 0)) return `${here}.note must be one plain line (or empty)`
  }
  if (l.picture !== null && !isStr(l.picture, SHA_RE)) return `legacy.picture ${SHA_WORDS}, or null when the picture is missing`
  if (!isLine(l.reference, 400, 0)) return 'legacy.reference must be one plain line (or empty)'
  if (l.fold !== null) {
    const d = l.fold
    if (!isObj(d)) return 'legacy.fold must be the old flow’s fold or null'
    const bad = fields(d, 'legacy.fold', ['commit', 'at', 'words'])
    if (bad) return bad
    if (d.commit !== null && !isStr(d.commit, COMMIT_RE)) return `legacy.fold.commit ${COMMIT_WORDS}, or null when only a note of the fold was found`
    if (!isIso(d.at)) return `legacy.fold.at ${TIME_WORDS}`
    if (!isLine(d.words, 400)) return 'legacy.fold.words must be one plain line'
  }
  return null
}

// A re-base round's `rebase` (RoundRebase), read at `depth` (its carried receipt is read one deeper).
function rebaseProblem(v: Obj, depth: number): Problem {
  if (v.kind !== 'rebase') return v.kind === undefined ? 'rebase is only on a re-base round (kind “rebase”)' : `kind must be one of ${ROUND_KINDS.join(', ')}, or left out`
  const x = v.rebase
  if (!isObj(x)) return 'a re-base round names the live version it re-packs (rebase)'
  const f = fields(x, 'rebase', ['live', 'by', 'at'])
  if (f) return f
  if (x.by !== 'owner') return 'rebase.by must be the owner: only his own click starts a re-base'
  if (!isIso(x.at)) return `rebase.at ${TIME_WORDS}`
  const l = x.live
  if (!isObj(l)) return 'rebase.live must be the live version and its round’s receipt'
  const lf = fields(l, 'rebase.live', ['version', 'content_hash', 'receipt'])
  if (lf) return lf
  if (!isStr(l.version, HASH12_RE)) return `rebase.live.version ${VERSION_WORDS}`
  if (!isStr(l.content_hash, CONTENT_HASH_RE) || l.version !== l.content_hash.slice(7, 19)) return 'rebase.live.content_hash must be “sha256:” and 64 hex digits, its first 12 the live version id'
  if (depth >= MAX_REBASE_DEPTH) return 'a re-base carries too many re-bases inside it: re-pack it from a version made by an ordinary round'
  const inner = roundProblemAt(l.receipt, depth + 1)
  if (inner) return `rebase.live.receipt: ${inner}`
  const r = l.receipt as RoundRecord
  if (r.block !== v.block) return 'rebase.live.receipt is of another block'
  if (r.round === v.round) return 'a re-base round is a round of its own, never the live round itself'
  if (r.pack === null || r.pack.content_hash !== l.content_hash) return 'rebase.live.receipt is not the round that was packed as the live version'
  if (r.send === null || r.send.state !== 'live') return 'rebase.live.receipt is not a round whose hand-in is live on Evani.app: only an approved version is re-packed'
  const base = v.base as RoundRecord['base']
  if (!isObj(base) || base.kind !== 'live' || base.version !== l.version) return 'a re-base round starts from the live version it re-packs (base.kind “live”, base.version its id)'
  return null
}

export function roundProblem(v: unknown): Problem {
  return roundProblemAt(v, 0)
}
function roundProblemAt(v: unknown, depth: number): Problem {
  if (!isObj(v)) return 'this is not a round record (an object is needed)'
  // The paths of a round's scratch files are the bundle's, never the record's.
  if (Object.hasOwn(v, 'paths')) return 'paths is not a field of a round record: the files’ names are in the bundle the engine reads'
  const bad = fields(v, '', ['v', 'round', 'block', 'n', 'column', 'install', 'base', 'built_from', 'build', 'review', 'verdict', 'fold', 'pack', 'send'], ['legacy', 'kind', 'rebase'])
  if (bad) return bad
  const rebased = v.kind !== undefined || v.rebase !== undefined
  if (rebased && v.legacy !== undefined) return 'a round from before the rebuild (legacy) is never a re-base'
  if (v.legacy !== undefined) {
    const l = legacyProblem(v.legacy)
    if (l) return l
    // A round from before the rebuild is history: it holds what the old flow knew and nothing of the new kind.
    for (const k of ['build', 'review', 'verdict', 'fold', 'pack', 'send'] as const) if (v[k] !== null) return `a round from before the rebuild (legacy) has no ${k}: it is kept as the old flow left it, and is never folded, packed or sent as it is`
    const b = v.base
    if (!isObj(b) || b.kind !== 'none' || b.version !== null || b.commit !== NO_COMMIT || !Array.isArray(v.built_from) || v.built_from.length > 0) return 'a round from before the rebuild (legacy) names no base and no blocks it was built from: the old flow kept neither'
  }
  if (v.v !== 1) return 'v must be 1'
  if (!isStr(v.round, ROUND_ID_RE)) return `round ${ROUND_WORDS}`
  if (!isStr(v.block, BLOCK_RE)) return `block ${BLOCK_WORDS}`
  if (!isInt(v.n, 1, 100_000)) return 'n must be a whole number, 1 or more'
  if (!isStr(v.column, COLUMN_ID_RE)) return `column ${COLUMN_WORDS}`
  if (!isStr(v.install, ID_RE)) return 'install must be an install id'
  const base = v.base
  if (!isObj(base)) return 'base must say what the round started from'
  const bf = fields(base, 'base', ['kind', 'version', 'commit'])
  if (bf) return bf
  if (!oneOf(base.kind, BASE_KINDS)) return `base.kind must be one of ${BASE_KINDS.join(', ')}`
  if (base.kind === 'none' ? base.version !== null : !isStr(base.version, HASH12_RE)) return base.kind === 'none' ? 'base.version must be null when the round started from nothing' : `base.version ${VERSION_WORDS}`
  if (!isStr(base.commit, COMMIT_RE)) return `base.commit ${COMMIT_WORDS}`
  const from = refsProblem(v.built_from, 'built_from', v.block)
  if (from) return from
  if (v.build !== null) {
    const b = buildProblem(v.build)
    if (b) return b
  }
  if (v.review !== null) {
    const r = reviewProblem(v.review, v.block)
    if (r) return r
  }
  if (v.verdict !== null) {
    const d = v.verdict
    if (!isObj(d)) return 'verdict must be the verdict or null'
    const f = fields(d, 'verdict', ['trusted', 'beats_base', 'why'], ['not_lower'])
    if (f) return f
    if (typeof d.trusted !== 'boolean') return 'verdict.trusted must be true or false'
    if (typeof d.beats_base !== 'boolean') return 'verdict.beats_base must be true or false'
    if (!isLine(d.why, 400)) return 'verdict.why must be one plain line'
    // A re-base is never a win: its verdict says so, and says whether it scores no lower than live; no other verdict does.
    if (rebased && (d.beats_base !== false || typeof d.not_lower !== 'boolean')) return 'a re-base round’s verdict never beats the live version (beats_base false) and says whether it scores no lower (not_lower)'
    if (!rebased && d.not_lower !== undefined) return 'verdict.not_lower is only on a re-base round'
  }
  if (rebased) {
    const rb = rebaseProblem(v, depth)
    if (rb) return rb
    if (isCodeBlock(v.block)) return 'a code item is never re-based: it stays in its project'
  }
  if (v.fold !== null) {
    const d = v.fold
    if (!isObj(d)) return 'fold must be the fold or null'
    const f = fields(d, 'fold', ['commit', 'at'])
    if (f) return f
    if (!isStr(d.commit, COMMIT_RE)) return `fold.commit ${COMMIT_WORDS}`
    if (!isIso(d.at)) return `fold.at ${TIME_WORDS}`
  }
  if (v.pack !== null) {
    const d = v.pack
    if (!isObj(d)) return 'pack must be the package or null'
    const f = fields(d, 'pack', ['version', 'content_hash', 'bytes', 'code_sha256'])
    if (f) return f
    if (!isStr(d.version, HASH12_RE)) return `pack.version ${VERSION_WORDS}`
    if (!isStr(d.content_hash, CONTENT_HASH_RE)) return 'pack.content_hash must be “sha256:” and 64 hex digits'
    if (!isInt(d.bytes, 1, 1_000_000_000)) return 'pack.bytes must be a whole number, 1 or more'
    if (d.version !== d.content_hash.slice(7, 19)) return 'pack.version must be the first 12 digits of its content hash'
    if (!isStr(d.code_sha256, SHA_RE)) return `pack.code_sha256 ${SHA_WORDS}: the pack’s hash of the round’s code`
  }
  if (v.send !== null) {
    const d = v.send
    if (!isObj(d)) return 'send must be the hand-in or null'
    const f = fields(d, 'send', ['submission', 'state', 'reason', 'at'])
    if (f) return f
    if (!isStr(d.submission, SUBMISSION_RE)) return 'send.submission must be a submission id (cs_…)'
    if (!oneOf(d.state, SEND_STATES)) return `send.state must be one of ${SEND_STATES.join(', ')}`
    if (!isLine(d.reason, 600, 0)) return 'send.reason must be one plain line (or empty)'
    if (!isIso(d.at)) return `send.at ${TIME_WORDS}`
  }
  // A round's life has one order: nothing later is there without what it rests on.
  const build = v.build as RoundBuild | null
  const verdict = v.verdict as RoundVerdict | null
  const pack = v.pack as RoundRecord['pack']
  if (v.review !== null && build === null) return 'a round with a review needs its build'
  if (v.review !== null && build !== null && !build.preflight.ok) return 'a reviewed round needs a build whose preflight passed (build.preflight.ok)'
  if (verdict !== null && v.review === null) return 'a round with a verdict needs its review'
  // Rule 4 as a property of the record: only a trusted round that beats what it started from is folded, packed or sent.
  // A re-base round is never folded (its version folds in once the owner approves it), and is packed and sent only trusted
  // and no lower than the live version (REPO-09's re-base exception).
  if (rebased) {
    if (v.fold !== null) return 'a re-base round is never folded: its version is folded in once the owner approves it on Evani.app'
    if ((pack !== null || v.send !== null) && !(verdict !== null && verdict.trusted && verdict.not_lower === true && verdict.beats_base === false)) return 'a re-base round is packed or sent only with a verdict that is trusted and no lower than the live version'
  } else if ((v.fold !== null || pack !== null || v.send !== null) && !(verdict !== null && verdict.trusted && verdict.beats_base)) return 'a round is folded, packed or sent only with a verdict that is trusted and better'
  if (v.send !== null && pack === null) return 'a round with a send needs its pack'
  // The pack is of the code the build's dry run saw. (The package's own hash also covers the score and the reviewer,
  // so it cannot be known at build time and is not compared with anything here.)
  if (pack !== null && build !== null && pack.code_sha256 !== build.preflight.code_sha256) return 'pack.code_sha256 must equal the build’s preflight code hash (build.preflight.code_sha256): the pack is of the code that was built and scored'
  // A code item (tab 1.5.138) is reviewed on its code and stays in its project; nothing else is.
  const review = v.review as RoundReview | null
  if (isCodeBlock(v.block)) {
    if (build !== null && build.code === undefined) return 'a code item’s build names its spec and its automatic run (build.code)'
    if (build !== null && (build.views_sha256.length > 0 || build.stats.triangles !== 0)) return 'a code item’s build draws nothing: no views and no triangles'
    if (review !== null && review.code === undefined) return 'a code item’s review is a code review (review.code: findings, checks, summary)'
    if (review !== null && (review.cats !== undefined || review.stars === undefined)) return 'a code item’s review is scored in stars (0 to 5), never in the five picture categories'
    if (review !== null && review.code !== undefined && review.code.capped && (review.stars as number) > CODE_CAP) return `a code item’s capped review scores at most ${CODE_CAP}`
    if (pack !== null || v.send !== null) return 'a code item is never packed or sent: it stays in its project'
  } else {
    if (build !== null && build.code !== undefined) return 'build.code is only for a code item (a block “mechanic-<id>@code”)'
    if (review !== null && review.code !== undefined) return 'review.code is only for a code item (a block “mechanic-<id>@code”)'
  }
  return null
}

// ---- A column ----

function seatProblem(v: unknown, at: string): Problem {
  if (!isObj(v)) return `${at} must be a seat (agent, state)`
  const f = fields(v, at, ['agent', 'state'])
  if (f) return f
  if (!isStr(v.agent, SEAT_RE)) return `${p(at, 'agent')} must be a helper id (or empty)`
  return oneOf(v.state, SEAT_STATES) ? null : `${p(at, 'state')} must be one of ${SEAT_STATES.join(', ')}`
}

// A seat's open ask: for a step of its own column that its role works on (a build for the author, a review for the reviewer).
function askProblem(v: unknown, at: string, column: string, role: SeatRole): Problem {
  if (!isObj(v)) return `${at} must be an ask (id, agent, step_id, run, stay, at)`
  const f = fields(v, at, ['id', 'agent', 'step_id', 'run', 'stay', 'at'], ['reference_sha256', 'prompt_version', 'closeup'])
  if (f) return f
  if (!isStr(v.id, ASK_ID_RE)) return `${p(at, 'id')} must be an ask id (“ask_” and 32 hex digits)`
  if (!isStr(v.agent, SEAT_RE) || v.agent === '') return `${p(at, 'agent')} must be a helper id`
  const id = readStepId(v.step_id)
  if (id === null || id.column !== column || id.step !== (role === 'author' ? 'build' : 'review')) return `${p(at, 'step_id')} must be a ${role === 'author' ? 'build' : 'review'} step of this column`
  if (!isStr(v.run, RUN_ID_RE)) return `${p(at, 'run')} must be a run id`
  if (!isInt(v.stay, 0, MAX_STAY)) return `${p(at, 'stay')} must be a whole number, 0 or more`
  if (!isIso(v.at)) return `${p(at, 'at')} ${TIME_WORDS}`
  if (v.reference_sha256 !== undefined && !isStr(v.reference_sha256, SHA_RE)) return `${p(at, 'reference_sha256')} must be a SHA-256 (64 hex digits)`
  if (v.prompt_version !== undefined && !isInt(v.prompt_version, 1, 1_000_000)) return `${p(at, 'prompt_version')} must be a whole number, 1 or more`
  if (v.closeup !== undefined && v.closeup !== 1) return `${p(at, 'closeup')} must be 1 when given`
  return null
}

export function columnProblem(v: unknown): Problem {
  if (!isObj(v)) return 'this is not a column record (an object is needed)'
  const bad = fields(v, '', ['v', 'column', 'block', 'run', 'step', 'round', 'n', 'attempt', 'tries', 'progress', 'wait', 'stop', 'blocked', 'seats', 'last_proof', 'touched'], ['settings', 'settings_by', 'stay', 'asks', 'outcome', 'repair', 'root'])
  if (bad) return bad
  if (v.root !== undefined) {
    const rp = rootProblem(v.root)
    if (rp) return rp
  }
  if (v.outcome !== undefined) {
    const o = outcomeProblem(v.outcome, 'outcome')
    if (o) return o
  }
  if (v.repair !== undefined) {
    const r = v.repair
    if (!isObj(r)) return 'repair must hold the round’s automatic fixes, or be left out'
    const rf = fields(r, 'repair', ['round', 'fixes', 'causes'], ['judged'])
    if (rf) return rf
    if (r.judged !== undefined) {
      const j = r.judged
      if (!isObj(j) || fields(j, 'repair.judged', ['why', 'round', 'live']) !== null || !isLine(j.why, 400, 0) || !(j.round === null || isNum(j.round, 0, 100)) || !(j.live === null || isNum(j.live, 0, 100))) return 'repair.judged must hold the verdict’s reason and both totals out of 100 (or null)'
    }
    if (r.round !== null && !isStr(r.round, ROUND_ID_RE)) return `repair.round ${ROUND_WORDS} or null`
    if (!isInt(r.fixes, 0, MAX_FIXES)) return `repair.fixes must be a whole number from 0 to ${MAX_FIXES}`
    if (!Array.isArray(r.causes) || r.causes.length > MAX_FIXES + 1) return `repair.causes must list at most ${MAX_FIXES + 1} causes`
    for (let i = 0; i < r.causes.length; i++) {
      const x: unknown = r.causes[i]
      const at = `repair.causes[${i}]`
      if (!isObj(x)) return `${at} must be a cause`
      const xf = fields(x, at, ['step', 'code', 'words', 'at'])
      if (xf) return xf
      if (!oneOf(x.step, WORK_STEPS)) return `${at}.step must be one of ${WORK_STEPS.join(', ')}`
      if (!isStr(x.code, CODE_RE)) return `${at}.code must be a short code`
      if (!isLine(x.words, 400)) return `${at}.words must be one plain line`
      if (!isIso(x.at)) return `${at}.at ${TIME_WORDS}`
    }
  }
  if (v.settings_by !== undefined && !isLine(v.settings_by, 120)) return 'settings_by must name who picked the column’s models (one plain line), or be left out'
  if (v.stay !== undefined && !isInt(v.stay, 0, MAX_STAY)) return `stay must be a whole number from 0 to ${MAX_STAY}, or left out`
  if (v.asks !== undefined) {
    if (!isObj(v.asks)) return 'asks must hold each seat’s open ask, or be left out'
    const af = fields(v.asks, 'asks', [], SEAT_ROLES)
    if (af) return af
    for (const role of SEAT_ROLES) {
      const list = v.asks[role]
      if (list === undefined) continue
      const at = p('asks', role)
      if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SEAT_ASKS) return `${at} must list the seat’s open asks (1 to ${MAX_SEAT_ASKS}), or be left out`
      for (let i = 0; i < list.length; i++) {
        const a = askProblem(list[i], `${at}[${i}]`, String(v.column), role)
        if (a) return a
      }
      // One helper, one run and one stay; each step id and each ask id once.
      const first = list[0] as SeatAsk
      if (list.some((a: SeatAsk) => a.agent !== first.agent || a.run !== first.run || a.stay !== first.stay)) return `${at} must all be one helper’s asks, in one run and one stay`
      if (first.stay !== (v.stay ?? 0) || !isObj(v.run) || first.run !== v.run.id) return `${at} must be asks of the column’s own run and stay`
      if (new Set(list.map((a: SeatAsk) => a.step_id)).size !== list.length || new Set(list.map((a: SeatAsk) => a.id)).size !== list.length) return `${at} must name each step and each ask once`
    }
  }
  if (v.v !== 1) return 'v must be 1'
  if (!isStr(v.column, COLUMN_ID_RE)) return `column ${COLUMN_WORDS}`
  if (!isStr(v.block, BLOCK_RE)) return `block ${BLOCK_WORDS}`
  if (v.settings !== undefined) {
    const s = settingsProblem(v.settings)
    if (s) return s
  }
  const run = v.run
  if (run !== null) {
    if (!isObj(run)) return 'run must be the run or null'
    const f = fields(run, 'run', ['id', 'round_cap', 'started_by', 'goal'], ['submit', 'rebase'])
    if (f) return f
    if (run.submit !== undefined && run.submit !== true) return 'run.submit must be true, or left out'
    if (run.rebase !== undefined) {
      const rb = run.rebase
      if (!isObj(rb) || fields(rb, 'run.rebase', ['live', 'round', 'at']) !== null || !isStr(rb.live, HASH12_RE) || !isStr(rb.round, ROUND_ID_RE) || !isIso(rb.at)) return 'run.rebase must name the live version it re-packs (live), that version’s round (round) and when the owner asked (at)'
      if (run.started_by !== 'owner' || run.submit !== undefined || run.goal !== null) return 'a re-base run is the owner’s own, never a Submit, and has no goal'
    }
    if (!isStr(run.id, RUN_ID_RE)) return 'run.id must be a run id'
    if (!isInt(run.round_cap, 1, 100_000)) return 'run.round_cap must be a whole number, 1 or more'
    if (!oneOf(run.started_by, STARTED_BY)) return `run.started_by must be one of ${STARTED_BY.join(', ')}`
    if (run.goal !== null && !isNum(run.goal, 10, 100)) return 'run.goal must be a total out of 100 (10 to 100: stars × 20) or null'
  }
  if (!oneOf(v.step, STEPS)) return `step must be one of ${STEPS.join(', ')}`
  if (v.round !== null && !isStr(v.round, ROUND_ID_RE)) return `round ${ROUND_WORDS} or null`
  if (!isInt(v.n, 0, 100_000)) return 'n must be a whole number, 0 or more'
  if (!isInt(v.attempt, 1, 99)) return 'attempt must be a whole number from 1 to 99'
  const t = v.tries
  if (!isObj(t)) return 'tries must hold the counters (fails, resumes, fold_waits, retry_at)'
  const tf = fields(t, 'tries', ['fails', 'resumes', 'fold_waits', 'retry_at'])
  if (tf) return tf
  for (const k of ['fails', 'resumes', 'fold_waits']) if (!isInt(t[k], 0, 5)) return `${p('tries', k)} must be a whole number from 0 to 5`
  if (t.retry_at !== null && !isIso(t.retry_at)) return `tries.retry_at ${TIME_WORDS} or null`
  const g = v.progress
  if (g !== null) {
    if (!isObj(g)) return 'progress must say what the round has proven, or be null'
    const flags = ['built', 'reviewed', 'goal_met', 'folded', 'packed', 'sent']
    const f = fields(g, 'progress', [...flags, 'good'])
    if (f) return f
    for (const k of flags) if (typeof g[k] !== 'boolean') return `${p('progress', k)} must be true or false`
    if (g.good !== null && typeof g.good !== 'boolean') return 'progress.good must be true, false or null'
  }
  if (v.wait !== null) {
    const w = v.wait
    if (!isObj(w)) return 'wait must be the wait or null'
    const f = fields(w, 'wait', ['reason', 'until', 'words'])
    if (f) return f
    if (!oneOf(w.reason, WAIT_REASONS)) return `wait.reason must be one of ${WAIT_REASONS.join(', ')}`
    if (!isIso(w.until)) return `wait.until ${TIME_WORDS}`
    if (!isLine(w.words, 400)) return 'wait.words must be one plain line'
  }
  if (v.stop !== null) {
    const s = stopProblem(v.stop, 'stop')
    if (s) return s
  }
  if (v.blocked !== null) {
    const b = v.blocked
    if (!isObj(b)) return 'blocked must be the one reason or null'
    const f = fields(b, 'blocked', ['code', 'words', 'notified'])
    if (f) return f
    if (!isStr(b.code, CODE_RE)) return 'blocked.code must be a short code (lower-case letters, digits and dashes)'
    if (!isLine(b.words, 400)) return 'blocked.words must be one plain line'
    if (typeof b.notified !== 'boolean') return 'blocked.notified must be true or false'
  }
  if (!isObj(v.seats)) return 'seats must hold the author’s and the reviewer’s seat'
  const sf = fields(v.seats, 'seats', SEAT_ROLES)
  if (sf) return sf
  for (const role of SEAT_ROLES) {
    const s = seatProblem(v.seats[role], p('seats', role))
    if (s) return s
  }
  if (v.last_proof !== null) {
    const l = v.last_proof
    if (!isObj(l)) return 'last_proof must be the last proof or null'
    const f = fields(l, 'last_proof', ['step', 'round', 'at'])
    if (f) return f
    if (!oneOf(l.step, WORK_STEPS)) return `last_proof.step must be one of ${WORK_STEPS.join(', ')}`
    if (l.round !== null && !isStr(l.round, ROUND_ID_RE)) return `last_proof.round ${ROUND_WORDS} or null`
    if (!isIso(l.at)) return `last_proof.at ${TIME_WORDS}`
  }
  if (!isIso(v.touched)) return `touched ${TIME_WORDS}`
  // What a step needs to be there.
  const step = v.step as Step
  const inRound = step === 'build' || step === 'review' || step === 'fold' || step === 'pack' || step === 'send'
  if ((inRound || step === 'check_online') && run === null) return `run is needed while the step is ${step}`
  if (inRound && v.round === null) return `round is needed while the step is ${step}`
  if (inRound && g === null) return `progress is needed while the step is ${step}`
  if (run !== null && v.round !== null && v.n > (run as unknown as ColumnRun).round_cap) return 'n is over run.round_cap'
  return null
}

// A round's one final result (RoundOutcome): its round (or null), its number, its state, a short code, its plain line and
// when; scores, what lost, the fixes tried and the 5 Whys only when given.
const ROOT_ID_RE = /^[a-z][a-z0-9-]{0,39}-\d{1,3}-\d{1,6}$/
const ROOT_AGENT_RE = /^[A-Za-z0-9._:@-]{1,100}$/
function rootFailureProblem(x: unknown, at: string): Problem {
  if (!isObj(x)) return `${at} must be a failure`
  const f = fields(x, at, ['step', 'code', 'words', 'round', 'at'])
  if (f) return f
  if (!oneOf(x.step, WORK_STEPS)) return `${at}.step must be one of ${WORK_STEPS.join(', ')}`
  if (!isStr(x.code, CODE_RE)) return `${at}.code must be a short code`
  if (!isLine(x.words, 400)) return `${at}.words must be one plain line`
  if (x.round !== null && !isStr(x.round, ROUND_ID_RE)) return `${at}.round ${ROUND_WORDS} or null`
  if (!isIso(x.at)) return `${at}.at ${TIME_WORDS}`
  return null
}
// The column's root-cause repairs (ColumnRootRepair).
export function rootProblem(r: unknown): Problem {
  if (!isObj(r)) return 'root must hold the column’s root-cause repairs, or be left out'
  const rf = fields(r, 'root', ['tries', 'seen', 'active', 'last'])
  if (rf) return rf
  if (!isObj(r.tries)) return 'root.tries must count the repairs per class'
  const tf = fields(r.tries, 'root.tries', [], ROOT_CLASSES)
  if (tf) return tf
  for (const k of Object.keys(r.tries)) if (!isInt(r.tries[k], 0, MAX_ROOT_REPAIRS)) return `root.tries.${k} must be a whole number from 0 to ${MAX_ROOT_REPAIRS}`
  if (r.seen !== null) {
    const p = rootFailureProblem(r.seen, 'root.seen')
    if (p) return p
  }
  if (r.active !== null) {
    const a = r.active
    if (!isObj(a)) return 'root.active must be the repair at work, or null'
    const af = fields(a, 'root.active', ['id', 'cls', 'where', 'step', 'code', 'words', 'round', 'n', 'by', 'at', 'state', 'agent'], ['wait', 'until'])
    if (af) return af
    if (!isStr(a.id, ROOT_ID_RE)) return 'root.active.id must be the repair’s own id'
    if (!oneOf(a.cls, ROOT_CLASSES)) return `root.active.cls must be one of ${ROOT_CLASSES.join(', ')}`
    if (!oneOf(a.where, ROOT_WHERE)) return 'root.active.where must be engine or app'
    if (!oneOf(a.step, WORK_STEPS)) return `root.active.step must be one of ${WORK_STEPS.join(', ')}`
    if (!isStr(a.code, CODE_RE)) return 'root.active.code must be a short code'
    if (!isLine(a.words, 400)) return 'root.active.words must be one plain line'
    if (a.round !== null && !isStr(a.round, ROUND_ID_RE)) return `root.active.round ${ROUND_WORDS} or null`
    if (!isInt(a.n, 0, 100_000)) return 'root.active.n must be the round’s number'
    if (a.by !== 'auto' && a.by !== 'owner') return 'root.active.by must be auto or owner'
    if (!isIso(a.at)) return `root.active.at ${TIME_WORDS}`
    if (!oneOf(a.state, ['asked', 'waiting', 'working'])) return 'root.active.state must be asked, waiting or working'
    if (!(a.agent === '' || isStr(a.agent, ROOT_AGENT_RE))) return 'root.active.agent must name its helper, or be empty'
    if (a.wait !== undefined && !isLine(a.wait, 400)) return 'root.active.wait must be one plain line'
    if (a.until !== undefined && !isIso(a.until)) return `root.active.until ${TIME_WORDS}`
  }
  if (r.last !== null) {
    const l = r.last
    if (!isObj(l)) return 'root.last must be the newest repair’s result, or null'
    const lf = fields(l, 'root.last', ['id', 'cls', 'outcome', 'cause', 'words', 'at'], ['commit'])
    if (lf) return lf
    if (!isStr(l.id, ROOT_ID_RE)) return 'root.last.id must be the repair’s own id'
    if (!oneOf(l.cls, ROOT_CLASSES)) return `root.last.cls must be one of ${ROOT_CLASSES.join(', ')}`
    if (!oneOf(l.outcome, ROOT_OUTCOMES)) return `root.last.outcome must be one of ${ROOT_OUTCOMES.join(', ')}`
    if (!isLine(l.cause, 400)) return 'root.last.cause must be one plain line'
    if (!isLine(l.words, 400)) return 'root.last.words must be one plain line'
    if (!isIso(l.at)) return `root.last.at ${TIME_WORDS}`
    if (l.commit !== undefined && !isStr(l.commit, /^[0-9a-f]{7,40}$/)) return 'root.last.commit must be a commit id'
  }
  return null
}

export function outcomeProblem(o: unknown, at: string): Problem {
  if (!isObj(o)) return `${at} must be the round’s final result`
  const f = fields(o, at, ['round', 'n', 'state', 'code', 'words', 'at'], ['scores', 'lost', 'fixes', 'whys'])
  if (f) return f
  if (o.round !== null && !isStr(o.round, ROUND_ID_RE)) return `${p(at, 'round')} ${ROUND_WORDS} or null`
  if (!isInt(o.n, 0, 100_000)) return `${p(at, 'n')} must be a whole number, 0 or more`
  if (!oneOf(o.state, OUTCOME_STATES)) return `${p(at, 'state')} must be one of ${OUTCOME_STATES.join(', ')}`
  if (!isStr(o.code, CODE_RE)) return `${p(at, 'code')} must be a short code (lower-case letters, digits and dashes)`
  if (!isLine(o.words, 400)) return `${p(at, 'words')} must be one plain line`
  if (!isIso(o.at)) return `${p(at, 'at')} ${TIME_WORDS}`
  if (o.scores !== undefined) {
    const s = o.scores
    if (!isObj(s) || fields(s, p(at, 'scores'), ['round', 'live']) !== null || !(s.round === null || isNum(s.round, 0, 100)) || !(s.live === null || isNum(s.live, 0, 100))) return `${p(at, 'scores')} must hold the round’s and the live version’s totals out of 100 (or null)`
  }
  if (o.lost !== undefined && !(Array.isArray(o.lost) && o.lost.length <= 5 && o.lost.every((x) => isLine(x, 300)))) return `${p(at, 'lost')} must list at most 5 plain lines`
  if (o.fixes !== undefined && !isInt(o.fixes, 0, MAX_FIXES)) return `${p(at, 'fixes')} must be a whole number from 0 to ${MAX_FIXES}`
  if (o.whys !== undefined && !(Array.isArray(o.whys) && o.whys.length <= 5 && o.whys.every((x) => isLine(x, 400)))) return `${p(at, 'whys')} must list at most 5 plain lines`
  return null
}

// A column's own run settings: a Claude family, or a family at a version ("opus", "opus@5.5"), or (2 Dec 2026,
// src/main/commons/workshopModels.ts SEAT_MODEL_RE, the same pattern) a ChatGPT account's model ("openai:<id>") or a model
// provider's ("provider:<model>"); an effort, the rounds each Go runs, and the goal (left out: the Go's own).
const SETTINGS_MODEL_RE = /^(?:[a-z]{2,20}(?:@\d{1,3}\.\d{1,3})?|openai:[A-Za-z0-9][A-Za-z0-9._-]{0,59}|provider:[A-Za-z0-9][A-Za-z0-9._:\/+-]{0,79})$/
export function settingsProblem(v: unknown): Problem {
  if (!isObj(v)) return 'settings must be the column’s own run settings (model, effort, max_rounds)'
  const f = fields(v, 'settings', ['model', 'effort', 'max_rounds'], ['goal', 'reviewer_model'])
  if (f) return f
  if (!isStr(v.model, SETTINGS_MODEL_RE)) return 'settings.model must be a model: a Claude family, or its family at a version (“opus”, “opus@5.5”), “openai:<model>” or “provider:<model>”'
  if (v.reviewer_model !== undefined && !isStr(v.reviewer_model, SETTINGS_MODEL_RE)) return 'settings.reviewer_model must be a model: a Claude family, or its family at a version (“opus”, “opus@5.5”), “openai:<model>” or “provider:<model>”'
  if (!oneOf(v.effort, EFFORTS)) return `settings.effort must be one of ${EFFORTS.join(', ')}`
  if (!isInt(v.max_rounds, 1, 100)) return 'settings.max_rounds must be a whole number from 1 to 100'
  if (v.goal !== undefined && v.goal !== null && !isNum(v.goal, 10, 100)) return 'settings.goal must be a total out of 100 (10 to 100), null (no goal), or left out'
  return null
}

function stopProblem(s: unknown, at: string): Problem {
  if (!isObj(s)) return `${at} must say who stopped it, why and when`
  const f = fields(s, at, ['by', 'why', 'at'])
  if (f) return f
  if (!isWho(s.by, GATE_WHO)) return `${p(at, 'by')} must name who did it (${GATE_WHO.join(', ')} or helper:<agent>)`
  if (!isLine(s.why, 400, 0)) return `${p(at, 'why')} must be one plain line (or empty)`
  return isIso(s.at) ? null : `${p(at, 'at')} ${TIME_WORDS}`
}

// A new column: nothing run yet.
export function newColumn(column: string, block: string, at: string): ColumnRecord {
  const made: ColumnRecord = {
    v: 1, column, block, run: null, step: 'idle', round: null, n: 0, attempt: 1,
    tries: { fails: 0, resumes: 0, fold_waits: 0, retry_at: null },
    progress: null, wait: null, stop: null, blocked: null,
    seats: { author: { agent: '', state: 'none' }, reviewer: { agent: '', state: 'none' } },
    last_proof: null, touched: at
  }
  const bad = columnProblem(made)
  if (bad) throw new Error(`a new column needs a column id, a block key and a time: ${bad}`)
  return made
}

// ---- The gate ----

export function gateProblem(v: unknown): Problem {
  if (!isObj(v)) return 'this is not a gate record (an object is needed)'
  const bad = fields(v, '', ['v', 'hold', 'stops'], ['passes'])
  if (bad) return bad
  if (v.v !== 1) return 'v must be 1'
  if (v.passes !== undefined) {
    if (!isObj(v.passes)) return 'passes must be an object: one entry per column the owner’s Submit lets go on under Hold all'
    for (const [column, s] of Object.entries(v.passes)) {
      if (!COLUMN_ID_RE.test(column)) return `passes has a column id it cannot read (${quote(column)})`
      // The orchestrator's pass (tab 1.5.132) carries the owner's own words it was given on, as Evani.App found them in
      // his messages: the quote and when he wrote it.
      const at = p('passes', column)
      const { owner_words: words, ...rest } = isObj(s) ? s : ({} as Obj)
      const sp = stopProblem(isObj(s) ? rest : s, at)
      if (sp) return sp
      if (words !== undefined) {
        if (!isObj(words)) return `${at}.owner_words must be the owner’s words (quote, at)`
        const wf = fields(words, `${at}.owner_words`, ['quote', 'at'])
        if (wf) return wf
        if (!isLine(words.quote, 400)) return `${at}.owner_words.quote must be one plain line`
        if (!isIso(words.at)) return `${at}.owner_words.at ${TIME_WORDS}`
      }
      const by = (s as Obj).by
      if (!(by === 'owner' || (by === 'orchestrator' && words !== undefined))) return `${at}.by must be the owner (his own Submit), or the orchestrator with his own words (owner_words): nothing else lets a column go on under Hold all`
    }
  }
  const h = v.hold
  if (!isObj(h)) return 'hold must say whether Hold all is on, who set it, why and when'
  const f = fields(h, 'hold', ['on', 'by', 'why', 'at'])
  if (f) return f
  if (typeof h.on !== 'boolean') return 'hold.on must be true or false'
  if (h.by === '' ? h.on : !isWho(h.by, GATE_WHO)) return h.by === '' ? 'hold.by is needed while Hold all is on' : `hold.by must name who did it (${GATE_WHO.join(', ')} or helper:<agent>)`
  if (!isLine(h.why, 400, 0)) return 'hold.why must be one plain line (or empty)'
  if (h.at === '' ? h.on : !isIso(h.at)) return h.at === '' ? 'hold.at is needed while Hold all is on' : `hold.at ${TIME_WORDS}`
  if (!isObj(v.stops)) return 'stops must be an object: one entry per stopped column'
  for (const [column, s] of Object.entries(v.stops)) {
    if (!COLUMN_ID_RE.test(column)) return `stops has a column id it cannot read (${quote(column)})`
    const sp = stopProblem(s, p('stops', column))
    if (sp) return sp
  }
  return null
}

// The gate before anyone has held or stopped anything.
export function newGate(): GateRecord {
  return { v: 1, hold: { on: false, by: '', why: '', at: '' }, stops: {} }
}

// ---- An event of the log ----

export function eventProblem(v: unknown): Problem {
  if (!isObj(v)) return 'this is not an event (an object is needed)'
  const bad = fields(v, '', ['at', 'seq', 'who', 'type', 'data', 'words'], ['column', 'round', 'step_id'])
  if (bad) return bad
  if (!isIso(v.at)) return `at ${TIME_WORDS}`
  if (!isInt(v.seq, 1, Number.MAX_SAFE_INTEGER)) return 'seq must be a whole number, 1 or more'
  if (!isWho(v.who, EVENT_WHO)) return `who must be one of ${EVENT_WHO.join(', ')} or helper:<agent>`
  if (!oneOf(v.type, EVENT_TYPES)) return `type is not an event the log takes (${quote(String(v.type))})`
  if (!isObj(v.data)) return 'data must be an object'
  if (!isLine(v.words, 400)) return 'words must be one plain line'
  if (v.column !== undefined && !isStr(v.column, COLUMN_ID_RE)) return `column ${COLUMN_WORDS}`
  if (v.round !== undefined && !isStr(v.round, ROUND_ID_RE)) return `round ${ROUND_WORDS}`
  if ((v.type === 'column.added' || v.type === 'column.removed' || v.type === 'column.rekeyed') && v.column === undefined) return `a ${v.type} event names its column`
  if (v.type === 'rejection.dismissed' && (v.column === undefined || v.round === undefined)) return 'a rejection.dismissed event names its column and the rejected round'
  if ((v.type === 'block.retired' || v.type === 'block.restored') && (!isStr(v.data.block, BLOCK_RE) || v.column !== undefined || v.round !== undefined || v.step_id !== undefined)) return `a ${v.type} event names its block in data.block and no column, round or step`
  if (v.step_id !== undefined) {
    const s = readStepId(v.step_id)
    if (!s) return 'step_id must be a step id (“<column>/<round or run>/<step>/<attempt>”)'
    if (v.column !== undefined && s.column !== v.column) return 'step_id is for another column than the event’s'
    if (v.round !== undefined && s.round !== v.round) return 'step_id is for another round than the event’s'
  }
  return null
}

// ---- Reading a record from text ----

const MAX_TEXT = 5_000_000
const MAX_DEPTH = 64

// Looks through JSON text that already parsed for a field written twice in one object. Plain JSON.parse keeps the last
// one silently, so a second "send" would simply replace the first (the faults F-04 and F-10: one hand-in per round).
function doubledKey(text: string): Problem {
  const stack: (Set<string> | null)[] = [] // a Set: an object's fields so far; null: a list
  let expectKey = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      if (top && expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string
        if (key === '__proto__') return 'the text uses the field name “__proto__”, which no record has'
        if (top.has(key)) return `the text holds the field ${quote(key)} twice`
        top.add(key)
        expectKey = false
      }
      i = j
    } else if (ch === '{' || ch === '[') {
      if (stack.length >= MAX_DEPTH) return 'the text is nested too deep to be a record'
      stack.push(ch === '{' ? new Set() : null)
      expectKey = ch === '{'
    } else if (ch === '}' || ch === ']') {
      stack.pop()
      expectKey = false
    } else if (ch === ',') expectKey = stack[stack.length - 1] instanceof Set
  }
  return null
}

export type Read<T> = { ok: true; value: T } | { ok: false; why: string }

// JSON text as one value, strictly: only text, of a sane length, that parses, with no field written twice anywhere.
export function strictJson(text: unknown): Read<unknown> {
  if (typeof text !== 'string') return { ok: false, why: 'only text can be read as a record' }
  if (text.length > MAX_TEXT) return { ok: false, why: 'the text is too long to be one record' }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, why: 'the text cannot be read as JSON' }
  }
  const doubled = doubledKey(text)
  return doubled ? { ok: false, why: doubled } : { ok: true, value }
}

function reader<T>(problemOf: (v: unknown) => Problem): (text: unknown) => Read<T> {
  return (text) => {
    const json = strictJson(text)
    if (!json.ok) return json
    const bad = problemOf(json.value)
    return bad ? { ok: false, why: bad } : { ok: true, value: json.value as T }
  }
}
export const readBlock = reader<BlockRecord>(blockProblem)
export const readRound = reader<RoundRecord>(roundProblem)
export const readColumn = reader<ColumnRecord>(columnProblem)
export const readGate = reader<GateRecord>(gateProblem)
export const readEvent = reader<EventRecord>(eventProblem)

// ---- Ids ----

export const isRoundId = (v: unknown): v is string => isStr(v, ROUND_ID_RE)
export const isRunId = (v: unknown): v is string => isStr(v, RUN_ID_RE)

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const realRandom = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n))

// A ULID: 10 characters of time (milliseconds) and 16 of randomness, so ids sort by when they were made.
function ulid(at: number, random: (n: number) => Uint8Array): string {
  if (!Number.isInteger(at) || at < 0 || at > 0xffff_ffff_ffff) throw new Error('an id needs its time: whole milliseconds, 0 or more')
  const bytes = random(10)
  if (!(bytes instanceof Uint8Array) || bytes.length < 10) throw new Error('an id needs 10 random bytes')
  let time = ''
  for (let i = 0, ms = at; i < 10; i++, ms = Math.floor(ms / 32)) time = CROCKFORD[ms % 32] + time
  let tail = ''
  let acc = 0
  let bits = 0
  for (const b of bytes.subarray(0, 10)) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      tail += CROCKFORD[(acc >>> (bits - 5)) & 31]
      bits -= 5
    }
    acc &= (1 << bits) - 1
  }
  return time + tail
}

// A round's id, made once when the round starts: "r_" and a ULID.
export function newRoundId(at: number = Date.now(), random: (n: number) => Uint8Array = realRandom): string {
  return `r_${ulid(at, random)}`
}
// A run's id, made once when the owner (or a tree run) presses Go: "run_" and a ULID.
export function newRunId(at: number = Date.now(), random: (n: number) => Uint8Array = realRandom): string {
  return `run_${ulid(at, random)}`
}

export interface StepIdParts {
  column: string
  round: string | null
  run: string | null
  step: WorkStep
  attempt: number
}

// "<column id>/<round id, or the run id for the online check>/<step>/<attempt>": every start, result and proof carries it.
export function stepId(column: string, roundOrRun: string, step: WorkStep, attempt: number): string {
  if (!isStr(column, COLUMN_ID_RE)) throw new Error('a step id needs its column id')
  if (!oneOf(step, WORK_STEPS)) throw new Error(`a step id needs a step that does work (${WORK_STEPS.join(', ')})`)
  if (step === 'check_online' ? !isRunId(roundOrRun) : !isRoundId(roundOrRun)) throw new Error(step === 'check_online' ? 'the online check runs before a round exists: its step id needs the run id' : `${step} needs a round id`)
  if (!isInt(attempt, 1, 99)) throw new Error('a step id needs its attempt: a whole number from 1 to 99')
  return `${column}/${roundOrRun}/${step}/${attempt}`
}

// A step id read back, or null when the text is not one.
export function readStepId(text: unknown): StepIdParts | null {
  if (typeof text !== 'string' || text.length > 200) return null
  const parts = text.split('/')
  if (parts.length !== 4) return null
  const [column, middle, step, attempt] = parts
  if (!COLUMN_ID_RE.test(column) || !oneOf(step, WORK_STEPS) || !/^[1-9][0-9]?$/.test(attempt)) return null
  const online = step === 'check_online'
  if (online ? !RUN_ID_RE.test(middle) : !ROUND_ID_RE.test(middle)) return null
  return { column, round: online ? null : middle, run: online ? middle : null, step: step as WorkStep, attempt: Number(attempt) }
}
