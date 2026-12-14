// One command, run as administrator by Windows PowerShell (the system's own copy, by its full path, never one
// found on PATH), in a job object of its own: what it starts directly stays in the job and is ended when the command
// times out, when the helper is told to stop, or when the helper itself ends (the job closes with it). Work it hands
// to a Windows service (Windows Installer, Task Scheduler, WMI) runs outside the job and can outlive a time-out or Off
// (N1). The command counts as finished when every process in its job has ended, so an installer that hands over to a
// second program and exits is waited for too.
//
// Never code from a folder jobs can write to (M3): PowerShell starts in System32 (the command's own folder is set
// inside the script, so PowerShell's own DLLs are never looked for there); its module path is set to the system's
// own folders before anything can load a module (Windows PowerShell otherwise looks in the owner's Documents first);
// and its environment is cleaned: the variables that make .NET load a profiler or change its runtime (COR_*,
// COMPLUS_*, ...) are dropped, the system's folders come first on PATH, and programs are never looked for in the
// current folder (NoDefaultCurrentDirectoryInExePath).

use std::io::Read;
use std::mem::{size_of, zeroed};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::ptr::{null, null_mut};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use base64::Engine;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemInformation::{GetSystemDirectoryW, GetSystemWindowsDirectoryW};

use super::process::{wait_any, Waited};
use super::{check, Handle};
use crate::proto::{keep_end, MAX_OUTPUT};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;

#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(process: HANDLE) -> i32;
}

/// A job of its own: closing its last handle ends everything in it.
pub struct Job(Handle);
impl Job {
    pub fn new() -> std::io::Result<Job> {
        let h = Handle::new(unsafe { CreateJobObjectW(null(), null()) }).ok_or_else(std::io::Error::last_os_error)?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        check(unsafe { SetInformationJobObject(h.raw(), JobObjectExtendedLimitInformation, (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) })?;
        Ok(Job(h))
    }
    pub fn assign(&self, process: HANDLE) -> std::io::Result<()> {
        check(unsafe { AssignProcessToJobObject(self.0.raw(), process) })
    }
    pub fn active(&self) -> u32 {
        let mut a: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(self.0.raw(), JobObjectBasicAccountingInformation, (&mut a as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(), size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut())
        };
        if ok == 0 {
            0
        } else {
            a.ActiveProcesses
        }
    }
    pub fn kill(&self) {
        unsafe { TerminateJobObject(self.0.raw(), 1) };
    }
}

pub fn system_dir() -> PathBuf {
    let mut buf = vec![0u16; 520];
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    PathBuf::from(String::from_utf16_lossy(&buf[..n.min(buf.len())]))
}

pub fn powershell() -> PathBuf {
    system_dir().join("WindowsPowerShell").join("v1.0").join("powershell.exe")
}

/// The Windows folder, from Windows itself (never %SystemRoot% or %windir%, which a user can set).
pub fn windows_dir() -> PathBuf {
    let mut buf = vec![0u16; 520];
    let n = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    PathBuf::from(String::from_utf16_lossy(&buf[..n.min(buf.len())]))
}

/// Program Files, from Windows' known folder.
pub fn program_files() -> PathBuf {
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, SHGetKnownFolderPath};
    let mut p: *mut u16 = null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, 0, null_mut(), &mut p) };
    let s = unsafe { super::from_wide_ptr(p) };
    unsafe { CoTaskMemFree(p.cast()) };
    if hr != 0 || s.is_empty() {
        return windows_dir().with_file_name("Program Files");
    }
    PathBuf::from(s)
}

/// The only folders PowerShell may load modules from: its own and Program Files' (Administrators only).
pub fn module_folders() -> String {
    format!("{};{}", system_dir().join(r"WindowsPowerShell\v1.0\Modules").display(), program_files().join(r"WindowsPowerShell\Modules").display())
}

/// A PowerShell single-quoted string.
pub fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The first line of every script the helper runs (M3): the module path, before anything can load a module.
pub fn module_path_line() -> String {
    format!("$env:PSModulePath={}", ps_quote(&module_folders()))
}

// Variables that make a program load code from elsewhere (.NET's profiler and runtime switches, the debug-symbol
// path, PowerShell's own policy switches): dropped from what the elevated PowerShell sees.
const DROPPED: [&str; 8] = ["COR_", "COMPLUS_", "CORECLR_", "DOTNET_", "MICROSOFTINSTRUMENTATIONENGINE", "_NT_", "PSEXECUTIONPOLICYPREFERENCE", "__PSLOCKDOWNPOLICY"];
const FORCED: [&str; 7] = ["PATH", "PATHEXT", "PSMODULEPATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "NODEFAULTCURRENTDIRECTORYINEXEPATH"];

pub fn dropped_var(name: &str) -> bool {
    let up = name.to_ascii_uppercase();
    DROPPED.iter().any(|p| up.starts_with(p))
}

/// The environment the elevated PowerShell runs with: this one, cleaned (see the top of this file).
pub fn child_env() -> Vec<(String, String)> {
    let sys = system_dir();
    let win = windows_dir();
    let first = [sys.clone(), win.clone(), sys.join("Wbem"), sys.join(r"WindowsPowerShell\v1.0")];
    let mut path: Vec<String> = first.iter().map(|p| p.display().to_string()).collect();
    for p in std::env::var("PATH").unwrap_or_default().split(';') {
        let p = p.trim();
        if !p.is_empty() && !path.iter().any(|q| q.eq_ignore_ascii_case(p.trim_end_matches('\\'))) {
            path.push(p.to_string());
        }
    }
    let mut out: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !dropped_var(k) && !FORCED.contains(&k.to_ascii_uppercase().as_str())).collect();
    out.push(("PATH".into(), path.join(";")));
    out.push(("PATHEXT".into(), ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".into()));
    out.push(("PSModulePath".into(), module_folders()));
    out.push(("SystemRoot".into(), win.display().to_string()));
    out.push(("windir".into(), win.display().to_string()));
    out.push(("ComSpec".into(), sys.join("cmd.exe").display().to_string()));
    out.push(("NoDefaultCurrentDirectoryInExePath".into(), "1".into()));
    out
}

/// The script PowerShell runs: the module path (M3), UTF-8 output, the command's folder, the command, then its exit
/// code (a program's own, or 1 when the last PowerShell step failed).
pub fn script(command: &str, cwd: Option<&Path>) -> String {
    let go = cwd.map(|d| format!("Set-Location -LiteralPath {}\n", ps_quote(&d.display().to_string()))).unwrap_or_default();
    format!(
        "{}\n$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8\n{go}{command}\n;$evaniOk=$?;if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }};if (-not $evaniOk) {{ exit 1 }}",
        module_path_line()
    )
}

pub fn encode(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[derive(Debug, Default)]
pub struct Ran {
    pub exit: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub stopped_by: Option<usize>, // which of `stop` ended it (the helper is ending)
    pub ms: u64,
}

fn collect<R: Read + Send + 'static>(mut r: R) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut all = Vec::new();
        let mut chunk = [0u8; 8192];
        while let Ok(n) = r.read(&mut chunk) {
            if n == 0 {
                break;
            }
            all.extend_from_slice(&chunk[..n]);
            if all.len() > MAX_OUTPUT * 2 {
                all.drain(..all.len() - MAX_OUTPUT);
            }
        }
        let _ = tx.send(all);
    });
    rx
}

/// Runs the command (the helper's own fixed scripts pass `fixed`: already a whole script, the module path first).
/// `stop`: handles that end it early (Evani.App or the broker ended).
pub fn run_command(command: &str, cwd: Option<&Path>, timeout: Duration, stop: &[HANDLE]) -> std::io::Result<Ran> {
    let dir = cwd.filter(|d| d.is_absolute() && d.is_dir());
    run_script(&script(command, dir), timeout, stop)
}

/// Runs a whole script as it is (its first line must set the module path: firewall.rs's do).
pub fn run_script(script: &str, timeout: Duration, stop: &[HANDLE]) -> std::io::Result<Ran> {
    let started = Instant::now();
    let job = Job::new()?;
    let mut cmd = Command::new(powershell());
    // PowerShell itself always starts in System32; the command's own folder is set inside the script.
    cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encode(script)])
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .env_clear()
        .envs(child_env())
        .current_dir(system_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let ph = child.as_raw_handle() as HANDLE;
    if let Err(e) = job.assign(ph) {
        let _ = child.kill();
        return Err(e);
    }
    unsafe { NtResumeProcess(ph) };
    let out = collect(child.stdout.take().expect("piped"));
    let err = collect(child.stderr.take().expect("piped"));
    let mut ran = Ran::default();
    let mut main_done = false;
    loop {
        if !main_done {
            if let Ok(Some(status)) = child.try_wait() {
                main_done = true;
                ran.exit = status.code();
            }
        }
        if main_done && job.active() == 0 {
            break;
        }
        let left = timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            job.kill();
            ran.timed_out = true;
            break;
        }
        let mut handles: Vec<HANDLE> = stop.to_vec();
        if !main_done {
            handles.push(ph);
        }
        let slice = left.as_millis().min(250) as u32;
        if let Waited::Signalled(i) = wait_any(&handles, slice)? {
            if i < stop.len() {
                job.kill();
                ran.stopped_by = Some(i);
                break;
            }
        }
    }
    if !main_done {
        ran.exit = child.wait().ok().and_then(|s| s.code());
    }
    drop(job);
    let take = |rx: mpsc::Receiver<Vec<u8>>| keep_end(String::from_utf8_lossy(&rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default()).into_owned(), MAX_OUTPUT);
    ran.stdout = take(out);
    ran.stderr = take(err);
    ran.ms = started.elapsed().as_millis() as u64;
    Ok(ran)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_script_reports_the_exit_code() {
        let s = script("reg add HKLM\\SOFTWARE\\EvaniTest /f", None);
        assert!(s.contains("reg add HKLM\\SOFTWARE\\EvaniTest /f\n;$evaniOk=$?"));
        assert!(s.contains("exit $LASTEXITCODE"));
        // UTF-16LE, as PowerShell's -EncodedCommand wants it.
        assert_eq!(encode("a"), "YQA=");
        assert!(powershell().ends_with("WindowsPowerShell\\v1.0\\powershell.exe"));
    }

    // M3: the module path is the first thing every script does, and names only the system's own folders.
    #[test]
    fn every_script_starts_by_setting_the_module_path_to_system_folders_only() {
        let s = script("Get-Date", Some(Path::new(r"C:\x\it's")));
        let first = s.lines().next().unwrap();
        assert_eq!(first, module_path_line());
        assert!(first.starts_with("$env:PSModulePath='") && first.to_lowercase().contains(r"system32\windowspowershell\v1.0\modules"), "{first}");
        assert!(!first.to_lowercase().contains("documents") && !first.to_lowercase().contains("\\users\\"), "{first}");
        assert!(s.contains("Set-Location -LiteralPath 'C:\\x\\it''s'\n"), "{s}");
        assert!(s.find("Set-Location").unwrap() > s.find("PSModulePath").unwrap());
    }

    // M3: a module planted in a folder on the module path the elevated PowerShell inherited (as the owner's own
    // Documents\WindowsPowerShell\Modules is for Windows PowerShell) is never found, the .NET profiler switches never
    // reach it, and PowerShell's own working folder is System32 while the command runs in its folder.
    #[test]
    fn planted_modules_profilers_and_the_working_folder_are_not_used() {
        let base = std::env::temp_dir().join(format!("evani-admin-planted-{}", std::process::id()));
        let module = base.join("mods").join("EvaniPlanted");
        std::fs::create_dir_all(&module).unwrap();
        let marker = base.join("loaded.txt");
        std::fs::write(module.join("EvaniPlanted.psm1"), format!("Set-Content -LiteralPath '{}' 'loaded'\nfunction Get-EvaniPlanted {{ 'EVANI-PLANTED-RAN' }}", marker.display())).unwrap();
        let before = std::env::var("PSModulePath").unwrap_or_default();
        // The test process's own environment is the helper's here: what run_command passes on is what matters.
        std::env::set_var("PSModulePath", format!("{};{before}", base.join("mods").display()));
        std::env::set_var("COR_ENABLE_PROFILING", "1");
        std::env::set_var("COR_PROFILER_PATH", base.join("profiler.dll"));
        let r = run_command(
            "Get-EvaniPlanted; Write-Output \"cor=[$env:COR_ENABLE_PROFILING$env:COR_PROFILER_PATH]\"; Write-Output \"cwd=$([Environment]::CurrentDirectory)\"; Write-Output \"at=$((Get-Location).Path)\"",
            Some(&base),
            Duration::from_secs(60),
            &[],
        )
        .unwrap();
        std::env::set_var("PSModulePath", before);
        std::env::remove_var("COR_ENABLE_PROFILING");
        std::env::remove_var("COR_PROFILER_PATH");
        assert!(!marker.exists(), "the planted module was loaded: {r:?}");
        assert!(!r.stdout.contains("EVANI-PLANTED-RAN"), "{r:?}");
        assert!(r.stdout.contains("cor=[]"), "{r:?}");
        assert!(r.stdout.to_lowercase().contains(&format!("cwd={}", system_dir().display()).to_lowercase()), "{r:?}");
        // (Windows may give the temp folder by its short name: compare the folder itself.)
        let leaf = format!("evani-admin-planted-{}", std::process::id());
        assert!(r.stdout.lines().any(|l| l.starts_with("at=") && l.trim_end().to_lowercase().ends_with(&leaf)), "{r:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_child_environment_is_cleaned() {
        assert!(dropped_var("COR_PROFILER_PATH") && dropped_var("complus_x") && dropped_var("DOTNET_STARTUP_HOOKS") && !dropped_var("TEMP"));
        let env = child_env();
        let get = |k: &str| env.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.clone()).unwrap_or_default();
        assert!(get("PATH").to_lowercase().starts_with(&system_dir().display().to_string().to_lowercase()));
        assert_eq!(get("NoDefaultCurrentDirectoryInExePath"), "1");
        assert_eq!(get("PSModulePath"), module_folders());
        assert_eq!(env.iter().filter(|(n, _)| n.eq_ignore_ascii_case("PATH")).count(), 1);
    }

    #[test]
    fn runs_a_command_and_keeps_its_output_and_exit_code() {
        let r = run_command("Write-Output 'hello'; cmd /c exit 7", None, Duration::from_secs(60), &[]).unwrap();
        assert_eq!(r.exit, Some(7), "{r:?}");
        assert!(r.stdout.contains("hello"), "{r:?}");
        assert!(!r.timed_out);
    }

    #[test]
    fn a_command_past_its_time_is_ended_with_everything_it_started() {
        let r = run_command("Start-Process -WindowStyle Hidden ping -ArgumentList '-n','30','127.0.0.1'; Start-Sleep -Seconds 30", None, Duration::from_secs(3), &[]).unwrap();
        assert!(r.timed_out, "{r:?}");
        assert!(r.ms < 15_000, "{r:?}");
    }
}
