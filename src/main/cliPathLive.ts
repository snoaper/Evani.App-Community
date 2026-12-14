// The real world for cliPathCore.ts: this computer's files, each tool's version, the Windows registry
// (through Windows PowerShell, hidden) and a Mac's login shell and start-up files. Electron-free, so
// claude.ts and providerAccounts.ts can use findCli without the window.
//
// Nothing here runs at import. The PATH edit itself (winRegistry().writeUserPath, macStartup().append)
// is only ever called by setUpCliPaths, which src/main/cliPathSetup.ts runs at install time.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { CLI_PATH_CHOICES, locateCli, parseVersionNumbers, type CliTool, type LocateDeps, type MacStartup, type RegKind, type WinRegistry } from './cliPathCore'

const isWin = process.platform === 'win32'

function isFile(f: string): boolean {
  try {
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}

// ---- Versions, read in the background ----

// `<tool> --version` once per file and modified time, so a lookup never waits for a program to start.
// Until the answer is in, locateCli keeps its order; an answer that arrives makes the next lookup
// choose again. A program that wouldn't say is asked again after ten minutes.
const versions = new Map<string, { v: number[] | null; at: number }>()
const asked = new Map<string, Promise<void>>()
const RETRY_MS = 10 * 60_000

// Ask every file's version and wait for the answers (at most `ms`): for the install-time run, where
// the newest copy should really be the newest.
export async function cliVersionsSettled(files: string[], ms: number): Promise<void> {
  for (const f of files) cliVersionOf(f)
  const waits = [...asked.values()]
  if (!waits.length) return
  let timer: NodeJS.Timeout | undefined
  await Promise.race([Promise.allSettled(waits), new Promise<void>((r) => (timer = setTimeout(r, ms)))])
  clearTimeout(timer)
}

function versionCommand(file: string): { file: string; args: string[] } {
  // An npm shim (.cmd) runs through cmd.exe, as claudeCommand runs it.
  if (isWin && /\.(cmd|bat)$/i.test(file)) return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', file, '--version'] }
  return { file, args: ['--version'] }
}

export function cliVersionOf(file: string): number[] | null | undefined {
  let key: string
  try {
    key = `${file}|${fs.statSync(file).mtimeMs}`
  } catch {
    return null
  }
  const had = versions.get(key)
  if (had && (had.v || Date.now() - had.at < RETRY_MS)) return had.v
  if (!asked.has(key)) {
    const env = { ...process.env }
    // Never an account's folder for this question.
    delete env.CODEX_HOME
    delete env.CLAUDE_CONFIG_DIR
    asked.set(
      key,
      new Promise<void>((resolve) => {
        const done = (v: number[] | null): void => {
          asked.delete(key)
          versions.set(key, { v, at: Date.now() })
          found.clear() // choose again with this answer
          resolve()
        }
        try {
          const how = versionCommand(file)
          execFile(how.file, how.args, { env, timeout: 10_000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => done(err ? null : parseVersionNumbers(String(stdout))))
        } catch {
          done(null)
        }
      })
    )
  }
  // Answered at once only when the program couldn't be started at all.
  const now = versions.get(key)
  return now ? now.v : undefined
}

// ---- Finding a tool ----

export function liveLocateDeps(version: LocateDeps['version'] = cliVersionOf): LocateDeps {
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    exists: isFile,
    listDir: (d) => fs.readdirSync(d),
    realpath: (f) => fs.realpathSync(f),
    version,
    choice: CLI_PATH_CHOICES.copy
  }
}

const found = new Map<CliTool, { file: string | null; at: number }>()
const FOUND_MS = 30_000

// Where a tool is on this computer, by absolute path (null: not there): on the PATH or in its usual
// install folder, so it is found even when this process's PATH is stale. The copy follows the
// owner's choice (cliPathCore.ts CLI_PATH_CHOICES.copy).
export function findCli(tool: CliTool): string | null {
  const had = found.get(tool)
  if (had && Date.now() - had.at < FOUND_MS) return had.file
  let file: string | null = null
  try {
    file = locateCli(tool, liveLocateDeps())?.file ?? null
  } catch {
    file = null
  }
  found.set(tool, { file, at: Date.now() })
  return file
}

// Look afresh next time (a tool was just installed).
export function forgetCli(tool?: CliTool): void {
  if (tool) found.delete(tool)
  else found.clear()
}

// ---- Windows: HKCU\Environment\Path, through Windows PowerShell (hidden) ----

function powershell(): string {
  const root = process.env.SystemRoot || process.env.windir
  return root ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
}

// Runs a script with the given environment added; its output is UTF-8. Never shows a window.
function runPs(script: string, extra: Record<string, string> = {}): Promise<string> {
  const full = `$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${script}`
  const encoded = Buffer.from(full, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      powershell(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: { ...process.env, ...extra }, timeout: 30_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split(/\r?\n/)[0])) : resolve(String(stdout)))
    )
  })
}

// The stored value, never expanded; its type as .NET names it (String, ExpandString, ...).
const READ_PS = `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
$u=$null;$kind=$null
if($k){try{$u=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);if($u -ne $null){$kind=$k.GetValueKind('Path').ToString()}}finally{$k.Close()}}
$m=[Environment]::GetEnvironmentVariable('Path','Machine')
[Console]::Out.Write((ConvertTo-Json -Compress @{user=$u;kind=$kind;machine=$m}))`

// Compare-and-write: only if the value still reads what was read (case-sensitive), with the type given.
const WRITE_PS = `$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try{
$cur=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if($env:EVANI_PATH_MISSING -eq '1'){if($cur -ne $null){throw 'The PATH changed while Evani was adding to it.'}}
elseif(([string]$cur) -cne ([string]$env:EVANI_PATH_EXPECT)){throw 'The PATH changed while Evani was adding to it.'}
$k.SetValue('Path',[string]$env:EVANI_PATH_NEW,[Enum]::Parse([Microsoft.Win32.RegistryValueKind],$env:EVANI_PATH_KIND))
}finally{$k.Close()}
[Console]::Out.Write('ok')`

// WM_SETTINGCHANGE "Environment" to every top-level window (Explorer then gives new windows the new PATH).
const BROADCAST_PS = `Add-Type -Namespace EvaniPath -Name Native -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
$r=[UIntPtr]::Zero
[void][EvaniPath.Native]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$r)
[Console]::Out.Write('ok')`

const KIND_IN: Record<string, RegKind> = { String: 'REG_SZ', ExpandString: 'REG_EXPAND_SZ' }
const KIND_OUT: Record<RegKind, string> = { REG_SZ: 'String', REG_EXPAND_SZ: 'ExpandString' }

export function winRegistry(): WinRegistry {
  let machine: string | null = null
  const read = async () => {
    const r = JSON.parse((await runPs(READ_PS)).trim() || '{}') as { user?: string | null; kind?: string | null; machine?: string | null }
    machine = String(r.machine ?? '')
    if (r.user === null || r.user === undefined) return null
    const kind = KIND_IN[String(r.kind)]
    // Some other type (a list, binary): not a PATH Evani should touch.
    if (!kind) throw new Error(`the PATH is stored as ${r.kind}`)
    return { value: String(r.user), kind }
  }
  return {
    readUserPath: read,
    readMachinePath: async () => {
      if (machine === null) await read().catch(() => null)
      return machine ?? ''
    },
    writeUserPath: async (value, kind, expect) => {
      await runPs(WRITE_PS, { EVANI_PATH_NEW: value, EVANI_PATH_KIND: KIND_OUT[kind], EVANI_PATH_EXPECT: expect ?? '', EVANI_PATH_MISSING: expect === null ? '1' : '0' })
    },
    broadcast: async () => {
      await runPs(BROADCAST_PS)
    }
  }
}

// ---- macOS: the login shell's PATH and the start-up files ----

export function macStartup(): MacStartup {
  return {
    loginPath: () =>
      new Promise((resolve) => {
        const shell = process.env.SHELL || '/bin/zsh'
        // As a new terminal starts it (a login shell); the marks fence off anything the profile prints.
        execFile(shell, ['-l', '-c', 'printf "__EVANI__%s__EVANI__" "$PATH"'], { timeout: 10_000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
          const m = /__EVANI__(.*)__EVANI__/s.exec(String(stdout ?? ''))
          resolve(err || !m ? '' : m[1])
        })
      }),
    read: (f) => {
      try {
        return fs.readFileSync(f, 'utf8')
      } catch {
        return null
      }
    },
    append: (f, text) => {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.appendFileSync(f, text, 'utf8')
    },
    exists: isFile
  }
}
