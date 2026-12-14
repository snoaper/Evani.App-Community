// The window's caption buttons over the page's own top bar (Electron's
// titleBarStyle 'hidden' + titleBarOverlay {color, symbolColor, height};
// shared/titleBar.ts, PARITY.md gap 6). Owner: the native worker (DECISIONS.md S8).
//
// Windows only. The main window is subclassed (on the main thread):
// - WM_NCCALCSIZE drops the caption, so the page reaches the top edge;
// - the buttons' rectangle (3 x 46 DIP by the overlay's height, top right) is
//   cut out of wry's container window with a window region, so the mouse
//   reaches the main window there; WM_NCHITTEST answers HTMINBUTTON,
//   HTMAXBUTTON and HTCLOSE (Windows 11 shows snap layouts on the middle one)
//   and the main window paints the buttons in the overlay's colours;
// - a thin, almost transparent child window along the top edge answers HTTOP,
//   so the window still resizes from its top;
// - hookWindowMessage: the messages the main code asked for go to the sidecar
//   as the note native.wndmsg {msg, wParam, lParam} (tray.ts watches SC_CLOSE).
// The page's own drag areas (app-region: drag) are renderer-bridge.js and
// native/page.rs (a press there starts the window's move); a test window
// records a move instead of starting Windows' move loop.

#[cfg(not(windows))]
use {crate::shell::Shell, serde_json::Value, std::sync::Arc, tauri::AppHandle};

#[cfg(windows)]
pub use win::{attach_container, hook, set_overlay, subclassed, test_capture, test_window};

#[cfg(not(windows))]
pub fn set_overlay(_app: &AppHandle, _shell: &Arc<Shell>, _a: &Value) -> Result<Value, String> {
    Ok(Value::Null)
}
#[cfg(not(windows))]
pub fn hook(_app: &AppHandle, _shell: &Arc<Shell>, _msg: u32, _on: bool) -> Result<Value, String> {
    Ok(Value::Bool(false))
}
#[cfg(not(windows))]
pub fn test_window(_app: &AppHandle, _a: &Value) -> Result<Value, String> {
    Err("Windows only".into())
}
#[cfg(not(windows))]
pub fn test_capture(_app: &AppHandle, _a: &Value) -> Result<(u32, u32, Vec<u8>), String> {
    Err("Windows only".into())
}

#[cfg(windows)]
mod win {
    use std::collections::HashSet;
    use std::mem::{size_of, zeroed};
    use std::ptr::{null, null_mut};
    use std::sync::{Arc, Mutex, OnceLock};

    use serde_json::{json, Value};
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    use crate::link::bytes;
    use crate::shell::Shell;
    use crate::window::MAIN;

    /// Caption buttons are 46 DIP wide, as Windows 11 draws them.
    const BUTTON_W: f64 = 46.0;
    /// The resize band along the top edge, in DIP.
    const BAND: f64 = 5.0;
    const BUTTONS: [u32; 3] = [HTMINBUTTON, HTMAXBUTTON, HTCLOSE];

    #[derive(Clone, Copy, PartialEq)]
    struct Overlay {
        color: COLORREF,
        symbol: COLORREF,
        height: f64,
    }

    #[derive(Default)]
    struct Tb {
        top: usize,
        container: usize,
        sink: usize,
        /// The sink couldn't be made: the band is cut out and painted instead.
        no_sink: bool,
        overlay: Option<Overlay>,
        hooks: HashSet<u32>,
        hover: u32,
        pressed: u32,
        tracking: bool,
        /// The last region given to the container (setting it moves the window, so only on change).
        region: Option<(i32, i32, [i32; 4], i32)>,
    }

    fn tb() -> &'static Mutex<Tb> {
        static T: OnceLock<Mutex<Tb>> = OnceLock::new();
        T.get_or_init(|| Mutex::new(Tb::default()))
    }
    static SHELL: OnceLock<Arc<Shell>> = OnceLock::new();

    fn h(v: usize) -> HWND {
        v as HWND
    }

    fn colorref(s: &str) -> Option<COLORREF> {
        let c = crate::window::color_of(s)?;
        Some(c.0 as u32 | (c.1 as u32) << 8 | (c.2 as u32) << 16)
    }

    fn blend(a: COLORREF, b: COLORREF, t: f64) -> COLORREF {
        let ch = |s: u32| {
            let (x, y) = (((a >> s) & 0xff) as f64, ((b >> s) & 0xff) as f64);
            ((x + (y - x) * t).round() as u32) << s
        };
        ch(0) | ch(8) | ch(16)
    }

    fn scale(top: HWND) -> f64 {
        let dpi = unsafe { GetDpiForWindow(top) };
        if dpi == 0 {
            1.0
        } else {
            dpi as f64 / 96.0
        }
    }

    fn zoomed(top: HWND) -> bool {
        unsafe { IsZoomed(top) != 0 }
    }

    fn client(top: HWND) -> RECT {
        let mut r: RECT = unsafe { zeroed() };
        unsafe { GetClientRect(top, &mut r) };
        r
    }

    /// The three buttons' rectangle in the main window's client pixels. Full
    /// screen has no title bar, so no buttons: an empty rectangle, so nothing is
    /// cut out of the page, painted over it or hit-tested there (the page's own
    /// full screen view, a 3D viewer, a game, is whole). They come back with the
    /// frame when the window leaves full screen (WM_WINDOWPOSCHANGED: relayout).
    fn buttons_rect(top: HWND, o: &Overlay) -> RECT {
        let c = client(top);
        if full_screen(top) {
            return RECT { left: c.right, top: 0, right: c.right, bottom: 0 };
        }
        let s = scale(top);
        let bw = (BUTTON_W * s).round() as i32;
        RECT { left: c.right - 3 * bw, top: 0, right: c.right, bottom: (o.height * s).round() as i32 }
    }

    /// Full screen (tao drops the frame styles): no frame, so no resize band either.
    fn framed(top: HWND) -> bool {
        unsafe { (GetWindowLongW(top, GWL_STYLE) as u32) & WS_THICKFRAME != 0 }
    }

    /// Full screen: tao takes WS_OVERLAPPEDWINDOW off (its to_window_styles), the
    /// caption with it, and every other main window keeps WS_CAPTION (tao adds it
    /// to each top-level window; WM_NCCALCSIZE above hides the system's caption).
    fn full_screen(top: HWND) -> bool {
        unsafe { (GetWindowLongW(top, GWL_STYLE) as u32) & WS_CAPTION == 0 }
    }

    fn band(top: HWND) -> i32 {
        if zoomed(top) || !framed(top) {
            0
        } else {
            (BAND * scale(top)).round() as i32
        }
    }

    fn button_at(top: HWND, o: &Overlay, x: i32, y: i32) -> u32 {
        let r = buttons_rect(top, o);
        if x < r.left || x >= r.right || y < r.top || y >= r.bottom {
            return 0;
        }
        let bw = (r.right - r.left) / 3;
        BUTTONS[(((x - r.left) / bw.max(1)) as usize).min(2)]
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn lparam_point(lp: LPARAM) -> POINT {
        POINT { x: (lp & 0xffff) as u16 as i16 as i32, y: ((lp >> 16) & 0xffff) as u16 as i16 as i32 }
    }

    fn make_lparam(x: i32, y: i32) -> LPARAM {
        ((x as u16 as u32) | ((y as u16 as u32) << 16)) as i32 as LPARAM
    }

    // ---- Installing ----

    /// Whether the main window's messages pass through top_proc yet.
    pub fn subclassed() -> bool {
        tb().lock().unwrap().top != 0
    }

    fn main_hwnd(app: &AppHandle) -> Option<usize> {
        app.get_window(MAIN)?.hwnd().ok().map(|h| h.0 as usize)
    }

    /// On the main thread: subclass the main window once.
    fn install(top: usize) {
        let mut t = tb().lock().unwrap();
        if t.top == top {
            return;
        }
        t.top = top;
        drop(t);
        unsafe { SetWindowSubclass(h(top), Some(top_proc), 1, 0) };
    }

    fn frame_changed(top: HWND) {
        unsafe { SetWindowPos(top, null_mut(), 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER) };
    }

    /// setTitleBarOverlay / the window's titleBarOverlay option: {color, symbolColor, height}.
    pub fn set_overlay(app: &AppHandle, shell: &Arc<Shell>, a: &Value) -> Result<Value, String> {
        let _ = SHELL.set(shell.clone());
        let old = tb().lock().unwrap().overlay;
        let o = Overlay {
            color: a["color"].as_str().and_then(colorref).or(old.map(|o| o.color)).unwrap_or(0xffffff),
            symbol: a["symbolColor"].as_str().and_then(colorref).or(old.map(|o| o.symbol)).unwrap_or(0),
            height: a["height"].as_f64().or(old.map(|o| o.height)).unwrap_or(32.0),
        };
        let app2 = app.clone();
        app.run_on_main_thread(move || {
            let Some(top) = main_hwnd(&app2) else { return };
            install(top);
            let first = tb().lock().unwrap().overlay.replace(o).is_none();
            if first {
                frame_changed(h(top));
            }
            relayout(h(top));
            repaint(h(top));
        })
        .map_err(|e| e.to_string())?;
        Ok(Value::Null)
    }

    /// hookWindowMessage / unhookWindowMessage.
    pub fn hook(app: &AppHandle, shell: &Arc<Shell>, msg: u32, on: bool) -> Result<Value, String> {
        let _ = SHELL.set(shell.clone());
        {
            let mut t = tb().lock().unwrap();
            if on {
                t.hooks.insert(msg);
            } else {
                t.hooks.remove(&msg);
            }
        }
        let app2 = app.clone();
        app.run_on_main_thread(move || {
            if let Some(top) = main_hwnd(&app2) {
                install(top);
            }
        })
        .map_err(|e| e.to_string())?;
        Ok(Value::Bool(true))
    }

    /// wry's container window for the main page (native/page.rs, main thread).
    pub fn attach_container(container: isize) {
        let container = container as usize;
        let top = unsafe { GetAncestor(h(container), GA_ROOT) } as usize;
        {
            let mut t = tb().lock().unwrap();
            t.container = container;
            t.region = None;
        }
        install(top);
        unsafe { SetWindowSubclass(h(container), Some(container_proc), 2, 0) };
        make_sink(h(top));
        relayout(h(top));
    }

    // ---- The resize band along the top edge ----

    fn make_sink(top: HWND) {
        unsafe {
            // A rebuilt page (window.rs rebuild) keeps the band it had; relayout puts it back on top.
            let had = tb().lock().unwrap().sink;
            if had != 0 && IsWindow(h(had)) != 0 {
                return;
            }
            let class = wide("EvaniShellTopEdge");
            let inst = GetModuleHandleW(null());
            let wc = WNDCLASSW { lpfnWndProc: Some(sink_proc), hInstance: inst, lpszClassName: class.as_ptr(), hbrBackground: GetStockObject(BLACK_BRUSH) as HBRUSH, ..zeroed() };
            RegisterClassW(&wc);
            let sink = CreateWindowExW(WS_EX_LAYERED | WS_EX_NOACTIVATE, class.as_ptr(), null(), WS_CHILD | WS_CLIPSIBLINGS, 0, 0, 0, 0, top, null_mut(), inst, null());
            let ok = !sink.is_null() && SetLayeredWindowAttributes(sink, 0, 1, LWA_ALPHA) != 0;
            let err = windows_sys::Win32::Foundation::GetLastError();
            let mut t = tb().lock().unwrap();
            if ok {
                t.sink = sink as usize;
            } else {
                if !sink.is_null() {
                    DestroyWindow(sink);
                }
                eprintln!("[shell] titlebar: no resize band window (error {err}); the band is cut out of the page instead");
                t.no_sink = true;
            }
        }
    }

    unsafe extern "system" fn sink_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        match msg {
            WM_NCHITTEST => {
                let mut p = lparam_point(lp);
                unsafe { ScreenToClient(hwnd, &mut p) };
                let corner = (16.0 * scale(hwnd)).round() as i32;
                return if p.x < corner { HTTOPLEFT } else { HTTOP } as LRESULT;
            }
            // The main window does the resizing.
            WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
                let top = unsafe { GetAncestor(hwnd, GA_ROOT) };
                unsafe { SendMessageW(top, msg, wp, lp) };
                return 0;
            }
            WM_MOUSEACTIVATE => return MA_NOACTIVATE as LRESULT,
            _ => {}
        }
        unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
    }

    // ---- Layout: the container's region and the band ----

    fn relayout(top: HWND) {
        let (o, container, sink, no_sink, last) = {
            let t = tb().lock().unwrap();
            (t.overlay, t.container, t.sink, t.no_sink, t.region)
        };
        let Some(o) = o else { return };
        let btn = buttons_rect(top, &o);
        let band = band(top);
        let c = client(top);
        if container != 0 {
            unsafe {
                // The container's place in the main window's client area.
                let mut wr: RECT = zeroed();
                GetWindowRect(h(container), &mut wr);
                let mut origin = POINT { x: wr.left, y: wr.top };
                ScreenToClient(top, &mut origin);
                let (w, ht) = (wr.right - wr.left, wr.bottom - wr.top);
                let cut = RECT { left: btn.left - origin.x, top: btn.top - origin.y, right: btn.right - origin.x, bottom: btn.bottom - origin.y };
                let cut_band = if no_sink { band - origin.y } else { 0 };
                let key = (w, ht, [cut.left, cut.top, cut.right, cut.bottom], cut_band);
                if last != Some(key) {
                    tb().lock().unwrap().region = Some(key);
                    let rgn = CreateRectRgn(0, 0, w, ht);
                    let hole = CreateRectRgn(cut.left, cut.top, cut.right, cut.bottom);
                    CombineRgn(rgn, rgn, hole, RGN_DIFF);
                    DeleteObject(hole);
                    if cut_band > 0 {
                        let strip = CreateRectRgn(0, 0, w, cut_band);
                        CombineRgn(rgn, rgn, strip, RGN_DIFF);
                        DeleteObject(strip);
                    }
                    // The system owns the region from here.
                    SetWindowRgn(h(container), rgn, 1);
                }
            }
        }
        if sink != 0 {
            unsafe {
                if band > 0 {
                    SetWindowPos(h(sink), HWND_TOP, 0, 0, (btn.left - c.left).max(0), band, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                } else {
                    ShowWindow(h(sink), SW_HIDE);
                }
            }
        }
    }

    // ---- Painting the buttons ----

    fn glyph_face() -> &'static str {
        static FACE: OnceLock<&'static str> = OnceLock::new();
        FACE.get_or_init(|| unsafe {
            let dc = CreateCompatibleDC(null_mut());
            let name = wide("Segoe Fluent Icons");
            let f = CreateFontW(-10, 0, 0, 0, FW_NORMAL as i32, 0, 0, 0, DEFAULT_CHARSET as u32, OUT_DEFAULT_PRECIS as u32, CLIP_DEFAULT_PRECIS as u32, DEFAULT_QUALITY as u32, 0, name.as_ptr());
            let old = SelectObject(dc, f as HGDIOBJ);
            let mut got = [0u16; 64];
            let n = GetTextFaceW(dc, got.len() as i32, got.as_mut_ptr());
            SelectObject(dc, old);
            DeleteObject(f as HGDIOBJ);
            DeleteDC(dc);
            let got = String::from_utf16_lossy(&got[..(n.max(1) - 1) as usize]);
            if got.eq_ignore_ascii_case("Segoe Fluent Icons") {
                "Segoe Fluent Icons"
            } else {
                "Segoe MDL2 Assets"
            }
        })
    }

    fn repaint(top: HWND) {
        let o = tb().lock().unwrap().overlay;
        if let Some(o) = o {
            let r = buttons_rect(top, &o);
            unsafe { InvalidateRect(top, &r, 0) };
            paint(top);
        }
    }

    fn paint(top: HWND) {
        let (o, hover, pressed, no_sink) = {
            let t = tb().lock().unwrap();
            (t.overlay, t.hover, t.pressed, t.no_sink)
        };
        let Some(o) = o else { return };
        let r = buttons_rect(top, &o);
        let (w, ht) = (r.right - r.left, r.bottom - r.top);
        if w <= 0 || ht <= 0 {
            return;
        }
        let s = scale(top);
        let max_glyph = if zoomed(top) { 0xE923 } else { 0xE922 };
        let glyphs = [0xE921u16, max_glyph, 0xE8BB];
        unsafe {
            let dc = GetDC(top);
            let mem = CreateCompatibleDC(dc);
            let bmp = CreateCompatibleBitmap(dc, w, ht);
            let old_bmp = SelectObject(mem, bmp as HGDIOBJ);
            let face = wide(glyph_face());
            let font = CreateFontW(-((10.0 * s).round() as i32), 0, 0, 0, FW_NORMAL as i32, 0, 0, 0, DEFAULT_CHARSET as u32, OUT_DEFAULT_PRECIS as u32, CLIP_DEFAULT_PRECIS as u32, ANTIALIASED_QUALITY as u32, 0, face.as_ptr());
            let old_font = SelectObject(mem, font as HGDIOBJ);
            SetBkMode(mem, TRANSPARENT as i32);
            let bw = w / 3;
            for (i, code) in BUTTONS.iter().enumerate() {
                let rc = RECT { left: i as i32 * bw, top: 0, right: if i == 2 { w } else { (i as i32 + 1) * bw }, bottom: ht };
                // Full strength in an inactive window too, as Electron's
                // titleBarOverlay draws them (its pictures in native-check).
                let symbol = o.symbol;
                let (bg, fg) = if *code == HTCLOSE && pressed == *code {
                    (0x7A70F1, 0xFFFFFF)
                } else if *code == HTCLOSE && hover == *code {
                    (0x2311E8, 0xFFFFFF)
                } else if pressed == *code {
                    (blend(o.color, o.symbol, 0x33 as f64 / 255.0), symbol)
                } else if hover == *code {
                    (blend(o.color, o.symbol, 0x1A as f64 / 255.0), symbol)
                } else {
                    (o.color, symbol)
                };
                let brush = CreateSolidBrush(bg);
                FillRect(mem, &rc, brush);
                DeleteObject(brush as HGDIOBJ);
                SetTextColor(mem, fg);
                let mut text = [glyphs[i]];
                let mut rr = rc;
                DrawTextW(mem, text.as_mut_ptr(), 1, &mut rr, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
            }
            BitBlt(dc, r.left, r.top, w, ht, mem, 0, 0, SRCCOPY);
            if no_sink {
                // The fallback band, in the overlay's colour.
                let b = band(top);
                if b > 0 {
                    let brush = CreateSolidBrush(o.color);
                    let c = client(top);
                    let br = RECT { left: 0, top: 0, right: r.left.min(c.right), bottom: b };
                    FillRect(dc, &br, brush);
                    DeleteObject(brush as HGDIOBJ);
                }
            }
            SelectObject(mem, old_font);
            DeleteObject(font as HGDIOBJ);
            SelectObject(mem, old_bmp);
            DeleteObject(bmp as HGDIOBJ);
            DeleteDC(mem);
            ReleaseDC(top, dc);
        }
    }

    // ---- The main window's messages ----

    fn set_hover(top: HWND, hover: u32, pressed: Option<u32>) {
        let changed = {
            let mut t = tb().lock().unwrap();
            let before = (t.hover, t.pressed);
            t.hover = hover;
            if let Some(p) = pressed {
                t.pressed = p;
            }
            before != (t.hover, t.pressed)
        };
        if changed {
            repaint(top);
        }
    }

    unsafe extern "system" fn top_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
        let (hooked, o) = {
            let t = tb().lock().unwrap();
            (t.hooks.contains(&msg), t.overlay)
        };
        if hooked {
            if let Some(sh) = SHELL.get() {
                sh.note("native.wndmsg", json!({ "msg": msg, "wParam": bytes(&(wp as u64).to_le_bytes()), "lParam": bytes(&(lp as i64).to_le_bytes()) }));
            }
        }
        let def = || unsafe { DefSubclassProc(hwnd, msg, wp, lp) };
        // A test window never starts Windows' move loop (it follows your real
        // mouse): a drag from the title bar or the page's drag area is recorded.
        let moving = (matches!(msg, WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK) && wp == HTCAPTION as WPARAM) || (msg == WM_SYSCOMMAND && (wp & 0xFFF0) == SC_MOVE as WPARAM);
        if moving && crate::native::is_test() {
            crate::native::record("window drag", json!({ "msg": msg, "wParam": wp }));
            return 0;
        }
        let Some(o) = o else { return def() };
        match msg {
            WM_NCCALCSIZE if wp != 0 => {
                let p = lp as *mut NCCALCSIZE_PARAMS;
                let top0 = unsafe { (*p).rgrc[0].top };
                let r = def();
                unsafe {
                    (*p).rgrc[0].top = top0;
                    if zoomed(hwnd) {
                        let dpi = GetDpiForWindow(hwnd);
                        (*p).rgrc[0].top += GetSystemMetricsForDpi(SM_CYFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                    }
                }
                r
            }
            WM_NCHITTEST => {
                let r = def();
                if r != HTCLIENT as LRESULT {
                    return r;
                }
                let mut p = lparam_point(lp);
                unsafe { ScreenToClient(hwnd, &mut p) };
                let b = band(hwnd);
                if p.y < b {
                    let corner = (16.0 * scale(hwnd)).round() as i32;
                    let c = client(hwnd);
                    return if p.x < corner {
                        HTTOPLEFT
                    } else if p.x >= c.right - corner {
                        HTTOPRIGHT
                    } else {
                        HTTOP
                    } as LRESULT;
                }
                match button_at(hwnd, &o, p.x, p.y) {
                    0 => r,
                    code => code as LRESULT,
                }
            }
            WM_NCMOUSEMOVE => {
                let code = wp as u32;
                let hover = if BUTTONS.contains(&code) { code } else { 0 };
                let start = {
                    let mut t = tb().lock().unwrap();
                    let s = !t.tracking;
                    t.tracking = true;
                    s
                };
                // A test run's hover (native.test.window) isn't under your
                // mouse, so Windows would end it at once; its own leave ends it.
                if start && !crate::native::is_test() {
                    let mut tme = TRACKMOUSEEVENT { cbSize: size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE | TME_NONCLIENT, hwndTrack: hwnd, dwHoverTime: 0 };
                    unsafe { TrackMouseEvent(&mut tme) };
                }
                set_hover(hwnd, hover, None);
                // (Windows' own handling would track that mouse too.)
                if hover != 0 && crate::native::is_test() { 0 } else { def() }
            }
            WM_NCMOUSELEAVE => {
                tb().lock().unwrap().tracking = false;
                set_hover(hwnd, 0, Some(0));
                def()
            }
            // Pressing a button: Windows would draw an old-style one, so the main window does it.
            WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK if BUTTONS.contains(&(wp as u32)) => {
                set_hover(hwnd, wp as u32, Some(wp as u32));
                0
            }
            WM_NCLBUTTONUP if BUTTONS.contains(&(wp as u32)) => {
                let code = wp as u32;
                let was = tb().lock().unwrap().pressed;
                set_hover(hwnd, code, Some(0));
                if was == code {
                    let cmd = match code {
                        HTMINBUTTON => SC_MINIMIZE,
                        HTMAXBUTTON if zoomed(hwnd) => SC_RESTORE,
                        HTMAXBUTTON => SC_MAXIMIZE,
                        _ => SC_CLOSE,
                    };
                    unsafe { PostMessageW(hwnd, WM_SYSCOMMAND, cmd as WPARAM, 0) };
                }
                0
            }
            WM_NCRBUTTONUP if BUTTONS.contains(&(wp as u32)) => 0,
            WM_PAINT => {
                let r = def();
                paint(hwnd);
                r
            }
            WM_NCACTIVATE => {
                let r = def();
                repaint(hwnd);
                r
            }
            WM_SIZE | WM_DPICHANGED | WM_WINDOWPOSCHANGED => {
                let r = def();
                relayout(hwnd);
                repaint(hwnd);
                r
            }
            _ => def(),
        }
    }

    unsafe extern "system" fn container_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
        let r = unsafe { DefSubclassProc(hwnd, msg, wp, lp) };
        if msg == WM_WINDOWPOSCHANGED {
            let top = unsafe { GetAncestor(hwnd, GA_ROOT) };
            relayout(top);
        }
        r
    }

    // ---- Test ops (native.test.window, native.test.capture) ----

    fn class_of(w: HWND) -> String {
        let mut b = [0u16; 128];
        let n = unsafe { GetClassNameW(w, b.as_mut_ptr(), b.len() as i32) };
        String::from_utf16_lossy(&b[..n.max(0) as usize])
    }

    /// The windows under a screen point, from `top` down to the deepest child.
    fn window_chain(top: HWND, p: POINT) -> Vec<HWND> {
        let mut chain = vec![top];
        let mut cur = top;
        'down: loop {
            let mut c = unsafe { GetWindow(cur, GW_CHILD) };
            while !c.is_null() {
                let ex = unsafe { GetWindowLongW(c, GWL_EXSTYLE) } as u32;
                let mut r: RECT = unsafe { zeroed() };
                unsafe { GetWindowRect(c, &mut r) };
                let inside = unsafe { IsWindowVisible(c) } != 0 && ex & WS_EX_TRANSPARENT == 0 && p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom && {
                    let rgn = unsafe { CreateRectRgn(0, 0, 0, 0) };
                    let kind = unsafe { GetWindowRgn(c, rgn) };
                    let ok = kind == 0 /* ERROR: no region */ || unsafe { PtInRegion(rgn, p.x - r.left, p.y - r.top) } != 0;
                    unsafe { DeleteObject(rgn as HGDIOBJ) };
                    ok
                };
                if inside {
                    chain.push(c);
                    cur = c;
                    continue 'down;
                }
                c = unsafe { GetWindow(c, GW_HWNDNEXT) };
            }
            return chain;
        }
    }

    pub fn test_window(app: &AppHandle, a: &Value) -> Result<Value, String> {
        let top_u = main_hwnd(app).ok_or("no main window")?;
        let top = h(top_u);
        let t = tb().lock().unwrap();
        let (container, sink, overlay, hooks) = (t.container, t.sink, t.overlay.is_some(), t.hooks.iter().copied().collect::<Vec<_>>());
        drop(t);
        match a["op"].as_str().unwrap_or("") {
            "state" => Ok(json!({
                "exists": unsafe { IsWindow(top) } != 0,
                "visible": unsafe { IsWindowVisible(top) } != 0,
                "maximized": zoomed(top),
                "fullScreen": full_screen(top),
                "hwnd": top_u,
                "container": container,
                "sink": sink,
                "overlay": overlay,
                "hooks": hooks,
                "scale": scale(top),
                "client": [client(top).right, client(top).bottom],
            })),
            // The hit-test codes at a point in the window (DIP, client coordinates).
            "hittest" => {
                let s = scale(top);
                let mut p = POINT { x: (a["x"].as_f64().unwrap_or(0.0) * s).round() as i32, y: (a["y"].as_f64().unwrap_or(0.0) * s).round() as i32 };
                unsafe { ClientToScreen(top, &mut p) };
                let lp = make_lparam(p.x, p.y);
                let top_code = unsafe { SendMessageW(top, WM_NCHITTEST, 0, lp) };
                // WindowFromPoint's rule, also off-screen: the deepest visible
                // child under the point (window regions honoured); a window
                // answering HTTRANSPARENT passes the point to the one below.
                let chain = window_chain(top, p);
                let mut hit: HWND = null_mut();
                let mut hit_code = 0;
                let mut path = Vec::new();
                for w in chain.iter().rev() {
                    let code = unsafe { SendMessageW(*w, WM_NCHITTEST, 0, lp) };
                    path.push(json!([class_of(*w), code]));
                    if code != HTTRANSPARENT as LRESULT {
                        hit = *w;
                        hit_code = code;
                        break;
                    }
                }
                Ok(json!({
                    "top": top_code,
                    "hit": hit_code,
                    "hitClass": if hit.is_null() { String::new() } else { class_of(hit) },
                    "hitIsTop": hit == top,
                    "hitIsSink": sink != 0 && hit as usize == sink,
                    "path": path,
                    "screen": [p.x, p.y],
                }))
            }
            "syscommand" => {
                let cmd = a["cmd"].as_u64().unwrap_or(SC_CLOSE as u64) as WPARAM;
                unsafe { PostMessageW(top, WM_SYSCOMMAND, cmd, 0) };
                Ok(Value::Bool(true))
            }
            // A press and release over a caption button, as the mouse would send them.
            "click-button" => {
                let code = match a["button"].as_str().unwrap_or("") {
                    "minimize" => HTMINBUTTON,
                    "maximize" => HTMAXBUTTON,
                    _ => HTCLOSE,
                } as WPARAM;
                unsafe {
                    SendMessageW(top, WM_NCLBUTTONDOWN, code, 0);
                    SendMessageW(top, WM_NCLBUTTONUP, code, 0);
                }
                Ok(Value::Bool(true))
            }
            "hover" => {
                let code = match a["button"].as_str().unwrap_or("") {
                    "minimize" => HTMINBUTTON,
                    "maximize" => HTMAXBUTTON,
                    "close" => HTCLOSE,
                    _ => 0,
                };
                unsafe { SendMessageW(top, WM_NCMOUSEMOVE, code as WPARAM, 0) };
                if code == 0 {
                    unsafe { SendMessageW(top, WM_NCMOUSELEAVE, 0, 0) };
                }
                Ok(Value::Bool(true))
            }
            op => Err(format!("native.test.window: no op {op:?}")),
        }
    }

    /// A picture of a window (the main window, or `hwnd`), drawn by the window
    /// itself (PrintWindow with full content): never a grab of your screens.
    pub fn test_capture(app: &AppHandle, a: &Value) -> Result<(u32, u32, Vec<u8>), String> {
        let w = match a["hwnd"].as_u64() {
            Some(v) => v as usize,
            None => main_hwnd(app).ok_or("no main window")?,
        };
        let w = h(w);
        unsafe {
            let mut r: RECT = zeroed();
            GetWindowRect(w, &mut r);
            let (width, height) = (r.right - r.left, r.bottom - r.top);
            if width <= 0 || height <= 0 {
                return Err("the window has no size".into());
            }
            let screen = GetDC(null_mut());
            let mem = CreateCompatibleDC(screen);
            let mut bi: BITMAPINFO = zeroed();
            bi.bmiHeader = BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: width, biHeight: -height, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB, ..zeroed() };
            let mut bits: *mut core::ffi::c_void = null_mut();
            let bmp = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            ReleaseDC(null_mut(), screen);
            if bmp.is_null() {
                DeleteDC(mem);
                return Err("couldn't make the picture".into());
            }
            let old = SelectObject(mem, bmp as HGDIOBJ);
            let ok = PrintWindow(w, mem, PW_RENDERFULLCONTENT) != 0;
            GdiFlush();
            let px = std::slice::from_raw_parts(bits as *const u8, (width * height * 4) as usize).to_vec();
            SelectObject(mem, old);
            DeleteObject(bmp as HGDIOBJ);
            DeleteDC(mem);
            if !ok {
                return Err("the window didn't draw itself".into());
            }
            Ok((width as u32, height as u32, px))
        }
    }
}
