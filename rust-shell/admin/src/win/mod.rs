// The Windows parts of the admin helper. Each file is one concern:
//   token    who this process is: its user, whether it is elevated, Administrators, privileges
//   process  other processes: open, image path, same file as ours, parent, start time, waits
//   pipe     the session's pipe: its security (the owner only, Medium, no network), overlapped I/O, peers
//   elevate  Windows' one yes: ShellExecuteExW "runas" on this same program
//   run      one command in a job object of its own, its output kept, killed on timeout or teardown
//   trust    this program's own Authenticode signature (its own word about itself: never proof, see S1)
//   harden   where it may load code from (System32 only), its working folder, SHA-256 (M3)
//   protect  Evani.App's own ProgramData folders: the helper's protected copies, the switch's record (S1, S4, S6)
//   vouch    asking Evani.App's main process whether it started this broker (S2)
//   audit    the admin log: a folder only administrators can write, readable by the owner
//   probe    can it work here (Windows' prompts, Administrator protection, the account)
//   firewall the one-time set-up's narrow program rules

pub mod audit;
pub mod elevate;
pub mod firewall;
pub mod harden;
pub mod pipe;
pub mod probe;
pub mod process;
pub mod protect;
pub mod run;
pub mod token;
pub mod trust;
pub mod vouch;

use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::OsStrExt;

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};

/// An owned Win32 handle, closed on drop.
pub struct Handle(HANDLE);
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Handle {
    pub fn new(h: HANDLE) -> Option<Handle> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Handle(h))
        }
    }
    pub fn raw(&self) -> HANDLE {
        self.0
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// Memory Windows allocated with LocalAlloc (a security descriptor from SDDL, a SID string), freed on drop.
pub struct Local(pub *mut core::ffi::c_void);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

pub fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

/// A NUL-terminated wide string Windows gave us.
pub unsafe fn from_wide_ptr(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let mut n = 0;
    while *p.add(n) != 0 {
        n += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
}

pub fn check(b: i32) -> io::Result<()> {
    if b == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// This program's own path.
pub fn own_exe() -> io::Result<std::path::PathBuf> {
    std::env::current_exe()
}
