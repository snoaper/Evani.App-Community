// This program's own Authenticode signature. Release builds are signed (CN=Snoaper, rust-shell/scripts/sign.mjs);
// Restart & update's own builds and test builds are not. A signature that no longer matches the file (it was
// changed after signing) stops both halves: the helper is never started, and never runs anything.

use std::mem::{size_of, zeroed};
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::core::GUID;
use windows_sys::Win32::Security::WinTrust::{WinVerifyTrust, WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CHOICE_FILE, WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE};

use super::wide;

// WINTRUST_ACTION_GENERIC_VERIFY_V2
const GENERIC_VERIFY_V2: GUID = GUID::from_u128(0x00aac56b_cd44_11d0_8cc2_00c04fc295ee);
const TRUST_E_NOSIGNATURE: i32 = 0x800B_0100_u32 as i32;
const TRUST_E_SUBJECT_FORM_UNKNOWN: i32 = 0x800B_0003_u32 as i32;
const TRUST_E_PROVIDER_UNKNOWN: i32 = 0x800B_0001_u32 as i32;
const WTD_CACHE_ONLY_URL_RETRIEVAL: u32 = 0x1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signed {
    Signed,
    Unsigned,
    Invalid,
}

impl Signed {
    pub fn word(self) -> &'static str {
        match self {
            Signed::Signed => "signed",
            Signed::Unsigned => "unsigned",
            Signed::Invalid => "invalid",
        }
    }
}

pub fn signature(file: &Path) -> Signed {
    let path = wide(&file.to_string_lossy());
    let mut fi: WINTRUST_FILE_INFO = unsafe { zeroed() };
    fi.cbStruct = size_of::<WINTRUST_FILE_INFO>() as u32;
    fi.pcwszFilePath = path.as_ptr();
    let mut data: WINTRUST_DATA = unsafe { zeroed() };
    data.cbStruct = size_of::<WINTRUST_DATA>() as u32;
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.Anonymous.pFile = &mut fi;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    let mut action = GENERIC_VERIFY_V2;
    let r = unsafe { WinVerifyTrust(null_mut(), &mut action, (&mut data as *mut WINTRUST_DATA).cast()) };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe { WinVerifyTrust(null_mut(), &mut action, (&mut data as *mut WINTRUST_DATA).cast()) };
    match r {
        0 => Signed::Signed,
        TRUST_E_NOSIGNATURE | TRUST_E_SUBJECT_FORM_UNKNOWN | TRUST_E_PROVIDER_UNKNOWN => Signed::Unsigned,
        _ => Signed::Invalid,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_test_build_is_unsigned_not_invalid() {
        // A test build of this crate is never signed (Windows' own programs are mostly catalog-signed, which this
        // embedded-signature check reads as unsigned, so they prove nothing here).
        assert_eq!(signature(&std::env::current_exe().unwrap()), Signed::Unsigned);
    }
}
