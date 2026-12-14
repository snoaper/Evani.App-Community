// Evani.commons: what a Workshop card shows of its column's past (tab 1.5.141; the owner, 2026-11-24, on the new
// flow's column cards: "you took away too much detail here and we miss images and review history etc..").
//
// The old board's card showed its reference picture, each round's picture, and every review (score, the five
// categories, the reviewer, what was wrong and the fix list). The new flow keeps all of that in its ledger (the
// rounds, their reviews and verdicts) and its artefact store (the pictures, by SHA-256). This file only READS them
// into a small shape for the page:
//
// - `historyOf`: a column's rounds, oldest first, each with its picture's hash, its build's author and stats, its
//   review (score, categories, wrong, fixes, reviewer, a code review's findings and checks), its verdict and its send,
//   and a round of the old flow (`legacy`) as the old board kept it.
// - `targetOf`: the column's target: the reference picture and prompt of its run's online check, else of its last
//   review, else of the live version.
// - `pictureOf`: one kept picture or prompt for the page, by its hash, read through the store (which checks it).
//
// Nothing here writes, starts or decides anything: the page draws what it is given. No Electron, no clock.

import type { BlockRecord, CodeReview, CodeRun, EventRecord, RoundRecord, ScoreRecord } from '../../shared/commonsRecords.ts'
import { readStepId } from '../../shared/commonsRecords.ts'
import type { ArtefactStore } from './artefacts.ts'

const SHA_RE = /^[0-9a-f]{64}$/
const MAX_LIST = 40 // wrong and fixes lines kept per review (the old card showed every one; a review has far fewer)
const MAX_LINE = 600
const MAX_ROUNDS = 60 // a column's newest rounds; the oldest beyond this are left out of the card (still in the ledger)

const line = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE) : '')
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.map(line).filter(Boolean).slice(0, MAX_LIST) : [])
const score = (s: ScoreRecord | null | undefined): ScoreRecord | null => {
  if (!s) return null
  const out: ScoreRecord = {}
  if (typeof s.total === 'number') out.total = s.total
  if (typeof s.stars === 'number') out.stars = s.stars
  if (s.cats && typeof s.cats === 'object') out.cats = { ...s.cats }
  return out.total === undefined && out.stars === undefined && out.cats === undefined ? null : out
}

export interface RoundReviewView extends ScoreRecord {
  wrong: string[]
  fixes: string[]
  // The reviewer as Evani.App's record of its session names it ("" when it could not be read), and whether it is attested.
  model: string
  provider: string
  attested: boolean
  at: string
  // A code item's review: findings by file and line, the catalogue's checks, its summary, and whether the score was capped.
  code?: CodeReview
}
export interface RoundView {
  round: string
  n: number
  picture: string | null
  views: number
  author: string
  triangles: number | null
  tier: string
  // A code item's automatic run, as the build recorded it.
  run?: CodeRun
  review: RoundReviewView | null
  verdict: { trusted: boolean; beats_base: boolean; why: string } | null
  folded: boolean
  send: { state: string; reason: string; at: string } | null
  // A round of the old flow, as the old board kept it.
  legacy?: { at: string; score: ScoreRecord | null; self: boolean; model: string; account: string; note: string; wrong: string[]; fixes: string[]; reviews: number; picture: string | null }
}
export interface ColumnTarget {
  reference: string | null
  prompt: string | null
  // Which lock: "check" (this run's online check), "review" (the last review's) or "live" (the version on Evani.app).
  from: 'check' | 'review' | 'live' | 'legacy' | null
}

function viewOf(r: RoundRecord): RoundView {
  const b = r.build, v = r.review, L = r.legacy
  const out: RoundView = {
    round: r.round,
    n: r.n,
    picture: b && !b.code && SHA_RE.test(b.picture_sha256) ? b.picture_sha256 : L && L.picture && SHA_RE.test(L.picture) ? L.picture : null,
    views: b && Array.isArray(b.views_sha256) ? b.views_sha256.length : 0,
    author: b ? line(b.author?.model) : L?.author ? line(L.author.model) : '',
    triangles: b && !b.code && typeof b.stats?.triangles === 'number' ? b.stats.triangles : null,
    tier: b ? line(b.stats?.tier) : '',
    review: v
      ? {
          ...score(v),
          wrong: lines(v.wrong),
          fixes: lines(v.fixes),
          model: line(v.reviewer?.model),
          provider: line(v.reviewer?.provider),
          attested: v.reviewer?.attested === true,
          at: line(v.at),
          ...(v.code ? { code: { findings: (v.code.findings ?? []).slice(0, MAX_LIST).map((f) => ({ severity: f.severity, file: line(f.file), line: f.line, problem: line(f.problem), fix: line(f.fix) })), checks: (v.code.checks ?? []).slice(0, MAX_LIST).map((c) => ({ id: line(c.id), pass: c.pass === true, note: line(c.note) })), summary: line(v.code.summary), capped: v.code.capped === true } } : {})
        }
      : null,
    verdict: r.verdict ? { trusted: r.verdict.trusted === true, beats_base: r.verdict.beats_base === true, why: line(r.verdict.why) } : null,
    folded: r.fold !== null || !!(L && L.fold),
    send: r.send ? { state: line(r.send.state), reason: line(r.send.reason), at: line(r.send.at) } : null
  }
  if (b && b.code) out.run = { ...b.code.run, why: line(b.code.run.why) }
  if (L) out.legacy = { at: line(L.at), score: score(L.score), self: L.self === true, model: line(L.reviewer?.model), account: line(L.reviewer?.account), note: line(L.note), wrong: lines(L.wrong), fixes: lines(L.fixes), reviews: Array.isArray(L.reviews) ? L.reviews.length : 0, picture: L.picture && SHA_RE.test(L.picture) ? L.picture : null }
  return out
}

// A column's rounds, oldest first (its newest MAX_ROUNDS).
export function historyOf(rounds: Record<string, RoundRecord>, column: string): RoundView[] {
  return Object.values(rounds)
    .filter((r) => r.column === column)
    .sort((a, b) => a.n - b.n)
    .slice(-MAX_ROUNDS)
    .map(viewOf)
}

// The newest online check of each column in these log lines: its reference and prompt hashes.
export function checksOf(events: readonly EventRecord[]): Map<string, { reference: string; prompt: string | null }> {
  const out = new Map<string, { reference: string; prompt: string | null }>()
  for (const e of events) {
    if (e.type !== 'step.proof' || !e.column || readStepId(e.step_id)?.step !== 'check_online') continue
    const ref = e.data?.reference_sha256, pr = e.data?.prompt_sha256
    if (typeof ref === 'string' && SHA_RE.test(ref)) out.set(e.column, { reference: ref, prompt: typeof pr === 'string' && SHA_RE.test(pr) ? pr : null })
  }
  return out
}

export function targetOf(history: readonly RoundView[], rounds: Record<string, RoundRecord>, block: BlockRecord | null, check: { reference: string; prompt: string | null } | undefined): ColumnTarget {
  if (check) return { reference: check.reference, prompt: check.prompt, from: 'check' }
  for (let i = history.length - 1; i >= 0; i--) {
    const r = rounds[history[i].round]
    const a = r && r.review && r.review.against
    if (a && SHA_RE.test(a.reference_sha256)) return { reference: a.reference_sha256, prompt: null, from: 'review' }
  }
  if (block && block.live && SHA_RE.test(block.live.reference_sha256)) return { reference: block.live.reference_sha256, prompt: SHA_RE.test(block.live.prompt?.sha256 ?? '') ? block.live.prompt.sha256 : null, from: 'live' }
  for (let i = history.length - 1; i >= 0; i--) {
    const ref = rounds[history[i].round]?.legacy?.reference
    if (typeof ref === 'string' && SHA_RE.test(ref)) return { reference: ref, prompt: null, from: 'legacy' }
  }
  return { reference: null, prompt: null, from: null }
}

// The page's picture read: a picture (png, jpg, webp, gif) as a data address, or a prompt (txt) as its words.
const PICTURE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const MAX_PICTURE = 24 * 1024 * 1024
const MAX_TEXT = 64 * 1024
export type PictureAnswer = { ok: true; sha256: string; kind: 'picture'; url: string } | { ok: true; sha256: string; kind: 'text'; text: string } | { ok: false; code: string; words: string }
export async function pictureOf(store: ArtefactStore, raw: unknown): Promise<PictureAnswer> {
  const sha = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { sha256?: unknown }).sha256 : undefined
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) return { ok: false, code: 'bad-arguments', words: 'file takes sha256: a kept picture’s or prompt’s SHA-256 (64 hex digits)' }
  const kept = store.has(sha)
  const ext = kept ? kept.ext : null
  if (ext !== null && !(ext in PICTURE) && ext !== 'txt') return { ok: false, code: 'not-a-picture', words: 'Only pictures and prompts are shown on the cards' }
  let bytes: Buffer
  try {
    bytes = await store.get(sha)
  } catch (error) {
    const code = (error as { code?: string })?.code ?? 'error'
    return { ok: false, code, words: code === 'artefact-missing' ? 'This picture is not kept on this PC' : line((error as Error)?.message) || 'It could not be read' }
  }
  const kind = store.has(sha)?.ext ?? ext ?? ''
  if (kind === 'txt') return bytes.length > MAX_TEXT ? { ok: false, code: 'too-big', words: 'The prompt is too long to show' } : { ok: true, sha256: sha, kind: 'text', text: bytes.toString('utf8') }
  if (!(kind in PICTURE)) return { ok: false, code: 'not-a-picture', words: 'Only pictures and prompts are shown on the cards' }
  if (bytes.length > MAX_PICTURE) return { ok: false, code: 'too-big', words: 'The picture is too big to show here' }
  return { ok: true, sha256: sha, kind: 'picture', url: `data:${PICTURE[kind]};base64,${bytes.toString('base64')}` }
}
