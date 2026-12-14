// evani-strip link-view: Evani.Link's full-screen view of another PC (docs/evani-link-built-in.md, "The
// full-screen view"; Evani.Link's API.md 7.y is the contract). Evani.Link's agent owns the switch hotkeys and
// the mouse and keyboard; Evani.App only draws the other PC's screen, and this is the window it draws it in:
//
//   - borderless and always on top, on one monitor (the rectangle Evani.App names, in physical pixels: the
//     process is per-monitor DPI-aware), covering it and only it; the other monitors keep showing this PC;
//   - it takes no input: it is never activated (WS_EX_NOACTIVATE, and a click is eaten unactivated:
//     MA_NOACTIVATEANDEAT), so it never takes the keyboard from anything; no taskbar button, not in Alt+Tab;
//   - the pointer is hidden over it (the agent holds this PC's pointer still while the view is open; the other
//     PC's pointer is drawn into the pictures);
//   - its page is one address only, given on the "navigate" line (Evani.App's own page on 127.0.0.1, never on
//     the command line), opened once: nothing navigates it anywhere else, no new windows, no dev tools, no
//     messages from the page, its sound muted;
//   - made hidden, shown and hidden on Evani.App's lines; while shown it puts itself back on top every second
//     (another always-on-top window, such as the taskbar, may come up over it);
//   - its own watchdog (security review S5): Evani.App sends a "beat" line every 2 s while the window program runs;
//     a shown view that hears none for 5 s hides itself and says "watchdog", so a stuck Evani.App (alive, its input
//     still open) can never leave a window up that hides the pointer and eats clicks. Evani.App shows it again, through
//     the same way back as a stopped window (src/main/linkViewCore.ts createViewWindow), once it answers and the view
//     is still wanted.
//
// Lines on stdin (JSON): navigate {url}, rect {x, y, width, height}, show, hide, beat, quit; with --test also eval {js}
// and focus (is it the foreground window?). Lines out: ready, shown, hidden, watchdog, eval, focus, error, failed,
// closed.
// The input closing, or Evani.App's process ending (--parent), closes it. With --test (scripts/link-view-check.mjs)
// it is never on top of anything; that check places it off every screen.
//
// Our own code, from Microsoft's documentation of CreateWindowEx, WM_MOUSEACTIVATE, WM_SETCURSOR and WebView2.

use super::*;

const VIEW_CLASS: PCWSTR = w!("EvaniLinkView");
const TOPMOST_TIMER: usize = 7;
static VIEW_TEST: AtomicBool = AtomicBool::new(false);
static VIEW_SHOWN: AtomicBool = AtomicBool::new(false);
static VIEW_RECT: Mutex<Option<Rect>> = Mutex::new(None);
// When Evani.App last said it is there (a "beat", or the "show" itself), and how long a shown view waits for one.
static LAST_BEAT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub const WATCHDOG_MS: u64 = 5000;

// The watchdog's rule: a shown view with no word from Evani.App for WATCHDOG_MS hides itself.
pub fn watchdog_due(shown: bool, last_beat: u64, now: u64) -> bool {
    shown && now.saturating_sub(last_beat) > WATCHDOG_MS
}

// The address Evani.App may give: its own page server on this PC only, a plain short address.
pub fn url_allowed(url: &str) -> bool {
    url.len() < 300
        && url.starts_with("http://127.0.0.1:")
        && url.chars().all(|c| c.is_ascii_graphic())
        && url["http://127.0.0.1:".len()..].split('/').next().is_some_and(|port| !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit()))
}

// The window class: no cursor of its own (none is drawn over the view).
fn view_class() -> windows::core::Result<()> {
    unsafe {
        let inst = GetModuleHandleW(None)?;
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(view_proc),
            hInstance: inst.into(),
            lpszClassName: VIEW_CLASS,
            hCursor: HCURSOR::default(),
            ..Default::default()
        };
        RegisterClassExW(&wc);
        Ok(())
    }
}

// A test's window (--test) is never on top of anything (the repo's rule for test windows: REPO-03); it is placed off
// every screen by the check that starts it.
fn on_top() -> bool {
    !VIEW_TEST.load(Ordering::SeqCst)
}

fn place(h: HWND, show: bool) {
    let r = *VIEW_RECT.lock().unwrap_or_else(|p| p.into_inner());
    let Some(r) = r else { return };
    let mut flags = SWP_NOACTIVATE | if show { SWP_SHOWWINDOW } else { SET_WINDOW_POS_FLAGS(0) };
    if !on_top() {
        flags |= SWP_NOZORDER;
    }
    unsafe {
        let _ = SetWindowPos(h, on_top().then_some(HWND_TOPMOST), r.left, r.top, r.width(), r.height(), flags);
    }
}

fn view_op(h: HWND, v: Value) {
    match v["op"].as_str().unwrap_or("") {
        "navigate" => {
            let url = v["url"].as_str().unwrap_or("").to_string();
            let mut slot = VIEW_URL.lock().unwrap_or_else(|p| p.into_inner());
            if slot.is_some() || !url_allowed(&url) {
                drop(slot);
                return out(json!({ "event": "error", "error": "That page can't be shown in the view." }));
            }
            *slot = Some(url.clone());
            drop(slot);
            VIEW.with(|w| {
                if let Some(w) = w.borrow().as_ref() {
                    unsafe {
                        let _ = w.Navigate(&HSTRING::from(url));
                    }
                }
            });
        }
        "rect" => {
            if let Some(r) = Rect::from_json(&v) {
                *VIEW_RECT.lock().unwrap_or_else(|p| p.into_inner()) = Some(r);
                place(h, false);
            }
        }
        "beat" => LAST_BEAT.store(now_ms(), Ordering::SeqCst),
        "show" => {
            LAST_BEAT.store(now_ms(), Ordering::SeqCst);
            VIEW_SHOWN.store(true, Ordering::SeqCst);
            place(h, true);
            unsafe {
                let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            }
            let rect = VIEW_RECT.lock().unwrap_or_else(|p| p.into_inner()).map(|r| r.to_json());
            out(json!({ "event": "shown", "rect": rect }));
        }
        "hide" => {
            VIEW_SHOWN.store(false, Ordering::SeqCst);
            unsafe {
                let _ = ShowWindow(h, SW_HIDE);
            }
            out(json!({ "event": "hidden" }));
        }
        "quit" => unsafe {
            let _ = PostMessageW(Some(h), WM_CLOSE, WPARAM(0), LPARAM(0));
        },
        // Tests only (--test): a line of script in the page (what it shows), and whether the window ever took
        // the foreground (it must not).
        "eval" if VIEW_TEST.load(Ordering::SeqCst) => {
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
        "focus" if VIEW_TEST.load(Ordering::SeqCst) => {
            let fg = unsafe { GetForegroundWindow() };
            let ex = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u32;
            out(json!({
                "event": "focus",
                "foreground": fg == h,
                "noactivate": ex & WS_EX_NOACTIVATE.0 != 0,
                "topmost": ex & WS_EX_TOPMOST.0 != 0,
                "toolwindow": ex & WS_EX_TOOLWINDOW.0 != 0,
                "visible": unsafe { IsWindowVisible(h) }.as_bool(),
                "rect": rect_of({
                    let mut rc = RECT::default();
                    unsafe {
                        let _ = GetWindowRect(h, &mut rc);
                    }
                    rc
                }).to_json(),
            }));
        }
        _ => {}
    }
}

unsafe extern "system" fn view_proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_SIZE => {
            fit_view(h);
            LRESULT(0)
        }
        // Never activated by a click, and the click goes nowhere (the agent has the mouse while a view is open).
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATEANDEAT as isize),
        // No pointer over the view.
        WM_SETCURSOR => {
            SetCursor(None);
            LRESULT(1)
        }
        // It stays exactly on the monitor Evani.App named, whatever the monitor's scale.
        WM_DPICHANGED => LRESULT(0),
        WM_TIMER if wp.0 == TOPMOST_TIMER => {
            // Evani.App has gone quiet (stuck, its input still open): nothing is left covering the screen.
            if watchdog_due(VIEW_SHOWN.load(Ordering::SeqCst), LAST_BEAT.load(Ordering::SeqCst), now_ms()) {
                VIEW_SHOWN.store(false, Ordering::SeqCst);
                let _ = ShowWindow(h, SW_HIDE);
                out(json!({ "event": "watchdog" }));
                return LRESULT(0);
            }
            if VIEW_SHOWN.load(Ordering::SeqCst) && on_top() {
                let _ = SetWindowPos(h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
            }
            LRESULT(0)
        }
        WM_LINE => {
            if let Some(v) = take_line(lp) {
                view_op(h, v);
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = DestroyWindow(h);
            LRESULT(0)
        }
        WM_DESTROY => {
            let _ = KillTimer(Some(h), TOPMOST_TIMER);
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

/// The view's window, made hidden, off every screen until Evani.App gives it a monitor, with its WebView2 ready
/// for the one page Evani.App names.
pub fn link_view(data_dir: &Path, parent: u32, test: bool) -> i32 {
    dpi_aware();
    VIEW_TEST.store(test, Ordering::SeqCst);
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    let ex = if test { WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE } else { WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE };
    let made = view_class().and_then(|_| unsafe {
        let inst = GetModuleHandleW(None)?;
        CreateWindowExW(
            ex,
            VIEW_CLASS,
            w!("Evani.Link view"),
            WS_POPUP | WS_CLIPCHILDREN,
            -32000,
            -32000,
            640,
            360,
            None,
            None,
            Some(inst.into()),
            None,
        )
    });
    let hwnd = match made {
        Ok(h) => h,
        Err(e) => {
            out(json!({ "event": "error", "error": format!("The view's window couldn't be made: {e}") }));
            return 3;
        }
    };
    if let Err(e) = start_page(hwnd, data_dir, Page::Later) {
        out(json!({ "event": "error", "error": format!("The view's page couldn't start: {e}") }));
        unsafe {
            let _ = DestroyWindow(hwnd);
        }
        return 4;
    }
    unsafe {
        let _ = SetTimer(Some(hwnd), TOPMOST_TIMER, 1000, None);
    }
    out(json!({ "event": "ready", "hwnd": (hwnd.0 as isize).to_string(), "pid": std::process::id() }));
    watch_parent(parent, hwnd.0 as isize);
    read_stdin(hwnd.0 as isize);
    pump();
    out(json!({ "event": "closed" }));
    0
}

#[cfg(test)]
mod tests {
    use super::{url_allowed, watchdog_due, WATCHDOG_MS};

    #[test]
    fn a_shown_view_hides_itself_when_evani_app_goes_quiet() {
        assert!(!watchdog_due(true, 10_000, 10_000 + WATCHDOG_MS), "not before 5 s");
        assert!(watchdog_due(true, 10_000, 10_001 + WATCHDOG_MS), "after 5 s without a beat");
        assert!(!watchdog_due(false, 0, 1_000_000), "a hidden window has nothing to hide");
        assert!(!watchdog_due(true, 20_000, 10_000), "a clock that went back is not a silence");
    }

    #[test]
    fn only_evani_apps_own_page_on_this_pc() {
        assert!(url_allowed("http://127.0.0.1:51234/link-view/0123abcd/"));
        for bad in [
            "https://127.0.0.1:51234/x",
            "http://127.0.0.1.evil.example/x",
            "http://127.0.0.1@evil.example/x",
            "http://localhost:51234/x",
            "http://127.0.0.1:/x",
            "http://127.0.0.1:123456/x",
            "http://127.0.0.1:80 /x",
            "file:///C:/x.html",
            "javascript:alert(1)",
        ] {
            assert!(!url_allowed(bad), "{bad}");
        }
    }
}
