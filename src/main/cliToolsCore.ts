// The program each AI works through: Claude Code (`claude`) for Claude, Codex
// (`codex`) for ChatGPT. First-time setup (src/main/firstRun.ts) finds each one a
// connected AI needs, installs it when it's missing, and checks it by running its
// version command. Windows only for now.
//
// How it installs: each vendor's own documented Windows installer, which needs no
// administrator rights and no Node.js, and adds nothing to Evani.App:
//   Claude Code  irm https://claude.ai/install.ps1 | iex
//                -> %USERPROFILE%\.local\bin\claude.exe
//   Codex        irm https://chatgpt.com/codex/install.ps1 | iex   (CODEX_NON_INTERACTIVE=1)
//                -> %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe
// Both download a signed or checksummed program from the vendor and put it in the
// user's own folders. Sign-ins never pass through here: they happen on the
// vendor's own page in the browser.
//
// Electron-free; running programs and the file system are passed in
// (tests/cliTools.test.mjs uses fakes).

import path from 'node:path'
import type { AiProvider, ToolStatus } from '../shared/firstRun'

export interface ToolSpec {
  provider: AiProvider
  name: string // what the user sees
  installUrl: string
  installEnv: Record<string, string>
  exe: string // its file name on Windows
}

export const TOOLS: Record<AiProvider, ToolSpec> = {
  claude: { provider: 'claude', name: 'Claude Code', installUrl: 'https://claude.ai/install.ps1', installEnv: {}, exe: 'claude.exe' },
  openai: { provider: 'openai', name: 'Codex', installUrl: 'https://chatgpt.com/codex/install.ps1', installEnv: { CODEX_NON_INTERACTIVE: '1' }, exe: 'codex.exe' }
}

// Where each vendor's installer puts its program (also looked for when it isn't on
// the PATH yet: a PATH the installer just changed only reaches programs started later).
export function installedLocations(provider: AiProvider, env: Record<string, string | undefined>): string[] {
  const home = env.USERPROFILE || env.HOME || ''
  const local = env.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '')
  if (provider === 'claude') return home ? [path.win32.join(home, '.local', 'bin', 'claude.exe')] : []
  return local ? [path.win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')] : []
}

// The folder to add to this process's PATH once a program is installed there.
export function binDirOf(file: string): string {
  return path.win32.dirname(file)
}

// The command that runs the vendor's installer: Windows PowerShell, no profile, no
// prompts, this one script allowed to run. Nothing else is passed through a shell.
export function installCommand(spec: ToolSpec, systemRoot?: string): { file: string; args: string[] } {
  const ps = systemRoot ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
  return {
    file: ps,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; irm ${spec.installUrl} | iex`]
  }
}

// "2.1.3 (Claude Code)", "codex-cli 0.46.0": the version number, or null.
export function parseVersion(output: string): string | null {
  const m = String(output ?? '').match(/\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/)
  return m ? m[1] : null
}

// An installer line worth showing while it runs (plain, short), or null.
export function installerLine(raw: string): string | null {
  const line = raw
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line || line.length < 3) return null
  // PowerShell's own error decoration and script positions aren't for people.
  if (/^(At line:|At .*:\d+ char:|\+ |CategoryInfo|FullyQualifiedErrorId|~~~)/i.test(line)) return null
  return line.length > 140 ? `${line.slice(0, 137)}…` : line
}

// What went wrong, in plain words, from the installer's output and exit code.
export function plainInstallError(spec: ToolSpec, output: string, code: number | null, timedOut = false): string {
  const o = String(output ?? '')
  if (timedOut) return `Installing ${spec.name} took too long and was stopped. Check your internet connection, then press Try again.`
  if (/supported-countries|not available in your region/i.test(o)) return `${spec.name} isn’t available in your country or region, so it can’t be installed here.`
  if (/(could not be resolved|No such host|remote name could not be resolved|Unable to connect|unable to connect|actively refused|timed out|Failed to get latest version|network|SSL connection|could not establish trust)/i.test(o))
    return `Couldn’t download ${spec.name}. Check your internet connection, then press Try again.`
  if (/(Checksum verification failed|digest|hash mismatch)/i.test(o)) return `The ${spec.name} download was damaged on the way, so it wasn’t installed. Press Try again.`
  if (/(running scripts is disabled|ExecutionPolicy|AuthorizationManager|not digitally signed)/i.test(o)) return `Windows blocked ${spec.name}’s installer (a script policy set on this computer). Ask whoever looks after this computer, or install ${spec.name} yourself, then press Try again.`
  if (/(not enough space|disk is full|There is not enough space)/i.test(o)) return `There isn’t enough free disk space to install ${spec.name}. Free some space, then press Try again.`
  if (/(Access( to the path .*)? is denied|UnauthorizedAccess|being used by another process)/i.test(o)) return `Windows wouldn’t let ${spec.name} be installed (a file is in use or protected). Close other programs, then press Try again.`
  if (/32-bit Windows/i.test(o)) return `${spec.name} needs 64-bit Windows.`
  // OpenAI's installer (Codex) downloads the new version, then won't switch an older install's own folder over to it.
  if (/(Refusing to replace (non-empty directory|non-junction reparse point|file) at|Cannot replace older standalone install)/i.test(o))
    return `${spec.name}’s installer downloaded the new version but couldn’t switch the older ${spec.name} folder over to it.`
  if (/(powershell(\.exe)?.*(not recognized|cannot find)|ENOENT)/i.test(o)) return `Windows PowerShell couldn’t be started, so ${spec.name} can’t be installed automatically.`
  return `${spec.name} couldn’t be installed${code !== null && code !== 0 ? ` (the installer stopped with code ${code})` : ''}. Press Try again.`
}

// ---- Finding, installing and checking, with the outside world passed in ----

export interface RunResult {
  code: number | null
  output: string // stdout and stderr together
  timedOut?: boolean
}

export interface ToolDeps {
  // The program, if it's on this computer (the user's setting, the PATH, the vendor's folder).
  find(provider: AiProvider): string | null
  // Run a program to the end (no shell). onLine: each line it prints, as it prints it.
  run(file: string, args: string[], opts: { env?: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void }): Promise<RunResult>
  // A program was just installed in this folder: later starts should find it.
  addToPath?(dir: string): void
  // Forget any cached "not found" for this provider.
  forget?(provider: AiProvider): void
  now(): number
  systemRoot?: string
}

export const VERSION_TIMEOUT_MS = 30_000
export const INSTALL_TIMEOUT_MS = 10 * 60_000

// Is the program there, and does it run? (Its version command answers with a version.)
export async function checkTool(d: ToolDeps, provider: AiProvider): Promise<ToolStatus> {
  d.forget?.(provider)
  const file = d.find(provider)
  if (!file) return { provider, phase: 'missing' }
  let r: RunResult
  try {
    r = await d.run(file, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS })
  } catch (e) {
    r = { code: null, output: (e as Error)?.message ?? String(e) }
  }
  const version = r.code === 0 ? parseVersion(r.output) : null
  if (version) return { provider, phase: 'ready', version, path: file }
  return { provider, phase: 'failed', path: file, error: `${TOOLS[provider].name} is on this computer but didn’t start${r.timedOut ? ' in time' : ''}. Press Try again to install it again.` }
}

// Install it with the vendor's installer, then check it runs. `update`: progress for the window.
export async function installTool(d: ToolDeps, provider: AiProvider, update: (s: ToolStatus) => void): Promise<ToolStatus> {
  const spec = TOOLS[provider]
  const startedAt = d.now()
  update({ provider, phase: 'installing', startedAt, line: `Downloading ${spec.name} from ${new URL(spec.installUrl).hostname}…` })
  const cmd = installCommand(spec, d.systemRoot)
  let r: RunResult
  try {
    r = await d.run(cmd.file, cmd.args, {
      env: spec.installEnv,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onLine: (raw) => {
        const line = installerLine(raw)
        if (line) update({ provider, phase: 'installing', startedAt, line })
      }
    })
  } catch (e) {
    r = { code: null, output: (e as Error)?.message ?? String(e) }
  }
  if (r.code !== 0 || r.timedOut) {
    const s: ToolStatus = { provider, phase: 'failed', error: plainInstallError(spec, r.output, r.code, r.timedOut) }
    update(s)
    return s
  }
  update({ provider, phase: 'verifying', startedAt, line: `Checking ${spec.name} runs…` })
  const found = d.find(provider)
  if (found) d.addToPath?.(binDirOf(found))
  const s = await checkTool(d, provider)
  const out: ToolStatus = s.phase === 'ready' ? s : { provider, phase: 'failed', error: s.phase === 'missing' ? `${spec.name}’s installer finished, but ${spec.name} isn’t where it should be. Press Try again.` : s.error }
  update(out)
  return out
}

// Check it; when it's missing (or doesn't run), install it. One call per provider at a time.
export async function ensureTool(d: ToolDeps, provider: AiProvider, update: (s: ToolStatus) => void): Promise<ToolStatus> {
  update({ provider, phase: 'checking' })
  const s = await checkTool(d, provider)
  if (s.phase === 'ready') {
    update(s)
    return s
  }
  return installTool(d, provider, update)
}
