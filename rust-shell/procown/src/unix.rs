// macOS (and other Unix): a process group per session.
//
//   - A session's first process starts as the leader of a new process group
//     (setpgid before exec), so everything it starts is in that group unless
//     it moves itself out. Stop sends SIGTERM to the group, waits, then SIGKILL.
//   - Pause: SIGSTOP to the group; resume: SIGCONT.
//   - What can't be guaranteed: a process that calls setsid() or setpgid()
//     leaves the group. It is found by the descendant sweep (session.rs): its
//     parent chain while the parent lives, and the inherited marker in its
//     environment (EVANI_SESSION_OWNER, added to each session on Unix) after
//     the parent has gone. A double-forked daemon that also clears its
//     environment can't be found; that is stated in DECISIONS.md.
//   - No kill-on-close exists on macOS. A crash is covered by the launcher's
//     watch (`evani-launch --watch`: kqueue NOTE_EXIT on Evani, then it ends
//     its group) and by the manifest reaper at the next start.

use std::io;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};

pub fn spawn_in_group(cmd: &mut Command) -> io::Result<Child> {
    cmd.process_group(0);
    cmd.spawn()
}

pub fn spawn_outward(cmd: &mut Command) -> io::Result<Child> {
    crate::holders::outward_cwd(cmd);
    cmd.process_group(0);
    cmd.spawn()
}

/// No console windows to hide outside Windows: the same as `spawn_outward`.
pub fn spawn_outward_hidden(cmd: &mut Command) -> io::Result<Child> {
    spawn_outward(cmd)
}

pub fn signal_group(pgid: u32, sig: i32) -> bool {
    unsafe { libc::killpg(pgid as libc::pid_t, sig) == 0 }
}

pub fn group_of(pid: u32) -> Option<u32> {
    let g = unsafe { libc::getpgid(pid as libc::pid_t) };
    if g < 0 {
        None
    } else {
        Some(g as u32)
    }
}

#[cfg(target_os = "macos")]
pub fn start_time(pid: u32) -> Option<u64> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let r = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    if r != size {
        return None;
    }
    Some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

#[cfg(not(target_os = "macos"))]
pub fn start_time(pid: u32) -> Option<u64> {
    // Linux: field 22 of /proc/<pid>/stat (clock ticks since boot).
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after = &s[s.rfind(')')? + 2..];
    after.split_whitespace().nth(19)?.parse().ok()
}

pub fn alive(pid: u32, start: u64) -> bool {
    let exists = unsafe { libc::kill(pid as libc::pid_t, 0) == 0 };
    exists && start_time(pid) == Some(start) && !is_zombie(pid)
}

#[cfg(target_os = "macos")]
fn is_zombie(pid: u32) -> bool {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let r = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    r == size && info.pbi_status == libc::SZOMB as u32
}

#[cfg(not(target_os = "macos"))]
fn is_zombie(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).map(|s| s.rfind(')').map(|i| s[i + 2..].starts_with('Z')).unwrap_or(false)).unwrap_or(false)
}

pub fn kill_exact(pid: u32, start: u64) -> bool {
    alive(pid, start) && unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) == 0 }
}

pub fn suspend_pid(pid: u32) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGSTOP) == 0 }
}

pub fn resume_pid(pid: u32) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGCONT) == 0 }
}
