// The shell's shared state: one per run, managed by Tauri
// (tauri::State<Arc<Shell>>) and handed to every module's call handler.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use crate::allowlist::Allowlist;
use crate::config::ShellConfig;
use crate::link::Link;
use crate::router::Calls;
use crate::sidecar::Sidecar;
use procown::SessionManager;

pub struct Shell {
    pub cfg: ShellConfig,
    /// The link to the sidecar (link.rs): lines, calls, asks and notes.
    pub link: Arc<Link>,
    pub sidecar: Mutex<Option<Arc<Sidecar>>>,
    pub sessions: Arc<SessionManager>,
    /// The main page's init script: renderer-bridge.js with the preload in it.
    pub bridge_script: String,
    /// The channels the preload calls: the only ones the page may use (S2).
    pub allow: Allowlist,
    /// The modules' call handlers by prefix (router.rs, main.rs).
    pub calls: Calls,
    /// "system", "light" or "dark" (Electron's nativeTheme.themeSource).
    pub theme_source: Mutex<String>,
    pub quitting: AtomicBool,
}

/// `app.exit(code)`, then a few wake-ups. Tao's Windows loop checks for the
/// exit only after a message, and not while it is still handling events; a
/// hidden or off-screen window may get no further message, so the shell would
/// stay open with nothing to do (seen with relaunch and quit, intermittently).
/// Each wake-up is an empty main-thread task; they stop once the loop is gone.
///
/// The backstop: still running EXIT_BACKSTOP later (EXIT_HANDLER_GRACE when
/// the exit handler has started and is still busy), the process ends itself.
/// A shell left behind like that had no engine and no window, yet still held
/// the single-instance lock, so every later start handed over to it and ended:
/// Evani.App "running" in Task Manager with nothing on screen
/// (docs/support/invisible-window-recovery.md). The children end with it (the
/// app job); a relaunch asked for still happens and the lock is let go first.
pub fn exit_app(app: &tauri::AppHandle, code: i32) {
    // From now on another start doesn't hand over to this one (appsys.rs).
    crate::appsys::stop_serving();
    if PREPARING.swap(true, Ordering::SeqCst) {
        return;
    }
    // WebView2 shuts down while the event loop still runs, then the app ends (release_then_exit).
    let a = app.clone();
    if std::thread::Builder::new().name("exit-webview".into()).spawn(move || release_then_exit(&a, code)).is_err() {
        exit_now(app, code);
    }
}

/// Before the app ends: the window hides, the sidecar and sessions quit (Shell::shutdown, so the page
/// was there for them), the web pages close and their WebView2 browser gets QUIT_WEBVIEW_WAIT to exit by
/// itself, then app.exit. Ended with the app job instead, WebView2's processes took minutes to finish
/// ending and held the data folder: the next start failed (webview_folder.rs; 13 Nov 2026, an update
/// rolled back). Done here, not in RunEvent::Exit: by then Tauri still holds its page and the loop is
/// ending, and the browser stayed (measured: 0 of 1 gone in 10 s, three runs of three).
fn release_then_exit(app: &tauri::AppHandle, code: i32) {
    #[cfg(windows)]
    {
        let started = std::time::Instant::now();
        if let Some(w) = tauri::Manager::get_window(app, crate::window::MAIN) {
            let _ = w.hide();
        }
        if let Some(shell) = tauri::Manager::try_state::<Arc<Shell>>(app) {
            shell.shutdown("quit");
        }
        let browsers = crate::webview_folder::sys::own_browsers();
        if !browsers.is_empty() {
            let (tx, rx) = std::sync::mpsc::channel();
            let a = app.clone();
            let _ = app.run_on_main_thread(move || {
                crate::wv2::close_all_for_quit();
                if let Some(wv) = tauri::Manager::get_webview(&a, crate::window::MAIN) {
                    let _ = wv.close();
                }
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(Duration::from_secs(5));
            let limit = crate::QUIT_WEBVIEW_WAIT;
            let mut left: Vec<_> = browsers.iter().collect();
            let wait_start = std::time::Instant::now();
            while !left.is_empty() && wait_start.elapsed() < limit {
                left.retain(|(_, h)| !crate::webview_folder::sys::ended(h, 100));
            }
            let line = format!(
                "WebView2 closed before quitting: {} of {} browser(s) gone in {:.1} s ({:.1} s in all)",
                browsers.len() - left.len(),
                browsers.len(),
                wait_start.elapsed().as_secs_f32(),
                started.elapsed().as_secs_f32()
            );
            eprintln!("[shell] {line}");
            crate::visible::log(&line);
        }
    }
    exit_now(app, code);
}

/// Ending has begun (exit_app runs once).
static PREPARING: AtomicBool = AtomicBool::new(false);

fn exit_now(app: &tauri::AppHandle, code: i32) {
    app.exit(code);
    let app = app.clone();
    let _ = std::thread::Builder::new().name("exit-wake".into()).spawn(move || {
        let start = std::time::Instant::now();
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            if app.run_on_main_thread(|| {}).is_err() {
                break;
            }
        }
        if BACKSTOP.swap(true, Ordering::SeqCst) {
            return;
        }
        let wait = |until: Duration| std::thread::sleep(until.saturating_sub(start.elapsed()));
        wait(EXIT_BACKSTOP);
        if EXIT_HANDLER.load(Ordering::SeqCst) {
            wait(EXIT_HANDLER_GRACE);
        }
        crate::visible::log(&format!("Evani.App didn't end {} s after it was asked to: ending it now (code {code})", start.elapsed().as_secs()));
        if let Some(shell) = tauri::Manager::try_state::<Arc<Shell>>(&app) {
            crate::appsys::on_exit(shell.inner());
        }
        std::process::exit(code);
    });
}

/// How long a shell asked to end may take before the backstop ends it.
pub const EXIT_BACKSTOP: Duration = Duration::from_secs(30);
/// ... when its exit handler (main.rs: the sidecar's quit, the sessions) is still running.
pub const EXIT_HANDLER_GRACE: Duration = Duration::from_secs(60);
static BACKSTOP: AtomicBool = AtomicBool::new(false);
/// main.rs's RunEvent::Exit handler has started.
pub static EXIT_HANDLER: AtomicBool = AtomicBool::new(false);

impl Shell {
    /// One line for the sidecar (stage 1's messages: invoke, send, window-event...).
    pub fn to_sidecar(&self, v: Value) {
        self.link.send_value(&v);
    }

    /// A shell event for the sidecar: `bridge.on(kind, fn)` gets `args`.
    pub fn note(&self, kind: &str, args: Value) {
        self.link.note(kind, args);
    }

    /// Asks the sidecar for a decision and waits (link.rs Link::ask): never on
    /// the link's reader or apply thread (refused at once with None).
    pub fn ask(&self, kind: &str, args: Value, timeout: Duration) -> Option<Value> {
        self.link.ask(kind, args, timeout)
    }

    /// Quit, window close, a quit from the sidecar, Ctrl+C: once.
    pub fn shutdown(&self, by: &str) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        let sidecar = self.sidecar.lock().unwrap().clone();
        if let Some(s) = sidecar {
            s.quit(&self.link, Duration::from_secs(3));
        }
        self.sessions.stop_all(by);
    }
}
