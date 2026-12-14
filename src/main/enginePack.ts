// The Evani.Dev engine inside Evani.App, wired in (docs/evani-engine-in-app.md). The disk work is in
// enginePackCore.ts and the words in src/shared/enginePack.ts; this file:
//   - at start (a moment after the window is up; never in the updater's smoke test): places the
//     installer's pack (route A), then, in a download install whose pinned engine still isn't there,
//     fetches it by route B in the background; then runs the engine's retention plan,
//   - answers the Evani.dev tab: the installed packs, the engine's state while it is being placed,
//     the requirements check (evani-reqcheck), the upgrade (upgrade-engine) and its pictures,
//   - starts every engine command with the pack's child environment (4.2), below normal priority,
//     and stops what it started when Evani.App quits.

import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { killTree } from './killTree'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CARGO_HOME_DIR,
  ENGINES_DIR,
  ENGINE_DATA_DIR,
  REQCHECK_DIR,
  STAGED_DIR,
  STATE_DIR,
  WINDOWS_PLATFORM,
  cargoConfigFrom,
  engineEnv,
  isRuntimeMissing,
  requirementsNeedCard,
  runtimeMissingView,
  parseEnginesPlan,
  parseUpgradeReport,
  pinOf,
  requirementsView,
  type EnginePin,
  type EnginesPlan,
  type PackStatus,
  type RequirementsView,
  type UpgradeReport,
  type UpgradeRunView
} from '../shared/enginePack'
import { fetchHosted, freeBytesOf, installedPacks, placeStaged, readRecord, type InstalledPack } from './enginePackCore'
import { createSourceRunner } from './engineSourceCore'
import { ENGINE_SOURCE } from '../shared/engineSource'
import { smokeTest, headless } from './health'
import { selfBuilt } from './shellSelfBuild'

const WIN = process.platform === 'win32'

export const engineDataDir = (): string => path.join(app.getPath('userData'), ENGINE_DATA_DIR)
const enginesDir = () => path.join(engineDataDir(), ENGINES_DIR)

// The engine this build of Evani.App carries (package.json evaniBuild.engine, written by package.mjs).
let pinCache: EnginePin | null | undefined
export function appEnginePin(): EnginePin | null {
  if (pinCache !== undefined) return pinCache
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'))
    pinCache = pinOf(pkg?.evaniBuild?.engine)
  } catch {
    pinCache = null
  }
  return pinCache
}

// ---- The installed packs (cached: the tab asks on every look) ----

let packsCache: { at: number; packs: InstalledPack[] } | null = null
export function enginePacks(): InstalledPack[] {
  if (packsCache && Date.now() - packsCache.at < 10_000) return packsCache.packs
  const packs = installedPacks(enginesDir()).filter((p) => !p.platform || p.platform === WINDOWS_PLATFORM || !WIN)
  packsCache = { at: Date.now(), packs }
  return packs
}
const forgetPacks = () => (packsCache = null)

// ---- The engine's state while it is being placed or fetched ----

let status: PackStatus = { phase: 'none' }
const listeners = new Set<() => void>()
export function onEnginePackChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
let lastTell = 0
function setStatus(s: PackStatus): void {
  status = s
  const now = Date.now()
  // Progress at most a few times a second; every phase change at once.
  if (s.phase === 'checking' || s.phase === 'downloading') {
    if (now - lastTell < 250) return
  }
  lastTell = now
  for (const fn of listeners) fn()
}
export function enginePackStatus(): PackStatus {
  if (status.phase === 'none' || status.phase === 'ready') {
    const damaged = readRecord(engineDataDir()).damaged
    if (damaged && !enginePacks().some((p) => p.version === damaged.version)) return { phase: 'damaged', version: damaged.version, message: 'Evani’s engine files are damaged; reinstall Evani.App.', fix: 'Reinstall Evani.App from evani.app.' }
  }
  return status
}

// ---- At start ----

let started: Promise<void> | null = null
const children = new Set<ChildProcess>()

// Route B is for download installs: a self build (Restart & update) and a source run never fetch.
const mayFetch = () => app.isPackaged && !selfBuilt() && !smokeTest

// ---- The engine from its public source on GitHub (engineSourceCore.ts, docs/evani-engine-from-github.md) ----
// For any install with no engine of its own (a self build on a second PC included): fetched by itself at
// start, then a newer release looked for at most once a day. A PC with an engine of its own never fetches.

let localEngine: () => boolean = () => true // until the Evani.dev tab says how to look (evaniDev.ts): never fetch
export function setLocalEngine(fn: () => boolean): void {
  localEngine = fn
}
// A test instance (headless, EVANI_ENGINE_SOURCE=1) may point both addresses at its own local fake server.
const testSource = headless && process.env.EVANI_ENGINE_SOURCE === '1' && !!process.env.EVANI_ENGINE_SOURCE_API
// Made on first use, once the data folder is settled (a test instance's --user-data-dir).
let sourceRunner: ReturnType<typeof createSourceRunner> | null = null
const source = () => (sourceRunner ??= createSourceRunner({
  data: engineDataDir(),
  repo: ENGINE_SOURCE.repo,
  tag: ENGINE_SOURCE.tag,
  api: testSource ? String(process.env.EVANI_ENGINE_SOURCE_API) : ENGINE_SOURCE.api,
  codeload: testSource ? String(process.env.EVANI_ENGINE_SOURCE_CODELOAD || process.env.EVANI_ENGINE_SOURCE_API) : ENGINE_SOURCE.codeload,
  allowLocal: testSource,
  enabled: () => !smokeTest && (!headless || process.env.EVANI_ENGINE_SOURCE === '1'),
  localEngine: () => enginePacks().length > 0 || localEngine(),
  setStatus,
  later: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return { cancel: () => clearTimeout(t) }
  },
  log: (line) => console.log(line)
}))
// The downloaded copy the tab may use (null: none yet).
export const downloadedEngine = (): string | null => source().active()?.dir ?? null

export function startEnginePack(o: { force?: boolean } = {}): Promise<void> {
  if (started) return started
  started = (async () => {
    if (smokeTest) return // the updater's throwaway profile must never take the pack out of the install
    if (headless && process.env.EVANI_ENGINE_PLACE !== '1' && process.env.EVANI_ENGINE_SOURCE !== '1') return
    const pin = appEnginePin()
    const resources = process.resourcesPath
    let placed = false
    // Route A: whatever pack the installer staged (normally the pinned one).
    const stagedRoot = resources ? path.join(resources, STAGED_DIR) : ''
    let versions: string[] = []
    try {
      versions = stagedRoot ? fs.readdirSync(stagedRoot).filter((v) => /^\d+\.\d+\.\d+$/.test(v)) : []
    } catch {
      versions = []
    }
    for (const v of versions) {
      try {
        const r = await placeStaged({ resources, data: engineDataDir(), version: v, platform: WINDOWS_PLATFORM, onStatus: setStatus })
        forgetPacks()
        if (r.ok && r.placed) placed = true
        if (!r.ok) console.log(`[engine] the engine ${v} wasn't placed: ${r.status.message ?? r.status.phase}`)
      } catch (e) {
        console.log(`[engine] placing engine ${v} failed: ${(e as Error).message}`)
        setStatus({ phase: 'failed', version: v, message: `Evani’s game engine couldn’t be set up (${(e as Error).message}).`, fix: 'Press Try again, or reinstall Evani.App.' })
      }
    }
    // Also a pack placed by an older run whose marker went (or a first install of this design).
    if (pin && !placed) {
      const live = enginePacks().find((p) => p.live)
      const mine = enginePacks().find((p) => p.version === pin.version)
      if (mine && !live) {
        fs.writeFileSync(path.join(mine.dir, '.evani-live'), '')
        forgetPacks()
      }
    }
    // Route B: the pinned engine still isn't here (an engine change, a skipped version, an old install).
    if (pin && pin.feed && mayFetch() && !enginePacks().some((p) => p.version === pin.version)) {
      const r = await fetchHosted({ feed: pin.feed, version: pin.version, platform: pin.platform, data: engineDataDir(), ...(pin.pubkey ? { pubkey: pin.pubkey } : {}), onStatus: setStatus, live: true })
      forgetPacks()
      if (!r.ok) {
        console.log(`[engine] ${r.reason}`)
        setStatus(r.status ?? { phase: 'failed', version: pin.version, message: r.reason, fix: 'Evani.App tries again next time it starts; until then games use the engine you have.' })
      } else placed = true
    }
    if (placed) {
      if (status.phase !== 'failed' && status.phase !== 'no-space' && status.phase !== 'damaged') setStatus({ phase: 'ready', ...(pin ? { version: pin.version } : {}) })
      void runRetention().catch((e) => console.log(`[engine] retention: ${(e as Error).message}`))
    }
    // No pack, and no engine of this PC's own: the engine's public source (the runner decides; it also
    // looks for a newer release once a day, and tries again by itself after a failure).
    forgetPacks()
    if (!enginePacks().length) await source().run({ force: !!o.force })
  })().catch((e) => console.log(`[engine] ${(e as Error).message}`))
  return started
}

// Try again (the tab's button, after a full disk or a failed download): one more go.
export function retryEnginePack(): Promise<void> {
  if (status.phase === 'placing' || status.phase === 'checking' || status.phase === 'downloading' || !!sourceRunner?.busy()) return started ?? Promise.resolve()
  started = null
  status = { phase: 'none' }
  return startEnginePack({ force: true })
}

export function stopEnginePack(): void {
  sourceRunner?.stop()
  for (const c of children) stopChild(c)
  children.clear()
}

function stopChild(c: ChildProcess): void {
  if (c.exitCode !== null || !c.pid) return
  void killTree(c.pid) // killTree.ts: time-limited, by id, the whole tree or group
}

// ---- Engine commands, with the pack's environment ----

export function packEnv(pack: string, game?: string | null): Record<string, string> {
  const data = engineDataDir()
  // CARGO_HOME's config.toml: the pack's vendor folder for offline builds (4.2).
  try {
    const template = fs.readFileSync(path.join(pack, 'cargo-config.toml'), 'utf8')
    const home = path.join(data, CARGO_HOME_DIR)
    fs.mkdirSync(home, { recursive: true })
    const text = cargoConfigFrom(template, pack)
    const file = path.join(home, 'config.toml')
    if ((fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') !== text) fs.writeFileSync(file, text)
    fs.mkdirSync(path.join(data, STATE_DIR), { recursive: true })
  } catch (e) {
    console.log(`[engine] cargo settings: ${(e as Error).message}`)
  }
  return engineEnv(process.env, { pack, data, sep: WIN ? '\\' : '/', game, node: process.execPath, windows: WIN })
}

// Make sure the pack's cargo settings exist before its live server starts (evaniDev.ts).
export const preparePack = (pack: string, game?: string | null): Record<string, string> => packEnv(pack, game)

function runTool(pack: string, exe: string, args: string[], o: { timeoutMs: number; game?: string | null; extraEnv?: Record<string, string> } = { timeoutMs: 120_000 }): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const env = { ...packEnv(pack, o.game), ...(process.execPath.toLowerCase().includes('electron') ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...o.extraEnv }
    let child: ChildProcess
    try {
      child = spawn(path.join(pack, 'tools', 'bin', WIN ? `${exe}.exe` : exe), args, { cwd: path.join(engineDataDir(), STATE_DIR), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(WIN ? {} : { detached: true }) })
    } catch (e) {
      return resolve({ code: null, out: '', err: (e as Error).message })
    }
    children.add(child)
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // normal priority, then
    }
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => (out = (out + d.toString()).slice(-4_000_000)))
    child.stderr?.on('data', (d) => (err = (err + d.toString()).slice(-20_000)))
    const timer = setTimeout(() => stopChild(child), o.timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      children.delete(child)
      resolve({ code: null, out, err: err || e.message })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      children.delete(child)
      resolve({ code, out, err })
    })
  })
}

const livePack = (): InstalledPack | null => enginePacks().find((p) => p.live) ?? enginePacks()[0] ?? null

// ---- The requirements card (4.6) ----

let reqs: RequirementsView | null = null
let reqsRunning: Promise<RequirementsView> | null = null
let reqsDismissed = false
let reqsAskedAt = 0

export function requirementsState(): { view: RequirementsView | null; dismissed: boolean } {
  return { view: reqs, dismissed: reqsDismissed }
}

export function checkRequirements(pack: string | null = livePack()?.dir ?? null): Promise<RequirementsView> {
  if (reqsRunning) return reqsRunning
  if (!pack) return Promise.resolve({ state: 'error', missing: [], error: 'There’s no game engine to check the build tools with.' })
  reqs = { state: 'checking', missing: [] }
  for (const fn of listeners) fn()
  reqsAskedAt = Date.now()
  const work = path.join(engineDataDir(), REQCHECK_DIR)
  fs.mkdirSync(work, { recursive: true })
  reqsRunning = runTool(pack, 'evani-reqcheck', ['--json', '--work', work], { timeoutMs: 180_000 })
    .then((r) => {
      let raw: unknown = null
      try {
        raw = JSON.parse(r.out)
      } catch {
        raw = null
      }
      // The checker itself can't start on a PC without Microsoft's C++ runtime: the card says what to install.
      reqs = isRuntimeMissing(r.code) ? runtimeMissingView(freeBytesOf(engineDataDir())) : requirementsView(raw, freeBytesOf(engineDataDir()))
      if (!requirementsNeedCard(reqs)) reqsDismissed = false
      return reqs
    })
    .finally(() => {
      reqsRunning = null
      for (const fn of listeners) fn()
    })
  return reqsRunning
}

// The card's Install button: the official page (evani-reqcheck --open <id>), never an installer of ours.
export async function openRequirement(id: string): Promise<{ ok: boolean; error?: string }> {
  const pack = livePack()?.dir
  if (!pack || !/^[a-z0-9-]{1,60}$/.test(id) || !reqs?.missing.some((m) => m.id === id)) return { ok: false, error: 'That tool isn’t on the list.' }
  const r = await runTool(pack, 'evani-reqcheck', ['--open', id], { timeoutMs: 30_000 })
  if (r.code === 0) return { ok: true }
  // The checker can't start (no C++ runtime yet), or failed: the official page by Evani.App's own way out.
  const url = reqs?.missing.find((m) => m.id === id)?.install_url
  if (url) {
    const { openExternal } = await import('./browser') // http/https only
    openExternal(url)
    return { ok: true }
  }
  return { ok: false, error: r.err.trim().slice(0, 300) || 'The page didn’t open.' }
}

export function dismissRequirements(): void {
  reqsDismissed = true
  for (const fn of listeners) fn()
}

// The window came back while the card shows (the user may have installed the tools): check again.
// Event-driven only, never on a timer; at most once every 20 s.
export function requirementsOnFocus(): void {
  if (!reqs || !requirementsNeedCard(reqs) || reqs.state === 'checking' || reqsDismissed) return
  if (Date.now() - reqsAskedAt < 20_000) return
  void checkRequirements()
}

// ---- The upgrade offer (4.4) ----

export type UpgradeRun = UpgradeRunView

let upgrade: UpgradeRun | null = null
export const upgradeState = (): UpgradeRun | null => upgrade

const pngUrl = (file: string): string | undefined => {
  try {
    const b = fs.readFileSync(file)
    return b.length <= 12 * 1024 * 1024 ? `data:image/png;base64,${b.toString('base64')}` : undefined
  } catch {
    return undefined
  }
}

// The new pack's `upgrade-engine --app-dir <app> [--dry-run]`: the game changes only when its copy
// built and checked (and never on a dry run). Pictures from the report's folder.
export async function runUpgrade(o: { appDir: string; from: string; to: string; dry: boolean }): Promise<UpgradeRun> {
  if (upgrade?.state === 'running') return upgrade
  const pack = enginePacks().find((p) => p.version === o.to)
  if (!pack) return (upgrade = { ...o, state: 'failed', error: `Engine ${o.to} isn’t installed.` })
  upgrade = { ...o, state: 'running' }
  for (const fn of listeners) fn()
  const id = path.basename(o.appDir).toLowerCase()
  const args = ['upgrade-engine', '--app-dir', o.appDir, ...(o.dry ? ['--dry-run'] : [])]
  const r = await runTool(pack.dir, 'evani', args, { timeoutMs: 30 * 60_000, game: id })
  const folder = path.join(engineDataDir(), STATE_DIR, 'upgrade', `${id}-${o.from}-to-${o.to}`)
  let report: UpgradeReport | null = null
  try {
    report = parseUpgradeReport(fs.readFileSync(path.join(folder, 'upgrade-report.json'), 'utf8'))
  } catch {
    report = null
  }
  const pics = report?.pictures
  upgrade = {
    ...o,
    state: r.code === 0 ? 'done' : 'failed',
    ...(report ? { report } : {}),
    ...(pics ? { pictures: { ...(pics.before ? { before: pngUrl(path.join(folder, pics.before)) } : {}), ...(pics.after ? { after: pngUrl(path.join(folder, pics.after)) } : {}), ...(pics.diff ? { diff: pngUrl(path.join(folder, pics.diff)) } : {}) } } : {}),
    ...(r.code !== 0 ? { error: report?.summary || r.err.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400) || 'The upgrade didn’t finish; the game is unchanged.' } : {})
  }
  if (!o.dry && r.code === 0) void runRetention().catch(() => {})
  for (const fn of listeners) fn()
  return upgrade
}

export function dismissUpgrade(): void {
  if (upgrade?.state === 'running') return
  upgrade = null
  for (const fn of listeners) fn()
}

// ---- Retention (4.5) ----

let retentionAsk: EnginesPlan | null = null
export const retentionQuestion = (): EnginesPlan | null => retentionAsk

// Where games are looked for: every project folder, and Documents\Evani Games.
let gameFolders: () => string[] = () => []
export function setGameFolders(fn: () => string[]): void {
  gameFolders = fn
}

export async function runRetention(): Promise<EnginesPlan | null> {
  const live = livePack()
  if (!live) return null
  const folders = [...new Set([...gameFolders(), path.join(app.getPath('documents'), 'Evani Games')])].filter((f) => f && fs.existsSync(f)).slice(0, 60)
  const base = ['engines', '--dir', enginesDir(), ...folders.flatMap((f) => ['--games', f]), '--live', live.version, '--json']
  const plan = parseEnginesPlan((await runTool(live.dir, 'evani', base, { timeoutMs: 120_000 })).out)
  if (!plan) return null
  if (plan.overCap) {
    retentionAsk = plan // the tab asks which game to upgrade or which old engine to remove
    for (const fn of listeners) fn()
    return plan
  }
  retentionAsk = null
  if (plan.steps > 0) {
    await runTool(live.dir, 'evani', [...base.slice(0, -1), '--apply', '--json'], { timeoutMs: 300_000 })
    forgetPacks()
  }
  return plan
}
