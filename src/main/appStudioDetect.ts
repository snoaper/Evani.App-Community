// Finding the apps that already live in a project, for App Studio's "Add this
// app" suggestions (src/shared/appStudioApps.ts). Read-only: it only lists
// folders and reads small text files (package.json, capacitor.config.*,
// wrangler.*, config.xml, index.html, README). Nothing is written, run or
// installed.
//
// It looks at the project folder and up to two folders down (monorepos), and
// recognises:
//   web apps     package.json with Vite, Next.js, Astro, SvelteKit, Nuxt,
//                Angular, Create React App or Parcel and a dev script
//   HTML sites   a folder with index.html and no package.json
//   shells       Capacitor (capacitor.config.*, its appId, webDir and
//                server.url: an Android shell that loads a live site),
//                Cordova (config.xml), an android/ folder
//   PWAs         a web app manifest
//   Cloudflare   wrangler.toml/json/jsonc: Pages or a Worker, custom domains
//   deploying    the project's own deploy script (wrangler pages deploy,
//                netlify, vercel, firebase...), its Android build script
//   live URLs    Capacitor server.url, wrangler custom domains and Pages
//                name, package.json homepage, CNAME, links in the README
// No Electron here, so the tests run it on fixtures and on real projects.

import fs from 'node:fs'
import path from 'node:path'
import { FRAMEWORK_LABELS, cleanUrl, type AndroidShell, type AppCandidate, type AppFramework, type PreviewSpec, type ReleaseTarget } from '../shared/appStudioApps'

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'android', 'ios', 'vendor', 'tmp', 'temp', 'target', 'bin', 'obj',
  'public', 'static', 'assets', 'src', 'test', 'tests', '__tests__', 'docs', 'scripts', 'migrations', 'functions', 'output', 'artifacts', 'recovery', 'platforms', 'plugins'
])
const MAX_TEXT = 512 * 1024

function readText(file: string, max = MAX_TEXT): string {
  try {
    const st = fs.statSync(file)
    return st.isFile() && st.size <= max ? fs.readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

function readJson(file: string): any {
  const text = readText(file)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    try {
      return JSON.parse(stripJsonComments(text))
    } catch {
      return null
    }
  }
}

// JSONC (wrangler.jsonc): comments and trailing commas out, strings left alone.
export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

const exists = (p: string) => {
  try {
    fs.accessSync(p)
    return true
  } catch {
    return false
  }
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name.toLowerCase()) && !/\s/.test(e.name))
      .map((e) => e.name)
      .sort()
      .slice(0, 60)
  } catch {
    return []
  }
}

// ---- package.json ----

interface Pkg {
  name?: string
  productName?: string
  displayName?: string
  homepage?: string
  scripts: Record<string, string>
  deps: Record<string, string>
}

function readPkg(dir: string): Pkg | null {
  const p = readJson(path.join(dir, 'package.json'))
  if (!p || typeof p !== 'object') return null
  const str = (o: unknown) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) : {}) as Record<string, string>
  return {
    ...(typeof p.name === 'string' ? { name: p.name } : {}),
    ...(typeof p.productName === 'string' ? { productName: p.productName } : {}),
    ...(typeof p.displayName === 'string' ? { displayName: p.displayName } : {}),
    ...(typeof p.homepage === 'string' ? { homepage: p.homepage } : {}),
    scripts: str(p.scripts),
    deps: { ...str(p.dependencies), ...str(p.devDependencies), ...str(p.peerDependencies) }
  }
}

export function frameworkOf(pkg: Pkg): AppFramework | null {
  const d = pkg.deps
  if (d.next) return 'next'
  if (d.astro) return 'astro'
  if (d['@sveltejs/kit']) return 'sveltekit'
  if (d.nuxt || d.nuxt3) return 'nuxt'
  if (d['@angular/core'] || d['@angular/cli']) return 'angular'
  if (d['react-scripts']) return 'cra'
  if (d.vite) return 'vite'
  if (d.parcel || d['parcel-bundler']) return 'parcel'
  return null
}

// The CLI word that runs each framework's dev server.
const DEV_CLI: Record<string, RegExp> = {
  vite: /(^|\s|&&\s*)(npx\s+)?vite(\s+(dev|serve))?(\s|$)/,
  next: /(^|\s)(npx\s+)?next\s+dev\b/,
  astro: /(^|\s)(npx\s+)?astro\s+(dev|start)\b/,
  sveltekit: /(^|\s)(npx\s+)?vite(\s+dev)?(\s|$)/,
  nuxt: /(^|\s)(npx\s+)?nuxt[i]?\s+dev\b/,
  angular: /(^|\s)(npx\s+)?ng\s+serve\b/,
  cra: /(^|\s)(npx\s+)?react-scripts\s+start\b/,
  parcel: /(^|\s)(npx\s+)?parcel(\s+serve)?\s+(?!build)/
}

// A command that opens a desktop app's own window (Electron, Tauri, Neutralino), not a web page: never a preview. Evani.App's
// "dev" is electron-vite dev; run as a preview it opened a desktop window and the card's Open in Browser never got an address
// (card-open-buttons, 2026-11-15). Such an app gives its web preview in .vibedeck/preview.json (start.script).
export const DESKTOP_LAUNCH = /(^|[\s&|;(])(npx\s+)?(electron(-vite|-forge|-builder)?|tauri|@tauri-apps\/cli|neu)(\s|$)/
export const isDesktopLaunch = (cmd: string): boolean => DESKTOP_LAUNCH.test(cmd.trim())

// The script that starts the dev server, and how to run it.
export function previewOf(pkg: Pkg, framework: AppFramework): PreviewSpec | null {
  const scripts = Object.fromEntries(Object.entries(pkg.scripts).filter(([, cmd]) => !isDesktopLaunch(cmd)))
  const cli = DEV_CLI[framework]
  const order = ['dev', 'start', 'serve', 'develop', 'dev:web', 'web', 'dev:app', 'app']
  const names = [...order.filter((n) => scripts[n]), ...Object.keys(scripts).filter((n) => !order.includes(n) && /^(dev|start|serve)([:_-]|$)/.test(n))]
  const isBuild = (cmd: string) => /\b(build|preview|test|lint|deploy)\b/.test(cmd) && !/\b(dev|serve|start)\b/.test(cmd)
  const pick = (cli ? names.find((n) => cli.test(scripts[n]) && !isBuild(scripts[n])) : undefined) ?? names.find((n) => !isBuild(scripts[n]) && !/^node\s/.test(scripts[n]))
  if (!pick) return null
  const cmd = scripts[pick].trim()
  if (framework === 'vite') {
    // A plain "vite [options]": run its own Vite directly, keeping its options.
    const plain = cmd.match(/^(?:npx\s+)?vite(?:\s+(?:dev|serve))?((?:\s+[^\s&|;<>]+)*)\s*$/)
    if (plain) return { mode: 'vite', script: pick, args: viteArgs(plain[1]) }
  }
  return { mode: 'script', script: pick }
}

// Options from a "vite ..." script, without the ones Evani.App sets (host, port, open...).
export function viteArgs(rest: string): string[] {
  const words = rest.trim() ? rest.trim().split(/\s+/) : []
  const out: string[] = []
  const takesValue = new Set(['--host', '--port', '--open', '-p', '--base', '--mode', '-m', '--config', '-c', '--logLevel', '-l', '--filter', '-f'])
  const dropped = new Set(['--host', '--port', '-p', '--open', '--strictPort', '--clearScreen', '--cors'])
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const [flag] = w.split('=')
    const hasInline = w.includes('=')
    if (dropped.has(flag)) {
      if (!hasInline && takesValue.has(flag) && words[i + 1] && !words[i + 1].startsWith('-')) i++
      continue
    }
    if (!w.startsWith('-') && !out.length && i === 0) {
      out.push(w) // the root folder
      continue
    }
    out.push(w)
    if (!hasInline && takesValue.has(flag) && words[i + 1] && !words[i + 1].startsWith('-')) out.push(words[++i])
  }
  return out.slice(0, 20)
}

const WEB_DEPLOY = /\b(wrangler\s+pages\s+deploy|wrangler\s+deploy|netlify\s+deploy|vercel(\s+(deploy|--prod)|\s*$)|firebase\s+deploy|surge\b|aws\s+s3\s+sync|rsync\b|scp\b|az\s+storage|gsutil\s+(cp|rsync))/i
const NOT_WEB = /play|store|android|ios|apple|testflight|listing|worker|assistant|email|docs?\b|storybook/i

// The project's own web deploy script (its name and command), best first.
export function deployScriptOf(pkg: Pkg): { script: string; command: string } | null {
  const entries = Object.entries(pkg.scripts)
  const scored = entries
    .map(([name, cmd]) => {
      let score = 0
      if (/^(deploy|publish|release)([:_-]|$)/i.test(name)) score += 3
      if (WEB_DEPLOY.test(cmd)) score += 3
      if (/pages|web|site|prod|production|live/i.test(name)) score += 2
      if (/wrangler\s+pages\s+deploy/i.test(cmd)) score += 2
      if (name === 'deploy') score += 1
      if (NOT_WEB.test(name)) score -= 6
      if (/--config\s+workers\//i.test(cmd) || /wrangler\s+deploy\b/i.test(cmd)) score -= 1
      return { name, cmd, score }
    })
    .filter((x) => x.score >= 3)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return scored[0] ? { script: scored[0].name, command: scored[0].cmd } : null
}

export function androidScriptOf(pkg: Pkg): string | null {
  const names = Object.keys(pkg.scripts)
  const score = (n: string) => {
    const l = n.toLowerCase()
    if (!/android/.test(l)) return 0
    if (/(release|bundle|aab)/.test(l)) return 3
    if (/(build|apk|assemble)/.test(l)) return 2
    return 0
  }
  const best = names.filter((n) => score(n) > 0).sort((a, b) => score(b) - score(a) || a.length - b.length)[0]
  return best ?? null
}

// ---- Capacitor, Cordova, Android ----

interface CapConfig {
  appId?: string
  appName?: string
  webDir?: string
  serverUrl?: string
}

export function readCapacitorConfig(dir: string): CapConfig | null {
  const json = path.join(dir, 'capacitor.config.json')
  if (exists(json)) {
    const c = readJson(json)
    if (!c) return {}
    return {
      ...(typeof c.appId === 'string' ? { appId: c.appId } : {}),
      ...(typeof c.appName === 'string' ? { appName: c.appName } : {}),
      ...(typeof c.webDir === 'string' ? { webDir: c.webDir } : {}),
      ...(typeof c.server?.url === 'string' ? { serverUrl: c.server.url } : {})
    }
  }
  for (const name of ['capacitor.config.ts', 'capacitor.config.mts', 'capacitor.config.js', 'capacitor.config.mjs', 'capacitor.config.cjs']) {
    const text = readText(path.join(dir, name))
    if (!text) continue
    const field = (key: string, inside?: string) => {
      const scope = inside ? (text.match(new RegExp(`\\b${inside}\\s*:\\s*\\{([\\s\\S]*?)\\}`))?.[1] ?? '') : text
      return scope.match(new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`]+)\\1`))?.[2]
    }
    const serverUrl = field('url', 'server')
    return {
      ...(field('appId') ? { appId: field('appId') } : {}),
      ...(field('appName') ? { appName: field('appName') } : {}),
      ...(field('webDir') ? { webDir: field('webDir') } : {}),
      ...(serverUrl ? { serverUrl } : {})
    }
  }
  return null
}

function androidShellOf(dir: string, pkg: Pkg | null): { shell: AndroidShell; name?: string } | null {
  const androidFolder = exists(path.join(dir, 'android', 'app', 'build.gradle')) || exists(path.join(dir, 'android', 'app', 'build.gradle.kts')) || exists(path.join(dir, 'android', 'build.gradle'))
  const cap = readCapacitorConfig(dir)
  if (cap || pkg?.deps['@capacitor/core'] || pkg?.deps['@capacitor/android']) {
    const remote = cap?.serverUrl ? cleanUrl(cap.serverUrl) : null
    return {
      shell: { kind: 'capacitor', ...(cap?.appId ? { appId: cap.appId } : {}), ...(remote ? { remoteUrl: stripNativeQuery(remote) } : {}), folder: androidFolder },
      ...(cap?.appName ? { name: cap.appName } : {})
    }
  }
  const xml = readText(path.join(dir, 'config.xml'))
  if (xml && /<widget\b/.test(xml) && (pkg?.deps['cordova-android'] || pkg?.deps.cordova || exists(path.join(dir, 'platforms')))) {
    const id = xml.match(/<widget[^>]*\bid="([^"]+)"/)?.[1]
    const name = xml.match(/<name>([^<]+)<\/name>/)?.[1]?.trim()
    return { shell: { kind: 'cordova', ...(id ? { appId: id } : {}), folder: exists(path.join(dir, 'platforms', 'android')) }, ...(name ? { name } : {}) }
  }
  if (androidFolder) return { shell: { kind: 'native', folder: true } }
  return null
}

// A Capacitor server.url often carries the shell's own query (nativeAppId=…): the page itself is the live app.
export function stripNativeQuery(url: string): string {
  try {
    const u = new URL(url)
    u.search = ''
    u.hash = ''
    return u.toString()
  } catch {
    return url
  }
}

// ---- Cloudflare (wrangler) ----

interface Wrangler {
  kind: 'pages' | 'worker'
  name?: string
  domains: string[]
}

export function readWrangler(dir: string): Wrangler | null {
  let cfg: any = null
  for (const name of ['wrangler.jsonc', 'wrangler.json']) {
    const file = path.join(dir, name)
    if (exists(file)) {
      cfg = readJson(file)
      break
    }
  }
  if (!cfg) {
    const toml = readText(path.join(dir, 'wrangler.toml'))
    if (!toml) return null
    const get = (key: string) => toml.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'))?.[1]
    const domains = [...toml.matchAll(/pattern\s*=\s*["']([^"'*]+)/g)].map((m) => m[1])
    return { kind: get('pages_build_output_dir') ? 'pages' : 'worker', ...(get('name') ? { name: get('name') } : {}), domains: hosts(domains) }
  }
  const routes = [...(Array.isArray(cfg.routes) ? cfg.routes : []), ...(cfg.route ? [cfg.route] : [])]
  const domains = routes.map((r: any) => (typeof r === 'string' ? r : typeof r?.pattern === 'string' ? r.pattern : '')).filter(Boolean)
  return { kind: cfg.pages_build_output_dir ? 'pages' : 'worker', ...(typeof cfg.name === 'string' ? { name: cfg.name } : {}), domains: hosts(domains) }
}

function hosts(patterns: string[]): string[] {
  return [...new Set(patterns.map((p) => p.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\.?/, '').trim()).filter((h) => /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h)))]
}

// ---- Live URLs from the README (only links that read like the app's address) ----

// Other services a README links to are never the app's own live site (Evani.App's README links to claude.ai/design:
// App Studio took it as Evani.App's live site, 2026-11-15).
const README_SKIP = /claude\.ai|anthropic\.com|openai\.com|chatgpt\.com|x\.com\/|twitter\.com|youtube\.com|youtu\.be|discord\.(gg|com)|github\.com|gitlab\.com|bitbucket|npmjs|shields\.io|badge|localhost|127\.0\.0\.1|example\.(com|org)|vitejs|reactjs|react\.dev|nodejs|developer\.|docs\.|wikipedia|stackoverflow|cloudflare\.com|google\.com|apple\.com|play\.google/i

export function readmeUrls(dir: string): string[] {
  const name = ['README.md', 'readme.md', 'Readme.md', 'README'].find((n) => exists(path.join(dir, n)))
  if (!name) return []
  const text = readText(path.join(dir, name), 256 * 1024)
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!/\b(live|production|deployed|hosted|website|demo|try it|app is at|visit|open)\b/i.test(line)) continue
    for (const m of line.matchAll(/https?:\/\/[^\s)<>"'\]]+/g)) {
      const url = cleanUrl(m[0].replace(/[.,;:!]+$/, ''))
      if (url && !README_SKIP.test(url) && !out.includes(url)) out.push(url)
    }
    if (out.length >= 3) break
  }
  return out
}

// ---- PWA ----

function hasManifest(dir: string): boolean {
  for (const rel of ['manifest.webmanifest', 'manifest.json', 'public/manifest.webmanifest', 'public/manifest.json', 'static/manifest.webmanifest', 'static/manifest.json', 'src/manifest.json']) {
    if (exists(path.join(dir, rel))) return true
  }
  return /<link[^>]+rel=["']manifest["']/i.test(readText(path.join(dir, 'index.html')))
}

function titleOf(dir: string): string | undefined {
  const t = readText(path.join(dir, 'index.html')).match(/<title>([^<]{1,80})<\/title>/i)?.[1]?.trim()
  return t && !/^(vite|react|vue|svelte|document|untitled)\b/i.test(t) ? t : undefined
}

function viteBase(dir: string): string | undefined {
  for (const name of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts']) {
    const text = readText(path.join(dir, name), 2 * 1024 * 1024)
    const base = text.match(/\bbase\s*:\s*['"`](\/[^'"`]*)['"`]/)?.[1]
    if (base) return base.endsWith('/') ? base : `${base}/`
  }
  return undefined
}

const pretty = (name: string) =>
  name
    .replace(/^@[^/]+\//, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())

// ---- One folder ----

function inspect(root: string, rel: string, projectName: string): AppCandidate | null {
  const dir = rel ? path.join(root, ...rel.split('/')) : root
  // App Studio's own designs are listed as designs, not here.
  if (exists(path.join(dir, 'studio.json'))) return null
  const pkg = readPkg(dir)
  const framework: AppFramework | null = pkg ? frameworkOf(pkg) : null
  const hasIndex = exists(path.join(dir, 'index.html'))
  const shell = androidShellOf(dir, pkg)
  const wrangler = readWrangler(dir)
  const reasons: string[] = []
  let preview: PreviewSpec | null = null
  let kind: AppFramework

  if (framework) {
    kind = framework
    preview = previewOf(pkg!, framework)
    const label = FRAMEWORK_LABELS[framework]
    reasons.push(preview ? `${label} started with “npm run ${preview.script}”` : `${label} (no dev script found)`)
  } else if (hasIndex && (!pkg || !Object.keys(pkg.scripts).some((s) => /^(dev|start|serve)$/.test(s)))) {
    kind = 'static'
    preview = { mode: 'static', dir: '' }
    reasons.push('A plain HTML site (index.html)')
  } else if (pkg && shell) {
    kind = 'other'
    preview = pkg ? previewOf(pkg, 'other') : null
    reasons.push('A mobile app project')
  } else if (wrangler?.kind === 'pages' && hasIndex) {
    kind = 'static'
    preview = { mode: 'static', dir: '' }
    reasons.push('A Cloudflare Pages site')
  } else return null

  if (shell) {
    const what = shell.shell.kind === 'capacitor' ? 'Capacitor' : shell.shell.kind === 'cordova' ? 'Cordova' : 'native Android'
    reasons.push(`An Android app (${what}${shell.shell.appId ? `, ${shell.shell.appId}` : ''})${shell.shell.remoteUrl ? ` that loads the live site ${shell.shell.remoteUrl}` : ''}`)
  }

  // Live addresses, best first.
  const live: { url: string; from: string }[] = []
  const addLive = (url: string | null | undefined, from: string) => {
    const u = url ? cleanUrl(url) : null
    if (u && !live.some((l) => l.url === u)) live.push({ url: u, from })
  }
  addLive(shell?.shell.remoteUrl, 'the Android app’s server.url (Capacitor)')
  for (const d of wrangler?.domains ?? []) addLive(`https://${d}/`, 'a custom domain in wrangler')
  if (pkg?.homepage) addLive(pkg.homepage, 'package.json homepage')
  const cname = readText(path.join(dir, 'CNAME')).trim() || readText(path.join(dir, 'public', 'CNAME')).trim()
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cname)) addLive(`https://${cname}/`, 'the CNAME file')
  for (const u of readmeUrls(dir)) addLive(u, 'the README')
  if (wrangler?.kind === 'pages' && wrangler.name) addLive(`https://${wrangler.name}.pages.dev/`, 'the Cloudflare Pages project name')
  if (wrangler) reasons.push(`Deployed with Cloudflare ${wrangler.kind === 'pages' ? 'Pages' : 'Workers'}${wrangler.name ? ` (${wrangler.name})` : ''}`)

  const deploy = pkg ? deployScriptOf(pkg) : null
  if (deploy) reasons.push(`Published with “npm run ${deploy.script}”`)
  const androidScript = pkg && shell ? androidScriptOf(pkg) : null
  const pwa = hasManifest(dir)
  if (pwa) reasons.push('An installable web app (it has a web app manifest)')

  // The page to open: the path the live app is at (e.g. /app/), else Vite's base.
  if (preview) {
    let page: string | undefined
    const remote = shell?.shell.remoteUrl
    if (remote) {
      try {
        page = new URL(remote).pathname
      } catch {
        // none
      }
    }
    page ??= kind === 'vite' ? viteBase(dir) : undefined
    if (page && page !== '/') preview = { ...preview, path: page }
  }

  const targets: ReleaseTarget[] = []
  if (deploy || live.length || pwa || !shell || kind === 'static') targets.push('web')
  if (shell) targets.push('android')

  const name = shell?.name || pkg?.productName || pkg?.displayName || (rel ? undefined : projectName) || titleOf(dir) || (pkg?.name ? pretty(pkg.name) : undefined) || pretty(rel.split('/').pop() || projectName)
  let score = 10
  if (!rel) score += 5
  if (framework) score += 5
  if (preview) score += 5
  if (shell) score += 3
  if (deploy) score += 2
  if (live.length) score += 2
  if (kind === 'static') score -= 4
  score -= rel.split('/').filter(Boolean).length
  return {
    rel,
    name: String(name).slice(0, 60),
    framework: kind,
    preview,
    targets,
    liveUrls: live.slice(0, 5),
    ...(deploy ? { deployScript: deploy.script, deployCommand: deploy.command } : {}),
    ...(shell ? { android: shell.shell } : {}),
    ...(androidScript ? { androidScript } : {}),
    pwa,
    ...(wrangler ? { cloudflare: { kind: wrangler.kind, ...(wrangler.name ? { name: wrangler.name } : {}) } } : {}),
    reasons,
    score
  }
}

// ---- The project ----

// The apps in a project folder, best first. Folders inside an app found
// higher up aren't apps of their own unless they're a web app with their own
// package.json (a monorepo's packages).
export function detectApps(projectRoot: string, o: { maxDepth?: number; projectName?: string } = {}): AppCandidate[] {
  const root = path.resolve(projectRoot)
  if (!isDir(root)) return []
  const projectName = o.projectName ?? path.basename(root)
  const maxDepth = o.maxDepth ?? 2
  const found: AppCandidate[] = []
  const walk = (rel: string, depth: number, insideApp: boolean) => {
    const c = inspect(root, rel, projectName)
    let here = insideApp
    if (c) {
      // Inside an app: only real web apps with their own package.json count (monorepos).
      const standalone = c.framework !== 'static' && c.framework !== 'other'
      if (!insideApp || standalone) {
        found.push(c)
        here = true
      }
    }
    if (depth >= maxDepth) return
    const dir = rel ? path.join(root, ...rel.split('/')) : root
    for (const name of subdirs(dir)) walk(rel ? `${rel}/${name}` : name, depth + 1, here)
  }
  walk('', 0, false)
  return found.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel)).slice(0, 12)
}
