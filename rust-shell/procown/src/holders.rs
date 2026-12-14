// Which processes hold a folder: the update can't rename Evani.App's install
// folder while any process runs from it, has its working folder inside it, or
// has one of its files open (shell-updater.mjs, "Back up the current version").
//
//   - program file inside the folder, and working folder inside it: every
//     process's image path and current directory (sysinfo reads both);
//   - a file inside it open or loaded: the Windows Restart Manager
//     (RmRegisterResources + RmGetList), which also names Explorer, services
//     and other programs in plain words.
//
// Read-only: nothing is stopped or changed here (`evani-ptree --holders`).

use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

#[derive(Clone, Debug, Serialize, Default)]
pub struct Holder {
    pub pid: u32,
    pub name: String,
    pub exe: Option<String>,
    pub cwd: Option<String>,
    /// "program" (runs from the folder), "working-folder", "open-file".
    pub reasons: Vec<String>,
    /// The Restart Manager's name for it ("Windows Explorer", a window title).
    pub app_name: Option<String>,
    /// "explorer", "service", "window", "console", "critical", "other".
    pub app_type: Option<String>,
    pub service: Option<String>,
    pub parent: Option<u32>,
    /// Seconds since 1970.
    pub started_s: u64,
}

#[derive(Debug, Serialize, Default)]
pub struct Report {
    pub dir: String,
    pub files_checked: usize,
    /// The Restart Manager couldn't be asked (or wasn't: no files, not Windows).
    pub rm_error: Option<String>,
    pub holders: Vec<Holder>,
}

fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    let s = s.trim_end_matches('\\').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.replace('\\', "/")
    }
}

/// `p` is `dir` or inside it ("…\Evani.App Beta" is not inside "…\Evani.App").
pub fn inside(p: &Path, dir: &Path) -> bool {
    inside_exact(p, dir) || ((has_short(p) || has_short(dir)) && inside_exact(&long(p), &long(dir)))
}

fn has_short(p: &Path) -> bool {
    p.to_string_lossy().contains('~')
}

/// A path in its long form when it has a short (8.3) part ("EXAMPL~1").
fn long(p: &Path) -> PathBuf {
    if has_short(p) {
        if let Ok(c) = std::fs::canonicalize(p) {
            return c;
        }
    }
    p.to_path_buf()
}

fn inside_exact(p: &Path, dir: &Path) -> bool {
    let (a, d) = (norm(p), norm(dir));
    if a.is_empty() || d.is_empty() {
        return false;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    a == d || (a.starts_with(&d) && a[d.len()..].starts_with(sep))
}

/// A working folder outside every install: the user's home, else the temp folder.
pub fn neutral_dir() -> PathBuf {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).filter(|p| p.is_dir());
    home.unwrap_or_else(std::env::temp_dir)
}

/// The working folder a program should get: `wanted`, unless it's missing or
/// inside `install` (the folder the update renames), then `neutral_dir()`.
pub fn safe_cwd(wanted: Option<&Path>, install: &Path) -> PathBuf {
    match wanted {
        Some(w) if !inside(w, install) => w.to_path_buf(),
        _ => neutral_dir(),
    }
}

/// Moves this process's own working folder out of `install` (Evani.App's install
/// folder: a shortcut's "Start in" or the updater starts it there). Everything it
/// starts inherits it, and an outward launch (a document opened in Word, a link
/// in the browser) keeps it after Evani.App has closed, so the next update could
/// not rename the folder. Returns the new folder when it moved.
pub fn leave_install_folder(install: &Path) -> Option<PathBuf> {
    let cur = std::env::current_dir().ok()?;
    if !inside(&cur, install) {
        return None;
    }
    let to = neutral_dir();
    std::env::set_current_dir(&to).ok()?;
    Some(to)
}

/// The install folder this program runs from: the nearest folder above its exe
/// holding evani-shell(.exe) (the helpers are in resources/bin), else the exe's.
pub fn own_install_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    let shell = if cfg!(windows) { "evani-shell.exe" } else { "evani-shell" };
    dir.ancestors().take(4).find(|d| d.join(shell).is_file()).map(Path::to_path_buf).or(Some(dir))
}

/// An outward launch (a link, a document, Explorer, the updater) outlives
/// Evani: its working folder is never inside the install folder.
pub fn outward_cwd(cmd: &mut std::process::Command) {
    let Some(install) = own_install_dir() else { return };
    let wanted = cmd.get_current_dir().map(Path::to_path_buf).or_else(|| std::env::current_dir().ok());
    if wanted.as_deref().is_none_or(|w| inside(w, &install)) {
        cmd.current_dir(neutral_dir());
    }
}

/// The files under `dir` the Restart Manager is asked about, at most `max`
/// (it takes about 10 ms a file): programs and libraries first (a loaded one
/// is the usual lock), then the shallowest files.
fn files_under(dir: &Path, max: usize) -> Vec<PathBuf> {
    let mut all: Vec<(u8, usize, PathBuf)> = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push((e.path(), depth + 1));
            } else if ft.is_file() {
                let p = e.path();
                let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
                let rank = if matches!(ext.as_str(), "exe" | "dll" | "node" | "sys") { 0 } else { 1 };
                all.push((rank, depth, p));
                if all.len() >= 200_000 {
                    break;
                }
            }
        }
    }
    all.sort_by(|x, y| (x.0, x.1).cmp(&(y.0, y.1)));
    all.into_iter().take(max).map(|x| x.2).collect()
}

/// The processes holding `dir` (never this one). `max_files`: how many of its
/// files the Restart Manager is asked about (0: none); `only`: just these
/// files instead (the ones that wouldn't move).
pub fn find_with(dir: &Path, max_files: usize, only: &[PathBuf]) -> Report {
    find_inner(dir, if only.is_empty() { files_under(dir, max_files) } else { only.to_vec() }, max_files > 0 || !only.is_empty())
}

pub fn find(dir: &Path, max_files: usize) -> Report {
    find_with(dir, max_files, &[])
}

fn find_inner(dir: &Path, files: Vec<PathBuf>, asked: bool) -> Report {
    let me = std::process::id();
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_exe(UpdateKind::Always).with_cwd(UpdateKind::Always));
    let mut by_pid: BTreeMap<u32, Holder> = BTreeMap::new();
    let base = |pid: u32, sys: &System| -> Holder {
        let p = sys.process(sysinfo::Pid::from_u32(pid));
        Holder {
            pid,
            name: p.map(|p| p.name().to_string_lossy().to_string()).unwrap_or_default(),
            exe: p.and_then(|p| p.exe()).map(|e| e.to_string_lossy().to_string()),
            cwd: p.and_then(|p| p.cwd()).map(|e| e.to_string_lossy().to_string()),
            parent: p.and_then(|p| p.parent()).map(|x| x.as_u32()),
            started_s: p.map(|p| p.start_time()).unwrap_or(0),
            ..Default::default()
        }
    };
    for (pid, p) in sys.processes() {
        let pid = pid.as_u32();
        if pid == me {
            continue;
        }
        let mut reasons = Vec::new();
        if p.exe().is_some_and(|e| inside(e, dir)) {
            reasons.push("program".to_string());
        }
        if p.cwd().is_some_and(|c| inside(c, dir)) {
            reasons.push("working-folder".to_string());
        }
        if !reasons.is_empty() {
            let mut h = base(pid, &sys);
            h.reasons = reasons;
            by_pid.insert(pid, h);
        }
    }
    let mut rm_error = None;
    if !files.is_empty() {
        match rm::holders(&files) {
            Ok(list) => {
                for r in list {
                    if r.pid == me {
                        continue;
                    }
                    let h = by_pid.entry(r.pid).or_insert_with(|| base(r.pid, &sys));
                    if !h.reasons.iter().any(|x| x == "open-file") {
                        h.reasons.push("open-file".to_string());
                    }
                    if h.name.is_empty() {
                        h.name = r.app_name.clone();
                    }
                    h.app_name = Some(r.app_name).filter(|s| !s.is_empty());
                    h.app_type = Some(r.app_type.to_string());
                    h.service = r.service.filter(|s| !s.is_empty());
                }
            }
            Err(e) => rm_error = Some(e),
        }
    } else if asked {
        rm_error = Some("no files to check".into());
    }
    Report { dir: dir.to_string_lossy().to_string(), files_checked: files.len(), rm_error, holders: by_pid.into_values().collect() }
}

pub struct RmHolder {
    pub pid: u32,
    pub app_name: String,
    pub app_type: &'static str,
    pub service: Option<String>,
}

#[cfg(windows)]
mod rm {
    use super::RmHolder;
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::RestartManager::{
        RmConsole, RmCritical, RmEndSession, RmExplorer, RmGetList, RmMainWindow, RmOtherWindow, RmRegisterResources, RmService, RmStartSession, CCH_RM_SESSION_KEY, RM_PROCESS_INFO,
    };

    fn text(w: &[u16]) -> String {
        let n = w.iter().position(|&c| c == 0).unwrap_or(w.len());
        String::from_utf16_lossy(&w[..n])
    }

    struct Session(u32);
    impl Drop for Session {
        fn drop(&mut self) {
            unsafe { RmEndSession(self.0) };
        }
    }

    pub fn holders(files: &[PathBuf]) -> Result<Vec<RmHolder>, String> {
        let mut handle = 0u32;
        let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
        let r = unsafe { RmStartSession(&mut handle, 0, key.as_mut_ptr()) };
        if r != ERROR_SUCCESS {
            return Err(format!("RmStartSession failed ({r})"));
        }
        let session = Session(handle);
        // Registered in chunks: one call with thousands of names is refused on some systems.
        for chunk in files.chunks(500) {
            let wides: Vec<Vec<u16>> = chunk.iter().map(|f| f.as_os_str().encode_wide().chain(std::iter::once(0)).collect()).collect();
            let ptrs: Vec<*const u16> = wides.iter().map(|w| w.as_ptr()).collect();
            let r = unsafe { RmRegisterResources(session.0, ptrs.len() as u32, ptrs.as_ptr(), 0, std::ptr::null(), 0, std::ptr::null()) };
            if r != ERROR_SUCCESS {
                return Err(format!("RmRegisterResources failed ({r})"));
            }
        }
        let mut infos: Vec<RM_PROCESS_INFO> = Vec::new();
        for _ in 0..5 {
            let mut needed = 0u32;
            let mut count = infos.len() as u32;
            let mut reasons = 0u32;
            let r = unsafe { RmGetList(session.0, &mut needed, &mut count, if infos.is_empty() { std::ptr::null_mut() } else { infos.as_mut_ptr() }, &mut reasons) };
            if r == ERROR_SUCCESS {
                infos.truncate(count as usize);
                return Ok(infos
                    .iter()
                    .map(|i| RmHolder {
                        pid: i.Process.dwProcessId,
                        app_name: text(&i.strAppName),
                        app_type: match i.ApplicationType {
                            t if t == RmExplorer => "explorer",
                            t if t == RmService => "service",
                            t if t == RmMainWindow || t == RmOtherWindow => "window",
                            t if t == RmConsole => "console",
                            t if t == RmCritical => "critical",
                            _ => "other",
                        },
                        service: Some(text(&i.strServiceShortName)),
                    })
                    .collect());
            }
            if r != ERROR_MORE_DATA {
                return Err(format!("RmGetList failed ({r})"));
            }
            infos = vec![RM_PROCESS_INFO::default(); needed as usize + 4];
        }
        Err("RmGetList kept growing".into())
    }
}

#[cfg(not(windows))]
mod rm {
    use super::RmHolder;
    pub fn holders(_files: &[std::path::PathBuf]) -> Result<Vec<RmHolder>, String> {
        Err("the Restart Manager is Windows only".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inside_is_by_whole_folder_names() {
        let d = if cfg!(windows) { Path::new(r"C:\Users\x\AppData\Local\Evani.App") } else { Path::new("/x/Evani.App") };
        let sub = d.join("resources").join("app");
        assert!(inside(&sub, d));
        assert!(inside(d, d));
        let beta = d.parent().unwrap().join("Evani.App Beta");
        assert!(!inside(&beta, d));
        if cfg!(windows) {
            assert!(inside(Path::new(r"c:\users\X\appdata\local\evani.app\RESOURCES\"), d));
            assert!(inside(Path::new(r"\\?\C:\Users\x\AppData\Local\Evani.App\node.exe"), d));
        }
    }

    #[test]
    fn safe_cwd_never_inside_the_install() {
        let install = std::env::temp_dir().join("procown-safe-cwd-install");
        let project = std::env::temp_dir().join("procown-safe-cwd-project");
        assert_eq!(safe_cwd(Some(&project), &install), project);
        assert_eq!(safe_cwd(Some(&install.join("resources").join("app")), &install), neutral_dir());
        assert_eq!(safe_cwd(Some(&install), &install), neutral_dir());
        assert_eq!(safe_cwd(None, &install), neutral_dir());
        assert!(!inside(&neutral_dir(), &install));
    }

    #[test]
    fn outward_launches_leave_the_install_folder() {
        // This test exe's own folder stands in for the install folder.
        let install = own_install_dir().unwrap();
        let mut c = std::process::Command::new("x");
        c.current_dir(install.join("resources"));
        outward_cwd(&mut c);
        assert_eq!(c.get_current_dir(), Some(neutral_dir().as_path()));
        let elsewhere = std::env::temp_dir();
        let mut c = std::process::Command::new("x");
        c.current_dir(&elsewhere);
        outward_cwd(&mut c);
        assert_eq!(c.get_current_dir(), Some(elsewhere.as_path()));
    }

    #[test]
    fn finds_a_child_whose_working_folder_is_inside() {
        let dir = std::env::temp_dir().join(format!("procown-holders-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("a.txt"), b"x").unwrap();
        #[cfg(windows)]
        let mut child = std::process::Command::new("cmd").args(["/c", "ping -n 30 127.0.0.1 >nul"]).current_dir(dir.join("sub")).spawn().unwrap();
        #[cfg(not(windows))]
        let mut child = std::process::Command::new("sleep").arg("30").current_dir(dir.join("sub")).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        let r = find(&dir, 100);
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&dir);
        let h = r.holders.iter().find(|h| h.pid == child.id()).expect("the child is listed");
        assert!(h.reasons.iter().any(|x| x == "working-folder"), "{:?}", h.reasons);
    }
}
