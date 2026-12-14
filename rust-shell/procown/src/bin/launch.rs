// evani-launch: starts one provider program inside a session's ownership,
// for code that spawns it itself (stage 2: the Agent SDK's
// spawnClaudeCodeProcess hook in the Node sidecar calls this instead of the
// CLI). The program runs directly (no shell), arguments as given, stdio
// inherited, environment unchanged; its exit code is passed back.
//
//   evani-launch --app-job <app job> --job <session job> -- <program> [args...]   (Windows)
//       Today's Electron app (DECISIONS.md E4): the Agent SDK runs this as its
//       "claude" executable. The program is started suspended (no console
//       window), put in the app job, then in the session job (made if the
//       owner hasn't made it yet; it nests inside the app job), then in a
//       private kill-on-close job, and only then let run: it and all it starts
//       are owned before its first instruction. The private job lets the
//       program's children leave it silently, so they stay in the session job
//       only: ending this launcher (the SDK's abort) ends the program, while
//       what the session left running is the owner's to stop. stdout is never
//       written here (it is the CLI's stream-json). If a job can't be joined,
//       the program still runs and the reason goes to stderr.
//
//   evani-launch --app-job <app job> [--below-normal] -- <program> [args...]   (Windows)
//       The same without a session job: a helper Evani.App itself runs on an
//       agent's behalf (desktop control's driver, cuaDriver.ts) ends with
//       Evani.App, and with this launcher. `--below-normal` lowers its priority
//       before it runs.
//
//   ... [--work-job <work job>] [--quiet] [--idle] ...                (Windows)
//       "Keep my mouse and apps smooth" (procown/src/smooth.rs): the program
//       also joins the shared work job the owner caps (after the app job,
//       before the session job, which then nests in it); `--quiet` gives it
//       very low disk and low memory priority, all before it runs. `--idle`
//       (older apps' GPU helpers) now means below normal: never idle priority.
//       Older launchers ignore these flags.
//
//   evani-launch --job <session job name> -- <program> [args...]     (Windows)
//       The Rust shell's form: joins the named session job, then a private
//       kill-on-close job inside it, then starts the program: it and all it
//       starts are in the session job from birth, and if this launcher is
//       ended, the program and everything it started go with it.
//
//   evani-launch [--group <pgid>] [--marker <value>] -- <program> [args...]  (Unix)
//       Joins the session's process group (or leads a new one), adds the
//       EVANI_SESSION_OWNER marker, then becomes the program (exec).
//
//   evani-launch --watch <app pid> --data <dir>                       (Unix)
//       macOS has no kill-on-close: this small watcher waits for Evani to end
//       (kqueue NOTE_EXIT; Linux: polling) and, if it ended without stopping
//       its sessions (a crash), reaps every session in <dir>/sessions.json
//       straight away instead of at the next launch.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = run(&args).unwrap_or_else(|e| {
        eprintln!("evani-launch: {e}");
        127
    });
    std::process::exit(code);
}

fn arg(args: &[String], k: &str) -> Option<String> {
    let end = args.iter().position(|a| a == "--").unwrap_or(args.len());
    args[..end].iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned()
}

#[cfg(windows)]
fn arg_flag(args: &[String], k: &str) -> bool {
    let end = args.iter().position(|a| a == "--").unwrap_or(args.len());
    args[..end].iter().any(|a| a == k)
}

fn program(args: &[String]) -> Result<(String, Vec<String>), String> {
    let i = args.iter().position(|a| a == "--").ok_or("missing -- <program>")?;
    let prog = args.get(i + 1).ok_or("missing program after --")?.clone();
    Ok((prog, args[i + 2..].to_vec()))
}

#[cfg(windows)]
fn run(args: &[String]) -> Result<i32, String> {
    use procown::win::Job;
    if let Some(app) = arg(args, "--app-job") {
        return run_owned(&app, arg(args, "--job").as_deref(), args);
    }
    let name = arg(args, "--job").ok_or("--job <name> is required on Windows")?;
    let (prog, rest) = program(args)?;
    let session = Job::open(&name).map_err(|e| format!("can't open {name}: {e}"))?;
    session.assign_current().map_err(|e| format!("can't join {name}: {e}"))?;
    drop(session);
    let mine = Job::create(None, true, false).map_err(|e| e.to_string())?;
    mine.assign_current().map_err(|e| e.to_string())?;
    let status = std::process::Command::new(&prog).args(&rest).status().map_err(|e| format!("can't start {prog}: {e}"))?;
    // `mine` closes as this process ends; anything the program left is ended.
    Ok(status.code().unwrap_or(1))
}

/// The Electron app's form (E4): suspended, app job, session job, private job, run.
#[cfg(windows)]
fn run_owned(app: &str, session: Option<&str>, args: &[String]) -> Result<i32, String> {
    use procown::win::{self, Job, KILL_ON_CLOSE, SILENT_BREAKAWAY_OK};
    use std::os::windows::io::AsRawHandle;
    let (prog, rest) = program(args)?;
    let mut cmd = std::process::Command::new(&prog);
    cmd.args(&rest);
    let mut child = win::spawn_suspended(&mut cmd, true).map_err(|e| format!("can't start {prog}: {e}"))?;
    let ph = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    let mut problems: Vec<String> = Vec::new();
    // `--below-normal`: a helper Evani.App runs for itself (desktop control's
    // driver) keeps the PC smooth; set before it runs, so what it starts inherits it.
    // `--idle` (a GPU helper, from older apps) means below normal too: lowering a
    // helper never means idle priority (the 18 Nov 2026 freezes: an idle thread
    // holding a driver lock waited seconds for a core; procown/src/qos.rs).
    let class = if arg_flag(args, "--idle") || arg_flag(args, "--below-normal") {
        Some(procown::smooth::BELOW_NORMAL_CLASS)
    } else {
        None
    };
    if let Some(c) = class {
        if let Err(e) = procown::smooth::set_priority_class(ph, c) {
            problems.push(format!("couldn't lower its priority: {e}"));
        }
    }
    // `--quiet`: very low disk and low memory priority; Windows passes both on
    // to everything it starts (smooth.rs).
    if arg_flag(args, "--quiet") {
        if let Err(e) = procown::smooth::set_io_priority(ph, true) {
            problems.push(format!("couldn't lower its disk priority: {e}"));
        }
        if let Err(e) = procown::smooth::set_memory_priority(ph, true) {
            problems.push(format!("couldn't lower its memory priority: {e}"));
        }
    }
    match Job::open(app) {
        Ok(a) => {
            if let Err(e) = a.assign(ph) {
                problems.push(format!("couldn't join the app job {app}: {e}"));
            }
        }
        Err(e) => problems.push(format!("couldn't open the app job {app}: {e}")),
    }
    // `--work-job`: the shared work job the owner caps (smooth.rs), nested in
    // the app job, with the session job nested in it. Held until the program
    // ends, so its name lasts while anything of it runs.
    let _work = match arg(args, "--work-job") {
        Some(name) => match Job::open_or_create(&name) {
            Ok(w) => {
                if let Err(e) = w.assign(ph) {
                    problems.push(format!("couldn't join the work job {name}: {e}"));
                }
                Some(w)
            }
            Err(e) => {
                problems.push(format!("couldn't open the work job {name}: {e}"));
                None
            }
        },
        None => None,
    };
    // Held until the program ends, so the session's job outlives an owner restart.
    let _session = match session {
        Some(name) => match Job::create_with(Some(name), KILL_ON_CLOSE) {
            Ok((j, _)) => {
                if let Err(e) = j.assign(ph) {
                    problems.push(format!("couldn't join the session job {name}: {e}"));
                }
                Some(j)
            }
            Err(e) => {
                problems.push(format!("couldn't make the session job {name}: {e}"));
                None
            }
        },
        None => None,
    };
    // Ends the program when this launcher is ended; its children leave it.
    let _mine = match Job::create_with(None, KILL_ON_CLOSE | SILENT_BREAKAWAY_OK) {
        Ok((j, _)) => {
            if let Err(e) = j.assign(ph) {
                problems.push(format!("couldn't join a private job: {e}"));
            }
            Some(j)
        }
        Err(e) => {
            problems.push(format!("couldn't make a private job: {e}"));
            None
        }
    };
    for p in &problems {
        eprintln!("evani-launch: {p}; the program runs anyway (today's behaviour)");
    }
    if let Err(e) = win::resume_threads(child.id()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("couldn't let {prog} run: {e}"));
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    Ok(status.code().unwrap_or(1))
}

#[cfg(unix)]
fn run(args: &[String]) -> Result<i32, String> {
    if let Some(app) = arg(args, "--watch") {
        let app: i32 = app.parse().map_err(|_| "bad --watch pid")?;
        let data = std::path::PathBuf::from(arg(args, "--data").ok_or("--data <dir> is required with --watch")?);
        watch(app);
        if let Some(m) = procown::manifest::load(&data.join("sessions.json")) {
            let r = procown::manifest::reap(&m);
            eprintln!("evani-launch: Evani ended; ended {} leftover processes", r.ended.len());
        }
        return Ok(0);
    }
    use std::os::unix::process::CommandExt;
    let (prog, rest) = program(args)?;
    let group: i32 = arg(args, "--group").and_then(|g| g.parse().ok()).unwrap_or(0);
    if unsafe { libc::setpgid(0, group) } != 0 && group != 0 {
        // The session's group is gone (its leader ended): lead a new one.
        unsafe { libc::setpgid(0, 0) };
    }
    let mut cmd = std::process::Command::new(&prog);
    cmd.args(&rest);
    if let Some(m) = arg(args, "--marker") {
        cmd.env(procown::session::MARKER_ENV, m);
    }
    let e = cmd.exec();
    Err(format!("can't start {prog}: {e}"))
}

#[cfg(target_os = "macos")]
fn watch(pid: i32) {
    unsafe {
        let kq = libc::kqueue();
        if kq < 0 {
            return poll(pid);
        }
        let mut ev: libc::kevent = std::mem::zeroed();
        ev.ident = pid as libc::uintptr_t;
        ev.filter = libc::EVFILT_PROC;
        ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
        ev.fflags = libc::NOTE_EXIT;
        if libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) < 0 {
            libc::close(kq);
            return poll(pid);
        }
        let mut out: libc::kevent = std::mem::zeroed();
        while libc::kevent(kq, std::ptr::null(), 0, &mut out, 1, std::ptr::null()) < 0 {}
        libc::close(kq);
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn watch(pid: i32) {
    poll(pid)
}

#[cfg(unix)]
fn poll(pid: i32) {
    while unsafe { libc::kill(pid, 0) } == 0 {
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}
