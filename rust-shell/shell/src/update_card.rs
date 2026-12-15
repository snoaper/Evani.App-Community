// The small Evani card shown while an update installs: the same card as the
// Electron build's Restart & update (scripts/update-popup/: popup.html,
// popup.css, popupView.js, popup.js), built into this program.
//
// How it runs (DECISIONS.md, "Update card"):
//   1. updater.rs install_on_exit, as the shell ends with an update waiting:
//      start() makes %TEMP%\evani-shell-update-<version>-<pid>-<stamp>\, copies
//      this program to card\evani-update-card.exe there, writes card\state.json
//      (the app's process, whether to reopen it) and starts the copy with
//      --evani-update-popup, outside the app's job. Then the shell shuts down,
//      writes the installer into the same folder, starts it and adds its
//      process to state.json (or what went wrong).
//   2. The copy (main() calls run_if_asked() before anything else) shows the
//      card and watches: the old app closing, the installer running (its own
//      passive window is hidden and its progress bar read), the installer's exit
//      code, the new version's window. It closes by itself: 2.5 s after the
//      new version is up, 45 s after a failure, 75 minutes at the most.
//   3. On its way out it starts a hidden cmd that removes the whole update
//      folder (installer, card copy, its WebView2 folder) once it has ended.
//      The shell also removes such folders left over for 6 hours (sweep()).
//
// The card mode can't be used for anything else: it ignores every other
// argument, runs only from a card\ folder directly inside such an update folder
// in the temp folder, reads nothing but the state.json beside it, serves only
// the five card files, refuses every navigation, has no IPC to the app and never
// starts a program but its own clean-up.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The command-line flag that starts this program as the card (the same flag
/// as the Electron card, scripts/update-popup/main.mjs).
pub const FLAG: &str = "--evani-update-popup";
const FOLDER_PREFIX: &str = "evani-shell-update-";
const CARD_DIR: &str = "card";
const CARD_EXE: &str = "evani-update-card.exe";
const STATE: &str = "state.json";

/// How long a finished card stays (popupView.js CLOSE_AFTER).
pub const CLOSE_AFTER_SUCCESS_MS: u64 = 2_500;
pub const CLOSE_AFTER_FAILED_MS: u64 = 45_000;
/// The longest the card may stay, whatever happens (the Electron card's too).
pub const MAX_MS: u64 = 75 * 60_000;
/// No installer this long after the old app ended: it never started.
const NO_INSTALLER_MS: u64 = 20_000;
/// The new version: how long to wait for it to start, then for its window.
const NEW_APP_START_MS: u64 = 90_000;
const NEW_APP_WINDOW_MS: u64 = 20_000;

/// What the shell and the card share, card\state.json (written whole and
/// renamed into place, so the card never reads half of it).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct State {
    pub version: String,
    pub restart: bool,
    /// The app being updated: its process (0: not given) and its program.
    pub app_pid: u32,
    pub app_start: u64,
    pub app_exe: String,
    pub installer_pid: Option<u32>,
    pub installer_start: Option<u64>,
    /// The installer couldn't be started.
    pub error: Option<String>,
    /// The safety net (Stage 2): the update runs through the updater (shell-updater.mjs, the
    /// "installer" process above), which checks the new version and puts the previous one back
    /// if it fails; this is its progress file (<data>/update/progress.json), which then decides
    /// what the card says. None: the installer ran on its own (an older install's layout).
    #[serde(default)]
    pub progress_file: Option<String>,
    /// Where the "installer" process runs from when it isn't the update folder (the updater's own
    /// copy in <data>/update/runtime/, which outlives the card's clean-up of this folder).
    #[serde(default)]
    pub installer_dir: Option<String>,
}

/// The updater's progress (its progress.json), as far as the card needs it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Progress {
    pub done: bool,
    pub success: bool,
    /// The install was changed (so a failure means the previous version was put back).
    pub changed: bool,
    pub restoring: bool,
    pub title: String,
    pub text: String,
}

impl Progress {
    /// From the updater's progress.json, only when it is this update's (written by `updater_pid`).
    pub fn from_json(v: &Value, updater_pid: Option<u32>) -> Option<Progress> {
        if updater_pid.is_some() && v.get("updaterPid").and_then(Value::as_u64).map(|p| p as u32) != updater_pid {
            return None;
        }
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        Some(Progress {
            done: v.get("done").and_then(Value::as_bool).unwrap_or(false),
            success: v.get("result").and_then(Value::as_str) == Some("success"),
            changed: v.get("changed").and_then(Value::as_bool).unwrap_or(true),
            restoring: s("stage") == "restoring",
            title: s("title"),
            text: s("text"),
        })
    }
}

// ---------------------------------------------------------------------------
// What the card shows: plain logic (tests below).

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Installer {
    NotStarted,
    Running,
    /// Its exit code.
    Ended(u32),
    /// Its process is gone and its exit code can't be read.
    Lost,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum NewApp {
    Absent,
    Running,
    Shown,
}

/// One look at the world, a few times a second.
#[derive(Clone, Debug)]
pub struct Seen {
    pub at_ms: u64,
    pub app_alive: bool,
    /// Something still runs from the install folder (the old app's programs).
    pub leftovers: bool,
    pub installer: Installer,
    /// The installer's own progress bar, 0-100, when it could be read.
    pub percent: Option<f64>,
    pub new_app: NewApp,
    pub error: bool,
    /// The updater's progress, when the update runs through it (State.progress_file).
    pub progress: Option<Progress>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    /// Updated; `opened`: the new version's window is up (or wasn't asked for).
    Updated { opened: bool, restart: bool },
    NotStarted,
    Failed,
    /// The new version didn't pass its checks or start, so the updater put the previous one back
    /// (UPDATE-024: never "updated" when it isn't).
    RolledBack,
}

pub struct Watch {
    restart: bool,
    /// The update runs through the updater (its progress has been seen).
    via_updater: bool,
    app_gone_ms: Option<u64>,
    ended_ms: Option<u64>,
    new_app_ms: Option<u64>,
    pub outcome: Option<(Outcome, u64)>,
}

/// What to draw, and when to close (ms after the start of the watch).
#[derive(Debug, Clone)]
pub struct Shown {
    pub progress: Value,
    pub close_at_ms: Option<u64>,
}

impl Watch {
    pub fn new(restart: bool) -> Watch {
        Watch { restart, via_updater: false, app_gone_ms: None, ended_ms: None, new_app_ms: None, outcome: None }
    }

    pub fn step(&mut self, s: &Seen) -> Shown {
        if self.outcome.is_none() {
            if let Some(o) = self.decide(s) {
                self.outcome = Some((o, s.at_ms));
            }
        }
        if let Some((o, at)) = self.outcome {
            let (progress, after) = finished(o);
            return Shown { progress, close_at_ms: Some(at + after) };
        }
        Shown { progress: working(s, self.restart), close_at_ms: None }
    }

    fn decide(&mut self, s: &Seen) -> Option<Outcome> {
        if s.error {
            return Some(Outcome::NotStarted);
        }
        // Through the updater: its own result decides (it checked the new version, and puts the
        // previous one back when it fails). It ending without one is a failure.
        if self.via_updater || s.progress.is_some() {
            self.via_updater = true;
            if let Some(p) = s.progress.as_ref().filter(|p| p.done) {
                return Some(if p.success {
                    Outcome::Updated { opened: true, restart: self.restart }
                } else if p.changed {
                    Outcome::RolledBack
                } else {
                    Outcome::NotStarted
                });
            }
            return match s.installer {
                Installer::Lost | Installer::Ended(_) => Some(Outcome::Failed),
                _ => None,
            };
        }
        match s.installer {
            Installer::NotStarted => {
                if s.app_alive {
                    return None;
                }
                let gone = *self.app_gone_ms.get_or_insert(s.at_ms);
                (s.at_ms.saturating_sub(gone) >= NO_INSTALLER_MS).then_some(Outcome::NotStarted)
            }
            Installer::Running => None,
            Installer::Lost => Some(Outcome::Failed),
            Installer::Ended(code) if code != 0 => Some(Outcome::Failed),
            Installer::Ended(_) => {
                if !self.restart {
                    return Some(Outcome::Updated { opened: true, restart: false });
                }
                let ended = *self.ended_ms.get_or_insert(s.at_ms);
                match s.new_app {
                    NewApp::Shown => Some(Outcome::Updated { opened: true, restart: true }),
                    NewApp::Running => {
                        let up = *self.new_app_ms.get_or_insert(s.at_ms);
                        // Started, but no window yet: it may be starting to the tray.
                        (s.at_ms.saturating_sub(up) >= NEW_APP_WINDOW_MS).then_some(Outcome::Updated { opened: true, restart: true })
                    }
                    NewApp::Absent => (s.at_ms.saturating_sub(ended) >= NEW_APP_START_MS).then_some(Outcome::Updated { opened: false, restart: true }),
                }
            }
        }
    }
}

/// The progress the card's page reads (scripts/update-popup/progressCore.mjs
/// describes the fields; popupView.js turns them into the card).
fn working(s: &Seen, restart: bool) -> Value {
    // Through the updater: its own words (closing, installing, checking the new version, putting
    // the previous one back).
    if let Some(p) = s.progress.as_ref().filter(|p| !p.title.is_empty()) {
        let stage = if p.restoring { "restoring" } else if matches!(s.installer, Installer::NotStarted) || s.app_alive { "closing" } else { "installing" };
        return json!({ "id": "shell-update", "stage": stage, "title": p.title, "text": p.text, "done": false });
    }
    let (stage, title, text) = match s.installer {
        Installer::NotStarted => ("closing", "Closing Evani.App", "Saving your work and closing it first."),
        Installer::Running if s.app_alive || s.leftovers => ("closing", "Closing Evani.App", "Waiting for its last programs to close."),
        Installer::Running => ("installing", "Installing updates", "Putting the new version in place."),
        _ if restart => ("starting", "Starting Evani.App", "Opening the new version."),
        _ => ("installing", "Installing updates", "Finishing off."),
    };
    let mut p = json!({ "id": "shell-update", "stage": stage, "title": title, "text": text, "done": false });
    if stage == "installing" {
        if let Some(pc) = s.percent {
            // A fixed point: from and to the same, so the bar shows just this.
            let pc = (pc.clamp(0.0, 100.0) * 10.0).round() / 10.0;
            p["pct"] = json!({ "from": pc, "to": pc, "since": "1970-01-01T00:00:00.000Z", "expectedMs": 1 });
        }
    }
    p
}

fn finished(o: Outcome) -> (Value, u64) {
    let (title, text, ok) = match o {
        Outcome::Updated { opened: true, restart: true } => ("Evani.App is updated", "It is open again. Paused work carries on by itself.", true),
        Outcome::Updated { opened: true, restart: false } => ("Evani.App is updated", "Open it again when you are ready.", true),
        Outcome::Updated { opened: false, .. } => ("Evani.App is updated", "If it hasn't opened, start it from the Start menu.", true),
        Outcome::NotStarted => ("The update didn't start", "Nothing was changed. Open Evani.App again: it offers the update again.", false),
        Outcome::Failed => (
            "The update didn't work",
            "The installer stopped before it finished. Open Evani.App again; if it won't open, download it again from evani.app.",
            false,
        ),
        Outcome::RolledBack => (
            "The update didn't work",
            "The new version didn't pass its checks, so your previous version was put back by itself. Evani.App opens as before; a report says what happened.",
            false,
        ),
    };
    let progress = json!({
        "id": "shell-update",
        "stage": if ok { "done" } else { "failed" },
        "title": title,
        "text": text,
        "done": true,
        "result": if ok { "success" } else { "failed" },
    });
    (progress, if ok { CLOSE_AFTER_SUCCESS_MS } else { CLOSE_AFTER_FAILED_MS })
}

// ---------------------------------------------------------------------------
// The helpers left running through the update (the card's "Still running while we update"): the app writes
// keeps-running.json beside the updater's progress.json as the update starts (src/main/update.ts writeKeepsRunning);
// each helper's own record on the helper host says whether it still runs. The same reading as the Electron card's
// (scripts/update-popup/keptCore.mjs readKept); popupView.js keptView draws it.

pub const KEEPS_RUNNING_FILE: &str = "keeps-running.json";
/// Written for this update: no older than this before the card started.
const KEPT_FRESH_MS: u64 = 10 * 60_000;
/// The section's height in CSS px (popupView.js KEPT_BASE / KEPT_ROW / KEPT_MORE, KEPT_ROWS).
const KEPT_BASE: f64 = 48.0;
const KEPT_ROW: f64 = 18.0;
const KEPT_MORE: f64 = 16.0;
const KEPT_ROWS: usize = 3;

/// [{task, project, running}] from the file's contents, or none when it isn't this update's.
pub fn kept_from(file: &Value, started_ms: u64, now_ms: u64, session: impl Fn(&str) -> Option<Value>, alive: impl Fn(u32) -> bool) -> Vec<Value> {
    let Some(list) = file.get("helpers").and_then(Value::as_array) else { return Vec::new() };
    let Some(at) = file.get("at").and_then(Value::as_f64) else { return Vec::new() };
    if at < started_ms.saturating_sub(KEPT_FRESH_MS) as f64 || at > (now_ms + 60_000) as f64 {
        return Vec::new();
    }
    list.iter()
        .take(200)
        .filter(|h| h.is_object())
        .map(|h| {
            let s = |k: &str, max: usize| h.get(k).and_then(Value::as_str).unwrap_or("").trim().chars().take(max).collect::<String>();
            let task = Some(s("task", 200)).filter(|t| !t.is_empty()).unwrap_or_else(|| "A helper".into());
            let running = match h.get("session").and_then(Value::as_str).filter(|p| !p.is_empty()).and_then(&session) {
                None => true,
                Some(r) if r.get("state").and_then(Value::as_str) == Some("exited") => false,
                Some(r) => !r.get("hostPid").and_then(Value::as_u64).is_some_and(|p| p > 0 && !alive(p as u32)),
            };
            json!({ "task": task, "project": s("project", 100), "running": running })
        })
        .collect()
}

/// How much taller the card is for `n` helpers (popupView.js keptView / keptHeight).
pub fn kept_height(n: usize) -> f64 {
    if n == 0 {
        return 0.0;
    }
    let rows = if n <= KEPT_ROWS + 1 { n } else { KEPT_ROWS };
    KEPT_BASE + rows as f64 * KEPT_ROW + if n > rows { KEPT_MORE } else { 0.0 }
}

// ---------------------------------------------------------------------------
// Folders, shared by both sides.

/// Whether `folder` is an update folder this program made: directly in the
/// temp folder, named evani-shell-update-*.
fn is_update_folder(folder: &Path) -> bool {
    let named = folder.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(FOLDER_PREFIX) && n.len() > FOLDER_PREFIX.len());
    let (Some(parent), Ok(temp)) = (folder.parent(), std::fs::canonicalize(std::env::temp_dir())) else { return false };
    let in_temp = std::fs::canonicalize(parent).map(|p| same_path(&p, &temp)).unwrap_or(false);
    named && in_temp
}

fn same_path(a: &Path, b: &Path) -> bool {
    a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
}

/// A path in one spelling (long names, lower case), for comparing.
#[cfg_attr(not(windows), allow(dead_code))]
fn canon_lower(p: &Path) -> Option<String> {
    std::fs::canonicalize(p).ok().map(|c| c.to_string_lossy().to_lowercase())
}

fn write_state(file: &Path, st: &State) -> std::io::Result<()> {
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(st).unwrap_or_default())?;
    std::fs::rename(&tmp, file)
}

fn read_state(file: &Path) -> Option<State> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

// ---------------------------------------------------------------------------
// The shell's side.

/// A new, empty update folder in the temp folder.
pub fn new_folder(version: &str) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let safe: String = version.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')).collect();
    let dir = std::env::temp_dir().join(format!("{FOLDER_PREFIX}{safe}-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

/// The card, started: its state file, for installer_started / installer_failed.
pub struct Card {
    state_file: PathBuf,
    state: State,
}

/// Starts the card for an update into `folder` (from new_folder). None if it
/// couldn't start: the update goes ahead without it.
#[cfg(all(windows, update_card_assets))]
pub fn start(folder: &Path, version: &str, restart: bool) -> Option<Card> {
    let started = (|| -> Result<Card, String> {
        let me = std::env::current_exe().map_err(|e| e.to_string())?;
        let dir = folder.join(CARD_DIR);
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let exe = dir.join(CARD_EXE);
        std::fs::copy(&me, &exe).map_err(|e| format!("{}: {e}", exe.display()))?;
        let pid = std::process::id();
        let state = State {
            version: version.to_string(),
            restart,
            app_pid: pid,
            app_start: procown::platform::start_time(pid).unwrap_or(0),
            app_exe: me.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let state_file = dir.join(STATE);
        write_state(&state_file, &state).map_err(|e| format!("{}: {e}", state_file.display()))?;
        let mut cmd = std::process::Command::new(&exe);
        cmd.arg(FLAG).current_dir(std::env::temp_dir());
        // The app's own WebView2 settings (DevTools port and so on) are never the card's.
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().to_ascii_uppercase().starts_with("WEBVIEW2_") {
                cmd.env_remove(k);
            }
        }
        // Outside the app's job, which ends everything in it when the app ends.
        procown::platform::spawn_outward(&mut cmd).map_err(|e| format!("{}: {e}", exe.display()))?;
        Ok(Card { state_file, state })
    })();
    match started {
        Ok(c) => Some(c),
        Err(e) => {
            eprintln!("[updater] the update card didn't start: {e}");
            None
        }
    }
}

#[cfg(not(all(windows, update_card_assets)))]
pub fn start(_folder: &Path, _version: &str, _restart: bool) -> Option<Card> {
    None
}

impl Card {
    /// `start`: the installer's start time, read from its own handle (so it is
    /// there even if it has already ended).
    pub fn installer_started(&mut self, pid: u32, start: Option<u64>) {
        self.state.installer_pid = Some(pid);
        self.state.installer_start = start;
        let _ = write_state(&self.state_file, &self.state);
    }

    pub fn installer_failed(&mut self, why: &str) {
        self.state.error = Some(why.to_string());
        let _ = write_state(&self.state_file, &self.state);
    }

    /// The update runs through the updater (run from `runs_from`): its progress file decides what
    /// the card says.
    pub fn via_updater(&mut self, progress_file: &Path, runs_from: &Path) {
        self.state.progress_file = Some(progress_file.to_string_lossy().into_owned());
        self.state.installer_dir = Some(runs_from.to_string_lossy().into_owned());
        let _ = write_state(&self.state_file, &self.state);
    }
}

/// Removes update folders left over for 6 hours (a card that was ended before
/// its clean-up, an update whose card couldn't start), in the background.
pub fn sweep_later() {
    let _ = std::thread::Builder::new().name("update-sweep".into()).spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(60));
        let Ok(list) = std::fs::read_dir(std::env::temp_dir()) else { return };
        for e in list.flatten() {
            let path = e.path();
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() > 6 * 3600);
            if old && e.file_type().is_ok_and(|t| t.is_dir()) && is_update_folder(&path) {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    });
}

// ---------------------------------------------------------------------------
// The card's side.

/// main(), first thing: started as the card, this runs it and never returns.
pub fn run_if_asked() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(FLAG)) {
        return;
    }
    // Every other argument is ignored: all the card needs is beside it.
    #[cfg(all(windows, update_card_assets))]
    card::run();
    std::process::exit(0);
}

#[cfg(all(windows, update_card_assets))]
mod card {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use tauri::http::{Response, StatusCode};
    use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
    use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    const SCHEME: &str = "evaniupdate";
    const LABEL: &str = "evani-update-card";
    const TICK: Duration = Duration::from_millis(200);
    const OFF_SCREEN: f64 = -20_000.0;

    const HTML: &str = include_str!("../../../scripts/update-popup/popup.html");
    const CSS: &str = include_str!("../../../scripts/update-popup/popup.css");
    const VIEW_JS: &str = include_str!("../../../scripts/update-popup/popupView.js");
    const PAGE_JS: &str = include_str!("../../../scripts/update-popup/popup.js");
    const WORDMARK_CSS: &str = include_str!("../../../src/renderer/src/evaniWordmark.css");

    /// The installer's process, once known (the window hook reads it).
    static INSTALLER_PID: AtomicU32 = AtomicU32::new(0);
    /// The card is on screen: only then is the installer's own window hidden.
    static CARD_SHOWN: AtomicBool = AtomicBool::new(false);
    static HIDE_ASKED: AtomicBool = AtomicBool::new(false);
    static LOG: Mutex<Option<PathBuf>> = Mutex::new(None);

    /// Test runs only (the Sandbox update test): EVANI_UPDATE_CARD_LOG names a
    /// file to add a line to at each step.
    fn log(line: &str) {
        let Some(file) = LOG.lock().unwrap().clone() else { return };
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(file).and_then(|mut f| {
            use std::io::Write;
            writeln!(f, "{stamp} [card {}] {line}", std::process::id())
        });
    }

    pub fn run() {
        *LOG.lock().unwrap() = std::env::var_os("EVANI_UPDATE_CARD_LOG").map(PathBuf::from).filter(|p| p.is_absolute());
        let Ok(me) = std::env::current_exe() else { return };
        let Some(dir) = me.parent().map(Path::to_path_buf) else { return };
        let Some(folder) = dir.parent().map(Path::to_path_buf) else { return };
        if dir.file_name().and_then(|n| n.to_str()) != Some(CARD_DIR) || !is_update_folder(&folder) {
            log("not in an update folder: nothing shown");
            return;
        }
        let Some(state) = read_state(&dir.join(STATE)) else {
            log("no state file: nothing shown");
            cleanup(&folder);
            return;
        };
        log(&format!("started for {} (restart {}), dark {}, reduce motion {}", state.version, state.restart, crate::offscreen::os_dark(), reduce_motion()));
        // The app's WEBVIEW2_* settings were left behind on purpose: find the runtime again
        // (webview_runtime.rs); without one there's no card, never Tauri's error box.
        if crate::webview_runtime::resolve().is_none() {
            log("no WebView2: nothing shown");
            cleanup(&folder);
            return;
        }
        // Whatever happens, never left behind.
        {
            let folder = folder.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(MAX_MS + 10_000));
                log("the longest it may stay: ended");
                cleanup(&folder);
                std::process::exit(0);
            });
        }
        std::thread::spawn(hide_installer_window_hook);

        let loaded = Arc::new(AtomicBool::new(false));
        let query = if reduce_motion() { "?reduce=1" } else { "" };
        let url: tauri::Url = format!("http://{SCHEME}.localhost/popup.html{query}").parse().unwrap();
        let app = tauri::Builder::default()
            .register_uri_scheme_protocol(SCHEME, |_ctx, req| serve(req.uri().path()))
            .setup({
                let (loaded, dir) = (loaded.clone(), dir.clone());
                move |app| {
                    let l = loaded.clone();
                    let w = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::CustomProtocol(url))
                        .title("Updating Evani.App")
                        .inner_size(392.0, 196.0)
                        // Made the usual way (shown, so the window's own setup
                        // for no frame and see-through runs), but off every
                        // screen until its first state is drawn (show_inactive);
                        // never activated, not even when the window under it closes.
                        .position(OFF_SCREEN, OFF_SCREEN)
                        .visible(true)
                        .focused(false)
                        .focusable(false)
                        .decorations(false)
                        .transparent(true)
                        .shadow(false)
                        .resizable(false)
                        .maximizable(false)
                        .always_on_top(false)
                        .skip_taskbar(true)
                        .data_directory(dir.join("wv2"))
                        // Tauri's defaults, and keep drawing while off-screen (the wordmark's drop-in).
                        .additional_browser_args(
                            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding",
                        )
                        .devtools(false)
                        .initialization_script(INIT_JS)
                        .on_navigation(|u| {
                            let own = u.host_str() == Some(&format!("{SCHEME}.localhost"));
                            if own && u.path() == "/__hide" {
                                HIDE_ASKED.store(true, Ordering::SeqCst);
                            }
                            own && u.path() == "/popup.html"
                        })
                        .on_page_load(move |_w, p| {
                            if p.event() == tauri::webview::PageLoadEvent::Finished {
                                l.store(true, Ordering::SeqCst);
                            }
                        })
                        .build()?;
                    // Closing it (Alt+F4) only hides it: the update carries on, and so does the watch.
                    w.on_window_event(|e| {
                        if let WindowEvent::CloseRequested { api, .. } = e {
                            api.prevent_close();
                            HIDE_ASKED.store(true, Ordering::SeqCst);
                        }
                    });
                    Ok(())
                }
            })
            .build(crate::context());
        let app = match app {
            Ok(a) => a,
            Err(e) => {
                log(&format!("couldn't start: {e}"));
                cleanup(&folder);
                return;
            }
        };
        let handle = app.handle().clone();
        {
            let (folder, dir) = (folder.clone(), dir.clone());
            std::thread::spawn(move || watch(handle, state, dir, folder, loaded));
        }
        app.run(move |_app, event| {
            if let RunEvent::Exit = event {
                cleanup(&folder);
            }
        });
    }

    /// The page's close button hides the card (popup.js calls window.close()).
    const INIT_JS: &str = r#"(function () {
  try { window.close = function () { location.href = 'http://evaniupdate.localhost/__hide' } } catch (e) {}
  document.addEventListener('contextmenu', function (e) { e.preventDefault() })
})()"#;

    fn serve(path: &str) -> Response<std::borrow::Cow<'static, [u8]>> {
        let name = path.rsplit('/').next().unwrap_or("");
        let (body, kind) = match name {
            "popup.html" => (HTML, "text/html; charset=utf-8"),
            "popup.css" => (CSS, "text/css; charset=utf-8"),
            "evaniWordmark.css" => (WORDMARK_CSS, "text/css; charset=utf-8"),
            "popupView.js" => (VIEW_JS, "text/javascript; charset=utf-8"),
            "popup.js" => (PAGE_JS, "text/javascript; charset=utf-8"),
            _ => return Response::builder().status(StatusCode::NOT_FOUND).body(std::borrow::Cow::Borrowed(&b""[..])).unwrap(),
        };
        Response::builder().status(StatusCode::OK).header("content-type", kind).header("cache-control", "no-store").body(std::borrow::Cow::Borrowed(body.as_bytes())).unwrap()
    }

    fn reduce_motion() -> bool {
        let mut on: i32 = 1;
        let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &mut on as *mut i32 as *mut _, 0) } != 0;
        ok && on == 0
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
    }

    struct InstallerProc {
        handle: Option<procown::win::Handle>,
        lost: bool,
    }

    fn watch(app: tauri::AppHandle, state: State, dir: PathBuf, folder: PathBuf, loaded: Arc<AtomicBool>) {
        let t0 = Instant::now();
        let ms = || t0.elapsed().as_millis() as u64;
        let mut w = Watch::new(state.restart);
        let install_dir = Path::new(&state.app_exe).parent().map(|p| p.to_string_lossy().to_lowercase() + "\\");
        let folder_c = canon_lower(&folder).map(|f| f + "\\");
        let mut installer: Option<InstallerProc> = None;
        let mut installer_started_ft = 0u64;
        let mut shown_at: Option<u64> = None;
        let mut hidden = false;
        let mut last = (String::new(), String::new());
        let started = now_ms();
        let mut kept: Vec<Value> = Vec::new();
        let mut kept_at: Option<Instant> = None;
        let mut extra = 0.0f64;
        loop {
            std::thread::sleep(TICK);
            let st = read_state(&dir.join(STATE)).unwrap_or_else(|| state.clone());
            // The installer: opened once, and only if it is the one in this folder.
            if installer.is_none() {
                if let (Some(pid), Some(start)) = (st.installer_pid, st.installer_start) {
                    let h = procown::win::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE);
                    let same = h.as_ref().is_some_and(|h| procown::win::creation_time(h.raw()) == Some(start));
                    // It runs from this update folder (the installer), or from the updater's own copy.
                    let from = st.installer_dir.as_ref().and_then(|d| canon_lower(Path::new(d))).map(|d| d + "\\").or_else(|| folder_c.clone());
                    let ours = procown::win::image_path(pid).and_then(|p| canon_lower(Path::new(&p))).zip(from.as_ref()).is_some_and(|(p, f)| p.starts_with(f.as_str()));
                    let lost = !(same && ours);
                    if !lost {
                        INSTALLER_PID.store(pid, Ordering::SeqCst);
                        installer_started_ft = start;
                    }
                    log(&format!("installer {pid}: {}", if lost { "not found" } else { "running" }));
                    installer = Some(InstallerProc { handle: if lost { None } else { h }, lost });
                }
            }
            let inst = match &installer {
                None => Installer::NotStarted,
                Some(p) if p.lost => Installer::Lost,
                Some(p) => {
                    let h = p.handle.as_ref().unwrap();
                    if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
                        let mut code = 0u32;
                        if unsafe { GetExitCodeProcess(h.raw(), &mut code) } != 0 { Installer::Ended(code) } else { Installer::Lost }
                    } else {
                        Installer::Running
                    }
                }
            };
            let app_alive = st.app_pid != 0 && procown::platform::alive(st.app_pid, st.app_start);
            let procs = if matches!(inst, Installer::Running) || matches!(inst, Installer::Ended(0)) { processes() } else { Vec::new() };
            let leftovers = matches!(inst, Installer::Running)
                && install_dir.as_ref().is_some_and(|d| procs.iter().any(|(_, path, _)| path.starts_with(d.as_str())));
            let mut percent = None;
            if matches!(inst, Installer::Running) {
                let (pc, windows) = installer_windows(INSTALLER_PID.load(Ordering::SeqCst));
                percent = pc;
                if CARD_SHOWN.load(Ordering::SeqCst) {
                    for h in windows {
                        hide_if_installer_window(h as HWND, "a look");
                    }
                }
            }
            let mut new_app = NewApp::Absent;
            if matches!(inst, Installer::Ended(0)) && st.restart {
                let exe = st.app_exe.to_lowercase();
                for (pid, path, created) in &procs {
                    if *path == exe && *created > installer_started_ft {
                        new_app = new_app.max(if has_visible_window(*pid) { NewApp::Shown } else { NewApp::Running });
                    }
                }
            }
            // Through the updater: its progress file, only once it is this update's.
            let progress = st
                .progress_file
                .as_ref()
                .and_then(|f| std::fs::read(f).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| Progress::from_json(&v, st.installer_pid));
            let seen = Seen { at_ms: ms(), app_alive, leftovers, installer: inst, percent, new_app, error: st.error.is_some(), progress };
            let shown = w.step(&seen);
            let title = shown.progress["title"].as_str().unwrap_or("").to_string();
            let stage = shown.progress["stage"].as_str().unwrap_or("").to_string();
            if (stage.clone(), title.clone()) != last {
                log(&format!("stage {stage}: {title}{}", st.error.as_deref().map(|e| format!(" ({e})")).unwrap_or_default()));
                last = (stage, title);
            }
            // The helpers left running, read once a second (beside the updater's progress file).
            if kept_at.map_or(true, |t| t.elapsed() >= Duration::from_secs(1)) {
                kept_at = Some(Instant::now());
                let read = |p: &str| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
                kept = st
                    .progress_file
                    .as_ref()
                    .map(|f| Path::new(f).with_file_name(KEEPS_RUNNING_FILE))
                    .and_then(|f| read(&f.to_string_lossy()))
                    .map(|v| kept_from(&v, started, now_ms(), &read, pid_alive))
                    .unwrap_or_default();
            }
            if loaded.load(Ordering::SeqCst) {
                if let Some(win) = app.get_webview_window(LABEL) {
                    // Taller (or back) for the helpers' section, its bottom right corner kept where it was.
                    let want = kept_height(kept.len());
                    if want != extra {
                        extra = want;
                        let _ = win.set_size(tauri::LogicalSize::new(392.0, 196.0 + extra));
                        if shown_at.is_some() && !hidden {
                            show_inactive(&win);
                        }
                    }
                    let js = format!("window.evaniUpdate({})", json!({ "progress": shown.progress, "host": { "now": now_ms(), "updaterAlive": true, "kept": kept } }));
                    let _ = win.eval(js);
                    if shown_at.is_none() && !HIDE_ASKED.load(Ordering::SeqCst) {
                        // The first state is drawn by the next frame; then shown, without the focus.
                        std::thread::sleep(Duration::from_millis(120));
                        show_inactive(&win);
                        shown_at = Some(ms());
                        CARD_SHOWN.store(true, Ordering::SeqCst);
                        log("shown");
                    }
                }
            }
            if HIDE_ASKED.load(Ordering::SeqCst) && !hidden {
                hidden = true;
                if let Some(win) = app.get_webview_window(LABEL) {
                    let _ = win.hide();
                }
                log("hidden by the user (the update carries on)");
            }
            // Done: close when its time is up, at once if nobody can see it.
            if let Some(close_at) = shown.close_at_ms {
                if hidden || shown_at.is_none() || ms() >= close_at {
                    log(&format!("closing: {}", if hidden || shown_at.is_none() { "finished while hidden".to_string() } else { format!("{} ms after the end", ms() - w.outcome.map(|o| o.1).unwrap_or(0)) }));
                    break;
                }
            }
            if ms() > MAX_MS {
                log("closing: the longest it may stay");
                break;
            }
        }
        app.exit(0);
        // Never left behind, even if something holds the exit up.
        std::thread::sleep(Duration::from_secs(5));
        cleanup(&folder);
        std::process::exit(0);
    }

    /// A process still running (any start time: the helper host's record names only its id).
    fn pid_alive(pid: u32) -> bool {
        let Some(h) = procown::win::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE) else { return false };
        unsafe { WaitForSingleObject(h.raw(), 0) != WAIT_OBJECT_0 }
    }

    fn show_inactive(win: &tauri::WebviewWindow) {
        let Ok(h) = win.hwnd() else { return };
        let hwnd = h.0 as HWND;
        unsafe {
            // Bottom right of the main screen's work area (the Electron card's
            // place), in physical pixels, above other windows but never
            // always-on-top, without the focus. Twice: arriving on a screen with
            // another scale resizes it.
            for _ in 0..2 {
                let mut area: RECT = std::mem::zeroed();
                let mut r: RECT = std::mem::zeroed();
                if SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut area as *mut RECT as *mut _, 0) == 0 || GetWindowRect(hwnd, &mut r) == 0 {
                    return;
                }
                let margin = (12.0 * win.scale_factor().unwrap_or(1.0)) as i32;
                let (w, h) = (r.right - r.left, r.bottom - r.top);
                SetWindowPos(hwnd, HWND_TOP, area.right - w - margin, area.bottom - h - margin, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
        }
    }

    /// Every process: (id, its program in lower case, start time).
    fn processes() -> Vec<(u32, String, u64)> {
        let mut out = Vec::new();
        let Some(snap) = procown::win::Handle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return out };
        let mut e: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = unsafe { Process32FirstW(snap.raw(), &mut e) } != 0;
        while more {
            let pid = e.th32ProcessID;
            if pid > 4 {
                if let Some(h) = procown::win::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION) {
                    if let Some(path) = procown::win::image_path(pid) {
                        out.push((pid, path.to_lowercase(), procown::win::creation_time(h.raw()).unwrap_or(0)));
                    }
                }
            }
            more = unsafe { Process32NextW(snap.raw(), &mut e) } != 0;
        }
        out
    }

    fn window_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(h, &mut pid) };
        pid
    }

    fn top_level_windows(pid: u32) -> Vec<isize> {
        unsafe extern "system" fn each(h: HWND, l: LPARAM) -> i32 {
            let found = &mut *(l as *mut (u32, Vec<isize>));
            if window_pid(h) == found.0 {
                found.1.push(h as isize);
            }
            1
        }
        let mut found: (u32, Vec<isize>) = (pid, Vec::new());
        unsafe { EnumWindows(Some(each), &mut found as *mut _ as LPARAM) };
        found.1
    }

    fn has_visible_window(pid: u32) -> bool {
        top_level_windows(pid).into_iter().any(|h| unsafe { IsWindowVisible(h as HWND) != 0 && GetWindow(h as HWND, GW_OWNER).is_null() })
    }

    fn class_of(h: HWND) -> String {
        let mut buf = [0u16; 64];
        let n = unsafe { GetClassNameW(h, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    fn progress_bars(top: HWND) -> Vec<isize> {
        unsafe extern "system" fn each(h: HWND, l: LPARAM) -> i32 {
            let found = &mut *(l as *mut Vec<isize>);
            if class_of(h).eq_ignore_ascii_case("msctls_progress32") {
                found.push(h as isize);
            }
            1
        }
        let mut found: Vec<isize> = Vec::new();
        unsafe { EnumChildWindows(top, Some(each), &mut found as *mut _ as LPARAM) };
        found
    }

    fn send(h: HWND, msg: u32, wparam: usize) -> Option<usize> {
        let mut out = 0usize;
        let ok = unsafe { SendMessageTimeoutW(h, msg, wparam, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 300, &mut out) };
        (ok != 0).then_some(out)
    }

    const PBM_GETRANGE: u32 = WM_USER + 7;
    const PBM_GETPOS: u32 = WM_USER + 8;

    /// The installer's progress (0-100) from its own window's bar, and its
    /// top-level windows that have one (the passive window: never a question box).
    fn installer_windows(pid: u32) -> (Option<f64>, Vec<isize>) {
        if pid == 0 {
            return (None, Vec::new());
        }
        let mut percent = None;
        let mut with_bar = Vec::new();
        for top in top_level_windows(pid) {
            let bars = progress_bars(top as HWND);
            if bars.is_empty() {
                continue;
            }
            with_bar.push(top);
            for b in bars {
                let (Some(high), Some(pos)) = (send(b as HWND, PBM_GETRANGE, 0), send(b as HWND, PBM_GETPOS, 0)) else { continue };
                if high > 0 {
                    percent = Some((pos as f64 * 100.0 / high as f64).clamp(0.0, 100.0));
                }
            }
        }
        (percent, with_bar)
    }

    /// The installer's passive window (the one with the progress bar) is hidden
    /// while the card shows the same thing. Any other window of it (a question
    /// box) stays.
    fn hide_if_installer_window(h: HWND, by: &str) {
        let pid = INSTALLER_PID.load(Ordering::SeqCst);
        if pid == 0 || window_pid(h) != pid || !CARD_SHOWN.load(Ordering::SeqCst) {
            return;
        }
        unsafe {
            if GetAncestor(h, GA_ROOT) == h && IsWindowVisible(h) != 0 && !progress_bars(h).is_empty() {
                // Hidden, and moved off every screen: if the installer shows it
                // again (as it finishes), it shows nowhere until it is hidden again.
                SetWindowPos(h, std::ptr::null_mut(), -32_000, -32_000, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW);
                ShowWindow(h, SW_HIDE);
                log(&format!("hid the installer's own window ({by})"));
            }
        }
    }

    /// Hides the installer's window the moment it shows (a window hook), so it
    /// doesn't flash up before the next look.
    fn hide_installer_window_hook() {
        unsafe extern "system" fn on_show(_hook: HWINEVENTHOOK, _event: u32, h: HWND, object: i32, child: i32, _thread: u32, _time: u32) {
            if object == OBJID_WINDOW && child == CHILDID_SELF as i32 && !h.is_null() {
                hide_if_installer_window(h, "the moment it showed");
            }
        }
        unsafe {
            let hook = SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, std::ptr::null_mut(), Some(on_show), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
            log(if hook.is_null() { "window hook: couldn't be set" } else { "window hook: on" });
            if hook.is_null() {
                return;
            }
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    /// Removes the update folder once this process (and its WebView2) has
    /// ended: a hidden cmd that tries for about a minute.
    pub(super) fn cleanup(folder: &Path) {
        static ONCE: AtomicBool = AtomicBool::new(false);
        if ONCE.swap(true, Ordering::SeqCst) || !is_update_folder(folder) {
            return;
        }
        let f = folder.to_string_lossy();
        if f.contains(['"', '%', '^', '!']) {
            return; // sweep() takes it later
        }
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = format!("/d /q /s /c \"for /l %i in (1,1,60) do @(ping -n 2 127.0.0.1 >nul & rd /s /q \"{f}\" 2>nul & if not exist \"{f}\" exit 0)\"");
        let sys = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let r = std::process::Command::new(sys.join("System32").join("cmd.exe")).raw_arg(script).current_dir(std::env::temp_dir()).creation_flags(CREATE_NO_WINDOW).spawn();
        log(&format!("clean-up {}", if r.is_ok() { "started" } else { "couldn't start" }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(at_ms: u64) -> Seen {
        Seen { at_ms, app_alive: false, leftovers: false, installer: Installer::NotStarted, percent: None, new_app: NewApp::Absent, error: false, progress: None }
    }

    fn progress(done: bool, success: bool, changed: bool, title: &str) -> Option<Progress> {
        Some(Progress { done, success, changed, restoring: title.contains("previous"), title: title.into(), text: "…".into() })
    }

    // UPDATE-024: through the updater, the card says what really happened.
    #[test]
    fn through_the_updater_a_new_version_that_fails_its_checks_reads_went_back_never_updated() {
        let mut w = Watch::new(true);
        let s = w.step(&Seen { installer: Installer::Running, progress: progress(false, false, false, "Checking the new version"), ..seen(1_000) });
        assert_eq!(s.progress["title"], "Checking the new version");
        let s = w.step(&Seen { installer: Installer::Running, progress: progress(false, false, true, "Putting the previous version back"), ..seen(40_000) });
        assert_eq!(s.progress["stage"], "restoring");
        // The previous version's own window coming up must not read as "updated".
        let s = w.step(&Seen { installer: Installer::Running, new_app: NewApp::Shown, progress: progress(true, false, true, ""), ..seen(60_000) });
        assert_eq!(s.progress["result"], "failed");
        assert!(s.progress["text"].as_str().unwrap().contains("previous version was put back"));
        assert_eq!(w.outcome.map(|o| o.0), Some(Outcome::RolledBack));
    }

    #[test]
    fn through_the_updater_success_is_the_updaters_success() {
        let mut w = Watch::new(true);
        w.step(&Seen { installer: Installer::Running, progress: progress(false, false, false, "Installing updates"), ..seen(0) });
        // The updater's healthy start, not just a window, says "updated".
        let s = w.step(&Seen { installer: Installer::Running, progress: progress(true, true, true, ""), ..seen(30_000) });
        assert_eq!(s.progress["result"], "success");
        assert_eq!(w.outcome.map(|o| o.0), Some(Outcome::Updated { opened: true, restart: true }));
    }

    #[test]
    fn through_the_updater_it_ending_without_a_result_is_a_failure_and_stale_progress_is_ignored() {
        let mut w = Watch::new(true);
        w.step(&Seen { installer: Installer::Running, progress: progress(false, false, false, "Closing Evani.App"), ..seen(0) });
        w.step(&Seen { installer: Installer::Ended(70), progress: None, ..seen(5_000) });
        assert_eq!(w.outcome.map(|o| o.0), Some(Outcome::Failed));
        // A progress file from another run (another updater pid) is not this update's.
        let v = serde_json::json!({ "updaterPid": 1, "done": true, "result": "success" });
        assert!(Progress::from_json(&v, Some(2)).is_none());
        assert!(Progress::from_json(&v, Some(1)).unwrap().success);
        let n = serde_json::json!({ "updaterPid": 7, "done": true, "result": "failed", "changed": false });
        let mut w = Watch::new(true);
        w.step(&Seen { installer: Installer::Running, progress: Progress::from_json(&n, Some(7)), ..seen(0) });
        assert_eq!(w.outcome.map(|o| o.0), Some(Outcome::NotStarted), "nothing changed: the update didn't start");
    }

    #[test]
    fn closing_then_installing_with_the_installers_own_bar_then_starting_then_updated() {
        let mut w = Watch::new(true);
        let s = w.step(&Seen { app_alive: true, ..seen(0) });
        assert_eq!(s.progress["title"], "Closing Evani.App");
        assert!(s.progress.get("pct").is_none(), "the moving bar while closing");
        // The installer runs while the old app's programs are still closing.
        let s = w.step(&Seen { installer: Installer::Running, leftovers: true, percent: Some(1.0), ..seen(4_000) });
        assert_eq!(s.progress["stage"], "closing");
        let s = w.step(&Seen { installer: Installer::Running, percent: Some(42.25), ..seen(9_000) });
        assert_eq!(s.progress["title"], "Installing updates");
        assert_eq!(s.progress["pct"]["from"], 42.3);
        assert_eq!(s.progress["pct"]["to"], 42.3);
        // No bar to read: the moving bar.
        let s = w.step(&Seen { installer: Installer::Running, ..seen(9_500) });
        assert!(s.progress.get("pct").is_none());
        let s = w.step(&Seen { installer: Installer::Ended(0), ..seen(30_000) });
        assert_eq!(s.progress["title"], "Starting Evani.App");
        assert_eq!(s.close_at_ms, None);
        let s = w.step(&Seen { installer: Installer::Ended(0), new_app: NewApp::Running, ..seen(33_000) });
        assert_eq!(s.close_at_ms, None, "waits for its window");
        let s = w.step(&Seen { installer: Installer::Ended(0), new_app: NewApp::Shown, ..seen(35_000) });
        assert_eq!(s.progress["result"], "success");
        assert_eq!(s.close_at_ms, Some(35_000 + CLOSE_AFTER_SUCCESS_MS));
        // Settled: later looks don't change it.
        let s = w.step(&Seen { installer: Installer::Ended(0), new_app: NewApp::Absent, ..seen(36_000) });
        assert_eq!(s.close_at_ms, Some(35_000 + CLOSE_AFTER_SUCCESS_MS));
    }

    #[test]
    fn a_failed_or_vanished_installer_says_so_and_closes_later() {
        for inst in [Installer::Ended(1), Installer::Ended(2), Installer::Lost] {
            let mut w = Watch::new(true);
            let s = w.step(&Seen { installer: inst, ..seen(5_000) });
            assert_eq!(s.progress["result"], "failed", "{inst:?}");
            assert_eq!(s.progress["done"], true);
            assert_eq!(s.progress["title"], "The update didn't work");
            assert_eq!(s.close_at_ms, Some(5_000 + CLOSE_AFTER_FAILED_MS));
        }
    }

    #[test]
    fn an_installer_that_never_starts_is_a_failure_after_a_while() {
        let mut w = Watch::new(true);
        assert!(w.step(&seen(1_000)).close_at_ms.is_none());
        assert!(w.step(&seen(1_000 + NO_INSTALLER_MS - 1)).close_at_ms.is_none());
        let s = w.step(&seen(1_000 + NO_INSTALLER_MS));
        assert_eq!(s.progress["title"], "The update didn't start");
        // And at once when the shell says it couldn't start it.
        let mut w = Watch::new(true);
        let s = w.step(&Seen { app_alive: true, error: true, ..seen(500) });
        assert_eq!(s.progress["result"], "failed");
        assert_eq!(s.close_at_ms, Some(500 + CLOSE_AFTER_FAILED_MS));
    }

    #[test]
    fn without_a_restart_it_is_done_when_the_installer_is() {
        let mut w = Watch::new(false);
        let s = w.step(&Seen { installer: Installer::Ended(0), ..seen(10_000) });
        assert_eq!(s.progress["result"], "success");
        assert_eq!(s.progress["text"], "Open it again when you are ready.");
    }

    #[test]
    fn a_new_version_that_never_opens_still_ends_the_card() {
        let mut w = Watch::new(true);
        w.step(&Seen { installer: Installer::Ended(0), ..seen(1_000) });
        assert!(w.step(&Seen { installer: Installer::Ended(0), ..seen(1_000 + NEW_APP_START_MS - 1) }).close_at_ms.is_none());
        let s = w.step(&Seen { installer: Installer::Ended(0), ..seen(1_000 + NEW_APP_START_MS) });
        assert_eq!(s.progress["result"], "success");
        assert!(s.progress["text"].as_str().unwrap().contains("Start menu"));
        // Started but no window (to the tray): done after a while too.
        let mut w = Watch::new(true);
        w.step(&Seen { installer: Installer::Ended(0), new_app: NewApp::Running, ..seen(0) });
        assert!(w.step(&Seen { installer: Installer::Ended(0), new_app: NewApp::Running, ..seen(NEW_APP_WINDOW_MS) }).close_at_ms.is_some());
    }

    #[test]
    fn only_update_folders_in_the_temp_folder_count() {
        let temp = std::env::temp_dir();
        let good = temp.join(format!("{FOLDER_PREFIX}test-{}", std::process::id()));
        std::fs::create_dir_all(&good).unwrap();
        assert!(is_update_folder(&good));
        assert!(!is_update_folder(&temp.join(FOLDER_PREFIX.trim_end_matches('-'))));
        assert!(!is_update_folder(&temp.join("evani-update-check-x")));
        let nested = good.join(format!("{FOLDER_PREFIX}inner"));
        std::fs::create_dir_all(&nested).unwrap();
        assert!(!is_update_folder(&nested), "not directly in the temp folder");
        std::fs::remove_dir_all(&good).unwrap();
    }

    #[test]
    fn the_helpers_left_running_are_read_as_the_electron_card_reads_them() {
        let file = serde_json::json!({ "at": 1_000_000u64, "helpers": [
            { "task": "Ocean pass 2", "project": "Evani.Dev", "session": "a" },
            { "task": "  ", "project": "Shop", "session": "b" },
            { "task": "Notes", "project": "Notes", "session": "c" },
            { "task": "No record", "project": "X" }
        ] });
        let session = |p: &str| match p {
            "a" => Some(serde_json::json!({ "state": "running", "hostPid": 10 })),
            "b" => Some(serde_json::json!({ "state": "exited", "hostPid": 10 })),
            "c" => Some(serde_json::json!({ "state": "running", "hostPid": 11 })),
            _ => None,
        };
        let alive = |pid: u32| pid == 10;
        let got = kept_from(&file, 1_000_500, 1_001_000, session, alive);
        let running: Vec<bool> = got.iter().map(|k| k["running"].as_bool().unwrap()).collect();
        assert_eq!(running, vec![true, false, false, true], "ended, or its minder gone, is not running; no record counts as running");
        assert_eq!(got[1]["task"], "A helper");
        assert_eq!(got[0]["project"], "Evani.Dev");
        // An older update's list (written long before this card started) is never shown.
        assert!(kept_from(&file, 1_000_000 + KEPT_FRESH_MS + 1, 1_000_000 + KEPT_FRESH_MS + 2, |_: &str| None, |_| true).is_empty());
        assert!(kept_from(&serde_json::json!({}), 0, 0, |_: &str| None, |_| true).is_empty());
    }

    #[test]
    fn the_card_grows_by_the_sections_height() {
        assert_eq!(kept_height(0), 0.0);
        assert_eq!(kept_height(1), 66.0);
        assert_eq!(kept_height(4), 48.0 + 4.0 * 18.0, "four fit without a +1 more line");
        assert_eq!(kept_height(5), 48.0 + 3.0 * 18.0 + 16.0);
    }

    #[test]
    fn the_state_file_round_trips() {
        let dir = std::env::temp_dir().join(format!("evani-card-state-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(STATE);
        let st = State { version: "0.1.1".into(), restart: true, app_pid: 7, app_start: 9, app_exe: "C:\\x\\evani-shell.exe".into(), installer_pid: Some(3), installer_start: Some(4), error: None, progress_file: Some("C:\\d\\update\\progress.json".into()), installer_dir: None };
        write_state(&f, &st).unwrap();
        let back = read_state(&f).unwrap();
        assert_eq!((back.installer_pid, back.app_exe.as_str(), back.restart), (Some(3), "C:\\x\\evani-shell.exe", true));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
