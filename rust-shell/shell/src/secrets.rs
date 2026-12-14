// Secrets: Electron's safeStorage (bridge/shim/secrets.cjs), compatible with
// Electron's own format, so the secrets Evani.App stored stay readable and the
// Electron copy can still read new ones (PARITY gap 12).
//
// Rust only fetches the key; Node's crypto does the cipher (secrets.cjs):
//   Windows  <userData>/Local State's os_crypt.encrypted_key is
//            base64("DPAPI" + a DPAPI blob of a 32-byte key). Values are
//            "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag.
//            With no key yet, one is made exactly as Chromium does (random
//            32 bytes, DPAPI, written into Local State), so Electron reads it too.
//   macOS    the Keychain item "<app name> Safe Storage" (account "<app
//            name>") holds a password; the key is PBKDF2-SHA1(password,
//            "saltysalt", 1003 rounds, 16 bytes), values "v10" + AES-128-CBC
//            (IV of 16 spaces). With no item yet, one is made as Chromium does
//            (16 random bytes, base64). Compiled here; run in trial d.
//
// The key is read once in setup(), before the sidecar starts; the sidecar
// fetches it with "secret.key" before the app's code runs (the API is
// synchronous, so the shim must have it before app 'ready').
//
// Owner: the data/app worker (DECISIONS.md S8).

use std::path::Path;
use std::sync::{Arc, OnceLock};

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Builder, Wry};

use crate::link::Reply;
use crate::router::not_available;
use crate::shell::Shell;

pub const PREFIX: &str = "secret.";

/// What the sidecar needs to encrypt and decrypt like Electron.
#[derive(Clone, Debug, PartialEq)]
#[allow(dead_code)] // each platform makes only its own kind
pub enum SafeKey {
    /// Windows: the 32-byte AES-256-GCM key.
    WinGcm(Vec<u8>),
    /// macOS: the Keychain password (the shim derives the AES-128 key).
    MacPassword(String),
}

static KEY: OnceLock<Result<SafeKey, String>> = OnceLock::new();

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    b
}

pub fn setup(_app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
    let got = KEY.get_or_init(|| load_key(&shell.cfg.profile, &app_name(shell.cfg.packaged)));
    if let Err(e) = got {
        eprintln!("[shell] safeStorage isn't available: {e}");
    }
    Ok(())
}

/// The name Electron's app has (its Keychain item and its singleton mutex):
/// an installed copy is "Evani.App" (package.json productName); a dev run of
/// Electron on a script is "Electron".
pub fn app_name(packaged: bool) -> String {
    if packaged { "Evani.App" } else { "Electron" }.to_string()
}

pub fn call(_app: &AppHandle, _shell: &Arc<Shell>, name: &str, _args: Value, reply: Reply) {
    match name {
        "key" => reply.ok(match KEY.get() {
            Some(Ok(k)) => key_json(k),
            Some(Err(e)) => json!({ "available": false, "error": e }),
            None => json!({ "available": false, "error": "not loaded" }),
        }),
        _ => reply.err(not_available(PREFIX, name)),
    }
}

fn key_json(k: &SafeKey) -> Value {
    let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
    match k {
        SafeKey::WinGcm(key) => json!({ "available": true, "scheme": "win-gcm", "key": b64(key) }),
        SafeKey::MacPassword(p) => json!({ "available": true, "scheme": "mac-cbc", "password": p }),
    }
}

// ---- Windows: Local State and DPAPI ----

#[cfg_attr(not(windows), allow(dead_code))]
const DPAPI_PREFIX: &[u8] = b"DPAPI";

/// The key from <profile>/Local State, made and saved there first if missing.
#[cfg(windows)]
pub fn load_key(profile: &Path, _app_name: &str) -> Result<SafeKey, String> {
    let file = profile.join("Local State");
    let mut state: Value = match std::fs::read_to_string(&file) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("Local State isn't readable JSON: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("couldn't read Local State: {e}")),
    };
    if let Some(enc) = state.pointer("/os_crypt/encrypted_key").and_then(Value::as_str) {
        let raw = base64::engine::general_purpose::STANDARD.decode(enc).map_err(|_| "os_crypt.encrypted_key isn't base64".to_string())?;
        let blob = raw.strip_prefix(DPAPI_PREFIX).ok_or("os_crypt.encrypted_key doesn't start with DPAPI")?;
        let key = win::unprotect(blob)?;
        if key.len() != 32 {
            return Err(format!("the os_crypt key is {} bytes, not 32", key.len()));
        }
        return Ok(SafeKey::WinGcm(key));
    }
    // As Chromium's OSCrypt does on first use: a random key, DPAPI, saved.
    let mut key = vec![0u8; 32];
    win::random(&mut key)?;
    let mut stored = DPAPI_PREFIX.to_vec();
    stored.extend(win::protect(&key)?);
    let enc = base64::engine::general_purpose::STANDARD.encode(stored);
    if !state.is_object() {
        state = json!({});
    }
    let obj = state.as_object_mut().unwrap();
    let os = obj.entry("os_crypt").or_insert_with(|| json!({}));
    if !os.is_object() {
        *os = json!({});
    }
    os["encrypted_key"] = Value::String(enc);
    write_atomic(&file, serde_json::to_string(&state).unwrap().as_bytes())?;
    eprintln!("[shell] made a new safeStorage key in Local State");
    Ok(SafeKey::WinGcm(key))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn write_atomic(file: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = file.with_extension(format!("evani-{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("couldn't write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("couldn't save {}: {e}", file.display())
    })
}

#[cfg(windows)]
pub mod win {
    use windows::core::w;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG, CRYPT_INTEGER_BLOB};

    fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
        unsafe {
            let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        }
        v
    }

    /// CryptUnprotectData, as Chromium calls it (no entropy, no prompt).
    pub fn unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB { cbData: blob.len() as u32, pbData: blob.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB::default();
        unsafe { CryptUnprotectData(&input, None, None, None, None, 0, &mut out) }.map_err(|e| format!("DPAPI couldn't unlock the key (another Windows user's profile?): {e}"))?;
        Ok(take(out))
    }

    /// CryptProtectData, as Chromium calls it (an empty description).
    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB::default();
        unsafe { CryptProtectData(&input, w!(""), None, None, None, 0, &mut out) }.map_err(|e| format!("DPAPI couldn't lock the key: {e}"))?;
        Ok(take(out))
    }

    pub fn random(buf: &mut [u8]) -> Result<(), String> {
        let st = unsafe { BCryptGenRandom(None, buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
        if st.is_ok() {
            Ok(())
        } else {
            Err(format!("no random bytes: {st:?}"))
        }
    }
}

// ---- macOS: the Keychain ----

#[cfg(target_os = "macos")]
pub fn load_key(_profile: &Path, app_name: &str) -> Result<SafeKey, String> {
    mac::password(&format!("{app_name} Safe Storage"), app_name).map(SafeKey::MacPassword)
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::os::raw::c_char;

    type OSStatus = i32;
    const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainFindGenericPassword(keychain: *const c_void, service_len: u32, service: *const c_char, account_len: u32, account: *const c_char, password_len: *mut u32, password: *mut *mut c_void, item: *mut *mut c_void) -> OSStatus;
        fn SecKeychainAddGenericPassword(keychain: *const c_void, service_len: u32, service: *const c_char, account_len: u32, account: *const c_char, password_len: u32, password: *const c_void, item: *mut *mut c_void) -> OSStatus;
        fn SecKeychainItemFreeContent(attrs: *mut c_void, data: *mut c_void) -> OSStatus;
    }
    extern "C" {
        fn getentropy(buf: *mut c_void, len: usize) -> i32;
    }

    /// The Safe Storage password, as Chromium's KeychainPassword: found, or
    /// made (16 random bytes, base64) and added.
    pub fn password(service: &str, account: &str) -> Result<String, String> {
        let mut len = 0u32;
        let mut data: *mut c_void = std::ptr::null_mut();
        let st = unsafe { SecKeychainFindGenericPassword(std::ptr::null(), service.len() as u32, service.as_ptr() as _, account.len() as u32, account.as_ptr() as _, &mut len, &mut data, std::ptr::null_mut()) };
        if st == 0 {
            let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, len as usize) }.to_vec();
            unsafe { SecKeychainItemFreeContent(std::ptr::null_mut(), data) };
            return String::from_utf8(bytes).map_err(|_| "the Keychain password isn't text".to_string());
        }
        if st != ERR_SEC_ITEM_NOT_FOUND {
            return Err(format!("the Keychain refused (OSStatus {st})"));
        }
        let mut raw = [0u8; 16];
        if unsafe { getentropy(raw.as_mut_ptr() as _, raw.len()) } != 0 {
            return Err("no random bytes".into());
        }
        use base64::Engine;
        let pw = base64::engine::general_purpose::STANDARD.encode(raw);
        let st = unsafe { SecKeychainAddGenericPassword(std::ptr::null(), service.len() as u32, service.as_ptr() as _, account.len() as u32, account.as_ptr() as _, pw.len() as u32, pw.as_ptr() as _, std::ptr::null_mut()) };
        if st != 0 {
            return Err(format!("couldn't add the Keychain item (OSStatus {st})"));
        }
        Ok(pw)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn load_key(_profile: &Path, _app_name: &str) -> Result<SafeKey, String> {
    Err("safeStorage isn't done on this system yet".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("evani-secrets-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn dpapi_round_trip() {
        let blob = win::protect(b"0123456789abcdef0123456789abcdef").unwrap();
        assert_eq!(win::unprotect(&blob).unwrap(), b"0123456789abcdef0123456789abcdef");
        assert!(win::unprotect(b"not a blob").is_err());
    }

    #[test]
    fn makes_then_reads_the_same_key_and_keeps_other_settings() {
        let d = tmp("key");
        std::fs::write(d.join("Local State"), r#"{"browser":{"x":1},"os_crypt":{"audit_enabled":true}}"#).unwrap();
        let SafeKey::WinGcm(a) = load_key(&d, "Electron").unwrap() else { panic!() };
        assert_eq!(a.len(), 32);
        let state: Value = serde_json::from_str(&std::fs::read_to_string(d.join("Local State")).unwrap()).unwrap();
        assert_eq!(state["browser"]["x"], 1);
        assert_eq!(state["os_crypt"]["audit_enabled"], true);
        let enc = base64::engine::general_purpose::STANDARD.decode(state["os_crypt"]["encrypted_key"].as_str().unwrap()).unwrap();
        assert!(enc.starts_with(b"DPAPI"));
        assert_eq!(load_key(&d, "Electron").unwrap(), SafeKey::WinGcm(a));
        // A fresh profile: no Local State at all.
        let e = tmp("fresh");
        assert!(matches!(load_key(&e, "Electron"), Ok(SafeKey::WinGcm(k)) if k.len() == 32));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&e);
    }

    #[test]
    fn a_broken_key_is_an_error_not_a_new_key() {
        let d = tmp("broken");
        std::fs::write(d.join("Local State"), r#"{"os_crypt":{"encrypted_key":"RFBBUEkxMjM="}}"#).unwrap();
        assert!(load_key(&d, "Electron").is_err());
        // Left as it was: a new key would make the old secrets unreadable.
        assert!(std::fs::read_to_string(d.join("Local State")).unwrap().contains("RFBBUEkxMjM="));
        let _ = std::fs::remove_dir_all(&d);
    }
}
