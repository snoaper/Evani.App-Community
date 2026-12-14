// Evani.App's launcher and emergency window: the Stage 2 safety net's own
// program (docs/spec/update.md UPDATE-050…, docs/refactor/DECISIONS.md).
//
// It lives in its own folder, apart from the app (%LOCALAPPDATA%\Evani.App
// Safety\: evani-guard.exe, its own node.exe and a frozen copy of the updater
// in kit\, its own data in data\), shares no file with the app, and is never
// updated by an update: only rust-shell/safety/safety-net.mjs install, which
// needs the owner's click, refreshes it. The Start Menu opens Evani.App
// through it.
//
// Every start (the launcher):
//   1. An update cut off part-way (its journal, <data>/update/journal.json,
//      is there and its updater has gone: a power cut, a crash): put back first
//      with the journal's own updater files (--resume-interrupted).
//   2. Evani.App failed to start MAX_FAILED_LAUNCHES times in a row (the record
//      of versions, <data>/update/slots.json): the emergency window instead.
//   3. Otherwise start evani-shell.exe with the arguments it was given and
//      watch it: it says it is ready (EVANI_GUARD_BEACON, src/main/health.ts),
//      it ends before that (a failed start, or code 0: it handed over to a copy
//      already running), or it doesn't say so within the limit. A failed start
//      that makes it MAX_FAILED_LAUNCHES opens the emergency window by itself.
//
// The emergency window (--guard-emergency, or the above): plain Win32 (no
// WebView2, no Node, no app files), so it opens even when the app, its engine
// or its data are broken. Try again; Go back to the last good version (offered
// once Try again has failed: the owner's decision, Q-UPDATE-02); Start with
// risky features off (safe mode: --safe-start and every switch off,
// EVANI_SAFE_MODE=1); Show the last error report; Close.
//
// Its own options start with --guard- so everything else (evani:// links,
// --recovery, ...) goes to the app unchanged. Tests: EVANI_GUARD_INSTALL_DIR,
// EVANI_GUARD_DATA_DIR, EVANI_GUARD_TEST=1 (the window beyond every screen,
// never activated, no notepad), EVANI_GUARD_SHOT=<png, {n} numbered>,
// EVANI_GUARD_CLICK=<try,back,safe,report,close>, EVANI_GUARD_APP_ENV=<JSON
// object of extra variables for the app>, EVANI_GUARD_START_LIMIT_S.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod slots;
#[cfg(windows)]
mod window;

use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SHELL_EXE: &str = "evani-shell.exe";
const DEFAULT_START_LIMIT_S: u64 = 120;
const UPDATER_TIMEOUT: Duration = Duration::from_secs(20 * 60);

pub struct Paths {
    pub install: PathBuf,
    pub data: PathBuf,
    pub own: PathBuf,
}

impl Paths {
    fn shell_exe(&self) -> PathBuf {
        self.install.join(SHELL_EXE)
    }
    fn slots(&self) -> PathBuf {
        slots::file(&self.data)
    }
    fn journal(&self) -> PathBuf {
        self.data.join("update").join("journal.json")
    }
    fn own_data(&self) -> PathBuf {
        self.own.join("data")
    }
    fn stamp(&self) -> PathBuf {
        self.install.join("resources").join("app").join("out").join("main").join("vibedeck-build.json")
    }
    fn kept(&self) -> PathBuf {
        self.data.join("update").join("previous").join("previous.json")
    }
}

// ---- Small helpers ----

pub fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs();
    let (y, m, day) = civil_from_days((secs / 86_400) as i64);
    let rem = secs % 86_400;
    format!("{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, d.subsec_millis())
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn log(p: &Paths, line: &str) {
    let dir = p.own_data();
    let _ = std::fs::create_dir_all(&dir);
    let file = dir.join("guard.log");
    if std::fs::metadata(&file).map(|m| m.len() > 1_000_000).unwrap_or(false) {
        let _ = std::fs::rename(&file, dir.join("guard.log.old"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(f, "{} [{}] {}", now_iso(), std::process::id(), line);
    }
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn test_mode() -> bool {
    std::env::var("EVANI_GUARD_TEST").as_deref() == Ok("1")
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn update_slots(p: &Paths, f: impl FnOnce(Value) -> Value) -> Value {
    let file = p.slots();
    let next = f(slots::read(&file, &now_iso()));
    if let Err(e) = slots::write(&file, &next) {
        log(p, &format!("couldn't write the record of versions ({}): {e}", file.display()));
    }
    next
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code) != 0;
        CloseHandle(h);
        ok && code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn alive(pid: u32) -> bool {
    std::path::Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(windows)]
fn hidden(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn hidden(cmd: &mut Command) -> &mut Command {
    cmd
}

// ---- The updater's files (to put an update back, or go back a version) ----

/// A Node to run the updater with: the launcher's own first (it works when the install is half-changed).
fn node_for(p: &Paths, journal: Option<&Value>) -> Option<PathBuf> {
    let mut list = vec![p.own.join("node.exe"), p.install.join("node.exe"), p.data.join("update").join("runtime").join("node.exe")];
    if let Some(j) = journal {
        for k in ["aside", "asidePlanned"] {
            if let Some(a) = j.pointer(&format!("/run/{k}")).and_then(Value::as_str) {
                list.push(Path::new(a).join("node.exe"));
            }
        }
    }
    list.into_iter().find(|n| n.is_file())
}

/// Runs the updater with `args`; its exit code and its last lines.
fn run_updater(p: &Paths, script: &Path, journal: Option<&Value>, args: &[&str]) -> (Option<i32>, String) {
    let Some(node) = node_for(p, journal) else {
        return (None, "there's no Node to run the updater with".into());
    };
    let mut cmd = Command::new(&node);
    cmd.arg(script).args(args).args(["--install-dir"]).arg(&p.install).args(["--data-dir"]).arg(&p.data);
    hidden(&mut cmd);
    log(p, &format!("running {} {} {:?}", node.display(), script.display(), args));
    let out = match cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn() {
        Ok(child) => {
            let started = Instant::now();
            let id = child.id();
            let waiter = std::thread::spawn(move || child.wait_with_output());
            while !waiter.is_finished() && started.elapsed() < UPDATER_TIMEOUT {
                std::thread::sleep(Duration::from_millis(250));
            }
            if !waiter.is_finished() {
                log(p, &format!("the updater (pid {id}) ran too long; leaving it"));
                return (None, "the updater ran too long".into());
            }
            match waiter.join() {
                Ok(Ok(o)) => o,
                _ => return (None, "the updater couldn't be watched".into()),
            }
        }
        Err(e) => return (None, format!("the updater didn't start: {e}")),
    };
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let tail: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(4)..].join(" / ");
    log(p, &format!("the updater ended with {:?}: {tail}", out.status.code()));
    (out.status.code(), tail)
}

/// The launcher's frozen updater (kit\), else the one kept after the last update that worked.
fn kit_script(p: &Paths) -> Option<PathBuf> {
    [p.own.join("kit").join("shell-updater.mjs"), p.data.join("update").join("shell-updater").join("shell-updater.mjs")].into_iter().find(|f| f.is_file())
}

/// Step 1: an update cut off part-way is put back. None: nothing to do, or done; Some(why): it couldn't be.
fn resume_if_cut_off(p: &Paths) -> Option<String> {
    let j = read_json(&p.journal())?;
    let pid = j.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
    // Hours old with the same number running means that number is another program now
    // (updateJournal.mjs isInterrupted decides the same way).
    let fresh = std::fs::metadata(p.journal()).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(3 * 3600));
    if pid != 0 && alive(pid) && fresh {
        log(p, &format!("an update is running (pid {pid}); leaving it to finish"));
        return None;
    }
    let run_id = j.get("runId").and_then(Value::as_str).unwrap_or("?").to_string();
    log(p, &format!("the update {run_id} was cut off (phase {}); putting the previous version back", j.get("phase").and_then(Value::as_str).unwrap_or("?")));
    let script = j
        .get("kit")
        .and_then(Value::as_str)
        .map(|k| Path::new(k).join("shell-updater.mjs"))
        .filter(|f| f.is_file())
        .or_else(|| kit_script(p));
    let Some(script) = script else {
        return Some("an update was cut off part-way, and the files to put it back are missing".into());
    };
    let (code, tail) = run_updater(p, &script, Some(&j), &["--resume-interrupted", "--no-launch", "--no-progress-window", "--source", "guard"]);
    if p.journal().exists() {
        Some(format!("an update was cut off part-way and couldn't be put back by itself ({})", if tail.is_empty() { format!("exit code {code:?}") } else { tail }))
    } else {
        None
    }
}

// ---- Starting Evani.App and watching it ----

pub enum Outcome {
    Ok,
    Neutral(String),
    Failed { why: String, ended: bool },
}

fn build_of(p: &Paths) -> Value {
    let s = read_json(&p.stamp()).unwrap_or(Value::Null);
    json!({ "fingerprint": s.get("fingerprint").cloned().unwrap_or(Value::Null), "version": s.get("version").cloned().unwrap_or(Value::Null) })
}

pub fn launch_and_watch(p: &Paths, args: &[String], safe: bool) -> Outcome {
    let exe = p.shell_exe();
    let now = now_iso();
    if !exe.is_file() {
        let why = "Evani.App's program is missing from its folder".to_string();
        log(p, &format!("missing: {}", exe.display()));
        update_slots(p, |s| slots::ended(slots::started(s, &now, &Value::Null), &now_iso(), "failed", &why));
        return Outcome::Failed { why, ended: true };
    }
    let build = build_of(p);
    update_slots(p, |s| slots::started(s, &now, &build));
    let beacon = p.data.join("update").join(format!("guard-beacon-{}.json", std::process::id()));
    let _ = std::fs::create_dir_all(beacon.parent().unwrap());
    let _ = std::fs::remove_file(&beacon);
    let mut cmd = Command::new(&exe);
    // The app gets none of the launcher's own input and output: it outlives the launcher.
    cmd.args(args).env("EVANI_GUARD_BEACON", &beacon).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    if safe {
        cmd.arg("--safe-start").env("EVANI_SAFE_MODE", "1");
    }
    if let Some(Value::Object(extra)) = std::env::var("EVANI_GUARD_APP_ENV").ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        for (k, v) in extra {
            if let Some(v) = v.as_str() {
                cmd.env(k, v);
            }
        }
    }
    if let Some(home) = env_path("USERPROFILE").or_else(|| env_path("HOME")) {
        cmd.current_dir(home);
    }
    log(p, &format!("starting {}{} {:?}", exe.display(), if safe { " in safe mode" } else { "" }, args));
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let why = format!("Evani.App couldn't be started ({e})");
            update_slots(p, |s| slots::ended(s, &now_iso(), "failed", &why));
            return Outcome::Failed { why, ended: true };
        }
    };
    let limit = Duration::from_secs(std::env::var("EVANI_GUARD_START_LIMIT_S").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_START_LIMIT_S));
    let started = Instant::now();
    let outcome = loop {
        std::thread::sleep(Duration::from_millis(250));
        if let Some(b) = read_json(&beacon) {
            if b.get("ok").and_then(Value::as_bool) == Some(true) {
                break Outcome::Ok;
            }
            let first = b.pointer("/errors/0").and_then(Value::as_str).unwrap_or("a fatal error").lines().next().unwrap_or("").chars().take(200).collect::<String>();
            break Outcome::Failed { why: format!("it reported an error while starting: {first}"), ended: false };
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                break match status.code() {
                    Some(0) => Outcome::Neutral("it closed before it said it was ready (a normal close, or it handed over to a copy already running)".into()),
                    Some(c) => Outcome::Failed { why: format!("it stopped while starting (exit code {c})"), ended: true },
                    None => Outcome::Failed { why: "it stopped while starting".into(), ended: true },
                };
            }
            Ok(None) => {}
            Err(_) => {}
        }
        if started.elapsed() > limit {
            break Outcome::Failed { why: format!("it didn't say it was ready within {} seconds", limit.as_secs()), ended: false };
        }
    };
    let _ = std::fs::remove_file(&beacon);
    let (kind, why) = match &outcome {
        Outcome::Ok => ("ok", String::new()),
        Outcome::Neutral(w) => ("neutral", w.clone()),
        Outcome::Failed { why, .. } => ("failed", why.clone()),
    };
    log(p, &format!("start outcome: {kind}{}{}", if why.is_empty() { "" } else { ": " }, why));
    update_slots(p, |s| slots::ended(s, &now_iso(), kind, &why));
    outcome
}

// ---- The emergency window's state and actions ----

/// The kept earlier version's name, when there is one (previousVersion.mjs previous.json).
pub fn kept_version(p: &Paths) -> Option<String> {
    let r = read_json(&p.kept())?;
    let label = r.get("label").and_then(Value::as_str).or_else(|| r.get("version").and_then(Value::as_str))?;
    Some(label.to_string())
}

fn emergency_state(p: &Paths) -> Value {
    read_json(&p.own_data().join("emergency.json")).unwrap_or_else(|| json!({}))
}

fn set_emergency_state(p: &Paths, v: Value) {
    let _ = std::fs::create_dir_all(p.own_data());
    let _ = std::fs::write(p.own_data().join("emergency.json"), serde_json::to_vec_pretty(&v).unwrap_or_default());
}

/// The newest error report: the updater's, else the app's own error log.
pub fn last_report(p: &Paths) -> Option<PathBuf> {
    let mut reports: Vec<PathBuf> = std::fs::read_dir(p.data.join("update-reports"))
        .map(|d| d.filter_map(|e| e.ok()).map(|e| e.path()).filter(|f| f.extension().is_some_and(|x| x == "md")).collect())
        .unwrap_or_default();
    reports.sort();
    reports.pop().or_else(|| Some(p.data.join("logs").join("app-errors.log")).filter(|f| f.is_file())).or_else(|| Some(p.own_data().join("guard.log")).filter(|f| f.is_file()))
}

pub enum Choice {
    TryAgain,
    GoBack,
    SafeMode,
    ShowReport,
}

pub enum Reply {
    Done(String),
    Message { text: String, back: bool },
}

/// What a button does (run off the window's thread).
pub fn act(p: &Paths, args: &[String], choice: Choice) -> Reply {
    let back_now = |p: &Paths| emergency_state(p).get("triedAgainFailed").and_then(Value::as_bool) == Some(true) && kept_version(p).is_some();
    let resolved = |p: &Paths, how: &str| {
        update_slots(p, |s| slots::resolved(s, &now_iso(), how));
        set_emergency_state(p, json!({}));
        log(p, &format!("resolved from the emergency window: {how}"));
    };
    match choice {
        Choice::TryAgain => match launch_and_watch(p, args, false) {
            Outcome::Ok => {
                resolved(p, "Try again");
                Reply::Done("Evani.App started.".into())
            }
            Outcome::Neutral(_) => Reply::Done("Evani.App is open.".into()),
            Outcome::Failed { why, .. } => {
                set_emergency_state(p, json!({ "triedAgainFailed": true, "at": now_iso(), "why": why }));
                let kept = kept_version(p);
                Reply::Message {
                    text: match &kept {
                        Some(k) => format!("Trying again didn't work: {why}. You can now go back to the last good version ({k})."),
                        None => format!("Trying again didn't work: {why}. There's no earlier version kept on this PC to go back to; try safe mode, or send the error report."),
                    },
                    back: kept.is_some(),
                }
            }
        },
        Choice::GoBack => {
            let Some(kept) = kept_version(p) else {
                return Reply::Message { text: "There's no earlier version kept on this PC to go back to.".into(), back: false };
            };
            let Some(script) = kit_script(p) else {
                return Reply::Message { text: "The files to go back with are missing from the safety net's folder.".into(), back: back_now(p) };
            };
            let (code, tail) = run_updater(p, &script, None, &["--recover", "--no-launch", "--no-progress-window", "--source", "emergency"]);
            if code != Some(0) {
                return Reply::Message { text: format!("Going back to {kept} didn't work ({}). Show the last error report says what happened.", if tail.is_empty() { "no details".into() } else { tail }), back: true };
            }
            match launch_and_watch(p, args, false) {
                Outcome::Ok | Outcome::Neutral(_) => {
                    resolved(p, &format!("went back to {kept}"));
                    Reply::Done(format!("Went back to {kept}, and Evani.App started."))
                }
                Outcome::Failed { why, .. } => Reply::Message { text: format!("Went back to {kept}, but it didn't start either: {why}. Try safe mode."), back: false },
            }
        }
        Choice::SafeMode => match launch_and_watch(p, args, true) {
            Outcome::Ok | Outcome::Neutral(_) => {
                resolved(p, "safe mode");
                Reply::Done("Evani.App started in safe mode, with risky features off.".into())
            }
            Outcome::Failed { why, .. } => Reply::Message { text: format!("Safe mode didn't start either: {why}."), back: back_now(p) },
        },
        Choice::ShowReport => match last_report(p) {
            Some(f) => {
                log(p, &format!("showing the report {}", f.display()));
                if !test_mode() {
                    let _ = Command::new("notepad.exe").arg(&f).spawn();
                }
                Reply::Message { text: format!("Opened the last error report ({}).", f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()), back: back_now(p) }
            }
            None => Reply::Message { text: "There's no error report yet.".into(), back: back_now(p) },
        },
    }
}

fn emergency(p: &Paths, args: Vec<String>, why: &str) -> i32 {
    log(p, &format!("emergency window: {why}"));
    update_slots(p, |s| slots::emergency_opened(s, &now_iso(), why));
    #[cfg(windows)]
    {
        let back = emergency_state(p).get("triedAgainFailed").and_then(Value::as_bool) == Some(true) && kept_version(p).is_some();
        window::run(p, args, why, back)
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        eprintln!("Evani.App couldn't start: {why}. (The emergency window is Windows-only until Stage 8.)");
        1
    }
}

fn status(p: &Paths) -> Value {
    let s = slots::read(&p.slots(), &now_iso());
    json!({
        "install": p.install, "data": p.data, "own": p.own,
        "decision": match slots::decide(&s) { slots::Decision::Launch => "launch".to_string(), slots::Decision::Emergency(w) => format!("emergency: {w}") },
        "failedInARow": slots::failed_in_a_row(&s),
        "journal": p.journal().exists(),
        "kept": kept_version(p),
        "kit": kit_script(p),
        "node": node_for(p, None),
        "slots": s
    })
}

fn main() {
    let mut app_args: Vec<String> = vec![];
    let (mut install, mut data, mut emergency_why, mut want_status) = (env_path("EVANI_GUARD_INSTALL_DIR"), env_path("EVANI_GUARD_DATA_DIR"), None::<String>, false);
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--guard-install-dir" => install = it.next().map(PathBuf::from),
            "--guard-data-dir" => data = it.next().map(PathBuf::from),
            "--guard-emergency" => emergency_why = Some(emergency_why.unwrap_or_else(|| "you opened the emergency window".into())),
            "--guard-why" => emergency_why = it.next(),
            "--guard-status" => want_status = true,
            _ => app_args.push(a),
        }
    }
    let local = env_path("LOCALAPPDATA").unwrap_or_else(|| PathBuf::from("."));
    let roaming = env_path("APPDATA").unwrap_or_else(|| PathBuf::from("."));
    let own = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)).unwrap_or_else(|| PathBuf::from("."));
    let p = Paths { install: install.unwrap_or_else(|| local.join("Evani.App")), data: data.unwrap_or_else(|| roaming.join("Evani.App")), own };

    if want_status {
        println!("{}", serde_json::to_string_pretty(&status(&p)).unwrap_or_default());
        return;
    }
    log(&p, &format!("start: install {}, data {}, args {:?}", p.install.display(), p.data.display(), app_args));
    if let Some(why) = emergency_why {
        std::process::exit(emergency(&p, app_args, &why));
    }
    if let Some(why) = resume_if_cut_off(&p) {
        std::process::exit(emergency(&p, app_args, &why));
    }
    let s = slots::read(&p.slots(), &now_iso());
    if let slots::Decision::Emergency(why) = slots::decide(&s) {
        std::process::exit(emergency(&p, app_args, &why));
    }
    match launch_and_watch(&p, &app_args, false) {
        Outcome::Failed { why, ended } => {
            let s = slots::read(&p.slots(), &now_iso());
            // Opened by itself once the starts that failed make the limit, and only when the app has
            // ended (one still up shows its own recovery screen; the next start opens this window).
            if ended && slots::failed_in_a_row(&s) >= slots::MAX_FAILED_LAUNCHES {
                std::process::exit(emergency(&p, app_args, &format!("Evani.App didn't start {} times in a row; the last time {why}", slots::failed_in_a_row(&s))));
            }
        }
        Outcome::Ok | Outcome::Neutral(_) => {}
    }
}
