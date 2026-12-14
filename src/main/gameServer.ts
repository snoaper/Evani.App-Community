// The shared Evani.dev game server inside Evani.App (gameServerCore.ts does the work; docs/shared-game-server.md).
// One instance for the whole app, on 127.0.0.1:GAME_SERVER_PORT only. The Evani.dev tab (evaniDev.ts) hands it
// its live engine sessions and shows its game through it; finished games come from every engine folder Evani.App
// knows (a project's publish/<game>, the engine pack Evani.App ships: engine/publish/<game> and games/<game>),
// so it works from any project on any PC, with no cargo and no Evani.Dev checkout.
// The panel (GameServerPanel.tsx) reads it through gameServer:view and changes it through Stop / Stop all / Open.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { killTree } from './killTree'
import { coiFlag, createGameServer, loaderChoice, type Backend, type LoaderChoice, type StartLive } from './gameServerCore'
import { GAME_BACKEND_PORTS, GAME_SERVER_PORT, GAME_SERVER_UPDATE, gameHostName, type GameServerView } from '../shared/gameServer'

let sink: ((view: GameServerView) => void) | null = null
let liveStarter: StartLive | null = null
let changeTimer: NodeJS.Timeout | null = null

export const gameServer = createGameServer({
  port: GAME_SERVER_PORT,
  host: '127.0.0.1',
  now: Date.now,
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clearTimer: (t) => clearTimeout(t as NodeJS.Timeout),
  startLive: (name) => (liveStarter ? liveStarter(name) : Promise.resolve({ ok: false as const, error: 'open it from the Evani.dev tab first' })),
  onChange: () => {
    if (changeTimer) return
    changeTimer = setTimeout(() => {
      changeTimer = null
      sink?.(gameServer.view())
    }, 50)
  },
  log: (line) => console.log(line)
})

export function setGameServerSink(fn: ((view: GameServerView) => void) | null): void {
  sink = fn
}
export function setLiveStarter(fn: StartLive | null): void {
  liveStarter = fn
}
export { GAME_SERVER_UPDATE }

// A live engine Evani.App started (its child process): stopped only by its own PID, with its tree.
export interface OwnBackend extends Backend {
  child: ChildProcess
}
export function ownBackend(child: ChildProcess, port: number, stop?: () => Promise<void>): OwnBackend {
  return {
    child,
    port,
    pid: child.pid ?? null,
    ours: true,
    alive: () => child.exitCode === null && child.signalCode === null,
    stop: stop ?? (async () => {
      if (child.exitCode === null && child.pid) await killTree(child.pid)
    })
  }
}
// One someone else started (a script's, a helper's): used, never stopped.
export function foreignBackend(port: number, alive: () => boolean = () => true): Backend {
  return { port, pid: null, ours: false, alive, stop: async () => {} }
}

// Is anything listening on 127.0.0.1:<port>?
export function portAnswers(port: number, ms = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    const done = (v: boolean) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(ms, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

// A port for another live engine: the first one in Evani.App's own range that nothing holds (never 8096's
// neighbours that agents and reviews use). Null when all are taken.
export async function freeBackendPort(taken: (port: number) => boolean = () => false): Promise<number | null> {
  for (let p = GAME_BACKEND_PORTS[0]; p <= GAME_BACKEND_PORTS[1]; p++) {
    if (taken(p)) continue
    if (!(await portAnswers(p, 300))) return p
  }
  return null
}

function readSmall(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').slice(0, 64_000)
  } catch {
    return null
  }
}
export const loaderOf = (dir: string): LoaderChoice => loaderChoice(readSmall(path.join(dir, 'evani.toml')))
export const coiOf = (dir: string): boolean => ['evani-serve.json', 'evani.json', 'evani.toml'].some((f) => coiFlag(readSmall(path.join(dir, f))))

// The finished games in these folders: each <folder>/<game>/index.html. Limited (200 folders each).
function finishedIn(folder: string): { name: string; dir: string }[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(folder).slice(0, 200)
  } catch {
    return []
  }
  return names
    .map((n) => ({ name: gameHostName(n), dir: path.join(folder, n) }))
    .filter((g) => g.name && fs.existsSync(path.join(g.dir, 'index.html')))
}

// Every finished game Evani.App can serve now: from engine folders (projects, the owner's checkout) first,
// then the shipped engine packs. One entry per name (the first found wins; a live game is never replaced).
export function refreshFinishedGames(o: { roots: string[]; packs: string[] }): void {
  const seen = new Set<string>()
  const add = (folder: string, source: 'project' | 'pack', prefix = '') => {
    for (const found of finishedIn(folder)) {
      const g = prefix ? { ...found, name: gameHostName(prefix + found.name) } : found
      if (seen.has(g.name)) continue
      seen.add(g.name)
      gameServer.add({ name: g.name, label: path.basename(g.dir), kind: 'static', source, dir: g.dir, coi: coiOf(g.dir) })
    }
  }
  for (const root of new Set(o.roots.filter(Boolean).map((r) => path.resolve(r)))) add(path.join(root, 'publish'), 'project')
  for (const pack of new Set(o.packs.filter(Boolean).map((r) => path.resolve(r)))) {
    add(path.join(pack, 'engine', 'publish'), 'pack')
    add(path.join(pack, 'games'), 'pack')
    add(path.join(pack, 'starters'), 'pack', 'starter-')
  }
}

export function gameServerView(): GameServerView {
  return gameServer.view()
}
