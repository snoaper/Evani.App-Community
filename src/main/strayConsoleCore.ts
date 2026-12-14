// The safety net behind SAFE-16 (the owner, 1 Nov 2026: "fix Evani.app so that these things stay hidden always"):
// an empty console window that a project's background program left on the owner's screen is hidden, never closed.
// That day three such windows sat open for hours: two Broadside3D scheduled tasks and an Evani.Dev server started
// through WMI, each handed to Windows Terminal (the default console) as a tab of its own. Hiding the window leaves the
// program and its console running; nothing is ever stopped.
//
// Pure parts (strayConsole.ts wires them up):
//   STRAY_WATCH_SCRIPT  one long-running hidden PowerShell: every couple of seconds it lists the visible terminal
//                       windows (Windows Terminal's, and classic console windows) with the program each one shows,
//                       and the foreground window; it hides the windows named in its hide file, and ends with Evani.App
//   parseLook           one look of that script
//   noteFocus           which windows the owner has used (came back to the front after being behind): never hidden
//   strayDecision       whether one window is provably a project's empty background console: hide, or why not
//
// What counts as a project's (all needed): the window shows one program; that program (or, for a Windows Terminal tab
// whose console host owns the window, every console program started within 3 seconds of that host) was started by
// Evani.App or one of its helpers (its process tree), or by Task Scheduler or WMI with a command line inside one of
// Evani's project folders; nothing in its chain was started by the owner (Windows Terminal, Explorer, a shell window);
// and the owner never brought the window back to the front. The owner's own terminals are never touched.

export interface TermWindow {
  hwnd: number
  cls: string // CASCADIA_HOSTING_WINDOW_CLASS (Windows Terminal) or ConsoleWindowClass (classic console)
  pids: number[] // Windows Terminal: the pid behind each of its tabs' console windows; classic: its conhost
  title: string
}

export interface Look {
  at: number
  foreground: number
  windows: TermWindow[]
  hidden: number[] // windows the script just hid
}

export interface Proc {
  pid: number
  ppid: number
  name: string
  created: number // ms
  cmd: string
}

export type StrayVerdict = { hide: true; why: string; program: Proc } | { hide: false; why: string }

export const WT_CLASS = 'CASCADIA_HOSTING_WINDOW_CLASS'
export const CLASSIC_CLASS = 'ConsoleWindowClass'
export const WATCH_EVERY_MS = 2000
export const NEIGHBOUR_MS = 3000

// Programs that mean the owner started what is under them (a terminal, the desktop, a shell window of his).
const OWNER_STARTERS = /^(?:WindowsTerminal|OpenConsole|explorer|wt|Code|devenv|ConEmu64|ConEmu|mintty|alacritty|wezterm-gui)\.exe$/i
const CONSOLE_HOSTS = /^(?:OpenConsole|conhost|WindowsTerminal)\.exe$/i
const SCHEDULER_OR_WMI = /^(?:svchost|WmiPrvSE|taskeng|taskhostw)\.exe$/i

export function parseLook(text: string): Look | null {
  let look: Look | null = null
  for (const line of text.split(/\r?\n/)) {
    const f = line.split('|')
    if (f[0] === 'L') look = { at: Number(f[1]) || 0, foreground: Number(f[2]) || 0, windows: [], hidden: [] }
    else if (f[0] === 'W' && look && f.length >= 4) {
      look.windows.push({ hwnd: Number(f[1]), cls: f[2], pids: f[3].split(',').map(Number).filter((n) => n > 0), title: f.slice(4).join('|') })
    } else if (f[0] === 'H' && look) look.hidden.push(Number(f[1]))
  }
  return look
}

/** Windows the owner has used: ones that came back to the front after having been behind. They are never hidden. */
export function noteFocus(look: Look, state: { behind: Set<number>; used: Set<number> }): void {
  for (const w of look.windows) {
    if (w.hwnd === look.foreground) {
      if (state.behind.has(w.hwnd)) state.used.add(w.hwnd)
    } else state.behind.add(w.hwnd)
  }
}

const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Whether a command line names a path inside one of the folders: the folder itself, or a sibling named after it with a
 * dash (a project's work copy: C:\VibeArea\Evani.Dev-studio for C:\VibeArea\Evani.Dev). A whole folder name only:
 * C:\VibeArea\Evani does not cover C:\VibeArea\Evani.Dev.
 */
export function cmdInFolders(cmd: string, folders: readonly string[]): string | null {
  const c = norm(cmd)
  for (const f of folders) {
    const n = norm(f)
    if (n.length < 4 || !/\\/.test(n)) continue
    if (new RegExp(`${escapeRe(n)}(?:-[^\\\\"' ]+)?(?:[\\\\"' ]|$)`).test(c)) return f
  }
  return null
}

/**
 * How a program was started: 'evani' (under Evani.App or its helper host), 'outside' (Task Scheduler or WMI, with a
 * command line in a project folder), or null (the owner's, or not provable). Parents must be older than their child
 * (a reused pid is not a parent).
 */
export function startedBy(p: Proc, procs: ReadonlyMap<number, Proc>, roots: ReadonlySet<number>, folders: readonly string[]): { by: 'evani' | 'outside'; folder?: string } | null {
  let folder = cmdInFolders(p.cmd, folders)
  let cur: Proc | undefined = p
  for (let i = 0; i < 25 && cur; i++) {
    if (roots.has(cur.pid)) return { by: 'evani' }
    const parent = procs.get(cur.ppid)
    if (!parent || parent.created > cur.created) {
      // The parent is gone (or the pid was reused): only a program in a project folder, under a service, is provable.
      return null
    }
    if (roots.has(parent.pid)) return { by: 'evani' }
    if (OWNER_STARTERS.test(parent.name)) return null
    if (SCHEDULER_OR_WMI.test(parent.name)) return folder ? { by: 'outside', folder } : null
    folder ??= cmdInFolders(parent.cmd, folders)
    cur = parent
  }
  return null
}

/** Whether one terminal window is a project's empty background console that may be hidden. */
export function strayDecision(
  w: TermWindow,
  procs: ReadonlyMap<number, Proc>,
  ctx: { roots: ReadonlySet<number>; folders: readonly string[]; used: ReadonlySet<number> }
): StrayVerdict {
  if (w.cls !== WT_CLASS && w.cls !== CLASSIC_CLASS) return { hide: false, why: 'not a terminal window' }
  if (ctx.used.has(w.hwnd)) return { hide: false, why: 'the owner has used it' }
  if (w.pids.length !== 1) return { hide: false, why: w.pids.length ? 'it has more than one tab' : 'no program found behind it' }
  const host = procs.get(w.pids[0])
  if (!host) return { hide: false, why: 'its program is gone' }
  // The programs the window shows.
  let programs: Proc[]
  if (w.cls === CLASSIC_CLASS) {
    // A classic console window belongs to its conhost; the program is conhost's parent.
    const p = /^conhost\.exe$/i.test(host.name) ? procs.get(host.ppid) : host
    programs = p ? [p] : []
  } else if (/^OpenConsole\.exe$/i.test(host.name)) {
    // Windows Terminal's console host owns the window: the program is whatever console program started with it.
    programs = [...procs.values()].filter((p) => Math.abs(p.created - host.created) <= NEIGHBOUR_MS && !CONSOLE_HOSTS.test(p.name) && p.pid !== host.pid && !SCHEDULER_OR_WMI.test(p.name))
    // ...without the programs those started (a server under its PowerShell), which are the same start.
    programs = programs.filter((p) => !programs.some((q) => q.pid === p.ppid))
  } else programs = [host]
  if (!programs.length) return { hide: false, why: 'no program found behind it' }
  let first: { by: 'evani' | 'outside'; folder?: string } | null = null
  for (const p of programs) {
    const s = startedBy(p, procs, ctx.roots, ctx.folders)
    if (!s) return { hide: false, why: `${p.name} (pid ${p.pid}) isn't provably Evani's or a project's` }
    first ??= s
  }
  const program = programs[0]
  const why = first!.by === 'evani' ? 'started by Evani.App or a helper' : `started by Task Scheduler or WMI from ${first!.folder}`
  return { hide: true, why, program }
}

/** The log line for one hidden window. */
export function hideLine(w: TermWindow, v: StrayVerdict & { hide: true }, at = new Date()): string {
  return `${at.toISOString()} hid an empty console window (${w.cls === WT_CLASS ? 'Windows Terminal' : 'console'} ${w.hwnd}, "${w.title}"): ${v.program.name} pid ${v.program.pid}, ${v.why}; nothing was stopped. ${v.program.cmd.slice(0, 300)}`
}

// The watcher: lists terminal windows each look, hides the ones in the hide file (one window handle per line; the file
// is emptied once done), and ends when Evani.App ($Parent) has gone. No window of its own (started hidden).
// It prints per look:  L|<ms>|<foreground hwnd>   W|<hwnd>|<class>|<pid,pid>|<title>   H|<hwnd> (hidden just now)
export const STRAY_WATCH_SCRIPT = String.raw`param([int]$Parent = 0, [int]$Every = 2000, [string]$HideFile = '')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class EvaniStray {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassNameW(h, s, 256); return s.ToString(); }
  public static string Look() {
    var tops = new List<IntPtr>();
    var tabs = new Dictionary<long, List<uint>>();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      string c = Cls(h);
      if (c == "CASCADIA_HOSTING_WINDOW_CLASS" || c == "ConsoleWindowClass") { if (IsWindowVisible(h)) tops.Add(h); }
      else if (c == "PseudoConsoleWindow") {
        long owner = GetWindow(h, 4).ToInt64(); // GW_OWNER: the Windows Terminal window showing it
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (!tabs.ContainsKey(owner)) tabs[owner] = new List<uint>();
        tabs[owner].Add(pid);
      }
      return true;
    }, IntPtr.Zero);
    var sb = new StringBuilder();
    sb.Append("L|").Append(Environment.TickCount).Append('|').Append(GetForegroundWindow().ToInt64()).Append('\n');
    foreach (var h in tops) {
      string c = Cls(h);
      var t = new StringBuilder(512); GetWindowTextW(h, t, 512);
      var pids = new List<string>();
      if (c == "ConsoleWindowClass") { uint pid; GetWindowThreadProcessId(h, out pid); pids.Add(pid.ToString()); }
      else if (tabs.ContainsKey(h.ToInt64())) foreach (var p in tabs[h.ToInt64()]) pids.Add(p.ToString());
      sb.Append("W|").Append(h.ToInt64()).Append('|').Append(c).Append('|').Append(string.Join(",", pids)).Append('|').Append(t.ToString().Replace("\n", " ")).Append('\n');
    }
    return sb.ToString();
  }
  // Hides one window if it is still a visible terminal window; never closes it.
  public static bool Hide(long hwnd) {
    var h = new IntPtr(hwnd);
    string c = Cls(h);
    if ((c != "CASCADIA_HOSTING_WINDOW_CLASS" && c != "ConsoleWindowClass") || !IsWindowVisible(h)) return false;
    return ShowWindow(h, 0); // SW_HIDE
  }
}
'@
$parentProc = $null
if ($Parent -gt 0) { try { $parentProc = Get-Process -Id $Parent } catch { exit 0 } }
while ($true) {
  if ($parentProc -ne $null -and $parentProc.HasExited) { exit 0 }
  # Hide first, so the look below already shows the result.
  $hid = ''
  if ($HideFile -and (Test-Path -LiteralPath $HideFile)) {
    $want = @(Get-Content -LiteralPath $HideFile | Where-Object { $_ -match '^\d+$' })
    if ($want.Count) { Set-Content -LiteralPath $HideFile -Value '' -Encoding ascii }
    foreach ($w in $want) { if ([EvaniStray]::Hide([int64]$w)) { $hid += "H|$w" + [char]10 } }
  }
  $out = [EvaniStray]::Look() + $hid
  try { [Console]::Out.Write($out); [Console]::Out.Flush() } catch { exit 0 }
  Start-Sleep -Milliseconds $Every
}
`
