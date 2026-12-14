// A small, long-lived, low-priority PowerShell helper that answers questions
// Cua Driver doesn't: who made an app (publisher and product, from the exe's
// version info, for per-app approvals), whether it runs as administrator
// (elevated windows are refused), which boxes in a window are password boxes
// (UIA IsPassword: never typed into), and which window is in front (for
// auto-pause during a foreground swap). It reads one JSON request per line on
// stdin and writes one JSON answer per line; when Evani.App goes, its stdin
// closes and it exits. No Electron here (desktopControl.ts starts it).

import { createLineFrames } from './lineFramesCore'

export const PROBE_CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class VdProbe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int cls, out int value, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr p, uint flags, StringBuilder name, ref uint size);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  const uint QUERY_LIMITED = 0x1000;
  // 1 elevated, 0 not, -1 can't tell (Evani.App then treats it as elevated).
  public static int Elevated(uint pid) {
    IntPtr p = OpenProcess(QUERY_LIMITED, false, pid);
    if (p == IntPtr.Zero) return -1;
    try {
      IntPtr t;
      if (!OpenProcessToken(p, 0x0008, out t)) return -1;
      try {
        int v; int r;
        if (!GetTokenInformation(t, 20, out v, 4, out r)) return -1;
        return v != 0 ? 1 : 0;
      } finally { CloseHandle(t); }
    } finally { CloseHandle(p); }
  }
  public static string ExePath(uint pid) {
    IntPtr p = OpenProcess(QUERY_LIMITED, false, pid);
    if (p == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(1024); uint n = 1024;
      return QueryFullProcessImageName(p, 0, sb, ref n) ? sb.ToString() : "";
    } finally { CloseHandle(p); }
  }
  public static long[] Foreground() {
    IntPtr h = GetForegroundWindow(); uint pid;
    GetWindowThreadProcessId(h, out pid);
    return new long[] { h.ToInt64(), pid };
  }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  // Store apps (Calculator, Settings...) are drawn inside an ApplicationFrameHost
  // window: the app itself owns a child window. Its pid, or 0 when none is there.
  public static long HostedPid(long hwnd) {
    IntPtr frame = new IntPtr(hwnd); uint fp;
    GetWindowThreadProcessId(frame, out fp);
    uint found = 0;
    EnumChildWindows(frame, delegate (IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != 0 && p != fp) { found = p; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
`

export const PROBE_SCRIPT = [
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
  'Add-Type -TypeDefinition $env:VD_PROBE_CS',
  'try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes } catch {}',
  'function Say($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush() }',
  "Say @{ ready = $true }",
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($line -eq $null) { break }',
  '  if (-not $line.Trim()) { continue }',
  '  $id = $null',
  '  try {',
  '    $q = $line | ConvertFrom-Json',
  '    $id = $q.id',
  "    if ($q.op -eq 'identity') {",
  '      $out = @()',
  '      foreach ($p in @($q.pids)) {',
  '        $pid2 = [uint32]$p',
  '        $exe = [VdProbe]::ExePath($pid2)',
  "        $company = ''; $product = ''; $desc = ''",
  '        if ($exe) { try { $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe); $company = [string]$vi.CompanyName; $product = [string]$vi.ProductName; $desc = [string]$vi.FileDescription } catch {} }',
  '        $out += @{ pid = $pid2; exe = $exe; company = $company; product = $product; description = $desc; elevated = [VdProbe]::Elevated($pid2) }',
  '      }',
  '      Say @{ id = $id; ok = $true; result = @($out) }',
  "    } elseif ($q.op -eq 'passwords') {",
  '      $fields = @()',
  '      $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][long]$q.hwnd)',
  '      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsPasswordProperty, $true)',
  '      foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {',
  '        $fields += @{ name = [string]$e.Current.Name; automationId = [string]$e.Current.AutomationId; focused = [bool]$e.Current.HasKeyboardFocus }',
  '      }',
  '      Say @{ id = $id; ok = $true; result = @($fields) }',
  "    } elseif ($q.op -eq 'hosted') {",
  '      Say @{ id = $id; ok = $true; result = [VdProbe]::HostedPid([long]$q.hwnd) }',
  "    } elseif ($q.op -eq 'foreground') {",
  '      $f = [VdProbe]::Foreground()',
  '      Say @{ id = $id; ok = $true; result = @{ hwnd = $f[0]; pid = $f[1] } }',
  '    } else { Say @{ id = $id; ok = $false; error = "unknown op" } }',
  '  } catch { Say @{ id = $id; ok = $false; error = [string]$_.Exception.Message } }',
  '}'
].join('\n')

export interface AppIdentity {
  pid: number
  exe: string // full path ("" if it couldn't be read)
  company: string
  product: string
  description: string
  elevated: boolean // or couldn't tell: treated as elevated
}

export function identityOf(raw: any): AppIdentity | null {
  const pid = Number(raw?.pid)
  if (!Number.isInteger(pid) || pid <= 0) return null
  return {
    pid,
    exe: String(raw.exe ?? ''),
    company: String(raw.company ?? '').trim(),
    product: String(raw.product ?? '').trim(),
    description: String(raw.description ?? '').trim(),
    elevated: Number(raw.elevated) !== 0
  }
}

export interface PasswordField {
  name: string
  automationId: string
  focused: boolean
}

export function passwordFieldsOf(raw: any): PasswordField[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list.map((f: any) => ({ name: String(f?.name ?? ''), automationId: String(f?.automationId ?? ''), focused: !!f?.focused }))
}

// One request at a time per id; answers matched by id.
export interface LineRpc {
  feed(chunk: string | Buffer): void
  closed(reason: string): void
  ask(op: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>
  ready: Promise<void>
}

// Limits: a helper that never says it's ready is given up on after
// readyTimeoutMs (so nothing waits on it forever), and a line longer than
// maxLineChars is dropped up to its end (so a runaway helper can't fill
// Evani.App's memory).
export const RPC_READY_TIMEOUT_MS = 60_000
export const RPC_MAX_LINE_CHARS = 32 * 1024 * 1024

export function createLineRpc(write: (line: string) => void, o: { readyTimeoutMs?: number; maxLineChars?: number } = {}): LineRpc {
  let next = 1
  let dead: string | null = null
  let markReady: () => void = () => undefined
  let failReady: (e: Error) => void = () => undefined
  const ready = new Promise<void>((res, rej) => {
    markReady = res
    failReady = rej
  })
  ready.catch(() => undefined)
  const readyTimer = setTimeout(() => failReady(new Error('The helper took too long to start.')), o.readyTimeoutMs ?? RPC_READY_TIMEOUT_MS)
  readyTimer.unref?.()
  ready.then(
    () => clearTimeout(readyTimer),
    () => clearTimeout(readyTimer)
  )
  const maxLine = o.maxLineChars ?? RPC_MAX_LINE_CHARS
  const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  const frames = createLineFrames(maxLine, (line) => {
    let msg: any
    try { msg = JSON.parse(line) } catch { return }
    if (msg?.ready) { markReady(); return }
    const w = waiting.get(Number(msg?.id))
    if (!w) return
    waiting.delete(Number(msg.id))
    clearTimeout(w.timer)
    if (msg.ok) w.resolve(msg.result)
    else w.reject(new Error(String(msg.error ?? 'probe error')))
  })
  return {
    ready,
    feed(chunk) { if (!dead) frames.feed(chunk) },
    closed(reason) {
      dead = reason
      frames.clear()
      failReady(new Error(reason))
      for (const [id, w] of waiting) {
        clearTimeout(w.timer)
        w.reject(new Error(reason))
        waiting.delete(id)
      }
    },
    ask(op, params, timeoutMs = 15_000) {
      if (dead) return Promise.reject(new Error(dead))
      const id = next++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(new Error('The helper took too long.'))
        }, timeoutMs)
        waiting.set(id, { resolve, reject, timer })
        try { write(JSON.stringify({ id, op, ...params }) + '\n') }
        catch (e) {
          waiting.delete(id)
          clearTimeout(timer)
          reject(e instanceof Error ? e : new Error(String(e)))
        }
      })
    }
  }
}
