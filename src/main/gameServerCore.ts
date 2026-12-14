// The shared Evani.dev game server (docs/shared-game-server.md; words and types: src/shared/gameServer.ts).
// One HTTP server that Evani.App itself runs, for every project and every user, with no cargo and no
// Evani.Dev checkout needed. Node built-ins only, no Electron (tests/gameServer.test.mjs runs it for real
// on throwaway ports with fake engines).
//
//   - Where: 127.0.0.1 only (never 0.0.0.0, no outside-facing listener). Each game has its own address,
//     http://<game>.localhost:<port>/; browsers send every *.localhost name to this computer and keep
//     cookies and storage apart per name. Host checks (the DNS-rebinding rule Vite documents): a request
//     is answered only for a registered <game>.localhost:<port>, or 127.0.0.1/localhost:<port> for the
//     status call; any other Host gets 421. Evani.App's own probes use 127.0.0.1 with a Host header.
//   - What: a finished game (a static folder: a project's publish/<game>, or a game in the engine pack
//     Evani.App ships) is served as plain files; a live game is proxied to its engine session (the live
//     bridge on its own 127.0.0.1 port), HTTP and WebSocket, with Host and Origin rewritten to what the
//     bridge accepts. A request from another origin (another game's page) is refused (403).
//   - When (the approach of puma-dev, ideas only): the server starts when something asks for a game
//     (ensure); a live game's engine starts on the first request for its address (startLive) when
//     Evani.App can start it. A game unused for gameIdleMs drops back to Loaded, and its engine stops if
//     Evani.App started it; nothing running and nothing asked for idleMs: the server itself closes.
//   - Never anyone else's process: an engine Evani.App didn't start (ours: false) is used but never
//     stopped; Stop on it only says so.
//   - COOP/COEP (web.dev's guide): per game, only when its flag asks (coi), on every response of that
//     game, with Cross-Origin-Resource-Policy same-origin, so it can be cross-origin isolated.
//   - Caching: pages and manifests no-cache with an ETag (a changed game is never shown stale); file
//     names with a content hash in them are immutable.

import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gameLoaderHtml } from '../shared/loadingScreen'
import { GAME_IDLE_MS, SERVER_IDLE_MS, gameUrl, validGameHost, type GameKind, type GameRow, type GameServerView, type GameSource, type GameState } from '../shared/gameServer'

export interface Backend {
  port: number
  pid: number | null
  ours: boolean // Evani.App started it: only then may it be stopped
  stop(): Promise<void>
  alive(): boolean
}

export interface GameEntry {
  name: string
  label?: string
  kind: GameKind
  source: GameSource
  dir?: string // static: the folder served
  coi?: boolean
  loader?: LoaderChoice // a live game’s evani.toml [loader] use (evani when not given): none or own means no loader of ours on its holding page
  keep?: boolean // a live game the Evani.dev tab shows now: never idle-stopped here (the tab's own idle does it)
}

export type StartLive = (name: string) => Promise<{ ok: true; backend: Backend } | { ok: false; error: string }>

export interface GameServerDeps {
  port: number
  host?: string // always 127.0.0.1 unless a test says otherwise; never 0.0.0.0
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  startLive?: StartLive
  idleMs?: number
  gameIdleMs?: number
  tickMs?: number
  startWaitMs?: number
  onChange?: () => void
  log?: (line: string) => void
}

interface Game extends GameEntry {
  backend: Backend | null
  starting: Promise<Backend | null> | null
  lastUsed: number | null
  open: number // WebSocket connections now
  error?: string
}

// ---- Pure helpers (tested on their own) ----

export type Route = { kind: 'game'; name: string } | { kind: 'self' } | { kind: 'refuse' }

// Which game a Host header names: <game>.localhost:<port> for a registered game, 127.0.0.1 or
// localhost:<port> for the server itself, anything else refused (wrong port, unknown name, a public name).
export function routeHost(host: string | undefined, port: number, has: (name: string) => boolean): Route {
  const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(String(host ?? '').trim())
  if (!m || Number(m[2]) !== port) return { kind: 'refuse' }
  const name = m[1].toLowerCase()
  if (name === 'localhost' || name === '127.0.0.1') return { kind: 'self' }
  if (!name.endsWith('.localhost')) return { kind: 'refuse' }
  const sub = name.slice(0, -'.localhost'.length)
  return validGameHost(sub) && has(sub) ? { kind: 'game', name: sub } : { kind: 'refuse' }
}

// A request from a page: its Origin must be the game's own address (or absent: a local program, not a page).
export function originOk(origin: string | undefined, name: string, port: number): boolean {
  if (origin === undefined) return true
  return origin.toLowerCase() === `http://${name}.localhost:${port}`
}

export const COI_HEADERS: Readonly<Record<string, string>> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin'
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ktx2': 'image/ktx2',
  '.bin': 'application/octet-stream',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
}
export const contentType = (file: string): string => TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'

// A file name with a content hash in it (game-3f9a1c2b.wasm, index.4e5d6f7a8b.js): it never changes.
export const hashedName = (file: string): boolean => /[.-][0-9a-f]{8,}\.[a-z0-9]+$/i.test(path.basename(file))

// The file a URL path names inside the folder, or null (outside it, a bad path, a hidden name).
export function fileFor(dir: string, urlPath: string): string | null {
  let p: string
  try {
    p = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    return null
  }
  if (p.includes('\0') || p.includes('\\')) return null
  const parts = p.split('/').filter(Boolean)
  if (parts.some((s) => s === '..' || s === '.' || s.startsWith('.'))) return null
  const base = path.resolve(dir)
  const file = path.resolve(base, ...parts)
  if (file !== base && !file.startsWith(base + path.sep)) return null
  return file
}

// The COOP/COEP flag in a game's manifest: evani.toml `cross_origin_isolated = true` (under [web]) or
// evani.json / evani-serve.json `"crossOriginIsolated": true`. Off unless it says so.
export function coiFlag(text: string | null | undefined): boolean {
  if (!text) return false
  if (/^\s*cross_origin_isolated\s*=\s*true\s*$/m.test(text)) return true
  return /"crossOriginIsolated"\s*:\s*true/.test(text)
}

// The Evani loading screen a live game’s address answers at once (owner, 2026-11-18, TOOL-35: the loader within 1 second)
// while its engine starts: Evani.Dev’s standard loader (src/shared/loadingScreen.ts gameLoaderHtml), self-contained (no outside
// files, so it also works under COOP/COEP). It asks /__evani/ready on its own address every half second, reports its stages through
// the loader’s stage call and loads the game as soon as the engine answers. A game whose evani.toml says [loader] use = "none"
// or "own" gets a plain holding page with no loader of ours (the game’s opt-out, Evani.Dev’s README "Loading screen").
export const READY_PATH = '/__evani/ready'
export type LoaderChoice = 'evani' | 'none' | 'own'
// The [loader] table’s "use" in an evani.toml: evani (the default: no table, no key, or a value it doesn’t know), none or own.
export function loaderChoice(text: string | null | undefined): LoaderChoice {
  if (!text) return 'evani'
  let inLoader = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const table = /^\[\s*([A-Za-z0-9_.-]+)\s*\]$/.exec(line)
    if (table) {
      inLoader = table[1] === 'loader'
      continue
    }
    const m = inLoader ? /^use\s*=\s*["']([A-Za-z]+)["']$/.exec(line) : null
    if (m) return m[1] === 'none' ? 'none' : m[1] === 'own' ? 'own' : 'evani'
  }
  return 'evani'
}
export function loaderPage(label: string, choice: LoaderChoice = 'evani'): string {
  const name = label.replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 80) || 'your game'
  if (choice !== 'evani') return plainHoldingPage(name)
  return gameLoaderHtml(name, READY_PATH)
}
// No loader of ours: a blank page with one plain line that reloads once the engine answers.
function plainHoldingPage(name: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title>
<style>html,body{margin:0;height:100%;background:#000;color:#bbb;font:15px system-ui,sans-serif}main{height:100%;display:flex;align-items:center;justify-content:center;text-align:center;padding:0 8vw}</style></head>
<body><main><div id="line" role="status">Starting ${name}…</div></main>
<script>(function(){var line=document.getElementById('line');function look(){fetch('${READY_PATH}',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
if(j.state==='running'){location.reload();return}if(j.state==='error'){line.textContent='It didn’t start: '+(j.error||'unknown')+'. Reload to try again.';return}setTimeout(look,500)}).catch(function(){setTimeout(look,1000)})}look()})()</script></body></html>`
}

const wantsPage = (req: http.IncomingMessage): boolean => req.method === 'GET' && (req.headers['sec-fetch-dest'] === 'document' || /text\/html/.test(String(req.headers.accept ?? '')))

// ---- The server ----

export interface GameServer {
  add(entry: GameEntry): void
  remove(name: string): void
  has(name: string): boolean
  attach(name: string, backend: Backend): void // a live engine already running for this game (the tab's, or one found)
  detach(name: string): Backend | null // the tab takes its engine back
  backendOf(name: string): Backend | null
  setKeep(name: string, keep: boolean): void
  ensure(): Promise<{ ok: true; port: number } | { ok: false; error: string }>
  urlOf(name: string, pathAndQuery?: string): string
  stop(name: string): Promise<{ ok: true } | { ok: false; error: string }>
  stopAll(): Promise<{ stopped: string[]; left: string[] }>
  view(): GameServerView
  readonly up: boolean
  close(): Promise<void>
}

export function createGameServer(d: GameServerDeps): GameServer {
  const host = d.host ?? '127.0.0.1'
  const idleMs = d.idleMs ?? SERVER_IDLE_MS
  const gameIdleMs = d.gameIdleMs ?? GAME_IDLE_MS
  const tickMs = d.tickMs ?? 30_000
  const startWaitMs = d.startWaitMs ?? 90_000
  const games = new Map<string, Game>()
  const sockets = new Set<net.Socket>()
  let server: http.Server | null = null
  let opening: Promise<{ ok: true; port: number } | { ok: false; error: string }> | null = null
  let lastAsked = d.now()
  let timer: unknown = null
  let note: string | undefined
  const changed = () => d.onChange?.()
  const log = (s: string) => d.log?.(`[game-server] ${s}`)

  const stateOf = (g: Game): GameState => {
    if (g.error && !g.backend) return 'error'
    if (g.starting) return 'starting'
    if (g.kind === 'live') return g.backend?.alive() ? 'running' : 'loaded'
    return g.open > 0 || (g.lastUsed !== null && d.now() - g.lastUsed < gameIdleMs) ? 'running' : 'loaded'
  }

  function used(g: Game): void {
    g.lastUsed = d.now()
    lastAsked = g.lastUsed
  }

  function schedule(): void {
    if (timer !== null || !server) return
    timer = d.setTimer(() => {
      timer = null
      void tick()
    }, tickMs)
  }

  // The idle look (every tickMs while the server is up).
  async function tick(): Promise<void> {
    const now = d.now()
    let any = false
    for (const g of games.values()) {
      if (g.backend && !g.backend.alive()) {
        g.backend = null
        any = true
      }
      const idle = g.open === 0 && !g.starting && (g.lastUsed === null || now - g.lastUsed >= gameIdleMs)
      if (g.kind === 'live' && g.backend && !g.keep && idle) {
        const b = g.backend
        g.backend = null
        any = true
        if (b.ours) {
          log(`${g.name}: unused for a while, its engine stops (pid ${b.pid ?? '?'})`)
          await b.stop().catch(() => {})
        } else log(`${g.name}: unused for a while; its engine wasn’t started by Evani.App, so it is left running`)
      }
    }
    const busy = [...games.values()].some((g) => g.open > 0 || g.starting || (g.kind === 'live' && g.backend) || stateOf(g) === 'running')
    if (!busy && now - lastAsked >= idleMs) {
      log('nothing used for a while: the server stops (it starts again when a game opens)')
      await closeServer()
      note = 'Stopped after a while unused. It starts by itself when a game opens.'
      changed()
      return
    }
    if (any) changed()
    schedule()
  }

  function refuse(res: http.ServerResponse, code: number, text: string): void {
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(text)
  }

  function serveStatic(g: Game, req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res, 405, 'Only GET and HEAD.')
    const dir = g.dir ?? ''
    let file = fileFor(dir, req.url ?? '/')
    if (!file) return refuse(res, 404, 'Not found.')
    try {
      let st = fs.statSync(file)
      if (st.isDirectory()) {
        file = path.join(file, 'index.html')
        st = fs.statSync(file)
      }
      // A link out of the folder (a junction or symlink) is refused.
      const real = fs.realpathSync(file)
      const realDir = fs.realpathSync(dir)
      if (real !== realDir && !real.startsWith(realDir + path.sep)) return refuse(res, 404, 'Not found.')
      const page = /\.(html?|json|webmanifest|toml)$/i.test(file)
      const body = page ? fs.readFileSync(real) : null
      const etag = body ? `"${createHash('sha1').update(body).digest('hex').slice(0, 20)}"` : `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`
      const headers: Record<string, string> = {
        'Content-Type': contentType(file),
        'Cache-Control': !page && hashedName(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
        ...(g.coi ? COI_HEADERS : {})
      }
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers)
        return void res.end()
      }
      headers['Content-Length'] = String(body ? body.length : st.size)
      res.writeHead(200, headers)
      if (req.method === 'HEAD') return void res.end()
      if (body) return void res.end(body)
      fs.createReadStream(real).on('error', () => res.destroy()).pipe(res)
    } catch {
      refuse(res, 404, 'Not found.')
    }
  }

  // A live game's engine: the one running, else started now (the first request for its address).
  async function engineFor(g: Game): Promise<Backend | null> {
    if (g.backend?.alive()) return g.backend
    g.backend = null
    if (!d.startLive) return null
    if (!g.starting) {
      g.error = undefined
      const name = g.name
      g.starting = d
        .startLive(name)
        .then((r) => {
          if (!r.ok) {
            g.error = r.error
            log(`${name}: its engine didn’t start: ${r.error}`)
            return null
          }
          g.backend = r.backend
          log(`${name}: engine started on port ${r.backend.port}${r.backend.ours ? '' : ' (not by Evani.App)'}`)
          return r.backend
        })
        .catch((e) => {
          g.error = e instanceof Error ? e.message : 'it didn’t start'
          return null
        })
        .finally(() => {
          g.starting = null
          changed()
        })
      changed()
    }
    let t: unknown = null
    const waited = await Promise.race([g.starting, new Promise<null>((r) => (t = d.setTimer(() => r(null), startWaitMs)))])
    d.clearTimer(t)
    return waited
  }

  const ownOrigin = (g: Game) => `http://${g.name}.localhost:${d.port}`
  function forwardHeaders(g: Game, b: Backend, h: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
    const out: http.OutgoingHttpHeaders = { ...h, host: `127.0.0.1:${b.port}` }
    const own = ownOrigin(g)
    if (typeof h.origin === 'string') out.origin = `http://127.0.0.1:${b.port}`
    if (typeof h.referer === 'string' && h.referer.toLowerCase().startsWith(own)) out.referer = `http://127.0.0.1:${b.port}${h.referer.slice(own.length)}`
    return out
  }

  async function serveLive(g: Game, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path0 = (req.url ?? '/').split('?')[0]
    if (path0 === READY_PATH) {
      if (!g.backend?.alive() && !g.starting && !g.error && d.startLive) void engineFor(g)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(g.coi ? COI_HEADERS : {}) })
      return void res.end(JSON.stringify({ state: stateOf(g), ...(g.error ? { error: g.error } : {}) }))
    }
    // A page while the engine isn't up yet: the Evani loading screen at once, never a wait on a blank window.
    if (!g.backend?.alive() && wantsPage(req) && (d.startLive || g.starting)) {
      if (!g.starting) {
        g.error = undefined
        void engineFor(g)
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(g.coi ? COI_HEADERS : {}) })
      return void res.end(loaderPage(g.label ?? g.name, g.loader ?? 'evani'))
    }
    const b = await engineFor(g)
    if (!b) return refuse(res, 503, g.error ? `This game’s engine didn’t start: ${g.error}` : 'This game’s engine isn’t running. Open it from Evani.App’s Evani.dev tab.')
    g.open++
    const up = http.request({ host: '127.0.0.1', port: b.port, method: req.method, path: req.url, headers: forwardHeaders(g, b, req.headers) }, (r) => {
      const headers = { ...r.headers, ...(g.coi ? COI_HEADERS : {}) }
      res.writeHead(r.statusCode ?? 502, headers)
      r.pipe(res)
    })
    const done = () => {
      g.open = Math.max(0, g.open - 1)
      used(g)
    }
    res.on('close', done)
    up.on('error', () => {
      if (!res.headersSent) refuse(res, 502, 'This game’s engine stopped answering.')
      else res.destroy()
    })
    req.pipe(up)
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const route = routeHost(req.headers.host, d.port, (n) => games.has(n))
    if (route.kind === 'refuse') return refuse(res, 421, 'This address isn’t one of Evani.App’s games.')
    lastAsked = d.now()
    if (route.kind === 'self') {
      // The status call only, for a program on this computer (never for a page: a page sends Origin).
      if (req.headers.origin !== undefined) return refuse(res, 403, 'Not for web pages.')
      if (req.url?.split('?')[0] !== '/__evani/status') return refuse(res, 404, 'Not found.')
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      return void res.end(JSON.stringify(view()))
    }
    const g = games.get(route.name)!
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    if (!originOk(origin, g.name, d.port)) return refuse(res, 403, 'Another page can’t use this game.')
    used(g)
    if (g.kind === 'static') return serveStatic(g, req, res)
    await serveLive(g, req, res)
  }

  async function onUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
    const deny = (code: number, text: string) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    socket.on('error', () => socket.destroy())
    const route = routeHost(req.headers.host, d.port, (n) => games.has(n))
    if (route.kind !== 'game') return deny(421, 'Misdirected Request')
    const g = games.get(route.name)!
    if (g.kind !== 'live') return deny(404, 'Not Found')
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    if (!originOk(origin, g.name, d.port)) return deny(403, 'Forbidden')
    used(g)
    const b = await engineFor(g)
    if (!b) return deny(503, 'Service Unavailable')
    const up = net.connect(b.port, '127.0.0.1')
    g.open++
    let closed = false
    const end = () => {
      if (closed) return
      closed = true
      g.open = Math.max(0, g.open - 1)
      used(g)
      up.destroy()
      socket.destroy()
      changed()
    }
    // Either side ending ends both (the server's sockets are half-open by default: 'end' alone must close).
    up.on('error', end)
    up.on('end', end)
    up.on('close', end)
    socket.on('end', end)
    socket.on('close', end)
    up.on('connect', () => {
      const h = forwardHeaders(g, b, req.headers)
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [k, v] of Object.entries(h)) {
        if (v === undefined) continue
        for (const one of Array.isArray(v) ? v : [String(v)]) lines.push(`${k}: ${one}`)
      }
      up.write(lines.join('\r\n') + '\r\n\r\n')
      if (head.length) up.write(head)
      up.pipe(socket)
      socket.pipe(up)
      changed()
    })
  }

  function ensure(): Promise<{ ok: true; port: number } | { ok: false; error: string }> {
    lastAsked = d.now()
    if (server) return Promise.resolve({ ok: true, port: d.port })
    if (opening) return opening
    opening = new Promise<{ ok: true; port: number } | { ok: false; error: string }>((resolve) => {
      const s = http.createServer((req, res) => {
        void onRequest(req, res).catch(() => {
          if (!res.headersSent) refuse(res, 500, 'Something went wrong.')
          else res.destroy()
        })
      })
      s.on('upgrade', (req, socket, head) => void onUpgrade(req, socket as net.Socket, head).catch(() => (socket as net.Socket).destroy()))
      s.on('connection', (c) => {
        sockets.add(c)
        c.on('close', () => sockets.delete(c))
      })
      s.once('error', (e: NodeJS.ErrnoException) => {
        note = e.code === 'EADDRINUSE' ? `Port ${d.port} is taken by another program, so the game server didn’t start.` : `The game server didn’t start: ${e.message}`
        resolve({ ok: false, error: note })
      })
      s.listen(d.port, host, () => {
        server = s
        note = undefined
        log(`serving on http://${host}:${d.port} (games at <game>.localhost:${d.port})`)
        schedule()
        resolve({ ok: true, port: d.port })
      })
    }).finally(() => {
      opening = null
      changed()
    })
    return opening
  }

  async function closeServer(): Promise<void> {
    if (timer !== null) d.clearTimer(timer)
    timer = null
    const s = server
    server = null
    if (!s) return
    for (const c of sockets) c.destroy()
    sockets.clear()
    await new Promise<void>((r) => s.close(() => r()))
  }

  function view(): GameServerView {
    const rows: GameRow[] = [...games.values()].map((g) => ({
      name: g.name,
      label: g.label ?? g.name,
      kind: g.kind,
      source: g.source,
      state: stateOf(g),
      url: gameUrl(g.name, d.port),
      coi: !!g.coi,
      ours: g.backend ? g.backend.ours : null,
      pid: g.backend?.pid ?? null,
      port: g.backend?.port ?? null,
      lastUsed: g.lastUsed,
      ...(g.error ? { error: g.error } : {})
    }))
    rows.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.name.localeCompare(b.name))
    return { up: !!server, port: d.port, games: rows, ...(note ? { note } : {}) }
  }

  return {
    add(entry) {
      if (!validGameHost(entry.name)) return
      const old = games.get(entry.name)
      // One entry per name: a live engine replaces a finished build of the same game, never the other way.
      if (old && old.kind === 'live' && entry.kind === 'static') return
      if (old && old.kind === entry.kind && old.dir === entry.dir && !!old.coi === !!entry.coi && old.label === entry.label && old.source === entry.source) return
      games.set(entry.name, { ...entry, backend: old?.backend ?? null, starting: old?.starting ?? null, lastUsed: old?.lastUsed ?? null, open: old?.open ?? 0, ...(old?.keep !== undefined && entry.keep === undefined ? { keep: old.keep } : {}) })
      changed()
    },
    remove(name) {
      const g = games.get(name)
      if (!g) return
      games.delete(name)
      if (g.backend?.ours && !g.keep) void g.backend.stop().catch(() => {})
      changed()
    },
    has: (name) => games.has(name),
    attach(name, backend) {
      const g = games.get(name)
      if (!g || g.kind !== 'live') return
      g.backend = backend
      g.error = undefined
      used(g)
      changed()
    },
    detach(name) {
      const g = games.get(name)
      if (!g || !g.backend) return null
      const b = g.backend
      g.backend = null
      changed()
      return b
    },
    backendOf: (name) => {
      const b = games.get(name)?.backend ?? null
      return b && b.alive() ? b : null
    },
    setKeep(name, keep) {
      const g = games.get(name)
      if (g) g.keep = keep
      if (g && !keep) used(g) // the idle time counts from when the tab let go of it
    },
    ensure,
    urlOf: (name, pathAndQuery = '/') => gameUrl(name, d.port, pathAndQuery),
    async stop(name) {
      const g = games.get(name)
      if (!g) return { ok: false, error: 'That game isn’t loaded.' }
      if (g.kind === 'static') {
        g.lastUsed = null
        changed()
        return { ok: true }
      }
      const b = g.backend
      if (!b) return { ok: false, error: 'It isn’t running.' }
      if (!b.ours) return { ok: false, error: 'Evani.App didn’t start this game’s engine, so it leaves it running. Stop it where it was started.' }
      g.backend = null
      await b.stop().catch(() => {})
      g.lastUsed = null
      changed()
      return { ok: true }
    },
    async stopAll() {
      const stopped: string[] = []
      const left: string[] = []
      for (const g of games.values()) {
        if (g.kind === 'static') {
          if (stateOf(g) === 'running') stopped.push(g.name)
          g.lastUsed = null
          continue
        }
        if (!g.backend) continue
        if (!g.backend.ours) {
          left.push(g.name)
          continue
        }
        const b = g.backend
        g.backend = null
        await b.stop().catch(() => {})
        stopped.push(g.name)
      }
      await closeServer()
      note = 'Stopped. It starts by itself when a game opens.'
      changed()
      return { stopped, left }
    },
    view,
    get up() {
      return !!server
    },
    async close() {
      await closeServer()
      changed()
    }
  }
}
