// One Evani.App per data folder, shared with Electron: Chromium's
// ProcessSingleton on Windows (chrome/browser/process_singleton_win.cc and
// chrome_process_finder.cc, with Electron's patches), so a shell and an
// Electron copy on the same folder find each other either way round.
//
//   The first one owns a message-only window of class "Chrome_MessageWindow"
//   titled with the data folder, and holds <folder>/lockfile open (write,
//   shared for reading, deleted on close). The window is made while holding
//   the mutex "Local\<app name>ProcessSingletonStartup".
//   A later start finds that window and sends WM_COPYDATA (dwData 0) with
//   UTF-16 "START\0<its cwd>\0<its whole command line>\0", waits up to 20 s
//   (SMTO_ABORTIFHUNG); a non-zero answer means handed over: it exits.
//   Electron may add "<size>\0<bytes>\0" (requestSingleInstanceLock's data);
//   the shell reads past it and never sends any.
//
// The first one gets 'second-instance' with argv parsed as Chromium's
// CommandLine does (switches first, their names in lower case) and the cwd,
// and brings its window forward itself (visible.rs bring_forward), without
// waiting for the engine. A copy that is ending (appsys::serving is false)
// answers 0 instead: it can't act on the start any more, so the new start
// waits up to ENDING_WAIT_MS for it to end and then takes over, rather than
// handing over to a copy with no engine and no window and ending silently
// (docs/support/invisible-window-recovery.md).

use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::{mpsc, Mutex};

use serde_json::json;
use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, LocalFree, GENERIC_WRITE, HANDLE, HINSTANCE, HLOCAL, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Storage::FileSystem::{CreateFileW, CREATE_ALWAYS, FILE_FLAG_DELETE_ON_CLOSE, FILE_SHARE_READ};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{CreateMutexW, GetCurrentProcessId, OpenProcess, ReleaseMutex, WaitForSingleObject, PROCESS_SYNCHRONIZE};
use windows::Win32::UI::Shell::CommandLineToArgvW;
use windows::Win32::UI::WindowsAndMessaging::*;

const CLASS: PCWSTR = w!("Chrome_MessageWindow");
const TIMEOUT_MS: u32 = 20_000;
/// A refusing copy is ending: how long a new start waits for it (its exit backstop: 30 s, 60 s with a busy exit handler; shell.rs).
const ENDING_WAIT_MS: u32 = 65_000;

#[link(name = "kernel32")]
extern "system" {
    fn GetCommandLineW() -> *const u16;
}

pub enum Outcome {
    First,
    HandedOver,
    Busy(String),
}

struct Held {
    hwnd: isize,
    lock: isize,
}
static HELD: Mutex<Option<Held>> = Mutex::new(None);

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}

fn norm(s: &str) -> String {
    s.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn pid_of(h: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}

/// Another process's singleton window for this data folder.
fn find(profile: &Path) -> Option<HWND> {
    let want = norm(&profile.to_string_lossy());
    let me = unsafe { GetCurrentProcessId() };
    let mut after: Option<HWND> = None;
    for _ in 0..10_000 {
        let h = unsafe { FindWindowExW(Some(HWND_MESSAGE), after, CLASS, PCWSTR::null()) }.ok()?;
        if h.is_invalid() {
            return None;
        }
        let mut buf = vec![0u16; 4096];
        let n = unsafe { GetWindowTextW(h, &mut buf) }.max(0) as usize;
        if norm(&String::from_utf16_lossy(&buf[..n])) == want && pid_of(h) != me {
            return Some(h);
        }
        after = Some(h);
    }
    None
}

enum Sent {
    Yes,
    /// It answered 0: ending, it can't act on a start (its pid).
    Refused(u32),
    Failed,
    Hung,
}

/// The command line handed over, with --recovery added when asked for and not there yet.
pub fn with_recovery(mut cmd: Vec<u16>, asked: bool) -> Vec<u16> {
    let flag = crate::recovery::ASK_ARG;
    if asked && !String::from_utf16_lossy(&cmd).split_whitespace().any(|a| a == flag) {
        cmd.extend(format!(" {flag}").encode_utf16());
    }
    cmd
}

/// The message a starting Chromium sends (chrome_process_finder.cc).
pub fn start_message(cwd: &str, command_line: &[u16]) -> Vec<u16> {
    let mut m: Vec<u16> = "START".encode_utf16().collect();
    m.push(0);
    m.extend(cwd.encode_utf16());
    m.push(0);
    m.extend_from_slice(command_line);
    m.push(0);
    m
}

fn hand_over(h: HWND) -> Sent {
    let cwd = std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let cmd = unsafe {
        let p = GetCommandLineW();
        let mut n = 0;
        while *p.add(n) != 0 {
            n += 1;
        }
        std::slice::from_raw_parts(p, n).to_vec()
    };
    // Shift held at this start: the running copy shows its recovery screen.
    let cmd = with_recovery(cmd, crate::recovery::asked());
    let mut msg = start_message(&cwd, &cmd);
    // Chromium sends the string and its terminator.
    msg.push(0);
    let pid = pid_of(h);
    if pid == 0 {
        return Sent::Failed;
    }
    unsafe {
        let _ = AllowSetForegroundWindow(pid);
    }
    let cds = COPYDATASTRUCT { dwData: 0, cbData: (msg.len() * 2) as u32, lpData: msg.as_ptr() as *mut _ };
    let mut result = 0usize;
    let ok = unsafe { SendMessageTimeoutW(h, WM_COPYDATA, WPARAM(0), LPARAM(&cds as *const _ as isize), SMTO_ABORTIFHUNG, TIMEOUT_MS, Some(&mut result)) };
    if ok.0 != 0 {
        return if result != 0 { Sent::Yes } else { Sent::Refused(pid) };
    }
    if unsafe { IsWindow(Some(h)) }.as_bool() {
        Sent::Hung
    } else {
        Sent::Failed
    }
}

/// A relaunch (appsys::on_exit) starts before the old shell has ended: wait for it.
pub fn wait_for_relauncher() {
    let Ok(pid) = std::env::var("EVANI_RELAUNCH_WAIT_PID") else { return };
    // Not for this run's children.
    std::env::remove_var("EVANI_RELAUNCH_WAIT_PID");
    let Ok(pid) = pid.parse::<u32>() else { return };
    wait_for_end(pid, 30_000);
}

/// Waits up to `ms` for process `pid` to end; true when it has.
fn wait_for_end(pid: u32, ms: u32) -> bool {
    match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
        Ok(h) => unsafe {
            let r = WaitForSingleObject(h, ms);
            let _ = CloseHandle(h);
            r.0 == 0
        },
        // Gone already (or not ours to wait on).
        Err(_) => true,
    }
}

/// Hands over to a running copy, or becomes the one (see the top of the file).
pub fn acquire(profile: &Path, app_name: &str) -> Outcome {
    if let Some(h) = find(profile) {
        match hand_over(h) {
            Sent::Yes => return Outcome::HandedOver,
            Sent::Hung => return Outcome::Busy("Evani.App is already running with this data folder but isn't answering".into()),
            Sent::Refused(pid) => {
                crate::visible::log(&format!("the Evani.App already running (pid {pid}) is ending: waiting for it, then starting"));
                if !wait_for_end(pid, ENDING_WAIT_MS) {
                    return Outcome::Busy(format!("the Evani.App already running (pid {pid}) is ending but hasn't ended"));
                }
            }
            Sent::Failed => {}
        }
    }
    let name = wide(std::ffi::OsStr::new(&format!("Local\\{app_name}ProcessSingletonStartup")));
    let mutex = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }.ok();
    if let Some(m) = mutex {
        unsafe { WaitForSingleObject(m, TIMEOUT_MS) };
    }
    let out = (|| {
        if let Some(h) = find(profile) {
            if let Sent::Yes = hand_over(h) {
                return Outcome::HandedOver;
            }
        }
        match create(profile) {
            Ok(()) => Outcome::First,
            Err(e) => Outcome::Busy(e),
        }
    })();
    if let Some(m) = mutex {
        unsafe {
            let _ = ReleaseMutex(m);
            let _ = CloseHandle(m);
        }
    }
    out
}

/// app.requestSingleInstanceLock after a release: ours again if nobody else has it.
pub fn reacquire(profile: &Path, _app_name: &str) -> bool {
    if HELD.lock().unwrap().is_some() {
        return true;
    }
    if find(profile).is_some() {
        return false;
    }
    create(profile).is_ok()
}

fn create(profile: &Path) -> Result<(), String> {
    let lock_path = wide(profile.join("lockfile").as_os_str());
    let lock = unsafe { CreateFileW(PCWSTR(lock_path.as_ptr()), GENERIC_WRITE.0, FILE_SHARE_READ, None, CREATE_ALWAYS, FILE_FLAG_DELETE_ON_CLOSE, None) }
        .map_err(|e| format!("another Evani.App is starting with this data folder (its lockfile is in use: {e})"))?;
    let title = wide(profile.as_os_str());
    let (tx, rx) = mpsc::channel::<Result<isize, String>>();
    std::thread::Builder::new()
        .name("evani-singleton".into())
        .spawn(move || unsafe {
            let inst: Option<HINSTANCE> = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
            let wc = WNDCLASSEXW { cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32, lpfnWndProc: Some(wndproc), hInstance: inst.unwrap_or_default(), lpszClassName: CLASS, ..Default::default() };
            // 0 the second time round (reacquire): the class is still there.
            RegisterClassExW(&wc);
            let hwnd = match CreateWindowExW(WINDOW_EX_STYLE(0), CLASS, PCWSTR(title.as_ptr()), WINDOW_STYLE(0), 0, 0, 0, 0, Some(HWND_MESSAGE), None, inst, None) {
                Ok(h) => h,
                Err(e) => {
                    let _ = tx.send(Err(format!("couldn't make the single-instance window: {e}")));
                    return;
                }
            };
            // A start at another integrity level may still hand over.
            let _ = ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, None);
            let _ = tx.send(Ok(hwnd.0 as isize));
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        })
        .map_err(|e| e.to_string())?;
    match rx.recv().map_err(|_| "the single-instance window's thread ended".to_string())? {
        Ok(hwnd) => {
            *HELD.lock().unwrap() = Some(Held { hwnd, lock: lock.0 as isize });
            Ok(())
        }
        Err(e) => {
            unsafe {
                let _ = CloseHandle(lock);
            }
            Err(e)
        }
    }
}

/// app.releaseSingleInstanceLock, and at exit: the window and the lockfile go.
pub fn release() {
    let Some(h) = HELD.lock().unwrap().take() else { return };
    unsafe {
        let hwnd = HWND(h.hwnd as *mut _);
        let mut r = 0usize;
        SendMessageTimeoutW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0), SMTO_ABORTIFHUNG, 2000, Some(&mut r));
        let _ = CloseHandle(HANDLE(h.lock as *mut _));
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_COPYDATA => {
            let cds = &*(lp.0 as *const COPYDATASTRUCT);
            let data = if cds.lpData.is_null() { &[][..] } else { std::slice::from_raw_parts(cds.lpData as *const u16, cds.cbData as usize / 2) };
            // Ending: this copy can't act on it; the new start takes over (top of the file).
            if !super::serving() {
                crate::visible::log("another start: refused, this copy is ending");
                return LRESULT(0);
            }
            if let Some((cwd, cmd)) = parse_start(data) {
                let argv = chromium_argv(&split_command_line(&cmd));
                let recovery = argv.iter().any(|a| a == crate::recovery::ASK_ARG);
                super::note("app.second-instance", json!({ "argv": argv, "cwd": cwd }));
                super::second_start(recovery);
                crate::visible::log("another start handed over to this one");
            }
            // As Chromium: TRUE, also for a message it couldn't read.
            LRESULT(1)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

/// "START\0<cwd>\0<command line>\0[...]" -> (cwd, command line).
pub fn parse_start(data: &[u16]) -> Option<(String, Vec<u16>)> {
    let mut parts = data.split(|c| *c == 0);
    if String::from_utf16_lossy(parts.next()?) != "START" {
        return None;
    }
    let cwd = String::from_utf16_lossy(parts.next()?);
    let cmd = parts.next()?.to_vec();
    Some((cwd, cmd))
}

/// CommandLineToArgvW, as Chromium's CommandLine::FromString.
fn split_command_line(cmd: &[u16]) -> Vec<String> {
    let mut z = cmd.to_vec();
    z.push(0);
    let mut n = 0i32;
    let argv = unsafe { CommandLineToArgvW(PCWSTR(z.as_ptr()), &mut n) };
    if argv.is_null() {
        return Vec::new();
    }
    let out = (0..n as usize).map(|i| unsafe { pwstr(*argv.add(i)) }).collect();
    unsafe {
        let _ = LocalFree(Some(HLOCAL(argv as *mut _)));
    }
    out
}

unsafe fn pwstr(p: PWSTR) -> String {
    p.to_string().unwrap_or_default()
}

/// Chromium's argv(): the program, then the switches (prefix "--", "-" or
/// "/", name lower-cased), then the other arguments; "--" ends the switches
/// and isn't kept.
pub fn chromium_argv(args: &[String]) -> Vec<String> {
    let Some((program, rest)) = args.split_first() else { return Vec::new() };
    let mut switches = Vec::new();
    let mut plain = Vec::new();
    let mut parsing = true;
    for a in rest {
        if parsing && a == "--" {
            parsing = false;
            continue;
        }
        let prefix = ["--", "-", "/"].into_iter().find(|p| a.starts_with(p)).map(str::len).unwrap_or(0);
        if parsing && prefix > 0 && prefix < a.len() {
            let (key, value) = match a.find('=') {
                Some(i) => (&a[..i], Some(&a[i + 1..])),
                None => (a.as_str(), None),
            };
            let mut s = key.to_ascii_lowercase();
            if let Some(v) = value.filter(|v| !v.is_empty()) {
                s.push('=');
                s.push_str(v);
            }
            switches.push(s);
        } else {
            plain.push(a.clone());
        }
    }
    let mut out = vec![program.trim().to_string()];
    out.extend(switches);
    out.extend(plain);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_message_round_trips() {
        let cmd: Vec<u16> = r#""C:\x\evani-shell.exe" --User-Data-Dir=C:\p evani://item/abc"#.encode_utf16().collect();
        let mut m = start_message(r"C:\work", &cmd);
        m.push(0);
        let (cwd, back) = parse_start(&m).unwrap();
        assert_eq!(cwd, r"C:\work");
        let argv = chromium_argv(&split_command_line(&back));
        assert_eq!(argv, vec![r"C:\x\evani-shell.exe", r"--user-data-dir=C:\p", "evani://item/abc"]);
        // Electron's extra data after it is ignored.
        let mut e = start_message("C:\\", &cmd);
        e.extend("3".encode_utf16().chain([0, 0x4142, 0x43, 0]));
        assert!(parse_start(&e).is_some());
        assert!(parse_start(&"STOP\0x\0y\0".encode_utf16().collect::<Vec<_>>()).is_none());
    }

    #[test]
    fn shift_at_a_second_start_hands_over_the_recovery_screen() {
        let cmd: Vec<u16> = r#""C:\x\evani-shell.exe" evani://item/abc"#.encode_utf16().collect();
        let asked = with_recovery(cmd.clone(), true);
        let argv = chromium_argv(&split_command_line(&asked));
        assert!(argv.iter().any(|a| a == crate::recovery::ASK_ARG), "{argv:?}");
        assert_eq!(argv.last().map(String::as_str), Some("evani://item/abc"), "the link is kept");
        assert_eq!(with_recovery(asked.clone(), true), asked, "once");
        assert_eq!(with_recovery(cmd.clone(), false), cmd, "not asked: as it was");
    }

    #[test]
    fn argv_as_chromium_orders_it() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(chromium_argv(&a(&["app", "x", "--B=1", "-c", "--", "--d"])), a(&["app", "--b=1", "-c", "x", "--d"]));
        assert_eq!(chromium_argv(&a(&["app", "--", "-"])), a(&["app", "-"]));
    }

    #[test]
    fn one_per_folder_in_this_process_too() {
        let d = std::env::temp_dir().join(format!("evani-instance-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert!(matches!(acquire(&d, "EvaniTest"), Outcome::First));
        assert!(d.join("lockfile").exists());
        // Our own window isn't "another" copy; the lockfile is held.
        assert!(find(&d).is_none());
        assert!(std::fs::OpenOptions::new().write(true).open(d.join("lockfile")).is_err());
        release();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!d.join("lockfile").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
