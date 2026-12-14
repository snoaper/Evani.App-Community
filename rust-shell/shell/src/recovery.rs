// Evani.App's recovery screen: shown by the shell itself when start-up goes
// wrong, so it needs neither the app's own screens (the React build) nor its
// engine (the Node sidecar). Its page is built into this program
// (shell/recovery/: recovery.html, recovery.css, recovery.js, recoveryView.js)
// and served on its own scheme to its own window only; the page reads
// state.json and asks for actions with POST do/<action>.
//
// When it shows (Why):
//   start-failed     the engine's code threw while loading (sidecar-boot.cjs
//                    'start-failed': Evani.App 0.2.10 and 0.2.11 with a saved
//                    usage pause, docs/support/invisible-window-recovery.md).
//                    The engine is ended at once, so none of its quit handlers
//                    run on half-loaded state (nothing is saved over).
//   engine-ended     the engine ended before the window was made (and
//                    engine_restart.rs didn't start it again)
//   no-window        no window NO_WINDOW_TIMEOUT after start (visible.rs), or
//                    START_ERROR_WAIT after the engine reported an error it
//                    didn't catch (an unhandled rejection), with still no window
//   page-not-loaded  the window was made, but its page hasn't loaded PAGE_WAIT later
//   asked            Shift held while opening Evani.App, or --recovery: on a
//                    first start the engine isn't started at all; a second
//                    start hands --recovery over and the running copy shows it
// no-window and page-not-loaded close by themselves when the window or page
// comes after all.
//
// What it offers (Action): Try again, Start without your last session
// (--safe-start: src/main/safeStart.ts), Reset window position (at once when
// the window exists, else --reset-window on the next start: window.rs), Open
// the log folder, Copy a bug report, Keep waiting / Back to Evani.App, Close
// Evani.App. None of them deletes, resets or rewrites a file (the owner's
// rule: a test below reads this file to keep it so).
//
// Test copies never show it unless EVANI_SHELL_RECOVERY_TEST=1 (then beyond
// every screen, or hidden when headless without off-screen windows; it never
// restarts, opens a folder or writes the clipboard there, only logs). A smoke
// test never shows it. Everything is logged to logs/shell-window.log.

use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Builder, Manager, PhysicalPosition, PhysicalSize, UriSchemeContext, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent, Wry};

use crate::config::ShellConfig;
use crate::shell::{exit_app, Shell};
use crate::visible::{self, Rect};
use crate::window::MAIN;

pub const SCHEME: &str = "evanirecovery";
pub const LABEL: &str = "recovery";
/// Start with the recovery screen (also: Shift held while opening Evani.App).
pub const ASK_ARG: &str = "--recovery";
/// Start without the last session (src/main/safeStart.ts SAFE_START_ARG).
pub const SAFE_START_ARG: &str = "--safe-start";
/// Open the window in the middle of the main screen at its normal size.
pub const RESET_WINDOW_ARG: &str = "--reset-window";
const OWN_ARGS: [&str; 3] = [ASK_ARG, SAFE_START_ARG, RESET_WINDOW_ARG];
const TEST_FLAG: &str = "EVANI_SHELL_RECOVERY_TEST";

/// After an error the engine didn't catch, with still no window.
pub const START_ERROR_WAIT: Duration = Duration::from_secs(15);
/// After the window was made, with its page still not loaded.
pub const PAGE_WAIT: Duration = Duration::from_secs(45);
const REPORT_CAP: usize = 24_000;
const LOG_TAIL: usize = 40;
const KEPT_ERRORS: usize = 5;

const HTML: &str = include_str!("../recovery/recovery.html");
const CSS: &str = include_str!("../recovery/recovery.css");
const PAGE_JS: &str = include_str!("../recovery/recovery.js");
const VIEW_JS: &str = include_str!("../recovery/recoveryView.js");
const WORDMARK_CSS: &str = include_str!("../../../src/renderer/src/evaniWordmark.css");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    StartFailed,
    EngineEnded,
    NoWindow,
    PageNotLoaded,
    Asked,
}

impl Why {
    pub fn key(self) -> &'static str {
        match self {
            Why::StartFailed => "start-failed",
            Why::EngineEnded => "engine-ended",
            Why::NoWindow => "no-window",
            Why::PageNotLoaded => "page-not-loaded",
            Why::Asked => "asked",
        }
    }

    /// The window or page may still come: the screen closes by itself when it does.
    pub fn may_pass(self) -> bool {
        matches!(self, Why::NoWindow | Why::PageNotLoaded)
    }

    /// A later reason replaces the one shown only when it is more serious.
    fn rank(self) -> u8 {
        match self {
            Why::StartFailed => 4,
            Why::EngineEnded => 3,
            Why::NoWindow => 2,
            Why::PageNotLoaded => 1,
            Why::Asked => 0,
        }
    }

    /// The reason to show when `new` comes while `shown` is up.
    pub fn merge(shown: Option<Why>, new: Why) -> Why {
        match shown {
            // Held Shift and nothing started: a watch's time-out isn't news.
            Some(Why::Asked) if new.may_pass() => Why::Asked,
            Some(cur) if cur.rank() >= new.rank() => cur,
            _ => new,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    TryAgain,
    SafeStart,
    ResetWindow,
    OpenLogs,
    CopyReport,
    CloseScreen,
    Quit,
}

pub const ACTIONS: [Action; 7] = [Action::TryAgain, Action::SafeStart, Action::ResetWindow, Action::OpenLogs, Action::CopyReport, Action::CloseScreen, Action::Quit];

impl Action {
    pub fn key(self) -> &'static str {
        match self {
            Action::TryAgain => "try-again",
            Action::SafeStart => "safe-start",
            Action::ResetWindow => "reset-window",
            Action::OpenLogs => "open-logs",
            Action::CopyReport => "copy-report",
            Action::CloseScreen => "close-screen",
            Action::Quit => "quit",
        }
    }

    pub fn parse(name: &str) -> Option<Action> {
        ACTIONS.iter().copied().find(|a| a.key() == name)
    }

    /// What the next start gets on its command line, when it restarts at all.
    pub fn restart_with(self, has_window: bool) -> Option<Option<&'static str>> {
        match self {
            Action::TryAgain => Some(None),
            Action::SafeStart => Some(Some(SAFE_START_ARG)),
            // The window is there: it is moved at once, no restart.
            Action::ResetWindow if has_window => None,
            Action::ResetWindow => Some(Some(RESET_WINDOW_ARG)),
            _ => None,
        }
    }
}

/// The next start's arguments: this one's, without links (handled already),
/// a smoke test or this screen's own flags, plus `add`.
pub fn relaunch_args(args: &[String], add: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = crate::engine_restart::relaunch_args(args).into_iter().filter(|a| !OWN_ARGS.contains(&a.as_str())).collect();
    if let Some(a) = add {
        out.push(a.to_string());
    }
    out
}

pub fn reset_asked(args: &[String]) -> bool {
    args.iter().any(|a| a == RESET_WINDOW_ARG)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// A test copy (or a smoke test): never shown, start-up fails as before.
    Off,
    /// A headless test copy with the test flag: made, never shown.
    Hidden,
    /// An off-screen test copy with the test flag: beyond every screen (offscreen.rs).
    OffScreen,
    OnScreen,
}

pub fn mode_for(smoke: bool, headless: bool, offscreen: bool, test_flag: bool) -> Mode {
    match (smoke, offscreen, headless) {
        (true, _, _) => Mode::Off,
        (false, true, _) if test_flag => Mode::OffScreen,
        (false, false, true) if test_flag => Mode::Hidden,
        (false, false, false) => Mode::OnScreen,
        _ => Mode::Off,
    }
}

fn mode_of(cfg: &ShellConfig) -> Mode {
    mode_for(cfg.smoke, cfg.headless, cfg.offscreen, std::env::var(TEST_FLAG).as_deref() == Ok("1"))
}

// ---- The bug report (plain, tested) ----

pub struct ReportFacts<'a> {
    pub version: &'a str,
    pub os: &'a str,
    pub when: &'a str,
    pub why: Option<Why>,
    pub safe_start: bool,
    pub error: Option<&'a str>,
    pub errors: &'a [String],
    pub engine_code: Option<i32>,
    pub engine_tail: &'a [String],
    pub window_log: &'a [String],
    pub app_errors: &'a [String],
    /// The user's home folder: written as %USERPROFILE% (no names in the report).
    pub home: Option<&'a str>,
}

fn why_words(why: Option<Why>) -> &'static str {
    match why {
        Some(Why::StartFailed) => "the app's code stopped with an error while it was loading",
        Some(Why::EngineEnded) => "the engine ended before the window was made",
        Some(Why::NoWindow) => "no window came",
        Some(Why::PageNotLoaded) => "the window's page didn't load",
        Some(Why::Asked) => "recovery screen opened by hand (Shift or --recovery)",
        None => "nothing wrong noticed yet",
    }
}

/// `home` (any letter case, \ or / or JSON's \\) replaced by %USERPROFILE%.
pub fn redact(text: &str, home: Option<&str>) -> String {
    let Some(home) = home.map(|h| h.trim_end_matches(['\\', '/'])).filter(|h| h.len() >= 3) else { return text.to_string() };
    let mut out = text.to_string();
    for form in [home.to_string(), home.replace('\\', "/"), home.replace('\\', "\\\\")] {
        let (hay, needle) = (out.as_bytes(), form.as_bytes());
        let mut res = String::with_capacity(out.len());
        let mut i = 0;
        let mut last = 0;
        while i + needle.len() <= hay.len() {
            if out.is_char_boundary(i) && out.is_char_boundary(i + needle.len()) && hay[i..i + needle.len()].eq_ignore_ascii_case(needle) {
                res.push_str(&out[last..i]);
                res.push_str("%USERPROFILE%");
                i += needle.len();
                last = i;
            } else {
                i += 1;
            }
        }
        res.push_str(&out[last..]);
        out = res;
    }
    out
}

pub fn report_text(f: &ReportFacts) -> String {
    let mut r = String::new();
    let mut line = |s: &str| {
        r.push_str(s);
        r.push('\n');
    };
    line("Evani.App start-up report");
    line(&format!("Version: {}", if f.version.is_empty() { "unknown" } else { f.version }));
    line(&format!("System: {}", f.os));
    line(&format!("Time: {}", f.when));
    line(&format!("What happened: {}", why_words(f.why)));
    line(&format!("Started without the last session: {}", if f.safe_start { "yes" } else { "no" }));
    if let Some(code) = f.engine_code {
        line(&format!("Engine exit code: {code}"));
    }
    let block = |r: &mut String, title: &str, lines: &[String]| {
        if lines.is_empty() {
            return;
        }
        r.push('\n');
        r.push_str(title);
        r.push('\n');
        for l in lines {
            r.push_str("  | ");
            r.push_str(l);
            r.push('\n');
        }
    };
    if let Some(e) = f.error {
        let lines: Vec<String> = e.lines().take(60).map(String::from).collect();
        block(&mut r, "Error:", &lines);
    }
    let errors: Vec<String> = f.errors.iter().flat_map(|e| e.lines().take(20).map(String::from)).collect();
    block(&mut r, "Errors reported while starting:", &errors);
    block(&mut r, "The engine's last lines:", f.engine_tail);
    block(&mut r, "Window log (last lines):", f.window_log);
    block(&mut r, "App errors log (last lines):", f.app_errors);
    let mut out = redact(&r, f.home);
    if out.len() > REPORT_CAP {
        let mut cut = REPORT_CAP;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("\n… (cut short)\n");
    }
    out
}

/// The last `n` lines of a text file (only its last 64 KB are read).
pub fn tail_file(path: &Path, n: usize) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return Vec::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(64 * 1024);
    if f.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.lines().collect();
    // The first line of a cut-off read is probably partial.
    if from > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    let start = lines.len().saturating_sub(n);
    lines[start..].iter().map(|l| l.chars().take(400).collect()).collect()
}

fn version_of(cfg: &ShellConfig) -> String {
    std::fs::read_to_string(cfg.root.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["version"].as_str().map(String::from))
        .unwrap_or_default()
}

#[cfg(windows)]
fn os_text() -> String {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let read = |name: &str| -> Option<String> {
        let key: Vec<u16> = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\0".encode_utf16().collect();
        let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let mut buf = [0u16; 128];
        let mut size = (buf.len() * 2) as u32;
        let r = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr() as *mut _, &mut size) };
        if r != 0 {
            return None;
        }
        let n = (size as usize / 2).saturating_sub(1).min(buf.len());
        Some(String::from_utf16_lossy(&buf[..n]).trim_end_matches('\0').to_string())
    };
    let build = read("CurrentBuild").unwrap_or_default();
    let shown = read("DisplayVersion").map(|d| format!(" ({d})")).unwrap_or_default();
    format!("Windows build {build}{shown}, {}", std::env::consts::ARCH)
}

#[cfg(not(windows))]
fn os_text() -> String {
    format!("{} {}", std::env::consts::OS, std::env::consts::ARCH)
}

// ---- State ----

#[derive(Default)]
struct State {
    why: Option<Why>,
    /// start-failed's error text.
    error: Option<String>,
    /// Errors the engine reported while starting (start-error).
    errors: Vec<String>,
    engine_code: Option<i32>,
    /// The main window's size as asked for (logical), for Reset window position.
    window_size: Option<(f64, f64)>,
    report: String,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static SHELL: OnceLock<Arc<Shell>> = OnceLock::new();
static STARTED: OnceLock<Instant> = OnceLock::new();
static ASKED: AtomicBool = AtomicBool::new(false);
static ERROR_WATCH: AtomicBool = AtomicBool::new(false);
static PAGE_WATCH: AtomicBool = AtomicBool::new(false);
/// One window at a time, also when two reasons come at once.
static MAKING: Mutex<()> = Mutex::new(());

fn st() -> &'static Mutex<State> {
    STATE.get_or_init(|| Mutex::new(State::default()))
}

fn webview_dir(profile: &Path) -> PathBuf {
    // Its own WebView2 folder: never in the way of the main page's (another
    // folder means another browser process, whatever options either uses).
    profile.join("rust-shell").join("recovery-webview")
}

/// Starts Evani.App makes itself, never a person opening it: the updater's
/// start (it waits on the health file) and the shell's own relaunch
/// (appsys::on_exit). Read before instance::wait_for_relauncher clears its flag.
const AUTOMATIC_START_VARS: [&str; 3] = ["VIBEDECK_HEALTH_FILE", "EVANI_HEALTH_FILE", "EVANI_RELAUNCH_WAIT_PID"];

fn started_automatically() -> bool {
    AUTOMATIC_START_VARS.iter().any(|n| std::env::var_os(n).is_some_and(|v| !v.is_empty()))
}

/// Whether this start shows the recovery screen: --recovery always; Shift only
/// when a person opened Evani.App on screen. On an automatic start Shift is just
/// a key someone was typing elsewhere (update 2026-11-26_17-54-14: the updater's
/// start showed the screen, Try again relaunched it, and the update was rolled back).
pub fn asked_for(args: &[String], mode: Mode, automatic: bool, shift: impl FnOnce() -> bool) -> bool {
    args.iter().any(|a| a == ASK_ARG) || (mode == Mode::OnScreen && !automatic && shift())
}

/// appsys::single_instance, before the hand-over: Shift held while opening
/// Evani.App (a person's normal run only), or --recovery.
pub fn note_asked(cfg: &ShellConfig) -> bool {
    let asked = asked_for(&cfg.args, mode_of(cfg), started_automatically(), shift_held);
    ASKED.store(asked, Ordering::SeqCst);
    if asked {
        visible::log("recovery screen asked for at start (Shift held or --recovery)");
    }
    asked
}

/// Asked for at start: the engine isn't started (main.rs), the screen shows instead.
pub fn asked() -> bool {
    ASKED.load(Ordering::SeqCst)
}

/// Another start asked for it (--recovery handed over; appsys instance.rs):
/// the running copy shows it, brought forward.
pub fn second_start_asked() {
    let _ = std::thread::Builder::new().name("recovery-second-start".into()).spawn(|| {
        match show(Why::Asked) {
            Ok(true) => {
                if let Some(app) = APP.get() {
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        bring_forward(&a);
                    });
                }
            }
            Ok(false) => {}
            Err(e) => visible::log(&e),
        }
    });
}

#[cfg(windows)]
fn shift_held() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_SHIFT};
    (unsafe { GetAsyncKeyState(VK_SHIFT as i32) } as u16) & 0x8000 != 0
}

#[cfg(not(windows))]
fn shift_held() -> bool {
    false
}

// ---- Wiring (main.rs) ----

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    b.register_uri_scheme_protocol(SCHEME, serve)
}

pub fn setup(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let _ = APP.set(app.clone());
    let _ = SHELL.set(shell.clone());
    let _ = STARTED.set(Instant::now());
    if asked() {
        let (app, shell) = (app.clone(), shell.clone());
        // Not on the main thread: making a window waits for it.
        std::thread::Builder::new()
            .name("recovery-asked".into())
            .spawn(move || {
                if !matches!(show(Why::Asked), Ok(true)) {
                    visible::log("the recovery screen couldn't be shown: closing");
                    exit_app(&app, 1);
                }
                let _ = shell;
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---- Showing it ----

fn state_json(app: &AppHandle, shell: &Shell) -> Value {
    let s = st().lock().unwrap();
    json!({
        "why": s.why.unwrap_or(Why::Asked).key(),
        "engineRunning": engine_running(shell),
        "hasWindow": app.get_window(MAIN).is_some(),
        "errors": s.errors.len() + usize::from(s.error.is_some()),
        "waitedSeconds": STARTED.get().map(|t| t.elapsed().as_secs()).unwrap_or(0),
        "safeStart": shell.cfg.args.iter().any(|a| a == SAFE_START_ARG),
        "report": s.report,
    })
}

fn engine_running(shell: &Shell) -> bool {
    let sidecar = shell.sidecar.lock().unwrap().clone();
    sidecar.is_some_and(|s| s.wait_code(Duration::ZERO).is_none())
}

fn refresh_report(shell: &Shell) {
    let logs = shell.cfg.profile.join("logs");
    let window_log = tail_file(&visible::log_path(&shell.cfg.profile), LOG_TAIL);
    let app_errors = tail_file(&logs.join("app-errors.log"), LOG_TAIL);
    let tail = visible::engine_tail();
    let home = std::env::var("USERPROFILE").ok().or_else(|| std::env::var("HOME").ok());
    let (version, os, when) = (version_of(&shell.cfg), os_text(), visible::now_stamp());
    let mut s = st().lock().unwrap();
    let text = report_text(&ReportFacts {
        version: &version,
        os: &os,
        when: &when,
        why: s.why,
        safe_start: shell.cfg.args.iter().any(|a| a == SAFE_START_ARG),
        error: s.error.as_deref(),
        errors: &s.errors,
        engine_code: s.engine_code,
        engine_tail: &tail,
        window_log: &window_log,
        app_errors: &app_errors,
        home: home.as_deref(),
    });
    s.report = text;
}

/// The page shows the facts as they are now.
fn push_state(app: &AppHandle, shell: &Shell) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.eval(format!("window.evaniRecoveryState&&window.evaniRecoveryState({})", state_json(app, shell)));
    }
}

/// Shows the recovery screen (or brings it forward with the more serious
/// reason). Ok(true): on screen (or made, in a test copy); Ok(false): not in
/// this copy (a test copy, or quitting); Err: it couldn't be made.
/// Never on the main thread (making a window waits for it).
pub fn show(why: Why) -> Result<bool, String> {
    let (Some(app), Some(shell)) = (APP.get(), SHELL.get()) else { return Ok(false) };
    let mode = mode_of(&shell.cfg);
    let (now, changed) = {
        let mut s = st().lock().unwrap();
        let before = s.why;
        let now = Why::merge(before, why);
        s.why = Some(now);
        (now, before != Some(now))
    };
    if mode == Mode::Off {
        visible::log(&format!("recovery screen ({}): not shown in a test copy", now.key()));
        return Ok(false);
    }
    if shell.quitting.load(Ordering::SeqCst) {
        return Ok(false);
    }
    refresh_report(shell);
    let _one = MAKING.lock().unwrap();
    if app.get_window(LABEL).is_some() {
        // Up already: news comes forward, the same reason again doesn't.
        push_state(app, shell);
        if changed {
            bring_forward(app);
        }
        return Ok(true);
    }
    visible::log(&format!("recovery screen: showing ({})", now.key()));
    make(app, shell, mode)?;
    Ok(true)
}

fn is_own(u: &tauri::Url) -> bool {
    u.host_str() == Some(&format!("{SCHEME}.localhost")) && u.path() == "/recovery.html"
}

fn make(app: &AppHandle, shell: &Arc<Shell>, mode: Mode) -> Result<(), String> {
    let url: tauri::Url = format!("http://{SCHEME}.localhost/recovery.html").parse().map_err(|e| format!("{e}"))?;
    let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
    if mode != Mode::OnScreen {
        // A test copy: keeps drawing off-screen, and never a sound on the speakers.
        // Its pages' processes never go to idle priority or EcoQoS (window.rs browser_args).
        args.push_str(",CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --mute-audio");
        // Its check looks at the page through DevTools, one port above the main page's.
        if let Some(p) = shell.cfg.debug_port {
            args.push_str(&format!(" --remote-debugging-port={}", p.saturating_add(1)));
        }
    }
    let w = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::CustomProtocol(url))
        .title("Evani.App recovery")
        .inner_size(780.0, 700.0)
        .min_inner_size(420.0, 420.0)
        .visible(false)
        .focused(mode == Mode::OnScreen)
        .skip_taskbar(mode != Mode::OnScreen)
        .data_directory(webview_dir(&shell.cfg.profile))
        .additional_browser_args(&args)
        .devtools(false)
        .on_navigation(is_own)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(|_w, p| {
            if p.event() == PageLoadEvent::Finished {
                visible::log("recovery screen: page loaded");
            }
        })
        .build()
        .map_err(|e| format!("couldn't make the recovery screen: {e}"))?;
    drop(w);
    let window = app.get_window(LABEL).ok_or("the recovery screen's window is gone")?;
    let a = app.clone();
    window.on_window_event(move |e| {
        if let WindowEvent::CloseRequested { api, .. } = e {
            api.prevent_close();
            on_close(&a);
        }
    });
    match mode {
        Mode::OffScreen => crate::offscreen::place(&window)?,
        Mode::Hidden | Mode::Off => {}
        Mode::OnScreen => {
            visible::place(&window, visible::When::Made, "recovery screen made");
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    Ok(())
}

/// Another start, or the app's window brought forward (visible.rs): the
/// screen too, when it is up. True when it is.
pub fn bring_forward(app: &AppHandle) -> bool {
    let Some(w) = app.get_window(LABEL) else { return false };
    let on_screen = SHELL.get().is_some_and(|s| mode_of(&s.cfg) == Mode::OnScreen);
    if on_screen {
        let _ = w.show();
        let _ = w.unminimize();
        visible::place(&w, visible::When::Shown, "recovery screen brought forward");
        let _ = w.set_focus();
    }
    true
}

fn close_screen(app: &AppHandle) {
    st().lock().unwrap().why = None;
    if let Some(w) = app.get_window(LABEL) {
        let _ = w.destroy();
    }
}

/// Its window closed (the X, Alt+F4): only the screen goes when Evani.App can
/// carry on without it; otherwise there is nothing left to show, so Evani.App closes.
fn on_close(app: &AppHandle) {
    let Some(shell) = SHELL.get() else { return };
    let why = st().lock().unwrap().why;
    let carries_on = app.get_window(MAIN).is_some() || (engine_running(shell) && why.is_none_or(|w| w.may_pass()));
    if carries_on {
        visible::log("recovery screen closed: Evani.App carries on");
        close_screen(app);
    } else {
        visible::log("recovery screen closed: closing Evani.App (nothing else to show)");
        exit_app(app, 0);
    }
}

// ---- The engine's news (router.rs, window.rs, visible.rs) ----

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("").get(..300).unwrap_or_else(|| s.lines().next().unwrap_or(""))
}

/// 'start-failed': the engine's code couldn't load, so no window can come.
/// The engine is ended now (none of its quit handlers run on half-loaded
/// state), then the screen shows; a test copy without it ends with code 1.
pub fn on_start_failed(app: &AppHandle, shell: &Arc<Shell>, error: &str) {
    visible::log(&format!("the engine couldn't start: {}", first_line(error)));
    visible::log_engine_tail();
    st().lock().unwrap().error.get_or_insert_with(|| error.chars().take(8000).collect());
    let sidecar = shell.sidecar.lock().unwrap().clone();
    if let Some(s) = sidecar {
        s.kill();
    }
    let (app, shell) = (app.clone(), shell.clone());
    // Off the link's apply thread: it delivers the engine's end next.
    let _ = std::thread::Builder::new().name("recovery-start-failed".into()).spawn(move || match show(Why::StartFailed) {
        Ok(true) => {}
        Ok(false) => exit_app(&app, 1),
        Err(e) => {
            visible::log(&e);
            if mode_of(&shell.cfg) == Mode::OnScreen {
                visible::message(&visible::engine_failed_text(&shell.cfg.profile), false);
            }
            exit_app(&app, 1);
        }
    });
}

/// 'start-error': an error the engine's code didn't catch (an unhandled
/// rejection) before the window was made. START_ERROR_WAIT later, if there is
/// still no window, the screen shows.
pub fn on_start_error(app: &AppHandle, shell: &Arc<Shell>, kind: &str, error: &str) {
    if app.get_window(MAIN).is_some() {
        return;
    }
    visible::log(&format!("the engine reported an error while starting ({kind}): {}", first_line(error)));
    {
        let mut s = st().lock().unwrap();
        if s.errors.len() < KEPT_ERRORS {
            s.errors.push(format!("{kind}: {}", error.chars().take(4000).collect::<String>()));
        }
    }
    if ERROR_WATCH.swap(true, Ordering::SeqCst) {
        return;
    }
    let (app, shell) = (app.clone(), shell.clone());
    let _ = std::thread::Builder::new().name("recovery-start-error".into()).spawn(move || {
        std::thread::sleep(START_ERROR_WAIT);
        if app.get_window(MAIN).is_some() || shell.quitting.load(Ordering::SeqCst) || !engine_running(&shell) {
            return;
        }
        visible::log(&format!("still no window {} s after the engine's error", START_ERROR_WAIT.as_secs()));
        if let Err(e) = show(Why::NoWindow) {
            visible::log(&e);
        }
    });
}

/// The engine ended (router.rs Gone). True when start-up never got to a window
/// and the screen shows instead (the shell stays); false: as before.
pub fn on_engine_gone(app: &AppHandle, shell: &Arc<Shell>, code: i32, why: &str) -> bool {
    let failed = {
        let mut s = st().lock().unwrap();
        s.engine_code = Some(code);
        s.error.is_some()
    };
    // start-failed handled it already (the screen, or a test copy's end).
    if failed {
        return true;
    }
    if app.get_window(MAIN).is_some() || shell.quitting.load(Ordering::SeqCst) || mode_of(&shell.cfg) == Mode::Off {
        return false;
    }
    visible::log(&format!("the engine ended before the window was made ({why}, exit code {code})"));
    visible::log_engine_tail();
    let app = app.clone();
    let _ = std::thread::Builder::new().name("recovery-engine-ended".into()).spawn(move || {
        if let Err(e) = show(Why::EngineEnded) {
            visible::log(&e);
            if let Some(shell) = SHELL.get() {
                if mode_of(&shell.cfg) == Mode::OnScreen {
                    visible::message(&visible::engine_failed_text(&shell.cfg.profile), false);
                }
            }
            exit_app(&app, code);
        }
    });
    true
}

/// The main window was made (window.rs), `size` as asked for (logical). A
/// no-window screen goes; PAGE_WAIT later, a page still not loaded shows it.
pub fn main_window_made(app: &AppHandle, size: (f64, f64)) {
    st().lock().unwrap().window_size = Some(size);
    passed(app, "the window came after all");
    if PAGE_WATCH.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("recovery-page-watch".into()).spawn(move || {
        std::thread::sleep(PAGE_WAIT);
        let Some(shell) = SHELL.get() else { return };
        if visible::page_has_loaded() || shell.quitting.load(Ordering::SeqCst) {
            return;
        }
        visible::log(&format!("the page hasn't loaded {} s after the window was made", PAGE_WAIT.as_secs()));
        if let Err(e) = show(Why::PageNotLoaded) {
            visible::log(&e);
        }
        let _ = app;
    });
}

/// The main page loaded (window.rs): a page-not-loaded or no-window screen goes.
pub fn main_page_loaded(app: &AppHandle) {
    passed(app, "the page loaded after all");
}

fn passed(app: &AppHandle, what: &str) {
    let shown = st().lock().unwrap().why;
    if shown.is_some_and(|w| w.may_pass()) && app.get_window(LABEL).is_some() {
        visible::log(&format!("{what}: recovery screen closed"));
        let a = app.clone();
        let _ = app.run_on_main_thread(move || close_screen(&a));
    }
}

// ---- Reset window position ----

/// The main window, in the middle of the main screen at its normal size
/// (shrunk to fit), shown, restored and focused.
pub fn centre_on_main(w: &Window, size: (f64, f64)) {
    let monitor = w.primary_monitor().ok().flatten().or_else(|| w.current_monitor().ok().flatten());
    let Some(m) = monitor else { return };
    let a = m.work_area();
    let main = Rect { x: a.position.x, y: a.position.y, w: a.size.width as i32, h: a.size.height as i32 };
    let k = m.scale_factor();
    let (Ok(outer), Ok(inner)) = (w.outer_size(), w.inner_size()) else { return };
    let (fw, fh) = (outer.width.saturating_sub(inner.width) as i32, outer.height.saturating_sub(inner.height) as i32);
    let want = ((size.0 * k).round() as i32 + fw, (size.1 * k).round() as i32 + fh);
    let to = visible::centred(want, main);
    let _ = w.set_size(PhysicalSize::new((to.w - fw).max(1) as u32, (to.h - fh).max(1) as u32));
    let _ = w.set_position(PhysicalPosition::new(to.x, to.y));
    visible::log(&format!("window reset: placed at {to:?} on the main screen {main:?}"));
}

fn reset_main(w: &Window, shell: &Shell) {
    let _ = w.set_fullscreen(false);
    let _ = w.unmaximize();
    let _ = w.unminimize();
    let _ = w.show();
    let size = st().lock().unwrap().window_size.unwrap_or((visible::DEFAULT_SIZE.0 as f64, visible::DEFAULT_SIZE.1 as f64));
    centre_on_main(w, size);
    let _ = w.set_focus();
    // The engine's idea of the window (bridge/shim/window.cjs) follows.
    shell.to_sidecar(json!({ "t": "window-event", "name": "show" }));
}

// ---- The page's requests ----

fn respond(status: StatusCode, kind: &str, body: Cow<'static, [u8]>) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header("content-type", kind)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .body(body)
        .unwrap_or_else(|_| Response::new(Cow::Borrowed(&b""[..])))
}

fn json_reply(v: Value) -> Response<Cow<'static, [u8]>> {
    respond(StatusCode::OK, "application/json", Cow::Owned(v.to_string().into_bytes()))
}

/// The page's own files.
pub fn file(name: &str) -> Option<(&'static str, &'static str)> {
    Some(match name {
        "recovery.html" => (HTML, "text/html; charset=utf-8"),
        "recovery.css" => (CSS, "text/css; charset=utf-8"),
        "evaniWordmark.css" => (WORDMARK_CSS, "text/css; charset=utf-8"),
        "recovery.js" => (PAGE_JS, "text/javascript; charset=utf-8"),
        "recoveryView.js" => (VIEW_JS, "text/javascript; charset=utf-8"),
        _ => return None,
    })
}

fn serve(ctx: UriSchemeContext<'_, Wry>, req: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    // Only the recovery screen's own window: the app's page and web views get nothing.
    if ctx.webview_label() != LABEL {
        return respond(StatusCode::FORBIDDEN, "text/plain", Cow::Borrowed(&b""[..]));
    }
    let app = ctx.app_handle();
    let name = req.uri().path().trim_start_matches('/').to_string();
    if req.method() == Method::GET {
        if let Some((body, kind)) = file(&name) {
            return respond(StatusCode::OK, kind, Cow::Borrowed(body.as_bytes()));
        }
        if name == "state.json" {
            if let Some(shell) = SHELL.get() {
                return json_reply(state_json(app, shell));
            }
        }
    }
    if req.method() == Method::POST {
        if let Some(action) = name.strip_prefix("do/").and_then(Action::parse) {
            return json_reply(perform(app, action));
        }
    }
    respond(StatusCode::NOT_FOUND, "text/plain", Cow::Borrowed(&b""[..]))
}

/// One action from the page (on the main thread). In a test copy only logged:
/// it never restarts, opens a folder or writes the clipboard.
fn perform(app: &AppHandle, action: Action) -> Value {
    let Some(shell) = SHELL.get() else { return json!({ "ok": false }) };
    let test = mode_of(&shell.cfg) != Mode::OnScreen;
    visible::log(&format!("recovery screen: {} chosen{}", action.key(), if test { " (test copy: logged only)" } else { "" }));
    let has_window = app.get_window(MAIN).is_some();
    if let Some(add) = action.restart_with(has_window) {
        let args = relaunch_args(&shell.cfg.args, add);
        visible::log(&format!("recovery screen: starting Evani.App again with {args:?}"));
        if !test {
            crate::appsys::set_relaunch(shell.cfg.exe.clone(), args);
            exit_app(app, 0);
        }
        return json!({ "ok": true, "closing": !test });
    }
    match action {
        Action::ResetWindow => {
            if let Some(w) = app.get_window(MAIN) {
                if !test {
                    reset_main(&w, shell);
                }
            }
            json!({ "ok": true, "message": "Done: the window is in the middle of your main screen.", "state": state_json(app, shell) })
        }
        Action::OpenLogs => {
            let dir = shell.cfg.profile.join("logs");
            let _ = std::fs::create_dir_all(&dir);
            if test {
                return json!({ "ok": true });
            }
            #[cfg(windows)]
            let opened = {
                use std::os::windows::process::CommandExt;
                let mut c = std::process::Command::new("explorer.exe");
                c.raw_arg(format!("\"{}\"", dir.display()));
                crate::native::launch_outward(&mut c).map(|_| ())
            };
            #[cfg(not(windows))]
            let opened: Result<(), String> = crate::native::launch_outward(std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(&dir)).map(|_| ());
            match opened {
                Ok(()) => json!({ "ok": true }),
                Err(e) => {
                    visible::log(&format!("recovery screen: couldn't open the log folder: {e}"));
                    json!({ "ok": false, "message": format!("Couldn't open it. The log folder is {}", dir.display()) })
                }
            }
        }
        Action::CopyReport => {
            refresh_report(shell);
            let text = st().lock().unwrap().report.clone();
            if test {
                visible::log(&format!("recovery screen: report of {} characters (test copy: not copied)", text.chars().count()));
                return json!({ "ok": true, "state": state_json(app, shell) });
            }
            use tauri_plugin_clipboard_manager::ClipboardExt;
            match app.clipboard().write_text(text) {
                Ok(()) => json!({ "ok": true, "state": state_json(app, shell) }),
                Err(e) => {
                    visible::log(&format!("recovery screen: couldn't copy the report: {e}"));
                    json!({ "ok": false, "message": "Couldn’t copy it. Open “Details for support” below and copy the text from there.", "state": state_json(app, shell) })
                }
            }
        }
        Action::CloseScreen => {
            close_screen(app);
            json!({ "ok": true, "closing": true })
        }
        Action::Quit => {
            if !test {
                exit_app(app, 0);
            }
            json!({ "ok": true, "closing": !test, "message": "Closing Evani.App…" })
        }
        // Restarts were handled above.
        Action::TryAgain | Action::SafeStart => json!({ "ok": true }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_more_serious_reason_wins_and_held_shift_stays() {
        assert_eq!(Why::merge(None, Why::NoWindow), Why::NoWindow);
        assert_eq!(Why::merge(Some(Why::NoWindow), Why::StartFailed), Why::StartFailed);
        assert_eq!(Why::merge(Some(Why::StartFailed), Why::EngineEnded), Why::StartFailed, "its end follows start-failed: still start-failed");
        assert_eq!(Why::merge(Some(Why::PageNotLoaded), Why::NoWindow), Why::NoWindow);
        assert_eq!(Why::merge(Some(Why::Asked), Why::NoWindow), Why::Asked, "nothing started: the 90 s watch isn't news");
        assert_eq!(Why::merge(Some(Why::Asked), Why::EngineEnded), Why::EngineEnded);
        assert!(Why::NoWindow.may_pass() && Why::PageNotLoaded.may_pass());
        assert!(!Why::StartFailed.may_pass() && !Why::EngineEnded.may_pass() && !Why::Asked.may_pass());
    }

    #[test]
    fn actions_restart_with_the_right_flags_and_never_carry_the_old_ones() {
        let args = a(&["--safe-start", "evani://open", "--recovery", "--reset-window", "--hidden"]);
        assert_eq!(relaunch_args(&args, None), a(&["--hidden"]), "Try again: a normal start");
        assert_eq!(relaunch_args(&args, Some(SAFE_START_ARG)), a(&["--hidden", "--safe-start"]));
        assert_eq!(relaunch_args(&a(&["--smoke-test"]), Some(RESET_WINDOW_ARG)), a(&["--reset-window"]));
        assert_eq!(Action::TryAgain.restart_with(false), Some(None));
        assert_eq!(Action::SafeStart.restart_with(true), Some(Some(SAFE_START_ARG)));
        assert_eq!(Action::ResetWindow.restart_with(false), Some(Some(RESET_WINDOW_ARG)), "no window: the next start centres it");
        assert_eq!(Action::ResetWindow.restart_with(true), None, "a window: moved at once");
        for x in [Action::OpenLogs, Action::CopyReport, Action::CloseScreen, Action::Quit] {
            assert_eq!(x.restart_with(false), None, "{x:?}");
        }
        assert!(reset_asked(&a(&["--reset-window"])) && !reset_asked(&a(&["--safe-start"])));
    }

    #[test]
    fn the_page_and_the_shell_name_the_same_actions() {
        // recoveryView.js's ACTIONS list, in the same order.
        let line = VIEW_JS.lines().find(|l| l.contains("var ACTIONS = [")).expect("ACTIONS in recoveryView.js");
        let keys: Vec<&str> = ACTIONS.iter().map(|x| x.key()).collect();
        let listed: Vec<&str> = line.split('\'').skip(1).step_by(2).collect();
        assert_eq!(listed, keys);
        for k in &keys {
            assert_eq!(Action::parse(k).map(|x| x.key()), Some(*k));
        }
        assert_eq!(Action::parse("delete-settings"), None);
        assert_eq!(Action::parse(""), None);
    }

    #[test]
    fn nothing_on_the_screen_deletes_anything() {
        // The owner's rule: no action deletes, resets or rewrites what you made.
        // This file (but this test) and the page have no way to.
        let me = include_str!("recovery.rs");
        let code = &me[..me.find("#[cfg(test)]").unwrap()];
        for bad in ["remove_file", "remove_dir", "fs::write", "File::create", "rename(", "set_len", "truncate(", "OpenOptions"] {
            let hits: Vec<&str> = code.lines().filter(|l| l.contains(bad) && !l.trim_start().starts_with("//")).collect();
            // The report's own text is cut short in memory, never a file.
            let hits: Vec<&&str> = hits.iter().filter(|l| !l.contains("out.truncate(cut)")).collect();
            assert!(hits.is_empty(), "{bad}: {hits:?}");
        }
        for page in [HTML, PAGE_JS, VIEW_JS] {
            let lower = page.to_lowercase();
            for bad in ["delete", "remove", "erase", "wipe", "reset settings", "clear data"] {
                let hits: Vec<&str> = lower.lines().filter(|l| l.contains(bad) && !l.contains("deletes") && !l.contains("is deleted") && !l.trim_start().starts_with("//")).collect();
                assert!(hits.is_empty(), "{bad}: {hits:?}");
            }
        }
        // Every action, and nothing more.
        assert_eq!(ACTIONS.len(), 7);
    }

    #[test]
    fn test_copies_never_show_it_unless_asked_and_smoke_tests_never() {
        assert_eq!(mode_for(false, false, false, false), Mode::OnScreen);
        assert_eq!(mode_for(false, false, false, true), Mode::OnScreen);
        assert_eq!(mode_for(false, true, false, false), Mode::Off);
        assert_eq!(mode_for(false, true, false, true), Mode::Hidden);
        assert_eq!(mode_for(false, true, true, false), Mode::Off);
        assert_eq!(mode_for(false, true, true, true), Mode::OffScreen);
        assert_eq!(mode_for(false, false, true, true), Mode::OffScreen);
        assert_eq!(mode_for(true, true, true, true), Mode::Off);
    }

    #[test]
    fn shift_asks_only_on_a_persons_start() {
        let none: Vec<String> = vec![];
        let flag = vec![ASK_ARG.to_string()];
        // A person opening it with Shift held: the screen.
        assert!(asked_for(&none, Mode::OnScreen, false, || true));
        assert!(!asked_for(&none, Mode::OnScreen, false, || false));
        // The updater's start or the shell's own relaunch: Shift is ignored (not even read).
        assert!(!asked_for(&none, Mode::OnScreen, true, || panic!("Shift read on an automatic start")));
        // Test copies never read Shift.
        assert!(!asked_for(&none, Mode::Hidden, false, || panic!("Shift read in a test copy")));
        // --recovery always asks.
        assert!(asked_for(&flag, Mode::OnScreen, true, || false));
        assert!(asked_for(&flag, Mode::Off, false, || false));
    }

    #[test]
    fn the_report_says_what_happened_without_your_name() {
        let tail = a(&["[sidecar] Node 24", "Error at C:\\Users\\Jane Doe\\AppData\\Local\\Evani.App\\resources\\app\\out\\main\\chat.js:5633"]);
        let logs = a(&["2026-10-24 10:39:00Z [pid 4] the engine couldn't start: TypeError"]);
        let errs = a(&["[main, unhandled rejection] TypeError: Cannot read properties of undefined (reading 'values')"]);
        let text = report_text(&ReportFacts {
            version: "0.2.11",
            os: "Windows build 19045 (22H2), x86_64",
            when: "2026-10-24 10:39:05Z",
            why: Some(Why::StartFailed),
            safe_start: false,
            error: Some("TypeError: Cannot read properties of undefined (reading 'values')\n    at chatSummaries (c:/users/jane doe/AppData/x.js:1:2)"),
            errors: &[],
            engine_code: Some(1),
            engine_tail: &tail,
            window_log: &logs,
            app_errors: &errs,
            home: Some("C:\\Users\\Jane Doe"),
        });
        for want in ["Version: 0.2.11", "Windows build 19045", "What happened: the app's code stopped with an error while it was loading", "Engine exit code: 1", "Error:", "  | TypeError: Cannot read properties of undefined", "The engine's last lines:", "App errors log (last lines):", "%USERPROFILE%\\AppData\\Local\\Evani.App", "at chatSummaries (%USERPROFILE%/AppData/x.js"] {
            assert!(text.contains(want), "{want}\n{text}");
        }
        assert!(!text.to_lowercase().contains("jane"), "{text}");
        assert_eq!(redact("C:\\\\Users\\\\Jane Doe\\\\x", Some("C:\\Users\\Jane Doe")), "%USERPROFILE%\\\\x", "JSON's doubled backslashes too");
        assert_eq!(redact("no home here", None), "no home here");
        // Kept short, cut on a character boundary.
        let long = a(&["é".repeat(30_000).as_str()]);
        let big = report_text(&ReportFacts { version: "", os: "", when: "", why: None, safe_start: true, error: None, errors: &long, engine_code: None, engine_tail: &[], window_log: &[], app_errors: &[], home: None });
        assert!(big.len() <= REPORT_CAP + 32 && big.ends_with("(cut short)\n") && big.contains("Version: unknown"));
    }

    #[test]
    fn a_log_tail_is_its_last_lines() {
        let d = std::env::temp_dir().join(format!("evani-recovery-tail-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        let f = d.join("x.log");
        let text: String = (1..=100).map(|i| format!("line {i}\n")).collect();
        std::fs::write(&f, text).unwrap();
        assert_eq!(tail_file(&f, 3), a(&["line 98", "line 99", "line 100"]));
        assert!(tail_file(&d.join("missing.log"), 3).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_page_files_are_served_and_nothing_else() {
        for n in ["recovery.html", "recovery.css", "recovery.js", "recoveryView.js", "evaniWordmark.css"] {
            assert!(file(n).is_some(), "{n}");
        }
        for n in ["", "state.json", "../index.html", "recovery.rs", "do/quit"] {
            assert!(file(n).is_none(), "{n}");
        }
        assert!(HTML.contains("connect-src 'self'") && HTML.contains("script-src 'self'"), "its own scripts and requests only");
        let ok: tauri::Url = "http://evanirecovery.localhost/recovery.html".parse().unwrap();
        let other: tauri::Url = "https://example.com/recovery.html".parse().unwrap();
        assert!(is_own(&ok) && !is_own(&other));
    }
}
