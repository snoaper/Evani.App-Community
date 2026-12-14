// Trial b: the Browser tab's pages as child webviews of the main window
// (Tauri multi-webview, the "unstable" feature), with the rules Electron's
// browserPages.ts gives them today, as far as Tauri 2.12 can express them:
//
//   - a session of their own: a WebView2 user data folder per partition
//     (Electron: session.fromPartition), shared with nothing else
//   - no bridge: they are not on the shell's own protocol, so Tauri refuses
//     their IPC, and the bridge commands only answer the webview "main"
//   - every permission refused except locking the mouse pointer
//     (Electron also allows clipboard writes and full screen, which WebView2
//     doesn't ask about)
//   - only http(s) and about:blank pages (main frame: Tauri's on_navigation)
//   - new windows refused and opened in the same view
//   - downloads to a folder of the profile, with the outcome reported
//
// Each decision is printed as a "TRIAL-B {json}" line for the harness
// (rust-shell/scripts/trials.mjs browser).

use std::path::PathBuf;

use serde_json::json;
use tauri::webview::{NewWindowResponse, PermissionKind, PermissionResponse, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Runtime, Url, WebviewUrl, Window};

fn report(what: &str, label: &str, detail: serde_json::Value) {
    println!("TRIAL-B {}", json!({ "what": what, "view": label, "detail": detail }));
}

/// Pages allowed in a browser view (Electron: browserCore's page check).
pub fn page_allowed(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") || url.as_str() == "about:blank"
}

fn guest<R: Runtime>(app: &AppHandle<R>, label: &str, url: Url, data: PathBuf) -> WebviewBuilder<R> {
    let (l1, l2, l3, l4) = (label.to_string(), label.to_string(), label.to_string(), label.to_string());
    let app_nav = app.clone();
    let downloads = data.join("downloads");
    WebviewBuilder::new(label, WebviewUrl::External(url))
        .data_directory(data)
        .on_navigation(move |u| {
            let ok = page_allowed(u);
            report("navigation", &l1, json!({ "url": u.as_str(), "allowed": ok }));
            ok
        })
        .on_new_window(move |u, _features| {
            report("new-window", &l2, json!({ "url": u.as_str(), "opened": "same view" }));
            if page_allowed(&u) {
                let app = app_nav.clone();
                let label = l2.clone();
                // Not from inside WebView2's own callback.
                std::thread::spawn(move || {
                    if let Some(w) = app.get_webview(&label) {
                        let _ = w.navigate(u);
                    }
                });
            }
            NewWindowResponse::Deny
        })
        .on_permission_request(move |_w, kind| {
            let allow = matches!(kind, PermissionKind::PointerLock);
            report("permission", &l3, json!({ "kind": kind.to_string(), "allowed": allow }));
            if allow {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Deny
            }
        })
        .on_download(move |_w, event| {
            match event {
                tauri::webview::DownloadEvent::Requested { url, destination } => {
                    let name = destination.file_name().map(|n| n.to_owned()).unwrap_or_else(|| "download".into());
                    let _ = std::fs::create_dir_all(&downloads);
                    *destination = downloads.join(name);
                    report("download", &l4, json!({ "url": url.as_str(), "to": destination.display().to_string() }));
                }
                tauri::webview::DownloadEvent::Finished { url, path, success } => {
                    report("download-done", &l4, json!({ "url": url.as_str(), "path": path.map(|p| p.display().to_string()), "ok": success }));
                }
                _ => {}
            }
            true
        })
}

/// Opens views A and B (separate partitions) over the main window's top-left.
pub fn open<R: Runtime>(app: &AppHandle<R>, window: &Window<R>, base: &str, profile: &std::path::Path) -> Result<(), String> {
    let root = profile.join("webview-partitions");
    for (i, name) in ["a", "b"].iter().enumerate() {
        let url = Url::parse(base).and_then(|b| b.join(name)).map_err(|e| e.to_string())?;
        let label = format!("guest-{name}");
        let b = guest(app, &label, url, root.join(name));
        window.add_child(b, LogicalPosition::new(i as f64 * 420.0, 40.0), LogicalSize::new(400.0, 300.0)).map_err(|e| e.to_string())?;
        report("opened", &label, json!({ "partition": root.join(name).display().to_string() }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_pages() {
        for ok in ["http://127.0.0.1:5000/a", "https://example.com/", "about:blank"] {
            assert!(page_allowed(&Url::parse(ok).unwrap()), "{ok}");
        }
        for no in ["file:///C:/Windows/win.ini", "data:text/html,hi", "javascript:alert(1)", "evani://localhost/index.html", "edge://settings", "vibedeck-asset://x/y"] {
            assert!(!page_allowed(&Url::parse(no).unwrap()), "{no}");
        }
    }
}
