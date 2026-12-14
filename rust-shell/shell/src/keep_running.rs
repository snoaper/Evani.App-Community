// Keeping the main page at full speed while the window is minimised or covered, but only
// while a long job asks for it (a Motion export: src/main/keepRunning.ts holds it from the
// export's start to its end, through Electron's webContents.setBackgroundThrottling(false),
// which window.cjs sends here as the window op "keep-running").
//
// Why (measured, keep_running_live.rs): about half a minute after the window is minimised,
// Windows' own power throttling puts the page's WebView2 processes on EcoQoS (on a hybrid CPU:
// slow E-cores at low clocks), and an export there ran at half speed on an idle PC (16.6 → 8.5
// frames a second). The page still counts as visible, so Chromium's switches for hidden pages
// (window.rs browser_args) don't help: Windows decides, because those processes leave the
// choice to it (their power throttling's execution-speed bit isn't controlled).
//
// What, on Windows: while held, once a second, the browser process and each process it started
// get "never throttle" (execution speed controlled, its state off: Windows' documented opt-out),
// and a low priority class (idle or below normal, Chromium's for a hidden page) is lifted to
// normal. Each process's own setting is noted first. On release (the export ends, fails or is
// stopped, or the sidecar goes), each process still in our setting gets its own back; one whose
// setting changed since (Chromium moved it front or back) keeps the newer one. Nothing changes
// here while nothing holds it. (The process owner's sweep, procown/src/qos.rs, still never lets
// Evani.App's processes sit at idle priority, nor on EcoQoS on mains power with two kinds of
// core: the 18 Nov 2026 freezes.)
//
// On a Mac (WKWebView): App Nap and WebKit's hidden-page throttling are the same problem;
// while held, the app takes an NSProcessInfo user-initiated activity and the main page's
// inactive scheduling policy is set to none (macOS 14 and later), both undone on release
// (the sidecar's end, or its going: the app then ends with it).

// The process bookkeeping is Windows' (a Mac build still checks it compiles).
#![cfg_attr(not(windows), allow(dead_code))]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// One process's scheduling, as Windows reports it: its priority class and its power
/// throttling (PROCESS_POWER_THROTTLING_STATE's ControlMask and StateMask).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sched {
    pub class: u32,
    pub control: u32,
    pub state: u32,
}

const NORMAL_PRIORITY_CLASS: u32 = 0x20;
const IDLE_PRIORITY_CLASS: u32 = 0x40;
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x4000;
const EXECUTION_SPEED: u32 = 0x1;

/// What a held process is given, from what it has: never throttled (execution speed controlled,
/// its state off), a low class lifted to normal; its other bits as they were.
pub fn forced(s: Sched) -> Sched {
    let class = if s.class == IDLE_PRIORITY_CLASS || s.class == BELOW_NORMAL_PRIORITY_CLASS { NORMAL_PRIORITY_CLASS } else { s.class };
    Sched { class, control: s.control | EXECUTION_SPEED, state: s.state & !EXECUTION_SPEED }
}

/// Throttled now, or free for Windows or Chromium to throttle: a low priority class, or
/// execution speed not held off.
pub fn throttleable(s: Sched) -> bool {
    forced(s) != s
}

/// The processes changed so far and the setting each had before.
#[derive(Default, Debug)]
pub struct Tracker {
    before: std::collections::HashMap<u32, Sched>,
}

impl Tracker {
    /// One look at a process while held: what to set, if anything.
    pub fn tick(&mut self, pid: u32, now: Sched) -> Option<Sched> {
        if let Some(b) = self.before.get(&pid) {
            if forced(*b) == now {
                return None; // ours, still
            }
        }
        if throttleable(now) {
            // First look, or changed since by Chromium: note its setting, hold it off.
            self.before.insert(pid, now);
            return Some(forced(now));
        }
        // Never throttled already (its own choice): leave it, nothing to give back.
        self.before.remove(&pid);
        None
    }

    /// Processes that ended are forgotten (a new one may get the id later).
    pub fn keep_only(&mut self, alive: &[u32]) {
        self.before.retain(|pid, _| alive.contains(pid));
    }

    /// Releasing one process: its own setting back, if it's still in ours.
    pub fn release(&self, pid: u32, now: Sched) -> Option<Sched> {
        let b = self.before.get(&pid)?;
        // Changed since (Chromium moved it front or back): its newer choice stands.
        (forced(*b) == now).then_some(*b)
    }

    pub fn pids(&self) -> Vec<u32> {
        self.before.keys().copied().collect()
    }
}

/// Who holds it: one hold at a time (the sidecar counts its own holders).
struct Holding {
    stop: std::sync::Arc<(Mutex<bool>, std::sync::Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

static HOLD: Mutex<Option<Holding>> = Mutex::new(None);
static WANT: AtomicBool = AtomicBool::new(false);

/// What a tick or a release did, for the log and the live check.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Report {
    pub held: usize,
    pub changed: usize,
    pub failed: usize,
}

#[cfg(windows)]
mod sys {
    use super::Sched;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Threading::{
        GetPriorityClass, GetProcessInformation, OpenProcess, ProcessPowerThrottling, SetPriorityClass, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_STATE,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION,
    };

    /// The processes `parent` started (a WebView2 browser process's renderers, GPU and utility processes).
    pub fn children(parent: u32) -> Vec<u32> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return out;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e) != 0;
            while ok {
                if e.th32ParentProcessID == parent && e.th32ProcessID != parent {
                    out.push(e.th32ProcessID);
                }
                ok = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    pub struct Proc(HANDLE);
    impl Drop for Proc {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    pub fn open(pid: u32) -> Option<Proc> {
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION, 0, pid) };
        if h.is_null() {
            None
        } else {
            Some(Proc(h))
        }
    }

    pub fn read(p: &Proc) -> Option<Sched> {
        unsafe {
            let class = GetPriorityClass(p.0);
            if class == 0 {
                return None;
            }
            let mut t: PROCESS_POWER_THROTTLING_STATE = std::mem::zeroed();
            t.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
            let got = GetProcessInformation(p.0, ProcessPowerThrottling, &mut t as *mut _ as *mut _, std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32) != 0;
            Some(if got { Sched { class, control: t.ControlMask, state: t.StateMask } } else { Sched { class, control: 0, state: 0 } })
        }
    }

    pub fn write(p: &Proc, s: Sched) -> bool {
        unsafe {
            let t = PROCESS_POWER_THROTTLING_STATE { Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION, ControlMask: s.control, StateMask: s.state };
            let a = SetProcessInformation(p.0, ProcessPowerThrottling, &t as *const _ as *const _, std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32) != 0;
            let b = SetPriorityClass(p.0, s.class) != 0;
            a && b
        }
    }
}

/// One pass over the browser process and its children while held.
#[cfg(windows)]
pub fn tick(t: &mut Tracker, browser: u32) -> Report {
    let mut kids = sys::children(browser);
    kids.push(browser);
    t.keep_only(&kids);
    let mut r = Report::default();
    for pid in kids {
        let Some(p) = sys::open(pid) else { continue };
        let Some(now) = sys::read(&p) else { continue };
        if let Some(set) = t.tick(pid, now) {
            if sys::write(&p, set) {
                r.changed += 1;
            } else {
                r.failed += 1;
            }
        }
    }
    r.held = t.pids().len();
    r
}

/// Every held process still in our state gets Chromium's setting back.
#[cfg(windows)]
pub fn release_all(t: &Tracker) -> Report {
    let mut r = Report::default();
    for pid in t.pids() {
        let Some(p) = sys::open(pid) else { continue };
        let Some(now) = sys::read(&p) else { continue };
        if let Some(back) = t.release(pid, now) {
            if sys::write(&p, back) {
                r.changed += 1;
            } else {
                r.failed += 1;
            }
        }
    }
    r
}

/// How a process is scheduled now (the live check reads it).
#[cfg(all(test, windows))]
pub fn sched_of(pid: u32) -> Option<Sched> {
    sys::open(pid).and_then(|p| sys::read(&p))
}

#[cfg(all(test, windows))]
pub fn children_of(pid: u32) -> Vec<u32> {
    sys::children(pid)
}

const TICK_MS: u64 = 1000;

/// Starts holding the processes of `browser` (the main page's WebView2 browser process):
/// a thread that ticks every second until release(), or until `alive` says the sidecar is
/// gone. A hold already running is kept.
#[cfg(windows)]
pub fn hold(browser: u32, alive: impl Fn() -> bool + Send + 'static) {
    let mut g = HOLD.lock().unwrap();
    // Released while the browser process was being looked up: nothing to hold.
    if !WANT.load(Ordering::SeqCst) {
        return;
    }
    // Running already (a thread that ended by itself, the sidecar gone, is replaced).
    if g.as_ref().is_some_and(|h| h.thread.as_ref().is_some_and(|t| !t.is_finished())) {
        return;
    }
    let stop = std::sync::Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let s2 = stop.clone();
    let thread = std::thread::Builder::new()
        .name("keep-running".into())
        .spawn(move || {
            let mut t = Tracker::default();
            let mut first = true;
            loop {
                let r = tick(&mut t, browser);
                if first || r.changed > 0 || r.failed > 0 {
                    eprintln!("[shell] keep running: {} page process(es) at full speed ({} changed, {} refused)", r.held, r.changed, r.failed);
                    first = false;
                }
                let (m, cv) = &*s2;
                let stopped = cv.wait_timeout_while(m.lock().unwrap(), std::time::Duration::from_millis(TICK_MS), |s| !*s).map(|(s, _)| *s).unwrap_or(true);
                if stopped || !alive() {
                    break;
                }
            }
            let r = release_all(&t);
            eprintln!("[shell] keep running: done, {} page process(es) back as they were ({} refused)", r.changed, r.failed);
        })
        .ok();
    *g = Some(Holding { stop, thread });
}

/// Asked for (true) or not (false) by the sidecar. Asking is noted at once, so a release
/// that comes before the hold has started still wins.
pub fn want(on: bool) {
    WANT.store(on, Ordering::SeqCst);
    if !on {
        release();
    }
}

/// Ends the hold (if any) and waits for its release pass.
pub fn release() {
    let h = HOLD.lock().unwrap().take();
    if let Some(mut h) = h {
        let (m, cv) = &*h.stop;
        *m.lock().unwrap() = true;
        cv.notify_all();
        if let Some(t) = h.thread.take() {
            let _ = t.join();
        }
    }
}

// ---- Mac: App Nap and WebKit's inactive-page throttling ----
//
// Called on the main thread (window.rs, inside with_webview). Through the Objective-C runtime
// itself (libobjc), so no crate is added: each call checks respondsToSelector: first, so an
// older macOS just skips what it lacks (inactiveSchedulingPolicy is macOS 14 and later).
#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_void};

    type Id = *mut c_void;
    type Sel = *const c_void;

    #[link(name = "objc", kind = "dylib")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> Id;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
        fn objc_retain(o: Id) -> Id;
        fn objc_release(o: Id);
    }
    #[link(name = "Foundation", kind = "framework")]
    unsafe extern "C" {}

    fn sel(name: &str) -> Sel {
        let c = std::ffi::CString::new(name).unwrap();
        unsafe { sel_registerName(c.as_ptr()) }
    }
    fn class(name: &str) -> Id {
        let c = std::ffi::CString::new(name).unwrap();
        unsafe { objc_getClass(c.as_ptr()) }
    }
    unsafe fn send0(o: Id, s: Sel) -> Id {
        let f: unsafe extern "C" fn(Id, Sel) -> Id = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        unsafe { f(o, s) }
    }
    unsafe fn send_int(o: Id, s: Sel) -> isize {
        let f: unsafe extern "C" fn(Id, Sel) -> isize = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        unsafe { f(o, s) }
    }
    unsafe fn send_set_int(o: Id, s: Sel, v: isize) {
        let f: unsafe extern "C" fn(Id, Sel, isize) = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        unsafe { f(o, s, v) }
    }
    unsafe fn send_ptr(o: Id, s: Sel, a: *const c_void) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, *const c_void) -> Id = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        unsafe { f(o, s, a) }
    }
    unsafe fn responds(o: Id, name: &str) -> bool {
        let f: unsafe extern "C" fn(Id, Sel, Sel) -> bool = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        !o.is_null() && unsafe { f(o, sel("respondsToSelector:"), sel(name)) }
    }

    // NSActivityUserInitiatedAllowingIdleSystemSleep: no App Nap, the Mac may still sleep when idle.
    const USER_INITIATED_ALLOWING_IDLE_SLEEP: u64 = 0x00FF_FFFF & !(1 << 20);
    // WKInactiveSchedulingPolicy: Suspend 0, Throttle 1 (WebKit's default), None 2.
    const POLICY_NONE: isize = 2;

    struct Held {
        activity: usize,
        prefs: usize,
        policy: isize,
    }
    static HELD: std::sync::Mutex<Option<Held>> = std::sync::Mutex::new(None);

    pub fn begin(webview: *mut c_void) {
        let mut g = HELD.lock().unwrap();
        if g.is_some() {
            return;
        }
        unsafe {
            let info = send0(class("NSProcessInfo"), sel("processInfo"));
            let mut activity: Id = std::ptr::null_mut();
            if responds(info, "beginActivityWithOptions:reason:") {
                let reason = send_ptr(class("NSString"), sel("stringWithUTF8String:"), c"Evani.App is exporting a video".as_ptr() as *const c_void);
                let f: unsafe extern "C" fn(Id, Sel, u64, Id) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                activity = f(info, sel("beginActivityWithOptions:reason:"), USER_INITIATED_ALLOWING_IDLE_SLEEP, reason);
                if !activity.is_null() {
                    objc_retain(activity);
                }
            }
            let mut prefs: Id = std::ptr::null_mut();
            let mut policy = 1;
            if !webview.is_null() && responds(webview, "configuration") {
                // The configuration is a copy, its preferences the page's own: a change applies live.
                let config = send0(webview, sel("configuration"));
                let p = if responds(config, "preferences") { send0(config, sel("preferences")) } else { std::ptr::null_mut() };
                if responds(p, "setInactiveSchedulingPolicy:") && responds(p, "inactiveSchedulingPolicy") {
                    policy = send_int(p, sel("inactiveSchedulingPolicy"));
                    send_set_int(p, sel("setInactiveSchedulingPolicy:"), POLICY_NONE);
                    prefs = objc_retain(p);
                }
            }
            eprintln!("[shell] keep running: App Nap {}, page throttling {}", if activity.is_null() { "unchanged" } else { "off" }, if prefs.is_null() { "unchanged" } else { "off" });
            *g = Some(Held { activity: activity as usize, prefs: prefs as usize, policy });
        }
    }

    pub fn end() {
        let Some(h) = HELD.lock().unwrap().take() else { return };
        unsafe {
            let prefs = h.prefs as Id;
            if !prefs.is_null() {
                send_set_int(prefs, sel("setInactiveSchedulingPolicy:"), h.policy);
                objc_release(prefs);
            }
            let activity = h.activity as Id;
            if !activity.is_null() {
                let info = send0(class("NSProcessInfo"), sel("processInfo"));
                send_ptr(info, sel("endActivity:"), activity as *const c_void);
                objc_release(activity);
            }
        }
        eprintln!("[shell] keep running: done, App Nap and page throttling as before");
    }
}

/// Mac: start holding (main thread; `webview` is the main page's WKWebView).
#[cfg(target_os = "macos")]
pub fn hold_mac(webview: *mut std::ffi::c_void) {
    if WANT.load(Ordering::SeqCst) {
        mac::begin(webview);
    }
}

/// Mac: end the hold (main thread).
#[cfg(target_os = "macos")]
pub fn end_mac() {
    mac::end();
}

#[cfg(all(test, windows))]
#[path = "keep_running_live.rs"]
mod live;

#[cfg(test)]
mod tests {
    use super::*;

    const IGNORE_TIMER_RESOLUTION: u32 = 0x4;
    // Windows decides (the renderers' usual state), Chromium's front, Chromium's back.
    const FREE: Sched = Sched { class: NORMAL_PRIORITY_CLASS, control: 0, state: 0 };
    const FRONT: Sched = Sched { class: NORMAL_PRIORITY_CLASS, control: IGNORE_TIMER_RESOLUTION, state: 0 };
    const BACK: Sched = Sched { class: IDLE_PRIORITY_CLASS, control: EXECUTION_SPEED | IGNORE_TIMER_RESOLUTION, state: EXECUTION_SPEED | IGNORE_TIMER_RESOLUTION };
    const GPU: Sched = Sched { class: 0x8000, control: IGNORE_TIMER_RESOLUTION, state: 0 };

    #[test]
    fn held_processes_are_never_throttled_and_keep_their_other_bits() {
        assert_eq!(forced(FREE), Sched { class: NORMAL_PRIORITY_CLASS, control: EXECUTION_SPEED, state: 0 });
        assert_eq!(forced(FRONT), Sched { class: NORMAL_PRIORITY_CLASS, control: EXECUTION_SPEED | IGNORE_TIMER_RESOLUTION, state: 0 });
        assert_eq!(forced(BACK), Sched { class: NORMAL_PRIORITY_CLASS, control: EXECUTION_SPEED | IGNORE_TIMER_RESOLUTION, state: IGNORE_TIMER_RESOLUTION });
        // Above normal (the GPU process) stays above normal.
        assert_eq!(forced(GPU).class, 0x8000);
        assert_eq!(forced(Sched { class: BELOW_NORMAL_PRIORITY_CLASS, ..FREE }).class, NORMAL_PRIORITY_CLASS);
    }

    #[test]
    fn ours_is_left_alone_and_given_back() {
        let mut t = Tracker::default();
        assert_eq!(t.tick(1, FREE), Some(forced(FREE)));
        assert_eq!(t.tick(1, forced(FREE)), None);
        assert_eq!(t.release(1, forced(FREE)), Some(FREE));
    }

    #[test]
    fn already_never_throttled_is_left_alone() {
        let mut t = Tracker::default();
        let own = Sched { class: NORMAL_PRIORITY_CLASS, control: EXECUTION_SPEED, state: 0 };
        assert!(!throttleable(own));
        assert_eq!(t.tick(1, own), None);
        assert!(t.pids().is_empty());
        assert_eq!(t.release(1, own), None);
    }

    #[test]
    fn a_change_by_chromium_is_noted_held_off_again_and_given_back() {
        // The window is restored and minimised again mid-export: Chromium backs it off.
        let mut t = Tracker::default();
        t.tick(1, FREE);
        assert_eq!(t.tick(1, BACK), Some(forced(BACK)));
        assert_eq!(t.release(1, forced(BACK)), Some(BACK));
    }

    #[test]
    fn a_change_by_chromium_after_the_last_look_stands() {
        let mut t = Tracker::default();
        t.tick(1, FREE);
        assert_eq!(t.release(1, FRONT), None);
        assert_eq!(t.release(1, BACK), None);
        assert_eq!(t.release(2, forced(FREE)), None); // never ours
    }

    #[test]
    fn ended_processes_are_forgotten() {
        let mut t = Tracker::default();
        t.tick(1, FREE);
        t.tick(2, BACK);
        t.keep_only(&[2]);
        assert_eq!(t.pids(), vec![2]);
    }
}
