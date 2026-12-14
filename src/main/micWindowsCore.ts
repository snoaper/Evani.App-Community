// The recording devices as Windows lists them, with each one's own mute and level, for the speak-to-type
// microphone's "no sound" notice (src/shared/micResolve.ts noSoundMessage: "… is muted in Windows"). Read only:
// nothing is set, opened or recorded; the Core Audio volume interface is only asked for its mute and level.
// Without Electron (voice.ts runs it through a hidden PowerShell; tests/micWindows.test.mjs).

import type { WindowsMic } from '../shared/micResolve'

export const MIC_WINDOWS_TIMEOUT_MS = 8000

// One JSON line: [{ name, muted, level, isDefault }] for the active recording devices.
export const MIC_WINDOWS_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] public class EvMicEnumerator { }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvMicEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IEvMicDevices devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IEvMicDevice device);
}
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvMicDevices { [PreserveSig] int GetCount(out int n); [PreserveSig] int Item(int i, out IEvMicDevice d); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvMicDevice {
  [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  [PreserveSig] int OpenPropertyStore(int access, out IEvMicProps props);
  [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[StructLayout(LayoutKind.Sequential)] public struct EvMicKey { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Sequential)] public struct EvMicVariant { public ushort vt; public ushort r1, r2, r3; public IntPtr p; public IntPtr p2; }
[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvMicProps { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetAt(int i, out EvMicKey k); [PreserveSig] int GetValue(ref EvMicKey k, out EvMicVariant v); }
// IAudioEndpointVolume: only its getters are called (the setters are placeholders).
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IEvMicVolume {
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
public static class EvMics {
  static string J(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < ' ') b.Append(' '); else b.Append(c); }
    return b.Append('"').ToString();
  }
  static string Name(IEvMicDevice d) {
    IEvMicProps props;
    if (d.OpenPropertyStore(0, out props) < 0) return "";
    var k = new EvMicKey { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
    EvMicVariant v;
    if (props.GetValue(ref k, out v) < 0 || v.vt != 31 || v.p == IntPtr.Zero) return "";
    return Marshal.PtrToStringUni(v.p);
  }
  public static string List() {
    var en = (IEvMicEnumerator)new EvMicEnumerator();
    string def = "";
    IEvMicDevice dd;
    if (en.GetDefaultAudioEndpoint(1, 0, out dd) >= 0 && dd != null) dd.GetId(out def);
    IEvMicDevices all;
    var sb = new StringBuilder("[");
    if (en.EnumAudioEndpoints(1, 1, out all) < 0) return "[]";
    int n; all.GetCount(out n);
    for (int i = 0; i < n; i++) {
      IEvMicDevice d; if (all.Item(i, out d) < 0) continue;
      string id; d.GetId(out id);
      string muted = "false", level = "null";
      try {
        Guid iid = typeof(IEvMicVolume).GUID; object o;
        if (d.Activate(ref iid, 23, IntPtr.Zero, out o) >= 0) {
          var vol = (IEvMicVolume)o; bool m; float l;
          if (vol.GetMute(out m) >= 0) muted = m ? "true" : "false";
          if (vol.GetMasterVolumeLevelScalar(out l) >= 0) level = l.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture);
        }
      } catch { }
      if (sb.Length > 1) sb.Append(',');
      sb.Append("{\"name\":").Append(J(Name(d))).Append(",\"muted\":").Append(muted).Append(",\"level\":").Append(level).Append(",\"isDefault\":").Append(id == def ? "true" : "false").Append('}');
    }
    return sb.Append(']').ToString();
  }
}
"@
[Console]::Out.Write([EvMics]::List())
`

// The reader's answer, checked; [] for anything it can't use.
export function parseMicWindows(stdout: string): WindowsMic[] {
  const text = String(stdout || '').trim()
  const start = text.indexOf('[')
  if (start < 0) return []
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const out: WindowsMic[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue
    const r = m as Record<string, unknown>
    if (typeof r.name !== 'string') continue
    const level = typeof r.level === 'number' && Number.isFinite(r.level) ? Math.max(0, Math.min(1, r.level)) : null
    out.push({ name: r.name, muted: r.muted === true, level, isDefault: r.isDefault === true })
  }
  return out
}

// Asked through `run` (a hidden PowerShell); never throws: [] when it can't be read (not Windows, slow, refused).
export async function readMicWindows(run: (script: string, timeoutMs: number) => Promise<string>, platform = process.platform): Promise<WindowsMic[]> {
  if (platform !== 'win32') return []
  try {
    return parseMicWindows(await run(MIC_WINDOWS_PS, MIC_WINDOWS_TIMEOUT_MS))
  } catch {
    return []
  }
}
