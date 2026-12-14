// Update signature checks on real installers, without installing them.
//
//   evani-sigcheck <pubkey file> <case>...
//   case: <expect pass|fail>,<installer>,<.sig file>,<announced version>[,flip]
//         flip: change one byte in the middle of the installer first
//
// `verify` below is tauri-plugin-updater 2.13.3's verify_signature (Apache-2.0
// or MIT, the Tauri Programme within The Commons Conservancy), with the same
// minisign-verify version, so a pass or a refusal here is the updater's.
// Exit 0 only when every case came out as expected.

use std::str::FromStr;

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use semver::Version;

fn base64_to_string(s: &str) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|e| format!("base64: {e}"))?;
    String::from_utf8(bytes).map_err(|_| "not UTF-8".to_string())
}

fn signed_version(trusted_comment: &str) -> Option<&str> {
    trusted_comment.split('\t').find_map(|f| f.strip_prefix("version:"))
}

/// The updater's check: the minisign signature, then the version it was signed for.
fn verify(data: &[u8], release_signature: &str, pub_key: &str, announced: &str, require_signed_version: bool) -> Result<String, String> {
    let public_key = PublicKey::decode(&base64_to_string(pub_key)?).map_err(|e| format!("public key: {e}"))?;
    let signature = Signature::decode(&base64_to_string(release_signature)?).map_err(|e| format!("signature: {e}"))?;
    public_key.verify(data, &signature, true).map_err(|e| format!("signature refused: {e}"))?;
    let comment = signature.trusted_comment();
    match signed_version(comment) {
        None if require_signed_version => Err("no signed version".into()),
        None => Ok("valid (no version in the signature)".into()),
        Some(signed) => {
            let same = match (Version::from_str(signed.trim_start_matches('v')), Version::from_str(announced.trim_start_matches('v'))) {
                (Ok(a), Ok(b)) => a == b,
                _ => signed == announced,
            };
            if same {
                Ok(format!("valid, signed for {signed}"))
            } else {
                Err(format!("signed for {signed}, but the feed says {announced}"))
            }
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        eprintln!("usage: evani-sigcheck <pubkey file> <expect>,<installer>,<sig>,<version>[,flip]...");
        std::process::exit(2);
    }
    let pubkey = std::fs::read_to_string(&args[0]).expect("read the public key");
    let mut failures = 0;
    for case in &args[1..] {
        let f: Vec<&str> = case.split(',').collect();
        let (expect, installer, sig, version) = (f[0], f[1], f[2], f[3]);
        let flip = f.get(4) == Some(&"flip");
        let mut data = std::fs::read(installer).expect("read the installer");
        if flip {
            let at = data.len() / 2;
            data[at] ^= 0x01;
        }
        let sig_text = std::fs::read_to_string(sig).expect("read the .sig");
        // Both settings of require_signed_version must agree for these artifacts.
        let loose = verify(&data, &sig_text, &pubkey, version, false);
        let strict = verify(&data, &sig_text, &pubkey, version, true);
        let passed = loose.is_ok() && strict.is_ok();
        let ok = (expect == "pass") == passed;
        if !ok {
            failures += 1;
        }
        let name = std::path::Path::new(installer).file_name().unwrap().to_string_lossy();
        let sig_name = std::path::Path::new(sig).parent().and_then(|p| p.file_name()).map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
        println!(
            "{} expect {expect:4}: {name}{} with the .sig from {sig_name}/, feed says {version}: {}",
            if ok { "PASS" } else { "FAIL" },
            if flip { " (one byte changed)" } else { "" },
            match (&loose, &strict) {
                (Ok(a), Ok(_)) => a.clone(),
                (Err(e), _) | (_, Err(e)) => e.clone(),
            }
        );
    }
    std::process::exit(if failures == 0 { 0 } else { 1 });
}
