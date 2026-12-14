// WebView2's folder has to be free before this run makes its environment on it.
//
// A closed Evani.App's WebView2 browser stays a while after the app has gone (measured 24-111 s, and on
// 13 Nov 2026 over 7 minutes), and holds <profile>/WebView2/EBWebView/lockfile for the first part of that.
// An environment made while it does belongs to a browser that couldn't take the folder: the environment
// itself looks fine, and making the page later fails with 0x800700AA, "The requested resource is in use",
// and the app ends (exit code 2, no window). So reopening soon after closing did nothing, and on 2 Nov and
// 13 Nov 2026 an update rolled back, its rollback start failing the same way.
//
// Why it stays (13 Nov 2026, a hidden test copy, .evani/tmp/wv-lock): the app job (procown) ends WebView2
// with the shell, at once, but the processes then take tens of seconds to minutes to finish ending: their
// threads wait in Windows for I/O to finish, with their handles (the lock among them) still open. Ending
// them again does nothing ("There is no running instance of the task"). So the cure is at the other end:
// on quit the shell closes its WebView2 itself and lets its browser exit cleanly first (release_on_quit,
// wv2.rs), and nothing is torn down mid-write. What is left here is for a run that couldn't (a crash, End
// task): wait for the lock; end only true leftovers, WebView2 processes on this folder whose app has gone
// (orphans, by pid; never a live Evani.App's, Edge or another app's WebView2, which use other folders);
// and if the page still can't be made, router.rs retries it a few times (retry_page) and then says plainly
// what holds the folder.
//
// One Evani.App per data folder is already settled by now (appsys::single_instance), so a live app on this
// folder never gets here. The updater waits too (shellInstall.mjs waitForWebviewFolder).
// tests/webviewFolderBusy.test.mjs keeps the limits in order; on a real copy: rust-shell/scripts/webview-busy-check.mjs.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Past this the start goes ahead (router.rs retries the page), and says what holds the folder. Well below
/// the smoke test's backstop (main.rs SMOKE_BACKSTOP); a test copy's own folder is free at once.
pub const WAIT: Duration = Duration::from_secs(120);
const POLL: Duration = Duration::from_millis(250);
/// How often a held folder's processes are looked at for leftovers to end.
const SWEEP: Duration = Duration::from_secs(5);

fn lock_file(profile: &Path) -> PathBuf {
    profile.join("WebView2").join("EBWebView").join("lockfile")
}

/// The folder WebView2's processes name in --user-data-dir (WebView2 adds EBWebView), lower case.
pub fn browser_folder(profile: &Path) -> String {
    norm(&profile.join("WebView2").join("EBWebView").to_string_lossy())
}

fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// Free: no lock file, or one nobody holds (removing it works). A browser's open handle shares it only
/// for reading, so removing it fails; a browser that takes the folder makes its own again.
fn is_free(lock: &Path) -> bool {
    match std::fs::remove_file(lock) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// A WebView2 process: its pid, its parent's, when it started (FILETIME units) and its --type
/// ("browser" for the browser process itself).
#[derive(Clone, Debug, PartialEq)]
pub struct Wv {
    pub pid: u32,
    pub ppid: u32,
    pub created: u64,
    pub kind: String,
}

/// --user-data-dir's value in a command line (quoted or not), normalised.
pub fn user_data_dir(cmd: &str) -> Option<String> {
    let at = cmd.find("--user-data-dir=")? + "--user-data-dir=".len();
    let rest = &cmd[at..];
    let v = match rest.strip_prefix('"') {
        Some(q) => &q[..q.find('"').unwrap_or(q.len())],
        None => &rest[..rest.find(' ').unwrap_or(rest.len())],
    };
    Some(norm(v))
}

/// A switch's value (`--type=renderer`), "browser" when there is none.
pub fn kind_of(cmd: &str) -> String {
    cmd.split_whitespace().find_map(|w| w.strip_prefix("--type=")).unwrap_or("browser").trim_matches('"').to_string()
}

/// The leftovers among the WebView2 processes on our folder: those whose app has gone. Each is followed up
/// through its WebView2 parents to the program that started the browser; it belongs to a live app when
/// that program still runs and is older than what it started (`alive`: a running process's start time;
/// an id used again by a newer program doesn't count). Anything else on the folder is never touched.
pub fn orphans(on_folder: &[Wv], alive: &dyn Fn(u32) -> Option<u64>) -> Vec<u32> {
    let by_pid: HashMap<u32, &Wv> = on_folder.iter().map(|w| (w.pid, w)).collect();
    let mut out = Vec::new();
    for w in on_folder {
        let mut cur = w;
        let mut seen = HashSet::new();
        // Up through WebView2 parents on the same folder (older than their children).
        while let Some(p) = by_pid.get(&cur.ppid).filter(|p| p.created <= cur.created) {
            if !seen.insert(p.pid) {
                break;
            }
            cur = p;
        }
        let host_lives = alive(cur.ppid).is_some_and(|started| started <= cur.created);
        if !host_lives {
            out.push(w.pid);
        }
    }
    out
}

/// "pid 68304 (browser, its app has closed); pid 4264 (utility, its app has closed)".
pub fn describe(on_folder: &[Wv], left: &[u32]) -> String {
    if on_folder.is_empty() {
        return "no WebView2 process on it (something else has the lock file open)".into();
    }
    on_folder
        .iter()
        .map(|w| format!("pid {} ({}, {})", w.pid, w.kind, if left.contains(&w.pid) { "its app has closed" } else { "its app is running" }))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Waits for `is_free` up to `limit`. How long it took, or None if it never came free. `sweep` runs every
/// SWEEP while it is held (ending leftovers).
fn wait_for(lock: &Path, limit: Duration, poll: Duration, sweep: &mut dyn FnMut()) -> Option<Duration> {
    let start = Instant::now();
    let mut swept = Instant::now() - SWEEP;
    loop {
        if is_free(lock) {
            return Some(start.elapsed());
        }
        if start.elapsed() >= limit {
            return None;
        }
        if swept.elapsed() >= SWEEP {
            sweep();
            swept = Instant::now();
        }
        std::thread::sleep(poll);
    }
}

/// Ends this folder's leftovers (once each), and remembers what it did.
#[derive(Default)]
struct Sweeper {
    ended: Vec<u32>,
    refused: Vec<(u32, String)>,
    tried: HashSet<u32>,
}

impl Sweeper {
    fn sweep(&mut self, profile: &Path) {
        let (on, alive) = sys::processes_on(&browser_folder(profile));
        for pid in orphans(&on, &|p| alive.get(&p).copied()) {
            if !self.tried.insert(pid) {
                continue;
            }
            match sys::end(pid, on.iter().find(|w| w.pid == pid).map(|w| w.created).unwrap_or(0)) {
                Ok(()) => self.ended.push(pid),
                Err(e) => self.refused.push((pid, e)),
            }
        }
    }

    fn note(&self) -> String {
        let mut parts = Vec::new();
        if !self.ended.is_empty() {
            parts.push(format!("ended {} left over from a closed run ({})", self.ended.len(), self.ended.iter().map(|p| format!("pid {p}")).collect::<Vec<_>>().join(", ")));
        }
        if !self.refused.is_empty() {
            parts.push(format!("{} still ending by themselves ({})", self.refused.len(), self.refused.iter().map(|(p, e)| format!("pid {p}: {e}")).collect::<Vec<_>>().join(", ")));
        }
        if parts.is_empty() {
            String::new()
        } else {
            format!("; {}", parts.join("; "))
        }
    }
}

/// What holds the folder now, in one line (for the error that ends a start).
pub fn holders(profile: &Path) -> String {
    let (on, alive) = sys::processes_on(&browser_folder(profile));
    describe(&on, &orphans(&on, &|p| alive.get(&p).copied()))
}

pub fn wait_until_free(profile: &Path) {
    let lock = lock_file(profile);
    let mut s = Sweeper::default();
    match wait_for(&lock, WAIT, POLL, &mut || s.sweep(profile)) {
        Some(t) if t >= POLL => eprintln!("[shell] WebView2's folder was still in use by the last run: waited {:.1} s{}", t.as_secs_f32(), s.note()),
        Some(_) => {}
        None => eprintln!("[shell] WebView2's folder is still in use after {} s: starting anyway, the page is tried again if it can't be made ({}; held by {}){}", WAIT.as_secs(), lock.display(), holders(profile), s.note()),
    }
}

/// The page couldn't be made (router.rs retry_page): wait up to `limit` more for the folder, ending
/// leftovers. True when it came free.
pub fn free_again(profile: &Path, limit: Duration) -> bool {
    let mut s = Sweeper::default();
    let r = wait_for(&lock_file(profile), limit, POLL, &mut || s.sweep(profile));
    if !s.note().is_empty() {
        eprintln!("[shell] WebView2's folder{}", s.note());
    }
    r.is_some()
}

/// "The requested resource is in use" (0x800700AA): the folder was taken.
pub fn is_folder_busy(error: &str) -> bool {
    error.contains("800700AA") || error.to_lowercase().contains("requested resource is in use")
}

#[cfg(windows)]
pub mod sys {
    use std::collections::HashMap;

    use windows::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, UNICODE_STRING, WAIT_OBJECT_0};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_ACCESS_RIGHTS, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};

    use super::{kind_of, user_data_dir, Wv};

    pub struct H(pub HANDLE);
    impl Drop for H {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    fn open(pid: u32, access: PROCESS_ACCESS_RIGHTS) -> Option<H> {
        unsafe { OpenProcess(access, false, pid) }.ok().map(H)
    }

    fn created(h: &H) -> Option<u64> {
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe { GetProcessTimes(h.0, &mut c, &mut e, &mut k, &mut u) }.ok()?;
        Some(((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64)
    }

    /// A process's command line (ProcessCommandLineInformation, 60), as appsys/metrics.rs reads it.
    fn command_line(h: &H) -> Option<String> {
        let mut buf = vec![0u64; 4096];
        let mut len = 0u32;
        let st = unsafe { NtQueryInformationProcess(h.0, PROCESSINFOCLASS(60), buf.as_mut_ptr() as *mut _, (buf.len() * 8) as u32, &mut len) };
        if st.is_err() {
            return None;
        }
        let us = unsafe { &*(buf.as_ptr() as *const UNICODE_STRING) };
        if us.Buffer.is_null() {
            return None;
        }
        Some(String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(us.Buffer.0, us.Length as usize / 2) }))
    }

    /// Every process: (pid, parent pid, exe name in lower case).
    fn snapshot() -> Vec<(u32, u32, String)> {
        let mut out = Vec::new();
        let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return out };
        let snap = H(snap);
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = unsafe { Process32FirstW(snap.0, &mut e) }.is_ok();
        while ok {
            let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
            out.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n]).to_lowercase()));
            ok = unsafe { Process32NextW(snap.0, &mut e) }.is_ok();
        }
        out
    }

    /// The WebView2 processes whose --user-data-dir is `folder` (browser_folder), and the start times of
    /// their parents that still run.
    pub fn processes_on(folder: &str) -> (Vec<Wv>, HashMap<u32, u64>) {
        let all = snapshot();
        let mut on = Vec::new();
        for (pid, ppid, exe) in &all {
            if exe != "msedgewebview2.exe" {
                continue;
            }
            let Some(h) = open(*pid, PROCESS_QUERY_LIMITED_INFORMATION) else { continue };
            let Some(cmd) = command_line(&h) else { continue };
            if user_data_dir(&cmd).as_deref() != Some(folder) {
                continue;
            }
            on.push(Wv { pid: *pid, ppid: *ppid, created: created(&h).unwrap_or(0), kind: kind_of(&cmd) });
        }
        let mut alive = HashMap::new();
        for w in &on {
            if alive.contains_key(&w.ppid) {
                continue;
            }
            if let Some(t) = open(w.ppid, PROCESS_QUERY_LIMITED_INFORMATION).and_then(|h| created(&h)) {
                alive.insert(w.ppid, t);
            }
        }
        (on, alive)
    }

    /// Ends one leftover by its pid, only if it is still the process that was looked at (same start time).
    pub fn end(pid: u32, started: u64) -> Result<(), String> {
        let h = open(pid, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION).ok_or("can't open it")?;
        if created(&h) != Some(started) {
            return Err("its id now belongs to another program".into());
        }
        unsafe { TerminateProcess(h.0, 1) }.map_err(|e| e.message().to_string())
    }

    /// This process's own WebView2 browsers (its msedgewebview2.exe children), to wait on.
    pub fn own_browsers() -> Vec<(u32, H)> {
        let me = std::process::id();
        snapshot()
            .into_iter()
            .filter(|(_, ppid, exe)| *ppid == me && exe == "msedgewebview2.exe")
            .filter_map(|(pid, _, _)| open(pid, PROCESS_SYNCHRONIZE).map(|h| (pid, h)))
            .collect()
    }

    /// Ended by now (or within `ms`).
    pub fn ended(h: &H, ms: u32) -> bool {
        let r = unsafe { WaitForSingleObject(h.0, ms) };
        r == WAIT_OBJECT_0
    }
}

#[cfg(not(windows))]
pub mod sys {
    use super::Wv;
    use std::collections::HashMap;
    pub fn processes_on(_folder: &str) -> (Vec<Wv>, HashMap<u32, u64>) {
        (Vec::new(), HashMap::new())
    }
    pub fn end(_pid: u32, _started: u64) -> Result<(), String> {
        Err("not on this system".into())
    }
}

#[cfg(test)]
mod pure_tests {
    use super::*;

    fn wv(pid: u32, ppid: u32, created: u64, kind: &str) -> Wv {
        Wv { pid, ppid, created, kind: kind.into() }
    }

    #[test]
    fn reads_the_data_folder_and_type() {
        let cmd = r#""C:\Program Files (x86)\Microsoft\EdgeWebView\Application\157\msedgewebview2.exe" --embedded-browser-webview=1 --webview-exe-name=evani-shell.exe --user-data-dir="C:\Users\X\AppData\Roaming\Evani.App\WebView2\EBWebView" --noerrdialogs"#;
        assert_eq!(user_data_dir(cmd).as_deref(), Some(r"c:\users\x\appdata\roaming\evani.app\webview2\ebwebview"));
        assert_eq!(kind_of(cmd), "browser");
        let r = r"msedgewebview2.exe --type=renderer --user-data-dir=C:\T\p\WebView2\EBWebView --x";
        assert_eq!(user_data_dir(r).as_deref(), Some(r"c:\t\p\webview2\ebwebview"));
        assert_eq!(kind_of(r), "renderer");
        assert_eq!(user_data_dir("msedge.exe --no-sandbox"), None);
        assert_eq!(browser_folder(Path::new(r"C:\Users\X\AppData\Roaming\Evani.App")), r"c:\users\x\appdata\roaming\evani.app\webview2\ebwebview");
    }

    #[test]
    fn only_processes_whose_app_has_gone_are_leftovers() {
        // A closed app's browser (its shell 100 is gone) with a renderer and a gpu process under it.
        let on = vec![wv(10, 100, 50, "browser"), wv(11, 10, 51, "renderer"), wv(12, 10, 52, "gpu-process")];
        let none_alive = |_p: u32| None;
        let mut left = orphans(&on, &none_alive);
        left.sort();
        assert_eq!(left, vec![10, 11, 12]);
    }

    #[test]
    fn a_live_apps_webview2_is_never_a_leftover() {
        // Its shell 100 runs and is older than its browser: all of it belongs to a live app.
        let on = vec![wv(10, 100, 50, "browser"), wv(11, 10, 51, "renderer")];
        let alive = |p: u32| (p == 100).then_some(40);
        assert!(orphans(&on, &alive).is_empty());
    }

    #[test]
    fn an_id_used_again_by_a_newer_program_is_not_the_app() {
        // Pid 100 runs, but started after the browser did: the browser's own app has gone.
        let on = vec![wv(10, 100, 50, "browser")];
        let alive = |p: u32| (p == 100).then_some(60);
        assert_eq!(orphans(&on, &alive), vec![10]);
    }

    #[test]
    fn a_live_app_beside_a_leftover_keeps_its_own() {
        // Two browsers on the folder: one left by a closed app (shell 100 gone), one of a live app (200).
        let on = vec![wv(10, 100, 50, "browser"), wv(11, 10, 51, "renderer"), wv(20, 200, 90, "browser"), wv(21, 20, 91, "renderer")];
        let alive = |p: u32| (p == 200).then_some(80);
        let mut left = orphans(&on, &alive);
        left.sort();
        assert_eq!(left, vec![10, 11]);
    }

    #[test]
    fn the_holders_are_named_plainly() {
        let on = vec![wv(10, 100, 50, "browser"), wv(20, 200, 90, "browser")];
        assert_eq!(describe(&on, &[10]), "pid 10 (browser, its app has closed); pid 20 (browser, its app is running)");
        assert!(describe(&[], &[]).contains("no WebView2 process"));
    }

    #[test]
    fn the_in_use_error_is_recognised() {
        assert!(is_folder_busy(r#"couldn't make the page: runtime error: failed to create webview: WebView2 error: WindowsError(Error { code: HRESULT(0x800700AA), message: "The requested resource is in use." })"#));
        assert!(!is_folder_busy("couldn't make the page: something else"));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    /// Opens it as the browser does (chrome's process_singleton_win.cc): for writing, shared for reading only.
    fn hold(path: &Path) -> std::fs::File {
        const FILE_SHARE_READ: u32 = 1;
        std::fs::OpenOptions::new().write(true).create(true).truncate(true).share_mode(FILE_SHARE_READ).open(path).unwrap()
    }

    fn folder(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("evani-wv-folder-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(lock_file(&d).parent().unwrap()).unwrap();
        d
    }

    #[test]
    fn no_folder_or_no_lock_is_free() {
        assert!(is_free(&lock_file(Path::new("C:\\no\\such\\folder"))));
        let d = folder("none");
        assert!(is_free(&lock_file(&d)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_lock_nobody_holds_is_free_and_goes() {
        let d = folder("stale");
        let lock = lock_file(&d);
        std::fs::write(&lock, b"").unwrap();
        assert!(is_free(&lock));
        assert!(!lock.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_held_lock_is_not_free_and_stays() {
        let d = folder("held");
        let lock = lock_file(&d);
        let held = hold(&lock);
        assert!(!is_free(&lock));
        assert!(lock.exists());
        let mut swept = 0;
        assert_eq!(wait_for(&lock, Duration::from_millis(100), Duration::from_millis(20), &mut || swept += 1), None);
        assert_eq!(swept, 1, "looked for leftovers once, at the start");
        drop(held);
        assert!(is_free(&lock));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn it_goes_on_as_soon_as_the_holder_lets_go() {
        let d = folder("release");
        let lock = lock_file(&d);
        let held = hold(&lock);
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(held);
        });
        let took = wait_for(&lock, Duration::from_secs(20), Duration::from_millis(20), &mut || {}).expect("it came free");
        t.join().unwrap();
        assert!(took >= Duration::from_millis(200) && took < Duration::from_secs(10), "took {took:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn nothing_runs_on_a_folder_nobody_uses() {
        // The real lookup, on a folder no WebView2 uses: nothing found, nothing ended.
        let (on, _) = sys::processes_on(&browser_folder(Path::new(r"C:\no\such\evani\folder")));
        assert!(on.is_empty());
    }
}
