// evani-strip on Windows: the appbar (reserve, recover), the panels window and the screens.
// Every rectangle is in physical pixels: the process is per-monitor DPI-aware (v2) before it
// touches a window or a screen. Our own code from Microsoft's documentation of SHAppBarMessage,
// SystemParametersInfo (SPI_SETWORKAREA), SetWindowDisplayAffinity and WebView2.

use std::cell::RefCell;
use std::ffi::c_void;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicIsize, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use evani_strip::{line, notify_state_fullscreen, notify_state_name, repair, strip_rect, takes_keyboard_at, typing_boxes_of, Rect, State};
use serde_json::{json, Value};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    take_pwstr, CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler, ExecuteScriptCompletedHandler,
    NavigationStartingEventHandler, NewWindowRequestedEventHandler, ProcessFailedEventHandler, WebMessageReceivedEventHandler,
};
use windows::core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WAIT_OBJECT_0, WPARAM};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, ScreenToClient, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Shell::{SHAppBarMessage, SHQueryUserNotificationState, ABE_RIGHT, ABM_NEW, ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS, ABN_FULLSCREENAPP, ABN_POSCHANGED, APPBARDATA};
use windows::Win32::UI::WindowsAndMessaging::*;

// Evani.Link's full-screen view of another PC (win/link_view.rs): its own window, sharing the helpers here.
pub mod link_view;

// ---- Small things ----

pub fn out(v: Value) {
    let mut o = std::io::stdout().lock();
    let _ = o.write_all(line(&v).as_bytes());
    let _ = o.flush();
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn dpi_aware() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

fn rect_of(r: RECT) -> Rect {
    Rect { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}
fn win_rect(r: Rect) -> RECT {
    RECT { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}
fn hwnd_of(v: isize) -> HWND {
    HWND(v as *mut c_void)
}

fn class(name: PCWSTR, proc_: WNDPROC) -> windows::core::Result<()> {
    unsafe {
        let inst = GetModuleHandleW(None)?;
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: proc_,
            hInstance: inst.into(),
            lpszClassName: name,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            ..Default::default()
        };
        RegisterClassExW(&wc);
        Ok(())
    }
}

fn pump() {
    let mut msg = MSG::default();
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

// Evani.App going away (its process ends) closes the window: the strip is given back.
fn watch_parent(parent: u32, hwnd: isize) {
    if parent == 0 {
        return;
    }
    let Ok(h) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, parent) }) else {
        // already gone
        unsafe {
            let _ = PostMessageW(Some(hwnd_of(hwnd)), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        return;
    };
    let raw = h.0 as isize;
    std::thread::spawn(move || unsafe {
        let h = HANDLE(raw as *mut c_void);
        if WaitForSingleObject(h, INFINITE) == WAIT_OBJECT_0 {
            out(json!({ "event": "parentGone" }));
            let _ = PostMessageW(Some(hwnd_of(hwnd)), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let _ = CloseHandle(h);
    });
}

// Lines on stdin go to the window as WM_LINE (a boxed String); the input closing closes it.
const WM_LINE: u32 = WM_APP + 2;
// Tests only: the panels' click decision for a given point (panel_proc).
const WM_TEST_ACTIVATE: u32 = WM_APP + 3;
fn read_stdin(hwnd: isize) {
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for l in stdin.lock().lines() {
            let Ok(l) = l else { break };
            let t = l.trim().to_string();
            if t.is_empty() {
                continue;
            }
            let p = Box::into_raw(Box::new(t)) as isize;
            unsafe {
                if PostMessageW(Some(hwnd_of(hwnd)), WM_LINE, WPARAM(0), LPARAM(p)).is_err() {
                    drop(Box::from_raw(p as *mut String));
                    return;
                }
            }
        }
        unsafe {
            let _ = PostMessageW(Some(hwnd_of(hwnd)), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    });
}

unsafe fn take_line(lp: LPARAM) -> Option<Value> {
    if lp.0 == 0 {
        return None;
    }
    let s = Box::from_raw(lp.0 as *mut String);
    serde_json::from_str::<Value>(&s).ok().or_else(|| Some(json!({ "op": s.as_str() })))
}

pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code).is_ok();
        let _ = CloseHandle(h);
        ok && code == 259 // STILL_ACTIVE
    }
}

// ---- Screens ----

pub struct Monitor {
    pub handle: isize,
    pub device: String,
    pub rect: Rect,
    pub work: Rect,
    pub primary: bool,
    pub dpi: u32,
}

impl Monitor {
    pub fn to_json(&self) -> Value {
        json!({ "device": self.device, "handle": self.handle.to_string(), "rect": self.rect.to_json(), "work": self.work.to_json(), "primary": self.primary, "dpi": self.dpi })
    }
}

fn monitor_info(h: HMONITOR) -> Option<Monitor> {
    let mut mi = MONITORINFOEXW::default();
    mi.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    unsafe {
        if !GetMonitorInfoW(h, &mut mi as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool() {
            return None;
        }
    }
    let end = mi.szDevice.iter().position(|c| *c == 0).unwrap_or(mi.szDevice.len());
    let (mut dx, mut dy) = (96u32, 96u32);
    unsafe {
        let _ = GetDpiForMonitor(h, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
    }
    Some(Monitor {
        handle: h.0 as isize,
        device: String::from_utf16_lossy(&mi.szDevice[..end]),
        rect: rect_of(mi.monitorInfo.rcMonitor),
        work: rect_of(mi.monitorInfo.rcWork),
        primary: mi.monitorInfo.dwFlags & 1 != 0, // MONITORINFOF_PRIMARY
        dpi: dx,
    })
}

pub fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn each(h: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<isize>);
        list.push(h.0 as isize);
        BOOL(1)
    }
    let mut hs: Vec<isize> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut hs as *mut Vec<isize> as isize));
    }
    hs.into_iter().filter_map(|h| monitor_info(HMONITOR(h as *mut c_void))).collect()
}

pub fn monitor_named(device: &str) -> Option<Monitor> {
    monitors().into_iter().find(|m| m.device.eq_ignore_ascii_case(device))
}

// ---- The state file ----

pub fn write_state(file: &Path, s: &State) -> std::io::Result<()> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, s.to_json().to_string())?;
    std::fs::rename(&tmp, file)
}

pub fn read_state(file: &Path) -> Option<State> {
    std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| State::from_json(&v))
}

fn set_work_area(r: Rect) -> bool {
    let mut rc = win_rect(r);
    unsafe { SystemParametersInfoW(SPI_SETWORKAREA, 0, Some(&mut rc as *mut RECT as *mut c_void), SPIF_SENDCHANGE).is_ok() }
}

fn appbar_remove(hwnd: isize) {
    let mut abd = APPBARDATA { cbSize: std::mem::size_of::<APPBARDATA>() as u32, hWnd: hwnd_of(hwnd), ..Default::default() };
    unsafe {
        SHAppBarMessage(ABM_REMOVE, &mut abd);
    }
}

/// After the appbar is gone: the work area checked against the saved one, and its right edge set
/// back only if it is still short. Returns (whole now, repaired, the work area now).
fn settle(saved: &State) -> (bool, bool, Option<Rect>) {
    let Some(m) = monitor_named(&saved.device) else { return (true, false, None) }; // the screen is gone: nothing of ours is left on it
    match repair(saved, m.rect, m.work) {
        None => (true, false, Some(m.work)),
        Some(fix) => {
            let ok = set_work_area(fix);
            std::thread::sleep(Duration::from_millis(150));
            let now = monitor_named(&saved.device).map(|m| m.work);
            let whole = now.map(|w| repair(saved, m.rect, w).is_none()).unwrap_or(ok);
            (whole, true, now)
        }
    }
}

// ---- recover: a strip a crash left behind ----

pub fn recover(file: &Path, force: bool) -> Value {
    dpi_aware();
    let Some(s) = read_state(file) else {
        let _ = std::fs::remove_file(file);
        return json!({ "event": "recovered", "ok": true, "nothing": true });
    };
    if !force && s.pid != std::process::id() && process_alive(s.pid) {
        return json!({ "event": "recovered", "ok": true, "held": true, "pid": s.pid });
    }
    if s.hwnd != 0 {
        appbar_remove(s.hwnd as isize);
        std::thread::sleep(Duration::from_millis(200));
    }
    let (whole, repaired, work) = settle(&s);
    if whole {
        let _ = std::fs::remove_file(file);
    }
    json!({ "event": "recovered", "ok": whole, "repaired": repaired, "work": work.map(|w| w.to_json()), "workBefore": s.work.to_json() })
}

// ---- reserve: the appbar ----

const WM_BAR: u32 = WM_APP + 1;
const TIMER_NOTIFY: usize = 1;
static BAR_W: AtomicI32 = AtomicI32::new(0);
static BAR_ON: AtomicBool = AtomicBool::new(false);
static BAR_NOTIFY: AtomicI32 = AtomicI32::new(-1);
static BAR_DEVICE: Mutex<String> = Mutex::new(String::new());
static BAR_STRIP: Mutex<Rect> = Mutex::new(Rect { left: 0, top: 0, right: 0, bottom: 0 });

fn bar_place(hwnd: HWND) -> Option<Rect> {
    let device = BAR_DEVICE.lock().unwrap().clone();
    let m = monitor_named(&device)?;
    let w = BAR_W.load(Ordering::SeqCst);
    let mut abd = APPBARDATA {
        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
        hWnd: hwnd,
        uEdge: ABE_RIGHT,
        rc: win_rect(strip_rect(m.rect, w)),
        ..Default::default()
    };
    unsafe {
        SHAppBarMessage(ABM_QUERYPOS, &mut abd);
        // Windows may have moved the right edge for another bar there: keep our width from it
        abd.rc.left = abd.rc.right - w;
        SHAppBarMessage(ABM_SETPOS, &mut abd);
        let r = abd.rc;
        let _ = SetWindowPos(hwnd, None, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOACTIVATE | SWP_NOZORDER);
    }
    let r = rect_of(abd.rc);
    *BAR_STRIP.lock().unwrap() = r;
    Some(r)
}

fn bar_release(hwnd: HWND) {
    if BAR_ON.swap(false, Ordering::SeqCst) {
        appbar_remove(hwnd.0 as isize);
    }
}

fn notify_state() -> i32 {
    unsafe { SHQueryUserNotificationState().map(|s| s.0).unwrap_or(0) }
}

unsafe extern "system" fn bar_proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_BAR => {
            match wp.0 as u32 {
                ABN_POSCHANGED if BAR_ON.load(Ordering::SeqCst) => {
                    if let Some(r) = bar_place(h) {
                        out(json!({ "event": "moved", "strip": r.to_json() }));
                    }
                }
                ABN_FULLSCREENAPP => out(json!({ "event": "fullscreen", "on": lp.0 != 0, "via": "appbar" })),
                _ => {}
            }
            LRESULT(0)
        }
        WM_TIMER => {
            // Windows says nothing when a full-screen app starts on its own: ask every 2 s.
            let n = notify_state();
            if BAR_NOTIFY.swap(n, Ordering::SeqCst) != n {
                out(json!({ "event": "notify", "state": notify_state_name(n), "fullscreen": notify_state_fullscreen(n) }));
            }
            LRESULT(0)
        }
        WM_DISPLAYCHANGE if BAR_ON.load(Ordering::SeqCst) => {
            if let Some(r) = bar_place(h) {
                out(json!({ "event": "moved", "strip": r.to_json() }));
            }
            DefWindowProcW(h, msg, wp, lp)
        }
        WM_LINE => {
            match take_line(lp) {
                Some(v) if v["op"] == "release" => {
                    let _ = PostMessageW(Some(h), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
                Some(v) if v["op"] == "status" => {
                    let device = BAR_DEVICE.lock().unwrap().clone();
                    let m = monitor_named(&device);
                    out(json!({ "event": "status", "on": BAR_ON.load(Ordering::SeqCst), "strip": BAR_STRIP.lock().unwrap().to_json(), "work": m.map(|m| m.work.to_json()) }));
                }
                _ => {}
            }
            LRESULT(0)
        }
        WM_ENDSESSION if wp.0 != 0 => {
            bar_release(h); // Windows is signing out or shutting down
            LRESULT(0)
        }
        WM_CLOSE => {
            bar_release(h);
            let _ = DestroyWindow(h);
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(h, msg, wp, lp),
    }
}

/// Holds the strip until told to let go (a "release" line, stdin closing, Evani.App's process
/// ending, Windows ending the session); then gives it back and checks the work area. Exit code 0
/// when the screen is whole again.
pub fn reserve(device: &str, width: Option<i32>, file: PathBuf, parent: u32) -> i32 {
    dpi_aware();
    if file.exists() {
        let r = recover(&file, false);
        let held = r["held"] == true;
        out(r);
        if held {
            out(json!({ "event": "error", "error": "Another strip program still holds the strip." }));
            return 4;
        }
    }
    let Some(m) = monitor_named(device) else {
        out(json!({ "event": "error", "error": format!("No screen called {device}.") }));
        return 2;
    };
    let w = width.or_else(|| evani_strip::split(m.rect.width(), m.rect.height()).map(|s| s.1));
    let Some(w) = w.filter(|w| *w >= 100 && *w <= m.rect.width() - 640) else {
        out(json!({ "event": "error", "error": "This screen is too narrow for a strip beside a 16:9 picture." }));
        return 3;
    };
    let mut st = State { device: m.device.clone(), monitor: m.rect, work: m.work, width: w, pid: std::process::id(), hwnd: 0, parent, at: now_ms() };
    // On disk before anything is reserved (recover reads it after a crash).
    if let Err(e) = write_state(&file, &st) {
        out(json!({ "event": "error", "error": format!("The strip's note couldn't be saved: {e}") }));
        return 5;
    }
    *BAR_DEVICE.lock().unwrap() = m.device.clone();
    BAR_W.store(w, Ordering::SeqCst);
    let made = class(w!("EvaniLiveStripBar"), Some(bar_proc)).and_then(|_| unsafe {
        let inst = GetModuleHandleW(None)?;
        let r = strip_rect(m.rect, w);
        // Never shown: it only holds the strip (the panels are their own window).
        CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, w!("EvaniLiveStripBar"), w!("Evani.Live strip"), WS_POPUP, r.left, r.top, r.width(), r.height(), None, None, Some(inst.into()), None)
    });
    let hwnd = match made {
        Ok(h) => h,
        Err(e) => {
            let _ = std::fs::remove_file(&file);
            out(json!({ "event": "error", "error": format!("The strip's window couldn't be made: {e}") }));
            return 6;
        }
    };
    st.hwnd = hwnd.0 as i64;
    let _ = write_state(&file, &st);
    let mut abd = APPBARDATA { cbSize: std::mem::size_of::<APPBARDATA>() as u32, hWnd: hwnd, uCallbackMessage: WM_BAR, ..Default::default() };
    if unsafe { SHAppBarMessage(ABM_NEW, &mut abd) } == 0 {
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        let _ = std::fs::remove_file(&file);
        out(json!({ "event": "error", "error": "Windows wouldn't take the strip (it may already be held)." }));
        return 7;
    }
    BAR_ON.store(true, Ordering::SeqCst);
    let strip = bar_place(hwnd).unwrap_or_else(|| strip_rect(m.rect, w));
    std::thread::sleep(Duration::from_millis(100));
    let after = monitor_named(device).map(|m| m.work);
    let region = Rect { right: strip.left, ..m.rect };
    let n = notify_state();
    BAR_NOTIFY.store(n, Ordering::SeqCst);
    out(json!({
        "event": "reserved", "device": m.device, "handle": m.handle.to_string(), "monitor": m.rect.to_json(), "strip": strip.to_json(),
        "region": region.to_json(), "work": after.map(|w| w.to_json()), "workBefore": m.work.to_json(), "dpi": m.dpi,
        "notify": notify_state_name(n), "fullscreen": notify_state_fullscreen(n), "pid": std::process::id()
    }));
    unsafe {
        SetTimer(Some(hwnd), TIMER_NOTIFY, 2000, None);
    }
    watch_parent(parent, hwnd.0 as isize);
    read_stdin(hwnd.0 as isize);
    pump();
    // Given back: check, repair if Windows didn't, then forget.
    std::thread::sleep(Duration::from_millis(150));
    let (whole, repaired, work) = settle(&st);
    if whole {
        let _ = std::fs::remove_file(&file);
    }
    out(json!({ "event": "released", "ok": whole, "repaired": repaired, "work": work.map(|w| w.to_json()) }));
    if whole {
        0
    } else {
        8
    }
}

// ---- panels: the streamer's window in the strip ----

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    static VIEW: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
}
static PANEL_TEST: AtomicBool = AtomicBool::new(false);
static PANEL_TOPMOST: AtomicBool = AtomicBool::new(true);
static NAVS: AtomicU32 = AtomicU32::new(0);
static PANEL_HWND: AtomicIsize = AtomicIsize::new(0);
// The page's typing boxes in client pixels (typing_boxes_of): a click in one takes the keyboard.
static TYPING_BOXES: Mutex<Vec<Rect>> = Mutex::new(Vec::new());

fn typing_boxes() -> Vec<Rect> {
    TYPING_BOXES.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

// A click at this client point: does the panels window take the keyboard?
fn takes_keyboard(x: i32, y: i32) -> bool {
    takes_keyboard_at(&typing_boxes(), x, y)
}

fn fit_view(h: HWND) {
    let mut rc = RECT::default();
    unsafe {
        let _ = GetClientRect(h, &mut rc);
    }
    CONTROLLER.with(|c| {
        if let Some(c) = c.borrow().as_ref() {
            unsafe {
                let _ = c.SetBounds(rc);
            }
        }
    });
}

fn panel_op(h: HWND, v: Value) {
    match v["op"].as_str().unwrap_or("") {
        // the panels' data: straight to the page as JSON (never as code)
        "post" => {
            let data = v["data"].to_string();
            VIEW.with(|w| {
                if let Some(w) = w.borrow().as_ref() {
                    unsafe {
                        let _ = w.PostWebMessageAsJson(&HSTRING::from(data));
                    }
                }
            });
        }
        "rect" => {
            if let Some(r) = Rect::from_json(&v) {
                let top = PANEL_TOPMOST.load(Ordering::SeqCst);
                unsafe {
                    let _ = SetWindowPos(h, Some(if top { HWND_TOPMOST } else { HWND_NOTOPMOST }), r.left, r.top, r.width(), r.height(), SWP_NOACTIVATE);
                }
            }
        }
        // a full-screen app on this screen: the panels step back behind it (Microsoft's appbar
        // guidance), and come back on top when it ends
        "topmost" => {
            let on = v["on"] != false;
            PANEL_TOPMOST.store(on, Ordering::SeqCst);
            unsafe {
                let _ = SetWindowPos(h, Some(if on { HWND_TOPMOST } else { HWND_BOTTOM }), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
            }
        }
        "show" => unsafe {
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        },
        "hide" => unsafe {
            let _ = ShowWindow(h, SW_HIDE);
        },
        "quit" => unsafe {
            let _ = PostMessageW(Some(h), WM_CLOSE, WPARAM(0), LPARAM(0));
        },
        // Tests only (--test): what a click at a client point would get (WM_MOUSEACTIVATE's answer, from
        // the same decision), and whether the window may be activated at all.
        "activateAt" if PANEL_TEST.load(Ordering::SeqCst) => {
            let (x, y) = (v["x"].as_i64().unwrap_or(-1) as i32, v["y"].as_i64().unwrap_or(-1) as i32);
            let ex = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u32;
            let answer = unsafe { SendMessageW(h, WM_TEST_ACTIVATE, Some(WPARAM(x as u16 as usize | ((y as u16 as usize) << 16))), None) }.0;
            out(json!({ "event": "activateAt", "x": x, "y": y, "takesKeyboard": answer == MA_ACTIVATE as isize, "answer": answer, "noactivate": ex & WS_EX_NOACTIVATE.0 != 0, "boxes": typing_boxes().iter().map(|b| json!([b.left, b.top, b.right, b.bottom])).collect::<Vec<_>>() }));
        }
        // Tests only (--test): run a line of script in the page (a synthetic click), or a picture of it.
        "eval" if PANEL_TEST.load(Ordering::SeqCst) => {
            let js = v["js"].as_str().unwrap_or("").to_string();
            VIEW.with(|w| {
                if let Some(w) = w.borrow().as_ref() {
                    let done = ExecuteScriptCompletedHandler::create(Box::new(|_hr, result: String| {
                        out(json!({ "event": "eval", "result": result }));
                        Ok(())
                    }));
                    unsafe {
                        let _ = w.ExecuteScript(&HSTRING::from(js), &done);
                    }
                }
            });
        }
        _ => {}
    }
}

unsafe extern "system" fn panel_proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_SIZE => {
            fit_view(h);
            LRESULT(0)
        }
        // A click on a deck button, switch or slider never takes the keyboard from the game; a click in a
        // typing box (the chat reply, the banner helper, the bitrate, a chat line to answer) does, so
        // what is typed goes into the box (owner 2026-11-21: "I can't actually type in the message box
        // or in the AI helper box"). The click's point: the cursor now (the click reaches this window
        // from WebView2's own window, in another process, so this thread's last message isn't it).
        WM_MOUSEACTIVATE => {
            let mut p = POINT::default();
            let _ = GetCursorPos(&mut p);
            let _ = ScreenToClient(h, &mut p);
            LRESULT(if takes_keyboard(p.x, p.y) { MA_ACTIVATE } else { MA_NOACTIVATE } as isize)
        }
        // Tests only: the same decision for a given client point (wParam: x low word, y high word).
        WM_TEST_ACTIVATE => {
            let (x, y) = ((wp.0 & 0xffff) as u16 as i16 as i32, ((wp.0 >> 16) & 0xffff) as u16 as i16 as i32);
            LRESULT(if takes_keyboard(x, y) { MA_ACTIVATE } else { MA_NOACTIVATE } as isize)
        }
        WM_LINE => {
            if let Some(v) = take_line(lp) {
                panel_op(h, v);
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = DestroyWindow(h);
            LRESULT(0)
        }
        WM_DESTROY => {
            CONTROLLER.with(|c| {
                if let Some(c) = c.borrow_mut().take() {
                    let _ = c.Close();
                }
            });
            VIEW.with(|w| w.borrow_mut().take());
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(h, msg, wp, lp),
    }
}

fn wv_err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// The page a window's WebView2 shows: the panels' own HTML, or (Evani.Link's view, link_view.rs) one address
// given later, and only that one, once (VIEW_URL).
#[derive(Clone)]
enum Page {
    Html(String),
    Later,
}
// The one address Evani.Link's view may open (set by its "navigate" line, once); None: the panels' rule (only
// the first navigation, their own HTML).
static VIEW_URL: Mutex<Option<String>> = Mutex::new(None);

// The panels' WebView2: its data folder may still be held for a moment by the last panels' browser
// as it shuts down ("in use", 0x800700AA): a few tries, then a folder of this run's own.
fn start_view(hwnd: HWND, data_dir: &Path, html: String) -> Result<(), String> {
    start_page(hwnd, data_dir, Page::Html(html))
}

fn start_page(hwnd: HWND, data_dir: &Path, page: Page) -> Result<(), String> {
    let mut last = String::new();
    for attempt in 0..5 {
        let dir = if attempt < 4 { data_dir.to_path_buf() } else { data_dir.with_file_name(format!("webview-{}", std::process::id())) };
        match start_view_in(hwnd, &dir, page.clone()) {
            Ok(()) => return Ok(()),
            Err(e) if e.contains("0x800700AA") => {
                last = e;
                std::thread::sleep(Duration::from_millis(1500));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last)
}

fn start_view_in(hwnd: HWND, data_dir: &Path, page: Page) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |hr, env| {
        let _ = tx.send(hr.map_err(wv_err).and_then(|_| env.ok_or_else(|| "no environment".to_string())));
        Ok(())
    }));
    unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(data_dir), None, &handler) }.map_err(wv_err)?;
    let env: ICoreWebView2Environment = webview2_com::wait_with_pump(rx).map_err(wv_err)??;
    let (tx, rx) = std::sync::mpsc::channel();
    let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, c| {
        let _ = tx.send(hr.map_err(wv_err).and_then(|_| c.ok_or_else(|| "no controller".to_string())));
        Ok(())
    }));
    unsafe { env.CreateCoreWebView2Controller(hwnd, &handler) }.map_err(wv_err)?;
    let controller: ICoreWebView2Controller = webview2_com::wait_with_pump(rx).map_err(wv_err)??;
    unsafe {
        if let Ok(c2) = controller.cast::<ICoreWebView2Controller2>() {
            let _ = c2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 255, R: 13, G: 16, B: 23 });
        }
        let view = controller.CoreWebView2().map_err(wv_err)?;
        let s = view.Settings().map_err(wv_err)?;
        let _ = s.SetIsStatusBarEnabled(false);
        let _ = s.SetIsZoomControlEnabled(false);
        let _ = s.SetAreHostObjectsAllowed(false);
        let _ = s.SetAreDefaultContextMenusEnabled(false);
        let _ = s.SetAreDevToolsEnabled(false);
        // Evani.Link's view takes nothing from its page (it only shows pictures); the panels' buttons do.
        let _ = s.SetIsWebMessageEnabled(matches!(page, Page::Html(_)));
        // Nothing these pages play reaches the speakers (they have no sound of their own).
        if let Ok(v8) = view.cast::<ICoreWebView2_8>() {
            let _ = v8.SetIsMuted(true);
        }
        let mut token = Default::default();
        // The page's buttons: one JSON message each, passed on to Evani.App as it is.
        let _ = view.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(|_, args| {
                if let Some(a) = args {
                    let mut p = PWSTR::null();
                    if a.WebMessageAsJson(&mut p).is_ok() {
                        let text = take_pwstr(p);
                        if text.len() <= 4096 {
                            let data = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
                            // where the typing boxes are: kept here for WM_MOUSEACTIVATE, not an action
                            match typing_boxes_of(&data) {
                                Some(boxes) => *TYPING_BOXES.lock().unwrap_or_else(|p| p.into_inner()) = boxes,
                                None => out(json!({ "event": "page", "data": data })),
                            }
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        );
        // Only the page Evani.App gave: no link, form or script ever navigates it elsewhere. Evani.Link's view:
        // only the one address its "navigate" line named, once.
        let _ = view.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(|_, args| {
                if let Some(a) = args {
                    let first = NAVS.fetch_add(1, Ordering::SeqCst) == 0;
                    let allowed = match VIEW_URL.lock().unwrap_or_else(|p| p.into_inner()).as_deref() {
                        Some(want) => {
                            let mut p = PWSTR::null();
                            first && a.Uri(&mut p).is_ok() && take_pwstr(p) == want
                        }
                        None => first,
                    };
                    if !allowed {
                        let _ = a.SetCancel(true);
                    }
                }
                Ok(())
            })),
            &mut token,
        );
        let _ = view.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(a) = args {
                    let _ = a.SetHandled(true);
                }
                Ok(())
            })),
            &mut token,
        );
        let _ = view.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(|_, _| {
                out(json!({ "event": "failed", "error": "The panels' page stopped." }));
                Ok(())
            })),
            &mut token,
        );
        controller.SetIsVisible(true).map_err(wv_err)?;
        if let Page::Html(html) = page {
            view.NavigateToString(&HSTRING::from(html)).map_err(wv_err)?;
        }
        CONTROLLER.with(|c| *c.borrow_mut() = Some(controller));
        VIEW.with(|w| *w.borrow_mut() = Some(view));
    }
    fit_view(hwnd);
    Ok(())
}

/// The panels: a topmost window at `rect`, kept out of every capture before it is first shown,
/// with the page Evani.App wrote (`page`). Lines on stdin: post, rect, topmost, show, hide, quit.
pub fn panels(rect: Rect, page: &Path, data_dir: &Path, parent: u32, test: bool) -> i32 {
    dpi_aware();
    PANEL_TEST.store(test, Ordering::SeqCst);
    let html = match std::fs::read_to_string(page) {
        Ok(h) if h.len() < 1_500_000 => h,
        _ => {
            out(json!({ "event": "error", "error": "The panels' page couldn't be read." }));
            return 2;
        }
    };
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    let made = class(w!("EvaniLivePanels"), Some(panel_proc)).and_then(|_| unsafe {
        let inst = GetModuleHandleW(None)?;
        // Not WS_EX_NOACTIVATE: that kept every click from taking the keyboard, typing boxes included, so
        // nothing typed in the panels arrived. WM_MOUSEACTIVATE (panel_proc) decides per click instead;
        // WS_EX_TOOLWINDOW keeps it off the taskbar and Alt+Tab, and it is still shown without activating.
        CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            w!("EvaniLivePanels"),
            w!("Evani.Live panels"),
            WS_POPUP | WS_CLIPCHILDREN,
            rect.left,
            rect.top,
            rect.width(),
            rect.height(),
            None,
            None,
            Some(inst.into()),
            None,
        )
    });
    let hwnd = match made {
        Ok(h) => h,
        Err(e) => {
            out(json!({ "event": "error", "error": format!("The panels' window couldn't be made: {e}") }));
            return 3;
        }
    };
    PANEL_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
    // Out of every capture and screen share, set before the window is ever shown.
    let excluded = unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) }.is_ok();
    if let Err(e) = start_view(hwnd, data_dir, html) {
        out(json!({ "event": "error", "error": format!("The panels' page couldn't start: {e}") }));
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        return 4;
    }
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), rect.left, rect.top, rect.width(), rect.height(), SWP_NOACTIVATE);
    }
    out(json!({ "event": "shown", "excluded": excluded, "rect": rect.to_json(), "hwnd": (hwnd.0 as isize).to_string(), "pid": std::process::id() }));
    watch_parent(parent, hwnd.0 as isize);
    read_stdin(hwnd.0 as isize);
    pump();
    out(json!({ "event": "closed" }));
    0
}

// ---- Probes for the checks (scripts/live-strip-check.mjs): test windows, never the owner's ----

unsafe extern "system" fn plain_proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    DefWindowProcW(h, msg, wp, lp)
}

// A test window nobody can see or click: fully see-through (alpha 0), clicks pass through it, no
// taskbar button, and it never asks to be activated.
fn ghost_window(at: Rect, style: WINDOW_STYLE) -> windows::core::Result<HWND> {
    ghost_window_ex(at, style, WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
}

fn ghost_window_ex(at: Rect, style: WINDOW_STYLE, ex: WINDOW_EX_STYLE) -> windows::core::Result<HWND> {
    class(w!("EvaniStripProbe"), Some(plain_proc))?;
    unsafe {
        let inst = GetModuleHandleW(None)?;
        let h = CreateWindowExW(
            ex,
            w!("EvaniStripProbe"),
            w!("Evani strip probe"),
            style,
            at.left,
            at.top,
            at.width(),
            at.height(),
            None,
            None,
            Some(inst.into()),
            None,
        )?;
        let _ = SetLayeredWindowAttributes(h, windows::Win32::Foundation::COLORREF(0), 0, LWA_ALPHA);
        Ok(h)
    }
}

fn window_rect(h: HWND) -> Rect {
    let mut r = RECT::default();
    unsafe {
        let _ = GetWindowRect(h, &mut r);
    }
    rect_of(r)
}

/// Where a maximised window really goes on a screen right now: an invisible test window is
/// maximised, measured and destroyed at once. Says whether the foreground window stayed the same.
pub fn probe_max(device: &str, ex: Option<u32>) -> Value {
    dpi_aware();
    let Some(m) = monitor_named(device) else { return json!({ "error": "no such screen" }) };
    let start = Rect { left: m.rect.left + 40, top: m.rect.top + 40, right: m.rect.left + 640, bottom: m.rect.top + 440 };
    let made = match ex {
        Some(x) => ghost_window_ex(start, WS_OVERLAPPEDWINDOW, WINDOW_EX_STYLE(x)), // an ordinary app window (a tool window would maximise over the taskbar and the strip by design)
        None => ghost_window_ex(start, WS_OVERLAPPEDWINDOW, WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE),
    };
    let Ok(h) = made else { return json!({ "error": "no test window" }) };
    let fg_before = unsafe { GetForegroundWindow() }.0 as isize;
    unsafe {
        let _ = ShowWindow(h, SW_SHOWMAXIMIZED);
    }
    let r = window_rect(h);
    let mut client = RECT::default();
    unsafe {
        let _ = GetClientRect(h, &mut client);
    }
    let fg_after = unsafe { GetForegroundWindow() }.0 as isize;
    unsafe {
        let _ = DestroyWindow(h);
    }
    // A maximised window's frame hangs a few pixels past the work area on every side: its visible
    // part (the client area placed on screen) is what fills the work area.
    json!({ "monitor": m.rect.to_json(), "work": m.work.to_json(), "window": r.to_json(), "client": rect_of(client).to_json(), "focusKept": fg_before == fg_after })
}

/// A borderless window over the whole screen (what a "borderless full-screen" game makes), kept for
/// `ms`, invisible and click-through: where Windows lets it sit, and what the shell's full-screen
/// state says meanwhile.
pub fn probe_fullscreen(device: &str, ms: u64) -> Value {
    dpi_aware();
    let Some(m) = monitor_named(device) else { return json!({ "error": "no such screen" }) };
    let Ok(h) = ghost_window(m.rect, WS_POPUP) else { return json!({ "error": "no test window" }) };
    let before = notify_state();
    unsafe {
        let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
    }
    std::thread::sleep(Duration::from_millis(ms.min(5000)));
    let mut msg = MSG::default();
    unsafe {
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    let during = notify_state();
    let r = window_rect(h);
    unsafe {
        let _ = DestroyWindow(h);
    }
    json!({ "monitor": m.rect.to_json(), "work": m.work.to_json(), "window": r.to_json(), "coversStrip": r.right >= m.rect.right, "notifyBefore": notify_state_name(before), "notifyDuring": notify_state_name(during) })
}
