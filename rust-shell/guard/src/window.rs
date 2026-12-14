//! The emergency window (Windows): plain Win32 controls in one small window,
//! so it needs nothing the app needs (no WebView2, no Node, no app files) and
//! opens even when the app, its engine or its data are broken.
//!
//! Each button runs its action (main.rs `act`) on a worker thread and the
//! window shows the result; "Go back to the last good version" is enabled
//! once Try again has failed (the owner's decision, Q-UPDATE-02).
//!
//! Tests (EVANI_GUARD_TEST=1): the window is placed beyond every screen, is
//! never activated and has no taskbar button; EVANI_GUARD_SHOT saves each
//! state as a PNG (PrintWindow) and EVANI_GUARD_CLICK clicks buttons in turn.
//! Every state is also written to data\emergency-log.jsonl.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::mem::{size_of, zeroed};
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::Arc;

use serde_json::json;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::Storage::Xps::PrintWindow;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::{InitCommonControlsEx, ICC_STANDARD_CLASSES, INITCOMMONCONTROLSEX};
use windows_sys::Win32::UI::HiDpi::{GetDpiForSystem, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_SYSTEM_AWARE};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::{act, log, now_iso, test_mode, Choice, Paths, Reply};

const ID_TRY: i32 = 101;
const ID_BACK: i32 = 102;
const ID_SAFE: i32 = 103;
const ID_REPORT: i32 = 104;
const ID_CLOSE: i32 = 105;
const WM_REPLY: u32 = WM_APP + 1;
const WM_NEXT: u32 = WM_APP + 2;
const TIMER_SHOT: usize = 1;

// A plain left-aligned label (SS_LEFT lives in another windows-sys feature).
const SS_LEFT: u32 = 0;
// Wraps like an edit box: a long word (a folder name) breaks instead of running off the edge.
const SS_EDITCONTROL: u32 = 0x2000;
const W: i32 = 600;
const H: i32 = 500;

struct Ui {
    status: HWND,
    hint: HWND,
    buttons: Vec<(i32, HWND)>,
    busy: bool,
    back: bool,
    shot: Option<String>,
    shots: u32,
    clicks: VecDeque<i32>,
    p: Arc<Paths>,
    args: Arc<Vec<String>>,
    exit: i32,
}

thread_local! {
    static UI: RefCell<Option<Ui>> = const { RefCell::new(None) };
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn set_text(h: HWND, s: &str) {
    let w = wide(s);
    unsafe { SetWindowTextW(h, w.as_ptr()) };
}

fn record(p: &Paths, event: &str, text: &str, back: bool, shot: Option<&str>) {
    let dir = p.own.join("data");
    let _ = std::fs::create_dir_all(&dir);
    let line = json!({ "at": now_iso(), "event": event, "text": text, "goBackEnabled": back, "shot": shot });
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("emergency-log.jsonl")) {
        use std::io::Write;
        let _ = writeln!(f, "{line}");
    }
}

fn font(size: i32, weight: i32, scale: f32) -> HFONT {
    let face = wide("Segoe UI");
    unsafe { CreateFontW(-((size as f32 * scale) as i32), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET as _, OUT_DEFAULT_PRECIS as _, CLIP_DEFAULT_PRECIS as _, CLEARTYPE_QUALITY as _, (DEFAULT_PITCH as u32 | FF_SWISS as u32) as _, face.as_ptr()) }
}

/// Shows the window until a choice closes it; returns the launcher's exit code.
pub fn run(p: &Paths, args: Vec<String>, why: &str, back: bool) -> i32 {
    let p = Arc::new(Paths { install: p.install.clone(), data: p.data.clone(), own: p.own.clone() });
    let test = test_mode();
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_SYSTEM_AWARE);
        let icc = INITCOMMONCONTROLSEX { dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32, dwICC: ICC_STANDARD_CLASSES };
        InitCommonControlsEx(&icc);
    }
    let scale = unsafe { GetDpiForSystem() } as f32 / 96.0;
    let px = |v: i32| (v as f32 * scale) as i32;
    let instance = unsafe { GetModuleHandleW(null()) };
    let class = wide("EvaniGuardEmergency");
    let brush = unsafe { GetSysColorBrush(COLOR_WINDOW) };
    let wc = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(proc_),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: instance,
        hIcon: unsafe { LoadIconW(null_mut(), IDI_WARNING) },
        hCursor: unsafe { LoadCursorW(null_mut(), IDC_ARROW) },
        hbrBackground: brush,
        lpszMenuName: null(),
        lpszClassName: class.as_ptr(),
        hIconSm: null_mut(),
    };
    unsafe { RegisterClassExW(&wc) };

    let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
    let ex = if test { WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE } else { WS_EX_APPWINDOW };
    let mut r = RECT { left: 0, top: 0, right: px(W), bottom: px(H) };
    unsafe { AdjustWindowRectEx(&mut r, style, 0, ex) };
    let (ww, wh) = (r.right - r.left, r.bottom - r.top);
    let (x, y) = if test {
        // Beyond every screen: never seen, never in the way.
        unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN) - ww - 400, GetSystemMetrics(SM_YVIRTUALSCREEN)) }
    } else {
        let mut work = RECT { left: 0, top: 0, right: 1280, bottom: 720 };
        unsafe { SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut work as *mut RECT as *mut _, 0) };
        (work.left + (work.right - work.left - ww) / 2, work.top + (work.bottom - work.top - wh) / 2)
    };
    let title = wide("Evani.App: emergency");
    let hwnd = unsafe { CreateWindowExW(ex, class.as_ptr(), title.as_ptr(), style, x, y, ww, wh, null_mut(), null_mut(), instance, null()) };
    if hwnd.is_null() {
        log(&p, "the emergency window couldn't be made");
        return 1;
    }
    let big = font(22, 600, scale);
    let normal = font(15, 400, scale);
    let small = font(13, 400, scale);
    let child = |cls: &str, text: &str, style: u32, x: i32, y: i32, w: i32, h: i32, id: i32, f: HFONT| -> HWND {
        let c = wide(cls);
        let t = wide(text);
        let h = unsafe { CreateWindowExW(0, c.as_ptr(), t.as_ptr(), WS_CHILD | WS_VISIBLE | style, px(x), px(y), px(w), px(h), hwnd, id as usize as HMENU, instance, null()) };
        unsafe { SendMessageW(h, WM_SETFONT, f as usize, 1) };
        h
    };
    child("STATIC", "Evani.App couldn't start", SS_LEFT as u32, 28, 22, 540, 34, 0, big);
    child("STATIC", &format!("{}. Your projects, chats and settings are safe. Choose what to do:", capital(why)), SS_LEFT as u32, 28, 62, 544, 62, 0, normal);
    let labels = [
        (ID_TRY, "Try again"),
        (ID_BACK, "Go back to the last good version"),
        (ID_SAFE, "Start with risky features off (safe mode)"),
        (ID_REPORT, "Show the last error report"),
    ];
    let mut buttons = vec![];
    for (i, (id, label)) in labels.iter().enumerate() {
        let b = child("BUTTON", label, (WS_TABSTOP | if i == 0 { BS_DEFPUSHBUTTON as u32 } else { BS_PUSHBUTTON as u32 }) as u32, 28, 136 + i as i32 * 46, 400, 36, *id, normal);
        buttons.push((*id, b));
    }
    let hint = child("STATIC", "", SS_LEFT as u32, 28, 322, 544, 22, 0, small);
    let status = child("STATIC", "", SS_LEFT | SS_EDITCONTROL, 28, 350, 544, 92, 0, normal);
    let close = child("BUTTON", "Close", (WS_TABSTOP | BS_PUSHBUTTON as u32) as u32, 462, 450, 110, 34, ID_CLOSE, normal);
    buttons.push((ID_CLOSE, close));

    let clicks = std::env::var("EVANI_GUARD_CLICK")
        .unwrap_or_default()
        .split(',')
        .filter_map(|c| match c.trim() {
            "try" => Some(ID_TRY),
            "back" => Some(ID_BACK),
            "safe" => Some(ID_SAFE),
            "report" => Some(ID_REPORT),
            "close" => Some(ID_CLOSE),
            _ => None,
        })
        .collect();
    UI.with(|u| {
        *u.borrow_mut() = Some(Ui { status, hint, buttons, busy: false, back, shot: std::env::var("EVANI_GUARD_SHOT").ok().filter(|s| !s.is_empty() && test), shots: 0, clicks, p: p.clone(), args: Arc::new(args), exit: 0 });
    });
    apply(back, "");
    record(&p, "shown", why, back, None);
    unsafe {
        if test {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
            SetForegroundWindow(hwnd);
            SetFocus(buttons_first(hwnd));
        }
        UpdateWindow(hwnd);
        SetTimer(hwnd, TIMER_SHOT, 600, None);
        let mut msg: MSG = zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if IsDialogMessageW(hwnd, &msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
    UI.with(|u| u.borrow().as_ref().map(|u| u.exit).unwrap_or(0))
}

fn buttons_first(hwnd: HWND) -> HWND {
    unsafe { GetDlgItem(hwnd, ID_TRY) }
}

fn capital(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// Buttons on or off for the current state; the hint under them; the status line. The state is
/// let go before any Win32 call: those send messages back to the window procedure at once.
fn apply(back: bool, status: &str) {
    let parts = UI.with(|u| {
        let mut b = u.borrow_mut();
        let ui = b.as_mut()?;
        ui.back = back;
        Some((ui.buttons.clone(), ui.busy, ui.hint, ui.status, crate::kept_version(&ui.p).is_some()))
    });
    let Some((buttons, busy, hint, line, kept)) = parts else { return };
    for (id, h) in buttons {
        let on = !busy && (id != ID_BACK || back);
        unsafe { EnableWindow(h, on as i32) };
    }
    set_text(
        hint,
        if back {
            ""
        } else if kept {
            "Going back to the last good version is offered if trying again doesn't work."
        } else {
            "No earlier version is kept on this PC yet, so there's none to go back to."
        },
    );
    set_text(line, status);
}

fn capture(hwnd: HWND, file: &str) -> Result<(), String> {
    let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    unsafe { GetWindowRect(hwnd, &mut r) };
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    if w <= 0 || h <= 0 {
        return Err("no size".into());
    }
    unsafe {
        let dc = CreateCompatibleDC(null_mut());
        let mut info: BITMAPINFO = zeroed();
        info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut bits = null_mut();
        let bmp = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if bmp.is_null() || bits.is_null() {
            DeleteDC(dc);
            return Err("no bitmap".into());
        }
        let old = SelectObject(dc, bmp);
        // The window draws itself into the picture (WM_PRINT): a window beyond every screen is never
        // painted, so DWM's own copy (PW_RENDERFULLCONTENT) would be blank. That copy is the fallback.
        let mut ok = PrintWindow(hwnd, dc, 0) != 0;
        let px = std::slice::from_raw_parts(bits as *const u8, (w * h * 4) as usize);
        let first = px.get(0..3).map(|c| c.to_vec()).unwrap_or_default();
        if !ok || px.chunks(4).all(|c| c[0..3] == first[..]) {
            ok = PrintWindow(hwnd, dc, 2) != 0;
        }
        let px = std::slice::from_raw_parts(bits as *const u8, (w * h * 4) as usize);
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for c in px.chunks(4) {
            rgb.extend_from_slice(&[c[2], c[1], c[0]]);
        }
        SelectObject(dc, old);
        DeleteObject(bmp);
        DeleteDC(dc);
        if !ok {
            return Err("PrintWindow failed".into());
        }
        let out = std::fs::File::create(file).map_err(|e| e.to_string())?;
        let mut enc = png::Encoder::new(std::io::BufWriter::new(out), w as u32, h as u32);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(&rgb).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn on_click(hwnd: HWND, id: i32) {
    let job = UI.with(|u| {
        let mut b = u.borrow_mut();
        let ui = b.as_mut()?;
        if ui.busy {
            return None;
        }
        Some((ui.p.clone(), ui.args.clone(), ui.back))
    });
    let Some((p, args, back)) = job else { return };
    if id == ID_BACK && !back {
        return;
    }
    let (choice, doing) = match id {
        ID_TRY => (Choice::TryAgain, "Starting Evani.App…"),
        ID_BACK => (Choice::GoBack, "Going back to the last good version, then starting it…"),
        ID_SAFE => (Choice::SafeMode, "Starting Evani.App with risky features off…"),
        ID_REPORT => (Choice::ShowReport, "Opening the last error report…"),
        _ => {
            record(&p, "closed", "Close", back, None);
            unsafe { DestroyWindow(hwnd) };
            return;
        }
    };
    record(&p, "clicked", doing, back, None);
    log(&p, &format!("emergency window: {doing}"));
    UI.with(|u| {
        if let Some(ui) = u.borrow_mut().as_mut() {
            ui.busy = true;
        }
    });
    apply(back, doing);
    let target = hwnd as isize;
    std::thread::spawn(move || {
        let reply = act(&p, &args, choice);
        unsafe { PostMessageW(target as HWND, WM_REPLY, 0, Box::into_raw(Box::new(reply)) as isize) };
    });
}

unsafe extern "system" fn proc_(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = (w & 0xffff) as i32;
            if (w >> 16) & 0xffff == BN_CLICKED as usize {
                on_click(hwnd, id);
            }
            0
        }
        WM_CTLCOLORSTATIC => {
            SetBkMode(w as HDC, TRANSPARENT as _);
            GetSysColorBrush(COLOR_WINDOW) as LRESULT
        }
        WM_REPLY => {
            let reply = Box::from_raw(l as *mut Reply);
            let p = UI.with(|u| {
                let mut b = u.borrow_mut();
                let ui = b.as_mut()?;
                ui.busy = false;
                Some(ui.p.clone())
            });
            match *reply {
                Reply::Done(text) => {
                    if let Some(p) = &p {
                        record(p, "done", &text, false, None);
                    }
                    DestroyWindow(hwnd);
                }
                Reply::Message { text, back } => {
                    if let Some(p) = &p {
                        record(p, "message", &text, back, None);
                    }
                    apply(back, &text);
                    SetTimer(hwnd, TIMER_SHOT, 400, None);
                }
            }
            0
        }
        WM_TIMER if w == TIMER_SHOT => {
            KillTimer(hwnd, TIMER_SHOT);
            let shot = UI.with(|u| {
                let mut b = u.borrow_mut();
                let ui = b.as_mut()?;
                let pattern = ui.shot.clone()?;
                ui.shots += 1;
                Some((ui.p.clone(), pattern.replace("{n}", &ui.shots.to_string()), ui.back))
            });
            if let Some((p, file, back)) = shot {
                if let Some(dir) = PathBuf::from(&file).parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                match capture(hwnd, &file) {
                    Ok(()) => record(&p, "screenshot", "", back, Some(&file)),
                    Err(e) => log(&p, &format!("screenshot failed: {e}")),
                }
            }
            PostMessageW(hwnd, WM_NEXT, 0, 0);
            0
        }
        WM_NEXT => {
            let next = UI.with(|u| u.borrow_mut().as_mut().and_then(|ui| ui.clicks.pop_front()));
            if let Some(id) = next {
                on_click(hwnd, id);
            }
            0
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, w, l),
    }
}
