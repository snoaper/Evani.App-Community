// Where this program may load code from (M3 of the security review). Every half of it (the probe, the broker, the
// elevated helper) calls `early()` first thing in main, before anything else can load a DLL:
//   - DLLs it loads by name come from System32 only (SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)), never
//     from its own folder, the working folder or PATH, all of which jobs can write to; SetDllDirectoryW("") takes the
//     working folder out of the older search too, and SearchPathW looks in the system folders first;
//   - the loader prefers System32's copy of any DLL and refuses images from network shares or with a Low label
//     (the process's image-load mitigation);
//   - its own working folder is System32.
// The DLLs it imports when it starts (wintrust, bcrypt, ...) are resolved from System32 only too: the linker's
// /DEPENDENTLOADFLAG:0x800 (build.rs). tests/planted_dll.rs proves a DLL planted beside the program, or in its
// working folder, is never loaded.

use std::mem::size_of;

use windows_sys::Win32::Storage::FileSystem::SetSearchPathMode;
use windows_sys::Win32::System::LibraryLoader::{SetDefaultDllDirectories, SetDllDirectoryW, LOAD_LIBRARY_SEARCH_SYSTEM32};
use windows_sys::Win32::System::Threading::{ProcessImageLoadPolicy, SetProcessMitigationPolicy};

const BASE_SEARCH_PATH_ENABLE_SAFE_SEARCHMODE: u32 = 0x1;
const BASE_SEARCH_PATH_PERMANENT: u32 = 0x8000;
// PROCESS_MITIGATION_IMAGE_LOAD_POLICY's flags: NoRemoteImages, NoLowMandatoryLabelImages, PreferSystem32Images.
const IMAGE_LOAD_FLAGS: u32 = 0b111;

/// What `early()` managed to switch on (each is checked by the tests).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Hardened {
    pub system32_only: bool,
    pub no_dll_directory: bool,
    pub image_load_policy: bool,
    pub cwd_system32: bool,
}

pub fn early() -> Hardened {
    let mut h = Hardened::default();
    unsafe {
        h.system32_only = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) != 0;
        let empty = [0u16];
        h.no_dll_directory = SetDllDirectoryW(empty.as_ptr()) != 0;
        SetSearchPathMode(BASE_SEARCH_PATH_ENABLE_SAFE_SEARCHMODE | BASE_SEARCH_PATH_PERMANENT);
        let flags = IMAGE_LOAD_FLAGS;
        h.image_load_policy = SetProcessMitigationPolicy(ProcessImageLoadPolicy, (&flags as *const u32).cast(), size_of::<u32>()) != 0;
    }
    h.cwd_system32 = std::env::set_current_dir(super::run::system_dir()).is_ok();
    h
}

/// SHA-256 of some bytes, by Windows' own CNG (bcrypt.dll's built-in SHA-256 handle), as lower-case hex.
pub fn sha256_hex(data: &[u8]) -> Option<String> {
    use windows_sys::Win32::Security::Cryptography::BCryptHash;
    // BCRYPT_SHA256_ALG_HANDLE, a pseudo-handle (Windows 10 and later): nothing to open or close.
    let alg = 0x0000_0041usize as *mut core::ffi::c_void;
    let mut out = [0u8; 32];
    // BCryptHash takes at most u32::MAX bytes at once; the programs hashed here are a few MB.
    let len = u32::try_from(data.len()).ok()?;
    let st = unsafe { BCryptHash(alg, std::ptr::null(), 0, data.as_ptr(), len, out.as_mut_ptr(), 32) };
    (st == 0).then(|| crate::proto::to_hex(&out))
}

/// The fingerprint Evani.App and the phone give a command or a job's purpose (adminJobs.ts commandHashOf, tweetnacl's
/// nacl.hash): the first 32 bytes of SHA-512, by Windows' own CNG, as lower-case hex.
pub fn fingerprint_hex(data: &[u8]) -> Option<String> {
    use windows_sys::Win32::Security::Cryptography::BCryptHash;
    // BCRYPT_SHA512_ALG_HANDLE, a pseudo-handle (Windows 10 and later).
    let alg = 0x0000_0061usize as *mut core::ffi::c_void;
    let mut out = [0u8; 64];
    let len = u32::try_from(data.len()).ok()?;
    let st = unsafe { BCryptHash(alg, std::ptr::null(), 0, data.as_ptr(), len, out.as_mut_ptr(), 64) };
    (st == 0).then(|| crate::proto::to_hex(&out[..32]))
}

/// A file's SHA-256 (hex), read in one go.
pub fn sha256_file(path: &std::path::Path) -> Option<String> {
    std::fs::read(path).ok().and_then(|b| sha256_hex(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_the_standard_vectors() {
        assert_eq!(sha256_hex(b"").as_deref(), Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
        assert_eq!(sha256_hex(b"abc").as_deref(), Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    }

    #[test]
    fn fingerprint_is_the_first_half_of_sha512() {
        // SHA-512("abc"), FIPS 180-2's vector: its first 32 bytes.
        assert_eq!(fingerprint_hex(b"abc").as_deref(), Some("ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a"));
    }

    #[test]
    fn early_switches_everything_on() {
        let h = early();
        assert!(h.system32_only && h.no_dll_directory && h.cwd_system32, "{h:?}");
        assert!(h.image_load_policy, "{h:?}");
        assert_eq!(std::env::current_dir().unwrap(), crate::win::run::system_dir());
    }
}
