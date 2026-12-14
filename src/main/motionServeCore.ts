// The Motion tab's stage server: the page the preview and every export load, on 127.0.0.1 only,
// on a free port, GET and HEAD only, Cache-Control: no-store (an edit shows on the next load).
//
//   /runtime.js            the stage runtime (motion-runtime/runtime.js): public code, no token
//   /kit/engine.js         the motion kit (marketing/videos/src/engine.js): public code, no token,
//                          so a scene can `import { makeStage } from '/kit/engine.js'`
//   /m/<token>/stage.html  the stage page for one motion folder: the runtime's own page for a .js
//                          entry, or the folder's .html entry with the runtime put first in <head>;
//                          both set window.__MOTION__ = { manifest, version, token, base } first
//   /m/<token>/<path>      a file from that motion folder (never .motion/, hidden names, keys)
//
// Each folder gets its own random token, so a page only reaches its own folder. Every path is
// decoded and checked segment by segment (assetGuard.ts checkPlainRel), then resolved with links
// followed: one leading out of the folder is refused. The Host header must be this server's own
// address (no DNS-rebinding page can read it).
//
// A long export renders in segments at the same time (renderer/src/motion/segments.ts), each on
// its own stage. Chromium keeps every page of one site in one process, so stages all on 127.0.0.1
// would share one main thread and take turns; segmentUrls() also listens on a few more loopback
// addresses (SEGMENT_HOSTS, each its own site and so its own process). Loopback only, never the
// network; an address this computer refuses is just left out.
//
// No Electron here: tests/motionServe.test.mjs runs it for real.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { GuardError, checkPlainRel } from './assetGuard'
import { insideRoot, mimeOf } from './htmlServeCore'
import { MOTION_STATE_DIR, type MotionManifest } from '../shared/motion'

export const MAX_STAGE_FILE_BYTES = 256 * 1024 * 1024
// The extra loopback addresses an export's segment stages load from (the renderer's
// Content-Security-Policy frame-src lists each one: src/renderer/index.html).
export const SEGMENT_HOSTS = ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5', '127.0.0.6', '127.0.0.7'] as const
const SECRET = /^(\.env(\..*)?|id_rsa|id_ed25519|id_ecdsa)$|\.(pem|key|p12|pfx|kdbx)$/i

export interface MotionServeDeps {
  runtime: () => string // runtime.js
  stageTemplate: () => string // stage.html, with %MOTION_CONFIG% and %RUNTIME_URL%
  kit: () => string // engine.js
  songKit?: () => string // song.js: Evani.motion Audio's song builder (/kit/song.js)
  samplesDir?: () => string | null // the bundled sample pack (resources/motion-samples), served at /kit/samples/
  manifestOf: (dir: string) => MotionManifest
  versionOf: (dir: string) => number
}

const LS = new RegExp(String.fromCharCode(0x2028), 'g')
const PS = new RegExp(String.fromCharCode(0x2029), 'g')
// JSON that is safe inside an inline <script> (no </script>, no line separators).
export const scriptJson = (v: unknown): string =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(LS, '\\u2028')
    .replace(PS, '\\u2029')

// The config every stage page starts with.
export function stageConfig(manifest: MotionManifest, version: number, token: string): Record<string, unknown> {
  return { manifest, version, token, base: `/m/${token}/` }
}

// The stage page for a .js entry: the runtime's template, filled in.
export function fillTemplate(template: string, config: Record<string, unknown>): string {
  return template.split('%MOTION_CONFIG%').join(scriptJson(config)).split('%RUNTIME_URL%').join('/runtime.js')
}

// An .html entry of the agent's own: the config and the runtime go first in <head>, before any of
// its own scripts, so the time shims are in place before its code runs.
export function injectRuntime(html: string, config: Record<string, unknown>): string {
  const tags = `<script>window.__MOTION__ = ${scriptJson(config)};</script><script src="/runtime.js"></script>`
  const head = /<head(\s[^>]*)?>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + tags + html.slice(head.index + head[0].length)
  const htmlTag = /<html(\s[^>]*)?>/i.exec(html)
  if (htmlTag) return html.slice(0, htmlTag.index + htmlTag[0].length) + `<head>${tags}</head>` + html.slice(htmlTag.index + htmlTag[0].length)
  const doctype = /<!doctype[^>]*>/i.exec(html)
  if (doctype) return html.slice(0, doctype.index + doctype[0].length) + `<head>${tags}</head>` + html.slice(doctype.index + doctype[0].length)
  return `<!doctype html><head>${tags}</head>` + html
}

// A request path under a folder's token: the clean relative path, or a GuardError.
export function relOf(segments: string[]): string {
  const parts = segments.map((raw) => {
    try {
      return decodeURIComponent(raw)
    } catch {
      throw new GuardError('Bad path', 400)
    }
  })
  const rel = checkPlainRel(parts.join('/'))
  if (!rel) throw new GuardError('No file named', 404)
  const first = rel.split('/')[0].toLowerCase()
  if (first === MOTION_STATE_DIR || rel.split('/').some((s) => s.startsWith('.') || s.toLowerCase() === 'node_modules')) throw new GuardError('Not served', 403)
  if (SECRET.test(rel.split('/').pop() ?? '')) throw new GuardError('Not served', 403)
  return rel
}

export function createMotionServer(deps: MotionServeDeps) {
  const byToken = new Map<string, string>() // token -> motion folder
  const byDir = new Map<string, string>() // folder key -> token
  const keyOf = (dir: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(dir).toLowerCase() : path.resolve(dir))
  let server: http.Server | null = null
  let port = 0
  let starting: Promise<number> | null = null
  // The segment addresses that are listening (host -> its server and port).
  const extras = new Map<string, { server: http.Server; port: number }>()
  let extrasStarting: Promise<void> | null = null

  function register(dir: string): string {
    const k = keyOf(dir)
    const have = byDir.get(k)
    if (have) return have
    const token = randomBytes(18).toString('base64url')
    byDir.set(k, token)
    byToken.set(token, path.resolve(dir))
    return token
  }

  function unregister(dir: string): void {
    const k = keyOf(dir)
    const t = byDir.get(k)
    if (!t) return
    byDir.delete(k)
    byToken.delete(t)
  }

  const send = (res: http.ServerResponse, status: number, type: string, body: string | Buffer, head = false) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin'
    })
    res.end(head ? undefined : body)
  }
  const fail = (res: http.ServerResponse, status: number, text: string) => send(res, status, 'text/plain; charset=utf-8', text)

  async function serveFile(res: http.ServerResponse, dir: string, rel: string, head: boolean): Promise<void> {
    const full = path.join(dir, ...rel.split('/'))
    let real: string
    let realDir: string
    try {
      real = await fs.promises.realpath(full)
      realDir = await fs.promises.realpath(dir)
    } catch {
      return fail(res, 404, 'Not found')
    }
    if (!insideRoot(realDir, real)) return fail(res, 403, 'Not served')
    const st = await fs.promises.stat(real).catch(() => null)
    if (!st?.isFile()) return fail(res, 404, 'Not found')
    if (st.size > MAX_STAGE_FILE_BYTES) return fail(res, 413, 'Too big')
    send(res, 200, mimeOf(real), await fs.promises.readFile(real), head)
  }

  // A recording from the bundled CC0 sample pack: "<instrument>/<name>.wav" only.
  async function serveSample(res: http.ServerResponse, rel: string, head: boolean): Promise<void> {
    const root = deps.samplesDir?.()
    if (!root || !/^[a-z0-9-]{1,40}\/[a-z0-9-]{1,40}\.wav$/i.test(rel)) return fail(res, 404, 'Not found')
    return serveFile(res, root, rel, head)
  }

  async function stagePage(res: http.ServerResponse, dir: string, token: string, version: number, head: boolean): Promise<void> {
    const manifest = deps.manifestOf(dir)
    const config = stageConfig(manifest, version, token)
    if (/\.html?$/i.test(manifest.entry)) {
      let rel: string
      try {
        rel = relOf(manifest.entry.split('/'))
      } catch {
        return fail(res, 403, 'Not served')
      }
      const full = path.join(dir, ...rel.split('/'))
      let html: string
      try {
        const real = await fs.promises.realpath(full)
        if (!insideRoot(await fs.promises.realpath(dir), real)) return fail(res, 403, 'Not served')
        html = await fs.promises.readFile(real, 'utf8')
      } catch {
        return send(res, 200, 'text/html; charset=utf-8', fillTemplate(deps.stageTemplate(), { ...config, missing: manifest.entry }), head)
      }
      return send(res, 200, 'text/html; charset=utf-8', injectRuntime(html, config), head)
    }
    send(res, 200, 'text/html; charset=utf-8', fillTemplate(deps.stageTemplate(), config), head)
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const head = req.method === 'HEAD'
    if (req.method !== 'GET' && !head) return fail(res, 405, 'GET only')
    const host = String(req.headers.host ?? '')
    if (!ownHost(host)) return fail(res, 403, 'Wrong host')
    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    } catch {
      return fail(res, 400, 'Bad path')
    }
    const p = url.pathname
    if (p === '/runtime.js') return send(res, 200, 'text/javascript; charset=utf-8', deps.runtime(), head)
    if (p === '/kit/engine.js') return send(res, 200, 'text/javascript; charset=utf-8', deps.kit(), head)
    if (p === '/kit/song.js' && deps.songKit) return send(res, 200, 'text/javascript; charset=utf-8', deps.songKit(), head)
    if (p.startsWith('/kit/samples/')) return serveSample(res, p.slice('/kit/samples/'.length), head)
    const segs = p.split('/').slice(1)
    if (segs[0] !== 'm' || segs.length < 3) return fail(res, 404, 'Not found')
    const token = segs[1]
    const dir = byToken.get(token)
    if (!dir) return fail(res, 404, 'Not found')
    const rest = segs.slice(2)
    // The kit and runtime under the folder's own path too (relative imports from the page).
    if (rest.join('/') === 'runtime.js') return send(res, 200, 'text/javascript; charset=utf-8', deps.runtime(), head)
    if (rest.join('/') === 'kit/engine.js' && !fs.existsSync(path.join(dir, 'kit', 'engine.js'))) return send(res, 200, 'text/javascript; charset=utf-8', deps.kit(), head)
    if (rest.join('/') === 'kit/song.js' && deps.songKit && !fs.existsSync(path.join(dir, 'kit', 'song.js'))) return send(res, 200, 'text/javascript; charset=utf-8', deps.songKit(), head)
    if (rest.length === 1 && rest[0] === 'stage.html') {
      const asked = Number(url.searchParams.get('v'))
      return stagePage(res, dir, token, Number.isFinite(asked) && asked > 0 ? asked : deps.versionOf(dir), head)
    }
    let rel: string
    try {
      rel = relOf(rest)
    } catch (e) {
      return fail(res, e instanceof GuardError ? e.status : 400, e instanceof GuardError ? e.message : 'Bad path')
    }
    return serveFile(res, dir, rel, head)
  }

  // The Host header names one of this server's own addresses.
  function ownHost(host: string): boolean {
    if (!port) return false
    if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return true
    for (const [h, x] of extras) if (host === `${h}:${x.port}`) return true
    return false
  }

  function listenOn(address: string): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        handle(req, res).catch(() => {
          if (!res.headersSent) fail(res, 500, 'Server error')
          else res.end()
        })
      })
      s.once('error', reject)
      s.listen(0, address, () => resolve({ server: s, port: (s.address() as AddressInfo).port }))
    })
  }

  function start(): Promise<number> {
    if (server && port) return Promise.resolve(port)
    if (starting) return starting
    starting = listenOn('127.0.0.1').then(
      (x) => {
        server = x.server
        port = x.port
        starting = null
        return port
      },
      (e) => {
        starting = null
        throw e
      }
    )
    return starting
  }

  // Up to `n - 1` segment addresses listening (fewer when this computer refuses some).
  async function startExtras(n: number): Promise<void> {
    while (extrasStarting) await extrasStarting
    const want = SEGMENT_HOSTS.slice(0, Math.max(0, n - 1)).filter((h) => !extras.has(h))
    if (!want.length) return
    extrasStarting = Promise.allSettled(
      want.map(async (h) => {
        const x = await listenOn(h)
        if (server) extras.set(h, x)
        else x.server.close() // stopped meanwhile
      })
    ).then(() => {
      extrasStarting = null
    })
    await extrasStarting
  }

  // The stage page's address on `n` different sites, for an export's segment stages: the usual
  // 127.0.0.1 one first, then one per segment address that is listening (so maybe fewer than n).
  async function segmentUrls(dir: string, n: number): Promise<string[]> {
    const first = await stageUrl(dir)
    await startExtras(Math.min(n, SEGMENT_HOSTS.length + 1))
    const token = register(dir)
    const more = SEGMENT_HOSTS.slice(0, Math.max(0, n - 1))
      .filter((h) => extras.has(h))
      .map((h) => `http://${h}:${extras.get(h)!.port}/m/${token}/stage.html`)
    return [first, ...more]
  }

  // The stage page's address for a folder (the server starts on first use).
  async function stageUrl(dir: string): Promise<string> {
    const p = await start()
    return `http://127.0.0.1:${p}/m/${register(dir)}/stage.html`
  }

  function stop(): void {
    const s = server
    server = null
    port = 0
    s?.close()
    s?.closeAllConnections?.()
    for (const x of extras.values()) {
      x.server.close()
      x.server.closeAllConnections?.()
    }
    extras.clear()
  }

  return {
    register,
    unregister,
    start,
    stageUrl,
    segmentUrls,
    stop,
    get port(): number {
      return port
    },
    tokenOf: (dir: string): string | null => byDir.get(keyOf(dir)) ?? null
  }
}

export type MotionServer = ReturnType<typeof createMotionServer>
