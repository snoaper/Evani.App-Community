// Evani Remote's own phone server (docs/remote.md), for hidden test copies and the
// tests only: phones reach a real PC through Evani's relay (remoteRelayCore.ts) or
// the home network (remoteLanCore.ts). Small http servers on this PC itself only
// (127.0.0.1 or ::1; never 0.0.0.0, ::, a home network (LAN) or a public address:
// remoteNetCore.listenHostAllowed), that answer only this PC, and serve:
// - the phone page: only the files of the "remote" bundle (Vite's manifest
//   lists them), its web app manifest and service worker, and two icons;
// - /version.json: the page build served now and the Android app on offer, so
//   a phone can say "New version - tap to reload" (shared/remoteUpdate.ts);
// - /android and /evani-remote.apk: the Evani Remote Android app's download
//   page and the app itself (android/remote/), behind the same checks;
// - /ws: the WebSocket the hub's links ride on (remoteHubCore.ts), for pages
//   from this same address only. Everything on it is sealed with the paired
//   device's keys: the page itself holds nothing of yours.
// The relay serves its own copy of the same page (relay/pack-page.mjs) over https.
// Plain Node (http, ws), no Electron: it runs in either shell.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { MAX_FRAME_CHARS } from '../shared/remoteProtocol'
import { ANDROID_PAGE_PATH, APK_PATH, BUILD_META, NEEDS_APP_META, VERSION_PATH, appHandoffLink, parseAndroidAppInfo, parseAppNeeds, type AndroidAppInfo, type AppNeeds } from '../shared/remoteUpdate'
import type { RemoteLink, RemoteTransport, RemoteTransportInfo } from './remoteHubCore'
import { allowedAuthorities, authority, checkRequest, checkUpgrade, createRateLimiter, listenHostAllowed, plainAddress } from './remoteNetCore'

export interface ServerOptions {
  hosts: string[] // where to listen: 127.0.0.1 and/or ::1 (remoteNetCore.listenHostAllowed)
  names?: string[] // host names a page may use besides the addresses (localhost)
  port: number // 0: any free port
  rendererDir: string // the built renderer (out/renderer), with .vite/manifest.json
  icons: { small?: string; large?: string } // 512 and 1024 px PNGs
  androidDir?: string | null // where evani-remote.apk and evani-remote.json are (none: no Android app on offer)
  limits?: { requests?: number; sockets?: number; windowMs?: number } // per device address
  imageOrigins?: () => string[] // pictures the page may show from elsewhere: the Evani library server's previews
  onListening?: (port: number) => void
  log?: (line: string) => void
}

export const REQUESTS_PER_MINUTE = 600
export const SOCKETS_PER_MINUTE = 30

// ---- What it serves ----

interface ManifestChunk {
  file: string
  css?: string[]
  assets?: string[]
  imports?: string[]
  dynamicImports?: string[]
}

// The remote page's files: remote.html and everything it loads (scripts,
// styles, fonts, pictures), from Vite's manifest. Nothing else in the build is served.
export function remoteFiles(manifest: Record<string, ManifestChunk>, entry = 'remote.html'): Set<string> {
  const files = new Set<string>()
  const seen = new Set<string>()
  const walk = (key: string) => {
    if (seen.has(key) || !manifest[key]) return
    seen.add(key)
    const c = manifest[key]
    files.add(c.file)
    for (const f of [...(c.css ?? []), ...(c.assets ?? [])]) files.add(f)
    for (const k of [...(c.imports ?? []), ...(c.dynamicImports ?? [])]) walk(k)
  }
  walk(entry)
  return files
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif'
}

// imageOrigins: http(s) origins only (anything else is left out).
export function contentSecurityPolicy(origin: string, imageOrigins: readonly string[] = []): string {
  const ws = origin.replace(/^http/, 'ws')
  const images = imageOrigins.filter((o) => /^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(o))
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    ["img-src 'self' data: blob:", ...images].join(' '),
    "font-src 'self' data:",
    "media-src 'self' blob:",
    `connect-src 'self' ${ws}`,
    "worker-src 'self' blob:",
    "frame-src 'self' about: blob: data:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ')
}

// Installable: a standalone app on the home screen, portrait, in Evani's colours.
export function webManifest(): string {
  return JSON.stringify({
    id: '/',
    name: 'Evani Remote',
    short_name: 'Evani',
    description: 'Your Evani.App projects, chats, threads, mail and the Evani library, on your phone.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone'],
    orientation: 'portrait',
    background_color: '#0b0b0f',
    theme_color: '#0b0b0f',
    icons: [
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icon-1024.png', sizes: '1024x1024', type: 'image/png', purpose: 'any' }
    ]
  })
}

// The service worker: keeps the page's own files, so the app opens straight
// away (and says "can't reach your PC" when it can't); never keeps anything from
// the socket (that's all sealed and live).
export function serviceWorker(files: string[], version: string): string {
  return `// Evani Remote's service worker (made by src/main/remoteServer.ts).
const CACHE = 'evani-remote-${version}';
const FILES = ${JSON.stringify(['/', '/manifest.webmanifest', '/icon-512.png', ...files.map((f) => '/' + f)])};
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => Promise.all(FILES.map((f) => c.add(f).catch(() => {})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/ws') return;
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && FILES.includes(url.pathname)) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; }).catch(() => caches.match(e.request).then((r) => r || caches.match('/'))));
});
`
}

// The lowest Evani Remote apps the page says it works in (its <meta name="evani-needs-app">), for /version.json.
export function needsAppOf(html: string): AppNeeds | null {
  const m = new RegExp(`<meta\\s+name="${NEEDS_APP_META}"\\s+content="([^"]*)"`, 'i').exec(html)
  return m ? parseAppNeeds(m[1]) : null
}

// The page with the build it came from, so it can tell when the PC has a newer one.
export function withBuild(html: string, build: string): string {
  const meta = `<meta name="${BUILD_META}" content="${build.replace(/[^0-9a-z]/g, '')}" />`
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `  ${meta}\n  </head>`)
  if (/<title/i.test(html)) return html.replace(/<title/i, `${meta}<title`)
  return meta + html
}

// The Android app's download page (/android): plain HTML, no scripts.
export function androidPage(opts: { origin: string; app: AndroidAppInfo | null }): string {
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const open = appHandoffLink(`${opts.origin}/`, opts.origin)
  const mb = opts.app ? Math.max(0.1, opts.app.size / (1024 * 1024)).toFixed(1) : ''
  const body = opts.app
    ? `<a class="btn primary" data-android="download" href="${APK_PATH}" download>Download Evani Remote</a>
    <p class="small">Version ${esc(opts.app.versionName)}, ${mb} MB, for Android 8 and newer.</p>
    <ol>
      <li>Tap <b>Download Evani Remote</b>. If the browser warns about the file, tap <b>Download anyway</b>.</li>
      <li>Open the downloaded file. The first time, Android asks to allow installing apps from this browser: tap <b>Settings</b>, switch <b>Allow from this source</b> on, then go back.</li>
      <li>Tap <b>Install</b>, then <b>Open</b>.</li>
      <li>To pair: on your PC, in Evani.App, open <b>Settings › Evani Remote</b> and tap <b>Pair a phone</b>. Scan the code with this phone’s camera, open the link, and tap <b>Open in the Evani Remote app</b>. Allow it on the PC when both show the same number.</li>
    </ol>
    <a class="btn" data-android="open" href="${esc(open)}">Open Evani Remote (once it’s installed)</a>
    <p class="small">New versions: when your PC has a newer app, Evani Remote shows <b>Get the new app</b>. Install it over the old one; the phone stays paired.</p>`
    : `<p>The Android app isn’t part of this version of Evani.App.</p>`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#fff4d6" /><meta name="referrer" content="no-referrer" />
<title>Get Evani Remote for Android</title><link rel="icon" href="/icon-512.png" />
<style>
  body { margin: 0; background: #fff4d6; color: #111; font: 16px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 34rem; margin: 0 auto; padding: calc(env(safe-area-inset-top) + 24px) 18px calc(env(safe-area-inset-bottom) + 28px); }
  .card { background: #fff; border: 3px solid #111; border-radius: 22px; box-shadow: 5px 5px 0 #111; padding: 22px; }
  h1 { font-size: 1.6rem; line-height: 1.15; margin: 10px 0 6px; }
  img { width: 64px; height: 64px; }
  .btn { display: block; text-align: center; text-decoration: none; font-weight: 700; color: #111; background: #fff; border: 2.5px solid #111; border-radius: 14px; padding: 14px 16px; margin: 16px 0 6px; box-shadow: 3px 3px 0 #111; }
  .btn.primary { background: #ff4fa3; color: #fff; }
  ol { padding-left: 1.3rem; } li { margin: 8px 0; }
  .small { font-size: 0.92rem; color: #444; }
  .note { background: #fff8e1; border: 2px solid #111; border-radius: 12px; padding: 10px 12px; color: #111; }
</style></head>
<body><main><div class="card">
  <img src="/icon-512.png" alt="" />
  <h1>Evani Remote for Android</h1>
  <p>Your Evani.App projects, chats, threads and mail on this phone, through Evani’s end-to-end encrypted relay. The app opens your PC’s Evani Remote, so it updates whenever Evani.App does.</p>
  ${body}
</div></main></body></html>`
}

// ---- The server ----

export type RemoteServer = RemoteTransport & { port(): number | null }

export function createRemoteServer(opts: ServerOptions): RemoteServer {
  let servers: http.Server[] = []
  let wss: WebSocketServer | null = null
  let boundPort: number | null = null
  const log = (line: string) => opts.log?.(`[remote server] ${line}`)
  const windowMs = opts.limits?.windowMs ?? 60_000
  const requests = createRateLimiter({ limit: opts.limits?.requests ?? REQUESTS_PER_MINUTE, windowMs })
  const sockets = createRateLimiter({ limit: opts.limits?.sockets ?? SOCKETS_PER_MINUTE, windowMs })

  // The page's files and its build id; read again when the build changes under
  // a running server (a live update of the app's files).
  let filesCache: { at: number; allowed: Set<string>; version: string } | null = null
  function files(): { allowed: Set<string>; version: string } {
    const manifest = path.join(opts.rendererDir, '.vite', 'manifest.json')
    let at = -1
    try {
      at = fs.statSync(manifest).mtimeMs
    } catch {
      /* no build */
    }
    if (filesCache && filesCache.at === at) return filesCache
    try {
      const allowed = remoteFiles(JSON.parse(fs.readFileSync(manifest, 'utf8')))
      filesCache = { at, allowed, version: hash([...allowed].sort().join('|')) } // new build, new cache
    } catch {
      filesCache = { at, allowed: new Set(), version: '0' }
    }
    return filesCache
  }

  // The Android app on offer: its file and what android/remote/build.mjs says about it.
  function androidApp(): { file: string; info: AndroidAppInfo } | null {
    if (!opts.androidDir) return null
    const file = path.join(opts.androidDir, 'evani-remote.apk')
    try {
      const info = parseAndroidAppInfo(JSON.parse(fs.readFileSync(path.join(opts.androidDir, 'evani-remote.json'), 'utf8')))
      return info && fs.statSync(file).size === info.size ? { file, info } : null
    } catch {
      return null
    }
  }

  return {
    port: () => boundPort,

    async start(onLink: (link: RemoteLink) => void): Promise<RemoteTransportInfo> {
      if (!opts.hosts.length || !opts.hosts.every(listenHostAllowed)) throw new Error('Evani Remote’s own server only listens on this PC itself.')
      const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_CHARS, perMessageDeflate: false })
      let hostsAllowed = new Set<string>()

      const handler = (scheme: 'http') => (req: http.IncomingMessage, res: http.ServerResponse) => {
        const peer = plainAddress(req.socket.remoteAddress)
        const origin = `${scheme}://${String(req.headers.host ?? '').toLowerCase()}`
        const send = (status: number, type: string, body: string | Buffer, cache = 'no-store', extra: Record<string, string> = {}) => {
          res.writeHead(status, {
            ...extra,
            'Content-Type': type,
            'Cache-Control': cache,
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            'Content-Security-Policy': contentSecurityPolicy(origin, opts.imageOrigins?.() ?? [])
          })
          res.end(req.method === 'HEAD' ? undefined : body)
        }
        // Only this PC, only this server's own addresses and names
        // (no other names pointing here: no DNS rebinding), GET only, not from another site.
        const verdict = checkRequest({ peer, host: req.headers.host, method: req.method, secFetchSite: req.headers['sec-fetch-site'], secFetchMode: req.headers['sec-fetch-mode'] }, hostsAllowed)
        if (!verdict.ok) {
          if (verdict.why === 'not this PC') log(`refused a request from ${peer || 'an unknown address'}`)
          return send(verdict.status, 'text/plain', verdict.status === 421 ? 'Wrong address.' : 'Not allowed.')
        }
        if (!requests.allow(peer)) return send(429, 'text/plain', 'Too many requests. Try again in a minute.')
        let p: string
        try {
          p = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
        } catch {
          return send(400, 'text/plain', 'Bad address.')
        }
        const { allowed: served, version } = files()
        if (p === '/' || p === '/index.html' || p === '/remote.html')
          return fs.readFile(path.join(opts.rendererDir, 'remote.html'), 'utf8', (err, html) => (err ? send(404, 'text/plain', 'Not found.') : send(200, 'text/html; charset=utf-8', withBuild(html, version))))
        if (p === VERSION_PATH)
          return fs.readFile(path.join(opts.rendererDir, 'remote.html'), 'utf8', (err, html) =>
            send(200, TYPES['.json'], JSON.stringify({ build: version, https: false, app: androidApp()?.info ?? null, needsApp: err ? null : needsAppOf(html) }))
          )
        if (p === ANDROID_PAGE_PATH) return send(200, 'text/html; charset=utf-8', androidPage({ origin, app: androidApp()?.info ?? null }))
        if (p === APK_PATH) {
          const a = androidApp()
          if (!a) return send(404, 'text/plain', 'Not found.')
          const name = `Evani-Remote-${a.info.versionName}.apk`
          return fs.readFile(a.file, (err, data) => (err ? send(404, 'text/plain', 'Not found.') : send(200, 'application/vnd.android.package-archive', data, 'no-cache', { 'Content-Disposition': `attachment; filename="${name}"` })))
        }
        if (p === '/manifest.webmanifest') return send(200, TYPES['.webmanifest'], webManifest())
        if (p === '/sw.js') return send(200, TYPES['.js'], serviceWorker([...served], version))
        if (p === '/icon-512.png' && opts.icons.small) return serveFile(opts.icons.small, 'image/png', 'max-age=86400')
        if (p === '/icon-1024.png' && opts.icons.large) return serveFile(opts.icons.large, 'image/png', 'max-age=86400')
        const rel = p.slice(1)
        // Only the remote bundle's own files, by exact name: no other path can be asked for.
        if (!served.has(rel) || rel.includes('..') || rel.includes('\\') || rel.includes('\0')) return send(404, 'text/plain', 'Not found.')
        return serveFile(path.join(opts.rendererDir, rel), TYPES[path.extname(rel).toLowerCase()] ?? 'application/octet-stream', 'max-age=31536000, immutable')

        function serveFile(file: string, type: string, cache: string) {
          fs.readFile(file, (err, data) => (err ? send(404, 'text/plain', 'Not found.') : send(200, type, data, cache)))
        }
      }

      const upgrade = (scheme: 'http') => (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        const peer = plainAddress(req.socket.remoteAddress)
        const ok = checkUpgrade({ peer, host: req.headers.host, origin: req.headers.origin, url: req.url, scheme }, hostsAllowed) && sockets.allow(peer)
        if (!ok) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        ws.handleUpgrade(req, socket, head, (sock) => onLink(linkOf(sock)))
      }

      const make = (): http.Server => {
        const srv = http.createServer(handler('http'))
        srv.on('upgrade', upgrade('http'))
        srv.on('clientError', (_e, socket) => socket.destroy())
        srv.maxConnections = 64
        srv.headersTimeout = 15_000
        srv.requestTimeout = 30_000
        return srv
      }

      const listen = (srv: http.Server, host: string, port: number) =>
        new Promise<number>((resolve, reject) => {
          const onError = (e: Error) => reject(e)
          srv.once('error', onError)
          srv.listen({ port, host, exclusive: true }, () => {
            srv.off('error', onError)
            srv.on('error', (e) => log(`server error: ${e.message}`))
            resolve((srv.address() as { port: number }).port)
          })
        })

      const started: http.Server[] = []
      let port = opts.port
      try {
        for (const host of opts.hosts) {
          const srv = make()
          try {
            port = await listen(srv, host, port)
            started.push(srv)
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code
            // An IPv6 extra this PC can't bind is skipped; the first address must work.
            if (started.length && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') && host.includes(':')) {
              log(`skipped ${host}: ${code}`)
              continue
            }
            throw e
          }
        }
      } catch (e) {
        await Promise.all(started.map((s) => new Promise<void>((r) => s.close(() => r()))))
        ws.close()
        throw e
      }
      boundPort = port
      hostsAllowed = allowedAuthorities(opts.hosts, opts.names ?? [], port)
      servers = started
      wss = ws
      opts.onListening?.(port)
      const url = `http://${authority(opts.hosts[0], port)}/`
      log(`listening on ${opts.hosts.map((h) => authority(h, port)).join(', ')}`)
      return { url }
    },

    stop(): Promise<void> {
      const list = servers
      const ws = wss
      servers = []
      wss = null
      boundPort = null
      for (const c of ws?.clients ?? []) c.terminate()
      ws?.close()
      return Promise.all(
        list.map(
          (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve())
              srv.closeAllConnections?.()
            })
        )
      ).then(() => undefined)
    }
  }
}

function linkOf(sock: WebSocket): RemoteLink {
  return {
    send: (text) => {
      if (sock.readyState === sock.OPEN) sock.send(text)
    },
    close: () => sock.close(),
    onFrame: (cb) =>
      sock.on('message', (data, isBinary) => {
        if (isBinary) return sock.close()
        cb(data.toString())
      }),
    onClose: (cb) => sock.on('close', cb)
  }
}

// The build id of the phone page in a built renderer folder (the same one this server writes into the page
// and /version.json, and relay/pack-page.mjs into the relay's copy), or null without a build.
export function pageBuildOf(rendererDir: string): string | null {
  try {
    const allowed = remoteFiles(JSON.parse(fs.readFileSync(path.join(rendererDir, '.vite', 'manifest.json'), 'utf8')))
    return allowed.size ? hash([...allowed].sort().join('|')) : null
  } catch {
    return null
  }
}

// When that renderer build was made (its manifest's date, ms since 1970), as relay/pack-page.mjs writes `built`
// into the relay's copy: how the PC tells a newer relay copy from an older one (shared/relayPage.ts).
export function pageBuiltAtOf(rendererDir: string): number | null {
  try {
    return Math.round(fs.statSync(path.join(rendererDir, '.vite', 'manifest.json')).mtimeMs)
  } catch {
    return null
  }
}

function hash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}
