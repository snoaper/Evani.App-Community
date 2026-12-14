// evani:// links: app.setAsDefaultProtocolClient and
// removeAsDefaultProtocolClient, written exactly as Electron writes them
// (shell/browser/browser_win.cc), so either copy can take a link over:
//   HKCU\Software\Classes\<p>                     (default) "URL:<p>", "URL Protocol" ""
//   HKCU\Software\Classes\<p>\shell\open\command  (default) "<exe>" "%1"
//                                                  or "<exe>" <args, quoted as Chromium does> "%1"
// The shim (app.cjs) builds that command and reads it back for
// isDefaultProtocolClient. A copy that isn't installed may only register
// throwaway schemes (evani-test-*): the installed copy's evani:// is the user's.

use serde_json::Value;
use windows::core::PCWSTR;
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Registry::*;

use crate::config::ShellConfig;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn key_path(protocol: &str) -> String {
    format!("Software\\Classes\\{protocol}")
}

/// A scheme name (RFC 3986), and only a test one outside an installed copy.
pub fn allowed(cfg_packaged: bool, protocol: &str) -> Result<(), String> {
    let mut chars = protocol.chars();
    let ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) && protocol.len() <= 64;
    if !ok {
        return Err(format!("{protocol:?} isn't a link scheme"));
    }
    if !cfg_packaged && !protocol.starts_with("evani-test-") {
        return Err(format!("only an installed Evani.App may register {protocol}:// links (test copies: evani-test-* only)"));
    }
    Ok(())
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

fn create(path: &str) -> Result<Key, String> {
    let p = wide(path);
    let mut k = HKEY::default();
    let e = unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, PCWSTR(p.as_ptr()), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_ALL_ACCESS, None, &mut k, None) };
    if e != ERROR_SUCCESS {
        return Err(format!("couldn't write the registry key {path}: {e:?}"));
    }
    Ok(Key(k))
}

fn open(path: &str) -> Option<Key> {
    let p = wide(path);
    let mut k = HKEY::default();
    let e = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(p.as_ptr()), None, KEY_ALL_ACCESS, &mut k) };
    (e == ERROR_SUCCESS).then_some(Key(k))
}

fn set_sz(k: &Key, name: &str, value: &str) -> Result<(), String> {
    let n = wide(name);
    let v = wide(value);
    let bytes = unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 2) };
    let e = unsafe { RegSetValueExW(k.0, PCWSTR(n.as_ptr()), None, REG_SZ, Some(bytes)) };
    if e != ERROR_SUCCESS {
        return Err(format!("couldn't write the registry value: {e:?}"));
    }
    Ok(())
}

fn get_sz(k: &Key, name: &str) -> Option<String> {
    let n = wide(name);
    let mut buf = vec![0u16; 4096];
    let mut len = (buf.len() * 2) as u32;
    let e = unsafe { RegGetValueW(k.0, PCWSTR::null(), PCWSTR(n.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len)) };
    if e != ERROR_SUCCESS {
        return None;
    }
    let chars = (len as usize / 2).saturating_sub(1);
    Some(String::from_utf16_lossy(&buf[..chars]))
}

fn args_of(args: &Value) -> Result<(String, String), String> {
    let protocol = args["protocol"].as_str().unwrap_or("").to_string();
    let command = args["command"].as_str().filter(|c| !c.is_empty() && c.contains("%1")).ok_or("no launch command")?.to_string();
    Ok((protocol, command))
}

/// May this copy write its command for a link? A side-by-side copy (the Beta)
/// never takes a link over from another copy (the main Evani.App): only when
/// nothing, or this copy's own command, is registered.
pub fn may_take(side_by_side: bool, existing: Option<&str>, ours: &str) -> bool {
    !side_by_side || existing.is_none_or(|e| e.trim().is_empty() || e == ours)
}

pub fn set(cfg: &ShellConfig, args: &Value) -> Result<Value, String> {
    let (protocol, command) = args_of(args)?;
    allowed(cfg.packaged, &protocol)?;
    let side_by_side = crate::config::OWN_DATA_FOLDER.is_some_and(|s| !s.is_empty());
    let existing = open(&format!("{}\\shell\\open\\command", key_path(&protocol))).and_then(|k| get_sz(&k, ""));
    if !may_take(side_by_side, existing.as_deref(), &command) {
        return Ok(Value::Bool(false));
    }
    let key = create(&key_path(&protocol))?;
    set_sz(&key, "URL Protocol", "")?;
    set_sz(&key, "", &format!("URL:{protocol}"))?;
    let cmd = create(&format!("{}\\shell\\open\\command", key_path(&protocol)))?;
    set_sz(&cmd, "", &command)?;
    Ok(Value::Bool(true))
}

/// Only when the link is ours (the same command); true when there's nothing
/// of ours left, as Electron.
pub fn remove(cfg: &ShellConfig, args: &Value) -> Result<Value, String> {
    let (protocol, command) = args_of(args)?;
    allowed(cfg.packaged, &protocol)?;
    let path = key_path(&protocol);
    let Some(cmd) = open(&format!("{path}\\shell\\open\\command")) else { return Ok(Value::Bool(true)) };
    if get_sz(&cmd, "").as_deref() != Some(command.as_str()) {
        return Ok(Value::Bool(true));
    }
    drop(cmd);
    let Some(key) = open(&path) else { return Ok(Value::Bool(true)) };
    let shell = wide("shell");
    if unsafe { RegDeleteTreeW(key.0, PCWSTR(shell.as_ptr())) } != ERROR_SUCCESS {
        return Ok(Value::Bool(false));
    }
    let _ = unsafe { RegDeleteKeyW(key.0, PCWSTR(shell.as_ptr())) };
    for v in ["URL Protocol", ""] {
        let n = wide(v);
        let _ = unsafe { RegDeleteValueW(key.0, PCWSTR(n.as_ptr())) };
    }
    let (mut subkeys, mut values) = (0u32, 0u32);
    let e = unsafe { RegQueryInfoKeyW(key.0, None, None, None, Some(&mut subkeys), None, None, Some(&mut values), None, None, None, None) };
    drop(key);
    if e == ERROR_SUCCESS && subkeys == 0 && values == 0 {
        let p = wide(&path);
        let _ = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(p.as_ptr())) };
    }
    Ok(Value::Bool(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_test_schemes_outside_an_installed_copy() {
        assert!(allowed(false, "evani").is_err());
        assert!(allowed(false, "evani-test-x1").is_ok());
        assert!(allowed(true, "evani").is_ok());
        assert!(allowed(true, "1abc").is_err());
        assert!(allowed(true, "a b").is_err());
        assert!(allowed(true, "").is_err());
    }

    #[test]
    fn side_by_side_never_takes_a_link_over() {
        let ours = r#""C:\Beta\evani-shell.exe" "%1""#;
        let main = r#""C:\Main\Evani.App.exe" "%1""#;
        assert!(may_take(false, Some(main), ours), "the main copy takes its links as Electron does");
        assert!(may_take(true, None, ours));
        assert!(may_take(true, Some(""), ours));
        assert!(may_take(true, Some(ours), ours));
        assert!(!may_take(true, Some(main), ours), "the Beta leaves the main copy's link alone");
    }
}
