// app.getAppMetrics: the shell (type Browser), the sidecar (the main code,
// Utility), WebView2's processes (by their --type: renderer -> Tab,
// gpu-process -> GPU, the rest Utility) and the utility processes the
// sidecar started (their pids come with the call). Fields as Electron gives
// them: memory in KB, cpu.percentCPUUsage as a share of one core since the
// last call, creationTime in ms since 1970.

use std::sync::Arc;

use serde_json::Value;

use crate::shell::Shell;

#[cfg_attr(not(windows), allow(dead_code))]
pub struct Proc {
    pub pid: u32,
    pub kind: &'static str,
    pub name: String,
    pub service: String,
}

/// WebView2's --type to Electron's process type (and a service name).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn kind_of_type(t: Option<&str>, sub: Option<&str>) -> (&'static str, String) {
    match t {
        Some("renderer") => ("Tab", String::new()),
        Some("gpu-process") => ("GPU", String::new()),
        Some("utility") => ("Utility", sub.unwrap_or("utility").to_string()),
        Some("crashpad-handler") => ("Utility", "crashpad".into()),
        Some(other) => ("Utility", other.to_string()),
        None => ("Utility", "WebView2".into()),
    }
}

/// "--type=renderer --utility-sub-type=x" from a command line.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn switch_of<'a>(cmd: &'a str, name: &str) -> Option<&'a str> {
    let key = format!("--{name}=");
    let i = cmd.find(&key)? + key.len();
    let rest = &cmd[i..];
    Some(rest.split([' ', '"']).next().unwrap_or(""))
}

pub fn collect(shell: &Arc<Shell>, args: &Value) -> Value {
    let mut procs = vec![Proc { pid: std::process::id(), kind: "Browser", name: String::new(), service: String::new() }];
    if let Some(s) = shell.sidecar.lock().unwrap().as_ref() {
        procs.push(Proc { pid: s.pid, kind: "Utility", name: "Evani.App main".into(), service: "node.mojom.NodeService".into() });
    }
    for u in args["utility"].as_array().into_iter().flatten() {
        if let Some(pid) = u["pid"].as_u64() {
            procs.push(Proc { pid: pid as u32, kind: "Utility", name: u["name"].as_str().unwrap_or("").into(), service: "node.mojom.NodeService".into() });
        }
    }
    sys::add_webview2(&mut procs);
    Value::Array(procs.iter().filter_map(sys::metric).collect())
}

#[cfg(windows)]
mod sys {
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;
    use std::time::Instant;

    use serde_json::{json, Value};
    use windows::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, UNICODE_STRING};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ};

    use super::{kind_of_type, switch_of, Proc};

    /// pid -> (creation, when, cpu time in 100 ns) at the last call.
    static PREV: Mutex<Option<HashMap<u32, (u64, Instant, u64)>>> = Mutex::new(None);
    /// (pid, creation) -> WebView2 type, read once per process.
    static TYPES: Mutex<Option<HashMap<(u32, u64), (&'static str, String)>>> = Mutex::new(None);

    struct H(HANDLE);
    impl Drop for H {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }

    fn open(pid: u32) -> Option<H> {
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid) }
            .or_else(|_| unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
            .ok()
            .map(H)
    }

    fn times(h: &H) -> Option<(u64, u64)> {
        let (mut c, mut e, mut k, mut u) = Default::default();
        unsafe { GetProcessTimes(h.0, &mut c, &mut e, &mut k, &mut u) }.ok()?;
        Some((ft(c), ft(k) + ft(u)))
    }

    /// A process's command line (ProcessCommandLineInformation, 60).
    fn command_line(h: &H) -> Option<String> {
        let mut buf = vec![0u64; 4096];
        let mut len = 0u32;
        let st = unsafe { NtQueryInformationProcess(h.0, PROCESSINFOCLASS(60), buf.as_mut_ptr() as *mut _, (buf.len() * 8) as u32, &mut len) };
        if st.is_err() {
            return None;
        }
        let us = unsafe { &*(buf.as_ptr() as *const UNICODE_STRING) };
        if us.Buffer.is_null() {
            return None;
        }
        let s = unsafe { std::slice::from_raw_parts(us.Buffer.0, us.Length as usize / 2) };
        Some(String::from_utf16_lossy(s))
    }

    fn snapshot() -> Vec<(u32, u32, String)> {
        let mut out = Vec::new();
        let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return out };
        let snap = H(snap);
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = unsafe { Process32FirstW(snap.0, &mut e) }.is_ok();
        while ok {
            let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
            out.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n]).to_lowercase()));
            ok = unsafe { Process32NextW(snap.0, &mut e) }.is_ok();
        }
        out
    }

    /// WebView2's processes under the shell (its browser process is our child,
    /// the rest are its children).
    pub fn add_webview2(procs: &mut Vec<Proc>) {
        let all = snapshot();
        let mut tree: HashMap<u32, Vec<(u32, &str)>> = HashMap::new();
        for (pid, ppid, exe) in &all {
            tree.entry(*ppid).or_default().push((*pid, exe.as_str()));
        }
        let mut seen: HashSet<u32> = HashSet::new();
        let mut stack = vec![std::process::id()];
        let mut types = TYPES.lock().unwrap();
        let types = types.get_or_insert_with(HashMap::new);
        while let Some(p) = stack.pop() {
            for (child, exe) in tree.get(&p).into_iter().flatten() {
                if *exe != "msedgewebview2.exe" || !seen.insert(*child) {
                    continue;
                }
                stack.push(*child);
                let Some(h) = open(*child) else { continue };
                let created = times(&h).map(|t| t.0).unwrap_or(0);
                let (kind, service) = types
                    .entry((*child, created))
                    .or_insert_with(|| {
                        let cmd = command_line(&h).unwrap_or_default();
                        kind_of_type(switch_of(&cmd, "type"), switch_of(&cmd, "utility-sub-type"))
                    })
                    .clone();
                procs.push(Proc { pid: *child, kind, name: String::new(), service });
            }
        }
        let live: HashSet<u32> = all.iter().map(|a| a.0).collect();
        types.retain(|(pid, _), _| live.contains(pid));
    }

    pub fn metric(p: &Proc) -> Option<Value> {
        let h = open(p.pid)?;
        let (created, cpu) = times(&h)?;
        let mut m = PROCESS_MEMORY_COUNTERS_EX { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32, ..Default::default() };
        let mem = unsafe { GetProcessMemoryInfo(h.0, &mut m as *mut _ as *mut PROCESS_MEMORY_COUNTERS, m.cb) }.is_ok();
        let now = Instant::now();
        let mut prev = PREV.lock().unwrap();
        let prev = prev.get_or_insert_with(HashMap::new);
        let percent = match prev.get(&p.pid) {
            Some((c, t, before)) if *c == created => {
                let wall = now.duration_since(*t).as_secs_f64();
                if wall > 0.0 {
                    (cpu.saturating_sub(*before) as f64 / 1e7) / wall * 100.0
                } else {
                    0.0
                }
            }
            _ => 0.0,
        };
        prev.insert(p.pid, (created, now, cpu));
        let mut v = json!({
            "pid": p.pid,
            "type": p.kind,
            "creationTime": (created.saturating_sub(116_444_736_000_000_000) / 10_000) as f64,
            "cpu": { "percentCPUUsage": percent, "cumulativeCPUUsage": cpu as f64 / 1e7, "idleWakeupsPerSecond": 0 },
            "memory": if mem {
                json!({ "workingSetSize": m.WorkingSetSize / 1024, "peakWorkingSetSize": m.PeakWorkingSetSize / 1024, "privateBytes": m.PrivateUsage / 1024 })
            } else {
                json!({ "workingSetSize": 0, "peakWorkingSetSize": 0 })
            },
            "sandboxed": p.kind == "Tab",
        });
        if !p.name.is_empty() {
            v["name"] = Value::from(p.name.clone());
        }
        if !p.service.is_empty() {
            v["serviceName"] = Value::from(p.service.clone());
        }
        Some(v)
    }
}

#[cfg(not(windows))]
mod sys {
    use serde_json::{json, Value};

    use super::Proc;

    pub fn add_webview2(_procs: &mut Vec<Proc>) {}

    pub fn metric(p: &Proc) -> Option<Value> {
        Some(json!({ "pid": p.pid, "type": p.kind, "creationTime": 0, "cpu": { "percentCPUUsage": 0, "idleWakeupsPerSecond": 0 }, "memory": { "workingSetSize": 0, "peakWorkingSetSize": 0 } }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webview2_types() {
        let cmd = r#""C:\x\msedgewebview2.exe" --type=renderer --other "--x=y""#;
        assert_eq!(kind_of_type(switch_of(cmd, "type"), None).0, "Tab");
        let u = "msedgewebview2.exe --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en";
        assert_eq!(kind_of_type(switch_of(u, "type"), switch_of(u, "utility-sub-type")), ("Utility", "network.mojom.NetworkService".to_string()));
        assert_eq!(kind_of_type(switch_of("msedgewebview2.exe --embedded-browser-webview=1", "type"), None), ("Utility", "WebView2".to_string()));
        assert_eq!(kind_of_type(Some("gpu-process"), None).0, "GPU");
    }

    #[cfg(windows)]
    #[test]
    fn this_process_has_numbers() {
        let p = Proc { pid: std::process::id(), kind: "Browser", name: String::new(), service: String::new() };
        let a = sys::metric(&p).unwrap();
        assert!(a["memory"]["workingSetSize"].as_u64().unwrap() > 0);
        assert!(a["creationTime"].as_f64().unwrap() > 1.6e12);
        let mut x = 0u64;
        for i in 0..20_000_000u64 {
            x = x.wrapping_add(i * i);
        }
        assert!(x > 0);
        let b = sys::metric(&p).unwrap();
        assert!(b["cpu"]["percentCPUUsage"].as_f64().unwrap() > 0.0);
    }
}
