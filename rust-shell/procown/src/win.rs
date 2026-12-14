// Windows: job objects (Microsoft's documented Win32 API only).
//
//   - The app job: Evani's own process joins it at startup, with
//     KILL_ON_JOB_CLOSE, so every descendant belongs to it from birth and
//     Windows ends them all when Evani's last handle to it closes: on quit, on
//     a crash, on "End task". No polling and no helper process.
//     BREAKAWAY_OK (explicit only, never silent) lets Evani's own outward
//     launches (a link opened in your browser, Explorer, the updater) leave on
//     purpose with CREATE_BREAKAWAY_FROM_JOB.
//   - A session job per session, nested inside the app job: its first
//     process is started suspended, put in the job, then resumed, so nothing
//     it starts can be outside it. KILL_ON_JOB_CLOSE, no breakaway: a session's
//     tools cannot leave it, so Stop ends all of it.
//   - Pause: every process in the session job is suspended
//     (NtSuspendProcess), repeated until no new process appears.

use std::ffi::OsStr;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, DuplicateHandle, GetLastError, DUPLICATE_SAME_ACCESS, ERROR_ALREADY_EXISTS, ERROR_MORE_DATA, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectAssociateCompletionPortInformation, JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, OpenJobObjectW, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject, JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, OpenThread, QueryFullProcessImageNameW, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME, PROCESS_TERMINATE, THREAD_SUSPEND_RESUME,
};

const JOB_OBJECT_ALL_ACCESS: u32 = 0x1F_001F;
pub const SYNCHRONIZE: u32 = 0x0010_0000;

/// Job limit flags (JOBOBJECT_BASIC_LIMIT_INFORMATION.LimitFlags).
pub const KILL_ON_CLOSE: u32 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
pub const BREAKAWAY_OK: u32 = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
/// A job's children leave it by themselves (into the job above it, if any).
pub const SILENT_BREAKAWAY_OK: u32 = JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
/// A job's completion-port messages (JOB_OBJECT_MSG_*).
pub const MSG_NEW_PROCESS: u32 = 6;
pub const MSG_EXIT_PROCESS: u32 = 7;
pub const MSG_ABNORMAL_EXIT_PROCESS: u32 = 8;
const DETACHED_PROCESS: u32 = 0x0000_0008;

#[link(name = "ntdll")]
extern "system" {
    fn NtSuspendProcess(process: HANDLE) -> i32;
    fn NtResumeProcess(process: HANDLE) -> i32;
}

/// An owned Win32 handle, closed on drop.
pub struct Handle(HANDLE);
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Handle {
    pub fn new(h: HANDLE) -> Option<Handle> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Handle(h))
        }
    }
    pub fn raw(&self) -> HANDLE {
        self.0
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn ok(b: i32) -> io::Result<()> {
    if b == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// A Windows job object.
pub struct Job {
    handle: Handle,
    pub name: Option<String>,
}

impl std::fmt::Debug for Job {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Job({:?})", self.name)
    }
}

impl Job {
    /// A new job. `name` makes it findable by the launcher and the tree printer
    /// (same user only; "Local\\" namespace).
    pub fn create(name: Option<&str>, kill_on_close: bool, breakaway_ok: bool) -> io::Result<Job> {
        let mut flags = 0;
        if kill_on_close {
            flags |= KILL_ON_CLOSE;
        }
        if breakaway_ok {
            flags |= BREAKAWAY_OK;
        }
        Job::create_with(name, flags).map(|(j, _)| j)
    }

    /// A job with these limit flags; a named one that exists already is opened
    /// (and given the same limits). The bool says whether it existed.
    pub fn create_with(name: Option<&str>, flags: u32) -> io::Result<(Job, bool)> {
        let w = name.map(wide);
        let h = unsafe { CreateJobObjectW(null(), w.as_ref().map_or(null(), |v| v.as_ptr())) };
        let existed = !h.is_null() && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        let handle = Handle::new(h).ok_or_else(io::Error::last_os_error)?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        info.BasicLimitInformation.LimitFlags = flags;
        ok(unsafe {
            SetInformationJobObject(handle.raw(), JobObjectExtendedLimitInformation, &info as *const _ as *const _, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32)
        })?;
        Ok((Job { handle, name: name.map(str::to_string) }, existed))
    }

    /// Opens the named job, or makes it, leaving its limits as they are (the
    /// shared work job: `create_with` would reset the owner's affinity limit).
    pub fn open_or_create(name: &str) -> io::Result<Job> {
        let w = wide(name);
        let h = unsafe { CreateJobObjectW(null(), w.as_ptr()) };
        Ok(Job { handle: Handle::new(h).ok_or_else(io::Error::last_os_error)?, name: Some(name.to_string()) })
    }

    /// Ties the job to a completion port: Windows posts a message there as each
    /// process joins or leaves it (key: `key`). Once per job.
    pub fn associate_port(&self, port: HANDLE, key: usize) -> io::Result<()> {
        let info = JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey: key as *mut _, CompletionPort: port };
        ok(unsafe {
            SetInformationJobObject(self.raw(), JobObjectAssociateCompletionPortInformation, &info as *const _ as *const _, size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32)
        })
    }

    /// Gives `process` a handle of its own to this job (it then keeps the job
    /// alive for as long as it runs; nobody there needs to know about it).
    pub fn duplicate_into(&self, process: HANDLE) -> io::Result<()> {
        let mut out: HANDLE = null_mut();
        ok(unsafe { DuplicateHandle(GetCurrentProcess(), self.raw(), process, &mut out, 0, 0, DUPLICATE_SAME_ACCESS) })
    }

    /// Opens a named job made by another Evani process.
    pub fn open(name: &str) -> io::Result<Job> {
        let w = wide(name);
        let h = unsafe { OpenJobObjectW(JOB_OBJECT_ALL_ACCESS, 0, w.as_ptr()) };
        Ok(Job { handle: Handle::new(h).ok_or_else(io::Error::last_os_error)?, name: Some(name.to_string()) })
    }

    pub fn raw(&self) -> HANDLE {
        self.handle.raw()
    }

    pub fn assign(&self, process: HANDLE) -> io::Result<()> {
        ok(unsafe { AssignProcessToJobObject(self.raw(), process) })
    }

    pub fn assign_current(&self) -> io::Result<()> {
        self.assign(unsafe { GetCurrentProcess() })
    }

    pub fn contains(&self, process: HANDLE) -> bool {
        let mut r = 0;
        unsafe { IsProcessInJob(process, self.raw(), &mut r) != 0 && r != 0 }
    }

    /// Every process in the job now (nested jobs included).
    pub fn pids(&self) -> io::Result<Vec<u32>> {
        let mut cap = 256usize;
        loop {
            // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32 counts, then ULONG_PTR ids.
            let header = 8usize;
            let bytes = header + cap * size_of::<usize>();
            let mut buf = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let mut ret = 0u32;
            let r = unsafe { QueryInformationJobObject(self.raw(), JobObjectBasicProcessIdList, buf.as_mut_ptr() as *mut _, bytes as u32, &mut ret) };
            let base = buf.as_ptr() as *const u8;
            let assigned = unsafe { *(base as *const u32) } as usize;
            let listed = unsafe { *(base.add(4) as *const u32) } as usize;
            if r == 0 {
                let e = unsafe { GetLastError() };
                if e == ERROR_MORE_DATA && cap < 1 << 16 {
                    cap = (assigned + 64).max(cap * 2);
                    continue;
                }
                return Err(io::Error::from_raw_os_error(e as i32));
            }
            if assigned > listed && cap < 1 << 16 {
                cap = assigned + 64;
                continue;
            }
            let ids = unsafe { std::slice::from_raw_parts(base.add(header) as *const usize, listed) };
            return Ok(ids.iter().map(|&p| p as u32).collect());
        }
    }

    /// How many processes in the job are still running.
    pub fn active(&self) -> u32 {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        let r = unsafe {
            QueryInformationJobObject(self.raw(), JobObjectBasicAccountingInformation, &mut info as *mut _ as *mut _, size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut())
        };
        if r == 0 {
            0
        } else {
            info.ActiveProcesses
        }
    }

    pub fn terminate(&self, code: u32) -> io::Result<()> {
        ok(unsafe { TerminateJobObject(self.raw(), code) })
    }
}

/// Starts `cmd` suspended, puts it in `job`, then lets it run: it and anything
/// it ever starts are in the job from their first instruction.
pub fn spawn_into_job(job: &Job, cmd: &mut Command, hide_console: bool) -> io::Result<Child> {
    let mut child = spawn_suspended(cmd, hide_console)?;
    let ph = child.as_raw_handle() as HANDLE;
    if let Err(e) = job.assign(ph) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    if let Err(e) = resume_threads(child.id()) {
        let _ = job.terminate(1);
        let _ = child.wait();
        return Err(e);
    }
    Ok(child)
}

/// Starts `cmd` with its first thread suspended: nothing of it has run yet.
/// `resume_threads` lets it go.
pub fn spawn_suspended(cmd: &mut Command, hide_console: bool) -> io::Result<Child> {
    let mut flags = CREATE_SUSPENDED;
    if hide_console {
        flags |= CREATE_NO_WINDOW;
    }
    cmd.creation_flags(flags);
    cmd.spawn()
}

pub fn resume_threads(pid: u32) -> io::Result<()> {
    let snap = Handle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) }).ok_or_else(io::Error::last_os_error)?;
    let mut te: THREADENTRY32 = unsafe { zeroed() };
    te.dwSize = size_of::<THREADENTRY32>() as u32;
    let mut resumed = 0;
    let mut more = unsafe { Thread32First(snap.raw(), &mut te) } != 0;
    while more {
        if te.th32OwnerProcessID == pid {
            if let Some(t) = Handle::new(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, te.th32ThreadID) }) {
                if unsafe { ResumeThread(t.raw()) } != u32::MAX {
                    resumed += 1;
                }
            }
        }
        more = unsafe { Thread32Next(snap.raw(), &mut te) } != 0;
    }
    if resumed == 0 {
        Err(io::Error::other("no thread to resume"))
    } else {
        Ok(())
    }
}

/// Starts a program outside Evani's jobs on purpose (a link opened in your
/// browser, Explorer, the updater): it must outlive Evani.
/// Never in Evani's install folder (or with no working folder given): it would
/// keep that folder busy after Evani has closed and stop the next update.
pub fn spawn_outward(cmd: &mut Command) -> io::Result<Child> {
    crate::holders::outward_cwd(cmd);
    cmd.creation_flags(outward_flags(false));
    cmd.spawn()
}

/// The creation flags of an outward start. `no_console`: the program gets a
/// console of its own that is never shown (CREATE_NO_WINDOW), which every
/// console program it runs in turn shares, so none of them opens a window
/// (E.Mesh's emesh.cmd running python, uv or powershell, TOOL-47). Otherwise,
/// as before, no console at all (DETACHED_PROCESS): a console program it starts
/// gets a new, visible one. The two can't be combined (Windows ignores
/// CREATE_NO_WINDOW with DETACHED_PROCESS). Both leave Evani's job.
pub fn outward_flags(no_console: bool) -> u32 {
    CREATE_BREAKAWAY_FROM_JOB | if no_console { CREATE_NO_WINDOW } else { DETACHED_PROCESS }
}

/// `spawn_outward` for a program whose own console programs must never show a
/// window: only when asked for explicitly (native.rs spawn-detached `hidden`).
pub fn spawn_outward_hidden(cmd: &mut Command) -> io::Result<Child> {
    crate::holders::outward_cwd(cmd);
    cmd.creation_flags(outward_flags(true));
    cmd.spawn()
}

/// An outward start in a job of its own (E.Mesh's Install, TOOL-47; native.rs
/// spawn-detached `job`): it leaves Evani's job as `spawn_outward` does, then
/// joins a new job before its first instruction, so everything it starts is in
/// that job and nothing else ever is. Ending the job ends exactly that tree,
/// never a program that was later given one of its process ids. No
/// KILL_ON_JOB_CLOSE (it outlives Evani, as every outward start does);
/// BREAKAWAY_OK, so a program in it may still leave on purpose.
pub fn spawn_outward_in_job(cmd: &mut Command, no_console: bool) -> io::Result<(Child, Job)> {
    crate::holders::outward_cwd(cmd);
    spawn_in_new_job(cmd, outward_flags(no_console))
}

/// `cmd` with these creation flags, started suspended, put in a new job of its
/// own (no KILL_ON_JOB_CLOSE, BREAKAWAY_OK), then let go.
pub fn spawn_in_new_job(cmd: &mut Command, flags: u32) -> io::Result<(Child, Job)> {
    let job = Job::create(None, false, true)?;
    cmd.creation_flags(flags | CREATE_SUSPENDED);
    let mut child = cmd.spawn()?;
    if let Err(e) = job.assign(child.as_raw_handle() as HANDLE) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    if let Err(e) = resume_threads(child.id()) {
        let _ = job.terminate(1);
        let _ = child.wait();
        return Err(e);
    }
    Ok((child, job))
}

/// The detached children the Rust shell started (native.rs spawn-detached),
/// kept by the id the sidecar gave each one, with a handle of the shell's own to
/// its process (and its job, if it has one) until its waiting thread sees it
/// end. They are ended only through those handles, never by a process id:
/// Windows keeps an id for its process while any handle to it is open, and
/// gives it to the next program once it has gone (the E.Mesh review's N1).
#[derive(Default)]
pub struct KeptChildren {
    map: std::sync::Mutex<std::collections::HashMap<String, KeptChild>>,
}

struct KeptChild {
    process: Handle,
    job: Option<Job>,
}

impl KeptChildren {
    pub fn new() -> KeptChildren {
        KeptChildren::default()
    }

    /// Keeps a handle to `child`'s process (and its job) under `id`. Refused
    /// when the id is empty or already in use (nothing is replaced); the job
    /// comes back with the error, so the caller can end what it started.
    pub fn keep(&self, id: &str, child: &Child, job: Option<Job>) -> Result<(), (io::Error, Option<Job>)> {
        let mut out: HANDLE = null_mut();
        if let Err(e) = ok(unsafe { DuplicateHandle(GetCurrentProcess(), child.as_raw_handle() as HANDLE, GetCurrentProcess(), &mut out, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, 0) }) {
            return Err((e, job));
        }
        let Some(process) = Handle::new(out) else { return Err((io::Error::last_os_error(), job)) };
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if id.is_empty() || map.contains_key(id) {
            return Err((io::Error::other(format!("a child is already kept as {id:?}")), job));
        }
        map.insert(id.to_string(), KeptChild { process, job });
        Ok(())
    }

    /// It has ended (its waiting thread saw it): its handles close, and from
    /// now on `end` says "gone".
    pub fn forget(&self, id: &str) {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    }

    /// Whether a child is kept under `id`.
    pub fn has(&self, id: &str) -> bool {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).contains_key(id)
    }

    /// Ends the child kept under `id`: its process through the kept handle, or
    /// with `tree` its whole job. "ended"; "gone" (it had ended, or nothing is
    /// kept under that id: nothing was done); "no-tree" (a tree was asked for
    /// and it has no job of its own: nothing was done); "failed".
    pub fn end(&self, id: &str, tree: bool) -> &'static str {
        let map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        let Some(k) = map.get(id) else { return "gone" };
        if tree {
            return match &k.job {
                // Everything in it was started by it: its own processes, whether or not the first has ended.
                Some(job) => match job.terminate(1) {
                    Ok(()) => "ended",
                    Err(_) => "failed",
                },
                None => "no-tree",
            };
        }
        end_process(k.process.raw(), END_SETTLE_MS)
    }
}

/// How long `end` waits on a child's handle when ending it fails: a process
/// already on its way out refuses TerminateProcess, and ends a moment later.
pub const END_SETTLE_MS: u32 = 100;

/// Ends one process through a handle to it: "gone" if it had ended (nothing
/// was done), "ended", or, when ending it fails, "gone" if it has ended within
/// `settle_ms` (it was already exiting: the third review's note a) and
/// otherwise "failed".
fn end_process(h: HANDLE, settle_ms: u32) -> &'static str {
    if unsafe { WaitForSingleObject(h, 0) } != WAIT_TIMEOUT {
        return "gone";
    }
    if unsafe { TerminateProcess(h, 1) } != 0 {
        return "ended";
    }
    if unsafe { WaitForSingleObject(h, settle_ms) } == WAIT_OBJECT_0 {
        "gone"
    } else {
        "failed"
    }
}

pub fn open_process(pid: u32, access: u32) -> Option<Handle> {
    Handle::new(unsafe { OpenProcess(access, 0, pid) })
}

pub fn creation_time(h: HANDLE) -> Option<u64> {
    let mut c: FILETIME = unsafe { zeroed() };
    let mut e = c;
    let mut k = c;
    let mut u = c;
    if unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) } == 0 {
        return None;
    }
    Some(((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64)
}

/// The processor time a process has used, kernel + user (100 ns units). Read
/// through a handle kept past its exit, it is its final total (the stuck-command
/// watch counts finished programs with it: sessionLifeCore.ts, bgTreeCore.ts).
pub fn cpu_time(h: HANDLE) -> Option<u64> {
    let mut c: FILETIME = unsafe { zeroed() };
    let mut e = c;
    let mut k = c;
    let mut u = c;
    if unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) } == 0 {
        return None;
    }
    let ft = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
    Some(ft(k).saturating_add(ft(u)))
}

/// A process's start time (Windows file time, 100 ns units): with the id, it
/// names one process for good (ids are reused).
pub fn start_time(pid: u32) -> Option<u64> {
    let h = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    creation_time(h.raw())
}

/// Is this exact process (id and start time) still running?
pub fn alive(pid: u32, start: u64) -> bool {
    let Some(h) = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE) else { return false };
    creation_time(h.raw()) == Some(start) && unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_TIMEOUT
}

/// Ends this exact process (id and start time checked first). True if it was ended.
pub fn kill_exact(pid: u32, start: u64) -> bool {
    let Some(h) = open_process(pid, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE) else { return false };
    if creation_time(h.raw()) != Some(start) || unsafe { WaitForSingleObject(h.raw(), 0) } != WAIT_TIMEOUT {
        return false;
    }
    unsafe { TerminateProcess(h.raw(), 1) != 0 }
}

pub fn suspend_pid(pid: u32) -> bool {
    match open_process(pid, PROCESS_SUSPEND_RESUME) {
        Some(h) => unsafe { NtSuspendProcess(h.raw()) >= 0 },
        None => false,
    }
}

pub fn resume_pid(pid: u32) -> bool {
    match open_process(pid, PROCESS_SUSPEND_RESUME) {
        Some(h) => unsafe { NtResumeProcess(h.raw()) >= 0 },
        None => false,
    }
}

/// Suspends or resumes this exact process, its start time checked on the same
/// handle first (Pause, jobFreeze.ts): "ok", "gone", "other" (the id now names
/// another process), "denied" or "failed", as the old PowerShell freezer said.
pub fn freeze_exact(pid: u32, start: u64, suspend: bool) -> &'static str {
    const ACCESS_DENIED: u32 = 5;
    const STILL_ACTIVE: u32 = 259;
    let raw = unsafe { OpenProcess(PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    let Some(h) = Handle::new(raw) else {
        return if unsafe { GetLastError() } == ACCESS_DENIED { "denied" } else { "gone" };
    };
    match creation_time(h.raw()) {
        None => return "failed",
        Some(c) if c != start => return "other",
        _ => {}
    }
    let mut code = 0u32;
    if unsafe { windows_sys::Win32::System::Threading::GetExitCodeProcess(h.raw(), &mut code) } != 0 && code != STILL_ACTIVE {
        return "gone";
    }
    let s = unsafe {
        if suspend {
            NtSuspendProcess(h.raw())
        } else {
            NtResumeProcess(h.raw())
        }
    };
    if s >= 0 {
        "ok"
    } else {
        "failed"
    }
}

/// The program file a process runs (full path), if it can be read.
pub fn image_path(pid: u32) -> Option<String> {
    let h = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(h.raw(), 0, buf.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

/// Is this the hidden console host Windows starts beside a console program?
pub fn is_console_host(pid: u32) -> bool {
    image_path(pid).is_some_and(|p| p.to_ascii_lowercase().ends_with("\\conhost.exe"))
}

/// Is `pid` in the job named `name`? (The tree printer's check.)
pub fn pid_in_job(job: &Job, pid: u32) -> bool {
    match open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION) {
        Some(h) => job.contains(h.raw()),
        None => false,
    }
}

#[cfg(test)]
mod outward_tests {
    use super::*;

    // E.Mesh's starts (TOOL-47): a console of their own that is never shown, so python, uv or powershell run by emesh.cmd
    // open no window; still outside Evani's job. Asserted on the flags alone: nothing is started, no window can appear.
    #[test]
    fn outward_no_console_hides_every_console_and_leaves_the_job() {
        let f = outward_flags(true);
        assert_eq!(f & CREATE_NO_WINDOW, CREATE_NO_WINDOW);
        assert_eq!(f & CREATE_BREAKAWAY_FROM_JOB, CREATE_BREAKAWAY_FROM_JOB);
        // Windows ignores CREATE_NO_WINDOW beside DETACHED_PROCESS: the two must never be combined.
        assert_eq!(f & DETACHED_PROCESS, 0);
    }

    // Every other outward start keeps its old flags.
    #[test]
    fn outward_default_is_unchanged() {
        assert_eq!(outward_flags(false), CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS);
        assert_eq!(outward_flags(false) & CREATE_NO_WINDOW, 0);
    }

    // A harmless hidden command (no window: CREATE_NO_WINDOW; nothing outside this PC): cmd.exe from Windows' own folder.
    fn cmd(line: &str) -> Command {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let mut c = Command::new(format!(r"{root}\System32\cmd.exe"));
        c.raw_arg(format!("/d /c {line}")).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        c
    }

    fn until(what: &str, mut f: impl FnMut() -> bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !f() {
            assert!(std::time::Instant::now() < end, "timed out waiting: {what}");
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }

    // E.Mesh's Install (the review's N1): its whole tree is in a job of its own from its first instruction, and Stop, the hard
    // cap and Quit end exactly that job through the shell's handle. Started without leaving this test's own job (a test
    // runner may be in one that forbids it); the job part is the same as spawn_outward_in_job's.
    #[test]
    fn a_job_start_is_ended_by_its_own_job_never_by_an_id() {
        let kept = KeptChildren::new();
        let (mut child, job) = spawn_in_new_job(&mut cmd("ping -n 60 127.0.0.1"), CREATE_NO_WINDOW).expect("start");
        let is_ping = |p: u32| image_path(p).is_some_and(|i| i.to_ascii_lowercase().ends_with("\\ping.exe"));
        // cmd.exe's hidden console host joins first; ping.exe, which cmd.exe starts, a moment later.
        until("cmd.exe has started ping.exe in its job", || job.pids().map(|p| p.into_iter().any(is_ping)).unwrap_or(false));
        let tree: Vec<(u32, u64)> = job.pids().unwrap().into_iter().filter_map(|p| start_time(p).map(|s| (p, s))).collect();
        assert!(tree.iter().any(|(p, _)| is_ping(*p)) && tree.iter().any(|(p, _)| *p == child.id()), "cmd.exe and ping.exe are in the job: {tree:?}");
        assert!(kept.keep("c.test.1", &child, Some(job)).is_ok());
        assert!(kept.keep("c.test.1", &child, None).is_err(), "an id in use is never replaced");
        assert!(kept.keep("", &child, None).is_err(), "nor kept without an id");
        assert_eq!(kept.end("c.test.1", true), "ended");
        child.wait().unwrap();
        until("every process of the tree has ended", || tree.iter().all(|(p, s)| !alive(*p, *s)));
        kept.forget("c.test.1");
        assert_eq!(kept.end("c.test.1", true), "gone", "once forgotten nothing is ended");
        assert_eq!(kept.end("c.test.1", false), "gone");
    }

    // The third review's note a): a child already on its way out refuses to be ended, and is gone a moment later: that is
    // "gone" once it has ended within the wait, not "failed". A handle without the right to end it stands in for the refusal;
    // the child is ping.exe itself (no grandchild left behind), ended through this test's own handle to it.
    #[test]
    fn ending_a_child_that_is_already_exiting_says_gone() {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let mut c = Command::new(format!(r"{root}\System32\PING.EXE"));
        c.args(["-n", "60", "127.0.0.1"]).creation_flags(CREATE_NO_WINDOW).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        let mut child = c.spawn().expect("start");
        let mut out: HANDLE = null_mut();
        ok(unsafe { DuplicateHandle(GetCurrentProcess(), child.as_raw_handle() as HANDLE, GetCurrentProcess(), &mut out, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, 0) }).expect("a handle that can't end it");
        let h = Handle::new(out).expect("handle");
        assert_eq!(end_process(h.raw(), 50), "failed", "still running after the wait: not proven ended");
        let ender = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            child.kill().expect("ends it through its own handle");
            child.wait().expect("wait")
        });
        assert_eq!(end_process(h.raw(), 10_000), "gone", "it ended during the wait: gone, not failed");
        ender.join().unwrap();
        assert_eq!(end_process(h.raw(), 0), "gone");
    }

    // A child that has ended is never ended again: through its own handle it is "gone", whatever program has its id now.
    #[test]
    fn an_ended_child_is_gone_and_nothing_is_ended() {
        let kept = KeptChildren::new();
        let mut c = cmd("exit 3");
        c.creation_flags(CREATE_NO_WINDOW);
        let mut child = c.spawn().expect("start");
        assert!(kept.keep("c.test.2", &child, None).is_ok());
        assert_eq!(child.wait().unwrap().code(), Some(3));
        assert_eq!(kept.end("c.test.2", false), "gone", "it had ended: nothing was done");
        assert_eq!(kept.end("c.test.2", true), "no-tree", "no job of its own: no tree is looked for");
        kept.forget("c.test.2");
        assert!(!kept.has("c.test.2"));
        assert_eq!(kept.end("c.test.2", false), "gone");
        assert_eq!(kept.end("never-kept", false), "gone", "an unknown id ends nothing");
    }
}
