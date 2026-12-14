// Unhide a hidden test browser (src/shared/reveal.ts says what it is;
// reveal.ts wires it to Electron). The pure parts, so tests load them:
//
//   browserFlags    what its command line says: headless, its debugging port,
//                   its profile folder
//   parseLook       one PowerShell look: the command line, its top-level
//                   windows, the screens and the main screen's work area
//   hiddenWindows   its real browser windows that are hidden or off every screen
//   classify        window (show the real window), live (watch its page over
//                   its debugging port), none (nothing to show), or null (it
//                   isn't hidden: nothing to offer)
//   revealPlace     where a shown window goes (on the main screen, never moved
//                   by anything but this)
//   pickPage        which page a live view watches
//   followPage      which page it watches as the test opens, navigates and
//                   closes tabs (the newest real page)
//   shotClip        its first picture, scaled down like the live frames
//   REVEAL_CSHARP,  the Win32 calls (no new dependencies): list a process's
//   revealScript    windows, show one without activating it, put it back
//
// Nothing here ever focuses a window, clicks, types or moves the pointer.

import { argv } from './procOutsideCore'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface WinFact {
  pid: number
  hwnd: number
  visible: boolean
  iconic: boolean
  rect: Rect
  cls: string
  title: string
}

export interface Look {
  cmds: Map<number, string> // pid -> its command line ('' when Windows hides it)
  starts: Map<number, string> // pid -> when it started (ticks): the same process, not a reused id
  windows: WinFact[]
  monitors: Rect[]
  workArea: Rect | null // the main screen's, without the taskbar
}

// ---- The command line ----

export interface BrowserFlags {
  headless: boolean
  port: number | null // --remote-debugging-port=N (0: Chrome picks one and writes it to DevToolsActivePort)
  pipe: boolean // --remote-debugging-pipe (Playwright): nothing else can attach
  userDataDir: string | null
}

function flag(w: string[], name: string): string | null {
  for (let i = 0; i < w.length; i++) {
    const a = w[i]
    if (a === name) return w[i + 1] && !w[i + 1].startsWith('--') ? w[i + 1] : ''
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1).replace(/^"|"$/g, '')
  }
  return null
}

export function browserFlags(cmd: string): BrowserFlags {
  const w = argv(cmd || '')
  const exe = (w[0] || '').replace(/^.*[\\/]/, '').toLowerCase()
  const headless = flag(w, '--headless') !== null || /^(chrome-headless-shell|headless_shell)(\.exe)?$/.test(exe)
  const p = flag(w, '--remote-debugging-port')
  const n = p === null || p === '' ? NaN : Number(p)
  const port = Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null
  return { headless, port, pipe: w.includes('--remote-debugging-pipe'), userDataDir: flag(w, '--user-data-dir') || null }
}

// DevToolsActivePort: the port on its first line.
export function parseActivePort(text: string): number | null {
  const n = Number(String(text).split(/\r?\n/)[0]?.trim())
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
}

// ---- The look ----

const int = (s: string | undefined): number => {
  const n = Number(s)
  return Number.isFinite(n) ? Math.trunc(n) : NaN
}
const rectOf = (l: string, t: string, r: string, b: string): Rect | null => {
  const [x, y, x2, y2] = [int(l), int(t), int(r), int(b)]
  return [x, y, x2, y2].every(Number.isFinite) ? { x, y, width: x2 - x, height: y2 - y } : null
}

// Lines: "P\t<pid>\t<command line, base64 UTF-8>", "W\t<pid>\t<hwnd>\t<visible>\t<iconic>\t<l>\t<t>\t<r>\t<b>\t<class>\t<title>",
// "M\t<l>\t<t>\t<r>\t<b>" per screen, "A\t<l>\t<t>\t<r>\t<b>" the main screen's work area.
export function parseLook(text: string): Look {
  const look: Look = { cmds: new Map(), starts: new Map(), windows: [], monitors: [], workArea: null }
  for (const line of String(text).split(/\r?\n/)) {
    const f = line.split('\t')
    if (f[0] === 'P') {
      const pid = int(f[1])
      if (pid > 0) {
        look.cmds.set(pid, f[2] === '*' ? '*' : f[2] ? Buffer.from(f[2], 'base64').toString('utf8') : '')
        if (f[3]) look.starts.set(pid, f[3])
      }
    } else if (f[0] === 'W' && f.length >= 11) {
      const pid = int(f[1])
      const hwnd = int(f[2])
      const rect = rectOf(f[5], f[6], f[7], f[8])
      if (pid > 0 && hwnd > 0 && rect) look.windows.push({ pid, hwnd, visible: f[3] === '1', iconic: f[4] === '1', rect, cls: f[9], title: f.slice(10).join('\t') })
    } else if (f[0] === 'M' || f[0] === 'A') {
      const r = rectOf(f[1], f[2], f[3], f[4])
      if (r && r.width > 0 && r.height > 0) {
        if (f[0] === 'M') look.monitors.push(r)
        else look.workArea = r
      }
    }
  }
  return look
}

// ---- Which windows ----

// A browser's real windows (not its many hidden helper windows): Chromium's or Firefox's, titled, a real size.
const BROWSER_CLASS = /^(Chrome_WidgetWin_\d+|MozillaWindowClass)$/
const MIN_W = 200
const MIN_H = 150
// Less than this much of it on any screen counts as off-screen.
const SEEN_W = 120
const SEEN_H = 80

function overlap(a: Rect, b: Rect): { width: number; height: number } {
  return {
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  }
}

export function onScreen(r: Rect, monitors: readonly Rect[]): boolean {
  return monitors.some((m) => {
    const o = overlap(r, m)
    return o.width >= Math.min(SEEN_W, r.width) && o.height >= Math.min(SEEN_H, r.height)
  })
}

function realWindow(w: WinFact): boolean {
  // A minimised window's rect is Windows' parking spot (-32000): its size says nothing.
  return BROWSER_CLASS.test(w.cls) && !!w.title.trim() && (w.iconic || (w.rect.width >= MIN_W && w.rect.height >= MIN_H))
}

// Its real windows you can't see: hidden, minimised, or off every screen.
export function hiddenWindows(pid: number, look: Look): WinFact[] {
  return look.windows.filter((w) => w.pid === pid && realWindow(w) && (!w.visible || w.iconic || !onScreen(w.rect, look.monitors))).slice(0, 4)
}

function seenWindows(pid: number, look: Look): WinFact[] {
  return look.windows.filter((w) => w.pid === pid && realWindow(w) && w.visible && !w.iconic && onScreen(w.rect, look.monitors))
}

// How it can be shown: its real window, a live view over its port, or not at all (null: it isn't hidden).
// A headless browser is never shown by its window: headless Chrome keeps a
// hidden, titled stand-in window that draws nothing real (seen on Chrome 14x),
// so showing it would show nothing and could upset the test. Its page is
// watched over its port instead, or not at all.
export function classify(pid: number, look: Look, port: number | null): 'window' | 'live' | 'none' | null {
  const flags = browserFlags(look.cmds.get(pid) ?? '')
  if (flags.headless) return port ? 'live' : 'none'
  if (hiddenWindows(pid, look).length) return 'window'
  if (seenWindows(pid, look).length) return null
  return port ? 'live' : null
}

// ---- Where a shown window goes ----

// On the main screen's work area, bottom left, its own size if it fits (at most
// about half the screen), cascaded when there are several. `size` (test runs
// only) makes it that small.
export function revealPlace(win: Rect, area: Rect, i = 0, size?: { width: number; height: number }): Rect {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
  const maxW = Math.max(320, Math.round(area.width * 0.55))
  const maxH = Math.max(240, Math.round(area.height * 0.65))
  const width = size ? size.width : clamp(win.width > 0 ? win.width : 1024, Math.min(480, maxW), maxW)
  const height = size ? size.height : clamp(win.height > 0 ? win.height : 768, Math.min(360, maxH), maxH)
  const gap = 16
  const step = 28 * i
  return {
    x: Math.round(area.x + gap + step),
    y: Math.round(Math.max(area.y, area.y + area.height - height - gap - step)),
    width: Math.round(width),
    height: Math.round(height)
  }
}

// ---- A live view's page ----

export interface CdpTarget {
  id?: string
  type?: string
  url?: string
  title?: string
  webSocketDebuggerUrl?: string
}

// Its first real page (about:blank only if there's nothing else), on this computer, on that port.
export function pickPage(list: unknown, port: number): CdpTarget | null {
  const pages = (Array.isArray(list) ? (list as CdpTarget[]) : []).filter(
    (t) =>
      t &&
      t.type === 'page' &&
      typeof t.webSocketDebuggerUrl === 'string' &&
      !String(t.url ?? '').startsWith('devtools://') &&
      new RegExp(`^ws://(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}/devtools/page/`).test(t.webSocketDebuggerUrl)
  )
  return pages.find((t) => t.url && t.url !== 'about:blank') ?? pages[0] ?? null
}

// A page target this live view may watch: a page (never DevTools itself), with
// its socket on this computer, on that port.
export function pageSocket(id: string, port: number): string | null {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? `ws://127.0.0.1:${port}/devtools/page/${id}` : null
}

// The browser's own socket from /json/version, only on this computer and that port.
export function browserSocket(version: unknown, port: number): string | null {
  const url = (version as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl
  return typeof url === 'string' && new RegExp(`^ws://(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}/devtools/browser/[A-Za-z0-9_-]+$`).test(url) ? url : null
}

// One of the browser's tabs, as the live view keeps them. seq: the order they
// were seen in (higher is newer).
export interface PageInfo {
  id: string
  url: string
  title: string
  seq: number
}

// A page showing something of the test's (not a blank tab, DevTools or the browser's own pages).
export function realPage(url: string): boolean {
  return !!url && url !== 'about:blank' && !/^(devtools|chrome|chrome-extension|chrome-untrusted|edge|about):/i.test(url)
}

// Which tab the live view watches: the newest one showing a real page, so it
// follows a test that opens its page in a new tab (or closes one and opens the
// next). With no real page: the one it watches now while it's open, else the
// newest blank tab; null when there's no tab at all.
export function followPage(current: string | null, pages: readonly PageInfo[]): string | null {
  const watchable = pages.filter((p) => !/^devtools:/i.test(p.url))
  const newest = (list: PageInfo[]) => list.reduce<PageInfo | null>((a, p) => (!a || p.seq > a.seq ? p : a), null)
  const real = newest(watchable.filter((p) => realPage(p.url)))
  if (real) return real.id
  if (current && watchable.some((p) => p.id === current)) return current
  return newest(watchable)?.id ?? null
}

// The tabs in a /json/list answer (newest first there) as PageInfo, oldest first.
export function pagesOf(list: unknown, port: number): PageInfo[] {
  const pages = (Array.isArray(list) ? (list as CdpTarget[]) : []).filter(
    (t) => t && t.type === 'page' && typeof t.id === 'string' && typeof t.webSocketDebuggerUrl === 'string' && !!pickPage([t], port)
  )
  return pages.reverse().map((t, i) => ({ id: t.id!, url: String(t.url ?? ''), title: String(t.title ?? ''), seq: i + 1 }))
}

// The first picture, scaled down to the live frames' size (a full-size picture
// of a big, high-density test page can be tens of megapixels). From
// Page.getLayoutMetrics: CSS pixels, and the device pixels per CSS pixel.
export function shotClip(metrics: unknown, max: { width: number; height: number }): { x: number; y: number; width: number; height: number; scale: number } | null {
  const m = metrics as { cssVisualViewport?: Record<string, unknown>; visualViewport?: Record<string, unknown> } | null
  const css = m?.cssVisualViewport
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const width = num(css?.clientWidth)
  const height = num(css?.clientHeight)
  if (width < 1 || height < 1) return null
  const dpr = Math.max(1, num(m?.visualViewport?.clientWidth) / width || 1)
  const scale = Math.min(1, max.width / (width * dpr), max.height / (height * dpr))
  return { x: num(css?.pageX), y: num(css?.pageY), width, height, scale: Math.max(0.05, Math.round(scale * 1000) / 1000) }
}

// ---- Win32 (one short PowerShell per look or action) ----

export const REVEAL_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class VdReveal {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  delegate bool MonProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint a, uint b, ref RECT r, uint c);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40, SWP_NOOWNERZORDER = 0x200;
  // Real pixels on every screen, so a look and a move agree.
  public static void Aware() { try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {} try { SetProcessDPIAware(); } catch {} }
  static string Clean(string s) { return (s ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " "); }
  public static string List(uint pid) {
    StringBuilder o = new StringBuilder();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || GetWindow(h, 4) != IntPtr.Zero) return true; // its own top-level, ownerless windows
      RECT r; GetWindowRect(h, out r);
      StringBuilder c = new StringBuilder(256); GetClassName(h, c, 256);
      StringBuilder t = new StringBuilder(512); GetWindowText(h, t, 512);
      o.Append("W\t" + pid + "\t" + h.ToInt64() + "\t" + (IsWindowVisible(h) ? 1 : 0) + "\t" + (IsIconic(h) ? 1 : 0) + "\t" + r.L + "\t" + r.T + "\t" + r.R + "\t" + r.B + "\t" + Clean(c.ToString()) + "\t" + Clean(t.ToString()) + "\n");
      return true;
    }, IntPtr.Zero);
    return o.ToString();
  }
  public static string Screens() {
    StringBuilder o = new StringBuilder();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr m, IntPtr dc, ref RECT r, IntPtr l) { o.Append("M\t" + r.L + "\t" + r.T + "\t" + r.R + "\t" + r.B + "\n"); return true; }, IntPtr.Zero);
    RECT a = new RECT(); if (SystemParametersInfo(0x30, 0, ref a, 0)) o.Append("A\t" + a.L + "\t" + a.T + "\t" + a.R + "\t" + a.B + "\n");
    return o.ToString();
  }
  static bool Owned(IntPtr h, uint pid) { uint p; GetWindowThreadProcessId(h, out p); return IsWindow(h) && p == pid; }
  // Show it on screen without activating it: never takes focus, never touches the pointer or keyboard.
  public static string Show(long hwnd, uint pid, int x, int y, int w, int hh) {
    IntPtr h = new IntPtr(hwnd);
    if (!Owned(h, pid)) return "gone";
    if (IsIconic(h)) ShowWindow(h, 4); // SW_SHOWNOACTIVATE
    SetWindowPos(h, IntPtr.Zero, x, y, w, hh, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER);
    return IsWindowVisible(h) ? "shown" : "hidden";
  }
  // Put it back exactly as it was: where it was, and hidden or minimised again if it was.
  public static string Restore(long hwnd, uint pid, int l, int t, int r, int b, int wasVisible, int wasIconic) {
    IntPtr h = new IntPtr(hwnd);
    if (!Owned(h, pid)) return "gone";
    if (wasVisible == 0) ShowWindow(h, 0); // SW_HIDE first, so it never sweeps across the screen
    if (wasIconic == 1) { ShowWindow(h, 7); return "back"; } // SW_SHOWMINNOACTIVE
    SetWindowPos(h, IntPtr.Zero, l, t, r - l, b - t, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER);
    return "back";
  }
}
`

const ints = (xs: readonly number[]) => xs.every((n) => Number.isInteger(n) && Math.abs(n) < 2 ** 53)

const PRELUDE = ["$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'", 'Add-Type -TypeDefinition $env:VD_REVEAL_CS', '[VdReveal]::Aware()']

// The look: command lines, windows, screens. Pids only (digits), nothing else gets in.
// `known`: pids whose command line is already known (it never changes): only
// whether they still run is asked, which is much quicker ("P\t<pid>\t*").
export function lookScript(pids: readonly number[], known: readonly number[] = []): string {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))].slice(0, 20)
  if (!list.length) return ''
  const skip = list.filter((p) => known.includes(p))
  return [
    ...PRELUDE,
    `$known = @(${skip.length ? skip.join(',') : ''})`,
    `foreach ($p in @(${list.join(',')})) {`,
    '  $g = Get-Process -Id $p -ErrorAction SilentlyContinue; if (-not $g) { continue }',
    '  $s = 0; try { $s = $g.StartTime.Ticks } catch {}',
    '  if ($known -contains $p) { [Console]::Out.Write("P`t$p`t*`t$s`n"); [Console]::Out.Write([VdReveal]::List([uint32]$p)); continue }',
    '  $c = $null; try { $c = (Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction Stop).CommandLine } catch {}',
    '  if ($c -ne $null) { [Console]::Out.Write("P`t$p`t" + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$c)) + "`t$s`n"); [Console]::Out.Write([VdReveal]::List([uint32]$p)) }',
    '}',
    '[Console]::Out.Write([VdReveal]::Screens())'
  ].join('\n')
}

export interface ShowStep {
  hwnd: number
  pid: number
  to: Rect
}
export interface RestoreStep {
  hwnd: number
  pid: number
  rect: Rect
  visible: boolean
  iconic: boolean
}

export function showScript(steps: readonly ShowStep[]): string {
  const ok = steps.filter((s) => ints([s.hwnd, s.pid, s.to.x, s.to.y, s.to.width, s.to.height]) && s.hwnd > 0 && s.pid > 0 && s.to.width > 0 && s.to.height > 0)
  if (!ok.length) return ''
  return [...PRELUDE, ...ok.map((s) => `[Console]::Out.WriteLine([VdReveal]::Show(${s.hwnd}, ${s.pid}, ${s.to.x}, ${s.to.y}, ${s.to.width}, ${s.to.height}))`)].join('\n')
}

export function restoreScript(steps: readonly RestoreStep[]): string {
  const ok = steps.filter((s) => ints([s.hwnd, s.pid, s.rect.x, s.rect.y, s.rect.width, s.rect.height]) && s.hwnd > 0 && s.pid > 0)
  if (!ok.length) return ''
  return [
    ...PRELUDE,
    ...ok.map(
      (s) =>
        `[Console]::Out.WriteLine([VdReveal]::Restore(${s.hwnd}, ${s.pid}, ${s.rect.x}, ${s.rect.y}, ${s.rect.x + s.rect.width}, ${s.rect.y + s.rect.height}, ${s.visible ? 1 : 0}, ${s.iconic ? 1 : 0}))`
    )
  ].join('\n')
}
