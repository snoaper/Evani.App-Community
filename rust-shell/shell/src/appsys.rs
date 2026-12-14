// The app's place in the system (bridge/shim/app.cjs and utility.cjs):
//   instance   one Evani.App per data folder, shared with Electron (Chromium's
//              ProcessSingleton: the same window, lockfile and message)
//   protocol   evani:// links (HKCU\Software\Classes, as Electron writes it)
//   metrics    app.getAppMetrics: the shell, the sidecar, WebView2, utilities
//   crash      crash files: a minidump for a shell panic or native crash
//   storage    a one-time copy of Electron's localStorage into the page
//   relaunch   app.relaunch: the shell again, after this one has quit
//   ports      MessagePorts between the page and the sidecar (bridge_port)
//
// Owner: the data/app worker (DECISIONS.md S8). The contract:
//   PREFIX      the ops this module answers ("app.<name>")
//   plugins()   the Tauri plugins it needs (main.rs calls it on the builder)
//   setup()     runs once in Tauri's setup, before the sidecar starts
//   call()      one call from the sidecar, on the link's apply thread (router.rs)
// and main.rs's own lines: single_instance() first, with_storage_import() on
// the page's script, on_exit() last, bridge_port in the handler list.

mod crash;
mod leveldb;
mod metrics;
mod storage;
#[cfg(windows)]
mod instance;
#[cfg(windows)]
mod protocol;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, Builder, Wry};

use crate::config::ShellConfig;
use crate::link::{Link, Reply};
use crate::router::not_available;
use crate::shell::Shell;

pub use storage::with_storage_import;

pub const PREFIX: &str = "app.";

/// What app.relaunch asked for: run at exit.
static RELAUNCH: Mutex<Option<(std::path::PathBuf, Vec<String>)>> = Mutex::new(None);
/// The link, once there is one: notes before it (a second start very early) wait.
static LINK: OnceLock<Arc<Link>> = OnceLock::new();
static EARLY: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
/// The app, once Tauri has it: a second start brings its window forward (visible.rs).
static APP: OnceLock<AppHandle> = OnceLock::new();
/// False once this copy is ending (shell::exit_app) or its engine is gone: a
/// second start is refused instead of handed over, and waits to take over.
static SERVING: AtomicBool = AtomicBool::new(true);

/// This copy can't act on another start any more (it is ending).
pub fn stop_serving() {
    SERVING.store(false, Ordering::SeqCst);
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn serving() -> bool {
    SERVING.load(Ordering::SeqCst)
}

/// Another start handed over (instance.rs): the window comes forward now, on
/// the main thread, whether or not the engine answers; the engine is told too.
/// With --recovery (Shift held at that start): the recovery screen instead (recovery.rs).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn second_start(recovery: bool) {
    if recovery {
        crate::recovery::second_start_asked();
        return;
    }
    if let Some(app) = APP.get() {
        let a = app.clone();
        let _ = app.run_on_main_thread(move || crate::visible::bring_forward(&a, "another start"));
    }
}

/// A note for the sidecar, kept until the link exists.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn note(kind: &str, args: Value) {
    match LINK.get() {
        Some(l) => l.note(kind, args),
        None => EARLY.lock().unwrap().push((kind.to_string(), args)),
    }
}

/// First thing after the config: a relaunch waits for the old shell to end;
/// then one Evani.App per data folder. Another one (Electron or a shell) on
/// this folder gets our command line and this start ends here.
pub fn single_instance(cfg: &ShellConfig) {
    crate::visible::init_log(&cfg.profile);
    crash::install(&cfg.profile);
    // Shift held (or --recovery): this start, or the copy it hands over to,
    // shows the recovery screen (recovery.rs, instance.rs).
    crate::recovery::note_asked(cfg);
    #[cfg(windows)]
    {
        instance::wait_for_relauncher();
        match instance::acquire(&cfg.profile, &crate::secrets::app_name(cfg.packaged)) {
            instance::Outcome::First => {}
            instance::Outcome::HandedOver => {
                crate::visible::log("Evani.App is already running with this data folder: handed over to it");
                health_file_busy();
                std::process::exit(0);
            }
            instance::Outcome::Busy(why) => {
                crate::visible::log(&format!("not starting: {why}"));
                health_file_busy();
                // Never a silent end: you're told what to do.
                if !cfg.headless && !cfg.smoke && !cfg.offscreen {
                    crate::visible::message(&crate::visible::busy_text(&cfg.profile), false);
                }
                std::process::exit(0);
            }
        }
    }
}

/// As health.ts does for a second start: the updater reads this.
#[cfg_attr(not(windows), allow(dead_code))]
fn health_file_busy() {
    let file = std::env::var("EVANI_HEALTH_FILE").or_else(|_| std::env::var("VIBEDECK_HEALTH_FILE")).unwrap_or_default();
    if !file.is_empty() {
        let v = json!({ "ok": false, "pid": std::process::id(), "errors": ["Another Evani.App is already running with this profile."], "warnings": [] });
        let _ = std::fs::write(file, v.to_string());
    }
}

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    b
}

pub fn setup(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let _ = APP.set(app.clone());
    let _ = LINK.set(shell.link.clone());
    for (kind, args) in EARLY.lock().unwrap().drain(..) {
        shell.link.note(&kind, args);
    }
    Ok(())
}

pub fn call(app: &AppHandle, shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
    match name {
        "metrics" => reply.ok(metrics::collect(shell, &args)),
        "crashDir" => reply.done(crash::set_dir(args["dir"].as_str().unwrap_or(""))),
        "relaunch" => {
            let exe = args["execPath"].as_str().filter(|s| !s.is_empty()).map(std::path::PathBuf::from).unwrap_or_else(|| shell.cfg.exe.clone());
            let list = match args["args"].as_array() {
                Some(a) => a.iter().filter_map(|v| v.as_str().map(String::from)).collect(),
                None => shell.cfg.args.clone(),
            };
            *RELAUNCH.lock().unwrap() = Some((exe, list));
            reply.ok(Value::Bool(true))
        }
        #[cfg(windows)]
        "instance.release" => {
            instance::release();
            reply.ok(Value::Bool(true))
        }
        #[cfg(windows)]
        "instance.lock" => reply.ok(Value::Bool(instance::reacquire(&shell.cfg.profile, &crate::secrets::app_name(shell.cfg.packaged)))),
        #[cfg(windows)]
        "protocol.set" => reply.done(protocol::set(&shell.cfg, &args)),
        #[cfg(windows)]
        "protocol.remove" => reply.done(protocol::remove(&shell.cfg, &args)),
        // Checks only (EVANI_SHELL_TEST_LINK on a test profile): a shell panic.
        "testPanic" if shell.cfg.test_link => {
            reply.ok(Value::Bool(true));
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let t = std::thread::spawn(|| panic!("a test panic (app.testPanic)"));
                let _ = t.join();
                crate::shell::exit_app(&app, 101);
            });
        }
        _ => reply.err(not_available(PREFIX, name)),
    }
}

/// The engine's self-heal (engine_restart.rs): relaunch at exit, as app.relaunch does.
pub fn set_relaunch(exe: std::path::PathBuf, args: Vec<String>) {
    *RELAUNCH.lock().unwrap() = Some((exe, args));
}

/// Last, as the app ends: let go of the single-instance window, then start
/// the relaunch (outside the app job, so it outlives this one; it waits for
/// this process to end before it starts properly).
pub fn on_exit(_shell: &Arc<Shell>) {
    #[cfg(windows)]
    instance::release();
    let Some((exe, args)) = RELAUNCH.lock().unwrap().take() else { return };
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(&args).env("EVANI_RELAUNCH_WAIT_PID", std::process::id().to_string());
    match procown::platform::spawn_outward(&mut cmd) {
        Ok(c) => eprintln!("[shell] relaunching (pid {})", c.id()),
        Err(e) => eprintln!("[shell] couldn't relaunch {}: {e}", exe.display()),
    }
}

/// MessagePorts: the page's end of a port the sidecar handed it
/// (webContents.postMessage with a transfer list). The page's messages on it,
/// and its close, go to the sidecar as "app.port" notes; the sidecar only
/// knows the ids it gave out.
#[tauri::command]
pub fn bridge_port(webview: tauri::Webview, shell: tauri::State<'_, Arc<Shell>>, id: String, data: Option<Value>, close: Option<bool>) -> Result<(), String> {
    let own = webview.label() == crate::window::MAIN && webview.url().map(|u| crate::assets::is_own(&u)).unwrap_or(false);
    if !own {
        return Err("Not allowed: only Evani.App's own window can ask for this.".into());
    }
    if id.len() > 64 {
        return Err("not a port".into());
    }
    shell.note("app.port", json!({ "id": id, "data": data.unwrap_or(Value::Null), "close": close.unwrap_or(false) }));
    Ok(())
}
