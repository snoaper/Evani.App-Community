// Moving from Electron: the page's localStorage, once. Electron keeps it in
// <data folder>/Local Storage/leveldb under the origin file://; the shell's
// page is http://evani.localhost (macOS: evani://localhost) with WebView2's
// own store in <data folder>/WebView2. Until the shell's store has the
// marker key, the page's init script starts with a snippet that copies in
// every key the page doesn't have yet, then sets the marker. The renderer
// uses no IndexedDB.
//
// Chromium's keys: "_" + origin + "\0" + an encoding byte + the key; values
// start with the same byte: 1 = Latin-1, 0 = UTF-16LE.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::leveldb;
use crate::config::ShellConfig;

pub const MARKER: &str = "evani.shell.importedLocalStorage";
const ELECTRON_ORIGIN: &str = "file://";

pub fn page_origin() -> String {
    let s = crate::assets::SCHEME;
    if cfg!(any(windows, target_os = "android")) {
        format!("http://{s}.localhost")
    } else {
        format!("{s}://localhost")
    }
}

fn electron_dir(profile: &Path) -> PathBuf {
    profile.join("Local Storage").join("leveldb")
}

/// WebView2's store for the main page (window.rs: data_directory <profile>/WebView2).
fn shell_dir(profile: &Path) -> PathBuf {
    profile.join("WebView2").join("EBWebView").join("Default").join("Local Storage").join("leveldb")
}

pub fn decode(b: &[u8]) -> Option<String> {
    match b.split_first()? {
        (1, rest) => Some(rest.iter().map(|&c| c as char).collect()),
        (0, rest) if rest.len() % 2 == 0 => {
            let units: Vec<u16> = rest.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            String::from_utf16(&units).ok()
        }
        _ => None,
    }
}

fn prefix(origin: &str) -> Vec<u8> {
    let mut p = vec![b'_'];
    p.extend(origin.as_bytes());
    p.push(0);
    p
}

/// One origin's keys and values from a LevelDB folder.
pub fn origin_items(dir: &Path, origin: &str) -> std::io::Result<BTreeMap<String, String>> {
    let p = prefix(origin);
    let mut out = BTreeMap::new();
    for (k, v) in leveldb::read_dir(dir)? {
        if let Some(rest) = k.strip_prefix(p.as_slice()) {
            if let (Some(key), Some(value)) = (decode(rest), decode(&v)) {
                out.insert(key, value);
            }
        }
    }
    Ok(out)
}

/// The snippet that seeds the page (None: nothing to do).
pub fn import_snippet(profile: &Path, origin: &str) -> Option<(String, usize)> {
    let from = electron_dir(profile);
    if !from.is_dir() {
        return None;
    }
    let to = shell_dir(profile);
    if to.is_dir() && origin_items(&to, origin).map(|m| m.contains_key(MARKER)).unwrap_or(false) {
        return None;
    }
    let items = match origin_items(&from, ELECTRON_ORIGIN) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("[shell] couldn't read Electron's localStorage: {e}");
            return None;
        }
    };
    if items.is_empty() {
        return None;
    }
    let n = items.len();
    let data = serde_json::to_string(&items).ok()?;
    let o = serde_json::to_string(origin).ok()?;
    let m = serde_json::to_string(MARKER).ok()?;
    Some((
        format!(
            ";(function(){{try{{if(window.top!==window.self||location.protocol+'//'+location.host!=={o})return;var M={m};if(localStorage.getItem(M)!==null)return;var d={data};for(var k in d)if(Object.prototype.hasOwnProperty.call(d,k)&&localStorage.getItem(k)===null)localStorage.setItem(k,d[k]);localStorage.setItem(M,new Date().toISOString())}}catch(e){{console.error('[bridge] the localStorage import failed',e)}}}})();\n"
        ),
        n,
    ))
}

/// main.rs: the page's init script, with the one-time import in front when due.
pub fn with_storage_import(cfg: &ShellConfig, script: String) -> String {
    match import_snippet(&cfg.profile, &page_origin()) {
        Some((snippet, n)) => {
            eprintln!("[shell] copying {n} localStorage keys from Electron's data into the page (once)");
            snippet + &script
        }
        None => script,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chromium_encodings() {
        assert_eq!(decode(b"\x01h\xe9llo").unwrap(), "héllo");
        let mut u = vec![0u8];
        for c in "日本 ✓".encode_utf16() {
            u.extend(c.to_le_bytes());
        }
        assert_eq!(decode(&u).unwrap(), "日本 ✓");
        assert!(decode(b"\x00\x01").is_none() && decode(b"").is_none() && decode(b"\x02x").is_none());
    }

    #[test]
    fn the_origin_prefix() {
        assert_eq!(prefix("file://"), b"_file://\x00".to_vec());
        if cfg!(windows) {
            assert_eq!(page_origin(), "http://evani.localhost");
        }
    }
}
