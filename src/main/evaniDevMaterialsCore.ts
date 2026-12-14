// The material library's Electron-free parts (src/main/evaniDevMaterials.ts uses them):
//
//   - serveLibrary: the shared Evani Library (evaniLibraryCore.ts) served from its cache, each path
//     mapped to its checked file through the manifest, plus the viewer's /evani-library.json.
//   - findMaterials: where a developer build is (src/shared/evaniDevMaterials.ts says the order).
//     A built copy is a folder with index.html and the viewer's *_bg.wasm beside it.
//   - serveMaterials: the same server for that one folder.
//   Both are a small static file server inside Evani.App's own process, on 127.0.0.1 and a free
//   port. No child process: nothing can be orphaned, nothing outlives Evani.App, and a worker's
//   session ending can't take it down. stop() closes the port and every open connection at once.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo, Socket } from 'node:net'
import { materialsSubdirs } from '../shared/evaniDevMaterials'
import { LOADING_PATH } from '../shared/loadingScreen'
import type { LibraryLook } from './commonsLoadCore'
import type { EvaniLibrary } from './evaniLibraryCore'

export interface MaterialsFs {
  exists(p: string): boolean
  list(dir: string): string[]
  mtime(p: string): number // ms, 0 when unknown
}

export const realFs: MaterialsFs = {
  exists: (p) => fs.existsSync(p),
  list: (dir) => {
    try {
      return fs.readdirSync(dir)
    } catch {
      return []
    }
  },
  mtime: (p) => {
    try {
      return fs.statSync(p).mtimeMs
    } catch {
      return 0
    }
  }
}

// A built copy: index.html and the viewer's wasm. Returns the wasm's time (0: not a built copy).
export function builtAt(dir: string, f: MaterialsFs): number {
  if (!f.exists(path.join(dir, 'index.html'))) return 0
  const wasm = f.list(dir).find((n) => /_bg\.wasm$/i.test(n))
  return wasm ? f.mtime(path.join(dir, wasm)) || 1 : 0
}

const MAX_SIDE_CHECKOUTS = 400

// roots: the engine folders Evani.App knows, best first (the tab's engine, the default engine folder).
// Side checkouts: the folders next to each root whose name starts with the root's own name and a dash
// (C:\VibeArea\Evani.Dev-shadertrial next to C:\VibeArea\Evani.Dev).
export function findMaterials(roots: readonly string[], f: MaterialsFs = realFs): string | null {
  const seen = new Set<string>()
  const uniq = roots.filter((r) => {
    const k = path.resolve(r).toLowerCase()
    if (!r || seen.has(k)) return false
    seen.add(k)
    return true
  })
  for (const root of uniq)
    for (const sub of materialsSubdirs()) {
      const dir = path.join(root, ...sub)
      if (builtAt(dir, f)) return dir
    }
  let best: { dir: string; at: number } | null = null
  for (const root of uniq) {
    const parent = path.dirname(path.resolve(root))
    const prefix = `${path.basename(path.resolve(root))}-`.toLowerCase()
    const sides = f
      .list(parent)
      .filter((n) => n.toLowerCase().startsWith(prefix))
      .slice(0, MAX_SIDE_CHECKOUTS)
    for (const name of sides)
      for (const sub of materialsSubdirs()) {
        const dir = path.join(parent, name, ...sub)
        const at = builtAt(dir, f)
        if (at && (!best || at > best.at)) best = { dir, at }
      }
  }
  return best?.dir ?? null
}

// ---- The server ----

// The engine's own serve.mjs types (.wasm must be application/wasm), and a few more it may use.
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.wgsl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
}
export const contentType = (file: string): string => TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'

// The file a request asks for, inside root only (null: refused or not a file).
export function fileFor(root: string, url: string, f: Pick<MaterialsFs, 'exists'> & { isFile(p: string): boolean } = { exists: realFs.exists, isFile: (p) => fs.statSync(p).isFile() }): string | null {
  let p: string
  try {
    p = decodeURIComponent(new URL(url, 'http://x').pathname)
  } catch {
    return null
  }
  if (p.includes('\0')) return null
  if (p.endsWith('/')) p += 'index.html'
  const base = path.resolve(root)
  const file = path.resolve(base, `.${p}`)
  if (file !== base && !file.startsWith(base + path.sep)) return null
  try {
    return f.exists(file) && f.isFile(file) ? file : null
  } catch {
    return null
  }
}

export interface MaterialsServer {
  url: string // http://127.0.0.1:<port>/
  port: number
  connections(): number
  stop(): Promise<void>
}

// What one request gets: a file on disk, a small body made here, or nothing (404).
export type Served = { file: string; type: string } | { body: Buffer; type: string } | null

// ---- The shared Evani Library (src/main/evaniLibraryCore.ts, the one copy every project uses) ----

// The part of the library the server reads (tests pass a stand-in).
export type LibraryFiles = Pick<EvaniLibrary, 'view' | 'manifest' | 'fileFor'>

// The viewer's list of the library's assets (Evani.Dev's E2 reads ./evani-library.json at the page root, no query):
// the manifest's format, stage, rev, published_at and assets as they are, plus how fresh the saved copy is.
export const LIBRARY_LIST_PATH = 'evani-library.json'

export function libraryList(lib: LibraryFiles): Record<string, unknown> | null {
  const m = lib.manifest()
  if (!m) return null
  const v = lib.view()
  return {
    format: m.format,
    stage: m.stage,
    rev: m.rev,
    published_at: m.published_at,
    assets: m.assets,
    cache: { state: v.state, saved_at: v.savedAt, checked_at: v.checkedAt !== null ? new Date(v.checkedAt).toISOString() : null }
  }
}

// A request path -> the library's checked file (by hash, through the manifest), the list above, or null. The page's
// root is the manifest's entry; nothing outside the manifest is ever served (fileFor refuses it).
export function libraryRequest(lib: LibraryFiles, url: string): Served {
  let p: string
  try {
    p = decodeURIComponent(new URL(url, 'http://x').pathname)
  } catch {
    return null
  }
  if (p.includes('\0')) return null
  const m = lib.manifest()
  if (!m) return null
  p = p.replace(/^\/+/, '')
  if (p === '' || p.endsWith('/')) p += p === '' ? m.viewer.entry : 'index.html'
  if (p === LIBRARY_LIST_PATH) {
    const list = libraryList(lib)
    return list ? { body: Buffer.from(JSON.stringify(list)), type: 'application/json' } : null
  }
  const f = lib.fileFor(p)
  return f ? { file: f.file, type: TYPES[path.extname(f.path).toLowerCase()] ?? (f.type || 'application/octet-stream') } : null
}

// The library page's start address, as its own build stamped it (Evani.Dev's `library build` writes `start` into
// library-contents.json: { material: "open", asset: "asset" } = the query names ?open=<material id> and ?asset=<asset key>).
// null: no library saved, no list of its contents, or a library built before the start address (the page ignores a query).
export interface LibraryStart {
  material: string | null // the query name for a catalogue material, or null
  asset: string | null // the query name for a library item, or null
}
export function libraryStart(lib: Pick<LibraryFiles, 'manifest' | 'fileFor'>, read: (file: string) => string = (f) => fs.readFileSync(f, 'utf8')): LibraryStart | null {
  const m = lib.manifest()
  if (!m) return null
  const f = lib.fileFor(m.viewer.contents)
  if (!f || f.size > 4 * 1024 * 1024) return null
  try {
    const stamp = JSON.parse(read(f.file)) as { start?: unknown }
    const s = stamp.start
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null
    // Exactly the names the contract fixes (a stamp naming others is not one this app knows how to use).
    const o = s as Record<string, unknown>
    const out: LibraryStart = { material: o.material === 'open' ? 'open' : null, asset: o.asset === 'asset' ? 'asset' : null }
    return out.material || out.asset ? out : null
  } catch {
    return null
  }
}

// What a Load in Evani.dev needs to know of the shared library (commonsLoadCore.ts LibraryLook).
export function libraryLook(lib: Pick<EvaniLibrary, 'view' | 'manifest' | 'fileFor'>): LibraryLook {
  const v = lib.view()
  const start = libraryStart(lib)
  return {
    ready: v.ready,
    downloading: v.state === 'preparing' || v.state === 'updating',
    start: { material: !!start?.material, asset: !!start?.asset },
    has: (item, style) => !!lib.manifest()?.assets.some((a) => a.asset === item && a.style === style && a.state === 'in-library')
  }
}

// A developer build's folder.
export const serveMaterials = (root: string): Promise<MaterialsServer> =>
  serveFiles((url) => {
    const file = fileFor(root, url)
    return file ? { file, type: contentType(file) } : null
  })

// The shared library, straight from its cache (nothing is copied).
export const serveLibrary = (lib: LibraryFiles): Promise<MaterialsServer> => serveFiles((url) => libraryRequest(lib, url))

// Load in Evani.dev (commonsLoadCore.ts): the Evani loading screen at LOADING_PATH is answered first, from this process alone
// (no library, no file, no network), then the same server serves the shared library (when there is one saved; else only the
// loading screen, and the item's own page is served by a later open). So the loading screen is on screen within milliseconds of
// the click, and the library page replaces it on the same address (loadURL of "/?open=<id>").
export const serveLoading = (lib: LibraryFiles | null, page: () => string): Promise<MaterialsServer> =>
  serveFiles((url) => {
    let p = ''
    try {
      p = new URL(url, 'http://x').pathname
    } catch {
      return null
    }
    if (p === LOADING_PATH) return { body: Buffer.from(page()), type: 'text/html; charset=utf-8' }
    return lib ? libraryRequest(lib, url) : null
  })

async function serveFiles(resolve: (url: string) => Served): Promise<MaterialsServer> {
  const sockets = new Set<Socket>()
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      return res.end()
    }
    let got: Served = null
    try {
      got = resolve(req.url ?? '/')
    } catch {
      got = null
    }
    if (!got) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('Not found')
    }
    const head = { 'content-type': got.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }
    if ('body' in got) {
      res.writeHead(200, { ...head, 'content-length': got.body.length })
      return res.end(req.method === 'HEAD' ? undefined : got.body)
    }
    const file = got.file
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { ...head, 'content-length': size })
    if (req.method === 'HEAD') return res.end()
    const stream = fs.createReadStream(file)
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1' }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  let stopping: Promise<void> | null = null
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    connections: () => sockets.size,
    stop: () =>
      (stopping ??= new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const s of sockets) s.destroy()
        sockets.clear()
      }))
  }
}
