// Evani.commons: every scene flies before it is handed in, and its page is its round's own scene (docs/commons-scene-fly.md,
// docs/commons-fly-from-round.md; the owner's confirmed brief "Free-fly camera for every published scene", 2026-12-07; his
// words of 2026-12-09: "The render that took the image should be what we released in the fly around, and I would expect the
// starting position of the camera to be the starting position of that rendered image", and "the trusted reviewers in Evani
// Commons set all this up and pass it on to the site"; Bible REPO-09). The engine's half: Evani.Dev docs/SCENES.md "A fly
// site is its round's own build".
//
// In the trusted round (the pack runs only for a trusted verdict), a scene's package is built by the engine's single-package
// command, `cargo xtask commons fly <package> --out <site> --json --scratch <dir>`, run from the project's own checkout: the
// engine makes its own throwaway copy at the package's engine.commit with its patch (checked against code.sha256), and builds the
// package's own render app with the round's scene, started at view 0. The page is then opened in Evani.App's own hidden, muted,
// headless browser, served from a 127.0.0.1 port of its own, and checked here:
//   - the engine's ready marker (`window.__evaniFly`): free-fly, ready, no character;
//   - its stamp names the very scene its package's pictures were made in (app, scene, engine commit, patch) and starts at the
//     render camera, and the page really starts there (protocol/commonsFly.ts flyRoundProblem);
//   - it loads the Evani loading screen first (flyLoaderProblem) and fits the caps;
//   - the round's trusted reviewer looks at its untouched first frame beside the round's render picture (flyLook.ts) and finds
//     them the same scene from the same place.
// Anything else is refused. A pass is kept by the package's content hash, with the site and what was found (`fly_round`), so the
// send carries the very page that was checked. Nothing here starts a helper, asks anyone or changes the project's files. No
// Electron (tests/commonsFlow/sceneFly.test.mjs).

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { writeStoredZip, type ZipFile } from '../../../platform/protocol/strictZip.ts'
import { cargoChangeProblem, contentHashOf, splitPatch } from '../../../platform/protocol/commons.ts'
import { applyPatch, parsePatch } from '../../../platform/protocol/commonsRebase.ts'
import { GIT_CLEAN_ENV, gitAgrees, isCargo, packageToBuild } from '../commonsPatchGate.ts'
import {
  FLY_ALLOW,
  FLY_ENTRY,
  FLY_MAX_FILE_BYTES,
  FLY_MAX_FILES,
  FLY_MAX_ZIP_BYTES,
  FLY_READY_MS,
  FLY_ROUND_FORMAT,
  FLY_SANDBOX,
  FLY_STAMP_FILE,
  FLY_START_FILE,
  flyFrameHeaders,
  flyLoaderProblem,
  flyPathProblem,
  flyRenderOf,
  flyRoundProblem,
  flyStampProblem,
  flyStampRound,
  flyTypeOf,
  isContentHash,
  readFlyCamera,
  type FlyCamera,
  type FlyCarried,
  type FlyCheck,
  type FlyRound
} from '../../../platform/protocol/commonsFly.ts'
import { readAnswer } from './engine.ts'
import type { StepOutcome } from './runner.ts'

export interface FlyRun {
  code: number | null
  stdout: string
  stderr: string
  error?: string
}
// The pose the page reports for its view-0 camera before anyone flies (`evani-fly-start`): no picture shape.
export type FlyPose = Omit<FlyCamera, 'aspect'>
// What the hidden browser saw: the engine's marker as the page last had it, how long after the page opened it was ready, the
// page's own errors, the view-0 pose it reported, and its untouched first frame (a JPEG at the size asked) once the engine
// said the picture was final. `unavailable`: Evani.App could not open a hidden browser at all (never the round's fault).
export type FlyBrowse = { fly: { mode?: unknown; ready?: unknown; character?: unknown } | null; ms: number | null; errors: string[]; start?: FlyPose | null; frame?: Buffer | null } | { unavailable: string }
// The trusted reviewer's look (flyLook.ts): the model that answered (as the call's own usage record names it), whether the
// first frame is the render picture's scene from its camera, and what differs at the renderer level. `unavailable`: no trusted
// model could look now (never the round's fault: it waits).
export type FlyLookAnswer = { by: string; same: boolean; differences: string; why: string } | { unavailable: string }
export interface FlyDeps {
  projectDir: string
  // Evani.App's own work folder for this project, outside it (scripts/devWork.mjs): the engine's scratch copies, the sites.
  workDir: string
  // The command that runs cargo (in the app: node run-low.mjs cargo, so it starts below normal priority).
  cargo?: string[]
  // `whole`: `env` is the command's whole environment (nothing of Evani.App's own is added): the build's (flyBuildEnv).
  run(command: string, args: string[], o: { cwd: string; env?: Record<string, string>; whole?: boolean; timeoutMs: number }): Promise<FlyRun>
  // The environment the build's scrubbed one is taken from (left out: this process's).
  env?: NodeJS.ProcessEnv
  // A heavy build's turn in the computer queue; the function gives the place back. null: it was cancelled.
  queue(title: string): Promise<(() => void) | null>
  cores(): number
  // A free local port for the engine's own check of the page (left out: one the system gives).
  port?(): Promise<number>
  // `width`, `height`: the size of view 0 in the round picture, so the first frame has its shape.
  browse(siteDir: string, o: { width: number; height: number }): Promise<FlyBrowse>
  // The round's trusted reviewer looks at the two pictures (files). `model`: the round's own reviewer model. `panel`: 'left'
  // when the render picture is a two-view sheet (view 0 is its left half).
  look(i: { model: string | null; picture: string; frame: string; block: string; panel?: RenderPanel }): Promise<FlyLookAnswer>
  now(): number
  log?(line: string): void
}
// What the check needs of the round: its id, number, block and, for the look, its reviewer's model.
export interface FlyRoundRef {
  round: string
  n: number
  block: string
  review?: { reviewer?: { model?: string | null } | null } | null
}
export type FlyAnswer = { scene: false } | { scene: true; check: FlyCheck; round: FlyRound | null; zip: Buffer | null } | { out: StepOutcome }
export interface SceneFly {
  // `at`: the step that asks (a pack refusal goes back to the round's author; a send refusal is the send's).
  check(round: FlyRoundRef, packageDir: string, at: 'pack' | 'send'): Promise<FlyAnswer>
}

export const FLY_BUILD_TIMEOUT_MS = 60 * 60_000
// The build's environment (the security review of 2026-12-09, B1): building applies a package's code change and compiles it, and
// code can read its environment at build time (`env!`), so the build gets only what Windows, the Rust toolchain, git, node and
// the engine's own headless check need to find their programs and folders. Nothing else passes: no API key, token, password or
// cloud credential (AWS_*, ANTHROPIC_*, CLOUDFLARE_*, GITHUB_*, …), no AWS profile, no pointer to a user config (AWS_CONFIG_FILE,
// NPM_CONFIG_*, CLAUDE_CONFIG_DIR, GIT_CONFIG_*), no Evani.App setting. Names are matched as Windows does, whatever their case.
export const FLY_BUILD_ENV_NAMES: readonly string[] = [
  // Windows itself: where it is, where programs and temporary files go, what the machine is.
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'PATH', 'TEMP', 'TMP', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  // The user's folders (where rustup, cargo and git keep their own homes, and Chrome looks for itself).
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ALLUSERSPROFILE',
  // The Rust toolchain's own homes and choice.
  'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN',
  // The engine's check's browser (bench-runner/chrome.mjs) and run-low's live-stream flag.
  'EVANI_CHROME', 'EVANI_LIVE_FLAG'
]
export function flyBuildEnv(source: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const keep = new Set(FLY_BUILD_ENV_NAMES.map((n) => n.toUpperCase()))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(source)) if (typeof v === 'string' && keep.has(k.toUpperCase())) out[k] = v
  return { ...out, ...extra }
}
// What a project's engine needs to build a scene's page from its round (Evani.Dev docs/SCENES.md "A fly site is its round's
// own build"): a file and a line it must hold. Older engines composed a page in another app, which is never sent again.
export const FLY_NEEDS: readonly (readonly [string, string, string])[] = [
  ['tools/xtask/src/commons_fly_round.rs', 'pub fn build(', 'the round build of fly-around pages (commons_fly_round.rs)'],
  ['tools/xtask/src/commons_fly.rs', '"--scratch"', 'the single-package fly step with its own scratch copy'],
  ['tools/xtask/fly-carry/evani_fly_carry.rs', 'pub fn carry(', 'the free-fly carry for rounds from before free-fly'],
  ['crates/evani-core/src/fly/run.rs', 'pub fn install(', 'the engine’s free-fly camera']
]
// The engine's own check of the page it built (`proof.check`: scene-fly-check.mjs at the round picture's size, beside its
// picture, with the likeness grid) failed for a reason of the PC, not the page: it waits and tries again.
const ENGINE_CHECK_BUSY = /not ready to shoot|no evani-fly line|node could not start|gave no result|could not start|ran out of time|EADDRINUSE/i
// A free 127.0.0.1 port for the engine's own check (its default 8180 may be another run's; never 8096, the owner's Evani.dev tab).
async function freePort(): Promise<number> {
  for (let n = 0; n < 5; n++) {
    const port = await new Promise<number>((ok, fail) => {
      const s = net.createServer()
      s.once('error', fail)
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port
        s.close(() => ok(p))
      })
    })
    if (port !== 8096) return port
  }
  return 8181
}
const PROOF_FILE = 'proof.json'
const PROOF_V = 2
// The size the first frame is taken at when the package doesn't say its picture's.
const DEFAULT_PICTURE = { width: 1024, height: 576 }
const ROUND_PICTURE_RE = /^rounds\/round([1-9][0-9]?)(?:-v([1-9]))?\.jpg$/
const line = (v: unknown, fallback: string, max = 300): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
  return s || fallback
}
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex')
const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Where view 0 is in a round picture. A two-view round sheet (the engine's guide "Two views": view 0 left, view 1 right, each
// half the width) holds view 0 in its left half; Evani.Dev's round build checks its page at that half's size by the same rule
// (commons_fly_round.rs: a picture at least 1.8 times as wide as it is high).
export type RenderPanel = 'whole' | 'left'
export const renderPanelOf = (width: number, height: number): RenderPanel => (width >= 1.8 * height ? 'left' : 'whole')

// The package's own render picture of view 0 (the website's "Server render"): its round's picture, as the website picks it
// (server commons.ts makerPictures: the package's own round, else its latest), with its size from the manifest's list.
// `width`, `height`: view 0's own size in it (its left half on a two-view sheet); `sheet`: the whole picture's.
export function renderPictureOf(packageDir: string, manifest: Record<string, any>): { file: string; rel: string; width: number; height: number; panel: RenderPanel; sheet: { width: number; height: number } } | null {
  let names: string[]
  try {
    names = fs.readdirSync(path.join(packageDir, 'rounds')).map((n) => `rounds/${n}`)
  } catch {
    return null
  }
  const views0 = names.map((n) => ({ n, m: ROUND_PICTURE_RE.exec(n) })).filter((x) => x.m && !x.m[2])
  const rounds = views0.map((x) => Number(x.m![1]))
  const own = typeof manifest.version?.round === 'number' ? manifest.version.round : null
  const r = own !== null && rounds.includes(own) ? own : rounds.length ? Math.max(...rounds) : null
  if (r === null) return null
  const rel = `rounds/round${r}.jpg`
  const listed = (Array.isArray(manifest.pictures) ? manifest.pictures : []).find((p: any) => isObj(p) && p.file === rel)
  const dim = (n: unknown, d: number) => (typeof n === 'number' && Number.isInteger(n) && n >= 64 && n <= 4096 ? n : d)
  const sheet = { width: dim(listed?.width, DEFAULT_PICTURE.width), height: dim(listed?.height, DEFAULT_PICTURE.height) }
  const panel = renderPanelOf(sheet.width, sheet.height)
  return { file: path.join(packageDir, ...rel.split('/')), rel, width: panel === 'left' ? Math.floor(sheet.width / 2) : sheet.width, height: sheet.height, panel, sheet }
}

// ---- Which items are scenes: exactly what the engine flies (commons_fly.rs is_scene) ----
// The package's own reference kind, or the project's catalogue: a scene-class library item (its own ref_class or its
// category's) or a landscape. Read from the project's working tree; kept while the files are unchanged.
const catalogueSeen = new Map<string, { stamp: string; scenes: Set<string> }>()
function catalogueScenes(projectDir: string): Set<string> {
  const lib = path.join(projectDir, 'catalog', 'procedural', 'library.json')
  const blocks = path.join(projectDir, 'catalog', 'procedural', 'blocks.json')
  const stampOf = (f: string): string => {
    try {
      const s = fs.statSync(f)
      return `${s.size}:${s.mtimeMs}`
    } catch {
      return 'none'
    }
  }
  const stamp = `${stampOf(lib)}|${stampOf(blocks)}`
  const was = catalogueSeen.get(projectDir)
  if (was && was.stamp === stamp) return was.scenes
  const scenes = new Set<string>()
  const b = readJson(blocks)
  if (isObj(b) && isObj(b.landscapes)) for (const k of Object.keys(b.landscapes)) scenes.add(k)
  const l = readJson(lib)
  for (const c of isObj(l) && Array.isArray(l.categories) ? l.categories : []) {
    if (!isObj(c)) continue
    for (const a of Array.isArray(c.assets) ? c.assets : []) {
      if (!isObj(a) || typeof a.feature !== 'string') continue
      if ((a.ref_class ?? c.ref_class) === 'scene') scenes.add(a.feature)
    }
  }
  catalogueSeen.set(projectDir, { stamp, scenes })
  return scenes
}
export function isScenePackage(projectDir: string, manifest: unknown): boolean {
  if (!isObj(manifest) || !isObj(manifest.asset)) return false
  if (manifest.asset.ref_class === 'scene') return true
  const key = typeof manifest.asset.key === 'string' ? manifest.asset.key : ''
  return key !== '' && catalogueScenes(projectDir).has(key)
}

// ---- The site, read for the send: every file under it, named, sized and hashed ----
export interface FlySiteFile {
  path: string
  size: number
  sha256: string
}
export interface FlySiteRead {
  files: FlySiteFile[]
  bodies: ZipFile[]
  // Why it can't travel to Evani.app (over a cap, a name the website would not serve), or null.
  carried: FlyCarried
  problem: string | null
}
export function readFlySite(site: string): FlySiteRead {
  const bodies: ZipFile[] = []
  let problem: string | null = null
  let carried: FlyCarried = 'yes'
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) throw new Error(`${r} is a link`)
      if (e.isDirectory()) walk(path.join(dir, e.name), r)
      else if (e.isFile()) bodies.push({ path: r, body: fs.readFileSync(path.join(dir, e.name)) })
    }
  }
  walk(site, '')
  bodies.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const files = bodies.map((f) => ({ path: f.path, size: f.body.length, sha256: sha256(f.body) }))
  const total = bodies.reduce((n, f) => n + f.body.length, 0)
  const bad = bodies.map((f) => flyPathProblem(f.path)).find((p) => p !== null) ?? null
  if (bad !== null) {
    carried = 'bad-names'
    problem = bad
  } else if (bodies.length > FLY_MAX_FILES || bodies.some((f) => f.body.length > FLY_MAX_FILE_BYTES) || total > FLY_MAX_ZIP_BYTES - 64 * 1024) {
    carried = 'too-big'
    problem = `${bodies.length} files, ${(total / 1048576).toFixed(1)} MB (the most Evani.app takes: ${FLY_MAX_FILES} files, ${FLY_MAX_ZIP_BYTES / 1048576} MB, ${FLY_MAX_FILE_BYTES / 1048576} MB a file)`
  }
  return { files, bodies, carried, problem }
}

// ---- The check ----
interface Proof {
  v: typeof PROOF_V
  content_hash: string
  site_sha256: string
  size: number
  files: FlySiteFile[]
  ready_ms: number
  checked_at: string
  carried: FlyCarried
  round: FlyRound
}
type Built = { site: string } | { out: StepOutcome }

export function openSceneFly(d: FlyDeps): SceneFly {
  const cargo = d.cargo ?? ['cargo']
  const iso = (): string => new Date(d.now()).toISOString()
  const flyRoot = path.join(d.workDir, 'fly')
  // One build at a time on this PC for this project, and one check per package at a time.
  let chain: Promise<unknown> = Promise.resolve()
  const inFlight = new Map<string, Promise<FlyAnswer>>()

  const refuse = (at: 'pack' | 'send', code: string, words: string, author: boolean): { out: StepOutcome } => ({ out: { refused: { code, words: line(words, 'It does not fly', 600), final: true, ...(author && at === 'pack' ? { next: 'author' as const } : {}) } } })
  const ours = (words: string): { out: StepOutcome } => ({ out: { refused: { code: 'error', words: line(words, 'The free-fly check could not be done', 600), final: false } } })
  const say = (s: string): void => d.log?.(`[commons] free-fly: ${s}`)

  // The kept pass for this package, still whole: its site's files are the ones checked (each by its hash), with its round record.
  function kept(hash12: string, contentHash: string): { proof: Proof; read: FlySiteRead } | null {
    const dir = path.join(flyRoot, hash12)
    const p = readJson(path.join(dir, PROOF_FILE))
    if (!isObj(p) || p.v !== PROOF_V || p.content_hash !== contentHash || typeof p.site_sha256 !== 'string' || !Array.isArray(p.files) || !isObj(p.round) || p.round.site_sha256 !== p.site_sha256) return null
    try {
      const read = readFlySite(path.join(dir, 'site'))
      const same = read.files.length === p.files.length && read.files.every((f, i) => f.path === p.files[i]?.path && f.sha256 === p.files[i]?.sha256)
      return same ? { proof: p as unknown as Proof, read } : null
    } catch {
      return null
    }
  }
  function answer(proof: Proof, read: FlySiteRead): FlyAnswer {
    const check: FlyCheck = { v: 1, passed: true, site_sha256: proof.site_sha256, size: proof.size, files: proof.files.length, ready_ms: proof.ready_ms, checked_at: proof.checked_at, carried: proof.carried }
    return { scene: true, check, round: proof.carried === 'yes' ? proof.round : null, zip: proof.carried === 'yes' ? writeStoredZip(read.bodies) : null }
  }

  // The engine's single-package build, from the project's own checkout: its own scratch copy at the package's commit with its
  // patch, in Evani.App's work folder; the page's site in `site`.
  async function build(round: { n: number; block: string }, pkg: string, site: string, at: 'pack' | 'send'): Promise<Built> {
    // The project's engine builds pages from rounds, or nothing is built (an older engine composed pages in another app).
    const missing = FLY_NEEDS.filter(([rel, mark]) => {
      try {
        return !fs.readFileSync(path.join(d.projectDir, rel), 'utf8').includes(mark)
      } catch {
        return true
      }
    }).map(([, , what]) => what)
    if (missing.length) return ours(`This project’s engine can’t build ${round.block}’s fly-around page from its round yet (it has no ${missing.join(', no ')}): update it from Evani.Dev, then the round goes on`)
    const scratch = path.join(d.workDir, `fly-scratch-${crypto.randomBytes(4).toString('hex')}`)
    try {
      fs.rmSync(site, { recursive: true, force: true })
      fs.mkdirSync(path.dirname(site), { recursive: true })
      // The engine's own check pictures (its start frame beside the round picture) beside the site, and its build folder (kept,
      // so the next page builds faster) in the work folder: never in the project (Evani.Dev's helper, 2026-12-09).
      const checks = path.join(path.dirname(site), 'engine-check')
      say(`building ${round.block} round ${round.n} from its round`)
      const [program, ...first] = cargo
      const port = await (d.port ?? freePort)()
      const r = await d.run(program, [...first, 'xtask', 'commons', 'fly', pkg, '--out', site, '--scratch', scratch, '--checks', checks, '--port', String(port), '--json'], { cwd: d.projectDir, env: flyBuildEnv(d.env ?? process.env, { CARGO_BUILD_JOBS: String(Math.max(1, Math.floor(Math.max(1, d.cores()) * 0.6))), CARGO_TARGET_DIR: path.join(d.workDir, 'fly-target') }), whole: true, timeoutMs: FLY_BUILD_TIMEOUT_MS })
      const a = readAnswer({ code: r.code, stdout: r.stdout, stderr: r.stderr + (r.error ? `\n${r.error}` : '') })
      if (a.ok) {
        if (!fs.existsSync(path.join(site, FLY_ENTRY))) return ours(`The engine said the fly-around page of ${round.block} was built, but its ${FLY_ENTRY} is not there`)
        // Its own check (the page opened headless at the round picture's size, its start frame beside the round picture, the
        // likeness grid): a failed one stops the page here, before Evani.App's own checks.
        const c = isObj(a.proof.check) ? a.proof.check : null
        if (c === null || c.ok !== true) {
          const problems = (c && Array.isArray(c.problems) ? c.problems : []).filter((p): p is string => typeof p === 'string')
          const first = problems.length ? problems.slice(0, 2).join('; ') : 'it gave no result'
          if (problems.length === 0 || problems.some((p) => ENGINE_CHECK_BUSY.test(p))) return ours(`The engine’s own check of ${round.block}’s fly-around page could not be done: ${first}`)
          return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page isn’t sent: the engine’s own check of it beside its render picture failed (${first})`, false)
        }
        return { site }
      }
      if ('wait' in a) return { out: { wait: 'busy', until: new Date(d.now() + Math.max(15, a.wait.retry_after_s) * 1000).toISOString(), words: a.wait.words } }
      const { code, words } = a.refused
      if (code === 'no-free-fly') return refuse(at, 'no-free-fly', `Round ${round.n} of ${round.block} does not load into the free-fly camera: ${words}`, true)
      if (code === 'bad-arguments') return refuse(at, 'bad-arguments', `The engine would not build round ${round.n} of ${round.block} as a scene: ${words}`, false)
      // The round's own scene can't be found or built: the round's to put right (never built another way).
      if ((code === 'build-failed' || code.startsWith('fly-round-') || code === 'fly-module-undrawn') && !/could not start|ran out of time/i.test(words)) return refuse(at, 'build-failed', `Round ${round.n} of ${round.block} is a scene, and its fly-around page did not build from its round: ${words}`, true)
      return ours(`The free-fly build of ${round.block} could not be done: ${words}`)
    } catch (error) {
      return ours(`The free-fly check of ${round.block} could not be done: ${line((error as Error)?.message, 'no reason was given')}`)
    } finally {
      // The engine removes its own copy (`<scratch>/<key>@<style>`); this check's own folder goes when it is empty (never
      // recursively, never through a link: SAFE-48), else it is named for the work folder's sweep.
      try {
        if (fs.existsSync(scratch) && !fs.lstatSync(scratch).isSymbolicLink()) {
          if (fs.readdirSync(scratch).length === 0) fs.rmdirSync(scratch)
          else say(`the engine left its scratch copy ${scratch}`)
        }
      } catch {
        /* nothing to say */
      }
    }
  }

  // The engine now applies the complete round, including its scene. Check
  // precisely that input, independent of the smaller library-only build.
  async function checkRoundPatch(dir: string, patch: string, commit: string): Promise<string | null> {
    if (!patch) return null
    const files = splitPatch(patch)
    const run = (cmd: string, args: string[], opt: { cwd: string; timeoutMs: number; env?: Record<string, string> }) =>
      d.run(cmd, args, { ...opt, env: flyBuildEnv(d.env ?? process.env, { ...GIT_CLEAN_ENV, ...opt.env }), whole: true })
    const problem = await gitAgrees(run, path.join(dir, 'patch.diff'), files, dir, 30_000)
    if (problem || !files.some(f => isCargo(f.path))) return problem
    // Compare the actual base commit with the proposed manifest, before
    // the engine can start Cargo in the scratch copy.
    const parsed = parsePatch(patch)
    if (typeof parsed === 'string') return parsed
    for (const change of files.filter(f => isCargo(f.path))) {
      const fp = parsed.find(f => f.path === change.path)
      if (!fp || fp.status !== 'modified') return 'The package must modify an existing Cargo manifest.'
      const base = await run('git', ['show', `${commit}:${change.path}`], { cwd: d.projectDir, timeoutMs: 30_000 })
      if (base.code !== 0 || !base.stdout) return `Could not verify ${change.path} at the round’s commit.`
      const after = applyPatch(Buffer.from(base.stdout), fp, { exact: true })
      if ('fail' in after || !after.body) return `The change to ${change.path} does not match the round’s commit.`
      const reason = cargoChangeProblem(change.path, base.stdout, after.body.toString('utf8'))
      if (reason) return reason
    }
    return null
  }

  async function checkNow(round: FlyRoundRef, pkg: string, at: 'pack' | 'send'): Promise<FlyAnswer> {
    const manifest = readJson(path.join(pkg, 'commons.json'))
    if (!isScenePackage(d.projectDir, manifest)) return { scene: false }
    const m = manifest as Record<string, any>
    const contentHash = m.content_hash
    if (!isContentHash(contentHash)) return refuse(at, 'bad-arguments', `Round ${round.n} of ${round.block} is a scene, and its package has no content hash to check it by`, false)
    const render = flyRenderOf(m)
    if (typeof render === 'string') return refuse(at, 'bad-arguments', render, false)
    if (!renderPictureOf(pkg, m)) return refuse(at, 'bad-arguments', 'The package holds no render picture of view 0.', false)
    const invalid = (why: string) => refuse(at, 'not-a-package', `The scene package could not be verified. ${why}`, true)
    const checked = packageToBuild(pkg)
    if ('problem' in checked) return invalid(checked.problem)
    if (contentHashOf(checked.files) !== contentHash) return invalid('The contents have changed since this package was recorded.')
    const checkedManifest = checked.files.find(f => f.path === 'commons.json')
    if (!checkedManifest || JSON.stringify(JSON.parse(checkedManifest.body.toString('utf8'))) !== JSON.stringify(m)) return invalid('The manifest changed during verification.')
    const hash12 = contentHash.slice(7, 19)
    const was = kept(hash12, contentHash)
    if (was) return answer(was.proof, was.read)
    const release = await d.queue(`Evani.commons: free-fly check of ${round.block}`)
    if (!release) return { out: { wait: 'busy', until: new Date(d.now() + 5 * 60_000).toISOString(), words: 'The free-fly check waits for the computer' } }
    // A package can change while waiting for the computer. The native
    // command gets a private snapshot of the verified bytes, never a later
    // version of the caller's directory. Keep the usual queue and proofs.
    let staging: string | undefined
    try {
      await fs.promises.mkdir(d.workDir, { recursive: true })
      staging = await fs.promises.mkdtemp(path.join(d.workDir, 'fly-input-'))
      const copy = path.join(staging, path.basename(path.resolve(pkg)))
      for (const file of checked.files) {
        const to = path.join(copy, ...file.path.split('/'))
        await fs.promises.mkdir(path.dirname(to), { recursive: true })
        await fs.promises.writeFile(to, file.body, { flag: 'wx' })
      }
      const why = await checkRoundPatch(copy, checked.patch, m.engine.commit)
      if (why) return invalid(why)
      return await buildAndOpen(round, copy, m, contentHash, path.join(flyRoot, hash12), at)
    } finally {
      release()
      if (staging) await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 2 }).catch(() => say('A temporary scene input is still in use.'))
    }
  }

  // Built, stamped, opened, compared and looked at: the turn in the computer queue covers the build and the hidden browser alike.
  async function buildAndOpen(round: FlyRoundRef, pkg: string, m: Record<string, any>, contentHash: string, dir: string, at: 'pack' | 'send'): Promise<FlyAnswer> {
    // What made the package's pictures, and its view-0 picture (the website's "Server render").
    const render = flyRenderOf(m)
    if (typeof render === 'string') return refuse(at, 'bad-arguments', `Round ${round.n} of ${round.block} is a scene, and ${render}, so its fly-around page can’t be made from its round`, false)
    const picture = renderPictureOf(pkg, m)
    if (!picture) return refuse(at, 'bad-arguments', `Round ${round.n} of ${round.block} is a scene, and its package holds no render picture of view 0 to start its fly-around page from`, false)
    const site = path.join(dir, 'site')
    const built = await build(round, pkg, site, at)
    if ('out' in built) return built
    // The engine's own stamp: free-fly, no character, built from this very package.
    const stamp = readJson(path.join(site, FLY_STAMP_FILE))
    const stampWhy = flyStampProblem(stamp, contentHash)
    if (stampWhy !== null) {
      if (/free-fly|character/.test(stampWhy)) return refuse(at, 'no-free-fly', `Round ${round.n} of ${round.block}: ${stampWhy}`, true)
      return ours(`The fly-around page of ${round.block} can’t be checked: ${stampWhy}`)
    }
    // The Evani loading screen, first in the page.
    const index = (() => {
      try {
        return fs.readFileSync(path.join(site, FLY_ENTRY), 'utf8')
      } catch {
        return ''
      }
    })()
    const loaderWhy = flyLoaderProblem(stamp, index, (name) => fs.existsSync(path.join(site, ...name.split('/'))))
    if (loaderWhy !== null) return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page isn’t sent: ${loaderWhy}`, false)
    // The page, in Evani.App's own hidden, muted browser at view 0's size in the render picture: the ready marker, the view-0 pose it
    // reports and its untouched first frame, with one more try on a busy PC.
    let seen: FlyBrowse | null = null
    for (let n = 0; n < 2; n++) {
      seen = await d.browse(site, { width: picture.width, height: picture.height })
      if ('unavailable' in seen) return ours(`The free-fly check could not open a hidden browser: ${seen.unavailable}`)
      if (seen.fly?.ready === true) break
    }
    if (seen === null || 'unavailable' in seen) return ours('The free-fly check could not open a hidden browser')
    const f = seen.fly
    const errors = seen.errors.length ? ` The page said: ${seen.errors.slice(0, 2).join(' / ')}` : ''
    if (f === null || f.ready !== true) return refuse(at, 'no-free-fly', `Round ${round.n} of ${round.block} is a scene, and its page never reached the engine’s free-fly ready marker within ${FLY_READY_MS / 1000} s of opening (twice).${errors}`, true)
    if (f.mode !== 'free-fly' || f.character !== false) return refuse(at, 'no-free-fly', `Round ${round.n} of ${round.block} opened in “${line(f.mode, 'another mode', 40)}”${f.character !== false ? ' with a character' : ''}, not in the free-fly camera with no character.`, true)
    // The same scene as its render picture, starting at its camera, as the page itself shows.
    const sameWhy = flyRoundProblem(stamp, render, { camera: render.camera, reported: seen.start ?? null })
    if (sameWhy !== null) return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page isn’t its render picture’s scene, so it isn’t sent: ${sameWhy}`, false)
    const own = flyStampRound(stamp)
    if (typeof own === 'string') return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page isn’t sent: ${own}`, false)
    if (Math.abs(own.start.aspect / (picture.width / picture.height) - 1) > 1e-3) return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page starts in another shape (${own.start.aspect.toFixed(4)}) than its render picture’s view 0 (${picture.width}×${picture.height}${picture.panel === 'left' ? `, the left half of its ${picture.sheet.width}×${picture.sheet.height} two-view sheet` : ''})`, false)
    if (!seen.frame || seen.frame.length < 100) return ours(`The free-fly check of ${round.block} took no first frame of its page${errors}`)
    // The first frame goes with the page, and the round's trusted reviewer looks at it beside the render picture.
    const frameFile = path.join(site, FLY_START_FILE)
    fs.writeFileSync(frameFile, seen.frame)
    // Both pictures side by side in one folder of their own (the look runs there and reads only them), removed afterwards.
    const lookDir = path.join(dir, 'look')
    fs.rmSync(lookDir, { recursive: true, force: true })
    fs.mkdirSync(lookDir, { recursive: true })
    const lookA = path.join(lookDir, 'a-render-picture.jpg')
    const lookB = path.join(lookDir, 'b-first-frame.jpg')
    fs.copyFileSync(picture.file, lookA)
    fs.writeFileSync(lookB, seen.frame)
    const look = await d.look({ model: round.review?.reviewer?.model ?? null, picture: lookA, frame: lookB, block: round.block, panel: picture.panel }).finally(() => fs.rmSync(lookDir, { recursive: true, force: true }))
    if ('unavailable' in look) {
      fs.rmSync(frameFile, { force: true })
      return { out: { wait: 'busy', until: new Date(d.now() + 10 * 60_000).toISOString(), words: line(`The look at ${round.block}’s fly-around page waits for a trusted reviewer: ${look.unavailable}`, 'The look waits for a trusted reviewer') } }
    }
    if (!look.same) {
      fs.rmSync(frameFile, { force: true })
      return refuse(at, 'fly-not-render', `Round ${round.n} of ${round.block}’s fly-around page isn’t sent: its trusted reviewer (${line(look.by, 'a trusted model', 60)}) found its first view isn’t the render picture’s scene: ${line(look.why || look.differences, 'no reason was given', 400)}`, false)
    }
    // A pass: the site as checked (with its first frame), named and hashed, kept by the package's content hash with its record.
    const read = readFlySite(site)
    const zip = writeStoredZip(read.bodies)
    const siteSha = sha256(zip)
    const camera = render.camera ?? own.start
    const record: FlyRound = {
      format: FLY_ROUND_FORMAT,
      site_sha256: siteSha,
      scene: own.scene,
      start: own.start,
      render_camera: { ...camera, from: render.camera ? 'package' : 'view0' },
      picture: { view: 0, sha256: sha256(fs.readFileSync(picture.file)) },
      first_frame: { file: FLY_START_FILE, sha256: sha256(seen.frame), width: picture.width, height: picture.height },
      look: { by: look.by, same: true, differences: line(look.differences, '', 1200), at: iso() }
    }
    const proof: Proof = { v: PROOF_V, content_hash: contentHash, site_sha256: siteSha, size: zip.length, files: read.files, ready_ms: Math.max(0, Math.round(seen.ms ?? 0)), checked_at: iso(), carried: read.carried, round: record }
    fs.writeFileSync(path.join(dir, PROOF_FILE), JSON.stringify(proof, null, 1) + '\n')
    say(`${round.block} round ${round.n} flies as its render (ready in ${proof.ready_ms} ms; scene ${own.scene.feature} at ${own.scene.engine_commit.slice(0, 12)}; looked at by ${look.by}; site ${siteSha.slice(0, 12)}, ${read.carried})`)
    return answer(proof, read)
  }

  return {
    check(round, packageDir, at) {
      const key = `${path.resolve(packageDir)}#${at}`
      const going = inFlight.get(key)
      if (going) return going
      const run = chain.then(() => checkNow(round, packageDir, at)).catch((error): FlyAnswer => ours(`The free-fly check could not be done: ${line((error as Error)?.message, 'no reason was given')}`))
      chain = run.catch(() => undefined)
      inFlight.set(key, run)
      void run.finally(() => inFlight.delete(key))
      return run
    }
  }
}

// A pose the page reported (`evani-fly-start {json}`), or null.
export function readFlyPose(text: unknown): FlyPose | null {
  if (typeof text !== 'string' || !text.startsWith('evani-fly-start ')) return null
  let v: unknown
  try {
    v = JSON.parse(text.slice('evani-fly-start '.length))
  } catch {
    return null
  }
  if (!isObj(v)) return null
  const c = readFlyCamera({ ...v, aspect: 1 })
  if (typeof c === 'string') return null
  return { position: c.position, target: c.target, up: c.up, fov_y_deg: c.fov_y_deg }
}

// ---- The real hidden browser: the site served from a 127.0.0.1 port of its own, framed as the owner's approval page ----
// The check opens the page exactly as the website does (the free-fly review, 2026-12-08: a pass must mean it opens for the
// owner): its files under a folder of their own with the website's very headers (protocol/commonsFly.ts flyFrameHeaders: the
// sandbox, the Content-Security-Policy, nosniff), inside a frame with the website's very attributes, on a page with the
// scene page's own policy. Every file by an exact name from the site's own list (no path is ever joined from a request),
// with its own type; nothing else answers. The hidden browser (flyBrowser.ts) refuses every request outside this origin.
export const FLY_LOCAL_FOLDER = '/commons-fly/local-check/'
export function flyFramePage(own: string): { html: string; csp: string } {
  const src = `${own}${FLY_ENTRY}`
  return {
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Free-fly check</title><style>html,body{margin:0;height:100%;background:#000}iframe{display:block;width:100vw;height:100vh;border:0}</style></head><body><iframe src="${src}" title="The scene, sandboxed" sandbox="${FLY_SANDBOX}" allow="${FLY_ALLOW}" referrerpolicy="no-referrer" loading="eager"></iframe></body></html>`,
    csp: `default-src 'none'; style-src 'unsafe-inline'; frame-src ${own}; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
  }
}
export async function serveFlySite(site: string): Promise<{ url: string; origin: string; own: string; close(): Promise<void> }> {
  const read = readFlySite(site)
  const byName = new Map(read.bodies.map((f) => [f.path, f.body] as const))
  let origin = ''
  const notFound = (res: http.ServerResponse) => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': `sandbox; default-src 'none'; frame-ancestors 'none'` })
    res.end('Not found.')
  }
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)
    let p = ''
    try {
      p = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    } catch {
      return notFound(res)
    }
    const own = `${origin}${FLY_LOCAL_FOLDER}`
    if (p === '/') {
      const page = flyFramePage(own)
      const body = Buffer.from(page.html)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length), 'content-security-policy': page.csp, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    if (!p.startsWith(FLY_LOCAL_FOLDER)) return notFound(res)
    const rel = p.slice(FLY_LOCAL_FOLDER.length) || FLY_ENTRY
    const body = byName.get(rel)
    const type = body ? flyTypeOf(rel) : null
    if (!body || !type) return notFound(res)
    res.writeHead(200, { ...flyFrameHeaders(own, origin, type), 'content-length': String(body.length) })
    res.end(req.method === 'HEAD' ? undefined : body)
  })
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => ok())
  })
  const port = (server.address() as AddressInfo).port
  origin = `http://127.0.0.1:${port}`
  return { url: `${origin}/`, origin, own: `${origin}${FLY_LOCAL_FOLDER}`, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}

// The script the hidden browser runs in the page: waits for the engine's marker (at most FLY_READY_MS), then, so the first frame
// is the finished picture, a short settle and the engine's own word that the picture is final (`window.__engine.readyState()`,
// as Evani.Dev's scene-fly-check waits before its start picture), at most FLY_SHOT_MS. `shot`: true when the engine said so,
// false when it never did in time, "no-signal" for an engine that has no such word.
export const FLY_SETTLE_MS = 3000
export const FLY_SHOT_MS = 60_000
export const FLY_READY_SCRIPT = `const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));const until=Date.now()+${FLY_READY_MS};const pick=(f)=>f?{mode:f.mode,ready:f.ready,character:f.character}:null;let f=null;while(Date.now()<until){f=window.__evaniFly;if(f&&f.ready===true)break;await sleep(200)}if(!(f&&f.ready===true))return{fly:pick(window.__evaniFly),ms:null,shot:false};const ms=Math.round(performance.now());await sleep(${FLY_SETTLE_MS});const e=window.__engine;let shot='no-signal';if(e&&typeof e.readyState==='function'){shot=false;const t=Date.now();while(Date.now()-t<${FLY_SHOT_MS}){let s=null;try{s=e.readyState()}catch(x){s=null}if(s&&s.ready){shot=true;break}await sleep(250)}}return{fly:pick(f),ms,shot}`
