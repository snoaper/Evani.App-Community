// Sessions: each provider CLI (Claude Code, Codex) runs as one session that
// owns everything it starts.
//
//   start      the program is spawned directly (no shell; arguments as an
//              array), in its own job (Windows: started suspended, put in the
//              job, resumed) or process group (Unix). Admission first: under
//              the load budget and the ceiling of 12, or it waits.
//   stop       stdin is closed (Claude Code and Codex end on it), the group is
//              asked to end (Unix SIGTERM), a grace period, then the whole job
//              or group is ended; then it is checked that nothing remains.
//   pause      every process of the session is suspended; resume undoes it.
//   stop_all   one Stop for every session at once (quit, window close,
//              SIGINT/SIGTERM, the Stop all button).
// Never automatic: no session is ever stopped for being idle, waiting for
// you, or "possibly stuck" (that is only a flag beside its Stop button).
// Long sessions run as long as they like.

use serde::Serialize;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use sysinfo::System;

use crate::admission::{self, Admission, Limits};
use crate::manifest::{self, Manifest, ManifestSession, Proc, ReapReport};
use crate::platform;
use crate::policy::{Decision, DenyList, Step};
use crate::sessionlog::{now_ms, Entry, SessionLog};
use crate::snapshot;
use crate::stuck::{self, StuckInput};

/// The environment marker a session's processes inherit on Unix, so the
/// descendant sweep finds ones that left the process group (setsid).
pub const MARKER_ENV: &str = "EVANI_SESSION_OWNER";

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    pub limits: Limits,
    pub quiet_ms: u64,
    pub stop_grace: Duration,
    /// Windows: no console window for console programs (Node's windowsHide).
    pub hide_console: bool,
    /// Unix: add MARKER_ENV to sessions' environments.
    pub marker: bool,
}

impl Config {
    pub fn new(data_dir: impl Into<PathBuf>) -> Config {
        Config { data_dir: data_dir.into(), limits: Limits::default(), quiet_ms: stuck::DEFAULT_QUIET_MS, stop_grace: Duration::from_secs(3), hide_console: true, marker: cfg!(unix) }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SessionSpec {
    pub id: String,
    pub name: String,
    /// "claude", "codex" (or "test").
    pub provider: String,
    /// The account the provider is signed in with, as the app names it (never a token).
    pub account: String,
    pub project_dir: PathBuf,
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Added to the inherited environment (nothing is removed).
    pub env: Vec<(String, String)>,
    /// The project's Bypass permissions choice, shown on the session.
    pub bypass: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Running,
    Paused,
    Stopping,
    Stopped,
    Exited,
}

#[derive(Clone, Debug, Serialize)]
pub struct SessionView {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub account: String,
    pub project: String,
    pub bypass: bool,
    pub pid: u32,
    pub state: State,
    pub started_ms: u64,
    pub last_output_ms: u64,
    pub waiting_for_input: bool,
    pub possibly_stuck: bool,
    pub processes: usize,
    pub exit_code: Option<i32>,
}

/// One row of the processes list.
#[derive(Clone, Debug, Serialize)]
pub struct ProcRow {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    pub provider: String,
    pub account: String,
    pub session: String,
    pub session_id: String,
    pub cpu_pct: f32,
    pub mem_bytes: u64,
    pub status: String,
    pub started_ms: u64,
    pub bypass: bool,
    pub root: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct StopReport {
    pub id: String,
    pub ended: usize,
    pub remaining: Vec<u32>,
    pub graceful: bool,
}

#[derive(Debug)]
pub enum StartError {
    Wait(String),
    Duplicate,
    Spawn(std::io::Error),
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartError::Wait(r) => write!(f, "waiting: {r}"),
            StartError::Duplicate => write!(f, "a session with this id is running"),
            StartError::Spawn(e) => write!(f, "couldn't start: {e}"),
        }
    }
}

pub type OutputFn = Arc<dyn Fn(&str, bool, &str) + Send + Sync>;

struct Session {
    spec: SessionSpec,
    pid: u32,
    start: u64,
    started_ms: u64,
    #[cfg(windows)]
    job: crate::win::Job,
    #[cfg(unix)]
    pgid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    state: Mutex<State>,
    exit_code: Mutex<Option<i32>>,
    root_done: AtomicBool,
    last_output_ms: AtomicU64,
    waiting: AtomicBool,
    seen: Mutex<Vec<Proc>>,
    suspended: Mutex<HashSet<u32>>,
    log: SessionLog,
}

pub struct SessionManager {
    cfg: Config,
    sessions: Mutex<Vec<Arc<Session>>>,
    sys: Mutex<System>,
    manifest_path: PathBuf,
    on_output: RwLock<Option<OutputFn>>,
    policy: RwLock<DenyList>,
    app: Proc,
    /// What the launch-time reaper ended from the previous run.
    pub reaped: ReapReport,
}

impl SessionManager {
    /// Reaps what a previous run left (by its manifest), then starts a new one.
    pub fn new(cfg: Config) -> Arc<SessionManager> {
        let manifest_path = cfg.data_dir.join("sessions.json");
        let reaped = manifest::load(&manifest_path).map(|m| manifest::reap(&m)).unwrap_or_default();
        let me = std::process::id();
        let app = Proc { pid: me, start: platform::start_time(me).unwrap_or(0) };
        let policy = std::fs::read_to_string(cfg.data_dir.join("deny-list.json")).ok().and_then(|s| DenyList::from_json(&s).ok()).unwrap_or_else(DenyList::defaults);
        let m = Arc::new(SessionManager { cfg, sessions: Mutex::new(Vec::new()), sys: Mutex::new(System::new()), manifest_path, on_output: RwLock::new(None), policy: RwLock::new(policy), app, reaped });
        if !m.reaped.previous_app_still_running {
            m.save_manifest();
        }
        m
    }

    pub fn config(&self) -> &Config {
        &self.cfg
    }

    pub fn on_output(&self, f: OutputFn) {
        *self.on_output.write().unwrap() = Some(f);
    }

    fn find(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().iter().rev().find(|s| s.spec.id == id).cloned()
    }

    fn active(&self) -> usize {
        self.sessions.lock().unwrap().iter().filter(|s| *s.state.lock().unwrap() == State::Running).count()
    }

    pub fn admission(&self) -> Admission {
        let active = self.active();
        if self.cfg.limits.budget_pct >= 100.0 {
            return admission::admit(admission::Load { cpu_pct: 0.0, ram_pct: 0.0, gpu_pct: None }, active, self.cfg.limits);
        }
        let load = admission::sample_load(&mut self.sys.lock().unwrap());
        admission::admit(load, active, self.cfg.limits)
    }

    pub fn start(self: &Arc<Self>, spec: SessionSpec) -> Result<SessionView, StartError> {
        if let Some(s) = self.find(&spec.id) {
            if matches!(*s.state.lock().unwrap(), State::Running | State::Paused | State::Stopping) {
                return Err(StartError::Duplicate);
            }
        }
        if let Admission::Wait { reason } = self.admission() {
            return Err(StartError::Wait(reason));
        }
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args).current_dir(&spec.project_dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        if self.cfg.marker {
            cmd.env(MARKER_ENV, format!("{}:{}", self.app.pid, spec.id));
        }

        #[cfg(windows)]
        let (mut child, job) = {
            let job = crate::win::Job::create(Some(&crate::owner::session_job_name(self.app.pid, &spec.id)), true, false).map_err(StartError::Spawn)?;
            let child = crate::win::spawn_into_job(&job, &mut cmd, self.cfg.hide_console).map_err(StartError::Spawn)?;
            (child, job)
        };
        #[cfg(unix)]
        let mut child = crate::unix::spawn_in_group(&mut cmd).map_err(StartError::Spawn)?;

        let pid = child.id();
        let start = platform::start_time(pid).unwrap_or(0);
        let log = SessionLog::open(&self.cfg.data_dir.join("session-logs"), &spec.id);
        log.write(Entry::Started { program: &spec.program.to_string_lossy(), args: &spec.args, pid, bypass: spec.bypass });
        let s = Arc::new(Session {
            pid,
            start,
            started_ms: now_ms(),
            #[cfg(windows)]
            job,
            #[cfg(unix)]
            pgid: pid,
            stdin: Mutex::new(child.stdin.take()),
            state: Mutex::new(State::Running),
            exit_code: Mutex::new(None),
            root_done: AtomicBool::new(false),
            last_output_ms: AtomicU64::new(now_ms()),
            waiting: AtomicBool::new(false),
            seen: Mutex::new(vec![Proc { pid, start }]),
            suspended: Mutex::new(HashSet::new()),
            log,
            spec,
        });
        for (stream, is_err) in [(child.stdout.take().map(|x| Box::new(x) as Box<dyn Read + Send>), false), (child.stderr.take().map(|x| Box::new(x) as Box<dyn Read + Send>), true)] {
            let Some(stream) = stream else { continue };
            let s2 = s.clone();
            let m2 = Arc::downgrade(self);
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines() {
                    let Ok(line) = line else { break };
                    s2.last_output_ms.store(now_ms(), Ordering::Relaxed);
                    if let Some(m) = m2.upgrade() {
                        if let Some(f) = m.on_output.read().unwrap().as_ref() {
                            f(&s2.spec.id, is_err, &line);
                        }
                    }
                }
            });
        }
        {
            let s2 = s.clone();
            let m2 = Arc::downgrade(self);
            std::thread::spawn(move || {
                let code = child.wait().ok().and_then(|st| st.code());
                *s2.exit_code.lock().unwrap() = code;
                s2.root_done.store(true, Ordering::SeqCst);
                {
                    let mut st = s2.state.lock().unwrap();
                    if matches!(*st, State::Running | State::Paused) {
                        *st = State::Exited;
                    }
                }
                s2.log.write(Entry::Exited { code });
                if let Some(m) = m2.upgrade() {
                    m.save_manifest();
                }
            });
        }
        self.sessions.lock().unwrap().push(s.clone());
        self.save_manifest();
        Ok(self.view(&s, None))
    }

    /// Writes to a session's stdin (the CLI's stream-json input).
    pub fn write_stdin(&self, id: &str, data: &[u8]) -> std::io::Result<()> {
        let s = self.find(id).ok_or_else(|| std::io::Error::other("no such session"))?;
        let mut g = s.stdin.lock().unwrap();
        let w = g.as_mut().ok_or_else(|| std::io::Error::other("stdin closed"))?;
        w.write_all(data)?;
        w.flush()
    }

    pub fn set_waiting(&self, id: &str, waiting: bool) {
        if let Some(s) = self.find(id) {
            s.waiting.store(waiting, Ordering::Relaxed);
        }
    }

    /// The live processes of a session now.
    fn members(&self, s: &Session) -> Vec<u32> {
        #[cfg(windows)]
        {
            let _ = self;
            s.job.pids().unwrap_or_default()
        }
        #[cfg(unix)]
        {
            let mut sys = self.sys.lock().unwrap();
            let t = snapshot::take(&mut sys, self.cfg.marker);
            let mut set: HashSet<u32> = t.procs.values().filter(|p| crate::unix::group_of(p.pid) == Some(s.pgid)).map(|p| p.pid).collect();
            if !s.root_done.load(Ordering::SeqCst) {
                set.insert(s.pid);
                set.extend(t.descendants(s.pid));
            }
            if self.cfg.marker {
                set.extend(t.with_marker(MARKER_ENV, &format!("{}:{}", self.app.pid, s.spec.id)));
            }
            for p in s.seen.lock().unwrap().iter() {
                if platform::alive(p.pid, p.start) {
                    set.insert(p.pid);
                }
            }
            let mut v: Vec<u32> = set.into_iter().filter(|p| unsafe { libc::kill(*p as i32, 0) == 0 }).collect();
            v.sort();
            v
        }
    }

    /// What is still running of a session: its members now, plus every process
    /// it was seen with whose id and start time still match.
    fn leftovers(&self, s: &Session) -> Vec<u32> {
        let mut set: HashSet<u32> = self.members(s).into_iter().collect();
        for p in s.seen.lock().unwrap().iter() {
            if platform::alive(p.pid, p.start) {
                set.insert(p.pid);
            }
        }
        let mut v: Vec<u32> = set.into_iter().collect();
        v.sort();
        v
    }

    /// Notes every member with its start time (the Unix sweep's memory; the
    /// manifest keeps it for the next launch).
    fn record_seen(&self, s: &Session, pids: &[u32]) {
        let mut seen = s.seen.lock().unwrap();
        for &p in pids {
            if !seen.iter().any(|x| x.pid == p) {
                if let Some(st) = platform::start_time(p) {
                    seen.push(Proc { pid: p, start: st });
                }
            }
        }
    }

    pub fn stop(&self, id: &str, by: &str) -> Option<StopReport> {
        let s = self.find(id)?;
        Some(self.stop_session(&s, by))
    }

    fn stop_session(&self, s: &Session, by: &str) -> StopReport {
        {
            let mut st = s.state.lock().unwrap();
            if *st == State::Stopped {
                return StopReport { id: s.spec.id.clone(), ended: 0, remaining: vec![], graceful: true };
            }
            *st = State::Stopping;
        }
        let before = self.members(s);
        self.record_seen(s, &before);
        // Paused processes can't end by themselves: let them run for the stop.
        self.resume_inner(s);
        drop(s.stdin.lock().unwrap().take());
        #[cfg(unix)]
        crate::unix::signal_group(s.pgid, libc::SIGTERM);
        let deadline = Instant::now() + self.cfg.stop_grace;
        while !s.root_done.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let last = self.members(s);
        let graceful = s.root_done.load(Ordering::SeqCst) && last.is_empty();
        // Start times of everything about to be ended: ending is asynchronous
        // (a process leaves its job's list before it has fully ended), so the
        // check below waits on each one by id and start time.
        self.record_seen(s, &last);
        #[cfg(windows)]
        let _ = s.job.terminate(1);
        #[cfg(unix)]
        {
            crate::unix::signal_group(s.pgid, libc::SIGKILL);
            for p in self.members(s) {
                unsafe { libc::kill(p as i32, libc::SIGKILL) };
            }
        }
        // Nothing may remain: check, ending stragglers by id and start time.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut remaining = self.leftovers(s);
        while !remaining.is_empty() && Instant::now() < deadline {
            for p in &remaining {
                if let Some(st) = platform::start_time(*p) {
                    platform::kill_exact(*p, st);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
            remaining = self.leftovers(s);
        }
        *s.state.lock().unwrap() = State::Stopped;
        s.log.write(Entry::Stopped { by, ended: before.len(), remaining: remaining.len() });
        self.save_manifest();
        StopReport { id: s.spec.id.clone(), ended: before.len(), remaining, graceful }
    }

    /// One Stop for every session that is still running, all at once.
    pub fn stop_all(&self, by: &str) -> Vec<StopReport> {
        let list: Vec<Arc<Session>> = self.sessions.lock().unwrap().iter().filter(|s| *s.state.lock().unwrap() != State::Stopped).cloned().collect();
        std::thread::scope(|sc| {
            let hs: Vec<_> = list.iter().map(|s| sc.spawn(|| self.stop_session(s, by))).collect();
            hs.into_iter().filter_map(|h| h.join().ok()).collect()
        })
    }

    pub fn pause(&self, id: &str) -> Option<usize> {
        let s = self.find(id)?;
        if *s.state.lock().unwrap() != State::Running {
            return Some(0);
        }
        let n;
        #[cfg(windows)]
        {
            // Suspend until a pass finds nothing new (a process started during the pass).
            let mut done = s.suspended.lock().unwrap();
            for _ in 0..10 {
                let fresh: Vec<u32> = s.job.pids().unwrap_or_default().into_iter().filter(|p| !done.contains(p)).collect();
                if fresh.is_empty() {
                    break;
                }
                for p in fresh {
                    if crate::win::suspend_pid(p) {
                        done.insert(p);
                    }
                }
            }
            n = done.len();
        }
        #[cfg(unix)]
        {
            let members = self.members(&s);
            self.record_seen(&s, &members);
            crate::unix::signal_group(s.pgid, libc::SIGSTOP);
            let mut done = s.suspended.lock().unwrap();
            for p in members {
                crate::unix::suspend_pid(p);
                done.insert(p);
            }
            n = done.len();
        }
        *s.state.lock().unwrap() = State::Paused;
        s.log.write(Entry::Paused { processes: n });
        Some(n)
    }

    pub fn resume(&self, id: &str) -> Option<usize> {
        let s = self.find(id)?;
        let n = self.resume_inner(&s);
        let mut st = s.state.lock().unwrap();
        if *st == State::Paused {
            *st = if s.root_done.load(Ordering::SeqCst) { State::Exited } else { State::Running };
            s.log.write(Entry::Resumed { processes: n });
        }
        Some(n)
    }

    fn resume_inner(&self, s: &Session) -> usize {
        let list: Vec<u32> = s.suspended.lock().unwrap().drain().collect();
        #[cfg(unix)]
        crate::unix::signal_group(s.pgid, libc::SIGCONT);
        list.iter().filter(|p| platform::resume_pid(**p)).count()
    }

    /// The deny-list's decision on one step of a session, written to its log.
    pub fn check_step(&self, id: &str, step: Step) -> Decision {
        let Some(s) = self.find(id) else {
            return self.policy.read().unwrap().evaluate(step, Path::new(""));
        };
        let d = self.policy.read().unwrap().evaluate(step, &s.spec.project_dir);
        let action = format!("{:?}", d.action).to_lowercase();
        match step {
            Step::Command { text } => s.log.write(Entry::Command { text, decision: &action }),
            Step::Read { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "read", decision: &action }),
            Step::Write { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "write", decision: &action }),
            Step::Delete { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "delete", decision: &action }),
        }
        d
    }

    pub fn deny_list_json(&self) -> String {
        self.policy.read().unwrap().to_json()
    }

    /// Replaces the deny-list (the owner's edit), saved beside the manifest.
    pub fn set_deny_list(&self, json: &str) -> Result<(), String> {
        let d = DenyList::from_json(json)?;
        std::fs::create_dir_all(&self.cfg.data_dir).map_err(|e| e.to_string())?;
        std::fs::write(self.cfg.data_dir.join("deny-list.json"), d.to_json()).map_err(|e| e.to_string())?;
        *self.policy.write().unwrap() = d;
        Ok(())
    }

    pub fn log_path(&self, id: &str) -> Option<PathBuf> {
        self.find(id).map(|s| s.log.path().to_path_buf())
    }

    fn view(&self, s: &Session, members: Option<&[u32]>) -> SessionView {
        let owned;
        let members = match members {
            Some(m) => m,
            None => {
                owned = self.members(s);
                &owned
            }
        };
        let state = *s.state.lock().unwrap();
        let root_running = !s.root_done.load(Ordering::SeqCst);
        let last = s.last_output_ms.load(Ordering::Relaxed);
        let waiting = s.waiting.load(Ordering::Relaxed);
        // Windows gives every console program a hidden console host
        // (conhost.exe) in the same job: that's not a program of the session's.
        #[cfg(windows)]
        let children = members.iter().filter(|p| **p != s.pid && !crate::win::is_console_host(**p)).count();
        #[cfg(unix)]
        let children = members.iter().filter(|p| **p != s.pid).count();
        SessionView {
            id: s.spec.id.clone(),
            name: s.spec.name.clone(),
            provider: s.spec.provider.clone(),
            account: s.spec.account.clone(),
            project: s.spec.project_dir.to_string_lossy().to_string(),
            bypass: s.spec.bypass,
            pid: s.pid,
            state,
            started_ms: s.started_ms,
            last_output_ms: last,
            waiting_for_input: waiting,
            possibly_stuck: state == State::Running
                && stuck::possibly_stuck(&StuckInput { now_ms: now_ms(), last_output_ms: last, waiting_for_input: waiting, paused: false, running_children: children, root_running }, self.cfg.quiet_ms),
            processes: members.len(),
            exit_code: *s.exit_code.lock().unwrap(),
        }
    }

    pub fn list(&self) -> Vec<SessionView> {
        let list: Vec<Arc<Session>> = self.sessions.lock().unwrap().clone();
        list.iter().map(|s| self.view(s, None)).collect()
    }

    /// The processes list: every process of every session, with its session's
    /// provider, account and name.
    pub fn processes(&self) -> Vec<ProcRow> {
        let list: Vec<Arc<Session>> = self.sessions.lock().unwrap().clone();
        let per: Vec<(Arc<Session>, Vec<u32>)> = list.into_iter().map(|s| {
            let m = self.members(&s);
            (s, m)
        }).collect();
        let table = snapshot::take(&mut self.sys.lock().unwrap(), false);
        let mut rows = Vec::new();
        for (s, members) in per {
            self.record_seen(&s, &members);
            let state = *s.state.lock().unwrap();
            for pid in members {
                let Some(p) = table.procs.get(&pid) else { continue };
                rows.push(ProcRow {
                    pid,
                    parent: p.parent,
                    name: p.name.clone(),
                    provider: s.spec.provider.clone(),
                    account: s.spec.account.clone(),
                    session: s.spec.name.clone(),
                    session_id: s.spec.id.clone(),
                    cpu_pct: p.cpu_pct,
                    mem_bytes: p.mem_bytes,
                    status: if state == State::Paused { "paused".into() } else { p.status.to_lowercase() },
                    started_ms: p.started_s * 1000,
                    bypass: s.spec.bypass,
                    root: pid == s.pid,
                });
            }
        }
        self.save_manifest();
        rows
    }

    fn save_manifest(&self) {
        let list: Vec<Arc<Session>> = self.sessions.lock().unwrap().clone();
        let sessions = list
            .iter()
            .filter(|s| *s.state.lock().unwrap() != State::Stopped)
            .map(|s| ManifestSession {
                id: s.spec.id.clone(),
                name: s.spec.name.clone(),
                provider: s.spec.provider.clone(),
                account: s.spec.account.clone(),
                project: s.spec.project_dir.to_string_lossy().to_string(),
                bypass: s.spec.bypass,
                root: Proc { pid: s.pid, start: s.start },
                #[cfg(unix)]
                group: Some(s.pgid),
                #[cfg(windows)]
                group: None,
                #[cfg(windows)]
                job: s.job.name.clone(),
                #[cfg(unix)]
                job: None,
                started_ms: s.started_ms,
                seen: s.seen.lock().unwrap().clone(),
            })
            .collect();
        let _ = manifest::save(&self.manifest_path, &Manifest { app: self.app.clone(), saved_ms: now_ms(), sessions });
    }
}
