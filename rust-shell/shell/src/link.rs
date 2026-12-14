// The link between the shell and the Node sidecar (DECISIONS.md A4, S1): one
// localhost TCP connection, newline-delimited JSON, in order both ways. The
// hello/token/welcome handshake is sidecar.rs's; this file is everything after.
//
// Besides stage 1's lines (invoke, send, window-event, theme, quit one way;
// create-window, load, event, result, window... the other), four kinds:
//
//   sidecar -> shell  {t:'call', id, op:'<module>.<name>', args}
//   shell -> sidecar  {t:'reply', id, ok, value | error}      (answers a call)
//   shell -> sidecar  {t:'ask', id, kind, args}                (the shell waits)
//   sidecar -> shell  {t:'answer', id, value}                  (answers an ask)
//   shell -> sidecar  {t:'note', kind, args}                   (an event, no answer)
//
// Threads, so nothing can deadlock:
//   - the reader thread reads every line; it fulfils `answer` lines at once and
//     hands every other line, in order, to
//   - ONE apply thread, which may block on Tauri main-thread work (making the
//     window, say). Event and result lines for the page keep their order.
//   - the writer thread writes queued lines; anyone may queue from anywhere.
// So the UI thread can wait in ask() while the apply thread waits for the UI
// thread: the answer never goes through the apply thread. ask() on the reader
// or apply thread would wait on itself, so it refuses at once (None).

use std::cell::Cell;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

/// One line from the sidecar, as the apply thread gets it.
#[derive(Debug)]
pub enum Incoming {
    /// A `call` for one of the shell's modules (router.rs dispatches it).
    Call { id: u64, op: String, args: Value },
    /// Any other line, with its type, exactly as it came (event and result
    /// lines go to the page unparsed).
    Other { t: String, line: String },
    /// The connection ended (always the last thing the apply thread gets).
    Gone { why: String },
}

thread_local! {
    static LINK_THREAD: Cell<Option<&'static str>> = const { Cell::new(None) };
}

/// "reader" or "apply" on the link's own threads, else None.
pub fn link_thread() -> Option<&'static str> {
    LINK_THREAD.with(|c| c.get())
}

/// An ask sent and not yet over (Link::ask_start). Send: a worker thread can
/// take over the wait.
pub struct PendingAsk {
    id: u64,
    pub kind: String,
    rx: mpsc::Receiver<Value>,
}

/// What a wait for an ask's answer found.
#[derive(Debug, PartialEq)]
pub enum Waited {
    Answer(Value),
    /// No answer yet.
    Pending,
    /// The sidecar went away: no answer will come.
    Gone,
}

pub struct Link {
    tx: mpsc::Sender<String>,
    /// The writer's end, until attach() starts the writer.
    rx: Mutex<Option<mpsc::Receiver<String>>>,
    asks: Mutex<HashMap<u64, mpsc::SyncSender<Value>>>,
    next_ask: AtomicU64,
    up: AtomicBool,
}

impl Link {
    pub fn new() -> Arc<Link> {
        let (tx, rx) = mpsc::channel();
        Arc::new(Link { tx, rx: Mutex::new(Some(rx)), asks: Mutex::new(HashMap::new()), next_ask: AtomicU64::new(0), up: AtomicBool::new(false) })
    }

    /// Queues one line (in order; lines queued before attach() wait for it).
    pub fn send_line(&self, line: String) {
        let _ = self.tx.send(line);
    }

    pub fn send_value(&self, v: &Value) {
        self.send_line(v.to_string());
    }

    /// A shell event for the sidecar: `bridge.on(kind, fn)` gets `args`.
    pub fn note(&self, kind: &str, args: Value) {
        self.send_line(encode_note(kind, &args));
    }

    /// Whether the sidecar is connected (welcomed and not gone).
    pub fn is_up(&self) -> bool {
        self.up.load(Ordering::SeqCst)
    }

    /// Asks the sidecar for a decision and waits for it: `bridge.onAsk(kind,
    /// fn)` answers. Some(value) when answered (null when no handler has that
    /// kind); None on a timeout, when the sidecar isn't connected, or at once
    /// when called on the link's own reader or apply thread.
    pub fn ask(&self, kind: &str, args: Value, timeout: Duration) -> Option<Value> {
        let pending = self.ask_start(kind, args)?;
        let answer = match self.ask_wait(&pending, timeout) {
            Waited::Answer(v) => Some(v),
            Waited::Pending | Waited::Gone => None,
        };
        if answer.is_none() && self.is_up() {
            eprintln!("[shell] ask '{kind}' had no answer in {} ms", timeout.as_millis());
        }
        self.ask_end(pending);
        answer
    }

    /// The first half of ask(): sends the question and returns at once. Wait
    /// for its answer with ask_wait (in parts, on any thread) and always
    /// finish with ask_end. None as ask() gives None at once.
    ///
    /// For a decision the UI thread needs (guests.rs, 10 Dec 2026): the UI thread
    /// waits a moment at most and a worker thread waits the rest, because a busy
    /// sidecar would otherwise freeze the whole window for as long as it is busy.
    pub fn ask_start(&self, kind: &str, args: Value) -> Option<PendingAsk> {
        if let Some(t) = link_thread() {
            eprintln!("[shell] ask '{kind}' refused: called on the link's {t} thread, it would wait on itself");
            return None;
        }
        if !self.is_up() {
            return None;
        }
        let id = self.next_ask.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        self.asks.lock().unwrap().insert(id, tx);
        // gone() clears `up` before the waiting asks: checking after inserting
        // means a gone in between is always seen, one way or the other.
        if !self.is_up() {
            self.asks.lock().unwrap().remove(&id);
            return None;
        }
        self.send_line(encode_ask(id, kind, &args));
        Some(PendingAsk { id, kind: kind.to_string(), rx })
    }

    /// Waits up to `timeout` (zero: only looks) for an ask's answer.
    pub fn ask_wait(&self, pending: &PendingAsk, timeout: Duration) -> Waited {
        let got = if timeout.is_zero() { pending.rx.try_recv().map_err(|e| matches!(e, mpsc::TryRecvError::Disconnected)) } else { pending.rx.recv_timeout(timeout).map_err(|e| matches!(e, mpsc::RecvTimeoutError::Disconnected)) };
        match got {
            Ok(v) => Waited::Answer(v),
            Err(true) => Waited::Gone,
            Err(false) => Waited::Pending,
        }
    }

    /// An ask is over (answered or given up): its slot goes.
    pub fn ask_end(&self, pending: PendingAsk) {
        self.asks.lock().unwrap().remove(&pending.id);
    }

    /// A Reply for call `id` (router.rs; tests).
    pub fn reply_for(&self, id: u64) -> Reply {
        Reply { id, tx: self.tx.clone(), sent: false }
    }

    fn fulfil(&self, id: u64, value: Value) {
        if let Some(tx) = self.asks.lock().unwrap().remove(&id) {
            let _ = tx.try_send(value);
        }
    }

    fn gone(&self) {
        self.up.store(false, Ordering::SeqCst);
        // Dropping the senders wakes every waiting ask with None at once.
        self.asks.lock().unwrap().clear();
    }

    /// Starts the writer, reader and apply threads on a connected stream
    /// (after the handshake). `apply` gets every line but answers, in order,
    /// on the apply thread, then one Gone.
    pub fn attach<R, W, F>(self: &Arc<Self>, reader: R, mut writer: W, mut apply: F) -> std::io::Result<()>
    where
        R: Read + Send + 'static,
        W: Write + Send + 'static,
        F: FnMut(Incoming) + Send + 'static,
    {
        let rx = self.rx.lock().unwrap().take().ok_or_else(|| std::io::Error::other("the link is already attached"))?;
        std::thread::Builder::new().name("sidecar-write".into()).spawn(move || {
            for line in rx {
                if writer.write_all(line.as_bytes()).and_then(|_| writer.write_all(b"\n")).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        })?;
        let (apply_tx, apply_rx) = mpsc::channel::<Incoming>();
        std::thread::Builder::new().name("sidecar-apply".into()).spawn(move || {
            LINK_THREAD.with(|c| c.set(Some("apply")));
            for m in apply_rx {
                let last = matches!(m, Incoming::Gone { .. });
                // A panic in one handler must not end the link: the next lines still apply.
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| apply(m))).is_err() {
                    eprintln!("[shell] a sidecar line's handler panicked");
                }
                if last {
                    break;
                }
            }
        })?;
        self.up.store(true, Ordering::SeqCst);
        let me = self.clone();
        std::thread::Builder::new().name("sidecar-read".into()).spawn(move || {
            LINK_THREAD.with(|c| c.set(Some("reader")));
            let mut lines = BufReader::with_capacity(1 << 20, reader);
            let mut buf = Vec::new();
            let why = loop {
                buf.clear();
                match lines.read_until(b'\n', &mut buf) {
                    Ok(0) => break "the sidecar closed the connection".to_string(),
                    Ok(_) => {}
                    Err(e) => break format!("reading from the sidecar: {e}"),
                }
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                if buf.is_empty() {
                    continue;
                }
                let line = String::from_utf8_lossy(&buf).into_owned();
                match decode(line) {
                    Decoded::Answer { id, value } => me.fulfil(id, value),
                    Decoded::Apply(m) => {
                        let _ = apply_tx.send(m);
                    }
                    Decoded::Bad => eprintln!("[shell] unreadable line from the sidecar"),
                }
            };
            me.gone();
            let _ = apply_tx.send(Incoming::Gone { why });
        })?;
        Ok(())
    }
}

/// The answer to one `call`, completed once from any thread. Dropped without
/// an answer (a forgotten path, a panic), it answers with an error, so the
/// sidecar's promise always settles.
pub struct Reply {
    id: u64,
    tx: mpsc::Sender<String>,
    sent: bool,
}

// id() and done() are part of the contract the module workers use.
#[allow(dead_code)]
impl Reply {
    pub fn id(&self) -> u64 {
        self.id
    }
    pub fn ok(mut self, value: Value) {
        self.finish(Ok(value));
    }
    pub fn err(mut self, error: impl Into<String>) {
        self.finish(Err(error.into()));
    }
    pub fn done(mut self, result: Result<Value, String>) {
        self.finish(result);
    }
    fn finish(&mut self, result: Result<Value, String>) {
        if !self.sent {
            self.sent = true;
            let _ = self.tx.send(encode_reply(self.id, &result));
        }
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        self.finish(Err("the shell ended this call without an answer".into()));
    }
}

// ---- Encoding ----

pub fn encode_ask(id: u64, kind: &str, args: &Value) -> String {
    json!({ "t": "ask", "id": id, "kind": kind, "args": args }).to_string()
}

pub fn encode_reply(id: u64, result: &Result<Value, String>) -> String {
    match result {
        Ok(v) => json!({ "t": "reply", "id": id, "ok": true, "value": v }).to_string(),
        Err(e) => json!({ "t": "reply", "id": id, "ok": false, "error": e }).to_string(),
    }
}

pub fn encode_note(kind: &str, args: &Value) -> String {
    json!({ "t": "note", "kind": kind, "args": args }).to_string()
}

/// Bytes as the link carries them ({__evani:'bytes', b64}; the sidecar sees a Uint8Array).
pub fn bytes(b: &[u8]) -> Value {
    json!({ "__evani": "bytes", "b64": base64::engine::general_purpose::STANDARD.encode(b) })
}

/// The bytes in a value the sidecar sent (a Uint8Array, Buffer or ArrayBuffer there).
pub fn bytes_of(v: &Value) -> Option<Vec<u8>> {
    if v.get("__evani")?.as_str()? != "bytes" {
        return None;
    }
    base64::engine::general_purpose::STANDARD.decode(v.get("b64")?.as_str()?).ok()
}

enum Decoded {
    Answer { id: u64, value: Value },
    Apply(Incoming),
    Bad,
}

/// The line's type without parsing it all: the sidecar writes `t` first
/// ({"t":"result",...}), so big result lines aren't parsed here.
fn kind_of(line: &str) -> Option<String> {
    if let Some(rest) = line.strip_prefix("{\"t\":\"") {
        if let Some(end) = rest.find('"') {
            let t = &rest[..end];
            if !t.contains('\\') {
                return Some(t.to_string());
            }
        }
    }
    #[derive(Deserialize)]
    struct Head {
        t: String,
    }
    serde_json::from_str::<Head>(line).ok().map(|h| h.t)
}

fn decode(line: String) -> Decoded {
    let Some(t) = kind_of(&line) else { return Decoded::Bad };
    match t.as_str() {
        "answer" => {
            #[derive(Deserialize)]
            struct Answer {
                id: u64,
                #[serde(default)]
                value: Value,
            }
            match serde_json::from_str::<Answer>(&line) {
                Ok(a) => Decoded::Answer { id: a.id, value: a.value },
                Err(_) => Decoded::Bad,
            }
        }
        "call" => {
            #[derive(Deserialize)]
            struct Call {
                id: u64,
                op: String,
                #[serde(default)]
                args: Value,
            }
            match serde_json::from_str::<Call>(&line) {
                Ok(c) => Decoded::Apply(Incoming::Call { id: c.id, op: c.op, args: c.args }),
                Err(_) => Decoded::Bad,
            }
        }
        _ => Decoded::Apply(Incoming::Other { t, line }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    use std::time::Instant;

    #[test]
    fn encodes_the_messages() {
        let ask: Value = serde_json::from_str(&encode_ask(7, "view.navigate", &json!({ "url": "https://x/" }))).unwrap();
        assert_eq!(ask, json!({ "t": "ask", "id": 7, "kind": "view.navigate", "args": { "url": "https://x/" } }));
        let ok: Value = serde_json::from_str(&encode_reply(3, &Ok(json!([1, "a"])))).unwrap();
        assert_eq!(ok, json!({ "t": "reply", "id": 3, "ok": true, "value": [1, "a"] }));
        let err: Value = serde_json::from_str(&encode_reply(4, &Err("nope".into()))).unwrap();
        assert_eq!(err, json!({ "t": "reply", "id": 4, "ok": false, "error": "nope" }));
        let note: Value = serde_json::from_str(&encode_note("power.resume", &Value::Null)).unwrap();
        assert_eq!(note, json!({ "t": "note", "kind": "power.resume", "args": null }));
        // Each encoding is one line: the link is newline-delimited.
        assert!(!encode_ask(1, "k", &json!({ "s": "a\nb" })).contains('\n'));
    }

    #[test]
    fn decodes_the_messages() {
        match decode(r#"{"t":"call","id":5,"op":"native.notify","args":{"title":"t"}}"#.into()) {
            Decoded::Apply(Incoming::Call { id, op, args }) => {
                assert_eq!((id, op.as_str()), (5, "native.notify"));
                assert_eq!(args["title"], "t");
            }
            _ => panic!("not a call"),
        }
        match decode(r#"{"t":"answer","id":9,"value":{"allow":true}}"#.into()) {
            Decoded::Answer { id, value } => assert_eq!((id, value), (9, json!({ "allow": true }))),
            _ => panic!("not an answer"),
        }
        // An answer without a value is null (the sidecar had no handler).
        assert!(matches!(decode(r#"{"t":"answer","id":2}"#.into()), Decoded::Answer { id: 2, value: Value::Null }));
        // Other lines go through untouched, typed by their first key or by parsing.
        match decode(r#"{"t":"result","id":"p:1","ok":true,"value":"x"}"#.into()) {
            Decoded::Apply(Incoming::Other { t, line }) => assert_eq!((t.as_str(), line.as_str()), ("result", r#"{"t":"result","id":"p:1","ok":true,"value":"x"}"#)),
            _ => panic!(),
        }
        assert!(matches!(decode(r#"{"id":1,"t":"event"}"#.into()), Decoded::Apply(Incoming::Other { t, .. }) if t == "event"));
        assert!(matches!(decode("not json".into()), Decoded::Bad));
        assert!(matches!(decode(r#"{"t":"call","id":"x"}"#.into()), Decoded::Bad));
    }

    #[test]
    fn bytes_round_trip() {
        let v = bytes(&[0, 1, 2, 255]);
        assert_eq!(v["__evani"], "bytes");
        assert_eq!(bytes_of(&v).unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(bytes_of(&json!({ "b64": "AA==" })), None);
    }

    #[test]
    fn a_dropped_reply_still_answers() {
        let link = Link::new();
        let rx = link.rx.lock().unwrap().take().unwrap();
        link.reply_for(1).ok(json!(true));
        drop(link.reply_for(2));
        let a: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        let b: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!((a["id"].clone(), a["ok"].clone()), (json!(1), json!(true)));
        assert_eq!((b["id"].clone(), b["ok"].clone()), (json!(2), json!(false)));
        assert!(rx.try_recv().is_err(), "answered once");
    }

    /// A connected pair: (the shell's link, its end of the stream, the fake sidecar's end).
    fn pair() -> (Arc<Link>, TcpStream, TcpStream) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let sidecar = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (shell_end, _) = l.accept().unwrap();
        (Link::new(), shell_end, sidecar)
    }

    /// A fake sidecar: answers every ask with {"echo": args} after `delay`.
    fn answer_asks(sidecar: TcpStream, delay: Duration) {
        let mut w = sidecar.try_clone().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(sidecar).lines() {
                let Ok(line) = line else { break };
                let v: Value = serde_json::from_str(&line).unwrap();
                if v["t"] == "ask" {
                    std::thread::sleep(delay);
                    let a = json!({ "t": "answer", "id": v["id"], "value": { "echo": v["args"] } });
                    if writeln!(w, "{a}").is_err() {
                        break;
                    }
                }
            }
        });
    }

    #[test]
    fn ask_gets_its_answer() {
        let (link, s, sidecar) = pair();
        link.attach(s.try_clone().unwrap(), s, |_| {}).unwrap();
        answer_asks(sidecar, Duration::ZERO);
        let a = link.ask("test", json!({ "n": 1 }), Duration::from_secs(5));
        assert_eq!(a, Some(json!({ "echo": { "n": 1 } })));
        let many: Vec<_> = (0..20).map(|i| link.ask("test", json!(i), Duration::from_secs(5))).collect();
        assert!(many.iter().enumerate().all(|(i, a)| a == &Some(json!({ "echo": i }))));
    }

    /// The split ask (10 Dec 2026, the window froze while the sidecar was busy): the UI
    /// thread only looks, the answer is waited for elsewhere, and a gone sidecar ends
    /// every wait at once.
    #[test]
    fn a_split_ask_never_holds_its_first_waiter() {
        let (link, s, sidecar) = pair();
        link.attach(s.try_clone().unwrap(), s, |_| {}).unwrap();
        answer_asks(sidecar, Duration::from_millis(300));
        let p = link.ask_start("view.navigate", json!({ "url": "https://x/" })).unwrap();
        assert_eq!(p.kind, "view.navigate");
        let t = Instant::now();
        assert_eq!(link.ask_wait(&p, Duration::ZERO), Waited::Pending, "only looks");
        assert_eq!(link.ask_wait(&p, Duration::from_millis(20)), Waited::Pending);
        assert!(t.elapsed() < Duration::from_millis(200), "the first waits are short");
        // The rest of the wait, on another thread, gets the answer.
        let l2 = link.clone();
        let got = std::thread::spawn(move || {
            let w = l2.ask_wait(&p, Duration::from_secs(5));
            l2.ask_end(p);
            w
        })
        .join()
        .unwrap();
        assert_eq!(got, Waited::Answer(json!({ "echo": { "url": "https://x/" } })));
        assert!(link.asks.lock().unwrap().is_empty(), "its slot went");
        // The sidecar gone: a pending wait ends at once.
        let p = link.ask_start("view.navigate", Value::Null).unwrap();
        link.gone();
        let t = Instant::now();
        assert_eq!(link.ask_wait(&p, Duration::from_secs(5)), Waited::Gone);
        assert!(t.elapsed() < Duration::from_millis(200));
        link.ask_end(p);
        assert!(link.ask_start("x", Value::Null).is_none(), "not connected: none");
    }

    #[test]
    fn ask_times_out_and_refuses_when_not_connected() {
        let link = Link::new();
        let t = Instant::now();
        assert_eq!(link.ask("x", Value::Null, Duration::from_secs(5)), None);
        assert!(t.elapsed() < Duration::from_millis(100), "not connected: at once");
        let (link, s, _sidecar) = pair();
        link.attach(s.try_clone().unwrap(), s, |_| {}).unwrap();
        let t = Instant::now();
        assert_eq!(link.ask("x", Value::Null, Duration::from_millis(200)), None, "nobody answers");
        assert!(t.elapsed() >= Duration::from_millis(200));
    }

    /// The deadlock this design exists to avoid: the apply thread waits for
    /// the "UI thread", which is waiting in ask(). The answer goes through the
    /// reader, so both finish; lines after it still apply in order; and ask()
    /// on the apply thread itself refuses at once instead of waiting.
    #[test]
    fn no_deadlock_when_apply_waits_for_an_asking_thread() {
        let (link, s, sidecar) = pair();
        let ui = Arc::new(Mutex::new(()));
        let held = ui.lock().unwrap(); // the "UI thread" (this test) is busy
        let (seen_tx, seen_rx) = mpsc::channel::<String>();
        let ui2 = ui.clone();
        let link2 = link.clone();
        link.attach(s.try_clone().unwrap(), s, move |m| {
            if let Incoming::Other { t, line } = m {
                if t == "needs-ui" {
                    // Like making the window: waits for the UI thread.
                    let _g = ui2.lock().unwrap();
                }
                if t == "ask-here" {
                    let t0 = Instant::now();
                    let a = link2.ask("x", Value::Null, Duration::from_secs(5));
                    assert!(a.is_none() && t0.elapsed() < Duration::from_millis(100), "refused at once on the apply thread");
                }
                let _ = seen_tx.send(serde_json::from_str::<Value>(&line).unwrap()["n"].to_string());
            }
        })
        .unwrap();
        answer_asks(sidecar.try_clone().unwrap(), Duration::from_millis(20));
        let mut w = sidecar;
        for (n, t) in [(1, "event"), (2, "needs-ui"), (3, "result"), (4, "ask-here"), (5, "event")] {
            writeln!(w, "{}", json!({ "t": t, "n": n })).unwrap();
        }
        std::thread::sleep(Duration::from_millis(100)); // the apply thread is now stuck on line 2
        let t0 = Instant::now();
        let a = link.ask("from-ui", json!("hi"), Duration::from_secs(5));
        assert_eq!(a, Some(json!({ "echo": "hi" })));
        assert!(t0.elapsed() < Duration::from_secs(2), "answered while the apply thread was blocked: {:?}", t0.elapsed());
        drop(held);
        let order: Vec<String> = (0..5).map(|_| seen_rx.recv_timeout(Duration::from_secs(5)).unwrap()).collect();
        assert_eq!(order, ["1", "2", "3", "4", "5"]);
    }

    #[test]
    fn calls_arrive_in_order_and_gone_ends_waiting_asks() {
        let (link, s, sidecar) = pair();
        let (tx, rx) = mpsc::channel::<String>();
        let link2 = link.clone();
        link.attach(s.try_clone().unwrap(), s, move |m| match m {
            Incoming::Call { id, op, args } => {
                let _ = tx.send(format!("call {id} {op}"));
                link2.reply_for(id).ok(args);
            }
            Incoming::Other { t, .. } => {
                let _ = tx.send(t);
            }
            Incoming::Gone { .. } => {
                let _ = tx.send("gone".into());
            }
        })
        .unwrap();
        let mut w = sidecar.try_clone().unwrap();
        writeln!(w, r#"{{"t":"event","channel":"a"}}"#).unwrap();
        writeln!(w, r#"{{"t":"call","id":1,"op":"test.echo","args":[1]}}"#).unwrap();
        writeln!(w, r#"{{"t":"result","id":"p:1"}}"#).unwrap();
        let got: Vec<String> = (0..3).map(|_| rx.recv_timeout(Duration::from_secs(5)).unwrap()).collect();
        assert_eq!(got, ["event", "call 1 test.echo", "result"]);
        // The reply reached the sidecar.
        let mut r = BufReader::new(sidecar.try_clone().unwrap());
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), json!({ "t": "reply", "id": 1, "ok": true, "value": [1] }));
        // An ask waiting when the sidecar goes ends at once with None.
        let link3 = link.clone();
        let waiter = std::thread::spawn(move || {
            let t0 = Instant::now();
            (link3.ask("never", Value::Null, Duration::from_secs(10)), t0.elapsed())
        });
        std::thread::sleep(Duration::from_millis(100));
        drop(r);
        drop(w);
        sidecar.shutdown(std::net::Shutdown::Both).unwrap();
        let (a, took) = waiter.join().unwrap();
        assert_eq!(a, None);
        assert!(took < Duration::from_secs(5), "{took:?}");
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "gone");
        assert!(!link.is_up());
    }
}
