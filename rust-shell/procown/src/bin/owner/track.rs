// What each session's job holds, as it happens (Windows): the completion
// port reports every process that joins or leaves a session job (key: the
// session), the 2-second pass backs it up. Each process is said once
// (`proc`), with its parent and command line read from its own memory (PEB),
// and kept by a handle so its id can't be reused while it is listed. Port of
// the C# helper's Track, Details, Gone, Reap, PortLoop and Close
// (processJobCore.ts), keyed by the session's root (the CLI) as before.

use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::{size_of, zeroed};
use std::sync::Arc;
use std::time::Duration;

use procown::manifest::Proc;
use procown::win::{creation_time, open_process, Handle, MSG_ABNORMAL_EXIT_PROCESS, MSG_EXIT_PROCESS, MSG_NEW_PROCESS, SYNCHRONIZE};
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::IO::{GetQueuedCompletionStatus, OVERLAPPED};
use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ};

use crate::scan::{image_of, never, read_peb, your_browser};
use crate::sessions::Sess;
use crate::{clean, say, Owner};

/// A process a session's job reported, with the handle that keeps its id ours.
/// The handle is shared: a Stop or close in progress keeps it open after the
/// process is no longer listed.
pub struct TProc {
    pub pid: u32,
    pub session_key: usize,
    /// The session's root (its CLI): the old protocol's "session".
    pub root: u32,
    pub parent: u32,
    pub created: u64,
    pub handle: Arc<Handle>,
    pub exe: String,
}

/// Every process on the PC now: (pid, parent, program file name).
pub fn processes() -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    let Some(snap) = Handle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return out };
    let mut e: PROCESSENTRY32W = unsafe { zeroed() };
    e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snap.raw(), &mut e) } != 0;
    while more {
        let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
        out.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n])));
        more = unsafe { Process32NextW(snap.raw(), &mut e) } != 0;
    }
    out
}

impl Owner {
    pub fn by_key(&self, key: usize) -> Option<Arc<Sess>> {
        self.sessions.lock().unwrap().iter().rev().find(|s| s.key == key).cloned()
    }

    /// Root pids of the sessions listed now (the C# helper's `sessions.Keys`).
    pub fn live_roots(&self) -> HashSet<u32> {
        self.sessions.lock().unwrap().iter().filter_map(|s| s.root_pid()).collect()
    }

    /// The session's job now: its CLI found (first time), every member said.
    pub fn look(&self, s: &Arc<Sess>) {
        let Some(job) = &s.job else { return };
        let Ok(pids) = job.pids() else { return };
        if pids.is_empty() {
            return;
        }
        self.ensure_root(s, &pids);
        if s.root_pid().is_none() {
            return;
        }
        let known: HashSet<u32> = self.procs.lock().unwrap().values().filter(|p| p.session_key == s.key).map(|p| p.pid).collect();
        for p in pids {
            if !known.contains(&p) {
                self.track(s, p);
            }
        }
    }

    /// The CLI is the session job's first process: the launcher puts it there
    /// suspended, before anything of it runs (E4). Windows' console host is
    /// never it.
    fn ensure_root(&self, s: &Arc<Sess>, pids: &[u32]) {
        if s.root_pid().is_some() {
            return;
        }
        let mut best: Option<(u64, u32, Handle)> = None;
        for &p in pids {
            let Some(h) = open_process(p, SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION) else { continue };
            let Some(at) = creation_time(h.raw()) else { continue };
            if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 || procown::win::is_console_host(p) {
                continue;
            }
            if best.as_ref().is_none_or(|b| at < b.0) {
                best = Some((at, p, h));
            }
        }
        let Some((at, pid, h)) = best else { return };
        {
            let mut rh = s.root_handle.lock().unwrap();
            if rh.is_some() {
                return;
            }
            *rh = Some(Arc::new(h));
        }
        self.set_root(s, Proc { pid, start: at });
    }

    /// A process joined a session's job: keep a handle, say what it is (once).
    pub fn track(&self, s: &Arc<Sess>, pid: u32) {
        let h = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE).or_else(|| open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE));
        let Some(h) = h else { return };
        let Some(created) = creation_time(h.raw()) else { return };
        {
            let mut procs = self.procs.lock().unwrap();
            if let Some(old) = procs.get(&pid) {
                if old.created == created {
                    return;
                }
                procs.remove(&pid);
            }
        }
        let root = s.root_pid().unwrap_or(pid);
        let is_root = root == pid;
        let (parent, cmd, project) = match open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ) {
            Some(r) => {
                let info = read_peb(r.raw(), false, is_root);
                (info.parent, info.cmd, info.project)
            }
            None => (0, String::new(), None),
        };
        let exe = image_of(h.raw());
        let line_exe = clean(&exe, 520);
        {
            let mut procs = self.procs.lock().unwrap();
            if procs.get(&pid).is_some_and(|p| p.created == created) {
                return; // the port and the pass both saw it: said once
            }
            procs.insert(pid, TProc { pid, session_key: s.key, root, parent, created, handle: Arc::new(h), exe });
        }
        if is_root {
            let project = Some(s.meta.project_id.clone()).filter(|p| !p.is_empty()).or(project).filter(|p| !p.is_empty());
            say(&format!("owner {root} {}", project.map(|p| clean(&p, 100).replace(' ', "_")).unwrap_or_else(|| "-".into())));
        }
        say(&format!("proc {root} {pid} {parent} {created} {line_exe}|{}", clean(&cmd, 2000)));
        self.record_seen(s, &[pid]);
    }

    /// It exited (the job said so, or its handle shows it).
    pub fn gone(&self, pid: u32) {
        let Some(p) = self.procs.lock().unwrap().remove(&pid) else { return };
        // Its final processor time too: the stuck-command watch counts finished programs (bgTreeCore.ts).
        match procown::win::cpu_time(p.handle.raw()) {
            Some(cpu) => say(&format!("gone {pid} {} {cpu}", p.created)),
            None => say(&format!("gone {pid} {}", p.created)),
        }
        if p.pid == p.root {
            if let Some(s) = self.by_key(p.session_key) {
                if !matches!(s.state(), crate::sessions::State::Stopping | crate::sessions::State::Stopped) {
                    self.on_root_exit(&s);
                }
            }
        }
    }

    /// The port's messages aren't guaranteed: any that ended unreported.
    pub fn reap_gone(&self) {
        let ended: Vec<u32> = self.procs.lock().unwrap().values().filter(|p| unsafe { WaitForSingleObject(p.handle.raw(), 0) } == WAIT_OBJECT_0).map(|p| p.pid).collect();
        for pid in ended {
            self.gone(pid);
        }
    }

    /// One completion port for every session job: key = the session, the
    /// process id comes where an OVERLAPPED would.
    pub fn port_loop(self: &Arc<Self>) {
        let Some(port) = self.port.as_ref().map(|p| p.raw()) else { return };
        loop {
            let mut msg = 0u32;
            let mut key = 0usize;
            let mut ov: *mut OVERLAPPED = std::ptr::null_mut();
            if unsafe { GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, INFINITE) } == 0 {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            let pid = ov as usize as u32;
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match msg {
                MSG_NEW_PROCESS => {
                    if let Some(s) = self.by_key(key) {
                        if s.root_pid().is_none() {
                            self.look(&s);
                        } else {
                            self.track(&s, pid);
                        }
                    }
                }
                MSG_EXIT_PROCESS | MSG_ABNORMAL_EXIT_PROCESS => self.gone(pid),
                _ => {}
            }));
            if r.is_err() {
                say("error the process watch hit a problem and carried on");
            }
        }
    }

    /// `close <root> <keep,...>`: a session ended; what it left running is
    /// stopped, except the processes named (with what started them and what
    /// they started, inside that session): a dev server for a page you have
    /// open. Its job is held while those run, so they stay owned.
    pub fn close(&self, root: u32, keep: &[u32]) {
        let Some(s) = self.by_root(root) else {
            say(&format!("closed {root} 0 0"));
            return;
        };
        if s.closed.swap(true, std::sync::atomic::Ordering::SeqCst) || s.job.is_none() {
            say(&format!("closed {root} 0 0"));
            return;
        }
        let job = s.job.as_ref().unwrap();
        let members = self.members(&s);
        let in_job: HashSet<u32> = members.iter().copied().collect();
        let mut parent_of: HashMap<u32, u32> = HashMap::new();
        let mut children_of: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, parent, _) in processes() {
            parent_of.insert(pid, parent);
            children_of.entry(parent).or_default().push(pid);
        }
        let mut kept: HashSet<u32> = HashSet::new();
        for &k in keep {
            if !in_job.contains(&k) {
                continue;
            }
            let mut down: VecDeque<u32> = VecDeque::from([k]);
            while let Some(p) = down.pop_front() {
                if !kept.insert(p) {
                    continue;
                }
                if let Some(kids) = children_of.get(&p) {
                    down.extend(kids.iter().copied().filter(|c| in_job.contains(c)));
                }
            }
            let mut cur = k;
            while let Some(&up) = parent_of.get(&cur) {
                if !in_job.contains(&up) || !kept.insert(up) {
                    break;
                }
                cur = up;
            }
        }
        let mut killed = 0;
        let mut ending: Vec<Handle> = Vec::new();
        for m in members {
            if kept.contains(&m) {
                continue;
            }
            let Some(h) = open_process(m, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE) else { continue };
            // As kill.rs: never a part of Windows, a process whose name can't be read, or the
            // user's own browser (one a session opened a page in), even inside the session's job.
            let exe = image_of(h.raw());
            if spared(&exe, creation_time(h.raw()), |at| your_browser(m, at, &exe)) {
                continue;
            }
            // Still the session's (an id reused since the list was read isn't).
            if job.contains(h.raw()) && unsafe { TerminateProcess(h.raw(), 1) } != 0 {
                killed += 1;
                ending.push(h);
            }
        }
        // Ending takes Windows a moment: `closed` means they have gone.
        let until = std::time::Instant::now() + Duration::from_secs(2);
        for h in &ending {
            let left = until.saturating_duration_since(std::time::Instant::now()).as_millis() as u32;
            unsafe { WaitForSingleObject(h.raw(), left) };
        }
        if !self.root_running(&s) && !s.ended_said.load(std::sync::atomic::Ordering::SeqCst) {
            self.on_root_exit(&s);
        }
        say(&format!("closed {root} {killed} {}", kept.len()));
        self.save_manifest();
    }
}

/// What closing a finished session leaves alone, as kill.rs does: a part of
/// Windows or a process whose name can't be read (`never`), one whose start
/// time can't be read (it can't be told apart), and the user's own browser.
fn spared(exe: &str, created: Option<u64>, your_browser: impl FnOnce(u64) -> bool) -> bool {
    if never(exe) {
        return true;
    }
    match created {
        None => true,
        Some(at) => your_browser(at),
    }
}

#[cfg(test)]
mod close_tests {
    use super::spared;

    #[test]
    fn closing_a_session_spares_windows_unnamed_and_the_users_browser() {
        let no = |_: u64| false;
        assert!(spared(r"C:\Windows\System32\csrss.exe", Some(1), no), "a part of Windows");
        assert!(spared(r"C:\Windows\explorer.exe", Some(1), no), "the desktop");
        assert!(spared("", Some(1), no), "a process whose name can't be read");
        assert!(spared(r"C:\tools\node.exe", None, no), "no start time: can't be told apart");
        assert!(spared(r"C:\Program Files\Google\Chrome\Application\chrome.exe", Some(1), |_| true), "the user's own browser");
        assert!(!spared(r"C:\Program Files\Google\Chrome\Application\chrome.exe", Some(1), no), "a test browser the session started");
        assert!(!spared(r"C:\tools\node.exe", Some(1), no), "what the session left running");
    }
}
