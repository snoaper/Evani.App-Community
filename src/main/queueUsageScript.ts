// The Windows sampler behind the computer queue's live numbers (queueUsage.ts starts it while the panel is open).
// Electron-free text: one long-running PowerShell that loads a little C# once and then, every couple of seconds, asks
// Windows itself (no WMI, no new process per look):
//   - NtQuerySystemInformation(SystemProcessInformation): every process's id, parent, start time, CPU time and
//     private working set (Task Manager's "Memory" column) in one call;
//   - NtQueryInformationProcess(ProcessCommandLineInformation): the command line, only once per new program started
//     straight under a Claude or OpenAI session (the shells helpers' commands run in, also the host's claude-<n>-<n>.exe
//     copies), or whose parent is gone (a leftover test or build);
//   - PDH "\GPU Engine(*)\Utilization Percentage": each process's load on each graphics engine (what Task Manager adds up).
// It ends by itself when Evani.App's process is gone, or when its output is closed.
//
// What it prints per look (parsed by queueUsageCore.ts parseWindowsBlock):
//   B|<ms on its own clock>
//   P|<pid>|<parent>|<start FILETIME>|<CPU time, 100 ns>|<private working set bytes>|<name>
//   C|<pid>|<start FILETIME>|<command line>
//   G|<pid>|<engine>|<percent>        (only engines in use)
//   E|<gpu: ok or off>
// The first line it ever prints is H|<gpu: ok or off>. Its second look comes $First ms after its first (CPU needs two
// looks), so the panel's numbers come within about a second of it starting; then one every $Every ms.

export const WINDOWS_SAMPLER_SCRIPT = String.raw`param([int]$Parent = 0, [int]$Every = 2000, [int]$First = 500)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class EvaniUsage {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int ret);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhOpenQueryW(string src, IntPtr user, out IntPtr q);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhAddEnglishCounterW(IntPtr q, string path, IntPtr user, out IntPtr c);
  [DllImport("pdh.dll")] static extern int PdhCollectQueryData(IntPtr q);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhGetFormattedCounterArrayW(IntPtr c, uint fmt, ref uint size, out uint count, IntPtr buf);

  static IntPtr buf = IntPtr.Zero;
  static int bufLen = 0;
  static IntPtr gq = IntPtr.Zero, gc = IntPtr.Zero;
  static bool gpuOk = false;
  static IntPtr gbuf = IntPtr.Zero;
  static uint gbufLen = 0;
  static HashSet<string> told = new HashSet<string>();
  // A Claude or OpenAI session's program: claude.exe, codex.exe, or the copy the helper host runs (evani-inference.exe; on a host from an earlier build, claude-<size>-<mtime>.exe).
  static readonly System.Text.RegularExpressions.Regex SessionName = new System.Text.RegularExpressions.Regex(@"^(claude|codex|evani-inference)(-\d+-\d+)?\.exe$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
  static bool IsSession(string name) { return name != null && SessionName.IsMatch(name); }

  public static string GpuInit() {
    try {
      if (PdhOpenQueryW(null, IntPtr.Zero, out gq) != 0) return "off";
      if (PdhAddEnglishCounterW(gq, "\\GPU Engine(*)\\Utilization Percentage", IntPtr.Zero, out gc) != 0) return "off";
      PdhCollectQueryData(gq);
      gpuOk = true;
      return "ok";
    } catch { return "off"; }
  }

  static string Clean(string s) { return s == null ? "" : s.Replace('\r', ' ').Replace('\n', ' ').Replace('|', ' '); }

  static string CmdLine(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      int len = 0;
      NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out len);
      if (len <= 0 || len > (1 << 20)) return null;
      IntPtr b = Marshal.AllocHGlobal(len);
      try {
        if (NtQueryInformationProcess(h, 60, b, len, out len) != 0) return null;
        int l = (ushort)Marshal.ReadInt16(b, 0);
        IntPtr s = Marshal.ReadIntPtr(b, IntPtr.Size);
        return s == IntPtr.Zero ? "" : Marshal.PtrToStringUni(s, l / 2);
      } finally { Marshal.FreeHGlobal(b); }
    } catch { return null; } finally { CloseHandle(h); }
  }

  // One look. null: Evani.App's process is gone (the sampler stops).
  public static string Tick(int parent) {
    if (IntPtr.Size != 8) return "X|32-bit\n";
    if (bufLen == 0) { bufLen = 1 << 21; buf = Marshal.AllocHGlobal(bufLen); }
    int ret, status;
    while ((status = NtQuerySystemInformation(5, buf, bufLen, out ret)) == unchecked((int)0xC0000004)) {
      Marshal.FreeHGlobal(buf);
      bufLen = Math.Max(ret + 65536, bufLen * 2);
      buf = Marshal.AllocHGlobal(bufLen);
    }
    var sb = new StringBuilder(64 * 1024);
    sb.Append("B|").Append(Environment.TickCount & int.MaxValue).Append('\n');
    if (status != 0) { sb.Append("X|ntq ").Append(status).Append("\nE|off\n"); return sb.ToString(); }
    var pids = new List<long>(); var ppids = new List<long>(); var creates = new List<long>(); var names = new List<string>();
    var byPid = new Dictionary<long, string>();
    var createOf = new Dictionary<long, long>();
    bool parentAlive = parent <= 0;
    int off = 0;
    while (true) {
      IntPtr p = IntPtr.Add(buf, off);
      int next = Marshal.ReadInt32(p, 0);
      long priv = Marshal.ReadInt64(p, 0x08);
      long create = Marshal.ReadInt64(p, 0x20);
      long cpu = Marshal.ReadInt64(p, 0x28) + Marshal.ReadInt64(p, 0x30);
      int nlen = (ushort)Marshal.ReadInt16(p, 0x38);
      IntPtr nbuf = Marshal.ReadIntPtr(p, 0x40);
      string name = nbuf == IntPtr.Zero ? "" : Marshal.PtrToStringUni(nbuf, nlen / 2);
      long pid = Marshal.ReadIntPtr(p, 0x50).ToInt64();
      long ppid = Marshal.ReadIntPtr(p, 0x58).ToInt64();
      if (pid == parent) parentAlive = true;
      if (pid > 0) {
        sb.Append("P|").Append(pid).Append('|').Append(ppid).Append('|').Append(create).Append('|').Append(cpu).Append('|').Append(priv).Append('|').Append(Clean(name)).Append('\n');
        pids.Add(pid); ppids.Add(ppid); creates.Add(create); names.Add(name);
        byPid[pid] = name;
        createOf[pid] = create;
      }
      if (next == 0) break;
      off += next;
    }
    if (!parentAlive) return null;
    // Command lines: once per program started straight under a Claude or OpenAI session, and once per program whose
    // parent is gone (a helper's test or build that outlived it: its folder in the command line says whose it is).
    var alive = new HashSet<string>();
    for (int i = 0; i < pids.Count; i++) {
      string up;
      // (Not the helper's own program under the host, which has the same name: its command line isn't a job's, and is left unread.)
      bool underSession = byPid.TryGetValue(ppids[i], out up) && IsSession(up) && !(up.Equals(names[i], StringComparison.OrdinalIgnoreCase) && names[i].StartsWith("evani-inference", StringComparison.OrdinalIgnoreCase));
      long parentCreate;
      bool orphan = pids[i] > 4 && (!createOf.TryGetValue(ppids[i], out parentCreate) || parentCreate > creates[i] + 10000000L);
      if (!underSession && !orphan) continue;
      string key = pids[i] + ":" + creates[i];
      alive.Add(key);
      if (told.Contains(key)) continue;
      told.Add(key);
      string cmd = CmdLine((int)pids[i]);
      if (cmd != null) sb.Append("C|").Append(pids[i]).Append('|').Append(creates[i]).Append('|').Append(Clean(cmd.Length > 4000 ? cmd.Substring(0, 4000) : cmd)).Append('\n');
    }
    told.IntersectWith(alive);
    // The graphics lines first, then the end line (Gpu appends to sb, so it can't run inside the E| line's Append).
    bool gpu = Gpu(sb);
    sb.Append("E|").Append(gpu ? "ok" : "off").Append('\n');
    return sb.ToString();
  }

  static bool Gpu(StringBuilder sb) {
    if (!gpuOk) return false;
    try {
      if (PdhCollectQueryData(gq) != 0) return false;
      uint size = gbufLen, count;
      int st = PdhGetFormattedCounterArrayW(gc, 0x200 | 0x8000, ref size, out count, gbuf);
      if (st == unchecked((int)0x800007D2)) {
        if (gbuf != IntPtr.Zero) Marshal.FreeHGlobal(gbuf);
        gbufLen = size + 4096; gbuf = Marshal.AllocHGlobal((int)gbufLen); size = gbufLen;
        st = PdhGetFormattedCounterArrayW(gc, 0x200 | 0x8000, ref size, out count, gbuf);
      }
      if (st != 0) return st == unchecked((int)0xC0000BBA) || st == unchecked((int)0x800007D5); // no instances yet: still measurable
      for (int i = 0; i < count; i++) {
        IntPtr item = IntPtr.Add(gbuf, i * 24);
        uint cs = (uint)Marshal.ReadInt32(item, 8);
        if (cs > 1) continue;
        double v = BitConverter.Int64BitsToDouble(Marshal.ReadInt64(item, 16));
        if (!(v > 0.05)) continue;
        string n = Marshal.PtrToStringUni(Marshal.ReadIntPtr(item, 0));
        if (n == null || !n.StartsWith("pid_")) continue;
        int us = n.IndexOf('_', 4);
        if (us < 0) continue;
        sb.Append("G|").Append(n.Substring(4, us - 4)).Append('|').Append(Clean(n.Substring(us + 1))).Append('|').Append(Math.Round(v, 2).ToString(System.Globalization.CultureInfo.InvariantCulture)).Append('\n');
      }
      return true;
    } catch { return false; }
  }
}
'@
[Console]::Out.WriteLine('H|' + [EvaniUsage]::GpuInit())
[Console]::Out.Flush()
$looks = 0
while ($true) {
  $t = [EvaniUsage]::Tick($Parent)
  if ($null -eq $t) { break }
  [Console]::Out.Write($t)
  [Console]::Out.Flush()
  $looks++
  # CPU and the graphics card need two looks: the second comes soon after the first, then every $Every ms.
  if ($looks -lt 2) { Start-Sleep -Milliseconds $First } else { Start-Sleep -Milliseconds $Every }
}
`
