// Signed reviews in Evani.App, without Electron (docs/evani-commons.md 4.5; the record: platform/protocol/commons.ts
// "Signed reviews"; wired in commons.ts). SWITCHED OFF (SIGNED_REVIEWS_IN_APP): with it off no key is made, nothing is
// signed and nothing extra is sent; a send goes exactly as before.
//
// With it on, when the built-in Evani.commons tab sends a round and names the reviewer helper that scored it
// (`review_agent`), Evani.App signs a review record, but only from what it observed itself:
//   - the helper must be one Evani.App started for this tab in this project (the tab abilities' own record);
//   - the model is read from that helper's own session (every response it gave must report the same exact model id),
//     never from text the tab, the package or the folder supplies. A helper run by Codex on an OpenAI sign-in (Sol,
//     Astra) is read from Codex's own rollout: every turn must name the same exact model, and it must be the model
//     family Evani.App started the helper as (2026-11-13: a trusted Sol or Astra review was never signed before);
//   - the helper's own submit_review / submit_rescore call for that round must be in its session, and when it gave a
//     score, the round's score must be that one;
//   - the hashes come from the package folder itself.
// If anything is missing it signs nothing and the round goes as today (the server then reviews it in full).
//
// The author's model (2026-11-14; Evani.Dev's tab 1.5.72 sends `author_thread`, the round's author helper): read the same
// way, from the author helper's own session, never from what the tab or the package says. The helper must be one Evani.App
// started for this tab in this project, its session must hold its own submit_round that posted that round (the tab's own
// answer naming the round), and every response it gave must report one exact model id. Signed as `author_model`,
// family@major.minor (modelIdentity). When the thread can't be found or read, nothing is signed for the author (the review
// itself still is) and the reason goes back for the round's record. A send without `author_thread` goes exactly as before.
//
// The key: one Ed25519 key pair per install, made on first need, its private half kept encrypted by the operating
// system's store (Electron safeStorage: DPAPI on Windows, the Keychain on macOS; the same store as the sign-in and the
// key vault), registered with the server for the signed-in account. Never in a package, a log or the tab.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import { halfStars, modelIdentity, parseReviewerModel, rawEd25519Public, reviewKeyId, signReview, signedReviewerTrusted, type CommonsManifest, type ReviewEnvelope, type ReviewPayload, type ReviewProvider } from '../../platform/protocol/commons'
import { modelFamilyVersion } from '../../platform/protocol/commonsTrust'
import { endpointRefusal } from './commonsReviewSeenCore'
import { readStepId } from '../../platform/protocol/commonsRecords'
import type { ZipFile } from '../../platform/protocol/strictZip'

// The app's switch: on since the owner's card, 2026-11-12 ("Yes, send on its own": a trusted review is accepted on the
// live server too; Bible REPO-22). The server is the real switch: while its own is off it doesn't take the key (404),
// so nothing is signed and a send goes exactly as before (docs/evani-commons.md 4.5).
export const SIGNED_REVIEWS_IN_APP = true

type MaybePromise<T> = T | Promise<T>

// The OS-encrypted store for the one key (the wiring: safeStorage and a file in the data folder; tests: a fake).
export interface ReviewKeyStore {
  canEncrypt(): boolean
  read(): string | null // the decrypted JSON, or null when there is none (or it can't be decrypted)
  write(json: string): void // encrypts and saves; throws when it can't
}

export interface ReviewSignerDeps {
  enabled(): boolean
  keys: ReviewKeyStore
  appVersion(): string
  now(): number
  // The helper's session as Evani.App recorded it, only when it is a helper Evani.App started for this tab in this
  // project; null otherwise (or when its session can't be read). `transcript` is the session's own record (JSONL):
  // Claude Code's (provider 'anthropic', the default) or, for a helper run by Codex on an OpenAI sign-in, Codex's own
  // rollout ('openai'). `startedAs`: the model label Evani.App started the helper with ("Codex Sol"), when it has one.
  reviewerSession(projectId: string, tabId: string, agentId: string): MaybePromise<{ transcript: string; provider?: ReviewProvider; startedAs?: string } | null>
  log?(line: string): void
}

// What Evani.App read from the reviewer's own session.
export interface ReviewerSessionFacts {
  provider: ReviewProvider
  model: string
  requestId: string
  scores: number[] // the scores it posted itself for that round (none: it posted categories, the tab adds them up)
}

const MAX_TRANSCRIPT_BYTES = 40 * 1024 * 1024
const REVIEW_ACTIONS = new Set(['submit_review', 'submit_rescore'])
const TAB_CALL_RE = /(^|__)custom_tab_call$/
const PRINTABLE_ID_RE = /^[\x20-\x7e]{1,200}$/

// One custom_tab_call's input: a review of that round by this helper, and the score it gave (null: none, categories).
function reviewCall(input: unknown, round: number): { score: number | null } | null {
  const i = input && typeof input === 'object' ? (input as Record<string, any>) : {}
  if (!REVIEW_ACTIONS.has(i.action)) return null
  const args = i.arguments && typeof i.arguments === 'object' ? i.arguments : {}
  if (Number(args.round) !== round) return null
  return { score: typeof args.score === 'number' && Number.isFinite(args.score) ? halfStars(args.score) : null }
}

// The helper's session record, read by its own format: Claude Code's (the default) or Codex's rollout.
export function readReviewerSession(jsonl: string, round: number, provider: ReviewProvider = 'anthropic'): ReviewerSessionFacts | { why: string } {
  if (jsonl.length > MAX_TRANSCRIPT_BYTES) return { why: 'the reviewer’s session is too big to read' }
  const r = provider === 'openai' ? readCodexSession(jsonl, round) : readClaudeSession(jsonl, round)
  if ('why' in r) return r
  if (!r.reviewed) return { why: `the reviewer’s session has no review of round ${round}` }
  return { provider: r.provider, model: r.model, requestId: r.requestId, scores: r.scores }
}

// The one exact model a helper's session ran, from Claude Code's (or Codex's) own record of it: every response must report the
// same exact id, the model the API answered with. No review of any round is looked for: the review this is recorded for is
// the call Evani.App itself is answering right now (commonsReviewSeenCore.ts, at submit time). A helper Evani.App started as
// a named family ("Codex Sol") must have run that family. Never a name the helper, the tab or a package typed.
export function sessionModelSeen(rec: { transcript: string; provider?: ReviewProvider; startedAs?: string } | null): { model: string; provider: ReviewProvider } | { why: string } {
  if (!rec) return { why: 'Evani.App has no session record of that helper' }
  if (rec.transcript.length > MAX_TRANSCRIPT_BYTES) return { why: 'its session is too big to read' }
  const provider = rec.provider ?? 'anthropic'
  const f = provider === 'openai' ? readCodexSession(rec.transcript, -1) : readClaudeSession(rec.transcript, -1)
  return modelOfSession(f, provider, rec.startedAs)
}

// The same reading of a session's file, read in pieces (27 Nov 2026, Evani.Dev column 143): the 40 MB a session string may
// hold (MAX_TRANSCRIPT_BYTES) is no bound on a session. A reviewer that scores round after round in one session reads each
// round's pictures, which its session keeps, so it passed 40 MB in its 11th round: the whole file was refused as "too big
// to read" and two Fable 5.2 reviews were recorded with no model. Read line by line, a session of any length is read by the
// very same rules (every response one exact model, the family Evani.App started it as), and a line too long to read, or a
// file past the far limit, is refused, never skipped. `review`: the session must also hold the helper's own round_reviewed
// call for that round of that column with exactly these scores (a review recorded without its model, read again later:
// commons/index.ts reattest); none, or only another round's, is refused.
export const MAX_SESSION_FILE_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_SESSION_LINE_BYTES = 64 * 1024 * 1024
const READ_PIECE_BYTES = 1024 * 1024
export interface SessionFileRecord {
  file: string
  provider?: ReviewProvider
  startedAs?: string
}
export interface ReviewProofWanted {
  column: string
  round: string
  cats: Record<string, number>
  // When the review was written down (ms since 1970). Given: the hand-in call counts only when the session wrote it at or
  // before then (CALL_CLOCK_SLACK_MS for the two clocks), and, with `windowMs`, no earlier than that much before it; a
  // call with no time of its own then never counts. Left out: at any time.
  before?: number
  windowMs?: number
}
// A reading of a session: its one exact model, or why not. `retry`: only the file could not be found or read (it may be
// there later); every other refusal is about what the session or its start is, and stands. `holds`: a refusal of a
// session that does hold the review asked for (its model or start is what refused it). `unread`: the session could not
// be read in full (too big, a line too long, a line that is not a record), so whether it holds the review asked for can't
// be told (the second safety review, L1: the rule for reviews saved before runs were kept refuses it as it does a file
// that can't be read).
export type SessionSeen = { model: string; provider: ReviewProvider } | { why: string; retry?: true; holds?: true; unread?: true }
export interface SessionReadOptions {
  review?: ReviewProofWanted
  // Smaller limits than the real ones (tests).
  limits?: { fileBytes?: number; lineBytes?: number }
}
const CALL_CLOCK_SLACK_MS = 2_000

// The 27 Nov 2026 safety review (F4, OWN-12): a session's file can be up to 2 GB, and every start and Submit read each
// unattested review's sessions again. A refusal is remembered for that very question while the file is unchanged (its
// size and the time of its last change: a session still growing is read again, and its size checked against the limit
// again), and files are read one at a time.
const REFUSALS_KEPT = 200
const refusals = new Map<string, { size: number; mtimeMs: number; why: string; holds: boolean; unread: boolean }>()
let readTurn: Promise<unknown> = Promise.resolve()
const readStats = { reads: 0, atOnce: 0, maxAtOnce: 0 }
export const sessionReadStats = (): { reads: number; maxAtOnce: number } => ({ reads: readStats.reads, maxAtOnce: readStats.maxAtOnce })
export function forgetSessionRefusals(): void {
  refusals.clear()
  readStats.reads = 0
  readStats.maxAtOnce = 0
}
function inReadTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = readTurn.then(work, work)
  readTurn = run.catch(() => undefined)
  return run
}

export async function sessionFileModelSeen(rec: SessionFileRecord | null, opts: SessionReadOptions = {}): Promise<SessionSeen> {
  if (!rec) return { why: 'Evani.App has no session record of that helper', retry: true }
  const provider = rec.provider ?? 'anthropic'
  const fileMax = Math.min(MAX_SESSION_FILE_BYTES, opts.limits?.fileBytes ?? MAX_SESSION_FILE_BYTES)
  const lineMax = Math.min(MAX_SESSION_LINE_BYTES, opts.limits?.lineBytes ?? MAX_SESSION_LINE_BYTES)
  const key = JSON.stringify([rec.file, provider, rec.startedAs ?? '', opts.review ?? null, fileMax, lineMax])
  return inReadTurn(async (): Promise<SessionSeen> => {
    let fh: fs.promises.FileHandle
    try {
      fh = await fs.promises.open(rec.file, 'r')
    } catch {
      return { why: 'its session can’t be read', retry: true }
    }
    readStats.atOnce += 1
    readStats.maxAtOnce = Math.max(readStats.maxAtOnce, readStats.atOnce)
    try {
      const st = await fh.stat()
      const kept = refusals.get(key)
      if (kept !== undefined && kept.size === st.size && kept.mtimeMs === st.mtimeMs) return { why: kept.why, ...(kept.holds ? { holds: true as const } : {}), ...(kept.unread ? { unread: true as const } : {}) }
      const seen = await readSession(fh, st.size, fileMax, lineMax, provider, rec.startedAs, opts.review)
      if ('why' in seen && seen.retry !== true) {
        if (refusals.size >= REFUSALS_KEPT) refusals.delete(refusals.keys().next().value as string)
        refusals.set(key, { size: st.size, mtimeMs: st.mtimeMs, why: seen.why, holds: seen.holds === true, unread: seen.unread === true })
      }
      return seen
    } catch {
      return { why: 'its session can’t be read', retry: true }
    } finally {
      readStats.atOnce -= 1
      await fh.close().catch(() => undefined)
    }
  })
}
// One reading of the file as long as it was when opened (a session still being written is read again next time, by its
// new size), line by line.
async function readSession(fh: fs.promises.FileHandle, size: number, fileMax: number, lineMax: number, provider: ReviewProvider, startedAs: string | undefined, review: ReviewProofWanted | undefined): Promise<SessionSeen> {
  if (size > fileMax) return { why: 'its session is too big to read', unread: true }
  readStats.reads += 1
  const scan = provider === 'openai' ? codexScan(-1) : claudeScan(-1)
  const cut = await feedPieces(fh, size, lineMax, scan)
  if (cut !== null) return cut
  const holds = review === undefined ? null : holdsReview(scan.calls(), review)
  // A line that is not a record could be the hand-in itself: "holds none" is said only of a session read in full.
  if (holds === false && scan.unparsed() > 0) return { why: 'a line of its session can’t be read, so whether it holds that review can’t be told', unread: true }
  if (holds === false) return { why: 'its session holds no review of its own of that round with those scores' }
  const seen = modelOfSession(scan.result(), provider, startedAs)
  return 'why' in seen && holds === true ? { ...seen, holds: true } : seen
}
// Feeds a session file to a scan in pieces, one whole line at a time; a refusal when a line is too long to read.
async function feedPieces(fh: fs.promises.FileHandle, size: number, lineMax: number, scan: { feed(line: string): void }): Promise<{ why: string; unread: true } | null> {
  const piece = Buffer.alloc(Math.min(READ_PIECE_BYTES, Math.max(1, size)))
  let rest: Buffer[] = []
  let restBytes = 0
  let pos = 0
  while (pos < size) {
    const { bytesRead } = await fh.read(piece, 0, Math.min(piece.length, size - pos), pos)
    if (bytesRead === 0) break
    pos += bytesRead
    let from = 0
    const got = piece.subarray(0, bytesRead)
    // A newline byte is never inside a UTF-8 character, so a line is cut there and decoded whole.
    for (let nl = got.indexOf(10, from); nl !== -1; nl = got.indexOf(10, from)) {
      const tail = got.subarray(from, nl)
      if (restBytes + tail.length > lineMax) return { why: 'a line of its session is too long to read', unread: true }
      scan.feed((restBytes ? Buffer.concat([...rest, tail]) : tail).toString('utf8'))
      rest = []
      restBytes = 0
      from = nl + 1
    }
    if (from < got.length) {
      restBytes += got.length - from
      if (restBytes > lineMax) return { why: 'a line of its session is too long to read', unread: true }
      rest.push(Buffer.from(got.subarray(from)))
    }
  }
  if (restBytes) scan.feed(Buffer.concat(rest).toString('utf8'))
  return null
}
// The helper's own round_reviewed call for this round of this column, with exactly these five scores (and, when asked,
// written into the session in the hand-in's time).
function holdsReview(calls: readonly FlowCall[], want: ReviewProofWanted): boolean {
  const keys = Object.keys(want.cats).sort()
  if (!keys.length) return false
  const timed = want.before !== undefined
  if (timed && !Number.isFinite(want.before)) return false
  if (want.windowMs !== undefined && (!timed || !Number.isFinite(want.windowMs) || want.windowMs < 0)) return false
  return calls.some(({ args: a, at }) => {
    if (timed) {
      if (at === null || at > (want.before as number) + CALL_CLOCK_SLACK_MS) return false
      if (want.windowMs !== undefined && at < (want.before as number) - want.windowMs) return false
    }
    const id = readStepId(a.step_id)
    if (id === null || id.step !== 'review' || id.column !== want.column || id.round !== want.round) return false
    const cats = a.cats && typeof a.cats === 'object' && !Array.isArray(a.cats) ? (a.cats as Record<string, unknown>) : null
    return !!cats && Object.keys(cats).length === keys.length && keys.every((k) => cats[k] === want.cats[k])
  })
}

// What a session's reading says of the model it ran, and whether that is the model Evani.App started it as.
function modelOfSession(f: ReturnType<SessionScan['result']>, provider: ReviewProvider, startedAs: string | undefined): { model: string; provider: ReviewProvider } | { why: string } {
  if ('why' in f) return { why: f.why.replace('the reviewer’s', 'its') }
  const ran = parseReviewerModel(f.model)
  if (!ran || ran.provider !== provider) return { why: `its session ran “${f.model.slice(0, 60)}”, which isn’t an exact model id` }
  // The family Evani.App launched it on must be known (fail closed: a helper started with no model, such as a general-purpose
  // helper that inherits whatever its caller runs, is refused), and its version too when the launch named one.
  const started = startedAs ? startedFamily(startedAs) : null
  if (!started) return { why: `Evani.App doesn’t know which model it launched it on${startedAs ? ` (it was started as “${String(startedAs).slice(0, 40)}”)` : ''}` }
  if (started.family !== ran.family || (started.identity && started.identity !== modelIdentity(f.model)))
    return { why: `Evani.App started it as ${String(startedAs).slice(0, 40)}, but its session ran ${f.model.slice(0, 60)}` }
  return { model: f.model, provider }
}

// ---- A helper's run, read from Evani.App's own records (commons.ts wires these; tests give their own) ----
export interface RunRecordDeps {
  // The helper a tab started that this id names (its own id, or a run carrying it on), or null.
  helperOf(who: string): { tabId: string; projectId: string; runId: string; agentId?: string } | null
  // Evani.App's own record of that run in the project (activity.ts), or undefined.
  runOf(projectId: string, runId: string): { model?: string; worker?: string } | undefined
  // Why that run is not on Anthropic's or OpenAI's own service as Evani.App launched it (no start record, the owner's own
  // model provider: commonsReviewSeenCore.ts endpointRefusal), or null.
  endpoint(projectId: string, run: { model?: string; worker?: string } | undefined): string | null
  // The run's own session file, wherever Evani.App's record finds it now (transcript.ts workerSessionRecord), or null.
  sessionOf(projectId: string, runId: string): Promise<{ file: string; provider: 'claude' | 'codex'; startedAs?: string } | null>
}
// The model of one run, from its own session: on Anthropic's or OpenAI's own service, started as a family Evani.App knows,
// and every answer of its session that one exact model of that family. `retry` only when its record checks out and just
// its session's file could not be found or read. `probe`: the file is read even when the run's start already refuses it,
// so a refusal still says whether that session holds the review asked for (`holds`).
export async function runSessionModel(deps: RunRecordDeps, projectId: string, runId: string, opts: SessionReadOptions & { probe?: boolean } = {}): Promise<SessionSeen> {
  const run = deps.runOf(projectId, runId)
  const endpoint = deps.endpoint(projectId, run)
  const f = await deps.sessionOf(projectId, runId)
  const startedAs = [f?.startedAs, run?.model, run?.worker].find((l): l is string => typeof l === 'string' && !!startedFamily(l))
  const early = endpoint ?? (startedAs === undefined ? 'Evani.App doesn’t know which model it launched it on' : null)
  if (early !== null) {
    if (!opts.probe || opts.review === undefined) return { why: early }
    // Probing and its session can't be found: whether it holds the review is unknown.
    if (f === null) return { why: early, retry: true }
    const seen = await sessionFileModelSeen({ file: f.file, provider: f.provider === 'codex' ? 'openai' : 'anthropic' }, { review: opts.review, ...(opts.limits ? { limits: opts.limits } : {}) })
    return { why: early, ...('holds' in seen && seen.holds ? { holds: true as const } : {}), ...('retry' in seen && seen.retry ? { retry: true as const } : {}), ...('unread' in seen && seen.unread ? { unread: true as const } : {}) }
  }
  if (f === null) return { why: 'Evani.App has no session record of that helper', retry: true }
  return sessionFileModelSeen({ file: f.file, provider: f.provider === 'codex' ? 'openai' : 'anthropic', ...(startedAs ? { startedAs } : {}) }, { ...(opts.review ? { review: opts.review } : {}), ...(opts.limits ? { limits: opts.limits } : {}) })
}

// ---- Every model a run's session answered with, and how often (3 Dec 2026, Evani.Dev columns 174, 177, 180) ----
// A Fable author hit the weekly limit, and Evani.App picked the very same session back up on Opus 5.5 (its run record:
// started as "fable-high", now "claude-opus-5-5", with the route note saying why). One session then holds both models'
// answers (174: 142 Fable 5.2, then 18 Opus 5.5), and the one-exact-model reading refused it, so the round kept no maker.
// This reading counts the answers per exact model instead, from the session's own record only: Claude Code's main chain
// (a side chain is a sub-agent, not the author; "<synthetic>" is Claude Code's own) or Codex's turns. Answers written after
// `until` (the hand-in, with the clocks' slack) are left out; one with no time of its own is counted.
export interface ModelCounts {
  counts: Record<string, number> // exact model id -> answers
}
function answerCountScan(provider: ReviewProvider, until: number | undefined): { feed(line: string): void; counts(): Record<string, number> } {
  const counts: Record<string, number> = {}
  const add = (model: unknown, at: unknown) => {
    if (typeof model !== 'string' || model === '' || model === '<synthetic>' || model.length > 200) return
    const t = timeOf(at)
    if (until !== undefined && t !== null && t > until + CALL_CLOCK_SLACK_MS) return
    counts[model] = (counts[model] ?? 0) + 1
  }
  return {
    feed(line) {
      if (!line.trim()) return
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      if (!e || typeof e !== 'object') return
      if (provider === 'openai') {
        if (e.type === 'turn_context' && e.payload && typeof e.payload === 'object') add(e.payload.model, e.timestamp)
        return
      }
      if (e.type !== 'assistant' || e.isSidechain === true || !e.message || typeof e.message !== 'object') return
      add(e.message.model, e.timestamp)
    },
    counts: () => counts
  }
}
export async function sessionFileModelCounts(rec: SessionFileRecord, opts: { until?: number; limits?: SessionReadOptions['limits'] } = {}): Promise<ModelCounts | { why: string; retry?: true; unread?: true }> {
  const provider = rec.provider ?? 'anthropic'
  const fileMax = Math.min(MAX_SESSION_FILE_BYTES, opts.limits?.fileBytes ?? MAX_SESSION_FILE_BYTES)
  const lineMax = Math.min(MAX_SESSION_LINE_BYTES, opts.limits?.lineBytes ?? MAX_SESSION_LINE_BYTES)
  return inReadTurn(async () => {
    let fh: fs.promises.FileHandle
    try {
      fh = await fs.promises.open(rec.file, 'r')
    } catch {
      return { why: 'its session can’t be read', retry: true as const }
    }
    try {
      const st = await fh.stat()
      if (st.size > fileMax) return { why: 'its session is too big to read', unread: true as const }
      readStats.reads += 1
      const scan = answerCountScan(provider, opts.until)
      const cut = await feedPieces(fh, st.size, lineMax, scan)
      return cut ?? { counts: scan.counts() }
    } catch {
      return { why: 'its session can’t be read', retry: true as const }
    } finally {
      await fh.close().catch(() => undefined)
    }
  })
}
// The labels Evani.App started a run with, each naming a model family it knows (its own start record: the model it was
// launched on, which a route after a usage limit rewrites, and the helper type it was asked for; a Codex run's launch
// label too), and the one the old reading took first.
function startLabels(run: { model?: string; worker?: string } | undefined, startedAs?: string): string[] {
  return [...new Set([startedAs, run?.model, run?.worker].filter((l): l is string => typeof l === 'string' && !!startedFamily(l)))]
}
// A run's answers per model ("family@major.minor"), each one a model Evani.App started that very run as: a session whose
// answers name a model none of its start labels names (another family, or another version than a label names) is refused.
// The same run checks as runSessionModel (Anthropic's or OpenAI's own service, a start Evani.App knows the model of).
export async function runSessionModels(deps: RunRecordDeps, projectId: string, runId: string, opts: { until?: number; limits?: SessionReadOptions['limits'] } = {}): Promise<{ counts: Record<string, number>; provider: ReviewProvider } | { why: string; retry?: true }> {
  const run = deps.runOf(projectId, runId)
  const endpoint = deps.endpoint(projectId, run)
  if (endpoint !== null) return { why: endpoint }
  const f = await deps.sessionOf(projectId, runId)
  const labels = startLabels(run, f?.startedAs)
  if (!labels.length) return { why: 'Evani.App doesn’t know which model it launched it on' }
  if (f === null) return { why: 'Evani.App has no session record of that helper', retry: true }
  const provider: ReviewProvider = f.provider === 'codex' ? 'openai' : 'anthropic'
  const read = await sessionFileModelCounts({ file: f.file, provider }, opts)
  if ('why' in read) return read.retry ? { why: read.why, retry: true } : { why: read.why }
  const out: Record<string, number> = {}
  for (const [model, n] of Object.entries(read.counts)) {
    const ran = parseReviewerModel(model)
    const identity = modelIdentity(model)
    if (!ran || ran.provider !== provider || !identity) return { why: `its session ran “${model.slice(0, 60)}”, which isn’t an exact model id` }
    const started = labels.some((l) => {
      const s = startedFamily(l)
      return !!s && s.family === ran.family && (s.identity === null || s.identity === identity)
    })
    if (!started) return { why: `Evani.App started it as ${labels.map((l) => l.slice(0, 40)).join(' and ')}, but its session ran ${model.slice(0, 60)}` }
    out[identity] = (out[identity] ?? 0) + n
  }
  if (!Object.keys(out).length) return { why: 'its session has no answer from a model' }
  return { counts: out, provider }
}

// How commons.ts wires those records, kept here so a test runs this very code (the second safety review's missing test of
// the real wiring). Where Evani.App keeps them: the tab's helper records (customTabs.ts), the project (store.ts findProject,
// which throws for none), the project's runs (activity.ts) and the run's session file wherever its account is now
// (transcript.ts workerSessionRecord: its own account's folder first, then any account Evani.App moved it to, taking its
// session with it: workerTranscriptCore.ts).
export interface RunRecordSources<P extends { chatProvider?: unknown }> {
  helperOf(who: string): { tabId: string; projectId: string; runId: string; agentId?: string } | null
  project(projectId: string): P
  runs(projectId: string): readonly { id: string; model?: string; worker?: string; modelProvider?: unknown }[]
  sessionRecord(project: P, runId: string): Promise<{ file: string; provider: 'claude' | 'codex'; startedAs?: string } | null>
}
export function runRecordsOf<P extends { chatProvider?: unknown }>(src: RunRecordSources<P>): RunRecordDeps {
  return {
    helperOf: (who) => src.helperOf(who) ?? null,
    runOf: (projectId, runId) => {
      try {
        return src.runs(projectId).find((r) => r.id === runId)
      } catch {
        return undefined
      }
    },
    // Only a helper on Anthropic's or OpenAI's own service (as Evani.App launched it): never one on a model provider of the owner's.
    endpoint: (projectId, run) => {
      let project: P
      try {
        project = src.project(projectId)
      } catch {
        return 'the project can’t be found'
      }
      return endpointRefusal({ run: run as { modelProvider?: unknown } | undefined, projectChatProvider: project.chatProvider })
    },
    sessionOf: async (projectId, runId) => {
      try {
        return await src.sessionRecord(src.project(projectId), runId)
      } catch {
        return null
      }
    }
  }
}
// commons.ts reviewerOfRecord: a review the new flow recorded without its reviewer's model, read again from Evani.App's own
// record of the session that handed it in, for the Evani.commons tab's helpers of a project Evani.App knows.
export async function reviewerOfRecordFrom<P extends { chatProvider?: unknown }>(src: RunRecordSources<P>, projectId: string, tabId: string, seat: string, proof: ReviewerProof): Promise<SessionSeen> {
  try {
    src.project(projectId)
  } catch {
    return { why: 'the project can’t be found' }
  }
  return reviewerOfRecordCore(runRecordsOf(src), projectId, tabId, seat, proof)
}
// A model Evani.App read from a session, as the new flow's ledger records it ("family@major.minor"), or why there is none
// (commonsFlow.ts attest and reviewedBy).
export function flowModelOf(seen: { model: string; provider: string } | { why: string }): { model: string; provider: string } | { why: string } {
  if ('why' in seen) return seen
  const v = modelFamilyVersion(seen.model)
  return v ? { model: `${v.family}@${v.version[0]}.${v.version[1] ?? 0}`, provider: seen.provider } : { why: 'its model name could not be read' }
}

// ---- The model that BUILT a round, across a hand-over (2 Dec 2026, Evani.Dev columns 174, 177, 180) ----
// A Fable author stopped on the weekly limit and Evani.App carried its work on (the same helper picked back up, or a fresh
// worker carrying its thread on); the round was handed in, its review passed, and the round could not be shared because its
// build was recorded with no model: the reading of the one session that made the hand-in call did not settle it. The
// author's model is now read from Evani.App's own records of the seat's whole line: the tab's helper and every run that
// carries it on (`continues`), started no later than the build was handed in. For each run: Evani.App's own start record
// (on Anthropic's or OpenAI's own service, started as a model family it knows), and its session read with the usual checks
// (every answer one exact model, the family it was started as). A run whose session can't be found, or that never got an
// answer from a model (a start the usage limit refused at once), adds only its start record. 3 Dec 2026 (the same columns,
// still refused at the owner's Submit after the update): Evani.App had picked the author's very session back up on Opus
// 5.5 after Fable's weekly limit, so one session held both models' answers, and "every answer one exact model" refused it.
// Now each run's answers are counted per exact model up to the hand-in (runSessionModels), every one of them a model
// Evani.App's own start record of that run names (the type it was asked for, the model it was launched or routed on), and
// the maker is the model that gave most of the line's answers; two models as often, a model no start record names, a run
// Evani.App did not start or can't vouch for, a run whose session can't be read that wasn't started on the maker's model,
// or nothing read at all, is a refusal (fail closed). When no session of the line can be read, only start records that
// each name that one exact model count. Never the helper's own word, and never a looser list: whether that model is
// trusted is still the trusted list's to say (TRUSTED_MODELS, REPO-09); a first version's maker may be any capable model
// the record names (commonsQuality.ts makerProblem).
export interface LineRun {
  id: string
  startedAt?: number
}
export interface AuthorRecordDeps extends RunRecordDeps {
  // The runs of a helper's carry-on line (`continues` both ways), the helper's own included.
  lineOf(projectId: string, runId: string): LineRun[]
}
// A run's carry-on line in a project's runs: the runs it carries on and the runs that carry it on (`continues`, both ways),
// itself included, with when each started. Never the helper that launched it or the helpers it launched.
export function carryLine(runs: readonly { id: string; continues?: string; startedAt?: number }[], id: string, cap = 200): LineRun[] {
  const ids = new Set<string>([id])
  for (let grew = true; grew && ids.size < cap; ) {
    grew = false
    for (const r of runs) {
      const link = r.continues
      if (!link || link === r.id) continue
      if (ids.has(r.id) && !ids.has(link)) (ids.add(link), (grew = true))
      if (ids.has(link) && !ids.has(r.id)) (ids.add(r.id), (grew = true))
    }
  }
  const at = new Map(runs.map((r) => [r.id, r.startedAt]))
  return [...ids].map((x) => ({ id: x, ...(typeof at.get(x) === 'number' ? { startedAt: at.get(x) as number } : {}) }))
}
const OPENAI_FAMILIES = new Set(['sol', 'astra', 'terra', 'luna'])
const familyOfIdentity = (identity: string): string => identity.slice(0, identity.indexOf('@'))
// The one exact model a label names ("family@major.minor"), or null when it names no version (a worker type: "fable-high").
function exactOf(label: string): string | null {
  const v = modelFamilyVersion(label)
  const [major, minor] = v ? v.version : []
  if (!v || !Number.isInteger(major) || (minor !== undefined && !Number.isInteger(minor))) return null
  return `${v.family}@${major}.${minor ?? 0}`
}
export async function authorOfRecordCore(deps: AuthorRecordDeps, projectId: string, tabId: string, seat: string, o: { who?: string; before?: number } = {}): Promise<{ model: string; provider: string } | { why: string }> {
  const h = deps.helperOf(seat)
  if (!h || h.tabId !== tabId || h.projectId !== projectId || (h.agentId !== undefined && h.agentId !== seat)) return { why: 'it isn’t a helper Evani.App started for Evani.commons in this project' }
  const line = new Map<string, LineRun>()
  for (const id of new Set([seat, h.runId])) for (const r of deps.lineOf(projectId, id)) line.set(r.id, r)
  if (o.who !== undefined && o.who !== '' && !line.has(o.who)) {
    const wh = deps.helperOf(o.who)
    if (!wh || wh.tabId !== tabId || wh.projectId !== projectId || (wh.agentId ?? '') !== seat) return { why: 'the run that handed it in is not of that helper’s line' }
    for (const r of deps.lineOf(projectId, o.who)) line.set(r.id, r)
  }
  const runs = [...line.values()].filter((r) => o.before === undefined || r.startedAt === undefined || r.startedAt <= o.before)
  if (!runs.length) return { why: 'Evani.App has no record of a run of that helper’s line' }
  // Answers per model across the line's sessions (each model one Evani.App started that run as: runSessionModels).
  const answers = new Map<string, { n: number; provider: string }>()
  // Each run's start labels: its first (the model it was launched on) for a line with no session to read, and all of
  // them for a run whose session can't be read, which must have been started on the maker's model.
  const started: { family: string; identity: string | null }[] = []
  const unread: { id: string; labels: { family: string; identity: string | null }[] }[] = []
  for (const r of runs) {
    const run = deps.runOf(projectId, r.id)
    if (run === undefined) return { why: `Evani.App has no record of ${r.id.slice(0, 40)}, a run of that helper’s line` }
    const endpoint = deps.endpoint(projectId, run)
    if (endpoint !== null) return { why: endpoint }
    const labels = startLabels(run)
    if (!labels.length) return { why: `Evani.App doesn’t know which model it launched ${r.id.slice(0, 40)} on` }
    started.push({ family: (startedFamily(labels[0]) as { family: string }).family, identity: exactOf(labels[0]) })
    const seen = await runSessionModels(deps, projectId, r.id, { ...(o.before !== undefined ? { until: o.before } : {}) })
    if ('counts' in seen) {
      for (const [m, n] of Object.entries(seen.counts)) {
        const had = answers.get(m)
        if (had !== undefined && had.provider !== seen.provider) return { why: `the runs of that helper’s line name ${m} on two services` }
        answers.set(m, { n: (had?.n ?? 0) + n, provider: seen.provider })
      }
      continue
    }
    // Nothing of its own to read (its file is gone, or it never got an answer): its start record still counts below.
    if (seen.retry === true || /no answer from a model|names no model/.test(seen.why)) {
      unread.push({ id: r.id, labels: labels.map((l) => ({ family: (startedFamily(l) as { family: string }).family, identity: exactOf(l) })) })
      continue
    }
    return { why: seen.why }
  }
  if (answers.size) {
    // The maker is the model that gave most of the line's answers up to the hand-in (174: Fable 5.2, 142 of 160). Two
    // models with as many answers each name no maker: refused.
    const ranked = [...answers.entries()].sort((a, b) => b[1].n - a[1].n)
    const [identity, top] = ranked[0]
    if (ranked.length > 1 && ranked[1][1].n === top.n) return { why: `the runs of that helper’s line ran different models as often (${ranked.map(([m, v]) => `${m} ${v.n}`).join(', ')}), so no one model made most of it` }
    for (const u of unread) {
      if (!u.labels.some((s) => s.family === familyOfIdentity(identity) && (s.identity === null || s.identity === identity))) return { why: `${u.id.slice(0, 40)}, a run of that helper’s line whose session can’t be read, was started as ${[...new Set(u.labels.map((s) => s.identity ?? s.family))].join(' and ')}, not ${identity}` }
    }
    return { model: identity, provider: top.provider }
  }
  const named = new Set(started.map((s) => s.identity))
  if (named.size !== 1 || named.has(null)) return { why: 'no session of that helper’s line could be read, and Evani.App’s start records don’t name one exact model' }
  const identity = [...named][0] as string
  for (const s of started) {
    if (s.family !== familyOfIdentity(identity) || (s.identity !== null && s.identity !== identity)) return { why: `Evani.App started a run of that helper’s line as ${s.identity ?? s.family}, but it built with ${identity}` }
  }
  return { model: identity, provider: OPENAI_FAMILIES.has(familyOfIdentity(identity)) ? 'openai' : 'anthropic' }
}

// A review recorded with no model for its reviewer, read again (the 27 Nov 2026 safety review, F1): only from the session
// that handed it in.
//   - `run`: the run Evani.App's own record says handed it in (saved with the review at hand-in time). Only that run's
//     session is read, with its provider and start checks, and only a call it wrote by the time the review was written
//     down counts. The run must be that seat's helper (its own id or a run carrying it on).
//   - No `run` (a review saved before runs were): only a call written within the hand-in window before the review was
//     written down, in a session of that seat whose run record Evani.App wrote and whose every answer is that one exact
//     model; and only when exactly one of the seat's sessions holds it. A session that can't be found or read, or a second
//     session holding it (one carried on from another), is ambiguous: refused.
export interface ReviewerProof extends ReviewProofWanted {
  run?: string
}
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/
export async function reviewerOfRecordCore(deps: RunRecordDeps, projectId: string, tabId: string, seat: string, proof: ReviewerProof, limits?: SessionReadOptions['limits']): Promise<SessionSeen> {
  const h = deps.helperOf(seat)
  if (!h || h.tabId !== tabId || h.projectId !== projectId || h.agentId !== seat) return { why: 'it isn’t a helper Evani.App started for Evani.commons in this project' }
  if (proof.before === undefined || !Number.isFinite(proof.before)) return { why: 'when the review was written down is not known' }
  const lim = limits ? { limits } : {}
  if (proof.run !== undefined) {
    if (typeof proof.run !== 'string' || !RUN_ID_RE.test(proof.run)) return { why: 'the run that handed it in is not a run id' }
    const r = deps.helperOf(proof.run)
    if (!r || r.agentId !== seat || r.tabId !== tabId || r.projectId !== projectId) return { why: 'the run that handed it in is not that helper’s' }
    if (deps.runOf(projectId, proof.run) === undefined) return { why: 'Evani.App has no record of the run that handed it in' }
    const { windowMs: _w, run: _r, ...want } = proof
    return runSessionModel(deps, projectId, proof.run, { review: want, ...lim })
  }
  if (proof.windowMs === undefined || !Number.isFinite(proof.windowMs) || proof.windowMs <= 0) return { why: 'a review saved without the run that handed it in is read again only within its hand-in time' }
  const { run: _r, ...want } = proof
  const held: { run: string; seen: SessionSeen }[] = []
  let why = 'none of that helper’s sessions holds that review, handed in by the time it was written down'
  for (const run of [...new Set([h.runId, seat])]) {
    if (!RUN_ID_RE.test(run)) return { why: 'a run of that helper is not a run id' }
    const seen = await runSessionModel(deps, projectId, run, { review: want, probe: true, ...lim })
    if ('model' in seen) {
      if (deps.runOf(projectId, run) === undefined) return { why: 'Evani.App has no record of the run whose session holds it' }
      held.push({ run, seen })
    } else if (seen.retry || seen.unread) return { why: `one of that helper’s sessions can’t be read, so which one handed it in can’t be told (${seen.why})` }
    else if (seen.holds) held.push({ run, seen })
    else why = seen.why
  }
  if (held.length > 1) return { why: 'more than one of that helper’s sessions holds that hand-in, so which one handed it in can’t be told' }
  return held.length === 1 ? held[0].seen : { why }
}

// The new flow's review hand-in (commons/index.ts roundReviewed): custom_tab_call round_reviewed { step_id, cats, … }.
const FLOW_REVIEW_ACTION = 'round_reviewed'
// One reading of a session, fed one line at a time: the same reading for a whole session held in memory (the string forms
// below) and for a session file read in pieces (sessionFileModelSeen), so a long session is read by the very same rules.
// `calls`: every round_reviewed call the helper itself made (never a side chain's, a tool's result or a message's words):
// its arguments, and when the session wrote it (null: no time of its own).
interface FlowCall {
  args: Record<string, unknown>
  at: number | null
}
interface SessionScan {
  feed(line: string): void
  result(): (ReviewerSessionFacts & { reviewed: boolean }) | { why: string }
  calls(): readonly FlowCall[]
  // Lines that are not a record (not JSON): skipped, and counted.
  unparsed(): number
}
const timeOf = (v: unknown): number | null => {
  const t = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : null
}
const argsOf = (input: unknown): Record<string, unknown> | null => {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
  return i && i.arguments && typeof i.arguments === 'object' && !Array.isArray(i.arguments) ? (i.arguments as Record<string, unknown>) : null
}

// A Codex rollout (one JSON object per line, Codex's own record of the run, in the sign-in's own Codex folder): the
// model of every turn (turn_context: the model Codex ran that turn with), the last response item's id, and the
// helper's own review calls for a round (a custom_tab_call function call, its arguments a JSON string; or the MCP call
// event). Every turn must name the same exact model.
function codexScan(round: number): SessionScan {
  const models = new Set<string>()
  let requestId = ''
  let reviewed = false
  const scores: number[] = []
  const flowReviews: FlowCall[] = []
  const flowSeen = new Set<string>()
  let bad = 0
  const saw = (input: unknown, at: number | null) => {
    const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
    const a = argsOf(i)
    if (i && i.action === FLOW_REVIEW_ACTION && a) {
      // The same call can be in a rollout twice (its function call and its MCP event): counted once, at its first time.
      const k = JSON.stringify(a)
      if (!flowSeen.has(k)) {
        flowSeen.add(k)
        flowReviews.push({ args: a, at })
      }
    }
    const r = reviewCall(input, round)
    if (!r) return
    reviewed = true
    if (r.score !== null && !scores.includes(r.score)) scores.push(r.score)
  }
  return {
    feed(line) {
      if (!line.trim()) return
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        bad += 1
        return
      }
      const p = e?.payload
      if (!p || typeof p !== 'object') return
      if (e.type === 'turn_context') {
        if (typeof p.model === 'string' && p.model) models.add(p.model)
        return
      }
      if (e.type === 'response_item') {
        if (typeof p.id === 'string' && PRINTABLE_ID_RE.test(p.id) && (p.type === 'message' ? p.role === 'assistant' : true)) requestId = p.id
        if (p.type !== 'function_call' || typeof p.name !== 'string' || !TAB_CALL_RE.test(p.name)) return
        let input: unknown = p.arguments
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input)
          } catch {
            return
          }
        }
        saw(input, timeOf(e.timestamp))
        return
      }
      // Codex also records an MCP call as an event (the server, the tool and its arguments).
      if (e.type === 'event_msg' && (p.type === 'mcp_tool_call_end' || p.type === 'mcp_tool_call_begin')) {
        const inv = p.invocation
        if (inv && typeof inv === 'object' && inv.tool === 'custom_tab_call') saw(inv.arguments, timeOf(e.timestamp))
      }
    },
    result() {
      if (!models.size) return { why: 'the reviewer’s Codex session names no model' }
      if (models.size > 1) return { why: `the reviewer’s session reported more than one model (${[...models].slice(0, 3).join(', ')})` }
      return { provider: 'openai', model: [...models][0], requestId, scores, reviewed }
    },
    calls: () => flowReviews,
    unparsed: () => bad
  }
}
function readCodexSession(jsonl: string, round: number): ReturnType<SessionScan['result']> {
  const s = codexScan(round)
  for (const line of jsonl.split('\n')) s.feed(line)
  return s.result()
}

// A Claude Code session record (one JSON object per line): the model every response reported, the last response's request
// id, and the helper's own review calls for a round (custom_tab_call submit_review / submit_rescore with that round).
// A "<synthetic>" entry is Claude Code's own (no model answered it) and is left out.
function claudeScan(round: number): SessionScan {
  const models = new Set<string>()
  let requestId = ''
  let reviewed = false
  const scores: number[] = []
  const flowReviews: FlowCall[] = []
  let bad = 0
  return {
    feed(line) {
      if (!line.trim()) return
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        bad += 1
        return
      }
      if (e?.type !== 'assistant' || !e.message || typeof e.message !== 'object') return
      const model = e.message.model
      if (typeof model !== 'string' || model === '<synthetic>') return
      models.add(model)
      if (typeof e.requestId === 'string' && /^[\x20-\x7e]{1,200}$/.test(e.requestId)) requestId = e.requestId
      for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string' || !/(^|__)custom_tab_call$/.test(c.name)) continue
        const input = c.input && typeof c.input === 'object' ? c.input : {}
        if (input.action === FLOW_REVIEW_ACTION && e.isSidechain !== true) {
          const a = argsOf(input)
          if (a) flowReviews.push({ args: a, at: timeOf(e.timestamp) })
        }
        if (!REVIEW_ACTIONS.has(input.action)) continue
        const args = input.arguments && typeof input.arguments === 'object' ? input.arguments : {}
        if (Number(args.round) !== round) continue
        reviewed = true
        if (typeof args.score === 'number' && Number.isFinite(args.score)) scores.push(halfStars(args.score))
      }
    },
    result() {
      if (!models.size) return { why: 'the reviewer’s session has no answer from a model' }
      if (models.size > 1) return { why: `the reviewer’s session reported more than one model (${[...models].slice(0, 3).join(', ')})` }
      return { provider: 'anthropic', model: [...models][0], requestId, scores, reviewed }
    },
    calls: () => flowReviews,
    unparsed: () => bad
  }
}
function readClaudeSession(jsonl: string, round: number): ReturnType<SessionScan['result']> {
  const s = claudeScan(round)
  for (const line of jsonl.split('\n')) s.feed(line)
  return s.result()
}

// ---- The round's author (author_thread) ----
// What Evani.App read from the author helper's own session: the exact model id it ran, and that it posted this round.
export interface AuthorSessionFacts {
  provider: ReviewProvider
  model: string // the exact id every response reported
  identity: string // modelIdentity(model): family@major.minor, what is signed
}
const AUTHOR_ACTIONS = new Set(['submit_round'])
const ROUND_IN_ANSWER_RE = /"round"\s*:\s*(\d{1,7})\b/
const OK_IN_ANSWER_RE = /"ok"\s*:\s*true\b/
const MAX_ANSWER_CHARS = 200_000

// The text of a tool answer: a string, Claude's [{ type: 'text', text }] parts, or Codex's output.
function answerText(content: unknown): string {
  if (typeof content === 'string') return content.slice(0, MAX_ANSWER_CHARS)
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('\n').slice(0, MAX_ANSWER_CHARS)
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>
    if (typeof c.output === 'string') return c.output.slice(0, MAX_ANSWER_CHARS)
    if ('content' in c) return answerText(c.content)
  }
  return ''
}

// The round a submit_round call posted: the tab's own answer names it ({ ok: true, round: N }); a failed answer posted
// nothing. The call's own `round` counts only when the answer agrees with it (or names none).
function postedRound(argRound: unknown, answer: string, failed: boolean): number | null {
  if (failed || !OK_IN_ANSWER_RE.test(answer)) return null
  const said = ROUND_IN_ANSWER_RE.exec(answer)
  const fromAnswer = said ? Number(said[1]) : null
  const fromCall = typeof argRound === 'number' && Number.isInteger(argRound) ? argRound : null
  if (fromAnswer !== null && fromCall !== null && fromAnswer !== fromCall) return null
  return fromAnswer ?? fromCall
}

// The author helper's session record, read by its own format: Claude Code's (the default) or Codex's rollout.
export function readAuthorSession(jsonl: string, round: number, provider: ReviewProvider = 'anthropic'): AuthorSessionFacts | { why: string } {
  if (jsonl.length > MAX_TRANSCRIPT_BYTES) return { why: 'the author’s session is too big to read' }
  const r = provider === 'openai' ? readCodexAuthor(jsonl, round) : readClaudeAuthor(jsonl, round)
  if ('why' in r) return r
  const m = parseReviewerModel(r.model)
  const identity = modelIdentity(r.model)
  if (!m || m.provider !== provider || !identity) return { why: `the author’s session ran “${r.model.slice(0, 60)}”, which isn’t an exact model id` }
  return { provider, model: r.model, identity }
}

// Claude Code: every main-chain response's model (a side chain is a sub-agent, not the author; "<synthetic>" is Claude
// Code's own), and the author's own custom_tab_call submit_round whose answer posted this round.
function readClaudeAuthor(jsonl: string, round: number): { model: string } | { why: string } {
  const models = new Set<string>()
  const calls = new Map<string, unknown>() // tool_use id -> the call's own round argument
  let posted = false
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object' || e.isSidechain === true || !e.message || typeof e.message !== 'object') continue
    const content = Array.isArray(e.message.content) ? e.message.content : []
    if (e.type === 'assistant') {
      const model = e.message.model
      if (typeof model !== 'string' || model === '<synthetic>') continue
      models.add(model)
      for (const c of content) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string' || !TAB_CALL_RE.test(c.name) || typeof c.id !== 'string') continue
        const input = c.input && typeof c.input === 'object' ? c.input : {}
        if (!AUTHOR_ACTIONS.has(input.action)) continue
        const args = input.arguments && typeof input.arguments === 'object' ? input.arguments : {}
        calls.set(c.id, args.round)
      }
    } else if (e.type === 'user' && calls.size) {
      for (const c of content) {
        if (c?.type !== 'tool_result' || typeof c.tool_use_id !== 'string' || !calls.has(c.tool_use_id)) continue
        if (postedRound(calls.get(c.tool_use_id), answerText(c.content), c.is_error === true) === round) posted = true
      }
    }
  }
  if (!models.size) return { why: 'the author’s session has no answer from a model' }
  if (models.size > 1) return { why: `the author’s session reported more than one model (${[...models].slice(0, 3).join(', ')})` }
  if (!posted) return { why: `the author’s session has no submit_round that posted round ${round}` }
  return { model: [...models][0] }
}

// A Codex rollout: every turn's model (turn_context), and the author's own submit_round: a custom_tab_call function call
// with its answer (function_call_output, by call_id), or the MCP call's end event (its invocation and result).
function readCodexAuthor(jsonl: string, round: number): { model: string } | { why: string } {
  const models = new Set<string>()
  const calls = new Map<string, unknown>()
  let posted = false
  const inputOf = (raw: unknown): Record<string, any> | null => {
    let input: unknown = raw
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input)
      } catch {
        return null
      }
    }
    return input && typeof input === 'object' ? (input as Record<string, any>) : null
  }
  const roundArg = (input: Record<string, any>) => (input.arguments && typeof input.arguments === 'object' ? input.arguments.round : undefined)
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const p = e?.payload
    if (!p || typeof p !== 'object') continue
    if (e.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) models.add(p.model)
      continue
    }
    if (e.type === 'response_item') {
      if (p.type === 'function_call' && typeof p.name === 'string' && TAB_CALL_RE.test(p.name) && typeof p.call_id === 'string') {
        const input = inputOf(p.arguments)
        if (input && AUTHOR_ACTIONS.has(input.action)) calls.set(p.call_id, roundArg(input))
      } else if (p.type === 'function_call_output' && typeof p.call_id === 'string' && calls.has(p.call_id)) {
        const out = p.output
        const failed = !!(out && typeof out === 'object' && ((out as any).success === false || (out as any).is_error === true || (out as any).isError === true))
        if (postedRound(calls.get(p.call_id), answerText(out), failed) === round) posted = true
      }
      continue
    }
    if (e.type === 'event_msg' && p.type === 'mcp_tool_call_end') {
      const inv = p.invocation
      if (!inv || typeof inv !== 'object' || inv.tool !== 'custom_tab_call') continue
      const input = inputOf(inv.arguments)
      if (!input || !AUTHOR_ACTIONS.has(input.action)) continue
      const res = p.result
      const failed = !!(res && typeof res === 'object' && ('Err' in res || (res as any).Ok?.isError === true || (res as any).isError === true))
      const body = res && typeof res === 'object' && 'Ok' in res ? (res as any).Ok : res
      if (postedRound(roundArg(input), answerText(body), failed) === round) posted = true
    }
  }
  if (!models.size) return { why: 'the author’s Codex session names no model' }
  if (models.size > 1) return { why: `the author’s session reported more than one model (${[...models].slice(0, 3).join(', ')})` }
  if (!posted) return { why: `the author’s session has no submit_round that posted round ${round}` }
  return { model: [...models][0] }
}

// The model family (and, when written, its version) in the label Evani.App started a helper with ("Codex Sol",
// "Codex Astra 6", "Opus 5.5 high"); null when the label names no known family.
const LABEL_FAMILIES = /\b(opus|fable|sonnet|haiku|sol|astra|terra|luna)\b/i
export function startedFamily(label: unknown): { family: string; identity: string | null } | null {
  if (typeof label !== 'string' || label.length > 120) return null
  const f = LABEL_FAMILIES.exec(label)
  if (!f) return null
  return { family: f[1].toLowerCase(), identity: modelIdentity(label) } // modelIdentity: null when no version is written
}

// Trusted models v2 (Evani.Dev's server-side-v2.md; Bible REPO-09): the reviewer's model as Evani.App itself saw it, for a
// certified send. `rec`: the reviewer helper's own session record, only when it is a helper Evani.App started for this
// tab in this project (commons.ts; null otherwise); it must hold that helper's own review of the round, every response
// must report one exact model id, and a helper started as a named family (a Codex helper: "Codex Sol") must have run it.
export function reviewerModelSeen(rec: { transcript: string; provider?: ReviewProvider; startedAs?: string } | null, round: number | null): { model: string } | { why: string } {
  if (!rec) return { why: 'it isn’t a helper Evani.App started for this tab in this project, or its session can’t be read' }
  if (round === null || !Number.isInteger(round)) return { why: 'the round it reviewed isn’t known' }
  const f = readReviewerSession(rec.transcript, round, rec.provider ?? 'anthropic')
  if ('why' in f) return f
  const started = rec.startedAs ? startedFamily(rec.startedAs) : null
  const ran = parseReviewerModel(f.model)
  if (started && ran && ran.family !== started.family) return { why: `Evani.App started it as ${rec.startedAs}, but its session ran ${f.model.slice(0, 60)}` }
  return { model: f.model }
}

// The model of the helper that MADE a round, from Evani.App's own record of its session (readAuthorSession: the session's own
// responses, and its submit_round call that posted this round), never the tab's or the package's word. A first version's
// maker must be trusted (commonsCore.ts confirmReviewer, REPO-09; the owner's cards of 2026-11-22).
export function authorModelSeen(rec: { transcript: string; provider?: ReviewProvider; startedAs?: string } | null, round: number | null): { model: string } | { why: string } {
  if (!rec) return { why: 'it isn’t a helper Evani.App started for this tab in this project, or its session can’t be read' }
  if (round === null || !Number.isInteger(round)) return { why: 'the round it made isn’t known' }
  const f = readAuthorSession(rec.transcript, round, rec.provider ?? 'anthropic')
  if ('why' in f) return f
  const started = rec.startedAs ? startedFamily(rec.startedAs) : null
  const ran = parseReviewerModel(f.model)
  if (started && ran && (ran.family !== started.family || (started.identity && started.identity !== f.identity))) return { why: `Evani.App started it as ${rec.startedAs}, but its session ran ${f.model.slice(0, 60)}` }
  return { model: f.model }
}

interface StoredKey {
  v: 1
  keyId: string
  publicKey: string // raw 32 bytes, base64
  privateKeyPkcs8: string // DER, base64
}

export interface PrepareInput {
  projectId: string
  tabId: string
  agent: unknown // the tab's review_agent
  authorAgent?: unknown // the tab's author_thread: the round's author helper (absent from older tabs: nothing is signed for the author, as before)
  round: number
  score: number
  files: ZipFile[]
  manifest: CommonsManifest
  contentHash: string
  // Registers the key with the server for the signed-in account (the library client); throws when it can't.
  register(keyId: string, publicKeyBase64: string): Promise<void>
}

// What prepare gives the send: sign(challenge) makes the envelope for that submission's challenge. `none`: nothing is
// signed, and why (said in the log only; the round is sent as today).
// `author`: the author's model as signed (family@major.minor); `authorWhy`: why none was signed although the tab named the
// author's thread (for the round's record). Neither: the tab named no author thread (an older tab), as before.
export type Prepared = { sign(challenge: string): ReviewEnvelope; keyId: string; model: string; author?: string; authorWhy?: string } | { none: string }

export function createReviewSigner(d: ReviewSignerDeps) {
  let cached: { keyId: string; raw: Buffer; priv: KeyObject } | null = null
  let registeredFor = '' // the key id the server already took this run

  // The install's key: read from the OS store, or made now and saved there. null: this PC can't keep it encrypted, so
  // no key is made and nothing is signed.
  function key(): { keyId: string; raw: Buffer; priv: KeyObject } | null {
    if (cached) return cached
    if (!d.keys.canEncrypt()) return null
    try {
      const text = d.keys.read()
      if (text) {
        const k = JSON.parse(text) as StoredKey
        const priv = createPrivateKey({ key: Buffer.from(k.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8' })
        const raw = rawEd25519Public(createPublicKey(priv))
        if (reviewKeyId(raw) === k.keyId) return (cached = { keyId: k.keyId, raw, priv })
        d.log?.('[commons] the stored review key doesn’t match its id; a new one is made')
      }
    } catch {
      d.log?.('[commons] the stored review key couldn’t be read; a new one is made')
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const raw = rawEd25519Public(publicKey)
    const stored: StoredKey = { v: 1, keyId: reviewKeyId(raw), publicKey: raw.toString('base64'), privateKeyPkcs8: (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64') }
    try {
      d.keys.write(JSON.stringify(stored))
    } catch {
      return null // never a key that only lives in memory: it couldn't be used again after a restart anyway
    }
    return (cached = { keyId: stored.keyId, raw, priv: privateKey })
  }

  // The round's author model from the author helper's own session (never the tab's or the package's words): the identity
  // to sign, or why none is signed. {} when the tab named no author thread (an older tab): nothing changes.
  async function authorOf(x: PrepareInput): Promise<{ identity?: string; why?: string }> {
    if (x.authorAgent === undefined || x.authorAgent === null || x.authorAgent === '') return {}
    if (typeof x.authorAgent !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(x.authorAgent)) return { why: 'the tab’s author thread isn’t a helper id' }
    let session: Awaited<ReturnType<ReviewSignerDeps['reviewerSession']>> = null
    try {
      session = await d.reviewerSession(x.projectId, x.tabId, x.authorAgent)
    } catch {
      session = null
    }
    if (!session) return { why: 'the author thread isn’t a helper Evani.App started for this tab, or its session can’t be read' }
    const seen = readAuthorSession(session.transcript, x.round, session.provider ?? 'anthropic')
    if ('why' in seen) return { why: seen.why }
    const started = startedFamily(session.startedAs)
    const m = parseReviewerModel(seen.model)
    if (started && m && (started.family !== m.family || (started.identity && started.identity !== seen.identity)))
      return { why: `the author was started as “${String(session.startedAs).slice(0, 40)}”, but its session ran ${seen.model}` }
    return { identity: seen.identity }
  }

  async function prepare(x: PrepareInput): Promise<Prepared> {
    const none = (why: string): Prepared => {
      d.log?.(`[commons] round ${x.round} sent without a signed review: ${why}`)
      return { none: why }
    }
    if (!d.enabled()) return { none: 'signed reviews are off' }
    if (typeof x.agent !== 'string' || !/^[A-Za-z0-9:_-]{1,120}$/.test(x.agent)) return none('the tab didn’t name the reviewer helper')
    const session = await d.reviewerSession(x.projectId, x.tabId, x.agent)
    if (!session) return none('that reviewer isn’t a helper Evani.App started for this tab, or its session can’t be read')
    const seen = readReviewerSession(session.transcript, x.round, session.provider ?? 'anthropic')
    if ('why' in seen) return none(seen.why)
    const m = parseReviewerModel(seen.model)
    if (!m || m.provider !== seen.provider) return none(`the reviewer’s model “${seen.model.slice(0, 60)}” isn’t an exact model id`)
    // What Evani.App started the helper as must agree with its session (a label that names a family, "Codex Sol", must
    // name this model's; one that names a version too must be this version).
    const started = startedFamily(session.startedAs)
    if (started && started.family !== m.family) return none(`the reviewer was started as “${String(session.startedAs).slice(0, 40)}”, but its session ran ${seen.model}`)
    if (started?.identity && started.identity !== modelIdentity(seen.model)) return none(`the reviewer was started as “${String(session.startedAs).slice(0, 40)}”, but its session ran ${seen.model}`)
    const payloadModel = { provider: m.provider, model: seen.model, model_family: m.family, model_version: m.versionText }
    if (!signedReviewerTrusted(payloadModel).ok) return none(`${seen.model} isn’t on the trusted list`)
    const score = halfStars(x.score)
    if (seen.scores.length && !seen.scores.includes(score)) return none(`the reviewer posted ${seen.scores.map((s) => s.toFixed(1)).join(' or ')}, not ${score.toFixed(1)}`)
    if (x.manifest.version.round != null && x.manifest.version.round !== x.round) return none('the package is another round')
    const pic = x.files.find((f) => f.path === `rounds/round${x.round}.jpg`)
    if (!pic) return none(`the package has no rounds/round${x.round}.jpg`)
    const k = key()
    if (!k) return none('this computer can’t keep the review key encrypted')
    if (registeredFor !== k.keyId) {
      try {
        await x.register(k.keyId, k.raw.toString('base64'))
        registeredFor = k.keyId
      } catch (e) {
        return none(`the server didn’t take the review key (${String((e as Error)?.message ?? e).slice(0, 120)})`)
      }
    }
    const author = await authorOf(x)
    if (author.why) d.log?.(`[commons] round ${x.round}: no author model signed: ${author.why}`)
    const facts = {
      ...payloadModel,
      ...(author.identity ? { author_model: author.identity } : {}),
      round: x.round,
      score,
      render_sha256: createHash('sha256').update(pic.body).digest('hex'),
      reference_sha256: x.manifest.reference.sha256,
      content_hash: x.contentHash,
      request_id: seen.requestId,
      transcript_sha256: createHash('sha256').update(session.transcript, 'utf8').digest('hex'),
      app_version: d.appVersion(),
      engine_commit: x.manifest.engine.commit
    }
    return {
      keyId: k.keyId,
      model: seen.model,
      ...(author.identity ? { author: author.identity } : {}),
      ...(author.why ? { authorWhy: author.why } : {}),
      sign(challenge: string): ReviewEnvelope {
        const p: ReviewPayload = { v: 1, key_id: k.keyId, ...facts, challenge, created_at: new Date(d.now()).toISOString() }
        return signReview(p, k.priv)
      }
    }
  }

  return { prepare, keyId: () => key()?.keyId ?? null }
}

export type ReviewSigner = ReturnType<typeof createReviewSigner>
