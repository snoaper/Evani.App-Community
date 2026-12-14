// Sessions: one provider CLI spawn each (E3), owned from before its first
// instruction by the launcher, stopped, paused and listed here. The CLI is
// started by Electron's Agent SDK (through evani-launch), not by this
// process: this side holds the session's job, watches it, and acts on it.

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use procown::admission::{self, Admission, Load};
use procown::manifest::{self, Manifest, ManifestSession, Proc};
use procown::platform;
use procown::policy::{DenyList, Step};
use procown::sessionlog::{now_ms, Entry, SessionLog};
use procown::stuck::{self, StuckInput};

use crate::{clean, say, Owner};

/// What Electron says about a session when it prepares it (never a token).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub name: String,
    pub provider: String,
    pub account: String,
    /// The project folder (the deny-list's "inside the project").
    pub project: String,
    pub project_id: String,
    pub bypass: bool,
    /// Orchestrator, worker, chat, assistant, App Studio, login…
    pub kind: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    /// Prepared; its CLI hasn't been seen yet.
    Starting,
    Running,
    Paused,
    Stopping,
    Stopped,
    /// Its CLI ended by itself (what it left may still run, for `close`).
    Exited,
}

impl State {
    pub fn word(self) -> &'static str {
        match self {
            State::Starting => "starting",
            State::Running => "running",
            State::Paused => "paused",
            State::Stopping => "stopping",
            State::Stopped => "stopped",
            State::Exited => "exited",
        }
    }
}

pub struct Sess {
    pub id: String,
    pub key: usize,
    pub meta: Meta,
    pub started_ms: u64,
    pub job_name: Option<String>,
    #[cfg(windows)]
    pub job: Option<procown::win::Job>,
    /// The CLI: the session job's earliest member (Windows), the launcher that
    /// became it (Unix).
    pub root: Mutex<Option<Proc>>,
    #[cfg(windows)]
    pub root_handle: Mutex<Option<Arc<procown::win::Handle>>>,
    pub launcher: Mutex<Option<Proc>>,
    pub state: Mutex<State>,
    pub exit_code: Mutex<Option<i32>>,
    pub ended_said: AtomicBool,
    pub last_output_ms: AtomicU64,
    pub waiting: AtomicBool,
    pub seen: Mutex<Vec<Proc>>,
    pub suspended: Mutex<HashSet<u32>>,
    /// `close` ran: whatever is still in the job is a dev server kept for a page you have open.
    pub closed: AtomicBool,
    pub log: SessionLog,
}

impl Sess {
    pub fn root_pid(&self) -> Option<u32> {
        self.root.lock().unwrap().as_ref().map(|p| p.pid)
    }
    pub fn state(&self) -> State {
        *self.state.lock().unwrap()
    }
}

/// 30 seconds in each platform's start-time unit (MCP servers start with the CLI).
#[cfg(windows)]
const START_30S: u64 = 300_000_000; // 100 ns
#[cfg(target_os = "macos")]
const START_30S: u64 = 30_000_000; // µs
#[cfg(all(unix, not(target_os = "macos")))]
const START_30S: u64 = 3_000; // clock ticks (100 a second)

impl Owner {
    pub fn find(&self, id: &str) -> Option<Arc<Sess>> {
        self.sessions.lock().unwrap().iter().rev().find(|s| s.id == id).cloned()
    }

    pub fn by_root(&self, root: u32) -> Option<Arc<Sess>> {
        self.sessions.lock().unwrap().iter().rev().find(|s| s.root_pid() == Some(root)).cloned()
    }

    fn new_sess(&self, id: &str, meta: Meta, key: usize, job_name: Option<String>, #[cfg(windows)] job: Option<procown::win::Job>) -> Arc<Sess> {
        Arc::new(Sess {
            id: id.to_string(),
            key,
            started_ms: now_ms(),
            job_name,
            #[cfg(windows)]
            job,
            root: Mutex::new(None),
            #[cfg(windows)]
            root_handle: Mutex::new(None),
            launcher: Mutex::new(None),
            state: Mutex::new(State::Starting),
            exit_code: Mutex::new(None),
            ended_said: AtomicBool::new(false),
            last_output_ms: AtomicU64::new(now_ms()),
            waiting: AtomicBool::new(false),
            seen: Mutex::new(Vec::new()),
            suspended: Mutex::new(HashSet::new()),
            closed: AtomicBool::new(false),
            log: SessionLog::open(&self.data.join("session-logs"), id),
            meta,
        })
    }

    /// `prepare <id> {meta}`: the session's job, before its CLI starts.
    pub fn prepare(self: &Arc<Self>, id: &str, body: &str) {
        let meta: Meta = serde_json::from_str(body).unwrap_or_default();
        if let Some(s) = self.find(id) {
            if !matches!(s.state(), State::Stopped | State::Exited) {
                say(&format!("prepared {id} {}", s.job_name.as_deref().unwrap_or("-")));
                return;
            }
        }
        let key = self.next_key.fetch_add(1, Ordering::Relaxed);
        #[cfg(windows)]
        let s = {
            use procown::win::{Job, KILL_ON_CLOSE};
            let name = procown::owner::session_job_name(self.app.pid, id);
            // No breakaway: nothing a session starts can leave it (E3).
            match Job::create_with(Some(&name), KILL_ON_CLOSE) {
                Ok((j, _)) => {
                    if let Some(p) = &self.port {
                        let _ = j.associate_port(p.raw(), key);
                    }
                    self.new_sess(id, meta, key, Some(name), Some(j))
                }
                Err(e) => {
                    say(&format!("warn couldn't make a job for session {id}: {e}"));
                    self.new_sess(id, meta, key, None, None)
                }
            }
        };
        #[cfg(unix)]
        let s = self.new_sess(id, meta, key, None);
        self.sessions.lock().unwrap().push(s.clone());
        say(&format!("prepared {id} {}", s.job_name.as_deref().unwrap_or("-")));
        // The launcher may have put the CLI in the job already (it makes the
        // job if it comes first): look now, the port only tells what follows.
        #[cfg(windows)]
        self.look(&s);
        self.save_manifest();
    }

    /// `started <id> <launcher pid>`: the SDK has spawned the launcher.
    pub fn started(self: &Arc<Self>, id: &str, launcher: u32) {
        let Some(s) = self.find(id) else { return };
        if launcher > 0 {
            if let Some(st) = platform::start_time(launcher) {
                *s.launcher.lock().unwrap() = Some(Proc { pid: launcher, start: st });
            }
        }
        #[cfg(windows)]
        self.look(&s);
        #[cfg(unix)]
        if launcher > 0 && s.root_pid().is_none() {
            // The launcher leads the session's process group and becomes the CLI (exec).
            if let Some(st) = platform::start_time(launcher) {
                self.set_root(&s, Proc { pid: launcher, start: st });
            }
        }
        self.save_manifest();
    }

    /// The CLI is known: say so once, and log the session's start.
    pub fn set_root(&self, s: &Arc<Sess>, root: Proc) {
        {
            let mut r = s.root.lock().unwrap();
            if r.is_some() {
                return;
            }
            *r = Some(root.clone());
        }
        {
            let mut st = s.state.lock().unwrap();
            if *st == State::Starting {
                *st = State::Running;
            }
        }
        self.record_seen(s, &[root.pid]);
        let program = platform_image(root.pid).unwrap_or_else(|| s.meta.provider.clone());
        s.log.write(Entry::Started { program: &program, args: &[], pid: root.pid, bypass: s.meta.bypass });
        say(&format!("root {} {} {}", s.id, root.pid, root.start));
        self.save_manifest();
    }

    pub fn root_running(&self, s: &Sess) -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;
            if let Some(h) = s.root_handle.lock().unwrap().as_ref() {
                return unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_TIMEOUT;
            }
        }
        s.root.lock().unwrap().as_ref().is_some_and(|r| platform::alive(r.pid, r.start))
    }

    /// The CLI ended (by itself or stopped): `ended <root> <left>`, once.
    pub fn on_root_exit(&self, s: &Arc<Sess>) {
        if s.ended_said.swap(true, Ordering::SeqCst) {
            return;
        }
        let code = self.root_exit_code(s);
        *s.exit_code.lock().unwrap() = code;
        {
            let mut st = s.state.lock().unwrap();
            if matches!(*st, State::Starting | State::Running | State::Paused) {
                *st = State::Exited;
            }
        }
        s.log.write(Entry::Exited { code });
        let left = self.members(s).len();
        if let Some(root) = s.root_pid() {
            say(&format!("ended {root} {left}"));
        }
        self.save_manifest();
    }

    fn root_exit_code(&self, s: &Sess) -> Option<i32> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Threading::GetExitCodeProcess;
            let h = s.root_handle.lock().unwrap().clone()?;
            let mut code = 0u32;
            if unsafe { GetExitCodeProcess(h.raw(), &mut code) } != 0 && code != 259 {
                return Some(code as i32);
            }
            None
        }
        #[cfg(unix)]
        {
            let _ = s;
            None
        }
    }

    /// The live processes of a session now.
    pub fn members(&self, s: &Sess) -> Vec<u32> {
        #[cfg(windows)]
        {
            s.job.as_ref().and_then(|j| j.pids().ok()).unwrap_or_default()
        }
        #[cfg(unix)]
        {
            let mut sys = self.sys.lock().unwrap();
            let t = procown::snapshot::take(&mut sys, true);
            let mut set: HashSet<u32> = HashSet::new();
            if let Some(root) = s.root.lock().unwrap().clone() {
                let g = root.pid;
                set.extend(t.procs.values().filter(|p| procown::unix::group_of(p.pid) == Some(g)).map(|p| p.pid));
                if platform::alive(root.pid, root.start) {
                    set.insert(root.pid);
                    set.extend(t.descendants(root.pid));
                }
            }
            set.extend(t.with_marker(procown::session::MARKER_ENV, &format!("{}:{}", self.app.pid, s.id)));
            for p in s.seen.lock().unwrap().iter() {
                if platform::alive(p.pid, p.start) {
                    set.insert(p.pid);
                }
            }
            let mut v: Vec<u32> = set.into_iter().filter(|p| *p != self.me && *p != self.app.pid && unsafe { libc::kill(*p as i32, 0) == 0 }).collect();
            v.sort();
            v
        }
    }

    /// Members now plus every process seen in it whose id and start time still match.
    fn leftovers(&self, s: &Sess) -> Vec<u32> {
        let mut set: HashSet<u32> = self.members(s).into_iter().collect();
        for p in s.seen.lock().unwrap().iter() {
            if platform::alive(p.pid, p.start) {
                set.insert(p.pid);
            }
        }
        set.remove(&self.me);
        set.remove(&self.app.pid);
        let mut v: Vec<u32> = set.into_iter().collect();
        v.sort();
        v
    }

    pub fn record_seen(&self, s: &Sess, pids: &[u32]) {
        let mut seen = s.seen.lock().unwrap();
        for &p in pids {
            if !seen.iter().any(|x| x.pid == p) {
                if let Some(st) = platform::start_time(p) {
                    seen.push(Proc { pid: p, start: st });
                }
            }
        }
        // Long sessions start many short commands: keep the list to what lives
        // (and the root), so the manifest stays small.
        if seen.len() > 512 {
            let root = s.root.lock().unwrap().clone();
            seen.retain(|p| Some(p) == root.as_ref() || platform::alive(p.pid, p.start));
        }
    }

    /// `stop <req> <id>`.
    pub fn stop_command(self: &Arc<Self>, req: &str, id: &str) {
        match self.find(id) {
            Some(s) => {
                let (ended, remaining, graceful) = self.stop_session(&s, "Stop", self.stop_grace);
                say(&format!("stopped {req} {id} {ended} {} {}", remaining.len(), graceful as u8));
            }
            None => say(&format!("stopped {req} {id} 0 0 1")),
        }
    }

    /// Stop (P4): its paused processes resumed, the CLI given the grace to end
    /// (Electron has closed its input), then the whole job ended, then every
    /// process it was seen with checked by id and start time until none is left.
    pub fn stop_session(&self, s: &Arc<Sess>, by: &str, grace: Duration) -> (usize, Vec<u32>, bool) {
        {
            let mut st = s.state.lock().unwrap();
            if *st == State::Stopped {
                return (0, vec![], true);
            }
            *st = State::Stopping;
        }
        let before = self.members(s);
        self.record_seen(s, &before);
        self.resume_inner(s);
        #[cfg(unix)]
        if let Some(r) = s.root_pid() {
            procown::unix::signal_group(r, libc::SIGTERM);
        }
        let deadline = Instant::now() + grace;
        while s.root_pid().is_some() && self.root_running(s) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let last = self.members(s);
        let graceful = !self.root_running(s) && last.iter().all(|p| is_console_host(*p));
        self.record_seen(s, &last);
        #[cfg(windows)]
        if let Some(j) = &s.job {
            let _ = j.terminate(1);
        }
        #[cfg(unix)]
        {
            if let Some(r) = s.root_pid() {
                procown::unix::signal_group(r, libc::SIGKILL);
            }
            for p in self.members(s) {
                unsafe { libc::kill(p as i32, libc::SIGKILL) };
            }
        }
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
        if s.root_pid().is_some() {
            self.on_root_exit(s);
        }
        *s.state.lock().unwrap() = State::Stopped;
        s.log.write(Entry::Stopped { by, ended: before.len(), remaining: remaining.len() });
        self.save_manifest();
        (before.len(), remaining, graceful)
    }

    /// Stop all (quit, window close, SIGINT/SIGTERM, Evani ending, the button):
    /// every session at once. Returns (sessions, processes still running).
    pub fn stop_all(&self, by: &str, grace: Duration) -> (usize, usize) {
        let list: Vec<Arc<Sess>> = self.sessions.lock().unwrap().iter().filter(|s| s.state() != State::Stopped).cloned().collect();
        let results: Vec<(usize, Vec<u32>, bool)> = std::thread::scope(|sc| {
            let hs: Vec<_> = list.iter().map(|s| sc.spawn(|| self.stop_session(s, by, grace))).collect();
            hs.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        (list.len(), results.iter().map(|r| r.1.len()).sum())
    }

    /// Pause (P6): every process of the session suspended, repeated until a
    /// pass finds nothing new.
    pub fn pause(&self, id: &str) -> usize {
        let Some(s) = self.find(id) else { return 0 };
        if !matches!(s.state(), State::Running | State::Starting) {
            return s.suspended.lock().unwrap().len();
        }
        let n;
        {
            let mut done = s.suspended.lock().unwrap();
            #[cfg(unix)]
            if let Some(r) = s.root_pid() {
                procown::unix::signal_group(r, libc::SIGSTOP);
            }
            for _ in 0..10 {
                let fresh: Vec<u32> = self.members(&s).into_iter().filter(|p| !done.contains(p)).collect();
                if fresh.is_empty() {
                    break;
                }
                for p in fresh {
                    if platform::suspend_pid(p) {
                        done.insert(p);
                    }
                }
            }
            n = done.len();
        }
        *s.state.lock().unwrap() = State::Paused;
        s.log.write(Entry::Paused { processes: n });
        n
    }

    pub fn resume(&self, id: &str) -> usize {
        let Some(s) = self.find(id) else { return 0 };
        let n = self.resume_inner(&s);
        let mut st = s.state.lock().unwrap();
        if *st == State::Paused {
            *st = if s.ended_said.load(Ordering::SeqCst) { State::Exited } else { State::Running };
            s.log.write(Entry::Resumed { processes: n });
        }
        n
    }

    fn resume_inner(&self, s: &Sess) -> usize {
        let list: Vec<u32> = s.suspended.lock().unwrap().drain().collect();
        #[cfg(unix)]
        if let Some(r) = s.root_pid() {
            procown::unix::signal_group(r, libc::SIGCONT);
        }
        list.iter().filter(|p| platform::resume_pid(**p)).count()
    }

    /// Sessions that count toward the ceiling: started or running, not paused or ended.
    pub fn active(&self) -> usize {
        self.sessions.lock().unwrap().iter().filter(|s| matches!(s.state(), State::Starting | State::Running)).count()
    }

    /// `admit <req> [{"gpuPct": n}]` (P7): may one more session start now?
    pub fn admit_command(&self, req: &str) {
        let load = admission::sample_load(&mut self.sys.lock().unwrap());
        let a = admission::admit(Load { gpu_pct: None, ..load }, self.active(), self.limits);
        match a {
            Admission::Start => say(&format!("admit {req} start")),
            Admission::Wait { reason } => say(&format!("admit {req} wait {}", clean(&reason, 300))),
        }
    }

    /// `sessions <req> {id: {lastOutputMs, waiting}}`: Electron's view of each
    /// session's output in, the list's rows (with "possibly stuck") out.
    pub fn sessions_command(&self, req: &str, body: &str) {
        let facts: HashMap<String, Value> = serde_json::from_str(body).unwrap_or_default();
        let list: Vec<Arc<Sess>> = self.sessions.lock().unwrap().clone();
        let usage = self.usage();
        let mut views = Vec::new();
        for s in &list {
            if let Some(f) = facts.get(&s.id) {
                if let Some(t) = f.get("lastOutputMs").and_then(Value::as_u64) {
                    s.last_output_ms.fetch_max(t, Ordering::Relaxed);
                }
                if let Some(w) = f.get("waiting").and_then(Value::as_bool) {
                    s.waiting.store(w, Ordering::Relaxed);
                }
            }
            views.push(self.view(s, &usage));
        }
        say(&format!("sessions {req} {}", Value::Array(views)));
    }

    fn view(&self, s: &Arc<Sess>, usage: &HashMap<u32, (u64, u64)>) -> Value {
        let members = self.members(s);
        let state = s.state();
        let root = s.root.lock().unwrap().clone();
        let root_running = root.is_some() && self.root_running(s);
        let last = s.last_output_ms.load(Ordering::Relaxed);
        let waiting = s.waiting.load(Ordering::Relaxed);
        // A program of its own still running: not the CLI, not Windows' console
        // host, not what started with it (its MCP servers).
        let children = members
            .iter()
            .filter(|p| Some(**p) != root.as_ref().map(|r| r.pid) && !is_console_host(**p))
            .filter(|p| match (&root, platform::start_time(**p)) {
                (Some(r), Some(st)) => st > r.start + START_30S,
                _ => true,
            })
            .count();
        let stuck = state == State::Running
            && stuck::possibly_stuck(&StuckInput { now_ms: now_ms(), last_output_ms: last, waiting_for_input: waiting, paused: false, running_children: children, root_running }, self.quiet_ms);
        let (mem, cpu) = members.iter().filter_map(|p| usage.get(p)).fold((0u64, 0u64), |a, u| (a.0 + u.0, a.1 + u.1));
        json!({
            "id": s.id,
            "name": s.meta.name,
            "provider": s.meta.provider,
            "account": s.meta.account,
            "project": s.meta.project,
            "projectId": s.meta.project_id,
            "kind": s.meta.kind,
            "bypass": s.meta.bypass,
            "pid": root.as_ref().map(|r| r.pid),
            "launcher": s.launcher.lock().unwrap().as_ref().map(|r| r.pid),
            "job": s.job_name,
            "state": state.word(),
            "startedMs": s.started_ms,
            "lastOutputMs": last,
            "waiting": waiting,
            "possiblyStuck": stuck,
            "processes": members.len(),
            "children": children,
            "mem": mem,
            "cpu": cpu,
            "exitCode": *s.exit_code.lock().unwrap(),
            "kept": s.closed.load(Ordering::Relaxed) && !members.is_empty(),
        })
    }

    /// Memory (bytes) and CPU (thousandths of a core) of every process now.
    fn usage(&self) -> HashMap<u32, (u64, u64)> {
        #[cfg(windows)]
        {
            self.usage_now()
        }
        #[cfg(unix)]
        {
            let mut sys = self.sys.lock().unwrap();
            let t = procown::snapshot::take(&mut sys, false);
            t.procs.values().map(|p| (p.pid, (p.mem_bytes, (p.cpu_pct * 10.0) as u64))).collect()
        }
    }

    /// `check <req> <id> {kind, text|path, project}` (P9): the deny-list's
    /// decision on one step, written to the session's log (P10).
    pub fn check_command(&self, req: &str, id: &str, body: &str) {
        let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        let kind = v.get("kind").and_then(Value::as_str).unwrap_or("command");
        let text = v.get("text").and_then(Value::as_str).unwrap_or("");
        let path_s = v.get("path").and_then(Value::as_str).unwrap_or("");
        let s = self.find(id);
        let project = v.get("project").and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_string).or_else(|| s.as_ref().map(|s| s.meta.project.clone())).unwrap_or_default();
        let path = Path::new(path_s);
        let step = match kind {
            "read" => Step::Read { path },
            "write" | "edit" => Step::Write { path },
            "delete" => Step::Delete { path },
            _ => Step::Command { text },
        };
        let d = self.policy.read().unwrap().evaluate(step, Path::new(&project));
        if let Some(s) = &s {
            let action = format!("{:?}", d.action).to_lowercase();
            match step {
                Step::Command { text } => s.log.write(Entry::Command { text, decision: &action }),
                Step::Read { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "read", decision: &action }),
                Step::Write { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "write", decision: &action }),
                Step::Delete { path } => s.log.write(Entry::FileChange { path: &path.to_string_lossy(), change: "delete", decision: &action }),
            }
        }
        say(&format!("checked {req} {}", serde_json::to_string(&d).unwrap_or_else(|_| "{}".into())));
    }

    pub fn deny_list_json(&self) -> String {
        serde_json::to_string(self.policy.read().unwrap().rules()).unwrap_or_else(|_| "[]".into())
    }

    /// `set-deny-list <req> [rules]`: replaced, saved beside the manifest.
    pub fn set_deny_list(&self, req: &str, body: &str) {
        match DenyList::from_json(body) {
            Ok(d) => {
                let file = self.data.join("deny-list.json");
                let tmp = file.with_extension("json.tmp");
                if let Err(e) = std::fs::write(&tmp, d.to_json()).and_then(|_| std::fs::rename(&tmp, &file)) {
                    say(&format!("deny-list-error {req} {}", clean(&e.to_string(), 200)));
                    return;
                }
                *self.policy.write().unwrap() = d;
                say(&format!("deny-list {req} {}", self.deny_list_json()));
            }
            Err(e) => say(&format!("deny-list-error {req} {}", clean(&e, 300))),
        }
    }

    /// `log <req> <id>`: where the session's log is (it outlives the session).
    pub fn log_command(&self, req: &str, id: &str) {
        let p = SessionLog::open(&self.data.join("session-logs"), id).path().to_path_buf();
        say(&format!("log {req} {}", if p.exists() { p.to_string_lossy().to_string() } else { "-".into() }));
    }

    /// Every 2 s: members the port didn't report, CLIs that ended, sessions
    /// that are over (ended and empty) let go.
    pub fn pass(self: &Arc<Self>) {
        let list: Vec<Arc<Sess>> = self.sessions.lock().unwrap().clone();
        for s in &list {
            #[cfg(windows)]
            self.look(s);
            #[cfg(unix)]
            {
                let m = self.members(s);
                self.record_seen(s, &m);
            }
            if s.root_pid().is_some() && !s.ended_said.load(Ordering::SeqCst) && !matches!(s.state(), State::Stopping | State::Stopped) && !self.root_running(s) {
                self.on_root_exit(s);
            }
        }
        #[cfg(windows)]
        self.reap_gone();
        // Over: ended (or stopped) with nothing left; or prepared and never started.
        let now = now_ms();
        let mut gone_any = false;
        {
            let mut all = self.sessions.lock().unwrap();
            all.retain(|s| {
                let st = s.state();
                let empty = || self.members(s).is_empty();
                let over = match st {
                    State::Stopped => empty(),
                    State::Exited => s.ended_said.load(Ordering::SeqCst) && empty(),
                    State::Starting => s.root_pid().is_none() && now.saturating_sub(s.started_ms) > 120_000 && empty(),
                    _ => false,
                };
                if over {
                    gone_any = true;
                }
                !over
            });
        }
        if gone_any {
            self.save_manifest();
        }
    }

    /// The session manifest (P11): what the next start reaps if this run crashes.
    pub fn save_manifest(&self) {
        let list: Vec<Arc<Sess>> = self.sessions.lock().unwrap().clone();
        let sessions = list
            .iter()
            .filter(|s| s.state() != State::Stopped)
            .map(|s| {
                let root = s.root.lock().unwrap().clone().or_else(|| s.launcher.lock().unwrap().clone()).unwrap_or_default();
                ManifestSession {
                    id: s.id.clone(),
                    name: s.meta.name.clone(),
                    provider: s.meta.provider.clone(),
                    account: s.meta.account.clone(),
                    project: s.meta.project.clone(),
                    bypass: s.meta.bypass,
                    #[cfg(unix)]
                    group: s.root_pid(),
                    #[cfg(windows)]
                    group: None,
                    job: s.job_name.clone(),
                    started_ms: s.started_ms,
                    seen: s.seen.lock().unwrap().clone(),
                    root,
                }
            })
            .collect();
        let _ = manifest::save(&self.data.join("sessions.json"), &Manifest { app: self.app.clone(), saved_ms: now_ms(), sessions });
    }

    /// The owner restarted while the same Evani runs: its sessions are taken
    /// back (their jobs are still held by Evani and the launchers).
    pub fn readopt(self: &Arc<Self>, m: &Manifest) {
        for ms in &m.sessions {
            let meta = Meta { name: ms.name.clone(), provider: ms.provider.clone(), account: ms.account.clone(), project: ms.project.clone(), bypass: ms.bypass, ..Default::default() };
            let key = self.next_key.fetch_add(1, Ordering::Relaxed);
            #[cfg(windows)]
            let s = {
                let job = ms.job.as_deref().and_then(|n| procown::win::Job::open(n).ok());
                if let (Some(j), Some(p)) = (&job, &self.port) {
                    // Fails if the old owner's port is still tied to it: the 2 s pass covers that.
                    let _ = j.associate_port(p.raw(), key);
                }
                self.new_sess(&ms.id, meta, key, ms.job.clone(), job)
            };
            #[cfg(unix)]
            let s = self.new_sess(&ms.id, meta, key, None);
            *s.seen.lock().unwrap() = ms.seen.clone();
            if ms.root.pid != 0 {
                *s.root.lock().unwrap() = Some(ms.root.clone());
                #[cfg(windows)]
                {
                    use procown::win::{open_process, SYNCHRONIZE};
                    use windows_sys::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION;
                    if platform::alive(ms.root.pid, ms.root.start) {
                        *s.root_handle.lock().unwrap() = open_process(ms.root.pid, SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION).map(Arc::new);
                    }
                }
                let alive = platform::alive(ms.root.pid, ms.root.start);
                *s.state.lock().unwrap() = if alive { State::Running } else { State::Exited };
                s.ended_said.store(!alive, Ordering::SeqCst);
            }
            self.sessions.lock().unwrap().push(s);
        }
    }
}

#[cfg(windows)]
fn is_console_host(pid: u32) -> bool {
    procown::win::is_console_host(pid)
}

#[cfg(unix)]
fn is_console_host(_pid: u32) -> bool {
    false
}

#[cfg(windows)]
fn platform_image(pid: u32) -> Option<String> {
    procown::win::image_path(pid)
}

#[cfg(unix)]
fn platform_image(_pid: u32) -> Option<String> {
    None
}
