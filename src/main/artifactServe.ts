// Lets the Browser tab show a web page an agent wrote as a file (an .html in the
// project). The tab only loads web addresses, so a small read-only server on
// 127.0.0.1 hands out the project's files, and only on a private path that
// Evani.App makes up for each project: http://127.0.0.1:<port>/<secret>/<path>.
// Other pages can't guess it, relative links in the page work as they would from
// a folder, and only ordinary web-page file types are served (never source
// code, keys, env files or anything hidden or outside the project).
//
// No Electron here, so tests/artifacts.test.mjs runs it for real.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { extOfPath } from '../shared/artifacts'
import { GuardError, checkPlainRel } from './assetGuard'

const SERVED: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  bin: 'application/octet-stream',
  hdr: 'application/octet-stream',
  ktx2: 'image/ktx2'
}

// The type a served file is sent as (the artifact viewer serves the same files: artifactViewerCore.ts).
export const servedMime = (file: string): string | undefined => SERVED[extOfPath(file)]

const caseless = process.platform === 'win32' || process.platform === 'darwin'
const keyOf = (p: string) => (caseless ? p.toLowerCase() : p)
const inside = (base: string, full: string) => {
  const b = keyOf(base)
  const f = keyOf(full)
  return f.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

// A request path (after the secret) to the real file it names inside `root`, or null.
export async function servedFile(root: string, urlPath: string): Promise<string | null> {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0])
  } catch {
    return null
  }
  const rel = decoded.replace(/^\/+/, '')
  if (!rel || rel.endsWith('/')) return null
  if (rel.includes('\\')) return null
  try {
    checkPlainRel(rel)
  } catch (e) {
    if (e instanceof GuardError) return null
    throw e
  }
  if (!SERVED[extOfPath(rel)]) return null
  const base = path.resolve(root)
  const full = path.resolve(base, ...rel.split('/'))
  if (!inside(base, full)) return null
  try {
    const [real, realBase] = await Promise.all([fs.promises.realpath(full), fs.promises.realpath(base)])
    if (!inside(realBase, real)) return null
    if (!SERVED[extOfPath(real)]) return null
    return (await fs.promises.stat(real)).isFile() ? real : null
  } catch {
    return null
  }
}

export interface ArtifactServer {
  // The address of a page (a path inside the project, forward slashes) on the private path.
  urlFor(root: string, rel: string): Promise<string>
  close(): void
}

export function createArtifactServer(): ArtifactServer {
  const secrets = new Map<string, string>() // secret -> project folder
  const byRoot = new Map<string, string>() // project folder -> secret
  let started: Promise<http.Server> | null = null

  const reply = (res: http.ServerResponse, status: number, text = '') => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(text)
  }

  const start = (): Promise<http.Server> =>
    (started ??= new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        try {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD')
            return reply(res, 405, 'Method not allowed')
          }
          // Only asked by name as 127.0.0.1 / localhost: a page can't reach it through some other name pointed here.
          const host = String(req.headers.host ?? '').toLowerCase()
          if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) return reply(res, 403, 'Forbidden')
          const m = /^\/([0-9a-f]{24})(\/.*)?$/.exec(req.url ?? '')
          const root = m && secrets.get(m[1])
          if (!m || !root) return reply(res, 404, 'Not found')
          const file = await servedFile(root, m[2] ?? '/')
          if (!file) return reply(res, 404, 'Not found')
          res.writeHead(200, {
            'Content-Type': SERVED[extOfPath(file)] ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer'
          })
          if (req.method === 'HEAD') res.end()
          else fs.createReadStream(file).on('error', () => res.destroy()).pipe(res)
        } catch {
          if (!res.headersSent) reply(res, 500, 'Could not read the file')
          else res.destroy()
        }
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve(server))
      server.unref()
    }))

  return {
    async urlFor(root, rel) {
      const server = await start()
      const base = path.resolve(root)
      let secret = byRoot.get(keyOf(base))
      if (!secret) {
        secret = crypto.randomBytes(12).toString('hex')
        byRoot.set(keyOf(base), secret)
        secrets.set(secret, base)
      }
      const port = (server.address() as AddressInfo).port
      return `http://127.0.0.1:${port}/${secret}/${rel.split('/').map(encodeURIComponent).join('/')}`
    },
    close() {
      const s = started
      started = null
      secrets.clear()
      byRoot.clear()
      void s?.then((server) => server.close()).catch(() => undefined)
    }
  }
}
