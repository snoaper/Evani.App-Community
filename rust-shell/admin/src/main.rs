// evani-admin: Evani.App's admin helper (Cargo.toml says what each mode does; docs/admin-prompts.md).
//   evani-admin --probe
//   evani-admin --broker --app-pid <Evani.App main process>          (Evani.App starts it; JSON lines on stdin/stdout)
//   evani-admin --helper --about "<Evani.App's words>" --pipe <name> --broker-pid <n> --app-pid <n> --idle-min <30-60> --mode session
//   evani-admin-risky-command --helper --about "<the command, in Evani.App's words>" ... --mode once   (M1)
// Debug builds only (tests; the code isn't compiled into a release build at all, N9): EVANI_ADMIN_TEST_DIRECT=1 starts
// the helper without Windows' prompt and lets it run un-elevated; EVANI_ADMIN_TEST_ROOT stands in for
// %ProgramData%\Evani.App (its admin-log, bin and switch folders, without their Administrators-only security);
// EVANI_ADMIN_TEST_IDLE_MS shortens the idle wait; EVANI_ADMIN_TEST_DIAL_DELAY_MS makes the helper wait before it dials.

fn main() {
    #[cfg(not(windows))]
    {
        eprintln!("evani-admin: Windows only");
        std::process::exit(2);
    }
    #[cfg(windows)]
    {
        // Before anything else can load a DLL: System32 only, and System32 as the working folder (M3).
        evani_admin::win::harden::early();
        std::process::exit(app::run());
    }
}

#[cfg(windows)]
mod app {
    use std::io::{BufRead, Write};
    use std::os::windows::io::IntoRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use evani_admin::deny::{self, Action};
    use evani_admin::proto::*;
    use evani_admin::win::audit::{iso_now, AuditLog};
    use evani_admin::win::pipe::{Descriptor, Line, LineReader, Pipe};
    use evani_admin::win::process::{self, Waited};
    use evani_admin::win::protect::{self, ADMIN_EXE, RISKY_EXE};
    use evani_admin::win::{elevate, firewall, harden, probe, run, token, trust, vouch, Handle};
    use serde_json::json;
    use windows_sys::Win32::Security::Cryptography::BCryptGenRandom;
    use windows_sys::Win32::Security::SetKernelObjectSecurity;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessId};

    // Which of the two programs this is: evani-admin.exe (probe, broker, session helper) or
    // evani-admin-risky-command.exe (the elevated half for one risky command only, M1).
    const BIN: &str = env!("CARGO_BIN_NAME");
    const RISKY_BIN: &str = "evani-admin-risky-command";
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DACL_SECURITY_INFORMATION: u32 = 0x4;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    // The test switches exist only in debug builds: in a release build these return "no" whatever the environment
    // says, and the names aren't even in the program (N9; package.mjs checks the release files).
    #[cfg(debug_assertions)]
    fn test_mode() -> bool {
        std::env::var("EVANI_ADMIN_TEST_DIRECT").as_deref() == Ok("1")
    }
    #[cfg(not(debug_assertions))]
    fn test_mode() -> bool {
        false
    }
    #[cfg(debug_assertions)]
    fn test_var(name: &str) -> Option<String> {
        if !test_mode() {
            return None;
        }
        std::env::var(format!("EVANI_ADMIN_TEST_{name}")).ok().filter(|v| !v.is_empty())
    }
    #[cfg(not(debug_assertions))]
    fn test_var(_name: &str) -> Option<String> {
        None
    }

    /// %ProgramData%\Evani.App (in test mode, the test's own folder).
    fn test_root() -> Option<PathBuf> {
        test_var("ROOT").map(PathBuf::from)
    }

    fn arg(args: &[String], name: &str) -> Option<String> {
        args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
    }

    fn emit(ev: &Event) {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(line(ev).as_bytes());
        let _ = out.flush();
    }

    fn fail(code: &str, why: &str) -> i32 {
        emit(&Event::Failed { code: code.into(), why: why.into() });
        0
    }

    pub fn run() -> i32 {
        let args: Vec<String> = std::env::args().collect();
        let risky = BIN == RISKY_BIN;
        match args.get(1).map(String::as_str) {
            Some("--probe") if !risky => {
                println!("{}", probe::probe());
                0
            }
            Some("--broker") if !risky => broker(&args),
            Some("--helper") => helper(&args),
            _ => {
                eprintln!("usage: evani-admin --probe | --broker --app-pid <pid>");
                2
            }
        }
    }

    fn random_secret() -> Option<String> {
        let mut b = [0u8; 32];
        let st = unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), b.len() as u32, 2) };
        (st == 0).then(|| to_hex(&b))
    }

    // Only the process's own owner may wait on it, query it or end it: no job (they run as the owner) can open the
    // broker to write into it or start a thread in it.
    fn harden_self() {
        if let Ok(sd) = Descriptor::from_sddl("D:P(A;;0x101001;;;OW)(A;;GA;;;SY)") {
            unsafe { SetKernelObjectSecurity(GetCurrentProcess(), DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd.ptr()) };
        }
    }

    // ---- The broker (un-elevated, Evani.App's child) ----

    fn broker(args: &[String]) -> i32 {
        let me = std::process::id();
        let Some(app_pid) = arg(args, "--app-pid").and_then(|s| s.parse::<u32>().ok()) else { return fail("args", "no --app-pid") };
        // Only Evani.App's own main process may use it: it must be this broker's parent...
        if process::parent_pid(me) != Some(app_pid) {
            return fail("parent", "the admin helper takes requests only from Evani.App's own main process");
        }
        // ...and the one feeding its input (S2): a program can name another process as a new process's parent, but it
        // can't make that process write to the new one.
        if process::stdin_server_pid() != Some(app_pid) {
            return fail("parent", "the admin helper takes requests only from Evani.App's own main process (its input comes from another program)");
        }
        let Ok(exe) = std::env::current_exe() else { return fail("launch", "can't find its own program") };
        let risky = exe.with_file_name(RISKY_EXE);
        // S1: both programs are held from now until this broker ends, so neither can be changed, renamed or deleted
        // while Evani.App checks them and Windows starts one.
        let Ok(_hold_admin) = process::lock_file(&exe) else { return fail("tampered", "the admin helper's program file couldn't be held unchanged") };
        let Ok(_hold_risky) = process::lock_file(&risky) else { return fail("no-helper", "the admin helper's risky-command program is missing") };
        // A broken signature stops it. A good one is still only the file's word about itself, never proof (S1):
        // Evani.App's own SHA-256 check is the one that counts.
        if trust::signature(&exe) == trust::Signed::Invalid || trust::signature(&risky) == trust::Signed::Invalid {
            return fail("tampered", "the admin helper program was changed after it was signed");
        }
        harden_self();
        emit(&Event::Ready { pid: me, test: test_mode() });
        let stdin = std::io::stdin();
        let mut lines = stdin.lock().lines();
        let start = match lines.next().and_then(|l| l.ok()).and_then(|l| serde_json::from_str::<Op>(&l).ok()) {
            Some(Op::Start { mode, about, idle_minutes, proof, vouch, expect, install, reason, pc }) => (mode, about, u64::from(idle_minutes.unwrap_or(45)).clamp(IDLE_MIN_MIN, JOB_IDLE_MAX_MIN), proof, vouch, expect, install, reason, pc),
            _ => return fail("args", "the first request must be start"),
        };
        let (mode, about, idle, proof, vouch_name, expect, install, reason, pc) = start;
        if !vouch::hex64(&proof) || !vouch::name_ok(&vouch_name, app_pid) || !vouch::hex64(&expect.admin) || !vouch::hex64(&expect.risky) {
            return fail("args", "the start request is missing Evani.App's proof or the helper's expected fingerprints");
        }
        // S1: unless this start copies the helper into its protected folder, it must already run from there.
        if !install && !test_mode() {
            if let Err(why) = protect::running_protected(&exe) {
                return fail("not-protected", &why);
            }
        }
        let target = if mode == Mode::Once { risky.clone() } else { exe.clone() };
        let (Ok(user), Some(secret)) = (token::user_sid(), random_secret()) else { return fail("pipe", "couldn't read this account or make a secret") };
        let name = pipe_name(me, &secret);
        let pipe = match Pipe::create_server(&name, &user) {
            Ok(p) => p,
            Err(e) => return fail("pipe", &format!("couldn't make the session's pipe: {e}")),
        };
        let mode_word = if mode == Mode::Once { "once" } else { "session" };
        // The about text comes first, where Windows' "Show more details" shows it: always Evani.App's own words.
        let params = format!("--helper --about {} --pipe {name} --broker-pid {me} --app-pid {app_pid} --idle-min {idle} --mode {mode_word}", about_quoted(&about));
        let helper = if test_mode() {
            match std::process::Command::new(&target).raw_arg(&params).creation_flags(CREATE_NO_WINDOW).spawn() {
                Ok(c) => Handle::new(c.into_raw_handle() as _),
                Err(e) => return fail("launch", &e.to_string()),
            }
        } else {
            match elevate::run_as_admin(&target, &params) {
                Ok(elevate::Launched::Started(h)) => Some(h),
                Ok(elevate::Launched::Declined) => return fail("declined", "Windows' admin prompt was answered No"),
                Err(e) => return fail("launch", &format!("Windows couldn't start the admin helper: {e}")),
            }
        };
        let Some(helper) = helper else { return fail("launch", "no handle to the admin helper") };
        let helper_pid = unsafe { GetProcessId(helper.raw()) };
        match pipe.connect(&[helper.raw()], 30_000) {
            Ok(evani_admin::win::pipe::Outcome::Done(_)) => {}
            Ok(evani_admin::win::pipe::Outcome::Signalled(_)) => return fail("launch", "the admin helper ended before it dialled in"),
            Ok(_) => return fail("timeout", "the admin helper didn't dial in"),
            Err(e) => return fail("pipe", &e.to_string()),
        }
        // The process at the other end must be the one Windows just started for us, running the program we named.
        if pipe.client_pid().ok() != Some(helper_pid) {
            return fail("peer", "another program dialled in to the admin pipe: refused");
        }
        match process::image_path(helper.raw()) {
            Ok(img) if process::same_file(&img, &target) => {}
            // N3: a program it can't read is refused, never let through.
            _ => return fail("peer", "the admin helper isn't the program it started: refused"),
        }
        let mut reader = LineReader::new(MAX_LINE);
        match reader.next(&pipe, &[helper.raw()], 15_000) {
            Ok(Line::Text(t)) => {
                if let Err(why) = check_hello(&t, &secret, helper_pid) {
                    return fail("peer", &format!("the admin helper's hello was refused ({why})"));
                }
            }
            _ => return fail("peer", "the admin helper didn't say hello"),
        }
        let welcome = Welcome { welcome: 1, proof, vouch: vouch_name, expect, install, reason, pc };
        if pipe.write_all(line(&welcome).as_bytes()).is_err() {
            return fail("pipe", "the admin helper went away");
        }
        // The helper's own checks (Evani.App's vouch, its protected copy, the switch's record, its log), then its word.
        match reader.next(&pipe, &[helper.raw()], 120_000) {
            Ok(Line::Text(t)) => match serde_json::from_str::<Event>(&t) {
                Ok(Event::Started { helper_pid: p, signed }) if p == helper_pid => emit(&Event::Started { helper_pid, signed }),
                Ok(Event::Failed { code, why }) => return fail(&code, &why),
                _ => return fail("peer", "the admin helper said something unexpected"),
            },
            _ => return fail("peer", "the admin helper ended before it was ready"),
        }
        let pipe = Arc::new(pipe);
        let from_helper = Arc::clone(&pipe);
        let mut rest = reader;
        std::thread::spawn(move || {
            loop {
                match rest.next(&from_helper, &[], u32::MAX) {
                    Ok(Line::Text(t)) => {
                        if let Ok(ev) = serde_json::from_str::<Event>(&t) {
                            emit(&ev);
                        }
                    }
                    _ => {
                        emit(&Event::Ended { why: "the admin helper ended".into() });
                        std::process::exit(0);
                    }
                }
            }
        });
        for l in lines {
            let Ok(l) = l else { break };
            match serde_json::from_str::<Op>(&l) {
                Ok(op @ (Op::Run { .. } | Op::Firewall { .. } | Op::FirewallRemove { .. } | Op::NoteRefusal { .. } | Op::SwitchOff)) => {
                    if pipe.write_all(line(&op).as_bytes()).is_err() {
                        break;
                    }
                }
                Ok(Op::Stop | Op::Bye) => {
                    let _ = pipe.write_all(line(&Op::Bye).as_bytes());
                    break;
                }
                _ => {}
            }
        }
        // Evani.App is done with it (switched off, quit or crashed): closing the pipe ends the helper.
        emit(&Event::Ended { why: "switched off".into() });
        0
    }

    // ---- The helper (elevated) ----

    fn install_root(exe: &Path) -> Option<PathBuf> {
        // <install>\resources\bin\evani-admin.exe
        let bin = exe.parent()?;
        let res = bin.parent()?;
        (bin.file_name()?.eq_ignore_ascii_case("bin") && res.file_name()?.eq_ignore_ascii_case("resources")).then(|| res.parent().map(Path::to_path_buf)).flatten()
    }

    /// One of the helper's own folders under Evani.App's ProgramData folder: made or checked as Administrators-only
    /// (protect.rs), or a plain folder under the test root.
    fn folder(sub: &str) -> std::io::Result<PathBuf> {
        match test_root() {
            Some(r) => {
                let d = r.join(sub);
                std::fs::create_dir_all(&d)?;
                Ok(d)
            }
            None => protect::ensure(sub),
        }
    }

    fn helper(args: &[String]) -> i32 {
        let me = std::process::id();
        let once = arg(args, "--mode").as_deref() == Some("once");
        // Each program has one job: the session's helper never runs a once-only command, and the risky-command
        // program never serves a session (so the name Windows showed always matches what it does).
        if once != (BIN == RISKY_BIN) {
            return 3;
        }
        let Some((named_broker, secret)) = arg(args, "--pipe").as_deref().and_then(parse_pipe_name) else { return 3 };
        let name = pipe_name(named_broker, &secret);
        let broker_pid = arg(args, "--broker-pid").and_then(|s| s.parse::<u32>().ok());
        let app_pid = arg(args, "--app-pid").and_then(|s| s.parse::<u32>().ok());
        let (Some(broker_pid), Some(app_pid)) = (broker_pid, app_pid) else { return 3 };
        if broker_pid != named_broker {
            return 3;
        }
        let idle_min = arg(args, "--idle-min").and_then(|s| s.parse::<u64>().ok()).unwrap_or(45).clamp(IDLE_MIN_MIN, JOB_IDLE_MAX_MIN);
        let mut idle = Duration::from_secs(idle_min * 60);
        if let Some(ms) = test_var("IDLE_MS").and_then(|s| s.parse::<u64>().ok()) {
            idle = Duration::from_millis(ms);
        }
        if !test_mode() && !token::is_elevated() {
            return 4;
        }
        let Ok(exe) = std::env::current_exe() else { return 5 };
        if trust::signature(&exe) == trust::Signed::Invalid {
            return 5;
        }
        // Its peer: the broker named in the pipe, running evani-admin.exe from this same folder, a child of
        // Evani.App's main process.
        let broker_exe = exe.with_file_name(ADMIN_EXE);
        let (Ok(broker), Ok(app)) = (process::open(broker_pid), process::open(app_pid)) else { return 6 };
        if !process::image_path(broker.raw()).map(|p| process::same_file(&p, &broker_exe)).unwrap_or(false) {
            return 7;
        }
        if process::parent_pid(broker_pid) != Some(app_pid) {
            return 8;
        }
        match (process::start_time(app.raw()), process::start_time(broker.raw())) {
            (Ok(a), Ok(b)) if a <= b => {}
            _ => return 8,
        }
        // S2's parent checks: the "app" is Evani.App's main program, started by Evani.App's shell from its folder.
        if !test_mode() && process::is_evani_main(app.raw(), app_pid).is_err() {
            return 8;
        }
        if let Some(ms) = test_var("DIAL_DELAY_MS").and_then(|s| s.parse::<u64>().ok()) {
            std::thread::sleep(Duration::from_millis(ms));
        }
        let Ok(pipe) = Pipe::open_client(&name, 10_000) else { return 9 };
        if pipe.server_pid().ok() != Some(broker_pid) {
            return 10;
        }
        if pipe.write_all(line(&Hello { hello: 1, secret: secret.clone(), pid: me }).as_bytes()).is_err() {
            return 9;
        }
        let stop = [app.raw(), broker.raw()];
        let mut reader = LineReader::new(MAX_LINE);
        let w = match reader.next(&pipe, &stop, 15_000) {
            Ok(Line::Text(t)) => match serde_json::from_str::<Welcome>(&t) {
                Ok(w) if w.welcome == 1 => w,
                _ => return 9,
            },
            _ => return 9,
        };
        let say_failed = |code: &str, why: &str| {
            let _ = pipe.write_all(line(&Event::Failed { code: code.into(), why: why.into() }).as_bytes());
        };
        // The admin log, before anything else: every refusal from here on is in it, and no elevated command runs
        // without it. A log folder something else made first is refused (S4).
        let log_dir = match folder("admin-log") {
            Ok(f) => f,
            Err(e) => {
                say_failed("log", &format!("the admin log can't be kept: {e}"));
                return 11;
            }
        };
        let log = if test_mode() {
            None
        } else {
            match AuditLog::open(log_dir.clone()) {
                Ok(l) => Some(l),
                Err(e) => {
                    say_failed("log", &format!("the admin log can't be kept: {e}"));
                    return 11;
                }
            }
        };
        let write = |v: serde_json::Value| match &log {
            Some(l) => {
                let _ = l.write(&v);
            }
            None => {
                // Tests only: a plain file in the test folder.
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_dir.join("admin-test.jsonl")) {
                    let _ = writeln!(f, "{v}");
                }
            }
        };
        let mode = if once { "once" } else { "session" };
        let refuse = |code: &str, why: &str, exit: i32| -> i32 {
            write(json!({ "at": iso_now(), "kind": "refused", "mode": mode, "rule": format!("session-{code}"), "why": why }));
            say_failed(code, why);
            exit
        };
        // S2: Evani.App's main process vouches for this broker (it started it and gave it this proof), or nothing is
        // served: a program that started its own broker never gets this.
        if let Err(why) = vouch::ask(&w.vouch, app_pid, broker_pid, me, &w.proof, &stop) {
            return refuse("vouch", &format!("Evani.App didn't vouch for the program that asked: {why}"), 12);
        }
        // S1: where it runs from. The first approved session copies both programs into Evani.App's protected folder
        // (after their SHA-256 matched Evani.App's own); every other start must already run from there.
        let from = if w.install {
            let bin = match folder("bin") {
                Ok(b) => b,
                Err(e) => return refuse("tampered", &format!("the protected folder can't be made: {e}"), 13),
            };
            let user = if test_mode() { None } else { token::user_sid().ok() };
            let expected = protect::Expected { admin: w.expect.admin.clone(), risky: w.expect.risky.clone() };
            if let Err(why) = protect::install(exe.parent().unwrap_or(Path::new(".")), &bin, &expected, user.as_deref()) {
                return refuse("tampered", &format!("the admin helper wasn't copied into its protected folder: {why}"), 13);
            }
            "install"
        } else {
            if !test_mode() {
                if let Err(why) = protect::running_protected(&exe) {
                    return refuse("not-protected", &why, 13);
                }
            }
            // Its own file against Evani.App's fingerprint. Only a belt to Evani.App's own check before the start:
            // a program's word about itself is never proof.
            let want = if once { &w.expect.risky } else { &w.expect.admin };
            if !harden::sha256_file(&exe).map(|h| same_secret(&h, want)).unwrap_or(false) {
                return refuse("tampered", "the admin helper doesn't match the one this version of Evani.App was built with", 13);
            }
            "protected"
        };
        // S6: the switch's record. Switching on in Evani.App's Settings writes it; any other start needs it.
        let sid = token::user_sid().unwrap_or_default();
        let switch_dir = match folder("switch") {
            Ok(d) => d,
            Err(e) => return refuse("switch", &format!("the switch's record can't be kept: {e}"), 14),
        };
        let record_user = if test_mode() { None } else { Some(sid.clone()) };
        if w.reason == "switch" {
            if let Err(e) = protect::write_marker(&switch_dir, record_user.as_deref(), &sid, &w.pc, &iso_now()) {
                return refuse("switch", &format!("the switch's record couldn't be written: {e}"), 14);
            }
            write(json!({ "at": iso_now(), "kind": "switch-on", "pc": w.pc }));
        } else if let Err(why) = protect::read_marker(&switch_dir, &sid, &w.pc, !test_mode()) {
            return refuse("switch", &format!("it wasn't switched on in Evani.App's Settings ({why})"), 14);
        }
        let signed = trust::signature(&exe).word();
        write(json!({ "at": iso_now(), "kind": "session-start", "mode": mode, "helperPid": me, "signed": signed, "from": from, "reason": w.reason, "about": arg(args, "--about").unwrap_or_default() }));
        if pipe.write_all(line(&Event::Started { helper_pid: me, signed: signed.into() }).as_bytes()).is_err() {
            write(json!({ "at": iso_now(), "kind": "session-end", "mode": mode, "why": "Evani.App went away" }));
            return 9;
        }
        let mut own: Vec<String> = vec![log_dir.to_string_lossy().into_owned()];
        if let Some(r) = log_dir.parent() {
            own.push(r.to_string_lossy().into_owned());
        }
        if let Some(root) = install_root(&exe) {
            own.push(root.to_string_lossy().into_owned());
        }
        let mut last = Instant::now();
        // S3: each phone yes for one always-ask command is honoured once in this session.
        let mut used_approvals: std::collections::HashSet<String> = std::collections::HashSet::new();
        let why = loop {
            let left = idle.saturating_sub(last.elapsed());
            let ms = left.as_millis().min(u32::MAX as u128 - 1) as u32;
            let op = match reader.next(&pipe, &stop, ms) {
                Ok(Line::Text(t)) => t,
                Ok(Line::Eof) => break "Evani.App closed the session".to_string(),
                Ok(Line::Timeout) => break format!("unused for {} minutes", idle.as_secs() / 60),
                Ok(Line::Signalled(_)) => break "Evani.App ended".to_string(),
                Ok(Line::TooLong) | Err(_) => break "a broken request".to_string(),
            };
            let reply = match serde_json::from_str::<Op>(&op) {
                Ok(Op::Run { id, command, cwd, timeout_ms, who, approval }) => {
                    // N4: only real work keeps the session open, never notes.
                    last = Instant::now();
                    Some(run_one(&id, &command, &cwd, timeout_ms, &who, approval.as_ref(), &mut used_approvals, once, &own, &stop, &write))
                }
                Ok(Op::Firewall { id, programs }) => {
                    last = Instant::now();
                    Some(match firewall::setup_script(&programs) {
                        Ok(s) => fixed(&id, &s, "firewall", &format!("Firewall set-up: {} program rule(s)", programs.len()), &stop, &write),
                        Err(e) => RunResult { id, exit: None, refused: "firewall".into(), why: e, ..Default::default() },
                    })
                }
                Ok(Op::FirewallRemove { id }) => {
                    last = Instant::now();
                    Some(fixed(&id, &firewall::remove_script(), "firewall", "Firewall set-up removed", &stop, &write))
                }
                Ok(Op::NoteRefusal { command, rule, why, who, at, kind, by, code, count, .. }) => {
                    let kind = note_kind(&kind);
                    write(json!({ "at": iso_now(), "kind": kind, "reportedBy": "evani-app", "notedAt": at, "command": keep_end(command, 4000), "rule": rule, "why": why, "who": who, "by": by, "code": code, "count": count }));
                    None
                }
                Ok(Op::SwitchOff) => {
                    let _ = std::fs::remove_file(switch_dir.join(protect::marker_name(&sid)));
                    write(json!({ "at": iso_now(), "kind": "switch-off" }));
                    None
                }
                Ok(Op::Bye | Op::Stop) => break "switched off".to_string(),
                _ => None,
            };
            if let Some(r) = reply {
                let ran = r.exit.is_some() || r.timed_out;
                if pipe.write_all(line(&Event::Result(r)).as_bytes()).is_err() {
                    break "Evani.App went away".to_string();
                }
                if !process::alive(app.raw()) || !process::alive(broker.raw()) {
                    break "Evani.App ended".to_string();
                }
                if once && ran {
                    break "its one command is done".to_string();
                }
            }
        };
        write(json!({ "at": iso_now(), "kind": "session-end", "mode": mode, "why": why }));
        0
    }

    #[allow(clippy::too_many_arguments)]
    fn run_one(
        id: &str,
        command: &str,
        cwd: &str,
        timeout_ms: u64,
        who: &Who,
        approval: Option<&RunApproval>,
        used: &mut std::collections::HashSet<String>,
        once: bool,
        own: &[String],
        stop: &[windows_sys::Win32::Foundation::HANDLE],
        write: &dyn Fn(serde_json::Value),
    ) -> RunResult {
        let mut mode = if once { "once" } else { "session" };
        let mut r = RunResult { id: id.into(), ..Default::default() };
        let mut phone_yes = serde_json::Value::Null;
        if command.trim().is_empty() || command.len() > MAX_COMMAND || command.contains('\0') {
            r.refused = "size".into();
            r.why = "empty or too long".into();
        } else if let Some(d) = deny::check(command, own) {
            r.refused = d.rule.clone();
            r.why = d.why.clone();
            // In a session, a windows-prompt rule (the always-ask list) runs only with the owner's yes for this exact
            // run on his phone, which names it by its fingerprint (worked out here, from the command, its folder and its
            // time limit: M3), once (S3), while fresh (S3), and only for a command that draws as what it is (M3);
            // otherwise it goes back to Evani.App, which asks for this command alone.
            if d.action == Action::WindowsPrompt && !once {
                let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t| t.as_millis() as u64).unwrap_or(0);
                let fingerprint = harden::fingerprint_hex(approval_text(command, cwd, timeout_ms).as_bytes());
                match check_approval(approval, command, cwd, fingerprint.as_deref(), now_ms, used) {
                    ApprovalCheck::Covers => {
                        let a = approval.expect("covered");
                        used.insert(a.id.clone());
                        phone_yes = json!({ "id": a.id, "by": a.by, "code": a.code, "at": a.at });
                        mode = "phone";
                        r.refused.clear();
                        r.why.clear();
                    }
                    ApprovalCheck::NotThisRun => r.needs_prompt = true,
                    ApprovalCheck::Hidden => {
                        r.refused = "hidden-characters".into();
                        r.why = "the command or its folder has invisible or reordering characters, so what the owner saw could differ from what runs".into();
                    }
                    ApprovalCheck::Used => {
                        r.refused = "approval-used".into();
                        r.why = "that phone yes was already used once".into();
                    }
                    ApprovalCheck::Old => {
                        r.refused = "approval-old".into();
                        r.why = "that phone yes is too old (or its time is wrong)".into();
                    }
                }
            } else if d.action == Action::WindowsPrompt {
                r.refused.clear();
                r.why.clear();
            }
        }
        if !r.refused.is_empty() {
            let kind = if r.needs_prompt { "needs-prompt" } else { "refused" };
            write(json!({ "at": iso_now(), "kind": kind, "mode": mode, "command": keep_end(command.to_string(), 4000), "rule": r.refused, "why": r.why, "who": who }));
            return r;
        }
        let timeout = Duration::from_millis(if timeout_ms == 0 { 10 * 60_000 } else { timeout_ms.clamp(1_000, 30 * 60_000) });
        let dir = (!cwd.is_empty()).then(|| PathBuf::from(cwd));
        // S4: in the log before it runs, so a command that ends the helper (or worse) still left its line.
        write(json!({ "at": iso_now(), "kind": "run-start", "mode": mode, "command": keep_end(command.to_string(), 4000), "cwd": cwd, "who": who, "approval": phone_yes }));
        match run::run_command(command, dir.as_deref(), timeout, stop) {
            Ok(ran) => {
                write(json!({ "at": iso_now(), "kind": "run", "mode": mode, "command": keep_end(command.to_string(), 4000), "cwd": cwd, "exit": ran.exit, "timedOut": ran.timed_out, "ms": ran.ms, "who": who, "approval": phone_yes }));
                r.exit = ran.exit;
                r.stdout = ran.stdout;
                r.stderr = ran.stderr;
                r.timed_out = ran.timed_out;
                r.ms = ran.ms;
                if ran.stopped_by.is_some() {
                    r.why = "Evani.App ended while it ran: it was stopped".into();
                }
            }
            Err(e) => {
                write(json!({ "at": iso_now(), "kind": "run", "mode": mode, "command": keep_end(command.to_string(), 4000), "exit": null, "why": e.to_string(), "who": who }));
                r.why = format!("couldn't start it: {e}");
            }
        }
        r
    }

    // The helper's own fixed scripts (the firewall set-up): never through the deny list, which refuses firewall rules.
    fn fixed(id: &str, script: &str, kind: &str, words: &str, stop: &[windows_sys::Win32::Foundation::HANDLE], write: &dyn Fn(serde_json::Value)) -> RunResult {
        let mut r = RunResult { id: id.into(), ..Default::default() };
        write(json!({ "at": iso_now(), "kind": "run-start", "why": words }));
        match run::run_command(script, None, Duration::from_secs(120), stop) {
            Ok(ran) => {
                write(json!({ "at": iso_now(), "kind": kind, "why": words, "exit": ran.exit, "ms": ran.ms }));
                r.exit = ran.exit;
                r.stdout = ran.stdout;
                r.stderr = ran.stderr;
                r.timed_out = ran.timed_out;
            }
            Err(e) => r.why = e.to_string(),
        }
        r
    }

    #[allow(dead_code)]
    fn waited(w: Waited) -> bool {
        matches!(w, Waited::Signalled(_))
    }

    // N9: in a release build the test switches don't exist, whatever the environment says
    // (`cargo test --release -p evani-admin` runs this; package.mjs also checks the built files for their names).
    #[cfg(all(test, not(debug_assertions)))]
    mod release_tests {
        #[test]
        fn release_builds_ignore_the_test_switches() {
            std::env::set_var("EVANI_ADMIN_TEST_DIRECT", "1");
            std::env::set_var("EVANI_ADMIN_TEST_ROOT", "C:\\x");
            assert!(!super::test_mode());
            assert_eq!(super::test_var("ROOT"), None);
        }
    }
}
