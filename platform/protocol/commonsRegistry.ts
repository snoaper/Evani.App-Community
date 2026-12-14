// The Evani.commons generator registry, Evani.App's side (2026-11-22; docs/evani-commons.md 10). Evani.Dev's engine keeps the
// catalogue's generator manifests (`evani-generator/1`), a version lifecycle and records kept apart (Evani.Dev
// docs/COMMONS_REGISTRY.md); this file is the shared contract the server and the tab read them with. Pure functions only.
//
// Commons stays the one catalogue: nothing here is a second registry. Everything is additive: an old package, client or tab
// keeps working, and a version stored before the registry reads with a state worked out from what it already says.
//
// Lifecycle (per version of an item): draft (on the maker's PC only, never on the server) → candidate (taken, waiting for the
// owner) → validated (its latest objective check passed) → published (the owner approved it) → deprecated (rolled back, or not
// approved). The state is never stored on its own: it is read from the version's status (the field the server always had)
// and its registry record (its checks), so there is nothing to back-fill and nothing to undo.
//
// What moves a state, and who:
//   - a send the server takes: candidate (as before: held for the owner)
//   - an objective validation record (`evani-validation/1`): passed → validated; failed → candidate. On a published version
//     a failed re-check never changes its state or the live pointer: it is flagged for the owner (recheck_failed_at).
//   - a visual evaluation (`evani-visual-eval/1`) is an AI estimate: it never changes a state.
//   - the owner's approval → published, and the item's live pointer (`published`) moves to it. Only the owner, as before.
//   - the owner's rollback → the live version deprecated, the pointer back to its nearest published ancestor.
// Nothing is sent or changed by itself: records and manifests reach the server only on an explicit action (a click, the
// submit tool), never from Evani.App's automatic send of better rounds (Bible REPO-09, unchanged).

import { ASSET_KEY_RE, HASH12_RE, SHA256_HEX_RE } from './commons.ts'

export const GENERATOR_FORMAT = 'evani-generator/1'
export const GENERATOR_API = 'evani-procedural/1'
export const VALIDATION_FORMAT = 'evani-validation/1'
export const VISUAL_FORMAT = 'evani-visual-eval/1'
export const PROVENANCE_FORMAT = 'evani-provenance/1'

export const LIFECYCLE_STATES = ['draft', 'candidate', 'validated', 'published', 'deprecated'] as const
export type LifecycleState = (typeof LIFECYCLE_STATES)[number]
// The tab's words for each state (the chip on a version).
export const LIFECYCLE_WORDS: Record<LifecycleState, string> = { draft: 'Draft', candidate: 'Candidate', validated: 'Checked', published: 'Live', deprecated: 'Retired' }

export const RECORD_KINDS = ['validation', 'visual', 'provenance', 'manifest'] as const
export type RecordKind = (typeof RECORD_KINDS)[number]
export const RECORD_FORMAT_OF: Record<RecordKind, string> = { validation: VALIDATION_FORMAT, visual: VISUAL_FORMAT, provenance: PROVENANCE_FORMAT, manifest: GENERATOR_FORMAT }
export const MAX_RECORD_BYTES = 256 * 1024
export const MAX_MANIFEST_BYTES = 64 * 1024
export const MAX_RECORDS_PER_KIND = 20

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.trim().length > 0 && x.length <= max

// ---- Semantic versions and ranges (the engine's commons_registry.rs semver / satisfies, the same rules) ----

export type Semver = [number, number, number]
export function semver(s: unknown): Semver | null {
  if (typeof s !== 'string') return null
  const p = s.trim().split('.')
  if (p.length !== 3 || p.some((x) => !/^(0|[1-9][0-9]{0,8})$/.test(x))) return null
  return [Number(p[0]), Number(p[1]), Number(p[2])]
}
const cmp = (a: Semver, b: Semver): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const caretTop = (v: Semver): Semver => (v[0] === 0 && v[1] === 0 ? [0, 0, v[2] + 1] : v[0] === 0 ? [0, v[1] + 1, 0] : [v[0] + 1, 0, 0])

// Whether v meets req: `*`, `1.2.3` or `^1.2.3` (Cargo's caret), `~1.2.3`, `=1.2.3`, or comparators joined by commas
// (`>=1.0.0, <2.0.0`). A range it can't read: a string saying why.
export function satisfies(v: Semver, req: string): boolean | string {
  const r = req.trim()
  if (r === '*') return true
  const bad = `version range \`${r}\`: use *, 1.2.3, ^1.2.3, ~1.2.3, =1.2.3 or comparators like >=1.0.0, <2.0.0`
  let ok = true
  for (const raw of r.split(',')) {
    const part = raw.trim()
    const op = ['^', '~', '>=', '<=', '=', '>', '<'].find((o) => part.startsWith(o)) ?? ''
    const w = semver(part.slice(op.length).trim())
    if (!w) return bad
    const c = cmp(v, w)
    switch (op || '^') {
      case '^':
        ok &&= c >= 0 && cmp(v, caretTop(w)) < 0
        break
      case '~':
        ok &&= c >= 0 && cmp(v, [w[0], w[1] + 1, 0]) < 0
        break
      case '=':
        ok &&= c === 0
        break
      case '>=':
        ok &&= c >= 0
        break
      case '<=':
        ok &&= c <= 0
        break
      case '>':
        ok &&= c > 0
        break
      case '<':
        ok &&= c < 0
        break
    }
  }
  return ok
}

// ---- The generator manifest (`evani-generator/1`, Evani.Dev `cargo xtask commons registry manifest --asset <key>`) ----

export interface GeneratorParam {
  name: string
  type: 'number' | 'color'
  default: number | number[]
  min?: number
  max?: number
  step?: number
  unit?: string
  whole?: boolean
  describe?: string
}
export interface GeneratorManifest {
  format: typeof GENERATOR_FORMAT
  id: string // the library key (the item's asset)
  name: string
  version: string // semver
  schema: 'snapshot' | 'in-code'
  schema_sha256: string | null
  params: GeneratorParam[] | null
  requires: Record<string, string> // dependencies.requires: block id → version range
  compat: { engine: string; api: string }
  // The rest of the manifest is kept as it came (bounded by MAX_MANIFEST_BYTES) and shown, never acted on.
  raw: Record<string, unknown>
}

const PARAM_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/
// A dependency id: a library key, `material:<id>` or `planned:<id>` (the engine's block_id_ok).
const BLOCK_ID_RE = /^(?:(?:material|planned):)?[a-z0-9][a-z0-9._-]{0,79}$/

function paramProblems(params: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  params.slice(0, 200).forEach((s, i) => {
    const p = isObj(s) ? s : {}
    const name = typeof p.name === 'string' ? p.name : ''
    const at = `params[${i}] \`${name.slice(0, 40)}\``
    if (!PARAM_NAME_RE.test(name)) out.push(`${at}: a name is [a-z][a-z0-9_]*`)
    if (seen.has(name)) out.push(`${at}: named twice`)
    seen.add(name)
    if (p.type === 'number') {
      const f = (k: string) => (typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : null)
      const [d, lo, hi, st] = [f('default'), f('min'), f('max'), f('step')]
      if (d === null || lo === null || hi === null || st === null) out.push(`${at}: a number needs finite default, min, max and step`)
      else {
        if (!(lo <= d && d <= hi)) out.push(`${at}: its default ${d} is outside ${lo}..${hi}`)
        if (st <= 0) out.push(`${at}: its step must be above 0`)
        if (p.whole === true && [d, lo, hi].some((x) => !Number.isInteger(x))) out.push(`${at}: a whole-number setting has whole default and limits`)
      }
    } else if (p.type === 'color') {
      const c = p.default
      if (!Array.isArray(c) || c.length !== 3 || !c.every((x) => typeof x === 'number' && x >= 0 && x <= 1)) out.push(`${at}: a colour's default is three linear values 0..1`)
    } else out.push(`${at}: type is number or color`)
  })
  if (params.length > 200) out.push('params: at most 200 settings')
  return out
}

// A manifest as sent beside a version, or every problem in plain words (empty list never returned: a manifest or problems).
export function readGeneratorManifest(raw: unknown): GeneratorManifest | { problems: string[] } {
  const no = (...p: string[]) => ({ problems: p })
  if (!isObj(raw)) return no('The generator manifest must be a JSON object.')
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_MANIFEST_BYTES) return no(`A generator manifest can be up to ${MAX_MANIFEST_BYTES / 1024} KB.`)
  const p: string[] = []
  if (raw.format !== GENERATOR_FORMAT) p.push(`format must be ${GENERATOR_FORMAT}`)
  if (typeof raw.id !== 'string' || !ASSET_KEY_RE.test(raw.id)) p.push('id must be a library key')
  if (!text(raw.name, 120)) p.push('name is needed')
  if (!semver(raw.version)) p.push(`version \`${String(raw.version ?? '').slice(0, 40)}\` is not major.minor.patch`)
  const compat = isObj(raw.compat) ? raw.compat : {}
  if (compat.api !== GENERATOR_API) p.push(`compat.api must be ${GENERATOR_API} (the generator interface this engine implements)`)
  if (compat.engine !== undefined && (typeof compat.engine !== 'string' || typeof satisfies([0, 1, 0], compat.engine) === 'string')) p.push('compat.engine must be a version range')
  const params = raw.params
  if (params !== null && params !== undefined && !Array.isArray(params)) p.push('params must be a list or null')
  if (Array.isArray(params)) p.push(...paramProblems(params))
  const schema = raw.schema === 'snapshot' ? 'snapshot' : 'in-code'
  if (schema === 'snapshot' && !Array.isArray(params)) p.push('a snapshot schema lists its params')
  if (raw.schema_sha256 != null && (typeof raw.schema_sha256 !== 'string' || !SHA256_HEX_RE.test(raw.schema_sha256))) p.push('schema_sha256 must be 64 hex digits or null')
  const deps = isObj(raw.dependencies) ? raw.dependencies : {}
  const requires: Record<string, string> = {}
  if (deps.requires !== undefined && !isObj(deps.requires)) p.push('dependencies.requires must be an object of ranges')
  for (const [k, r] of Object.entries(isObj(deps.requires) ? deps.requires : {}).slice(0, 100)) {
    if (!BLOCK_ID_RE.test(k)) p.push(`dependencies.requires: \`${k.slice(0, 80)}\` isn't a block id`)
    else if (typeof r !== 'string' || typeof satisfies([1, 0, 0], r) === 'string') p.push(`dependencies.requires.${k}: \`${String(r).slice(0, 40)}\` isn't a version range`)
    else requires[k] = r
  }
  if (p.length) return { problems: p }
  return {
    format: GENERATOR_FORMAT,
    id: raw.id as string,
    name: (raw.name as string).trim(),
    version: (raw.version as string).trim(),
    schema,
    schema_sha256: typeof raw.schema_sha256 === 'string' ? raw.schema_sha256 : null,
    params: Array.isArray(params) ? (params as GeneratorParam[]) : null,
    requires,
    compat: { engine: typeof compat.engine === 'string' ? compat.engine : '>=0.1.0', api: GENERATOR_API },
    raw
  }
}

// ---- Composition: cycles and version conflicts among the manifests the server holds ----

export interface GraphNode {
  version: Semver | null
  needs: [string, string][] // [dependency, range]
}
export type Graph = Map<string, GraphNode>

export function graphOf(manifests: readonly Pick<GeneratorManifest, 'id' | 'version' | 'requires'>[]): Graph {
  const g: Graph = new Map()
  for (const m of manifests) g.set(m.id, { version: semver(m.version), needs: Object.entries(m.requires) })
  for (const n of [...g.values()]) for (const [d] of n.needs) if (!g.has(d)) g.set(d, { version: null, needs: [] })
  return g
}

// The first dependency cycle, as the path that closes on itself (a → b → a); null when there is none.
export function dependencyCycle(g: Graph): string[] | null {
  const mark = new Map<string, 1 | 2>()
  const walk = (n: string, path: string[]): string[] | null => {
    const m = mark.get(n)
    if (m === 2) return null
    if (m === 1) return [...path.slice(path.indexOf(n)), n]
    mark.set(n, 1)
    path.push(n)
    for (const [d] of g.get(n)?.needs ?? []) {
      const c = walk(d, path)
      if (c) return c
    }
    path.pop()
    mark.set(n, 2)
    return null
  }
  for (const n of [...g.keys()].sort()) {
    const c = walk(n, [])
    if (c) return c
  }
  return null
}

function someVersionMeetsBoth(a: string, b: string): boolean {
  const probes: Semver[] = []
  for (const r of [a, b])
    for (const part of r.split(',')) {
      const v = semver(part.trim().replace(/^[\^~><=]+/, '').trim())
      if (v) probes.push(v, [v[0], v[1], v[2] + 1], [v[0], v[1] + 1, 0], [v[0] + 1, 0, 0], ...(v[2] > 0 ? [[v[0], v[1], v[2] - 1] as Semver] : []))
    }
  return probes.some((v) => satisfies(v, a) === true && satisfies(v, b) === true)
}

// Every version conflict among `ids` (all when absent): a range its dependency's version doesn't meet, a range on a block with
// no version, two dependants' ranges no one version meets. Sorted, each once. Advisory: shown to the owner, never refusing.
export function versionConflicts(g: Graph, ids?: ReadonlySet<string>): string[] {
  const out = new Set<string>()
  const ranges = new Map<string, [string, string][]>()
  for (const [id, n] of g) {
    if (ids && !ids.has(id)) continue
    for (const [d, r] of n.needs) {
      ranges.set(d, [...(ranges.get(d) ?? []), [id, r]])
      if (r.trim() === '*') continue
      const v = g.get(d)?.version
      if (!v) out.add(`${id} needs ${d} ${r}, but ${d} has no version`)
      else {
        const ok = satisfies(v, r)
        if (typeof ok === 'string') out.add(`${id}: ${ok}`)
        else if (!ok) out.add(`${id} needs ${d} ${r}, but ${d} is ${v.join('.')}`)
      }
    }
  }
  for (const [d, rs] of ranges) {
    const ranged = rs.filter(([, r]) => r.trim() !== '*')
    for (let i = 0; i < ranged.length; i++)
      for (let j = i + 1; j < ranged.length; j++)
        if (!someVersionMeetsBoth(ranged[i][1], ranged[j][1])) out.add(`${ranged[i][0]} needs ${d} ${ranged[i][1]} and ${ranged[j][0]} needs ${d} ${ranged[j][1]}: no version of ${d} meets both`)
  }
  return [...out].sort()
}

// ---- Records (each kept apart, linked from its version by its SHA-256) ----

export interface RecordLink {
  kind: RecordKind
  sha256: string // of the stored body (canonical JSON as received)
  at: string // when the server took it
  by: string // the account that sent it (user id)
  passed?: boolean // validation only: the record's own verdict
  failed?: string[] // validation only: the checks that failed
  scores?: { score: number; scorer: string }[] // visual only: the AI estimates, with the scorer as recorded
  generator_version?: string // manifest only
  mismatch?: string // provenance and visual: a typed reviewer or scorer model that differs from Evani.App's record
}

// The objective validation record: its verdict and the checks that failed, or why it can't be read.
export function readValidationRecord(b: Record<string, unknown>): { passed: boolean; failed: string[] } | string {
  if (b.format !== VALIDATION_FORMAT) return `A validation record says "format": "${VALIDATION_FORMAT}".`
  if (typeof b.passed !== 'boolean') return 'A validation record carries its verdict ("passed": true or false).'
  if (!isObj(b.checks)) return 'A validation record lists its checks.'
  const failed = Array.isArray(b.failed) ? b.failed.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 60)).slice(0, 40) : []
  // Its verdict must agree with its own checks (a record that says passed with a failing check is refused, not trusted).
  const failing = Object.entries(b.checks).filter(([, c]) => !isObj(c) || c.passed !== true).map(([k]) => k)
  if (b.passed && failing.length) return `The validation record says it passed, but its checks ${failing.slice(0, 5).join(', ')} didn’t.`
  return { passed: b.passed, failed: b.passed ? [] : failed.length ? failed : failing.slice(0, 40) }
}

// A visual evaluation: an estimate, so it may carry no verdict. Its scores, each scorer named by Evani.App's record of the
// version's reviewer (the version's trust record: `rec`), never by the body: a scorer whose thread isn't that reviewer's is
// refused, and the stored body says the recorded model (a typed one that differs is kept only as `mismatch`). A version with
// no such record takes a visual evaluation only without scores. (Review 2026-11-22: a body-named scorer showed the owner and
// the public "4.5 by <any model>".)
export function readVisualRecord(b: Record<string, unknown>, rec?: { reviewer_thread: string; reviewer_model: string } | null): { scores: { score: number; scorer: string }[]; body: Record<string, unknown>; mismatch: string | null } | string {
  if (b.format !== VISUAL_FORMAT) return `A visual evaluation says "format": "${VISUAL_FORMAT}".`
  if (b.validates === true || typeof b.passed === 'boolean') return 'A visual evaluation is an estimate: it carries no passed or validates verdict (objective checks are a validation record).'
  if (!Array.isArray(b.views) || !b.views.length) return 'A visual evaluation records at least one fixed view.'
  const raw = Array.isArray(b.scores) ? b.scores : []
  if (raw.length > 20) return 'A visual evaluation carries at most 20 scores.'
  if (raw.length && !rec?.reviewer_thread) return 'This version has no record of its reviewer from Evani.App, so a visual evaluation’s scores can’t be confirmed.'
  const scores: { score: number; scorer: string }[] = []
  const kept: Record<string, unknown>[] = []
  let mismatch: string | null = null
  for (const s of raw) {
    const sc = isObj(s) ? s : {}
    const who = modelRecordProblem(sc.scorer)
    if (who) return `A visual evaluation’s scorer: ${who}`
    if (typeof sc.score !== 'number' || !Number.isFinite(sc.score)) return 'A visual evaluation’s score is a number.'
    const scorer = sc.scorer as Record<string, unknown>
    if (scorer.thread !== rec!.reviewer_thread) return 'A visual evaluation’s scorer thread isn’t the reviewer Evani.App recorded when this version was sent, so it was refused.'
    const said = String(scorer.model ?? '').trim().slice(0, 120)
    if (said !== rec!.reviewer_model && !mismatch) mismatch = `the scorer model \`${said}\` differs from Evani.App’s record \`${rec!.reviewer_model}\`: the record is kept`
    scores.push({ score: sc.score, scorer: rec!.reviewer_model.slice(0, 80) })
    kept.push({ ...sc, scorer: { ...scorer, model: rec!.reviewer_model } })
  }
  return { scores, body: { ...b, scores: kept, ...(mismatch ? { mismatch } : {}) }, mismatch }
}

// A model identity as Evani.App recorded it: { src: tab | evani-app, thread, model }. A typed name alone is refused.
export function modelRecordProblem(r: unknown): string | null {
  if (!isObj(r)) return 'it must be Evani.App’s record of the helper ({ src, thread, model }), not a typed name'
  if (r.src !== 'tab' && r.src !== 'evani-app') return 'its src must be tab or evani-app (whose record of the helper it is)'
  if (!text(r.thread, 120)) return 'it names no helper thread, so the model can’t be confirmed from its session'
  if (!text(r.model, 120)) return 'it has no model'
  return null
}

// A provenance record against the version's own trust record (what Evani.App read from the helpers' sessions when it sent
// the version, and the server checked then): the reviewer's thread must be the one Evani.App recorded, and the model names
// are always the recorded ones, never the body's. A typed reviewer model that differs is kept only as a flagged note.
export function readProvenanceRecord(b: Record<string, unknown>, rec: { reviewer_thread: string; reviewer_model: string; author_thread?: string; author_model: string }): { body: Record<string, unknown>; mismatch: string | null } | string {
  if (b.format !== PROVENANCE_FORMAT) return `A provenance record says "format": "${PROVENANCE_FORMAT}".`
  const models = isObj(b.models) ? b.models : null
  if (!models) return 'A provenance record names its models as Evani.App recorded them.'
  const rv = modelRecordProblem(models.reviewer)
  if (rv) return `A provenance record’s reviewer: ${rv}`
  const reviewer = models.reviewer as Record<string, unknown>
  if (!rec.reviewer_thread || reviewer.thread !== rec.reviewer_thread) return 'A provenance record’s reviewer thread isn’t the one Evani.App recorded when this version was sent, so it was refused.'
  let author: Record<string, unknown> = { src: 'evani-app', model: rec.author_model, ...(rec.author_thread ? { thread: rec.author_thread } : {}) }
  if (models.author !== undefined && !(isObj(models.author) && models.author.src === 'none')) {
    const av = modelRecordProblem(models.author)
    if (av) return `A provenance record’s author: ${av}`
    const a = models.author as Record<string, unknown>
    if (rec.author_thread && a.thread !== rec.author_thread) return 'A provenance record’s author thread isn’t the one Evani.App recorded when this version was sent, so it was refused.'
    author = { ...a, model: rec.author_model }
  }
  const typedRaw = b.typed_reviewer_model
  const typed = typeof typedRaw === 'string' ? typedRaw.trim().slice(0, 120) : ''
  const said = String(reviewer.model ?? '').trim()
  const mismatch = [typed, said].find((t) => t && t !== rec.reviewer_model)
  const note = mismatch ? `the typed reviewer model \`${mismatch}\` differs from Evani.App’s record \`${rec.reviewer_model}\`: the record is kept` : null
  return { body: { ...b, models: { reviewer: { ...reviewer, model: rec.reviewer_model }, author }, mismatch: note }, mismatch: note }
}

// ---- The state of a version, and lineage ----

export type VersionStatus = 'published' | 'earlier' | 'held' | 'rolled-back'
export interface RegistryOfVersion {
  parent?: string | null // the version it was built on (the package's based_on; else what was live when it was sent)
  checks?: RecordLink[] // validation records, oldest first
  recheck_failed_at?: string | null
}

// A version's lifecycle state from what it says (never stored on its own, so old versions need nothing written).
export function lifecycleOf(v: { status: VersionStatus; registry?: RegistryOfVersion | null }): LifecycleState {
  if (v.status === 'published' || v.status === 'earlier') return 'published'
  if (v.status === 'rolled-back') return 'deprecated'
  const last = v.registry?.checks?.at(-1)
  return last?.passed === true ? 'validated' : 'candidate'
}

// The nearest ancestor (by parent) that was published and is still a good earlier version: where a rollback goes. Stops on a
// lineage loop (a cycle is reported, never followed twice).
export function nearestPublishedAncestor(start: string, parentOf: (h: string) => string | null | undefined, stateOf: (h: string) => LifecycleState | null): { to: string | null; cycle: string[] | null } {
  const seen: string[] = [start]
  let h = parentOf(start) ?? null
  while (h) {
    if (seen.includes(h)) return { to: null, cycle: [...seen.slice(seen.indexOf(h)), h] }
    seen.push(h)
    if (stateOf(h) === 'published') return { to: h, cycle: null }
    h = parentOf(h) ?? null
  }
  return { to: null, cycle: null }
}

export const isHash12 = (h: unknown): h is string => typeof h === 'string' && HASH12_RE.test(h)
