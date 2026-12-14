// The main page's WebView2 pieces wry doesn't offer, set once the page exists
// (window.rs calls main_page_ready after add_child):
// - non-client region support, so the page's `app-region: drag` areas move
//   the window (Electron's frameless top bar);
// - dropped files' real paths (webUtils.getPathForFile): renderer-bridge.js
//   posts {evaniDrop: id} with the dropped File objects, WebView2 hands the
//   host each file's path, and the page gets them back before it re-dispatches
//   the drop to its own handlers;
// - the caption buttons' cut-out in wry's container window (titlebar.rs);
// - the right-click menu (page_menu.rs).

use std::sync::Arc;

use tauri::{AppHandle, Webview};

use crate::shell::Shell;

#[cfg(windows)]
pub fn main_page_ready(app: &AppHandle, shell: &Arc<Shell>, webview: &Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2Settings9, ICoreWebView2WebMessageReceivedEventArgs2};
    use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
    use windows::core::{Interface, PWSTR};

    let _ = shell;
    let app2 = app.clone();
    let page = webview.clone();
    let r = webview.with_webview(move |pv| unsafe {
        let controller = pv.controller();
        let Ok(core) = controller.CoreWebView2() else { return };
        match core.Settings().and_then(|s| s.cast::<ICoreWebView2Settings9>()) {
            Ok(s) => {
                if let Err(e) = s.SetIsNonClientRegionSupportEnabled(true) {
                    eprintln!("[shell] native: no app-region support in this WebView2: {e}");
                }
            }
            Err(e) => eprintln!("[shell] native: no app-region support in this WebView2: {e}"),
        }
        let mut token = Default::default();
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut src = PWSTR::null();
            args.Source(&mut src)?;
            let src = take_pwstr(src);
            if !tauri::Url::parse(&src).map(|u| crate::assets::is_own(&u)).unwrap_or(false) {
                return Ok(());
            }
            let mut msg = PWSTR::null();
            args.WebMessageAsJson(&mut msg)?;
            let raw = take_pwstr(msg);
            // Ours are JSON text (this WebView2 never hands the host an object
            // message); everything else here is Tauri's own IPC, left to wry.
            if !raw.contains("evaniDr") {
                return Ok(());
            }
            let msg = match serde_json::from_str::<serde_json::Value>(&raw).unwrap_or_default() {
                serde_json::Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
                v => v,
            };
            if let Some(how) = msg["evaniDrag"].as_str() {
                drag(&page, how);
                return Ok(());
            }
            let Some(id) = msg["evaniDrop"].as_u64() else { return Ok(()) };
            let mut paths: Vec<String> = Vec::new();
            if let Ok(objs) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>().and_then(|a| a.AdditionalObjects()) {
                let mut n = 0u32;
                objs.Count(&mut n)?;
                for i in 0..n {
                    let Ok(o) = objs.GetValueAtIndex(i) else { continue };
                    // Files only: a dropped folder's entry has no File object.
                    if let Ok(f) = o.cast::<ICoreWebView2File>() {
                        let mut p = PWSTR::null();
                        if f.Path(&mut p).is_ok() {
                            paths.push(take_pwstr(p));
                        }
                    }
                }
            }
            let js = format!("window.__evaniDropPaths&&window.__evaniDropPaths({id},{})", serde_json::Value::from(paths));
            let _ = page.eval(js);
            Ok(())
        }));
        if let Err(e) = core.add_WebMessageReceived(&handler, &mut token) {
            eprintln!("[shell] native: dropped files' paths won't be known: {e}");
        }
        let mut container = windows::Win32::Foundation::HWND::default();
        if controller.ParentWindow(&mut container).is_ok() {
            crate::titlebar::attach_container(container.0 as isize);
        }
        // The right-click menu (page_menu.rs).
        if let Err(e) = super::page_menu::attach(&app2, &core, container) {
            eprintln!("[shell] native: no right-click menu on the page: {e}");
        }
        // Its WebView2 failing: logged, the window shown, the page reloaded or a restart offered (visible.rs).
        let app3 = app2.clone();
        let failed = webview2_com::ProcessFailedEventHandler::create(Box::new(move |_, args| {
            // Its kind, and the reason and exit code where WebView2 gives them (wv2.rs failure_facts).
            let facts = crate::wv2::failure_facts(args.as_ref());
            let a = app3.clone();
            let _ = app3.run_on_main_thread(move || crate::visible::page_failed(&a, facts));
            Ok(())
        }));
        let mut failed_token = Default::default();
        if let Err(e) = core.add_ProcessFailed(&failed, &mut failed_token) {
            crate::visible::log(&format!("the main page's WebView2 failures won't be noticed: {e}"));
        }
    });
    if let Err(e) = r {
        eprintln!("[shell] native: couldn't reach the page's WebView2: {e}");
    }
}

/// A press in the page's drag area (renderer-bridge.js; WebView2's own
/// app-region support doesn't move a windowed page's window): "down" moves the
/// window as its title bar would, "double" maximizes or restores it. A test
/// window's move is recorded by titlebar.rs instead of following your mouse.
#[cfg(windows)]
fn drag(page: &Webview, how: &str) {
    let w = page.window();
    let test = super::is_test();
    match how {
        "down" if test && !crate::titlebar::subclassed() => super::record("window drag", serde_json::json!({ "how": how })),
        "down" => {
            let _ = w.start_dragging();
        }
        "double" if test => super::record("window drag", serde_json::json!({ "how": how })),
        "double" => {
            let _ = if w.is_maximized().unwrap_or(false) { w.unmaximize() } else { w.maximize() };
        }
        _ => {}
    }
}

#[cfg(not(windows))]
pub fn main_page_ready(_app: &AppHandle, _shell: &Arc<Shell>, _webview: &Webview) {}
