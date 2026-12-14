// The antivirus health check, the part without Electron (antivirusHealth.ts wires it in; words in
// src/shared/antivirusHealth.ts). Owner's card, 2026-11-09: "Show when antivirus blocks Evani".
//
// One hidden PowerShell call at idle priority, at most every few hours (and on the owner's "Check now"),
// reads only:
//   - Windows Defender's detection history (Get-MpThreatDetection, plus Get-MpThreat for the names);
//   - Defender's own event log for Controlled folder access and attack-surface blocks (events 1121, 1123);
//   - each fixed ReFS volume's Dev Drive flag (the same question Windows' fsutil asks, without admin rights).
// It changes nothing: no Defender settings, no exclusions, no files.
//
// Then, in Node: a detection counts only when its file, or the program it stopped, is inside Evani.App's
// folders (the program folder, its data folder, the helper host, its work folder and the projects' helper
// worktrees). Paths are compared case-blind, also in their short 8.3 form (Defender often writes
// C:\Users\EXAMPL~1\...). Tests: tests/antivirusHealth.test.mjs.

import path from 'node:path'
import { LOOKBACK_DAYS, shortName, type AntivirusBlock } from '../shared/antivirusHealth'

export interface AvRoot {
  path: string
  label: string // in plain words: "Evani.App’s program folder", "a helper’s copy of Game"
}

// What the PowerShell call prints (JSON).
export interface RawDetection {
  id?: number | string
  at?: number // ms
  status?: number // ThreatStatusID
  resources?: string[] | string | null
  process?: string | null
  name?: string | null
}
export interface RawEvent {
  id?: number // 1121 attack-surface rule, 1123 Controlled folder access
  at?: number
  path?: string | null
  process?: string | null
}
export interface RawCheck {
  detections?: RawDetection[] | RawDetection | null
  events?: RawEvent[] | RawEvent | null
  shortRoots?: { root: string; short: string }[] | { root: string; short: string } | null
  devVolumes?: string[] | string | null
  error?: string | null
}

const list = <T>(x: T[] | T | null | undefined): T[] => (Array.isArray(x) ? x : x == null ? [] : [x])

/** Windows path, compared case-blind: forward slashes to back, no \\?\ prefix, no trailing slash. */
export function normPath(p: string): string {
  let s = String(p || '').trim().replace(/\//g, '\\')
  s = s.replace(/^\\\\\?\\/, '')
  s = s.replace(/\\+$/, '')
  return s.toLowerCase()
}

export const isInside = (child: string, root: string): boolean => {
  const c = normPath(child)
  const r = normPath(root)
  return !!r && (c === r || c.startsWith(`${r}\\`))
}

/** The paths named in one Defender resource list: "file:_C:\x", "webfile:_C:\x|https://..|pid:..", "containerfile:_C:\a.zip->b". */
export function resourcePaths(resources: RawDetection['resources']): string[] {
  const out: string[] = []
  for (const r of list(resources)) {
    for (const part of String(r ?? '').split('|')) {
      const m = /^([a-z]+):_(.+)$/i.exec(part.trim())
      if (!m) continue
      const kind = m[1].toLowerCase()
      if (!/file$|^process$/.test(kind)) continue // registry keys, URLs and the like aren't files
      const p = m[2].split('->')[0].trim()
      if (/^[a-z]:[\\/]|^[\\/]{2}/i.test(p)) out.push(p)
    }
  }
  return [...new Set(out)]
}

// ThreatStatusID: 2 cleaned, 3 quarantined, 4 removed, 5 allowed, 6 blocked, 1xx "... failed".
function actionOf(status: number | undefined): AntivirusBlock['action'] | null {
  switch (status) {
    case 3:
      return 'quarantined'
    case 2:
    case 4:
      return 'removed'
    case 6:
      return 'blocked'
    case 5:
      return null // the owner allowed it: nothing is blocked
    default:
      return 'found'
  }
}

/** The most specific of Evani.App's folders a path is in (the longest match), or null. */
export function rootFor(p: string, roots: readonly AvRoot[], shortRoots: ReadonlyMap<string, string> = new Map()): AvRoot | null {
  let best: AvRoot | null = null
  let bestLen = -1
  for (const r of roots) {
    const forms = [r.path, shortRoots.get(normPath(r.path))].filter((x): x is string => !!x)
    for (const f of forms) {
      if (isInside(p, f) && normPath(f).length > bestLen) {
        best = r
        bestLen = normPath(f).length
      }
    }
  }
  return best
}

/** Defender's history, read: the detections inside Evani.App's folders, newest first; everything else ignored. */
export function blocksFrom(raw: RawCheck, roots: readonly AvRoot[], now: number): AntivirusBlock[] {
  const shortRoots = new Map<string, string>()
  for (const s of list(raw.shortRoots)) if (s?.root && s?.short) shortRoots.set(normPath(s.root), s.short)
  const since = now - LOOKBACK_DAYS * 24 * 60 * 60_000
  const out: AntivirusBlock[] = []
  for (const d of list(raw.detections)) {
    if (!d) continue
    const at = Number(d.at) || 0
    if (at && at < since) continue
    const action = actionOf(typeof d.status === 'number' ? d.status : Number(d.status))
    if (!action) continue
    const paths = resourcePaths(d.resources)
    const proc = d.process && !/^unknown$/i.test(d.process) ? d.process : null
    let hit: { p: string; root: AvRoot } | null = null
    for (const p of proc ? [...paths, proc] : paths) {
      const root = rootFor(p, roots, shortRoots)
      if (root) {
        hit = { p, root }
        break
      }
    }
    if (!hit) continue
    out.push({ key: `t:${d.id ?? ''}:${at}:${normPath(hit.p)}`, at, what: shortName(hit.p), path: hit.p, threat: String(d.name ?? ''), action, folder: hit.root.label })
  }
  for (const e of list(raw.events)) {
    if (!e || (e.id !== 1121 && e.id !== 1123)) continue
    const at = Number(e.at) || 0
    if (at && at < since) continue
    let hit: { p: string; root: AvRoot } | null = null
    for (const p of [e.process, e.path].filter((x): x is string => !!x)) {
      const root = rootFor(p, roots, shortRoots)
      if (root) {
        hit = { p, root }
        break
      }
    }
    if (!hit) continue
    out.push({ key: `e:${e.id}:${at}:${normPath(hit.p)}`, at, what: shortName(hit.p), path: hit.p, threat: e.id === 1123 ? 'Controlled folder access' : 'Attack surface reduction rule', action: 'blocked', folder: hit.root.label })
  }
  const seen = new Set<string>()
  return out
    .filter((b) => (seen.has(b.key) ? false : (seen.add(b.key), true)))
    .sort((a, b) => b.at - a.at)
}

/** The Dev Drives the check found, as "D:\\". */
export function devVolumesFrom(raw: RawCheck): string[] {
  return [...new Set(list(raw.devVolumes).map((v) => String(v || '').trim().toUpperCase()).filter((v) => /^[A-Z]:\\?$/.test(v)).map((v) => (v.endsWith('\\') ? v : `${v}\\`)))]
}

/** The drive a folder is on, as "C:\\" (null for a network path). */
export function volumeOf(folder: string): string | null {
  const root = path.win32.parse(path.win32.resolve(folder)).root
  return /^[a-z]:\\$/i.test(root) ? root.toUpperCase() : null
}

// ---- The PowerShell call ----

// Reads roots from EVANI_AV_ROOTS (JSON list of folders) so no path is ever spliced into code.
export function checkScript(lookbackDays = LOOKBACK_DAYS): string {
  return String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { (Get-Process -Id $PID).PriorityClass = 'Idle' } catch {}
$out = [ordered]@{ detections = @(); events = @(); shortRoots = @(); devVolumes = @(); error = $null }
$since = (Get-Date).AddDays(-${lookbackDays})
$epoch = [DateTime]'1970-01-01Z'
function ms($t) { if ($t) { [int64](([DateTime]$t).ToUniversalTime() - $epoch.ToUniversalTime()).TotalMilliseconds } else { 0 } }
try {
  $names = @{}
  foreach ($t in @(Get-MpThreat -ErrorAction Stop)) { $names[[string]$t.ThreatID] = [string]$t.ThreatName }
  $out.detections = @(Get-MpThreatDetection -ErrorAction Stop | Where-Object { $_.InitialDetectionTime -ge $since } | Select-Object -First 500 | ForEach-Object {
    [ordered]@{ id = [string]$_.ThreatID; at = (ms $_.InitialDetectionTime); status = [int]$_.ThreatStatusID; resources = @($_.Resources); process = [string]$_.ProcessName; name = $names[[string]$_.ThreatID] }
  })
} catch { $out.error = 'defender' }
try {
  $ev = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; Id = 1121, 1123; StartTime = $since } -MaxEvents 200 -ErrorAction Stop
  $out.events = @($ev | ForEach-Object {
    $x = [xml]$_.ToXml(); $d = @{}
    foreach ($n in $x.Event.EventData.Data) { $d[[string]$n.Name] = [string]$n.'#text' }
    [ordered]@{ id = [int]$_.Id; at = (ms $_.TimeCreated); path = $d['Path']; process = $d['Process Name'] }
  })
} catch {}
try {
  $roots = @()
  if ($env:EVANI_AV_ROOTS) { $roots = ConvertFrom-Json $env:EVANI_AV_ROOTS }
  $fso = New-Object -ComObject Scripting.FileSystemObject
  $out.shortRoots = @($roots | Select-Object -First 400 | ForEach-Object {
    if (Test-Path -LiteralPath $_ -PathType Container) { $s = $fso.GetFolder($_).ShortPath; if ($s -and $s -ne $_) { [ordered]@{ root = $_; short = $s } } }
  } | Where-Object { $_ })
} catch {}
try {
  $refs = @(Get-Volume | Where-Object { $_.DriveLetter -and $_.DriveType -eq 'Fixed' -and $_.FileSystemType -eq 'ReFS' })
  if ($refs.Count -gt 0) {
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class EvaniDevDrive {
  [StructLayout(LayoutKind.Sequential)] struct State { public uint Flags; public uint Mask; public uint Version; public uint Reserved; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, ref State i, int il, ref State o, int ol, out int r, IntPtr ov);
  public static uint Flags(string root) {
    using (var h = CreateFileW(root, 0x80, 3, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) return 0;
      var st = new State { Mask = 0x2000 | 0x4000, Version = 1 }; int r;
      return DeviceIoControl(h, 0x9023C, ref st, Marshal.SizeOf(st), ref st, Marshal.SizeOf(st), out r, IntPtr.Zero) ? st.Flags : 0;
    }
  }
}
'@
    $out.devVolumes = @($refs | ForEach-Object { $r = "$($_.DriveLetter):\"; if (([EvaniDevDrive]::Flags($r) -band 0x2000) -ne 0) { $r } })
  }
} catch {}
$out | ConvertTo-Json -Depth 5 -Compress
`
}

/** powershell.exe's arguments for the call (hidden, no profile, the script encoded so nothing is re-quoted). */
export function checkArgs(script = checkScript()): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
}

/** The call's output, read; a broken or empty answer is an error, never a crash. */
export function parseCheck(stdout: string): RawCheck {
  const text = String(stdout || '').trim()
  const start = text.indexOf('{')
  if (start < 0) return { error: 'no-answer' }
  try {
    return JSON.parse(text.slice(start)) as RawCheck
  } catch {
    return { error: 'no-answer' }
  }
}

/** The plain words for a failed read (null when it read fine). */
export function errorWords(raw: RawCheck): string | null {
  if (!raw.error) return null
  return raw.error === 'defender'
    ? 'Evani.App couldn’t read Windows Defender’s history. Another antivirus may be in charge, or Defender is switched off.'
    : 'Evani.App couldn’t finish the check this time. It tries again later.'
}
