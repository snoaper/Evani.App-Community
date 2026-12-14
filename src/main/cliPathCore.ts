// Finding Claude Code (`claude`) and Codex (`codex`) in the places their installers put them, and
// making them visible to new terminal windows (owner's brief, 2026-11-14: "When people install Evani
// for the first time, and they also install the CLI's for either Anthropic or OpenAI, sometimes they
// have to go and add the path as well. I think that's something that the Evani install should
// handle." When: "Only while Evani is being installed". A tool found that the computer can't see
// yet: "Fix it automatically and show a short note").
//
// What it does, once, at install time (src/main/cliPathSetup.ts runs it; docs/cli-path-setup.md):
//   1. Looks for each tool on the PATH and in its usual install folders (defaultLocations).
//   2. A tool that is on this computer but on no folder of the person's own or the computer's PATH:
//      its folder is added to the person's own PATH, at the end, and nothing else changes.
//        Windows  HKCU\Environment\Path (its REG_EXPAND_SZ / REG_SZ type kept, %VARS% kept as they
//                 are, never setx), then a WM_SETTINGCHANGE broadcast so new windows see it.
//        macOS    one guarded line at the end of the person's login-shell start-up file.
//   3. Says what happened in one plain note (setupNote); a failure is a note, never an error.
// Never the computer's own (machine) PATH, never an admin prompt, never removes, reorders or rewrites
// an entry; running it again adds nothing.
//
// Electron-free and pure: the file system, the registry and the profile files are passed in
// (tests/cliPath.test.mjs uses fakes and temporary home folders).

import path from 'node:path'
import { isDesktopAppCopy } from './cliOnlyCore'

export type CliTool = 'claude' | 'codex'
export const CLI_TOOLS: readonly CliTool[] = ['claude', 'codex']

// ---- The owner's three choices (cards of 2026-11-14), each one switch ----

// (a) The same tool in more than one place: the newest version (its --version), or the official
// installer's copy first. Either way the other order breaks ties.
export type CopyChoice = 'newest' | 'official-first'
// (b) On a Mac, which start-up file gets the line: the person's own login shell's only, or zsh's and bash's both.
export type MacProfiles = 'default-shell' | 'zsh-and-bash'
// (c) How the PATH edit was proven while it was built: only in Windows Sandbox and temporary home
// folders, never on the dev PC (the owner's card: "Only in a throwaway test box"). Not a run-time switch.
export const CLI_PATH_CHOICES: { copy: CopyChoice; macProfiles: MacProfiles } = { copy: 'newest', macProfiles: 'default-shell' }

// What people read: the tool by what it belongs to (no product names, no paths).
export const TOOL_WORDS: Record<CliTool, string> = { claude: 'Claude’s command tool', codex: 'ChatGPT’s command tool' }

type Env = Record<string, string | undefined>

export interface Where {
  platform: NodeJS.Platform | string
  env: Env
  home: string
}

export type Source = 'official' | 'path' | 'npm' | 'package-manager' | 'older-install'

export interface Candidate {
  file: string
  source: Source
}

const win = (w: Where) => w.platform === 'win32'
const join = (w: Where, ...p: string[]) => (win(w) ? path.win32.join(...p) : path.posix.join(...p))
const dirOf = (w: Where, f: string) => (win(w) ? path.win32.dirname(f) : path.posix.dirname(f))

// The program file names a folder may hold for a tool: on Windows the program and the npm/pnpm shims.
export function exeNames(tool: CliTool, platform: string): string[] {
  return platform === 'win32' ? [`${tool}.exe`, `${tool}.cmd`] : [tool]
}

// Where each tool's installers put it (the vendor's own installer first), whether or not it is on the PATH.
// Windows:
//   Claude Code  %USERPROFILE%\.local\bin\claude.exe              (claude.ai/install.ps1, the native installer)
//                %USERPROFILE%\.claude\local\claude.cmd           (the older "local" install)
//   Codex        %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe (chatgpt.com/codex/install.ps1)
//   both         the npm global prefix (npm_config_prefix, else %APPDATA%\npm), pnpm (PNPM_HOME, else
//                %LOCALAPPDATA%\pnpm), nvm-windows (NVM_SYMLINK), Volta, Bun, Scoop, WinGet's Links folder
// macOS:
//   Claude Code  ~/.local/bin/claude (native installer), ~/.claude/local/claude (older local install)
//   Codex        ~/.local/bin/codex (the standalone installer), Homebrew (brew install --cask codex)
//   both         Homebrew (/opt/homebrew/bin, /usr/local/bin), the npm prefix (npm_config_prefix/bin,
//                ~/.npm-global/bin), nvm (NVM_BIN, ~/.nvm/versions/node/*/bin), pnpm (PNPM_HOME,
//                ~/Library/pnpm), Volta, Bun
// `listDir` (optional) lists a folder's entries, for nvm's one-folder-per-Node-version layout.
export function defaultLocations(tool: CliTool, w: Where, listDir?: (dir: string) => string[]): Candidate[] {
  const out: Candidate[] = []
  const add = (dir: string | undefined, source: Source) => {
    if (!dir) return
    for (const n of exeNames(tool, String(w.platform))) out.push({ file: join(w, dir, n), source })
  }
  const e = w.env
  const home = w.home
  const prefix = e.npm_config_prefix || e.NPM_CONFIG_PREFIX
  if (win(w)) {
    const local = e.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '')
    const roaming = e.APPDATA || (home ? path.win32.join(home, 'AppData', 'Roaming') : '')
    if (tool === 'claude') {
      if (home) add(path.win32.join(home, '.local', 'bin'), 'official')
    } else if (local) add(path.win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'), 'official')
    // npm on Windows puts its shims in the prefix folder itself.
    add(prefix, 'npm')
    if (roaming) add(path.win32.join(roaming, 'npm'), 'npm')
    add(e.PNPM_HOME || (local ? path.win32.join(local, 'pnpm') : ''), 'npm')
    add(e.NVM_SYMLINK, 'npm')
    add(e.VOLTA_HOME ? path.win32.join(e.VOLTA_HOME, 'bin') : local ? path.win32.join(local, 'Volta', 'bin') : '', 'package-manager')
    if (home) add(path.win32.join(home, '.bun', 'bin'), 'package-manager')
    add(e.SCOOP ? path.win32.join(e.SCOOP, 'shims') : home ? path.win32.join(home, 'scoop', 'shims') : '', 'package-manager')
    if (local) add(path.win32.join(local, 'Microsoft', 'WinGet', 'Links'), 'package-manager')
    if (tool === 'claude' && home) add(path.win32.join(home, '.claude', 'local'), 'older-install')
  } else {
    if (home) add(path.posix.join(home, '.local', 'bin'), 'official')
    // Homebrew is how OpenAI documents Codex on a Mac; for Claude Code it is one more package manager.
    const brew: Source = tool === 'codex' ? 'official' : 'package-manager'
    add('/opt/homebrew/bin', brew)
    add('/usr/local/bin', brew)
    if (prefix) add(path.posix.join(prefix, 'bin'), 'npm')
    if (home) add(path.posix.join(home, '.npm-global', 'bin'), 'npm')
    add(e.NVM_BIN, 'npm')
    if (home && listDir) {
      const nvm = path.posix.join(home, '.nvm', 'versions', 'node')
      let versions: string[] = []
      try {
        versions = listDir(nvm)
      } catch {
        versions = []
      }
      // Newest Node first (v22.1.0 before v20.11.1).
      for (const v of [...versions].sort(compareNodeDirs)) add(path.posix.join(nvm, v, 'bin'), 'npm')
    }
    add(e.PNPM_HOME || (home ? path.posix.join(home, 'Library', 'pnpm') : ''), 'npm')
    add(e.VOLTA_HOME ? path.posix.join(e.VOLTA_HOME, 'bin') : home ? path.posix.join(home, '.volta', 'bin') : '', 'package-manager')
    if (home) add(path.posix.join(home, '.bun', 'bin'), 'package-manager')
    if (tool === 'claude' && home) add(path.posix.join(home, '.claude', 'local'), 'older-install')
  }
  return out
}

function compareNodeDirs(a: string, b: string): number {
  return compareVersions(parseVersionNumbers(b), parseVersionNumbers(a))
}

// "2.1.40 (Claude Code)", "codex-cli 0.52.0", "v22.1.0" -> [2, 1, 40]; null when there's none.
export function parseVersionNumbers(text: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

// Positive when a is newer than b. A version that can't be read is older than any that can.
export function compareVersions(a: number[] | null | undefined, b: number[] | null | undefined): number {
  if (!a || !b) return a ? 1 : b ? -1 : 0
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

// ---- PATH entries: the same folder, written any way ----

// %NAME% expanded from env (Windows names ignore case); an unknown name stays as written.
// The environment's names are lower-cased only for a string that has a %NAME% at all (21 Nov 2026,
// scripts/load-stall-check.mjs: the lookup of Claude Code rebuilt this map for every PATH entry compared with every
// install folder, thousands of copies of the whole environment, a 3 s stall of the main thread).
export function expandWinVars(s: string, env: Env): string {
  const text = String(s)
  if (!/%[^%;]+%/.test(text)) return text
  const lower = new Map(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]))
  return text.replace(/%([^%;]+)%/g, (all, name: string) => lower.get(name.toLowerCase()) ?? all)
}

// One folder, as a PATH entry is compared: quotes and a trailing slash off, %VARS% expanded and case
// ignored on Windows; $HOME and ~ expanded on a Mac.
export function normalDir(entry: string, platform: string, env: Env = {}): string {
  let s = String(entry ?? '').trim().replace(/^"+|"+$/g, '')
  if (platform === 'win32') {
    s = expandWinVars(s, env).replace(/\//g, '\\')
    while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1)
    return s.toLowerCase()
  }
  const home = env.HOME ?? ''
  if (home) s = s.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home)
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

export function splitPath(value: string, platform: string): string[] {
  return String(value ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .filter((x) => x.trim() !== '')
}

export function pathHas(value: string, dir: string, platform: string, env: Env = {}): boolean {
  const want = normalDir(dir, platform, env)
  return !!want && splitPath(value, platform).some((e) => normalDir(e, platform, env) === want)
}

// `dir` added at the end of a PATH value, unless it is already there (any spelling). Every existing
// entry stays exactly as written and in its order, empty ones and a trailing separator included.
export function appendToPath(value: string, dir: string, platform: string, env: Env = {}): { value: string; changed: boolean } {
  const v = String(value ?? '')
  if (pathHas(v, dir, platform, env)) return { value: v, changed: false }
  const sep = platform === 'win32' ? ';' : ':'
  if (v === '') return { value: dir, changed: true }
  return { value: v.endsWith(sep) ? `${v}${dir}` : `${v}${sep}${dir}`, changed: true }
}

// ---- Finding a tool ----

export interface LocateDeps extends Where {
  exists(file: string): boolean
  // The PATH to look along (left out: env.PATH / env.Path).
  path?: string
  listDir?(dir: string): string[]
  realpath?(file: string): string
  // Each candidate's version: known, null (can't be read) or undefined (not known yet: the order stands).
  version?(file: string): number[] | null | undefined
  choice?: CopyChoice
}

export interface Located {
  tool: CliTool
  file: string
  dir: string // the folder a terminal needs on its PATH
  source: Source
}

const SOURCE_ORDER: Source[] = ['official', 'path', 'npm', 'package-manager', 'older-install']

// Every copy of a tool on this computer, best first by the order: the vendor's installer, then the
// PATH, then the npm folders and other package managers. Never a desktop app's copy (cliOnlyCore.ts).
export function allCopies(tool: CliTool, d: LocateDeps): Located[] {
  const platform = String(d.platform)
  const seen = new Set<string>()
  const out: Located[] = []
  const take = (file: string, source: Source) => {
    const key = normalDir(file, platform, d.env)
    if (seen.has(key)) return
    let there = false
    try {
      there = d.exists(file)
    } catch {
      there = false
    }
    if (!there) return
    if (isDesktopAppCopy(file, { env: d.env, platform: d.platform as NodeJS.Platform, ...(d.realpath ? { realpath: d.realpath } : {}) })) return
    seen.add(key)
    out.push({ tool, file, dir: dirOf(d, file), source })
  }
  const defaults = defaultLocations(tool, d, d.listDir)
  const onPath = splitPath(d.path ?? d.env.PATH ?? d.env.Path ?? '', platform).flatMap((dir) => exeNames(tool, platform).map((n) => join(d, dir.trim().replace(/^"+|"+$/g, ''), n)))
  // Each install folder's spelling worked out once, not once per PATH entry compared with it.
  const firstSource = new Map<string, Source>()
  for (const c of defaults) { const k = normalDir(c.file, platform, d.env); if (!firstSource.has(k)) firstSource.set(k, c.source) }
  for (const c of defaults.filter((c) => c.source === 'official')) take(c.file, c.source)
  for (const f of onPath) take(f, firstSource.get(normalDir(f, platform, d.env)) === 'official' ? 'official' : 'path')
  for (const c of defaults.filter((c) => c.source !== 'official')) take(c.file, c.source)
  return out.sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source))
}

// The copy Evani.App uses (choice a): the newest version, ties and unknowns in the order above; or the
// official installer's copy first.
export function locateCli(tool: CliTool, d: LocateDeps): Located | null {
  const copies = allCopies(tool, d)
  if (copies.length < 2) return copies[0] ?? null
  const choice = d.choice ?? CLI_PATH_CHOICES.copy
  if (choice === 'official-first' || !d.version) return copies[0]
  const versions = new Map<string, number[] | null>()
  for (const c of copies) {
    let v: number[] | null | undefined
    try {
      v = d.version(c.file)
    } catch {
      v = null
    }
    // Some version still being read: keep the order for now (comparing half the answers would flip later).
    if (v === undefined) return copies[0]
    versions.set(c.file, v)
  }
  return [...copies].sort((a, b) => compareVersions(versions.get(b.file), versions.get(a.file)))[0]
}

// Can a new terminal find the tool: is any folder on this PATH holding one of its programs?
export function visibleOn(tool: CliTool, pathValue: string, d: Pick<LocateDeps, 'platform' | 'env' | 'exists'>): boolean {
  const platform = String(d.platform)
  return splitPath(pathValue, platform).some((entry) => {
    const dir = platform === 'win32' ? expandWinVars(entry.trim().replace(/^"+|"+$/g, ''), d.env) : normalDir(entry, platform, d.env)
    return exeNames(tool, platform).some((n) => {
      try {
        return d.exists(platform === 'win32' ? path.win32.join(dir, n) : path.posix.join(dir, n))
      } catch {
        return false
      }
    })
  })
}

// ---- Windows: the person's own PATH in the registry ----

export type RegKind = 'REG_SZ' | 'REG_EXPAND_SZ'

export interface WinRegistry {
  // HKCU\Environment\Path as stored (unexpanded), and its type; null when there is none.
  readUserPath(): Promise<{ value: string; kind: RegKind } | null>
  // HKLM's Path, expanded (read only, to know what every window already sees).
  readMachinePath(): Promise<string>
  // Write HKCU\Environment\Path with this type, only if it still reads `expect` (null: still missing).
  writeUserPath(value: string, kind: RegKind, expect: string | null): Promise<void>
  // Tell running programs (Explorer, so new terminals) that the environment changed.
  broadcast(): Promise<void>
}

// Windows' longest environment value.
export const MAX_WIN_PATH = 32_767

// ---- macOS: the login shell's start-up file ----

export interface MacStartup {
  // The login shell's PATH (as a new terminal gets it).
  loginPath(): Promise<string>
  read(file: string): string | null // null: no such file
  append(file: string, text: string): void // makes the file (and its folder) if missing
  exists(file: string): boolean
}

export const PROFILE_MARK = '# Added by Evani.App'

type ShellKind = 'zsh' | 'bash' | 'fish' | 'sh'
export function shellKind(shell: string | undefined): ShellKind {
  const b = path.posix.basename(String(shell ?? '')).toLowerCase()
  return b === 'zsh' || b === 'bash' || b === 'fish' ? b : b ? 'sh' : 'zsh' // macOS's default since 10.15
}

// The start-up files that get the line (choice b). zsh: ~/.zprofile (read by every login shell, as
// Terminal opens them, and by Evani.App's own fixPathOnMac). bash: the first of ~/.bash_profile,
// ~/.bash_login, ~/.profile that exists (bash reads only that one; making a new .bash_profile would hide
// an existing .profile), else a new ~/.bash_profile. fish: its own conf.d file. Others: ~/.profile.
export function macProfileFiles(shell: string | undefined, home: string, choice: MacProfiles, exists: (f: string) => boolean): string[] {
  const j = (...p: string[]) => path.posix.join(home, ...p)
  const bash = () => [j('.bash_profile'), j('.bash_login'), j('.profile')].find((f) => exists(f)) ?? j('.bash_profile')
  const one = (k: ShellKind): string => (k === 'zsh' ? j('.zprofile') : k === 'bash' ? bash() : k === 'fish' ? j('.config', 'fish', 'conf.d', 'evani-path.fish') : j('.profile'))
  const kind = shellKind(shell)
  const files = choice === 'zsh-and-bash' ? [one(kind), one('zsh'), one('bash')] : [one(kind)]
  return [...new Set(files)]
}

// A shell double-quoted string's inside.
const dq = (s: string) => s.replace(/[\\"$`]/g, (c) => `\\${c}`)
const sq = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

// The lines that add `dir` at the end of the PATH, once, however often the file is read.
export function profileLines(dir: string, tool: CliTool, fish: boolean): string {
  const why = `${PROFILE_MARK}: ${tool === 'claude' ? 'Claude Code' : 'Codex'} in new terminal windows`
  if (fish) return `${why}\nif not contains -- '${sq(dir)}' $PATH; set -gx PATH $PATH '${sq(dir)}'; end\n`
  return `${why}\ncase ":$PATH:" in *":${dq(dir)}:"*) ;; *) export PATH="$PATH:${dq(dir)}" ;; esac\n`
}

// Does a start-up file already put `dir` on the PATH (Evani's line, or the person's own mention of it)?
export function profileMentions(text: string, dir: string, home: string): boolean {
  const t = String(text ?? '')
  const forms = [dir, dq(dir)]
  if (home && (dir === home || dir.startsWith(`${home}/`))) {
    const rest = dir.slice(home.length)
    forms.push(`$HOME${rest}`, `\${HOME}${rest}`, `~${rest}`)
  }
  return t.split(/\r?\n/).some((line) => !/^\s*#/.test(line) && /PATH|fish_add_path/.test(line) && forms.some((f) => line.includes(f)))
}

// ---- The whole step ----

export type ToolState = 'not-found' | 'already-visible' | 'made-visible' | 'failed'

export interface ToolOutcome {
  tool: CliTool
  state: ToolState
  file?: string
  dir?: string
  error?: string
}

export interface SetupResult {
  tools: ToolOutcome[]
  changed: boolean // the person's PATH or a start-up file was changed
  note: string | null // the short note to show; null: nothing to say
  // For the record: what was changed where (never shown to people).
  wrote: string[]
}

export interface SetupDeps extends LocateDeps {
  macProfiles?: MacProfiles
  win?: WinRegistry
  mac?: MacStartup
  log?(line: string): void
}

function errText(e: unknown): string {
  return (e as Error)?.message ?? String(e)
}

// Find both tools; for each one on this computer that a new terminal can't find, add its folder to the
// person's own PATH. Never throws: whatever goes wrong becomes that tool's 'failed'.
export async function setUpCliPaths(d: SetupDeps): Promise<SetupResult> {
  const platform = String(d.platform)
  const log = d.log ?? (() => {})
  const outcomes: ToolOutcome[] = []
  const found: Located[] = []
  for (const tool of CLI_TOOLS) {
    let at: Located | null = null
    try {
      at = locateCli(tool, d)
    } catch (e) {
      outcomes.push({ tool, state: 'failed', error: errText(e) })
      continue
    }
    if (!at) outcomes.push({ tool, state: 'not-found' })
    else found.push(at)
  }
  const wrote: string[] = []
  if (found.length === 0) return finish(outcomes, wrote, log)
  if (platform === 'win32') await onWindows(d, found, outcomes, wrote, log)
  else if (platform === 'darwin') await onMac(d, found, outcomes, wrote, log)
  else for (const f of found) outcomes.push({ tool: f.tool, state: 'already-visible', file: f.file, dir: f.dir })
  return finish(outcomes, wrote, log)
}

function finish(outcomes: ToolOutcome[], wrote: string[], log: (l: string) => void): SetupResult {
  const tools = CLI_TOOLS.map((t) => outcomes.find((o) => o.tool === t)!).filter(Boolean)
  for (const o of tools) log(`${o.tool}: ${o.state}${o.dir ? ` (${o.dir})` : ''}${o.error ? `: ${o.error}` : ''}`)
  return { tools, changed: wrote.length > 0, note: setupNote(tools), wrote }
}

async function onWindows(d: SetupDeps, found: Located[], outcomes: ToolOutcome[], wrote: string[], log: (l: string) => void): Promise<void> {
  const reg = d.win
  if (!reg) {
    for (const f of found) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: 'no registry access' })
    return
  }
  let user: { value: string; kind: RegKind } | null
  let machine: string
  try {
    user = await reg.readUserPath()
    machine = await reg.readMachinePath()
  } catch (e) {
    for (const f of found) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: `couldn’t read the PATH: ${errText(e)}` })
    return
  }
  const seen = `${machine};${expandWinVars(user?.value ?? '', d.env)}`
  let value = user?.value ?? ''
  const adding: Located[] = []
  for (const f of found) {
    if (visibleOn(f.tool, seen, d)) outcomes.push({ tool: f.tool, state: 'already-visible', file: f.file, dir: f.dir })
    else {
      const next = appendToPath(value, f.dir, 'win32', d.env)
      value = next.value
      adding.push(f)
    }
  }
  if (adding.length === 0) return
  if (value === (user?.value ?? '')) {
    // Its folder is on the PATH already, yet no program there: nothing an append can fix.
    for (const f of adding) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: 'its folder is already on the PATH' })
    return
  }
  if (value.length > MAX_WIN_PATH) {
    for (const f of adding) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: 'the PATH would be too long' })
    return
  }
  try {
    // A missing Path is made as REG_EXPAND_SZ (as Windows makes it); an existing one keeps its type.
    await reg.writeUserPath(value, user?.kind ?? 'REG_EXPAND_SZ', user ? user.value : null)
  } catch (e) {
    for (const f of adding) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: errText(e) })
    return
  }
  wrote.push('HKCU\\Environment\\Path')
  for (const f of adding) outcomes.push({ tool: f.tool, state: 'made-visible', file: f.file, dir: f.dir })
  try {
    await reg.broadcast()
  } catch (e) {
    // The value is saved; windows opened after the next sign-in see it even without the broadcast.
    log(`broadcast failed: ${errText(e)}`)
  }
}

async function onMac(d: SetupDeps, found: Located[], outcomes: ToolOutcome[], wrote: string[], log: (l: string) => void): Promise<void> {
  const mac = d.mac
  if (!mac) {
    for (const f of found) outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: 'no profile access' })
    return
  }
  let login = ''
  try {
    login = await mac.loginPath()
  } catch (e) {
    log(`couldn’t ask the login shell for its PATH: ${errText(e)}`)
  }
  const files = macProfileFiles(d.env.SHELL, d.home, d.macProfiles ?? CLI_PATH_CHOICES.macProfiles, (f) => mac.exists(f))
  const addedNow = new Set<string>() // folders this run added (Claude Code and Codex can share ~/.local/bin)
  for (const f of found) {
    if (visibleOn(f.tool, login, d)) {
      outcomes.push({ tool: f.tool, state: 'already-visible', file: f.file, dir: f.dir })
      continue
    }
    if (addedNow.has(f.dir)) {
      outcomes.push({ tool: f.tool, state: 'made-visible', file: f.file, dir: f.dir })
      continue
    }
    try {
      let any = false
      for (const file of files) {
        const text = mac.read(file) ?? ''
        if (profileMentions(text, f.dir, d.home)) continue
        const lines = profileLines(f.dir, f.tool, file.endsWith('.fish'))
        mac.append(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${text === '' ? '' : '\n'}${lines}`)
        if (!wrote.includes(file)) wrote.push(file)
        any = true
      }
      if (any) addedNow.add(f.dir)
      // Already in every file (this or an earlier run, or the person's own line) but not in the login
      // PATH: the file is one that shell doesn't read at login; count it as seen, change nothing.
      outcomes.push({ tool: f.tool, state: any ? 'made-visible' : 'already-visible', file: f.file, dir: f.dir })
    } catch (e) {
      outcomes.push({ tool: f.tool, state: 'failed', file: f.file, dir: f.dir, error: errText(e) })
    }
  }
}

// The short note people see (no paths, no jargon), or null when there is nothing to tell.
export function setupNote(tools: ToolOutcome[]): string | null {
  const names = (ts: ToolOutcome[]) => ts.map((t) => TOOL_WORDS[t.tool]).join(' and ')
  const made = tools.filter((t) => t.state === 'made-visible')
  const failed = tools.filter((t) => t.state === 'failed' && t.file)
  const parts: string[] = []
  if (made.length) parts.push(`Evani found ${names(made)} and made ${made.length > 1 ? 'them' : 'it'} available everywhere on this computer. Open a new terminal window to use ${made.length > 1 ? 'them' : 'it'} there.`)
  if (failed.length) parts.push(`Evani found ${names(failed)} but couldn’t make ${failed.length > 1 ? 'them' : 'it'} available everywhere on this computer. Evani itself can still use ${failed.length > 1 ? 'them' : 'it'}.`)
  return parts.length ? parts.join(' ') : null
}
