// Running an existing app's preview for App Studio's reviews
// (src/shared/appStudioApps.ts), on 127.0.0.1 and a free port (or the fixed
// port the app needs):
//
//   vite    the app's own Vite, with a small wrapper config written to a
//           folder of Evani.App's (never the app's): the app's own config with
//           its dependency cache moved there too, and the folders it may serve
//           widened to the real node_modules (a "before" tree links to the
//           project's). The app folder itself is the working directory, so
//           everything else (env files, plugins, public files) is the app's.
//           If that doesn't start, the plain command is tried.
//   script  `npm run <script>` with the port passed the framework's way
//           (and PORT / HOST / BROWSER=none in the environment)
//   static  a small read-only file server in Evani.App itself
//
// No Electron here, so the tests and the live check run it in plain Node.

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppFramework, PreviewSpec } from '../shared/appStudioApps'
import { findNode, findNpmCli, freePort, killTree, toolEnv, type DevServer } from './appStudioDev'
import { isDesktopLaunch } from './appStudioDetect'

const isWindows = process.platform === 'win32'

// A package.json script's command in the app's folder ('' when there is none to read).
export function scriptCommand(appDir: string, script: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    const cmd = pkg.scripts?.[script]
    return typeof cmd === 'string' ? cmd : ''
  } catch {
    return ''
  }
}

// Why a desktop app's own start isn't run as a preview, in the card's words (the card shows it under its button).
export const desktopPreviewWords = (script: string): string =>
  `“npm run ${script}” opens this desktop app’s own window, not a web page, so there is nothing to show in the Browser tab. Give the app a web preview in .vibedeck/preview.json (start.script).`

function answering(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

// Something already answers on that port of this computer (an app you started yourself).
export const portAnswers = (port: number): Promise<boolean> => answering(port)

// An app that's already running there, used as it is: App Studio never stops it.
export function runningServer(root: string, port: number): DevServer {
  return { root, url: `http://127.0.0.1:${port}/`, port, pid: 0, startedAt: Date.now(), log: [], exited: false, onExit: () => {}, stop: async () => {} }
}

async function portFree(port: number): Promise<boolean> {
  return !(await answering(port))
}

// Vite's own CLI, from the app's node_modules or a parent's (monorepos hoist it).
export function findViteBin(appDir: string): string | null {
  let dir = path.resolve(appDir)
  for (;;) {
    const bin = path.join(dir, 'node_modules', 'vite', 'bin', 'vite.js')
    if (fs.existsSync(bin)) return bin
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

const VITE_CONFIGS = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs']

export function findViteConfig(appDir: string, args: string[] = []): string | null {
  const i = args.findIndex((a) => a === '--config' || a === '-c' || a.startsWith('--config='))
  if (i >= 0) {
    const value = args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1]
    if (value) {
      const full = path.resolve(appDir, value)
      if (fs.existsSync(full)) return full
    }
  }
  for (const name of VITE_CONFIGS) {
    const full = path.join(appDir, name)
    if (fs.existsSync(full)) return full
  }
  return null
}

// The wrapper: the app's config as it is, with the cache and the allowed folders changed.
export function viteWrapperSource(o: { userConfig: string | null; cacheDir: string; allow: string[] }): string {
  const lines = [
    '// Made by Evani.App (App Studio) for a review preview: the app’s own Vite config,',
    '// with Vite’s dependency cache kept in Evani.App’s folder instead of the app’s.',
    o.userConfig ? `import user from ${JSON.stringify(pathToFileURL(o.userConfig).href)}` : 'const user = {}',
    `const CACHE = ${JSON.stringify(o.cacheDir)}`,
    `const ALLOW = ${JSON.stringify(o.allow)}`,
    'export default async (env) => {',
    "  let config = typeof user === 'function' ? await user(env) : await user",
    '  config = config ?? {}',
    '  const server = config.server ?? {}',
    '  const fsOptions = server.fs ?? {}',
    '  return {',
    '    ...config,',
    '    cacheDir: CACHE,',
    '    server: { ...server, fs: { ...fsOptions, allow: [...(fsOptions.allow ?? []), ...ALLOW] } }',
    '  }',
    '}',
    ''
  ]
  return lines.join('\n')
}

// The port options for `npm run <script> -- …`, per framework.
export function portArgs(framework: AppFramework, port: number): string[] {
  const p = String(port)
  switch (framework) {
    case 'next':
      return ['-p', p, '-H', '127.0.0.1']
    case 'vite':
    case 'sveltekit':
      return ['--port', p, '--host', '127.0.0.1', '--strictPort']
    case 'astro':
    case 'nuxt':
    case 'angular':
    case 'parcel':
      return ['--port', p, '--host', '127.0.0.1']
    default:
      return [] // CRA and others read PORT / HOST from the environment
  }
}

export interface AppServerOptions {
  appDir: string // where it runs (the app's folder, or the same folder in a "before" tree)
  preview: PreviewSpec
  framework: AppFramework
  runDir: string // Evani.App's folder for this server: the wrapper config, Vite's cache
  allow?: string[] // more folders Vite may serve (the real node_modules, the repository root)
  onLine?: (line: string) => void
  timeoutMs?: number
  plainVite?: boolean // skip the wrapper (the fallback)
  noPlainFallback?: boolean // a "before" tree: its node_modules links to the project's, so Vite's cache must never go there
  extraEnv?: Record<string, string> // the project's keys (Settings > Keys, keyVault.ts projectKeyEnv)
}

function wrap(child: ChildProcess, o: { root: string; port: number; log: string[] }): DevServer {
  const listeners: ((code: number | null) => void)[] = []
  let exited = false
  let code: number | null = null
  const server: DevServer = {
    root: o.root,
    url: `http://127.0.0.1:${o.port}/`,
    port: o.port,
    pid: child.pid ?? 0,
    startedAt: Date.now(),
    log: o.log,
    exited: false,
    onExit: (cb) => {
      if (exited) cb(code)
      else listeners.push(cb)
    },
    stop: async () => {
      if (!exited) await killTree(child.pid)
    }
  }
  child.on('exit', (c) => {
    exited = true
    code = c
    server.exited = true
    for (const cb of listeners) cb(c)
  })
  child.on('error', (e) => {
    o.log.push(String(e.message))
    exited = true
    server.exited = true
  })
  return server
}

function collect(child: ChildProcess, log: string[], onLine?: (line: string) => void): void {
  const onData = (chunk: Buffer) => {
    // eslint-disable-next-line no-control-regex
    for (const line of chunk.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)) {
      if (!line.trim()) continue
      log.push(line)
      if (log.length > 300) log.shift()
      onLine?.(line)
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
}

async function waitFor(server: DevServer, timeoutMs: number): Promise<DevServer> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (server.exited) throw new Error(`The preview server stopped: ${server.log.slice(-6).join(' ').slice(0, 600) || 'no output'}`)
    if (await answering(server.port)) return server
    await new Promise((r) => setTimeout(r, 200))
  }
  await server.stop()
  throw new Error(`The preview server didn’t start in time.${server.log.length ? ` Last output: ${server.log.slice(-3).join(' ').slice(0, 400)}` : ''}`)
}

async function pickPort(fixed?: number): Promise<number> {
  if (fixed) {
    if (!(await portFree(fixed))) throw new Error(`Port ${fixed} is already in use (the app needs that port). Stop whatever runs there, then try again.`)
    return fixed
  }
  return freePort()
}

// Start an app's preview; resolves once it answers.
export async function startAppServer(o: AppServerOptions): Promise<DevServer> {
  const p = o.preview
  if (p.mode === 'static') return startStaticServer(path.resolve(o.appDir, ...(p.dir ? p.dir.split('/') : [])), { port: p.port })
  const node = findNode()
  if (!node) throw new Error('Node.js wasn’t found. Install it from nodejs.org, then try again.')
  const port = await pickPort(p.port)
  const log: string[] = []
  const env = toolEnv({ ...o.extraEnv, BROWSER: 'none', FORCE_COLOR: '0', PORT: String(port), HOST: '127.0.0.1' }, 'development')
  let child: ChildProcess
  if (p.mode === 'vite') {
    const bin = findViteBin(o.appDir)
    if (!bin) throw new Error('This app’s building blocks aren’t installed (no Vite in node_modules). Run npm install in its folder first.')
    const own = (p.args ?? []).filter((a, i, all) => !(a === '--config' || a === '-c' || a.startsWith('--config=') || (i > 0 && (all[i - 1] === '--config' || all[i - 1] === '-c'))))
    let config: string[] = []
    if (!o.plainVite) {
      // Vite bundles a config into the nearest node_modules/.vite-temp above it: this one, ours.
      fs.mkdirSync(path.join(o.runDir, 'node_modules'), { recursive: true })
      const wrapper = path.join(o.runDir, 'vite.config.vibedeck.mjs')
      fs.writeFileSync(
        wrapper,
        viteWrapperSource({ userConfig: findViteConfig(o.appDir, p.args), cacheDir: path.join(o.runDir, 'vite-cache'), allow: [path.resolve(o.appDir), ...(o.allow ?? [])] })
      )
      config = ['--config', wrapper]
    }
    child = spawn(node, [bin, ...own, ...config, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--clearScreen', 'false'], {
      cwd: o.appDir,
      env,
      windowsHide: true,
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } else {
    if (!p.script) throw new Error('Say which package.json script starts the preview (the app’s settings).')
    // Never a desktop app's own start: it opens a window on the owner's screen and never gives a web address.
    const command = scriptCommand(o.appDir, p.script)
    if (command && isDesktopLaunch(command)) throw new Error(desktopPreviewWords(p.script))
    const cli = findNpmCli(node)
    const args = ['run', p.script, ...(p.port ? [] : ['--', ...portArgs(o.framework, port)])]
    child = cli
      ? spawn(node, [cli, ...args], { cwd: o.appDir, env, windowsHide: true, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm ${args.join(' ')}`], { cwd: o.appDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  collect(child, log, o.onLine)
  const server = wrap(child, { root: o.appDir, port, log })
  try {
    return await waitFor(server, o.timeoutMs ?? (o.framework === 'next' || o.framework === 'angular' || o.framework === 'nuxt' ? 180_000 : 90_000))
  } catch (e) {
    // The wrapper didn't work for this app's config: the plain command (its cache then goes where it normally does).
    if (p.mode === 'vite' && !o.plainVite && !o.noPlainFallback) {
      o.onLine?.('(Trying the app’s plain Vite command instead.)')
      return startAppServer({ ...o, plainVite: true })
    }
    throw e
  }
}

// ---- A small read-only static server (plain HTML sites) ----

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  wasm: 'application/wasm',
  pdf: 'application/pdf'
}

// A request path to a file inside `root`, or null (no "..", no hidden files, no links out).
export function staticFile(root: string, urlPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0])
  } catch {
    return null
  }
  // eslint-disable-next-line no-control-regex
  if (decoded.includes('\0') || /[\x00-\x1f]/.test(decoded)) return null
  const parts = decoded.split(/[\\/]+/).filter(Boolean)
  if (parts.some((p) => p === '..' || (p.startsWith('.') && p !== '.well-known') || /[:*?"<>|]/.test(p))) return null
  const base = path.resolve(root)
  let full = path.join(base, ...parts)
  try {
    if (fs.statSync(full).isDirectory()) full = path.join(full, 'index.html')
  } catch {
    if (!path.extname(full) && fs.existsSync(`${full}.html`)) full = `${full}.html`
  }
  try {
    const real = fs.realpathSync.native(full)
    const realBase = fs.realpathSync.native(base)
    const rel = path.relative(realBase, real)
    if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.statSync(real).isFile()) return null
    return real
  } catch {
    return null
  }
}

// `allow`, if given, is asked about each file's path inside `root` ("/" separated): only the ones it
// accepts are served (the Evani publish preview serves just the files an upload would include).
export async function startStaticServer(root: string, o: { port?: number; allow?: (rel: string) => boolean } = {}): Promise<DevServer> {
  if (!fs.existsSync(root)) throw new Error('The folder to serve isn’t there.')
  const port = await pickPort(o.port)
  const log: string[] = []
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    let file = staticFile(root, req.url ?? '/')
    if (file && o.allow) {
      try {
        const rel = path.relative(fs.realpathSync.native(root), file).split(path.sep).join('/')
        if (!o.allow(rel)) file = null
      } catch {
        file = null
      }
    }
    if (!file) {
      const notFound = o.allow ? null : staticFile(root, '/404.html')
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      if (notFound && req.method === 'GET') fs.createReadStream(notFound).on('error', () => res.destroy()).pipe(res)
      else res.end(req.method === 'GET' ? 'Not found' : undefined)
      return
    }
    const ext = path.extname(file).slice(1).toLowerCase()
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    if (req.method === 'HEAD') res.end()
    else fs.createReadStream(file).on('error', () => res.destroy()).pipe(res)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  const listeners: ((code: number | null) => void)[] = []
  const dev: DevServer = {
    root,
    url: `http://127.0.0.1:${port}/`,
    port,
    pid: 0,
    startedAt: Date.now(),
    log,
    exited: false,
    onExit: (cb) => {
      if (dev.exited) cb(0)
      else listeners.push(cb)
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (dev.exited) return resolve()
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
  }
  server.on('close', () => {
    dev.exited = true
    for (const cb of listeners) cb(0)
  })
  return dev
}
