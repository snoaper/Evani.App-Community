// The admin log: one JSON line per elevated command (a "run-start" line before it runs and a "run" line when it ends,
// S4), per refusal, per "No" in Windows' prompt that Evani.App reported, per set-up and per session start or end.
// Written by the elevated helper into %ProgramData%\Evani.App\admin-log, a folder owned by Administrators that the
// owner can read but not change, so no job (they run as the owner, un-elevated) can rewrite it. ProgramData comes
// from Windows' known folder, never an environment variable a job could set. The folders are made, or kept when
// they are already Evani.App's own, by protect.rs, which REFUSES a folder something else made first (S4); the month's
// file is opened without following links, and one with more than one name (a hard link planted to some other file)
// or that isn't Administrators' is set aside and a fresh one started.

use std::fs::File;
use std::io::{self, Write};
use std::mem::zeroed;
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

use windows_sys::Win32::Security::SetKernelObjectSecurity;
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, GetFileInformationByHandle, MoveFileExW, BY_HANDLE_FILE_INFORMATION};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::UI::Shell::{SHGetKnownFolderPath, FOLDERID_ProgramData};

use super::pipe::Descriptor;
use super::{check, from_wide_ptr, protect, token, wide, Handle};

const READ_CONTROL: u32 = 0x0002_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const WRITE_OWNER: u32 = 0x0008_0000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_APPEND_DATA: u32 = 0x4;
const FILE_SHARE_READ: u32 = 0x1;
const OPEN_ALWAYS: u32 = 4;
const CREATE_NEW: u32 = 1;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const OWNER_SECURITY_INFORMATION: u32 = 0x1;
const DACL_SECURITY_INFORMATION: u32 = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;
const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;

/// %ProgramData%, from Windows' known folder.
pub fn program_data() -> io::Result<PathBuf> {
    let mut p: *mut u16 = null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramData, 0, null_mut(), &mut p) };
    let s = unsafe { from_wide_ptr(p) };
    unsafe { CoTaskMemFree(p.cast()) };
    if hr != 0 || s.is_empty() {
        return Err(io::Error::other(format!("ProgramData isn't known ({hr:#x})")));
    }
    Ok(PathBuf::from(s))
}

pub fn default_folder() -> io::Result<PathBuf> {
    Ok(protect::root()?.join("admin-log"))
}

pub use protect::{file_sddl, folder_sddl};

fn info(h: &Handle) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut i: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    check(unsafe { GetFileInformationByHandle(h.raw(), &mut i) })?;
    Ok(i)
}

fn secure(h: &Handle, sd: &Descriptor) -> io::Result<()> {
    check(unsafe { SetKernelObjectSecurity(h.raw(), OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd.ptr()) })
}

pub struct AuditLog {
    folder: PathBuf,
    user: String,
}

impl AuditLog {
    /// The log in `folder` (its parent, Evani.App's own ProgramData folder, is made or checked too). A folder
    /// something else made first is refused (protect.rs ensure_folder): no elevated command runs without the log.
    pub fn open(folder: PathBuf) -> io::Result<AuditLog> {
        let user = token::user_sid()?;
        if let Some(parent) = folder.parent() {
            protect::ensure_folder(parent, &user)?;
        }
        protect::ensure_folder(&folder, &user)?;
        Ok(AuditLog { folder, user })
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    fn month_file(&self) -> PathBuf {
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let (y, m) = year_month(secs);
        self.folder.join(format!("admin-{y:04}-{m:02}.jsonl"))
    }

    fn open_file(&self, path: &Path, disposition: u32) -> io::Result<Handle> {
        let sd = Descriptor::from_sddl(&file_sddl(&self.user))?;
        let sa = sd.attributes();
        let w = wide(&path.to_string_lossy());
        let h = Handle::new(unsafe {
            CreateFileW(w.as_ptr(), FILE_APPEND_DATA | READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ, &sa, disposition, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, null_mut())
        })
        .ok_or_else(io::Error::last_os_error)?;
        let i = info(&h)?;
        if i.nNumberOfLinks != 1 || i.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(io::Error::other("not a plain file"));
        }
        // An existing month file must be Administrators' own (in a folder only they can write, nothing else could
        // have made it; this is the belt to that brace).
        if disposition != CREATE_NEW {
            let s = protect::security_of(&h)?;
            protect::ours(&s).map_err(io::Error::other)?;
        }
        secure(&h, &sd)?;
        Ok(h)
    }

    /// Appends one line.
    pub fn write(&self, line: &serde_json::Value) -> io::Result<()> {
        let path = self.month_file();
        let h = match self.open_file(&path, OPEN_ALWAYS) {
            Ok(h) => h,
            Err(_) => {
                // Something else stands at the month's name (a link, a folder): set it aside and start a fresh file.
                let aside = path.with_extension(format!("untrusted-{}", std::process::id()));
                unsafe { MoveFileExW(wide(&path.to_string_lossy()).as_ptr(), wide(&aside.to_string_lossy()).as_ptr(), MOVEFILE_REPLACE_EXISTING) };
                self.open_file(&path, CREATE_NEW)?
            }
        };
        let mut f = unsafe { File::from_raw_handle(h.raw() as _) };
        std::mem::forget(h); // the File closes it now
        let mut text = serde_json::to_string(line).unwrap_or_default();
        text.push('\n');
        f.write_all(text.as_bytes())?;
        f.flush()
    }
}

/// The calendar year and month of a moment (seconds since 1970, UTC).
pub fn year_month(secs: u64) -> (i64, u32) {
    let days = (secs / 86_400) as i64;
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m)
}

/// An ISO time for a log line (UTC, seconds).
pub fn iso_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (y, m) = year_month(secs);
    let days = (secs / 86_400) as i64;
    // The day of the month: days since the month began.
    let first = days_from_civil(y, m);
    let d = days - first + 1;
    let s = secs % 86_400;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", s / 3600, (s / 60) % 60, s % 60)
}

fn days_from_civil(y: i64, m: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn months_and_times() {
        assert_eq!(year_month(0), (1970, 1));
        assert_eq!(year_month(1_795_000_000), (2026, 11)); // 2026-11-18
        assert_eq!(year_month(951_782_400), (2000, 2)); // 2000-02-29
        assert!(iso_now().ends_with('Z') && iso_now().len() == 20);
    }

    #[test]
    fn only_administrators_may_change_it() {
        let f = folder_sddl("S-1-5-21-9");
        assert!(f.starts_with("O:BAD:P("), "{f}");
        assert!(f.contains("(A;OICI;0x1200a9;;;S-1-5-21-9)"), "{f}");
        assert!(!f.contains("WD") && !f.contains(";BU)") && !f.contains(";AU)"), "{f}");
        assert!(file_sddl("S-1-5-21-9").contains("(A;;0x1200a9;;;S-1-5-21-9)"));
        assert!(program_data().unwrap().is_dir());
    }
}
