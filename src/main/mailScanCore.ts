// Checking a mail attachment for viruses, with the computer's own protection
// (no uploads anywhere, no native modules, no admin rights).
//
// Windows: the attachment is written to a private temp folder and handed to the
// Windows Attachment Manager (IAttachmentExecute: SetClientGuid, SetLocalPath,
// SetSource, Save) through a short PowerShell script, the same call Chrome,
// Firefox and Outlook make. It runs whatever protection is installed (Defender
// or another antivirus) and sets the Mark of the Web. Then we read the file
// back: Windows error 225 (ERROR_VIRUS_INFECTED) or a file that vanished means
// infected. We also ask Defender's own command line for a scan when it works for
// this user, and we check that protection is actually on. "Clean" is only ever
// said when protection was on and the file was read back fine; if no scan could
// happen the answer is "couldn't scan".
//
// macOS: there is no on-demand scan, so the saved file gets the quarantine mark
// and the Mac checks it when it is opened (said plainly, never "scanned").
//
// Scan on arrival only (SAFE-22): each attachment's bytes are checked once (the answer is kept by
// their fingerprint, so the badge, Open, Save and Pin never check the same bytes twice), one at a
// time, at below-normal priority, and never on a timer.
//
// No Electron in here (tests run it in Node, tests/mail-scan.test.mjs): the
// parts that touch the system arrive through `ScanDeps`.

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RISKY_EXTENSIONS } from '../shared/mailScamData'
import { SCAN_LABELS, type ScanResult, type ScanStatus } from '../shared/mailScan'

export type { ScanResult, ScanStatus }
export { SCAN_LABELS }

const result = (status: ScanStatus, detail: string, method: ScanResult['method']): ScanResult => ({ status, label: SCAN_LABELS[status], detail, method })

export const unavailable = (why: string, method: ScanResult['method'] = 'none'): ScanResult => result('unavailable', why, method)

// ---- The PowerShell side ----

// Windows' own client ID for our "downloads" (any fixed GUID; lets the
// Attachment Manager remember per-app settings).
const CLIENT_GUID = '6f9b3c1e-8d2a-4f6b-9a47-0e1c5d7b2a93'

// Written to a temp .ps1 and run with -File (a file runs more reliably than an
// encoded command, which some protection software treats as suspicious).
export const SCAN_SCRIPT = String.raw`
param([Parameter(Mandatory=$true)][string]$Path, [string]$Source = 'https://mail.evani.app/attachment')
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("73db1241-1e85-4581-8e4f-a81e1d0f8c57"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAttachmentExecute {
  [PreserveSig] int SetClientTitle([MarshalAs(UnmanagedType.LPWStr)] string t);
  [PreserveSig] int SetClientGuid(ref Guid g);
  [PreserveSig] int SetLocalPath([MarshalAs(UnmanagedType.LPWStr)] string p);
  [PreserveSig] int SetFileName([MarshalAs(UnmanagedType.LPWStr)] string n);
  [PreserveSig] int SetSource([MarshalAs(UnmanagedType.LPWStr)] string s);
  [PreserveSig] int SetReferrer([MarshalAs(UnmanagedType.LPWStr)] string r);
  [PreserveSig] int CheckPolicy();
  [PreserveSig] int Prompt(IntPtr hwnd, int prompt, out int action);
  [PreserveSig] int Save();
  [PreserveSig] int Execute(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string verb, out IntPtr process);
  [PreserveSig] int SaveWithUI(IntPtr hwnd);
  [PreserveSig] int ClearClientState();
}
[ComImport, Guid("4125dd96-e03a-4103-8f70-e0597d803b9c")] public class AttachmentServices { }
public static class EvaniAttach {
  public static int Run(string path, string source) {
    var ae = (IAttachmentExecute)new AttachmentServices();
    var g = new Guid("${CLIENT_GUID}");
    int hr = ae.SetClientGuid(ref g); if (hr != 0) return hr;
    hr = ae.SetLocalPath(path); if (hr != 0) return hr;
    hr = ae.SetSource(source); if (hr != 0) return hr;
    hr = ae.Save();
    Marshal.ReleaseComObject(ae);
    return hr;
  }
}
'@
$out = [ordered]@{ hr = $null; error = $null; protection = $null; protectionDetail = $null }
try {
  Add-Type -TypeDefinition $code
  $out.hr = [EvaniAttach]::Run($Path, $Source)
} catch { $out.error = $_.Exception.Message }
# Is any protection actually on? Defender first, then whatever Windows Security Center lists.
try {
  $mp = Get-MpComputerStatus
  if ($mp.AntivirusEnabled -and $mp.RealTimeProtectionEnabled -and $mp.AMServiceEnabled) { $out.protection = $true; $out.protectionDetail = 'Windows Defender' }
  elseif (-not $mp.AntivirusEnabled) { $out.protection = $false; $out.protectionDetail = 'Windows Defender is off' }
  else { $out.protection = $false; $out.protectionDetail = 'Windows Defender real-time protection is off' }
} catch { }
if ($out.protection -ne $true) {
  try {
    $av = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct)
    foreach ($p in $av) { if ((([int]$p.productState -shr 12) -band 0xF) -eq 1) { $out.protection = $true; $out.protectionDetail = [string]$p.displayName } }
    if ($null -eq $out.protection) { $out.protection = $false; $out.protectionDetail = 'no antivirus is listed as on' }
  } catch { }
}
$out | ConvertTo-Json -Compress
`

export interface PsAnswer {
  hr: number | null
  error: string | null
  protection: boolean | null
  protectionDetail: string | null
}

export function parsePsAnswer(stdout: string): PsAnswer | undefined {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('{') && l.endsWith('}'))
  if (!line) return undefined
  try {
    const j = JSON.parse(line) as Partial<PsAnswer>
    return { hr: typeof j.hr === 'number' ? j.hr : null, error: typeof j.error === 'string' ? j.error : null, protection: typeof j.protection === 'boolean' ? j.protection : null, protectionDetail: typeof j.protectionDetail === 'string' ? j.protectionDetail : null }
  } catch {
    return undefined
  }
}

// ---- Reading the file back ----

// Windows says "the file contains a virus" as error 225; Node shows it in words or as a code.
export function looksLikeVirusError(e: unknown): boolean {
  const err = e as { message?: string; code?: string; errno?: number }
  const m = String(err?.message ?? '')
  return /contains a virus|potentially unwanted|ERROR_VIRUS_INFECTED|\b225\b/i.test(m) || err?.errno === -225 || err?.errno === 225
}

// The Defender command line's answer to "scan this one file".
export function parseMpCmdRun(code: number | null, output: string): 'clean' | 'infected' | 'failed' {
  const text = output.toLowerCase()
  if (/found no threats/.test(text) && code === 0) return 'clean'
  if (/found \d+ threats?|threat\(s\)|threats? found|\bfound threats\b|has been (detected|quarantined)/.test(text) && !/found no threats/.test(text)) return 'infected'
  if (code === 2 && !/no threats/.test(text)) return 'infected' // exit code 2 is Defender's "threats found"
  return 'failed'
}

export const newestDefenderPlatform = (names: string[]): string | undefined =>
  [...names]
    .filter((n) => /^\d+(\.\d+)+/.test(n))
    .sort((a, b) => {
      const pa = a.split(/[.-]/).map(Number)
      const pb = b.split(/[.-]/).map(Number)
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
      return 0
    })
    .pop()

// ---- The check ----

export interface ScanDeps {
  platform: NodeJS.Platform
  tmpRoot: string
  run: (file: string, args: string[], opts: { timeout: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>
  fs: Pick<typeof fs, 'mkdtempSync' | 'writeFileSync' | 'readFileSync' | 'existsSync' | 'rmSync' | 'readdirSync'>
  now: () => number
}

export const realRun: ScanDeps['run'] = (file, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { timeout: opts.timeout, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code as number) : null) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    // The check never competes with the user's work.
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // already ended
    }
  })

export const realScanDeps = (): ScanDeps => ({ platform: process.platform, tmpRoot: os.tmpdir(), run: realRun, fs, now: Date.now })

export const safeFileName = (name: string): string => {
  const base = String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim().replace(/[. ]+$/, '')
  return (base || 'attachment').slice(0, 120)
}

const ALREADY = 0x00000000
const E_FAIL = 0x80004005 | 0
const INET_E_SECURITY_PROBLEM = 0x800c000e | 0

// Write the bytes to a private temp folder, check them, and leave the file
// where it is for the caller (who must call done()). Never throws.
export async function scanBytes(
  name: string,
  data: Buffer,
  deps: ScanDeps = realScanDeps()
): Promise<{ scan: ScanResult; file?: string; dir?: string; done: () => void }> {
  const nothing = { done: () => undefined }
  let dir = ''
  const cleanup = () => {
    if (dir) {
      try {
        deps.fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // left for the system's temp cleaning
      }
    }
  }
  try {
    dir = deps.fs.mkdtempSync(path.join(deps.tmpRoot, 'evani-mail-scan-'))
  } catch {
    return { scan: unavailable('A private folder for the check could not be made.'), ...nothing }
  }
  const file = path.join(dir, safeFileName(name))
  try {
    deps.fs.writeFileSync(file, data)
  } catch (e) {
    // Protection can refuse the write itself.
    if (looksLikeVirusError(e)) return { scan: result('infected', 'Your computer’s protection stopped this file as soon as it was written.', 'attachment-manager'), dir, done: cleanup }
    return { scan: unavailable('The file could not be written for checking.'), dir, done: cleanup }
  }
  if (deps.platform === 'win32') {
    const scan = await scanWindows(file, dir, deps)
    return { scan, file: scan.status === 'infected' ? undefined : file, dir, done: cleanup }
  }
  if (deps.platform === 'darwin') {
    const scan = await markMac(file, deps)
    return { scan, file, dir, done: cleanup }
  }
  return { scan: unavailable('This computer has no built-in virus check this app can use.'), file, dir, done: cleanup }
}

// Read the file fully: a protection block shows up as a read error, or the file is gone.
function readBack(file: string, deps: ScanDeps): 'ok' | 'infected' | 'unreadable' {
  if (!deps.fs.existsSync(file)) return 'infected'
  try {
    deps.fs.readFileSync(file)
    return 'ok'
  } catch (e) {
    if (looksLikeVirusError(e)) return 'infected'
    return deps.fs.existsSync(file) ? 'unreadable' : 'infected'
  }
}

const INFECTED_DETAIL = 'Windows protection found a virus in this attachment and stopped it. It was not opened or saved.'

async function scanWindows(file: string, dir: string, deps: ScanDeps): Promise<ScanResult> {
  const script = path.join(dir, 'scan.ps1')
  let ps: PsAnswer | undefined
  try {
    deps.fs.writeFileSync(script, '\ufeff' + SCAN_SCRIPT, 'utf8')
    const r = await deps.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', file], { timeout: 60_000 })
    ps = parsePsAnswer(r.stdout)
  } catch {
    ps = undefined
  }
  // Attachment Manager said a virus was found (E_FAIL, and the file is deleted), or the read-back did.
  const gone = readBack(file, deps)
  if (gone === 'infected') return result('infected', INFECTED_DETAIL, 'attachment-manager')
  if (ps?.hr === (E_FAIL | 0) && gone !== 'ok') return result('infected', INFECTED_DETAIL, 'attachment-manager')
  if (ps?.hr === (INET_E_SECURITY_PROBLEM | 0)) return unavailable('Your computer’s settings block this kind of file, so it could not be checked.', 'attachment-manager')
  // An explicit Defender scan, when it works for this user, settles it either way.
  const cli = await defenderCli(file, deps)
  if (cli === 'infected') return result('infected', INFECTED_DETAIL, 'defender-cli')
  if (cli === 'clean') {
    markOfTheWeb(file, deps)
    return result('clean', 'Windows Defender scanned this attachment and found no threats.', 'defender-cli')
  }
  // No explicit scan: clean needs the Attachment Manager to have run AND protection to be on.
  if (ps && ps.hr === ALREADY && !ps.error && ps.protection === true && gone === 'ok') {
    markOfTheWeb(file, deps)
    return result('clean', `Checked by ${ps.protectionDetail || 'your computer’s protection'}; no virus found.`, 'attachment-manager')
  }
  if (ps?.protection === false) return unavailable(`${ps.protectionDetail || 'Protection'} is off, so this attachment could not be checked.`, 'attachment-manager')
  return unavailable('Windows could not check this attachment just now.', 'attachment-manager')
}

async function defenderCli(file: string, deps: ScanDeps): Promise<'clean' | 'infected' | 'failed'> {
  try {
    const root = path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows Defender', 'Platform')
    const newest = newestDefenderPlatform(deps.fs.readdirSync(root) as unknown as string[])
    const candidates = [newest ? path.join(root, newest, 'MpCmdRun.exe') : '', path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')].filter(Boolean)
    const exe = candidates.find((c) => deps.fs.existsSync(c))
    if (!exe) return 'failed'
    const r = await deps.run(exe, ['-Scan', '-ScanType', '3', '-File', file, '-DisableRemediation'], { timeout: 120_000 })
    return parseMpCmdRun(r.code, r.stdout + '\n' + r.stderr)
  } catch {
    return 'failed'
  }
}

// The "downloaded from the Internet" mark (an alternate data stream), when the Attachment Manager didn't leave it.
export const ZONE_STREAM = '[ZoneTransfer]\r\nZoneId=3\r\n'
export function markOfTheWeb(file: string, deps: Pick<ScanDeps, 'fs' | 'platform'>): boolean {
  if (deps.platform !== 'win32') return false
  try {
    const stream = `${file}:Zone.Identifier`
    try {
      if (/ZoneId=3/.test(String(deps.fs.readFileSync(stream, 'utf8')))) return true
    } catch {
      // not there yet
    }
    deps.fs.writeFileSync(stream, ZONE_STREAM)
    return true
  } catch {
    return false
  }
}

// ---- macOS ----

export const quarantineValue = (nowMs: number): string => `0081;${Math.floor(nowMs / 1000).toString(16)};Evani;`

export async function markMac(file: string, deps: Pick<ScanDeps, 'run' | 'now'>): Promise<ScanResult> {
  try {
    const r = await deps.run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', quarantineValue(deps.now()), file], { timeout: 10_000 })
    if (r.code === 0) return result('marked', 'This file is marked as downloaded. Your Mac checks it with its own protection the first time you open it.', 'mac-quarantine')
  } catch {
    // fall through
  }
  return unavailable('The file could not be marked for your Mac’s check.', 'mac-quarantine')
}

// Mark a file saved elsewhere (a saved attachment): Windows gets the Zone.Identifier mark, a Mac the quarantine mark.
export async function markSaved(file: string, deps: ScanDeps = realScanDeps()): Promise<ScanResult | undefined> {
  if (deps.platform === 'win32') {
    markOfTheWeb(file, deps)
    return undefined
  }
  if (deps.platform === 'darwin') return markMac(file, deps)
  return undefined
}

// After saving: the final copy must read back fine too (protection can act on the new file).
export function savedFileInfected(file: string, deps: ScanDeps = realScanDeps()): boolean {
  return readBack(file, deps) === 'infected'
}

// One caller at a time: a scan runs PowerShell and protection software.
let chain: Promise<unknown> = Promise.resolve()
export function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const next = chain.then(job, job)
  chain = next.catch(() => undefined)
  return next
}

// ---- What the Mail tab asks for ----

const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')
const results = new Map<string, ScanResult>() // by the file's own contents: the same bytes get the same answer

// The badge: the cached answer or a fresh check (the file is written to a private folder and removed again).
export async function checkAttachment(name: string, data: Buffer, deps: ScanDeps = realScanDeps()): Promise<ScanResult> {
  const key = sha(data)
  const hit = results.get(key)
  if (hit && hit.status !== 'unavailable') return hit
  const r = await oneAtATime(async () => {
    const s = await scanBytes(name, data, deps)
    s.done()
    return s.scan
  })
  results.set(key, r)
  while (results.size > 300) results.delete(results.keys().next().value!)
  return r
}

// Save an attachment where you chose: checked first (an infected one is never written), then marked as
// downloaded from the internet. Returns the check's answer.
export async function saveAttachmentChecked(name: string, data: Buffer, target: string, deps: ScanDeps = realScanDeps()): Promise<ScanResult> {
  return oneAtATime(async () => {
    // Already checked (the badge or an earlier Open): not scanned again, only written, marked and read back.
    const known = results.get(sha(data))
    if (known?.status === 'infected') return known
    if (known && known.status !== 'unavailable') {
      try {
        deps.fs.writeFileSync(target, data)
      } catch (e) {
        if (looksLikeVirusError(e)) return result('infected', INFECTED_DETAIL, known.method)
        throw e
      }
      const mac = await markSaved(target, deps)
      if (savedFileInfected(target, deps)) {
        try {
          fs.rmSync(target, { force: true })
        } catch {
          // protection may already have removed it
        }
        return result('infected', INFECTED_DETAIL, known.method)
      }
      return mac && known.status !== 'clean' ? mac : known
    }
    const s = await scanBytes(name, data, deps)
    try {
      if (s.scan.status === 'infected' || !s.file) return s.scan
      fs.copyFileSync(s.file, target)
      const mac = await markSaved(target, deps)
      if (savedFileInfected(target, deps)) {
        try {
          fs.rmSync(target, { force: true })
        } catch {
          // protection may already have removed it
        }
        return result('infected', INFECTED_DETAIL, s.scan.method)
      }
      results.set(sha(data), mac && mac.status === 'unavailable' ? s.scan : s.scan)
      return mac && s.scan.status !== 'clean' && s.scan.status !== 'unavailable' ? mac : s.scan
    } finally {
      s.done()
    }
  })
}

// Programs and scripts from email are never opened from here; save them (and think twice) instead.
export const neverOpen = (name: string): boolean => {
  const ends = String(name ?? '').split('.').slice(1).map((e) => e.trim().toLowerCase())
  return ends.some((e) => RISKY_EXTENSIONS.has(e)) || /[\u202a-\u202e]/.test(name)
}
