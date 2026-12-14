// Signed updates of Evani.App's built-in tabs (docs/tab-bundle-updates.md, Bible REPO-19): the keys and the
// signature check. The sidecar (src/main/tabBundlesCore.ts) fetches a tab bundle's manifest and its minisign
// signature from the Evani server and asks here, BEFORE anything else is downloaded, whether one of the keys below
// signed those exact bytes. Only then does it read the manifest, download the files by their SHA-256 and swap.
//
// The keys are the owner's (scripts/tab-bundle-sign.mjs --make-key main|spare): their private halves never leave his
// PC (sealed with DPAPI in %APPDATA%\Evani\release), so a server break-in can't sign a bundle. SPARE_KEY is for
// rotation: a release that drops MAIN_KEY after it was lost still trusts bundles signed with the spare. A test build
// (rust-shell/scripts/package.mjs --test) also trusts its throwaway key, set at compile time in
// EVANI_TAB_TEST_PUBKEY; a release is built without it, so it never trusts a test key.
//
// The check is minisign-verify (https://github.com/jedisct1/rust-minisign-verify, MIT, Frank Denis; the same version
// tauri-plugin-updater uses), only prehashed ("ED") signatures, and the trusted comment is signed too.
//
//   call tabsign.verify { data: <base64 of the manifest's bytes>, signature: <the .minisig text> }
//        -> { ok: true, key: "main" | "spare" | "test", key_id, trusted } | { ok: false, why }
//   call tabsign.keys -> { keys: [{ name, key_id }] }

use std::sync::Arc;

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::link::Reply;
use crate::router::not_available;
use crate::shell::Shell;

pub const PREFIX: &str = "tabsign.";

/// The owner's main key (made 2026-11-07; its id in minisign's form: tab-key-main.pub).
pub const MAIN_KEY: &str = "RWTb3Hy86wvQksURmeA8OCVvQH5DVbh/6SitmxUH/BQgNsJSbHcbACX4";
/// The owner's spare key, for rotation (made 2026-11-07, kept offline like the main one).
pub const SPARE_KEY: &str = "RWSBVUijh8SiSFgo0vVFmoWKfZ+83w0cKmP6KSAIirrWoxZpnsj+4O8D";
/// A test build's throwaway key, only when package.mjs --test built it in.
const TEST_KEY: Option<&str> = option_env!("EVANI_TAB_TEST_PUBKEY");

/// The largest manifest or signature looked at (platform/protocol/tabBundle.ts MAX_MANIFEST_BYTES, MAX_SIGNATURE_BYTES).
const MAX_DATA: usize = 256 * 1024;
const MAX_SIGNATURE: usize = 4 * 1024;

/// The keys this build trusts, by name.
pub fn keys() -> Vec<(&'static str, &'static str)> {
    let mut out = vec![("main", MAIN_KEY), ("spare", SPARE_KEY)];
    if let Some(t) = TEST_KEY.map(str::trim).filter(|t| !t.is_empty()) {
        out.push(("test", t));
    }
    out
}

/// What a good signature says.
#[derive(Debug, PartialEq)]
pub struct Verified {
    pub key: String,
    pub key_id: String,
    pub trusted: String,
}

fn key_id_of(line: &str) -> Option<String> {
    let bin = base64::engine::general_purpose::STANDARD.decode(line.trim()).ok()?;
    (bin.len() == 42).then(|| bin[2..10].iter().rev().map(|b| format!("{b:02X}")).collect())
}

/// Did one of `trusted` sign `data`? Each key is a minisign public key's base64 line.
pub fn verify_with(trusted: &[(&str, &str)], data: &[u8], signature: &str) -> Result<Verified, String> {
    if data.is_empty() || data.len() > MAX_DATA {
        return Err("the manifest is missing or too big".into());
    }
    if signature.len() > MAX_SIGNATURE {
        return Err("the signature is too big".into());
    }
    let sig = Signature::decode(signature.trim_start_matches('\u{feff}')).map_err(|_| "the signature isn't a minisign signature".to_string())?;
    let mut wrong_key = true;
    for (name, line) in trusted {
        let Ok(pk) = PublicKey::from_base64(line.trim()) else { continue };
        // false: only prehashed ("ED") signatures, as minisign makes them today.
        match pk.verify(data, &sig, false) {
            Ok(()) => return Ok(Verified { key: (*name).to_string(), key_id: key_id_of(line).unwrap_or_default(), trusted: sig.trusted_comment().to_string() }),
            Err(minisign_verify::Error::UnexpectedKeyId) => continue,
            Err(minisign_verify::Error::UnexpectedAlgorithm) => return Err("the signature is of an old kind (not prehashed) that isn't accepted".into()),
            Err(_) => wrong_key = false,
        }
    }
    Err(if wrong_key { "it wasn't signed with a key this Evani.App trusts".into() } else { "its signature doesn't match the manifest (it was changed or damaged)".into() })
}

pub fn verify(data: &[u8], signature: &str) -> Result<Verified, String> {
    verify_with(&keys(), data, signature)
}

pub fn call(_app: &AppHandle, _shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
    match name {
        "verify" => {
            let data = match args["data"].as_str().map(|d| base64::engine::general_purpose::STANDARD.decode(d)) {
                Some(Ok(d)) => d,
                _ => return reply.ok(json!({ "ok": false, "why": "no manifest was given" })),
            };
            let signature = args["signature"].as_str().unwrap_or("");
            reply.ok(match verify(&data, signature) {
                Ok(v) => json!({ "ok": true, "key": v.key, "key_id": v.key_id, "trusted": v.trusted }),
                Err(why) => json!({ "ok": false, "why": why }),
            })
        }
        "keys" => reply.ok(json!({ "keys": keys().iter().map(|(n, l)| json!({ "name": n, "key_id": key_id_of(l) })).collect::<Vec<_>>() })),
        _ => reply.err(not_available(PREFIX, name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made with scripts/tabBundleSignCore.mjs (Node's crypto): a fixture key A, another key B, and A's signature of DATA.
    const A: &str = "RWTY/wp2a34LVitzTiazSAM1GxxiKuTHLRBNSzH/kTKqPuDbCmEdwXQ4";
    const B: &str = "RWSEIZqm71jy8JrqsLj4/0ehoWHnDJHFomCE4W69ICM3D9iaMxXuVKtF";
    const DATA: &str = "{\"format\":\"evani-tab-bundle/1\",\"tab\":\"evani-commons\",\"version\":\"9.9.9\"}\n";
    const SIG: &str = "untrusted comment: signature from an Evani tab bundle key 560B7E6B760AFFD8\nRUTY/wp2a34LVttFy+tNnyNCYMXkQ8GVkkaBGUIp6BvMPQdfCJIkJaaOnmIwy0QpCeSHA8+lzJDhOYK5BAg8JXNSRMQGZeMlOAA=\ntrusted comment: timestamp:1794040000 tab:evani-commons version:9.9.9 min_host:0.2.0\nAVFtlVz/eFygq9svVxGuMtbSGFDdhptopMRWe0rdp9TG1OTVVlMe9Oi+pWX7Qr3oIpl9C9NDph5tzBCE62PABA==\n";

    #[test]
    fn a_good_signature_from_a_trusted_key() {
        let v = verify_with(&[("main", B), ("spare", A)], DATA.as_bytes(), SIG).unwrap();
        assert_eq!(v.key, "spare", "the spare key is tried too (rotation)");
        assert_eq!(v.key_id, "560B7E6B760AFFD8");
        assert_eq!(v.trusted, "timestamp:1794040000 tab:evani-commons version:9.9.9 min_host:0.2.0");
    }

    #[test]
    fn a_changed_manifest_is_refused() {
        let changed = DATA.replace("9.9.9", "9.9.8");
        assert!(verify_with(&[("main", A)], changed.as_bytes(), SIG).unwrap_err().contains("doesn't match"));
    }

    #[test]
    fn a_changed_trusted_comment_is_refused() {
        let sig = SIG.replace("version:9.9.9", "version:9.9.10");
        assert!(verify_with(&[("main", A)], DATA.as_bytes(), &sig).unwrap_err().contains("doesn't match"));
    }

    #[test]
    fn another_key_is_refused() {
        assert!(verify_with(&[("main", B)], DATA.as_bytes(), SIG).unwrap_err().contains("trusts"));
    }

    #[test]
    fn no_signature_or_garbage_is_refused() {
        assert!(verify_with(&[("main", A)], DATA.as_bytes(), "").is_err());
        assert!(verify_with(&[("main", A)], DATA.as_bytes(), "untrusted comment: x\nnot base64\n").is_err());
        assert!(verify_with(&[("main", A)], b"", SIG).is_err());
    }

    #[test]
    fn a_legacy_unhashed_signature_is_refused() {
        // The same signature with its algorithm bytes changed to the old "Ed" (unhashed) kind.
        let mut lines: Vec<String> = SIG.lines().map(String::from).collect();
        let mut bin = base64::engine::general_purpose::STANDARD.decode(&lines[1]).unwrap();
        bin[1] = b'd';
        lines[1] = base64::engine::general_purpose::STANDARD.encode(bin);
        assert!(verify_with(&[("main", A)], DATA.as_bytes(), &lines.join("\n")).unwrap_err().contains("old kind"));
    }

    #[test]
    fn the_built_in_keys_are_real_minisign_keys() {
        for (name, line) in [("main", MAIN_KEY), ("spare", SPARE_KEY)] {
            assert!(PublicKey::from_base64(line).is_ok(), "{name}");
        }
        assert_ne!(MAIN_KEY, SPARE_KEY);
        assert!(keys().len() >= 2);
    }
}
