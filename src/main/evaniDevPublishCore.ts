// One-click publish of an Evani.Dev game, the pure parts (docs/one-click-publish.md): which
// games an engine has, the strict checks on a game name and the engine root, reading the
// build's summary.json (`cargo xtask publish <game>`), turning it into the card's lines
// (shared/evaniPlatform.ts EvaniGameBuild), and what the tab does with the outcome.
// No Electron and no processes of its own: createGamePublisher gets its runner from
// evaniDevPublish.ts (runTool at low priority), so the tests can drive it with a fake one.

import path from 'node:path'
import { EVANI_GAME_FILES, evaniGameBuildLines, type EvaniGameBuild, type EvaniGameChange } from '../shared/evaniPlatform'
import type { DevPublish, DevPublishMode } from '../shared/evaniDev'
import type { GameOffer } from './evaniToolsCore'

// Letters, digits, - and _ only, starting with a letter or digit: it goes on a command line (never
// read as an option like --serve) and into a folder path.
export const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const validGameName = (s: unknown): s is string => typeof s === 'string' && GAME_NAME.test(s)

export const SUMMARY_PREFIX = 'evani.publish.summary/'
export const SUMMARY_MAJOR = 1

// Plain lines the tab shows.
export const NEWER_ENGINE = 'This Evani.Dev is newer than this app; update Evani.App.'
export const NOTHING_CHANGED = 'Nothing changed since the live version, so there is nothing to publish.'
export const NOTE_FAILED = 'Published, but the project could not note it; run Publish again to retry the note.'
export const FIRST_PUBLISH =
  'This game isn’t in the Evani library from this project yet. The first time, ask Claude in the chat to publish it: it needs your own answers on who can see it and whose work it is. After that, this button publishes each new version.'
export const NO_SUMMARY = 'The build finished without writing its summary, so Evani.App can’t say whether it is ready.'

export interface FsLike {
  exists: (file: string) => boolean
  list: (dir: string) => string[]
}

// "apps/kart-racer" (the tab's engine.game) -> "kart-racer"; anything else -> null.
export function gameOfEngine(engineGame: string | null | undefined): string | null {
  if (!engineGame) return null
  const name = engineGame.replace(/^apps\//, '')
  return validGameName(name) ? name : null
}

// The engine root: an absolute folder with the workspace's Cargo.toml.
export function checkRoot(root: unknown, fsx: Pick<FsLike, 'exists'>): { ok: true; root: string } | { ok: false; message: string } {
  if (typeof root !== 'string' || !root || !path.isAbsolute(root)) return { ok: false, message: 'The engine folder isn’t a full folder path, so nothing was built.' }
  const r = path.resolve(root)
  if (!fsx.exists(path.join(r, 'Cargo.toml'))) return { ok: false, message: 'The engine folder has no Cargo.toml, so it isn’t an Evani.Dev engine and nothing was built.' }
  return { ok: true, root: r }
}

// A game of that engine: a valid name with apps/<game>/evani.toml.
export function checkGame(root: string, game: unknown, fsx: Pick<FsLike, 'exists'>): { ok: true; game: string } | { ok: false; message: string } {
  if (!validGameName(game)) return { ok: false, message: 'That game name isn’t one Evani.App can build (letters, digits, - and _ only), so nothing was built.' }
  if (!fsx.exists(path.join(root, 'apps', game, 'evani.toml'))) return { ok: false, message: `The engine has no game called "${game}", so nothing was built.` }
  return { ok: true, game }
}

// The engine's games (apps/*/evani.toml), sorted, and the one to offer first: the tab's own
// game when it is one of them, else the only or the first.
export function listGames(root: string, engineGame: string | null | undefined, fsx: FsLike): { games: string[]; pick: string | null } {
  const games = fsx
    .list(path.join(root, 'apps'))
    .filter((g) => validGameName(g) && fsx.exists(path.join(root, 'apps', g, 'evani.toml')))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 200)
  const own = gameOfEngine(engineGame)
  return { games, pick: own && games.includes(own) ? own : (games[0] ?? null) }
}

export const summaryFile = (root: string, game: string): string => path.join(root, '.evani', 'publish', game, 'summary.json')
export const packageFolder = (game: string): string => `publish/${game}` // inside the engine project
export const packageDir = (root: string, game: string): string => path.join(root, 'publish', game)

// "v6" -> 6 (null for anything else).
export function versionNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
  if (typeof v !== 'string') return null
  const m = /^v?(\d{1,9})$/.exec(v.trim())
  return m && Number(m[1]) > 0 ? Number(m[1]) : null
}

// ---- The summary (only the fields the card uses; everything else is ignored) ----

export interface GameSummary {
  game: string
  title?: string
  dryRun: boolean
  ready: boolean
  skip: boolean
  live: number | null
  suggested: number | null
  packageDir: string
  swappedIn: boolean
  previewUrl?: string
  sizes: { raw: number; cap: number; underCap: boolean; download: number }
  diff: { against: number | null; added: number; changed: number; removed: number; same: number; redownload: number; files: EvaniGameChange[]; more: number }
  failed: { id: string; detail: string; fix: string }[]
  files: string[] // the package's files, as the summary lists them
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
// eslint-disable-next-line no-control-regex
const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')
const STATUS: Record<string, EvaniGameChange['status']> = { NEW: 'new', MODIFIED: 'changed', DELETED: 'removed' }
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function parseSummary(text: string): { ok: true; summary: GameSummary } | { ok: false; message: string } {
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    return { ok: false, message: 'The build’s summary couldn’t be read, so Evani.App can’t say whether it is ready.' }
  }
  if (!isObj(j) || typeof j.schema !== 'string' || !j.schema.startsWith(SUMMARY_PREFIX)) return { ok: false, message: 'The build’s summary isn’t one Evani.App knows, so it can’t say whether it is ready.' }
  const major = Number(/^(\d+)/.exec(j.schema.slice(SUMMARY_PREFIX.length))?.[1] ?? NaN)
  if (!Number.isInteger(major)) return { ok: false, message: 'The build’s summary isn’t one Evani.App knows, so it can’t say whether it is ready.' }
  if (major !== SUMMARY_MAJOR) return { ok: false, message: major > SUMMARY_MAJOR ? NEWER_ENGINE : 'This Evani.Dev is older than this app expects; update the engine project.' }
  const sizes = isObj(j.sizes) ? j.sizes : {}
  const download = isObj(sizes.download) ? sizes.download : {}
  const diff = isObj(j.diff) ? j.diff : {}
  const preflight = isObj(j.preflight) ? j.preflight : {}
  const differ: EvaniGameChange[] = []
  for (const f of Array.isArray(diff.files) ? diff.files : []) {
    if (!isObj(f)) continue
    const status = STATUS[String(f.status ?? '').toUpperCase()]
    const p = str(f.path, 200)
    if (status && p) differ.push({ path: p, status })
  }
  const failed = (Array.isArray(preflight.checks) ? preflight.checks : [])
    .filter((c): c is Record<string, unknown> => isObj(c) && c.ok === false)
    .map((c) => ({ id: str(c.id, 60), detail: str(c.detail) || `The ${str(c.id, 60) || 'build'} check failed.`, fix: str(c.fix) }))
  return {
    ok: true,
    summary: {
      game: str(j.game, 64),
      ...(str(j.title, 120) ? { title: str(j.title, 120) } : {}),
      dryRun: j.dry_run === true,
      ready: j.ready === true,
      skip: j.skip === true,
      live: versionNumber(j.live_version),
      suggested: versionNumber(j.suggested_version),
      packageDir: str(j.package_dir, 1000),
      swappedIn: j.package_swapped_in === true,
      ...(str(j.preview_url, 300) && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(str(j.preview_url, 300)) ? { previewUrl: str(j.preview_url, 300) } : {}),
      sizes: { raw: num(sizes.raw), cap: num(sizes.cap_bytes), underCap: sizes.under_cap === true, download: num(download.gzip) },
      diff: {
        against: versionNumber(diff.against),
        added: num(diff.new),
        changed: num(diff.modified),
        removed: num(diff.deleted),
        same: num(diff.same),
        redownload: num(diff.redownload_gzip),
        files: differ.slice(0, EVANI_GAME_FILES),
        more: Math.max(0, differ.length - EVANI_GAME_FILES)
      },
      failed,
      files: (Array.isArray(sizes.files) ? sizes.files : []).map((f) => (isObj(f) ? str(f.path, 200) : '')).filter(Boolean).slice(0, 2000)
    }
  }
}

// The card's view of a build: blocked when it isn't ready, is over the limit, or a check failed.
// The size line counts the whole folder uncompressed (what the 40 MB limit counts); players
// download the page's files compressed.
export function buildOf(s: GameSummary): EvaniGameBuild {
  const against = s.diff.against ?? s.live
  return {
    game: s.game,
    ...(s.title ? { title: s.title } : {}),
    blocked: !s.ready || !s.sizes.underCap || s.failed.length > 0,
    failed: s.failed.map((f) => ({ detail: f.detail, fix: f.fix })),
    changes: {
      against,
      added: s.diff.added,
      changed: s.diff.changed,
      removed: s.diff.removed,
      same: s.diff.same,
      files: s.diff.files,
      more: s.diff.more,
      firstTime: against === null
    },
    size: { bytes: s.sizes.raw, cap: s.sizes.cap, download: s.sizes.download, redownload: s.diff.redownload },
    suggested: s.suggested,
    ...(s.previewUrl ? { previewUrl: s.previewUrl } : {})
  }
}

// The `xtask: <message>` line of a failed run, in plain words (the last one wins).
export function xtaskError(output: string): string {
  const lines = output.split(/\r?\n/)
  let msg = ''
  for (const l of lines) {
    const m = /^\s*xtask:\s*(.+)$/.exec(l)
    if (m) msg = m[1]
  }
  if (!msg) {
    if (/no such command|could not find `xtask`|no such subcommand/i.test(output)) return 'This engine project has no publish command (cargo xtask publish), so nothing was built.'
    if (/error(\[E\d+\])?:/.test(output)) return 'The game didn’t build: the engine has a compile error. Ask Claude in the chat to fix the build, then press Publish again.'
    return 'The build stopped with an error and gave no reason.'
  }
  msg = str(msg.replace(/^publish:\s*/, ''), 300)
  if (/versions are never rewritten/.test(msg)) return 'The game project already records that version with a different package, so it was left as it was (versions are never rewritten).'
  return `The build stopped: ${msg.charAt(0).toUpperCase()}${msg.slice(1)}${/[.!?]$/.test(msg) ? '' : '.'}`
}

// The tab's phase for a line the build printed (null: no change).
export function phaseOf(line: string): string | null {
  const l = line.trim()
  if (/^Compiling |^Updating |^Downloading |^Downloaded /.test(l)) return null // cargo's own lines: keep the current phase
  if (/^[A-Za-z0-9_-]+ \(".*"\): publish/.test(l)) return 'Building the game (the first build can take several minutes)'
  if (/^size by module:/.test(l)) return 'Measuring each part’s size'
  if (/^package:/.test(l)) return 'Packing the game'
  if (/^preflight:/.test(l)) return 'Checking the package'
  if (/^size report:/.test(l)) return 'Measuring the download size'
  if (/^changes:/.test(l)) return 'Comparing with the live version'
  if (/^summary:/.test(l)) return 'Reading the result'
  if (/: recorded .* as live v\d+/.test(l)) return 'Noted in the game project'
  return null
}

// ---- What the tab does with a finished build ----

export type BuildOutcome =
  | { kind: 'skip'; message: string } // nothing changed: a note in the tab, no card
  | { kind: 'checked'; build: EvaniGameBuild } // "Check only": the lines in the tab, no card
  | { kind: 'offer'; build: EvaniGameBuild; folder: string; files: string[] } // raise the card (blocked or not)
  | { kind: 'fail'; message: string }

export function outcomeOf(o: {
  mode: 'publish' | 'check'
  code: number | null
  output: string
  summary: string | null // summary.json's text when it was written after the run started, else null
  root: string
  game: string
  samePath?: (a: string, b: string) => boolean
}): BuildOutcome {
  if (o.summary === null) return { kind: 'fail', message: o.code === 0 ? NO_SUMMARY : xtaskError(o.output) }
  const parsed = parseSummary(o.summary)
  if (!parsed.ok) return { kind: 'fail', message: parsed.message }
  const s = parsed.summary
  if (s.game && s.game !== o.game) return { kind: 'fail', message: 'The build’s summary is for another game, so Evani.App can’t say whether this one is ready.' }
  if (s.dryRun !== (o.mode === 'check')) return { kind: 'fail', message: 'The build’s summary is from another kind of run, so Evani.App can’t say whether it is ready.' }
  const build = buildOf(s)
  if (s.skip && !build.blocked) return { kind: 'skip', message: NOTHING_CHANGED }
  if (o.mode === 'check') return { kind: 'checked', build }
  if (!build.blocked) {
    const same = o.samePath ?? ((a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase())
    if (!s.swappedIn || !s.packageDir || !same(s.packageDir, packageDir(o.root, o.game)))
      return { kind: 'fail', message: 'The build didn’t put the finished game where Evani.App expects it, so nothing was offered.' }
  }
  return { kind: 'offer', build, folder: packageFolder(o.game), files: s.files }
}

// After the card was offered: a "same" answer (these very files are already published as version V)
// whose V isn't what the game project records as live means an earlier note failed: note it again.
export function needsRenote(same: { version?: number }, live: number | null): number | null {
  return same.version && same.version !== live ? same.version : null
}

// The folder a publish hook names, if it is an Evani.Dev game's package: "publish/<game>".
export function gameOfFolder(folder: string): string | null {
  const m = /^publish\/([^/]+)$/.exec(folder.replace(/\\/g, '/'))
  return m && validGameName(m[1]) ? m[1] : null
}

// CARGO_BUILD_JOBS for a publish build: about 60% of the cores (at least 1), so the PC stays usable.
export const publishJobs = (cores: number): number => Math.max(1, Math.floor(Math.max(1, cores) * 0.6))

// ---- The Publish button: one build at a time, its state for the tab, and the note afterwards ----

export const BUILD_TIMEOUT_MS = 20 * 60_000 // a first build of the game can take a while
export const NOTE_TIMEOUT_MS = 10 * 60_000 // --mark-published builds only the small xtask tool
export const NO_CARD_PROJECT =
  'No project uses this engine folder, so there is no chat to put the publish card in. Add the engine folder as a project, then press Publish again.'
export const BUSY = 'A build is already running. Wait for it to finish, or press Stop.'
export const NOTING = 'Noting the last publish in the game project; press Publish again in a moment.'

export interface RunLike {
  code: number | null
  output: string
  cancelled: boolean
  timedOut: boolean
}
export interface GameDesk {
  offerGame: (projectId: string, g: { folder: string; build: EvaniGameBuild; files?: string[] }) => Promise<GameOffer>
}
// The owner's Publish press in the tab is their approval of that one publish (the owner, 2026-10-30: "I shouldn't have to
// press a card that says publish if I've just said publish it"): the card it raises for that game's folder is settled by
// the press (ownerGrants.ts noteOwnerClick), so it isn't asked twice. A not-ready card has no Publish and is never
// settled; whatever is left of the approval goes once the card is up (or never came), so no later card uses it.
export interface PressGrants {
  note(projectId: string, folder: string): string | null
  spent(id: string): boolean
  withdraw(id: string): void
}
export function pressedDesk(desk: GameDesk, g: PressGrants): GameDesk {
  return {
    offerGame: async (projectId, x) => {
      const id = g.note(projectId, x.folder)
      try {
        const out = await desk.offerGame(projectId, x)
        return id && out.kind === 'card' && !out.blocked && g.spent(id) ? { ...out, approved: true } : out
      } finally {
        if (id) g.withdraw(id)
      }
    }
  }
}

export interface PublisherDeps {
  // `cargo <args>` in the engine root, at low priority, line by line (evaniDevPublish.ts: runTool).
  run: (args: string[], o: { cwd: string; timeoutMs: number; signal?: AbortSignal; onLine: (line: string) => void }) => Promise<RunLike>
  // summary.json's text when it was written at or after `since`, else null.
  readSummary: (root: string, game: string, since: number) => string | null
  fsx: FsLike
  now: () => number
  desk: () => GameDesk | null
  onChange: (s: DevPublish | undefined) => void
  log?: (line: string) => void
}

// The build: never --serve (it never exits). --quick skips the size-by-module table (one extra ship
// build per optional module), which the card doesn't show: a lighter build for the same summary.
export const buildArgs = (game: string, mode: DevPublishMode): string[] => ['xtask', 'publish', game, '--quick', ...(mode === 'check' ? ['--dry-run'] : [])]
const markArgs = (game: string, version: number): string[] => ['xtask', 'publish', game, '--mark-published', `v${version}`]

export function createGamePublisher(d: PublisherDeps) {
  let st: DevPublish | undefined
  let ctl: AbortController | null = null
  let notes: Promise<unknown> = Promise.resolve()
  let noting = 0 // notes waiting or running
  let building: Promise<unknown> = Promise.resolve() // the build in progress, if any

  const set = (next: DevPublish | undefined) => {
    st = next
    d.onChange(st)
  }
  const finish = (state: DevPublish['state'], message: string, tone: DevPublish['tone'], lines?: DevPublish['lines']) => {
    if (!st) return
    set({ ...st, state, message, tone, endedAt: d.now(), ...(lines?.length ? { lines } : {}) })
  }

  // `cargo xtask publish <game> --mark-published v<N>`: the game project records what is live,
  // so its next build compares against it. Undefined when it worked, else a plain line. One at a time.
  // After a Publish click it first waits for a build that is running (they share cargo's lock, so
  // it would only time out behind it); the build itself notes with afterBuild false.
  function markPublished(root: string, game: string, version: number, afterBuild = true): Promise<string | undefined> {
    noting++
    const job = notes.then(async () => {
      if (afterBuild) await building
      try {
        const r = await d.run(markArgs(game, version), { cwd: root, timeoutMs: NOTE_TIMEOUT_MS, onLine: () => {} })
        if (r.code === 0 && !r.cancelled && !r.timedOut) return undefined
        const why = xtaskError(r.output)
        d.log?.(`[evani-dev] --mark-published v${version} for ${game} failed: ${why}`)
        // A version recorded with another package is never rewritten: say so, don't retry.
        return /never rewritten/.test(why) ? `Published, but the game project already records version ${version} with a different package, so it was left as it was.` : NOTE_FAILED
      } catch (e) {
        d.log?.(`[evani-dev] --mark-published couldn't start: ${(e as Error)?.message ?? e}`)
        return NOTE_FAILED
      }
    })
    notes = job.catch(() => undefined).finally(() => noting--)
    return job
  }

  async function go(o: { root: string; game: string; mode: DevPublishMode; projectId: string | null; projectName?: string }, signal: AbortSignal): Promise<void> {
    const startedAt = st!.startedAt
    let r: RunLike
    try {
      r = await d.run(buildArgs(o.game, o.mode), {
        cwd: o.root,
        timeoutMs: BUILD_TIMEOUT_MS,
        signal,
        onLine: (line) => {
          const p = phaseOf(line)
          if (p && st && st.state === 'running' && p !== st.phase) set({ ...st, phase: p })
        }
      })
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException)?.code === 'ENOENT'
      return finish('failed', missing ? 'Rust’s cargo wasn’t found on this PC, so the game couldn’t be built. Install Rust (rustup), then press Publish again.' : `The build couldn’t start: ${(e as Error)?.message ?? e}`, 'block')
    }
    if (r.cancelled) return finish('stopped', 'Stopped. Nothing was published.', 'warn')
    if (r.timedOut) return finish('failed', 'The build took longer than 20 minutes, so it was stopped. Nothing was published.', 'block')
    const out = outcomeOf({ mode: o.mode, code: r.code, output: r.output, summary: d.readSummary(o.root, o.game, startedAt), root: o.root, game: o.game })
    if (out.kind === 'fail') return finish('failed', out.message, 'block')
    if (out.kind === 'skip') return finish('done', out.message, 'ok')
    if (out.kind === 'checked') {
      const b = out.build
      return finish('done', b.blocked ? 'Checked: not ready yet. Nothing was changed.' : 'Checked: ready to publish. Nothing was changed; press Publish to build it for real.', b.blocked ? 'block' : 'ok', evaniGameBuildLines(b, b.suggested ?? undefined))
    }
    // A card: in the chat of the project whose folder is the engine folder.
    if (!o.projectId) return finish('failed', NO_CARD_PROJECT, 'block', evaniGameBuildLines(out.build, out.build.suggested ?? undefined))
    const desk = d.desk()
    if (!desk) return finish('failed', 'The Evani library isn’t ready yet. Try again in a moment.', 'block')
    if (st) set({ ...st, phase: 'Getting the publish card ready' })
    const g = await desk.offerGame(o.projectId, { folder: out.folder, build: out.build, files: out.files })
    const chatName = o.projectName ? `the ${o.projectName} chat` : 'the project’s chat'
    if (g.kind === 'card') {
      const lines = evaniGameBuildLines(out.build, g.version)
      return g.blocked
        ? finish('done', `Not ready yet. The card in ${chatName} says what to fix.`, 'block', lines)
        : g.approved
          ? finish('done', `Publishing version ${g.version}: your Publish press here is the approval, so there is nothing more to click. The result shows in ${chatName}.`, 'ok', lines)
          : finish('done', `Ready. The publish card for version ${g.version} is in ${chatName}: only your Publish click there uploads it.`, 'ok', lines)
    }
    if (g.kind === 'first') return finish('done', FIRST_PUBLISH, 'warn')
    if (g.kind === 'fail') return finish('failed', g.message, 'block', g.lines?.map((text) => ({ text, tone: 'block' as const })))
    // The same files are already in the library: nothing to publish. When the game project
    // doesn't record that version as live, an earlier note failed: note it now.
    const v = needsRenote(g, out.build.changes.against)
    if (v) {
      if (st) set({ ...st, phase: 'Noting the published version in the game project' })
      const note = await markPublished(o.root, o.game, v, false)
      return note ? finish('failed', note, 'warn') : finish('done', `These files are already in the library as version ${v}; the game project now notes it as live.`, 'ok')
    }
    return finish('done', `These files are already in the library${g.version ? ` as version ${g.version}` : ''}, so there is nothing to publish.`, 'ok')
  }

  // The tab's Publish or Check only. Checks first; refused while another build runs.
  function start(o: { root: string; game: unknown; mode: DevPublishMode; projectId: string | null; projectName?: string }): { ok: true } | { ok: false; message: string } {
    if (st?.state === 'running') return { ok: false, message: BUSY }
    if (noting > 0) return { ok: false, message: NOTING }
    const root = checkRoot(o.root, d.fsx)
    if (!root.ok) return root
    const game = checkGame(root.root, o.game, d.fsx)
    if (!game.ok) return game
    const c = new AbortController()
    ctl = c
    set({ game: game.game, mode: o.mode, state: 'running', phase: 'Getting the build tools ready', startedAt: d.now(), root: root.root, ...(o.projectName ? { projectName: o.projectName } : {}) })
    building = go({ ...o, root: root.root, game: game.game }, c.signal)
      .catch((e) => finish('failed', `Something went wrong: ${(e as Error)?.message ?? e}`, 'block'))
      .finally(() => {
        if (ctl === c) ctl = null
      })
    return { ok: true }
  }

  function cancel(): boolean {
    if (st?.state !== 'running' || !ctl) return false
    ctl.abort()
    return true
  }

  // The result goes away (never while a build runs).
  function dismiss(): void {
    if (st && st.state !== 'running') set(undefined)
  }

  // After the owner's Publish click (evaniToolsCore onPublished): an Evani.Dev game's package
  // (publish/<game> in a real engine root) is noted as live with the SERVER's version number.
  // Anything else is not a game and is left alone. A plain line comes back when the note failed.
  async function record(projectDir: string, folder: string, version: number): Promise<string | undefined> {
    const game = gameOfFolder(folder)
    if (!game || !Number.isInteger(version) || version < 1) return undefined
    const root = checkRoot(projectDir, d.fsx)
    if (!root.ok || !checkGame(root.root, game, d.fsx).ok) return undefined
    const note = await markPublished(root.root, game, version)
    if (!note && st && st.game === game && st.state !== 'running') set({ ...st, state: 'done', message: `Published as version ${version}. The game project notes it as live, so the next Publish compares against it.`, tone: 'ok' })
    return note
  }

  return { start, cancel, dismiss, record, state: () => st, markPublished }
}

export type GamePublisher = ReturnType<typeof createGamePublisher>
