// A per-session log of commands and file changes (and the session's own
// start, stop, pause and deny-list decisions), one JSON object per line in
// <data>/session-logs/<session id>.jsonl. Append-only; nothing is read back
// at run time, so a long session costs only the line it writes.

use serde::Serialize;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub struct SessionLog {
    path: PathBuf,
    lock: Mutex<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Entry<'a> {
    Started { program: &'a str, args: &'a [String], pid: u32, bypass: bool },
    Command { text: &'a str, decision: &'a str },
    FileChange { path: &'a str, change: &'a str, decision: &'a str },
    Paused { processes: usize },
    Resumed { processes: usize },
    Stopped { by: &'a str, ended: usize, remaining: usize },
    Exited { code: Option<i32> },
}

impl SessionLog {
    pub fn open(dir: &Path, session_id: &str) -> SessionLog {
        let _ = fs::create_dir_all(dir);
        let safe: String = session_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
        SessionLog { path: dir.join(format!("{safe}.jsonl")), lock: Mutex::new(()) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn write(&self, e: Entry) {
        let mut v = serde_json::to_value(&e).unwrap_or(Value::Null);
        if let Value::Object(ref mut m) = v {
            m.insert("ts".into(), json!(now_ms()));
        }
        let _g = self.lock.lock();
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = writeln!(f, "{v}");
        }
    }

    pub fn read_all(&self) -> Vec<Value> {
        fs::read_to_string(&self.path).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }
}
