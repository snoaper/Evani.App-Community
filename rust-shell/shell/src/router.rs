// What the shell does with each line from the sidecar (link.rs gives them, in
// order, to the one apply thread).
//
//   call {id, op:'<module>.<name>', args}  -> the module whose prefix the op
//        starts with: `fn call(app, shell, name, args, reply)` (main.rs lists
//        them). A handler runs on the apply thread: answer at once, or take
//        the Reply to another thread (or app.run_on_main_thread) and complete
//        it there, from anywhere, once. An unknown op answers with an error.
//   event / result                          -> the main page, as they came
//   create-window, load, window, theme-source, quit...  -> stage 1 (window.rs)
//   exit {code}                             -> the app ends with that code
//   start-failed / start-error              -> the recovery screen (recovery.rs)
//   Gone                                    -> the app ends with the sidecar's
//        exit code (unless the shell is already quitting), or starts again
//        when another program closed it (engine_restart.rs); before the
//        window was made: the recovery screen

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::{engine_restart, recovery, visible};
use crate::link::{Incoming, Reply};
use crate::shell::{exit_app, Shell};
use crate::window::{self, MAIN};

/// A module's handler for its "<prefix><name>" calls.
pub type CallFn = fn(&AppHandle, &Arc<Shell>, &str, Value, Reply);

pub struct Calls {
    routes: Vec<(&'static str, CallFn)>,
}

impl Calls {
    pub fn new() -> Calls {
        Calls { routes: Vec::new() }
    }

    /// Ops starting with `prefix` ("view.", "native."...) go to `f`, which gets the rest of the name.
    pub fn route(mut self, prefix: &'static str, f: CallFn) -> Calls {
        assert!(prefix.ends_with('.') && !self.routes.iter().any(|(p, _)| *p == prefix), "call prefix {prefix:?}: ends with '.', once");
        self.routes.push((prefix, f));
        self
    }

    /// The handler and the name after its prefix.
    fn find<'a>(&self, op: &'a str) -> Option<(CallFn, &'a str)> {
        self.routes.iter().find_map(|(p, f)| op.strip_prefix(p).map(|name| (*f, name)))
    }

    pub fn dispatch(&self, app: &AppHandle, shell: &Arc<Shell>, op: &str, args: Value, reply: Reply) {
        match self.find(op) {
            Some((f, name)) => f(app, shell, name, args, reply),
            None => reply.err(format!("The Rust shell has no call named {op:?}.")),
        }
    }
}

/// The error a module answers for calls it doesn't do yet.
pub fn not_available(prefix: &str, name: &str) -> String {
    format!("{prefix}{name} isn't available in the Rust shell yet.")
}

pub fn on_line(app: &AppHandle, shell: &Arc<Shell>, m: Incoming) {
    match m {
        Incoming::Call { id, op, args } => {
            engine_restart::note_connected();
            shell.calls.dispatch(app, shell, &op, args, shell.link.reply_for(id))
        }
        Incoming::Other { t, line } => {
            engine_restart::note_connected();
            if t == "quit" || t == "exit" {
                engine_restart::note_goodbye();
            }
            on_other(app, shell, &t, line)
        }
        Incoming::Gone { why } => {
            if shell.quitting.load(Ordering::SeqCst) {
                return;
            }
            let sidecar = shell.sidecar.lock().unwrap().clone();
            let pid = sidecar.as_ref().map(|s| s.pid).unwrap_or(0);
            let code = sidecar.and_then(|s| s.wait_code(Duration::from_secs(5))).unwrap_or(1);
            // Start-up never got to a window: the recovery screen instead of an
            // empty end, and another start still brings it forward (recovery.rs).
            if recovery::on_engine_gone(app, shell, code, &why) {
                return;
            }
            // No engine: another start can't be acted on here any more (appsys.rs).
            crate::appsys::stop_serving();
            // Closed by another program (a kill by name): start again instead.
            if engine_restart::on_gone(app, shell, pid, code) {
                return;
            }
            let connected = engine_restart::was_connected();
            visible::log(&format!("the sidecar ended ({why}, exit code {code}, connected: {connected}): quitting"));
            // It never started: no window can come, so say so rather than end silently.
            if !connected {
                visible::log_engine_tail();
                if !visible::is_test(shell) {
                    visible::message(&visible::engine_failed_text(&shell.cfg.profile), false);
                }
            }
            exit_app(app, code);
        }
    }
}

fn on_other(app: &AppHandle, shell: &Arc<Shell>, t: &str, line: String) {
    // To the page, as it came: JSON is a JavaScript expression.
    if t == "event" || t == "result" {
        if let Some(wv) = app.get_webview(MAIN) {
            let _ = wv.eval(format!("window.__evaniBridgeEmit&&window.__evaniBridgeEmit({line})"));
        }
        return;
    }
    // ... and to one of Evani.App's extra windows (window.rs create_app_window): the line names it.
    if t == "app-event" || t == "app-result" {
        if let Some((win, js)) = app_line(t, &line) {
            if let Some(wv) = app.get_webview(&win) {
                let _ = wv.eval(js);
            }
        }
        return;
    }
    let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
    let done = match t {
        "create-window" => window::create_window(app, shell, &v["options"]),
        "app-create" => window::create_app_window(app, shell, &v),
        "app-load" => window::load_app_page(app, shell, &v),
        "app-window" => {
            window::app_window_op(app, shell, &v);
            Ok(())
        }
        "load" => {
            let (file, query) = (v["file"].as_str().unwrap_or("index.html"), v["query"].as_str().unwrap_or(""));
            window::load(app, shell, file, query).or_else(|e| retry_page(app, shell, file, query, e))
        }
        "window" => {
            window::window_op(app, shell, &v);
            Ok(())
        }
        "theme-source" => {
            window::set_theme_source(app, shell, v["value"].as_str().unwrap_or("system"));
            Ok(())
        }
        "quit" => {
            eprintln!("[shell] the sidecar quit");
            exit_app(app, 0);
            Ok(())
        }
        // app.exit(code): sent just before the sidecar's process.exit, so the
        // shell ends even if Node is held open (an inspector waiting to detach).
        "exit" => {
            let code = v["code"].as_i64().and_then(|c| i32::try_from(c).ok()).unwrap_or(0);
            eprintln!("[shell] the sidecar exited (code {code})");
            exit_app(app, code);
            Ok(())
        }
        // Outward actions are logged, never done, until native.rs does them (test profiles only).
        "open-external" | "open-path" | "show-item" | "notify" => {
            eprintln!("[shell] {t}: {v}");
            Ok(())
        }
        "ready" => Ok(()),
        // The app's code couldn't load (sidecar-boot.cjs): no window can come.
        // Not a surprise end for engine_restart.rs (no restart loop): the
        // recovery screen (recovery.rs).
        "start-failed" => {
            engine_restart::note_goodbye();
            recovery::on_start_failed(app, shell, v["error"].as_str().unwrap_or("no error text"));
            Ok(())
        }
        // An error the app's code didn't catch before its window was made.
        "start-error" => {
            recovery::on_start_error(app, shell, v["kind"].as_str().unwrap_or("error"), v["error"].as_str().unwrap_or(""));
            Ok(())
        }
        other => {
            eprintln!("[shell] unknown message from the sidecar: {other}");
            Ok(())
        }
    };
    if let Err(e) = done {
        eprintln!("[shell] {t} failed: {e}");
        if t == "create-window" || t == "load" {
            // A test window that can't be placed safely ends the run.
            exit_app(app, 2);
        }
    }
}

/// An app-event / app-result line for an extra window: its label, and the page's own event or result
/// (t "event" / "result", without the label) as the bridge's emit call. None: not an extra window's line.
fn app_line(t: &str, line: &str) -> Option<(String, String)> {
    let mut v: Value = serde_json::from_str(line).ok()?;
    let o = v.as_object_mut()?;
    let win = o.remove("win")?.as_str()?.to_string();
    if !window::is_app_label(&win) {
        return None;
    }
    o.insert("t".into(), Value::from(if t == "app-event" { "event" } else { "result" }));
    Some((win, format!("window.__evaniBridgeEmit&&window.__evaniBridgeEmit({v})")))
}

/// How often the page is tried again when WebView2's folder was in use, and how long each try waits
/// for it first. Together well inside the updater's health clock (60 s from the shell's first lines).
const PAGE_TRIES: u32 = 3;
const PAGE_RETRY_WAIT: Duration = Duration::from_secs(12);

/// The page couldn't be made. When WebView2's folder was in use ("the requested resource is in use",
/// webview_folder.rs), wait for it (ending only what a closed run left on it), start a new WebView2
/// environment (the old one belongs to a browser that couldn't take the folder) and try again, a few
/// times; then a plain error that names what holds the folder. Any other error is returned as it was.
fn retry_page(app: &AppHandle, shell: &Arc<Shell>, file: &str, query: &str, first: String) -> Result<(), String> {
    let mut err = first;
    for n in 1..=PAGE_TRIES {
        if !crate::webview_folder::is_folder_busy(&err) {
            return Err(err);
        }
        eprintln!("[shell] the page couldn't be made: WebView2's folder is in use; trying again ({n} of {PAGE_TRIES})");
        crate::webview_folder::free_again(&shell.cfg.profile, PAGE_RETRY_WAIT);
        #[cfg(windows)]
        {
            let (tx, rx) = std::sync::mpsc::channel();
            let (a, s) = (app.clone(), shell.clone());
            let _ = app.run_on_main_thread(move || {
                crate::guests::renew_environment(&a, &s, move |r| {
                    let _ = tx.send(r);
                })
            });
            if let Ok(Err(e)) | Err(e) = rx.recv_timeout(Duration::from_secs(30)).map_err(|e| e.to_string()) {
                eprintln!("[shell] a new WebView2 environment didn't start: {e}");
            }
        }
        // A page half made goes first, or load would only navigate it.
        if let Some(wv) = app.get_webview(MAIN) {
            let _ = wv.close();
        }
        match window::load(app, shell, file, query) {
            Ok(()) => {
                eprintln!("[shell] the page was made on try {}", n + 1);
                return Ok(());
            }
            Err(e) => err = e,
        }
    }
    Err(format!("{err}; WebView2's folder is held by {}", crate::webview_folder::holders(&shell.cfg.profile)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(_: &AppHandle, _: &Arc<Shell>, _: &str, _: Value, r: Reply) {
        r.ok(Value::from("a"));
    }
    fn b(_: &AppHandle, _: &Arc<Shell>, _: &str, _: Value, r: Reply) {
        r.ok(Value::from("b"));
    }

    #[test]
    fn routes_by_prefix() {
        let c = Calls::new().route("view.", a).route("native.", b);
        let (f, name) = c.find("view.navigate").unwrap();
        assert_eq!((f as usize, name), (a as CallFn as usize, "navigate"));
        let (f, name) = c.find("native.clipboard.read").unwrap();
        assert_eq!((f as usize, name), (b as CallFn as usize, "clipboard.read"));
        assert!(c.find("viewnavigate").is_none() && c.find("secret.get").is_none() && c.find("").is_none());
        assert_eq!(not_available("view.", "open"), "view.open isn't available in the Rust shell yet.");
    }

    #[test]
    fn app_lines_go_to_their_window_as_the_pages_own() {
        let (win, js) = app_line("app-event", r#"{"t":"app-event","win":"app-2","channel":"state:changed","args":[]}"#).unwrap();
        assert_eq!(win, "app-2");
        assert!(js.contains(r#""t":"event""#) && !js.contains("app-2"), "{js}");
        let (_, js) = app_line("app-result", r#"{"t":"app-result","win":"app-9","id":"p:1","ok":true,"value":1}"#).unwrap();
        assert!(js.contains(r#""t":"result""#), "{js}");
        // Never the main page, a guest or a line without a window.
        assert!(app_line("app-event", r#"{"t":"app-event","win":"main","channel":"x"}"#).is_none());
        assert!(app_line("app-event", r#"{"t":"app-event","channel":"x"}"#).is_none());
        assert!(app_line("app-event", "not json").is_none());
    }

    #[test]
    #[should_panic]
    fn a_prefix_once() {
        let _ = Calls::new().route("view.", a).route("view.", b);
    }
}
