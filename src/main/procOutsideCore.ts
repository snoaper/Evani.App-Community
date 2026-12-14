// Heavy programs running outside Evani.App's own tracking (processJobCore.ts's
// "xp" and "xs" lines): what each one is called, whether it's a test browser or
// someone's everyday browser, and which project's folder it points at. No
// Electron, so the tests run it in Node; procManagerCore.ts puts it together
// with the parent chain.
//
// Rules of thumb:
//   - a browser counts as a test browser only when its command line says so
//     (headless, remote debugging, automation, Playwright or Puppeteer, or a
//     profile in a temp or project folder). Your own browser, or one whose
//     command line can't be read, is never tied to a project or closed;
//   - your editors and everyday apps (VS Code, Cursor, Android Studio, ...) and
//     what they run are yours, never a project's;
//   - Claude Code itself, Evani.App itself and Windows' own programs are never shown.

import path from 'node:path'
import type { ProcKind } from '../shared/procs'

export const HEAVY_MEMORY = 500 * 1024 * 1024 // private memory that makes a program heavy on its own
export const BUSY_LOOKS = 2 // looks in a row (5 s apart) using a whole core or 20 MB/s of disk

export interface OutsideFacts {
  pid: number
  parent: number
  created: string
  project: string | null // VIBEDECK_PROJECT_ID in its environment (inherited from a session)
  cwd: string
  exe: string
  cmd: string
}

export interface ProjectPlace {
  id: string
  path: string
}

// What the attribution needs to know about this PC.
export interface OutsideContext {
  places: ProjectPlace[]
  temps: string[] // temp folders (a browser profile there is a test one)
  selfExe: string // Evani.App's own program: never shown, never closed
  systemRoot: string // C:\Windows
  cores: number
}

export const EMPTY_CONTEXT: OutsideContext = { places: [], temps: [], selfExe: '', systemRoot: 'C:\\Windows', cores: 1 }

export const nameOf = (exe: string): string =>
  path.win32
    .basename(exe || '')
    .replace(/\.exe$/i, '')
    .toLowerCase()

// A command line's words (double quotes group).
export function argv(cmd: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cmd || ''))) out.push(m[1] ?? m[2])
  return out
}

function flagValue(w: string[], name: string): string | null {
  for (let i = 0; i < w.length; i++) {
    if (w[i] === name && i + 1 < w.length) return w[i + 1]
    if (w[i].startsWith(`${name}=`)) return w[i].slice(name.length + 1).replace(/^"|"$/g, '')
  }
  return null
}

// ---- Folders ----

const norm = (p: string): string =>
  (p || '')
    .replace(/^file:\/+/i, '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()

// A project folder long enough to mean something (never a whole drive).
const usable = (place: ProjectPlace): boolean => /^[a-z]:\\[^\\]+/.test(norm(place.path)) || /^\\\\[^\\]+\\[^\\]+/.test(norm(place.path))

export function isUnder(p: string, dir: string): boolean {
  const a = norm(p)
  const b = norm(dir)
  return !!b && (a === b || a.startsWith(`${b}\\`))
}

// The project whose folder a working folder is in (the deepest match).
export function projectOfFolder(folder: string, places: ProjectPlace[]): string | null {
  if (!folder) return null
  let best: ProjectPlace | null = null
  for (const p of places) if (usable(p) && isUnder(folder, p.path) && (!best || norm(p.path).length > norm(best.path).length)) best = p
  return best?.id ?? null
}

// The project whose folder a command line points into (the deepest match; a
// path must end there or carry on into it, so C:\Game doesn't match C:\Games).
export function projectInText(text: string, places: ProjectPlace[]): string | null {
  if (!text) return null
  const t = norm(text.replace(/file:\/\/\/?/gi, ''))
  let best: ProjectPlace | null = null
  for (const p of places) {
    if (!usable(p)) continue
    const dir = norm(p.path)
    let at = t.indexOf(dir)
    while (at >= 0) {
      const next = t[at + dir.length]
      if (next === undefined || /[\\"'\s;,=]/.test(next)) {
        if (!best || dir.length > norm(best.path).length) best = p
        break
      }
      at = t.indexOf(dir, at + 1)
    }
  }
  return best?.id ?? null
}

// ---- Browsers ----

export const BROWSERS: Record<string, string> = {
  chrome: 'Chrome',
  'chrome-headless-shell': 'Chrome',
  headless_shell: 'Chrome',
  chromium: 'Chromium',
  msedge: 'Edge',
  brave: 'Brave',
  vivaldi: 'Vivaldi',
  opera: 'Opera',
  firefox: 'Firefox'
}

export const isBrowser = (name: string): boolean => name in BROWSERS

const AUTOMATION = /--headless|--remote-debugging-(port|pipe)|--enable-automation|--test-type=webdriver|\bplaywright|\bpuppeteer|\bwebdriver|\bselenium|-marionette\b/i

// A browser a script started for testing (not someone's everyday browser).
export function isAutomationBrowser(cmd: string, ctx: Pick<OutsideContext, 'places' | 'temps'> = EMPTY_CONTEXT): boolean {
  if (!cmd) return false
  if (AUTOMATION.test(cmd)) return true
  const dir = flagValue(argv(cmd), '--user-data-dir')
  if (!dir) return false
  return ctx.temps.some((t) => t && isUnder(dir, t)) || !!projectOfFolder(dir, ctx.places)
}

// Your own browser: a browser that isn't a test one. A command line that can't
// be read counts as yours (Evani.App never guesses its way to closing it).
export function isUsersOwnBrowser(name: string, cmd: string, ctx: Pick<OutsideContext, 'places' | 'temps'> = EMPTY_CONTEXT): boolean {
  return isBrowser(name) && (!cmd.trim() || !isAutomationBrowser(cmd, ctx))
}

// Your editors and everyday apps: never a project's, and neither is what they run.
export const USER_APPS = new Set([
  'code',
  'code - insiders',
  'cursor',
  'windsurf',
  'zed',
  'studio64',
  'studio',
  'idea64',
  'idea',
  'pycharm64',
  'webstorm64',
  'rider64',
  'clion64',
  'goland64',
  'phpstorm64',
  'rubymine64',
  'fleet',
  'devenv',
  'sublime_text',
  'notepad++',
  'unity',
  'unity hub',
  'blender',
  'discord',
  'slack',
  'ms-teams',
  'teams',
  'spotify',
  'obs64',
  'steam'
])

// Windows' own programs that aren't in a Windows folder (or have no readable path).
const WINDOWS_OWN = new Set([
  'system',
  'idle',
  'registry',
  'memory compression',
  'secure system',
  'msmpeng',
  'mssense',
  'nissrv',
  'mpdefendercoreservice',
  'searchindexer',
  'securityhealthservice',
  'sgrmbroker',
  'lsaiso',
  'audiodg',
  'smartscreen',
  'msedgewebview2' // apps' built-in web views (Widgets, Teams, Outlook): part of those apps
])

// Programs in the Windows folder that a project can still run heavily.
const SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'wsl', 'wslhost', 'bash', 'wscript', 'cscript'])

// Never shown at all: Claude Code (the sessions), Evani.App itself, Windows' own.
export function ignoredProgram(name: string, exe: string, ctx: Pick<OutsideContext, 'selfExe' | 'systemRoot'> = EMPTY_CONTEXT): boolean {
  if (!name || name === 'claude' || WINDOWS_OWN.has(name)) return true
  if (ctx.selfExe && exe && norm(exe) === norm(ctx.selfExe)) return true
  if (ctx.systemRoot && exe && isUnder(exe, ctx.systemRoot) && !SHELLS.has(name)) return true
  return false
}

// ---- Labels ----

const RUNTIME_NAMES: Record<string, string> = { node: 'Node', bun: 'Bun', deno: 'Deno', python: 'Python', pythonw: 'Python', py: 'Python', ruby: 'Ruby', php: 'PHP', dotnet: '.NET' }
const SCRIPT = /\.(m?[jt]sx?|cjs|cts|py|rb|php|dll|ps1|sh)$/i

// The package a path inside node_modules belongs to ("typescript", "@scope/pkg").
function packageOf(p: string): string | null {
  const parts = p.replace(/\//g, '\\').split('\\')
  const at = parts.lastIndexOf('node_modules')
  if (at < 0 || at + 1 >= parts.length) return null
  const first = parts[at + 1]
  if (first === '.bin') return null
  return first.startsWith('@') && parts[at + 2] ? `${first}/${parts[at + 2]}` : first
}

function scriptOf(w: string[]): string | null {
  const rest = w.slice(1)
  const own = rest.find((x) => SCRIPT.test(x) && !/node_modules/i.test(x) && !x.startsWith('-'))
  if (own) return path.win32.basename(own.replace(/^file:\/+/i, ''))
  for (const x of rest) {
    if (x.startsWith('-')) continue
    const pkg = packageOf(path.win32.normalize(x.replace(/^file:\/+/i, '')))
    if (pkg && pkg !== 'tsx') return pkg
  }
  const first = rest.find((x) => !x.startsWith('-'))
  return first ? path.win32.basename(first) : null
}

const BROWSER_PARTS: Record<string, string> = { renderer: 'page', 'gpu-process': 'graphics', utility: 'helper', 'crashpad-handler': 'crash reporter' }

// The profile folder a browser process runs with (its --user-data-dir), normalised for comparing, or ''. Every part of
// one browser carries it (main, pages, graphics, helpers, measured 2026-11-10), while only the main process carries
// --headless; so it is what ties a test browser's parts together, also pages its ended main process left behind.
export function browserProfile(name: string, cmd: string): string {
  if (!isBrowser(name) || !cmd) return ''
  const dir = flagValue(argv(cmd), '--user-data-dir')
  return dir ? norm(dir) : ''
}

// "Test browser page process (Chrome)": a part of a test browser whose own flags don't say so (its main one does).
export function testBrowserPartLabel(name: string, cmd: string): string {
  const b = BROWSERS[name] ?? name
  const type = flagValue(argv(cmd), '--type')
  return type ? `Test browser ${BROWSER_PARTS[type] ?? 'helper'} process (${b})` : `Test browser: ${b}`
}

// Plain words for a program, e.g. "Test browser: headless Chrome (Playwright)", "Node script (run.mjs)", "Git (grep)".
export function programLabel(p: { name: string; exe: string; cmd: string }, ctx: Pick<OutsideContext, 'places' | 'temps'> = EMPTY_CONTEXT): string {
  const w = argv(p.cmd)
  const n = p.name
  if (isBrowser(n)) {
    const b = BROWSERS[n]
    if (!p.cmd.trim()) return `${b} (details hidden by Windows)`
    const type = flagValue(w, '--type')
    if (!isAutomationBrowser(p.cmd, ctx)) return type ? `${b} (${BROWSER_PARTS[type] ?? 'helper'} process)` : b
    if (type) return `Test browser ${BROWSER_PARTS[type] ?? 'helper'} process (${b})`
    const tool = /playwright/i.test(p.cmd) ? 'Playwright' : /puppeteer/i.test(p.cmd) ? 'Puppeteer' : /webdriver|selenium/i.test(p.cmd) ? 'WebDriver' : ''
    return `Test browser: ${/--headless/i.test(p.cmd) ? 'headless ' : ''}${b}${tool ? ` (${tool})` : ''}`
  }
  if (n in RUNTIME_NAMES) {
    const s = scriptOf(w)
    return s ? `${RUNTIME_NAMES[n]} ${SCRIPT.test(s) ? 'script' : 'tool'} (${s})` : `${RUNTIME_NAMES[n]} program`
  }
  if (n === 'git') {
    const rest = w.slice(1)
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '-c' || rest[i] === '-C') {
        i++
        continue
      }
      if (!rest[i].startsWith('-')) return `Git (${rest[i]})`
    }
    return 'Git'
  }
  if (n === 'sh' || n === 'bash') {
    const s = w.slice(1).find((x) => /\.sh$/i.test(x))
    return s ? `Shell script (${path.win32.basename(s)})` : `Shell (${n})`
  }
  if (n === 'java' || n === 'javaw') {
    if (/gradle/i.test(p.cmd)) return 'Gradle build (Java)'
    const jar = flagValue(w, '-jar')
    return jar ? `Java program (${path.win32.basename(jar)})` : 'Java program'
  }
  if (n === 'powershell' || n === 'pwsh') {
    const f = flagValue(w, '-File') ?? flagValue(w, '-file')
    return f ? `PowerShell script (${path.win32.basename(f)})` : 'PowerShell'
  }
  if (/^vmmem/.test(n)) return 'Virtual machine memory (WSL or Docker)'
  if (n === 'electron') return 'Electron app'
  return path.win32.basename(p.exe || n).replace(/\.exe$/i, '') || n
}

export function programKind(name: string): ProcKind {
  if (isBrowser(name)) return 'browser'
  if (/^(java|javaw|gradle|msbuild|cl|link|rustc|cargo|go|clang|gcc|cc1plus)$/.test(name)) return 'build'
  if (/^vmmem/.test(name)) return 'vm'
  if (name === 'ffmpeg') return 'media'
  return 'tool'
}

// ---- Why it's whose ----

export type WhyKey = 'session' | 'environment' | 'program file' | 'command line' | 'folder' | 'yours' | 'hidden' | 'unknown'

// Proof that goes down a parent chain as it is: a project's session above it, its tag inherited from that session, or
// the owner's own apps. A parent's guess (its program file, command line or folder) is weaker than a child's own
// program file: a shared tool (another project's xtask runner) never takes over what it runs.
export const CHAIN_PROOF: ReadonlySet<WhyKey> = new Set<WhyKey>(['session', 'environment', 'yours'])

export interface Attribution {
  project: string | null
  why: WhyKey
}

export const WHY_WORDS: Record<WhyKey, string> = {
  session: "Started by this project's Claude session, outside Evani.App's tracking of it",
  environment: "Started by this project's work (it carries the project's Evani.App tag)",
  'program file': "Its program was built in this project's folder (its own build or test)",
  'command line': "Its command line points into this project's folder",
  folder: "It runs in this project's folder",
  yours: 'Yours (or started by one of your apps): never tied to a project',
  hidden: 'Windows hides what started it, so Evani.App only shows it',
  unknown: "Evani.App can't tell which project started it, so it only shows it"
}

// The project whose folder holds the program file itself (the deepest): a test or tool built in a project's own target
// folder, or a worktree inside it, is that project's (2026-12-11: Satoshi's Deep's test program in Jensen's Gold Rush's
// target folder was pinned on Evani.Dev).
export function projectOfProgram(exe: string, places: ProjectPlace[]): string | null {
  const file = (exe || '').trim().replace(/^"|"$/g, '')
  if (!/^[a-z]:[\\/]|^\\\\/i.test(file)) return null
  return projectOfFolder(path.win32.dirname(file), places)
}

// The project tag on its own (inherited from a project's session): proof, as its parent chain is.
export function attributeTag(o: Pick<OutsideFacts, 'project'>, ctx: Pick<OutsideContext, 'places'>): Attribution | null {
  return o.project && ctx.places.some((p) => p.id === o.project) ? { project: o.project, why: 'environment' } : null
}

// Its own facts, when its parent chain doesn't settle it: the project tag, then
// its program file's folder, then a project path in its command line, then its working folder.
export function attributeOwn(o: OutsideFacts, ctx: Pick<OutsideContext, 'places'>): Attribution {
  const tagged = attributeTag(o, ctx)
  if (tagged) return tagged
  const byExe = projectOfProgram(o.exe, ctx.places)
  if (byExe) return { project: byExe, why: 'program file' }
  const byCmd = projectInText(o.cmd, ctx.places)
  if (byCmd) return { project: byCmd, why: 'command line' }
  const byCwd = projectOfFolder(o.cwd, ctx.places)
  if (byCwd) return { project: byCwd, why: 'folder' }
  return { project: null, why: 'unknown' }
}
