// "Open" on a web page file (.html / .htm): it is served over a small local web server and
// shown in the project's Browser tab, never opened as file:// in the system browser. Over
// file:// ES modules, fetch and /absolute paths fail, so the page came up blank.
//
//   - One server per root folder, reused for repeat opens. It listens on 127.0.0.1 only,
//     on a free port, and answers GET and HEAD only.
//   - The root is the project folder when the file is inside it (so /style.css-style
//     paths work), otherwise the file's own folder (never a drive root).
//   - Every request path is decoded, checked segment by segment (no "..", no hidden
//     names, no device names or streams), joined to the root, then resolved with links
//     followed: a symlink or junction that leads out of the root is refused.
//   - Cache-Control: no-store, so an edit shows on reload.
//   - A folder shows its index.html, else a minimal list of its names.
//   - A server with no requests for IDLE_MS (30 minutes) stops itself; it also stops when
//     its project is removed and when Evani.App quits (stopRoot / stopAll).
//
// No Electron here, so tests/htmlServe.test.mjs runs it for real.

import fs from 'node:fs'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GuardError, checkPlainRel } from './assetGuard'
import { fromGitBash } from './projectFilesCore'

export const IDLE_MS = 30 * 60 * 1000

export const PAGE_EXTS = new Set(['html', 'htm'])
export const isPageFile = (file: string): boolean => PAGE_EXTS.has(path.extname(String(file ?? '')).slice(1).toLowerCase())

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json; charset=utf-8',
  bin: 'application/octet-stream',
  hdr: 'application/octet-stream',
  ktx2: 'image/ktx2',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  obj: 'text/plain; charset=utf-8',
  mtl: 'text/plain; charset=utf-8'
}

export const mimeOf = (file: string): string => MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream'

// Never sent, whatever the page asks for: keys and certificates.
const SECRET_EXTS = new Set(['pem', 'key', 'p12', 'pfx', 'crt', 'cer', 'kdbx'])
const SECRET_NAMES = /^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const keyOf = (p: string) => (caseless ? p.toLowerCase() : p)
export const insideRoot = (base: string, full: string, orSame = false): boolean => {
  const b = keyOf(base)
  const f = keyOf(full)
  return (orSame && f === b) || f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}
const isFsRoot = (p: string) => path.parse(p).root === p || path.dirname(p) === p

// ---- Which folder is served ----

export type Served = { root: string; file: string; rel: string; inProject: boolean }

// The folder to serve for a page file: the project folder when the file really is inside it,
// else the file's own folder. Throws a plain-words Error when the file is missing or not a page.
export async function planServe(given: string, projectRoot?: string): Promise<Served> {
  const text = String(given ?? '').trim()
  if (!text || text.includes('\0')) throw new HtmlServeError('No page was named.')
  if (!isPageFile(text)) throw new HtmlServeError('Only web pages (.html or .htm) open in the Browser tab.')
  const base = projectRoot ? path.resolve(projectRoot) : undefined
  const full = path.isAbsolute(text) ? path.resolve(text) : base ? path.resolve(base, text) : null
  if (!full) throw new HtmlServeError('That page has no known folder.')
  let file: string
  try {
    file = await fs.promises.realpath(full)
  } catch {
    throw new HtmlServeError(`I could not find that page (${path.basename(full)}); it may have been moved or deleted.`)
  }
  const st = await fs.promises.stat(file).catch(() => null)
  if (!st || !st.isFile()) throw new HtmlServeError(`I could not find that page (${path.basename(full)}); it may have been moved or deleted.`)
  if (!isPageFile(file)) throw new HtmlServeError('Only web pages (.html or .htm) open in the Browser tab.')
  let realBase: string | null = null
  if (base) realBase = await fs.promises.realpath(base).catch(() => null)
  const inProject = !!realBase && insideRoot(realBase, file) && !isFsRoot(realBase)
  const root = inProject ? realBase! : path.dirname(file)
  if (isFsRoot(root)) throw new HtmlServeError('That page sits at the very top of a drive, so I will not share the whole drive. Move it into a folder first.')
  return { root, file, rel: path.relative(root, file).split(path.sep).join('/'), inProject }
}

export class HtmlServeError extends Error {}

// What the window asked for ({ projectId?, path } where path is project-relative, absolute or a
// file:// address) to the page and the project folder it belongs to (null: its own folder).
export function planRequest(
  req: { projectId?: unknown; path?: unknown } | undefined,
  projects: readonly { id: string; path: string }[]
): { file: string; projectRoot?: string } {
  let given = typeof req?.path === 'string' ? req.path.trim() : ''
  if (!given || given.length > 1000 || given.includes('\0')) throw new HtmlServeError('No page was named.')
  if (/^file:\/\//i.test(given)) {
    try {
      given = fileURLToPath(given)
    } catch {
      throw new HtmlServeError('That page address is not one I can open.')
    }
  }
  given = fromGitBash(given)
  // Network paths and Windows device paths (\\server\share, \\.\, \\?\) are never served.
  if (/^[\\/]{2}/.test(given)) throw new HtmlServeError('That page is on a network share, which I will not serve.')
  const own = typeof req?.projectId === 'string' ? projects.find((p) => p.id === req.projectId) : undefined
  if (!path.isAbsolute(given)) {
    if (!own) throw new HtmlServeError('That page has no known folder.')
    const base = path.resolve(own.path)
    const full = path.resolve(base, given)
    if (!insideRoot(base, full)) throw new HtmlServeError('That page is outside the project folder.')
    return { file: full, projectRoot: base }
  }
  const full = path.resolve(given)
  const owner = [own, ...projects].find((p) => p && insideRoot(path.resolve(p.path), full))
  return owner ? { file: full, projectRoot: path.resolve(owner.path) } : { file: full }
}

// ---- Which file a request means ----

export type Resolved = { kind: 'file'; real: string; size: number; dev: number; ino: number } | { kind: 'dir'; real: string } | { kind: 'refused'; status: number } | { kind: 'missing' }

// A request path (still percent-encoded) to what it names inside `root`, links followed.
export async function resolveRequest(root: string, urlPath: string): Promise<Resolved> {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0])
  } catch {
    return { kind: 'refused', status: 400 }
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return { kind: 'refused', status: 400 }
  if (!decoded.startsWith('/')) return { kind: 'refused', status: 400 }
  const segs = decoded.slice(1).split('/')
  if (segs[segs.length - 1] === '') segs.pop() // a folder: "a/b/" (and "/" itself)
  if (segs.some((p) => p === '')) return { kind: 'refused', status: 400 } // "a//b"
  try {
    if (segs.length) checkPlainRel(segs.join('/')) // no "..", ".", device names, streams, .git
  } catch (e) {
    if (e instanceof GuardError) return { kind: 'refused', status: e.status === 403 ? 403 : 400 }
    throw e
  }
  for (const s of segs) {
    if (s.startsWith('.')) return { kind: 'refused', status: 403 } // hidden files and folders
    if (SECRET_NAMES.test(s) || SECRET_EXTS.has(path.extname(s).slice(1).toLowerCase())) return { kind: 'refused', status: 403 }
  }
  const base = path.resolve(root)
  const full = path.resolve(base, ...segs)
  if (!insideRoot(base, full, true)) return { kind: 'refused', status: 403 }
  let real: string
  let realBase: string
  try {
    ;[real, realBase] = await Promise.all([fs.promises.realpath(full), fs.promises.realpath(base)])
  } catch {
    return { kind: 'missing' }
  }
  // A symlink or junction that leads out of the folder is refused, however it is named.
  if (!insideRoot(realBase, real, true)) return { kind: 'refused', status: 403 }
  // ...and so is one that leads into a hidden folder or a secret file inside it.
  const realRel = path.relative(realBase, real).split(path.sep).filter(Boolean)
  if (realRel.some((s) => s.startsWith('.') || SECRET_NAMES.test(s) || SECRET_EXTS.has(path.extname(s).slice(1).toLowerCase()))) return { kind: 'refused', status: 403 }
  const st = await fs.promises.stat(real).catch(() => null)
  if (!st) return { kind: 'missing' }
  if (st.isDirectory()) return { kind: 'dir', real }
  if (st.isFile()) return { kind: 'file', real, size: st.size, dev: st.dev, ino: st.ino }
  return { kind: 'missing' }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

async function listing(dir: string, urlPath: string): Promise<string> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
  const names = entries
    .filter((e) => !e.name.startsWith('.') && !SECRET_NAMES.test(e.name) && !SECRET_EXTS.has(path.extname(e.name).slice(1).toLowerCase()))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 500)
  const shown = escapeHtml(decodeURIComponent(urlPath) || '/')
  return `<!doctype html><meta charset="utf-8"><title>${shown}</title><body style="font:15px system-ui;margin:24px"><h3>${shown}</h3><ul>${names.map((n) => `<li><a href="${encodeURI(n)}">${escapeHtml(n)}</a></li>`).join('')}</ul></body>`
}

// ---- The servers ----

interface Running {
  root: string
  server: http.Server
  port: number
  timer: NodeJS.Timeout | null
  stopped: boolean
  token: string
}

export interface HtmlServers {
  // Serve the page and give its address.
  open(file: string, projectRoot?: string): Promise<{ url: string; root: string; port: number; inProject: boolean }>
  stopRoot(root: string): Promise<void>
  stopAll(): Promise<void>
  roots(): string[]
}

export function createHtmlServers(opts: { idleMs?: number; capability?: boolean; authorize?: (file: string) => boolean | Promise<boolean> } = {}): HtmlServers {
  const idleMs = opts.idleMs ?? IDLE_MS
  const running = new Map<string, Running>()
  const starting = new Map<string, Promise<Running>>()

  const touch = (r: Running) => {
    if (r.timer) clearTimeout(r.timer)
    r.timer = setTimeout(() => void stop(r.root), idleMs)
    r.timer.unref()
  }

  const reply = (res: http.ServerResponse, status: number, text: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra })
    res.end(text)
  }

  function handler(r: () => Running) {
    return async (req: http.IncomingMessage, res: http.ServerResponse) => {
      let opened: fs.promises.FileHandle | undefined
      try {
        const me = r()
        touch(me)
        if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' })
        // Only asked for by name as 127.0.0.1 / localhost, on its own port: a page can't reach it through another name pointed here.
        const host = String(req.headers.host ?? '').toLowerCase()
        if (!new RegExp(`^(127\\.0\\.0\\.1|localhost):${me.port}$`).test(host)) return reply(res, 403, 'Forbidden')
        const url = req.url ?? '/'
        if (!url.startsWith('/')) return reply(res, 400, 'Bad request')
        let urlPath = url.split('?')[0].split('#')[0]
        if (opts.capability) {
          const prefix = `/${me.token}/`
          if (!urlPath.startsWith(prefix)) return reply(res, 403, 'Not allowed')
          urlPath = '/' + urlPath.slice(prefix.length)
        }
        let hit = await resolveRequest(me.root, urlPath)
        if (hit.kind === 'refused') return reply(res, hit.status, hit.status === 403 ? 'Not allowed' : 'Bad request')
        if (hit.kind === 'missing') return reply(res, 404, 'Not found')
        let body: string | null = null
        if (opts.capability && hit.kind !== 'file') return reply(res, 404, 'Not found')
        if (hit.kind === 'file' && opts.capability) {
          opened = await fs.promises.open(hit.real, 'r')
          const actual = await opened.stat()
          if (!actual.isFile() || actual.dev !== hit.dev || actual.ino !== hit.ino) return reply(res, 403, 'Not allowed')
          if (opts.authorize && !await opts.authorize(hit.real)) return reply(res, 403, 'Not allowed')
          const current = await fs.promises.realpath(hit.real).catch(() => null)
          const latest = await fs.promises.stat(hit.real).catch(() => null)
          if (current !== hit.real || latest?.dev !== actual.dev || latest?.ino !== actual.ino) return reply(res, 403, 'Not allowed')
          hit.size = actual.size
        } else if (hit.kind === 'file' && opts.authorize && !await opts.authorize(hit.real)) return reply(res, 403, 'Not allowed')
        if (hit.kind === 'dir') {
          if (!urlPath.endsWith('/')) return reply(res, 301, '', { Location: `${urlPath}/${url.slice(urlPath.length)}` })
          const index = await resolveRequest(me.root, `${urlPath}index.html`)
          if (index.kind === 'file') hit = index
          else body = await listing(hit.real, urlPath)
        }
        // Capability previews run under CSP `sandbox` (no allow-same-origin), so the page's origin is opaque ("null").
        // Its own listed assets are then cross-origin to it: CORP same-origin would block every <img>/<link>, and
        // CORS-mode loads (fonts, module scripts) need ACAO "null". The secret path token stays the access check.
        const common = { ...(opts.capability ? { 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts", 'Cross-Origin-Resource-Policy': 'cross-origin', 'Access-Control-Allow-Origin': 'null' } : { 'Cross-Origin-Resource-Policy': 'same-origin' }), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
        if (body !== null) {
          res.writeHead(200, { ...common, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
          return void res.end(req.method === 'HEAD' ? undefined : body)
        }
        if (hit.kind !== 'file') return reply(res, 404, 'Not found')
        let start = 0
        let end = hit.size - 1
        let status = 200
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
        if (range && (range[1] || range[2]) && hit.size > 0) {
          if (range[1]) {
            start = Number(range[1])
            if (range[2]) end = Math.min(Number(range[2]), end)
          } else {
            start = Math.max(hit.size - Number(range[2]), 0)
          }
          if (start > end || start >= hit.size) return reply(res, 416, 'Range not satisfiable', { 'Content-Range': `bytes */${hit.size}` })
          status = 206
        }
        res.writeHead(status, {
          ...common,
          'Content-Type': mimeOf(hit.real),
          'Accept-Ranges': 'bytes',
          'Content-Length': String(hit.size === 0 ? 0 : end - start + 1),
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${hit.size}` } : {})
        })
        if (req.method === 'HEAD' || hit.size === 0) return void res.end()
        const stream = opened ? opened.createReadStream({ start, end, autoClose: true }) : fs.createReadStream(hit.real, { start, end })
        opened = undefined // stream owns the checked descriptor; never reopen the path
        stream.on('error', () => res.destroy())
          .pipe(res)
      } catch {
        if (!res.headersSent) reply(res, 500, 'Could not read the file')
        else res.destroy()
      } finally { await opened?.close().catch(() => {}) }
    }
  }

  async function startFor(root: string): Promise<Running> {
    return new Promise((resolve, reject) => {
      let me: Running
      const server = http.createServer(handler(() => me))
      server.once('error', (e) => reject(e))
      server.listen(0, '127.0.0.1', () => {
        me = { root, server, port: (server.address() as AddressInfo).port, timer: null, stopped: false, token: randomBytes(24).toString('hex') }
        server.on('error', () => void stop(root))
        server.on('close', () => {
          if (running.get(keyOf(root)) === me) running.delete(keyOf(root))
        })
        server.unref()
        running.set(keyOf(root), me)
        touch(me)
        resolve(me)
      })
    })
  }

  async function ensure(root: string): Promise<Running> {
    const known = running.get(keyOf(root))
    if (known && !known.stopped && known.server.listening) {
      touch(known)
      return known
    }
    running.delete(keyOf(root))
    let pending = starting.get(keyOf(root))
    if (!pending) {
      pending = startFor(root)
      starting.set(keyOf(root), pending)
      const clear = () => starting.delete(keyOf(root))
      pending.then(clear, clear)
    }
    return pending
  }

  async function stop(root: string): Promise<void> {
    const k = keyOf(root)
    const r = running.get(k) ?? (await starting.get(k)?.catch(() => undefined))
    running.delete(k)
    if (!r || r.stopped) return
    r.stopped = true
    if (r.timer) clearTimeout(r.timer)
    await new Promise<void>((done) => {
      r.server.close(() => done())
      r.server.closeAllConnections?.()
    })
  }

  return {
    async open(file, projectRoot) {
      const plan = await planServe(file, projectRoot)
      let r: Running
      try {
        r = await ensure(plan.root)
      } catch {
        throw new HtmlServeError('I could not start the local page server, so the page cannot be shown. Please try again in a moment.')
      }
      const url = `http://127.0.0.1:${r.port}/${opts.capability ? r.token + '/' : ''}${plan.rel.split('/').map(encodeURIComponent).join('/')}`
      return { url, root: plan.root, port: r.port, inProject: plan.inProject }
    },
    async stopRoot(root) {
      const real = await fs.promises.realpath(path.resolve(root)).catch(() => path.resolve(root))
      await stop(real)
    },
    async stopAll() {
      for (const r of [...running.values()]) await stop(r.root)
      for (const p of [...starting.values()]) await p.then((r) => stop(r.root), () => undefined)
    },
    roots: () => [...running.values()].map((r) => r.root)
  }
}
