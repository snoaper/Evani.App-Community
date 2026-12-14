// Windows' one yes: ShellExecuteExW with the "runas" verb on this same program. Windows shows its own admin
// prompt; nothing here ever sends input to it or its secure desktop. A No comes back as ERROR_CANCELLED.

use std::io;
use std::mem::{size_of, zeroed};
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SHELLEXECUTEINFOW};

use super::{wide, Handle};

const SEE_MASK_NOCLOSEPROCESS: u32 = 0x0000_0040;
const SEE_MASK_NOASYNC: u32 = 0x0000_0100;
const SEE_MASK_FLAG_NO_UI: u32 = 0x0000_0400;
const SW_HIDE: i32 = 0;
pub const ERROR_CANCELLED: i32 = 1223;

pub enum Launched {
    Started(Handle), // the elevated process (wait on it, read its id)
    Declined,        // Windows' prompt was answered No (or closed)
}

/// Starts `exe` with `args` through Windows' admin prompt. Blocks while the prompt is up.
pub fn run_as_admin(exe: &Path, args: &str) -> io::Result<Launched> {
    unsafe { CoInitializeEx(null_mut(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32) };
    let verb = wide("runas");
    let file = wide(&exe.to_string_lossy());
    let params = wide(args);
    let mut info: SHELLEXECUTEINFOW = unsafe { zeroed() };
    info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = params.as_ptr();
    info.nShow = SW_HIDE;
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let e = unsafe { GetLastError() } as i32;
        if e == ERROR_CANCELLED {
            return Ok(Launched::Declined);
        }
        return Err(io::Error::from_raw_os_error(e));
    }
    Handle::new(info.hProcess).map(Launched::Started).ok_or_else(|| io::Error::other("Windows started the helper but gave no handle to it"))
}
