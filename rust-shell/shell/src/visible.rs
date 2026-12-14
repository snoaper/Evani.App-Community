// Evani.App's window always ends up where you can see it, or you're told why
// not (docs/support/invisible-window-recovery.md has the 0.2.9 story).
//
//   placement     at creation the window fits fully inside its screen's work
//                 area (shrunk, and its minimum size lowered, on a small
//                 screen); later, a window off every attached screen (a monitor
//                 unplugged, a minimised window's -32000 spot, a zero size) is
//                 centred on the main screen at its own size, shrunk to fit.
//                 A window you can still grab by its top edge stays put.
//                 fit_on_screen is pure and tested; place() applies it.
//   second start  the running copy un-minimises, shows, places and focuses its
//                 window itself (bring_forward), without waiting for the engine;
//                 the engine still hears of it (index.ts 'second-instance').
//   fallbacks     a page that hasn't loaded PAGE_TIMEOUT after it was asked
//                 for still gets a shown window; no window at all
//                 NO_WINDOW_TIMEOUT after start shows the recovery screen
//                 (recovery.rs; a message if it can't be made).
//   page crash    the main page's WebView2 failing is logged and mended in the
//                 same window, without taking focus: a page whose renderer
//                 ended is reloaded; one whose WebView2 itself ended is rebuilt
//                 (a new WebView2 environment and page, window.rs rebuild). At
//                 most RECOVER_MAX of those in RECOVER_WINDOW_MS (may_recover),
//                 then a restart is offered. The engine hears render-process-gone
//                 (custom tabs refuse their calls until the page is back). A
//                 shared helper (the GPU process, a utility) is restarted by
//                 WebView2 itself: nothing is mended, the engine hears
//                 helper-process-gone with its reason and exit code
//                 (bridge/shim/processGone.cjs reports each stop once).
//   log           <profile>/logs/shell-window.log (an installed shell's stderr
//                 goes nowhere): what happened to the window, the engine's last
//                 lines when it never connected. No page content, no secrets.
//
// Test copies (headless, smoke, off-screen) skip all of it but the page-crash
// mending: never on a screen, never a message box.

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime, Window};

use crate::shell::Shell;
use crate::window::MAIN;

/// A rectangle in physical pixels (a window's outer frame, a screen's work area).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// When the placement is checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum When {
    /// The window was just made: fully inside one screen's work area.
    Made,
    /// It is being shown or brought forward: only rescued when you couldn't reach it.
    Shown,
}

/// Where Windows parks a minimised window.
pub const MINIMISED_AT: i32 = -32000;
/// The size used when the window's own is zero or negative (index.ts's default).
pub const DEFAULT_SIZE: (i32, i32) = (1440, 900);
/// Reachable: this much of the window's top edge (its title bar) on a screen.
const GRAB_W: i64 = 160;
const GRAB_H: i64 = 16;
const TOP_STRIP: i32 = 32;

pub const PAGE_TIMEOUT: Duration = Duration::from_secs(30);
/// Automatic page recoveries (reloads and rebuilds together): at most this many
/// in RECOVER_WINDOW_MS, so a crash loop ends at the restart offer.
pub const RECOVER_MAX: usize = 3;
pub const RECOVER_WINDOW_MS: u64 = 5 * 60 * 1000;
/// A rebuild that hasn't finished in this long is given up: the restart offer.
const REBUILD_GIVE_UP: Duration = Duration::from_secs(30);
pub const NO_WINDOW_TIMEOUT: Duration = Duration::from_secs(90);
const LOG_NAME: &str = "shell-window.log";
const LOG_CAP: u64 = 512 * 1024;
const ENGINE_TAIL: usize = 40;

fn overlap(a: &Rect, b: &Rect) -> (i64, i64) {
    let w = (a.x as i64 + a.w as i64).min(b.x as i64 + b.w as i64) - (a.x as i64).max(b.x as i64);
    let h = (a.y as i64 + a.h as i64).min(b.y as i64 + b.h as i64) - (a.y as i64).max(b.y as i64);
    (w.max(0), h.max(0))
}

/// Can you see it and grab it: a real size, not parked as minimised, and a
/// strip of its top edge on some screen. (A maximised window's frame hangs
/// 8 px over its screen's edges; that still counts.)
pub fn reachable(win: &Rect, screens: &[Rect]) -> bool {
    if win.w <= 0 || win.h <= 0 || win.x <= MINIMISED_AT || win.y <= MINIMISED_AT {
        return false;
    }
    let top = Rect { h: win.h.min(TOP_STRIP), ..*win };
    screens.iter().any(|s| {
        let (w, h) = overlap(&top, s);
        w >= GRAB_W.min(win.w as i64) && h >= GRAB_H.min(top.h as i64)
    })
}

fn inside(win: &Rect, s: &Rect) -> bool {
    win.x >= s.x && win.y >= s.y && win.x as i64 + win.w as i64 <= s.x as i64 + s.w as i64 && win.y as i64 + win.h as i64 <= s.y as i64 + s.h as i64
}

/// `w` x `h`, shrunk to fit `s`, centred on it.
fn centre(w: i32, h: i32, s: &Rect) -> Rect {
    let (w, h) = (w.min(s.w).max(1), h.min(s.h).max(1));
    Rect { x: s.x + (s.w - w) / 2, y: s.y + (s.h - h) / 2, w, h }
}

/// `size` shrunk to fit `screen`, centred on it (recovery.rs: Reset window position).
pub fn centred(size: (i32, i32), screen: Rect) -> Rect {
    centre(size.0, size.1, &screen)
}

/// Where the window should go, or None to leave it. `screens` are the attached
/// screens' work areas; `primary` the main screen's (else the first screen).
///   Shown: reachable stays put; otherwise centred on the main screen at its
///          own size (DEFAULT_SIZE when it has none), shrunk to fit.
///   Made:  fully inside the screen it is mostly on (else the main one), at
///          its own size shrunk to fit, centred when it had to move.
pub fn fit_on_screen(win: Rect, screens: &[Rect], primary: Option<Rect>, when: When) -> Option<Rect> {
    let main = primary.or_else(|| screens.first().copied())?;
    // A minimised window's parked size (its caption, 160 x 28) isn't its own either.
    let sized = win.w > 0 && win.h > 0 && win.x > MINIMISED_AT && win.y > MINIMISED_AT;
    let (w, h) = if sized { (win.w, win.h) } else { DEFAULT_SIZE };
    let ok = reachable(&win, screens);
    match when {
        When::Shown if ok => None,
        When::Shown => Some(centre(w, h, &main)),
        When::Made => {
            let home = if ok { screens.iter().copied().max_by_key(|s| overlap(&win, s).0 * overlap(&win, s).1).unwrap_or(main) } else { main };
            if ok && inside(&win, &home) {
                return None;
            }
            Some(centre(w, h, &home))
        }
    }
}

/// A minimum size (physical) the screen can hold: lowered to `area` where it
/// is larger, None when it already fits.
pub fn min_within(min: (i32, i32), area: (i32, i32)) -> Option<(i32, i32)> {
    let fit = (min.0.min(area.0).max(1), min.1.min(area.1).max(1));
    (fit != min).then_some(fit)
}

/// What a second start does to the window, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Forward {
    pub show: bool,
    pub unminimize: bool,
    /// Then always: placed onto a screen if it isn't on one, and focused.
    pub place_and_focus: bool,
}

pub fn forward_steps(visible: bool, minimized: bool) -> Forward {
    Forward { show: !visible, unminimize: minimized, place_and_focus: true }
}

/// What a failed WebView2 process under the main page calls for
/// (COREWEBVIEW2_PROCESS_FAILED_KIND).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnFailed {
    /// The page's renderer ended: load the page again.
    Reload,
    /// WebView2 itself ended (its browser process): a new WebView2 and page in
    /// the same window (window.rs rebuild).
    Recreate,
    /// Recovering didn't work, or kept failing: a restart is offered.
    OfferRestart,
    /// Others (GPU, utilities, a frame) recover by themselves: noted only.
    Note,
}

pub fn on_failed(kind: i32) -> OnFailed {
    match kind {
        0 => OnFailed::Recreate,
        1 => OnFailed::Reload,
        _ => OnFailed::Note,
    }
}

/// A process every page shares (utility 4, sandbox helper 5, GPU 6, plugin 7
/// and 8, unknown 9), not one of the page's own: the engine is told of it
/// (helper-process-gone) so a stop is recorded even with no other page open.
pub fn shared_helper(kind: i32) -> bool {
    (4..=9).contains(&kind)
}

/// Whether one more automatic recovery fits: fewer than RECOVER_MAX in the last
/// RECOVER_WINDOW_MS. `history` holds the earlier ones' times (ms); older ones
/// are dropped, and a recovery that fits is counted.
pub fn may_recover(history: &mut Vec<u64>, now_ms: u64) -> bool {
    history.retain(|&t| now_ms.saturating_sub(t) < RECOVER_WINDOW_MS);
    if history.len() >= RECOVER_MAX {
        return false;
    }
    history.push(now_ms);
    true
}

/// on_failed with the budget: a reload or rebuild past it is the restart offer.
pub fn answer(kind: i32, history: &mut Vec<u64>, now_ms: u64) -> OnFailed {
    match on_failed(kind) {
        OnFailed::Reload | OnFailed::Recreate if !may_recover(history, now_ms) => OnFailed::OfferRestart,
        w => w,
    }
}

// ---- The log ----

static LOG_FILE: OnceLock<PathBuf> = OnceLock::new();
static ENGINE_LINES: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// Before anything else (appsys::single_instance): where the log goes.
pub fn init_log(profile: &Path) {
    let _ = LOG_FILE.set(profile.join("logs").join(LOG_NAME));
}

pub fn log_path(profile: &Path) -> PathBuf {
    profile.join("logs").join(LOG_NAME)
}

/// UTC "YYYY-MM-DD hh:mm:ssZ" (days to civil date: Howard Hinnant's algorithm).
fn stamp() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (s.div_euclid(86_400), s.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// The time now, as the log writes it (recovery.rs's report).
pub fn now_stamp() -> String {
    stamp()
}

/// One line to stderr and the window log.
pub fn log(line: &str) {
    eprintln!("[shell] {line}");
    let Some(f) = LOG_FILE.get() else { return };
    let _ = (|| -> std::io::Result<()> {
        if let Some(d) = f.parent() {
            std::fs::create_dir_all(d)?;
        }
        if std::fs::metadata(f).map(|m| m.len() > LOG_CAP).unwrap_or(false) {
            let _ = std::fs::rename(f, f.with_extension("old.log"));
        }
        let mut o = std::fs::OpenOptions::new().create(true).append(true).open(f)?;
        writeln!(o, "{} [pid {}] {line}", stamp(), std::process::id())
    })();
}

/// The engine's output, the last ENGINE_TAIL lines (sidecar.rs), for the log
/// when it never connected.
pub fn note_engine_line(line: &str) {
    let mut q = ENGINE_LINES.lock().unwrap();
    if q.len() >= ENGINE_TAIL {
        q.pop_front();
    }
    q.push_back(line.chars().take(400).collect());
}

/// The engine's last lines (recovery.rs's report).
pub fn engine_tail() -> Vec<String> {
    ENGINE_LINES.lock().unwrap().iter().cloned().collect()
}

pub fn log_engine_tail() {
    let lines = engine_tail();
    if lines.is_empty() {
        log("the engine printed nothing");
        return;
    }
    log(&format!("the engine's last {} lines:", lines.len()));
    for l in lines {
        log(&format!("  | {l}"));
    }
}

// ---- Messages (never in a test copy: callers check is_test) ----

pub fn is_test(shell: &Shell) -> bool {
    shell.cfg.headless || shell.cfg.smoke || shell.cfg.offscreen
}

/// A plain message box; with `yes_no`, true when Yes was picked.
pub fn message(text: &str, yes_no: bool) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONQUESTION, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND, MB_YESNO};
        let wide = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
        let (t, title) = (wide(text), wide("Evani.App"));
        let style = if yes_no { MB_YESNO | MB_ICONQUESTION } else { MB_OK | MB_ICONWARNING };
        unsafe { MessageBoxW(std::ptr::null_mut(), t.as_ptr(), title.as_ptr(), style | MB_SETFOREGROUND) == IDYES }
    }
    #[cfg(not(windows))]
    {
        let _ = (text, yes_no);
        false
    }
}

pub fn busy_text(profile: &Path) -> String {
    format!(
        "Evani.App is already running, but it isn't answering, so it can't show its window.\n\n\
         Press Ctrl+Shift+Esc to open Task Manager, select Evani.App, click End task, then open Evani.App again. Your work is saved.\n\n\
         If this keeps happening, please send us this file:\n{}",
        log_path(profile).display()
    )
}

pub fn engine_failed_text(profile: &Path) -> String {
    format!(
        "Evani.App couldn't start its engine, so its window can't open.\n\n\
         Please try opening Evani.App again. If it happens again, restart your PC, and if it still happens, send us this file:\n{}",
        log_path(profile).display()
    )
}

const NO_WINDOW_TEXT: &str = "Evani.App started a while ago but its window still hasn't opened.\n\n\
     Close Evani.App now, so you can open it again? Your work is saved.\n\n\
     Yes: close it now.   No: keep waiting.";

const RESTART_TEXT: &str = "Evani.App's window stopped drawing (the part of Windows that shows it, WebView2, closed).\n\n\
     Restart Evani.App now to bring it back? Your work is saved and carries on.";

// ---- Applying it to the window ----

fn rect_of(m: &tauri::Monitor) -> Rect {
    let a = m.work_area();
    Rect { x: a.position.x, y: a.position.y, w: a.size.width as i32, h: a.size.height as i32 }
}

fn screens<R: Runtime>(w: &Window<R>) -> (Vec<Rect>, Option<Rect>) {
    let list = w.available_monitors().map(|v| v.iter().map(rect_of).collect()).unwrap_or_default();
    let primary = w.primary_monitor().ok().flatten().map(|m| rect_of(&m));
    (list, primary)
}

/// Puts the window where it can be seen (fit_on_screen), and logs a move.
pub fn place<R: Runtime>(w: &Window<R>, when: When, why: &str) {
    let (Ok(p), Ok(s), Ok(inner)) = (w.outer_position(), w.outer_size(), w.inner_size()) else { return };
    let win = Rect { x: p.x, y: p.y, w: s.width as i32, h: s.height as i32 };
    let (list, primary) = screens(w);
    let Some(to) = fit_on_screen(win, &list, primary, when) else { return };
    // The frame around the page keeps its size.
    let (fw, fh) = (s.width.saturating_sub(inner.width) as i32, s.height.saturating_sub(inner.height) as i32);
    if (to.w, to.h) != (win.w, win.h) {
        let _ = w.set_size(PhysicalSize::new((to.w - fw).max(1) as u32, (to.h - fh).max(1) as u32));
    }
    let _ = w.set_position(PhysicalPosition::new(to.x, to.y));
    log(&format!("window {why}: placed at {to:?} (it was at {win:?}; screens {list:?})"));
}

/// At creation: the minimum size (logical, from create-window) never larger
/// than the work area of the screen the window is on.
pub fn fit_min_size<R: Runtime>(w: &Window<R>, min_logical: (f64, f64)) {
    let Some(m) = w.current_monitor().ok().flatten().or_else(|| w.primary_monitor().ok().flatten()) else { return };
    let (Ok(s), Ok(inner)) = (w.outer_size(), w.inner_size()) else { return };
    let (fw, fh) = (s.width.saturating_sub(inner.width) as i32, s.height.saturating_sub(inner.height) as i32);
    let k = m.scale_factor();
    let a = rect_of(&m);
    let min = ((min_logical.0 * k).round() as i32, (min_logical.1 * k).round() as i32);
    if let Some((mw, mh)) = min_within(min, (a.w - fw, a.h - fh)) {
        let _ = w.set_min_size(Some(PhysicalSize::new(mw as u32, mh as u32)));
        log(&format!("minimum window size lowered to {mw}x{mh} px to fit a {}x{} px screen", a.w, a.h));
    }
}

/// Another start of Evani.App (appsys instance.rs), on the main thread: the
/// window comes forward, shown, restored, on a screen and focused.
pub fn bring_forward(app: &AppHandle, why: &str) {
    let Some(shell) = app.try_state::<Arc<Shell>>().map(|s| s.inner().clone()) else { return };
    if is_test(&shell) {
        return;
    }
    // The recovery screen, when it is up, comes forward too (recovery.rs).
    let recovery = crate::recovery::bring_forward(app);
    let Some(w) = app.get_window(MAIN) else {
        log(&format!("{why}: {}", if recovery { "the recovery screen brought forward" } else { "no window yet (the engine makes it)" }));
        return;
    };
    let steps = forward_steps(w.is_visible().unwrap_or(false), w.is_minimized().unwrap_or(false));
    if steps.show {
        let _ = w.show();
        // The engine's idea of the window (bridge/shim/window.cjs) follows.
        shell.to_sidecar(json!({ "t": "window-event", "name": "show" }));
    }
    if steps.unminimize {
        let _ = w.unminimize();
    }
    if steps.place_and_focus {
        place(&w, When::Shown, why);
        let _ = w.set_focus();
    }
    // ... and stays in front of the window it is about.
    if recovery {
        crate::recovery::bring_forward(app);
    }
    log(&format!("{why}: window brought forward (shown: {}, restored: {})", steps.show, steps.unminimize));
}

static PAGE_LOADED: AtomicBool = AtomicBool::new(false);
static PAGE_WATCH: AtomicBool = AtomicBool::new(false);

/// The main page finished loading (window.rs).
pub fn page_loaded() {
    PAGE_LOADED.store(true, Ordering::SeqCst);
}

pub fn page_has_loaded() -> bool {
    PAGE_LOADED.load(Ordering::SeqCst)
}

/// The main page was asked for (window.rs load): PAGE_TIMEOUT later, if it
/// still hasn't loaded, the window is shown anyway (and on a screen), logged.
pub fn watch_page(app: &AppHandle, shell: &Arc<Shell>) {
    if is_test(shell) || PAGE_WATCH.swap(true, Ordering::SeqCst) {
        return;
    }
    let (app, shell) = (app.clone(), shell.clone());
    let _ = std::thread::Builder::new().name("page-watch".into()).spawn(move || {
        std::thread::sleep(PAGE_TIMEOUT);
        if PAGE_LOADED.load(Ordering::SeqCst) || shell.quitting.load(Ordering::SeqCst) {
            return;
        }
        log(&format!("the page hasn't loaded {} s after it was asked for: showing the window anyway", PAGE_TIMEOUT.as_secs()));
        let a = app.clone();
        let _ = app.run_on_main_thread(move || bring_forward(&a, "page not loaded"));
    });
}

/// The page recoveries so far (ms on CLOCK), for may_recover.
static RECOVERIES: Mutex<Vec<u64>> = Mutex::new(Vec::new());
/// A rebuild under way: its start (ms on CLOCK, plus 1), else 0. Failures
/// reported meanwhile are the same crash, left to it.
static REBUILDING: AtomicU64 = AtomicU64::new(0);
static CLOCK: OnceLock<Instant> = OnceLock::new();

fn now_ms() -> u64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// A WebView2 process under the main page failed (native/page.rs), on the
/// main thread: logged, the engine told, then what answer() says. Automatic
/// recovery never brings the window forward or takes focus.
pub fn page_failed(app: &AppHandle, facts: serde_json::Value) {
    let kind = facts["kind"].as_i64().unwrap_or(-1) as i32;
    let Some(shell) = app.try_state::<Arc<Shell>>().map(|s| s.inner().clone()) else { return };
    if shell.quitting.load(Ordering::SeqCst) {
        log(&format!("the main page's WebView2 process failed (kind {kind}) while quitting: left"));
        return;
    }
    if shared_helper(kind) {
        // WebView2 starts it again by itself; the page carries on. Logged with what WebView2 said, and the engine
        // told once per stop (processGone.cjs: guests hear the same stop and are counted with it).
        log(&format!("the main page's WebView2 process failed (kind {kind}, reason {}, exit code {}): Note, WebView2 restarts it", facts["reason"], facts["exitCode"]));
        let mut m = json!({ "t": "window-event", "name": "helper-process-gone", "kind": kind });
        for k in ["reason", "exitCode"] {
            if !facts[k].is_null() {
                m[k] = facts[k].clone();
            }
        }
        shell.to_sidecar(m);
        return;
    }
    if on_failed(kind) != OnFailed::Note && REBUILDING.load(Ordering::SeqCst) != 0 {
        log(&format!("the main page's WebView2 process failed (kind {kind}) while the page is being rebuilt: left to the rebuild"));
        return;
    }
    let what = answer(kind, &mut RECOVERIES.lock().unwrap(), now_ms());
    log(&format!("the main page's WebView2 process failed (kind {kind}): {what:?}"));
    if what != OnFailed::Note {
        // The engine's window (bridge/shim/window.cjs): custom tabs refuse calls until the page is back.
        shell.to_sidecar(json!({ "t": "window-event", "name": "render-process-gone", "recovering": what != OnFailed::OfferRestart }));
    }
    match what {
        OnFailed::Note => {}
        OnFailed::Reload => match app.get_webview(MAIN).map(|wv| wv.reload()) {
            Some(Ok(())) => log("the page process ended: the page is loading again"),
            Some(Err(e)) => gave_up(app, &shell, &format!("the page couldn't be reloaded ({e})")),
            None => gave_up(app, &shell, "the page couldn't be reloaded (no page)"),
        },
        OnFailed::Recreate => rebuild(app, &shell),
        OnFailed::OfferRestart => offer_restart(app, shell),
    }
}

/// WebView2 itself ended: a new environment (guests.rs), then a new page in
/// the same window (window.rs rebuild), on the main thread; any failure, or no
/// end in REBUILD_GIVE_UP, is the restart offer.
fn rebuild(app: &AppHandle, shell: &Arc<Shell>) {
    let started = now_ms() + 1;
    if REBUILDING.compare_exchange(0, started, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    log("WebView2 ended: rebuilding the window's page (a new WebView2, the same window)");
    let (a, sh) = (app.clone(), shell.clone());
    crate::guests::renew_environment(app, shell, move |r| {
        let r = r.and_then(|()| crate::window::rebuild(&a, &sh));
        let mine = REBUILDING.compare_exchange(started, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok();
        match r {
            Ok(()) if mine => log("the window's page was rebuilt"),
            Ok(()) => log("the window's page was rebuilt, late (a restart was offered meanwhile)"),
            Err(e) if mine => gave_up(&a, &sh, &format!("the window's page couldn't be rebuilt ({e})")),
            Err(e) => log(&format!("the window's page couldn't be rebuilt ({e}), late")),
        }
    });
    let (a, sh) = (app.clone(), shell.clone());
    let _ = std::thread::Builder::new().name("page-rebuild-watch".into()).spawn(move || {
        std::thread::sleep(REBUILD_GIVE_UP);
        if REBUILDING.compare_exchange(started, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
            let b = a.clone();
            let _ = a.run_on_main_thread(move || gave_up(&b, &sh, &format!("the window's page wasn't rebuilt in {} s", REBUILD_GIVE_UP.as_secs())));
        }
    });
}

/// A recovery that didn't work: logged, the engine told the page stays down, the restart offer.
fn gave_up(app: &AppHandle, shell: &Arc<Shell>, why: &str) {
    log(why);
    shell.to_sidecar(json!({ "t": "window-event", "name": "render-process-gone", "recovering": false }));
    offer_restart(app, shell.clone());
}

/// The window can't come back by itself: a restart is offered (never in a test copy).
fn offer_restart(app: &AppHandle, shell: Arc<Shell>) {
    if is_test(&shell) || shell.quitting.load(Ordering::SeqCst) {
        log("the window's page is down: a test copy offers no restart");
        return;
    }
    bring_forward(app, "WebView2 ended");
    let app = app.clone();
    let _ = std::thread::Builder::new().name("webview-gone".into()).spawn(move || {
        if message(RESTART_TEXT, true) {
            log("WebView2 ended: restarting Evani.App (you said yes)");
            crate::appsys::set_relaunch(shell.cfg.exe.clone(), crate::engine_restart::relaunch_args(&shell.cfg.args));
            crate::shell::exit_app(&app, 0);
        } else {
            log("WebView2 ended: not restarting (you said no)");
        }
    });
}

/// Once, in Tauri's setup (main.rs): NO_WINDOW_TIMEOUT after start, a run
/// with no window at all shows the recovery screen (recovery.rs); only if that
/// can't be made, a message asks whether to close, so it can be opened again.
pub fn setup(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    if is_test(shell) {
        return Ok(());
    }
    let (app, shell) = (app.clone(), shell.clone());
    std::thread::Builder::new()
        .name("window-watch".into())
        .spawn(move || {
            std::thread::sleep(NO_WINDOW_TIMEOUT);
            if shell.quitting.load(Ordering::SeqCst) || app.get_window(MAIN).is_some() {
                return;
            }
            log(&format!("no window {} s after start (engine connected: {}): the recovery screen", NO_WINDOW_TIMEOUT.as_secs(), crate::engine_restart::was_connected()));
            match crate::recovery::show(crate::recovery::Why::NoWindow) {
                Ok(true) => return,
                Ok(false) => {}
                Err(e) => log(&e),
            }
            if shell.quitting.load(Ordering::SeqCst) || app.get_window(MAIN).is_some() {
                return;
            }
            if message(NO_WINDOW_TEXT, true) {
                log("no window: closing (you said yes)");
                crate::shell::exit_app(&app, 1);
            } else {
                log("no window: waiting (you said no)");
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAPTOP: Rect = Rect { x: 0, y: 0, w: 1920, h: 1032 };
    const RIGHT: Rect = Rect { x: 1920, y: 0, w: 2560, h: 1392 };
    const LEFT: Rect = Rect { x: -1280, y: 0, w: 1280, h: 984 };

    #[test]
    fn a_window_on_an_unplugged_monitor_comes_to_the_main_screen() {
        // Last on the right-hand monitor, which is gone: centred on the main
        // screen at its own size.
        let saved = Rect { x: 2400, y: 200, w: 1440, h: 900 };
        assert_eq!(fit_on_screen(saved, &[LAPTOP], Some(LAPTOP), When::Shown), Some(Rect { x: 240, y: 66, w: 1440, h: 900 }));
        // ... and shrunk to fit when it's bigger than the main screen.
        let big = Rect { x: 2000, y: 50, w: 2400, h: 1300 };
        let to = fit_on_screen(big, &[LAPTOP], Some(LAPTOP), When::Shown).unwrap();
        assert_eq!(to, Rect { x: 0, y: 0, w: 1920, h: 1032 });
        // Far above or left of everything (negative coordinates) too.
        let lost = Rect { x: -5000, y: -3000, w: 1200, h: 800 };
        assert_eq!(fit_on_screen(lost, &[LAPTOP], Some(LAPTOP), When::Shown), Some(Rect { x: 360, y: 116, w: 1200, h: 800 }));
    }

    #[test]
    fn minimised_and_zero_size_windows_come_back() {
        let parked = Rect { x: MINIMISED_AT, y: MINIMISED_AT, w: 160, h: 28 };
        assert!(!reachable(&parked, &[LAPTOP]));
        assert_eq!(fit_on_screen(parked, &[LAPTOP], Some(LAPTOP), When::Shown), Some(Rect { x: 240, y: 66, w: 1440, h: 900 }), "the default size, not the parked caption's");
        let zero = Rect { x: 100, y: 100, w: 0, h: 0 };
        assert_eq!(fit_on_screen(zero, &[LAPTOP], Some(LAPTOP), When::Shown), Some(Rect { x: 240, y: 66, w: 1440, h: 900 }));
        let negative = Rect { x: 100, y: 100, w: -20, h: 600 };
        assert!(fit_on_screen(negative, &[LAPTOP], Some(LAPTOP), When::Shown).is_some());
    }

    #[test]
    fn a_window_you_can_reach_stays_where_you_put_it() {
        let screens = [LAPTOP, RIGHT, LEFT];
        // On a monitor that is still attached, left or right of the main one.
        assert_eq!(fit_on_screen(Rect { x: 2000, y: 100, w: 1440, h: 900 }, &screens, Some(LAPTOP), When::Shown), None);
        assert_eq!(fit_on_screen(Rect { x: -1200, y: 40, w: 1000, h: 700 }, &screens, Some(LAPTOP), When::Shown), None);
        // Mostly off the edge, but its title bar is still grabbable.
        assert_eq!(fit_on_screen(Rect { x: 1700, y: 900, w: 1440, h: 900 }, &[LAPTOP], Some(LAPTOP), When::Shown), None);
        // Maximised: the frame hangs 8 px over the edges.
        assert_eq!(fit_on_screen(Rect { x: -8, y: -8, w: 1936, h: 1048 }, &[LAPTOP], Some(LAPTOP), When::Shown), None);
        // Only a sliver of the title bar showing: not reachable.
        assert!(fit_on_screen(Rect { x: 1900, y: 100, w: 1440, h: 900 }, &[LAPTOP], Some(LAPTOP), When::Shown).is_some());
        // Its top edge above every screen (only the bottom showing): not reachable.
        assert!(fit_on_screen(Rect { x: 100, y: -880, w: 1440, h: 900 }, &[LAPTOP], Some(LAPTOP), When::Shown).is_some());
    }

    #[test]
    fn the_main_screen_or_else_the_first() {
        let saved = Rect { x: 9000, y: 9000, w: 800, h: 600 };
        assert_eq!(fit_on_screen(saved, &[RIGHT, LAPTOP], None, When::Shown), Some(Rect { x: 1920 + 880, y: 396, w: 800, h: 600 }));
        assert_eq!(fit_on_screen(saved, &[], None, When::Shown), None, "no screens: nothing to do");
    }

    #[test]
    fn a_new_window_fits_inside_a_small_screen() {
        // A 13-inch laptop at 150%: 1920x1080 with a 1032 px tall work area.
        let made = Rect { x: 26, y: 26, w: 2176, h: 1366 };
        assert_eq!(fit_on_screen(made, &[LAPTOP], Some(LAPTOP), When::Made), Some(Rect { x: 0, y: 0, w: 1920, h: 1032 }));
        // Already fully inside: left alone.
        assert_eq!(fit_on_screen(Rect { x: 26, y: 26, w: 1440, h: 900 }, &[LAPTOP], Some(LAPTOP), When::Made), None);
        // Inside but hanging over the edge of the screen it is mostly on: moved fully onto it.
        let over = Rect { x: 1920 + 2000, y: 100, w: 1000, h: 800 };
        assert_eq!(fit_on_screen(over, &[LAPTOP, RIGHT], Some(LAPTOP), When::Made), Some(Rect { x: 1920 + 780, y: 296, w: 1000, h: 800 }));
    }

    #[test]
    fn the_minimum_size_never_outgrows_the_screen() {
        assert_eq!(min_within((1680, 960), (1904, 993)), None);
        assert_eq!(min_within((1680, 960), (1264, 713)), Some((1264, 713)));
        assert_eq!(min_within((1120, 640), (1600, 600)), Some((1120, 600)));
    }

    #[test]
    fn a_second_start_shows_restores_and_focuses() {
        assert_eq!(forward_steps(false, false), Forward { show: true, unminimize: false, place_and_focus: true }, "hidden to the tray");
        assert_eq!(forward_steps(true, true), Forward { show: false, unminimize: true, place_and_focus: true }, "minimised");
        assert_eq!(forward_steps(false, true), Forward { show: true, unminimize: true, place_and_focus: true }, "both");
        assert_eq!(forward_steps(true, false), Forward { show: false, unminimize: false, place_and_focus: true }, "behind other windows");
    }

    #[test]
    fn a_failed_page_process_is_answered() {
        assert_eq!(on_failed(0), OnFailed::Recreate);
        assert_eq!(on_failed(1), OnFailed::Reload);
        for k in [2, 3, 4, 5, 6, 7, 9] {
            assert_eq!(on_failed(k), OnFailed::Note);
        }
    }

    #[test]
    fn a_shared_helper_stop_is_told_never_mended() {
        // The GPU process (6) and the utilities are WebView2's to restart: told to the engine, never a reload or rebuild.
        for k in 4..=9 {
            assert!(shared_helper(k), "kind {k}");
            assert_eq!(on_failed(k), OnFailed::Note);
        }
        // The page's own processes are not shared helpers.
        for k in [0, 1, 2, 3] {
            assert!(!shared_helper(k), "kind {k}");
        }
        // A GPU stop never uses up the page's recovery budget.
        let mut history = vec![];
        for _ in 0..10 {
            assert_eq!(answer(6, &mut history, 1_000), OnFailed::Note);
        }
        assert!(history.is_empty());
    }

    #[test]
    fn three_recoveries_in_five_minutes_then_the_restart_offer() {
        let mut h = Vec::new();
        assert_eq!(answer(0, &mut h, 1_000), OnFailed::Recreate);
        assert_eq!(answer(1, &mut h, 2_000), OnFailed::Reload);
        assert_eq!(answer(0, &mut h, 3_000), OnFailed::Recreate);
        // A fourth inside the five minutes: a crash loop ends at the offer, reloads and rebuilds alike.
        assert_eq!(answer(0, &mut h, 4_000), OnFailed::OfferRestart);
        assert_eq!(answer(1, &mut h, 5_000), OnFailed::OfferRestart);
        assert_eq!(h.len(), RECOVER_MAX, "refused ones aren't counted");
        // Others never use the budget.
        assert_eq!(answer(6, &mut h, 6_000), OnFailed::Note);
        // Five minutes after the first, one fits again; then the window is full once more.
        assert_eq!(answer(0, &mut h, 1_000 + RECOVER_WINDOW_MS), OnFailed::Recreate);
        assert_eq!(answer(0, &mut h, 1_500 + RECOVER_WINDOW_MS), OnFailed::OfferRestart);
        // A quiet spell empties it.
        assert_eq!(answer(1, &mut h, 10 * RECOVER_WINDOW_MS), OnFailed::Reload);
        assert_eq!(h, vec![10 * RECOVER_WINDOW_MS]);
    }

    #[test]
    fn the_budget_counts_only_what_fits() {
        let mut h = vec![0, 10, 20];
        assert!(!may_recover(&mut h, 30));
        assert_eq!(h, vec![0, 10, 20]);
        assert!(may_recover(&mut h, RECOVER_WINDOW_MS));
        assert_eq!(h, vec![10, 20, RECOVER_WINDOW_MS]);
    }

    #[test]
    fn the_log_has_readable_times() {
        let s = stamp();
        assert_eq!(s.len(), 20, "{s}");
        assert!(s.starts_with("20") && s.ends_with('Z'));
        let d = std::env::temp_dir().join(format!("evani-visible-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let _ = LOG_FILE.set(log_path(&d));
        log("one line");
        note_engine_line("Error: boom");
        log_engine_tail();
        if LOG_FILE.get() == Some(&log_path(&d)) {
            let text = std::fs::read_to_string(log_path(&d)).unwrap();
            assert!(text.contains("one line") && text.contains("| Error: boom"), "{text}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
