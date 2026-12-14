// The locked-down artifact viewer's origin (docs/claude-plugins-and-artifacts.md,
// item 4). Web pages and React components a model wrote are served from their
// own origin, one per view, vibedeck-artifact://v<random>/, and drawn in Evani.App
// inside <iframe sandbox="allow-scripts"> (no allow-same-origin):
//
//   - Every page gets a strict Content-Security-Policy: nothing by default, scripts
//     and styles only from this view's own origin (the bundled libraries, the
//     page's own files) plus inline ones, pictures and fonts only from here or
//     data:, no connections at all (fetch, XHR, WebSocket, beacons), no frames,
//     no forms, no <base>, and "sandbox allow-scripts" even if opened directly.
//   - The frame is told nothing and can say only four things to the window
//     (src/shared/artifactViewer.ts: ready, its height, an error, a blocked address).
//   - Navigating anywhere but its own origin is refused in the main process too
//     (frameNavigationAllowed, used by artifactViewer.ts).
//   - React components are bundled at view time with esbuild (already in
//     node_modules through electron-vite), and may only import react, react-dom,
//     recharts, lucide-react and three: one vendor file per library, built once
//     from node_modules into a cache and served from the same origin. Nothing
//     loads from a CDN. Tailwind classes work through @tailwindcss/browser.
//
// The allowed library set follows claude-artifact-runner (MIT,
// https://github.com/claudio-silva/claude-artifact-runner); only the idea is borrowed.
// No Electron here, so tests/artifactViewer.test.mjs runs it for real.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ARTIFACT_SCHEME, VIEWER_WORDS, isArtifactUrl, type ArtifactViewKind } from '../shared/artifactViewer'
import { tabFrameAllowed } from './tabFramesCore'

// ---- What a component may import ----

export type VendorName = 'react' | 'recharts' | 'lucide-react' | 'three' | 'tailwind'

export const ALLOWED_IMPORTS: Record<string, Exclude<VendorName, 'tailwind'>> = {
  react: 'react',
  'react-dom': 'react',
  'react-dom/client': 'react',
  'react/jsx-runtime': 'react',
  'react/jsx-dev-runtime': 'react',
  recharts: 'recharts',
  'lucide-react': 'lucide-react',
  three: 'three'
}
export const ALLOWED_LIBRARIES = ['react', 'react-dom', 'recharts', 'lucide-react', 'three']
export const VENDOR_NAMES: VendorName[] = ['react', 'recharts', 'lucide-react', 'three', 'tailwind']

const isAllowedImport = (spec: string) => Object.hasOwn(ALLOWED_IMPORTS, spec)

// Every module a component names: import ... from 'x', import 'x', export ... from 'x',
// import('x') and require('x'). Comments are skipped; esbuild checks again when bundling.
export function importsOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1')
  const out: string[] = []
  const add = (s: string | undefined) => {
    if (s && !out.includes(s)) out.push(s)
  }
  for (const m of code.matchAll(/(?:^|[;\n}])\s*import\s+(?:type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?['"]([^'"\n]+)['"]/g)) add(m[1])
  for (const m of code.matchAll(/(?:^|[;\n}])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s+['"]([^'"\n]+)['"]/g)) add(m[1])
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g)) add(m[1])
  return out
}

export type ImportCheck = { ok: true; vendors: Exclude<VendorName, 'tailwind'>[] } | { ok: false; bad: string[] }

export function checkImports(source: string): ImportCheck {
  const names = importsOf(source)
  const bad = names.filter((n) => !isAllowedImport(n))
  if (bad.length) return { ok: false, bad }
  const vendors = new Set<Exclude<VendorName, 'tailwind'>>(['react'])
  for (const n of names) vendors.add(ALLOWED_IMPORTS[n])
  return { ok: true, vendors: [...vendors] }
}

// ---- The policy ----

export function artifactCsp(origin: string): string {
  if (!/^vibedeck-artifact:\/\/v[0-9a-f]{24}$/.test(origin)) throw new Error('not an artifact origin')
  return [
    "default-src 'none'",
    `script-src ${origin} 'unsafe-inline'`,
    `style-src ${origin} 'unsafe-inline'`,
    `img-src ${origin} data: blob:`,
    `font-src ${origin} data:`,
    `media-src ${origin} data: blob:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    'sandbox allow-scripts'
  ].join('; ')
}

// Files that aren't pages (pictures, styles, scripts) never run as a page of their own.
export const ASSET_CSP = "default-src 'none'; sandbox"

export const PERMISSIONS_POLICY = [
  'camera', 'microphone', 'geolocation', 'usb', 'serial', 'hid', 'bluetooth', 'payment', 'clipboard-read', 'clipboard-write',
  'display-capture', 'fullscreen', 'midi', 'publickey-credentials-get', 'screen-wake-lock', 'idle-detection', 'local-fonts'
].map((p) => `${p}=()`).join(', ')

const baseHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-dns-prefetch-control': 'off',
  'cache-control': 'no-store'
}

// ---- The frame's side of the message channel ----

// Runs first in every page: reports errors, blocked addresses and the page's
// height to the window (nothing else), and takes away peer-to-peer connections.
export function bridgeScript(channel: string): string {
  if (!/^[0-9a-f]{24}$/.test(channel)) throw new Error('bad channel')
  return `(function(){
var K='vibedeckArtifact',C='${channel}',P=window.parent,n=0;
function post(m){m[K]=C;try{P.postMessage(m,'*')}catch(e){}}
function report(t,v){if(n++>40)return;var m={type:t};if(t==='error')m.message=String(v).slice(0,500);else m.what=String(v).slice(0,300);post(m)}
window.__vibedeckReport=report;
addEventListener('error',function(e){if(e&&e.target&&e.target!==window&&e.target.tagName){return}report('error',(e&&e.message)||(e&&e.error&&e.error.message)||'Unknown error')});
addEventListener('unhandledrejection',function(e){var r=e&&e.reason;report('error',(r&&r.message)||String(r))});
document.addEventListener('securitypolicyviolation',function(e){var u=e.blockedURI||'';report('blocked',u&&u!=='inline'&&u!=='eval'?u:(e.effectiveDirective||'something'))});
['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate','RTCRtpSender','RTCRtpReceiver'].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,configurable:false,writable:false})}catch(e){}});
try{window.tailwind=window.tailwind||{config:{}}}catch(e){}
var last=-1,queued=false;
function size(){queued=false;var d=document.documentElement,b=document.body;var h=Math.ceil(Math.max(d?d.offsetHeight:0,b?b.offsetHeight:0));if(h!==last){last=h;post({type:'size',height:h})}}
function soon(){if(!queued){queued=true;requestAnimationFrame(size)}}
try{new ResizeObserver(soon).observe(document.documentElement)}catch(e){}
addEventListener('load',function(){soon();try{if(document.body)new ResizeObserver(soon).observe(document.body)}catch(e){}});
post({type:'ready'});
})();`
}

// ---- Pages ----

const TAILWIND_CDN = /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\/(?:cdn\.tailwindcss\.com|(?:cdn\.jsdelivr\.net|unpkg\.com)\/(?:npm\/)?@tailwindcss\/browser)[^"']*["'][^>]*>\s*<\/script>/gi

// A page the model wrote, with the bridge first and the Tailwind CDN swapped for the bundled copy.
export function prepareHtml(html: string, channel: string): string {
  const swapped = html.replace(TAILWIND_CDN, '<script src="/_vibedeck/vendor/tailwind.js"></script>')
  const tag = `<script>${bridgeScript(channel)}</script>`
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(swapped)
    if (m) return swapped.slice(0, m.index + m[0].length) + tag + swapped.slice(m.index + m[0].length)
  }
  return tag + swapped
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// Mounts the component's default export, with an error boundary that reports what broke.
const MOUNT = `(function(){
var M=window.__vibedeckModules||{},R=M['react'],D=M['react-dom/client'],A=window.__vibedeckArtifact,report=window.__vibedeckReport||function(){};
var C=A&&(A['default']||A.App);
if(!R||!D){report('error','The viewer could not load React.');return}
if(typeof C!=='function'&&!(C&&C.$$typeof)){report('error',${JSON.stringify(VIEWER_WORDS.notAComponent)});return}
class Boundary extends R.Component{constructor(p){super(p);this.state={failed:false}}static getDerivedStateFromError(){return{failed:true}}componentDidCatch(e){report('error',(e&&e.message)||String(e))}render(){return this.state.failed?null:this.props.children}}
D.createRoot(document.getElementById('root')).render(R.createElement(Boundary,null,R.createElement(C)));
})();`

// The page a React component is shown in. Like Claude.ai: a light page, Tailwind
// on (its dark: classes only with a .dark class, so they don't fight the page).
export function reactShell(channel: string, vendors: VendorName[], title: string): string {
  const libs = vendors.filter((v) => v !== 'tailwind' && v !== 'react')
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light">',
    `<title>${escapeHtml(title)}</title>`,
    `<script>${bridgeScript(channel)}</script>`,
    '<script src="/_vibedeck/vendor/tailwind.js"></script>',
    '<style type="text/tailwindcss">@custom-variant dark (&:where(.dark, .dark *));</style>',
    '<style>html,body{margin:0;background:#fff;color:#111}body{font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif}</style>',
    '<script src="/_vibedeck/vendor/react.js"></script>',
    ...libs.map((v) => `<script src="/_vibedeck/vendor/${v}.js"></script>`),
    '<script src="/_vibedeck/app.js"></script>',
    '</head><body><div id="root"></div>',
    `<script>${MOUNT}</script>`,
    '</body></html>'
  ].join('\n')
}

// Claude.ai's /api/placeholder/<w>/<h> pictures, drawn here: a grey box with its size.
export function placeholderSvg(w: number, h: number): string {
  const W = Math.min(Math.max(1, w | 0), 4000)
  const H = Math.min(Math.max(1, h | 0), 4000)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="100%" height="100%" fill="#e5e7eb"/><text x="50%" y="50%" fill="#6b7280" font-family="sans-serif" font-size="${Math.max(10, Math.min(W, H) / 8) | 0}" text-anchor="middle" dominant-baseline="middle">${W}×${H}</text></svg>`
}

// ---- Where a frame may go ----

const artifactHostOf = (url: string): string | null => {
  if (!isArtifactUrl(url)) return null
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

// A navigation in Evani.App's window. frameChain: the frame's URL, then its
// parents'; initiatorChain: the same for the frame that started it (null: none).
// Frames that aren't artifacts are not this rule's business. An artifact (or a
// frame inside one) may only go to its own origin or an empty page; Evani.App's
// own page may point a frame at a (new) artifact.
export function frameNavigationAllowed(nav: { target: string; frameChain: string[]; initiatorChain: string[] | null }): boolean {
  const first = (chain: string[]) => chain.map(artifactHostOf).find((h): h is string => !!h) ?? null
  const frameArt = first(nav.frameChain)
  const initArt = nav.initiatorChain ? first(nav.initiatorChain) : null
  if (!frameArt && !initArt) return true
  if (nav.initiatorChain && nav.initiatorChain.length && !initArt) return true
  const own = initArt ?? frameArt
  if (/^about:(blank|srcdoc)$/i.test(nav.target)) return true
  // A built-in tab's scene view (tabFramesCore.ts): only an address Evani.App itself handed out, inside a tab's page
  // (a tab's host is t<24 hex>; only the Evani.commons tab's page policy lets it frame 127.0.0.1 at all).
  if (own && /^t[0-9a-f]{24}$/.test(own) && tabFrameAllowed(nav.target)) return true
  return artifactHostOf(nav.target) === own
}

// ---- Bundling ----

// The bits of esbuild used here (loaded at run time from node_modules).
export interface EsbuildLike {
  version: string
  build(options: Record<string, unknown>): Promise<{ outputFiles?: { text: string }[] }>
}

const REACT_GLOBALS = /^(react|react-dom)(\/.*)?$/

// Maps imports to the vendor files' modules (window.__vibedeckModules), and
// refuses anything not on the list.
function globalsPlugin(allowOnly: boolean, seen?: Set<string>) {
  return {
    name: 'vibedeck-artifact-globals',
    setup(b: any) {
      b.onResolve({ filter: allowOnly ? /.*/ : REACT_GLOBALS }, (a: any) => {
        if (a.kind === 'entry-point') return undefined
        if (!isAllowedImport(a.path)) return { errors: [{ text: `"${a.path}" isn't one of the libraries the viewer includes` }] }
        seen?.add(a.path)
        return { path: a.path, namespace: 'vibedeck-global' }
      })
      b.onLoad({ filter: /.*/, namespace: 'vibedeck-global' }, (a: any) => ({
        contents: `module.exports = window.__vibedeckModules[${JSON.stringify(a.path)}]`,
        loader: 'js'
      }))
    }
  }
}

export type CompileResult =
  | { ok: true; code: string; vendors: Exclude<VendorName, 'tailwind'>[] }
  | { ok: false; message: string; detail?: string }

const firstError = (e: unknown): string => {
  const err = (e as { errors?: { text?: string; location?: { line?: number; column?: number } | null }[] })?.errors?.[0]
  if (!err) return String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)
  const where = err.location?.line ? `Line ${err.location.line}: ` : ''
  return `${where}${err.text ?? ''}`.slice(0, 240)
}

// A single-file React component to one script that leaves its exports on
// window.__vibedeckArtifact. Imports outside the list are refused in plain words.
export async function compileReact(esbuild: EsbuildLike, source: string): Promise<CompileResult> {
  const check = checkImports(source)
  if (!check.ok) return { ok: false, message: VIEWER_WORDS.badImport(check.bad, ALLOWED_LIBRARIES) }
  if (!/\bexport\s+default\b/.test(source) && !/\b(?:function|const|class)\s+App\b/.test(source)) return { ok: false, message: VIEWER_WORDS.notAComponent }
  const seen = new Set<string>()
  // A component with no default export but an App: show the App.
  const contents = /\bexport\s+default\b/.test(source) ? source : `${source}\nexport default App;\n`
  try {
    const r = await esbuild.build({
      stdin: { contents, loader: 'tsx', sourcefile: 'artifact.jsx' },
      bundle: true,
      write: false,
      format: 'iife',
      globalName: '__vibedeckArtifact',
      platform: 'browser',
      target: 'es2022',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [globalsPlugin(true, seen)],
      logLevel: 'silent',
      charset: 'utf8'
    })
    const code = r.outputFiles?.[0]?.text ?? ''
    const vendors = new Set<Exclude<VendorName, 'tailwind'>>(['react'])
    for (const s of seen) vendors.add(ALLOWED_IMPORTS[s])
    return { ok: true, code, vendors: [...vendors] }
  } catch (e) {
    const detail = firstError(e)
    if (/isn't one of the libraries/.test(detail)) {
      const names = [...detail.matchAll(/"([^"]+)"/g)].map((m) => m[1])
      return { ok: false, message: VIEWER_WORDS.badImport(names.length ? names : ['a library'], ALLOWED_LIBRARIES) }
    }
    return { ok: false, message: VIEWER_WORDS.compileFailed, detail }
  }
}

// ---- The vendor files: built once from node_modules, kept in a cache ----

const VENDOR_REVISION = 1
const VENDOR_ENTRY: Record<Exclude<VendorName, 'tailwind'>, string> = {
  react:
    "var M=window.__vibedeckModules=window.__vibedeckModules||{};M['react']=require('react');M['react-dom']=require('react-dom');M['react-dom/client']=require('react-dom/client');M['react/jsx-runtime']=require('react/jsx-runtime');M['react/jsx-dev-runtime']=require('react/jsx-dev-runtime');",
  recharts: "(window.__vibedeckModules=window.__vibedeckModules||{})['recharts']=require('recharts');",
  'lucide-react': "(window.__vibedeckModules=window.__vibedeckModules||{})['lucide-react']=require('lucide-react');",
  three: "(window.__vibedeckModules=window.__vibedeckModules||{})['three']=require('three');"
}
const VENDOR_PACKAGES = ['react', 'react-dom', 'recharts', 'lucide-react', 'three', '@tailwindcss/browser']

// node_modules/<pkg>/package.json, looking up from `from` the way Node does.
export function packageDir(from: string, pkg: string): string | null {
  let dir = path.resolve(from)
  for (let i = 0; i < 30; i++) {
    const candidate = path.join(dir, 'node_modules', ...pkg.split('/'))
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

export interface VendorStore {
  // The vendor file on disk, built first if needed.
  file(name: VendorName): Promise<string>
}

export function createVendorStore(opts: { appRoot: string; cacheDir: string; loadEsbuild: () => EsbuildLike }): VendorStore {
  const building = new Map<VendorName, Promise<string>>()
  let keyDir: string | null = null
  const versionOf = (pkg: string) => {
    const dir = packageDir(opts.appRoot, pkg)
    if (!dir) throw new Error(`${pkg} is missing from node_modules`)
    return String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version)
  }
  const cacheFolder = (esbuildVersion: string) => {
    if (keyDir) return keyDir
    const key = crypto
      .createHash('sha256')
      .update(JSON.stringify({ r: VENDOR_REVISION, e: esbuildVersion, v: VENDOR_PACKAGES.map(versionOf) }))
      .digest('hex')
      .slice(0, 16)
    keyDir = path.join(opts.cacheDir, key)
    return keyDir
  }
  const make = async (name: VendorName): Promise<string> => {
    const esbuild = opts.loadEsbuild()
    const dir = cacheFolder(esbuild.version)
    const file = path.join(dir, `${name}.js`)
    if (fs.existsSync(file)) return file
    await fs.promises.mkdir(dir, { recursive: true })
    let text: string
    if (name === 'tailwind') {
      const pkg = packageDir(opts.appRoot, '@tailwindcss/browser')
      if (!pkg) throw new Error('@tailwindcss/browser is missing')
      const main = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).browser ?? 'dist/index.global.js'
      text = `/*! @tailwindcss/browser v${versionOf('@tailwindcss/browser')} | MIT License | Copyright (c) Tailwind Labs, Inc. */\n` + (await fs.promises.readFile(path.join(pkg, main), 'utf8'))
    } else {
      const r = await esbuild.build({
        stdin: { contents: VENDOR_ENTRY[name], resolveDir: opts.appRoot, loader: 'js' },
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2020',
        minify: true,
        legalComments: 'eof',
        define: { 'process.env.NODE_ENV': '"production"' },
        plugins: name === 'react' ? [] : [globalsPlugin(false)],
        logLevel: 'silent'
      })
      text = r.outputFiles?.[0]?.text ?? ''
      if (!text) throw new Error(`could not bundle ${name}`)
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await fs.promises.writeFile(tmp, text)
    await fs.promises.rename(tmp, file).catch(async (e) => {
      await fs.promises.rm(tmp, { force: true })
      if (!fs.existsSync(file)) throw e
    })
    return file
  }
  return {
    file(name) {
      if (!VENDOR_NAMES.includes(name)) return Promise.reject(new Error('unknown library'))
      let p = building.get(name)
      if (!p) {
        p = make(name)
        building.set(name, p)
        p.catch(() => building.delete(name)) // a failed build is tried again next time
      }
      return p
    }
  }
}

// ---- The origin: its views and what it answers ----

export interface HostView {
  id: string // the host: v<24 hex>
  channel: string
  origin: string
  kind: ArtifactViewKind
  title: string
  file?: { root: string; rel: string } // a page in the project (its folder's files are served too)
  html?: string // a page from a reply
  app?: string // a bundled React component
  vendors: VendorName[]
}

export interface HostDeps {
  vendorFile(name: VendorName): Promise<string>
  // A request path to a real web file inside root, or null (artifactServe.servedFile).
  servedFile(root: string, urlPath: string): Promise<string | null>
  mimeOf(file: string): string | undefined
}

const MAX_VIEWS = 40
const MAX_FILE_BYTES = 64 * 1024 * 1024

export function createArtifactHost(deps: HostDeps) {
  const views = new Map<string, HostView>()

  const reply = (status: number, text: string) =>
    new Response(text, { status, headers: { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': ASSET_CSP } })

  const page = (view: HostView, html: string, head: boolean) =>
    new Response(head ? null : html, {
      status: 200,
      headers: {
        ...baseHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': artifactCsp(view.origin),
        'permissions-policy': PERMISSIONS_POLICY
      }
    })

  const asset = (body: string | Buffer, type: string, head: boolean) =>
    new Response(head ? null : (body as unknown as BodyInit), {
      status: 200,
      headers: { ...baseHeaders, 'content-type': type, 'content-security-policy': ASSET_CSP, 'access-control-allow-origin': '*' }
    })

  return {
    add(spec: { kind: ArtifactViewKind; title: string; file?: HostView['file']; html?: string; app?: string; vendors?: VendorName[] }): HostView {
      const id = `v${crypto.randomBytes(12).toString('hex')}`
      const view: HostView = {
        id,
        channel: crypto.randomBytes(12).toString('hex'),
        origin: `${ARTIFACT_SCHEME}://${id}`,
        kind: spec.kind,
        title: spec.title,
        file: spec.file,
        html: spec.html,
        app: spec.app,
        vendors: spec.kind === 'react' ? [...new Set<VendorName>(['react', 'tailwind', ...(spec.vendors ?? [])])] : ['tailwind']
      }
      views.set(id, view)
      while (views.size > MAX_VIEWS) views.delete(views.keys().next().value!)
      return view
    },
    // Where the frame opens it.
    urlOf(view: HostView): string {
      if (view.file) return `${view.origin}/${view.file.rel.split('/').map(encodeURIComponent).join('/')}`
      return `${view.origin}/index.html`
    },
    get: (id: string) => views.get(id),
    async serve(request: Request): Promise<Response> {
      const head = request.method === 'HEAD'
      if (request.method !== 'GET' && !head) return reply(405, 'Method not allowed')
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return reply(400, 'Bad address')
      }
      if (url.protocol !== `${ARTIFACT_SCHEME}:`) return reply(404, 'Not found')
      const view = views.get(url.host.toLowerCase())
      if (!view) return reply(404, 'This view has closed')
      const p = url.pathname
      try {
        const vendor = /^\/_vibedeck\/vendor\/([a-z-]+)\.js$/.exec(p)?.[1] as VendorName | undefined
        if (vendor) {
          if (!view.vendors.includes(vendor)) return reply(404, 'Not found')
          return asset(await fs.promises.readFile(await deps.vendorFile(vendor)), 'text/javascript; charset=utf-8', head)
        }
        if (p === '/_vibedeck/app.js') return view.app !== undefined ? asset(view.app, 'text/javascript; charset=utf-8', head) : reply(404, 'Not found')
        const ph = /^\/api\/placeholder\/(\d{1,4})\/(\d{1,4})$/.exec(p)
        if (ph) return asset(placeholderSvg(Number(ph[1]), Number(ph[2])), 'image/svg+xml', head)
        if (p.startsWith('/_vibedeck/')) return reply(404, 'Not found')
        if (view.kind === 'react') return p === '/' || p === '/index.html' ? page(view, reactShell(view.channel, view.vendors, view.title), head) : reply(404, 'Not found')
        if (view.html !== undefined) return p === '/' || p === '/index.html' ? page(view, prepareHtml(view.html, view.channel), head) : reply(404, 'Not found')
        if (!view.file) return reply(404, 'Not found')
        const file = await deps.servedFile(view.file.root, p)
        if (!file) return reply(404, 'Not found')
        const st = await fs.promises.stat(file)
        if (st.size > MAX_FILE_BYTES) return reply(413, 'Too large')
        const type = deps.mimeOf(file) ?? 'application/octet-stream'
        if (type.startsWith('text/html')) return page(view, prepareHtml(await fs.promises.readFile(file, 'utf8'), view.channel), head)
        return asset(await fs.promises.readFile(file), type, head)
      } catch {
        return reply(500, 'Could not read it')
      }
    }
  }
}

export type ArtifactHost = ReturnType<typeof createArtifactHost>
