// The engine's self-heal (DECISIONS.md, "The engine's own name and self-heal"):
// when the engine (the Node sidecar, Evani.App's main process) ends without
// saying goodbye, because another program closed it (a helper's
// "taskkill /IM node.exe", seen on 2026-10-15), Evani.App starts again by
// itself instead of quitting, and the app code picks the work back up.
//
// Only when all of these hold (decide below):
//   - the engine was connected, sent no "quit" or "exit" first, and its exit
//     code isn't 0 (a normal quit, app.exit, Restart & update say goodbye);
//   - not a smoke test or a headless test run (EVANI_ENGINE_RESTART_TEST=1
//     allows it in a headless test run, for the checks);
//   - no update is running (<profile>/update/update.lock) or asking the app to
//     quit (<profile>/update/quit-request);
//   - Windows isn't shutting down or signing out;
//   - fewer than MAX_RESTARTS in the last WINDOW_MS
//     (<profile>/rust-shell/engine-restarts.json). Beyond that the user gets a
//     plain message and the app ends: never a loop.
//
// The restart: <profile>/update/engine-restart.json ({at, pid, code}) for the
// app code (src/main/engineRestartCore.ts: resume work, one notice, no "Update
// now"), then the whole shell relaunches through app.relaunch's path
// (appsys::on_exit): the same exe and arguments (without evani:// links,
// already handled), so no pending update is applied.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::shell::{exit_app, Shell};

pub const MAX_RESTARTS: usize = 3;
pub const WINDOW_MS: u64 = 10 * 60 * 1000;
pub const MARKER: &str = "engine-restart.json";
const HISTORY: &str = "engine-restarts.json";

static GOODBYE: AtomicBool = AtomicBool::new(false);
static CONNECTED: AtomicBool = AtomicBool::new(false);

/// The engine said "quit" or "exit": its end is on purpose.
pub fn note_goodbye() {
    GOODBYE.store(true, Ordering::SeqCst);
}

/// A line came from the engine: it was up.
pub fn note_connected() {
    CONNECTED.store(true, Ordering::SeqCst);
}

/// Has the engine sent anything yet (visible.rs: did it ever start).
pub fn was_connected() -> bool {
    CONNECTED.load(Ordering::SeqCst)
}

#[derive(Debug, Clone, Default)]
pub struct Facts {
    pub goodbye: bool,
    pub connected: bool,
    pub code: i32,
    pub smoke: bool,
    pub headless: bool,
    /// EVANI_ENGINE_RESTART_TEST=1: a headless test run may restart.
    pub test_override: bool,
    /// update.lock or quit-request is there.
    pub updating: bool,
    pub shutting_down: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    /// End as before, for this reason.
    Quit(&'static str),
    Restart,
    /// Closed by surprise too often: a message, then end.
    TooMany,
}

/// The restart times (ms) still inside the window.
pub fn recent(history: &[u64], now: u64) -> Vec<u64> {
    history.iter().copied().filter(|t| *t <= now && now - *t < WINDOW_MS).collect()
}

pub fn decide(f: &Facts, history: &[u64], now: u64) -> Decision {
    if f.goodbye {
        return Decision::Quit("the engine said goodbye");
    }
    if f.code == 0 {
        return Decision::Quit("the engine ended normally");
    }
    if !f.connected {
        return Decision::Quit("the engine never connected");
    }
    if f.smoke {
        return Decision::Quit("a smoke test");
    }
    if f.headless && !f.test_override {
        return Decision::Quit("a test run");
    }
    if f.updating {
        return Decision::Quit("an update is running");
    }
    if f.shutting_down {
        return Decision::Quit("Windows is shutting down");
    }
    if recent(history, now).len() >= MAX_RESTARTS {
        return Decision::TooMany;
    }
    Decision::Restart
}

/// The relaunch's arguments: the shell's own, without evani:// links (handled
/// already) or a smoke test's flag.
pub fn relaunch_args(args: &[String]) -> Vec<String> {
    args.iter().filter(|a| !a.to_ascii_lowercase().starts_with("evani://") && a.as_str() != "--smoke-test").cloned().collect()
}

pub fn history_file(profile: &Path) -> PathBuf {
    profile.join("rust-shell").join(HISTORY)
}

pub fn marker_file(profile: &Path) -> PathBuf {
    profile.join("update").join(MARKER)
}

pub fn read_history(profile: &Path) -> Vec<u64> {
    std::fs::read_to_string(history_file(profile))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["restarts"].as_array().map(|a| a.iter().filter_map(Value::as_u64).collect()))
        .unwrap_or_default()
}

fn write_json(file: &Path, v: &Value) -> std::io::Result<()> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, v.to_string())?;
    std::fs::rename(&tmp, file)
}

/// Records this restart (keeping only the window's) and leaves the marker for the app code.
pub fn record_restart(profile: &Path, now: u64, pid: u32, code: i32) -> std::io::Result<()> {
    let mut list = recent(&read_history(profile), now);
    list.push(now);
    write_json(&history_file(profile), &json!({ "restarts": list }))?;
    write_json(&marker_file(profile), &json!({ "at": now, "pid": pid, "code": code }))
}

pub fn updating(profile: &Path) -> bool {
    let u = profile.join("update");
    u.join("update.lock").exists() || u.join("quit-request").exists()
}

fn shutting_down() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SHUTTINGDOWN};
        unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) != 0 }
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub const TOO_MANY: &str = "Evani.App's engine closed unexpectedly three times in ten minutes, so Evani.App has stopped instead of starting again.\n\nAnother program on this PC may be closing it, or it may have crashed. Open Evani.App again when you're ready: your work is saved and carries on when you do.";

fn tell_too_many() {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND};
        let wide = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
        let (t, title) = (wide(TOO_MANY), wide("Evani.App"));
        unsafe { MessageBoxW(std::ptr::null_mut(), t.as_ptr(), title.as_ptr(), MB_OK | MB_ICONWARNING | MB_SETFOREGROUND) };
    }
}

/// The engine is gone (router.rs, not while the shell itself quits): true when
/// the shell is restarting the app; false to end as before.
pub fn on_gone(app: &AppHandle, shell: &Arc<Shell>, pid: u32, code: i32) -> bool {
    let cfg = &shell.cfg;
    let facts = Facts {
        goodbye: GOODBYE.load(Ordering::SeqCst),
        connected: CONNECTED.load(Ordering::SeqCst),
        code,
        smoke: cfg.smoke,
        headless: cfg.headless,
        test_override: std::env::var("EVANI_ENGINE_RESTART_TEST").as_deref() == Ok("1"),
        updating: updating(&cfg.profile),
        shutting_down: shutting_down(),
    };
    let now = now_ms();
    match decide(&facts, &read_history(&cfg.profile), now) {
        Decision::Quit(why) => {
            eprintln!("[shell] the engine ended (code {code}); no restart: {why}");
            false
        }
        Decision::TooMany => {
            eprintln!("[shell] the engine was closed by surprise {MAX_RESTARTS} times in {} minutes: not restarting", WINDOW_MS / 60_000);
            if !cfg.headless {
                tell_too_many();
            }
            false
        }
        Decision::Restart => {
            if let Err(e) = record_restart(&cfg.profile, now, pid, code) {
                eprintln!("[shell] couldn't note the engine restart ({e}): quitting instead");
                return false;
            }
            eprintln!("[shell] the engine (pid {pid}) was closed by another program (code {code}): restarting Evani.App");
            crate::appsys::set_relaunch(cfg.exe.clone(), relaunch_args(&cfg.args));
            exit_app(app, 0);
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn killed() -> Facts {
        Facts { connected: true, code: 1, ..Facts::default() }
    }

    #[test]
    fn a_kill_by_another_program_restarts() {
        assert_eq!(decide(&killed(), &[], 1_000_000), Decision::Restart);
        assert_eq!(decide(&Facts { code: -1, ..killed() }, &[], 1_000_000), Decision::Restart, "Stop-Process's -1 too");
    }

    #[test]
    fn a_normal_end_never_restarts() {
        assert!(matches!(decide(&Facts { goodbye: true, ..killed() }, &[], 0), Decision::Quit(_)), "quit / exit said first");
        assert!(matches!(decide(&Facts { code: 0, ..killed() }, &[], 0), Decision::Quit(_)));
        assert!(matches!(decide(&Facts { connected: false, ..killed() }, &[], 0), Decision::Quit(_)), "never started: no loop");
        assert!(matches!(decide(&Facts { updating: true, ..killed() }, &[], 0), Decision::Quit(_)), "Restart & update");
        assert!(matches!(decide(&Facts { shutting_down: true, ..killed() }, &[], 0), Decision::Quit(_)));
        assert!(matches!(decide(&Facts { smoke: true, test_override: true, ..killed() }, &[], 0), Decision::Quit(_)));
        assert!(matches!(decide(&Facts { headless: true, ..killed() }, &[], 0), Decision::Quit(_)));
        assert_eq!(decide(&Facts { headless: true, test_override: true, ..killed() }, &[], 0), Decision::Restart);
    }

    #[test]
    fn at_most_three_in_ten_minutes() {
        let now = 100 * WINDOW_MS;
        let two = [now - 60_000, now - 120_000];
        assert_eq!(decide(&killed(), &two, now), Decision::Restart);
        let three = [now - 60_000, now - 120_000, now - WINDOW_MS + 1];
        assert_eq!(decide(&killed(), &three, now), Decision::TooMany);
        let old = [now - 60_000, now - 120_000, now - WINDOW_MS];
        assert_eq!(decide(&killed(), &old, now), Decision::Restart, "one fell out of the window");
    }

    #[test]
    fn the_restart_is_noted_and_kept_to_the_window() {
        let p = std::env::temp_dir().join(format!("evani-engine-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        let now = 50 * WINDOW_MS;
        std::fs::create_dir_all(p.join("rust-shell")).unwrap();
        std::fs::write(history_file(&p), json!({ "restarts": [now - 2 * WINDOW_MS, now - 1000] }).to_string()).unwrap();
        record_restart(&p, now, 4242, 1).unwrap();
        assert_eq!(read_history(&p), vec![now - 1000, now]);
        let m: Value = serde_json::from_str(&std::fs::read_to_string(marker_file(&p)).unwrap()).unwrap();
        assert_eq!((m["at"].as_u64(), m["pid"].as_u64(), m["code"].as_i64()), (Some(now), Some(4242), Some(1)));
        assert!(!updating(&p));
        std::fs::write(p.join("update").join("update.lock"), "").unwrap();
        assert!(updating(&p));
        let _ = std::fs::remove_dir_all(&p);
    }

    #[test]
    fn the_relaunch_skips_links_and_smoke() {
        let a: Vec<String> = ["--hidden", "evani://item/x", "EVANI://y", "--smoke-test", "--x=1"].iter().map(|s| s.to_string()).collect();
        assert_eq!(relaunch_args(&a), vec!["--hidden".to_string(), "--x=1".to_string()]);
    }
}
