// Evani.Live Stream: this PC's graphics cards as the stream sees them (the Graphics cards card in the
// Go live step's Details; docs/concepts/evani-live-stream-experience.md, theme 3). Without Electron:
// liveStream.ts asks the picker's helper (liveHelperCore.ts, whose C# includes LIVE_CARDS_CS below)
// for Windows' own adapter list (DXGI: the order ffmpeg's -init_hw_device d3d11va=<n> counts in,
// each card's memory, and the screens it drives); tests/liveGpu.test.mjs checks the parsing and the
// matching with Settings › Speed's card list (gpuCards.ts) without any real card.

import type { GpuCard } from '../shared/gpuPick'

export const LIVE_CARDS_CS = String.raw`
public static class EvCards {
  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct ADESC {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId, DeviceId, SubSysId, Revision;
    public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
    public LUID AdapterLuid;
    public uint Flags;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct ODESC {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    public int L, T, R, B;
    public int AttachedToDesktop;
    public int Rotation;
    public IntPtr Monitor;
  }
  // Only the slots that are called have real signatures; the others keep the table's order.
  [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFactory1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumAdapters(); void MakeWindowAssociation(); void GetWindowAssociation(); void CreateSwapChain(); void CreateSoftwareAdapter();
    [PreserveSig] int EnumAdapters1(uint i, out IAdapter1 a);
  }
  [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAdapter1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    [PreserveSig] int EnumOutputs(uint i, out IOutput o);
    void GetDesc(); void CheckInterfaceSupport();
    [PreserveSig] int GetDesc1(out ADESC d);
  }
  [ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IOutput {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    [PreserveSig] int GetDesc(out ODESC d);
  }
  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr f);

  public static string Adapters() {
    Guid g = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IntPtr raw;
    if (CreateDXGIFactory1(ref g, out raw) != 0 || raw == IntPtr.Zero) return "[]";
    IFactory1 f = (IFactory1)Marshal.GetObjectForIUnknown(raw);
    Marshal.Release(raw);
    StringBuilder sb = new StringBuilder("[");
    for (uint i = 0; i < 16; i++) {
      IAdapter1 a;
      if (f.EnumAdapters1(i, out a) != 0 || a == null) break;
      ADESC d;
      if (a.GetDesc1(out d) != 0) { Marshal.ReleaseComObject(a); continue; }
      StringBuilder mons = new StringBuilder("[");
      for (uint o = 0; o < 16; o++) {
        IOutput op;
        if (a.EnumOutputs(o, out op) != 0 || op == null) break;
        ODESC od;
        if (op.GetDesc(out od) == 0 && od.AttachedToDesktop != 0) {
          if (mons.Length > 1) mons.Append(',');
          mons.Append('"').Append(od.Monitor.ToInt64()).Append('"');
        }
        Marshal.ReleaseComObject(op);
      }
      mons.Append(']');
      if (sb.Length > 1) sb.Append(',');
      sb.Append("{\"index\":").Append(i).Append(",\"name\":").Append(EvLive.J(d.Description))
        .Append(",\"vendor\":").Append(d.VendorId).Append(",\"memoryMb\":").Append((long)(d.DedicatedVideoMemory.ToUInt64() / 1048576UL))
        .Append(",\"software\":").Append((d.Flags & 2) != 0 ? "true" : "false").Append(",\"monitors\":").Append(mons.ToString()).Append('}');
      Marshal.ReleaseComObject(a);
    }
    Marshal.ReleaseComObject(f);
    return sb.Append(']').ToString();
  }
}
`

// The helper's op for it (its switch in LIVE_HELPER_SCRIPT).
export const LIVE_CARDS_OPS = ["      'adapters' { $r = [EvCards]::Adapters() }"]

// One of Windows' graphics adapters, as the helper reports it.
export interface DxgiAdapter {
  index: number // DXGI's order: what d3d11va=<n> means to ffmpeg
  name: string
  vendor: 'nvidia' | 'amd' | 'intel' | 'other'
  memoryMb: number
  monitors: string[] // HMONITOR handles of the screens it drives (the picker's "screen:<handle>")
}

const VENDOR: Record<number, DxgiAdapter['vendor']> = { 0x10de: 'nvidia', 0x1002: 'amd', 0x1022: 'amd', 0x8086: 'intel' }
const clean = (s: unknown, max = 128): string => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '')
// Not cards: Windows' own software adapter and remote or virtual displays.
const VIRTUAL = /microsoft basic (display|render)|remote display|remote desktop|virtual|parsec|citrix|indirect display|spacedesk|displaylink|splashtop|teamviewer|hyper-v/i

// The helper's answer, checked: real cards only, in DXGI order.
export function adaptersOf(raw: unknown): DxgiAdapter[] {
  const list = Array.isArray(raw) ? raw : []
  const out: DxgiAdapter[] = []
  for (const r of list as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue
    const index = Number(r.index)
    const name = clean(r.name)
    if (!Number.isInteger(index) || index < 0 || index > 15 || !name || r.software === true || VIRTUAL.test(name)) continue
    const mem = Number(r.memoryMb)
    const monitors = Array.isArray(r.monitors) ? (r.monitors as unknown[]).filter((m): m is string => typeof m === 'string' && /^\d{1,20}$/.test(m)).slice(0, 16) : []
    out.push({ index, name, vendor: VENDOR[Number(r.vendor)] ?? 'other', memoryMb: Number.isFinite(mem) && mem > 0 ? Math.round(mem) : 0, monitors })
    if (out.length >= 16) break
  }
  return out
}

// A card the stream can use: Windows' adapter, matched to Settings › Speed's card (its id, and the
// NVIDIA card number NVENC's -gpu takes).
export interface LiveCard {
  id: string // Settings › Speed's id when matched ('nv:…', 'pnp:…'), else 'dxgi:<name>#<n>'
  name: string
  vendor: DxgiAdapter['vendor']
  memoryMb: number
  dxgiIndex: number
  cudaIndex?: number
  monitors: string[]
}

const norm = (s: string) => s.toLowerCase().replace(/\(r\)|\(tm\)|[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()

// DXGI's list is the truth for what ffmpeg can be pointed at; Settings › Speed's list adds the stable
// id and NVIDIA's card numbers. Same-named cards pair in order.
export function liveCardsOf(adapters: readonly DxgiAdapter[], known: readonly GpuCard[]): LiveCard[] {
  const used = new Set<string>()
  const seen = new Map<string, number>()
  return adapters.map((a) => {
    const k = known.find((c) => !used.has(c.id) && norm(c.name) === norm(a.name)) ?? known.find((c) => !used.has(c.id) && c.vendor === a.vendor && c.vendor !== 'other' && known.filter((x) => x.vendor === a.vendor).length === 1)
    if (k) used.add(k.id)
    const n = (seen.get(a.name) ?? 0) + 1
    seen.set(a.name, n)
    return {
      id: k?.id ?? `dxgi:${a.name}#${n}`,
      name: a.name,
      vendor: a.vendor,
      memoryMb: a.memoryMb || k?.memoryMb || 0,
      dxgiIndex: a.index,
      ...(k?.cudaIndex !== undefined ? { cudaIndex: k.cudaIndex } : {}),
      monitors: a.monitors
    }
  })
}
