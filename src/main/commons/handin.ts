// Evani.commons: the hand-in (the clean rebuild's step A-7; the plan's DESIGN 5.2 and the step table's fold, pack and
// send).
//
//   fold(round)   the engine's `commons fold --round <bundle>`: the round is merged into the main branch
//   pack(round)   the engine's `commons pack --round <bundle>`: the round's package
//   send(round)   the one upload to Evani.app, where the version is held for the owner's approval
//
// Before the rebuild each of these was a helper with a brief (the fault F-43: a thread per pack, three packers at a
// time, each able to fail like any helper), a send could go twice for one round (F-04, F-10), and a pack looked for
// the fold (F-39). Here they are commands and one upload:
//
// - No helper is started and nothing asks the owner: the module has no way to do either. (Only publishing over
//   something live asks him, and that is the website's approvals page.)
// - Each first looks for its own proof and answers `already`: the round's record (fold, pack, send), then the
//   engine's own answer, and for a send the website's own record of this round's hand-in, asked by round id.
// - Only a round whose verdict is trusted and better is folded, packed or sent (the one bar).
// - The round's files are written out from the artefact store before a command reads them, so a cleaned-up scratch
//   folder costs nothing.
// - Every answer is an outcome the runner understands: done or already (with the round's record as it is from then
//   on), a wait with its own time (never a try), or a refusal with a code; `final` means the round itself must change.
// - The gate is checked again first: under Hold all or the column's stop nothing is folded, packed or sent.
// - `send` is the only caller of the upload.
// - One block is one item on Evani.app (blockId.ts; 25 Nov 2026, columns 76 and 112): a round kept under another id of
//   its block (the engine's short material key) is never sent, since its package names that id and would become a
//   second item. Its block's round under the canonical id is the one that goes.
//
// No Electron here. The engine's commands run through engine.ts; the website is site.ts.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { HOLD_UNTIL } from '../../shared/commonsMachine.ts'
import type { RoundRecord, WaitReason } from '../../shared/commonsRecords.ts'
import { handInOk, rebaseOk } from '../../../platform/protocol/commonsQuality.ts'
import { rebaseProblem } from '../../../platform/protocol/commonsRebase.ts'
import { writeStoredZip } from '../../../platform/protocol/strictZip.ts'
import { contentHashOf, readCommonsManifest, receiptPackageProblem } from '../../../platform/protocol/commons.ts'
import type { ZipFile } from '../../../platform/protocol/strictZip.ts'
import { ArtefactRefusal } from './artefacts.ts'
import type { ArtefactStore, BundlePlan } from './artefacts.ts'
import type { GitRun } from './adapters.ts'
import { HELD_ANSWER, HELD_REASON, savePoint, type CommandFor, type Engine, type EngineAnswer } from './engine.ts'
import { foldWorktrees } from './foldWorktree.ts'
import type { Gate } from './gate.ts'
import type { Ledger } from './ledger.ts'
import type { CarriedRecords, StepOutcome } from './runner.ts'
import { siteWait, siteWords } from './site.ts'
import { canonicalBlock, formsOf, readBlockForms, readEngineBlockId } from './blockId.ts'
import type { CommonsSite, SiteReply, SiteUpload } from './site.ts'
import type { SceneFly } from './fly.ts'
import type { FlyCheck, FlyRound } from '../../../platform/protocol/commonsFly.ts'

export interface HandinOptions {
  ledger: Pick<Ledger, 'round' | 'block'> & Partial<Pick<Ledger, 'rounds' | 'lineage'>>
  gate: Pick<Gate, 'closed'>
  artefacts: Pick<ArtefactStore, 'materialise'>
  engine: Engine
  site: CommonsSite
  // One git command in the project's main folder. Given: the fold's own worktree is healed before a fold, taken away
  // after it, and a fold refused only for a stale entry of it is run once more (foldWorktree.ts). Left out: none of that.
  git?: GitRun
  // The project's main folder: the engine checkout the commands run in.
  projectDir: string
  now: () => number
  // The files of the round its record does not name by hash (stats, prompt, set-up…) and what the pack reads beside it.
  plan(round: RoundRecord): BundlePlan | Promise<BundlePlan>
  // The area of Evani.app the block is sent to; "official" when left out. A first version goes to "community" (Bible
  // REPO-22; index.ts areaOf), and its package must say so and carry its original reference (packageAreaProblem).
  area?(round: RoundRecord): string | Promise<string>
  // Who made the round's locked reference picture (2026-11-24, column 81: the website refused the first send of the new
  // flow, "The reference needs the generator that made it", because the pack was never told). The pack writes it into
  // the package's manifest; none found is a refusal with its reason, never a made-up name. Left out: the bundle names
  // none, and the package's own check below stops the send.
  reference?(round: RoundRecord): Promise<ReferenceMade | { out: StepOutcome }>
  // Why the round's scores may not go on now (index.ts scoredUnderProblem: the column's online check found another locked
  // reference or other prompt words than the round was scored under), or null. Asked before a fold, a pack or a send does
  // anything new: what is recorded already stands (the round's own proof first).
  scoredUnder?(round: RoundRecord): Promise<{ out: StepOutcome } | null>
  // A re-base round's live package folder (the one Evani.App downloaded from Evani.app: sync.ts download(), packagesDir
  // "<block>-<version>"), or null when it is not on this PC. Left out: a re-base is never packed or sent.
  livePackage?(round: RoundRecord): string | null
  // The free-fly check of a scene's package (fly.ts; docs/commons-scene-fly.md, Bible REPO-09: the owner's confirmed brief
  // of 7 Dec 2026, "Every scene ... must load so that you can free roam"). A scene's package is packed and sent only when
  // its engine-built page opens in the free-fly camera, is its round's own scene from its render camera, and its trusted
  // reviewer found its first view the render picture's (docs/commons-fly-from-round.md); anything that is not a scene is
  // untouched. Left out: no check.
  fly?: Pick<SceneFly, 'check'>
}
// The locked reference as the package names it: the generator that made it (the website's own record of the locked
// reference, or the column's own reference for a first version), when it was made, and where that was read.
export interface ReferenceMade {
  generator: string
  made: string | null
  from: string
}
// A packed round's fold from its merge again (2 Dec 2026, Evani.Dev columns 172, 176, 184): the merge commit's build, folded
// in place of the round's own commit. The round's record keeps what was packed and sent; only the fold reads this.
export type FoldFrom = NonNullable<RoundRecord['build']>
export interface Handin {
  // `o.first`: the fold of a round merged again, taken ahead of the engine's waiting commands (engine.ts CommandFor).
  fold(round: string, from?: FoldFrom, o?: { first?: boolean }): Promise<StepOutcome>
  pack(round: string): Promise<StepOutcome>
  // `owner`: the owner's own Send in the visible tab. A re-base round is sent only so (never by the machine or the queue).
  send(round: string, o?: { owner?: true }): Promise<StepOutcome>
}

const COMMIT_RE = /^[0-9a-f]{40}$/
const CONTENT_RE = /^sha256:[0-9a-f]{64}$/
const SHA_RE = /^[0-9a-f]{64}$/
const SUBMISSION_RE = /^cs_[A-Za-z0-9_-]{8,40}$/
// The engine's waits as the machine's reasons: another fold holds the lock (queue); the rest are "not now".
const ENGINE_WAIT: Record<string, WaitReason> = { 'lock-held': 'queue', 'main-checkout-overlap': 'busy', 'main-moved': 'busy' }
// Refusals of the website at a send's start that the same round can never get past.
const SITE_FINAL = new Set(['bad-receipt', 'not-certified', 'not-better', 'wrong-area', 'other-spelling', 'already-checked', 'too-large', 'not-found'])
export const OUT_FOLDER = ['.evani', 'commons', 'out'] as const
const MAX_PACKAGE_BYTES = 200_000_000
const line = (v: unknown, fallback: string): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  return s || fallback
}
const refused = (code: string, words: string, final: boolean): StepOutcome => ({ refused: { code, words, final } })

// What the website would refuse about a package folder's manifest (protocol commons.ts readCommonsManifest, the very
// check its finish runs), or null when it passes.
export function packageProblem(dir: string): string | null {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8'))
  } catch {
    return 'its commons.json can’t be read'
  }
  const m = readCommonsManifest(raw)
  return typeof m === 'string' ? m : null
}

// Refusals of a hand-in that were the package's form, not a judgement of the round: the pack left something out that
// it is now told (the reference's generator, 2026-11-24). The same round is packed again and sent again on the owner's
// Submit. Only what the website said in these words; anything else it refused stays the round's answer.
export const REPACK_REASONS: readonly RegExp[] = [/^The reference needs the generator that made it\.?$/]
// Refusals that judged another item, not the round (2026-11-25, Evani.Dev column 111: vegetation-moss-patches@photoreal
// refused as "very close to Shrubs (vegetation-shrubs@photoreal)", two different catalogue blocks whose prompts share the
// catalogue's one form). The website no longer counts them against the round's one hand-in and takes the round
// again (platform/server/src/commons.ts nearDupRefusal), checking it again in full; so the owner's Submit packs the round
// again and sends it again, like a REPACK_REASONS refusal. Never by itself: only on a Submit.
export const SEND_AGAIN_REASONS: readonly RegExp[] = [/^The prompt is very close to .{1,200} \([a-z0-9@._-]{1,200}\): improve that item, or make this a style of it\.?$/]

// Is the website's refused hand-in `s` not this package's answer, so this package goes? A refusal for an older package's
// form (REPACK_REASONS, another content hash), or one that judged another item (SEND_AGAIN_REASONS, any package).
export function refusalNotTheRoundsAnswer(s: { state?: unknown; reason?: unknown; content_hash?: unknown }, contentHash: string | null | undefined): boolean {
  if (s.state !== 'refused') return false
  const reason = typeof s.reason === 'string' ? s.reason.trim() : ''
  if (SEND_AGAIN_REASONS.some((re) => re.test(reason))) return true
  return typeof s.content_hash === 'string' && s.content_hash !== contentHash && REPACK_REASONS.some((re) => re.test(reason))
}

// Why a package can't be sent to `area` as it is, or null (2026-11-24, column 86): it was made for another area, or it
// goes to Community, as a first version (a new Community item), without the original reference picture the website
// checks there. Not the round's fault: the owner's Submit packs it again.
export function packageAreaProblem(manifest: { area?: unknown; reference?: { original?: unknown } | null }, area: string): string | null {
  const said = typeof manifest.area === 'string' ? manifest.area : 'no'
  if (said !== area) return `it was packed for the ${said} area, and this round goes to the ${area} area${area === 'community' ? ' (a first version is a new Community item)' : ''}`
  if (area === 'community' && (manifest.reference?.original ?? null) === null) return 'it was packed without the original reference picture a new Community item needs'
  return null
}

// ---- The round's own package, kept as it was packed (2026-11-25) ----
// The round that was reviewed is the one that goes, in the package it was packed into. Evani.Dev's one name per block
// (m1-foundation 3a4730ca) changed what a material's package holds, so packing the same round again now gives another
// version id (column 76: ff5941277e89 packs again as e4bc3c19f744), and the engine's records keep the first. So a round
// whose package is on this PC is sent from that very folder as it is; it is packed again only when that folder itself
// would be refused (repackWhy: its form, its area, a first version's original reference), and a version id is never
// made up or assumed. The engine names a folder `<canonical block>-<hash12>` (older ones the round's own id), so the
// folder is found by its manifest, never by its name alone.
export interface KeptPackage {
  dir: string
  version: string
  content_hash: string
  bytes: number
  code_sha256: string
}
const HASH12_TAIL_RE = /-([0-9a-f]{12})$/
const columnNumber = (column: string): number | null => {
  const n = Number(column.slice(column.lastIndexOf(':') + 1))
  return Number.isInteger(n) && n > 0 ? n : null
}
function folderBytes(dir: string): number {
  let total = 0
  const walk = (at: string): void => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(at, e.name))
      else if (e.isFile()) total += fs.statSync(path.join(at, e.name)).size
    }
  }
  walk(dir)
  return total
}
// The package folder at `dir` when it is a package of exactly this round (its block under any of its ids, its column,
// its round, the build's commit and the code the build's dry run hashed), else null.
export function keptPackageAt(dir: string, round: RoundRecord, forms: readonly string[] = [round.block]): KeptPackage | null {
  if (round.build === null || !round.build.preflight.ok) return null
  let m: Record<string, any>
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8'))
  } catch {
    return null
  }
  if (typeof m !== 'object' || m === null) return null
  const hash = m.content_hash
  if (typeof hash !== 'string' || !CONTENT_RE.test(hash)) return null
  const version = hash.slice(7, 19)
  if (HASH12_TAIL_RE.exec(path.basename(dir))?.[1] !== version) return null
  const block = typeof m.asset?.key === 'string' && typeof m.asset?.style === 'string' ? `${m.asset.key}@${m.asset.style}` : null
  if (block === null || !forms.includes(block)) return null
  const v = m.version ?? {}
  if (v.column !== columnNumber(round.column) || v.round !== round.n || v.commit !== round.build.commit) return null
  const code = m.code?.sha256
  if (typeof code !== 'string' || code !== round.build.preflight.code_sha256) return null
  try {
    return { dir, version, content_hash: hash, bytes: folderBytes(dir), code_sha256: code }
  } catch {
    return null
  }
}
// Every package of this round in the project's out folder, newest first.
export function keptPackagesOf(round: RoundRecord, projectDir: string, forms: readonly string[] = formsOf(readBlockForms(projectDir), round.block)): KeptPackage[] {
  const out = path.join(projectDir, ...OUT_FOLDER)
  let names: fs.Dirent[]
  try {
    names = fs.readdirSync(out, { withFileTypes: true })
  } catch {
    return []
  }
  const found: Array<KeptPackage & { at: number }> = []
  for (const e of names) {
    if (!e.isDirectory() || !forms.some((f) => e.name.startsWith(`${f}-`)) || !HASH12_TAIL_RE.test(e.name)) continue
    const dir = path.join(out, e.name)
    const k = keptPackageAt(dir, round, forms)
    if (k === null) continue
    let at = 0
    try {
      at = fs.statSync(path.join(dir, 'commons.json')).mtimeMs
    } catch {}
    found.push({ ...k, at })
  }
  return found.sort((a, b) => b.at - a.at || (a.version < b.version ? -1 : 1)).map(({ at: _at, ...k }) => k)
}
// The folder of the package the round's record names (by its content hash), or null when this PC no longer has it.
export function recordedPackageOf(round: RoundRecord, projectDir: string): KeptPackage | null {
  if (round.pack === null) return null
  const want = round.pack.content_hash
  // Its own name first: there the content hash alone says it is the very package recorded.
  const named = path.join(projectDir, ...OUT_FOLDER, `${round.block}-${round.pack.version}`)
  try {
    const m = JSON.parse(fs.readFileSync(path.join(named, 'commons.json'), 'utf8'))
    if (m?.content_hash === want) return { dir: named, version: round.pack.version, content_hash: want, bytes: round.pack.bytes, code_sha256: round.pack.code_sha256 }
  } catch {}
  return keptPackagesOf(round, projectDir).find((k) => k.content_hash === want) ?? null
}
// ---- A package is the round's only while it is of the round's review as it stands (the fifth safety review, R2) ----
// After the owner's Submit has a round scored again, its old package (the old scores, the old prompt words) may still be on
// this PC under the same column, round, commit and code; the pack took it as the round's, and the new review's receipt went
// up beside the old scores. So a package is the round's only while it says, about the review, exactly what a fresh pack of
// the round's review as it stands would say: the same stars, category scores and total, the very pictures that were
// scored, the same reviewer and time of scoring, the same locked reference, and the same certified prompt (its id, its
// version and the hash of its words: the words the review was scored under, as the round's plan names them, index.ts
// planOf from scoredAgainst.ts). `kept`: a package found on this PC, reused only on all of it (its review's time and its
// prompt named, as the engine writes them); otherwise the recorded package about to be sent, held to what it names.
export function packageReviewProblem(dir: string, round: RoundRecord, prompt: string | null, o: { kept: boolean }): string | null {
  const review = round.review
  if (review === null) return 'the round has no review'
  let m: Record<string, any>
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8'))
  } catch {
    return 'its commons.json can’t be read'
  }
  if (typeof m !== 'object' || m === null || typeof m.score !== 'object' || m.score === null || typeof m.reference !== 'object' || m.reference === null) return 'it names no score or reference'
  // A picture of the package by its own name inside it (never outside its folder).
  const fileSha = (file: string): string | null => {
    const rel = String(file).replace(/\\/g, '/')
    if (rel === '' || rel.startsWith('/') || rel.includes(':') || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) return null
    try {
      return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')
    } catch {
      return null
    }
  }
  if (receiptPackageProblem(round, m as Parameters<typeof receiptPackageProblem>[1], fileSha) !== null) return 'its scores or pictures are not those of the round’s review as it stands'
  const s = m.score
  const said = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  // A package names its reviewer, when it was scored and its certified prompt (id, version and the words' hash), as the real
  // engine writes every one (Evani.Dev commons_pack.rs; its own trust check refuses a package naming no certified prompt).
  // One that leaves any out is never reused or sent (the sixth safety review, N4: before, the send checked them only when
  // named): it is packed again.
  if (said(s.reviewer_model) === null) return 'it does not name the reviewer that scored it'
  if (s.reviewer_model.trim() !== review.reviewer.model) return 'it was scored by another reviewer than the round’s review as it stands'
  if (said(s.reviewed_at) === null) return 'it does not name when it was scored'
  if (s.reviewed_at.trim() !== review.at) return 'it was scored at another time than the round’s review as it stands'
  const r = m.reference
  if (typeof r.sha256 !== 'string' || r.sha256.toLowerCase() !== review.against.reference_sha256) return 'it names another locked reference picture than the round was scored against'
  if (said(r.prompt_id) === null || !Number.isInteger(r.prompt_version) || typeof r.prompt_sha256 !== 'string') return 'it does not name the certified prompt it was scored under'
  if (r.prompt_id !== review.against.prompt_id) return 'it names another certified prompt than the round was scored against'
  if (r.prompt_version !== review.against.prompt_version) return 'it names another version of the certified prompt than the round was scored against'
  if (prompt === null || r.prompt_sha256.toLowerCase() !== prompt) return 'it names other words of the certified prompt than the round was scored under'
  return null
}

// Why this kept package can't be sent to `area` as it is, or null when it can (the website's manifest check, its area and
// a first version's original reference).
export function keptProblem(k: KeptPackage, area: string): string | null {
  const bad = packageProblem(k.dir)
  if (bad !== null) return bad
  try {
    return packageAreaProblem(JSON.parse(fs.readFileSync(path.join(k.dir, 'commons.json'), 'utf8')), area)
  } catch {
    return 'its commons.json can’t be read'
  }
}

// Why the round's package must be made again before it can be sent, or null: its send was refused for the package's
// form (REPACK_REASONS), or it was never sent and its package fails the website's manifest check here, or (with
// `need.area`) was made for another area than the one it now goes to (packageAreaProblem). Nothing else is a reason:
// a package that can go is sent as it is (2026-11-25).
// With `need.prompt` (the words the round's review was scored under, as its plan names them): a recorded package that is not
// of the round's review as it stands (packageReviewProblem) is made again too (the fifth safety review, R2).
export function repackWhy(round: RoundRecord, projectDir: string, need: { area?: string; prompt?: string | null } = {}): string | null {
  if (round.pack === null) return null
  if (round.send !== null) {
    if (round.send.state !== 'refused') return null
    const reason = round.send.reason.replace(/^Evani\.app did not take this round:\s*/, '').trim()
    if (SEND_AGAIN_REASONS.some((re) => re.test(reason))) return `Evani.app refused it as close to another item (${reason.replace(/\.$/, '')}), which it no longer counts against this round`
    return REPACK_REASONS.some((re) => re.test(reason)) ? `Evani.app refused its package (${reason.replace(/\.$/, '')}), not the round` : null
  }
  const kept = recordedPackageOf(round, projectDir)
  if (kept === null) return null
  const dir = kept.dir
  const bad = packageProblem(dir)
  if (bad !== null) return `its package would be refused by Evani.app (${bad.replace(/\.$/, '')})`
  if (need.prompt !== undefined) {
    const stale = packageReviewProblem(dir, round, need.prompt, { kept: false })
    if (stale !== null) return `its package is not of the round’s review as it stands (${stale})`
  }
  if (need.area === undefined) return null
  let manifest: Record<string, any>
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'commons.json'), 'utf8'))
  } catch {
    return null
  }
  const area = packageAreaProblem(manifest, need.area)
  return area === null ? null : `its package can’t be sent as it is: ${area}`
}

// The files of a package folder, as the ZIP holds them: the manifest first, then the rest by name.
export function packageFiles(dir: string): ZipFile[] {
  const out: ZipFile[] = []
  let total = 0
  const walk = (at: string, rel: string): void => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(at, e.name), p)
      else if (e.isFile()) {
        const body = fs.readFileSync(path.join(at, e.name))
        total += body.length
        if (total > MAX_PACKAGE_BYTES) throw new Error('the package is too large to send')
        out.push({ path: p, body })
      }
    }
  }
  walk(dir, '')
  return out.sort((a, b) => (a.path === 'commons.json' ? -1 : b.path === 'commons.json' ? 1 : a.path < b.path ? -1 : 1))
}

// The words of the certified prompt a plan names for the round's bundle (artefacts.ts materialise: `extra.prompt_sha256`,
// else `files.prompt`), or null.
export function planPrompt(plan: BundlePlan): string | null {
  const p = plan.extra?.prompt_sha256 ?? plan.files?.prompt
  return typeof p === 'string' && SHA_RE.test(p) ? p : null
}

// Is this round's version on Evani.app already, as this PC's own records say: 'live' (the block's live version is this
// round: its package's id, the id this PC folded it as, or an id the ledger's whole log joins to it), 'held' (it waits
// for the owner's approval there), or null. 3 Dec 2026, Evani.Dev column 172: Flower beds' round went live as
// 13d4be481936 while its working copy's bundle.json said it was neither packed nor sent. Whatever the round's own record or
// any file on disk says, a round that is live or waiting for approval is never packed or sent again (handin ready(), the
// automatic Submit, the heartbeat's missed hand-ins): one round is one hand-in, one approval card.
type OnSiteLedger = Pick<Ledger, 'block'> & Partial<Pick<Ledger, 'lineage'>>
export function onSiteAlready(ledger: OnSiteLedger, round: Pick<RoundRecord, 'round' | 'block' | 'pack'>): 'live' | 'held' | null {
  const b = ledger.block(round.block)
  if (b === null) return null
  if (b.held !== null && b.held.round === round.round) return 'held'
  const live = b.live?.version ?? null
  if (live === null) return null
  if (round.pack !== null && round.pack.version === live) return 'live'
  if (b.local !== null && b.local.round === round.round && b.local.version === live) return 'live'
  if (ledger.lineage?.(round.block, live) === `round:${round.round}`) return 'live'
  return null
}
const onSiteWords = (n: number, on: 'live' | 'held', what: string): string =>
  on === 'live' ? `Round ${n} is live on Evani.app already, so it is never ${what} again: one round is one hand-in` : `Round ${n} is handed in to Evani.app already and is held there for the owner, so it is never ${what} again: one round is one hand-in`

export function openHandin(options: HandinOptions): Handin {
  const { ledger, gate, artefacts, engine, site, projectDir, now } = options
  const iso = (): string => new Date(now()).toISOString()

  // What every step needs first: the round, a verdict that is trusted and better, and an open gate.
  function ready(id: string, what: string, o: { owner?: true } = {}): { round: RoundRecord } | { out: StepOutcome } {
    const round = typeof id === 'string' ? ledger.round(id) : null
    if (round === null) return { out: refused('bad-round', `There is no such round to ${what}`, true) }
    const closed = gate.closed(round.column)
    if (closed !== null) return { out: { wait: 'held', until: HOLD_UNTIL, words: closed.words } }
    // Never a second hand-in of a round Evani.app holds already (onSiteAlready): a round with its send on record answers
    // with it (send's `already`), so this is for one whose record does not say so.
    if ((what === 'pack' || what === 'send') && round.send === null) {
      const on = onSiteAlready(ledger, round)
      if (on !== null) return { out: refused('already-live', onSiteWords(round.n, on, what === 'pack' ? 'packed' : 'sent'), true) }
    }
    // A re-base round (the owner's card answer, 29 Nov 2026; Bible REPO-09): never folded, packed only trusted and no lower
    // than live, and sent only on the owner's own Send.
    if (round.kind === 'rebase') {
      if (what === 'fold') return { out: refused('rebase-no-fold', `Round ${round.n} re-packs the live version: it is never folded here (its version folds in once the owner approves it on Evani.app)`, true) }
      if (what === 'send' && o.owner !== true) return { out: refused('rebase-owner-send', `Round ${round.n} re-packs the live version: only the owner’s own Send hands it in`, true) }
      if (!rebaseOk(round.verdict)) return { out: refused('not-handed-in', `Round ${round.n} is not trusted and no lower than the live version, so it is not ${what === 'pack' ? 'packed' : 'sent'}`, true) }
      return { round }
    }
    if (!handInOk(round.verdict)) return { out: refused('not-handed-in', `Round ${round.n} is not trusted and better than what it started from, so it is not ${what === 'fold' ? 'folded' : what === 'pack' ? 'packed' : 'sent'}`, true) }
    return { round }
  }
  // The round's files, written out for the engine: the bundle's path, or why not. `reference`: what the pack writes as
  // the locked reference's maker (the bundle's `reference`, read by Evani.Dev's commons_pack.rs).
  // `step`: the round given is not its record as it stands (a packed round's fold of its merge): written as a step's bundle,
  // and the round's bundle.json stays its record (artefacts.ts).
  async function bundleOf(round: RoundRecord, reference: ReferenceMade | null = null, step = false): Promise<{ bundle: string } | { out: StepOutcome }> {
    try {
      const plan = await options.plan(round)
      const extra = reference === null ? plan.extra : { ...(plan.extra ?? {}), reference: { generator: reference.generator, ...(reference.made !== null ? { made: reference.made } : {}), from: reference.from } }
      return { bundle: (await artefacts.materialise(round, projectDir, { ...plan, ...(extra !== undefined ? { extra } : {}) }, step ? { step: true } : undefined)).bundle }
    } catch (error) {
      if (error instanceof ArtefactRefusal) return { out: refused(error.code, line(error.message, 'The round’s files could not be written out'), error.code !== 'error' && error.code !== 'artefact-missing') }
      return { out: refused('error', `The round’s files could not be written out: ${line((error as Error)?.message, 'no reason was given')}`, false) }
    }
  }
  const engineOutcome = (a: Exclude<EngineAnswer, { ok: true }>): StepOutcome => {
    if ('wait' in a) return { wait: ENGINE_WAIT[a.wait.reason] ?? 'busy', until: new Date(now() + Math.max(15, a.wait.retry_after_s) * 1000).toISOString(), words: a.wait.words }
    return { refused: a.refused }
  }
  const latest = (round: RoundRecord): RoundRecord => structuredClone(ledger.round(round.round) ?? round)

  // The engine's fold with its worktree kept healthy: a stale entry of the fold's own worktree (git's registration of a
  // folder that is gone, still locked) is taken before the run; if the fold was refused for exactly that, it is taken and
  // the fold runs once more, and that first failure never reaches the round (so it is not a try); and the worktree is
  // taken away when the fold ends however it ended (finally). Only the fold's own path, never another worktree.
  async function foldNow(bundle: string, o: CommandFor): Promise<EngineAnswer> {
    return foldWith(['fold', '--round', bundle], o)
  }
  // The whole of it (the worktree's git steps and the fold) is one save for the safe point before Evani.App closes
  // (engine.ts savePoint): it never starts once Evani.App is closing, and a closing Evani.App waits for it, briefly.
  async function foldWith(args: string[], o: CommandFor): Promise<EngineAnswer> {
    if (!options.git) return engine.commons(args, o)
    const ends = savePoint.begin({ cwd: projectDir, what: 'fold', ...(o.column !== undefined ? { column: o.column } : {}), ...(o.block !== undefined ? { block: o.block } : {}) })
    if (ends === null) return HELD_ANSWER
    const wt = foldWorktrees(projectDir, options.git)
    let last: EngineAnswer | null = null
    try {
      await wt.heal().catch(() => false)
      last = await engine.commons(args, o)
      if (!last.ok && 'refused' in last && !last.refused.final) {
        // Refused for the stale entry: take it (what is left of the fold's worktree, whatever its folder) and run again.
        const taken = await (wt.isStale(last.refused.words) ? wt.clean() : wt.heal()).catch(() => false)
        if (taken) last = await engine.commons(args, o)
      }
      return last
    } finally {
      // Not while another fold holds the engine's lock: the worktree there is that fold's. Not when the fold never started
      // because Evani.App is closing: nothing was made, and no git step is begun then.
      const theirs = last !== null && !last.ok && 'wait' in last && (last.wait.reason === 'lock-held' || last.wait.reason === HELD_REASON)
      try {
        if (!theirs) await wt.clean().catch(() => false)
      } finally {
        ends()
      }
    }
  }

  async function fold(id: string, from?: FoldFrom, first = false): Promise<StepOutcome> {
    const r = ready(id, 'fold')
    if ('out' in r) return r.out
    if (r.round.fold !== null) return { already: { commit: r.round.fold.commit } }
    const under = await options.scoredUnder?.(r.round)
    if (under) return under.out
    // The fold's bundle names the same maker as the pack's, so the version the fold answers is the package's. A wait is
    // the fold's wait too; when none is found the fold goes on without it (the pack is where it is required).
    let reference: ReferenceMade | null = null
    if (options.reference) {
      const m = await options.reference(r.round)
      if ('out' in m) {
        if ('wait' in m.out) return m.out
        // A first version whose reference is not a PNG at all (a Google AI Mode JPEG) has no original the engine takes: it
        // refuses the fold on it (column 84, 25 Nov 2026). Nothing is folded, and the one plain reason is the block's.
        if ('refused' in m.out && m.out.refused.code === 'no-png-original') return m.out
      } else reference = m
    }
    // A packed round folds its merge commit (`from`): written out as unpacked, since the fold reads no package and a pack
    // is of the code its own build's dry run saw.
    // The round's bundle.json is its record, packed and sent (3 Dec 2026, column 172: a merge again's dry run had left it
    // unsent while the round was live); the fold reads a step's bundle beside it. Putting the record back is not the fold's
    // condition: the fold goes on if it can't be written.
    const remerge = from !== undefined && r.round.pack !== null
    if (remerge) await bundleOf(r.round, reference).catch(() => null)
    const b = await bundleOf(remerge ? { ...r.round, build: structuredClone(from), pack: null, send: null } : r.round, reference, remerge)
    if ('out' in b) return b.out
    const a = await foldNow(b.bundle, { column: r.round.column, block: r.round.block, ...(first ? { first: true } : {}) })
    if (!a.ok) return engineOutcome(a)
    const commit = a.proof.commit
    if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) return refused('error', 'The fold answered without the main-branch commit that holds the round', false)
    const data = { commit, version: a.proof.version ?? null, main: a.proof.main ?? null, merged: a.proof.merged ?? null }
    const records: CarriedRecords = { round: { ...latest(r.round), fold: { commit, at: iso() } } }
    // The block's local version is this round now: what the next online check compares with what is live. The block is
    // the one the engine names (block_id's canonical id) when it says, else the round's own.
    const named = readEngineBlockId(a.proof.block_id)?.canonical ?? null
    const block = (named !== null && named !== r.round.block ? ledger.block(named) : null) ?? ledger.block(r.round.block)
    const review = r.round.review
    if (block !== null && review !== null && typeof a.proof.version === 'string' && /^[0-9a-f]{12}$/.test(a.proof.version)) {
      const score = { ...(review.total !== undefined ? { total: review.total } : {}), ...(review.stars !== undefined ? { stars: review.stars } : {}), ...(review.cats !== undefined ? { cats: { ...review.cats } } : {}) }
      records.block = { ...structuredClone(block), local: { version: a.proof.version, score, commit, round: r.round.round } }
    }
    return a.already ? { already: data, records } : { done: data, records }
  }

  // Runs the engine's pack and reads its proof against the round's record.
  async function packNow(round: RoundRecord): Promise<{ proof: { version: string; content_hash: string; bytes: number; code_sha256: string; dir: string }; already: boolean } | { out: StepOutcome }> {
    let reference: ReferenceMade | null = null
    if (options.reference) {
      const r = await options.reference(round)
      if ('out' in r) return r
      reference = r
    }
    const b = await bundleOf(round, reference)
    if ('out' in b) return b
    const a = await engine.commons(['pack', '--round', b.bundle])
    if (!a.ok) return { out: engineOutcome(a) }
    const p = a.proof
    // The engine's own word on the block's name (block_id): its canonical id is the name, and it must be this round's
    // block under that name, or the package is of another block.
    const id = readEngineBlockId(p.block_id)
    if (id !== null && id.canonical !== canonicalBlock(readBlockForms(projectDir), round.block)) return { out: refused('other-block', `The pack named the block ${id.canonical}, and this round is of ${round.block}: it is not kept as this round’s package`, false) }
    if (typeof p.content_hash !== 'string' || !CONTENT_RE.test(p.content_hash) || p.version !== p.content_hash.slice(7, 19) || typeof p.bytes !== 'number' || !Number.isInteger(p.bytes) || p.bytes < 1 || typeof p.code_sha256 !== 'string' || !SHA_RE.test(p.code_sha256) || typeof p.dir !== 'string') {
      return { out: refused('error', 'The pack answered without its package (version, content hash, size, code hash, folder)', false) }
    }
    // The package is of the code the build's dry run saw, or it is not this round's package.
    if (round.build === null || p.code_sha256 !== round.build.preflight.code_sha256) return { out: refused('code-changed', 'The pack is of other code than the build’s dry run saw: the round was changed after it was built and scored', true) }
    // The package's manifest passes the website's own check, or it is not recorded (a round has one hand-in, so a package
    // the website would refuse on its form must never be the one that goes).
    const bad = packageProblem(p.dir)
    if (bad !== null) return { out: refused('bad-package', `The pack made a package Evani.app would refuse, so it is not kept as this round’s: ${bad}`, true) }
    return { proof: { version: p.version as string, content_hash: p.content_hash, bytes: p.bytes, code_sha256: p.code_sha256, dir: p.dir }, already: a.already }
  }

  async function pack(id: string): Promise<StepOutcome> {
    const r = ready(id, 'pack')
    if ('out' in r) return r.out
    if (r.round.pack !== null) return { already: { version: r.round.pack.version, content_hash: r.round.pack.content_hash } }
    const under = await options.scoredUnder?.(r.round)
    if (under) return under.out
    // A package of this very round already on this PC that can be sent as it is is the round's package: it is never
    // packed again into another version id (2026-11-25). One that can't go as it is (its form, its area, a first
    // version's original reference) is passed over, and the round is packed again.
    // And only one of the round's review as it stands (the fifth safety review, R2): a package of the old scores, another
    // review or other prompt words, left from before the owner's Submit had it scored again, is never taken as its.
    const area = (await options.area?.(r.round)) ?? 'official'
    const found = keptPackagesOf(r.round, projectDir)
    const prompt = found.length > 0 ? planPrompt(await options.plan(r.round)) : null
    const kept = found.find((k) => keptProblem(k, area) === null && packageReviewProblem(k.dir, r.round, prompt, { kept: true }) === null) ?? null
    const made = kept !== null ? { proof: kept, already: true } : await packNow(r.round)
    if ('out' in made) return made.out
    if (r.round.kind === 'rebase') {
      const bad = rebaseOf(r.round, made.proof.dir)
      if (bad !== null) return bad
    }
    // A scene flies, or this package is not kept as the round's: its refusal goes back to the round's author (fly.ts).
    const flown = options.fly ? await options.fly.check(r.round, made.proof.dir, 'pack') : null
    if (flown !== null && 'out' in flown) return flown.out
    const { dir, ...packed } = made.proof
    const records: CarriedRecords = { round: { ...latest(r.round), pack: packed } }
    // Packed again under a new id (its old package could not go): the block's local version is the id it goes as, so
    // what this PC holds of the round and what Evani.app holds of it after approval are one version (sync.ts localOf).
    // And the engine is told first (2026-11-26, Evani.Dev column 119): its index kept the fold's id, so every composite's
    // stats named that one, the round's built_from named the id that went live, and the build proof refused it
    // (blocks-mismatch). Its own command records it: `commons fold --package <this package>`, which for the same round
    // packed again writes no code and records the package's id (Evani.Dev d271472a). Not told, nothing is recorded here
    // either: a wait is the pack's wait, a refusal the pack's refusal, and the next try tells it again.
    const block = ledger.block(r.round.block)
    const repacked = block !== null && block.local !== null && block.local.round === r.round.round && block.local.version !== packed.version
    if (repacked) {
      const told = await tellEngine(r.round, dir, packed.version, block.local?.version ?? '')
      if (told !== null) return told
      records.block = { ...structuredClone(block), local: { ...structuredClone(block.local!), version: packed.version } }
    }
    const data = { version: packed.version, content_hash: packed.content_hash, bytes: packed.bytes, dir, ...(kept !== null ? { kept: true } : {}), ...(repacked ? { engine_recorded: true } : {}), ...(flown !== null && 'check' in flown ? { fly: { site_sha256: flown.check.site_sha256, carried: flown.check.carried, ready_ms: flown.check.ready_ms, ...(flown.round ? { scene: flown.round.scene.feature, render_camera: flown.round.render_camera, looked_by: flown.round.look.by } : {}) } } : {}) }
    return made.already ? { already: data, records } : { done: data, records }
  }

  // The engine's index learns the id a folded round goes as when it was packed again under another one (its record keeps
  // the fold's): Evani.Dev's `commons fold --package <dir>` recognises the same round packed again, records the
  // package's id and writes no code. Done (`same_round`) or `already`: null. A wait or a refusal is the step's answer;
  // a refusal is never worked around (Evani.App never writes the engine's index itself).
  async function tellEngine(round: RoundRecord, dir: string, version: string, was: string): Promise<StepOutcome | null> {
    const a = await foldWith(['fold', '--package', dir], { column: round.column, block: round.block })
    if (!a.ok) {
      const out = engineOutcome(a)
      if ('refused' in out) return refused(out.refused.code, line(`Round ${round.n} was packed again as ${version}, and the engine’s record (still ${was || 'the fold’s id'}) could not be told so, so it is not sent: ${out.refused.words}`, 'The engine’s record could not be told the new id'), out.refused.final)
      return out
    }
    const said = a.proof.version ?? a.proof.version_id
    if (typeof said === 'string' && said !== version) return refused('engine-other-version', `The engine recorded ${said} for round ${round.n}, and its package is ${version}: it is not sent until the two agree`, false)
    return null
  }

  // The website's record of a hand-in as the round's own: held for the owner, live, or refused for good.
  function decided(round: RoundRecord, s: Record<string, any>, first: boolean): StepOutcome | null {
    const id = s.id
    if (typeof id !== 'string' || !SUBMISSION_RE.test(id)) return null
    const state = s.state
    const reason = line(s.reason, '')
    if (state === 'held' || state === 'accepted') {
      const mine = state === 'held' ? 'held' : 'live'
      const data = { submission: id, state: mine, version: s.version_id ?? null }
      const records: CarriedRecords = { round: { ...latest(round), send: { submission: id, state: mine as 'held' | 'live', reason: '', at: iso() } } }
      // The block says what waits on the approvals page.
      const block = ledger.block(round.block)
      if (block !== null && round.pack !== null && state === 'held') records.block = { ...structuredClone(block), held: { submission: id, version: round.pack.version, round: round.round } }
      return first ? { done: data, records } : { already: data, records }
    }
    // Taken back by the owner, or refused only for the server's own gap: not a judgement of the round, so the same
    // package may be handed in again.
    if (s.withdrawn === true || s.again === true || state === 'withdrawn') return null
    if (state === 'refused') {
      const words = reason || 'Evani.app refused the hand-in'
      return { refused: { code: 'site-refused', words: `Evani.app did not take this round: ${words}`.slice(0, 380), final: true }, records: { round: { ...latest(round), send: { submission: id, state: 'refused', reason: words.slice(0, 600), at: iso() } } } }
    }
    if (state === 'queued' || state === 'checking') return { wait: 'server', until: new Date(now() + 60_000).toISOString(), words: 'Evani.app is still checking the hand-in' }
    // Never finished uploading, or the server's own gap: it may be handed in again.
    return null
  }
  // A reply that is neither a success nor a wait: one refusal, final when the round itself must change.
  function siteRefusal(r: SiteReply, what: string): StepOutcome {
    const code = typeof r.data?.error === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(r.data.error) ? r.data.error : 'site-error'
    if (r.status === 401 || r.status === 403) return refused('signed-out', `Evani.app did not take ${what}: this PC is not signed in to an account that may send (${siteWords(r, String(r.status))})`, false)
    return refused(code, siteWords(r, `Evani.app refused ${what} (${r.status})`), SITE_FINAL.has(code))
  }

  // A re-base round's package against the live version's, both read here from their folders: the live one is the very
  // package Evani.app holds as live (its content hash the round's record of it), and the new one keeps the block's own files
  // byte for byte and moves only shared files where the live change no longer applies (commonsRebase.ts). Null: it is.
  function rebaseOf(round: RoundRecord, dir: string): StepOutcome | null {
    const live = round.rebase?.live ?? null
    const at = live !== null ? (options.livePackage?.(round) ?? null) : null
    if (live === null || at === null) return refused('rebase-no-live', `Round ${round.n} re-packs the live version, and that version’s package is not on this PC, so it can’t be checked: nothing is kept or sent`, false)
    try {
      const liveFiles = packageFiles(at)
      if (contentHashOf(liveFiles) !== live.content_hash) return refused('rebase-no-live', `The live version’s package on this PC is not the one Evani.app holds as live (${live.version}), so round ${round.n} can’t be checked: nothing is kept or sent`, false)
      const why = rebaseProblem(liveFiles, packageFiles(dir))
      if (why !== null) return refused('rebase-not-same', line(`Round ${round.n} is not the same look re-packed: ${why}. Nothing is kept or sent`, 'It is not the same look re-packed'), true)
    } catch (error) {
      return refused('error', `The two packages could not be read: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
    return null
  }

  async function send(id: string, o: { owner?: true } = {}): Promise<StepOutcome> {
    const r = ready(id, 'send', o)
    if ('out' in r) return r.out
    const round = r.round
    if (round.send !== null) {
      if (round.send.state === 'refused') return refused('site-refused', `Evani.app did not take this round: ${line(round.send.reason, 'it was refused')}`, true)
      return { already: { submission: round.send.submission, state: round.send.state } }
    }
    if (round.pack === null) return refused('not-packed', `Round ${round.n} has no package yet: it is packed before it is sent`, false)
    // A package made in an earlier run is sent only while the lock it was scored under is still the column's.
    const under = await options.scoredUnder?.(round)
    if (under) return under.out
    // 0. Under the block's one id only: a round kept under another id of it would be a second item for the same block.
    const own = canonicalBlock(readBlockForms(projectDir), round.block)
    if (own !== round.block) {
      const twins = Object.values(options.ledger.rounds?.(own) ?? {}).filter((x) => x.review !== null && typeof x.review.total === 'number')
      const best = twins.sort((a, b) => (b.review?.total ?? 0) - (a.review?.total ?? 0))[0]
      // None yet: a new round under the canonical id is needed (its column moves there by column.rekey; the round's own
      // review names the old id's prompt, so it cannot be filed under the canonical one).
      const there = best ? ` Round ${best.n} under that id (${best.review?.total}/100) is the one that goes.` : ' A new round under that id is needed: column.rekey moves the column, then the owner’s Go or Submit makes it.'
      return refused('alias-id', `Round ${round.n} is not sent: ${round.block} is another id of ${own}, so it would be a second item on Evani.app.${there}`.slice(0, 380), true)
    }
    // 1. The proof first: the website's own record of this round's hand-in, never this PC's memory of it.
    const seen = await site.request('GET', '/v1/harness/commons/submissions', undefined, { round: round.round })
    const offline = siteWait(seen, now(), 'the send')
    if (offline) return offline
    // A hand-in of an older package of this round that was refused for its form (REPACK_REASONS) is that package's
    // answer, not this one's: the round was packed again since, so this package goes. So does one refused as close to
    // another item (SEND_AGAIN_REASONS), whatever its package: the website checks it again in full.
    const earlier = (s: Record<string, any>): boolean => refusalNotTheRoundsAnswer({ state: s.state, reason: line(s.reason, ''), content_hash: s.content_hash }, round.pack?.content_hash)
    if (seen.status === 200 && seen.data?.submission) {
      const was = earlier(seen.data.submission) ? null : decided(round, seen.data.submission, false)
      if (was) return was
    } else if (seen.status !== 404) return siteRefusal(seen, 'the send')
    // 2. The package the pack made, from its own folder as it is (found by its content hash, whatever the folder is
    // named). Only when this PC no longer has it is the round packed again, and that package goes only when it is the
    // very same one (the same content hash): one with another version id is not the package recorded, and is never
    // sent in its place (2026-11-25).
    let dir = recordedPackageOf(round, projectDir)?.dir ?? null
    if (dir === null) {
      const again = await packNow(round)
      if ('out' in again) return again.out
      if (again.proof.content_hash !== round.pack.content_hash) return refused('package-gone', `Round ${round.n}’s package ${round.pack.version} is no longer on this PC, and packing the round again makes another version (${again.proof.version}), so nothing was sent: the round goes only as the package it was recorded as`, true)
      dir = again.proof.dir
    }
    // The package goes only while it is of the round's review as it stands, named with the prompt words that review was
    // scored under (the fifth safety review, R2): never the old scores, or other words, beside the receipt of the new ones.
    // Not the round's fault: the owner's Submit packs it again (repackWhy).
    let plan: BundlePlan
    try {
      plan = await options.plan(round)
    } catch (error) {
      return refused('error', `The round’s plan could not be read: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
    if (round.kind === 'rebase') {
      const bad = rebaseOf(round, dir)
      if (bad !== null) return bad
    }
    const stale = packageReviewProblem(dir, round, planPrompt(plan), { kept: false })
    if (stale !== null) return refused('bad-package', line(`Round ${round.n}’s package is not sent: ${stale}. The owner’s Submit packs it again`, 'The package is not of the round’s review'), true)
    // The area it goes to: Official, or Community for a first version (options.area).
    const area = (await options.area?.(round)) ?? 'official'
    let zip: Buffer
    try {
      const files = packageFiles(dir)
      const manifest = JSON.parse(files[0]?.path === 'commons.json' ? files[0].body.toString('utf8') : '{}') as { content_hash?: unknown }
      if (manifest.content_hash !== round.pack.content_hash) return refused('package-changed', 'The package folder is not the package this round was packed as: it is packed again before it is sent', false)
      // The website's own check of the manifest, here first: a package it would refuse on its form is never sent (the
      // round's one hand-in would be spent on it). The owner's Submit packs it again.
      const bad = readCommonsManifest(manifest)
      if (typeof bad === 'string') return refused('bad-package', `Round ${round.n}’s package is not sent: Evani.app would refuse it (${bad.replace(/\.$/, '')}). The owner’s Submit packs it again`, true)
      // Its area, and for a first version its original reference, are what the send needs (column 86): else the website
      // would refuse it on its form, so it is not sent and the owner's Submit packs it again.
      const off = packageAreaProblem(bad, area)
      if (off !== null) return refused('bad-package', `Round ${round.n}’s package is not sent: ${off}. The owner’s Submit packs it again`, true)
      zip = writeStoredZip(files)
    } catch (error) {
      return refused('error', `The package could not be read: ${line((error as Error)?.message, 'no reason was given')}`, false)
    }
    // A scene's free-fly check (a pass kept from its pack, or made now for a round packed before the check existed), and
    // its checked page, which goes beside the package (never inside it) when it is within Evani.app's caps.
    // Its round record (`fly_round`: the scene, the render camera, the trusted reviewer's look) goes beside fly_check in the same
    // send; a website from before it reads only fly_check (docs/commons-fly-from-round.md).
    let fly: { check: FlyCheck; round: FlyRound | null; zip: Buffer | null } | null = null
    if (options.fly) {
      const f = await options.fly.check(round, dir, 'send')
      if ('out' in f) return f.out
      if (f.scene) fly = { check: f.check, round: f.round, zip: f.zip }
    }
    // 3. The one upload: start (the round's record is its receipt), put the ZIP, finish.
    const [asset, style] = round.block.split('@')
    // A scene's round record (evani-fly-round/1) goes beside fly_check only with its page.
    const flyRound = fly?.round && fly.zip ? fly.round : undefined
    const started = await site.request('POST', '/v1/harness/commons/submissions', { asset, style, area, size: zip.length, sha256: crypto.createHash('sha256').update(zip).digest('hex'), content_hash: round.pack.content_hash, fly_check: fly?.check, fly_round: flyRound, round: round.round, receipt: round })
    const busy = siteWait(started, now(), 'the send')
    if (busy) return busy
    if (started.status !== 200 || !started.data?.submission) return siteRefusal(started, 'the send')
    if (started.data.already === true) {
      // Evani.app answered with this round's earlier hand-in, refused for its package's form: a website from before
      // 2026-11-24 takes no second package of a round. Nothing is recorded, so the owner's next Submit tries again.
      const prior = started.data.submission
      if (earlier(prior)) {
        const why = line(prior.reason, 'no reason given').replace(/\.$/, '')
        if (SEND_AGAIN_REASONS.some((re) => re.test(line(prior.reason, '')))) return refused('site-one-handin', `Evani.app still answers round ${round.n} with its first hand-in, refused as close to another item (${why}); it is only taken again once the website is updated. Nothing was sent`, true)
        return refused('site-one-handin', `Evani.app still answers round ${round.n} with its first package, refused for its form (${why}); the new package has what it lacked but is only taken once the website is updated. Nothing was sent`, true)
      }
      const was = decided(round, started.data.submission, false)
      if (was) return was
      return { wait: 'server', until: new Date(now() + 60_000).toISOString(), words: 'Evani.app has this hand-in but has not finished with it' }
    }
    const upload = started.data.upload as SiteUpload | undefined
    const sid = started.data.submission.id
    if (!upload || typeof upload.url !== 'string' || typeof sid !== 'string' || !SUBMISSION_RE.test(sid)) return refused('site-error', 'Evani.app started the hand-in without saying where to upload it', false)
    if (!(await site.put(upload, zip))) return { wait: 'offline', until: new Date(now() + 120_000).toISOString(), words: 'The package did not upload, so the send waits and starts again' }
    // The scene's page, where the website asked for it (a website from before the free-fly check asks for none).
    const flyUpload = started.data.fly_upload as SiteUpload | undefined
    if (fly?.zip && flyUpload && typeof flyUpload.url === 'string') {
      if (!(await site.put(flyUpload, fly.zip))) return { wait: 'offline', until: new Date(now() + 120_000).toISOString(), words: 'The scene’s fly-around page did not upload, so the send waits and starts again' }
    }
    const fin = await site.request('POST', `/v1/harness/commons/submissions/${encodeURIComponent(sid)}/finish`, {})
    const late = siteWait(fin, now(), 'the send')
    if (late) return late
    // The finish answers a refusal with its status (400, 409, 410) and the hand-in itself, its reason on it, not in
    // `message` (platform/server/src/commons.ts refuse): that hand-in is the answer, read as any other (2026-12-04,
    // Evani.Dev column 196, shown as a bare "(400)" five times and sent again each time).
    const finished = fin.data?.submission
    if (fin.status !== 200 && !(finished && typeof finished === 'object' && finished.state === 'refused')) return siteRefusal(fin, 'the send')
    if (!finished) return siteRefusal(fin, 'the send')
    // Refused only for another item or the server's own gap (SEND_AGAIN_REASONS, `again`): not the round's answer, so
    // nothing is recorded and the owner's Submit sends it again; never sent again by itself.
    if (finished.state === 'refused' && (fin.data?.again === true || refusalNotTheRoundsAnswer({ state: finished.state, reason: line(finished.reason, ''), content_hash: finished.content_hash }, round.pack.content_hash))) {
      const why = line(finished.reason, 'no reason was given').replace(/\.$/, '')
      return refused(fin.data?.again === true ? 'site-again' : 'site-near-duplicate', `Evani.app did not take round ${round.n}: ${why}. It is not sent again by itself: the owner’s Submit sends it again`.slice(0, 380), true)
    }
    return decided(round, finished, true) ?? { wait: 'server', until: new Date(now() + 60_000).toISOString(), words: 'Evani.app has not finished checking the hand-in' }
  }

  // The same step of the same round asked twice at the same moment is one run.
  const inFlight = new Map<string, Promise<StepOutcome>>()
  const once = (what: string, id: string, act: () => Promise<StepOutcome>): Promise<StepOutcome> => {
    const key = `${what}#${id}`
    const going = inFlight.get(key)
    if (going) return going
    const run = act()
      .catch((error): StepOutcome => refused('error', `The ${what} could not be done: ${line((error as Error)?.message, 'no reason was given')}`, false))
      .finally(() => {
        inFlight.delete(key)
      })
    inFlight.set(key, run)
    return run
  }
  return { fold: (id, from, o) => once('fold', id, () => fold(id, from, o?.first === true)), pack: (id) => once('pack', id, () => pack(id)), send: (id, o) => once('send', id, () => send(id, o)) }
}
