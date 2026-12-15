//! Disk clean-up's fast folder scanner: TreeSize-style speed without admin.
//!
//! `evani-shell.exe --disk-scan` (the shell's main() calls `run_if_asked`
//! first, before anything else starts) reads one job as a JSON line on stdin,
//! walks the folders it names and writes JSON lines on stdout:
//!
//! ```text
//! {"t":"start","threads":6,"roots":3,"background":true}
//! {"t":"progress","ms":150,"files":..,"dirs":..,"bytes":..,"alloc":..,"roots":[[files,alloc,bytes],..]}
//! {"t":"dir","path":"C:\\VibeArea\\x","root":0,"depth":0,"bytes":..,"alloc":..,"files":..,..}
//! {"t":"done","ms":..,"cancelled":false,"files":..,"bytes":..,"alloc":..,"links":..,"cloud":..,"hardlinks":..,"errors":..}
//! ```
//!
//! The parent keeps stdin open while it runs: a `cancel` line, or stdin
//! closing (the parent went away), sets the cancel flag, checked per folder.
//! Killing the process by its PID is the hard stop.
//!
//! How it stays fast and gentle (research: .vibedeck/research/2026-10-16-fast-
//! all-projects-disk-clean-up-scan-treesize-wizt.md; dua-cli was the design
//! reference, no code taken):
//! - each folder is listed with NtQueryDirectoryFile and a 128 KB buffer,
//!   which also gives every file's allocated size and file id, with no call
//!   per file (FindFirstFileExW would give the logical size only);
//! - a pool of threads (CPU count minus 2, at most 8) shares one folder queue;
//!   per-folder totals are added up at the end, children before parents;
//! - the whole process runs in background mode (PROCESS_MODE_BACKGROUND_BEGIN:
//!   low CPU, disk and memory priority), or, when the job says `"priority":"low"`,
//!   at below-normal CPU priority with normal disk priority (the owner's own check);
//! - links and junctions (any reparse point on a folder; symlink and mount-point
//!   files) are counted as links and never followed;
//! - cloud placeholders (OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS) count
//!   as files of 0 bytes and are never opened;
//! - a file reached by several hard links is counted once (by volume and file
//!   id); the first name seen gets its size.
//!
//! No Tauri, no new crates: windows-sys (already in the build). Tests below.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// The command-line switch for scan mode.
pub const FLAG: &str = "--disk-scan";

const MAX_THREADS: usize = 8;
const SHARDS: usize = 64;

const ATTR_DIRECTORY: u32 = 0x10;
const ATTR_REPARSE: u32 = 0x400;
const ATTR_OFFLINE: u32 = 0x1000;
const ATTR_RECALL_ON_OPEN: u32 = 0x40000;
const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
const ATTR_CLOUD: u32 = ATTR_OFFLINE | ATTR_RECALL_ON_OPEN | ATTR_RECALL_ON_DATA_ACCESS;
const TAG_NAME_SURROGATE: u32 = 0x2000_0000; // symlinks, junctions, mount points

/// One scan: the folders to walk and what to report.
#[derive(Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Job {
    /// Folders to walk (absolute). Each one's total is reported.
    pub roots: Vec<String>,
    /// Folders inside the roots whose own totals are wanted too.
    pub marks: Vec<String>,
    /// Report every folder this many levels under a root (0: the roots only).
    pub depth: u32,
    /// Report folders holding their own `.git` this many levels down.
    pub repo_depth: u32,
    /// Worker threads (0: CPU count minus 2, at most 8).
    pub threads: usize,
    /// Milliseconds between progress lines.
    pub interval_ms: u64,
    /// How gently it runs: "background" (Windows background mode: very low disk, CPU and memory
    /// priority; what a job that doesn't say gets, as before 8 Dec 2026) or "low" (normal disk
    /// priority, below-normal CPU: the owner's own check, measured 3.5x faster on a busy PC).
    pub priority: String,
}

impl Default for Job {
    fn default() -> Self {
        Job { roots: vec![], marks: vec![], depth: 1, repo_depth: 3, threads: 0, interval_ms: 150, priority: String::new() }
    }
}

/// One reported folder: everything under it.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct DirTotal {
    pub path: String,
    pub root: usize,
    pub depth: u32,
    pub bytes: u64,
    pub alloc: u64,
    pub files: u64,
    pub dirs: u64,
    /// The newest change inside it, itself included (ms since 1970).
    pub newest: i64,
    /// A `.git` somewhere inside, or a bare repository (a folder holding HEAD, objects and refs).
    pub git: bool,
    /// Holds its own `.git` (a repository or worktree).
    pub repo: bool,
    /// A folder inside couldn't be read.
    pub partial: bool,
    pub mark: bool,
    /// The root itself is a link or junction: never entered.
    pub link: bool,
    /// The root couldn't be opened.
    pub missing: bool,
}

/// Whole-scan counts.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Totals {
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
    pub alloc: u64,
    pub links: u64,
    pub cloud: u64,
    pub hardlinks: u64,
    pub errors: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Progress {
    pub ms: u64,
    #[serde(flatten)]
    pub totals: Totals,
    /// Per root: [files, allocated bytes, bytes] so far.
    pub roots: Vec<[u64; 3]>,
}

#[derive(Debug)]
pub struct Outcome {
    pub totals: Totals,
    pub dirs: Vec<DirTotal>,
    pub cancelled: bool,
    pub ms: u64,
    pub threads: usize,
}

// ---- The walk ----

#[derive(Default, Clone, Copy)]
struct Own {
    bytes: u64,
    alloc: u64,
    files: u64,
    dirs: u64,
    newest: i64,
    git: bool,
    repo: bool,
    partial: bool,
}

struct Node {
    parent: u32,
    root: u32,
    depth: u32,
    own: Own,
    path: Option<String>,
    mark: bool,
}

struct Task {
    path: Vec<u16>,
    node: u32,
    depth: u32,
    root: u32,
}

#[derive(Default)]
struct Counters {
    files: AtomicU64,
    dirs: AtomicU64,
    bytes: AtomicU64,
    alloc: AtomicU64,
    links: AtomicU64,
    cloud: AtomicU64,
    hardlinks: AtomicU64,
    errors: AtomicU64,
}

impl Counters {
    fn snapshot(&self) -> Totals {
        let g = |a: &AtomicU64| a.load(Ordering::Relaxed);
        Totals {
            files: g(&self.files),
            dirs: g(&self.dirs),
            bytes: g(&self.bytes),
            alloc: g(&self.alloc),
            links: g(&self.links),
            cloud: g(&self.cloud),
            hardlinks: g(&self.hardlinks),
            errors: g(&self.errors),
        }
    }
}

struct Shared<'a> {
    cancel: &'a AtomicBool,
    queue: Mutex<Vec<Task>>,
    cv: Condvar,
    pending: AtomicUsize,
    nodes: Mutex<Vec<Node>>,
    count: Counters,
    per_root: Vec<[AtomicU64; 3]>,
    volumes: Vec<u32>,
    seen: Vec<Mutex<HashSet<(u32, u64)>>>,
    marks: HashSet<String>,
    keep_path_depth: u32,
}

/// A folder path as people and the job write it: `\` between parts, no `\` at the end (but `C:\`).
pub fn clean_path(p: &str) -> String {
    let mut s = p.replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    if s.len() == 2 && s.ends_with(':') {
        s.push('\\');
    }
    s
}

fn key(p: &str) -> String {
    clean_path(p).to_lowercase()
}

fn join(parent: &[u16], name: &[u16]) -> Vec<u16> {
    let mut v = Vec::with_capacity(parent.len() + 1 + name.len());
    v.extend_from_slice(parent);
    if v.last() != Some(&(b'\\' as u16)) {
        v.push(b'\\' as u16);
    }
    v.extend_from_slice(name);
    v
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn is_dot(name: &[u16]) -> bool {
    name == [b'.' as u16] || name == [b'.' as u16, b'.' as u16]
}

fn is_git(name: &[u16]) -> bool {
    name.len() == 4 && String::from_utf16_lossy(name).eq_ignore_ascii_case(".git")
}

/// The entry is named exactly `s` (ASCII), as git itself writes it.
fn is_named(name: &[u16], s: &str) -> bool {
    name.len() == s.len() && name.iter().zip(s.bytes()).all(|(a, b)| *a == b as u16)
}

/// FILETIME (100 ns since 1601) to ms since 1970.
fn filetime_ms(ft: i64) -> i64 {
    if ft <= 0 {
        0
    } else {
        (ft - 116_444_736_000_000_000) / 10_000
    }
}

/// The default worker count: CPU count minus 2, at least 1, at most 8.
pub fn default_threads() -> usize {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    cpus.saturating_sub(2).clamp(1, MAX_THREADS)
}

/// Walk the job's roots. `progress` is called on this thread every `interval_ms`
/// while the workers run. Deletes nothing, opens no file, follows no link.
pub fn scan(job: &Job, cancel: &AtomicBool, mut progress: impl FnMut(&Progress)) -> Outcome {
    let started = Instant::now();
    let threads = if job.threads == 0 { default_threads() } else { job.threads.clamp(1, 32) };
    let roots: Vec<String> = job.roots.iter().map(|r| clean_path(r)).collect();
    let mut nodes: Vec<Node> = Vec::new();
    let mut tasks: Vec<Task> = Vec::new();
    let mut volumes = Vec::new();
    let mut root_flags: Vec<(bool, bool)> = Vec::new(); // (link, missing)
    for (i, r) in roots.iter().enumerate() {
        let (link, missing, mtime) = match std::fs::symlink_metadata(r) {
            Ok(m) => {
                let mtime = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
                (m.file_type().is_symlink() || sys::is_reparse(&m), !m.is_dir() && !m.file_type().is_symlink(), mtime)
            }
            Err(_) => (false, true, 0),
        };
        root_flags.push((link, missing));
        volumes.push(if link || missing { 0 } else { sys::volume_of(&wide(r)) });
        nodes.push(Node { parent: u32::MAX, root: i as u32, depth: 0, own: Own { newest: mtime, ..Own::default() }, path: Some(r.clone()), mark: false });
        if !link && !missing {
            tasks.push(Task { path: wide(r), node: i as u32, depth: 0, root: i as u32 });
        }
    }
    let shared = Shared {
        cancel,
        pending: AtomicUsize::new(tasks.len()),
        queue: Mutex::new(tasks),
        cv: Condvar::new(),
        nodes: Mutex::new(nodes),
        count: Counters::default(),
        per_root: roots.iter().map(|_| [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)]).collect(),
        volumes,
        seen: (0..SHARDS).map(|_| Mutex::new(HashSet::new())).collect(),
        marks: job.marks.iter().map(|m| key(m)).collect(),
        keep_path_depth: job.depth.max(job.repo_depth),
    };
    let interval = Duration::from_millis(job.interval_ms.clamp(20, 5_000));
    let snapshot = |sh: &Shared| Progress {
        ms: started.elapsed().as_millis() as u64,
        totals: sh.count.snapshot(),
        roots: sh.per_root.iter().map(|r| [r[0].load(Ordering::Relaxed), r[1].load(Ordering::Relaxed), r[2].load(Ordering::Relaxed)]).collect(),
    };
    std::thread::scope(|s| {
        let mut workers = Vec::new();
        for _ in 0..threads {
            workers.push(s.spawn(|| worker(&shared)));
        }
        loop {
            let finished = {
                let q = shared.queue.lock().unwrap();
                let (_q, _) = shared.cv.wait_timeout_while(q, interval, |_| shared.pending.load(Ordering::SeqCst) > 0 && !shared.cancel.load(Ordering::Relaxed)).unwrap();
                shared.pending.load(Ordering::SeqCst) == 0 || shared.cancel.load(Ordering::Relaxed)
            };
            if finished {
                break;
            }
            progress(&snapshot(&shared));
        }
        shared.cv.notify_all();
        for w in workers {
            let _ = w.join();
        }
    });
    let cancelled = cancel.load(Ordering::Relaxed) && shared.pending.load(Ordering::SeqCst) > 0;
    progress(&snapshot(&shared));

    // Children always come after their parent: add up from the end.
    let nodes = shared.nodes.into_inner().unwrap();
    let mut sum: Vec<Own> = nodes.iter().map(|n| n.own).collect();
    for i in (0..nodes.len()).rev() {
        let p = nodes[i].parent;
        if p == u32::MAX {
            continue;
        }
        let c = sum[i];
        let t = &mut sum[p as usize];
        t.bytes += c.bytes;
        t.alloc += c.alloc;
        t.files += c.files;
        t.dirs += c.dirs;
        t.newest = t.newest.max(c.newest);
        t.git |= c.git;
        t.partial |= c.partial;
    }
    let mut dirs = Vec::new();
    for (i, n) in nodes.iter().enumerate() {
        let wanted = n.depth <= job.depth || n.mark || (n.own.repo && n.depth <= job.repo_depth);
        if !wanted {
            continue;
        }
        let Some(path) = &n.path else { continue };
        let t = sum[i];
        let (link, missing) = if n.parent == u32::MAX { root_flags[n.root as usize] } else { (false, false) };
        dirs.push(DirTotal {
            path: path.clone(),
            root: n.root as usize,
            depth: n.depth,
            bytes: t.bytes,
            alloc: t.alloc,
            files: t.files,
            dirs: t.dirs,
            newest: t.newest,
            git: t.git,
            repo: n.own.repo,
            partial: t.partial || (cancelled && !link && !missing),
            mark: n.mark,
            link,
            missing,
        });
    }
    Outcome { totals: shared.count.snapshot(), dirs, cancelled, ms: started.elapsed().as_millis() as u64, threads }
}

fn worker(sh: &Shared) {
    let mut buf = sys::Buffer::new();
    loop {
        let task = {
            let mut q = sh.queue.lock().unwrap();
            loop {
                if sh.cancel.load(Ordering::Relaxed) {
                    sh.cv.notify_all();
                    return;
                }
                if let Some(t) = q.pop() {
                    break t;
                }
                if sh.pending.load(Ordering::SeqCst) == 0 {
                    sh.cv.notify_all();
                    return;
                }
                q = sh.cv.wait_timeout(q, Duration::from_millis(50)).unwrap().0;
            }
        };
        visit(sh, task, &mut buf);
        if sh.pending.fetch_sub(1, Ordering::SeqCst) == 1 {
            sh.cv.notify_all();
        }
    }
}

fn visit(sh: &Shared, task: Task, buf: &mut sys::Buffer) {
    let mut own = Own::default();
    let mut children: Vec<(Vec<u16>, i64)> = Vec::new();
    let root = task.root as usize;
    let vol = sh.volumes[root];
    let (mut files, mut bytes, mut alloc) = (0u64, 0u64, 0u64);
    // A bare repository has no `.git` entry: it is the folder that holds HEAD, objects and refs
    // (the same shape as `bareShape` in src/main/diskFastScanCore.ts, the walk this one stands in for).
    let (mut head, mut objects, mut refs) = (false, false, false);
    let ok = sys::list(&task.path, buf, |e| {
        if is_dot(e.name) {
            return;
        }
        let mtime = filetime_ms(e.mtime);
        if mtime > own.newest {
            own.newest = mtime;
        }
        if is_git(e.name) {
            own.git = true;
            own.repo = true;
        }
        head |= is_named(e.name, "HEAD");
        objects |= is_named(e.name, "objects");
        refs |= is_named(e.name, "refs");
        let reparse = e.attrs & ATTR_REPARSE != 0;
        if e.attrs & ATTR_DIRECTORY != 0 {
            if reparse {
                sh.count.links.fetch_add(1, Ordering::Relaxed);
                return;
            }
            own.dirs += 1;
            children.push((join(&task.path, e.name), mtime));
            return;
        }
        if reparse && e.tag & TAG_NAME_SURROGATE != 0 {
            sh.count.links.fetch_add(1, Ordering::Relaxed);
            return;
        }
        own.files += 1;
        files += 1;
        if e.attrs & ATTR_CLOUD != 0 {
            sh.count.cloud.fetch_add(1, Ordering::Relaxed);
            return;
        }
        if e.id != 0 && vol != 0 {
            let id = e.id as u64;
            let shard = (id as usize ^ (id >> 17) as usize) % SHARDS;
            if !sh.seen[shard].lock().unwrap().insert((vol, id)) {
                sh.count.hardlinks.fetch_add(1, Ordering::Relaxed);
                return;
            }
        }
        let (b, a) = (e.end.max(0) as u64, e.alloc.max(0) as u64);
        own.bytes += b;
        own.alloc += a;
        bytes += b;
        alloc += a;
    });
    if !ok {
        own.partial = true;
        sh.count.errors.fetch_add(1, Ordering::Relaxed);
    }
    if head && objects && refs {
        // Holds a git project inside, but is not a working copy with its own `.git`: `repo` stays as it was.
        own.git = true;
    }
    sh.count.files.fetch_add(files, Ordering::Relaxed);
    sh.count.bytes.fetch_add(bytes, Ordering::Relaxed);
    sh.count.alloc.fetch_add(alloc, Ordering::Relaxed);
    sh.count.dirs.fetch_add(own.dirs, Ordering::Relaxed);
    let pr = &sh.per_root[root];
    pr[0].fetch_add(files, Ordering::Relaxed);
    pr[1].fetch_add(alloc, Ordering::Relaxed);
    pr[2].fetch_add(bytes, Ordering::Relaxed);

    let depth = task.depth + 1;
    let named: Vec<(Option<String>, bool)> = children
        .iter()
        .map(|(p, _)| {
            if depth > sh.keep_path_depth && sh.marks.is_empty() {
                return (None, false);
            }
            let s = String::from_utf16_lossy(p);
            let mark = !sh.marks.is_empty() && sh.marks.contains(&s.to_lowercase());
            if depth <= sh.keep_path_depth || mark {
                (Some(s), mark)
            } else {
                (None, false)
            }
        })
        .collect();
    let first = {
        let mut nodes = sh.nodes.lock().unwrap();
        let own_newest = own.newest.max(nodes[task.node as usize].own.newest);
        nodes[task.node as usize].own = Own { newest: own_newest, ..own };
        let first = nodes.len() as u32;
        for ((_, mtime), (path, mark)) in children.iter().zip(named) {
            nodes.push(Node { parent: task.node, root: task.root, depth, own: Own { newest: *mtime, ..Own::default() }, path, mark });
        }
        first
    };
    if children.is_empty() || sh.cancel.load(Ordering::Relaxed) {
        return;
    }
    sh.pending.fetch_add(children.len(), Ordering::SeqCst);
    {
        let mut q = sh.queue.lock().unwrap();
        for (i, (path, _)) in children.into_iter().enumerate() {
            q.push(Task { path, node: first + i as u32, depth, root: task.root });
        }
    }
    sh.cv.notify_all();
}

// ---- Listing one folder ----

/// One entry of a folder listing.
pub struct Entry<'a> {
    pub name: &'a [u16],
    pub attrs: u32,
    /// The reparse tag (only meaningful with the reparse attribute).
    pub tag: u32,
    pub end: i64,
    pub alloc: i64,
    /// FILETIME of the last write.
    pub mtime: i64,
    /// File id (0: not known).
    pub id: i64,
}

#[cfg(windows)]
mod sys {
    use super::Entry;
    use std::ptr::{addr_of, null, null_mut};
    use windows_sys::Wdk::Storage::FileSystem::{FileFullDirectoryInformation, FileIdFullDirectoryInformation, NtQueryDirectoryFile, FILE_FULL_DIR_INFORMATION, FILE_ID_FULL_DIR_INFORMATION};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, STATUS_INVALID_INFO_CLASS, STATUS_INVALID_PARAMETER, STATUS_NOT_SUPPORTED, STATUS_NO_MORE_FILES};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING, SYNCHRONIZE,
    };
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    const BUF_WORDS: usize = 128 * 1024 / 8; // 128 KB, 8-byte aligned

    pub struct Buffer(Vec<u64>);
    impl Buffer {
        pub fn new() -> Self {
            Buffer(vec![0u64; BUF_WORDS])
        }
    }

    /// `\\?\` form, so long paths open too.
    fn long(path: &[u16]) -> Vec<u16> {
        let s = String::from_utf16_lossy(path);
        let mut out: Vec<u16> = if s.starts_with("\\\\?\\") {
            path.to_vec()
        } else if let Some(unc) = s.strip_prefix("\\\\") {
            format!("\\\\?\\UNC\\{unc}").encode_utf16().collect()
        } else {
            let mut v: Vec<u16> = "\\\\?\\".encode_utf16().collect();
            v.extend_from_slice(path);
            v
        };
        out.push(0);
        out
    }

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    fn open_dir(path: &[u16]) -> Option<Handle> {
        let p = long(path);
        // Listing rights only; the folder itself is opened, never a link's target.
        let h = unsafe {
            CreateFileW(p.as_ptr(), FILE_LIST_DIRECTORY | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null_mut())
        };
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            None
        } else {
            Some(Handle(h))
        }
    }

    pub fn volume_of(path: &[u16]) -> u32 {
        let Some(h) = open_dir(path) else { return 0 };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(h.0, &mut info) } == 0 {
            return 0;
        }
        info.dwVolumeSerialNumber
    }

    pub fn is_reparse(m: &std::fs::Metadata) -> bool {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & super::ATTR_REPARSE != 0
    }

    /// List one folder; false when it (or part of it) couldn't be read.
    pub fn list(path: &[u16], buf: &mut Buffer, mut f: impl FnMut(Entry)) -> bool {
        let Some(h) = open_dir(path) else { return false };
        let mut with_id = true;
        let mut first = true;
        loop {
            let mut iosb: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
            let class = if with_id { FileIdFullDirectoryInformation } else { FileFullDirectoryInformation };
            let st = unsafe { NtQueryDirectoryFile(h.0, null_mut(), None, null(), &mut iosb, buf.0.as_mut_ptr().cast(), (buf.0.len() * 8) as u32, class, false, null(), first) };
            if st == STATUS_NO_MORE_FILES {
                return true;
            }
            if st < 0 {
                if first && with_id && (st == STATUS_INVALID_INFO_CLASS || st == STATUS_INVALID_PARAMETER || st == STATUS_NOT_SUPPORTED) {
                    with_id = false; // a file system without file ids (FAT): list without them
                    continue;
                }
                return false;
            }
            first = false;
            if iosb.Information == 0 {
                return true;
            }
            let base = buf.0.as_ptr() as *const u8;
            let mut off = 0usize;
            loop {
                // SAFETY: the kernel wrote a chain of 8-byte-aligned records in `buf`.
                unsafe {
                    let rec = base.add(off);
                    let next;
                    if with_id {
                        let r = rec as *const FILE_ID_FULL_DIR_INFORMATION;
                        next = (*r).NextEntryOffset as usize;
                        let name = std::slice::from_raw_parts(addr_of!((*r).FileName) as *const u16, (*r).FileNameLength as usize / 2);
                        f(Entry { name, attrs: (*r).FileAttributes, tag: (*r).EaSize, end: (*r).EndOfFile, alloc: (*r).AllocationSize, mtime: (*r).LastWriteTime, id: (*r).FileId });
                    } else {
                        let r = rec as *const FILE_FULL_DIR_INFORMATION;
                        next = (*r).NextEntryOffset as usize;
                        let name = std::slice::from_raw_parts(addr_of!((*r).FileName) as *const u16, (*r).FileNameLength as usize / 2);
                        f(Entry { name, attrs: (*r).FileAttributes, tag: (*r).EaSize, end: (*r).EndOfFile, alloc: (*r).AllocationSize, mtime: (*r).LastWriteTime, id: 0 });
                    }
                    if next == 0 {
                        break;
                    }
                    off += next;
                }
            }
        }
    }

    /// Below-normal CPU priority, disk priority left at normal.
    pub fn enter_low() -> bool {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS};
        unsafe { SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS) != 0 }
    }

    /// Background mode: low CPU, disk and memory priority for the whole process.
    pub fn enter_background() -> bool {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_PROCESS_MODE_ALREADY_BACKGROUND};
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, PROCESS_MODE_BACKGROUND_BEGIN};
        unsafe { SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN) != 0 || GetLastError() == ERROR_PROCESS_MODE_ALREADY_BACKGROUND }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::Entry;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    pub struct Buffer;
    impl Buffer {
        pub fn new() -> Self {
            Buffer
        }
    }

    pub fn volume_of(path: &[u16]) -> u32 {
        std::fs::metadata(String::from_utf16_lossy(path)).map(|m| m.dev() as u32).unwrap_or(0)
    }

    pub fn is_reparse(_m: &std::fs::Metadata) -> bool {
        false
    }

    pub fn list(path: &[u16], _buf: &mut Buffer, mut f: impl FnMut(Entry)) -> bool {
        let dir = String::from_utf16_lossy(path);
        let Ok(rd) = std::fs::read_dir(&dir) else { return false };
        let mut ok = true;
        for e in rd {
            let Ok(e) = e else {
                ok = false;
                continue;
            };
            let Ok(m) = std::fs::symlink_metadata(e.path()) else {
                ok = false;
                continue;
            };
            let name: Vec<u16> = String::from_utf8_lossy(e.file_name().as_bytes()).encode_utf16().collect();
            let link = m.file_type().is_symlink();
            let attrs = (if m.is_dir() { super::ATTR_DIRECTORY } else { 0 }) | (if link { super::ATTR_REPARSE } else { 0 });
            let mtime = m.mtime() * 10_000_000 + m.mtime_nsec() / 100 + 116_444_736_000_000_000;
            let nlink_id = if m.nlink() > 1 { m.ino() as i64 } else { 0 };
            f(Entry { name: &name, attrs, tag: if link { super::TAG_NAME_SURROGATE } else { 0 }, end: m.len() as i64, alloc: (m.blocks() * 512) as i64, mtime, id: nlink_id });
        }
        ok
    }

    pub fn enter_background() -> bool {
        false
    }

    pub fn enter_low() -> bool {
        false
    }
}

/// Low CPU, disk and memory priority for this process (Windows background mode).
pub fn enter_background() -> bool {
    sys::enter_background()
}

// ---- Scan mode ----

/// main(), first thing: started with `--disk-scan`, this runs the scan and exits.
pub fn run_if_asked() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(OsStr::new(FLAG)) {
        return;
    }
    std::process::exit(run_stdio());
}

fn line(out: &mut impl Write, v: &serde_json::Value) -> bool {
    serde_json::to_writer(&mut *out, v).is_ok() && out.write_all(b"\n").is_ok() && out.flush().is_ok()
}

/// One job from stdin, JSON lines on stdout. 0: done or cancelled, 2: no job.
pub fn run_stdio() -> i32 {
    let stdin = std::io::stdin();
    let mut first = String::new();
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    if stdin.lock().read_line(&mut first).is_err() {
        line(&mut out, &serde_json::json!({"t": "error", "message": "no job on stdin"}));
        return 2;
    }
    let job: Job = match serde_json::from_str(first.trim()) {
        Ok(j) => j,
        Err(e) => {
            line(&mut out, &serde_json::json!({"t": "error", "message": format!("bad job: {e}")}));
            return 2;
        }
    };
    // The job says how gently to run (read first, so a "low" job never starts in background mode).
    let background = if job.priority == "low" {
        sys::enter_low();
        false
    } else {
        enter_background()
    };
    let cancel = Arc::new(AtomicBool::new(false));
    {
        // A `cancel` line, or stdin closing (the parent is gone), stops the walk.
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            for l in std::io::stdin().lock().lines() {
                match l {
                    Ok(s) if s.trim() == "cancel" => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            cancel.store(true, Ordering::Relaxed);
        });
    }
    let threads = if job.threads == 0 { default_threads() } else { job.threads.clamp(1, 32) };
    if !line(&mut out, &serde_json::json!({"t": "start", "threads": threads, "roots": job.roots.len(), "background": background})) {
        return 0;
    }
    let outcome = scan(&job, &cancel, |p| {
        let mut v = serde_json::to_value(p).unwrap_or_default();
        v["t"] = "progress".into();
        if !line(&mut out, &v) {
            cancel.store(true, Ordering::Relaxed); // nobody is reading any more
        }
    });
    for d in &outcome.dirs {
        let mut v = serde_json::to_value(d).unwrap_or_default();
        v["t"] = "dir".into();
        if !line(&mut out, &v) {
            return 0;
        }
    }
    let mut v = serde_json::to_value(&outcome.totals).unwrap_or_default();
    v["t"] = "done".into();
    v["ms"] = outcome.ms.into();
    v["cancelled"] = outcome.cancelled.into();
    v["threads"] = outcome.threads.into();
    line(&mut out, &v);
    0
}

/// The reported folders by lower-case path (for tests and callers in Rust).
pub fn by_path(dirs: &[DirTotal]) -> HashMap<String, &DirTotal> {
    dirs.iter().map(|d| (key(&d.path), d)).collect()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, SetFileAttributesW, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_OFFLINE};

    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            // Unlink junctions first (never into their targets), then the rest.
            let _ = remove_no_follow(&self.0);
        }
    }

    fn remove_no_follow(p: &Path) -> std::io::Result<()> {
        let m = std::fs::symlink_metadata(p)?;
        if m.file_type().is_symlink() || m.file_attributes() & ATTR_REPARSE != 0 {
            return std::fs::remove_dir(p).or_else(|_| std::fs::remove_file(p));
        }
        if m.is_dir() {
            for e in std::fs::read_dir(p)? {
                remove_no_follow(&e?.path())?;
            }
            return std::fs::remove_dir(p);
        }
        let mut perm = m.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        let _ = std::fs::set_permissions(p, perm);
        std::fs::remove_file(p)
    }

    fn temp(name: &str) -> Temp {
        static N: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!("evani-diskscan-{name}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&base).unwrap();
        Temp(base)
    }

    fn write(p: &Path, n: usize) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![7u8; n]).unwrap();
    }

    fn file_id(p: &Path) -> (u32, u64) {
        let f = std::fs::File::open(p).unwrap();
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        assert!(unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) } != 0);
        (info.dwVolumeSerialNumber, ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64)
    }

    #[derive(Default, Debug, PartialEq)]
    struct Ref {
        files: u64,
        dirs: u64,
        bytes: u64,
        links: u64,
        cloud: u64,
        hardlinks: u64,
    }

    /// The slow reference: std's read_dir and one metadata call per entry, one thread.
    fn reference(dir: &Path, seen: &mut HashSet<(u32, u64)>, r: &mut Ref) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let m = std::fs::symlink_metadata(&p).unwrap();
            if m.file_type().is_symlink() || (m.is_dir() && m.file_attributes() & ATTR_REPARSE != 0) {
                r.links += 1;
                continue;
            }
            if m.is_dir() {
                r.dirs += 1;
                reference(&p, seen, r);
                continue;
            }
            r.files += 1;
            if m.file_attributes() & ATTR_CLOUD != 0 {
                r.cloud += 1;
                continue;
            }
            if !seen.insert(file_id(&p)) {
                r.hardlinks += 1;
                continue;
            }
            r.bytes += m.len();
        }
    }

    fn junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn tree() -> (Temp, Temp, PathBuf) {
        let t = temp("tree");
        let outside = temp("outside");
        let root = t.0.join("project");
        write(&root.join("a").join("b").join("c").join("deep.txt"), 1_000);
        write(&root.join("a").join("big.bin"), 200_000);
        write(&root.join("x").join("y.txt"), 3);
        write(&root.join("empty-file"), 0);
        std::fs::create_dir_all(root.join("empty-dir")).unwrap();
        write(&root.join("sub").join(".git").join("HEAD"), 23);
        write(&root.join("sub").join("code.rs"), 4_000);
        // A hard link: the same 30 KB file under two names.
        write(&root.join("a").join("hl1.bin"), 30_000);
        std::fs::hard_link(root.join("a").join("hl1.bin"), root.join("x").join("hl2.bin")).unwrap();
        // A "cloud" file: OFFLINE is the recall attribute a test can set.
        let cloud = root.join("cloud.bin");
        write(&cloud, 50_000);
        let w: Vec<u16> = cloud.as_os_str().to_string_lossy().encode_utf16().chain([0]).collect();
        assert!(unsafe { SetFileAttributesW(w.as_ptr(), FILE_ATTRIBUTE_OFFLINE) } != 0, "couldn't mark the cloud file");
        // A junction out of the project, to a big folder that must never be counted.
        write(&outside.0.join("huge.bin"), 900_000);
        assert!(junction(&root.join("link-out"), &outside.0), "mklink /J failed");
        (t, outside, root)
    }

    #[test]
    fn matches_the_slow_reference_walk() {
        let (_t, outside, root) = tree();
        let job = Job {
            roots: vec![root.to_string_lossy().into()],
            marks: vec![root.join("a").to_string_lossy().into(), root.join("a").join("b").join("c").to_string_lossy().into()],
            depth: 1,
            repo_depth: 3,
            threads: 4,
            interval_ms: 20,
            ..Job::default()
        };
        let cancel = AtomicBool::new(false);
        let mut ticks = 0;
        let o = scan(&job, &cancel, |_| ticks += 1);
        assert!(!o.cancelled);
        assert!(ticks >= 1, "at least the last progress line");

        let mut r = Ref::default();
        reference(&root, &mut HashSet::new(), &mut r);
        assert_eq!(o.totals.files, r.files, "files");
        assert_eq!(o.totals.dirs, r.dirs, "folders");
        assert_eq!(o.totals.bytes, r.bytes, "bytes");
        assert_eq!(o.totals.links, r.links, "links");
        assert_eq!(o.totals.cloud, r.cloud, "cloud files");
        assert_eq!(o.totals.hardlinks, r.hardlinks, "hard links");
        assert_eq!((r.links, r.cloud, r.hardlinks), (1, 1, 1));
        assert_eq!(r.bytes, 1_000 + 200_000 + 3 + 23 + 4_000 + 30_000);

        let by = by_path(&o.dirs);
        let top = by[&key(&root.to_string_lossy())];
        assert_eq!((top.files, top.bytes, top.dirs), (r.files, r.bytes, r.dirs));
        assert!(top.alloc >= 200_000, "allocated size is reported");
        assert!(top.git && !top.repo);
        let a = by[&key(&root.join("a").to_string_lossy())];
        assert!(a.mark && a.depth == 1);
        let deep = by[&key(&root.join("a").join("b").join("c").to_string_lossy())];
        assert!(deep.mark && deep.depth == 3 && deep.bytes == 1_000 && deep.files == 1);
        let sub = by[&key(&root.join("sub").to_string_lossy())];
        assert!(sub.repo && sub.git);
        // The junction's target is never entered or reported.
        assert!(!o.dirs.iter().any(|d| d.path.to_lowercase().contains("link-out")));
        assert!(outside.0.join("huge.bin").exists(), "the target is untouched");
        assert!(top.newest > 0);
    }

    /// The final look, F1d: a bare repository has no `.git` entry, so a temp item holding one read as
    /// "no git project inside" and its sizes said it could go as bulk.
    #[test]
    fn a_bare_repository_holds_a_git_project() {
        let t = temp("bare");
        let root = t.0.join("place");
        let mirror = root.join("item").join("deep").join("mirror.git");
        write(&mirror.join("HEAD"), 23);
        write(&mirror.join("objects").join("x"), 10);
        write(&mirror.join("refs").join("y"), 10);
        // Not one: two of the three names only, and the three names in another letter case.
        write(&root.join("plain").join("HEAD"), 5);
        write(&root.join("plain").join("objects").join("x"), 5);
        write(&root.join("other").join("head"), 5);
        write(&root.join("other").join("Objects").join("x"), 5);
        write(&root.join("other").join("REFS").join("y"), 5);
        let job = Job { roots: vec![root.to_string_lossy().into()], depth: 3, repo_depth: 3, threads: 2, ..Job::default() };
        let o = scan(&job, &AtomicBool::new(false), |_| {});
        let by = by_path(&o.dirs);
        let at = |p: &Path| by[&key(&p.to_string_lossy())];
        assert!(at(&mirror).git, "the bare repository itself");
        assert!(!at(&mirror).repo, "not a working copy with its own .git");
        assert!(at(&root.join("item")).git && !at(&root.join("item")).repo, "the item that holds it");
        assert!(at(&root).git, "and the place above");
        assert!(!at(&root.join("plain")).git, "two of the three names are not a repository");
        assert!(!at(&root.join("other")).git, "another letter case is not what git writes");
    }

    #[test]
    fn several_roots_and_a_link_root() {
        let (t, outside, root) = tree();
        let link_root = t.0.join("link-root");
        assert!(junction(&link_root, &outside.0));
        let job = Job { roots: vec![root.to_string_lossy().into(), link_root.to_string_lossy().into(), t.0.join("missing").to_string_lossy().into()], depth: 0, repo_depth: 0, ..Job::default() };
        let o = scan(&job, &AtomicBool::new(false), |_| {});
        let by = by_path(&o.dirs);
        assert!(by[&key(&link_root.to_string_lossy())].link);
        assert_eq!(by[&key(&link_root.to_string_lossy())].bytes, 0);
        assert!(by[&key(&t.0.join("missing").to_string_lossy())].missing);
        assert_eq!(o.dirs.len(), 3, "depth 0, repo depth 0: the roots only");
        // With the default repo depth, the nested repository `sub` is reported too.
        let o = scan(&Job { repo_depth: 3, ..job }, &AtomicBool::new(false), |_| {});
        assert_eq!(o.dirs.len(), 4);
        assert!(by_path(&o.dirs)[&key(&root.join("sub").to_string_lossy())].repo);
    }

    #[test]
    fn cancels() {
        let t = temp("cancel");
        for i in 0..60 {
            for j in 0..5 {
                write(&t.0.join(format!("d{i}")).join(format!("e{j}")).join("f.txt"), 10);
            }
        }
        let cancel = AtomicBool::new(true);
        let started = Instant::now();
        let o = scan(&Job { roots: vec![t.0.to_string_lossy().into()], threads: 2, ..Job::default() }, &cancel, |_| {});
        assert!(o.cancelled);
        assert!(o.totals.files < 300, "stopped before the end");
        assert!(o.dirs.iter().all(|d| d.partial), "a cancelled scan's totals are marked partial");
        assert!(started.elapsed() < Duration::from_secs(5));

        // Cancelled midway, from the progress callback.
        let cancel = AtomicBool::new(false);
        let o = scan(&Job { roots: vec![t.0.to_string_lossy().into()], threads: 1, interval_ms: 20, ..Job::default() }, &cancel, |_| cancel.store(true, Ordering::Relaxed));
        assert!(o.totals.files <= 300);
        let full = scan(&Job { roots: vec![t.0.to_string_lossy().into()], ..Job::default() }, &AtomicBool::new(false), |_| {});
        assert_eq!(full.totals.files, 300);
        assert!(!full.cancelled);
    }

    #[test]
    fn runs_in_background_mode() {
        #[link(name = "ntdll", kind = "raw-dylib")]
        extern "system" {
            fn NtQueryInformationProcess(h: isize, class: u32, info: *mut u32, len: u32, ret: *mut u32) -> i32;
        }
        assert!(enter_background());
        assert!(enter_background(), "a second call is fine");
        let mut io = 99u32;
        let mut ret = 0u32;
        // ProcessIoPriority (33): background mode puts it at "very low" (0).
        let st = unsafe { NtQueryInformationProcess(-1, 33, &mut io, 4, &mut ret) };
        assert!(st >= 0, "NtQueryInformationProcess failed: {st:#x}");
        assert_eq!(io, 0, "disk priority is very low");
        // Leave background mode again, so the other tests run as before.
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, PROCESS_MODE_BACKGROUND_END};
        unsafe { SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_END) };
    }

    #[test]
    fn a_job_says_its_priority_and_an_old_one_keeps_background_mode() {
        let old: Job = serde_json::from_str(r#"{"roots":["C:\\x"],"depth":1}"#).unwrap();
        assert_eq!(old.roots, [r"C:\x"]);
        assert_eq!(old.priority, "", "a job without it: background mode, as before");
        let low: Job = serde_json::from_str(r#"{"roots":[],"priority":"low","somethingNew":1}"#).unwrap();
        assert_eq!(low.priority, "low");
    }

    #[test]
    fn default_threads_are_capped() {
        let n = default_threads();
        assert!((1..=MAX_THREADS).contains(&n));
    }

    #[test]
    fn paths() {
        assert_eq!(clean_path("C:/VibeArea/x/"), "C:\\VibeArea\\x");
        assert_eq!(clean_path("C:\\"), "C:\\");
        assert_eq!(clean_path("C:"), "C:\\");
        assert_eq!(filetime_ms(116_444_736_000_000_000 + 10_000), 1);
    }
}
