// Closing what the processes list picked (procManagerCore.ts decides; checked
// again here), Windows. Port of the C# helper's Kill, Verify, KillTrees,
// Grow, CloseWindows and WaitAll: politely first (visible windows asked to
// close), then for good, deepest first, each by id and start time.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use procown::win::{creation_time, open_process, Handle, SYNCHRONIZE};
use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{HANDLE, HWND, LPARAM, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, WM_CLOSE};

use crate::scan::{image_of, is_browser, never, your_browser};
use crate::track::processes;
use crate::{say, Owner};

fn parse_item(item: &str) -> Option<(u32, u64)> {
    let (p, c) = item.split_once(':')?;
    let pid: u32 = p.parse().ok()?;
    let created: u64 = c.parse().ok()?;
    (pid > 0 && !c.contains(':')).then_some((pid, created))
}

fn ended(h: HANDLE) -> bool {
    unsafe { WaitForSingleObject(h, 0) == WAIT_OBJECT_0 }
}

/// The polite step: ask their visible windows to close.
pub fn close_windows(pids: &HashSet<u32>) {
    unsafe extern "system" fn each(hwnd: HWND, l: LPARAM) -> BOOL {
        let set = &*(l as *const HashSet<u32>);
        let mut owner = 0u32;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if set.contains(&owner) && IsWindowVisible(hwnd) != 0 {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
        1
    }
    unsafe { EnumWindows(Some(each), pids as *const HashSet<u32> as LPARAM) };
}

pub fn wait_all(handles: &[HANDLE], ms: u64) -> bool {
    let until = Instant::now() + Duration::from_millis(ms);
    loop {
        if handles.iter().all(|h| ended(*h)) {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A process picked for closing (outside any session): its handle, start
/// time and depth in the tree.
struct Pick {
    pid: u32,
    created: u64,
    handle: Option<Handle>,
    depth: u32,
    browser: bool,
}

impl Owner {
    /// "kill <id> <root> <graceMs> <pid>:<created>,…": close what Evani planned
    /// in that session, plus what those started since, inside that session's
    /// job. Says "killed <id> <ended by itself> <ended for good> <failed> <refused>".
    pub fn kill(&self, id: &str, root: u32, grace_ms: u64, list: &str) {
        let mut targets: Vec<(u32, u32, u64, Arc<Handle>)> = Vec::new(); // pid, parent, created, handle
        let mut chosen: HashSet<u32> = HashSet::new();
        let mut refused = 0;
        {
            let procs = self.procs.lock().unwrap();
            for item in list.split(',') {
                let ok = parse_item(item).and_then(|(pid, created)| procs.get(&pid).filter(|p| p.created == created && p.root == root && p.pid != root && !never(&p.exe)));
                match ok {
                    Some(p) => {
                        if chosen.insert(p.pid) {
                            targets.push((p.pid, p.parent, p.created, p.handle.clone()));
                        }
                    }
                    None => refused += 1,
                }
            }
            let mut more = !targets.is_empty();
            while more {
                more = false;
                for q in procs.values() {
                    if chosen.contains(&q.pid) || q.root != root || q.pid == root || !chosen.contains(&q.parent) {
                        continue;
                    }
                    match procs.get(&q.parent) {
                        Some(up) if q.created >= up.created && !never(&q.exe) => {}
                        _ => continue,
                    }
                    chosen.insert(q.pid);
                    targets.push((q.pid, q.parent, q.created, q.handle.clone()));
                    more = true;
                }
            }
        }
        let (mut done, mut forced, mut failed) = (0, 0, 0);
        if !targets.is_empty() {
            let job = self.by_root(root);
            let handles: Vec<HANDLE> = targets.iter().map(|t| t.3.raw()).collect();
            close_windows(&chosen);
            wait_all(&handles, grace_ms);
            let parent_of: HashMap<u32, u32> = targets.iter().map(|t| (t.0, t.1)).collect();
            let depth = |pid: u32| {
                let (mut d, mut cur) = (0, pid);
                while d < 64 {
                    match parent_of.get(&cur) {
                        Some(&up) if up != cur && parent_of.contains_key(&up) => {
                            cur = up;
                            d += 1;
                        }
                        _ => break,
                    }
                }
                d
            };
            targets.sort_by_key(|t| std::cmp::Reverse(depth(t.0)));
            for t in &targets {
                let h = t.3.raw();
                if ended(h) {
                    done += 1;
                    continue;
                }
                // Only inside that session's own job (not merely Evani's).
                let inside = job.as_ref().and_then(|s| s.job.as_ref()).is_some_and(|j| j.contains(h));
                if !inside {
                    failed += 1;
                    continue;
                }
                if unsafe { TerminateProcess(h, 1) } != 0 {
                    forced += 1;
                    unsafe { WaitForSingleObject(h, 2000) };
                } else {
                    failed += 1;
                }
            }
        }
        say(&format!("killed {id} {done} {forced} {failed} {refused}"));
    }

    /// "verify <id> <pid>:<created>,…": which of these (left from before) still
    /// run, the same processes.
    pub fn verify(&self, id: &str, list: &str) {
        let alive: Vec<String> = list.split(',').filter_map(parse_item).filter(|(p, c)| procown::win::alive(*p, *c)).map(|(p, c)| format!("{p}:{c}")).collect();
        say(&format!("verified {id} {}", if alive.is_empty() { "-".into() } else { alive.join(",") }));
    }

    /// "freeze <req> suspend|resume <pid>:<created>,…" (Pause, jobFreeze.ts):
    /// each exact process suspended or resumed, never Evani or this helper.
    /// Says "froze <req> <pid>:<created>:<ok|gone|other|denied|failed>,…".
    pub fn freeze(&self, req: &str, suspend: bool, list: &str) {
        let out: Vec<String> = list
            .split(',')
            .filter_map(parse_item)
            .take(2000)
            .map(|(p, c)| {
                let r = if p <= 4 || p == self.app.pid || p == self.me { "denied" } else { procown::win::freeze_exact(p, c, suspend) };
                format!("{p}:{c}:{r}")
            })
            .collect();
        say(&format!("froze {req} {}", if out.is_empty() { "-".into() } else { out.join(",") }));
    }

    /// What the picked ones started after them (from a fresh list), added to
    /// the picks. Never Evani, this helper, a session, a Windows process, or
    /// your own browser (unless a test browser started it). Returns how many it refused.
    fn grow(&self, picks: &mut Vec<Pick>, chosen: &mut HashSet<u32>, live: &HashSet<u32>) -> usize {
        let mut refused = 0;
        let all = processes();
        let mut todo: VecDeque<(u32, u64, u32, bool)> = picks.iter().map(|p| (p.pid, p.created, p.depth, p.browser)).collect();
        while let Some((up_pid, up_created, up_depth, up_browser)) = todo.pop_front() {
            for (pid, parent, _) in &all {
                let pid = *pid;
                if *parent != up_pid || chosen.contains(&pid) || pid == self.app.pid || pid == self.me || live.contains(&pid) {
                    continue;
                }
                let Some(c) = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE) else { continue };
                let exe = image_of(c.raw());
                let at = creation_time(c.raw());
                let Some(at) = at.filter(|at| *at >= up_created) else {
                    refused += 1;
                    continue;
                };
                if never(&exe) || (!up_browser && your_browser(pid, at, &exe)) {
                    refused += 1;
                    continue;
                }
                let browser = is_browser(&exe);
                chosen.insert(pid);
                picks.push(Pick { pid, created: at, handle: Some(c), depth: up_depth + 1, browser });
                todo.push_back((pid, at, up_depth + 1, browser));
            }
        }
        refused
    }

    /// "killout <id> <graceMs> <pid>:<created>,…" (and "killorphan"): programs
    /// outside the sessions that Evani tied to a project, each by id and start
    /// time, with what they started after them. Politely first, then for good,
    /// deepest first; then once more for anything they started meanwhile.
    pub fn kill_trees(&self, id: &str, grace_ms: u64, list: &str) {
        let mut picks: Vec<Pick> = Vec::new();
        let mut chosen: HashSet<u32> = HashSet::new();
        let live = self.live_roots();
        let (mut done, mut forced, mut failed, mut refused) = (0, 0, 0, 0);
        for item in list.split(',') {
            let Some((pid, created)) = parse_item(item) else {
                refused += 1;
                continue;
            };
            if chosen.contains(&pid) {
                continue;
            }
            if pid == self.app.pid || pid == self.me || live.contains(&pid) {
                refused += 1;
                continue;
            }
            let Some(h) = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE) else {
                if procown::win::start_time(pid) == Some(created) {
                    failed += 1;
                } else {
                    done += 1;
                }
                continue;
            };
            let exe = image_of(h.raw());
            if creation_time(h.raw()) != Some(created) || never(&exe) || your_browser(pid, created, &exe) {
                refused += 1;
                continue;
            }
            chosen.insert(pid);
            picks.push(Pick { pid, created, handle: Some(h), depth: 0, browser: is_browser(&exe) });
        }
        if !picks.is_empty() {
            refused += self.grow(&mut picks, &mut chosen, &live);
            let handles: Vec<HANDLE> = picks.iter().filter_map(|p| p.handle.as_ref().map(|h| h.raw())).collect();
            close_windows(&chosen);
            wait_all(&handles, grace_ms);
            for _ in 0..2 {
                picks.sort_by_key(|p| std::cmp::Reverse(p.depth));
                for p in picks.iter_mut() {
                    let Some(h) = p.handle.take() else { continue };
                    if ended(h.raw()) {
                        done += 1;
                    } else if unsafe { TerminateProcess(h.raw(), 1) } != 0 {
                        forced += 1;
                        unsafe { WaitForSingleObject(h.raw(), 2000) };
                    } else {
                        failed += 1;
                    }
                }
                // Anything they started while closing.
                let before = picks.len();
                self.grow(&mut picks, &mut chosen, &live);
                if picks.len() == before {
                    break;
                }
            }
        }
        say(&format!("killed {id} {done} {forced} {failed} {refused}"));
    }
}
