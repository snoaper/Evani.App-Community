// Crash files for the shell itself, local only (PARITY gap 16). Electron's
// Crashpad writes <crashDumps>/reports/<id>.dmp and crashReport.ts turns new
// .dmp files there into reports at the next start; the shell writes a
// minidump to the same place for a Rust panic (its message in the dump's
// comment stream) and for a native crash (an unhandled exception). The folder
// is <data folder>/Crashpad until the sidecar's crashReporter.start says
// where app.getPath('crashDumps') is (app.crashDir). Nothing is uploaded.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;

static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn install(profile: &Path) {
    *DIR.lock().unwrap() = Some(profile.join("Crashpad"));
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = format!("Rust panic: {info}");
        match sys::write_dump(None, &msg) {
            Some(p) => eprintln!("[shell] crash file: {}", p.display()),
            None => eprintln!("[shell] couldn't write a crash file"),
        }
        previous(info);
    }));
    sys::on_native_crash();
}

/// crashReporter.start: app.getPath('crashDumps') (made if missing).
pub fn set_dir(dir: &str) -> Result<Value, String> {
    if dir.is_empty() {
        return Err("no crash folder".into());
    }
    *DIR.lock().unwrap() = Some(PathBuf::from(dir));
    Ok(Value::Bool(true))
}

/// <crash folder>/reports/<an id like Crashpad's>.dmp
fn next_file() -> Option<PathBuf> {
    let dir = DIR.try_lock().ok()?.clone()?.join("reports");
    std::fs::create_dir_all(&dir).ok()?;
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let pid = std::process::id();
    Some(dir.join(format!("{:08x}-{:04x}-{:04x}-{:04x}-{:012x}.dmp", (n >> 32) as u32, (n >> 16) as u16, n as u16, pid as u16, (pid as u64) << 16 | (n as u64 & 0xffff))))
}

#[cfg(windows)]
mod sys {
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GENERIC_WRITE};
    use windows::Win32::Storage::FileSystem::{CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE};
    use windows::Win32::System::Diagnostics::Debug::{
        MiniDumpNormal, MiniDumpWriteDump, SetUnhandledExceptionFilter, CommentStreamA, EXCEPTION_POINTERS, MINIDUMP_EXCEPTION_INFORMATION, MINIDUMP_USER_STREAM, MINIDUMP_USER_STREAM_INFORMATION,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId, GetCurrentThreadId};

    pub fn write_dump(exception: Option<*const EXCEPTION_POINTERS>, comment: &str) -> Option<PathBuf> {
        let file = super::next_file()?;
        let name: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            let h = CreateFileW(PCWSTR(name.as_ptr()), GENERIC_WRITE.0, FILE_SHARE_NONE, None, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, None).ok()?;
            let ex = exception.map(|p| MINIDUMP_EXCEPTION_INFORMATION { ThreadId: GetCurrentThreadId(), ExceptionPointers: p as *mut _, ClientPointers: false.into() });
            let mut text: Vec<u8> = comment.bytes().take(4000).collect();
            text.push(0);
            let mut stream = MINIDUMP_USER_STREAM { Type: CommentStreamA.0 as u32, BufferSize: text.len() as u32, Buffer: text.as_mut_ptr() as *mut _ };
            let streams = MINIDUMP_USER_STREAM_INFORMATION { UserStreamCount: 1, UserStreamArray: &mut stream };
            let ok = MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), h, MiniDumpNormal, ex.as_ref().map(|e| e as *const _), Some(&streams), None).is_ok();
            let _ = CloseHandle(h);
            if !ok {
                let _ = std::fs::remove_file(&file);
                return None;
            }
        }
        Some(file)
    }

    unsafe extern "system" fn filter(info: *const EXCEPTION_POINTERS) -> i32 {
        let code = if info.is_null() || (*info).ExceptionRecord.is_null() { 0 } else { (*(*info).ExceptionRecord).ExceptionCode.0 };
        let _ = write_dump(Some(info), &format!("native crash: exception 0x{code:08x}"));
        0 // EXCEPTION_CONTINUE_SEARCH: Windows ends the process as before
    }

    pub fn on_native_crash() {
        unsafe {
            SetUnhandledExceptionFilter(Some(filter));
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use std::path::PathBuf;

    /// No minidumps here yet: a text file with the message, under the same name.
    pub fn write_dump(_exception: Option<()>, comment: &str) -> Option<PathBuf> {
        let file = super::next_file()?;
        std::fs::write(&file, comment).ok()?;
        Some(file)
    }

    pub fn on_native_crash() {}
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_dump_lands_in_reports() {
        let d = std::env::temp_dir().join(format!("evani-crash-{}", std::process::id()));
        set_dir(&d.to_string_lossy()).unwrap();
        let f = sys::write_dump(None, "test").unwrap();
        assert!(f.starts_with(d.join("reports")) && f.extension().unwrap() == "dmp");
        let bytes = std::fs::read(&f).unwrap();
        assert_eq!(&bytes[..4], b"MDMP");
        let _ = std::fs::remove_dir_all(&d);
    }
}
