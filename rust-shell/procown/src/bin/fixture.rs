// Harmless dummy process trees for the process-ownership tests (12, 13, 14).
// Nothing here touches a real provider, account or project.
//
//   procown-fixture tree <depth> <width> <dir> [--shell] [--node] [--detach]
//                        [--breakaway] [--orphan] [--quiet]
//       Every fixture process writes <dir>/<pid>.pid (its start time and
//       kind) and prints a tick every 500 ms (unless --quiet). Every command
//       line carries <dir>, so a scan by command line finds leftovers. A
//       process at depth d > 0 starts `width` plain children of depth d-1.
//       The options add, once, at the top only:
//         --shell      a child started through the system shell (cmd /c, sh -c)
//         --node       a child started by Node (libuv): it starts a normal and
//                      a detached fixture (Node's own job: does anything escape?)
//         --detach     a detached child (new process group / setsid)
//         --breakaway  an attempt to leave the job (CREATE_BREAKAWAY_FROM_JOB);
//                      the result goes to <dir>/breakaway.txt
//         --orphan     a child whose parent exits at once (its parent is gone)
//       The total number of fixture processes expected is written first to
//       <dir>/expect.txt. The detached child's tree starts windowless
//       (--no-window): with no console of its own, its console children would
//       otherwise each open a visible console window.
//
//   procown-fixture host <data> <n> <dir> [--reap-only] [--node]
//       A stand-in for the Evani shell: joins the app job, reaps what the last
//       run left (prints REAPED {json}), starts n sessions each running a
//       fixture tree in <dir>/s<i> (prints READY {json}), then waits forever.
//       With --reap-only it prints REAPED and OWNER, then exits.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use procown::platform;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("tree") => tree(&args[1..]),
        Some("spawn-and-exit") => spawn_and_exit(&args[1..]),
        Some("host") => host(&args[1..]),
        _ => {
            eprintln!("usage: procown-fixture tree <depth> <width> <dir> [options] | host <data> <n> <dir> [--reap-only] [--node]");
            std::process::exit(2);
        }
    }
}

fn has(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn me() -> PathBuf {
    std::env::current_exe().expect("own path")
}

/// Fixture processes in a plain tree of this depth and width.
fn plain_count(depth: u32, width: u32) -> u32 {
    if depth == 0 {
        1
    } else {
        1 + width * plain_count(depth - 1, width)
    }
}

fn write_pid_file(dir: &Path, kind: &str) {
    let pid = std::process::id();
    let start = platform::start_time(pid).unwrap_or(0);
    let _ = std::fs::write(dir.join(format!("{pid}.pid")), format!("{start}\n{kind}\n"));
}

fn tree_args(depth: u32, width: u32, dir: &Path, quiet: bool) -> Vec<String> {
    let mut a = vec!["tree".to_string(), depth.to_string(), width.to_string(), dir.to_string_lossy().to_string()];
    if quiet {
        a.push("--quiet".into());
    }
    a
}

fn plain(depth: u32, width: u32, dir: &Path, quiet: bool) -> Command {
    let mut c = Command::new(me());
    c.args(tree_args(depth, width, dir, quiet));
    c
}

fn tree(args: &[String]) {
    let depth: u32 = args.first().and_then(|s| s.parse().ok()).unwrap_or(0);
    let width: u32 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let dir = PathBuf::from(args.get(2).expect("dir"));
    let quiet = has(args, "--quiet");
    let _ = std::fs::create_dir_all(&dir);

    let sub = if depth > 0 { plain_count(depth - 1, width) } else { 0 };
    let shell = has(args, "--shell") && depth > 0;
    let node = has(args, "--node") && depth > 0;
    let detach = has(args, "--detach") && depth > 0;
    let orphan = has(args, "--orphan");
    let breakaway = has(args, "--breakaway");
    let top = shell || node || detach || orphan || breakaway;
    if top {
        // Fixture processes only (cmd, sh and node write no file).
        let expect = 1 + width * sub + if shell { sub } else { 0 } + if node { sub + 1 } else { 0 } + if detach { sub } else { 0 } + if orphan { 1 } else { 0 };
        let _ = std::fs::write(dir.join("expect.txt"), expect.to_string());
    }
    write_pid_file(&dir, if top { "root" } else { "plain" });

    // Under a detached process (no console): its console children would each
    // get a new, visible console window, so they start windowless.
    let no_window = has(args, "--no-window");
    let mut kids = Vec::new();
    if depth > 0 {
        for _ in 0..width {
            let mut c = plain(depth - 1, width, &dir, quiet);
            if no_window {
                windowless(&mut c);
            }
            if let Ok(c) = c.spawn() {
                kids.push(c);
            }
        }
    }
    if shell {
        let inner = tree_args(depth - 1, width, &dir, quiet);
        #[cfg(windows)]
        let c = {
            let mut c = Command::new("cmd");
            c.arg("/d").arg("/c").arg(me()).args(&inner);
            c
        };
        #[cfg(unix)]
        let c = {
            // `; :` keeps sh as a real parent (no exec of the last command).
            let mut c = Command::new("sh");
            c.arg("-c").arg("\"$0\" \"$@\"; :").arg(me()).args(&inner);
            c
        };
        let mut c = c;
        if let Ok(c) = c.spawn() {
            kids.push(c);
        }
    }
    if node {
        let script = "const cp=require('child_process');const [exe,...a]=process.argv.slice(1);\
            cp.spawn(exe,a,{stdio:'inherit'});\
            const d=a.slice(0,4);d[1]='0';d[2]='0';d.push('--quiet');\
            cp.spawn(exe,d,{detached:true,stdio:'ignore',windowsHide:true}).unref();\
            setInterval(()=>{},1e9);";
        let mut c = Command::new("node");
        c.arg("-e").arg(script).arg(me()).args(tree_args(depth - 1, width, &dir, quiet));
        if let Ok(c) = c.spawn() {
            kids.push(c);
        }
    }
    if detach {
        let mut c = plain(depth - 1, width, &dir, true);
        c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x8;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
            c.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
            c.arg("--no-window");
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                c.pre_exec(|| {
                    libc::setsid();
                    Ok(())
                });
            }
        }
        let _ = c.spawn();
    }
    if orphan {
        let mut c = Command::new(me());
        c.arg("spawn-and-exit").arg(&dir);
        if let Ok(mut c) = c.spawn() {
            let _ = c.wait();
        }
    }
    if breakaway {
        let result = try_breakaway(&dir);
        let _ = std::fs::write(dir.join("breakaway.txt"), result);
    }

    let mut n = 0u64;
    loop {
        if !quiet {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "tick {} {n}", std::process::id());
            let _ = out.flush();
        }
        n += 1;
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Started with no console window (and so are its own children).
fn windowless(c: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW).arg("--no-window");
    }
    #[cfg(unix)]
    let _ = c;
}

#[cfg(windows)]
fn try_breakaway(dir: &Path) -> String {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let mut c = Command::new(me());
    c.args(tree_args(0, 0, dir, true)).creation_flags(CREATE_BREAKAWAY_FROM_JOB).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    match c.spawn() {
        Ok(child) => format!("escaped {}", child.id()),
        Err(e) => format!("refused {}", e.raw_os_error().unwrap_or(0)),
    }
}

#[cfg(unix)]
fn try_breakaway(_dir: &Path) -> String {
    "not-applicable".into()
}

/// Starts one quiet fixture and exits, so the fixture's parent is gone.
fn spawn_and_exit(args: &[String]) {
    let dir = PathBuf::from(args.first().expect("dir"));
    let _ = plain(0, 0, &dir, true).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

fn host(args: &[String]) {
    let data = PathBuf::from(args.first().expect("data"));
    let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(1);
    let dir = PathBuf::from(args.get(2).expect("dir"));
    let _ = std::fs::create_dir_all(&dir);
    let own = procown::owner::init();
    let mut cfg = procown::Config::new(&data);
    cfg.limits.budget_pct = 100.0;
    cfg.stop_grace = Duration::from_secs(1);
    let m = procown::SessionManager::new(cfg);
    println!("REAPED {}", serde_json::to_string(&m.reaped).unwrap());
    if has(args, "--reap-only") {
        println!("OWNER {}", serde_json::json!({ "job": own.job_name, "problem": own.problem }));
        return;
    }
    procown::quit::install(m.clone());
    let mut sessions = Vec::new();
    for i in 0..n {
        let sdir = dir.join(format!("s{i}"));
        let mut a = tree_args(2, 2, &sdir, false);
        a.extend(["--shell", "--detach", "--orphan"].map(String::from));
        if has(args, "--node") {
            a.push("--node".into());
        }
        let spec = procown::SessionSpec {
            id: format!("test-{i}"),
            name: format!("Dummy session {i}"),
            provider: "test".into(),
            account: "nobody".into(),
            project_dir: dir.clone(),
            program: me(),
            args: a,
            env: vec![],
            bypass: i % 2 == 1,
        };
        match m.start(spec) {
            Ok(v) => sessions.push(serde_json::json!({ "id": v.id, "pid": v.pid, "dir": sdir })),
            Err(e) => {
                println!("FAILED {e}");
                std::process::exit(1);
            }
        }
    }
    println!("READY {}", serde_json::json!({ "app": std::process::id(), "job": own.job_name, "problem": own.problem, "sessions": sessions }));
    let _ = std::io::stdout().flush();
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}
