// The shared Evani.dev game server (src/main/gameServerCore.ts): what the window sees, its channels and its
// words. One server run by Evani.App itself, for every project, on every PC, needing no cargo and no
// Evani.Dev checkout: games from a project folder, from the engine pack Evani.App ships, or a live
// engine session it proxies. Each game has its own address, http://<game>.localhost:<port>/.
// Owner's decisions (research card, 2026-11-17; "start it", 2026-11-18): approaches 1-4 of
// .vibedeck/research/2026-11-17-one-shared-evani-dev-game-server.md:
//   1. start on demand, stop when idle, a status per game: the approach of puma-dev (BSD-3-Clause),
//      ideas only, no code copied;
//   2. a <game>.localhost address per game with host checks: the rule Vite documents (MIT, docs only,
//      no code copied; credit in docs/shared-game-server.md);
//   3. COOP/COEP per game by a flag (web.dev's COOP/COEP guide, CC-BY-4.0, credited there too);
//   4. a Loaded / Running panel, worded after Ollama's `ollama ps` (docs only).
// No Electron, no Node: the window imports it.

export const GAME_SERVER_UPDATE = 'gameServer:update'
export const GAME_SERVER_PORT = 8094 // the one front address (8095: the old tab default, 8096: the tab's live bridge)
// Live bridges it starts (8098-8139: agents', 8180+: review). Never 8140: people run their own game
// there by hand (`cargo xtask live --port 8140`), so the tab never takes it, even while it is free.
export const GAME_BACKEND_PORTS: readonly [number, number] = [8141, 8179]
export const GAME_IDLE_MS = 10 * 60_000 // a game unused this long stops (only what Evani.App started)
export const SERVER_IDLE_MS = 15 * 60_000 // nothing running and nothing asked this long: the server itself stops

export type GameKind = 'static' | 'live'
export type GameSource = 'project' | 'pack' | 'live'
export type GameState = 'loaded' | 'starting' | 'running' | 'error'

export interface GameRow {
  name: string // its address name (<name>.localhost)
  label: string // what the panel calls it
  kind: GameKind
  source: GameSource
  state: GameState
  url: string
  coi: boolean // sent with COOP/COEP (cross-origin isolated)
  ours: boolean | null // its live process: started by Evani.App (true), someone else's (false), none (null)
  pid: number | null
  port: number | null // a live game's own engine port
  lastUsed: number | null
  error?: string
}

export interface GameServerView {
  up: boolean
  port: number
  games: GameRow[]
  note?: string // a plain line (why it is stopped, or couldn't start)
}

export const EMPTY_GAME_SERVER: GameServerView = { up: false, port: GAME_SERVER_PORT, games: [] }

// A game's address name: lower case letters, digits and dashes, at most 63, from its folder or game name
// ("apps/Kart_Racer" -> "kart-racer"). Empty when nothing usable is left.
export function gameHostName(raw: string): string {
  const base = String(raw ?? '').replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? ''
  return base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 63)
    .replace(/-$/, '')
}

export const validGameHost = (name: string): boolean => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) && name !== 'localhost'

export const gameUrl = (name: string, port: number, pathAndQuery = '/'): string => `http://${name}.localhost:${port}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`

// ---- The panel's words (Loaded / Running, after `ollama ps`) ----

export function stateLabel(r: Pick<GameRow, 'state' | 'kind' | 'ours'>): string {
  if (r.state === 'error') return 'Didn’t start'
  if (r.state === 'starting') return 'Starting…'
  if (r.state === 'running') return r.ours === false ? 'Running (not started by Evani.App)' : 'Running'
  return 'Loaded'
}

export function sourceLabel(r: Pick<GameRow, 'source' | 'kind'>): string {
  if (r.source === 'live') return 'Live engine'
  if (r.source === 'pack') return 'From Evani.App’s engine'
  return 'Finished build'
}

// Stop is offered only for what runs and what Evani.App started (it never stops anyone else's process).
export const canStop = (r: Pick<GameRow, 'state' | 'ours' | 'kind'>): boolean => (r.state === 'running' || r.state === 'starting') && r.ours !== false

export function serverLine(v: GameServerView): string {
  const running = v.games.filter((g) => g.state === 'running' || g.state === 'starting').length
  if (!v.up) return v.note ?? 'Stopped. It starts by itself when a game opens.'
  return `Running on this computer only · ${v.games.length} loaded · ${running} running`
}
