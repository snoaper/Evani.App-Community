// The Evani.dev tab's Publish button (docs/one-click-publish.md): runs `cargo xtask publish <game>`
// (never `--serve`) in the engine root at below-normal priority with the cargo jobs capped, one
// build at a time, with a timeout and Stop; then raises the publish-version card through the
// library desk (evaniToolsCore offerGame). Only the owner's Publish click on that card uploads.
// After it, the game project notes the library's version (--mark-published, recordGamePublished).
// The logic lives in evaniDevPublishCore.ts; this file gives it the real processes and files.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registeredBuildEnv } from './buildStorageCore'
import { runTool, toolEnv } from './appStudioDev'
import { smoothEnv } from './smoothDesktop'
import { cargoConfigSetsJobs, hasEnv } from './smoothDesktopCore'
import { createGamePublisher, listGames, checkRoot, publishJobs, summaryFile, type GameDesk, type FsLike } from './evaniDevPublishCore'
import type { DevGames, DevPublish } from '../shared/evaniDev'

const fsx: FsLike = {
  exists: (f) => fs.existsSync(f),
  list: (dir) => {
    try {
      return fs.readdirSync(dir).slice(0, 500)
    } catch {
      return []
    }
  }
}

const readText = (f: string): string | null => {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

// cargo on PATH, else rustup's own folder.
function cargoBin(): string {
  const exe = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe)
  }
  const home = path.join(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'bin', exe)
  return fs.existsSync(home) ? home : exe
}

// The build's environment: about 60% of the cores for cargo (unless the project's config sets
// its own jobs), then the "smooth desktop" limits, which never override a value already set.
function buildEnv(root: string): Record<string, string> {
  const base: Record<string, string | undefined> = toolEnv()
  Object.assign(base, registeredBuildEnv(root, base))
  const cargoHome = base.CARGO_HOME || path.join(os.homedir(), '.cargo')
  if (!hasEnv(base, 'CARGO_BUILD_JOBS') && !cargoConfigSetsJobs({ dir: root, cargoHome, readText })) {
    base.CARGO_BUILD_JOBS = String(publishJobs(os.availableParallelism?.() ?? os.cpus().length))
  }
  const env = smoothEnv(base, root) ?? base
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v
  return out
}

// summary.json, only when written by this run (the file's time, not its own "created" text).
function readSummary(root: string, game: string, since: number): string | null {
  const f = summaryFile(root, game)
  try {
    const st = fs.statSync(f)
    if (st.mtimeMs < since - 2000 || st.size > 8 * 1024 * 1024) return null
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

let desk: GameDesk | null = null
let listener: (s: DevPublish | undefined) => void = () => {}

const publisher = createGamePublisher({
  run: (args, o) => runTool(cargoBin(), args, { cwd: o.cwd, env: buildEnv(o.cwd), timeoutMs: o.timeoutMs, signal: o.signal, onLine: (line) => o.onLine(line) }),
  readSummary,
  fsx,
  now: () => Date.now(),
  desk: () => desk,
  onChange: (s) => listener(s),
  log: (line) => console.log(line)
})

// evaniPlatform.ts: the library desk that raises the card.
export function setGameDesk(d: GameDesk): void {
  desk = d
}

// evaniDev.ts: the tab hears about every change.
export function onGamePublishChange(fn: (s: DevPublish | undefined) => void): void {
  listener = fn
}

export const gamePublishState = (): DevPublish | undefined => publisher.state()
export const startGamePublish = publisher.start
export const cancelGamePublish = publisher.cancel
export const dismissGamePublish = publisher.dismiss

// The engine's games, for the tab's picker. The root is checked first.
export function gamesOf(root: string | null | undefined, engineGame: string | null | undefined): DevGames {
  const r = checkRoot(root, fsx)
  if (!r.ok) return { games: [], pick: null, error: r.message }
  const got = listGames(r.root, engineGame, fsx)
  return got.games.length ? got : { ...got, error: 'This engine has no games to publish (no apps/<game>/evani.toml).' }
}

// evaniPlatform.ts onPublished: after the owner's Publish click, note the library's version in the
// game project. Undefined when done or not an Evani.Dev game; else the plain line for the owner.
export function recordGamePublished(projectDir: string, folder: string, version: number): Promise<string | undefined> {
  return publisher.record(projectDir, folder, version)
}
