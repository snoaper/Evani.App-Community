// The main page's bridge (bridge/renderer-bridge.js): the preload's
// ipcRenderer over Tauri IPC. Three commands, for Evani.App's own page only;
// invoke and send also only on the channels the preload itself calls (S2,
// allowlist.rs). What passes goes to the sidecar in call order; answers come
// back to the page as "result" lines (router.rs).
//
// "Own page" is checked twice: the webview (the main one, its top document on
// the shell's own origin) and the caller. On Windows Tauri's scripts run in
// every frame (wry ignores main-frame-only there), so a frame inside the page
// has __TAURI_INTERNALS__ too. Its calls come over Tauri's fetch route, whose
// Origin header the browser sets (a page can't): it must be the shell's own
// origin. The postMessage route carries no Origin, but only the top document
// can use it (and the main page's frames lose chrome.webview: guests.rs).
// Frames on the shell's own origin are refused in the main page (guests.rs),
// so the top document is the only own-origin caller.

use std::sync::Arc;

use serde_json::{json, Value};

use crate::config::ShellConfig;
use crate::shell::Shell;
use crate::{assets, window::{is_app_label, MAIN}};

const REFUSED: &str = "Not allowed: only Evani.App's own window can ask for this.";

fn own_page(webview: &tauri::Webview, request: &tauri::ipc::Request<'_>, what: &str) -> Result<(), String> {
    // The main page, or the page of one of Evani.App's extra windows (window.rs create_app_window).
    let own = (webview.label() == MAIN || is_app_label(webview.label())) && webview.url().map(|u| assets::is_own(&u)).unwrap_or(false);
    if !own {
        return Err(REFUSED.into());
    }
    match caller_origin(request.headers().get("origin").map(|v| v.to_str().unwrap_or("?"))) {
        Ok(()) => Ok(()),
        Err(origin) => {
            eprintln!("[shell] bridge: refused {what} from {origin} (not the page's own origin)");
            Err(REFUSED.into())
        }
    }
}

/// The caller's Origin header, if it sent one: the shell's own origin only.
/// None: the postMessage route (the top document's own).
fn caller_origin(origin: Option<&str>) -> Result<(), String> {
    let Some(o) = origin else { return Ok(()) };
    match tauri::Url::parse(o) {
        Ok(u) if assets::is_own(&u) => Ok(()),
        _ => Err(o.chars().take(120).collect()),
    }
}

/// ipcRenderer.invoke: queued to the sidecar in call order.
#[tauri::command]
pub fn bridge_invoke(webview: tauri::Webview, request: tauri::ipc::Request<'_>, shell: tauri::State<'_, Arc<Shell>>, id: String, channel: String, args: Value) -> Result<(), String> {
    own_page(&webview, &request, "bridge_invoke")?;
    shell.allow.check_invoke(&channel)?;
    // An extra window's call names its window, so the answer goes back there and main knows who asked.
    match from_window(&webview) {
        Some(win) => shell.to_sidecar(json!({ "t": "invoke", "id": id, "channel": channel, "args": args, "win": win })),
        None => shell.to_sidecar(json!({ "t": "invoke", "id": id, "channel": channel, "args": args })),
    }
    Ok(())
}

/// ipcRenderer.send.
#[tauri::command]
pub fn bridge_send(webview: tauri::Webview, request: tauri::ipc::Request<'_>, shell: tauri::State<'_, Arc<Shell>>, channel: String, args: Value) -> Result<(), String> {
    own_page(&webview, &request, "bridge_send")?;
    shell.allow.check_send(&channel)?;
    match from_window(&webview) {
        Some(win) => shell.to_sidecar(json!({ "t": "send", "channel": channel, "args": args, "win": win })),
        None => shell.to_sidecar(json!({ "t": "send", "channel": channel, "args": args })),
    }
    Ok(())
}

/// The extra window a call came from (None: the main page).
fn from_window(webview: &tauri::Webview) -> Option<String> {
    let l = webview.label();
    is_app_label(l).then(|| l.to_string())
}

/// The bridge's first call (it settles which IPC route the page uses).
#[tauri::command]
pub fn bridge_hello(webview: tauri::Webview, request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    own_page(&webview, &request, "bridge_hello")?;
    Ok(json!({ "os": std::env::consts::OS }))
}

/// The preload the page runs: the same file Electron runs.
pub fn read_preload(cfg: &ShellConfig) -> Result<String, String> {
    let p = cfg.build.join("preload").join("index.js");
    std::fs::read_to_string(&p).map_err(|e| format!("couldn't read {}: {e}", p.display()))
}

/// The page's init script: renderer-bridge.js with the preload at its marker.
pub fn script(cfg: &ShellConfig, preload: &str) -> Result<String, String> {
    let p = cfg.bridge.join("renderer-bridge.js");
    let bridge = std::fs::read_to_string(&p).map_err(|e| format!("couldn't read {}: {e}", p.display()))?;
    if !bridge.contains("/*@@PRELOAD@@*/") {
        return Err("renderer-bridge.js has no preload marker".into());
    }
    Ok(bridge.replacen("/*@@PRELOAD@@*/", preload, 1))
}

#[cfg(test)]
mod tests {
    use super::caller_origin;

    #[test]
    fn only_the_shells_own_origin_may_call() {
        // The postMessage route: no Origin (the top document only).
        assert!(caller_origin(None).is_ok());
        // The page's own origin, as the browser sends it.
        let own = if cfg!(windows) { "http://evani.localhost" } else { "evani://localhost" };
        assert!(caller_origin(Some(own)).is_ok());
        for o in ["null", "vibedeck-artifact://v0123456789abcdef01234567", "http://127.0.0.1:5173", "http://ipc.localhost", "http://evani.localhost.example.com", "https://evil.example", "", "?"] {
            assert!(caller_origin(Some(o)).is_err(), "{o} passed");
        }
    }
}
