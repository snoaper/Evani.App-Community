// The session manifest: what each session started (ids with start times,
// process groups, job names), saved at every change to <data>/sessions.json,
// so the next launch can end anything left from a run that crashed or was
// force-quit. A process is only ever ended when its id AND start time still
// match (ids are reused), and never while the Evani that wrote the manifest is
// still running.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

use crate::platform;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub start: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ManifestSession {
    pub id: String,
    pub name: String,
    pub provider: String,
    /// The signed-in account as the app names it, the project folder and its
    /// Bypass choice (shown in the processes list; never a token).
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub bypass: bool,
    pub root: Proc,
    /// macOS/Unix: the session's process group.
    pub group: Option<u32>,
    /// Windows: the session's job name.
    pub job: Option<String>,
    pub started_ms: u64,
    /// Processes seen in the session (Unix sweep; Windows for the report).
    pub seen: Vec<Proc>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Manifest {
    pub app: Proc,
    pub saved_ms: u64,
    pub sessions: Vec<ManifestSession>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ReapReport {
    pub previous_app_still_running: bool,
    pub ended: Vec<Proc>,
    pub already_gone: usize,
    /// Ids now used by a different process (start time differs): left alone.
    pub reused_ids_left_alone: usize,
}

pub fn load(path: &Path) -> Option<Manifest> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

pub fn save(path: &Path, m: &Manifest) -> std::io::Result<()> {
    if let Some(d) = path.parent() {
        fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(m)?)?;
    fs::rename(&tmp, path)
}

/// Ends what a previous run left behind. Called once at launch, before any
/// new session starts.
pub fn reap(prev: &Manifest) -> ReapReport {
    let mut r = ReapReport::default();
    if prev.app.pid != 0 && prev.app.pid != std::process::id() && platform::alive(prev.app.pid, prev.app.start) {
        r.previous_app_still_running = true;
        return r;
    }
    let mut targets: Vec<Proc> = Vec::new();
    for s in &prev.sessions {
        targets.push(s.root.clone());
        targets.extend(s.seen.iter().cloned());
        #[cfg(unix)]
        if let Some(g) = s.group {
            // Members of the old group that started before the manifest was
            // saved (a group id can only be reused once the old group is empty).
            for (p, started_s) in crate::snapshot::group_members(g) {
                if started_s <= prev.saved_ms / 1000 + 1 {
                    if let Some(st) = platform::start_time(p) {
                        targets.push(Proc { pid: p, start: st });
                    }
                }
            }
        }
    }
    targets.sort_by_key(|p| (p.pid, p.start));
    targets.dedup();
    for p in targets {
        if p.pid == 0 || p.pid == std::process::id() {
            continue;
        }
        match platform::start_time(p.pid) {
            None => r.already_gone += 1,
            Some(st) if st != p.start => r.reused_ids_left_alone += 1,
            Some(_) => {
                if platform::kill_exact(p.pid, p.start) {
                    r.ended.push(p);
                } else if !platform::alive(p.pid, p.start) {
                    r.already_gone += 1;
                }
            }
        }
    }
    r
}
