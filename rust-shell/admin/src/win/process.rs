// Other processes: the peer at the other end of the pipe, Evani.App's main process, their programs.

use std::io;
use std::mem::{size_of, zeroed};
use std::path::{Path, PathBuf};
use std::ptr::null;

use windows_sys::Win32::Foundation::{FILETIME, HANDLE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, WaitForMultipleObjects};

use super::{check, wide, Handle};

pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
pub const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

/// A process, opened only to wait on it and read its program and start time.
pub fn open(pid: u32) -> io::Result<Handle> {
    Handle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) }).ok_or_else(io::Error::last_os_error)
}

pub fn image_path(h: HANDLE) -> io::Result<PathBuf> {
    let mut buf = vec![0u16; 32_768];
    let mut len = buf.len() as u32;
    check(unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) })?;
    Ok(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
}

/// A file's identity: its volume and its file index (the same file however its path is written, through any link).
pub fn file_id(path: &Path) -> io::Result<(u32, u64)> {
    let w = wide(&path.to_string_lossy());
    let h = Handle::new(unsafe { CreateFileW(w.as_ptr(), FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, std::ptr::null_mut()) })
        .ok_or_else(io::Error::last_os_error)?;
    let mut i: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    check(unsafe { GetFileInformationByHandle(h.raw(), &mut i) })?;
    Ok((i.dwVolumeSerialNumber, ((i.nFileIndexHigh as u64) << 32) | i.nFileIndexLow as u64))
}

pub fn same_file(a: &Path, b: &Path) -> bool {
    matches!((file_id(a), file_id(b)), (Ok(x), Ok(y)) if x == y)
}

/// A process's parent's id (as Windows recorded it when the process started), or None when it's gone.
pub fn parent_pid(pid: u32) -> Option<u32> {
    let snap = Handle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })?;
    let mut e: PROCESSENTRY32W = unsafe { zeroed() };
    e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    if unsafe { Process32FirstW(snap.raw(), &mut e) } == 0 {
        return None;
    }
    loop {
        if e.th32ProcessID == pid {
            return Some(e.th32ParentProcessID);
        }
        if unsafe { Process32NextW(snap.raw(), &mut e) } == 0 {
            return None;
        }
    }
}

/// When a process started (100 ns ticks): a parent must have started before its child (a reused id hasn't).
pub fn start_time(h: HANDLE) -> io::Result<u64> {
    let (mut c, mut e, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) = unsafe { (zeroed(), zeroed(), zeroed(), zeroed()) };
    check(unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) })?;
    Ok(((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64)
}

pub enum Waited {
    Signalled(usize),
    Timeout,
}

/// Waits until one of the handles is signalled, or the time is up (u32::MAX: no limit).
pub fn wait_any(handles: &[HANDLE], ms: u32) -> io::Result<Waited> {
    // Windows refuses a wait on no handles at all: nothing to wait for is a plain pause (never an endless one).
    if handles.is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(u64::from(ms.min(60_000))));
        return Ok(Waited::Timeout);
    }
    let r = unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, ms) };
    if r == WAIT_TIMEOUT {
        Ok(Waited::Timeout)
    } else if r == WAIT_FAILED {
        Err(io::Error::last_os_error())
    } else if r >= WAIT_OBJECT_0 && r < WAIT_OBJECT_0 + handles.len() as u32 {
        Ok(Waited::Signalled((r - WAIT_OBJECT_0) as usize))
    } else {
        // An abandoned mutex: never one of ours.
        Ok(Waited::Signalled(0))
    }
}

pub fn alive(h: HANDLE) -> bool {
    matches!(wait_any(&[h], 0), Ok(Waited::Timeout))
}

/// Holds a file open so that, until the handle closes, nobody can change, rename or delete it (only read it): the
/// broker holds both of the helper's programs while Evani.App checks them and Windows starts one (S1).
pub fn lock_file(path: &Path) -> io::Result<Handle> {
    const GENERIC_READ: u32 = 0x8000_0000;
    const FILE_SHARE_READ: u32 = 0x1;
    let w = wide(&path.to_string_lossy());
    Handle::new(unsafe { CreateFileW(w.as_ptr(), GENERIC_READ, FILE_SHARE_READ, null(), OPEN_EXISTING, 0, std::ptr::null_mut()) }).ok_or_else(io::Error::last_os_error)
}

/// The process at the far end of this process's standard input, when it is a pipe: the one that made the pipe
/// (Node and .NET both make it in the parent and hand the child the other end). S2: Windows lets a program name
/// any process it can open as a new process's parent, but not make that process feed the new one's input.
pub fn stdin_server_pid() -> Option<u32> {
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    let h = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    if h.is_null() || h == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
        return None;
    }
    let mut pid = 0u32;
    (unsafe { GetNamedPipeServerProcessId(h, &mut pid) } != 0 && pid != 0).then_some(pid)
}

pub const MAIN_NAMES: [&str; 2] = ["evani-node.exe", "node.exe"];
pub const SHELL_NAME: &str = "evani-shell.exe";

/// Whether a program and its parent look like Evani.App's main process and its shell: `<install>\evani-node.exe`
/// (or node.exe) started by `<install>\evani-shell.exe` from the same folder (S2's parent checks). Pure: the
/// paths come from Windows (process::image_path), the comparison is here.
pub fn main_and_shell_ok(main_image: &Path, shell_image: &Path, same_shell_file: impl Fn(&Path, &Path) -> bool) -> Result<(), String> {
    let name = main_image.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !MAIN_NAMES.contains(&name.as_str()) {
        return Err(format!("the process named as Evani.App is {name}, not Evani.App's main program"));
    }
    let dir = main_image.parent().ok_or("no folder")?;
    let shell = dir.join(SHELL_NAME);
    if !same_shell_file(shell_image, &shell) {
        return Err(format!("the process named as Evani.App wasn't started by {} from its own folder", SHELL_NAME));
    }
    Ok(())
}

/// S2: the process `app` is Evani.App's main process: its program (main_and_shell_ok), started by a shell that is
/// still running and started before it.
pub fn is_evani_main(app: HANDLE, app_pid: u32) -> Result<(), String> {
    let main_image = image_path(app).map_err(|e| format!("can't read the program of the process named as Evani.App: {e}"))?;
    let shell_pid = parent_pid(app_pid).ok_or("the process named as Evani.App has no parent")?;
    let shell = open(shell_pid).map_err(|e| format!("can't open Evani.App's shell: {e}"))?;
    let shell_image = image_path(shell.raw()).map_err(|e| format!("can't read Evani.App's shell's program: {e}"))?;
    main_and_shell_ok(&main_image, &shell_image, same_file)?;
    match (start_time(shell.raw()), start_time(app)) {
        (Ok(s), Ok(a)) if s <= a => Ok(()),
        _ => Err("Evani.App's shell started after it (a process id reused)".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_evani_apps_main_program_started_by_its_shell_counts() {
        let same = |a: &Path, b: &Path| a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy());
        let main = Path::new(r"C:\Users\x\AppData\Local\Evani.App\evani-node.exe");
        let shell = Path::new(r"C:\Users\x\AppData\Local\Evani.App\evani-shell.exe");
        assert_eq!(main_and_shell_ok(main, shell, same), Ok(()));
        assert_eq!(main_and_shell_ok(Path::new(r"C:\Users\x\AppData\Local\Evani.App\node.exe"), shell, same), Ok(()));
        // Another program naming itself Evani.App.
        assert!(main_and_shell_ok(Path::new(r"C:\Users\x\Downloads\rogue.exe"), shell, same).is_err());
        // Evani.App's own node, but started by something else (a program running it with its own script).
        assert!(main_and_shell_ok(main, Path::new(r"C:\Windows\System32\cmd.exe"), same).is_err());
        // A shell from another folder.
        assert!(main_and_shell_ok(main, Path::new(r"C:\copy\evani-shell.exe"), same).is_err());
    }

    #[test]
    fn a_locked_file_cant_be_changed_renamed_or_deleted() {
        let dir = std::env::temp_dir().join(format!("evani-admin-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("evani-admin.exe");
        std::fs::write(&f, b"x").unwrap();
        let lock = lock_file(&f).unwrap();
        assert!(std::fs::OpenOptions::new().write(true).open(&f).is_err(), "written while locked");
        assert!(std::fs::rename(&f, dir.join("moved.exe")).is_err(), "renamed while locked");
        assert!(std::fs::remove_file(&f).is_err(), "deleted while locked");
        assert_eq!(std::fs::read(&f).unwrap(), b"x", "still readable (Evani.App hashes it)");
        // Its folder can't be renamed away either while a file in it is held.
        let moved = std::env::temp_dir().join(format!("evani-admin-lock-moved-{}", std::process::id()));
        assert!(std::fs::rename(&dir, &moved).is_err(), "its folder was renamed while locked");
        drop(lock);
        std::fs::remove_file(&f).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
