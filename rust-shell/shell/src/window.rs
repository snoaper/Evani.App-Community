// The main window and its page (Electron's first BrowserWindow): made, loaded
// and driven by the sidecar's stage-1 lines (create-window, load, window,
// theme-source; router.rs). Other windows and web views are guests.rs's.

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse, WebviewBuilder};
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WindowEvent};

use crate::config::ShellConfig;
use crate::shell::Shell;
use crate::{assets, offscreen, recovery, trial_b, visible};

pub const MAIN: &str = "main";

pub fn color_of(s: &str) -> Option<tauri::window::Color> {
    let h = s.trim().strip_prefix('#')?;
    let n = |i: usize| u8::from_str_radix(h.get(i..i + 2)?, 16).ok();
    match h.len() {
        6 => Some(tauri::window::Color(n(0)?, n(2)?, n(4)?, 255)),
        8 => Some(tauri::window::Color(n(2)?, n(4)?, n(6)?, n(0)?)),
        _ => None,
    }
}

pub fn theme_of(source: &str) -> Option<Theme> {
    match source {
        "dark" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None,
    }
}

pub fn create_window(app: &AppHandle, shell: &Arc<Shell>, o: &Value) -> Result<(), String> {
    if app.get_window(MAIN).is_some() {
        return Ok(());
    }
    if let Some(src) = o["themeSource"].as_str() {
        *shell.theme_source.lock().unwrap() = src.to_string();
    }
    let num = |k: &str, d: f64| o[k].as_f64().unwrap_or(d);
    let mut b = tauri::window::WindowBuilder::new(app, MAIN)
        .title(o["title"].as_str().unwrap_or("Evani.App"))
        .inner_size(num("width", 1440.0), num("height", 900.0))
        .min_inner_size(num("minWidth", 960.0), num("minHeight", 600.0))
        .theme(theme_of(&shell.theme_source.lock().unwrap()))
        .visible(false);
    if let Some(c) = o["backgroundColor"].as_str().and_then(color_of) {
        b = b.background_color(c);
    }
    if shell.cfg.offscreen {
        b = b.skip_taskbar(true).focused(false).focusable(false);
    }
    let window = b.build().map_err(|e| format!("couldn't make the window: {e}"))?;
    let sh = shell.clone();
    let me = window.clone();
    let minimized = std::sync::atomic::AtomicBool::new(false);
    let maximized = std::sync::atomic::AtomicBool::new(false);
    let full = std::sync::atomic::AtomicBool::new(false);
    window.on_window_event(move |e| {
        let name = match e {
            WindowEvent::Focused(true) => "focus",
            WindowEvent::Focused(false) => "blur",
            WindowEvent::Resized(_) => {
                // Electron's minimize and restore (window.cjs isMinimized): the Browser tab, the
                // Evani.dev game and App Studio's frames go quiet while the window is down.
                let now = me.is_minimized().unwrap_or(false);
                if now != minimized.swap(now, std::sync::atomic::Ordering::SeqCst) {
                    sh.to_sidecar(json!({ "t": "window-event", "name": if now { "minimize" } else { "restore" } }));
                }
                // ... and maximize / unmaximize, enter- / leave-full-screen (window.cjs isMaximized, isFullScreen):
                // the Evani.dev tab's full screen puts the window back as it was (shared/evaniDevFullscreen.ts).
                let zoomed = me.is_maximized().unwrap_or(false);
                if zoomed != maximized.swap(zoomed, std::sync::atomic::Ordering::SeqCst) {
                    sh.to_sidecar(json!({ "t": "window-event", "name": if zoomed { "maximize" } else { "unmaximize" } }));
                }
                let fs = me.is_fullscreen().unwrap_or(false);
                if fs != full.swap(fs, std::sync::atomic::Ordering::SeqCst) {
                    sh.to_sidecar(json!({ "t": "window-event", "name": if fs { "enter-full-screen" } else { "leave-full-screen" } }));
                }
                "resize"
            }
            WindowEvent::Moved(_) => "move",
            WindowEvent::CloseRequested { api, .. } => {
                // The main code decides (tray.ts may hide instead); it sends "destroy" to really close.
                if sh.link.is_up() && !sh.quitting.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                }
                "close"
            }
            WindowEvent::Destroyed => "closed",
            WindowEvent::ThemeChanged(t) => {
                if sh.theme_source.lock().unwrap().as_str() == "system" {
                    sh.to_sidecar(json!({ "t": "theme", "dark": *t == Theme::Dark }));
                }
                return;
            }
            _ => return,
        };
        sh.to_sidecar(json!({ "t": "window-event", "name": name }));
    });
    let size = (num("width", 1440.0), num("height", 900.0));
    if shell.cfg.offscreen {
        offscreen::place(&window)?;
    } else if o["show"].as_bool().unwrap_or(true) && !shell.cfg.headless {
        // Fully on a screen before it's shown, also a small one (visible.rs).
        visible::fit_min_size(&window, (num("minWidth", 960.0), num("minHeight", 600.0)));
        if recovery::reset_asked(&shell.cfg.args) {
            // The recovery screen's Reset window position: the middle of the main screen.
            recovery::centre_on_main(&window, size);
        } else {
            visible::place(&window, visible::When::Made, "made");
        }
        let _ = window.show();
    }
    // A recovery screen waiting for this window goes (recovery.rs).
    recovery::main_window_made(app, size);
    Ok(())
}

pub fn browser_args(cfg: &ShellConfig) -> String {
    // Tauri's own defaults, which giving any arguments replaces.
    let mut features = String::from("msWebOOUI,msPdfOOUI,msSmartScreenProtection");
    let mut args = Vec::new();
    if cfg.offscreen {
        // As the Electron test copies (scripts/*-check.mjs): keep drawing off-screen.
        features.push_str(",CalculateNativeWinOcclusion");
    }
    if cfg.offscreen || cfg.headless || cfg.smoke {
        // A test copy makes no sound on the speakers; its pages' audio still runs (shared/hiddenAudio.ts).
        args.push("--mute-audio".to_string());
        // Nor are its hidden pages' processes put at idle priority or on EcoQoS: one such process's
        // ending thread held the graphics driver's lock for seconds while the owner's screen
        // froze (18 Nov 2026; src/shared/gpuBrowserFlags.ts withFullSpeedChildren, the same list).
        features.push_str(",UseEcoQoSForBackgroundProcess");
        args.push("--disable-backgrounding-occluded-windows".to_string());
        args.push("--disable-renderer-backgrounding".to_string());
        args.push("--disable-background-timer-throttling".to_string());
    }
    if let Some(p) = cfg.debug_port {
        args.push(format!("--remote-debugging-port={p}"));
    }
    if software_drawing(cfg) {
        args.push("--disable-gpu".to_string());
    }
    args.insert(0, format!("--disable-features={features}"));
    args.join(" ")
}

/// Settings › Graphics card "Never", or Automatic after the graphics driver kept failing
/// (src/main/gpuGuard.ts writes gpu-window.json in the profile: what the next start should
/// do). Read once per run: every WebView2 on this profile must get the same arguments.
fn software_drawing(cfg: &ShellConfig) -> bool {
    static SOFTWARE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *SOFTWARE.get_or_init(|| software_in(&std::fs::read_to_string(cfg.profile.join("gpu-window.json")).unwrap_or_default()))
}

/// The file's `software`; anything else (missing, damaged) is drawing with the card, as before.
fn software_in(text: &str) -> bool {
    serde_json::from_str::<Value>(text).ok().and_then(|v| v["software"].as_bool()).unwrap_or(false)
}

#[cfg(test)]
mod gpu_window_tests {
    use super::software_in;

    #[test]
    fn reads_the_graphics_choice() {
        assert!(software_in(r#"{"software":true}"#));
        assert!(!software_in(r#"{"software":false}"#));
        assert!(!software_in(""));
        assert!(!software_in("not json"));
        assert!(!software_in(r#"{"software":"yes"}"#));
    }
}

/// The page the engine last asked for (file, query): what a rebuilt page loads.
static LAST_LOAD: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);

pub fn load(app: &AppHandle, shell: &Arc<Shell>, file: &str, query: &str) -> Result<(), String> {
    *LAST_LOAD.lock().unwrap() = Some((file.to_string(), query.to_string()));
    add_page(app, shell, file, query, false)
}

/// visible.rs, on the main thread, once guests.rs has a new environment after
/// WebView2 itself ended: the dead page goes and a new one loads the last page
/// asked for, in the same window. The engine, chats and helpers carry on.
pub fn rebuild(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let (file, query) = LAST_LOAD.lock().unwrap().clone().ok_or("no page was loaded yet")?;
    if let Some(dead) = app.get_webview(MAIN) {
        dead.close().map_err(|e| format!("the dead page couldn't be closed: {e}"))?;
    }
    if app.get_webview(MAIN).is_some() {
        return Err("the dead page is still there".into());
    }
    add_page(app, shell, &file, &query, true)
}

fn add_page(app: &AppHandle, shell: &Arc<Shell>, file: &str, query: &str, rebuilt: bool) -> Result<(), String> {
    let url = assets::url_of(file, query);
    if let Some(wv) = app.get_webview(MAIN) {
        return wv.navigate(url).map_err(|e| e.to_string());
    }
    let window = app.get_window(MAIN).ok_or("load before the window was made")?;
    let sh = shell.clone();
    // Windows: the page starts blank and is loaded once native/page.rs has set
    // WebView2's options, which only apply from the next navigation (app-region).
    let first = if cfg!(windows) { WebviewUrl::External("about:blank".parse().unwrap()) } else { WebviewUrl::CustomProtocol(url.clone()) };
    #[allow(unused_mut)]
    let mut builder = WebviewBuilder::new(MAIN, first)
        .initialization_script(shell.bridge_script.clone())
        .data_directory(shell.cfg.profile.join("WebView2"))
        .additional_browser_args(&browser_args(&shell.cfg))
        // Electron's main window refuses every navigation but its own loads.
        .on_navigation(|u| assets::is_own(u))
        .on_new_window(|u, _| {
            // Electron: links open in your normal browser, never in a window of the app.
            // The page's chat links are target=_blank, so they arrive here; web links go
            // out through native::open_external, the rest is refused.
            crate::native::open_page_link(u.as_str());
            NewWindowResponse::Deny
        })
        // Only this page may use the microphone (voice.ts); nothing else is granted.
        .on_permission_request(|_w, kind| if matches!(kind, PermissionKind::Microphone) { PermissionResponse::Allow } else { PermissionResponse::Deny })
        .on_page_load(move |w, p| {
            if p.event() == PageLoadEvent::Finished && assets::is_own(p.url()) {
                visible::page_loaded();
                recovery::main_page_loaded(w.app_handle());
                sh.to_sidecar(json!({ "t": "window-event", "name": "dom-ready" }));
                sh.to_sidecar(json!({ "t": "window-event", "name": "did-finish-load" }));
            }
        })
        .auto_resize()
        // Tauri's own drop handler would keep drops from the page (native/page.rs does the paths).
        .disable_drag_drop_handler();
    // One environment for the main page and the web views (guests.rs): the
    // app's schemes are registered in it.
    #[cfg(windows)]
    if let Some(env) = crate::guests::main_environment() {
        builder = builder.with_environment(env);
    }
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let webview = window.add_child(builder, tauri::PhysicalPosition::new(0, 0), size).map_err(|e| format!("couldn't make the page: {e}"))?;
    crate::native::main_page_ready(app, shell, &webview);
    crate::guests::main_page_added(app, shell);
    // A page that never loads still gets a shown window (visible.rs).
    visible::watch_page(app, shell);
    if cfg!(windows) {
        webview.navigate(url).map_err(|e| e.to_string())?;
    }
    // Trial B's own view was made with the first page; a rebuilt page doesn't make it again.
    if let Some(base) = shell.cfg.trial_b.clone().filter(|_| !rebuilt) {
        trial_b::open(app, &window, &base, &shell.cfg.profile)?;
    }
    Ok(())
}

pub fn window_op(app: &AppHandle, shell: &Arc<Shell>, v: &Value) {
    let Some(w) = app.get_window(MAIN) else { return };
    let op = v["op"].as_str().unwrap_or("");
    if op == "keep-running" {
        keep_running(app, shell, v["value"].as_bool().unwrap_or(false));
        return;
    }
    // A test window stays where it is: never shown on a screen, never focused.
    if shell.cfg.offscreen && matches!(op, "show" | "show-inactive" | "focus" | "restore" | "maximize" | "unmaximize" | "fullscreen") {
        return;
    }
    // ... and a hidden test copy never goes full screen (that could put it on a screen).
    if (shell.cfg.headless || shell.cfg.smoke) && op == "fullscreen" {
        return;
    }
    let _ = match op {
        "show" => w.show(),
        "show-inactive" => w.show(),
        // A test window was shown behind tao's back (offscreen.rs), so tao thinks it's hidden already.
        "hide" if shell.cfg.offscreen => crate::offscreen::hide(&w),
        "hide" => w.hide(),
        "focus" => w.set_focus(),
        "close" => w.close(),
        "destroy" => w.destroy(),
        "minimize" => w.minimize(),
        "maximize" => w.maximize(),
        "unmaximize" => w.unmaximize(),
        "restore" => w.unminimize(),
        // Borderless full screen on the window's monitor; leaving puts back the placement it had (tao).
        "fullscreen" => w.set_fullscreen(v["value"].as_bool().unwrap_or(false)),
        "title" => w.set_title(v["value"].as_str().unwrap_or("")),
        "background" => match v["value"].as_str().and_then(color_of) {
            Some(c) => w.set_background_color(Some(c)),
            None => Ok(()),
        },
        "reload" => match app.get_webview(MAIN) {
            Some(wv) => wv.reload(),
            None => Ok(()),
        },
        _ => Ok(()),
    };
    // Shown or brought back: somewhere you can see it (a screen unplugged
    // while it was hidden or minimised). Never a test copy's window.
    if matches!(op, "show" | "show-inactive" | "restore" | "focus") && !visible::is_test(shell) {
        visible::place(&w, visible::When::Shown, op);
    }
}

/// webContents.setBackgroundThrottling(false) on the main window (window.cjs), while a long
/// job runs (a Motion export, src/main/keepRunning.ts): its page keeps full speed while the
/// window is minimised or covered; true again puts things back (keep_running.rs).
fn keep_running(app: &AppHandle, shell: &Arc<Shell>, on: bool) {
    crate::keep_running::want(on);
    let Some(wv) = app.get_webview(MAIN) else { return };
    #[cfg(target_os = "macos")]
    if !on {
        let _ = wv.with_webview(|_| crate::keep_running::end_mac());
        return;
    }
    if !on {
        return;
    }
    #[cfg(windows)]
    {
        let link = shell.link.clone();
        let _ = wv.with_webview(move |p| {
            let mut pid = 0u32;
            if let Ok(core) = unsafe { p.controller().CoreWebView2() } {
                let _ = unsafe { core.BrowserProcessId(&mut pid) };
            }
            if pid != 0 {
                crate::keep_running::hold(pid, move || link.is_up());
            }
        });
    }
    #[cfg(target_os = "macos")]
    {
        let _ = shell;
        let _ = wv.with_webview(|p| crate::keep_running::hold_mac(p.inner() as *mut std::ffi::c_void));
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = (wv, shell);
}

/// nativeTheme.themeSource from the sidecar: the window's theme (and so the
/// page's prefers-color-scheme) follows it.
pub fn set_theme_source(app: &AppHandle, shell: &Arc<Shell>, src: &str) {
    *shell.theme_source.lock().unwrap() = src.to_string();
    if let Some(w) = app.get_window(MAIN) {
        let _ = w.set_theme(theme_of(src));
    }
    for (label, w) in app.windows() {
        if is_app_label(&label) {
            let _ = w.set_theme(theme_of(src));
        }
    }
}

// ---- More windows of Evani.App's own (src/main/popoutWindows.ts: a tab's "Open in new window") ----
//
// The same page and bridge as the main window (the init script, the app's schemes, the frame guard), each in a
// window labelled "app-<n>" with the system's own title bar. bridge.rs lets its page call like the main page and
// tags its calls with the label; its answers and events come back as app-result / app-event lines (router.rs).
// The shim's side is bridge/shim/window.cjs (AppWindow).

/// A label of one of Evani.App's own extra windows: "app-" and up to six digits.
pub fn is_app_label(label: &str) -> bool {
    label.strip_prefix("app-").map(|n| !n.is_empty() && n.len() <= 6 && n.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false)
}

/// Where a new window opens: `offset` down and right of the main window, kept on that window's screen.
fn place_near_main(app: &AppHandle, window: &tauri::Window, offset: (f64, f64), size: (f64, f64)) {
    let Some(main) = app.get_window(MAIN) else { return };
    let Ok(pos) = main.outer_position() else { return };
    let scale = main.scale_factor().unwrap_or(1.0);
    let mut x = pos.x as f64 + offset.0 * scale;
    let mut y = pos.y as f64 + offset.1 * scale;
    let (w, h) = (size.0 * scale, size.1 * scale);
    if let Ok(Some(m)) = main.current_monitor() {
        let wa = m.work_area();
        let (ax, ay, aw, ah) = (wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64);
        if x + w > ax + aw {
            x = ax + aw - w;
        }
        if y + h > ay + ah {
            y = ay + ah - h;
        }
        x = x.max(ax);
        y = y.max(ay);
    }
    let _ = window.set_position(tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32));
}

/// app-create {win, options: {width, height, minWidth, minHeight, title, backgroundColor, x, y, show}}: the window.
pub fn create_app_window(app: &AppHandle, shell: &Arc<Shell>, v: &Value) -> Result<(), String> {
    let label = v["win"].as_str().unwrap_or("");
    if !is_app_label(label) {
        return Err(format!("{label:?} isn't an app window's label"));
    }
    if app.get_window(label).is_some() {
        return Ok(());
    }
    let o = &v["options"];
    let num = |k: &str, d: f64| o[k].as_f64().unwrap_or(d);
    let size = (num("width", 1100.0), num("height", 760.0));
    let mut b = tauri::window::WindowBuilder::new(app, label)
        .title(o["title"].as_str().unwrap_or("Evani.App"))
        .inner_size(size.0, size.1)
        .min_inner_size(num("minWidth", 640.0), num("minHeight", 480.0))
        .theme(theme_of(&shell.theme_source.lock().unwrap()))
        .visible(false);
    if let Some(c) = o["backgroundColor"].as_str().and_then(color_of) {
        b = b.background_color(c);
    }
    if shell.cfg.offscreen || shell.cfg.headless || shell.cfg.smoke {
        b = b.skip_taskbar(true).focused(false).focusable(false);
    }
    let window = b.build().map_err(|e| format!("couldn't make the window: {e}"))?;
    let sh = shell.clone();
    let me = label.to_string();
    let w2 = window.clone();
    window.on_window_event(move |e| {
        let name = match e {
            WindowEvent::Focused(true) => "focus",
            WindowEvent::Focused(false) => "blur",
            WindowEvent::Resized(_) => "resize",
            WindowEvent::Moved(_) => "move",
            WindowEvent::CloseRequested { api, .. } => {
                // As the main window: the main code decides, and sends "destroy" to really close.
                if sh.link.is_up() && !sh.quitting.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                } else if let Some(wid) = crate::guests::wid_of_app_label(&me) {
                    // Closing now: a popped-out Browser tab's pages go back to the main window first.
                    crate::guests::rescue_views(w2.app_handle(), &sh, wid);
                }
                "close"
            }
            WindowEvent::Destroyed => "closed",
            _ => return,
        };
        // Its place and size (the shim's getContentBounds: where a popped-out Browser tab's page goes).
        sh.to_sidecar(json!({ "t": "window-event", "name": name, "win": me, "bounds": app_bounds_of(&w2), "minimized": w2.is_minimized().unwrap_or(false) }));
    });
    if shell.cfg.offscreen {
        offscreen::place(&window)?;
    } else {
        place_near_main(app, &window, (num("x", 48.0), num("y", 48.0)), size);
        if o["show"].as_bool().unwrap_or(true) && !shell.cfg.headless && !shell.cfg.smoke {
            bring_app_window_forward(app, label);
        }
    }
    Ok(())
}

/// A window's place and size in DIP, as Electron's getBounds (outer) and getContentBounds (contentWidth/Height).
fn app_bounds_of(w: &tauri::Window) -> Value {
    let s = w.scale_factor().unwrap_or(1.0);
    let (p, z) = (w.outer_position().unwrap_or_default(), w.outer_size().unwrap_or_default());
    let c = w.inner_size().unwrap_or_default();
    json!({
        "x": (p.x as f64 / s).round(), "y": (p.y as f64 / s).round(),
        "width": (z.width as f64 / s).round(), "height": (z.height as f64 / s).round(),
        "contentWidth": (c.width as f64 / s).round(), "contentHeight": (c.height as f64 / s).round(),
    })
}

/// One of the extra windows in front with the focus: restored, shown, raised over the main window, and its page
/// taking the keys. The first pop-out as every later one (owner, 19 Nov 2026: "it is also not coming to the front
/// when it pops out first time"). Each time it says in shell-window.log whether Windows put it in front.
fn bring_app_window_forward(app: &AppHandle, label: &str) {
    let Some(w) = app.get_window(label) else { return };
    let _ = w.unminimize();
    let _ = w.show();
    // After the show above (the same event loop, in order), on the window's own thread.
    let a = app.clone();
    let me = label.to_string();
    let _ = app.run_on_main_thread(move || {
        let Some(w) = a.get_window(&me) else { return };
        let front = raise(&w);
        if let Some(wv) = a.get_webview(&me) {
            let _ = wv.set_focus();
        }
        visible::log(&format!("pop-out window {me} brought forward (in front: {})", if front { "yes" } else { "no" }));
    });
}

/// Windows lets a program put its window in front only while it has the foreground, so: the plain way first;
/// if Windows refuses, the input of the window in front is joined for a moment (AttachThreadInput) and the window
/// is lifted over it (top-most and back) and activated. No key is pressed for it (tao's set_focus would send Alt).
/// True: it is the foreground window now.
#[cfg(windows)]
fn raise(w: &tauri::Window) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{SetActiveWindow, SetFocus};
    use windows_sys::Win32::UI::WindowsAndMessaging::{BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow, SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW};
    let Ok(h) = w.hwnd() else { return false };
    let hwnd = h.0 as HWND;
    unsafe {
        if GetForegroundWindow() == hwnd || (SetForegroundWindow(hwnd) != 0 && GetForegroundWindow() == hwnd) {
            SetFocus(hwnd);
            return true;
        }
        let fg = GetForegroundWindow();
        let mine = GetCurrentThreadId();
        let theirs = if fg.is_null() { 0 } else { GetWindowThreadProcessId(fg, std::ptr::null_mut()) };
        let joined = theirs != 0 && theirs != mine && AttachThreadInput(mine, theirs, 1) != 0;
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        SetActiveWindow(hwnd);
        SetFocus(hwnd);
        if joined {
            AttachThreadInput(mine, theirs, 0);
        }
        GetForegroundWindow() == hwnd
    }
}

#[cfg(not(windows))]
fn raise(w: &tauri::Window) -> bool {
    w.set_focus().is_ok()
}

/// app-load {win, file, query}: the app's page in that window, with the main page's bridge and schemes.
pub fn load_app_page(app: &AppHandle, shell: &Arc<Shell>, v: &Value) -> Result<(), String> {
    let label = v["win"].as_str().unwrap_or("");
    if !is_app_label(label) {
        return Err(format!("{label:?} isn't an app window's label"));
    }
    let url = assets::url_of(v["file"].as_str().unwrap_or("index.html"), v["query"].as_str().unwrap_or(""));
    if let Some(wv) = app.get_webview(label) {
        return wv.navigate(url).map_err(|e| e.to_string());
    }
    let window = app.get_window(label).ok_or("load before the window was made")?;
    let sh = shell.clone();
    let me = label.to_string();
    let first = if cfg!(windows) { WebviewUrl::External("about:blank".parse().unwrap()) } else { WebviewUrl::CustomProtocol(url.clone()) };
    #[allow(unused_mut)]
    let mut builder = WebviewBuilder::new(label, first)
        .initialization_script(shell.bridge_script.clone())
        .data_directory(shell.cfg.profile.join("WebView2"))
        .additional_browser_args(&browser_args(&shell.cfg))
        .on_navigation(|u| assets::is_own(u))
        .on_new_window(|u, _| {
            crate::native::open_page_link(u.as_str());
            NewWindowResponse::Deny
        })
        .on_permission_request(|_w, _kind| PermissionResponse::Deny)
        .on_page_load(move |_w, p| {
            if p.event() == PageLoadEvent::Finished && assets::is_own(p.url()) {
                sh.to_sidecar(json!({ "t": "window-event", "name": "dom-ready", "win": me }));
                sh.to_sidecar(json!({ "t": "window-event", "name": "did-finish-load", "win": me }));
            }
        })
        .auto_resize()
        .disable_drag_drop_handler()
        // Never focused while its window is still hidden: that took the focus from the main window into a window
        // nobody could see (the main page's open menu then failed on its blur), and the pop-out, shown later,
        // stayed behind. It takes the focus when it is shown (bring_app_window_forward).
        .focused(false);
    #[cfg(windows)]
    if let Some(env) = crate::guests::main_environment() {
        builder = builder.with_environment(env);
    }
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let webview = window.add_child(builder, tauri::PhysicalPosition::new(0, 0), size).map_err(|e| format!("couldn't make the page: {e}"))?;
    crate::guests::app_page_added(app, shell, label);
    if cfg!(windows) {
        webview.navigate(url).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// app-window {win, op, value}: show, focus, close... for one of the extra windows. A test copy's stays hidden.
pub fn app_window_op(app: &AppHandle, shell: &Arc<Shell>, v: &Value) {
    let label = v["win"].as_str().unwrap_or("");
    if !is_app_label(label) {
        return;
    }
    let Some(w) = app.get_window(label) else { return };
    let op = v["op"].as_str().unwrap_or("");
    if visible::is_test(shell) && matches!(op, "show" | "show-inactive" | "focus" | "restore" | "maximize") {
        // Said, so a hidden check (scripts/popout-windows-check.mjs) sees each pop-out was asked to the front.
        if op == "focus" {
            visible::log(&format!("pop-out window {label} asked to come forward (a test copy stays hidden)"));
        }
        return;
    }
    let _ = match op {
        "show" | "show-inactive" => w.show(),
        "hide" => w.hide(),
        "focus" => {
            bring_app_window_forward(app, label);
            Ok(())
        }
        "close" => w.close(),
        // A popped-out Browser tab's pages go back to the main window first (guests.rs rescue_views), on the
        // main thread where the pages live, then the window goes.
        "destroy" => {
            let (a, sh, w2, wid) = (app.clone(), shell.clone(), w.clone(), crate::guests::wid_of_app_label(label));
            app.run_on_main_thread(move || {
                if let Some(wid) = wid {
                    crate::guests::rescue_views(&a, &sh, wid);
                }
                let _ = w2.destroy();
            })
        }
        "minimize" => w.minimize(),
        "maximize" => w.maximize(),
        "restore" => w.unminimize(),
        "title" => w.set_title(v["value"].as_str().unwrap_or("")),
        "background" => match v["value"].as_str().and_then(color_of) {
            Some(c) => w.set_background_color(Some(c)),
            None => Ok(()),
        },
        "reload" => match app.get_webview(label) {
            Some(wv) => wv.reload(),
            None => Ok(()),
        },
        _ => Ok(()),
    };
}

#[cfg(test)]
mod app_window_tests {
    use super::is_app_label;

    #[test]
    fn only_app_labels() {
        for ok in ["app-1", "app-2", "app-123456"] {
            assert!(is_app_label(ok), "{ok}");
        }
        for bad in ["main", "app-", "app-x", "app-1234567", "app-1 ", "guest-1", "", "apps-1", "recovery"] {
            assert!(!is_app_label(bad), "{bad}");
        }
    }
}
