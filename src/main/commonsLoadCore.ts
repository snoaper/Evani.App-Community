// Evani.commons "Load in Evani.dev" (docs/evani-commons.md 5.9; the contract is Evani.Dev's docs/EVANI_COMMONS.md
// "Load in Evani.dev"). The tab's Selected asset panel asks, from the owner's own click, to preview an item with every
// block under it in the project's Evani.dev tab. Without Electron (tests/commonsLoad.test.mjs); commons.ts wires it.
//
//   1. the arguments, checked strictly: a library item names its package folder (…/<asset>@<style>-<hash12>, inside the
//      project) and its plan (exactly that folder + ".load.json"); a catalogue material names its id (or exact name) and
//      its plan (…/material.<slug>@<style>.load.json). No path leaves the project, no part is "..", nothing is a shell string;
//   2. a missing plan (packed before plans existed, or a material) is made in the project with the one fixed command
//      `cargo xtask commons load-plan <package> --plan <plan>` (or `--material <m> --style <s> --plan <plan>`); its last
//      stdout line is { ok, plan, problems }. ok: false → { loaded: false } with the problems in plain words;
//   3. the plan (evani-commons-load/1) is read and checked: app.dir with app.features (each a plain feature name, or <plain>/<plain>, Cargo's dependency/feature form) and
//      app.params (kit.<id>.<name>: a number or a short string), or app.game "material-view" for a material;
//   4. app.dir is built for the web with exactly app.features by the one fixed trunk command (the server check's own:
//      --release --no-default-features --features <list> --public-url ./ --dist <out>). With engine.patch set it is built
//      at engine.commit with the package's patch applied (the engine part only, as the server applies it) in a
//      throwaway worktree in Evani.App's own work folder, removed afterwards; the project checkout is never changed (the
//      build's output and cargo's target folder are outside it). Builds wait their turn in the computer queue, start
//      below normal priority and use about 60% of the cores;
//   0. (from any project, docs/evani-commons.md 5.9 "From any project") the click shows the tab and the Evani loading screen at
//      once; an item opens by name in the Evani library page by its start address (no build outside an engine checkout);
//      steps 1 to 5 below are the build route, for an engine checkout only;
//   5. shown in the project's Evani.dev tab (in the game's place, as the material library is), then app.params are set
//      once its page is up. → { loaded: true, where: "tab" } | { loaded: false, reason, fix? }.
//
// Rejects (JSON-RPC errors, commonsCore.ts call): -32007 not the owner's real click (as share), -32602 bad arguments
// (error.message shown as is), -32003 the Evani.dev tab is hidden in that project (it stays hidden).
//
// The click's grant (loadInDevAfter, docs/evani-commons.md 5.9): when the tab must pack the item or write its plan again
// before it can load, the owner's one real click on Load also covers the load that follows. In that click the tab calls
// evani.commons.loadInDevAfter({ item, style, package?, plan? }), which records a one-shot grant here (memory only): this
// project, this tab, this page load (its session: customTabsCore.ts counts each evani/initialize), this library item and
// style, and either the exact package and plan (a repair) or none (a pack: then only a package packed after the click).
// For LOAD_GRANT_MS one loadInDev with no new click that matches it exactly, from the same visible page, is taken as that
// click's; the grant is used up then (whatever the load answers). Anything else is still -32007.

import fs from 'node:fs'
import path from 'node:path'
import { ASSET_KEY_RE, STYLE_RE, type PatchFile } from '../../platform/protocol/commons'
import { cargoAfterProblem, cargoBefore, GIT_CLEAN_ENV, gitAgrees, packageToBuild } from './commonsPatchGate'
import { COMMONS_RPC, type CommonsLoadInDevAfterResult, type CommonsLoadInDevResult } from '../shared/commons'
import type { LoadStage } from '../shared/loadingScreen'

export const LOAD_PLAN_FORMAT = 'evani-commons-load/1'
export const PLAN_SUFFIX = '.load.json'
export const MATERIAL_GAME = 'material-view'
export const MATERIAL_OPEN_PARAM = 'kit.material_view.cat.open'
export const PATCH_FILE = 'patch.diff'
export const MAX_PLAN_BYTES = 1024 * 1024
export const MAX_PATCH_BYTES = 16 * 1024 * 1024
export const MAX_FEATURES = 64
export const MAX_PARAMS = 200
export const PLAN_TIMEOUT_MS = 10 * 60 * 1000
export const BUILD_TIMEOUT_MS = 60 * 60 * 1000
export const GIT_TIMEOUT_MS = 5 * 60 * 1000
// A click's grant (loadInDevAfter): valid this long, used once; at most this many kept at a time.
export const LOAD_GRANT_MS = 5 * 60 * 1000
export const MAX_LOAD_GRANTS = 50
// A pack grant takes only a package packed after the click (its commons.json no older than the click, less this for the clock).
export const PACKED_AFTER_SLACK_MS = 2000

// A project-relative path part: letters, digits and . _ @ - (no spaces, no "..", never only dots).
const PART_RE = /^[A-Za-z0-9_@][A-Za-z0-9._@-]{0,119}$|^\.evani$/
const PACKAGE_NAME_RE = /^([a-z0-9-]+)@([a-z0-9-]+)-([0-9a-f]{12})$/
const MATERIAL_PLAN_RE = /^material\.([a-z0-9._-]{1,80})@([a-z0-9-]{1,40})\.load\.json$/
// A material's catalogue id or exact name (cargo xtask commons load-plan --material takes either): never starts with "-".
const MATERIAL_RE = /^[A-Za-z0-9_][A-Za-z0-9 ,._'()&+-]{0,79}$/
const FEATURE_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/
// A build feature: a plain name, or Cargo's dependency/feature form <plain>/<plain> (exactly one slash, each half a plain name),
// as the stored load plans list them (evani-procedural-lib/sun-and-moon-discs). It only ever reaches cargo/trunk as one argument.
export const featureOk = (f: unknown): f is string => typeof f === 'string' && f.split('/').length <= 2 && f.split('/').every((h) => FEATURE_RE.test(h))
// kit.<id>.<name>, and deeper names such as kit.material_view.cat.open.
const PARAM_RE = /^kit(?:\.[a-z0-9_]{1,60}){2,5}$/
const BLOCK_RE = /^[A-Za-z0-9_:.@-]{1,120}$/
const COMMIT_RE = /^[0-9a-f]{40}$/

// The tab's own slug of a material id (its loadindev.js ldSlug), so the plan's name can be checked against the material.
export const materialSlug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')

export interface LoadArgs {
  kind: 'package' | 'material' | 'library' // library: an item by name (no package, no plan here: the Evani library, or its holder)
  item: string
  style: string
  name: string
  package: string | null // project-relative, '/' separated
  material: string | null
  plan: string // project-relative, '/' separated ('' for a library item by name)
  blocks: string[]
}

// What the owner reads (Evani.Dev's contract note for-evani-app-2.md 4.3): plain words, never a build tool's. The technical
// detail goes to d.log.
export const CANT_OPEN_FIX = 'Open it from the Evani library (Open material library), or load it in the project where it was made.'
export const cantOpenHere = (name: string) => ({ reason: `"${name}" can't be opened from this project yet.`, fix: CANT_OPEN_FIX })
export const notInLibrary = (name: string) => ({ reason: `"${name}" isn't in the Evani library yet, and this computer can't build it.`, fix: 'It opens here once it is published to the Evani library; until then load it in the project where it was made.' })
export const olderEngine = (name: string) => ({ reason: `"${name}" was made with an older engine that isn't on this computer.`, fix: 'Load it in the project where it was made.' })
export const stillDownloading = (name: string) => ({ reason: `The Evani library is still downloading; "${name}" opens when it is here.`, fix: 'Try again in a minute.' })

// The one rule for a catalogue material's id in the library page's start address (Evani.Dev's contract note 3).
export const MATERIAL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/
export const validMaterialId = (id: string): boolean => MATERIAL_ID_RE.test(id) && !id.includes('..')

// Is this folder an engine checkout (the one place a build can run)?
export const ENGINE_MARK = 'tools/xtask/Cargo.toml'

// Where the library page opens an item: the start address' query (the contract: ?open=<material id>, ?asset=<asset key>).
export const startQuery = (kind: 'material' | 'asset', id: string): string => `${kind === 'material' ? 'open' : 'asset'}=${encodeURIComponent(id)}`

// How long the library page gets to open the named item (the owner: a block loads within 30 s, more like 15).
export const START_OPEN_WAIT_MS = 20_000
// How long a library that isn't on this PC yet gets to arrive before the load gives up on it.
export const LIBRARY_FETCH_WAIT_MS = 120_000

// A project-relative path in '/' form, or a reason. Backslashes are taken as separators; nothing absolute, no "..".
export function relPathProblem(raw: unknown, what: string): { rel: string } | { problem: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { problem: `Give ${what} as a path inside the project.` }
  if (raw.length > 400) return { problem: `${what} is too long.` }
  const rel = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('~')) return { problem: `${what} must be inside the project (a relative path), not “${raw}”.` }
  const parts = rel.split('/')
  if (parts.some((p) => !PART_RE.test(p))) return { problem: `${what} may hold only letters, digits and . _ @ - in each part, and no “..”: “${raw}”.` }
  return { rel }
}

export function parseLoadArgs(p: Record<string, unknown>): LoadArgs | { problem: string } {
  const style = p.style
  if (typeof style !== 'string' || !STYLE_RE.test(style)) return { problem: 'Give the canonical art style, e.g. { style: "photoreal" }.' }
  const name = typeof p.name === 'string' ? p.name.trim().slice(0, 120) : ''
  if (!name) return { problem: 'Give the item’s display name ({ name }).' }
  const rawBlocks = p.blocks === undefined ? [] : p.blocks
  if (!Array.isArray(rawBlocks) || rawBlocks.length > 500 || rawBlocks.some((b) => typeof b !== 'string' || !BLOCK_RE.test(b))) return { problem: 'blocks must be a list (up to 500) of the block ids the tab checked as done.' }
  const blocks = rawBlocks as string[]
  const none = (v: unknown) => v === undefined || v === null
  // A library item by name (Evani.Dev's contract note 4.1, shape 3): no package and no plan, both null. One null and one set
  // is still refused below (a package without its plan, or a plan without its package).
  if (typeof p.item === 'string' && !p.item.startsWith('material:') && ASSET_KEY_RE.test(p.item) && none(p.package) && none(p.plan)) {
    return { kind: 'library', item: p.item, style, name, package: null, material: null, plan: '', blocks }
  }
  const plan = relPathProblem(p.plan, 'The load plan')
  if ('problem' in plan) return plan
  if (typeof p.item !== 'string') return { problem: 'Give the item’s library key ({ item }).' }
  if (p.item.startsWith('material:')) {
    const material = typeof p.material === 'string' ? p.material.trim() : ''
    if (!MATERIAL_RE.test(material)) return { problem: 'Give the material’s catalogue id or exact name ({ material }): letters, digits, spaces and , . _ \' ( ) & + -.' }
    if (p.package !== undefined && p.package !== null) return { problem: 'A catalogue material has no package.' }
    const m = MATERIAL_PLAN_RE.exec(path.posix.basename(plan.rel))
    if (!m || m[2] !== style || m[1] !== materialSlug(material)) return { problem: `A material’s load plan is material.${materialSlug(material) || '<id>'}@${style}.load.json in the pack output folder, not “${plan.rel}”.` }
    if (!MATERIAL_RE.test(p.item.slice('material:'.length))) return { problem: 'The material’s item key is material:<id>.' }
    return { kind: 'material', item: p.item, style, name, package: null, material, plan: plan.rel, blocks }
  }
  if (!ASSET_KEY_RE.test(p.item)) return { problem: 'The item must be the library asset key (e.g. rocks-pebbles) or material:<id>.' }
  const pkg = relPathProblem(p.package, 'The package folder')
  if ('problem' in pkg) return pkg
  const m = PACKAGE_NAME_RE.exec(path.posix.basename(pkg.rel))
  if (!m || m[1] !== p.item || m[2] !== style) return { problem: `The package folder must be ${p.item}@${style}-<12 hex> (as cargo xtask commons export names it), not “${path.posix.basename(pkg.rel)}”.` }
  if (plan.rel !== `${pkg.rel}${PLAN_SUFFIX}`) return { problem: `The load plan is the package folder + "${PLAN_SUFFIX}" (${pkg.rel}${PLAN_SUFFIX}), not “${plan.rel}”.` }
  return { kind: 'package', item: p.item, style, name, package: pkg.rel, material: null, plan: plan.rel, blocks }
}

// A click's grant: a library item (a material is never packed, so it loads on the click itself) and its style, with either
// its exact package and plan (a repair: checked as loadInDev checks them) or neither (a pack: the package isn't made yet).
export interface LoadGrantArgs {
  item: string
  style: string
  package: string | null
  plan: string | null
}

export function parseGrantArgs(p: Record<string, unknown>): LoadGrantArgs | { problem: string } {
  if (typeof p.style !== 'string' || !STYLE_RE.test(p.style)) return { problem: 'Give the canonical art style, e.g. { style: "photoreal" }.' }
  if (typeof p.item !== 'string' || !ASSET_KEY_RE.test(p.item)) return { problem: 'A load after packing is for a library item: give its asset key ({ item }, e.g. rocks-pebbles). A catalogue material loads on the click itself.' }
  const none = (v: unknown) => v === undefined || v === null
  if (none(p.package) && none(p.plan)) return { item: p.item, style: p.style, package: null, plan: null }
  if (none(p.package) || none(p.plan)) return { problem: 'Give both the package folder and its load plan (a repair), or neither (a pack).' }
  const a = parseLoadArgs({ item: p.item, style: p.style, name: p.item, package: p.package, plan: p.plan })
  if ('problem' in a) return a
  return { item: a.item, style: a.style, package: a.package, plan: a.plan }
}

// ---- The plan ----

export type PlanApp =
  | { kind: 'build'; dir: string; features: string[]; params: Record<string, number | string> }
  | { kind: 'game'; game: typeof MATERIAL_GAME; params: Record<string, number | string> }

export interface LoadPlan {
  ok: boolean
  problems: string[]
  item: { key: string; style: string; name: string; kind: string }
  engine: { commit: string; patch: string | null } | null
  app: PlanApp
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function paramsOf(raw: unknown): Record<string, number | string> | string {
  if (raw === undefined || raw === null) return {}
  if (!isObj(raw)) return 'its app.params isn’t a list of params'
  const keys = Object.keys(raw)
  if (keys.length > MAX_PARAMS) return `its app.params has more than ${MAX_PARAMS} params`
  const out: Record<string, number | string> = {}
  for (const k of keys) {
    if (!PARAM_RE.test(k)) return `“${k.slice(0, 80)}” isn’t a param name (kit.<id>.<name>)`
    const v = raw[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    else if (typeof v === 'string' && v.length <= 200) out[k] = v
    else return `param “${k}” must be a number or a short text`
  }
  return out
}

// The plan as read, or why it can't be used. ok: false keeps its own problems (the caller answers loaded: false).
export function readPlan(text: string, a: Pick<LoadArgs, 'kind' | 'item'>): LoadPlan | { problem: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { problem: 'its load plan isn’t valid JSON' }
  }
  if (!isObj(raw) || raw.format !== LOAD_PLAN_FORMAT) return { problem: `its load plan isn’t a ${LOAD_PLAN_FORMAT} plan` }
  const problems = Array.isArray(raw.problems) ? raw.problems.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 300)).slice(0, 20) : []
  const item = isObj(raw.item) ? raw.item : {}
  const key = typeof item.key === 'string' ? item.key : ''
  const it = { key, style: typeof item.style === 'string' ? item.style : '', name: typeof item.name === 'string' ? item.name : '', kind: typeof item.kind === 'string' ? item.kind : '' }
  if (raw.ok !== true) return { ok: false, problems: problems.length ? problems : ['its load plan says it can’t be loaded'], item: it, engine: null, app: { kind: 'game', game: MATERIAL_GAME, params: {} } }
  if (a.kind === 'package' ? key !== a.item : !key.startsWith('material:')) return { problem: `its load plan is for “${key || 'another item'}”, not “${a.item}”` }
  const app = isObj(raw.app) ? raw.app : null
  if (!app) return { problem: 'its load plan has no app to load' }
  const params = paramsOf(app.params)
  if (typeof params === 'string') return { problem: params }
  let engine: LoadPlan['engine'] = null
  if (raw.engine !== undefined && raw.engine !== null) {
    if (!isObj(raw.engine)) return { problem: 'its load plan’s engine isn’t readable' }
    const commit = raw.engine.commit
    const patch = raw.engine.patch ?? null
    if (patch !== null && patch !== PATCH_FILE) return { problem: `its load plan names a patch other than ${PATCH_FILE}` }
    if (patch !== null && (typeof commit !== 'string' || !COMMIT_RE.test(commit))) return { problem: 'its load plan has a patch but no full engine commit' }
    engine = { commit: typeof commit === 'string' && COMMIT_RE.test(commit) ? commit : '', patch }
  }
  if (a.kind === 'material') {
    if (app.game !== MATERIAL_GAME) return { problem: `a material opens in the ${MATERIAL_GAME} game, but its load plan names another` }
    if (typeof params[MATERIAL_OPEN_PARAM] !== 'string') return { problem: `its load plan doesn’t say which material to open (${MATERIAL_OPEN_PARAM})` }
    return { ok: true, problems, item: it, engine: null, app: { kind: 'game', game: MATERIAL_GAME, params } }
  }
  if (app.game !== undefined) return { problem: 'a library item is built from its app folder, but its load plan names a game' }
  const dir = relPathProblem(app.dir, 'its app folder')
  if ('problem' in dir) return { problem: dir.problem }
  const features = app.features
  if (!Array.isArray(features) || features.length === 0 || features.length > MAX_FEATURES || features.some((f) => !featureOk(f))) return { problem: `its load plan’s app.features must be 1–${MAX_FEATURES} plain feature names` }
  if (new Set(features).size !== features.length) return { problem: 'its load plan lists a feature twice' }
  return { ok: true, problems, item: it, engine, app: { kind: 'build', dir: dir.rel, features: features as string[], params } }
}

// The last line of `cargo xtask commons load-plan` that is a JSON object: { ok, plan, problems }.
export function lastJsonLine(stdout: string): { ok?: unknown; plan?: unknown; problems?: unknown } | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue
    try {
      const v = JSON.parse(lines[i])
      return isObj(v) ? v : null
    } catch {
      return null
    }
  }
  return null
}

// ---- The fixed commands (never a shell string; every argument checked above) ----

export const loadPlanArgs = (a: LoadArgs): string[] =>
  a.kind === 'material' ? ['xtask', 'commons', 'load-plan', '--material', a.material!, '--style', a.style, '--plan', a.plan] : ['xtask', 'commons', 'load-plan', a.package!, '--plan', a.plan]

export const trunkArgs = (features: readonly string[], dist: string): string[] => ['build', '--release', '--no-default-features', '--features', features.join(','), '--public-url', './', '--dist', dist]

// trunk reads NO_COLOR as its --no-color flag and takes only true or false (the server check's forTrunk, commonsWorker.ts).
export function trunkEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...extra }
  const v = out.NO_COLOR
  if (v !== undefined && v !== 'true' && v !== 'false') {
    if (v === '') delete out.NO_COLOR
    else out.NO_COLOR = 'true'
  }
  return out
}

// About 60% of the cores for cargo, so a load build leaves the PC room (at least one).
export const buildJobs = (cores: number): number => Math.max(1, Math.floor(Math.max(1, cores) * 0.6))

// ---- The desk ----

export interface RunResult {
  code: number | null // null: it didn't start, or ran out of time
  stdout: string
  stderr: string
  error?: string
}

export interface ShowRequest {
  projectId: string
  name: string
  // build: the built folder to serve (index.html inside); game: the engine game the tab opens (the material viewer).
  what: { kind: 'build'; folder: string } | { kind: 'game'; game: typeof MATERIAL_GAME }
  params: Record<string, number | string>
}

// The shared library as a load looks at it (src/main/commons.ts reads it from evaniLibrary.ts and its stamp).
export interface LibraryLook {
  ready: boolean // complete and checked on this PC
  downloading: boolean
  start: { material: boolean; asset: boolean } // its stamp says the page opens ?open= and ?asset= (a library built before it: false)
  has(item: string, style: string): boolean // its list carries <item>@<style> as in-library
}

export interface LoadDeps {
  projectDir(projectId: string): string
  tabShown(projectId: string): boolean // the Evani.dev tab isn't hidden in that project
  // A heavy build's turn in the computer queue; the returned function gives the place back. null: it was cancelled.
  queue(o: { projectId: string; title: string }): Promise<(() => void) | null>
  run(command: string, args: string[], o: { cwd: string; env?: Record<string, string>; timeoutMs: number }): Promise<RunResult>
  buildTarget?(projectId: string, projectDir: string): string | undefined
  workDir(projectDir: string): string // Evani.App's own work folder for this project, outside it (scripts/devWork.mjs)
  cores(): number
  show(r: ShowRequest): Promise<{ ok: true } | { ok: false; reason: string; fix?: string }>
  fs?: Pick<typeof fs, 'existsSync' | 'readFileSync' | 'statSync' | 'realpathSync' | 'mkdirSync' | 'rmSync' | 'writeFileSync'>
  // ---- Load from anywhere (Evani.Dev's contract note for-evani-app-2.md; all optional: without them nothing is shown early
  // and the library route is never taken, which is today's behaviour in an engine checkout) ----
  // The click, before anything else: the project's Evani.dev tab at once, with the Evani loading screen titled `name`.
  // Synchronous and never throwing; the loading screen is on screen within a second (tests/commonsLoadFromAnywhere.test.mjs).
  begin?(r: { projectId: string; name: string }): void
  // The loading screen's stage (the bar), and the one plain line when the load ends without the item.
  screen?(r: { projectId: string; stage: LoadStage; within?: number }): void
  fail?(r: { projectId: string; line: string }): void
  // The shared Evani library on this PC, as the load needs it; null: none can be had (offline, no website).
  library?(): LibraryLook | null
  // Download it now at full speed (the loading screen shows the progress); resolves when it is complete, or gives up.
  fetchLibrary?(onProgress: (fraction: number) => void): Promise<LibraryLook | null>
  // The library page in the tab's place. query null: the page as it is (its list); else the start address ("open=<id>",
  // "asset=<key>"), and `opened` is true only when the page said it opened that item (never for a page that ignored it).
  openLibrary?(r: { projectId: string; name: string; query: string | null; ids: string[]; waitMs: number }): Promise<{ opened: boolean }>
  // Projects on this PC that hold a packed round of this item (any with its package folder under evani/commons/out).
  holders?(item: string, style: string): { dir: string; package: string }[]
  // A catalogue material's id from its id or exact name (an old board named it), or null.
  materialId?(nameOrId: string): string | null
  newId(): string
  now?(): number
  log?(line: string): void
}

export type LoadAnswer = { result: CommonsLoadInDevResult } | { error: { code: number; message: string } }
export type GrantAnswer = { result: CommonsLoadInDevAfterResult } | { error: { code: number; message: string } }

// Who calls (commonsCore.ts call): gesture = a real click on the visible tab just now; hidden = a hidden copy (an agent's action)
// or the background copy; visible = the tab's own page, shown; session = this load of that page (customTabsCore.ts).
export interface LoadCtx {
  projectId: string
  tabId?: string
  session?: string
  gesture: boolean
  hidden: boolean
  visible?: boolean
}

const NEEDS_CLICK = 'Loading in Evani.dev needs a click on Load in Evani.dev in the visible tab.'

const no = (reason: string, fix?: string): LoadAnswer => ({ result: { loaded: false, reason, ...(fix ? { fix } : {}) } })
const reject = (code: number, message: string): LoadAnswer => ({ error: { code, message } })

// Is `p` (resolved through links) inside `root`?
export function insideFolder(root: string, p: string): boolean {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The plain words for a failed command: the lines that say error, else its last lines.
export function failureWords(r: RunResult): string {
  if (r.error) return r.error
  const lines = `${r.stderr}\n${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const errs = lines.filter((l) => /error/i.test(l)).slice(0, 2)
  return (errs.length ? errs : lines.slice(-2)).join(' ').slice(0, 300) || `it stopped with code ${r.code}`
}

export function createCommonsLoad(d: LoadDeps) {
  const f = d.fs ?? fs
  let busy: string | null = null

  // A path inside the project (through links too), or null.
  const within = (root: string, rel: string): string | null => {
    const abs = path.resolve(root, ...rel.split('/'))
    if (!insideFolder(root, abs)) return null
    try {
      const real = f.realpathSync(abs)
      if (!insideFolder(f.realpathSync(root), real)) return null
    } catch {
      // Not there (yet): its folder must be inside.
      try {
        const parent = f.realpathSync(path.dirname(abs))
        if (!insideFolder(f.realpathSync(root), parent)) return null
      } catch {
        // The folder isn't there either: still inside by name.
      }
    }
    return abs
  }

  // ---- A click's grant (loadInDevAfter): one load that follows the click's pack or repair, with no new click ----
  const now = () => (d.now ? d.now() : Date.now())
  const grants = new Map<string, LoadGrantArgs & { at: number; until: number }>()
  // Only the tab's own visible page, with its tab and page load known; never a hidden or background copy.
  const pageOf = (ctx: LoadCtx): string | null =>
    !ctx.hidden && ctx.visible === true && typeof ctx.tabId === 'string' && ctx.tabId && typeof ctx.session === 'string' && ctx.session ? `${ctx.projectId}\n${ctx.tabId}\n${ctx.session}` : null
  const grantKey = (page: string, item: string, style: string) => `${page}\n${item}@${style}`
  const prune = (t: number) => {
    for (const [k, g] of grants) if (t > g.until) grants.delete(k)
  }

  function grant(ctx: LoadCtx, p: Record<string, unknown>): GrantAnswer {
    const page = pageOf(ctx)
    if (!ctx.gesture || !page) return { error: { code: COMMONS_RPC.needsClick, message: NEEDS_CLICK } }
    const g = parseGrantArgs(p)
    if ('problem' in g) return { error: { code: COMMONS_RPC.invalidParams, message: g.problem } }
    const t = now()
    prune(t)
    const key = grantKey(page, g.item, g.style)
    grants.delete(key) // a new click on the same item replaces its grant
    while (grants.size >= MAX_LOAD_GRANTS) grants.delete(grants.keys().next().value as string)
    const until = t + LOAD_GRANT_MS
    grants.set(key, { ...g, at: t, until })
    d.log?.(`[commons] load in Evani.dev: ${g.item}@${g.style} may load once after its ${g.package ? 'plan is written again' : 'pack'} (until ${new Date(until).toISOString()})`)
    return { result: { granted: true, until, item: g.item, style: g.style, package: g.package, plan: g.plan } }
  }

  // Was this no-click call covered by a click's grant? Used up when it matches (a call that doesn't match leaves it).
  function useGrant(ctx: LoadCtx, a: LoadArgs): boolean {
    const page = pageOf(ctx)
    if (!page || a.kind !== 'package') return false
    const key = grantKey(page, a.item, a.style)
    const g = grants.get(key)
    if (!g) return false
    if (now() > g.until) {
      grants.delete(key)
      return false
    }
    if (g.package !== null) {
      if (a.package !== g.package || a.plan !== g.plan) return false
    } else {
      // A pack: only a package packed after the click (its commons.json written since), inside the project.
      const pkgAbs = within(d.projectDir(ctx.projectId), a.package!)
      try {
        if (!pkgAbs || f.statSync(path.join(pkgAbs, 'commons.json')).mtimeMs < g.at - PACKED_AFTER_SLACK_MS) return false
      } catch {
        return false
      }
    }
    grants.delete(key)
    d.log?.(`[commons] load in Evani.dev: ${a.item}@${a.style} loads on the click that packed it (grant used)`)
    return true
  }

  const isEngine = (dir: string): boolean => {
    try {
      return f.existsSync(path.join(dir, ...ENGINE_MARK.split('/')))
    } catch {
      return false
    }
  }

  // The click (Evani.Dev's contract note section 7): the tab and the Evani loading screen come first, before the arguments are
  // read, a plan is made, the queue is asked or anything is built. Not while another load is running (its screen stays) and
  // not for a hidden tab (it stays hidden). Never throws.
  function begin(ctx: LoadCtx, p: Record<string, unknown>): boolean {
    if (!d.begin || busy || !d.tabShown(ctx.projectId)) return false
    const name = (typeof p.name === 'string' ? p.name.trim().slice(0, 120) : '') || 'Evani'
    try {
      d.begin({ projectId: ctx.projectId, name })
      return true
    } catch (e) {
      d.log?.(`[commons] load in Evani.dev: the loading screen didn’t start (${(e as Error).message})`)
      return false
    }
  }

  async function load(ctx: LoadCtx, p: Record<string, unknown>): Promise<LoadAnswer> {
    if (ctx.hidden || (!ctx.gesture && !pageOf(ctx))) return reject(COMMONS_RPC.needsClick, NEEDS_CLICK)
    let began = ctx.gesture ? begin(ctx, p) : false
    const a = parseLoadArgs(p)
    if (!ctx.gesture && ('problem' in a || !useGrant(ctx, a))) return reject(COMMONS_RPC.needsClick, NEEDS_CLICK)
    if (!ctx.gesture) began = begin(ctx, p)
    // Whatever it answers, a load that ends without the item says why once, on the loading screen's page.
    const end = (answer: LoadAnswer): LoadAnswer => {
      if (began) {
        const line = 'error' in answer ? answer.error.message : answer.result.loaded ? '' : answer.result.reason
        if (line) d.fail?.({ projectId: ctx.projectId, line })
      }
      return answer
    }
    if ('problem' in a) return end(reject(COMMONS_RPC.invalidParams, a.problem))
    const say = (stage: LoadStage, within?: number): void => {
      if (!began) return
      try {
        d.screen?.({ projectId: ctx.projectId, stage, within })
      } catch {
        // The screen is only a courtesy; the load goes on.
      }
    }
    const answer = await loadArgs(ctx, a, say)
    // Loaded on a new click: a grant for the same item on this page has nothing left to cover.
    if (ctx.gesture && 'result' in answer && answer.result.loaded) {
      const page = pageOf(ctx)
      if (page) grants.delete(grantKey(page, a.item, a.style))
    }
    return end(answer)
  }

  type Say = (stage: LoadStage, within?: number) => void
  const loadedIn = (where: 'tab' | 'library'): LoadAnswer => ({ result: { loaded: true, where } })

  async function loadArgs(ctx: LoadCtx, a: LoadArgs, say: Say): Promise<LoadAnswer> {
    if (!d.tabShown(ctx.projectId)) return reject(COMMONS_RPC.tabHidden, 'The Evani.dev tab is hidden in this project, so nothing was loaded. Show it again (Customize tabs) to load items there.')
    const root = d.projectDir(ctx.projectId)
    let planAbs: string | null = null
    let pkgAbs: string | null = null
    if (a.kind !== 'library') {
      planAbs = within(root, a.plan)
      pkgAbs = a.package ? within(root, a.package) : null
      if (!planAbs || (a.package && !pkgAbs)) return reject(COMMONS_RPC.invalidParams, 'The package and its load plan must be inside the project folder.')
      if (pkgAbs && !(f.existsSync(pkgAbs) && f.statSync(pkgAbs).isDirectory() && f.existsSync(path.join(pkgAbs, 'commons.json')))) return no(`“${a.name}” has no packed round at ${a.package}.`, 'Pack its best round again (Send packs it), then load it.')
    }
    if (busy) return no(`Evani.App is already loading “${busy}” in Evani.dev.`, 'Wait for it to show, then try again.')
    busy = a.name
    try {
      say('preparing')
      if (a.kind === 'material') return await material(ctx.projectId, root, a, planAbs!, say)
      // An item that is not in the engine checkout it was packed in is opened by name, never built here.
      if (a.kind === 'library' || !isEngine(root)) return await byName(ctx.projectId, a, say)
      return await loadNow(ctx.projectId, root, a, planAbs!, pkgAbs, say)
    } finally {
      busy = null
    }
  }

  // ---- The library route (Evani.Dev's contract note 4.2): nothing is built; the item opens by name in the Evani library page ----

  type Why = 'no-library' | 'downloading' | 'not-listed' | 'no-start' | 'not-opened'
  const TIMED_OUT = Symbol('timed out')
  const raced = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT | null> =>
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(TIMED_OUT), ms)
      t.unref?.()
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        () => (clearTimeout(t), resolve(null))
      )
    })

  // Open `a` in the library page by its start address. { ok: true } only when the page said it opened the item.
  async function inLibrary(projectId: string, a: { kind: 'material' | 'asset'; id: string; item: string; style: string; name: string }, say: Say): Promise<{ ok: true } | { ok: false; why: Why }> {
    if (!d.library || !d.openLibrary) return { ok: false, why: 'no-library' }
    let lib = d.library()
    if (!lib || !lib.ready) {
      // Not on this PC yet: download it now, the loading screen showing how far it has got.
      if (!d.fetchLibrary) return { ok: false, why: 'no-library' }
      say('fetching', 0)
      const got = await raced(d.fetchLibrary((fraction) => say('fetching', fraction)), LIBRARY_FETCH_WAIT_MS)
      // Still arriving after the wait (or says so): the downloading line; nothing to wait for (offline, no website): none.
      if (got === TIMED_OUT) return { ok: false, why: 'downloading' }
      if (!got || !got.ready) return { ok: false, why: got?.downloading ? 'downloading' : 'no-library' }
      lib = got
    }
    if (a.kind === 'asset' && !lib.has(a.item, a.style)) return { ok: false, why: 'not-listed' }
    const stamped = a.kind === 'material' ? lib.start.material : lib.start.asset
    if (!stamped) {
      // Built before the start address: the page can't be told which item; show it as it is (its list) and say so plainly.
      d.log?.(`[commons] load in Evani.dev: the saved Evani library has no start address for ${a.kind === 'material' ? 'materials' : 'items'} (it was built before it)`)
      await d.openLibrary({ projectId, name: a.name, query: null, ids: [], waitMs: 0 }).catch(() => ({ opened: false }))
      return { ok: false, why: 'no-start' }
    }
    say('ready')
    const ids = a.kind === 'material' ? [a.id] : [a.id, `${a.item}@${a.style}`]
    const r = await d.openLibrary({ projectId, name: a.name, query: startQuery(a.kind, a.id), ids, waitMs: START_OPEN_WAIT_MS }).catch((e: Error) => {
      d.log?.(`[commons] load in Evani.dev: the library page didn’t open “${a.name}” (${e.message})`)
      return { opened: false }
    })
    if (r.opened) return { ok: true }
    d.log?.(`[commons] load in Evani.dev: the library page didn’t say it opened ${a.id} within ${START_OPEN_WAIT_MS / 1000} s`)
    return { ok: false, why: 'not-opened' }
  }

  const whyWords = (why: Why, name: string): { reason: string; fix?: string } =>
    why === 'downloading' ? stillDownloading(name) : why === 'not-listed' || why === 'no-library' ? notInLibrary(name) : cantOpenHere(name)

  // A catalogue material (shape 1): the library page first (never cargo, git or trunk); an engine checkout keeps today's path.
  async function material(projectId: string, root: string, a: LoadArgs, planAbs: string, say: Say): Promise<LoadAnswer> {
    const m = a.material ?? ''
    const id = validMaterialId(m) ? m : (d.materialId?.(m) ?? null)
    let why: Why = 'no-library'
    if (id && validMaterialId(id)) {
      const r = await inLibrary(projectId, { kind: 'material', id, item: a.item, style: a.style, name: a.name }, say)
      if (r.ok) return loadedIn('library')
      why = r.why
    }
    if (isEngine(root)) return loadNow(projectId, root, a, planAbs, null, say)
    // Nothing to build outside the engine: the plain line (a material is never "not in the library": it is in the catalogue).
    const w = why === 'downloading' ? stillDownloading(a.name) : cantOpenHere(a.name)
    return no(w.reason, w.fix)
  }

  // A library item by name (shape 3, or a packed item outside its engine checkout): the library page when it carries the
  // item, else a packed round held by an engine checkout on this PC (built there), else the plain line.
  async function byName(projectId: string, a: LoadArgs, say: Say): Promise<LoadAnswer> {
    const r = await inLibrary(projectId, { kind: 'asset', id: a.item, item: a.item, style: a.style, name: a.name }, say)
    if (r.ok) return loadedIn('library')
    for (const h of d.holders?.(a.item, a.style) ?? []) {
      if (!isEngine(h.dir)) continue
      const planRel = `${h.package}${PLAN_SUFFIX}`
      const pkgAbs = within(h.dir, h.package)
      const planAbs = within(h.dir, planRel)
      if (!pkgAbs || !planAbs || !f.existsSync(path.join(pkgAbs, 'commons.json'))) continue
      d.log?.(`[commons] load in Evani.dev: ${a.item}@${a.style} is not in the library; building it from ${h.dir}`)
      return loadNow(projectId, h.dir, { ...a, kind: 'package', package: h.package, plan: planRel }, planAbs, pkgAbs, say)
    }
    const w = whyWords(r.why, a.name)
    return no(w.reason, w.fix)
  }

  async function loadNow(projectId: string, root: string, a: LoadArgs, planAbs: string, pkgAbs: string | null, say: Say): Promise<LoadAnswer> {
    // 1. The plan, made first when it is missing (one fixed cargo command in the engine checkout; never anywhere else).
    if (!f.existsSync(planAbs)) {
      if (!isEngine(root)) {
        const w = cantOpenHere(a.name)
        return no(w.reason, w.fix)
      }
      d.log?.(`[commons] load in Evani.dev: making the load plan of ${a.item}@${a.style}`)
      const r = await d.run('cargo', loadPlanArgs(a), { cwd: root, timeoutMs: PLAN_TIMEOUT_MS })
      const last = lastJsonLine(r.stdout)
      if (!last) {
        d.log?.(`[commons] load in Evani.dev: the load plan of ${a.item}@${a.style} wasn’t made: ${failureWords(r)}`)
        const w = cantOpenHere(a.name)
        return no(w.reason, w.fix)
      }
      if (last.ok !== true) {
        const problems = Array.isArray(last.problems) ? last.problems.filter((x): x is string => typeof x === 'string').slice(0, 8) : []
        return no(`“${a.name}” can’t be loaded yet: ${problems.length ? problems.join('; ') : 'its load plan says it can’t be loaded'}.`, 'Fix what it names (in the Tree or the catalogue), pack it again, then load it.')
      }
      if (!f.existsSync(planAbs)) return no(`The load plan of “${a.name}” wasn’t written where the tab expects it (${a.plan}).`)
    }
    // 2. The plan, read and checked.
    let text: string
    try {
      if (f.statSync(planAbs).size > MAX_PLAN_BYTES) return no(`The load plan of “${a.name}” is too big to read.`)
      text = String(f.readFileSync(planAbs, 'utf8'))
    } catch (e) {
      return no(`Evani.App couldn’t read the load plan of “${a.name}” (${(e as Error).message}).`)
    }
    const plan = readPlan(text, a)
    if ('problem' in plan) return no(`“${a.name}” can’t be loaded: ${plan.problem}.`, 'Pack it again so its load plan is written anew, then load it.')
    if (!plan.ok) return no(`“${a.name}” can’t be loaded yet: ${plan.problems.join('; ')}.`, 'Fix what it names (in the Tree or the catalogue), pack it again, then load it.')
    // 3. A material: the material viewer, then its params.
    if (plan.app.kind === 'game') {
      say('ready')
      return shown(await d.show({ projectId, name: a.name, what: { kind: 'game', game: plan.app.game }, params: plan.app.params }), a.name)
    }
    // 4. A library item: built for the web with exactly its features (only in an engine checkout: it is the one place that can).
    const built = await build(projectId, root, a, plan as LoadPlan & { app: Extract<PlanApp, { kind: 'build' }> }, pkgAbs!, say)
    if ('answer' in built) return built.answer
    say('ready')
    return shown(await d.show({ projectId, name: a.name, what: { kind: 'build', folder: built.folder }, params: plan.app.params }), a.name)
  }

  function shown(r: { ok: true } | { ok: false; reason: string; fix?: string }, name: string): LoadAnswer {
    if (r.ok) return { result: { loaded: true, where: 'tab' } }
    return no(r.reason || `“${name}” didn’t show in the Evani.dev tab.`, r.fix)
  }

  async function build(projectId: string, root: string, a: LoadArgs, plan: LoadPlan & { app: Extract<PlanApp, { kind: 'build' }> }, pkgAbs: string, say: Say): Promise<{ folder: string } | { answer: LoadAnswer }> {
    const work = d.workDir(root)
    const id = d.newId().replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'load'
    const dist = path.join(work, `preview-${a.item}@${a.style}`)
    const target = d.buildTarget?.(projectId, root) ?? path.join(work, 'target')
    const atCommit = plan.engine?.patch ? plan.engine.commit : null
    let patchText = ''
    let patchFiles: PatchFile[] = []
    if (atCommit) {
      // The patch only from inside the package folder (through links too), and only its engine part (the server's rule).
      const patchAbs = path.join(pkgAbs, PATCH_FILE)
      let real: string
      try {
        real = f.realpathSync(patchAbs)
      } catch {
        return { answer: no(`“${a.name}”’s package has no ${PATCH_FILE}, but its load plan needs it.`, 'Pack it again, then load it.') }
      }
      if (!insideFolder(f.realpathSync(pkgAbs), real) || !f.statSync(real).isFile()) return { answer: no(`“${a.name}”’s ${PATCH_FILE} isn’t a file inside its package.`) }
      if (f.statSync(real).size > MAX_PATCH_BYTES) return { answer: no(`“${a.name}”’s ${PATCH_FILE} is too big.`) }
      // The whole package held to Evani.commons's code checks first, the website's own (docs/evani-commons.md 2.5): its
      // patch read strictly, only the engine folders and file kinds, the files commons.json lists, no code that reaches
      // outside the asset. A package from another maker that fails is never applied or built.
      const checked = packageToBuild(pkgAbs)
      if ('problem' in checked) return { answer: no(`“${a.name}” can’t be loaded: ${checked.problem}.`, 'Only a package that passes Evani.commons’s checks is built on this PC. Pack it again from a round that does.') }
      patchText = checked.engine
      patchFiles = checked.engineFiles
    }
    const release = await d.queue({ projectId, title: `Evani.commons: load “${a.name}” in Evani.dev` })
    if (!release) return { answer: no(`Loading “${a.name}” was stopped while it waited for the computer.`) }
    say('building')
    const wt = atCommit ? path.join(work, `engine-${atCommit.slice(0, 12)}-${id}`) : null
    try {
      f.mkdirSync(work, { recursive: true })
      let buildRoot = root
      if (wt) {
        d.log?.(`[commons] load in Evani.dev: ${a.item}@${a.style} at engine ${atCommit!.slice(0, 12)} with its patch`)
        const add = await d.run('git', ['-C', root, 'worktree', 'add', '--detach', wt, atCommit!], { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
        if (add.code !== 0) {
          d.log?.(`[commons] load in Evani.dev: couldn’t check out engine ${atCommit!.slice(0, 12)} for ${a.item}@${a.style}: ${failureWords(add)}`)
          const w = olderEngine(a.name)
          return { answer: no(w.reason, w.fix) }
        }
        buildRoot = wt
        if (patchText.trim()) {
          const file = path.join(work, `load-${id}.patch`)
          f.writeFileSync(file, patchText)
          // git's own reading of the very file it applies, held to what the check read (never a file the check didn't see).
          const differs = await gitAgrees(d.run, file, patchFiles, work, GIT_TIMEOUT_MS)
          if (differs !== null) {
            f.rmSync(file, { force: true })
            return { answer: no(`“${a.name}” can’t be loaded: ${differs}, so its patch isn’t applied.`) }
          }
          // The engine's own Cargo.toml copies the patch changes, read before and after it: only [features] may differ.
          const cargo = cargoBefore(wt, patchFiles, f)
          const check = await d.run('git', ['-C', wt, 'apply', '--check', '--whitespace=nowarn', file], { cwd: wt, env: { ...GIT_CLEAN_ENV }, timeoutMs: GIT_TIMEOUT_MS })
          const applied = check.code === 0 ? await d.run('git', ['-C', wt, 'apply', '--whitespace=nowarn', file], { cwd: wt, env: { ...GIT_CLEAN_ENV }, timeoutMs: GIT_TIMEOUT_MS }) : check
          try {
            f.rmSync(file, { force: true })
          } catch {
            // Its folder is Evani.App's own; Disk clean-up takes it later.
          }
          if (applied.code !== 0) return { answer: no(`“${a.name}”’s patch doesn’t apply to engine commit ${atCommit!.slice(0, 12)}: ${failureWords(applied)}.`, 'Pack it again from an up-to-date round, then load it.') }
          const outside = cargoAfterProblem(wt, cargo, f)
          if (outside !== null) return { answer: no(`“${a.name}” can’t be loaded: ${outside}`, 'Only a package that passes Evani.commons’s checks is built on this PC. Pack it again from a round that does.') }
        }
      }
      const appAbs = within(buildRoot, plan.app.dir)
      if (!appAbs || !f.existsSync(path.join(appAbs, 'index.html'))) return { answer: no(`The app to build (${plan.app.dir}) isn’t in this engine${wt ? ` at ${atCommit!.slice(0, 12)}` : ''}.`, 'Update the engine in this project, then try again.') }
      f.rmSync(dist, { recursive: true, force: true })
      d.log?.(`[commons] load in Evani.dev: building ${plan.app.dir} with ${plan.app.features.join(',')}`)
      const r = await d.run('trunk', trunkArgs(plan.app.features, dist), { cwd: appAbs, env: { CARGO_TARGET_DIR: target, CARGO_BUILD_JOBS: String(buildJobs(d.cores())), EVANI_ENGINE_ROOT: buildRoot }, timeoutMs: BUILD_TIMEOUT_MS })
      if (r.code !== 0) return { answer: no(`“${a.name}” didn’t build: ${failureWords(r)}.`, r.code === null && !r.error ? 'The build ran out of time; try again when the computer is less busy.' : 'Check that trunk and the wasm target are installed (the engine’s setup), then try again.') }
      if (!f.existsSync(path.join(dist, 'index.html'))) return { answer: no(`“${a.name}” built, but its page wasn’t made.`) }
      return { folder: dist }
    } finally {
      if (wt) {
        const rm = await d.run('git', ['-C', root, 'worktree', 'remove', '--force', wt], { cwd: root, timeoutMs: GIT_TIMEOUT_MS }).catch(() => null)
        if (!rm || rm.code !== 0) d.log?.(`[commons] load in Evani.dev: the throwaway engine copy ${wt} wasn’t removed (${rm ? failureWords(rm) : 'git didn’t run'})`)
      }
      release()
    }
  }

  return { load, grant, busy: () => busy }
}

export type CommonsLoad = ReturnType<typeof createCommonsLoad>
