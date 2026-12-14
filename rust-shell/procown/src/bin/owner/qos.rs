// The owner's side of procown/src/qos.rs (SAFE-31, and the 18 Nov 2026 freeze guard): once a
// second, every program in Evani.App's family
//   - whose execution-speed throttling is left to Windows, or on EcoQoS, gets it switched off,
//     so neither Evani.App nor its helpers' work is penned onto a hybrid processor's small cores;
//   - at idle priority is lifted (a browser's processes to normal, the rest to below normal);
//   - that is helpers' work (the work job's members, the helper hosts, all below them) is kept
//     to the main cores, so what it starts later starts there too.
// On battery, on a processor with one kind of core, or with the switch off, the throttling and
// the cores it set go back to Windows; the priority floor holds unless the switch is off. It
// never lowers a priority and never touches a program outside the family.
//
//   qos <req>      qos <req> {hold, why, hybrid, onBattery, family, held, set, givenBack, refused, lifted, pinned, coresBack, sweepUs}
//   cores <req>    cores <req> {small, main, pinning, queue, queueAvg, samples}
// The first sweep, and each change of hold, also says `qos - {...}`. Every Windows call that is
// refused is skipped (that program keeps what it had); nothing here can stop the owner.
// `cores` is the computer queue's load check (src/main/cpuLoadCore.ts): which cores are small,
// whether helpers' work is kept off them now, and the processor queue (threads waiting for a
// core), last and averaged over the last QUEUE_LOOKS seconds.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use procown::qos::{self as q, Held, Look, Report, Switch};
use procown::win::image_path;

use crate::say;

const EVERY_MS: u64 = 1000;
const QUEUE_LOOKS: usize = 12;

struct St {
    held: Held,
    said_hold: Option<bool>,
    /// `evani-…` programs looked at: (pid, file name) -> in Evani.App's own folders.
    placed: std::collections::HashMap<(u32, String), bool>,
    /// Whether the last look kept helpers' work to the main cores.
    pinning: bool,
    /// The processor queue, one reading a second, newest last.
    queue: Vec<u32>,
}

struct Qos {
    app: u32,
    data: PathBuf,
    /// Evani.App's install folder (this program is <install>/resources/bin/evani-owner.exe) and its
    /// data folder (the owner's is <data>/process-owner).
    places: Vec<String>,
    hybrid: bool,
    /// (main, small) cores as masks; None with one kind of core.
    split: Option<(u64, u64)>,
    st: Mutex<St>,
}

static QOS: OnceLock<Qos> = OnceLock::new();

/// Starts the sweep's thread. Once, at startup.
pub fn init(app: u32, data: PathBuf) {
    let mut places = Vec::new();
    if let Some(install) = std::env::current_exe().ok().and_then(|e| e.ancestors().nth(3).map(|p| p.to_path_buf())) {
        places.push(install.to_string_lossy().to_string());
    }
    if let Some(d) = data.parent() {
        places.push(d.to_string_lossy().to_string());
    }
    let split = q::core_split(&q::cpu_classes());
    let s = QOS.get_or_init(|| Qos {
        app,
        data,
        places,
        hybrid: q::hybrid(),
        split,
        st: Mutex::new(St { held: Held::default(), said_hold: None, placed: std::collections::HashMap::new(), pinning: false, queue: Vec::new() }),
    });
    std::thread::Builder::new()
        .name("qos".into())
        .spawn(move || {
            // The processor queue's counter lives on this thread (its handles stay here).
            let mut rq = q::RunQueue::open();
            loop {
                // A panic in one sweep (it shouldn't) never ends the owner: the next one runs.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.sweep()));
                if let Some(n) = rq.as_mut().and_then(|r| r.read()) {
                    let mut st = s.st.lock().unwrap_or_else(|e| e.into_inner());
                    st.queue.push(n);
                    if st.queue.len() > QUEUE_LOOKS {
                        let extra = st.queue.len() - QUEUE_LOOKS;
                        st.queue.drain(..extra);
                    }
                }
                std::thread::sleep(Duration::from_millis(EVERY_MS));
            }
        })
        .ok();
}

/// `qos <req>`: one sweep now, and what it did.
pub fn command(req: &str) {
    let Some(s) = QOS.get() else {
        say(&format!("qos {req} {}", serde_json::json!({ "hold": false, "why": "not started" })));
        return;
    };
    let r = s.sweep();
    say(&format!("qos {req} {}", serde_json::to_string(&r).unwrap_or_default()));
}

/// `cores <req>`: the small cores, whether helpers' work keeps off them, the processor queue.
pub fn cores(req: &str) {
    let Some(s) = QOS.get() else {
        say(&format!("cores {req} {}", serde_json::json!({ "small": [], "main": [], "pinning": false, "queue": null, "queueAvg": null, "samples": 0 })));
        return;
    };
    let st = s.st.lock().unwrap_or_else(|e| e.into_inner());
    let (main, small) = s.split.map(|(m, sm)| (q::cores_of(m), q::cores_of(sm))).unwrap_or_default();
    let j = serde_json::json!({
        "small": small,
        "main": main,
        "pinning": st.pinning,
        "queue": st.queue.last(),
        "queueAvg": q::queue_avg(&st.queue).map(|a| (a * 10.0).round() / 10.0),
        "samples": st.queue.len(),
    });
    say(&format!("cores {req} {j}"));
}

impl Qos {
    fn switch(&self) -> Switch {
        q::switch_from(std::env::var("EVANI_QOS").ok().as_deref(), self.data.join("qos-off").exists())
    }

    fn sweep(&self) -> Report {
        let t0 = Instant::now();
        let mut st = self.st.lock().unwrap_or_else(|e| e.into_inner());
        let on_battery = q::on_battery();
        let switch = self.switch();
        let (hold, why) = q::policy(self.hybrid, on_battery, switch);
        let mut r = Report { hold, why, hybrid: self.hybrid, on_battery, ..Report::default() };
        // The priority floor holds wherever the switch isn't off; the rest only while it holds,
        // and a look after it stops gives back what it set.
        let floor = switch != Switch::Off;
        if hold || floor || !st.held.ours.is_empty() || st.held.pinned_any {
            let rows = q::rows();
            let mut whole = crate::smooth::work_pids();
            // Evani.App's own programs started outside the shell's tree, by where their file is.
            let live: std::collections::HashSet<(u32, String)> = rows.iter().filter(|r| r.image.to_ascii_lowercase().starts_with("evani-")).map(|r| (r.pid, r.image.clone())).collect();
            st.placed.retain(|k, _| live.contains(k));
            for k in live {
                let own = *st.placed.entry(k.clone()).or_insert_with(|| image_path(k.0).is_some_and(|p| q::whole_by_place(&p, &self.places)));
                if own {
                    whole.push(k.0);
                }
            }
            q::sweep(&mut st.held, &rows, self.app, &whole, Look { hold, floor, split: self.split }, &mut r);
        }
        st.pinning = hold && self.split.is_some();
        r.sweep_us = t0.elapsed().as_micros() as u64;
        if st.said_hold != Some(hold) {
            st.said_hold = Some(hold);
            say(&format!("qos - {}", serde_json::to_string(&r).unwrap_or_default()));
        }
        r
    }
}
