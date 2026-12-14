// "Keep my mouse and apps smooth while helpers work" (Settings › Computer use).
//
// Workers and the tools they start (builds, tests, headless browsers, video
// models) run inside one shared work job, `Local\EvaniWork-<app pid>`, nested
// in the app job, with every session job nested in it:
//
//   app job A ─ work job W ─ session job S ─ the launcher's private job K
//
// While the switch is on, the owner (bin/owner/smooth.rs) gives W a CPU-rate
// hard cap that always leaves room for you: 80% of the PC normally, 50% while
// you're using it (a key or the mouse in the last 5 s; back to 80% after 30 s
// without input, so it never flaps). A cap Windows refuses falls back to an
// affinity mask that keeps cores 0–1 free (the upper half only while you're
// using the PC). The launcher gives each worker's CLI very low disk priority
// and low memory priority before its first instruction; Windows passes both on
// to everything it starts. GPU priority isn't passed on, so the owner's sweep
// lowers it on each process once it has used the GPU.
//
// The pure parts (modes, hysteresis, caps, masks) are here with their tests;
// the Windows calls follow. Any failed call is reported and skipped: nothing
// here ever stops a worker from starting.

/// How hard the background jobs are held back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The switch is off: today's behaviour (below normal priority only).
    Off,
    /// You aren't using the PC: the normal cap.
    Relaxed,
    /// You moved the mouse or typed in the last few seconds: the tight cap.
    Tight,
}

impl Mode {
    pub fn word(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Relaxed => "relaxed",
            Mode::Tight => "tight",
        }
    }
}

/// The caps, in percent of the whole PC.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caps {
    pub relaxed: u32,
    pub tight: u32,
}

impl Default for Caps {
    fn default() -> Caps {
        Caps { relaxed: 80, tight: 50 }
    }
}

impl Caps {
    /// Caps kept sane: 5–100%, and tight never above relaxed.
    pub fn new(relaxed: u32, tight: u32) -> Caps {
        let relaxed = relaxed.clamp(5, 100);
        Caps { relaxed, tight: tight.clamp(5, relaxed) }
    }

    /// The cap for a mode, in percent (None: no cap).
    pub fn percent(&self, mode: Mode) -> Option<u32> {
        match mode {
            Mode::Off => None,
            Mode::Relaxed => Some(self.relaxed),
            Mode::Tight => Some(self.tight),
        }
    }
}

/// A job's CPU rate in Windows' units: 1/100 of a percent (10000 = the whole PC).
pub fn cpu_rate(percent: u32) -> u32 {
    percent.clamp(1, 100) * 100
}

/// You count as using the PC with input this recent.
pub const ACTIVE_MS: u64 = 5_000;
/// Back to the normal cap after this long without input.
pub const RELAX_MS: u64 = 30_000;
/// The idle time is read at most this often.
pub const CHECK_EVERY_MS: u64 = 1_000;

/// The "Chris is using the PC" guard: decides the mode from the time since
/// the last key or mouse input, with hysteresis (tight at once, relaxed only
/// after 30 s idle) and at most one read a second.
#[derive(Debug)]
pub struct Guard {
    on: bool,
    mode: Mode,
    last_check: Option<u64>,
}

impl Default for Guard {
    fn default() -> Guard {
        Guard::new()
    }
}

impl Guard {
    pub fn new() -> Guard {
        Guard { on: false, mode: Mode::Off, last_check: None }
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    /// The Settings switch. Turning it on starts relaxed until the next check.
    pub fn set_on(&mut self, on: bool) -> Mode {
        self.on = on;
        self.last_check = None;
        self.mode = if on { Mode::Relaxed } else { Mode::Off };
        self.mode
    }

    /// The next `tick` reads the idle time whenever it comes (a test's faked source changed).
    pub fn read_now(&mut self) {
        self.last_check = None;
    }

    /// One look, at `now_ms`. `idle_ms` is only called when a read is due
    /// (at most once a second). Returns the new mode when it changed.
    pub fn tick(&mut self, now_ms: u64, idle_ms: impl FnOnce() -> Option<u64>) -> Option<Mode> {
        if !self.on {
            return None;
        }
        if let Some(t) = self.last_check {
            if now_ms.saturating_sub(t) < CHECK_EVERY_MS {
                return None;
            }
        }
        self.last_check = Some(now_ms);
        // No idle time to be had: keep what we have.
        let idle = idle_ms()?;
        let next = decide(self.mode, idle);
        if next != self.mode {
            self.mode = next;
            Some(next)
        } else {
            None
        }
    }
}

/// The hysteresis on its own: from `mode`, with `idle_ms` since the last input.
pub fn decide(mode: Mode, idle_ms: u64) -> Mode {
    match mode {
        Mode::Off => Mode::Off,
        _ if idle_ms < ACTIVE_MS => Mode::Tight,
        Mode::Tight if idle_ms < RELAX_MS => Mode::Tight,
        _ => Mode::Relaxed,
    }
}

/// The fallback when Windows refuses a CPU-rate cap: an affinity mask that
/// keeps logical cores 0 and 1 free (on a PC with at least 3), and only the
/// upper half of the cores while you're using the PC. None: no mask.
pub fn affinity_mask(cores: u32, mode: Mode) -> Option<u64> {
    let cores = cores.min(64);
    if cores < 3 || mode == Mode::Off {
        return None;
    }
    let all: u64 = if cores == 64 { u64::MAX } else { (1u64 << cores) - 1 };
    let low = match mode {
        Mode::Tight => (cores / 2).max(2),
        _ => 2,
    };
    Some(all & !((1u64 << low) - 1))
}

/// The cores the build tools get ("cores minus 2", at least 1).
pub fn build_jobs(cores: u32) -> u32 {
    cores.saturating_sub(2).max(1)
}

/// Processes that only draw for a page nobody looks at: the sweep starts them at
/// normal priority (`BROWSER_CLASS`), never idle (a check waits on its browser).
pub fn browser_like(image: &str) -> bool {
    let name = image.rsplit(['\\', '/']).next().unwrap_or(image).to_ascii_lowercase();
    matches!(name.as_str(), "chrome.exe" | "chrome-headless-shell.exe" | "headless_shell.exe" | "msedge.exe" | "msedgewebview2.exe" | "firefox.exe")
}

/// How long the sweep keeps trying to lower a process's GPU priority (it is
/// refused until the process has used the GPU).
pub const GPU_RETRY_MS: u64 = 10 * 60_000;

pub fn work_job_name(app_pid: u32) -> String {
    format!("Local\\EvaniWork-{app_pid}")
}

// ---- Windows ----

#[cfg(windows)]
pub use self::w::*;

#[cfg(windows)]
mod w {
    use std::io;
    use std::mem::{size_of, zeroed};

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        QueryInformationJobObject, SetInformationJobObject, JobObjectBasicLimitInformation, JobObjectCpuRateControlInformation, JOBOBJECT_BASIC_LIMIT_INFORMATION, JOB_OBJECT_CPU_RATE_CONTROL_ENABLE,
        JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, JOB_OBJECT_LIMIT_AFFINITY,
    };
    use windows_sys::Win32::System::Threading::{
        GetPriorityClass, GetProcessInformation, ProcessMemoryPriority, SetPriorityClass, SetProcessInformation, BELOW_NORMAL_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, MEMORY_PRIORITY_INFORMATION, MEMORY_PRIORITY_LOW,
        MEMORY_PRIORITY_NORMAL, NORMAL_PRIORITY_CLASS,
    };

    use crate::win::Job;

    #[link(name = "ntdll", kind = "raw-dylib")]
    extern "system" {
        fn NtSetInformationProcess(process: HANDLE, class: u32, info: *const core::ffi::c_void, len: u32) -> i32;
        // The same signature as diskscan.rs declares (one declaration per symbol).
        fn NtQueryInformationProcess(process: isize, class: u32, info: *mut u32, len: u32, ret: *mut u32) -> i32;
    }
    #[link(name = "gdi32", kind = "raw-dylib")]
    extern "system" {
        fn D3DKMTSetProcessSchedulingPriorityClass(process: HANDLE, class: i32) -> i32;
        fn D3DKMTGetProcessSchedulingPriorityClass(process: HANDLE, class: *mut i32) -> i32;
    }
    #[repr(C)]
    struct LastInput {
        size: u32,
        time: u32,
    }
    #[link(name = "user32", kind = "raw-dylib")]
    extern "system" {
        fn GetLastInputInfo(info: *mut LastInput) -> i32;
    }
    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" {
        fn GetTickCount() -> u32;
    }

    /// ProcessIoPriority and its values (IO_PRIORITY_HINT).
    const PROCESS_IO_PRIORITY: u32 = 33;
    pub const IO_VERY_LOW: u32 = 0;
    pub const IO_NORMAL: u32 = 2;
    /// D3DKMT_SCHEDULINGPRIORITYCLASS.
    pub const GPU_IDLE: i32 = 0;
    pub const GPU_BELOW_NORMAL: i32 = 1;
    pub const GPU_NORMAL: i32 = 2;
    pub const MEM_LOW: u32 = MEMORY_PRIORITY_LOW;
    pub const MEM_NORMAL: u32 = MEMORY_PRIORITY_NORMAL;
    pub const IDLE_CLASS: u32 = IDLE_PRIORITY_CLASS;
    pub const BELOW_NORMAL_CLASS: u32 = BELOW_NORMAL_PRIORITY_CLASS;
    /// A hidden browser's CPU priority in the work job: normal. Idle gave it no CPU at all on
    /// a busy PC, and its child processes at idle or below normal held a graphics-driver lock
    /// for 5-15 s while the screen waited (18 Nov 2026, procown/src/qos.rs).
    pub const BROWSER_CLASS: u32 = NORMAL_PRIORITY_CLASS;
    pub const NORMAL_CLASS: u32 = NORMAL_PRIORITY_CLASS;

    /// Milliseconds since your last key or mouse input in this Windows session.
    pub fn input_idle_ms() -> Option<u64> {
        let mut li = LastInput { size: size_of::<LastInput>() as u32, time: 0 };
        if unsafe { GetLastInputInfo(&mut li) } == 0 {
            return None;
        }
        Some(unsafe { GetTickCount() }.wrapping_sub(li.time) as u64)
    }

    fn nt(status: i32, what: &str) -> io::Result<()> {
        if status >= 0 {
            Ok(())
        } else {
            Err(io::Error::other(format!("{what}: NTSTATUS 0x{:08X}", status as u32)))
        }
    }

    fn win(b: i32) -> io::Result<()> {
        if b == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// JOBOBJECT_CPU_RATE_CONTROL_INFORMATION with the CpuRate member (the
    /// union's other arms are for weights and min/max rates, not used here).
    #[repr(C)]
    struct CpuRateInfo {
        flags: u32,
        rate: u32,
    }

    /// Caps everything in `job` at `percent` of the whole PC (hard cap), or
    /// removes the cap (None).
    pub fn set_cpu_cap(job: &Job, percent: Option<u32>) -> io::Result<()> {
        let info = match percent {
            Some(p) => CpuRateInfo { flags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, rate: super::cpu_rate(p) },
            None => CpuRateInfo { flags: 0, rate: 0 },
        };
        win(unsafe { SetInformationJobObject(job.raw(), JobObjectCpuRateControlInformation, &info as *const _ as *const _, size_of::<CpuRateInfo>() as u32) })
    }

    /// The job's cap now, in percent (None: no cap).
    pub fn cpu_cap(job: &Job) -> io::Result<Option<u32>> {
        let mut info = CpuRateInfo { flags: 0, rate: 0 };
        win(unsafe { QueryInformationJobObject(job.raw(), JobObjectCpuRateControlInformation, &mut info as *mut _ as *mut _, size_of::<CpuRateInfo>() as u32, std::ptr::null_mut()) })?;
        Ok(if info.flags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE != 0 { Some(info.rate / 100) } else { None })
    }

    /// The fallback: the job's processes may only use these cores (None: any).
    /// The work job has no other basic limits, so its flags are just this one.
    pub fn set_affinity(job: &Job, mask: Option<u64>) -> io::Result<()> {
        let mut info: JOBOBJECT_BASIC_LIMIT_INFORMATION = unsafe { zeroed() };
        if let Some(m) = mask {
            info.LimitFlags = JOB_OBJECT_LIMIT_AFFINITY;
            info.Affinity = m as usize;
        }
        win(unsafe { SetInformationJobObject(job.raw(), JobObjectBasicLimitInformation, &info as *const _ as *const _, size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32) })
    }

    /// The job's affinity limit now (None: none).
    pub fn affinity(job: &Job) -> io::Result<Option<u64>> {
        let mut info: JOBOBJECT_BASIC_LIMIT_INFORMATION = unsafe { zeroed() };
        win(unsafe { QueryInformationJobObject(job.raw(), JobObjectBasicLimitInformation, &mut info as *mut _ as *mut _, size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32, std::ptr::null_mut()) })?;
        Ok(if info.LimitFlags & JOB_OBJECT_LIMIT_AFFINITY != 0 { Some(info.Affinity as u64) } else { None })
    }

    /// Very low disk priority (`quiet`) or normal.
    pub fn set_io_priority(process: HANDLE, quiet: bool) -> io::Result<()> {
        let v: u32 = if quiet { IO_VERY_LOW } else { IO_NORMAL };
        nt(unsafe { NtSetInformationProcess(process, PROCESS_IO_PRIORITY, &v as *const _ as *const _, 4) }, "disk priority")
    }

    pub fn io_priority(process: HANDLE) -> io::Result<u32> {
        let mut v: u32 = 0;
        let mut ret = 0u32;
        nt(unsafe { NtQueryInformationProcess(process as isize, PROCESS_IO_PRIORITY, &mut v, 4, &mut ret) }, "disk priority")?;
        Ok(v)
    }

    /// Low memory (page) priority (`quiet`) or normal.
    pub fn set_memory_priority(process: HANDLE, quiet: bool) -> io::Result<()> {
        let info = MEMORY_PRIORITY_INFORMATION { MemoryPriority: if quiet { MEMORY_PRIORITY_LOW } else { MEMORY_PRIORITY_NORMAL } };
        win(unsafe { SetProcessInformation(process, ProcessMemoryPriority, &info as *const _ as *const _, size_of::<MEMORY_PRIORITY_INFORMATION>() as u32) })
    }

    pub fn memory_priority(process: HANDLE) -> io::Result<u32> {
        let mut info = MEMORY_PRIORITY_INFORMATION { MemoryPriority: 0 };
        win(unsafe { GetProcessInformation(process, ProcessMemoryPriority, &mut info as *mut _ as *mut _, size_of::<MEMORY_PRIORITY_INFORMATION>() as u32) })?;
        Ok(info.MemoryPriority)
    }

    pub fn set_priority_class(process: HANDLE, class: u32) -> io::Result<()> {
        win(unsafe { SetPriorityClass(process, class) })
    }

    pub fn priority_class(process: HANDLE) -> u32 {
        unsafe { GetPriorityClass(process) }
    }

    /// The process's GPU scheduling priority. Windows refuses it (an
    /// invalid-parameter status) until the process has used the GPU.
    pub fn set_gpu_priority(process: HANDLE, class: i32) -> io::Result<()> {
        nt(unsafe { D3DKMTSetProcessSchedulingPriorityClass(process, class) }, "GPU priority")
    }

    /// Reading it back needs a fuller handle than setting it.
    pub fn gpu_priority(process: HANDLE) -> io::Result<i32> {
        let mut c = -1;
        nt(unsafe { D3DKMTGetProcessSchedulingPriorityClass(process, &mut c) }, "GPU priority")?;
        Ok(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_default_and_rate() {
        let c = Caps::default();
        assert_eq!(c.percent(Mode::Relaxed), Some(80));
        assert_eq!(c.percent(Mode::Tight), Some(50));
        assert_eq!(c.percent(Mode::Off), None);
        assert_eq!(cpu_rate(80), 8000);
        assert_eq!(cpu_rate(0), 100);
        assert_eq!(cpu_rate(250), 10000);
    }

    #[test]
    fn caps_are_kept_sane() {
        assert_eq!(Caps::new(70, 50), Caps { relaxed: 70, tight: 50 });
        assert_eq!(Caps::new(40, 60), Caps { relaxed: 40, tight: 40 });
        assert_eq!(Caps::new(0, 0), Caps { relaxed: 5, tight: 5 });
        assert_eq!(Caps::new(500, 90), Caps { relaxed: 100, tight: 90 });
    }

    #[test]
    fn hysteresis() {
        // Input in the last 5 s: tight at once.
        assert_eq!(decide(Mode::Relaxed, 0), Mode::Tight);
        assert_eq!(decide(Mode::Relaxed, 4_999), Mode::Tight);
        // Idle 5–30 s: stays as it was (no flapping).
        assert_eq!(decide(Mode::Relaxed, 5_000), Mode::Relaxed);
        assert_eq!(decide(Mode::Tight, 5_000), Mode::Tight);
        assert_eq!(decide(Mode::Tight, 29_999), Mode::Tight);
        // 30 s without input: relaxed.
        assert_eq!(decide(Mode::Tight, 30_000), Mode::Relaxed);
        assert_eq!(decide(Mode::Off, 0), Mode::Off);
    }

    #[test]
    fn guard_reads_at_most_once_a_second() {
        let mut g = Guard::new();
        let mut reads = 0;
        assert_eq!(g.tick(0, || { reads += 1; Some(0) }), None, "off: never reads");
        assert_eq!(reads, 0);
        assert_eq!(g.set_on(true), Mode::Relaxed);
        assert_eq!(g.tick(10_000, || { reads += 1; Some(100) }), Some(Mode::Tight));
        for t in [10_001, 10_500, 10_999] {
            assert_eq!(g.tick(t, || { reads += 1; Some(60_000) }), None);
        }
        assert_eq!(reads, 1, "no read within the second");
        // Idle 10 s: still tight.
        assert_eq!(g.tick(11_000, || { reads += 1; Some(10_000) }), None);
        assert_eq!(g.mode(), Mode::Tight);
        // Idle 30 s: relaxed.
        assert_eq!(g.tick(12_000, || { reads += 1; Some(30_000) }), Some(Mode::Relaxed));
        assert_eq!(reads, 3);
        // A failed read keeps the mode.
        assert_eq!(g.tick(13_000, || None), None);
        assert_eq!(g.mode(), Mode::Relaxed);
        assert_eq!(g.set_on(false), Mode::Off);
        assert_eq!(g.tick(20_000, || Some(0)), None);
        assert_eq!(g.mode(), Mode::Off);
    }

    #[test]
    fn guard_does_not_flap_on_a_steady_trickle() {
        // Input every 6 s for a minute (idle swings 0–6 s): tight throughout, one change only.
        let mut g = Guard::new();
        g.set_on(true);
        let mut changes = 0;
        for s in 0..60u64 {
            if g.tick(s * 1000, || Some((s % 6) * 1000)).is_some() {
                changes += 1;
            }
        }
        assert_eq!(changes, 1);
        assert_eq!(g.mode(), Mode::Tight);
    }

    #[test]
    fn affinity_keeps_cores_free() {
        assert_eq!(affinity_mask(16, Mode::Relaxed), Some(0xFFFC));
        assert_eq!(affinity_mask(16, Mode::Tight), Some(0xFF00));
        assert_eq!(affinity_mask(4, Mode::Tight), Some(0b1100));
        assert_eq!(affinity_mask(3, Mode::Tight), Some(0b100));
        assert_eq!(affinity_mask(2, Mode::Relaxed), None);
        assert_eq!(affinity_mask(16, Mode::Off), None);
        assert_eq!(affinity_mask(64, Mode::Relaxed), Some(u64::MAX << 2));
        assert_eq!(affinity_mask(128, Mode::Tight), Some(u64::MAX << 32));
    }

    #[test]
    fn build_jobs_is_cores_minus_two() {
        assert_eq!(build_jobs(16), 14);
        assert_eq!(build_jobs(3), 1);
        assert_eq!(build_jobs(2), 1);
        assert_eq!(build_jobs(1), 1);
    }

    #[test]
    fn browsers_by_name() {
        assert!(browser_like("C:\\Users\\x\\AppData\\Local\\ms-playwright\\chromium-1\\chrome-win\\chrome.exe"));
        assert!(browser_like("chrome-headless-shell.exe"));
        assert!(browser_like("C:/x/MSEdgeWebView2.exe"));
        assert!(!browser_like("C:\\x\\node.exe"));
        assert!(!browser_like("chrome.exe.bak"));
    }

    // A check waits on its hidden browser: the sweep never puts one at idle (no CPU at all
    // while the other helpers' below-normal work keeps every core busy), nor below normal
    // (its pages' ending threads held the graphics driver's lock, qos.rs): normal.
    #[cfg(windows)]
    #[test]
    fn browsers_at_normal_never_idle() {
        assert_eq!(BROWSER_CLASS, NORMAL_CLASS);
        assert_ne!(BROWSER_CLASS, IDLE_CLASS);
        assert_ne!(BROWSER_CLASS, BELOW_NORMAL_CLASS);
    }

    #[test]
    fn work_job_named_by_app() {
        assert_eq!(work_job_name(42), "Local\\EvaniWork-42");
    }

    #[cfg(windows)]
    #[test]
    fn work_job_caps_and_masks_on_windows() {
        let name = format!("Local\\EvaniWorkTest-{}", std::process::id());
        let j = crate::win::Job::open_or_create(&name).expect("job");
        let again = crate::win::Job::open_or_create(&name).expect("same job again");
        set_cpu_cap(&j, Some(70)).expect("cap");
        assert_eq!(cpu_cap(&again).unwrap(), Some(70));
        set_cpu_cap(&j, None).expect("uncap");
        assert_eq!(cpu_cap(&j).unwrap(), None);
        set_affinity(&j, Some(0b1100)).expect("mask");
        assert_eq!(affinity(&again).unwrap(), Some(0b1100));
        set_affinity(&j, None).expect("unmask");
        assert_eq!(affinity(&j).unwrap(), None);
        assert!(input_idle_ms().is_some());
    }
}
