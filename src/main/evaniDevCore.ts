// The Evani.dev tab's main-process helpers that need no Electron (tested in
// tests/evani-dev.test.mjs): where the engine's project is, how its dev server
// starts, what the engine's live server says, and each project's chat lines.

import path from 'node:path'
import { liveApiOf, sameFolder, type DevChatLine } from '../shared/evaniDev'
import { LIVE_PROTOCOL } from '../shared/evaniDevLab'
import { buildUrl } from './evaniDevLiveCore'
import { PACK_LIVE_PROTOCOLS, STATE_DIR, engineEnv, enginePinOf } from '../shared/enginePack'

// The engine's live launcher (Evani.Dev: .vibedeck/dev-harness/live.mjs, docs/LIVE_API.md 2.1).
export const LIVE_SCRIPT = ['.vibedeck', 'dev-harness', 'live.mjs'] as const

// The engine's folder: the one chosen in the tab's settings, if it has the live launcher.
// Null when it doesn't (no other folder is tried).
export function findEngineFolder(setting: string, exists: (file: string) => boolean): string | null {
  const has = !!setting && path.isAbsolute(setting) && exists(path.join(setting, ...LIVE_SCRIPT))
  return has ? path.resolve(setting) : null
}

// How Evani.App starts the engine's live server: its own Node (Electron as Node,
// or the Rust shell's Node), the page's port from the engine's address, quiet,
// in the engine's dev-harness folder (LIVE_API.md 2.1). The launcher builds the
// bridge at below-normal priority itself. `game` (apps/<name>) picks the game when the
// project on screen is one of the engine's games (the launcher ignores flags it doesn't know).
// A game kept outside the engine (`appDir`) goes with --app-dir and the tab's own session file (--session,
// so nothing is written into the game's folder for the tab's token), as the bundled engine's start does.
// `bridge`: a prebuilt bridge to run as it is (bridgePlan: the engine's own copy is in use and out of date),
// with the launcher's own command line (live.mjs bridgeArgs), so nothing is compiled in the engine.
export function engineLaunch(o: { folder: string; url: string; execPath: string; game?: string | null; appDir?: string; session?: string; bridge?: string | null }): { command: string; args: string[]; cwd: string; env: Record<string, string> } | null {
  const port = portOf(o.url)
  if (port === null || port < 1024) return null
  const script = path.join(o.folder, ...LIVE_SCRIPT)
  const which = o.appDir ? ['--app-dir', o.appDir] : o.game && GAME_ARG.test(o.game) ? ['--game', o.game] : []
  const session = o.session ? ['--session', o.session] : []
  if (o.bridge) return { command: o.bridge, args: ['serve', '--root', path.resolve(o.folder), '--port', String(port), ...which, ...session, '--quiet'], cwd: path.resolve(o.folder), env: {} }
  return { command: o.execPath, args: [script, '--port', String(port), '--quiet', ...which, ...session], cwd: path.dirname(script), env: { ELECTRON_RUN_AS_NODE: '1' } }
}

// Can this engine's launcher (its live.mjs text) start a game kept outside it? (--app-dir and --session, LIVE_API.md 2.1)
export const launcherTakesAppDir = (text: string | null): boolean => !!text && /--app-dir/.test(text) && /--session/.test(text)

// ---- The engine's live bridge: never rebuilt while it runs (the owner's own live server may run it) ----

export const BRIDGE_NAME = (windows: boolean): string => (windows ? 'evani-live-bridge.exe' : 'evani-live-bridge')
// The sources the launcher compares the built bridge with (live.mjs bridgeIsCurrent).
export const BRIDGE_SOURCES = [['tools', 'evani-live-bridge'], ['crates', 'evani-live'], ['crates', 'evani-core'], ['Cargo.lock']] as const

// Evani.App's own build folder for an engine's bridge (when the engine's copy is in use): one per engine folder.
export function spareBridgeDir(data: string, root: string): string {
  let h = 0x811c9dc5
  for (const c of path.resolve(root).toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0
  return path.join(data, 'bridge-builds', `${path.basename(root).toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 40)}-${h.toString(16).padStart(8, '0')}`)
}

export type BridgePlan =
  | { kind: 'launcher' } // the engine's launcher as before: its bridge is current, or free to rebuild in place
  | { kind: 'run'; exe: string } // the copy in Evani.App's own build folder is current: run it as it is
  | { kind: 'build'; exe: string; targetDir: string } // build the bridge into Evani.App's own folder first, then run it
  | { kind: 'busy'; reason: string; fix: string } // both copies are out of date and in use: wait

// What the tab does about the engine's live bridge before it starts (never a pack: that runs its prebuilt one).
// The launcher rebuilds the bridge in place when its sources are newer; a bridge another live server runs
// can't be replaced (Windows: "Access is denied"), so then the tab uses, or builds, its own copy elsewhere.
export function bridgePlan(o: { root: string; spareDir: string; windows: boolean; sources: number; mtime: (file: string) => number | null; inUse: (file: string) => boolean }): BridgePlan {
  const name = BRIDGE_NAME(o.windows)
  const own = path.join(o.root, 'target', 'debug', name)
  const ownAt = o.mtime(own)
  if (ownAt !== null && ownAt >= o.sources) return { kind: 'launcher' }
  if (ownAt === null || !o.inUse(own)) return { kind: 'launcher' }
  const exe = path.join(o.spareDir, 'debug', name)
  const spareAt = o.mtime(exe)
  if (spareAt !== null && spareAt >= o.sources) return { kind: 'run', exe }
  if (spareAt !== null && o.inUse(exe)) return { kind: 'busy', reason: 'The engine’s live server program is out of date, and other live servers are using every copy of it, so it can’t be rebuilt now.', fix: 'Try again once one of those live servers has stopped. Nothing of yours was stopped.' }
  return { kind: 'build', exe, targetDir: o.spareDir }
}

// The plain line while the tab builds its own copy of the bridge.
export const SPARE_BUILD_NOTE = 'Preparing the live server in a folder of its own (another live server is using the engine’s copy, so it is left alone): about 1 to 5 minutes the first time.'

// The port of the engine's address (80/443 when it names none). Null when it isn't an address.
export function portOf(url: string): number | null {
  try {
    const u = new URL(url)
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null
  } catch {
    return null
  }
}

const GAME_ARG = /^(apps\/)?[a-z0-9_-]{1,64}$/

// ---- Which engine: found from the project on screen (its evani.toml), or the settings ----

// An Evani.Dev game: a folder with an evani.toml (README "evani.toml").
export const GAME_MANIFEST = 'evani.toml'

export interface EngineTarget {
  root: string // the engine root (has the live launcher)
  game: string | null // "apps/<name>" when the project is one game of the engine, else null (the bridge's default)
  via: 'settings' | 'project' | 'bundled' | 'default' | 'download'
  projectId?: string // the Evani.App project it was found from
  // via 'bundled' (docs/evani-engine-in-app.md): the installed engine pack (root = <pack>/engine) ...
  pack?: { version: string; dir: string }
  // ... a game kept outside the engine (its app folder, the one with its evani.toml), started with --app-dir ...
  appDir?: string
  // ... whose pinned engine isn't installed: the tab offers the upgrade instead of starting anything.
  upgrade?: { game: string; appDir: string; from: string; to: string }
}

// An installed engine pack, as resolveEngine needs it (src/main/enginePackCore.ts installedPacks).
export interface BundledPack {
  version: string
  dir: string
  live: boolean
  protocol: string | null
}

// The pack resolveEngine may use for a pin (null: the live one), or why none can be.
function packFor(packs: readonly BundledPack[], pin: string | null): BundledPack | null {
  if (pin) return packs.find((p) => p.version === pin) ?? null
  return packs.find((p) => p.live) ?? packs[0] ?? null
}

type GameFs = { exists: (file: string) => boolean; list: (dir: string) => string[]; read?: (file: string) => string | null }

export interface OutsideGame {
  appDir: string // the game's app folder (the one with its evani.toml)
  id: string
  pin: string | null // its [engine] version pin (null: unpinned)
  workspace: string // the game's Cargo workspace (the folder holding apps/), or the app folder itself
  engine: string | null // the engine root its crates point at (evani-core's path), when that engine has the live launcher
}

// The game apps (apps/<id>/evani.toml) of a game workspace.
function appsIn(ws: string, fsx: GameFs): string[] {
  return fsx.list(path.join(ws, 'apps')).filter((a) => fsx.exists(path.join(ws, 'apps', a, GAME_MANIFEST)))
}

// The workspaces that may hold a game kept outside the engine: the project folder, then each folder one
// level down that is a Cargo workspace of its own (Evani.Dev's `new-game --app-dir` makes one: a Cargo.toml
// beside its apps/). Hidden folders and build output are skipped.
function gameWorkspaces(here: string, fsx: GameFs): string[] {
  if (appsIn(here, fsx).length) return [here] // a workspace at the top: as before, nothing further down
  const down = fsx
    .list(here)
    .filter((n) => !n.startsWith('.') && !/^(target|node_modules|dist|out)$/i.test(n))
    .map((n) => path.join(here, n))
    .filter((d) => fsx.exists(path.join(d, 'Cargo.toml')) && appsIn(d, fsx).length > 0)
  return [here, ...down]
}

// The engine a game kept outside it is made with, as the game itself says: its Cargo.toml's evani-core
// path (`new-game --app-dir` writes `evani-core = { path = "<engine>/crates/evani-core" }`). Only an
// engine with the live launcher counts. Looked for in the workspace, then the app folder.
export function declaredEngineOf(dirs: readonly string[], fsx: GameFs): string | null {
  for (const d of dirs) {
    const text = fsx.read?.(path.join(d, 'Cargo.toml'))
    const m = text ? /^\s*evani-core\s*=\s*\{[^}\n]*\bpath\s*=\s*"([^"\n]{1,500})"/m.exec(text) : null
    if (!m) continue
    const core = path.resolve(d, m[1].replace(/\\\\/g, '\\'))
    const root = path.dirname(path.dirname(core))
    if (fsx.exists(path.join(root, ...LIVE_SCRIPT))) return root
  }
  return null
}

// Every game kept outside any engine (Evani.Dev's `new-game <id> --app-dir <folder>`) in a project folder:
// the folder is its app folder (an evani.toml), or a game workspace with apps/<id>/evani.toml, at the top
// or one folder down (`game/apps/<id>`). Empty when it is none, or the folder is inside an engine.
export function outsideGamesOf(dir: string, fsx: GameFs): OutsideGame[] {
  if (!dir || !path.isAbsolute(dir) || engineRootAbove(dir, fsx.exists)) return []
  const here = path.resolve(dir)
  const found: { appDir: string; workspace: string }[] = []
  if (fsx.exists(path.join(here, GAME_MANIFEST))) found.push({ appDir: here, workspace: path.dirname(path.dirname(here)) })
  else for (const ws of gameWorkspaces(here, fsx)) for (const a of appsIn(ws, fsx)) found.push({ appDir: path.join(ws, 'apps', a), workspace: ws })
  const games: OutsideGame[] = []
  for (const f of found) {
    const id = path.basename(f.appDir).toLowerCase()
    if (!/^[a-z0-9_-]{1,64}$/.test(id)) continue
    const workspace = f.appDir === here ? here : f.workspace
    games.push({ appDir: f.appDir, id, pin: enginePinOf(fsx.read?.(path.join(f.appDir, GAME_MANIFEST)) ?? ''), workspace, engine: declaredEngineOf(f.appDir === here ? [path.dirname(path.dirname(here)), here] : [f.workspace, f.appDir], fsx) })
  }
  return games
}

// The one game kept outside the engine in a project folder (see outsideGamesOf). Null when it holds none or several.
export function outsideGameOf(dir: string, fsx: GameFs): OutsideGame | null {
  const games = outsideGamesOf(dir, fsx)
  return games.length === 1 ? games[0] : null
}

// The engine root at or above `dir`: the nearest folder with the live launcher (at most 6 levels up).
export function engineRootAbove(dir: string, exists: (file: string) => boolean): string | null {
  if (!dir || !path.isAbsolute(dir)) return null
  let d = path.resolve(dir)
  for (let i = 0; i < 7; i++) {
    if (exists(path.join(d, ...LIVE_SCRIPT))) return d
    const up = path.dirname(d)
    if (up === d) break
    d = up
  }
  return null
}

// Is this project folder an Evani.Dev game project? Yes when it is a game (has evani.toml) inside an
// engine, or the engine itself with at least one game under apps/. The game is "apps/<name>" only
// when the project is that game's own folder.
export function engineOfProject(dir: string, fsx: { exists: (file: string) => boolean; list: (dir: string) => string[] }): { root: string; game: string | null } | null {
  const root = engineRootAbove(dir, fsx.exists)
  if (!root) return null
  const here = path.resolve(dir)
  if (fsx.exists(path.join(here, GAME_MANIFEST))) {
    const rel = path.relative(root, here).split(path.sep).join('/')
    return { root, game: rel.startsWith('apps/') && GAME_ARG.test(rel) ? rel : null }
  }
  if (here !== root) return null
  const apps = fsx.list(path.join(root, 'apps'))
  return apps.some((a) => fsx.exists(path.join(root, 'apps', a, GAME_MANIFEST))) ? { root, game: null } : null
}

// The same two looks with async file calls, for a pass over every project (kit review, kitReview.ts): its blocking
// look up every project's parent folders froze Evani.App for 17 s on 9 Dec 2026 while Defender held the disk.
export async function engineRootAboveSoon(dir: string, exists: (file: string) => Promise<boolean>): Promise<string | null> {
  if (!dir || !path.isAbsolute(dir)) return null
  let d = path.resolve(dir)
  for (let i = 0; i < 7; i++) {
    if (await exists(path.join(d, ...LIVE_SCRIPT))) return d
    const up = path.dirname(d)
    if (up === d) break
    d = up
  }
  return null
}

export async function engineOfProjectSoon(dir: string, fsx: { exists: (file: string) => Promise<boolean>; list: (dir: string) => Promise<string[]> }): Promise<{ root: string; game: string | null } | null> {
  const root = await engineRootAboveSoon(dir, fsx.exists)
  if (!root) return null
  const here = path.resolve(dir)
  if (await fsx.exists(path.join(here, GAME_MANIFEST))) {
    const rel = path.relative(root, here).split(path.sep).join('/')
    return { root, game: rel.startsWith('apps/') && GAME_ARG.test(rel) ? rel : null }
  }
  if (here !== root) return null
  for (const a of await fsx.list(path.join(root, 'apps'))) if (await fsx.exists(path.join(root, 'apps', a, GAME_MANIFEST))) return { root, game: null }
  return null
}

// The engine the tab uses, in order (docs/evani-engine-in-app.md, section 4):
//   1. the folder in the tab's settings (a manual override);
//   2. the project on screen when it is a game inside an engine checkout;
//   3. the project on screen when it is a game outside the engine (at its top or one folder down):
//      the engine source folder its own crates point at (run with --app-dir); else the installed pack
//      of its pinned version (a pinned game builds only on its own engine), else the upgrade offer;
//      else, with no pack, the default folder or the downloaded copy;
//   4. any Evani.App project that is an engine checkout (the owner's checkout wins for the rest);
//   5. bundled: the installed pack marked live;
//   6. the default folder;
//   7. the copy Evani.App downloaded from the engine's public source (engineSourceCore.ts), only when
//      this PC has none of the above.
// A pack whose live protocol the tab doesn't speak is never used. The real reason and one fix when none is found.
export function resolveEngine(o: {
  setting: string
  projectId: string | null
  projects: { id: string; path: string }[]
  defaultFolder: string
  exists: (file: string) => boolean
  list: (dir: string) => string[]
  read?: (file: string) => string | null
  packs?: readonly BundledPack[]
  downloaded?: string | null // the downloaded copy's folder (has the live launcher)
}): { ok: true; target: EngineTarget } | { ok: false; reason: string; fix: string } {
  const fsx = { exists: o.exists, list: o.list, read: o.read }
  const packs = (o.packs ?? []).filter((p) => p.dir && path.isAbsolute(p.dir))
  const spoken = packs.filter((p) => !p.protocol || PACK_LIVE_PROTOCOLS.includes(p.protocol))
  const unspoken = packs.length > 0 && !spoken.length
  const set = o.setting.trim()
  if (set) {
    if (!path.isAbsolute(set)) return { ok: false, reason: `The engine folder in this tab’s settings (${set}) isn’t a full folder path.`, fix: 'Open Settings and choose the engine folder, or clear it to find the engine from the project.' }
    const found = engineOfProject(set, fsx)
    if (found) return { ok: true, target: { ...found, via: 'settings' } }
    const root = engineRootAbove(set, o.exists)
    if (root) return { ok: true, target: { root, game: null, via: 'settings' } }
    return { ok: false, reason: `The engine folder in this tab’s settings (${set}) isn’t an Evani.Dev engine: it has no live launcher (.vibedeck/dev-harness/live.mjs).`, fix: 'Open Settings and choose the Evani.Dev folder, or clear the folder to find the engine from the project.' }
  }
  const on = o.projectId ? o.projects.find((p) => p.id === o.projectId) : undefined
  const mine = on?.path ? engineOfProject(on.path, fsx) : null
  if (mine && on) return { ok: true, target: { ...mine, via: 'project', projectId: on.id } }
  const outside = on?.path ? outsideGameOf(on.path, fsx) : null
  const downloaded = o.downloaded && path.isAbsolute(o.downloaded) && o.exists(path.join(o.downloaded, ...LIVE_SCRIPT)) ? path.resolve(o.downloaded) : null
  // A game kept outside the engine on an engine source folder (not a bundled pack): the engine its own
  // crates point at, run with --app-dir. The bundled route below stays as it was.
  const declared = outside?.engine && !o.exists(path.join(outside.engine, '..', 'manifest.json')) ? path.resolve(outside.engine) : null
  if (outside && on && declared) {
    const via = downloaded && sameFolder(declared, downloaded) ? 'download' : 'project'
    return { ok: true, target: { root: declared, game: `apps/${outside.id}`, via, projectId: on.id, appDir: outside.appDir } }
  }
  if (outside && on && packs.length) {
    const live = packFor(spoken, null)
    if (!live) return { ok: false, reason: 'The game engine installed with Evani.App speaks a newer live protocol than this Evani.App.', fix: 'Update Evani.App.' }
    const pinned = packFor(spoken, outside.pin)
    const game = `apps/${outside.id}`
    if (pinned) return { ok: true, target: { root: path.join(pinned.dir, 'engine'), game, via: 'bundled', projectId: on.id, pack: { version: pinned.version, dir: pinned.dir }, appDir: outside.appDir } }
    return { ok: true, target: { root: path.join(live.dir, 'engine'), game, via: 'bundled', projectId: on.id, pack: { version: live.version, dir: live.dir }, appDir: outside.appDir, upgrade: { game: outside.id, appDir: outside.appDir, from: outside.pin!, to: live.version } } }
  }
  if (outside && on) {
    // No bundled engine and the game names none the tab can run: the engine folder, else the downloaded copy.
    const game = `apps/${outside.id}`
    if (o.defaultFolder && o.exists(path.join(o.defaultFolder, ...LIVE_SCRIPT))) return { ok: true, target: { root: path.resolve(o.defaultFolder), game, via: 'default', projectId: on.id, appDir: outside.appDir } }
    if (downloaded) return { ok: true, target: { root: downloaded, game, via: 'download', projectId: on.id, appDir: outside.appDir } }
    return { ok: false, reason: `This project’s game (${outside.id}) is kept outside the engine, and this PC has no Evani.Dev engine to run it yet.`, fix: 'Wait while Evani.App fetches the engine, or choose the engine folder in Settings.' }
  }
  for (const p of o.projects) {
    const found = p.path ? engineOfProject(p.path, fsx) : null
    if (found) return { ok: true, target: { ...found, via: 'project', projectId: p.id } }
  }
  const live = packFor(spoken, null)
  if (live) return { ok: true, target: { root: path.join(live.dir, 'engine'), game: null, via: 'bundled', pack: { version: live.version, dir: live.dir } } }
  if (o.defaultFolder && o.exists(path.join(o.defaultFolder, ...LIVE_SCRIPT))) return { ok: true, target: { root: path.resolve(o.defaultFolder), game: null, via: 'default' } }
  if (o.downloaded && path.isAbsolute(o.downloaded) && o.exists(path.join(o.downloaded, ...LIVE_SCRIPT))) return { ok: true, target: { root: path.resolve(o.downloaded), game: null, via: 'download' } }
  if (unspoken) return { ok: false, reason: 'The game engine installed with Evani.App speaks a newer live protocol than this Evani.App.', fix: 'Update Evani.App.' }
  return { ok: false, reason: 'No Evani.Dev game project is open, and no engine folder is set (an Evani.Dev project has an evani.toml and the live launcher).', fix: 'Open an Evani.Dev project, or choose the engine folder in Settings.' }
}

// ---- Starting a bundled engine (docs/evani-engine-in-app.md, section 4; ENGINE_PACK.md 4.2-4.3) ----

// The live session file the tab reads: a bundled engine's is in the state folder (the pack is
// read-only), a checkout's in <root>/.evani/live/.
export function sessionFileOf(target: Pick<EngineTarget, 'root' | 'via'> & { appDir?: string }, data: string): string {
  if (target.via === 'bundled') return path.join(data, STATE_DIR, 'live', 'session.json')
  // A game kept outside an engine source folder: the tab's own session file (given with --session), never the game's.
  if (target.appDir) return path.join(data, STATE_DIR, 'live', 'outside', 'session.json')
  return path.join(target.root, ...SESSION_FILE)
}

// Is the tab's engine a game kept outside an engine source folder (not a bundled pack)?
export const isOutsideSource = (t: Pick<EngineTarget, 'via'> & { appDir?: string } | null | undefined): boolean => !!t && !!t.appDir && t.via !== 'bundled'

// How the tab starts a bundled engine's live server: the pack's launcher when it can pass a game
// outside the engine and the session file (--app-dir, --session), else the pack's prebuilt bridge
// itself with the same flags. Never compiles, never writes into the pack: cwd is the state folder.
// `launcherText`: the pack's live.mjs (to see what it supports).
export function bundledLaunch(o: { pack: string; data: string; url: string; execPath: string; game?: string | null; appDir?: string; launcherText?: string | null; windows?: boolean; env: Record<string, string | undefined>; session?: string }): { command: string; args: string[]; cwd: string; env: Record<string, string> } | null {
  const port = portOf(o.url)
  if (port === null || port < 1024) return null
  const win = o.windows !== false
  const sep = win ? '\\' : '/'
  const engine = path.join(o.pack, 'engine')
  // A second engine (the shared game server keeps another game loaded) gets its own session file per port.
  const session = o.session ?? sessionFileOf({ root: engine, via: 'bundled' }, o.data)
  const which = o.appDir ? ['--app-dir', o.appDir] : o.game && GAME_ARG.test(o.game) ? ['--game', o.game] : []
  const env = engineEnv(o.env, { pack: o.pack, data: o.data, sep, game: o.appDir ? path.basename(o.appDir) : (o.game ?? 'sandbox'), node: o.execPath, windows: win })
  const cwd = path.join(o.data, STATE_DIR)
  const text = o.launcherText ?? ''
  if (/--app-dir/.test(text) && /--session/.test(text)) {
    return { command: o.execPath, args: [path.join(engine, ...LIVE_SCRIPT), '--port', String(port), '--quiet', ...which, '--session', session], cwd, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }
  }
  const bridge = path.join(o.pack, 'tools', 'bin', win ? 'evani-live-bridge.exe' : 'evani-live-bridge')
  return { command: bridge, args: ['serve', '--root', engine, '--port', String(port), '--quiet', ...which, '--session', session], cwd, env }
}

// ---- The bridge's session file: its dev token (LIVE_API.md 2.4, 4) ----

export const SESSION_FILE = ['.evani', 'live', 'session.json'] as const

export interface LiveSession {
  root: string
  game: string
  http: string // http://127.0.0.1:<P>
  ws: string // ws://127.0.0.1:<P>
  token: string
  pid: number | null
}

// The session file, checked: this protocol, a 64-hex token, localhost addresses on the tab's own port.
export function parseSession(text: unknown, port: number): { ok: true; session: LiveSession } | { ok: false; reason: string } {
  if (typeof text !== 'string' || text.length > 20_000) return { ok: false, reason: 'no session file' }
  let s: Record<string, unknown>
  try {
    s = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    return { ok: false, reason: 'the session file isn’t valid JSON' }
  }
  if (!s || typeof s !== 'object') return { ok: false, reason: 'the session file is empty' }
  if (s.protocol !== LIVE_PROTOCOL) return { ok: false, reason: `the live server speaks ${String(s.protocol ?? 'another protocol')}, not ${LIVE_PROTOCOL}` }
  if (typeof s.token !== 'string' || !/^[0-9a-f]{64}$/i.test(s.token)) return { ok: false, reason: 'the session file has no dev token' }
  const local = (raw: unknown, scheme: string): URL | null => {
    try {
      const u = new URL(String(raw))
      return u.protocol === scheme && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === port ? u : null
    } catch {
      return null
    }
  }
  const http = local(s.http, 'http:')
  const ws = local(s.ws, 'ws:')
  if (!http || !ws) return { ok: false, reason: `the session file’s live server isn’t on this computer’s port ${port}` }
  return {
    ok: true,
    session: {
      root: typeof s.root === 'string' ? s.root : '',
      game: typeof s.game === 'string' ? s.game : '',
      http: http.origin,
      ws: `ws://${ws.host}`,
      token: s.token,
      pid: typeof s.pid === 'number' && Number.isInteger(s.pid) ? s.pid : null
    }
  }
}

// Why the launcher stopped, from the end of its output: the real reason and one fix.
export function launchFailure(logTail: string, project: string | null): { reason: string; fix: string } {
  const lines = logTail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const last = lines.slice(-1)[0]?.slice(0, 240) ?? ''
  const all = lines.join('\n')
  if (/'cargo' is not recognized|cargo: (command )?not found|spawn cargo ENOENT/i.test(all)) return { reason: 'The live server needs Rust (cargo) to build, and cargo isn’t installed or isn’t on the PATH.', fix: 'Install Rust from rustup.rs, then try again.' }
  if (/trunk\S* (is not recognized|not found)|spawn trunk ENOENT/i.test(all)) return { reason: 'The live server builds the game with Trunk, and Trunk isn’t installed.', fix: 'Install it with “cargo install trunk”, then try again.' }
  if (/EADDRINUSE|address already in use|only one usage of each socket address/i.test(all)) return { reason: 'Another program already uses the engine’s port.', fix: 'Close that program, or change the engine address in Settings.' }
  const err = lines.find((l) => /^error(\[E\d+\])?:/.test(l))
  if (err) return { reason: `The live server didn’t compile: ${err.slice(0, 240)}`, fix: project ? `Send the error to ${project} to fix.` : 'Fix the compile error in the engine, then try again.' }
  return { reason: `The engine’s live server stopped as it started.${last ? ` It said: ${last}` : ''}`, fix: 'Try again. If it stops again, send the message to the engine’s project.' }
}

// The live server's /live/status "root": the engine folder it serves (LIVE_API.md 3.1). Null if it says none.
export function rootFromStatus(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null
  const root = (raw as { root?: unknown }).root
  return typeof root === "string" && root.trim() && root.length <= 500 ? root : null
}

// Something answers on the address but serves another folder than the engine folder: the plain
// message to show (LIVE_API.md section 12). Null when it's the engine folder, or says no root.
export function anotherEngine(root: string | null, folder: string): string | null {
  if (!root || sameFolder(root, folder)) return null
  return `Another engine is using this address (it serves ${root}, not ${folder}). Stop it or change the address in this tab’s settings, then try again.`
}

// The /live/status "app_dir": the folder of the game kept outside the engine it serves (LIVE_API.md 3.1). Null if none.
export function appDirFromStatus(raw: unknown): string | null {
  const d = raw && typeof raw === 'object' ? (raw as { app_dir?: unknown }).app_dir : null
  return typeof d === 'string' && d.trim() && d.length <= 500 ? d : null
}

// Something answers on the tab's address: is it a server the tab must leave alone? Another engine folder
// (anotherEngine), or, for a game kept outside an engine source folder, any live server this tab didn't
// start: one serving another game's folder, or someone's own server for this same game (the owner's
// `cargo xtask live`). The tab never adopts those: it has no dev token for them, and they aren't its to
// stop. Its own child is left to addressStep (it replaces its own run of another game). Null: go on.
export function foreignServer(seen: { root: string | null; appDir: string | null }, target: Pick<EngineTarget, 'root' | 'via'> & { appDir?: string }, ownChild: boolean): string | null {
  const other = anotherEngine(seen.root, target.root)
  if (other) return other
  if (!isOutsideSource(target) || ownChild) return null
  if (seen.appDir && !sameFolder(seen.appDir, target.appDir!)) return `Another live server is using this address (it runs the game in ${seen.appDir}, not ${target.appDir}).`
  return 'Another live server that this tab didn’t start is using this address. The tab runs this game on its own server, so it leaves that one alone.'
}

// Is this /live/status Evani.Dev's live server (or its launcher while the bridge compiles)?
export function isEvaniStatus(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  const s = raw as Record<string, unknown>
  // Any Live API version counts (a newer or older one gets the version message, not "something else").
  return s.protocol === LIVE_PROTOCOL || liveApiOf(s) !== null || s.engine === 'evani.dev' || typeof s.launcher === 'string'
}

// A relay message that says which Live API the engine speaks ({"type":"live_hello"|"hello","protocol":"evani-live/1"}).
// Undefined when the message isn't a hello; null when it is one without a version.
export function relayHello(text: unknown): number | null | undefined {
  if (typeof text !== 'string' || text.length > 20_000) return undefined
  try {
    const m = JSON.parse(text)
    if (!m || typeof m !== 'object' || (m.type !== 'live_hello' && m.type !== 'hello')) return undefined
    return liveApiOf(m)
  } catch {
    return undefined
  }
}

// Which run of the live server this is, from its session file (pid and start time; never the token).
// A different stamp after the engine was away means it restarted: the page needs a reload for its new token.
export function sessionStamp(text: unknown): string | null {
  if (typeof text !== 'string' || text.length > 20_000) return null
  try {
    const s = JSON.parse(text.replace(/^﻿/, ''))
    if (!s || typeof s !== 'object') return null
    const pid = typeof s.pid === 'number' ? s.pid : null
    const started = typeof s.started === 'string' ? s.started.slice(0, 64) : null
    return pid === null && started === null ? null : `${pid ?? ''}|${started ?? ''}`
  } catch {
    return null
  }
}

// ---- Connecting by itself: a gentle retry while the tab is open ----
//
// While the tab is open and the engine isn't connected (it starts late, it stopped, it
// restarted), `run` is tried again with a growing gap: 1 s, 2 s, 4 s ... up to 30 s. Starting
// the live server (`launch`) is tried far less often: at most once per launch gap, 20 s
// doubling to 5 min, so a build that fails isn't started again and again. `run` resolves true
// once connected, which ends the watch. stop() (the tab closed) ends it at once. "Try again"
// stays a manual extra: it calls kick(), which starts the gaps from the beginning.
export interface EngineWatchOptions {
  run: (o: { launch: boolean }) => Promise<boolean>
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  baseMs?: number
  maxMs?: number
  launchBaseMs?: number
  launchMaxMs?: number
}

export function createEngineWatch(o: EngineWatchOptions) {
  const base = o.baseMs ?? 1000
  const max = o.maxMs ?? 30_000
  const launchBase = o.launchBaseMs ?? 20_000
  const launchMax = o.launchMaxMs ?? 300_000
  let active = false
  let timer: unknown = null
  let attempt = 0
  let launches = 0
  let lastLaunch = 0
  let running = false
  let generation = 0

  const delay = (n: number) => Math.min(max, base * 2 ** Math.min(n, 20))
  const launchGap = (n: number) => Math.min(launchMax, launchBase * 2 ** Math.min(Math.max(0, n - 1), 20))

  function schedule(): void {
    if (!active) return
    if (timer !== null) o.clearTimer(timer)
    timer = o.setTimer(() => {
      timer = null
      void tick()
    }, delay(attempt))
  }

  async function tick(): Promise<void> {
    if (!active || running) return
    running = true
    const gen = generation
    const launch = o.now() - lastLaunch >= launchGap(launches)
    if (launch) {
      launches++
      lastLaunch = o.now()
    }
    let ok = false
    try {
      ok = await o.run({ launch })
    } catch {
      ok = false
    } finally {
      running = false
    }
    if (gen !== generation || !active) return
    if (ok) return stop()
    attempt++
    schedule()
  }

  // `launched`: the live server was just started (or tried) before the watch began, so the next start waits a launch gap.
  function start(opts: { launched?: boolean } = {}): void {
    if (active) return
    active = true
    attempt = 0
    launches = opts.launched ? 1 : 0
    lastLaunch = opts.launched ? o.now() : 0
    schedule()
  }

  function stop(): void {
    generation++
    active = false
    attempt = 0
    launches = 0
    if (timer !== null) o.clearTimer(timer)
    timer = null
  }

  // Look again soon (Try again, or news that the engine went away), from the shortest gap.
  function kick(opts: { launched?: boolean } = {}): void {
    if (!active) return start(opts)
    attempt = 0
    if (opts.launched) {
      launches = Math.max(1, launches)
      lastLaunch = o.now()
    }
    schedule()
  }

  return {
    start,
    stop,
    kick,
    get active() {
      return active
    },
    get attempt() {
      return attempt
    },
    nextDelay: () => delay(attempt)
  }
}

// The game the live server serves ("sandbox"), from /live/status.
export function gameFromStatus(raw: unknown): string | null {
  const g = raw && typeof raw === 'object' ? (raw as { game?: unknown }).game : null
  return typeof g === 'string' && /^[A-Za-z0-9_./-]{1,80}$/.test(g) ? g : null
}

// The live server runs another game than the project on screen's ("apps/kart" vs "sandbox"): the plain
// reason. Null when it's the same game, or the project names no game (the engine root itself).
export function gameMismatch(running: string | null, wanted: string | null): string | null {
  if (!running || !wanted) return null
  const name = (g: string) => g.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()!.toLowerCase()
  return name(running) === name(wanted) ? null : `The live server on this address runs the ${running} game, not ${name(wanted)}.`
}

// ---- Which game is on the engine's address, and what the tab does about it ----
// Evani.Dev's launcher contract (LIVE_API.md 2.1, 2.6; Evani.Dev note 2026-11-18):
//   /live/status has a `launcher` field ("building-bridge") while the launcher prepares the game
//   (it names the game in `game`; older engines say "sandbox" whatever game they prepare), so that
//   status is "preparing", never a game to compare. A real status of another game is either our own
//   earlier run (the launcher stops it by its recorded pid and takes the port) or a foreign
//   process (the launcher leaves it alone, prints one plain line and exits 3). The tab proves
//   nothing itself: it stops only the child it started, and otherwise lets the launcher decide.

// The launcher's holding phase from /live/status ("building-bridge"); null once the real server answers.
export function launcherFromStatus(raw: unknown): string | null {
  const l = raw && typeof raw === 'object' ? (raw as { launcher?: unknown }).launcher : null
  return typeof l === 'string' && l.trim() ? l.trim().slice(0, 60) : null
}

const gameName = (g: string): string => g.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()!.toLowerCase()

// The plain line while the game is being prepared ("Starting material-view…").
export function preparingNote(game: string | null, launcher: string | null): string {
  const name = game ? gameName(game) : null
  const head = name ? `Starting ${name}…` : 'Starting the game…'
  return launcher === 'building-bridge' ? `${head} Preparing the live server first: it rebuilds after engine updates, about 1 to 3 minutes.` : head
}

export type AddressStep =
  | 'ready' // the right game answers
  | 'preparing' // the launcher is preparing a game: wait and keep watching
  | 'replace-own' // the child this tab started runs another game: stop it by its pid, start this game
  | 'start' // another game answers and the tab can't prove it is its own: the launcher decides

export function addressStep(o: { launcher: string | null; running: string | null; wanted: string | null; ownChild: boolean }): AddressStep {
  if (o.launcher) {
    // The holding status of an older engine says "sandbox" for any game: no comparison. A newer one
    // names its game honestly, so another game's name here is another game.
    const honest = !!o.running && gameName(o.running) !== 'sandbox'
    if (!honest || !gameMismatch(o.running, o.wanted)) return 'preparing'
  }
  if (!gameMismatch(o.running, o.wanted)) return 'ready'
  return o.ownChild ? 'replace-own' : 'start'
}

// The launcher refused the address (exit code 3): something it didn't start holds it. Its one plain
// line says what; the tab leaves that alone and says so, with no "stop it yourself" instruction.
export function launcherRefusal(exitCode: number | null, logTail: string): { reason: string; fix: string } | null {
  if (exitCode !== 3) return null
  const last = logTail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-1)[0]
  if (!last || !/\bheld by\b/i.test(last)) return null
  const reason = last.replace(/\s*(Stop it|Close it)[^.]*\.\s*$/i, '').slice(0, 300)
  return { reason, fix: HELD_FIX }
}

// A foreign process on the address: nothing was stopped; the way on that never needs a stop.
export const HELD_FIX = 'Nothing of yours was stopped. Choose another address for this tab in Settings, or try again once that program has finished.'

export interface AddressProbe {
  up: boolean
  evani: boolean
  game: string | null
  launcher: string | null
}
export type AddressStart = { ok: true } | { ok: false; error: string; fix: string; held?: boolean }
export type AddressOutcome<P extends AddressProbe = AddressProbe> =
  | { kind: 'up'; probe: P }
  | { kind: 'error'; error: string; fix: string; held?: boolean }
  | { kind: 'quiet' } // a quiet look (no launching) found another game: nothing to show, nothing started
  | { kind: 'killed' }

export interface AddressDeps<P extends AddressProbe> {
  probe(): Promise<P>
  // Something else answers (a non-Evani program, another engine folder): the error to show, or null.
  foreign(p: P): { error: string; fix: string } | null
  startLauncher(): Promise<AddressStart> // returns once the right game's server (or its holding status) answers
  ownChild(): boolean // a live server child this tab started is still running
  stopOwnChild(): Promise<boolean> // stop that child (by pid) and wait for the address to be free
  note(text: string | null): void // "Starting <game>…" while it prepares; null clears it
  sleep(ms: number): Promise<void>
  now(): number
  killed(): boolean
}

// Settle what is on the address into a ready server for `wanted`, or the one honest error.
export async function settleAddress<P extends AddressProbe>(o: { wanted: string | null; launch: boolean; preparingMs?: number }, d: AddressDeps<P>): Promise<AddressOutcome<P>> {
  const prepareMs = o.preparingMs ?? 6 * 60_000
  let p = await d.probe()
  let starts = 0
  for (let round = 0; round < 8; round++) {
    if (d.killed()) return { kind: 'killed' }
    if (p.up) {
      const f = d.foreign(p)
      if (f) return { kind: 'error', ...f }
    }
    if (!p.up) {
      if (!o.launch) return { kind: 'quiet' }
      if (starts >= 2) return { kind: 'error', error: 'The engine’s live server started but doesn’t answer.', fix: 'Try again.' }
      starts++
      d.note(preparingNote(o.wanted, null))
      const r = await d.startLauncher()
      if (d.killed()) return { kind: 'killed' }
      if (!r.ok) return { kind: 'error', error: r.error, fix: r.fix, ...(r.held ? { held: true } : {}) }
      p = await d.probe()
      continue
    }
    const own = d.ownChild()
    const step = addressStep({ launcher: p.launcher, running: p.game, wanted: o.wanted, ownChild: own })
    if (step === 'ready') {
      d.note(null)
      return { kind: 'up', probe: p }
    }
    if (step === 'preparing') {
      // The launcher is preparing (it may rebuild after engine updates): wait, and keep saying so.
      const end = d.now() + prepareMs
      d.note(preparingNote(o.wanted ?? p.game, p.launcher))
      while (p.up && p.launcher && d.now() < end) {
        await d.sleep(1000)
        if (d.killed()) return { kind: 'killed' }
        p = await d.probe()
      }
      if (p.up && p.launcher) return { kind: 'error', error: 'The live server on this address is still preparing a game.', fix: 'Try again in a few minutes.' }
      continue
    }
    // Another game answers on the address.
    if (!o.launch) return { kind: 'quiet' }
    d.note(preparingNote(o.wanted, null))
    if (step === 'replace-own') {
      if (!(await d.stopOwnChild())) return { kind: 'error', error: 'The live server for the other game didn’t stop.', fix: 'Try again in a moment.' }
      if (d.killed()) return { kind: 'killed' }
      p = await d.probe()
      continue
    }
    // 'start': the launcher stops its own earlier run by pid and takes the address, or refuses a foreign one.
    if (starts >= 2) return { kind: 'error', error: 'The live server on this address still runs another game.', fix: HELD_FIX }
    starts++
    const r = await d.startLauncher()
    if (d.killed()) return { kind: 'killed' }
    if (!r.ok) return { kind: 'error', error: r.error, fix: r.fix, ...(r.held ? { held: true } : {}) }
    p = await d.probe()
  }
  return { kind: 'error', error: 'The live server on this address keeps changing games.', fix: 'Try again.' }
}

// The live server's /live/status: where its relay is (ws://localhost:<port> only).
export function relayFromStatus(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const relay = (raw as { relay?: unknown }).relay
  if (typeof relay !== 'string') return null
  try {
    const u = new URL(relay)
    if (u.protocol !== 'ws:' || (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') || !u.port) return null
    return `ws://${u.hostname}:${u.port}`
  } catch {
    return null
  }
}

// What the relay says, as far as this tab cares (anything else is dropped):
//   chat         someone typed in the engine page's own chat panel (a page can
//                send this without you: it only ever becomes a draft for you to send)
//   status       the live server's build news (rebuilding, built, error...)
//   swapped      a page swapped to a new build in place (or couldn't)
export type RelayNote =
  | { type: 'chat'; text: string }
  | { type: 'status'; state: string; message: string; build?: number; url?: string }
  | { type: 'swapped'; build: number; ok: boolean }

export function parseRelay(text: unknown): RelayNote | null {
  if (typeof text !== 'string' || text.length > 200_000) return null
  let m: Record<string, unknown>
  try {
    m = JSON.parse(text)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object') return null
  const build = typeof m.build === 'number' && Number.isInteger(m.build) && m.build >= 0 ? m.build : undefined
  if (m.type === 'chat' && typeof m.text === 'string' && m.text.trim()) return { type: 'chat', text: m.text.slice(0, 2000) }
  if (m.type === 'live_status' && typeof m.state === 'string') {
    const message = typeof m.message === 'string' ? m.message.slice(0, 300) : ''
    // The build's folder on the engine's server ("/live-pkg/12/"), for the hidden check.
    const url = buildUrl(m.url) ?? undefined
    return { type: 'status', state: m.state.slice(0, 40), message, ...(build !== undefined ? { build } : {}), ...(url ? { url } : {}) }
  }
  if ((m.type === 'live_swapped' || m.type === 'live_swap_failed') && build !== undefined) return { type: 'swapped', build, ok: m.type === 'live_swapped' }
  return null
}

// The engine's own chat panel shows the orchestrator's reply too (and as a toast when it's closed).
export const relayReply = (text: string): string => JSON.stringify({ type: 'chat_reply', text: text.slice(0, 4000), from: 'evani-dev' })

// Each project's chat lines in the tab (the newest 40; the full conversation is in the project's chat).
export function createDevChats(o: { now: () => number; newId: () => string; keep?: number }) {
  const keep = o.keep ?? 40
  const lines = new Map<string, DevChatLine[]>()
  return {
    add(projectId: string, who: DevChatLine['who'], text: string, bad = false, tag?: string): DevChatLine {
      const line: DevChatLine = { id: o.newId(), who, text: text.slice(0, 4000), at: o.now(), ...(bad ? { bad } : {}), ...(tag ? { tag } : {}) }
      const list = [...(lines.get(projectId) ?? []), line].slice(-keep)
      lines.set(projectId, list)
      return line
    },
    of: (projectId: string | null): DevChatLine[] => (projectId ? (lines.get(projectId) ?? []) : [])
  }
}
