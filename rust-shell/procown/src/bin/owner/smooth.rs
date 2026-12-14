// "Keep my mouse and apps smooth while helpers work" (procown/src/smooth.rs):
// the owner's side. It holds the shared work job W every worker session joins
// (the launcher's `--work-job`), and while the switch is on:
//   - once a second at most, reads how long ago you last used the keyboard or
//     mouse (GetLastInputInfo, or a faked value for tests) and sets W's
//     CPU-rate hard cap: 80% normally, 50% while you're using the PC; if
//     Windows refuses the cap, an affinity mask keeping cores 0–1 free;
//   - every 2 s, looks at W's processes: very low disk and low memory priority
//     for any that don't have it yet (sessions started while the switch was
//     off), normal priority for headless browsers (never idle: a check
//     waits on its browser, and an idle one gets no CPU at all while the
//     other helpers keep every core busy; qos.rs keeps it so), and a lower GPU priority for
//     each (Windows doesn't pass that one on; for some processes it is refused
//     until they have used the GPU, so it is retried for 10 minutes).
// Turning it off removes the cap and the mask and puts W's processes back to
// normal disk, memory and GPU priority (idle ones back to below normal).
//
//   smooth <req> on [relaxed% tight%] | off   smooth <req> {on, mode, cap, how, error, workJob}
//   idle-fake <req> <ms>|off                   smooth <req> {...} (the guard reads <ms> as the idle time)
// A mode change on its own says `smooth - {...}`. Any failed Windows call is
// said once as a warning and skipped.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use procown::smooth::{self as sm, Caps, Guard, Mode};
use procown::win::{creation_time, image_path, open_process, Job};
use windows_sys::Win32::System::Threading::{PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION};

use crate::{clean, say};

const SWEEP_EVERY: u32 = 2; // ticks of 1 s

struct Seen {
    start: u64,
    first: Instant,
    gpu_done: bool,
}

struct St {
    guard: Guard,
    caps: Caps,
    fake_idle: Option<u64>,
    how: &'static str,
    cap: Option<u32>,
    mask: Option<u64>,
    error: Option<String>,
    seen: HashMap<u32, Seen>,
    warned: HashSet<&'static str>,
}

pub struct Smooth {
    pub job: Option<Job>,
    st: Mutex<St>,
    t0: Instant,
}

static SMOOTH: OnceLock<Smooth> = OnceLock::new();

/// Makes (or opens) the work job and starts the guard's thread. Once, at startup.
pub fn init(app_pid: u32, problems: &mut Vec<String>) -> Option<String> {
    let name = sm::work_job_name(app_pid);
    let job = match Job::open_or_create(&name) {
        Ok(j) => Some(j),
        Err(e) => {
            problems.push(format!("couldn't make the work job ({e}); \"Keep my mouse and apps smooth\" can't cap helpers"));
            None
        }
    };
    let ok = job.is_some();
    let s = SMOOTH.get_or_init(|| Smooth {
        job,
        st: Mutex::new(St { guard: Guard::new(), caps: Caps::default(), fake_idle: None, how: "none", cap: None, mask: None, error: None, seen: HashMap::new(), warned: HashSet::new() }),
        t0: Instant::now(),
    });
    if !ok {
        return None;
    }
    std::thread::spawn(move || {
        let mut n: u32 = 0;
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            n = n.wrapping_add(1);
            s.tick(n % SWEEP_EVERY == 0);
        }
    });
    Some(name)
}

/// The work job's processes now (qos.rs takes them, and all below them, as helpers' work).
pub fn work_pids() -> Vec<u32> {
    SMOOTH.get().map(|s| s.pids()).unwrap_or_default()
}

/// `smooth …` and `idle-fake …` (main.rs routes them here).
pub fn command(word: &str, req: &str, rest: &str) {
    let Some(s) = SMOOTH.get() else {
        say(&format!("smooth {req} {}", serde_json::json!({ "on": false, "mode": "off", "how": "none", "error": "the work job isn't there" })));
        return;
    };
    let parts: Vec<&str> = rest.split(' ').filter(|p| !p.is_empty()).collect();
    let mut st = s.st.lock().unwrap_or_else(|e| e.into_inner());
    match word {
        "smooth" => match parts.first().copied() {
            Some("on") => {
                let num = |i: usize, d: u32| parts.get(i).and_then(|p| p.parse::<u32>().ok()).unwrap_or(d);
                st.caps = Caps::new(num(1, Caps::default().relaxed), num(2, Caps::default().tight));
                let m = st.guard.set_on(true);
                s.apply(&mut st, m);
                // The first look at your input straight away, not in a second.
                let now = s.now_ms();
                let fake = st.fake_idle;
                if let Some(m) = st.guard.tick(now, || fake.or_else(sm::input_idle_ms)) {
                    s.apply(&mut st, m);
                }
                s.sweep(&mut st);
            }
            Some("off") => {
                st.guard.set_on(false);
                s.apply(&mut st, Mode::Off);
                s.restore(&mut st);
            }
            _ => {}
        },
        "idle-fake" => {
            st.fake_idle = match parts.first().copied() {
                Some("off") | None => None,
                Some(v) => v.parse::<u64>().ok(),
            };
            // Read now (a test needs the change at once, not after the next second).
            st.guard.read_now();
            let fake = st.fake_idle;
            if let Some(m) = st.guard.tick(s.now_ms(), || fake.or_else(sm::input_idle_ms)) {
                s.apply(&mut st, m);
            }
        }
        _ => {}
    }
    s.say(&st, req);
}

impl Smooth {
    fn now_ms(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }

    fn say(&self, st: &St, req: &str) {
        let j = serde_json::json!({
            "on": st.guard.mode() != Mode::Off,
            "mode": st.guard.mode().word(),
            "cap": st.cap,
            "mask": st.mask.map(|m| format!("{m:#x}")),
            "how": st.how,
            "error": st.error,
            "workJob": self.job.as_ref().and_then(|j| j.name.clone()),
            "processes": st.seen.len(),
        });
        say(&format!("smooth {req} {j}"));
    }

    fn warn_once(&self, st: &mut St, key: &'static str, text: &str) {
        if st.warned.insert(key) {
            say(&format!("warn smooth: {}", clean(text, 250)));
        }
    }

    fn tick(&self, sweep: bool) {
        let mut st = self.st.lock().unwrap_or_else(|e| e.into_inner());
        if st.guard.mode() == Mode::Off {
            return;
        }
        let fake = st.fake_idle;
        if let Some(m) = st.guard.tick(self.now_ms(), || fake.or_else(sm::input_idle_ms)) {
            self.apply(&mut st, m);
            self.say(&st, "-");
        }
        if sweep {
            self.sweep(&mut st);
        }
    }

    /// The cap for `mode` on the work job: a CPU-rate hard cap, or the
    /// affinity mask when Windows refuses that.
    fn apply(&self, st: &mut St, mode: Mode) {
        let Some(job) = &self.job else { return };
        let pct = st.caps.percent(mode);
        st.error = None;
        match sm::set_cpu_cap(job, pct) {
            Ok(()) => {
                st.cap = pct;
                st.how = if pct.is_some() { "cpu-rate" } else { "none" };
                if st.mask.is_some() {
                    let _ = sm::set_affinity(job, None);
                    st.mask = None;
                }
            }
            Err(e) => {
                st.cap = None;
                let cores = std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(1);
                let mask = sm::affinity_mask(cores, mode);
                self.warn_once(st, "cap", &format!("Windows refused the CPU cap ({e}); keeping cores free instead"));
                match sm::set_affinity(job, mask) {
                    Ok(()) => {
                        st.mask = mask;
                        st.how = if mask.is_some() { "affinity" } else { "none" };
                    }
                    Err(e2) => {
                        st.how = "none";
                        st.error = Some(format!("no CPU cap ({e}) and no core mask ({e2})"));
                        self.warn_once(st, "mask", &format!("Windows refused the core mask too ({e2}); helpers run uncapped"));
                    }
                }
            }
        }
    }

    /// The work job's processes now (empty if it can't be read).
    fn pids(&self) -> Vec<u32> {
        self.job.as_ref().and_then(|j| j.pids().ok()).unwrap_or_default()
    }

    /// Quiet disk and memory priority for each new process in the work job,
    /// normal priority for browsers (never idle), and a lower GPU priority
    /// once allowed.
    fn sweep(&self, st: &mut St) {
        let pids = self.pids();
        let now: HashSet<u32> = pids.iter().copied().collect();
        st.seen.retain(|p, _| now.contains(p));
        for pid in pids {
            let Some(h) = open_process(pid, PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION) else { continue };
            let Some(start) = creation_time(h.raw()) else { continue };
            let fresh = st.seen.get(&pid).is_none_or(|s| s.start != start);
            if fresh {
                if let Err(e) = sm::set_io_priority(h.raw(), true) {
                    self.warn_once(st, "io", &format!("couldn't lower a helper's disk priority ({e})"));
                }
                if let Err(e) = sm::set_memory_priority(h.raw(), true) {
                    self.warn_once(st, "mem", &format!("couldn't lower a helper's memory priority ({e})"));
                }
                // A hidden test or tool browser: normal. Idle starved it on a busy PC: every
                // core went to the other helpers' below-normal work and its pages never
                // finished or closed; its ending threads held the graphics driver's lock (qos.rs).
                if image_path(pid).is_some_and(|p| sm::browser_like(&p)) {
                    let _ = sm::set_priority_class(h.raw(), sm::BROWSER_CLASS);
                }
                st.seen.insert(pid, Seen { start, first: Instant::now(), gpu_done: false });
            }
            let Some(seen) = st.seen.get_mut(&pid) else { continue };
            if !seen.gpu_done && seen.first.elapsed() < Duration::from_millis(sm::GPU_RETRY_MS) {
                // Refused for some processes until they have used the GPU: tried
                // again next time. CPU priority stays as it is (builds and
                // and GPU helpers below normal, browsers normal): Windows
                // accepts this call for processes that never touch the GPU too,
                // so its success says nothing about what the process does.
                if sm::set_gpu_priority(h.raw(), sm::GPU_BELOW_NORMAL).is_ok() {
                    seen.gpu_done = true;
                }
            }
        }
    }

    /// The switch went off: everything in the work job back to today's
    /// behaviour (normal disk, memory and GPU priority; below normal CPU).
    fn restore(&self, st: &mut St) {
        for pid in self.pids() {
            let Some(h) = open_process(pid, PROCESS_SET_INFORMATION | PROCESS_QUERY_INFORMATION) else { continue };
            let _ = sm::set_io_priority(h.raw(), false);
            let _ = sm::set_memory_priority(h.raw(), false);
            let _ = sm::set_gpu_priority(h.raw(), sm::GPU_NORMAL);
            if sm::priority_class(h.raw()) == sm::IDLE_CLASS {
                let _ = sm::set_priority_class(h.raw(), sm::BELOW_NORMAL_CLASS);
            }
        }
        st.seen.clear();
    }
}
