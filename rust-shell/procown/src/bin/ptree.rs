// evani-ptree: prints Evani's full process tree with parents (test 14).
//
//   evani-ptree [--pid <pid> | --name <process name>] [--data <dir>] [--json]
//   evani-ptree --holders <dir> [--max-files <n>] [--file <path>]... [--json]   (holders.rs)
//
// The root is the Evani process (--pid, or the first process called
// evani-shell, or --name). Shown: the root's own parents, every descendant
// with its parent, CPU, memory and start time, and on Windows every member of
// Evani's app job whose parent has gone (Windows doesn't re-parent, so these
// are invisible to a parent walk; the job still owns them). With --data, each
// process is labelled with its session from the session manifest. Works on
// today's Electron app too (--pid <Evani.App's main process> --data
// <profile>/process-owner): its app job is the one evani-owner made for it,
// named by that pid as the Rust shell's is (scripts/procown-check.mjs, test 14).

use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;

use procown::snapshot::{self, Table};

#[derive(Serialize)]
struct Row {
    pid: u32,
    parent: Option<u32>,
    parent_alive: bool,
    name: String,
    cmd: String,
    depth: usize,
    session: Option<String>,
    in_app_job: Option<bool>,
    /// In Evani's job but not reachable by parents (its parent has gone).
    orphan: bool,
    mem_bytes: u64,
    cpu_pct: f32,
    started_s: u64,
}

#[derive(Serialize)]
struct Out {
    root: u32,
    root_name: String,
    ancestors: Vec<(u32, String)>,
    app_job: Option<String>,
    processes: Vec<Row>,
}

fn arg(args: &[String], k: &str) -> Option<String> {
    args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // evani-ptree --holders <dir> [--max-files <n>] [--json]: what holds a folder
    // (runs from it, works in it, has a file in it open), for the updater.
    if let Some(dir) = arg(&args, "--holders") {
        let max = arg(&args, "--max-files").and_then(|s| s.parse().ok()).unwrap_or(300);
        // --file <path> (repeatable): ask about just these files.
        let only: Vec<PathBuf> = args.windows(2).filter(|w| w[0] == "--file").map(|w| PathBuf::from(&w[1])).collect();
        let r = procown::holders::find_with(std::path::Path::new(&dir), max, &only);
        if args.iter().any(|a| a == "--json") {
            println!("{}", serde_json::to_string(&r).unwrap());
        } else {
            println!("Holding {} ({} files checked{}):", r.dir, r.files_checked, r.rm_error.as_deref().map(|e| format!("; {e}")).unwrap_or_default());
            for h in &r.holders {
                println!("  {} {} [{}]{}", h.pid, h.name, h.reasons.join(", "), h.app_name.as_deref().map(|n| format!(" \"{n}\"")).unwrap_or_default());
            }
        }
        return;
    }
    let mut sys = sysinfo::System::new();
    let t = snapshot::take(&mut sys, true);
    let root = match arg(&args, "--pid").and_then(|s| s.parse::<u32>().ok()) {
        Some(p) => p,
        None => {
            let want = arg(&args, "--name").unwrap_or_else(|| "evani-shell".into()).to_lowercase();
            let mut found: Vec<_> = t.procs.values().filter(|p| p.name.to_lowercase().trim_end_matches(".exe") == want.trim_end_matches(".exe")).collect();
            found.sort_by_key(|p| p.started_s);
            match found.first() {
                Some(p) => p.pid,
                None => {
                    eprintln!("No process called {want} is running. Use --pid <pid>.");
                    std::process::exit(1);
                }
            }
        }
    };
    let Some(rootp) = t.procs.get(&root) else {
        eprintln!("Process {root} isn't running.");
        std::process::exit(1);
    };

    let labels = session_labels(&t, arg(&args, "--data").map(PathBuf::from));
    let (app_job, job_members) = app_job_members(root);

    // The tree by parents, depth first.
    let kids = t.children();
    let mut order: Vec<(u32, usize)> = Vec::new();
    let mut seen = HashSet::new();
    fn walk(p: u32, d: usize, kids: &std::collections::HashMap<u32, Vec<u32>>, order: &mut Vec<(u32, usize)>, seen: &mut HashSet<u32>) {
        if !seen.insert(p) {
            return;
        }
        order.push((p, d));
        for &c in kids.get(&p).map(|v| v.as_slice()).unwrap_or(&[]) {
            walk(c, d + 1, kids, order, seen);
        }
    }
    walk(root, 0, &kids, &mut order, &mut seen);
    let mut orphans: Vec<u32> = job_members.iter().copied().filter(|p| !seen.contains(p) && t.procs.contains_key(p)).collect();
    orphans.sort();
    for o in &orphans {
        // An orphan's own children hang under it.
        walk(*o, 1, &kids, &mut order, &mut seen);
    }
    let orphan_set: HashSet<u32> = orphans.iter().copied().collect();

    let row = |pid: u32, depth: usize| -> Option<Row> {
        let p = t.procs.get(&pid)?;
        Some(Row {
            pid,
            parent: p.parent,
            parent_alive: p.parent.is_some_and(|pp| t.procs.get(&pp).is_some_and(|q| q.started_s <= p.started_s)),
            name: p.name.clone(),
            cmd: p.cmd.clone(),
            depth,
            session: labels.get(&pid).cloned(),
            in_app_job: app_job.as_ref().map(|_| pid == root || job_members.contains(&pid)),
            orphan: orphan_set.contains(&pid),
            mem_bytes: p.mem_bytes,
            cpu_pct: p.cpu_pct,
            started_s: p.started_s,
        })
    };
    let out = Out {
        root,
        root_name: rootp.name.clone(),
        ancestors: t.ancestors(root).into_iter().map(|a| (a, t.procs.get(&a).map(|p| p.name.clone()).unwrap_or_else(|| "(gone)".into()))).collect(),
        app_job: app_job.clone(),
        processes: order.iter().filter_map(|(p, d)| row(*p, *d)).collect(),
    };

    if args.iter().any(|a| a == "--json") {
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        return;
    }
    let chain: Vec<String> = out.ancestors.iter().rev().map(|(p, n)| format!("{n} ({p})")).collect();
    println!("Evani's process tree: {} ({})", out.root_name, out.root);
    println!("  started by: {}", if chain.is_empty() { "(none)".into() } else { chain.join(" > ") });
    println!("  app job: {}", out.app_job.as_deref().unwrap_or("none"));
    let total_mem: u64 = out.processes.iter().map(|r| r.mem_bytes).sum();
    println!("  {} processes, {:.1} MB in all", out.processes.len(), total_mem as f64 / 1048576.0);
    println!();
    let mut said_orphans = false;
    for r in &out.processes {
        if r.orphan && !said_orphans {
            println!("\nIn Evani's job, parent gone:");
            said_orphans = true;
        }
        let parent = match (r.parent, r.parent_alive) {
            (Some(p), true) => format!("parent {p}"),
            (Some(p), false) => format!("parent {p} (gone)"),
            (None, _) => "no parent".into(),
        };
        let session = r.session.as_deref().map(|s| format!("  [{s}]")).unwrap_or_default();
        println!("{}{} {}  {}  {:.1} MB  {:.0}% CPU{}", "  ".repeat(r.depth), r.pid, r.name, parent, r.mem_bytes as f64 / 1048576.0, r.cpu_pct, session);
    }
}

/// Session labels from the manifest in <data>/sessions.json: Windows by the
/// session's job, Unix by its process group and the processes it saw.
fn session_labels(t: &Table, data: Option<PathBuf>) -> BTreeMap<u32, String> {
    let mut m = BTreeMap::new();
    let Some(man) = data.and_then(|d| procown::manifest::load(&d.join("sessions.json"))) else { return m };
    for s in &man.sessions {
        let label = format!("{} · {}", s.provider, s.name);
        #[cfg(windows)]
        if let Some(job) = s.job.as_deref().and_then(|j| procown::win::Job::open(j).ok()) {
            for p in job.pids().unwrap_or_default() {
                m.insert(p, label.clone());
            }
        }
        #[cfg(unix)]
        if let Some(g) = s.group {
            for p in t.procs.keys() {
                if procown::unix::group_of(*p) == Some(g) {
                    m.insert(*p, label.clone());
                }
            }
        }
        for p in &s.seen {
            if procown::platform::alive(p.pid, p.start) {
                m.entry(p.pid).or_insert_with(|| label.clone());
            }
        }
    }
    let _ = t;
    m
}

#[cfg(windows)]
fn app_job_members(root: u32) -> (Option<String>, HashSet<u32>) {
    let name = procown::owner::app_job_name(root);
    match procown::win::Job::open(&name) {
        Ok(j) => (Some(name), j.pids().unwrap_or_default().into_iter().collect()),
        Err(_) => (None, HashSet::new()),
    }
}

#[cfg(unix)]
fn app_job_members(_root: u32) -> (Option<String>, HashSet<u32>) {
    (None, HashSet::new())
}
