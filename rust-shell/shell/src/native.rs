// The OS's own pieces for the sidecar's Electron shim (bridge/shim/native.cjs):
// notifications, dialogs, the clipboard, opening links, files and folders,
// global shortcuts, the tray and menus, screens, power and idle time, the
// locale, window lists for desktopCapturer, the taskbar's overlay icon, and
// dropped files' paths. The window's caption buttons are titlebar.rs.
//
// Owner: the native worker (DECISIONS.md S8, "Stage 2 native").
//
// Test runs (headless, off-screen or smoke) never reach your desktop: every
// outward action (a notification, a dialog, the tray, a global shortcut, a
// link or file opened, a clipboard write, a taskbar icon) is RECORDED in
// <profile>/rust-shell/native-record.jsonl instead, and dialogs answer from a
// queue the check fills (native.test.answer). Screen, power, idle and locale
// values are always the real ones. The `native.test.*` ops exist only with
// EVANI_SHELL_TEST_LINK=1 on a test profile.
//
// Before the sidecar starts, setup() writes <profile>/rust-shell/native-init.json
// (displays, cursor, idle, power, locale, test mode), so the shim's synchronous
// getters (screen.getAllDisplays, app.getLocale...) are right from the first
// line of the main code; notes keep them current:
//   native.screen {displays, primary}   native.tick {cursor?, idle?}
//   native.power {event}                native.notify {id, event}
//   native.shortcut {accel}             native.menu-click {id}
//   native.tray {id, event}             native.wndmsg {msg, wParam, lParam}
//   native.child-exit {id, code}
//
// native.child-kill {id, tree} ends a detached child only through the shell's
// own handle to it, or its own job (spawn_detached; never by a process id).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{AppHandle, Builder, Manager, Wry};

use crate::link::{bytes, bytes_of, Reply};
use crate::router::not_available;
use crate::shell::Shell;
use crate::titlebar;
use crate::window::MAIN;

mod menus;
mod page;
mod page_menu;
#[cfg(windows)]
mod toast;
#[cfg(windows)]
mod winsys;

pub use page::main_page_ready;

pub const PREFIX: &str = "native.";

/// The Windows identity toasts and the taskbar group under until the main
/// code sets its own (launcherCore APP_USER_MODEL_ID, an internal id).
#[cfg_attr(not(windows), allow(dead_code))]
pub const DEFAULT_AUMID: &str = "VibeDeck";

pub struct Native {
    /// Record outward actions instead of doing them.
    pub test: bool,
    record: Mutex<Option<File>>,
    /// Scripted answers for dialogs in test runs (native.test.answer).
    answers: Mutex<VecDeque<Value>>,
    /// Global shortcuts: the plugin's id -> the accelerator the main code gave.
    shortcuts: Mutex<HashMap<u32, String>>,
    /// Test runs: the shortcuts that would be registered.
    fake_shortcuts: Mutex<HashSet<String>>,
}

static NATIVE: OnceLock<Native> = OnceLock::new();

pub fn st() -> &'static Native {
    NATIVE.get().expect("native::setup runs first")
}

/// A test run (safe before setup: then not yet known, so false).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_test() -> bool {
    NATIVE.get().is_some_and(|n| n.test)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// One outward action a test run didn't do (native-record.jsonl).
pub fn record(what: &str, mut v: Value) {
    if let Value::Object(m) = &mut v {
        m.insert("what".into(), Value::from(what));
        m.insert("at".into(), Value::from(now_ms()));
    }
    eprintln!("[shell] native (test run, recorded): {what}");
    if let Some(f) = st().record.lock().unwrap().as_mut() {
        let _ = writeln!(f, "{v}");
        let _ = f.flush();
    }
}

fn shell_of(app: &AppHandle) -> Arc<Shell> {
    app.state::<Arc<Shell>>().inner().clone()
}

/// The dialog plugin with its page script and page commands taken off.
///
/// tauri-plugin-dialog injects a script into the main page that replaces
/// window.alert and window.confirm with calls to `plugin:dialog|message`.
/// This shell grants the page no plugin commands (no capabilities file;
/// DECISIONS.md A7), so every alert or confirm was refused ("not allowed by
/// ACL") and filed as a crash report. Worse, the replacement confirm returns a
/// Promise, which is truthy: `if (!confirm(...)) return` never stopped.
/// Without the script the page keeps the browser's own alert and confirm, which
/// are synchronous. Only the Rust side uses the plugin (dialog_blocking), so
/// everything else is passed through.
struct ScriptFree(tauri::plugin::TauriPlugin<Wry>);

impl tauri::plugin::Plugin<Wry> for ScriptFree {
    fn name(&self) -> &'static str {
        self.0.name()
    }
    fn initialize(&mut self, app: &AppHandle, config: Value) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }
    fn initialization_script(&self) -> Option<String> {
        None
    }
    // initialization_script_2 defaults to initialization_script, so it is None too.
    fn window_created(&mut self, window: tauri::Window) {
        self.0.window_created(window)
    }
    fn webview_created(&mut self, webview: tauri::Webview) {
        self.0.webview_created(webview)
    }
    fn on_navigation(&mut self, webview: &tauri::Webview, url: &tauri::Url) -> bool {
        self.0.on_navigation(webview, url)
    }
    fn on_page_load(&mut self, webview: &tauri::Webview, payload: &tauri::webview::PageLoadPayload<'_>) {
        self.0.on_page_load(webview, payload)
    }
    fn on_event(&mut self, app: &AppHandle, event: &tauri::RunEvent) {
        self.0.on_event(app, event)
    }
    // No page command: nothing in the window may open dialogs through the plugin.
    fn extend_api(&mut self, _invoke: tauri::ipc::Invoke<Wry>) -> bool {
        false
    }
}

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    use tauri_plugin_global_shortcut::ShortcutState;
    b.plugin(ScriptFree(tauri_plugin_dialog::init())).plugin(tauri_plugin_clipboard_manager::init()).plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(|app, shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    let accel = st().shortcuts.lock().unwrap().get(&shortcut.id()).cloned();
                    if let Some(accel) = accel {
                        shortcut_pressed(&shell_of(app), &accel);
                    }
                }
            })
            .build(),
    )
}

fn shortcut_pressed(shell: &Shell, accel: &str) {
    shell.note("native.shortcut", json!({ "accel": accel }));
}

pub fn setup(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let cfg = &shell.cfg;
    let test = cfg.headless || cfg.offscreen || cfg.smoke;
    let dir = cfg.profile.join("rust-shell");
    let _ = std::fs::create_dir_all(&dir);
    let record = if test { File::create(dir.join("native-record.jsonl")).ok() } else { None };
    let _ = NATIVE.set(Native { test, record: Mutex::new(record), answers: Mutex::new(VecDeque::new()), shortcuts: Mutex::new(HashMap::new()), fake_shortcuts: Mutex::new(HashSet::new()) });

    // Menu clicks from the tray and pop-up menus (menus.rs).
    let sh = shell.clone();
    app.on_menu_event(move |_app, e| menus::clicked(&sh, &e.id().0));

    #[cfg(windows)]
    {
        winsys::start(shell.clone());
        if let Err(e) = toast::set_aumid(DEFAULT_AUMID) {
            eprintln!("[shell] native: {e}");
        }
    }
    // What the shim's synchronous getters start from.
    let init = json!({
        "test": test,
        "testLink": cfg.test_link,
        "system": system_snapshot(),
        "locale": locale(),
    });
    std::fs::write(dir.join("native-init.json"), init.to_string()).map_err(|e| format!("couldn't write native-init.json: {e}"))?;
    Ok(())
}

fn system_snapshot() -> Value {
    #[cfg(windows)]
    {
        winsys::snapshot()
    }
    #[cfg(not(windows))]
    {
        Value::Null
    }
}

/// app.getLocale / getPreferredSystemLanguages (the shim adds getSystemLocale from Intl).
fn locale() -> Value {
    let preferred: Vec<String> = sys_locale::get_locales().collect();
    let app = preferred.first().cloned().unwrap_or_else(|| "en-US".into());
    json!({ "app": app, "preferred": preferred })
}

pub fn call(app: &AppHandle, shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
    if let Some(t) = name.strip_prefix("test.") {
        if !shell.cfg.test_link {
            return reply.err(not_available(PREFIX, name));
        }
        return test_op(app, shell, t, args, reply);
    }
    let s = |k: &str| args[k].as_str().unwrap_or("").to_string();
    match name {
        "notify.show" => notify_show(app, &args, reply),
        "notify.close" => {
            if st().test {
                record("notification closed", json!({ "id": s("id") }));
            } else {
                #[cfg(windows)]
                toast::close(&s("id"));
            }
            reply.ok(Value::Null)
        }
        "aumid" => {
            #[cfg(windows)]
            if let Err(e) = toast::set_aumid(&s("id")) {
                return reply.err(e);
            }
            reply.ok(Value::Null)
        }
        "dialog.open" | "dialog.save" | "dialog.message" | "dialog.error" => dialog(app, name, args, reply),
        "clipboard.readText" => {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            // Reading the real clipboard is harmless, also in test runs.
            reply.ok(Value::from(app.clipboard().read_text().unwrap_or_default()))
        }
        "clipboard.writeText" | "clipboard.clear" => {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            if st().test {
                record(name, json!({ "chars": s("text").chars().count() }));
                return reply.ok(Value::Null);
            }
            let r = if name == "clipboard.clear" { app.clipboard().clear() } else { app.clipboard().write_text(s("text")) };
            reply.done(r.map(|_| Value::Null).map_err(|e| e.to_string()))
        }
        // A custom tab's Copy (a picture, as PNG): written only, never read for a tab.
        "clipboard.writeImage" => {
            use base64::Engine as _;
            use tauri_plugin_clipboard_manager::ClipboardExt;
            let bytes = match base64::engine::general_purpose::STANDARD.decode(s("png")) {
                Ok(b) if !b.is_empty() => b,
                _ => return reply.err("there is no picture to copy".to_string()),
            };
            let img = match tauri::image::Image::from_bytes(&bytes) {
                Ok(i) => i,
                Err(e) => return reply.err(format!("that picture could not be read: {e}")),
            };
            if st().test {
                record(name, json!({ "width": img.width(), "height": img.height() }));
                return reply.ok(Value::Null);
            }
            reply.done(app.clipboard().write_image(&img).map(|_| Value::Null).map_err(|e| e.to_string()))
        }
        "shell.openExternal" => reply.done(open_external(&s("url"))),
        "shell.openPath" => reply.done(open_path(&s("path"))),
        "shell.showItemInFolder" => reply.done(show_item(&s("path"))),
        "spawn-detached" => reply.done(spawn_detached(shell, &args)),
        "child-kill" => reply.done(child_kill(&args)),
        "shortcut.register" => reply.done(shortcut_register(app, &s("accel"))),
        "shortcut.unregister" => reply.done(shortcut_unregister(app, &s("accel"))),
        "tray.set" => reply.done(menus::tray_set(app, shell, &args)),
        "tray.destroy" => reply.done(menus::tray_destroy(app, &s("id"))),
        "tray.balloon" => {
            let a = json!({ "id": format!("balloon-{}", now_ms()), "title": args["title"], "body": args["content"], "silent": false });
            notify_show(app, &a, reply)
        }
        "menu.popup" => reply.done(menus::popup(app, &args)),
        "titlebar" => reply.done(titlebar::set_overlay(app, shell, &args)),
        "hook" => reply.done(titlebar::hook(app, shell, args["msg"].as_u64().unwrap_or(0) as u32, args["on"].as_bool().unwrap_or(true))),
        "overlay-icon" => reply.done(overlay_icon(app, &args)),
        "desktop.sources" => {
            #[cfg(windows)]
            return reply.ok(winsys::sources(&args));
            #[cfg(not(windows))]
            reply.ok(json!([]))
        }
        _ => reply.err(not_available(PREFIX, name)),
    }
}

// ---- Notifications ----

fn notify_show(app: &AppHandle, args: &Value, reply: Reply) {
    let id = args["id"].as_str().unwrap_or("").to_string();
    let title = args["title"].as_str().unwrap_or("").to_string();
    let body = args["body"].as_str().unwrap_or("").to_string();
    if st().test {
        record("notification", json!({ "id": id, "title": title, "body": body }));
        return reply.ok(Value::Null);
    }
    let _ = app;
    #[cfg(windows)]
    reply.done(toast::show(shell_of(app), &id, &title, &body, args["silent"].as_bool().unwrap_or(false)).map(|_| Value::Null));
    #[cfg(not(windows))]
    reply.err("notifications aren't available on this system yet")
}

// ---- Dialogs (tauri-plugin-dialog), on their own thread, parented to the window ----

fn dialog(app: &AppHandle, name: &str, args: Value, reply: Reply) {
    let kind = name.trim_start_matches("dialog.").to_string();
    if st().test {
        // A test run's dialog never opens: the check's scripted answer, else cancelled.
        record(&format!("dialog {kind}"), json!({ "options": args }));
        let scripted = if kind == "error" { None } else { st().answers.lock().unwrap().pop_front() };
        return reply.ok(scripted.unwrap_or_else(|| cancelled(&kind, &args)));
    }
    let app = app.clone();
    std::thread::spawn(move || reply.ok(dialog_blocking(&app, &kind, &args)));
}

fn cancelled(kind: &str, o: &Value) -> Value {
    match kind {
        "open" => json!({ "canceled": true, "filePaths": [] }),
        "save" => json!({ "canceled": true, "filePath": "" }),
        "message" => json!({ "response": o["cancelId"].as_u64().unwrap_or(0), "checkboxChecked": false }),
        _ => Value::Null,
    }
}

fn dialog_blocking(app: &AppHandle, kind: &str, o: &Value) -> Value {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
    let window = app.get_window(MAIN);
    let text = |k: &str| o[k].as_str().unwrap_or("").to_string();
    if kind == "open" || kind == "save" {
        let mut d = app.dialog().file();
        if let Some(w) = &window {
            d = d.set_parent(w);
        }
        if !text("title").is_empty() {
            d = d.set_title(text("title"));
        }
        for f in o["filters"].as_array().into_iter().flatten() {
            let exts: Vec<String> = f["extensions"].as_array().into_iter().flatten().filter_map(|e| e.as_str()).map(|e| e.trim_start_matches('.').to_string()).collect();
            let exts: Vec<&str> = exts.iter().map(|e| e.as_str()).collect();
            d = d.add_filter(f["name"].as_str().unwrap_or(""), &exts);
        }
        let default = PathBuf::from(text("defaultPath"));
        if !text("defaultPath").is_empty() {
            // A folder opens there; a file path gives the folder and the name.
            if default.is_dir() {
                d = d.set_directory(&default);
            } else {
                if let Some(p) = default.parent().filter(|p| p.is_dir()) {
                    d = d.set_directory(p);
                }
                if let Some(n) = default.file_name() {
                    d = d.set_file_name(n.to_string_lossy());
                }
            }
        }
        let path = |f: tauri_plugin_dialog::FilePath| f.into_path().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
        if kind == "save" {
            return match d.blocking_save_file() {
                Some(f) => json!({ "canceled": false, "filePath": path(f) }),
                None => cancelled("save", o),
            };
        }
        let props: Vec<&str> = o["properties"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).collect();
        let many = props.contains(&"multiSelections");
        let paths: Option<Vec<String>> = if props.contains(&"openDirectory") {
            if many {
                d.blocking_pick_folders().map(|v| v.into_iter().map(path).collect())
            } else {
                d.blocking_pick_folder().map(|f| vec![path(f)])
            }
        } else if many {
            d.blocking_pick_files().map(|v| v.into_iter().map(path).collect())
        } else {
            d.blocking_pick_file().map(|f| vec![path(f)])
        };
        return match paths {
            Some(p) if !p.is_empty() => json!({ "canceled": false, "filePaths": p }),
            _ => cancelled("open", o),
        };
    }
    // Message boxes: Electron's buttons by index; Windows' own box has at most three.
    let message = if kind == "error" { text("content") } else { [text("message"), text("detail")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n") };
    let mut m = app.dialog().message(message).title(text("title"));
    if let Some(w) = &window {
        m = m.parent(w);
    }
    m = m.kind(match o["type"].as_str() {
        Some("warning") => MessageDialogKind::Warning,
        Some("error") => MessageDialogKind::Error,
        _ if kind == "error" => MessageDialogKind::Error,
        _ => MessageDialogKind::Info,
    });
    let buttons: Vec<String> = o["buttons"].as_array().into_iter().flatten().filter_map(|b| b.as_str()).map(|b| b.replace('&', "")).collect();
    m = m.buttons(match buttons.len() {
        0 => MessageDialogButtons::Ok,
        1 => MessageDialogButtons::OkCustom(buttons[0].clone()),
        2 => MessageDialogButtons::OkCancelCustom(buttons[0].clone(), buttons[1].clone()),
        _ => MessageDialogButtons::YesNoCancelCustom(buttons[0].clone(), buttons[1].clone(), buttons[2].clone()),
    });
    let r = m.blocking_show_with_result();
    if kind == "error" {
        return Value::Null;
    }
    let cancel = o["cancelId"].as_u64().unwrap_or(if buttons.len() > 1 { buttons.len() as u64 - 1 } else { 0 });
    let response = match r {
        MessageDialogResult::Custom(label) => buttons.iter().position(|b| *b == label).map(|i| i as u64).unwrap_or(cancel),
        MessageDialogResult::Ok | MessageDialogResult::Yes => 0,
        MessageDialogResult::No => 1,
        MessageDialogResult::Cancel => cancel,
    };
    json!({ "response": response, "checkboxChecked": false })
}

// ---- Opening links, files and folders: outside the app's job (DECISIONS.md P2) ----

/// Starts a program outside Evani.App's job on purpose (procown::win::spawn_outward:
/// CREATE_BREAKAWAY_FROM_JOB, so it outlives the app). Returns its pid.
pub fn launch_outward(cmd: &mut Command) -> Result<u32, String> {
    #[cfg(windows)]
    {
        let child = procown::win::spawn_outward(cmd).map_err(|e| format!("couldn't start {:?}: {e}", cmd.get_program()))?;
        Ok(child.id())
    }
    #[cfg(not(windows))]
    {
        let child = procown::platform::spawn_outward(cmd).map_err(|e| format!("couldn't start {:?}: {e}", cmd.get_program()))?;
        Ok(child.id())
    }
}

/// Only web and mail links, as the main code itself only opens those.
pub fn external_allowed(url: &str) -> bool {
    match tauri::Url::parse(url) {
        Ok(u) => matches!(u.scheme(), "http" | "https" | "mailto"),
        Err(_) => false,
    }
}

/// A link the main page asked to open in a new window (a chat link is
/// `<a target="_blank">`): Electron's window-open handler opened real web
/// addresses (http or https with a host, not mailto) in the normal browser and
/// denied the window. Returns the address as the parser reads it (spaces and
/// quotes escaped), or None for anything else.
pub fn page_link(url: &str) -> Option<String> {
    let u = tauri::Url::parse(url).ok()?;
    (matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty())).then(|| u.to_string())
}

/// What the main page's new-window request does: web links go to the normal
/// browser (open_external, the one launch path), everything else is refused.
pub fn open_page_link(url: &str) -> bool {
    match page_link(url) {
        Some(link) => match open_external(&link) {
            Ok(_) => true,
            Err(e) => {
                eprintln!("[shell] the link {link} did not open: {e}");
                false
            }
        },
        None => {
            eprintln!("[shell] a new window was refused: {url}");
            false
        }
    }
}

fn open_external(url: &str) -> Result<Value, String> {
    if !external_allowed(url) {
        return Err(format!("Only http, https and mailto links open in the Rust shell, not {url:?}"));
    }
    if st().test {
        record("open link", json!({ "url": url }));
        return Ok(Value::Null);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("rundll32.exe");
        c.raw_arg("url.dll,FileProtocolHandler").raw_arg(url);
        launch_outward(&mut c).map(|_| Value::Null)
    }
    #[cfg(not(windows))]
    launch_outward(Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(url)).map(|_| Value::Null)
}

/// Electron's openPath: '' when it opened, else the problem.
fn open_path(p: &str) -> Result<Value, String> {
    let path = PathBuf::from(p);
    if !path.exists() {
        return Ok(Value::from(format!("Failed to open path: {p} doesn't exist")));
    }
    if st().test {
        record("open path", json!({ "path": p }));
        return Ok(Value::from(""));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("rundll32.exe");
        c.raw_arg("shell32.dll,ShellExec_RunDLL").raw_arg(format!("\"{}\"", path.display()));
        Ok(Value::from(launch_outward(&mut c).err().unwrap_or_default()))
    }
    #[cfg(not(windows))]
    Ok(Value::from(launch_outward(Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(&path)).err().unwrap_or_default()))
}

fn show_item(p: &str) -> Result<Value, String> {
    if st().test {
        record("show in folder", json!({ "path": p }));
        return Ok(Value::Null);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("explorer.exe");
        c.raw_arg(format!("/select,\"{}\"", p.replace('/', "\\")));
        launch_outward(&mut c).map(|_| Value::Null)
    }
    #[cfg(not(windows))]
    launch_outward(Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(PathBuf::from(p).parent().unwrap_or(std::path::Path::new(p)))).map(|_| Value::Null)
}

/// The detached children started here, by the sidecar's id, with the shell's own
/// handles to them until each ends (native.child-kill; procown KeptChildren).
#[cfg(windows)]
fn kept() -> &'static procown::win::KeptChildren {
    static KEPT: OnceLock<procown::win::KeptChildren> = OnceLock::new();
    KEPT.get_or_init(procown::win::KeptChildren::new)
}

/// child_process.spawn(..., {detached: true}) from the main code (the
/// updater, a login terminal): it must outlive the app, so it leaves the job.
/// Real in test runs too (the check uses a harmless fixture).
///
/// `job` (only E.Mesh's Install, TOOL-47): it starts in a job of its own, so
/// native.child-kill with `tree` ends exactly what it started. Every start is
/// kept by its id with a handle of the shell's own until its waiting thread sees
/// it end; that thread forgets it before it sends native.child-exit, so a kill
/// that comes later finds nothing and ends nothing (the E.Mesh review's N1).
fn spawn_detached(shell: &Arc<Shell>, a: &Value) -> Result<Value, String> {
    let file = a["file"].as_str().ok_or("spawn-detached: no file")?;
    let mut c = Command::new(file);
    let verbatim = a["verbatim"].as_bool().unwrap_or(false);
    for arg in a["args"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        #[cfg(windows)]
        if verbatim {
            use std::os::windows::process::CommandExt;
            c.raw_arg(arg);
            continue;
        }
        let _ = verbatim;
        c.arg(arg);
    }
    if let Some(cwd) = a["cwd"].as_str().filter(|s| !s.is_empty()) {
        c.current_dir(cwd);
    }
    if let Some(env) = a["env"].as_object() {
        c.env_clear();
        for (k, v) in env {
            if let Some(v) = v.as_str() {
                c.env(k, v);
            }
        }
    }
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    // `hidden`: asked for explicitly (native.cjs, the spawn option evaniNoConsoleWindow; only E.Mesh's starts, TOOL-47): the
    // program and every console program it runs get no window (procown outward_flags). Every other start is as before.
    let hidden = a["hidden"].as_bool().unwrap_or(false);
    let id = a["id"].clone();
    let key = id.as_str().unwrap_or("").to_string();
    #[cfg(windows)]
    let (child, kept_ok) = {
        if a["job"].as_bool().unwrap_or(false) {
            let (mut child, job) = procown::win::spawn_outward_in_job(&mut c, hidden).map_err(|e| format!("spawn {file} ENOENT: {e}"))?;
            // Kept, or ended at once: a tree the shell couldn't end later is never left running unaccounted for.
            if let Err((e, job)) = kept().keep(&key, &child, Some(job)) {
                if let Some(job) = job {
                    let _ = job.terminate(1);
                }
                let _ = child.wait();
                return Err(format!("spawn {file}: couldn't keep track of it ({e})"));
            }
            (child, true)
        } else {
            let child = (if hidden { procown::win::spawn_outward_hidden(&mut c) } else { procown::win::spawn_outward(&mut c) }).map_err(|e| format!("spawn {file} ENOENT: {e}"))?;
            // Without a handle kept, a kill of it later ends nothing ("gone"); it still runs as asked.
            let ok = match kept().keep(&key, &child, None) {
                Ok(()) => true,
                Err((e, _)) => {
                    eprintln!("[shell] native: a detached start isn't kept by id: {e}");
                    false
                }
            };
            (child, ok)
        }
    };
    #[cfg(not(windows))]
    let (child, kept_ok) = ((if hidden { procown::platform::spawn_outward_hidden(&mut c) } else { procown::platform::spawn_outward(&mut c) }).map_err(|e| format!("spawn {file}: {e}"))?, false);
    let pid = child.id();
    let sh = shell.clone();
    std::thread::spawn(move || {
        let mut child = child;
        let code = child.wait().ok().and_then(|s| s.code());
        // Forgotten first: from here a kill finds nothing, whatever program gets this process id next.
        #[cfg(windows)]
        if kept_ok {
            kept().forget(&key);
        }
        #[cfg(not(windows))]
        let _ = (&key, kept_ok);
        sh.note("native.child-exit", json!({ "id": id, "code": code }));
    });
    Ok(json!({ "pid": pid, "kept": kept_ok }))
}

/// native.child-kill {id, tree}: ends a detached child this shell started, by
/// the sidecar's id, only through the shell's own handle to it (its job with
/// `tree`): "ended", "gone" (it had ended, or no such child: nothing was done),
/// "no-tree" or "failed". Never by a process id.
fn child_kill(a: &Value) -> Result<Value, String> {
    let id = a["id"].as_str().ok_or("child-kill: no id")?;
    let tree = a["tree"].as_bool().unwrap_or(false);
    #[cfg(windows)]
    return Ok(Value::from(kept().end(id, tree)));
    #[cfg(not(windows))]
    {
        let _ = (id, tree);
        Err(not_available(PREFIX, "child-kill"))
    }
}

// ---- Global shortcuts ----

fn shortcut_register(app: &AppHandle, accel: &str) -> Result<Value, String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let sc: Shortcut = accel.parse().map_err(|e| format!("{accel:?} isn't a shortcut the shell knows: {e}"))?;
    if st().test {
        record("global shortcut registered", json!({ "accel": accel }));
        st().fake_shortcuts.lock().unwrap().insert(accel.to_string());
        return Ok(Value::Bool(true));
    }
    app.global_shortcut().register(sc).map_err(|e| format!("couldn't register {accel}: {e}"))?;
    st().shortcuts.lock().unwrap().insert(sc.id(), accel.to_string());
    Ok(Value::Bool(true))
}

fn shortcut_unregister(app: &AppHandle, accel: &str) -> Result<Value, String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let Ok(sc) = accel.parse::<Shortcut>() else { return Ok(Value::Bool(false)) };
    if st().test {
        record("global shortcut unregistered", json!({ "accel": accel }));
        return Ok(Value::Bool(st().fake_shortcuts.lock().unwrap().remove(accel)));
    }
    st().shortcuts.lock().unwrap().remove(&sc.id());
    Ok(Value::Bool(app.global_shortcut().unregister(sc).is_ok()))
}

// ---- The taskbar's overlay icon (voice.ts: the microphone dot) ----

fn overlay_icon(app: &AppHandle, a: &Value) -> Result<Value, String> {
    let img = match (a["width"].as_u64(), a["height"].as_u64(), bytes_of(&a["rgba"])) {
        (Some(w), Some(h), Some(px)) if px.len() as u64 == w * h * 4 => Some((w as u32, h as u32, px)),
        _ => None,
    };
    if st().test {
        record("taskbar overlay icon", json!({ "icon": img.as_ref().map(|i| json!([i.0, i.1])), "description": a["description"] }));
        return Ok(Value::Null);
    }
    #[cfg(windows)]
    {
        let w = app.get_window(MAIN).ok_or("no window yet")?;
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let desc = a["description"].as_str().unwrap_or("").to_string();
        app.run_on_main_thread(move || winsys::set_overlay_icon(hwnd, img, &desc)).map_err(|e| e.to_string())?;
    }
    let _ = app;
    Ok(Value::Null)
}

// ---- Test ops (EVANI_SHELL_TEST_LINK=1 only) ----

fn test_op(app: &AppHandle, shell: &Arc<Shell>, name: &str, a: Value, reply: Reply) {
    match name {
        // The outward launcher with a harmless program: is it outside the app job?
        "outward" => {
            let mut c = Command::new(a["program"].as_str().unwrap_or(""));
            for arg in a["args"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
                c.arg(arg);
            }
            reply.done(launch_outward(&mut c).map(|pid| json!({ "pid": pid, "inAppJob": in_app_job(pid) })))
        }
        "in-job" => reply.ok(json!({ "inAppJob": in_app_job(a["pid"].as_u64().unwrap_or(0) as u32), "shellInAppJob": in_app_job(std::process::id()) })),
        "answer" => {
            st().answers.lock().unwrap().push_back(a);
            reply.ok(Value::Bool(true))
        }
        // A press of a registered (here: recorded) shortcut, through the plugin handler's path.
        "shortcut" => {
            let accel = a["accel"].as_str().unwrap_or("");
            let known = st().fake_shortcuts.lock().unwrap().contains(accel);
            if known {
                shortcut_pressed(shell, accel);
            }
            reply.ok(Value::Bool(known))
        }
        "tray" => reply.done(menus::test_tray_event(shell, &a)),
        "menu-click" => reply.ok(Value::Bool(menus::test_click(shell, a["id"].as_str().unwrap_or("")))),
        "menus" => reply.ok(menus::test_state()),
        // The page's right-click menu waiting in a test run, and picking from it (label null: closed).
        #[cfg(windows)]
        "page-menu" => crate::wv2::post(Box::new(move || reply.ok(page_menu::test_state()))),
        #[cfg(windows)]
        "page-menu-click" => {
            let label = a["label"].as_str().map(str::to_string);
            crate::wv2::post(Box::new(move || reply.ok(Value::Bool(page_menu::test_click(label.as_deref())))))
        }
        "window" => reply.done(titlebar::test_window(app, &a)),
        "capture" => {
            let app = app.clone();
            std::thread::spawn(move || reply.done(titlebar::test_capture(&app, &a).map(|(w, h, px)| json!({ "width": w, "height": h, "bgra": bytes(&px) }))));
        }
        _ => reply.err(format!("no test op native.test.{name}")),
    }
}

fn in_app_job(pid: u32) -> bool {
    #[cfg(windows)]
    {
        match procown::owner::get().and_then(|o| o.job.as_ref()) {
            Some(job) => procown::win::pid_in_job(job, pid),
            None => false,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::plugin::Plugin;

    #[test]
    fn dialog_plugin_leaves_alert_and_confirm_alone() {
        // The plugin on its own overrides window.alert/confirm; the wrapper must not.
        let raw = tauri_plugin_dialog::init::<Wry>();
        assert!(raw.initialization_script_2().is_some(), "the plugin no longer injects a script: re-check this wrapper");
        let wrapped = ScriptFree(tauri_plugin_dialog::init::<Wry>());
        assert_eq!(wrapped.name(), "dialog");
        assert!(wrapped.initialization_script().is_none() && wrapped.initialization_script_2().is_none());
    }

    #[test]
    fn page_links_are_web_addresses_only() {
        assert_eq!(page_link("http://localhost:8097/?live=1").as_deref(), Some("http://localhost:8097/?live=1"));
        assert_eq!(page_link("http://127.0.0.1:5173/a?x=1&y=2#z").as_deref(), Some("http://127.0.0.1:5173/a?x=1&y=2#z"));
        assert_eq!(page_link("https://evani.app/x").as_deref(), Some("https://evani.app/x"));
        // spaces and quotes are escaped by the parser, so one argument can't be split or closed
        assert_eq!(page_link("https://a.example/p q\"r").as_deref(), Some("https://a.example/p%20q%22r"));
        for bad in ["mailto:someone@example.com", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:display", "C:\\x.exe", "", "vibedeck://x", "http://", "data:text/html,hi"] {
            assert!(page_link(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn only_web_and_mail_links() {
        assert!(external_allowed("https://evani.app/x?y=1"));
        assert!(external_allowed("http://localhost:5173/"));
        assert!(external_allowed("mailto:someone@example.com"));
        for bad in ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:display", "C:\\x.exe", "", "vibedeck://x"] {
            assert!(!external_allowed(bad), "{bad}");
        }
    }
}
