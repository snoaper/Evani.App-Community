// Evani.App's own folder in ProgramData (%ProgramData% from Windows' known folder, never an environment variable):
//   Evani.App\admin-log\   the admin log (audit.rs)
//   Evani.App\bin\         the helper's own copies (S1): made by the elevated helper at the first approved session
//                          after their SHA-256 matched the one Evani.App's main process carries for its version, and
//                          from then on the only place the helper runs from (re-checked at every start)
//   Evani.App\switch\      on-<user SID>.json, written by the elevated helper when the owner switches the setting on in
//                          Evani.App's Settings (S6); removed when he switches it off with a session open
// Each folder belongs to Administrators (owner BA or SYSTEM), with a protected access list in which only SYSTEM and
// Administrators may change anything and the owner may read (and run the helper). ProgramData lets every user make
// folders, so one already there that isn't like that is REFUSED, never taken over: whatever made it may still hold a
// handle that could change it later (S4).

use std::io::{self, Write};
use std::mem::zeroed;
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{GetAce, GetSecurityDescriptorControl, SetKernelObjectSecurity, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL};
use windows_sys::Win32::Storage::FileSystem::{CreateDirectoryW, CreateFileW, GetFileInformationByHandle, MoveFileExW, BY_HANDLE_FILE_INFORMATION};

use super::pipe::Descriptor;
use super::{check, token, wide, Handle, Local};

const READ_CONTROL: u32 = 0x0002_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const WRITE_OWNER: u32 = 0x0008_0000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ: u32 = 0x1;
const FILE_SHARE_ALL: u32 = 0x7;
const CREATE_NEW: u32 = 1;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const OWNER_SECURITY_INFORMATION: u32 = 0x1;
const DACL_SECURITY_INFORMATION: u32 = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;
const SE_DACL_PROTECTED: u16 = 0x1000;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;

pub const SYSTEM: &str = "S-1-5-18";
/// What the owner (or anyone but SYSTEM and Administrators) may have on these folders and files: read and run.
pub const READ_RUN: u32 = 0x0012_00a9;

pub const ADMIN_EXE: &str = "evani-admin.exe";
pub const RISKY_EXE: &str = "evani-admin-risky-command.exe";

/// %ProgramData%\Evani.App.
pub fn root() -> io::Result<PathBuf> {
    Ok(super::audit::program_data()?.join("Evani.App"))
}

/// Folders: Administrators and SYSTEM may change them; the owner (`user`) may read and look inside.
pub fn folder_sddl(user: &str) -> String {
    format!("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;{user})")
}
/// Files: the same; the owner may read them (and run the helper's copies).
pub fn file_sddl(user: &str) -> String {
    format!("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;{user})")
}

/// Who owns an object and what its access list lets others do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Security {
    pub owner: String,
    pub protected: bool,
    pub allows: Vec<(String, u32)>, // (SID, rights) of each allow entry
    pub denies: usize,
}

/// Whether an object's security is Evani.App's own pattern: owned by Administrators or SYSTEM, its access list
/// protected (nothing inherited from ProgramData's "every user may add" entries), and nobody but Administrators and
/// SYSTEM allowed more than reading and running. Err says what is wrong, in plain words.
pub fn ours(s: &Security) -> Result<(), String> {
    if s.owner != token::ADMINISTRATORS && s.owner != SYSTEM {
        return Err(format!("it belongs to {} rather than to Administrators", s.owner));
    }
    if !s.protected {
        return Err("its access list is inherited, so others may change it".into());
    }
    for (sid, rights) in &s.allows {
        if sid != token::ADMINISTRATORS && sid != SYSTEM && rights & !READ_RUN != 0 {
            return Err(format!("{sid} may change it"));
        }
    }
    Ok(())
}

/// The owner and access list of an open file or folder.
pub fn security_of(h: &Handle) -> io::Result<Security> {
    let mut owner: *mut core::ffi::c_void = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sd: *mut core::ffi::c_void = null_mut();
    let r = unsafe { GetSecurityInfo(h.raw(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &mut owner, null_mut(), &mut dacl, null_mut(), &mut sd) };
    if r != 0 {
        return Err(io::Error::from_raw_os_error(r as i32));
    }
    let _free = Local(sd);
    let mut control = 0u16;
    let mut rev = 0u32;
    check(unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut rev) })?;
    let mut out = Security { owner: token::sid_string(owner)?, protected: control & SE_DACL_PROTECTED != 0, allows: vec![], denies: 0 };
    if dacl.is_null() {
        // No access list at all: everyone may do anything.
        out.allows.push(("S-1-1-0".into(), u32::MAX));
        return Ok(out);
    }
    let count = unsafe { (*dacl).AceCount } as u32;
    for i in 0..count {
        let mut ace: *mut core::ffi::c_void = null_mut();
        check(unsafe { GetAce(dacl, i, &mut ace) })?;
        let header = unsafe { &*(ace as *const ACE_HEADER) };
        if header.AceType == ACCESS_ALLOWED_ACE_TYPE {
            let a = unsafe { &*(ace as *const ACCESS_ALLOWED_ACE) };
            let sid = (&a.SidStart as *const u32) as *mut core::ffi::c_void;
            out.allows.push((token::sid_string(sid)?, a.Mask));
        } else if header.AceType == 1 {
            out.denies += 1;
        } else {
            // Anything else (an object or callback entry) isn't Evani.App's pattern.
            out.allows.push((format!("ace-type-{}", header.AceType), u32::MAX));
        }
    }
    Ok(out)
}

fn info(h: &Handle) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut i: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    check(unsafe { GetFileInformationByHandle(h.raw(), &mut i) })?;
    Ok(i)
}

fn open_plain(path: &Path, access: u32, dir: bool) -> io::Result<Handle> {
    let w = wide(&path.to_string_lossy());
    let h = Handle::new(unsafe { CreateFileW(w.as_ptr(), access, FILE_SHARE_ALL, std::ptr::null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null_mut()) })
        .ok_or_else(io::Error::last_os_error)?;
    let i = info(&h)?;
    let is_dir = i.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if i.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || is_dir != dir || (!dir && i.nNumberOfLinks != 1) {
        return Err(io::Error::other(format!("{} is not a plain {} (a link, or another kind of entry)", path.display(), if dir { "folder" } else { "file" })));
    }
    Ok(h)
}

/// Checks a folder or file without changing it (the un-elevated broker can do this too).
pub fn check_existing(path: &Path, dir: bool) -> Result<(), String> {
    let h = open_plain(path, READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE, dir).map_err(|e| e.to_string())?;
    let s = security_of(&h).map_err(|e| e.to_string())?;
    ours(&s).map_err(|why| format!("{} was made by something other than Evani.App's admin helper ({why})", path.display()))
}

/// Makes one folder, or keeps one that is already Evani.App's own (its access list then made exact again, for this
/// owner). One that something else made first is refused (S4).
pub fn ensure_folder(dir: &Path, user: &str) -> io::Result<()> {
    let sd = Descriptor::from_sddl(&folder_sddl(user))?;
    let sa = sd.attributes();
    let w = wide(&dir.to_string_lossy());
    let made = unsafe { CreateDirectoryW(w.as_ptr(), &sa) } != 0;
    if !made && unsafe { GetLastError() } != ERROR_ALREADY_EXISTS {
        return Err(io::Error::last_os_error());
    }
    let h = open_plain(dir, READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES | SYNCHRONIZE, true)?;
    if !made {
        let s = security_of(&h)?;
        if let Err(why) = ours(&s) {
            return Err(io::Error::other(format!(
                "{} was already there, made by something other than Evani.App's admin helper ({why}), so it won't be used. Delete that folder, then try again.",
                dir.display()
            )));
        }
    }
    check(unsafe { SetKernelObjectSecurity(h.raw(), OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd.ptr()) })
}

/// Evani.App's ProgramData folder and one folder in it, made or checked (elevated only).
pub fn ensure(sub: &str) -> io::Result<PathBuf> {
    let user = token::user_sid()?;
    let r = root()?;
    ensure_folder(&r, &user)?;
    let d = r.join(sub);
    ensure_folder(&d, &user)?;
    Ok(d)
}

/// Writes a new file with Evani.App's own security (owner Administrators, the owner reading), never through a link.
pub fn write_new(path: &Path, bytes: &[u8], user: &str) -> io::Result<()> {
    let sd = Descriptor::from_sddl(&file_sddl(user))?;
    let sa = sd.attributes();
    let w = wide(&path.to_string_lossy());
    let h = Handle::new(unsafe { CreateFileW(w.as_ptr(), GENERIC_WRITE | READ_CONTROL | WRITE_DAC | WRITE_OWNER | SYNCHRONIZE, FILE_SHARE_READ, &sa, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, null_mut()) })
        .ok_or_else(io::Error::last_os_error)?;
    // The owner given in the descriptor only holds when the token may name it: set it again, explicitly.
    let _ = unsafe { SetKernelObjectSecurity(h.raw(), OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd.ptr()) };
    let mut f = unsafe { std::fs::File::from_raw_handle(h.raw() as _) };
    std::mem::forget(h);
    f.write_all(bytes)?;
    f.sync_all()
}

fn replace(from: &Path, to: &Path) -> io::Result<()> {
    check(unsafe { MoveFileExW(wide(&from.to_string_lossy()).as_ptr(), wide(&to.to_string_lossy()).as_ptr(), MOVEFILE_REPLACE_EXISTING) })
}

/// The helper's two programs' expected SHA-256s (Evani.App's main process sends them; they are part of its version).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Expected {
    pub admin: String,
    pub risky: String,
}

/// S1: copies the helper's two programs from `src` (the folder they run from now, the per-user install) into
/// `bin`, each only after its bytes' SHA-256 matched the expected one, written from those same bytes (so nothing can
/// change between the check and the copy), then checked again where they now are. A mismatch copies nothing.
/// `user`: None in test mode (a plain folder, no Administrators-only security).
pub fn install(src: &Path, bin: &Path, want: &Expected, user: Option<&str>) -> Result<(), String> {
    let mut read = vec![];
    for (name, hash) in [(ADMIN_EXE, &want.admin), (RISKY_EXE, &want.risky)] {
        let bytes = std::fs::read(src.join(name)).map_err(|e| format!("couldn't read {name}: {e}"))?;
        let got = super::harden::sha256_hex(&bytes).ok_or("couldn't hash it")?;
        if !crate::proto::same_secret(&got, hash) {
            return Err(format!("{name} doesn't match the one this version of Evani.App was built with"));
        }
        read.push((name, bytes, hash));
    }
    let pid = std::process::id();
    for (name, bytes, _) in &read {
        let fresh = bin.join(format!("{name}.new-{pid}"));
        let _ = std::fs::remove_file(&fresh);
        match user {
            Some(u) => write_new(&fresh, bytes, u),
            None => std::fs::write(&fresh, bytes),
        }
        .map_err(|e| format!("couldn't copy {name}: {e}"))?;
        let dst = bin.join(name);
        // A copy still running (a helper from an earlier session) can be renamed, never overwritten.
        let old = bin.join(format!("{name}.old-{pid}"));
        if dst.exists() {
            let _ = replace(&dst, &old);
        }
        replace(&fresh, &dst).map_err(|e| format!("couldn't put {name} in place: {e}"))?;
        let _ = std::fs::remove_file(&old);
    }
    for (name, _, hash) in &read {
        let got = super::harden::sha256_file(&bin.join(name)).unwrap_or_default();
        if !crate::proto::same_secret(&got, hash) {
            return Err(format!("the copy of {name} doesn't match after copying"));
        }
    }
    // Leftovers of earlier copies that were still running then.
    if let Ok(rd) = std::fs::read_dir(bin) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().contains(".old-") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(())
}

/// S1: a program running from Evani.App's protected bin folder: that folder and its parent are Evani.App's own
/// (Administrators', nobody else may change them), and so is the program file. Checked by the broker before it asks
/// Windows for anything, and by the elevated helper before it serves.
pub fn running_protected(exe: &Path) -> Result<(), String> {
    let r = root().map_err(|e| e.to_string())?;
    let bin = r.join("bin");
    let dir = exe.parent().ok_or("no folder")?;
    if !super::process::same_file(dir, &bin) {
        return Err(format!("it runs from {} rather than from Evani.App's protected folder {}", dir.display(), bin.display()));
    }
    check_existing(&r, true)?;
    check_existing(&bin, true)?;
    check_existing(exe, false)
}

// ---- The switch's record (S6) ----

pub fn marker_name(user_sid: &str) -> String {
    format!("on-{user_sid}.json")
}

/// The record says the owner switched it on in Evani.App's Settings, on this PC (`pc`, as Evani.App names it).
pub fn marker_ok(text: &str, pc: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text).ok().and_then(|v| v.get("pc").and_then(|p| p.as_str()).map(|p| p == pc)).unwrap_or(false)
}

/// Writes the record (elevated), replacing an older one.
pub fn write_marker(dir: &Path, user: Option<&str>, sid: &str, pc: &str, at: &str) -> io::Result<()> {
    let text = serde_json::json!({ "pc": pc, "at": at }).to_string();
    let path = dir.join(marker_name(sid));
    let fresh = dir.join(format!("{}.new-{}", marker_name(sid), std::process::id()));
    let _ = std::fs::remove_file(&fresh);
    match user {
        Some(u) => write_new(&fresh, text.as_bytes(), u)?,
        None => std::fs::write(&fresh, text.as_bytes())?,
    }
    replace(&fresh, &path)
}

/// Reads the record: present, Evani.App's own (when `secure`), and for this PC.
pub fn read_marker(dir: &Path, sid: &str, pc: &str, secure: bool) -> Result<(), String> {
    let path = dir.join(marker_name(sid));
    if secure {
        check_existing(&path, false)?;
    }
    let text = std::fs::read_to_string(&path).map_err(|_| "there is no record that it was switched on in Evani.App's Settings".to_string())?;
    if marker_ok(&text, pc) {
        Ok(())
    } else {
        Err("the record of the switch is for another PC".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const U: &str = "S-1-5-21-1-2-3-1001";
    const BA: &str = token::ADMINISTRATORS;

    #[test]
    fn only_evani_apps_own_pattern_passes() {
        let ok = Security { owner: BA.into(), protected: true, allows: vec![(SYSTEM.into(), 0x1f01ff), (BA.into(), 0x1f01ff), (U.into(), READ_RUN)], denies: 0 };
        assert_eq!(ours(&ok), Ok(()));
        // Made by the owner's own programs (ProgramData lets every user make a folder): its owner is the user.
        assert!(ours(&Security { owner: U.into(), ..ok.clone() }).unwrap_err().contains("belongs to"));
        // Still inheriting ProgramData's entries.
        assert!(ours(&Security { protected: false, ..ok.clone() }).unwrap_err().contains("inherited"));
        // Anyone else may write.
        let mut w = ok.clone();
        w.allows.push(("S-1-3-0".into(), 0x1f01ff));
        assert!(ours(&w).unwrap_err().contains("may change it"));
        let mut u = ok.clone();
        u.allows[2].1 |= 0x2; // the owner may add files
        assert!(ours(&u).is_err());
        assert_eq!(folder_sddl(U), format!("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;{U})"));
    }

    // S4 / N9: a folder made before the helper (here by this un-elevated test, as any program running as the owner
    // could) is refused, never taken over; nothing is written into it.
    #[test]
    fn a_folder_made_first_by_someone_else_is_refused() {
        let dir = std::env::temp_dir().join(format!("evani-admin-premade-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let user = token::user_sid().unwrap();
        let e = ensure_folder(&dir, &user).unwrap_err().to_string();
        assert!(e.contains("was already there, made by something other than Evani.App"), "{e}");
        assert!(check_existing(&dir, true).unwrap_err().contains("made by something other"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "nothing was written into it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_copies_only_matching_programs() {
        let base = std::env::temp_dir().join(format!("evani-admin-install-{}", std::process::id()));
        let (src, bin) = (base.join("src"), base.join("bin"));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(src.join(ADMIN_EXE), b"admin").unwrap();
        std::fs::write(src.join(RISKY_EXE), b"risky").unwrap();
        let h = |b: &[u8]| crate::win::harden::sha256_hex(b).unwrap();
        // A swapped program: nothing is copied.
        let wrong = Expected { admin: h(b"admin"), risky: h(b"other") };
        assert!(install(&src, &bin, &wrong, None).unwrap_err().contains("doesn't match"));
        assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 0);
        let right = Expected { admin: h(b"admin"), risky: h(b"risky") };
        install(&src, &bin, &right, None).unwrap();
        assert_eq!(std::fs::read(bin.join(ADMIN_EXE)).unwrap(), b"admin");
        assert_eq!(std::fs::read(bin.join(RISKY_EXE)).unwrap(), b"risky");
        // Again, over the old copies.
        install(&src, &bin, &right, None).unwrap();
        assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 2, "no leftovers");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_switch_record() {
        let dir = std::env::temp_dir().join(format!("evani-admin-switch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(read_marker(&dir, U, "pc|me", false).is_err());
        write_marker(&dir, None, U, "pc|me", "2026-11-17T10:00:00Z").unwrap();
        assert_eq!(read_marker(&dir, U, "pc|me", false), Ok(()));
        assert!(read_marker(&dir, U, "other|me", false).is_err());
        assert!(!marker_ok("not json", "pc|me"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
