// The process-ownership blocking tests, on harmless dummy process trees
// (procown-fixture), never real provider sessions.
//
//   t12  a session that runs shell commands, Node (libuv) children, a
//        detached child, an orphan and a breakaway attempt is stopped:
//        nothing from it remains (checked by id + start time AND by a scan of
//        every command line for the session's tag)
//   t13  the host is force-quit mid-run: nothing from it survives; a relaunch
//        reaps; the reaper ends leftovers by id + start time and leaves a
//        reused id alone
//   t14  evani-ptree prints the whole tree with parents (and, on Windows, the
//        app job's members whose parent has gone)
//   plus Pause/Resume, the ceiling, "possibly stuck", the deny-list and log,
//   and the launcher (stage 2's spawn route).

use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use procown::manifest::{self, Manifest, ManifestSession, Proc};
use procown::platform;
use procown::policy::{Action, Step};
use procown::session::StartError;
use procown::{Config, SessionManager, SessionSpec, State};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_procown-fixture"))
}

fn tmp(name: &str) -> PathBuf {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".tmp-tests").join(format!("{name}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&p).unwrap();
    std::fs::canonicalize(&p).map(|p| strip_verbatim(&p)).unwrap_or(p)
}

/// `\\?\C:\x` -> `C:\x`, so command lines show the plain path.
fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

fn node_available() -> bool {
    Command::new("node").arg("-v").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// Every fixture process under `dir` (any depth): (pid, start time, kind).
fn pid_files(dir: &Path) -> Vec<(u32, u64, String)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(pid_files(&p));
        } else if p.extension().is_some_and(|x| x == "pid") {
            let pid: u32 = p.file_stem().unwrap().to_string_lossy().parse().unwrap();
            let text = std::fs::read_to_string(&p).unwrap_or_default();
            let mut lines = text.lines();
            let start: u64 = lines.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            if start == 0 {
                continue; // still being written
            }
            out.push((pid, start, lines.next().unwrap_or("").to_string()));
        }
    }
    out
}

fn expect(dir: &Path) -> Option<usize> {
    std::fs::read_to_string(dir.join("expect.txt")).ok()?.trim().parse().ok()
}

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < timeout, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Waits until the whole tree in `dir` has started; returns its processes.
fn wait_tree(dir: &Path) -> Vec<(u32, u64, String)> {
    wait_until(&format!("the tree in {}", dir.display()), Duration::from_secs(40), || expect(dir).is_some_and(|n| pid_files(dir).len() >= n));
    pid_files(dir)
}

/// Every live process whose command line names `tag` (our own aside).
fn tag_scan(tag: &Path) -> Vec<String> {
    let tag = tag.to_string_lossy().to_lowercase();
    let mut sys = sysinfo::System::new();
    let t = procown::snapshot::take(&mut sys, true);
    t.procs
        .values()
        .filter(|p| p.pid != std::process::id() && p.cmd.to_lowercase().contains(&tag))
        .filter(|p| platform::start_time(p.pid).is_some_and(|s| platform::alive(p.pid, s)))
        .map(|p| format!("{} {} {}", p.pid, p.name, p.cmd))
        .collect()
}

fn manager(data: &Path, tweak: impl FnOnce(&mut Config)) -> Arc<SessionManager> {
    let mut c = Config::new(data);
    // Admission by load is tested in admission.rs; here only the ceiling matters
    // (and these tests must not wait because the PC happens to be busy).
    c.limits.budget_pct = 100.0;
    c.stop_grace = Duration::from_millis(800);
    tweak(&mut c);
    SessionManager::new(c)
}

fn spec(id: &str, project: &Path, args: Vec<String>) -> SessionSpec {
    SessionSpec {
        id: id.into(),
        name: format!("Dummy {id}"),
        provider: "test".into(),
        account: "nobody@example.invalid".into(),
        project_dir: project.to_path_buf(),
        program: fixture(),
        args,
        env: vec![],
        bypass: true,
    }
}

fn tree_args(depth: u32, width: u32, dir: &Path, extra: &[&str]) -> Vec<String> {
    let mut a = vec!["tree".into(), depth.to_string(), width.to_string(), dir.to_string_lossy().to_string()];
    a.extend(extra.iter().map(|s| s.to_string()));
    a
}

#[test]
fn t12_stop_leaves_nothing_behind() {
    let root = tmp("t12");
    let dir = root.join("tree");
    let m = manager(&root.join("data"), |_| {});
    let node = node_available();
    let mut extra = vec!["--shell", "--detach", "--orphan", "--breakaway"];
    if node {
        extra.push("--node");
    }
    let v = m.start(spec("t12", &root, tree_args(2, 2, &dir, &extra))).expect("start");
    assert_eq!(v.state, State::Running);
    let procs = wait_tree(&dir);
    wait_until("the breakaway attempt", Duration::from_secs(10), || dir.join("breakaway.txt").exists());

    // Every process of the tree is owned by the session: the shell's, Node's
    // (incl. its detached child and the grandchildren Node's own job lets
    // "silently break away"), the detached one and the orphan.
    let rows = m.processes();
    let owned: HashSet<u32> = rows.iter().filter(|r| r.session_id == "t12").map(|r| r.pid).collect();
    for (pid, _, kind) in &procs {
        assert!(owned.contains(pid), "fixture {pid} ({kind}) is not in the session");
    }
    let names: Vec<String> = rows.iter().map(|r| r.name.to_lowercase()).collect();
    #[cfg(windows)]
    assert!(names.iter().any(|n| n.starts_with("cmd")), "the shell is listed: {names:?}");
    if node {
        assert!(names.iter().any(|n| n.starts_with("node")), "Node is listed: {names:?}");
    }
    assert!(rows.iter().all(|r| r.provider == "test" && r.account == "nobody@example.invalid" && r.session == "Dummy t12" && r.bypass));
    assert_eq!(rows.iter().filter(|r| r.root).count(), 1);
    let breakaway = std::fs::read_to_string(dir.join("breakaway.txt")).unwrap();
    #[cfg(windows)]
    assert!(breakaway.starts_with("refused"), "a session must not be able to leave its job: {breakaway}");
    eprintln!("t12: {} processes in the session ({} fixtures; node: {node}); breakaway: {breakaway}", rows.len(), procs.len());

    let t = Instant::now();
    let report = m.stop("t12", "test").expect("stop");
    eprintln!("t12: stop took {:?}, ended {}, remaining {:?}", t.elapsed(), report.ended, report.remaining);
    assert!(report.remaining.is_empty(), "left after Stop: {:?}", report.remaining);
    for (pid, start, kind) in &procs {
        assert!(!platform::alive(*pid, *start), "fixture {pid} ({kind}) survived Stop");
    }
    let left = tag_scan(&dir);
    assert!(left.is_empty(), "processes naming the session's folder survived Stop: {left:#?}");
    assert_eq!(m.list()[0].state, State::Stopped);
    let log: Vec<String> = std::fs::read_to_string(m.log_path("t12").unwrap()).unwrap().lines().map(String::from).collect();
    assert!(log.first().unwrap().contains("\"started\"") && log.iter().any(|l| l.contains("\"stopped\"")), "{log:?}");
}

#[test]
fn t12_pause_and_resume_freeze_the_whole_session() {
    let root = tmp("pause");
    let dir = root.join("tree");
    let m = manager(&root.join("data"), |_| {});
    let lines = Arc::new(AtomicUsize::new(0));
    let l2 = lines.clone();
    m.on_output(Arc::new(move |_, _, _| {
        l2.fetch_add(1, Ordering::SeqCst);
    }));
    m.start(spec("p", &root, tree_args(1, 2, &dir, &["--detach"]))).unwrap();
    let procs = wait_tree(&dir);
    wait_until("ticks", Duration::from_secs(10), || lines.load(Ordering::SeqCst) >= 6);

    let n = m.pause("p").unwrap();
    assert!(n >= procs.len(), "paused {n} of {} processes", procs.len());
    assert_eq!(m.list()[0].state, State::Paused);
    std::thread::sleep(Duration::from_millis(500));
    let before = lines.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(1600));
    assert_eq!(lines.load(Ordering::SeqCst), before, "a paused session printed");
    assert!(m.processes().iter().all(|r| r.status == "paused"));
    // Paused is never stopped, and its processes are all still there.
    for (pid, start, _) in &procs {
        assert!(platform::alive(*pid, *start));
    }

    m.resume("p").unwrap();
    assert_eq!(m.list()[0].state, State::Running);
    wait_until("ticks after Resume", Duration::from_secs(5), || lines.load(Ordering::SeqCst) > before + 2);

    // Stop works on a paused session too (it is resumed to end).
    m.pause("p").unwrap();
    assert!(m.stop("p", "test").unwrap().remaining.is_empty());
    for (pid, start, _) in &procs {
        assert!(!platform::alive(*pid, *start));
    }
}

#[test]
fn t12_ceiling_waits_and_stop_all_ends_everything() {
    let root = tmp("ceiling");
    let m = manager(&root.join("data"), |c| c.limits.max_active = 2);
    let a = root.join("a");
    let b = root.join("b");
    let c = root.join("c");
    m.start(spec("a", &root, tree_args(0, 0, &a, &["--quiet", "--orphan"]))).unwrap();
    m.start(spec("b", &root, tree_args(0, 0, &b, &["--quiet", "--orphan"]))).unwrap();
    match m.start(spec("c", &root, tree_args(0, 0, &c, &["--quiet", "--orphan"]))) {
        Err(StartError::Wait(reason)) => assert!(reason.contains("2 sessions"), "{reason}"),
        other => panic!("a third session must wait at a ceiling of 2, got {other:?}"),
    }
    assert!(matches!(m.start(spec("a", &root, vec![])), Err(StartError::Duplicate)));
    let pa = wait_tree(&a);
    m.stop("a", "test").unwrap();
    m.start(spec("c", &root, tree_args(0, 0, &c, &["--quiet", "--orphan"]))).expect("starts once one has stopped");
    let mut all = pa;
    all.extend(wait_tree(&b));
    all.extend(wait_tree(&c));
    let reports = m.stop_all("test");
    assert_eq!(reports.len(), 2);
    assert!(reports.iter().all(|r| r.remaining.is_empty()));
    for (pid, start, _) in &all {
        assert!(!platform::alive(*pid, *start));
    }
    assert!(tag_scan(&root).is_empty());
}

#[test]
fn t12_possibly_stuck_is_only_a_flag() {
    let root = tmp("stuck");
    let m = manager(&root.join("data"), |c| c.quiet_ms = 1000);
    let busy = root.join("busy");
    let idle = root.join("idle");
    m.start(spec("busy", &root, tree_args(1, 1, &busy, &["--quiet", "--orphan"]))).unwrap();
    m.start(spec("idle", &root, tree_args(0, 0, &idle, &["--quiet"]))).unwrap();
    wait_tree(&busy);
    wait_until("the idle session", Duration::from_secs(10), || !pid_files(&idle).is_empty());
    std::thread::sleep(Duration::from_millis(1500));
    let get = |id: &str| m.list().into_iter().find(|v| v.id == id).unwrap();
    assert!(get("busy").possibly_stuck, "quiet with a child running: flagged");
    assert!(!get("idle").possibly_stuck, "quiet with nothing of its own running: idle, not stuck (processes: {})", get("idle").processes);
    m.set_waiting("busy", true);
    assert!(!get("busy").possibly_stuck, "waiting for the user: never flagged");
    m.set_waiting("busy", false);
    std::thread::sleep(Duration::from_millis(1000));
    assert_eq!(get("busy").state, State::Running, "never stopped automatically");
    assert_eq!(get("idle").state, State::Running, "idle sessions are never stopped");
    assert!(m.stop_all("test").iter().all(|r| r.remaining.is_empty()));
}

#[test]
fn t12_deny_list_decisions_are_logged() {
    let root = tmp("deny");
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let m = manager(&root.join("data"), |_| {});
    m.start(spec("d", &project, tree_args(0, 0, &root.join("t"), &["--quiet"]))).unwrap();
    assert_eq!(m.check_step("d", Step::Command { text: "git push --force origin main" }).action, Action::Block);
    assert_eq!(m.check_step("d", Step::Delete { path: &root.join("elsewhere.txt") }).action, Action::Ask);
    assert_eq!(m.check_step("d", Step::Write { path: &project.join("src").join("a.ts") }).action, Action::Allow);
    // The owner's edit: turn the force-push rule off.
    let mut rules: Vec<serde_json::Value> = serde_json::from_str(&m.deny_list_json()).unwrap();
    for r in rules.iter_mut() {
        if r["when"]["kind"] == "command" && r["when"]["pattern"].as_str().is_some_and(|p| p.contains("force")) {
            r["enabled"] = serde_json::json!(false);
        }
    }
    m.set_deny_list(&serde_json::to_string(&rules).unwrap()).unwrap();
    assert_eq!(m.check_step("d", Step::Command { text: "git push --force origin main" }).action, Action::Allow);
    let log = std::fs::read_to_string(m.log_path("d").unwrap()).unwrap();
    assert_eq!(log.matches("\"command\"").count(), 2, "{log}");
    assert!(log.contains("\"file-change\"") && log.contains("\"block\"") && log.contains("\"ask\""), "{log}");
    m.stop_all("test");
}

/// Reads the host's stdout until a line starting with `tag`.
fn read_tagged(lines: &mut impl Iterator<Item = std::io::Result<String>>, tag: &str) -> serde_json::Value {
    for l in lines.by_ref() {
        let l = l.unwrap();
        if let Some(rest) = l.strip_prefix(tag) {
            return serde_json::from_str(rest.trim()).unwrap();
        }
        assert!(!l.starts_with("FAILED"), "{l}");
    }
    panic!("the host ended before {tag}");
}

#[test]
fn t13_force_quit_then_relaunch_leaves_nothing() {
    let root = tmp("t13");
    let data = root.join("data");
    let dir = root.join("trees");
    let mut args = vec!["host".to_string(), data.to_string_lossy().into(), "2".into(), dir.to_string_lossy().into()];
    if node_available() {
        args.push("--node".into());
    }
    let mut host = Command::new(fixture()).args(&args).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let mut lines = BufReader::new(host.stdout.take().unwrap()).lines();
    let ready = read_tagged(&mut lines, "READY");
    #[cfg(windows)]
    assert!(ready["job"].as_str().is_some_and(|j| j.starts_with("Local\\EvaniApp-")), "the host joined its app job: {ready}");
    let mut procs = Vec::new();
    for s in ready["sessions"].as_array().unwrap() {
        procs.extend(wait_tree(Path::new(s["dir"].as_str().unwrap())));
    }
    // Keep reading its output so its pipes never fill.
    std::thread::spawn(move || for _ in lines {});

    // Test 14 while it runs: the tree printer sees all of it, with parents.
    let out = Command::new(env!("CARGO_BIN_EXE_evani-ptree")).args(["--pid", &host.id().to_string(), "--data", &data.to_string_lossy(), "--json"]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let tree: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let rows = tree["processes"].as_array().unwrap();
    let listed: HashSet<u64> = rows.iter().map(|r| r["pid"].as_u64().unwrap()).collect();
    for (pid, _, kind) in &procs {
        assert!(listed.contains(&(*pid as u64)), "ptree misses fixture {pid} ({kind})");
    }
    assert_eq!(tree["root"].as_u64().unwrap(), host.id() as u64);
    assert!(tree["ancestors"].as_array().is_some_and(|a| !a.is_empty()), "the root's parents are shown");
    let fixture_rows: Vec<&serde_json::Value> = rows.iter().filter(|r| procs.iter().any(|p| p.0 as u64 == r["pid"].as_u64().unwrap())).collect();
    assert!(fixture_rows.iter().all(|r| r["session"].as_str().is_some_and(|s| s.starts_with("test · Dummy session"))), "every session process is labelled");
    assert!(fixture_rows.iter().all(|r| !r["parent"].is_null()), "every process shows its parent");
    #[cfg(windows)]
    {
        assert!(tree["app_job"].as_str().is_some());
        let orphans: Vec<_> = rows.iter().filter(|r| r["orphan"] == true).collect();
        assert!(orphans.len() >= 2, "the two orphans (one per session) are found through the job: {orphans:?}");
        assert!(orphans.iter().all(|r| r["parent_alive"] == false));
        assert!(rows.iter().all(|r| r["in_app_job"] == true), "everything under Evani is in its job");
    }
    let text = Command::new(env!("CARGO_BIN_EXE_evani-ptree")).args(["--pid", &host.id().to_string(), "--data", &data.to_string_lossy()]).output().unwrap();
    let text = String::from_utf8_lossy(&text.stdout).to_string();
    assert!(text.contains("Evani's process tree") && text.contains("parent "), "{text}");
    std::fs::write(root.join("ptree.txt"), &text).ok();
    eprintln!("t14: ptree listed {} processes ({} fixtures)", rows.len(), procs.len());

    // Force-quit (TerminateProcess / SIGKILL: no cleanup code runs).
    let t = Instant::now();
    host.kill().unwrap();
    host.wait().unwrap();
    wait_until("every process of the killed host to end", Duration::from_secs(10), || procs.iter().all(|(p, s, _)| !platform::alive(*p, *s)));
    eprintln!("t13: {} fixture processes gone {:?} after the force-quit", procs.len(), t.elapsed());
    let left = tag_scan(&dir);
    assert!(left.is_empty(), "survived the force-quit: {left:#?}");

    // Relaunch: the reaper reads the manifest the killed host left.
    let out = Command::new(fixture()).args(["host", &data.to_string_lossy(), "0", &dir.to_string_lossy(), "--reap-only"]).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let reaped: serde_json::Value = serde_json::from_str(text.lines().find_map(|l| l.strip_prefix("REAPED ")).expect("REAPED")).unwrap();
    assert_eq!(reaped["previous_app_still_running"], false);
    eprintln!("t13: relaunch reaped {reaped}");
    assert!(tag_scan(&dir).is_empty());
}

#[test]
fn t13_reaper_ends_leftovers_by_id_and_start_time() {
    let root = tmp("reaper");
    let data = root.join("data");
    let spawn = |d: &Path| Command::new(fixture()).args(tree_args(0, 0, d, &["--quiet"])).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let mut a = spawn(&root.join("a"));
    let mut b = spawn(&root.join("b"));
    wait_until("both", Duration::from_secs(10), || pid_files(&root).len() == 2);
    let pa = (a.id(), platform::start_time(a.id()).unwrap());
    let pb = (b.id(), platform::start_time(b.id()).unwrap());

    // A crashed run's manifest: its app is gone; `a` is its leftover; `b`'s id
    // is listed with another start time (the id was reused by someone else).
    let old = Manifest {
        app: Proc { pid: pa.0, start: pa.1 + 1 },
        saved_ms: 0,
        sessions: vec![ManifestSession { id: "old".into(), root: Proc { pid: pa.0, start: pa.1 }, seen: vec![Proc { pid: pb.0, start: pb.1 + 7 }], ..Default::default() }],
    };
    manifest::save(&data.join("sessions.json"), &old).unwrap();
    let m = manager(&data, |_| {});
    assert!(!m.reaped.previous_app_still_running);
    assert_eq!(m.reaped.ended, vec![Proc { pid: pa.0, start: pa.1 }]);
    assert_eq!(m.reaped.reused_ids_left_alone, 1);
    a.wait().unwrap();
    assert!(!platform::alive(pa.0, pa.1));
    assert!(platform::alive(pb.0, pb.1), "a reused id must be left alone");

    // Never while the Evani that wrote the manifest still runs.
    let live = Manifest { app: Proc { pid: pb.0, start: pb.1 }, saved_ms: 0, sessions: vec![ManifestSession { root: Proc { pid: pb.0, start: pb.1 }, ..Default::default() }] };
    let r = manifest::reap(&live);
    assert!(r.previous_app_still_running && r.ended.is_empty());
    assert!(platform::alive(pb.0, pb.1));
    b.kill().unwrap();
    b.wait().unwrap();
}

#[cfg(windows)]
#[test]
fn launcher_starts_the_program_inside_the_session_job() {
    use procown::win::{pid_in_job, Job};
    let root = tmp("launch");
    let dir = root.join("t");
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let name = format!("Local\\EvaniTestSession-{}-{n}", std::process::id());
    let job = Job::create(Some(&name), true, false).unwrap();
    let mut launcher = Command::new(env!("CARGO_BIN_EXE_evani-launch"))
        .args(["--job", &name, "--"])
        .arg(fixture())
        .args(tree_args(1, 2, &dir, &["--quiet", "--breakaway"]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    wait_until("the launched tree", Duration::from_secs(20), || pid_files(&dir).len() >= 3 && dir.join("breakaway.txt").exists());
    let procs = pid_files(&dir);
    for (pid, _, kind) in &procs {
        assert!(pid_in_job(&job, *pid), "{pid} ({kind}) is outside the session job");
    }
    assert!(std::fs::read_to_string(dir.join("breakaway.txt")).unwrap().starts_with("refused"));
    // The SDK ends its "claude" process (here: the launcher): the program goes too.
    launcher.kill().unwrap();
    launcher.wait().unwrap();
    wait_until("the launched tree to end with its launcher", Duration::from_secs(10), || procs.iter().all(|(p, s, _)| !platform::alive(*p, *s)));
    assert_eq!(job.active(), 0);
}

/// Today's Electron app (DECISIONS.md E4): the launcher puts the program in
/// the app job, then the session job (nested inside it), then a private job
/// its children leave silently. So the program (the CLI) ends with the
/// launcher, while what it started stays in the session job for the owner.
#[cfg(windows)]
#[test]
fn launcher_nests_app_session_and_private_jobs() {
    use procown::win::{pid_in_job, Job, KILL_ON_CLOSE};
    let root = tmp("nest");
    let dir = root.join("t");
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let app_name = format!(r"Local\EvaniTestApp-{}-{n}", std::process::id());
    let session_name = format!(r"Local\EvaniTestSession-{}-{n}", std::process::id());
    let (app, _) = Job::create_with(Some(&app_name), KILL_ON_CLOSE).unwrap();
    let mut launcher = Command::new(env!("CARGO_BIN_EXE_evani-launch"))
        .args(["--app-job", &app_name, "--job", &session_name, "--"])
        .arg(fixture())
        .args(tree_args(1, 2, &dir, &["--quiet", "--breakaway"]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    wait_until("the launched tree", Duration::from_secs(20), || pid_files(&dir).len() >= 3 && dir.join("breakaway.txt").exists());
    let session = Job::open(&session_name).expect("the launcher made the session job");
    let procs = pid_files(&dir);
    for (pid, _, kind) in &procs {
        assert!(pid_in_job(&app, *pid), "{pid} ({kind}) is outside the app job");
        assert!(pid_in_job(&session, *pid), "{pid} ({kind}) is outside the session job");
    }
    assert!(!pid_in_job(&app, launcher.id()), "the launcher itself stays outside");
    // An explicit breakaway only leaves the private job (which allows it): the
    // session and app jobs don't, so the process stays in both.
    let b = std::fs::read_to_string(dir.join("breakaway.txt")).unwrap();
    if let Some(pid) = b.strip_prefix("escaped ").and_then(|p| p.trim().parse::<u32>().ok()) {
        assert!(pid_in_job(&session, pid) && pid_in_job(&app, pid), "the breakaway child {pid} left the session job");
    } else {
        assert!(b.starts_with("refused"), "{b}");
    }
    let (top, top_start, _) = procs.iter().find(|p| p.2 == "root").cloned().expect("the program");
    let kids: Vec<(u32, u64, String)> = procs.iter().filter(|p| p.0 != top).cloned().collect();
    // The SDK ends its "claude" process (here: the launcher): the program goes with it...
    launcher.kill().unwrap();
    launcher.wait().unwrap();
    wait_until("the program to end with its launcher", Duration::from_secs(10), || !platform::alive(top, top_start));
    // ...while its children are still the session's, for the owner to stop.
    std::thread::sleep(Duration::from_millis(500));
    for (pid, start, kind) in &kids {
        assert!(platform::alive(*pid, *start), "{pid} ({kind}) ended with the launcher; it should stay in the session job");
        assert!(pid_in_job(&session, *pid));
    }
    session.terminate(1).unwrap();
    wait_until("the session job to empty", Duration::from_secs(10), || kids.iter().all(|(p, s, _)| !platform::alive(*p, *s)));
    let _ = launcher.stderr.take();
}

// The form for a helper Evani.App runs itself (desktop control's driver):
// `--app-job A --below-normal -- prog`. The program and what it starts are in
// the app job and at below-normal priority from birth; ending the launcher
// ends the program.
#[cfg(windows)]
#[test]
fn launcher_app_job_only_below_normal() {
    use procown::win::{open_process, pid_in_job, Job, KILL_ON_CLOSE};
    use windows_sys::Win32::System::Threading::{GetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS, PROCESS_QUERY_LIMITED_INFORMATION};
    let root = tmp("below");
    let dir = root.join("t");
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let app_name = format!(r"Local\EvaniTestApp-{}-{n}", std::process::id());
    let (app, _) = Job::create_with(Some(&app_name), KILL_ON_CLOSE).unwrap();
    let mut launcher = Command::new(env!("CARGO_BIN_EXE_evani-launch"))
        .args(["--app-job", &app_name, "--below-normal", "--"])
        .arg(fixture())
        .args(tree_args(1, 1, &dir, &["--quiet"]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    wait_until("the launched tree", Duration::from_secs(20), || pid_files(&dir).len() >= 2);
    let procs = pid_files(&dir);
    for (pid, _, kind) in &procs {
        assert!(pid_in_job(&app, *pid), "{pid} ({kind}) is outside the app job");
        let h = open_process(*pid, PROCESS_QUERY_LIMITED_INFORMATION).expect("open it");
        assert_eq!(unsafe { GetPriorityClass(h.raw()) }, BELOW_NORMAL_PRIORITY_CLASS, "{pid} ({kind}) isn't below normal");
    }
    assert!(!pid_in_job(&app, launcher.id()), "the launcher itself stays outside");
    let (top, top_start, _) = procs.iter().min_by_key(|p| p.1).cloned().expect("the program"); // the first one started
    launcher.kill().unwrap();
    launcher.wait().unwrap();
    wait_until("the program to end with its launcher", Duration::from_secs(10), || !platform::alive(top, top_start));
    // What it started is the app job's (Evani.App ending ends it): end it here.
    app.terminate(1).unwrap();
    wait_until("the app job to empty", Duration::from_secs(10), || procs.iter().all(|(p, s, _)| !platform::alive(*p, *s)));
    let _ = launcher.stderr.take();
}

// evani-owner's line protocol (Windows): tests/ownership/owner_protocol.rs.
#[cfg(windows)]
#[path = "ownership/owner_protocol.rs"]
mod owner_protocol;
