// Who this process is.

use std::io;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_ALL_ASSIGNED, HANDLE, LUID};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::{
    AdjustTokenPrivileges, GetTokenInformation, LookupPrivilegeValueW, TokenElevation, TokenElevationType, TokenGroups, TokenUser, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED, SID_AND_ATTRIBUTES,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_ELEVATION, TOKEN_GROUPS, TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::{check, from_wide_ptr, wide, Handle, Local};

pub const ADMINISTRATORS: &str = "S-1-5-32-544";

fn own_token(access: u32) -> io::Result<Handle> {
    let mut h: HANDLE = null_mut();
    check(unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut h) })?;
    Handle::new(h).ok_or_else(io::Error::last_os_error)
}

fn info(token: &Handle, class: i32) -> io::Result<Vec<u64>> {
    let mut need = 0u32;
    unsafe { GetTokenInformation(token.raw(), class, null_mut(), 0, &mut need) };
    if need == 0 {
        return Err(io::Error::last_os_error());
    }
    // u64 cells keep the buffer aligned for the structs read from it.
    let mut buf = vec![0u64; (need as usize).div_ceil(8)];
    check(unsafe { GetTokenInformation(token.raw(), class, buf.as_mut_ptr().cast(), (buf.len() * 8) as u32, &mut need) })?;
    Ok(buf)
}

pub fn sid_string(sid: *mut core::ffi::c_void) -> io::Result<String> {
    let mut p: *mut u16 = null_mut();
    check(unsafe { ConvertSidToStringSidW(sid, &mut p) })?;
    let _free = Local(p.cast());
    Ok(unsafe { from_wide_ptr(p) })
}

/// This process's user, as a SID string ("S-1-5-21-…").
pub fn user_sid() -> io::Result<String> {
    let t = own_token(TOKEN_QUERY)?;
    let buf = info(&t, TokenUser)?;
    let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    sid_string(user.User.Sid)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elevation {
    Default, // no split token: a standard user, or Windows' prompts off
    Full,    // running as administrator
    Limited, // an administrator with Windows' prompts, running as the user (the normal case)
}

pub fn elevation_type() -> io::Result<Elevation> {
    let t = own_token(TOKEN_QUERY)?;
    let buf = info(&t, TokenElevationType)?;
    Ok(match unsafe { *(buf.as_ptr() as *const i32) } {
        2 => Elevation::Full,
        3 => Elevation::Limited,
        _ => Elevation::Default,
    })
}

pub fn is_elevated() -> bool {
    let Ok(t) = own_token(TOKEN_QUERY) else { return false };
    let mut e: TOKEN_ELEVATION = unsafe { zeroed() };
    let mut n = 0u32;
    let ok = unsafe { GetTokenInformation(t.raw(), TokenElevation, (&mut e as *mut TOKEN_ELEVATION).cast(), size_of::<TOKEN_ELEVATION>() as u32, &mut n) };
    ok != 0 && e.TokenIsElevated != 0
}

/// Whether the account is in Administrators (enabled, or "for deny only" in a split token).
pub fn in_administrators() -> io::Result<bool> {
    let t = own_token(TOKEN_QUERY)?;
    let buf = info(&t, TokenGroups)?;
    let groups = unsafe { &*(buf.as_ptr() as *const TOKEN_GROUPS) };
    let list: &[SID_AND_ATTRIBUTES] = unsafe { std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize) };
    Ok(list.iter().any(|g| sid_string(g.Sid).map(|s| s == ADMINISTRATORS).unwrap_or(false)))
}

/// Switches on one of this process's own privileges (an elevated administrator has them, switched off).
pub fn enable_privilege(name: &str) -> io::Result<()> {
    let t = own_token(TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY)?;
    let mut luid: LUID = unsafe { zeroed() };
    check(unsafe { LookupPrivilegeValueW(null(), wide(name).as_ptr(), &mut luid) })?;
    let tp = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }] };
    check(unsafe { AdjustTokenPrivileges(t.raw(), 0, &tp, 0, null_mut(), null_mut()) })?;
    if unsafe { GetLastError() } == ERROR_NOT_ALL_ASSIGNED {
        return Err(io::Error::from_raw_os_error(ERROR_NOT_ALL_ASSIGNED as i32));
    }
    Ok(())
}
