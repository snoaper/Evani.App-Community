// Heavy programs outside the jobs: one look at the whole PC every few
// seconds (Windows), for the processes list (procManager.ts). Port of the C#
// helper's Everyone, Describe, YourBrowser, Tree and Scan, with the same
// lines: `xp` once for each heavy process outside the sessions (and what
// started it), then `xs` with every one's size, CPU and disk.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::time::Instant;

use procown::win::open_process;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Threading::{GetCurrentThread, QueryFullProcessImageNameW, SetThreadPriority, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ, THREAD_PRIORITY_BELOW_NORMAL};

use crate::{clean, say, Owner};

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(process: HANDLE, class: u32, info: *mut c_void, size: u32, returned: *mut u32) -> i32;
    fn NtQuerySystemInformation(class: u32, info: *mut c_void, size: u32, needed: *mut u32) -> i32;
}

/// PROCESS_BASIC_INFORMATION (winternl.h), 64-bit.
#[repr(C)]
#[derive(Default)]
struct BasicInfo {
    exit_status: usize,
    peb: usize,
    affinity: usize,
    base_priority: usize,
    pid: usize,
    parent: usize,
}

const MB: u64 = 1024 * 1024;
const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004u32 as i32;

/// Windows' own processes: never closed, whatever asks.
const NEVER: &[&str] = &[
    "system", "idle", "smss", "csrss", "wininit", "winlogon", "services", "lsass", "svchost", "explorer", "dllhost", "sihost", "runtimebroker", "applicationframehost", "wmiprvse", "fontdrvhost", "dwm",
    "ctfmon", "taskhostw", "searchhost", "startmenuexperiencehost", "shellexperiencehost", "conhost",
];
/// Looked at whatever their size: browsers (test ones are heavy), Java builds, emulators, encoders, containers.
const WATCHED: &[&str] = &["chrome", "msedge", "chromium", "chrome-headless-shell", "headless_shell", "java", "javaw", "emulator", "ffmpeg", "docker", "vboxheadless", "vmmem", "vmmemwsl"];
const BROWSERS: &[&str] = &["chrome", "msedge", "chromium", "brave", "vivaldi", "opera", "firefox"];

/// A process as the look sees it (SYSTEM_PROCESS_INFORMATION, 64-bit layout).
#[derive(Clone)]
pub struct Seen {
    pub pid: u32,
    pub parent: u32,
    pub created: u64,
    /// Private working set (as Task Manager shows it), bytes.
    pub mem: u64,
    /// CPU time, 100 ns.
    pub cpu: u64,
    /// Disk bytes read and written.
    pub io: u64,
    pub name: String,
}

/// The last look at a process: for its CPU and disk since. Busy: looks in a
/// row it kept a core or the disk busy.
#[derive(Clone, Copy, Default)]
pub struct Sample {
    pub created: u64,
    pub cpu: u64,
    pub io: u64,
    pub busy: u32,
    /// Thousandths of a core.
    pub cpu_rate: u64,
    /// Bytes a second.
    pub disk_rate: u64,
}

#[derive(Default)]
pub struct ScanState {
    pub samples: HashMap<u32, Sample>,
    pub announced: HashSet<String>,
    pub last: Option<Instant>,
    buf: Vec<u64>,
}

pub fn below_normal_thread() {
    unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) };
}

pub fn name_of(exe: &str) -> String {
    let n = exe.rsplit(['\\', '/']).next().unwrap_or("");
    let n = if n.len() >= 4 && n[n.len() - 4..].eq_ignore_ascii_case(".exe") { &n[..n.len() - 4] } else { n };
    n.to_lowercase()
}

/// A Windows process (or one that can't be named): never closed.
pub fn never(exe: &str) -> bool {
    let n = name_of(exe);
    n.is_empty() || NEVER.contains(&n.as_str())
}

fn watched(exe: &str) -> bool {
    let n = name_of(exe);
    WATCHED.contains(&n.as_str()) || n.starts_with("qemu-system")
}

pub fn is_browser(exe: &str) -> bool {
    BROWSERS.contains(&name_of(exe).as_str())
}

pub fn image_of(h: HANDLE) -> String {
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) } == 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize])
}

fn read(h: HANDLE, at: usize, size: usize) -> Option<Vec<u8>> {
    if at == 0 || size == 0 {
        return None;
    }
    let mut buf = vec![0u8; size];
    let mut got = 0usize;
    let ok = unsafe { ReadProcessMemory(h, at as *const c_void, buf.as_mut_ptr() as *mut c_void, size, &mut got) };
    (ok != 0 && got == size).then_some(buf)
}

fn utf16(b: &[u8]) -> String {
    let w: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&w)
}

fn u64_at(b: &[u8], off: usize) -> usize {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[off..off + 8]);
    u64::from_le_bytes(a) as usize
}

/// The project a session is for: VIBEDECK_PROJECT_ID in its environment.
fn project_of(h: HANDLE, at: usize) -> Option<String> {
    let mut all: Vec<u16> = Vec::new();
    let mut cur = at;
    for _ in 0..16 {
        let size = 4096 - (cur & 4095);
        let Some(b) = read(h, cur, size) else { break };
        all.extend(b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])));
        cur += size;
        if all.windows(2).any(|w| w == [0, 0]) {
            break;
        }
    }
    for kv in all.split(|c| *c == 0) {
        if kv.is_empty() {
            break;
        }
        let s = String::from_utf16_lossy(kv);
        if s.len() > 20 && s[..20].eq_ignore_ascii_case("VIBEDECK_PROJECT_ID=") {
            return Some(s[20..].to_string());
        }
    }
    None
}

/// What a process's own parameters say (PEB, RTL_USER_PROCESS_PARAMETERS;
/// 64-bit only). The handle needs query and VM read access.
#[derive(Default)]
pub struct PebInfo {
    pub parent: u32,
    pub cmd: String,
    pub cwd: String,
    pub project: Option<String>,
}

pub fn read_peb(h: HANDLE, want_cwd: bool, want_env: bool) -> PebInfo {
    let mut out = PebInfo::default();
    let mut bi = BasicInfo::default();
    let mut ret = 0u32;
    if unsafe { NtQueryInformationProcess(h, 0, &mut bi as *mut _ as *mut c_void, std::mem::size_of::<BasicInfo>() as u32, &mut ret) } != 0 {
        return out;
    }
    out.parent = bi.parent as u32;
    if cfg!(not(target_pointer_width = "64")) || bi.peb == 0 {
        return out;
    }
    let Some(p) = read(h, bi.peb + 0x20, 8) else { return out };
    let parms = u64_at(&p, 0);
    if want_cwd {
        if let Some(d) = read(h, parms + 0x38, 0x10) {
            let dl = u16::from_le_bytes([d[0], d[1]]) as usize;
            let dt = u64_at(&d, 8);
            if dl > 0 && dt != 0 {
                if let Some(c) = read(h, dt, dl.min(2048)) {
                    out.cwd = utf16(&c);
                }
            }
        }
    }
    let Some(us) = read(h, parms + 0x70, 0x18) else { return out };
    let len = u16::from_le_bytes([us[0], us[1]]) as usize;
    let text = u64_at(&us, 8);
    let env = u64_at(&us, 0x10);
    if len > 0 && text != 0 {
        if let Some(c) = read(h, text, len.min(8192)) {
            out.cmd = utf16(&c);
        }
    }
    if want_env && env != 0 {
        out.project = project_of(h, env);
    }
    out
}

/// Its program, command line, working folder and VIBEDECK_PROJECT_ID, read
/// once (only when it is still the process that started at `created`).
pub fn describe(pid: u32, created: u64) -> (String, PebInfo) {
    let (h, can_read) = match open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ) {
        Some(h) => (h, true),
        None => match open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION) {
            Some(h) => (h, false),
            None => return (String::new(), PebInfo::default()),
        },
    };
    if procown::win::creation_time(h.raw()) != Some(created) {
        return (String::new(), PebInfo::default());
    }
    let exe = image_of(h.raw());
    if !can_read {
        return (exe, PebInfo::default());
    }
    (exe, read_peb(h.raw(), true, true))
}

/// Your own browser (not one a script started for testing): never closed from
/// here. A browser whose command line can't be read counts as yours.
pub fn your_browser(pid: u32, created: u64, exe: &str) -> bool {
    if !is_browser(exe) {
        return false;
    }
    let (_, info) = describe(pid, created);
    if info.cmd.is_empty() {
        return true;
    }
    let c = info.cmd.to_lowercase();
    if c.contains("--type=") {
        return false;
    }
    !["--headless", "--remote-debugging", "--enable-automation", "--user-data-dir", "playwright", "puppeteer"].iter().any(|m| c.contains(m))
}

/// Every process on the PC in one call. None if it can't.
fn everyone(st: &mut ScanState) -> Option<Vec<Seen>> {
    if cfg!(not(target_pointer_width = "64")) {
        return None;
    }
    if st.buf.is_empty() {
        st.buf = vec![0u64; (1 << 20) / 8];
    }
    let mut needed = 0u32;
    let mut size = (st.buf.len() * 8) as u32;
    let mut r = unsafe { NtQuerySystemInformation(5, st.buf.as_mut_ptr() as *mut c_void, size, &mut needed) };
    let mut tries = 0;
    while r == STATUS_INFO_LENGTH_MISMATCH && tries < 5 {
        let want = ((needed as usize + (1 << 16)).max(st.buf.len() * 16)).div_ceil(8);
        st.buf = vec![0u64; want];
        size = (st.buf.len() * 8) as u32;
        r = unsafe { NtQuerySystemInformation(5, st.buf.as_mut_ptr() as *mut c_void, size, &mut needed) };
        tries += 1;
    }
    if r != 0 {
        return None;
    }
    let base = st.buf.as_ptr() as *const u8;
    let total = st.buf.len() * 8;
    let rd64 = |off: usize| -> u64 { unsafe { std::ptr::read_unaligned(base.add(off) as *const u64) } };
    let mut list = Vec::with_capacity(512);
    let mut off = 0usize;
    while off + 0x100 <= total {
        let len = unsafe { std::ptr::read_unaligned(base.add(off + 0x38) as *const u16) } as usize;
        let name_ptr = rd64(off + 0x40) as usize;
        let lo = base as usize;
        // The name points into the same buffer; anything else is not read.
        let name = if name_ptr >= lo && name_ptr + len <= lo + total && len > 0 {
            let w = unsafe { std::slice::from_raw_parts(name_ptr as *const u8, len) };
            utf16(w)
        } else {
            String::new()
        };
        list.push(Seen {
            mem: rd64(off + 0x08),
            created: rd64(off + 0x20),
            cpu: rd64(off + 0x28).wrapping_add(rd64(off + 0x30)),
            name,
            pid: rd64(off + 0x50) as u32,
            parent: rd64(off + 0x58) as u32,
            io: rd64(off + 0xE8).wrapping_add(rd64(off + 0xF0)),
        });
        let next = unsafe { std::ptr::read_unaligned(base.add(off) as *const u32) } as usize;
        if next == 0 {
            break;
        }
        off += next;
    }
    Some(list)
}

fn stat(s: &Seen, n: &Sample) -> String {
    format!("{}:{}:{}:{}:{}:{}", s.pid, s.created, s.mem / 1024, n.cpu_rate, n.disk_rate / 1024, n.busy)
}

impl Owner {
    /// ":<processes>:<memory KB>:<CPU>" of everything `root` started (not
    /// Evani's, not a session's, not Windows').
    fn tree(&self, root: u32, children: &HashMap<u32, Vec<Seen>>, rates: &HashMap<u32, Sample>, live: &HashSet<u32>) -> String {
        let (mut n, mut mem, mut cpu) = (0u64, 0u64, 0u64);
        let mut seen: HashSet<u32> = HashSet::from([root]);
        let mut todo = vec![root];
        while let Some(pid) = todo.pop() {
            if n >= 5000 {
                break;
            }
            let Some(kids) = children.get(&pid) else { continue };
            for k in kids {
                if seen.contains(&k.pid) || k.pid == self.app.pid || k.pid == self.me || live.contains(&k.pid) || never(&k.name) {
                    continue;
                }
                seen.insert(k.pid);
                n += 1;
                mem += k.mem / 1024;
                if let Some(r) = rates.get(&k.pid) {
                    cpu += r.cpu_rate;
                }
                todo.push(k.pid);
            }
        }
        format!(":{n}:{mem}:{cpu}")
    }

    /// The look: "xp <pid> <parent> <created> <project or -> <folder>|<program>|<command line>"
    /// once for each heavy process outside the sessions and what started it,
    /// then "xs <n> <pid>:<created>:<memory KB>:<CPU>:<disk KB/s>:<busy looks>:<started>:<their KB>:<their CPU>,…"
    /// for all of them (the sessions' processes too: their size).
    pub fn scan(&self) {
        let mut st = self.scan.lock().unwrap_or_else(|e| e.into_inner());
        let Some(all) = everyone(&mut st) else { return };
        let now = Instant::now();
        let secs = st.last.map(|l| now.duration_since(l).as_secs_f64()).unwrap_or(0.0);
        // A look soon after the last (the list was opened): sizes now, CPU and disk as last measured.
        let fresh = st.last.is_none() || secs >= 1.5;
        if fresh {
            st.last = Some(now);
        }
        let by_pid: HashMap<u32, &Seen> = all.iter().map(|s| (s.pid, s)).collect();
        let mut next: HashMap<u32, Sample> = HashMap::with_capacity(all.len());
        let mut children: HashMap<u32, Vec<Seen>> = HashMap::new();
        let mut heavy: Vec<&Seen> = Vec::new();
        for s in &all {
            if s.pid <= 4 {
                continue;
            }
            let old = st.samples.get(&s.pid).filter(|o| o.created == s.created).copied();
            let n = match old {
                Some(o) if !fresh => o,
                _ => {
                    let mut n = Sample { created: s.created, cpu: s.cpu, io: s.io, ..Default::default() };
                    if let Some(o) = old {
                        if secs > 0.0 {
                            n.cpu_rate = (s.cpu.saturating_sub(o.cpu) as f64 / (secs * 10_000.0)) as u64;
                            n.disk_rate = (s.io.saturating_sub(o.io) as f64 / secs) as u64;
                            n.busy = if n.cpu_rate >= 1000 || n.disk_rate >= 20 * MB { o.busy + 1 } else { 0 };
                        }
                    }
                    n
                }
            };
            next.insert(s.pid, n);
            if s.parent != s.pid {
                if let Some(pa) = by_pid.get(&s.parent) {
                    if pa.created <= s.created {
                        children.entry(s.parent).or_default().push(s.clone());
                    }
                }
            }
            if s.pid == self.app.pid || s.pid == self.me || never(&s.name) {
                continue;
            }
            if s.mem >= 300 * MB || n.cpu_rate >= 500 || n.disk_rate >= 10 * MB || watched(&s.name) {
                heavy.push(s);
            }
        }
        st.samples = next.clone();
        let live = self.live_roots();
        let mut emit: Vec<u32> = Vec::new();
        let mut chosen: HashSet<u32> = HashSet::new();
        for c in &heavy {
            let mut chain: Vec<u32> = Vec::new();
            let mut own = false;
            let mut cur: &Seen = c;
            for _ in 0..24 {
                if live.contains(&cur.pid) {
                    if cur.pid == c.pid {
                        own = true;
                    } else {
                        chain.push(cur.pid);
                    }
                    break;
                }
                if cur.pid == self.app.pid || cur.pid == self.me {
                    own = true;
                    break;
                }
                chain.push(cur.pid);
                match by_pid.get(&cur.parent) {
                    Some(up) if up.pid > 4 && up.created <= cur.created && !never(&up.name) => cur = up,
                    _ => break,
                }
            }
            if own {
                continue;
            }
            for p in chain {
                if chosen.insert(p) {
                    emit.push(p);
                }
            }
        }
        let mut said: HashSet<String> = HashSet::new();
        let mut items: Vec<String> = Vec::new();
        let tracked: HashMap<u32, u64> = self.procs.lock().unwrap().values().map(|p| (p.pid, p.created)).collect();
        for pid in emit {
            let s = by_pid[&pid];
            let key = format!("{}:{}", s.pid, s.created);
            items.push(stat(s, &next[&pid]) + &self.tree(pid, &children, &next, &live));
            let first = !st.announced.contains(&key);
            said.insert(key);
            if !first || live.contains(&pid) || tracked.get(&pid) == Some(&s.created) {
                continue;
            }
            let (exe, info) = describe(pid, s.created);
            let exe = if exe.is_empty() { s.name.clone() } else { exe };
            let project = info.project.filter(|p| !p.is_empty()).map(|p| clean(&p, 100).replace(' ', "_")).unwrap_or_else(|| "-".into());
            say(&format!("xp {} {} {} {project} {}|{}|{}", s.pid, s.parent, s.created, clean(&info.cwd, 520).replace('|', " "), clean(&exe, 520).replace('|', " "), clean(&info.cmd, 2000)));
        }
        st.announced = said;
        // The sessions' own processes too (their size, for the list), known by id.
        for (pid, created) in &tracked {
            if chosen.contains(pid) {
                continue;
            }
            if let Some(s) = by_pid.get(pid).filter(|s| s.created == *created) {
                items.push(stat(s, &next[pid]) + &self.tree(*pid, &children, &next, &live));
            }
        }
        let seq = self.scan_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        say(&format!("xs {seq} {}", if items.is_empty() { "-".into() } else { items.join(",") }));
    }

    /// Memory (bytes) and CPU (thousandths of a core, as of the last look) of
    /// every process now.
    pub fn usage_now(&self) -> HashMap<u32, (u64, u64)> {
        let mut st = self.scan.lock().unwrap_or_else(|e| e.into_inner());
        let Some(all) = everyone(&mut st) else { return HashMap::new() };
        all.iter().map(|s| (s.pid, (s.mem, st.samples.get(&s.pid).filter(|o| o.created == s.created).map(|o| o.cpu_rate).unwrap_or(0)))).collect()
    }
}
