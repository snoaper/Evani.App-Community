// One look at the process table (sysinfo: Windows, macOS, Linux): parents,
// names, command lines, memory, CPU and start times. Used for the processes
// list, the tree printer and the Unix descendant sweep. Only ever taken on
// demand (opening the list, Stop, quit, launch), never on a timer.

use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

#[derive(Clone, Debug, Serialize)]
pub struct ProcInfo {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    pub cmd: String,
    /// Seconds since 1970.
    pub started_s: u64,
    pub mem_bytes: u64,
    pub cpu_pct: f32,
    pub status: String,
    #[serde(skip)]
    pub environ: Vec<String>,
}

pub struct Table {
    pub procs: HashMap<u32, ProcInfo>,
}

/// Refreshes `sys` and returns the table. `with_cmd` also reads command lines
/// (and, on Unix, environments: the marker sweep needs them).
pub fn take(sys: &mut System, with_cmd: bool) -> Table {
    let mut kind = ProcessRefreshKind::nothing().with_cpu().with_memory();
    if with_cmd {
        kind = kind.with_cmd(UpdateKind::OnlyIfNotSet);
        if cfg!(unix) {
            kind = kind.with_environ(UpdateKind::OnlyIfNotSet);
        }
    }
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
    let procs = sys
        .processes()
        .iter()
        .map(|(pid, p)| {
            let pid = pid.as_u32();
            (
                pid,
                ProcInfo {
                    pid,
                    parent: p.parent().map(|x| x.as_u32()),
                    name: p.name().to_string_lossy().to_string(),
                    cmd: p.cmd().iter().map(|s| s.to_string_lossy()).collect::<Vec<_>>().join(" "),
                    started_s: p.start_time(),
                    mem_bytes: p.memory(),
                    cpu_pct: p.cpu_usage(),
                    status: format!("{:?}", p.status()),
                    environ: p.environ().iter().map(|s| s.to_string_lossy().to_string()).collect(),
                },
            )
        })
        .collect();
    Table { procs }
}

impl Table {
    pub fn children(&self) -> HashMap<u32, Vec<u32>> {
        let mut m: HashMap<u32, Vec<u32>> = HashMap::new();
        for p in self.procs.values() {
            if let Some(pp) = p.parent {
                // A parent that started after its child is an id reuse, not a parent.
                if self.procs.get(&pp).is_some_and(|parent| parent.started_s <= p.started_s) {
                    m.entry(pp).or_default().push(p.pid);
                }
            }
        }
        for v in m.values_mut() {
            v.sort();
        }
        m
    }

    /// Everything below `root` (not `root` itself), breadth first.
    pub fn descendants(&self, root: u32) -> Vec<u32> {
        let kids = self.children();
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut q: VecDeque<u32> = VecDeque::from([root]);
        while let Some(p) = q.pop_front() {
            for &c in kids.get(&p).map(|v| v.as_slice()).unwrap_or(&[]) {
                if seen.insert(c) {
                    out.push(c);
                    q.push_back(c);
                }
            }
        }
        out
    }

    /// `pid`'s parents, nearest first.
    pub fn ancestors(&self, pid: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let mut cur = pid;
        while let Some(pp) = self.procs.get(&cur).and_then(|p| p.parent) {
            if out.contains(&pp) || pp == cur || !self.procs.contains_key(&pp) {
                if !out.contains(&pp) && pp != cur {
                    out.push(pp);
                }
                break;
            }
            out.push(pp);
            cur = pp;
        }
        out
    }

    /// Processes carrying `key=value` in their environment (Unix marker sweep).
    pub fn with_marker(&self, key: &str, value: &str) -> Vec<u32> {
        let want = format!("{key}={value}");
        self.procs.values().filter(|p| p.environ.iter().any(|e| *e == want)).map(|p| p.pid).collect()
    }
}

/// Members of a Unix process group, with their start times (seconds since 1970).
#[cfg(unix)]
pub fn group_members(pgid: u32) -> Vec<(u32, u64)> {
    let mut sys = System::new();
    let t = take(&mut sys, false);
    t.procs.values().filter(|p| crate::unix::group_of(p.pid) == Some(pgid)).map(|p| (p.pid, p.started_s)).collect()
}
