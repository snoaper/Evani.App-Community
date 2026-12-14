// Evani.Live Stream's Windows helper, without Electron (liveStream.ts starts it; tests and
// scripts/live-stream-check.mjs run it in plain Node). A long-lived PowerShell process with a
// little C# that answers one JSON request per line on stdin with one JSON line on stdout (the
// createLineRpc pattern of desktopProbeCore.ts); it exits when its input closes.
//
//   - the screens (handle, place, size, main or not) and the windows worth sharing (visible, not
//     hidden by Windows, not tool palettes or owned dialogs), each with its program;
//   - small pictures of them (320x180 JPEG): the screen copied and shrunk by Windows, a window
//     drawn by Windows itself (PrintWindow with the full content, so browsers and games show);
//   - the microphones;
//   - sound to ffmpeg: what the computer plays (WASAPI loopback) and a microphone, each down its
//     own named pipe as 48 kHz stereo 32-bit float. Windows converts the device's own format
//     (AUTOCONVERTPCM). The pipe is fed by the wall clock: what was captured, then silence for
//     any gap (loopback sends nothing while nothing plays), so ffmpeg's audio never runs slow;
//     anything more than 100 ms behind is dropped, so the sound never drifts late. A device that
//     goes away (headphones unplugged) is reopened; the default device is followed.
//
// Two of these run: one for the picker (lists and pictures; stopped when idle, below-normal
// priority) and one for a stream's sound (its own process, so a slow window picture can never
// stall the sound). Our own code.

import { randomBytes } from 'node:crypto'
import type { LiveMic, LiveSource } from '../shared/liveStream'
import { LIVE_DISPLAY_CS, LIVE_DISPLAY_OPS } from './liveDisplayCore'
import { LIVE_CARDS_CS, LIVE_CARDS_OPS } from './liveCardsCore'

export const LIVE_HELPER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] public class EvMMDeviceEnumerator { }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvEnumerator {
  void EnumAudioEndpoints(int flow, int mask, out IEvDevices devices);
  void GetDefaultAudioEndpoint(int flow, int role, out IEvDevice device);
  void GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IEvDevice device);
}
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvDevices {
  void GetCount(out int n);
  void Item(int i, out IEvDevice device);
}
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvDevice {
  void Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  void OpenPropertyStore(int access, out IEvProps props);
  void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  void GetState(out int state);
}
[StructLayout(LayoutKind.Sequential)] public struct EvPropKey { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Sequential)] public struct EvPropVariant { public ushort vt; public ushort r1, r2, r3; public IntPtr p; public IntPtr p2; }
[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvProps {
  void GetCount(out int n);
  void GetAt(int i, out EvPropKey k);
  void GetValue(ref EvPropKey k, out EvPropVariant v);
}
[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvAudioClient {
  [PreserveSig] int Initialize(int share, uint flags, long buffer, long period, IntPtr format, IntPtr session);
  [PreserveSig] int GetBufferSize(out uint frames);
  [PreserveSig] int GetStreamLatency(out long latency);
  [PreserveSig] int GetCurrentPadding(out uint frames);
  [PreserveSig] int IsFormatSupported(int share, IntPtr format, out IntPtr closest);
  [PreserveSig] int GetMixFormat(out IntPtr format);
  [PreserveSig] int GetDevicePeriod(out long def, out long min);
  [PreserveSig] int Start();
  [PreserveSig] int Stop();
  [PreserveSig] int Reset();
  [PreserveSig] int SetEventHandle(IntPtr h);
  [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o);
}
// IAudioEndpointVolume, only read here (its setters are placeholders, never called).
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvEndpointVolume {
  [PreserveSig] int RegisterControlChangeNotify(IntPtr n);
  [PreserveSig] int UnregisterControlChangeNotify(IntPtr n);
  [PreserveSig] int GetChannelCount(out uint n);
  [PreserveSig] int SetMasterVolumeLevel_(float db, IntPtr ctx);
  [PreserveSig] int SetMasterVolumeLevelScalar_(float v, IntPtr ctx);
  [PreserveSig] int GetMasterVolumeLevel(out float db);
  [PreserveSig] int GetMasterVolumeLevelScalar(out float v);
  [PreserveSig] int SetChannelVolumeLevel_(uint ch, float db, IntPtr ctx);
  [PreserveSig] int SetChannelVolumeLevelScalar_(uint ch, float v, IntPtr ctx);
  [PreserveSig] int GetChannelVolumeLevel(uint ch, out float db);
  [PreserveSig] int GetChannelVolumeLevelScalar(uint ch, out float v);
  [PreserveSig] int SetMute_([MarshalAs(UnmanagedType.Bool)] bool m, IntPtr ctx);
  [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
}
[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvCapture {
  [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong qpc);
  [PreserveSig] int ReleaseBuffer(uint frames);
  [PreserveSig] int GetNextPacketSize(out uint frames);
}

public static class EvLive {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  [StructLayout(LayoutKind.Sequential)]
  struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public int minX, minY, maxX, maxY; public RECT normal; }
  delegate bool MonEnum(IntPtr m, IntPtr dc, ref RECT r, IntPtr d);
  delegate bool WinEnum(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonEnum cb, IntPtr d);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFOEX mi);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool EnumWindows(WinEnum cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetInt(IntPtr h, int a, out int v, int size);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int w, int h);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr d, int dx, int dy, int dw, int dh, IntPtr s, int sx, int sy, int sw, int sh, uint rop);
  [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc, int mode);
  [DllImport("gdi32.dll")] static extern bool PatBlt(IntPtr dc, int x, int y, int w, int h, uint rop);
  [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr dc, int x, int y, IntPtr prev);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr p, uint f, StringBuilder s, ref uint n);
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref EvPropVariant v);

  public static void Init() {
    // Real pixels on every screen (per-monitor DPI aware), so sizes and pictures are exact.
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
  }

  // ---- JSON out ----
  public static string J(string s) {
    if (s == null) return "null";
    StringBuilder b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"') b.Append("\\\"");
      else if (c == '\\') b.Append("\\\\");
      else if (c < 32 || c > 126) b.Append("\\u").Append(((int)c).ToString("x4")); // ASCII only: the console's code page can't spoil it
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
  static string B(bool v) { return v ? "true" : "false"; }

  // ---- Screens ----
  public static string Monitors() {
    StringBuilder sb = new StringBuilder("[");
    bool first = true;
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr m, IntPtr dc, ref RECT r, IntPtr d) {
      MONITORINFOEX mi = new MONITORINFOEX();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (GetMonitorInfo(m, ref mi)) {
        if (!first) sb.Append(',');
        first = false;
        sb.Append("{\"handle\":\"").Append(m.ToInt64()).Append("\",\"device\":").Append(J(mi.szDevice))
          .Append(",\"x\":").Append(mi.rcMonitor.L).Append(",\"y\":").Append(mi.rcMonitor.T)
          .Append(",\"width\":").Append(mi.rcMonitor.R - mi.rcMonitor.L).Append(",\"height\":").Append(mi.rcMonitor.B - mi.rcMonitor.T)
          .Append(",\"primary\":").Append(B((mi.dwFlags & 1) != 0)).Append('}');
      }
      return true;
    }, IntPtr.Zero);
    return sb.Append(']').ToString();
  }

  static bool MonitorRect(IntPtr m, out RECT r) {
    MONITORINFOEX mi = new MONITORINFOEX();
    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
    bool ok = GetMonitorInfo(m, ref mi);
    r = mi.rcMonitor;
    return ok;
  }

  static string ExePath(uint pid) {
    IntPtr p = OpenProcess(0x1000, false, pid);
    if (p == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(1024);
      uint n = 1024;
      return QueryFullProcessImageName(p, 0, sb, ref n) ? sb.ToString() : "";
    } finally { CloseHandle(p); }
  }

  // ---- Windows ----
  public static string Windows() {
    StringBuilder sb = new StringBuilder("[");
    bool first = true;
    IntPtr shell = GetShellWindow();
    uint me = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (h == shell || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true; // owned: dialogs and palettes
      long ex = GetWindowLongPtr(h, -20).ToInt64();
      bool appWindow = (ex & 0x40000) != 0;
      if (!appWindow && ((ex & 0x80) != 0 || (ex & 0x08000000) != 0)) return true; // tool or no-activate windows
      int cloaked;
      if (DwmGetInt(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // hidden by Windows (other desktops, suspended apps)
      int n = GetWindowTextLength(h);
      if (n <= 0) return true;
      StringBuilder t = new StringBuilder(n + 1);
      GetWindowText(h, t, n + 1);
      string title = t.ToString().Trim();
      if (title.Length == 0) return true;
      StringBuilder c = new StringBuilder(256);
      GetClassName(h, c, 256);
      string cls = c.ToString();
      if (cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" || cls == "Progman" || cls == "WorkerW") return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid == me) return true;
      bool min = IsIconic(h);
      RECT r;
      int w, hh;
      if (min) {
        WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
        wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
        GetWindowPlacement(h, ref wp);
        r = wp.normal;
      } else if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r);
      w = r.R - r.L;
      hh = r.B - r.T;
      if (w < 120 || hh < 90) return true; // a strip or a dot: nothing to watch
      long style = GetWindowLongPtr(h, -16).ToInt64();
      bool caption = (style & 0x00C00000) == 0x00C00000;
      bool full = false;
      RECT mr;
      if (!min && MonitorRect(MonitorFromWindow(h, 2), out mr))
        full = !caption && r.L <= mr.L && r.T <= mr.T && r.R >= mr.R && r.B >= mr.B;
      if (!first) sb.Append(',');
      first = false;
      sb.Append("{\"handle\":\"").Append(h.ToInt64()).Append("\",\"title\":").Append(J(title))
        .Append(",\"cls\":").Append(J(cls)).Append(",\"exe\":").Append(J(ExePath(pid))).Append(",\"pid\":").Append(pid)
        .Append(",\"width\":").Append(w).Append(",\"height\":").Append(hh)
        .Append(",\"minimized\":").Append(B(min)).Append(",\"fullscreen\":").Append(B(full)).Append('}');
      return true;
    }, IntPtr.Zero);
    return sb.Append(']').ToString();
  }

  // ---- Pictures ----
  const int TW = 320, TH = 180;
  static ImageCodecInfo jpeg;

  static string Jpeg(IntPtr hbmp) {
    if (jpeg == null) foreach (ImageCodecInfo ci in ImageCodecInfo.GetImageEncoders()) if (ci.MimeType == "image/jpeg") jpeg = ci;
    using (Bitmap bmp = Image.FromHbitmap(hbmp))
    using (MemoryStream ms = new MemoryStream()) {
      EncoderParameters ps = new EncoderParameters(1);
      ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
      bmp.Save(ms, jpeg, ps);
      return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
    }
  }

  // Part of a picture (sx, sy, sw, sh of srcDc), fitted into a new tw x th bitmap with black bars
  // (the caller deletes it).
  static IntPtr Fit(IntPtr screen, IntPtr srcDc, int sx, int sy, int sw, int sh, int tw, int th) {
    IntPtr dc = CreateCompatibleDC(screen);
    IntPtr bmp = CreateCompatibleBitmap(screen, tw, th);
    IntPtr old = SelectObject(dc, bmp);
    bool ok = false;
    try {
      PatBlt(dc, 0, 0, tw, th, 0x00000042); // BLACKNESS: the bars
      SetStretchBltMode(dc, 4); // HALFTONE: smooth
      SetBrushOrgEx(dc, 0, 0, IntPtr.Zero);
      double s = Math.Min((double)tw / sw, (double)th / sh);
      int dw = Math.Max(1, (int)Math.Round(sw * s)), dh = Math.Max(1, (int)Math.Round(sh * s));
      StretchBlt(dc, (tw - dw) / 2, (th - dh) / 2, dw, dh, srcDc, sx, sy, sw, sh, 0x00CC0020);
      ok = true;
      return bmp;
    } finally {
      SelectObject(dc, old);
      DeleteDC(dc);
      if (!ok) DeleteObject(bmp);
    }
  }

  // A screen or window as Windows shows it, fitted into tw x th; zero when it can't be drawn.
  static IntPtr Picture(string kind, IntPtr h, int tw, int th) {
    if (kind == "screen") {
      RECT r;
      if (!MonitorRect(h, out r)) return IntPtr.Zero;
      IntPtr sdc = GetDC(IntPtr.Zero);
      try { return Fit(sdc, sdc, r.L, r.T, r.R - r.L, r.B - r.T, tw, th); } finally { ReleaseDC(IntPtr.Zero, sdc); }
    }
    if (kind != "window") return IntPtr.Zero;
    if (!IsWindow(h) || IsIconic(h) || IsHungAppWindow(h)) return IntPtr.Zero; // a hung window could stall the helper
    RECT wr;
    if (!GetWindowRect(h, out wr)) return IntPtr.Zero;
    int ww = wr.R - wr.L, wh = wr.B - wr.T;
    if (ww <= 0 || wh <= 0 || ww > 16384 || wh > 16384) return IntPtr.Zero;
    RECT fr;
    int sx = 0, sy = 0, sw = ww, sh = wh;
    if (DwmGetWindowAttribute(h, 9, out fr, 16) == 0 && fr.R > fr.L && fr.B > fr.T) {
      sx = Math.Max(0, fr.L - wr.L); sy = Math.Max(0, fr.T - wr.T);
      sw = Math.Min(ww - sx, fr.R - fr.L); sh = Math.Min(wh - sy, fr.B - fr.T);
    }
    IntPtr screen = GetDC(IntPtr.Zero);
    IntPtr dc = CreateCompatibleDC(screen);
    IntPtr bmp = CreateCompatibleBitmap(screen, ww, wh);
    IntPtr old = SelectObject(dc, bmp);
    try {
      if (!PrintWindow(h, dc, 2)) return IntPtr.Zero; // 2: the full content, drawn by Windows
      return Fit(screen, dc, sx, sy, sw, sh, tw, th);
    } finally {
      SelectObject(dc, old);
      DeleteObject(bmp);
      DeleteDC(dc);
      ReleaseDC(IntPtr.Zero, screen);
    }
  }

  static string Thumb(string kind, IntPtr h) {
    IntPtr b = Picture(kind, h, TW, TH);
    if (b == IntPtr.Zero) return null;
    try { return Jpeg(b); } finally { DeleteObject(b); }
  }

  // A bitmap as NV12 (the stream's raw pictures), with the colours ffmpeg's own conversion uses
  // when the source says nothing (BT.601, limited range), so a seed matches the capture's pictures.
  static byte[] Nv12(IntPtr hbmp, int w, int h) {
    byte[] px = new byte[w * h * 4];
    using (Bitmap bmp = Image.FromHbitmap(hbmp)) {
      BitmapData d = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try { for (int y = 0; y < h; y++) Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), px, y * w * 4, w * 4); } finally { bmp.UnlockBits(d); }
    }
    byte[] o = new byte[w * h * 3 / 2];
    for (int i = 0, n = w * h; i < n; i++) {
      int b = px[i * 4], g = px[i * 4 + 1], r = px[i * 4 + 2];
      o[i] = (byte)(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
    }
    int uv = w * h;
    for (int y = 0; y < h; y += 2) {
      for (int x = 0; x < w; x += 2) {
        int r = 0, g = 0, b = 0;
        for (int k = 0; k < 4; k++) {
          int p = ((y + (k >> 1)) * w + x + (k & 1)) * 4;
          b += px[p]; g += px[p + 1]; r += px[p + 2];
        }
        r = (r + 2) >> 2; g = (g + 2) >> 2; b = (b + 2) >> 2;
        o[uv++] = (byte)(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
        o[uv++] = (byte)(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
      }
    }
    return o;
  }

  // "screen:<handle>" or "window:<handle>" → kind and handle.
  static bool ParseId(string id, out string kind, out IntPtr h) {
    kind = null; h = IntPtr.Zero;
    string s = (id ?? "").Trim();
    int colon = s.IndexOf(':');
    if (colon <= 0) return false;
    long hv;
    if (!long.TryParse(s.Substring(colon + 1), out hv)) return false;
    kind = s.Substring(0, colon);
    h = new IntPtr(hv);
    return kind == "screen" || kind == "window";
  }

  // ids: "screen:<handle>" or "window:<handle>", comma separated.
  public static string Thumbs(string ids) {
    StringBuilder sb = new StringBuilder("{");
    bool first = true;
    foreach (string id in (ids ?? "").Split(',')) {
      string s = id.Trim(), kind, pic = null;
      IntPtr hv;
      if (!ParseId(s, out kind, out hv)) continue;
      try { pic = Thumb(kind, hv); } catch { pic = null; }
      if (!first) sb.Append(',');
      first = false;
      sb.Append(J(s)).Append(':').Append(J(pic));
    }
    return sb.Append('}').ToString();
  }

  // ---- Microphones ----
  static readonly Guid NameKey = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");

  static string DeviceName(IEvDevice d) {
    IEvProps props;
    d.OpenPropertyStore(0, out props);
    try {
      EvPropKey k = new EvPropKey();
      k.fmtid = NameKey; k.pid = 14;
      EvPropVariant v;
      props.GetValue(ref k, out v);
      string s = v.vt == 31 ? Marshal.PtrToStringUni(v.p) : "";
      PropVariantClear(ref v);
      return s;
    } finally { Marshal.ReleaseComObject(props); }
  }

  public static string Mics() {
    IEvEnumerator en = (IEvEnumerator)new EvMMDeviceEnumerator();
    try {
      string def = "";
      try { IEvDevice dd; en.GetDefaultAudioEndpoint(1, 0, out dd); dd.GetId(out def); Marshal.ReleaseComObject(dd); } catch { }
      IEvDevices all;
      en.EnumAudioEndpoints(1, 1, out all);
      int n;
      all.GetCount(out n);
      StringBuilder sb = new StringBuilder("[");
      for (int i = 0; i < n; i++) {
        IEvDevice d;
        all.Item(i, out d);
        try {
          string id; d.GetId(out id);
          if (i > 0) sb.Append(',');
          sb.Append("{\"id\":").Append(J(id)).Append(",\"name\":").Append(J(DeviceName(d))).Append(",\"default\":").Append(B(id == def)).Append('}');
        } finally { Marshal.ReleaseComObject(d); }
      }
      Marshal.ReleaseComObject(all);
      return sb.Append(']').ToString();
    } finally { Marshal.ReleaseComObject(en); }
  }

  // ---- Sound and picture for a stream ----
  static readonly Dictionary<string, EvAudio> audio = new Dictionary<string, EvAudio>();
  static readonly Dictionary<string, EvVideo> video = new Dictionary<string, EvVideo>();
  [DllImport("winmm.dll")] static extern int timeBeginPeriod(int ms);
  [DllImport("winmm.dll")] static extern int timeEndPeriod(int ms);
  static bool fineTimer;

  static void CheckName(string pipe) {
    if (pipe == null || !System.Text.RegularExpressions.Regex.IsMatch(pipe, "^evani-live-[a-z0-9-]{4,80}$")) throw new Exception("bad pipe name");
    if (audio.ContainsKey(pipe) || video.ContainsKey(pipe)) throw new Exception("pipe in use");
  }
  static void FineTimer(bool on) {
    // 1 ms sleeps while a stream runs, so the pipes are fed evenly (this process only).
    if (on && !fineTimer) { timeBeginPeriod(1); fineTimer = true; }
    else if (!on && fineTimer) { timeEndPeriod(1); fineTimer = false; }
  }
  static string PipePath(string name) { return "\\\\.\\pipe\\" + name; }

  // "on" false: the pipe is made and fed silence, the device stays closed until AudioSet turns it
  // on (Desktop sound or Microphone ticked while live).
  public static string AudioStart(string group, string kind, string device, string pipe, bool on) {
    if (kind != "desktop" && kind != "mic") throw new Exception("unknown sound");
    lock (audio) {
      CheckName(pipe);
      EvAudio a = new EvAudio(group, kind, device, pipe, on);
      a.Start();
      audio[pipe] = a;
      FineTimer(true);
    }
    return "{\"pipe\":" + J(PipePath(pipe)) + ",\"rate\":48000,\"channels\":2}";
  }

  // The soundtrack's pipe (src/main/liveMixerCore.ts): silence until a list is set and playing; the
  // files are decoded by the app's own ffmpeg (exe), never played on this PC's speakers.
  public static string MusicStart(string group, string pipe, string exe) {
    if (string.IsNullOrEmpty(exe) || !File.Exists(exe) || !string.Equals(Path.GetFileName(exe), "ffmpeg.exe", StringComparison.OrdinalIgnoreCase)) throw new Exception("no ffmpeg for the soundtrack");
    lock (audio) {
      CheckName(pipe);
      EvAudio a = new EvAudio(group, "music", "", pipe, true);
      a.SetDecoder(exe);
      a.Start();
      audio[pipe] = a;
      FineTimer(true);
    }
    return "{\"pipe\":" + J(PipePath(pipe)) + ",\"rate\":48000,\"channels\":2}";
  }

  static EvAudio MusicOf(string pipe) {
    EvAudio a;
    lock (audio) { if (!audio.TryGetValue(pipe ?? "", out a) || !a.IsMusic) throw new Exception("no such soundtrack"); }
    return a;
  }

  // list: a new play order (files, one per line) starting at index; otherwise only play/pause and loop.
  public static string MusicSet(string pipe, bool list, string files, int index, bool playing, bool loop) {
    string[] l = null;
    if (list) {
      List<string> keep = new List<string>();
      foreach (string f in (files ?? "").Split('\n')) { string t = f.Trim(); if (t.Length > 0 && keep.Count < 5000) keep.Add(t); }
      l = keep.ToArray();
    }
    MusicOf(pipe).MusicSet(l, index, playing, loop);
    return "true";
  }

  // Go to another file in the list now (-1: the next one).
  public static string MusicSkip(string pipe, int to) {
    MusicOf(pipe).MusicSkip(to);
    return "true";
  }

  // ---- The zoom shortcut and the cursor (src/main/liveZoomCore.ts) ----
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);

  public static string ZoomWatch(bool on) {
    if (on) EvZoom.Start(); else EvZoom.Stop();
    return "true";
  }

  // The Ctrl events since the last look, and the cursor on the shared screen or window: u and v are 0..1
  // across and down it (a screen's kept strip, cropRight physical pixels, left out).
  public static string ZoomPoll(string source, int cropRight) {
    string ev = EvZoom.Take();
    string kind;
    IntPtr h;
    RECT r = new RECT();
    bool ok = false;
    if (ParseId(source, out kind, out h)) {
      if (kind == "screen") ok = MonitorRect(h, out r);
      else if (IsWindow(h)) {
        if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r);
        ok = true;
      }
    }
    POINT p;
    bool at = GetCursorPos(out p);
    double w = r.R - r.L - (kind == "screen" ? Math.Max(0, cropRight) : 0);
    double hh = r.B - r.T;
    ok = ok && at && w > 0 && hh > 0;
    double u = ok ? (p.X - r.L) / w : 0.5;
    double v = ok ? (p.Y - r.T) / hh : 0.5;
    System.Globalization.CultureInfo inv = System.Globalization.CultureInfo.InvariantCulture;
    return "{\"ev\":" + J(ev) + ",\"ok\":" + B(ok) + ",\"u\":" + u.ToString("0.00000", inv) + ",\"v\":" + v.ToString("0.00000", inv) + "}";
  }

  // A running sound's switch and device, changed while live (the stream's ffmpeg keeps its pipe).
  public static string AudioSet(string pipe, bool on, string device) {
    EvAudio a;
    lock (audio) { if (!audio.TryGetValue(pipe ?? "", out a)) throw new Exception("no such sound"); }
    a.Set(on, device);
    return "true";
  }

  // The picture relay: a capture ffmpeg writes raw NV12 pictures into "in" whenever Windows has a
  // new one; the stream's ffmpeg reads "out" at a steady rate, the last picture repeated. "rgba"
  // carries see-through pictures instead (the banner: src/main/liveBanner.ts), transparent until
  // the first one comes in. "smooth" (a camera's relay; 0 for screens, which send a picture only when
  // they change): a wait line of that many pictures, shown one per step in the order they came.
  public static string VideoStart(string group, string pin, string pout, int width, int height, int fps, string format, int smooth) {
    if (width < 16 || height < 16 || width > 4096 || height > 4096 || (width & 1) != 0 || (height & 1) != 0) throw new Exception("bad picture size");
    if (fps < 1 || fps > 120) throw new Exception("bad frame rate");
    if (smooth < 0 || smooth > 4) throw new Exception("bad wait line");
    bool rgba = format == "rgba";
    if (!rgba && !string.IsNullOrEmpty(format) && format != "nv12") throw new Exception("bad picture format");
    lock (audio) {
      CheckName(pin);
      CheckName(pout);
      EvVideo v = new EvVideo(group, pin, pout, width, height, fps, rgba, smooth);
      v.Start();
      video[pout] = v;
      FineTimer(true);
    }
    return "{\"in\":" + J(PipePath(pin)) + ",\"out\":" + J(PipePath(pout)) + ",\"width\":" + width + ",\"height\":" + height + ",\"fps\":" + fps + ",\"format\":\"" + (rgba ? "rgba" : "nv12") + "\"}";
  }

  // A first picture for a capture that has sent none: Windows only hands one over when the screen
  // or window changes, so a still window would show black (or the last source) until it does.
  // The picture is drawn here as the relay's latest, unless a real one came in after "since"
  // (the relay's framesIn when this capture started). Answers whether it was used. With a layout
  // (rw > 0) the picture goes into that rect of the frame, on the background colour bg (0xRRGGBB).
  public static string VideoSeed(string pout, string id, long since, int rx, int ry, int rw, int rh, int bg) {
    EvVideo v;
    lock (audio) { if (!video.TryGetValue(pout ?? "", out v)) throw new Exception("no such picture"); }
    bool placed = rw > 0 && rh > 0;
    if (v.Rgba && !placed) throw new Exception("not a captured picture"); // a see-through relay is seeded in its place only
    string kind;
    IntPtr h;
    if (!ParseId(id, out kind, out h)) throw new Exception("bad source");
    if (v.FramesIn != since) return "false";
    if (placed && (rx < 0 || ry < 0 || rx + rw > v.W || ry + rh > v.H)) throw new Exception("bad place");
    IntPtr b = placed ? Picture(kind, h, rw, rh) : Picture(kind, h, v.W, v.H);
    if (b == IntPtr.Zero) return "false";
    byte[] pic;
    try {
      if (v.Rgba) pic = RgbaPlaced(b, v.W, v.H, rx, ry, rw, rh);
      else if (!placed) pic = Nv12(b, v.W, v.H);
      else {
        IntPtr full = Placed(b, v.W, v.H, rx, ry, bg);
        try { pic = Nv12(full, v.W, v.H); } finally { DeleteObject(full); }
      }
    } finally { DeleteObject(b); }
    return v.Seed(pic, since) ? "true" : "false";
  }

  // A picture (rw x rh) as see-through RGBA pixels: only its own pixels at rx, ry of the w x h frame
  // are drawn (opaque), everything around it stays transparent.
  static byte[] RgbaPlaced(IntPtr hbmp, int w, int h, int rx, int ry, int rw, int rh) {
    byte[] o = new byte[w * h * 4];
    using (Bitmap bmp = Image.FromHbitmap(hbmp)) {
      if (bmp.Width < rw || bmp.Height < rh) return o;
      BitmapData d = bmp.LockBits(new Rectangle(0, 0, rw, rh), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      try {
        byte[] row = new byte[rw * 4];
        for (int y = 0; y < rh; y++) {
          Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), row, 0, rw * 4);
          int q = ((ry + y) * w + rx) * 4;
          for (int x = 0; x < rw; x++) { o[q] = row[x * 4 + 2]; o[q + 1] = row[x * 4 + 1]; o[q + 2] = row[x * 4]; o[q + 3] = 255; q += 4; }
        }
      } finally { bmp.UnlockBits(d); }
    }
    return o;
  }

  // A picture placed at rx, ry of a new w x h bitmap filled with bg (the caller deletes it).
  static IntPtr Placed(IntPtr pic, int w, int h, int rx, int ry, int bg) {
    using (Bitmap canvas = new Bitmap(w, h, PixelFormat.Format32bppRgb))
    using (Graphics g = Graphics.FromImage(canvas))
    using (Bitmap p = Image.FromHbitmap(pic)) {
      g.Clear(Color.FromArgb(255, (bg >> 16) & 255, (bg >> 8) & 255, bg & 255));
      g.DrawImageUnscaled(p, rx, ry);
      return canvas.GetHbitmap();
    }
  }

  public static string AudioStop(string pipe) {
    lock (audio) {
      List<string> gone = new List<string>();
      foreach (KeyValuePair<string, EvAudio> kv in audio) if (pipe == null || pipe == "" || kv.Key == pipe) { kv.Value.Stop(); gone.Add(kv.Key); }
      foreach (string k in gone) audio.Remove(k);
      List<string> vgone = new List<string>();
      foreach (KeyValuePair<string, EvVideo> kv in video) if (pipe == null || pipe == "" || kv.Key == pipe) { kv.Value.Stop(); vgone.Add(kv.Key); }
      foreach (string k in vgone) video.Remove(k);
      if (audio.Count == 0 && video.Count == 0) { FineTimer(false); EvClock.Clear(); }
      return (gone.Count + vgone.Count).ToString();
    }
  }

  public static string AudioState() {
    StringBuilder sb = new StringBuilder("[");
    lock (audio) {
      bool first = true;
      foreach (KeyValuePair<string, EvAudio> kv in audio) {
        if (!first) sb.Append(',');
        first = false;
        sb.Append(kv.Value.Json());
      }
      foreach (KeyValuePair<string, EvVideo> kv in video) {
        if (!first) sb.Append(',');
        first = false;
        sb.Append(kv.Value.Json());
      }
    }
    return sb.Append(']').ToString();
  }
}

// One clock per stream: sound and picture count from the moment the first pipe of the stream
// is opened, so ffmpeg sees them in step (a pipe opened later catches up at once).
public static class EvClock {
  static readonly Dictionary<string, System.Diagnostics.Stopwatch> groups = new Dictionary<string, System.Diagnostics.Stopwatch>();
  public static System.Diagnostics.Stopwatch Of(string g) {
    lock (groups) {
      System.Diagnostics.Stopwatch s;
      if (!groups.TryGetValue(g ?? "", out s)) { s = System.Diagnostics.Stopwatch.StartNew(); groups[g ?? ""] = s; }
      return s;
    }
  }
  public static void Clear() { lock (groups) groups.Clear(); }
}

// The zoom shortcut's watcher (only while live with a shortcut on): the Ctrl keys looked at every 8 ms,
// whatever app is in front. Only "a Ctrl went down or up" and an anonymous "another key or mouse button
// went down" (o) are kept, never which key; every other key is looked at only while a Ctrl is down and
// for 0.6 s after. src/main/liveZoomCore.ts makes taps out of them. Read-only: nothing is ever pressed.
public static class EvZoom {
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  static readonly object lk = new object();
  static readonly StringBuilder ev = new StringBuilder();
  static int evCount;
  static volatile bool run;
  static readonly System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();

  public static void Start() {
    lock (lk) {
      if (run) return;
      run = true;
      ev.Clear();
      evCount = 0;
      Thread t = new Thread(Loop);
      t.IsBackground = true;
      t.Priority = ThreadPriority.AboveNormal;
      t.Start();
    }
  }
  public static void Stop() { run = false; }

  static void Add(char k) {
    lock (lk) {
      if (evCount >= 256) return;
      if (ev.Length > 0) ev.Append(',');
      ev.Append(k).Append(':').Append(sw.ElapsedMilliseconds);
      evCount++;
    }
  }
  public static string Take() {
    lock (lk) { string s = ev.ToString(); ev.Clear(); evCount = 0; return s; }
  }
  static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

  static void Loop() {
    bool pl = false, pr = false, po = false;
    long watchUntil = -1;
    while (run) {
      Thread.Sleep(8);
      bool l = Down(0xA2), r = Down(0xA3);
      bool began = (l || r) && !(pl || pr);
      if (l != pl) Add(l ? 'L' : 'l');
      if (r != pr) Add(r ? 'R' : 'r');
      long now = sw.ElapsedMilliseconds;
      if (l || r) watchUntil = now + 600;
      if (now <= watchUntil) {
        bool any = false;
        for (int vk = 1; vk < 255; vk++) {
          if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) continue;
          short s = GetAsyncKeyState(vk);
          // the first look after a Ctrl went down only counts keys held now (older "pressed" marks are cleared)
          if ((s & 0x8000) != 0 || (!began && (s & 1) != 0)) any = true;
        }
        if (any && (!po || began)) Add('o');
        po = any;
      } else po = false;
      pl = l;
      pr = r;
    }
  }
}

public static class EvPipes {
  public static NamedPipeServerStream Make(string name, PipeDirection dir, int buffer) {
    PipeSecurity ps = new PipeSecurity();
    ps.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
    return new NamedPipeServerStream(name, dir, 1, PipeTransmissionMode.Byte, PipeOptions.None, dir == PipeDirection.In ? buffer : 0, dir == PipeDirection.Out ? buffer : 0, ps);
  }
  // A pipe still waiting for its reader or writer is opened here once, so the wait ends.
  public static void Poke(string name, PipeDirection serverDir) {
    try {
      using (NamedPipeClientStream c = new NamedPipeClientStream(".", name, serverDir == PipeDirection.Out ? PipeDirection.In : PipeDirection.Out)) c.Connect(200);
    } catch { }
  }
}

public class EvVideo {
  readonly string group, inName, outName;
  readonly int w, h, fps, size;
  readonly bool rgba;
  readonly object lk = new object();
  byte[] latest;
  volatile bool stop, inConnected, outConnected, ended;
  long framesIn, framesOut, repeats, sources, seeds, readers, dropped;
  string error = "";
  NamedPipeServerStream pin, pout;
  // A camera's wait line (smooth > 0): a camera sends about one picture per step, but the cable and
  // the decoder deliver them a few milliseconds early or late. Showing only the latest at each step
  // then shows one picture twice and skips the next whenever the two clocks line up (the jumpy phone
  // camera, 2026-11-22). Pictures are queued and shown one per step, in order, once "smooth" are
  // waiting; an empty line repeats the last picture and fills up again; a line grown past smooth + 2
  // drops its oldest, so the delay stays near smooth steps.
  readonly int smooth;
  readonly Queue<byte[]> line = new Queue<byte[]>();
  readonly Stack<byte[]> spare = new Stack<byte[]>();
  bool primed;

  public EvVideo(string group, string inName, string outName, int w, int h, int fps, bool rgba, int smooth) {
    this.group = group; this.inName = inName; this.outName = outName; this.w = w; this.h = h; this.fps = fps; this.rgba = rgba; this.smooth = smooth; size = rgba ? w * h * 4 : w * h * 3 / 2;
  }

  // A whole new picture (read, or seeded) into the wait line; answers the buffer to fill next.
  byte[] Queued(byte[] pic) {
    line.Enqueue(pic);
    if (line.Count > smooth + 2) { spare.Push(line.Dequeue()); dropped++; }
    return spare.Count > 0 ? spare.Pop() : new byte[size];
  }

  public bool Rgba { get { return rgba; } }
  public int W { get { return w; } }
  public int H { get { return h; } }
  public long FramesIn { get { lock (lk) return framesIn; } }

  // A drawn picture as the latest, unless a real one came in after "since".
  public bool Seed(byte[] pic, long since) {
    if (pic == null || pic.Length != size) return false;
    lock (lk) {
      if (framesIn != since) return false;
      if (smooth > 0) Queued(pic);
      else latest = pic;
      framesIn++;
      seeds++;
      return true;
    }
  }

  public void Start() {
    pin = EvPipes.Make(inName, PipeDirection.In, 1 << 20);
    pout = EvPipes.Make(outName, PipeDirection.Out, 1 << 20);
    Thread rd = new Thread(ReadLoop);
    rd.IsBackground = true;
    rd.Priority = ThreadPriority.AboveNormal;
    rd.Start();
    Thread wr = new Thread(WriteLoop);
    wr.IsBackground = true;
    wr.Priority = ThreadPriority.Highest;
    wr.Start();
  }

  public void Stop() {
    stop = true;
    if (!inConnected) EvPipes.Poke(inName, PipeDirection.In);
    if (!outConnected) EvPipes.Poke(outName, PipeDirection.Out);
    try { pin.Dispose(); } catch { }
    try { pout.Dispose(); } catch { }
  }

  public string Json() {
    return "{\"pipe\":" + EvLive.J(outName) + ",\"kind\":\"video\",\"format\":\"" + (rgba ? "rgba" : "nv12") + "\",\"inConnected\":" + (inConnected ? "true" : "false") + ",\"connected\":" + (outConnected ? "true" : "false")
      + ",\"ended\":" + (ended ? "true" : "false") + ",\"error\":" + EvLive.J(error) + ",\"framesIn\":" + framesIn + ",\"framesOut\":" + framesOut
      + ",\"repeats\":" + repeats + ",\"sources\":" + sources + ",\"seeds\":" + seeds + ",\"smooth\":" + smooth + ",\"dropped\":" + dropped + "}";
  }

  // Each capture ffmpeg in turn (a new one when the source changes); a part picture is dropped.
  void ReadLoop() {
    byte[] back = new byte[size];
    while (!stop) {
      try {
        pin.WaitForConnection();
        if (stop) break;
        inConnected = true;
        sources++;
        int off = 0;
        while (!stop) {
          int n = pin.Read(back, off, size - off);
          if (n <= 0) break;
          off += n;
          if (off == size) {
            lock (lk) {
              if (smooth > 0) back = Queued(back);
              else { byte[] t = latest; latest = back; back = t ?? new byte[size]; }
              framesIn++;
            }
            off = 0;
          }
        }
      } catch (Exception e) { if (!stop) error = e.Message; }
      inConnected = false;
      if (stop) break;
      try { pin.Disconnect(); } catch { }
    }
  }

  void WriteLoop() {
    byte[] mine = new byte[size];
    if (!rgba) {
      for (int i = 0; i < w * h; i++) mine[i] = 16; // black until the first picture
      for (int i = w * h; i < size; i++) mine[i] = 128;
    } // rgba: see-through (all zero) until the first picture
    long seen = 0;
    try {
      System.Diagnostics.Stopwatch sw = EvClock.Of(group);
      bool first = true;
      // Each reader in turn: the stream's ffmpeg, and a new one when it restarts (a dropped
      // connection tried again, or the next encoder after one failed: liveKeeperCore.ts).
      while (!stop) {
        pout.WaitForConnection();
        if (stop) return;
        outConnected = true;
        // The first reader counts from the clock's start, as always; one that comes back starts now.
        long written = first ? 0 : (long)Math.Floor(sw.Elapsed.TotalSeconds * fps);
        first = false;
        try {
          while (!stop) {
            long due = (long)Math.Floor(sw.Elapsed.TotalSeconds * fps) + 1;
            if (written >= due) {
              int ms = (int)((written / (double)fps - sw.Elapsed.TotalSeconds) * 1000);
              Thread.Sleep(Math.Max(1, Math.Min(ms, 50)));
              continue;
            }
            lock (lk) {
              if (smooth > 0) {
                if (!primed && line.Count >= smooth) primed = true;
                if (primed && line.Count > 0) {
                  byte[] next = line.Dequeue();
                  Buffer.BlockCopy(next, 0, mine, 0, size);
                  spare.Push(next);
                } else { primed = false; repeats++; }
              } else if (latest != null && framesIn != seen) { Buffer.BlockCopy(latest, 0, mine, 0, size); seen = framesIn; }
              else repeats++;
            }
            pout.Write(mine, 0, size);
            written++;
            framesOut = written;
          }
        } catch (IOException) {
          if (stop) break;
        }
        outConnected = false;
        readers++;
        try { pout.Disconnect(); } catch { }
      }
    } catch (Exception e) {
      if (!stop) error = e.Message;
    } finally {
      ended = true;
    }
  }
}

public class EvAudio {
  const int RATE = 48000, CH = 2;
  readonly string group, kind, pipeName;
  volatile string device; // the chosen device ("" = Windows' default, followed when it changes)
  volatile bool on; // off: the device is closed and the pipe carries silence
  volatile int gen; // bumped by Set, so the capture reopens with the new choice
  volatile bool fallback; // the chosen device isn't there: Windows' default is used meanwhile
  volatile string opened = ""; // the device being captured
  readonly object lk = new object();
  readonly float[] ring = new float[RATE * CH * 2]; // two seconds
  int head, count; // in samples
  volatile bool stop;
  volatile int state; // 0 opening, 1 capturing, 2 failed (silence meanwhile), 3 off
  volatile bool connected, ended;
  volatile string error = "";
  long written, padded, dropped, captured;
  float peak;
  NamedPipeServerStream pipe;

  public EvAudio(string group, string kind, string device, string pipeName, bool on) { this.group = group; this.kind = kind; this.device = device ?? ""; this.pipeName = pipeName; this.on = on; }

  // ---- The soundtrack (kind "music"): a list of files decoded by ffmpeg into the ring ----
  public bool IsMusic { get { return kind == "music"; } }
  volatile string decoder = "";
  volatile string[] tracks = new string[0];
  volatile int track = -1; // the place in the list playing (or paused on)
  volatile bool playing; // false: paused or nothing to play (silence at once, the decoder held)
  volatile bool loopAll = true;
  volatile int mgen; // a new list or a skip: the file being decoded stops at once
  volatile string trackName = "";
  volatile int unplayable; // files that couldn't be decoded, skipped
  volatile string mnote = "";
  long trackFrames; // frames of the current file put into the ring
  System.Diagnostics.Process dec;

  public void SetDecoder(string exe) { decoder = exe; }

  public void MusicSet(string[] list, int index, bool play, bool loop) {
    lock (lk) {
      if (list != null) {
        int at = list.Length == 0 ? -1 : Math.Max(0, Math.Min(index, list.Length - 1));
        // the same file at the new place (shuffle switched mid-song): it plays on, the new order follows
        bool same = at >= 0 && track >= 0 && track < tracks.Length && list[at] == tracks[track];
        tracks = list;
        track = at;
        unplayable = 0;
        mnote = "";
        if (!same) CutLocked();
      }
      loopAll = loop;
      playing = play && tracks.Length > 0;
      if (playing) mnote = "";
    }
  }

  public void MusicSkip(int to) {
    lock (lk) {
      string[] l = tracks;
      if (l.Length == 0) return;
      int next = to >= 0 ? to : track + 1;
      if (next >= l.Length) next = loopAll ? 0 : l.Length;
      track = next;
      CutLocked();
    }
  }

  // Stop the file being decoded and drop what was queued of it (a skip is heard at once).
  void CutLocked() {
    mgen++;
    dropped += count / CH;
    head = (head + count) % ring.Length;
    count = 0;
    if (dec != null) { try { dec.Kill(); } catch { } }
  }

  void MusicLoop() {
    int failsInRow = 0;
    while (!stop) {
      string[] l = tracks;
      if (!playing || l.Length == 0) { state = 3; Thread.Sleep(20); continue; }
      int g = mgen;
      int i = track < 0 ? 0 : track;
      if (i >= l.Length) {
        lock (lk) {
          if (g != mgen) continue;
          if (!loopAll) { playing = false; track = -1; trackName = ""; mnote = "ended"; continue; }
          track = 0;
        }
        continue;
      }
      track = i;
      trackName = Path.GetFileName(l[i]);
      Interlocked.Exchange(ref trackFrames, 0);
      state = 1;
      bool any = false;
      try { any = PlayOne(l[i], g); } catch (Exception e) { error = e.Message; }
      if (stop) break;
      lock (lk) {
        if (g != mgen) continue; // a skip or a new list chose the next place
        if (any) failsInRow = 0;
        else { unplayable++; failsInRow++; }
        if (failsInRow >= l.Length) { playing = false; failsInRow = 0; mnote = "nothing playable"; continue; }
        track = i + 1;
      }
    }
  }

  bool PlayOne(string file, int g) {
    string exe = decoder;
    if (!File.Exists(file) || string.IsNullOrEmpty(exe) || !File.Exists(exe)) return false;
    // Live Studio's music player feeds a pipe (src/main/liveMusicFeedCore.ts): one endless WAV, read at
    // once (no sniffing seconds of it first, which would put the music that far behind)
    bool feed = file.StartsWith("\\\\.\\pipe\\", StringComparison.Ordinal);
    string input = (feed ? "-fflags nobuffer -probesize 32 -analyzeduration 0 -f wav " : "") + "-i \"" + file + "\"";
    System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(exe, "-hide_banner -nostdin -v quiet " + input + " -map 0:a:0 -vn -sn -dn -f f32le -ar 48000 -ac 2 pipe:1");
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    psi.CreateNoWindow = true;
    System.Diagnostics.Process p = System.Diagnostics.Process.Start(psi);
    lock (lk) {
      if (g != mgen) { try { p.Kill(); } catch { } p.Dispose(); return false; }
      dec = p;
    }
    bool any = false;
    try {
      Stream s = p.StandardOutput.BaseStream;
      int fb = 4 * CH;
      byte[] buf = new byte[RATE * fb / 20]; // 50 ms
      float[] tmp = new float[buf.Length / 4];
      int have = 0;
      while (!stop && g == mgen) {
        if (!playing) { Thread.Sleep(10); continue; } // paused: the decoder waits where it is
        int queued;
        lock (lk) queued = count / CH;
        // about 0.3 s ahead is enough for a file; the music player's feed keeps up to 0.9 s (under the ring's
        // 1 s keep), so a stream encoder that stalls for a moment never runs it dry
        if (queued > (feed ? RATE * 9 / 10 : RATE * 3 / 10)) { Thread.Sleep(5); continue; }
        int n = s.Read(buf, have, buf.Length - have);
        if (n <= 0) break;
        have += n;
        int whole = have / fb * fb;
        if (whole == 0) continue;
        Buffer.BlockCopy(buf, 0, tmp, 0, whole);
        lock (lk) {
          if (g != mgen) break;
          int frames = whole / fb;
          for (int i = 0; i < frames * CH; i++) {
            float v = tmp[i];
            float a = v < 0 ? -v : v;
            if (a > peak) peak = a;
            ring[(head + count) % ring.Length] = v;
            if (count < ring.Length) count++;
            else { head = (head + 1) % ring.Length; dropped++; }
          }
          captured += frames;
          trackFrames += frames;
        }
        any = true;
        if (have > whole) Buffer.BlockCopy(buf, whole, buf, 0, have - whole);
        have -= whole;
      }
    } catch (IOException) {
      // the decoder was stopped (a skip) or ended
    } finally {
      lock (lk) { if (dec == p) dec = null; }
      try { if (!p.HasExited) p.Kill(); } catch { }
      try { p.Dispose(); } catch { }
    }
    return any;
  }

  string MusicJson() {
    long queued;
    lock (lk) queued = count / CH;
    double elapsed = Math.Max(0, Interlocked.Read(ref trackFrames) - queued) / (double)RATE;
    return ",\"track\":" + track + ",\"name\":" + EvLive.J(trackName) + ",\"playing\":" + (playing ? "true" : "false") + ",\"tracks\":" + tracks.Length
      + ",\"elapsed\":" + elapsed.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + ",\"unplayable\":" + unplayable + ",\"note\":" + EvLive.J(mnote);
  }

  public void Set(bool on, string device) {
    this.device = device ?? "";
    this.on = on;
    gen++;
  }

  public void Start() {
    pipe = EvPipes.Make(pipeName, PipeDirection.Out, 65536);
    Thread cap = new Thread(CaptureLoop);
    cap.IsBackground = true;
    cap.SetApartmentState(ApartmentState.MTA);
    cap.Priority = ThreadPriority.Highest;
    cap.Start();
    Thread wr = new Thread(WriteLoop);
    wr.IsBackground = true;
    wr.Priority = ThreadPriority.Highest;
    wr.Start();
  }

  public void Stop() {
    stop = true;
    lock (lk) { if (dec != null) { try { dec.Kill(); } catch { } } }
    if (!connected) EvPipes.Poke(pipeName, PipeDirection.Out);
    try { pipe.Dispose(); } catch { }
  }

  public string Json() {
    float p;
    lock (lk) { p = peak; peak = 0; }
    return "{\"pipe\":" + EvLive.J(pipeName) + ",\"kind\":" + EvLive.J(kind) + ",\"state\":" + state + ",\"connected\":" + (connected ? "true" : "false") + ",\"ended\":" + (ended ? "true" : "false")
      + ",\"on\":" + (on ? "true" : "false") + ",\"fallback\":" + (fallback ? "true" : "false") + ",\"muted\":" + (muted ? "true" : "false") + ",\"device\":" + EvLive.J(opened)
      + ",\"error\":" + EvLive.J(error) + ",\"peak\":" + p.ToString("0.0000", System.Globalization.CultureInfo.InvariantCulture)
      + ",\"written\":" + written + ",\"padded\":" + padded + ",\"dropped\":" + dropped + ",\"captured\":" + captured + (IsMusic ? MusicJson() : "") + "}";
  }

  void Push(IntPtr data, int frames, bool silent) {
    int n = frames * CH;
    float[] tmp = new float[n];
    if (!silent && data != IntPtr.Zero) Marshal.Copy(data, tmp, 0, n);
    lock (lk) {
      captured += frames;
      for (int i = 0; i < n; i++) {
        float v = tmp[i];
        float a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        ring[(head + count) % ring.Length] = v;
        if (count < ring.Length) count++;
        else { head = (head + 1) % ring.Length; dropped++; }
      }
    }
  }

  void CaptureLoop() {
    if (IsMusic) { MusicLoop(); return; }
    while (!stop) {
      if (!on) {
        // switched off: nothing open, the pipe gets silence (WriteLoop pads)
        state = 3; error = ""; fallback = false; opened = ""; muted = false;
        Thread.Sleep(50);
        continue;
      }
      int g = gen;
      bool clean = false;
      try { clean = CaptureOnce(); } catch (Exception e) { error = e.Message; }
      if (stop) break;
      if (clean) { state = 0; continue; }
      state = 2;
      for (int i = 0; i < 20 && !stop && gen == g; i++) Thread.Sleep(100); // try again in 2 s, at once after a change
    }
  }

  string DefaultId(IEvEnumerator en, int flow) {
    IEvDevice d = null;
    try { en.GetDefaultAudioEndpoint(flow, 0, out d); string id; d.GetId(out id); return id; } catch { return ""; } finally { if (d != null) Marshal.ReleaseComObject(d); }
  }

  // Whether a device id is there and working (DEVICE_STATE_ACTIVE).
  static bool Active(IEvEnumerator en, string id) {
    IEvDevice d = null;
    try { en.GetDevice(id, out d); int st; d.GetState(out st); return st == 1; } catch { return false; } finally { if (d != null) Marshal.ReleaseComObject(d); }
  }

  // What went wrong opening a device, in words the Live tab can show.
  static string Why(string step, int hr) {
    string code = " (" + step + " 0x" + hr.ToString("X8") + ")";
    switch ((uint)hr) {
      case 0x80070005u: return "Windows blocked access: Settings › Privacy & security › Microphone" + code;
      case 0x8889000Au: return "another app holds the device for itself" + code;
      case 0x88890004u: return "the device was unplugged or switched off" + code;
      case 0x88890008u: return "the device's sound format isn't supported" + code;
      default: return step + " 0x" + hr.ToString("X8");
    }
  }

  volatile bool muted; // Windows has this device muted (the microphone's own mute)

  // True when it ended to follow a change (reopen at once).
  bool CaptureOnce() {
    bool loop = kind == "desktop";
    int flow = loop ? 0 : 1; // eRender (what plays) or eCapture (a microphone)
    int g = gen;
    string want = device;
    IEvEnumerator en = (IEvEnumerator)new EvMMDeviceEnumerator();
    IEvDevice dev = null;
    IEvAudioClient ac = null;
    IEvCapture cc = null;
    IEvEndpointVolume vol = null;
    IntPtr fmt = Marshal.AllocCoTaskMem(20);
    try {
      // A chosen device that isn't there (unplugged, or the same microphone on another USB port has
      // a new id) falls back to Windows' default, never silence; it is used again once it is back.
      bool followDefault = want.Length == 0;
      bool fell = false;
      if (!followDefault && !Active(en, want)) { followDefault = true; fell = true; }
      string id;
      if (followDefault) {
        try { en.GetDefaultAudioEndpoint(flow, 0, out dev); }
        catch { throw new Exception(loop ? "no speakers or headphones found" : "no microphone found"); }
        dev.GetId(out id);
      } else { en.GetDevice(want, out dev); id = want; }
      fallback = fell;
      opened = id;
      Guid iid = typeof(IEvAudioClient).GUID;
      object o;
      dev.Activate(ref iid, 23, IntPtr.Zero, out o);
      ac = (IEvAudioClient)o;
      try {
        Guid vid = typeof(IEvEndpointVolume).GUID;
        object vo;
        dev.Activate(ref vid, 23, IntPtr.Zero, out vo);
        vol = (IEvEndpointVolume)vo;
      } catch { vol = null; }
      // WAVEFORMATEX: IEEE float, stereo, 48 kHz, 32-bit.
      Marshal.WriteInt16(fmt, 0, 3); Marshal.WriteInt16(fmt, 2, CH); Marshal.WriteInt32(fmt, 4, RATE);
      Marshal.WriteInt32(fmt, 8, RATE * CH * 4); Marshal.WriteInt16(fmt, 12, CH * 4); Marshal.WriteInt16(fmt, 14, 32); Marshal.WriteInt16(fmt, 16, 0);
      uint flags = 0x80000000u | 0x08000000u | (loop ? 0x00020000u : 0u); // convert for us, good quality, loopback
      int hr = ac.Initialize(0, flags, 200000, 0, fmt, IntPtr.Zero); // 20 ms buffer
      if (hr < 0) throw new Exception(Why("open", hr));
      Guid cid = typeof(IEvCapture).GUID;
      object co;
      hr = ac.GetService(ref cid, out co);
      if (hr < 0) throw new Exception(Why("capture", hr));
      cc = (IEvCapture)co;
      hr = ac.Start();
      if (hr < 0) throw new Exception(Why("start", hr));
      state = 1;
      error = "";
      DateTime nextCheck = DateTime.UtcNow;
      while (!stop) {
        if (gen != g || !on) return true; // switched off or another device picked
        if (DateTime.UtcNow > nextCheck) {
          nextCheck = DateTime.UtcNow.AddSeconds(1);
          if (vol != null && !loop) { bool m; if (vol.GetMute(out m) >= 0) muted = m; }
          if (followDefault) {
            string now = DefaultId(en, flow);
            if (now.Length > 0 && now != id) return true;
          }
          if (fell && Active(en, want)) return true; // the chosen one is back
        }
        Thread.Sleep(4);
        uint n;
        hr = cc.GetNextPacketSize(out n);
        if (hr < 0) throw new Exception("read 0x" + hr.ToString("X8"));
        while (n > 0 && !stop) {
          IntPtr data; uint frames, fl; ulong pos, qpc;
          hr = cc.GetBuffer(out data, out frames, out fl, out pos, out qpc);
          if (hr < 0) throw new Exception("read 0x" + hr.ToString("X8"));
          if (frames > 0) Push(data, (int)frames, (fl & 2) != 0);
          cc.ReleaseBuffer(frames);
          hr = cc.GetNextPacketSize(out n);
          if (hr < 0) throw new Exception("read 0x" + hr.ToString("X8"));
        }
      }
      return true;
    } finally {
      if (ac != null) try { ac.Stop(); } catch { }
      if (vol != null) Marshal.ReleaseComObject(vol);
      if (cc != null) Marshal.ReleaseComObject(cc);
      if (ac != null) Marshal.ReleaseComObject(ac);
      if (dev != null) Marshal.ReleaseComObject(dev);
      Marshal.ReleaseComObject(en);
      Marshal.FreeCoTaskMem(fmt);
    }
  }

  void WriteLoop() {
    try {
      System.Diagnostics.Stopwatch sw = EvClock.Of(group);
      float[] buf = new float[RATE * CH / 2];
      byte[] bytes = new byte[buf.Length * 4];
      long slack = RATE * 40 / 1000; // up to 40 ms short before silence fills in
      // never more than 100 ms queued (the soundtrack's decoder keeps itself about 0.3 s ahead)
      long keep = IsMusic ? RATE : RATE * 100 / 1000;
      bool first = true;
      // Each reader in turn, like the picture's relay: a restarted stream ffmpeg opens it again.
      while (!stop) {
      pipe.WaitForConnection(); // ffmpeg opens it
      if (stop) return;
      connected = true;
      lock (lk) { dropped += count / CH; head = (head + count) % ring.Length; count = 0; } // start fresh
      if (!first) written = (long)(sw.Elapsed.TotalSeconds * RATE); // one that comes back starts now
      first = false;
      try {
      while (!stop) {
        Thread.Sleep(5);
        long need = (long)(sw.Elapsed.TotalSeconds * RATE) - written;
        while (need > 0 && !stop) {
          int frames = (int)Math.Min(need, buf.Length / CH);
          int got = 0;
          // a paused soundtrack: silence at once, what is queued stays for when it plays again
          bool hold = IsMusic && !playing;
          lock (lk) {
            if (!hold) {
              long extra = count / CH - (need + keep);
              if (extra > 0) { head = (head + (int)extra * CH) % ring.Length; count -= (int)extra * CH; dropped += extra; }
              got = Math.Min(frames, count / CH);
              for (int i = 0; i < got * CH; i++) buf[i] = ring[(head + i) % ring.Length];
              head = (head + got * CH) % ring.Length;
              count -= got * CH;
            }
          }
          int fill = got;
          if (got < frames) {
            long pad = need - got - (hold ? 0 : slack); // only the part that is really late
            if (pad > 0) fill = got + (int)Math.Min(pad, frames - got);
          }
          if (fill <= 0) break;
          if (fill > got) { Array.Clear(buf, got * CH, (fill - got) * CH); padded += fill - got; }
          Buffer.BlockCopy(buf, 0, bytes, 0, fill * CH * 4);
          pipe.Write(bytes, 0, fill * CH * 4);
          written += fill;
          need -= fill;
          if (fill < frames) break;
        }
      }
      } catch (IOException) {
        if (stop) break;
      }
      connected = false;
      try { pipe.Disconnect(); } catch { }
      }
    } catch (Exception e) {
      if (!stop) error = e.Message;
    } finally {
      ended = true;
      stop = true;
      try { pipe.Dispose(); } catch { }
    }
  }
}
`

// The helper's loop: one request a line, the C# does the work and writes the answer's JSON.
export const LIVE_HELPER_SCRIPT = [
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
  // The C# arrives in the environment; it is taken out of it before compiling, so the compiler Add-Type
  // starts never gets an environment over Windows' 64 KB limit.
  '$evCs = $env:EVANI_LIVE_CS; Remove-Item Env:EVANI_LIVE_CS',
  'Add-Type -TypeDefinition $evCs -ReferencedAssemblies System.Drawing, System.Core',
  '[EvLive]::Init()',
  "[Console]::Out.WriteLine('{\"ready\":true}'); [Console]::Out.Flush()",
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($line -eq $null) { break }',
  '  if (-not $line.Trim()) { continue }',
  '  $id = 0',
  '  try {',
  '    $q = $line | ConvertFrom-Json',
  '    $id = [long]$q.id',
  '    switch ([string]$q.op) {',
  "      'monitors' { $r = [EvLive]::Monitors() }",
  "      'windows' { $r = [EvLive]::Windows() }",
  "      'thumbs' { $r = [EvLive]::Thumbs([string]$q.ids) }",
  "      'mics' { $r = [EvLive]::Mics() }",
  "      'audioStart' { $r = [EvLive]::AudioStart([string]$q.group, [string]$q.kind, [string]$q.device, [string]$q.pipe, ($q.on -ne $false)) }",
  "      'audioSet' { $r = [EvLive]::AudioSet([string]$q.pipe, ($q.on -eq $true), [string]$q.device) }",
  "      'musicStart' { $r = [EvLive]::MusicStart([string]$q.group, [string]$q.pipe, [string]$q.ffmpeg) }",
  "      'musicSet' { $r = [EvLive]::MusicSet([string]$q.pipe, ($q.list -eq $true), [string]$q.files, [int]$q.index, ($q.playing -eq $true), ($q.loop -ne $false)) }",
  "      'musicSkip' { $r = [EvLive]::MusicSkip([string]$q.pipe, [int]$q.to) }",
  "      'zoomWatch' { $r = [EvLive]::ZoomWatch(($q.on -eq $true)) }",
  "      'zoomPoll' { $r = [EvLive]::ZoomPoll([string]$q.source, [int]$q.cropRight) }",
  "      'videoStart' { $r = [EvLive]::VideoStart([string]$q.group, [string]$q.pin, [string]$q.pout, [int]$q.width, [int]$q.height, [int]$q.fps, [string]$q.format, [int]$q.smooth) }",
  "      'videoSeed' { $r = [EvLive]::VideoSeed([string]$q.pout, [string]$q.source, [long]$q.since, [int]$q.rx, [int]$q.ry, [int]$q.rw, [int]$q.rh, [int]$q.bg) }",
  "      'audioStop' { $r = [EvLive]::AudioStop([string]$q.pipe) }",
  "      'audioState' { $r = [EvLive]::AudioState() }",
  ...LIVE_DISPLAY_OPS, // the shared screen's size while live (liveDisplayCore.ts)
  ...LIVE_CARDS_OPS, // the graphics cards and the screens they drive (liveCardsCore.ts)
  "      default { throw 'unknown op' }",
  '    }',
  "    [Console]::Out.WriteLine('{\"id\":' + $id + ',\"ok\":true,\"result\":' + $r + '}')",
  '  } catch {',
  '    $e = $_.Exception; if ($e.InnerException) { $e = $e.InnerException }',
  "    [Console]::Out.WriteLine('{\"id\":' + $id + ',\"ok\":false,\"error\":' + [EvLive]::J([string]$e.Message) + '}')",
  '  }',
  '  [Console]::Out.Flush()',
  '}',
  '[EvLive]::AudioStop($null) | Out-Null',
  '[EvDisplay]::RestoreAll()' // a screen this helper switched gets its size back (liveDisplayCore.ts)
].join('\n')

// How liveStream.ts starts it: Windows PowerShell, the script encoded, the C# in the environment.
export function helperSpawnArgs(): { file: string; args: string[]; env: Record<string, string> } {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return {
    file: `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(LIVE_HELPER_SCRIPT, 'utf16le').toString('base64')],
    env: { EVANI_LIVE_CS: LIVE_HELPER_CS + LIVE_DISPLAY_CS + LIVE_CARDS_CS }
  }
}

// A pipe name of our own for one sound or picture of one stream, and a stream's clock name.
export const newPipeName = (kind: 'desktop' | 'mic' | 'music' | 'vin' | 'vout' | 'cin' | 'cout' | 'bin' | 'bout' | 'sin' | 'sout'): string => `evani-live-${kind}-${process.pid}-${randomBytes(6).toString('hex')}`
export const newGroup = (): string => `s${Date.now().toString(36)}${randomBytes(3).toString('hex')}`

// ---- Its answers, checked ----

export interface HelperMonitor {
  handle: string
  device: string
  x: number
  y: number
  width: number
  height: number
  primary: boolean
}

export interface HelperWindow {
  handle: string
  title: string
  cls: string
  exe: string
  pid: number
  width: number
  height: number
  minimized: boolean
  fullscreen: boolean
}

const HANDLE = /^\d{1,20}$/
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0)
const str = (v: unknown, max = 400) => (typeof v === 'string' ? v.slice(0, max) : '')
const list = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : [])

export function monitorsOf(raw: unknown): HelperMonitor[] {
  return list(raw)
    .map((m: any) => ({ handle: str(m?.handle, 24), device: str(m?.device, 64), x: int(m?.x), y: int(m?.y), width: int(m?.width), height: int(m?.height), primary: m?.primary === true }))
    .filter((m) => HANDLE.test(m.handle) && m.handle !== '0' && m.width > 0 && m.height > 0)
}

export function windowsOf(raw: unknown): HelperWindow[] {
  return list(raw)
    .map((w: any) => ({
      handle: str(w?.handle, 24),
      title: str(w?.title, 300).trim(),
      cls: str(w?.cls, 256),
      exe: str(w?.exe, 1024),
      pid: int(w?.pid),
      width: int(w?.width),
      height: int(w?.height),
      minimized: w?.minimized === true,
      fullscreen: w?.fullscreen === true
    }))
    .filter((w) => HANDLE.test(w.handle) && w.handle !== '0' && w.title && w.width > 0 && w.height > 0)
}

const exeName = (p: string) => p.split(/[\\/]/).pop() || ''

// Games: installed where game stores put them, or a window that covers its whole screen without
// a title bar. Only a hint for the picker's order and its word ("Game").
const GAME_PLACES = /\\(steamapps|Epic Games|GOG Galaxy\\Games|GOG Games|XboxGames|Riot Games|Battle\.net|Ubisoft Game Launcher\\games|EA Games|itch\\apps)\\/i
export const looksLikeGame = (w: HelperWindow): boolean => GAME_PLACES.test(w.exe) || (w.fullscreen && !/^(chrome|msedge|firefox|explorer)\.exe$/i.test(exeName(w.exe)))

// Programs whose windows are never offered: Evani.App's own sound and stream helpers, and Evani.Link's
// own window (its tray app). Another PC's screen comes in through "Receive from Evani.Link"; picking the
// "Evani.Link" window by mistake shared just that window instead of the other PC's whole screen.
// Evani.App's own window (evani-shell) too: sharing it streamed the Live tab itself, and the pick
// went dead at every update's restart (the owner's Private test, 2026-11-15).
const NEVER = /^(ffmpeg|powershell|conhost|evani-shell|evani-link-tray|evani-link-agent)\.exe$/i

// The picker's list: screens first (the main one first), then games, then windows (most recently
// used first, the order Windows gives them).
export function sourcesFrom(monitors: HelperMonitor[], windows: HelperWindow[]): LiveSource[] {
  const screens = [...monitors].sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x || a.y - b.y)
  const out: LiveSource[] = screens.map((m, i) => ({
    id: `screen:${m.handle}`,
    kind: 'screen',
    title: screens.length > 1 ? `Screen ${i + 1}${m.primary ? ' (main)' : ''}` : 'Whole screen',
    width: m.width,
    height: m.height,
    primary: m.primary
  }))
  const shown = windows.filter((w) => !NEVER.test(exeName(w.exe)))
  const games = shown.filter(looksLikeGame)
  const rest = shown.filter((w) => !looksLikeGame(w))
  for (const w of [...games, ...rest])
    out.push({
      id: `window:${w.handle}`,
      kind: looksLikeGame(w) ? 'game' : 'window',
      title: w.minimized ? `${w.title} (minimised)` : w.title,
      app: exeName(w.exe) || undefined,
      width: w.width,
      height: w.height
    })
  return out
}

export function micsOf(raw: unknown): (LiveMic & { isDefault: boolean })[] {
  return list(raw)
    .map((m: any) => ({ id: str(m?.id, 400), name: str(m?.name, 200).trim() || 'Microphone', isDefault: m?.default === true }))
    .filter((m) => m.id)
}

export function thumbsOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [id, pic] of Object.entries(raw as Record<string, unknown>))
    if (/^(screen|window):\d{1,20}$/.test(id) && typeof pic === 'string' && pic.startsWith('data:image/jpeg;base64,') && pic.length < 400_000) out[id] = pic
  return out
}

export interface AudioPipeInfo {
  path: string
  rate: number
  channels: number
}

export function audioStartOf(raw: any): AudioPipeInfo | null {
  const p = str(raw?.pipe, 200)
  if (!PIPE_PATH.test(p)) return null
  return { path: p, rate: int(raw?.rate) || 48000, channels: int(raw?.channels) || 2 }
}

export interface AudioState {
  pipe: string
  kind: 'desktop' | 'mic'
  state: 'opening' | 'capturing' | 'failed' | 'off'
  connected: boolean
  ended: boolean
  on: boolean // false: switched off, the pipe carries silence
  fallback: boolean // the chosen device isn't there; Windows' default is captured instead
  muted: boolean // Windows has the microphone muted
  device: string // the device being captured
  error: string
  peak: number // 0..1, the loudest sample since the last look
  written: number // frames sent to ffmpeg
  padded: number // frames of silence put in for gaps
  dropped: number
  captured: number
}

const PIPE_PATH = /^\\\\\.\\pipe\\evani-live-[a-z0-9-]{4,80}$/

export interface VideoRelayInfo {
  in: string // the capture ffmpeg writes raw NV12 pictures here (RGBA for the banner's relay)
  out: string // the stream's ffmpeg reads them here, at a steady rate
  width: number
  height: number
  fps: number
  format?: 'nv12' | 'rgba'
}

export function videoStartOf(raw: any): VideoRelayInfo | null {
  const i = str(raw?.in, 200)
  const o = str(raw?.out, 200)
  if (!PIPE_PATH.test(i) || !PIPE_PATH.test(o)) return null
  return { in: i, out: o, width: int(raw?.width), height: int(raw?.height), fps: int(raw?.fps), format: raw?.format === 'rgba' ? 'rgba' : 'nv12' }
}

export interface VideoState {
  pipe: string
  inConnected: boolean // a capture is sending pictures
  connected: boolean // the stream's ffmpeg is reading
  ended: boolean
  error: string
  framesIn: number // new pictures from the capture
  framesOut: number // pictures sent on (new or repeated)
  repeats: number
  sources: number // captures so far (one more each time the source changes)
  seeds: number // first pictures drawn by the helper for a still source (counted in framesIn too)
  smooth: number // a camera's wait line, in pictures (0: the latest picture each step)
  dropped: number // pictures the wait line let go because it grew too long
}

export function videoStatesOf(raw: unknown): VideoState[] {
  return list(raw)
    .filter((v: any) => v?.kind === 'video')
    .map((v: any) => ({
      pipe: str(v?.pipe, 120),
      inConnected: v?.inConnected === true,
      connected: v?.connected === true,
      ended: v?.ended === true,
      error: str(v?.error, 300),
      framesIn: int(v?.framesIn),
      framesOut: int(v?.framesOut),
      repeats: int(v?.repeats),
      sources: int(v?.sources),
      seeds: int(v?.seeds),
      smooth: int(v?.smooth),
      dropped: int(v?.dropped)
    }))
}

// How long a new capture may stay silent before the helper draws its first picture itself.
export const SEED_AFTER_MS = 400

// The soundtrack's pipe (kind "music"), from the helper's state.
export interface MusicState {
  pipe: string
  connected: boolean
  ended: boolean
  track: number // the place in the play order (-1: none)
  name: string // that file's name
  tracks: number
  playing: boolean
  elapsed: number // seconds into it
  unplayable: number // files skipped because they couldn't be played
  note: '' | 'ended' | 'nothing playable'
  error: string
  peak: number
}

export function musicStatesOf(raw: unknown): MusicState[] {
  return list(raw)
    .filter((a: any) => a?.kind === 'music')
    .map((a: any) => ({
      pipe: str(a?.pipe, 120),
      connected: a?.connected === true,
      ended: a?.ended === true,
      track: Number.isInteger(a?.track) ? Math.max(-1, a.track) : -1,
      name: str(a?.name, 300),
      tracks: int(a?.tracks),
      playing: a?.playing === true,
      elapsed: typeof a?.elapsed === 'number' && Number.isFinite(a.elapsed) ? Math.max(0, a.elapsed) : 0,
      unplayable: int(a?.unplayable),
      note: a?.note === 'ended' || a?.note === 'nothing playable' ? a.note : '',
      error: str(a?.error, 300),
      peak: typeof a?.peak === 'number' && Number.isFinite(a.peak) ? Math.max(0, Math.min(1, a.peak)) : 0
    }))
}

// The zoom watcher's answer: the Ctrl events since the last look (liveZoomCore.ts parseZoomEvents) and the
// cursor on the shared screen or window (0..1 across and down; ok false: not on it / not known).
export interface ZoomPollResult {
  ev: string
  ok: boolean
  u: number
  v: number
}

export function zoomPollOf(raw: any): ZoomPollResult {
  const fin = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0.5)
  return { ev: str(raw?.ev, 8000), ok: raw?.ok === true, u: fin(raw?.u), v: fin(raw?.v) }
}

export function audioStatesOf(raw: unknown): AudioState[] {
  return list(raw)
    .filter((a: any) => a?.kind === 'desktop' || a?.kind === 'mic')
    .map((a: any) => ({
    pipe: str(a?.pipe, 120),
    kind: a?.kind === 'mic' ? 'mic' : 'desktop',
    state: a?.state === 1 ? 'capturing' : a?.state === 2 ? 'failed' : a?.state === 3 ? 'off' : 'opening',
    connected: a?.connected === true,
    ended: a?.ended === true,
    on: a?.on !== false,
    fallback: a?.fallback === true,
    muted: a?.muted === true,
    device: str(a?.device, 400),
    error: str(a?.error, 300),
    peak: typeof a?.peak === 'number' && Number.isFinite(a.peak) ? Math.max(0, Math.min(1, a.peak)) : 0,
    written: int(a?.written),
    padded: int(a?.padded),
    dropped: int(a?.dropped),
    captured: int(a?.captured)
  }))
}
