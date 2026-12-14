// evani-owner: the process owner today's Electron app starts, one per run
// (rust-shell/DECISIONS.md, Stage 1b, E2–E11).
//
//   evani-owner --app <Electron main pid> --data <dir> [--scan-ms N] [--quiet-ms N]
//
// It owns every provider session Evani starts:
//   - the app job (Windows): `Local\EvaniApp-<Electron pid>`, KILL_ON_JOB_CLOSE,
//     made here and handed to Electron (DuplicateHandle), which holds it until
//     it ends. Electron itself is never in it (E1).
//   - a session job per CLI spawn (`prepare`), nested in the app job by the
//     launcher (evani-launch) before the CLI's first instruction (E3, E4). On
//     a Mac, a process group per session instead.
//   - Stop (P4), Pause/Resume (P6), admission (P7), "possibly stuck" (P8),
//     the deny-list (P9) and the session log (P10), Stop all, and the reaper of
//     what a crashed run left (P11), which runs before `ready`.
// It replaces the PowerShell/C# helper (processJobCore.ts) and keeps its line
// protocol (E6): `proc`, `gone`, `owner`, `ended`, `closed`, `killed`,
// `verified`, `xp`, `xs`, `pong`. A session is named by its root (the CLI's
// pid) in those lines; the new commands use the session id and a request id,
// with compact JSON as the rest of the line.
//
// Commands (stdin, one per line) and answers (stdout, one per line):
//   prepare <id> {meta}              prepared <id> <job name or ->
//   started <id> <launcher pid>      (root <id> <pid> <start> once it is known)
//   stop <req> <id>                  stopped <req> <id> <ended> <remaining> <graceful 0|1>
//   stop-all <req>                   stopped-all <req> <sessions> <remaining>
//   pause|resume <req> <id>          paused|resumed <req> <id> <processes>
//   admit <req>                      admit <req> start | admit <req> wait <reason>
//   sessions <req> {id: {lastOutputMs, waiting}}   sessions <req> [views]
//   check <req> <id> {kind, text|path, project}   checked <req> {decision}
//   deny-list <req>                  deny-list <req> [rules]
//   set-deny-list <req> [rules]      deny-list <req> [rules] | deny-list-error <req> <why>
//   log <req> <id>                   log <req> <path or ->
//   close <root> <keep,...|->        closed <root> <stopped> <kept>
//   freeze <req> suspend|resume <pid:created,...>   froze <req> <pid:created:ok|gone|other|denied|failed,...>
//   smooth <req> on [relaxed% tight%]|off   smooth <req> {json}   (Windows: the work job's cap, smooth.rs)
//   idle-fake <req> <ms>|off                smooth <req> {json}   (tests: a faked input idle time)
//   qos <req>                        qos <req> {json}   (Windows: Evani.App's family kept off the small cores, qos.rs)
//   kill|killorphan|killout|verify|scan|ping|sweep|quit   as the C# helper did
// Startup: `hello {json}`, `reaped <ended> <gone> <reused>`, then `ready <n>`.
// Nothing here ever stops a session by itself: only Stop, Stop all, quit,
// Evani ending, `close` (a finished session's leftovers, as today) and the
// next start's reaper.

mod sessions;
#[cfg(windows)]
mod kill;
#[cfg(windows)]
mod qos;
#[cfg(windows)]
mod scan;
#[cfg(windows)]
mod smooth;
#[cfg(windows)]
mod track;

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use procown::admission::Limits;
use procown::manifest::Proc;
use procown::platform;
use procown::policy::DenyList;

pub use sessions::Sess;

pub const VERSION: u32 = 1;

static OUT: Mutex<()> = Mutex::new(());

/// One line to Electron (never more: the protocol is line by line).
pub fn say(line: &str) {
    let _g = OUT.lock().unwrap_or_else(|e| e.into_inner());
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{}", line.replace(['\r', '\n'], " "));
    let _ = o.flush();
}

/// Control characters out, at most `max` characters.
pub fn clean(s: &str, max: usize) -> String {
    s.chars().take(max).map(|c| if (c as u32) < 32 { ' ' } else { c }).collect()
}

/// A request id or session id as the protocol allows them.
pub fn safe_id(s: &str) -> String {
    let t: String = s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(80).collect();
    if t.is_empty() {
        "x".into()
    } else {
        t
    }
}

pub struct Owner {
    #[cfg(windows)]
    pub pointer: Arc<procown::pointer::Guardian>,
    /// Electron's main process: its going ends every session (E9).
    pub app: Proc,
    pub me: u32,
    pub data: PathBuf,
    pub quiet_ms: u64,
    pub limits: Limits,
    pub stop_grace: Duration,
    pub sessions: Mutex<Vec<Arc<Sess>>>,
    pub policy: RwLock<DenyList>,
    pub sys: Mutex<sysinfo::System>,
    pub next_key: AtomicUsize,
    pub scan_seq: AtomicU64,
    #[cfg(windows)]
    pub app_job: Option<procown::win::Job>,
    #[cfg(windows)]
    pub port: Option<procown::win::Handle>,
    /// Processes the session jobs reported (the old protocol's `proc`).
    #[cfg(windows)]
    pub procs: Mutex<HashMap<u32, track::TProc>>,
    #[cfg(windows)]
    pub scan: Mutex<scan::ScanState>,
    #[cfg(unix)]
    pub procs: Mutex<HashMap<u32, ()>>,
}

struct Args {
    app: u32,
    data: PathBuf,
    scan_ms: u64,
    quiet_ms: u64,
    grace_ms: u64,
}

fn parse_args() -> Result<Args, String> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| a.iter().position(|x| x == k).and_then(|i| a.get(i + 1)).cloned();
    let app = get("--app").and_then(|s| s.parse::<u32>().ok()).filter(|p| *p > 0).ok_or("--app <Electron pid> is required")?;
    let data = PathBuf::from(get("--data").ok_or("--data <dir> is required")?);
    let scan_ms = get("--scan-ms").and_then(|s| s.parse().ok()).unwrap_or(5000u64);
    let quiet_ms = get("--quiet-ms").and_then(|s| s.parse().ok()).unwrap_or(procown::stuck::DEFAULT_QUIET_MS);
    let grace_ms = get("--grace-ms").and_then(|s| s.parse().ok()).unwrap_or(3000u64);
    Ok(Args { app, data, scan_ms: if scan_ms == 0 { 0 } else { scan_ms.max(1000) }, quiet_ms: quiet_ms.max(1000), grace_ms: grace_ms.min(15_000) })
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            say(&format!("fail args {e}"));
            std::process::exit(2);
        }
    };
    let Some(app_start) = platform::start_time(args.app) else {
        say(&format!("fail parent Evani's process {} isn't running", args.app));
        std::process::exit(2);
    };
    let _ = std::fs::create_dir_all(&args.data);
    let policy = std::fs::read_to_string(args.data.join("deny-list.json")).ok().and_then(|s| DenyList::from_json(&s).ok()).unwrap_or_else(DenyList::defaults);
    let app = Proc { pid: args.app, start: app_start };

    // What a previous run left: reaped before anything else (P11, E9), unless
    // the manifest is this same Evani's (the owner restarted): then re-adopted.
    let previous = procown::manifest::load(&args.data.join("sessions.json"));
    let readopt = previous.as_ref().filter(|m| m.app == app).cloned();
    let mut reaped = procown::manifest::ReapReport::default();
    if readopt.is_none() {
        if let Some(m) = &previous {
            reaped = procown::manifest::reap(m);
        }
    }

    #[cfg_attr(unix, allow(unused_mut))]
    let mut problems: Vec<String> = Vec::new();
    #[cfg(windows)]
    let (app_job, port) = {
        use procown::win::{open_process, Handle, Job, KILL_ON_CLOSE};
        use windows_sys::Win32::System::IO::CreateIoCompletionPort;
        use windows_sys::Win32::System::Threading::{PROCESS_DUP_HANDLE, PROCESS_QUERY_LIMITED_INFORMATION};
        let name = procown::owner::app_job_name(args.app);
        let job = match Job::create_with(Some(&name), KILL_ON_CLOSE) {
            Ok((j, existed)) => {
                if !existed {
                    // Electron holds it from now on (E2): kill-on-close then
                    // fires only when Evani itself has gone.
                    match open_process(args.app, PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION) {
                        Some(h) => {
                            if let Err(e) = j.duplicate_into(h.raw()) {
                                problems.push(format!("couldn't hand the app job to Evani ({e}); it lasts while this helper runs"));
                            }
                        }
                        None => problems.push("couldn't open Evani's process to hand it the app job".into()),
                    }
                }
                Some(j)
            }
            Err(e) => {
                problems.push(format!("couldn't make the app job ({e}); sessions still get their own jobs"));
                None
            }
        };
        let p = Handle::new(unsafe { CreateIoCompletionPort(windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) });
        if p.is_none() {
            problems.push("no completion port: new processes are found every 2 seconds instead".into());
        }
        (job, p)
    };
    // The shared work job every worker session joins (smooth.rs).
    #[cfg(windows)]
    let work_job = smooth::init(args.app, &mut problems);
    // Evani.App and its helpers' work kept off a pen of small cores (qos.rs, SAFE-31).
    #[cfg(windows)]
    qos::init(args.app, args.data.clone());
    #[cfg(unix)]
    let work_job: Option<String> = None;

    let owner = Arc::new(Owner {
        #[cfg(windows)]
        pointer: procown::pointer::Guardian::new(Arc::new(procown::pointer_win::WindowsNative::new(args.app))),
        app,
        me: std::process::id(),
        data: args.data.clone(),
        quiet_ms: args.quiet_ms,
        limits: Limits::default(),
        stop_grace: Duration::from_millis(args.grace_ms),
        sessions: Mutex::new(Vec::new()),
        policy: RwLock::new(policy),
        sys: Mutex::new(sysinfo::System::new()),
        next_key: AtomicUsize::new(1),
        scan_seq: AtomicU64::new(0),
        #[cfg(windows)]
        app_job,
        #[cfg(windows)]
        port,
        procs: Mutex::new(HashMap::new()),
        #[cfg(windows)]
        scan: Mutex::new(scan::ScanState::default()),
    });

    if let Some(m) = readopt {
        owner.readopt(&m);
    }
    owner.save_manifest();

    #[cfg(windows)]
    {
        let o = owner.clone();
        if o.port.is_some() {
            std::thread::spawn(move || o.port_loop());
        }
    }
    {
        let o = owner.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(2000));
            o.pass();
        });
    }
    #[cfg(windows)]
    if args.scan_ms > 0 {
        let o = owner.clone();
        let every = args.scan_ms;
        std::thread::spawn(move || {
            scan::below_normal_thread();
            loop {
                o.scan();
                std::thread::sleep(Duration::from_millis(every));
            }
        });
    }
    #[cfg(unix)]
    let _ = args.scan_ms;
    {
        let o = owner.clone();
        std::thread::spawn(move || {
            watch_app(o.app.pid);
            #[cfg(windows)]
            o.pointer.shutdown();
            // Evani went (quit, crash, End task): nothing of its sessions may stay (E9).
            o.stop_all("Evani ended", Duration::from_millis(0));
            std::process::exit(0);
        });
    }

    let hello = serde_json::json!({
        "version": VERSION,
        "pid": owner.me,
        "appJob": app_job_name(&owner),
        "problems": problems,
        "platform": std::env::consts::OS,
        "smooth": work_job.is_some(),
        "workJob": work_job,
        "pointer": cfg!(windows),
    });
    say(&format!("hello {hello}"));
    say(&format!("reaped {} {} {}", reaped.ended.len(), reaped.already_gone, reaped.reused_ids_left_alone));
    say(&format!("ready {}", owner.app_active()));

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        let o = owner.clone();
        if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| o.command(&line))) {
            let msg = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
            say(&format!("error {}", clean(&msg, 200)));
        }
    }
    // The pipe closed. Evani gone: end everything. Evani still running (it let
    // this helper go to start another): leave the sessions to the new one; the
    // jobs stay held by Evani and the launchers.
    #[cfg(windows)]
    owner.pointer.shutdown();
    if !platform::alive(owner.app.pid, owner.app.start) {
        owner.stop_all("Evani ended", Duration::from_millis(0));
    }
    std::process::exit(0);
}

fn app_job_name(o: &Owner) -> Option<String> {
    #[cfg(windows)]
    {
        o.app_job.as_ref().and_then(|j| j.name.clone())
    }
    #[cfg(unix)]
    {
        let _ = o;
        None
    }
}

impl Owner {
    /// Processes in the app job now (Windows), or in live sessions (elsewhere).
    pub fn app_active(&self) -> u32 {
        #[cfg(windows)]
        {
            self.app_job.as_ref().map(|j| j.active()).unwrap_or(0)
        }
        #[cfg(unix)]
        {
            self.sessions.lock().unwrap().len() as u32
        }
    }

    fn command(self: &Arc<Self>, line: &str) {
        let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
        let rest = rest.trim();
        // Slow commands run off this loop, so others carry on meanwhile.
        let later = |o: &Arc<Owner>, f: Box<dyn FnOnce(&Arc<Owner>) + Send>| {
            let o = o.clone();
            std::thread::spawn(move || {
                if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&o))) {
                    let msg = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
                    say(&format!("error {}", clean(&msg, 200)));
                }
            });
        };
        let mut parts = rest.splitn(2, ' ');
        let a1 = parts.next().unwrap_or("").to_string();
        let a2 = parts.next().unwrap_or("").trim().to_string();
        match word {
            #[cfg(windows)]
            "pointer-context" => {
                let req=safe_id(&a1);let body=a2.clone();
                later(self,Box::new(move|o|{
                    #[derive(serde::Deserialize)]
                    #[serde(rename_all="camelCase",deny_unknown_fields)]
                    struct Input {window_id:u64,pid:u32}
                    let result=if body.len()>4096 {Err("Invalid pointer request.".into())}else{serde_json::from_str::<Input>(&body).map_err(|_|"Invalid pointer request.".to_string()).and_then(|i|o.pointer.context(i.window_id,i.pid))};
                    match result {Ok((context,image))=>say(&format!("pointer {req} {}",serde_json::json!({"ok":true,"context":context,"image":image}))),Err(error)=>say(&format!("pointer {req} {}",serde_json::json!({"ok":false,"error":error})))}
                }));
            }
            #[cfg(windows)]
            "pointer-drag" => {
                let req=safe_id(&a1);let response=req.clone();
                let result=if a2.len()>4096{Err("Invalid pointer request.".into())}else{serde_json::from_str::<procown::pointer::Drag>(&a2).map_err(|_|"Invalid pointer request.".to_string()).and_then(|d|self.pointer.drag(d,move|result|{let info=match result{Ok(())=>serde_json::json!({"ok":true}),Err(error)=>serde_json::json!({"ok":false,"error":error})};say(&format!("pointer {response} {info}"));}))};
                if let Err(error)=result{say(&format!("pointer {req} {}",serde_json::json!({"ok":false,"error":error})))}
            }
            #[cfg(windows)]
            "pointer-cancel" => {
                #[derive(serde::Deserialize)] #[serde(deny_unknown_fields)] struct Input {token:Option<String>}
                let req=safe_id(&a1);
                if a2.len()<=4096 {if let Ok(input)=serde_json::from_str::<Input>(&a2){self.pointer.cancel(input.token.as_deref());say(&format!("pointer {req} {}",serde_json::json!({"ok":true})));}else{say(&format!("pointer {req} {}",serde_json::json!({"ok":false,"error":"Invalid cancellation request."})));}}
            }
            "ping" => say(&format!("pong {} {}", self.app_active(), self.sessions.lock().unwrap().len())),
            "sweep" => self.pass(),
            "prepare" => self.prepare(&safe_id(&a1), &a2),
            "started" => self.started(&safe_id(&a1), a2.trim().parse().unwrap_or(0)),
            "stop" => {
                let (req, id) = (safe_id(&a1), safe_id(&a2));
                later(self, Box::new(move |o| o.stop_command(&req, &id)));
            }
            "stop-all" => {
                let req = safe_id(&a1);
                later(self, Box::new(move |o| {
                    #[cfg(windows)]
                    o.pointer.cancel_and_drain();
                    let (n, remaining) = o.stop_all("Stop all", o.stop_grace);
                    say(&format!("stopped-all {req} {n} {remaining}"));
                }));
            }
            "pause" => {
                let (req, id) = (safe_id(&a1), safe_id(&a2));
                later(self, Box::new(move |o| {
                    let n = o.pause(&id);
                    say(&format!("paused {req} {id} {n}"));
                }));
            }
            "resume" => {
                let (req, id) = (safe_id(&a1), safe_id(&a2));
                later(self, Box::new(move |o| {
                    let n = o.resume(&id);
                    say(&format!("resumed {req} {id} {n}"));
                }));
            }
            "admit" => {
                let req = safe_id(&a1);
                later(self, Box::new(move |o| o.admit_command(&req)));
            }
            "sessions" => {
                let req = safe_id(&a1);
                let body = a2.clone();
                later(self, Box::new(move |o| o.sessions_command(&req, &body)));
            }
            "check" => {
                let req = safe_id(&a1);
                let (id, body) = a2.split_once(' ').unwrap_or((a2.as_str(), "{}"));
                let (id, body) = (safe_id(id), body.to_string());
                self.check_command(&req, &id, &body);
            }
            "deny-list" => say(&format!("deny-list {} {}", safe_id(&a1), self.deny_list_json())),
            "set-deny-list" => self.set_deny_list(&safe_id(&a1), &a2),
            "log" => self.log_command(&safe_id(&a1), &safe_id(&a2)),
            #[cfg(windows)]
            "smooth" | "idle-fake" => smooth::command(word, &safe_id(&a1), &a2),
            #[cfg(windows)]
            "qos" => {
                let req = safe_id(&a1);
                later(self, Box::new(move |_| qos::command(&req)));
            }
            #[cfg(windows)]
            "cores" => qos::cores(&safe_id(&a1)),
            "quit" => {
                #[cfg(windows)]
                self.pointer.shutdown();
                self.stop_all("Evani quit", self.stop_grace);
                std::process::exit(0);
            }
            _ => self.old_command(word, rest),
        }
        let _ = later;
    }

    /// The C# helper's commands (E6), unchanged for procManager.ts.
    #[cfg(windows)]
    fn old_command(self: &Arc<Self>, word: &str, rest: &str) {
        let parts: Vec<&str> = rest.split(' ').filter(|s| !s.is_empty()).collect();
        let grace = |s: &str| s.parse::<i64>().unwrap_or(0).clamp(0, 15_000) as u64;
        match word {
            "scan" => {
                let o = self.clone();
                std::thread::spawn(move || o.scan());
            }
            "close" => {
                let root: u32 = parts.first().and_then(|s| s.parse().ok()).unwrap_or(0);
                let keep: Vec<u32> = parts.get(1).map(|s| s.split(',').filter_map(|k| k.parse().ok()).collect()).unwrap_or_default();
                let o = self.clone();
                std::thread::spawn(move || o.close(root, &keep));
            }
            "kill" if parts.len() == 4 => {
                let (id, session, g, list) = (safe_id(parts[0]), parts[1].parse().unwrap_or(0u32), grace(parts[2]), parts[3].to_string());
                let o = self.clone();
                std::thread::spawn(move || {
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| o.kill(&id, session, g, &list))).is_err() {
                        say(&format!("killed {id} 0 0 1 0"));
                    }
                });
            }
            "killorphan" | "killout" if parts.len() == 3 => {
                let (id, g, list) = (safe_id(parts[0]), grace(parts[1]), parts[2].to_string());
                let o = self.clone();
                std::thread::spawn(move || {
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| o.kill_trees(&id, g, &list))).is_err() {
                        say(&format!("killed {id} 0 0 1 0"));
                    }
                });
            }
            "verify" if parts.len() == 2 => self.verify(&safe_id(parts[0]), parts[1]),
            "freeze" if parts.len() == 3 => {
                let (req, suspend, list) = (safe_id(parts[0]), parts[1] == "suspend", parts[2].to_string());
                let o = self.clone();
                std::thread::spawn(move || o.freeze(&req, suspend, &list));
            }
            _ => say(&format!("error unknown command {}", clean(word, 40))),
        }
    }

    /// Elsewhere the process list and its closing aren't used (procManager.ts
    /// is Windows-only); answers keep the protocol whole.
    #[cfg(unix)]
    fn old_command(self: &Arc<Self>, word: &str, rest: &str) {
        let parts: Vec<&str> = rest.split(' ').filter(|s| !s.is_empty()).collect();
        match word {
            "scan" => say(&format!("xs {} -", self.scan_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1)),
            "close" => {
                let root: u32 = parts.first().and_then(|s| s.parse().ok()).unwrap_or(0);
                say(&format!("closed {root} 0 0"));
            }
            "kill" | "killorphan" | "killout" => say(&format!("killed {} 0 0 0 1", safe_id(parts.first().copied().unwrap_or("x")))),
            // jobFreeze.ts pauses with SIGSTOP itself here.
            "freeze" => say(&format!("froze {} -", safe_id(parts.first().copied().unwrap_or("x")))),
            "verify" if parts.len() == 2 => {
                let alive: Vec<String> = parts[1]
                    .split(',')
                    .filter_map(|i| i.split_once(':'))
                    .filter_map(|(p, c)| Some((p.parse::<u32>().ok()?, c.parse::<u64>().ok()?)))
                    .filter(|(p, c)| platform::alive(*p, *c))
                    .map(|(p, c)| format!("{p}:{c}"))
                    .collect();
                say(&format!("verified {} {}", safe_id(parts[0]), if alive.is_empty() { "-".into() } else { alive.join(",") }));
            }
            _ => say(&format!("error unknown command {}", clean(word, 40))),
        }
    }
}

/// Returns when Evani's main process has ended.
#[cfg(windows)]
fn watch_app(pid: u32) {
    use procown::win::{open_process, SYNCHRONIZE};
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    match open_process(pid, SYNCHRONIZE) {
        Some(h) => unsafe {
            WaitForSingleObject(h.raw(), INFINITE);
        },
        None => {
            while procown::win::start_time(pid).is_some() {
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn watch_app(pid: u32) {
    // kqueue NOTE_EXIT: told the moment Evani ends, however it ends.
    unsafe {
        let kq = libc::kqueue();
        if kq >= 0 {
            let mut ev: libc::kevent = std::mem::zeroed();
            ev.ident = pid as libc::uintptr_t;
            ev.filter = libc::EVFILT_PROC;
            ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
            ev.fflags = libc::NOTE_EXIT;
            if libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) >= 0 {
                let mut out: libc::kevent = std::mem::zeroed();
                while libc::kevent(kq, std::ptr::null(), 0, &mut out, 1, std::ptr::null()) < 0 {}
                libc::close(kq);
                return;
            }
            libc::close(kq);
        }
    }
    poll_app(pid)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn watch_app(pid: u32) {
    poll_app(pid)
}

#[cfg(unix)]
fn poll_app(pid: u32) {
    while unsafe { libc::kill(pid as i32, 0) } == 0 {
        std::thread::sleep(Duration::from_millis(500));
    }
}
