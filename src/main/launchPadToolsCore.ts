// The only programs the release grant's own steps run (ASK-26; the fourth Launch Pad review's MF1 and S2): Git for
// Windows and Node.js from their machine-wide install folders, with their signatures checked, in a clean environment.
// Electron-free: tests/launchPadReview4.test.mjs.
//
//   Where    from the machine's own registry (HKLM, which only an administrator can change): Git for Windows'
//            InstallPath and Node.js's InstallPath, each inside the machine's Program Files folder (also read from
//            HKLM). Never from PATH, the user's folders or anything a helper can write: so a file named gh.exe, git.exe or
//            node.exe planted earlier on a path is never picked up.
//   Checked  each program's Authenticode signature, by Windows itself, against its maker: Git's programs (git, sh,
//            bash, git-remote-https) by Johannes Schindelin, Git Credential Manager by Microsoft Corporation, node by the
//            OpenJS Foundation. Git's small Unix tools (env, tail, head) are unsigned in every Git for Windows release:
//            they are trusted for sitting in that same administrator-only folder. One hidden Windows PowerShell does the
//            reading (its own module loaded by full path, no profile, a clean environment), never a module on a path.
//   Clean    the environment those programs get is built from nothing (cleanSystemEnv): only Windows' own variables,
//            from Evani.App's own process, and a PATH of the trusted folders. Nothing that changes how git, node, npm,
//            .NET or the sign-in manager run (GIT_*, NODE_OPTIONS, npm_config_*, COR_PROFILER, GCM_*, proxies) gets in.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export interface TrustedTools {
  gitRoot: string // Git for Windows' install folder (forward slashes)
  git: string // <Git>/mingw64/bin/git.exe
  credentialManager: string // <Git>/mingw64/bin/git-credential-manager.exe
  env: string // <Git>/usr/bin/env.exe (runs a release command with an emptied environment)
  tail: string // <Git>/usr/bin/tail.exe
  head: string // <Git>/usr/bin/head.exe
  nodeRoot: string // Node.js's install folder
  node: string // <Node>/node.exe
  systemRoot: string // Windows' folder
  // Each file's size and time when it was checked: a change means it has to be checked again.
  stamps: Record<string, string>
}

/** Who must have signed each program (the certificate's common name). */
export const SIGNERS = { git: 'Johannes Schindelin', credentialManager: 'Microsoft Corporation', node: 'OpenJS Foundation' } as const

// The files checked, relative to their install folder: [file, signer or null (unsigned, trusted by its folder)].
export const GIT_FILES: readonly (readonly [string, string | null])[] = [
  ['mingw64/bin/git.exe', SIGNERS.git],
  ['mingw64/libexec/git-core/git-remote-https.exe', SIGNERS.git],
  ['usr/bin/sh.exe', SIGNERS.git],
  ['usr/bin/bash.exe', SIGNERS.git],
  ['mingw64/bin/git-credential-manager.exe', SIGNERS.credentialManager],
  ['usr/bin/env.exe', null],
  ['usr/bin/tail.exe', null],
  ['usr/bin/head.exe', null]
]
export const NODE_FILES: readonly (readonly [string, string | null])[] = [['node.exe', SIGNERS.node]]

/** What the one PowerShell read says: the folders from HKLM and each file's signature. */
export interface ToolsReport {
  programFiles: string
  gitRoot: string
  nodeRoot: string
  files: Record<string, { status: string; signer: string }> // keyed by the full path as PowerShell gave it, lower case
}

const fwd = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
const key = (p: string): string => fwd(p).toLowerCase()
const inside = (p: string, top: string): boolean => key(p).startsWith(`${key(top)}/`)

/** Windows' folder from Evani.App's own environment, only in its plain shape (X:\Windows); else C:\Windows. */
export function systemRootOf(env: NodeJS.ProcessEnv = process.env): string {
  const s = String(env.SystemRoot ?? env.SYSTEMROOT ?? '')
  return /^[A-Za-z]:\\Windows$/i.test(s) ? s : 'C:\\Windows'
}

/** The trusted programs from a report, or why not (pure: tests feed it made-up reports). */
export function toolsFromReport(r: ToolsReport | null, systemRoot: string, stamp: (file: string) => string | null = fileStamp): TrustedTools | { why: string } {
  if (!r) return { why: 'Windows couldn’t say where Git and Node are installed' }
  const pf = fwd(r.programFiles ?? '')
  if (!/^[A-Za-z]:\/[^/]/.test(pf)) return { why: 'Windows didn’t name its Program Files folder' }
  const gitRoot = fwd(r.gitRoot ?? '')
  const nodeRoot = fwd(r.nodeRoot ?? '')
  if (!gitRoot || !inside(gitRoot, pf)) return { why: 'Git for Windows isn’t installed for the whole machine (in Program Files), so the release’s own steps can’t use it' }
  if (!nodeRoot || !inside(nodeRoot, pf)) return { why: 'Node.js isn’t installed for the whole machine (in Program Files), so the release’s own steps can’t use it' }
  const stamps: Record<string, string> = {}
  const check = (root: string, files: readonly (readonly [string, string | null])[]): string | null => {
    for (const [rel, signer] of files) {
      const file = `${root}/${rel}`
      const s = stamp(file)
      if (!s) return `${file} isn’t there`
      if (signer) {
        const sig = r.files?.[key(file)]
        if (!sig || sig.status !== 'Valid') return `${file} has no valid signature (${sig?.status ?? 'not checked'})`
        if (sig.signer !== signer) return `${file} is signed by ${sig.signer || 'nobody'}, not ${signer}`
      }
      stamps[file] = s
    }
    return null
  }
  const bad = check(gitRoot, GIT_FILES) ?? check(nodeRoot, NODE_FILES)
  if (bad) return { why: `Evani.App couldn’t trust the release’s programs: ${bad}` }
  return {
    gitRoot,
    git: `${gitRoot}/mingw64/bin/git.exe`,
    credentialManager: `${gitRoot}/mingw64/bin/git-credential-manager.exe`,
    env: `${gitRoot}/usr/bin/env.exe`,
    tail: `${gitRoot}/usr/bin/tail.exe`,
    head: `${gitRoot}/usr/bin/head.exe`,
    nodeRoot,
    node: `${nodeRoot}/node.exe`,
    systemRoot: fwd(systemRoot),
    stamps
  }
}

/** A file's size and change time (null: not a plain file). */
export function fileStamp(file: string): string | null {
  try {
    const st = fs.lstatSync(file)
    return st.isFile() ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null
  } catch {
    return null
  }
}

/** Whether every checked file is still the one that was checked (same size and times). */
export function toolsUnchanged(t: TrustedTools, stamp: (file: string) => string | null = fileStamp): boolean {
  return Object.entries(t.stamps).every(([file, s]) => stamp(file) === s)
}

// Windows' own variables a program may need (values from Evani.App's own process, never the helper's shell).
const SYSTEM_VARS = ['SystemRoot', 'windir', 'SystemDrive', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramW6432', 'ALLUSERSPROFILE', 'PUBLIC', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'TEMP', 'TMP']

/**
 * An environment built from nothing: Windows' own variables from `base` (Evani.App's own) and PATH set to `pathDirs`
 * only. Nothing else gets in (see the top of this file).
 */
export function cleanSystemEnv(base: NodeJS.ProcessEnv, pathDirs: readonly string[], systemRoot = systemRootOf(base)): NodeJS.ProcessEnv {
  const lower = new Map(Object.entries(base).map(([k, v]) => [k.toLowerCase(), v]))
  const env: NodeJS.ProcessEnv = {}
  for (const name of SYSTEM_VARS) {
    const v = lower.get(name.toLowerCase())
    if (typeof v === 'string' && v && !/[\r\n\0]/.test(v)) env[name] = v
  }
  env.SystemRoot = systemRoot
  env.windir = systemRoot
  env.ComSpec = `${systemRoot}\\System32\\cmd.exe`
  env.PATHEXT = '.COM;.EXE;.BAT;.CMD'
  env.PATH = pathDirs.map((d) => d.replace(/\//g, '\\')).join(';')
  return env
}

/** Windows' own program folders (System32 first). */
export const systemDirs = (systemRoot: string): string[] => [`${systemRoot}\\System32`, systemRoot, `${systemRoot}\\System32\\Wbem`]

// The one PowerShell read (see the top of this file): the folders from HKLM, then each file's signature. Plain lines out,
// no cmdlet from a module on a path (Get-AuthenticodeSignature comes from its module, loaded by full path from $PSHOME).
const READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1'))
$lm = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
function val($k, $n) { $s = $lm.OpenSubKey($k); if ($s) { [string]$s.GetValue($n) } else { '' } }
$pf = val 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion' 'ProgramFilesDir'
$git = (val 'SOFTWARE\\GitForWindows' 'InstallPath').TrimEnd('\\')
$node = (val 'SOFTWARE\\Node.js' 'InstallPath').TrimEnd('\\')
[Console]::Out.WriteLine("pf\`t$pf")
[Console]::Out.WriteLine("git\`t$git")
[Console]::Out.WriteLine("node\`t$node")
$files = @(${GIT_FILES.filter(([, s]) => s).map(([f]) => `[IO.Path]::Combine($git, '${f.split('/').join('\\')}')`).join(', ')}, ${NODE_FILES.map(([f]) => `[IO.Path]::Combine($node, '${f}')`).join(', ')})
foreach ($f in $files) {
  if (-not $git -or -not $node -or -not [IO.File]::Exists($f)) { continue }
  $s = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $f
  $who = ''
  if ($s.SignerCertificate) { $who = $s.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) }
  [Console]::Out.WriteLine("file\`t$f\`t$($s.Status)\`t$who")
}
`

/** The report from PowerShell's plain lines (pure). */
export function parseToolsReport(text: string): ToolsReport | null {
  const r: ToolsReport = { programFiles: '', gitRoot: '', nodeRoot: '', files: {} }
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.split('\t')
    if (parts[0] === 'pf') r.programFiles = parts[1] ?? ''
    else if (parts[0] === 'git') r.gitRoot = parts[1] ?? ''
    else if (parts[0] === 'node') r.nodeRoot = parts[1] ?? ''
    else if (parts[0] === 'file' && parts.length >= 4) r.files[key(parts[1])] = { status: parts[2], signer: parts[3] }
  }
  return r.programFiles ? r : null
}

/**
 * Finds Git and Node as above and checks them (one hidden PowerShell, a few seconds). Never throws: a reason when they
 * can't be trusted. Windows only.
 */
export async function findTrustedTools(o: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<TrustedTools | { why: string }> {
  if (process.platform !== 'win32') return { why: 'the release’s own steps run only on Windows' }
  const base = o.env ?? process.env
  const systemRoot = systemRootOf(base)
  const ps = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  const env = cleanSystemEnv(base, [...systemDirs(systemRoot), `${systemRoot}\\System32\\WindowsPowerShell\\v1.0`], systemRoot)
  env.PSModulePath = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`
  const encoded = Buffer.from(READ_SCRIPT, 'utf16le').toString('base64')
  const out = await new Promise<string | null>((resolve) => {
    execFile(ps, ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env, windowsHide: true, timeout: o.timeoutMs ?? 60_000, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout ?? '')))
  })
  return toolsFromReport(out === null ? null : parseToolsReport(out), systemRoot)
}

/** The folders a release step's programs come from, in order: Node, then Git's, then Windows' own. */
export function trustedPathDirs(t: TrustedTools): string[] {
  return [t.nodeRoot, `${t.gitRoot}/cmd`, `${t.gitRoot}/mingw64/bin`, `${t.gitRoot}/usr/bin`, ...systemDirs(t.systemRoot).map(fwd)]
}

/** Where git, sh and the sign-in manager come from for Evani.App's own push: Git's folders and Windows' own only. */
export function gitPathDirs(t: TrustedTools): string[] {
  return [`${t.gitRoot}/mingw64/bin`, `${t.gitRoot}/usr/bin`, ...systemDirs(t.systemRoot).map(fwd)]
}

export const isTrustedTools = (t: unknown): t is TrustedTools => !!t && typeof (t as TrustedTools).git === 'string' && typeof (t as TrustedTools).node === 'string'

// Re-exported for the push (path joins the same way everywhere).
export const joinFwd = (...parts: string[]): string => fwd(path.join(...parts))
