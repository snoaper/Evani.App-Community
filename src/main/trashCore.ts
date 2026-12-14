// The Recycle Bin (Windows) and the Trash (macOS), with no Electron: moving things there, and how much the bin can hold
// (Shred project, src/main/shredCore.ts; docs/shred-project.md).
//
// Windows: one hidden PowerShell asks the shell to move the paths to the Recycle Bin (SHFileOperation with FOF_ALLOWUNDO,
// never a confirmation, error box or progress window). Windows deletes for good, without a word, anything bigger than the
// bin can hold, so the caller asks first (`binRoom`) and, for the one thing that must be kept (the project's folder),
// passes `mustKeep`: then Windows asks the owner before it would delete instead of recycling (FOF_WANTNUKEWARNING).
// The bin's size per drive is Windows' own setting (HKCU\...\Explorer\BitBucket\Volume\{GUID}: MaxCapacity in MB,
// NukeOnDelete); with no setting, Windows' default: 10% of the first 40 GB of the drive and 5% of the rest.
// macOS: the system's own "move to Trash" (NSFileManager trashItemAtURL, through osascript's JavaScript bridge: no Finder,
// no permission prompt). The Trash has no size limit. Elsewhere: `gio trash`.
//
// Paths go to the child in an environment variable or as arguments, never inside the script text. Tests:
// tests/shred.test.mjs (the commands and the parsing on any machine; nothing is ever sent to the real bin by a test).

import { execFile } from 'node:child_process'

export interface RunOut {
  code: number
  stdout: string
  stderr: string
}
export type TrashRun = (cmd: string, args: string[], o: { env?: Record<string, string>; timeoutMs: number }) => Promise<RunOut>

export const runHidden: TrashRun = (cmd, args, o) =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: o.timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, ...(o.env ?? {}) } }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    } catch (e) {
      resolve({ code: 1, stdout: '', stderr: String((e as Error)?.message ?? e) })
    }
  })

export const BIN_NAME: Record<string, string> = { win32: 'Recycle Bin', darwin: 'Trash' }
export const binName = (platform: NodeJS.Platform): string => BIN_NAME[platform] ?? 'Trash'

// ---- Moving there ----

const FO_DELETE = 3
const FOF_SILENT = 0x4
const FOF_NOCONFIRMATION = 0x10
const FOF_ALLOWUNDO = 0x40
const FOF_NOERRORUI = 0x400
const FOF_WANTNUKEWARNING = 0x4000

// The flags for one move. `mustKeep`: Windows asks before deleting for good what doesn't fit the bin.
export function recycleFlags(mustKeep: boolean): number {
  return FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | (mustKeep ? FOF_WANTNUKEWARNING : 0)
}

const WIN_RECYCLE = (flags: number): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class EvaniBin {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  public struct Op { public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo; public ushort fFlags; [MarshalAs(UnmanagedType.Bool)] public bool aborted; public IntPtr maps; public string title; }',
    '  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern int SHFileOperation(ref Op op);',
    `  public static int Recycle(string from) { var op = new Op(); op.wFunc = ${FO_DELETE}; op.pFrom = from + "\\0"; op.fFlags = (ushort)${flags}; int r = SHFileOperation(ref op); return (r == 0 && op.aborted) ? -1 : r; }`,
    '}',
    '"@',
    // The paths, one per line in the variable; joined with NUL for the shell (its list ends with a second NUL).
    "$from = (($env:EVANI_TRASH_PATHS -split \"`n\") | Where-Object { $_ -ne '' }) -join [char]0",
    '$r = [EvaniBin]::Recycle($from)',
    "Write-Output ('result ' + $r)"
  ].join('\n')

// JavaScript for Automation: the system's own Trash, one argument per path.
const MAC_TRASH = [
  'function run(argv) {',
  "  ObjC.import('Foundation')",
  '  const fm = $.NSFileManager.defaultManager',
  '  const failed = []',
  '  for (const p of argv) {',
  '    const ok = fm.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(p), null, null)',
  '    if (!ok) failed.push(p)',
  '  }',
  "  return failed.length ? 'failed ' + failed.join('\\n') : 'result 0'",
  '}'
].join('\n')

export interface TrashCommand {
  cmd: string
  args: string[]
  env?: Record<string, string>
}

// The command that moves `paths` to the bin on `platform` (no shell; paths never in the script's text).
export function trashCommand(paths: readonly string[], platform: NodeJS.Platform, o: { mustKeep?: boolean } = {}): TrashCommand {
  if (platform === 'win32') {
    const script = WIN_RECYCLE(recycleFlags(!!o.mustKeep))
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      env: { EVANI_TRASH_PATHS: paths.join('\n') }
    }
  }
  if (platform === 'darwin') return { cmd: 'osascript', args: ['-l', 'JavaScript', '-e', MAC_TRASH, ...paths] }
  return { cmd: 'gio', args: ['trash', '--', ...paths] }
}

export interface TrashResult {
  ok: boolean
  why?: string
}

// Read what the command said: Windows and macOS print "result 0" when every path went.
export function trashOutcome(platform: NodeJS.Platform, out: RunOut): TrashResult {
  if (platform !== 'win32' && platform !== 'darwin') return out.code === 0 ? { ok: true } : { ok: false, why: out.stderr.trim() || `gio trash ended with ${out.code}` }
  const m = /result (-?\d+)/.exec(out.stdout)
  if (out.code === 0 && m && m[1] === '0') return { ok: true }
  if (m && m[1] === '-1') return { ok: false, why: `The move to the ${binName(platform)} was stopped part way` }
  const said = (out.stdout.match(/failed [\s\S]*/)?.[0] ?? out.stderr).trim()
  return { ok: false, why: said ? `The ${binName(platform)} refused it (${said.slice(0, 300)})` : `The ${binName(platform)} refused it (code ${m ? m[1] : out.code})` }
}

export async function moveToTrash(paths: readonly string[], o: { platform?: NodeJS.Platform; run?: TrashRun; mustKeep?: boolean; timeoutMs?: number } = {}): Promise<TrashResult> {
  if (!paths.length) return { ok: true }
  const platform = o.platform ?? process.platform
  const c = trashCommand(paths, platform, { mustKeep: o.mustKeep })
  const out = await (o.run ?? runHidden)(c.cmd, c.args, { ...(c.env ? { env: c.env } : {}), timeoutMs: o.timeoutMs ?? 30 * 60_000 })
  return trashOutcome(platform, out)
}

// ---- How much it can hold ----

export interface BinRoom {
  bytes: number | null // how big one move may be before Windows deletes it for good instead; null: no limit (the Trash)
  off: boolean // this drive has no bin (switched off, a network or removable drive)
  guessed: boolean // Windows' default size, worked out, because the drive has no setting of its own
}

const MB = 1024 * 1024
const GB = 1024 * MB

// Windows' default size of a drive's bin: 10% of the first 40 GB and 5% of the rest.
export function defaultBinBytes(volumeBytes: number): number {
  const first = Math.min(volumeBytes, 40 * GB)
  return Math.floor(first * 0.1 + Math.max(0, volumeBytes - 40 * GB) * 0.05)
}

const WIN_ROOM = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$root = [IO.Path]::GetPathRoot($env:EVANI_BIN_PATH)',
  '$vol = Get-CimInstance Win32_Volume | Where-Object { $_.Name -eq $root } | Select-Object -First 1',
  "$guid = if ($vol) { ([regex]::Match([string]$vol.DeviceID, '\\{[0-9A-Fa-f-]+\\}')).Value } else { '' }",
  "$max = ''; $nuke = ''",
  "if ($guid) { $k = Get-ItemProperty -LiteralPath ('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\' + $guid); if ($k) { $max = [string]$k.MaxCapacity; $nuke = [string]$k.NukeOnDelete } }",
  "$pol = [string](Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer').NoRecycleFiles",
  "Write-Output ('bin ' + $max + '|' + $nuke + '|' + [string]$vol.Capacity + '|' + [string]$vol.DriveType + '|' + $pol)"
].join('\n')

// Read the Windows answer: "bin <MaxCapacity MB>|<NukeOnDelete>|<volume bytes>|<drive type>|<NoRecycleFiles policy>".
export function parseBinRoom(out: string): BinRoom {
  const m = /bin ([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)/.exec(out)
  if (!m) return { bytes: 0, off: true, guessed: false } // nothing readable: count it as no bin (the safe way round)
  const [, max, nuke, cap, type, pol] = m
  // Drive type 3 is a local disk; a removable (2), network (4) or optical drive has no bin.
  if (type.trim() !== '3' || nuke.trim() === '1' || pol.trim() === '1') return { bytes: 0, off: true, guessed: false }
  const maxMb = Number(max)
  if (max.trim() !== '' && Number.isFinite(maxMb) && maxMb > 0) return { bytes: maxMb * MB, off: false, guessed: false }
  const vol = Number(cap)
  if (Number.isFinite(vol) && vol > 0) return { bytes: defaultBinBytes(vol), off: false, guessed: true }
  return { bytes: 0, off: true, guessed: false }
}

// How much the bin of the drive `at` is on can take in one move.
export async function binRoom(at: string, o: { platform?: NodeJS.Platform; run?: TrashRun } = {}): Promise<BinRoom> {
  const platform = o.platform ?? process.platform
  if (platform !== 'win32') return { bytes: null, off: false, guessed: false }
  const out = await (o.run ?? runHidden)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WIN_ROOM, 'utf16le').toString('base64')], { env: { EVANI_BIN_PATH: at }, timeoutMs: 30_000 })
  return parseBinRoom(out.stdout)
}
