// evani-owner, driven the way today's Electron app drives it (DECISIONS.md
// Stage 1b, E6): its lines in and out, each dummy "CLI" started through
// evani-launch as the Agent SDK starts claude, a stand-in process as Evani.
// Windows only (the owner's jobs); the Mac side is compile-checked.

use super::*;
use procown::win::{pid_in_job, Job};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Child, ChildStdin};
use std::sync::mpsc::{channel, Receiver};

/// A stand-in for Electron's main process (the owner's `--app`). Ended when
/// the test ends, pass or fail: the app job then closes and takes the test's
/// trees with it, so a failed test leaves nothing running.
struct App(Child);
impl App {
    fn kill(&mut self) -> std::io::Result<()> {
        self.0.kill()
    }
    fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.0.wait()
    }
}
impl Drop for App {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn stand_in_app(dir: &Path) -> (App, u32) {
    let c = Command::new(fixture()).args(tree_args(0, 0, dir, &["--quiet"])).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let pid = c.id();
    (App(c), pid)
}

struct Owner {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<String>,
    lines: Vec<String>,
    n: usize,
}

impl Owner {
    fn start(app: u32, data: &Path) -> Owner {
        Owner::start_env(app, data, &[])
    }

    fn start_env(app: u32, data: &Path, env: &[(&str, &str)]) -> Owner {
        let mut child = Command::new(env!("CARGO_BIN_EXE_evani-owner"))
            .envs(env.iter().copied())
            .args(["--app", &app.to_string(), "--data"])
            .arg(data)
            .args(["--scan-ms", "0", "--grace-ms", "800"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let out = child.stdout.take().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for l in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
        let mut o = Owner { child, stdin, rx, lines: vec![], n: 0 };
        o.expect("ready", |l| l.starts_with("ready "));
        o
    }

    fn send(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").unwrap();
        self.stdin.flush().unwrap();
    }

    /// The first line (said before or after now) that matches.
    fn expect(&mut self, what: &str, f: impl Fn(&str) -> bool) -> String {
        if let Some(l) = self.lines.iter().find(|l| f(l)) {
            return l.clone();
        }
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            match self.rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(l) => {
                    self.lines.push(l.clone());
                    if f(&l) {
                        return l;
                    }
                }
                Err(_) => panic!("no {what} from the owner; it said:\n{}", self.lines.join("\n")),
            }
        }
    }

    /// Sends "<word> <req> …" and returns what follows the req in its answer.
    fn ask(&mut self, line: &str) -> String {
        let mut p = line.split(' ');
        let word = p.next().unwrap();
        let req = p.next().unwrap();
        let answer = match word {
            "stop" => "stopped",
            "stop-all" => "stopped-all",
            "pause" => "paused",
            "resume" => "resumed",
            "check" => "checked",
            "verify" => "verified",
            "freeze" => "froze",
            "kill" | "killout" | "killorphan" => "killed",
            w => w,
        };
        self.send(line);
        let prefix = format!("{answer} {req} ");
        let l = self.expect(&prefix, |l| l.starts_with(&prefix));
        l[prefix.len()..].to_string()
    }

    /// The sessions list (a fresh request id each time).
    fn sessions(&mut self) -> Vec<Value> {
        self.n += 1;
        let v = self.ask(&format!("sessions list{} {{}}", self.n));
        serde_json::from_str::<Value>(&v).unwrap().as_array().unwrap().clone()
    }

    fn ended(&mut self) -> bool {
        self.child.try_wait().unwrap().is_some()
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn meta(id: &str, project: &Path) -> String {
    json!({"name": format!("Dummy {id}"), "provider": "test", "account": "nobody@example.invalid", "project": project, "projectId": "p1", "bypass": true, "kind": "worker"}).to_string()
}

/// The SDK's spawn: evani-launch as "claude", the program after `--`.
fn launch(o: &mut Owner, id: &str, app: u32, dir: &Path, depth: u32, extra: &[&str], out: Stdio) -> (Child, String) {
    o.send(&format!("prepare {id} {}", meta(id, dir.parent().unwrap())));
    let prefix = format!("prepared {id} ");
    let prepared = o.expect("prepared", |l| l.starts_with(&prefix));
    let job = prepared[prefix.len()..].to_string();
    assert_eq!(job, procown::owner::session_job_name(app, id));
    let c = Command::new(env!("CARGO_BIN_EXE_evani-launch"))
        .args(["--app-job", &procown::owner::app_job_name(app), "--job", &job, "--"])
        .arg(fixture())
        .args(tree_args(depth, 2, dir, extra))
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    o.send(&format!("started {id} {}", c.id()));
    (c, job)
}

fn root_of(procs: &[(u32, u64, String)]) -> (u32, u64) {
    procs.iter().find(|p| p.2 == "root").map(|p| (p.0, p.1)).expect("the tree's root")
}

/// Parent of `pid` as its `proc` line said.
fn parent_said(o: &mut Owner, root: u32, pid: u32) -> u32 {
    let want = format!("proc {root} {pid} ");
    let l = o.expect("a proc line", |l| l.starts_with(&want));
    l[want.len()..].split(' ').next().unwrap().parse().unwrap()
}

#[test]
fn owner_runs_a_session_end_to_end() {
    let base = tmp("owner");
    let dir = base.join("tree");
    let (mut app, app_pid) = stand_in_app(&base.join("app"));
    let mut o = Owner::start(app_pid, &base.join("data"));
    let hello = o.expect("hello", |l| l.starts_with("hello "));
    let h: Value = serde_json::from_str(&hello[6..]).unwrap();
    assert_eq!(h["appJob"].as_str(), Some(procown::owner::app_job_name(app_pid).as_str()));
    assert!(h["problems"].as_array().unwrap().is_empty(), "{hello}");

    let (mut launcher, job) = launch(&mut o, "s1", app_pid, &dir, 2, &["--shell"], Stdio::piped());
    let ticks = Arc::new(AtomicUsize::new(0));
    {
        let t = ticks.clone();
        let out = launcher.stdout.take().unwrap();
        std::thread::spawn(move || {
            for l in BufReader::new(out).lines().map_while(Result::ok) {
                if l.starts_with("tick ") {
                    t.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
    }
    let procs = wait_tree(&dir);
    let (top, top_start) = root_of(&procs);
    assert_eq!(o.expect("root", |l| l.starts_with("root s1 ")), format!("root s1 {top} {top_start}"));
    o.expect("the owner line", |l| l == format!("owner {top} p1"));

    // Every process is in the app job and the session job, said once with its parent.
    let (a, s) = (Job::open(&procown::owner::app_job_name(app_pid)).unwrap(), Job::open(&job).unwrap());
    for (pid, start, kind) in &procs {
        assert!(pid_in_job(&a, *pid) && pid_in_job(&s, *pid), "{pid} ({kind}) is outside the jobs");
        let want = format!("proc {top} {pid} ");
        let l = o.expect("a proc line", |l| l.starts_with(&want));
        assert!(l.contains(&format!(" {start} ")) && l.to_lowercase().contains("procown-fixture"), "{l}");
    }
    o.expect("the shell's proc line", |l| l.starts_with(&format!("proc {top} ")) && l.to_lowercase().contains("cmd.exe"));
    assert!(!pid_in_job(&a, launcher.id()) && !pid_in_job(&a, app_pid), "the launcher and Evani stay outside the app job");

    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let v = o.ask(&format!("sessions r1 {}", json!({"s1": {"lastOutputMs": now, "waiting": false}})));
    let views: Value = serde_json::from_str(&v).unwrap();
    let s1 = &views[0];
    assert_eq!((s1["id"].as_str(), s1["pid"].as_u64(), s1["state"].as_str()), (Some("s1"), Some(top as u64), Some("running")), "{v}");
    assert_eq!((s1["bypass"].as_bool(), s1["account"].as_str(), s1["possiblyStuck"].as_bool()), (Some(true), Some("nobody@example.invalid"), Some(false)), "{v}");
    assert!(s1["processes"].as_u64().unwrap() as usize >= procs.len(), "{v}");

    // The deny-list, even in bypass; each decision goes to the session's log.
    let d = o.ask(r#"check r2 s1 {"kind":"command","text":"git push --force origin main"}"#);
    assert!(d.to_lowercase().contains("block"), "{d}");
    let d = o.ask(r#"check r3 s1 {"kind":"command","text":"git status"}"#);
    assert!(d.to_lowercase().contains("allow"), "{d}");
    let a2 = o.ask("admit r4");
    assert!(a2 == "start" || a2.starts_with("wait "), "{a2}");

    // Pause freezes the whole session; Resume lets it go on.
    wait_until("ticks", Duration::from_secs(10), || ticks.load(Ordering::SeqCst) >= 6);
    let n: usize = o.ask("pause r5 s1").split(' ').nth(1).unwrap().parse().unwrap();
    assert!(n >= procs.len(), "paused {n} of {}", procs.len());
    std::thread::sleep(Duration::from_millis(500));
    let before = ticks.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(1600));
    assert_eq!(ticks.load(Ordering::SeqCst), before, "a paused session printed");
    assert!(procs.iter().all(|(p, s, _)| platform::alive(*p, *s)), "Pause never stops anything");
    o.ask("resume r6 s1");
    wait_until("ticks after Resume", Duration::from_secs(5), || ticks.load(Ordering::SeqCst) > before + 2);

    // Pausing one job (jobFreeze.ts): exact processes, checked by start time.
    let froze = o.ask(&format!("freeze f1 suspend {top}:{top_start},{top}:{},{app_pid}:1", top_start + 1));
    assert_eq!(froze, format!("{top}:{top_start}:ok,{top}:{}:other,{app_pid}:1:denied", top_start + 1));
    assert_eq!(o.ask(&format!("freeze f2 resume {top}:{top_start}")), format!("{top}:{top_start}:ok"));

    // The processes list's own commands (the C# helper's, unchanged).
    let plain: Vec<(u32, u64)> = procs.iter().filter(|p| p.2 == "plain").map(|p| (p.0, p.1)).collect();
    let parents: Vec<u32> = plain.iter().map(|(p, _)| parent_said(&mut o, top, *p)).collect();
    let i = parents.iter().position(|p| *p == top).expect("a child of the root");
    let (mid, mid_start) = plain[i];
    let below: Vec<(u32, u64)> = plain.iter().zip(&parents).filter(|(_, pa)| **pa == mid).map(|(p, _)| *p).collect();
    assert_eq!(below.len(), 2);
    assert_eq!(o.ask(&format!("kill k1 {top} 300 {mid}:{mid_start}")), "0 3 0 0", "the child and what it started");
    assert!(!platform::alive(mid, mid_start) && below.iter().all(|(p, s)| !platform::alive(*p, *s)));
    assert_eq!(o.ask(&format!("kill k2 {top} 0 {top}:{top_start}")), "0 0 0 1", "the session's own CLI is refused");
    assert_eq!(o.ask(&format!("verify v1 {top}:{top_start},{mid}:{mid_start}")), format!("{top}:{top_start}"));
    o.send("scan");
    let xs = o.expect("xs", |l| l.starts_with("xs "));
    assert!(xs.contains(&format!("{top}:{top_start}:")), "{xs}");

    // Stop: nothing of the session is left, the launcher ends with it.
    let st = o.ask("stop r7 s1");
    assert_eq!(st.split(' ').nth(2), Some("0"), "left after Stop: {st}");
    for (pid, start, kind) in &procs {
        assert!(!platform::alive(*pid, *start), "{pid} ({kind}) survived Stop");
    }
    assert!(tag_scan(&dir).is_empty(), "{:#?}", tag_scan(&dir));
    wait_until("the launcher to end", Duration::from_secs(10), || launcher.try_wait().unwrap().is_some());
    o.expect("ended", |l| l.starts_with(&format!("ended {top} ")));
    let log = std::fs::read_to_string(o.ask("log r8 s1")).unwrap();
    for word in ["\"started\"", "git push --force", "\"paused\"", "\"resumed\"", "\"stopped\""] {
        assert!(log.contains(word), "the log has no {word}:\n{log}");
    }
    wait_until("the stopped session to be let go", Duration::from_secs(10), || o.sessions().is_empty());
    o.send("quit");
    wait_until("the owner to quit", Duration::from_secs(10), || o.ended());
    let _ = app.kill();
    let _ = app.wait();
}

#[test]
fn owner_restart_readopts_and_evani_ending_stops_everything() {
    let base = tmp("owner-restart");
    let (d1, d2) = (base.join("t1"), base.join("t2"));
    let (mut app, app_pid) = stand_in_app(&base.join("app"));
    let mut o1 = Owner::start(app_pid, &base.join("data"));
    let (mut l1, _) = launch(&mut o1, "s1", app_pid, &d1, 1, &["--orphan", "--detach", "--quiet"], Stdio::null());
    let p1 = wait_tree(&d1);
    let (top1, _) = root_of(&p1);
    o1.expect("root", |l| l.starts_with(&format!("root s1 {top1} ")));

    // The owner itself crashes: the session lives on (Evani and the launcher hold its jobs)...
    o1.child.kill().unwrap();
    o1.child.wait().unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert!(p1.iter().all(|(p, s, _)| platform::alive(*p, *s)));
    // ...and a new owner for the same Evani takes it back instead of reaping it.
    let mut o2 = Owner::start(app_pid, &base.join("data"));
    o2.expect("reaped", |l| l == "reaped 0 0 0");
    wait_until("the session to be taken back", Duration::from_secs(10), || {
        let v = o2.sessions();
        v.len() == 1 && v[0]["id"] == "s1" && v[0]["pid"].as_u64() == Some(top1 as u64) && v[0]["state"] == "running" && v[0]["processes"].as_u64().unwrap_or(0) as usize >= p1.len()
    });
    let (mut l2, _) = launch(&mut o2, "s2", app_pid, &d2, 1, &["--orphan", "--quiet"], Stdio::null());
    let p2 = wait_tree(&d2);
    o2.expect("root s2", |l| l.starts_with("root s2 "));

    // Evani ends without a word (a crash, End task): every session goes, then the owner.
    app.kill().unwrap();
    app.wait().unwrap();
    wait_until("the owner to end with Evani", Duration::from_secs(20), || o2.ended());
    wait_until("both sessions to end", Duration::from_secs(10), || p1.iter().chain(&p2).all(|(p, s, _)| !platform::alive(*p, *s)));
    assert!(tag_scan(&base).is_empty(), "{:#?}", tag_scan(&base));
    wait_until("the launchers to end", Duration::from_secs(10), || l1.try_wait().unwrap().is_some() && l2.try_wait().unwrap().is_some());
}

#[test]
fn owner_and_evani_killed_together_leave_nothing_and_the_next_start_reaps() {
    let base = tmp("owner-crash");
    let dir = base.join("t");
    let (mut app, app_pid) = stand_in_app(&base.join("app"));
    let mut o = Owner::start(app_pid, &base.join("data"));
    let (mut l, _) = launch(&mut o, "s1", app_pid, &dir, 1, &["--orphan", "--detach", "--quiet"], Stdio::null());
    let procs = wait_tree(&dir);
    o.expect("root", |l| l.starts_with("root s1 "));
    // Both at once (force-quit): Windows ends the app job when its last handle goes.
    o.child.kill().unwrap();
    app.kill().unwrap();
    let _ = (o.child.wait(), app.wait());
    wait_until("the tree to end", Duration::from_secs(10), || procs.iter().all(|(p, s, _)| !platform::alive(*p, *s)));
    assert!(tag_scan(&dir).is_empty(), "{:#?}", tag_scan(&dir));
    wait_until("the launcher to end", Duration::from_secs(10), || l.try_wait().unwrap().is_some());
    // The next start reads what the crashed run left and finds it all gone.
    let (mut app2, app2_pid) = stand_in_app(&base.join("app2"));
    let mut o2 = Owner::start(app2_pid, &base.join("data"));
    let r = o2.expect("reaped", |l| l.starts_with("reaped "));
    assert!(r.starts_with("reaped 0 ") && r != "reaped 0 0 0", "{r}");
    assert!(o2.sessions().is_empty());
    o2.send("quit");
    wait_until("the owner to quit", Duration::from_secs(10), || o2.ended());
    let _ = app2.kill();
    let _ = app2.wait();
}

#[test]
fn close_keeps_a_named_dev_server_owned_until_stop() {
    let base = tmp("owner-close");
    let dir = base.join("t");
    let (mut app, app_pid) = stand_in_app(&base.join("app"));
    let mut o = Owner::start(app_pid, &base.join("data"));
    let (mut l, _) = launch(&mut o, "s1", app_pid, &dir, 1, &["--orphan", "--quiet"], Stdio::null());
    let procs = wait_tree(&dir);
    let (top, top_start) = root_of(&procs);
    o.expect("root", |l| l.starts_with(&format!("root s1 {top} ")));
    let kids: Vec<(u32, u64)> = procs.iter().filter(|p| p.0 != top).map(|p| (p.0, p.1)).collect();
    for (k, _) in &kids {
        parent_said(&mut o, top, *k);
    }
    // The SDK ends its "claude" (here: the launcher): the CLI goes with it, its children stay.
    l.kill().unwrap();
    l.wait().unwrap();
    wait_until("the CLI to end", Duration::from_secs(10), || !platform::alive(top, top_start));
    o.expect("ended", |l| l.starts_with(&format!("ended {top} ")));
    let (keep, keep_start) = kids[0];
    o.send(&format!("close {top} {keep}"));
    let c = o.expect("closed", |l| l.starts_with(&format!("closed {top} ")));
    let parts: Vec<usize> = c.split(' ').skip(2).map(|x| x.parse().unwrap()).collect();
    assert!(parts[0] >= kids.len() - 1 && parts[1] == 1, "{c}");
    assert!(platform::alive(keep, keep_start), "the kept one was stopped");
    assert!(kids[1..].iter().all(|(p, s)| !platform::alive(*p, *s)), "the rest should have stopped");
    let v = o.sessions();
    assert_eq!((v[0]["state"].as_str(), v[0]["kept"].as_bool()), (Some("exited"), Some(true)), "{v:?}");
    // Still the session's: Stop ends it.
    o.ask("stop r1 s1");
    assert!(!platform::alive(keep, keep_start));
    o.send("quit");
    wait_until("the owner to quit", Duration::from_secs(10), || o.ended());
    let _ = app.kill();
    let _ = app.wait();
}

/// A process's execution-speed throttling, read here on its own (not through procown::qos):
/// (ControlMask, StateMask).
fn throttle_of(pid: u32) -> Option<(u32, u32)> {
    use windows_sys::Win32::System::Threading::{GetProcessInformation, ProcessPowerThrottling, PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_STATE, PROCESS_QUERY_LIMITED_INFORMATION};
    let h = procown::win::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let mut t: PROCESS_POWER_THROTTLING_STATE = unsafe { std::mem::zeroed() };
    t.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    let ok = unsafe { GetProcessInformation(h.raw(), ProcessPowerThrottling, &mut t as *mut _ as *mut _, std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32) } != 0;
    ok.then_some((t.ControlMask, t.StateMask))
}

// SAFE-31: the helpers' work (a session in the shared work job, all it starts) is read back with
// execution-speed throttling held off; a program outside Evani.App's family is never touched; the
// off switch (a `qos-off` file, no build) hands every program back to Windows. EVANI_QOS=on makes
// it hold on a PC with one kind of core too.
#[test]
fn owner_holds_helpers_work_off_throttling_and_the_switch_gives_it_back() {
    let base = tmp("owner-qos");
    let dir = base.join("tree");
    let data = base.join("data");
    let (_app, app_pid) = stand_in_app(&base.join("app"));
    let mut o = Owner::start_env(app_pid, &data, &[("EVANI_QOS", "on")]);
    let hello = o.expect("hello", |l| l.starts_with("hello "));
    let h: Value = serde_json::from_str(&hello[6..]).unwrap();
    let work = h["workJob"].as_str().expect("a work job").to_string();
    o.send(&format!("prepare s1 {}", meta("s1", base.as_path())));
    let prepared = o.expect("prepared", |l| l.starts_with("prepared s1 "));
    let job = prepared["prepared s1 ".len()..].to_string();
    let mut launcher = Command::new(env!("CARGO_BIN_EXE_evani-launch"))
        .args(["--app-job", &procown::owner::app_job_name(app_pid), "--job", &job, "--below-normal", "--work-job", &work, "--"])
        .arg(fixture())
        .args(tree_args(2, 2, &dir, &["--quiet", "--shell"])) // a shell in it too, as a helper's commands run
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    o.send(&format!("started s1 {}", launcher.id()));
    // Someone else's program on the same PC: never ours to change.
    let outsider_dir = base.join("outsider");
    let mut outsider = Command::new(fixture()).args(tree_args(0, 0, &outsider_dir, &["--quiet"])).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let procs = wait_tree(&dir);
    assert!(procs.len() >= 3, "{procs:?}");
    let r: Value = serde_json::from_str(&o.ask("qos q1")).unwrap();
    assert_eq!(r["hold"].as_bool(), Some(true), "{r}");
    assert!(r["family"].as_u64().unwrap() >= procs.len() as u64, "{r}");
    assert!(r["sweepUs"].as_u64().is_some(), "{r}");
    for (pid, _, kind) in &procs {
        let (c, s) = throttle_of(*pid).expect("read it");
        assert!(c & 1 == 1 && s & 1 == 0, "{pid} ({kind}) isn't held off throttling: control {c} state {s}");
    }
    assert_eq!(throttle_of(outsider.id()).map(|t| t.0 & 1), Some(0), "a program outside the family was touched");
    // The switch, with no build: everything back to Windows.
    std::fs::write(data.join("qos-off"), "").unwrap();
    let r: Value = serde_json::from_str(&o.ask("qos q2")).unwrap();
    assert_eq!((r["hold"].as_bool(), r["why"].as_str()), (Some(false), Some("switched off")), "{r}");
    assert!(r["givenBack"].as_u64().unwrap() >= procs.len() as u64, "{r}");
    for (pid, _, kind) in &procs {
        let (c, _) = throttle_of(*pid).expect("read it");
        assert_eq!(c & 1, 0, "{pid} ({kind}) wasn't given back");
    }
    o.ask("stop r1 s1");
    let _ = launcher.kill();
    let _ = launcher.wait();
    let _ = outsider.kill();
    let _ = outsider.wait();
    o.send("quit");
    wait_until("the owner to quit", Duration::from_secs(10), || o.ended());
}
