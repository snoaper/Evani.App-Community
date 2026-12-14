// Updates for an installed copy (tauri-plugin-updater; DECISIONS.md S8 and
// "Trial c"). The app's own update code (src/main/appUpdate.ts) runs unchanged:
// bridge/shim/updater.cjs gives it an electron-updater look-alike that calls
// these ops.
//
//   update.check {feed?}      -> null, or {version, current, notes, date}
//                                The feed and public key come from
//                                tauri.conf.json. Test runs only (never a copy
//                                on the real profile) may give another feed, and
//                                EVANI_UPDATE_TEST_PUBKEY replaces the key.
//   update.download {}        -> {version, bytes} once the file is downloaded
//                                and its signature checked; meanwhile notes
//                                "update.progress" {percent, transferred, total,
//                                bytesPerSecond}
//   update.install {when, restart}
//                                when "quit": install as the shell exits (a
//                                normal quit, or the app's quitAndInstall);
//                                when "now": the shell shuts down and installs.
//                                restart: start the new version afterwards.
//
// The downloaded installer stays in memory until it's installed (the plugin's
// own design): it's checked once, on download, and never read back from disk.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Builder, RunEvent, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::link::Reply;
use crate::router::not_available;
use crate::shell::Shell;

pub const PREFIX: &str = "update.";

struct State {
    /// The newer version the last check found.
    found: Option<Update>,
    /// Downloaded and checked, waiting to be installed.
    ready: Option<(Update, Vec<u8>)>,
    /// Install as the shell exits: Some(restart afterwards).
    on_exit: Option<bool>,
}

static STATE: Mutex<State> = Mutex::new(State { found: None, ready: None, on_exit: None });
static DOWNLOADING: AtomicBool = AtomicBool::new(false);
static SHELL: OnceLock<Arc<Shell>> = OnceLock::new();

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    b.plugin(tauri_plugin_updater::Builder::new().build()).plugin(
        tauri::plugin::Builder::<Wry, ()>::new("evani-update-on-exit")
            .on_event(|_app, event| {
                if let RunEvent::Exit = event {
                    install_on_exit();
                }
            })
            .build(),
    )
}

pub fn setup(_app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let _ = SHELL.set(shell.clone());
    // Update folders a card couldn't clean up (update_card.rs).
    crate::update_card::sweep_later();
    Ok(())
}

pub fn call(app: &AppHandle, shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
    // Test runs: dev and test copies, which never use the real profile (config.rs, S5).
    let test_run = !shell.cfg.real_profile;
    match name {
        "check" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { reply.done(check(&app, test_run, &args).await) });
        }
        "download" => {
            let shell = shell.clone();
            tauri::async_runtime::spawn(async move { reply.done(download(&shell).await) });
        }
        "install" => reply.done(install(shell, &args)),
        _ => reply.err(not_available(PREFIX, name)),
    }
}

/// Why a check failed, worded so the app's update code (appUpdateCore.ts
/// quietUpdateError) knows the two harmless cases by Electron's words: the
/// feed can't be reached (offline, or a test feed that isn't running) and no
/// update file there yet. Both leave the app idle and quiet, looked at again later.
fn check_error(e: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error as E;
    let why = match e {
        E::Reqwest(r) if r.is_connect() || r.is_timeout() => Some(CheckFailure::Offline),
        E::ReleaseNotFound => Some(CheckFailure::NotPublished),
        _ => None,
    };
    check_error_text(why, &e.to_string())
}

#[derive(Clone, Copy)]
enum CheckFailure {
    Offline,
    NotPublished,
}

fn check_error_text(why: Option<CheckFailure>, raw: &str) -> String {
    match why {
        Some(CheckFailure::Offline) => format!("net::ERR_CONNECTION_FAILED: couldn't reach the update feed ({raw})"),
        Some(CheckFailure::NotPublished) => format!("HttpError: 404: no update file on the feed yet ({raw})"),
        None => raw.to_string(),
    }
}

#[cfg(test)]
mod check_error_tests {
    use super::*;

    #[test]
    fn quiet_failures_use_the_words_the_app_knows() {
        // appUpdateCore.ts quietUpdateError: net::ERR_CONNECTION_* is "offline", HttpError: 404 "not published".
        assert!(check_error_text(Some(CheckFailure::Offline), "error sending request").starts_with("net::ERR_CONNECTION_FAILED"));
        assert!(check_error_text(Some(CheckFailure::NotPublished), "Could not fetch a valid release JSON from the remote").starts_with("HttpError: 404"));
        assert_eq!(check_error_text(None, "signature mismatch"), "signature mismatch");
    }
}

/// A feed a test run may use instead of the configured one: https anywhere,
/// http only on this PC (as appUpdateCore.ts safeFeedUrl).
fn test_feed(feed: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(feed).map_err(|e| format!("The update feed {feed:?} isn't an address: {e}"))?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    match url.scheme() {
        "https" => Ok(url),
        "http" if local => Ok(url),
        _ => Err(format!("The update feed {feed:?} must be https, or http on this PC.")),
    }
}

/// The feeds in tauri.conf.json (plugins.updater.endpoints).
fn configured_feeds(app: &AppHandle) -> Vec<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|e| e.as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}

async fn check(app: &AppHandle, test_run: bool, args: &Value) -> Result<Value, String> {
    if DOWNLOADING.load(Ordering::SeqCst) {
        return Err("An update is downloading.".into());
    }
    let mut b = app.updater_builder();
    // A feed that is already the configured one needs no override (an installed
    // test build is pointed at its own baked-in feed with EVANI_UPDATE_URL).
    let feed = args.get("feed").and_then(Value::as_str).filter(|s| !s.is_empty() && !configured_feeds(app).iter().any(|e| e == s));
    if let Some(feed) = feed {
        if !test_run {
            return Err("Another update feed is only for test runs.".into());
        }
        b = b.endpoints(vec![test_feed(feed)?]).map_err(|e| e.to_string())?;
    }
    if test_run {
        if let Some(key) = std::env::var("EVANI_UPDATE_TEST_PUBKEY").ok().filter(|k| !k.trim().is_empty()) {
            b = b.pubkey(key.trim());
        }
    }
    let updater = b.build().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| check_error(&e))?;
    let info = found.as_ref().map(|u| {
        json!({
            "version": u.version,
            "current": u.current_version,
            "notes": u.body,
            "date": u.raw_json.get("pub_date").cloned().unwrap_or(Value::Null),
        })
    });
    STATE.lock().unwrap().found = found;
    Ok(info.unwrap_or(Value::Null))
}

async fn download(shell: &Arc<Shell>) -> Result<Value, String> {
    let update = {
        let st = STATE.lock().unwrap();
        if let Some((u, _)) = &st.ready {
            return Ok(json!({ "version": u.version, "ready": true }));
        }
        st.found.clone().ok_or("There's no update to download: check first.")?
    };
    if DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Err("The update is already downloading.".into());
    }
    let started = Instant::now();
    let mut last = Instant::now() - Duration::from_secs(1);
    let mut last_percent = -1i64;
    let mut transferred: u64 = 0;
    let result = update
        .download(
            |chunk, total| {
                transferred += chunk as u64;
                let percent = total.filter(|t| *t > 0).map(|t| (transferred as f64 * 100.0 / t as f64).min(100.0));
                let whole = percent.map(|p| p as i64).unwrap_or(-1);
                // At most four notes a second, and one per whole percent.
                if last.elapsed() >= Duration::from_millis(250) && whole != last_percent {
                    last = Instant::now();
                    last_percent = whole;
                    let secs = started.elapsed().as_secs_f64().max(0.001);
                    shell.note(
                        "update.progress",
                        json!({ "percent": percent.unwrap_or(0.0), "transferred": transferred, "total": total, "bytesPerSecond": (transferred as f64 / secs) as u64 }),
                    );
                }
            },
            || {},
        )
        .await;
    DOWNLOADING.store(false, Ordering::SeqCst);
    // The plugin has checked the signature against the configured key by now.
    let bytes = result.map_err(|e| e.to_string())?;
    let size = bytes.len();
    shell.note("update.progress", json!({ "percent": 100.0, "transferred": size, "total": size, "bytesPerSecond": 0 }));
    let version = update.version.clone();
    STATE.lock().unwrap().ready = Some((update, bytes));
    Ok(json!({ "version": version, "bytes": size }))
}

fn install(_shell: &Arc<Shell>, args: &Value) -> Result<Value, String> {
    let restart = args.get("restart").and_then(Value::as_bool).unwrap_or(true);
    let when = args.get("when").and_then(Value::as_str).unwrap_or("quit");
    let mut st = STATE.lock().unwrap();
    let version = match &st.ready {
        Some((u, _)) => u.version.clone(),
        None => return Err("There's no downloaded update to install.".into()),
    };
    match when {
        "quit" => {
            st.on_exit = Some(restart);
            Ok(json!({ "version": version, "when": "quit", "restart": restart }))
        }
        "now" => {
            st.on_exit = Some(restart);
            drop(st);
            // Off the link's thread: shutting down waits for the sidecar
            // (install_on_exit shuts down, once the update card is up).
            std::thread::spawn(install_on_exit);
            Ok(json!({ "version": version, "when": "now", "restart": restart }))
        }
        _ => Err(format!("update.install: when is \"quit\" or \"now\", not {when:?}")),
    }
}

/// The shell is ending: run the downloaded installer if one is waiting for it,
/// then end this process. The Evani update card (update_card.rs) comes up
/// first, so it shows from the moment the app closes until the new version is up.
fn install_on_exit() {
    let (version, bytes, restart) = {
        let mut st = STATE.lock().unwrap();
        let Some(restart) = st.on_exit.take() else { return };
        let Some((update, bytes)) = st.ready.take() else { return };
        (update.version, bytes, restart)
    };
    let folder = match crate::update_card::new_folder(&version) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("[updater] the installer didn't start: {e}");
            return;
        }
    };
    let mut card = crate::update_card::start(&folder, &version, restart);
    // The sidecar and sessions end first (shutdown waits for the sidecar), so
    // nothing in the install folder is still open when the installer writes it.
    if let Some(shell) = SHELL.get() {
        shell.shutdown("update");
    }
    eprintln!("[updater] installing {version} ({})", if restart { "then starting it" } else { "without starting it" });
    // The safety net (Stage 2, UPDATE-024): through the updater this install carries, so the new
    // version is checked (smoke test, the automatic check, a healthy start, its trial) and the
    // previous one put back by itself if it fails, as Restart & update does on the owner's PC.
    // An install without it (older layout) runs the installer on its own, as before.
    if let Some(shell) = SHELL.get() {
        match run_updater(&folder, &version, &bytes, restart, shell) {
            Ok((pid, start, progress, runs_from)) => {
                if let Some(c) = card.as_mut() {
                    c.via_updater(&progress, &runs_from);
                    c.installer_started(pid, start);
                }
                std::process::exit(0)
            }
            Err(e) => eprintln!("[updater] the updater didn't start ({e}); the installer runs on its own"),
        }
    }
    match run_installer(&folder, &version, &bytes, restart) {
        Ok((pid, start)) => {
            if let Some(c) = card.as_mut() {
                c.installer_started(pid, start);
            }
            std::process::exit(0)
        }
        Err(e) => {
            eprintln!("[updater] the installer didn't start: {e}");
            if let Some(c) = card.as_mut() {
                c.installer_failed(&e);
            }
        }
    }
}

/// Starts the NSIS installer with the plugin's own arguments for an update
/// (tauri-plugin-updater's updater_parameters: passive, /UPDATE, /R to start
/// the new version), but outside the app's job: the plugin's ShellExecute
/// would leave it in the job, which ends it when this process ends (procown).
/// Passive, not silent (/S): a question box it may need still shows; the card
/// hides only its progress window and reads its bar. Its process id and start time.
#[cfg(windows)]
fn run_installer(dir: &std::path::Path, version: &str, bytes: &[u8], restart: bool) -> Result<(u32, Option<u64>), String> {
    use std::os::windows::io::AsRawHandle;
    let safe: String = version.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')).collect();
    let exe = dir.join(format!("evani-app-{safe}-setup.exe"));
    std::fs::write(&exe, bytes).map_err(|e| format!("{}: {e}", exe.display()))?;
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["/P", "/UPDATE"]);
    if restart {
        cmd.args(["/R", "/ARGS"]);
    }
    let child = procown::platform::spawn_outward(&mut cmd).map_err(|e| format!("{}: {e}", exe.display()))?;
    let start = procown::win::creation_time(child.as_raw_handle() as _);
    Ok((child.id(), start))
}

#[cfg(not(windows))]
fn run_installer(_dir: &std::path::Path, _version: &str, _bytes: &[u8], _restart: bool) -> Result<(u32, Option<u64>), String> {
    Err("Installing an update here is for Windows only so far.".into())
}

/// Copies a folder's files (and its subfolders') into `to`.
fn copy_dir(from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for e in std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?.flatten() {
        let (a, b) = (e.path(), to.join(e.file_name()));
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            copy_dir(&a, &b)?;
        } else {
            std::fs::copy(&a, &b).map_err(|e| format!("{}: {e}", a.display()))?;
        }
    }
    Ok(())
}

/// Starts this install's updater (resources/app/resources/updater/shell-updater.mjs, copied out to
/// <data>/update/runtime/ with Node, since the install folder is replaced) on the downloaded
/// installer, outside the app's job: it waits for this process to end, moves the install aside,
/// runs the installer silently, checks the new version and starts it, or puts the previous
/// version back. Its process, start time, progress file and the folder it runs from.
#[cfg(windows)]
fn run_updater(dir: &std::path::Path, version: &str, bytes: &[u8], restart: bool, shell: &Shell) -> Result<(u32, Option<u64>, std::path::PathBuf, std::path::PathBuf), String> {
    use std::os::windows::io::AsRawHandle;
    let cfg = &shell.cfg;
    let from = cfg.resources.join("app").join("resources").join("updater");
    if !from.join("shell-updater.mjs").is_file() || !from.join("updateJournal.mjs").is_file() {
        return Err("this install carries no safety-net updater".into());
    }
    let install = cfg.exe.parent().ok_or("no install folder")?.to_path_buf();
    let runtime = cfg.profile.join("update").join("runtime");
    let kit = runtime.join("updater");
    let _ = std::fs::remove_dir_all(&kit);
    copy_dir(&from, &kit)?;
    let node = runtime.join("node.exe");
    std::fs::copy(&cfg.node, &node).map_err(|e| format!("{}: {e}", node.display()))?;
    let safe: String = version.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')).collect();
    let exe = dir.join(format!("evani-app-{safe}-setup.exe"));
    std::fs::write(&exe, bytes).map_err(|e| format!("{}: {e}", exe.display()))?;
    let mut cmd = std::process::Command::new(&node);
    cmd.arg(kit.join("shell-updater.mjs"))
        .args(["--pid", &std::process::id().to_string(), "--kill-after-wait", "--source", "download", "--no-progress-window"])
        .arg("--install-dir")
        .arg(&install)
        .arg("--data-dir")
        .arg(&cfg.profile)
        .arg("--prepared-installer")
        .arg(&exe)
        .current_dir(&runtime);
    if !restart {
        cmd.arg("--no-launch");
    }
    if cfg.headless {
        cmd.arg("--headless");
    }
    // None of the app's own settings (its bridge, its profile pin, the launcher's beacon) reach the
    // updater or the new version; the user's own (another update feed, say) do, as with the installer.
    for (k, _) in std::env::vars_os() {
        if app_own_setting(&k.to_string_lossy()) {
            cmd.env_remove(k);
        }
    }
    let child = procown::platform::spawn_outward(&mut cmd).map_err(|e| format!("{}: {e}", node.display()))?;
    let start = procown::win::creation_time(child.as_raw_handle() as _);
    Ok((child.id(), start, cfg.profile.join("update").join("progress.json"), runtime))
}

/// A setting the running app, its sidecar or its launcher put in this process's environment, which
/// would point the updater or the new version at this run's files: the same names the updater's
/// appEnv drops for the version it starts (shellInstall.mjs), plus the launcher's (evani-guard) and a
/// relaunch's. Everything else, the user's own settings among them, is passed on.
fn app_own_setting(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    const PREFIXES: [&str; 10] = ["EVANI_SHELL", "EVANI_SIDECAR", "EVANI_BRIDGE", "EVANI_NODE", "EVANI_PROFILE", "EVANI_HEALTH_FILE", "EVANI_HEADLESS", "EVANI_GUARD_", "WEBVIEW2_", "ELECTRON_"];
    const NAMES: [&str; 9] = ["EVANI_SAFE_MODE", "EVANI_TEST_HIDE_WEBVIEW2", "EVANI_RELAUNCH_WAIT_PID", "VIBEDECK_HEALTH_FILE", "VIBEDECK_PROFILE", "VIBEDECK_HEADLESS", "VIBEDECK_PARENT_PID", "NODE_ENV", "NODE_OPTIONS"];
    PREFIXES.iter().any(|p| n.starts_with(p)) || NAMES.contains(&n.as_str())
}

#[cfg(test)]
mod app_setting_tests {
    use super::app_own_setting;

    #[test]
    fn the_apps_own_settings_are_dropped_and_the_users_kept() {
        for n in ["EVANI_BRIDGE_TOKEN", "EVANI_SHELL_EXE", "EVANI_SHELL_DEBUG_PORT", "EVANI_GUARD_BEACON", "EVANI_SAFE_MODE", "EVANI_RELAUNCH_WAIT_PID", "VIBEDECK_HEALTH_FILE", "vibedeck_profile", "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "NODE_OPTIONS", "EVANI_TEST_HIDE_WEBVIEW2"] {
            assert!(app_own_setting(n), "{n} is the app's own");
        }
        for n in ["EVANI_UPDATE_URL", "EVANI_UPDATE_TEST_PUBKEY", "EVANI_UPDATE_CARD_LOG", "PATH", "APPDATA", "USERPROFILE"] {
            assert!(!app_own_setting(n), "{n} is passed on");
        }
    }
}

#[cfg(not(windows))]
fn run_updater(_dir: &std::path::Path, _version: &str, _bytes: &[u8], _restart: bool, _shell: &Shell) -> Result<(u32, Option<u64>, std::path::PathBuf, std::path::PathBuf), String> {
    Err("the safety-net updater is Windows-only until Stage 8".into())
}
