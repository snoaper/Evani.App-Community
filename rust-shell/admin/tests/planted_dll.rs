// M3 of the security review: the admin helper never loads a DLL from a folder jobs can write to. Copies of
// System32's own DLLs (valid ones, so nothing fails or pops up) are planted beside a copy of the helper and in the
// folder it is started in, under the names it imports or loads (wintrust, bcrypt, ...). While the broker runs, a
// DLL it had loaded from there would be mapped, and Windows refuses to delete a mapped DLL: so each planted file
// must still delete. Before the fix (0a99554b), wintrust.dll and bcrypt.dll were taken from beside the program.
#![cfg(windows)]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PLANTED: [&str; 9] = ["wintrust.dll", "bcrypt.dll", "bcryptprimitives.dll", "crypt32.dll", "version.dll", "ntmarta.dll", "userenv.dll", "profapi.dll", "cryptbase.dll"];

fn system32() -> PathBuf {
    PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())).join("System32")
}

fn plant(dir: &Path) -> Vec<PathBuf> {
    std::fs::create_dir_all(dir).unwrap();
    PLANTED
        .iter()
        .filter_map(|n| {
            let from = system32().join(n);
            let to = dir.join(n);
            std::fs::copy(&from, &to).ok().map(|_| to)
        })
        .collect()
}

/// Deletes a file, allowing a virus scanner a moment to let go of a file it just saw; false while it stays in use.
fn deletes(f: &Path) -> bool {
    let until = Instant::now() + Duration::from_secs(4);
    loop {
        if std::fs::remove_file(f).is_ok() {
            return true;
        }
        if Instant::now() > until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[test]
fn a_dll_planted_beside_it_or_in_its_working_folder_is_never_loaded() {
    let base = std::env::temp_dir().join(format!("evani-admin-planted-dll-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let (app, cwd) = (base.join("app"), base.join("cwd"));
    let mut planted = plant(&app);
    planted.extend(plant(&cwd));
    assert!(planted.iter().any(|p| p.ends_with("wintrust.dll")), "nothing to plant: {planted:?}");
    let exe = app.join("evani-admin.exe");
    std::fs::copy(env!("CARGO_BIN_EXE_evani-admin"), &exe).unwrap();
    std::fs::copy(env!("CARGO_BIN_EXE_evani-admin-risky-command"), app.join("evani-admin-risky-command.exe")).unwrap();

    // The probe runs (and loads its signature checker) from there.
    let probe = Command::new(&exe).arg("--probe").current_dir(&cwd).env_remove("EVANI_ADMIN_TEST_DIRECT").output().unwrap();
    assert!(probe.status.success(), "{probe:?}");
    assert!(String::from_utf8_lossy(&probe.stdout).contains("\"elevation\""), "{probe:?}");

    // The broker, started by this test as its parent and fed by it, stays up waiting for its first request.
    let mut broker = Command::new(&exe)
        .args(["--broker", "--app-pid", &std::process::id().to_string()])
        .current_dir(&cwd)
        .env_remove("EVANI_ADMIN_TEST_DIRECT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut first = String::new();
    BufReader::new(broker.stdout.take().unwrap()).read_line(&mut first).unwrap();
    assert!(first.contains("\"ev\":\"ready\""), "the broker didn't start: {first}");
    let loaded: Vec<&PathBuf> = planted.iter().filter(|p| !deletes(p)).collect();
    // Its input closes: it ends ("the first request must be start").
    let _ = broker.stdin.take().map(|mut s| s.flush());
    let _ = broker.wait();
    let _ = std::fs::remove_dir_all(&base);
    assert!(loaded.is_empty(), "the helper loaded planted DLLs: {loaded:?}");
}
