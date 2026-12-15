// WebView2 at start-up (Windows). Evani.App's window is drawn by Microsoft
// Edge WebView2. The installer puts it on a PC that lacks it
// (windows/hooks.nsh EVANI_WV2_INSTALL, with the bootstrapper it ships in
// resources/bin); this is the app's own check, before Tauri starts:
//
//   1. Windows' own lookup (the loader's registry check, as wry does).
//   2. When that fails, the runtime's own folders: for every user
//      (Program Files (x86)/Program Files) and this user (%LOCALAPPDATA%),
//      newest first. A folder the loader accepts is used through
//      WEBVIEW2_BROWSER_EXECUTABLE_FOLDER (the loader reads it; wry and wv2.rs
//      pass no folder of their own). Seen on a Windows preview's Sandbox:
//      the files are there, but Windows' lookup fails ("Package dependency
//      criteria could not be resolved").
//   3. Still none: a plain message with an Install now (Yes) button that runs
//      the bootstrapper with Microsoft's own progress window, then checks
//      again. Never Tauri's blank window with a technical error box.
//
// Headless and smoke runs (tests) and the update card never ask: they log
// and stop.

use std::path::{Path, PathBuf};

/// The bootstrapper the installer ships beside the helpers (package.mjs).
pub const BOOTSTRAPPER: &str = "MicrosoftEdgeWebview2Setup.exe";
const FOLDER_VAR: &str = "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER";
/// Microsoft's download page for the runtime (when there's no bootstrapper).
const DOWNLOAD_PAGE: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";

/// Test runs only: "1" makes the app (and the installer, hooks.nsh) behave as on
/// a PC without WebView2. Windows 11 ships WebView2 as a protected part of
/// Windows, so a Windows Sandbox can't remove it (rust-shell/sandbox/
/// run-website-test.ps1); the updater never passes it on (updater.rs).
pub const HIDE_VAR: &str = "EVANI_TEST_HIDE_WEBVIEW2";

/// True when a test asked for a PC without WebView2.
pub fn hidden_for_test() -> bool {
    std::env::var_os(HIDE_VAR).is_some_and(|v| v == "1")
}

/// A WebView2 version folder name ("155.0.4283.45") as numbers, for sorting.
pub fn version_key(name: &str) -> Option<Vec<u64>> {
    let parts: Option<Vec<u64>> = name.split('.').map(|p| p.parse::<u64>().ok()).collect();
    parts.filter(|v| v.len() >= 2)
}

/// Version folders under `roots` that hold msedgewebview2.exe, newest first
/// (for each version, the earlier root wins).
pub fn candidates(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut found: Vec<(Vec<u64>, usize, PathBuf)> = Vec::new();
    for (i, root) in roots.iter().enumerate() {
        let Ok(entries) = std::fs::read_dir(root) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            let Some(key) = path.file_name().and_then(|n| n.to_str()).and_then(version_key) else { continue };
            if path.join("msedgewebview2.exe").is_file() {
                found.push((key, i, path));
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    found.into_iter().map(|(_, _, p)| p).collect()
}

/// Where WebView2's runtime folders are on this PC.
pub fn roots() -> Vec<PathBuf> {
    let sub = Path::new("Microsoft").join("EdgeWebView").join("Application");
    ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .iter()
        .filter_map(|k| std::env::var_os(k))
        .map(|base| PathBuf::from(base).join(&sub))
        .collect()
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use webview2_com::Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString;
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONINFORMATION, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, SW_SHOWNORMAL};

    /// The runtime version the loader finds (with `folder`, only there).
    pub fn available(folder: Option<&Path>) -> Option<String> {
        let mut out = PWSTR::null();
        let hs = folder.map(|f| HSTRING::from(f.as_os_str()));
        let arg = hs.as_ref().map(|h| PCWSTR(h.as_ptr())).unwrap_or(PCWSTR::null());
        let ok = unsafe { GetAvailableCoreWebView2BrowserVersionString(arg, &mut out) }.is_ok();
        if out.is_null() {
            return None;
        }
        let v = unsafe { out.to_string() }.ok();
        unsafe { CoTaskMemFree(Some(out.0 as *const _)) };
        v.filter(|s| ok && !s.is_empty())
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    fn ask(text: &str, warn: bool) -> bool {
        let (t, title) = (wide(text), wide("Evani.App"));
        let icon = if warn { MB_ICONWARNING } else { MB_ICONINFORMATION };
        unsafe { MessageBoxW(std::ptr::null_mut(), t.as_ptr(), title.as_ptr(), MB_YESNO | icon | MB_SETFOREGROUND) == IDYES }
    }

    fn open_page() {
        let (verb, url) = (wide("open"), wide(DOWNLOAD_PAGE));
        unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), url.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
    }

    /// Finds a runtime Windows' lookup accepts, setting the folder when only
    /// a folder of its own works. Some(version) when there is one.
    pub fn resolve() -> Option<String> {
        if hidden_for_test() {
            eprintln!("[shell] WebView2 treated as missing for a test ({HIDE_VAR}=1)");
            return None;
        }
        if let Some(v) = available(None) {
            eprintln!("[shell] WebView2 {v}");
            return Some(v);
        }
        for dir in candidates(&roots()) {
            if let Some(v) = available(Some(&dir)) {
                // Early in main, before Tauri, the sidecar or any webview starts.
                std::env::set_var(FOLDER_VAR, &dir);
                eprintln!("[shell] WebView2 {v} from {} (Windows' own lookup found none)", dir.display());
                return Some(v);
            }
        }
        None
    }

    /// The app's check: true when the app can go on starting.
    pub fn ensure(interactive: bool, bootstrapper: &Path) -> bool {
        if resolve().is_some() {
            return true;
        }
        eprintln!("[shell] WebView2 isn't installed");
        if !interactive {
            return false;
        }
        let first = "Evani.App needs one more free part from Microsoft to show its window: Microsoft Edge WebView2.\n\n\
                     Install it now? It takes about a minute and needs the internet.";
        if !ask(first, false) {
            eprintln!("[shell] WebView2: the user chose not to install it now");
            return false;
        }
        if !bootstrapper.is_file() {
            open_page();
            let _ = ask("Microsoft's WebView2 page is open in your browser. Install it from there, then open Evani.App again.\n\nClose this message?", false);
            return false;
        }
        // Yes on the retry question installs straight away (no second "Install now?").
        loop {
            let code = std::process::Command::new(bootstrapper).arg("/install").status().map(|s| s.code().unwrap_or(-1));
            eprintln!("[shell] WebView2 bootstrapper ended: {code:?}");
            if resolve().is_some() {
                return true;
            }
            let retry = "Microsoft Edge WebView2 couldn't be installed. Check that the internet is on.\n\n\
                         Try again now?";
            if !ask(retry, true) {
                eprintln!("[shell] WebView2: not installed, the user stopped");
                return false;
            }
        }
    }
}

#[cfg(windows)]
pub use win::ensure;
#[cfg(all(windows, update_card_assets))]
pub use win::resolve;

#[cfg(not(windows))]
pub fn ensure(_interactive: bool, _bootstrapper: &Path) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_names() {
        assert_eq!(version_key("155.0.4283.45"), Some(vec![155, 0, 4283, 45]));
        assert_eq!(version_key("SetupMetrics"), None);
        assert_eq!(version_key("155"), None);
    }

    #[test]
    fn newest_runtime_folder_first() {
        let base = std::env::temp_dir().join(format!("evani-wv2-test-{}", std::process::id()));
        let (a, b) = (base.join("a"), base.join("b"));
        for (root, v, exe) in [(&a, "154.0.4258.62", false), (&a, "155.0.4283.45", true), (&a, "99.0.1.1", true), (&b, "155.0.4283.45", true), (&b, "SetupMetrics", true)] {
            let d = root.join(v);
            std::fs::create_dir_all(&d).unwrap();
            if exe {
                std::fs::write(d.join("msedgewebview2.exe"), b"").unwrap();
            }
        }
        let got = candidates(&[a.clone(), b.clone(), base.join("missing")]);
        assert_eq!(got, vec![a.join("155.0.4283.45"), b.join("155.0.4283.45"), a.join("99.0.1.1")]);
        let _ = std::fs::remove_dir_all(&base);
    }
}
