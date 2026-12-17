// Keeping Evani.App's programs, and its helpers' work, off a pen of small cores (SAFE-31).
//
// Why (measured on the owner's i5-14400F, 2026-11-17: .evani/tmp/pc-freeze-fix/): Windows 11
// gives a program without a window of its own a low quality-of-service level, and on a processor
// with performance and efficiency cores it runs those on the efficiency cores. A windowless probe
// at normal priority ran 100% of its time on the 4 small cores, at below normal too (with 12
// stalls of up to 1 s in 90 s), while the 6 main cores sat 30–60% idle and 56–279 threads
// waited. Every helper's work (below normal, windowless), Evani.App's own background program
// (evani-node) and the window's WebView2 when it isn't in focus were all in that pen: the PC
// "froze". The same probe with execution-speed throttling explicitly switched off (Microsoft's
// documented opt-out, "HighQoS": SetProcessInformation(ProcessPowerThrottling) with ControlMask
// EXECUTION_SPEED and StateMask 0) ran 97–100% on the main cores with no stall, at either
// priority. Three helper-like busy jobs at below normal got 5x the processor that way (26 s
// each in 60 s instead of 4.9 s) and an Evani-like probe and an owner's background probe still
// had no stall: below-normal priority already makes them yield to the owner, they just may use
// idle main cores now.
//
// Windows passes priority on to a program's children but not this setting (measured: a child
// of a "throttling off" parent reads ControlMask 0), so it can't be set once at the top. The
// process owner sweeps instead, once a second: every program in Evani.App's family whose
// execution-speed throttling is left to Windows gets it switched off. Its family: the shell and
// the background program (Evani.App's `--app`), what they start that is Evani.App's own (an
// `evani-…` program, the window's WebView2) with everything under it, the shared work job's
// members (the helpers' sessions, orphans too) and every `evani-…` program whose file is in
// Evani.App's install or data folder (the helper host and its engines, the built-in Evani.Link
// agent: they outlive a restart outside the shell's tree), each with everything under it. Never anything else on the PC. Priority is never changed here.
//
// It leaves alone a program that chose full speed for itself (keep_running.rs holding the page
// at full speed). It only holds on a processor with more than one kind of core and on mains
// power: on battery (or with the switch off) every program it set goes back to Windows' own
// choice. Off switch, no build needed: a file named `qos-off` in the owner's data folder (or
// EVANI_QOS=off).
//
// The guard against idle priority and EcoQoS (18 Nov 2026, the PC-freeze fix). Measured by the
// "Computer monitoring" project in freeze recordings of 18 Nov 00:17, 00:42 and 00:53: the
// screen froze for 5-15 s while dwm.exe waited on a mutex inside the NVIDIA driver that the
// driver also takes for every ending thread. Each long holder was a thread of a hidden test
// browser's child process at priority 4-5 (IDLE class) with EcoQoS, allowed on the 4 small
// cores only, which were 98-99% busy: it needed 0.02 ms and waited 5-15 s for a core. Chromium
// put those children there itself (a hidden page's process is "backgrounded"), so the sweep
// that left a program's own EcoQoS choice alone left them in the pen. Now, for Evani.App's
// family only:
//   - an EcoQoS program (its own choice or Windows') is held off throttling like the rest
//     (decide), whenever the sweep holds;
//   - a program at IDLE priority class is lifted: a browser's processes (test browsers, the
//     window's WebView2) to NORMAL, anything else to BELOW_NORMAL (lift_class). Lowering a
//     helper never means idle (owner's allowance: helpers may run "a little slower"). This
//     holds on any processor while the switch isn't off: an idle thread starves on any full PC;
//   - helpers' work (the work job's members and the helper hosts, with all below them, not
//     Evani.App's own window or background program) is kept to the main cores on a processor
//     with two kinds of core (keep_off_small): Windows passes a process's affinity on to every
//     process it starts, so a session's short-lived git, node and test children start there
//     too. Given back to all cores on battery or with the switch off.
// Priority and affinity are only ever raised or widened back by this; nothing is lowered.

/// PROCESS_POWER_THROTTLING_EXECUTION_SPEED.
pub const EXECUTION_SPEED: u32 = 0x1;

/// A process's PROCESS_POWER_THROTTLING_STATE masks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Throttle {
    pub control: u32,
    pub state: u32,
}

impl Throttle {
    /// Execution speed left to Windows (the bit isn't controlled).
    pub fn left_to_windows(self) -> bool {
        self.control & EXECUTION_SPEED == 0
    }
    /// Execution speed held off: HighQoS.
    pub fn held_high(self) -> bool {
        self.control & EXECUTION_SPEED != 0 && self.state & EXECUTION_SPEED == 0
    }
    /// EcoQoS: execution speed controlled and throttled (Chromium's hidden pages, Task
    /// Manager's efficiency mode).
    pub fn eco(self) -> bool {
        self.control & EXECUTION_SPEED != 0 && self.state & EXECUTION_SPEED != 0
    }
    /// Held off, other bits (timer resolution) as they were.
    pub fn high(self) -> Throttle {
        Throttle { control: self.control | EXECUTION_SPEED, state: self.state & !EXECUTION_SPEED }
    }
    /// Execution speed handed back to Windows, other bits as they were.
    pub fn given_back(self) -> Throttle {
        Throttle { control: self.control & !EXECUTION_SPEED, state: self.state & !EXECUTION_SPEED }
    }
}

/// Whether the sweep holds programs off throttling now, and why (said in the `qos` answer).
pub fn policy(hybrid: bool, on_battery: bool, switched: Switch) -> (bool, &'static str) {
    match switched {
        Switch::Off => (false, "switched off"),
        Switch::Forced => (true, "forced on"),
        Switch::Auto if !hybrid => (false, "one kind of core: nothing to hold"),
        Switch::Auto if on_battery => (false, "on battery: Windows decides"),
        Switch::Auto => (true, "on"),
    }
}

/// The off switch: the `qos-off` file or EVANI_QOS=off; EVANI_QOS=on forces it on (tests on a
/// PC with one kind of core).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Switch {
    Auto,
    Off,
    Forced,
}

pub fn switch_from(env: Option<&str>, off_file: bool) -> Switch {
    match env.map(|s| s.trim().to_ascii_lowercase()) {
        Some(v) if v == "off" || v == "0" => Switch::Off,
        _ if off_file => Switch::Off,
        Some(v) if v == "on" || v == "force" || v == "1" => Switch::Forced,
        _ => Switch::Auto,
    }
}

/// What to do with one family program this sweep.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    /// Write this state (and note whether the program is ours from now on).
    Set(Throttle, bool),
    Leave,
}

/// One program: `now` as read, `ours` = the sweep set it before, `hold` = the policy.
pub fn decide(now: Throttle, ours: bool, hold: bool) -> Act {
    if hold {
        // Left to Windows, or put on EcoQoS (by itself or by Windows): held off. A family
        // program on EcoQoS is exactly what held the driver's lock for seconds (the top).
        if now.left_to_windows() || now.eco() {
            return Act::Set(now.high(), true);
        }
        // Full speed by its own choice (or ours, still): leave it.
        return Act::Leave;
    }
    if ours && now.held_high() {
        return Act::Set(now.given_back(), false);
    }
    Act::Leave
}

// ---- Priority: never idle ----

/// Windows' priority classes (what GetPriorityClass answers).
pub const IDLE_CLASS: u32 = 0x40;
pub const BELOW_NORMAL_CLASS: u32 = 0x4000;
pub const NORMAL_CLASS: u32 = 0x20;
pub const ABOVE_NORMAL_CLASS: u32 = 0x8000;
pub const HIGH_CLASS: u32 = 0x80;
pub const REALTIME_CLASS: u32 = 0x100;

/// A browser's own processes: a test browser (its pages, GPU and utility processes) or a
/// WebView2. Something always waits on them (a check, the window), so they run at normal.
pub fn browser(image: &str) -> bool {
    let n = image.rsplit(['\\', '/']).next().unwrap_or(image).to_ascii_lowercase();
    matches!(n.as_str(), "chrome.exe" | "chrome-headless-shell.exe" | "headless_shell.exe" | "chromium.exe" | "msedge.exe" | "msedgewebview2.exe")
}

fn class_rank(class: u32) -> Option<u8> {
    match class {
        IDLE_CLASS => Some(0),
        BELOW_NORMAL_CLASS => Some(1),
        NORMAL_CLASS => Some(2),
        ABOVE_NORMAL_CLASS => Some(3),
        HIGH_CLASS => Some(4),
        REALTIME_CLASS => Some(5),
        _ => None,
    }
}

/// The class a family program is lifted to, or None to leave it: a browser's processes to
/// normal, anything else off idle to below normal. Never lowers; an unknown class (a failed
/// read) is left alone.
pub fn lift_class(image: &str, now: u32) -> Option<u32> {
    let floor = if browser(image) { NORMAL_CLASS } else { BELOW_NORMAL_CLASS };
    match (class_rank(now), class_rank(floor)) {
        (Some(a), Some(b)) if a < b => Some(floor),
        _ => None,
    }
}

// ---- The small cores ----

/// The main and small cores as affinity masks, from each logical processor's (index,
/// efficiency class): the small cores are the lowest class. None on a processor with one kind
/// of core, or one this can't say in one mask (a processor numbered 64 or more).
pub fn core_split(cpus: &[(u32, u8)]) -> Option<(u64, u64)> {
    let lowest = cpus.iter().map(|c| c.1).min()?;
    if cpus.iter().all(|c| c.1 == lowest) || cpus.iter().any(|c| c.0 >= 64) {
        return None;
    }
    let (mut main, mut small) = (0u64, 0u64);
    for &(i, class) in cpus {
        if class == lowest {
            small |= 1 << i;
        } else {
            main |= 1 << i;
        }
    }
    Some((main, small))
}

/// The cores in a mask, lowest first.
pub fn cores_of(mask: u64) -> Vec<u32> {
    (0..64).filter(|i| mask & (1u64 << i) != 0).collect()
}

/// A helper's process allowed on small cores: the affinity that keeps it to the main cores
/// (its own choice narrowed to them, or all of them when it allowed small cores only), or
/// None when it already keeps off them.
pub fn keep_off_small(current: u64, main: u64) -> Option<u64> {
    if main == 0 || current & !main == 0 {
        return None;
    }
    Some(if current & main != 0 { current & main } else { main })
}

/// Given back (battery, switch off): a process the sweep kept to the main cores (its affinity
/// is exactly them) gets every core again. None: not one of ours, leave it.
pub fn give_back_cores(current: u64, main: u64, system: u64) -> Option<u64> {
    (main != 0 && current == main && system != main).then_some(system)
}

/// Threads waiting for a core (the processor queue), averaged over the last few looks.
pub fn queue_avg(samples: &[u32]) -> Option<f64> {
    (!samples.is_empty()).then(|| samples.iter().map(|&s| s as f64).sum::<f64>() / samples.len() as f64)
}

/// Evani.App's own programs under the shell and the background program: what an `evani-…`
/// program or the window's WebView2 is (other children, such as a browser or editor opened
/// for the owner, are not taken in).
pub fn own_child(image: &str) -> bool {
    let n = image.rsplit(['\\', '/']).next().unwrap_or(image).to_ascii_lowercase();
    n.starts_with("evani-") || n == "msedgewebview2.exe"
}

/// The shell (the background program's parent) counts only when it is Evani.App's.
pub fn own_parent(image: &str) -> bool {
    let n = image.rsplit(['\\', '/']).next().unwrap_or(image).to_ascii_lowercase();
    n.starts_with("evani-")
}

/// One row of the process table.
#[derive(Clone, Debug)]
pub struct Row {
    pub pid: u32,
    pub ppid: u32,
    pub image: String,
}

/// The family: `app` (and its parent when that is Evani.App's), their own children (own_child)
/// with all below them, each of `whole` (work-job members, helper hosts) with all below it.
/// `created` gives a program's start (None: gone or not readable, then it and its line are
/// skipped); a "child" that started before its parent is another program that reused an old id.
pub fn family(rows: &[Row], app: u32, whole: &[u32], created: impl FnMut(u32) -> Option<u64>) -> Vec<u32> {
    family_kinds(rows, app, whole, created).into_iter().map(|(pid, _)| pid).collect()
}

/// The family as `family` finds it, each with whether it is helpers' work (`true`: a `whole`
/// root or below one: the work job's members, the helper hosts) or Evani.App's own (the shell,
/// the background program, the window's WebView2 and their own programs). Helpers' work is
/// walked first, so a work-job session under the background program's launcher counts as work.
pub fn family_kinds(rows: &[Row], app: u32, whole: &[u32], mut created: impl FnMut(u32) -> Option<u64>) -> Vec<(u32, bool)> {
    use std::collections::{HashMap, HashSet, VecDeque};
    let mut kids: HashMap<u32, Vec<&Row>> = HashMap::new();
    let mut by_pid: HashMap<u32, &Row> = HashMap::new();
    for r in rows {
        by_pid.insert(r.pid, r);
        if r.ppid != r.pid {
            kids.entry(r.ppid).or_default().push(r);
        }
    }
    let mut seen: HashSet<u32> = HashSet::new();
    let mut out = Vec::new();
    let mut starts: HashMap<u32, u64> = HashMap::new();
    let mut walk = |roots: &[(u32, bool)], work: bool, seen: &mut HashSet<u32>, out: &mut Vec<(u32, bool)>, starts: &mut HashMap<u32, u64>| {
        let mut q: VecDeque<(u32, bool)> = VecDeque::new(); // (pid, take every child)
        for &(pid, all) in roots {
            if pid == 0 || !by_pid.contains_key(&pid) || seen.contains(&pid) {
                continue;
            }
            let Some(t) = created(pid) else { continue };
            seen.insert(pid);
            starts.insert(pid, t);
            out.push((pid, work));
            q.push_back((pid, all));
        }
        while let Some((pid, all)) = q.pop_front() {
            let Some(parent_start) = starts.get(&pid).copied() else { continue };
            for k in kids.get(&pid).map(|v| v.as_slice()).unwrap_or(&[]) {
                if seen.contains(&k.pid) || (!all && !own_child(&k.image)) {
                    continue;
                }
                let Some(t) = created(k.pid) else { continue };
                if t < parent_start {
                    continue; // an old id's new owner
                }
                seen.insert(k.pid);
                starts.insert(k.pid, t);
                out.push((k.pid, work));
                q.push_back((k.pid, true));
            }
        }
    };
    let work: Vec<(u32, bool)> = whole.iter().map(|&w| (w, true)).collect();
    walk(&work, true, &mut seen, &mut out, &mut starts);
    let mut own = vec![(app, false)];
    if let Some(shell) = by_pid.get(&app).map(|r| r.ppid).and_then(|p| by_pid.get(&p)) {
        if own_parent(&shell.image) {
            own.push((shell.pid, false));
        }
    }
    walk(&own, false, &mut seen, &mut out, &mut starts);
    out
}

/// An Evani.App program wherever it was started from: an `evani-…` program whose file is in
/// one of `places` (Evani.App's install folder, its data folder: the helper host and its
/// engines, the built-in Evani.Link agent, a session's launcher whose starter has gone).
/// A program of the same name elsewhere (a hand-installed Evani.Link) is not.
pub fn own_by_place(image_path: &str, places: &[String]) -> bool {
    let p = image_path.replace('/', "\\").to_ascii_lowercase();
    let name = p.rsplit('\\').next().unwrap_or(&p);
    name.starts_with("evani-")
        && places.iter().any(|d| {
            let d = d.replace('/', "\\").to_ascii_lowercase();
            let d = d.trim_end_matches('\\');
            !d.is_empty() && p.len() > d.len() && p.starts_with(d) && p.as_bytes()[d.len()] == b'\\'
        })
}

/// An Evani.App program (own_by_place) taken with everything below it. Not the shell or the
/// background program: they open things for the owner (his browser, an editor), so only their
/// own programs are taken (family's own_child), not all they start.
pub fn whole_by_place(image_path: &str, places: &[String]) -> bool {
    let n = image_path.rsplit(['\\', '/']).next().unwrap_or(image_path).to_ascii_lowercase();
    own_by_place(image_path, places) && n != "evani-shell.exe" && n != "evani-node.exe"
}

/// What one sweep did (the `qos` answer and the first-sweep line).
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Report {
    pub hold: bool,
    pub why: &'static str,
    pub hybrid: bool,
    #[serde(rename = "onBattery")]
    pub on_battery: bool,
    pub family: usize,
    pub held: usize,
    pub set: usize,
    #[serde(rename = "givenBack")]
    pub given_back: usize,
    pub refused: usize,
    /// Programs lifted off idle priority this look (lift_class).
    pub lifted: usize,
    /// Helpers' programs kept to the main cores this look (keep_off_small).
    pub pinned: usize,
    /// Helpers' programs given every core back this look (battery, switch off).
    #[serde(rename = "coresBack")]
    pub cores_back: usize,
    #[serde(rename = "sweepUs")]
    pub sweep_us: u64,
}

// ---- Windows ----

#[cfg(windows)]
pub use self::w::*;

#[cfg(windows)]
mod w {
    use super::{Row, Throttle};
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows_sys::Win32::System::Performance::{PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterValue, PdhOpenQueryW, PDH_FMT_COUNTERVALUE, PDH_FMT_LONG, PDH_HCOUNTER, PDH_HQUERY};
    use windows_sys::Win32::System::SystemInformation::{GetSystemCpuSetInformation, SYSTEM_CPU_SET_INFORMATION};
    use windows_sys::Win32::System::Threading::{
        GetPriorityClass, GetProcessAffinityMask, GetProcessInformation, ProcessPowerThrottling, SetPriorityClass, SetProcessAffinityMask, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_STATE,
    };

    /// The process table: id, parent id, program file name (no handles opened).
    pub fn rows() -> Vec<Row> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return out;
            }
            let mut e: PROCESSENTRY32W = zeroed();
            e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e) != 0;
            while ok {
                let len = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
                out.push(Row { pid: e.th32ProcessID, ppid: e.th32ParentProcessID, image: String::from_utf16_lossy(&e.szExeFile[..len]) });
                ok = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    /// A processor with more than one kind of core (performance and efficiency).
    pub fn hybrid() -> bool {
        let classes: std::collections::HashSet<u8> = cpu_classes().into_iter().map(|c| c.1).collect();
        classes.len() > 1
    }

    /// Each logical processor's (index, efficiency class); processors outside group 0 are
    /// given as index 64 and up, so core_split says nothing for such a PC.
    pub fn cpu_classes() -> Vec<(u32, u8)> {
        let mut out = Vec::new();
        unsafe {
            let mut len = 0u32;
            GetSystemCpuSetInformation(std::ptr::null_mut(), 0, &mut len, std::ptr::null_mut(), 0);
            if len == 0 {
                return out;
            }
            let mut buf = vec![0u8; len as usize];
            if GetSystemCpuSetInformation(buf.as_mut_ptr() as *mut SYSTEM_CPU_SET_INFORMATION, len, &mut len, std::ptr::null_mut(), 0) == 0 {
                return out;
            }
            let mut off = 0usize;
            while off + 8 <= len as usize {
                let item = buf.as_ptr().add(off) as *const SYSTEM_CPU_SET_INFORMATION;
                let size = std::ptr::read_unaligned(std::ptr::addr_of!((*item).Size)) as usize;
                if size == 0 {
                    break;
                }
                if std::ptr::read_unaligned(std::ptr::addr_of!((*item).Type)) == 0 {
                    let set = std::ptr::read_unaligned(std::ptr::addr_of!((*item).Anonymous.CpuSet));
                    let index = if set.Group == 0 { set.LogicalProcessorIndex as u32 } else { 64 + set.LogicalProcessorIndex as u32 };
                    out.push((index, set.EfficiencyClass));
                }
                off += size;
            }
        }
        out
    }

    /// A process's (affinity, the system's affinity).
    pub fn affinity(h: HANDLE) -> Option<(u64, u64)> {
        let (mut p, mut s) = (0usize, 0usize);
        (unsafe { GetProcessAffinityMask(h, &mut p, &mut s) } != 0).then_some((p as u64, s as u64))
    }

    pub fn set_affinity(h: HANDLE, mask: u64) -> bool {
        unsafe { SetProcessAffinityMask(h, mask as usize) != 0 }
    }

    /// Its priority class (0: not readable).
    pub fn priority(h: HANDLE) -> u32 {
        unsafe { GetPriorityClass(h) }
    }

    pub fn set_priority(h: HANDLE, class: u32) -> bool {
        unsafe { SetPriorityClass(h, class) != 0 }
    }

    /// The processor queue: threads ready to run that wait for a core (Windows' own
    /// "\System\Processor Queue Length" counter). One query, kept open, read once a second by
    /// the sweep's thread only (its handles stay on that thread).
    pub struct RunQueue {
        query: PDH_HQUERY,
        counter: PDH_HCOUNTER,
    }

    impl RunQueue {
        pub fn open() -> Option<RunQueue> {
            unsafe {
                let mut query: PDH_HQUERY = std::ptr::null_mut();
                if PdhOpenQueryW(std::ptr::null(), 0, &mut query) != 0 {
                    return None;
                }
                let path: Vec<u16> = "\\System\\Processor Queue Length".encode_utf16().chain(std::iter::once(0)).collect();
                let mut counter: PDH_HCOUNTER = std::ptr::null_mut();
                if PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) != 0 {
                    PdhCloseQuery(query);
                    return None;
                }
                Some(RunQueue { query, counter })
            }
        }

        pub fn read(&mut self) -> Option<u32> {
            unsafe {
                if PdhCollectQueryData(self.query) != 0 {
                    return None;
                }
                let mut v: PDH_FMT_COUNTERVALUE = zeroed();
                if PdhGetFormattedCounterValue(self.counter, PDH_FMT_LONG, std::ptr::null_mut(), &mut v) != 0 {
                    return None;
                }
                Some(v.Anonymous.longValue.max(0) as u32)
            }
        }
    }

    impl Drop for RunQueue {
        fn drop(&mut self) {
            unsafe {
                PdhCloseQuery(self.query);
            }
        }
    }

    /// On battery now (unknown counts as mains: a desktop).
    pub fn on_battery() -> bool {
        unsafe {
            let mut s: SYSTEM_POWER_STATUS = zeroed();
            GetSystemPowerStatus(&mut s) != 0 && s.ACLineStatus == 0
        }
    }

    pub fn read(h: HANDLE) -> Option<Throttle> {
        unsafe {
            let mut t: PROCESS_POWER_THROTTLING_STATE = zeroed();
            t.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
            (GetProcessInformation(h, ProcessPowerThrottling, &mut t as *mut _ as *mut _, size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32) != 0).then_some(Throttle { control: t.ControlMask, state: t.StateMask })
        }
    }

    pub fn write(h: HANDLE, s: Throttle) -> bool {
        unsafe {
            let t = PROCESS_POWER_THROTTLING_STATE { Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION, ControlMask: s.control, StateMask: s.state };
            SetProcessInformation(h, ProcessPowerThrottling, &t as *const _ as *const _, size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32) != 0
        }
    }

    /// What the sweep keeps between looks.
    #[derive(Default)]
    pub struct Held {
        /// Programs whose throttling it set: pid -> start time (an id names one program only with it).
        pub ours: std::collections::HashMap<u32, u64>,
        /// It kept some helper's program to the main cores this run (so giving back is worth a look).
        pub pinned_any: bool,
        /// The family of the last look (the only programs it opened).
        pub last: Vec<u32>,
    }

    /// What one look may do: `hold` the throttling and the main cores (policy), `floor` lift idle
    /// priority (the switch isn't off), `split` the (main, small) cores when there are two kinds.
    #[derive(Clone, Copy)]
    pub struct Look {
        pub hold: bool,
        pub floor: bool,
        pub split: Option<(u64, u64)>,
    }

    /// One look over Evani.App's family in `rows` (family_kinds: `app` with its shell and own
    /// programs, each of `whole` with everything below it): throttling held off (EcoQoS too) or
    /// given back, idle priority lifted, helpers' work kept off the small cores or given every
    /// core back (the top of this file). Only family programs are ever opened; nothing is lowered.
    pub fn sweep(held: &mut Held, rows: &[Row], app: u32, whole: &[u32], look: Look, r: &mut super::Report) {
        use crate::win::{creation_time, open_process, Handle};
        use std::collections::HashMap;
        use windows_sys::Win32::System::Threading::{PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION};
        let mut open: HashMap<u32, (Handle, u64)> = HashMap::new();
        let fam = super::family_kinds(rows, app, whole, |pid| {
            let h = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION)?;
            let t = creation_time(h.raw())?;
            open.insert(pid, (h, t));
            Some(t)
        });
        r.family = fam.len();
        held.last = fam.iter().map(|f| f.0).collect();
        let images: HashMap<u32, &str> = rows.iter().map(|x| (x.pid, x.image.as_str())).collect();
        let mut ours = HashMap::new();
        for (pid, work) in fam {
            let Some((h, start)) = open.get(&pid) else { continue };
            let h = h.raw();
            if look.floor {
                if let Some(c) = super::lift_class(images.get(&pid).copied().unwrap_or(""), priority(h)) {
                    if set_priority(h, c) {
                        r.lifted += 1;
                    } else {
                        r.refused += 1;
                    }
                }
            }
            if let Some(now) = read(h) {
                let was_ours = held.ours.get(&pid) == Some(start);
                match super::decide(now, was_ours, look.hold) {
                    super::Act::Set(s, keep) => {
                        if write(h, s) {
                            if look.hold {
                                r.set += 1;
                            } else {
                                r.given_back += 1;
                            }
                            if keep {
                                ours.insert(pid, *start);
                            }
                        } else {
                            r.refused += 1;
                        }
                    }
                    super::Act::Leave => {
                        if look.hold && was_ours && now.held_high() {
                            ours.insert(pid, *start);
                        }
                    }
                }
            }
            if !work {
                continue;
            }
            let (Some((main, _)), Some((cur, system))) = (look.split, affinity(h)) else { continue };
            if look.hold {
                if let Some(m) = super::keep_off_small(cur, main) {
                    if set_affinity(h, m) {
                        r.pinned += 1;
                        held.pinned_any = true;
                    } else {
                        r.refused += 1;
                    }
                }
            } else if held.pinned_any {
                if let Some(m) = super::give_back_cores(cur, main, system) {
                    if set_affinity(h, m) {
                        r.cores_back += 1;
                    }
                }
            }
        }
        r.held = ours.len();
        held.ours = ours;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AUTO: Throttle = Throttle { control: 0, state: 0 };
    const TIMER: u32 = 0x4;

    #[test]
    fn a_program_left_to_windows_is_held_off_and_its_other_bits_kept() {
        assert_eq!(decide(AUTO, false, true), Act::Set(Throttle { control: EXECUTION_SPEED, state: 0 }, true));
        // Chromium's front page: timer resolution controlled, execution speed free.
        let front = Throttle { control: TIMER, state: 0 };
        assert_eq!(decide(front, false, true), Act::Set(Throttle { control: TIMER | EXECUTION_SPEED, state: 0 }, true));
    }

    #[test]
    fn a_program_that_chose_full_speed_is_left_alone() {
        let own_high = Throttle { control: EXECUTION_SPEED, state: 0 };
        assert_eq!(decide(own_high, false, true), Act::Leave);
        // Not ours: never given back either.
        assert_eq!(decide(own_high, false, false), Act::Leave);
    }

    #[test]
    fn a_family_program_on_ecoqos_is_held_off_it() {
        // Chromium's hidden page (18 Nov freezes): EcoQoS with timer resolution, by its own choice.
        let eco = Throttle { control: EXECUTION_SPEED | TIMER, state: EXECUTION_SPEED | TIMER };
        assert!(eco.eco());
        assert_eq!(decide(eco, false, true), Act::Set(Throttle { control: EXECUTION_SPEED | TIMER, state: TIMER }, true));
        // On battery or switched off: Chromium's choice stands (it isn't ours).
        assert_eq!(decide(eco, false, false), Act::Leave);
        assert!(!AUTO.eco());
        assert!(!Throttle { control: EXECUTION_SPEED, state: 0 }.eco());
    }

    #[test]
    fn idle_priority_is_lifted_and_nothing_is_ever_lowered() {
        // A hidden test browser's page process Chromium backgrounded: normal again.
        assert_eq!(lift_class(r"C:\Program Files\Google\Chrome\Application\chrome.exe", IDLE_CLASS), Some(NORMAL_CLASS));
        // A test browser started under run-low (below normal): normal, like the check waiting on it.
        assert_eq!(lift_class("chrome.exe", BELOW_NORMAL_CLASS), Some(NORMAL_CLASS));
        assert_eq!(lift_class("msedgewebview2.exe", IDLE_CLASS), Some(NORMAL_CLASS));
        assert_eq!(lift_class("chrome-headless-shell.exe", IDLE_CLASS), Some(NORMAL_CLASS));
        // Any other helper program: off idle to below normal, the floor for helpers.
        assert_eq!(lift_class("node.exe", IDLE_CLASS), Some(BELOW_NORMAL_CLASS));
        assert_eq!(lift_class("git.exe", BELOW_NORMAL_CLASS), None);
        assert_eq!(lift_class("node.exe", NORMAL_CLASS), None);
        // Never lowered, whatever it is.
        for c in [NORMAL_CLASS, ABOVE_NORMAL_CLASS, HIGH_CLASS, REALTIME_CLASS] {
            assert_eq!(lift_class("chrome.exe", c), None);
            assert_eq!(lift_class("rustc.exe", c), None);
        }
        // A failed read (0) is left alone.
        assert_eq!(lift_class("chrome.exe", 0), None);
    }

    #[test]
    fn the_small_cores_are_the_lowest_class_and_helpers_keep_off_them() {
        // The owner's i5-14400F: logical 0-11 performance (class 1), 12-15 efficiency (class 0).
        let cpus: Vec<(u32, u8)> = (0..16).map(|i| (i, if i < 12 { 1 } else { 0 })).collect();
        let (main, small) = core_split(&cpus).unwrap();
        assert_eq!(main, 0x0FFF);
        assert_eq!(small, 0xF000);
        assert_eq!(cores_of(small), vec![12, 13, 14, 15]);
        // One kind of core, or a processor past 64: no split.
        assert_eq!(core_split(&(0..8).map(|i| (i, 0)).collect::<Vec<_>>()), None);
        assert_eq!(core_split(&[(0, 1), (70, 0)]), None);
        assert_eq!(core_split(&[]), None);
        // All 16 allowed: the main 12 only. Never only small cores.
        assert_eq!(keep_off_small(0xFFFF, main), Some(0x0FFF));
        // A narrower choice of its own keeps what of it is main.
        assert_eq!(keep_off_small(0x00FF | 0x1000, main), Some(0x00FF));
        // Only small cores: all the main ones instead.
        assert_eq!(keep_off_small(0xF000, main), Some(0x0FFF));
        // Already off them: left.
        assert_eq!(keep_off_small(0x0FFF, main), None);
        assert_eq!(keep_off_small(0x000F, main), None);
        // Every mask it can give keeps off the small cores and is never empty.
        for cur in [0x1u64, 0xF000, 0x8001, 0xFFFF, 0x0FFF, 0x7000, 0x1800] {
            let m = keep_off_small(cur, main).unwrap_or(cur);
            assert!(m != 0 && m & small == 0, "{cur:#x} -> {m:#x}");
        }
        // Given back: only what is exactly the main cores (ours).
        assert_eq!(give_back_cores(0x0FFF, main, 0xFFFF), Some(0xFFFF));
        assert_eq!(give_back_cores(0x00FF, main, 0xFFFF), None);
        assert_eq!(give_back_cores(0xFFFF, main, 0xFFFF), None);
    }

    #[test]
    fn the_queue_average() {
        assert_eq!(queue_avg(&[]), None);
        assert_eq!(queue_avg(&[0, 300, 60]), Some(120.0));
    }

    #[test]
    fn helpers_work_is_told_from_evani_apps_own() {
        let rows = vec![
            row(200, 100, "evani-shell.exe"),
            row(210, 200, "msedgewebview2.exe"),
            row(300, 200, "evani-node.exe"),
            row(310, 300, "evani-launch.exe"),
            row(311, 310, "claude.exe"), // a helper's session: in the work job
            row(312, 311, "bash.exe"),
            row(313, 312, "chrome.exe"),
            row(400, 999, "evani-inference.exe"), // the helper host
            row(401, 400, "node.exe"),
        ];
        let mut f = family_kinds(&rows, 300, &[311, 400], |_| Some(10));
        f.sort();
        assert_eq!(f, vec![(200, false), (210, false), (300, false), (310, false), (311, true), (312, true), (313, true), (400, true), (401, true)]);
    }

    #[test]
    fn on_battery_or_switched_off_ours_go_back_to_windows() {
        let ours = Throttle { control: EXECUTION_SPEED | TIMER, state: TIMER };
        assert_eq!(decide(ours, true, false), Act::Set(Throttle { control: TIMER, state: TIMER }, false));
        // Changed since by its own program (it chose EcoQoS): its choice stands.
        let eco = Throttle { control: EXECUTION_SPEED, state: EXECUTION_SPEED };
        assert_eq!(decide(eco, true, false), Act::Leave);
        assert_eq!(decide(AUTO, true, false), Act::Leave);
    }

    #[test]
    fn the_policy_holds_only_on_mains_with_two_kinds_of_core() {
        assert_eq!(policy(true, false, Switch::Auto).0, true);
        assert_eq!(policy(true, true, Switch::Auto), (false, "on battery: Windows decides"));
        assert_eq!(policy(false, false, Switch::Auto), (false, "one kind of core: nothing to hold"));
        assert_eq!(policy(true, false, Switch::Off).0, false);
        assert_eq!(policy(false, true, Switch::Forced).0, true);
    }

    #[test]
    fn the_switch() {
        assert_eq!(switch_from(None, false), Switch::Auto);
        assert_eq!(switch_from(None, true), Switch::Off);
        assert_eq!(switch_from(Some("off"), false), Switch::Off);
        assert_eq!(switch_from(Some(" OFF "), false), Switch::Off);
        assert_eq!(switch_from(Some("on"), false), Switch::Forced);
        // The file wins over a forced-on environment: the owner's switch.
        assert_eq!(switch_from(Some("on"), true), Switch::Off);
        assert_eq!(switch_from(Some("whatever"), false), Switch::Auto);
    }

    fn row(pid: u32, ppid: u32, image: &str) -> Row {
        Row { pid, ppid, image: image.into() }
    }

    #[test]
    fn the_family_is_evani_apps_own_and_its_helpers_work_only() {
        let rows = vec![
            row(4, 0, "System"),
            row(100, 50, "explorer.exe"),
            row(200, 100, "evani-shell.exe"),
            row(210, 200, "msedgewebview2.exe"),
            row(211, 210, "msedgewebview2.exe"),
            row(300, 200, "evani-node.exe"),
            row(301, 300, "evani-node.exe"),
            row(310, 300, "evani-launch.exe"),
            row(311, 310, "claude.exe"),
            row(312, 311, "bash.exe"),
            row(313, 312, "cargo.exe"),
            row(320, 300, "msedge.exe"), // the owner's browser, opened for him: not ours
            row(321, 320, "msedge.exe"),
            row(330, 300, "git.exe"), // not an own program, not in the work job: left
            row(400, 999, "evani-inference.exe"), // a helper host (its starter gone)
            row(401, 400, "evani-inference.exe"),
            row(402, 401, "node.exe"),
            row(500, 1, "chrome.exe"), // an orphaned test browser in the work job
            row(501, 500, "chrome.exe"),
            row(600, 100, "notepad.exe"),
        ];
        let mut f = family(&rows, 300, &[400, 500], |_| Some(10));
        f.sort();
        assert_eq!(f, vec![200, 210, 211, 300, 301, 310, 311, 312, 313, 400, 401, 402, 500, 501]);
    }

    #[test]
    fn a_reused_id_is_not_family_and_a_shell_that_isnt_evanis_is_not_taken() {
        // 311 started before its "parent" 310: another program that got an old id.
        let rows = vec![row(9, 1, "node.exe"), row(300, 9, "evani-node.exe"), row(310, 300, "evani-launch.exe"), row(311, 310, "claude.exe"), row(12, 9, "code.exe")];
        let start = |p: u32| Some(match p {
            311 => 5,
            _ => 10,
        });
        let f = family(&rows, 300, &[], start);
        assert_eq!(f, vec![300, 310]); // node.exe (a test runner) is not the shell
        // Gone between the list and the look: skipped with its line.
        let f = family(&rows, 300, &[], |p| (p != 310).then_some(10));
        assert_eq!(f, vec![300]);
        // A work-job member that has gone: nothing.
        assert_eq!(family(&rows, 77, &[88], |_| Some(1)), Vec::<u32>::new());
    }

    #[test]
    fn evani_programs_anywhere_in_its_own_folders_are_family_and_a_hand_installed_link_is_not() {
        let places = vec![r"C:\Users\c\AppData\Local\Evani.App".to_string(), r"C:\Users\c\AppData\Roaming\Evani.App\".to_string()];
        // The helper host and its engines (data folder), started outside the shell's tree.
        assert!(own_by_place(r"C:\Users\c\AppData\Roaming\Evani.App\helper-host\bin\inference\evani-node-1\evani-inference.exe", &places));
        // The built-in Evani.Link agent (data folder).
        assert!(own_by_place(r"C:\Users\c\AppData\Roaming\Evani.App\evani-link\bin\evani-link-agent.exe", &places));
        // A session launcher (install folder), any case and slashes.
        assert!(own_by_place("c:/users/C/appdata/local/evani.app/resources/bin/EVANI-LAUNCH.exe", &places));
        // The hand-installed Evani.Link 0.2.4 tray: not Evani.App's.
        assert!(!own_by_place(r"C:\Users\c\AppData\Local\Programs\Evani.Link\evani-link-tray.exe", &places));
        // A folder whose name only starts the same (the side-by-side Beta).
        assert!(!own_by_place(r"C:\Users\c\AppData\Local\Evani.App Beta\evani-shell.exe", &places));
        // Not an evani- program, even inside the folder.
        assert!(!own_by_place(r"C:\Users\c\AppData\Local\Evani.App\resources\app\node_modules\x\rg.exe", &places));
        assert!(!own_by_place(r"C:\x\evani-node.exe", &[]));
        // The shell and the background program are Evani.App's, but not taken with all below them.
        assert!(own_by_place(r"C:\Users\c\AppData\Local\Evani.App\evani-node.exe", &places));
        assert!(!whole_by_place(r"C:\Users\c\AppData\Local\Evani.App\evani-node.exe", &places));
        assert!(!whole_by_place(r"C:\Users\c\AppData\Local\Evani.App\evani-shell.exe", &places));
        assert!(whole_by_place(r"C:\Users\c\AppData\Roaming\Evani.App\evani-link\bin\evani-link-agent.exe", &places));
    }

    #[test]
    fn own_programs_by_name() {
        assert!(own_child(r"C:\Users\x\AppData\Local\Evani.App\evani-node.exe"));
        assert!(own_child("msedgewebview2.exe"));
        assert!(own_child("EVANI-OWNER.EXE"));
        assert!(!own_child("msedge.exe"));
        assert!(!own_child("chrome.exe"));
        assert!(!own_parent("msedgewebview2.exe"));
        assert!(own_parent("evani-shell.exe"));
    }
}

/// Live: the Windows calls on a real program (a read-back of what was asked for).
#[cfg(all(test, windows))]
mod live {
    use super::*;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::{PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION};

    #[test]
    fn a_started_program_reads_back_held_off_and_then_given_back() {
        let mut c = std::process::Command::new("cmd.exe")
            .args(["/c", "ping", "-n", "6", "127.0.0.1"])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let h = crate::win::open_process(c.id(), PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION).unwrap();
        let before = read(h.raw()).unwrap();
        assert!(before.left_to_windows(), "a new program is left to Windows: {before:?}");
        let Act::Set(s, true) = decide(before, false, true) else { panic!("should hold it") };
        assert!(write(h.raw(), s));
        let now = read(h.raw()).unwrap();
        assert!(now.held_high(), "{now:?}");
        let Act::Set(back, false) = decide(now, true, false) else { panic!("should give it back") };
        assert!(write(h.raw(), back));
        assert!(read(h.raw()).unwrap().left_to_windows());
        let _ = c.kill();
        let _ = c.wait();
    }

    fn quiet_shell(job: &crate::win::Job) -> std::process::Child {
        use std::io::{BufRead, BufReader, Write};
        use std::process::{Command, Stdio};
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/q"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut shell = crate::win::spawn_into_job(job, &mut cmd, true).unwrap();
        // Let initialization finish at normal priority before simulating an
        // idle program. An idle process can take a long time just to start.
        shell.stdin.as_mut().unwrap().write_all(b"echo shell-ready\r\n").unwrap();
        let mut reader = BufReader::new(shell.stdout.as_mut().unwrap());
        loop {
            let mut line = Vec::new();
            assert_ne!(reader.read_until(b'\n', &mut line).unwrap(), 0, "shell exited before startup");
            if line.ends_with(b"shell-ready\r\n") {
                break;
            }
        }
        shell
    }

    fn handle(pid: u32) -> crate::win::Handle {
        crate::win::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION).unwrap()
    }

    /// The tree under `pid` in `rows` (it and everything below it).
    fn tree(rows: &[Row], pid: u32) -> Vec<u32> {
        let mut out = vec![pid];
        let mut i = 0;
        while i < out.len() {
            let p = out[i];
            out.extend(rows.iter().filter(|r| r.ppid == p && r.pid != p).map(|r| r.pid));
            i += 1;
        }
        out
    }

    #[test]
    fn the_guard_lifts_idle_and_ecoqos_in_evani_apps_trees_only_and_keeps_their_children_off_the_small_cores() {
        use std::io::Write;
        // The shells wait on stdin so no child can start before the first
        // sweep, even if Windows takes several seconds to start a process.
        let fixtures = crate::win::Job::create(None, true, false).unwrap();
        let mut mine = quiet_shell(&fixtures);
        let mut other = quiet_shell(&fixtures);
        let eco = Throttle { control: EXECUTION_SPEED, state: EXECUTION_SPEED };
        let (_, system) = affinity(handle(mine.id()).raw()).unwrap();
        // This PC's main and small cores; on a processor with one kind, the last core stands in
        // for the small ones so the test still runs.
        let split = core_split(&cpu_classes()).or_else(|| {
            let top = 63 - system.leading_zeros() as u64;
            (system.count_ones() >= 2).then(|| (system & !(1u64 << top), 1u64 << top))
        });
        let (main, small) = split.expect("a PC with at least two cores");
        let look = Look { hold: true, floor: true, split };
        let mut held = Held::default();
        let mut r = Report::default();
        // `mine` stands for a helper's work (a work-job member); `other` is not Evani.App's.
        // Set just before the look and read straight after: run inside a helper, both are also in
        // the live Evani.App's work job, whose own owner sweeps once a second.
        for c in [&mine, &other] {
            let h = handle(c.id());
            assert!(set_priority(h.raw(), IDLE_CLASS));
            assert!(write(h.raw(), eco));
        }
        sweep(&mut held, &rows(), 0, &[mine.id()], look, &mut r);
        let o = handle(other.id());
        let (o_class, o_eco, o_cores) = (priority(o.raw()), read(o.raw()).unwrap().eco(), affinity(o.raw()).unwrap().0);
        assert!(!held.last.contains(&other.id()), "the look never opened a program outside Evani.App's trees");
        assert!(held.last.contains(&mine.id()));
        assert!(r.family >= 1 && r.lifted >= 1 && r.set >= 1 && r.pinned >= 1, "{r:?}");
        let h = handle(mine.id());
        assert_eq!(priority(h.raw()), BELOW_NORMAL_CLASS, "a helper's program goes to below normal, never idle");
        assert!(read(h.raw()).unwrap().held_high(), "EcoQoS held off");
        assert_eq!(affinity(h.raw()).unwrap().0, main & system, "kept to the main cores");
        assert_eq!(o_class, IDLE_CLASS, "not Evani.App's: untouched");
        assert!(o_eco, "not Evani.App's: untouched");
        assert_eq!(o_cores, system, "not Evani.App's: untouched");
        // Start a nested shell only after the parent has its affinity.
        mine.stdin.as_mut().unwrap().write_all(b"cmd.exe /d /q\r\n").unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let rows_now = loop {
            let current = rows();
            if current.iter().any(|r| r.ppid == mine.id() && r.image.eq_ignore_ascii_case("cmd.exe")) {
                break current;
            }
            assert!(std::time::Instant::now() < deadline, "the later shell did not start");
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        let kids: Vec<u32> = tree(&rows_now, mine.id()).into_iter().filter(|&p| p != mine.id()).collect();
        assert!(!kids.is_empty(), "its later program runs");
        for k in &kids {
            if let Some(kh) = crate::win::open_process(*k, PROCESS_QUERY_LIMITED_INFORMATION) {
                if let Some((a, _)) = affinity(kh.raw()) {
                    assert_eq!(a & small, 0, "a later child ({k}) never lands on the small cores");
                    assert_ne!(a, 0);
                }
            }
        }
        // The next look lifts the children too (the family walk takes all below a work root).
        let mut r2 = Report::default();
        sweep(&mut held, &rows_now, 0, &[mine.id()], look, &mut r2);
        for k in &kids {
            if let Some(kh) = crate::win::open_process(*k, PROCESS_QUERY_LIMITED_INFORMATION) {
                let c = priority(kh.raw());
                assert!(c == 0 || c == BELOW_NORMAL_CLASS || c == NORMAL_CLASS, "child {k} class {c:#x}");
            }
        }
        // Battery or switch off: every core back, throttling back to Windows; priority stays lifted.
        let mut r3 = Report::default();
        sweep(&mut held, &rows(), 0, &[mine.id()], Look { hold: false, floor: true, split }, &mut r3);
        assert!(r3.cores_back >= 1 && r3.given_back >= 1, "{r3:?}");
        assert_eq!(affinity(h.raw()).unwrap().0, system);
        assert!(read(h.raw()).unwrap().left_to_windows());
        assert_eq!(priority(h.raw()), BELOW_NORMAL_CLASS);
        assert!(!held.last.contains(&other.id()));
        // The anonymous job owns just these test processes. Closing its
        // handle also tears them down if an assertion fails.
        drop(fixtures);
        mine.wait().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn the_processor_queue_reads() {
        let mut q = RunQueue::open().expect("the processor queue counter opens");
        assert!(q.read().is_some());
    }

    #[test]
    fn the_processor_and_power_reads_answer() {
        // Whatever this PC is: the calls work and the table has this test in it.
        let _ = hybrid();
        let _ = on_battery();
        assert!(rows().iter().any(|r| r.pid == std::process::id()));
    }
}
