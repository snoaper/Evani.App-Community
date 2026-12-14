// What the shell runs and where: the command line, the environment and the
// install layout (DECISIONS.md S3-S5).
//
//   --smoke-test           health.ts's smoke test through the shell (S3): the
//                          sidecar gets --smoke-test and --user-data-dir, the
//                          shell exits with the sidecar's exit code
//   --user-data-dir=<dir>  the profile in smoke mode (else VIBEDECK_PROFILE,
//                          else a fresh temporary folder)
//   VIBEDECK_PROFILE       the profile folder (EVANI_PROFILE wins when both are
//                          set). Dev and test runs require it and refuse
//                          Evani.App's real one; an installed copy uses the
//                          real data folder when it isn't given (S5)
//   VIBEDECK_HEADLESS=1    a test run: no tray, no work job, no launch project
//   EVANI_SHELL_OFFSCREEN=1  the window is shown beyond every screen, never
//                          focused, not in the taskbar, ignoring the mouse
//   EVANI_SHELL_DEBUG_PORT the main page's DevTools port (checks, trials)
//   EVANI_SIDECAR_INSPECT  the sidecar's Node inspector port (checks; test runs only)
//   EVANI_SHELL_TEST_LINK=1  the link's test ops ("test.*", testlink.rs)
//   EVANI_SHELL_TRIAL_B    trial b: a base URL whose /a and /b pages open in two
//                          child webviews with separate sessions
//   EVANI_NODE             the Node to run the sidecar on (else the pinned one, S4)
//   EVANI_SHELL_ROOT / _BUILD / _BRIDGE / _RESOURCES  where things are (below)
//
// Built in (package.mjs sets them at build time; DECISIONS.md, "Side by side"):
//   EVANI_SHELL_DATA_FOLDER  a side-by-side copy's own data folder name under
//                          %APPDATA% (the Beta: "Evani.App Beta"). Such a copy
//                          never opens Evani.App's own data folder.
//   EVANI_SHELL_AUMID      its own taskbar and notification id, used instead
//                          of the one the app code asks for
//
// Where things are. Installed (the marker: <exe dir>/resources/app/package.json):
//   <exe dir>/node[.exe]               the pinned Node (Tauri externalBin)
//   <exe dir>/resources/app            package.json, out/ (main, preload,
//                                      renderer), node_modules
//   <exe dir>/resources/bridge         sidecar-boot.cjs, the shim, renderer-bridge.js
//   <exe dir>/resources                process.resourcesPath
// In this repo (not installed): the repo, rust-shell/.tmp-build/out,
// rust-shell/bridge, rust-shell/.tmp-build/resources, and the pinned Node in
// rust-shell/.tmp-node (scripts/fetch-node.mjs).

use std::path::{Path, PathBuf};

const RUST_SHELL: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
/// The target triple this shell was built for (build.rs): the pinned Node's file name.
pub const TARGET: &str = env!("EVANI_TARGET_TRIPLE");
/// rust-shell/node-pin.json, built in.
const NODE_PIN: &str = include_str!("../../node-pin.json");

pub struct ShellConfig {
    pub profile: PathBuf,
    /// The profile is Evani.App's real data folder (an installed copy's normal run).
    pub real_profile: bool,
    /// An installed copy (the marker above).
    pub packaged: bool,
    /// The repo, or an installed copy's resources/app: node_modules and package.json.
    pub root: PathBuf,
    /// electron-vite's output: main/, preload/, renderer/ (never out/ in this repo).
    pub build: PathBuf,
    pub bridge: PathBuf,
    /// process.resourcesPath for the sidecar.
    pub resources: PathBuf,
    pub node: PathBuf,
    /// EVANI_NODE was given: the sidecar accepts another Node major than the pin.
    pub node_explicit: bool,
    pub node_pin: String,
    /// The shell's own exe (EVANI_SHELL_EXE for the sidecar).
    pub exe: PathBuf,
    /// The shell's arguments after the exe, passed on to the sidecar.
    pub args: Vec<String>,
    pub smoke: bool,
    pub headless: bool,
    pub offscreen: bool,
    pub debug_port: Option<u16>,
    pub sidecar_inspect: Option<u16>,
    pub test_link: bool,
    pub trial_b: Option<String>,
}

fn env_str(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

/// EVANI_<name> wins over VIBEDECK_<name> (scripts/envAliases.mjs).
fn aliased(name: &str) -> Option<String> {
    env_str(&format!("EVANI_{name}")).or_else(|| env_str(&format!("VIBEDECK_{name}")))
}

fn env_path(key: &str, default: impl FnOnce() -> PathBuf) -> PathBuf {
    env_str(key).map(PathBuf::from).unwrap_or_else(default)
}

pub fn same_dir(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()).to_string_lossy().trim_end_matches(['\\', '/']).to_string();
        if cfg!(windows) {
            s.to_lowercase().trim_start_matches(r"\\?\").to_string()
        } else {
            s
        }
    };
    norm(a) == norm(b)
}

/// Where apps keep their data: %APPDATA%, ~/Library/Application Support, ~/.config.
pub fn app_data() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library").join("Application Support"))
    } else {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config"))
    }
}

/// A side-by-side copy's own data folder name (built in), if this is one.
pub const OWN_DATA_FOLDER: Option<&str> = Some("Evani Community");
/// A side-by-side copy's own taskbar and notification id (built in).
pub const OWN_AUMID: Option<&str> = option_env!("EVANI_SHELL_AUMID");

/// The id the shell gives Windows: a side-by-side copy's own one, else the app's.
pub fn app_user_model_id(requested: &str) -> &str {
    OWN_AUMID.filter(|s| !s.is_empty()).unwrap_or(requested)
}

/// Evani.App's own data folder under each of its names.
const EVANI_FOLDERS: [&str; 3] = ["Evani.App", "VibeDeck", "evani"];

/// The real profile folders: Evani.App's data folder under each of its names,
/// and a side-by-side copy's own folder.
pub fn real_profiles(app_data: &Path, own: Option<&str>) -> Vec<PathBuf> {
    EVANI_FOLDERS.iter().copied().chain(own).map(|n| app_data.join(n)).collect()
}

/// A side-by-side copy's folder name must be a plain name of its own: never
/// one of Evani.App's, and never a path.
pub fn check_own_folder(name: &str) -> Result<(), String> {
    let n = name.trim();
    let bad = n.is_empty() || n != name || n.contains(['/', '\\', ':']) || n == "." || n == ".." || EVANI_FOLDERS.iter().any(|f| f.eq_ignore_ascii_case(n));
    if bad {
        return Err(format!("{name:?} can't be a side-by-side copy's own data folder"));
    }
    Ok(())
}

/// What the profile policy decided.
#[derive(Debug, PartialEq)]
pub enum Profile {
    /// A test profile, or one given explicitly to an installed copy.
    Given(PathBuf),
    /// Smoke test without a folder: make a fresh temporary one.
    Temp,
    /// Evani.App's real data folder (an installed copy's normal run only).
    Real(PathBuf),
}

/// The profile policy (S5). Every dev or test run (not installed, headless or
/// a smoke test) needs its own profile and never gets the real one. An
/// installed copy's normal run uses the real data folder as the Electron app
/// does (scripts/dataFolder.mjs pickDataFolder: the old "VibeDeck" folder while
/// it is still a real folder, else "Evani.App") unless a profile is given.
/// A side-by-side copy (`own`, the Beta) uses its own folder instead and
/// refuses Evani.App's, even when given: the two apps never share data files.
pub fn choose_profile(packaged: bool, headless: bool, smoke: bool, given: Option<&Path>, app_data: Option<&Path>, legacy_is_dir: bool, own: Option<&str>) -> Result<Profile, String> {
    if let Some(n) = own {
        check_own_folder(n)?;
    }
    let is_real = |p: &Path| app_data.is_some_and(|d| real_profiles(d, own).iter().any(|r| same_dir(p, r)));
    let is_evani = |p: &Path| app_data.is_some_and(|d| real_profiles(d, None).iter().any(|r| same_dir(p, r)));
    let testing = !packaged || headless || smoke;
    if testing {
        return match given {
            Some(p) if is_real(p) => Err(format!("{} is Evani.App's real profile: dev and test runs of the Rust shell never use it", p.display())),
            Some(p) => Ok(Profile::Given(p.to_path_buf())),
            None if smoke => Ok(Profile::Temp),
            None => Err("VIBEDECK_PROFILE is required: dev and test runs of the Rust shell only run on a test profile".into()),
        };
    }
    match given {
        Some(p) if own.is_some() && is_evani(p) => Err(format!("{} is Evani.App's own data folder: this side-by-side copy keeps its data apart", p.display())),
        Some(p) if is_real(p) => Ok(Profile::Real(p.to_path_buf())),
        Some(p) => Ok(Profile::Given(p.to_path_buf())),
        None => {
            let d = app_data.ok_or("couldn't find the folder apps keep their data in")?;
            Ok(Profile::Real(d.join(own.unwrap_or(if legacy_is_dir { "VibeDeck" } else { "Evani.App" }))))
        }
    }
}

/// An installed copy: the app files are in <exe dir>/resources/app.
pub fn packaged_at(exe_dir: &Path) -> bool {
    exe_dir.join("resources").join("app").join("package.json").is_file()
}

/// The pinned Node version from node-pin.json.
pub fn node_pin() -> String {
    serde_json::from_str::<serde_json::Value>(NODE_PIN).ok().and_then(|v| v["version"].as_str().map(String::from)).unwrap_or_default()
}

/// The pinned Node's file name for a target (Tauri's externalBin naming).
pub fn pinned_node_name(triple: &str) -> String {
    format!("node-{triple}{}", if triple.contains("windows") { ".exe" } else { "" })
}

/// Which Node runs the sidecar (S4): EVANI_NODE when given; else node[.exe]
/// beside the shell's exe (an installed copy); else the pinned copy fetched
/// into rust-shell/.tmp-node. Never whatever "node" is on the PATH.
pub fn find_node(explicit: Option<&Path>, exe_dir: &Path, pinned_dir: &Path, triple: &str) -> Result<(PathBuf, bool), String> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Ok((p.to_path_buf(), true));
        }
        return Err(format!("EVANI_NODE is {}, which isn't a file (give a full path; the PATH is never searched)", p.display()));
    }
    let beside = exe_dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    if beside.is_file() {
        return Ok((beside, false));
    }
    let pinned = pinned_dir.join(pinned_node_name(triple));
    if pinned.is_file() {
        return Ok((pinned, false));
    }
    Err(format!(
        "no pinned Node: neither {} nor {} exists. Run `node rust-shell/scripts/fetch-node.mjs`, or set EVANI_NODE to a full path (Node on the PATH is never used)",
        beside.display(),
        pinned.display()
    ))
}

/// The engine's own program name (DECISIONS.md, "The engine's own name"): the
/// installed node.exe runs the sidecar as evani-node.exe, a hard link (else a
/// copy) beside it, so a helper's "taskkill /IM node.exe" or "Stop-Process
/// -Name node" misses Evani.App's main process.
pub const ENGINE_NAME: &str = if cfg!(windows) { "evani-node.exe" } else { "evani-node" };
/// Where an older evani-node.exe is moved when it can't be deleted (still running).
pub const ENGINE_OLD_NAME: &str = if cfg!(windows) { "evani-node.old.exe" } else { "evani-node.old" };

fn same_file_facts(a: &Path, b: &Path) -> bool {
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.is_file() && y.is_file() && x.len() == y.len() && x.len() > 0 && x.modified().ok() == y.modified().ok(),
        _ => false,
    }
}

/// Makes (or refreshes) `<node's folder>/evani-node.exe` from `node`: kept when
/// its size and time match node.exe's (a hard link always does), else made
/// again: hard link first, a copy when the folder can't hold one. An older one
/// that is still running is moved aside first (Windows lets a running program
/// be renamed, not deleted).
pub fn ensure_engine_copy(node: &Path) -> Result<PathBuf, String> {
    let dir = node.parent().ok_or_else(|| format!("{} has no folder", node.display()))?;
    let engine = dir.join(ENGINE_NAME);
    if same_file_facts(node, &engine) {
        return Ok(engine);
    }
    if std::fs::symlink_metadata(&engine).is_ok() && std::fs::remove_file(&engine).is_err() {
        let old = dir.join(ENGINE_OLD_NAME);
        let _ = std::fs::remove_file(&old);
        std::fs::rename(&engine, &old).map_err(|e| format!("couldn't replace the old {ENGINE_NAME}: {e}"))?;
    }
    if std::fs::hard_link(node, &engine).is_err() {
        std::fs::copy(node, &engine).map_err(|e| format!("couldn't make {ENGINE_NAME}: {e}"))?;
        if let (Ok(m), Ok(f)) = (std::fs::metadata(node).and_then(|m| m.modified()), std::fs::OpenOptions::new().write(true).open(&engine)) {
            let _ = f.set_modified(m);
        }
    }
    if !same_file_facts(node, &engine) {
        return Err(format!("{ENGINE_NAME} doesn't match {}", node.display()));
    }
    Ok(engine)
}

/// Which program runs the sidecar: evani-node.exe for an installed copy's own
/// node.exe; anything else (EVANI_NODE, the pinned dev copy) as it is. When it
/// can't be made, node.exe itself, with a note in the shell's log.
pub fn engine_node(node: &Path, explicit: bool) -> PathBuf {
    let installed = node.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case(if cfg!(windows) { "node.exe" } else { "node" }));
    if explicit || !installed {
        return node.to_path_buf();
    }
    match ensure_engine_copy(node) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[shell] runs the engine as {} ({e})", node.display());
            node.to_path_buf()
        }
    }
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    let eq = format!("{name}=");
    for (i, a) in args.iter().enumerate() {
        if let Some(v) = a.strip_prefix(&eq) {
            return Some(v.to_string()).filter(|v| !v.is_empty());
        }
        if a == name {
            return args.get(i + 1).cloned();
        }
    }
    None
}

impl ShellConfig {
    pub fn from_env() -> Result<ShellConfig, String> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let exe = std::env::current_exe().map_err(|e| format!("couldn't find the shell's own exe: {e}"))?;
        let exe_dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        let packaged = packaged_at(&exe_dir);
        let smoke = args.iter().any(|a| a == "--smoke-test");
        let headless = smoke || aliased("HEADLESS").as_deref() == Some("1");
        let given = if smoke { arg_value(&args, "--user-data-dir").or_else(|| aliased("PROFILE")) } else { aliased("PROFILE") };
        let data = app_data();
        let legacy_is_dir = data.as_ref().and_then(|d| std::fs::symlink_metadata(d.join("VibeDeck")).ok()).is_some_and(|m| m.is_dir() && !m.file_type().is_symlink());
        let (profile, real_profile) = match choose_profile(packaged, headless, smoke, given.as_deref().map(Path::new), data.as_deref(), legacy_is_dir, OWN_DATA_FOLDER.filter(|s| !s.is_empty()))? {
            Profile::Given(p) => (p, false),
            Profile::Real(p) => (p, true),
            Profile::Temp => {
                let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
                (std::env::temp_dir().join(format!("evani-shell-smoke-{}-{nanos:x}", std::process::id())), false)
            }
        };
        std::fs::create_dir_all(&profile).map_err(|e| format!("couldn't make the profile folder: {e}"))?;

        let shell = PathBuf::from(RUST_SHELL);
        let (root, bridge, resources) = if packaged {
            let res = exe_dir.join("resources");
            (res.join("app"), res.join("bridge"), res)
        } else {
            (shell.join(".."), shell.join("bridge"), shell.join(".tmp-build").join("resources"))
        };
        let root = env_path("EVANI_SHELL_ROOT", || root);
        let build = env_path("EVANI_SHELL_BUILD", || if packaged { root.join("out") } else { shell.join(".tmp-build").join("out") });
        let explicit_node = env_str("EVANI_NODE").map(PathBuf::from);
        let (node, node_explicit) = find_node(explicit_node.as_deref(), &exe_dir, &shell.join(".tmp-node"), TARGET)?;
        let node = if packaged { engine_node(&node, node_explicit) } else { node };
        let testing = !real_profile;
        Ok(ShellConfig {
            profile,
            real_profile,
            packaged,
            build,
            bridge: env_path("EVANI_SHELL_BRIDGE", || bridge),
            resources: env_path("EVANI_SHELL_RESOURCES", || resources),
            root,
            node,
            node_explicit,
            node_pin: node_pin(),
            exe,
            args,
            smoke,
            headless,
            offscreen: std::env::var("EVANI_SHELL_OFFSCREEN").as_deref() == Ok("1"),
            debug_port: env_str("EVANI_SHELL_DEBUG_PORT").and_then(|p| p.parse().ok()),
            // A debugger port into the main code: never on the real profile.
            sidecar_inspect: env_str("EVANI_SIDECAR_INSPECT").and_then(|p| p.parse().ok()).filter(|_| testing),
            test_link: std::env::var("EVANI_SHELL_TEST_LINK").as_deref() == Ok("1") && testing,
            trial_b: env_str("EVANI_SHELL_TRIAL_B"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("evani-config-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn profile_policy() {
        let ad = tmp("appdata");
        let real = ad.join("Evani.App");
        let old = ad.join("VibeDeck");
        let test = ad.join("..").join("a-test-profile");
        let c = |packaged, headless, smoke, given: Option<&Path>, legacy| choose_profile(packaged, headless, smoke, given, Some(&ad), legacy, None);
        // Dev and test runs: a test profile is required, the real one refused under every name.
        assert_eq!(c(false, false, false, Some(&test), false), Ok(Profile::Given(test.clone())));
        assert!(c(false, false, false, None, false).is_err());
        let mut reals = vec![real.clone(), old.clone(), ad.join("evani")];
        if cfg!(windows) {
            reals.push(ad.join("EVANI.APP")); // Windows paths ignore case
        }
        for r in &reals {
            for (packaged, headless, smoke) in [(false, false, false), (true, true, false), (true, false, true), (false, true, true)] {
                assert!(c(packaged, headless, smoke, Some(r), false).is_err(), "{} {packaged} {headless} {smoke}", r.display());
            }
        }
        // A smoke test without a folder gets a fresh one, installed or not.
        assert_eq!(c(false, false, true, None, false), Ok(Profile::Temp));
        assert_eq!(c(true, false, true, None, false), Ok(Profile::Temp));
        // An installed copy headless still needs its own profile.
        assert!(c(true, true, false, None, false).is_err());
        // An installed copy's normal run: the real data folder, or the one given.
        assert_eq!(c(true, false, false, None, false), Ok(Profile::Real(real.clone())));
        assert_eq!(c(true, false, false, None, true), Ok(Profile::Real(old.clone())), "the old folder while it hasn't been moved");
        assert_eq!(c(true, false, false, Some(&test), false), Ok(Profile::Given(test.clone())));
        assert_eq!(c(true, false, false, Some(&real), false), Ok(Profile::Real(real.clone())));
        let _ = std::fs::remove_dir_all(&ad);
    }

    #[test]
    fn side_by_side_folder() {
        let ad = tmp("appdata-beta");
        let beta = ad.join("Evani.App Beta");
        let test = ad.join("..").join("a-beta-test-profile");
        let own = Some("Evani.App Beta");
        let c = |packaged, headless, smoke, given: Option<&Path>| choose_profile(packaged, headless, smoke, given, Some(&ad), false, own);
        // The installed Beta's normal run: its own folder, never Evani.App's.
        assert_eq!(c(true, false, false, None), Ok(Profile::Real(beta.clone())));
        assert_eq!(choose_profile(true, false, false, None, Some(&ad), true, own), Ok(Profile::Real(beta.clone())), "not the old VibeDeck folder either");
        let mut evani = vec![ad.join("Evani.App"), ad.join("VibeDeck"), ad.join("evani")];
        if cfg!(windows) {
            evani.push(ad.join("EVANI.APP"));
        }
        for p in &evani {
            assert!(c(true, false, false, Some(p)).is_err(), "{} given to the Beta", p.display());
        }
        assert_eq!(c(true, false, false, Some(&beta)), Ok(Profile::Real(beta.clone())));
        assert_eq!(c(true, false, false, Some(&test)), Ok(Profile::Given(test.clone())));
        // Its own folder counts as real: test runs never use it.
        for (packaged, headless, smoke) in [(false, false, false), (true, true, false), (true, false, true)] {
            assert!(c(packaged, headless, smoke, Some(&beta)).is_err());
            assert!(c(packaged, headless, smoke, Some(&evani[0])).is_err());
        }
        assert_eq!(c(true, false, true, None), Ok(Profile::Temp));
        // Only a plain name of its own.
        for bad in ["", " x", "Evani.App", "evani.app", "VibeDeck", "a\\b", "a/b", "C:x", ".."] {
            assert!(check_own_folder(bad).is_err(), "{bad:?}");
            assert!(choose_profile(true, false, false, None, Some(&ad), false, Some(bad)).is_err(), "{bad:?}");
        }
        assert!(check_own_folder("Evani.App Beta").is_ok());
        let _ = std::fs::remove_dir_all(&ad);
    }

    #[test]
    fn own_app_id() {
        // A side-by-side build gives Windows its own id; others pass the app's on.
        match OWN_AUMID.filter(|s| !s.is_empty()) {
            None => assert_eq!(app_user_model_id("VibeDeck"), "VibeDeck"),
            Some(id) => assert_eq!(app_user_model_id("VibeDeck"), id),
        }
    }

    #[test]
    fn installed_marker() {
        let d = tmp("installed");
        assert!(!packaged_at(&d));
        std::fs::create_dir_all(d.join("resources").join("app")).unwrap();
        assert!(!packaged_at(&d), "the folder alone isn't an install");
        std::fs::write(d.join("resources").join("app").join("package.json"), "{}").unwrap();
        assert!(packaged_at(&d));
        // This test's own exe (target/debug/deps) is not an installed copy.
        assert!(!packaged_at(std::env::current_exe().unwrap().parent().unwrap()));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn node_lookup_order() {
        let exe_dir = tmp("node-exe");
        let pinned = tmp("node-pinned");
        let triple = "x86_64-pc-windows-msvc";
        let none = find_node(None, &exe_dir, &pinned, triple).unwrap_err();
        assert!(none.contains("fetch-node.mjs") && none.contains("PATH"), "{none}");
        std::fs::write(pinned.join("node-x86_64-pc-windows-msvc.exe"), "").unwrap();
        assert_eq!(find_node(None, &exe_dir, &pinned, triple).unwrap(), (pinned.join("node-x86_64-pc-windows-msvc.exe"), false));
        let beside = exe_dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&beside, "").unwrap();
        assert_eq!(find_node(None, &exe_dir, &pinned, triple).unwrap(), (beside.clone(), false), "an installed copy's own Node first");
        let mine = exe_dir.join("my-node");
        std::fs::write(&mine, "").unwrap();
        assert_eq!(find_node(Some(&mine), &exe_dir, &pinned, triple).unwrap(), (mine, true));
        assert!(find_node(Some(Path::new("node")), &exe_dir, &pinned, triple).is_err(), "a bare name would search the PATH");
        assert_eq!(pinned_node_name("aarch64-apple-darwin"), "node-aarch64-apple-darwin");
        let _ = std::fs::remove_dir_all(&exe_dir);
        let _ = std::fs::remove_dir_all(&pinned);
    }

    #[test]
    fn the_engine_runs_under_its_own_name() {
        let dir = tmp("engine");
        let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&node, "pretend node v1").unwrap();
        let engine = engine_node(&node, false);
        assert_eq!(engine, dir.join(ENGINE_NAME), "the installed node.exe runs as evani-node.exe");
        assert_eq!(std::fs::read(&engine).unwrap(), b"pretend node v1");
        // Kept as it is on the next start.
        assert_eq!(engine_node(&node, false), engine);
        // node.exe replaced by an update (a new file): evani-node.exe follows.
        std::fs::remove_file(&node).unwrap();
        std::fs::write(&node, "pretend node v2, longer").unwrap();
        assert_eq!(engine_node(&node, false), engine);
        assert_eq!(std::fs::read(&engine).unwrap(), b"pretend node v2, longer");
        // EVANI_NODE and the pinned dev copy are used as they are.
        assert_eq!(engine_node(&node, true), node);
        let pinned = dir.join(pinned_node_name("x86_64-pc-windows-msvc"));
        std::fs::write(&pinned, "pinned").unwrap();
        assert_eq!(engine_node(&pinned, false), pinned);
        // Can't be made (no folder to write in): node.exe itself.
        assert_eq!(engine_node(&dir.join("missing").join("node.exe"), false), dir.join("missing").join("node.exe"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_pin_is_built_in() {
        let v = node_pin();
        assert!(v.split('.').count() == 3 && v.split('.').all(|p| p.parse::<u32>().is_ok()), "{v}");
    }

    #[test]
    fn user_data_dir_argument() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(arg_value(&a(&["--smoke-test", "--user-data-dir=C:\\t\\p"]), "--user-data-dir").as_deref(), Some("C:\\t\\p"));
        assert_eq!(arg_value(&a(&["--user-data-dir", "/t/p"]), "--user-data-dir").as_deref(), Some("/t/p"));
        assert_eq!(arg_value(&a(&["--user-data-dir="]), "--user-data-dir"), None);
    }
}
