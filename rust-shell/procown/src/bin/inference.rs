// evani-inference: the program Task Manager names "Evani Inference". It sits above the helper host,
// which runs on Node, a program Windows can only call "Node.js" (docs/task-manager-names.md).
//
//   evani-inference --run <program> [args...]
//
// It starts the program with its own environment and working folder, waits, and exits with its code.
// It does nothing else: the host owns the helpers, and nothing depends on this program staying up, so
// if it is ended the host and its helpers carry on. It is outside Evani.App's job as the host was
// (the app starts it with native.spawn-detached), and it starts the host DETACHED_PROCESS with no
// input or output, exactly as the app used to, so no console window can appear.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::process::{Command, Stdio};

fn main() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--run")) {
        std::process::exit(2);
    }
    let Some(program) = args.next() else { std::process::exit(2) };
    let mut c = Command::new(program);
    c.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        c.creation_flags(DETACHED_PROCESS);
    }
    let code = match c.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(_) => 1,
    };
    std::process::exit(code);
}
