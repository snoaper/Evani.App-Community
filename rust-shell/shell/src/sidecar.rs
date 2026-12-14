// The Node sidecar: Evani.App's main-process code, unchanged, under Node
// (bridge/sidecar-boot.cjs answers require('electron') with the shim).
//
// One localhost TCP connection, opened by the sidecar, proven with a random
// token in its first line ({t:'hello', token} -> {t:'welcome'}); after that
// the link (link.rs) carries newline-delimited JSON both ways, in order.
//
// The sidecar is a plain child: it is in the app job from birth (owner.rs),
// so it and everything it starts end with the shell however the shell ends.
// On Windows it starts with CREATE_NO_WINDOW (a hidden console its children
// inherit, so none of them opens a visible window) and its stdout and stderr come through pipes to
// the shell's own stderr, each line marked [sidecar].

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::config::ShellConfig;
use crate::link::{Incoming, Link};

pub struct Sidecar {
    child: Mutex<Option<Child>>,
    /// Its exit code, once it has ended (1 when it ended without one: a signal).
    code: Mutex<Option<i32>>,
    pub pid: u32,
}

/// 128 random bits as hex (std's hasher keys come from the OS's randomness).
pub fn token() -> String {
    (0..2)
        .map(|i| {
            let mut h = RandomState::new().build_hasher();
            h.write_u64(i);
            h.write_u128(Instant::now().elapsed().as_nanos());
            format!("{:016x}", h.finish())
        })
        .collect()
}

/// Node's own flags, before the boot file. The owner's app (its real data folder, on the pinned
/// Node, which has the flag) starts with --disable-sigusr1: no other program can open a debugger
/// in it (Node's process._debugProcess, or SIGUSR1 off Windows) and run code there. Crash report,
/// 16 Nov 2026 ("ReferenceError: require is not defined" from an anonymous timer, 3 times): a
/// helper's probe had opened the running app's debugger to profile and patch it, and its own
/// line threw inside the owner's app (REPO-27). A test run's inspector port (EVANI_SIDECAR_INSPECT,
/// test runs only) is kept; another Node (EVANI_NODE) may predate the flag, so it gets none.
pub fn engine_flags(real_profile: bool, node_explicit: bool, inspect: Option<u16>) -> Vec<String> {
    match inspect {
        Some(p) => vec![format!("--inspect=127.0.0.1:{p}")],
        None if real_profile && !node_explicit => vec!["--disable-sigusr1".to_string()],
        None => Vec::new(),
    }
}

/// The sidecar's arguments after its boot file: the shell's own, as Electron's
/// main process would see them, without any --user-data-dir (the shell has
/// settled the profile); a smoke test gets --smoke-test and
/// --user-data-dir=<profile>, the form health.ts reads.
pub fn sidecar_args(cfg_args: &[String], smoke: bool, profile: &std::path::Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut skip_next = false;
    for a in cfg_args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "--user-data-dir" {
            skip_next = true;
            continue;
        }
        if a.starts_with("--user-data-dir=") {
            continue;
        }
        out.push(a.clone());
    }
    if smoke {
        if !out.iter().any(|a| a == "--smoke-test") {
            out.push("--smoke-test".into());
        }
        out.push(format!("--user-data-dir={}", profile.display()));
    }
    out
}

/// Copies one of the sidecar's pipes to the shell's stderr, line by line.
fn forward(pipe: impl Read + Send + 'static, name: &str) {
    let _ = std::thread::Builder::new().name(format!("sidecar-{name}")).spawn(move || {
        let mut r = BufReader::new(pipe);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match r.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            while matches!(buf.last(), Some(b'\n' | b'\r')) {
                buf.pop();
            }
            let line = String::from_utf8_lossy(&buf);
            // Its last lines, for the window log if it never connects (visible.rs).
            crate::visible::note_engine_line(&line);
            let mut err = std::io::stderr().lock();
            let _ = if line.starts_with("[sidecar]") { writeln!(err, "{line}") } else { writeln!(err, "[sidecar] {line}") };
        }
    });
}

impl Sidecar {
    /// Starts the sidecar and, once it has connected, attaches `link` to it:
    /// `apply` then gets every line it sends (link.rs), and finally one Gone
    /// (also when it never connects).
    pub fn start(cfg: &ShellConfig, os_dark: bool, link: Arc<Link>, mut apply: impl FnMut(Incoming) + Send + 'static) -> Result<Arc<Sidecar>, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("couldn't listen for the sidecar: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = token();
        let boot = cfg.bridge.join("sidecar-boot.cjs");
        let main = cfg.build.join("main").join("index.js");
        for f in [&boot, &main] {
            if !f.exists() {
                return Err(format!("missing {}", f.display()));
            }
        }
        let _ = std::fs::create_dir_all(&cfg.resources);
        let mut cmd = Command::new(&cfg.node);
        cmd.args(engine_flags(cfg.real_profile, cfg.node_explicit, cfg.sidecar_inspect));
        cmd.arg(&boot)
            .args(sidecar_args(&cfg.args, cfg.smoke, &cfg.profile))
            .current_dir(&cfg.root)
            .env("VIBEDECK_PROFILE", &cfg.profile)
            .env("EVANI_SHELL", "1")
            .env("EVANI_SHELL_EXE", &cfg.exe)
            // This exe answers `--disk-scan` (procown/src/diskscan.rs); an
            // older one would open a second app, so Node checks this first.
            .env("EVANI_SHELL_DISK_SCAN", "1")
            .env("EVANI_SHELL_RESOURCES", &cfg.resources)
            .env("EVANI_SHELL_PACKAGED", if cfg.packaged { "1" } else { "0" })
            .env("EVANI_NODE_PIN", &cfg.node_pin)
            .env("EVANI_BRIDGE_PORT", port.to_string())
            .env("EVANI_BRIDGE_TOKEN", &token)
            .env("EVANI_SIDECAR_MAIN", &main)
            .env("EVANI_SHELL_ROOT", &cfg.root)
            .env("EVANI_SHELL_DARK", if os_dark { "1" } else { "0" })
            // The shell has settled these: the sidecar sees only the result
            // (EVANI_* names would win over VIBEDECK_* ones in the app's code).
            .env_remove("EVANI_PROFILE")
            .env_remove("EVANI_HEADLESS")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if cfg.headless {
            cmd.env("VIBEDECK_HEADLESS", "1");
        } else {
            cmd.env_remove("VIBEDECK_HEADLESS");
        }
        if cfg.node_explicit {
            cmd.env("EVANI_NODE_EXPLICIT", "1");
        } else {
            cmd.env_remove("EVANI_NODE_EXPLICIT");
        }
        // Only the shell may say the profile is the real one (S5).
        if cfg.real_profile {
            cmd.env("EVANI_PROFILE_REAL", "1");
        } else {
            cmd.env_remove("EVANI_PROFILE_REAL");
        }
        // A side-by-side copy (the Beta): the app starts no work by itself
        // (src/main/sideBySide.ts). Only the shell says so.
        if crate::config::OWN_DATA_FOLDER.is_some_and(|s| !s.is_empty()) {
            cmd.env("EVANI_SIDE_BY_SIDE", "1");
        } else {
            cmd.env_remove("EVANI_SIDE_BY_SIDE");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW, not DETACHED_PROCESS: a detached node has no console, so
            // every console child it starts without windowsHide (cmd, powershell, git) got a
            // NEW visible console (owner's three stray windows, 1 Nov). With a hidden console
            // of its own, children inherit that and stay hidden.
            cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("couldn't start the sidecar ({}): {e}", cfg.node.display()))?;
        if let Some(out) = child.stdout.take() {
            forward(out, "stdout");
        }
        if let Some(err) = child.stderr.take() {
            forward(err, "stderr");
        }
        let pid = child.id();
        let me = Arc::new(Sidecar { child: Mutex::new(Some(child)), code: Mutex::new(None), pid });

        std::thread::Builder::new()
            .name("sidecar-accept".into())
            .spawn(move || {
                let Some(stream) = accept(&listener, &token, Duration::from_secs(60)) else {
                    return apply(Incoming::Gone { why: "the sidecar never connected".into() });
                };
                let _ = stream.set_nodelay(true);
                let reader = match stream.try_clone() {
                    Ok(r) => r,
                    Err(e) => return apply(Incoming::Gone { why: format!("socket: {e}") }),
                };
                if let Err(e) = link.attach(reader, stream, apply) {
                    eprintln!("[shell] couldn't start the link: {e}");
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(me)
    }

    /// The sidecar's exit code, waiting up to `timeout` for it to end.
    pub fn wait_code(&self, timeout: Duration) -> Option<i32> {
        let end = Instant::now() + timeout;
        loop {
            if let Some(c) = *self.code.lock().unwrap() {
                return Some(c);
            }
            {
                let mut slot = self.child.lock().unwrap();
                if let Some(child) = slot.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        let c = status.code().unwrap_or(1);
                        *self.code.lock().unwrap() = Some(c);
                        *slot = None;
                        return Some(c);
                    }
                }
            }
            if Instant::now() >= end {
                return None;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Ends the sidecar now, without its quit handlers: its code never finished
    /// loading (recovery.rs, 'start-failed'), so nothing of it may save.
    pub fn kill(&self) {
        let mut slot = self.child.lock().unwrap();
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let c = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
            *self.code.lock().unwrap() = Some(c);
        }
    }

    /// Asks the sidecar to quit (its before-quit handlers run), waits up to
    /// `grace`, then ends it.
    pub fn quit(&self, link: &Link, grace: Duration) {
        link.send_line(r#"{"t":"quit"}"#.into());
        if self.wait_code(grace).is_some() {
            return;
        }
        let mut slot = self.child.lock().unwrap();
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let c = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
            *self.code.lock().unwrap() = Some(c);
        }
    }
}

/// The first connection whose first line is hello with the right token.
fn accept(listener: &TcpListener, token: &str, wait: Duration) -> Option<TcpStream> {
    let end = Instant::now() + wait;
    listener.set_nonblocking(true).ok()?;
    while Instant::now() < end {
        match listener.accept() {
            Ok((mut stream, addr)) if addr.ip().is_loopback() => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                // Byte by byte, so nothing after the hello line is read here.
                let mut first = Vec::new();
                let mut b = [0u8; 1];
                while first.len() < 4096 {
                    match std::io::Read::read(&mut stream, &mut b) {
                        Ok(1) if b[0] == b'\n' => break,
                        Ok(1) => first.push(b[0]),
                        _ => break,
                    }
                }
                let ok = serde_json::from_slice::<serde_json::Value>(&first).ok().is_some_and(|v| v["t"] == "hello" && v["token"] == token);
                if ok && stream.write_all(b"{\"t\":\"welcome\"}\n").is_ok() {
                    let _ = stream.set_read_timeout(None);
                    return Some(stream);
                }
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_arguments() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let p = std::path::Path::new("P");
        assert_eq!(sidecar_args(&a(&["--smoke-test", "--user-data-dir=X"]), true, p), a(&["--smoke-test", "--user-data-dir=P"]));
        assert_eq!(sidecar_args(&a(&["--user-data-dir", "X", "--smoke-test"]), true, p), a(&["--smoke-test", "--user-data-dir=P"]));
        assert_eq!(sidecar_args(&a(&[]), true, p), a(&["--smoke-test", "--user-data-dir=P"]));
        // A normal run passes its arguments on (links, --hidden...), never a data folder.
        assert_eq!(sidecar_args(&a(&["evani://x", "--user-data-dir=X"]), false, p), a(&["evani://x"]));
    }

    #[test]
    fn the_owners_app_refuses_an_outside_debugger() {
        // The owner's own app on the pinned Node: no debugger can be opened on it from outside (REPO-27).
        assert_eq!(engine_flags(true, false, None), vec!["--disable-sigusr1".to_string()]);
        // Another Node (EVANI_NODE) may be older than the flag: started as before.
        assert!(engine_flags(true, true, None).is_empty());
        // Test copies as before; a test run's own inspector port (EVANI_SIDECAR_INSPECT) still works.
        assert!(engine_flags(false, false, None).is_empty());
        assert_eq!(engine_flags(false, false, Some(9333)), vec!["--inspect=127.0.0.1:9333".to_string()]);
    }
}
