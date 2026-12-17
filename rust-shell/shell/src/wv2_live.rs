// Live proofs of wv2.rs on real WebView2, offscreen (stage 2, B1 phase 1).
// One event loop per process, so run each test on its own:
//
//   cargo test -p evani-shell wv2::live::proofs_live -- --ignored --exact --test-threads=1 --nocapture
//   (and wv2::live::partitions_profiles, wv2::live::partitions_folders)
//
// Local pages only (a server on 127.0.0.1), a window beyond every screen that
// never takes focus, no real input (CDP Input events only). Results go to
// rust-shell/.tmp-wv2/<test>.json; the WebView2 data under .tmp-wv2/<test>/.

use super::*;
use std::cell::Cell;
use std::io::{BufRead, BufReader, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::AtomicU64;
use std::sync::mpsc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Manager, WebviewUrl};

const TOKEN: &str = "0123456789abcdef0123456789abcdef";
// main.rs browser_args with offscreen on: keep drawing beyond the screens.
const ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling";

static NOTES: Mutex<Vec<(String, String, Value)>> = Mutex::new(Vec::new());
static HANDLED: Mutex<Vec<String>> = Mutex::new(Vec::new());
// What Tauri's own protocol (the main page's files) was asked for.
static MAIN_SERVED: Mutex<Vec<String>> = Mutex::new(Vec::new());
static NAVS: Mutex<Vec<(String, String, String)>> = Mutex::new(Vec::new());
static WORLD: Mutex<Vec<String>> = Mutex::new(Vec::new());
static POPUP: AtomicU64 = AtomicU64::new(0);
static DIR: OnceLock<PathBuf> = OnceLock::new();

thread_local! {
    static MAIN: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
    static ENV: RefCell<Option<ICoreWebView2Environment>> = const { RefCell::new(None) };
    static PARENT: Cell<isize> = const { Cell::new(0) };
}

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".tmp-wv2")
}

fn note(tag: &str, name: &str, v: Value) {
    NOTES.lock().unwrap().push((tag.into(), name.into(), v));
}

fn notes_len() -> usize {
    NOTES.lock().unwrap().len()
}

fn main_env() -> ICoreWebView2Environment {
    ENV.with(|e| e.borrow().clone()).expect("the main environment")
}

/// What a test guest asks and tells: everything recorded; answers come later
/// from another thread, as the sidecar's would.
fn hooks(tag: &str) -> Hooks {
    let (t1, t2) = (tag.to_string(), tag.to_string());
    Hooks {
        note: Arc::new(move |name, v| note(&t1, name, v)),
        navigate: Arc::new(move |q, info| {
            let url = info["url"].as_str().unwrap_or("").to_string();
            NAVS.lock().unwrap().push((t2.clone(), q.to_string(), url.clone()));
            Some(if q == "will-frame-navigate" {
                !url.contains("blocked-frame")
            } else {
                page_allowed(&url) || url.starts_with("mailto:")
            })
        }),
        document: Arc::new(|url| Some(!url.contains("blocked-frame"))),
        document_later: Arc::new(|url, later| later.answer(!url.contains("blocked-frame"))),
        permission: Arc::new(|info, later| {
            let allow = matches!(info["permission"].as_str(), Some("midiSysex" | "automatic-downloads"));
            note("perm", info["permission"].as_str().unwrap_or(""), json!({ "allow": allow, "info": info }));
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                later.answer(allow)
            });
        }),
        new_window: Arc::new(|info, later| {
            note("popup-asked", "new-window", info);
            // A guest for it in the opener's profile, made on the UI thread, then the answer.
            post(Box::new(move || {
                let spec = GuestSpec { partition: "persist:test-a".into(), bounds: (600, 320, 300, 200), visible: true, keep_alive: false, user_agent: None };
                create_guest(PARENT.with(|p| p.get()), &main_env(), spec, hooks("popup"), move |r| match r {
                    Ok(id) => {
                        POPUP.store(id, Ordering::Relaxed);
                        later.answer(NewWindow::Guest(id))
                    }
                    Err(e) => {
                        note("popup", "error", json!(e));
                        later.answer(NewWindow::Deny)
                    }
                });
            }));
        }),
        download: Arc::new(|info, later| {
            let keep = info["url"].as_str().unwrap_or("").contains("keep");
            note("dl", "will-download", info);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                later.answer(if keep { Download::SaveTo(DIR.get().unwrap().join("downloads").join("keep.bin")) } else { Download::Cancel })
            });
        }),
    }
}

// ---- The main page's files (Tauri's protocol) and the app's schemes (ours) ----

fn real_csp() -> String {
    let html = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/renderer/index.html")).expect("src/renderer/index.html");
    let rest = &html[html.find("Content-Security-Policy").expect("a CSP")..];
    let start = rest.find("content=\"").unwrap() + 9;
    let end = rest[start..].find('"').unwrap();
    rest[start..start + end].to_string()
}

fn main_file(path: &str) -> (u16, &'static str, Vec<u8>) {
    match path {
        "/index.html" => {
            let page = format!("<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"{}\"><title>main</title></head><body><script src=\"test.js\"></script></body></html>", real_csp());
            (200, "text/html", page.into_bytes())
        }
        "/blank.html" => (200, "text/html", b"<!doctype html><title>blank</title>".to_vec()),
        // No inline scripts under the CSP.
        "/test.js" => (200, "text/javascript", b"window.mainReady = true;".to_vec()),
        _ => (404, "text/plain", b"not found".to_vec()),
    }
}

const SVG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>"#;

fn ok_resp(ctype: &str, body: &[u8], mut headers: Vec<(String, String)>) -> Response {
    headers.insert(0, ("content-type".into(), ctype.into()));
    Response { status: 200, headers, body: body.to_vec() }
}

/// Electron's protocol.handle for the three schemes, as the sidecar would answer.
fn app_scheme(req: Request, later: Later<Response>) {
    HANDLED.lock().unwrap().push(req.url.clone());
    let cors = vec![("access-control-allow-origin".to_string(), MAIN_ORIGIN.to_string()), ("access-control-expose-headers".to_string(), "x-test".to_string())];
    let after = req.url.split("://").nth(1).unwrap_or("");
    let path = after.find('/').map(|i| &after[i..]).unwrap_or("/").to_string();
    match (scheme_of(&req.url).as_str(), path.as_str()) {
        (ASSET, "/pic.svg") => later.answer(ok_resp("image/svg+xml", SVG, cors)),
        (ASSET, "/data.json") => {
            let mut h = cors;
            h.push(("x-test".into(), "yes".into()));
            later.answer(ok_resp("application/json", br#"{"from":"asset"}"#, h))
        }
        // Answered later, from another thread: the UI thread mustn't wait.
        (ASSET, "/slow") => {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                later.answer(ok_resp("text/plain", b"slow", cors))
            });
        }
        (ARTIFACT, "/index.html") => {
            let csp = vec![("content-security-policy".to_string(), "default-src 'none'; script-src vibedeck-artifact:".to_string())];
            later.answer(ok_resp("text/html", b"<!doctype html><script src=\"app.js\"></script>", csp))
        }
        (ARTIFACT, "/app.js") => later.answer(ok_resp("text/javascript", b"parent.postMessage({ artifact: location.host }, '*');", vec![])),
        (MAILIMG, _) => later.answer(ok_resp("image/svg+xml", SVG, vec![])),
        _ => later.answer(Response::text(404, "not found")),
    }
}

// ---- Local web pages ----

fn serve_pages(served: Arc<Mutex<Vec<String>>>) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let served = served.clone();
            std::thread::spawn(move || page(s, &served));
        }
    });
    port
}

fn page(mut s: TcpStream, served: &Mutex<Vec<String>>) {
    let Ok(clone) = s.try_clone() else { return };
    let mut r = BufReader::new(clone);
    let mut line = String::new();
    if r.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).unwrap_or(0) <= 2 {
            break;
        }
    }
    let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
    served.lock().unwrap().push(path.clone());
    if path.starts_with("/blocked-frame") {
        // Slow, so a cancel that comes after the request still beats the answer.
        std::thread::sleep(Duration::from_millis(1500));
    }
    let html =|s: &str| ("200 OK", "text/html", String::new(), s.as_bytes().to_vec());
    let (status, ctype, extra, body) = match path.split('?').next().unwrap_or("") {
        "/plain.html" => html("<!doctype html><title>plain</title><p>plain page</p>"),
        "/guest.html" => html("<!doctype html><title>guest</title><script>window.pageVar = 1;</script><div id=x>hi</div>"),
        "/frames.html" => html("<!doctype html><title>frames</title><iframe src=\"/blocked-frame\"></iframe><iframe src=\"/ok-frame.html\"></iframe><iframe src=\"file:///C:/Windows/win.ini\"></iframe>"),
        "/ok-frame.html" => html("<!doctype html><title>ok frame</title>"),
        "/popup.html" => html("<!doctype html><title>popup</title><script>window.opener && window.opener.postMessage('from-popup', '*')</script>"),
        p if p.starts_with("/download-") => ("200 OK", "application/octet-stream", "Content-Disposition: attachment; filename=\"dl.bin\"\r\n".to_string(), vec![7u8; 4096]),
        _ => ("404 Not Found", "text/plain", String::new(), b"not found".to_vec()),
    };
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{extra}Connection: close\r\n\r\n", body.len());
    let _ = s.write_all(head.as_bytes());
    let _ = s.write_all(&body);
}

// ---- Driving the UI thread from the control thread ----

type Reply<T> = Box<dyn FnOnce(T) + Send>;
/// A check's outcome: passed?, and what was seen.
type Proof = Result<(bool, Value), String>;

struct H {
    app: AppHandle,
    port: u16,
    served: Arc<Mutex<Vec<String>>>,
}

fn wait<T>(rx: mpsc::Receiver<T>, secs: u64) -> Result<T, String> {
    rx.recv_timeout(Duration::from_secs(secs)).map_err(|_| format!("no answer in {secs} s"))
}

fn wait_note(from: usize, tag: &str, name: &str, pred: impl Fn(&Value) -> bool, secs: u64) -> Result<Value, String> {
    let until = Instant::now() + Duration::from_secs(secs);
    loop {
        let found = NOTES.lock().unwrap()[from..].iter().find(|(t, n, v)| t == tag && n == name && pred(v)).map(|x| x.2.clone());
        if let Some(v) = found {
            return Ok(v);
        }
        if Instant::now() > until {
            return Err(format!("no {name} from {tag} in {secs} s"));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

impl H {
    fn start<T: Send + 'static>(&self, f: impl FnOnce(Reply<T>) + Send + 'static) -> mpsc::Receiver<T> {
        let (tx, rx) = mpsc::channel();
        let _ = self.app.run_on_main_thread(move || {
            f(Box::new(move |v| {
                let _ = tx.send(v);
            }))
        });
        rx
    }

    fn ui<T: Send + 'static>(&self, f: impl FnOnce(Reply<T>) + Send + 'static) -> Result<T, String> {
        wait(self.start(f), 20)
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    fn served(&self, path: &str) -> usize {
        self.served.lock().unwrap().iter().filter(|p| p.as_str() == path).count()
    }

    fn eval_main(&self, js: &str) -> Result<Value, String> {
        let js = js.to_string();
        self.ui(move |reply| match MAIN.with(|m| m.borrow().clone()) {
            Some(wv) => evaluate(&wv, &js, None, reply),
            None => reply(Err("no main page".into())),
        })?
    }

    fn eval(&self, id: u64, js: &str) -> Result<Value, String> {
        let js = js.to_string();
        self.ui(move |reply| match guest(id) {
            Some(g) => evaluate(&g.webview, &js, None, reply),
            None => reply(Err("no such guest".into())),
        })?
    }

    fn cdp(&self, id: u64, method: &str, params: Value) -> Result<Value, String> {
        let method = method.to_string();
        self.ui(move |reply| match guest(id) {
            Some(g) => super::cdp(&g.webview, &method, &params, reply),
            None => reply(Err("no such guest".into())),
        })?
    }

    /// A guest in `env_dir`'s environment (None: the main page's).
    fn guest_in(&self, env_dir: Option<PathBuf>, tag: &str, partition: &str, bounds: (i32, i32, i32, i32)) -> Result<u64, String> {
        let (tag, partition) = (tag.to_string(), partition.to_string());
        self.ui(move |reply| {
            let env = match &env_dir {
                Some(d) => environment_of(d),
                None => ENV.with(|e| e.borrow().clone()),
            };
            match env {
                Some(env) => create_guest(PARENT.with(|p| p.get()), &env, GuestSpec { partition, bounds, visible: true, keep_alive: false, user_agent: None }, hooks(&tag), reply),
                None => reply(Err("no environment".into())),
            }
        })?
    }

    fn guest(&self, tag: &str, partition: &str, bounds: (i32, i32, i32, i32)) -> Result<u64, String> {
        self.guest_in(None, tag, partition, bounds)
    }

    /// Navigates a guest and waits for did-finish-load.
    fn load(&self, id: u64, tag: &str, path: &str) -> Result<(), String> {
        let mark = notes_len();
        let url = self.url(path);
        let u = url.clone();
        self.ui(move |reply| reply(guest(id).ok_or("no such guest".to_string()).and_then(|g| navigate(&g.webview, &u))))??;
        wait_note(mark, tag, "did-finish-load", |v| v["url"].as_str().unwrap_or("").starts_with(&url), 20).map(|_| ())
    }
}

#[derive(Default)]
struct Checks(serde_json::Map<String, Value>);

impl Checks {
    fn add(&mut self, name: &str, r: Proof) {
        let (ok, detail) = r.unwrap_or_else(|e| (false, json!({ "error": e })));
        eprintln!("[wv2-live] {name}: {} {detail}", if ok { "ok" } else { "FAILED" });
        self.0.insert(name.into(), json!({ "ok": ok, "detail": detail }));
    }
}

// ---- The run: an offscreen window, the main page in our environment, a control thread ----

fn run(name: &str, body: fn(&H) -> Result<Value, String>) {
    let dir = root().join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    DIR.set(dir.clone()).ok();
    // Never hang: a stalled run ends itself (WebView2 follows its host out).
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(300));
        eprintln!("[wv2-live] stalled: ending the run");
        std::process::exit(3);
    });
    let served = Arc::new(Mutex::new(Vec::new()));
    let port = serve_pages(served.clone());
    let result: Arc<Mutex<Option<Result<Value, String>>>> = Arc::new(Mutex::new(None));
    let r2 = result.clone();
    let app = tauri::Builder::default()
        .any_thread()
        .register_uri_scheme_protocol(crate::assets::SCHEME, |_ctx, req| {
            MAIN_SERVED.lock().unwrap().push(req.uri().to_string());
            let (status, ctype, body) = main_file(req.uri().path());
            tauri::http::Response::builder().status(status).header("content-type", ctype).body(body).unwrap()
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let h2 = handle.clone();
            init(Arc::new(move |t: Task| {
                let _ = h2.run_on_main_thread(t);
            }));
            let env = environment_now(&EnvSpec { data_dir: dir.join("WebView2"), browser_args: ARGS.into(), schemes: app_schemes() })?;
            ENV.with(|e| *e.borrow_mut() = Some(env.clone()));
            let window = tauri::window::WindowBuilder::new(app, "main").inner_size(1000.0, 700.0).visible(false).skip_taskbar(true).focused(false).focusable(false).build()?;
            crate::offscreen::place(&window)?;
            let parent = window.hwnd()?.0 as isize;
            PARENT.with(|p| p.set(parent));
            let size = window.inner_size()?;
            let main = WebviewBuilder::new("main", WebviewUrl::CustomProtocol(crate::assets::url_of("blank.html", ""))).with_environment(env);
            window.add_child(main, tauri::PhysicalPosition::new(0, 0), size)?;
            std::thread::spawn(move || {
                let h = H { app: handle.clone(), port, served };
                let r = attach(&h).and_then(|same| {
                    let mut v = body(&h)?;
                    v["tauriTookOurEnvironment"] = json!(same);
                    Ok(v)
                });
                let _ = h.ui(|reply| {
                    for id in guest_ids() {
                        close(id);
                    }
                    reply(())
                });
                let mut v = r;
                if let Ok(v) = &mut v {
                    v["notes"] = json!(NOTES.lock().unwrap().iter().map(|(t, n, v)| json!([t, n, v])).collect::<Vec<_>>());
                    v["served"] = json!(*h.served.lock().unwrap());
                    v["handled"] = json!(*HANDLED.lock().unwrap());
                    v["navs"] = json!(NAVS.lock().unwrap().iter().map(|(t, q, u)| json!([t, q, u])).collect::<Vec<_>>());
                }
                *r2.lock().unwrap() = Some(v);
                handle.exit(0);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("couldn't start Tauri");
    let _code = app.run_return(|_, _| {});
    let r = result.lock().unwrap().take().unwrap_or(Err("no result".into()));
    let out = match &r {
        Ok(v) => v.clone(),
        Err(e) => json!({ "error": e }),
    };
    std::fs::write(root().join(format!("{name}.json")), serde_json::to_string_pretty(&out).unwrap()).unwrap();
    let v = r.expect("the run failed");
    let failed: Vec<String> = v["checks"].as_object().map(|m| m.iter().filter(|(_, c)| c["ok"] != json!(true)).map(|(k, _)| k.clone()).collect()).unwrap_or_default();
    assert!(failed.is_empty(), "failed: {failed:?}");
}

/// The main page: our schemes on Tauri's webview, then the test page. Returns
/// whether Tauri used the environment we gave it.
fn attach(h: &H) -> Result<bool, String> {
    let wv = h.app.get_webview("main").ok_or("no main webview")?;
    let (tx, rx) = mpsc::channel();
    wv.with_webview(move |p| {
        let r = (|| -> Result<bool, String> {
            let core = unsafe { p.controller().CoreWebView2() }.map_err(err)?;
            let ours = ENV.with(|e| e.borrow().clone()).ok_or("no environment")?;
            let same = p.environment() == ours;
            serve_schemes(&core, &ours, &[ASSET, ARTIFACT, MAILIMG], app_scheme)?;
            MAIN.with(|m| *m.borrow_mut() = Some(core.clone()));
            navigate(&core, &format!("{MAIN_ORIGIN}/index.html"))?;
            Ok(same)
        })();
        let _ = tx.send(r);
    })
    .map_err(|e| e.to_string())?;
    let same = wait(rx, 20)??;
    let until = Instant::now() + Duration::from_secs(15);
    while h.eval_main("window.mainReady === true && location.pathname === '/index.html'").ok() != Some(json!(true)) {
        if Instant::now() > until {
            return Err("the main page didn't load".into());
        }
        sleep_ms(100);
    }
    Ok(same)
}

// ---- Proofs a-d ----

const MAIN_JS: &str = r#"(async () => {
  const T = 'vibedeck-asset://TOKEN';
  const out = {};
  out.img = await new Promise(r => { const i = new Image(); i.onload = () => r({ ok: true, w: i.naturalWidth }); i.onerror = () => r({ ok: false }); i.src = T + '/pic.svg'; });
  out.fetch = await fetch(T + '/data.json').then(async r => ({ ok: r.ok, status: r.status, body: await r.text(), header: r.headers.get('x-test') }), e => ({ ok: false, error: String(e) }));
  out.artifacts = await new Promise(r => {
    const got = [];
    const on = e => { if (e.data && e.data.artifact) { got.push(e.data.artifact); if (got.length === 2) r(got); } };
    addEventListener('message', on);
    for (const id of ['v' + 'a'.repeat(24), 'v' + 'b'.repeat(24)]) {
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts');
      f.src = 'vibedeck-artifact://' + id + '/index.html';
      document.body.appendChild(f);
    }
    setTimeout(() => r(got), 8000);
  });
  out.mail = await new Promise(r => {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-same-origin');
    f.srcdoc = '<img id=m src="mailimg://m/p/aGVsbG8=">';
    f.onload = () => { const i = f.contentDocument.getElementById('m'); r({ complete: i.complete, w: i.naturalWidth }); };
    document.body.appendChild(f);
    setTimeout(() => r({ timeout: true }), 8000);
  });
  out.cspBlocked = await new Promise(r => { const i = new Image(); i.onload = () => r(false); i.onerror = () => r(true); i.src = 'vibedeck-artifact://vcccccccccccccccccccccccc/pic.svg'; });
  return out;
})()"#;

const GUEST_ASSET_JS: &str = r#"(async () => {
  const T = 'vibedeck-asset://TOKEN';
  const img = await new Promise(r => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => r('error'); i.src = T + '/pic.svg'; });
  const asset = await fetch(T + '/data.json').then(r => 'status ' + r.status, () => 'error');
  const shell = await fetch('http://evani.localhost/test.js?from-guest', { mode: 'no-cors' }).then(r => 'type ' + r.type, () => 'error');
  const shellImg = await new Promise(r => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => r('error'); i.src = 'http://evani.localhost/blank.html?from-guest-img'; });
  return { img, asset, shell, shellImg };
})()"#;

const PRELOAD_JS: &str = r#"(() => {
  const send = globalThis.__evaniSend;
  window.__evaniSecret = 42;
  globalThis.__evaniCmd = (c) => { document.documentElement.dataset.cmd = c; return 'ok'; };
  const go = () => {
    document.documentElement.dataset.preload = 'yes';
    send(JSON.stringify({ hello: location.href, pageVarSeen: typeof window.pageVar }));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true }); else go();
})();"#;

fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[..8] != b"\x89PNG\r\n\x1a\n" || &png[12..16] != b"IHDR" {
        return None;
    }
    Some((u32::from_be_bytes(png[16..20].try_into().ok()?), u32::from_be_bytes(png[20..24].try_into().ok()?)))
}

/// A key as Win32 messages posted straight to a guest's own page window: the
/// browser's shortcut path, which CDP key events skip. No focus change and no
/// real keyboard (PostMessage to windows inside our offscreen test window).
/// On the UI thread; returns the window classes found.
fn post_key(id: u64, vk: u32, scan: u32) -> Result<Vec<String>, String> {
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetClassNameW, PostMessageW, WM_KEYDOWN, WM_KEYUP};
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let list = unsafe { &mut *(l.0 as *mut Vec<(HWND, String)>) };
        let mut buf = [0u16; 128];
        let n = unsafe { GetClassNameW(h, &mut buf) };
        list.push((h, String::from_utf16_lossy(&buf[..n.max(0) as usize])));
        BOOL(1)
    }
    let g = guest(id).ok_or("no such guest")?;
    let mut all: Vec<(HWND, String)> = Vec::new();
    unsafe {
        let _ = EnumChildWindows(Some(hwnd(g.container)), Some(each), LPARAM(&mut all as *mut _ as isize));
    }
    let down = LPARAM((1 | (scan << 16)) as isize);
    let up = LPARAM((1u32 | (scan << 16) | (1 << 30) | (1 << 31)) as isize);
    for (w, _) in all.iter().filter(|(_, c)| c == "Chrome_RenderWidgetHostHWND" || c == "Chrome_WidgetWin_1") {
        unsafe {
            PostMessageW(Some(*w), WM_KEYDOWN, WPARAM(vk as usize), down).map_err(err)?;
            PostMessageW(Some(*w), WM_KEYUP, WPARAM(vk as usize), up).map_err(err)?;
        }
    }
    Ok(all.into_iter().map(|(_, c)| c).collect())
}

fn key(h: &H, id: u64, vk: u32, name: &str) -> Result<(), String> {
    for kind in ["rawKeyDown", "keyUp"] {
        h.cdp(id, "Input.dispatchKeyEvent", json!({ "type": kind, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk, "key": name, "code": name }))?;
    }
    Ok(())
}

fn proofs(h: &H) -> Result<Value, String> {
    let mut c = Checks::default();
    let dir = DIR.get().unwrap().clone();

    // (a) The app's schemes as real schemes on the main page, under its CSP.
    let a = h.eval_main(&MAIN_JS.replace("TOKEN", TOKEN));
    let handled = || HANDLED.lock().unwrap().clone();
    match &a {
        Ok(a) => {
            c.add("a.asset-image", Ok((a["img"]["ok"] == json!(true) && a["img"]["w"] == json!(20), a["img"].clone())));
            c.add("a.asset-fetch-cors", Ok((a["fetch"]["ok"] == json!(true) && a["fetch"]["header"] == "yes" && a["fetch"]["body"].as_str().unwrap_or("").contains("asset"), a["fetch"].clone())));
            let mut hosts: Vec<String> = a["artifacts"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            hosts.sort();
            c.add("a.artifact-own-origins", Ok((hosts == [format!("v{}", "a".repeat(24)), format!("v{}", "b".repeat(24))], json!(hosts))));
            c.add("a.mail-image", Ok((a["mail"]["w"] == json!(20), a["mail"].clone())));
            let reached = handled().iter().any(|u| u.contains("vcccc"));
            c.add("a.csp-refuses-unlisted", Ok((a["cspBlocked"] == json!(true) && !reached, json!({ "blocked": a["cspBlocked"], "reachedHandler": reached }))));
            let urls = handled();
            let real = urls.iter().any(|u| u == &format!("vibedeck-asset://{TOKEN}/pic.svg")) && urls.iter().any(|u| u.starts_with("vibedeck-artifact://vaaaa")) && urls.iter().any(|u| u.starts_with("mailimg://"));
            c.add("a.real-scheme-urls", Ok((real, json!(urls))));
        }
        Err(e) => c.add("a.main-page", Err(e.clone())),
    }

    // A slow answer from another thread doesn't hold up the UI thread.
    let t0 = Instant::now();
    let slow_js = format!("fetch('vibedeck-asset://{TOKEN}/slow').then(r => r.text())");
    let slow_rx = h.start(move |reply: Reply<(Result<Value, String>, u128)>| match MAIN.with(|m| m.borrow().clone()) {
        Some(wv) => evaluate(&wv, &slow_js, None, move |r| reply((r, t0.elapsed().as_millis()))),
        None => reply((Err("no main page".into()), 0)),
    });
    sleep_ms(200);
    let t1 = Instant::now();
    let quick = h.ui(|reply| match MAIN.with(|m| m.borrow().clone()) {
        Some(wv) => execute_script(&wv, "6 * 7", reply),
        None => reply(Err("no main page".into())),
    });
    let quick_ms = t1.elapsed().as_millis();
    c.add(
        "a.slow-answer-off-thread",
        wait(slow_rx, 10).map(|(slow, slow_ms)| {
            let ok = quick == Ok(Ok("42".into())) && quick_ms < 500 && slow == Ok(json!("slow")) && slow_ms >= 1400;
            (ok, json!({ "quickMs": quick_ms, "quick": format!("{quick:?}"), "slowMs": slow_ms, "slow": format!("{slow:?}") }))
        }),
    );

    // Guest a1 (persist:test-a), with its preload in an isolated world (b).
    let g = h.guest("a1", "persist:test-a", (0, 0, 400, 300))?;
    let pre = h.ui(move |reply| guest_preload(g, "evani-preload", "__evaniSend", PRELOAD_JS, |m| WORLD.lock().unwrap().push(m), reply))?;
    h.load(g, "a1", "/guest.html")?;

    // (a) Guests never get the app's schemes or the shell's pages.
    let before = handled().len();
    let mark = notes_len();
    let ga = h.eval(g, &GUEST_ASSET_JS.replace("TOKEN", TOKEN));
    sleep_ms(300);
    let blocked: Vec<Value> = NOTES.lock().unwrap()[mark..].iter().filter(|(t, n, _)| t == "a1" && n == "blocked-request").map(|x| x.2.clone()).collect();
    c.add(
        "a.guest-refused-schemes",
        ga.map(|v| {
            // A no-cors fetch is opaque whatever the answer, so the shell's
            // pages are checked where they're served: never for a guest, and
            // our filter answered both requests (403) instead of the network.
            let shell_seen: Vec<String> = MAIN_SERVED.lock().unwrap().iter().filter(|u| u.contains("from-guest")).cloned().collect();
            let filtered = ["from-guest", "from-guest-img"].iter().all(|q| blocked.iter().any(|b| b["url"].as_str().is_some_and(|u| u.starts_with(MAIN_ORIGIN) && u.ends_with(q))));
            let ok = v["img"] == "error" && v["asset"] != "status 200" && v["shellImg"] == "error" && handled().len() == before && shell_seen.is_empty() && filtered;
            (ok, json!({ "page": v, "blockedRequests": blocked, "reachedHandler": handled().len() - before, "shellServedGuest": shell_seen }))
        }),
    );

    // (b) The isolated world.
    c.add(
        "b.isolated-world",
        (|| -> Proof {
            pre?;
            let until = Instant::now() + Duration::from_secs(5);
            while !WORLD.lock().unwrap().iter().any(|m| m.contains("guest.html")) && Instant::now() < until {
                sleep_ms(50);
            }
            let msgs = WORLD.lock().unwrap().clone();
            let page = h.eval(g, "({ secret: typeof window.__evaniSecret, binding: typeof window.__evaniSend, wire: typeof window.__evaniSendWire, cmd: typeof window.__evaniCmd, preload: document.documentElement.dataset.preload || null, pageVar: window.pageVar })")?;
            let ctx = h.ui(move |reply| reply(GUESTS.with(|gs| gs.borrow().get(&g).and_then(|x| x.world))))?;
            let sent = h.ui(move |reply| send_to_world(g, "__evaniCmd('ping')", reply))?;
            let after = h.eval(g, "document.documentElement.dataset.cmd || null")?;
            let hello = msgs.iter().find(|m| m.contains("guest.html")).cloned().unwrap_or_default();
            let ok = page["secret"] == "undefined"
                && page["binding"] == "undefined"
                && page["wire"] == "undefined"
                && page["cmd"] == "undefined"
                && page["preload"] == "yes"
                && page["pageVar"] == json!(1)
                && hello.contains("\"pageVarSeen\":\"undefined\"")
                && ctx.is_some()
                && sent == Ok(json!("ok"))
                && after == "ping";
            Ok((ok, json!({ "pageSees": page, "messages": msgs, "worldContext": ctx, "sent": format!("{sent:?}"), "pageAfterSend": after })))
        })(),
    );

    // (c) ExecuteScript with a JSON result.
    let js = h.ui(move |reply| match guest(g) {
        Some(x) => execute_script(&x.webview, "({ a: 1, b: [2, 3], s: document.title })", reply),
        None => reply(Err("no such guest".into())),
    });
    c.add("c.execute-script-json", js.map(|r| (r == Ok(r#"{"a":1,"b":[2,3],"s":"guest"}"#.to_string()), json!(format!("{r:?}")))));

    // capturePage: PNG bytes the size of the view.
    let png = h.ui(move |reply| match guest(g) {
        Some(x) => capture_png(&x.webview, reply),
        None => reply(Err("no such guest".into())),
    });
    c.add(
        "c.capture-png",
        png.and_then(|r| r).map(|bytes| {
            let _ = std::fs::write(dir.join("capture.png"), &bytes);
            let size = png_size(&bytes);
            (size == Some((400, 300)), json!({ "bytes": bytes.len(), "size": size, "file": dir.join("capture.png").display().to_string() }))
        }),
    );

    // Browser keys off: the setting reads back off, and F5 posted to the page window
    // reaches the shortcut stage (AcceleratorKeyPressed, which the app hears) without
    // reloading. A reload by key needs keyboard focus, which a test must never take,
    // so the control guest (keys on) shows only that the key got as far: recorded.
    c.add(
        "c.browser-keys-off",
        (|| -> Proof {
            let setting = h.ui(move |reply| {
                let v = guest(g).ok_or("no such guest".to_string()).and_then(|x| unsafe {
                    let s3: ICoreWebView2Settings3 = x.webview.Settings().and_then(|s| s.cast()).map_err(err)?;
                    Ok(flag(|b| s3.AreBrowserAcceleratorKeysEnabled(b)))
                });
                reply(v)
            })??;
            let ctl = h.guest("ctl", "persist:test-b", (420, 320, 160, 120))?;
            h.ui(move |reply| {
                reply(guest(ctl).ok_or("no such guest".to_string()).and_then(|x| unsafe {
                    let s3: ICoreWebView2Settings3 = x.webview.Settings().and_then(|s| s.cast()).map_err(err)?;
                    s3.SetAreBrowserAcceleratorKeysEnabled(true).map_err(err)
                }))
            })??;
            h.load(ctl, "ctl", "/guest.html")?;
            let mark = notes_len();
            h.eval(g, "window.__marker = 1")?;
            h.eval(ctl, "window.__marker = 1")?;
            let n1 = h.served("/guest.html");
            // CDP key events first: they never reach browser shortcuts (shown by the control).
            key(h, g, 116, "F5")?;
            key(h, ctl, 116, "F5")?;
            sleep_ms(1000);
            let cdp_reloads = h.served("/guest.html") - n1;
            let n2 = h.served("/guest.html");
            let classes = h.ui(move |reply| reply(post_key(g, 0x74, 0x3f)))??;
            h.ui(move |reply| reply(post_key(ctl, 0x74, 0x3f)))??;
            sleep_ms(1500);
            let kept = h.eval(g, "window.__marker === 1")?;
            let ctl_kept = h.eval(ctl, "window.__marker === 1")?;
            let reloads = h.served("/guest.html") - n2;
            let accel: Vec<Value> = NOTES.lock().unwrap()[mark..].iter().filter(|(_, n, _)| n == "accelerator").map(|x| json!([x.0, x.2])).collect();
            let heard = accel.iter().any(|a| a[0] == "a1" && a[1]["key"] == json!(116));
            let ok = !setting && kept == json!(true) && heard;
            Ok((ok, json!({ "settingReadsBack": setting, "guestKeptPage": kept, "controlReloaded": ctl_kept == json!(false), "pageRequests": reloads, "cdpKeyReloads": cdp_reloads, "guestWindows": classes, "acceleratorNotes": accel })))
        })(),
    );

    // Right-click: no WebView2 menu, the details forwarded for the app's own.
    c.add(
        "c.context-menu-forwarded",
        (|| -> Proof {
            let mark = notes_len();
            for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
                h.cdp(g, "Input.dispatchMouseEvent", json!({ "type": kind, "x": 30, "y": 30, "button": if kind == "mouseMoved" { "none" } else { "right" }, "clickCount": 1 }))?;
            }
            let v = wait_note(mark, "a1", "context-menu", |_| true, 5)?;
            Ok((v["pageURL"].as_str().unwrap_or("").contains("guest.html"), v))
        })(),
    );

    // mailto: and the like never leave the app.
    c.add(
        "c.external-scheme-refused",
        (|| -> Proof {
            let mark = notes_len();
            h.eval(g, "location.href = 'mailto:someone@example.invalid'; 'ok'")?;
            let v = wait_note(mark, "a1", "external-scheme-refused", |_| true, 5)?;
            Ok((v["url"].as_str().unwrap_or("").starts_with("mailto:"), v))
        })(),
    );

    // Frames: the hook decides (will-frame-navigate); file: never loads.
    c.add(
        "c.frame-navigation",
        (|| -> Proof {
            let f = h.guest("f", "persist:test-a", (420, 0, 400, 300))?;
            h.load(f, "f", "/frames.html")?;
            // The refused frame's server answers after 1.5 s: wait past that.
            sleep_ms(2500);
            let navs: Vec<(String, String)> = NAVS.lock().unwrap().iter().filter(|(t, _, _)| t == "f").map(|(_, q, u)| (q.clone(), u.clone())).collect();
            let asked = navs.iter().any(|(q, u)| q == "will-frame-navigate" && u.contains("/blocked-frame"));
            let blocked: Vec<Value> = NOTES.lock().unwrap().iter().filter(|(t, n, _)| t == "f" && n == "blocked-navigation").map(|x| x.2.clone()).collect();
            // What each frame shows now (same origin, so readable; an error page isn't).
            let shown = h.eval(f, "[...document.querySelectorAll('iframe')].map(f => { try { return f.contentWindow.location.href + ' | ' + (f.contentDocument.body ? f.contentDocument.body.innerText : '') } catch (e) { return 'unreadable' } })")?;
            let at = |i: usize| shown[i].as_str().unwrap_or("").to_string();
            // WebView2 can either leave the old document in place or show
            // the guest filter's local 403 at the requested URL. In both
            // cases require a real cancellation and zero network requests.
            let url = h.url("/blocked-frame");
            let cancelled = blocked.iter().any(|info| info["url"] == url && info["isMainFrame"] == false);
            let local_refusal = at(0) == format!("{url} | not allowed") && NOTES.lock().unwrap().iter().any(|(t, n, v)| {
                t == "f" && n == "blocked-request" && v["document"] == true && v["url"] == url
            });
            let refused_kept_out = matches!(at(0).as_str(), "about:blank | " | "unreadable") || local_refusal;
            let ok = asked && cancelled && refused_kept_out && h.served("/blocked-frame") == 0
                && at(1).contains("/ok-frame.html") && !at(2).contains("win.ini") && h.served("/ok-frame.html") == 1;
            Ok((ok, json!({ "asked": navs, "blocked": blocked, "framesShow": shown, "blockedFrameRequested": h.served("/blocked-frame"), "okFrameServed": h.served("/ok-frame.html") })))
        })(),
    );

    // Popups: answered later with a guest of our own (SetNewWindow); the opener keeps its link.
    c.add(
        "c.popup-hosted",
        (|| -> Proof {
            let mark = notes_len();
            let opened = h.eval(g, "window.__got = []; addEventListener('message', e => __got.push(e.data)); window.__pop = window.open('/popup.html', 'popname'); window.__pop !== null")?;
            let loaded = wait_note(mark, "popup", "did-finish-load", |v| v["url"].as_str().unwrap_or("").contains("popup.html"), 10)?;
            sleep_ms(500);
            let got = h.eval(g, "window.__got")?;
            let asked = wait_note(mark, "popup-asked", "new-window", |_| true, 1)?;
            let ok = opened == json!(true) && got.as_array().is_some_and(|a| a.contains(&json!("from-popup")));
            Ok((ok, json!({ "openReturned": opened, "openerGot": got, "asked": asked, "loaded": loaded, "popupGuest": POPUP.load(Ordering::Relaxed) })))
        })(),
    );

    // Permissions answered later: notifications refused, MIDI sysex allowed.
    c.add(
        "c.permissions-later",
        (|| -> Proof {
            let v = h.eval(g, "(async () => ({ notifications: await Notification.requestPermission(), midi: await navigator.requestMIDIAccess({ sysex: true }).then(() => 'allowed', e => 'refused: ' + e.name) }))()")?;
            let asked: Vec<Value> = NOTES.lock().unwrap().iter().filter(|(t, _, _)| t == "perm").map(|x| json!([x.1, x.2["allow"]])).collect();
            Ok((v["notifications"] == "denied" && v["midi"] == "allowed", json!({ "page": v, "asked": asked })))
        })(),
    );

    // Downloads: one saved where we said, one cancelled.
    c.add(
        "c.downloads",
        (|| -> Proof {
            let mark = notes_len();
            h.eval(g, "location.href = '/download-keep.bin'; 'ok'")?;
            let kept = wait_note(mark, "a1", "download-done", |v| v["url"].as_str().unwrap_or("").contains("keep"), 10)?;
            let mark2 = notes_len();
            h.eval(g, "location.href = '/download-drop.bin'; 'ok'")?;
            wait_note(mark2, "dl", "will-download", |v| v["url"].as_str().unwrap_or("").contains("drop"), 10)?;
            sleep_ms(1500);
            let dropped = wait_note(mark2, "a1", "download-done", |v| v["url"].as_str().unwrap_or("").contains("drop"), 1).ok();
            let file = dir.join("downloads").join("keep.bin");
            let len = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
            let entries: Vec<String> = std::fs::read_dir(dir.join("downloads")).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
            let ok = kept["state"] == "completed" && len == 4096 && entries == ["keep.bin"] && dropped.as_ref().is_none_or(|d| d["state"] != "completed");
            Ok((ok, json!({ "kept": kept, "keptBytes": len, "dropped": dropped, "folder": entries })))
        })(),
    );

    // (d) Partitions as profiles: the same partition shares storage, others don't.
    c.add(
        "d.partitions-separate",
        (|| -> Proof {
            h.load(g, "a1", "/plain.html")?;
            h.eval(g, "localStorage.setItem('k', 'a'); document.cookie = 'c=a; path=/'; 'ok'")?;
            let mut seen = serde_json::Map::new();
            for (i, (tag, part)) in [("a2", "persist:test-a"), ("b", "persist:test-b"), ("m", "test-mem")].into_iter().enumerate() {
                let id = h.guest(tag, part, (i as i32 * 200, 400, 180, 120))?;
                h.load(id, tag, "/plain.html")?;
                let mut v = h.eval(id, "({ ls: localStorage.getItem('k'), cookie: document.cookie })")?;
                let prof = h.ui(move |reply| {
                    reply(guest(id).ok_or("no such guest".to_string()).and_then(|x| unsafe {
                        let p = x.webview.cast::<ICoreWebView2_13>().and_then(|w| w.Profile()).map_err(err)?;
                        Ok(json!({ "name": pw(|s| p.ProfileName(s)), "inPrivate": flag(|b| p.IsInPrivateModeEnabled(b)) }))
                    }))
                })??;
                v["profile"] = prof;
                seen.insert(tag.into(), v);
            }
            let same = seen["a2"]["ls"] == "a" && seen["a2"]["cookie"] == "c=a";
            let apart = ["b", "m"].iter().all(|t| seen[*t]["ls"].is_null() && seen[*t]["cookie"] == "");
            let private = seen["m"]["profile"]["inPrivate"] == json!(true) && seen["a2"]["profile"]["inPrivate"] == json!(false);
            Ok((same && apart && private, Value::Object(seen)))
        })(),
    );

    Ok(json!({ "checks": c.0 }))
}

/// Memory of every WebView2 process under this one (the test process).
fn measure() -> Result<Value, String> {
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine | ConvertTo-Json -Compress"])
        .output()
        .map_err(|e| e.to_string())?;
    let all: Vec<Value> = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let mut mine = vec![std::process::id() as u64];
    let mut i = 0;
    while i < mine.len() {
        let parent = mine[i];
        for p in &all {
            if p["ParentProcessId"].as_u64() == Some(parent) {
                mine.push(p["ProcessId"].as_u64().unwrap_or(0));
            }
        }
        i += 1;
    }
    let (mut ws, mut private, mut n) = (0u64, 0u64, 0u64);
    let mut by_type: HashMap<String, (u64, u64)> = HashMap::new();
    for p in all.iter().filter(|p| mine[1..].contains(&p["ProcessId"].as_u64().unwrap_or(0)) && p["Name"] == "msedgewebview2.exe") {
        let (w, v) = (p["WorkingSetSize"].as_u64().unwrap_or(0), p["PrivatePageCount"].as_u64().unwrap_or(0));
        ws += w;
        private += v;
        n += 1;
        let cmd = p["CommandLine"].as_str().unwrap_or("");
        let kind = cmd.split("--type=").nth(1).and_then(|s| s.split_whitespace().next()).unwrap_or("browser").to_string();
        let e = by_type.entry(kind).or_default();
        e.0 += 1;
        e.1 += w;
    }
    let mb = |b: u64| (b as f64 / 1048576.0 * 10.0).round() / 10.0;
    let types: serde_json::Map<String, Value> = by_type.into_iter().map(|(k, (c, w))| (k, json!({ "count": c, "workingSetMB": mb(w) }))).collect();
    Ok(json!({ "processes": n, "workingSetMB": mb(ws), "privateMB": mb(private), "byType": types }))
}

/// (d) memory: 3 partitions x 3 guests on a plain page, plus the main page,
/// either as profiles in one environment or one data folder each.
fn memory(h: &H, folders: bool) -> Result<Value, String> {
    let dir = DIR.get().unwrap().clone();
    let mut loaded = 0;
    for p in 0..3 {
        let env_dir = folders.then(|| dir.join("folders").join(format!("p{p}")));
        if let Some(d) = env_dir.clone() {
            h.ui(move |reply| environment(&EnvSpec { data_dir: d, browser_args: ARGS.into(), schemes: app_schemes() }, move |r| reply(r.map(|_| ()))))??;
        }
        for i in 0..3 {
            let tag = format!("p{p}g{i}");
            let partition = if folders { String::new() } else { format!("persist:mem-{p}") };
            let id = h.guest_in(env_dir.clone(), &tag, &partition, (i * 310, p * 210, 300, 200))?;
            h.load(id, &tag, "/plain.html")?;
            loaded += 1;
        }
    }
    sleep_ms(8000);
    let m = measure()?;
    let mut c = Checks::default();
    c.add("d.memory-measured", Ok((loaded == 9 && m["processes"].as_u64().unwrap_or(0) > 0, m.clone())));
    Ok(json!({ "mode": if folders { "one data folder per partition" } else { "profiles in one environment" }, "guests": loaded, "memory": m, "checks": c.0 }))
}

#[test]
#[ignore = "real WebView2: run on its own (see the top of wv2_live.rs)"]
fn proofs_live() {
    run("proofs", proofs);
}

#[test]
#[ignore = "real WebView2: run on its own (see the top of wv2_live.rs)"]
fn partitions_profiles() {
    run("partitions_profiles", |h| memory(h, false));
}

#[test]
#[ignore = "real WebView2: run on its own (see the top of wv2_live.rs)"]
fn partitions_folders() {
    run("partitions_folders", |h| memory(h, true));
}

// A page hidden with keep_alive is parked (wv2.rs parked_at): off the window,
// still visible to WebView2, so its animation frames keep coming; a plainly
// hidden page gets none. Shown again, it's back at its bounds.
fn parking(h: &H) -> Result<Value, String> {
    let mut c = Checks::default();
    let g = h.guest("park", "persist:test-a", (10, 10, 400, 300))?;
    h.load(g, "park", "/guest.html")?;
    h.eval(g, "window.__frames = 0; (function f() { window.__frames++; requestAnimationFrame(f) })(); 0")?;
    let frames = |h: &H| -> Result<(i64, String), String> {
        let v = h.eval(g, "({ n: window.__frames, vis: document.visibilityState })")?;
        Ok((v["n"].as_i64().unwrap_or(-1), v["vis"].as_str().unwrap_or("").to_string()))
    };
    let left = |h: &H| -> Result<i32, String> {
        h.ui(move |reply| {
            let g = guest(g).ok_or("no such guest".to_string());
            reply(g.map(|g| unsafe {
                let (mut r, mut p) = (RECT::default(), RECT::default());
                let _ = windows::Win32::UI::WindowsAndMessaging::GetWindowRect(hwnd(g.container), &mut r);
                let _ = windows::Win32::UI::WindowsAndMessaging::GetWindowRect(hwnd(PARENT.with(|x| x.get())), &mut p);
                r.left - p.left
            }))
        })?
    };
    let delta = |h: &H| -> Result<(i64, String), String> {
        sleep_ms(600);
        let (a, _) = frames(h)?;
        sleep_ms(1000);
        let (b, vis) = frames(h)?;
        Ok((b - a, vis))
    };
    h.ui(move |reply| reply(set_visible(g, false, false)))??;
    let (hidden, hvis) = delta(h)?;
    c.add("p.hidden-gets-no-frames", Ok((hidden <= 2 && hvis == "hidden", json!({ "frames": hidden, "vis": hvis }))));
    h.ui(move |reply| reply(set_visible(g, false, true)))??;
    let (parked, pvis) = delta(h)?;
    let off = left(h)?;
    c.add("p.parked-keeps-running", Ok((parked >= 20 && pvis == "visible" && off < 0, json!({ "frames": parked, "vis": pvis, "left": off }))));
    h.ui(move |reply| reply(set_bounds(g, (20, 20, 420, 320))))??;
    let still = left(h)?;
    c.add("p.bounds-while-parked-stay-off", Ok((still < 0, json!({ "left": still }))));
    h.ui(move |reply| reply(set_visible(g, true, false)))??;
    let (shown, svis) = delta(h)?;
    let back = left(h)?;
    c.add("p.shown-again-in-place", Ok((shown >= 20 && svis == "visible" && back >= 0, json!({ "frames": shown, "vis": svis, "left": back }))));
    Ok(json!({ "checks": c.0 }))
}

#[test]
#[ignore = "real WebView2: run on its own (see the top of wv2_live.rs)"]
fn parking_live() {
    run("parking", parking);
}
