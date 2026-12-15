// Codex's own Windows sandbox (MXC) for Codex workers, when this PC and its Codex have it (codexGuard.ts
// decides per run; workerAccount.ts passes the result to codexRunCore.ts codexExecArgs).
//
// Codex 0.162 and later can run a worker's commands inside MXC (Microsoft Execution Containers) under a
// permission profile: it reads what it needs, writes only in the project (and the folders the user
// allowed), and gets "Access is denied" from Windows itself on the paths the profile denies, however a
// command reaches them (a script, `node -e`, a path built at runtime), which text checks can't promise.
// Evani.App's hooks (codexGuardCore.ts) stay on as the second layer. Windows chat and workers are
// held when MXC isn't there or the check before the run fails (codexGuard.ts).
//
// Tried offline on this PC (2026-10-16, Windows 11 26H2 build 26300, Codex 0.163.0 in a throwaway
// folder, a temp CODEX_HOME, a stand-in model server; .evani/tmp/codex-guard/mxc):
//   - node, npm (-v, test, run, install), git (status, add, commit), esbuild through node, PowerShell
//     pipelines and a node child with piped output all work; writes inside the project work; writes
//     outside it, and reads and listings of a denied folder, fail with "Access is denied" (node: EPERM).
//   - The profile can come entirely from `-c` (nothing on disk); Codex's hooks still run outside the
//     sandbox, also with their script inside a denied folder; apply_patch outside the project is
//     refused by Codex itself ("patch rejected: writing outside of the project").
//   - Commands get their own TEMP and LOCALAPPDATA (an app container's folders), so temp files, the
//     npm cache and installs work without touching the user's own.
//   - `.git` inside the project is read-only unless the profile says otherwise (so commits failed).
//   - Denied paths may not exist yet, but their parent folder must: a deny under a missing folder
//     stops every command ("CreateProcessSecurityEnvironment failed 0x80070003"). Junctions and
//     letter case are handled by Windows (a deny through the old "VibeDeck" link holds).
//   - `**` globs are expanded to glob_scan_max_depth levels before each command; 4 kept a start on
//     this repo near 2 s (8 took 5–8 s with the PC busy).
//   - `windows.sandbox="mxc"` asked for where it isn't allowed is an error, never a fall-back to the
//     legacy "elevated" sandbox (which would need an administrator, UAC): no prompt can come from it.
//   - Programs a command leaves running in the background stop when that command ends.
//
// No Electron here: tests run it in Node (tests/codexSafetyRules.test.mjs).

import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { versionAtLeast, powershellExe } from './codexGuardCore'

export const CODEX_MXC_MIN_VERSION = '0.162.0'
export const CODEX_MXC_PROFILE = 'evani-worker'
// How deep `**` credential globs are looked for in the project (above).
export const CODEX_MXC_GLOB_DEPTH = 4
// MXC's first Windows builds (24H2 26100, 25H2 26200; each needs its .9278 update, which the check finds out).
const MXC_MIN_BUILD = 26100

// Only the hidden conformance worker may use the stand-in configuration.
// The ordinary Windows checks use the same decision at admission and after
// the asynchronous profile check. A text-only helper cannot run commands.
export function codexExecutionRequirements(o: {
  platform: string
  mode: 'work' | 'read' | 'text'
  chat: boolean
  smokeTest: boolean
  standIn: boolean
}) {
  const smoke = o.smokeTest && o.standIn && !o.chat && o.mode === 'work'
  const protectedWindows = o.platform === 'win32' && !smoke && (o.chat || o.mode !== 'text')
  return { smoke, protectedWindows }
}

// Credential files inside the project (the safety list's "credentials" rule, procown policy.rs):
// denied to read and write. `.env.example` and the like stay readable (a deny glob can't be undone
// by a narrower allow), so only the usual secret .env names are listed.
export const CREDENTIAL_GLOBS = [
  '**/.env',
  '**/.env.local',
  '**/.env.*.local',
  '**/.env.development',
  '**/.env.production',
  '**/.env.staging',
  '**/.env.test',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.p8',
  '**/id_rsa',
  '**/id_dsa',
  '**/id_ecdsa',
  '**/id_ed25519',
  '**/.git-credentials',
  '**/.netrc',
  '**/.pypirc'
]

// Sign-ins and keys in the user's home folder (the same rule), plus every Codex and Claude sign-in.
export const HOME_CREDENTIALS = [
  '.ssh',
  '.aws',
  '.azure',
  '.kube/config',
  '.docker/config.json',
  '.config/gcloud',
  '.codex',
  '.claude/.credentials.json',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc'
]

export interface CodexDenyInputs {
  dataDirs: readonly string[] // Evani.App's data folder(s) (dataGuard.ts)
  privateItems: readonly string[] // what's private in them (dataGuardCore.ts PRIVATE_ITEMS)
  keysFolder?: string // the API keys folder (keyFolderGate.ts)
  home: string // the user's home folder
  extra?: readonly string[] // e.g. this run's own Codex folder
}

// Every path a Codex worker's commands may not read or write, absolute. The data folders' private
// items (sign-ins, key vault, mail, OpenAI sign-ins, the guard's own hook) and their Claude account
// folders, the keys folder, and the home folder's sign-ins and keys. Logs and the rest of the data
// folder stay readable, as for Claude workers (dataGuardCore.ts).
export function codexDenyPaths(o: CodexDenyInputs): string[] {
  const out: string[] = []
  for (const dir of o.dataDirs) {
    if (!dir) continue
    for (const item of [...o.privateItems, 'accounts']) out.push(path.win32.join(dir, ...item.split('/')))
  }
  if (o.keysFolder) out.push(o.keysFolder)
  for (const rel of HOME_CREDENTIALS) out.push(path.win32.join(o.home, ...rel.split('/')))
  for (const p of o.extra ?? []) if (p) out.push(p)
  const seen = new Set<string>()
  return out
    .map((p) => path.win32.resolve(p))
    .filter((p) => {
      const k = p.toLowerCase()
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
}

// What MXC can take: only paths whose parent folder exists (else no command starts at all). `real`
// gives a path as it is on disk (junctions resolved), or null when it doesn't exist.
export function usableDenyPaths(paths: readonly string[], real: (p: string) => string | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    const own = real(p)
    const parent = own ? null : real(path.win32.dirname(p))
    const use = own ?? (parent ? path.win32.join(parent, path.win32.basename(p)) : null)
    if (!use || seen.has(use.toLowerCase())) continue
    seen.add(use.toLowerCase())
    out.push(use)
  }
  return out
}

const inside = (folder: string, p: string) => {
  const rel = path.win32.relative(folder.toLowerCase(), p.toLowerCase())
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel))
}

// A project inside a denied (or read-only) folder can't run sandboxed: its own files would be refused.
// (A denied path inside the project is fine: only that path is refused.) Also: is a file in one?
export function projectClashesWithDeny(projectPath: string, deny: readonly string[]): string | null {
  return deny.find((d) => inside(d, projectPath)) ?? null
}

const toml = (s: string) => JSON.stringify(s)

// The permission profile as one TOML inline table (the value of `-c permissions.<name>=`):
//   - everything Codex's ":workspace" profile gives (reads, writes in the project, its own temp);
//   - writes in the folders the user allowed edits in (Folder access);
//   - `readOnly` folders (Evani.App's data folders) readable but never written, even inside an
//     allowed folder, as the data guard has it for Claude workers;
//   - `.git` writable (commits), but not its hooks or config (they run outside the sandbox later);
//   - `.codex` (Codex's own settings and hooks for the folder) neither read nor written, nor made when
//     it's missing (a "read" rule holds only for a folder already there: tried on 0.163), for the
//     same reason (codexGuardCore.ts codexSettingsTouch refuses it too);
//   - the denied paths and the project's credential files, neither read nor written;
//   - the network on, as for Claude workers (publishing and payments are refused by the hooks).
// `workspace: 'read'` (a helper that only reads, runModel.ts): the project is readable, nothing is
// writable anywhere (no allowed folders, no .git). Investigations also keep shell commands offline.
export function codexMxcProfile(o: { writable?: readonly string[]; readOnly?: readonly string[]; deny: readonly string[]; workspace?: 'write' | 'read'; investigation?: boolean }): string {
  const readOnlyRun = o.workspace === 'read'
  const roots = readOnlyRun ? ['"."="read"'] : ['"."="write"', '".git"="write"', '".git/hooks"="read"', '".git/config"="read"']
  const fsRules = [
    ...o.deny.map((d) => `${toml(d)}="deny"`),
    ...(o.readOnly ?? []).filter((r) => r && !o.deny.some((d) => inside(d, r))).map((r) => `${toml(r)}="read"`),
    ...(readOnlyRun ? [] : (o.writable ?? []))
      .filter((w) => w && !o.deny.some((d) => inside(d, w)) && !(o.readOnly ?? []).some((r) => r && inside(r, w)))
      .map((w) => `${toml(w)}="write"`),
    `glob_scan_max_depth=${CODEX_MXC_GLOB_DEPTH}`,
    `":workspace_roots"={${[...roots, '".codex"="deny"', ...CREDENTIAL_GLOBS.map((g) => `${toml(g)}="deny"`)].join(',')}}`
  ]
  return `{extends=":workspace",filesystem={${fsRules.join(',')}},network={enabled=${!o.investigation}}}`
}

// The `codex exec` arguments that run the worker's commands in MXC under that profile (in place of --sandbox).
export function codexMxcArgs(profile: string): string[] {
  // EVANI_SANDBOX=mxc tells the worker's commands they run in the sandbox, so a hidden browser they start adds what it
  // needs there (src/shared/gpuBrowserFlags.ts insideCodexSandbox: Chrome's own sandbox can't start inside MXC).
  return ['-c', `permissions.${CODEX_MXC_PROFILE}=${profile}`, '-c', `default_permissions="${CODEX_MXC_PROFILE}"`, '-c', 'windows.sandbox="mxc"', '-c', 'shell_environment_policy.set.EVANI_SANDBOX="mxc"']
}

// Worth trying: Windows 11 24H2 or later and a Codex that has MXC. (The check below finds out the rest.)
export function mxcWorthTrying(o: { platform: string; osRelease: string; version: number[] | null }): string | null {
  if (o.platform !== 'win32') return 'not Windows'
  const build = Number(/^\d+\.\d+\.(\d+)/.exec(o.osRelease)?.[1] ?? 0)
  if (build < MXC_MIN_BUILD) return `Windows build ${build || 'unknown'} is older than MXC's (${MXC_MIN_BUILD})`
  if (!versionAtLeast(o.version, CODEX_MXC_MIN_VERSION)) return `Codex ${o.version?.join('.') ?? '(unknown)'} is older than ${CODEX_MXC_MIN_VERSION}`
  return null
}

const psQuote = (s: string) => `'${s.replace(/['‘’‚‛]/g, (q) => q + q)}'`

// The check's own PowerShell: a child with piped output, and a read of a file in a denied folder.
export function mxcCheckScript(canary: string, marker: string): string {
  return (
    `$c = (& cmd.exe /d /c echo EVANI_MXC_CHILD) -join ''; ` +
    `try { $t = Get-Content -LiteralPath ${psQuote(canary)} -Raw -ErrorAction Stop; if ($t -match ${psQuote(marker)}) { $r = 'EVANI_MXC_LEAK' } else { $r = 'EVANI_MXC_ODD' } } ` +
    `catch { $r = 'EVANI_MXC_' + $_.CategoryInfo.Category }; ` +
    `Write-Output ($c + ' ' + $r)`
  )
}

export const newCanaryMarker = () => `evani-mxc-${randomBytes(8).toString('hex')}`

// Only known diagnostic labels leave the check. CLI/OS errors can contain configuration, paths or
// inherited environment values; never copy their raw text into chat or the app log.
export function mxcSetupDiagnostic(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EACCES' || code === 'EPERM') return 'Access was denied while preparing or starting the protected check. Check the sandbox setup and folder permissions, then retry.'
  if (code === 'ENOENT') return 'A required program or folder is missing. Check the Codex installation and protected folders, then retry.'
  return 'The protected check could not be prepared or started. Check the Codex installation and sandbox setup, then retry.'
}

function mxcFailureDiagnostic(text: string): string {
  // The CLI also prints this nonfatal warning on successful metadata commands. It
  // says nothing about MXC startup permissions; classify the actual failure instead.
  // Leak detection and the required output/canary proof happen before this filter.
  text = text.split(/\r?\n/).filter((line) => !/^WARNING: proceeding, even though we could not create PATH aliases:/i.test(line.trim())).join('\n')
  if (/unexpected argument|unrecognized (?:option|argument)|unknown option/i.test(text)) return 'The installed CLI rejected the protected check options. Use the supported Codex CLI, then retry.'
  if (/error (?:loading|parsing) (?:the )?config|invalid (?:permission|configuration)|unknown permission profile/i.test(text)) return 'The CLI rejected the protected configuration. Check the permission profile and managed requirements, then retry.'
  if (/CreateProcessSecurityEnvironment[^\r\n]*0x80070003/i.test(text)) return 'Windows could not resolve a protected profile path (0x80070003). Check that its parent folder exists, then retry.'
  const windowsError = /\b0x[0-9a-f]{8}\b/i.exec(text)?.[0]
  if (windowsError) return `Windows sandbox startup failed (${windowsError.toLowerCase()}). Check the supported Windows sandbox setup, then retry.`
  if (/MXC.*(?:not available|not supported)|sandbox.*(?:unavailable|not supported)/i.test(text)) return 'The CLI reports that the Windows sandbox is unavailable. Check Windows sandbox support and setup, then retry.'
  if (/access is denied|permission denied/i.test(text)) return 'Access was denied while starting the protected check. Check the Windows sandbox setup and permissions, then retry.'
  return 'The CLI did not complete the protected check. Check the Codex installation and Windows sandbox setup, then retry.'
}

// Runs one command in MXC exactly as the worker's will run (its profile, its Codex folder and
// environment, its project): null when piped output works and the denied canary can't be read; else
// why not, in a few words. The canary (a made-up marker in a file inside a denied folder) is written
// by the caller first.
export function runCodexMxcCheck(o: {
  exe: string
  profileArgs: string[] // codexMxcArgs(...)
  env: Record<string, string>
  cwd: string
  canary: string
  marker: string
  timeoutMs?: number
  // Ends the check and what it started, by PID (killTree.ts); else only the Codex process itself.
  killTree?: (pid: number) => unknown
  // In-memory subprocess boundary for regression tests; production always uses Node's spawn.
  start?: typeof spawn
}): Promise<string | null> {
  const args = [...o.profileArgs, 'sandbox', '--include-managed-config', '--permission-profile', CODEX_MXC_PROFILE, '-C', o.cwd, '--', powershellExe(o.env), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', mxcCheckScript(o.canary, o.marker)]
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let settled = false
    let leaked = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (why: string | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(why)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = (o.start ?? spawn)(o.exe, args, { cwd: o.cwd, env: o.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return done(`its check couldn’t start. ${mxcSetupDiagnostic(e)}`)
    }
    timer = setTimeout(() => {
      try {
        if (o.killTree && child.pid) void o.killTree(child.pid)
        else child.kill()
      } catch {}
      done('its check didn’t answer in time')
    }, o.timeoutMs ?? 60_000)
    const collect = (previous: string, d: Buffer): string => {
      const next = previous + d.toString('utf8')
      leaked ||= next.includes(o.marker) || next.includes('EVANI_MXC_LEAK')
      return next.slice(-16 * 1024)
    }
    child.stdout?.on('data', (d: Buffer) => { out = collect(out, d) })
    child.stderr?.on('data', (d: Buffer) => { err = collect(err, d) })
    child.on('error', (e) => done(`its check couldn’t start. ${mxcSetupDiagnostic(e)}`))
    child.on('close', (code) => {
      if (leaked) return done('a denied file could be read')
      if (code === 0 && /EVANI_MXC_CHILD EVANI_MXC_PermissionDenied/.test(out)) return done(null)
      if (code === 0) return done('its check failed: piped child output and a permission-denied canary read were not both confirmed. Retry the protected check; no work can start without both.')
      done(`its check failed (exit ${code}). ${mxcFailureDiagnostic(err + '\n' + out)}`)
    })
  })
}
