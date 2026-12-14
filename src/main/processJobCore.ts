// Tying Claude Code's processes to Evani.App (processJob.ts runs it): the small
// helper's code and what it says back. No Electron here, so tests run it in Node.
//
// Why. On Windows, ending a program doesn't end what it started. A Claude Code
// session starts MCP servers, shells, builds, test runners and headless
// browsers; when the session ends badly, or Evani.App crashes or is ended from
// Task Manager, those can keep running for hours with nobody watching them.
//
// How (our own design, written for Evani.App). A helper process, started by
// Evani.App, holds a Windows job object set to end every process in it when the
// job is closed. Every couple of seconds it looks for new Claude Code
// processes started by Evani.App and puts each one in the job, together with
// everything it has started so far; whatever they start afterwards joins the
// job by itself. When Evani.App goes (it quits, crashes or is ended), the helper
// notices, waits a few seconds so Claude Code can finish by itself, and exits:
// Windows then ends what's still in the job. Processes that ask to leave a job
// may (so tools that need to aren't broken). The updater is never in it: it is
// started outside Evani.App's process tree (scripts/updater.mjs --detach).
//
// Each session also gets a job of its own inside that one, so when a session
// ends while Evani.App stays open, the helper says so ("ended"), and Evani.App
// can stop what it left running ("close"), sparing the processes it names
// (a dev server whose page you're looking at) with what started them and what
// they started. Processes you started yourself are never in any of these jobs.
//
// The helper is PowerShell running a little C# (compiled by .NET on the PC),
// so there's nothing to install. If it can't start, everything works as before.
//
// What each session starts (the process manager, procManager.ts). Each
// session's own job reports every process that joins it, and every exit,
// through a completion port: Windows tells the helper as it happens, nothing
// polls. The helper keeps a handle to each one (so its id can't be reused while
// we know it), reads its start time, program and command line once, and says
// "proc"; "gone" when it exits. "kill" closes one of them with what it started:
// politely first (its windows are asked to close), then for good after a few
// seconds, deepest first, only processes in the session's job, each checked by
// id and start time, never a Windows system process. Microsoft's documentation
// only (job objects, completion ports, process information).
//
// What runs outside the jobs (a test browser that left its job, a script a
// session left running in the background, a build you started in a project's
// folder). Every few seconds, and when you open the list, the helper takes one
// look at every process on the PC in a single call (NtQuerySystemInformation:
// memory, CPU time, disk bytes, parent, start time; no per-process polling), and
// reports the heavy ones (and what started them, up to Evani.App or Windows) with
// "xp" (once each: program, command line, folder, project from its environment)
// and "xs" (each look: memory, CPU and disk now). procManagerCore.ts decides
// which project each belongs to. "killout" closes one such tree when you ask.

export const HELPER_VERSION = 4
export const SCAN_EVERY_MS = 5000 // the look at the whole PC for heavy programs outside the jobs
export const SWEEP_EVERY_MS = 2000
export const GRACE_MS = 5000 // after Evani.App goes: time for Claude Code to finish by itself
export const SESSION_END_GRACE_MS = 30_000 // after a session ends: then what it left running is stopped
export const SESSION_NAMES = ['claude.exe'] // the bundled Claude Code (and a claude.exe set in Settings)

// The C# side. C# 5 only (what Windows PowerShell 5.1's compiler takes).
export const HELPER_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace VibeDeck {
  public static class WorkJob {
    [StructLayout(LayoutKind.Sequential)]
    struct Basic {
      public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
      public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Io { public ulong R1, R2, R3, R4, R5, R6; }
    [StructLayout(LayoutKind.Sequential)]
    struct Extended {
      public Basic Limits; public Io Counters; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
      public long TotalUserTime; public long TotalKernelTime; public long PeriodUserTime; public long PeriodKernelTime;
      public uint PageFaults; public uint TotalProcesses; public uint ActiveProcesses; public uint TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
      public uint Size; public uint Usage; public uint Pid; public IntPtr HeapId; public uint ModuleId; public uint Threads;
      public uint ParentPid; public int PriorityBase; public uint Flags;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe;
    }
    // JOBOBJECT_ASSOCIATE_COMPLETION_PORT
    [StructLayout(LayoutKind.Sequential)]
    struct PortInfo { public IntPtr Key; public IntPtr Port; }
    // PROCESS_BASIC_INFORMATION (winternl.h)
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo { public IntPtr ExitStatus; public IntPtr PebBaseAddress; public IntPtr Affinity; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr ParentProcessId; }
    delegate bool WindowProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, uint size, IntPtr returned);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] static extern bool QueryJobList(IntPtr job, int infoClass, IntPtr info, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inJob);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out UIntPtr key, out IntPtr detail, uint ms);
    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)] static extern bool SetPort(IntPtr job, int infoClass, ref PortInfo info, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, ref BasicInfo info, uint size, out uint returned);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr hwnd, uint message, IntPtr w, IntPtr l);
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int infoClass, IntPtr info, int size, out int needed);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();

    const uint KILL_ON_JOB_CLOSE = 0x2000;
    const uint BREAKAWAY_OK = 0x800;
    const uint SET_QUOTA = 0x0100, TERMINATE = 0x0001, QUERY_LIMITED = 0x1000, SYNCHRONIZE = 0x00100000, VM_READ = 0x0010;
    const uint MSG_NEW_PROCESS = 6, MSG_EXIT_PROCESS = 7, MSG_ABNORMAL_EXIT_PROCESS = 8;
    // Windows' own processes: never closed, whatever asks.
    static readonly string[] never = new string[] { "system", "idle", "smss", "csrss", "wininit", "winlogon", "services", "lsass", "svchost", "explorer", "dllhost", "sihost", "runtimebroker", "applicationframehost", "wmiprvse", "fontdrvhost", "dwm", "ctfmon", "taskhostw", "searchhost", "startmenuexperiencehost", "shellexperiencehost", "conhost" };

    class Session { public uint Pid; public IntPtr Job; public IntPtr Handle; }
    // A process a session's job reported, with the handle that keeps its id ours.
    // Busy: being closed (its handle is in use); Ended: it exited meanwhile.
    class Proc { public uint Pid; public uint Session; public uint Parent; public long Created; public IntPtr Handle; public string Exe; public bool Busy; public bool Ended; }

    static IntPtr job = IntPtr.Zero;
    static readonly object gate = new object();
    static readonly Dictionary<uint, Session> sessions = new Dictionary<uint, Session>();
    static uint parentPid;
    static long parentCreated;
    static string[] names;
    static int adoptedSessions;
    static IntPtr port = IntPtr.Zero;
    static readonly object procGate = new object();
    static readonly Dictionary<uint, Proc> procs = new Dictionary<uint, Proc>();

    static void Say(string line) { lock (gate) { Console.Out.WriteLine(line); Console.Out.Flush(); } }

    static long CreatedAt(uint pid) {
      IntPtr h = OpenProcess(QUERY_LIMITED, false, pid);
      if (h == IntPtr.Zero) return -1;
      long created, exited, kernel, user;
      bool ok = GetProcessTimes(h, out created, out exited, out kernel, out user);
      CloseHandle(h);
      return ok ? created : -1;
    }

    static List<Entry> Snapshot() {
      List<Entry> list = new List<Entry>();
      IntPtr snap = CreateToolhelp32Snapshot(0x2, 0);
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
      Entry e = new Entry();
      e.Size = (uint)Marshal.SizeOf(typeof(Entry));
      if (Process32FirstW(snap, ref e)) {
        do { list.Add(e); e = new Entry(); e.Size = (uint)Marshal.SizeOf(typeof(Entry)); } while (Process32NextW(snap, ref e));
      }
      CloseHandle(snap);
      return list;
    }

    // In the job already? (false when it can't be opened: it's gone, or not ours to touch)
    static bool InJob(uint pid, IntPtr j, out bool canOpen) {
      canOpen = false;
      IntPtr h = OpenProcess(QUERY_LIMITED, false, pid);
      if (h == IntPtr.Zero) return false;
      canOpen = true;
      bool inJob;
      bool ok = IsProcessInJob(h, j, out inJob);
      CloseHandle(h);
      return ok && inJob;
    }

    static bool Assign(IntPtr j, uint pid) {
      IntPtr h = OpenProcess(SET_QUOTA | TERMINATE, false, pid);
      if (h == IntPtr.Zero) return false;
      bool ok = AssignProcessToJobObject(j, h);
      CloseHandle(h);
      return ok;
    }

    static IntPtr NewJob(uint flags) {
      IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
      if (j == IntPtr.Zero) return j;
      Extended info = new Extended();
      info.Limits.LimitFlags = flags;
      if (!SetInformationJobObject(j, 9, ref info, (uint)Marshal.SizeOf(typeof(Extended)))) { CloseHandle(j); return IntPtr.Zero; }
      return j;
    }

    static int Count(IntPtr j) {
      Accounting a;
      if (!QueryInformationJobObject(j, 1, out a, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return -1;
      return (int)a.ActiveProcesses;
    }

    static List<uint> Members(IntPtr j) {
      List<uint> list = new List<uint>();
      int cap = 4096;
      int size = 8 + cap * IntPtr.Size;
      IntPtr buf = Marshal.AllocHGlobal(size);
      try {
        if (!QueryJobList(j, 3, buf, (uint)size, IntPtr.Zero)) return list;
        int n = Marshal.ReadInt32(buf, 4);
        for (int i = 0; i < n && i < cap; i++) list.Add(IntPtr.Size == 8 ? (uint)Marshal.ReadInt64(buf, 8 + i * 8) : (uint)Marshal.ReadInt32(buf, 8 + i * 4));
      } finally { Marshal.FreeHGlobal(buf); }
      return list;
    }

    // The session and everything it started so far, into Evani.App's job and into a
    // job of the session's own (inside Evani.App's). The session first: what it
    // starts from now on joins both by itself. A child counts only if it started
    // after its parent, so a reused process id never pulls in a stranger.
    static int AdoptTree(uint root, List<Entry> all, out IntPtr own) {
      own = IntPtr.Zero;
      if (!Assign(job, root)) return 0;
      int count = 1;
      own = NewJob(BREAKAWAY_OK);
      // The port first, then the session: so its own start is reported too.
      if (own != IntPtr.Zero && port != IntPtr.Zero) {
        PortInfo pi = new PortInfo();
        pi.Key = new IntPtr((long)root);
        pi.Port = port;
        SetPort(own, 7, ref pi, (uint)Marshal.SizeOf(typeof(PortInfo)));
      }
      if (own != IntPtr.Zero && !Assign(own, root)) { CloseHandle(own); own = IntPtr.Zero; }
      Queue<uint> todo = new Queue<uint>();
      todo.Enqueue(root);
      HashSet<uint> seen = new HashSet<uint>();
      seen.Add(root);
      while (todo.Count > 0) {
        uint parent = todo.Dequeue();
        long parentAt = CreatedAt(parent);
        foreach (Entry e in all) {
          if (e.ParentPid != parent || seen.Contains(e.Pid)) continue;
          long childAt = CreatedAt(e.Pid);
          if (parentAt < 0 || childAt < parentAt) continue;
          seen.Add(e.Pid);
          bool canOpen;
          bool inOuter = InJob(e.Pid, job, out canOpen);
          if (canOpen) {
            if (own != IntPtr.Zero && Assign(own, e.Pid)) count++;
            else if (!inOuter && Assign(job, e.Pid)) count++;
          }
          todo.Enqueue(e.Pid);
        }
      }
      return count;
    }

    // Tell Evani.App when a session ends (it decides what to stop, and when).
    static void Watch(Session s) {
      Thread t = new Thread(delegate () {
        WaitForSingleObject(s.Handle, 0xFFFFFFFF);
        int left = s.Job == IntPtr.Zero ? 0 : Count(s.Job);
        Say("ended " + s.Pid + " " + left);
      });
      t.IsBackground = true;
      t.Start();
    }

    // New Claude Code sessions Evani.App started: into the job, with what they started.
    public static void Sweep() {
      lock (gate) {
        List<Entry> all = Snapshot();
        foreach (Entry e in all) {
          if (e.ParentPid != parentPid) continue;
          bool named = false;
          foreach (string n in names) if (string.Equals(e.Exe, n, StringComparison.OrdinalIgnoreCase)) named = true;
          if (!named) continue;
          long at = CreatedAt(e.Pid);
          if (at < 0 || at < parentCreated) continue;
          bool canOpen;
          if (InJob(e.Pid, job, out canOpen) || !canOpen) continue;
          IntPtr own;
          int count = AdoptTree(e.Pid, all, out own);
          if (count > 0) {
            adoptedSessions++;
            Session s = new Session();
            s.Pid = e.Pid;
            s.Job = own;
            s.Handle = OpenProcess(SYNCHRONIZE | QUERY_LIMITED, false, e.Pid);
            sessions[e.Pid] = s;
            Console.Out.WriteLine("adopted " + e.Pid + " " + count);
            Console.Out.Flush();
            if (s.Handle != IntPtr.Zero) Watch(s);
          } else { Console.Out.WriteLine("skipped " + e.Pid + " " + Marshal.GetLastWin32Error()); Console.Out.Flush(); }
        }
      }
    }

    // A session ended: stop what it left running, except the processes named (with
    // what started them and what they started, inside that session).
    static void Close(uint pid, HashSet<uint> keep) {
      Session s;
      lock (gate) {
        if (!sessions.TryGetValue(pid, out s)) { Console.Out.WriteLine("closed " + pid + " 0 0"); Console.Out.Flush(); return; }
        sessions.Remove(pid);
      }
      if (s.Job == IntPtr.Zero) { Say("closed " + pid + " 0 0"); if (s.Handle != IntPtr.Zero) CloseHandle(s.Handle); return; }
      List<uint> members = Members(s.Job);
      HashSet<uint> inJob = new HashSet<uint>(members);
      Dictionary<uint, uint> parentOf = new Dictionary<uint, uint>();
      Dictionary<uint, List<uint>> childrenOf = new Dictionary<uint, List<uint>>();
      foreach (Entry e in Snapshot()) {
        parentOf[e.Pid] = e.ParentPid;
        List<uint> kids;
        if (!childrenOf.TryGetValue(e.ParentPid, out kids)) { kids = new List<uint>(); childrenOf[e.ParentPid] = kids; }
        kids.Add(e.Pid);
      }
      HashSet<uint> kept = new HashSet<uint>();
      foreach (uint k in keep) {
        if (!inJob.Contains(k)) continue;
        Queue<uint> down = new Queue<uint>();
        down.Enqueue(k);
        while (down.Count > 0) {
          uint p = down.Dequeue();
          if (!kept.Add(p)) continue;
          List<uint> kids;
          if (childrenOf.TryGetValue(p, out kids)) foreach (uint c in kids) if (inJob.Contains(c)) down.Enqueue(c);
        }
        uint up;
        uint cur = k;
        while (parentOf.TryGetValue(cur, out up) && inJob.Contains(up) && kept.Add(up)) cur = up;
      }
      int killed = 0;
      foreach (uint m in members) {
        if (kept.Contains(m)) continue;
        IntPtr h = OpenProcess(TERMINATE | QUERY_LIMITED, false, m);
        if (h == IntPtr.Zero) continue;
        // Never a Windows process (or one we can't name), never your own browser,
        // even if it ended up in the session's job (a session that opened a page with no browser running).
        long startedAt, exitedAt, kernelTime, userTime;
        string exe = ImagePath(h);
        if (!GetProcessTimes(h, out startedAt, out exitedAt, out kernelTime, out userTime) || Never(exe) || YourBrowser(m, startedAt, exe)) { kept.Add(m); CloseHandle(h); continue; }
        if (TerminateProcess(h, 1)) killed++;
        CloseHandle(h);
      }
      CloseHandle(s.Job);
      if (s.Handle != IntPtr.Zero) CloseHandle(s.Handle);
      Say("closed " + pid + " " + killed + " " + kept.Count);
    }

    // ---- What each session starts (the process manager, procManager.ts) ----

    static string Clean(string s, int max) {
      if (s == null) return "";
      StringBuilder b = new StringBuilder(Math.Min(s.Length, max));
      foreach (char c in s) { if (b.Length >= max) break; b.Append(c < ' ' ? ' ' : c); }
      return b.ToString();
    }

    static string ImagePath(IntPtr h) {
      StringBuilder b = new StringBuilder(1024);
      uint size = 1024;
      return QueryFullProcessImageNameW(h, 0, b, ref size) ? b.ToString(0, (int)size) : "";
    }

    static string NameOf(string exe) {
      string n = exe ?? "";
      int slash = Math.Max(n.LastIndexOf('\\'), n.LastIndexOf('/'));
      if (slash >= 0) n = n.Substring(slash + 1);
      if (n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) n = n.Substring(0, n.Length - 4);
      return n.ToLowerInvariant();
    }

    // A Windows process (or one we can't name): never closed.
    static bool Never(string exe) {
      string n = NameOf(exe);
      if (n.Length == 0) return true;
      foreach (string x in never) if (n == x) return true;
      return false;
    }

    static byte[] Read(IntPtr h, long at, int size) {
      byte[] buf = new byte[size];
      IntPtr got;
      if (!ReadProcessMemory(h, new IntPtr(at), buf, new IntPtr(size), out got) || got.ToInt64() != size) return null;
      return buf;
    }

    // The project a session is for: VIBEDECK_PROJECT_ID in its environment.
    static string ProjectOf(IntPtr h, long at) {
      StringBuilder all = new StringBuilder();
      long cur = at;
      for (int n = 0; n < 16; n++) {
        int size = (int)(4096 - (cur & 4095));
        byte[] b = Read(h, cur, size);
        if (b == null) break;
        all.Append(Encoding.Unicode.GetString(b));
        cur += size;
        if (all.ToString().IndexOf("\0\0", StringComparison.Ordinal) >= 0) break;
      }
      foreach (string kv in all.ToString().Split('\0')) {
        if (kv.Length == 0) break;
        if (kv.StartsWith("VIBEDECK_PROJECT_ID=", StringComparison.OrdinalIgnoreCase)) return kv.Substring(20);
      }
      return null;
    }

    // Its parent, its command line and (for a session) its project, read once from
    // the process's parameters (PEB, RTL_USER_PROCESS_PARAMETERS). 64-bit only.
    static void Details(uint pid, bool session, out uint parent, out string cmd, out string project) {
      parent = 0; cmd = ""; project = null;
      IntPtr h = OpenProcess(QUERY_LIMITED | VM_READ, false, pid);
      if (h == IntPtr.Zero) return;
      try {
        BasicInfo bi = new BasicInfo();
        uint ret;
        if (NtQueryInformationProcess(h, 0, ref bi, (uint)Marshal.SizeOf(typeof(BasicInfo)), out ret) != 0) return;
        parent = (uint)bi.ParentProcessId.ToInt64();
        if (IntPtr.Size != 8 || bi.PebBaseAddress == IntPtr.Zero) return;
        byte[] p = Read(h, bi.PebBaseAddress.ToInt64() + 0x20, 8);
        if (p == null) return;
        long parms = BitConverter.ToInt64(p, 0);
        byte[] u = Read(h, parms + 0x70, 0x18);
        if (u == null) return;
        int len = BitConverter.ToUInt16(u, 0);
        long text = BitConverter.ToInt64(u, 8);
        long env = BitConverter.ToInt64(u, 0x10);
        if (len > 0 && text != 0) {
          byte[] c = Read(h, text, Math.Min(len, 8192));
          if (c != null) cmd = Encoding.Unicode.GetString(c);
        }
        if (session && env != 0) project = ProjectOf(h, env);
      } finally { CloseHandle(h); }
    }

    // A process joined a session's job: keep a handle, say what it is (once).
    static void Track(uint session, uint pid) {
      IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE | TERMINATE, false, pid);
      if (h == IntPtr.Zero) h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, pid);
      if (h == IntPtr.Zero) return;
      long created, exited, kernel, user;
      if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) { CloseHandle(h); return; }
      lock (procGate) {
        Proc old;
        if (procs.TryGetValue(pid, out old)) {
          if (old.Created == created) { CloseHandle(h); return; }
          procs.Remove(pid);
          if (old.Busy) old.Ended = true; else CloseHandle(old.Handle);
        }
      }
      uint parent; string cmd; string project;
      Details(pid, pid == session, out parent, out cmd, out project);
      Proc p = new Proc();
      p.Pid = pid; p.Session = session; p.Parent = parent; p.Created = created; p.Handle = h; p.Exe = ImagePath(h);
      lock (procGate) procs[pid] = p;
      if (pid == session) Say("owner " + session + " " + (string.IsNullOrEmpty(project) ? "-" : Clean(project, 100).Replace(' ', '_')));
      Say("proc " + session + " " + pid + " " + parent + " " + created + " " + Clean(p.Exe, 520) + "|" + Clean(cmd, 2000));
    }

    // It exited (the job said so, or its handle shows it).
    static void Gone(uint pid) {
      Proc p;
      lock (procGate) {
        if (!procs.TryGetValue(pid, out p)) return;
        procs.Remove(pid);
        if (p.Busy) p.Ended = true; else CloseHandle(p.Handle);
      }
      Say("gone " + pid + " " + p.Created);
    }

    // The job's messages aren't guaranteed: at each sweep, any that ended unreported.
    static void Reap() {
      List<uint> ended = new List<uint>();
      lock (procGate) foreach (Proc p in procs.Values) if (WaitForSingleObject(p.Handle, 0) == 0) ended.Add(p.Pid);
      foreach (uint pid in ended) Gone(pid);
    }

    static void PortLoop() {
      while (true) {
        uint msg; UIntPtr key; IntPtr detail;
        if (!GetQueuedCompletionStatus(port, out msg, out key, out detail, 0xFFFFFFFF)) { Thread.Sleep(50); continue; }
        try {
          uint pid = (uint)detail.ToInt64();
          if (msg == MSG_NEW_PROCESS) Track((uint)key.ToUInt64(), pid);
          else if (msg == MSG_EXIT_PROCESS || msg == MSG_ABNORMAL_EXIT_PROCESS) Gone(pid);
        } catch (Exception ex) { Say("error " + ex.Message.Replace("\n", " ")); }
      }
    }

    // ---- Heavy programs outside the jobs: one look at the whole PC every few seconds ----

    // A process as that look sees it (SYSTEM_PROCESS_INFORMATION, 64-bit layout).
    class Seen { public uint Pid; public uint Parent; public long Created; public long Mem; public long Cpu; public long Io; public string Name; }
    // The last look at it: for its CPU and disk since. Busy: looks in a row it kept a core or the disk busy.
    class Sample { public long Created; public long Cpu; public long Io; public int Busy; public long CpuRate; public long DiskRate; }
    const long MB = 1024L * 1024L;
    static readonly object scanGate = new object();
    static IntPtr scanBuf = IntPtr.Zero;
    static int scanSize = 0;
    static Dictionary<uint, Sample> samples = new Dictionary<uint, Sample>();
    static Dictionary<string, bool> announced = new Dictionary<string, bool>();
    static long lastScan = 0;
    static int scanSeq = 0;
    static uint selfPid = 0;
    // Looked at whatever their size: browsers (test ones are heavy), Java builds, emulators, encoders, containers.
    static readonly string[] watched = new string[] { "chrome", "msedge", "chromium", "chrome-headless-shell", "headless_shell", "java", "javaw", "emulator", "ffmpeg", "docker", "vboxheadless", "vmmem", "vmmemwsl" };
    static readonly string[] browsers = new string[] { "chrome", "msedge", "chromium", "brave", "vivaldi", "opera", "firefox" };

    static bool Watched(string exe) {
      string n = NameOf(exe);
      foreach (string w in watched) if (n == w) return true;
      return n.StartsWith("qemu-system");
    }

    static bool IsBrowser(string exe) {
      string n = NameOf(exe);
      foreach (string b in browsers) if (n == b) return true;
      return false;
    }

    // Every process on the PC in one call: memory (private working set, as Task
    // Manager shows it), CPU time, disk bytes, parent and start time. Null if it can't.
    static List<Seen> Everyone() {
      if (IntPtr.Size != 8) return null;
      int needed;
      if (scanBuf == IntPtr.Zero) { scanSize = 1 << 20; scanBuf = Marshal.AllocHGlobal(scanSize); }
      int st = NtQuerySystemInformation(5, scanBuf, scanSize, out needed);
      for (int tries = 0; st == unchecked((int)0xC0000004) && tries < 5; tries++) {
        Marshal.FreeHGlobal(scanBuf);
        scanSize = Math.Max(needed + (1 << 16), scanSize * 2);
        scanBuf = Marshal.AllocHGlobal(scanSize);
        st = NtQuerySystemInformation(5, scanBuf, scanSize, out needed);
      }
      if (st != 0) return null;
      List<Seen> list = new List<Seen>(512);
      long off = 0;
      while (off >= 0 && off + 0x100 <= scanSize) {
        IntPtr e = new IntPtr(scanBuf.ToInt64() + off);
        Seen s = new Seen();
        s.Mem = Marshal.ReadInt64(e, 0x08);
        s.Created = Marshal.ReadInt64(e, 0x20);
        s.Cpu = Marshal.ReadInt64(e, 0x28) + Marshal.ReadInt64(e, 0x30);
        int len = Marshal.ReadInt16(e, 0x38) & 0xFFFF;
        IntPtr name = Marshal.ReadIntPtr(e, 0x40);
        s.Name = name == IntPtr.Zero ? "" : Marshal.PtrToStringUni(name, len / 2);
        s.Pid = (uint)Marshal.ReadInt64(e, 0x50);
        s.Parent = (uint)Marshal.ReadInt64(e, 0x58);
        s.Io = Marshal.ReadInt64(e, 0xE8) + Marshal.ReadInt64(e, 0xF0);
        list.Add(s);
        int next = Marshal.ReadInt32(e, 0);
        if (next <= 0) break;
        off += next;
      }
      return list;
    }

    // Its program, command line, working folder and VIBEDECK_PROJECT_ID, read once
    // (only when it is still the process that started at "created").
    static void Describe(uint pid, long created, out string exe, out string cmd, out string cwd, out string project) {
      exe = ""; cmd = ""; cwd = ""; project = null;
      IntPtr h = OpenProcess(QUERY_LIMITED | VM_READ, false, pid);
      bool canRead = h != IntPtr.Zero;
      if (!canRead) h = OpenProcess(QUERY_LIMITED, false, pid);
      if (h == IntPtr.Zero) return;
      try {
        long at, e, k, u;
        if (!GetProcessTimes(h, out at, out e, out k, out u) || at != created) return;
        exe = ImagePath(h);
        if (!canRead || IntPtr.Size != 8) return;
        BasicInfo bi = new BasicInfo();
        uint ret;
        if (NtQueryInformationProcess(h, 0, ref bi, (uint)Marshal.SizeOf(typeof(BasicInfo)), out ret) != 0 || bi.PebBaseAddress == IntPtr.Zero) return;
        byte[] p = Read(h, bi.PebBaseAddress.ToInt64() + 0x20, 8);
        if (p == null) return;
        long parms = BitConverter.ToInt64(p, 0);
        byte[] d = Read(h, parms + 0x38, 0x10);
        if (d != null) {
          int dl = BitConverter.ToUInt16(d, 0);
          long dt = BitConverter.ToInt64(d, 8);
          if (dl > 0 && dt != 0) { byte[] c = Read(h, dt, Math.Min(dl, 2048)); if (c != null) cwd = Encoding.Unicode.GetString(c); }
        }
        byte[] us = Read(h, parms + 0x70, 0x18);
        if (us == null) return;
        int len = BitConverter.ToUInt16(us, 0);
        long text = BitConverter.ToInt64(us, 8);
        long env = BitConverter.ToInt64(us, 0x10);
        if (len > 0 && text != 0) { byte[] c = Read(h, text, Math.Min(len, 8192)); if (c != null) cmd = Encoding.Unicode.GetString(c); }
        if (env != 0) project = ProjectOf(h, env);
      } catch { } finally { CloseHandle(h); }
    }

    // Your own browser (not one a script started for testing): never closed from here.
    // A browser whose command line can't be read counts as yours.
    static bool YourBrowser(uint pid, long created, string exe) {
      if (!IsBrowser(exe)) return false;
      string e, cmd, cwd, project;
      Describe(pid, created, out e, out cmd, out cwd, out project);
      if (cmd.Length == 0) return true;
      string c = cmd.ToLowerInvariant();
      if (c.Contains("--type=")) return false;
      foreach (string m in new string[] { "--headless", "--remote-debugging", "--enable-automation", "--user-data-dir", "playwright", "puppeteer" }) if (c.Contains(m)) return false;
      return true;
    }

    static string Stat(Seen s, Sample n) {
      return s.Pid + ":" + s.Created + ":" + (s.Mem / 1024) + ":" + n.CpuRate + ":" + (n.DiskRate / 1024) + ":" + n.Busy;
    }

    // ":<processes>:<memory KB>:<CPU>" of everything it started (not Evani.App's, not a session's).
    static string Tree(uint root, Dictionary<uint, List<Seen>> children, Dictionary<uint, Sample> rates, HashSet<uint> live) {
      long n = 0, mem = 0, cpu = 0;
      HashSet<uint> seen = new HashSet<uint>();
      Stack<uint> todo = new Stack<uint>();
      todo.Push(root);
      seen.Add(root);
      while (todo.Count > 0 && n < 5000) {
        uint pid = todo.Pop();
        List<Seen> kids;
        if (!children.TryGetValue(pid, out kids)) continue;
        foreach (Seen k in kids) {
          // Windows' own (a console window's conhost) isn't one of its helpers.
          if (seen.Contains(k.Pid) || k.Pid == parentPid || k.Pid == selfPid || live.Contains(k.Pid) || Never(k.Name)) continue;
          seen.Add(k.Pid);
          n++;
          mem += k.Mem / 1024;
          Sample r;
          if (rates.TryGetValue(k.Pid, out r)) cpu += r.CpuRate;
          todo.Push(k.Pid);
        }
      }
      return ":" + n + ":" + mem + ":" + cpu;
    }

    // The look: "xp <pid> <parent> <created> <project or -> <folder>|<program>|<command line>"
    // once for each heavy process outside the jobs and what started it (not Evani.App's
    // own, not a session), then "xs <n> <pid>:<created>:<memory KB>:<CPU, thousandths of
    // a core>:<disk KB/s>:<busy looks>:<processes it started>:<their memory KB>:<their CPU>,…"
    // for all of them (job processes too: their size).
    public static void Scan() {
      lock (scanGate) {
        List<Seen> all = Everyone();
        if (all == null) return;
        long now = DateTime.UtcNow.Ticks;
        double secs = lastScan == 0 ? 0 : (now - lastScan) / 1e7;
        // A look soon after the last (you opened the list): sizes now, CPU and disk as last measured.
        bool fresh = lastScan == 0 || secs >= 1.5;
        if (fresh) lastScan = now;
        Dictionary<uint, Seen> byPid = new Dictionary<uint, Seen>();
        foreach (Seen s in all) byPid[s.Pid] = s;
        Dictionary<uint, Sample> next = new Dictionary<uint, Sample>();
        Dictionary<uint, List<Seen>> children = new Dictionary<uint, List<Seen>>();
        List<Seen> heavy = new List<Seen>();
        foreach (Seen s in all) {
          if (s.Pid <= 4) continue;
          Sample old;
          bool known = samples.TryGetValue(s.Pid, out old) && old.Created == s.Created;
          Sample n;
          if (!fresh && known) n = old;
          else {
            n = new Sample();
            n.Created = s.Created; n.Cpu = s.Cpu; n.Io = s.Io;
            if (known && secs > 0) {
              n.CpuRate = Math.Max(0, (long)((s.Cpu - old.Cpu) / (secs * 10000.0)));
              n.DiskRate = Math.Max(0, (long)((s.Io - old.Io) / secs));
              n.Busy = n.CpuRate >= 1000 || n.DiskRate >= 20 * MB ? old.Busy + 1 : 0;
            }
          }
          next[s.Pid] = n;
          Seen pa;
          if (s.Parent != s.Pid && byPid.TryGetValue(s.Parent, out pa) && pa.Created <= s.Created) {
            List<Seen> kids;
            if (!children.TryGetValue(s.Parent, out kids)) { kids = new List<Seen>(); children[s.Parent] = kids; }
            kids.Add(s);
          }
          if (s.Pid == parentPid || s.Pid == selfPid || Never(s.Name)) continue;
          if (s.Mem >= 300 * MB || n.CpuRate >= 500 || n.DiskRate >= 10 * MB || Watched(s.Name)) heavy.Add(s);
        }
        samples = next;
        HashSet<uint> live;
        lock (gate) live = new HashSet<uint>(sessions.Keys);
        List<uint> emit = new List<uint>();
        HashSet<uint> chosen = new HashSet<uint>();
        foreach (Seen c in heavy) {
          List<uint> chain = new List<uint>();
          bool own = false;
          Seen cur = c;
          for (int d = 0; d < 24; d++) {
            if (live.Contains(cur.Pid)) { if (cur == c) own = true; else chain.Add(cur.Pid); break; }
            if (cur.Pid == parentPid || cur.Pid == selfPid) { own = true; break; }
            chain.Add(cur.Pid);
            Seen up;
            if (!byPid.TryGetValue(cur.Parent, out up) || up.Pid <= 4 || up.Created > cur.Created || Never(up.Name)) break;
            cur = up;
          }
          if (own) continue;
          foreach (uint p in chain) if (chosen.Add(p)) emit.Add(p);
        }
        Dictionary<string, bool> said = new Dictionary<string, bool>();
        List<string> items = new List<string>();
        foreach (uint pid in emit) {
          Seen s = byPid[pid];
          string key = s.Pid + ":" + s.Created;
          items.Add(Stat(byPid[pid], next[pid]) + Tree(pid, children, next, live));
          said[key] = true;
          if (announced.ContainsKey(key) || live.Contains(pid)) continue;
          bool tracked;
          lock (procGate) { Proc tp; tracked = procs.TryGetValue(pid, out tp) && tp.Created == s.Created; }
          if (tracked) continue;
          string exe, cmd, cwd, project;
          Describe(pid, s.Created, out exe, out cmd, out cwd, out project);
          if (exe.Length == 0) exe = s.Name;
          Say("xp " + s.Pid + " " + s.Parent + " " + s.Created + " " + (string.IsNullOrEmpty(project) ? "-" : Clean(project, 100).Replace(' ', '_')) + " " + Clean(cwd, 520).Replace('|', ' ') + "|" + Clean(exe, 520).Replace('|', ' ') + "|" + Clean(cmd, 2000));
        }
        announced = said;
        // The jobs' own processes too (their size, for the list), already known by id.
        lock (procGate) {
          foreach (Proc tp in procs.Values) {
            Seen s;
            if (tp.Ended || chosen.Contains(tp.Pid) || !byPid.TryGetValue(tp.Pid, out s) || s.Created != tp.Created) continue;
            items.Add(Stat(s, next[tp.Pid]) + Tree(tp.Pid, children, next, live));
          }
        }
        Say("xs " + (++scanSeq) + " " + (items.Count > 0 ? string.Join(",", items.ToArray()) : "-"));
      }
    }

    // The polite step: ask their visible windows to close.
    static void CloseWindows(HashSet<uint> pids) {
      WindowProc cb = delegate (IntPtr hwnd, IntPtr l) {
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        if (pids.Contains(owner) && IsWindowVisible(hwnd)) PostMessageW(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
        return true;
      };
      EnumWindows(cb, IntPtr.Zero);
      GC.KeepAlive(cb);
    }

    static bool WaitAll(List<IntPtr> handles, int ms) {
      DateTime until = DateTime.UtcNow.AddMilliseconds(ms);
      while (true) {
        bool all = true;
        foreach (IntPtr h in handles) if (WaitForSingleObject(h, 0) != 0) { all = false; break; }
        if (all) return true;
        if (DateTime.UtcNow >= until) return false;
        Thread.Sleep(100);
      }
    }

    static bool ParseItem(string item, out uint pid, out long created) {
      pid = 0; created = 0;
      string[] pc = item.Split(':');
      return pc.Length == 2 && UInt32.TryParse(pc[0], out pid) && Int64.TryParse(pc[1], out created) && pid > 0;
    }

    // "kill <id> <session> <graceMs> <pid>:<created>,…": close what Evani.App planned
    // (procManagerCore.ts), plus what those started since, in that session's job.
    // Says "killed <id> <ended by itself> <ended for good> <failed> <refused>".
    static void Kill(string id, uint session, int graceMs, string list) {
      List<Proc> targets = new List<Proc>();
      HashSet<uint> chosen = new HashSet<uint>();
      int refused = 0;
      lock (procGate) {
        foreach (string item in list.Split(',')) {
          uint pid; long created; Proc p;
          if (!ParseItem(item, out pid, out created) || !procs.TryGetValue(pid, out p) || p.Created != created || p.Session != session || p.Pid == session || Never(p.Exe)) { refused++; continue; }
          if (chosen.Add(pid)) targets.Add(p);
        }
        bool more = targets.Count > 0;
        while (more) {
          more = false;
          foreach (Proc q in procs.Values) {
            if (chosen.Contains(q.Pid) || q.Session != session || q.Pid == session || !chosen.Contains(q.Parent)) continue;
            Proc up;
            if (!procs.TryGetValue(q.Parent, out up) || q.Created < up.Created || Never(q.Exe)) continue;
            chosen.Add(q.Pid);
            targets.Add(q);
            more = true;
          }
        }
        foreach (Proc t in targets) t.Busy = true;
      }
      int ended = 0, forced = 0, failed = 0;
      try {
        if (targets.Count > 0) {
          List<IntPtr> handles = new List<IntPtr>();
          foreach (Proc t in targets) handles.Add(t.Handle);
          CloseWindows(chosen);
          WaitAll(handles, graceMs);
          Dictionary<uint, int> depth = new Dictionary<uint, int>();
          Dictionary<uint, Proc> byPid = new Dictionary<uint, Proc>();
          foreach (Proc t in targets) byPid[t.Pid] = t;
          foreach (Proc t in targets) {
            int d = 0; Proc cur = t; Proc up;
            while (d < 64 && byPid.TryGetValue(cur.Parent, out up) && up != cur) { cur = up; d++; }
            depth[t.Pid] = d;
          }
          targets.Sort(delegate (Proc a, Proc b) { return depth[b.Pid].CompareTo(depth[a.Pid]); });
          foreach (Proc t in targets) {
            if (WaitForSingleObject(t.Handle, 0) == 0) { ended++; continue; }
            bool inJob;
            if (!IsProcessInJob(t.Handle, job, out inJob) || !inJob) { failed++; continue; }
            if (TerminateProcess(t.Handle, 1)) { forced++; WaitForSingleObject(t.Handle, 2000); } else failed++;
          }
        }
      } finally {
        lock (procGate) foreach (Proc t in targets) { t.Busy = false; if (t.Ended) CloseHandle(t.Handle); }
      }
      Say("killed " + id + " " + ended + " " + forced + " " + failed + " " + refused);
    }

    // "verify <id> <pid>:<created>,…": which of these (left from before) still run, the same processes.
    static void Verify(string id, string list) {
      List<string> alive = new List<string>();
      foreach (string item in list.Split(',')) {
        uint pid; long created;
        if (!ParseItem(item, out pid, out created)) continue;
        IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, pid);
        if (h == IntPtr.Zero) continue;
        try {
          long actual, exited, kernel, user;
          // A retained handle can keep an exited process object queryable.
          // Identity and running state must be checked on this same handle.
          if (GetProcessTimes(h, out actual, out exited, out kernel, out user) && actual == created && WaitForSingleObject(h, 0) == 258)
            alive.Add(pid + ":" + created);
        } finally { CloseHandle(h); }
      }
      Say("verified " + id + " " + (alive.Count > 0 ? string.Join(",", alive.ToArray()) : "-"));
    }

    // "killorphan <id> <graceMs> <pid>:<created>": one left running from before (no
    // job any more): it, checked by id and start time, and what it started after it.
    static void KillOrphan(string id, int graceMs, string item) {
      KillTrees(id, graceMs, item);
    }

    // A process picked for closing (outside any job): its handle, start time and depth in the tree.
    class Pick { public uint Pid; public long Created; public IntPtr Handle; public int Depth; public bool Browser; }

    // What the picked ones started after them (from a fresh list), added to the picks.
    // Never Evani.App, this helper, a session, a Windows process, or your own browser
    // (unless a test browser started it). Returns how many it refused.
    static int Grow(List<Pick> picks, HashSet<uint> chosen, HashSet<uint> live) {
      int refused = 0;
      List<Entry> all = Snapshot();
      Queue<Pick> todo = new Queue<Pick>(picks);
      while (todo.Count > 0) {
        Pick up = todo.Dequeue();
        foreach (Entry en in all) {
          if (en.ParentPid != up.Pid || chosen.Contains(en.Pid) || en.Pid == parentPid || en.Pid == selfPid || live.Contains(en.Pid)) continue;
          IntPtr c = OpenProcess(QUERY_LIMITED | SYNCHRONIZE | TERMINATE, false, en.Pid);
          if (c == IntPtr.Zero) continue;
          long cat, e, k, u;
          string exe = ImagePath(c);
          if (!GetProcessTimes(c, out cat, out e, out k, out u) || cat < up.Created || Never(exe) || (!up.Browser && YourBrowser(en.Pid, cat, exe))) { CloseHandle(c); refused++; continue; }
          Pick p = new Pick();
          p.Pid = en.Pid; p.Created = cat; p.Handle = c; p.Depth = up.Depth + 1; p.Browser = IsBrowser(exe);
          chosen.Add(en.Pid);
          picks.Add(p);
          todo.Enqueue(p);
        }
      }
      return refused;
    }

    // "killout <id> <graceMs> <pid>:<created>,…" (and "killorphan"): programs outside
    // the jobs that Evani.App tied to a project (procManagerCore.ts decided; checked
    // again here), each by id and start time, with what they started after them.
    // Politely first (their windows asked to close), then for good, deepest first;
    // then once more for anything they started meanwhile.
    static void KillTrees(string id, int graceMs, string list) {
      List<Pick> picks = new List<Pick>();
      HashSet<uint> chosen = new HashSet<uint>();
      HashSet<uint> live;
      lock (gate) live = new HashSet<uint>(sessions.Keys);
      int ended = 0, forced = 0, failed = 0, refused = 0;
      try {
        foreach (string item in list.Split(',')) {
          uint pid; long created;
          if (!ParseItem(item, out pid, out created)) { refused++; continue; }
          if (chosen.Contains(pid)) continue;
          if (pid == parentPid || pid == selfPid || live.Contains(pid)) { refused++; continue; }
          IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE | TERMINATE, false, pid);
          if (h == IntPtr.Zero) { if (CreatedAt(pid) == created) failed++; else ended++; continue; }
          long at, e, k, u;
          string exe = ImagePath(h);
          if (!GetProcessTimes(h, out at, out e, out k, out u) || at != created || Never(exe) || YourBrowser(pid, created, exe)) { CloseHandle(h); refused++; continue; }
          Pick p = new Pick();
          p.Pid = pid; p.Created = created; p.Handle = h; p.Depth = 0; p.Browser = IsBrowser(exe);
          chosen.Add(pid);
          picks.Add(p);
        }
        if (picks.Count > 0) {
          refused += Grow(picks, chosen, live);
          List<IntPtr> handles = new List<IntPtr>();
          foreach (Pick p in picks) handles.Add(p.Handle);
          CloseWindows(chosen);
          WaitAll(handles, graceMs);
          for (int round = 0; round < 2; round++) {
            List<Pick> order = new List<Pick>(picks);
            order.Sort(delegate (Pick a, Pick b) { return b.Depth.CompareTo(a.Depth); });
            foreach (Pick p in order) {
              if (p.Handle == IntPtr.Zero) continue;
              if (WaitForSingleObject(p.Handle, 0) == 0) ended++;
              else if (TerminateProcess(p.Handle, 1)) { forced++; WaitForSingleObject(p.Handle, 2000); }
              else failed++;
              CloseHandle(p.Handle);
              p.Handle = IntPtr.Zero;
            }
            // Anything they started while closing.
            int before = picks.Count;
            Grow(picks, chosen, live);
            if (picks.Count == before) break;
          }
        }
      } finally { foreach (Pick p in picks) if (p.Handle != IntPtr.Zero) CloseHandle(p.Handle); }
      Say("killed " + id + " " + ended + " " + forced + " " + failed + " " + refused);
    }

    // Closing waits a few seconds: off the command loop, so other commands carry on.
    static void Later(ThreadStart work, string fallback) {
      Thread t = new Thread(delegate () {
        try { work(); } catch (Exception ex) { Say("error " + ex.Message.Replace("\n", " ")); Say(fallback); }
      });
      t.IsBackground = true;
      t.Start();
    }

    static void End(string why, int graceMs) {
      Say("ending " + why);
      Thread.Sleep(graceMs);
      // Exiting closes the job: Windows ends whatever is still in it.
      Environment.Exit(0);
    }

    public static void Run(uint parent, string nameList, int sweepMs, int graceMs, int scanMs) {
      parentPid = parent;
      selfPid = GetCurrentProcessId();
      names = nameList.Split(',');
      job = NewJob(KILL_ON_JOB_CLOSE | BREAKAWAY_OK);
      if (job == IntPtr.Zero) { Say("fail create " + Marshal.GetLastWin32Error()); Environment.Exit(2); }
      parentCreated = CreatedAt(parent);
      IntPtr watch = OpenProcess(SYNCHRONIZE, false, parent);
      if (watch == IntPtr.Zero || parentCreated < 0) { Say("fail parent " + Marshal.GetLastWin32Error()); Environment.Exit(2); }

      // Evani.App going (quit, crash, ended from Task Manager).
      Thread parentWatch = new Thread(delegate () { WaitForSingleObject(watch, 0xFFFFFFFF); End("parent", graceMs); });
      parentWatch.IsBackground = true;
      parentWatch.Start();
      // Looking for new sessions.
      // What sessions start, as it happens (one completion port for every session's job).
      port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
      if (port != IntPtr.Zero) { Thread ports = new Thread(PortLoop); ports.IsBackground = true; ports.Start(); }
      Thread sweeper = new Thread(delegate () { while (true) { try { Sweep(); Reap(); } catch (Exception ex) { Say("error " + ex.Message.Replace("\n", " ")); } Thread.Sleep(sweepMs); } });
      sweeper.IsBackground = true;
      sweeper.Start();
      // Heavy programs outside the jobs: one look at the whole PC every scanMs (0: never).
      if (scanMs > 0) {
        Thread scanner = new Thread(delegate () { while (true) { try { Scan(); } catch (Exception ex) { Say("error " + ex.Message.Replace("\n", " ")); } Thread.Sleep(scanMs); } });
        scanner.IsBackground = true;
        scanner.Priority = ThreadPriority.BelowNormal;
        scanner.Start();
      }
      Say("ready " + Count(job));

      // Commands from Evani.App; the pipe closing means it's gone.
      while (true) {
        string line = Console.In.ReadLine();
        if (line == null) End("pipe", graceMs);
        line = line.Trim();
        try {
          if (line == "sweep") Sweep();
          else if (line == "scan") Scan();
          else if (line == "ping") Say("pong " + Count(job) + " " + adoptedSessions);
          else if (line == "quit") End("asked", graceMs);
          else if (line.StartsWith("close ")) {
            string[] parts = line.Split(' ');
            HashSet<uint> keep = new HashSet<uint>();
            if (parts.Length > 2) foreach (string k in parts[2].Split(',')) { uint v; if (UInt32.TryParse(k, out v)) keep.Add(v); }
            Close(UInt32.Parse(parts[1]), keep);
          }
          else if (line.StartsWith("kill ")) {
            string[] parts = line.Split(' ');
            if (parts.Length == 5) {
              string id = parts[1];
              uint session = UInt32.Parse(parts[2]);
              int grace = Math.Max(0, Math.Min(15000, Int32.Parse(parts[3])));
              string list = parts[4];
              Later(delegate () { Kill(id, session, grace, list); }, "killed " + id + " 0 0 1 0");
            }
          }
          else if (line.StartsWith("killorphan ")) {
            string[] parts = line.Split(' ');
            if (parts.Length == 4) {
              string id = parts[1];
              int grace = Math.Max(0, Math.Min(15000, Int32.Parse(parts[2])));
              string item = parts[3];
              Later(delegate () { KillOrphan(id, grace, item); }, "killed " + id + " 0 0 1 0");
            }
          }
          else if (line.StartsWith("killout ")) {
            string[] parts = line.Split(' ');
            if (parts.Length == 4) {
              string id = parts[1];
              int grace = Math.Max(0, Math.Min(15000, Int32.Parse(parts[2])));
              string list = parts[3];
              Later(delegate () { KillTrees(id, grace, list); }, "killed " + id + " 0 0 1 0");
            }
          }
          else if (line.StartsWith("verify ")) {
            string[] parts = line.Split(' ');
            if (parts.Length == 3) Verify(parts[1], parts[2]);
          }
        } catch (Exception ex) { Say("error " + ex.Message.Replace("\n", " ")); }
      }
    }
  }
}
`

// The PowerShell around it: compile, then run until Evani.App goes.
export function helperScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // A single-quoted here-string: nothing in the C# is expanded by PowerShell.
    "$code = @'",
    HELPER_CSHARP.trim(),
    "'@",
    'try { Add-Type -TypeDefinition $code -Language CSharp } catch { [Console]::Out.WriteLine("fail compile " + ($_.Exception.Message -replace "\\r?\\n", " ")); exit 2 }',
    '[VibeDeck.WorkJob]::Run([uint32]$env:VD_PARENT, $env:VD_NAMES, [int]$env:VD_SWEEP_MS, [int]$env:VD_GRACE_MS, [int]$env:VD_SCAN_MS)'
  ].join('\r\n')
}

// ---- What it says ----

export type HelperLine =
  | { kind: 'ready'; active: number }
  | { kind: 'adopted'; pid: number; count: number }
  | { kind: 'skipped'; pid: number; code: number }
  | { kind: 'ended'; pid: number; left: number } // a session ended; `left` of its processes still run
  | { kind: 'closed'; pid: number; stopped: number; kept: number }
  | { kind: 'pong'; active: number; sessions: number }
  | { kind: 'ending'; why: string }
  // What sessions start (procManager.ts). `created`: Windows' start time (100 ns ticks since 1601).
  | { kind: 'owner'; session: number; project: string | null }
  | { kind: 'proc'; session: number; pid: number; parent: number; created: string; exe: string; cmd: string }
  | { kind: 'gone'; pid: number; created: string; cpuMs?: number } // cpuMs: its final processor time (newer owners)
  | { kind: 'killed'; id: string; ended: number; forced: number; failed: number; refused: number }
  | { kind: 'verified'; id: string; alive: { pid: number; created: string }[] }
  // Heavy processes outside the jobs (and what started them): once each, then their size at each look.
  | { kind: 'xp'; pid: number; parent: number; created: string; project: string | null; cwd: string; exe: string; cmd: string }
  | { kind: 'xs'; seq: number; items: ScanItem[] }
  | { kind: 'fail'; what: string }
  | { kind: 'error'; message: string }
  | { kind: 'other'; text: string }
  // evani-owner only (procOwnerCore.ts; rust-shell/DECISIONS.md E6). `req` names the request an answer is for.
  | { kind: 'hello'; info: OwnerHello }
  | { kind: 'reaped'; ended: number; gone: number; reused: number } // what a crashed run left, ended before `ready`
  | { kind: 'root'; id: string; pid: number; start: string } // a session's CLI is known (replaces `adopted`)
  | { kind: 'warn'; text: string }
  | { kind: 'prepared'; id: string; job: string | null }
  | { kind: 'stopped'; req: string; id: string; ended: number; remaining: number; graceful: boolean }
  | { kind: 'stopped-all'; req: string; sessions: number; remaining: number }
  | { kind: 'paused' | 'resumed'; req: string; id: string; processes: number }
  | { kind: 'admit'; req: string; start: boolean; reason: string }
  | { kind: 'sessions'; req: string; views: unknown[] }
  | { kind: 'checked'; req: string; decision: DenyDecision }
  | { kind: 'deny-list'; req: string; rules: unknown[] }
  | { kind: 'deny-list-error'; req: string; why: string }
  | { kind: 'log'; req: string; path: string | null }
  | { kind: 'froze'; req: string; items: { pid: number; created: string; status: string }[] }
  | { kind: 'smooth'; req: string; info: SmoothInfo } // `req` '-': the mode changed by itself
  | { kind: 'cores'; req: string; info: unknown } // the small cores and the processor queue (cpuLoadCore.ts parseCoreInfo)
  | { kind: 'pointer'; req: string; info: {ok?:boolean;context?:unknown;image?:unknown;error?:string} }

// evani-owner's first line: its version, the app job's name, and anything that makes ownership weaker.
export interface OwnerHello {
  pointer?: boolean
  version: number
  pid: number
  appJob: string | null
  problems: string[]
  platform: string
  smooth: boolean // it holds the shared work job and caps it on `smooth on` (procown/src/smooth.rs)
  workJob: string | null // that job's name (worker sessions join it: `--work-job`)
}

// The work job's cap now ("Keep my mouse and apps smooth", smoothDesktop.ts).
export interface SmoothInfo {
  on: boolean
  mode: 'off' | 'relaxed' | 'tight' // tight: you used the PC in the last few seconds
  cap: number | null // percent of the whole PC (a CPU-rate hard cap), null: none
  how: 'cpu-rate' | 'affinity' | 'none' // affinity: Windows refused the cap; cores 0–1 kept free instead
  error: string | null
}

// The deny-list's answer on one step (procown/src/policy.rs).
export interface DenyDecision {
  action: 'allow' | 'ask' | 'block'
  rule: string | null
  label: string | null
}

// The JSON after "<word> <req> " (compact JSON has no spaces we split on before it).
function jsonAfter(line: string, words: number): unknown {
  let i = 0
  for (let w = 0; w < words; w++) {
    const sp = line.indexOf(' ', i)
    if (sp < 0) return null
    i = sp + 1
  }
  try {
    return JSON.parse(line.slice(i))
  } catch {
    return null
  }
}

function ownerLine(word: string, rest: string[], line: string): HelperLine | null {
  const req = rest[0] ?? ''
  switch (word) {
    case 'hello': {
      const j = jsonAfter(line, 1) as Partial<OwnerHello> | null
      return {
        kind: 'hello',
        info: {
          version: Number(j?.version) || 0,
          pid: Number(j?.pid) || 0,
          appJob: typeof j?.appJob === 'string' ? j.appJob : null,
          problems: Array.isArray(j?.problems) ? j.problems.map((p) => String(p).slice(0, 300)).slice(0, 10) : [],
          platform: String(j?.platform ?? ''),
          smooth: j?.smooth === true,
          ...(j?.pointer === true ? {pointer:true} : {}),
          workJob: typeof j?.workJob === 'string' ? j.workJob : null
        }
      }
    }
    case 'reaped':
      return { kind: 'reaped', ended: int(rest[0]), gone: int(rest[1]), reused: int(rest[2]) }
    case 'root':
      return { kind: 'root', id: rest[0] ?? '', pid: int(rest[1]), start: /^\d+$/.test(rest[2] ?? '') ? rest[2] : '' }
    case 'warn':
      return { kind: 'warn', text: rest.join(' ').slice(0, 300) }
    case 'prepared':
      return { kind: 'prepared', id: rest[0] ?? '', job: rest[1] && rest[1] !== '-' ? rest[1] : null }
    case 'stopped':
      return { kind: 'stopped', req, id: rest[1] ?? '', ended: int(rest[2]), remaining: int(rest[3]), graceful: rest[4] === '1' }
    case 'stopped-all':
      return { kind: 'stopped-all', req, sessions: int(rest[1]), remaining: int(rest[2]) }
    case 'paused':
    case 'resumed':
      return { kind: word, req, id: rest[1] ?? '', processes: int(rest[2]) }
    case 'admit':
      return { kind: 'admit', req, start: rest[1] === 'start', reason: rest.slice(2).join(' ').slice(0, 300) }
    case 'sessions': {
      const j = jsonAfter(line, 2)
      return { kind: 'sessions', req, views: Array.isArray(j) ? j : [] }
    }
    case 'checked': {
      const j = jsonAfter(line, 2) as Partial<DenyDecision> | null
      const action = j?.action === 'block' || j?.action === 'ask' ? j.action : 'allow'
      return { kind: 'checked', req, decision: { action, rule: typeof j?.rule === 'string' ? j.rule : null, label: typeof j?.label === 'string' ? j.label.slice(0, 200) : null } }
    }
    case 'deny-list': {
      const j = jsonAfter(line, 2)
      return { kind: 'deny-list', req, rules: Array.isArray(j) ? j : [] }
    }
    case 'deny-list-error':
      return { kind: 'deny-list-error', req, why: rest.slice(1).join(' ').slice(0, 300) }
    case 'log':
      return { kind: 'log', req, path: rest.length > 1 && rest[1] !== '-' ? line.slice(line.indexOf(' ', 4) + 1).trim() : null }
    case 'froze':
      return {
        kind: 'froze',
        req,
        items: (rest[1] && rest[1] !== '-' ? rest[1].split(',') : [])
          .map((s) => /^(\d+):(\d+):(ok|gone|other|denied|failed)$/.exec(s))
          .filter((m): m is RegExpExecArray => !!m)
          .map((m) => ({ pid: Number(m[1]), created: m[2], status: m[3] }))
      }
    case 'smooth': {
      const j = jsonAfter(line, 2) as Partial<SmoothInfo> | null
      const mode = j?.mode === 'relaxed' || j?.mode === 'tight' ? j.mode : 'off'
      const how = j?.how === 'cpu-rate' || j?.how === 'affinity' ? j.how : 'none'
      return {
        kind: 'smooth',
        req,
        info: { on: j?.on === true, mode, cap: typeof j?.cap === 'number' ? j.cap : null, how, error: typeof j?.error === 'string' ? j.error.slice(0, 300) : null }
      }
    }
    case 'cores':
      return { kind: 'cores', req, info: jsonAfter(line, 2) }
    case 'pointer': {
      const j=jsonAfter(line,2)
      return {kind:'pointer',req,info:j&&typeof j==='object'?j:{ok:false,error:'Invalid pointer guardian response'}}
    }
    default:
      return null
  }
}

// One process at one look: memory in bytes, CPU in thousandths of a core, disk in
// bytes a second, and how many looks in a row it kept a core or the disk busy.
export interface ScanItem {
  pid: number
  created: string
  mem: number
  cpu: number
  disk: number
  busy: number
  // Everything it started (not Evani.App's, not a session's): how many, their memory (bytes) and CPU.
  kids?: number
  kidsMem?: number
  kidsCpu?: number
}

// A project id as Evani.App makes them (letters, digits, - and _).
const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/

const int = (s: string | undefined) => {
  const n = Number(s)
  return Number.isFinite(n) ? Math.trunc(n) : -1
}

export function parseHelperLine(raw: string): HelperLine {
  const line = raw.trim()
  const [word, ...rest] = line.split(/\s+/)
  switch (word) {
    case 'ready':
      return { kind: 'ready', active: int(rest[0]) }
    case 'adopted':
      return { kind: 'adopted', pid: int(rest[0]), count: int(rest[1]) }
    case 'skipped':
      return { kind: 'skipped', pid: int(rest[0]), code: int(rest[1]) }
    case 'ended':
      return { kind: 'ended', pid: int(rest[0]), left: int(rest[1]) }
    case 'closed':
      return { kind: 'closed', pid: int(rest[0]), stopped: int(rest[1]), kept: int(rest[2]) }
    case 'pong':
      return { kind: 'pong', active: int(rest[0]), sessions: int(rest[1]) }
    case 'ending':
      return { kind: 'ending', why: rest.join(' ') }
    case 'owner':
      // owner <session> <project id, or - when it isn't a project's>
      return { kind: 'owner', session: int(rest[0]), project: rest[1] !== '-' && PROJECT_ID.test(rest[1] ?? '') ? rest[1] : null }
    case 'proc': {
      // proc <session> <pid> <parent> <created> <exe>|<command line> (the program path may have spaces)
      const m = /^proc\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line)
      if (!m) return { kind: 'other', text: line.slice(0, 300) }
      const bar = m[5].indexOf('|')
      const exe = (bar < 0 ? m[5] : m[5].slice(0, bar)).trim()
      const cmd = bar < 0 ? '' : m[5].slice(bar + 1).trim()
      return { kind: 'proc', session: int(m[1]), pid: int(m[2]), parent: int(m[3]), created: m[4], exe, cmd: cmd.slice(0, 2000) }
    }
    case 'gone':
      // gone <pid> <created> [<processor time, 100 ns>]
      return {
        kind: 'gone',
        pid: int(rest[0]),
        created: /^\d+$/.test(rest[1] ?? '') ? rest[1] : '',
        ...(/^\d{1,20}$/.test(rest[2] ?? '') ? { cpuMs: Math.round(Number(rest[2]) / 10_000) } : {})
      }
    case 'killed':
      return { kind: 'killed', id: rest[0] ?? '', ended: int(rest[1]), forced: int(rest[2]), failed: int(rest[3]), refused: int(rest[4]) }
    case 'verified':
      return {
        kind: 'verified',
        id: rest[0] ?? '',
        alive: (rest[1] && rest[1] !== '-' ? rest[1].split(',') : [])
          .map((s) => /^(\d+):(\d+)$/.exec(s))
          .filter((m): m is RegExpExecArray => !!m)
          .map((m) => ({ pid: Number(m[1]), created: m[2] }))
      }
    case 'xp': {
      // xp <pid> <parent> <created> <project or -> <folder>|<program>|<command line>
      const m = /^xp\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s(.*)$/.exec(line)
      if (!m) return { kind: 'other', text: line.slice(0, 300) }
      const [cwd = '', exe = '', ...cmd] = m[5].split('|')
      return { kind: 'xp', pid: int(m[1]), parent: int(m[2]), created: m[3], project: m[4] !== '-' && PROJECT_ID.test(m[4]) ? m[4] : null, cwd: cwd.trim(), exe: exe.trim(), cmd: cmd.join('|').trim().slice(0, 2000) }
    }
    case 'xs':
      return {
        kind: 'xs',
        seq: int(rest[0]),
        items: (rest[1] && rest[1] !== '-' ? rest[1].split(',') : [])
          .slice(0, 5000)
          .map((s) => /^(\d+):(\d+):(\d+):(\d+):(\d+):(\d+)(?::(\d+):(\d+):(\d+))?$/.exec(s))
          .filter((m): m is RegExpExecArray => !!m)
          .map((m) => ({
            pid: Number(m[1]),
            created: m[2],
            mem: Number(m[3]) * 1024,
            cpu: Number(m[4]),
            disk: Number(m[5]) * 1024,
            busy: Number(m[6]),
            ...(m[7] !== undefined ? { kids: Number(m[7]), kidsMem: Number(m[8]) * 1024, kidsCpu: Number(m[9]) } : {})
          }))
      }
    case 'fail':
      return { kind: 'fail', what: rest.join(' ').slice(0, 300) }
    case 'error':
      return { kind: 'error', message: rest.join(' ').slice(0, 300) }
    default:
      return ownerLine(word, rest, line) ?? { kind: 'other', text: line.slice(0, 300) }
  }
}

// "close <session pid> <pids to keep>": what Evani.App tells the helper once a session's grace is over.
export function closeCommand(sessionPid: number, keep: number[]): string {
  const ids = [...new Set(keep.filter((p) => Number.isInteger(p) && p > 0))]
  return `close ${Math.trunc(sessionPid)} ${ids.length ? ids.join(',') : '-'}`
}

// The process manager's commands (procManager.ts). `id` names the request in the
// helper's answer ("killed <id> …", "verified <id> …").
const safeId = (id: string) => id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || 'x'
const items = (list: { pid: number; created: string }[]) =>
  list
    .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && /^\d{1,20}$/.test(p.created))
    .map((p) => `${p.pid}:${p.created}`)
    .join(',')

// Close these processes of one session (deepest first, as planned), and what they started since.
export function killCommand(id: string, session: number, graceMs: number, list: { pid: number; created: string }[]): string | null {
  const l = items(list)
  return l && Number.isInteger(session) && session > 0 ? `kill ${safeId(id)} ${session} ${Math.max(0, Math.min(15_000, Math.trunc(graceMs)))} ${l}` : null
}

// Close one process left running from before (no job any more), and what it started.
export function killOrphanCommand(id: string, graceMs: number, p: { pid: number; created: string }): string | null {
  const l = items([p])
  return l ? `killorphan ${safeId(id)} ${Math.max(0, Math.min(15_000, Math.trunc(graceMs)))} ${l}` : null
}

// Close programs outside the jobs that Evani.App tied to a project, each with what it started.
export function killOutsideCommand(id: string, graceMs: number, list: { pid: number; created: string }[]): string | null {
  const l = items(list)
  return l ? `killout ${safeId(id)} ${Math.max(0, Math.min(15_000, Math.trunc(graceMs)))} ${l}` : null
}

// Which of these still run (the same processes: same id and start time).
export function verifyCommand(id: string, list: { pid: number; created: string }[]): string {
  return `verify ${safeId(id)} ${items(list) || '-'}`
}

// ---- What you're still looking at ----

// The local ports of pages open in Evani.App (the Browser tab, App Studio):
// their dev servers are kept when the session that started them ends.
export function localPorts(urls: string[]): number[] {
  const ports = new Set<number>()
  for (const raw of urls) {
    let u: URL
    try {
      u = new URL(raw)
    } catch {
      continue
    }
    if (!['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname)) continue
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : NaN
    if (Number.isInteger(port) && port > 0) ports.add(port)
  }
  return [...ports]
}

// `netstat -ano` output: which process listens on each TCP port.
export function listeners(netstat: string): Map<number, number[]> {
  const out = new Map<number, number[]>()
  for (const line of netstat.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
    if (!m) continue
    const port = Number(m[2])
    const pid = Number(m[3])
    if (!pid) continue
    const list = out.get(port) ?? []
    if (!list.includes(pid)) list.push(pid)
    out.set(port, list)
  }
  return out
}

// `netstat -ano` output: the process on the server side of a connection to local `port` from local `peerPort` (the line
// "TCP 127.0.0.1:<port> 127.0.0.1:<peerPort> ESTABLISHED <pid>"). The fallback for a port whose listener the table leaves
// out: seen on Windows 11 after the 2026-10-28 updates, where netstat and Get-NetTCPConnection list only a few listening
// sockets while every connection is still listed, so a page's dev server would not be found and would be stopped.
export function acceptedBy(netstat: string, port: number, peerPort: number): number | null {
  for (const line of netstat.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+(\S+):(\d+)\s+\S+\s+(\d+)\s*$/i.exec(line)
    if (!m || Number(m[2]) !== port || Number(m[4]) !== peerPort) continue
    const pid = Number(m[5])
    if (pid) return pid
  }
  return null
}

// The helper's environment: its settings (and nothing secret it doesn't need).
export function helperEnv(base: NodeJS.ProcessEnv, o: { parentPid: number; names?: string[]; sweepMs?: number; graceMs?: number; scanMs?: number }): NodeJS.ProcessEnv {
  const keep = ['SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'Path', 'PSModulePath', 'ComSpec', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']
  const env: NodeJS.ProcessEnv = {}
  for (const k of keep) if (base[k] !== undefined) env[k] = base[k]
  env.VD_PARENT = String(Math.trunc(o.parentPid))
  env.VD_NAMES = (o.names ?? SESSION_NAMES).map((n) => n.replace(/[^\w.-]/g, '')).filter(Boolean).join(',')
  env.VD_SWEEP_MS = String(Math.max(250, Math.trunc(o.sweepMs ?? SWEEP_EVERY_MS)))
  env.VD_GRACE_MS = String(Math.max(0, Math.trunc(o.graceMs ?? GRACE_MS)))
  // 0: no look at the whole PC; otherwise at least a second apart.
  const scan = Math.trunc(o.scanMs ?? SCAN_EVERY_MS)
  env.VD_SCAN_MS = String(scan <= 0 ? 0 : Math.max(1000, scan))
  return env
}
