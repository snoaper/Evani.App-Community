// Evani.Live Stream: the shared screen's size while live (Windows only; the tab's "Screen size while
// live", off unless picked). Without Electron: liveStream.ts runs it through the stream's own helper
// (liveHelperCore.ts, whose C# includes LIVE_DISPLAY_CS below); tests/liveDisplay.test.mjs runs the
// logic against a mocked display API, so a test never changes a real screen.
//
//   - the screen: the shared screen, or the screen the shared window is on;
//   - the sizes offered are the ones Windows lists for that screen (EnumDisplaySettingsEx), at the
//     screen's current refresh rate where it has it;
//   - the switch is temporary: ChangeDisplaySettingsEx without CDS_UPDATEREGISTRY, so Windows' saved
//     size is untouched and a restart brings it back anyway;
//   - the previous size (width, height, refresh, colour depth, turn) is written to disk before the
//     switch, and put back when the stream ends or fails, when the app quits, by the helper itself if
//     Evani.App goes away (its input closes), and on the next start if a restore is still pending.
//     A pending restore only acts while the screen is still at the size we set: a size the owner
//     picked since (or a restart) is left alone;
//   - anything that fails leaves the stream at the current size, with one plain line saying why.

import fs from 'node:fs'
import path from 'node:path'
import type { LiveScreenSize } from '../shared/liveStream'

export const LIVE_DISPLAY_CS = String.raw`
public static class EvDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
    public int dmFields;
    public int dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
    public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels;
    public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
    public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
  }
  [StructLayout(LayoutKind.Sequential)] struct DRECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct MINFO { public int cbSize; public DRECT rcMonitor; public DRECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsEx(string dev, int mode, ref DEVMODE dm, int flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string dev, ref DEVMODE dm, IntPtr hwnd, int flags, IntPtr param);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "ChangeDisplaySettingsExW")] static extern int ChangeDisplaySettingsExNull(string dev, IntPtr dm, IntPtr hwnd, int flags, IntPtr param);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr m, ref MINFO mi);

  const int DM_ORIENT = 0x80, DM_BPP = 0x40000, DM_W = 0x80000, DM_H = 0x100000, DM_HZ = 0x400000;
  // What this helper switched, and what each screen was before: put back when the helper ends.
  static readonly Dictionary<string, DEVMODE> before = new Dictionary<string, DEVMODE>();

  static DEVMODE Blank() { DEVMODE d = new DEVMODE(); d.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE)); return d; }
  static string Mode(DEVMODE d) {
    return "{\"width\":" + d.dmPelsWidth + ",\"height\":" + d.dmPelsHeight + ",\"hz\":" + d.dmDisplayFrequency
      + ",\"bpp\":" + d.dmBitsPerPel + ",\"orientation\":" + d.dmDisplayOrientation + "}";
  }
  static string Result(int code) { return "{\"ok\":" + (code == 0 ? "true" : "false") + ",\"code\":" + code + "}"; }

  // A screen's size now, Windows' saved size, and every size it offers (distinct, one colour depth).
  public static string Info(string dev) {
    DEVMODE cur = Blank();
    if (!EnumDisplaySettingsEx(dev, -1, ref cur, 0)) return "null";
    DEVMODE reg = Blank();
    bool hasReg = EnumDisplaySettingsEx(dev, -2, ref reg, 0);
    StringBuilder sb = new StringBuilder("{\"device\":").Append(EvLive.J(dev)).Append(",\"current\":").Append(Mode(cur))
      .Append(",\"registry\":").Append(hasReg ? Mode(reg) : "null").Append(",\"modes\":[");
    HashSet<string> seen = new HashSet<string>();
    bool first = true;
    for (int i = 0; i < 4000; i++) {
      DEVMODE m = Blank();
      if (!EnumDisplaySettingsEx(dev, i, ref m, 0)) break;
      if (m.dmBitsPerPel != cur.dmBitsPerPel) continue;
      string k = m.dmPelsWidth + "x" + m.dmPelsHeight + "@" + m.dmDisplayFrequency;
      if (!seen.Add(k)) continue;
      if (!first) sb.Append(',');
      first = false;
      sb.Append("{\"width\":").Append(m.dmPelsWidth).Append(",\"height\":").Append(m.dmPelsHeight).Append(",\"hz\":").Append(m.dmDisplayFrequency).Append('}');
    }
    return sb.Append("]}").ToString();
  }

  // The screen a window is on (the nearest one).
  public static string OfWindow(long hwnd) {
    MINFO mi = new MINFO();
    mi.cbSize = Marshal.SizeOf(typeof(MINFO));
    IntPtr m = MonitorFromWindow(new IntPtr(hwnd), 2);
    if (m == IntPtr.Zero || !GetMonitorInfo(m, ref mi)) return "null";
    return "{\"device\":" + EvLive.J(mi.szDevice) + ",\"handle\":\"" + m.ToInt64() + "\"}";
  }

  // The switch: tested first, then made for now only (flags 0: never written to Windows' saved size).
  public static string Set(string dev, int w, int h, int hz) {
    DEVMODE cur = Blank();
    if (!EnumDisplaySettingsEx(dev, -1, ref cur, 0)) return Result(-5);
    DEVMODE d = cur;
    d.dmPelsWidth = w;
    d.dmPelsHeight = h;
    d.dmFields = DM_W | DM_H;
    if (hz > 0) { d.dmDisplayFrequency = hz; d.dmFields |= DM_HZ; }
    int t = ChangeDisplaySettingsEx(dev, ref d, IntPtr.Zero, 2, IntPtr.Zero);
    if (t != 0) return Result(t);
    bool had = before.ContainsKey(dev);
    if (!had) before[dev] = cur;
    int r = ChangeDisplaySettingsEx(dev, ref d, IntPtr.Zero, 0, IntPtr.Zero);
    if (r != 0 && !had) before.Remove(dev);
    return Result(r);
  }

  static int Put(string dev, int w, int h, int hz, int bpp, int orient) {
    DEVMODE d = Blank();
    if (!EnumDisplaySettingsEx(dev, -1, ref d, 0)) return -5;
    d.dmPelsWidth = w;
    d.dmPelsHeight = h;
    d.dmFields = DM_W | DM_H;
    if (hz > 0) { d.dmDisplayFrequency = hz; d.dmFields |= DM_HZ; }
    if (bpp > 0) { d.dmBitsPerPel = bpp; d.dmFields |= DM_BPP; }
    if (orient >= 0 && orient <= 3) { d.dmDisplayOrientation = orient; d.dmFields |= DM_ORIENT; }
    return ChangeDisplaySettingsEx(dev, ref d, IntPtr.Zero, 0, IntPtr.Zero);
  }

  // Back: Windows' saved size (w = 0), or exactly the size given.
  public static string Restore(string dev, int w, int h, int hz, int bpp, int orient) {
    int r = w <= 0 ? ChangeDisplaySettingsExNull(dev, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero) : Put(dev, w, h, hz, bpp, orient);
    if (r == 0) before.Remove(dev);
    return Result(r);
  }

  // The helper ending (its input closed: Evani.App quit or went away): what it switched goes back.
  public static void RestoreAll() {
    foreach (KeyValuePair<string, DEVMODE> kv in new List<KeyValuePair<string, DEVMODE>>(before)) {
      try { DEVMODE d = kv.Value; Put(kv.Key, d.dmPelsWidth, d.dmPelsHeight, d.dmDisplayFrequency, d.dmBitsPerPel, d.dmDisplayOrientation); } catch { }
    }
    before.Clear();
  }
}
`

// The helper's loop lines for these (liveHelperCore.ts LIVE_HELPER_SCRIPT).
export const LIVE_DISPLAY_OPS = [
  "      'displayInfo' { $r = [EvDisplay]::Info([string]$q.device) }",
  "      'displayOfWindow' { $r = [EvDisplay]::OfWindow([long]$q.handle) }",
  "      'displaySet' { $r = [EvDisplay]::Set([string]$q.device, [int]$q.width, [int]$q.height, [int]$q.hz) }",
  "      'displayRestore' { $r = [EvDisplay]::Restore([string]$q.device, [int]$q.width, [int]$q.height, [int]$q.hz, [int]$q.bpp, [int]$q.orientation) }"
]

// ---- Shapes, checked ----

export interface DisplayMode {
  width: number
  height: number
  hz: number
  bpp: number
  orientation: number // 0..3: Windows' turn (0 = not turned)
}

export interface SizeAt {
  width: number
  height: number
  hz: number
}

export interface DisplayInfo {
  device: string
  current: DisplayMode
  registry: DisplayMode | null // Windows' saved size
  modes: SizeAt[]
}

const DEVICE = /^\\\\\.\\DISPLAY\d{1,3}$/
export const isDisplayDevice = (v: unknown): v is string => typeof v === 'string' && DEVICE.test(v)
const n = (v: unknown, max = 100_000) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : 0)

function modeOf(raw: any): DisplayMode | null {
  if (!raw || typeof raw !== 'object') return null
  const m = { width: n(raw.width), height: n(raw.height), hz: n(raw.hz, 1000), bpp: n(raw.bpp, 64), orientation: n(raw.orientation, 3) }
  return m.width > 0 && m.height > 0 ? m : null
}

export function displayInfoOf(raw: any): DisplayInfo | null {
  if (!raw || typeof raw !== 'object' || !isDisplayDevice(raw.device)) return null
  const current = modeOf(raw.current)
  if (!current) return null
  const modes = (Array.isArray(raw.modes) ? raw.modes : [])
    .slice(0, 4000)
    .map((m: any) => ({ width: n(m?.width), height: n(m?.height), hz: n(m?.hz, 1000) }))
    .filter((m: SizeAt) => m.width > 0 && m.height > 0)
  return { device: raw.device, current, registry: modeOf(raw.registry), modes }
}

export function windowDisplayOf(raw: any): string | null {
  return raw && typeof raw === 'object' && isDisplayDevice(raw.device) ? raw.device : null
}

export function displayResultOf(raw: any): { ok: boolean; code: number } {
  const code = raw && typeof raw.code === 'number' && Number.isFinite(raw.code) ? Math.round(raw.code) : -1
  return { ok: raw?.ok === true && code === 0, code }
}

// ---- The choice ----

const MIN_W = 640
const MIN_H = 480

// The sizes a screen offers, each once, largest first.
export function sizeChoices(info: Pick<DisplayInfo, 'modes'>): { width: number; height: number }[] {
  const seen = new Map<string, { width: number; height: number }>()
  for (const m of info.modes) if (m.width >= MIN_W && m.height >= MIN_H) seen.set(`${m.width}x${m.height}`, { width: m.width, height: m.height })
  return [...seen.values()].sort((a, b) => b.width * b.height - a.width * a.height || b.width - a.width)
}

// The size to switch to: the one asked for, at the screen's current refresh rate if it has it there,
// else the highest it has at that size. Null: the screen doesn't offer that size.
export function targetMode(info: Pick<DisplayInfo, 'modes' | 'current'>, want: { width: number; height: number }): SizeAt | null {
  const at = info.modes.filter((m) => m.width === want.width && m.height === want.height)
  if (!at.length) return null
  const same = at.find((m) => m.hz === info.current.hz)
  const hz = same ? same.hz : Math.max(...at.map((m) => m.hz))
  return { width: want.width, height: want.height, hz }
}

export const sizeWords = (m: { width: number; height: number }): string => `${m.width} × ${m.height}`

export function codeWords(code: number): string {
  if (code === -2) return 'that size isn’t supported'
  if (code === 1) return 'it needs a restart'
  if (code === -1) return 'the display driver refused'
  if (code === -5) return 'the screen couldn’t be found'
  return `Windows code ${code}`
}

// The share's kind decides whether a screen size applies at all: a screen, or a window (the screen
// it's on). Off, a camera or the test picture: nothing changes.
export type ScreenTarget = { kind: 'screen'; handle: string } | { kind: 'window'; handle: string }
export function screenTargetOf(sourceId: string | null): ScreenTarget | null {
  const m = sourceId ? /^(screen|window):(\d{1,20})$/.exec(sourceId) : null
  return m ? { kind: m[1] as 'screen' | 'window', handle: m[2] } : null
}
export function screenSizePlan(size: LiveScreenSize | undefined, sourceId: string | null): (ScreenTarget & { want: { width: number; height: number } }) | null {
  const t = size?.on ? screenTargetOf(sourceId) : null
  return t ? { ...t, want: { width: size!.width, height: size!.height } } : null
}

// ---- Switch and restore (the display API and the store are given: tests mock both) ----

export interface ScreenApi {
  info(device: string): Promise<DisplayInfo | null>
  set(device: string, mode: SizeAt): Promise<{ ok: boolean; code: number }>
  restore(device: string, mode: DisplayMode | null): Promise<{ ok: boolean; code: number }> // null: Windows' saved size
}

export interface PendingScreen {
  device: string
  previous: DisplayMode
  applied: SizeAt
  at: number
  tries: number
}

export interface PendingStore {
  read(): PendingScreen | null
  write(p: PendingScreen): void
  clear(): void
}

export function pendingOf(raw: any): PendingScreen | null {
  if (!raw || typeof raw !== 'object' || !isDisplayDevice(raw.device)) return null
  const previous = modeOf(raw.previous)
  const a = raw.applied
  if (!previous || !a || n(a.width) <= 0 || n(a.height) <= 0) return null
  return { device: raw.device, previous, applied: { width: n(a.width), height: n(a.height), hz: n(a.hz, 1000) }, at: n(raw.at, Number.MAX_SAFE_INTEGER), tries: n(raw.tries, 100) }
}

export function memoryStore(): PendingStore & { value: PendingScreen | null } {
  const s = {
    value: null as PendingScreen | null,
    read: () => (s.value ? { ...s.value } : null),
    write: (p: PendingScreen) => void (s.value = { ...p }),
    clear: () => void (s.value = null)
  }
  return s
}

// On disk (live-studio/screen-restore.json), written whole and renamed into place.
export function fileStore(file: string): PendingStore {
  return {
    read() {
      try {
        return pendingOf(JSON.parse(fs.readFileSync(file, 'utf8')))
      } catch {
        return null
      }
    },
    write(p) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(p))
      fs.renameSync(`${file}.tmp`, file)
    },
    clear() {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // Gone already.
      }
    }
  }
}

const sameSize = (a: { width: number; height: number }, b: { width: number; height: number }) => a.width === b.width && a.height === b.height
const sameMode = (a: DisplayMode, b: DisplayMode) => sameSize(a, b) && a.hz === b.hz && a.orientation === b.orientation && a.bpp === b.bpp
const MAX_TRIES = 3

export type SwitchResult = { changed: true; mode: SizeAt; previous: DisplayMode; words: string } | { changed: false; words: string | null }

// Before the capture starts. Never throws: a failure is the words for the one plain line.
export async function switchScreen(api: ScreenApi, store: PendingStore, o: { device: string; want: { width: number; height: number }; now?: number }): Promise<SwitchResult> {
  const keep = (why: string) => `${why}, so the stream starts at the current screen size.`
  try {
    // A switch never restored yet (a crash): put that back first, so it isn't taken as "before".
    if (store.read()) await restoreScreen(api, store)
    const info = await api.info(o.device)
    if (!info) return { changed: false, words: keep('The screen size couldn’t be read') }
    const target = targetMode(info, o.want)
    if (!target) return { changed: false, words: keep(`This screen doesn’t offer ${sizeWords(o.want)}`) }
    if (sameSize(info.current, target)) return { changed: false, words: null }
    store.write({ device: o.device, previous: info.current, applied: target, at: o.now ?? Date.now(), tries: 0 })
    let r: { ok: boolean; code: number }
    try {
      r = await api.set(o.device, target)
    } catch (e) {
      r = { ok: false, code: -1 }
      void e
    }
    if (!r.ok) {
      // Windows tests a size before it switches: a refusal changed nothing. Only if the screen did
      // change after all does the restore stay pending.
      const now = await api.info(o.device).catch(() => null)
      if (!now || !sameSize(now.current, target)) store.clear()
      else await restoreScreen(api, store)
      return { changed: false, words: keep(`The screen couldn’t switch to ${sizeWords(target)} (${codeWords(r.code)})`) }
    }
    return { changed: true, mode: target, previous: info.current, words: `Your screen is at ${sizeWords(target)} while you’re live; it goes back to ${sizeWords(info.current)} when the stream ends.` }
  } catch (e) {
    return { changed: false, words: keep(`The screen size couldn’t be changed (${e instanceof Error ? e.message : String(e)})`) }
  }
}

export type RestoreResult = { restored: boolean; words: string | null }

// After the stream (stopped, failed, the app quitting) and at start if one is pending. Never throws.
export async function restoreScreen(api: ScreenApi, store: PendingStore): Promise<RestoreResult> {
  const p = store.read()
  if (!p) return { restored: false, words: null }
  const giveUp = (words: string | null): RestoreResult => {
    if (p.tries + 1 >= MAX_TRIES) store.clear()
    else store.write({ ...p, tries: p.tries + 1 })
    return { restored: false, words }
  }
  const failed = `The screen size couldn’t be put back to ${sizeWords(p.previous)}. Change it in Windows’ Display settings (a restart also brings it back).`
  try {
    const info = await api.info(p.device)
    if (!info) return giveUp(null) // the screen isn't there now: try again later
    // Only while it is still at our size: a size picked since, or a restart, is left alone.
    if (!sameSize(info.current, p.applied)) {
      store.clear()
      return { restored: false, words: null }
    }
    const saved = info.registry && sameMode(info.registry, p.previous)
    let r = await api.restore(p.device, saved ? null : p.previous).catch(() => ({ ok: false, code: -1 }))
    // the other way if that one fails: the exact size, or Windows' saved one
    if (!r.ok) r = await api.restore(p.device, saved ? p.previous : null).catch(() => ({ ok: false, code: -1 }))
    if (!r.ok) return giveUp(failed)
    store.clear()
    return { restored: true, words: `Your screen is back to ${sizeWords(p.previous)}.` }
  } catch {
    return giveUp(failed)
  }
}
