// Evani.commons (docs/evani-commons.md): the asset-version package "evani-commons/1", its static
// checks, the score gate and the shapes the API, the check worker, Evani.App and the website share.
// Pure: node:crypto only, so the server, the app and the tests use the same rules.
//
//   readCommonsZip      the strict ZIP read with this format's names and limits
//   checkCommonsFiles   every static check the server runs on finish (and the app before its card)
//   contentHashOf       Evani.Dev's content hash (commons.json's own hash line last)
//   patchProblems       the patch, read strictly, its paths and its code-safety rules (commonsPatch.ts)
//   serverBuildPatch    the part of the patch the server's render build applies (commonsPatch.ts)
//   geometryProblems    the server's own geometry checks, from the worker's measures
//   decide              the score gate: accepted only when the server's own score beats the published one

import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import { readStrictZip, type ZipFile } from './strictZip.ts'
import { allowedPath, PATCH_PATHS, splitPatch, patchProblems, type PatchFile } from './commonsPatch.ts'
import { CATEGORY_SCENES, COMMONS_RENDER_TIER, triangleProblem, type BudgetKind, type QualityTier, type RefClass } from './commonsBudget.ts'

export const COMMONS_FORMAT = 'evani-commons/1'
export const ASSET_KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/
export const STYLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
export const HASH12_RE = /^[0-9a-f]{12}$/
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/
export const COMMIT_RE = /^[0-9a-f]{40}$/
export const CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/

export type CommonsArea = 'official' | 'community'
export const COMMONS_AREAS: readonly CommonsArea[] = ['official', 'community']

// Limits (the server and Evani.App both hold to them).
export const MAX_COMMONS_ZIP_BYTES = 12 * 1024 * 1024
export const MAX_COMMONS_FILES = 64
export const MAX_COMMONS_FILE_BYTES = 2 * 1024 * 1024
export const MAX_REFERENCE_ORIGINAL_BYTES = 8 * 1024 * 1024
export const MAX_COMMONS_TOTAL_BYTES = 12 * 1024 * 1024
export const MAX_ROUND_PICTURES = 6 // rounds; each may have a few views (round<N>-v<V>.jpg)

// The score gate (the owner's concept: half stars; a version takes over only with a higher score).
// No first-version floor (owner, 2026-11-09: "actually i changed my mind no minimum score"): with nothing published, a first version is taken at any score.
export const CHECKS_PER_DAY = 3 // server checks per account per day (a check that couldn't run doesn't count)
export const MAX_TRIANGLES = 100_000 // the upload rules' model limit: an object's budget at every tier (TRIANGLE_BUDGETS)
export const MIN_THICKNESS = 0.02 // the bounding box's smallest side, as a share of its largest
export const MIN_EDGE_ON_AREA = 0.06 // the edge-on view's asset area, as a share of view 0's
export const MIN_LIGHT_SWAP = 0.03 // mean shading change over the asset when the sun moves (0..1)
export const MIN_COVERAGE = 0.01
// With a submitted scene set-up, an object's view 0 may run off the frame on at most this share of the frame's edge, so a
// set-up can't crop away what the reference shows whole (geometryProblems; docs/evani-commons.md 2.4).
export const MAX_SETUP_BORDER = 0.2
export const MIN_SPREAD = 0.015 // the asset's luminance spread in view 0: flat colour is no asset
export const PROMPT_MIN = 40
export const PROMPT_MAX = 1500 // the tab's own limit for a reference prompt (set_reference); a two-view landform's locked prompt runs to about 1,300

// The trusted models (the owner, 2026-11-17: Bible REPO-09): one list, in commonsTrust.ts, the same as Evani.Dev's tab's
// trusted-models.js. Evani.App's autoShare and the server both use it.
export { TRUSTED_MODELS, TRUSTED_REVIEWERS, TRUSTED_WORDS, trustedModelOf, trustedReviewer, modelFamilyVersion, modelsDisagree, readTrustBlock, readTrustSeen, trustSendProblem, trustPackageProblem, trustPromptProblem, commonsPromptId, firstVersionPrompt, firstPromptProblem, firstMakerProblem, NOT_CERTIFIED_LEAD, TRUST_FIELDS, notCertified, trustBlockOfReceipt, receiptPackageProblem } from './commonsTrust.ts'
export type { TrustBlock, TrustRecord, TrustedProvider, CertifiedPrompt } from './commonsTrust.ts'
import { TRUSTED_REVIEWERS } from './commonsTrust.ts'
import type { TrustRecord } from './commonsTrust.ts'

export { QUALITY_TIERS, TIER_LABELS, COMMONS_RENDER_TIER, BUDGET_KIND_LABELS, TRIANGLE_BUDGETS, budgetKindOf, triangleBudget, triangleProblem } from './commonsBudget.ts'
export type { QualityTier, BudgetKind } from './commonsBudget.ts'

// ---- The send rule of an automatic send (the owner, 2026-11-12, on a card: "Yes, send on its own"; Bible REPO-22) ----
// "everything that gets to the target goal or higher than what is already online is automatically submitted". The tab
// says why it sends a round (`rule`): "goal" (it reached the column's target), "beats" (above the published version) or
// "first" (nothing is published yet), with the goal (stars, and/or out of 100) and the round's own total out of 100.
// Evani.App and the server read them with these, so neither applies a narrower rule than the tab's.
export const AUTO_SEND_RULES = ['goal', 'beats', 'first'] as const
export type AutoSendRule = (typeof AUTO_SEND_RULES)[number]
export interface AutoGoal {
  stars: number | null // 0.5 to 5, in half stars
  of100: number | null // 1 to 100
}
const inRange = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi
// The goal as the tab gives it: a number (stars up to 5, else out of 100) or { stars?, of100? } (also value, total,
// out_of_100, score100, percent); a separate goal_100 (or goal100) too. null: no usable goal.
export function readAutoGoal(goal: unknown, goal100?: unknown): AutoGoal | null {
  let stars: number | null = null
  let of100: number | null = null
  const take = (v: unknown) => {
    if (inRange(v, 0.5, 5) && stars === null) stars = halfStars(v)
    else if (inRange(v, 5.0001, 100) && of100 === null) of100 = v
  }
  if (typeof goal === 'number') take(goal)
  else if (goal && typeof goal === 'object' && !Array.isArray(goal)) {
    const g = goal as Record<string, unknown>
    if (inRange(g.stars ?? g.value, 0.5, 5)) stars = halfStars((g.stars ?? g.value) as number)
    const h = g.of100 ?? g.out_of_100 ?? g.total ?? g.score100 ?? g.percent
    if (inRange(h, 1, 100)) of100 = h
  }
  if (of100 === null && inRange(goal100, 1, 100)) of100 = goal100
  return stars === null && of100 === null ? null : { stars, of100 }
}
export const readAutoRule = (v: unknown): AutoSendRule | null => ((AUTO_SEND_RULES as readonly unknown[]).includes(v) ? (v as AutoSendRule) : null)
export const readTotal100 = (v: unknown): number | null => (inRange(v, 0, 100) ? v : null)
// Did the round reach its goal? Either measure counts: its score (half stars) at or above the goal's stars, or its total
// at or above the goal out of 100.
export function goalReached(goal: AutoGoal | null, score: number, total: number | null): boolean {
  if (!goal) return false
  if (goal.stars !== null && Number.isFinite(score) && halfStars(score) >= goal.stars) return true
  return goal.of100 !== null && total !== null && total >= goal.of100
}
export const goalWords = (g: AutoGoal): string => [g.stars !== null ? `${g.stars.toFixed(1)} stars` : '', g.of100 !== null ? `${g.of100}/100` : ''].filter(Boolean).join(' or ')

export const commonsItemId = (asset: string, style: string): string => `${asset}@${style}`

// ---- Block kinds (2026-11-21; the owner: "every block kind that can appear in the Tree ... must be sendable to the Evani.app library") ----
// What an item is, as the Evani.commons tab's Tree shows it: a model (an asset, scene or behaviour: everything sent before this),
// a material (a surface such as "Soil, dark loam"), a mix (a block laid from its finished parts) or a mechanic (code). Additive and
// optional everywhere: an item stored without one, and any key that doesn't start with a kind, is a model, so every existing
// entry reads as before. The tab gives a non-model item a key that starts with its kind (resources/builtin-tabs/evani-commons/
// sendkind.js libKey: material-<category>-<group>-<name>, mix-<id>); no model category is named "material", "mix" or "mechanic".
export type CommonsBlockKind = 'model' | 'material' | 'mix' | 'mechanic'
export const COMMONS_BLOCK_KINDS: readonly CommonsBlockKind[] = ['model', 'material', 'mix', 'mechanic']
export const COMMONS_BLOCK_KIND_NAMES: Record<CommonsBlockKind, { title: string; titles: string }> = {
  model: { title: 'Model', titles: 'Models' },
  material: { title: 'Material', titles: 'Materials' },
  mix: { title: 'Mix', titles: 'Mixes' },
  mechanic: { title: 'Mechanic', titles: 'Mechanics' }
}
// A stated kind ("material", "Materials", "mix"), or undefined for anything else.
export function readCommonsBlockKind(v: unknown): CommonsBlockKind | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim().toLowerCase().replace(/[^a-z]/g, '')
  if (t === 'model' || t === 'models') return 'model'
  if (t === 'material' || t === 'materials') return 'material'
  if (t === 'mix' || t === 'mixes') return 'mix'
  if (t === 'mechanic' || t === 'mechanics') return 'mechanic'
  return undefined
}
// An item's kind: the stored one when it is a known kind, else from its key's first word, else a model (the safe fallback).
export function commonsBlockKindOf(asset: unknown, stored?: unknown): CommonsBlockKind {
  const own = readCommonsBlockKind(stored)
  if (own) return own
  const m = typeof asset === 'string' ? /^(material|mix|mechanic)-/.exec(asset) : null
  return m ? (m[1] as CommonsBlockKind) : 'model'
}
export const hash12Of = (contentHash: string): string => contentHash.replace(/^sha256:/, '').slice(0, 12)
export const halfStars = (n: number): number => Math.max(0, Math.min(5, Math.round(n * 2) / 2))
export const isHalfStar = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 5 && Math.round(n * 2) === n * 2

// ---- The package's files ----

export const PACKAGE_FILES = {
  manifest: 'commons.json',
  patch: 'patch.diff',
  params: 'params.json',
  reference: 'reference.jpg',
  referenceOriginal: 'reference-original.png',
  licence: 'LICENSE',
  readme: 'README.md'
} as const
// round<N>.jpg is a round's view 0; round<N>-v<V>.jpg its other views (Evani.Dev, 2026-11-06).
const ROUND_RE = /^rounds\/round([1-9][0-9]?)(?:-v[1-9])?\.jpg$/
const TOP_NAMES = new Set<string>(Object.values(PACKAGE_FILES))
// code/base/<path>: each file the patch touches as it is at engine.commit (text; the importer's 3-way merge when the
// adopter's engine differs). Only paths a patch may change.
export const CODE_BASE_PREFIX = 'code/base/'

export function commonsPathProblem(rel: string): string | null {
  if (TOP_NAMES.has(rel) || ROUND_RE.test(rel)) return null
  if (rel.startsWith(CODE_BASE_PREFIX) && allowedPath(rel.slice(CODE_BASE_PREFIX.length)) && /^[A-Za-z0-9._/-]+$/.test(rel)) return null
  return `“${rel}” isn’t one of the files an Evani.commons package may hold (commons.json, patch.diff, params.json, reference.jpg, reference-original.png, rounds/round<N>.jpg, rounds/round<N>-v<V>.jpg, code/base/<engine path>, LICENSE, README.md).`
}

// The folders a package may have: rounds/, code/ and code/base/ down to the engine paths a patch may change.
export function commonsFolderProblem(rel: string): string | null {
  if (rel === 'rounds' || rel === 'code' || rel === 'code/base') return null
  if (rel.startsWith(CODE_BASE_PREFIX) && /^[A-Za-z0-9._/-]+$/.test(rel) && !rel.split('/').some((x) => x === '..' || x === '.' || !x)) {
    const sub = rel.slice(CODE_BASE_PREFIX.length) + '/'
    if (PATCH_PATHS.some((a) => a.startsWith(sub) || sub.startsWith(a))) return null
  }
  return `“${rel}/” isn’t a folder an Evani.commons package has.`
}

const sizeLimitOf = (rel: string): number => (rel === PACKAGE_FILES.referenceOriginal ? MAX_REFERENCE_ORIGINAL_BYTES : MAX_COMMONS_FILE_BYTES)

// The strict ZIP read (no links, no encryption, no ZIP64, CRCs and both records checked) with this format's names.
export function readCommonsZip(input: Buffer): ZipFile[] {
  return readStrictZip(input, {
    maxZipBytes: MAX_COMMONS_ZIP_BYTES,
    maxFiles: MAX_COMMONS_FILES,
    maxTotalBytes: MAX_COMMONS_TOTAL_BYTES,
    maxFileBytes: MAX_REFERENCE_ORIGINAL_BYTES,
    fileLimit: sizeLimitOf,
    pathProblem: (rel, directory) => (directory ? commonsFolderProblem(rel) : commonsPathProblem(rel)),
    words: 'Evani.commons package'
  })
}

// ---- The content hash (Evani.Dev's rule) ----

const sha256Hex = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')

// "sha256:" + SHA-256 of the sorted lines "<sha256 hex>  <relpath>\n" for every file except
// commons.json, then "<sha256 of commons.json with content_hash set to "">  commons.json\n".
export function contentHashOf(files: readonly { path: string; body: Buffer }[]): string {
  const manifest = files.find((f) => f.path === PACKAGE_FILES.manifest)
  // One line per file in path order (byte order, as Evani.Dev's exporter sorts its file list), not by the
  // line's text: the hash comes first on each line, so sorting the lines would order them by hash.
  const lines = files
    .filter((f) => f.path !== PACKAGE_FILES.manifest)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${sha256Hex(f.body)}  ${f.path}\n`)
  let last = ''
  if (manifest) {
    const blank = manifestWithBlankHash(manifest.body)
    last = `${sha256Hex(blank)}  ${PACKAGE_FILES.manifest}\n`
  }
  return `sha256:${sha256Hex(lines.join('') + last)}`
}

// commons.json exactly as written, with the value of content_hash replaced by "" (the bytes around it unchanged).
export function manifestWithBlankHash(body: Buffer): Buffer {
  const text = body.toString('utf8')
  const out = text.replace(/("content_hash"\s*:\s*)"[^"]*"/, '$1""')
  return Buffer.from(out, 'utf8')
}

// ---- The manifest ----

export interface CommonsManifest {
  format: typeof COMMONS_FORMAT
  // ref_class: the asset's reference kind (4.4; Evani.Dev's library.json), reference_views: 2 for a two-view reference.
  // An existing item's kind is the server's own; only a new Community item takes these from its package.
  asset: { key: string; category: string; name: string; style: string; feature: string; recipe?: string; ref_class?: RefClass; reference_views?: 1 | 2 }
  area: CommonsArea
  based_on: string | null
  version: { round?: number | null; column?: number | null; made?: string }
  score: { value: number; reviewer_model?: string; reviewer_account?: string; reviewed_at?: string; author_model?: string; independent?: boolean; summary?: string } | null
  reference: { file: string; sha256: string; generator: string; prompt: string; made?: string; original?: string | null; original_sha256?: string | null }
  engine: { version: string; commit: string; base_blobs: Record<string, string> }
  // `folded`: Evani.Dev's mark on a folded round (its change is already in the engine, so its patch is empty on purpose).
  code: { patch: string; paths: string[]; sha256: string; bytes: number; folded?: unknown } | null
  params: { file: string } | null
  render: { app: string; scene_feature?: string | null; asset_feature?: string; view_param?: string | null; views?: number[]; size?: string | null }
  licence: { spdx: 'MIT'; author: string; year: number }
  pictures: { file: string; round?: number; view?: number; sha256?: string }[]
  // How the round was staged (Evani.Dev a625f3ad: its class, framing, the engine module that draws it, what the render
  // app draws) and, from evani-commons/1 set-up v1, `setup`: the scene set-up the maker's own pictures were shot with,
  // which the server's render reproduces (SceneSetup below; docs/evani-commons.md 2.4). Optional: older packages have none.
  staging?: { ref_class?: string; framing?: string; module?: string | null; render_hosts?: string[]; setup?: SceneSetup }
  content_hash: string
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const str = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max
const plainText = (x: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(x)
// The package's rule for its reference prompt, in the words the website refuses a package with, or null when it passes.
// `official`: an Official item's prompt is the server's locked one, so the package's copy may be empty. Evani.App checks
// the same rule before it locks a prompt or builds a round on one (3 Dec 2026, Evani.Dev column 205 ground mist: a stored
// prompt of 1,503 characters had every pack refused, after its build and review were spent).
export function referencePromptProblem(prompt: unknown, official = false): string | null {
  const min = official ? 0 : PROMPT_MIN
  if (typeof prompt !== 'string' || prompt.trim().length < min || prompt.length > PROMPT_MAX || !plainText(prompt)) return official ? `The reference prompt must be plain text of up to ${PROMPT_MAX} characters.` : `The reference prompt must be plain text of ${PROMPT_MIN} to ${PROMPT_MAX} characters.`
  return null
}

// The manifest's fields, or the first problem in plain words.
export function readCommonsManifest(raw: unknown): CommonsManifest | string {
  if (!isObj(raw)) return 'commons.json must be a JSON object.'
  if (raw.format !== COMMONS_FORMAT) return `commons.json must say "format": "${COMMONS_FORMAT}".`
  const a = raw.asset
  if (!isObj(a)) return 'commons.json needs an "asset" with its key and style.'
  if (typeof a.key !== 'string' || !ASSET_KEY_RE.test(a.key)) return 'The asset key must be 2-80 lower-case letters, digits and dashes (the library key, e.g. rocks-pebbles).'
  if (typeof a.style !== 'string' || !STYLE_RE.test(a.style)) return 'The art style must be 2-40 lower-case letters, digits and dashes (e.g. photoreal).'
  if (!str(a.name, 100) || !plainText(a.name)) return 'The asset needs a name of up to 100 characters.'
  if (!str(a.category, 60)) return 'The asset needs its category.'
  if (!str(a.feature, 120) || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(a.feature)) return 'The asset needs its library feature (e.g. evani-procedural-lib/rocks-pebbles).'
  if (a.recipe !== undefined && !str(a.recipe, 60)) return 'The asset’s recipe must be a short word.'
  if (a.ref_class != null && !REF_CLASSES.includes(a.ref_class as RefClass)) return 'The asset’s ref_class must be "object", "scene" or "behaviour".'
  if (a.reference_views != null && a.reference_views !== 1 && a.reference_views !== 2) return 'The asset’s reference_views must be 1 or 2.'
  if (raw.area !== 'official' && raw.area !== 'community') return 'The area must be "official" or "community".'
  if (raw.based_on !== null && raw.based_on !== undefined && (typeof raw.based_on !== 'string' || !HASH12_RE.test(raw.based_on))) return '"based_on" must be the 12-digit id of the published version this improves, or null.'
  const v = raw.version ?? {}
  if (!isObj(v)) return '"version" must be an object.'
  const score = raw.score ?? null
  if (score !== null) {
    if (!isObj(score) || !isHalfStar(score.value)) return 'The maker’s score must be 0 to 5 in half stars.'
    if (score.summary !== undefined && (typeof score.summary !== 'string' || score.summary.length > 600)) return 'The maker’s score summary can be up to 600 characters.'
  }
  const ref = raw.reference
  if (!isObj(ref)) return 'commons.json needs the "reference": its file, SHA-256, generator and prompt.'
  if (ref.file !== PACKAGE_FILES.reference) return `The reference file must be ${PACKAGE_FILES.reference}.`
  if (typeof ref.sha256 !== 'string' || !SHA256_HEX_RE.test(ref.sha256)) return 'The reference needs its SHA-256 (64 hex digits).'
  if (!str(ref.generator, 120)) return 'The reference needs the generator that made it.'
  // An Official item's prompt is the server's locked one: the package's copy is for the record only and may be
  // empty (Evani.Dev's exporter leaves it out without --reference-prompt). A new Community item's prompt is locked
  // from this one, so it has to be a real prompt.
  const promptBad = referencePromptProblem(ref.prompt, raw.area === 'official')
  if (promptBad !== null) return promptBad
  // Evani.Dev's exporter writes null for a field it leaves empty: null is the same as absent.
  if (ref.original != null && ref.original !== PACKAGE_FILES.referenceOriginal) return `The reference’s original must be ${PACKAGE_FILES.referenceOriginal}.`
  if (ref.original_sha256 != null && (typeof ref.original_sha256 !== 'string' || !SHA256_HEX_RE.test(ref.original_sha256))) return 'The original reference’s SHA-256 must be 64 hex digits.'
  const e = raw.engine
  if (!isObj(e) || !str(e.version, 40) || typeof e.commit !== 'string' || !COMMIT_RE.test(e.commit)) return 'commons.json needs the "engine" version and its full 40-digit commit.'
  if (e.base_blobs != null && (!isObj(e.base_blobs) || Object.values(e.base_blobs).some((b) => typeof b !== 'string' || !/^[0-9a-f]{40}$/.test(b)))) return 'The engine’s base_blobs must map paths to 40-digit git blob ids.'
  const code = raw.code ?? null
  if (code !== null) {
    if (!isObj(code) || code.patch !== PACKAGE_FILES.patch) return `The code’s patch must be ${PACKAGE_FILES.patch}.`
    if (!Array.isArray(code.paths) || code.paths.some((p) => typeof p !== 'string' || p.length > 200)) return 'The code needs the list of paths its patch changes.'
    if (typeof code.sha256 !== 'string' || !SHA256_HEX_RE.test(code.sha256)) return 'The code needs its patch’s SHA-256.'
    if (!Number.isInteger(code.bytes) || (code.bytes as number) < 0) return 'The code needs its patch’s size in bytes.'
  }
  const params = raw.params ?? null
  if (params !== null && (!isObj(params) || params.file !== PACKAGE_FILES.params)) return `The params file must be ${PACKAGE_FILES.params}.`
  if (!code && !params) return 'A version needs a patch.diff, a params.json, or both.'
  const r = raw.render
  if (!isObj(r) || r.app !== 'examples/proc-field/apps/proc-field') return 'The render app must be examples/proc-field/apps/proc-field.'
  if (r.size != null && (typeof r.size !== 'string' || !/^[1-9][0-9]{2,3}x[1-9][0-9]{2,3}$/.test(r.size))) return 'The render size must look like 1536x1024.'
  const l = raw.licence
  if (!isObj(l) || l.spdx !== 'MIT') return 'Evani.commons versions are MIT: "licence": {"spdx": "MIT", "author": …, "year": …}.'
  if (!str(l.author, 100) || !Number.isInteger(l.year)) return 'The licence needs its author and year.'
  const pictures = raw.pictures ?? []
  if (!Array.isArray(pictures) || pictures.length > MAX_ROUND_PICTURES * 4 || pictures.some((p) => !isObj(p) || typeof p.file !== 'string' || !ROUND_RE.test(p.file))) return `The pictures must be up to ${MAX_ROUND_PICTURES * 4} entries naming rounds/round<N>.jpg or rounds/round<N>-v<V>.jpg.`
  if (typeof raw.content_hash !== 'string' || !CONTENT_HASH_RE.test(raw.content_hash)) return 'commons.json needs its content_hash ("sha256:" and 64 hex digits).'
  if (raw.staging != null) {
    if (!isObj(raw.staging)) return '"staging" must be an object.'
    const setup = readSceneSetup(raw.staging.setup)
    if (typeof setup === 'string') return `The scene set-up (staging.setup) can’t be used: ${setup}`
  }
  return raw as unknown as CommonsManifest
}

// ---- The patch (Evani.Dev's allow-list and safety rules; both sides run them) ----
// Read strictly and held to a deny-by-default code filter: platform/protocol/commonsPatch.ts (docs/evani-commons.md 2.2
// and 2.5; the independent security review of 10 Dec 2026, N1 and N2).
export { PATCH_PATHS, DEV_SCENE_PREFIX, splitPatch, patchProblems, serverBuildPatch, rustCodeProblem, gitTouchProblem, cargoSectionProblem, cargoChangeProblem, GIT_TOUCH_ARGS, type PatchFile } from './commonsPatch.ts'

// params.json: {"kit.<id>.<name>": finite number}, up to 200 entries.
export function paramsProblem(raw: unknown): string | null {
  if (!isObj(raw)) return 'params.json must be an object of param names and numbers.'
  const keys = Object.keys(raw)
  if (keys.length > 200) return 'params.json can hold up to 200 params.'
  for (const k of keys) {
    if (!/^kit\.[a-z0-9_]+\.[a-z0-9_]+$/.test(k)) return `“${k}” isn’t a param name (kit.<id>.<name>).`
    // The staging (the grey studio sweep or the sky, its floor) and the landform view presets are the server's too
    // (Evani.Dev 84f0be93), and so is an object's own studio (studio_*, Evani.Dev 7a36052b): a version that set them
    // would change how it, and the published version, are shot.
    if (/^kit\.proc_field\.(?:cam_|sun_|subject_off|stats|test_scene|time_|pose|measure|staging|sweep_|view_preset|studio_)/.test(k)) return `“${k}” is one of the server’s camera and light params (or its staging, studio, test scene and probe params); a version can’t set it.`
    const v = raw[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) return `“${k}” must be a number.`
  }
  return null
}

// ---- The scene set-up (commons.json staging.setup; docs/evani-commons.md 2.4) ----
// The owner, 2026-11-14: "the Server is not setting the scene up in the same way, it has a different background and
// different camera angle. this information should come from the submission so the server knows how to setup the scene".
// The maker's tab writes what its own pictures were really shot with; the server's render app sets the scene up from it
// (server/src/commonsSetup.ts). It is data from an uploader: every field is typed and bounded, the names come from short
// fixed lists, and nothing in it is a path, a command, a URL or a feature, so nothing the render worker runs or fetches
// can come from it. Unknown keys are refused, so a later version (v 2) is a new number, never a quiet extension.

export const SCENE_SETUP_VERSION = 1
export type SetupRig = 'orbit' | 'player'
// sweep: the grey studio sweep (an object's studio still); sky: the studio sky over the field (a scene in the open);
// isolated: the neutral attribute staging (plain grey blocks and pillars, Evani.Dev's air effects); skyfield: the sky over a
// thin flat dark strip that only places the horizon (Evani.Dev's sky blocks).
export const SETUP_BACKDROPS = ['sweep', 'sky', 'isolated', 'skyfield'] as const
export type SetupBackdrop = (typeof SETUP_BACKDROPS)[number]
// The maker's own views, by the server's names (for the record: the server still draws its own hidden views).
export const SETUP_VIEWS = ['view0', 'close', 'close2', 'low', 'behind', 'edge', 'light', 'turn', 'step', 'tilt', 'aerial', 'inside'] as const

export interface SceneSetup {
  v: 1
  size: string // the picture the maker shot, e.g. 1536x1024
  camera: {
    rig: SetupRig // orbit: framed on the asset's bounds (an object); player: standing on the ground (a scene)
    yaw_deg: number // where the camera stands round the asset (both rigs)
    pitch_deg: number // orbit: the angle above the asset's centre; player: the look up (+) or down (-) from level
    dist_scale?: number // orbit: distance as a share of the framing distance (1: the asset's bounds fill the frame)
    aim_y?: number // orbit: aim above (+) or below (-) the asset's centre, in bounds radii
    lens_deg?: number // orbit: the vertical field of view
    fov_deg?: number // player: the horizontal field of view
    stand?: number // player: where the player stands, a share of the asset's bounds radius from its centre
    eye_m?: number // player: eye height above the ground, metres
    // What the engine reported for view 0 (for the record and the owner's page): world metres, no roll.
    pose?: { position: [number, number, number]; target: [number, number, number]; up: [number, number, number]; fov_y_deg: number; aspect: number }
  }
  backdrop: { kind: SetupBackdrop; backdrop_grey?: number; floor_grey?: number; warmth?: number }
  light: { sun_yaw_deg: number; sun_pitch_deg: number; exposure?: number }
  views?: string[]
}

// The bounds every number is held to (refused outside them, never clamped).
export const SETUP_RANGES = Object.freeze({
  yaw_deg: [-360, 360],
  orbit_pitch_deg: [-10, 85],
  player_pitch_deg: [-89, 89],
  dist_scale: [0.3, 3],
  aim_y: [-1, 1],
  lens_deg: [10, 90],
  fov_deg: [10, 140],
  stand: [0, 5],
  eye_m: [0.2, 50],
  backdrop_grey: [40, 230],
  floor_grey: [40, 230],
  warmth: [-40, 40],
  sun_yaw_deg: [-360, 360],
  sun_pitch_deg: [1, 89],
  exposure: [0.25, 4],
  pose_coord: [-100000, 100000],
  fov_y_deg: [5, 150],
  aspect: [0.2, 5]
} as const satisfies Record<string, readonly [number, number]>)

const SETUP_KEYS = { top: ['v', 'size', 'camera', 'backdrop', 'light', 'views'], camera: ['rig', 'yaw_deg', 'pitch_deg', 'dist_scale', 'aim_y', 'lens_deg', 'fov_deg', 'stand', 'eye_m', 'pose'], pose: ['position', 'target', 'up', 'fov_y_deg', 'aspect'], backdrop: ['kind', 'backdrop_grey', 'floor_grey', 'warmth'], light: ['sun_yaw_deg', 'sun_pitch_deg', 'exposure'] } as const

// A shot size the server renders: each side 256 to 2048 px and even, at most 1536 x 1536 px in all.
export function setupSizeProblem(size: unknown): string | null {
  const m = typeof size === 'string' ? /^([1-9][0-9]{2,3})x([1-9][0-9]{2,3})$/.exec(size) : null
  if (!m) return 'its size must look like 1536x1024.'
  const [w, h] = [Number(m[1]), Number(m[2])]
  if (w < 256 || h < 256 || w > 2048 || h > 2048 || w % 2 || h % 2 || w * h > 1536 * 1536) return `its size ${size} is outside the server’s shots (even sides of 256 to 2048 px, at most 1536 x 1536 px).`
  return null
}

// The set-up, null when there is none, or the first problem in plain words.
export function readSceneSetup(raw: unknown): SceneSetup | null | string {
  if (raw == null) return null
  if (!isObj(raw)) return 'it must be an object.'
  const extra = (o: Record<string, unknown>, keys: readonly string[], where: string): string | null => {
    const k = Object.keys(o).find((x) => !keys.includes(x))
    return k === undefined ? null : `${where} has no field “${k.slice(0, 40)}”.`
  }
  const num = (o: Record<string, unknown>, k: string, range: keyof typeof SETUP_RANGES, where: string, required: boolean): string | null => {
    const v = o[k]
    if (v === undefined) return required ? `${where} needs ${k}.` : null
    const [lo, hi] = SETUP_RANGES[range]
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${where}’s ${k} must be a number.`
    return v < lo || v > hi ? `${where}’s ${k} is ${v}, outside ${lo} to ${hi}.` : null
  }
  const first = (...xs: (string | null)[]) => xs.find((x) => x !== null) ?? null
  const top = extra(raw, SETUP_KEYS.top, 'the set-up')
  if (top) return top
  if (raw.v !== SCENE_SETUP_VERSION) return `its version must be ${SCENE_SETUP_VERSION} (v).`
  const sizeWhy = setupSizeProblem(raw.size)
  if (sizeWhy) return sizeWhy
  const c = raw.camera
  if (!isObj(c)) return 'it needs its camera.'
  const cx = extra(c, SETUP_KEYS.camera, 'the camera')
  if (cx) return cx
  if (c.rig !== 'orbit' && c.rig !== 'player') return 'the camera’s rig must be "orbit" or "player".'
  const orbit = c.rig === 'orbit'
  const only = orbit ? ['fov_deg', 'stand', 'eye_m'] : ['dist_scale', 'aim_y', 'lens_deg']
  const wrongRig = only.find((k) => c[k] !== undefined)
  if (wrongRig) return `the camera’s ${wrongRig} belongs to the ${orbit ? 'player' : 'orbit'} rig, not the ${c.rig} rig.`
  const camWhy = first(
    num(c, 'yaw_deg', 'yaw_deg', 'the camera', true),
    num(c, 'pitch_deg', orbit ? 'orbit_pitch_deg' : 'player_pitch_deg', 'the camera', true),
    num(c, 'dist_scale', 'dist_scale', 'the camera', false),
    num(c, 'aim_y', 'aim_y', 'the camera', false),
    num(c, 'lens_deg', 'lens_deg', 'the camera', false),
    num(c, 'fov_deg', 'fov_deg', 'the camera', false),
    num(c, 'stand', 'stand', 'the camera', false),
    num(c, 'eye_m', 'eye_m', 'the camera', false)
  )
  if (camWhy) return camWhy
  if (c.pose !== undefined) {
    const p = c.pose
    if (!isObj(p)) return 'the camera’s pose must be an object.'
    const px = extra(p, SETUP_KEYS.pose, 'the camera’s pose')
    if (px) return px
    const vec = (k: 'position' | 'target' | 'up'): string | null => {
      const a = p[k]
      if (!Array.isArray(a) || a.length !== 3 || a.some((x) => typeof x !== 'number' || !Number.isFinite(x))) return `the pose’s ${k} must be three numbers.`
      const [lo, hi] = SETUP_RANGES.pose_coord
      return a.some((x) => (x as number) < lo || (x as number) > hi) ? `the pose’s ${k} is outside ${lo} to ${hi} metres.` : null
    }
    const vw = first(vec('position'), vec('target'), vec('up'), num(p, 'fov_y_deg', 'fov_y_deg', 'the pose', true), num(p, 'aspect', 'aspect', 'the pose', true))
    if (vw) return vw
    const [pos, tgt, up] = [p.position, p.target, p.up] as [number, number, number][]
    if (Math.hypot(tgt[0] - pos[0], tgt[1] - pos[1], tgt[2] - pos[2]) < 1e-3) return 'the pose’s position and target are the same point.'
    const len = Math.hypot(...up)
    if (len < 0.9 || len > 1.1 || up[1] / len < 0.98) return 'the pose’s up must point straight up (the engine’s cameras never roll).'
    const [w, h] = (raw.size as string).split('x').map(Number)
    if (Math.abs((p.aspect as number) / (w / h) - 1) > 0.02) return `the pose’s aspect ${p.aspect} isn’t the shape of its size ${raw.size}.`
  }
  const b = raw.backdrop
  if (!isObj(b)) return 'it needs its backdrop.'
  const bx = extra(b, SETUP_KEYS.backdrop, 'the backdrop')
  if (bx) return bx
  if (!SETUP_BACKDROPS.includes(b.kind as SetupBackdrop)) return `the backdrop’s kind must be one of ${SETUP_BACKDROPS.join(', ')}.`
  const greys = ['backdrop_grey', 'floor_grey', 'warmth'].filter((k) => b[k] !== undefined)
  if (greys.length && b.kind !== 'sweep') return `the backdrop’s ${greys[0]} is only for the grey studio sweep.`
  if ((b.backdrop_grey === undefined) !== (b.floor_grey === undefined)) return 'the sweep’s backdrop_grey and floor_grey go together.'
  if (b.warmth !== undefined && b.backdrop_grey === undefined) return 'the sweep’s warmth needs its backdrop_grey and floor_grey.'
  const bw = first(num(b, 'backdrop_grey', 'backdrop_grey', 'the backdrop', false), num(b, 'floor_grey', 'floor_grey', 'the backdrop', false), num(b, 'warmth', 'warmth', 'the backdrop', false))
  if (bw) return bw
  const l = raw.light
  if (!isObj(l)) return 'it needs its light.'
  const lx = extra(l, SETUP_KEYS.light, 'the light')
  if (lx) return lx
  const lw = first(num(l, 'sun_yaw_deg', 'sun_yaw_deg', 'the light', true), num(l, 'sun_pitch_deg', 'sun_pitch_deg', 'the light', true), num(l, 'exposure', 'exposure', 'the light', false))
  if (lw) return lw
  if (raw.views !== undefined) {
    if (!Array.isArray(raw.views) || raw.views.length > SETUP_VIEWS.length || raw.views.some((x) => !(SETUP_VIEWS as readonly unknown[]).includes(x))) return `its views must be names from: ${SETUP_VIEWS.join(', ')}.`
    if (new Set(raw.views).size !== raw.views.length) return 'its views name one view twice.'
  }
  return raw as unknown as SceneSetup
}

// The set-up a manifest carries (already checked by readCommonsManifest), or null.
export function setupOf(m: Pick<CommonsManifest, 'staging'> | null | undefined): SceneSetup | null {
  const s = readSceneSetup(m?.staging?.setup)
  return typeof s === 'string' ? null : s
}

// ---- Every static check on a package's files ----

export interface CheckedPackage {
  manifest: CommonsManifest
  contentHash: string
  files: ZipFile[]
  problems: string[]
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function readJsonFile(f: ZipFile | undefined, what: string): unknown {
  if (!f) throw new Error(`The package has no ${what}.`)
  try {
    return JSON.parse(utf8.decode(f.body).replace(/^﻿/, ''))
  } catch {
    throw new Error(`${what} isn’t valid JSON.`)
  }
}

export const LOCAL_ONLY_REFUSAL = 'This package was packed for Load in Evani.dev only (local_only, not certified), so it is never sent. Nothing was sent.'

// The checks that need only the files (the server adds the reference and the account's limits).
export function checkCommonsFiles(files: ZipFile[], expect?: { asset?: string; style?: string; area?: CommonsArea }): CheckedPackage | string {
  const by = new Map(files.map((f) => [f.path, f]))
  let raw: unknown
  try {
    raw = readJsonFile(by.get(PACKAGE_FILES.manifest), PACKAGE_FILES.manifest)
  } catch (e) {
    return (e as Error).message
  }
  // A pack made for Load in Evani.dev only (Evani.Dev's `commons export --local-only`, 2026-11-21) skips certification and is
  // marked local_only: it is never sent, whatever path tries (Share, auto-send, its dry run, the submit tool, the server).
  // Any value but absent or false counts (a "true" string or a 1 is never read as "fine to send").
  if (raw && typeof raw === 'object') {
    const lo = (raw as { local_only?: unknown }).local_only
    if (lo !== undefined && lo !== null && lo !== false) return LOCAL_ONLY_REFUSAL
  }
  const m = readCommonsManifest(raw)
  if (typeof m === 'string') return m
  if (expect?.asset && m.asset.key !== expect.asset) return `The package is for ${m.asset.key}, not ${expect.asset}.`
  if (expect?.style && m.asset.style !== expect.style) return `The package is in the ${m.asset.style} style, not ${expect.style}.`
  if (expect?.area && m.area !== expect.area) return `The package says it is for the ${m.area} area, not ${expect.area}.`
  const problems: string[] = []
  const contentHash = contentHashOf(files)
  if (contentHash !== m.content_hash) problems.push('The package’s files don’t match its content hash: something changed after it was made.')
  // reference.jpg is the maker's small preview; reference.sha256 names the item's reference (the server's
  // file for an existing item, reference-original.png for a new Community item: section 2.3).
  if (!by.get(PACKAGE_FILES.reference)) problems.push('The package has no reference.jpg.')
  if (!by.get(PACKAGE_FILES.licence)) problems.push('The package has no LICENSE (MIT, with the author).')
  else if (!/MIT License|Permission is hereby granted, free of charge/i.test(by.get(PACKAGE_FILES.licence)!.body.toString('utf8'))) problems.push('The LICENSE must be the MIT licence.')
  problems.push(...codeProblems(m, files, by))
  if (m.params) {
    try {
      const why = paramsProblem(readJsonFile(by.get(PACKAGE_FILES.params), PACKAGE_FILES.params))
      if (why) problems.push(why)
    } catch (e) {
      problems.push((e as Error).message)
    }
  }
  for (const p of m.pictures) if (!by.get(p.file)) problems.push(`commons.json names ${p.file}, which the package doesn’t have.`)
  if (m.reference.original && !by.get(PACKAGE_FILES.referenceOriginal)) problems.push('commons.json names reference-original.png, which the package doesn’t have.')
  const orig = by.get(PACKAGE_FILES.referenceOriginal)
  if (orig && sha256Hex(orig.body) !== (m.reference.original_sha256 ?? m.reference.sha256)) problems.push('reference-original.png doesn’t match its SHA-256 in commons.json.')
  return { manifest: m, contentHash, files, problems }
}

// The package's code, as every path that builds it, loads it or sends it holds it (docs/evani-commons.md 2.5): every file
// one a package may hold, patch.diff exactly the one commons.json names (its SHA-256 and size), read strictly and held to
// the code rules (patchProblems), the files it changes exactly the code.paths commons.json lists (codeChangeProblem), and
// each code/base copy text, of a file the patch changes. Every reason, or [] when its code may be built.
function codeProblems(m: CommonsManifest, files: readonly ZipFile[], by: Map<string, ZipFile>): string[] {
  const problems: string[] = []
  for (const f of files) {
    const bad = commonsPathProblem(f.path)
    if (bad) problems.push(bad)
  }
  const patch = by.get(PACKAGE_FILES.patch)
  let patchText: string | null = null
  if (patch) {
    try {
      patchText = utf8.decode(patch.body)
    } catch {
      problems.push('patch.diff must be UTF-8 text.')
    }
  }
  if (m.code) {
    if (!patch) problems.push('commons.json names a patch.diff the package doesn’t have.')
    else {
      if (sha256Hex(patch.body) !== m.code.sha256 || patch.body.length !== m.code.bytes) problems.push('patch.diff doesn’t match the SHA-256 and size commons.json gives for it.')
      // A Cargo.toml hunk that shows no section of its own is read in the section its base copy gives, where that copy
      // matches the hunk (cargoSectionProblem); every build path still holds the engine's own copy to cargoChangeProblem.
      const baseOf = (p: string): string | null => {
        const base = by.get(`${CODE_BASE_PREFIX}${p}`)
        return base ? base.body.toString('utf8') : null
      }
      if (patchText) problems.push(...patchProblems(patchText, baseOf))
    }
  } else if (patch) problems.push('The package has a patch.diff that commons.json doesn’t name.')
  const noChange = codeChangeProblem(m, patchText)
  if (noChange) problems.push(noChange)
  let changed: Set<string> | null = null
  try {
    changed = new Set(splitPatch(patchText ?? '').map((f) => f.path))
  } catch {
    // reported above
  }
  for (const f of files) {
    if (!f.path.startsWith(CODE_BASE_PREFIX)) continue
    try {
      utf8.decode(f.body)
    } catch {
      problems.push(`${f.path} must be text (UTF-8).`)
    }
    if (changed !== null && !changed.has(f.path.slice(CODE_BASE_PREFIX.length))) problems.push(`The package has ${f.path}, a base copy of a file its patch doesn’t change.`)
  }
  return [...new Set(problems)]
}

// The code checks alone, for a path that builds or loads a package without sending it (Load in Evani.dev, the fold of a
// live version, the free-fly check, the re-pack): the rules checkCommonsFiles holds a package's code to, with none of its
// sending rules (a pack made for Load in Evani.dev only, local_only, is loaded, never sent). Every reason in plain words,
// or [] when its code may be built.
export function packageCodeProblems(files: readonly ZipFile[]): string[] {
  const by = new Map(files.map((f) => [f.path, f]))
  let raw: unknown
  try {
    raw = readJsonFile(by.get(PACKAGE_FILES.manifest), PACKAGE_FILES.manifest)
  } catch (e) {
    return [(e as Error).message]
  }
  const m = readCommonsManifest(raw)
  if (typeof m === 'string') return [m]
  return codeProblems(m, files, by)
}

// Does the package change any code the library can take? (Evani.Dev, 2026-11-19: the importer needs a patch whose files are
// the ones commons.json lists; a version with an empty patch and no `code.folded` changes nothing, even with a params.json,
// because neither `commons import` nor `library build` applies params.) One plain reason, or null when it is usable.
// Used at upload (a refusal) and by the library builder (the version is held back instead of stopping the build).
export function codeChangeProblem(m: Pick<CommonsManifest, 'code'>, patchText: string | null): string | null {
  let files: PatchFile[] = []
  try {
    files = patchText ? splitPatch(patchText) : []
  } catch {
    return null // not a git diff: patchProblems already says so
  }
  const f = m.code?.folded
  const folded = Array.isArray(f) ? f.length > 0 : f && typeof f === 'object' ? Object.keys(f).length > 0 : !!f
  const listed = m.code?.paths ?? []
  if (!files.length) {
    if (folded) return null
    if (!listed.length) return 'This version changes no code: its patch.diff is empty and nothing was folded in, so there is nothing to add to the library. Send a round that changes the asset’s code.'
    return `commons.json lists the code paths ${listed.slice(0, 3).join(', ')}, but patch.diff changes no files. Export the version again.`
  }
  const inPatch = new Set(files.map((x) => x.path))
  const renamedFrom = new Set(files.map((x) => x.oldPath))
  const missing = files.filter((x) => !listed.includes(x.path)).map((x) => x.path)
  const extra = listed.filter((p) => !inPatch.has(p) && !renamedFrom.has(p))
  if (!missing.length && !extra.length) return null
  const names = (l: string[]) => l.slice(0, 3).join(', ') + (l.length > 3 ? ` and ${l.length - 3} more` : '')
  return `The files in patch.diff don’t match the code paths commons.json lists${missing.length ? `: patch.diff changes ${names(missing)}, which commons.json doesn’t list` : ''}${extra.length ? `${missing.length ? ';' : ':'} commons.json lists ${names(extra)}, which patch.diff doesn’t change` : ''}. Export the version again.`
}

// ---- The server check's verdict ----

// What the check worker measured on the server's own build and renders (one set per version).
export interface RenderMeasures {
  stats: { triangles: number; vertices: number; bbox_min: number[]; bbox_max: number[] } | null // the build's mesh stats (asset-shoot --stats)
  coverage: number // view 0: the asset's share of the picture (0..1)
  spread: number // view 0: the asset's luminance spread (standard deviation, 0..1)
  edgeOnArea: number // the edge-on view's asset area / view 0's
  lightSwap: number // mean absolute shading change over the asset when the sun moved (0..1)
  views: number // how many views rendered
  // A behaviour item (4.4): the share of pixels that change between the four frames of the test scene (0..1),
  // and what the render app's own probes measured, by spec id (the server checks them against the item's spec).
  motion?: number
  measured?: Record<string, number>
  // What the render app at the version's engine commit could do (4.4): false = the server used its closest
  // approximation (the orbit camera, the field without its test scene, no probes), and the reviewer is told.
  capabilities?: RenderCapabilities
  // View 0: the share of the frame's edge that is the asset (0..1). With a submitted scene set-up an object must stay in
  // frame (geometryProblems, MAX_SETUP_BORDER). Absent on measures from before it.
  border?: number
  // How the server waited before its pictures (docs/evani-commons.md 4.2, "Ready to shoot"): on the engine's own ready
  // signal, or the fixed wait for a render app from before it. Absent on measures from before 2026-11-15.
  ready?: ShootWaits
}

// The wait record of one version's shoot (the worker's ready-to-shoot path; commonsWorker.ts shootWaitsOf).
export interface ShootWaits {
  signal: boolean // waited on window.__engine.readyToShoot() before every picture (Evani.Dev d308c38f on)
  warm_ms: number // the wait after the page loaded (with the signal only a minimum)
  tries: number // shoots taken: more than 1 when a picture missed its staging and was shot again on a fresh page
  // Per picture (the shoot's file name without .png, e.g. view0, view0-off), from the shoot's shot-state.json: the
  // seconds the engine took to say the picture was final, and the staging it said it drew (sweep, sky, ...).
  shots?: Record<string, { waited_s: number; staging?: string }>
}

// A worker's wait record as the server keeps it: only these fields, bounded (40 pictures, waits 0 to 3600 s, a staging
// word of plain letters); anything else is dropped, and a record without its three plain fields is none.
export function readShootWaits(raw: unknown): ShootWaits | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined)
  const warm = num(r.warm_ms, 0, 600_000)
  const tries = num(r.tries, 1, 10)
  if (typeof r.signal !== 'boolean' || warm === undefined || tries === undefined) return undefined
  const shots: Record<string, { waited_s: number; staging?: string }> = {}
  if (r.shots && typeof r.shots === 'object' && !Array.isArray(r.shots))
    for (const [k, v] of Object.entries(r.shots as Record<string, unknown>).slice(0, 40)) {
      const s = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
      const waited = num(s.waited_s, 0, 3600)
      if (!/^[a-z0-9-]{2,40}$/.test(k) || waited === undefined) continue
      shots[k] = { waited_s: Math.round(waited * 10) / 10, ...(typeof s.staging === 'string' && /^[a-z-]{1,20}$/.test(s.staging) ? { staging: s.staging } : {}) }
    }
  return { signal: r.signal, warm_ms: Math.round(warm), tries: Math.round(tries), ...(Object.keys(shots).length ? { shots } : {}) }
}

export interface RenderCapabilities {
  player: boolean // the player camera (cam_free 2)
  testScene: boolean // the behaviour test scenes and the fixed sim time
  measure: boolean // the probes (evani-field-measure)
  // The object staging switch (kit.proc_field.staging, Evani.Dev 84f0be93 on): an object's views on the grey studio
  // sweep its reference is made on; without it, the studio sky. Absent on records made before it: no.
  staging?: boolean
  // The per-object studio and the camera's aim and lens (kit.proc_field.studio_backdrop, cam_aim_y, cam_lens_deg; Evani.Dev
  // 7a36052b on): an object shot on its reference's own studio. Absent: no (server/src/commonsStudio.ts studioRedo).
  studio?: boolean
  // A submitted scene set-up's staging and exposure (kit.proc_field.stage_set: 1 the neutral attribute staging, 2 the
  // sky field strip; kit.proc_field.exposure). Absent: no (server/src/commonsSetup.ts setupNeedsMissing).
  stageSet?: boolean
  exposure?: boolean
}

// ---- Reference kinds (Evani.Dev's catalog/procedural/ref_classes.json; docs/evani-commons.md 4.4) ----
// Every library asset has one: an object is judged as a studio still; a scene (sky, weather, terrain, water,
// roads) from the player's camera in context; a behaviour (wind, currents, rigs, morphs) by its effect on a
// standard test scene plus measured checks. A big landform's reference can have two views in one picture
// (the overview on the left, the inside view on the right): both are rendered and scored as ONE picture.

export type { RefClass } from './commonsBudget.ts'
export const REF_CLASSES: readonly RefClass[] = ['object', 'scene', 'behaviour']
export const MIN_MOTION = 0.002 // a behaviour's four frames: at least this share of the pixels changes

export interface BehaviourCheck {
  id: string // e.g. grass_sway_hz
  what: string
  range: [number, number]
  unit: string
  how?: string
}

export interface SceneFraming {
  fov: number // horizontal field of view, degrees
  horizon: number // where the horizon sits, as a share of the frame's height from the bottom (0.5 = level)
  pitch: number // the camera's pitch, degrees (+ up), solved from fov, horizon and the render size
  eye: number // eye height above the ground, metres
  show?: string
  time?: string
}

// What the server holds per item (seeded from Evani.Dev's catalogue; a new Community item: from its package).
export interface KindRules {
  refClass: RefClass // what the asset is
  framing: RefClass // what its reference shows; a scene asset whose reference is still a studio still is shot as an object until the owner replaces it
  views: 1 | 2 // 2: overview | inside, side by side in one picture
  needsNewReference?: boolean // the reference was made with the studio wording for a scene or behaviour asset
  scene?: SceneFraming
  behaviour?: { testScene: string; testSceneWords?: string; cues?: string; spec: BehaviourCheck[] }
  review?: string[] // the class's reviewer criteria (ref_classes.json classes.<class>.review)
}

// The test scenes the render app stages (kit.proc_field.test_scene), by ref_classes.json's name.
export const TEST_SCENES: Record<string, number> = { 'wind-field': 1, 'current-channel': 2, 'pose-set': 3, 'expression-set': 4 }
// The motion of a pose or expression set is one pose per frame (kit.proc_field.pose), not sim time.
export const POSE_SCENES = new Set(['pose-set', 'expression-set'])
export const PLAYER_EYE_M = 1.7
const STUDIO_MARKERS = /studio photo of|neutral grey backdrop|studio-photo-/i

// Where a reference's horizon sits, from ref_classes.json's words ("on the upper third", "along the bottom fifth",
// "near the middle", "below the frame: the camera looks up at about 45 degrees"): a share of the frame's height
// from the bottom. Returns { pitch } instead when the words give the camera's pitch.
export function horizonOf(words: string): { horizon: number } | { pitch: number } {
  const w = words.toLowerCase()
  const up = /looks? up at (?:about )?(\d+(?:\.\d+)?)\s*deg/.exec(w)
  if (up) return { pitch: Number(up[1]) }
  const down = /looks? down at (?:about )?(\d+(?:\.\d+)?)\s*deg/.exec(w)
  if (down) return { pitch: -Number(down[1]) }
  const n = /(\d+(?:\.\d+)?)\s*%/.exec(w)
  if (n) return { horizon: Math.min(0.98, Math.max(0.02, Number(n[1]) / 100)) }
  const parts: [RegExp, number][] = [
    [/bottom (?:tenth|10th)/, 0.1],
    [/bottom (?:eighth|8th)/, 0.125],
    [/bottom (?:seventh|7th)/, 0.14],
    [/bottom (?:sixth|6th)/, 0.167],
    [/bottom (?:fifth|5th)/, 0.2],
    [/bottom quarter/, 0.25],
    [/bottom third|lower third/, 0.33],
    [/upper third|top third/, 0.667],
    [/upper quarter|top quarter/, 0.75],
    [/near the top|top fifth/, 0.85],
    [/middle|centre|center|level/, 0.5]
  ]
  for (const [re, h] of parts) if (re.test(w)) return { horizon: h }
  return { horizon: 0.5 }
}

// Where a scene's reference shows the sun (2026-11-13, the owner's card: "Fix the website first"): only when its words
// show the sun in the picture ("the sun as a small bright disc…") and give its height ("the sun about 8 degrees above the
// horizon"). Then view 0's sun is put there, in front of the player, as in the reference; otherwise null and the server's
// own sun stays (to the side, 35 degrees up). A sky item whose subject is the sun disc was shot with the sun out of frame.
const SUN_HEIGHT_RE = /\bsun\b[^.;]*?\b(\d{1,2}(?:\.\d+)?)\s*deg(?:rees?)?\s+above the horizon/i
export function sceneSun(sc: Pick<SceneFraming, 'show' | 'time'> | null | undefined): { pitch: number } | null {
  if (!sc || !/\bthe sun\b/i.test(sc.show ?? '')) return null
  const m = SUN_HEIGHT_RE.exec(sc.time ?? '') ?? SUN_HEIGHT_RE.exec(sc.show ?? '')
  const deg = m ? Number(m[1]) : NaN
  return Number.isFinite(deg) && deg >= 1 && deg <= 89 ? { pitch: deg } : null
}

// The pitch (degrees, + up) that puts the horizon of a flat world at `horizon` (share from the bottom) for a
// level-standing camera with this horizontal fov and frame aspect (width / height).
export function pitchForHorizon(fovH: number, aspect: number, horizon: number): number {
  const tanV = Math.tan((fovH * Math.PI) / 360) / Math.max(0.1, aspect)
  // The horizon sits (2h - 1) of the half-height above the centre when the camera pitches down by atan((2h-1)·tanV).
  return -Math.round(((Math.atan((2 * horizon - 1) * tanV) * 180) / Math.PI) * 10) / 10 || 0 // never -0
}

// Where a flat world's horizon sits (share from the bottom, 0..1: 1 at or above the top edge, no sky) for a camera
// pitched `pitch` degrees: pitchForHorizon the other way round.
export function horizonForPitch(fovH: number, aspect: number, pitch: number): number {
  const tanV = Math.tan((fovH * Math.PI) / 360) / Math.max(0.1, aspect)
  const h = (1 - Math.tan((pitch * Math.PI) / 180) / tanV) / 2
  return Math.round(Math.min(1, Math.max(0, h)) * 1000) / 1000
}

// The player camera's framing as an item's locked prompt states it (2026-11-14: one source for the tilt). The prompt is
// the words its reference picture was made from, so where it says them they win over the catalogue's category words:
// its player-camera clause ("Camera at a standing player's eye height (1.7 m) on the ground, tilted up about 17 degrees,
// 75 degree horizontal field of view, horizon low in the frame, about 14% up from the bottom"; a two-view prompt's
// overview clause, "looking down at about 45 degrees", is never read). The horizon by its stated share ("about 14% up
// from the bottom"), refined by named words that agree with it ("on the upper third"), or by the words alone ("along
// the bottom tenth"); a tilt only when the clause gives no horizon ("pitched down about 20 degrees").
export function promptFraming(prompt: string): { fov?: number; horizon?: number; pitch?: number } {
  const all = [...prompt.matchAll(/standing player[’']s eye height/gi)]
  if (!all.length) return {}
  const rest = prompt.slice(all[all.length - 1].index)
  const end = rest.search(/[:;]|\.\s/)
  const clause = (end > 0 ? rest.slice(0, end) : rest).toLowerCase()
  const out: { fov?: number; horizon?: number; pitch?: number } = {}
  const fov = /(\d{2,3})[ -]degrees? horizontal field of view/.exec(clause)
  if (fov && Number(fov[1]) >= 20 && Number(fov[1]) <= 150) out.fov = Number(fov[1])
  const at = clause.search(/\bhorizon\b/)
  if (at >= 0) {
    const words = clause.slice(at + 'horizon'.length)
    const byWords = /bottom (?:tenth|10th|eighth|8th|seventh|7th|sixth|6th|fifth|5th|quarter|third)|lower third|upper (?:third|quarter)|top (?:third|quarter|fifth)|near the top|middle|centre|center/.exec(words)
    const share = /(\d{1,2}(?:\.\d+)?)\s*%\s*up from the bottom/.exec(words)
    // The stated share wins ("a little above the middle, about 56% up": 0.56); a named fraction only refines a share it
    // agrees with ("on the upper third, about 67%": 0.667), or stands alone when no share is given.
    const fromWords = byWords ? (horizonOf(byWords[0]) as { horizon: number }).horizon : undefined
    const fromShare = share ? Math.min(0.98, Math.max(0.02, Number(share[1]) / 100)) : undefined
    out.horizon = fromShare !== undefined && (fromWords === undefined || Math.abs(fromWords - fromShare) > 0.01) ? fromShare : fromWords
  }
  if (out.horizon === undefined) {
    const tilt = /(?:tilted|pitched|looks?|looking) (up|down) (?:at )?(?:about )?(\d{1,2}(?:\.\d+)?)\s*deg/.exec(clause)
    if (tilt) out.pitch = (tilt[1] === 'up' ? 1 : -1) * Number(tilt[2])
    else if (at < 0 && /\blevel\b/.test(clause)) out.pitch = 0 // "level" with a horizon it can't read: the catalogue decides
  }
  return out
}

export const aspectOf = (size: string): number => {
  const [w, h] = size.split('x').map(Number)
  return w > 0 && h > 0 ? w / h : 1.5
}

// The rules for one asset, from Evani.Dev's catalogue rows (library.json ref_class; ref_classes.json's class,
// category and asset entries). `prompt` is the item's locked reference prompt: a studio-worded one on a scene or
// behaviour asset means its reference is still a studio still (ref_classes.json "flag").
export function kindRulesOf(o: {
  refClass?: string | null
  views?: number | null
  prompt?: string
  referenceFile?: string
  size?: string
  classEntry?: { review?: unknown } | null
  categoryEntry?: { camera?: { fov?: unknown; horizon?: unknown }; show?: unknown; time?: unknown } | null
  assetEntry?: { camera?: { fov?: unknown; horizon?: unknown }; show?: unknown; time?: unknown; test_scene?: unknown; cues?: unknown; spec?: unknown } | null
  testScenes?: Record<string, unknown> | null
}): KindRules {
  const refClass: RefClass = REF_CLASSES.includes(o.refClass as RefClass) ? (o.refClass as RefClass) : 'object'
  const studio = refClass !== 'object' && (STUDIO_MARKERS.test(o.prompt ?? '') || STUDIO_MARKERS.test(o.referenceFile ?? ''))
  const framing: RefClass = studio ? 'object' : refClass
  const views: 1 | 2 = o.views === 2 && framing === 'scene' ? 2 : 1
  const review = Array.isArray(o.classEntry?.review) ? (o.classEntry!.review as unknown[]).filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 400)).slice(0, 8) : undefined
  // A studio still of a scene or behaviour asset is judged as the object it shows: the class's criteria don't apply.
  const out: KindRules = { refClass, framing, views, ...(studio ? { needsNewReference: true } : {}), ...(review?.length && !studio ? { review } : {}) }
  if (refClass === 'scene') {
    // The locked prompt's own camera words first (promptFraming), then the catalogue's asset and category words; the
    // tilt for the reference picture's real shape (`size`: give the item's own; two views share it side by side).
    const cam = { ...(o.categoryEntry?.camera ?? {}), ...(o.assetEntry?.camera ?? {}) }
    const said = promptFraming(o.prompt ?? '')
    const fov = said.fov ?? (Number.isFinite(Number(cam.fov)) && Number(cam.fov) >= 20 && Number(cam.fov) <= 150 ? Number(cam.fov) : 60)
    const h: { horizon: number } | { pitch: number } = said.horizon !== undefined ? { horizon: said.horizon } : said.pitch !== undefined ? { pitch: said.pitch } : horizonOf(typeof cam.horizon === 'string' ? cam.horizon : '')
    const aspect = aspectOf(o.size ?? '1536x1024') / views
    const pitch = 'pitch' in h ? h.pitch : pitchForHorizon(fov, aspect, h.horizon)
    const horizon = 'horizon' in h ? h.horizon : horizonForPitch(fov, aspect, pitch)
    const words = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 400) : undefined)
    const show = words(o.assetEntry?.show) ?? words(o.categoryEntry?.show)
    const time = words(o.assetEntry?.time) ?? words(o.categoryEntry?.time)
    out.scene = { fov, horizon, pitch, eye: PLAYER_EYE_M, ...(show ? { show } : {}), ...(time ? { time } : {}) }
  }
  if (refClass === 'behaviour') {
    const a = o.assetEntry ?? {}
    const testScene = typeof a.test_scene === 'string' && a.test_scene in TEST_SCENES ? a.test_scene : 'wind-field'
    const spec = (Array.isArray(a.spec) ? a.spec : [])
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
      .map((s) => ({ id: String(s.id ?? ''), what: String(s.what ?? '').slice(0, 200), range: [Number((s.range as unknown[])?.[0]), Number((s.range as unknown[])?.[1])] as [number, number], unit: String(s.unit ?? '').slice(0, 20), ...(typeof s.how === 'string' ? { how: s.how.slice(0, 300) } : {}) }))
      .filter((s) => /^[a-z0-9_]{2,60}$/.test(s.id) && s.range.every(Number.isFinite) && s.range[0] <= s.range[1])
      .slice(0, 24)
    const tsw = o.testScenes?.[testScene]
    out.behaviour = { testScene, ...(typeof tsw === 'string' ? { testSceneWords: tsw.slice(0, 400) } : {}), ...(typeof a.cues === 'string' ? { cues: a.cues.slice(0, 400) } : {}), spec }
  }
  return out
}

// Only the parts the server uses, checked: a seed file or a stored item record could be anything.
export function readKindRules(raw: unknown): KindRules | null {
  if (!isObj(raw) || !REF_CLASSES.includes(raw.refClass as RefClass)) return null
  const framing = REF_CLASSES.includes(raw.framing as RefClass) ? (raw.framing as RefClass) : (raw.refClass as RefClass)
  const out: KindRules = { refClass: raw.refClass as RefClass, framing, views: raw.views === 2 && framing === 'scene' ? 2 : 1 }
  if (raw.needsNewReference === true) out.needsNewReference = true
  if (Array.isArray(raw.review)) out.review = raw.review.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 400)).slice(0, 8)
  const s = raw.scene
  if (isObj(s)) {
    const n = (x: unknown, lo: number, hi: number, d: number) => (typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : d)
    out.scene = { fov: n(s.fov, 20, 150, 60), horizon: n(s.horizon, 0, 1, 0.5), pitch: n(s.pitch, -80, 80, 0), eye: n(s.eye, 0.2, 50, PLAYER_EYE_M), ...(typeof s.show === 'string' ? { show: s.show.slice(0, 400) } : {}), ...(typeof s.time === 'string' ? { time: s.time.slice(0, 400) } : {}) }
  }
  const b = raw.behaviour
  if (isObj(b) && typeof b.testScene === 'string' && b.testScene in TEST_SCENES) {
    const spec = (Array.isArray(b.spec) ? b.spec : [])
      .filter((x): x is Record<string, unknown> => isObj(x))
      .map((x) => ({ id: String(x.id ?? ''), what: String(x.what ?? '').slice(0, 200), range: [Number((x.range as unknown[])?.[0]), Number((x.range as unknown[])?.[1])] as [number, number], unit: String(x.unit ?? '').slice(0, 20), ...(typeof x.how === 'string' ? { how: x.how.slice(0, 300) } : {}) }))
      .filter((x) => /^[a-z0-9_]{2,60}$/.test(x.id) && x.range.every(Number.isFinite) && x.range[0] <= x.range[1])
      .slice(0, 24)
    out.behaviour = { testScene: b.testScene, ...(typeof b.testSceneWords === 'string' ? { testSceneWords: b.testSceneWords.slice(0, 400) } : {}), ...(typeof b.cues === 'string' ? { cues: b.cues.slice(0, 400) } : {}), spec }
  }
  return out
}

export const OBJECT_RULES: KindRules = { refClass: 'object', framing: 'object', views: 1 }

export { catalogueRefClassOf } from './commonsBudget.ts'

// A new Community item's rules: its package's ref_class (or its category's default) and the category's framing. A
// behaviour needs its measured checks from the catalogue, which a package can't set: refused (null) before the check.
export function communityKindRules(o: { refClass?: RefClass | null; views?: number | null; category: string; prompt: string; size?: string }): KindRules | null {
  const scene = CATEGORY_SCENES[o.category]
  const refClass: RefClass = o.refClass ?? (scene ? 'scene' : 'object')
  if (refClass === 'behaviour') return null
  return kindRulesOf({ refClass, views: o.views, prompt: o.prompt, size: o.size, categoryEntry: refClass === 'scene' ? { camera: scene ?? { fov: 60, horizon: 'on the upper third' } } : null })
}

// One behaviour spec line against what the server's own build measured.
export interface CheckResult {
  id: string
  what: string
  range: [number, number]
  unit: string
  value: number | null // null: the render app measured nothing for it
  pass: boolean
}

export function checkSpec(spec: readonly BehaviourCheck[], measured: Record<string, number> | undefined): CheckResult[] {
  return spec.map((s) => {
    const v = measured?.[s.id]
    const value = typeof v === 'number' && Number.isFinite(v) ? v : null
    return { id: s.id, what: s.what, range: s.range, unit: s.unit, value, pass: value !== null && value >= s.range[0] && value <= s.range[1] }
  })
}

// The highest score a behaviour version can get from its checks (the Asset Studio guide, Part 2.2): every check
// passes: no cap (4.5 and up is the reviewer's call on the motion); at least three quarters: 4; half: 3; under
// half: 2.5; nothing measured at all: 2.
export function behaviourCap(results: readonly CheckResult[]): { cap: number; passed: number; total: number; measured: number } {
  const total = results.length
  const passed = results.filter((r) => r.pass).length
  const measured = results.filter((r) => r.value !== null).length
  if (!total || !measured) return { cap: 2, passed, total, measured }
  const share = passed / total
  return { cap: share >= 1 ? 5 : share >= 0.75 ? 4 : share >= 0.5 ? 3 : 2.5, passed, total, measured }
}

export const checkLine = (r: CheckResult): string => `${r.id} (${r.what}): ${r.value === null ? 'not measured' : `${+r.value.toFixed(4)}${r.unit ? ` ${r.unit}` : ''}`}, range ${r.range[0]}–${r.range[1]}${r.unit ? ` ${r.unit}` : ''}: ${r.pass ? 'pass' : 'fail'}`

// What sort of thing the asset is, for the geometry checks: a solid object (a rock, a cube, a tree), a
// surface (terrain, water, a shoreline: legitimately flat and edge-on thin) or a volume (clouds, fog:
// drawn on the graphics card, so the build's mesh stats hold only their small CPU part).
export type GeometryKind = 'solid' | 'surface' | 'volume'
export const GEOMETRY_KINDS: readonly GeometryKind[] = ['solid', 'surface', 'volume']
const SURFACE_CATEGORIES = /^(terrain|ground|water|ocean|sea|shore|shorelines?|lakes?|rivers?|paths?|roads?)$/
const VOLUME_CATEGORIES = /^(sky|skies|clouds?|weather|fog|mist|atmosphere|smoke)$/
export const geometryKindOf = (category: string): GeometryKind => (VOLUME_CATEGORIES.test(category) ? 'volume' : SURFACE_CATEGORIES.test(category) ? 'surface' : 'solid')

// framing: how the server shot it (the item's reference kind, 4.4). Only an object is shot edge-on and checked
// for thinness; a scene is seen from the player's camera (no edge-on view); a behaviour is judged by its effect
// on a test scene, so its own pictures need not be a lit mesh: it has to move something instead.
// budget: which triangle budget applies (budgetKindOf, TRIANGLE_BUDGETS); left out, an object's at the render tier.
export function geometryProblems(m: RenderMeasures, kind: GeometryKind = 'solid', framing: RefClass = 'object', budget: { kind: BudgetKind; tier: QualityTier } = { kind: 'object', tier: COMMONS_RENDER_TIER }, o: { setup?: boolean } = {}): string[] {
  const out: string[] = []
  const tooMany = (t: number) => triangleProblem(t, budget)
  // A behaviour's effect (wind, a current) draws nothing of its own, so the picture with it against the picture without it is
  // blank by nature (seen on the real render of the wind gusts, 2026-11-06): the four frames' motion decides there instead.
  const coverageApplies = !(framing === 'behaviour' && typeof m.motion === 'number')
  if (coverageApplies && m.coverage < MIN_COVERAGE) out.push(framing === 'behaviour' ? 'In the server’s test scene the effect changes almost nothing.' : 'The server’s render shows almost nothing of the asset in the reference view.')
  // A maker's own set-up may frame the shot, but never crop the object out of it (a scene fills the frame by nature).
  if (o.setup && framing === 'object' && kind === 'solid' && typeof m.border === 'number' && m.border > MAX_SETUP_BORDER) out.push('With its own scene set-up the asset runs off the edge of the server’s view 0: the whole object has to be in frame, as the reference shows it.')
  if (framing !== 'behaviour' && m.spread < MIN_SPREAD) out.push('The asset renders as one flat colour.')
  if (framing === 'object' && kind === 'solid' && m.edgeOnArea < MIN_EDGE_ON_AREA) out.push('Seen edge-on, the asset almost disappears: it is a flat picture, not a real model.')
  if (framing !== 'behaviour' && m.lightSwap < MIN_LIGHT_SWAP) out.push('When the server moved the sun, the asset’s shading didn’t change: the light is painted on, not real.')
  if (framing === 'behaviour') {
    if (typeof m.motion === 'number' && m.motion < MIN_MOTION) out.push('The server’s four frames of the test scene don’t move: the effect isn’t there.')
    const over = m.stats ? tooMany(m.stats.triangles) : null
    if (over) out.push(over)
    return out
  }
  if (!m.stats) {
    if (kind !== 'volume') out.push('The server’s build gave no mesh stats, so the geometry couldn’t be checked.')
  } else {
    const { triangles, bbox_min: lo, bbox_max: hi } = m.stats
    if (kind !== 'volume' && !(triangles > 0)) out.push('The server’s build has no triangles for the asset.')
    const over = tooMany(triangles)
    if (over) out.push(over)
    if (kind === 'solid' && framing === 'object') {
      const ext = [0, 1, 2].map((i) => Math.abs((hi?.[i] ?? 0) - (lo?.[i] ?? 0)))
      const big = Math.max(...ext)
      if (!(big > 0) || Math.min(...ext) / big < MIN_THICKNESS) out.push('The asset’s shape is paper thin: a flat card, not a real model.')
    }
  }
  return out
}

export interface ScoreOf {
  score: number // 0..5 half stars
  summary?: string
  wrong?: string[]
}

export type Decision = { accepted: true; reason: string } | { accepted: false; reason: string }

// The gate. incumbent null: nothing published, so a first version is accepted at any score (no minimum).
export function decide(o: { candidate: ScoreOf; incumbent: ScoreOf | null; geometry: string[]; provenance?: string | null; referenceMatch?: { ok: boolean; why?: string } | null }): Decision {
  if (o.provenance) return { accepted: false, reason: o.provenance }
  if (o.referenceMatch && !o.referenceMatch.ok) return { accepted: false, reason: `The server’s reviewer says the reference picture doesn’t match its prompt${o.referenceMatch.why ? `: ${o.referenceMatch.why}` : '.'}` }
  if (o.geometry.length) return { accepted: false, reason: o.geometry[0] }
  const c = halfStars(o.candidate.score)
  if (!o.incumbent) {
    return { accepted: true, reason: `The server scored it ${c.toFixed(1)}; nothing is published yet, so a first version is taken at any score.` }
  }
  const i = halfStars(o.incumbent.score)
  if (c > i) return { accepted: true, reason: `The server scored it ${c.toFixed(1)}, above the published version’s ${i.toFixed(1)} under the same check.` }
  return { accepted: false, reason: `The server scored it ${c.toFixed(1)}; the published version scores ${i.toFixed(1)} under the same check${c === i ? ', and an equal score never takes over' : ''}.` }
}

// ---- What the API answers (the website, Evani.App and the tab read these) ----

// 'withdrawn' (2026-11-12): taken back by the owner before it was decided (commons-withdraw.ts); not a judgement of the
// version, so the same package may be sent again. Terminal, like the other final states.
export type SubmissionState = 'uploading' | 'queued' | 'checking' | 'accepted' | 'held' | 'refused' | 'error' | 'withdrawn'
export const FINAL_STATES: readonly SubmissionState[] = ['accepted', 'held', 'refused', 'withdrawn']

export interface CommonsVersionView {
  version_id: string // hash12
  content_hash: string
  author: string // @handle
  published_at: string | null // when it went live (null: never live)
  status: 'published' | 'earlier' | 'held' | 'rolled-back'
  // The version's score: since 2026-11-17 (trusted models, Bible REPO-09) the trusted reviewer's score the maker's round
  // got against the locked reference (`trust` says who); before that, the server's own reviewer's. The name stays.
  server_score: number
  published_score: number | null // the published version's score when it was sent (or what it beat, before 2026-11-17)
  reviewer_model: string // who scored it: the trusted reviewer (trust) or, before, the server's reviewer
  client_score: number | null // the maker's own review
  client_reviewer: string | null
  bytes: number
  renders: string[] // its pictures (public paths): the maker's own when pictures_by is 'maker', else the server's renders
  thumbs: string[] // small copies of the server's renders (<name>-t), by the same order (none for the maker's pictures)
  // Whose pictures `renders` are: 'maker' (a certified version since 2026-11-17: the server no longer renders its own) or
  // 'server' (absent on versions decided before).
  pictures_by?: 'maker' | 'server'
  // A certified version (2026-11-17): made by, scored by, the reference it matched. Absent: decided by the server check.
  trust?: TrustRecord
  // The same pictures on the public file host (content-hashed addresses, cached for a year, no Lambda); null or
  // absent: not copied there (yet), so use the path.
  render_urls?: (string | null)[]
  thumb_urls?: (string | null)[]
  reason: string
}

export interface CommonsItemCard {
  id: string // asset@style
  asset: string
  style: string
  name: string
  category: string
  area: CommonsArea
  published: { version_id: string; server_score: number; author: string; published_at: string; render_url?: string; thumb_url?: string } | null
  ref_class: RefClass // the asset's reference kind (4.4)
  judged_as: RefClass // how the server check shoots it now (an asset whose reference is still a studio still: object)
  reference_views: 1 | 2
  reference_path: string
  reference_url?: string // the reference on the public file host (content-hashed, cached a year); absent: use reference_path
  reference_sha256?: string // the reference picture's SHA-256 (since 2026-11-07: Evani.App keeps pictures by it for offline use)
  page_path: string
  updated_at: string
  // The item's block kind (2026-11-21, commonsBlockKindOf): absent from an older server, where every item is a model.
  block_kind?: CommonsBlockKind
  // What the server's check holds a submitted scene set-up to for this item (2.4, 4.2): the item's own reference camera
  // and studio (objects; null: none, the render app's default orbit), its picture size, and a scene's framing. A tab
  // writes its set-up from this rather than recomputing it (since 2026-11-14; absent from an older server).
  shot?: CommonsItemShot
  // Present (true) only on the public list's card of a live scene whose live version has a fly-around page the owner let into
  // public (commonsFlyPublic.ts): the card offers "Fly around" (its page then gets the frame's address itself, `fly` below).
  can_fly?: true
}

// The item's fixed shot, exactly as the server checks a set-up against it (server commonsSetup.ts setupProblemForItem).
export interface CommonsItemShot {
  camera: { cam_yaw_deg: number; cam_pitch_deg: number; cam_dist_scale: number; sun_yaw_deg: number; sun_pitch_deg: number; cam_aim_y?: number; cam_lens_deg?: number } | null
  studio: { backdrop_grey: number; floor_grey: number; warmth: number } | null
  size: string // e.g. "1536x864"
  scene: SceneFraming | null // a scene's framing (fov, horizon, pitch, eye, show?, time?); null for an object or behaviour
}

export interface CommonsItemDetail extends CommonsItemCard {
  prompt: string // locked
  // The certified reference prompt every send names (Bible REPO-09): its id and version (moved only by the owner).
  prompt_id: string
  prompt_version: number
  prompt_sha256: string // SHA-256 (hex) of `prompt` as UTF-8: what a send's trust record names
  reference: { sha256: string; generator: string; made: string | null; source: 'owner' | 'c2pa' | 'style'; signer?: string }
  versions: CommonsVersionView[]
  // A live scene's public fly-around page (platform/server/src/commonsFlyPublic.ts, 2026-12-08): present only while the item's
  // live version has a page the owner let into public. `url`: its entry, opened in the website's sandboxed frame. `resting`:
  // none can start now (the page says so instead of the box): `rest` 'short' after unusual traffic (the attack guard,
  // scenesGuard.ts), otherwise for the rest of the UTC day.
  fly?: { url: string; version_id: string; site: string; size: number; files: number; resting?: true; rest?: 'short' | 'day' }
}

// ---- The block index (the clean rebuild's step W-1): GET /v1/public/commons/index ----
// Every listed block's live version, score, locked reference and certified prompt in one answer: the one read of
// Evani.App's heartbeat, which compares every local block with Evani.app. Sorted by block, so the same blocks always
// give the same bytes; the answer's ETag is a hash of them and If-None-Match gets 304 with no body.
export const COMMONS_INDEX_FORMAT = 'evani-commons-index/1'
// A live version's score: its half stars (out of 5) always; its total (out of 100) and five category scores (each out
// of 20) when the version was sent with its round's receipt (a version sent before that has only stars). The version
// record keeps the same three (`scores`), so one version can be compared with another by the one quality bar.
export interface CommonsIndexScore {
  stars: number
  total?: number
  cats?: Record<'silhouette' | 'structure' | 'material' | 'colour' | 'lighting', number>
}
export interface CommonsIndexBlock {
  block: string // asset@style
  area: CommonsArea
  kind: CommonsBlockKind
  live: { version: string; content_hash: string; score: CommonsIndexScore; published_at: string } | null // null: no version is live
  reference_sha256: string // the locked reference picture
  prompt: { id: string; version: number; sha256: string } // the certified reference prompt
  updated_at: string
}
export interface CommonsIndex {
  format: typeof COMMONS_INDEX_FORMAT
  count: number
  blocks: CommonsIndexBlock[]
}

export interface CommonsSubmissionView {
  id: string
  asset: string
  style: string
  area: CommonsArea
  version_id: string
  // What the tab matches its sends by (added 2026-11-12, alongside version_id): the package's content hash
  // ("sha256:<hex>", version_id is its first 12 hex) and the round the package says it is, once the server read the
  // package (absent before that, or when the package names no round).
  content_hash?: string
  round?: number
  // The round it is the hand-in of (the clean rebuild's W-4: a send that named its round and carried its receipt).
  round_id?: string
  state: SubmissionState
  reason?: string
  server_score?: number
  published_score?: number | null
  reviewer_model?: string
  auto?: true // sent automatically by Evani.App (autoShare): always held for the owner's approval
  // Refused only for the server's own gap (no engine pack for its engine commit yet): not the version's fault; the server
  // checks the same send again by itself once it has that commit, and the same package may be sent again (2026-11-12).
  again?: true
  // Taken back by the owner (not a judgement of the version): the same package may be sent again.
  withdrawn?: true
  // Certified (2026-11-17, trusted models): made by, scored by, the reference it matched. Absent: an older send.
  trust?: TrustRecord
  created_at: string
  updated_at: string
}

export const commonsPagePath = (asset: string, style: string): string => `/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`
export const commonsApiPath = (asset: string, style: string): string => `/v1/public/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`

// ---- A check that fails the same way twice (docs/evani-commons.md 8.12) ----

// The way a check failed, told from the worker's reason text (the protocol carries nothing else, so older workers
// work too): `key` is the same for the same kind of failure whatever its numbers, paths or ids, so two failures
// "the same way" are two with the same key; `cause` is what the owner reads, in one plain phrase.
export function failureWay(reason: string): { key: string; cause: string; phase: 'build' | 'pictures' | 'check' } {
  const text = String(reason ?? '').replace(/^The last try couldn[’']t run:\s*/i, '').trim()
  const low = text.toLowerCase()
  if (/paramset|__engine/.test(low)) return { key: 'engine-controls', cause: 'the page never exposed the engine’s controls', phase: 'pictures' }
  if (/no answer from the browser/.test(low)) return { key: 'browser-silent', cause: 'the browser gave no answer in time', phase: 'pictures' }
  if (/\bbuild failed\b|couldn[’']t build|could not build|\btrunk\b|\bcargo\b/.test(low)) return { key: 'build', cause: 'the build failed', phase: 'build' }
  const norm = low
    .replace(/[a-z]:[\/][^\s'"”’)]*/g, '<path>')
    .replace(/\b(?:cs|ver|job)_[a-z0-9]+\b/g, '<id>')
    .replace(/\b[0-9a-f]{7,64}\b/g, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .slice(0, 120)
  const cause = text.replace(/[.\s]+$/, '').slice(0, 160) || 'the check couldn’t run'
  return { key: `text:${norm}`, cause, phase: 'check' }
}

// The refusal sentence when a check failed the same way twice.
export function failedTwiceSentence(way: { cause: string; phase: 'build' | 'pictures' | 'check' }): string {
  const lead = way.phase === 'build' ? 'Building it failed twice' : way.phase === 'pictures' ? 'Taking its pictures failed twice' : 'Its check failed twice the same way'
  return `${lead}: ${way.cause}.`
}

// ---- Signed reviews: a trusted maker review skips the server's scoring step (switched off; docs/evani-commons.md 4.5) ----
// The one definition of the record Evani.App signs and the server verifies (Evani.Dev's tooling reads the same). Borrowed
// approach, written here with node:crypto only: the DSSE envelope and its pre-authentication encoding (PAE) from the
// Secure Systems Lab's DSSE spec (github.com/secure-systems-lab/dsse, MIT), and the one-time challenge, freshness and
// tiered trust of Google's Play Integrity verdicts (developer.android.com/google/play/integrity/verdict). No code copied.
//
// The bytes: the signer writes the payload as JSON.stringify of the fields in REVIEW_FIELDS order (UTF-8, no spaces) and
// signs PAE(payloadType, those bytes) with Ed25519. A verifier checks the signature over the decoded payload bytes exactly
// as sent, then parses them; it never re-serialises, so no canonical-JSON rule is needed. The record travels beside the
// package in the finish request (never inside it: the package format and its content hash are unchanged).
// What it proves: a key registered by a signed-in Evani.App install says its reviewer session reported that model and
// score. Nothing proves a model really ran (no provider signs model outputs), which is why the server keeps sampling.

export const REVIEW_PAYLOAD_TYPE = 'application/vnd.evani.review+json'
export const REVIEW_KEY_ID_RE = /^ek_[0-9a-f]{32}$/
export const REVIEW_CHALLENGE_RE = /^[A-Za-z0-9_-]{32,96}$/
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const ISO_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
export const MAX_REVIEW_PAYLOAD_BYTES = 4096

// The payload's fields, in the order the signer writes them. Optional ones are left out when not known.
export const REVIEW_FIELDS = ['v', 'key_id', 'provider', 'model', 'model_family', 'model_version', 'author_model', 'round', 'score', 'render_sha256', 'reference_sha256', 'content_hash', 'challenge', 'request_id', 'transcript_sha256', 'app_version', 'engine_commit', 'created_at'] as const
const OPTIONAL_REVIEW_FIELDS = new Set<string>(['author_model', 'transcript_sha256'])

export type ReviewProvider = 'anthropic' | 'openai'
export interface ReviewPayload {
  v: 1
  key_id: string
  provider: ReviewProvider
  model: string // the exact model string the reviewer session's own responses reported
  model_family: string // 'opus', 'fable', 'sol', 'astra' … (parseReviewerModel's)
  model_version: string // '5.5' (parseReviewerModel's)
  author_model?: string // only when Evani.App observed the author's session itself
  round: number
  score: number // half stars 0-5: the server's own scale, so it can stand in for the server's score
  render_sha256: string // the package's rounds/round<round>.jpg, as packed
  reference_sha256: string // == commons.json reference.sha256
  content_hash: string // the package's content hash (contentHashOf, unchanged)
  challenge: string // the server's one-time value for this submission
  request_id: string // the provider's id of the reviewer's last response ('' when not known): audit evidence only
  transcript_sha256?: string // the reviewer session's transcript file: audit evidence only
  app_version: string
  engine_commit: string // == commons.json engine.commit
  created_at: string // ISO UTC
}
export interface ReviewEnvelope {
  payloadType: string
  payload: string // standard base64 of the payload bytes
  signatures: { keyid: string; sig: string }[] // exactly one: keyid == payload key_id, sig = base64 Ed25519
}

// DSSE's pre-authentication encoding: "DSSEv1" SP len(type) SP type SP len(body) SP body (lengths in ASCII decimal bytes).
export function dssePae(type: string, body: Buffer): Buffer {
  const t = Buffer.from(type, 'utf8')
  return Buffer.concat([Buffer.from(`DSSEv1 ${t.length} `, 'utf8'), t, Buffer.from(` ${body.length} `, 'utf8'), body])
}

// A key's id: "ek_" + the first 32 hex of the SHA-256 of its raw 32-byte Ed25519 public key.
export const reviewKeyId = (rawPublicKey: Uint8Array): string => `ek_${createHash('sha256').update(rawPublicKey).digest('hex').slice(0, 32)}`
// The raw 32 bytes of an Ed25519 public key, and back.
export function rawEd25519Public(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string }
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x) throw new Error('Not an Ed25519 key.')
  return Buffer.from(jwk.x, 'base64url')
}
export function ed25519PublicFromRaw(raw: Uint8Array): KeyObject | null {
  if (raw.length !== 32) return null
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' })
  } catch {
    return null
  }
}

// The payload's bytes as the signer writes them: the fields in REVIEW_FIELDS order, absent optional ones left out.
export function reviewPayloadBytes(p: ReviewPayload): Buffer {
  const src = p as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of REVIEW_FIELDS) if (src[k] !== undefined) out[k] = src[k]
  return Buffer.from(JSON.stringify(out), 'utf8')
}

export function signReview(p: ReviewPayload, privateKey: KeyObject): ReviewEnvelope {
  const body = reviewPayloadBytes(p)
  const sig = cryptoSign(null, dssePae(REVIEW_PAYLOAD_TYPE, body), privateKey)
  return { payloadType: REVIEW_PAYLOAD_TYPE, payload: body.toString('base64'), signatures: [{ keyid: p.key_id, sig: sig.toString('base64') }] }
}

const strictB64 = (s: unknown, max: number): Buffer | null => {
  if (typeof s !== 'string' || s.length > max || s.length % 4 !== 0 || !B64_RE.test(s)) return null
  const b = Buffer.from(s, 'base64')
  return b.toString('base64') === s ? b : null
}

// The envelope and its payload, shape-checked (every field, its type and form; unknown fields refused). No signature
// check here: verifyReviewSignature does that with the key the server holds.
export function readReviewEnvelope(raw: unknown): { envelope: ReviewEnvelope; body: Buffer; payload: ReviewPayload } | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'The signed review isn’t an envelope.'
  const e = raw as Record<string, unknown>
  if (Object.keys(e).some((k) => !['payloadType', 'payload', 'signatures'].includes(k))) return 'The signed review has fields an envelope doesn’t.'
  if (e.payloadType !== REVIEW_PAYLOAD_TYPE) return 'The signed review isn’t an Evani review record.'
  const body = strictB64(e.payload, Math.ceil(MAX_REVIEW_PAYLOAD_BYTES / 3) * 4)
  if (!body || !body.length) return 'The signed review’s payload can’t be read.'
  const sigs = e.signatures
  if (!Array.isArray(sigs) || sigs.length !== 1 || !sigs[0] || typeof sigs[0] !== 'object') return 'The signed review must carry exactly one signature.'
  const s0 = sigs[0] as Record<string, unknown>
  if (Object.keys(s0).some((k) => k !== 'keyid' && k !== 'sig') || typeof s0.keyid !== 'string' || !REVIEW_KEY_ID_RE.test(s0.keyid)) return 'The signed review’s key id can’t be read.'
  const sig = strictB64(s0.sig, 120)
  if (!sig || sig.length !== 64) return 'The signed review’s signature can’t be read.'
  let p: Record<string, unknown>
  try {
    p = JSON.parse(body.toString('utf8'))
  } catch {
    return 'The signed review’s payload isn’t JSON.'
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'The signed review’s payload isn’t a record.'
  for (const k of Object.keys(p)) if (!(REVIEW_FIELDS as readonly string[]).includes(k)) return `The signed review has an unknown field “${k.slice(0, 40)}”.`
  for (const k of REVIEW_FIELDS) if (p[k] === undefined && !OPTIONAL_REVIEW_FIELDS.has(k)) return `The signed review is missing “${k}”.`
  const str = (k: string, re: RegExp, max = 200) => typeof p[k] === 'string' && (p[k] as string).length <= max && re.test(p[k] as string)
  if (p.v !== 1) return 'The signed review is an unknown version.'
  if (p.key_id !== s0.keyid) return 'The signed review’s key id differs from its signature’s.'
  if (p.provider !== 'anthropic' && p.provider !== 'openai') return 'The signed review names an unknown provider.'
  if (!str('model', /^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 120)) return 'The signed review’s model can’t be read.'
  if (!str('model_family', /^[a-z]{2,20}$/)) return 'The signed review’s model family can’t be read.'
  if (!str('model_version', /^\d{1,2}(?:\.\d{1,2})?$/)) return 'The signed review’s model version can’t be read.'
  if (p.author_model !== undefined && !str('author_model', /^[\x20-\x7e]{1,120}$/, 120)) return 'The signed review’s author model can’t be read.'
  if (typeof p.round !== 'number' || !Number.isInteger(p.round) || p.round < 0 || p.round > 1_000_000) return 'The signed review’s round can’t be read.'
  if (!isHalfStar(p.score)) return 'The signed review’s score isn’t 0 to 5 in half stars.'
  if (!str('render_sha256', SHA256_HEX_RE) || !str('reference_sha256', SHA256_HEX_RE)) return 'The signed review’s picture hashes can’t be read.'
  if (!str('content_hash', CONTENT_HASH_RE)) return 'The signed review’s content hash can’t be read.'
  if (!str('challenge', REVIEW_CHALLENGE_RE)) return 'The signed review’s challenge can’t be read.'
  if (typeof p.request_id !== 'string' || p.request_id.length > 200 || !/^[\x20-\x7e]*$/.test(p.request_id)) return 'The signed review’s request id can’t be read.'
  if (p.transcript_sha256 !== undefined && !str('transcript_sha256', SHA256_HEX_RE)) return 'The signed review’s transcript hash can’t be read.'
  if (!str('app_version', /^[0-9A-Za-z.+-]{1,40}$/, 40)) return 'The signed review’s app version can’t be read.'
  if (!str('engine_commit', COMMIT_RE)) return 'The signed review’s engine commit can’t be read.'
  if (!str('created_at', ISO_Z_RE) || !Number.isFinite(Date.parse(p.created_at as string))) return 'The signed review’s time can’t be read.'
  return { envelope: { payloadType: REVIEW_PAYLOAD_TYPE, payload: e.payload as string, signatures: [{ keyid: s0.keyid, sig: s0.sig as string }] }, body, payload: p as unknown as ReviewPayload }
}

// The signature over exactly the bytes that were sent.
export function verifyReviewSignature(env: ReviewEnvelope, body: Buffer, rawPublicKey: Uint8Array): boolean {
  const key = ed25519PublicFromRaw(rawPublicKey)
  const sig = env.signatures[0] ? Buffer.from(env.signatures[0].sig, 'base64') : null
  if (!key || !sig || sig.length !== 64) return false
  try {
    return cryptoVerify(null, dssePae(env.payloadType, body), key, sig)
  } catch {
    return false
  }
}

// A reviewer's exact model string as a provider reports it, read strictly: the whole string must be one of the
// providers' id forms, nothing more ("claude-opus-5-5", "claude-opus-5-5-20261101", "claude-fable-5-2", "gpt-6.1-sol",
// "gpt-6-astra", "gpt-6.1-astra-2026-10-01"). A listed name with extra words, spaces or another prefix is not a model id.
export interface ReviewerModel {
  provider: ReviewProvider
  family: string
  version: number[] // [major] or [major, minor]
  versionText: string // '5.5', '6'
}
const ANTHROPIC_MODEL_RE = /^claude-(opus|fable|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{8}))?$/
const OPENAI_MODEL_RE = /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-([a-z]{2,20})(?:-(\d{4}-\d{2}-\d{2}))?$/
export function parseReviewerModel(model: unknown): ReviewerModel | null {
  if (typeof model !== 'string' || model.length > 120) return null
  const a = ANTHROPIC_MODEL_RE.exec(model)
  if (a) {
    const v = a[3] === undefined ? [Number(a[2])] : [Number(a[2]), Number(a[3])]
    return { provider: 'anthropic', family: a[1], version: v, versionText: v.join('.') }
  }
  const o = OPENAI_MODEL_RE.exec(model)
  if (o) {
    const v = o[2] === undefined ? [Number(o[1])] : [Number(o[1]), Number(o[2])]
    return { provider: 'openai', family: o[3], version: v, versionText: v.join('.') }
  }
  return null
}

// Is a signed record's reviewer on the list? Its model must read strictly (parseReviewerModel), its stated provider,
// family and version must be exactly the ones read from the model, and its family and version must meet the list's rule
// (TRUSTED_REVIEWERS, and a server's narrower list when it has one: a model must be on both).
export function signedReviewerTrusted(
  p: Pick<ReviewPayload, 'provider' | 'model' | 'model_family' | 'model_version'>,
  lists: readonly (readonly { family: string; min: readonly number[] | null }[])[] = [TRUSTED_REVIEWERS]
): { ok: true; model: ReviewerModel } | { ok: false; why: string } {
  const m = parseReviewerModel(p.model)
  if (!m) return { ok: false, why: `the reviewer model “${String(p.model).slice(0, 60)}” isn’t an exact model id` }
  if (m.provider !== p.provider || m.family !== p.model_family || m.versionText !== p.model_version) return { ok: false, why: `the record’s provider, family or version doesn’t match its model “${p.model}”` }
  for (const list of lists) {
    const t = list.find((r) => r.family === m.family)
    if (!t) return { ok: false, why: `${p.model} isn’t on the trusted list` }
    if (!t.min) continue
    for (let k = 0; k < Math.max(m.version.length, t.min.length); k++) {
      const a = m.version[k] ?? 0
      const b = t.min[k] ?? 0
      if (a > b) break
      if (a < b) return { ok: false, why: `${p.model} is older than the trusted list allows` }
    }
  }
  return { ok: true, model: m }
}

// A model's family and version from any way it is written (an exact id, or the tab's "Opus 5.5 high"), for telling
// whether the author and the reviewer are the same model. null: it can't be told.
export function modelIdentity(text: unknown): string | null {
  const exact = parseReviewerModel(text)
  if (exact) return `${exact.family}@${exact.version[0]}.${exact.version[1] ?? 0}`
  if (typeof text !== 'string' || !text.trim() || text.length > 120) return null
  const words = text.toLowerCase().match(/[a-z]+|[0-9]+/g) ?? []
  const families = new Set(['opus', 'fable', 'sonnet', 'haiku', 'sol', 'astra', 'terra', 'luna'])
  const num = (w: string | undefined) => w !== undefined && /^[0-9]+$/.test(w) && Number(w) < 1000
  for (let i = 0; i < words.length; i++) {
    if (!families.has(words[i])) continue
    const after: number[] = []
    for (let j = i + 1; num(words[j]); j++) after.push(Number(words[j]))
    const before: number[] = []
    for (let j = i - 1; num(words[j]); j--) before.unshift(Number(words[j]))
    const v = after.length ? after : before
    if (!v.length) return null
    return `${words[i]}@${v[0]}.${v[1] ?? 0}`
  }
  return null
}

// The server's settings for signed reviews (config.commons.signedReviews). Off by default: with it off no challenge
// is handed out or honoured, no key is registered, and every version gets the full server review, as before.
export interface SignedReviewSettings {
  on: boolean
  sampleRate: number // a trusted key's submissions that still get the full server review (0 to 1; 0: none)
  trustAfter: number // server reviews that agreed with a key's signed score before it may skip (a new key never skips)
  agreeWithin: number // stars: |server − signed| at most this counts as agreeing
  demoteAt: number // stars: |server − signed| at least this drops the key back to untrusted
  challengeTtlMs: number
  maxAgeMs: number // created_at older than this is stale
  models?: { family: string; min: number[] | null }[] // narrows TRUSTED_REVIEWERS (never widens it)
  revokedKeys?: string[]
  // The owner's rule (2026-11-12, on a card: "Yes, send on its own"; Bible REPO-22): a review by a trusted model is a
  // trusted review. With it on, a verified record whose reviewer is on TRUSTED_REVIEWERS stands in from its key's first
  // send (no earning period; a revoked key still never does), and a verified record is never refused on score: when its
  // score doesn't beat the published version's, the version is held for his approval with both scores instead. Off (the
  // default): the tiers above, exactly as before.
  modelTrust?: boolean
}
export const SIGNED_REVIEW_DEFAULTS: SignedReviewSettings = { on: false, sampleRate: 0.1, trustAfter: 3, agreeWithin: 0.5, demoteAt: 1.5, challengeTtlMs: 15 * 60 * 1000, maxAgeMs: 60 * 60 * 1000 }
export const REVIEW_CLOCK_SKEW_MS = 2 * 60 * 1000

// How the server took a submission's signed review (the submission view's review_path): 'signed' its score stood in
// for the server reviewer's; 'sampled' a trusted record still reviewed in full; 'full' a record that wasn't trusted.
// Absent: no record was sent.
export type ReviewPath = 'signed' | 'sampled' | 'full'
