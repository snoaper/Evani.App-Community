// Evani.commons: sync, the part that looks at Evani.app (the clean rebuild's steps A-8 to A-10; the plan's DESIGN 3.2
// "check_online" and 5.3).
//
//   checkOnline(request)   the first step of every run: what is live, what it is held to, who holds the block, and
//                          which version the run starts from
//   claim(block, column)   takes or renews this PC's claim on a block (the website's lease, its step W-3)
//   renew(columns)         the same for every column still at work; release(block) lets a block go
//
// Owner rules 1 to 3 and 6: Evani.app is the one truth; every run first checks online and starts from the better of
// what is live and what this PC holds; a trusted local version that beats what is live and was never sent is handed
// in first; a composite is built from the current version of every block it needs, and a missing block is named,
// never faked. Before the rebuild a column started from whatever its PC happened to hold. Here, in order:
//
// 1. The block as Evani.app has it: one read of the block index (its live version and score, the hash of the locked
//    reference picture, the certified prompt). Offline or busy is a wait with its own time, never a guess.
// 2. The claim: Evani.app says which PC and project works on a block. Another holder's running claim is a wait.
// 3. A missed hand-in: this PC's version is a trusted round that beats what is live and was never sent. It goes to
//    the hand-in queue and this column waits on it; no round starts on top of unsent work.
// 4. The lock: the reference picture and the prompt's words are kept by their hashes, so the review scores against
//    exactly these. Evani.app has nothing of the block: the column's own are version 1 (a first version); none of
//    its own either: refused, no run can start.
// 5. The base: the better of live and local. Live wins unless local really beats it; then the live version is
//    downloaded and folded in by ONE engine command (`commons fold --package`), and the run starts from it.
//    What a round must beat to be sent (REPO-09) is Evani.app's live version, or nothing when none is live (a first
//    version, at any score); this PC's own version is that bar only when it could be sent itself (`rivalOf`). A round
//    kept under another id of the block (alias-id), a kept copy or a version no trusted round of this ledger is, is
//    still what the run builds on (TOOL-39), never the bar (26 Nov 2026, column 108).
// 6. A composite: every block it is built from has a version (the live one, folded in here when this PC lacks it, or
//    a trusted local one). Each missing block is named and asked a column for; the composite waits (`blocks`).
//
// The answer is a proof (with the block's record as it is from then on), a wait or a refusal with a code. Asked
// twice it does the same reads and the same upsert: every part first looks for what is already there (the kept
// picture, the downloaded folder, the engine's own "already"). Under Hold all or the column's stop it does nothing.
// (The lock is settled before the base, so nothing is folded in for a run that could not start anyway.)
//
// Claims (step A-10; the faults F-51 and F-52). Who works on a block is said in one place, Evani.app, and by a
// lease: 20 minutes from the holder's last ask. This PC keeps no hold file and guesses nothing about another PC:
// - its own claim never blocks it: the holder is this install and this project, so a restart, a retry or a column
//   that was removed and added again simply gets the claim again;
// - another PC's claim is a wait until the time the website names, and never longer: a PC that went idle or was
//   switched off stops blocking by itself, and there is no takeover step;
// - offline or busy is a wait too. Nothing is ever recorded as "lost" on a guess.
// The block's record names the holder; it is written only when the holder changes (`claim.taken`, `claim.lost`).
//
// The heartbeat (step A-9; DESIGN 5.3; owner rules 1, 3 and 5; the faults F-36, F-37 and F-50). Every 30 minutes,
// at start, and whenever the website says something changed, EVERY block is compared with Evani.app: the ones the
// website lists, the ones this PC's checkout holds, and the ones the ledger knows; whether a column is open for a
// block makes no difference.
// - The live version is ahead of this PC (or this PC has none): it is downloaded and folded in (a few a beat).
// - This PC has a trusted version that beats what is live and was never sent: a missed hand-in. It goes on the
//   hand-in queue, which packs and sends it (the hand-in module's own two steps) before any column builds on top.
//   The queue is of rounds, not columns: a round whose column was removed is handed in all the same.
// - Missing on either side, and a composite built from an older version of one of its blocks: flagged on the
//   block's record, where the Tree shows it. One notice when a flag is new.
// - What the website did with a version that waited for approval is read back into its round (live or refused).
// - Each reviewed round's record goes to Evani.app as its receipt, and the account's receipts are read back, so a
//   second PC, or this PC after losing its app data, has every scored round.
// One `heartbeat.done` line a beat. Under Hold all it compares, flags and reads, and starts nothing: no import, no
// fold, no pack, no send, no upload. Offline or busy: nothing is compared, nothing is guessed, the next beat tries.
// The schedule is one timer: claims of columns at work are renewed every 10 minutes, the beat is every third time.
//
// No Electron here. Evani.app is site.ts, the engine's commands engine.ts.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { HOLD_UNTIL } from '../../shared/commonsMachine.ts'
import { isOwnBlock } from '../../shared/commonsMine.ts'
import { blockProblem, claimProblem, isCodeBlock, isRoundId, ownerRejection, readRound, BLOCK_FLAGS, BLOCK_KINDS, BLOCK_RE, COLUMN_ID_RE, SCORE_CATS, WORK_STEPS } from '../../shared/commonsRecords.ts'
import type { BlockFlag, BlockKind, BlockRecord, BlockVersionRef, EventType, RoundRecord, ScoreRecord, WaitReason } from '../../shared/commonsRecords.ts'
import type { HandinCheck } from '../../shared/commonsHandin.ts'
import { beats, handInOk, verdict as judge } from '../../../platform/protocol/commonsQuality.ts'
import type { TrustedList } from '../../../platform/protocol/commonsQuality.ts'
import { contentHashOf, readCommonsZip, referencePromptProblem, splitPatch, MAX_COMMONS_ZIP_BYTES, MAX_REFERENCE_ORIGINAL_BYTES, PROMPT_MAX, PROMPT_MIN } from '../../../platform/protocol/commons.ts'
import { ArtefactRefusal } from './artefacts.ts'
import { cargoMergeProblem, isCargo, packageToBuild } from '../commonsPatchGate.ts'
import { packageCode } from '../../../platform/protocol/commonsRebase.ts'
import type { ArtefactStore } from './artefacts.ts'
import type { Engine, EngineAnswer } from './engine.ts'
import type { Gate } from './gate.ts'
import type { Handin } from './handin.ts'
import { onSiteAlready } from './handin.ts'
import type { Ledger } from './ledger.ts'
import type { CarriedRecords, CheckEffect, StepOutcome } from './runner.ts'
import { siteWait, siteWords } from './site.ts'
import type { CommonsSite, SiteReply } from './site.ts'

// A block with no reference picture or prompt (Evani.app has nothing of it, and none of its own is saved), as its card
// says it: what is missing, and the way to make them.
// Since the make step (makeReference.ts, 24 Nov 2026): Retry has Evani.App make them itself, as the old tab did.
export const NO_REFERENCE_RETRY = 'Press Retry and Evani.App makes its reference picture and prompt (with ChatGPT), then starts it; or ask the orchestrator in chat to make them'
export const NO_REFERENCE_WORDS = `This block has no reference picture or prompt yet (Evani.app has nothing of it). ${NO_REFERENCE_RETRY}`
// How long the online check waits for a reference picture on its way before it looks again.
const OWN_MAKING_WAIT_MS = 30_000
// Evani.app's live version can't be taken into this PC's checkout (the engine's import refused it: each has its own copy
// of the same file), as its card says it. The files the engine named follow.
export function adoptConflictWords(engine: string): string {
  return conflictNotice(conflictFiles(engine))
}
function conflictNotice(files: readonly string[]): string {
  return `Evani.app’s live version can’t be taken into this PC: both have their own copy of the same code${files.length ? ` (${files.slice(0, 3).join(', ')})` : ''}. Retry won’t clear it; the orchestrator has the details`.slice(0, 380)
}
// The files an engine's conflict words name ("path/file.ext (…)", or a list after a colon), at most three.
function conflictFiles(engine: string): string[] {
  const s = String(engine ?? '')
  const named = [...s.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]+) \(/g)].map((m) => m[1])
  const listed = named.length > 0 ? named : [...s.matchAll(/(?:^|[\s:,])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)/g)].map((m) => m[1])
  return [...new Set(listed)].slice(0, 3)
}
// An adopt conflict (24 Nov 2026, columns 80, 83 and 100; agreed with Evani.Dev's orchestrator): Evani.app's live version
// can't be folded in because this PC has its own differing copy of the block's code. The column no longer blocks: its
// round is built on this PC's own copy, and Evani.app's live version is the bar the round must beat (its score is the
// base score); it is sent only if it does (the one bar, commonsQuality.ts). The check's proof says so (`over_live`).
// When the round loses, the flow takes live over local (`takeLive`, below), never over files other blocks share.
export interface OverLive {
  // The live version that is the bar, and the files the engine named.
  version: string
  files: string[]
}
// What taking Evani.app's live version over this PC's own copy did (the engine's `fold --package … --over-local`).
export type TookLive =
  // Done: the new main-branch commit, and the commit of the copy it replaced (so it can be brought back).
  | { done: { version: string; commit: string; replaced: string; files: string[] } }
  // Kept this PC's copy (Bible TOOL-39): the engine showed that taking the live version (`live`) over it would break the
  // build, the catalogue or other blocks, so its `keep-local` recorded this copy as the block's local version (`version`,
  // at `commit`). The next round builds on it; it is never sent, and live stays the bar.
  | { kept: { live: string; version: string; commit: string; words: string; breaks: string[] } }
  // Not now, and nothing changed: Hold all, the live version moved on, the website or the engine said "not now". The
  // next run on this block tries again.
  | { skipped: string }
  // It needs the owner's decision (the column blocks with this one reason): files other blocks share, files with
  // uncommitted changes, or an engine that can't take live over local yet.
  | { refused: { code: string; words: string } }
// A block whose copy here is a round the owner turned down (28 Nov 2026, Evani.Dev column 143, Wave foam: round 12 went
// live, round 13 was folded, sent and turned down, and this PC's shared copy kept round 13 as the block's version, so the
// composite Oceans built round 3 on it and its hand-in was refused). What putting it right did (`putBack`): the live
// version taken over that copy as takeLive does, or `none`: nothing of the block is live, so there is nothing to put
// back (the turned-down round is the only code there is: it is never built from, `waiting` names a round of the block
// still waiting for the owner's approval); `same`: this PC's copy is not a turned-down round, or is the live version.
export type PutBack = TookLive | { none: { n: number; waiting: number | null } } | { same: string | null }
// The engine's answers for "this engine has no such option" (an engine from before `--over-local` and `--explain`): it
// names the option as unknown, or answers with its usage line, which does not list --over-local. Before 25 Nov 2026 any
// `bad-arguments` counted, so the engine's own "this project has no branch main" read as the option missing.
const NO_SUCH_OPTION = /unexpected argument|unrecognized (?:sub)?command|unknown (?:flag|option|argument|command)|try '--help'|usage:/i
export const engineLacks = (a: { code: string; words: string }): boolean => a.code === 'unknown-flag' || ((a.code === 'bad-arguments' || a.code === 'error') && NO_SUCH_OPTION.test(a.words) && !/--over-local/.test(a.words))
// The column's own reference picture and prompt, for a block Evani.app has nothing of (a first version).
export interface OwnLock {
  reference: Buffer
  ext: string
  prompt: string
  // Who made the reference picture (an image generator's name) and when, as the column's own record of it says. The
  // pack writes it into the package (handin.ts reference); never made up when it is not known.
  generator?: string
  made?: string
}
// The owner's Go or Retry on a block with no reference of its own: Evani.App makes one (makeReference.ts). `making`: a
// picture is on its way, so the check waits; `failed`: none could be made for this step, so the column is blocked with
// why; null: nothing to make here.
export type OwnMaking = { making: string } | { failed: string } | null
export interface SyncOptions {
  // The project the columns are of, and this install of Evani.App: together, who holds a claim.
  project: string
  install: string
  ledger: Pick<Ledger, 'block' | 'blocks' | 'round' | 'rounds' | 'column' | 'columns' | 'append'> & Partial<Pick<Ledger, 'tail' | 'lineage' | 'retired' | 'hiddenRound'>>
  gate: Pick<Gate, 'closed'>
  artefacts: Pick<ArtefactStore, 'put' | 'has'> & Partial<Pick<ArtefactStore, 'get'>>
  engine: Engine
  site: CommonsSite
  now: () => number
  // Where downloaded versions are unpacked, one folder each: "<block>-<version>".
  packagesDir: string
  own?(block: string): OwnLock | null | Promise<OwnLock | null>
  // A first version's own prompt that breaks the package's prompt rule, put to the catalogue's current wording when that
  // keeps it (makeReference.ts rewordOwnPrompt): `ok`, or why not. Left out: such a column stops once with the reason.
  reword?(block: string): { ok: true } | { ok: false; why: string } | Promise<{ ok: true } | { ok: false; why: string }>
  // A block with no reference of its own: its making for this online check (step id). Left out: nothing is made.
  makeOwn?(block: string, stepId: string, column: string): OwnMaking | Promise<OwnMaking>
  // The blocks a composite is built from (the tree's needs). Left out: what the engine's own index names.
  parts?(block: string): string[] | Promise<string[]>
  // A block a composite needs has no version: it gets a column (adding the same block's column twice is one column).
  needColumn?(block: string): void | Promise<void>
  // The blocks a round of the item asked for that it has no catalogue link to yet (block.needed, asked.ts): parts like the
  // catalogue's, so the item waits for their finished versions and is built from exactly those.
  asked?(block: string): string[] | Promise<string[]>
  // Every spelling of a block, its canonical id first (blockId.ts: a material's long key, then the engine's short one).
  // Evani.app and this PC's checkout are asked under each, so a block kept under an alias is still that block, and an
  // alias is never handed in as a block of its own. Left out: every id is its own.
  forms?(block: string): string[]
  // A round that should have been handed in and was not: it goes to the hand-in queue, before any build.
  missed?(round: string): void | Promise<void>
  // The hand-in's two steps for the queue (a missed hand-in is folded already). Left out: the queue only lists.
  handin?: Pick<Handin, 'pack' | 'send'>
  // A file of this PC's checkout, by its engine path (null: not there), for the fold's check of a Cargo.toml change
  // against the checkout's own copy. Left out: that check is not made (tests of other parts).
  checkoutFile?(p: string): Buffer | null
  // The trusted-model list (commonsTrust.ts), for the heartbeat's one re-check of a round judged against a local version
  // that can never be sent. Left out: no such re-check.
  trusted?(): Promise<TrustedList>
  // Why a round's scores may not go on under `now` (the lock Evani.app holds for its block; left out for a block it holds
  // nothing of: the lock of its column's online check), or null: the one identity check of what its review was scored
  // against (index.ts, scoredAgainst.ts). The re-judge queues no round it refuses; the queue's pack and send ask it again
  // (handin.ts scoredUnder). Left out: the re-judge leaves that to the pack and the send.
  scoredUnder?(round: RoundRecord, now?: { reference_sha256: string; prompt_version: number; prompt_sha256: string }): Promise<string | null>
  // One plain sentence for the orchestrator when the heartbeat flags something new.
  notice?(words: string): void | Promise<void>
  // A round that waited for the owner's approval and that he turned down on Evani.app (the heartbeat saw it go from held
  // to his Reject): the round as it is now and his reason ('' when he gave none). Told once, by the beat that sees it.
  rejected?(round: RoundRecord, why: string): void | Promise<void>
  // Every beat that finished (its `heartbeat.done` written), Hold all or not: the reconcile pass of finished rounds that
  // were never handed in (index.ts reconcile, 4 Dec 2026) runs after it. Its own failure never fails the beat.
  beaten?(report: HeartbeatReport): void | Promise<void>
  // What sync remembers between runs: which receipts Evani.app has, and hand-ins it refused for good. A small file
  // of its own; losing it costs one round of asking again.
  stateFile?: string
  // The schedule's timer (tests pass a clock of their own).
  timer?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
}
// What one heartbeat did.
export interface HeartbeatReport {
  // False: Evani.app or the engine could not say right now, so nothing was compared (see `words`).
  ok: boolean
  // Hold all was on: it compared, flagged and read, and started nothing.
  held: boolean
  words: string
  blocks: number
  // Blocks whose live version was folded into this PC's checkout.
  imported: string[]
  // Rounds on the missed hand-in queue after this beat, oldest first, and the ones it handed in.
  queued: string[]
  sent: string[]
  // Every block that has a flag now, and the flags that are new ("<block>: <flag>").
  flagged: Record<string, BlockFlag[]>
  fresh: string[]
  // Round receipts stored on Evani.app, and read from it into this ledger.
  receipts: { stored: number; read: number }
  // What could not be done this time, one plain line each.
  problems: string[]
}
// What a claim answers: held until a time, a wait (another holder's claim, or the website cannot say right now), or
// a refusal with a code.
export type Claimed = { until: string } | { wait: WaitReason; until: string; words: string } | { refused: { code: string; words: string; final: boolean } }
export interface Renewed {
  // Still this PC's, with the new time.
  renewed: { column: string; block: string; until: string }[]
  // Another PC holds it now (this PC's lease had run out): the column waits until that claim ends.
  lost: { column: string; block: string; until: string; words: string }[]
  // The website could not say (offline, busy, signed out): nothing is known and nothing is changed.
  unknown: { column: string; block: string; words: string }[]
}
export interface Sync {
  checkOnline(effect: Pick<CheckEffect, 'step_id' | 'column' | 'block'>): Promise<StepOutcome>
  // A run built on this PC's own copy over an adopt conflict ended without beating live (`version`): Evani.app's live
  // version is taken over this PC's copy, and the replaced commit is logged so it can be brought back. Files other blocks
  // share are never taken over: that is a refusal naming them and the blocks that use them.
  // `known`: the files the online check's conflict named (for the notice when the engine can't say more).
  // `keepOnly`: only keep this PC's copy when taking live would break something (TOOL-39); never take live over it.
  takeLive(block: string, column: string, version: string, known?: readonly string[], opts?: { keepOnly?: boolean; lead?: string }): Promise<TookLive>
  // This PC's copy of a block is a round the owner turned down: Evani.app's live version is taken over it (takeLive, every
  // guard of Bible TOOL-39; a new commit, the replaced one kept), so neither the block's next round nor a block built from
  // it is ever built on, or checked against, the turned-down round. The heartbeat, a composite's online check and a
  // composite's hand-in ask it. `column`: the column the line is written on ('' for none).
  putBack(block: string, column: string): Promise<PutBack>
  claim(block: string, column: string): Promise<Claimed>
  // One ask per column that is still at work (the website has no batch renew). A held or stopped column is left
  // out: its claim runs out by itself, so a PC that is on hold blocks nobody.
  renew(columns: readonly string[]): Promise<Renewed>
  // Lets a block go now. True: the website took it (or this PC did not hold it any more).
  release(block: string): Promise<boolean>
  // Compares every block with Evani.app. Asked while one runs: that same one. `pull`: read the account's receipts
  // again (the first beat of a session always does).
  heartbeat(o?: { pull?: boolean }): Promise<HeartbeatReport>
  // The missed hand-in queue (round ids, oldest first), and handing in what is on it, one round at a time.
  queue(): string[]
  drain(): Promise<string[]>
  // Asks Evani.app now what became of every round this PC holds as waiting for approval (the owner's approve or reject
  // on the website): a decision is written to the round like the heartbeat's; how many rounds it settled.
  checkHeld(): Promise<number>
  // What Evani.app last confirmed about each round still waiting here, by round id: still waiting, still being checked,
  // or never received, and when (commonsHandin.ts turns it into the Workshop's state).
  handins(): Record<string, HandinCheck>
  // The schedule: a beat now, then one timer: waiting rounds checked every 2 minutes while any wait, claims every 10
  // minutes and beats every 30.
  start(o?: { beat?: boolean }): void
  stop(): void
  // Resolves when no beat and no hand-in of the queue is running.
  settled(): Promise<void>
}

// A block as the website's index lists it.
interface Online {
  kind: string
  live: { version: string; content_hash: string; score: ScoreRecord } | null
  reference_sha256: string
  prompt: { id: string; version: number; sha256: string }
}
// A block as this PC's engine checkout holds it.
interface Local {
  version: string
  // The score it was given, when the engine's index has one that can be read.
  score: ScoreRecord | null
  commit: string
  // The round of this ledger that it is, and whether that round's review is trusted.
  round: string | null
  trusted: boolean
  // A copy the engine's `keep-local` recorded (source "kept-local"): never a round, never trusted, never sent, and the
  // live version it was kept over (null when the row does not say).
  kept?: { over: string | null }
  // The engine's index still names another id for this round (the fold's): the round was packed again since, and the
  // engine was not told (handin.ts tellEngine). `version` is the id it was packed as; the heartbeat tells the engine
  // once that id is live (2026-11-26).
  engineHas?: string
  // The round the owner turned down on Evani.app (his Reject, 2026-11-26): it stays folded in this PC's checkout, but it
  // is never the base of a new round or a composite's part while anything else builds, and never the bar (rivalOf).
  refused?: { n: number; why: string }
}
interface LocalIndex {
  engine: string
  rows: Map<string, Record<string, unknown>>
}
interface Lock {
  reference_sha256: string
  prompt_id: string
  prompt_version: number
  prompt_sha256: string
  first: boolean
  // A first version's own reference: who made it, when the column's record says (index.ts referenceOf reads it).
  maker?: { generator: string; made: string | null }
}
type Or<T> = T | { out: StepOutcome }

const SHA_RE = /^[0-9a-f]{64}$/
const HASH12_RE = /^[0-9a-f]{12}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const CONTENT_RE = /^sha256:[0-9a-f]{64}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const ID_RE = /^[A-Za-z0-9._:-]{1,100}$/
export const QUEUE_WAIT_MS = 300_000
export const BLOCKS_WAIT_MS = 600_000
export const CLAIM_WAIT_MS = 300_000
export const HEARTBEAT_MS = 1_800_000
export const RENEW_MS = 600_000
// How often rounds waiting for the owner's approval on Evani.app are asked about, while any wait (2026-11-26, Evani.Dev
// columns 84, 85 and 119: his approve and reject reached the Workshop only with the next 30-minute heartbeat). One small
// read per waiting round; nothing is asked when none waits. RENEW_MS and HEARTBEAT_MS are whole multiples of it.
export const PENDING_MS = 120_000
// How long the online check waits before it asks the engine once more for a commit its "already" answer left out.
export const NO_COMMIT_WAIT_MS = 60_000
// How long the online check waits when taking the live version over a turned-down round's copy said "not now".
export const TAKE_LIVE_WAIT_MS = 120_000
// The engine's waits as the machine's reasons: another fold holds the lock (queue); the rest are "not now".
const ENGINE_WAIT: Record<string, WaitReason> = { 'lock-held': 'queue', 'main-checkout-overlap': 'busy', 'main-moved': 'busy' }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
const sha256 = (b: Uint8Array | string): string => crypto.createHash('sha256').update(b).digest('hex')
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
// The code of a column stopped because its reference prompt breaks the package rule (40 to 1,500 characters of plain text).
export const PROMPT_RULE = 'prompt-rule'
const refused = (code: string, words: string, final: boolean): { out: StepOutcome } => ({ out: { refused: { code, words, final } } })

// A score as a record holds it, or null when nothing of it can be read (never a made-up one).
export function scoreOf(v: unknown): ScoreRecord | null {
  if (!isObj(v)) return null
  const out: ScoreRecord = {}
  if (num(v.total, 0, 100)) out.total = v.total
  if (num(v.stars, 0, 5)) out.stars = v.stars
  if (isObj(v.cats) && SCORE_CATS.every((c) => num((v.cats as Record<string, unknown>)[c], 0, 20))) {
    const cats = v.cats as Record<string, number>
    out.cats = { silhouette: cats.silhouette, structure: cats.structure, material: cats.material, colour: cats.colour, lighting: cats.lighting }
  }
  return out.total === undefined && out.stars === undefined ? null : out
}
// The live version a kept copy was kept over, as the engine's status row says it (`kept.over_live`, a version or
// { version }), or null.
function keptOverOf(row: Record<string, unknown>): string | null {
  const k = isObj(row.kept) ? row.kept : row
  const o = isObj(k.over_live) ? k.over_live.version : k.over_live
  return typeof o === 'string' && HASH12_RE.test(o) ? o : null
}
// What kind of file a picture is, by its first bytes.
function pictureExt(b: Uint8Array): string {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'jpg'
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp'
  return 'bin'
}
function kindOf(block: string, composite: boolean, ...said: unknown[]): BlockKind {
  for (const k of said) if (typeof k === 'string' && (BLOCK_KINDS as readonly string[]).includes(k)) return k as BlockKind
  if (/^scene-/.test(block)) return 'scene'
  // A catalogue material, under either of its ids (column 112's short key was kept as a model).
  if (/^material-/.test(block)) return 'material'
  return composite ? 'mix' : 'model'
}

export function openSync(options: SyncOptions): Sync {
  const { project, install, ledger, gate, artefacts, engine, site, packagesDir } = options
  const now = options.now
  const iso = (ms = now()): string => new Date(ms).toISOString()
  const until = (ms: number): string => iso(now() + ms)
  // One block under each of its ids (options.forms): the canonical first.
  const formsOf = (block: string): string[] => {
    const f = options.forms ? options.forms(block) : []
    return f.length ? f : [block]
  }
  const canonOf = (block: string): string => formsOf(block)[0]
  const isAliasId = (block: string): boolean => canonOf(block) !== block
  // The first entry of a map under one of the block's ids, the canonical first.
  function pick<T>(m: Map<string, T>, block: string): T | undefined {
    for (const f of formsOf(block)) if (m.has(f)) return m.get(f)
    return undefined
  }

  // A reply that is neither an answer nor a wait: one refusal. It may pass later unless the caller says otherwise.
  function siteRefusal(r: SiteReply, what: string): { out: StepOutcome } {
    if (r.status === 401 || r.status === 403) return refused('signed-out', `Evani.app did not answer ${what}: this PC is not signed in to an account that may ask (${siteWords(r, String(r.status))})`, false)
    const code = typeof r.data?.error === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(r.data.error) ? r.data.error : 'site-error'
    return refused(code, siteWords(r, `Evani.app did not answer ${what} (${r.status})`), false)
  }
  const engineOut = (a: Exclude<EngineAnswer, { ok: true }>): { out: StepOutcome } => {
    if ('wait' in a) return { out: { wait: ENGINE_WAIT[a.wait.reason] ?? 'busy', until: until(Math.max(15, a.wait.retry_after_s) * 1000), words: a.wait.words } }
    return { out: { refused: a.refused } }
  }

  // ---- 1. The website's index: every listed block in one read, asked again only when it changed (its ETag). ----
  let kept: { etag: string; blocks: Map<string, Online | null> } | null = null
  function onlineOf(row: unknown): [string, Online | null] | null {
    if (!isObj(row) || typeof row.block !== 'string' || !BLOCK_RE.test(row.block)) return null
    const p = row.prompt
    const l = row.live
    const score = isObj(l) ? scoreOf(l.score) : null
    const ok =
      typeof row.reference_sha256 === 'string' && SHA_RE.test(row.reference_sha256) && isObj(p) && p.id === `${row.block}/prompt` && Number.isInteger(p.version) && (p.version as number) >= 1 && typeof p.sha256 === 'string' && SHA_RE.test(p.sha256) &&
      (l === null || (isObj(l) && typeof l.version === 'string' && HASH12_RE.test(l.version) && typeof l.content_hash === 'string' && CONTENT_RE.test(l.content_hash) && l.content_hash.slice(7, 19) === l.version && score !== null))
    // A row that cannot be read is kept as "unreadable": its block is never taken for a block Evani.app does not have.
    if (!ok) return [row.block, null]
    const prompt = p as { id: string; version: number; sha256: string }
    return [row.block, { kind: typeof row.kind === 'string' ? row.kind : '', live: isObj(l) ? { version: l.version as string, content_hash: l.content_hash as string, score: score as ScoreRecord } : null, reference_sha256: row.reference_sha256 as string, prompt: { id: prompt.id, version: prompt.version, sha256: prompt.sha256 } }]
  }
  async function readIndex(what: string): Promise<Or<{ blocks: Map<string, Online | null> }>> {
    const r = await site.request('GET', '/v1/public/commons/index', undefined, undefined, kept ? { 'if-none-match': kept.etag } : undefined)
    const wait = siteWait(r, now(), what)
    if (wait) return { out: wait }
    if (r.status === 304 && kept) return { blocks: kept.blocks }
    if (r.status !== 200 || !isObj(r.data) || !Array.isArray(r.data.blocks)) return siteRefusal(r, what)
    const blocks = new Map<string, Online | null>()
    for (const row of r.data.blocks as unknown[]) {
      const read = onlineOf(row)
      if (read) blocks.set(read[0], read[1])
    }
    kept = typeof r.etag === 'string' && r.etag ? { etag: r.etag, blocks } : null
    return { blocks }
  }

  // ---- 2. The claim (W-3): taken, or renewed when this install and project hold it already. ----
  async function claimNow(block: string, column: string, what: string): Promise<Or<{ until: string }>> {
    const r = await site.request('POST', '/v1/harness/commons/claims', { block, install, project, column })
    const wait = siteWait(r, now(), what)
    if (wait) return { out: wait }
    if (r.status !== 200 || !isObj(r.data)) return siteRefusal(r, what)
    if (r.data.ok === true && typeof r.data.until === 'string' && ISO_RE.test(r.data.until)) return { until: r.data.until }
    const w = r.data.wait
    if (r.data.ok === false && isObj(w)) {
      const ends = typeof w.until === 'string' && ISO_RE.test(w.until) ? w.until : until(CLAIM_WAIT_MS)
      const who = w.install === install ? 'Another project on this PC' : `Another PC of this account (${line(w.install, 'its name is not known')})`
      // The block's record names who holds it now, when that is news.
      const holder = { install: w.install, project: w.project, column: w.column, until: ends }
      if (claimProblem(holder) === null) await noteHolder(block, holder as Holder, column, 'claim.lost', `${who} holds ${block} now`)
      return { out: { wait: 'claim', until: ends, words: `${who} is working on this block, so this column waits until its claim runs out` } }
    }
    return refused('site-error', 'Evani.app answered the claim with something that is neither a claim nor a wait', false)
  }
  // Writes who holds a block into its record, only when the holder changed (a renewal moves the time and nothing
  // else, so it writes nothing). A block with no record yet gets one from its first online check.
  type Holder = NonNullable<BlockRecord['claim']>
  const mineIs = (c: BlockRecord['claim']): boolean => c !== null && c.install === install && c.project === project
  async function noteHolder(block: string, holder: Holder | null, column: string, type: 'claim.taken' | 'claim.lost', words: string): Promise<void> {
    const was = ledger.block(block)
    if (was === null) return
    const same = was.claim === null ? holder === null : holder !== null && was.claim.install === holder.install && was.claim.project === holder.project
    // "Lost" is only ever written over a claim this PC held: another PC's claim passing to a third is not this PC's news.
    if (same || (type === 'claim.lost' && !mineIs(was.claim))) return
    try {
      await ledger.append({ at: iso(), who: 'sync', type, words, data: { block, holder }, ...(COLUMN_ID_RE.test(column) ? { column } : {}) }, { block: { ...structuredClone(was), claim: holder } })
    } catch {
      // The ledger is read-only or closed: the claim itself is the website's, and stands.
    }
  }

  async function claim(block: string, column: string): Promise<Claimed> {
    if (typeof block !== 'string' || !BLOCK_RE.test(block) || typeof column !== 'string' || !COLUMN_ID_RE.test(column) || column.slice(0, column.lastIndexOf(':')) !== project || !ID_RE.test(install)) {
      return { refused: { code: 'bad-arguments', words: 'A claim names a block and one of this project’s columns', final: true } }
    }
    const closed = gate.closed(column)
    if (closed !== null) return { wait: 'held', until: HOLD_UNTIL, words: closed.words }
    const c = await claimNow(block, column, 'the claim')
    if ('out' in c) return c.out as Claimed
    await noteHolder(block, { install, project, column, until: c.until }, column, 'claim.taken', `This PC holds ${block}`)
    return c
  }

  async function renew(columns: readonly string[]): Promise<Renewed> {
    const out: Renewed = { renewed: [], lost: [], unknown: [] }
    for (const column of [...new Set(columns)]) {
      const c = typeof column === 'string' ? ledger.column(column) : null
      // A code item (a mechanic) stays in its project: Evani.app holds no claim of it.
      if (c === null || isCodeBlock(c.block) || gate.closed(column) !== null) continue
      const r = await claim(c.block, column)
      if ('until' in r && !('wait' in r)) out.renewed.push({ column, block: c.block, until: r.until })
      else if ('wait' in r && r.wait === 'claim') out.lost.push({ column, block: c.block, until: r.until, words: r.words })
      else out.unknown.push({ column, block: c.block, words: 'wait' in r ? r.words : r.refused.words })
    }
    return out
  }

  async function release(block: string): Promise<boolean> {
    if (typeof block !== 'string' || !BLOCK_RE.test(block)) return false
    // A code item was never claimed on Evani.app: there is nothing to let go of.
    if (isCodeBlock(block)) return true
    // Nor was an own item's block (5.77): Evani.app is never asked about it.
    if (isOwnBlock(block)) return true
    const r = await site.request('DELETE', `/v1/harness/commons/claims/${block}`, undefined, { install, project })
    if (r.status !== 200 || !isObj(r.data) || r.data.ok !== true) return false
    const was = ledger.block(block)
    if (was !== null && mineIs(was.claim)) await noteHolder(block, null, was.claim?.column ?? '', 'claim.lost', `This PC let go of ${block}`)
    return true
  }

  // ---- This PC's checkout, as the engine's own index lists it. ----
  async function localIndex(): Promise<Or<LocalIndex>> {
    const a = await engine.commons(['status'])
    if (!a.ok) return engineOut(a)
    const e = a.proof.engine
    if (!isObj(e) || typeof e.commit !== 'string' || !COMMIT_RE.test(e.commit) || !Array.isArray(a.proof.blocks)) return refused('error', 'The engine’s index answered without its commit and its blocks', false)
    const rows = new Map<string, Record<string, unknown>>()
    for (const row of a.proof.blocks as unknown[]) if (isObj(row) && typeof row.block === 'string' && BLOCK_RE.test(row.block)) rows.set(row.block, row)
    return { engine: e.commit, rows }
  }
  function localOf(block: string, row: Record<string, unknown> | undefined): Local | null {
    if (!row || typeof row.version !== 'string' || !HASH12_RE.test(row.version)) return null
    // The commit that holds it: the engine's row, else this PC's own record of folding that very version in (2026-11-26,
    // rocks-pebbles@photoreal: the engine works its row's commit out from the version's round commit, and a live version
    // made on another checkout has a round commit this one's main line never had, so the row says none). The heartbeat's
    // fold read that record ("the live version 479c7e1bfeaf was folded into this PC's checkout") and this read only the
    // row ("nothing here; missing-local") 26 s later, and every beat folded it in again. One source for both now.
    const commit = typeof row.commit === 'string' && COMMIT_RE.test(row.commit) ? row.commit : importedCommit(block, row.version)
    if (commit === null) return null
    // A kept copy (the engine's keep-local): this PC's version with no round and no score, so it never beats anything
    // and is never handed in; composites build on it like any local version.
    if (row.kept_local === true || row.source === 'kept-local') return { version: row.version, score: null, commit, round: null, trusted: false, kept: { over: keptOverOf(row) } }
    // The round it is: the one this ledger folded as this version, or the one the engine's record names.
    const mine = ledger.block(block)?.local
    // 2026-11-25: the engine's round that this ledger folded and then packed again under a new version id (its first
    // package could not go as it was, handin.ts) is this PC's under the id it is packed as; the engine's record keeps
    // the fold's (columns 76 and 69 went up so, before the block's record learnt the new id).
    const engineRound = isRoundId(row.round) ? ledger.round(row.round) : null
    const packedAs = engineRound !== null && engineRound.fold !== null && engineRound.pack !== null && engineRound.pack.version !== row.version ? engineRound.pack.version : null
    const version = packedAs ?? row.version
    const id = mine && mine.version === version && mine.round !== null ? mine.round : isRoundId(row.round) ? row.round : null
    const round = id === null ? null : ledger.round(id)
    const why = ownerRejection(round?.send)
    return { version, score: scoreOf(row.score) ?? (mine && mine.version === version ? mine.score : null), commit, round: round === null ? null : round.round, trusted: round?.verdict?.trusted === true, ...(packedAs !== null ? { engineHas: row.version as string } : {}), ...(round !== null && why !== null ? { refused: { n: round.n, why } } : {}) }
  }
  // Is a composite's block at `built` still at that version now (`current`)? Not by the bare id (26 Nov 2026, Evani.Dev's
  // tree run: Flat terrain, Mountains and Mountain ranges flagged "built from an older version of one of its blocks" for
  // ever): a round packed again under a new id at its send (the fold's id, the package's, the id the engine was told) is
  // one version, and so is this PC's copy kept again over the same live version under a new id. What each id is comes
  // from the ledger's whole log (ledger.ts noteLineage), else from the engine's row naming the round it is; an id neither
  // knows is only itself. A newer round, or a live version folded in, is still another version.
  function identityOf(block: string, version: string, here: LocalIndex): string {
    for (const f of formsOf(block)) {
      const k = ledger.lineage?.(f, version)
      if (k) return k
    }
    for (const f of formsOf(block)) {
      const row = here.rows.get(f)
      if (row && row.version === version && isRoundId(row.round) && row.kept_local !== true && row.source !== 'kept-local') return `round:${row.round}`
    }
    return `v:${canonOf(block)}#${version}`
  }
  const sameVersion = (block: string, built: string, current: string, here: LocalIndex): boolean => built === current || identityOf(block, built, here) === identityOf(block, current, here)
  const localBeats = (local: Local | null, live: Online['live']): boolean => local !== null && local.score !== null && beats(local.score, live?.score ?? null)
  // Can this PC's version stand as the bar a new round must beat to be sent? Only when it could be sent itself: a trusted
  // round of this ledger, with a score, kept under the block's own id. 26 Nov 2026, Evani.Dev's column 108 (pine needles):
  // after column.rekey its round 2, reviewed by a trusted reviewer under the long id, was judged against round 1, which
  // sits under the old short id and is refused at the send for good (alias-id); round 2 scored lower in one category,
  // so nothing could ever be sent although Evani.app had no version at all. Such a version is still built on, never the bar.
  // A round the owner turned down is never the bar either: its score must not keep a new round from being sent.
  const rivalOf = (local: Local | null): boolean => {
    if (local === null || local.round === null || !local.trusted || local.score === null || local.refused) return false
    const r = ledger.round(local.round)
    return r !== null && !isAliasId(r.block)
  }

  // ---- 4. The lock: the reference picture and the prompt's words, kept by their hashes. ----
  async function keep(bytes: Uint8Array, ext: string, expect: string, code: string, words: string): Promise<{ out: StepOutcome } | null> {
    try {
      await artefacts.put(bytes, ext, { expect })
      return null
    } catch (error) {
      if (error instanceof ArtefactRefusal && error.code === 'picture-hash-mismatch') return refused(code, words, false)
      return refused('error', `It could not be kept: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
  }
  // A certified prompt (Evani.app's, locked) that its own package rule refuses: no round of it can be sent, and only Evani.app's
  // prompt changing clears it, so the column stops once with that one reason before anything is built (never a try, never a
  // loop; 3 Dec 2026, Evani.Dev column 205 ground mist: 1,503 characters, every pack refused after its build and review).
  function certifiedPromptRefusal(words: string): { out: StepOutcome } | null {
    if (referencePromptProblem(words.trim(), true) === null) return null
    return refused(PROMPT_RULE, (`Its certified reference prompt on Evani.app is ${words.trim().length.toLocaleString('en-GB')} characters, and Evani.app takes a package’s prompt of at most ${PROMPT_MAX.toLocaleString('en-GB')}, so no round of it could ever be sent. The prompt on Evani.app needs shortening first; nothing is built until then`.slice(0, 380)), true)
  }
  async function lockOf(block: string, online: Online | null | undefined, step?: { id: string; column: string }): Promise<Or<Lock>> {
    if (online) {
      const lock: Lock = { reference_sha256: online.reference_sha256, prompt_id: online.prompt.id, prompt_version: online.prompt.version, prompt_sha256: online.prompt.sha256, first: false }
      if (artefacts.has(lock.reference_sha256) !== null && artefacts.has(lock.prompt_sha256) !== null) {
        let words: string | null = null
        try {
          words = artefacts.get ? (await artefacts.get(lock.prompt_sha256)).toString('utf8') : null
        } catch {
          words = null
        }
        return (words !== null ? certifiedPromptRefusal(words) : null) ?? lock
      }
      const [asset, style] = block.split('@')
      const r = await site.request('GET', `/v1/public/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`)
      const wait = siteWait(r, now(), 'the online check')
      if (wait) return { out: wait }
      const item = r.status === 200 && isObj(r.data) && isObj(r.data.item) ? r.data.item : null
      if (item === null) return siteRefusal(r, 'the block’s page')
      if (typeof item.prompt !== 'string' || item.prompt === '') return refused('site-error', 'Evani.app’s page of the block has no certified prompt', false)
      const prompt = Buffer.from(item.prompt, 'utf8')
      const bad = await keep(prompt, 'txt', lock.prompt_sha256, 'prompt-mismatch', 'The prompt Evani.app served is not the certified prompt its index names: it was just changed, so the check is made again')
      if (bad) return bad
      if (artefacts.has(lock.reference_sha256) === null) {
        if (typeof item.reference_path !== 'string' || !item.reference_path.startsWith('/')) return refused('site-error', 'Evani.app’s page of the block does not say where its reference picture is', false)
        const picture = await site.download(item.reference_path, MAX_REFERENCE_ORIGINAL_BYTES)
        if (picture === null) return { out: { wait: 'offline', until: until(120_000), words: 'The locked reference picture could not be read from Evani.app, so the online check waits' } }
        const other = await keep(picture, pictureExt(picture), lock.reference_sha256, 'reference-mismatch', 'What Evani.app served is not the locked reference picture its index names, so nothing is locked on it')
        if (other) return other
      }
      return certifiedPromptRefusal(item.prompt) ?? lock
    }
    let own = (await options.own?.(block)) ?? null
    // A first version's own prompt (never certified) that Evani.app would refuse in every pack takes the catalogue's current
    // wording when that keeps the rule; otherwise the column stops once, before anything is built (3 Dec 2026, column 205).
    if (own !== null && typeof own.prompt === 'string' && own.prompt.trim() !== '' && referencePromptProblem(own.prompt.trim()) !== null) {
      const n = own.prompt.trim().length
      const fixed = options.reword ? await Promise.resolve(options.reword(block)).catch((error): { ok: false; why: string } => ({ ok: false, why: line((error as Error)?.message, 'it failed') })) : { ok: false as const, why: 'no catalogue wording was looked for' }
      if (fixed.ok) own = (await options.own?.(block)) ?? null
      if (!fixed.ok || own === null || referencePromptProblem(own.prompt.trim()) !== null) return refused(PROMPT_RULE, (`This block’s own reference prompt is ${n.toLocaleString('en-GB')} characters, and Evani.app takes plain text of ${PROMPT_MIN} to ${PROMPT_MAX.toLocaleString('en-GB')} characters only, so no round of it could ever be sent: ${fixed.ok ? 'the new wording could not be read back' : fixed.why}. Its catalogue wording needs shortening; nothing is built until then`.slice(0, 380)), true)
    }
    if (own === null || !Buffer.isBuffer(own.reference) || own.reference.length === 0 || typeof own.prompt !== 'string' || own.prompt.trim() === '') {
      // The owner's Go or Retry makes them, the way the old tab did (makeReference.ts): the check waits while the
      // picture is made, and reads it from the block's folder on its next try.
      const making = step && options.makeOwn ? await options.makeOwn(block, step.id, step.column) : null
      if (making !== null && 'making' in making) return { out: { wait: 'busy', until: until(OWN_MAKING_WAIT_MS), words: line(making.making, 'The reference picture is being made') } }
      // The card's words (24 Nov 2026, column 69): what is missing and the way to make it, plainly. The orchestrator's
      // notice says where the files go (notice.ts).
      if (making !== null && 'failed' in making) return refused('no-reference', `${line(making.failed, 'The reference picture could not be made').replace(/\.$/, '')}. ${NO_REFERENCE_RETRY}`.slice(0, 380), true)
      return refused('no-reference', NO_REFERENCE_WORDS, true)
    }
    const prompt = Buffer.from(own.prompt, 'utf8')
    const generator = typeof own.generator === 'string' ? own.generator.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) : ''
    const made = typeof own.made === 'string' && own.made.trim() !== '' ? own.made.trim().slice(0, 40) : null
    const lock: Lock = { reference_sha256: sha256(own.reference), prompt_id: `${block}/prompt`, prompt_version: 1, prompt_sha256: sha256(prompt), first: true, ...(generator !== '' ? { maker: { generator, made } } : {}) }
    const bad = (await keep(own.reference, /^[a-z0-9]{1,8}$/.test(own.ext) ? own.ext : pictureExt(own.reference), lock.reference_sha256, 'error', 'The column’s own reference picture could not be kept')) ?? (await keep(prompt, 'txt', lock.prompt_sha256, 'error', 'The column’s own prompt could not be kept'))
    return bad ?? lock
  }

  // ---- 5. The live version into this PC's checkout: downloaded once, folded in by one engine command. ----
  const manifestHash = (dir: string): string | null => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8')) as { content_hash?: unknown }
      return typeof m.content_hash === 'string' ? m.content_hash : null
    } catch {
      return null
    }
  }
  async function download(block: string, live: NonNullable<Online['live']>, dir: string): Promise<{ out: StepOutcome } | null> {
    const [asset, style] = block.split('@')
    const r = await site.request('GET', `/v1/harness/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}/versions/${live.version}/package`)
    const wait = siteWait(r, now(), 'the download of the live version')
    if (wait) return { out: wait }
    if (r.status !== 200 || !isObj(r.data) || typeof r.data.url !== 'string') return siteRefusal(r, 'the download of the live version')
    const zip = await site.download(r.data.url, MAX_COMMONS_ZIP_BYTES)
    if (zip === null) return { out: { wait: 'offline', until: until(120_000), words: 'The live version could not be downloaded from Evani.app, so the online check waits' } }
    const changed = refused('package-changed', `What Evani.app served for ${block} is not the version that is live (${live.version}), so it is not folded in`, false)
    if (typeof r.data.sha256 === 'string' && sha256(zip) !== r.data.sha256) return changed
    let files
    try {
      files = readCommonsZip(zip)
    } catch (error) {
      return refused('not-a-package', `The live version of ${block} is not a package that can be read: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
    if (contentHashOf(files) !== live.content_hash) return changed
    // Written beside its place and moved in whole, so a folder that is there is a whole package.
    const tmp = `${dir}.part-${process.pid}-${now()}`
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
      for (const f of files) {
        const to = path.join(tmp, ...f.path.split('/'))
        if (!path.resolve(to).startsWith(path.resolve(tmp) + path.sep)) return changed
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.writeFileSync(to, f.body)
      }
      fs.rmSync(dir, { recursive: true, force: true })
      fs.renameSync(tmp, dir)
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true })
      return refused('error', `The live version could not be written out: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
    return null
  }
  const starsOf = (live: NonNullable<Online['live']>): string => String(live.score.stars ?? (live.score.total ?? 0) / 20)
  // A live version is folded into this PC's checkout, and so built in every round after it, only when its package passes
  // Evani.commons's code checks as they are now (docs/evani-commons.md 2.5): its patch read strictly, only the engine
  // folders and file kinds, the files commons.json lists, no code that reaches outside the asset. The owner's approval on
  // Evani.app looks at pictures, not code, and a version approved under older checks is held to the new ones here. A
  // final refusal: the same package fails the same way every time, so the column says why instead of trying again.
  function unfoldable(block: string, version: string, dir: string): string | null {
    const no = (why: string): string => `Evani.app’s live version ${version} of ${block} isn’t folded into this PC’s checkout: ${why}`
    const checked = packageToBuild(dir)
    if ('problem' in checked) return no(checked.problem)
    // A change to a Cargo.toml (the dev scene's too: the fold takes the whole patch), worked out against this checkout's
    // own copy as the importer merges it: only its [features] may change (commonsPatchGate.ts cargoMergeProblem), whatever
    // the package's base copy says.
    if (options.checkoutFile && splitPatch(checked.patch).some((f) => isCargo(f.path))) {
      const code = packageCode(checked.files)
      if (typeof code === 'string') return no(`its Cargo.toml change can’t be worked out: ${code}`)
      const why = cargoMergeProblem(code, options.checkoutFile)
      if (why) return no(why)
    }
    return null
  }
  // The commit this PC's own records say holds a live version it folded in: the block's record, or the newest
  // `imported` line for that version.
  function importedCommit(block: string, version: string): string | null {
    const local = ledger.block(block)?.local
    if (local && local.version === version && COMMIT_RE.test(local.commit)) return local.commit
    const tail = ledger.tail?.(1000) ?? []
    for (let i = tail.length - 1; i >= 0; i--) {
      const l = tail[i]
      if (l.type !== 'imported' || !isObj(l.data) || l.data.version !== version || typeof l.data.commit !== 'string' || !COMMIT_RE.test(l.data.commit)) continue
      if (l.data.block === block || (l.data.block === undefined && typeof l.words === 'string' && l.words.startsWith(`${block}:`))) return l.data.commit
    }
    return null
  }
  // A live version whose "already" answer named no commit, asked once more (the key: "<block>#<version>").
  const noCommit = new Set<string>()
  // A live round's id the engine refused for good to record (the heartbeat's tell, "<block>#<version>"): not asked again
  // this session; the refusal is in the beat's problems.
  const untold = new Set<string>()
  // One at a time per block: two columns that need the same block's live version share one download and one fold.
  const importing = new Map<string, Promise<Or<{ commit: string }>>>()
  // The live version is this PC's own round, packed and sent before its fold, and its column is folding it now (on its
  // merge again or its fold): that fold brings the very round into the main branch. Importing the live package over it
  // first is what made the fold clash and sent the round back to merge again (2 Dec 2026, Evani.Dev columns 172, 176, 184),
  // so it is not imported meanwhile (3 Dec 2026). The column's own check is never held by it.
  function ownFoldOwed(block: string, version: string, column: string): string | null {
    const k = ledger.lineage?.(block, version) ?? null
    const r = k !== null && k.startsWith('round:') ? ledger.round(k.slice(6)) : null
    if (r === null || r.fold !== null || r.pack === null) return null
    const c = Object.values(ledger.columns(project)).find((x) => x.round === r.round && x.column !== column && (x.step === 'build' || x.step === 'fold') && x.stop === null && x.blocked === null)
    return c ? `round ${r.n} of ${block} is this PC’s own round, live as ${version}, and its column is folding it now: its fold brings it in, so it is not imported over it meanwhile` : null
  }
  function importLive(block: string, live: NonNullable<Online['live']>, column: string): Promise<Or<{ commit: string }>> {
    const owed = ownFoldOwed(block, live.version, column)
    if (owed !== null) return Promise.resolve({ out: { wait: 'busy' as WaitReason, until: until(TAKE_LIVE_WAIT_MS), words: line(owed, 'its own fold brings it in') } })
    const key = `${block}#${live.version}`
    const going = importing.get(key)
    if (going) return going
    const run = (async (): Promise<Or<{ commit: string }>> => {
      const dir = path.join(packagesDir, `${block}-${live.version}`)
      if (manifestHash(dir) !== live.content_hash) {
        const bad = await download(block, live, dir)
        if (bad) return bad
      }
      // Hold all or the stop may have come while it downloaded: nothing is folded then.
      const closed = gate.closed(column)
      if (closed !== null) return { out: { wait: 'held', until: HOLD_UNTIL, words: closed.words } }
      const unchecked = unfoldable(block, live.version, dir)
      if (unchecked !== null) return refused('not-a-package', unchecked, true)
      const a = await engine.commons(['fold', '--package', dir, '--server-score', starsOf(live)], { column, block })
      if (!a.ok) return engineOut(a)
      const commit = a.proof.commit
      if (typeof commit === 'string' && COMMIT_RE.test(commit)) {
        noCommit.delete(key)
        return { commit }
      }
      // Adopted already, and the engine's "already" answer named no commit (24 Nov 2026, column 71: live 479c7e1bfeaf
      // was imported at 06:29Z, and five online checks failed on the answer that followed). The commit is the one this
      // PC's own record of that import names; failing that, the engine is asked once more, and then the column blocks
      // with the one reason, without five tries.
      const kept = importedCommit(block, live.version)
      if (kept !== null) {
        noCommit.delete(key)
        return { commit: kept }
      }
      if (!noCommit.has(key)) {
        noCommit.add(key)
        return { out: { wait: 'busy', until: until(NO_COMMIT_WAIT_MS), words: `The engine says ${live.version} of ${block} is in this PC’s checkout already but did not name the commit that holds it, so it is asked once more` } }
      }
      noCommit.delete(key)
      return refused('no-commit', `Evani.app’s live version ${live.version} is in this PC’s checkout already, but neither the engine nor Evani.App’s own record names the commit that holds it, so this column stops here: Evani.Dev’s engine must name it`, true)
    })().finally(() => {
      importing.delete(key)
    })
    importing.set(key, run)
    return run
  }

  // ---- 6. A block a composite is built from: the version it is built from, or that it has none. ----
  async function partOf(part: string, blocks: Map<string, Online | null>, local: LocalIndex, column: string): Promise<Or<{ version: string } | { missing: true; clash?: string[]; why?: string }>> {
    // Under any of its ids: Evani.app keys it by the canonical one, this PC's checkout may by the engine's short one.
    const online = pick(blocks, part)
    if (online === null) return refused('site-error', `Evani.app’s index lists ${part} in a way that cannot be read, so the check is made again`, false)
    const live = online?.live ?? null
    const here = localOf(part, pick(local.rows, part))
    // A part whose copy here is a round the owner turned down (2026-11-26) is never built from: the composite takes the
    // part's live version, or waits on the part's own column (which takes live over that copy, or makes a new round).
    // 28 Nov 2026 (column 145, Oceans, built from Wave foam): the part's live version is taken over that copy here, as the
    // part's own check would (putBack: takeLive, every guard of TOOL-39), so the composite never waits on a column the
    // owner has not run again; with nothing live it waits, saying for what.
    if (here !== null && here.refused) {
      const back = await putBackOf(part, column, live, here, local.engine)
      if ('done' in back) return { version: back.done.version }
      if ('kept' in back) return { version: back.kept.version }
      if ('skipped' in back) return { out: { wait: 'busy', until: until(TAKE_LIVE_WAIT_MS), words: `${turnedDownLead(part, here.refused.n)}, so its live version is put back over this PC’s copy first: ${line(back.skipped, 'not now')}`.slice(0, 380) } }
      if ('refused' in back && back.refused.code === 'turned-down-clash') return { missing: true, why: back.refused.words }
      if ('refused' in back) return { missing: true, why: `${turnedDownLead(part, here.refused.n)}, and its live version could not be put back over this PC’s copy by itself: ${line(back.refused.words, 'no reason was given')}` }
      if ('none' in back) return { missing: true, why: noneWords(part, back.none) }
    }
    const mine = here !== null && here.refused ? null : here
    if (live !== null) {
      if (mine !== null && (mine.version === live.version || (mine.trusted && localBeats(mine, live)))) return { version: mine.version }
      // This PC's copy of the part was kept over this very live version (TOOL-39): the composite is built from that copy,
      // with nothing folded.
      if (mine !== null && mine.kept && mine.kept.over === live.version) return { version: mine.version }
      const folded = await importLive(part, live, column)
      // The part's live version clashes with this PC's own copy of it: the composite is built from that copy. When this PC
      // has no version of the part at all (its code is there, never recorded as a version: columns 78, 80 and 119 on
      // 25 Nov 2026), there is nothing to build from yet: the composite waits on the part's own column, which builds on
      // this PC's copy with the live version as the bar (check, below). Never the engine's clash as a block of its own.
      if ('out' in folded && 'refused' in folded.out && folded.out.refused.code === 'conflict') return mine !== null ? { version: mine.version } : { missing: true, clash: conflictFiles(folded.out.refused.words) }
      return 'out' in folded ? folded : { version: live.version }
    }
    return mine !== null && mine.trusted ? { version: mine.version } : { missing: true }
  }

  async function check(effect: Pick<CheckEffect, 'step_id' | 'column' | 'block'>): Promise<StepOutcome> {
    const { column, block } = effect
    if (typeof block !== 'string' || !BLOCK_RE.test(block) || typeof column !== 'string' || !COLUMN_ID_RE.test(column) || column.slice(0, column.lastIndexOf(':')) !== project || !ID_RE.test(install)) {
      return { refused: { code: 'bad-arguments', words: 'The online check was asked for something that is not a block of one of this project’s columns', final: true } }
    }
    // A code item (a mechanic) is checked against its own spec by the bridge, never on Evani.app.
    if (isCodeBlock(block)) return { refused: { code: 'code-item', words: `${block} is a code item: it is checked against its own spec in this project, never on Evani.app`, final: true } }
    const closed = gate.closed(column)
    if (closed !== null) return { wait: 'held', until: HOLD_UNTIL, words: closed.words }
    // An own item's block (My items' Create draft, docs/evani-commons.md 5.77) stays on this PC: Evani.app is never asked
    // about it and no claim is made there (see REPO-22). Nothing is online for it, and its lock is its own.
    const own = isOwnBlock(block)
    // 1. The block as Evani.app has it.
    const index = own ? null : await readIndex('the online check')
    if (index !== null && 'out' in index) return index.out
    // A column kept under another id of its block (options.forms) is that block's: Evani.app knows it by its canonical id.
    const online = index === null ? undefined : pick(index.blocks, block)
    if (online === null) return { refused: { code: 'site-error', words: `Evani.app’s index lists ${block} in a way that cannot be read, so the check is made again`, final: false } }
    const live = online?.live ?? null
    // 2. The claim, of the block's one id.
    const claim = own ? { until: until(24 * 60 * 60_000) } : await claimNow(canonOf(block), column, 'the online check')
    if ('out' in claim) return claim.out
    // This PC's checkout.
    const here = await localIndex()
    if ('out' in here) return here.out
    const row = here.rows.has(block) ? here.rows.get(block) : pick(here.rows, block)
    let local = localOf(block, row)
    // 3. A missed hand-in goes first. Not when it is this very column's round (the owner's Submit carrying it on): the
    // column hands it in itself, through its own steps, and the queue (held under Hold all) never waits on it.
    if (local !== null && local.round !== null && local.trusted && local.version !== live?.version && ledger.round(local.round)?.send === null && !isAliasId(ledger.round(local.round)?.block ?? block) && !inHand(local.round) && ledger.column(column)?.round !== local.round && localBeats(local, live)) {
      enqueue(local.round)
      await options.missed?.(local.round)
      void drain()
      const n = ledger.round(local.round)?.n
      return { wait: 'queue', until: until(QUEUE_WAIT_MS), words: `Round ${n ?? '?'} of this block is trusted, better than what is live${live === null ? ' (nothing is)' : ''} and was never sent: it is sent to Evani.app first (it is not sent yet), and this column waits for it` }
    }
    // 4. The lock.
    const lock = await lockOf(block, online, { id: String(effect.step_id), column })
    if ('out' in lock) return lock.out
    // 5. The base: the better of live and local; neither beats the other: live.
    let base: { kind: 'live' | 'local' | 'none'; version: string | null; commit: string }
    let baseScore: ScoreRecord | null
    let overLive: OverLive | null = null
    if (local !== null && local.refused && live !== null) {
      // This PC's copy is a round the owner turned down on Evani.app (2026-11-26): the new round is never built on it. The
      // live version is put back over it as the heartbeat does (putBackOf: takeLive with the turned-down round, every guard
      // of Bible TOOL-39, as the owner amended it on 28 Nov 2026: see TOOL-39). When taking live back would break
      // something, nothing is kept or forced: the column waits with the one plain line, and its engine look is asked again
      // only once the shared copy has moved (putBackOf's `stuck`: the main branch's commit is part of its key).
      const n = local.refused.n
      const back = await putBackOf(block, column, live, local, here.engine)
      if ('done' in back) {
        base = { kind: 'live', version: live.version, commit: back.done.commit }
        baseScore = live.score
        local = { version: live.version, score: live.score, commit: back.done.commit, round: null, trusted: true }
      } else if ('skipped' in back) {
        return { wait: 'busy', until: until(TAKE_LIVE_WAIT_MS), words: `Round ${n}, which the owner turned down, is this PC’s copy of the block, so the live version is taken over it first: ${line(back.skipped, 'not now')}`.slice(0, 380) }
      } else if ('refused' in back && back.refused.code === 'turned-down-clash') {
        return { wait: 'blocks', until: until(BLOCKS_WAIT_MS), words: back.refused.words }
      } else if ('refused' in back) {
        return { refused: { code: back.refused.code, words: `Round ${n} was turned down by the owner, so it is not built on, and Evani.app’s live version could not be taken over it: ${line(back.refused.words, 'no reason was given')}`.slice(0, 380), final: true } }
      } else {
        // `kept`, `none` or `same` can't come for a turned-down copy with a live version (putBackOf, takeLive's turnedDown):
        // nothing is built on it then either.
        return { refused: { code: 'turned-down', words: `Round ${n} was turned down by the owner, so it is not built on, and Evani.app’s live version could not be put back over it: the next run checks again`.slice(0, 380), final: false } }
      }
    } else if (local !== null && local.refused) {
      // Nothing is live, and the turned-down round is the only code this PC has of the block (a folded round can't be taken
      // back out of the checkout): the new round starts from it, its brief says so with the owner's reason, and nothing
      // stands as the bar (a first version).
      base = { kind: 'local', version: local.version, commit: local.commit }
      baseScore = null
    } else if (live !== null && local !== null && local.version === live.version) {
      base = { kind: 'live', version: live.version, commit: local.commit }
      baseScore = live.score
    } else if (live !== null && !localBeats(local, live)) {
      const folded = await importLive(block, live, column)
      if ('out' in folded && 'refused' in folded.out && folded.out.refused.code === 'conflict') {
        // This PC has its own differing copy of the block's code: the round is built on it, and Evani.app's live
        // version is the bar to beat (its score is the base score). Nothing is folded, nothing is thrown away.
        overLive = { version: live.version, files: conflictFiles(folded.out.refused.words) }
        base = local !== null ? { kind: 'local', version: local.version, commit: local.commit } : { kind: 'none', version: null, commit: here.engine }
        baseScore = live.score
      } else if ('out' in folded) return folded.out
      else {
        base = { kind: 'live', version: live.version, commit: folded.commit }
        baseScore = live.score
        local = { version: live.version, score: live.score, commit: folded.commit, round: null, trusted: true }
      }
    } else if (local !== null) {
      base = { kind: 'local', version: local.version, commit: local.commit }
      // The bar: this PC's version when it could be sent itself; else what is live, or nothing (a first version).
      baseScore = rivalOf(local) ? local.score : (live?.score ?? null)
    } else {
      base = { kind: 'none', version: null, commit: here.engine }
      baseScore = null
    }
    // 6. A composite: the version of every block it is built from.
    const named = options.parts ? await options.parts(block) : Array.isArray(row?.needs) ? (row.needs as unknown[]).map((n) => (typeof n === 'string' && !n.includes('@') ? `${n}@${block.split('@')[1]}` : n)) : []
    const askedFor = options.asked ? await options.asked(block) : []
    const parts = [...new Set([...named, ...askedFor].filter((p): p is string => typeof p === 'string' && BLOCK_RE.test(p) && p !== block))]
    const blocks: BlockVersionRef[] = []
    const missing: string[] = []
    const clashing: { part: string; files: string[] }[] = []
    const turned: { part: string; why: string }[] = []
    for (const part of parts) {
      const p = await partOf(part, index?.blocks ?? new Map(), here, column)
      if ('out' in p) return p.out
      if ('missing' in p) {
        missing.push(part)
        if (p.clash) clashing.push({ part, files: p.clash })
        if (p.why) turned.push({ part, why: p.why })
      } else blocks.push({ block: part, version: p.version })
    }
    if (missing.length > 0) {
      for (const part of missing) await options.needColumn?.(part)
      const plain = missing.filter((p) => !clashing.some((c) => c.part === p) && !turned.some((t) => t.part === p))
      const clashWords = clashing.map((c) => `${c.part} (its live version clashes with this PC’s own copy${c.files.length ? ` of ${c.files.slice(0, 2).join(', ')}` : ''} and this PC has no version of it yet: its own column settles which copy this block is built from)`)
      const turnedWords = turned.map((t) => t.why)
      const said = [plain.length ? `the blocks it is built from that have no version yet: ${plain.join(', ')}` : '', clashWords.join('; '), turnedWords.join('; ')].filter(Boolean).join('; and ')
      return { wait: 'blocks', until: until(BLOCKS_WAIT_MS), words: `Waiting for ${said}`.slice(0, 380) }
    }
    // The proof, and the block's record as it is from now on.
    const was = ledger.block(block)
    const record: BlockRecord = {
      v: 1,
      block,
      kind: was?.kind ?? kindOf(block, parts.length > 0, row?.kind, online?.kind),
      composite_of: parts,
      live: live !== null && online ? { version: live.version, score: live.score, reference_sha256: online.reference_sha256, prompt: online.prompt, checked_at: iso() } : null,
      local: local === null ? null : { version: local.version, score: local.score ?? { stars: 0 }, commit: local.commit, round: local.round },
      held: was?.held ?? null,
      claim: { install, project, column, until: claim.until },
      flags: was?.flags ?? []
    }
    const problem = blockProblem(record)
    if (problem !== null) return { refused: { code: 'error', words: `The block’s record could not be written: ${problem}`.slice(0, 380), final: false } }
    const data = { live_version: live?.version ?? null, base, base_score: baseScore, reference_sha256: lock.reference_sha256, prompt_id: lock.prompt_id, prompt_version: lock.prompt_version, prompt_sha256: lock.prompt_sha256, first: lock.first, ...(lock.maker ? { reference: lock.maker } : {}), claim_until: claim.until, blocks, ...(overLive ? { over_live: overLive } : {}) }
    return { done: data, records: { block: record } }
  }

  // The same step asked twice at the same moment is one check.
  const inFlight = new Map<string, Promise<StepOutcome>>()
  function checkOnline(effect: Pick<CheckEffect, 'step_id' | 'column' | 'block'>): Promise<StepOutcome> {
    const key = String(effect?.step_id)
    const going = inFlight.get(key)
    if (going) return going
    const run = check(effect)
      .catch((error): StepOutcome => ({ refused: { code: 'error', words: `The online check could not be made: ${line((error as Error)?.message, 'no reason was given')}`, final: false } }))
      .finally(() => {
        inFlight.delete(key)
      })
    inFlight.set(key, run)
    return run
  }

  // ---- Evani.app's live version over this PC's own copy, once a run built on that copy lost to it. ----
  // Evani.Dev's engine (agreed 24 Nov 2026): `commons fold --package <dir> --server-score <x> --explain` lists the files
  // that differ and which of them other blocks or crates share (read only); `… --over-local` replaces this PC's copy with
  // the live version in one commit and names the commit it replaced. `--shared` (files others use) is never passed: that
  // is the owner's decision. The caller checks the gate (Hold all, the column's stop) at the moment the run ended.
  interface Differs {
    path: string
    shared_with: string[]
    uncommitted: boolean
  }
  const pathLine = (v: unknown): string => line(v, '').slice(0, 160)
  const differsOf = (v: unknown): Differs[] =>
    Array.isArray(v)
      ? v.flatMap((f): Differs[] => {
          if (typeof f === 'string' && f.trim() !== '') return [{ path: pathLine(f), shared_with: [], uncommitted: false }]
          if (!isObj(f) || typeof f.path !== 'string' || f.path.trim() === '') return []
          // A name, or (Evani.Dev's final E-12) { kind, name, why }.
          const shared = Array.isArray(f.shared_with) ? f.shared_with.map((s) => (isObj(s) ? s.name : s)).filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => pathLine(s)) : []
          return [{ path: pathLine(f.path), shared_with: shared, uncommitted: f.uncommitted === true }]
        })
      : []
  const pathsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => pathLine(p)) : [])
  const some = (xs: readonly string[], n = 3): string => (xs.length <= n ? xs.join(', ') : `${xs.slice(0, n).join(', ')} and ${xs.length - n} more`)
  const lost = (version: string): string => `This PC’s own copy did not beat Evani.app’s live version ${version}`
  function sharedWords(version: string, shared: readonly string[], files: readonly Differs[], block: string, clean = false): string {
    const others = [...new Set(files.filter((f) => shared.includes(f.path)).flatMap((f) => f.shared_with))].filter((b) => b !== block)
    // The decision first, then the files and the blocks (a card's line is cut at 300 characters).
    const why = clean ? 'taking it would break nothing (the engine’s trial build passed), but it changes code other blocks share, so which copy to keep is the owner’s decision' : 'the code that differs is shared with other blocks, so which copy to keep is the owner’s decision'
    return `${lost(version)}; ${why} (${some(shared, 2)}${others.length ? `; also used by ${some(others, 3)}` : ''})`.slice(0, 400)
  }
  // ---- Keep this PC's copy when live can't be taken (2026-11-25, Bible TOOL-39; Evani.Dev's "Keep local when live can't
  // be taken"). `--explain`'s over_local.breaks says what taking the live version over this copy would break; when
  // anything would, `commons keep-local <block> --package <live> --reason <words>` records this copy as the block's local
  // version (one commit, a 12-hex version, source "kept-local"), and the column says so in one plain line. Its pack and
  // its submission are refused by the engine (`kept-local`): the kept copy itself is never sent. ----
  interface Break {
    kind: string
    block: string | null
    words: string
    entries: string[]
  }
  const breaksOf = (v: unknown): Break[] =>
    Array.isArray(v)
      ? v.flatMap((b): Break[] => (isObj(b) && typeof b.kind === 'string' ? [{ kind: b.kind, block: typeof b.block === 'string' && b.block.trim() !== '' ? pathLine(b.block) : typeof b.asset === 'string' && b.asset.trim() !== '' ? pathLine(b.asset) : null, words: line(b.words, ''), entries: pathsOf(b.entries) }] : []))
      : []
  const and = (xs: readonly string[]): string => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)
  // What it would break, in a few plain words: "the build, 2 other blocks (a, b) and 13 library entries".
  function breakWhat(breaks: readonly Break[], block: string): string {
    const parts: string[] = []
    if (breaks.some((b) => b.kind === 'build')) parts.push('the build')
    const others = breaks.filter((b) => b.kind === 'other-block')
    const named = [...new Set(others.flatMap((b) => (b.block !== null && b.block !== block ? [b.block] : [])))]
    if (others.length > 0) parts.push(named.length === 0 ? 'other blocks' : named.length === 1 ? `another block (${named[0]})` : `${named.length} other blocks (${some(named, 2)})`)
    const cat = breaks.filter((b) => b.kind === 'catalogue')
    if (cat.length > 0) {
      const n = new Set(cat.flatMap((b) => b.entries)).size || cat.length
      parts.push(`${n} library ${n === 1 ? 'entry' : 'entries'}`)
    }
    if (breaks.some((b) => b.kind !== 'build' && b.kind !== 'other-block' && b.kind !== 'catalogue')) parts.push('other parts of the project')
    return and(parts)
  }
  // An engine from before keep-local names the command (or its options) as unknown.
  const keepLacks = (r: { code: string; words: string }): boolean => r.code === 'unknown-flag' || r.code === 'unknown-command' || ((r.code === 'bad-arguments' || r.code === 'error') && NO_SUCH_OPTION.test(r.words) && !/keep-local/.test(r.words))
  // null: this PC's engine has no keep-local yet, so the caller goes on as before.
  async function keepLocal(block: string, column: string, live: NonNullable<Online['live']>, dir: string, breaks: readonly Break[]): Promise<TookLive | null> {
    const what = breakWhat(breaks, block)
    const reason = line(`Evani.app’s live version ${live.version} would break ${what}: ${breaks.map((b) => b.words).filter(Boolean).join('; ')}`, `Evani.app’s live version ${live.version} would break ${what}`).slice(0, 300)
    const a = await engine.commons(['keep-local', block, '--package', dir, '--reason', reason], { column, block })
    if (!a.ok) {
      if ('wait' in a) return { skipped: a.wait.words }
      const r = a.refused
      if (keepLacks(r)) return null
      if (r.code === 'local-uncommitted') return { refused: { code: 'local-uncommitted', words: `${lost(live.version)}, and the website’s version would break ${what}, but this PC’s copy has changes that were never committed (${line(r.words, 'the engine named none')}), so it is not kept yet: they are committed or dropped first`.slice(0, 400) } }
      return { refused: { code: /^[a-z][a-z0-9-]{0,39}$/.test(r.code) ? r.code : 'error', words: `${lost(live.version)}, and the website’s version would break ${what}, but keeping this PC’s copy was refused: ${line(r.words, 'no reason was given')}`.slice(0, 400) } }
    }
    const p = a.proof
    const version = [p.version_id, p.version].find((v): v is string => typeof v === 'string' && HASH12_RE.test(v))
    const commit = typeof p.commit === 'string' && COMMIT_RE.test(p.commit) ? p.commit : null
    if (version === undefined || commit === null) return { refused: { code: 'error', words: `${lost(live.version)}; the engine kept this PC’s copy but did not name its version and commit, so the orchestrator checks it` } }
    // The column's one plain line.
    const words = `Kept this PC’s copy: the website’s version would break ${what}. The next round builds on it; only a round that beats the website’s version is sent`.slice(0, 300)
    const was = ledger.block(block)
    try {
      await ledger.append(
        { at: iso(), who: 'sync', type: 'imported', words, data: { block, version, commit, ...(typeof p.recorded === 'string' && COMMIT_RE.test(p.recorded) ? { recorded: p.recorded } : {}), kept_local: true, over_live: live.version, breaks: breaks.slice(0, 10).map((b) => `${b.kind}${b.block ? ` ${b.block}` : ''}: ${b.words}`.slice(0, 300)), already: a.already }, ...(ledger.column(column) !== null ? { column } : {}) },
        was === null ? {} : { block: { ...structuredClone(was), local: { version, score: { stars: 0 }, commit, round: null } } }
      )
    } catch {
      // The engine's record stands; the heartbeat reads this PC's checkout again.
    }
    return { kept: { live: live.version, version, commit, words, breaks: breaks.map((b) => b.words).filter(Boolean).slice(0, 10) } }
  }
  // An engine from before E-12 ignored --explain or --over-local and folded the live version in as a plain adopt (the
  // clash was gone by then): recorded as the heartbeat's import is, and the next run builds on it.
  async function plainFold(block: string, column: string, live: NonNullable<Online['live']>, proof: Record<string, unknown>): Promise<TookLive> {
    const commit = proof.commit
    if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) return { refused: { code: 'over-local-missing', words: missingWords(live.version, [], 'it ignored --explain and folded the live version in without naming the commit') } }
    const was = ledger.block(block)
    try {
      await ledger.append(
        { at: iso(), who: 'sync', type: 'imported', words: `${block}: the live version ${live.version} was folded into this PC’s checkout`, data: { block, version: live.version, commit }, ...(ledger.column(column) !== null ? { column } : {}) },
        was === null ? {} : { block: { ...structuredClone(was), local: { version: live.version, score: live.score, commit, round: null } } }
      )
    } catch {
      // The engine's commit stands; the heartbeat reads this PC's checkout again.
    }
    return { skipped: `The live version ${live.version} was folded in as a plain import (this PC’s engine has no --over-local yet)` }
  }
  // This PC's engine answered as one without --explain / --over-local (the probe, 25 Nov 2026): the column's block says so
  // with its own code and the answer it gave, never for an engine that has them (any other refusal keeps its own words).
  const missingWords = (version: string, files: readonly string[], answer: string): string =>
    `${lost(version)}, and this PC’s engine can’t take the live version over it yet: ${answer}${files.length ? ` (${files.slice(0, 3).join(', ')})` : ''}`.slice(0, 400)
  const answerOf = (r: { code: string; words: string }): string => `it answered “${r.code}”: ${line(r.words, 'no words')}`.slice(0, 220)
  // ---- A turned-down round as this PC's copy of a block, put right (28 Nov 2026, Evani.Dev columns 143 and 145). ----
  // The block in plain words: "Water wave foam (water-wave-foam@photoreal)".
  const plainBlock = (block: string): string => {
    const asset = block.split('@')[0].replace(/-/g, ' ')
    return `${asset.charAt(0).toUpperCase()}${asset.slice(1)} (${block})`
  }
  const turnedDownLead = (block: string, n: number): string => `${plainBlock(block)}: round ${n}, this PC’s copy of it, was turned down by the owner on Evani.app`
  // A round of the block still waiting for the owner's approval (the newest), or null.
  function waitingRoundOf(block: string): number | null {
    const forms = new Set(formsOf(block))
    const held = Object.values(ledger.rounds()).filter((r) => forms.has(r.block) && r.send?.state === 'held')
    return held.length ? Math.max(...held.map((r) => r.n)) : null
  }
  const noneWords = (block: string, none: { n: number; waiting: number | null }): string =>
    `${turnedDownLead(block, none.n)} and nothing of it is live there${none.waiting !== null ? ` (its round ${none.waiting} waits for his approval)` : ''}, so it is never built from: this block waits until a version of it is live, or its own column makes one`
  // A put-back that can't succeed as things stand ("<block>#<live>#<this PC's copy>#<the main branch's commit>"): its refusal
  // is answered from here, with no engine run, until one of those changes (28 Nov 2026, Wave foam round 13: the heartbeat,
  // Oceans' checks and its hand-ins would each have asked the engine again for the same answer).
  const stuck = new Map<string, { code: string; words: string }>()
  const STUCK_CODES = new Set(['turned-down-clash', 'shared-file'])
  const stuckKey = (block: string, live: string, local: string, at: string): string => `${block}#${live}#${local}#${at}`
  // The plain line for a turned-down copy whose live version can't be put back without breaking things: what it would
  // break, with which blocks, and what clears it (the clashing files are in the engine's own explain).
  function turnedDownClash(block: string, n: number, breaks: readonly Break[]): string {
    const asset = block.split('@')[0].replace(/-/g, ' ')
    const name = `${asset.charAt(0).toUpperCase()}${asset.slice(1)}`
    return `${name}: round ${n}, turned down by the owner, is still in the shared copy. Putting live back would break ${breakWhat(breaks, block)}. It clears when round ${n}’s change is taken out, or a new round is approved`.slice(0, 300)
  }
  // What `putBack` does once what is live and this PC's copy are known (a check that has read both already passes them).
  // `at`: the main branch's commit as the engine's index names it.
  async function putBackOf(block: string, column: string, live: Online['live'], local: Local | null, at: string): Promise<PutBack> {
    if (local === null || !local.refused) return { same: local?.version ?? null }
    if (live === null) return { none: { n: local.refused.n, waiting: waitingRoundOf(block) } }
    if (local.version === live.version) return { same: local.version }
    const key = stuckKey(block, live.version, local.version, at)
    const known = stuck.get(key)
    if (known !== undefined) return { refused: known }
    const took = await takeLive(block, column, live.version, [], { lead: `round ${local.refused.n}, this PC’s copy, was turned down by the owner on Evani.app (${local.version})`, turnedDown: local.refused.n, from: local.commit })
    if ('refused' in took && STUCK_CODES.has(took.refused.code)) stuck.set(key, took.refused)
    return took
  }
  async function putBack(block: string, column: string): Promise<PutBack> {
    if (typeof block !== 'string' || !BLOCK_RE.test(block) || isCodeBlock(block)) return { skipped: 'Only a block of Evani.app has a live version to put back' }
    const index = await readIndex('putting the live version back')
    if ('out' in index) return { skipped: outWords(index.out) || 'Evani.app could not say what is live right now' }
    const online = pick(index.blocks, block)
    if (online === null) return { skipped: `Evani.app’s index lists ${block} in a way that cannot be read` }
    const here = await localIndex()
    if ('out' in here) return { skipped: outWords(here.out) || 'This PC’s checkout could not be read' }
    return putBackOf(block, column, online?.live ?? null, localOf(block, here.rows.has(block) ? here.rows.get(block) : pick(here.rows, block)), here.engine)
  }
  // `turnedDown`: this PC's copy is that round, which the owner turned down (putBack). Then it is never kept (keep-local
  // would make it the version this block and the blocks built from it build on), and live is never taken over it when
  // that would break the build, the catalogue or other blocks: it is refused with one plain line, and everything waits.
  // A live version that folds in as it is (the engine's explain: adoptable) is folded in plainly. `from`: that copy's commit.
  async function takeLive(block: string, column: string, version: string, known: readonly string[] = [], opts: { keepOnly?: boolean; lead?: string; turnedDown?: number; from?: string } = {}): Promise<TookLive> {
    if (typeof block !== 'string' || !BLOCK_RE.test(block) || isCodeBlock(block) || typeof version !== 'string' || !HASH12_RE.test(version)) return { skipped: 'Only a block of Evani.app takes its live version' }
    const index = await readIndex('taking the live version')
    if ('out' in index) return { skipped: outWords(index.out) || 'Evani.app could not say what is live right now' }
    const live = index.blocks.get(block)?.live ?? null
    if (live === null || live.version !== version) return { skipped: `Evani.app’s live version of ${block} is no longer ${version}: the next run checks again` }
    const dir = path.join(packagesDir, `${block}-${live.version}`)
    if (manifestHash(dir) !== live.content_hash) {
      const bad = await download(block, live, dir)
      if (bad) return { skipped: outWords(bad.out) || 'The live version could not be downloaded' }
    }
    const unchecked = unfoldable(block, live.version, dir)
    if (unchecked !== null) return { refused: { code: 'not-a-package', words: unchecked } }
    const args = ['fold', '--package', dir, '--server-score', starsOf(live)]
    // The dry look first: which files differ, and which of them other blocks share.
    let files: Differs[] = known.map((p) => ({ path: p, shared_with: [], uncommitted: false }))
    let shared: string[] = []
    const x = await engine.commons([...args, '--explain'])
    // An engine from before E-12 names the option as unknown, or ignores it and adopts as before: the clash refuses it
    // again (`conflict`; an engine with --explain never answers it so), or, when the clash is gone, it simply folds the
    // live version in.
    if (!x.ok && 'refused' in x && (engineLacks(x.refused) || x.refused.code === 'conflict')) return { refused: { code: 'over-local-missing', words: missingWords(version, known, answerOf(x.refused)) } }
    if (!x.ok && 'wait' in x) return { skipped: x.wait.words }
    if (x.ok && x.proof.explain !== true) return plainFold(block, column, live, x.proof)
    // A turned-down copy whose round's own change is gone from the shared copy (28 Nov 2026: Wave foam round 13 taken back
    // out): the live version folds in as it is, with the engine's normal record, and no file is taken over.
    if (x.ok && opts.turnedDown !== undefined && x.proof.adoptable === true) {
      const folded = await importLive(block, live, column)
      if ('out' in folded) return { skipped: outWords(folded.out) || 'The live version could not be folded in' }
      const replaced = typeof opts.from === 'string' && COMMIT_RE.test(opts.from) ? opts.from : folded.commit
      const words = `${block}: ${opts.lead ?? lost(version)}; the live version was folded in as it is (commit ${folded.commit.slice(0, 12)})`
      const was = ledger.block(block)
      try {
        await ledger.append(
          { at: iso(), who: 'sync', type: 'imported', words: words.slice(0, 380), data: { block, version, commit: folded.commit, replaced }, ...(ledger.column(column) !== null ? { column } : {}) },
          was === null ? {} : { block: { ...structuredClone(was), local: { version, score: live.score, commit: folded.commit, round: null } } }
        )
      } catch {
        // The engine's commit stands; the heartbeat reads this PC's checkout again.
      }
      return { done: { version, commit: folded.commit, replaced, files: [] } }
    }
    if (x.ok) {
      const listed = differsOf(x.proof.files)
      const conflicts = pathsOf(x.proof.conflicts)
      const differ = listed.filter((f) => conflicts.includes(f.path) || f.uncommitted)
      if (listed.length > 0) files = differ.length > 0 ? differ : listed
      shared = pathsOf(x.proof.shared)
      if (shared.length === 0) shared = files.filter((f) => f.shared_with.some((b) => b !== block)).map((f) => f.path)
      const can = isObj(x.proof.over_local) ? x.proof.over_local : null
      // Keep this PC's copy when live can't be taken (Bible TOOL-39). The engine weighs what taking the live version over
      // this copy would break (`over_local.breaks`: the build, the catalogue, other blocks). A clean static look at shared
      // files is tried for real once (`--trial`: a throwaway worktree runs the project's quick check). Anything that
      // breaks keeps this copy (`keep-local`), with no owner's decision; a clean take of shared files is still his.
      // An engine without these answers as before.
      let breaks: Break[] = can !== null && Array.isArray(can.breaks) ? breaksOf(can.breaks) : []
      let clean = can !== null && Array.isArray(can.breaks) && breaks.length === 0
      if (clean && shared.length > 0 && can?.checked !== 'static+trial') {
        const t = await engine.commons([...args, '--explain', '--trial'])
        if (!t.ok && 'wait' in t) return { skipped: t.wait.words }
        const tried = t.ok && isObj(t.proof.over_local) && Array.isArray(t.proof.over_local.breaks) ? t.proof.over_local : null
        if (tried !== null) {
          breaks = breaksOf(tried.breaks)
          clean = breaks.length === 0 && tried.checked === 'static+trial'
        } else clean = false
      }
      // A turned-down copy is never kept, and live is never taken over it when that would break something.
      if (breaks.length > 0 && opts.turnedDown !== undefined) return { refused: { code: 'turned-down-clash', words: turnedDownClash(block, opts.turnedDown, breaks) } }
      if (breaks.length > 0) {
        const k = await keepLocal(block, column, live, dir, breaks)
        if (k !== null) return k
      }
      if (shared.length > 0) return { refused: { code: 'shared-file', words: sharedWords(version, shared, listed.length > 0 ? listed : files, block, clean) } }
      const dirty = [...new Set([...pathsOf(x.proof.uncommitted), ...listed.filter((f) => f.uncommitted).map((f) => f.path)])]
      if (dirty.length > 0) return { refused: { code: 'local-uncommitted', words: `${lost(version)}, but ${some(dirty)} ${dirty.length === 1 ? 'has' : 'have'} changes that were never committed, so it is not replaced: they are committed or dropped first`.slice(0, 400) } }
      if (can !== null && can.possible === false) return { refused: { code: 'over-local-refused', words: `${lost(version)}, and the engine can’t take the live version over it: ${line(can.why, 'it gave no reason')}`.slice(0, 400) } }
    }
    // A look for a column blocked before TOOL-39 (index.ts keepAfterOpen) keeps a copy or does nothing: live is never
    // taken over this copy from it.
    if (opts.keepOnly) return { skipped: 'Taking the live version would break nothing the engine found, so nothing was kept' }
    const a = await engine.commons([...args, '--over-local'], { column, block })
    const names = files.map((f) => f.path)
    if (!a.ok) {
      if ('wait' in a) return { skipped: a.wait.words }
      const r = a.refused
      // Only an answer naming the option as unknown means it is missing: the engine's `--explain` answered as one that has
      // it. Its `conflict` here is its refusal to take the live version over this copy.
      if (engineLacks(r)) return { refused: { code: 'over-local-missing', words: missingWords(version, names, answerOf(r)) } }
      if (r.code === 'conflict') return { refused: { code: 'over-local-refused', words: `${lost(version)}, and the engine refused to take the live version over it: ${line(r.words, 'no reason was given')}`.slice(0, 400) } }
      if (r.code === 'shared-file') return { refused: { code: 'shared-file', words: sharedWords(version, shared.length > 0 ? shared : names.length > 0 ? names : conflictFiles(r.words), files, block) } }
      if (r.code === 'local-uncommitted') return { refused: { code: 'local-uncommitted', words: `${lost(version)}, but some of its files have changes that were never committed (${line(r.words, 'the engine named none')}), so it is not replaced: they are committed or dropped first`.slice(0, 400) } }
      return { refused: { code: /^[a-z][a-z0-9-]{0,39}$/.test(r.code) ? r.code : 'error', words: `${lost(version)}, and taking the live version over it was refused: ${line(r.words, 'no reason was given')}`.slice(0, 400) } }
    }
    if (a.proof.over_local !== true) return plainFold(block, column, live, a.proof)
    const commit = a.proof.commit
    const replaced = a.proof.replaced
    if (typeof commit !== 'string' || !COMMIT_RE.test(commit) || typeof replaced !== 'string' || !COMMIT_RE.test(replaced)) {
      return { refused: { code: 'error', words: `${lost(version)}; the engine took the live version over it but did not name the new commit and the replaced one, so the orchestrator checks it` } }
    }
    const taken = differsOf(a.proof.taken).map((f) => f.path)
    const took = taken.length > 0 ? taken : differsOf(a.proof.files).map((f) => f.path)
    const done = { version, commit, replaced, files: took.length > 0 ? took : names }
    const words = `${block}: ${opts.lead ?? lost(version)}, so the live version replaced it (commit ${commit.slice(0, 12)}); the replaced copy is kept at commit ${replaced.slice(0, 12)} and can be brought back`
    const was = ledger.block(block)
    try {
      await ledger.append(
        { at: iso(), who: 'sync', type: 'imported', words: words.slice(0, 380), data: { block, version, commit, replaced, over_local: true, files: done.files.slice(0, 20) }, ...(ledger.column(column) !== null ? { column } : {}) },
        was === null ? {} : { block: { ...structuredClone(was), local: { version, score: live.score, commit, round: null } } }
      )
    } catch {
      // The engine's commit stands; the heartbeat reads this PC's checkout again.
    }
    return { done }
  }

  // ---- What sync remembers between runs (a small file of its own). ----
  // `rejudged`: rounds the heartbeat re-checked once (rejudge), so it never asks again. `heldBack`: rounds the re-judge held
  // back because their scores were not given under the lock now, with the reason its column's line said (written once).
  const memory: { receipts: Record<string, string>; refused: Record<string, { code: string; words: string; at: string }>; rejudged: Record<string, string>; heldBack: Record<string, string> } = { receipts: {}, refused: {}, rejudged: {}, heldBack: {} }
  if (options.stateFile) {
    try {
      const m = JSON.parse(fs.readFileSync(options.stateFile, 'utf8')) as Record<string, unknown>
      if (isObj(m.receipts)) for (const [k, v] of Object.entries(m.receipts)) if (isRoundId(k) && typeof v === 'string') memory.receipts[k] = v
      if (isObj(m.refused)) for (const [k, v] of Object.entries(m.refused)) if (isRoundId(k) && isObj(v)) memory.refused[k] = { code: line(v.code, 'refused'), words: line(v.words, 'refused'), at: line(v.at, '') }
      if (isObj(m.rejudged)) for (const [k, v] of Object.entries(m.rejudged)) if (isRoundId(k) && typeof v === 'string') memory.rejudged[k] = v
      if (isObj(m.heldBack)) for (const [k, v] of Object.entries(m.heldBack)) if (isRoundId(k) && typeof v === 'string') memory.heldBack[k] = v
    } catch {
      // No file yet, or one that cannot be read: everything is asked again, which costs nothing but the asking.
    }
  }
  function remember(): void {
    if (!options.stateFile) return
    try {
      fs.mkdirSync(path.dirname(options.stateFile), { recursive: true })
      const tmp = `${options.stateFile}.part-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...memory }, null, 1))
      fs.renameSync(tmp, options.stateFile)
    } catch {
      // Kept in memory for this run.
    }
  }
  // The same record whatever order its fields were written in.
  const stable = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))
  async function write(type: EventType, who: 'sync' | 'handin', words: string, data: Record<string, unknown>, records: CarriedRecords, round?: RoundRecord): Promise<boolean> {
    try {
      // A line names its column only while that column is there: a round outlives its column.
      const column = round && ledger.column(round.column) !== null ? round.column : undefined
      await ledger.append({ at: iso(), who, type, words: words.slice(0, 380), data, ...(column ? { column } : {}), ...(round ? { round: round.round } : {}) }, records)
      return true
    } catch {
      return false
    }
  }

  // ---- The missed hand-in queue: rounds, oldest first (round ids sort by the time they were made). ----
  const queued = new Set<string>()
  // A round its own column is still working on is not a missed hand-in: that column's run folds, packs and sends it
  // itself, and under its stop or its block nothing of it leaves. (The failure matrix found the heartbeat, and the
  // online check after the owner's Go, sending such a round beside its column: “sent” twice in the log, and a send
  // for a stopped column.)
  const inHand = (round: string): boolean => {
    const r = ledger.round(round)
    const c = r === null ? null : ledger.column(r.column)
    return c !== null && c.round === round && (WORK_STEPS as readonly string[]).includes(c.step)
  }
  // A re-base round (29 Nov 2026, Bible REPO-09) is never a missed hand-in: only the owner’s own Send hands it in.
  const enqueue = (round: string): void => {
    if (isRoundId(round) && memory.refused[round] === undefined && !inHand(round) && ledger.round(round)?.kind !== 'rebase') queued.add(round)
  }
  const queue = (): string[] => [...queued].sort()
  const outWords = (o: StepOutcome): string => ('wait' in o ? o.words : 'refused' in o ? o.refused.words : '')
  // Packs and sends one queued round. True: it is handed in (or was already).
  async function handInOne(id: string, problems: string[]): Promise<boolean> {
    const handin = options.handin
    const was = ledger.round(id)
    if (!handin || was === null) return false
    if (was.send !== null) return true
    for (const step of ['pack', 'send'] as const) {
      const o = await handin[step](id)
      const round = o && 'records' in o && o.records?.round ? o.records.round : (ledger.round(id) as RoundRecord)
      if ('done' in o || 'already' in o) {
        if (o.records) await write(step === 'pack' ? 'packed' : 'sent', 'handin', step === 'pack' ? `Round ${round.n} of ${round.block}: packed (a hand-in that was missed)` : `Round ${round.n} of ${round.block}: sent to Evani.app, waiting for Evani.app approval (a hand-in that was missed)`, 'done' in o ? o.done : o.already, o.records, round)
        continue
      }
      if ('refused' in o && o.records) await write('site.state', 'handin', `Round ${round.n} of ${round.block} was not taken: ${o.refused.words}`, { code: o.refused.code }, o.records, round)
      if ('refused' in o && o.refused.final) {
        // For good: it leaves the queue and is not asked again, whatever a later beat finds.
        memory.refused[id] = { code: o.refused.code, words: o.refused.words.slice(0, 300), at: iso() }
        queued.delete(id)
        remember()
      }
      problems.push(`Round ${round.n} of ${round.block} is not handed in yet: ${outWords(o)}`.slice(0, 380))
      return false
    }
    return true
  }
  let draining: Promise<string[]> | null = null
  function drain(problems: string[] = []): Promise<string[]> {
    if (draining) return draining
    const run = (async (): Promise<string[]> => {
      const sent: string[] = []
      for (const id of queue()) {
        // Hold all: nothing is packed or sent; the queue keeps what it has.
        if (!options.handin || gate.closed('') !== null) break
        // Its column took it up again since it was queued: the column hands it in. A round Start again retired is never
        // handed in (startAgain.ts).
        if (inHand(id) || ledger.hiddenRound?.(id) === true) {
          queued.delete(id)
          continue
        }
        if (await handInOne(id, problems)) {
          queued.delete(id)
          sent.push(id)
        }
      }
      return sent
    })()
      .catch((): string[] => [])
      .finally(() => {
        draining = null
      })
    draining = run
    return run
  }

  // ---- Round receipts: each reviewed round's record on Evani.app, and the account's receipts read back. ----
  const RECEIPTS_A_BEAT = 100
  async function storeReceipts(problems: string[]): Promise<number> {
    let stored = 0
    // A code item's rounds (a mechanic's) stay in its project: never a receipt on Evani.app.
    const rounds = Object.values(ledger.rounds()).filter((r) => r.review !== null && !isCodeBlock(r.block) && !isOwnBlock(r.block)).sort((a, b) => (a.round < b.round ? -1 : 1))
    for (const r of rounds) {
      const hash = sha256(stable(r))
      if (memory.receipts[r.round] === hash) continue
      if (stored >= RECEIPTS_A_BEAT) break
      const reply = await site.request('PUT', `/v1/harness/commons/rounds/${r.block}/${r.round}`, r)
      if (siteWait(reply, now(), 'the receipt') !== null || reply.status === 401 || reply.status === 403) {
        problems.push('Evani.app did not take the round receipts right now: they are stored at the next heartbeat')
        break
      }
      // Stored, or refused for what this very record is (decided already, another account's id): not asked again.
      if (reply.status !== 200) problems.push(`Evani.app did not keep the receipt of round ${r.n} of ${r.block}: ${siteWords(reply, String(reply.status))}`.slice(0, 380))
      else stored += 1
      memory.receipts[r.round] = hash
    }
    if (stored > 0 || rounds.length > 0) remember()
    return stored
  }
  // The website's own record of a round's hand-in, as the round's `send` (never a PC's memory of it).
  function sendOf(view: unknown, at: string): RoundRecord['send'] {
    if (!isObj(view) || typeof view.id !== 'string' || !/^cs_[A-Za-z0-9_-]{8,40}$/.test(view.id)) return null
    const state = view.state === 'held' ? 'held' : view.state === 'accepted' ? 'live' : view.state === 'refused' && view.again !== true && view.withdrawn !== true ? 'refused' : null
    return state === null ? null : { submission: view.id, state, reason: state === 'refused' ? line(view.reason, 'it was refused').slice(0, 600) : '', at }
  }
  async function readReceipts(problems: string[]): Promise<number> {
    const list = await site.request('GET', '/v1/harness/commons/rounds')
    if (list.status !== 200 || !isObj(list.data) || !Array.isArray(list.data.blocks)) {
      problems.push('The account’s round receipts could not be read from Evani.app right now')
      return 0
    }
    let read = 0
    for (const block of (list.data.blocks as unknown[]).filter((b): b is string => typeof b === 'string' && BLOCK_RE.test(b))) {
      let after: string | null = null
      for (let page = 0; page < 100; page++) {
        const r: SiteReply = await site.request('GET', '/v1/harness/commons/rounds', undefined, { block, ...(after ? { after } : {}) })
        if (r.status !== 200 || !isObj(r.data) || !Array.isArray(r.data.rounds)) return read
        for (const view of r.data.rounds as unknown[]) {
          const got = isObj(view) ? readRound(JSON.stringify(view.receipt)) : null
          // A round Start again retired is not read back in from its receipt (startAgain.ts): it stays retired.
          if (!got || !got.ok || got.value.block !== block || ledger.round(got.value.round) !== null || ledger.hiddenRound?.(got.value.round) === true) continue
          const send = sendOf(isObj(view) ? view.submission : null, got.value.send?.at ?? iso())
          // A receipt that says "sent" with no hand-in the website knows of is kept as not sent.
          const round: RoundRecord = { ...got.value, send: got.value.pack === null ? null : send }
          memory.receipts[round.round] = sha256(stable(got.value))
          if (await write('imported', 'sync', `Round ${round.n} of ${block}: its receipt was read from Evani.app`, { install: round.install }, { round }, round)) read += 1
        }
        after = typeof r.data.next === 'string' && isRoundId(r.data.next) ? r.data.next : null
        if (after === null) break
      }
    }
    if (read > 0) remember()
    return read
  }

  // ---- A round judged against a version that can never be sent: decided once more (26 Nov 2026, column 108). ----
  // Before the online check's bar learnt `rivalOf`, a trusted round whose base was this PC's own version was judged
  // against that version's score even when it could never be sent (kept under another id of the block, alias-id): column
  // 108's round 2 ended "Not sent: not better" with nothing live on Evani.app, and its Submit was greyed out. Such a round
  // is judged once more, with the bar the check gives now: what is live (or nothing, a first version at any score),
  // against the block's lock as Evani.app has it now and the trusted list as it is now; every trust check runs again. Only
  // a trusted round that was never folded, packed or sent, whose column is not at work on it, whose base is the version
  // this PC still holds and that version is no rival. Once per round (remembered): a round still not better stays so.
  // Better now: its verdict is written and it goes on the hand-in queue, which packs and sends it (no fold).
  // 27 Nov 2026, Evani.Dev column 143 (Wave foam): after the owner turned rounds 1, 3 and 5 down, one beat decided rounds 6,
  // 7, 8, 9 and 10 again as "the first version" (nothing live, the base refused) and queued all five; only the column's stop
  // and a restart kept five rounds worse than round 12 from being sent, oldest first. By the rules as they stand:
  // - "the first" is one version (REPO-09: a round that beats the website or is the first; one send per asset, style and
  //   round), so a beat hands in at most one round of a block: the best of those that pass, by the one bar taken in turn
  //   (oldest first, a later one only when it beats the one before, as a run's rounds are judged), and only while nothing of
  //   the block waits for the owner or is queued. The others are decided as they stand (not better) and never sent by it;
  // - after his Reject nothing starts by itself (docs/evani-commons.md, "What his Reject means"): with nothing live and the
  //   base a round he turned down, no older round goes as the first version by itself; his Submit or Run again decides;
  // - nothing of a column that is stopped, blocked or at work (docs: the heartbeat runs for none of them).
  async function rejudge(index: Map<string, Online | null>, here: LocalIndex, problems: string[]): Promise<void> {
    if (!options.trusted) return
    let list: TrustedList | null = null
    // `runAt`: each round’s column’s run when it was judged (the run binding, docs/evani-commons.md 5.41): the trusted list is
    // read in between, and a Go or Submit meanwhile puts the column to work in a new run, which this verdict never enters.
    const passed = new Map<string, { r: RoundRecord; v: ReturnType<typeof judge>; words: string }[]>()
    const runAt = new Map<string, string | null>()
    for (const r of Object.values(ledger.rounds()).sort((a, b) => (a.round < b.round ? -1 : 1))) {
      if (memory.rejudged[r.round] !== undefined || memory.refused[r.round] !== undefined) continue
      if (r.review === null || r.verdict === null || r.verdict.trusted !== true || r.verdict.beats_base) continue
      // A re-base round is never judged again as a win (its own bar, rebaseVerdict): never re-checked here.
      if (r.kind === 'rebase') continue
      if (r.fold !== null || r.pack !== null || r.send !== null || r.build === null || r.base.kind !== 'local' || r.base.version === null) continue
      if (isCodeBlock(r.block) || isOwnBlock(r.block) || isAliasId(r.block) || inHand(r.round)) continue
      const col = ledger.column(r.column)
      if (col !== null && (col.stop !== null || col.blocked !== null || (WORK_STEPS as readonly string[]).includes(col.step) || gate.closed(col.column) !== null)) continue
      runAt.set(r.round, col?.run?.id ?? null)
      const online = pick(index, r.block)
      if (online === null) continue
      const local = localOf(r.block, pick(here.rows, r.block))
      if (local === null || local.version !== r.base.version || rivalOf(local)) continue
      if (local.refused && (online?.live ?? null) === null) continue
      if (list === null) {
        try {
          list = await (options.trusted as () => Promise<TrustedList>)()
        } catch {
          problems.push('The trusted-model list could not be read, so no round was re-checked this beat')
          return
        }
      }
      // Judged only under the lock its review was scored against (the fifth safety review): the same reference and the same
      // prompt words as Evani.app holds now. Otherwise it is left as it is (looked at again next beat: a lock changed back
      // is taken then); the owner's Submit has it scored again.
      // The column says so, once, in one plain line (the sixth safety review, N3: before, it was skipped in silence); written
      // again only when the reason changes, never every beat.
      const held = options.scoredUnder ? await options.scoredUnder(r, online ? { reference_sha256: online.reference_sha256, prompt_version: online.prompt.version, prompt_sha256: online.prompt.sha256 } : undefined) : null
      if (held !== null) {
        if (memory.heldBack[r.round] !== held) {
          if (await write('site.state', 'sync', `Round ${r.n} of ${r.block} is held back: ${line(held, 'its scores were not given under the lock now')}. The owner’s Submit has it scored again by a trusted reviewer`, { code: 'held-back', held_back: true }, {}, r)) {
            memory.heldBack[r.round] = held
            remember()
          }
        }
        continue
      }
      if (memory.heldBack[r.round] !== undefined) {
        delete memory.heldBack[r.round]
        remember()
      }
      const against = r.review.against
      const lock = online ? { reference_sha256: online.reference_sha256, prompt_version: online.prompt.version, first: false } : { reference_sha256: against.reference_sha256, prompt_version: against.prompt_version, first: true }
      const v = judge(r, { score: online?.live?.score ?? null, lock }, list)
      // The owner reads it on the column's card (27 Nov 2026, column 143: "decided again … It is handed in" read as sent): it
      // says plainly that it is only queued here, not sent.
      const words = `Round ${r.n} of ${r.block} checked again, as this PC’s own version can no longer be sent: ${online?.live ? `against Evani.app’s live version it is ${v.why}` : `nothing is live on Evani.app, so ${v.why}`}. It can now be sent to Evani.app; nothing is sent yet`
      if (handInOk(v)) passed.set(r.block, [...(passed.get(r.block) ?? []), { r, v, words }])
      else {
        memory.rejudged[r.round] = iso()
        remember()
      }
    }
    for (const [block, found] of passed) {
      const all = [...found].sort((a, b) => a.r.n - b.r.n)
      // Something of the block waits for the owner, or is queued: that is the one in hand; nothing more now.
      if (ledger.block(block)?.held || queue().some((id) => ledger.round(id)?.block === block)) continue
      let best = all[0]
      for (const x of all.slice(1)) if (beats(x.r.review, best.r.review)) best = x
      // Read again now, after the waits above: still the same run, its column still not at work, stopped, blocked or held,
      // and the round still as judged. Otherwise nothing is written and it is looked at again next beat.
      const now1 = ledger.column(best.r.column)
      const same = ledger.round(best.r.round)
      if (now1 !== null && ((now1.run?.id ?? null) !== (runAt.get(best.r.round) ?? null) || now1.stop !== null || now1.blocked !== null || (WORK_STEPS as readonly string[]).includes(now1.step) || gate.closed(now1.column) !== null)) continue
      if (same === null || same.fold !== null || same.pack !== null || same.send !== null || JSON.stringify(same.review) !== JSON.stringify(best.r.review) || JSON.stringify(same.verdict) !== JSON.stringify(best.r.verdict)) continue
      // A verdict that could not be written is tried at the next beat; any other answer is final for this round.
      if (!(await write('verdict', 'sync', best.words, { ...best.v, rejudged: true, was: (best.r.verdict as NonNullable<RoundRecord['verdict']>).why }, { round: { ...structuredClone(best.r), verdict: best.v } }, best.r))) continue
      for (const x of all) memory.rejudged[x.r.round] = iso()
      remember()
      enqueue(best.r.round)
    }
  }

  // ---- Rounds waiting for the owner's approval on Evani.app (2026-11-26, Evani.Dev columns 84, 85 and 119). ----
  // The website's own record of each round this PC holds as waiting: approved or rejected is written to the round (and
  // the block's hand-in mark let go), still waiting or still being checked is remembered with the time, and a round the
  // website has no hand-in of, by its round or by its submission id, is remembered as never received. A website that
  // can't answer changes nothing: the last confirmation stands, and the Workshop says how old it is.
  const confirmed = new Map<string, HandinCheck>()
  const CHECKING = new Set(['uploading', 'queued', 'checking'])
  let checking: Promise<number> | null = null
  function settleHeld(): Promise<number> {
    if (checking) return checking
    const run = (async (): Promise<number> => {
      let settled = 0
      const held = Object.values(ledger.rounds()).filter((x) => x.send?.state === 'held')
      for (const id of [...confirmed.keys()]) if (!held.some((r) => r.round === id)) confirmed.delete(id)
      for (const r of held) {
        const at = iso()
        let seen = await site.request('GET', '/v1/harness/commons/submissions', undefined, { round: r.round })
        // A hand-in from before the website kept rounds by their id: asked by its submission id instead.
        if (seen.status === 404 && r.send !== null && /^cs_[A-Za-z0-9_-]{8,40}$/.test(r.send.submission)) seen = await site.request('GET', `/v1/harness/commons/submissions/${encodeURIComponent(r.send.submission)}`)
        if (seen.status === 404) {
          confirmed.set(r.round, { state: 'missing', at, words: `Evani.app has no hand-in of round ${r.n}, so it is not waiting for approval` })
          continue
        }
        const view = seen.status === 200 && isObj(seen.data) && isObj(seen.data.submission) ? seen.data.submission : null
        if (view === null) continue
        const send = sendOf(view, at)
        if (send !== null && send.state !== 'held') {
          confirmed.delete(r.round)
          const block = ledger.block(r.block)
          const records: CarriedRecords = { round: { ...structuredClone(r), send }, ...(block !== null && block.held?.round === r.round ? { block: { ...structuredClone(block), held: null } } : {}) }
          const wrote = await write('site.state', 'sync', send.state === 'live' ? `Round ${r.n} of ${r.block} was approved: it is live` : `Round ${r.n} of ${r.block} was not approved: ${send.reason}`, { submission: send.submission, state: send.state }, records, r)
          if (wrote) settled += 1
          // His Reject is told once, by the check that saw it leave his queue (2026-11-26, the owner: "the rejection comes
          // back to the user and says ... the reason").
          const why = ownerRejection(send)
          if (wrote && why !== null) {
            try {
              await options.rejected?.({ ...structuredClone(r), send }, why)
            } catch {
              // The column's record says it too; a notice that could not be told is not tried again.
            }
          }
          continue
        }
        const state = typeof view.state === 'string' ? view.state : ''
        if (send !== null) confirmed.set(r.round, { state: 'held', at })
        else if (CHECKING.has(state)) confirmed.set(r.round, { state: 'checking', at })
        // Withdrawn, failed, or refused with a new send allowed: the website no longer holds it for approval.
        else confirmed.set(r.round, { state: 'missing', at, words: `Evani.app no longer holds round ${r.n} for approval (${state || 'no state'}${typeof view.reason === 'string' && view.reason ? `: ${line(view.reason, '').slice(0, 200)}` : ''})` })
      }
      return settled
    })().finally(() => {
      checking = null
    })
    checking = run
    return run
  }
  function handins(): Record<string, HandinCheck> {
    return Object.fromEntries([...confirmed].map(([k, v]) => [k, { ...v }]))
  }
  const anyHeld = (): boolean => Object.values(ledger.rounds()).some((x) => x.send?.state === 'held')

  // ---- The heartbeat. ----
  const IMPORTS_A_BEAT = 5
  // Any other put-back the heartbeat had refused (stuckKey): not asked again by the heartbeat while nothing changed.
  const notPutBack = new Set<string>()
  // Is a column of the block at work (a step under way, not stopped or blocked)? Its copy is not changed under it.
  // A round Evani.app holds already, live or waiting for approval (handin.ts onSiteAlready): never a missed hand-in.
  const onSiteOf = (id: string): boolean => {
    const r = ledger.round(id)
    return r !== null && onSiteAlready(ledger, r) !== null
  }
  const atWorkOn = (block: string): boolean => {
    const forms = new Set(formsOf(block))
    return Object.values(ledger.columns(project)).some((c) => forms.has(c.block) && (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null)
  }
  const FLAG_WORDS: Record<BlockFlag, string> = {
    'missing-online': 'this PC has a version and Evani.app has none',
    'missing-local': 'Evani.app has a live version this PC does not hold',
    'local-ahead-unsent': 'this PC has a trusted, better version that was never sent',
    'live-ahead': 'the live version is ahead of this PC’s',
    'built-from-older-blocks': 'it was built from an older version of one of its blocks'
  }
  let pulled = false
  async function beatNow(o: { pull?: boolean }): Promise<HeartbeatReport> {
    const report: HeartbeatReport = { ok: false, held: gate.closed('') !== null, words: '', blocks: 0, imported: [], queued: [], sent: [], flagged: {}, fresh: [], receipts: { stored: 0, read: 0 }, problems: [] }
    const notNow = (out: StepOutcome): HeartbeatReport => ({ ...report, words: `The heartbeat could not compare anything: ${outWords(out) || 'no answer'}`.slice(0, 380) })
    const index = await readIndex('the heartbeat')
    if ('out' in index) return notNow(index.out)
    let here = await localIndex()
    if ('out' in here) return notNow(here.out)
    report.ok = true
    // The account's receipts first: a second PC learns of every scored round before it compares.
    if (!pulled || o.pull === true) {
      report.receipts.read = await readReceipts(report.problems)
      pulled = true
    }
    // What the website did with what waited for approval.
    await settleHeld()
    const keys = [...new Set<string>([...index.blocks.keys(), ...[...here.rows].filter(([, row]) => typeof row.version === 'string' && HASH12_RE.test(row.version)).map(([k]) => k), ...Object.keys(ledger.blocks())])].sort()
    const liveOf = (block: string): Online['live'] => index.blocks.get(block)?.live ?? null
    // First what there is to do: fold in what is ahead online (a few a beat), and find the missed hand-ins.
    let folds = 0
    for (const block of keys) {
      if (index.blocks.get(block) === null) continue
      // Another id of a block (options.forms): what is live and what is handed in are its canonical id's, never its own.
      if (isAliasId(block)) continue
      // A block Start again retired (startAgain.ts): nothing of it is folded back in or handed in until it is started again.
      if (ledger.retired?.(block)) continue
      const live = liveOf(block)
      const local = localOf(block, here.rows.get(block))
      // This PC's copy is a round the owner turned down, and another version is live (28 Nov 2026, Wave foam: round 12 live,
      // round 13 turned down and still this PC's copy): the live version is put back over it (putBack: takeLive, the
      // engine's --over-local with every guard of TOOL-39; a new commit, the replaced copy kept and logged), the same as the
      // block's own next check would. A plain fold of live clashes with that copy, so before this it was tried every beat and
      // nothing changed. Never under Hold all, never while a column of the block is at work. A turned-down copy is never kept,
      // and live is never taken over it when that would break the build or other blocks' work (Wave foam round 13, later
      // the same day: keep-local would have made the turned-down round the version Oceans builds on); a refusal is one
      // problem line, not asked again until this PC's copy, the main branch or live changes (`stuck`).
      if (live !== null && local !== null && local.refused && local.version !== live.version) {
        // A put-back that could not succeed is not asked again until this PC's copy, the main branch or live changes.
        const key = stuckKey(block, live.version, local.version, here.engine)
        if (report.held || folds >= IMPORTS_A_BEAT || stuck.has(key) || notPutBack.has(key) || atWorkOn(block)) continue
        folds += 1
        const back = await putBackOf(block, '', live, local, here.engine)
        if ('done' in back || 'kept' in back) report.imported.push(block)
        else if ('refused' in back) {
          notPutBack.add(key)
          // The plain line reaches the orchestrator once (the heartbeat's news), as found: never each beat.
          if (back.refused.code === 'turned-down-clash') report.fresh.push(back.refused.words)
          report.problems.push((back.refused.code === 'turned-down-clash' ? back.refused.words : `${block}: round ${local.refused.n} was turned down and the live version could not be put back over it: ${back.refused.words}`).slice(0, 380))
        } else if ('skipped' in back) report.problems.push(`${block}: the live version is not put back over turned-down round ${local.refused.n} yet: ${back.skipped}`.slice(0, 380))
        continue
      }
      // A copy kept over this very live version (TOOL-39) is not folded over again: that was settled when it was kept.
      if (live !== null && (local === null || (local.version !== live.version && !localBeats(local, live) && local.kept?.over !== live.version))) {
        if (report.held || folds >= IMPORTS_A_BEAT) continue
        folds += 1
        const folded = await importLive(block, live, '')
        if ('out' in folded) report.problems.push(`${block}: the live version is not folded in yet: ${outWords(folded.out)}`.slice(0, 380))
        else {
          report.imported.push(block)
          const was = ledger.block(block)
          if (was !== null) await write('imported', 'sync', `${block}: the live version ${live.version} was folded into this PC’s checkout`, { block, version: live.version, commit: folded.commit }, { block: { ...structuredClone(was), local: { version: live.version, score: live.score, commit: folded.commit, round: null } } })
        }
      } else if (live !== null && local !== null && local.engineHas !== undefined && local.version === live.version) {
        // The round went live under the id it was packed again as, and the engine's index still names the fold's
        // (2026-11-26, Evani.Dev column 119; the hand-in tells it at the pack since, handin.ts tellEngine): the live
        // package goes to the engine's own `fold --package`, which for the same round records its id and writes no code.
        const key = `${block}#${live.version}`
        if (report.held || folds >= IMPORTS_A_BEAT || untold.has(key)) continue
        folds += 1
        const told = await importLive(block, live, '')
        if ('out' in told) {
          if ('refused' in told.out && told.out.refused.final) untold.add(key)
          report.problems.push(`${block}: the engine still records ${local.engineHas} for the round that is live as ${live.version}: ${outWords(told.out)}`.slice(0, 380))
        } else {
          report.imported.push(block)
          await write('imported', 'sync', `${block}: the engine now records the live version ${live.version} (the same round, packed again; it recorded ${local.engineHas})`, { block, version: live.version, commit: told.commit, was: local.engineHas }, {})
        }
      } else if (local !== null && local.round !== null && local.trusted && local.version !== live?.version && localBeats(local, live) && ledger.round(local.round)?.send === null && !onSiteOf(local.round)) enqueue(local.round)
    }
    // Under Hold all nothing is decided anew either: the re-check waits for a beat with the hold off.
    if (!report.held) await rejudge(index.blocks, here, report.problems)
    report.sent = await drain(report.problems)
    if (report.imported.length > 0) {
      const again = await localIndex()
      if (!('out' in again)) here = again
    }
    // Then every block's record, with its flags as they are now.
    for (const block of keys) {
      const online = index.blocks.get(block)
      if (online === null) continue
      // A block Start again retired keeps the record its retirement left until it is started again or put back.
      if (ledger.retired?.(block)) continue
      const live = online?.live ?? null
      const row = here.rows.get(block)
      const local = localOf(block, row)
      const was = ledger.block(block)
      if (live === null && local === null && was === null && online === undefined) continue
      const flags = new Set<BlockFlag>()
      const round = local !== null && local.round !== null ? ledger.round(local.round) : null
      if (live !== null && local === null) flags.add('missing-local')
      else if (live !== null && local !== null && local.version !== live.version && !localBeats(local, live)) flags.add('live-ahead')
      if (local !== null && live === null) flags.add('missing-online')
      if (!isAliasId(block) && local !== null && local.version !== live?.version && local.trusted && round !== null && round.send === null && !inHand(round.round) && localBeats(local, live) && memory.refused[round.round] === undefined) flags.add('local-ahead-unsent')
      for (const part of round?.built_from ?? []) {
        const now = localOf(part.block, here.rows.get(part.block))
        const current = now?.version ?? liveOf(part.block)?.version
        if (current !== undefined && !sameVersion(part.block, part.version, current, here) && now?.engineHas !== part.version) flags.add('built-from-older-blocks')
      }
      const listed = BLOCK_FLAGS.filter((f) => flags.has(f))
      if (listed.length > 0) report.flagged[block] = listed
      for (const f of listed) if (!(was?.flags ?? []).includes(f)) report.fresh.push(`${block}: ${FLAG_WORDS[f]}`)
      const sameLive = was !== null && was.live !== null && live !== null && was.live.version === live.version && online !== undefined && was.live.reference_sha256 === online.reference_sha256 && was.live.prompt.version === online.prompt.version
      const needs = Array.isArray(row?.needs) ? (row.needs as unknown[]).map((n) => (typeof n === 'string' && !n.includes('@') ? `${n}@${block.split('@')[1]}` : n)).filter((p): p is string => typeof p === 'string' && BLOCK_RE.test(p) && p !== block) : []
      const record: BlockRecord = {
        v: 1,
        block,
        kind: was && !(was.kind === 'model' && /^material-/.test(block)) ? was.kind : kindOf(block, needs.length > 0, row?.kind, online?.kind),
        composite_of: was !== null && was.composite_of.length > 0 ? was.composite_of : [...new Set(needs)],
        live: live !== null && online ? { version: live.version, score: live.score, reference_sha256: online.reference_sha256, prompt: online.prompt, checked_at: sameLive && was?.live ? was.live.checked_at : iso() } : null,
        local: local === null ? null : { version: local.version, score: local.score ?? { stars: 0 }, commit: local.commit, round: local.round },
        held: was?.held ?? null,
        claim: was?.claim ?? null,
        flags: listed
      }
      report.blocks += 1
      if (blockProblem(record) !== null || (was !== null && stable(was) === stable(record))) continue
      const says = [live === null ? 'nothing is live' : `live ${live.version}`, local === null ? 'nothing here' : `here ${local.version}`, ...listed.map((f) => FLAG_WORDS[f])]
      await write('site.state', 'sync', `${block}: ${says.join('; ')}`, { flags: listed }, { block: record })
    }
    if (!report.held) report.receipts.stored = await storeReceipts(report.problems)
    report.queued = queue()
    const n = Object.keys(report.flagged).length
    report.words = `Heartbeat${report.held ? ' (Hold all is on: nothing was started)' : ''}: ${report.blocks} blocks compared with Evani.app; ${report.imported.length} folded in, ${report.sent.length} handed in, ${report.queued.length} waiting to be handed in, ${n} flagged`
    await write('heartbeat.done', 'sync', report.words, { blocks: report.blocks, imported: report.imported.length, queued: report.queued.length, sent: report.sent.length, flagged: n, held: report.held }, {})
    if (report.fresh.length > 0) {
      try {
        await options.notice?.(`The Evani.commons heartbeat found ${report.fresh.length === 1 ? 'something new' : `${report.fresh.length} new things`}: ${report.fresh.join('; ')}`.slice(0, 900))
      } catch {
        // The flags are on the records whether or not the notice went.
      }
    }
    try {
      await options.beaten?.(report)
    } catch {
      // The reconcile pass says its own results on its columns; the beat stands.
    }
    return report
  }
  let beating: Promise<HeartbeatReport> | null = null
  // Whether the beat that is running began under Hold all (it then folds, re-checks and sends nothing).
  let beatHeld = false
  function heartbeat(o: { pull?: boolean } = {}): Promise<HeartbeatReport> {
    // Hold all is only a pause (the owner, 26 Nov 2026: "hold all is pause as soon as it is released normal process
    // resumes"): a beat asked for after the lift while a held beat is still running gets a beat of its own once that
    // one ends, so nothing the held beat left waits for the next 30-minute beat.
    if (beating) return beatHeld && gate.closed('') === null ? beating.then(() => heartbeat(o)) : beating
    beatHeld = gate.closed('') !== null
    const run = beatNow(o)
      .catch((error): HeartbeatReport => ({ ok: false, held: gate.closed('') !== null, words: `The heartbeat could not be made: ${line((error as Error)?.message, 'no reason was given')}`, blocks: 0, imported: [], queued: queue(), sent: [], flagged: {}, fresh: [], receipts: { stored: 0, read: 0 }, problems: [] }))
      .finally(() => {
        beating = null
      })
    beating = run
    return run
  }

  // ---- The schedule: one timer every 2 minutes. Waiting rounds each time while any wait, claims every 10 minutes, the
  // beat every 30 (in place of that time's other work), and one beat at the start. ----
  const timer = options.timer ?? { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) }
  let handle: unknown = null
  let on = false
  let ticks = 0
  // `beat: false` (a desk in Evani.App's own copy while the blocks' home beats for the PC, index.ts): the same timer renews
  // claims and checks waiting rounds, and compares, folds and sends nothing PC-wide.
  let beatOn = true
  const atWork = (): string[] => Object.values(ledger.columns(project)).filter((c) => (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null).map((c) => c.column)
  function arm(): void {
    if (!on) return
    handle = timer.set(() => {
      handle = null
      ticks += 1
      const beat = beatOn && ticks % (HEARTBEAT_MS / PENDING_MS) === 0
      const claims = !beat && ticks % (RENEW_MS / PENDING_MS) === 0 ? renew(atWork()).then(() => {}) : Promise.resolve()
      const work = beat ? heartbeat().then(() => {}) : claims.then(() => (beating === null && anyHeld() ? settleHeld().then(() => {}) : undefined))
      void work.catch(() => {}).then(arm)
    }, PENDING_MS)
  }
  function start(o: { beat?: boolean } = {}): void {
    if (on) return
    on = true
    beatOn = o.beat !== false
    if (!beatOn) return arm()
    void heartbeat()
      .catch(() => {})
      .then(arm)
  }
  function stop(): void {
    on = false
    if (handle !== null) timer.clear(handle)
    handle = null
  }
  async function settled(): Promise<void> {
    for (let i = 0; i < 100 && (beating !== null || draining !== null || checking !== null); i++) await Promise.allSettled([beating, draining, checking])
  }

  return { checkOnline, takeLive, putBack, claim, renew, release, heartbeat, queue, drain: () => drain(), checkHeld: () => settleHeld(), handins, start, stop, settled }
}
