// Test-only link ops ("test.*"), for rust-shell/scripts/shell-check.mjs: only
// when EVANI_SHELL_TEST_LINK=1 on a test profile (config.rs), else they
// answer "not available" like any missing op. Each proves part of the link
// contract (link.rs) from the sidecar's side:
//   test.echo       a call's round trip: answers its args
//   test.bytes      bytes both ways ({__evani:'bytes'}): answers them reversed
//   test.note       sends a note "test.note" with its args, answers true
//   test.ask        asks "test.ask" from a new thread, answers the answer
//   test.ask-main   the deadlock case: the apply thread waits for the main
//                   thread, which asks "test.ask" and waits for the sidecar
//   test.ask-apply  asks on the apply thread itself: must be refused at once

use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::link::{bytes, bytes_of, Reply};
use crate::router::not_available;
use crate::shell::Shell;

pub const PREFIX: &str = "test.";
const WAIT: Duration = Duration::from_secs(10);

pub fn call(app: &AppHandle, shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
    if !shell.cfg.test_link {
        return reply.err(not_available(PREFIX, name));
    }
    match name {
        "echo" => reply.ok(args),
        "bytes" => match bytes_of(&args) {
            Some(mut b) => {
                b.reverse();
                reply.ok(bytes(&b))
            }
            None => reply.err("test.bytes wants bytes"),
        },
        "note" => {
            shell.note("test.note", args);
            reply.ok(Value::Bool(true))
        }
        "ask" => {
            let sh = shell.clone();
            std::thread::spawn(move || match sh.ask("test.ask", args, WAIT) {
                Some(v) => reply.ok(json!({ "answer": v, "thread": "other" })),
                None => reply.err("test.ask had no answer"),
            });
        }
        "ask-main" => {
            let (tx, rx) = mpsc::channel();
            let sh = shell.clone();
            let t0 = Instant::now();
            let sent = app.run_on_main_thread(move || {
                let _ = tx.send(sh.ask("test.ask", args, WAIT));
            });
            if let Err(e) = sent {
                return reply.err(format!("couldn't run on the main thread: {e}"));
            }
            match rx.recv_timeout(WAIT + Duration::from_secs(2)) {
                Ok(Some(v)) => reply.ok(json!({ "answer": v, "thread": "main", "ms": t0.elapsed().as_millis() as u64 })),
                Ok(None) => reply.err("the main thread's ask had no answer"),
                Err(_) => reply.err("the main thread didn't finish in time"),
            }
        }
        "ask-apply" => {
            let t0 = Instant::now();
            let a = shell.ask("test.ask", args, WAIT);
            reply.ok(json!({ "refused": a.is_none(), "ms": t0.elapsed().as_millis() as u64 }))
        }
        _ => reply.err(format!("no test op {name:?}")),
    }
}
